'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

const origLoad = Module._load;
Module._load = function (name, ...args) {
  return name === '@azure/functions' ? { app: { http() {} } } : origLoad.call(this, name, ...args);
};
const { handleGetHostTelemetry } = require('../src/functions/hostTelemetry');
const { opaqueMachineGroupId } = require('../src/lib/hostCapacity');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
Module._load = origLoad;

const HOST_A_TOKEN = 'synthetic-host-a-telemetry-token';
const HOST_B_TOKEN = 'synthetic-host-b-telemetry-token';

function makeRequest(query = {}, token = HOST_A_TOKEN) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null) params.set(k, String(v));
  }
  return {
    url: `https://hub.example/api/hosts/telemetry?${params.toString()}`,
    query: params,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  };
}

async function setupFixture(t) {
  const prevEnv = {
    HUB_SESSION_SECRET: process.env.HUB_SESSION_SECRET,
    HUB_MEMBERS_JSON: process.env.HUB_MEMBERS_JSON,
    HUB_HOST_TOKENS_JSON: process.env.HUB_HOST_TOKENS_JSON,
  };
  process.env.HUB_SESSION_SECRET = 'synthetic-telemetry-secret-for-tests';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner-1', displayName: 'Owner', role: 'owner', passcode: 'p1', allowedHosts: [] },
    { memberId: 'member-2', displayName: 'Member', role: 'member', passcode: 'p2', allowedHosts: ['host-a'] },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'host-a': HOST_A_TOKEN,
    'host-b': HOST_B_TOKEN,
  });
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));

  const nowMs = Date.now();
  const onlineIso = new Date(nowMs - 5_000).toISOString();
  const offlineIso = new Date(nowMs - 10 * 60_000).toISOString();
  const mgHome = `mg_${'1'.repeat(32)}`;

  await store.saveAgentNode({ agentId: 'host-a', allowedMembers: ['owner-1', 'member-2'], displayName: 'Home Copilot', adapterType: 'copilot-cli' });
  await store.saveAgentNode({ agentId: 'host-b', allowedMembers: ['owner-1'], displayName: 'Home DSH', adapterType: 'dsh' });

  await store.upsertHost({
    hostId: 'host-a',
    displayName: 'Home Copilot',
    adapterType: 'copilot-cli',
    machine: 'home-box-1',
    machineGroupId: mgHome,
    version: '0.2.147',
    bundleSha256: 'a'.repeat(64),
    startedAt: new Date(nowMs - 3_600_000).toISOString(),
    activeTurnsCount: 1,
    busy: true,
    loadSummary: {
      cpuPct: 20,
      memoryPct: 60,
      diskFreePct: 40,
      diskFreeGb: 120,
      eventLoopLagMs: 4,
      orphanWorktreesCount: 0,
      resourcePressure: 'none',
      sampledAtMs: nowMs - 10 * 60_000,
    },
  });
  Object.assign(store.hosts.get('host-a'), {
    lastSeenAt: offlineIso,
    machineGroupId: mgHome,
    loadHistory: [
      { cpuPct: 10, memoryPct: 60, diskFreePct: 40, diskFreeGb: 120, eventLoopLagMs: 3, orphanWorktreesCount: 0, resourcePressure: 'none', sampledAtMs: nowMs - 12 * 60_000 },
      { cpuPct: 20, memoryPct: 60, diskFreePct: 40, diskFreeGb: 120, eventLoopLagMs: 4, orphanWorktreesCount: 0, resourcePressure: 'none', sampledAtMs: nowMs - 10 * 60_000 },
    ],
    lastRecovery: {
      recoveredAt: new Date(nowMs - 90 * 60_000).toISOString(),
      offlineDurationMs: 1_800_000,
      processRestarted: false,
      reason: 'network_or_sleep',
      lastLoadBeforeOffline: {
        cpuPct: 10,
        memoryPct: 60,
        diskFreePct: 40,
        diskFreeGb: 120,
        eventLoopLagMs: 2,
        orphanWorktreesCount: 0,
        resourcePressure: 'none',
        sampledAtMs: nowMs - 120 * 60_000,
      },
    },
  });

  await store.upsertHost({
    hostId: 'host-b',
    displayName: 'Home DSH',
    adapterType: 'dsh',
    machine: 'home-box-1',
    machineGroupId: mgHome,
    version: '0.2.135',
    bundleSha256: 'b'.repeat(64),
    lastSeenAt: onlineIso,
    activeTurnsCount: 0,
    busy: false,
  });
  store.hosts.get('host-b').machineGroupId = mgHome;

  await store.createSession({
    sessionId: 's_owner_a',
    hostId: 'host-a',
    memberId: 'owner-1',
    title: 'Owner session',
  });
  await store.createSession({
    sessionId: 's_member_a',
    hostId: 'host-a',
    memberId: 'member-2',
    title: 'Member session',
  });

  const ownerAnom1 = await store.recordAnomaly({
    category: 'work_order_failure',
    severity: 'warn',
    source: 'test',
    memberId: 'owner-1',
    hostId: 'host-a',
    sessionId: 's_owner_a',
    message: 'owner-only failure on shared host-a',
    occurredAt: new Date(nowMs - 9 * 60_000).toISOString(),
  });
  await store.recordAnomaly({
    category: 'work_order_failure',
    severity: 'warn',
    source: 'test',
    memberId: 'owner-1',
    hostId: 'host-a',
    sessionId: 's_owner_a',
    message: 'owner-only failure on shared host-a',
    occurredAt: new Date(nowMs - 8 * 60_000).toISOString(),
  });
  const memberAnom = await store.recordAnomaly({
    category: 'runaway_turn',
    severity: 'warn',
    source: 'test',
    memberId: 'member-2',
    hostId: 'host-a',
    sessionId: 's_member_a',
    message: 'member-2 runaway turn',
    occurredAt: new Date(nowMs - 5 * 60_000).toISOString(),
  });
  const oldAnom = await store.recordAnomaly({
    category: 'work_order_failure',
    severity: 'warn',
    source: 'test',
    memberId: 'owner-1',
    hostId: 'host-a',
    sessionId: 's_owner_a',
    message: 'old anomaly outside 24h',
    now: nowMs - 48 * 3_600_000,
  });
  if (store.anomalies && store.anomalies.has(oldAnom.anomalyId)) {
    store.anomalies.get(oldAnom.anomalyId).lastSeenAt = new Date(nowMs - 48 * 3_600_000).toISOString();
  }

  return { store, mgHome, ownerAnomId: ownerAnom1.anomalyId, memberAnomId: memberAnom.anomalyId };
}

