'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { LEAD_TRIAGE_ROLE, hasAutonomyExhaustionSignal, parseUnresolvedTriage, planLeadTriage, recordLeadTriage,
  wakeLeadTriage, canAccessLeadTriage } = require('../src/lib/leadTriage');
const { classifyWorkOrder, countWorkOrderBuckets } = require('../src/lib/workOrderInbox');
const { MemoryStore } = require('../src/lib/store');
const { canAccessContinuation } = require('../src/lib/workOrderContinuation');

test('delivery and additional failures do not replace completed investigations', () => {
  let order = { status: 'failed', roomId: 'sm', workOrderId: 'wo', targetHostIds: ['host-a'] };
  const attempt = (failureKey, completedSessionId = '') => planLeadTriage(order, {
    failureKey, reason: 'Verification infrastructure failed.', completedSessionId,
    checkedControlPlanes: ['directory'], evidence: 'Neither authorized workspace can check out the frozen commit.',
  });
  order = { ...order, ...attempt('delivery:1') };
  assert.equal(order.triageState, 'needs_lead_triage');
  assert.equal(order.triageAttempts, 1);
  assert.equal(order.verificationAlertPending, false);
  assert.equal(attempt('delivery:1'), null);
  assert.equal(attempt('delivery:2'), null, 'An unissued first round cannot be consumed by another failure');
  Object.assign(order, { triageDeliveredAttempt: 1, triageWakeSessionId: 'first' });
  assert.equal(attempt('delivery:2'), null, 'An enqueue is not a completed investigation');
  order = { ...order, ...attempt('lead:1', 'first') };
  assert.equal(order.triageAttempts, 2);
  assert.equal(order.escalationTier, '');
  assert.equal(attempt('delivery:3'), null, 'Unissued lead work is not exhausted');
  Object.assign(order, { triageDeliveredAttempt: 2, triageWakeSessionId: 'second' });
  assert.equal(attempt('lead:1', 'first'), null, 'A replay cannot complete another round');
  assert.equal(attempt('delivery:3'), null, 'Two deliveries alone cannot raise a human alert');
  order = { ...order, ...attempt('lead:2', 'second') };
  assert.equal(order.escalationTier, 'needs_human_decision');
  assert.equal(order.escalationMeta.blockerCategory, 'autonomy_budget_exhausted');
  assert.equal(order.triageHistory.length, 2);
});

test('only an explicit structured lead result contributes attempted nodes and control planes', () => {
  const prefix = '[LEAD_TRIAGE_UNRESOLVED]\n';
  assert.equal(parseUnresolvedTriage(`${prefix}not structured`), null);
  assert.equal(parseUnresolvedTriage(`${prefix}{"attemptedHostIds":[],"checkedControlPlanes":[],"whyNotSelfHealable":"A reason with enough characters still needs control planes."}`), null);
  const outcome = parseUnresolvedTriage(`${prefix}${JSON.stringify({
    attemptedHostIds: ['alternate'], checkedControlPlanes: ['directory'],
    whyNotSelfHealable: 'The only alternate node lost its authorized workspace binding.',
  })}`);
  assert.deepEqual(outcome, {
    attemptedHostIds: ['alternate'], checkedControlPlanes: ['directory'],
    evidence: 'The only alternate node lost its authorized workspace binding.',
  });
});

test('inbox counts internal triage but not old unattributed alerts as human decisions', () => {
  const internal = { roomId: 'sm', workOrderId: 'wo_1', status: 'failed', ownerKind: 'super_master',
    verificationStatus: 'escalated', verificationAlertPending: true, triageState: 'needs_lead_triage' };
  const old = { ...internal, workOrderId: 'wo_2', triageState: '' };
  const human = { ...old, workOrderId: 'wo_3', pendingHumanApproval: true };
  const upstream = { ...old, workOrderId: 'wo_4', escalationMeta: { blockerCategory: 'autonomy_budget_exhausted' } };
  assert.equal(hasAutonomyExhaustionSignal(upstream), true);
  assert.equal(hasAutonomyExhaustionSignal({ ...old, verifierInfraExhausted: true }), true);
  assert.equal(hasAutonomyExhaustionSignal({ ...old, autonomyBreakerReason: 'autonomy_stalled' }), true);
  assert.equal(hasAutonomyExhaustionSignal({ ...old, verificationStatus: 'verifier_retry_pending' }), false);
  assert.equal(hasAutonomyExhaustionSignal({ ...upstream, escalationTier: 'needs_human_decision' }), false);
  assert.equal(classifyWorkOrder(internal), 'in_flight');
  assert.deepEqual(countWorkOrderBuckets([internal, old, human, upstream]), {
    needsDecision: 1, inFlight: 1, completedDigest: 2, total: 4,
  });
});

