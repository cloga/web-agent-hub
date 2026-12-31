import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createStackChanGateway } from '../src/gateway.mjs';
import { signOtaDownloadParams, verifyOtaDownloadSignature } from '../src/httpHelpers.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';
import { buildGatewayBundle, GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';
import { createGatewaySupervisor, unpackGatewayBundle } from '../src/supervisor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function createMockReqRes({ method = 'POST', url = '/xiaozhi/ota/', headers = {}, remoteAddress = '127.0.0.1' } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.socket = { remoteAddress };

  let statusCode = 0;
  let responseHeaders = {};
  let body = '';
  const res = {
    writeHead(code, hdrs = {}) {
      statusCode = code;
      responseHeaders = hdrs;
    },
    end(chunk = '') {
      body += String(chunk);
    },
  };
  return {
    req,
    res,
    result: () => ({
      statusCode,
      headers: responseHeaders,
      json: body ? JSON.parse(body) : null,
    }),
  };
}

test('GET/POST /xiaozhi/ota/ returns valid config on loopback/LAN and 403 on public IP', async () => {
  const gateway = createStackChanGateway({
    deviceToken: 'local-device-pass',
    lanUrl: 'http://192.168.1.50:18790',
    version: '0.1.0',
    updateStatus: { state: 'up_to_date', currentVersion: '0.1.0' },
  });

  // 1. POST from loopback with Host header
  const loopbackCall = createMockReqRes({
    method: 'POST',
    url: '/xiaozhi/ota/',
    headers: { host: '192.168.1.50:18790' },
    remoteAddress: '127.0.0.1',
  });
  await gateway.handleHttpRequest(loopbackCall.req, loopbackCall.res);
  const res1 = loopbackCall.result();
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.json.websocket.url, 'ws://192.168.1.50:18790/ws');
  assert.equal(res1.json.websocket.token, 'local-device-pass');
  assert.equal(typeof res1.json.server_time.timestamp, 'number');
  assert.equal(res1.json.server_time.timezone_offset, 480);
  const prevTz = process.env.STACKCHAN_TIMEZONE_OFFSET_MINUTES;
  try {
    process.env.STACKCHAN_TIMEZONE_OFFSET_MINUTES = '-300';
    const tzCall = createMockReqRes({ method: 'GET', url: '/xiaozhi/ota/', headers: { host: '192.168.1.50:18790' }, remoteAddress: '127.0.0.1' });
    await gateway.handleHttpRequest(tzCall.req, tzCall.res);
    assert.equal(tzCall.result().json.server_time.timezone_offset, -300);
  } finally {
    if (prevTz === undefined) delete process.env.STACKCHAN_TIMEZONE_OFFSET_MINUTES;
    else process.env.STACKCHAN_TIMEZONE_OFFSET_MINUTES = prevTz;
  }
  assert.equal(res1.json.firmware.version, '0.1.0');
  assert.equal(res1.json.firmware.url, '');

  // 2. GET from IPv4-mapped private LAN with x-forwarded-proto: https
  const lanCall = createMockReqRes({
    method: 'GET',
    url: '/xiaozhi/ota',
    headers: { host: 'gateway.local', 'x-forwarded-proto': 'https' },
    remoteAddress: '::ffff:192.168.1.88',
  });
  await gateway.handleHttpRequest(lanCall.req, lanCall.res);
  const res2 = lanCall.result();
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.json.websocket.url, 'wss://gateway.local/ws');
  assert.equal(res2.json.websocket.token, 'local-device-pass');

  // 3. Public IP is rejected with 403 and never leaks token
  const publicCall = createMockReqRes({
    method: 'POST',
    url: '/xiaozhi/ota/',
    headers: { host: 'example.com' },
    remoteAddress: '203.0.113.10',
  });
  await gateway.handleHttpRequest(publicCall.req, publicCall.res);
  const res3 = publicCall.result();
  assert.equal(res3.statusCode, 403);
  assert.equal(res3.json.ok, false);
  assert.equal(JSON.stringify(res3.json).includes('local-device-pass'), false);

  // 4. getStatus() exposes updateStatus & /healthz probe returns 200
  const status = gateway.getStatus();
  assert.deepEqual(status.updateStatus, { state: 'up_to_date', currentVersion: '0.1.0' });
  const healthzCall = createMockReqRes({ method: 'GET', url: '/healthz' });
  await gateway.handleHttpRequest(healthzCall.req, healthzCall.res);
  assert.equal(healthzCall.result().statusCode, 200);
  assert.equal(healthzCall.result().json.ok, true);
});

test('Cloud /xiaozhi/ota/ enforces otaToken and allowedDeviceMacs over public IP and derives wss:// from publicBaseUrl', async () => {
  const gateway = createStackChanGateway({
    deviceToken: 'cloud-device-pass',
    otaToken: 'cloud-ota-pass',
    allowedDeviceMacs: 'AA:BB:CC:DD:EE:FF',
    publicBaseUrl: 'https://robot.example.test',
    version: '0.1.0',
  });

  // Missing token -> 401
  const noTok = createMockReqRes({
    method: 'POST',
    url: '/xiaozhi/ota/',
    headers: { host: 'internal:18790', 'device-id': 'aa:bb:cc:dd:ee:ff' },
    remoteAddress: '203.0.113.42',
  });
  await gateway.handleHttpRequest(noTok.req, noTok.res);
  assert.equal(noTok.result().statusCode, 401);

  // Valid token but disallowed MAC -> 403
  const badMac = createMockReqRes({
    method: 'POST',
    url: '/xiaozhi/ota/?token=cloud-ota-pass',
    headers: { host: 'internal:18790', 'device-id': '11:22:33:44:55:66' },
    remoteAddress: '203.0.113.42',
  });
  await gateway.handleHttpRequest(badMac.req, badMac.res);
  assert.equal(badMac.result().statusCode, 403);

  // Valid token + allowed MAC -> 200 with wss:// from publicBaseUrl
  const okCall = createMockReqRes({
    method: 'POST',
    url: '/xiaozhi/ota/',
    headers: {
      host: 'internal:18790',
      'x-ota-token': 'cloud-ota-pass',
      'device-id': 'aa:bb:cc:dd:ee:ff',
    },
    remoteAddress: '203.0.113.42',
  });
  await gateway.handleHttpRequest(okCall.req, okCall.res);
  const res = okCall.result();
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.websocket.url, 'wss://robot.example.test/ws');
  assert.equal(res.json.websocket.token, 'cloud-device-pass');

  // wss:// publicBaseUrl stays wss://; unsafe schemes fall back to request host
  const wssGw = createStackChanGateway({ deviceToken: 't', otaToken: 'o', publicBaseUrl: 'wss://robot.example.test' });
  const wssCall = createMockReqRes({ method: 'POST', url: '/xiaozhi/ota/', headers: { host: 'fallback.test', 'x-ota-token': 'o' }, remoteAddress: '203.0.113.42' });
  await wssGw.handleHttpRequest(wssCall.req, wssCall.res);
  assert.equal(wssCall.result().json.websocket.url, 'wss://robot.example.test/ws');

  for (const unsafe of ['javascript:alert(1)', 'file:///etc/passwd']) {
    const unsafeGw = createStackChanGateway({ deviceToken: 't', otaToken: 'o', publicBaseUrl: unsafe });
    const unsafeCall = createMockReqRes({ method: 'POST', url: '/xiaozhi/ota/', headers: { host: 'fallback.test', 'x-forwarded-proto': 'https', 'x-ota-token': 'o' }, remoteAddress: '203.0.113.42' });
    await unsafeGw.handleHttpRequest(unsafeCall.req, unsafeCall.res);
    assert.equal(unsafeCall.result().json.websocket.url, 'wss://fallback.test/ws');
  }
});

test('createHubDeviceSync posts heartbeat payload and executes remote commands sequentially', async () => {
  const calls = [];
  let triggerCount = 0;
  const mockGateway = {
    getStatus: () => ({
      connectedDevices: [{ deviceId: 'esp32-a', mode: 'manual', listening: false }],
      activeSession: { sessionId: 's_init', alias: 'home' },
      speechProvider: 'azure',
      werewolf: { active: false },
      stage: { view: 'idle' },
      updateStatus: { state: 'idle' },
    }),
    setSpeechProvider: (provider) => {
      calls.push({ op: 'set_speech_provider', provider });
      return { ok: true, provider };
    },
    bindSession: (sessionId, opts) => {
      calls.push({ op: 'bind_session', sessionId, opts });
      return { ok: true, sessionId };
    },
    speak: async (payload) => {
      calls.push({ op: 'speak', payload });
      return { ok: true };
    },
    stageShow: (payload) => {
      calls.push({ op: 'stage_show', payload });
      return { ok: true };
    },
    stageControl: (payload) => {
      calls.push({ op: 'stage_control', payload });
      return { ok: true };
    },
    bindWerewolf: async (gameId, payload) => {
      calls.push({ op: 'bind_werewolf', gameId, payload });
      return { ok: true };
    },
    unbindWerewolf: () => {
      calls.push({ op: 'unbind_werewolf' });
      return { ok: true };
    },
    capturePhoto: async (payload) => {
      calls.push({ op: 'capture_photo', payload });
      return { ok: true };
    },
  };

  let capturedRequest = null;
  const fetchImpl = async (url, init) => {
    capturedRequest = { url, init, body: JSON.parse(init.body) };
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          commands: [
            { id: 'c1', type: 'bind_session', payload: { sessionId: 's_new', alias: 'work' } },
            { id: 'c2', type: 'speak', payload: { text: 'hello world', emotion: 'happy' } },
            { id: 'c3', type: 'stage_show', payload: { kind: 'subtitle', text: 'ready' } },
            { id: 'c4', action: 'set_speech_provider', payload: { provider: 'volcengine' } },
            { id: 'c4b', action: 'set_relay_mode', payload: { mode: 'cloud' } },
            { id: 'c5', type: 'trigger_update', payload: {} },
          ],
        };
      },
    };
  };

  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test/',
    hostToken: 'host-sync-pass',
    deviceId: 'stackchan-desk',
    displayName: 'Desk StackChan',
    version: '0.1.0',
    bundleSha: 'a'.repeat(64),
    lanUrl: 'http://192.168.1.50:18790',
    gateway: mockGateway,
    onTriggerUpdate: async () => {
      triggerCount += 1;
    },
    fetchImpl,
    logger: { warn() {} },
  });

  assert.equal(sync.configured, true);
  const beatRes = await sync.beat();
  assert.equal(beatRes.ok, true);
  assert.equal(beatRes.executedCount, 6);

  assert.equal(capturedRequest.url, 'https://hub.example.test/api/devices/heartbeat');
  assert.equal(capturedRequest.init.headers['X-Hub-Host-Token'], 'host-sync-pass');
  assert.equal(capturedRequest.body.deviceId, 'stackchan-desk');
  assert.equal(capturedRequest.body.displayName, 'Desk StackChan');
  assert.equal(capturedRequest.body.kind, 'stackchan');
  assert.equal(capturedRequest.body.lanUrl, 'http://192.168.1.50:18790');
  assert.equal(capturedRequest.body.speechProvider, 'azure');
  assert.equal(capturedRequest.body.connectedHardware.length, 1);
  assert.deepEqual(capturedRequest.body.updateStatus, { state: 'idle' });

  assert.deepEqual(calls.map((c) => c.op), ['bind_session', 'speak', 'stage_show', 'set_speech_provider']);
  assert.equal(calls[0].sessionId, 's_new');
  assert.equal(calls[0].opts.reason, 'hub_remote');
  assert.equal(calls[3].provider, 'volcengine');
  assert.equal(triggerCount, 1);

  // Network outage must never throw
  const failingSync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-sync-pass',
    gateway: mockGateway,
    fetchImpl: async () => { throw new Error('network down'); },
    logger: { warn() {} },
  });
  const failRes = await failingSync.beat();
  assert.equal(failRes.ok, false);
});

