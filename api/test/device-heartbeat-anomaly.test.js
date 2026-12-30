'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('../src/lib/memoryStore');
const { recordDeviceHeartbeat } = require('../src/lib/deviceRegistry');

test('StackChan heartbeat emits deduplicated updateStatus anomalies, skips unchanged repeats, and auto-resolves if supported', async () => {
  const store = new MemoryStore();
  const resolvedCalls = [];
  let recordCalls = 0;
  const origRecord = store.recordAnomaly.bind(store);
  store.recordAnomaly = async (input, now) => {
    recordCalls += 1;
    return origRecord(input, now);
  };
  store.resolveAnomaly = async (input, now) => {
    resolvedCalls.push({ input, now });
  };

  const t0 = Date.parse('2026-12-28T10:00:00.000Z');
  const rolledBack = {
    state: 'rolled_back',
    currentSha: '1'.repeat(64),
    failedSha: '2'.repeat(64),
    lastError: 'New release crashed within 10000ms; rolled back',
    lastCheckedAt: '2026-12-28T09:59:50.000Z',
    lastUpdatedAt: '2026-12-28T08:00:00.000Z',
  };

  // 1. First rolled_back heartbeat records anomaly
  const hb1 = await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      updateStatus: rolledBack,
    },
  });
  assert.equal(hb1.ok, true);
  assert.equal(hb1.device.updateStatus.state, 'rolled_back');
  assert.equal(hb1.device.updateStatus.failedSha, '2'.repeat(64));
  assert.equal(recordCalls, 1);

  let anomalies = await store.listAnomalies();
  assert.equal(anomalies.length, 1);
  assert.equal(anomalies[0].category, 'host_upgrade_issue');
  assert.equal(anomalies[0].hostId, 'home-dell-7400');
  assert.match(anomalies[0].sample, /22222222/);
  assert.match(anomalies[0].sample, /crashed/);

  // 2. Identical 5s heartbeat skips redundant anomaly persistence
  const hb2 = await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0 + 5000,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      updateStatus: rolledBack,
    },
  });
  assert.equal(hb2.ok, true);
  assert.equal(recordCalls, 1);
  assert.equal((await store.listAnomalies()).length, 1);

  // 3. New failedSha within same hour updates deduplicated anomaly in-place
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0 + 10000,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      updateStatus: { ...rolledBack, failedSha: '3'.repeat(64) },
    },
  });
  assert.equal(recordCalls, 2);
  anomalies = await store.listAnomalies();
  assert.equal(anomalies.length, 1);
  assert.equal(anomalies[0].occurrences, 2);
  assert.match(anomalies[0].sample, /33333333/);

  // 4. Healthy up_to_date heartbeat auto-resolves if store supports resolveAnomaly
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0 + 20000,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      updateStatus: { state: 'up_to_date', currentSha: '4'.repeat(64), failedSha: '', lastError: '' },
    },
  });
  assert.equal(resolvedCalls.length, 1);
  assert.equal(resolvedCalls[0].input.signalKey, 'stackchan_update_rolled_back:stackchan-dell-7400');

  // 5. state === 'error' with empty lastError does NOT emit; non-empty lastError DOES emit
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0 + 30000,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      updateStatus: { state: 'error', lastError: '' },
    },
  });
  assert.equal(recordCalls, 2);

  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0 + 35000,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      updateStatus: { state: 'error', failedSha: '5'.repeat(64), lastError: 'SHA mismatch' },
    },
  });
  assert.equal(recordCalls, 3);
  anomalies = await store.listAnomalies();
  assert.equal(anomalies.length, 2);
  assert.ok(anomalies.some((a) => /SHA mismatch/.test(a.sample)));
});

