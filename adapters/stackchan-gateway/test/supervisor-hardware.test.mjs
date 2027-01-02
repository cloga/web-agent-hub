import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { createGatewaySupervisor } from '../src/supervisor.mjs';
import { createGatewayRetirement, createRollingStatusController, forwardControlToDrainingChild, normalizeRetirePolicy } from '../src/supervisorDrain.mjs';
import { computeGatewayActivity, createSupervisorEdgeProxy, probeGatewayHealthz } from '../src/supervisorProxy.mjs';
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
        const startedAt = new Date().toISOString();
        const srv = http.createServer((req, res) => { res.writeHead(200); res.end(JSON.stringify({ ok: true })); });
        srv.listen(0, '127.0.0.1', () => {
          process.send?.({ type: 'gateway_ready', host: '127.0.0.1', port: srv.address().port, pid: process.pid, standby: true });
        });
        let beatSent = false;
        const beatOnceThenCrash = async (msg) => {
          if (beatSent) return;
          beatSent = true;
          const hubUrl = process.env.HUB_URL || '';
          if (hubUrl) {
            try {
              await fetch(hubUrl + '/api/devices/heartbeat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Hub-Host-Token': process.env.HUB_HOST_TOKEN || '' },
                body: JSON.stringify({
                  deviceId: process.env.STACKCHAN_DEVICE_ID || 'stackchan-reclaim-test',
                  kind: 'stackchan',
                  version: ${JSON.stringify(versionTag)},
                  bundleSha: process.env.STACKCHAN_BUNDLE_SHA || '',
                  startedAt,
                  relayLifecycle: msg?.relayLifecycle || { bootReason: 'hot_update', lastExit: null },
                  connectedHardware: [],
                  hardwareReachable: true,
                }),
              });
            } catch {}
          }
          setTimeout(() => process.exit(77), 30);
        };
        process.on('message', (msg) => {
          if (msg?.type === 'activate') {
            process.send?.({ type: 'gateway_activated', pid: process.pid });
            if (!msg.deferDeviceSync) void beatOnceThenCrash(msg);
          } else if (msg?.type === 'rolling_state' && msg.startDeviceSync) {
            void beatOnceThenCrash(msg);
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
      let duringActivate = null;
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
        idleDrainTimeoutMs: 2000,
        retireTimeoutMs: policy === 'restart' ? 2000 : 350,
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
          STACKCHAN_VAD_NO_SPEECH_MS: '500',
        },
        spawnImpl: (exec, args, opts) => {
          const startingBlue = opts.env.STACKCHAN_BUNDLE_SHA === '0'.repeat(64);
          const env = {
            ...opts.env,
            STACKCHAN_HA_URL: startingBlue ? 'http://127.0.0.1:8123' : '',
            STACKCHAN_HA_TOKEN: startingBlue ? 'test' : '',
          };
          const proc = spawn(exec, args, { ...opts, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
          proc.stdout.on('data', (chunk) => logs.push(String(chunk)));
          proc.stderr.on('data', (chunk) => logs.push(String(chunk)));
          const send = proc.send.bind(proc);
          proc.send = (msg, ...rest) => {
            if (msg?.type === 'activate' && duringActivate) {
              const hook = duringActivate;
              duringActivate = null;
              void hook().then(() => send(msg, ...rest));
              return true;
            }
            return send(msg, ...rest);
          };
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
        assert.equal(await supervisor.waitForReady(15_000), true);
        blue = await connect('robot-blue');
        const oldPort = supervisor.getState().activeChildPort;
        const before = await health();
        assert.equal(before.connectedDevices.length, 1);
        if (policy === 'preserve') {
          await fetch(proxyUrl('/control/mode'), {
            method: 'POST',
            headers: { Authorization: 'Bearer control-test', 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceId: 'robot-blue', mode: 'echo' }),
          });
          blue.ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
          await waitFor(() => blue.messages.some((msg) => msg.type === 'llm' && msg.emotion === 'curious'), 'Blue is in a listening turn');
        } else {
          blue.ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
          await waitFor(() => blue.messages.some((msg) => msg.type === 'llm' && msg.emotion === 'curious'), 'Blue holds dialog focus');
          const blocked = await supervisor.checkForUpdate();
          assert.equal(blocked.reason, 'deferred_busy', 'cutover without preservation waits for real audio activity');
          assert.ok(blocked.busyReasons.includes('audio_focus'));
          assert.equal(supervisor.getState().activeChildPort, oldPort);
          const beforeStop = blue.messages.length;
          blue.ws.send(JSON.stringify({ type: 'listen', state: 'stop' }));
          await waitFor(() => blue.messages.slice(beforeStop).some((msg) => msg.type === 'stt'), 'Blue finishes its manual turn');
          blue.ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'realtime' }));
          await waitFor(() => blue.messages.filter((msg) => msg.type === 'llm' && msg.emotion === 'curious').length >= 2, 'Blue enters continuous listening');
        }

        const cutover = await supervisor.checkForUpdate();
        assert.equal(cutover.updated, true, JSON.stringify(cutover));
        assert.equal(warmupObserved, true);
        const greenPort = supervisor.getState().activeChildPort;
        assert.notEqual(greenPort, oldPort);
        assert.equal(blue.close, null, 'cutover must not send 1001 or terminate hardware');
        if (policy === 'restart') {
          const blueStatus = await (await fetch(`http://127.0.0.1:${oldPort}/health`)).json();
          assert.equal(blueStatus.connectedDevices.find((dev) => dev.deviceId === 'robot-blue')?.listening, true);
        }

        // Zero split-brain BEFORE any device connects to Green:
        // 1. Green /health still projects robot-blue in connectedDevices so Hub hardwareCount never drops to 0
        await waitFor(() => supervisor.getState().updateStatus.rollingUpdate?.drainingBackend?.port === oldPort, 'drainingBackend synced');
        const splitHealth = await health();
        assert.equal(splitHealth.connectedDevices.length, 1, 'preserved Blue device remains visible in /health connectedDevices');
        assert.equal(splitHealth.connectedDevices[0].deviceId, 'robot-blue');
        assert.equal(splitHealth.connectedDevices[0].preservedOnDrainingChild, true);
        if (policy === 'preserve') {
          const fresh = await connect('robot-new-during-blue-turn');
          await waitFor(() => supervisor.getState().updateStatus.rollingUpdate?.devices.some((dev) => dev.deviceId === 'robot-new-during-blue-turn' && dev.port === greenPort), 'new device connects to Green during Blue turn');
          const turnStart = blue.messages.length;
          blue.ws.send(JSON.stringify({ type: 'listen', state: 'stop', text: 'finish the original turn' }));
          await waitFor(() => blue.messages.slice(turnStart).some((msg) => msg.type === 'stt' && msg.text === 'finish the original turn'), 'Blue finishes its existing turn after cutover');
          await waitFor(() => blue.messages.slice(turnStart).some((msg) => msg.type === 'tts' && msg.state === 'stop'), 'Blue plays the in-flight reply to completion');
          assert.equal(blue.ws.readyState, WebSocket.OPEN);
          fresh.ws.close(1000, 'done');
          await waitFor(() => fresh.close !== null, 'extra Green device disconnected');
          await waitFor(() => supervisor.getState().updateStatus.rollingUpdate?.devices.some((dev) => dev.deviceId === 'robot-new-during-blue-turn' && dev.status === 'reconnecting'), 'extra Green device tunnel removed');
        }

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

        // 3b. Global /control/mode updates BOTH Green (active + future devices) AND Blue (preserved device),
        //     while per-device /control/mode targets only the specified device on Blue without mutating Green's global mode.
        if (policy === 'preserve') {
          const globalModeRes = await (await fetch(proxyUrl('/control/mode'), {
            method: 'POST',
            headers: { Authorization: 'Bearer control-test', 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'echo' }),
          })).json();
          assert.equal(globalModeRes.ok, true);
          assert.equal(globalModeRes.mode, 'echo');
          const greenModeCheck = await (await fetch(proxyUrl('/control/mode'), {
            headers: { Authorization: 'Bearer control-test' },
          })).json();
          assert.equal(greenModeCheck.mode, 'echo', 'global /control/mode must update Green global pipelineMode');
          const greenDirectMode = await (await fetch(`http://127.0.0.1:${greenPort}/control/mode`, {
            headers: { Authorization: 'Bearer control-test' },
          })).json();
          assert.equal(greenDirectMode.mode, 'echo', 'Green direct /control/mode must reflect global echo');
          assert.equal((await health()).pipelineMode, 'echo', 'Green /health pipelineMode must reflect global echo');
          const blueDirectMode = await (await fetch(`http://127.0.0.1:${oldPort}/control/mode`, {
            headers: { Authorization: 'Bearer control-test' },
          })).json();
          assert.equal(blueDirectMode.mode, 'echo', 'global /control/mode must mirror to preserved Blue');
          const perDevModeRes = await (await fetch(proxyUrl('/control/mode'), {
            method: 'POST',
            headers: { Authorization: 'Bearer control-test', 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceId: 'robot-blue', mode: 'stt_only' }),
          })).json();
          assert.equal(perDevModeRes.ok, true);
          assert.equal(perDevModeRes.deviceId, 'robot-blue');
          assert.equal(perDevModeRes.mode, 'stt_only');
          const greenStillEcho = await (await fetch(proxyUrl('/control/mode'), {
            headers: { Authorization: 'Bearer control-test' },
          })).json();
          assert.equal(greenStillEcho.mode, 'echo', 'per-device mode override must not alter Green global pipelineMode');
          // Restore global mode back to agent
          await fetch(proxyUrl('/control/mode'), {
            method: 'POST',
            headers: { Authorization: 'Bearer control-test', 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'agent' }),
          });
        }

        // 4. Non-wedging upgrade of empty Green (v2 -> v3) while Blue (v1) is retained in preserve mode!
        if (policy === 'preserve') {
          await waitFor(() => supervisor.getState().retirement?.state === 'retained', 'preserved at deadline');
          assert.equal(blue.ws.readyState, WebSocket.OPEN);
          currentBundle = makeDistinctBundle('0.3.0');
          let lateHardware;
          duringActivate = async () => { lateHardware = await connect('robot-during-activate'); };
          const raced = await supervisor.checkForUpdate();
          assert.equal(raced.reason, 'previous_child_draining', 'an expired retirement slot must not let late hardware be evicted');
          assert.equal(raced.deferred, true);
          assert.equal(supervisor.getState().activeChildPort, greenPort);
          assert.equal(lateHardware.ws.readyState, WebSocket.OPEN);
          lateHardware.ws.close(1000, 'done');
          await waitFor(() => supervisor.getState().updateStatus.rollingUpdate?.devices.some((dev) => dev.deviceId === 'robot-during-activate' && dev.status === 'reconnecting'), 'activation-race device disconnected voluntarily');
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

        const doa = await (await fetch(proxyUrl('/control/doa?deviceId=robot-blue'), {
          headers: { Authorization: 'Bearer control-test' },
        })).json();
        assert.ok(doa.devices.some((dev) => dev.deviceId === 'robot-blue'), 'targeted status GET reaches Blue');
        const doaPost = await (await fetch(proxyUrl('/control/doa'), {
          method: 'POST',
          headers: { Authorization: 'Bearer control-test', 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: 'robot-blue', action: 'probe' }),
        })).json();
        assert.ok(doaPost.devices.some((dev) => dev.deviceId === 'robot-blue'), 'body-targeted control POST reaches Blue');
        if (policy === 'preserve') {
          // Only Blue has HA enabled; invalid mode returns before any HA request.
          for (const [headers, target] of [
            [{ 'Device-Id': 'robot-blue' }, {}],
            [{}, { deviceId: 'robot-blue' }],
          ]) {
            const tv = await fetch(proxyUrl('/control/tv/play'), {
              method: 'POST',
              headers: { Authorization: 'Bearer control-test', 'Content-Type': 'application/json', ...headers },
              body: JSON.stringify({ ...target, mode: 'routing-test' }),
            });
            assert.equal(tv.status, 400);
            assert.match((await tv.json()).error, /routing-test/, 'TV validation must run on the owning Blue child');
          }
        }

        await waitFor(() => supervisor.getState().updateStatus.rollingUpdate?.devices.filter((dev) => dev.status !== 'reconnecting').length === 2, 'cutover telemetry');
        const stats = supervisor.getState().updateStatus.rollingUpdate;
        assert.ok(stats.cutovers >= 1);
        const blueInfo = stats.devices.find((info) => info.deviceId === 'robot-blue');
        const greenInfo = stats.devices.find((info) => info.deviceId === 'robot-green');
        assert.equal(blueInfo.port, oldPort);
        assert.equal(blueInfo.status, 'preserved');
        assert.equal(blueInfo.disconnectedMs, 0);
        assert.equal(greenInfo.status, 'online');

        if (policy === 'preserve') {
          blue.ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
          await waitFor(() => blue.messages.filter((msg) => msg.type === 'llm' && msg.emotion === 'curious').length >= 2, 'retained Blue starts another turn');
          green.ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
          await waitFor(() => green.messages.some((msg) => msg.type === 'llm' && msg.emotion === 'curious'), 'active Green is also listening');
          currentBundle = makeDistinctBundle('0.4.0');
          const busyBlue = await supervisor.checkForUpdate();
          assert.equal(busyBlue.reason, 'previous_child_draining');
          assert.equal(busyBlue.deferred, true);
          assert.equal(blue.ws.readyState, WebSocket.OPEN);
          const beforeStop = blue.messages.length;
          blue.ws.send(JSON.stringify({ type: 'listen', state: 'stop' }));
          await waitFor(() => blue.messages.slice(beforeStop).some((msg) => msg.type === 'stt'), 'retained Blue finishes listening');
          // Now BOTH retained expired Blue (v1) and active Green (v3) hold live hardware;
          // A subsequent release v4 retires expired Blue and preserves v3 instead of wedging.
          const v4Upgrade = await supervisor.checkForUpdate();
          assert.equal(v4Upgrade.updated, true, 'expired retained Blue must retire cleanly when active Green also holds hardware and v4 arrives');
          const beforeGreenStop = green.messages.length;
          green.ws.send(JSON.stringify({ type: 'listen', state: 'stop' }));
          await waitFor(() => green.messages.slice(beforeGreenStop).some((msg) => msg.type === 'stt'), 'previous Green finishes listening on the retained process');
          await waitFor(() => blue.close !== null, 'expired Blue retired cleanly');
          assert.deepEqual(blue.close, { code: 1001, reason: 'Rolling update drain' });
          assert.equal(green.ws.readyState, WebSocket.OPEN, 'v3 hardware robot-green is now preserved without disconnect');
          green.ws.close(1000, 'done');
          await waitFor(() => supervisor.getState().retirement?.state === 'retired', 'safe retirement on device disconnect');
        } else {
          await waitFor(() => blue.close !== null, 'bounded service restart');
          assert.deepEqual(blue.close, { code: 1001, reason: 'Rolling update drain' });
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
          assert.equal(restored.hardwareHealth.lastDisconnect.bucket, 'rolling_update');
          assert.equal(restored.hardwareHealth.counts24h.relayShutdowns, 0, 'planned drains do not count as unexpected shutdowns');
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

test('crash-window rollback reclaims live draining Blue child without spawning duplicate, propagates rolled_back to /health -> deviceHealth -> Hub anomaly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-rollback-reclaim-'));
  const badBundle = makeCrashingStandbyBundle('0.9.9-crash');
  const logs = [];
  const sockets = [];
  const heartbeats = [];
  let spawnCount = 0;

  const mockHub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/api/devices/heartbeat') {
        try { heartbeats.push(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { /* ignore */ }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, commands: [] }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise((resolve) => mockHub.listen(0, '127.0.0.1', resolve));
  const hubPort = mockHub.address().port;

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
      HUB_URL: `http://127.0.0.1:${hubPort}`,
      HUB_HOST_TOKEN: 'hub-host-secret',
      STACKCHAN_DEVICE_ID: 'stackchan-reclaim-test',
      STACKCHAN_HUB_SYNC_INTERVAL_MS: '60',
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
    assert.equal(await supervisor.waitForReady(15_000), true);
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
    await waitFor(() => heartbeats.length >= 1, 'initial Blue heartbeat');

    const bluePort = supervisor.getState().activeChildPort;
    const hbCountBeforeCutover = heartbeats.length;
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

    // 1. Reclaimed Blue /health IMMEDIATELY surfaces rolled_back status, failedSha, lastError, and relay_unstable diagnosis
    const h = await (await fetch(`http://127.0.0.1:${supervisor.getProxyAddress().port}/health`, {
      headers: { Authorization: 'Bearer control-test' },
    })).json();
    assert.equal(h.connectedDevices.length, 1);
    assert.equal(h.connectedDevices[0].deviceId, 'robot-reclaim');
    assert.equal(Boolean(h.connectedDevices[0].preservedOnDrainingChild), false, 'reclaimed Blue is active again');
    assert.equal(h.updateStatus?.state, 'rolled_back', 'reclaimed Blue /health must report rolled_back');
    assert.equal(h.updateStatus?.failedSha, badBundle.sha256, 'reclaimed Blue /health must report failedSha');
    assert.match(String(h.updateStatus?.lastError || ''), /crashed.*rolled back/i);
    assert.equal(h.hardwareHealth?.diagnosis?.code, 'relay_unstable', 'deviceHealth must diagnose relay_unstable on rolled_back');

    // 2. The VERY FIRST Hub heartbeat emitted by reclaimed Blue after rollback carries rolled_back + fresh rollback lifecycle (honest T0 startedAt!)
    await waitFor(() => {
      const idx = heartbeats.findIndex((hb, i) => i >= hbCountBeforeCutover && hb.bundleSha === badBundle.sha256);
      return idx >= 0 && heartbeats.slice(idx + 1).some((hb) => hb.bundleSha === '1'.repeat(64));
    }, 'post-rollback Blue heartbeat');
    const initialBlueHb = heartbeats[0];
    const greenIdx = heartbeats.findIndex((hb, i) => i >= hbCountBeforeCutover && hb.bundleSha === badBundle.sha256);
    assert.ok(greenIdx >= 0, 'Green must have emitted its heartbeat before crashing');
    const greenHb = heartbeats[greenIdx];
    const postRollbackBlueHbs = heartbeats.slice(greenIdx + 1).filter((hb) => hb.bundleSha === '1'.repeat(64));
    assert.equal(postRollbackBlueHbs[0].startedAt, initialBlueHb.startedAt, 'reclaimed Blue must keep honest original startedAt T0');
    assert.equal(postRollbackBlueHbs[0].updateStatus?.state, 'rolled_back', 'first post-rollback heartbeat must carry rolled_back, not stale idle/updated');
    assert.equal(postRollbackBlueHbs[0].updateStatus?.failedSha, badBundle.sha256);
    assert.match(String(postRollbackBlueHbs[0].updateStatus?.lastError || ''), /crashed.*rolled back/i);
    assert.equal(postRollbackBlueHbs[0].relayLifecycle?.bootReason, 'rollback_restart');
    assert.ok(Date.parse(postRollbackBlueHbs[0].relayLifecycle?.activatedAt || '') > Date.parse(greenHb.startedAt), 'reclaim activatedAt must be strictly fresher than crashed Green T1');

    // 3. Replay FULL Blue T0 -> Green T1 -> Reclaimed Blue T2 sequence into real Hub deviceRegistry
    const { createRequire } = await import('node:module');
    const reqApi = createRequire(import.meta.url);
    const { MemoryStore } = reqApi('../../../api/src/lib/memoryStore');
    const { recordDeviceHeartbeat, getDevice } = reqApi('../../../api/src/lib/deviceRegistry');
    const hubStore = new MemoryStore();
    const recordedSignals = [];
    const origRecordAnomaly = hubStore.recordAnomaly.bind(hubStore);
    hubStore.recordAnomaly = async (input, now) => {
      recordedSignals.push(input.signalKey);
      return origRecordAnomaly(input, now);
    };
    const baseNow = Date.now();
    await recordDeviceHeartbeat(hubStore, { hostId: 'test-host', now: baseNow, body: initialBlueHb });
    await recordDeviceHeartbeat(hubStore, { hostId: 'test-host', now: baseNow + 1000, body: greenHb });
    const midGreen = await getDevice(hubStore, 'stackchan-reclaim-test', { now: baseNow + 1050 });
    assert.equal(midGreen.bundleSha, badBundle.sha256);
    const hbIngest = await recordDeviceHeartbeat(hubStore, { hostId: 'test-host', now: baseNow + 2000, body: postRollbackBlueHbs[0] });
    assert.equal(hbIngest.ok, true);
    const recoveredDev = await getDevice(hubStore, 'stackchan-reclaim-test', { now: baseNow + 2100 });
    assert.equal(recoveredDev.bundleSha, '1'.repeat(64), 'Hub bundleSha must recover from crashed Green back to Blue');
    assert.equal(recoveredDev.diagnostics?.availability?.relay?.counts24h?.programCrash, 1, 'Hub availability must record program_crash on rollback reclaim');
    assert.equal(recordedSignals.includes('stackchan_update_rolled_back:stackchan-reclaim-test'), true);
    assert.equal(recordedSignals.includes('stackchan_relay_crash:stackchan-reclaim-test'), true);
    const anomalies = await hubStore.listAnomalies();
    assert.equal(anomalies.some((a) => a.category === 'host_upgrade_issue' && /rolled back/i.test(a.message)), true);

    // 4. Reclaimed Blue still serves live WS frames
    ws.send(JSON.stringify({ type: 'session', action: 'bind', session_id: 's_after_rollback' }));
    await waitFor(() => messages.some((m) => m.type === 'session' && m.ok), 'reclaimed Blue serves WS');
  } finally {
    for (const ws of sockets) ws.close();
    await supervisor.stop();
    await new Promise((resolve) => mockHub.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('supervisorProxy cleanup removes closed hardware tunnel BEFORE invoking onStatsChange', async () => {
  const { createWebSocketServer } = await import('../src/wsServer.mjs');
  const backend = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
  const wss = createWebSocketServer({ httpServer: backend });
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const observedOnDisconnect = [];
  let proxy;
  proxy = createSupervisorEdgeProxy({
    host: '127.0.0.1',
    port: 0,
    onStatsChange: () => {
      const st = proxy.getStats();
      const dev = st.devices.find((d) => d.deviceId === 'tunnel-order-bot');
      if (dev && !dev.connected) {
        observedOnDisconnect.push(st.hardwareTunnelPorts.length);
      }
    },
    logger: { log() {}, warn() {} },
  });
  try {
    const addr = await proxy.start();
    proxy.setTarget({ host: '127.0.0.1', port: backend.address().port });
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?deviceId=tunnel-order-bot`);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    assert.equal(proxy.getStats().hardwareTunnelPorts.length, 1);
    ws.close(1000, 'bye');
    for (let i = 0; i < 50 && observedOnDisconnect.length === 0; i += 1) await delay(15);
    assert.deepEqual(observedOnDisconnect, [0], 'hardwareTunnelPorts must already be 0 when disconnect onStatsChange fires');
  } finally {
    await proxy.close();
    wss.close();
    await new Promise((resolve) => backend.close(resolve));
  }
});

test('regular non-reclaim rollback (no active hardware on Blue) spawns replacement Blue with rolled_back /health and relay_unstable diagnosis', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-rollback-fresh-'));
  const badBundle = makeCrashingStandbyBundle('0.9.8-crash');
  const logs = [];
  let spawnCount = 0;
  const supervisor = createGatewaySupervisor({
    manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
    currentDir: gatewayDir,
    stateDir: path.join(root, 'state'),
    currentSha: '2'.repeat(64),
    pollIntervalMs: 0,
    crashWindowMs: 5000,
    rollingProxy: true,
    proxyPort: 0,
    idleQuietWindowMs: 20,
    idlePollIntervalMs: 15,
    retireTimeoutMs: 60_000,
    retirePolicy: 'preserve',
    restartBackoffBaseMs: 20,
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
    assert.equal(await supervisor.waitForReady(15_000), true);
    const initialPort = supervisor.getState().activeChildPort;
    const cutover = await supervisor.checkForUpdate();
    assert.equal(cutover.updated, true);
    // No hardware on Blue -> Blue retires immediately; when Green crashes, supervisor spawns a fresh replacement Blue (spawnCount === 3)
    await waitFor(() => supervisor.getState().updateStatus.state === 'rolled_back' && supervisor.getState().activeChildPort > 0 && supervisor.getState().activeChildPort !== initialPort, 'fresh rollback Blue ready');
    assert.equal(spawnCount, 3);
    const h = await (await fetch(`http://127.0.0.1:${supervisor.getProxyAddress().port}/health`, {
      headers: { Authorization: 'Bearer control-test' },
    })).json();
    assert.equal(h.updateStatus?.state, 'rolled_back');
    assert.equal(h.updateStatus?.failedSha, badBundle.sha256);
    assert.equal(h.hardwareHealth?.diagnosis?.code, 'relay_unstable');
  } finally {
    await supervisor.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Critic R3 regression: Green first Hub heartbeat includes preserved Blue hardware and deferred upgrades (OTA / previous_child_draining) NEVER publish Green T1 heartbeats', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-first-beat-defer-'));
  const v2Bundle = makeDistinctBundle('0.2.1');
  const v3Bundle = makeDistinctBundle('0.3.1');
  let curBundle = v2Bundle;
  const logs = [];
  const sockets = [];
  const heartbeats = [];
  const spawnedProcs = [];

  const mockHub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/api/devices/heartbeat') {
        try { heartbeats.push(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { /* ignore */ }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, commands: [] }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise((resolve) => mockHub.listen(0, '127.0.0.1', resolve));
  const hubPort = mockHub.address().port;

  const supervisor = createGatewaySupervisor({
    manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
    currentDir: gatewayDir,
    stateDir: path.join(root, 'state'),
    currentSha: 'a'.repeat(64),
    pollIntervalMs: 0,
    rollingProxy: true,
    proxyPort: 0,
    idleQuietWindowMs: 20,
    idlePollIntervalMs: 20,
    retireTimeoutMs: 60_000,
    retirePolicy: 'preserve',
    env: {
      HOME: root,
      HUB_URL: `http://127.0.0.1:${hubPort}`,
      HUB_HOST_TOKEN: 'hub-host-secret',
      STACKCHAN_DEVICE_ID: 'stackchan-r3-first-beat',
      STACKCHAN_HUB_SYNC_INTERVAL_MS: '60',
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
      spawnedProcs.push(proc);
      return proc;
    },
    fetchImpl: async (url) => (String(url).endsWith('manifest.json')
      ? { ok: true, json: async () => ({ version: curBundle.version, sha256: curBundle.sha256, bundleUrl: 'bundle.bin' }) }
      : { ok: true, arrayBuffer: async () => curBundle.buffer }),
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
    const msgs = [];
    ws.addEventListener('message', (ev) => { if (typeof ev.data === 'string') msgs.push(JSON.parse(ev.data)); });
    await waitFor(() => ws.readyState === WebSocket.OPEN, 'ws open');
    ws.send(JSON.stringify({ type: 'hello', version: 1, features: { mcp: false } }));
    await waitFor(() => msgs.some((m) => m.type === 'hello'), 'hello');
    return ws;
  };

  try {
    supervisor.start();
    assert.equal(await supervisor.waitForReady(15_000), true);
    await connect('robot-blue-r3');
    await waitFor(() => heartbeats.length >= 1, 'Blue initial beat');

    // 1. Cutover v1 -> v2: Green's VERY FIRST heartbeat must ALREADY include preserved robot-blue-r3 (never empty [])!
    const cutRes = await supervisor.checkForUpdate();
    assert.equal(cutRes.updated, true);
    await waitFor(() => heartbeats.some((hb) => hb.bundleSha === v2Bundle.sha256), 'Green first beat');
    const firstGreenHb = heartbeats.find((hb) => hb.bundleSha === v2Bundle.sha256);
    assert.equal(firstGreenHb.connectedHardware.length, 1, 'Green very first heartbeat must NOT report empty connectedHardware');
    assert.equal(firstGreenHb.connectedHardware[0].deviceId, 'robot-blue-r3');
    assert.equal(firstGreenHb.updateStatus?.rollingUpdate?.cutovers, 1);

    // 2. Connect robot-green-r3 to v2 while v1 is draining (within 60s deadline); v3 arrives -> deferred (previous_child_draining)
    //    AND deferred v3 must NEVER emit a single heartbeat to mockHub!
    await connect('robot-green-r3');
    curBundle = v3Bundle;
    const deferDrain = await supervisor.checkForUpdate();
    assert.equal(deferDrain.deferred, true);
    assert.equal(deferDrain.reason, 'previous_child_draining');
    await delay(150);
    assert.equal(heartbeats.some((hb) => hb.bundleSha === v3Bundle.sha256), false, 'previous_child_draining deferred Green must NEVER send Hub heartbeat');

    // 3. Close robot-blue-r3 so v1 retires cleanly; simulate OTA starting on v2 right during v3 activate -> deferred (ota_download)
    //    AND deferred v3 must NEVER emit a single heartbeat to mockHub!
    sockets[0].close(1000, 'done');
    await waitFor(() => supervisor.getState().retirement?.state === 'retired', 'v1 retired');
    const v2Proc = spawnedProcs[1];
    const origSend = v2Proc.send.bind(v2Proc);
    let injectedOta = false;
    // Inject ota_transfer_state=1 on v2 right when standby v3 is spawned and queried
    const origSpawnCount = spawnedProcs.length;
    const checkPromise = supervisor.checkForUpdate();
    await waitFor(() => spawnedProcs.length > origSpawnCount, 'v3 spawned');
    const v3Proc = spawnedProcs[spawnedProcs.length - 1];
    const origV3Send = v3Proc.send.bind(v3Proc);
    v3Proc.send = (msg, ...rest) => {
      if (msg?.type === 'activate' && !injectedOta) {
        injectedOta = true;
        v2Proc.emit('message', { type: 'ota_transfer_state', activeDownloads: 1 });
      }
      return origV3Send(msg, ...rest);
    };
    const deferOta = await checkPromise;
    assert.equal(deferOta.deferred, true);
    assert.deepEqual(deferOta.busyReasons, ['ota_download']);
    await delay(150);
    assert.equal(heartbeats.some((hb) => hb.bundleSha === v3Bundle.sha256), false, 'OTA-deferred Green must NEVER publish T1 heartbeat to Hub');
    v2Proc.emit('message', { type: 'ota_transfer_state', activeDownloads: 0 });
    void origSend;
  } finally {
    for (const ws of sockets) ws.close();
    await supervisor.stop();
    await new Promise((resolve) => mockHub.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createGatewayRetirement, normalizeRetirePolicy, and forwardControlToDrainingChild enforce concurrency, boundary, and error handling guards', async () => {
  // Policy normalization & validation
  assert.equal(normalizeRetirePolicy(), 'idle_migrate');
  assert.equal(normalizeRetirePolicy(' IDLE_MIGRATE '), 'idle_migrate');
  assert.equal(normalizeRetirePolicy(' Preserve '), 'preserve');
  assert.equal(normalizeRetirePolicy('RESTART'), 'restart');
  assert.throws(() => normalizeRetirePolicy('invalid'), /preserve, idle_migrate, or restart/);

  // createRollingStatusController: ordered seq, duplicate/late rejection, relayLifecycle sync, legacy activate compatibility
  const ctrl = createRollingStatusController({ state: 'idle', currentSha: 'a'.repeat(64) }, { bootReason: 'cold_start', lastExit: null });
  assert.equal(ctrl.getUpdateStatus().state, 'idle');
  assert.equal(ctrl.getRelayLifecycle().bootReason, 'cold_start');
  // Legacy healthy activate without updateStatus preserves initial status cleanly
  assert.equal(ctrl.apply({ type: 'activate' }), true);
  assert.equal(ctrl.getUpdateStatus().state, 'idle');
  // Sequenced rollback status + relayLifecycle update
  assert.equal(ctrl.apply({
    type: 'rolling_state',
    seq: 5,
    updateStatus: { state: 'rolled_back', failedSha: 'b'.repeat(64), lastError: 'crashed' },
    rollingUpdate: { cutovers: 1, devices: [], retirement: { state: 'reclaimed' } },
    relayLifecycle: { bootReason: 'rollback_restart', activatedAt: '2026-12-30T03:00:12.000Z' },
  }), true);
  assert.equal(ctrl.getUpdateStatus().state, 'rolled_back');
  assert.equal(ctrl.getUpdateStatus().failedSha, 'b'.repeat(64));
  assert.equal(ctrl.getRelayLifecycle().bootReason, 'rollback_restart');
  // Duplicate seq rolling_state and stale lower seq must be ignored (including relayLifecycle)
  assert.equal(ctrl.apply({ type: 'rolling_state', seq: 5, updateStatus: { state: 'updated' }, relayLifecycle: { bootReason: 'hot_update' } }), false);
  assert.equal(ctrl.apply({ type: 'rolling_state', seq: 3, updateStatus: { state: 'idle' }, relayLifecycle: { bootReason: 'cold_start' } }), false);
  assert.equal(ctrl.getUpdateStatus().state, 'rolled_back');
  assert.equal(ctrl.getRelayLifecycle().bootReason, 'rollback_restart');
  // Same seq activate carrying rollback updateStatus still applies without regressing
  assert.equal(ctrl.apply({
    type: 'activate',
    seq: 5,
    updateStatus: { state: 'rolled_back', failedSha: 'b'.repeat(64), lastError: 'crashed' },
  }), true);
  assert.equal(ctrl.getUpdateStatus().state, 'rolled_back');
  // Newer seq supersedes cleanly
  assert.equal(ctrl.apply({ type: 'rolling_state', seq: 6, updateStatus: { state: 'up_to_date', failedSha: 'b'.repeat(64) } }), true);
  assert.equal(ctrl.getUpdateStatus().state, 'up_to_date');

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
  const activeDevice = { activeTurnAbort: {} };
  let restartStoppedAt = 0;
  const rBusy = createGatewayRetirement({
    timeoutMs: 250,
    busyGraceMs: 400,
    policy: 'restart',
    pollIntervalMs: 20,
    queryActivity: async () => ({ supported: true, ...computeGatewayActivity({ devices: [activeDevice] }) }),
    getConnectedCount: () => 1,
    stopProc: async () => { restartStoppedAt = Date.now(); },
    onChange: () => {},
    logger: { log() {}, warn() {} },
  });
  const busyProc = { send() {}, once() {}, off() {} };
  rBusy.start(busyProc, 34887);
  await delay(300);
  assert.equal(restartStoppedAt, 0, 'restart policy must not chop active turn immediately at deadline');
  delete activeDevice.activeTurnAbort;
  activeDevice._speakingNow = true;
  await delay(60);
  assert.equal(restartStoppedAt, 0, 'standalone TTS must also get the bounded grace period');
  const playbackFinishedAt = Date.now();
  activeDevice._speakingNow = false;
  for (let i = 0; i < 40 && rBusy.hasChild(); i += 1) await delay(20);
  assert.ok(restartStoppedAt >= playbackFinishedAt, 'retires promptly once playback finishes');
  assert.equal(rBusy.getState().state, 'retired');
});

test('idle_migrate retirement gates on canMigrate + continuous idle, resets on busy, and never force-chops busy hardware (#1640)', async (t) => {
  let busy = false;
  let migrateAllowed = false;
  let supported = true;
  const statesSeen = [];
  let stopCount = 0;
  const proc = { send() {}, once() {}, off() {} };
  const r = createGatewayRetirement({
    timeoutMs: 180,
    policy: 'idle_migrate',
    pollIntervalMs: 20,
    idleMigrateMs: 120,
    canMigrate: () => migrateAllowed,
    queryActivity: async () => ({ supported, busy, connectedDevices: 1, reasons: busy ? ['active_conversation'] : [] }),
    getConnectedCount: () => 1,
    stopProc: async () => { stopCount += 1; },
    onChange: () => { const s = r.getState()?.state; if (s) statesSeen.push(s); },
    logger: { log() {}, warn() {} },
  });
  t.after(() => r.stop());
  r.start(proc, 34901);

  // 1. Even while continuously idle past idleMigrateMs, migration MUST wait while canMigrate() is false (e.g. Green crashWindowMs)
  await delay(210);
  assert.equal(stopCount, 0, 'must not migrate while Green is still in crash window');
  assert.equal(r.hasChild(), true);
  assert.equal(r.getState().state, 'retained', 'expired child waits in retained state rather than force-stopping');

  // 2. Busy activity resets continuous idle timer and blocks retireNow()
  busy = true;
  migrateAllowed = true;
  await delay(60);
  assert.equal(stopCount, 0, 'busy child must not migrate');
  assert.equal(await r.retireNow(), false, 'idle_migrate retireNow must defer while child is busy');
  assert.equal(stopCount, 0);

  // 3. Unsupported IPC with connected hardware stays fail-closed (never migrates blindly)
  busy = false;
  supported = false;
  await delay(160);
  assert.equal(stopCount, 0, 'unobservable legacy child with hardware must not be migrated blindly');

  // 4. Once supported and idle, brief busy pulse before idleMigrateMs resets the timer
  supported = true;
  await delay(60);
  busy = true;
  await delay(40);
  busy = false;
  const idleStartedAt = Date.now();
  for (let i = 0; i < 40 && r.hasChild(); i += 1) await delay(20);
  assert.equal(stopCount, 1);
  assert.ok(Date.now() - idleStartedAt >= 100, 'must observe full continuous idle window after busy pulse');
  assert.ok(statesSeen.includes('migrating'), `expected migrating state transition, saw ${JSON.stringify(statesSeen)}`);
  assert.equal(r.getState().state, 'retired');
});

test('real gateways under default idle_migrate policy hold live Blue across crashWindowMs + active turn, then migrate cleanly onto Green (#1640)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-idle-migrate-'));
  const bundleV2 = makeDistinctBundle('0.2.0');
  const logs = [];
  const sockets = [];
  const supervisor = createGatewaySupervisor({
    manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
    currentDir: gatewayDir,
    stateDir: path.join(root, 'state'),
    currentSha: '2'.repeat(64),
    pollIntervalMs: 0,
    crashWindowMs: 300,
    rollingProxy: true,
    proxyPort: 0,
    idleQuietWindowMs: 20,
    idlePollIntervalMs: 20,
    idleDrainTimeoutMs: 2000,
    retireTimeoutMs: 60_000,
    retireIdleMigrateMs: 180,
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
      STACKCHAN_VAD_NO_SPEECH_MS: '500',
    },
    spawnImpl: (exec, args, opts) => {
      const proc = spawn(exec, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      proc.stdout.on('data', (chunk) => logs.push(String(chunk)));
      proc.stderr.on('data', (chunk) => logs.push(String(chunk)));
      return proc;
    },
    fetchImpl: async (url) => (String(url).endsWith('manifest.json')
      ? { ok: true, json: async () => ({ version: bundleV2.version, sha256: bundleV2.sha256, bundleUrl: 'bundle.bin' }) }
      : { ok: true, arrayBuffer: async () => bundleV2.buffer }),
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
    ws.addEventListener('message', (event) => { if (typeof event.data === 'string') client.messages.push(JSON.parse(event.data)); });
    ws.addEventListener('close', (event) => { client.close = { code: event.code, reason: event.reason }; });
    await waitFor(() => ws.readyState === WebSocket.OPEN, 'ws open');
    ws.send(JSON.stringify({ type: 'hello', version: 1, features: { mcp: false } }));
    await waitFor(() => client.messages.some((msg) => msg.type === 'hello'), 'hello reply');
    return client;
  };
  const proxyUrl = (p) => `http://127.0.0.1:${supervisor.getProxyAddress().port}${p}`;
  const health = async () => (await fetch(proxyUrl('/health'), { headers: { Authorization: 'Bearer control-test' } })).json();

  try {
    supervisor.start();
    assert.equal(await supervisor.waitForReady(15_000), true);
    const blue = await connect('robot-migrate');
    const oldPort = supervisor.getState().activeChildPort;

    // Hold dialog focus with manual listening across cutover -> preserved, NOT cut off
    blue.ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
    await waitFor(() => blue.messages.some((msg) => msg.type === 'llm' && msg.emotion === 'curious'), 'Blue holds active manual listen');

    const cutover = await supervisor.checkForUpdate();
    assert.equal(cutover.updated, true, JSON.stringify(cutover));
    assert.equal(supervisor.getState().retirement?.policy, 'idle_migrate');
    assert.notEqual(supervisor.getState().activeChildPort, oldPort);
    assert.equal(blue.close, null, 'cutover must preserve active turn under idle_migrate');

    // Wait past crashWindowMs + retireIdleMigrateMs while manual listening is still active -> must NOT migrate while busy
    await delay(550);
    assert.equal(supervisor.getState().pendingUpgrade, false, 'Green committed past crashWindowMs');
    assert.equal(blue.close, null, 'must NOT migrate while manual listening is active');

    // Finish manual turn via abort -> returns to idle -> Blue gracefully migrates after retireIdleMigrateMs
    blue.ws.send(JSON.stringify({ type: 'abort', reason: 'user_done' }));
    await waitFor(() => blue.close !== null, 'idle Blue migrates cleanly once robot is quiet');
    assert.deepEqual(blue.close, { code: 1001, reason: 'Rolling update drain' });
    await waitFor(() => supervisor.getState().retirement?.state === 'retired', 'Blue child retires cleanly after migration');

    // Reconnect (simulating firmware wsReconnect ~1s) -> lands directly on Green with rolling_update attribution
    const green = await connect('robot-migrate');
    assert.equal(green.ws.readyState, WebSocket.OPEN);
    const h = await health();
    assert.equal(h.connectedDevices.length, 1);
    assert.equal(Boolean(h.connectedDevices[0].preservedOnDrainingChild), false, 'reconnected robot is now served by Green');
    assert.equal(h.hardwareHealth.lastDisconnect.bucket, 'rolling_update');
    assert.equal(h.hardwareHealth.counts24h.relayShutdowns, 0);
  } finally {
    for (const ws of sockets) ws.close();
    await supervisor.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