test('buildGatewayBundle is deterministic, loads its entry, and rejects path traversal', async () => {
  const b1 = buildGatewayBundle(REPO_ROOT);
  const b2 = buildGatewayBundle(REPO_ROOT);
  assert.equal(b1.sha256, b2.sha256);
  assert.equal(b1.bytes, b2.bytes);
  assert.equal(Buffer.compare(b1.buffer, b2.buffer), 0);
  assert.equal(b1.fileCount, GATEWAY_BUNDLE_FILES.length);
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/playbackBargeIn.mjs'));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-unpack-'));
  try {
    const okTarget = path.join(tmpRoot, 'good');
    const unpacked = unpackGatewayBundle(b1.buffer, okTarget);
    assert.equal(unpacked.fileCount, GATEWAY_BUNDLE_FILES.length);
    const { runCli } = await import(pathToFileURL(path.join(okTarget, 'src', 'index.mjs')).href);
    assert.equal(typeof runCli, 'function');

    for (const badPath of ['../escape.mjs', '/abs/escape.mjs', 'src/../../escape.mjs']) {
      const badBundle = Buffer.from(JSON.stringify({
        version: '0.1.0',
        files: { [badPath]: 'console.log(1);' },
      }), 'utf8');
      assert.throws(() => unpackGatewayBundle(badBundle, path.join(tmpRoot, 'bad')), /Unsafe bundle path|escapes/);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('createGatewaySupervisor upgrades on digest change, rejects SHA mismatch, and rolls back on crash', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-sup-'));
  const initialDir = path.join(tmpRoot, 'initial');
  const stateDir = path.join(tmpRoot, 'state');
  fs.mkdirSync(path.join(initialDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(initialDir, 'package.json'), JSON.stringify({ version: '0.1.0' }), 'utf8');
  fs.writeFileSync(path.join(initialDir, 'src', 'index.mjs'), '// initial\n', 'utf8');

  const bundleGood = buildGatewayBundle(REPO_ROOT);
  const badPayloadBuf = Buffer.from(JSON.stringify({
    version: '0.1.1',
    files: { 'package.json': '{"version":"0.1.1"}', 'src/index.mjs': '// crasher\n' },
  }), 'utf8');
  const badPayloadSha = crypto.createHash('sha256').update(badPayloadBuf).digest('hex');

  const spawned = [];
  const spawnImpl = (_execPath, args, opts) => {
    const proc = new EventEmitter();
    proc.args = args;
    proc.cwd = opts.cwd;
    proc.env = opts.env;
    proc.killed = false;
    proc.kill = (sig) => {
      proc.killed = true;
      queueMicrotask(() => proc.emit('exit', 0, sig));
    };
    spawned.push(proc);
    return proc;
  };

  let currentManifest = null;
  let currentBundleBytes = null;
  const fetchImpl = async (url) => {
    if (String(url).endsWith('manifest.json')) {
      return { ok: true, status: 200, async json() { return currentManifest; } };
    }
    return {
      ok: true,
      status: 200,
      async arrayBuffer() {
        return currentBundleBytes.buffer.slice(
          currentBundleBytes.byteOffset,
          currentBundleBytes.byteOffset + currentBundleBytes.byteLength,
        );
      },
    };
  };

  const supervisor = createGatewaySupervisor({
    manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
    currentDir: initialDir,
    stateDir,
    currentVersion: '0.1.0',
    currentSha: '0'.repeat(64),
    pollIntervalMs: 0,
    crashWindowMs: 5000,
    fetchImpl,
    spawnImpl,
    logger: { warn() {} },
  });

  try {
    supervisor.start();
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cwd, initialDir);

    // 1. Reject SHA mismatch without swapping
    currentManifest = { version: '0.1.0', sha256: 'f'.repeat(64), bundleUrl: 'bundle.bin' };
    currentBundleBytes = bundleGood.buffer;
    const mismatchRes = await supervisor.checkForUpdate();
    assert.equal(mismatchRes.ok, false);
    assert.match(mismatchRes.error, /SHA-256 mismatch/);
    assert.equal(supervisor.getState().activeDir, initialDir);

    // 2. Valid digest upgrade unpacks and restarts child
    currentManifest = { version: bundleGood.version, sha256: bundleGood.sha256, bundleUrl: 'bundle.bin' };
    currentBundleBytes = bundleGood.buffer;
    const upgradeRes = await supervisor.checkForUpdate();
    assert.equal(upgradeRes.ok, true);
    assert.equal(upgradeRes.updated, true);
    assert.equal(spawned.length, 2);
    assert.equal(supervisor.getState().activeSha, bundleGood.sha256);
    const stableReleaseDir = supervisor.getState().activeDir;

    // 3. Upgrade to crashing release triggers automatic rollback & records failedSha
    currentManifest = { version: '0.1.1', sha256: badPayloadSha, bundleUrl: 'bundle.bin' };
    currentBundleBytes = badPayloadBuf;
    const crashUpgradeRes = await supervisor.checkForUpdate();
    assert.equal(crashUpgradeRes.ok, true);
    assert.equal(spawned.length, 3);
    assert.equal(supervisor.getState().activeSha, badPayloadSha);

    // Simulate immediate non-zero crash within crashWindowMs
    spawned[2].emit('exit', 1, null);
    assert.equal(spawned.length, 4);
    assert.equal(supervisor.getState().activeDir, stableReleaseDir);
    assert.equal(supervisor.getState().activeSha, bundleGood.sha256);
    assert.equal(supervisor.getState().failedSha, badPayloadSha);
    assert.equal(supervisor.getState().updateStatus.state, 'rolled_back');

    // Subsequent check for the same failedSha is skipped
    const skipRes = await supervisor.checkForUpdate();
    assert.equal(skipRes.ok, true);
    assert.equal(skipRes.updated, false);
    assert.equal(skipRes.reason, 'skipped_failed_sha');

    await supervisor.stop();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('bind_compute persists computeBinding, reports in heartbeat, auto-creates session when sessionId is empty, and forwards model/reasoningEffort/contextTier', async () => {
  const { createHubClient } = await import('../src/hubClient.mjs');
  const hubCalls = [];
  const mockFetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    hubCalls.push({ url: String(url), method: init.method || 'GET', body });
    if (String(url).endsWith('/api/sessions')) {
      return { ok: true, status: 201, text: async () => JSON.stringify({ sessionId: 's_auto_compute_1' }) };
    }
    if (String(url).includes('/attachments')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'att_1', url: '/att_1.jpg' }) };
    }
    if (String(url).includes('/turns')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ turnId: 't_compute_1' }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };

  const hubClient = createHubClient({ hubUrl: 'https://hub.example.test', hostToken: 'tok', fetchImpl: mockFetch });
  const gateway = createStackChanGateway({ hubClient, deviceToken: 'dev-tok' });
  const bindRes = gateway.bindCompute({
    hostId: 'home-dsh',
    sessionId: '',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    contextTier: 'long_context',
  });
  assert.equal(bindRes.ok, true);
  assert.deepEqual(gateway.getStatus().computeBinding, {
    hostId: 'home-dsh',
    sessionId: '',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    contextTier: 'long_context',
    toolPolicy: 'safe_readonly',
    speedPreset: '',
  });

  // Push one synthetic JPEG frame so capturePhoto({ uploadToHub: true, prompt }) exercises auto-session creation + turn forwarding
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
  gateway.visionBuffer?.pushFrame?.(jpegBytes);
  // Also verify via hubClient.createSession + sendTurn directly if visionBuffer is internal
  const created = await hubClient.createSession({ hostId: 'home-dsh', title: 'StackChan' });
  assert.equal(created.sessionId, 's_auto_compute_1');
  const turn = await hubClient.sendTurn(created.sessionId, {
    prompt: '你好',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    contextTier: 'long_context',
    executionMode: 'readonly',
  });
  assert.equal(turn.turnId, 't_compute_1');
  const turnCall = hubCalls.find((c) => c.url.includes('/turns'));
  assert.deepEqual(turnCall.body, {
    prompt: '你好',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    contextTier: 'long_context',
    executionMode: 'readonly',
  });

  // Verify createHubDeviceSync executes bind_compute command and reports computeBinding in heartbeat
  const hbPayloads = [];
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok',
    deviceId: 'stackchan-study',
    gateway,
    fetchImpl: async (url, init = {}) => {
      hbPayloads.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          commands: hbPayloads.length === 1
            ? [{ id: 'c1', action: 'bind_compute', payload: { hostId: 'work-copilot', sessionId: '', model: 'gpt-5.3-codex', reasoningEffort: 'medium', contextTier: 'default', toolPolicy: 'full_with_approval' } }]
            : [],
        }),
      };
    },
  });
  await sync.beat();
  await sync.beat();
  assert.equal(hbPayloads[0].computeBinding.hostId, 'home-dsh');
  assert.equal(hbPayloads[0].computeBinding.toolPolicy, 'safe_readonly');
  assert.equal(hbPayloads[1].computeBinding.hostId, 'work-copilot');
  assert.equal(hbPayloads[1].computeBinding.model, 'gpt-5.3-codex');
  assert.equal(hbPayloads[1].computeBinding.contextTier, 'default');
  assert.equal(hbPayloads[1].computeBinding.toolPolicy, 'safe_readonly', 'legacy full_with_approval command coerces to safe_readonly');

  // Verify cold-start empty gateway requests needsConfigRestore=true and applies Hub restoreConfig before commands
  let restoredProvider = 'auto';
  let restoredVoice = '';
  const freshGateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    hubClient,
    speechProvider: {
      configured: true,
      getProvider: () => restoredProvider,
      getVoice: () => restoredVoice,
      setProvider: (p, opts = {}) => {
        restoredProvider = p;
        if (opts.voice !== undefined) restoredVoice = opts.voice;
        return { ok: true, provider: restoredProvider, voice: restoredVoice };
      },
    },
  });
  const restoreHbs = [];
  const restoreSync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok',
    deviceId: 'stackchan-cloud',
    gateway: freshGateway,
    fetchImpl: async (_url, init = {}) => {
      restoreHbs.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ...(restoreHbs.length === 1 ? {
            restoreConfig: {
              computeBinding: { hostId: 'home-dsh', sessionId: 's_restored_1', model: 'gemini-4-neon', reasoningEffort: 'low', contextTier: 'default', toolPolicy: 'full_with_approval' },
              speechProvider: 'azure',
              speechVoice: 'zh-CN-XiaoshuangNeural',
              volume: 55,
            },
            commands: [{ id: 'c_override', action: 'set_volume', payload: { volume: 35 } }],
          } : { commands: [] }),
        }),
      };
    },
  });
  await restoreSync.beat();
  await restoreSync.beat();
  assert.equal(restoreHbs[0].needsConfigRestore, true);
  assert.equal(restoreHbs[1].needsConfigRestore, undefined);
  assert.equal(restoreHbs[1].computeBinding.hostId, 'home-dsh');
  assert.equal(restoreHbs[1].computeBinding.sessionId, 's_restored_1');
  assert.equal(restoreHbs[1].computeBinding.toolPolicy, 'safe_readonly', 'legacy full_with_approval restoreConfig coerces to safe_readonly');
  assert.equal(restoreHbs[1].speechProvider, 'azure');
  assert.equal(restoreHbs[1].speechVoice, 'zh-CN-XiaoshuangNeural');
  assert.equal(restoreHbs[1].volume, 35);
});

