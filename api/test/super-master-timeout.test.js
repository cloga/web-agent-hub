'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('../src/lib/store');
const { isWorkOrderTimeout } = require('../src/lib/superMaster');
const { recoverTimedOutWorkOrder } = require('../src/lib/superMasterTimeout');
const { createSuperMasterVerificationHandlers } = require('../src/lib/superMasterVerificationHandlers');
const { classifyWorkOrder } = require('../src/lib/workOrderInbox');

async function fixture() {
  const store = new MemoryStore();
  const member = { memberId: 'owner', role: 'owner', allowedHosts: ['*'] };
  const ownerSession = await store.createSession({
    sessionId: 'sm', memberId: 'owner', hostId: 'old', isSuperMaster: true,
  });
  const workOrder = await store.createWorkOrder('sm', {
    workOrderId: 'original', taskType: 'implementation', status: 'failed',
    prompt: 'Fix only api; preserve all permission boundaries.',
    acceptanceCriteria: ['All tests pass'], targetHostIds: ['old'],
    dispatchedBySuperMasterSessionId: 'sm',
    configSnapshot: { projectRepo: { repo: 'example/project' }, executionMode: 'autopilot' },
    nodes: { old: { status: 'failed', error: 'Copilot SDK turn timed out after 2400s', workspacePath: 'C:\\repo' } },
    pivotRoot: { roomId: 'sm', workOrderId: 'original' }, boundedPivot: { count: 1 },
  });
  const hosts = [
    { hostId: 'old', online: true, activeTurnsCount: 3 },
    { hostId: 'healthy', online: true, activeTurnsCount: 0 },
    { hostId: 'broken', online: true, health: 'failed', activeTurnsCount: 0 },
  ];
  const calls = [];
  const dispatch = async ({ body }) => {
    calls.push(body);
    const child = await store.createWorkOrder('sm', {
      ...body, workOrderId: 'replacement', status: 'running',
      continuationOf: body.continuationOf, pivotRoot: workOrder.pivotRoot,
    });
    return { status: 201, jsonBody: { workOrder: child } };
  };
  const run = (extra = {}) => recoverTimedOutWorkOrder({
    store, workOrder, ownerSession, member, hosts, dispatch, nowMs: Date.now(), ...extra,
  });
  return { store, member, ownerSession, workOrder, hosts, calls, run, dispatch };
}

test('timeout detection requires terminal timeout evidence, not an arbitrary failure or prompt mention', () => {
  for (const patch of [
    { status: 'timed_out' }, { status: 'failed', timedOut: true },
    { status: 'failed', error: 'SDK exceeded 2400s' },
    { status: 'failed', nodes: { worker: { status: 'timed_out' } } },
    { status: 'failed', nodes: { worker: { error: 'Timed out after 2401 seconds' } } },
    { status: 'failed', error: 'SDK exceeded 2500 seconds' },
    { status: 'failed', error: 'SDK timeout after 2400000ms' },
  ]) assert.equal(isWorkOrderTimeout(patch), true, JSON.stringify(patch));
  for (const patch of [
    { status: 'running', timedOut: true }, { status: 'completed', error: 'timeout' },
    { status: 'failed', prompt: 'Implement timeout after 2400s' },
    { status: 'failed', error: 'Permission denied' },
    { status: 'failed', error: 'network timed out after 20s' },
  ]) assert.equal(isWorkOrderTimeout(patch), false, JSON.stringify(patch));
});

