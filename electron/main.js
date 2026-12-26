'use strict';

/**
 * 人瑞ASMR —— 主进程
 * 只保存音频：处理公开 HLS 或页面直接声明的媒体文件，用 FFmpeg 输出 M4A/MP3。
 */

const { app, BrowserWindow, ipcMain, dialog, shell, session, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { PageFetcher } = require('./page-fetcher');
const identity = require('./browser-identity');
const { nameKey, parseCvLabel, readCredits, resolveActors } = require('./work-labels');
const { readCvDirectory, readWorkTags, tagSource, decodeTagSlug } = require('./cv-directory');
const { workRating } = require('../renderer/browse-filters');
const { archives: cvRatingArchives, archiveMaxPage, createRatingIndex } = require('./cv-rating-index');
const { classify, extractMedia, mediaUrl, protectedPlaylist } = require('./media-source');
const { saveMediaResponse, directInput, audioMapping } = require('./direct-media');
const { runSegmentPool } = require('./segment-pool');

const APP_NAME = '人瑞ASMR';        // 界面显示名（窗口标题、关于页）
// 注意：app.setName() 绝对不能传中文！
// Electron 会把 app name 直接写进 User-Agent，中文会被按 Latin-1 发成乱码，
// Cloudflare 立刻判定异常客户端 —— 这是第一次「卡在请稍候」的真正原因。
//
// ⚠️ 但也不要试图把 UA「伪装成 Chrome」：v1.1.0 试过，实测 0/6 通过（不伪装是 2~3/8）。
//    CDP 的 UA 覆盖不会传播到 Turnstile 的跨域 iframe，
//    主框架=Chrome / iframe=Electron 的矛盾比老实承认更可疑。
//    真正的解法是升级内核（Electron 33 → 45），详见 browser-identity.js。
const APP_ID = 'RenruiASMR';
const SITE = 'https://japaneseasmr.com';
const MAIN_PAGE = path.resolve(__dirname, '..', 'renderer', 'index.html');
const MAIN_PAGE_KEY = process.platform === 'win32' ? MAIN_PAGE.toLowerCase() : MAIN_PAGE;

function isMainPageUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('file:')) return false;
  try {
    const resolved = path.resolve(fileURLToPath(url));
    return (process.platform === 'win32' ? resolved.toLowerCase() : resolved) === MAIN_PAGE_KEY;
  } catch { return false; }
}
// 统一浏览器身份。版本号从 Electron 内核推导，升级 Electron 后自动跟随。
const UA = identity.USER_AGENT;

app.setName(APP_ID);
if (process.platform === 'win32') app.setAppUserModelId('com.japaneseasmr.downloader');

// ---------- 配置 ----------

const DEFAULTS = {
  downloadDir: path.join(app.getPath('downloads'), 'JapaneseASMR'),
  format: 'm4a',              // m4a | mp3
  concurrency: 12,            // 同时下载的分片数
  embedCover: true,
  theme: 'dark',
  ffmpegPath: '',
  proxy: 'auto'               // auto | off | 自定义 http://host:port
};

let configPath = null;
let config = { ...DEFAULTS };

function loadConfig() {
  configPath = path.join(app.getPath('userData'), 'config.json');

  // 应用改过名字，旧版配置在别的目录，第一次启动时迁移过来
  if (!fs.existsSync(configPath)) {
    // 包含曾经用中文名创建的目录（那份配置里存着下载目录/代理设置）
    for (const legacy of ['人瑞ASMR', 'Japanese ASMR 下载器', 'Japanese ASMR Downloader', 'Electron']) {
      const oldPath = path.join(path.dirname(app.getPath('userData')), legacy, 'config.json');
      try {
        if (fs.existsSync(oldPath)) {
          fs.mkdirSync(path.dirname(configPath), { recursive: true });
          fs.copyFileSync(oldPath, configPath);
          console.log('已从旧目录迁移配置:', oldPath);
          break;
        }
      } catch { /* 忽略，继续试下一个 */ }
    }
  }

  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config = { ...DEFAULTS, ...raw };
    if (raw.concurrency === 8 && !raw.concurrencyUpdated) config.concurrency = DEFAULTS.concurrency;
    config.concurrencyUpdated = true;
  } catch {
    config = { ...DEFAULTS };
  }
  if (!config.downloadDir) config.downloadDir = DEFAULTS.downloadDir;
}

function saveConfig() {
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  } catch (e) { console.warn('保存配置失败:', e.message); }
}

// ---------- 网络层（支持系统代理，带重试） ----------

let cachedProxy = { at: 0, agent: null, url: null };
let dispatcherRequest = null;

function getSystemProxy() {
  return new Promise((resolve) => {
    try {
      session.defaultSession.resolveProxy(SITE + '/')
        .then((res) => {
          // "PROXY 127.0.0.1:7890; DIRECT" 或 "DIRECT"
          const m = /PROXY\s+([^;\s]+)/i.exec(res || '');
          if (m) resolve('http://' + m[1]);
          else resolve(null);
        })
        .catch(() => resolve(null));
    } catch { resolve(null); }
  });
}

function resolveProxyUrl(mode) {
  if (!mode || mode === 'auto') return getSystemProxy();
  return mode === 'off' ? null : mode;
}

function proxyAddress(url) {
  try { return new URL(url).origin; } catch { return ''; }
}

function isSiteUrl(url) {
  try {
    const target = new URL(url);
    return target.origin === SITE && target.protocol === 'https:' && !target.username && !target.password;
  } catch { return false; }
}

let siteSession;
let siteProxyMode;
let siteProxyReady = Promise.resolve();

async function getSiteSession() {
  if (!siteSession) {
    siteSession = session.fromPartition('persist:renrui-site');
    siteSession.setPermissionCheckHandler(() => false);
    siteSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    siteSession.on('will-download', (event) => event.preventDefault());
    // ⚠️ 不要在这里 setUserAgent 伪装成 Chrome —— 实测会导致 Cloudflare 无限挑战。
    //    详见 browser-identity.js 顶部说明。
  }

  const mode = config.proxy || 'auto';
  if (siteProxyMode !== mode) {
    const proxy = mode === 'auto' ? { mode: 'system' }
      : mode === 'off' ? { mode: 'direct' }
        : { mode: 'fixed_servers', proxyRules: proxyAddress(mode) };
    const changingProxy = siteProxyMode !== undefined;
    siteProxyMode = mode;
    siteProxyReady = siteProxyReady.catch(() => {}).then(async () => {
      await siteSession.setProxy(proxy);
      if (changingProxy) await siteSession.closeAllConnections();
    }).catch((error) => {
      if (siteProxyMode === mode) siteProxyMode = undefined;
      throw error;
    });
  }
  await siteProxyReady;
  return siteSession;
}

// 站点页面抓取器（验证窗口 + 页面内 fetch，能过 Cloudflare）
// 状态变化会广播给界面，设置页的「站点自检」面板据此显示
const pageFetcher = new PageFetcher({
  getSession: () => getSiteSession(),
  siteUrl: SITE,
  onState: (state) => send('site:state', state)
});

async function getDispatcher() {
  const now = Date.now();
  if (cachedProxy.agent && now - cachedProxy.at < 60000) return cachedProxy;
  if (dispatcherRequest) return dispatcherRequest;

  const mode = config.proxy;
  const request = (async () => {
    const proxyUrl = await resolveProxyUrl(mode);
    // 代理地址未变化时继续复用现有连接池，避免每分钟丢弃 keep-alive 连接重新 TLS 握手
    if (cachedProxy.agent && cachedProxy.url === proxyUrl) {
      return { at: Date.now(), agent: cachedProxy.agent, url: proxyUrl };
    }

    const { ProxyAgent, Agent } = require('undici');
    const agent = proxyUrl
      ? new ProxyAgent({ uri: proxyUrl, connections: 32, pipelining: 1 })
      : new Agent({ connections: 32, keepAliveTimeout: 30000 });
    return { at: Date.now(), agent, url: proxyUrl };
  })();
  dispatcherRequest = request;
  try {
    const details = await request;
    if (dispatcherRequest === request) cachedProxy = details;
    return details;
  } finally {
    if (dispatcherRequest === request) dispatcherRequest = null;
  }
}

function resetDispatcher() {
  cachedProxy = { at: 0, agent: null, url: null };
  dispatcherRequest = null;
  homeDocumentRequest = null;
  browsePageCache.clear();
  postCache.clear();
  tagsCache.clear();
}

