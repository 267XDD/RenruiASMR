'use strict';

/**
 * 浏览器身份（Browser Identity）
 * ================================
 *
 * ⚠️ **本模块已不再做任何 UA / Client Hints 伪装。** 保留它只是为了统一常量
 *    和提供自检信息。请不要重新加回伪装 —— 下面是实测得出的血泪教训。
 *
 * 历史回顾（v1.0.0 ~ v1.1.0 期间的错误认知）
 * -------------------------------------------
 * v1.1.0 认为「Electron 字样 + Client Hints 里没有 Google Chrome」会被
 * Cloudflare 判为异常客户端，于是通过 CDP `Emulation.setUserAgentOverride`
 * 把主框架伪装成 Chrome。
 *
 * **实测结论：伪装让情况变得更糟。**
 *
 *   | 配置                              | 通过率 |
 *   | --------------------------------- | ------ |
 *   | Electron 33 原生身份（不伪装）     | 2~3/8  |
 *   | Electron 33 + CDP 伪装成 Chrome   | **0/6** |
 *   | Electron 45 原生身份（不伪装）     | **6/6** |
 *
 * 原因（用 `webFrameMain` 直接问跨域 iframe 得到的铁证）：
 *
 *   主框架（被 CDP 覆盖）  : Chrome/130.0.0.0    brands: Google Chrome/130
 *   Turnstile 跨域 iframe  : Chrome/130.0.6723.191 Electron/33.4.11
 *                           brands: Not?A_Brand/99 Chromium/130   ← 没被覆盖
 *
 * `Emulation.setUserAgentOverride` **只作用于当前 target，不会传播到
 * OOPIF（跨域 iframe）**。而 Turnstile 恰恰就跑在 `challenges.cloudflare.com`
 * 的 iframe 里。于是 Cloudflare 看到的是：
 * 「主框架说自己是 Chrome，iframe 说自己是 Electron」—— 自相矛盾，
 * 比老老实实承认是 Electron 可疑得多，挑战因此永不通过。
 *
 * 真正的根因
 * ----------
 * **Chromium 内核太旧。** Electron 33 的内核是 Chromium 130（2024-10），
 * 而 Cloudflare 已经把它当成过期内核。升级到 Electron 45（Chromium 156）
 * 后，不做任何伪装就能 6/6 通过，6~8 秒一次，且稳定拿到 `cf_clearance`。
 *
 * 唯一仍然必须遵守的规则
 * ----------------------
 * **`app.setName()` 只能传 ASCII。** 中文会被写进 UA 并按 Latin-1 发成乱码
 * （`人瑞ASMR` → `äººçASMR`），真实浏览器永远不会发出这种 UA。
 * 界面显示用的中文名走 `APP_NAME`，只用于窗口标题。
 */

const CHROME_FULL = process.versions.chrome || '0.0.0.0';
const CHROME_MAJOR = String(CHROME_FULL).split('.')[0];

/** 语言偏好：主进程直连（undici 下载 CDN）时带的头 */
const ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7';

/**
 * 主进程直连 CDN 用的 UA。
 * 这里**不需要**伪装 —— CDN（音频分片/封面）没有风控，用原生 UA 最诚实，
 * 也避免和窗口内请求的身份不一致。
 */
const USER_AGENT = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`;

/**
 * 历史上用于覆盖身份的函数。现在全部是**空操作**，保留签名是为了
 * 不必改动 main.js / page-fetcher.js 里的调用点。
 *
 * 不要让它们重新做事：伪装已被证明会导致 Cloudflare 无限挑战。
 */
function applySession() { /* no-op：伪装有害，见文件头说明 */ }
function applyDefaultSession() { /* no-op */ }
async function applyWebContents() { return false; }
async function applyWebContentsSafe() { return false; }
async function init() { /* no-op */ }

/**
 * 主进程直连要带的 Client Hints 头。
 * 与当前内核版本保持一致，避免出现「UA 说 156、CH 说 130」这种失配。
 */
function clientHintHeaders() {
  return {
    'Sec-CH-UA': `"Chromium";v="${CHROME_MAJOR}", "Not_A Brand";v="24"`,
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': '"Windows"'
  };
}

/** 自检面板用：报告当前内核版本，让「内核过旧」这类问题一眼可见 */
function diagnostics() {
  const major = parseInt(CHROME_MAJOR, 10) || 0;
  return {
    userAgent: USER_AGENT,
    chrome: CHROME_FULL,
    chromeMajor: CHROME_MAJOR,
    electron: process.versions.electron,
    // Cloudflare 会对过期内核加严；低于 140 基本必被挑战
    kernelOutdated: major > 0 && major < 140,
    disguise: 'disabled',
    lastError: ''
  };
}

module.exports = {
  USER_AGENT,
  ACCEPT_LANGUAGE,
  CHROME_MAJOR,
  CHROME_FULL,
  init,
  applySession,
  applyWebContents,
  applyWebContentsSafe,
  applyDefaultSession,
  clientHintHeaders,
  diagnostics
};
