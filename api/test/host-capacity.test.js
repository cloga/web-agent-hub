'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeHostCapacity, compareHostCapacity, normalizeHostHeartbeatTelemetry, projectHostTelemetry,
  projectHostLoadDiagnostics, mergeStoredHostTelemetry, classifyDisconnectReason, createHostLoadComparator,
} = require('../src/lib/hostCapacity');
const { MemoryStore, AzureStorageStore } = require('../src/lib/store');
const noResources = { diskFreePct: null, diskFreeGb: null, orphanWorktreesCount: null };

test('host activity normalizes counts and ignores legacy limits', () => {
  assert.deepEqual(normalizeHostCapacity(), {
    activeTurnsCount: 0, busy: false,
  });
  for (const active of [0, 1, 4, 8, 16]) {
    assert.deepEqual(normalizeHostCapacity({ activeTurnsCount: active, maxRecommendedConcurrency: 4 }), {
      activeTurnsCount: active, busy: active > 0,
    });
  }
  assert.equal(normalizeHostCapacity({ activeTurnsCount: '2.9', queuedTurnsCount: '-2' }).activeTurnsCount, 2);
  for (const queuedTurnsCount of [null, '0', '3.8', -1, 0.5, false, NaN, Infinity]) {
    assert.equal(normalizeHostCapacity({ queuedTurnsCount }).queuedTurnsCount, null);
  }
  assert.equal(normalizeHostCapacity({ queuedTurnsCount: 0 }).queuedTurnsCount, 0);
  for (const host of [{ busy: true }, { status: 'busy' }, { workspaceTree: [{ sessions: [{ busy: true }] }] }]) {
    assert.deepEqual(normalizeHostCapacity(host), { activeTurnsCount: null, busy: true });
    assert.equal(compareHostCapacity(host, { activeTurnsCount: 1 }), 0);
  }
  assert.deepEqual(normalizeHostCapacity({ activeTurnsCount: null, busy: false }), {
    activeTurnsCount: null, busy: false,
  });
  assert.deepEqual(normalizeHostCapacity({ drainingSessionIds: ['session'] }), {
    activeTurnsCount: null, draining: true, busy: true,
  });
  assert.equal(normalizeHostCapacity({ activeTurnsCount: 0, busy: true }).busy, false);
  assert.equal(normalizeHostCapacity({ activeTurnsCount: 1, busy: false }).busy, true);
});

test('automatic game lineups rank active turns on both adapters and reserve virtual seats without mutating telemetry', () => {
  const { pickRandomLineup } = require('../src/lib/gameEngine');
  for (const adapterType of ['copilot-cli', 'dsh']) {
    const agents = [
      { hostId: 'small', adapterType, online: true, activeTurnsCount: 4 },
      { hostId: 'medium', adapterType, online: true, activeTurnsCount: 5 },
      { hostId: 'large', adapterType, online: true, activeTurnsCount: 8 },
      { hostId: 'bad', adapterType, online: true, activeTurnsCount: 0, controlPlane: { sdkAvailable: false } },
    ];
    const before = structuredClone(agents);
    const lineup = pickRandomLineup({ availableAgents: agents, aiCount: 3 });
    assert.equal(lineup[0].hostId, 'small');
    assert.deepEqual(lineup.map((seat) => seat.hostId).sort(), ['medium', 'small', 'small']);
    assert.deepEqual(agents, before);
  }
});

test('routing compares active counts without ranking draining or legacy limits', () => {
  const hosts = [
    { hostId: 'sixteen', activeTurnsCount: 16, maxRecommendedConcurrency: 32 },
    { hostId: 'eight', activeTurnsCount: 8, maxRecommendedConcurrency: 32 },
    { hostId: 'four', activeTurnsCount: 4, maxRecommendedConcurrency: 4 },
    { hostId: 'draining', activeTurnsCount: 0, draining: true },
  ];
  assert.deepEqual(hosts.sort(compareHostCapacity).map((host) => host.hostId), [
    'draining', 'four', 'eight', 'sixteen',
  ]);
  assert.equal(compareHostCapacity({ activeTurnsCount: 4, maxConcurrency: 4 }, { activeTurnsCount: 4, maxRecommendedConcurrency: 8 }), 0);
});

