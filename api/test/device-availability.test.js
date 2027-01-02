'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('../src/lib/memoryStore');
const { recordDeviceHeartbeat, getDevice, listDevices } = require('../src/lib/deviceRegistry');
const { projectLogicalDevices } = require('../src/lib/deviceRelayProjection');
const { sanitizeHardwareHealth, mergeHardwareHealth, resolveLogicalHardwareHealth } = require('../src/lib/deviceHealthProjection');
const {
  updateDeviceAvailability,
  projectDeviceAvailability,
  resolvePrimaryAttribution,
  resolveLogicalAvailability,
} = require('../src/lib/deviceAvailability');

function beatOnline(st, fromMs, toMs, opts, stepMs = 30_000) {
  let cur = st;
  let prev = fromMs;
  for (let ts = fromMs + stepMs; ts <= toMs; ts += stepMs) {
    cur = updateDeviceAvailability(cur, { ...opts, now: ts, prevSeenMs: prev });
    prev = ts;
  }
  if (prev < toMs) {
    cur = updateDeviceAvailability(cur, { ...opts, now: toMs, prevSeenMs: prev });
  }
  return cur;
}

test('deviceAvailability distinguishes relay network_or_sleep vs program_crash vs hot_update vs process_restarted and computes 24h onlinePct24h', () => {
  const t0 = Date.parse('2026-12-30T00:00:00.000Z');
  const startA = new Date(t0).toISOString();

  // 1. Initial heartbeat: relay online, robot connected
  let st = updateDeviceAvailability(null, {
    now: t0,
    startedAt: startA,
    bundleSha: 'aaa111',
    relayLifecycle: { bootReason: 'cold_start', lastExit: null },
    connectedCount: 1,
    hardwareReachable: true,
    updateStatus: null,
  });

  // 2. Normal 10m healthy operation (steady heartbeats every 30s)
  const t1 = t0 + 10 * 60_000;
  st = beatOnline(st, t0, t1, {
    startedAt: startA,
    bundleSha: 'aaa111',
    connectedCount: 1,
    hardwareReachable: true,
  });

  // 3. 10m relay outage where startedAt stays identical -> network_or_sleep (NOT program crash!)
  const t2 = t1 + 10 * 60_000;
  st = updateDeviceAvailability(st, {
    now: t2,
    prevSeenMs: t1,
    prevStartedAt: startA,
    prevBundleSha: 'aaa111',
    startedAt: startA,
    bundleSha: 'aaa111',
    connectedCount: 1,
    hardwareReachable: true,
  });
  let proj = projectDeviceAvailability(st, { now: t2, online: true, hardwareHealth: null });
  assert.equal(proj.relay.lastRecovery.reason, 'network_or_sleep');
  assert.equal(proj.relay.lastRecovery.category, 'network');
  assert.equal(proj.relay.lastRecovery.processRestarted, false);
  assert.equal(proj.relay.counts24h.networkOrSleep, 1);
  assert.equal(proj.relay.counts24h.programCrash, 0);
  // 10m online + 10m offline = 50% online over 20m observed
  assert.equal(proj.relay.onlinePct24h, 50);
  // Crucially, robot availability excludes the unobserved 10m relay-offline blind gap!
  assert.equal(proj.robot.connectedPct24h, 100);
  assert.equal(proj.robot.reachablePct24h, 100);
  assert.equal(proj.robot.offlineCount24h, 0);

  // 4. Fast blue-green hot_update (5s later, new startedAt + new bundleSha + bootReason=hot_update)
  const t3 = t2 + 5_000;
  const startB = new Date(t3).toISOString();
  st = updateDeviceAvailability(st, {
    now: t3,
    prevSeenMs: t2,
    prevStartedAt: startA,
    prevBundleSha: 'aaa111',
    startedAt: startB,
    bundleSha: 'bbb222',
    relayLifecycle: { bootReason: 'hot_update', lastExit: null },
    connectedCount: 1,
    hardwareReachable: true,
  });
  proj = projectDeviceAvailability(st, { now: t3, online: true, hardwareHealth: null });
  assert.equal(proj.relay.counts24h.hotUpdate, 1);
  assert.equal(proj.relay.counts24h.programCrash, 0);

  // 5. Unexpected child crash restart with 60s gap -> program_crash!
  const t4 = t3 + 60_000;
  const startC = new Date(t4).toISOString();
  st = updateDeviceAvailability(st, {
    now: t4,
    prevSeenMs: t3,
    prevStartedAt: startB,
    prevBundleSha: 'bbb222',
    startedAt: startC,
    bundleSha: 'bbb222',
    relayLifecycle: { bootReason: 'crash_restart', lastExit: { at: new Date(t3 + 5000).toISOString(), code: 137, signal: 'SIGKILL', uptimeMs: 5000 } },
    connectedCount: 1,
    hardwareReachable: true,
  });
  proj = projectDeviceAvailability(st, { now: t4, online: true, hardwareHealth: null });
  assert.equal(proj.relay.lastRecovery.reason, 'program_crash');
  assert.equal(proj.relay.lastRecovery.category, 'program');
  assert.equal(proj.relay.lastRecovery.processRestarted, true);
  assert.equal(proj.relay.counts24h.programCrash, 1);
  assert.equal(proj.primaryAttribution.category, 'program');

  // 6. Ongoing offline relay right now penalizes onlinePct24h live at projection time
  const tNowOffline = t4 + 10 * 60_000;
  const offlineProj = projectDeviceAvailability(st, { now: tNowOffline, online: false, hardwareHealth: null });
  assert.ok(offlineProj.relay.onlinePct24h < proj.relay.onlinePct24h, 'live offline relay must decrease onlinePct24h');
  assert.equal(offlineProj.relay.offlineMs24h, proj.relay.offlineMs24h + 10 * 60_000);
});