test('GET /api/hosts/telemetry returns full offline snapshot, loadHistory, lastRecovery, and recent anomalies', async (t) => {
  const { mgHome, ownerAnomId } = await setupFixture(t);
  const res = await handleGetHostTelemetry(makeRequest({ sessionId: 's_owner_a', hostId: 'host-a' }, HOST_A_TOKEN));
  assert.equal(res.status, 200);
  assert.equal(res.jsonBody.ok, true);
  assert.equal(res.jsonBody.hosts.length, 1);

  const host = res.jsonBody.hosts[0];
  assert.equal(host.hostId, 'host-a');
  assert.equal(host.online, false);
  assert.ok(host.offlineAgeMs >= 9 * 60_000);
  assert.equal(host.bundleSha256, 'a'.repeat(64));
  assert.equal(host.machineGroupId, mgHome);
  assert.equal(host.lastKnownLoad?.cpuPct, 20);
  assert.equal(host.lastKnownLoad?.memoryPct, 60);
  assert.equal(host.loadHistory.length, 2);
  assert.equal(host.lastRecovery?.reason, 'network_or_sleep');
  assert.equal(host.lastRecovery?.offlineDurationMs, 1_800_000);
  assert.equal(host.recentAnomalies.length, 2);
  const ownerAnom = host.recentAnomalies.find((a) => a.id === ownerAnomId);
  assert.ok(ownerAnom);
  assert.equal(ownerAnom.count, 2);
  assert.equal(ownerAnom.summary, 'owner-only failure on shared host-a');
});

