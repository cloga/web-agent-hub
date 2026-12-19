'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  evaluateDequeueHostCandidate, selectDequeueHost, selectWorkspaceForDequeueHost,
} = require('../src/lib/workOrderDequeueRouting');

const nowMs = Date.parse('2026-12-16T00:00:00Z');
const repo = 'example/project';
const ready = { pushHealth: 'ok', canGitPush: true, canCreatePr: true };
const workspace = (workspaceId, git = {}) => ({ workspaceId, path: `/work/${workspaceId}`, git: { repo, ...git } });
const host = (overrides = {}) => ({
  lastSeenAt: new Date(nowMs).toISOString(),
  adapterType: 'copilot-cli',
  workspaceTree: [workspace(repo)],
  ...overrides,
});
const inputs = {
  nodeMap: new Map(),
  roomSession: { isSuperMaster: true },
  member: { memberId: 'owner', role: 'owner' },
  targetRepo: { repo },
  isWriteTask: true,
  nowMs,
  mergeHost: (_, heartbeat) => heartbeat,
};

test('base drift filters an eligible preferred host before dispatch and does not spend failure budgets', () => {
  const reason = 'workspace_base_drift_exceeded';
  const controlPlane = { toolchains: { node: '22.1', git: '2.47' } };
  const stale = host({ controlPlane, workspaceTree: [workspace('stale', { ...ready, behindBase: 21, baseBranch: 'main' })] });
  const fresh = host({ controlPlane, workspaceTree: [workspace('fresh', { ...ready, behindBase: 20 })] });
  const hostMap = new Map([['stale', stale], ['fresh', fresh]]);
  const options = { ...inputs, hostMap, preferredHostId: 'stale' };
  const metadata = { consumeRetryBudget: false, tripCircuitBreaker: false, behindBase: 21, threshold: 20, baseBranch: 'main' };
  assert.deepEqual(evaluateDequeueHostCandidate('stale', options), { candidate: null, reason, temporary: true, metadata });
  assert.equal(selectDequeueHost(options).chosen.hostId, 'fresh');
  assert.equal(selectDequeueHost({ ...options, maxBaseDriftCommits: 21 }).chosen.hostId, 'stale');
  assert.equal(selectDequeueHost({ ...options, allowStaleBase: true }).chosen.hostId, 'stale');
  assert.deepEqual(selectDequeueHost({ ...options, candidateHostIds: ['stale'] }).baseDriftRejection, { reason, metadata });
  assert.deepEqual(selectDequeueHost({ ...options, candidateHostIds: ['stale'] }).capacityBlockers, [reason]);
});

test('unknown drift fails open and only visible, otherwise eligible workspaces produce a drift rejection', () => {
  for (const behindBase of [undefined, null, '21', 0, -1, 21.5, Infinity]) {
    const ws = workspace('legacy', { behindBase });
    assert.equal(selectWorkspaceForDequeueHost([ws], repo, { maxBaseDriftCommits: 0 }).workspace, ws);
  }
  const tree = [
    workspace('managed:stale', { ...ready, behindBase: 42 }),
    workspace('fresh', { ...ready, behindBase: 1 }),
  ];
  assert.equal(selectWorkspaceForDequeueHost(tree, repo, { isWriteTask: true }).workspace.workspaceId, 'fresh');
  assert.equal(selectWorkspaceForDequeueHost(tree, repo, {
    preferredWorkspaceId: 'managed:stale',
  }).reason, 'workspace_base_drift_exceeded');
  assert.equal(selectWorkspaceForDequeueHost(tree, repo, {
    hiddenWorkspaceIds: ['managed:stale', 'fresh'],
  }).reason, 'workspace_not_found');
});