test('deviceAvailability computes robot connectedPct24h vs reachablePct24h and attributes network vs power vs program vs relay', () => {
  const t0 = Date.parse('2026-12-30T00:00:00.000Z');
  const startA = new Date(t0).toISOString();

  // 10m connected -> 10m standby_reachable -> 20m offline (40m total relay-online window with steady 30s heartbeats)
  let st = updateDeviceAvailability(null, { now: t0, startedAt: startA, connectedCount: 1, hardwareReachable: true });
  st = beatOnline(st, t0, t0 + 10 * 60_000, { startedAt: startA, connectedCount: 1, hardwareReachable: true });
  st = updateDeviceAvailability(st, { now: t0 + 10 * 60_000, prevSeenMs: t0 + 10 * 60_000, startedAt: startA, connectedCount: 0, hardwareReachable: true });
  st = beatOnline(st, t0 + 10 * 60_000, t0 + 20 * 60_000, { startedAt: startA, connectedCount: 0, hardwareReachable: true });
  st = updateDeviceAvailability(st, { now: t0 + 20 * 60_000, prevSeenMs: t0 + 20 * 60_000, startedAt: startA, connectedCount: 0, hardwareReachable: false });
  const tEnd = t0 + 40 * 60_000;
  st = beatOnline(st, t0 + 20 * 60_000, tEnd, { startedAt: startA, connectedCount: 0, hardwareReachable: false });

  const projWeakWifi = projectDeviceAvailability(st, {
    now: tEnd,
    online: true,
    hardwareHealth: {
      wifiRssi: -82,
      counts24h: { otaChecks: 4, pingTimeouts: 3, abnormalDisconnects: 2, relayShutdowns: 0, normalDisconnects: 0 },
      diagnosis: { status: 'warn', code: 'wifi_weak', label: 'Wi-Fi 弱信号', summary: 'Wi-Fi -82 dBm' },
    },
  });
  assert.equal(projWeakWifi.robot.connectedPct24h, 25);
  assert.equal(projWeakWifi.robot.reachablePct24h, 50);
  assert.equal(projWeakWifi.robot.offlineCount24h, 1);
  assert.equal(projWeakWifi.robot.longestOutageMs24h, 20 * 60_000);
  assert.equal(projWeakWifi.primaryAttribution.category, 'network');

  const brownoutAttr = resolvePrimaryAttribution({
    relay: { counts24h: { networkOrSleep: 0, programCrash: 0, hotUpdate: 0, processRestarted: 0 }, onlinePct24h: 100 },
    robot: { reachablePct24h: 70, offlineCount24h: 3 },
    hardwareHealth: { resetReason: 'brownout', diagnosis: { status: 'critical', code: 'power_brownout', label: '欠压重启', summary: 'ESP32 brownout' } },
  });
  assert.equal(brownoutAttr.category, 'power');

  const fwCrashAttr = resolvePrimaryAttribution({
    relay: { counts24h: { networkOrSleep: 0, programCrash: 0, hotUpdate: 0, processRestarted: 0 }, onlinePct24h: 100 },
    robot: { reachablePct24h: 85, offlineCount24h: 2 },
    hardwareHealth: { resetReason: 'task_wdt', diagnosis: { status: 'critical', code: 'firmware_crash', label: '固件异常重启', summary: 'ESP32 task_wdt' } },
  });
  assert.equal(fwCrashAttr.category, 'program');

  const offlineAttr = resolvePrimaryAttribution({
    relay: { counts24h: { networkOrSleep: 0, programCrash: 0, hotUpdate: 0, processRestarted: 0 }, onlinePct24h: 99.8 },
    robot: { reachablePct24h: 100, offlineCount24h: 0 },
    online: false,
  });
  assert.equal(offlineAttr.code, 'relay_offline');
  assert.equal(offlineAttr.category, 'relay');
});

