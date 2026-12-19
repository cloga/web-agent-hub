'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { runFactoryMetamonitor } = require('../src/lib/factoryMetamonitor');
const {
  normalizeDependsOn,
  normalizeConflictScope,
  normalizeConflictPaths,
  validatePrerequisiteRefs,
  detectDependencyCycle,
  evaluateWorkOrderDependencies,
  findActiveConflicts,
} = require('../src/lib/workOrderDependencies');
const { isClosedForSweep } = require('../src/lib/dueWorkOrderSweep');
const { isActiveWorkOrderForStatus } = require('../src/lib/workOrders');
const { compactSuperMasterDirectory } = require('../src/lib/superMaster');

const originalLoad = Module._load;
Module._load = function loadWithAzureStub(request) {
  if (request === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
let MemoryStore, resetStoreForTest, auth, webPubSub, sessions;
try {
  ({ MemoryStore, resetStoreForTest } = require('../src/lib/store'));
  auth = require('../src/lib/auth');
  webPubSub = require('../src/lib/webPubSub');
  sessions = require('../src/functions/sessions');
} finally {
  Module._load = originalLoad;
}

process.env.HUB_SESSION_SECRET ||= 'test-session-secret-work-order-deps-0123456789';
process.env.HUB_MEMBERS_JSON ||= JSON.stringify([{ memberId: 'owner', displayName: 'Owner', role: 'owner', passcode: 'test-passcode' }]);

function ownerCookie() {
  return auth.buildSessionCookie(auth.signSessionToken('owner'), { secure: false }).split(';')[0];
}

function makeReq({ params = {}, headers = {}, body = {} } = {}) {
  const hdrs = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    params,
    headers: { get: (name) => hdrs.get(String(name).toLowerCase()) || null },
    json: async () => body,
  };
}

async function createDependencyFixture(t) {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const sent = [];
  const origSendToUser = webPubSub.sendToUser;
  const origSendToGroup = webPubSub.sendToGroup;
  webPubSub.sendToUser = async (payload) => { sent.push(payload); return { sent: true }; };
  webPubSub.sendToGroup = async () => ({ sent: true });
  t.after(() => {
    webPubSub.sendToUser = origSendToUser;
    webPubSub.sendToGroup = origSendToGroup;
    resetStoreForTest(null);
  });

  const nowIso = new Date().toISOString();
  await store.saveAgentNode({
    agentId: 'worker-a',
    displayName: 'Worker A',
    adapterType: 'copilot-cli',
    allowedMembers: ['owner'],
  });
  await store.upsertHost({
    hostId: 'worker-a',
    displayName: 'Worker A',
    adapterType: 'copilot-cli',
    lastSeenAt: nowIso,
    online: true,
    workspaceTree: [{
      workspaceId: 'ws_repo',
      title: 'web-agent-hub',
      path: '/workspace/project',
      git: { repo: 'example/project', pushHealth: 'ready', canCreatePr: true, canGitPush: true },
    }],
  });
  const smSession = await store.createSession({
    sessionId: 'sm_dep_test',
    memberId: 'owner',
    hostId: 'worker-a',
    title: 'Super Master',
    kind: 'single',
    isSuperMaster: true,
    projectRepo: { repo: 'example/project' },
  });
  return { store, smSession, sent };
}

test('queued and immediate continuations inherit the durable hook unless replaced or cancelled', async (t) => {
  const { store, smSession } = await createDependencyFixture(t);
  const sessionId = smSession.sessionId;
  const repo = 'example/project';
  const parentHook = { status: 'registered', followupId: 'fu_parent', ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sessionId, precondition: { kind: 'pr_merged', repo, prNumber: 17 },
    nextGoal: 'Confirm rollout after the merge', dedupeKey: 'parent', wakeOnTerminal: true };
  for (const [suffix, options, status] of [
    ['queued', { dependsOn: ['gate'] }, 'registered'],
    ['immediate', {}, 'registered'],
    ['explicit', { followup: { precondition: 'terminal', nextGoal: 'Use a new goal' } }, 'registered'],
    ['cancelled', {}, 'cancelled'],
    ['disposed', {}, 'disposed'],
    ['foreign_hook', {}, 'registered'],
  ]) {
    const workOrderId = `parent_${suffix}`;
    const base = { createdBy: { memberId: 'owner' }, configSnapshot: { projectRepo: { repo }, executionMode: 'autopilot' } };
    await store.createWorkOrder(sessionId, { ...base, workOrderId, status: 'failed', targetHostIds: ['worker-a'],
      nodes: { 'worker-a': { status: 'failed' } }, followupHook: { ...parentHook, status,
        ...(suffix === 'foreign_hook' ? { ownerMemberId: 'another-member' } : {}) } });
    if (suffix === 'queued') await store.createWorkOrder(sessionId, { ...base, workOrderId: 'gate', status: 'running' });
    const response = await sessions.handleCreateWorkOrder(makeReq({
      params: { sessionId }, headers: { cookie: ownerCookie() },
      body: { projectRepo: repo, targetHostId: 'worker-a', title: suffix, prompt: `Continue ${suffix}`,
        acceptanceCriteria: ['Verify completion'], executionMode: 'hitl', continuationOf: { roomId: sessionId, workOrderId }, ...options },
    }));
    assert.equal(response.status, 201, JSON.stringify(response.jsonBody));
    const hook = (await store.getWorkOrder(sessionId, response.jsonBody.workOrder.workOrderId)).followupHook;
    if (['cancelled', 'disposed', 'foreign_hook'].includes(suffix)) {
      assert.equal(hook, undefined);
    } else if (suffix === 'explicit') {
      assert.equal(hook.nextGoal, 'Use a new goal');
    } else {
      for (const key of ['ownerSuperMasterSessionId', 'precondition', 'nextGoal', 'wakeOnTerminal']) {
        assert.deepEqual(hook?.[key], parentHook[key], `${suffix}: ${key}`);
      }
      assert.notEqual(hook.dedupeKey, parentHook.dedupeKey);
    }
  }
});

test('a shared Group continuation cannot inherit another member’s private follow-up', async (t) => {
  const { store } = await createDependencyFixture(t);
  const previousMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    ...JSON.parse(previousMembers), { memberId: 'guest', role: 'family', allowedHosts: ['*'] },
  ]);
  t.after(() => { process.env.HUB_MEMBERS_JSON = previousMembers; });
  const roomId = 'group_shared_hook';
  const hostId = 'worker-a';
  const repo = 'example/project';
  await store.saveAgentNode({ agentId: hostId, adapterType: 'copilot-cli', allowedMembers: ['owner', 'guest'] });
  await store.createSession({ sessionId: roomId, memberId: 'owner', kind: 'room', participants: [hostId] });
  await store.createSession({ sessionId: 'sm_guest', memberId: 'guest', hostId, isSuperMaster: true });
  const goal = 'Private follow-up for the original member';
  await store.createWorkOrder(roomId, { workOrderId: 'failed', status: 'failed', createdBy: { memberId: 'guest' },
    targetHostIds: [hostId], nodes: { [hostId]: { status: 'failed' } },
    configSnapshot: { projectRepo: { repo }, executionMode: 'autopilot' },
    followupHook: { status: 'registered', followupId: 'fu_guest', ownerMemberId: 'guest',
      ownerSuperMasterSessionId: 'sm_guest', precondition: { kind: 'terminal' }, nextGoal: goal, wakeOnTerminal: true },
  });
  const response = await sessions.handleCreateWorkOrder(makeReq({
    params: { sessionId: roomId }, headers: { cookie: ownerCookie() },
    body: { projectRepo: repo, targetHostId: hostId, title: 'Retry', prompt: 'Continue the shared work',
      acceptanceCriteria: ['Verify completion'], executionMode: 'hitl', continuationOf: { roomId, workOrderId: 'failed' } },
  }));
  assert.equal(response.status, 201, JSON.stringify(response.jsonBody));
  assert.ok(!JSON.stringify(response.jsonBody).includes(goal));
  assert.equal((await store.getWorkOrder(roomId, response.jsonBody.workOrder.workOrderId)).followupHook, undefined);
});