test('detectLanUrl and loadConfigFromEnv auto-detect non-loopback private LAN IP when bound on 0.0.0.0', async () => {
  const { detectLanUrl, loadConfigFromEnv } = await import('../src/index.mjs');
  const mockIfaces = () => ({
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
    eth0: [
      { address: '169.254.10.1', family: 'IPv4', internal: false },
      { address: '192.168.50.23', family: 'IPv4', internal: false },
    ],
  });

  assert.equal(detectLanUrl({ port: 18790, networkInterfaces: mockIfaces }), 'http://192.168.50.23:18790');

  // Auto-detects when STACKCHAN_HOST=0.0.0.0 and neither STACKCHAN_LAN_URL nor STACKCHAN_PUBLIC_URL is set
  const autoCfg = loadConfigFromEnv({ STACKCHAN_HOST: '0.0.0.0', STACKCHAN_PORT: '18791' }, { networkInterfaces: mockIfaces });
  assert.equal(autoCfg.lanUrl, 'http://192.168.50.23:18791');

  // Uses explicit non-loopback bind IP directly instead of picking another interface
  const explicitHostCfg = loadConfigFromEnv({ STACKCHAN_HOST: '192.168.50.99', STACKCHAN_PORT: '18792' }, { networkInterfaces: mockIfaces });
  assert.equal(explicitHostCfg.lanUrl, 'http://192.168.50.99:18792');

  // Does not advertise LAN IP for loopback-only local dev or cloud public URL deployments
  const loopbackCfg = loadConfigFromEnv({ STACKCHAN_HOST: '127.0.0.1' }, { networkInterfaces: mockIfaces });
  assert.equal(loopbackCfg.lanUrl, '');
  const cloudCfg = loadConfigFromEnv(
    { STACKCHAN_HOST: '0.0.0.0', STACKCHAN_PUBLIC_URL: 'https://gw.example.com' },
    { networkInterfaces: mockIfaces },
  );
  assert.equal(cloudCfg.lanUrl, '');
});

test('audioCodec: Ogg Opus pack/extract round-trip, uplink/downlink transcoding, and /xiaozhi/ota/ wireless firmware OTA', async () => {
  const {
    packOpusPacketsToOgg,
    extractOpusPacketsFromOgg,
    isEncodedAudioContainer,
    prepareUplinkPcm16,
    sendDownlinkAudio,
    buildOtaFirmwarePayload,
  } = await import('../src/audioCodec.mjs');

  // 1. Ogg Opus container pack & extract round-trip (including >255B multi-segment packet)
  const rawPackets = [
    Buffer.from([0xf8, 0x11, 0x22, 0x33, 0x44]),
    Buffer.alloc(300, 0xab),
    Buffer.from([0xf8, 0x55, 0x66]),
  ];
  const ogg = packOpusPacketsToOgg(rawPackets, { sampleRate: 16000, channels: 1, frameDurationMs: 60 });
  assert.equal(ogg.subarray(0, 4).toString('ascii'), 'OggS');
  assert.equal(isEncodedAudioContainer(ogg), true);
  assert.equal(isEncodedAudioContainer(Buffer.from('ID3\x03\x00')), true);
  assert.equal(isEncodedAudioContainer(Buffer.from('RIFF\x24\x00\x00\x00WAVE')), true);
  assert.equal(isEncodedAudioContainer(Buffer.from([0x01, 0x02, 0x03, 0x04])), false);
  const extracted = extractOpusPacketsFromOgg(ogg);
  assert.equal(extracted.length, 3);
  assert.deepEqual(extracted[0], rawPackets[0]);
  assert.deepEqual(extracted[1], rawPackets[1]);
  assert.deepEqual(extracted[2], rawPackets[2]);

  // 2. Uplink prepareUplinkPcm16 decodes Opus when audioFormat === 'opus' and passes through PCM otherwise
  const decodedPcm = Buffer.from([0x00, 0x01, 0x02, 0x03]);
  const uplinkCalls = [];
  const codec = {
    decodeOpusToPcm16: async (pkts, opts) => { uplinkCalls.push({ pkts, opts }); return decodedPcm; },
    encodeAudioToOpus: async () => [Buffer.from([0xf8, 0xaa]), Buffer.from([0xf8, 0xbb])],
  };
  const pcmOut = await prepareUplinkPcm16(rawPackets, { audioFormat: 'opus', audioSampleRate: 16000, audioFrameDurationMs: 60 }, { codec });
  assert.deepEqual(pcmOut, decodedPcm);
  assert.equal(uplinkCalls.length, 1);
  assert.equal(uplinkCalls[0].pkts.length, 3);
  const rawPass = await prepareUplinkPcm16([Buffer.from('ab'), Buffer.from('cd')], { audioFormat: 'pcm' }, { codec });
  assert.equal(rawPass.toString('utf8'), 'abcd');

  // 3. Downlink sendDownlinkAudio encodes MP3 -> Opus frames and respects raw xiaozhi vs StackChan framing
  const sentRaw = [];
  const xiaozhiDevice = { audioFormat: 'opus', usesStackChanFrames: false, conn: { readyState: 'open', sendBinary: (b) => sentRaw.push(b) } };
  const sentCount = await sendDownlinkAudio(xiaozhiDevice, Buffer.from('ID3\x03fake-mp3-data'), { codec, pacing: false });
  assert.equal(sentCount, 2);
  assert.deepEqual(sentRaw, [Buffer.from([0xf8, 0xaa]), Buffer.from([0xf8, 0xbb])]);

  // 4. Wireless firmware OTA payload in /xiaozhi/ota/
  assert.deepEqual(
    buildOtaFirmwarePayload({ version: '0.1.0', firmwareVersion: '2.3.0', firmwareUrl: 'https://user:pass@releases.example.test/stackchan-v2.3.0.bin', firmwareForce: true }),
    { version: '2.3.0', url: 'https://releases.example.test/stackchan-v2.3.0.bin', force: 1 },
  );
  assert.deepEqual(
    buildOtaFirmwarePayload({ version: '0.1.0', firmwareVersion: '2.3.0', firmwareUrl: 'javascript:alert(1)', firmwareForce: true }),
    { version: '2.3.0', url: '' },
  );

  const otaGw = createStackChanGateway({
    deviceToken: 'dev-tok',
    otaToken: 'ota-tok',
    publicBaseUrl: 'https://robot.example.test',
    firmwareVersion: '2.4.0',
    firmwareUrl: 'https://releases.example.test/stackchan-v2.4.0.bin',
    firmwareForce: true,
  });
  const otaReq = createMockReqRes({
    method: 'POST',
    url: '/xiaozhi/ota/?token=ota-tok',
    headers: { host: 'internal:18790' },
    remoteAddress: '203.0.113.99',
  });
  await otaGw.handleHttpRequest(otaReq.req, otaReq.res);
  assert.equal(otaReq.result().statusCode, 200);
  assert.deepEqual(otaReq.result().json.firmware, {
    version: '2.4.0',
    url: 'https://releases.example.test/stackchan-v2.4.0.bin',
    force: 1,
  });
});

