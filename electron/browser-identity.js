'use strict';

/**
 * 浏览器身份（Browser Identity）
 * ================================
 * 站点前面挂着 Cloudflare，它判断「这是不是真人浏览器」用的是一整套客户端特征。
 * Electron 默认会把自己的名字写进 **User-Agent**：
 *
 *     Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36
 *         (KHTML, like Gecko) 人瑞ASMR/33.4.11 Chrome/130.0.6723.191
 *         Electron/33.4.11 Safari/537.36
 *
 * 实测（见 docs/Cloudflare一劳永逸方案.md 的复现记录）：
 *   · app name 是中文时，UA 头里的非 ASCII 字节被按 Latin-1 编码发出（乱码），
 *     Cloudflare 直接判定异常客户端 —— 这就是第一次「卡在请稍候」的真正原因；
 *   · 把 app name 改成 ASCII 只是让乱码消失，UA 里仍然明晃晃写着
 *     `<AppName>/<ver>` 和 `Electron/<ver>`，照样是低分客户端；
 *   · 再叠加 Client Hints（`sec-ch-ua`）里没有 "Google Chrome" 品牌、
 *     `navigator.userAgentData` 与 UA 版本对不上，特征自相矛盾。
 *
 * 结论：只改 app name 是治标。要一劳永逸，必须让**所有**对外请求都带上
 * 一套自洽的 Chrome 身份：UA 字符串、Client Hints、navigator.userAgentData
 * 三者版本一致，且不出现 Electron / 应用名。
 *
 * 本模块就是唯一出口：版本号从 `process.versions.chrome` 推导，
 * 升级 Electron 后 UA 会自动跟着变，不会再出现「Chrome/124 配 Electron/33」这种失配。
 */

const CHROME_FULL = process.versions.chrome || '130.0.0.0';   // 例：130.0.6723.191
const CHROME_MAJOR = String(CHROME_FULL).split('.')[0];

// Chrome 101 起 UA 做了「版本精简」，UA 里只保留主版本，其余补 0
const UA_VERSION = `${CHROME_MAJOR}.0.0.0`;

const PLATFORM_UA = process.platform === 'win32'
  ? 'Windows NT 10.0; Win64; x64'
  : process.platform === 'darwin'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : 'X11; Linux x86_64';

const PLATFORM_CH = process.platform === 'win32' ? 'Windows'
  : process.platform === 'darwin' ? 'macOS' : 'Linux';

const PLATFORM_PLATFORM = process.platform === 'win32' ? 'Win32'
  : process.platform === 'darwin' ? 'MacIntel' : 'Linux x86_64';

/** 全应用统一的浏览器 UA（主进程抓取、undici 下载、所有 session 都用它） */
const USER_AGENT = `Mozilla/5.0 (${PLATFORM_UA}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${UA_VERSION} Safari/537.36`;

/** 允许站点读取的语言偏好；不传给 CDP（CDP 的 acceptLanguage 会拼出重复的 q 值） */
const ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7';

// 读不到原生 Client Hints 时的兜底值（Win11 22H2+ / Win10 的常见组合）
const FALLBACK_META = {
  platform: PLATFORM_CH,
  platformVersion: process.platform === 'win32' ? '19.0.0' : '14.0.0',
  architecture: 'x86',
  bitness: '64',
  model: '',
  mobile: false
};

let nativeMeta = null;         // 原生（Electron 自己的）高熵 Client Hints
let metadataPromise = null;    // 只探测一次的 Promise
let applied = new WeakSet();   // 已经打过 CDP 覆盖的 webContents
let lastError = '';

/* ------------------------------------------------------------------ */
/* 原生 Client Hints 探测                                              */
/* ------------------------------------------------------------------ */