test('scheduler and monitor leave a recovered order waiting on its host without rewriting it', async (t) => {
  const { store, smSession, sent } = await createDependencyFixture(t);
  const roomId = smSession.sessionId;
  const nowMs = Date.now() + 20 * 60_000;
  const old = new Date(nowMs - 20 * 60_000).toISOString();
  const repo = 'example/project';
  const projectRepo = { repo };
  const ref = (workOrderId) => ({ kind: 'verified', workOrderId, roomId, repo });
  const scope = { createdAt: old, updatedAt: old, createdBy: { memberId: 'owner' }, configSnapshot: { projectRepo } };
  await store.upsertHost({ hostId: 'worker-a', online: false });
  await store.createWorkOrder(roomId, {
    ...scope, workOrderId: 'wo_recovered', status: 'superseded', deliveryEvidence: { repo, prNumber: 92 },
  });
  const prReader = async () => ({ merged: true, state: 'closed', mergedAt: old });
  const promote = (id, time) => sessions.promoteQueuedBlockedWorkOrder(store, roomId, id, { nowMs: time, prReader });
  const ids = ['wo_host_wait', 'wo_host_wait_partial'];
  for (const id of ids) {
    await store.createWorkOrder(roomId, {
      ...scope, workOrderId: id, status: 'queued_blocked', targetHostIds: ['worker-a'],
      dependsOn: [ref('wo_recovered'), ...(id.endsWith('partial') ? [{ kind: 'pr_merged', repo, prNumber: 93 }] : [])],
    });
    assert.equal((await promote(id, nowMs)).state, 'no_healthy_host');
  }
  // Keep one row in the format already written by the scheduler before this fix.
  await store.mutateWorkOrder(roomId, ids[0], (latest) => ({
    patch: { dependencyState: {
      status: latest.dependencyState.status, blockers: latest.dependencyState.blockers,
      reason: latest.dependencyState.reason, checkedAt: latest.dependencyState.checkedAt,
    } },
  }));
  const waiting = await Promise.all(ids.map((id) => store.getWorkOrder(roomId, id)));
  assert.ok(waiting.every((order) => order.dependencyRecovery.resolutions[0].outcome === 'pr_merged'));
  assert.ok(waiting.every((order) => /ineligible: host_offline/.test(order.dependencyState.reason)));
  const mutations = t.mock.method(store, 'mutateWorkOrder');
  for (const time of [nowMs + 60_000, nowMs + 20 * 60_000]) {
    const report = await runFactoryMetamonitor({ store, nowMs: time, members: auth.loadMembers() });
    assert.equal(report.readOnly, true);
    assert.deepEqual(report.planes.schedulerFollowup.dependencyRecoveries, []);
    assert.ok(!report.planes.schedulerFollowup.stalledQueuedBlocked.some((item) => ids.includes(item.workOrderId)));
    for (const [i, id] of ids.entries()) {
      const retry = await promote(id, time);
      assert.deepEqual(retry, { changed: false, state: 'no_healthy_host' });
      assert.deepEqual(await store.getWorkOrder(roomId, id), waiting[i]);
    }
  }
  assert.equal(mutations.mock.calls.filter(({ arguments: args }) => ids.includes(args[1])).length, 0);
  assert.equal(sent.length, 0);

  const resumedAt = nowMs + 21 * 60_000;
  t.mock.timers.enable({ apis: ['Date'], now: resumedAt });
  await store.upsertHost({ hostId: 'worker-a', online: true });
  assert.equal((await promote(ids[0], resumedAt)).state, 'dispatched');
  const dispatched = await store.getWorkOrder(roomId, ids[0]);
  assert.equal(dispatched.dependencyState.status, 'ready');
  assert.deepEqual(dispatched.dependencyRecovery, waiting[0].dependencyRecovery);

  await store.mutateWorkOrder(roomId, 'wo_recovered', () => ({ patch: {
    status: 'running', appends: [{ appendId: 'rework', status: 'running' }],
  } }));
  const blocked = await promote(ids[1], resumedAt);
  assert.deepEqual(blocked, { changed: true, state: 'waiting' });
  const reblocked = await store.getWorkOrder(roomId, ids[1]);
  assert.equal(reblocked.dependencyState.blockers[0].workOrderId, 'wo_recovered');
  assert.deepEqual(reblocked.dependencyRecovery, waiting[1].dependencyRecovery);
});

test('monitor can record a new quiet-lineage receipt without discarding valid sibling evidence or the host wait', async (t) => {
  const { store, smSession } = await createDependencyFixture(t);
  const roomId = smSession.sessionId;
  const nowMs = Date.now() + 20 * 60_000;
  const old = new Date(nowMs - 20 * 60_000).toISOString();
  const repo = 'example/project';
  const ref = (workOrderId) => ({ kind: 'verified', workOrderId, roomId, repo });
  const scope = { createdAt: old, updatedAt: old, createdBy: { memberId: 'owner' }, projectRepo: { repo } };
  const dependencyState = {
    status: 'waiting', blockers: [], reason: 'Dependencies satisfied; waiting for a healthy host.', checkedAt: old,
  };
  const earlier = { workOrderId: 'wo_recent', replacementWorkOrderId: 'wo_recent',
    outcome: 'pr_merged', repo, prNumber: 94, mergedAt: old };
  await store.createWorkOrder(roomId, {
    ...scope, workOrderId: 'wo_recent', status: 'superseded', deliveryEvidence: { repo, prNumber: 94 },
    supersededAt: new Date(nowMs - 60_000).toISOString(),
  });
  await store.createWorkOrder(roomId, {
    ...scope, workOrderId: 'wo_stale', status: 'superseded', deliveryEvidence: { repo, prNumber: 95 },
  });
  await store.createWorkOrder(roomId, {
    ...scope, workOrderId: 'wo_wait_host', status: 'queued_blocked', dependencyState,
    dependsOn: [ref('wo_recent'), ref('wo_stale')], dependencyRecovery: { at: old, resolutions: [earlier] },
  });
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, `https://api.github.com/repos/${repo}/pulls/95`);
    return Response.json({ number: 95, html_url: `https://github.com/${repo}/pull/95`,
      base: { repo: { full_name: repo } }, state: 'closed', merged: true, merged_at: old });
  });
  const options = { store, nowMs, members: auth.loadMembers() };
  const report = await runFactoryMetamonitor(options);
  const saved = await store.getWorkOrder(roomId, 'wo_wait_host');
  assert.equal(report.readOnly, false);
  assert.equal(report.planes.schedulerFollowup.dependencyRecoveries.length, 1);
  assert.deepEqual(saved.dependencyState, dependencyState);
  assert.deepEqual(saved.dependencyRecovery.resolutions[0], earlier);
  assert.equal(saved.dependencyRecovery.resolutions[1].prNumber, 95);
  const repeated = await runFactoryMetamonitor({ ...options, nowMs: nowMs + 60_000 });
  assert.equal(repeated.readOnly, true);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(await store.getWorkOrder(roomId, 'wo_wait_host'), saved);
});

test('normalizeDependsOn & detectDependencyCycle enforce same-repo refs and reject direct/indirect cycles', () => {
  const good = normalizeDependsOn([
    'wo_base',
    { kind: 'terminal', workOrderId: 'wo_other' },
    { kind: 'pr_merged', repo: 'example/project', prNumber: 207 },
  ], { defaultRoomId: 'sm_1', boundRepo: 'example/project' });
  assert.equal(good.ok, true);
  assert.equal(good.dependsOn.length, 3);

  const crossRepo = normalizeDependsOn([
    { kind: 'pr_merged', repo: 'other/repo', prNumber: 5 },
  ], { defaultRoomId: 'sm_1', boundRepo: 'example/project' });
  assert.equal(crossRepo.ok, false);
  assert.equal(crossRepo.code, 'CROSS_REPO_DEPENDENCY');

  const unknownRef = validatePrerequisiteRefs(
    [{ kind: 'verified', workOrderId: 'wo_missing' }],
    new Map(),
    { boundRepo: 'example/project' },
  );
  assert.equal(unknownRef.ok, false);
  assert.equal(unknownRef.code, 'UNKNOWN_DEPENDENCY');

  assert.equal(normalizeConflictScope('  deploy-swa  '), 'deploy-swa');
  assert.deepEqual(normalizeConflictPaths(['web\\app.js', './web/app.js', 'api/src/']), ['web/app.js', 'api/src']);
  assert.equal(normalizeConflictPaths(['../secret']), null);

  // Self cycle
  const selfCycle = detectDependencyCycle('wo_a', [{ kind: 'verified', workOrderId: 'wo_a' }], []);
  assert.equal(selfCycle.hasCycle, true);

  // 3-node indirect cycle: wo_a -> wo_b -> wo_c -> wo_a
  const existing = [
    { workOrderId: 'wo_b', dependsOn: [{ kind: 'verified', workOrderId: 'wo_c' }] },
    { workOrderId: 'wo_c', dependsOn: [{ kind: 'verified', workOrderId: 'wo_a' }] },
  ];
  const indirect = detectDependencyCycle('wo_a', [{ kind: 'verified', workOrderId: 'wo_b' }], existing);
  assert.equal(indirect.hasCycle, true);
  assert.deepEqual(indirect.cycle, ['wo_a', 'wo_b', 'wo_c', 'wo_a']);
});

