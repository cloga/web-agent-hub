import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  normalizeResetReason,
  classifyHardwareHealthDiagnosis,
  createDeviceHealthSampler,
  createDeviceHealthStore,
  extractMcpDeviceStatus,
  extractOtaSystemInfo,
} from '../src/deviceHealth.mjs';
import * as healthFields from '../src/deviceHealthFields.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

function connectWsClient({ port, path: reqPath = '/ws?deviceId=dc:b4:d9:77:28:7c' }) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    const emitter = new EventEmitter();
    const textMessages = [];
    let upgraded = false;
    let recvBuf = Buffer.alloc(0);
    let closed = false;

    const parseFrames = () => {
      while (recvBuf.length >= 2) {
        const opcode = recvBuf[0] & 0x0f;
        let len = recvBuf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (recvBuf.length < 4) return;
          len = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (recvBuf.length < 10) return;
          len = Number(recvBuf.readBigUInt64BE(2));
          offset = 10;
        }
        if (recvBuf.length < offset + len) return;
        const payload = recvBuf.subarray(offset, offset + len);
        recvBuf = recvBuf.subarray(offset + len);
        if (opcode === 0x1) {
          const parsed = JSON.parse(payload.toString('utf8'));
          textMessages.push(parsed);
          emitter.emit('json', parsed);
        } else if (opcode === 0x8) {
          closed = true;
        }
      }
    };

    socket.on('connect', () => {
      socket.write([
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
      ].join('\r\n') + '\r\n\r\n');
    });
    socket.on('data', (chunk) => {
      recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
      if (!upgraded) {
        const idx = recvBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        upgraded = true;
        recvBuf = recvBuf.subarray(idx + 4);
        resolve({
          socket,
          textMessages,
          sendJson(obj) {
            socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), { masked: true }));
          },
          waitForJson(pred, timeoutMs = 3000) {
            const existing = textMessages.find(pred);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const t = setTimeout(() => { emitter.off('json', onMsg); rej(new Error('waitForJson timeout')); }, timeoutMs);
              const onMsg = (m) => { if (pred(m)) { clearTimeout(t); emitter.off('json', onMsg); res(m); } };
              emitter.on('json', onMsg);
            });
          },
          close(code = 1000) {
            if (!closed && !socket.destroyed) {
              const p = Buffer.alloc(2);
              p.writeUInt16BE(code, 0);
              socket.write(encodeWsFrame(0x8, p, { masked: true }));
              socket.end();
            }
            socket.destroy();
          },
        });
        parseFrames();
      } else {
        parseFrames();
      }
    });
    socket.on('error', reject);
  });
}

test('build-release.mjs includes src/deviceHealth.mjs in GATEWAY_BUNDLE_FILES', () => {
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/deviceHealth.mjs'));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/deviceHealthSampler.mjs'));
});

test('normalizeResetReason maps ESP-IDF names and numeric codes including brownout, pwr_glitch, and watchdogs', () => {
  assert.equal(normalizeResetReason('brownout', null), 'brownout');
  assert.equal(normalizeResetReason('ESP_RST_BROWNOUT', null), 'brownout');
  assert.equal(normalizeResetReason('', 9), 'brownout');
  assert.equal(normalizeResetReason('unknown', 14), 'pwr_glitch');
  assert.equal(normalizeResetReason('', 4), 'panic');
  assert.equal(normalizeResetReason('', 6), 'task_wdt');
  assert.equal(normalizeResetReason('', 1), 'poweron');
  assert.equal(normalizeResetReason('', 3), 'sw');
});

test('classifyHardwareHealthDiagnosis distinguishes power_brownout, firmware_crash, wifi_weak, battery_low, relay_unstable, and healthy', () => {
  const brownout = classifyHardwareHealthDiagnosis({
    wifiRssi: -52,
    batteryLevel: 18,
    batteryCharging: false,
    resetReason: 'brownout',
    otaChecks24h: 5,
  });
  assert.equal(brownout.code, 'power_brownout');
  assert.equal(brownout.status, 'critical');

  const crash = classifyHardwareHealthDiagnosis({
    wifiRssi: -55,
    batteryLevel: 90,
    batteryCharging: true,
    resetReason: 'task_wdt',
  });
  assert.equal(crash.code, 'firmware_crash');
  assert.equal(crash.status, 'critical');

  const weakWifi = classifyHardwareHealthDiagnosis({
    wifiRssi: -82,
    batteryLevel: 85,
    batteryCharging: true,
    resetReason: 'poweron',
    pingTimeouts24h: 3,
  });
  assert.equal(weakWifi.code, 'wifi_weak');
  assert.equal(weakWifi.status, 'warn');

  const weakByLoss = classifyHardwareHealthDiagnosis({
    wifiRssi: -64,
    batteryLevel: 85,
    batteryCharging: true,
    resetReason: 'poweron',
    pingLossPct: 40,
    pingTimeouts24h: 2,
  });
  assert.equal(weakByLoss.code, 'wifi_weak');

  const relayBad = classifyHardwareHealthDiagnosis({
    wifiRssi: -50,
    batteryLevel: 95,
    batteryCharging: true,
    resetReason: 'poweron',
    relayUpdateState: 'rolled_back',
  });
  assert.equal(relayBad.code, 'relay_unstable');

  const lowBat = classifyHardwareHealthDiagnosis({
    wifiRssi: -55,
    batteryLevel: 15,
    batteryCharging: false,
    resetReason: 'poweron',
  });
  assert.equal(lowBat.code, 'battery_low');

  const healthy = classifyHardwareHealthDiagnosis({
    wifiRssi: -52,
    batteryLevel: 92,
    batteryCharging: true,
    resetReason: 'poweron',
    pingLossPct: 0,
    pingTimeouts24h: 0,
    abnormalDisconnects24h: 0,
  });
  assert.equal(healthy.code, 'healthy');
  assert.equal(healthy.status, 'ok');
});