function createTimedCache(maxEntries, ttlMs) {
  const store = new Map();
  const pending = new Map();
  return {
    get(key) {
      const hit = store.get(key);
      if (!hit) return undefined;
      if (Date.now() >= hit.expires) {
        store.delete(key);
        return undefined;
      }
      // LRU refresh
      store.delete(key);
      store.set(key, hit);
      return hit.value;
    },
    set(key, value) {
      store.delete(key);
      store.set(key, { value, expires: Date.now() + ttlMs });
      while (store.size > maxEntries) store.delete(store.keys().next().value);
      return value;
    },
    async load(key, loader, { fresh = false } = {}) {
      if (!fresh) {
        const hit = this.get(key);
        if (hit !== undefined) return hit;
        if (pending.has(key)) return pending.get(key);
      }
      const req = Promise.resolve().then(loader).then((value) => {
        this.set(key, value);
        return value;
      }).finally(() => {
        if (pending.get(key) === req) pending.delete(key);
      });
      pending.set(key, req);
      return req;
    },
    clear() {
      store.clear();
      pending.clear();
    }
  };
}

function createLimiter(maxConcurrency) {
  let activeCount = 0;
  const waiting = [];
  const next = () => {
    while (activeCount < maxConcurrency && waiting.length) {
      const item = waiting.shift();
      activeCount++;
      Promise.resolve()
        .then(item.fn)
        .then(item.resolve, item.reject)
        .finally(() => {
          activeCount--;
          next();
        });
    }
  };
  return (fn) => new Promise((resolve, reject) => {
    waiting.push({ fn, resolve, reject });
    next();
  });
}

const browsePageCache = createTimedCache(48, 2 * 60 * 1000);
const postCache = createTimedCache(40, 5 * 60 * 1000);
const tagsCache = createTimedCache(1, 10 * 60 * 1000);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }


async function fetchWithRetry(url, { referer, tries = 4, timeout = 45000, binary = false, priority = 'high' } = {}) {
  const siteRequest = isSiteUrl(url);

  // 站点页面必须走验证窗口内的 fetch：主进程 session.fetch 即使带上
  // cf_clearance 也会被 Cloudflare 403（指纹不完整），只有渲染进程能过。
  if (siteRequest && !binary) {
    return pageFetcher.fetchHtml(url, { retries: Math.max(1, tries - 1), timeout, priority });
  }

  let lastErr;
  for (let attempt = 1; attempt <= tries; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    let proxyUrl;
    try {
      const headers = {
        'User-Agent': UA,
        'Accept': binary ? '*/*' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': identity.ACCEPT_LANGUAGE,
        // Client Hints 从同一份 metadata 推导，和窗口内请求完全一致
        ...identity.clientHintHeaders()
      };
      if (referer) {
        headers['Referer'] = referer;
        headers['Origin'] = new URL(referer).origin;
      }
      const options = { headers, redirect: 'follow', signal: ac.signal };
      const { agent: dispatcher, url: resolvedProxy } = await getDispatcher();
      proxyUrl = resolvedProxy;
      const res = await fetch(url, { ...options, dispatcher });
      clearTimeout(timer);
      if (!res.ok) {
        const retryAfter = res.headers.get('retry-after');
        await res.body?.cancel().catch(() => {});
        const retryAfterSec = retryAfter && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : 0;
        throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status, retryAfterSec });
      }
      if (binary) return Buffer.from(await res.arrayBuffer());
      return await res.text();
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
      if (e.status === 404 || e.status === 410) throw e;
      if (/ERR_(PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED)/.test(e.message)) {
        const p = await resolveProxyUrl(config.proxy);
        throw new Error(`无法连接代理 ${proxyAddress(p) || '（系统设置）'}，请检查代理设置`, { cause: e });
      }
      if (proxyUrl && e.cause?.code === 'ECONNREFUSED') {
        throw new Error(`无法连接代理 ${proxyAddress(proxyUrl)}，请检查代理端口或改用自动代理`, { cause: e });
      }
    } finally {
      clearTimeout(timer);
    }
    if (attempt < tries) {
      const rateLimited = lastErr?.status === 429 || lastErr?.status === 503;
      const delay = lastErr?.retryAfterSec
        ? Math.min(15000, lastErr.retryAfterSec * 1000)
        : rateLimited
          ? 1200 * attempt + Math.random() * 600
          : 300 * attempt + Math.random() * 250;
      await sleep(delay);
    }
  }
  throw lastErr;
}

// ---------- 站点解析 ----------

function loadHtml(html) {
  return require('cheerio').load(html);
}

let homeDocumentRequest = null;

function loadHomeDocument() {
  if (!homeDocumentRequest) {
    const request = fetchWithRetry(SITE + '/', { referer: SITE + '/' })
      .then(loadHtml)
      .finally(() => { if (homeDocumentRequest === request) homeDocumentRequest = null; });
    homeDocumentRequest = request;
  }
  return homeDocumentRequest;
}

function absUrl(href, base = SITE + '/') {
  try { return new URL(href, base).href; } catch { return href; }
}

