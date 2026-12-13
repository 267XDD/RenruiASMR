'use strict';

/* global Hls */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  config: null,
  categories: [],
  catLoading: false,
  catRetry: 0,
  tags: [],
  tagsLoading: false,
  tagsLoaded: false,
  cvList: [],
  cvLoaded: false,
  cvScrollTop: 0,
  view: 'home',
  tasks: new Map(),
  detail: null,
  detailRequest: null,
  previewHls: null,
  audio: null,
  searchQuery: '',
  pages: { home: 1, cat: 1, cv: 1, tag: 1, search: 1 },
  current: { catSlug: '', cvSlug: '', cvOrder: '', tagSlug: '' }
};

const imgCache = new Map();
const IMAGE_CACHE_LIMIT = 8 * 1024 * 1024;
let imageCacheBytes = 0;
const gridRequests = new WeakMap();

/* ---------------- 工具 ---------------- */

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function errorMessage(error) {
  return String(error.message || error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}

async function verifySite(retry, url) {
  try {
    if (await window.api.verifySite(url)) await retry();
  } catch (error) {
    toast('无法完成网站验证', errorMessage(error), 'err');
  }
}

/* ---------------- 站点自检（Cloudflare 诊断） ---------------- */

const SITE_STATE_TEXT = {
  idle: '未检测',
  verifying: '验证中',
  ready: '正常',
  blocked: '地区受限',
  error: '异常'
};

function fmtDuration(sec) {
  if (!sec || sec <= 0) return '已过期';
  if (sec < 90) return `${sec} 秒`;
  if (sec < 5400) return `${Math.round(sec / 60)} 分钟`;
  return `${(sec / 3600).toFixed(1)} 小时`;
}

function renderSiteState(status) {
  const badge = $('#siteState');
  if (!badge || !status) return;
  const state = status.state || 'idle';
  badge.textContent = SITE_STATE_TEXT[state] || state;
  badge.dataset.state = state;
  const hint = $('#siteStateText');
  if (hint) {
    hint.textContent = status.detail
      || (state === 'ready' ? 'Cloudflare 验证已通过，正在共用同一个窗口抓取站点页面。'
        : state === 'verifying' ? '正在通过 Cloudflare 验证，必要时会短暂弹出验证窗口并自动关闭。'
          : 'Cloudflare 验证由软件自动完成。遇到「请稍候…」或加载失败时，先点下面的「站点自检」。');
  }
}

function renderSiteReport(report) {
  renderSiteState({
    state: report.ok ? 'ready' : report.regionBlocked ? 'blocked' : report.challenged ? 'verifying' : 'error',
    detail: report.error || ''
  });
  const box = $('#siteDetail');
  if (!box) return;
  const sec = report.security || {};
  const badge = (label, value, cls = '') => `<div><span class="k">${esc(label)}</span><span class="${cls}">${esc(value)}</span></div>`;
  box.innerHTML = [
    badge('结果', report.ok ? '通过' : (report.error || '失败'), report.ok ? 'ok' : 'err'),
    badge('耗时', `${report.latencyMs} ms`),
    badge('首页状态', report.status ? `HTTP ${report.status}` : '未取到'),
    badge('Cookie', report.cookies?.length ? report.cookies.join(', ') : '（空）'),
    badge('cf_clearance', report.clearanceExpiresIn ? `剩余 ${fmtDuration(report.clearanceExpiresIn)}` : '无'),
    badge('内核', sec.chrome ? `Chromium ${sec.chrome}` : '未知', sec.kernelOutdated ? 'err' : ''),
    sec.kernelOutdated ? badge('警告', '内核过旧，Cloudflare 会持续挑战，请升级 Electron', 'err') : '',
    sec.lastError ? badge('错误', sec.lastError, 'warn') : '',
    '<div class="site-detail-full k" style="margin-top:5px">过程</div>',
    ...(report.steps || []).map((s) => `<div class="site-detail-full">· <span class="k">${esc(s.name)}</span> ${esc(s.detail)}</div>`)
  ].join('');
  box.hidden = false;
}

let siteDiagBusy = false;

async function runSiteDiagnose() {
  if (siteDiagBusy) return;
  siteDiagBusy = true;
  const btn = $('#btnSiteDiagnose');
  const box = $('#siteDetail');
  const old = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = '自检中…'; }
  renderSiteState({ state: 'verifying', detail: '正在验证并抓取首页，交互式挑战时最多需要 2 分钟…' });
  try {
    const report = await window.api.diagnoseSite();
    renderSiteReport(report);
    if (report.ok) toast('站点连接正常', `验证 + 首页 ${report.latencyMs}ms`, 'ok');
    else toast('站点自检发现问题', report.error, 'err');
  } catch (error) {
    renderSiteState({ state: 'error', detail: errorMessage(error) });
    toast('站点自检失败', errorMessage(error), 'err');
  } finally {
    siteDiagBusy = false;
    if (btn) { btn.disabled = false; btn.textContent = old || '站点自检'; }
    if (box && !box.children.length) box.hidden = true;
  }
}

async function refreshSiteStatus() {
  try { renderSiteState(await window.api.siteStatus()); } catch { /* 老版本主进程没这个接口时忽略 */ }
}