test('continuous listening polls every minute while idle but skips PTT, speech and busy states', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const device = { id: Symbol(), mcpSupported: true, conn: { readyState: 'open' }, listening: true, mode: 'auto' };
  const deviceHealth = createDeviceHealthStore();
  let calls = 0;
  const sampler = createDeviceHealthSampler({
    devices: new Map([[device.id, device]]), deviceHealth,
    getDeviceStatus: async () => ({ ok: true, status: { battery: { level: ++calls } } }),
  });
  t.after(() => sampler.stop());
  sampler.start();
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(deviceHealth.getSnapshot().batteryLevel, 1);
  Object.assign(device, { mode: 'realtime', asrSession: {}, asrDeferred: true, vad: { hasSpeech: () => false } });
  assert.equal(await sampler.sampleDevice(device), true);
  for (const busy of [
    { mode: 'manual' }, { vad: { hasSpeech: () => true } }, { asrDeferred: false },
    { activeTurnAbort: {} }, { _speakingNow: true }, { replyPlayback: {} },
    { capturingPhotoCount: 1 }, { sleepTransition: true }, { mcpSupported: false }, { conn: { readyState: 'closed' } },
  ]) {
    const saved = { ...device };
    Object.assign(device, busy);
    assert.equal(await sampler.sampleDevice(device), false);
    for (const key of Object.keys(busy)) device[key] = saved[key];
  }
  assert.equal(calls, 2);
});

test('health probes do not overlap and count failures with throttled, redacted warnings', async () => {
  const device = { id: Symbol(), mcpSupported: true, conn: { readyState: 'open' } };
  const pending = Promise.withResolvers();
  const warnings = [];
  let now = Date.now();
  let probe = () => pending.promise;
  const sampler = createDeviceHealthSampler({
    devices: new Map([[device.id, device]]), deviceHealth: createDeviceHealthStore(),
    getDeviceStatus: () => probe(), nowImpl: () => now, logger: { warn: message => warnings.push(message) },
  });
  const first = sampler.sampleDevice(device);
  const overlap = sampler.sampleDevice(device);
  pending.resolve({ ok: true, status: { battery: { level: 60 } } });
  assert.equal(await first, true);
  assert.equal(await overlap, false);
  const successAt = new Date(now).toISOString();
  probe = () => ({ ok: false, error: 'timeout: PRIVATE_FIXTURE' });
  assert.equal(await sampler.sampleDevice(device), false);
  assert.equal(await sampler.sampleDevice(device), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /timeout/i);
  now += 300_000;
  await sampler.sampleDevice(device);
  probe = () => { throw new Error('disconnected: PRIVATE_FIXTURE'); };
  assert.equal(await sampler.sampleDevice(device), false);
  assert.equal(warnings.length, 3);
  const stats = sampler.getStats();
  assert.deepEqual([stats.attempts, stats.successes, stats.failures], [5, 1, 4]);
  assert.equal(stats.lastAttemptAt, new Date(now).toISOString());
  assert.equal(stats.lastSuccessAt, successAt);
  assert.ok(stats.lastError);
  assert.doesNotMatch(JSON.stringify({ warnings, stats }), /PRIVATE_FIXTURE/);
});

test('rolling drain imports newer status and OTA samples once without regressing in-memory telemetry', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-drain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-12-30T12:00:00Z');
  const options = { logFile: path.join(dir, 'health.jsonl'), nowImpl: () => now };
  const draining = createDeviceHealthStore(options);
  draining.recordDeviceStatus({ battery: { level: 10 }, uptimeS: 10 });
  const active = createDeviceHealthStore(options);
  assert.equal(active.getSnapshot().batteryLevel, 10);
  now += 60_000;
  draining.recordDeviceStatus({ battery: { level: 80 }, uptimeS: 70 });
  assert.equal(active.getSnapshot().batteryLevel, 80);
  now += 300_000;
  draining.recordDeviceStatus({ battery: { level: 80 }, uptimeS: 370 });
  assert.equal(active.getSnapshot().uptimeS, 370);
  now += 60_000;
  draining.recordOtaCheck({ battery: { level: 90 } });
  now += 1_000;
  const disconnected = active.recordDisconnect({ code: 1000 });
  assert.equal(disconnected.batteryLevel, 90);
  assert.equal(disconnected.batteryAgeMs, 1_000);
  assert.equal(disconnected.updatedAt, disconnected.lastDisconnect.at);
  now += 1_000;
  draining.recordDeviceStatus({ battery: { level: 70 } });
  now += 1_000;
  active.recordDeviceStatus({ battery: { level: 80 }, uptimeS: 430 });
  now += 10_000;
  const latest = active.getSnapshot();
  assert.equal(latest.batteryLevel, 80);
  assert.equal(latest.uptimeS, 430);
  assert.equal(latest.counts24h.otaChecks, 1);
  now += 300_000;
  active.recordDeviceStatus({ uptimeS: 740 });
  assert.equal(draining.getSnapshot().batteryStale, true);
  now += 60_000;
  active.recordDeviceStatus({ battery: { level: 80 }, uptimeS: 800 });
  assert.equal(draining.getSnapshot().batteryAgeMs, 0);
});