test('deviceRegistry persists availability across heartbeats, emits Anomaly Inbox alert on relay program_crash only, and projects through projectLogicalDevices', async () => {
  const store = new MemoryStore();
  const recorded = [];
  const resolved = [];
  store.recordAnomaly = async (entry) => { recorded.push(entry); };
  store.resolveAnomaly = async (entry) => { resolved.push(entry); };

  const t0 = Date.parse('2026-12-30T01:00:00.000Z');
  const start1 = new Date(t0).toISOString();
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t0,
    body: {
      deviceId: 'stackchan-dell-7400',
      displayName: 'StackChan (dell-7400 LAN)',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      startedAt: start1,
      bundleSha: 'sha-v1',
      connectedHardware: [{ id: 'sc_1', mode: 'manual', listening: false }],
      hardwareReachable: true,
    },
  });

  // Network outage (same startedAt, 2m gap) -> NO crash anomaly
  const t1 = t0 + 120_000;
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t1,
    body: {
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      startedAt: start1,
      bundleSha: 'sha-v1',
      connectedHardware: [{ id: 'sc_1', mode: 'manual', listening: false }],
      hardwareReachable: true,
    },
  });
  assert.equal(recorded.filter((a) => a.signalKey?.includes('stackchan_relay_crash')).length, 0);

  // Program crash restart (new startedAt + crash_restart lifecycle) -> emits Anomaly Inbox entry!
  const t2 = t1 + 60_000;
  const start2 = new Date(t2).toISOString();
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t2,
    body: {
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      startedAt: start2,
      bundleSha: 'sha-v1',
      relayLifecycle: { bootReason: 'crash_restart', lastExit: { at: new Date(t1 + 5000).toISOString(), code: 1, signal: '', uptimeMs: 125_000 } },
      connectedHardware: [{ id: 'sc_1', mode: 'manual', listening: false }],
      hardwareReachable: true,
    },
  });
  assert.equal(recorded.filter((a) => a.signalKey === 'stackchan_relay_crash:stackchan-dell-7400').length, 1);

  const dev = await getDevice(store, 'stackchan-dell-7400', { now: t2 + 1000 });
  assert.equal(dev.diagnostics?.availability?.relay?.lastRecovery?.reason, 'program_crash');
  assert.equal(dev.diagnostics?.availability?.relay?.counts24h?.networkOrSleep, 1);
  assert.equal(dev.diagnostics?.availability?.relay?.counts24h?.programCrash, 1);

  const all = await listDevices(store, { now: t2 + 1000 });
  const { devices } = projectLogicalDevices(all);
  assert.equal(devices.length, 1);
  assert.equal(devices[0].diagnostics?.availability?.relay?.lastRecovery?.reason, 'program_crash');
  assert.equal(typeof devices[0].relays[0].onlinePct24h, 'number');
  assert.equal(devices[0].relays[0].lastRecovery?.reason, 'program_crash');
});

test('Critic R1 regression: out-of-order retiring oldChild heartbeat during blue-green hot_update never regresses startedAt or fires false program_crash', async () => {
  const store = new MemoryStore();
  const recorded = [];
  store.recordAnomaly = async (entry) => { recorded.push(entry); };
  const t0 = Date.parse('2026-12-30T02:00:00.000Z');
  const startV1 = new Date(t0).toISOString();
  const startV2 = new Date(t0 + 10_000).toISOString();

  // Old child booted earlier via crash_restart
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t0,
    body: {
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      startedAt: startV1,
      bundleSha: 'sha-v1',
      relayLifecycle: { bootReason: 'crash_restart', lastExit: { at: new Date(t0 - 2000).toISOString(), code: 1, signal: '', uptimeMs: 10_000 } },
      connectedHardware: [{ id: 'sc_1', mode: 'manual', listening: false }],
      hardwareReachable: true,
    },
  });

  // Green child activates and beats first with startV2 + hot_update
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t0 + 10_000,
    body: {
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      startedAt: startV2,
      bundleSha: 'sha-v2',
      relayLifecycle: { bootReason: 'hot_update', lastExit: null },
      connectedHardware: [{ id: 'sc_1', mode: 'manual', listening: false }],
      hardwareReachable: true,
    },
  });

  // Retiring oldChild's in-flight heartbeat arrives 100ms later with stale startV1, stale sha-v1, hardwareReachable=false, and old crash_restart env
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t0 + 10_100,
    body: {
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      startedAt: startV1,
      bundleSha: 'sha-v1',
      relayLifecycle: { bootReason: 'crash_restart', lastExit: { at: new Date(t0 - 2000).toISOString(), code: 1, signal: '', uptimeMs: 10_000 } },
      connectedHardware: [],
      hardwareReachable: false,
    },
  });

  // Immediately after stale beat: bundleSha must remain sha-v2 and robot must NOT flip to phantom offline!
  const midDev = await getDevice(store, 'stackchan-dell-7400', { now: t0 + 10_500 });
  assert.equal(midDev.bundleSha, 'sha-v2');
  assert.equal(midDev.diagnostics.availability.robot.currentState, 'connected');
  assert.equal(midDev.diagnostics.availability.robot.offlineCount24h, 0);

  // Subsequent clean process_restarted on the SAME sha-v2 must classify as process_restarted (NOT hot_update via regressed sha-v1)
  const startV3 = new Date(t0 + 12_000).toISOString();
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t0 + 12_000,
    body: {
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      startedAt: startV3,
      bundleSha: 'sha-v2',
      relayLifecycle: { bootReason: 'process_restarted', lastExit: { at: new Date(t0 + 11_500).toISOString(), code: 0, signal: '', uptimeMs: 1500 } },
      connectedHardware: [{ id: 'sc_1', mode: 'manual', listening: false }],
      hardwareReachable: true,
    },
  });

  const dev = await getDevice(store, 'stackchan-dell-7400', { now: t0 + 15_500 });
  const relay = dev.diagnostics.availability.relay;
  assert.equal(relay.startedAt, startV3);
  assert.equal(dev.bundleSha, 'sha-v2');
  assert.equal(relay.counts24h.hotUpdate, 1);
  assert.equal(relay.counts24h.processRestarted, 1);
  assert.equal(relay.counts24h.programCrash, 0);
  assert.equal(relay.lastRecovery, null);
  assert.equal(dev.diagnostics.availability.robot.offlineCount24h, 0);
  assert.equal(recorded.filter((a) => a.signalKey?.includes('stackchan_relay_crash')).length, 0);
});