test('readonly fallback excludes signed-out nodes and requires requested tools but not GitHub or push readiness', () => {
  const noPush = { pushHealth: 'blocked', canGitPush: false, canCreatePr: false };
  const hostMap = new Map([
    ['signed-out', host({ copilotAuthStatus: 'signed_out', controlPlane: { toolchains: { az: '2.81', playwright: true } } })],
    ['missing-browser', host({ controlPlane: { toolchains: { az: '2.81' }, probes: { playwrightBrowser: { ok: false } } } })],
    ['missing-az', host({ controlPlane: { toolchains: { playwright: true } } })],
    ['read-only', host({ workspaceTree: [workspace('readonly-ws', noPush)], queuedTurnsCount: 1,
      controlPlane: { toolchains: { az: '2.81', playwright: true }, probes: { githubApi: { ok: false } } } })],
  ]);
  const select = (overrides = {}) => selectDequeueHost({
    ...inputs, hostMap, preferredHostId: 'signed-out', isWriteTask: false,
    requiredToolchains: ['az', 'playwright'], ...overrides,
  });
  const result = select();
  assert.equal(result.preferredRejectionReason, 'auth.hub/copilot-signed-out');
  assert.ok(result.blockingTaintKeys.includes('auth.hub/copilot-signed-out'));
  assert.equal(result.chosen.hostId, 'read-only');
  assert.equal(result.chosen.workspaceId, 'readonly-ws');
  assert.equal(select({ isWriteTask: true }).chosen, null);
});

test('execution health gates apply in both modes; GitHub probe and Git capability gates only apply to repo writes', () => {
  const evaluate = (heartbeat, options) => evaluateDequeueHostCandidate('candidate', {
    ...inputs, hostMap: new Map([['candidate', heartbeat]]), ...options,
  });
  for (const [overrides, reason] of [
    [{ lastSeenAt: new Date(nowMs - 90_000).toISOString() }, 'host_offline'],
    [{ status: 'offline' }, 'host_offline'],
    [{ health: 'failed' }, 'host_unhealthy'],
    [{ drainingSessionIds: ['session'] }, 'host_draining'],
    [{ controlPlane: { probes: { spawnPipe: { ok: false } } } }, 'spawn_pipe_unhealthy'],
  ]) {
    assert.deepEqual(evaluate(host(overrides), { isWriteTask: false }), { candidate: null, reason });
  }
  const unhealthyGitHub = host({ controlPlane: { probes: { githubApi: { ok: false } } } });
  assert.equal(evaluate(unhealthyGitHub).reason, 'github_api_unhealthy');
  assert.ok(evaluate(unhealthyGitHub, { isWriteTask: false }).candidate);
  assert.ok(evaluate(unhealthyGitHub, { targetRepo: null }).candidate);

  for (const [git, reason] of [
    [{ pushHealth: 'blocked' }, 'push_health_blocked'],
    [{ pushHealth: 'warning', pushHealthReason: 'github_auth_required' }, 'push_health_warning:github_auth_required'],
    [{ canGitPush: false }, 'cannot_git_push'],
    [{ canCreatePr: false }, 'cannot_create_pr'],
  ]) {
    const heartbeat = host({ workspaceTree: [workspace(repo, git)] });
    assert.equal(evaluate(heartbeat).reason, reason);
    assert.ok(evaluate(heartbeat, { isWriteTask: false }).candidate);
  }
  assert.ok(evaluate(host()).candidate);
  assert.ok(evaluate(host({ workspaceTree: [{ workspaceId: repo, path: '/legacy' }] })).candidate);
  assert.equal(evaluate(host({ workspaceTree: [] })).reason, 'workspace_not_found');
});

test('ambiguous matches prefer verified, then managed, then lexical workspace IDs, after removing ineligible matches', () => {
  const tree = [
    workspace('z-verified', ready),
    workspace('managed:bad', { ...ready, canCreatePr: false }),
    workspace('managed:legacy'),
    workspace('a-verified', ready),
  ];
  const choose = (workspaceTree) => selectWorkspaceForDequeueHost(workspaceTree, repo, { isWriteTask: true });
  assert.equal(choose(tree).workspace.workspaceId, 'a-verified');
  assert.equal(choose([...tree].reverse()).workspace.workspaceId, 'a-verified');
  assert.equal(choose([...tree, workspace('managed:verified', ready)]).workspace.workspaceId, 'managed:verified');
});

