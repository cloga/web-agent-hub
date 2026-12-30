import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from '../ux-probe/browser.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEB_DIR = path.join(ROOT, 'web');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, rawContent] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(String(rawContent), 'utf8');
    const bodyBuf = zlib.deflateRawSync(dataBuf);
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(bodyBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, bodyBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(bodyBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + bodyBuf.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function createSampleOfficeFixtures() {
  const docx = buildZip({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>季度架构评审纪要</w:t></w:r></w:p>
          <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>结论：</w:t></w:r><w:r><w:t>采用端内原生解析与隔离沙盒。</w:t></w:r></w:p>
          <w:p><w:hyperlink r:id="rIdEvil"><w:r><w:t>危险链接文本</w:t></w:r></w:hyperlink></w:p>
          <w:tbl><w:tr><w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>状态</w:t></w:r></w:p></w:tc></w:tr>
                 <w:tr><w:tc><w:p><w:r><w:t>Office 预览</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>已完成</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
        </w:body>
      </w:document>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rIdEvil" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>
      </Relationships>`,
  });

  const xlsx = buildZip({
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <sheets>
          <sheet name="概览" sheetId="1" r:id="rId1"/>
          <sheet name="明细" sheetId="2" r:id="rId2"/>
        </sheets>
      </workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
        <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
      </Relationships>`,
    'xl/sharedStrings.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>指标</t></si><si><t>延迟ms</t></si><si><t>首音TTFA</t></si><si><t>二号表数据</t></si></sst>`,
    'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
          <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>980</v></c></row>
        </sheetData>
      </worksheet>`,
    'xl/worksheets/sheet2.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="1"><c r="A1" t="s"><v>3</v></c><c r="C1"><v>42</v></c></row>
        </sheetData>
      </worksheet>`,
  });

  const pptx = buildZip({
    'ppt/presentation.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst>
      </p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
        <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
      </Relationships>`,
    'ppt/slides/slide1.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree>
          <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>第一页：PWA 体验升级</a:t></a:r></a:p></p:txBody></p:sp>
          <p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>4 秒弱网兜底与首屏防闪白</a:t></a:r></a:p></p:txBody></p:sp>
        </p:spTree></p:cSld>
      </p:sld>`,
    'ppt/slides/slide2.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree>
          <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>第二页：链路一键自检</a:t></a:r></a:p></p:txBody></p:sp>
        </p:spTree></p:cSld>
      </p:sld>`,
    'ppt/slides/_rels/slide2.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rIdN" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide2.xml"/>
      </Relationships>`,
    'ppt/notesSlides/notesSlide2.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>演讲备注：演示五节点自检卡</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
      </p:notes>`,
  });

  const html = Buffer.from(`<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:sans-serif;padding:12px}h1{color:#15803d}</style></head><body><h1>沙盒交互报表</h1><p id="iso-check">checking</p><script>
    var parentBlocked = false;
    var storageBlocked = false;
    try { void window.parent.document.title; } catch (e) { parentBlocked = true; }
    try { void window.localStorage.getItem('hub_last_theme_v1'); } catch (e) { storageBlocked = true; }
    document.getElementById('iso-check').textContent = 'isolated:' + parentBlocked + ':' + storageBlocked;
  </script></body></html>`, 'utf8');

  return { docx, xlsx, pptx, html };
}

async function serveSiteWithSwaCsp(fixtures) {
  const swaConfig = JSON.parse(await fs.readFile(path.join(WEB_DIR, 'staticwebapp.config.json'), 'utf8'));
  const appSrc = await fs.readFile(path.join(WEB_DIR, 'app.js'), 'utf8');
  const boot = 'bootstrap().catch((err) => showBootError(err && err.message));';
  const seam = `window.uxFixture = { state, showLogin, showApp, renderSessions, renderMessages, renderHosts }; showLogin(false);`;
  const sandboxHeaders = swaConfig.routes.find((r) => r.route === '/preview-sandbox.html')?.headers || {};
  const globalHeaders = swaConfig.globalHeaders || {};

  const server = http.createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    if (pathname === '/api/decisions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pendingCount: 0, decisions: [] }));
      return;
    }
    if (pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: '0.1.0' }));
      return;
    }
    if (pathname === '/api/speech/capabilities') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ defaultProvider: 'volcengine', providers: { volcengine: { configured: true }, azure: { configured: true } } }));
      return;
    }
    if (pathname === '/api/devices') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        devices: [{
          deviceId: 'sc-1',
          displayName: '客厅小机器人',
          kind: 'stackchan',
          online: true,
          relayMode: 'lan',
          volume: 65,
          connectedHardware: [{ id: 'hw-1', listening: true }],
          asrProvider: 'volcengine',
          ttsProvider: 'volcengine',
          diagnostics: {
            audioFrontend: { denoiseAvailable: true, denoiseBackend: 'gtcrn-onnx', vadAvailable: true, vadBackend: 'silero-onnx', highpassHz: 80 },
            asrCircuit: {
              state: '',
              consecutiveFailures: 0,
              failureThreshold: 3,
              providers: {
                volcengine: { consecutiveFailures: 0, tripped: false, remainingCooldownMs: 0, lastError: '' },
                azure: { consecutiveFailures: 0, tripped: false, remainingCooldownMs: 0, lastError: '' },
              },
            },
            asrTelemetry: { total: 6, fallbacks: 0, byProvider: { volcengine: { ok: 6, total: 6, e2fMs: { p50: 260, p90: 380, count: 6 } } } },
            e2eTelemetry: { total: 6, ok: 6, series: { ttfaMs: { p50: 1120, p90: 1580, count: 6 } } },
            lastDiagnostics: { lastError: null, lastSttError: null, lastTtsError: null },
          },
        }],
      }));
      return;
    }
    if (pathname === '/api/devices/sc-1/command' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, command: { commandId: 'cmd_diag_1' } }));
      return;
    }
    if (pathname === '/api/devices/sc-1/commands/cmd_diag_1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        commandId: 'cmd_diag_1',
        status: 'completed',
        deviceId: 'sc-1',
        result: {
          commandId: 'cmd_diag_1',
          action: 'get_diagnostics',
          ok: true,
          diagnostics: {
            audioFrontend: { denoiseAvailable: true, denoiseBackend: 'gtcrn-onnx', vadAvailable: true, vadBackend: 'silero-onnx', highpassHz: 80 },
            asrTelemetry: { summary: { total: 6, fallbacks: 0, byProvider: { volcengine: { ok: 6, total: 6, e2fMs: { p50: 260, p90: 380, count: 6 } } } }, recent: [] },
            e2eTelemetry: { summary: { total: 6, ok: 6, series: { ttfaMs: { p50: 1120, p90: 1580, count: 6 } } }, recent: [] },
            lastDiagnostics: { lastError: null, lastSttError: null, lastTtsError: null },
          },
          completedAt: '2026-12-30T10:00:01.000Z',
        },
      }));
      return;
    }
    if (pathname === '/api/sessions' || pathname === '/api/hosts') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(pathname === '/api/hosts' ? { hosts: [] } : { sessions: [] }));
      return;
    }
    if (pathname.startsWith('/api/attachments/owner/demo.')) {
      const ext = pathname.split('.').pop();
      const body = fixtures[ext];
      if (!body) { res.writeHead(404); res.end(); return; }
      const mimeMap = {
        docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        html: 'text/html; charset=utf-8',
      };
      res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
      res.end(body);
      return;
    }
    if (pathname.startsWith('/api/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const name = pathname === '/' ? 'index.html' : pathname.slice(1);
    const file = path.resolve(WEB_DIR, name);
    const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png' };
    const headers = { ...globalHeaders, 'Content-Type': types[path.extname(file)] || 'application/octet-stream' };
    if (pathname === '/preview-sandbox.html') {
      Object.assign(headers, sandboxHeaders);
      if (!headers['X-Frame-Options']) delete headers['X-Frame-Options'];
    }
    res.writeHead(200, headers);
    res.end(name === 'app.js' ? appSrc.replaceAll(boot, seam) : await fs.readFile(file));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('real browser: theme-init anti-FOUC, Office/HTML sandbox preview, and StackChan route diagnostic card at 360px and 1280px', { timeout: 60000 }, async (t) => {
  const fixtures = createSampleOfficeFixtures();
  const site = await serveSiteWithSwaCsp(fixtures);
  t.after(() => site.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());

  const captureDir = process.env.WAH_UX_CAPTURE_DIR || '';
  if (captureDir) await fs.mkdir(captureDir, { recursive: true });

  for (const viewport of [{ width: 360, height: 800, label: '360' }, { width: 1280, height: 860, label: '1280' }]) {
    const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
    const page = await context.newPage();
    const consoleErrors = [];
    const pageErrors = [];
    const failedRequests = [];
    const badResponses = [];
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('requestfailed', (req) => failedRequests.push(`${req.url()} (${req.failure()?.errorText || 'failed'})`));
    page.on('response', (res) => { if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`); });

    await page.addInitScript(() => {
      try { localStorage.setItem('hub_last_theme_v1', 'tech'); } catch {}
    });
    await page.goto(site.url, { waitUntil: 'networkidle' });

    // 1. Synchronous theme-init anti-FOUC verification
    const themeCheck = await page.evaluate(() => ({
      dataTheme: document.documentElement.getAttribute('data-theme'),
      colorMode: document.documentElement.getAttribute('data-color-mode'),
      metaThemeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
    }));
    assert.deepEqual(themeCheck, { dataTheme: 'tech', colorMode: 'dark', metaThemeColor: '#141517' });

    // Seed message with docx, xlsx, pptx, html attachments
    await page.evaluate(() => {
      const { state, showApp, renderMessages } = window.uxFixture;
      state.member = { memberId: 'owner', displayName: 'Owner', role: 'owner' };
      state.activeSessionId = 's_demo';
      showApp();
      state.messages = [{
        messageId: 'm_1',
        role: 'assistant',
        content: '已生成文档、表格、演示文稿和交互式 HTML 报表。',
        createdAt: '2026-12-30T10:00:00Z',
        attachments: [
          { filename: 'review.docx', url: '/api/attachments/owner/demo.docx', size: 1024 },
          { filename: 'metrics.xlsx', url: '/api/attachments/owner/demo.xlsx', size: 1024 },
          { filename: 'slides.pptx', url: '/api/attachments/owner/demo.pptx', size: 1024 },
          { filename: 'report.html', url: '/api/attachments/owner/demo.html', size: 1024 },
        ],
      }];
      renderMessages();
    });

    // 2a. DOCX preview (headings, table, javascript: link neutralized)
    await page.locator('[data-doc-preview-btn="docx"]').click();
    await page.locator('.dp-docx-h1').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.dp-docx-h1').textContent(), '季度架构评审纪要');
    assert.equal(await page.locator('.dp-docx a[href^="javascript:"]').count(), 0, 'javascript: links must be stripped');
    assert.ok((await page.locator('.dp-docx .dp-table').textContent()).includes('Office 预览'));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `docx no overflow at ${viewport.label}px`);
    if (viewport.width <= 768) {
      const box = await page.locator('.doc-preview-dialog').boundingBox();
      assert.ok(box && Math.round(box.width) === viewport.width, `mobile doc preview must be flush ${viewport.width}px wide (got ${box?.width})`);
    }
    if (captureDir) await page.screenshot({ path: path.join(captureDir, `docx-${viewport.label}.png`) });
    await page.locator('#doc-preview-close').click();

    // 2b. XLSX preview (multi-sheet switch)
    await page.locator('[data-doc-preview-btn="xlsx"]').click();
    await page.locator('.dp-sheet-tab').nth(1).click();
    assert.ok((await page.locator('.dp-xlsx-table').textContent()).includes('二号表数据'));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `xlsx no overflow at ${viewport.label}px`);
    await page.locator('#doc-preview-close').click();

    // 2c. PPTX preview (slide navigation + speaker notes)
    await page.locator('[data-doc-preview-btn="pptx"]').click();
    assert.equal(await page.locator('.dp-slide-title').textContent(), '第一页：PWA 体验升级');
    await page.locator('.dp-pptx-nav-btn', { hasText: '下一页' }).click();
    assert.equal(await page.locator('.dp-slide-title').textContent(), '第二页：链路一键自检');
    assert.ok((await page.locator('.dp-slide-notes').textContent()).includes('演讲备注：演示五节点自检卡'));
    await page.locator('#doc-preview-close').click();

    // 2d. HTML one-shot sandbox preview under real SWA CSP headers
    await page.locator('[data-doc-preview-btn="html"]').click();
    const sandboxFrame = page.frameLocator('.dp-sandbox-frame');
    await sandboxFrame.locator('#iso-check').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await sandboxFrame.locator('h1').textContent(), '沙盒交互报表');
    assert.equal(await sandboxFrame.locator('#iso-check').textContent(), 'isolated:true:true', 'sandbox must isolate parent DOM and localStorage');
    if (captureDir) await page.screenshot({ path: path.join(captureDir, `html-sandbox-${viewport.label}.png`) });
    await page.locator('#doc-preview-close').click();

    // 3. StackChan CallRouteDiagnostic one-click self-check card
    await page.evaluate(() => { window.DeviceControlUi.open({ kind: 'stackchan', deviceId: 'sc-1' }); });
    await page.locator('[data-device-tab="diag"]').waitFor({ state: 'visible' });
    await page.locator('[data-device-tab="diag"]').click();
    await page.locator('[data-route-diagnostic-run="sc-1"]').click();
    await page.locator('[data-route-diagnostic-step="tts"]').waitFor({ state: 'visible', timeout: 8000 });
    assert.equal(await page.locator('[data-route-diagnostic-step]').count(), 5);
    assert.ok((await page.locator('[data-route-diagnostic-card="sc-1"]').textContent()).includes('链路正常'));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `route diagnostic no overflow at ${viewport.label}px`);
    if (captureDir) await page.screenshot({ path: path.join(captureDir, `route-diag-${viewport.label}.png`) });

    assert.deepEqual(consoleErrors, [], `0 console errors at ${viewport.label}px`);
    assert.deepEqual(pageErrors, [], `0 pageerrors at ${viewport.label}px`);
    assert.deepEqual(failedRequests, [], `0 failed requests at ${viewport.label}px`);
    assert.deepEqual(badResponses, [], `0 unexpected HTTP >= 400 at ${viewport.label}px`);
    await context.close();
  }
});