test('Critic R2 regression: resolveLogicalAvailability robot selection is transitive and independent of source iteration order', () => {
  const baseRelay = { onlinePct24h: 100, counts24h: { networkOrSleep: 0, programCrash: 0, hotUpdate: 0, processRestarted: 0 }, lastRecovery: null };
  const head = { diagnostics: { availability: { relay: baseRelay, robot: { currentState: 'unknown', observedWindowMs: 0, offlineCount24h: 0 } } } };
  const srcKnownShort = { diagnostics: { availability: { relay: baseRelay, robot: { currentState: 'offline', observedWindowMs: 30_000, offlineCount24h: 2 } } } };
  const srcUnknownLong = { diagnostics: { availability: { relay: baseRelay, robot: { currentState: 'unknown', observedWindowMs: 600_000, offlineCount24h: 0 } } } };

  const orderA = resolveLogicalAvailability(head.diagnostics, head, [head, srcKnownShort, srcUnknownLong], { online: true });
  const orderB = resolveLogicalAvailability(head.diagnostics, head, [head, srcUnknownLong, srcKnownShort], { online: true });
  assert.deepEqual(orderA, orderB);
  assert.equal(orderA.robot.currentState, 'offline');
  assert.equal(orderA.robot.observedWindowMs, 30_000);
  assert.equal(orderA.primaryAttribution.category, 'network');
});

test('Critic R1 regression: projectLogicalDevices reconciles availability.primaryAttribution and robot metrics against cross-relay hardwareHealth and anyOnline', async () => {
  const store = new MemoryStore();
  const t0 = Date.parse('2026-12-30T03:00:00.000Z');

  // Relay 1 (dell-7400) observed ESP32 brownout & robot offline, then goes offline itself
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t0,
    body: {
      deviceId: 'stackchan-dell-7400',
      displayName: 'StackChan (dell-7400 LAN)',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      startedAt: new Date(t0).toISOString(),
      connectedHardware: [],
      hardwareReachable: false,
      diagnostics: {
        hardwareHealth: {
          updatedAt: new Date(t0).toISOString(),
          wifiRssi: -54,
          batteryLevel: 12,
          batteryCharging: false,
          resetReason: 'brownout',
          resetReasonCode: 9,
          counts24h: { otaChecks: 4, pingTimeouts: 0, abnormalDisconnects: 2, relayShutdowns: 0, normalDisconnects: 0 },
          diagnosis: { status: 'critical', code: 'power_brownout', label: '欠压重启', summary: 'ESP32 brownout' },
        },
      },
    },
  });
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t0 + 30_000,
    body: {
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      startedAt: new Date(t0).toISOString(),
      connectedHardware: [],
      hardwareReachable: false,
    },
  });

  // Relay 2 (alpha-pc) is online without ever seeing hardware -> stateHead becomes alpha-pc when dell-7400 is idle/offline
  const tCheck = t0 + 120_000;
  await recordDeviceHeartbeat(store, {
    hostId: 'home-alpha-copilot',
    now: tCheck,
    body: {
      deviceId: 'stackchan-alpha-pc',
      displayName: 'StackChan (alpha-pc LAN)',
      role: 'relay',
      lanUrl: 'http://192.168.31.88:18790',
      startedAt: new Date(t0).toISOString(),
      connectedHardware: [],
      hardwareReachable: null,
    },
  });

  const all = await listDevices(store, { now: tCheck + 1000 });
  const { devices } = projectLogicalDevices(all);
  assert.equal(devices.length, 1);
  assert.equal(devices[0].online, true);
  assert.equal(devices[0].diagnostics.hardwareHealth?.diagnosis?.code, 'power_brownout');
  assert.equal(devices[0].diagnostics.availability?.primaryAttribution?.category, 'power');
  assert.equal(devices[0].diagnostics.availability?.primaryAttribution?.code, 'power_brownout');
  assert.equal(devices[0].diagnostics.availability?.robot?.currentState, 'offline');
  assert.equal(devices[0].diagnostics.availability?.robot?.observedWindowMs, 30_000);
});