test('retain an eligible preferred host; otherwise rank by write readiness, adapter, capacity and host ID', () => {
  const hosts = [
    ['explicit', host({ adapterType: 'dsh', activeTurnsCount: 6 })],
    ['legacy-idle', host({ adapterType: 'dsh' })],
    ['copilot-idle', host({ workspaceTree: [workspace('verified', ready)] })],
    ...[['dsh-busy', 4], ['dsh-z', 2], ['dsh-a', 2]].map(([id, activeTurnsCount]) => [
      id, host({ adapterType: 'dsh', activeTurnsCount, workspaceTree: [workspace('verified', ready)] }),
    ]),
  ];
  const route = (entries, preferredHostId) => selectDequeueHost({
    ...inputs, hostMap: new Map(entries), preferredHostId,
  });
  const kept = route(hosts, 'explicit');
  assert.equal(kept.chosen.hostId, 'explicit');
  assert.equal(kept.rerouted, false);
  assert.equal(kept.evaluatedCount, 1);

  const drained = [['explicit', host({ adapterType: 'dsh', draining: true })], ...hosts.slice(1)];
  for (const entries of [drained, [...drained].reverse()]) {
    const rerouted = route(entries, 'explicit');
    assert.equal(rerouted.chosen.hostId, 'dsh-a');
    assert.equal(rerouted.rerouted, true);
    assert.equal(rerouted.preferredRejectionReason, 'host_draining');
    assert.equal(rerouted.evaluatedCount, entries.length);
  }
  assert.equal(route(drained, 'missing-original').chosen.hostId, 'copilot-idle');
});

test('room scope applies even to the preferred host and unbound work cannot keep a hidden workspace override', () => {
  const options = {
    ...inputs,
    hostMap: new Map([['outside', host()], ['inside', host()]]),
    nodeMap: new Map([['inside', { hiddenWorkspaces: { guest: ['private'] } }]]),
    roomSession: { participants: ['inside'] },
    member: { role: 'family', memberId: 'guest', allowedHosts: ['*'] },
    targetRepo: null,
    preferredWorkspaceId: 'private',
  };
  const rerouted = selectDequeueHost({ ...options, preferredHostId: 'outside' });
  assert.equal(rerouted.preferredRejectionReason, 'outside_room_scope');
  assert.equal(rerouted.chosen.hostId, 'inside');
  assert.equal(rerouted.chosen.workspaceId, '');

  const denied = selectDequeueHost({ ...options, preferredHostId: 'inside' });
  assert.equal(denied.preferredRejectionReason, 'acl_denied');
  assert.equal(denied.chosen, null);
});

test('load can spread eligible fallbacks without promoting a low-load host missing write capability', () => {
  const groupA = 'mg_' + 'a'.repeat(32);
  const groupB = 'mg_' + 'b'.repeat(32);
  const measured = { cpuPct: 10, memoryPct: 10, sampledAtMs: nowMs };
  const hostMap = new Map([
    ['original', host({ machineGroupId: groupA, activeTurnsCount: 2,
      workspaceTree: [workspace(repo, { ...ready, pushHealth: 'blocked' })] })],
    ['a-idle', host({ machineGroupId: groupA, workspaceTree: [workspace(repo, ready)], loadSummary: measured })],
    ['b-idle', host({ machineGroupId: groupB, workspaceTree: [workspace(repo, ready)], loadSummary: measured })],
    ['first-no-pr', host({ workspaceTree: [workspace(repo, { ...ready, canCreatePr: false })],
      loadSummary: { ...measured, cpuPct: 0 } })],
  ]);
  const result = selectDequeueHost({ ...inputs, hostMap, preferredHostId: 'original' });
  assert.equal(result.chosen.hostId, 'b-idle');
  assert.equal(result.preferredRejectionReason, 'push_health_blocked');
});

test('load-ranked dequeue honors the saved shortlist and reranks a healthy former preference without bypassing ACLs', () => {
  const workspaceTree = [workspace('repo', ready)];
  const controlPlane = { toolchains: { node: '22.14', git: '2.47' } };
  const entry = (hostId, activeTurnsCount) => [hostId, host({ activeTurnsCount, workspaceTree, controlPlane })];
  const result = selectDequeueHost({
    ...inputs, preferredHostId: 'former', candidateHostIds: ['former', 'second', 'private-host', 'hidden-workspace'],
    member: { role: 'family', memberId: 'guest', allowedHosts: ['*'] },
    hostMap: new Map([entry('former', 2), entry('second', 1), entry('outside-shortlist', 0),
      entry('private-host', 0), entry('hidden-workspace', 0)]),
    nodeMap: new Map([
      ['private-host', { allowedMembers: ['owner'] }],
      ['hidden-workspace', { hiddenWorkspaces: { guest: ['repo'] } }],
    ]),
  });
  assert.equal(result.chosen.hostId, 'second');
  assert.equal(result.rerouted, true);
});