test('1->N fan-out and M->1 fan-in persist queued_blocked without occupying slots and auto-dequeue with zero LLM', async (t) => {
  const { store, smSession, sent } = await createDependencyFixture(t);
  const sessionId = smSession.sessionId;

  // Create two base running work orders (wo_base1, wo_base2)
  const base1 = await store.createWorkOrder(sessionId, {
    workOrderId: 'wo_base1', roomId: sessionId, status: 'running', verificationStatus: 'pending_delivery',
    configSnapshot: { projectRepo: { repo: 'example/project' } }, nodes: {},
  });
  const base2 = await store.createWorkOrder(sessionId, {
    workOrderId: 'wo_base2', roomId: sessionId, status: 'running', verificationStatus: 'pending_delivery',
    configSnapshot: { projectRepo: { repo: 'example/project' } }, nodes: {},
  });

  // 1->N fan-out: fanA and fanB both depend on wo_base1
  const dispatchQueued = (title, dependsOn, extra = {}) => sessions.handleCreateWorkOrder(makeReq({
    params: { sessionId },
    headers: { cookie: ownerCookie() },
    body: {
      targetHostId: 'worker-a',
      projectRepo: 'example/project',
      title,
      prompt: `Execute ${title}`,
      acceptanceCriteria: ['Run unit tests and verify'],
      dependsOn,
      ...extra,
    },
  }));

  const fanARes = await dispatchQueued('Fan A', [base1.workOrderId], { idempotencyKey: 'fan-a-dedup' });
  const fanADup = await dispatchQueued('Fan A', [base1.workOrderId], { idempotencyKey: 'fan-a-dedup' });
  const fanBRes = await dispatchQueued('Fan B', [base1.workOrderId]);
  assert.equal(fanARes.status, 201);
  assert.equal(fanADup.status, 200);
  assert.equal(fanADup.jsonBody.deduplicated, true);
  assert.equal(fanADup.jsonBody.workOrder.workOrderId, fanARes.jsonBody.workOrder.workOrderId);
  assert.equal(fanBRes.status, 201);
  assert.equal(fanARes.jsonBody.workOrder.status, 'queued_blocked');
  assert.equal(fanARes.jsonBody.summary.status, 'queued_blocked');
  assert.equal(fanBRes.jsonBody.workOrder.status, 'queued_blocked');
  assert.deepEqual(fanARes.jsonBody.workOrder.nodes, {});
  assert.equal((await store.listPendingTurns('worker-a')).length, 0, 'queued_blocked must not dispatch turn.start immediately');

  // M->1 fan-in: joinOrder depends on BOTH wo_base1 and wo_base2
  const joinRes = await dispatchQueued('Join M->1', [
    { kind: 'verified', workOrderId: base1.workOrderId },
    { kind: 'verified', workOrderId: base2.workOrderId },
  ]);
  assert.equal(joinRes.status, 201);
  const joinId = joinRes.jsonBody.workOrder.workOrderId;

  // Satisfy only base1 -> fanA and fanB auto-dequeue, joinOrder stays queued_blocked
  await store.mutateWorkOrder(sessionId, base1.workOrderId, () => ({
    patch: { status: 'completed', verificationStatus: 'verified' },
  }));
  await sessions.reconcileAllExpiredRoomBatches(store, Date.now());

  const fanA = await store.getWorkOrder(sessionId, fanARes.jsonBody.workOrder.workOrderId);
  const fanB = await store.getWorkOrder(sessionId, fanBRes.jsonBody.workOrder.workOrderId);
  const joinMid = await store.getWorkOrder(sessionId, joinId);
  assert.equal(fanA.status, 'running');
  assert.equal(fanB.status, 'running');
  assert.equal(joinMid.status, 'queued_blocked');
  const pendingAfterFanout = await store.listPendingTurns('worker-a');
  assert.equal(pendingAfterFanout.length, 2);
  assert.equal(pendingAfterFanout[0].envelope.payload.workspacePath, '/workspace/project');
  assert.equal(pendingAfterFanout[0].envelope.payload.requireWorkspacePath, true);
  assert.equal(pendingAfterFanout[0].envelope.payload.reportFailureToHub, true);
  assert.match(pendingAfterFanout[0].envelope.payload.prompt, /Run unit tests and verify/);

  // Satisfy base2 -> joinOrder auto-dequeues (simulating restart/next sweep)
  await store.mutateWorkOrder(sessionId, base2.workOrderId, () => ({
    patch: { status: 'completed', verificationStatus: 'verified' },
  }));
  await sessions.reconcileAllExpiredRoomBatches(store, Date.now() + 1000);
  const joinAfter = await store.getWorkOrder(sessionId, joinId);
  assert.equal(joinAfter.status, 'running');
  assert.equal((await store.listPendingTurns('worker-a')).length, 3);
});

test('permanently blocked queues retire even when dependencyState already recorded the failure', async (t) => {
  const { store, smSession, sent } = await createDependencyFixture(t);
  const roomId = smSession.sessionId;
  const nowMs = Date.now();
  const at = new Date(nowMs).toISOString();
  const projectRepo = { repo: 'example/project' };
  const root = await store.createWorkOrder(roomId, { workOrderId: 'wo_pred', status: 'running', projectRepo });
  const dispatch = () => sessions.handleCreateWorkOrder(makeReq({
    params: { sessionId: roomId },
    headers: { cookie: ownerCookie() },
    body: {
      targetHostId: 'worker-a', projectRepo: projectRepo.repo, title: 'Blocked child', prompt: 'Run after the prerequisite',
      acceptanceCriteria: ['Verify the outcome'], dependsOn: [root.workOrderId], idempotencyKey: 'blocked-child',
    },
  }));
  const created = await dispatch();
  assert.equal(created.status, 201);
  const { workOrder: queued } = created.jsonBody;
  assert.deepEqual(queued.nodes, {});
  const { workOrder: stopped } = await store.mutateWorkOrder(roomId, root.workOrderId, () => ({ patch: { status: 'stopped' } }));
  const evaluation = await evaluateWorkOrderDependencies(queued, { roomOrders: [stopped, queued], nowMs });
  assert.equal(evaluation.state, 'permanently_blocked');
  await store.mutateWorkOrder(roomId, queued.workOrderId, () => ({ patch: {
    dependencyState: { status: evaluation.state, blockers: evaluation.blockers, reason: evaluation.reason, checkedAt: at },
    verificationStatus: 'verifying', verificationReworkPending: true,
    followupHook: { status: 'wake_pending', wakeLeaseUntil: nowMs + 1000 },
  } }));

  const promote = () => sessions.promoteQueuedBlockedWorkOrder(store, roomId, queued.workOrderId, { nowMs });
  assert.deepEqual(await promote(), { changed: true, state: 'permanently_blocked' });
  const retired = await store.getWorkOrder(roomId, queued.workOrderId);
  assert.equal(retired.status, 'blocked');
  assert.equal(retired.archivedAt, at);
  assert.equal(retired.closedAt, at);
  assert.equal(retired.closedReason, 'dependency_permanently_blocked');
  assert.equal(retired.followupHook.status, 'cancelled');
  assert.equal(retired.followupHook.cancelReason, retired.closedReason);
  assert.equal(retired.followupHook.wakeLeaseUntil, 0);
  assert.deepEqual(retired.dependencyState.blockers, evaluation.blockers);
  assert.equal(isActiveWorkOrderForStatus(retired), false);
  assert.equal(isClosedForSweep(retired), true);
  const sibling = { ...queued, workOrderId: 'wo_still_queued' };
  const activeWorkOrders = [retired, sibling].map((order) => ({
    workOrderId: order.workOrderId, roomId, status: order.status,
    ...(order === sibling ? { summary: 'x'.repeat(16_000) } : {}),
  }));
  const directory = { agents: [], activeWorkOrders, delegatedWorkOrders: [], groups: [] };
  assert.equal(compactSuperMasterDirectory(directory,
    new Map([[sibling.workOrderId, { tier: 0, createdAt: nowMs }]])), true);
  assert.equal(directory.queuedBlockedSummary.total, 1);
  assert.deepEqual(await promote(), { changed: false, state: 'skipped' });
  assert.deepEqual(await store.getWorkOrder(roomId, queued.workOrderId), retired);
  assert.equal(sent.length, 0);
  const replay = await dispatch();
  assert.equal(replay.status, 200);
  assert.equal(replay.jsonBody.deduplicated, true);
  assert.equal(replay.jsonBody.queuedBlocked, false);
  assert.equal(replay.jsonBody.workOrder.workOrderId, queued.workOrderId);
  assert.equal(replay.jsonBody.summary.status, retired.status);
});

test('queued dependencies can be edited and stopped before the order retires', async (t) => {
  const { store, smSession } = await createDependencyFixture(t);
  const sessionId = smSession.sessionId;
  await store.createWorkOrder(sessionId, {
    workOrderId: 'wo_pred', roomId: sessionId, status: 'running', verificationStatus: 'pending_delivery',
    configSnapshot: { projectRepo: { repo: 'example/project' } }, nodes: {},
  });
  await store.createWorkOrder(sessionId, {
    workOrderId: 'wo_alt', roomId: sessionId, status: 'completed', verificationStatus: 'verified',
    configSnapshot: { projectRepo: { repo: 'example/project' } }, nodes: {},
  });

  const childRes = await sessions.handleCreateWorkOrder(makeReq({
    params: { sessionId },
    headers: { cookie: ownerCookie() },
    body: {
      targetHostId: 'worker-a',
      projectRepo: 'example/project',
      title: 'Child Task',
      prompt: 'Do child work',
      acceptanceCriteria: ['Pass tests'],
      dependsOn: ['wo_pred'],
    },
  }));
  const childId = childRes.jsonBody.workOrder.workOrderId;

  // Cycle rejection on PATCH /dependencies
  const cycleRes = await sessions.handleUpdateWorkOrderDependencies(makeReq({
    params: { sessionId, workOrderId: childId },
    headers: { cookie: ownerCookie() },
    body: { dependsOn: [childId] },
  }));
  assert.equal(cycleRes.status, 400);
  assert.equal(cycleRes.jsonBody.code, 'DEPENDENCY_CYCLE');

  // Re-point to verified wo_alt via PATCH /dependencies -> ready
  const patchRes = await sessions.handleUpdateWorkOrderDependencies(makeReq({
    params: { sessionId, workOrderId: childId },
    headers: { cookie: ownerCookie() },
    body: { dependsOn: ['wo_alt'] },
  }));
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.jsonBody.workOrder.dependencyState.status, 'ready');

  // Cancel queued_blocked cleanly
  const stopRes = await sessions.handleStopWorkOrder(makeReq({
    params: { sessionId, workOrderId: childId },
    headers: { cookie: ownerCookie() },
    body: {},
  }));
  assert.equal(stopRes.status, 200);
  const stoppedChild = await store.getWorkOrder(sessionId, childId);
  assert.ok(stoppedChild.stoppedAt);
  assert.equal(stoppedChild.verificationStatus, 'stopped');
});

