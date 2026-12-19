'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  deriveNodeConditions, deriveNodeTaints, buildClusterTopology, evaluateHostSchedulability,
} = require('../src/lib/clusterModel');

const nowMs = Date.parse('2026-12-17T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const group = `mg_${'a'.repeat(32)}`;
const host = (overrides = {}) => ({
  hostId: 'worker', adapterType: 'copilot-cli', lastSeenAt: iso(nowMs), ...overrides,
});
const load = (memoryPct, ageMs = 0, cpuPct = 10) => ({ cpuPct, memoryPct, sampledAtMs: nowMs - ageMs });
const byType = (conditions, type) => conditions.find((item) => item.type === type);
const keys = (taints) => taints.map(({ key }) => key);

test('base drift is optional workspace telemetry, not a runtime readiness or tooling taint', () => {
  const checkedAt = iso(nowMs - 200);
  const stale = host({ machineGroupId: group, workspaceTree: [{ git: { behindBase: 22, baseBranch: 'release/v1', baseDriftCheckedAt: checkedAt } }] });
  const runtime = buildClusterTopology([stale], nowMs).runtimes[0];
  assert.deepEqual(byType(runtime.conditions, 'WorkspaceBaseDrift'), {
    type: 'WorkspaceBaseDrift', status: 'True', reason: 'WorkspaceBaseDriftExceeded',
    message: 'A reported workspace is 22 commits behind its local base (default limit: 20).', lastTransitionTime: checkedAt,
  });
  assert.equal(byType(runtime.conditions, 'Ready').status, 'True');
  assert.equal(byType(runtime.conditions, 'ToolingLimited').status, 'Unknown');
  assert.deepEqual(runtime.taints, []);
  const mixed = buildClusterTopology([host({ hostId: 'legacy', machineGroupId: group }), stale], nowMs);
  assert.equal(byType(mixed.machines.find((machine) => machine.hostIds.includes('worker')).conditions, 'WorkspaceBaseDrift').status, 'True');
  assert.equal(byType(deriveNodeConditions(stale, nowMs + 90_000), 'WorkspaceBaseDrift'), undefined);
});

test('conditions distinguish actual failures, missing data, and expired heartbeat observations', () => {
  const legacy = deriveNodeConditions(host(), nowMs);
  assert.deepEqual(legacy.map(({ type, status }) => [type, status]), [
    ['Ready', 'True'], ['MemoryPressure', 'Unknown'], ['AuthDegraded', 'Unknown'],
    ['Cordoned', 'False'], ['ToolingLimited', 'Unknown'],
  ]);
  assert.equal(byType(legacy, 'MemoryPressure').lastTransitionTime, null);
  const heartbeat = host({
    cordoned: true, cordonedAt: iso(nowMs - 5000), loadSummary: load(90, 800),
    controlPlane: { probes: { spawnPipe: { ok: false }, checkedAt: iso(nowMs - 400) }, toolchains: { gh: 'unauth', git: null } },
  });
  const conditions = deriveNodeConditions(heartbeat, nowMs);
  assert.deepEqual(conditions.map(({ status }) => status), ['False', 'True', 'True', 'True', 'True']);
  assert.equal(byType(conditions, 'Ready').reason, 'ExecutionUnhealthy');
  assert.equal(byType(conditions, 'MemoryPressure').lastTransitionTime, iso(nowMs - 800));
  assert.equal(byType(conditions, 'AuthDegraded').lastTransitionTime, iso(nowMs - 400));
  assert.equal(byType(conditions, 'Cordoned').lastTransitionTime, iso(nowMs - 5000));
  assert.ok(conditions.every(({ reason, message }) => reason && message));
  const stale = deriveNodeConditions(heartbeat, nowMs + 90_000);
  assert.equal(byType(stale, 'Ready').lastTransitionTime, iso(nowMs + 90_000));
  assert.equal(byType(stale, 'Ready').reason, 'HostOffline');
  assert.equal(byType(stale, 'AuthDegraded').status, 'Unknown');
  assert.equal(byType(stale, 'MemoryPressure').status, 'Unknown');
});

test('taints only use fresh pressure and separate hard maintenance from soft GitHub degradation', () => {
  const statuses = (ageMs) => deriveNodeTaints(
    host({ cordoned: true }), deriveNodeConditions(host({
      loadSummary: load(90, ageMs), controlPlane: { probes: { githubApi: { ok: false } } },
    }), nowMs)
  ).map(({ key, effect }) => [key, effect]);
  const expected = [['node.hub/cordoned', 'NoSchedule'], ['auth.hub/github-degraded', 'PreferNoSchedule']];
  assert.deepEqual(statuses(60_000), [expected[0], ['node.hub/memory-pressure', 'NoSchedule'], expected[1]]);
  assert.deepEqual(statuses(60_001), expected);
  assert.equal(byType(deriveNodeConditions(host({ loadSummary: load(80) }), nowMs), 'MemoryPressure').status, 'False');
  const offline = host({ online: false, loadSummary: load(100) });
  assert.deepEqual(keys(deriveNodeTaints(offline, deriveNodeConditions(offline, nowMs))), ['node.hub/offline']);
});

test('topology shares load across adapters and leaves legacy IDs and unobserved load separate', () => {
  const common = { machineGroupId: group };
  const hosts = [
    host({ ...common, hostId: 'dsh', adapterType: 'dsh', activeTurnsCount: 1, loadSummary: load(90, 800, 20) }),
    host({ ...common, hostId: 'cli', activeTurnsCount: 2, cordoned: true, loadSummary: load(70, 400, 50) }),
    host({ ...common, hostId: 'older', lastSeenAt: iso(nowMs - 100_000), loadSummary: load(100, 100_000, 100) }),
    host({ hostId: 'legacy', machine: 'shared-label', machineGroupId: 'untrusted group' }),
    host({ hostId: 'legacy-2', machine: 'shared-label', loadSummary: load(10) }),
  ];
  const topology = buildClusterTopology(hosts, nowMs);
  assert.deepEqual(buildClusterTopology([...hosts].reverse(), nowMs), topology);
  const machine = topology.machines.find(({ machineGroupId }) => machineGroupId === group);
  assert.deepEqual(machine.hostIds, ['cli', 'dsh', 'older']);
  assert.deepEqual(machine.loadSummary, { cpuPct: 50, memoryPct: 90, freshness: 'fresh' });
  assert.deepEqual(keys(machine.taints), ['node.hub/memory-pressure']);
  assert.equal(byType(machine.conditions, 'Cordoned').reason, 'SomeRuntimesCordoned');
  assert.deepEqual(topology.machines.filter(({ machineGroupId }) => !machineGroupId)
    .map(({ machineId }) => machineId), ['host:legacy', 'host:legacy-2']);
  const cli = topology.runtimes.find(({ hostId }) => hostId === 'cli');
  assert.equal(cli.activeTurnsCount, 2);
  assert.equal(cli.adapterType, 'copilot-cli');
  assert.equal(cli.loadSummary, undefined);
  assert.deepEqual(keys(cli.taints), ['node.hub/cordoned', 'node.hub/memory-pressure']);
  assert.equal(topology.runtimes.find(({ hostId }) => hostId === 'older').activeTurnsCount, null);
  assert.deepEqual(topology.summary, { machineCount: 3, runtimeCount: 5, readyRuntimeCount: 4, schedulableRuntimeCount: 2 });
});

test('task requirements scope GitHub authorization, Playwright, and taint tolerations', () => {
  const unavailable = host({
    cordoned: true, loadSummary: load(100),
    controlPlane: { toolchains: { playwright: '1.57' }, probes: { playwrightBrowser: { ok: false }, githubApi: { ok: false } } },
    workspaceTree: [
      { git: { repo: 'acme/one', githubProfileReady: false } },
      { git: { repo: 'acme/two', githubProfileReady: true } },
    ],
  });
  const maintenance = { nowMs, allowCordoned: true, allowMemoryPressure: true, requirePush: true };
  const blocked = evaluateHostSchedulability(unavailable, { nowMs, requirePlaywright: true, requirePush: true, repo: 'ACME/one' });
  assert.equal(blocked.schedulable, false);
  assert.deepEqual(keys(blocked.blockingTaints), [
    'node.hub/cordoned', 'node.hub/memory-pressure', 'auth.hub/github-degraded', 'node.hub/playwright-required',
  ]);
  const unrelated = evaluateHostSchedulability(unavailable, { ...maintenance, repo: 'acme/two' });
  assert.equal(unrelated.schedulable, true);
  assert.equal(unrelated.scorePenalty, 1);
  assert.deepEqual(keys(unrelated.warnings), ['auth.hub/github-degraded']);
  const wrongEffect = { key: 'auth.hub/github-degraded', effect: 'PreferNoSchedule' };
  assert.equal(evaluateHostSchedulability(unavailable, { ...maintenance, repo: 'acme/one', tolerations: [wrongEffect] }).schedulable, false);
  assert.deepEqual(evaluateHostSchedulability(unavailable, { ...maintenance, repo: 'acme/two', tolerations: [wrongEffect] }),
    { schedulable: true, scorePenalty: 0, blockingTaints: [], warnings: [] });
  assert.equal(evaluateHostSchedulability(host({ online: false }), maintenance).schedulable, false);
  assert.deepEqual(keys(evaluateHostSchedulability(host({ health: 'failed' }), maintenance).blockingTaints),
    ['node.hub/execution-unhealthy']);
  assert.equal(evaluateHostSchedulability(host(), { nowMs, requirePlaywright: true }).schedulable, false);
  assert.equal(evaluateHostSchedulability(host({ controlPlane: { probes: { playwrightBrowser: { ok: true } } } }),
    { nowMs, requirePlaywright: true }).schedulable, true);
});