test('memory and Azure heartbeat storage omit legacy limits, including from old Azure rows', async () => {
  const azure = Object.create(AzureStorageStore.prototype);
  azure._ensureInit = async () => {};
  let entity;
  azure.hostsTable = {
    getEntity: async () => { if (!entity) throw { statusCode: 404 }; return entity; },
    upsertEntity: async (value) => { entity = structuredClone(value); },
    async *listEntities() { yield entity; },
  };
  for (const store of [new MemoryStore(), azure]) {
    const saved = await store.upsertHost({
      hostId: 'worker', activeTurnsCount: '3.9', queuedTurnsCount: -1,
      maxRecommendedConcurrency: 8, loadState: 'idle', busy: false,
    });
    for (const [key, value] of Object.entries({
      activeTurnsCount: 3, queuedTurnsCount: null, busy: true,
    })) assert.equal(saved[key], value, key);
    if (store === azure) {
      entity.payloadJson = JSON.stringify({ ...JSON.parse(entity.payloadJson), maxRecommendedConcurrency: 8, loadState: 'available' });
    }
    const [listed] = await store.listHosts();
    assert.equal(listed.activeTurnsCount, 3);
    for (const record of [saved, listed]) {
      assert.equal(Object.hasOwn(record, 'maxRecommendedConcurrency'), false);
      assert.equal(Object.hasOwn(record, 'loadState'), false);
    }
    const draining = await store.upsertHost({ hostId: 'worker', drainingSessionIds: ['session'] });
    assert.equal(draining.activeTurnsCount, null);
    assert.equal(draining.busy, true);
    assert.equal(draining.draining, true);
  }
  const legacy = { hostId: 'worker', busy: true, activeTurnsCount: 1, maxRecommendedConcurrency: 4, loadState: 'available' };
  for (const queuedTurnsCount of [undefined, 0, 3]) {
    entity.payloadJson = JSON.stringify({ ...legacy, queuedTurnsCount });
    const [unmeasured] = await azure.listHosts();
    assert.equal(unmeasured.activeTurnsCount, null);
    assert.equal(unmeasured.busy, true);
    const refreshed = await azure.upsertHost({ hostId: 'worker', displayName: 'Renamed' });
    assert.equal(refreshed.activeTurnsCount, null);
    assert.equal(refreshed.busy, true);
  }
  entity.payloadJson = JSON.stringify({ ...legacy, activeTurnsCount: 0, draining: true, queuedTurnsCount: 0 });
  const [unmeasuredDrain] = await azure.listHosts();
  assert.equal(unmeasuredDrain.activeTurnsCount, null);
  assert.equal(unmeasuredDrain.draining, true);
  assert.equal(unmeasuredDrain.busy, true);
  assert.ok(compareHostCapacity(unmeasuredDrain, { activeTurnsCount: 0 }) > 0);
  const refreshedDrain = await azure.upsertHost({ hostId: 'worker', displayName: 'Renamed' });
  assert.equal(refreshedDrain.activeTurnsCount, null);
  assert.equal(refreshedDrain.draining, true);
  await azure.upsertHost({ hostId: 'worker', activeTurnsCount: 0, draining: true });
  const [measuredDrain] = await azure.listHosts();
  assert.equal(measuredDrain.activeTurnsCount, 0);
  assert.equal(measuredDrain.draining, true);
  const measured = await azure.upsertHost({ hostId: 'worker', activeTurnsCount: 1, queuedTurnsCount: 3 });
  assert.equal(measured.activeTurnsCount, 1);
  assert.equal((await azure.listHosts())[0].activeTurnsCount, 1);

  const metrics = { cpuPct: 0, memoryPct: 80, diskFreePct: 4, diskFreeGb: 5, orphanWorktreesCount: 7 };
  const sample = { ...metrics, sampledAtMs: Date.now() - 10_000 };
  const machineGroupId = 'mg_' + 'cd'.repeat(16);
  const reported = await azure.upsertHost({
    hostId: 'worker', queuedTurnsCount: 0, machineGroupId, loadSummary: { ...sample, raw: 'private' },
  });
  const persisted = JSON.parse(entity.payloadJson);
  assert.deepEqual(persisted.loadSummary, sample);
  assert.equal(persisted.machineGroupId, machineGroupId);
  assert.equal((await azure.getHost('worker')).queuedTurnsCount, 0);
  assert.deepEqual(projectHostTelemetry((await azure.listHosts())[0], Date.parse(reported.lastSeenAt)), {
    queuedTurnsCount: 0, machineGroupId, loadSummary: { ...metrics, freshness: 'fresh' }, resourcePressure: 'disk_low',
  });
  await azure.upsertHost({ hostId: 'worker', queuedTurnsCount: null, machineGroupId: null, loadSummary: null });
  assert.equal((await azure.getHost('worker')).loadSummary, null);
  assert.equal((await azure.getHost('worker')).machineGroupId, null);
});