test('archived Super Master queues retire without creating execution; active rooms still dequeue', async (t) => {
  const { store, smSession, sent } = await createDependencyFixture(t);
  const nowMs = Date.now();
  const archivedAt = new Date(nowMs).toISOString();
  const archivedRoom = smSession.sessionId;
  await store.updateSession(archivedRoom, { archivedAt });
  const activeRoom = 'sm_current';
  const groupRoom = 's_project';
  await store.createSession({ sessionId: activeRoom, memberId: 'owner', kind: 'single', isSuperMaster: true });
  await store.createSession({ sessionId: groupRoom, memberId: 'owner', kind: 'room', participants: ['worker-a'], archivedAt });
  const repo = 'example/project';
  const projectRepo = { repo };
  const createQueued = (roomId, workOrderId, extra = {}) => store.createWorkOrder(roomId, {
    workOrderId, status: 'queued_blocked', createdBy: { memberId: 'owner' }, configSnapshot: { projectRepo },
    targetHostIds: ['worker-a'], nodes: {},
    queuedDispatchSpec: { targetHostId: 'worker-a', projectRepo },
    ...extra,
  });
  await createQueued(archivedRoom, 'wo_stranded', { followupHook: { status: 'registered' } });
  await createQueued(archivedRoom, 'wo_closed_pr', {
    dependsOn: [{ kind: 'pr_merged', repo, prNumber: 92 }], followupHook: { status: 'disposed' },
  });
  await createQueued(archivedRoom, 'wo_stale_stopped', { verificationStatus: 'stopped', stoppedAt: archivedAt });
  await createQueued(activeRoom, 'wo_active_phase');
  await createQueued(groupRoom, 'wo_normal_group');
  const pubSub = process.env.WEB_PUBSUB_CONNECTION_STRING;
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key;Version=1.0;';
  t.after(() => {
    if (pubSub === undefined) delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    else process.env.WEB_PUBSUB_CONNECTION_STRING = pubSub;
  });
  const broadcasts = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    broadcasts.push(JSON.parse(body));
    return new Response(null, { status: 202 });
  });
  const created = t.mock.method(store, 'createSession');
  const prReader = async () => ({ state: 'closed', merged: false });
  const promote = (roomId, id) => sessions.promoteQueuedBlockedWorkOrder(store, roomId, id, { nowMs, prReader });
  for (const [id, status, dependencyStatus] of [
    ['wo_stranded', 'blocked', 'archived_phase_frozen'], ['wo_closed_pr', 'cancelled', 'superseded'],
    ['wo_stale_stopped', 'cancelled', 'superseded'],
  ]) {
    assert.deepEqual(await promote(archivedRoom, id), { changed: true, state: dependencyStatus });
    const saved = await store.getWorkOrder(archivedRoom, id);
    assert.equal(saved.status, status);
    assert.equal(saved.archivedAt, archivedAt);
    assert.equal(saved.closedAt, archivedAt);
    assert.equal(saved.dependencyState.status, dependencyStatus);
    assert.match(saved.dependencyState.reason, /archived.*active phase/);
    assert.equal(isClosedForSweep(saved), true);
    assert.equal(isActiveWorkOrderForStatus(saved), false);
    await t.test(`${id}: full and compact detail agree on the retired status`, async () => {
      for (const compact of ['0', '1']) {
        const detail = await sessions.handleGetWorkOrder({
          ...makeReq({ params: { sessionId: archivedRoom, workOrderId: id }, headers: { cookie: ownerCookie() } }),
          query: new URLSearchParams({ compact }),
        });
        assert.equal(detail.status, 200);
        assert.equal(detail.jsonBody.workOrder.status, status);
        assert.equal(detail.jsonBody.summary.status, status);
      }
    });
  }
  const stranded = await store.getWorkOrder(archivedRoom, 'wo_stranded');
  assert.equal(stranded.followupHook.status, 'cancelled');
  assert.equal(stranded.followupHook.cancelReason, 'archived_phase_frozen');
  assert.deepEqual((await store.getWorkOrder(archivedRoom, 'wo_closed_pr')).followupHook, { status: 'disposed' });
  assert.deepEqual(broadcasts.map(({ type, sessionId, payload }) =>
    [type, sessionId, payload.workOrder.workOrderId, payload.workOrder.status, payload.summary.status]), [
    ['room.work_order', archivedRoom, 'wo_stranded', 'blocked', 'blocked'],
    ['room.work_order', archivedRoom, 'wo_closed_pr', 'cancelled', 'cancelled'],
    ['room.work_order', archivedRoom, 'wo_stale_stopped', 'cancelled', 'cancelled'],
  ]);
  assert.equal(created.mock.callCount(), 0);
  assert.equal(sent.length, 0);
  assert.deepEqual(await store.listPendingTurns('worker-a'), []);
  assert.equal((await promote(activeRoom, 'wo_active_phase')).state, 'dispatched');
  assert.equal((await promote(groupRoom, 'wo_normal_group')).state, 'dispatched');
  assert.equal((await store.listPendingTurns('worker-a')).length, 2);
});

test('dequeue retires the order if its Super Master phase is archived while preparing execution', async (t) => {
  const { store, smSession } = await createDependencyFixture(t);
  const roomId = smSession.sessionId;
  const nowMs = Date.now();
  await store.createWorkOrder(roomId, {
    workOrderId: 'wo_archive_race', status: 'queued_blocked', createdBy: { memberId: 'owner' },
    queuedDispatchSpec: { targetHostId: 'worker-a', projectRepo: { repo: 'example/project' } },
  });
  const createSession = store.createSession.bind(store);
  let preparedSession;
  t.mock.method(store, 'createSession', async (input) => {
    preparedSession = await createSession(input);
    await store.updateSession(roomId, { archivedAt: new Date(nowMs).toISOString() });
    return preparedSession;
  });
  const promoted = await sessions.promoteQueuedBlockedWorkOrder(store, roomId, 'wo_archive_race', { nowMs });
  assert.deepEqual(promoted, { changed: true, state: 'archived_phase_frozen' });
  assert.equal((await store.getWorkOrder(roomId, 'wo_archive_race')).dequeueLease, null);
  assert.equal(await store.getSession(preparedSession.sessionId), null);
  assert.deepEqual(await store.listPendingTurns('worker-a'), []);
});

test('concurrent dequeue sweeps prevent double-dispatch via atomic CAS lease', async (t) => {
  const { store, smSession, sent } = await createDependencyFixture(t);
  const sessionId = smSession.sessionId;
  await store.createWorkOrder(sessionId, {
    workOrderId: 'wo_done', roomId: sessionId, status: 'running', verificationStatus: 'pending_delivery',
    configSnapshot: { projectRepo: { repo: 'example/project' } }, nodes: {},
  });
  const childRes = await sessions.handleCreateWorkOrder(makeReq({
    params: { sessionId },
    headers: { cookie: ownerCookie() },
    body: {
      targetHostId: 'worker-a',
      projectRepo: 'example/project',
      title: 'Concurrent Guard',
      prompt: 'Must dispatch only once',
      acceptanceCriteria: ['Verify single dispatch'],
      dependsOn: ['wo_done'],
    },
  }));
  const childId = childRes.jsonBody.workOrder.workOrderId;

  await store.mutateWorkOrder(sessionId, 'wo_done', () => ({
    patch: { status: 'completed', verificationStatus: 'verified' },
  }));

  const [r1, r2] = await Promise.all([
    sessions.promoteQueuedBlockedWorkOrder(store, sessionId, childId, { nowMs: Date.now() }),
    sessions.promoteQueuedBlockedWorkOrder(store, sessionId, childId, { nowMs: Date.now() }),
  ]);
  const dispatched = [r1, r2].filter((r) => r.state === 'dispatched');
  assert.equal(dispatched.length, 1, 'exactly one concurrent sweeper may dispatch');
  assert.equal((await store.listPendingTurns('worker-a')).length, 1);
});

test('dequeue does not dispatch from a PR result after the dependency was edited', async (t) => {
  const { store, smSession, sent } = await createDependencyFixture(t);
  const roomId = smSession.sessionId;
  const projectRepo = { repo: 'example/project' };
  const createdBy = { memberId: 'owner' };
  const root = { kind: 'verified', workOrderId: 'wo_old' };
  const newDependency = { kind: 'verified', workOrderId: 'wo_new' };
  await store.createWorkOrder(roomId, { ...root, roomId, projectRepo, createdBy, status: 'superseded', prNumber: 29 });
  await store.createWorkOrder(roomId, { ...newDependency, roomId, projectRepo, createdBy, status: 'running' });
  await store.createWorkOrder(roomId, {
    workOrderId: 'wo_queue', roomId, projectRepo, createdBy, status: 'queued_blocked',
    targetHostIds: ['worker-a'], dependsOn: [root],
  });
  const result = await sessions.promoteQueuedBlockedWorkOrder(store, roomId, 'wo_queue', {
    prReader: async (repo, prNumber) => {
      assert.equal(repo, projectRepo.repo);
      assert.equal(prNumber, 29);
      await store.mutateWorkOrder(roomId, 'wo_queue', () => ({ patch: { dependsOn: [newDependency] } }));
      return { state: 'closed', merged: true };
    },
  });
  assert.equal(result.changed, false);
  assert.equal((await store.getWorkOrder(roomId, 'wo_queue')).status, 'queued_blocked');
  assert.equal(sent.length, 0);
});