test('concurrent callbacks enqueue one hidden Super Master turn, without a parent alert', async () => {
  const store = new MemoryStore();
  const owner = await store.createSession({
    sessionId: 'sm', hostId: 'host', memberId: 'owner', isSuperMaster: true, agentType: 'copilot-cli',
  });
  const order = await store.createWorkOrder(owner.sessionId, {
    workOrderId: 'wo', status: 'failed', dispatchedBySuperMasterSessionId: owner.sessionId,
  });
  let dispatches = 0;
  await Promise.all(Array.from({ length: 12 }, async () => {
    const { workOrder: next } = await recordLeadTriage(store, order, { failureKey: 'same-event', reason: 'A non-human failure.' });
    await wakeLeadTriage({
      store, order: next, buildRunnerContext: async () => ({}), authorizeRunner: async () => true,
      dispatch: async (storage, hostId, envelope, { authorizeDispatch }) => {
        assert.equal(await authorizeDispatch(), true);
        dispatches++;
        await storage.enqueuePendingTurn(hostId, envelope.turnId, envelope);
      },
    });
  }));
  const next = await store.getWorkOrder(owner.sessionId, order.workOrderId);
  assert.equal(next.triageAttempts, 1);
  assert.equal(next.triageDeliveredAttempt, 1);
  assert.equal(dispatches, 1);
  const child = await store.getSession(next.triageWakeSessionId);
  assert.equal(child.hidden, true);
  assert.equal(child.sessionRole, LEAD_TRIAGE_ROLE);
  assert.equal(child.parentSuperMasterSessionId, owner.sessionId);
  assert.equal((await store.listMessages(owner.sessionId, 10)).length, 0);
});

test('ownerless or expired triage closes without reporting active work or raising an alert', async () => {
  const store = new MemoryStore();
  for (const [roomId, now] of [['room', new Date().toISOString()], ['expired', new Date(0).toISOString()]]) {
    const order = await store.createWorkOrder(roomId, { workOrderId: 'wo', status: 'failed' });
    const next = await recordLeadTriage(store, order, { failureKey: 'failure', reason: 'A non-human failure.', now });
    const closed = await wakeLeadTriage({
      store, order: next.workOrder, dispatch: async () => assert.fail('No lead should be dispatched'),
    });
    assert.equal(closed.verificationStatus, 'lead_triage_incomplete');
    assert.equal(closed.verificationAlertPending, false);
    assert.equal(classifyWorkOrder(closed), 'completed_digest');
  }
});

test('workspace-only revocation denies triage access even with host access', async () => {
  const store = new MemoryStore();
  const member = { memberId: 'lead', role: 'family', allowedHosts: ['*'] };
  const runner = await store.createSession({ sessionId: 'lead', hostId: 'lead-host', memberId: member.memberId });
  const order = await store.createWorkOrder(runner.sessionId, {
    workOrderId: 'wo', targetHostIds: ['worker'],
    configSnapshot: { nodes: { worker: { workspaceId: 'frozen' } } },
  });
  const nodeMap = new Map([['worker', { allowedMembers: [member.memberId] }]]);
  assert.equal(await canAccessLeadTriage(store, member, runner, order, nodeMap), true);
  nodeMap.get('worker').hiddenWorkspaces = { [member.memberId]: ['frozen'] };
  assert.equal(await canAccessLeadTriage(store, member, runner, order, nodeMap), false);
});

test('continuation rechecks the intermediate workspace, not just the immediate source and root', async () => {
  const store = new MemoryStore();
  const member = { memberId: 'lead', role: 'family', allowedHosts: ['*'] };
  const room = await store.createSession({ sessionId: 'lead', hostId: 'lead-host', memberId: member.memberId });
  const make = (workOrderId, continuationOf) => store.createWorkOrder(room.sessionId, {
    workOrderId, continuationOf, targetHostIds: ['worker'],
    configSnapshot: { nodes: { worker: { workspaceId: workOrderId } } },
  });
  const root = await make('root');
  const middle = await make('middle', { roomId: root.roomId, workOrderId: root.workOrderId });
  const source = await make('source', { roomId: middle.roomId, workOrderId: middle.workOrderId });
  const nodeMap = new Map([['worker', { allowedMembers: [member.memberId] }]]);
  const authorize = () => canAccessContinuation(store, member, source, root, { hostId: 'worker', workspaceId: 'target' }, nodeMap);
  assert.equal(await authorize(), true);
  nodeMap.get('worker').hiddenWorkspaces = { [member.memberId]: ['middle'] };
  assert.equal(await authorize(), false);
});