test('automatic dequeue excludes cordoned and shared-memory-pressure hosts; an explicit preference tolerates maintenance only', () => {
  const workspaceTree = [workspace('repo', ready)];
  const controlPlane = { toolchains: { node: '22.14', git: '2.47' } };
  const group = `mg_${'a'.repeat(32)}`;
  const entry = (id, overrides) => [id, host({ workspaceTree, controlPlane, ...overrides })];
  const hostMap = new Map([
    entry('hot', { machineGroupId: group, loadSummary: { cpuPct: 10, memoryPct: 90, sampledAtMs: nowMs } }),
    entry('sibling', { machineGroupId: group }),
    entry('cordoned', { cordoned: true }),
    entry('legacy', { activeTurnsCount: 7 }),
  ]);
  const route = (overrides) => selectDequeueHost({ ...inputs, hostMap, ...overrides });
  const tainted = { candidateHostIds: ['sibling', 'cordoned'] };
  const blocked = route({ ...tainted, preferredHostId: 'cordoned' });
  assert.equal(blocked.chosen, null);
  assert.deepEqual(blocked.blockingTaintKeys, ['node.hub/cordoned', 'node.hub/memory-pressure']);
  assert.equal(route({ candidateHostIds: [...tainted.candidateHostIds, 'legacy'] }).chosen.hostId, 'legacy');
  for (const preferredHostId of tainted.candidateHostIds) {
    const result = route({ preferredHostId });
    assert.equal(result.chosen.hostId, preferredHostId);
    assert.equal(result.rerouted, false);
  }
  try {
    hostMap.get('cordoned').draining = true;
    const result = route({ preferredHostId: 'cordoned' });
    assert.equal(result.preferredRejectionReason, 'host_draining');
    assert.equal(result.chosen.hostId, 'legacy');
  } finally {
    delete hostMap.get('cordoned').draining;
  }
  const stale = selectDequeueHost({ ...inputs, hostMap, nowMs: nowMs + 60_001, ...tainted });
  assert.equal(stale.chosen.hostId, 'sibling');
});

test('candidate routing prefers healthy resources even over write readiness, but explicit work can stay pinned', () => {
  const group = 'mg_' + 'a'.repeat(32);
  const measured = { cpuPct: 0, memoryPct: 10, sampledAtMs: nowMs };
  const route = ({ load, candidates, preferredHostId = 'hot' }) => {
    const hostMap = new Map([
      ['hot', host({ machineGroupId: group, workspaceTree: [workspace(repo, ready)], loadSummary: { ...measured, ...load } })],
      ['sibling', host({ machineGroupId: group, workspaceTree: [workspace(repo, ready)], loadSummary: measured })],
      ['available', host({ activeTurnsCount: 3, loadSummary: measured })],
    ]);
    return selectDequeueHost({ ...inputs, isWriteTask: false, hostMap,
      preferredHostId, candidateHostIds: candidates }).chosen.hostId;
  };
  assert.equal(route({ load: { memoryPct: 90 }, candidates: ['hot', 'sibling', 'available'] }), 'available');
  assert.equal(route({ load: { diskFreePct: 5 }, candidates: ['hot', 'available'] }), 'available');
  assert.equal(route({ load: { diskFreeGb: 1.99 }, candidates: ['hot', 'sibling', 'available'] }), 'sibling');
  assert.equal(route({ load: { diskFreeGb: 1.99 }, candidates: ['hot'] }), 'hot');
  assert.equal(route({ load: { memoryPct: 90, diskFreeGb: 1.99 } }), 'hot');
  assert.equal(route({ load: { memoryPct: 90, sampledAtMs: nowMs - 60_001 }, candidates: ['hot', 'available'] }), 'hot');
});

test('scoped dequeue admits six active turns without backlog but still blocks on backlog or 90% RAM', () => {
  const route = (queuedTurnsCount, memoryPct) => selectDequeueHost({
    ...inputs, candidateHostIds: ['worker'],
    hostMap: new Map([['worker', host({
      workspaceTree: [workspace(repo, ready)],
      controlPlane: { toolchains: { node: '22.14', git: '2.47' } },
      activeTurnsCount: 6,
      queuedTurnsCount,
      loadSummary: { memoryPct, sampledAtMs: nowMs },
    })]]),
  });
  assert.equal(route(0, 89).chosen.hostId, 'worker');
  const backlogged = route(1, 89);
  assert.equal(backlogged.chosen, null);
  assert.deepEqual(backlogged.capacityBlockers, ['host_saturated']);
  const hot = route(0, 90);
  assert.equal(hot.chosen, null);
  assert.deepEqual(hot.blockingTaintKeys, ['node.hub/memory-pressure']);
});
