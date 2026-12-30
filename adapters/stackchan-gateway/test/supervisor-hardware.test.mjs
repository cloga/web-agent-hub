import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { createGatewaySupervisor } from '../src/supervisor.mjs';
import { createGatewayRetirement, forwardControlToDrainingChild, normalizeRetirePolicy } from '../src/supervisorDrain.mjs';
import { probeGatewayHealthz } from '../src/supervisorProxy.mjs';
import { buildGatewayBundle } from '../scripts/build-release.mjs';

const gatewayDir = fileURLToPath(new URL('..', import.meta.url));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

function makeDistinctBundle(versionTag) {
  const base = buildGatewayBundle();
  const payload = JSON.parse(zlib.gunzipSync(base.buffer).toString('utf8'));
  const pkg = JSON.parse(payload.files['package.json']);
  pkg.version = versionTag;
  payload.version = versionTag;
  payload.files['package.json'] = JSON.stringify(pkg, null, 2);
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  return { version: versionTag, buffer: gz, sha256: crypto.createHash('sha256').update(gz).digest('hex') };
}

function makeCrashingStandbyBundle(versionTag) {
  const payload = {
    format: 'web-agent-hub-stackchan-gateway-bundle-v1',
    version: versionTag,
    entry: 'src/index.mjs',
    files: {
      'package.json': JSON.stringify({ name: '@web-agent-hub/stackchan-gateway', version: versionTag, type: 'module' }),
      'src/index.mjs': `
        import http from 'node:http';
        const srv = http.createServer((req, res) => { res.writeHead(200); res.end(JSON.stringify({ ok: true })); });
        srv.listen(0, '127.0.0.1', () => {
          process.send?.({ type: 'gateway_ready', host: '127.0.0.1', port: srv.address().port, pid: process.pid, standby: true });
        });
        process.on('message', (msg) => {
          if (msg?.type === 'activate') {
            process.send?.({ type: 'gateway_activated', pid: process.pid });
            setTimeout(() => process.exit(77), 60);
          }
        });
      `,
    },
  };
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  return { version: versionTag, buffer: gz, sha256: crypto.createHash('sha256').update(gz).digest('hex') };
}

