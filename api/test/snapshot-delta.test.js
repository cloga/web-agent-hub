'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const {
  DEFAULT_DELTA_LISTS,
  CLUSTER_TOPOLOGY_DELTA_LISTS,
  diffSnapshot,
  applySnapshotDelta,
  createSnapshotSender,
  createDeltaWindowCache,
} = require('../src/lib/snapshotDelta');
const { EVENT_TYPES } = require('../src/lib/protocol');

const routes = new Map();
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === '@azure/functions') {
    return { app: { http: (_, route) => routes.set(route.route, route) } };
  }
  return originalLoad.call(this, request, ...args);
};
require('../src/functions/clusterTopology');
Module._load = originalLoad;

const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');

const topologyRoute = routes.get('cluster/topology');
const cordonRoute = routes.get('cluster/hosts/{hostId}/cordon');

function roundTripJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function clusterFixture(t) {
  const prevEnv = process.env;
  process.env = {
    ...prevEnv,
    HUB_SESSION_SECRET: 'snapshot-delta-test-secret',
    HUB_HOST_TOKENS_JSON: '{"worker-a":"host-token-a","worker-b":"host-token-b"}',
    HUB_MEMBERS_JSON: JSON.stringify([
      { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      { memberId: 'owner-2', role: 'owner', allowedHosts: ['*'] },
      { memberId: 'family', role: 'family', allowedHosts: ['*'] },
    ]),
  };
  delete process.env.HUB_STORAGE_CONNECTION_STRING;
  delete process.env.HUB_OWNER_GITHUB_LOGIN;
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => {
    resetStoreForTest();
    process.env = prevEnv;
  });
  const cookieHeader = (memberId) => new Headers({
    cookie: buildSessionCookie(signSessionToken(memberId)),
  });
  const topologyReq = ({ memberId = 'owner', query, url } = {}) => ({
    headers: cookieHeader(memberId),
    ...(query !== undefined ? { query } : {}),
    ...(url !== undefined ? { url } : {}),
  });
  const cordonReq = (hostId, body, memberId = 'owner') => ({
    headers: cookieHeader(memberId),
    params: { hostId },
    json: async () => body,
  });
  return { store, topologyReq, cordonReq };
}

test('DEFAULT_DELTA_LISTS and protocol EVENT_TYPES export expected identifiers', () => {
  assert.deepEqual(DEFAULT_DELTA_LISTS, {
    hosts: 'hostId',
    machines: 'machineGroupId',
    nodes: 'agentId',
    sessions: 'sessionId',
    devices: 'deviceId',
    workOrders: 'workOrderId',
  });
  assert.deepEqual(CLUSTER_TOPOLOGY_DELTA_LISTS, {
    machines: 'machineId',
    runtimes: 'hostId',
  });
  assert.equal(EVENT_TYPES.HOST_TOPOLOGY_DELTA, 'host.topology_delta');
});