test('disconnect and sparse replay never renew a stale battery or mask a real brownout', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-clock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-12-30T12:00:00Z');
  const options = { logFile: path.join(dir, 'health.jsonl'), nowImpl: () => now };
  const store = createDeviceHealthStore(options);
  assert.equal(store.getSnapshot().telemetryAgeMs, null);
  const initial = store.recordOtaCheck({ battery: { level: 5, charging: false, voltageMv: 3500 } });
  assert.equal(initial.diagnosis.code, 'battery_low');
  now += 300_000;
  assert.equal(store.getSnapshot().batteryStale, false);
  now += 1;
  const disconnected = store.recordDisconnect({ code: 1000 });
  assert.equal(disconnected.telemetryUpdatedAt, initial.updatedAt);
  assert.equal(disconnected.telemetryAgeMs, 300_001);
  assert.equal(disconnected.telemetryStale, true);
  assert.notEqual(disconnected.diagnosis.code, 'battery_low');
  store.recordOtaCheck({ battery: { level: -1 } });
  store.recordDeviceStatus({ uptimeS: 400 });
  for (const snapshot of [store.getSnapshot(), createDeviceHealthStore(options).getSnapshot()]) {
    assert.equal(snapshot.batteryUpdatedAt, initial.updatedAt);
    assert.equal(snapshot.batteryAgeMs, 300_001);
    assert.equal(snapshot.batteryStale, true);
    assert.equal(snapshot.telemetryAgeMs, 0);
    assert.equal(snapshot.telemetryStale, false);
    assert.notEqual(snapshot.diagnosis.code, 'power_brownout');
    assert.match(snapshot.diagnosis.summary, /电量快照已滞后 5 分钟.*5%.*3500.*待重新采样/);
  }
  assert.equal(store.recordDeviceStatus({ resetReason: 'brownout' }).diagnosis.code, 'power_brownout');
  assert.equal(store.recordDeviceStatus({ battery: { level: 60 } }).batteryStale, false);
});

test('planned rolling drains retain disconnect/reconnect evidence without inflating unexpected relay failures', () => {
  const deviceId = 'stackchan-test';
  let now = Date.parse('2026-12-30T00:00:00Z');
  const store = createDeviceHealthStore({ nowImpl: () => now });
  for (const reason of ['Rolling update drain', 'rolling_drain', 'Rolling update drain', 'Rolling update drain']) {
    store.recordDisconnect({ deviceId, code: 1001, reason, initiator: 'local_shutdown' });
    now += 1_000;
    store.recordConnect({ deviceId });
    now += 60_000;
  }
  const planned = store.getSnapshot();
  assert.equal(planned.lastDisconnect.bucket, 'rolling_update');
  assert.ok(planned.recentEvents.some((event) => event.bucket === 'rolling_update'));
  assert.equal(planned.reconnects24h, 4);
  assert.equal(planned.counts24h.relayShutdowns, 0);
  assert.notEqual(planned.diagnosis.code, 'relay_unstable');
  for (const relayUpdateState of ['rolled_back', 'failed']) {
    assert.equal(store.getSnapshot({ relayUpdateState }).diagnosis.code, 'relay_unstable');
  }
  for (let i = 0; i < 3; i += 1) {
    store.recordDisconnect({ deviceId, code: 1001, reason: 'Server shutting down', initiator: 'local_shutdown' });
  }
  const unexpected = store.getSnapshot();
  assert.equal(unexpected.counts24h.relayShutdowns, 3);
  assert.equal(unexpected.diagnosis.code, 'relay_unstable');
});

