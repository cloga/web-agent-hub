'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeHostCapacity, compareHostCapacity } = require('../src/lib/hostCapacity');
const { MemoryStore, AzureStorageStore } = require('../src/lib/store');

test('host capacity normalizes counts, bounds, legacy busy and all three load states', () => {
  assert.deepEqual(normalizeHostCapacity(), {
    activeTurnsCount: 0, maxRecommendedConcurrency: 4, loadState: 'idle', busy: false,
  });
  for (const [active, limit, state] of [[0, 4, 'idle'], [1, 4, 'available'], [3, 4, 'available'], [4, 4, 'saturated'], [5, 4, 'saturated']]) {
    assert.deepEqual(normalizeHostCapacity({ activeTurnsCount: active, maxRecommendedConcurrency: limit }), {
      activeTurnsCount: active, maxRecommendedConcurrency: limit, loadState: state, busy: active > 0,
    });
  }
  assert.equal(normalizeHostCapacity({ activeTurnsCount: '2.9', queuedTurnsCount: '-2' }).activeTurnsCount, 2);
  assert.equal(normalizeHostCapacity({ activeTurnsCount: '-2', queuedTurnsCount: '3.8' }).queuedTurnsCount, 3);
  assert.equal(normalizeHostCapacity({ activeTurnsCount: Infinity, queuedTurnsCount: NaN }).queuedTurnsCount, 0);
  for (const value of [undefined, NaN, Infinity, 'invalid']) {
    assert.equal(normalizeHostCapacity({ maxRecommendedConcurrency: value }).maxRecommendedConcurrency, 4);
  }
  assert.equal(normalizeHostCapacity({ maxRecommendedConcurrency: -5 }).maxRecommendedConcurrency, 1);
  assert.equal(normalizeHostCapacity({ maxRecommendedConcurrency: 90 }).maxRecommendedConcurrency, 32);
  assert.equal(normalizeHostCapacity({ busy: true }).activeTurnsCount, 1);
  assert.equal(normalizeHostCapacity({ workspaceTree: [{ sessions: [{ busy: true }] }] }).activeTurnsCount, 1);
  assert.equal(normalizeHostCapacity({ status: 'busy' }).loadState, 'available');
  assert.equal(normalizeHostCapacity({ activeTurnsCount: 0, busy: true }).busy, false);
  assert.equal(normalizeHostCapacity({ activeTurnsCount: 1, busy: false }).busy, true);
});

test('automatic game lineups rank capacity on both adapters and reserve virtual seats without mutating telemetry', () => {
  const { pickRandomLineup } = require('../src/lib/gameEngine');
  for (const adapterType of ['copilot-cli', 'dsh']) {
    const agents = [
      { hostId: 'full', adapterType, online: true, activeTurnsCount: 1, maxRecommendedConcurrency: 1 },
      { hostId: 'small', adapterType, online: true, activeTurnsCount: 1, maxRecommendedConcurrency: 4 },
      { hostId: 'large', adapterType, online: true, activeTurnsCount: 2, maxRecommendedConcurrency: 16 },
      { hostId: 'bad', adapterType, online: true, activeTurnsCount: 0, controlPlane: { sdkAvailable: false } },
    ];
    const before = structuredClone(agents);
    const lineup = pickRandomLineup({ availableAgents: agents, aiCount: 4 });
    assert.deepEqual(lineup.map((seat) => seat.hostId), ['large', 'large', 'large', 'small']);
    assert.deepEqual(agents, before);
  }
});

test('capacity routing prefers idle, available by utilization, and saturated only as fallback', () => {
  const hosts = [
    { hostId: 'saturated', activeTurnsCount: 2, maxRecommendedConcurrency: 2 },
    { hostId: 'three-of-sixteen', activeTurnsCount: 3, maxRecommendedConcurrency: 16 },
    { hostId: 'one-of-four', activeTurnsCount: 1, maxRecommendedConcurrency: 4 },
    { hostId: 'idle', activeTurnsCount: 0, maxRecommendedConcurrency: 1 },
  ];
  assert.deepEqual(hosts.sort(compareHostCapacity).map((host) => host.hostId), [
    'idle', 'three-of-sixteen', 'one-of-four', 'saturated',
  ]);
  assert.equal(compareHostCapacity({ activeTurnsCount: 1, maxConcurrency: 4 }, { activeTurnsCount: 2, maxRecommendedConcurrency: 8 }), 0);
});

test('memory and Azure heartbeat storage persist the same normalized capacity model', async () => {
  const azure = Object.create(AzureStorageStore.prototype);
  azure._ensureInit = async () => {};
  let entity;
  azure.hostsTable = {
    getEntity: async () => { if (!entity) throw { statusCode: 404 }; return entity; },
    upsertEntity: async (value) => { entity = structuredClone(value); },
  };
  for (const store of [new MemoryStore(), azure]) {
    const saved = await store.upsertHost({
      hostId: 'worker', activeTurnsCount: '3.9', queuedTurnsCount: -1,
      maxRecommendedConcurrency: 8, loadState: 'idle', busy: false,
    });
    for (const [key, value] of Object.entries({
      activeTurnsCount: 3, queuedTurnsCount: 0, maxRecommendedConcurrency: 8, loadState: 'available', busy: true,
    })) assert.equal(saved[key], value, key);
    const reset = await store.upsertHost({ hostId: 'worker', activeTurnsCount: 4 });
    assert.equal(reset.maxRecommendedConcurrency, 4);
    assert.equal(reset.loadState, 'saturated');
  }
});