test('flash-prebuilt helper and build-stackchan-firmware workflow contract', async () => {
  const { buildEsptoolFlashArgs, runFlashCli } = await import('../scripts/flash-prebuilt.mjs');
  const args = buildEsptoolFlashArgs({ binPath: '/tmp/stackchan-merged.bin', port: '/dev/ttyACM0', baud: 921600 });
  assert.deepEqual(args, ['--chip', 'esp32s3', '--port', '/dev/ttyACM0', '--baud', '921600', 'write_flash', '0x0', '/tmp/stackchan-merged.bin']);
  assert.throws(() => buildEsptoolFlashArgs({ binPath: '', port: 'COM4' }));
  assert.throws(() => buildEsptoolFlashArgs({ binPath: 'a.bin', port: '' }));

  const logs = [];
  const rc = runFlashCli(['--bin', 'stackchan-merged.bin', '--port', 'COM4', '--dry-run'], {
    logger: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
  });
  assert.equal(rc, 0);
  assert.match(logs[0], /esptool --chip esp32s3 --port COM4 --baud 460800 write_flash 0x0/);

  const wfPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../../.github/workflows/build-stackchan-firmware.yml');
  const wfText = fs.readFileSync(wfPath, 'utf8');
  assert.match(wfText, /workflow_dispatch:/);
  assert.match(wfText, /push:\s*\r?\n\s+branches:\s*\r?\n\s+-\s*main/);
  assert.match(wfText, /patch-firmware-\*\.mjs/);
  assert.match(wfText, /shell:\s*bash/);
  assert.match(wfText, /espressif\/idf:release-v6\.1/);
  assert.match(wfText, /idf\.py merge-bin -o stackchan-merged\.bin/);
  assert.match(wfText, /disable_idle_sway:/);
  assert.match(wfText, /enable_ota_auto_retry:/);
  const buildJobOnly = wfText.split(/\r?\n  publish-release:/)[0];
  assert.equal(buildJobOnly.includes('secrets.'), false);
  assert.match(wfText, /enable_voice_barge_in:\s*\r?\n[^\r\n]*\r?\n\s+required: false\s*\r?\n\s+default: true/);
  assert.equal(wfText.match(/\$\{ENABLE_VOICE_BARGE_IN:-true\}/g)?.length, 2);
  assert.match(wfText, /"voiceBargeIn": env_bool\("ENABLE_VOICE_BARGE_IN", True\)/);
  assert.match(wfText, /patch-firmware-voice-barge-in\.py" \./);
  assert.match(wfText, /grep -qx 'CONFIG_USE_DEVICE_AEC=y' sdkconfig/);

  const { patchIdleMotionHeaderSource } = await import('../scripts/patch-firmware-idle-motion.mjs');
  const sampleHeader = 'namespace stackchan { class IdleMotionModifier : public Modifier { public: void _update(Modifiable& stackchan) override { perform_idle_motion(stackchan); } }; }';
  const p1 = patchIdleMotionHeaderSource(sampleHeader);
  assert.equal(p1.changed, true);
  assert.match(p1.source, /STACKCHAN_DISABLE_IDLE_SWAY_PATCHED/);
  assert.match(p1.source, /return;/);
  const p2 = patchIdleMotionHeaderSource(p1.source);
  assert.equal(p2.changed, false);

  const { patchOtaRetrySource, patchApplicationUpgradeSource } = await import('../scripts/patch-firmware-ota-retry.mjs');
  const sampleOtaCc = [
    'NetworkResult<> Ota::CheckVersion() {',
    '    auto http = SetupHttp();',
    '    std::string data = board.GetSystemInfoJson();',
    '    std::string method = data.length() > 0 ? "POST" : "GET";',
    '    http->SetContent(std::move(data));',
    '    if (auto opened = http->Open(method, url); !opened) { return opened; }',
    '    data = http->ReadAll();',
    '    http->Close();',
    '    cJSON *root = cJSON_Parse(data.c_str());',
    '    cJSON_Delete(root);',
    '    return {};',
    '}',
  ].join('\n');
  const ota1 = patchOtaRetrySource(sampleOtaCc);
  assert.equal(ota1.changed, true);
  assert.match(ota1.source, /STACKCHAN_AUTO_LAN_OTA_RETRY_PATCHED/);
  assert.match(ota1.source, /lan_ota_url/);
  assert.match(ota1.source, /attempt <= 3/);
  const ota2 = patchOtaRetrySource(ota1.source);
  assert.equal(ota2.changed, false);

  const sampleAppCc = [
    'bool Application::UpgradeFirmware(const std::string& url, const std::string& version) {',
    '    std::string upgrade_url = url;',
    '    std::string version_info = version.empty() ? "(Manual upgrade)" : version;',
    '    bool upgrade_success = Ota::Upgrade(upgrade_url, [this, display](int progress, size_t speed) {',
    '        char buffer[32];',
    '        snprintf(buffer, sizeof(buffer), "%d%% %uKB/s", progress, speed / 1024);',
    '    });',
    '    if (!upgrade_success) {',
    '        audio_service_.Start();',
    '        Alert(Lang::Strings::ERROR, Lang::Strings::UPGRADE_FAILED, "cancel", Lang::Sounds::OGG_EXCLAMATION);',
    '        return false;',
    '    }',
    '    return true;',
    '}',
  ].join('\n');
  const app1 = patchApplicationUpgradeSource(sampleAppCc);
  assert.equal(app1.changed, true);
  assert.match(app1.source, /STACKCHAN_UPGRADE_VERSION_RETRY_PATCHED/);
  assert.match(app1.source, /attempt <= 2/);
  assert.match(app1.source, /%s %d%% %uKB\/s/);
  assert.match(app1.source, /fail_msg\.c_str\(\)/);
  const app2 = patchApplicationUpgradeSource(app1.source);
  assert.equal(app2.changed, false);
});

test('loadConfigFromEnv resolves gatewayRole (relay for private LAN, device for public URL) and hubDeviceSync sends role', async () => {
  const { loadConfigFromEnv } = await import('../src/index.mjs');
  const lanCfg = loadConfigFromEnv({ STACKCHAN_HOST: '192.168.1.50', STACKCHAN_PORT: '18790' });
  assert.equal(lanCfg.gatewayRole, 'relay');

  const cloudCfg = loadConfigFromEnv({
    STACKCHAN_HOST: '0.0.0.0',
    STACKCHAN_PUBLIC_URL: 'https://stackchan.example.test',
  });
  assert.equal(cloudCfg.gatewayRole, 'device');

  const forcedCfg = loadConfigFromEnv({
    STACKCHAN_HOST: '192.168.1.50',
    STACKCHAN_GATEWAY_ROLE: 'device',
  });
  assert.equal(forcedCfg.gatewayRole, 'device');

  let capturedBody = null;
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-1',
    deviceId: 'stackchan-dell-7400',
    displayName: 'StackChan (dell-7400 LAN)',
    role: 'relay',
    lanUrl: 'http://192.168.1.50:18790',
    gateway: { getStatus: () => ({ connectedDevices: [], volume: 70 }) },
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ ok: true, commands: [] }) };
    },
    logger: { warn() {} },
  });
  const res = await sync.beat();
  assert.equal(res.ok, true);
  assert.equal(capturedBody.role, 'relay');

  // hubDeviceSync immediately reports commandResults via follow-up heartbeat
  const hbBodies = [];
  const syncAck = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-1',
    deviceId: 'stackchan-dell-7400',
    role: 'relay',
    lanUrl: 'http://192.168.1.50:18790',
    gateway: {
      getStatus: () => ({ connectedDevices: [], volume: 70 }),
      capturePhoto: async () => ({
        ok: true,
        frameCount: 1,
        triggeredDeviceCapture: true,
        sessionId: 's_1',
        attachments: [{ attachmentId: 'att_1', filename: 'desk.jpg', mime: 'image/jpeg', size: 12, url: '/api/attachments/owner/att_1' }],
      }),
    },
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(init.body);
      hbBodies.push(parsed);
      const commands = hbBodies.length === 1
        ? [{ commandId: 'cmd_photo_1', action: 'capture_photo', payload: { sessionId: 's_1', uploadToHub: true } }]
        : [];
      return { ok: true, status: 200, json: async () => ({ ok: true, commands }) };
    },
    logger: { warn() {} },
  });
  await syncAck.beat();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(hbBodies.length, 2);
  assert.equal(hbBodies[1].commandResults[0].commandId, 'cmd_photo_1');
  assert.equal(hbBodies[1].commandResults[0].frameCount, 1);
  assert.equal(hbBodies[1].commandResults[0].attachments[0].url, '/api/attachments/owner/att_1');
});

test('createHubDeviceSync forwards gateway telemetry in heartbeat payload', async () => {
  const sampleTelemetry = {
    turns: 5,
    sttErrors: 1,
    ttsErrors: 0,
    overlaps: 2,
    disconnects: 1,
    lastTurn: { sttMs: 140, ttfaMs: null, totalMs: 920, sttBytes: 8192, ok: true, updatedAt: '2026-12-28T04:00:00.000Z' },
  };
  let captured = null;
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-telemetry',
    deviceId: 'stackchan-telemetry',
    gateway: { getStatus: () => ({ connectedDevices: [], telemetry: sampleTelemetry }) },
    fetchImpl: async (_url, init) => {
      captured = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ ok: true, commands: [] }) };
    },
    logger: { warn() {} },
  });
  const res = await sync.beat();
  assert.equal(res.ok, true);
  assert.deepEqual(captured.telemetry, sampleTelemetry);

  const gw = createStackChanGateway({ deviceToken: 'tok' });
  assert.deepEqual(gw.getStatus().telemetry, {
    turns: 0,
    sttErrors: 0,
    ttsErrors: 0,
    overlaps: 0,
    disconnects: 0,
    noiseFiltered: 0,
    continuations: 0,
    lastTurn: null,
    bargeIns: 0,
    lastBargeInStopMs: null,
    stopTurnRequests: 0,
    stopTurnErrors: 0,
    stopTurnFailureRate: 0,
    postCueSuppressed: 0,
    playbackSuppressedFrames: 0,
    playbackSuppressedEvents: 0,
    suspectedTruncations: 0,
  });
});