test('createDeviceHealthStore persists OTA, MCP status, and WS disconnects across restarts and computes 24h counters', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-health-store-'));
  const logFile = path.join(tmpDir, 'stackchan-device-health.jsonl');
  try {
    let clock = Date.parse('2026-12-30T00:00:00.000Z');
    const store1 = createDeviceHealthStore({ logFile, nowImpl: () => clock });
    store1.recordOtaCheck({
      deviceId: 'dc:b4:d9:77:28:7c',
      firmwareVersion: '1.6.2.15',
      rssi: -79,
      channel: 6,
      ssid: 'HomeWiFi',
      ip: '192.168.31.81',
      battery: { level: 74, charging: false, discharging: true },
      resetReason: 'brownout',
      resetReasonCode: 9,
      uptimeS: 4,
      freeHeap: 148000,
      minFreeHeap: 112000,
    });
    clock += 10_000;
    store1.recordDisconnect({ deviceId: 'dc:b4:d9:77:28:7c', code: 1001, reason: 'Ping timeout' });
    clock += 5_000;
    store1.recordDisconnect({ deviceId: 'dc:b4:d9:77:28:7c', code: 1006, reason: '' });
    clock += 5_000;
    store1.recordDisconnect({ deviceId: 'dc:b4:d9:77:28:7c', code: 1000, reason: 'sleep', isSleep: true });

    const snap1 = store1.getSnapshot();
    assert.equal(snap1.wifiRssi, -79);
    assert.equal(snap1.wifiChannel, 6);
    assert.equal(snap1.batteryLevel, 74);
    assert.equal(snap1.batteryCharging, false);
    assert.equal(snap1.batteryDischarging, true);
    assert.equal(snap1.resetReason, 'brownout');
    assert.equal(snap1.resetReasonCode, 9);
    assert.equal(snap1.counts24h.otaChecks, 1);
    assert.equal(snap1.counts24h.pingTimeouts, 1);
    assert.equal(snap1.counts24h.abnormalDisconnects, 1);
    assert.equal(snap1.counts24h.normalDisconnects, 1);
    assert.equal(snap1.diagnosis.code, 'power_brownout');

    // Reload from disk in a fresh store (simulates supervisor hot-update restart)
    const store2 = createDeviceHealthStore({ logFile, nowImpl: () => clock + 1000 });
    const snap2 = store2.getSnapshot();
    assert.equal(snap2.wifiRssi, -79);
    assert.equal(snap2.resetReason, 'brownout');
    assert.equal(snap2.batteryLevel, 74);
    assert.equal(snap2.counts24h.otaChecks, 1);
    assert.equal(snap2.counts24h.pingTimeouts, 1);
    assert.equal(snap2.counts24h.abnormalDisconnects, 1);
    assert.equal(snap2.diagnosis.code, 'power_brownout');

    // Cross-child 1012 Service Restart disconnect + reconnect duration tracking
    clock += 2_000;
    store1.recordDisconnect({ deviceId: 'dc:b4:d9:77:28:7c', code: 1012, reason: 'Gateway restarting' });
    clock += 1_500;
    const snap3 = store2.recordConnect({ deviceId: 'dc:b4:d9:77:28:7c' });
    assert.equal(snap3.counts24h.relayShutdowns, 1);
    assert.equal(snap3.lastDisconnect.code, 1012);
    assert.equal(snap3.lastDisconnect.bucket, 'relay_shutdown');
    assert.equal(snap3.reconnects24h, 1);
    assert.equal(snap3.lastDisconnectDurationMs, 2_500);
    const store3 = createDeviceHealthStore({ logFile, nowImpl: () => clock + 2_000 });
    const snapReloaded = store3.getSnapshot();
    assert.equal(snapReloaded.counts24h.relayShutdowns, 1);
    assert.equal(snapReloaded.reconnects24h, 1);
    assert.equal(snapReloaded.lastDisconnectDurationMs, 2_500);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('gateway projects existing OTA, MCP health and WS disconnects to diagnostics and Stage', async () => {
  const gw = createStackChanGateway({
    port: 0,
    lanPresenceProbe: false,
    downlinkPacing: false,
    healthProbeInitialDelayMs: 25,
    healthProbeIntervalMs: 60_000,
    logger: { info() {}, warn() {}, error() {}, log() {}, debug() {} },
  });
  const addr = await gw.start();
  const stage = await connectWsClient({ port: addr.port, path: '/stage/ws' });
  try {
    // 1. POST /xiaozhi/ota/ with Board::GetSystemInfoJson() including RSSI, battery, esp_reset_reason
    const otaBody = JSON.stringify({
      version: 2,
      minimum_free_heap_size: '120000',
      application: { version: '1.6.2.15' },
      system: { reset_reason: 'brownout', reset_reason_code: 9, uptime_s: 3, free_heap: 165000, min_free_heap: 120000 },
      battery: { level: 19, charging: false, discharging: true },
      board: { ssid: 'Office24G', rssi: -78, channel: 11, ip: '192.168.31.81', mac: 'dc:b4:d9:77:28:7c' },
    });
    const otaStatus = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: addr.port,
        path: '/xiaozhi/ota/',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(otaBody),
          'Device-Id': 'dc:b4:d9:77:28:7c',
        },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end(otaBody);
    });
    assert.equal(otaStatus, 200);

    const afterOta = gw.getDiagnostics().hardwareHealth;
    assert.equal(afterOta.wifiRssi, -78);
    assert.equal(afterOta.wifiChannel, 11);
    assert.equal(afterOta.batteryLevel, 19);
    assert.equal(afterOta.resetReason, 'brownout');
    assert.equal(afterOta.counts24h.otaChecks, 1);
    assert.equal(afterOta.diagnosis.code, 'power_brownout');

    // 2. Connect WS with MCP support and answer self.get_device_status -> live snapshot updates RSSI/battery/uptime
    const dev = await connectWsClient({ port: addr.port, path: '/ws?deviceId=dc:b4:d9:77:28:7c' });
    const stageOta = await stage.waitForJson((msg) => msg.type === 'stage.hardware' && msg.hardware.wifiRssi === -78);
    assert.equal(stageOta.hardware.connectionState, 'online');
    assert.equal(stageOta.hardware.wifiUpdatedAt, afterOta.wifiUpdatedAt);
    dev.sendJson({
      type: 'hello',
      version: 1,
      features: { mcp: true },
      audio_params: { format: 'pcm', sample_rate: 16000, channels: 1 },
    });
    await dev.waitForJson((m) => m.type === 'hello');
    const statusReq = await dev.waitForJson(
      (m) => m.type === 'mcp' && m.payload?.method === 'tools/call' && m.payload?.params?.name === 'self.get_device_status',
      3000,
    );
    dev.sendJson({
      type: 'mcp',
      payload: {
        jsonrpc: '2.0',
        id: statusReq.payload.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              battery: { level: 82, charging: true, discharging: false },
              network: { type: 'wifi', ssid: 'Office24G', signal: 'strong', rssi: -54, channel: 11 },
              system: { reset_reason: 'poweron', reset_reason_code: 1, uptime_s: 120, free_heap: 170000, min_free_heap: 130000 },
            }),
          }],
        },
      },
    });
    const stageMcp = await stage.waitForJson((msg) => msg.type === 'stage.hardware' && msg.hardware.wifiRssi === -54);
    const afterMcp = gw.getDiagnostics().hardwareHealth;
    assert.equal(afterMcp.wifiRssi, -54);
    assert.equal(afterMcp.batteryLevel, 82);
    assert.equal(afterMcp.batteryCharging, true);
    assert.equal(afterMcp.resetReason, 'poweron');
    assert.equal(afterMcp.uptimeS, 120);
    assert.equal(afterMcp.diagnosis.code, 'healthy');
    assert.equal(stageMcp.hardware.wifiUpdatedAt, afterMcp.wifiUpdatedAt);

    // 3. Abrupt TCP drop without close frame -> counted as abnormalDisconnects
    dev.socket.destroy();
    await stage.waitForJson((msg) => msg.type === 'stage.hardware' && msg.hardware.connectionState === 'reconnecting');
    const afterDrop = gw.getDiagnostics().hardwareHealth;
    assert.equal(afterDrop.counts24h.abnormalDisconnects, 1);
  } finally {
    stage.socket.destroy();
    await gw.stop();
  }
});