test('one automatic continuation retains scope and criteria, selects fewer active turns and archives without claiming verified', async () => {
  const f = await fixture();
  const result = await f.run();
  assert.equal(result.handled, true);
  assert.equal(f.calls.length, 1);
  const body = f.calls[0];
  assert.equal(body.targetHostId, 'healthy');
  assert.deepEqual(body.projectRepo, f.workOrder.configSnapshot.projectRepo);
  assert.deepEqual(body.acceptanceCriteria, f.workOrder.acceptanceCriteria);
  assert.equal(body.executionMode, 'autopilot');
  assert.deepEqual(body.continuationOf, f.workOrder.pivotRoot);
  assert.match(body.prompt, /前次执行因超时中断/);
  assert.match(body.prompt, /commit\/PR/);
  assert.match(body.prompt, /worktree/);
  assert.match(body.prompt, /Fix only api/);
  const old = await f.store.getWorkOrder('sm', 'original');
  assert.deepEqual(old.supersededBy, { roomId: 'sm', workOrderId: 'replacement' });
  assert.equal(old.verificationStatus, 'superseded');
  assert.equal(old.boundedPivot.count, 1);
  assert.equal(old.timeoutContinuation.count, 1);
  assert.equal(classifyWorkOrder(old), 'completed_digest');
  assert.equal(old.verifiedAt, undefined);
  await f.run();
  assert.equal(f.calls.length, 1);
});

test('timeout continuation excludes draining hosts and uses active counts rather than legacy limits', async () => {
  for (const [smaller, larger] of [
    [{ hostId: 'four', activeTurnsCount: 4, maxRecommendedConcurrency: 4 },
      { hostId: 'eight', activeTurnsCount: 8, maxRecommendedConcurrency: 32 }],
    [{ hostId: 'a-active', activeTurnsCount: 1 },
      { hostId: 'z-draining', activeTurnsCount: 0, busy: true, draining: true }],
  ]) {
    const f = await fixture();
    const result = await f.run({ hosts: [
      { hostId: 'offline', online: false, activeTurnsCount: 0 },
      { hostId: 'broken', online: true, health: 'failed', activeTurnsCount: 0 },
      { ...larger, online: true },
      { ...smaller, online: true },
    ] });
    assert.equal(result.handled, true);
    assert.equal(f.calls[0].targetHostId, smaller.hostId);
  }
});

test('concurrent sweeps consume one durable root budget and dispatch once', async () => {
  const f = await fixture();
  await Promise.all([f.run(), f.run(), f.run()]);
  assert.equal(f.calls.length, 1);
});

test('only an eligible, equally capable host retains unpublished checkpoint affinity, with a recorded reason', async () => {
  for (const [snapshot, hostPatch, chosen, reason] of [
    [{}, {}, 'old', 'unpublished_checkpoint'],
    [{ verifiedRemoteSha: 'a'.repeat(40) }, {}, 'healthy', 'eligible_host_load'],
    [{}, { matchedWorkspacePushHealth: 'blocked' }, 'healthy', 'eligible_host_load'],
    [{}, { matchedWorkspaceCanCreatePr: false }, 'healthy', 'eligible_host_load'],
    [{}, { controlPlane: { toolchains: { node: '22.14', git: null } } }, 'healthy', 'eligible_host_load'],
    [{}, { draining: true }, 'healthy', 'eligible_host_load'],
  ]) {
    const f = await fixture();
    await f.store.mutateWorkOrder('sm', 'original', () => ({ patch: {
      handoverSnapshot: { branch: 'feat/isolated', touchedFiles: ['api/src/route.js'], updatedByHostId: 'old', ...snapshot },
    } }));
    f.hosts[0] = { ...f.hosts[0], ...hostPatch };
    assert.equal((await f.run()).handled, true);
    assert.equal(f.calls[0].targetHostId, chosen);
    assert.equal((await f.store.getWorkOrder('sm', 'original')).timeoutContinuation.routingReason, reason);
    assert.equal(f.calls[0].prompt.includes('断点未确认推送'), chosen === 'old');
  }
});

