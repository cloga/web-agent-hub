import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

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

function buildZip(entries, { compress = true } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, rawContent] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(String(rawContent), 'utf8');
    const method = compress ? 8 : 0;
    const bodyBuf = compress ? zlib.deflateRawSync(dataBuf) : dataBuf;
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(method, 8);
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
    central.writeUInt16LE(method, 10);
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

function loadWebScript(fileName, extraGlobals = {}) {
  const src = fs.readFileSync(path.join(WEB_DIR, fileName), 'utf8');
  const win = extraGlobals.window || {};
  const sandbox = {
    URL,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    DataView,
    ArrayBuffer,
    Blob,
    Response,
    DecompressionStream,
    ReadableStream,
    Promise,
    Map,
    Set,
    Math,
    Date,
    setTimeout,
    clearTimeout,
    performance,
    AbortController,
    window: win,
    ...extraGlobals,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = win;
  vm.runInNewContext(src, sandbox, { filename: fileName });
  return sandbox;
}

test('document-preview.js unzips deflate & stored archives safely and rejects traversal/zip-bomb payloads', async () => {
  const win = {};
  loadWebScript('office-zip-reader.js', { window: win });
  loadWebScript('document-preview.js', { window: win });
  const api = win.HubDocumentPreview;
  assert.ok(api, 'window.HubDocumentPreview must be exported');

  assert.equal(api.detectPreviewKind({ filename: 'report.docx' }), 'docx');
  assert.equal(api.detectPreviewKind({ filename: 'budget.xlsx' }), 'xlsx');
  assert.equal(api.detectPreviewKind({ filename: 'deck.pptx' }), 'pptx');
  assert.equal(api.detectPreviewKind({ filename: 'chart.html' }), 'html');
  assert.equal(api.detectPreviewKind({ filename: 'notes.txt' }), null);

  const validZip = buildZip({
    'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>',
    'word/media/pic.png': Buffer.from([137, 80, 78, 71]),
  }, { compress: true });
  const files = await api.unzipArchive(validZip.buffer.slice(validZip.byteOffset, validZip.byteOffset + validZip.byteLength));
  assert.equal(files.size, 2);
  assert.match(new TextDecoder().decode(files.get('word/document.xml')), /Hello/);

  // Reject path traversal
  const badZip = buildZip({ '../evil.txt': 'boom' }, { compress: false });
  await assert.rejects(
    api.unzipArchive(badZip.buffer.slice(badZip.byteOffset, badZip.byteOffset + badZip.byteLength)),
    /路径|path|unsafe/i,
  );

  // Reject oversized zip-bomb via maxTotalBytes option (including spoofed uncompSize=0 header) and corrupt deflate with ZERO unhandledRejection (P1 #4)
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const bigZip = buildZip({ 'a.txt': 'x'.repeat(4096) }, { compress: true });
    // Spoof declared uncompressed size to 0 in both local header and central directory so inflateRawBytes catches it dynamically
    const spoofed = Buffer.from(bigZip);
    spoofed.writeUInt32LE(0, 22);
    const cdSigPos = spoofed.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    spoofed.writeUInt32LE(0, cdSigPos + 24);
    await assert.rejects(
      api.unzipArchive(spoofed.buffer.slice(spoofed.byteOffset, spoofed.byteOffset + spoofed.byteLength), { maxTotalBytes: 512 }),
      /上限|size|limit/i,
    );

    // Corrupt deflate payload must reject cleanly without unhandledRejection
    const corrupt = Buffer.from(validZip);
    corrupt[30 + 'word/document.xml'.length] ^= 0xff;
    corrupt[30 + 'word/document.xml'.length + 1] ^= 0xff;
    await assert.rejects(
      api.unzipArchive(corrupt.buffer.slice(corrupt.byteOffset, corrupt.byteOffset + corrupt.byteLength)),
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled.length, 0, `expected 0 unhandledRejection events, got ${unhandled.length}`);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  // Regression (Round 2): open() rejects empty/missing URL and cross-origin URL without invoking fetch
  let fetchCalled = 0;
  const guardWin = { location: { origin: 'https://manifest.example' } };
  loadWebScript('office-zip-reader.js', { window: guardWin });
  loadWebScript('document-preview.js', {
    window: guardWin,
    fetch: async () => { fetchCalled += 1; return new Response(''); },
    document: { getElementById: () => ({ classList: { remove() {}, add() {}, contains: () => true }, addEventListener() {}, appendChild() {} }), addEventListener() {}, createElement: () => ({}) },
  });
  assert.equal(await guardWin.HubDocumentPreview.open({ url: '', filename: 'report.html' }), false);
  assert.equal(await guardWin.HubDocumentPreview.open({ filename: 'report.html' }), false);
  assert.equal(await guardWin.HubDocumentPreview.open({ url: 'https://evil.example/a.html', filename: 'report.html' }), false);
  assert.equal(fetchCalled, 0, 'empty or cross-origin preview URL must never trigger fetch');
});

test('preview-sandbox.js accepts only one matching nonce postMessage from window.parent and removes listener immediately', () => {
  const listeners = new Map();
  let postedReady = null;
  let writtenHtml = '';
  let writeCount = 0;
  const parentWin = {
    postMessage(msg, targetOrigin) { postedReady = { msg, targetOrigin }; },
  };
  const win = {
    parent: parentWin,
    location: { hash: '#nonce=abc123def456' },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
  };
  const doc = {
    open() {},
    write(html) { writeCount += 1; writtenHtml = html; },
    close() {},
  };

  loadWebScript('preview-sandbox.js', { window: win, document: doc });
  assert.equal(postedReady?.msg?.type, 'wah-html-preview-ready');
  assert.equal(postedReady?.msg?.nonce, 'abc123def456');
  assert.equal(postedReady?.targetOrigin, '*');
  const handler = listeners.get('message');
  assert.equal(typeof handler, 'function');

  // Wrong source or wrong nonce must be ignored
  handler({ source: {}, data: { type: 'wah-html-preview', nonce: 'abc123def456', html: '<p>bad-src</p>' } });
  handler({ source: parentWin, data: { type: 'wah-html-preview', nonce: 'wrong-nonce', html: '<p>bad-nonce</p>' } });
  assert.equal(writeCount, 0);

  // Valid one-shot message renders and unregisters listener immediately
  handler({ source: parentWin, data: { type: 'wah-html-preview', nonce: 'abc123def456', html: '<h1>OK</h1>' } });
  assert.equal(writeCount, 1);
  assert.equal(writtenHtml, '<h1>OK</h1>');
  assert.equal(listeners.has('message'), false, 'sandbox must remove message listener after one-shot render');

  // Second call even if invoked directly is a no-op
  handler({ source: parentWin, data: { type: 'wah-html-preview', nonce: 'abc123def456', html: '<h1>SECOND</h1>' } });
  assert.equal(writeCount, 1);
});

test('device-route-diagnostic.js handles real wrapped get_diagnostics command results, nested .summary, failed result.ok=false, and object speech errors (P1 #1)', async () => {
  const { window: win } = loadWebScript('device-route-diagnostic.js');
  const api = win.DeviceRouteDiagnosticUi;
  assert.ok(api, 'window.DeviceRouteDiagnosticUi must be exported');

  // 1. Real liveProbe with nested asrTelemetry.summary + e2eTelemetry.summary + device.diagnostics.asrCircuit
  const healthy = api.evaluateRouteDiagnostic({
    health: { ok: true, status: 200, rttMs: 38, version: '0.1.0' },
    device: {
      deviceId: 'sc-1',
      online: true,
      relayMode: 'lan',
      volume: 60,
      connectedHardware: [{ id: 'hw-1', listening: true }],
      asrProvider: 'volcengine',
      ttsProvider: 'volcengine',
      diagnostics: {
        asrCircuit: {
          state: '',
          consecutiveFailures: 0,
          failureThreshold: 3,
          providers: {
            volcengine: { consecutiveFailures: 0, tripped: false, remainingCooldownMs: 0, lastError: '' },
            azure: { consecutiveFailures: 0, tripped: false, remainingCooldownMs: 0, lastError: '' },
          },
        },
      },
    },
    liveProbe: {
      ok: true,
      rttMs: 145,
      diagnostics: {
        audioFrontend: { denoiseAvailable: true, denoiseBackend: 'gtcrn-onnx', vadAvailable: true, vadBackend: 'silero-onnx', highpassHz: 80 },
        asrTelemetry: { summary: { total: 10, fallbacks: 0, byProvider: { volcengine: { ok: 10, total: 10, e2fMs: { p50: 280, p90: 420, count: 10 } } } }, recent: [] },
        e2eTelemetry: { summary: { total: 10, ok: 10, series: { ttfaMs: { p50: 1150, p90: 1680, count: 10 } } }, recent: [] },
        lastDiagnostics: { lastError: null, lastSttError: null, lastTtsError: null },
      },
    },
    speechCapabilities: { providers: { volcengine: { configured: true }, azure: { configured: true } } },
  });
  assert.equal(healthy.overall, 'ok');
  assert.equal(healthy.steps.length, 5);
  assert.ok(healthy.steps.every((s) => s.status === 'ok'));
  assert.match(healthy.steps.find((s) => s.id === 'hub').detail, /v0\.1\.0/);
  assert.match(healthy.steps.find((s) => s.id === 'asr').detail, /280ms/);
  assert.match(healthy.steps.find((s) => s.id === 'tts').detail, /1\.15s/);

  // 2. Object-shaped speech errors (classifySpeechError) MUST NOT render [object Object] and preserve device.diagnostics.asrCircuit
  const broken = api.evaluateRouteDiagnostic({
    health: { ok: true, status: 200, rttMs: 42, protocol: 2 },
    device: {
      deviceId: 'sc-1',
      online: true,
      relayMode: 'cloud',
      volume: 0,
      connectedHardware: [{ id: 'hw-1', listening: false }],
      asrProvider: 'azure',
      ttsProvider: 'azure',
      diagnostics: {
        audioFrontend: { denoiseAvailable: false, vadAvailable: false, highpassHz: 80 },
        asrCircuit: {
          state: '',
          consecutiveFailures: 0,
          failureThreshold: 3,
          providers: {
            volcengine: { consecutiveFailures: 3, tripped: true, remainingCooldownMs: 45000, lastError: 'volc timeout' },
            azure: { consecutiveFailures: 4, tripped: true, remainingCooldownMs: 60000, lastError: 'Azure 401' },
          },
        },
        lastDiagnostics: {
          lastSttError: { stage: 'stt', provider: 'azure', status: 401, code: 'AUTH_401', userMessage: 'Azure 语音鉴权失败' },
          lastTtsError: { stage: 'tts', provider: 'azure', status: 403, code: 'QUOTA_403', userMessage: 'TTS 额度耗尽' },
        },
      },
    },
    liveProbe: { ok: true, rttMs: 120, diagnostics: { audioFrontend: { denoiseAvailable: false, vadAvailable: false, highpassHz: 80 } } },
    speechCapabilities: { providers: { azure: { configured: true } } },
  });
  assert.equal(broken.overall, 'error');
  const asrStep = broken.steps.find((s) => s.id === 'asr');
  const ttsStep = broken.steps.find((s) => s.id === 'tts');
  assert.equal(asrStep.status, 'error');
  assert.match(asrStep.detail, /Azure 语音鉴权失败/);
  assert.equal(asrStep.detail.includes('[object Object]'), false);
  assert.equal(ttsStep.status, 'error');
  assert.match(ttsStep.detail, /TTS 额度耗尽/);
  assert.equal(ttsStep.detail.includes('[object Object]'), false);

  // 2b. Regression (Round 2): Real single-provider tripped asrCircuit (with lastSttError cleared after fallback) MUST report warn (degraded), not ok
  const degraded = api.evaluateRouteDiagnostic({
    health: { ok: true, status: 200, rttMs: 30, version: '0.1.0' },
    device: {
      deviceId: 'sc-1',
      online: true,
      relayMode: 'lan',
      volume: 60,
      connectedHardware: [{ id: 'hw-1', listening: true }],
      asrProvider: 'auto',
      ttsProvider: 'volcengine',
      diagnostics: {
        audioFrontend: { denoiseAvailable: true, denoiseBackend: 'gtcrn', vadAvailable: true, vadBackend: 'silero', highpassHz: 80 },
        asrCircuit: {
          state: '',
          consecutiveFailures: 0,
          failureThreshold: 3,
          providers: {
            volcengine: { consecutiveFailures: 3, tripped: true, remainingCooldownMs: 30000, lastError: 'WS 1006' },
            azure: { consecutiveFailures: 0, tripped: false, remainingCooldownMs: 0, lastError: '' },
          },
        },
        lastDiagnostics: { lastError: null, lastSttError: null, lastTtsError: null },
      },
    },
    liveProbe: { ok: true, rttMs: 90, diagnostics: null },
    speechCapabilities: { providers: { volcengine: { configured: true }, azure: { configured: true } } },
  });
  const degAsr = degraded.steps.find((s) => s.id === 'asr');
  assert.equal(degAsr.status, 'warn', 'single tripped provider in real asrCircuit.providers must report degraded warn');
  assert.match(degAsr.detail, /降级.*Azure/);

  // 2c. Real both-providers-tripped asrCircuit with empty state='' and no lastSttError MUST report error/已熔断
  const allTripped = api.evaluateRouteDiagnostic({
    health: { ok: true, status: 200, rttMs: 30, version: '0.1.0' },
    device: {
      deviceId: 'sc-1',
      online: true,
      volume: 60,
      connectedHardware: [{ id: 'hw-1' }],
      asrProvider: 'auto',
      diagnostics: {
        audioFrontend: { denoiseAvailable: true, vadAvailable: true, highpassHz: 80 },
        asrCircuit: {
          state: '',
          consecutiveFailures: 0,
          failureThreshold: 3,
          providers: {
            volcengine: { consecutiveFailures: 3, tripped: true, remainingCooldownMs: 30000, lastError: 'volc fail' },
            azure: { consecutiveFailures: 3, tripped: true, remainingCooldownMs: 30000, lastError: 'azure fail' },
          },
        },
      },
    },
    liveProbe: { ok: true, rttMs: 90, diagnostics: null },
    speechCapabilities: { providers: { volcengine: { configured: true }, azure: { configured: true } } },
  });
  const tripAsr = allTripped.steps.find((s) => s.id === 'asr');
  assert.equal(tripAsr.status, 'error');
  assert.equal(tripAsr.metric, '已熔断');

  // 3. runDiagnostic unwraps real { status: 'completed', result: { ok: false, error } } as ws warn (never falsely ok)
  const { window: winRun } = loadWebScript('device-route-diagnostic.js', {
    fetch: async (url) => {
      if (url === '/api/health') return new Response(JSON.stringify({ ok: true, version: '0.1.0' }), { status: 200 });
      if (url.endsWith('/command')) return new Response(JSON.stringify({ ok: true, command: { commandId: 'cmd_fail' } }), { status: 200 });
      if (url.endsWith('/commands/cmd_fail')) {
        return new Response(JSON.stringify({
          ok: true,
          status: 'completed',
          result: { commandId: 'cmd_fail', action: 'get_diagnostics', ok: false, error: 'gateway_busy' },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ providers: { azure: { configured: true } } }), { status: 200 });
    },
  });
  const failReport = await winRun.DeviceRouteDiagnosticUi.runDiagnostic({
    deviceId: 'sc-fail',
    online: true,
    connectedHardware: [{ id: 'hw-1' }],
    volume: 50,
  }, {});
  const wsStep = failReport.steps.find((s) => s.id === 'ws');
  assert.equal(wsStep.status, 'warn', 'result.ok === false must not report ws step as ok');
  assert.match(wsStep.detail, /gateway_busy/);

  const summaryText = api.formatDiagnosticReportText(broken, '客厅小机器人');
  assert.match(summaryText, /客厅小机器人/);
  assert.match(summaryText, /ASR/);
});
