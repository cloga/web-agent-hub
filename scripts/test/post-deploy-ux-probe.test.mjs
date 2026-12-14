import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { launchBrowser, runProbe, markdownReport } from '../verify-post-deploy-ux.mjs';

let browser;
let server;
let origin;
const fixture = (body, css = '', script = '') => `<!doctype html>
<html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,"><style>
body { margin: 0; background: #fff; color: #111; font: 16px Arial; }
button { background: #111; color: #fff; min-height: 36px; border: 0; }
${css}</style></head><body><main>${body}</main><script>${script}</script></body></html>`;

before(async () => {
  browser = await launchBrowser();
  server = http.createServer((req, res) => {
    if (req.url === '/broken-resource') {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('Unavailable');
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.end(pages[req.url] || fixture('<p>Ready</p>'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

const pages = {
  '/broken': fixture(`
    <p>status-unavailable active-turns dirty-worktree busy-or-stopped HTTP 500
    TypeError: ReferenceError: Cannot read properties of</p>
    <div class="wide">Too wide</div>
    <div class="actions"><button id="first">First</button><button id="second">Second</button></div>
    <button id="dim">Dark button</button>
    <div style="position:relative;width:150px;height:40px"><button id="covered">Covered</button>
      <div style="position:absolute;inset:0;background:#fff"></div></div>
    <div class="clip"><button id="clipped">Clipped action</button></div>`, `
    @media (max-width: 500px) { .wide { width: 900px; } }
    .actions { position: relative; height: 50px; }
    .actions button { position: absolute; width: 120px; }
    #second { left: 60px; }
    #dim { color: #292929; background: #222; }
    .clip { width: 50px; overflow: hidden; } #clipped { width: 150px; }
  `, `console.error('Synthetic console failure');
    let timerFired = false, responseReceived = false;
    function markReady() {
      if (timerFired && responseReceived) document.querySelector('main').dataset.ready = '';
    }
    setTimeout(() => {
      timerFired = true;
      markReady();
      throw new Error('Synthetic page failure');
    }, 10);
    fetch('/broken-resource').then((response) => response.text()).then(() => {
      responseReceived = true;
      markReady();
    });`),
  '/healthy': fixture(`
    <p>Readable primary text</p><button>Continue</button>
    <button disabled style="color:#333;background:#333">Inactive</button>
    <p hidden>status-unavailable</p><div style="opacity:0">TypeError:</div>
    <div style="display:none"><button>Hidden</button></div>
    <div style="background:rgba(0,0,0,.8)"><div style="background:transparent">
      <button style="color:rgba(255,255,255,.95);background:transparent">Transparent layers</button>
    </div></div>
    <div style="height:30px;overflow:auto"><div style="height:100px"></div><button>Below scroll</button></div>
    <aside class="sidebar" style="position:fixed;left:0;top:0;width:200px;height:100%;transform:translateX(-100%)"><button>Closed drawer</button></aside>
    <button style="position:relative">Parent <span role="button">nested label</span></button>`),
  '/contrast': fixture(`<p id="normal">Normal</p><p id="large">Large</p>
    <div style="background:rgba(0,0,0,.8)"><div><p id="alpha">Alpha text</p></div></div>`,
  '#normal, #large { color:#888; } #large { font-size:24px; } #alpha { color:#444; }'),
  '/blank': '<!doctype html><html><body></body></html>',
  '/viewport-clipping': fixture(`<p>Ready</p>
    <button id="bottom-clipped">Bottom action</button><button id="top-clipped">Top action</button>
    <button id="fully-clipped">Inaccessible action</button>`,
  `button { position:fixed; height:40px; }
    @keyframes clip-on-finish { from { bottom: 0; } to { bottom: -32px; } }
    #bottom-clipped { animation: clip-on-finish 450ms steps(1, end) both; }
    #top-clipped { top:-32px; right:0; } #fully-clipped { top:-60px; }`),
  '/error-prefixes': fixture('<p>TypeError:undefined ReferenceError:foo</p><p>Cannot read <span>properties of</span> missing</p>'),
  '/chained-animations': fixture('<p>Ready</p><button id="chained">Chained action</button>', `
    @keyframes first { from { opacity: .9; } to { opacity: 1; } }
    @keyframes second { from { bottom: 0; } to { bottom: -32px; } }
    #chained { position: fixed; bottom: 0; height: 40px; animation: first 160ms; }
    #chained.second { animation: second 120ms steps(1, end) both; }
  `, `document.querySelector('#chained').addEventListener('animationend', (event) => {
    if (event.animationName === 'first') requestAnimationFrame(() => event.target.classList.add('second'));
  });`),
  '/continuous-codes': fixture('<p>HTTP500</p><p>Type<span>Error:</span>undefined</p><p>status-<span>unavailable</span></p>'),
  '/fixed-ancestors': fixture(`<p>Ready</p>
    <div style="position:fixed;top:-100px"><div><button id="toolbar-top">Stop</button></div></div>
    <div style="position:fixed;bottom:-100px"><button id="toolbar-bottom">Queue</button></div>
    <div style="position:fixed;left:-200px;top:100px"><button id="toolbar-left">Steer</button></div>
    <div style="position:fixed;right:-200px;top:100px"><button id="toolbar-right">Send</button></div>
    <div style="position:fixed;top:-100px;height:60px;overflow:auto"><div style="height:120px"></div>
      <button id="offscreen-scroll-container">Unreachable</button></div>`),
  '/fixed-scroll': fixture(`<p>Ready</p>
    <div style="position:fixed;top:100px;height:40px;overflow:auto">
      <button>Visible action</button><div style="height:150px"></div><button>Scroll to action</button>
    </div>`),
  '/fixed-horizontal-scroll': fixture(`<p>Ready</p>
    <div style="position:fixed;top:100px;width:100vw;overflow-x:auto">
      <div style="width:calc(100vw + 60px);height:40px">
        <button id="recoverable-horizontal" style="margin-left:calc(100vw - 60px);width:120px">Scroll to action</button>
      </div>
    </div>`),
  '/unreachable-scroll-edges': fixture(`<p>Ready</p>
    <div style="position:fixed;left:-80px;top:100px;width:100vw;overflow-x:auto">
      <div style="width:calc(100vw + 200px)"><button id="unreachable-left" style="width:120px">Leading action</button></div>
    </div>
    <div style="position:fixed;top:-80px;left:200px;height:100vh;overflow-y:auto">
      <button id="unreachable-top" style="height:120px">Leading action</button><div style="height:100vh"></div>
    </div>`),
};

const probeFixture = async (pathname, options) => {
  const report = await runProbe({
    browser, url: `${origin}${pathname}`, readySelector: 'main', settleMs: 0, ...options,
  });
  assert.deepEqual(report.viewports.map(({ width }) => width), [390, 1280]);
  return report;
};

test('deployment runner context is evaluated only after a runner is assigned', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/deploy-swa.yml', import.meta.url), 'utf8');
  const job = workflow.split(/\r?\n {2}post-deploy-ux-probe:\r?\n/)[1];
  assert.ok(job, 'Deployment must retain the post-deploy probe job.');
  const config = job.split(/\r?\n {4}steps:/)[0];
  assert.doesNotMatch(config, /\$\{\{\s*runner\./, 'runner context is unavailable in jobs.<job_id>.env');
});

describe('isolated browser probes', { concurrency: 4 }, () => {
  test('current real web shell covers login, chat, streaming, readonly, approval, sidebar and modal', async () => {
    const report = await runProbe({ browser });
    assert.equal(report.status, 'pass', JSON.stringify(report, null, 2));
    for (const viewport of report.viewports) {
      assert.deepEqual(viewport.snapshots.map(({ state }) => state),
        ['login', 'idle', 'streaming', 'readonly', 'approval', 'sidebar', 'modal']);
      assert.ok(viewport.snapshots.every(({ metrics }) => metrics.controls > 0));
      assert.ok(viewport.snapshots.find(({ state }) => state === 'streaming').metrics.controls >= 6);
    }
    assert.deepEqual(report.viewports.flatMap(({ findings }) => findings), []);
  });

  test('non-scroll-recoverable fixed controls clipped vertically are detected', async () => {
    const report = await probeFixture('/viewport-clipping');
    for (const viewport of report.viewports) {
      for (const selector of ['#bottom-clipped', '#top-clipped', '#fully-clipped']) {
        assert.ok(viewport.findings.some((f) => f.code === 'control-clipped' && f.selector === selector), selector);
      }
    }
  });

  test('layout sampling waits for an animation started by animationend', async () => {
    const report = await probeFixture('/chained-animations');
    for (const viewport of report.viewports) {
      assert.ok(viewport.findings.some(({ code, selector }) => code === 'control-clipped' && selector === '#chained'),
        `${viewport.width}: ${JSON.stringify(viewport.findings)}`);
    }
  });

  test('a blank or unready deployment cannot pass', async () => {
    const report = await probeFixture('/blank', { readySelector: undefined, timeoutMs: 200 });
    assert.equal(report.status, 'fail');
    assert.ok(report.viewports.every(({ findings }) => findings.some(({ code }) => code === 'page-not-ready')));
  });

  test('fully offscreen fixed ancestors cannot hide their nested controls', async () => {
    const report = await probeFixture('/fixed-ancestors');
    assert.equal(report.status, 'fail');
    for (const viewport of report.viewports) {
      for (const selector of ['#toolbar-top', '#toolbar-bottom', '#toolbar-left', '#toolbar-right', '#offscreen-scroll-container']) {
        assert.ok(viewport.findings.some((f) => f.code === 'control-clipped' && f.selector === selector), `${viewport.width}: ${selector}`);
      }
    }
  });

  test('scrollable content inside an onscreen fixed panel remains recoverable', async () => {
    const report = await probeFixture('/fixed-scroll');
    assert.equal(report.status, 'pass', JSON.stringify(report));
    assert.deepEqual(report.viewports.flatMap(({ findings }) => findings), []);
  });

  test('partially visible horizontal controls can be recovered by their onscreen fixed scroller', async () => {
    const report = await probeFixture('/fixed-horizontal-scroll');
    assert.equal(report.status, 'pass', JSON.stringify(report));
    assert.deepEqual(report.viewports.flatMap(({ findings }) => findings), []);
  });

  test('a scroll container cannot recover leading-edge clipping beyond its actual scroll range', async () => {
    const report = await probeFixture('/unreachable-scroll-edges');
    assert.equal(report.status, 'fail');
    for (const viewport of report.viewports) {
      for (const selector of ['#unreachable-left', '#unreachable-top']) {
        assert.ok(viewport.findings.some((f) => f.code === 'control-clipped' && f.selector === selector), `${viewport.width}: ${selector}`);
      }
    }
  });

  test('adjacent inline text preserves technical tokens and HTTP spacing is optional', async () => {
    const report = await probeFixture('/continuous-codes');
    for (const viewport of report.viewports) {
      for (const token of ['HTTP500', 'TypeError:', 'status-unavailable']) {
        assert.ok(viewport.findings.some((f) => f.code === 'internal-code' && f.message.endsWith(token)), token);
      }
    }
  });

  test('error prefixes need no whitespace and visible inline markup cannot hide a technical string', async () => {
    const report = await probeFixture('/error-prefixes');
    for (const viewport of report.viewports) {
      for (const token of ['TypeError:', 'ReferenceError:', 'Cannot read properties of']) {
        assert.ok(viewport.findings.some((f) => f.code === 'internal-code' && f.message.endsWith(token)), token);
      }
    }
  });

  test('both viewports detect every injected runtime, layout, contrast and leak defect', async () => {
    const report = await probeFixture('/broken', { readySelector: 'main[data-ready]' });
    assert.equal(report.status, 'fail');
    assert.deepEqual(report.viewports.map(({ width, height }) => [width, height]), [[390, 844], [1280, 800]]);
    for (const viewport of report.viewports) {
      const codes = new Set(viewport.findings.map((item) => item.code));
      for (const code of ['console-error', 'page-error', 'http-server-error', 'control-overlap', 'control-clipped', 'control-obscured', 'low-contrast', 'internal-code']) {
        assert.ok(codes.has(code), `${viewport.width}: missing ${code}`);
      }
      assert.equal(codes.has('horizontal-overflow'), viewport.width === 390);
      assert.ok(viewport.findings.some((item) => item.code === 'low-contrast' && item.selector === '#dim'));
      for (const token of ['status-unavailable', 'active-turns', 'dirty-worktree', 'busy-or-stopped',
        'HTTP 500', 'TypeError:', 'ReferenceError:', 'Cannot read properties of']) {
        assert.ok(viewport.findings.some((item) => item.code === 'internal-code' && item.message.endsWith(token)), token);
      }
    }
    assert.match(markdownReport(report), /FAIL/);
    assert.ok(report.viewports.every(({ findings }) => findings.every(({ severity }) => ['error', 'warning'].includes(severity))));
  });

  test('hidden, disabled, nested and scroll-offscreen controls do not trigger false positives', async () => {
    const report = await probeFixture('/healthy');
    assert.equal(report.status, 'pass', JSON.stringify(report, null, 2));
    assert.deepEqual(report.viewports.flatMap(({ findings }) => findings), []);
  });

  test('normal text uses 4.5, large text uses 3, transparent ancestors are composited', async () => {
    const report = await probeFixture('/contrast');
    for (const viewport of report.viewports) {
      const contrast = viewport.findings.filter(({ code }) => code === 'low-contrast');
      assert.ok(contrast.some(({ selector, details }) => selector === '#normal' && details.threshold === 4.5));
      assert.ok(contrast.some(({ selector }) => selector === '#alpha'));
      assert.ok(!contrast.some(({ selector }) => selector === '#large'));
    }
  });
});