test('diffSnapshot and applySnapshotDelta roundtrip hosts, machines, nodes, sessions, devices, and workOrders', () => {
  const prev = {
    version: 1,
    obsolete: 'remove-me',
    meta: { region: 'eastus', count: 2 },
    hosts: [
      { hostId: 'h1', online: true, cpuPct: 10 },
      { hostId: 'h2', online: true, cpuPct: 20 },
    ],
    machines: [
      { machineGroupId: 'mg_1', label: 'desk', cpuPct: 10 },
      { machineGroupId: 'mg_2', label: 'lab', cpuPct: 20 },
    ],
    nodes: [
      { agentId: 'a1', status: 'idle' },
    ],
    sessions: [
      { sessionId: 's1', title: 'First', active: false },
      { sessionId: 's2', title: 'Second', active: true },
    ],
    devices: [
      { deviceId: 'd1', online: true, volume: 60 },
      { deviceId: 'd2', online: false, volume: 0 },
    ],
    workOrders: [
      { workOrderId: 'wo1', state: 'queued' },
    ],
  };

  const next = {
    version: 2,
    addedFlag: true,
    meta: { region: 'eastus', count: 3 },
    hosts: [
      { hostId: 'h1', online: true, cpuPct: 45 },
      { hostId: 'h2', online: true, cpuPct: 20 },
    ],
    machines: [
      { machineGroupId: 'mg_2', label: 'lab', cpuPct: 20 },
      { machineGroupId: 'mg_1', label: 'desk', cpuPct: 10 },
    ],
    nodes: [
      { agentId: 'a1', status: 'idle' },
      { agentId: 'a2', status: 'busy' },
    ],
    sessions: [
      { sessionId: 's2', title: 'Second', active: false },
    ],
    devices: [
      { deviceId: 'd1', online: true, volume: 60 },
      { deviceId: 'd2', online: true, volume: 80 },
    ],
    workOrders: [],
  };

  const delta = diffSnapshot(prev, next);
  assert.ok(delta);

  // Top-level set & unset
  assert.deepEqual(delta.set, { version: 2, addedFlag: true, meta: { region: 'eastus', count: 3 } });
  assert.deepEqual(delta.unset, ['obsolete']);

  // hosts: field changed, order & membership unchanged -> NO order field
  assert.deepEqual(delta.lists.hosts, {
    upsert: [{ hostId: 'h1', online: true, cpuPct: 45 }],
  });
  assert.equal(delta.lists.hosts.order, undefined);
  assert.equal(delta.lists.hosts.remove, undefined);

  // machines: reordered only -> ONLY order field
  assert.deepEqual(delta.lists.machines, {
    order: ['mg_2', 'mg_1'],
  });

  // nodes: inserted -> upsert + order
  assert.deepEqual(delta.lists.nodes, {
    upsert: [{ agentId: 'a2', status: 'busy' }],
    order: ['a1', 'a2'],
  });

  // sessions: removed s1, updated s2 -> remove + upsert + order
  assert.deepEqual(delta.lists.sessions, {
    upsert: [{ sessionId: 's2', title: 'Second', active: false }],
    remove: ['s1'],
    order: ['s2'],
  });

  // devices: updated d2 only -> upsert only, no order
  assert.deepEqual(delta.lists.devices, {
    upsert: [{ deviceId: 'd2', online: true, volume: 80 }],
  });

  // workOrders: cleared -> remove + empty order
  assert.deepEqual(delta.lists.workOrders, {
    remove: ['wo1'],
    order: [],
  });

  const wireDelta = roundTripJson(delta);
  const applied = applySnapshotDelta(prev, wireDelta);
  assert.deepEqual(applied, next);

  // Verify purity: prev was not mutated
  assert.equal(prev.hosts[0].cpuPct, 10);
  assert.equal(prev.obsolete, 'remove-me');
});

test('diffSnapshot returns null for deeply identical snapshots and handles undefined keys cleanly', () => {
  const snapA = {
    count: 2,
    nested: { a: [1, { b: true }] },
    hosts: [{ hostId: 'h1', tags: ['win', 'gpu'] }],
  };
  const snapB = {
    count: 2,
    nested: { a: [1, { b: true }] },
    hosts: [{ hostId: 'h1', tags: ['win', 'gpu'] }],
    ignored: undefined,
  };
  assert.equal(diffSnapshot(snapA, snapB), null);

  // Transitioning a defined key to undefined emits unset so JSON wire roundtrip stays faithful
  const d = diffSnapshot({ a: 1, b: 2 }, { a: 1, b: undefined });
  assert.deepEqual(d, { unset: ['b'] });
  assert.deepEqual(applySnapshotDelta({ a: 1, b: 2 }, roundTripJson(d)), { a: 1 });
});

test('diffSnapshot falls back safely to set[key] when a list lacks valid unique string IDs', () => {
  const invalidCases = [
    // Missing ID
    [[{ hostId: 'h1' }], [{ hostId: 'h1' }, { name: 'no-id' }]],
    // Empty string ID
    [[{ hostId: 'h1' }], [{ hostId: '' }]],
    // Non-string ID
    [[{ hostId: 'h1' }], [{ hostId: 123 }]],
    // Duplicate IDs
    [[{ hostId: 'h1' }], [{ hostId: 'h1', v: 1 }, { hostId: 'h1', v: 2 }]],
    // Non-object entry
    [[{ hostId: 'h1' }], ['raw-string']],
  ];

  for (const [prevHosts, nextHosts] of invalidCases) {
    const prev = { hosts: prevHosts };
    const next = { hosts: nextHosts };
    const delta = diffSnapshot(prev, next);
    assert.ok(delta?.set?.hosts, 'expected fallback to delta.set.hosts');
    assert.equal(delta.lists, undefined);
    assert.deepEqual(applySnapshotDelta(prev, roundTripJson(delta)), next);
  }

  // Identical invalid lists still suppress diff
  const dup = { hosts: [{ hostId: 'dup', n: 1 }, { hostId: 'dup', n: 2 }] };
  assert.equal(diffSnapshot(dup, roundTripJson(dup)), null);
});