test('host telemetry preserves measured zero, expires by sample age, and rejects raw values', () => {
  const now = 1_800_000_000_000;
  const opaque = 'mg_' + 'e9'.repeat(16);
  const unknown = { cpuPct: 'unknown', memoryPct: 'unknown', ...noResources, freshness: 'unknown' };
  const input = {
    queuedTurnsCount: 0,
    machineGroupId: opaque,
    loadSummary: { cpuPct: 0, memoryPct: 70, freshness: 'fresh', ageMs: 20_000, hostname: 'do-not-copy' },
  };
  const record = normalizeHostHeartbeatTelemetry(input, now);
  assert.deepEqual(record, {
    machineGroupId: opaque,
    loadSummary: { cpuPct: 0, memoryPct: 70, ...noResources, sampledAtMs: now - 20_000 },
  });
  const host = { ...record, queuedTurnsCount: 0, lastSeenAt: new Date(now).toISOString() };
  assert.deepEqual(projectHostTelemetry(host, now + 40_000), {
    queuedTurnsCount: 0, machineGroupId: opaque,
    loadSummary: { cpuPct: 0, memoryPct: 70, ...noResources, freshness: 'fresh' }, resourcePressure: 'none',
  });
  assert.deepEqual(projectHostTelemetry(host, now + 40_001).loadSummary, unknown);
  assert.deepEqual(projectHostTelemetry(host, now + 90_001), {
    queuedTurnsCount: null, machineGroupId: opaque, loadSummary: unknown, resourcePressure: 'none',
  });
  for (const ageMs of [undefined, -1, 60_001, '0']) {
    assert.equal(normalizeHostHeartbeatTelemetry({ ...input, loadSummary: { ...input.loadSummary, ageMs } }, now).loadSummary, null);
  }
  assert.deepEqual(normalizeHostHeartbeatTelemetry({
    machineGroupId: 'aa'.repeat(16),
    loadSummary: { ...input.loadSummary, cpuPct: 1.7, diskFreePct: 101, diskFreeGb: '4', orphanWorktreesCount: -1 },
  }, now), {
    machineGroupId: null,
    loadSummary: { cpuPct: 'unknown', memoryPct: 70, ...noResources, sampledAtMs: now - 20_000 },
  });
});

test('host telemetry tolerates a slightly faster writer clock without reviving expired samples', () => {
  const now = 1_800_000_000_000;
  const seenAt = now + 2_000;
  const host = {
    lastSeenAt: new Date(seenAt).toISOString(),
    queuedTurnsCount: 2,
    loadSummary: { cpuPct: 0, memoryPct: 70, sampledAtMs: seenAt - 1_000 },
  };
  const unknown = { cpuPct: 'unknown', memoryPct: 'unknown', ...noResources, freshness: 'unknown' };
  assert.deepEqual(projectHostTelemetry(host, now), {
    queuedTurnsCount: 2, loadSummary: { cpuPct: 0, memoryPct: 70, ...noResources, freshness: 'fresh' }, resourcePressure: 'none',
  });
  assert.deepEqual(projectHostTelemetry({
    ...host, loadSummary: { ...host.loadSummary, sampledAtMs: seenAt - 60_001 },
  }, now), { queuedTurnsCount: 2, loadSummary: unknown, resourcePressure: 'none' });
  assert.deepEqual(projectHostTelemetry(host, now - 10_000),
    { queuedTurnsCount: null, loadSummary: unknown, resourcePressure: 'none' });
});

