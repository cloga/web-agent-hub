import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const WEB_DIR = import.meta.dirname;
const SCRIPT_PATH = path.join(WEB_DIR, 'snapshot-delta.js');
const SCRIPT_SOURCE = fs.readFileSync(SCRIPT_PATH, 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');

const require = createRequire(import.meta.url);
const serverDelta = require('../api/src/lib/snapshotDelta');
const { buildClusterTopology } = require('../api/src/lib/clusterModel');

function loadBrowserSnapshotDelta() {
  const sandbox = {
    window: {},
    Object,
    Array,
    Map,
    Set,
    Number,
    String,
    Boolean,
    JSON,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SCRIPT_SOURCE, sandbox, { filename: 'web/snapshot-delta.js' });
  assert.ok(sandbox.window.HubSnapshotDelta, 'window.HubSnapshotDelta must be exposed');
  return sandbox.window.HubSnapshotDelta;
}

function wire(value) {
  return JSON.parse(JSON.stringify(value));
}

test('web/snapshot-delta.js is strict-CSP clean and loaded without manual ?v= in web/index.html', () => {
  assert.doesNotMatch(SCRIPT_SOURCE, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
  assert.doesNotMatch(SCRIPT_SOURCE, /\beval\s*\(|new\s+Function\b/);
  const matches = [...INDEX_HTML.matchAll(/<script\s+src="\/snapshot-delta\.js([^"]*)"\s+defer><\/script>/g)];
  assert.equal(matches.length, 1, 'web/index.html must load /snapshot-delta.js once');
  assert.equal(matches[0][1], '', 'web/index.html must not add a manual ?v= query param');
});

test('createDeltaReceiver applies snapshots, deltas, and snapshot_unchanged with strict seq continuity', () => {
  const { createDeltaReceiver } = loadBrowserSnapshotDelta();
  const snapshots = [];
  const resyncs = [];
  const receiver = createDeltaReceiver({
    onSnapshot: (snap, meta) => snapshots.push({ snap, meta }),
    onResyncNeeded: (info) => resyncs.push(info),
  });

  assert.equal(receiver.hasBaseline(), false);
  assert.equal(receiver.getSeq(), 0);
  assert.equal(receiver.getSnapshot(), null);

  // Full snapshot establishes baseline
  const r1 = receiver.receive({
    type: 'snapshot',
    seq: 1,
    snapshot: {
      count: 1,
      hosts: [{ hostId: 'h1', online: true }],
    },
  });
  assert.equal(r1.applied, true);
  assert.equal(r1.seq, 1);
  assert.equal(receiver.hasBaseline(), true);
  assert.equal(snapshots.length, 1);
  assert.equal(resyncs.length, 0);

  // snapshot_unchanged at matching seq keeps baseline without re-emitting onSnapshot
  const rUnchanged = receiver.receive({ type: 'snapshot_unchanged', seq: 1, unchanged: true });
  assert.equal(rUnchanged.applied, true);
  assert.equal(rUnchanged.unchanged, true);
  assert.equal(receiver.getSeq(), 1);
  assert.equal(snapshots.length, 1);
  assert.equal(resyncs.length, 0);

  // Stream delta with seq === currentSeq + 1
  const r2 = receiver.receive({
    type: 'snapshot_delta',
    seq: 2,
    set: { count: 2 },
    lists: {
      hosts: {
        upsert: [{ hostId: 'h2', online: true }],
        order: ['h1', 'h2'],
      },
    },
  });
  assert.equal(r2.applied, true);
  assert.equal(r2.seq, 2);
  assert.deepEqual(wire(receiver.getSnapshot()), {
    count: 2,
    hosts: [
      { hostId: 'h1', online: true },
      { hostId: 'h2', online: true },
    ],
  });
  assert.equal(snapshots.length, 2);

  // Window-cache delta with baseSeq === currentSeq and seq > currentSeq
  const r3 = receiver.receive({
    type: 'snapshot_delta',
    seq: 5,
    baseSeq: 2,
    lists: {
      hosts: {
        upsert: [{ hostId: 'h1', online: false }],
      },
    },
  });
  assert.equal(r3.applied, true);
  assert.equal(r3.seq, 5);
  assert.equal(receiver.getSeq(), 5);
  assert.equal(receiver.getSnapshot().hosts[0].online, false);
  assert.equal(resyncs.length, 0);

  // reset() clears baseline
  receiver.reset();
  assert.equal(receiver.hasBaseline(), false);
  assert.equal(receiver.getSeq(), 0);
  assert.equal(receiver.getSnapshot(), null);
});

test('createDeltaReceiver clears baseline and triggers onResyncNeeded on any seq gap or mismatch', () => {
  const { createDeltaReceiver } = loadBrowserSnapshotDelta();
  const resyncs = [];
  const receiver = createDeltaReceiver({
    onResyncNeeded: (info) => resyncs.push(info),
  });

  // Delta before baseline -> resync
  const rNoBase = receiver.receive({ type: 'snapshot_delta', seq: 1, set: { a: 1 } });
  assert.equal(rNoBase.applied, false);
  assert.equal(rNoBase.resyncNeeded, true);
  assert.equal(resyncs.at(-1).reason, 'missing_baseline');

  // Establish seq 2
  receiver.receive({ type: 'snapshot', seq: 2, snapshot: { hosts: [{ hostId: 'h1' }] } });

  // Stream seq gap (got 4, expected 3)
  const rGap = receiver.receive({
    type: 'snapshot_delta',
    seq: 4,
    lists: { hosts: { upsert: [{ hostId: 'h1', v: 2 }] } },
  });
  assert.equal(rGap.applied, false);
  assert.equal(rGap.resyncNeeded, true);
  assert.equal(receiver.hasBaseline(), false);
  assert.equal(receiver.getSeq(), 0);
  assert.deepEqual(wire(resyncs.at(-1)), { reason: 'seq_gap', expectedSeq: 3, gotSeq: 4 });

  // Re-establish seq 5, then receive mismatched baseSeq even when seq === currentSeq + 1
  receiver.receive({ type: 'snapshot', seq: 5, snapshot: { hosts: [{ hostId: 'h1' }] } });
  const rBadBase = receiver.receive({
    type: 'snapshot_delta',
    seq: 6,
    baseSeq: 99,
    lists: { hosts: { upsert: [{ hostId: 'h1', v: 2 }] } },
  });
  assert.equal(rBadBase.applied, false);
  assert.equal(rBadBase.resyncNeeded, true);
  assert.equal(receiver.hasBaseline(), false);
  assert.deepEqual(wire(resyncs.at(-1)), { reason: 'seq_gap', expectedSeq: 6, gotSeq: 6 });

  // Re-establish seq 7, then receive snapshot_unchanged with wrong seq
  receiver.receive({ type: 'snapshot', seq: 7, snapshot: { hosts: [] } });
  const rBadUnchanged = receiver.receive({ type: 'snapshot_unchanged', seq: 8, unchanged: true });
  assert.equal(rBadUnchanged.applied, false);
  assert.equal(rBadUnchanged.resyncNeeded, true);
  assert.equal(receiver.hasBaseline(), false);
  assert.deepEqual(wire(resyncs.at(-1)), { reason: 'seq_mismatch', expectedSeq: 7, gotSeq: 8 });
});

test('createDeltaReceiver tracks epoch and fails closed on epoch mismatch for deltas and unchanged frames', () => {
  const { createDeltaReceiver } = loadBrowserSnapshotDelta();
  const resyncs = [];
  const receiver = createDeltaReceiver({
    onResyncNeeded: (info) => resyncs.push(info),
  });

  assert.equal(receiver.getEpoch(), null);

  // Snapshot establishes seq & epoch
  const s1 = receiver.receive({
    type: 'snapshot',
    seq: 5000000,
    epoch: 'ep-aaa',
    snapshot: { hosts: [{ hostId: 'h1', v: 1 }] },
  });
  assert.equal(s1.applied, true);
  assert.equal(s1.epoch, 'ep-aaa');
  assert.equal(receiver.getEpoch(), 'ep-aaa');

  // Matching epoch succeeds on unchanged and delta
  const u1 = receiver.receive({ type: 'snapshot_unchanged', seq: 5000000, epoch: 'ep-aaa', unchanged: true });
  assert.equal(u1.applied, true);
  assert.equal(u1.unchanged, true);

  const d1 = receiver.receive({
    type: 'snapshot_delta',
    seq: 5000001,
    baseSeq: 5000000,
    epoch: 'ep-aaa',
    lists: { hosts: { upsert: [{ hostId: 'h1', v: 2 }] } },
  });
  assert.equal(d1.applied, true);
  assert.equal(receiver.getSeq(), 5000001);
  assert.equal(receiver.getEpoch(), 'ep-aaa');

  // Different epoch on snapshot_delta clears baseline and triggers epoch_mismatch
  const dWrongEpoch = receiver.receive({
    type: 'snapshot_delta',
    seq: 5000002,
    baseSeq: 5000001,
    epoch: 'ep-bbb',
    lists: { hosts: { upsert: [{ hostId: 'h1', v: 3 }] } },
  });
  assert.equal(dWrongEpoch.applied, false);
  assert.equal(dWrongEpoch.resyncNeeded, true);
  assert.equal(dWrongEpoch.reason, 'epoch_mismatch');
  assert.equal(receiver.hasBaseline(), false);
  assert.equal(receiver.getSeq(), 0);
  assert.equal(receiver.getEpoch(), null);
  assert.deepEqual(wire(resyncs.at(-1)), { reason: 'epoch_mismatch', expectedSeq: 5000002, gotSeq: 5000002 });

  // Different epoch on snapshot_unchanged also fails closed
  receiver.receive({ type: 'snapshot', seq: 6000000, epoch: 'ep-ccc', snapshot: { hosts: [] } });
  const uWrongEpoch = receiver.receive({
    type: 'snapshot_unchanged',
    seq: 6000000,
    epoch: 'ep-ddd',
    unchanged: true,
  });
  assert.equal(uWrongEpoch.applied, false);
  assert.equal(uWrongEpoch.reason, 'epoch_mismatch');
  assert.equal(receiver.hasBaseline(), false);
  assert.equal(receiver.getEpoch(), null);

  // Missing epoch when baseline has an epoch fails closed
  receiver.receive({ type: 'snapshot', seq: 7000000, epoch: 'ep-eee', snapshot: { hosts: [{ hostId: 'h1', v: 1 }] } });
  const dMissingEpoch = receiver.receive({
    type: 'snapshot_delta',
    seq: 7000001,
    lists: { hosts: { upsert: [{ hostId: 'h1', v: 2 }] } },
  });
  assert.equal(dMissingEpoch.applied, false);
  assert.equal(dMissingEpoch.reason, 'epoch_mismatch');
  assert.equal(receiver.hasBaseline(), false);

  // Unexpected epoch when baseline has none fails closed
  receiver.receive({ type: 'snapshot', seq: 1, snapshot: { hosts: [{ hostId: 'h1', v: 1 }] } });
  const dUnexpectedEpoch = receiver.receive({
    type: 'snapshot_delta',
    seq: 2,
    epoch: 'ep-unexpected',
    lists: { hosts: { upsert: [{ hostId: 'h1', v: 2 }] } },
  });
  assert.equal(dUnexpectedEpoch.applied, false);
  assert.equal(dUnexpectedEpoch.reason, 'epoch_mismatch');
  assert.equal(receiver.hasBaseline(), false);
});

test('createDeltaReceiver fails closed on corrupt/empty/unknown/unsafe deltas and malformed snapshot.listKeys', () => {
  const { createDeltaReceiver, applySnapshotDelta } = loadBrowserSnapshotDelta();
  const cjsBrowserModule = require('./snapshot-delta.js');
  const resyncs = [];
  const snapshots = [];
  const receiver = createDeltaReceiver({
    onSnapshot: (snap) => snapshots.push(snap),
    onResyncNeeded: (info) => resyncs.push(info),
  });

  // Invalid constructor listKeys throws fail-fast
  assert.throws(() => createDeltaReceiver({ listKeys: {} }), { name: 'TypeError' });
  assert.throws(() => createDeltaReceiver({ listKeys: { hosts: '' } }), { name: 'TypeError' });

  const corruptCases = [
    // Empty delta / no concrete operations
    { type: 'snapshot_delta', seq: 2 },
    { type: 'snapshot_delta', seq: 2, set: {} },
    { type: 'snapshot_delta', seq: 2, unset: [] },
    { type: 'snapshot_delta', seq: 2, lists: {} },
    // Unknown delta schema key
    { type: 'snapshot_delta', seq: 2, ops: [{ set: 'x' }] },
    { type: 'snapshot_delta', seq: 2, set: { a: 2 }, extra: true },
    // Duplicate unset
    { type: 'snapshot_delta', seq: 2, unset: ['a', 'a'] },
    // Empty or unknown-key list patches
    { type: 'snapshot_delta', seq: 2, lists: { hosts: {} } },
    { type: 'snapshot_delta', seq: 2, lists: { hosts: { upsert: [] } } },
    { type: 'snapshot_delta', seq: 2, lists: { hosts: { remove: [] } } },
    { type: 'snapshot_delta', seq: 2, lists: { hosts: { upserts: [{ hostId: 'h1', v: 2 }] } } },
    // Missing list in baseline
    { type: 'snapshot_delta', seq: 2, lists: { sessions: { upsert: [{ sessionId: 's1' }] } } },
    // Duplicate order entry
    { type: 'snapshot_delta', seq: 2, lists: { hosts: { order: ['h1', 'h1'] } } },
    // Missing order entry
    { type: 'snapshot_delta', seq: 2, lists: { hosts: { order: [] } } },
    // Removing nonexistent ID
    { type: 'snapshot_delta', seq: 2, lists: { hosts: { remove: ['ghost'] } } },
    // Invalid ID on upsert
    { type: 'snapshot_delta', seq: 2, lists: { hosts: { upsert: [{ hostId: '' }] } } },
    // Top-level & nested prototype pollution keys
    JSON.parse('{"type":"snapshot_delta","seq":2,"set":{"__proto__":{"polluted":true}}}'),
    JSON.parse('{"type":"snapshot_delta","seq":2,"set":{"meta":{"__proto__":{"polluted":true}}}}'),
    JSON.parse('{"type":"snapshot_delta","seq":2,"lists":{"hosts":{"upsert":[{"hostId":"h1","meta":{"constructor":{"polluted":true}}}]}}}'),
    JSON.parse('{"type":"snapshot_delta","seq":2,"lists":{"hosts":{"upsert":[{"hostId":"h1","meta":{"prototype":{"polluted":true}}}]}}}'),
  ];

  const base = { a: 1, hosts: [{ hostId: 'h1', v: 1 }] };
  for (const corrupt of corruptCases) {
    // Parity check: server, browser VM, and browser CJS ALL fail closed identically
    assert.equal(serverDelta.applySnapshotDelta(base, corrupt), null);
    assert.equal(applySnapshotDelta(base, corrupt), null);
    assert.equal(cjsBrowserModule.applySnapshotDelta(base, corrupt), null);

    receiver.receive({ type: 'snapshot', seq: 1, snapshot: base });
    const res = receiver.receive(corrupt);
    assert.equal(res.applied, false);
    assert.equal(res.resyncNeeded, true);
    assert.equal(res.reason, 'delta_apply_failed');
    assert.equal(receiver.hasBaseline(), false);
    assert.equal(receiver.getSeq(), 0);
  }
  assert.equal(resyncs.length, corruptCases.length);
  assert.equal(({}).polluted, undefined);

  // Malformed or unsafe snapshot.listKeys / snapshot nested unsafe keys must trigger invalid_snapshot resync
  const badSnapshots = [
    { type: 'snapshot', seq: 1, snapshot: base, listKeys: null },
    { type: 'snapshot', seq: 1, snapshot: base, listKeys: [] },
    { type: 'snapshot', seq: 1, snapshot: base, listKeys: {} },
    { type: 'snapshot', seq: 1, snapshot: base, listKeys: { hosts: '' } },
    { type: 'snapshot', seq: 1, snapshot: base, listKeys: { hosts: 123 } },
    { type: 'snapshot', seq: 1, snapshot: base, listKeys: JSON.parse('{"__proto__":"id"}') },
    { type: 'snapshot', seq: 1, snapshot: base, listKeys: { hosts: 'constructor' } },
    { type: 'snapshot', seq: 1, snapshot: base, listKeys: { hosts: 'prototype' } },
    { type: 'snapshot', seq: 1, snapshot: base, epoch: '' },
    { type: 'snapshot', seq: 1, snapshot: base, ok: false },
    JSON.parse('{"type":"snapshot","seq":1,"snapshot":{"meta":{"__proto__":{"polluted":true}}}}'),
  ];
  for (const badSnap of badSnapshots) {
    receiver.receive({ type: 'snapshot', seq: 5, snapshot: base });
    const res = receiver.receive(badSnap);
    assert.equal(res.applied, false);
    assert.equal(res.resyncNeeded, true);
    assert.equal(res.reason, 'invalid_snapshot');
    assert.equal(receiver.hasBaseline(), false);
    assert.equal(receiver.getSeq(), 0);
  }
  assert.equal(({}).polluted, undefined);

  // Full snapshot recovers immediately after corruption
  const recovered = receiver.receive({
    type: 'snapshot',
    seq: 10,
    snapshot: { hosts: [{ hostId: 'h1', v: 9 }] },
  });
  assert.equal(recovered.applied, true);
  assert.equal(receiver.getSeq(), 10);
  assert.deepEqual(wire(snapshots.at(-1)), { hosts: [{ hostId: 'h1', v: 9 }] });

  // Direct applySnapshotDelta returns null on invalid/empty input
  assert.equal(applySnapshotDelta(null, { set: { a: 1 } }), null);
  assert.equal(applySnapshotDelta(base, {}), null);
});

test('browser HubSnapshotDelta maintains strict parity with server diffSnapshot, sender, and cluster topology', () => {
  const { createDeltaReceiver, applySnapshotDelta } = loadBrowserSnapshotDelta();
  const cjsBrowserModule = require('./snapshot-delta.js');

  // 1. Stream parity across all DEFAULT_DELTA_LISTS entities via createSnapshotSender
  const receiver = createDeltaReceiver();
  const sender = serverDelta.createSnapshotSender((frame) => {
    const res = receiver.receive(wire(frame));
    assert.equal(res.applied, true);
    assert.equal(res.resyncNeeded, false);
    return true;
  });

  const states = [
    {
      revision: 1,
      hosts: [{ hostId: 'h1', online: true }, { hostId: 'h2', online: false }],
      machines: [{ machineGroupId: 'mg_a', cpuPct: 12 }],
      nodes: [{ agentId: 'ag1', ready: true }],
      sessions: [{ sessionId: 's1', unread: 0 }, { sessionId: 's2', unread: 3 }],
      devices: [{ deviceId: 'dev1', battery: 90 }],
      workOrders: [{ workOrderId: 'wo1', status: 'open' }],
    },
    // Identical state -> suppressed
    {
      revision: 1,
      hosts: [{ hostId: 'h1', online: true }, { hostId: 'h2', online: false }],
      machines: [{ machineGroupId: 'mg_a', cpuPct: 12 }],
      nodes: [{ agentId: 'ag1', ready: true }],
      sessions: [{ sessionId: 's1', unread: 0 }, { sessionId: 's2', unread: 3 }],
      devices: [{ deviceId: 'dev1', battery: 90 }],
      workOrders: [{ workOrderId: 'wo1', status: 'open' }],
    },
    // Mixed updates, reorder, insert, delete, unset
    {
      hosts: [{ hostId: 'h2', online: true }, { hostId: 'h1', online: true }, { hostId: 'h3', online: true }],
      machines: [{ machineGroupId: 'mg_a', cpuPct: 88 }, { machineGroupId: 'mg_b', cpuPct: 5 }],
      nodes: [],
      sessions: [{ sessionId: 's2', unread: 0 }],
      devices: [{ deviceId: 'dev1', battery: 75 }],
      workOrders: [{ workOrderId: 'wo1', status: 'done' }, { workOrderId: 'wo2', status: 'open' }],
      extraBanner: 'degraded',
    },
  ];

  for (const state of states) {
    sender.send(state);
    assert.deepEqual(wire(receiver.getSnapshot()), state);
  }

  // 2. Real buildClusterTopology parity via createDeltaWindowCache + auto listKeys from snapshot frame
  const nowMs = Date.parse('2026-12-28T00:00:00.000Z');
  const groupId = `mg_${'c'.repeat(32)}`;
  const topo1 = buildClusterTopology([
    { hostId: 'dsh-1', adapterType: 'dsh', machineGroupId: groupId, lastSeenAt: new Date(nowMs).toISOString(), activeTurnsCount: 0 },
    { hostId: 'legacy-1', adapterType: 'copilot-cli', lastSeenAt: new Date(nowMs).toISOString(), activeTurnsCount: 1 },
  ], nowMs);
  const topo2 = buildClusterTopology([
    { hostId: 'dsh-1', adapterType: 'dsh', machineGroupId: groupId, lastSeenAt: new Date(nowMs).toISOString(), activeTurnsCount: 2, cordoned: true, cordonedAt: new Date(nowMs).toISOString() },
    { hostId: 'legacy-1', adapterType: 'copilot-cli', lastSeenAt: new Date(nowMs).toISOString(), activeTurnsCount: 1 },
    { hostId: 'cli-2', adapterType: 'copilot-cli', machineGroupId: groupId, lastSeenAt: new Date(nowMs).toISOString(), activeTurnsCount: 0 },
  ], nowMs);

  const cache = serverDelta.createDeltaWindowCache({ listKeys: serverDelta.CLUSTER_TOPOLOGY_DELTA_LISTS });
  const topoReceiver = createDeltaReceiver(); // Zero-config: adopts listKeys from initial snapshot frame

  const f1 = { ...cache.produce('owner:cluster/topology', topo1), listKeys: serverDelta.CLUSTER_TOPOLOGY_DELTA_LISTS };
  assert.equal(topoReceiver.receive(wire(f1)).applied, true);
  assert.equal(topoReceiver.getEpoch(), f1.epoch);
  assert.deepEqual(wire(topoReceiver.getSnapshot()), topo1);

  const fUnchanged = cache.produce('owner:cluster/topology', topo1, {
    sinceSeq: topoReceiver.getSeq(),
    sinceEpoch: topoReceiver.getEpoch(),
  });
  assert.equal(fUnchanged.type, 'snapshot_unchanged');
  assert.equal(topoReceiver.receive(wire(fUnchanged)).unchanged, true);

  const f2 = cache.produce('owner:cluster/topology', topo2, {
    sinceSeq: topoReceiver.getSeq(),
    sinceEpoch: topoReceiver.getEpoch(),
  });
  assert.equal(f2.type, 'snapshot_delta');
  assert.equal(topoReceiver.receive(wire(f2)).applied, true);
  assert.deepEqual(wire(topoReceiver.getSnapshot()), topo2);

  // Two-tab convergence: Tab 2 joins on static topo2 without invalidating Tab 1
  const tab2Receiver = createDeltaReceiver();
  const fTab2 = { ...cache.produce('owner:cluster/topology', topo2), listKeys: serverDelta.CLUSTER_TOPOLOGY_DELTA_LISTS };
  assert.equal(tab2Receiver.receive(wire(fTab2)).applied, true);
  assert.equal(tab2Receiver.getSeq(), topoReceiver.getSeq());
  assert.equal(tab2Receiver.getEpoch(), topoReceiver.getEpoch());
  const fTab1StillSynced = cache.produce('owner:cluster/topology', topo2, {
    sinceSeq: topoReceiver.getSeq(),
    sinceEpoch: topoReceiver.getEpoch(),
  });
  assert.equal(fTab1StillSynced.type, 'snapshot_unchanged');
  assert.equal(topoReceiver.receive(wire(fTab1StillSynced)).unchanged, true);

  // Direct server/browser applySnapshotDelta parity (both VM sandbox and CJS require)
  const rawDelta = serverDelta.diffSnapshot(topo1, topo2, serverDelta.CLUSTER_TOPOLOGY_DELTA_LISTS);
  const serverApplied = serverDelta.applySnapshotDelta(topo1, wire(rawDelta), serverDelta.CLUSTER_TOPOLOGY_DELTA_LISTS);
  assert.deepEqual(wire(applySnapshotDelta(topo1, wire(rawDelta), serverDelta.CLUSTER_TOPOLOGY_DELTA_LISTS)), serverApplied);
  assert.deepEqual(cjsBrowserModule.applySnapshotDelta(topo1, wire(rawDelta), serverDelta.CLUSTER_TOPOLOGY_DELTA_LISTS), serverApplied);
});