test('GET /api/hosts/telemetry enforces host session ownership, member host ACL, and anomaly member isolation', async (t) => {
  const { mgHome, memberAnomId } = await setupFixture(t);

  // Wrong host token for session -> 403
  const forbidden = await handleGetHostTelemetry(makeRequest({ sessionId: 's_owner_a' }, HOST_B_TOKEN));
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.jsonBody.code, 'SESSION_FORBIDDEN');

  // Missing sessionId for host auth -> 400
  const missingSid = await handleGetHostTelemetry(makeRequest({}, HOST_A_TOKEN));
  assert.equal(missingSid.status, 400);
  assert.equal(missingSid.jsonBody.code, 'SESSION_ID_REQUIRED');

  // Member-2 only sees host-a and only its own anomalies (never owner-1's anomaly on shared host-a)
  const memberWithAnom = await handleGetHostTelemetry(makeRequest({ sessionId: 's_member_a', hostId: 'host-a' }, HOST_A_TOKEN));
  assert.equal(memberWithAnom.status, 200);
  assert.deepEqual(memberWithAnom.jsonBody.hosts[0].recentAnomalies.map((a) => a.id), [memberAnomId]);

  const memberRes = await handleGetHostTelemetry(makeRequest({ sessionId: 's_member_a', machineGroupId: mgHome, includeAnomalies: 'false' }, HOST_A_TOKEN));
  assert.equal(memberRes.status, 200);
  assert.deepEqual(memberRes.jsonBody.hosts.map((h) => h.hostId), ['host-a']);
  assert.equal(Object.hasOwn(memberRes.jsonBody.hosts[0], 'recentAnomalies'), false);

  const memberHidden = await handleGetHostTelemetry(makeRequest({ sessionId: 's_member_a', hostId: 'host-b' }, HOST_A_TOKEN));
  assert.equal(memberHidden.status, 404);
});

test('getHostUpdateReason and GET /api/hosts/telemetry explain same-version digest mismatches and clear ahead-of-release hosts', async (t) => {
  const { RECOMMENDED_ADAPTER_VERSIONS, getHostUpdateReason, isHostUpdateAvailable } = require('../src/lib/hostUpdates');
  const nowIso = new Date().toISOString();
  const releaseSha = '3b5ed34ca03b'.padEnd(64, '0');
  for (const adapterType of ['copilot-cli', 'dsh']) {
    const recVer = RECOMMENDED_ADAPTER_VERSIONS[adapterType];
    const release = { version: recVer, sha: releaseSha };
    // Same version + matching digest -> up to date
    assert.equal(getHostUpdateReason(adapterType, { lastSeenAt: nowIso, version: recVer, updateStatus: { mode: 'http', currentSha: '3b5ed34ca03b' } }, release), null);
    assert.equal(isHostUpdateAvailable(adapterType, { lastSeenAt: nowIso, version: recVer, updateStatus: { mode: 'http', currentSha: '3b5ed34ca03b' } }, release), false);
    // Same version + mismatched digest -> bundle_digest_mismatch
    assert.equal(getHostUpdateReason(adapterType, { lastSeenAt: nowIso, version: recVer, updateStatus: { mode: 'http', currentSha: 'c9300403ee0e', lastResult: 'up-to-date' } }, release), 'bundle_digest_mismatch');
    assert.equal(isHostUpdateAvailable(adapterType, { lastSeenAt: nowIso, version: recVer, updateStatus: { mode: 'http', currentSha: 'c9300403ee0e', lastResult: 'up-to-date' } }, release), true);
    // Ahead of recommended semver + different digest -> not outdated
    const [maj, min, patch] = recVer.split('.').map(Number);
    const aheadVer = `${maj}.${min}.${patch + 1}`;
    assert.equal(getHostUpdateReason(adapterType, { lastSeenAt: nowIso, version: aheadVer, updateStatus: { mode: 'http', currentSha: 'c9300403ee0e' } }, release), null);
    assert.equal(isHostUpdateAvailable(adapterType, { lastSeenAt: nowIso, version: aheadVer, updateStatus: { mode: 'http', currentSha: 'c9300403ee0e' } }, release), false);
    // Older semver -> version_outdated
    assert.equal(getHostUpdateReason(adapterType, { lastSeenAt: nowIso, version: '0.1.0' }, release), 'version_outdated');
  }

  // Verify GET /api/hosts/telemetry surfaces updateReason on outdated hosts
  await setupFixture(t);
  const res = await handleGetHostTelemetry(makeRequest({ sessionId: 's_owner_a', hostId: 'host-a' }, HOST_A_TOKEN));
  assert.equal(res.status, 200);
  const host = res.jsonBody.hosts[0];
  assert.equal(host.updateAvailable, true);
  assert.equal(host.updateReason, 'version_outdated');
});