/**
 * 从一个 **已经加载好的本地页面**（file://）读取 Chromium 原生高熵 Client Hints。
 *
 * 为什么必须复用已有窗口、不能自己开一个探测窗口：
 *   Electron 在「最后一个窗口被关闭」时会走 window-all-closed → 自动退出应用。
 *   实测：探测窗口 loadURL → 读取 → destroy 之后，再创建的新窗口全都
 *   报 `ERR_FAILED (-2) loading 'about:blank'`，渲染进程直接起不来。
 *   所以这里不做任何窗口创建/销毁，只借用调用方给的 webContents。
 *
 * 为什么要读原生值：platformVersion（Win10=10.0.0 / Win11=15+）、
 * architecture、bitness 这些如果瞎填，反而会和真实内核不符。
 * 只有「品牌」需要改成 Google Chrome，其余保持真值最安全。
 */
function detectNativeMetadata(wc) {
  if (metadataPromise) return metadataPromise;
  if (!wc || wc.isDestroyed()) return Promise.resolve(null);

  const promise = (async () => {
    try {
      const data = await wc.executeJavaScript(`(async () => {
        if (!navigator.userAgentData) return null;
        const high = await navigator.userAgentData.getHighEntropyValues(
          ['platform', 'platformVersion', 'architecture', 'bitness', 'model', 'mobile', 'uaFullVersion']);
        return { brands: navigator.userAgentData.brands, ...high };
      })()`);
      if (data && data.platform) {
        nativeMeta = data;
        return nativeMeta;
      }
      // about:blank / data: 不是安全上下文，读不到 —— 不缓存失败，留待下次用真实页面重试
      metadataPromise = null;
      return null;
    } catch (e) {
      lastError = 'Client Hints 探测失败：' + e.message;
      metadataPromise = null;
      return null;
    }
  })();
  metadataPromise = promise;
  return promise;
}

/**
 * 组装 Client Hints 元数据（同步，只用现有缓存/兜底值）。
 *
 * 品牌列表的构成：
 *   · 保留 Chromium 原生的 GREASE 品牌（形如 `Not?A_Brand`;v=99）——
 *     它的名字和版本是 Chromium 每次大版本自己随机生成的，
 *     照抄最真实，写死反而会和对端预期不符；
 *   · 把 "Chromium" 提升为 "Google Chrome"，版本用当前内核的真实主版本；
 *   · 平台/平台版本/架构等全部用原生值，不做任何编造。
 */
function getMetadataSync() {
  const native = nativeMeta;
  const base = native || FALLBACK_META;

  const grease = (native && Array.isArray(native.brands))
    ? native.brands.find((b) => !/chromium|google chrome/i.test(b.brand))
    : null;
  const greaseBrand = grease ? grease.brand : 'Not_A Brand';
  const greaseVersion = grease ? String(grease.version) : '24';

  return {
    brands: [
      { brand: 'Google Chrome', version: CHROME_MAJOR },
      { brand: 'Chromium', version: CHROME_MAJOR },
      { brand: greaseBrand, version: greaseVersion }
    ],
    fullVersionList: [
      { brand: 'Google Chrome', version: CHROME_FULL },
      { brand: 'Chromium', version: CHROME_FULL },
      { brand: greaseBrand, version: `${greaseVersion}.0.0.0` }
    ],
    platform: base.platform || PLATFORM_CH,
    platformVersion: base.platformVersion || FALLBACK_META.platformVersion,
    architecture: base.architecture || 'x86',
    bitness: base.bitness || '64',
    model: base.model || '',
    mobile: false
  };
}

/** 异步版本（保留给调用方 await；实际实现就是同步的，不需要额外 I/O） */
async function getMetadata() {
  return getMetadataSync();
}

/**
 * 主进程直连（undici）要带的 Client Hints 头。
 * 直接从同一份 metadata 推导，保证和窗口内请求完全一致 ——
 * 不会有硬编码的版本号哪天忘了改。
 */
function clientHintHeaders() {
  const meta = getMetadataSync();
  return {
    'Sec-CH-UA': meta.brands.map((b) => `"${b.brand}";v="${b.version}"`).join(', '),
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': `"${meta.platform}"`
  };
}
/* ------------------------------------------------------------------ */
/* 应用身份                                                            */
/* ------------------------------------------------------------------ */

