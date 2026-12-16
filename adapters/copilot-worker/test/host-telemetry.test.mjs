import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { createHostLoadSampler, createHostTelemetry, loadMachineGroupId, snapshotHostLoad } from '../../shared/hostTelemetry.mjs';

test('host load samples use CPU deltas and preserve unknown for missing counters, failure and expiry', () => {
  const core = (user, idle) => [{ times: { user, nice: 0, sys: 0, irq: 0, idle } }];
  let cpus = core(90, 10);
  let free = 73;
  let now = 5_000;
  const sample = createHostLoadSampler({
    cpuTimes: () => cpus, totalMem: () => 100, freeMem: () => free, now: () => now,
  });
  assert.deepEqual(snapshotHostLoad(sample(), now), { cpuPct: 'unknown', memoryPct: 30, freshness: 'fresh', ageMs: 0 });
  cpus = core(115, 85);
  now += 15_000;
  const valid = sample();
  assert.deepEqual(snapshotHostLoad(valid, now + 60_000), { cpuPct: 30, memoryPct: 30, freshness: 'fresh', ageMs: 60_000 });
  const unknown = { cpuPct: 'unknown', memoryPct: 'unknown', freshness: 'unknown' };
  assert.deepEqual(snapshotHostLoad(valid, now + 60_001), unknown);
  cpus = core(115, 185);
  free = 100;
  now += 15_000;
  assert.deepEqual(snapshotHostLoad(sample(), now), { cpuPct: 0, memoryPct: 0, freshness: 'fresh', ageMs: 0 });
  cpus = core(116, 200);
  now += 60_001;
  assert.equal(snapshotHostLoad(sample(), now).cpuPct, 'unknown', 'do not turn a pre-suspend baseline into a fresh CPU sample');
  cpus = [];
  free = NaN;
  assert.deepEqual(snapshotHostLoad(sample(), now), unknown);
  cpus = core(116, 210);
  assert.deepEqual(snapshotHostLoad(sample(), now), unknown, 'CPU needs a new baseline after a failed read');
});

test('machine grouping is stable across concurrent starts and isolated by installation and hub', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wah-telemetry-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const file = path.join(root, 'machine.seed');
  const hub = 'https://hub.example';
  const [first, second] = await Promise.all([loadMachineGroupId(hub, file), loadMachineGroupId(hub, file)]);
  assert.match(first, /^mg_[0-9a-f]{32}$/);
  assert.equal(second, first);
  assert.equal(await loadMachineGroupId(`${hub}/`, file), first);
  assert.notEqual(await loadMachineGroupId('https://another-hub.example', file), first);
  assert.notEqual(await loadMachineGroupId(hub, path.join(root, 'isolated.seed')), first);
  assert.ok(!(await readFile(file, 'hex')).includes(first.slice(3)), 'the persisted seed is not the public ID');
});

test('host telemetry starts with an immediate unknown snapshot and publishes a real background sample', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wah-telemetry-worker-'));
  const telemetry = createHostTelemetry({
    hubUrl: 'https://hub.example', seedFile: path.join(root, 'machine.seed'), logger: console,
  });
  try {
    telemetry.start();
    assert.equal(telemetry.snapshot().loadSummary.freshness, 'unknown');
    const deadline = Date.now() + 5_000;
    let result;
    do {
      await delay(25);
      result = telemetry.snapshot();
    } while (Date.now() < deadline && (!result.machineGroupId || result.loadSummary.freshness !== 'fresh'));
    assert.match(result.machineGroupId, /^mg_[0-9a-f]{32}$/);
    assert.equal(result.loadSummary.freshness, 'fresh');
    assert.ok(Number.isInteger(result.loadSummary.memoryPct));
  } finally {
    await telemetry.stop();
    await rm(root, { force: true, recursive: true });
  }
  assert.equal(telemetry.snapshot().loadSummary.freshness, 'unknown');
});

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType} heartbeats carry cached load, opaque grouping and current queue depth`, async (t) => {
    const heartbeats = [];
    const machineGroupId = 'mg_' + 'e9'.repeat(16);
    const loadSummary = { cpuPct: 0, memoryPct: 70, freshness: 'fresh', ageMs: 10 };
    const bridge = new WebAgentHubBridge({
      adapterType, hubUrl: 'https://hub.example', hostToken: 'fixture',
      getToolchains() {},
      githubAuthController: { getCached: () => ({ profiles: [] }), dispose() {} },
      azureAuthController: { getCached: () => ({}), dispose() {} },
      fetchImpl: async (_url, init) => { heartbeats.push(JSON.parse(init.body)); return { ok: true }; },
      logger: { info() {}, warn() {}, error() {} },
    });
    t.after(() => bridge.stop());
    await bridge.sendHeartbeat();
    assert.deepEqual(heartbeats[0].loadSummary, { cpuPct: 'unknown', memoryPct: 'unknown', freshness: 'unknown' });
    assert.equal(heartbeats[0].machineGroupId, undefined);
    assert.equal(heartbeats[0].queuedTurnsCount, 0);
    t.mock.method(bridge.hostTelemetry, 'snapshot', () => ({ machineGroupId, loadSummary }));
    bridge.sessionQueues.set('session', [{ sessionId: 'session', turnId: 'waiting' }]);
    await bridge.sendHeartbeat();
    assert.deepEqual(heartbeats[1].loadSummary, loadSummary);
    assert.equal(heartbeats[1].machineGroupId, machineGroupId);
    assert.equal(heartbeats[1].queuedTurnsCount, 1);
  });
}