async function resetSite() {
  const btn = $('#btnSiteReset');
  if (btn) btn.disabled = true;
  try {
    await window.api.resetSite();
    const box = $('#siteDetail');
    if (box) { box.hidden = true; box.innerHTML = ''; }
    renderSiteState({ state: 'idle', detail: '已清除站点验证缓存与 Cookie，下次抓取会重新过验证。' });
    toast('已清除验证缓存', '下次打开站点会重新验证一次', 'ok');
  } catch (error) {
    toast('清除缓存失败', errorMessage(error), 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function containsKana(text) {
  return /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text || '');
}

function fmtBytes(n) {
  if (!n || n < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}

function fmtTime(sec) {
  if (!isFinite(sec) || sec <= 0) return '—';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function fmtDuration(sec) {
  if (!isFinite(sec) || sec <= 0) return '';
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`;
  if (m > 0) return s > 0 ? `${m} 分 ${s} 秒` : `${m} 分钟`;
  return `${s} 秒`;
}

function fmtWorkDate(d) {
  // 261122 -> 2026-11-22
  const s = String(d || '');
  if (!/^\d{6}$/.test(s)) return s;
  return `20${s.slice(0, 2)}-${s.slice(2, 4)}-${s.slice(4, 6)}`;
}

function toast(title, text = '', kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = `<div class="bar-dot"></div><div class="t-body"><div class="t-title">${esc(title)}</div>${text ? `<div class="t-text">${esc(text)}</div>` : ''}</div>`;
  const toasts = $('#toasts');
  const openDialogs = $$('dialog[open]');
  (openDialogs.at(-1) || document.body).appendChild(toasts);
  toasts.appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 220);
  }, kind === 'err' ? 5200 : 3200);
}

/** 复制文本到剪贴板，兼容 clipboard API 不可用的情况 */
async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 落到下面的兜底方案 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/* ---------------- 图片（带 base64 回退） ---------------- */

function loadImage(imgEl, url, referer) {
  const frame = imgEl.parentElement;
  const fail = () => {
    imgEl.onload = imgEl.onerror = null;
    frame?.classList.add('ready');
    imgEl.remove();
  };
  if (!url) { fail(); return; }
  imgEl.referrerPolicy = 'no-referrer';
  imgEl.onload = () => {
    frame?.classList.add('ready');
    imgEl.onload = imgEl.onerror = null;
  };
  imgEl.onerror = async () => {
    if (!imgEl.isConnected) { fail(); return; }
    imgEl.onerror = fail;
    // CDN 需要 Referer，退回主进程取图
    try {
      let b64 = imgCache.get(url);
      if (!b64) {
        b64 = await window.api.image(url, referer);
        if (!imgEl.isConnected) return;
        if (b64.length <= IMAGE_CACHE_LIMIT) {
          imageCacheBytes -= imgCache.get(url)?.length || 0;
          imgCache.delete(url);
          imgCache.set(url, b64);
          imageCacheBytes += b64.length;
          while (imageCacheBytes > IMAGE_CACHE_LIMIT || imgCache.size > 80) {
            const oldest = imgCache.keys().next().value;
            imageCacheBytes -= imgCache.get(oldest).length;
            imgCache.delete(oldest);
          }
        }
      } else {
        imgCache.delete(url);
        imgCache.set(url, b64);
      }
      if (imgEl.isConnected) imgEl.src = b64;
    } catch {
      fail();
    }
  };
  imgEl.src = url;
}

const io = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const img = e.target;
    io.unobserve(img);
    loadImage(img, img.dataset.src, img.dataset.ref);
  }
}, { rootMargin: '300px' });

/* ---------------- 视图切换 ---------------- */

function setView(name) {
  const content = $('#content');
  if (state.view === 'cv' && name !== 'cv') state.cvScrollTop = content.scrollTop;
  const scrollTop = name === 'cv'
    ? (state.view === 'cv' ? content.scrollTop : state.cvScrollTop)
    : 0;
  state.view = name;
  $$('.nav-item').forEach((b) => {
    const active = b.dataset.view === name;
    b.classList.toggle('active', active);
    if (active) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  const map = {
    home: 'view-home', categories: 'view-categories', cv: 'view-cv', tags: 'view-tags',
    library: 'view-library', downloads: 'view-downloads', settings: 'view-settings', search: 'view-search'
  };
  for (const [k, id] of Object.entries(map)) $('#' + id).hidden = k !== name;
  content.scrollTo({ top: scrollTop, behavior: 'instant' });
  if (name === 'home') scheduleHomeActors();
  if (name === 'library') void loadLibrary();
  if (name === 'downloads') {
    renderTasks();
    if (downloadTab === 'history') void loadDownloadHistory();
  }
  if (name === 'settings') {
    fillSettings();
    void refreshSiteStatus();
  }
  if (name === 'cv' && !state.cvLoaded) loadCvList();
  if (name === 'tags' && !state.tagsLoaded) loadTags();
  // 首页更新也会填充分类。单独打开分类页时允许主动补载。
  if (name === 'categories' && !state.categories.length && !state.catLoading) loadCategories();
}

/* ---------------- 作品卡片 ---------------- */

function actorLinks(actors, className) {
  // Cached and indexed names may still include closing punctuation from the title.
  const names = new Map();
  for (const actor of actors || []) {
    const jp = (actor.jp || '').replace(/^[\s【\[「『［]+/, '').split(/[】\]」』］]/, 1)[0].trim();
    if (jp && !names.get(jp)) names.set(jp, actor.slug);
  }
  return [...names].map(([jp, slug]) => {
    const name = esc(jp);
    return slug
      ? `<button type="button" lang="ja" class="${className}" data-cv="${esc(slug)}" title="查看 ${name} 的全部作品">${name}</button>`
      : `<span lang="ja" class="${className}">${name}</span>`;
  }).join('、');
}

function cardActorHtml(card) {
  return actorLinks(card.cvList || card.cvTags, 'card-cv');
}

function cardHtml(card, ref) {
  const grade = card.cats.find((c) => /^(NSFW|SFW|R-15|R-18G)$/i.test(c)) || card.cats[0] || '';
  const gradeClass = /^NSFW/i.test(grade) ? 'nsfw'
    : /^SFW/i.test(grade) || /全年/i.test(grade) ? 'sfw'
    : /^R-15/i.test(grade) ? 'r15'
    : /R-18G/i.test(grade) ? 'guro' : '';
  const actor = cardActorHtml(card);
  return `
    <article class="card-post" data-link="${esc(card.link)}" data-card-id="${esc(card.id)}">
      <div class="card-thumb${card.img ? '' : ' ready'}">
        <div class="ph"><svg viewBox="0 0 24 24"><path d="M4 5h16v14H4z"/><path d="m4 15 4.5-4.5L12 14l2.5-2.5L20 17"/><circle cx="8.5" cy="8.5" r="1.3"/></svg></div>
        ${card.img ? `<img class="lazy-img" alt="" data-src="${esc(card.img)}" data-ref="${esc(ref)}">` : ''}
        ${grade ? `<span class="card-badge ${gradeClass}">${esc(grade)}</span>` : ''}
        <div class="card-actions">
          <button class="quick-dl" title="下载音频" data-quick="${esc(card.link)}">
            <svg viewBox="0 0 24 24" style="width:16px;height:16px;stroke-width:2.2"><path d="M12 4v10m0 0 3.5-3.5M12 14l-3.5-3.5M5 18h14"/></svg>
          </button>
        </div>
      </div>
      <div class="card-body">
        <h3 class="card-title"${containsKana(card.title) ? ' lang="ja"' : ''}><button class="card-open" title="${esc(card.title)}">${esc(card.title)}</button></h3>
        <div class="card-meta">
          ${card.rj ? `<span class="card-rj">${esc(card.rj)}</span>` : ''}
          <span class="card-actors">${actor}</span>
        </div>
      </div>
    </article>`;
}

function renderCards(container, cards, ref, emptyText = '没有找到作品') {
  $$('img.lazy-img', container).forEach((img) => io.unobserve(img));
  if (!cards.length) {
    container.innerHTML = `<div class="err-row">${esc(emptyText)}</div>`;
    return;
  }
  container.innerHTML = cards.map((c) => cardHtml(c, ref)).join('');
  $$('img.lazy-img', container).forEach((img) => io.observe(img));

  $$('.card-post', container).forEach((el) => {
    el.addEventListener('click', async (e) => {
      const actor = e.target.closest('.card-cv[data-cv]');
      if (actor) {
        setView('cv');
        if (!state.cvLoaded) await loadCvList();
        openCv(actor.dataset.cv);
        return;
      }
      const quick = e.target.closest('[data-quick]');
      if (quick) {
        e.stopPropagation();
        quickDownload(quick.dataset.quick);
        return;
      }
      $('.card-open', el).focus({ preventScroll: true });
      openDetail(el.dataset.link);
    });
  });
}

function renderSkeleton(container, n = 12) {
  $$('img.lazy-img', container).forEach((img) => io.unobserve(img));
  container.innerHTML = Array.from({ length: n }, () => `
    <article class="card-post card-skeleton" aria-hidden="true">
      <div class="card-thumb"></div>
      <div class="card-body">
        <div class="skeleton-title"><i></i><i></i></div>
        <div class="skeleton-meta"></div>
      </div>
    </article>`).join('');
}

/* ---------------- 分页 ---------------- */

function renderPager(container, { currentPage, maxPage }) {
  if (maxPage <= 1) { container.innerHTML = ''; return; }
  const pages = new Set([1, maxPage, currentPage, currentPage - 1, currentPage + 1]);
  const list = [...pages].filter((p) => p >= 1 && p <= maxPage).sort((a, b) => a - b);
  let html = `<button data-pg="${currentPage - 1}" ${currentPage <= 1 ? 'disabled' : ''}>上一页</button>`;
  let prev = 0;
  for (const p of list) {
    if (prev && p - prev > 1) html += `<span class="pg-info">…</span>`;
    html += `<button data-pg="${p}" ${p === currentPage ? 'class="active" aria-current="page"' : ''}>${p}</button>`;
    prev = p;
  }
  html += `<button data-pg="${currentPage + 1}" ${currentPage >= maxPage ? 'disabled' : ''}>下一页</button>`;
  html += `<span class="pg-info">共 ${maxPage} 页</span>`;
  container.innerHTML = html;
}

function startGridRequest(grid, pager, skeletonCount) {
  const request = Symbol();
  gridRequests.set(grid, request);
  grid.setAttribute('aria-busy', 'true');
  pager.innerHTML = '';
  renderSkeleton(grid, skeletonCount);
  return () => gridRequests.get(grid) === request;
}

function renderLoadError(grid, title, error, retry) {
  const message = errorMessage(error);
  const challenge = message.includes('Cloudflare 浏览器验证');
  const proxyFailed = message.startsWith('无法连接代理 ');
  grid.innerHTML = `<div class="err-row">${title}：${esc(message)}
    <div class="err-actions">
      <button class="btn" data-retry>重试</button>
      ${challenge ? '<button class="btn ghost" data-verify-site>在软件内验证</button>' : ''}
      ${proxyFailed ? '<button class="btn ghost" data-proxy-settings>打开代理设置</button>' : ''}
    </div></div>`;
  $('[data-retry]', grid).onclick = retry;
  const verify = $('[data-verify-site]', grid);
  if (verify) verify.onclick = () => verifySite(retry);
  const settings = $('[data-proxy-settings]', grid);
  if (settings) settings.onclick = () => setView('settings');
}

/* ---------------- 首页 ---------------- */

const HOME_CACHE_KEY = 'renrui:home:v6';
const HOME_CACHE_FRESH_MS = 2 * 60 * 1000;
let homeFirstPage = null;
let homeActorTimer;
let pendingHomeActors;

function readHomeCache() {
  try {
    const data = JSON.parse(localStorage.getItem(HOME_CACHE_KEY));
    if (data?.currentPage === 1 && Number.isInteger(data.maxPage) && data.cards?.length &&
        data.cards.every((card) => typeof card.id === 'string' && Array.isArray(card.cats))) return data;
  } catch {}
  return null;
}

function saveHomeCache(data) {
  if (data.currentPage !== 1 || !data.cards.length) return;
  homeFirstPage = data;
  try { localStorage.setItem(HOME_CACHE_KEY, JSON.stringify(data)); } catch {}
}

function acceptCategories(categories) {
  if (!Array.isArray(categories) || !categories.length) return;
  state.categories = categories;
  writeListCache({ categories });
  renderCategories();
}

function renderHomePage(data) {
  const pager = $('#homePager');
  state.pages.home = data.currentPage;
  renderCards($('#homeGrid'), data.cards, 'https://japaneseasmr.com/');
  renderPager(pager, data);
  $$('button[data-pg]', pager).forEach((b) => b.addEventListener('click', () => loadHome(+b.dataset.pg)));
}

async function loadHomeActors(data, isCurrent) {
  const pending = data.cards.filter(card => card.cv &&
    (!card.cvList?.length || card.cvList.some(a => !a.jp || !a.slug)));
  if (!pending.length) return;
  try {
    const rows = new Map($$('#homeGrid [data-card-id]').map(row => [row.dataset.cardId, row]));
    async function worker() {
      while (pending.length && isCurrent()) {
        const card = pending.shift();
        const { id, cv, cvTags } = card;
        const [match] = await window.api.enrichCardActors([{ id, cv, cvTags }]);
        if (!isCurrent() || !match) continue;
        const row = rows.get(String(id));
        if (!row?.isConnected) continue;
        const before = cardActorHtml(card);
        card.cvList = match.cvList;
        const after = cardActorHtml(card);
        if (before !== after) $('.card-actors', row).innerHTML = after;
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
    if (isCurrent()) saveHomeCache(data);
  } catch { /* 声优信息补充失败时仍可浏览作品。 */ }
}

function scheduleHomeActors() {
  clearTimeout(homeActorTimer);
  if (!pendingHomeActors || state.view !== 'home') return;
  homeActorTimer = setTimeout(() => {
    if (state.view !== 'home') return;
    const run = pendingHomeActors;
    pendingHomeActors = null;
    run?.();
  }, 0);
}

function queueHomeActors(data, isCurrent) {
  pendingHomeActors = () => {
    if (isCurrent()) void loadHomeActors(data, isCurrent);
  };
  scheduleHomeActors();
}

async function loadHome(page = 1, { startup = false } = {}) {
  clearTimeout(homeActorTimer);
  pendingHomeActors = null;
  const grid = $('#homeGrid');
  const pager = $('#homePager');
  const sub = $('#homeSub');
  const verify = $('#homeVerifySite');
  const proxySettings = $('#homeProxySettings');
  verify.hidden = true;
  proxySettings.hidden = true;
  verify.onclick = () => verifySite(() => loadHome(page));
  proxySettings.onclick = () => setView('settings');
  sub.removeAttribute('title');
  if (state.view === 'home') $('#content').scrollTo({ top: 0, behavior: 'instant' });
  const cached = page === 1 ? (homeFirstPage || readHomeCache()) : null;
  let isCurrent;
  if (cached) {
    const request = Symbol();
    gridRequests.set(grid, request);
    isCurrent = () => gridRequests.get(grid) === request;
    if (state.pages.home !== 1 || !$('.card-open', grid)) renderHomePage(cached);
    grid.removeAttribute('aria-busy');
    const age = Date.now() - cached.savedAt;
    if (startup && age >= 0 && age < HOME_CACHE_FRESH_MS) {
      sub.textContent = `第 ${cached.currentPage} 页 · 共 ${cached.maxPage} 页`;
      queueHomeActors(cached, isCurrent);
      return;
    }
    sub.textContent = '正在更新 · 显示上次加载的作品';
  } else {
    sub.textContent = `正在加载第 ${page} 页…`;
    isCurrent = startGridRequest(grid, pager, 12);
  }
  try {
    if (startup) {
      await window.api.waitForWindow();
      if (!isCurrent()) return;
    }
    const { categories, ...data } = await window.api.browse({
      kind: 'home', page, deferActors: true, includeCategories: page === 1
    });
    if (!isCurrent()) return;
    acceptCategories(categories);
    data.currentPage ||= page;
    const previous = new Map(cached?.cards.map((card) => [card.id, card]));
    for (const card of data.cards) {
      const old = previous.get(card.id);
      if (old?.cvList?.length && old.cv === card.cv && old.cvList.every(a => a.jp) &&
          !card.cvList?.every(a => a.jp && a.slug) && JSON.stringify(old.cvTags) === JSON.stringify(card.cvTags)) {
        card.cvList = old.cvList;
      }
    }
    sub.textContent = `第 ${data.currentPage} 页 · 共 ${data.maxPage} 页`;
    if (!cached || cached.maxPage !== data.maxPage ||
        JSON.stringify(cached.cards) !== JSON.stringify(data.cards)) renderHomePage(data);
    data.savedAt = Date.now();
    saveHomeCache(data);
    queueHomeActors(data, isCurrent);
  } catch (e) {
    if (!isCurrent()) return;
    sub.textContent = cached ? '更新失败 · 显示上次加载的作品' : '';
    sub.title = cached ? errorMessage(e) : '';
    if (cached) {
      const message = errorMessage(e);
      if (message.includes('Cloudflare 浏览器验证')) {
        sub.textContent = '网站要求浏览器验证 · 显示上次加载的作品';
        verify.hidden = false;
      } else if (message.startsWith('无法连接代理 ')) {
        sub.textContent = '代理连接失败 · 显示上次加载的作品';
        proxySettings.hidden = false;
      }
    } else {
      renderLoadError(grid, '加载失败', e, () => loadHome(page));
    }
  } finally {
    if (isCurrent()) grid.removeAttribute('aria-busy');
  }
}

/* ---------------- 分类 ---------------- */

/* 本地缓存：分类/标签很少变，缓存后启动能立刻画出来，再去后台刷新 */
const CACHE_KEY = 'renrui:lists:v1';
function readListCache() {
  try { return JSON.parse(localStorage.getItem(CACHE_KEY) || '{}') || {}; } catch { return {}; }
}
function writeListCache(patch) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ ...readListCache(), ...patch }));
  } catch {}
}

function renderCategories() {
  const sidebar = $('#catList');
  const top = state.categories.filter((c) => /^rating\//.test(c.slug) || ['requested', 'otokonoko', 'futanari'].includes(c.slug));
  const colors = {
    'rating/sfw': '--ok',
    'rating/r-15': '--rating-15',
    'rating/maniax': '--err',
    'rating/extreme': '--rating-18g',
    requested: '--warn',
    otokonoko: '--category-otokonoko',
    futanari: '--category-futanari'
  };
  sidebar.innerHTML = `<div class="sidebar-title">分级</div>` + top.map((c) => `
    <button class="cat-item" data-cat="${esc(c.slug)}">
      <i class="cat-dot" style="background:var(${Object.hasOwn(colors, c.slug) ? colors[c.slug] : '--placeholder'})"></i>
      <span>${esc(c.label)}</span>
    </button>`).join('');
  $$('#catList .cat-item').forEach((b) => b.addEventListener('click', () => {
    setView('categories');
    openCategory(b.dataset.cat);
  }));

  const cards = $('#categoryCards');
  cards.innerHTML = state.categories.map((c) => `
    <button class="cat-card" data-cat="${esc(c.slug)}">
      <b>${esc(c.label)}</b>
      <small>${esc(c.raw && c.raw !== c.label ? c.raw : '浏览该分类')}</small>
    </button>`).join('');
  $$('#categoryCards .cat-card').forEach((b) => b.addEventListener('click', () => openCategory(b.dataset.cat)));
}

async function loadCategories() {
  // 先拿缓存把界面画出来，避免启动时空一片
  if (!state.categories.length) {
    const cached = readListCache().categories;
    if (Array.isArray(cached) && cached.length) {
      state.categories = cached;
      renderCategories();
    }
  }
  if (state.catLoading) return;
  state.catLoading = true;
  try {
    state.categories = await window.api.categories();
    writeListCache({ categories: state.categories });
    state.catRetry = 0;
  } catch (e) {
    // 抓取失败时不要清空已有数据，也别把界面刷成空白；
    // 启动瞬间网络/代理还没就绪很常见，稍后自动重试即可。
    const message = errorMessage(e);
    toast('分类加载失败', message, 'err');
    state.catLoading = false;
    if (!message.includes('Cloudflare 浏览器验证') && !state.categories.length && (state.catRetry || 0) < 3) {
      state.catRetry = (state.catRetry || 0) + 1;
      const delay = 4000 * state.catRetry;
      setTimeout(() => { loadCategories(); }, delay);
    }
    return;
  }
  state.catLoading = false;
  renderCategories();
}

async function openCategory(slug, page = 1) {
  state.current.catSlug = slug;
  const cat = state.categories.find((c) => c.slug === slug);
  const grid = $('#catGrid');
  const pager = $('#catPager');
  $('#catSubHead').hidden = false;
  $('#catSubTitle').textContent = cat ? cat.label : slug;
  $('#catSubDesc').textContent = '点击卡片查看详情与音频预览';
  const isCurrent = startGridRequest(grid, pager, 8);
  if (state.view === 'categories') $('#catSubHead').scrollIntoView({ block: 'start' });
  try {
    const data = await window.api.browse({ kind: 'category', slug, page });
    if (!isCurrent()) return;
    state.pages.cat = data.currentPage || page;
    renderCards(grid, data.cards, 'https://japaneseasmr.com/');
    renderPager(pager, data);
    $$('button[data-pg]', pager).forEach((b) => b.addEventListener('click', () => openCategory(slug, +b.dataset.pg)));
    if (state.view === 'categories') $('#catSubHead').scrollIntoView({ block: 'start' });
  } catch (e) {
    if (isCurrent()) renderLoadError(grid, '加载失败', e, () => openCategory(slug, page));
  } finally {
    if (isCurrent()) grid.removeAttribute('aria-busy');
  }
}

/* ---------------- 标签 ---------------- */

async function loadTags() {
  if (state.tagsLoading) return;
  state.tagsLoading = true;
  const cloud = $('#tagCloud');
  cloud.innerHTML = `<div class="loading-row"><span class="spinner"></span>加载标签…</div>`;
  try {
    state.tags = await window.api.tags();
    state.tagsLoaded = true;
  } catch (e) {
    state.tagsLoaded = false;
    renderLoadError(cloud, '标签加载失败', e, loadTags);
    return;
  } finally {
    state.tagsLoading = false;
  }
  $('#tagCount').textContent = state.tags.length;
  cloud.innerHTML = state.tags.map((t) => `<button class="tag-chip${t.slug === state.current.tagSlug ? ' active' : ''}" data-tag="${esc(t.slug)}">${esc(t.label)}</button>`).join('');
  $$('.tag-chip', cloud).forEach((b) => b.addEventListener('click', () => openTag(b.dataset.tag)));
}

async function openTag(slug, page = 1) {
  state.current.tagSlug = slug;
  const tag = state.tags.find((t) => t.slug === slug);
  $('#tagSubHead').hidden = false;
  $('#tagSubTitle').textContent = '#' + (tag ? tag.label : slug);
  $$('.tag-chip').forEach((b) => b.classList.toggle('active', b.dataset.tag === slug));
  const grid = $('#tagGrid');
  const pager = $('#tagPager');
  const isCurrent = startGridRequest(grid, pager, 8);
  if (state.view === 'tags') $('#tagSubHead').scrollIntoView({ block: 'start' });
  try {
    const data = await window.api.browse({ kind: 'tag', tag: slug, page });
    if (!isCurrent()) return;
    state.pages.tag = data.currentPage || page;
    renderCards(grid, data.cards, 'https://japaneseasmr.com/');
    renderPager(pager, data);
    $$('button[data-pg]', pager).forEach((b) => b.addEventListener('click', () => openTag(slug, +b.dataset.pg)));
    if (state.view === 'tags') $('#tagSubHead').scrollIntoView({ block: 'start' });
  } catch (e) {
    if (isCurrent()) renderLoadError(grid, '加载失败', e, () => openTag(slug, page));
  } finally {
    if (isCurrent()) grid.removeAttribute('aria-busy');
  }
}

/* ---------------- 声优 ---------------- */

async function loadCvList(force = false) {
  const grid = $('#cvGrid');
  grid.innerHTML = `<div class="loading-row"><span class="spinner"></span>加载声优列表…</div>`;
  try {
    if (force || !state.cvList.length) {
      state.cvList = await window.api.cvList();
    }
  } catch (e) {
    renderLoadError(grid, '声优列表加载失败', e, () => loadCvList(force));
    return;
  }
  state.cvLoaded = true;
  $('#cvCount').textContent = state.cvList.length;
  renderCvList();
}

function renderCvList() {
  const grid = $('#cvGrid');
  const q = ($('#cvFilter').value || '').trim().toLowerCase();
  const list = q
    ? state.cvList.filter((c) =>
      (c.jp || '').toLowerCase().includes(q) ||
      (c.en || '').toLowerCase().includes(q) ||
      (c.raw || '').toLowerCase().includes(q))
    : state.cvList;

  $('#cvHint').textContent = q ? `筛选到 ${list.length} 位` : '';

  if (!list.length) {
    grid.innerHTML = `<div class="err-row">没有匹配的声优</div>`;
    return;
  }

  grid.innerHTML = list.map((c) => `
    <button type="button" class="cv-card${c.slug === state.current.cvSlug ? ' active' : ''}" data-cv="${esc(c.slug)}">
      <span class="cv-jp"${c.jp ? ' lang="ja"' : ''}>${esc(c.jp || c.en)}</span>
      ${c.jp && c.en && c.en !== c.jp ? `<span class="cv-en">${esc(c.en)}</span>` : ''}
    </button>`).join('');
}

async function openCv(slug, page = 1, orderby = '') {
  state.current.cvSlug = slug;
  state.current.cvOrder = orderby;
  const cv = state.cvList.find((c) => c.slug === slug) || { slug, label: slug, en: slug, jp: '' };

  $('#cvSubHead').hidden = false;
  $('#cvSubTitle').textContent = cv.jp || cv.en || slug;
  $('#cvSubDesc').textContent = cv.jp && cv.en && cv.en !== cv.jp
    ? `${cv.en} · 该声优的全部作品`
    : '该声优的全部作品';
  $('#btnCvOrder').textContent = orderby === 'oldest' ? '切换为最新发布' : '切换为最早发布';

  $$('.cv-card').forEach((b) => b.classList.toggle('active', b.dataset.cv === slug));

  const grid = $('#cvPostGrid');
  const pager = $('#cvPager');
  const isCurrent = startGridRequest(grid, pager, 8);
  if (state.view === 'cv') $('#cvSubHead').scrollIntoView({ block: 'start' });

  try {
    // 站点只提供「最新在前」。要「最早在前」就把各页拉全后整体倒序。
    if (orderby === 'oldest') {
      const all = await fetchAllCvPosts(slug);
      if (!isCurrent()) return;
      all.reverse();
      state.cvAllPosts = all;
      state.pages.cv = Math.max(1, Math.min(page, Math.ceil(all.length / 16)));
      renderCvPostsPage(state.pages.cv);
    } else {
      const data = await window.api.browse({ kind: 'cv', tag: slug, page });
      if (!isCurrent()) return;
      state.cvAllPosts = null;
      state.pages.cv = data.currentPage || page;
      renderCards(grid, data.cards, 'https://japaneseasmr.com/');
      renderPager(pager, data);
      $$('button[data-pg]', pager).forEach((b) => b.addEventListener('click', () => openCv(slug, +b.dataset.pg, orderby)));
      if (state.view === 'cv') $('#cvSubHead').scrollIntoView({ block: 'start' });
    }
  } catch (err) {
    if (isCurrent()) renderLoadError(grid, '加载失败', err, () => openCv(slug, page, orderby));
  } finally {
    if (isCurrent()) grid.removeAttribute('aria-busy');
  }
}

/** 把某声优的全部作品拉到本地（用于倒序） */
async function fetchAllCvPosts(slug) {
  const first = await window.api.browse({ kind: 'cv', tag: slug, page: 1 });
  const all = [...first.cards];
  for (let p = 2; p <= Math.min(first.maxPage, 20); p++) {
    const d = await window.api.browse({ kind: 'cv', tag: slug, page: p });
    all.push(...d.cards);
  }
  return all;
}

/** 本地分页渲染（倒序模式用） */
function renderCvPostsPage(page) {
  const all = state.cvAllPosts || [];
  const per = 16;
  const total = Math.max(1, Math.ceil(all.length / per));
  const slice = all.slice((page - 1) * per, page * per);
  const grid = $('#cvPostGrid');
  const pager = $('#cvPager');
  renderCards(grid, slice, 'https://japaneseasmr.com/');
  renderPager(pager, { currentPage: page, maxPage: total });
  $$('button[data-pg]', pager).forEach((b) => b.addEventListener('click', () => {
    state.pages.cv = +b.dataset.pg;
    renderCvPostsPage(+b.dataset.pg);
  }));
  if (state.view === 'cv') $('#cvSubHead').scrollIntoView({ block: 'start' });
}

/* ---------------- 搜索 ---------------- */

async function doSearch(q, page = 1) {
  state.searchQuery = q;
  setView('search');
  const grid = $('#searchGrid');
  const pager = $('#searchPager');
  $('#searchTitle').textContent = `搜索：${q}`;
  $('#searchSub').textContent = '正在搜索…';
  const isCurrent = startGridRequest(grid, pager, 8);
  try {
    const data = await window.api.browse({ query: q, page });
    if (!isCurrent()) return;
    state.pages.search = data.currentPage || page;
    $('#searchSub').textContent = data.cards.length ? `第 ${state.pages.search} 页 · 共 ${data.maxPage} 页` : '没有匹配的作品';
    renderCards(grid, data.cards, 'https://japaneseasmr.com/', '没有找到相关作品，试试日文原名或声优名');
    renderPager(pager, data);
    $$('button[data-pg]', pager).forEach((b) => b.addEventListener('click', () => doSearch(q, +b.dataset.pg)));
  } catch (e) {
    if (!isCurrent()) return;
    $('#searchSub').textContent = '';
    renderLoadError(grid, '搜索失败', e, () => doSearch(q, page));
  } finally {
    if (isCurrent()) grid.removeAttribute('aria-busy');
  }
}

/* ---------------- 详情 ---------------- */

async function openDetail(link) {
  const modal = $('#detail');
  const request = Symbol();
  state.detailRequest = request;
  state.detail = null;
  stopPreview();
  $('#dTitle').removeAttribute('lang');
  $('#dTitle').textContent = '加载中…';
  $('#dBadges').innerHTML = '';
  $('#dMeta').innerHTML = '';
  $('#dChapters').innerHTML = '';
  $('#dChapCount').textContent = '';
  $('#dTags').innerHTML = '';
  $('#dDesc').textContent = '';
  $('#dCover').innerHTML = '';
  $('#pStatus').textContent = '正在解析音轨…';
  $('#pTrack').removeAttribute('lang');
  $('#pTrack').textContent = '预览加载中…';
  const bar = $('#pBar');
  bar.max = 0;
  bar.value = 0;
  bar.disabled = true;
  bar.style.setProperty('--progress', '0%');
  bar.removeAttribute('aria-valuetext');
  $('#pCur').textContent = '00:00';
  $('#pDur').textContent = '00:00';
  $('#btnPlay').disabled = true;
  $('#btnDownload').disabled = true;
  const openSite = $('#btnOpenSite');
  openSite.textContent = '在浏览器打开';
  openSite.disabled = true;
  if (!modal.open) modal.showModal();
  $('.modal-body', modal).scrollTop = 0;

  let post;
  try {
    post = await window.api.post(link);
  } catch (e) {
    if (state.detailRequest !== request) return;
    $('#dTitle').textContent = '加载失败';
    const message = errorMessage(e);
    $('#dMeta').textContent = message;
    $('#pTrack').textContent = '试听不可用';
    $('#pStatus').textContent = '';
    if (message.includes('Cloudflare 浏览器验证')) {
      openSite.textContent = '在软件内验证';
      openSite.onclick = () => verifySite(() => openDetail(link), link);
    } else {
      openSite.onclick = () => window.api.openExternal(link);
    }
    openSite.disabled = false;
    return;
  }
  if (state.detailRequest !== request) return;
  state.detail = post;

  const title = post.title || post.workTitle || '未命名';
  $('#dTitle').textContent = title;
  if (containsKana(title)) $('#dTitle').lang = 'ja';
  const badges = [];
  post.cats.forEach((c) => {
    const cls = /^NSFW/i.test(c) ? 'hot' : '';
    badges.push(`<span class="badge ${cls}">${esc(c)}</span>`);
  });
  if (post.circle) badges.push(`<span class="badge">${esc(post.circle)}</span>`);
  $('#dBadges').innerHTML = badges.join('');

  const links = actorLinks(post.cvList, 'cv-link');
  const cvHtml = links ? `<span class="cv-cell">声优 <span>${links}</span></span>` : '';

  $('#dMeta').innerHTML = [
    post.rj ? `<span>RJ 号 <b>${esc(post.rj)}</b></span>` : '',
    cvHtml,
    post.workDate ? `<span>发售 <b>${esc(fmtWorkDate(post.workDate))}</b></span>` : (post.date ? `<span>发布 <b>${esc(post.date)}</b></span>` : '')
  ].filter(Boolean).join('');

  // 点击声优名 → 关闭详情，跳到声优页
  $$('#dMeta .cv-link[data-cv]').forEach((a) => a.addEventListener('click', async (e) => {
    e.preventDefault();
    const slug = a.dataset.cv;
    closeDetail();
    setView('cv');
    if (!state.cvLoaded) await loadCvList();
    openCv(slug);
  }));

  if (post.cover) {
    const coverImg = document.createElement('img');
    coverImg.alt = '';
    $('#dCover').appendChild(coverImg);
    loadImage(coverImg, post.cover, post.url);
  }

  $('#dChapCount').textContent = post.chapters.length ? `（${post.chapters.length}）` : '';
  $('#dChapters').innerHTML = post.chapters.length
    ? post.chapters.map((c) => `<li><button data-seek="${esc(c.start)}" title="${esc(c.title)}" disabled><span class="t">${fmtTime(c.start) === '—' ? '0:00' : fmtTime(c.start)}</span><span class="n"${containsKana(c.title) ? ' lang="ja"' : ''}>${esc(c.title)}</span></button></li>`).join('')
    : '<li class="chapter-empty">该作品未提供曲目列表</li>';
  $$('#dChapters button[data-seek]').forEach((b) => b.addEventListener('click', () => seekPreview(+b.dataset.seek)));

  $('#dTags').innerHTML = post.tags.length
    ? post.tags.map((t) => `<button class="chip" lang="ja" data-copy="${esc(t)}" title="点击复制">${esc(t)}</button>`).join('')
    : '<span class="chapter-empty">无标签</span>';
  $$('#dTags .chip[data-copy]').forEach((el) => el.addEventListener('click', async () => {
    const text = el.dataset.copy;
    if (await copyText(text)) {
      toast('已复制标签', text, 'ok');
      el.classList.add('copied');
      setTimeout(() => el.classList.remove('copied'), 900);
    } else {
      toast('复制失败', '请手动选中后按 Ctrl+C', 'err');
    }
  }));
  $('#dDesc').textContent = post.desc || '（无简介）';

  $('#btnDownload').onclick = () => openDownloadModal(post);
  $('#btnDownload').disabled = !post.audioUrl;
  $('#btnOpenSite').onclick = () => window.api.openExternal(post.url);
  $('#btnOpenSite').disabled = !post.url;

  initPreview(post, request);
}

/* ---------------- 预览播放器 ---------------- */

/** 按需加载 hls.js（600KB），只在需要预览时才拉进来。 */
let hlsLoading = null;
function loadHlsScript() {
  if (window.Hls) return Promise.resolve();
  if (hlsLoading) return hlsLoading;
  hlsLoading = new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = 'hls.min.js';
    s.onload = () => resolve();
    s.onerror = () => { hlsLoading = null; resolve(); };
    document.head.appendChild(s);
  });
  return hlsLoading;
}

function stopPreview() {
  const audio = state.audio;
  if (state.previewHls) {
    try { state.previewHls.destroy(); } catch {}
    state.previewHls = null;
  }
  if (audio) {
    audio.onloadedmetadata = audio.ontimeupdate = audio.onplay = audio.onpause = audio.onended = audio.onerror = null;
    try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch {}
  }
  updatePlayButton(false);
}

function updatePlayButton(playing) {
  const button = $('#btnPlay');
  $('.i-play', button).toggleAttribute('hidden', playing);
  $('.i-pause', button).toggleAttribute('hidden', !playing);
  button.setAttribute('aria-label', playing ? '暂停试听' : '播放试听');
}

function updatePreviewPosition(audio, chapters, chapterButtons) {
  const position = audio.currentTime;
  const current = fmtTime(position) === '—' ? '0:00' : fmtTime(position);
  const bar = $('#pBar');
  $('#pCur').textContent = current;
  if (Number.isFinite(audio.duration) && audio.duration > 0) {
    bar.value = position;
    bar.style.setProperty('--progress', `${(position / audio.duration) * 100}%`);
    bar.setAttribute('aria-valuetext', `${current} / ${fmtTime(audio.duration)}`);
  }
  const active = chapters.findLastIndex((chapter) => chapter.start <= position + 0.5);
  const track = $('#pTrack');
  const title = chapters[active]?.title;
  track.textContent = title || '试听音频';
  if (containsKana(title)) track.lang = 'ja';
  else track.removeAttribute('lang');
  chapterButtons.forEach((b, i) => {
    if (i === active) b.setAttribute('aria-current', 'true');
    else b.removeAttribute('aria-current');
  });
}

async function initPreview(post, request) {
  const audio = $('#preAudio') || (() => {
    const a = document.createElement('audio');
    a.id = 'preAudio';
    a.preload = 'metadata';
    a.style.display = 'none';
    document.body.appendChild(a);
    return a;
  })();
  state.audio = audio;
  audio.volume = (+$('#pVol').value) / 100;

  if (!post.audioUrl) {
    $('#pTrack').textContent = '试听不可用';
    $('#pStatus').textContent = '未找到音频源（该作品可能没有试听）';
    return;
  }

  const url = post.audioUrl;
  const status = (t) => {
    if (state.detailRequest === request) $('#pStatus').textContent = t;
  };
  const chapterButtons = $$('#dChapters button[data-seek]');

  const wire = () => {
    audio.onloadedmetadata = () => {
      const seekable = Number.isFinite(audio.duration) && audio.duration > 0;
      $('#pDur').textContent = seekable ? fmtTime(audio.duration) : '—';
      const bar = $('#pBar');
      bar.max = seekable ? audio.duration : 0;
      bar.disabled = !seekable;
      $('#btnPlay').disabled = false;
      chapterButtons.forEach((b) => { b.disabled = !seekable; });
      updatePreviewPosition(audio, post.chapters, chapterButtons);
      status(seekable ? `音频已就绪 · ${fmtDuration(audio.duration)}` : '音频已就绪');
    };
    audio.ontimeupdate = () => updatePreviewPosition(audio, post.chapters, chapterButtons);
    audio.onplay = () => updatePlayButton(true);
    audio.onpause = audio.onended = () => updatePlayButton(false);
    audio.onerror = () => status('预览播放失败，但仍可直接下载音频');
  };
  wire();
  if (audio.canPlayType('application/vnd.apple.mpegurl') && !window.Hls) {
    audio.src = url;
    status('正在加载预览…');
    return;
  }

  // hls.js 有 600KB，只有真要预览时才加载，不拖慢启动
  await loadHlsScript();
  if (state.detailRequest !== request) return;

  if (window.Hls && Hls.isSupported()) {
    // 部分分片请求需要 Referer，交给主进程的 webRequest 注入
    const hls = new Hls({ maxBufferLength: 30, maxMaxBufferLength: 60, enableWorker: true, lowLatencyMode: false });
    state.previewHls = hls;
    hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
      status(`音轨已解析 · ${data.levels.length} 个音质档 · 正在缓冲…`);
    });
    hls.on(Hls.Events.ERROR, (_e, d) => {
      if (d.fatal) status('预览出错：' + (d.details || '未知错误') + '（仍可下载）');
    });
    hls.loadSource(url);
    hls.attachMedia(audio);
    status('正在加载预览…');
  } else {
    audio.src = url;
    status('正在加载预览…');
  }
}

function seekPreview(t) {
  if (!state.audio || $('#pBar').disabled || !Number.isFinite(t)) return;
  state.audio.currentTime = t;
  state.audio.play().catch(() => {});
}

/* ---------------- 下载弹窗 ---------------- */

function openDownloadModal(post) {
  const modal = $('#dlModal');
  if (modal.open) return;
  state.pendingPost = post;
  $('#dlName').textContent = `${post.rj ? '[' + post.rj + '] ' : ''}${post.title}`;
  if (containsKana(post.title)) $('#dlName').lang = 'ja';
  else $('#dlName').removeAttribute('lang');
  $('#dlDir').value = $('#dlDir').title = state.config.downloadDir;
  const fmt = state.config.format || 'm4a';
  $$('input[name="dlfmt"]').forEach((r) => { r.checked = r.value === fmt; });
  $('#dlConc').value = state.config.concurrency;
  $('#dlConcOut').textContent = $('#dlConc').value;
  modal.showModal();
}

async function quickDownload(link) {
  try {
    toast('正在解析', '获取作品音频地址…');
    const post = await window.api.post(link);
    if (!post.audioUrl) {
      toast('无法下载', '该作品没有可用的音频源', 'err');
      return;
    }
    openDownloadModal(post);
  } catch (e) {
    toast('解析失败', e.message || String(e), 'err');
  }
}

async function startDownload() {
  const post = state.pendingPost;
  const modal = $('#dlModal');
  const button = $('#btnDlStart');
  if (!post || button.disabled) return;
  const dir = $('#dlDir').value || state.config.downloadDir;
  const format = ($('input[name="dlfmt"]:checked') || {}).value || 'm4a';
  const concurrency = +$('#dlConc').value;
  $('.modal-body', modal).setAttribute('aria-busy', 'true');
  button.textContent = '正在加入…';
  $$('button, input', modal).forEach((control) => { control.disabled = true; });

  try {
    const task = await window.api.createTask({
      url: post.url,
      title: post.title,
      workTitle: post.workTitle,
      rj: post.rj,
      cover: post.cover,
      cv: post.cv,
      circle: post.circle,
      workDate: post.workDate,
      date: post.date,
      audioUrl: post.audioUrl,
      cats: post.cats,
      chapters: post.chapters
    }, { dir, format, concurrency });
    if (!state.tasks.has(task.id)) upsertTask(task);
    modal.close();
    if ($('#detail').open) closeDetail();
    toast('已加入下载队列', post.title, 'ok');
    setView('downloads');
  } catch (e) {
    toast('创建下载失败', errorMessage(e), 'err');
  } finally {
    $('.modal-body', modal).removeAttribute('aria-busy');
    button.textContent = '开始下载';
    $$('button, input', modal).forEach((control) => { control.disabled = false; });
    if (modal.open) button.focus();
  }
}

/* ---------------- 任务列表 ---------------- */

function statusText(t) {
  switch (t.status) {
    case 'queued': return '排队中';
    case 'running': return t.stage || '下载中';
    case 'paused': return '已暂停';
    case 'processing': return '封装音频中';
    case 'done': return '已完成';
    case 'error': return '失败';
    case 'cancelled': return '已取消';
    default: return t.stage || t.status;
  }
}

function updateTaskRow(t) {
  const list = $('#taskList');
  const key = `task-${t.id}`;
  let row = document.getElementById(key);
  const pct = t.status === 'done' ? 100 : t.totalBytes > 0 ? Math.min(99.5, (t.bytes / t.totalBytes) * 100) : (t.total ? (t.done / t.total) * 100 : 0);
  const cls = t.status === 'running' || t.status === 'queued' ? 'is-running'
    : t.status === 'processing' ? 'is-processing is-running'
    : t.status === 'done' ? 'is-done'
    : t.status === 'error' ? 'is-error' : '';
  const sub = [];
  if (t.rj) sub.push(`<span class="rj">${esc(t.rj)}</span>`);
  sub.push(`<span>${esc(statusText(t))}</span>`);
  if (t.total) sub.push(`<span class="dot"></span><span>${t.done}/${t.total} 分片</span>`);
  if (t.duration) sub.push(`<span class="dot"></span><span>${fmtTime(t.duration)}</span>`);
  sub.push(`<span class="dot"></span><span>${esc(t.format.toUpperCase())}</span>`);
  if (t.outputPath) sub.push(`<span class="dot"></span><span title="${esc(t.outputPath)}">${esc(t.outputPath.split(/[\\/]/).pop())}</span>`);

  const right = [];
  if (t.status === 'running') {
    right.push(`<button class="mini-btn" data-act="pause" title="暂停"><svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14"/></svg></button>`);
    right.push(`<button class="mini-btn danger" data-act="cancel" title="取消"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>`);
  } else if (t.status === 'processing' || t.status === 'queued') {
    right.push(`<button class="mini-btn danger" data-act="cancel" title="取消"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>`);
  } else if (t.status === 'paused') {
    right.push(`<button class="mini-btn" data-act="resume" title="继续"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor" stroke="none"/></svg></button>`);
    right.push(`<button class="mini-btn danger" data-act="cancel" title="取消"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>`);
  } else if (t.status === 'done') {
    right.push(`<button class="mini-btn" data-act="reveal" title="在文件夹中显示"><svg viewBox="0 0 24 24"><path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg></button>`);
    right.push(`<button class="mini-btn danger" data-act="remove" title="移除记录"><svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg></button>`);
  } else {
    right.push(`<button class="mini-btn" data-act="retry" title="重试"><svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-3-6.7M21 4v5h-5"/></svg></button>`);
    right.push(`<button class="mini-btn danger" data-act="remove" title="移除"><svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg></button>`);
  }

  const line = [];
  line.push(`<span class="pct">${t.status === 'done' ? '100%' : pct.toFixed(1) + '%'}</span>`);
  line.push(`<span>${fmtBytes(t.bytes)}${t.totalBytes ? ' / ' + fmtBytes(t.totalBytes) : ''}</span>`);
  if (t.status === 'running') {
    line.push(`<span class="spacer"></span><span>${fmtBytes(t.speed)}/s</span>`);
    line.push(`<span>剩余 ${fmtTime(t.eta)}</span>`);
  } else if (t.status === 'processing') {
    line.push(`<span class="spacer"></span><span>ffmpeg 正在封装…</span>`);
  } else if (t.status === 'error') {
    line.push(`<span class="spacer"></span><span style="color:var(--err)" title="${esc(t.error)}">${esc((t.error || '').slice(0, 60))}</span>`);
  }

  if (!row) {
    row = document.createElement('div');
    row.id = key;
    row.dataset.id = t.id;
    row.innerHTML = `
      <div class="task-thumb"><svg viewBox="0 0 24 24" width="24" height="24"><path d="M9 18V5l10-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg></div>
      <div class="task-main">
        <div class="task-title" title="${esc(t.title)}"${containsKana(t.title) ? ' lang="ja"' : ''}>${esc(t.title)}</div>
        <div class="task-sub"></div>
        <div class="bar" role="progressbar" aria-label="下载进度"><i></i></div>
        <div class="task-line"></div>
      </div>
      <div class="task-btns"></div>`;
    list.appendChild(row);
    if (t.cover) {
      const img = document.createElement('img');
      img.alt = '';
      $('.task-thumb', row).appendChild(img);
      loadImage(img, t.cover, 'https://japaneseasmr.com/');
    }
  }
  row.className = `task ${cls}`;
  $('.task-sub', row).innerHTML = sub.join('');
  $('.task-line', row).innerHTML = line.join('');
  const bar = $('.bar', row);
  bar.setAttribute('aria-valuenow', pct.toFixed(1));
  $('i', bar).style.width = `${pct}%`;
  const buttons = $('.task-btns', row);
  if (row.dataset.status !== t.status) {
    const focused = buttons.contains(document.activeElement) ? document.activeElement.dataset.act : '';
    buttons.innerHTML = right.join('');
    row.dataset.status = t.status;
    if (focused) {
      const next = $('button[data-act="' + focused + '"]', buttons) || $('button', buttons);
      next?.focus({ preventScroll: true });
    }
  }
  return row;
}

function renderTasks() {
  const list = $('#taskList');
  const arr = [...state.tasks.values()].filter((t) => t.status !== 'done').sort((a, b) => b.createdAt - a.createdAt);
  $$('.task', list).forEach((row) => {
    if (!state.tasks.has(row.dataset.id) || state.tasks.get(row.dataset.id).status === 'done') row.remove();
  });
  arr.forEach((task, index) => {
    const row = updateTaskRow(task);
    if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
  });
  updateTaskStats();
}

function updateTaskStats() {
  const arr = [...state.tasks.values()].filter((t) => t.status !== 'done');
  $('#taskEmpty').hidden = arr.length > 0;
  const activeCount = arr.filter((t) => ['running', 'processing', 'queued'].includes(t.status)).length;
  const speed = arr.filter((t) => t.status === 'running').reduce((a, t) => a + (t.speed || 0), 0);
  $('#statActive').textContent = activeCount;
  $('#statSpeed').textContent = fmtBytes(speed) + '/s';
  const badge = $('#navBadge');
  badge.hidden = activeCount === 0;
  badge.textContent = activeCount;
}

function upsertTask(t) {
  const hasRow = document.getElementById(`task-${t.id}`);
  if (t.status === 'done') state.tasks.delete(t.id);
  else state.tasks.set(t.id, t);
  if (state.view === 'downloads') {
    if (!hasRow || t.status === 'done') { renderTasks(); return; }
    updateTaskRow(t);
  }
  updateTaskStats();
}

let downloadTab = 'current';
let historyRequest;
const historyDate = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});

function formattedHistoryDate(value) {
  return Number.isFinite(value) ? historyDate.format(new Date(value)) : '未记录';
}

function setDownloadTab(tab) {
  downloadTab = tab;
  $$('.download-tab').forEach((button) => {
    const active = button.dataset.downloadTab === tab;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  $('#downloadCurrent').hidden = tab !== 'current';
  $('#downloadHistory').hidden = tab !== 'history';
  if (tab === 'history') void loadDownloadHistory();
  else renderTasks();
}

async function loadDownloadHistory() {
  const request = Symbol();
  historyRequest = request;
  const status = $('#historyStatus');
  const list = $('#historyList');
  status.textContent = '正在读取历史记录…';
  $('#btnHistoryRefresh').disabled = true;
  try {
    const records = await window.api.downloadHistory();
    if (historyRequest !== request) return;
    status.textContent = `${records.length} 条记录 · ${fmtBytes(records.reduce((sum, item) => sum + (item.size || 0), 0))}`;
    list.innerHTML = records.length ? records.map((item) => `
      <article class="task history-record">
        <div class="task-main">
          <div class="task-title" title="${esc(item.title)}">${esc(item.title)}</div>
          <div class="history-meta">
            ${item.imported ? '<span class="history-imported">已有文件</span>' : '<span class="history-completed">已完成</span>'}
            <span>${esc(item.format?.toUpperCase())}</span>
            <strong title="${Number(item.size || 0).toLocaleString('zh-CN')} 字节">${fmtBytes(item.size)}</strong>
            ${item.duration ? `<span>${fmtDuration(item.duration)}</span>` : ''}
          </div>
          <div class="history-times">
            ${item.startedAt ? `<span>开始时间 ${formattedHistoryDate(item.startedAt)}</span>` : ''}
            <span>${item.imported ? '文件修改时间' : '完成时间'} ${formattedHistoryDate(item.finishedAt)}</span>
          </div>
          <span class="history-path" title="${esc(item.outputPath)}">${esc(item.outputPath)}</span>
        </div>
        <button class="btn ghost small" type="button" data-history-id="${esc(item.id)}">定位文件</button>
      </article>`).join('') : '<div class="empty"><p>还没有下载历史</p></div>';
  } catch (error) {
    if (historyRequest !== request) return;
    status.textContent = '读取失败';
    list.innerHTML = `<div class="err-row">${esc(errorMessage(error))}</div>`;
  } finally {
    if (historyRequest === request) $('#btnHistoryRefresh').disabled = false;
  }
}

function bindDownloadHistory() {
  $$('.download-tab').forEach((button) => {
    button.onclick = () => setDownloadTab(button.dataset.downloadTab);
  });
  $('#btnHistoryRefresh').onclick = loadDownloadHistory;
  $('#historyList').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-history-id]');
    if (!button) return;
    try { await window.api.revealHistory(button.dataset.historyId); }
    catch (error) { toast('无法定位文件', errorMessage(error), 'err'); }
  });
  window.api.onHistoryChanged(() => {
    if (state.view === 'downloads' && downloadTab === 'history') void loadDownloadHistory();
  });
  window.api.onHistoryError((message) => toast('下载历史保存失败', message, 'err'));
}