test('fresh resource pressure uses inclusive RAM/percent and strict free GiB boundaries', () => {
  const now = 1_800_000_000_000;
  for (const [memoryPct, diskFreePct, diskFreeGb, expected] of [
    [80, 5.01, 2, 'none'], [90, 5.01, 2, 'memory_high'], [80, 5, 2, 'disk_low'],
    [80, null, 1.999, 'disk_low'], [90, 0, 0, 'critical'], [undefined, 0, 0, 'disk_low'],
  ]) {
    const host = { lastSeenAt: new Date(now).toISOString(),
      loadSummary: { memoryPct, diskFreePct, diskFreeGb, sampledAtMs: now } };
    assert.equal(projectHostTelemetry(host, now).resourcePressure, expected);
    assert.equal(projectHostTelemetry(host, now + 60_001).resourcePressure, 'none');
  }
});
test('load routing keeps fresh low load ahead of unknown, respects backlog and avoids a saturated machine', () => {
  const now = 1_800_000_000_000;
  const node = (hostId, cpuPct, { ageMs = 0, activeTurnsCount = 0, queuedTurnsCount = 0 } = {}) => ({
    hostId, lastSeenAt: new Date(now).toISOString(), activeTurnsCount, queuedTurnsCount,
    ...(cpuPct === undefined ? {} : { loadSummary: { cpuPct, memoryPct: 10, sampledAtMs: now - ageMs } }),
  });
  const hosts = [
    node('saturated', 90), node('backlog', 0, { queuedTurnsCount: 3 }),
    node('missing'), node('stale', 0, { ageMs: 60_001 }),
    node('active', 20, { activeTurnsCount: 1 }), node('fresh', 20),
  ];
  const compare = createHostLoadComparator(hosts, now);
  assert.deepEqual(hosts.sort((a, b) => compare(a, b) || a.hostId.localeCompare(b.hostId)).map((h) => h.hostId),
    ['fresh', 'missing', 'stale', 'active', 'backlog', 'saturated']);
  const unknownQueue = node('unknown-queue', 0, { queuedTurnsCount: null });
  const knownIdle = node('known-idle', 20);
  assert.ok(createHostLoadComparator([unknownQueue, knownIdle], now)(knownIdle, unknownQueue) < 0);
});

test('Azure heartbeat CAS persists the first outstanding update and resets it at convergence', async (t) => {
  const azure = Object.create(AzureStorageStore.prototype);
  azure._ensureInit = async () => {};
  let entity;
  azure.hostsTable = {
    getEntity: async () => { if (!entity) throw { statusCode: 404 }; return entity; },
    createEntity: async (value) => { entity = { ...value, etag: 'initial' }; },
    updateEntity: async (value, _mode, { etag }) => {
      assert.equal(etag, entity.etag);
      entity = { ...value, etag: `${etag}-next` };
    },
  };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const heartbeat = (updateStatus) => azure.upsertHost({
    hostId: 'worker', version: '1.0.0', ...(updateStatus ? { updateStatus } : {}),
  }, { isUpdateAvailable: (record) => record.updateStatus?.currentSha !== 'current' });
  const first = await heartbeat({ currentSha: 'previous' });
  t.mock.timers.tick(86_400_000);
  assert.equal((await heartbeat()).updateAvailableSince, first.lastSeenAt);
  assert.equal((await azure.getHost('worker')).updateAvailableSince, first.lastSeenAt);
  assert.equal((await heartbeat({ currentSha: 'current' })).updateAvailableSince, null);
  assert.equal((await heartbeat()).updateAvailableSince, null);
  assert.equal((await azure.getHost('worker')).updateAvailableSince, null);
});