test('StackChan heartbeat emits deduplicated ASR degraded anomaly at >=3 consecutive failures and resolves on recovery', async () => {
  const store = new MemoryStore();
  const resolvedCalls = [];
  let recordCalls = 0;
  const origRecord = store.recordAnomaly.bind(store);
  store.recordAnomaly = async (input, now) => {
    recordCalls += 1;
    return origRecord(input, now);
  };
  store.resolveAnomaly = async (input, now) => {
    resolvedCalls.push({ input, now });
  };

  const t0 = Date.parse('2026-12-28T11:00:00.000Z');

  // Below threshold (2 consecutive failures) -> no anomaly
  const hb1 = await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      audioFrontend: { denoiseAvailable: true, denoiseBackend: 'rnnoise', vadAvailable: true, vadBackend: 'silero', highpassHz: 80 },
      asrHealth: {
        total: 5, ok: 3, failed: 2, consecutiveFailures: 2,
        lastProvider: 'volcengine', lastError: 'ws_timeout', lastFailedAt: '2026-12-28T10:59:55.000Z',
      },
    },
  });
  assert.equal(hb1.ok, true);
  assert.equal(hb1.device.asrHealth.consecutiveFailures, 2);
  assert.equal(hb1.device.diagnostics.audioFrontend.vadBackend, 'silero');
  assert.equal(recordCalls, 0);

  // At threshold (3 consecutive failures) -> emits silent_degradation
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0 + 5000,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      asrHealth: {
        total: 6, ok: 3, failed: 3, consecutiveFailures: 3,
        lastProvider: 'volcengine', lastError: 'ws_timeout', lastFailedAt: '2026-12-28T11:00:04.000Z',
      },
    },
  });
  assert.equal(recordCalls, 1);
  let anomalies = await store.listAnomalies();
  assert.equal(anomalies.length, 1);
  assert.equal(anomalies[0].category, 'silent_degradation');
  assert.equal(anomalies[0].severity, 'warning');
  assert.match(anomalies[0].sample, /volcengine/);
  assert.match(anomalies[0].sample, /ws_timeout/);

  // Repeated unchanged heartbeat -> skipped
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0 + 10000,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      asrHealth: {
        total: 6, ok: 3, failed: 3, consecutiveFailures: 3,
        lastProvider: 'volcengine', lastError: 'ws_timeout', lastFailedAt: '2026-12-28T11:00:04.000Z',
      },
    },
  });
  assert.equal(recordCalls, 1);

  // Escalating to 4 consecutive failures -> deduplicated into same anomaly record
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0 + 15000,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      asrHealth: {
        total: 7, ok: 3, failed: 4, consecutiveFailures: 4,
        lastProvider: 'azure', lastError: 'http_503', lastFailedAt: '2026-12-28T11:00:14.000Z',
      },
    },
  });
  assert.equal(recordCalls, 2);
  anomalies = await store.listAnomalies();
  assert.equal(anomalies.length, 1);
  assert.equal(anomalies[0].occurrences, 2);
  assert.match(anomalies[0].sample, /http_503/);

  // Recovery (consecutiveFailures === 0 && ok > 0) -> auto-resolves if supported
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0 + 20000,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      asrHealth: {
        total: 8, ok: 4, failed: 4, consecutiveFailures: 0,
        lastProvider: 'volcengine', lastError: '', lastFailedAt: '',
      },
    },
  });
  assert.equal(resolvedCalls.length, 1);
  assert.equal(resolvedCalls[0].input.signalKey, 'stackchan_asr_degraded:stackchan-dell-7400');
});

test('device heartbeat succeeds even if anomaly persistence throws', async () => {
  const store = new MemoryStore();
  store.recordAnomaly = async () => { throw new Error('storage unavailable'); };
  store.resolveAnomaly = async () => { throw new Error('storage unavailable'); };

  const t0 = Date.parse('2026-12-28T12:00:00.000Z');
  const hb = await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      updateStatus: { state: 'rolled_back', failedSha: 'f'.repeat(64), lastError: 'crash' },
      asrHealth: { total: 3, ok: 0, failed: 3, consecutiveFailures: 3, lastProvider: 'azure', lastError: 'err' },
    },
  });
  assert.equal(hb.ok, true);
  assert.equal(hb.device.deviceId, 'stackchan-dell-7400');
});