/* ---------------- 设置 ---------------- */

let settingsBound = false;

async function fillSettings() {
  const c = state.config;
  if (!c) return;
  $('#setDir').value = $('#setDir').title = c.downloadDir;
  $$('input[name="fmt"]').forEach((r) => { r.checked = r.value === c.format; });
  $('#setCover').checked = c.embedCover !== false;
  $('#setConc').value = c.concurrency;
  $('#setConcOut').textContent = $('#setConc').value;
  const proxyAuto = c.proxy === 'auto' || !c.proxy;
  const custom = !proxyAuto && c.proxy !== 'off';
  $$('input[name="proxy"]').forEach((r) => { r.checked = !custom && r.value === (proxyAuto ? 'auto' : 'off'); });
  $('#setProxy').value = custom ? c.proxy : '';
  $('#setFF').value = c.ffmpegPath || '';

  const info = await window.api.appInfo().catch(() => null);
  if (state.config !== c) return;
  if (info) {
    $('#aboutMeta').innerHTML = `
      <span>版本 ${esc(info.version)} · Electron ${esc(info.electron)} · Chromium ${esc(info.chrome)}</span>
      <span>代理：${esc(info.proxy || '直连')}</span>`;
    $('#ffState').textContent = info.ffmpeg
      ? `已找到 ffmpeg：${info.ffmpeg.path}`
      : '未找到 ffmpeg —— 请在下方指定 ffmpeg.exe（音频封装必需）';
    $('#ffState').style.color = info.ffmpeg ? '' : 'var(--warn)';
    const proxyMode = custom ? '自定义' : proxyAuto ? '自动' : '手动直连';
    $('#proxyState').textContent = `${proxyMode} · ${info.proxy || '直连'}`;
  }

  if (!settingsBound) {
    settingsBound = true;
    bindSettings();
  }
}