test('Critic R3 regression: reclaimed Blue with honest older startedAt and fresh rollback activatedAt recovers bundleSha, robotSegments, and program_crash attribution while rejecting stale Green/Blue frames', async () => {
  const store = new MemoryStore();
  const recorded = [];
  store.recordAnomaly = async (entry) => { recorded.push(entry); };
  const t0 = Date.parse('2026-12-30T03:00:00.000Z');
  const startBlue = new Date(t0).toISOString();
  const startGreen = new Date(t0 + 10_000).toISOString();
  const reclaimAt = new Date(t0 + 12_000).toISOString();

  // 1. Blue starts at T0
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t0,
    body: {
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      startedAt: startBlue,
      bundleSha: 'sha-blue',
      relayLifecycle: { bootReason: 'cold_start', lastExit: null, activatedAt: startBlue },
      connectedHardware: [{ deviceId: 'robot-1', mode: 'auto', listening: false }],
      hardwareReachable: true,
    },
  });

  // 2. Green promotes at T1 and beats with newer startedAt=T1 + sha-green
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t0 + 10_000,
    body: {
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      startedAt: startGreen,
      bundleSha: 'sha-green',
      relayLifecycle: { bootReason: 'hot_update', lastExit: null, activatedAt: startGreen },
      connectedHardware: [{ deviceId: 'robot-1', mode: 'auto', listening: false }],
      hardwareReachable: true,
    },
  });

  // 3. Green crashes -> live Blue is reclaimed at T2 with HONEST startedAt=T0 (< T1) and fresh activatedAt=T2
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t0 + 12_000,
    body: {
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      startedAt: startBlue,
      bundleSha: 'sha-blue',
      updateStatus: { state: 'rolled_back', currentSha: 'sha-blue', failedSha: 'sha-green', lastError: 'New release crashed (code=77)' },
      relayLifecycle: {
        bootReason: 'rollback_restart',
        lastExit: { at: new Date(t0 + 11_900).toISOString(), code: 77, signal: '', uptimeMs: 1900 },
        activatedAt: reclaimAt,
      },
      connectedHardware: [{ deviceId: 'robot-1', mode: 'auto', listening: false }],
      hardwareReachable: true,
    },
  });

  const afterReclaim = await getDevice(store, 'stackchan-dell-7400', { now: t0 + 12_500 });
  const storedAfterReclaim = (await store.getDeviceRegistry()).value.devices['stackchan-dell-7400'];
  assert.equal(afterReclaim.bundleSha, 'sha-blue', 'bundleSha must recover to sha-blue, not freeze at sha-green');
  assert.equal(storedAfterReclaim.startedAt, startBlue, 'startedAt must preserve honest Blue process start T0');
  assert.equal(storedAfterReclaim.availabilityState.activeAt, reclaimAt, 'availability activeAt must advance to reclaim timestamp T2');
  assert.equal(afterReclaim.diagnostics.availability.relay.counts24h.programCrash, 1, 'rollback reclaim must record program_crash');
  assert.equal(afterReclaim.diagnostics.availability.relay.lastRecovery?.reason, 'program_crash');
  assert.equal(afterReclaim.diagnostics.availability.primaryAttribution?.code, 'relay_crash');
  assert.equal(recorded.filter((a) => a.signalKey === 'stackchan_relay_crash:stackchan-dell-7400').length, 1);
  assert.equal(recorded.filter((a) => a.signalKey === 'stackchan_update_rolled_back:stackchan-dell-7400').length, 1);

  // 4. Subsequent continuous heartbeats from reclaimed Blue do NOT duplicate programCrash AND advance robotSegments!
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t0 + 17_000,
    body: {
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      startedAt: startBlue,
      bundleSha: 'sha-blue',
      updateStatus: { state: 'rolled_back', currentSha: 'sha-blue', failedSha: 'sha-green', lastError: 'New release crashed (code=77)' },
      relayLifecycle: {
        bootReason: 'rollback_restart',
        lastExit: { at: new Date(t0 + 11_900).toISOString(), code: 77, signal: '', uptimeMs: 1900 },
        activatedAt: reclaimAt,
      },
      connectedHardware: [],
      hardwareReachable: false,
    },
  });
  const afterNextBeat = await getDevice(store, 'stackchan-dell-7400', { now: t0 + 17_500 });
  assert.equal(afterNextBeat.diagnostics.availability.relay.counts24h.programCrash, 1, 'continuous beats must not double-count programCrash');
  assert.equal(afterNextBeat.diagnostics.availability.robot.currentState, 'offline', 'robotSegments must continue tracking transitions (not frozen)');
  assert.equal(afterNextBeat.diagnostics.availability.robot.offlineCount24h, 1);

  // 5. Late in-flight Green frame (T1 < T2) is STILL rejected as stale!
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t0 + 18_000,
    body: {
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      startedAt: startGreen,
      bundleSha: 'sha-green',
      relayLifecycle: { bootReason: 'hot_update', lastExit: null, activatedAt: startGreen },
      connectedHardware: [{ deviceId: 'robot-1', mode: 'auto', listening: false }],
      hardwareReachable: true,
    },
  });
  const afterLateGreen = await getDevice(store, 'stackchan-dell-7400', { now: t0 + 18_500 });
  assert.equal(afterLateGreen.bundleSha, 'sha-blue', 'late Green beat must not regress bundleSha');
  assert.equal(afterLateGreen.diagnostics.availability.robot.currentState, 'offline', 'late Green beat must not corrupt robotSegments');

  // 6. Late pre-reclaim Blue frame (T0, no reclaim activatedAt) AND spoofed far-future activatedAt are STILL rejected as stale!
  for (const staleLifecycle of [
    { bootReason: 'cold_start', lastExit: null, activatedAt: startBlue },
    { bootReason: 'rollback_restart', lastExit: null, activatedAt: '2099-01-01T00:00:00.000Z' },
  ]) {
    await recordDeviceHeartbeat(store, {
      hostId: 'home-dell-7400-copilot',
      now: t0 + 19_000,
      body: {
        deviceId: 'stackchan-dell-7400',
        role: 'relay',
        lanUrl: 'http://192.168.31.150:18790',
        startedAt: startBlue,
        bundleSha: 'sha-stale-old',
        relayLifecycle: staleLifecycle,
        connectedHardware: [{ deviceId: 'robot-1', mode: 'auto', listening: false }],
        hardwareReachable: true,
      },
    });
    const afterStale = await getDevice(store, 'stackchan-dell-7400', { now: t0 + 19_500 });
    assert.equal(afterStale.bundleSha, 'sha-blue');
    assert.equal(afterStale.diagnostics.availability.robot.currentState, 'offline');
  }
});

