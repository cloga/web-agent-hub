'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { LEAD_TRIAGE, LEAD_TRIAGE_ROLE, hasAutonomyExhaustionSignal, parseUnresolvedTriage, planLeadTriage, recordLeadTriage,
  wakeLeadTriage, canAccessLeadTriage, isSingleHostInfraFailure, HOST_INFRA_RECOVERY } = require('../src/lib/leadTriage');
const { classifyWorkOrder, countWorkOrderBuckets } = require('../src/lib/workOrderInbox');
const { MemoryStore, AzureStorageStore } = require('../src/lib/store');
const { canAccessContinuation } = require('../src/lib/workOrderContinuation');

test('single-host GitHub push and profile blockers use host recovery, not generic triage', () => {
  const orderFor = (record) => ({ status: 'blocked', targetHostIds: ['worker'],
    nodes: { worker: { status: 'blocked', ...record } } });
  const report = '[WORK_ORDER_BLOCKED]\nLocal verification passed and a commit exists.\n';
  for (const record of [
    { resultPreview: `${report}git push failed: GitHub profile returned HTTP 401.` },
    { resultPreview: `${report}The selected profile is github_unauthorized.` },
    { error: `${report}Host push probe: github_profile_not_authenticated.` },
    { error: `${report}GitHub profile authentication failed.` },
    { resultPreview: `${report}身份校验失败：HTTP 401。` },
    { error: 'fatal: git push failed with HTTP 401' },
    { error: 'git push: The requested URL returned error: 401' },
  ]) {
    const order = orderFor(record);
    assert.equal(isSingleHostInfraFailure(order), true, JSON.stringify(record));
    const patch = planLeadTriage(order, { failureKey: 'execution', reason: 'Execution blocked.' });
    assert.equal(patch.triageAttempts, 0);
    assert.equal(patch.hostRestartRecoveryAttempts, 1);
    assert.equal(patch.triageHistory[0].recoveryKind, HOST_INFRA_RECOVERY);
  }
  for (const record of [
    { resultPreview: 'Tests pass: git push should return HTTP 401 for a revoked profile.' },
    { resultPreview: `${report}Tests assert GitHub profile returns HTTP 401.\nBlocked by missing deployment approval.` },
    { resultPreview: `${report}GitHub profile is ready. Our app endpoint returned HTTP 401.` },
    { resultPreview: `${report}Our app endpoint returned HTTP 401.` },
    { error: 'Unit test expected HTTP 401, received HTTP 200.' },
  ]) assert.equal(isSingleHostInfraFailure(orderFor(record)), false, JSON.stringify(record));
  const blocked = orderFor({ resultPreview: `${report}git push failed with HTTP 401` });
  assert.equal(isSingleHostInfraFailure({ ...blocked, targetHostIds: ['worker', 'other'] }), false);
  assert.equal(isSingleHostInfraFailure({ ...blocked, status: 'running' }), false);
});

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
        assert.equal(context.objective, order.prompt.replace('synthetic-secret', '[redacted]'));
        assert.deepEqual(context.acceptanceCriteria, order.acceptanceCriteria.map((criterion) => (
          criterion.replace('synthetic-secret', '[redacted]')
        )));
        assert.deepEqual(context.latestNodeDeliveries, [{ hostId: 'worker', status: 'blocked',
          resultPreview: 'r'.repeat(600), error: 'e'.repeat(400), latestAppendPreview: 'a'.repeat(600) }]);
        assert.deepEqual(context.latestAppend, { appendId: 'last', content: 'c'.repeat(510) });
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
    acceptanceCriteria: [],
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
    title: 'Lease handover test', prompt: 'Original objective', acceptanceCriteria: [],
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
    prompt: 'Original objective', acceptanceCriteria: [],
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
    async deleteEntity(pk, rk, { etag } = {}) {
      const k = keyOf(pk, rk);
      if (etag && rows.get(k)?.etag !== etag) throw Object.assign(new Error('etag mismatch'), { statusCode: 412 });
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

test('AzureStorageStore renews an expired unacknowledged same-fence summary without replacing a live turn or ACK', async (t) => {
  const { store, messagesTable } = makeAzurePendingTurnFixture();
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const hostId = 'host-a';
  const turnId = 't_room_summary';
  const fence = { dispatchLeaseSeq: 1, dispatchLeaseToken: turnId };
  const enqueue = (prompt) => store.enqueuePendingTurn(hostId, turnId, {
    type: 'turn.start', sessionId: 'room_summary', turnId, payload: { prompt, isRoomLead: true },
  }, fence);
  const first = await enqueue('original');
  assert.deepEqual(await enqueue('do not replace'), first);
  t.mock.timers.setTime(now + 15 * 60_000 + 1);
  assert.equal(await store.getPendingTurn(hostId, turnId), null);
  let renewed;
  const deleteExpired = messagesTable.deleteEntity.bind(messagesTable);
  t.mock.method(messagesTable, 'deleteEntity', async (...args) => {
    // Another sweep renews the row after polling read the expired version.
    renewed = await enqueue('reconstructed');
    return deleteExpired(...args);
  });
  const writes = t.mock.method(messagesTable, 'updateEntity');
  assert.deepEqual(await store.listPendingTurns(hostId), []);
  assert.equal(renewed?.envelope.payload.prompt, 'reconstructed');
  assert.ok(writes.mock.calls[0].arguments[2].etag, 'takeover must compare the existing ETag');
  assert.deepEqual(await store.getPendingTurn(hostId, turnId), renewed);
  assert.equal(await store.ackPendingTurn(hostId, turnId), true);
  assert.equal(await enqueue('do not requeue'), null);
  assert.equal(await store.getPendingTurn(hostId, turnId), null);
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

test('LEAD_TRIAGE_ROLE completion clears queueActiveTurns across all paths and heals archived zombie sessions in one heartbeat', async () => {
  const { handleAppendMessage } = require('../src/functions/sessions');
  const { recoverHostQueues } = require('../src/functions/sessionQueue');
  const store = new MemoryStore();
  await store.createSession({ sessionId: 'sm_parent', hostId: 'host-a', memberId: 'owner', isSuperMaster: true });
  const now = new Date().toISOString();

  // Case 1: Fresh triage turn ending with unresolved decision settles queueActiveTurns immediately
  const order1 = await store.createWorkOrder('sm_parent', {
    workOrderId: 'wo_triage_settle_1',
    roomId: 'sm_parent',
    title: 'Triage Settle Unresolved',
    status: 'failed',
    triageState: LEAD_TRIAGE,
    verificationStatus: LEAD_TRIAGE,
    triageWakeSessionId: 'sm_triage_settle_1',
    triageAttempts: 1,
    maxTriageAttempts: 2,
    triageHistory: [{ roomId: 'sm_parent', workOrderId: 'wo_triage_settle_1', failureKey: 'fk1', reason: 'r1', at: now }],
  });
  await store.createSession({
    sessionId: 'sm_triage_settle_1',
    hostId: 'host-a',
    memberId: 'owner',
    isSuperMaster: true,
    sessionRole: LEAD_TRIAGE_ROLE,
    hidden: true,
    targetWorkOrderRoomId: order1.roomId,
    targetWorkOrderId: order1.workOrderId,
  });
  await store.updateSession('sm_triage_settle_1', {
    queueActiveTurns: { t_sm_triage_settle_1: { hostId: 'host-a', createdAt: now, deliveredAt: now } },
  });
  const res1 = await handleAppendMessage({
    params: { sessionId: 'sm_triage_settle_1' },
    json: async () => ({
      turnId: 't_sm_triage_settle_1',
      role: 'assistant',
      content: '排查完成，无法自动恢复。',
      triageDecision: {
        action: 'unresolved',
        attemptedHostIds: ['host-a'],
        checkedControlPlanes: ['directory'],
        whyNotSelfHealable: '已核查全部候选节点与目录，唯一执行节点需交互式登录，授权范围内无法自动恢复。',
      },
    }),
  }, { authenticatedHost: { hostId: 'host-a' }, store });
  assert.equal(res1.status, 201);
  const s1After = await store.getSession('sm_triage_settle_1');
  assert.deepEqual(s1After.queueActiveTurns, {}, 'unresolved triage return must clear queueActiveTurns');
  assert.ok(s1After.archivedAt, 'unresolved triage session is archived');

  // Case 2: Reassign early-return path ALSO clears queueActiveTurns
  const order2 = await store.createWorkOrder('sm_parent', {
    workOrderId: 'wo_triage_settle_2',
    roomId: 'sm_parent',
    title: 'Triage Settle Reassign',
    status: 'failed',
    triageState: LEAD_TRIAGE,
    verificationStatus: LEAD_TRIAGE,
    triageWakeSessionId: 'sm_triage_settle_2',
    triageAttempts: 1,
    maxTriageAttempts: 2,
    triageHistory: [{ roomId: 'sm_parent', workOrderId: 'wo_triage_settle_2', failureKey: 'fk2', reason: 'r2', at: now }],
  });
  await store.createSession({
    sessionId: 'sm_triage_settle_2',
    hostId: 'host-a',
    memberId: 'owner',
    isSuperMaster: true,
    sessionRole: LEAD_TRIAGE_ROLE,
    hidden: true,
    targetWorkOrderRoomId: order2.roomId,
    targetWorkOrderId: order2.workOrderId,
  });
  await store.updateSession('sm_triage_settle_2', {
    queueActiveTurns: { t_sm_triage_settle_2: { hostId: 'host-a', createdAt: now, deliveredAt: now } },
  });
  const res2 = await handleAppendMessage({
    params: { sessionId: 'sm_triage_settle_2' },
    json: async () => ({
      turnId: 't_sm_triage_settle_2',
      role: 'assistant',
      content: '改派健康节点。',
      triageDecision: { action: 'reassign', reason: 'worker degraded' },
    }),
  }, { authenticatedHost: { hostId: 'host-a' }, store });
  assert.equal(res2.status, 201);
  assert.deepEqual((await store.getSession('sm_triage_settle_2')).queueActiveTurns, {}, 'reassign early return must clear queueActiveTurns');

  // Case 2b: triageRecoverySessionId early-return path ALSO clears queueActiveTurns
  const order2b = await store.createWorkOrder('sm_parent', {
    workOrderId: 'wo_triage_settle_2b',
    roomId: 'sm_parent',
    title: 'Triage Settle Recovery Session',
    status: 'failed',
    triageState: LEAD_TRIAGE,
    verificationStatus: LEAD_TRIAGE,
    triageWakeSessionId: 'sm_triage_settle_2b',
    triageRecoverySessionId: 'sm_triage_settle_2b',
    triageAttempts: 1,
    maxTriageAttempts: 2,
    triageHistory: [{ roomId: 'sm_parent', workOrderId: 'wo_triage_settle_2b', failureKey: 'fk2b', reason: 'r2b', at: now }],
  });
  await store.createSession({
    sessionId: 'sm_triage_settle_2b',
    hostId: 'host-a',
    memberId: 'owner',
    isSuperMaster: true,
    sessionRole: LEAD_TRIAGE_ROLE,
    hidden: true,
    targetWorkOrderRoomId: order2b.roomId,
    targetWorkOrderId: order2b.workOrderId,
  });
  await store.updateSession('sm_triage_settle_2b', {
    queueActiveTurns: { t_sm_triage_settle_2b: { hostId: 'host-a', createdAt: now, deliveredAt: now } },
  });
  const res2b = await handleAppendMessage({
    params: { sessionId: 'sm_triage_settle_2b' },
    json: async () => ({
      turnId: 't_sm_triage_settle_2b',
      role: 'assistant',
      content: '已改派并等待续跑。',
    }),
  }, { authenticatedHost: { hostId: 'host-a' }, store });
  assert.equal(res2b.status, 201);
  assert.deepEqual((await store.getSession('sm_triage_settle_2b')).queueActiveTurns, {}, 'triageRecoverySessionId early return must clear queueActiveTurns');

  // Case 3: Pre-existing archived zombie sm_triage_* session with persisted receipt drains in ONE heartbeat and stays quiet
  const archivedAt = '2026-12-14T02:49:18.067Z';
  await store.createSession({
    sessionId: 'sm_triage_zombie_legacy',
    hostId: 'host-a',
    memberId: 'owner',
    isSuperMaster: true,
    sessionRole: LEAD_TRIAGE_ROLE,
    hidden: true,
    targetWorkOrderRoomId: 'sm_parent',
    targetWorkOrderId: 'wo_deleted_old',
  });
  await store.appendMessage('sm_triage_zombie_legacy', {
    messageId: 'm_zombie_done',
    turnId: 't_sm_triage_zombie_legacy',
    role: 'assistant',
    content: '(已完成)',
    createdAt: archivedAt,
  });
  await store.updateSession('sm_triage_zombie_legacy', {
    archivedAt,
    queueActiveTurns: { t_sm_triage_zombie_legacy: { hostId: 'host-a', createdAt: archivedAt, deliveredAt: archivedAt } },
  });

  await recoverHostQueues(store, 'host-a', { idle: true });
  const healed = await store.getSession('sm_triage_zombie_legacy');
  assert.deepEqual(healed.queueActiveTurns, {}, 'one heartbeat must clear legacy archived zombie queueActiveTurns');
  assert.equal(healed.archivedAt, archivedAt, 'must preserve original archivedAt without redundant overwrite');

  // Second heartbeat must NOT touch the healed zombie session at all
  let zombieMessageScans = 0;
  const origListMessages = store.listMessages.bind(store);
  store.listMessages = async (sid, ...args) => {
    if (sid === 'sm_triage_zombie_legacy') zombieMessageScans += 1;
    return origListMessages(sid, ...args);
  };
  await recoverHostQueues(store, 'host-a', { idle: true });
  assert.equal(zombieMessageScans, 0, 'subsequent heartbeats must skip healed zombie triage session');
});