test('real gateways preserve active hardware through pre-warm/cutover without split-brain, and support bounded retirement + non-wedging upgrades', async (t) => {
  for (const policy of ['preserve', 'restart']) {
    await t.test(policy, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-hardware-cutover-'));
      let currentBundle = makeDistinctBundle('0.2.0');
      const logs = [];
      const sockets = [];
      let blue = null;
      let warmupObserved = false;
      const supervisor = createGatewaySupervisor({
        manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
        currentDir: gatewayDir,
        stateDir: path.join(root, 'state'),
        currentSha: '0'.repeat(64),
        pollIntervalMs: 0,
        rollingProxy: true,
        proxyPort: 0,
        idleQuietWindowMs: 20,
        idlePollIntervalMs: 20,
        retireTimeoutMs: 350,
        retirePolicy: policy,
        env: {
          HOME: root,
          STACKCHAN_DEVICE_TOKEN: 'device-test',
          STACKCHAN_CONTROL_TOKEN: 'control-test',
          STACKCHAN_FIRMWARE_MANIFEST_URL: 'off',
          STACKCHAN_SPEECH_PROVIDER: 'mock',
          STACKCHAN_SESSION_STATE_FILE: path.join(root, 'session.json'),
          STACKCHAN_DEVICE_HEALTH_FILE: path.join(root, 'health.jsonl'),
          STACKCHAN_E2E_TELEMETRY_FILE: 'off',
          STACKCHAN_VOICEPRINT_PATH: 'off',
          STACKCHAN_ONNX_POSTURE: 'false',
          STACKCHAN_ONNX_DENOISE: 'false',
          STACKCHAN_SILERO_VAD: 'false',
          STACKCHAN_LAN_PROBE: 'false',
        },
        spawnImpl: (exec, args, opts) => {
          const proc = spawn(exec, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
          proc.stdout.on('data', (chunk) => logs.push(String(chunk)));
          proc.stderr.on('data', (chunk) => logs.push(String(chunk)));
          return proc;
        },
        healthProbeImpl: async (port, timeoutMs) => {
          if (blue) assert.equal(blue.ws.readyState, WebSocket.OPEN, 'Blue device survives standby pre-warm');
          warmupObserved = true;
          return probeGatewayHealthz(port, timeoutMs);
        },
        fetchImpl: async (url) => (String(url).endsWith('manifest.json')
          ? { ok: true, json: async () => ({ version: currentBundle.version, sha256: currentBundle.sha256, bundleUrl: 'bundle.bin' }) }
          : { ok: true, arrayBuffer: async () => currentBundle.buffer }),
        logger: { log: (msg) => logs.push(msg), warn: (msg) => logs.push(msg) },
      });

      const waitFor = async (predicate, label) => {
        for (let i = 0; i < 250; i += 1) {
          if (predicate()) return;
          await delay(20);
        }
        assert.fail(`${label}\n${logs.join('')}`);
      };

      const connect = async (id) => {
        const ws = new WebSocket(`ws://127.0.0.1:${supervisor.getProxyAddress().port}/ws?token=device-test&deviceId=${id}`);
        sockets.push(ws);
        const client = { ws, messages: [], close: null };
        ws.addEventListener('message', (event) => {
          if (typeof event.data === 'string') client.messages.push(JSON.parse(event.data));
        });
        ws.addEventListener('close', (event) => { client.close = { code: event.code, reason: event.reason }; });
        await waitFor(() => ws.readyState === WebSocket.OPEN, 'WebSocket open');
        ws.send(JSON.stringify({ type: 'hello', version: 1, features: { mcp: false } }));
        await waitFor(() => client.messages.some((msg) => msg.type === 'hello'), 'hello reply');
        return client;
      };

      const proxyUrl = (p) => `http://127.0.0.1:${supervisor.getProxyAddress().port}${p}`;
      const health = async () => (await fetch(proxyUrl('/health'), {
        headers: { Authorization: 'Bearer control-test' },
      })).json();

      try {
        supervisor.start();
        assert.equal(await supervisor.waitForReady(5000), true);
        blue = await connect('robot-blue');
        const oldPort = supervisor.getState().activeChildPort;
        const before = await health();
        assert.equal(before.connectedDevices.length, 1);

        const cutover = await supervisor.checkForUpdate();
        assert.equal(cutover.updated, true);
        assert.equal(warmupObserved, true);
        const greenPort = supervisor.getState().activeChildPort;
        assert.notEqual(greenPort, oldPort);
        assert.equal(blue.close, null, 'cutover must not send 1001 or terminate hardware');

        // Zero split-brain BEFORE any device connects to Green:
        // 1. Green /health still projects robot-blue in connectedDevices so Hub hardwareCount never drops to 0
        await waitFor(() => supervisor.getState().updateStatus.rollingUpdate?.drainingBackend?.port === oldPort, 'drainingBackend synced');
        const splitHealth = await health();
        assert.equal(splitHealth.connectedDevices.length, 1, 'preserved Blue device remains visible in /health connectedDevices');
        assert.equal(splitHealth.connectedDevices[0].deviceId, 'robot-blue');
        assert.equal(splitHealth.connectedDevices[0].preservedOnDrainingChild, true);

        // 2. HTTP POST /control/speak routes through edgeProxy to Blue and delivers TTS to robot-blue
        const speakRes = await (await fetch(proxyUrl('/control/speak'), {
          method: 'POST',
          headers: { Authorization: 'Bearer control-test', 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'hello blue' }),
        })).json();
        assert.equal(speakRes.ok, true, `control/speak must reach preserved Blue: ${JSON.stringify(speakRes)}`);
        assert.equal(speakRes.deviceCount, 1);

        // 3. Robot HTTP POST /vision/explain routes to Blue so Blue's capturePhoto receives frames
        const visRes = await (await fetch(proxyUrl('/vision/explain'), {
          method: 'POST',
          headers: {
            Authorization: 'Bearer device-test',
            'Device-Id': 'robot-blue',
            'Content-Type': 'image/jpeg',
          },
          body: FAKE_JPEG,
        })).json();
        assert.equal(visRes.success, true);
        const photoRes = await (await fetch(proxyUrl('/control/photo'), {
          method: 'POST',
          headers: { Authorization: 'Bearer control-test', 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: 'robot-blue', maxFrames: 1 }),
        })).json();
        assert.equal(photoRes.ok, true);
        assert.ok(photoRes.frameCount >= 1, 'Blue visionBuffer must receive /vision/explain JPEG uploaded via edgeProxy');

        blue.ws.send(JSON.stringify({ type: 'session', action: 'bind', session_id: 's_blue_after_cutover' }));
        await waitFor(() => blue.messages.some((msg) => msg.type === 'session' && msg.ok), 'Blue continues serving frames');

        // 4. Non-wedging upgrade of empty Green (v2 -> v3) while Blue (v1) is retained in preserve mode!
        if (policy === 'preserve') {
          await waitFor(() => supervisor.getState().retirement?.state === 'retained', 'preserved at deadline');
          assert.equal(blue.ws.readyState, WebSocket.OPEN);
          currentBundle = makeDistinctBundle('0.3.0');
          const emptyGreenUpgrade = await supervisor.checkForUpdate();
          assert.equal(emptyGreenUpgrade.updated, true, 'empty Green must upgrade to v3 without being wedged by retained Blue');
          assert.notEqual(supervisor.getState().activeChildPort, greenPort);
          assert.equal(blue.ws.readyState, WebSocket.OPEN, 'upgrading empty Green keeps retained Blue WebSocket alive');
        }

        // 5. Connect new robot-green -> goes to active Green; mixed Blue+Green forwarding works
        const green = await connect('robot-green');
        const after = await health();
        assert.equal(after.connectedDevices.some((d) => d.deviceId === 'robot-green' && !d.preservedOnDrainingChild), true, 'new WS goes to Green');
        assert.equal(after.connectedDevices.some((d) => d.deviceId === 'robot-blue' && d.preservedOnDrainingChild), true, 'preserved Blue still projected');

        // Forwarded command targeting robot-blue even while Green holds robot-green
        const fwdSpeak = await (await fetch(proxyUrl('/control/speak'), {
          method: 'POST',
          headers: { Authorization: 'Bearer control-test', 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: 'robot-blue', text: 'mixed forward' }),
        })).json();
        assert.equal(fwdSpeak.ok, true, `mixed-mode control/speak for robot-blue must succeed: ${JSON.stringify(fwdSpeak)}`);

        await waitFor(() => supervisor.getState().updateStatus.rollingUpdate?.devices.length === 2, 'cutover telemetry');
        const stats = supervisor.getState().updateStatus.rollingUpdate;
        assert.ok(stats.cutovers >= 1);
        const blueInfo = stats.devices.find((info) => info.deviceId === 'robot-blue');
        const greenInfo = stats.devices.find((info) => info.deviceId === 'robot-green');
        assert.equal(blueInfo.port, oldPort);
        assert.equal(blueInfo.status, 'preserved');
        assert.equal(blueInfo.disconnectedMs, 0);
        assert.equal(greenInfo.status, 'online');

        if (policy === 'preserve') {
          // Now BOTH retained expired Blue (v1) and active Green (v3) hold live hardware;
          // a subsequent release v4 gracefully retires expired Blue with 1012 and preserves v3 instead of wedging forever!
          currentBundle = makeDistinctBundle('0.4.0');
          const v4Upgrade = await supervisor.checkForUpdate();
          assert.equal(v4Upgrade.updated, true, 'expired retained Blue must retire cleanly when active Green also holds hardware and v4 arrives');
          await waitFor(() => blue.close !== null, 'expired Blue retired cleanly with 1012');
          assert.deepEqual(blue.close, { code: 1012, reason: 'Gateway restarting' });
          assert.equal(green.ws.readyState, WebSocket.OPEN, 'v3 hardware robot-green is now preserved without disconnect');
          green.ws.close(1000, 'done');
          await waitFor(() => supervisor.getState().retirement?.state === 'retired', 'safe retirement on device disconnect');
        } else {
          await waitFor(() => blue.close !== null, 'bounded service restart');
          assert.deepEqual(blue.close, { code: 1012, reason: 'Gateway restarting' });
          const disconnectedAt = Date.now();
          await delay(400);
          const reconnected = await connect('robot-blue');
          assert.equal(reconnected.ws.readyState, WebSocket.OPEN);
          assert.ok(Date.now() - disconnectedAt < 3000, 'reconnect and hello restore within seconds');
          const info = supervisor.getState().updateStatus.rollingUpdate.devices.find((item) => item.deviceId === 'robot-blue');
          assert.equal(info.reconnectCount, 1);
          assert.equal(info.status, 'online');
          assert.ok(info.lastDisconnectDurationMs >= 350 && info.lastDisconnectDurationMs < 3000);
          const restored = await health();
          assert.equal(restored.hardwareHealth.reconnects24h, 1, 'shared device-health log records cross-child reconnect');
          assert.equal(restored.hardwareHealth.counts24h.relayShutdowns, 1, '1012 close classifies as relay_shutdown');
          assert.ok(restored.hardwareHealth.lastDisconnectDurationMs >= 350);
          assert.equal(restored.updateStatus.rollingUpdate.devices.find((item) => item.deviceId === 'robot-blue').reconnectCount, 1);
          assert.equal(green.ws.readyState, WebSocket.OPEN, 'retiring Blue never closes Green');
        }
      } finally {
        for (const ws of sockets) ws.close();
        await supervisor.stop();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

test('crash-window rollback reclaims live draining Blue child without spawning duplicate or dropping robot WebSocket', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-rollback-reclaim-'));
  const badBundle = makeCrashingStandbyBundle('0.9.9-crash');
  const logs = [];
  const sockets = [];
  let spawnCount = 0;

  const supervisor = createGatewaySupervisor({
    manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
    currentDir: gatewayDir,
    stateDir: path.join(root, 'state'),
    currentSha: '1'.repeat(64),
    pollIntervalMs: 0,
    crashWindowMs: 5000,
    rollingProxy: true,
    proxyPort: 0,
    idleQuietWindowMs: 20,
    idlePollIntervalMs: 20,
    retireTimeoutMs: 60_000,
    retirePolicy: 'preserve',
    env: {
      HOME: root,
      STACKCHAN_DEVICE_TOKEN: 'device-test',
      STACKCHAN_CONTROL_TOKEN: 'control-test',
      STACKCHAN_FIRMWARE_MANIFEST_URL: 'off',
      STACKCHAN_SPEECH_PROVIDER: 'mock',
      STACKCHAN_SESSION_STATE_FILE: path.join(root, 'session.json'),
      STACKCHAN_DEVICE_HEALTH_FILE: path.join(root, 'health.jsonl'),
      STACKCHAN_E2E_TELEMETRY_FILE: 'off',
      STACKCHAN_VOICEPRINT_PATH: 'off',
      STACKCHAN_ONNX_POSTURE: 'false',
      STACKCHAN_ONNX_DENOISE: 'false',
      STACKCHAN_SILERO_VAD: 'false',
      STACKCHAN_LAN_PROBE: 'false',
    },
    spawnImpl: (exec, args, opts) => {
      spawnCount += 1;
      const proc = spawn(exec, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      proc.stdout.on('data', (chunk) => logs.push(String(chunk)));
      proc.stderr.on('data', (chunk) => logs.push(String(chunk)));
      return proc;
    },
    fetchImpl: async (url) => (String(url).endsWith('manifest.json')
      ? { ok: true, json: async () => ({ version: badBundle.version, sha256: badBundle.sha256, bundleUrl: 'bundle.bin' }) }
      : { ok: true, arrayBuffer: async () => badBundle.buffer }),
    logger: { log: (msg) => logs.push(msg), warn: (msg) => logs.push(msg) },
  });

  const waitFor = async (predicate, label) => {
    for (let i = 0; i < 250; i += 1) {
      if (predicate()) return;
      await delay(20);
    }
    assert.fail(`${label}\n${logs.join('')}`);
  };

  try {
    supervisor.start();
    assert.equal(await supervisor.waitForReady(5000), true);
    assert.equal(spawnCount, 1);

    const ws = new WebSocket(`ws://127.0.0.1:${supervisor.getProxyAddress().port}/ws?token=device-test&deviceId=robot-reclaim`);
    sockets.push(ws);
    const messages = [];
    let closeEvt = null;
    ws.addEventListener('message', (ev) => { if (typeof ev.data === 'string') messages.push(JSON.parse(ev.data)); });
    ws.addEventListener('close', (ev) => { closeEvt = { code: ev.code, reason: ev.reason }; });
    await waitFor(() => ws.readyState === WebSocket.OPEN, 'ws open');
    ws.send(JSON.stringify({ type: 'hello', version: 1, features: { mcp: false } }));
    await waitFor(() => messages.some((m) => m.type === 'hello'), 'hello');

    const bluePort = supervisor.getState().activeChildPort;
    const cutover = await supervisor.checkForUpdate();
    assert.equal(cutover.updated, true);
    assert.equal(spawnCount, 2, 'only initial Blue + crashing Green should have spawned');

    // Wait for crashing Green to exit and supervisor to roll back by reclaiming live Blue
    await waitFor(() => supervisor.getState().updateStatus.state === 'rolled_back', 'rollback completes');
    assert.equal(supervisor.getState().activeChildPort, bluePort, 'exact live Blue child must be reclaimed');
    assert.equal(spawnCount, 2, 'rollback must NOT spawn a duplicate Blue child');
    assert.equal(supervisor.getState().failedSha, badBundle.sha256);
    assert.equal(supervisor.getState().retirement?.state, 'reclaimed');
    assert.equal(closeEvt, null, 'active robot WebSocket must survive crash-window rollback without disconnect');
    assert.equal(ws.readyState, WebSocket.OPEN);

    // Reclaimed Blue serves both WS frames and /health directly
    ws.send(JSON.stringify({ type: 'session', action: 'bind', session_id: 's_after_rollback' }));
    await waitFor(() => messages.some((m) => m.type === 'session' && m.ok), 'reclaimed Blue serves WS');
    const h = await (await fetch(`http://127.0.0.1:${supervisor.getProxyAddress().port}/health`, {
      headers: { Authorization: 'Bearer control-test' },
    })).json();
    assert.equal(h.connectedDevices.length, 1);
    assert.equal(h.connectedDevices[0].deviceId, 'robot-reclaim');
    assert.equal(Boolean(h.connectedDevices[0].preservedOnDrainingChild), false, 'reclaimed Blue is active again');
  } finally {
    for (const ws of sockets) ws.close();
    await supervisor.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createGatewayRetirement, normalizeRetirePolicy, and forwardControlToDrainingChild enforce concurrency, boundary, and error handling guards', async () => {
  // Policy normalization & validation
  assert.equal(normalizeRetirePolicy(' Preserve '), 'preserve');
  assert.equal(normalizeRetirePolicy('RESTART'), 'restart');
  assert.throws(() => normalizeRetirePolicy('invalid'), /preserve or restart/);

  // Forwarding boundary & loop guards + graceful error handling
  assert.equal(await forwardControlToDrainingChild({
    drainingBackend: { host: '169.254.169.254', port: 80 },
    controlPath: '/control/speak',
    payload: { text: 'ssrf' },
  }), null, 'non-loopback host rejected');
  assert.equal(await forwardControlToDrainingChild({
    drainingBackend: { host: '127.0.0.1', port: 18790 },
    controlPath: '/control/voiceprints',
    payload: {},
  }), null, 'disallowed control path rejected');
  assert.equal(await forwardControlToDrainingChild({
    drainingBackend: { host: '127.0.0.1', port: 18790 },
    controlPath: '/control/speak',
    payload: { text: 'loop', __drainForwarded: true },
  }), null, 'loop guard stops re-forwarding');
  assert.equal(await forwardControlToDrainingChild({
    drainingBackend: { host: '127.0.0.1', port: 18790 },
    controlPath: '/control/speak',
    payload: { text: 'err' },
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    logger: { warn() {} },
  }), null, 'connection error degrades cleanly to null');

  // Empty child with unsupported IPC still retires at deadline under preserve policy
  let stoppedCalls = 0;
  const fakeProc = { sent: [], send(msg) { this.sent.push(msg); }, once() {}, off() {} };
  let changes = 0;
  const rEmpty = createGatewayRetirement({
    timeoutMs: 120,
    policy: 'preserve',
    pollIntervalMs: 25,
    queryActivity: async () => ({ supported: false, busy: false, reasons: [] }),
    getConnectedCount: () => 0,
    stopProc: async () => { stoppedCalls += 1; },
    onChange: () => { changes += 1; },
    logger: { log() {}, warn() {} },
  });
  rEmpty.start(fakeProc, 34886);
  assert.deepEqual(fakeProc.sent, [{ type: 'begin_retirement' }]);
  for (let i = 0; i < 40 && rEmpty.hasChild(); i += 1) await delay(20);
  assert.equal(rEmpty.hasChild(), false, 'empty unresponsive child must retire at deadline instead of wedging forever');
  assert.equal(stoppedCalls, 1);
  assert.equal(rEmpty.getState().state, 'retired');
  assert.ok(changes <= 4, `onChange should fire only on real state transitions, got ${changes}`);

  // Restart policy waits briefly for an active turn past deadline before closing
  let busy = true;
  let restartStoppedAt = 0;
  const startedAt = Date.now();
  const rBusy = createGatewayRetirement({
    timeoutMs: 100,
    busyGraceMs: 400,
    policy: 'restart',
    pollIntervalMs: 20,
    queryActivity: async () => ({ supported: true, busy, reasons: busy ? ['active_turn'] : [], connectedDevices: 1 }),
    getConnectedCount: () => 1,
    stopProc: async () => { restartStoppedAt = Date.now(); },
    onChange: () => {},
    logger: { log() {}, warn() {} },
  });
  const busyProc = { send() {}, once() {}, off() {} };
  rBusy.start(busyProc, 34887);
  await delay(150);
  assert.equal(restartStoppedAt, 0, 'restart policy must not chop active turn immediately at deadline');
  busy = false;
  for (let i = 0; i < 40 && rBusy.hasChild(); i += 1) await delay(20);
  assert.ok(restartStoppedAt >= startedAt + 150, 'retires promptly once busy turn finishes');
  assert.equal(rBusy.getState().state, 'retired');
});