test('synthetic heavy jobs reduce same-machine overlap and waiting without double-counting machine samples', () => {
  const now = 1_800_000_000_000;
  const groupA = 'mg_' + 'a'.repeat(32);
  const groupB = 'mg_' + 'b'.repeat(32);
  const hosts = [
    ['a-1', groupA, 50], ['a-2', groupA, 50], ['b-1', groupB, 70],
  ].map(([hostId, machineGroupId, cpuPct]) => ({
    hostId, machineGroupId, activeTurnsCount: 0, queuedTurnsCount: 0, lastSeenAt: new Date(now).toISOString(),
    loadSummary: { cpuPct, memoryPct: 30, sampledAtMs: now },
  }));
  function simulate(comparator) {
    const pool = structuredClone(hosts);
    const availableAt = new Map();
    const assigned = [];
    let overlaps = 0;
    let wait = 0;
    // Two ten-tick jobs arrive at time zero, with the first admission visible to the second route.
    for (let i = 0; i < 2; i++) {
      const compare = comparator(pool);
      const [chosen] = pool.sort((a, b) => compare(a, b) || a.hostId.localeCompare(b.hostId));
      assigned.push(chosen.hostId);
      const start = availableAt.get(chosen.machineGroupId) || 0;
      if (start > 0) overlaps++;
      wait += start;
      availableAt.set(chosen.machineGroupId, start + 10);
      chosen.activeTurnsCount++;
    }
    return { assigned, overlaps, wait };
  }
  assert.deepEqual(simulate(() => compareHostCapacity), { assigned: ['a-1', 'a-2'], overlaps: 1, wait: 10 });
  assert.deepEqual(simulate((pool) => createHostLoadComparator(pool, now)), { assigned: ['a-1', 'b-1'], overlaps: 0, wait: 0 });
});

test('host load diagnostics preserve bounded loadHistory, offline lastKnownLoad, eventLoopLagMs and recovery attribution', async () => {
  const store = new MemoryStore();
  const base = Date.parse('2026-04-01T00:00:00.000Z');
  const startA = '2026-03-31T23:00:00.000Z';
  const startB = '2026-04-01T00:10:00.000Z';

  // Push 7 samples to verify bounded history (max 5) and eventLoopLagMs retention.
  for (let i = 0; i < 7; i++) {
    const ts = base + i * 10_000;
    const raw = normalizeHostHeartbeatTelemetry({
      loadSummary: {
        cpuPct: 40 + i * 10, memoryPct: 80 + (i >= 5 ? 10 : 0),
        diskFreePct: 25, diskFreeGb: 40, orphanWorktreesCount: 0,
        eventLoopLagMs: 120 + i * 100, freshness: 'fresh', ageMs: 0,
      },
      queuedTurnsCount: 1,
    }, ts);
    await store.upsertHost({
      hostId: 'h-home', ownerUserId: 'u1', startedAt: startA,
      lastSeenAt: new Date(ts).toISOString(), ...raw,
    });
  }
  const storedBeforeDrop = await store.getHost('h-home');
  assert.equal(storedBeforeDrop.loadHistory.length, 5);
  assert.equal(storedBeforeDrop.loadHistory[0].cpuPct, 60);
  assert.equal(storedBeforeDrop.loadHistory[4].cpuPct, 100);
  assert.equal(storedBeforeDrop.loadHistory[4].memoryPct, 90);
  assert.equal(storedBeforeDrop.loadHistory[4].eventLoopLagMs, 720);

  // While online, diagnostics omit lastKnownLoad and lastRecovery.
  const storedLastSeenMs = Date.parse(storedBeforeDrop.lastSeenAt);
  assert.deepEqual(projectHostLoadDiagnostics(storedBeforeDrop, storedLastSeenMs + 5_000), {});

  // After going offline (> 90s), diagnostics surface lastKnownLoad with ageMs.
  const offlineCheckTs = storedLastSeenMs + 120_000;
  const offlineDiag = projectHostLoadDiagnostics(storedBeforeDrop, offlineCheckTs);
  assert.equal(offlineDiag.lastKnownLoad.cpuPct, 100);
  assert.equal(offlineDiag.lastKnownLoad.memoryPct, 90);
  assert.equal(offlineDiag.lastKnownLoad.eventLoopLagMs, 720);
  assert.equal(offlineDiag.lastKnownLoad.ageMs, Math.max(0, Math.round(offlineCheckTs - storedBeforeDrop.loadHistory[4].sampledAtMs)));
  assert.equal(offlineDiag.lastRecovery, undefined);

  // Reconnect with a new startedAt after high load -> suspected_overload_crash.
  const reconnectTs = storedLastSeenMs + 300_000;
  const mergedCrash = mergeStoredHostTelemetry(storedBeforeDrop, {
    hostId: 'h-home', startedAt: startB, lastSeenAt: new Date(reconnectTs).toISOString(),
    ...normalizeHostHeartbeatTelemetry({
      loadSummary: { cpuPct: 20, memoryPct: 40, ...noResources, eventLoopLagMs: 15, freshness: 'fresh', ageMs: 0 },
    }, reconnectTs),
  }, reconnectTs);
  assert.equal(mergedCrash.lastRecovery.reason, 'suspected_overload_crash');
  assert.equal(mergedCrash.lastRecovery.offlineDurationMs, 300_000);
  assert.equal(mergedCrash.lastRecovery.lastLoadBeforeOffline.cpuPct, 100);
  assert.equal(mergedCrash.lastRecovery.lastLoadBeforeOffline.eventLoopLagMs, 720);

  const recoveredHost = { ...mergedCrash, lastSeenAt: new Date(reconnectTs).toISOString() };
  const diagAfterRecovery = projectHostLoadDiagnostics(recoveredHost, reconnectTs + 60_000);
  assert.equal(diagAfterRecovery.lastKnownLoad, undefined);
  assert.equal(diagAfterRecovery.lastRecovery.reason, 'suspected_overload_crash');

  // Recovery expires after 24h TTL.
  assert.deepEqual(projectHostLoadDiagnostics(recoveredHost, reconnectTs + 24 * 60 * 60 * 1000 + 1).lastRecovery, undefined);

  // Classification edge cases: same startedAt -> network_or_sleep; low load + new startedAt -> process_restarted.
  assert.equal(classifyDisconnectReason({
    processRestarted: false,
    lastLoadBeforeOffline: { cpuPct: 100, memoryPct: 90 },
  }), 'network_or_sleep');
  assert.equal(classifyDisconnectReason({
    processRestarted: true,
    lastLoadBeforeOffline: { cpuPct: 30, memoryPct: 50, eventLoopLagMs: 20 },
  }), 'process_restarted');
  assert.equal(classifyDisconnectReason({
    processRestarted: true,
    lastLoadBeforeOffline: { cpuPct: 20, memoryPct: 40, eventLoopLagMs: 1_200 },
  }), 'suspected_overload_crash');
});

