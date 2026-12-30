import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGatewaySupervisor } from '../src/supervisor.mjs';
import { createGatewayRetirement } from '../src/supervisorDrain.mjs';
import { probeGatewayHealthz } from '../src/supervisorProxy.mjs';
import { buildGatewayBundle } from '../scripts/build-release.mjs';

const gatewayDir = fileURLToPath(new URL('..', import.meta.url));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('real gateways preserve active hardware through pre-warm/cutover and bounded retirement, with reconnect telemetry', async (t) => {
  for (const policy of ['preserve', 'restart']) {
    await t.test(policy, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-hardware-cutover-'));
      const bundle = buildGatewayBundle();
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
        retireTimeoutMs: 300,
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
          assert.equal(blue.ws.readyState, WebSocket.OPEN, 'Blue device survives standby pre-warm');
          warmupObserved = true;
          return probeGatewayHealthz(port, timeoutMs);
        },
        fetchImpl: async (url) => (String(url).endsWith('manifest.json')
          ? { ok: true, json: async () => ({ version: bundle.version, sha256: bundle.sha256, bundleUrl: 'bundle.bin' }) }
          : { ok: true, arrayBuffer: async () => bundle.buffer }),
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
        ws.addEventListener('message', (event) => client.messages.push(JSON.parse(event.data)));
        ws.addEventListener('close', (event) => { client.close = { code: event.code, reason: event.reason }; });
        await waitFor(() => ws.readyState === WebSocket.OPEN, 'WebSocket open');
        ws.send(JSON.stringify({ type: 'hello', version: 1, features: { mcp: false } }));
        await waitFor(() => client.messages.some((msg) => msg.type === 'hello'), 'hello reply');
        return client;
      };

      const health = async () => (await fetch(`http://127.0.0.1:${supervisor.getProxyAddress().port}/health`, {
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
        assert.notEqual(supervisor.getState().activeChildPort, oldPort);
        assert.equal(blue.close, null, 'cutover must not send 1001 or terminate hardware');

        blue.ws.send(JSON.stringify({ type: 'session', action: 'bind', session_id: 's_blue_after_cutover' }));
        await waitFor(() => blue.messages.some((msg) => msg.type === 'session' && msg.ok), 'Blue continues serving frames');

        const green = await connect('robot-green');
        const after = await health();
        assert.equal(after.connectedDevices[0].deviceId, 'robot-green', 'new WS goes to Green');

        await waitFor(() => supervisor.getState().updateStatus.rollingUpdate?.devices.length === 2, 'cutover telemetry');
        const stats = supervisor.getState().updateStatus.rollingUpdate;
        assert.equal(stats.cutovers, 1);
        const blueInfo = stats.devices.find((info) => info.deviceId === 'robot-blue');
        const greenInfo = stats.devices.find((info) => info.deviceId === 'robot-green');
        assert.equal(blueInfo.port, oldPort);
        assert.equal(blueInfo.status, 'preserved');
        assert.equal(blueInfo.disconnectedMs, 0);
        assert.equal(greenInfo.status, 'online');

        const observable = (await health()).updateStatus.rollingUpdate;
        assert.equal(observable.cutovers, 1, 'authenticated Green health exposes edge cutover telemetry');
        assert.equal(observable.devices.find((info) => info.deviceId === 'robot-blue').connected, true);
        assert.equal(observable.devices.find((info) => info.deviceId === 'robot-blue').status, 'preserved');

        if (policy === 'preserve') {
          await waitFor(() => supervisor.getState().retirement?.state === 'retained', 'preserved at deadline');
          assert.equal(blue.ws.readyState, WebSocket.OPEN);
          const deferred = await supervisor.checkForUpdate();
          assert.equal(deferred.reason, 'previous_child_draining', 'one retained child bounds process growth');
          blue.ws.close(1000, 'done');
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
        }
        assert.equal(green.ws.readyState, WebSocket.OPEN, 'retiring Blue never closes Green');
      } finally {
        for (const ws of sockets) ws.close();
        await supervisor.stop();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

test('createGatewayRetirement avoids redundant onChange IPC spam, retires empty unresponsive child at deadline, and respects busy grace on restart', async () => {
  // 1. Empty child with unsupported IPC still retires at deadline under preserve policy
  let stoppedCalls = 0;
  const fakeProc = {
    sent: [],
    send(msg) { this.sent.push(msg); },
    once() {},
  };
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

  // 2. Restart policy waits briefly for an active turn past deadline before closing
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
  const busyProc = { send() {}, once() {} };
  rBusy.start(busyProc, 34887);
  await delay(150);
  assert.equal(restartStoppedAt, 0, 'restart policy must not chop active turn immediately at deadline');
  busy = false;
  for (let i = 0; i < 40 && rBusy.hasChild(); i += 1) await delay(20);
  assert.ok(restartStoppedAt >= startedAt + 150, 'retires promptly once busy turn finishes');
  assert.equal(rBusy.getState().state, 'retired');
});