test('applySnapshotDelta fails closed (returns null) on corrupt, mismatched, or unsafe deltas', () => {
  const base = {
    hosts: [
      { hostId: 'h1', v: 1 },
      { hostId: 'h2', v: 1 },
    ],
  };

  const invalidDeltas = [
    // Unknown list key
    { lists: { unknownList: { upsert: [{ id: '1' }] } } },
    // Missing list in prev
    { lists: { devices: { upsert: [{ deviceId: 'd1' }] } } },
    // Invalid upsert item (missing/empty/non-string ID)
    { lists: { hosts: { upsert: [{ name: 'missing-id' }] } } },
    { lists: { hosts: { upsert: [{ hostId: '' }] } } },
    { lists: { hosts: { upsert: [{ hostId: 42 }] } } },
    // Duplicate upsert ID
    { lists: { hosts: { upsert: [{ hostId: 'h1', v: 2 }, { hostId: 'h1', v: 3 }] } } },
    // Removing nonexistent ID
    { lists: { hosts: { remove: ['h999'] } } },
    // Duplicate remove ID
    { lists: { hosts: { remove: ['h1', 'h1'] } } },
    // Contradictory remove and upsert for same ID
    { lists: { hosts: { remove: ['h1'], upsert: [{ hostId: 'h1', v: 2 }] } } },
    // Missing order entry
    { lists: { hosts: { order: ['h1'] } } },
    // Duplicate order entry
    { lists: { hosts: { order: ['h1', 'h1'] } } },
    // Unknown order entry
    { lists: { hosts: { order: ['h1', 'h3'] } } },
    // Conflicting top-level set and lists on same key
    { set: { hosts: [] }, lists: { hosts: { order: ['h1', 'h2'] } } },
    // Conflicting set and unset on same key
    { set: { version: 2 }, unset: ['version'] },
    // Malformed field shapes
    { set: ['not-an-object'] },
    { unset: 'not-an-array' },
    { lists: null },
    // Prototype pollution attempts
    JSON.parse('{"set":{"__proto__":{"polluted":true}}}'),
    { unset: ['constructor'] },
    JSON.parse('{"lists":{"prototype":{}}}'),
  ];

  for (const bad of invalidDeltas) {
    assert.equal(applySnapshotDelta(base, bad), null, `expected null for ${JSON.stringify(bad)}`);
  }

  // Non-array list in prev
  assert.equal(applySnapshotDelta({ hosts: 'broken' }, { lists: { hosts: { order: [] } } }), null);
  // Corrupt prev snapshot
  assert.equal(applySnapshotDelta(null, { set: { a: 1 } }), null);
  assert.equal(({}).polluted, undefined);
});

test('createSnapshotSender suppresses no-ops and resets baseline on backpressure drop or reset()', () => {
  const frames = [];
  let accept = true;
  const sender = createSnapshotSender((frame) => {
    frames.push(frame);
    return accept;
  });

  const s1 = { hosts: [{ hostId: 'h1', cpu: 10 }] };
  const s2 = { hosts: [{ hostId: 'h1', cpu: 25 }] };
  const s3 = { hosts: [{ hostId: 'h1', cpu: 50 }] };

  // First frame is full snapshot with seq: 1
  const r1 = sender.send(s1);
  assert.equal(r1.sent, true);
  assert.equal(r1.type, 'snapshot');
  assert.equal(r1.seq, 1);
  assert.deepEqual(frames[0], { type: 'snapshot', seq: 1, snapshot: s1 });

  // Mutating input after send does not corrupt baseline
  s1.hosts[0].cpu = 999;

  // Identical state is suppressed
  const rUnchanged = sender.send({ hosts: [{ hostId: 'h1', cpu: 10 }] });
  assert.equal(rUnchanged.sent, false);
  assert.equal(rUnchanged.unchanged, true);
  assert.equal(frames.length, 1);

  // Changed state emits delta with seq: 2
  const r2 = sender.send(s2);
  assert.equal(r2.sent, true);
  assert.equal(r2.type, 'snapshot_delta');
  assert.equal(r2.seq, 2);
  assert.deepEqual(frames[1], {
    type: 'snapshot_delta',
    seq: 2,
    lists: { hosts: { upsert: [{ hostId: 'h1', cpu: 25 }] } },
  });

  // Backpressure drop (sendFn returns false) clears baseline so next send emits full snapshot
  accept = false;
  const rDropped = sender.send(s3);
  assert.equal(rDropped.sent, false);
  assert.equal(rDropped.dropped, true);
  assert.equal(sender.hasBaseline(), false);

  accept = true;
  const rRecovered = sender.send(s3);
  assert.equal(rRecovered.sent, true);
  assert.equal(rRecovered.type, 'snapshot');
  assert.deepEqual(frames.at(-1), { type: 'snapshot', seq: rRecovered.seq, snapshot: s3 });

  // Explicit reset() (offline/reconnect) also forces next frame to be full snapshot
  sender.reset();
  assert.equal(sender.hasBaseline(), false);
  const rAfterReset = sender.send(s3);
  assert.equal(rAfterReset.sent, true);
  assert.equal(rAfterReset.type, 'snapshot');
  assert.deepEqual(frames.at(-1), { type: 'snapshot', seq: rAfterReset.seq, snapshot: s3 });
});