test('Critic R1 regression: offline powered-off LAN ping failures never poison lanPingLossPct=100% or trap reconnected healthy devices in wifi_weak', () => {
  let clock = Date.parse('2026-12-30T00:00:00.000Z');
  const store = createDeviceHealthStore({ nowImpl: () => clock });
  store.recordOtaCheck({
    deviceId: 'dc:b4:d9:77:28:7c',
    rssi: -50,
    channel: 6,
    battery: { level: 92, charging: true, discharging: false },
    resetReason: 'poweron',
    resetReasonCode: 1,
  });
  assert.equal(store.getSnapshot().diagnosis.code, 'healthy');

  // Device powers off cleanly -> 3 offline pings fail (100% unreachable != Wi-Fi packet loss)
  clock += 30_000;
  store.recordLanPing({ ok: false, rttMs: null });
  store.recordLanPing({ ok: false, rttMs: null });
  store.recordLanPing({ ok: false, rttMs: null });
  const whilePoweredOff = store.getSnapshot();
  assert.equal(whilePoweredOff.lanPingLossPct, null);
  assert.equal(whilePoweredOff.diagnosis.code, 'healthy');

  // Device wakes with strong Wi-Fi and reconnects -> stays healthy with null loss
  clock += 30_000;
  store.resetLanPing();
  store.recordDeviceStatus({ rssi: -51, battery: { level: 95, charging: true }, resetReason: 'poweron' });
  const afterReconnect = store.getSnapshot();
  assert.equal(afterReconnect.lanPingLossPct, null);
  assert.equal(afterReconnect.diagnosis.code, 'healthy');

  // Contrast: reachable device with partial packet loss (2 ok, 2 fail = 50% loss) IS flagged wifi_weak
  store.recordLanPing({ ok: true, rttMs: 12 });
  store.recordLanPing({ ok: false, rttMs: null });
  store.recordLanPing({ ok: true, rttMs: 28 });
  store.recordLanPing({ ok: false, rttMs: null });
  const partialLoss = store.getSnapshot();
  assert.equal(partialLoss.lanPingLossPct, 50);
  assert.equal(partialLoss.diagnosis.code, 'wifi_weak');

  // Reconnecting clears stale partial loss immediately
  store.resetLanPing();
  const cleared = store.getSnapshot();
  assert.equal(cleared.lanPingLossPct, null);
  assert.equal(cleared.diagnosis.code, 'healthy');
});

test('Critic R1 regression: 1,440 60s device_status polls over 24h do not thrash compaction or truncate earlier 24h ota_check/disconnect counters across restart', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-health-24h-'));
  const logFile = path.join(tmpDir, 'stackchan-device-health.jsonl');
  try {
    let clock = Date.parse('2026-12-30T00:00:00.000Z');
    const store1 = createDeviceHealthStore({ logFile, nowImpl: () => clock });
    for (let i = 0; i < 20; i += 1) {
      clock += 1000;
      store1.recordOtaCheck({ deviceId: 'dc:b4:d9:77:28:7c', rssi: -60, resetReason: 'poweron' });
    }
    for (let i = 0; i < 100; i += 1) {
      clock += 1000;
      store1.recordDisconnect({ deviceId: 'dc:b4:d9:77:28:7c', code: 1006, reason: '' });
    }
    // Simulate 1,400 60-second device_status polls (~23.3 hours, all within the 24h window)
    for (let i = 0; i < 1400; i += 1) {
      clock += 60_000;
      store1.recordDeviceStatus({
        deviceId: 'dc:b4:d9:77:28:7c',
        rssi: -58,
        battery: { level: 88, charging: true, discharging: false },
        resetReason: 'poweron',
        uptimeS: 60 * (i + 1),
      });
    }

    const beforeRestart = store1.getSnapshot();
    assert.equal(beforeRestart.counts24h.otaChecks, 20);
    assert.equal(beforeRestart.counts24h.abnormalDisconnects, 100);
    const persistedLines = fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).length;
    assert.equal(persistedLines, 120 + 1400 / 5, 'one steady status every five minutes plus OTA/disconnects');

    // Reload from disk in fresh store (simulates gateway restart) -> zero counter loss
    const store2 = createDeviceHealthStore({ logFile, nowImpl: () => clock + 1000 });
    const afterRestart = store2.getSnapshot();
    assert.equal(afterRestart.counts24h.otaChecks, 20);
    assert.equal(afterRestart.counts24h.abnormalDisconnects, 100);
    assert.equal(afterRestart.wifiRssi, -58);
    assert.equal(afterRestart.batteryLevel, 88);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AXP2101 reset causes decode every defined bit and distinguish zero from invalid data', () => {
  const { decodeAxp2101ResetCauses } = healthFields;
  assert.deepEqual(decodeAxp2101ResetCauses({ powerOnStatus: '0xff', powerOffStatus: 255 }), {
    powerOn: ['poweron_key', 'irq_pin', 'vbus_insert', 'bat_charge', 'bat_insert', 'en_mode'],
    powerOff: ['poweroff_key_long', 'sw_poweroff', 'vsys_uvlo', 'bat_over_discharge', 'dcdc_ovp_uvp', 'die_over_temp', 'en_low', 'vbus_drop_or_reset'],
  });
  assert.deepEqual(decodeAxp2101ResetCauses({ powerOnStatus: 0, powerOffStatus: '0x100' }), {
    powerOn: [], powerOff: null,
  });
  assert.equal(decodeAxp2101ResetCauses({ powerOnStatus: true, powerOffStatus: 4.5 }), null);
});