function bindSettings() {
  $('#btnSiteDiagnose').onclick = runSiteDiagnose;
  $('#btnSiteReset').onclick = resetSite;
  $('#btnPickDir').onclick = async () => {
    const dir = await window.api.pickDir();
    if (dir) {
      state.config = await window.api.getConfig();
      fillSettings();
      toast('下载目录已更新', dir, 'ok');
    }
  };
  $('#btnOpenSetDir').onclick = () => window.api.openDir(state.config.downloadDir);
  $('#btnPickFF').onclick = async () => {
    const ff = await window.api.pickFFmpeg();
    if (ff) {
      state.config = await window.api.getConfig();
      fillSettings();
      toast('ffmpeg 已设置', ff.path, 'ok');
    }
  };
  $$('input[name="fmt"]').forEach((r) => r.addEventListener('change', async () => {
    state.config = await window.api.setConfig({ format: r.value });
  }));
  $('#setCover').addEventListener('change', async (e) => {
    state.config = await window.api.setConfig({ embedCover: e.target.checked });
  });
  $('#setConc').addEventListener('input', (e) => { $('#setConcOut').textContent = e.target.value; });
  $('#setConc').addEventListener('change', async (e) => {
    state.config = await window.api.setConfig({ concurrency: +e.target.value });
  });
  $$('input[name="proxy"]').forEach((r) => r.addEventListener('change', async () => {
    state.config = await window.api.setConfig({ proxy: r.value });
    fillSettings();
  }));
  $('#btnApplyProxy').onclick = async () => {
    const v = $('#setProxy').value.trim();
    if (v && !/^https?:\/\/[^:]+:\d+/.test(v)) {
      toast('代理地址格式不正确', '示例：http://127.0.0.1:7890', 'err');
      return;
    }
    state.config = await window.api.setConfig({ proxy: v || 'auto' });
    fillSettings();
    toast(v ? '已应用自定义代理' : '已恢复自动代理', v || '', 'ok');
  };
}