test('camera and mobile_robot heartbeats populate 24h availability without false program_crash when startedAt is absent and emit kind-scoped crash anomaly on real crash', async () => {
  for (const { kind, deviceId, hostId } of [
    { kind: 'camera', deviceId: 'camera-desk-1', hostId: 'home-cam-host' },
    { kind: 'mobile_robot', deviceId: 'rover-lab-1', hostId: 'home-rover-host' },
  ]) {
    const store = new MemoryStore();
    const recorded = [];
    store.recordAnomaly = async (entry) => { recorded.push(entry); };
    const t0 = Date.parse('2026-12-30T04:00:00.000Z');

    // 1. Initial heartbeat WITHOUT startedAt -> healthy 24h snapshot
    await recordDeviceHeartbeat(store, {
      hostId,
      now: t0,
      body: {
        deviceId,
        kind,
        connectedHardware: [{ id: `${kind}-hw-1`, mode: 'uvc', listening: false }],
      },
    });

    // 2. 2-minute offline gap WITHOUT startedAt -> defaults to network_or_sleep, zero false program_crash
    const t1 = t0 + 120_000;
    await recordDeviceHeartbeat(store, {
      hostId,
      now: t1,
      body: {
        deviceId,
        kind,
        connectedHardware: [{ id: `${kind}-hw-1`, mode: 'uvc', listening: false }],
      },
    });

    const afterGap = await getDevice(store, deviceId, { now: t1 + 1_000 });
    const relAfterGap = afterGap.diagnostics?.availability?.relay;
    assert.ok(relAfterGap, `${kind} must populate diagnostics.availability.relay`);
    assert.equal(relAfterGap.lastRecovery?.reason, 'network_or_sleep');
    assert.equal(relAfterGap.counts24h.networkOrSleep, 1);
    assert.equal(relAfterGap.counts24h.programCrash, 0);
    assert.equal(recorded.length, 0, `${kind} offline gap without startedAt must not emit crash anomaly`);

    // 3. Rollout introduces startedAt -> no false restart/crash on first startedAt adoption
    const start1 = new Date(t1 + 5_000).toISOString();
    const t2 = t1 + 10_000;
    await recordDeviceHeartbeat(store, {
      hostId,
      now: t2,
      body: {
        deviceId,
        kind,
        startedAt: start1,
        bundleSha: 'sha-1',
        connectedHardware: [{ id: `${kind}-hw-1`, mode: 'uvc', listening: false }],
      },
    });
    const afterStart = await getDevice(store, deviceId, { now: t2 + 1_000 });
    assert.equal(afterStart.diagnostics.availability.relay.startedAt, start1);
    assert.equal(afterStart.diagnostics.availability.relay.counts24h.programCrash, 0);

    // 4. Planned hot_update with new startedAt + bundleSha -> hot_update, zero program_crash
    const t3 = t2 + 15_000;
    const start2 = new Date(t3).toISOString();
    await recordDeviceHeartbeat(store, {
      hostId,
      now: t3,
      body: {
        deviceId,
        kind,
        startedAt: start2,
        bundleSha: 'sha-2',
        relayLifecycle: { bootReason: 'hot_update', lastExit: null },
        connectedHardware: [{ id: `${kind}-hw-1`, mode: 'uvc', listening: false }],
      },
    });
    const afterUpdate = await getDevice(store, deviceId, { now: t3 + 1_000 });
    assert.equal(afterUpdate.diagnostics.availability.relay.counts24h.hotUpdate, 1);
    assert.equal(afterUpdate.diagnostics.availability.relay.counts24h.programCrash, 0);
    assert.equal(recorded.length, 0);

    // 5. Unexpected crash restart (startedAt advances + crash_restart) -> program_crash + kind-scoped anomaly
    const t4 = t3 + 60_000;
    const start3 = new Date(t4).toISOString();
    await recordDeviceHeartbeat(store, {
      hostId,
      now: t4,
      body: {
        deviceId,
        kind,
        startedAt: start3,
        bundleSha: 'sha-2',
        relayLifecycle: {
          bootReason: 'crash_restart',
          lastExit: { at: new Date(t3 + 10_000).toISOString(), code: 1, signal: '', uptimeMs: 10_000 },
        },
        connectedHardware: [{ id: `${kind}-hw-1`, mode: 'uvc', listening: false }],
      },
    });
    const afterCrash = await getDevice(store, deviceId, { now: t4 + 1_000 });
    assert.equal(afterCrash.diagnostics.availability.relay.counts24h.programCrash, 1);
    assert.equal(afterCrash.diagnostics.availability.relay.lastRecovery?.reason, 'program_crash');
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].source, `${kind}_device_heartbeat`);
    assert.equal(recorded[0].signalKey, `${kind}_relay_crash:${deviceId}`);
  }
});