function cleanText(s) {
  return String(s || '')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#039;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseCards($) {
  const cards = [];
  const nodes = $('li.site-archive-post').toArray();

  for (const el of nodes) {
    const li = $(el);
    const a = li.find('h2.entry-title a').first();
    const href = a.attr('href');
    if (!href) continue;
    const link = absUrl(href);
    const m = /japaneseasmr\.com\/(\d+)\/?$/.exec(link);
    if (!m) continue;

    const body = li.html() || '';
    const img = li.find('img').first().attr('data-src') || li.find('img').first().attr('src') || '';
    const rj = (body.match(/RJ\d{7,8}/) || [])[0] || '';
    const cv = cleanText(readCredits(li));
    const cvTags = resolveActors(cv, actorTags(li, $));

    const cats = [], categoryPaths = [];
    li.find('a[rel="category tag"]').toArray().forEach((cn) => {
      const t = cleanText($(cn).text());
      if (t) cats.push(t);
      const slug = /\/category\/(rating\/[^/?#]+)/i.exec($(cn).attr('href') || '')?.[1];
      if (slug) categoryPaths.push(slug);
    });

    const time = li.find('time').first().attr('datetime') || '';
    const tags = [], tagTermIds = [];
    (li.attr('class') || '').split(/\s+/).forEach((cl) => {
      if (/^tag-\d+$/.test(cl)) tagTermIds.push(cl.slice(4));
      else if (cl.startsWith('tag-')) tags.push(cl.slice(4));
      else if (/^category-(sfw|r-15|maniax|extreme)$/.test(cl)) categoryPaths.push(cl.slice(9));
    });
    const tagKeys = new Set(tags);
    li.find('a[href*="/tag/"]').each((_, el) => {
      const tag = tagSource(el, $);
      if (tag) tagKeys.add(tag.slug);
      if (tag?.termId) tagTermIds.push(tag.termId);
    });

    cards.push({
      id: m[1],
      link,
      title: cleanText(a.text()),
      img: img ? absUrl(img) : '',
      rj,
      cv,
      cvTags,
      cats: [...new Set(cats)],
      tags: tags.slice(0, 8),
      ageRating: workRating(categoryPaths.length ? categoryPaths : cats),
      tagKeys: [...tagKeys],
      tagTermIds: [...new Set(tagTermIds)],
      date: time
    });
  }

  return cards;
}

function parsePagination($, currentUrl) {
  let maxPage = 1;
  $('a[href*="/page/"]').each((_, el) => {
    const m = /\/page\/(\d+)\/?/.exec($(el).attr('href') || '');
    if (m) maxPage = Math.max(maxPage, parseInt(m[1], 10));
  });
  const currentPage = parseInt((/\/page\/(\d+)/.exec(currentUrl) || [])[1] || '1', 10);
  return { maxPage, currentPage };
}

async function parsePost(html, url, { useCvIndex = true } = {}) {
  const $ = loadHtml(html);
  const title = cleanText($('h1.page-title').first().text()) || cleanText($('title').text());
  const workTitle = cleanText($('#work_title_jp').text()) || title;
  const cvText = cleanText(readCredits($.root(), title) || readCredits($.root(), workTitle));
  const rj = (html.match(/RJ\d{7,8}/) || [])[0] || '';
  if (useCvIndex) await loadCvIndex().catch(() => {});
  const cvActors = resolveActors(cvText, actorTags($.root(), $), useCvIndex ? cvIndexCache : {});

  const media = extractMedia($, url);

  const cover = $('a#img_cover').attr('href') || $('video').attr('poster') || $('img').first().attr('data-src') || '';

  const images = [];
  $('.fotorama a').each((_, el) => {
    const h = $(el).attr('href');
    if (h && /\.(jpe?g|png|webp)/i.test(h)) images.push(absUrl(h, url));
  });

  const cats = [];
  $('a[rel="category tag"]').each((_, el) => { const t = cleanText($(el).text()); if (t && !cats.includes(t)) cats.push(t); });
  const tags = readWorkTags($, cvActors);

  // 章节（播放器的 tracklist）
  const chapters = [];
  $('#basic-chapter-playlist tr').each((_, tr) => {
    const a = $(tr).find('a[data-track-title]').first();
    if (!a.length) return;
    chapters.push({
      title: cleanText(a.attr('data-track-title') || a.text()),
      start: parseFloat(a.attr('data-value') || '0') || 0
    });
  });

  const date = cleanText($('time').first().attr('datetime') || $('time').first().text());
  const descBlocks = [];
  $('#englishDesc .c-productContent__text').each((_, el) => {
    const t = $(el).text().replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').trim();
    if (t && !descBlocks.includes(t)) descBlocks.push(t);
  });
  const desc = descBlocks.length
    ? descBlocks.join('\n\n')
    : cleanText($('meta[property="og:description"]').attr('content') || '');
  const workDate = (cleanText($('#work_title_jp').text()).match(/^\[(\d{6})\]/) || [])[1] || '';
  const circle = (() => {
    const t = cleanText($('#work_title_jp').text());
    const m = /^\[\d{6}\]\[([^\]]+)\]/.exec(t);
    return m ? m[1] : '';
  })();

  return {
    id: (/japaneseasmr\.com\/(\d+)/.exec(url) || [])[1] || '',
    url,
    title, workTitle, cv: cvText, cvList: cvActors, rj, ...media, cover: cover ? absUrl(cover, url) : '',
    images: [...new Set(images)],
    cats, tags, chapters, date, desc, workDate, circle
  };
}

// ---------- 播放列表 ----------

async function loadPlaylist(m3u8Url, referer, depth = 0) {
  if (depth > 4 || !mediaUrl(m3u8Url, referer)) throw new Error('播放列表地址无效');
  const text = await fetchWithRetry(m3u8Url, { referer, tries: 3 });
  if (!/^\uFEFF?\s*#EXTM3U(?:\r?\n|$)/.test(text)) throw new Error('服务器没有返回 HLS 播放列表');
  if (protectedPlaylist(text)) throw new Error('该媒体流受加密保护，软件未下载');
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    // master playlist：取第一个变体
    const idx = lines.findIndex((l) => l.startsWith('#EXT-X-STREAM-INF'));
    let variant = '';
    for (let i = idx + 1; i < lines.length; i++) {
      if (lines[i] && !lines[i].startsWith('#')) { variant = lines[i]; break; }
    }
    if (variant) return loadPlaylist(absUrl(variant, m3u8Url), referer, depth + 1);
  }
  const segments = [];
  let duration = 0;
  let pendingDur = 0;
  for (const l of lines) {
    if (!l) continue;
    if (l.startsWith('#EXTINF:')) {
      pendingDur = parseFloat(l.slice(8).split(',')[0]) || 0;
      duration += pendingDur;
    } else if (!l.startsWith('#')) {
      const url = mediaUrl(l, m3u8Url);
      if (!url) throw new Error('播放列表包含无效的分片地址');
      segments.push({ url: url.href, dur: pendingDur });
      pendingDur = 0;
    }
  }
  if (!segments.length) throw new Error('播放列表为空，可能是站点结构变化');
  return { segments, duration };
}

// ---------- ffmpeg ----------

let ffmpegInfo = null;

async function exists(p) {
  try { await fsp.access(p); return true; } catch { return false; }
}

/**
 * 把内嵌的 ffmpeg.exe.gz 解压到 userData 下（只做一次）。
 * 打包时用 gzip 存放能把 87MB 压到 32MB，安装包小一半多；
 * 解压后按体积+时间戳判断是否已是最新，避免每次启动都重来。
 */
async function ensureBundledFFmpeg() {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const gzCandidates = [
    path.join(process.resourcesPath || '', 'ffmpeg', exe + '.gz'),
    path.join(__dirname, '..', 'vendor', 'ffmpeg', exe + '.gz')
  ];
  const gz = await (async () => {
    for (const c of gzCandidates) if (c && await exists(c)) return c;
    return null;
  })();
  if (!gz) return null;

  const binDir = path.join(app.getPath('userData'), 'bin');
  const out = path.join(binDir, exe);
  try {
    const gzStat = await fsp.stat(gz);
    if (await exists(out)) {
      const outStat = await fsp.stat(out);
      // 解压产物比压缩包新，且体积合理 → 直接复用
      if (outStat.mtimeMs >= gzStat.mtimeMs && outStat.size > gzStat.size) return out;
    }
    await fsp.mkdir(binDir, { recursive: true });
    const zlib = require('zlib');
    const raw = zlib.gunzipSync(await fsp.readFile(gz));
    await fsp.writeFile(out, raw);
    if (process.platform !== 'win32') await fsp.chmod(out, 0o755);
    console.log(`[ffmpeg] 已解压内嵌版本 → ${out} (${(raw.length / 1e6).toFixed(1)} MB)`);
    return out;
  } catch (e) {
    console.warn('[ffmpeg] 解压内嵌版本失败:', e.message);
    return null;
  }
}

async function findFFmpeg() {
  if (ffmpegInfo) return ffmpegInfo;
  const candidates = [];
  if (config.ffmpegPath) candidates.push(config.ffmpegPath);
  if (process.env.FFMPEG_PATH) candidates.push(process.env.FFMPEG_PATH);

  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  // 1) 应用自带（vendor/ffmpeg，便携版与安装版都适用）
  candidates.push(path.join(process.resourcesPath || '', 'app.asar.unpacked', 'vendor', 'ffmpeg', exe));
  candidates.push(path.join(process.resourcesPath || '', 'vendor', 'ffmpeg', exe));
  candidates.push(path.join(__dirname, '..', 'vendor', 'ffmpeg', exe));
  // 2) 应用目录（资源目录）
  candidates.push(path.join(process.resourcesPath || '', 'ffmpeg', exe));
  candidates.push(path.join(process.resourcesPath || '', exe));
  // 3) 之前解压出来的内嵌版本缓存
  candidates.push(path.join(app.getPath('userData'), 'bin', exe));
  candidates.push('C:\\ffmpeg\\bin\\ffmpeg.exe');
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
    if (!base) continue;
    candidates.push(path.join(base, 'ffmpeg', 'bin', exe));
  }
  for (const c of candidates) {
    if (c && await exists(c)) { ffmpegInfo = { path: c, source: 'file' }; return ffmpegInfo; }
  }
  // 4) 内嵌压缩版：首次使用时解压
  const unpacked = await ensureBundledFFmpeg();
  if (unpacked) { ffmpegInfo = { path: unpacked, source: 'bundled' }; return ffmpegInfo; }
  // 5) PATH
  const envPath = process.env.PATH || '';
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, exe);
    if (await exists(p)) { ffmpegInfo = { path: p, source: 'path' }; return ffmpegInfo; }
  }
  // 6) 常见的 yt-dlp GUI 工具目录（很多机器上已经装过）
  for (const guess of [
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'ffmpeg', 'bin', exe)
  ]) {
    if (await exists(guess)) { ffmpegInfo = { path: guess, source: 'user' }; return ffmpegInfo; }
  }
  ffmpegInfo = null;
  return null;
}

function runFFmpeg(ffmpegPath, args, onLine, signal) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, args, { windowsHide: true, signal });
    let err = '';
    let out = '';
    p.stdout.on('data', (d) => { out += d.toString(); if (onLine) onLine(d.toString()); });
    p.stderr.on('data', (d) => {
      const s = d.toString();
      err += s;
      if (err.length > 200000) err = err.slice(-100000);
      if (onLine) onLine(s);
    });
    p.on('error', (error) => { if (!signal?.aborted) reject(error); });
    p.on('close', (code) => {
      if (signal?.aborted) reject(signal.reason);
      else if (code === 0) resolve({ out, err });
      else reject(new Error(`ffmpeg 退出码 ${code}: ${err.slice(-1200)}`));
    });
  });
}

// ---------- M4A 时长表修正 ----------
// 详见 electron/m4a-fix.js：-c:a copy 合并分片会把各分片的时长表原样拼接，
// 造成容器声明时长短于真实音频，字幕因此越播越偏。

// ---------- 工具 ----------

// 把底层网络错误翻译成用户能看懂的中文提示
function humanizeError(e) {
  const msg = (e && (e.message || String(e))) || '未知错误';
  if (/fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network/i.test(msg)) {
    return '网络连接失败，请检查代理设置或稍后重试';
  }
  if (/aborted|timeout/i.test(msg)) return '请求超时，请检查网络后重试';
  if (/HTTP 403/.test(msg)) return '服务器拒绝了媒体请求（403）；可在浏览器打开作品页';
  if (/HTTP 404/.test(msg)) return '资源不存在（404），该作品可能已下架';
  if (/HTTP 5\d\d/.test(msg)) return '站点服务器错误，请稍后重试';
  if (/ffmpeg/i.test(msg)) return msg;
  return msg;
}