test('dequeue rechecks an upstream append started during a PR read or routing readiness lookup', async (t) => {
  const { store, smSession, sent } = await createDependencyFixture(t);
  const roomId = smSession.sessionId;
  const projectRepo = { repo: 'example/project' };
  const createdBy = { memberId: 'owner' };
  for (const phase of ['pr_read', 'binding_read']) {
    const prerequisiteId = `wo_base_${phase}`;
    const workOrderId = `wo_wait_${phase}`;
    const prNumber = phase === 'pr_read' ? 37 : 38;
    await store.createWorkOrder(roomId, {
      workOrderId: prerequisiteId, roomId, projectRepo, createdBy, status: 'completed', verificationStatus: 'pending_delivery',
      prNumber,
    });
    await store.createWorkOrder(roomId, {
      workOrderId, roomId, projectRepo, createdBy, status: 'queued_blocked', targetHostIds: ['worker-a'],
      configSnapshot: { projectRepo }, dependsOn: [{ kind: 'verified', workOrderId: prerequisiteId }],
    });
    const reopen = async () => {
      await store.mutateWorkOrder(roomId, prerequisiteId, () => ({ patch: {
        mergeState: { status: 'merged', prNumber }, status: 'running', appends: [{ appendId: 'new', status: 'running' }],
      } }));
    };
    const getConfig = phase === 'binding_read' ? t.mock.method(store, 'getGithubConfig', reopen) : null;
    const result = await sessions.promoteQueuedBlockedWorkOrder(store, roomId, workOrderId, {
      prReader: async () => {
        if (phase === 'pr_read') await reopen();
        return { state: 'closed', merged: true };
      },
    });
    getConfig?.mock.restore();
    assert.equal(result.state, 'dependency_changed', phase);
    const saved = await store.getWorkOrder(roomId, workOrderId);
    assert.equal(saved.status, 'queued_blocked');
    assert.equal(saved.dequeueLease, null);
  }
  assert.equal(sent.length, 0);
});

test('conflictScope and conflictPaths hold overlapping orders until active order completes', async () => {
  const active = {
    workOrderId: 'wo_1', status: 'running', conflictScope: 'deploy-swa', conflictPaths: ['web/app.js'],
    configSnapshot: { projectRepo: { repo: 'example/project' } },
  };
  const waitingScope = {
    workOrderId: 'wo_2', status: 'queued_blocked', conflictScope: 'deploy-swa',
    configSnapshot: { projectRepo: { repo: 'example/project' } },
  };
  const waitingPath = {
    workOrderId: 'wo_3', status: 'queued_blocked', conflictPaths: ['web/app.js'],
    configSnapshot: { projectRepo: { repo: 'example/project' } },
  };
  assert.equal((await evaluateWorkOrderDependencies(waitingScope, { roomOrders: [active, waitingScope] })).state, 'waiting');
  assert.equal((await evaluateWorkOrderDependencies(waitingPath, { roomOrders: [active, waitingPath] })).state, 'waiting');

  const done = { ...active, status: 'completed' };
  assert.equal((await evaluateWorkOrderDependencies(waitingScope, { roomOrders: [done, waitingScope] })).state, 'ready');
  assert.equal((await evaluateWorkOrderDependencies(waitingPath, { roomOrders: [done, waitingPath] })).state, 'ready');
});

const lineageDate = Date.parse('2026-12-16T00:00:00Z');
const lineageRef = (workOrderId, kind = 'verified') => ({ kind, workOrderId, roomId: 'room', repo: 'example/project' });
const lineageOrder = (workOrderId, patch = {}) => ({
  workOrderId, roomId: 'room', createdBy: { memberId: 'owner' }, projectRepo: { repo: 'example/project' },
  status: 'completed', ...patch,
});

test('explicit PR stalls require authoritative PR state and no live recovery in the latest tracked lineage', async () => {
  const repo = 'example/project';
  const pr = { kind: 'pr_merged', repo, prNumber: 27 };
  const early = lineageOrder('early', { status: 'running', prNumber: 27, createdAt: '2026-12-15T00:00:00Z' });
  const latest = lineageOrder('latest', { status: 'blocked', prNumber: 27, createdAt: '2026-12-16T00:00:00Z' });
  const successor = lineageOrder('recovery', { status: 'running', continuationOf: lineageRef('latest') });
  const queue = lineageOrder('queue', { status: 'queued_blocked', dependsOn: [pr] });
  const evaluate = (state, orders = [early, latest], dependsOn = [pr]) => evaluateWorkOrderDependencies(
    { ...queue, dependsOn }, { roomOrders: orders, prReader: async () => state, monitor: true },
  );
  const open = { state: 'open', merged: false };
  assert.equal((await evaluate(open)).stallReason, `pr:${repo}#27:blocked`);
  assert.equal((await evaluate(open, [early, latest, successor])).stallReason, undefined);
  assert.equal((await evaluate(open, [early, { ...latest, continuationOf: lineageRef('early') }])).stallReason, undefined);
  assert.equal((await evaluate({ state: 'closed', merged: false })).stallReason, `pr:${repo}#27:closed_unmerged`);
  assert.equal((await evaluate({ unavailable: true })).stallReason, undefined);
  assert.equal((await evaluate({ state: 'closed', merged: true })).state, 'ready');
  const failed = { ...latest, status: 'failed', prNumber: undefined };
  assert.equal((await evaluate(null, [failed], [lineageRef('latest')])).stallReason, 'work_order:latest:failed');
  assert.equal((await evaluate(null, [failed, successor], [lineageRef('latest')])).stallReason, undefined);
});

test('young PR-bound work-order dependencies surface a failed continuation without waiting for the quiet-window scan', async () => {
  const nowMs = Date.parse('2026-12-17T08:00:00Z');
  const createdAt = new Date(nowMs - 1000).toISOString();
  const root = lineageOrder('root', { status: 'timed_out', createdAt, prNumber: 27 });
  const child = lineageOrder('child', { status: 'failed', createdAt, prNumber: 27, continuationOf: lineageRef('root') });
  const queue = lineageOrder('queue', { status: 'queued_blocked', createdAt, dependsOn: [lineageRef('root')] });
  const assess = (replacement, pr) => evaluateWorkOrderDependencies(queue, {
    roomOrders: [root, replacement, queue], nowMs, monitor: true, prReader: async () => pr,
  });
  assert.equal((await assess(child, { state: 'open', merged: false })).stallReason, 'work_order:child:failed');
  assert.equal((await assess({ ...child, status: 'running' }, { state: 'open' })).stallReason, undefined);
  assert.equal((await assess(child, { state: 'closed', merged: true })).state, 'ready');
});

test('a failed old continuation cannot mask active recovery on the dependency root', async () => {
  const nowMs = Date.parse('2026-12-17T08:00:00Z');
  const child = lineageOrder('child', { status: 'failed', prNumber: 27, continuationOf: lineageRef('root') });
  const queue = lineageOrder('queue', { status: 'queued_blocked', dependsOn: [lineageRef('root')] });
  let reads = 0;
  for (const phase of [
    { status: 'running' },
    { status: 'completed', verificationStatus: 'verifying' },
    { status: 'failed', verificationReworkPending: true },
    { status: 'failed', verificationStatus: 'lead_triage_incomplete', triageAttempts: 1, maxTriageAttempts: 2 },
    { status: 'failed', verificationStatus: 'needs_lead_triage' },
  ]) {
    const root = lineageOrder('root', { prNumber: 27, createdAt: new Date(nowMs - 60 * 60_000).toISOString(), ...phase });
    const result = await evaluateWorkOrderDependencies(queue, {
      roomOrders: [root, child, queue], nowMs, monitor: true, prReader: async () => { reads++; return { state: 'open' }; },
    });
    assert.equal(result.stallReason, undefined, JSON.stringify(phase));
    assert.equal(reads, 0, 'active recovery must retain the PR quiet window');
  }
});

test('dependencies follow explicit, reverse, pivot and bound PR lineage to the actual live successor', async () => {
  const root = lineageOrder('root', { status: 'superseded', supersededBy: lineageRef('pivot'), pivotRoot: lineageRef('root') });
  const pivot = lineageOrder('pivot', { status: 'failed' });
  const continuation = lineageOrder('continuation', { status: 'superseded', continuationOf: lineageRef('pivot') });
  const sibling = lineageOrder('sibling', {
    status: 'superseded', pivotRoot: lineageRef('root'), mergeState: { prNumber: 23, status: 'failed' },
  });
  const successor = lineageOrder('successor', { status: 'running', deliveryEvidence: { repo: 'example/project', prNumber: 23 } });
  const queue = lineageOrder('queue', { status: 'queued_blocked', dependsOn: [lineageRef('root')] });
  const roomOrders = [queue, continuation, root, successor, sibling, pivot];
  const result = await evaluateWorkOrderDependencies(queue, { roomOrders });
  assert.equal(result.state, 'waiting');
  assert.deepEqual(result.blockers.map((b) => b.workOrderId), ['successor']);
  successor.mergeState = { status: 'merged', repo: 'example/project', prNumber: 23 };
  assert.equal((await evaluateWorkOrderDependencies(queue, { roomOrders })).state, 'ready');
  successor.mergeState = null;
  successor.verificationStatus = 'verified';
  queue.dependsOn = [lineageRef('root', 'terminal')];
  assert.equal((await evaluateWorkOrderDependencies(queue, { roomOrders: [...roomOrders].reverse() })).state, 'ready');
});

test('external merge evidence cannot satisfy a verified dependency through a same-PR alias', async () => {
  const prNumber = 54;
  const external = lineageOrder('external', {
    verificationStatus: 'merged_externally', mergeState: { status: 'merged', prNumber },
  });
  const alias = lineageOrder('alias', { status: 'failed', prNumber });
  const queue = lineageOrder('queue', { status: 'queued_blocked', dependsOn: [lineageRef('external')] });
  let prReads = 0;
  const evaluate = () => evaluateWorkOrderDependencies(queue, {
    roomOrders: [external, alias],
    prReader: () => { prReads++; return { state: 'closed', merged: true }; },
  });

  assert.equal((await evaluate()).state, 'permanently_blocked');
  assert.equal(prReads, 0);
  queue.dependsOn = [lineageRef('external', 'terminal')];
  assert.equal((await evaluate()).state, 'ready');
  queue.dependsOn = [lineageRef('external')];
  alias.status = 'completed';
  alias.verificationStatus = 'verified';
  assert.equal((await evaluate()).state, 'ready');
});

