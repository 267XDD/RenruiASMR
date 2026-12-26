'use strict';
/**
 * PageFetcher 回归测试（electron 环境运行）：
 *   npm test
 *
 * 覆盖：正常页、auto 挑战、200 软挑战、451 地区封锁、404、网络中断、取消验证。
 *
 * ⚠️ 这里**不测试** UA 伪装 —— v1.1.0 的伪装已被实测证明有害（0/6 通过），
 *    相关断言已移除。详见 electron/browser-identity.js 顶部说明。
 */
const path = require('path');
const { app, session } = require('electron');
const { PageFetcher } = require('../electron/page-fetcher');
const identity = require('../electron/browser-identity');
const { createMock } = require('./mock-site');

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

// 每个用例结束都会关闭验证窗口。若不拦截 window-all-closed，
// Electron 会在「最后一个窗口关闭」时退出应用，后面的用例根本没机会跑。
app.on('window-all-closed', () => { /* 测试里保持进程存活 */ });

(async () => {
  await app.whenReady();

  const mock = await createMock();
  const ses = session.fromPartition('persist:test-pf-' + Date.now());

  /** 每个测试用独立实例，互不影响 */
  const make = () => new PageFetcher({
    getSession: async () => ses,
    siteUrl: mock.url,
    onState: () => {}
  });

  // 0. 内核版本（过旧会被 Cloudflare 持续挑战，这是 v1.1.0 故障的真根因）
  {
    const sec = identity.diagnostics();
    const major = parseInt(sec.chromeMajor, 10) || 0;
    check('Chromium 内核不过旧（≥140）', !sec.kernelOutdated && major >= 140,
      `Electron ${sec.electron} / Chromium ${sec.chrome}`);
    check('UA 伪装已关闭', sec.disguise === 'disabled', sec.disguise);
  }

  // 1. 正常页
  {
    const pf = make();
    const html = await pf.fetchHtml(mock.url + '/pass', { retries: 0 });
    check('正常页面返回 HTML', html.includes('Japanese ASMR') && html.length > 2000, `${html.length} 字节`);
    // 验证窗口必须一开始就是可见的（隐藏窗口过不了挑战）。
    // 注意：验证成功后 _settleWindow() 会最小化窗口，所以这里要同时接受
    // 「可见」和「已最小化」两种状态 —— 都说明它确实被 show 过，
    // 而不是创建时 show:false 一直藏着。
    const w = pf.win;
    const wasShown = !!(w && !w.isDestroyed() && (w.isVisible() || w.isMinimized()));
    check('验证窗口被真正显示过（非隐藏启动）', wasShown, `visible=${w?.isVisible()} minimized=${w?.isMinimized()}`);
    pf.close();
  }

  // 2. 403 + cf-mitigated: challenge，重试后自动通过
  {
    const pf = make();
    mock.state.challengeOnce = true;
    mock.state.homeHits = 0;
    const html = await pf.fetchHtml(mock.url + '/', { retries: 2 });
    check('403 挑战可自动恢复', html.includes('Japanese ASMR'));
    check('挑战被计数', pf.stats.challenges >= 1, `challenges=${pf.stats.challenges}`);
    mock.state.challengeOnce = false;
    pf.close();
  }

  // 3. 451 地区封锁：立即失败且带 regionBlocked，不重试
  {
    const pf = make();
    const t = Date.now();
    let err = null;
    try { await pf.fetchHtml(mock.url + '/legal', { retries: 3 }); } catch (e) { err = e; }
    const ms = Date.now() - t;
    check('451 被识别为地区封锁', !!err && err.regionBlocked === true, err ? err.message : '未抛错');
    check('451 不浪费重试次数', ms < 15000, `${ms}ms`);
    check('451 会把状态标为 blocked', pf.state === 'blocked', pf.state);
    pf.close();
  }

  // 4. 404 立即失败且 notFound
  {
    const pf = make();
    const t = Date.now();
    let err = null;
    try { await pf.fetchHtml(mock.url + '/404', { retries: 3 }); } catch (e) { err = e; }
    const ms = Date.now() - t;
    check('404 标记为 notFound', !!err && err.notFound === true, err ? err.message : '未抛错');
    check('404 不重试', ms < 15000, `${ms}ms`);
    pf.close();
  }

  // 5. 200 软挑战页（内容仍是挑战页）也应识别为挑战而不是当成正常页
  {
    const pf = make();
    let err = null;
    try { await pf.fetchHtml(mock.url + '/soft', { retries: 0 }); } catch (e) { err = e; }
    check('200 软挑战被识别', !!err && (err.challenge || /HTTP 200/.test(err.message)), err ? err.message : '未抛错');
    pf.close();
  }

  // 6. 站点自检
  {
    const pf = make();
    const report = await pf.diagnose();
    check('自检通过', report.ok === true, `status=${report.status} ${report.error}`);
    check('自检报告含 UA', !!report.userAgent);
    check('自检报告含内核版本', !!report.security && !!report.security.chrome, report.security?.chrome);
    check('自检记录 cookie 字段', Array.isArray(report.cookies));
    check('自检步骤完整', report.steps.length >= 4, `${report.steps.length} 步`);
    pf.close();
  }

  // 7. 并发与优先级队列：并发 5 个请求不会互相踩，且高优先级插队到低优先级之前
  {
    const pf = make();
    const htmls = await Promise.all(Array.from({ length: 5 }, () => pf.fetchHtml(mock.url + '/pass', { retries: 0 })));
    check('并发请求全部成功', htmls.every((h) => h.includes('Japanese ASMR')));
    check('统计计数正确', pf.stats.pages === 5, `pages=${pf.stats.pages}`);

    // 用 maxConcurrency=1 确定性验证 high 优先级插队到排队的 low 之前
    const pfPrio = new PageFetcher({
      getSession: async () => ses,
      siteUrl: mock.url,
      onState: () => {},
      maxConcurrency: 1
    });
    await pfPrio.fetchHtml(mock.url + '/pass', { retries: 0 });
    const order = [];
    const origFetch = pfPrio._pageFetch.bind(pfPrio);
    pfPrio._pageFetch = async (url, timeout) => {
      const tag = new URL(url).searchParams.get('tag');
      if (tag) order.push(tag);
      await new Promise((r) => setTimeout(r, 30));
      return origFetch(url, timeout);
    };
    const p1 = pfPrio.fetchHtml(mock.url + '/pass?tag=first', { retries: 0, priority: 'low' });
    const p2 = pfPrio.fetchHtml(mock.url + '/pass?tag=low-queued', { retries: 0, priority: 'low' });
    const p3 = pfPrio.fetchHtml(mock.url + '/pass?tag=high-urgent', { retries: 0, priority: 'high' });
    await Promise.all([p1, p2, p3]);
    check('高优先级请求排在低优先级之前', order.join(',') === 'first,high-urgent,low-queued', order.join(','));
    pfPrio.close();
    pf.close();
  }

  // 响应头已到，但正文无限停滞时，后续请求也应能继续。
  {
    const pf = make();
    await pf.fetchHtml(mock.url + '/pass', { retries: 0 });
    const slow = pf.fetchHtml(mock.url + '/slow-body', { timeout: 500 }).catch((e) => e);
    const next = pf.fetchHtml(mock.url + '/pass', { retries: 0 });
    const err = await slow;
    check('响应正文停滞时报超时', err.timedOut === true && /读取网页超时/.test(err.message), err.message);
    check('超时后下一次网页请求能够完成', (await next).includes('Japanese ASMR'));
    pf.close();
  }

  // 8. 代理失效/站点不可达时的报错（应快速失败，不等满两分钟）
  {
    const pf = make();
    mock.state.reachable = false;
    let err = null;
    const t = Date.now();
    try { await pf.fetchHtml(mock.url + '/pass', { retries: 0 }); } catch (e) { err = e; }
    const ms = Date.now() - t;
    check('不可达时报错清晰', !!err, err ? err.message : '未抛错');
    check('不可达快速失败（<30s）', ms < 30000, `${ms}ms`);
    check('不可达被标记为网络错误', !!err && err.network === true, err ? String(err.network) : '');
    mock.state.reachable = true;
    pf.close();
  }

  // 9. 验证过程中被「清除验证缓存」取消：应安静返回，不把状态覆盖成超时错误
  {
    const pf = make();
    // 让站点一直卡在挑战页，制造一个长时间运行的验证
    mock.state.turnstile = true;
    const t = Date.now();
    const pending = pf.fetchHtml(mock.url + '/', { retries: 0 }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 1500));
    const midState = pf.state;
    pf.invalidate();                               // 等价于点「清除验证缓存」
    const result = await Promise.race([
      pending,
      new Promise((r) => setTimeout(() => r('STILL_RUNNING'), 30000))
    ]);
    const ms = Date.now() - t;
    check('取消前状态是验证中', midState === 'verifying', midState);
    check('取消后验证立即结束（不傻等到超时）', result !== 'STILL_RUNNING' && ms < 10000, `${ms}ms`);
    check('取消后状态回到 idle', pf.state === 'idle', pf.state);
    check('取消不会被记成超时错误', !/超时/.test(pf.stateDetail || ''), pf.stateDetail);
    mock.state.turnstile = false;
    pf.close();
  }

  // 10. 挑战卡住时**不会**重新导航（v1.1.0 的 reloadAfter 会打断挑战脚本）
  {
    const pf = make();
    mock.state.turnstile = true;                      // 永远停在挑战页
    let navigations = 0;
    const origEnsure = pf._ensureWindow.bind(pf);
    pf._ensureWindow = async () => {
      const w = await origEnsure();
      if (!w.__counted) {
        w.__counted = true;
        w.webContents.on('did-start-navigation', (_e, _u, _inPlace, isMain) => { if (isMain) navigations++; });
      }
      return w;
    };
    const err = await pf.fetchHtml(mock.url + '/', { retries: 0 }).catch((e) => e);
    check('挑战超时后报错', !!err && !!err.challenge, err ? err.message.slice(0, 50) : '未抛错');
    check('验证期间只导航一次（不主动刷新）', navigations <= 2, `主框架导航 ${navigations} 次`);
    mock.state.turnstile = false;
    pf.close();
  }

  mock.server.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  app.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('测试崩溃:', e);
  setTimeout(() => app.exit(1), 300);
});

setTimeout(() => { console.log('TEST_TIMEOUT'); app.exit(2); }, 600000);