function safeName(name, fallback = 'audio') {
  let s = String(name || '')
    .replace(/[\\/:*?"<>|]/g, ' ')      // 非法字符
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!s) s = fallback;
  // Windows 保留名
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = '_' + s;
  if (s.length > 120) s = s.slice(0, 120).trim();
  return s;
}

function fmtBytes(n) {
  if (!n || n < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}

// ---------- 下载任务 ----------

const tasks = new Map(); // id -> task
let win = null;
let downloadHistory;

function getDownloadHistory() {
  if (!downloadHistory) {
    const { createDownloadHistory } = require('./download-history');
    downloadHistory = createDownloadHistory(path.join(app.getPath('userData'), 'download-history.json'));
  }
  return downloadHistory;
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function publicTask(t) {
  return {
    id: t.id,
    status: t.status,
    title: t.title,
    rj: t.rj,
    cover: t.cover,
    url: t.url,
    dir: t.dir,
    format: t.format,
    total: t.total,
    done: t.done,
    bytes: t.bytes,
    totalBytes: t.totalBytes,
    speed: t.speed,
    eta: t.eta,
    duration: t.duration,
    outputPath: t.outputPath,
    outBytes: t.outBytes,
    error: t.error,
    stage: t.stage,
    createdAt: t.createdAt,
    finishedAt: t.finishedAt
  };
}

function emit(t) {
  send('task:update', publicTask(t));
}

function newTask(info, opts = {}) {
  const id = 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const format = opts.format || config.format || 'm4a';
  const dir = opts.dir || config.downloadDir;
  const task = {
    id,
    status: 'queued',
    title: info.title || info.workTitle || info.rj || '未命名作品',
    rj: info.rj || '',
    cover: info.cover || '',
    url: info.url || '',
    info,
    dir,
    format,
    concurrency: Math.max(1, Math.min(24, parseInt(opts.concurrency || config.concurrency, 10) || DEFAULTS.concurrency)),
    segments: [],
    total: 0,
    done: 0,
    bytes: 0,
    totalBytes: 0,
    speed: 0,
    eta: 0,
    duration: 0,
    outputPath: '',
    error: '',
    stage: '排队中',
    createdAt: Date.now(),
    finishedAt: 0,
    abort: false,
    paused: false,
    tmpDir: path.join(app.getPath('temp'), 'jasmr-' + id)
  };
  tasks.set(id, task);
  return task;
}

async function downloadSegments(task) {
  const { segments, concurrency } = task;
  const tmp = task.tmpDir;
  await fsp.mkdir(tmp, { recursive: true });
  const existingParts = new Set(await fsp.readdir(tmp));

  let lastTick = Date.now();
  let lastBytes = 0;
  const startedAt = Date.now();

  const updateSpeed = () => {
    const now = Date.now();
    const dt = (now - lastTick) / 1000;
    if (dt >= 0.4) {
      task.speed = Math.max(0, (task.bytes - lastBytes) / dt);
      lastBytes = task.bytes;
      lastTick = now;
      // 用已下载分片的平均体积推算总大小，让进度与剩余时间可读
      if (task.done >= 5 && !task.totalBytes) {
        task.totalBytes = Math.round((task.bytes / task.done) * task.total);
      }
      const remain = task.totalBytes > 0 ? Math.max(0, task.totalBytes - task.bytes) : 0;
      task.eta = task.speed > 4 ? remain / task.speed : 0;
    }
  };

  const ticker = setInterval(() => {
    updateSpeed();
    emit(task);
  }, 500);

  try {
    await runSegmentPool({
      total: segments.length,
      concurrency,
      maxRounds: 3,
      shouldStop: () => task.abort,
      waitIfPaused: async () => {
        while (task.paused && !task.abort) await sleep(300);
      },
      fetchSegment: async (i, round) => {
        const seg = segments[i];
        const name = String(i).padStart(5, '0') + '.part';
        const file = path.join(tmp, name);
        if (round === 0 && existingParts.has(name)) {
          const st = await fsp.stat(file).catch(() => null);
          if (st && st.size > 0) { task.done++; task.bytes += st.size; return; }
        }
        const buf = await fetchWithRetry(seg.url, {
          referer: task.info.url,
          binary: true,
          tries: 3,
          timeout: 35000
        });
        const partTmp = file + '.tmp';
        await fsp.writeFile(partTmp, buf);
        await fsp.rename(partTmp, file);
        task.done++;
        task.bytes += buf.length;
      }
    });
  } finally {
    clearInterval(ticker);
  }

  if (task.abort) throw new Error('已取消');

  // 估算总大小（用于进度条）
  const elapsed = (Date.now() - startedAt) / 1000;
  task.speed = elapsed > 0 ? task.bytes / elapsed : 0;
  task.totalBytes = task.bytes;
  emit(task);
}

async function downloadDirectMedia(task) {
  let url = mediaUrl(task.info.audioUrl, task.info.url);
  if (!url) throw new Error('媒体地址无效');
  await fsp.mkdir(task.tmpDir, { recursive: true });
  const target = path.join(task.tmpDir, 'source.media');
  const controller = new AbortController();
  task.mediaAbort = controller;
  const { signal } = controller;
  if (task.abort) controller.abort();
  const { agent: dispatcher } = await getDispatcher();
  let response;
  for (let redirects = 0; ; redirects++) {
    response = await fetch(url, { dispatcher, signal, redirect: 'manual', headers: {
      'User-Agent': UA, Accept: 'audio/*,video/*,application/octet-stream;q=0.8,*/*;q=0.1',
      Referer: task.info.url
    } });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    await response.body?.cancel().catch(() => {});
    url = mediaUrl(response.headers.get('location'), url);
    if (!url || redirects >= 4) throw new Error('媒体重定向地址无效');
  }
  let lastTick = Date.now(), lastBytes = 0;
  task.total = 1;
  task.stage = '下载网页媒体（只保存音轨）';
  emit(task);
  task.bytes = await saveMediaResponse(response, target, {
    signal,
    async waitUntilReady() {
      while (task.paused && !signal.aborted) await sleep(200);
    },
    setTotal: (bytes) => { task.totalBytes = bytes; },
    onChunk(bytes) {
      task.bytes = bytes;
      const now = Date.now(), elapsed = (now - lastTick) / 1000;
      if (elapsed < 0.4) return;
      task.speed = (bytes - lastBytes) / elapsed;
      task.eta = task.speed && task.totalBytes ? Math.max(0, (task.totalBytes - bytes) / task.speed) : 0;
      lastBytes = bytes;
      lastTick = now;
      emit(task);
    }
  });
  task.done = 1;
  task.totalBytes = task.bytes;
  task.eta = 0;
  return target;
}

async function mergeSegments(task, directFile = '') {
  const ffmpeg = await findFFmpeg();
  if (!ffmpeg) throw new Error('未找到 ffmpeg，请在“设置”中指定 ffmpeg.exe 路径');
  const tmp = task.tmpDir;
  const listFile = path.join(tmp, 'list.txt');
  if (!directFile) {
    const files = (await fsp.readdir(tmp)).filter((f) => f.endsWith('.part')).sort();
    if (!files.length) throw new Error('没有下载到任何音频分片');
    const listBody = files
      .map((f) => `file '${path.join(tmp, f).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
      .join('\n');
    await fsp.writeFile(listFile, listBody, 'utf8');
  }

  const base = safeName(task.title || task.rj || 'audio');
  const suffix = task.format === 'mp3' ? '.mp3' : '.m4a';
  let dir = task.dir;
  await fsp.mkdir(dir, { recursive: true });

  // 文件名：RJ号 - 标题（去重）
  let nameBase = task.rj ? `${task.rj} ${base}` : base;
  if (nameBase.length > 150) nameBase = nameBase.slice(0, 150).trim();
  let outPath = path.join(dir, nameBase + suffix);
  let n = 2;
  while (await exists(outPath)) {
    outPath = path.join(dir, `${nameBase} (${n})${suffix}`);
    n++;
  }
  // Direct imports are encoded to a task-specific file so a failed import can't
  // overwrite (or remove) an existing download with the same title.
  const writePath = directFile ? path.join(dir, `.${task.id}.partial${suffix}`) : outPath;
  task.pendingOutputPath = path.resolve(writePath);

  // 临时封面
  let coverFile = '';
  if (config.embedCover && task.cover) {
    try {
      const buf = await fetchWithRetry(task.cover, { referer: task.info.url, binary: true, tries: 3, timeout: 30000 });
      if (buf.length > 1000) {
        const raw = path.join(tmp, 'cover_raw');
        coverFile = path.join(tmp, 'cover.jpg');
        await fsp.writeFile(raw, buf);
        // 已经是 JPEG 就直接用，省掉一次 ffmpeg 转码（每个任务能省 0.5~2 秒）
        const isJpeg = buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
        if (isJpeg) {
          await fsp.copyFile(raw, coverFile);
        } else {
          // webp/png 等格式统一转成 JPEG，避免 muxer 不认
          const ffmpegBin = await findFFmpeg();
          if (ffmpegBin) {
            try {
              await runFFmpeg(ffmpegBin.path, ['-hide_banner', '-loglevel', 'error', '-i', raw,
                '-vf', 'scale=500:-2', '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '3', '-y', coverFile]);
            } catch {
              try { await fsp.copyFile(raw, coverFile); } catch { coverFile = ''; }
            }
          } else {
            coverFile = '';
          }
        }
      }
    } catch { /* 封面失败不影响音频 */ }
  }

  const meta = {
    title: task.title,
    artist: task.info.cv || '',
    album: 'Japanese ASMR',
    album_artist: task.info.circle || '',
    comment: task.info.rj ? `RJ Code: ${task.info.rj} · ${task.info.url}` : task.info.url,
    date: (task.info.workDate ? `20${task.info.workDate.slice(0, 2)}` : (task.info.date || '').slice(0, 4)),
    genre: 'ASMR'
  };

  const tryRun = async (withCover) => {
    const args = ['-hide_banner', '-loglevel', 'error'];
    if (directFile) args.push('-progress', 'pipe:1', '-nostats', ...directInput(directFile));
    else args.push('-f', 'concat', '-safe', '0', '-i', listFile);
    if (withCover) args.push('-i', coverFile);
    args.push(...audioMapping(task.format, !!directFile, withCover));
    for (const [k, v] of Object.entries(meta)) {
      if (v) args.push('-metadata', `${k}=${v}`);
    }
    if (task.format === 'mp3') args.push('-id3v2_version', '3');
    else args.push('-movflags', '+faststart');
    args.push('-y', writePath);

    const { out } = await runFFmpeg(ffmpeg.path, args, null, task.mediaAbort?.signal);
    if (directFile) {
      const time = [...out.matchAll(/^out_time_us=(\d+)/gm)].at(-1)?.[1];
      if (time) task.duration = Number(time) / 1_000_000;
    }
  };

  try {
    await tryRun(!!coverFile);
  } catch (e) {
    if (!coverFile || task.abort) throw e;
    // 带封面失败时退回到纯音频
    console.warn('封面封装失败，改为纯音频输出:', e.message);
    try { await fsp.rm(writePath, { force: true }); } catch {}
    await tryRun(false);
  }

  if (!(await exists(writePath))) throw new Error('音频封装失败：输出文件未生成');
  const st = await fsp.stat(writePath);
  if (st.size < 1024) throw new Error('音频封装失败：输出文件异常');
  if (directFile) {
    while (true) {
      if (task.abort) throw new Error('已取消');
      try { await fsp.copyFile(writePath, outPath, fs.constants.COPYFILE_EXCL); break; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        outPath = path.join(dir, `${nameBase} (${n++})${suffix}`);
      }
    }
    try { await fsp.rm(writePath, { force: true }); } catch {}
  }

  // m4a 用 -c:a copy 合并时，分片自带的时长表会被原样拼接，拼缝处留下异常条目，
  // 导致容器声明时长比真实音频短 1~2%（3 小时的作品能差两分钟），
  // 播放器按容器时长走、字幕按真实样本时长生成 → 字幕越播越偏。这里就地修掉。
  if (!directFile && task.format !== 'mp3') {
    try {
      const fix = require('./m4a-fix').fixM4aTimeline(outPath);
      if (fix.fixed) {
        console.log(`[m4a] 已修正时长表：${fix.oldDuration.toFixed(1)}s → ${fix.newDuration.toFixed(1)}s`);
        task.stage = `已修正音频时长表（${fix.oldDuration.toFixed(0)}s → ${fix.newDuration.toFixed(0)}s）`;
        emit(task);
      }
    } catch (e) {
      // 修不了也不影响音频本身，只是时长标注可能不准
      console.warn('[m4a] 时长表修正失败:', e.message);
    }
  }

  task.outputPath = outPath;
  task.outBytes = st.size;
}

async function startTask(task) {
  if (task.status === 'running' || task.status === 'processing') return;
  task.status = 'running';
  task.startedAt = Date.now();
  task.stage = '获取播放列表';
  task.abort = false;
  task.paused = false;
  emit(task);

  let direct = false;
  try {
    task.stage = '解析音频地址';
    emit(task);

    if (!task.info.audioUrl) {
      const html = await fetchWithRetry(task.info.url, { referer: SITE + '/' });
      task.info = { ...task.info, ...(await parsePost(html, task.info.url)) };
    }

    if (!task.info.audioUrl) throw new Error('网页没有提供可直接读取的媒体源，请在浏览器打开作品页');
    const kind = task.info.mediaKind || classify(task.info.audioUrl, task.info.url)?.kind;
    direct = kind === 'file';
    let directFile = '';
    if (direct) directFile = await downloadDirectMedia(task);
    else if (kind === 'hls') {
      const pl = await loadPlaylist(task.info.audioUrl, task.info.url);
      task.segments = pl.segments;
      task.total = pl.segments.length;
      task.duration = pl.duration;
      task.totalBytes = 0;
      task.stage = '下载音频分片';
      emit(task);
      await downloadSegments(task);
    } else throw new Error('无法识别媒体格式');
    if (task.abort) throw new Error('已取消');

    task.status = 'processing';
    task.stage = direct ? '提取音轨中' : '封装音频中';
    emit(task);

    await mergeSegments(task, directFile);

    // 清理临时文件
    try { await fsp.rm(task.tmpDir, { recursive: true, force: true }); } catch {}

    task.status = 'done';
    task.stage = '已完成';
    task.finishedAt = Date.now();
    task.segments = [];
    try {
      const record = {
        id: task.id, title: task.title, rj: task.rj, format: task.format,
        outputPath: task.outputPath, size: task.outBytes, duration: task.duration,
        createdAt: task.createdAt, startedAt: task.startedAt, finishedAt: task.finishedAt
      };
      await getDownloadHistory().record(record);
      tasks.delete(task.id);
      send('history:changed', record);
    } catch (error) {
      send('history:error', error.message);
    }
    emit(task);
    send('task:done', publicTask(task));
  } catch (e) {
    task.segments = [];
    task.status = task.abort ? 'cancelled' : 'error';
    task.error = /matches no streams|does not contain any stream/i.test(e.message)
      ? '网页视频没有可提取的音轨' : humanizeError(e);
    task.stage = task.abort ? '已取消' : '失败';
    task.finishedAt = Date.now();
    emit(task);
    send('task:done', publicTask(task));
    if (task.abort || direct) {
      try { await fsp.rm(task.tmpDir, { recursive: true, force: true }); } catch {}
      if (direct && task.pendingOutputPath) {
        try { await fsp.rm(task.pendingOutputPath, { force: true }); } catch {}
      }
    }
  } finally {
    task.mediaAbort = null;
    task.pendingOutputPath = null;
  }
}

// ---------- IPC ----------

ipcMain.handle('app:info', async () => {
  const [ff, proxyUrl] = await Promise.all([findFFmpeg(), resolveProxyUrl(config.proxy)]);
  return {
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    ffmpeg: ff ? { path: ff.path, source: ff.source } : null,
    platform: process.platform,
    proxy: proxyAddress(proxyUrl) || null
  };
});

ipcMain.handle('config:get', async () => ({ ...config, defaultDir: DEFAULTS.downloadDir }));

function checkLibrarySender(event) {
  if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame ||
      !isMainPageUrl(event.senderFrame.url)) {
    throw new Error('请从软件主窗口打开本地库');
  }
}

function listLocalAudio(directory = config.downloadDir) {
  const { scanLocalAudio } = require('./local-library');
  return scanLocalAudio(directory, (file) => [...tasks.values()].some((task) =>
    task.status !== 'done' && task.pendingOutputPath === file));
}

const libraryCvCache = new Map();
const libraryCvPending = new Map();
const runLibraryCv = createLimiter(2);

ipcMain.handle('library:list', async (event) => {
  checkLibrarySender(event);
  const result = await listLocalAudio();
  for (const item of result.files) {
    const key = `${path.join(result.root, item.relativePath)}:${item.modifiedAt}:${item.size}`;
    item.cvList = libraryCvCache.get(key);
  }
  return result;
});

ipcMain.handle('library:actors', async (event, root, relativePath) => {
  checkLibrarySender(event);
  if (root !== path.resolve(config.downloadDir)) return [];
  const { resolveLocalAudio } = require('./local-library');
  const { readArtist, libraryCredits } = require('./library-credits');
  const file = await resolveLocalAudio(root, relativePath);
  const stat = await fsp.stat(file);
  const key = `${path.join(root, relativePath)}:${stat.mtimeMs}:${stat.size}`;
  if (libraryCvCache.has(key)) return libraryCvCache.get(key);
  if (libraryCvPending.has(key)) return libraryCvPending.get(key);
  // Limit concurrent local probes without blocking cover extraction or foreground browsing.
  const artist = runLibraryCv(async () => readArtist((await findFFmpeg())?.path, file));
  const result = artist.then(value => libraryCredits(path.parse(file).name, value, async () => {
    await loadCvIndex();
    return cvIndexCache;
  }, async rj => {
    const html = await fetchWithRetry(`${SITE}/search/${rj}/`, { referer: SITE + '/', tries: 1, timeout: 10000, priority: 'low' });
    return parseCards(loadHtml(html)).find(card => card.rj === rj);
  })).then(actors => {
    if (actors.length) libraryCvCache.set(key, actors);
    if (libraryCvCache.size > 1000) libraryCvCache.delete(libraryCvCache.keys().next().value);
    return actors;
  }).finally(() => libraryCvPending.delete(key));
  libraryCvPending.set(key, result);
  return result;
});

ipcMain.handle('history:list', (event) => {
  checkLibrarySender(event);
  const directory = config.downloadDir;
  return getDownloadHistory().list(directory, () => listLocalAudio(directory));
});

ipcMain.handle('history:reveal', async (event, id) => {
  checkLibrarySender(event);
  const record = await getDownloadHistory().get(id);
  if (!record || !(await exists(record.outputPath))) throw new Error('音频文件已移动或删除');
  shell.showItemInFolder(record.outputPath);
});

ipcMain.handle('library:open', async (event, root, relativePath, action) => {
  checkLibrarySender(event);
  if (root !== path.resolve(config.downloadDir)) throw new Error('下载目录已更改，请刷新本地库');
  const { resolveLocalAudio } = require('./local-library');
  const file = await resolveLocalAudio(root, relativePath);
  if (action === 'reveal') {
    shell.showItemInFolder(file);
    return;
  }
  const error = await shell.openPath(file);
  if (error) throw new Error(error);
});

const localCoverCache = new Map();
const localCoverPending = new Map();
const runLocalCover = createLimiter(3);

function extractCover(ffmpeg, file, embedded) {
  return new Promise((resolve) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin',
      '-protocol_whitelist', 'file,pipe', '-i', file];
    if (embedded) args.push('-map', '0:v:0');
    args.push('-frames:v', '1', '-vf', 'scale=320:320:force_original_aspect_ratio=decrease',
      '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1');
    execFile(ffmpeg, args, {
      windowsHide: true, encoding: 'buffer', timeout: 12000, maxBuffer: 2 * 1024 * 1024
    }, (err, stdout) => resolve(!err && stdout.length ? 'data:image/jpeg;base64,' + stdout.toString('base64') : ''));
  });
}

ipcMain.handle('library:cover', async (event, root, relativePath) => {
  checkLibrarySender(event);
  if (root !== path.resolve(config.downloadDir)) return '';
  const { resolveLocalAudio } = require('./local-library');
  const file = await resolveLocalAudio(root, relativePath);
  const stat = await fsp.stat(file);
  const key = file + ':' + stat.mtimeMs + ':' + stat.size;
  if (localCoverCache.has(key)) {
    const hit = localCoverCache.get(key);
    localCoverCache.delete(key);
    localCoverCache.set(key, hit);
    return hit;
  }
  if (localCoverPending.has(key)) return localCoverPending.get(key);
  const result = runLocalCover(async () => {
    if (localCoverCache.has(key)) return localCoverCache.get(key);
    const ffmpeg = await findFFmpeg();
    if (!ffmpeg) return '';
    let cover = await extractCover(ffmpeg.path, file, true);
    if (!cover) {
      const folder = path.dirname(file);
      const stem = path.basename(file, path.extname(file));
      for (const name of [stem + '.jpg', stem + '.png', stem + '.jpeg', stem + '.webp',
        'cover.jpg', 'cover.png', 'folder.jpg', 'folder.png']) {
        const image = path.join(folder, name);
        const imageStat = await fsp.lstat(image).catch(() => null);
        if (!imageStat?.isFile() || imageStat.size > 20 * 1024 * 1024) continue;
        cover = await extractCover(ffmpeg.path, image, false);
        if (cover) break;
      }
    }
    if (cover) {
      localCoverCache.delete(key);
      localCoverCache.set(key, cover);
    }
    if (localCoverCache.size > 240) localCoverCache.delete(localCoverCache.keys().next().value);
    return cover;
  }).finally(() => localCoverPending.delete(key));
  localCoverPending.set(key, result);
  return result;
});

ipcMain.handle('config:set', async (_e, patch) => {
  const before = { ...config };
  config = { ...config, ...patch };
  if (Object.hasOwn(patch, 'concurrency')) config.concurrencyUpdated = true;
  if (patch.downloadDir) {
    try { await fsp.mkdir(config.downloadDir, { recursive: true }); } catch (e) { throw new Error('无法创建下载目录：' + e.message); }
  }
  if (patch.proxy !== undefined || patch.ffmpegPath !== undefined) resetDispatcher();
  if (patch.proxy !== undefined && patch.proxy !== before.proxy) {
    // 代理变了，验证窗口要换出口：丢掉它，下次抓取时重新过验证
    pageFetcher.invalidate();
  }
  if (patch.ffmpegPath !== undefined) ffmpegInfo = null;
  saveConfig();
  if (before.downloadDir !== config.downloadDir) send('config:changed', { ...config });
  return { ...config };
});

ipcMain.handle('dialog:pickDir', async (_e, { temporary = false, defaultPath = config.downloadDir } = {}) => {
  const r = await dialog.showOpenDialog(win, {
    title: temporary ? '选择本次下载目录' : '选择默认下载目录',
    defaultPath,
    properties: ['openDirectory', 'createDirectory']
  });
  if (r.canceled || !r.filePaths.length) return null;
  if (temporary) return r.filePaths[0];
  config.downloadDir = r.filePaths[0];
  saveConfig();
  send('config:changed', { ...config });
  return config.downloadDir;
});

ipcMain.handle('dialog:pickFFmpeg', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择 ffmpeg.exe',
    properties: ['openFile'],
    filters: [{ name: 'ffmpeg', extensions: ['exe'] }]
  });
  if (r.canceled || !r.filePaths.length) return null;
  config.ffmpegPath = r.filePaths[0];
  ffmpegInfo = null;
  saveConfig();
  return await findFFmpeg();
});

function parseCategories($) {
  const seen = new Set();
  const out = [];
  $('a[href*="japaneseasmr.com/category/"]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const text = cleanText($(el).text());
    if (!text) return;
    const m = /japaneseasmr\.com\/category\/([^"?#]+)/.exec(href);
    if (!m) return;
    const slug = m[1].replace(/\/$/, '');
    if (seen.has(slug)) return;
    seen.add(slug);
    out.push({ slug, label: text, raw: text, url: SITE + '/category/' + slug + '/' });
  });
  const order = ['rating/sfw', 'rating/r-15', 'rating/maniax', 'rating/extreme', 'requested', 'otokonoko', 'futanari'];
  out.sort((a, b) => {
    const ia = order.indexOf(a.slug), ib = order.indexOf(b.slug);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  return out;
}

ipcMain.handle('site:categories', async () => parseCategories(await loadHomeDocument()));

ipcMain.handle('site:tags', async (_e, { refresh = false } = {}) => {
  return tagsCache.load('tags', async () => {
    const html = await fetchWithRetry(SITE + '/tags/', { referer: SITE + '/' });
    const $ = loadHtml(html);
    const actorSlugs = new Set([...(cvIndexCache.map?.keys() || [])].map(decodeTagSlug));
    const seen = new Set();
    const out = [];
    $('a[href*="/tag/"]').each((_, el) => {
      const text = cleanText($(el).text());
      if (!text) return;
      const source = tagSource(el, $);
      if (!source || seen.has(source.slug) || actorSlugs.has(decodeTagSlug(source.slug))) return;
      seen.add(source.slug);
      out.push({ ...source, label: text, url: SITE + '/tag/' + source.slug + '/' });
    });
    return out;
  }, { fresh: !!refresh });
});

/* ---------------- 声优（CV） ---------------- */

function actorTags(scope, $) {
  const candidates = [];
  scope.find('a[href*="/tag/"]').each((_, el) => {
    const match = /\/tag\/([^/?#]+)/.exec($(el).attr('href') || '');
    const text = cleanText($(el).text());
    if (match && text) candidates.push({ slug: match[1], ...parseCvLabel(text) });
  });
  return candidates;
}

/** 判断这个 tag 是不是声优（用 /cv/ 页的名单来判定，最准） */
let cvIndexCache = { at: 0, map: null };
let cvIndexRequest = null;

async function loadCvIndex() {
  if (cvIndexCache.map && cvIndexCache.byName && Date.now() - cvIndexCache.at < 1000 * 60 * 30) return cvIndexCache.map;
  if (!cvIndexRequest) cvIndexRequest = fetchCvIndex().finally(() => { cvIndexRequest = null; });
  return cvIndexRequest;
}

async function fetchCvIndex() {
  const html = await fetchWithRetry(SITE + '/cv/', { referer: SITE + '/' });
  const $ = loadHtml(html);
  const map = readCvDirectory($);

  // 建反查表：日文名 / 罗马音 / @handle 都能查到
  const byName = new Map();
  for (const [slug, info] of map) {
    for (const key of [info.jp, info.en, info.raw]) {
      if (!key) continue;
      const k = nameKey(key);
      if (k && !byName.has(k)) byName.set(k, slug);
    }
  }

  cvIndexCache = { at: Date.now(), map, byName };
  return map;
}

// 多个作品里同名声优只探测一次。
const cvProbeCache = new Map();

/** 用声优名去试 /tag/<name>/，命中且页面确实有作品就认 */
async function probeCvTag(name) {
  const clean = cleanText(name).trim();
  if (!clean || clean.length > 30) return null;
  try {
    // 日文名直接当 slug 用（站点 tag 常用日文原名）
    const slug = encodeURIComponent(clean);
    const html = await fetchWithRetry(`${SITE}/tag/${slug}/`, { referer: SITE + '/', tries: 2, timeout: 20000, priority: 'low' });
    // 必须是真实的 tag 页（有作品列表，或标题写着 Tag: xxx）
    const $t = loadHtml(html);
    const h1 = cleanText($t('h1').first().text());
    const hasPosts = $t('li.site-archive-post').length > 0;
    const isTagPage = /^Tag[:：]/.test(h1) || hasPosts;
    if (!isTagPage) return null;
    const title = h1.replace(/^Tag[:：]\s*/i, '');
    const info = parseCvLabel(title || clean);
    // slug 用**服务端真实 slug**（从 h1 反推不可靠），这里保留原始名字，
    // 请求时会再由 encodeURIComponent 处理
    return { slug: clean, ...info, probe: true };
  } catch {
    return null;
  }
}

function indexedActors(card) {
  const actors = resolveActors(card.cv, card.cvTags, cvIndexCache);
  for (const actor of actors) {
    const hit = cvProbeCache.get(actor.jp || actor.en);
    if (hit?.slug) {
      actor.slug ||= hit.slug;
      actor.jp ||= hit.jp;
    }
  }
  return actors;
}

async function enrichCardActors(cards, batchSize = 4) {
  const pending = cards.filter(({ cv }) => cv);
  if (!pending.length) return [];
  try { await loadCvIndex(); } catch { return []; }
  const matches = [];
  for (let i = 0; i < pending.length; i += batchSize) {
    const batch = await Promise.all(pending.slice(i, i + batchSize).map(async ({ id, cv, cvTags }) => {
      const actors = indexedActors({ cv, cvTags });
      for (const actor of actors) {
        if (actor.slug) continue;
        const name = actor.jp || actor.en;
        if (!cvProbeCache.has(name)) cvProbeCache.set(name, probeCvTag(name));
        const hit = await cvProbeCache.get(name);
        if (hit) {
          cvProbeCache.set(name, hit);
          actor.slug = hit.slug;
          actor.jp ||= hit.jp;
        }
      }
      return { id, cvList: actors };
    }));
    matches.push(...batch);
  }
  return matches;
}

// 首页的后台补全一次只提交一个查找，点击作品时无需等整批声优查找。
ipcMain.handle('site:enrichCardActors', (_e, cards) => enrichCardActors(cards, 1));

ipcMain.handle('site:cvList', async () => {
  const map = await loadCvIndex();
  const list = [...map.entries()]
    .map(([slug, info]) => ({ slug, ...info, url: SITE + '/tag/' + slug + '/' }))
    .sort((a, b) => (a.en || a.label).localeCompare(b.en || b.label, 'en'));
  return list;
});

let cvRatingIndex;
function getCvRatingIndex() {
  if (cvRatingIndex) return cvRatingIndex;
  const filename = path.join(app.getPath('userData'), 'cv-work-ratings.json');
  let saved;
  try { saved = JSON.parse(fs.readFileSync(filename, 'utf8')); } catch {}
  cvRatingIndex = createRatingIndex({
    saved,
    read: async (slug, page) => {
      const base = `${SITE}/category/rating/${slug}/`;
      const url = base + (page > 1 ? `page/${page}/` : '');
      const $ = loadHtml(await fetchWithRetry(url, { referer: SITE + '/', tries: 2, priority: 'low' }));
      return { cards: parseCards($), maxPage: archiveMaxPage($, base, page) };
    },
    save: async (value) => {
      const temp = `${filename}.${process.pid}.tmp`;
      await fsp.writeFile(temp, JSON.stringify(value), 'utf8');
      await fsp.rename(temp, filename);
    },
  });
  return cvRatingIndex;
}

ipcMain.handle('site:cvRatings', async (_e, action = 'read', age) => {
  const index = getCvRatingIndex();
  if (action === 'read') return index.all();
  if (!Object.hasOwn(cvRatingArchives, age)) throw new Error('未知的作品分级');
  if (action === 'advance') return index.advance(age, await loadCvIndex());
  if (action === 'reset') return index.reset(age);
  throw new Error('未知的索引操作');
});

ipcMain.handle('site:cvInfo', async (_e, slug) => {
  const map = await loadCvIndex();
  const hit = map.get(slug);
  if (hit) return { slug, ...hit };
  // 不在名单里就按 tag 文本兜底
  try {
    const html = await fetchWithRetry(`${SITE}/tag/${slug}/`, { referer: SITE + '/' });
    const $ = loadHtml(html);
    const h1 = cleanText($('h1').first().text()).replace(/^Tag:\s*/i, '');
    return { slug, ...parseCvLabel(h1), url: `${SITE}/tag/${slug}/` };
  } catch {
    return { slug, en: slug, jp: '', label: slug, raw: slug };
  }
});

ipcMain.handle('site:browse', async (_e, { kind = 'home', slug = '', tag = '', query = '', page = 1, deferActors = false, includeCategories = false, archiveOnly = false, sourcePages = false, refresh = false } = {}) => {
  const workPage = require('./work-pages');
  const requested = Math.max(1, parseInt(page, 10) || 1);
  let base;
  if (query) {
    base = `${SITE}/search/${encodeURIComponent(query)}/`;
  } else if (kind === 'category' && slug) {
    base = `${SITE}/category/${slug}/`;
  } else if (kind === 'cv' && tag) {
    // 声优页面就是 tag 页，默认按最新发布排序
    // slug 可能是日文原名，需要编码；站点对带 ? 的 URL 会 403，所以不用 orderby 参数
    const enc = encodeURIComponent(decodeURIComponent(String(tag))).replace(/%2F/gi, '/');
    base = `${SITE}/tag/${enc}/`;
  } else if (kind === 'tag' && tag) {
    base = `${SITE}/tag/${tag}/`;
  } else {
    base = SITE + '/';
  }
  const rawArchive = archiveOnly && sourcePages && (kind === 'cv' || kind === 'tag');
  const read = async (p) => {
    const url = base + (p > 1 ? `page/${p}/` : '');
    const cached = await browsePageCache.load(url, async () => {
      const $ = url === SITE + '/' ? await loadHomeDocument()
        : loadHtml(await fetchWithRetry(url, { referer: SITE + '/', ...(rawArchive ? { timeout: 20_000 } : {}) }));
      const result = { url, cards: parseCards($), ...parsePagination($, url) };
      if (url === SITE + '/') result.categories = parseCategories($);
      return result;
    }, { fresh: !!refresh });
    const result = {
      ...cached,
      cards: cached.cards.map((card) => ({ ...card }))
    };
    if (!includeCategories) delete result.categories;
    return result;
  };
  const browsing = rawArchive ? read(requested) : workPage(requested, read);
  // Start the index alongside the list, never hold the page for a slow lookup.
  if (deferActors) void loadCvIndex().catch(() => {});
  const data = await browsing;
  const { cards, url } = data;
  if (archiveOnly || deferActors) {
    for (const card of cards) {
      if (card.cv) card.cvList = indexedActors(card);
    }
  } else {
    const matches = new Map((await enrichCardActors(cards)).map((match) => [match.id, match]));
    cards.forEach((card) => Object.assign(card, matches.get(card.id)));
  }

  // 声优页额外把标题里的声优信息解析出来，方便界面展示
  if (kind === 'cv' && tag && !rawArchive) {
    const map = await loadCvIndex().catch(() => new Map());
    const plain = (() => { try { return decodeURIComponent(tag); } catch { return tag; } })();
    const hit = map.get(tag) || map.get(plain);
    data.cv = hit
      ? { slug: plain, ...hit }
      : { slug: plain, label: plain, en: plain, jp: '' };
  }
  return { ...data, url };
});

ipcMain.handle('site:post', async (_e, url, { refresh = false } = {}) => {
  return postCache.load(url, async () => {
    const html = await fetchWithRetry(url, { referer: SITE + '/' });
    return parsePost(html, url);
  }, { fresh: !!refresh });
});

ipcMain.handle('net:image', async (_e, url, referer) => {
  // 图片需要 Referer，渲染进程直接 <img> 会被 403，所以主进程转 base64
  const buf = await fetchWithRetry(url, { referer: referer || SITE + '/', binary: true, tries: 2, timeout: 30000 });
  const type = /\.png/i.test(url) ? 'image/png' : /\.webp/i.test(url) ? 'image/webp' : 'image/jpeg';
  return `data:${type};base64,${buf.toString('base64')}`;
});

ipcMain.handle('task:create', async (_e, info, opts) => {
  const t = newTask(info, opts || {});
  emit(t);
  // 立即开始（串行队列：同时最多 2 个任务）
  queueTask(t);
  return publicTask(t);
});

const pending = [];
let active = 0;
const MAX_ACTIVE = 2;

function queueTask(t) {
  pending.push(t.id);
  pump();
}

function pump() {
  while (active < MAX_ACTIVE && pending.length) {
    const id = pending.shift();
    const t = tasks.get(id);
    if (!t || t.status !== 'queued') continue;
    active++;
    startTask(t).finally(() => { active--; pump(); });
  }
}

ipcMain.handle('task:list', async () => [...tasks.values()].map(publicTask));

ipcMain.handle('task:pause', async (_e, id) => {
  const t = tasks.get(id);
  if (!t) return null;
  t.paused = true;
  if (t.status === 'running') t.status = 'paused';
  t.stage = '已暂停';
  t.speed = 0;
  emit(t);
  return publicTask(t);
});

ipcMain.handle('task:resume', async (_e, id) => {
  const t = tasks.get(id);
  if (!t) return null;
  t.paused = false;
  if (t.status === 'paused') { t.status = 'running'; t.stage = '继续下载'; }
  emit(t);
  return publicTask(t);
});

ipcMain.handle('task:cancel', async (_e, id) => {
  const t = tasks.get(id);
  if (!t) return null;
  t.abort = true;
  t.mediaAbort?.abort();
  t.paused = false;
  emit(t);
  return publicTask(t);
});

ipcMain.handle('task:retry', async (_e, id) => {
  const t = tasks.get(id);
  if (!t) return null;
  if (t.status === 'done' || t.status === 'running' || t.status === 'processing') return publicTask(t);
  t.status = 'queued';
  t.error = '';
  t.done = 0;
  t.bytes = 0;
  t.stage = '排队中';
  t.abort = false;
  t.paused = false;
  t.segments = [];
  // 保留已落盘的 .part 分片实现真正断点续传，仅清理残余 .tmp 和直链临时文件
  try {
    const files = await fsp.readdir(t.tmpDir).catch(() => []);
    for (const f of files) {
      if (f.endsWith('.tmp') || f === 'source.media' || f === 'list.txt') {
        await fsp.rm(path.join(t.tmpDir, f), { force: true }).catch(() => {});
      }
    }
  } catch {}
  emit(t);
  queueTask(t);
  return publicTask(t);
});

ipcMain.handle('task:remove', async (_e, id) => {
  const t = tasks.get(id);
  if (!t) return false;
  if (['running', 'processing', 'paused'].includes(t.status)) {
    t.abort = true;
    t.mediaAbort?.abort();
  }
  tasks.delete(id);
  send('task:removed', id);
  return true;
});

ipcMain.handle('shell:reveal', async (_e, p) => {
  if (!p) return;
  if (await exists(p)) shell.showItemInFolder(p);
  else {
    const dir = path.dirname(p);
    if (await exists(dir)) shell.openPath(dir);
  }
});

ipcMain.handle('shell:openExternal', async (_e, url) => {
  if (/^https?:\/\//i.test(url)) await shell.openExternal(url);
});

ipcMain.handle('shell:openDir', async (_e, dir) => {
  try { await fsp.mkdir(dir, { recursive: true }); } catch {}
  if (await exists(dir)) shell.openPath(dir);
});

// ---------- 窗口 ----------

/**
 * 网站验证：由 PageFetcher 在验证窗口里自动完成，不再弹窗让用户手动点。
 * （旧方案会无限循环：验证窗打开站点 → 站点又要验证 → 再弹验证窗）
 * 保留这个 IPC 只是为了让界面上的旧按钮仍然可用。
 */
ipcMain.handle('site:verify', async (event, url = SITE + '/') => {
  if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
    throw new Error('请从软件主窗口打开网站验证');
  }
  if (!isSiteUrl(url)) throw new Error('网站验证地址无效');
  try {
    const ok = await pageFetcher.ensureVerified(true);
    if (ok === false) throw new Error('验证已被取消，请重试');
    return true;
  } catch (e) {
    throw new Error(`网站验证失败：${e.message}`);
  }
});

/** 设置页「站点自检」：一次性报告身份、代理、挑战、cookie 全链路状态 */
ipcMain.handle('site:diagnose', async (event) => {
  if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
    throw new Error('请从软件主窗口执行站点自检');
  }
  return pageFetcher.diagnose();
});

/** 设置页轮询状态用（比推送简单，且能拿到完整快照） */
ipcMain.handle('site:status', () => pageFetcher.status());

/** 清掉站点会话（换代理/换节点后让 cookie 和连接彻底重来） */
ipcMain.handle('site:reset', async (event) => {
  if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
    throw new Error('请从软件主窗口重置站点会话');
  }
  resetDispatcher();
  pageFetcher.invalidate();
  try { await getSiteSession(); } catch { /* ignore */ }
  if (siteSession) {
    try { await siteSession.clearStorageData({ storages: ['cookies', 'cachestorage'] }); } catch { /* ignore */ }
    try { await siteSession.closeAllConnections(); } catch { /* ignore */ }
  }
  pageFetcher.invalidate();
  return pageFetcher.status();
});

ipcMain.handle('app:waitForWindow', (event) => {
  const window = win;
  if (!window || event.sender !== window.webContents || window.isVisible()) return;
  return new Promise((resolve) => {
    const ready = () => {
      window.removeListener('show', ready);
      window.removeListener('closed', ready);
      resolve();
    };
    window.once('show', ready);
    window.once('closed', ready);
  });
});

function createWindow() {
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 1000,
    minHeight: 680,
    show: false,
    backgroundColor: '#090b0e',
    title: APP_NAME,
    ...(process.platform === 'win32' ? {
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#090b0e', symbolColor: '#bec8d5', height: 62 }
    } : {}),
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,          // 需要加载 CDN 封面
      spellcheck: false
    }
  });
  win = mainWindow;

  let showTimer;
  const showMainWindow = () => {
    clearTimeout(showTimer);
    if (!mainWindow.isDestroyed() && !mainWindow.isVisible()) mainWindow.show();
  };
  mainWindow.once('ready-to-show', showMainWindow);
  mainWindow.webContents.once('did-finish-load', () => {
    if (!mainWindow.isVisible()) showTimer = setTimeout(showMainWindow, 300);
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.webContents.on('context-menu', (_, { isEditable, editFlags: f }) => {
    if (!isEditable) return;
    Menu.buildFromTemplate([
      { role: 'undo', label: '撤销', enabled: f.canUndo },
      { role: 'redo', label: '重做', enabled: f.canRedo },
      { type: 'separator' },
      { role: 'cut', label: '剪切', enabled: f.canCut },
      { role: 'copy', label: '复制', enabled: f.canCopy },
      { role: 'paste', label: '粘贴', enabled: f.canPaste },
      { role: 'delete', label: '删除', enabled: f.canDelete },
      { type: 'separator' },
      { role: 'selectAll', label: '全选', enabled: f.canSelectAll }
    ]).popup({ window: mainWindow });
  });
  mainWindow.loadFile(MAIN_PAGE);

  // ⚠️ 不要给主窗口 / 默认 session 套 UA 伪装 —— 实测会导致 Cloudflare 无限挑战。
  //    主窗口只加载本地页面，原生身份没有任何问题。详见 browser-identity.js。

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  // 给 CDN 请求补 Referer（<img> / hls.js 预览需要）
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['*://*.weeab0o.xyz/*', '*://*.weeabo0.xyz/*'] },
    (details, cb) => {
      if (!details.requestHeaders['Referer'] && !details.requestHeaders['referer']) {
        details.requestHeaders['Referer'] = SITE + '/';
        details.requestHeaders['Origin'] = SITE;
      }
      cb({ requestHeaders: details.requestHeaders });
    }
  );

  win.on('closed', () => {
    clearTimeout(showTimer);
    win = null;
    if (process.platform !== 'darwin') pageFetcher.close();
  });
}


app.whenReady().then(async () => {
  loadConfig();

  // 内核过旧时给出明确警告（Cloudflare 会持续挑战 Chromium 130 这类老内核）
  const sec = identity.diagnostics();
  if (sec.kernelOutdated) {
    console.warn(`[warn] Chromium 内核过旧（${sec.chrome}），Cloudflare 可能持续要求验证。建议升级 Electron。`);
  }

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

process.on('uncaughtException', (e) => console.error('未捕获异常:', e));