test('createDeltaWindowCache handles unchanged, deltas, gap recovery, LRU bounds, and TTL expiry', () => {
  let nowMs = 1_000_000;
  const cache = createDeltaWindowCache({
    maxEntries: 2,
    maxAgeMs: 5_000,
    now: () => nowMs,
  });

  const s1 = { hosts: [{ hostId: 'h1', cpu: 10 }] };
  const s2 = { hosts: [{ hostId: 'h1', cpu: 20 }] };

  // Initial miss -> snapshot seq 1
  const f1 = cache.produce('owner:topology', s1);
  assert.deepEqual(f1, { type: 'snapshot', seq: 1, snapshot: s1 });

  // Matching sinceSeq, unchanged -> snapshot_unchanged
  const f2 = cache.produce('owner:topology', s1, { sinceSeq: 1 });
  assert.deepEqual(f2, { type: 'snapshot_unchanged', seq: 1, unchanged: true });

  // Matching sinceSeq, changed -> snapshot_delta with baseSeq
  const f3 = cache.produce('owner:topology', s2, { sinceSeq: 1 });
  assert.deepEqual(f3, {
    type: 'snapshot_delta',
    seq: 2,
    baseSeq: 1,
    lists: { hosts: { upsert: [{ hostId: 'h1', cpu: 20 }] } },
  });

  // Stale sinceSeq -> full snapshot at next seq (3)
  const fStale = cache.produce('owner:topology', s2, { sinceSeq: 1 });
  assert.deepEqual(fStale, { type: 'snapshot', seq: 3, snapshot: s2 });

  // Invalid sinceSeq (0 / negative / non-integer) -> full snapshot at next seq (4)
  const fBad = cache.produce('owner:topology', s2, { sinceSeq: -1 });
  assert.deepEqual(fBad, { type: 'snapshot', seq: 4, snapshot: s2 });

  // LRU eviction when maxEntries (2) exceeded
  cache.produce('scope-b', s1);
  cache.produce('scope-c', s1);
  assert.equal(cache.size(), 2);
  // owner:topology was LRU evicted, so next call with sinceSeq: 4 falls back to seq 1 snapshot
  const fEvicted = cache.produce('owner:topology', s2, { sinceSeq: 4 });
  assert.deepEqual(fEvicted, { type: 'snapshot', seq: 1, snapshot: s2 });

  // TTL expiration
  nowMs += 5_001;
  const fExpired = cache.produce('owner:topology', s2, { sinceSeq: 1 });
  assert.deepEqual(fExpired, { type: 'snapshot', seq: 1, snapshot: s2 });
});