test('memory_high and memoryPct >= 90 hosts are deprioritized behind healthy hosts with fallback when all pressured', () => {
  const now = Date.now();
  const isoNow = new Date(now).toISOString();

  // compareHostCapacity deprioritizes memory_high and memoryPct >= 90 even if idle vs busy healthy host.
  const memHighIdle = { hostId: 'mem-high-idle', activeTurnsCount: 0, resourcePressure: 'memory_high' };
  const mem90Idle = { hostId: 'mem-90-idle', activeTurnsCount: 0, lastSeenAt: isoNow, loadSummary: { cpuPct: 10, memoryPct: 90, sampledAtMs: now } };
  const healthyBusy = { hostId: 'healthy-busy', activeTurnsCount: 3, lastSeenAt: isoNow, loadSummary: { cpuPct: 40, memoryPct: 60, sampledAtMs: now } };
  assert.ok(compareHostCapacity(healthyBusy, memHighIdle) < 0);
  assert.ok(compareHostCapacity(healthyBusy, mem90Idle) < 0);
  // Fallback when all hosts are pressured: still ranks by active turns.
  const memHighBusy = { hostId: 'mem-high-busy', activeTurnsCount: 2, resourcePressure: 'memory_high' };
  assert.ok(compareHostCapacity(memHighIdle, memHighBusy) < 0);

  // createHostLoadComparator deprioritizes explicit resourcePressure === 'memory_high' even without fresh loadSummary.
  const hosts = [
    { hostId: 'pressured', activeTurnsCount: 0, queuedTurnsCount: 0, resourcePressure: 'memory_high', lastSeenAt: isoNow },
    { hostId: 'healthy', activeTurnsCount: 2, queuedTurnsCount: 1, lastSeenAt: isoNow, loadSummary: { cpuPct: 50, memoryPct: 70, sampledAtMs: now } },
  ];
  const cmp = createHostLoadComparator(hosts, now);
  assert.ok(cmp(hosts[1], hosts[0]) < 0, 'healthy host must rank ahead of resourcePressure=memory_high host');
  // Even if comparePriority prefers the pressured host, saturated backpressure still wins.
  assert.ok(cmp(hosts[1], hosts[0], () => 1) < 0);
});


