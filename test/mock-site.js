'use strict';
// 本地 mock 站点：模拟 Cloudflare 的几种响应，用来回归测试 page-fetcher
const http = require('http');

const REAL_HTML = `<!doctype html><html><head><title>Japanese ASMR</title></head><body>
${'<div class="card"><h2 class="entry-title"><a href="/1/">test</a></h2></div>'.repeat(60)}
<!-- Cloudflare 给正常页面注入的 JSD 检测脚本，真实站点里也有 -->
<script>(function(){var u='/cdn-cgi/challenge-platform/scripts/jsd/main.js';})();</script>
</body></html>`;

const CHALLENGE_HTML = `<!doctype html><html><head><title>请稍候…</title>
<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script>
</head><body><div id="cf-challenge-running">请稍候…</div></body></html>`;

function createMock({ port = 0 } = {}) {
  const state = {
    homeHits: 0,
    challengeEveryHomeHit: false,   // 首页永远挑战
    challengeOnce: false,           // 首页第一次挑战、之后放行
    turnstile: false,
    reachable: true
  };

  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    state.lastPath = url;
    state.lastHeaders = req.headers;

    if (!state.reachable) { req.socket.destroy(); return; }

    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
      res.end(body);
    };

    if (url === '/') {
      state.homeHits++;
      const challenged = state.challengeEveryHomeHit ||
        (state.challengeOnce && state.homeHits === 1);
      if (state.turnstile) {
        return send(200, `<!doctype html><html><head><title>请稍候…</title></head><body>
          <div id="challenge-stage"><iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv2/test"></iframe></div>
          </body></html>`);
      }
      if (challenged) {
        return send(403, CHALLENGE_HTML, { 'cf-mitigated': 'challenge' });
      }
      return send(200, REAL_HTML);
    }
    if (url === '/pass') return send(200, REAL_HTML);
    if (url === '/soft') return send(200, CHALLENGE_HTML);            // 200 但内容是挑战页
    if (url === '/legal') {
      return send(451, `<!doctype html><html class="no-js" lang="ko"><head><title>법적 사유로 이용 불가</title></head>
        <body><div id="cf-wrapper"><span class="cf-error-code">451</span></div></body></html>`);
    }
    if (url === '/404') return send(404, '<html><head><title>Not Found</title></head><body>' + 'x'.repeat(3000) + '</body></html>');
    if (url === '/slow') { setTimeout(() => send(200, REAL_HTML), 3000); return; }
    if (url === '/slow-body') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.write('<html><body>'); // Never finishes; the client must release the browse queue.
      return;
    }
    return send(404, 'nope');
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({ server, state, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

module.exports = { createMock, REAL_HTML, CHALLENGE_HTML };

if (require.main === module) {
  createMock({ port: Number(process.argv[2]) || 9600 }).then(({ url }) => {
    console.log('mock site on', url);
  });
}
