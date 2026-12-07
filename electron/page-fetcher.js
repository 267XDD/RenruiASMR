'use strict';

/**
 * 站点页面抓取器（Cloudflare 兼容层）
 * ==================================
 *
 * 为什么要有这一层？三次故障复盘（docs/Cloudflare一劳永逸方案.md）：
 *   1. 主进程 `session.fetch` 即使带上 cf_clearance 也 403 —— 它不走渲染进程的
 *      TLS/HTTP2 指纹，Cloudflare 一眼认出来。
 *   2. 隐藏窗口过不了 Turnstile —— 交互式挑战要 document.hasFocus() === true。
 *   3. 客户端特征里出现 Electron / 应用名 —— 见 browser-identity.js。
 *
 * 所以所有「站点 HTML」都必须在**一个窗口**里、用**页面自己的 fetch** 去取；
 * 而窗口的浏览器身份由 browser-identity 统一伪装成 Chrome。
 *
 * 本文件的设计目标是「以后站点再变也不用改代码」：
 *   · 挑战识别覆盖多种形态：403+cf-mitigated、200+挑战页 HTML、Turnstile iframe、
 *     451 地区封锁、5xx —— 分别给出可执行的报错，而不是一句「验证失败」。
 *   · 窗口自适应：先静默（隐藏）跑 25 秒，能自动过就不打扰用户；
 *     一旦发现 Turnstile 或超时，立刻显示并抢焦点。
 *   · Cookie 到期前主动续期，避免下载到一半突然 403。
 *   · `diagnose()` 一步产出完整诊断（状态码、挑战类型、cookie 剩余时间、UA），
 *     界面上的「站点自检」按钮就是它。
 */

const { BrowserWindow } = require('electron');
const identity = require('./browser-identity');

// 自动挑战的典型标题（Cloudflare 会在不同地区返回不同语言）
const CHALLENGE_TITLE_RE = /^(请稍候|Just a moment|Attention Required|检查中|Verifying|One moment|Un momento|Vérification|Sicherheitsüberprüfung|잠시만 기다리십시오)/i;

// 地区封锁（HTTP 451）页面：Cloudflare 的 "Unavailable For Legal Reasons"
const LEGAL_BLOCK_RE = /(법적 사유로 이용 불가|Unavailable For Legal Reasons|cf-error-details[^>]*>[\s\S]{0,200}451)/i;

