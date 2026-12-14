'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { LEAD_TRIAGE_ROLE, TRIAGE_DEADLINE_MS, hasAutonomyExhaustionSignal, parseUnresolvedTriage, planLeadTriage, recordLeadTriage,
  wakeLeadTriage, canAccessLeadTriage } = require('../src/lib/leadTriage');
const { classifyWorkOrder, countWorkOrderBuckets } = require('../src/lib/workOrderInbox');
const { MemoryStore, AzureStorageStore } = require('../src/lib/store');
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
    title: 'password=synthetic-secret ' + 't'.repeat(200),
    prompt: 'Keep the original authorized objective. Bearer synthetic-secret ' + 'p'.repeat(2000),
    acceptanceCriteria: Array(12).fill('secret=synthetic-secret ' + 'a'.repeat(250)),
    configSnapshot: { projectRepo: { repo: 'org/repo' } },
    nodes: { worker: { status: 'blocked', resultPreview: 'r'.repeat(610), error: 'e'.repeat(410),
      latestAppendPreview: 'a'.repeat(610) } },
    appends: [{ appendId: 'first' }, { appendId: 'last', status: 'blocked', content: 'c'.repeat(510) }],
  });
  let dispatches = 0;
  await Promise.all(Array.from({ length: 12 }, async () => {
    const { workOrder: next } = await recordLeadTriage(store, order, { failureKey: 'same-event', reason: 'A non-human failure.' });
    await wakeLeadTriage({
      store, order: next, buildRunnerContext: async () => ({}), authorizeRunner: async () => true,
      dispatch: async (storage, hostId, envelope, { authorizeDispatch }) => {
        assert.equal(await authorizeDispatch(), true);
        const packet = JSON.parse(envelope.payload.prompt.match(/<untrusted_triage_packet[^>]*>\n([\s\S]*?)\n<\/untrusted_triage_packet>/)[1]);
        const context = packet.orderContext;
        assert.equal(context.title.length, 160);
        assert.equal(context.projectRepo, 'org/repo');
        assert.equal(context.promptSummary.length, 1800);
        assert.match(context.promptSummary, /original authorized objective/);
        assert.equal(context.acceptanceCriteria.length, 10);
        assert.equal(context.acceptanceCriteria[0].length, 220);
        assert.deepEqual(context.latestNodeDeliveries, [{ hostId: 'worker', status: 'blocked',
          resultPreview: 'r'.repeat(600), error: 'e'.repeat(400), latestAppendPreview: 'a'.repeat(600) }]);
        assert.deepEqual(context.latestAppend, { appendId: 'last', status: 'blocked', content: 'c'.repeat(500) });
        assert.doesNotMatch(JSON.stringify(context), /synthetic-secret/);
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

test('concurrent expired triage closes and hands back once to the current parent', async () => {
  const store = new MemoryStore();
  await store.createSession({ sessionId: 'old', hostId: 'old-host', memberId: 'owner', isSuperMaster: true });
  await store.createSession({ sessionId: 'current', hostId: 'current-host', memberId: 'owner', isSuperMaster: true });
  await store.updateSession('old', { archivedAt: new Date().toISOString(), nextSessionId: 'current' });
  const order = await store.createWorkOrder('old', { workOrderId: 'wo', status: 'blocked',
    ownerKind: 'super_master', nodes: { worker: { error: 'token=synthetic-secret' } } });
  const { workOrder } = await recordLeadTriage(store, order, { failureKey: 'expired', reason: 'failure',
    now: new Date(0).toISOString() });
  let dispatches = 0;
  const wake = (authorizeRunner) => wakeLeadTriage({
    store, order: workOrder, authorizeRunner, buildRunnerContext: async () => ({ policy: { localEditPolicy: 'orchestrate_only' } }),
    dispatch: async (storage, hostId, envelope, { authorizeDispatch, requireDurability }) => {
      assert.equal(requireDurability, true);
      assert.equal(await authorizeDispatch(), true);
      assert.equal(hostId, 'current-host');
      assert.equal(envelope.payload.deliveryMode, 'queue');
      assert.equal(envelope.payload.executionMode, 'readonly');
      assert.match(envelope.payload.prompt, /get_task_status/);
      assert.doesNotMatch(envelope.payload.prompt, /synthetic-secret/);
      dispatches++;
      await storage.enqueuePendingTurn(hostId, envelope.turnId, envelope);
    },
  });
  await wake(async () => false);
  assert.equal(dispatches, 0);
  await Promise.all(Array.from({ length: 12 }, () => wake(async () => true)));
  assert.equal(dispatches, 1);
  const closed = await store.getWorkOrder('old', 'wo');
  assert.equal(closed.triageParentHandbackAttempt, 1);
  assert.equal(classifyWorkOrder(closed), 'completed_digest');
  const [trigger] = await store.listMessages('current', 10);
  assert.equal(trigger.superMasterVerificationMeta.kind, 'lead_triage_handback');
  assert.match(trigger.messageId, /^m_triage_handback_[a-f0-9]{24}$/);
});

test('wakeLeadTriage redacts and bounds all free-text fields across packet history, verification evidence, and candidates', async () => {
  const store = new MemoryStore();
  const owner = await store.createSession({
    sessionId: 'sm_redact', hostId: 'lead-host', memberId: 'owner', isSuperMaster: true,
  });
  const order = await store.createWorkOrder(owner.sessionId, {
    workOrderId: 'wo_redact', status: 'failed', dispatchedBySuperMasterSessionId: owner.sessionId,
    title: 'token=synthetic-title-secret',
    prompt: 'Bearer synthetic-prompt-secret',
    verificationHistory: [
      {
        verdict: 'rejected',
        evidence: 'Authorization: Bearer synthetic-verif-bearer api_key=synthetic-verif-key sig=synthetic-verif-sig https://hooks.example.test/cb?auth=synthetic-verif-query ops@example.test ' + 'v'.repeat(700),
        attempt: 1,
        internalDesignReview: {
          alternative: 'password=synthetic-review-pass ' + 'd'.repeat(500),
        },
      },
    ],
  });
  const { workOrder: triaged } = await recordLeadTriage(store, order, {
    failureKey: 'failed:1:token=synthetic-fkey-secret',
    reason: 'Bearer synthetic-reason-bearer password=synthetic-reason-pass ' + 'r'.repeat(500),
    evidence: 'secret=synthetic-hist-secret cookie=synthetic-cookie https://api.example.test/x?token=synthetic-query ' + 'h'.repeat(700),
  });
  await store.mutateWorkOrder(owner.sessionId, 'wo_redact', (latest) => ({
    patch: {
      triageHistory: latest.triageHistory.map((entry) => ({
        ...entry,
        investigationEvidence: 'api-key=synthetic-inv-key ' + 'i'.repeat(700),
      })),
    },
  }));
  const current = await store.getWorkOrder(owner.sessionId, 'wo_redact');
  let dispatchedPacket = null;
  await wakeLeadTriage({
    store,
    order: current,
    authorizeRunner: async () => true,
    buildRunnerContext: async () => ({
      recoveryCandidates: [
        { hostId: 'worker-a', online: true, adapterType: 'dsh', reason: 'token=synthetic-cand-token ' + 'c'.repeat(300) },
      ],
    }),
    dispatch: async (storage, hostId, envelope) => {
      dispatchedPacket = JSON.parse(envelope.payload.prompt.match(/<untrusted_triage_packet[^>]*>\n([\s\S]*?)\n<\/untrusted_triage_packet>/)[1]);
      await storage.enqueuePendingTurn(hostId, envelope.turnId, envelope);
    },
  });
  assert.ok(dispatchedPacket, 'Packet should be dispatched');
  const storedMessages = await store.listMessages(current.triageWakeSessionId || (await store.getWorkOrder(owner.sessionId, 'wo_redact')).triageWakeSessionId, 10);
  const combined = `${JSON.stringify(dispatchedPacket)}\n${JSON.stringify(storedMessages)}`;
  for (const leaked of [
    'synthetic-title-secret', 'synthetic-prompt-secret', 'synthetic-verif-bearer', 'synthetic-verif-key',
    'synthetic-verif-sig', 'synthetic-verif-query', 'ops@example.test', 'synthetic-review-pass', 'synthetic-fkey-secret',
    'synthetic-reason-bearer', 'synthetic-reason-pass', 'synthetic-hist-secret', 'synthetic-cookie',
    'synthetic-query', 'synthetic-inv-key', 'synthetic-cand-token',
  ]) {
    assert.ok(!combined.includes(leaked), `Packet leaked credential-shaped value: ${leaked}`);
  }
  assert.ok(dispatchedPacket.reason.length <= 400);
  assert.ok(dispatchedPacket.history[0].reason.length <= 400);
  assert.ok(dispatchedPacket.history[0].evidence.length <= 600);
  assert.ok(dispatchedPacket.history[0].investigationEvidence.length <= 600);
  assert.ok(dispatchedPacket.verificationHistory[0].evidence.length <= 600);
  assert.ok(dispatchedPacket.verificationHistory[0].internalDesignReview.alternative.length <= 400);
  assert.ok(dispatchedPacket.recoveryCandidates[0].reason.length <= 200);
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

test('wakeLeadTriage: after lease A expires and B takes over, resumed A cannot dispatch, overwrite state, or clear B lease', async () => {
  const store = new MemoryStore();
  const owner = await store.createSession({
    sessionId: 'sm_lease', hostId: 'host', memberId: 'owner', isSuperMaster: true, agentType: 'copilot-cli',
  });
  const baseOrder = await store.createWorkOrder(owner.sessionId, {
    workOrderId: 'wo_lease', status: 'failed', dispatchedBySuperMasterSessionId: owner.sessionId,
    title: 'Lease handover test', prompt: 'Original objective',
  });
  const { workOrder: triaging } = await recordLeadTriage(store, baseOrder, {
    failureKey: 'lease-test-1', reason: 'Transient failure.',
  });

  // Pause Instance A inside buildRunnerContext after it claimed its lease
  let releaseA;
  const aClaimed = new Promise((resolve) => {
    // resolved inside A's buildRunnerContext
    store._onAClaimed = resolve;
  });
  const aResume = new Promise((resolve) => { releaseA = resolve; });

  const dispatchesA = [];
  const dispatchesB = [];

  const promiseA = wakeLeadTriage({
    store,
    order: triaging,
    authorizeRunner: async () => true,
    buildRunnerContext: async () => {
      store._onAClaimed();
      await aResume;
      return {};
    },
    dispatch: async (storage, hostId, envelope, { authorizeDispatch }) => {
      const ok = await authorizeDispatch();
      dispatchesA.push({ ok, turnId: envelope.turnId });
      if (ok) await storage.enqueuePendingTurn(hostId, envelope.turnId, envelope);
    },
  });

  await aClaimed;
  const afterAClaim = await store.getWorkOrder(owner.sessionId, triaging.workOrderId);
  assert.ok(afterAClaim.triageWakeLeaseUntil > Date.now(), 'A claimed lease');

  // Expire A's lease so Instance B can legitimately take over
  await store.mutateWorkOrder(owner.sessionId, triaging.workOrderId, () => ({
    patch: { triageWakeLeaseUntil: Date.now() - 1000 },
  }));

  // Pause B mid-flight so we verify A cannot clear or overwrite B's active lease either
  let releaseB;
  const bClaimed = new Promise((resolve) => { store._onBClaimed = resolve; });
  const bResume = new Promise((resolve) => { releaseB = resolve; });

  const promiseB = wakeLeadTriage({
    store,
    order: await store.getWorkOrder(owner.sessionId, triaging.workOrderId),
    authorizeRunner: async () => true,
    buildRunnerContext: async () => {
      store._onBClaimed();
      await bResume;
      return {};
    },
    dispatch: async (storage, hostId, envelope, { authorizeDispatch }) => {
      const ok = await authorizeDispatch();
      dispatchesB.push({ ok, turnId: envelope.turnId });
      if (ok) await storage.enqueuePendingTurn(hostId, envelope.turnId, envelope);
    },
  });

  await bClaimed;
  const afterBClaim = await store.getWorkOrder(owner.sessionId, triaging.workOrderId);
  const bLeaseUntil = afterBClaim.triageWakeLeaseUntil;
  assert.ok(bLeaseUntil > Date.now(), 'B holds active lease');

  // Resume stale Instance A while B holds the lease
  releaseA();
  await promiseA;

  assert.equal(dispatchesA.filter((d) => d.ok).length, 0, 'stale A must not be authorized to dispatch');
  assert.equal(dispatchesA.length, 0, 'stale A must not invoke dispatch after losing lease');
  const afterAResumed = await store.getWorkOrder(owner.sessionId, triaging.workOrderId);
  assert.equal(afterAResumed.triageWakeLeaseUntil, bLeaseUntil, 'stale A must not clear or overwrite B lease');
  assert.equal(afterAResumed.triageState, 'needs_lead_triage', 'stale A must not close B triage');

  // Now let B finish: B succeeds and commits delivery
  releaseB();
  await promiseB;

  assert.equal(dispatchesB.length, 1);
  assert.equal(dispatchesB[0].ok, true);
  const finalOrder = await store.getWorkOrder(owner.sessionId, triaging.workOrderId);
  assert.equal(finalOrder.triageDeliveredAttempt, 1);
  assert.equal(finalOrder.triageState, 'needs_lead_triage');
});

test('wakeLeadTriage: stale instance hitting failure/denial path after B takeover cannot close B triage', async () => {
  const store = new MemoryStore();
  const owner = await store.createSession({
    sessionId: 'sm_lease_close', hostId: 'host', memberId: 'owner', isSuperMaster: true, agentType: 'copilot-cli',
  });
  const baseOrder = await store.createWorkOrder(owner.sessionId, {
    workOrderId: 'wo_lease_close', status: 'failed', dispatchedBySuperMasterSessionId: owner.sessionId,
  });
  const { workOrder: triaging } = await recordLeadTriage(store, baseOrder, {
    failureKey: 'lease-close-1', reason: 'Failure.',
  });

  let releaseA;
  const aClaimed = new Promise((resolve) => { store._onAClaimed = resolve; });
  const aResume = new Promise((resolve) => { releaseA = resolve; });

  // Stale A returns null context (which normally triggers closeIncompleteLeadTriage)
  const promiseA = wakeLeadTriage({
    store,
    order: triaging,
    authorizeRunner: async () => true,
    buildRunnerContext: async () => {
      store._onAClaimed();
      await aResume;
      return null;
    },
    dispatch: async () => { throw new Error('A must not dispatch'); },
  });

  await aClaimed;
  await store.mutateWorkOrder(owner.sessionId, triaging.workOrderId, () => ({
    patch: { triageWakeLeaseUntil: Date.now() - 1000 },
  }));

  // B takes over and delivers
  let bDispatched = 0;
  await wakeLeadTriage({
    store,
    order: await store.getWorkOrder(owner.sessionId, triaging.workOrderId),
    authorizeRunner: async () => true,
    buildRunnerContext: async () => ({}),
    dispatch: async (storage, hostId, envelope, { authorizeDispatch }) => {
      assert.equal(await authorizeDispatch(), true);
      bDispatched += 1;
      await storage.enqueuePendingTurn(hostId, envelope.turnId, envelope);
    },
  });
  assert.equal(bDispatched, 1);

  // Resume stale A which returns null context -> must NOT close B's active triage to lead_triage_incomplete
  releaseA();
  await promiseA;

  const after = await store.getWorkOrder(owner.sessionId, triaging.workOrderId);
  assert.equal(after.triageState, 'needs_lead_triage', 'stale A must not overwrite B active triageState');
  assert.equal(after.verificationStatus, 'needs_lead_triage', 'stale A must not overwrite B verificationStatus');
  assert.equal(after.triageDeliveredAttempt, 1);
});

async function makeWakeWriteFixture() {
  const store = new MemoryStore();
  const parent = await store.createSession({
    sessionId: 'sm', hostId: 'host', memberId: 'owner', isSuperMaster: true,
  });
  const order = await store.createWorkOrder(parent.sessionId, {
    workOrderId: 'wo', status: 'failed', dispatchedBySuperMasterSessionId: parent.sessionId,
  });
  await recordLeadTriage(store, order, { failureKey: 'wake-write', reason: 'Retry needed.' });
  const read = () => store.getWorkOrder(parent.sessionId, order.workOrderId);
  const wake = async (overrides = {}) => wakeLeadTriage({
    store, order: await read(),
    authorizeRunner: async () => true,
    buildRunnerContext: async () => ({}),
    buildParentContext: async () => null,
    dispatch: async () => assert.fail('Unexpected dispatch'),
    ...overrides,
  });
  const rollParent = async () => {
    const next = await store.createSession({ ...parent, sessionId: 'next', hostId: 'other-host' });
    await store.updateSession(parent.sessionId, { archivedAt: new Date().toISOString(), nextSessionId: next.sessionId });
  };
  return { store, parent, read, wake, rollParent };
}

for (const loss of ['parent rollover', 'parent ACL', 'child ACL', 'child deletion',
  'child deletion during parent authorization', 'expiry during authorization']) {
  test(`lead triage cannot mark a durable delivery after ${loss}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { store, parent, read, wake, rollParent } = await makeWakeWriteFixture();
    let revoked = false;
    let claimed;
    await wake({
      authorizeRunner: async (runner) => {
        if (loss === 'expiry during authorization' && claimed) t.mock.timers.setTime(claimed.triageWakeLeaseUntil);
        if (loss === 'child deletion during parent authorization' && claimed && runner.sessionId === parent.sessionId) {
          await store.deleteSession(claimed.triageWakeSessionId);
        }
        return !revoked || (loss === 'child ACL'
          ? runner.sessionRole !== LEAD_TRIAGE_ROLE : runner.sessionId !== parent.sessionId);
      },
      dispatch: async (store, hostId, envelope, { authorizeDispatch }) => {
        assert.equal(await authorizeDispatch(), true);
        const pending = await store.enqueuePendingTurn(hostId, envelope.turnId, envelope);
        claimed = await read();
        if (loss === 'parent rollover') await rollParent();
        if (loss === 'child deletion') await store.deleteSession(envelope.sessionId);
        if (loss.endsWith('ACL')) revoked = true;
        return pending;
      },
    });
    assert.ok(claimed.triageWakeLeaseToken);
    assert.deepEqual(await read(), claimed, 'neither delivery marking nor cleanup may mutate the work order');
  });
}

for (const loss of ['none', 'expired', 'parent ACL', 'approval boundary']) {
  test(`lead triage failure releases only a live authorized lease (${loss})`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { store, parent, read, wake } = await makeWakeWriteFixture();
    let revoked = false;
    let beforeFailure;
    await assert.rejects(wake({
      authorizeRunner: async () => !revoked,
      dispatch: async () => {
        const lease = await read();
        if (loss === 'expired') t.mock.timers.setTime(lease.triageWakeLeaseUntil);
        if (loss === 'parent ACL') revoked = true;
        if (loss === 'approval boundary') {
          await store.mutateWorkOrder(parent.sessionId, lease.workOrderId, () => ({ patch: { pendingApproval: true } }));
        }
        beforeFailure = await read();
        throw new Error('injected enqueue failure');
      },
    }), /injected enqueue failure/);
    assert.ok(beforeFailure.triageWakeLeaseToken);
    const after = await read();
    if (loss === 'none') {
      assert.equal(after.triageWakeLeaseUntil, 0);
      assert.equal(after.triageWakeLeaseToken, '');
      assert.equal(after.triageState, beforeFailure.triageState);
    } else assert.deepEqual(after, beforeFailure);
  });
}

for (const path of ['missing context', 'dispatch authorization']) {
  test(`lead triage cannot close a handed-off order from ${path}`, async () => {
    const { read, wake, rollParent } = await makeWakeWriteFixture();
    let claimed;
    await wake({
      buildRunnerContext: async () => {
        claimed = await read();
        assert.ok(claimed.triageWakeLeaseToken);
        await rollParent();
        return path === 'missing context' ? null : {};
      },
    });
    assert.deepEqual(await read(), claimed);
  });
}

test('a late wake lease expires at the triage deadline and the next sweep can close it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { read, wake } = await makeWakeWriteFixture();
  const deadline = Date.parse((await read()).lastTriagedAt) + TRIAGE_DEADLINE_MS;
  t.mock.timers.setTime(deadline - 30_000);
  let claimed;
  await wake({
    buildRunnerContext: async () => {
      claimed = await read();
      t.mock.timers.setTime(deadline);
      return {};
    },
  });
  assert.equal(claimed.triageWakeLeaseUntil, deadline);
  assert.deepEqual(await read(), claimed);
  await wake();
  assert.equal((await read()).verificationStatus, 'lead_triage_incomplete');
});

test('revoked parent cannot close a claimed wake, but an unleased denied order still downgrades', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { read, wake } = await makeWakeWriteFixture();
  let allowed = true;
  let claimed;
  const authorizeRunner = async () => allowed;
  await wake({
    authorizeRunner,
    buildRunnerContext: async () => {
      claimed = await read();
      allowed = false;
      return {};
    },
  });
  await wake({ authorizeRunner });
  assert.deepEqual(await read(), claimed, 'even a new sweep must not close another live lease');

  t.mock.timers.setTime(claimed.triageWakeLeaseUntil);
  await wake({ authorizeRunner });
  const closed = await read();
  assert.equal(closed.verificationStatus, 'lead_triage_incomplete');
  assert.equal(closed.verificationAlertPending, false);
  assert.equal(closed.triageWakeLeaseToken, '');
});

test('the authorized parent can close an active wake when only the child loses access', async () => {
  const { wake, read } = await makeWakeWriteFixture();
  await wake({
    authorizeRunner: async (runner) => runner.sessionRole !== LEAD_TRIAGE_ROLE,
  });
  const closed = await read();
  assert.equal(closed.verificationStatus, 'lead_triage_incomplete');
  assert.equal(closed.verificationAlertPending, false);
  assert.equal(closed.triageWakeLeaseToken, '');
});

function makeAzurePendingTurnFixture() {
  const rows = new Map();
  const blobs = new Map();
  let etagSeq = 1;
  const keyOf = (pk, rk) => `${pk}\u0000${rk}`;
  const messagesTable = {
    async getEntity(pk, rk) {
      const row = rows.get(keyOf(pk, rk));
      if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 });
      return structuredClone(row);
    },
    async createEntity(entity) {
      const k = keyOf(entity.partitionKey, entity.rowKey);
      if (rows.has(k)) throw Object.assign(new Error('already exists'), { statusCode: 409 });
      const saved = { ...structuredClone(entity), etag: `W/"${etagSeq++}"` };
      rows.set(k, saved);
      return { etag: saved.etag };
    },
    async updateEntity(entity, _mode, opts = {}) {
      const k = keyOf(entity.partitionKey, entity.rowKey);
      const current = rows.get(k);
      if (!current) throw Object.assign(new Error('not found'), { statusCode: 404 });
      if (opts.etag && opts.etag !== current.etag) {
        throw Object.assign(new Error('etag mismatch'), { statusCode: 412 });
      }
      const saved = { ...structuredClone(entity), etag: `W/"${etagSeq++}"` };
      rows.set(k, saved);
      return { etag: saved.etag };
    },
    async upsertEntity(entity) {
      const k = keyOf(entity.partitionKey, entity.rowKey);
      const saved = { ...structuredClone(entity), etag: `W/"${etagSeq++}"` };
      rows.set(k, saved);
      return { etag: saved.etag };
    },
    async deleteEntity(pk, rk) {
      const k = keyOf(pk, rk);
      if (!rows.delete(k)) throw Object.assign(new Error('not found'), { statusCode: 404 });
    },
    async *listEntities({ queryOptions } = {}) {
      const filter = String(queryOptions?.filter || '');
      const pkMatch = filter.match(/PartitionKey eq '([^']+)'/);
      const targetPk = pkMatch ? pkMatch[1] : '';
      for (const row of rows.values()) {
        if (!targetPk || row.partitionKey === targetPk) yield structuredClone(row);
      }
    },
  };
  const blobContainer = {
    getBlockBlobClient(name) {
      return {
        async uploadData(buf) { blobs.set(name, Buffer.from(buf)); },
        async downloadToBuffer() {
          if (!blobs.has(name)) throw Object.assign(new Error(`blob missing: ${name}`), { statusCode: 404 });
          return Buffer.from(blobs.get(name));
        },
        async deleteIfExists() { return { succeeded: blobs.delete(name) }; },
      };
    },
  };
  const store = Object.assign(Object.create(AzureStorageStore.prototype), {
    messagesTable,
    blobContainer,
    _ensureInit: async () => {},
    getHost: async () => null,
    getSession: async () => null,
  });
  return { store, rows, blobs, messagesTable };
}

test('AzureStorageStore.enqueuePendingTurn: lost response and retry conflict preserve committed overflow blob while cleaning stale orphan blobs', async () => {
  const largePrompt = 'x'.repeat(400 * 1024); // exceeds 12*30KiB table chunks -> forces packed.mode === 'blob'
  const makeEnvelope = (turnId, tag) => ({
    type: 'turn.start',
    sessionId: 'sm_triage_blob',
    turnId,
    payload: { prompt: `${tag}:${largePrompt}` },
  });

  // Sub-case 1: createEntity commits on Azure Table then loses HTTP response (network timeout)
  {
    const { store, blobs, messagesTable } = makeAzurePendingTurnFixture();
    const origCreate = messagesTable.createEntity.bind(messagesTable);
    let injected = false;
    messagesTable.createEntity = async (entity) => {
      await origCreate(entity);
      if (!injected) {
        injected = true;
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      }
    };
    const leaseUntil = Date.now() + 120_000;
    const saved = await store.enqueuePendingTurn('host-a', 't_lost_resp', makeEnvelope('t_lost_resp', 'A'), {
      dispatchLeaseUntil: leaseUntil,
      dispatchLeaseSeq: 1,
      dispatchLeaseToken: 'tok-a',
    });
    assert.ok(saved, 'committed pending row must be recovered after lost response');
    assert.equal(blobs.size, 1, 'committed overflow blob must NOT be deleted after lost response');
    const readBack = await store.getPendingTurn('host-a', 't_lost_resp');
    assert.ok(readBack, 'getPendingTurn must read committed pending row from preserved overflow blob');
    assert.equal(readBack.envelope.payload.prompt, `A:${largePrompt}`);
  }

  // Sub-case 2: createEntity commits then returns 409 retry conflict -> must preserve committed overflow blob
  {
    const { store, blobs, messagesTable } = makeAzurePendingTurnFixture();
    const origCreate = messagesTable.createEntity.bind(messagesTable);
    let injected = false;
    messagesTable.createEntity = async (entity) => {
      await origCreate(entity);
      if (!injected) {
        injected = true;
        throw Object.assign(new Error('retry conflict after lost response'), { statusCode: 409 });
      }
    };
    const leaseUntil = Date.now() + 120_000;
    const saved = await store.enqueuePendingTurn('host-a', 't_retry_409', makeEnvelope('t_retry_409', 'A409'), {
      dispatchLeaseUntil: leaseUntil,
      dispatchLeaseSeq: 1,
      dispatchLeaseToken: 'tok-a409',
    });
    assert.ok(saved, 'matching lease committed before 409 retry must return committed record');
    assert.equal(blobs.size, 1, 'committed overflow blob must survive 409 retry conflict');
    const readBack = await store.getPendingTurn('host-a', 't_retry_409');
    assert.equal(readBack.envelope.payload.prompt, `A409:${largePrompt}`);

    // Sub-case 3: stale lease (seq=1) competing against newer lease (seq=2) cleans only its own orphan blob
    const leaseUntilB = Date.now() + 240_000;
    const savedB = await store.enqueuePendingTurn('host-a', 't_retry_409', makeEnvelope('t_retry_409', 'B'), {
      dispatchLeaseUntil: leaseUntilB,
      dispatchLeaseSeq: 2,
      dispatchLeaseToken: 'tok-b',
    });
    assert.ok(savedB);
    const blobsBeforeStale = blobs.size;
    const staleResult = await store.enqueuePendingTurn('host-a', 't_retry_409', makeEnvelope('t_retry_409', 'STALE'), {
      dispatchLeaseUntil: leaseUntil,
      dispatchLeaseSeq: 1,
      dispatchLeaseToken: 'tok-stale',
    });
    assert.equal(staleResult, null, 'stale lease must be rejected');
    assert.equal(blobs.size, blobsBeforeStale, 'stale lease must clean up its own unreferenced overflow blob');
    const winnerRead = await store.getPendingTurn('host-a', 't_retry_409');
    assert.equal(winnerRead.envelope.payload.prompt, `B:${largePrompt}`, 'winner overflow blob must remain intact');
  }
});

test('AzureStorageStore.enqueuePendingTurn: delayed stale write cannot recreate pending row after replacement is acknowledged', async () => {
  const { store, messagesTable } = makeAzurePendingTurnFixture();
  const origCreate = messagesTable.createEntity.bind(messagesTable);
  let releaseDelayedA;
  let aCreateEntered;
  const aCreateStarted = new Promise((resolve) => { aCreateEntered = resolve; });
  const aCreateGate = new Promise((resolve) => { releaseDelayedA = resolve; });

  // Delay ONLY Instance A's (seq=1) createEntity in flight
  messagesTable.createEntity = async (entity) => {
    if (entity.dispatchLeaseSeq === 1) {
      aCreateEntered();
      await aCreateGate;
    }
    return origCreate(entity);
  };

  const leaseUntilA = Date.now() + 120_000;
  const leaseUntilB = Date.now() + 240_000;
  const envA = { type: 'turn.start', sessionId: 'sm_triage_ack', turnId: 't_ack_fence', payload: { prompt: 'from A' } };
  const envB = { type: 'turn.start', sessionId: 'sm_triage_ack', turnId: 't_ack_fence', payload: { prompt: 'from B' } };

  // Instance A reads 404 and sends createEntity, which is delayed in flight
  const promiseA = store.enqueuePendingTurn('host-a', 't_ack_fence', envA, {
    dispatchLeaseUntil: leaseUntilA,
    dispatchLeaseSeq: 1,
    dispatchLeaseToken: 'tok-a',
  });
  await aCreateStarted;

  // Instance B takes over (seq=2), commits its pending row, and the host acknowledges it
  const savedB = await store.enqueuePendingTurn('host-a', 't_ack_fence', envB, {
    dispatchLeaseUntil: leaseUntilB,
    dispatchLeaseSeq: 2,
    dispatchLeaseToken: 'tok-b',
  });
  assert.ok(savedB, 'replacement B must commit its pending row');
  assert.equal(await store.ackPendingTurn('host-a', 't_ack_fence'), true, 'host acks B pending row');
  assert.equal(await store.getPendingTurn('host-a', 't_ack_fence'), null, 'acked row must not appear in getPendingTurn');
  assert.deepEqual(await store.listPendingTurns('host-a'), [], 'acked row tombstone must not appear in listPendingTurns');

  // Now release Instance A's delayed createEntity -> must hit 409 against tombstone and NOT recreate row
  releaseDelayedA();
  const resA = await promiseA;
  assert.equal(resA, null, 'delayed stale write must be rejected after replacement is acknowledged');
  assert.equal(await store.getPendingTurn('host-a', 't_ack_fence'), null, 'delayed write must NOT recreate pending row');
  assert.deepEqual(await store.listPendingTurns('host-a'), [], 'listPendingTurns must remain empty after delayed write');
});