test('Hub deviceHealthProjection & deviceAvailability preserve power_reboot_loop, tcp_drop_strong_wifi, and close initiator without reverting to wifi_weak (#1315)', async () => {
  const store = new MemoryStore();
  const t0 = Date.parse('2026-12-30T10:15:00.000Z');
  const startedAt = new Date(t0 - 60_000).toISOString();

  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t0,
    body: {
      deviceId: 'stackchan-1315-power',
      role: 'relay',
      startedAt,
      bundleSha: 'sha-1315',
      connectedHardware: [{ id: 'dc:b4:d9:77:28:7c', mode: 'manual', listening: false }],
      hardwareReachable: true,
      diagnostics: {
        hardwareHealth: {
          updatedAt: new Date(t0).toISOString(),
          deviceId: 'dc:b4:d9:77:28:7c',
          wifiRssi: -50,
          wifiSignal: 'strong',
          resetReason: 'poweron',
          resetReasonCode: 1,
          uptimeS: 4,
          counts24h: {
            otaChecks: 3,
            pingTimeouts: 0,
            abnormalDisconnects: 3,
            relayShutdowns: 0,
            normalDisconnects: 0,
            powerResets: 3,
            powerResetBurst10m: 3,
          },
          lastDisconnect: {
            at: new Date(t0 - 5000).toISOString(),
            code: 1006,
            reason: '',
            bucket: 'tcp_abnormal',
            initiator: 'remote_eof',
          },
          diagnosis: {
            status: 'warn',
            code: 'power_reboot_loop',
            label: '高频电源复位',
            summary: '检测到短时间多次上电/掉电复位（10 分钟内 3 次）',
          },
        },
      },
    },
  });

  const dev = await getDevice(store, 'stackchan-1315-power', { now: t0 + 1000 });
  const hh = dev.diagnostics?.hardwareHealth;
  assert.equal(hh?.diagnosis?.code, 'power_reboot_loop');
  assert.equal(hh?.lastDisconnect?.initiator, 'remote_eof');
  assert.equal(hh?.counts24h?.powerResetBurst10m, 3);
  assert.equal(dev.diagnostics?.availability?.primaryAttribution?.category, 'power');
  assert.equal(dev.diagnostics?.availability?.primaryAttribution?.code, 'power_reboot_loop');

  const strongDropAttr = resolvePrimaryAttribution({
    relay: { counts24h: { networkOrSleep: 0, programCrash: 0, hotUpdate: 0, processRestarted: 0 }, onlinePct24h: 100 },
    robot: { reachablePct24h: 95, offlineCount24h: 3 },
    hardwareHealth: {
      wifiRssi: -51,
      lanPingLossPct: 0,
      counts24h: { otaChecks: 0, pingTimeouts: 0, abnormalDisconnects: 3, relayShutdowns: 0, normalDisconnects: 0 },
      diagnosis: { status: 'warn', code: 'tcp_drop_strong_wifi', label: '强信号异常断链', summary: 'Wi-Fi -51 dBm 信号正常，但 TCP 频繁异常中断' },
    },
  });
  assert.equal(strongDropAttr.category, 'network');
  assert.equal(strongDropAttr.code, 'tcp_drop_strong_wifi');
  assert.notEqual(strongDropAttr.code, 'wifi_weak');
});

test('Hub heartbeats replace a historical reset-loop warning with the current full-charge VBUS diagnosis', async () => {
  const store = new MemoryStore();
  const t0 = Date.parse('2026-12-30T12:00:00Z');
  const deviceId = 'stackchan-power';
  const hw = {
    deviceId: 'desk', firmwareVersion: '1', wifiRssi: -50,
    counts24h: { powerResets: 3, powerResetBurst10m: 3 },
  };
  async function beat(now, health) {
    const res = await recordDeviceHeartbeat(store, {
      now, hostId: 'home-host',
      body: { deviceId, role: 'relay', diagnostics: {
        hardwareHealth: { ...health, updatedAt: new Date(now).toISOString() },
      } },
    });
    assert.equal(res.ok, true);
    return getDevice(store, deviceId, { now });
  }
  const loop = await beat(t0, {
    ...hw, recentPowerResetBurst10m: 3, diagnosis: { status: 'warn', code: 'power_reboot_loop' },
  });
  assert.equal(loop.diagnostics.availability.primaryAttribution.code, 'power_reboot_loop');

  const clearWithoutDiagnosis = await beat(t0 + 1_000, { ...hw, recentPowerResetBurst10m: 0 });
  assert.notEqual(clearWithoutDiagnosis.diagnostics.hardwareHealth.diagnosis?.code, 'power_reboot_loop');
  assert.notEqual(clearWithoutDiagnosis.diagnostics.availability.primaryAttribution.code, 'power_reboot_loop');

  const diagnosis = {
    status: 'warn', code: 'external_power_lost_at_full_charge', label: '高电量下外接供电中断', summary: '未检测到外接 5V',
  };
  const battery = { level: 100, charging: false, discharging: true, vbusGood: false, voltageMv: 4180 };
  const current = await beat(t0 + 2_000, {
    ...hw, firmwareVersion: '2', recentPowerResetBurst10m: 0, diagnosis, battery,
  });
  const health = current.diagnostics.hardwareHealth;
  assert.deepEqual(health.battery, battery);
  assert.equal(health.batteryCharging, false);
  assert.equal(health.batteryLevel, 100);
  assert.equal(health.recentPowerResetBurst10m, 0);
  assert.equal(health.counts24h.powerResetBurst10m, 3);
  assert.deepEqual(health.diagnosis, diagnosis);
  assert.equal(current.diagnostics.availability.primaryAttribution.code, diagnosis.code);
  assert.notEqual(resolvePrimaryAttribution({ hardwareHealth: { counts24h: hw.counts24h } }).code, 'power_reboot_loop');
});