/* ---------------- 本地库 ---------------- */

const LIBRARY_PAGE_SIZE = 100;
let libraryResult;
let libraryRequest;
let libraryLimit = LIBRARY_PAGE_SIZE;
const libraryCoverObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const image = entry.target;
    libraryCoverObserver.unobserve(image);
    if (!image.isConnected) continue;
    const credits = image.closest('.library-file').querySelector('.library-actors');
    if (!credits.childElementCount) {
      window.api.localActors(image.dataset.root, image.dataset.file).then(actors => {
        if (credits.isConnected) credits.innerHTML = actorLinks(actors, 'card-cv');
      }).catch(() => {});
    }
    window.api.localCover(image.dataset.root, image.dataset.file).then((cover) => {
      if (!cover || !image.isConnected) return;
      image.onload = () => image.parentElement?.classList.add('ready');
      image.src = cover;
    }).catch(() => {});
  }
}, { rootMargin: '180px' });

function renderLibrary() {
  const { files, root, skipped } = libraryResult;
  const query = $('#libraryFilter').value.trim().normalize('NFC').toLowerCase();
  const filtered = query
    ? files.filter((file) => file.relativePath.normalize('NFC').toLowerCase().includes(query))
    : files.slice();
  const sort = $('#librarySort').value;
  if (sort === 'size') filtered.sort((a, b) => b.size - a.size);
  if (sort === 'name') filtered.sort((a, b) => a.title.localeCompare(b.title, 'ja', { numeric: true }));
  const status = $('#libraryStatus');
  const count = filtered.length === files.length ? `${files.length} 个音频` : `${filtered.length} / ${files.length} 个音频`;
  status.textContent = skipped ? `${count} · ${skipped} 项无法读取` : count;
  $('#libraryRoot').textContent = $('#libraryRoot').title = root;
  const list = $('#libraryList');
  $$('.library-cover img', list).forEach((image) => libraryCoverObserver.unobserve(image));
  const more = $('#btnLibraryMore');
  more.hidden = filtered.length <= libraryLimit;
  if (!filtered.length) {
    list.innerHTML = `<div class="empty"><p>${files.length ? '没有匹配的音频' : '下载目录里还没有音频'}</p></div>`;
    return;
  }
  list.innerHTML = filtered.slice(0, libraryLimit).map((file) => {
    const rj = file.title.match(/^RJ\d{6,9}(?!\d)/i)?.[0] || '';
    const title = file.title.slice(rj.length).trim() || file.title;
    const path = esc(file.relativePath);
    return `
    <article class="library-file">
      <button class="library-cover" type="button" data-file="${path}" data-library-action="open" aria-label="打开 ${esc(file.title)}">
        <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M9 18V5l10-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>
        <img alt="" data-root="${esc(root)}" data-file="${esc(file.relativePath)}">
        <span class="library-play" aria-hidden="true">▶</span>
      </button>
      <div class="library-info">
        <button class="library-title" type="button" data-file="${path}" data-library-action="open"
          title="${path}">${esc(title)}</button>
        <div class="library-meta">
          ${rj && title !== file.title ? `<b>${rj}</b>` : ''}
          <span>${esc(file.format)} · ${fmtBytes(file.size)}</span>
          ${file.folder ? `<span class="library-folder" title="${esc(file.folder)}">${esc(file.folder)}</span>` : ''}
        </div>
        <div class="library-actors" aria-label="声优">${actorLinks(file.cvList, 'card-cv')}</div>
      </div>
      <button class="library-reveal" type="button" title="定位文件" aria-label="定位文件" data-file="${path}" data-library-action="reveal"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg></button>
    </article>`;
  }).join('');
  $$('.library-cover img', list).forEach((image) => libraryCoverObserver.observe(image));
}