test('pivot and PR sibling discovery do not fall back to a rejected ancestor', async () => {
  for (const by of ['pivot', 'same PR', 'non-triage supersession']) {
    const rejected = lineageOrder('rejected', {
      verificationStatus: 'rejected',
      ...(by === 'pivot' ? { pivotRoot: lineageRef('rejected') } : { prNumber: 23 }),
      ...(by === 'non-triage supersession' ? { supersededBy: lineageRef('attempt'), triageState: '' } : {}),
    });
    const attempt = lineageOrder('attempt', {
      status: 'running',
      ...(by === 'pivot' ? { pivotRoot: lineageRef('rejected') } : { prNumber: 23 }),
    });
    const queue = lineageOrder('queue', { status: 'queued_blocked', dependsOn: [lineageRef('attempt', 'terminal')] });
    let remoteReads = 0;
    const evaluate = () => evaluateWorkOrderDependencies(queue, {
      roomOrders: [rejected, queue, attempt],
      prReader: (_repo, number) => {
        remoteReads++;
        return { state: 'closed', merged: number !== 23 };
      },
    });
    const running = await evaluate();
    assert.equal(running.state, 'waiting', by);
    assert.deepEqual(running.blockers.map((item) => item.workOrderId), ['attempt'], by);
    queue.dependsOn = [lineageRef('attempt')];
    for (const status of ['stopped', 'failed']) {
      attempt.status = status;
      const failed = await evaluate();
      assert.equal(failed.state, 'permanently_blocked', `${by}: ${status}`);
      assert.deepEqual(failed.blockers.map((item) => item.workOrderId), ['attempt']);
    }
    assert.equal(remoteReads, by === 'pivot' ? 0 : 2);
    attempt.status = 'completed';
    attempt.verificationStatus = 'verified';
    queue.dependsOn = [lineageRef('rejected')];
    assert.equal((await evaluate()).state, 'ready', `forward ${by}`);
  }
});

test('an inferred same-PR edge does not move backwards, even through a newer continuation', async () => {
  const original = lineageOrder('original', { prNumber: 23, verificationStatus: 'verified', createdAt: '2026-12-15T20:00:00Z' });
  const attempt = lineageOrder('attempt', { status: 'failed', prNumber: 23, createdAt: '2026-12-15T21:00:00Z' });
  const next = lineageOrder('next', {
    status: 'failed', prNumber: 23, continuationOf: lineageRef('attempt'), createdAt: '2026-12-15T22:00:00Z',
  });
  const queue = lineageOrder('queue', { status: 'queued_blocked', dependsOn: [lineageRef('attempt')] });
  assert.equal((await evaluateWorkOrderDependencies(queue, { roomOrders: [next, original, attempt] })).state, 'permanently_blocked');
  next.verificationStatus = 'verified';
  assert.equal((await evaluateWorkOrderDependencies(queue, { roomOrders: [next, original, attempt] })).state, 'ready');
});

test('cyclic lineage and same PR evidence cannot escape room, repo, owner, or self-dependency boundaries', async () => {
  const root = lineageOrder('root', {
    status: 'superseded', supersededBy: lineageRef('cycle'), deliveryEvidence: { prNumber: 27 },
  });
  const cycle = lineageOrder('cycle', { status: 'superseded', supersededBy: lineageRef('root') });
  const forbidden = [
    lineageOrder('repo', { projectRepo: { repo: 'other/project' } }),
    lineageOrder('owner', { createdBy: { memberId: 'other' } }),
    lineageOrder('room', { roomId: 'other' }),
  ].map((order) => ({
    ...order, verificationStatus: 'verified', continuationOf: lineageRef('root'), mergeState: { status: 'merged', prNumber: 27 },
  }));
  const queue = lineageOrder('queue', {
    status: 'queued_blocked', dependsOn: [lineageRef('root')], deliveryEvidence: { prNumber: 27 },
  });
  const aliases = lineageOrder('alias', {
    status: 'queued_blocked', dependsOn: [lineageRef('root')], continuationOf: lineageRef('root'),
  });
  const roomOrders = [queue, cycle, ...forbidden, aliases, root];
  assert.equal((await evaluateWorkOrderDependencies(queue, { roomOrders })).state, 'permanently_blocked');
  const tooWide = Array.from({ length: 70 }, (_, index) =>
    lineageOrder(`dead-${index}`, { status: 'superseded', continuationOf: lineageRef('root') }));
  assert.equal((await evaluateWorkOrderDependencies(queue, { roomOrders: [...roomOrders, ...tooWide] })).state, 'waiting');
});

test('unreachable triage or closed human decisions cascade across a cold dependency graph in one evaluation', async () => {
  const root = lineageOrder('root', { verificationStatus: 'lead_triage_incomplete' });
  const parent = lineageOrder('parent', { status: 'queued_blocked', dependsOn: [lineageRef('root', 'terminal')] });
  const left = lineageOrder('left', { status: 'queued_blocked', dependsOn: [lineageRef('parent')] });
  const right = lineageOrder('right', { status: 'queued_blocked', dependsOn: [lineageRef('parent')] });
  const leaf = lineageOrder('leaf', { status: 'queued_blocked', dependsOn: [lineageRef('left'), lineageRef('right')] });
  const roomOrders = [leaf, right, parent, root, left];
  const evaluate = (order) => evaluateWorkOrderDependencies(order, { roomOrders, nowMs: lineageDate });
  assert.deepEqual((await evaluate(leaf)).blockers.map((b) => b.workOrderId), ['left', 'right']);
  assert.equal((await evaluate(leaf)).state, 'permanently_blocked');
  root.triageParentHandbackLeaseUntil = lineageDate + 1;
  assert.equal((await evaluate(leaf)).state, 'waiting');
  root.triageParentHandbackLeaseUntil = lineageDate;
  for (const verificationStatus of ['needs_human_decision', 'escalated']) {
    root.verificationStatus = verificationStatus;
    assert.equal((await evaluate(leaf)).state, 'waiting');
    root.archivedAt = new Date(lineageDate).toISOString();
    assert.equal((await evaluate(leaf)).state, 'permanently_blocked');
    delete root.archivedAt;
  }
});

test('a merged PR releases both conflict locks while the former writer is still running', async () => {
  const writer = lineageOrder('writer', { status: 'running', conflictPaths: ['api'], conflictScope: 'rollout' });
  const byPath = lineageOrder('path', { conflictPaths: ['api/src'] });
  const byScope = lineageOrder('scope', { conflictScope: 'rollout' });
  for (const candidate of [byPath, byScope]) {
    assert.equal((await evaluateWorkOrderDependencies(candidate, { roomOrders: [writer] })).state, 'waiting');
  }
  writer.mergeState = { status: 'merged' };
  for (const candidate of [byPath, byScope]) {
    assert.equal((await evaluateWorkOrderDependencies(candidate, { roomOrders: [writer] })).state, 'ready');
  }
});

test('incomplete lead triage does not retain either lock without an active delivery append', () => {
  const writer = lineageOrder('writer', {
    status: 'running', verificationStatus: 'lead_triage_incomplete', conflictPaths: ['api'], conflictScope: 'rollout',
  });
  const byPath = lineageOrder('path', { conflictPaths: ['api/src'] });
  const byScope = lineageOrder('scope', { conflictScope: 'rollout' });
  assert.deepEqual(findActiveConflicts(byPath, [writer]), []);
  assert.deepEqual(findActiveConflicts(byScope, [writer]), []);
  writer.appends = [{ appendId: 'resume', status: 'queued' }];
  assert.equal(findActiveConflicts(byPath, [writer])[0].kind, 'conflict_paths');
  assert.equal(findActiveConflicts(byScope, [writer])[0].kind, 'conflict_scope');
});

test('a post-merge append holds both locks and invalidates local, cached, remote and same-PR lineage satisfaction', async () => {
  const prNumber = 53;
  const writer = lineageOrder('writer', {
    status: 'running', verificationStatus: 'pending_delivery', mergeState: { status: 'merged', prNumber },
    acceptedDelivery: { deliveryKey: '1:0' }, conflictPaths: ['api'], conflictScope: 'rollout',
    createdAt: '2026-12-15T20:00:00Z', appends: [{ appendId: 'next', status: 'running' }],
  });
  const oldOrder = lineageOrder('old', { status: 'superseded', supersededBy: lineageRef('writer'), prNumber });
  const sibling = lineageOrder('alias', {
    verificationStatus: 'verified', mergeState: { status: 'merged', prNumber }, createdAt: '2026-12-15T21:00:00Z',
  });
  const byScope = lineageOrder('scope', { conflictScope: 'rollout' });
  const byPath = lineageOrder('path', { conflictPaths: ['api/src'] });
  const waiter = lineageOrder('waiter', {
    dependsOn: [lineageRef('old')], dependencyRecovery: { resolutions: [
      { outcome: 'pr_merged', workOrderId: 'old', replacementWorkOrderId: 'writer', repo: 'example/project', prNumber },
    ] },
  });
  const roomOrders = [writer, oldOrder, sibling];
  let prReads = 0;
  for (const appendStatus of ['queued', 'running']) {
    writer.appends[0].status = appendStatus;
    for (const locked of [byPath, byScope]) {
      assert.equal((await evaluateWorkOrderDependencies(locked, { roomOrders })).state, 'waiting');
    }
    for (const kind of ['verified', 'terminal']) {
      for (const id of ['old', 'writer', 'alias']) {
        waiter.dependsOn = [lineageRef(id, kind)];
        const result = await evaluateWorkOrderDependencies(waiter, {
          roomOrders, prReader: () => { prReads++; return { state: 'closed', merged: true }; },
        });
        assert.deepEqual(result.blockers.map((blocker) => blocker.workOrderId), ['writer']);
        assert.equal(result.state, 'waiting');
      }
      assert.equal(prReads, 0, 'must not read the previous PR while its new delivery is active');
    }
  }
  const explicitPr = { ...waiter, dependsOn: [{ kind: 'pr_merged', repo: 'example/project', prNumber }] };
  assert.equal((await evaluateWorkOrderDependencies(explicitPr, { roomOrders })).state, 'ready');
  writer.appends.unshift({ appendId: 'prior', status: 'completed' });
  assert.equal((await evaluateWorkOrderDependencies(waiter, { roomOrders })).blockers[0].workOrderId, 'writer');
  writer.appends.shift();
  writer.appends[0].status = 'completed';
  writer.status = 'completed';
  writer.verificationStatus = 'verified';
  waiter.dependsOn = [lineageRef('writer')];
  assert.equal((await evaluateWorkOrderDependencies(waiter, { roomOrders })).state, 'ready');
});