// 挑战页里一定会出现的结构（用于 200 状态码的「软挑战」）
//
// ⚠️ 注意不要匹配 `/cdn-cgi/challenge-platform/scripts/jsd/main.js`：
//    那是 Cloudflare 给**正常页面**注入的检测脚本，实测正常首页/详情页里都有。
//    只有挑战页专用的 `.../h/<x>/orchestrate/chl_page/` 路径才是真挑战。
const CHALLENGE_BODY_RE = /(cf-chl-|__cf_chl_opt|__cf_chl_tk|cf-browser-verification|cf_challenge|\/cdn-cgi\/challenge-platform\/h\/[^/"']+\/orchestrate\/|challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform)/i;

const REAL_PAGE_MIN_LENGTH = 2000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class PageFetcher {
  /**
   * @param {object} opts
   * @param {() => Promise<import('electron').Session>} opts.getSession
   * @param {string} opts.siteUrl  例：https://japaneseasmr.com
   * @param {(state: object) => void} [opts.onState]
   * @param {number} [opts.verifyTimeout] 单轮验证最长等待（毫秒）
   * @param {number} [opts.silentWindow]  隐藏窗口静默尝试时长（毫秒），超时才弹窗
   */
  constructor({ getSession, siteUrl, onState, verifyTimeout = 120000, silentWindow = 25000 }) {
    this.getSession = getSession;
    this.siteUrl = siteUrl;
    this.onState = onState || (() => {});
    this.verifyTimeout = verifyTimeout;
    this.silentWindow = silentWindow;

    this.win = null;
    this.ses = null;
    this.ready = false;
    this.starting = null;
    this.queue = Promise.resolve();
    this.lastUsed = 0;
    this.idleTimer = null;
    this.refreshTimer = null;
    this.cookieCache = { at: 0, list: [], clearanceExpiry: 0 };

    // 验证代次：invalidate() / close() 会让它自增，正在跑的验证发现代次变了就停下，
    // 既不会继续无谓地等，也不会把「已清除缓存」的状态覆盖成超时错误。
    this.epoch = 0;

    this.state = 'idle';          // idle | verifying | ready | blocked | error
    this.stateDetail = '';
    this.since = Date.now();

    this.stats = {
      pages: 0,
      errors: 0,
      challenges: 0,
      regionBlocks: 0,
      verifications: 0,
      lastError: '',
      lastVerificationAt: 0,
      lastPageAt: 0
    };
  }

  /* ------------------------------------------------------------------ */
  /* 状态                                                                */
  /* ------------------------------------------------------------------ */

  _setState(state, detail = '') {
    const changed = this.state !== state;
    this.state = state;
    this.stateDetail = detail;
    this.since = Date.now();
    if (changed || detail) {
      try { this.onState(this.status()); } catch { /* 界面不可用时忽略 */ }
    }
  }

  status() {
    const now = Date.now();
    const clearance = this.cookieCache.clearanceExpiry;
    return {
      state: this.state,
      detail: this.stateDetail,
      windowOpen: !!(this.win && !this.win.isDestroyed()),
      verified: this.ready,
      since: this.since,
      ...this.stats,
      clearanceExpiresIn: clearance > now ? Math.round((clearance - now) / 1000) : 0,
      userAgent: identity.USER_AGENT,
      security: identity.diagnostics()
    };
  }

  /* ------------------------------------------------------------------ */
  /* 窗口                                                                */
  /* ------------------------------------------------------------------ */

  async _ensureWindow() {
    if (this.win && !this.win.isDestroyed()) return this.win;

    const ses = await this.getSession();
    this.ses = ses;
    this.cookieCache.at = 0;

    const win = new BrowserWindow({
      // 先隐藏：能自动过挑战就完全不打扰用户；过不去再显示（见 _loadAndWait）
      show: false,
      skipTaskbar: true,
      focusable: true,
      width: 1000,
      height: 620,
      minWidth: 480,
      minHeight: 320,
      title: '站点验证',
      autoHideMenuBar: true,
      webPreferences: {
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        sandbox: true
      }
    });
    win.webContents.setBackgroundThrottling(false);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    // 关键：把窗口的 UA / Client Hints / navigator 全部伪装成 Chrome。
    // applyWebContentsSafe 会先导航 about:blank 再挂 CDP —— 对刚创建的窗口
    // 直接 attach 会让 Electron 33 的渲染进程崩溃（实测）。
    identity.applySession(ses);
    await identity.applyWebContentsSafe(win.webContents);

    // 借这个已加载的窗口补一次原生 Client Hints（主窗口可能还没就绪）
    await identity.init(win.webContents);

    win.on('closed', () => {
      if (this.win === win) {
        this.win = null;
        this.ready = false;
        this.starting = null;
        clearTimeout(this.refreshTimer);
        this._setState('idle', '');
      }
    });

    this.win = win;
    this.ready = false;
    return win;
  }

  /** 让窗口可见并抢焦点（Turnstile 必须要求焦点），同时缩到屏幕角落 */
  _showForChallenge(win) {
    if (!win || win.isDestroyed()) return;
    try {
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
      win.setAlwaysOnTop(true, 'normal');
      win.focus();
      // 拿到焦点后立刻取消置顶，避免一直压在最上层
      setTimeout(() => {
        try { if (!win.isDestroyed()) win.setAlwaysOnTop(false); } catch { /* ignore */ }
      }, 1500);
    } catch { /* ignore */ }
  }

  _settleWindow(win) {
    if (!win || win.isDestroyed()) return;
    try {
      win.setAlwaysOnTop(false);
      if (win.isVisible() && !win.isMinimized()) win.minimize();
    } catch { /* ignore */ }
  }

  /* ------------------------------------------------------------------ */
  /* 页面快照 / 判定                                                      */
  /* ------------------------------------------------------------------ */

  /**
   * 在页面里跑一次判定，返回：
   *   real     —— 已经是真页面
   *   challenge —— 自动/交互式挑战中
   *   turnstile —— 出现了 Turnstile iframe（必须可见 + 焦点）
   *   legal     —— 451 地区封锁页
   */
  _snapshot(win) {
    if (!win || win.isDestroyed()) return Promise.resolve(null);
    return win.webContents.executeJavaScript(`(() => {
      const body = document.body;
      const html = body ? body.innerHTML : '';
      const title = (document.title || '').trim();
      const text = body ? body.innerText.replace(/\\s+/g, ' ').slice(0, 400) : '';
      const challengeTitle = ${CHALLENGE_TITLE_RE.toString()}.test(title);
      const legal = ${LEGAL_BLOCK_RE.toString()}.test(title) || ${LEGAL_BLOCK_RE.toString()}.test(html.slice(0, 4000));
      const challengeBody = ${CHALLENGE_BODY_RE.toString()}.test(html.slice(0, 30000));
      const turnstile = !!document.querySelector('iframe[src*="challenges.cloudflare.com"]');
      const challengeDom = !!document.querySelector('#challenge-form, #cf-challenge-running, #cf-please-wait, .cf-browser-verification, #challenge-stage #challenge-body');
      // 真页面：不是挑战标题/挑战 DOM，且内容足够长
      const real = !challengeTitle && !legal && !challengeDom && !turnstile &&
        title.length > 0 && html.length > ${REAL_PAGE_MIN_LENGTH};
      return {
        title, len: html.length, text,
        real, turnstile, legal,
        challenge: challengeTitle || challengeBody || challengeDom,
        hasFocus: document.hasFocus(),
        visibility: document.visibilityState
      };
    })()`).catch(() => null);
  }

  /**
   * 加载站点并等待「真页面」。返回 { ok } / { blocked } / { timeout, last }。
   *
   * 分级打扰策略（重要：Cloudflare 会检测窗口可见性/焦点）：
   *   · 先隐藏窗口跑 silent 毫秒 —— 自动挑战大多能在后台过，用户完全无感；
   *   · 一旦识别出 Turnstile，或静默期结束仍未过，就显示窗口并抢焦点；
   *   · 整个过程最多 total 毫秒。
   */
  async _loadAndWait(win, { total = 120000, silent = 25000, step = 400, reloadAfter = 20000 } = {}) {
    const started = Date.now();
    let shown = false;
    let last = null;
    let challengeSeenAt = 0;
    let reloads = 0;
    let navigations = 0;

    // key: 挑战页的导航会被中断（ERR_ABORTED / ERR_FAILED），这是正常的。
    //      但代理挂了 / DNS 不通也会让 loadURL 抛错，那种要尽快报出来，
    //      不能让用户干等两分钟。下面按错误码区分。
    const HARD_NET_ERROR = /ERR_(EMPTY_RESPONSE|CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_TIMED_OUT|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|SSL|CERT)/i;
    let loadError = '';

    const navigate = async () => {
      navigations++;
      loadError = '';
      try {
        await win.loadURL(this.siteUrl + '/');
      } catch (e) {
        loadError = String((e && e.code) || (e && e.message) || e);
      }
    };

    await navigate();

    while (Date.now() - started < total) {
      if (!win || win.isDestroyed()) return { timeout: true, last };

      const snap = await this._snapshot(win);
      if (snap) {
        last = snap;
        if (snap.legal) return { blocked: true, last: snap, reason: 'legal' };
        if (snap.real) return { ok: true, last: snap, navigations };

        if (snap.challenge || snap.turnstile) {
          if (!challengeSeenAt) {
            challengeSeenAt = Date.now();
            this.stats.challenges++;     // 每轮验证只记一次，重试不重复计数
          }
          // 交互式挑战：隐藏窗口永远过不去，必须显示 + 焦点
          if (!shown) {
            this._showForChallenge(win);
            shown = true;
          }
        }
      }

      // 硬网络错误 + 页面上没有任何挑战迹象 → 是代理/网络问题，立刻失败
      if (HARD_NET_ERROR.test(loadError) && !challengeSeenAt && Date.now() - started > 4000) {
        return { network: true, error: loadError, last };
      }

      // 卡在挑战页太久（自动挑战没自己跳转）→ 主动重新导航一次。
      // 真人遇到这种情况也是刷新一下，比傻等 120 秒强得多。
      if (challengeSeenAt && reloads < 2 && Date.now() - challengeSeenAt > reloadAfter) {
        reloads++;
        challengeSeenAt = Date.now();
        await navigate();
        if (!shown) { this._showForChallenge(win); shown = true; }
        continue;
      }

      if (!shown && Date.now() - started > silent) {
        // 自动挑战也可能因为后台节流卡住，给一次窗口显示的机会
        this._showForChallenge(win);
        shown = true;
      }

      await sleep(step);
    }
    return { timeout: true, last, error: loadError, navigations };
  }

  /* ------------------------------------------------------------------ */
  /* 验证                                                                */
  /* ------------------------------------------------------------------ */

  async ensureVerified(force = false) {
    // 已有一轮验证在跑：复用它。
    // 注意：被取消的验证会返回 false，不能把它当成"已验证成功"返回给调用方。
    if (this.starting) return this.starting;
    if (!force && this.ready && this.win && !this.win.isDestroyed()) {
      if (!(await this._clearanceExpiringSoon())) return true;
    }

    this.starting = this._verifyLoop(force)
      .finally(() => { this.starting = null; });
    return this.starting;
  }

  async _verifyLoop(force) {
    const win = await this._ensureWindow();
    // 记下本次验证属于哪一代：期间若用户点了「清除验证缓存」/换了代理，
    // epoch 会变，本循环就该安静退出，而不是把状态覆盖成超时错误。
    const epoch = this.epoch;
    const stale = () => this.epoch !== epoch;
    let lastReason = '';

    // 最多两轮：第一轮完整等待；若明确是挑战复发，第二轮换一个全新窗口再试
    for (let attempt = 0; attempt < 2; attempt++) {
      if (stale()) return false;
      this._setState('verifying', attempt === 0 ? '正在通过站点验证' : '重新验证站点');

      const outcome = await this._loadAndWait(win, {
        total: this.verifyTimeout,
        silent: attempt === 0 ? this.silentWindow : 0
      });

      // 等待期间被取消（用户点了清除缓存 / 换代理）：什么都不改，安静返回
      if (stale()) return false;

      if (outcome.ok) {
        this.ready = true;
        this.stats.verifications++;
        this.stats.lastVerificationAt = Date.now();
        await this._refreshCookieCache(true);
        if (stale()) return false;
        this._setState('ready', '');
        this._settleWindow(win);
        this._scheduleIdle();
        return true;
      }

      if (outcome.blocked) {
        this.ready = false;
        this.stats.regionBlocks++;
        const message = '站点对当前网络出口返回 451（地区封锁）。请切换到日本/美国等可用节点后重试。';
        this._setState('blocked', message);
        this._settleWindow(win);
        throw Object.assign(new Error(message), { regionBlocked: true, status: 451 });
      }

      // 硬网络错误（代理挂了 / DNS 不通）：不要重试两轮，直接给出可读报错
      if (outcome.network) {
        this.ready = false;
        const message = `无法连接到站点（${outcome.error}）。请检查代理是否可用，或改用其他节点。`;
        this.stats.lastError = message;
        this._setState('error', message);
        this._settleWindow(win);
        throw Object.assign(new Error(message), { network: true });
      }

      lastReason = outcome.last
        ? `标题「${outcome.last.title}」/ ${outcome.last.len} 字节`
        : '页面无响应';

      // 明确是挑战但打不开 → 换个干净窗口再来一次。
      // 这里只能用 _closeWindow()：用公共 close() 会自增 epoch，
      // 把自己这一轮也判成"被取消"，重试就永远走不到第二轮。
      if (attempt === 0) {
        this._closeWindow();
        this._setState('verifying', '重新创建验证窗口');
        await sleep(1200);
      }
    }

    if (stale()) return false;
    this.ready = false;
    this.stats.lastError = `站点验证超时（${lastReason}）`;
    this._setState('error', this.stats.lastError);
    this._settleWindow(this.win);
    throw Object.assign(
      new Error(`站点验证超时（${lastReason}）。请检查代理是否可用、或改用其他节点后点「站点自检」。`),
      { challenge: true }
    );
  }

  /* ------------------------------------------------------------------ */
  /* Cookie                                                              */
  /* ------------------------------------------------------------------ */

  async _refreshCookieCache(force = false) {
    const now = Date.now();
    if (!force && now - this.cookieCache.at < 30000) return this.cookieCache;
    if (!this.ses) return this.cookieCache;
    try {
      const list = await this.ses.cookies.get({ url: this.siteUrl + '/' });
      const clearance = list.find((c) => c.name === 'cf_clearance');
      this.cookieCache = {
        at: now,
        list: list.map((c) => ({ name: c.name, expirationDate: c.expirationDate || 0 })),
        clearanceExpiry: clearance && clearance.expirationDate
          ? Math.round(clearance.expirationDate * 1000)
          : 0
      };
    } catch {
      this.cookieCache = { at: now, list: [], clearanceExpiry: 0 };
    }
    return this.cookieCache;
  }

  /** cf_clearance 快到期（< 3 分钟）就让下一次抓取先续期，避免下载中途 403 */
  async _clearanceExpiringSoon() {
    const cache = await this._refreshCookieCache();
    if (!cache.clearanceExpiry) return false;
    return cache.clearanceExpiry - Date.now() < 3 * 60 * 1000;
  }

  /* ------------------------------------------------------------------ */
  /* 抓取                                                                */
  /* ------------------------------------------------------------------ */

  /** 在页面里用页面自身的 fetch 取 HTML（返回结构化结果，不抛异常） */
  async _pageFetch(url) {
    const win = this.win;
    if (!win || win.isDestroyed()) throw new Error('验证窗口已关闭');
    return win.webContents.executeJavaScript(`
      (async () => {
        try {
          const res = await fetch(${JSON.stringify(url)}, {
            credentials: 'include',
            cache: 'no-store',
            redirect: 'follow',
            headers: { 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
          });
          const text = await res.text();
          return {
            ok: res.ok,
            status: res.status,
            mitigated: res.headers.get('cf-mitigated') || '',
            ray: res.headers.get('cf-ray') || '',
            text
          };
        } catch (e) {
          return { ok: false, status: 0, mitigated: '', text: '', error: String((e && e.message) || e) };
        }
      })()
    `);
  }

  static isChallengeText(text) {
    if (!text || text.length > 200000) return false;
    return CHALLENGE_BODY_RE.test(text) || CHALLENGE_TITLE_RE.test((/<title[^>]*>([^<]*)<\/title>/i.exec(text) || [])[1] || '');
  }

  static isLegalBlockText(text) {
    if (!text) return false;
    return LEGAL_BLOCK_RE.test(text.slice(0, 6000));
  }

  /**
   * 取一个站点页面的 HTML。
   * 失败分类：
   *   · 挑战复发  → 重新过验证后重试（retries 次）
   *   · 451 地区封锁 → 立即失败（换节点才有用，重试无意义）
   *   · 404 / 410  → 立即失败，带 notFound 标记（业务层正常处理）
   */
  async fetchHtml(url, { retries = 2 } = {}) {
    const run = async () => {
      let lastErr;
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          // ensureVerified 返回 false 表示验证被取消（用户清了缓存/换了代理）。
          // 这时不要再发请求，也不要把状态覆盖成错误 —— 交给下一次调用重新来。
          const verified = await this.ensureVerified(attempt > 0);
          if (verified === false) {
            throw Object.assign(new Error('站点验证已取消，请重试'), { cancelled: true });
          }

          const result = await this._pageFetch(url);
          const body = result.text || '';

          if (result.error) throw new Error(`请求失败：${result.error}`);

          if (result.status === 451 || PageFetcher.isLegalBlockText(body)) {
            this.stats.regionBlocks++;
            this.ready = false;
            this._setState('blocked', '站点返回 451（地区封锁）');
            throw Object.assign(
              new Error('站点对当前网络出口返回 451（地区封锁），请切换代理节点后重试'),
              { regionBlocked: true, status: 451 }
            );
          }

          if (result.status === 404 || result.status === 410) {
            // 404 是「这个 tag 不存在」的正常结果，不是挑战复发。
            throw Object.assign(new Error(`HTTP ${result.status}`), { status: result.status, notFound: true });
          }

          const challenged = result.mitigated === 'challenge'
            || result.status === 403
            || PageFetcher.isChallengeText(body);

          if (challenged) {
            this.ready = false;
            this.stats.challenges++;
            this.stats.lastError = `站点要求重新验证（HTTP ${result.status || 200}）`;
            this._setState('verifying', '挑战复发，正在重新验证');
            throw Object.assign(new Error('网站要求 Cloudflare 浏览器验证'), { challenge: true });
          }

          if (!result.ok) {
            throw Object.assign(new Error(`HTTP ${result.status}`), { status: result.status });
          }

          this.stats.pages++;
          this.stats.lastPageAt = this.lastUsed = Date.now();
          this._scheduleIdle();
          return body;
        } catch (e) {
          lastErr = e;
          if (e.notFound) throw e;
          if (e.regionBlocked) throw e;      // 换节点才有用，重试只会浪费 30 秒
          if (e.cancelled) throw e;          // 验证被主动取消，重试没有意义

          this.stats.errors++;
          this.stats.lastError = e.message;

          if (attempt < retries) {
            await sleep(800 * (attempt + 1) + Math.random() * 400);
          }
        }
      }
      throw lastErr;
    };

    const task = this.queue.then(run, run);
    this.queue = task.catch(() => {});
    return task;
  }

  /* ------------------------------------------------------------------ */
  /* 诊断                                                                */
  /* ------------------------------------------------------------------ */

  /**
   * 「站点自检」：一次返回所有需要的信息。
   * 先尝试直接抓首页（快），失败再强制验证（慢），最后报告。
   */
  async diagnose() {
    const steps = [];
    const started = Date.now();
    const report = {
      ok: false,
      state: this.state,
      status: 0,
      challenged: false,
      regionBlocked: false,
      latencyMs: 0,
      cookies: [],
      clearanceExpiresIn: 0,
      steps,
      userAgent: identity.USER_AGENT,
      security: identity.diagnostics(),
      error: ''
    };

    const push = (name, detail) => steps.push({ name, detail, at: new Date().toISOString() });

    try {
      push('检查浏览器身份', `UA=${identity.USER_AGENT}`);
      await identity.init();
      push('读取 Client Hints', JSON.stringify(identity.diagnostics()));

      const cookieCache = await this._refreshCookieCache(true);
      report.cookies = cookieCache.list.map((c) => c.name);
      report.clearanceExpiresIn = cookieCache.clearanceExpiry
        ? Math.max(0, Math.round((cookieCache.clearanceExpiry - Date.now()) / 1000))
        : 0;
      push('读取 Cookie', report.cookies.length ? report.cookies.join(', ') : '（空）');

      // 1) 先冷启动验证一次（同时验证窗口、UA、代理）
      const t1 = Date.now();
      const verified = await this.ensureVerified(true);
      if (verified === false) {
        push('站点验证', '已被取消（期间点了「清除验证缓存」或换了代理）');
        report.error = '自检被取消，请重新点一次「站点自检」';
        report.latencyMs = Date.now() - started;
        return report;
      }
      push('通过站点验证', `${Date.now() - t1}ms`);

      // 2) 再用页面 fetch 取首页确认
      const t2 = Date.now();
      const result = await this._pageFetch(this.siteUrl + '/');
      report.status = result.status;
      report.challenged = result.mitigated === 'challenge' || result.status === 403
        || PageFetcher.isChallengeText(result.text);
      report.regionBlocked = result.status === 451 || PageFetcher.isLegalBlockText(result.text);
      report.ok = result.ok && !report.challenged && !report.regionBlocked;
      push('抓取首页', `HTTP ${result.status} · ${(result.text || '').length} 字节 · ${Date.now() - t2}ms`);

      const cookieAfter = await this._refreshCookieCache(true);
      report.cookies = cookieAfter.list.map((c) => c.name);
      report.clearanceExpiresIn = cookieAfter.clearanceExpiry
        ? Math.max(0, Math.round((cookieAfter.clearanceExpiry - Date.now()) / 1000))
        : 0;

      if (!report.ok) {
        report.error = report.regionBlocked
          ? '站点对当前出口返回 451（地区封锁），请切换代理节点'
          : '验证通过但首页仍被挑战，请稍后再试或更换节点';
      }
    } catch (e) {
      report.error = e.message;
      report.regionBlocked = !!e.regionBlocked;
      report.challenged = !!e.challenge;
      push('出错', e.message);
    }

    report.latencyMs = Date.now() - started;
    return report;
  }

  /* ------------------------------------------------------------------ */
  /* 生命周期                                                            */
  /* ------------------------------------------------------------------ */

  _scheduleIdle() {
    clearTimeout(this.idleTimer);
    // 10 分钟不用就关掉窗口，省内存；cookie 留在 persist 分区里，下次直接复用
    this.idleTimer = setTimeout(() => {
      if (Date.now() - this.lastUsed > 9 * 60 * 1000) this.close();
    }, 10 * 60 * 1000);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  /** 只关窗口，不动 epoch / 状态（供验证循环内部换窗口用） */
  _closeWindow() {
    clearTimeout(this.idleTimer);
    clearTimeout(this.refreshTimer);
    if (this.win && !this.win.isDestroyed()) {
      try { this.win.destroy(); } catch { /* ignore */ }
    }
    this.win = null;
    this.ses = null;
    this.ready = false;
  }

  close() {
    this.epoch++;                 // 让任何正在跑的验证作废
    this._closeWindow();
    this.starting = null;
    this._setState('idle', '窗口已关闭');
  }

  /** 代理或验证状态变了：丢掉窗口，下次重新过验证 */
  invalidate() {
    this.close();
    this.cookieCache = { at: 0, list: [], clearanceExpiry: 0 };
    this._setState('idle', '已清除验证缓存，下次抓取会重新验证');
  }
}

module.exports = { PageFetcher };