test('an expired checkpoint reservation does not dispatch to a host that has lost write readiness', async () => {
  const f = await fixture();
  await f.store.mutateWorkOrder('sm', 'original', () => ({ patch: {
    timeoutContinuation: {
      count: 1, source: f.workOrder.pivotRoot, state: 'preparing', leaseUntil: 1,
      targetHostId: 'old', routingReason: 'unpublished_checkpoint',
    },
  } }));
  f.hosts[0].matchedWorkspaceCanCreatePr = false;
  assert.equal((await f.run()).handled, true);
  assert.equal(f.calls[0].targetHostId, 'healthy');
  assert.equal((await f.store.getWorkOrder('sm', 'original')).timeoutContinuation.routingReason, 'eligible_host_load');
});

test('descendant timeout cannot reset the root continuation or bounded pivot budget', async () => {
  const f = await fixture();
  await f.run();
  const child = await f.store.getWorkOrder('sm', 'replacement');
  await f.store.createWorkOrder('sm', {
    ...child, status: 'failed', error: 'SDK timed_out', configSnapshot: f.workOrder.configSnapshot,
  });
  const result = await f.run({ workOrder: await f.store.getWorkOrder('sm', 'replacement') });
  assert.equal(result.handled, false);
  assert.equal(result.exhausted, true);
  assert.match(result.suggestion, /2.*PR/);
  assert.equal(f.calls.length, 1);
});

test('descendant lead reassignment reports the lineage budget, not the timeout suggestion', async () => {
  const f = await fixture();
  await f.store.mutateWorkOrder('sm', 'original', () => ({ patch: {
    leadTriageContinuation: { count: 1, source: f.workOrder.pivotRoot, state: 'dispatched' },
  } }));
  const child = await f.store.createWorkOrder('sm', { ...f.workOrder, workOrderId: 'descendant',
    status: 'blocked', triageState: 'needs_lead_triage', verificationStatus: 'needs_lead_triage',
    triageWakeSessionId: 'triage_child' });
  for (const hosts of [f.hosts, []]) {
    const result = await f.run({ workOrder: child, leadTriageSessionId: 'triage_child', hosts });
    assert.deepEqual(result, {
      handled: false, exhausted: true, boundary: 'lead_reassign_budget_exhausted',
      reason: '自动改派额度已用尽（同一任务链已自动改派过 1 次），无法继续自动切换节点，请结合失败节点报错人工改派或处理。',
    });
  }
  assert.equal(f.calls.length, 0);
});

test('pre-existing manual replacement suppresses redispatch and retires the old timeout', async () => {
  const f = await fixture();
  await f.store.createWorkOrder('sm', {
    workOrderId: 'manual', status: 'running', continuationOf: f.workOrder.pivotRoot,
  });

  await f.run();
  assert.equal(f.calls.length, 0);
  assert.equal((await f.store.getWorkOrder('sm', 'original')).supersededBy.workOrderId, 'manual');
});

test('timeout recovery waits for a reserved cross-room child, then retires its source', async () => {
  const f = await fixture();
  await f.store.createSession({ sessionId: 'other_sm', memberId: 'owner', hostId: 'old', isSuperMaster: true });
  await f.store.upsertHost({ hostId: 'old', workspaceTree: [{ workspaceId: 'source', path: 'C:\\repo' }] });
  const replacement = { roomId: 'other_sm', workOrderId: 'manual' };
  await f.store.mutateWorkOrder('sm', 'original', () => ({
    patch: { continuationReservation: { key: 'manual:request', replacement } },
  }));
  await f.store.createWorkOrder(replacement.roomId, {
    ...replacement, status: 'running', continuationOf: f.workOrder.pivotRoot, continuationDispatchPending: true,
    targetHostIds: ['healthy'], configSnapshot: { ...f.workOrder.configSnapshot,
      nodes: { healthy: { hostId: 'healthy', workspaceId: 'repo', workspacePath: 'C:\\repo' } } },
  });
  assert.equal((await f.run()).workOrder.supersededBy, undefined);
  await f.store.mutateWorkOrder(replacement.roomId, replacement.workOrderId, () => ({
    patch: { continuationDispatchPending: false },
  }));
  assert.deepEqual((await f.run()).workOrder.supersededBy, replacement);
  assert.equal(f.calls.length, 0);
});