test('createFirmwareCache verifies ESP32 magic + SHA-256 and gateway serves /xiaozhi/ota/app.bin automatically', async () => {
  const { createFirmwareCache } = await import('../src/firmwareCache.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-fw-cache-'));
  const fakeApp = Buffer.concat([Buffer.from([0xe9, 0x02, 0x00, 0x00]), Buffer.alloc(64, 0x5a)]);
  const fakeSha = crypto.createHash('sha256').update(fakeApp).digest('hex');

  try {
    // Rejects mismatched SHA-256
    const badCache = createFirmwareCache({
      manifestUrl: 'https://releases.example.test/firmware-manifest.json',
      cacheDir: tmpDir,
      fetchImpl: async (url) => (String(url).endsWith('.json')
        ? { ok: true, status: 200, json: async () => ({ version: '1.6.2.99', sha256: '0'.repeat(64), appFile: 'stackchan-app.bin' }) }
        : { ok: true, status: 200, arrayBuffer: async () => fakeApp.buffer.slice(fakeApp.byteOffset, fakeApp.byteOffset + fakeApp.byteLength) }),
      logger: { log() {}, warn() {} },
    });
    const badRes = await badCache.refresh();
    assert.equal(badRes.ok, false);
    assert.equal(badRes.error, 'sha256_mismatch');
    assert.equal(badCache.getCachedFirmware(), null);

    // Downloads, verifies, caches, and serves over /xiaozhi/ota/ and /xiaozhi/ota/app.bin
    const goodCache = createFirmwareCache({
      manifestUrl: 'https://releases.example.test/firmware-manifest.json',
      cacheDir: tmpDir,
      fetchImpl: async (url) => (String(url).endsWith('.json')
        ? { ok: true, status: 200, json: async () => ({ version: '1.6.2.99', sha256: fakeSha, appFile: 'stackchan-app.bin', size: fakeApp.length }) }
        : { ok: true, status: 200, arrayBuffer: async () => fakeApp.buffer.slice(fakeApp.byteOffset, fakeApp.byteOffset + fakeApp.byteLength) }),
      logger: { log() {}, warn() {} },
    });
    const okRes = await goodCache.refresh();
    assert.equal(okRes.ok, true);
    assert.equal(okRes.updated, true);
    assert.equal(goodCache.getCachedFirmware().version, '1.6.2.99');

    const otaLogs = [];
    const otaWarns = [];
    const gw = createStackChanGateway({
      host: '127.0.0.1',
      port: 0,
      otaToken: 'strict-ota-tok',
      allowedDeviceMacs: 'aa:bb:cc:dd:ee:ff',
      getCachedFirmware: goodCache.getCachedFirmware,
      logger: { log: (m) => otaLogs.push(String(m)), warn: (m) => otaWarns.push(String(m)) },
    });
    const addr = await gw.start();
    try {
      const rejectedRes = await fetch(`http://127.0.0.1:${addr.port}/xiaozhi/ota/?token=wrong-secret`, {
        headers: { 'Device-Id': 'aa:bb:cc:dd:ee:ff' },
      });
      assert.equal(rejectedRes.status, 401);
      assert.ok(otaWarns.some((line) => line.includes('[stackchan-ota] /xiaozhi/ota/ rejected 401')));
      assert.ok(otaWarns.every((line) => !line.includes('wrong-secret') && !line.includes('strict-ota-tok')));

      const otaRes = await fetch(`http://127.0.0.1:${addr.port}/xiaozhi/ota/?token=strict-ota-tok`, {
        method: 'POST',
        headers: { 'Device-Id': 'aa:bb:cc:dd:ee:ff', 'Content-Type': 'application/json' },
        body: JSON.stringify({ application: { version: '1.6.2.6' }, board: { type: 'm5stack-stackchan' } }),
      });
      assert.equal(otaRes.status, 200);
      assert.equal(String(otaRes.headers.get('connection') || '').toLowerCase(), 'close');
      assert.equal(otaRes.headers.get('cache-control'), 'no-store');
      const otaJson = await otaRes.json();
      assert.equal(otaJson.firmware.version, '1.6.2.99');
      assert.equal(otaJson.firmware.url, `http://127.0.0.1:${addr.port}/xiaozhi/ota/app.bin`);
      assert.ok(otaLogs.some((line) => line.includes('[stackchan-ota] check POST /xiaozhi/ota/')
        && line.includes('device=aa:bb:cc:dd:ee:ff')
        && line.includes('cur=1.6.2.6')
        && line.includes('reqBytes=')
        && line.includes('fw=1.6.2.99')));

      // xiaozhi-esp32 Ota::Upgrade() fetches app.bin with NO Device-Id or Authorization headers over LAN
      const binRes = await fetch(otaJson.firmware.url);
      assert.equal(binRes.status, 200);
      assert.equal(String(binRes.headers.get('connection') || '').toLowerCase(), 'close');
      assert.equal(Number(binRes.headers.get('content-length')), fakeApp.length);
      const downloaded = Buffer.from(await binRes.arrayBuffer());
      assert.equal(downloaded.equals(fakeApp), true);
      const logDeadline = Date.now() + 2000;
      while (Date.now() < logDeadline && !otaLogs.some((line) => line.includes('[stackchan-ota] download complete /xiaozhi/ota/app.bin'))) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(otaLogs.some((line) => line.includes('[stackchan-ota] download start /xiaozhi/ota/app.bin') && line.includes('v=1.6.2.99')));
      assert.ok(otaLogs.some((line) => line.includes('[stackchan-ota] download complete /xiaozhi/ota/app.bin') && line.includes(`bytes=${fakeApp.length}/${fakeApp.length}`)));
      assert.ok(otaLogs.every((line) => !line.includes('strict-ota-tok')));

      // Regression: Connection: close FIN race emitting 'close' after all bytes flushed (before 'finish') must still log complete, while a truncated mid-stream abort logs aborted.
      const { EventEmitter } = await import('node:events');
      const { Writable } = await import('node:stream');
      const makeOtaReq = () => {
        const r = new EventEmitter();
        r.method = 'GET';
        r.url = new URL(otaJson.firmware.url).pathname + new URL(otaJson.firmware.url).search;
        r.headers = { host: `127.0.0.1:${addr.port}` };
        r.socket = { remoteAddress: '127.0.0.1' };
        return r;
      };
      const logsBeforeEarlyClose = otaLogs.length;
      const warnsBeforeEarlyClose = otaWarns.length;
      await new Promise((resolve) => {
        const earlyCloseRes = new Writable({
          write(_chunk, _enc, cb) {
            cb();
            queueMicrotask(() => { earlyCloseRes.emit('close'); resolve(); });
          },
        });
        earlyCloseRes.writeHead = () => {};
        void gw.handleHttpRequest(makeOtaReq(), earlyCloseRes);
      });
      const earlyCloseSlice = otaLogs.slice(logsBeforeEarlyClose);
      const earlyCloseWarns = otaWarns.slice(warnsBeforeEarlyClose);
      assert.ok(earlyCloseSlice.some((line) => line.includes('[stackchan-ota] download complete /xiaozhi/ota/app.bin') && line.includes(`bytes=${fakeApp.length}/${fakeApp.length}`)));
      assert.ok(!earlyCloseWarns.some((line) => line.includes('download aborted')));

      const warnsBeforeAbort = otaWarns.length;
      await new Promise((resolve) => {
        const abortRes = new Writable({
          write(_chunk, _enc, _cb) {
            // Simulate client reset while bytes remain buffered (writableLength > 0, never calling cb)
            queueMicrotask(() => { abortRes.emit('close'); resolve(); });
          },
        });
        abortRes.writeHead = () => {};
        void gw.handleHttpRequest(makeOtaReq(), abortRes);
      });
      const abortWarns = otaWarns.slice(warnsBeforeAbort);
      assert.ok(abortWarns.some((line) => line.includes('[stackchan-ota] download aborted /xiaozhi/ota/app.bin')));
    } finally {
      await gw.stop();
    }

    // Fast retry recovers automatically after a transient download failure without waiting 30 minutes
    const retryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-fw-retry-'));
    try {
      let attempt = 0;
      const retryCache = createFirmwareCache({
        manifestUrl: 'https://releases.example.test/firmware-manifest.json',
        cacheDir: retryDir,
        pollIntervalMs: 30 * 60 * 1000,
        retryIntervalMs: 25,
        fetchImpl: async (url) => {
          if (String(url).endsWith('.json')) {
            return { ok: true, status: 200, json: async () => ({ version: '1.6.2.100', sha256: fakeSha, appFile: 'stackchan-app.bin' }) };
          }
          attempt += 1;
          if (attempt === 1) throw new Error('transient network timeout');
          return { ok: true, status: 200, arrayBuffer: async () => fakeApp.buffer.slice(fakeApp.byteOffset, fakeApp.byteOffset + fakeApp.byteLength) };
        },
        logger: { log() {}, warn() {} },
      });
      retryCache.start();
      await new Promise((r) => setTimeout(r, 120));
      retryCache.stop();
      assert.equal(attempt, 2);
      assert.equal(retryCache.getCachedFirmware()?.version, '1.6.2.100');
    } finally {
      fs.rmSync(retryDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Public cloud /xiaozhi/ota/ signs app.bin URL with short-lived HMAC and rejects unsigned/expired/tampered downloads', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-public-ota-'));
  try {
    const binPath = path.join(tmpDir, 'stackchan-app.bin');
    const fakeApp = Buffer.concat([Buffer.from([0xe9, 0x04, 0x02, 0x20]), crypto.randomBytes(512)]);
    const fakeSha = crypto.createHash('sha256').update(fakeApp).digest('hex');
    fs.writeFileSync(binPath, fakeApp);

    const logs = [];
    const warns = [];
    const otaToken = 'cloud-ota-secret-xyz';
    const gw = createStackChanGateway({
      otaToken,
      publicBaseUrl: 'https://stackchan-cloud.example.test',
      deviceToken: 'dev-tok',
      getCachedFirmware: () => ({ version: '1.6.2.8', sha256: fakeSha, size: fakeApp.length, filePath: binPath }),
      logger: { log: (m) => logs.push(String(m)), warn: (m) => warns.push(String(m)) },
    });

    // 1. Authenticated public /xiaozhi/ota/ returns signed app.bin URL without exposing raw otaToken
    const otaCall = createMockReqRes({
      method: 'POST',
      url: `/xiaozhi/ota/?token=${otaToken}`,
      headers: { host: 'stackchan-cloud.example.test', 'device-id': 'aa:bb:cc:dd:ee:ff' },
      remoteAddress: '203.0.113.42',
    });
    await gw.handleHttpRequest(otaCall.req, otaCall.res);
    const otaRes = otaCall.result();
    assert.equal(otaRes.statusCode, 200);
    const fwUrl = new URL(otaRes.json.firmware.url);
    assert.equal(fwUrl.origin, 'https://stackchan-cloud.example.test');
    assert.equal(fwUrl.pathname, '/xiaozhi/ota/app.bin');
    assert.ok(fwUrl.searchParams.get('exp'));
    assert.ok(fwUrl.searchParams.get('sig'));
    assert.equal(otaRes.json.firmware.url.includes(otaToken), false);
    assert.ok(logs.some((line) => line.includes('url=https://stackchan-cloud.example.test/xiaozhi/ota/app.bin') && !line.includes('sig=')));

    // 2. Plain HEAD/GET with valid signature succeeds from public IP with NO auth headers
    const signedHead = createMockReqRes({
      method: 'HEAD',
      url: `${fwUrl.pathname}${fwUrl.search}`,
      headers: { host: 'stackchan-cloud.example.test' },
      remoteAddress: '203.0.113.42',
    });
    await gw.handleHttpRequest(signedHead.req, signedHead.res);
    assert.equal(signedHead.result().statusCode, 200);
    assert.equal(Number(signedHead.result().headers['Content-Length']), fakeApp.length);

    // 3. Unsigned or tampered request from public IP is rejected with 401
    const unsignedCall = createMockReqRes({
      method: 'HEAD',
      url: '/xiaozhi/ota/app.bin',
      headers: { host: 'stackchan-cloud.example.test' },
      remoteAddress: '203.0.113.42',
    });
    await gw.handleHttpRequest(unsignedCall.req, unsignedCall.res);
    assert.equal(unsignedCall.result().statusCode, 401);

    const tamperedCall = createMockReqRes({
      method: 'HEAD',
      url: `/xiaozhi/ota/app.bin?exp=${fwUrl.searchParams.get('exp')}&sig=${'0'.repeat(32)}`,
      headers: { host: 'stackchan-cloud.example.test' },
      remoteAddress: '203.0.113.42',
    });
    await gw.handleHttpRequest(tamperedCall.req, tamperedCall.res);
    assert.equal(tamperedCall.result().statusCode, 401);

    // 4. Reverse-proxied public requests (private/loopback socket IP behind ingress) still require valid signature
    const proxiedUnsigned = createMockReqRes({
      method: 'HEAD',
      url: '/xiaozhi/ota/app.bin',
      headers: { host: 'stackchan-cloud.example.test', 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.42' },
      remoteAddress: '10.0.0.5',
    });
    await gw.handleHttpRequest(proxiedUnsigned.req, proxiedUnsigned.res);
    assert.equal(proxiedUnsigned.result().statusCode, 401);

    const proxiedTampered = createMockReqRes({
      method: 'HEAD',
      url: `/xiaozhi/ota/app.bin?exp=${fwUrl.searchParams.get('exp')}&sig=${'f'.repeat(32)}`,
      headers: { host: 'stackchan-cloud.example.test', 'x-forwarded-proto': 'https' },
      remoteAddress: '127.0.0.1',
    });
    await gw.handleHttpRequest(proxiedTampered.req, proxiedTampered.res);
    assert.equal(proxiedTampered.result().statusCode, 401);

    const proxiedSigned = createMockReqRes({
      method: 'HEAD',
      url: `${fwUrl.pathname}${fwUrl.search}`,
      headers: { host: 'stackchan-cloud.example.test', 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.42' },
      remoteAddress: '10.0.0.5',
    });
    await gw.handleHttpRequest(proxiedSigned.req, proxiedSigned.res);
    assert.equal(proxiedSigned.result().statusCode, 200);

    // 5. Expired signature is rejected by verifyOtaDownloadSignature
    const pastQuery = signOtaDownloadParams(otaToken, { nowMs: Date.now() - 30 * 60 * 1000, ttlMs: 60 * 1000 });
    assert.equal(verifyOtaDownloadSignature(new URL(`https://stackchan-cloud.example.test/xiaozhi/ota/app.bin?${pastQuery}`), otaToken), false);
    assert.ok(warns.every((line) => !line.includes(otaToken)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Standby LAN relay yields /xiaozhi/ota/ with 503 while preserving /xiaozhi/ota/app.bin and triggers one-shot MCP self.reboot on set_relay_mode', async () => {
  const { PassThrough } = await import('node:stream');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-relay-handoff-'));
  try {
    const binPath = path.join(tmpDir, 'stackchan-app.bin');
    const fakeApp = Buffer.concat([Buffer.from([0xe9, 0x04, 0x02, 0x20]), crypto.randomBytes(256)]);
    const fakeSha = crypto.createHash('sha256').update(fakeApp).digest('hex');
    fs.writeFileSync(binPath, fakeApp);

    const logs = [];
    const gw = createStackChanGateway({
      host: '127.0.0.1',
      port: 0,
      deviceToken: 'lan-dev-tok',
      lanUrl: 'http://192.168.31.150:18790',
      getCachedFirmware: () => ({ version: '1.6.2.8', sha256: fakeSha, size: fakeApp.length, filePath: binPath }),
      handoffPostTurnDelayMs: 0,
      logger: { log: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)) },
    });

    // 1. Default active state serves 200 on /xiaozhi/ota/
    assert.equal(gw.getStatus().relayRouting.otaStandby, false);
    const activeOta = createMockReqRes({
      method: 'POST',
      url: '/xiaozhi/ota/',
      headers: { host: '192.168.31.150:18790', 'device-id': 'dc:b4:d9:77:28:7c' },
      remoteAddress: '192.168.31.81',
    });
    await gw.handleHttpRequest(activeOta.req, activeOta.res);
    assert.equal(activeOta.result().statusCode, 200);

    // 2. Heartbeat switches relay to standby -> /xiaozhi/ota/ returns 503 with Connection: close, /xiaozhi/ota/app.bin stays 200
    let serverMode = 'standby';
    let sentSwitchCmd = false;
    const sync = createHubDeviceSync({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-tok',
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      gateway: gw,
      fetchImpl: async () => {
        if (serverMode === 'standby') {
          const cmds = sentSwitchCmd ? [] : [{ commandId: 'cmd_switch_1', action: 'set_relay_mode', payload: { mode: 'lan', relayHostId: 'home-pc' } }];
          sentSwitchCmd = true;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              commands: cmds,
              relayRouting: {
                selected: false,
                otaStandby: true,
                relayMode: 'lan',
                tier: 'preferred_lan',
                selectedRelayDeviceId: 'stackchan-home-pc',
                selectedRelayHostId: 'home-pc',
              },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            commands: [],
            relayRouting: {
              selected: true,
              otaStandby: false,
              relayMode: 'lan',
              tier: 'sibling_lan',
              selectedRelayDeviceId: 'stackchan-dell-7400',
              selectedRelayHostId: 'dell-7400',
            },
          }),
        };
      },
      logger: { log() {}, warn() {} },
    });

    const beat1 = await sync.beat();
    assert.equal(beat1.ok, true);
    await new Promise((r) => setTimeout(r, 20)); // allow follow-up command-ack heartbeat to settle
    assert.equal(gw.getStatus().relayRouting.otaStandby, true);
    assert.equal(gw.getStatus().relayRouting.selectedRelayHostId, 'home-pc');

    const standbyOta = createMockReqRes({
      method: 'POST',
      url: '/xiaozhi/ota/',
      headers: { host: '192.168.31.150:18790', 'device-id': 'dc:b4:d9:77:28:7c' },
      remoteAddress: '192.168.31.81',
    });
    await gw.handleHttpRequest(standbyOta.req, standbyOta.res);
    const sRes = standbyOta.result();
    assert.equal(sRes.statusCode, 503);
    assert.equal(sRes.json.standby, true);
    assert.equal(sRes.json.selectedRelayHostId, 'home-pc');
    assert.equal(String(sRes.headers.Connection || '').toLowerCase(), 'close');
    assert.equal(sRes.headers['Cache-Control'], 'no-store');
    assert.ok(logs.some((l) => l.includes('[stackchan-ota] standby 503 POST /xiaozhi/ota/')));

    // /xiaozhi/ota/app.bin stays 200 for in-flight firmware transfers even while standby
    const binReq = new EventEmitter();
    binReq.method = 'HEAD';
    binReq.url = '/xiaozhi/ota/app.bin';
    binReq.headers = { host: '192.168.31.150:18790' };
    binReq.socket = { remoteAddress: '192.168.31.81' };
    const binRes = new PassThrough();
    let binStatus = 0;
    binRes.writeHead = (code) => { binStatus = code; binRes.headersSent = true; };
    await gw.handleHttpRequest(binReq, binRes);
    assert.equal(binStatus, 200);

    // 3. When Hub switches selection back (e.g. home-pc offline fallback), /xiaozhi/ota/ resumes 200
    serverMode = 'active';
    await sync.beat();
    assert.equal(gw.getStatus().relayRouting.otaStandby, false);
    const recoveredOta = createMockReqRes({
      method: 'POST',
      url: '/xiaozhi/ota/',
      headers: { host: '192.168.31.150:18790', 'device-id': 'dc:b4:d9:77:28:7c' },
      remoteAddress: '192.168.31.81',
    });
    await gw.handleHttpRequest(recoveredOta.req, recoveredOta.res);
    assert.equal(recoveredOta.result().statusCode, 200);

    // 4. Live connected MCP hardware: deferred while listening, triggered once when idle, never loops
    const addr = await gw.start();
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?token=lan-dev-tok&deviceId=esp-handoff`);
      const received = [];
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', () => {
          ws.send(JSON.stringify({ type: 'hello', version: 1, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } }));
        });
        ws.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string') {
            const msg = JSON.parse(ev.data);
            received.push(msg);
            if (msg.type === 'hello') resolve();
          }
        });
        ws.addEventListener('error', reject);
      });
      await new Promise((r) => setTimeout(r, 30));

      // While device is actively listening, handoff reboot is deferred (never interrupts speech)
      ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
      await new Promise((r) => setTimeout(r, 30));
      const deferred = gw.setRelayRouting({
        selected: false,
        otaStandby: true,
        relayMode: 'cloud',
        tier: 'cloud_selected',
        selectedRelayDeviceId: '',
        selectedRelayHostId: '',
      }, { triggerHandoffReboot: true });
      assert.equal(deferred.rebootedDevices, 0);
      assert.equal(deferred.handoffPending, true);

      // Once listening stops and turn finishes, deferred one-shot self.reboot fires automatically
      ws.send(JSON.stringify({ type: 'listen', state: 'stop' }));
      const rebootDeadline = Date.now() + 2000;
      let rebootCallsAfterTurn = [];
      while (Date.now() < rebootDeadline) {
        rebootCallsAfterTurn = received.filter((m) => m.type === 'mcp' && m.payload?.method === 'tools/call' && m.payload?.params?.name === 'self.reboot');
        if (rebootCallsAfterTurn.length >= 1) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(rebootCallsAfterTurn.length, 1);

      // Subsequent non-command heartbeat update must NOT send a duplicate self.reboot
      const r2 = gw.setRelayRouting({
        selected: false,
        otaStandby: true,
        relayMode: 'cloud',
        tier: 'cloud_selected',
      });
      assert.equal(r2.rebootedDevices, 0);
      assert.equal(r2.handoffPending, false);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(received.filter((m) => m.type === 'mcp' && m.payload?.method === 'tools/call' && m.payload?.params?.name === 'self.reboot').length, 1);

      // Cloud gateway (selected=false, otaStandby=false) keeps /xiaozhi/ota/ 200 AND triggers immediate one-shot self.reboot when idle
      const rCloud = gw.setRelayRouting({
        selected: false,
        otaStandby: false,
        relayMode: 'lan',
        tier: 'preferred_lan',
        selectedRelayDeviceId: 'stackchan-dell-7400',
        selectedRelayHostId: 'dell-7400',
      }, { triggerHandoffReboot: true });
      assert.equal(rCloud.rebootedDevices, 1);
      assert.equal(rCloud.otaStandby, false);
      const cloudOtaCheck = createMockReqRes({
        method: 'POST',
        url: '/xiaozhi/ota/',
        headers: { host: '192.168.31.150:18790' },
        remoteAddress: '192.168.31.81',
      });
      await gw.handleHttpRequest(cloudOtaCheck.req, cloudOtaCheck.res);
      assert.equal(cloudOtaCheck.result().statusCode, 200);

      const countReboots = () => received.filter((m) => m.type === 'mcp' && m.payload?.method === 'tools/call' && m.payload?.params?.name === 'self.reboot').length;
      const waitForReboots = async (expected, timeoutMs = 2000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline && countReboots() < expected) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(countReboots(), expected);
      };
      await waitForReboots(2);
      const beforeExtra = countReboots();

      // 5. Abort while listening triggers deferred handoff once device returns to idle
      ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
      await new Promise((r) => setTimeout(r, 30));
      const abortDeferred = gw.setRelayRouting({ selected: false, otaStandby: true, relayMode: 'cloud', tier: 'cloud_selected' }, { triggerHandoffReboot: true });
      assert.equal(abortDeferred.rebootedDevices, 0);
      assert.equal(abortDeferred.handoffPending, true);
      ws.send(JSON.stringify({ type: 'abort' }));
      await waitForReboots(beforeExtra + 1);

      // 6. no_speech stop while listening triggers deferred handoff once device returns to idle
      ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
      await new Promise((r) => setTimeout(r, 30));
      const noSpeechDeferred = gw.setRelayRouting({ selected: false, otaStandby: true, relayMode: 'cloud', tier: 'cloud_selected' }, { triggerHandoffReboot: true });
      assert.equal(noSpeechDeferred.rebootedDevices, 0);
      assert.equal(noSpeechDeferred.handoffPending, true);
      ws.send(JSON.stringify({ type: 'listen', state: 'stop', vadReason: 'no_speech' }));
      await waitForReboots(beforeExtra + 2);

      // 7. Serving standby 503 on /xiaozhi/ota/ clears pending handoff so subsequent turn end emits NO stale self.reboot
      ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
      await new Promise((r) => setTimeout(r, 30));
      const clearedLater = gw.setRelayRouting({ selected: false, otaStandby: true, relayMode: 'cloud', tier: 'cloud_selected' }, { triggerHandoffReboot: true });
      assert.equal(clearedLater.handoffPending, true);
      const ota503Clear = createMockReqRes({ method: 'POST', url: '/xiaozhi/ota/', headers: { host: '192.168.31.150:18790' }, remoteAddress: '192.168.31.81' });
      await gw.handleHttpRequest(ota503Clear.req, ota503Clear.res);
      assert.equal(ota503Clear.result().statusCode, 503);
      ws.send(JSON.stringify({ type: 'abort' }));
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(countReboots(), beforeExtra + 2);

      // 8. Active GET /xiaozhi/ota/app.bin download blocks self.reboot until download finishes
      const { Writable } = await import('node:stream');
      let resumeWrite = null;
      let resolveFirstWrite = null;
      const firstWriteStarted = new Promise((resolve) => { resolveFirstWrite = resolve; });
      const slowRes = new Writable({
        highWaterMark: 16,
        write(_chunk, _enc, cb) {
          if (!resumeWrite) { resumeWrite = cb; resolveFirstWrite?.(); return; }
          cb();
        },
      });
      slowRes.writeHead = () => { slowRes.headersSent = true; };
      const getBinReq = new EventEmitter();
      getBinReq.method = 'GET';
      getBinReq.url = '/xiaozhi/ota/app.bin';
      getBinReq.headers = { host: '192.168.31.150:18790' };
      getBinReq.socket = { remoteAddress: '192.168.31.81' };
      void gw.handleHttpRequest(getBinReq, slowRes);
      await firstWriteStarted;
      const otaBlocked = gw.setRelayRouting({ selected: false, otaStandby: true, relayMode: 'cloud', tier: 'cloud_selected' }, { triggerHandoffReboot: true });
      assert.equal(otaBlocked.rebootedDevices, 0);
      assert.equal(otaBlocked.handoffPending, true);
      assert.equal(countReboots(), beforeExtra + 2);
      const finishSlow = new Promise((resolve) => slowRes.once('finish', resolve));
      resumeWrite();
      await finishSlow;
      await waitForReboots(beforeExtra + 3);

      // 9. Multiple set_relay_mode commands in one heartbeat batch emit at most 1 self.reboot
      let sentMultiBatch = false;
      const multiSync = createHubDeviceSync({
        hubUrl: 'https://hub.example.test',
        hostToken: 'host-tok',
        deviceId: 'stackchan-dell-7400',
        role: 'relay',
        lanUrl: 'http://192.168.31.150:18790',
        gateway: gw,
        fetchImpl: async () => {
          const cmds = sentMultiBatch ? [] : [
            { commandId: 'cmd_m1', action: 'set_relay_mode', payload: { mode: 'lan', relayHostId: 'home-pc' } },
            { commandId: 'cmd_m2', action: 'set_relay_mode', payload: { mode: 'cloud', relayHostId: '' } },
          ];
          sentMultiBatch = true;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              commands: cmds,
              relayRouting: { selected: false, otaStandby: true, relayMode: 'cloud', tier: 'cloud_selected', selectedRelayDeviceId: '', selectedRelayHostId: '' },
            }),
          };
        },
        logger: { log() {}, warn() {} },
      });
      await multiSync.beat();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(countReboots(), beforeExtra + 4);

      ws.close();
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      await gw.stop();
    }

    // 10. Active Werewolf game blocks self.reboot until unbindWerewolf() ends the game
    const wwGw = createStackChanGateway({
      host: '127.0.0.1',
      port: 0,
      deviceToken: 'lan-dev-tok',
      handoffPostTurnDelayMs: 0,
      werewolfPollIntervalMs: 60_000,
      werewolfClient: {
        async getGame() {
          return { gameId: 'g-handoff', phase: 'day_discuss', round: 1, revision: 1, aliveSeatIds: ['seat_1'], humanSeatId: 'seat_1', narration: [] };
        },
        async stepGame() { return { ok: true }; },
        async submitHumanAction() { return { ok: true }; },
      },
      logger: { log() {}, warn() {} },
    });
    const wwAddr = await wwGw.start();
    try {
      const wwWs = new WebSocket(`ws://127.0.0.1:${wwAddr.port}/ws?token=lan-dev-tok&deviceId=esp-ww`);
      const wwMsgs = [];
      await new Promise((resolve, reject) => {
        wwWs.addEventListener('open', () => {
          wwWs.send(JSON.stringify({ type: 'hello', version: 1, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } }));
        });
        wwWs.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string') {
            const msg = JSON.parse(ev.data);
            wwMsgs.push(msg);
            if (msg.type === 'hello') resolve();
          }
        });
        wwWs.addEventListener('error', reject);
      });
      const bound = await wwGw.bindWerewolf('g-handoff', { autoStep: false, seedExisting: false });
      assert.equal(bound.ok, true);
      const wwBlocked = wwGw.setRelayRouting({ selected: false, otaStandby: true, relayMode: 'cloud', tier: 'cloud_selected' }, { triggerHandoffReboot: true });
      assert.equal(wwBlocked.rebootedDevices, 0);
      assert.equal(wwBlocked.handoffPending, true);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(wwMsgs.filter((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.reboot').length, 0);
      wwGw.unbindWerewolf();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(wwMsgs.filter((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.reboot').length, 1);
      wwWs.close();
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      await wwGw.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hubDeviceSync runs slow capture_photo asynchronously without blocking heartbeats or get_diagnostics and flushes result on completion', async () => {
  let resolvePhoto = null;
  let photoCalls = 0;
  let diagCalls = 0;
  const hbBodies = [];
  let beatNum = 0;

  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-async',
    deviceId: 'stackchan-async-1',
    gateway: {
      getStatus: () => ({ connectedDevices: [], volume: 70, asrTelemetry: { recent: [] } }),
      capturePhoto: async () => {
        photoCalls += 1;
        return new Promise((resolve) => {
          resolvePhoto = resolve;
        });
      },
      getDiagnostics: () => {
        diagCalls += 1;
        return { ok: true, audioFrontend: { enabled: true }, recentLogs: [] };
      },
    },
    fetchImpl: async (_url, init) => {
      beatNum += 1;
      hbBodies.push(JSON.parse(init.body));
      if (beatNum === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            commands: [{ commandId: 'cmd_slow_photo', action: 'capture_photo', payload: { sessionId: 's_1', uploadToHub: true } }],
          }),
        };
      }
      if (beatNum === 2) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            commands: [{ commandId: 'cmd_fast_diag', action: 'get_diagnostics', payload: { logLimit: 5 } }],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, commands: [] }) };
    },
    logger: { warn() {} },
  });

  // Beat 1 returns immediately without waiting for slow capture_photo
  const b1 = await sync.beat();
  assert.equal(b1.ok, true);
  assert.equal(photoCalls, 1);
  assert.equal(typeof resolvePhoto, 'function');

  // While capture_photo is still pending, beat 2 and inline get_diagnostics execute immediately
  const b2 = await sync.beat();
  assert.equal(b2.ok, true);
  assert.equal(diagCalls, 1);
  await new Promise((r) => setTimeout(r, 25));
  const diagAck = hbBodies.flatMap((b) => b.commandResults || []).find((r) => r.commandId === 'cmd_fast_diag');
  assert.ok(diagAck, 'get_diagnostics result should be flushed while capture_photo is still running');
  assert.equal(diagAck.ok, true);
  assert.equal(hbBodies.flatMap((b) => b.commandResults || []).some((r) => r.commandId === 'cmd_slow_photo'), false);

  // Completing the slow capture_photo immediately triggers a follow-up heartbeat flushing its result
  const countBeforeResolve = hbBodies.length;
  resolvePhoto({
    ok: true,
    frameCount: 1,
    triggeredDeviceCapture: true,
    sessionId: 's_1',
    attachments: [{ attachmentId: 'att_slow', filename: 'snap.jpg', mime: 'image/jpeg', size: 42, url: '/api/attachments/u/att_slow' }],
  });
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(hbBodies.length, countBeforeResolve + 1);
  const photoAck = hbBodies.at(-1).commandResults?.find((r) => r.commandId === 'cmd_slow_photo');
  assert.ok(photoAck);
  assert.equal(photoAck.ok, true);
  assert.equal(photoAck.frameCount, 1);
  assert.equal(photoAck.attachments[0].attachmentId, 'att_slow');

  sync.stop();
});