async function loadLibrary() {
  const request = Symbol();
  libraryRequest = request;
  const list = $('#libraryList');
  const status = $('#libraryStatus');
  const refresh = $('#btnLibraryRefresh');
  refresh.disabled = true;
  list.setAttribute('aria-busy', 'true');
  status.textContent = '正在扫描下载目录…';
  status.removeAttribute('title');
  try {
    const result = await window.api.listLocalAudio();
    if (libraryRequest !== request) return;
    libraryResult = result;
    renderLibrary();
  } catch (error) {
    if (libraryRequest !== request) return;
    status.textContent = '扫描失败';
    status.title = errorMessage(error);
    if (!libraryResult) {
      list.innerHTML = `<div class="err-row">${esc(errorMessage(error))}</div>`;
    }
  } finally {
    if (libraryRequest === request) {
      refresh.disabled = false;
      list.removeAttribute('aria-busy');
    }
  }
}

function bindLibrary() {
  const modes = $$('.library-modes button');
  const setLayout = (layout) => {
    $('#libraryList').dataset.layout = layout;
    modes.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.layout === layout)));
  };
  try { if (localStorage.getItem('renrui:library-layout') === 'list') setLayout('list'); } catch {}
  modes.forEach(b => b.onclick = () => {
    setLayout(b.dataset.layout);
    try { localStorage.setItem('renrui:library-layout', b.dataset.layout); } catch {}
  });
  $('#librarySort').onchange = () => { if (libraryResult) renderLibrary(); };
  $('#btnLibraryRefresh').onclick = () => loadLibrary();
  $('#btnLibraryFolder').onclick = () => window.api.openDir(state.config.downloadDir);
  $('#libraryFilter').addEventListener('input', () => {
    libraryLimit = LIBRARY_PAGE_SIZE;
    if (libraryResult) renderLibrary();
  });
  $('#btnLibraryMore').onclick = () => {
    libraryLimit += LIBRARY_PAGE_SIZE;
    renderLibrary();
  };
  $('#libraryList').addEventListener('click', async (event) => {
    const actor = event.target.closest('.card-cv[data-cv]');
    if (actor) {
      setView('cv');
      if (!state.cvLoaded) await loadCvList();
      return openCv(actor.dataset.cv);
    }
    const button = event.target.closest('button[data-library-action]');
    if (!button || !libraryResult) return;
    try {
      await window.api.openLocalAudio(libraryResult.root, button.dataset.file, button.dataset.libraryAction);
    } catch (error) {
      toast('无法打开本地音频', errorMessage(error), 'err');
    }
  });
}