test('a visible replacement in another authorized owner session also suppresses redispatch', async () => {
  const f = await fixture();
  const replacement = await f.store.createWorkOrder('other_sm', {
    workOrderId: 'original', status: 'running', continuationOf: f.workOrder.pivotRoot,
  });
  await f.run({ replacementOrders: [replacement] });
  assert.equal(f.calls.length, 0);
  assert.deepEqual((await f.store.getWorkOrder('sm', 'original')).supersededBy, {
    roomId: 'other_sm', workOrderId: 'original',
  });
});

test('policy rejection leaves old order visible with explicit cause; no healthy host does not consume budget', async () => {
  const f = await fixture();
  const offline = await f.run({ hosts: [] });
  assert.equal(offline.handled, false);
  assert.equal((await f.store.getWorkOrder('sm', 'original')).timeoutContinuation, undefined);
  const result = await f.run({ dispatch: async () => ({
    status: 403, jsonBody: { code: 'HIGH_RISK_APPROVAL_REQUIRED', error: 'Human approval is required.' },
  }) });
  assert.equal(result.handled, false);
  const old = await f.store.getWorkOrder('sm', 'original');
  assert.equal(old.supersededBy, undefined);
  assert.equal(old.timeoutContinuation.state, 'blocked');
  assert.match(result.reason, /HIGH_RISK_APPROVAL_REQUIRED/);
});

test('crashed dispatch resumes with the same idempotency key after the lease expires', async () => {
  const f = await fixture();
  const nowMs = Date.now();
  let firstKey;
  await assert.rejects(f.run({ nowMs, dispatch: async ({ body }) => {
    firstKey = body.dispatchKey;
    throw new Error('Storage temporarily unavailable');
  } }), /temporarily unavailable/);
  const pending = await f.run({ nowMs: nowMs + 1000 });
  assert.equal(pending.handled, true);
  assert.equal(f.calls.length, 0);
  await f.run({ nowMs: nowMs + 180001 });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].dispatchKey, firstKey);
});

test('continuation preserves ordered append restrictions and refuses truncation of effective instructions', async () => {
  const f = await fixture();
  await f.store.mutateWorkOrder('sm', 'original', () => ({
    patch: { appends: [
      { content: 'Restrict all remaining edits to API only.', status: 'completed' },
      { content: 'Verifier rework: add the missing ACL regression.', status: 'failed' },
    ] },
  }));
  await f.run();
  assert.match(f.calls[0].prompt, /Restrict all remaining edits to API only/);
  assert.match(f.calls[0].prompt, /Verifier rework: add the missing ACL regression/);
  const raised = await fixture();
  const raisedMarker = 'RAISED_CONTINUATION_TAIL_MARKER';
  await raised.store.mutateWorkOrder('sm', 'original', () => ({
    patch: { appends: [{ content: `${'b'.repeat(29000)} ${raisedMarker}`, status: 'failed' }] },
  }));
  const raisedResult = await raised.run();
  assert.equal(raisedResult.handled, true);
  assert.equal(raised.calls.length, 1);
  assert.ok(raised.calls[0].prompt.length > 24000, 'continuation prompt > 24000 chars should now succeed');
  assert.ok(raised.calls[0].prompt.includes(raisedMarker), 'raised continuation prompt must not truncate tail');
  const large = await fixture();
  const { MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS } = require('../src/lib/workOrders');
  await large.store.mutateWorkOrder('sm', 'original', () => ({
    patch: { appends: [{ content: 'a'.repeat(MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS), status: 'failed' }] },
  }));
  const result = await large.run();
  assert.equal(result.handled, false);
  assert.equal(result.boundary, 'continuation_prompt_too_long');
  assert.equal(result.maxLength, MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS);
  assert.ok(result.actualLength > result.maxLength);
  assert.equal(large.calls.length, 0);
  assert.equal((await large.store.getWorkOrder('sm', 'original')).supersededBy, undefined);
});