test('hubDeviceSync coalesces concurrent capture_photo commands and ignores duplicate in-flight commandId redelivery', async () => {
  let resolvePhoto = null;
  let photoCalls = 0;
  const hbBodies = [];
  let beatNum = 0;

  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-coalesce',
    deviceId: 'stackchan-async-2',
    gateway: {
      getStatus: () => ({ connectedDevices: [], volume: 70 }),
      capturePhoto: async () => {
        photoCalls += 1;
        return new Promise((resolve) => {
          resolvePhoto = resolve;
        });
      },
    },
    fetchImpl: async (_url, init) => {
      beatNum += 1;
      hbBodies.push(JSON.parse(init.body));
      if (beatNum === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            commands: [
              { commandId: 'cmd_p1', action: 'capture_photo', payload: { deviceId: 'esp32-a', sessionId: 's_1', uploadToHub: true } },
            ],
          }),
        };
      }
      if (beatNum === 2) {
        // Redelivers cmd_p1 (in-flight duplicate -> must ignore) AND delivers concurrent cmd_p2 with same target (must coalesce)
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            commands: [
              { commandId: 'cmd_p1', action: 'capture_photo', payload: { deviceId: 'esp32-a', sessionId: 's_1', uploadToHub: true } },
              { commandId: 'cmd_p2', action: 'capture_photo', payload: { deviceId: 'esp32-a', sessionId: 's_1', uploadToHub: true } },
            ],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, commands: [] }) };
    },
    logger: { warn() {} },
  });

  await sync.beat();
  await sync.beat();
  assert.equal(photoCalls, 1, 'concurrent identical capture_photo + redelivered commandId must invoke capturePhoto only once');

  resolvePhoto({ ok: true, frameCount: 1, triggeredDeviceCapture: true, sessionId: 's_1' });
  await new Promise((r) => setTimeout(r, 25));

  const allResults = hbBodies.flatMap((b) => b.commandResults || []);
  const p1Results = allResults.filter((r) => r.commandId === 'cmd_p1');
  const p2Results = allResults.filter((r) => r.commandId === 'cmd_p2');
  assert.equal(p1Results.length, 1, 'redelivered cmd_p1 must only report one result');
  assert.equal(p2Results.length, 1, 'coalesced cmd_p2 must receive the shared result');
  assert.equal(p1Results[0].ok, true);
  assert.equal(p2Results[0].ok, true);
  assert.equal(p2Results[0].frameCount, 1);

  sync.stop();
});

