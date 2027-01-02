'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('../src/lib/memoryStore');
const { recordDeviceHeartbeat } = require('../src/lib/deviceRegistry');
const { sanitizeHardwareHealth } = require('../src/lib/deviceHealthProjection');

test('hardware health projection preserves planned rolling disconnects in both views', () => {
  const event = {
    at: '2026-12-30T00:00:00.000Z',
    kind: 'disconnect',
    code: 1001,
    reason: 'Rolling update drain',
    initiator: 'local_shutdown',
    bucket: 'rolling_update',
  };
  const health = sanitizeHardwareHealth({ lastDisconnect: event, recentEvents: [event] });
  assert.equal(health.lastDisconnect.bucket, 'rolling_update');
  assert.equal(health.recentEvents[0].bucket, 'rolling_update');
  assert.equal(health.counts24h.relayShutdowns, 0);
});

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
      diagnostics: { hardwareHealth: { relayStartedAt: '2026-12-30T01:00:02.000Z', reconnects24h: 0, lastDisconnectDurationMs: null } },
    },
  });
  assert.equal(hb2.device.diagnostics?.hardwareHealth?.reconnects24h, 1, 'cold restart empty snapshot must preserve prior reconnects24h');
  assert.equal(hb2.device.diagnostics?.hardwareHealth?.lastDisconnectDurationMs, 1450);

  // Partial observed heartbeat omitting reconnects24h and counts24h must preserve historical counts/durations
  const hbPartial = await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0 + 10_000,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      diagnostics: {
        hardwareHealth: {
          updatedAt: '2026-12-30T01:00:10.000Z',
          wifiRssi: -58,
        },
      },
    },
  });
  assert.equal(hbPartial.device.diagnostics?.hardwareHealth?.wifiRssi, -58);
  assert.equal(hbPartial.device.diagnostics?.hardwareHealth?.reconnects24h, 1, 'missing reconnects24h must not clobber history with default 0');
  assert.equal(hbPartial.device.diagnostics?.hardwareHealth?.lastDisconnectDurationMs, 1450);
  assert.equal(hbPartial.device.diagnostics?.hardwareHealth?.counts24h?.relayShutdowns, 1, 'missing counts24h must preserve prior counters');

  // Invalid / boolean reconnects24h values must not overwrite historical positive count
  for (const badVal of ['bad', -3, true, false, 999_999]) {
    const hbInvalid = await recordDeviceHeartbeat(store, {
      hostId: 'home-dell-7400',
      now: t0 + 15_000,
      body: {
        deviceId: 'stackchan-dell-7400',
        kind: 'stackchan',
        diagnostics: {
          hardwareHealth: {
            updatedAt: '2026-12-30T01:00:15.000Z',
            wifiRssi: -57,
            reconnects24h: badVal,
            lastDisconnectDurationMs: 'invalid',
          },
        },
      },
    });
    assert.equal(hbInvalid.device.diagnostics?.hardwareHealth?.reconnects24h, 1, `invalid reconnects24h=${String(badVal)} must preserve existing count`);
    assert.equal(hbInvalid.device.diagnostics?.hardwareHealth?.lastDisconnectDurationMs, 1450);
  }

  // Out-of-order / stale heartbeat with older updatedAt must NOT regress newer reconnects24h or wifiRssi
  const hbStale = await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t0 + 20_000,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      diagnostics: {
        hardwareHealth: {
          updatedAt: '2026-12-30T00:50:00.000Z',
          wifiRssi: -88,
          counts24h: { otaChecks: 0, pingTimeouts: 0, abnormalDisconnects: 0, relayShutdowns: 0, normalDisconnects: 0 },
          reconnects24h: 0,
          lastDisconnectDurationMs: null,
        },
      },
    },
  });
  assert.equal(hbStale.device.diagnostics?.hardwareHealth?.wifiRssi, -57, 'stale heartbeat must not overwrite newer wifiRssi');
  assert.equal(hbStale.device.diagnostics?.hardwareHealth?.reconnects24h, 1, 'stale heartbeat must not zero newer reconnects24h');
  assert.equal(hbStale.device.diagnostics?.hardwareHealth?.lastDisconnectDurationMs, 1450);

  // Fresh observed heartbeat after 24h sliding window expires with explicit valid 0 MUST clear reconnects24h -> 0 and lastDisconnectDurationMs -> null
  const t25h = t0 + 25 * 3600 * 1000;
  const hbCleared = await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t25h,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      diagnostics: {
        hardwareHealth: {
          updatedAt: new Date(t25h).toISOString(),
          wifiRssi: -52,
          wifiSignal: 'strong',
          counts24h: { otaChecks: 0, pingTimeouts: 0, abnormalDisconnects: 0, relayShutdowns: 0, normalDisconnects: 0 },
          reconnects24h: 0,
          lastDisconnectDurationMs: null,
        },
      },
    },
  });
  assert.equal(hbCleared.device.diagnostics?.hardwareHealth?.reconnects24h, 0, 'fresh explicit 0 after 24h expiry must clear reconnects24h');
  assert.equal(hbCleared.device.diagnostics?.hardwareHealth?.lastDisconnectDurationMs, null, 'explicit reconnects24h=0 with null duration must clear stale duration');
  assert.equal(hbCleared.device.diagnostics?.hardwareHealth?.counts24h?.relayShutdowns, 0);

  // Verify persisted read-back via getDevice retains explicit 0
  const { getDevice } = require('../src/lib/deviceRegistry');
  const persisted = await getDevice(store, 'stackchan-dell-7400', { now: t25h + 1000 });
  assert.equal(persisted.diagnostics?.hardwareHealth?.reconnects24h, 0);
  assert.equal(persisted.diagnostics?.hardwareHealth?.lastDisconnectDurationMs, null);

  // Verify idle_migrate policy and migrating state pass through Hub rollingUpdate sanitizer (#1640)
  const hbMigrating = await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    now: t25h + 2000,
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      updateStatus: {
        state: 'updated',
        rollingUpdate: {
          cutovers: 3,
          retirement: { state: 'migrating', port: 45173, policy: 'idle_migrate', connectedDevices: 1 },
          devices: [],
        },
      },
    },
  });
  assert.equal(hbMigrating.device.updateStatus?.rollingUpdate?.retirement?.state, 'migrating');
  assert.equal(hbMigrating.device.updateStatus?.rollingUpdate?.retirement?.policy, 'idle_migrate');
});