test('AXP2101 telemetry from OTA and MCP survives replay and enriches power diagnoses', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-pmic-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const logFile = path.join(tmpDir, 'health.jsonl');
  let now = Date.UTC(2026, 11, 30);
  const options = { logFile, nowImpl: () => now };
  const store = createDeviceHealthStore(options);
  const device = { deviceId: 'sc-test' };
  const ota = extractOtaSystemInfo({
    application: { version: 'test-build' },
    system: { reset_reason: 'poweron', uptime_s: 4, pmic_pwron_status: '0x04' },
    battery: { level: 64, pmic_pwron_status: 1, pmic_pwroff_status: '0x84' },
  }, device);
  assert.equal(ota.pmicPowerOnStatus, 4);
  assert.equal(ota.pmicPowerOffStatus, 132);
  const first = store.recordOtaCheck(ota);
  assert.match(first.diagnosis.summary, /复位 poweron.*vbus_insert.*vsys_uvlo, vbus_drop_or_reset/);
  assert.equal(first.battery.level, 64);

  for (let i = 0; i < 2; i += 1) {
    now += 60_000;
    store.recordOtaCheck(ota);
  }
  const mcp = extractMcpDeviceStatus({
    system: { uptimeS: 5, pmicPowerOnStatus: 256, pmicPowerOffStatus: 2 },
    battery: { level: 64, pmicPowerOnStatus: 4 },
  }, device);
  assert.equal(mcp.pmicPowerOnStatus, 4);
  assert.equal(mcp.pmicPowerOffStatus, 2);
  store.recordDeviceStatus(mcp);
  now += 1_000;
  store.recordDeviceStatus(extractMcpDeviceStatus({ system: { uptimeS: 6, pmicPowerOffStatus: '0x04' } }, device));
  const replay = createDeviceHealthStore(options).getSnapshot();
  assert.equal(replay.pmicPowerOffStatus, 4);
  assert.equal(replay.pmicPowerOnStatus, 4);
  assert.equal(replay.diagnosis.code, 'power_reboot_loop');
  assert.match(replay.diagnosis.summary, /vbus_insert.*vsys_uvlo/);

  const legacy = extractMcpDeviceStatus({ system: { resetReason: 'poweron', uptimeS: 1 }, battery: { level: 64 } }, device);
  assert.ok(!Object.hasOwn(legacy, 'pmicPowerOnStatus'));
  const laterBoot = store.recordDeviceStatus(legacy);
  assert.ok(!Object.hasOwn(laterBoot, 'pmicPowerOffStatus'));
  assert.doesNotMatch(laterBoot.diagnosis.summary, /AXP2101/);
  assert.equal(classifyHardwareHealthDiagnosis({ resetReason: 'poweron' }).summary, '复位 poweron');
});

test('power telemetry accepts both wire spellings, records VBUS transitions, and reloads millivolts', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-power-health-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const logFile = path.join(tmpDir, 'health.jsonl');
  const store = createDeviceHealthStore({ logFile });
  const level = 100;
  const ota = extractOtaSystemInfo({
    application: { version: '1.6.2.25' },
    battery: { level, charging: false, discharging: false, vbus_good: true, voltage_mv: 4210 },
  });
  assert.deepEqual(store.recordOtaCheck(ota).battery, {
    level, charging: false, discharging: false, vbusGood: true, voltageMv: 4210,
  });
  const mcp = extractMcpDeviceStatus({ battery: { level, charging: false, discharging: false, vbusGood: true, voltageMv: 4210 } });
  store.recordDeviceStatus(mcp);
  const off = store.recordDeviceStatus({ battery: { ...mcp.battery, vbusGood: false, voltageMv: 4205 } });
  assert.equal(off.battery.vbusGood, false);
  assert.equal(off.battery.voltageMv, 4205);
  assert.match(off.diagnosis.summary, /外接 5V.*充电头/);

  const log = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(log.length, 3);
  assert.deepEqual(log.at(-1).battery, off.battery);
  assert.deepEqual(createDeviceHealthStore({ logFile }).getSnapshot().battery, off.battery);

  const invalid = store.recordDeviceStatus({ battery: { level, vbus_good: 'false', voltage_mv: 5001 } });
  assert.equal(invalid.battery.vbusGood, null);
  assert.equal(invalid.battery.voltageMv, null);
  assert.doesNotMatch(invalid.diagnosis.summary, /外接 5V/);
  const legacy = store.recordDeviceStatus({ battery: { level, charging: false, discharging: true } });
  assert.match(legacy.diagnosis.summary, /外接 5V/);
  const pluggedIn = store.recordDeviceStatus({ battery: { level, charging: false, discharging: true, vbus_good: true } });
  assert.doesNotMatch(pluggedIn.diagnosis.summary, /外接 5V/);
});