test('only merge evidence for the current delivery head can settle a completed append', async () => {
  const before = 'a'.repeat(40);
  const after = 'b'.repeat(40);
  const prNumber = 55;
  const writer = lineageOrder('writer', {
    verificationStatus: 'pending_delivery', mergeState: { status: 'merged', prNumber, headSha: before },
    appends: [{ appendId: 'current', status: 'completed', deliveryEvidence: { prNumber, headSha: after } }],
  });
  const waiter = lineageOrder('waiter', {
    dependsOn: [lineageRef('writer')], dependencyRecovery: { resolutions: [
      { outcome: 'pr_merged', workOrderId: 'writer', replacementWorkOrderId: 'writer', repo: 'example/project', prNumber, headSha: before },
    ] },
  });
  const evaluate = (headSha) => evaluateWorkOrderDependencies(waiter, {
    roomOrders: [writer], prReader: () => ({ state: 'closed', merged: true, headSha }),
  });
  assert.equal((await evaluate(before)).state, 'waiting');
  assert.equal((await evaluate(after)).state, 'ready');
});

test('dequeue skips pushHealth=blocked preferred host and falls back via compareHostCapacity', async (t) => {
  const { store, smSession } = await createDependencyFixture(t);
  const sessionId = smSession.sessionId;
  const nowIso = new Date().toISOString();

  await store.createWorkOrder(sessionId, {
    workOrderId: 'wo_pre', roomId: sessionId, status: 'running', verificationStatus: 'pending_delivery',
    configSnapshot: { projectRepo: { repo: 'example/project' } }, nodes: {},
  });
  const queued = await sessions.handleCreateWorkOrder(makeReq({
    params: { sessionId },
    headers: { cookie: ownerCookie() },
    body: {
      targetHostId: 'worker-a',
      projectRepo: 'example/project',
      title: 'Fallback Host Test',
      prompt: 'Must route to healthy fallback host',
      acceptanceCriteria: ['Route cleanly'],
      dependsOn: ['wo_pre'],
    },
  }));
  const queuedId = queued.jsonBody.workOrder.workOrderId;

  // Mark worker-a pushHealth=blocked and register two healthy fallback hosts (worker-b busy, worker-c idle)
  await store.upsertHost({
    hostId: 'worker-a', displayName: 'Worker A', adapterType: 'copilot-cli', lastSeenAt: nowIso, online: true,
    workspaceTree: [{ workspaceId: 'ws_repo', title: 'web-agent-hub', path: '/workspace/a', git: { repo: 'example/project', pushHealth: 'blocked' } }],
  });
  for (const [hid, activeTurnsCount] of [['worker-b', 6], ['worker-c', 0]]) {
    await store.saveAgentNode({ agentId: hid, displayName: hid, adapterType: 'copilot-cli', allowedMembers: ['owner'] });
    await store.upsertHost({
      hostId: hid, displayName: hid, adapterType: 'copilot-cli', lastSeenAt: nowIso, online: true,
      activeTurnsCount, queuedTurnsCount: 0,
      workspaceTree: [{ workspaceId: `ws_${hid}`, title: 'web-agent-hub', path: `/workspace/${hid}`, git: { repo: 'example/project', pushHealth: 'ready', canCreatePr: true } }],
    });
  }

  await store.mutateWorkOrder(sessionId, 'wo_pre', () => ({
    patch: { status: 'completed', verificationStatus: 'verified' },
  }));
  const promoted = await sessions.promoteQueuedBlockedWorkOrder(store, sessionId, queuedId, { nowMs: Date.now() });
  assert.equal(promoted.state, 'dispatched');
  assert.equal(promoted.hostId, 'worker-c');
  assert.equal((await store.listPendingTurns('worker-c')).length, 1);
  assert.equal((await store.listPendingTurns('worker-a')).length, 0);
});

test('dequeue reroutes GitHub-auth warnings to a capable workspace without carrying an adapter-specific model', async (t) => {
  const { store, smSession } = await createDependencyFixture(t);
  const roomId = smSession.sessionId;
  const projectRepo = { repo: 'example/project' };
  await store.createWorkOrder(roomId, {
    workOrderId: 'wo_reroute', status: 'queued_blocked', createdBy: { memberId: 'owner' },
    queuedDispatchSpec: {
      targetHostId: 'worker-a', projectRepo, workspaceId: 'ws_repo', modelOverride: 'model-a',
    },
    configSnapshot: { projectRepo },
  });
  const workspace = (workspaceId, git = {}) => ({
    workspaceId, path: `/workspace/${workspaceId}`,
    git: { repo: projectRepo.repo, ...git },
  });
  const readyGit = { remoteHost: 'github.com', pushHealth: 'ok', canGitPush: true, canCreatePr: true };
  await store.upsertHost({
    hostId: 'worker-a',
    workspaceTree: [workspace('ws_repo', {
      pushHealth: 'warning', pushHealthReason: 'github_auth_required', canCreatePr: false,
    })],
  });
  await store.upsertHost({
    hostId: 'worker-legacy', adapterType: 'copilot-cli',
    workspaceTree: [workspace('legacy')],
  });
  await store.upsertHost({
    hostId: 'worker-b', adapterType: 'dsh', models: ['model-a'], activeTurnsCount: 2,
    controlPlane: { canCreatePr: true, ghPrOwners: ['example'] },
    workspaceTree: [
      workspace('ws_repo'),
      workspace('plain', readyGit),
      workspace('managed:example/project', readyGit),
    ],
  });

  const nowMs = Date.now();
  const promoted = await sessions.promoteQueuedBlockedWorkOrder(store, roomId, 'wo_reroute', { nowMs });
  assert.equal(promoted.state, 'dispatched');
  assert.equal(promoted.hostId, 'worker-b');
  const order = await store.getWorkOrder(roomId, 'wo_reroute');
  assert.deepEqual(order.configSnapshot.dequeueRouting, {
    preferredHostId: 'worker-a', chosenHostId: 'worker-b', rerouted: true,
    reason: 'push_health_warning:github_auth_required', chosenWorkspaceId: 'managed:example/project',
    evaluatedAt: new Date(nowMs).toISOString(),
  });
  assert.equal(order.configSnapshot.nodes['worker-b'].model, '');
  const [pending] = await store.listPendingTurns('worker-b');
  assert.equal(pending.envelope.payload.model, undefined);
  assert.equal(pending.envelope.payload.workspacePath, '/workspace/managed:example/project');
  assert.equal(pending.envelope.payload.requireWorkspacePath, true);
  assert.equal((await store.listPendingTurns('worker-a')).length, 0);
  assert.equal((await store.listPendingTurns('worker-legacy')).length, 0);
});

test('owner dequeue uses the authenticated cloud binding instead of stale default GitHub readiness', async (t) => {
  const { store, smSession } = await createDependencyFixture(t);
  const roomId = smSession.sessionId;
  const projectRepo = { repo: 'example/project' };
  await store.saveGithubConfig('owner', { bindings: { 'example/project': { profileId: 'bound' } } });
  const getConfig = t.mock.method(store, 'getGithubConfig');
  const createSession = store.createSession.bind(store);
  t.mock.method(store, 'createSession', async (session) => {
    assert.deepEqual(getConfig.mock.calls.map((call) => call.arguments), [['owner']]);
    return createSession(session);
  });
  await store.upsertHost({
    hostId: 'worker-a',
    githubAuth: { cliAvailable: true, profiles: [{ profileId: 'bound', status: 'authenticated', login: 'example', host: 'github.com' }] },
    controlPlane: { ghPrOwners: ['example'], canCreatePr: true, toolchains: { gh: 'unauth' }, probes: {
      githubApi: { ok: true, profiles: { default: { ok: false, reason: 'github_auth_required' }, bound: { ok: true } } },
    } },
    workspaceTree: [{ workspaceId: 'ws_repo', path: '/workspace/bound', git: {
      repo: projectRepo.repo, remoteHost: 'github.com', pushTransport: 'https', pushHealth: 'warning',
      pushHealthReason: 'gh 未安装或未登录 github.com，HTTPS 推送与 PR 操作可能受阻',
      canGitPush: false, canCreatePr: false, githubProfileReady: false,
    } }],
  });
  await store.createWorkOrder(roomId, {
    workOrderId: 'wo_bound_profile', status: 'queued_blocked', createdBy: { memberId: 'owner' },
    queuedDispatchSpec: { targetHostId: 'worker-a', projectRepo },
  });
  const promoted = await sessions.promoteQueuedBlockedWorkOrder(store, roomId, 'wo_bound_profile');
  assert.equal(promoted.state, 'dispatched');
  assert.equal(promoted.hostId, 'worker-a');
  const { matchedGit } = promoted.workOrder.configSnapshot.nodes['worker-a'];
  assert.deepEqual([matchedGit.pushHealth, matchedGit.canGitPush, matchedGit.canCreatePr], ['ok', true, true]);
  assert.equal(matchedGit.githubProfileId, undefined);
  const pending = await store.listPendingTurns('worker-a');
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0].envelope.payload.githubContext, { repo: projectRepo.repo, profileId: 'bound' });
});