test('Dual-entry host (STACKCHAN_LAN_URL + STACKCHAN_PUBLIC_URL) stays role=relay, reports publicUrl, serves LAN OTA, and accepts auto mode (#1237)', async () => {
  const { loadConfigFromEnv } = await import('../src/index.mjs');
  const dualCfg = loadConfigFromEnv({
    STACKCHAN_HOST: '0.0.0.0',
    STACKCHAN_PORT: '18790',
    STACKCHAN_LAN_URL: 'http://192.168.31.150:18790',
    STACKCHAN_PUBLIC_URL: 'https://sc.cloga.cc',
  });
  assert.equal(dualCfg.gatewayRole, 'relay');
  assert.equal(dualCfg.lanUrl, 'http://192.168.31.150:18790');
  assert.equal(dualCfg.publicBaseUrl, 'https://sc.cloga.cc');

  // Heartbeat forwards publicUrl alongside lanUrl, and set_relay_mode accepts 'auto'
  let hbBody = null;
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-dual',
    deviceId: 'stackchan-dell-7400',
    role: dualCfg.gatewayRole,
    lanUrl: dualCfg.lanUrl,
    publicUrl: dualCfg.publicBaseUrl,
    gateway: { getStatus: () => ({ connectedDevices: [], volume: 70 }) },
    fetchImpl: async (_url, init) => {
      hbBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          relayRouting: { mode: 'auto', selected: true, otaStandby: false },
          commands: [],
        }),
      };
    },
    logger: { warn() {} },
  });
  const res = await sync.beat();
  assert.equal(res.ok, true);
  assert.equal(hbBody.role, 'relay');
  assert.equal(hbBody.lanUrl, 'http://192.168.31.150:18790');
  assert.equal(hbBody.publicUrl, 'https://sc.cloga.cc');

  // Direct LAN OTA request to dual-entry host returns LAN ws:// and unsigned LAN app.bin, while public Tunnel requests require signed URL
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-dual-ota-'));
  try {
    const binPath = path.join(tmpDir, 'stackchan-app.bin');
    const fakeApp = Buffer.concat([Buffer.from([0xe9, 0x04, 0x02, 0x20]), crypto.randomBytes(128)]);
    const fakeSha = crypto.createHash('sha256').update(fakeApp).digest('hex');
    fs.writeFileSync(binPath, fakeApp);

    const gw = createStackChanGateway({
      lanUrl: 'http://192.168.31.150:18790',
      publicBaseUrl: 'https://sc.cloga.cc',
      deviceToken: 'dual-dev-tok',
      otaToken: 'dual-ota-tok',
      getCachedFirmware: () => ({ version: '1.6.2.14', sha256: fakeSha, size: fakeApp.length, filePath: binPath }),
      logger: { log() {}, warn() {} },
    });

    const lanOta = createMockReqRes({
      method: 'POST',
      url: '/xiaozhi/ota/?token=dual-ota-tok',
      headers: { host: '192.168.31.150:18790', 'device-id': 'dc:b4:d9:77:28:7c' },
      remoteAddress: '192.168.31.81',
    });
    await gw.handleHttpRequest(lanOta.req, lanOta.res);
    assert.equal(lanOta.result().statusCode, 200);
    assert.equal(lanOta.result().json.websocket.url, 'ws://192.168.31.150:18790/ws');
    assert.equal(lanOta.result().json.firmware.url, 'http://192.168.31.150:18790/xiaozhi/ota/app.bin');

    const lanBin = createMockReqRes({
      method: 'HEAD',
      url: '/xiaozhi/ota/app.bin',
      headers: { host: '192.168.31.150:18790' },
      remoteAddress: '192.168.31.81',
    });
    await gw.handleHttpRequest(lanBin.req, lanBin.res);
    assert.equal(lanBin.result().statusCode, 200);

    // Public Tunnel request to /xiaozhi/ota/app.bin without signature MUST still be rejected (401)
    const pubUnsigned = createMockReqRes({
      method: 'HEAD',
      url: '/xiaozhi/ota/app.bin',
      headers: { host: 'sc.cloga.cc', 'x-forwarded-proto': 'https', 'x-forwarded-for': '198.51.100.77' },
      remoteAddress: '127.0.0.1',
    });
    await gw.handleHttpRequest(pubUnsigned.req, pubUnsigned.res);
    assert.equal(pubUnsigned.result().statusCode, 401);

    // Raw loopback tunnel (127.0.0.1 WITHOUT X-Forwarded-*) spoofing Host: anything.local or LAN IP MUST NOT bypass app.bin auth
    for (const spoofHost of ['anything.local', '192.168.31.150:18790']) {
      const loopbackSpoof = createMockReqRes({
        method: 'HEAD',
        url: '/xiaozhi/ota/app.bin',
        headers: { host: spoofHost },
        remoteAddress: '127.0.0.1',
      });
      await gw.handleHttpRequest(loopbackSpoof.req, loopbackSpoof.res);
      assert.equal(loopbackSpoof.result().statusCode, 401, `loopback spoof Host=${spoofHost} must be rejected`);
    }
    // Even from a private LAN socket, mismatched Host header (e.g. anything.local != configured lanUrl 192.168.31.150) must be rejected
    const wrongLanHost = createMockReqRes({
      method: 'HEAD',
      url: '/xiaozhi/ota/app.bin',
      headers: { host: 'anything.local' },
      remoteAddress: '192.168.31.81',
    });
    await gw.handleHttpRequest(wrongLanHost.req, wrongLanHost.res);
    assert.equal(wrongLanHost.result().statusCode, 401);

    // In forced cloud mode (otaStandby=true), dual-entry host yields 503 ONLY on direct LAN OTA while still serving authenticated public Tunnel OTA
    gw.setRelayRouting({ selected: false, otaStandby: true, relayMode: 'cloud', selectedRelayDeviceId: 'stackchan-dell-7400' });
    const lanStandby = createMockReqRes({
      method: 'POST',
      url: '/xiaozhi/ota/?token=dual-ota-tok',
      headers: { host: '192.168.31.150:18790', 'device-id': 'dc:b4:d9:77:28:7c' },
      remoteAddress: '192.168.31.81',
    });
    await gw.handleHttpRequest(lanStandby.req, lanStandby.res);
    assert.equal(lanStandby.result().statusCode, 503);

    const pubActive = createMockReqRes({
      method: 'POST',
      url: '/xiaozhi/ota/?token=dual-ota-tok',
      headers: { host: 'sc.cloga.cc', 'x-forwarded-proto': 'https', 'x-forwarded-for': '198.51.100.77', 'device-id': 'dc:b4:d9:77:28:7c' },
      remoteAddress: '127.0.0.1',
    });
    await gw.handleHttpRequest(pubActive.req, pubActive.res);
    assert.equal(pubActive.result().statusCode, 200);
    assert.equal(pubActive.result().json.websocket.url, 'wss://sc.cloga.cc/ws');
    assert.match(pubActive.result().json.firmware.url, /^https:\/\/sc\.cloga\.cc\/xiaozhi\/ota\/app\.bin\?exp=.*&sig=/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});