test('non-StackChan edge devices (camera, mobile_robot) emit and resolve updateStatus anomalies with kind-scoped source/signalKey', async () => {
  const {
    emitDeviceHeartbeatAnomalies,
    emitStackChanHeartbeatAnomalies,
  } = require('../src/lib/deviceHeartbeatAnomalies');
  assert.equal(typeof emitDeviceHeartbeatAnomalies, 'function');
  assert.equal(emitStackChanHeartbeatAnomalies, emitDeviceHeartbeatAnomalies);

  for (const { kind, deviceId, hostId } of [
    { kind: 'camera', deviceId: 'camera-lab-1', hostId: 'home-cam-host' },
    { kind: 'mobile_robot', deviceId: 'rover-01', hostId: 'home-rover-host' },
  ]) {
    const store = new MemoryStore();
    const recorded = [];
    const resolved = [];
    const origRecord = store.recordAnomaly.bind(store);
    store.recordAnomaly = async (input, now) => {
      recorded.push(input);
      return origRecord(input, now);
    };
    store.resolveAnomaly = async (input, now) => {
      resolved.push({ input, now });
    };

    const t0 = Date.parse('2026-12-30T10:00:00.000Z');
    const expectedSource = `${kind}_device_heartbeat`;

    // 1. Update failure with lastError emits kind-scoped anomaly
    const hbFail = await recordDeviceHeartbeat(store, {
      hostId,
      now: t0,
      body: {
        deviceId,
        kind,
        updateStatus: {
          state: 'error',
          currentSha: 'a'.repeat(64),
          failedSha: 'b'.repeat(64),
          lastError: 'SHA mismatch during OTA',
        },
      },
    });
    assert.equal(hbFail.ok, true);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].category, 'host_upgrade_issue');
    assert.equal(recorded[0].source, expectedSource);
    assert.equal(recorded[0].signalKey, `${kind}_update_failed:${deviceId}`);

    // 2. Identical repeat is deduplicated
    await recordDeviceHeartbeat(store, {
      hostId,
      now: t0 + 5_000,
      body: {
        deviceId,
        kind,
        updateStatus: {
          state: 'error',
          currentSha: 'a'.repeat(64),
          failedSha: 'b'.repeat(64),
          lastError: 'SHA mismatch during OTA',
        },
      },
    });
    assert.equal(recorded.length, 1);

    // 3. Recovery resolves the kind-scoped anomaly
    await recordDeviceHeartbeat(store, {
      hostId,
      now: t0 + 10_000,
      body: {
        deviceId,
        kind,
        updateStatus: { state: 'up_to_date', currentSha: 'c'.repeat(64), failedSha: '', lastError: '' },
      },
    });
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].input.source, expectedSource);
    assert.equal(resolved[0].input.signalKey, `${kind}_update_failed:${deviceId}`);

    // 4. Rollback emits rolled_back anomaly and resolves on updated
    await recordDeviceHeartbeat(store, {
      hostId,
      now: t0 + 15_000,
      body: {
        deviceId,
        kind,
        updateStatus: {
          state: 'rolled_back',
          currentSha: 'c'.repeat(64),
          failedSha: 'd'.repeat(64),
          lastError: 'boot healthcheck failed',
        },
      },
    });
    assert.equal(recorded.length, 2);
    assert.equal(recorded[1].source, expectedSource);
    assert.equal(recorded[1].signalKey, `${kind}_update_rolled_back:${deviceId}`);

    await recordDeviceHeartbeat(store, {
      hostId,
      now: t0 + 20_000,
      body: {
        deviceId,
        kind,
        updateStatus: { state: 'updated', currentSha: 'e'.repeat(64), failedSha: '', lastError: '' },
      },
    });
    assert.equal(resolved.length, 2);
    assert.equal(resolved[1].input.signalKey, `${kind}_update_rolled_back:${deviceId}`);
  }
});