test('GET /api/cluster/topology stays backward-compatible without ?delta=1 and serves opt-in deltas with owner ACL', async (t) => {
  const { store, topologyReq, cordonReq } = clusterFixture(t);
  const groupId = `mg_${'b'.repeat(32)}`;
  await store.upsertHost({
    hostId: 'worker-a',
    adapterType: 'copilot-cli',
    machineGroupId: groupId,
    activeTurnsCount: 0,
  });
  await store.upsertHost({
    hostId: 'worker-b',
    adapterType: 'dsh',
    activeTurnsCount: 1, // legacy host with machineGroupId === null
  });

  // Owner ACL enforced on delta requests too
  assert.equal((await topologyRoute.handler({
    headers: new Headers(),
    query: new URLSearchParams('delta=1'),
  })).status, 401);
  assert.equal((await topologyRoute.handler({
    headers: new Headers({ authorization: 'Bearer host-token-a', 'x-hub-host-id': 'worker-a' }),
    query: new URLSearchParams('delta=1'),
  })).status, 401);
  assert.equal((await topologyRoute.handler(topologyReq({
    memberId: 'family',
    query: new URLSearchParams('delta=1'),
  }))).status, 403);

  // Default (no ?delta=1) is 100% backward compatible (no ok/type/seq wrapper)
  const legacyRes = await topologyRoute.handler(topologyReq());
  assert.equal(legacyRes.status, 200);
  assert.equal(legacyRes.headers['Cache-Control'], 'no-store');
  assert.equal(legacyRes.jsonBody.ok, undefined);
  assert.equal(legacyRes.jsonBody.type, undefined);
  assert.equal(legacyRes.jsonBody.runtimes.length, 2);

  // First ?delta=1 request returns initial snapshot with seq 1
  const firstRes = await topologyRoute.handler(topologyReq({
    url: 'https://hub.local/api/cluster/topology?delta=1',
  }));
  assert.equal(firstRes.status, 200);
  assert.equal(firstRes.headers['Cache-Control'], 'no-store');
  assert.equal(firstRes.jsonBody.ok, true);
  assert.equal(firstRes.jsonBody.type, 'snapshot');
  assert.equal(firstRes.jsonBody.seq, 1);
  assert.deepEqual(firstRes.jsonBody.listKeys, CLUSTER_TOPOLOGY_DELTA_LISTS);
  assert.deepEqual(firstRes.jsonBody.snapshot, legacyRes.jsonBody);

  // Second request with sinceSeq=1 and no changes returns snapshot_unchanged
  const unchangedRes = await topologyRoute.handler(topologyReq({
    query: new URLSearchParams('delta=1&sinceSeq=1'),
  }));
  assert.equal(unchangedRes.status, 200);
  assert.equal(unchangedRes.headers['Cache-Control'], 'no-store');
  assert.deepEqual(unchangedRes.jsonBody, {
    ok: true,
    type: 'snapshot_unchanged',
    seq: 1,
    unchanged: true,
  });

  // Cordon worker-b (legacy host with null machineGroupId) -> delta only upserts worker-b & host:worker-b
  const cordonRes = await cordonRoute.handler(cordonReq('worker-b', { cordoned: true, reason: 'maintenance' }));
  assert.equal(cordonRes.status, 200);

  const deltaRes = await topologyRoute.handler(topologyReq({
    query: { delta: '1', sinceSeq: '1' },
  }));
  assert.equal(deltaRes.status, 200);
  assert.equal(deltaRes.headers['Cache-Control'], 'no-store');
  assert.equal(deltaRes.jsonBody.ok, true);
  assert.equal(deltaRes.jsonBody.type, 'snapshot_delta');
  assert.equal(deltaRes.jsonBody.seq, 2);
  assert.equal(deltaRes.jsonBody.baseSeq, 1);
  assert.deepEqual(deltaRes.jsonBody.lists.runtimes.upsert.map((r) => r.hostId), ['worker-b']);
  assert.deepEqual(deltaRes.jsonBody.lists.machines.upsert.map((m) => m.machineId), ['host:worker-b']);
  assert.equal(deltaRes.jsonBody.lists.runtimes.order, undefined);
  assert.equal(deltaRes.jsonBody.lists.machines.order, undefined);

  // Applying delta onto first snapshot reproduces current full topology exactly
  const fullAfterCordon = (await topologyRoute.handler(topologyReq())).jsonBody;
  const reconstructed = applySnapshotDelta(
    firstRes.jsonBody.snapshot,
    roundTripJson(deltaRes.jsonBody),
    firstRes.jsonBody.listKeys,
  );
  assert.deepEqual(reconstructed, fullAfterCordon);

  // Stale sinceSeq=1 or malformed sinceSeq triggers fresh full snapshot
  const staleRes = await topologyRoute.handler(topologyReq({
    query: new URLSearchParams('delta=1&sinceSeq=1'),
  }));
  assert.equal(staleRes.jsonBody.type, 'snapshot');
  assert.equal(staleRes.jsonBody.seq, 3);
  assert.deepEqual(staleRes.jsonBody.snapshot, fullAfterCordon);

  const badSeqRes = await topologyRoute.handler(topologyReq({
    query: new URLSearchParams('delta=1&sinceSeq=not-a-number'),
  }));
  assert.equal(badSeqRes.jsonBody.type, 'snapshot');
  assert.equal(badSeqRes.jsonBody.seq, 4);

  // Separate owner memberId has an isolated delta cache scope
  const otherOwnerRes = await topologyRoute.handler(topologyReq({
    memberId: 'owner-2',
    query: new URLSearchParams('delta=1&sinceSeq=4'),
  }));
  assert.equal(otherOwnerRes.jsonBody.type, 'snapshot');
  assert.equal(otherOwnerRes.jsonBody.seq, 1);
});