test('crash between root finalization and retirement converges without a stuck preparing fence', async (t) => {
  const f = await fixture();
  const mutate = f.store.mutateWorkOrder.bind(f.store);
  let crash = true;
  t.mock.method(f.store, 'mutateWorkOrder', async (roomId, workOrderId, callback) => {
    return mutate(roomId, workOrderId, (latest) => {
      const change = callback(latest);
      if (crash && change.patch?.supersededBy) {
        crash = false;
        throw new Error('Crash before retirement');
      }
      return change;
    });
  });
  await assert.rejects(f.run(), /Crash before retirement/);
  const root = await f.store.getWorkOrder('sm', 'original');
  assert.equal(root.timeoutContinuation.state, 'dispatched');
  assert.equal(root.supersededBy, undefined);
  await f.run();
  assert.equal(f.calls.length, 1);
  assert.equal((await f.store.getWorkOrder('sm', 'original')).supersededBy.workOrderId, 'replacement');
});

test('internal verifier, pending approval, missing lineage, active append and non-implementation fail closed', async () => {
  for (const patch of [
    { sessionRole: 'super_master_verifier' }, { pendingHumanApproval: true },
    { pivotRoot: { roomId: 'missing', workOrderId: 'missing' } },
    { taskType: 'review' }, { appends: [{ status: 'running' }] },
    { humanResolvedAt: new Date().toISOString() }, { pendingApproval: true },
  ]) {
    const f = await fixture();
    const candidate = { ...f.workOrder, ...patch };
    await f.store.createWorkOrder('sm', candidate);
    if (patch.pivotRoot) await assert.rejects(f.run({ workOrder: candidate }), /lineage/);
    else {
      await f.run({ workOrder: candidate });
      assert.equal(f.calls.length, 0, JSON.stringify(patch));
    }
  }
});

test('continuation prioritizes canCreatePr=true over idle canCreatePr=false on both timeout and leadTriage paths', async () => {
  // 1. Timeout path: busy canCreatePr=true beats idle canCreatePr=false and avoids hardcoded 2400s copy
  const f = await fixture();
  await f.store.mutateWorkOrder('sm', 'original', () => ({
    patch: {
      status: 'timed_out',
      error: 'Idle timeout after 600s',
      nodes: { old: { status: 'timed_out', error: 'Idle timeout after 600s', workspacePath: 'C:\\repo' } },
    },
  }));
  const timeoutResult = await f.run({
    hosts: [
      { hostId: 'idle-wrong-acct', online: true, activeTurnsCount: 0, matchedWorkspaceCanCreatePr: false, matchedWorkspaceCanGitPush: true },
      { hostId: 'busy-pr-ready', online: true, activeTurnsCount: 4, matchedWorkspaceCanCreatePr: true, matchedWorkspaceCanGitPush: true },
      { hostId: 'idle-unknown', online: true, activeTurnsCount: 0 },
    ],
  });
  assert.equal(timeoutResult.handled, true);
  assert.equal(f.calls[0].targetHostId, 'busy-pr-ready');
  assert.doesNotMatch(f.calls[0].prompt, /2400s/);
  assert.match(f.calls[0].prompt, /前次执行因超时中断.*Idle timeout after 600s/);
  assert.match(f.calls[0].prompt, /worktree/);

  // 2. Same canCreatePr tier breaks ties by canGitPush before activeTurnsCount
  const pushTie = await fixture();
  await pushTie.run({
    hosts: [
      { hostId: 'pr-no-push', online: true, activeTurnsCount: 0, matchedWorkspaceCanCreatePr: true, matchedWorkspaceCanGitPush: false },
      { hostId: 'pr-and-push', online: true, activeTurnsCount: 3, matchedWorkspaceCanCreatePr: true, matchedWorkspaceCanGitPush: true },
    ],
  });
  assert.equal(pushTie.calls[0].targetHostId, 'pr-and-push');

  // 3. No verified replacement when every online host is known to lack PR capability.
  const allFalse = await fixture();
  const degraded = await allFalse.run({
    hosts: [
      { hostId: 'busy-false', online: true, activeTurnsCount: 2, matchedWorkspaceCanCreatePr: false },
      { hostId: 'idle-false', online: true, activeTurnsCount: 0, matchedWorkspaceCanCreatePr: false },
    ],
  });
  assert.equal(degraded.handled, false);
  assert.match(degraded.reason, /No healthy authorized project host/);
  assert.equal(allFalse.calls.length, 0);

  // 4. Lead triage path: busy canCreatePr=true beats idle canCreatePr=false
  const triage = await fixture();
  await triage.store.createSession({
    sessionId: 'triage-child', memberId: 'owner', hostId: 'old',
    sessionRole: 'super_master_lead_triage', parentSuperMasterSessionId: 'sm',
  });
  await triage.store.mutateWorkOrder('sm', 'original', () => ({
    patch: {
      triageState: 'needs_lead_triage',
      verificationStatus: 'needs_lead_triage',
      triageWakeSessionId: 'triage-child',
    },
  }));
  const triageResult = await triage.run({
    leadTriageSessionId: 'triage-child',
    hosts: [
      { hostId: 'non-pr-node', online: true, activeTurnsCount: 0, matchedWorkspaceCanCreatePr: false },
      { hostId: 'pr-ready-node', online: true, activeTurnsCount: 4, matchedWorkspaceCanCreatePr: true },
    ],
  });
  assert.equal(triageResult.handled, true);
  assert.equal(triage.calls[0].targetHostId, 'pr-ready-node');
});