test('hardware projection keeps sample clocks independent of newer disconnects and sparse heartbeats', () => {
  const batteryAt = '2026-12-30T12:00:00.000Z';
  const sampled = '2026-12-30T12:06:00.000Z';
  const disconnected = '2026-12-30T12:07:00.000Z';
  const old = sanitizeHardwareHealth({
    updatedAt: disconnected, lastDisconnect: { at: disconnected }, batteryLevel: 8,
    telemetryUpdatedAt: batteryAt, batteryUpdatedAt: '2026-12-30T12:00:00Z', uptimeS: 10,
  });
  assert.equal(old.telemetryUpdatedAt, batteryAt);
  assert.equal(old.batteryUpdatedAt, batteryAt);
  const sparse = mergeHardwareHealth(old, {
    updatedAt: disconnected, telemetryUpdatedAt: sampled, batteryUpdatedAt: 'invalid', uptimeS: 370,
  });
  assert.equal(sparse.batteryUpdatedAt, batteryAt);
  assert.equal(sparse.telemetryUpdatedAt, sampled);
  assert.equal(sparse.batteryLevel, 8);
  const fresh = { updatedAt: sampled, telemetryUpdatedAt: sampled, batteryUpdatedAt: sampled,
    battery: { level: 81, voltageMv: 4020 }, uptimeS: 370 };
  const source = hardwareHealth => ({ diagnostics: { hardwareHealth } });
  for (const merged of [
    mergeHardwareHealth(old, fresh), mergeHardwareHealth(fresh, old),
    resolveLogicalHardwareHealth({ hardwareHealth: old }, [source(fresh)]),
    resolveLogicalHardwareHealth({ hardwareHealth: fresh }, [source(old)]),
    resolveLogicalHardwareHealth({ hardwareHealth: sparse }, [source(fresh)]),
  ]) {
    assert.equal(merged.updatedAt, disconnected);
    assert.equal(merged.batteryUpdatedAt, sampled);
    assert.equal(merged.telemetryUpdatedAt, sampled);
    assert.equal(merged.batteryLevel, 81);
    assert.equal(merged.battery.voltageMv, 4020);
    assert.equal(merged.uptimeS, 370);
  }
  const malformed = sanitizeHardwareHealth({ batteryLevel: 0, telemetryUpdatedAt: [], batteryUpdatedAt: 'invalid' });
  assert.equal(malformed.telemetryUpdatedAt, '');
  assert.equal(malformed.batteryUpdatedAt, '');
  const reset = mergeHardwareHealth(fresh, {
    ...old, telemetryUpdatedAt: disconnected, resetReason: 'brownout',
    diagnosis: { code: 'power_brownout', status: 'critical' },
  });
  assert.equal(reset.batteryLevel, 81);
  assert.equal(reset.diagnosis?.code, 'power_brownout');
  const legacy = mergeHardwareHealth({ updatedAt: batteryAt, batteryLevel: 8 },
    { updatedAt: disconnected, lastDisconnect: { at: disconnected } });
  assert.equal(legacy.telemetryUpdatedAt, batteryAt);
  assert.equal(legacy.batteryUpdatedAt, batteryAt);
});

test('Hub power projection bounds fields and preserves sparse or stale observations without mixing scopes', () => {
  const updatedAt = '2026-12-30T12:00:00.000Z';
  const later = '2026-12-30T12:01:00.000Z';
  const code = 'external_power_lost_at_full_charge';
  const old = {
    updatedAt, deviceId: 'desk', firmwareVersion: '1',
    battery: { level: 100, charging: false, discharging: true, vbusGood: false, voltageMv: 4180 },
    recentPowerResetBurst10m: 2, diagnosis: { status: 'warn', code },
  };
  for (const value of [-1, 0.1, true, '3', 100001]) {
    assert.equal(mergeHardwareHealth(old, { updatedAt: later, recentPowerResetBurst10m: value }).recentPowerResetBurst10m, 2);
  }
  assert.deepEqual(mergeHardwareHealth(old, { updatedAt: later, wifiRssi: -51, battery: [] }).battery, old.battery);
  assert.deepEqual(mergeHardwareHealth(old, {
    updatedAt: '2026-12-30T11:59:00Z', battery: { vbusGood: true },
  }).battery, old.battery);
  const malformed = sanitizeHardwareHealth({
    updatedAt, battery: { level: [], vbusGood: 'false', voltageMv: 5001, privateField: true },
    diagnosis: { status: 'warn', code: `${code}_extra` },
  });
  assert.equal(malformed.battery, null);
  assert.equal(malformed.diagnosis, null);
  assert.deepEqual(sanitizeHardwareHealth({ batteryLevel: 0, batteryCharging: false }).battery, {
    level: 0, charging: false, discharging: null, vbusGood: null, voltageMv: null,
  });

  for (const scope of [{ deviceId: 'other' }, { firmwareVersion: '2' }]) {
    const switched = mergeHardwareHealth(old, { updatedAt: later, ...scope });
    assert.equal(switched.battery, null);
    assert.equal(switched.recentPowerResetBurst10m, null);
    assert.equal(switched.diagnosis, null);
  }
  const logical = resolveLogicalHardwareHealth({ hardwareHealth: old }, [{
    diagnostics: { hardwareHealth: { updatedAt: later, battery: { vbusGood: true, voltageMv: 4190 } } },
  }]);
  assert.equal(logical.battery.vbusGood, true);
  assert.equal(logical.battery.voltageMv, 4190);
  assert.notEqual(logical.diagnosis?.code, code);
  const legacyCharging = mergeHardwareHealth(old, { updatedAt: later, batteryCharging: true });
  assert.notEqual(legacyCharging.diagnosis?.code, code);
});