test('StackChan heartbeat sanitizers preserve updateStatus.rollingUpdate and hardwareHealth reconnect telemetry with strict bounds', async () => {
  const store = new MemoryStore();
  const t0 = Date.parse('2026-12-30T01:00:00.000Z');
  const hb1 = await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      connectedHardware: [{ deviceId: 'dc:b4:d9:77:28:7c', mode: 'auto', listening: false, lastSeenAt: '2026-12-30T00:59:58.000Z' }],
      updateStatus: {
        state: 'updated',
        currentSha: 'a'.repeat(64),
        lastUpdatedAt: '2026-12-30T00:59:50.000Z',
        rollingUpdate: {
          cutovers: 2,
          lastCutoverAt: '2026-12-30T00:59:50.000Z',
          drainingBackend: { host: '127.0.0.1', port: 34886 }, // internal field must be stripped
          retirement: {
            state: 'draining',
            port: 34886,
            startedAt: '2026-12-30T00:59:50.000Z',
            deadlineAt: '2026-12-30T01:29:50.000Z',
            policy: 'preserve',
            connectedDevices: 1,
            extraSecret: 'drop-me',
          },
          devices: [
            {
              deviceId: 'dc:b4:d9:77:28:7c',
              connected: true,
              status: 'preserved',
              port: 34886,
              reconnectCount: 1,
              disconnectedMs: 0,
              lastDisconnectDurationMs: 1450,
              disconnectedAtMs: 999999, // internal field must be stripped
              secretField: 'drop-me',
            },
          ],
        },
      },
      diagnostics: {
        hardwareHealth: {
          updatedAt: '2026-12-30T00:59:59.000Z',
          deviceId: 'dc:b4:d9:77:28:7c',
          counts24h: { otaChecks: 1, pingTimeouts: 0, abnormalDisconnects: 0, relayShutdowns: 1, normalDisconnects: 0 },
          reconnects24h: 1,
          lastDisconnectDurationMs: 1450,
          lastDisconnect: { at: '2026-12-30T00:59:57.000Z', code: 1012, reason: 'Gateway restarting', bucket: 'relay_shutdown' },
        },
      },
    },
  });
  assert.equal(hb1.ok, true);
  const ru = hb1.device.updateStatus?.rollingUpdate;
  assert.ok(ru, 'updateStatus.rollingUpdate must be preserved through Hub API sanitizer');
  assert.equal(ru.cutovers, 2);
  assert.equal(ru.lastCutoverAt, '2026-12-30T00:59:50.000Z');
  assert.equal('drainingBackend' in ru, false, 'internal drainingBackend must be stripped');
  assert.equal(ru.retirement.state, 'draining');
  assert.equal(ru.retirement.policy, 'preserve');
  assert.equal(ru.retirement.connectedDevices, 1);
  assert.equal('extraSecret' in ru.retirement, false);
  assert.equal(ru.devices.length, 1);
  assert.equal(ru.devices[0].deviceId, 'dc:b4:d9:77:28:7c');
  assert.equal(ru.devices[0].status, 'preserved');
  assert.equal(ru.devices[0].reconnectCount, 1);
  assert.equal(ru.devices[0].lastDisconnectDurationMs, 1450);
  assert.equal('disconnectedAtMs' in ru.devices[0], false);
  assert.equal('secretField' in ru.devices[0], false);

  const hh = hb1.device.diagnostics?.hardwareHealth;
  assert.ok(hh, 'hardwareHealth must be preserved');
  assert.equal(hh.reconnects24h, 1);
  assert.equal(hh.lastDisconnectDurationMs, 1450);
  assert.equal(hh.counts24h.relayShutdowns, 1);
  assert.equal(hh.lastDisconnect.code, 1012);

  // Subsequent heartbeat without hardwareHealth observations preserves existing reconnect telemetry
  const hb2 = await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0 + 5000,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      diagnostics: { hardwareHealth: { relayStartedAt: '2026-12-30T01:00:02.000Z' } },
    },
  });
  assert.equal(hb2.device.diagnostics?.hardwareHealth?.reconnects24h, 1);
  assert.equal(hb2.device.diagnostics?.hardwareHealth?.lastDisconnectDurationMs, 1450);
});