test('omitted and malformed battery samples preserve the same-scope reading through JSONL replay', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-sparse-battery-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const logFile = path.join(tmpDir, 'health.jsonl');
  let now = Date.parse('2026-12-30T12:00:00Z');
  const options = { logFile, nowImpl: () => now };
  const store = createDeviceHealthStore(options);
  const battery = { level: 99, charging: false, discharging: true, vbusGood: false, voltageMv: 4180 };
  const deviceId = 'desk';
  store.recordOtaCheck({ deviceId, firmwareVersion: '1', battery });

  const sparseSamples = [
    () => store.recordOtaCheck(extractOtaSystemInfo({ application: { version: '1' } }, { deviceId })),
    () => store.recordDeviceStatus(extractMcpDeviceStatus({ network: { rssi: -50 } }, { deviceId })),
    () => store.recordDeviceStatus({ deviceId, rssi: -54, battery: { level: [], charging: 'true', vbusGood: 0 } }),
  ];
  for (const record of sparseSamples) {
    now += 1_000;
    const snapshot = record();
    assert.deepEqual(snapshot.battery, battery);
    assert.equal(snapshot.batteryLevel, battery.level);
    assert.equal(snapshot.batteryCharging, battery.charging);
    assert.equal(snapshot.batteryDischarging, battery.discharging);
    assert.equal(snapshot.diagnosis.code, 'external_power_lost_at_full_charge');
  }
  const entries = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(entries.length, 4);
  for (const event of entries) assert.deepEqual(event.battery, battery);

  // Old logs can already contain battery: null for health-only samples.
  now += 1_000;
  fs.appendFileSync(logFile, `${JSON.stringify({ kind: 'device_status', deviceId, ts: now, battery: null })}\n`);
  const reloaded = createDeviceHealthStore(options);
  assert.deepEqual(reloaded.getSnapshot().battery, battery);
  assert.equal(reloaded.getSnapshot().diagnosis.code, 'external_power_lost_at_full_charge');

  now += 1_000;
  const partial = reloaded.recordDeviceStatus({ deviceId, battery: { vbusGood: true } });
  assert.equal(partial.battery.level, partial.batteryLevel);
  assert.equal(partial.battery.charging, partial.batteryCharging);
  assert.equal(partial.battery.discharging, partial.batteryDischarging);
  assert.equal(partial.battery.vbusGood, true);
  assert.equal(partial.battery.voltageMv, null);
  assert.notEqual(partial.diagnosis.code, 'external_power_lost_at_full_charge');

  now += 1_000;
  const updated = reloaded.recordOtaCheck({ deviceId, firmwareVersion: '2' });
  assert.equal(updated.battery, null);
  assert.equal(updated.batteryAgeMs, null);
  assert.equal(updated.batteryStale, false);
  assert.equal(updated.batteryLevel, null);
  reloaded.recordOtaCheck({ deviceId, firmwareVersion: '2', battery });
  const other = reloaded.recordDeviceStatus({ deviceId: 'other', rssi: -45 });
  assert.equal(other.battery, null);
  assert.equal(other.batteryDischarging, null);
  assert.equal(createDeviceHealthStore(options).getSnapshot().battery, null);
});

test('JSONL compaction retains the last valid battery from a legacy sparse status log', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-battery-compaction-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const logFile = path.join(tmpDir, 'health.jsonl');
  const now = Date.parse('2026-12-30T12:00:00Z');
  const options = { logFile, nowImpl: () => now };
  const battery = { level: 99, charging: false, discharging: true, vbusGood: false, voltageMv: 4180 };
  fs.writeFileSync(logFile, [
    JSON.stringify({ ts: now - 2_000, kind: 'device_status', deviceId: 'desk', battery }),
    ...Array(1500).fill('{}'),
    JSON.stringify({ ts: now - 1_000, kind: 'device_status', deviceId: 'desk', battery: null }),
    '',
  ].join('\n'));
  const store = createDeviceHealthStore(options);
  assert.deepEqual(store.getSnapshot().battery, battery);
  store.recordDisconnect({ deviceId: 'desk', code: 1000 });
  assert.equal(fs.readFileSync(logFile, 'utf8').trim().split('\n').length, 2);
  assert.deepEqual(createDeviceHealthStore(options).getSnapshot().battery, battery);
  assert.equal(createDeviceHealthStore(options).getSnapshot().batteryAgeMs, 2_000);
});