test('superMasterVerificationHandlers passes matched workspace canCreatePr metadata for both wakeLeadOnTerminal and recoverLeadTriage', async (t) => {
  const prevMembersJson = process.env.HUB_MEMBERS_JSON;
  const ownerMember = { memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['*'] };
  process.env.HUB_MEMBERS_JSON = JSON.stringify([ownerMember]);
  t.after(() => {
    if (prevMembersJson === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembersJson;
  });

  const runScenario = async ({ mode, gitByHost, executionMode = 'autopilot', taskType = 'implementation', signedOut }) => {
    const store = new MemoryStore();
    await store.createSession({
      sessionId: 'sm', memberId: ownerMember.memberId, hostId: 'old', isSuperMaster: true,
    });
    const baseOrder = {
      workOrderId: 'wo_1',
      taskType,
      status: 'timed_out',
      prompt: 'Fix routing only.',
      acceptanceCriteria: ['Pass tests'],
      targetHostIds: ['old'],
      dispatchedBySuperMasterSessionId: 'sm',
      configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' }, executionMode },
      nodes: { old: { status: 'timed_out', error: 'SDK idle timeout', workspaceId: 'ws_repo', workspacePath: 'C:\\repo' } },
      pivotRoot: { roomId: 'sm', workOrderId: 'wo_1' },
    };
    const workOrder = await store.createWorkOrder('sm', baseOrder);
    if (mode === 'leadTriage') {
      await store.createSession({
        sessionId: 'triage_1', memberId: ownerMember.memberId, hostId: 'old',
        isSuperMaster: true, sessionRole: 'super_master_lead_triage', parentSuperMasterSessionId: 'sm',
        targetWorkOrderId: 'wo_1', targetWorkOrderRoomId: 'sm',
      });
      await store.mutateWorkOrder('sm', 'wo_1', () => ({
        patch: {
          triageState: 'needs_lead_triage',
          verificationStatus: 'needs_lead_triage',
          triageWakeSessionId: 'triage_1',
          triageRecoverySessionId: 'triage_1',
          lastTriagedAt: new Date().toISOString(),
        },
      }));
    }
    const hostMap = new Map([
      ['idle-no-pr', { hostId: 'idle-no-pr', online: true, activeTurnsCount: 0 }],
      ['busy-pr', { hostId: 'busy-pr', online: true, activeTurnsCount: 4 }],
    ]);
    if (signedOut) Object.assign(hostMap.get(signedOut), { adapterType: 'copilot-cli', copilotAuthStatus: 'signed_out' });
    const nodeMap = new Map([
      ['old', { agentId: 'old', allowedMembers: [ownerMember.memberId] }],
      ['idle-no-pr', { agentId: 'idle-no-pr', allowedMembers: [ownerMember.memberId] }],
      ['busy-pr', { agentId: 'busy-pr', allowedMembers: [ownerMember.memberId] }],
    ]);
    const dispatched = [];
    const handlers = createSuperMasterVerificationHandlers({
      getStore: () => store,
      sendToGroup: async () => {},
      loadNodeAndHostMaps: async () => ({ hostMap, nodeMap }),
      mergeAgentWithHeartbeat: (_node, host) => ({ ...host }),
      isWorkOrderOwnerSession: (session) => Boolean(session?.isSuperMaster),
      authenticateWorkOrderActor: async () => ({ ok: true, member: ownerMember }),
      buildParticipantInfos: (hostIds) => hostIds.map((hostId) => ({ hostId })),
      canMemberDispatchHost: () => ({ allowed: true }),
      resolveWorkOrderNodeWorkspace: ({ hostId }) => ({
        ready: true,
        matchedGit: gitByHost[hostId],
      }),
      dispatchAutomaticWorkOrder: async ({ body }) => {
        dispatched.push(body);
        const child = await store.createWorkOrder('sm', {
          ...body, workOrderId: 'wo_2', status: 'running',
          continuationOf: body.continuationOf, pivotRoot: workOrder.pivotRoot,
        });
        return { status: 201, jsonBody: { workOrder: child } };
      },
      dispatchTurnStartReliably: async () => {},
      appendWorkOrder: async () => ({ status: 200, jsonBody: {} }),
    });
    await handlers.triggerSuperMasterWorkOrderVerification(store, 'sm', workOrder);
    await handlers.triggerSuperMasterWorkOrderVerification(store, 'sm', workOrder);
    return dispatched;
  };

  const gitCapabilities = {
    'idle-no-pr': { canCreatePr: false, canGitPush: true, pushHealth: 'healthy' },
    'busy-pr': { canCreatePr: true, canGitPush: true, pushHealth: 'healthy' },
  };
  const timeoutCalls = await runScenario({ mode: 'timeout', gitByHost: gitCapabilities });
  assert.equal(timeoutCalls.length, 1);
  assert.equal(timeoutCalls[0].targetHostId, 'busy-pr');

  const triageCalls = await runScenario({ mode: 'leadTriage', gitByHost: gitCapabilities });
  assert.equal(triageCalls.length, 1);
  assert.equal(triageCalls[0].targetHostId, 'busy-pr');

  const readonlyCalls = await runScenario({ mode: 'leadTriage', executionMode: 'readonly', taskType: 'review',
    signedOut: 'busy-pr', gitByHost: { ...gitCapabilities, 'idle-no-pr': {
      canCreatePr: false, canGitPush: false, pushHealth: 'blocked',
    } } });
  assert.equal(readonlyCalls.length, 1);
  assert.equal(readonlyCalls[0].targetHostId, 'idle-no-pr');
  assert.equal(readonlyCalls[0].executionMode, 'readonly');

  // Legacy fixture without matchedGit falls back to compareHostCapacity (picks idle host)
  const legacyCalls = await runScenario({ mode: 'timeout', gitByHost: {} });
  assert.equal(legacyCalls.length, 1);
  assert.equal(legacyCalls[0].targetHostId, 'idle-no-pr');
});
