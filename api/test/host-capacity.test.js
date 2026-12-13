'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeHostCapacity, compareHostCapacity } = require('../src/lib/hostCapacity');
const { MemoryStore, AzureStorageStore } = require('../src/lib/store');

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
  assert.equal(normalizeHostCapacity({ activeTurnsCount: '-2', queuedTurnsCount: '3.8' }).queuedTurnsCount, 3);
  assert.equal(normalizeHostCapacity({ activeTurnsCount: Infinity, queuedTurnsCount: NaN }).queuedTurnsCount, 0);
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
      activeTurnsCount: 3, queuedTurnsCount: 0, busy: true,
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
});