test('active reboot bursts require the current device and firmware and decay after 60 minutes', () => {
  const minute = 60_000;
  let clock = Date.parse('2026-12-30T12:00:00Z');
  const store = createDeviceHealthStore({ nowImpl: () => clock });
  const boot = { deviceId: 'desk', resetReason: 'poweron', uptimeS: 4, rssi: -50 };
  for (let i = 0; i < 3; i += 1) {
    store.recordOtaCheck({ ...boot, firmwareVersion: 'old' });
    clock += minute;
  }
  const updated = store.recordOtaCheck({ ...boot, firmwareVersion: 'new', uptimeS: 1800 });
  assert.equal(updated.counts24h.powerResetBurst10m, 3);
  assert.equal(updated.recentPowerResetBurst10m, 0);
  assert.equal(updated.diagnosis.code, 'healthy');

  clock += minute;
  store.recordOtaCheck({ ...boot, deviceId: 'other', firmwareVersion: 'new' });
  clock += minute;
  store.recordOtaCheck({ ...boot });
  clock += minute;
  store.recordOtaCheck({ ...boot, firmwareVersion: 'new', resetReason: 'brownout' });
  clock += minute;
  assert.equal(store.recordOtaCheck({ ...boot, firmwareVersion: 'new' }).recentPowerResetBurst10m, 2);
  clock += minute;
  const active = store.recordOtaCheck({ ...boot, firmwareVersion: 'new' });
  assert.equal(active.recentPowerResetBurst10m, 3);
  assert.equal(active.diagnosis.code, 'power_reboot_loop');
  assert.match(active.diagnosis.summary, /当前固件.*最近 60 分钟/);

  clock += 60 * minute;
  assert.equal(store.getSnapshot().recentPowerResetBurst10m, 1);
  clock += 1;
  const expired = store.getSnapshot();
  assert.equal(expired.recentPowerResetBurst10m, 0);
  assert.ok(expired.counts24h.powerResetBurst10m >= 3);
  assert.equal(expired.diagnosis.code, 'healthy');
});

test('deviceHealth never misdiagnoses strong-RSSI poweron reset bursts or TCP drops as wifi_weak (#1315)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-health-1315-'));
  const logFile = path.join(tmpDir, 'stackchan-device-health.jsonl');
  try {
    // 1. Exact 2026-12-30 incident replay: RSSI -49..-53 dBm, 3x poweron (uptimeS=4) within 60s + 3x 1006 remote_eof
    let clock = Date.parse('2026-12-30T10:12:51.000Z');
    const store = createDeviceHealthStore({ logFile, nowImpl: () => clock });
    const rssis = [-49, -51, -53];
    const offsetsMs = [0, 35_000, 60_000];
    for (let i = 0; i < 3; i += 1) {
      clock = Date.parse('2026-12-30T10:12:51.000Z') + offsetsMs[i];
      store.recordOtaCheck({
        deviceId: 'dc:b4:d9:77:28:7c',
        firmwareVersion: '1.6.2.25',
        rssi: rssis[i],
        channel: 6,
        resetReason: 'poweron',
        resetReasonCode: 1,
        uptimeS: 4,
      });
      clock += 2_000;
      store.recordDisconnect({
        deviceId: 'dc:b4:d9:77:28:7c',
        code: 1006,
        reason: '',
        initiator: 'remote_eof',
      });
    }

    const immediate = store.getSnapshot();
    assert.equal(immediate.counts24h.powerResets, 3);
    assert.equal(immediate.counts24h.powerResetBurst10m, 3);
    assert.equal(immediate.counts24h.abnormalDisconnects, 3);
    assert.equal(immediate.lastDisconnect?.initiator, 'remote_eof');
    assert.equal(immediate.diagnosis.code, 'power_reboot_loop');
    assert.notEqual(immediate.diagnosis.code, 'wifi_weak');
    assert.equal(immediate.diagnosis.label.includes('Wi-Fi 弱信号'), false);
    assert.match(immediate.diagnosis.summary, /供电|底座/);

    // 30 minutes later (and across disk reload), sliding 10m burst still attributes power_reboot_loop (never flips to wifi_weak)
    clock += 30 * 60 * 1000;
    const reloaded = createDeviceHealthStore({ logFile, nowImpl: () => clock }).getSnapshot();
    assert.equal(reloaded.diagnosis.code, 'power_reboot_loop');
    assert.equal(reloaded.lastDisconnect?.initiator, 'remote_eof');

    // 2. Strong Wi-Fi (-50 dBm and -65 dBm boundary) + 0% LAN ping loss + frequent TCP drops without power reset burst -> tcp_drop_strong_wifi
    const strongDrop50 = classifyHardwareHealthDiagnosis({
      wifiRssi: -50,
      pingLossPct: 0,
      resetReason: 'poweron',
      abnormalDisconnects24h: 3,
      lastDisconnectInitiator: 'tcp_error',
    });
    assert.equal(strongDrop50.code, 'tcp_drop_strong_wifi');
    assert.notEqual(strongDrop50.code, 'wifi_weak');
    assert.match(strongDrop50.summary, /信号正常/);
    assert.match(strongDrop50.summary, /tcp_error/);

    const strongDropBoundary = classifyHardwareHealthDiagnosis({
      wifiRssi: -65,
      pingLossPct: 0,
      resetReason: 'poweron',
      pingTimeouts24h: 2,
      lastDisconnectInitiator: 'local_ping_timeout',
    });
    assert.equal(strongDropBoundary.code, 'tcp_drop_strong_wifi');

    // 3. Single normal poweron boot (uptimeS=4) with strong RSSI stays healthy
    const singleBootStore = createDeviceHealthStore({ nowImpl: () => clock });
    singleBootStore.recordOtaCheck({ deviceId: 'dc:b4:d9:77:28:7c', rssi: -52, resetReason: 'poweron', resetReasonCode: 1, uptimeS: 4 });
    assert.equal(singleBootStore.getSnapshot().diagnosis.code, 'healthy');

    // 4. Genuine weak RSSI (-80 dBm) and high LAN ping loss still diagnose wifi_weak
    assert.equal(classifyHardwareHealthDiagnosis({ wifiRssi: -80, abnormalDisconnects24h: 3 }).code, 'wifi_weak');
    assert.equal(classifyHardwareHealthDiagnosis({ wifiRssi: -52, pingLossPct: 35, abnormalDisconnects24h: 3 }).code, 'wifi_weak');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