/* ---------------- 事件绑定 ---------------- */

async function boot() {
  state.config = await window.api.getConfig();
  bindLibrary();
  bindDownloadHistory();
  try {
    const volume = localStorage.getItem('renrui:preview-volume');
    if (volume !== null && Number.isFinite(Number(volume))) $('#pVol').value = volume;
  } catch {}

  $('#nav').addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-item');
    if (!btn) return;
    setView(btn.dataset.view);
  });

  $('#search').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      const q = $('#search').value.trim();
      if (q) doSearch(q, 1);
    }
  });

  // 声优筛选 + 排序切换
  $('#cvFilter').addEventListener('input', () => renderCvList());
  $('#cvGrid').addEventListener('click', (event) => {
    const card = event.target.closest('.cv-card');
    if (card) void openCv(card.dataset.cv);
  });
  $('#btnBackCv').onclick = () => $('#content').scrollTo({ top: 0 });
  $('#btnBackTags').onclick = () => $('#content').scrollTo({ top: 0 });
  $('#btnCvOrder').onclick = () => {
    if (!state.current.cvSlug) return;
    const next = state.current.cvOrder === 'oldest' ? '' : 'oldest';
    openCv(state.current.cvSlug, 1, next);
  };

  $('#btnRefresh').onclick = async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.classList.add('spin');
    try {
      if (state.view === 'home') await loadHome(state.pages.home);
      else if (state.view === 'categories') {
        if (state.current.catSlug) await openCategory(state.current.catSlug, state.pages.cat);
        else await loadCategories();
      } else if (state.view === 'tags') {
        if (state.current.tagSlug) await openTag(state.current.tagSlug, state.pages.tag);
        else await loadTags();
      }
      else if (state.view === 'cv') {
        if (state.current.cvSlug) await openCv(state.current.cvSlug, state.pages.cv, state.current.cvOrder);
        else await loadCvList(true);
      }
      else if (state.view === 'search' && state.searchQuery) await doSearch(state.searchQuery, state.pages.search);
      else if (state.view === 'library') await loadLibrary();
      else if (state.view === 'downloads') {
        if (downloadTab === 'history') await loadDownloadHistory();
        else renderTasks();
      }
      else if (state.view === 'settings') await fillSettings();
    } finally {
      btn.classList.remove('spin');
      btn.disabled = false;
    }
  };
  $('#btnOpenDir').onclick = () => window.api.openDir(state.config.downloadDir);
  $('#btnOpenDl').onclick = () => window.api.openDir(state.config.downloadDir);

  $$('dialog.modal').forEach((modal) => {
    const dismiss = () => {
      if (modal.id === 'dlModal' && $('#btnDlStart').disabled) return;
      if (modal.id === 'detail') closeDetail();
      else modal.close();
    };
    modal.addEventListener('click', (e) => {
      if (e.target.closest('[data-close]')) dismiss();
    });
    modal.addEventListener('cancel', (e) => { e.preventDefault(); dismiss(); });
    modal.addEventListener('close', () => {
      if (modal.id === 'dlModal' && !modal.open) state.pendingPost = null;
      const toasts = $('#toasts');
      if (!modal.open && toasts.parentElement === modal) {
        const current = $$('dialog[open]').at(-1);
        (current || document.body).appendChild(toasts);
      }
    });
  });

  // 播放器
  $('#btnPlay').onclick = () => {
    const a = state.audio;
    if (!a) return;
    if (a.paused) a.play().catch(() => toast('播放失败', '预览不可用，但可以正常下载音频', 'err'));
    else a.pause();
  };
  $('#pVol').oninput = (e) => {
    if (state.audio) state.audio.volume = +e.target.value / 100;
    try { localStorage.setItem('renrui:preview-volume', e.target.value); } catch {}
  };
  $('#pBar').addEventListener('input', (e) => {
    const a = state.audio;
    if (!a || !Number.isFinite(a.duration) || a.duration <= 0) return;
    a.currentTime = e.currentTarget.valueAsNumber;
  });

  // 下载弹窗
  $('#btnDlDir').onclick = async () => {
    const post = state.pendingPost;
    try {
      const dir = await window.api.pickDir({ temporary: true, defaultPath: $('#dlDir').value });
      if (dir && $('#dlModal').open && state.pendingPost === post) $('#dlDir').value = $('#dlDir').title = dir;
    } catch (err) {
      toast('无法选择目录', errorMessage(err), 'err');
    }
  };
  $('#dlConc').oninput = (e) => { $('#dlConcOut').textContent = e.target.value; };
  $('#btnDlStart').onclick = startDownload;

  // 任务事件
  $('#taskList').addEventListener('click', async (e) => {
    const button = e.target.closest('button[data-act]');
    if (!button) return;
    const id = button.closest('.task').dataset.id;
    try {
      if (button.dataset.act === 'pause') await window.api.pauseTask(id);
      if (button.dataset.act === 'resume') await window.api.resumeTask(id);
      if (button.dataset.act === 'cancel') await window.api.cancelTask(id);
      if (button.dataset.act === 'retry') await window.api.retryTask(id);
      if (button.dataset.act === 'remove') await window.api.removeTask(id);
      if (button.dataset.act === 'reveal') await window.api.reveal(state.tasks.get(id)?.outputPath);
    } catch (err) {
      toast('操作失败', errorMessage(err), 'err');
    }
  });
  window.api.onTaskUpdate(upsertTask);
  window.api.onTaskRemoved((id) => {
    state.tasks.delete(id);
    if (state.view === 'downloads') renderTasks();
    else updateTaskStats();
  });
  window.api.onTaskDone((t) => {
    upsertTask(t);
    if (t.status === 'done') {
      toast('下载完成', t.title, 'ok');
      if (state.view === 'library') void loadLibrary();
    }
    else if (t.status === 'error') toast('下载失败', t.error || '', 'err');
  });
  window.api.onSiteState((status) => {
    renderSiteState(status);
    // 验证一旦开始/成功，设置页的详情面板就该跟着更新
    if (state.view === 'settings' && status?.state === 'ready') {
      const box = $('#siteDetail');
      if (box && !box.hidden) box.hidden = false;
    }
  });
  window.api.onConfigChanged((c) => {
    const dirChanged = c.downloadDir !== state.config.downloadDir;
    state.config = c;
    if (dirChanged) {
      libraryRequest = null;
      libraryResult = null;
      libraryLimit = LIBRARY_PAGE_SIZE;
      $$('.library-cover img', $('#libraryList')).forEach((image) => libraryCoverObserver.unobserve(image));
      $('#libraryList').replaceChildren();
      $('#libraryRoot').textContent = $('#libraryRoot').title = '';
      $('#btnLibraryMore').hidden = true;
      if (state.view === 'library') void loadLibrary();
    }
  });

  // 分类与作品共享首页数据，先显示已保存的分类。
  const cachedCategories = readListCache().categories;
  if (Array.isArray(cachedCategories) && cachedCategories.length) {
    state.categories = cachedCategories;
    renderCategories();
  }
  await Promise.allSettled([loadHome(1, { startup: true }), window.api.listTasks().then((list) => {
    list.forEach((t) => { if (t.status !== 'done' && !state.tasks.has(t.id)) state.tasks.set(t.id, t); });
    if (state.view === 'downloads') renderTasks();
    else updateTaskStats();
  })]);
}

function closeDetail() {
  state.detailRequest = null;
  stopPreview();
  $('#detail').close();
  state.detail = null;
  $('#dCover').replaceChildren();
  $('#dChapters').replaceChildren();
  $('#dTags').replaceChildren();
  $('#dDesc').textContent = '';
  $('#btnDownload').onclick = null;
  $('#btnOpenSite').onclick = null;
}

boot().catch((e) => {
  console.error(e);
  document.body.innerHTML = `<div style="padding:40px;color:var(--text)">
    <h2>启动失败</h2><pre style="white-space:pre-wrap;color:var(--err)">${esc(e.stack || e.message || e)}</pre></div>`;
});