test('dependency edits during asynchronous dequeue invalidate both pre-lease and leased routing decisions', { timeout: 5000 }, async (t) => {
  const { store, smSession } = await createDependencyFixture(t);
  const roomId = smSession.sessionId;
  const projectRepo = { repo: 'example/project' };
  const runningId = 'wo_still_running';
  await store.createWorkOrder(roomId, {
    workOrderId: runningId, status: 'running', configSnapshot: { projectRepo }, nodes: {},
  });
  const listWorkOrders = store.listWorkOrders.bind(store);
  for (const phase of ['pr_read', 'binding_read', 'lease_recheck', 'no_healthy_host']) {
    const workOrderId = `wo_race_${phase}`;
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const read = async () => { entered.resolve(); await resume.promise; };
    const getConfig = phase === 'binding_read' || phase === 'no_healthy_host'
      ? t.mock.method(store, 'getGithubConfig', read) : null;
    let orderReads = 0;
    const recheck = phase === 'lease_recheck' ? t.mock.method(store, 'listWorkOrders', async (...args) => {
      if (++orderReads === 2) await read();
      return listWorkOrders(...args);
    }) : null;
    if (phase === 'no_healthy_host') await store.upsertHost({ hostId: 'worker-a', draining: true });
    await store.createWorkOrder(roomId, {
      workOrderId, status: 'queued_blocked', createdBy: { memberId: 'owner' },
      queuedDispatchSpec: { targetHostId: 'worker-a', projectRepo },
      configSnapshot: { projectRepo },
      targetHostIds: ['worker-a'],
      dependsOn: phase === 'pr_read' ? [{ kind: 'pr_merged', repo: projectRepo.repo, prNumber: 1 }] : [],
    });
    const promotion = sessions.promoteQueuedBlockedWorkOrder(store, roomId, workOrderId, {
      prReader: async () => { await read(); return { merged: true }; },
    });
    try {
      const phaseReached = await Promise.race([entered.promise.then(() => true), promotion.then(() => false)]);
      assert.equal(phaseReached, true, `${phase} must be part of the dequeue attempt`);
      assert.equal(Boolean((await store.getWorkOrder(roomId, workOrderId)).dequeueLease), phase === 'lease_recheck');
      const edit = await sessions.handleUpdateWorkOrderDependencies(makeReq({
        params: { sessionId: roomId, workOrderId },
        headers: { cookie: ownerCookie() },
        body: { dependsOn: [runningId] },
      }));
      assert.equal(edit.status, 200);
    } finally {
      resume.resolve();
      getConfig?.mock.restore();
      recheck?.mock.restore();
    }
    const result = await promotion;
    assert.equal(result.changed, false, phase);
    const stored = await store.getWorkOrder(roomId, workOrderId);
    assert.equal(stored.status, 'queued_blocked');
    assert.ok(!stored.dequeueLease);
    assert.equal(stored.configSnapshot.dequeueRouting, undefined);
    assert.match(stored.dependencyState.reason, new RegExp(runningId));
    assert.equal((await store.listPendingTurns('worker-a')).length, 0);
  }
});

test('all-drift dequeue stays queued without a lease, retry, circuit break, or pending turn', async (t) => {
  const { store, smSession } = await createDependencyFixture(t);
  const roomId = smSession.sessionId;
  const workOrderId = 'wo_drift';
  const projectRepo = { repo: 'example/project' };
  const writeHost = (behindBase) => store.upsertHost({ hostId: 'worker-a',
    workspaceTree: [{ workspaceId: 'repo', path: '/workspace/project', git: { ...projectRepo, behindBase } }],
  });
  await writeHost(12);
  await store.createWorkOrder(roomId, {
    workOrderId, status: 'queued_blocked', createdBy: { memberId: 'owner' }, batchAttempt: 1, summaryAttempt: 0,
    configSnapshot: { maxBaseDriftCommits: 10 },
    queuedDispatchSpec: { targetHostId: 'worker-a', projectRepo },
  });
  const promote = () => sessions.promoteQueuedBlockedWorkOrder(store, roomId, workOrderId);
  for (let i = 0; i < 2; i++) {
    const wait = await promote();
    assert.equal(wait.state, 'workspace_base_drift_exceeded');
    assert.equal(wait.metadata.consumeRetryBudget, false);
    assert.equal(wait.metadata.tripCircuitBreaker, false);
    const held = await store.getWorkOrder(roomId, workOrderId);
    assert.equal(held.status, 'queued_blocked');
    assert.equal(held.batchAttempt, 1);
    assert.equal(held.summaryAttempt, 0);
    assert.ok(!held.dequeueLease);
    assert.equal((await store.listPendingTurns('worker-a')).length, 0);
  }
  await writeHost(10);
  assert.equal((await promote()).hostId, 'worker-a');
  assert.equal((await store.listPendingTurns('worker-a')).length, 1);
});

test('Group dequeue waits rather than using a hidden, forbidden, or out-of-room route and retries on recovery', async (t) => {
  const { store } = await createDependencyFixture(t);
  const previousMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    ...JSON.parse(previousMembers), { memberId: 'guest', role: 'family', allowedHosts: ['*'] },
  ]);
  t.after(() => { process.env.HUB_MEMBERS_JSON = previousMembers; });
  const getConfig = t.mock.method(store, 'getGithubConfig');
  const roomId = 'group_dequeue_acl';
  const projectRepo = { repo: 'example/project' };
  await store.createSession({
    sessionId: roomId, memberId: 'guest', kind: 'room',
    participants: ['preferred-role', 'hidden', 'denied', 'unhealthy', 'no-push', 'no-pr', 'github-unhealthy'],
    participantConfigs: { 'preferred-role': { hostId: 'worker-a' } },
  });
  await store.createWorkOrder(roomId, {
    workOrderId: 'wo_group_route', status: 'queued_blocked', createdBy: { memberId: 'guest' },
    queuedDispatchSpec: { targetHostId: 'worker-a', projectRepo, modelOverride: 'model-a' },
  });
  const workspaceTree = [{ workspaceId: 'repo', path: '/workspace/project', git: projectRepo }];
  for (const [hostId, node, heartbeat] of [
    ['worker-a', {}, { draining: true }],
    ['hidden', { hiddenWorkspaces: { guest: ['repo'] } }, {}],
    ['denied', { allowedMembers: ['owner'] }, {}],
    ['unhealthy', {}, { health: 'unhealthy' }],
    ['no-push', {}, { workspaceTree: [{ ...workspaceTree[0], git: { ...projectRepo, canGitPush: false } }] }],
    ['no-pr', {}, {
      controlPlane: { canCreatePr: true, ghPrOwners: ['example'] },
      workspaceTree: [{ ...workspaceTree[0], git: { ...projectRepo, remoteHost: 'github.com', canCreatePr: false } }],
    }],
    ['github-unhealthy', {}, { controlPlane: { probes: { githubApi: { ok: false, reason: 'github_auth_required' } } } }],
    ['outside', {}, {}],
  ]) {
    await store.saveAgentNode({ agentId: hostId, adapterType: 'copilot-cli', allowedMembers: ['guest'], ...node });
    await store.upsertHost({ hostId, models: ['model-a'], workspaceTree, ...heartbeat });
  }
  const waiting = await sessions.promoteQueuedBlockedWorkOrder(store, roomId, 'wo_group_route');
  assert.equal(waiting.state, 'no_healthy_host');
  const blocked = await store.getWorkOrder(roomId, 'wo_group_route');
  assert.equal(blocked.status, 'queued_blocked');
  assert.equal(blocked.dequeueLease, null);
  assert.match(blocked.dependencyState.reason, /preferred worker-a ineligible: host_draining/);
  for (const hostId of ['worker-a', 'hidden', 'denied', 'unhealthy', 'no-push', 'no-pr', 'github-unhealthy', 'outside']) {
    assert.equal((await store.listPendingTurns(hostId)).length, 0, hostId);
  }

  await store.upsertHost({
    hostId: 'hidden',
    workspaceTree: [...workspaceTree, { workspaceId: 'visible', path: '/workspace/visible', git: projectRepo }],
  });
  const recovered = await sessions.promoteQueuedBlockedWorkOrder(store, roomId, 'wo_group_route');
  assert.equal(recovered.hostId, 'hidden');
  assert.equal(recovered.workOrder.nodes.hidden.workspaceId, 'visible');
  const [pending] = await store.listPendingTurns('hidden');
  assert.equal(pending.envelope.payload.workspacePath, '/workspace/visible');
  assert.equal(pending.envelope.payload.model, 'model-a');
  assert.equal(getConfig.mock.callCount(), 0, 'non-owners must not load GitHub bindings');
});