/**
 * 给一个 session 设 UA。这是兜底方案：不依赖 devtools 协议，
 * 任何走这个 session 的请求（页面导航、fetch、img、audio）都会带上浏览器 UA。
 */
function applySession(ses) {
  if (!ses) return;
  try {
    // 注意：不要传 acceptLanguage，否则 CDP/session 会拼出
    // "zh-CN,zh;q=0.9;q=0.9,ja;q=0.8;q=0.8" 这种非法值
    ses.setUserAgent(USER_AGENT);
  } catch (e) {
    lastError = '设置 session UA 失败：' + e.message;
  }
}

/**
 * 给一个 webContents 打 CDP 覆盖，让 UA、navigator.userAgentData、
 * sec-ch-ua 三个层面完全一致（只设 session UA 改不了 Client Hints）。
 *
 * 失败时静默降级：session UA 已经兜住了 UA 字符串，
 * 只是 Client Hints 会保持 Electron 原样。不抛异常，不影响启动。
 */
async function applyWebContents(wc) {
  if (!wc || wc.isDestroyed()) return false;
  if (applied.has(wc)) return true;

  const meta = await getMetadata().catch(() => null);
  if (!meta) return false;

  const dbg = wc.debugger;
  try {
    if (!dbg.isAttached()) dbg.attach('1.3');
    await dbg.sendCommand('Emulation.setUserAgentOverride', {
      userAgent: USER_AGENT,
      platform: PLATFORM_PLATFORM,
      userAgentMetadata: meta
    });
    applied.add(wc);
    return true;
  } catch (e) {
    // 最常见原因：用户正好打开了 DevTools（同一 target 只能挂一个调试器）。
    // 此时 session UA 仍然生效，不必打扰用户。
    lastError = 'CDP 身份覆盖失败：' + e.message;
    if (dbg.isAttached()) {
      try { dbg.detach(); } catch { /* ignore */ }
    }
    return false;
  }
}

/**
 * 安全版：先确保 webContents 已经有渲染进程（加载过 about:blank），
 * 再挂 CDP。
 *
 * ⚠️ Electron 33 实测：对**刚创建、还没导航过**的窗口 attach debugger
 * 会让渲染进程直接崩溃（target closed）。所以必须先 loadURL('about:blank')。
 */
async function applyWebContentsSafe(wc) {
  if (!wc || wc.isDestroyed()) return false;
  if (applied.has(wc)) return true;
  try {
    if (!wc.getURL()) await wc.loadURL('about:blank');
  } catch { /* 已经有页面了 */ }
  return applyWebContents(wc);
}

/** 启动时把默认 session 也设成浏览器 UA（主窗口的 <img> / 试听请求都走它） */
function applyDefaultSession(ses) {
  applySession(ses);
}

/** 探测原生 Client Hints。需要一个已加载本地页面的 webContents（主窗口即可） */
async function init(wc) {
  try { await detectNativeMetadata(wc); } catch { /* 用兜底值 */ }
}

/* ------------------------------------------------------------------ */

function diagnostics() {
  return {
    userAgent: USER_AGENT,
    chrome: CHROME_FULL,
    chromeMajor: CHROME_MAJOR,
    platform: PLATFORM_CH,
    platformVersion: (nativeMeta && nativeMeta.platformVersion) || FALLBACK_META.platformVersion,
    metadataSource: nativeMeta ? 'native' : 'fallback',
    lastError
  };
}

module.exports = {
  USER_AGENT,
  ACCEPT_LANGUAGE,
  UA_VERSION,
  CHROME_MAJOR,
  CHROME_FULL,
  init,
  applySession,
  applyWebContents,
  applyWebContentsSafe,
  applyDefaultSession,
  getMetadata,
  getMetadataSync,
  clientHintHeaders,
  diagnostics
};
