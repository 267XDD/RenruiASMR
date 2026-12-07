'use strict';

/**
 * 站点页面抓取器
 *
 * 站点用 Cloudflare 人机验证（cf-mitigated: challenge）。实测结论：
 *   · 主进程 session.fetch —— 无论带不带 cf_clearance cookie 都 403
 *     （它不走渲染进程的 TLS/HTTP2 指纹，Cloudflare 认得出差异）
 *   · **渲染窗口内 fetch —— 正常 200**，因为指纹完整、cookie 天然带上
 *
 * 所以所有「站点 HTML」都必须在一个隐藏窗口里用页面自身的 fetch 去取。
 * 音频分片 / 封面 / m3u8 走 CDN，没有验证，继续用主进程直连。
 */

const { BrowserWindow } = require('electron');

const CHALLENGE_RE = /^(请稍候|Just a moment|Attention Required|检查中|Verifying|One moment)/i;

class PageFetcher {
  constructor({ getSession, siteUrl }) {
    this.getSession = getSession;
    this.siteUrl = siteUrl;
    this.win = null;
    this.ready = false;
    this.starting = null;
    this.queue = Promise.resolve();
    this.lastUsed = 0;
    this.idleTimer = null;
    this.stats = { pages: 0, errors: 0, lastError: '' };
  }

  /* ---------- 窗口 ---------- */

  async _ensureWindow() {
    if (this.win && !this.win.isDestroyed()) return this.win;

    const session = await this.getSession();
    const win = new BrowserWindow({
      show: false,
      skipTaskbar: true,
      width: 1200,
      height: 800,
      webPreferences: {
        session,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        sandbox: true
      }
    });
    win.webContents.setBackgroundThrottling(false);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.on('closed', () => {
      if (this.win === win) { this.win = null; this.ready = false; this.starting = null; }
    });
    this.win = win;
    this.ready = false;
    this.starting = null;
    return win;
  }

  async _isRealPage(win) {
    if (!win || win.isDestroyed()) return false;
    try {
      return await win.webContents.executeJavaScript(`(() => {
        if (!document.body) return false;
        const t = (document.title || '').trim();
        if (${CHALLENGE_RE.toString()}.test(t)) return false;
        if (document.querySelector('#challenge-form, #cf-challenge-running, #cf-please-wait')) return false;
        return document.body.innerHTML.length > 2000;
      })()`);
    } catch { return false; }
  }

  async _waitReal(win, timeout) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (!win || win.isDestroyed()) return false;
      if (await this._isRealPage(win)) return true;
      await new Promise((r) => setTimeout(r, 400));
    }
    return false;
  }

  /** 确保隐藏窗口已经通过 Cloudflare 验证（停在站点页面） */
  async ensureVerified(force = false) {
    if (this.ready && !force && this.win && !this.win.isDestroyed()) return;

    if (this.starting) return this.starting;
    this.starting = (async () => {
      const win = await this._ensureWindow();
      // 挑战有时要 20~40 秒才过（要先加载一堆广告脚本），给足时间
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await win.loadURL(this.siteUrl + '/'); } catch { /* 挑战页会中断导航 */ }
        if (await this._waitReal(win, 90000)) {
          this.ready = true;
          this.starting = null;
          return;
        }
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
      this.starting = null;
      throw new Error('站点验证超时，请检查网络或代理后重试');
    })();

    try {
      await this.starting;
    } catch (e) {
      this.starting = null;
      throw e;
    }
  }

  /* ---------- 抓取 ---------- */

  /**
   * 在隐藏窗口里用页面自身 fetch 取 HTML。
   * 串行执行（共用一个窗口），失败自动重试并重新过验证。
   */
  async fetchHtml(url, { retries = 2 } = {}) {
    const run = async () => {
      let lastErr;
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          await this.ensureVerified(attempt > 0);
          const win = await this._ensureWindow();

          const result = await win.webContents.executeJavaScript(`
            (async () => {
              try {
                const res = await fetch(${JSON.stringify(url)}, {
                  credentials: 'include',
                  cache: 'no-store',
                  headers: { 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
                });
                const text = await res.text();
                return {
                  ok: res.ok,
                  status: res.status,
                  mitigated: res.headers.get('cf-mitigated') || '',
                  text
                };
              } catch (e) {
                return { ok: false, status: 0, mitigated: '', error: String(e && e.message || e) };
              }
            })()
          `);

          if (result.error) throw new Error(`请求失败：${result.error}`);
          if (result.mitigated === 'challenge' || result.status === 403) {
            // 挑战复发了，重来一轮
            this.ready = false;
            throw Object.assign(new Error('网站要求 Cloudflare 浏览器验证（403）'), { challenge: true });
          }
          if (!result.ok) {
            throw Object.assign(new Error(`HTTP ${result.status}`), { status: result.status });
          }

          this.stats.pages++;
          this.lastUsed = Date.now();
          this._scheduleIdle();
          return result.text;
        } catch (e) {
          lastErr = e;
          this.stats.errors++;
          this.stats.lastError = e.message;
          if (attempt < retries) await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
      }
      throw lastErr;
    };

    const task = this.queue.then(run, run);
    this.queue = task.catch(() => {});
    return task;
  }

  _scheduleIdle() {
    clearTimeout(this.idleTimer);
    // 10 分钟不用就关掉隐藏窗口，省内存
    this.idleTimer = setTimeout(() => {
      if (Date.now() - this.lastUsed > 9 * 60 * 1000) this.close();
    }, 10 * 60 * 1000);
  }

  close() {
    clearTimeout(this.idleTimer);
    if (this.win && !this.win.isDestroyed()) {
      try { this.win.destroy(); } catch { /* ignore */ }
    }
    this.win = null;
    this.ready = false;
    this.starting = null;
  }

  /** 代理或验证状态变了：丢掉窗口，下次重新过验证 */
  invalidate() { this.close(); }

  status() {
    return {
      running: !!(this.win && !this.win.isDestroyed()),
      verified: this.ready,
      ...this.stats
    };
  }
}

module.exports = { PageFetcher };
