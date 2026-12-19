'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === '@azure/functions') {
    return { app: { http() {}, timer() {} } };
  }
  return origLoad.apply(this, arguments);
};
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { handleWatchBatches } = require('../src/functions/watchBatches');
const { handleNegotiate, handlePubsubCommand } = require('../src/functions/pubsub');
const { filterQueuePendingTurns, handleSessionQueue } = require('../src/functions/sessionQueue');
const { sessionGroup } = require('../src/lib/protocol');
const { createWatchBatch, reconcileWatchBatch } = require('../src/lib/watchBatch');
const { AUTO_WAKE_HIGH_RISK_MODEL, FOLLOWUP_BATCH_WINDOW_MS, flushCoalescedFollowupBatches } = require('../src/lib/workOrderFollowupBatch');
const {
  handleCreateWorkOrder,
  handleCreateShare,
  handleGetWorkOrderFollowup,
  handleListMessages,
  handleListSessions,
  handleReadMessagePage,
  handleUpsertWorkOrderFollowup,
  handleCancelWorkOrderFollowup,
  handleStopWorkOrder,
  handleAppendMessage,
  handleVerifyWorkOrder,
  reconcileAllExpiredRoomBatches,
} = require('../src/functions/sessions');
const {
  FOLLOWUP_STATUSES,
  FOLLOWUP_MESSAGE_KIND,
  FOLLOWUP_MISSED_CHECK_MS,
  MAX_FOLLOWUP_WAKE_ATTEMPTS,
  normalizeFollowupSpec,
  hasTrustedPrMergedEvidence,
  registerWorkOrderFollowup,
  cancelWorkOrderFollowup,
  disposeWorkOrderFollowup,
  markFollowupWakePending,
  wakeWorkOrderFollowup,
  authorizeFollowupWake,
  reconcileFollowupTurnCompleted,
  reconcileWorkOrderFollowup,
  resolveFollowupOwnerSession,
  summarizeFollowupHook,
} = require('../src/lib/workOrderFollowup');
const { LEAD_TRIAGE, LEAD_TRIAGE_INCOMPLETE } = require('../src/lib/leadTriage');

test('quiet follow-up assistant receipts are durable but do not replace the chat preview', async () => {
  const { store, sm } = await seedFixture();
  await store.appendMessage(sm.sessionId, { role: 'user', content: 'Keep this preview' });
  const source = await store.appendMessage(sm.sessionId, {
    role: 'system', hidden: true, superMasterVerificationMeta: {
      kind: FOLLOWUP_MESSAGE_KIND, quietPolicy: { hidden: true, redDotAllowed: false },
    },
  });
  const turnId = 't_followup_batch_quiet_receipt';
  await store.updateSession(sm.sessionId, { superMasterActiveTurns: {
    [turnId]: { hostId: sm.hostId, sourceMessageId: source.messageId, runnerEpoch: 1 },
  } });
  const result = await handleAppendMessage({
    params: { sessionId: sm.sessionId },
    json: async () => ({ turnId, role: 'assistant', content: 'Internal reconciliation only' }),
  }, { authenticatedHost: { hostId: sm.hostId }, store });
  assert.equal(result.status, 201);
  assert.equal(result.jsonBody.message.hidden, true);
  assert.equal((await store.getMessage(sm.sessionId, result.jsonBody.message.messageId)).hidden, true);
  assert.equal((await store.getSession(sm.sessionId)).lastMessagePreview, 'Keep this preview');
});

test('WatchBatch HTTP lifecycle enforces owner and live target access without blocking cancellation after revocation', async (t) => {
  const { store, sm, order } = await seedFixture();
  const members = [
    { memberId: 'owner', role: 'member', allowedHosts: [sm.hostId, 'host_worker'] },
    { memberId: 'other', role: 'owner' },
  ];
  for (const [key, value] of Object.entries({
    HUB_SESSION_SECRET: 'test-watch-batch-secret-1234567890',
    HUB_MEMBERS_JSON: JSON.stringify(members),
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const request = (method, { batchId, body, memberId = 'owner' } = {}) => handleWatchBatches({
    method, params: { sessionId: sm.sessionId, batchId }, query: new URLSearchParams(),
    headers: new Headers({ cookie: buildSessionCookie(signSessionToken(memberId), { secure: false }).split(';')[0] }),
    json: async () => body,
  }, store);
  const create = () => request('POST', { body: { title: 'Release', targetState: 'verified',
    items: [{ roomId: sm.sessionId, workOrderId: order.workOrderId }] } });
  const first = await create();
  assert.equal(first.status, 201);
  const batchId = first.jsonBody.batch.batchId;
  assert.equal((await request('GET', { batchId })).status, 200);
  assert.equal((await request('GET')).jsonBody.batches[0].itemCount, 1);
  assert.equal((await request('GET', { batchId, memberId: 'other' })).status, 403);
  const second = await create();
  const disposed = await request('PATCH', { batchId: second.jsonBody.batch.batchId, body: { action: 'dispose' } });
  assert.equal(disposed.jsonBody.batch.wakeStatus, 'disposed');

  members[0].allowedHosts = [sm.hostId];
  process.env.HUB_MEMBERS_JSON = JSON.stringify(members);
  assert.equal((await create()).status, 403);
  assert.equal((await request('GET', { batchId })).status, 403);
  const cancelled = await request('DELETE', { batchId });
  assert.equal(cancelled.jsonBody.batch.status, 'cancelled');
  assert.equal(Object.hasOwn(cancelled.jsonBody.batch, 'items'), false);
});

test('WatchBatch assistant receipts on the interactive HTTP route respect current target access', async (t) => {
  const member = { memberId: 'owner', role: 'member', allowedHosts: ['host_sm', 'host_worker'] };
  const previous = process.env.HUB_MEMBERS_JSON;
  t.after(() => {
    if (previous === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = previous;
  });
  for (const revoked of [false, true]) await t.test(revoked ? 'revoked target' : 'authorized target', async () => {
    process.env.HUB_MEMBERS_JSON = JSON.stringify([member]);
    const { store, sm, order } = await seedFixture();
    await store.appendMessage(sm.sessionId, { role: 'user', content: 'Interactive preview' });
    const nodeMap = new Map();
    const batch = await createWatchBatch(store, sm, member, {
      title: 'Release', targetState: 'verified', items: [{ roomId: sm.sessionId, workOrderId: order.workOrderId }],
    }, nodeMap);
    await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({ patch: { status: 'completed', verificationStatus: 'verified' } }));
    const sent = [];
    await reconcileWatchBatch(store, batch, { nowMs: Date.now(), nodeMap, dispatch: makeFakeDispatch(store, sent) });
    assert.equal(sent.length, 1);
    const { turnId } = sent[0].envelope;
    if (revoked) process.env.HUB_MEMBERS_JSON = JSON.stringify([{ ...member, allowedHosts: [sm.hostId] }]);
    const postReceipt = () => handleAppendMessage({
      params: { sessionId: sm.sessionId },
      json: async () => ({ turnId, role: 'assistant', content: 'Release is verified', externalSessionId: 'isolated' }),
    }, { authenticatedHost: { hostId: sm.hostId }, store });
    const first = await postReceipt();
    assert.equal(first.status, 201);
    assert.equal(first.jsonBody.message.hidden === true, revoked);
    assert.equal((await postReceipt()).jsonBody.message.messageId, first.jsonBody.message.messageId);
    assert.equal((await store.getWatchBatchSet(sm.sessionId)).batches[0].status, revoked ? 'active' : 'completed');
    const current = await store.getSession(sm.sessionId);
    assert.equal(current.lastMessagePreview, revoked ? 'Interactive preview' : 'Release is verified');
    assert.notEqual(current.nativeContextSessionId, 'isolated');
  });
});

test('routed follow-up HTTP actions keep durable ownership and do not expose the runner session', async (t) => {
  const { store, sm, order } = await seedFixture();
  for (const [key, value] of Object.entries({
    HUB_SESSION_SECRET: 'test-routed-followup-secret-1234567890',
    HUB_MEMBERS_JSON: JSON.stringify([{ memberId: 'owner', role: 'owner', workspaceKey: 'owner' }]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({ host_routed: 'test-routed-host-token' }),
    WEB_PUBSUB_CONNECTION_STRING: 'Endpoint=https://unit.test;AccessKey=test-only',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  const nowMs = Date.now();
  const repo = 'cloga/web-agent-hub';
  await store.upsertHost({ hostId: sm.hostId, adapterType: 'copilot-cli', lastSeenAt: new Date(nowMs).toISOString() });
  await store.upsertHost({ hostId: 'host_routed', adapterType: 'copilot-cli', modelsSource: 'live',
    controlPlane: { sdkAvailable: true }, models: [AUTO_WAKE_HIGH_RISK_MODEL], lastSeenAt: new Date(nowMs).toISOString() });
  await store.upsertHost({ hostId: 'host_worker', adapterType: 'dsh', capabilities: { github: true, scopedTools: true },
    lastSeenAt: new Date(nowMs).toISOString(), workspaceTree: [
      { workspaceId: 'ws_1', title: 'hub', path: '/tmp/hub', git: { repo, pushHealth: 'healthy', canCreatePr: true, canGitPush: true } },
    ] });
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({ patch: {
    status: 'completed', verificationStatus: 'verified', verificationAttempts: 1,
  } }));
  const originalSpec = { precondition: { kind: 'verified' }, nextGoal: 'Run bounded follow-up', wakeOnTerminal: true };
  await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    ...originalSpec, ownerMemberId: sm.memberId, ownerSuperMasterSessionId: sm.sessionId, nowMs: nowMs - FOLLOWUP_BATCH_WINDOW_MS,
  });
  const sent = [];
  await flushCoalescedFollowupBatches({
    store, nowMs, orders: [await store.getWorkOrder(sm.sessionId, order.workOrderId)],
    authorizeRunner: async () => true,
    buildRunnerContext: async () => ({ member: { memberId: sm.memberId, role: 'owner' }, policy: {} }),
    dispatch: makeFakeDispatch(store, sent),
  });
  assert.equal(sent.length, 1);
  const { envelope } = sent[0];
  const runnerId = envelope.sessionId;
  assert.notEqual(runnerId, sm.sessionId);
  const hostHeaders = new Headers({ 'x-hub-host-id': 'host_routed', 'x-hub-host-token': 'test-routed-host-token' });
  const memberHeaders = new Headers({ cookie: buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0] });
  const request = (sessionId, body, { workOrderId, headers = hostHeaders, search = '' } = {}) => ({
    url: `http://localhost/api/sessions/${sessionId}${search}`, params: { sessionId, workOrderId },
    headers, query: new URLSearchParams(search), json: async () => body ?? {},
  });
  const bound = { superMasterSessionId: runnerId, sourceMessageId: envelope.payload.sourceMessageId };
  const dispatch = { ...bound, targetHostId: 'host_worker', projectRepo: repo,
    prompt: 'Continue the bound work order', executionMode: 'readonly', followup: { nextGoal: 'Check C after B' },
    followupOf: { workOrderId: order.workOrderId } };

  await t.test('polling rechecks host health and capability before exposing an already queued wake', async (t) => {
    const pending = await store.getPendingTurn('host_routed', envelope.turnId);
    const poll = () => filterQueuePendingTurns(store, [pending]);
    const runner = await store.getSession(runnerId);
    const source = await store.getMessage(runnerId, bound.sourceMessageId);
    const authorize = () => authorizeFollowupWake(store, runner, { memberId: 'owner', role: 'owner' },
      new Map(), source, envelope.turnId);
    const eligible = { hostId: 'host_routed', adapterType: 'copilot-cli', status: 'idle',
      controlPlane: { sdkAvailable: true } };
    for (const [name, overrides] of [
      ['DSH adapter', { adapterType: 'dsh' }],
      ['SDK unavailable', { controlPlane: { sdkAvailable: false } }],
      ['SDK unconfirmed', { controlPlane: {} }],
      ['read-only disabled', { controlPlane: { sdkAvailable: true, readonlyCapable: false } }],
      ['unhealthy status', { status: 'error' }],
    ]) await t.test(name, async (t) => {
      t.after(() => store.upsertHost(eligible));
      assert.equal(await authorize(), true);
      assert.equal((await poll()).length, 1);
      await store.upsertHost({ ...eligible, ...overrides });
      assert.equal(await authorize(), false);
      assert.equal((await poll()).length, 0);
    });
  });

  await t.test('member session listings and direct history omit the hidden runner', async () => {
    const list = await handleListSessions(request('', null, { headers: memberHeaders, search: '?includeVerifierSessions=1' }));
    assert.equal(list.status, 200);
    assert.ok(list.jsonBody.sessions.some((session) => session.sessionId === sm.sessionId));
    assert.ok(!list.jsonBody.sessions.some((session) => session.sessionId === runnerId));
    assert.equal((await handleListMessages(request(runnerId, null, { headers: memberHeaders }))).status, 404);
  });

  await t.test('member subscriptions, commands and sharing cannot expose the runner', async () => {
    const grant = (id) => `webpubsub.joinLeaveGroup.${sessionGroup(id)}`;
    for (const [selection, expectedOwnerGrant] of [[{}, true], [{ sessionId: runnerId }, false]]) {
      const { jsonBody } = await handleNegotiate(request('', selection, { headers: memberHeaders }));
      const token = new URL(jsonBody.url).searchParams.get('access_token');
      const { role } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
      assert.equal(role.includes(grant(sm.sessionId)), expectedOwnerGrant);
      assert.ok(!role.includes(grant(runnerId)));
    }
    const command = { type: 'turn.cancel', hostId: 'host_routed', sessionId: runnerId, turnId: envelope.turnId };
    assert.equal((await handlePubsubCommand(request(runnerId, command, { headers: memberHeaders }))).status, 404);
    assert.equal((await handleCreateShare(request(runnerId, null, { headers: memberHeaders }))).status, 404);
    assert.equal((await handleSessionQueue(request(runnerId, null, { headers: memberHeaders }), { operation: 'GET' })).status, 404);
    const messagePage = request(runnerId, null, { headers: memberHeaders });
    messagePage.params.messageId = bound.sourceMessageId;
    assert.equal((await handleReadMessagePage(messagePage)).status, 404);
    messagePage.headers = hostHeaders;
    assert.equal((await handleReadMessagePage(messagePage)).status, 200);
  });

  await t.test('only the current bound work order and durable destination are authorized', async () => {
    const unrelated = await store.createSession({ sessionId: 'sm_unrelated', memberId: 'owner', hostId: sm.hostId, isSuperMaster: true });
    for (const [destination, patch] of [
      [unrelated.sessionId, { followupOf: { roomId: sm.sessionId, workOrderId: order.workOrderId } }],
      [runnerId, { followupOf: { workOrderId: 'wo_unrelated' } }],
      [runnerId, { explicitApproval: true }],
    ]) {
      const denied = await handleCreateWorkOrder(request(destination, { ...dispatch, ...patch }));
      assert.equal(denied.jsonBody.code, 'FOLLOWUP_WAKE_SCOPE_DENIED');
    }
  });

  await t.test('an in-flight write cannot act on a newer wake lease', async () => {
    const originalMutate = store.mutateWorkOrder.bind(store);
    const { followupHook } = await store.getWorkOrder(sm.sessionId, order.workOrderId);
    for (const [handler, body] of [
      [handleCancelWorkOrderFollowup, bound],
      [handleVerifyWorkOrder, { ...bound, verdict: 'in_progress', evidence: 'Checkpoint' }],
    ]) {
      store.mutateWorkOrder = async (roomId, workOrderId, mutate) => {
        assert.equal(roomId, sm.sessionId);
        assert.equal(workOrderId, order.workOrderId);
        await originalMutate(roomId, workOrderId, () => ({
          patch: { followupHook: { ...followupHook, wakeLeaseSeq: followupHook.wakeLeaseSeq + 1 } },
        }));
        return originalMutate(roomId, workOrderId, mutate);
      };
      try {
        const result = await handler(request(sm.sessionId, body, { workOrderId: order.workOrderId }));
        assert.equal(result.status, 409);
        assert.equal(result.jsonBody.code, 'FOLLOWUP_REPLACED');
        const current = await store.getWorkOrder(sm.sessionId, order.workOrderId);
        assert.equal(current.followupHook.wakeLeaseSeq, followupHook.wakeLeaseSeq + 1);
        assert.equal(current.followupHook.status, followupHook.status);
      } finally {
        store.mutateWorkOrder = originalMutate;
        await originalMutate(sm.sessionId, order.workOrderId, () => ({ patch: { followupHook } }));
      }
    }
  });

  await t.test('default successor and renewed follow-up belong to the interactive owner after archival', async () => {
    const updated = await handleUpsertWorkOrderFollowup(request(sm.sessionId, { ...originalSpec, ...bound, replace: true }, { workOrderId: order.workOrderId }));
    assert.ok([200, 201].includes(updated.status), JSON.stringify(updated.jsonBody));
    assert.equal(updated.jsonBody.followup.ownerSuperMasterSessionId, sm.sessionId);
    const created = await handleCreateWorkOrder(request(runnerId, dispatch));
    assert.equal(created.status, 201, JSON.stringify(created.jsonBody));
    const successor = created.jsonBody.workOrder;
    assert.equal(successor.roomId, sm.sessionId);
    assert.equal(successor.dispatchedBySuperMasterSessionId, sm.sessionId);
    const saved = await store.getWorkOrder(sm.sessionId, successor.workOrderId);
    assert.equal(saved.followupHook.ownerSuperMasterSessionId, sm.sessionId);
    await store.updateSession(runnerId, { archivedAt: new Date().toISOString() });
    assert.equal((await resolveFollowupOwnerSession(store, saved)).sessionId, sm.sessionId);
    assert.equal((await handleCreateWorkOrder(request(runnerId, dispatch))).jsonBody.code, 'FOLLOWUP_WAKE_SCOPE_DENIED');
  });
});

async function seedFixture() {
  const store = new MemoryStore();
  const sm = await store.createSession({
    sessionId: 'sm_lead_1',
    hostId: 'host_sm',
    memberId: 'owner',
    isSuperMaster: true,
    agentType: 'copilot',
    title: 'Super Master',
  });
  const order = await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_a_1',
    roomId: sm.sessionId,
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: sm.sessionId,
    status: 'running',
    verificationStatus: 'pending_delivery',
    title: 'Work Order A',
    prompt: 'Implement A and open PR #42',
    targetHostIds: ['host_worker'],
    configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
    nodes: { host_worker: { hostId: 'host_worker', status: 'running' } },
    createdBy: { memberId: 'owner', displayName: 'Owner', role: 'owner' },
  });
  return { store, sm, order };
}

function makeFakeDispatch(store, dispatchedEnvelopes = []) {
  return async (s, hostId, envelope, opts = {}) => {
    if (opts.authorizeDispatch && !(await opts.authorizeDispatch())) {
      return { delivered: false, reason: 'unauthorized' };
    }

    const pending = await s.enqueuePendingTurn(hostId, envelope.turnId, envelope);
    if (opts.beforeSend) {
      const ok = await opts.beforeSend();
      if (ok === false) return { delivered: false, reason: 'before_send_aborted' };
    }
    dispatchedEnvelopes.push({ hostId, envelope, pending });
    return { delivered: true, pending };
  };
}

function makeRunnerContext(sm) {
  return async () => ({
    member: { memberId: sm.memberId, displayName: 'Owner', role: 'owner' },
    policy: { localEditPolicy: 'orchestrate_only' },
    superMasterSystemPrompt: '[Super Master]',
    handoverContext: '',
  });
}

test('a follow-up waits for the full human activity window without spending a wake attempt', async (t) => {
  const key = 'HUB_BACKGROUND_WAKE_HUMAN_COOLDOWN_MS';
  const previous = process.env[key];
  delete process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const { store, sm, order } = await seedFixture();
  const nowMs = Date.now();
  await store.updateSession(sm.sessionId, { lastHumanActivityAt: new Date(nowMs - 44999).toISOString() });
  await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'verified' }, nextGoal: 'Report completion',
    ownerMemberId: 'owner', ownerSuperMasterSessionId: sm.sessionId,
  });
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({
    patch: { status: 'completed', verificationStatus: 'verified', verificationRunId: 'vr_cooldown' },
  }));
  const marked = await markFollowupWakePending(store, sm.sessionId, order.workOrderId, {
    trigger: 'verified', eventKey: 'cooldown',
  });
  assert.equal(marked.triggered, true);
  const dispatched = [];
  const wake = (at) => wakeWorkOrderFollowup({
    store, order: marked.workOrder, nowMs: at,
    dispatch: makeFakeDispatch(store, dispatched),
    authorizeRunner: async () => true,
    buildRunnerContext: makeRunnerContext(sm),
  });
  const deferred = await wake(nowMs);
  assert.equal(deferred.followupHook.wakeAttempts, 0);
  assert.equal(dispatched.length, 0);
  const enqueued = await wake(nowMs + 1);
  assert.equal(enqueued.followupHook.status, FOLLOWUP_STATUSES.ENQUEUED);
  assert.equal(dispatched.length, 1);
});

test('a real L3 follow-up bypasses the human cooldown but not the existing busy guard', async () => {
  const { deferBackgroundWakeForHuman, isUrgentFollowupTrigger } = require('../src/lib/backgroundWakePriority');
  const nowMs = Date.now();
  const session = { lastHumanActivityAt: new Date(nowMs).toISOString() };
  const urgent = isUrgentFollowupTrigger({ pendingHumanApproval: true, followupHook: {} });
  assert.equal(deferBackgroundWakeForHuman(session, { nowMs, urgent }), false);
  assert.equal(deferBackgroundWakeForHuman({ ...session, queuedTurns: [{ id: 'human' }] }, { nowMs, urgent }), true);
});

test('AC1: explicit registration, query, cancel, idempotency, and concurrent terminal registration', async () => {
  const { store, sm, order } = await seedFixture();

  const reg1 = await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: 'Dispatch work order B after A is verified',
    dedupeKey: 'a-then-b',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
    source: { originKind: 'tool', sourceMessageId: 'msg_1' },
  });
  assert.equal(reg1.ok, true);
  assert.equal(reg1.created, true);
  assert.equal(reg1.followup.status, FOLLOWUP_STATUSES.REGISTERED);
  assert.equal(reg1.followup.projectRepo, 'cloga/web-agent-hub');
  assert.ok(reg1.followup.followupId.startsWith('fu_'));

  // Idempotent repeat with same dedupeKey returns same followupId without duplicating
  const reg2 = await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: 'Dispatch work order B after A is verified',
    dedupeKey: 'a-then-b',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
    source: { originKind: 'tool', sourceMessageId: 'msg_1' },
  });
  assert.equal(reg2.ok, true);
  assert.equal(reg2.created, false);
  assert.equal(reg2.followup.followupId, reg1.followup.followupId);

  // Cancel prevents future wake and does not revive
  const cancelled = await cancelWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    reason: 'user_cancelled',
  });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.followup.status, FOLLOWUP_STATUSES.CANCELLED);

  const afterVerified = await markFollowupWakePending(store, sm.sessionId, order.workOrderId, {
    trigger: 'verified',
    eventKey: 'verified:1',
  });
  assert.equal(afterVerified.triggered, false);
  assert.equal(afterVerified.followup.status, FOLLOWUP_STATUSES.CANCELLED);

  // Retroactive registration on ALREADY verified work order immediately enters wake_pending (no lost wake)
  const order2 = await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_already_done',
    roomId: sm.sessionId,
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: sm.sessionId,
    status: 'completed',
    verificationStatus: 'verified',
    verifiedAt: new Date().toISOString(),
    title: 'Already Done A',
    targetHostIds: ['host_worker'],
    configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
    nodes: { host_worker: { hostId: 'host_worker', status: 'completed' } },
    createdBy: { memberId: 'owner', displayName: 'Owner', role: 'owner' },
  });
  const retro = await registerWorkOrderFollowup(store, sm.sessionId, order2.workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: 'Run follow-up B immediately',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
  });
  assert.equal(retro.ok, true);
  assert.equal(retro.shouldWakeNow, true);
  assert.equal(retro.followup.status, FOLLOWUP_STATUSES.WAKE_PENDING);
});

test('AC2: synthetic A->B with no new user message & browser closed wakes Super Master via real pendingTurns and links successor B', async () => {
  const { store, sm, order } = await seedFixture();
  const dispatched = [];

  await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: 'Dispatch successor B for integration tests',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
  });

  // Authoritative transition: A becomes completed + verified (browser closed, no user message)
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({
    patch: {
      status: 'completed',
      verificationStatus: 'verified',
      verificationRunId: 'vr_1',
      verifiedAt: new Date().toISOString(),
      nodes: { host_worker: { hostId: 'host_worker', status: 'completed', resultPreview: 'Done A' } },
    },
  }));

  const marked = await markFollowupWakePending(store, sm.sessionId, order.workOrderId, {
    trigger: 'verified',
    eventKey: 'verified:vr_1:1:0',
  });
  assert.equal(marked.triggered, true);
  assert.equal(marked.followup.status, FOLLOWUP_STATUSES.WAKE_PENDING);

  // Real queue wake (no WebSocket browser needed)
  const woken = await wakeWorkOrderFollowup({
    store,
    order: marked.workOrder,
    dispatch: makeFakeDispatch(store, dispatched),
    authorizeRunner: async () => true,
    buildRunnerContext: makeRunnerContext(sm),
  });
  assert.equal(dispatched.length, 1);
  assert.equal(woken.followupHook.status, FOLLOWUP_STATUSES.ENQUEUED);
  assert.equal(woken.followupHook.wakeAttempts, 1);
  assert.ok(woken.followupHook.wakeTurnId);

  // Durable pendingTurn exists on Super Master host
  const pendingTurn = await store.getPendingTurn(sm.hostId, woken.followupHook.wakeTurnId);
  assert.ok(pendingTurn, 'Super Master wake turn must be durably stored in pendingTurns');
  assert.equal(pendingTurn.envelope.payload.deliveryMode, 'queue');
  assert.equal(pendingTurn.envelope.payload.queueManaged, true);

  // Trigger message has superMasterVerificationMeta with FOLLOWUP_MESSAGE_KIND
  const triggerMsg = await store.getMessage(sm.sessionId, woken.followupHook.wakeMessageId);
  assert.equal(triggerMsg.superMasterVerificationMeta.kind, FOLLOWUP_MESSAGE_KIND);

  // Super Master completes wake turn -> status becomes RECEIVED (NOT disposed yet!)
  const received = await reconcileFollowupTurnCompleted(
    store,
    triggerMsg.superMasterVerificationMeta,
    sm.sessionId,
    woken.followupHook.wakeTurnId,
    { messageId: 'm_sm_reply_1', role: 'assistant', status: 'completed' },
  );
  assert.equal(received.followupHook.status, FOLLOWUP_STATUSES.RECEIVED);
  assert.equal(received.followupHook.receivedMessageId, 'm_sm_reply_1');

  // Super Master dispatches successor B and links it -> status becomes DISPOSED
  const disposed = await disposeWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    disposition: 'dispatched_successor',
    successorWorkOrder: { roomId: sm.sessionId, workOrderId: 'wo_b_1' },
    note: 'Dispatched successor B',
  });
  assert.equal(disposed.ok, true);
  assert.equal(disposed.followup.status, FOLLOWUP_STATUSES.DISPOSED);
  assert.deepEqual(disposed.followup.successorWorkOrder, {
    roomId: sm.sessionId,
    workOrderId: 'wo_b_1',
    linkedAt: disposed.followup.successorWorkOrder.linkedAt,
  });
});

test('PR follow-ups use canonical repository identity for registration, deduplication and evidence', () => {
  const precondition = { kind: 'pr_merged', prNumber: 42, repo: 'cloga/web-agent-hub' };
  const nextGoal = 'Run post-merge release check';
  const expected = normalizeFollowupSpec({ precondition, nextGoal });
  for (const repo of [
    'https://github.com/CLOGA/Web-Agent-Hub.git/',
    'git@github.com:CLOGA/Web-Agent-Hub.git',
    'ssh://git@github.com/CLOGA/Web-Agent-Hub',
  ]) {
    const explicit = normalizeFollowupSpec({ precondition: { ...precondition, repo }, nextGoal });
    const inferred = normalizeFollowupSpec({ precondition: { kind: 'pr_merged', prNumber: 42 }, nextGoal }, { boundRepo: repo });
    assert.deepEqual(explicit, expected);
    assert.deepEqual(inferred, expected);
    assert.equal(hasTrustedPrMergedEvidence({
      repo, prNumber: 42, merged: true, isDraft: false, state: 'merged', mergeCommitSha: 'deadbeef1234',
    }, precondition), true);
  }
});

test('PR follow-ups reject invalid explicit repository identities instead of falling back', () => {
  const boundRepo = 'cloga/web-agent-hub';
  const precondition = { kind: 'pr_merged', prNumber: 42, repo: boundRepo };
  const spec = { nextGoal: 'Run post-merge release check' };
  for (const repo of [
    'https://user:example@github.com/cloga/web-agent-hub',
    'cloga/web-agent-hub\n',
    '../web-agent-hub',
    'cloga/..',
    'https://github.com/cloga/tmp/../web-agent-hub',
    'https://github.com/cloga/web-agent-hub/pull/42',
    'https://github.com/cloga/web-agent-hub?',
    'https://github.com/cloga/web-agent-hub#',
    'https://git.example.test/cloga/web-agent-hub',
    'cloga/*',
    false,
  ]) {
    assert.throws(() => normalizeFollowupSpec({ ...spec, precondition: { ...precondition, repo } }, { boundRepo }),
      { status: 400, code: 'INVALID_FOLLOWUP_REPO' }, JSON.stringify(repo));
    const evidence = { repo, prNumber: 42, merged: true, state: 'merged', mergeCommitSha: 'deadbeef1234' };
    assert.equal(hasTrustedPrMergedEvidence(evidence, precondition), false);
    assert.equal(hasTrustedPrMergedEvidence(evidence, { ...precondition, repo }), false);
  }
  assert.throws(() => normalizeFollowupSpec({
    ...spec, precondition: { ...precondition, repo: 'ssh://git@github.com/Other/Web-Agent-Hub.git' },
  }, { boundRepo }), { status: 400, code: 'FOLLOWUP_REPO_MISMATCH' });
  assert.throws(() => normalizeFollowupSpec({ ...spec, precondition }, {
    boundRepo: 'https://dev.azure.com/example/project/_git/web-agent-hub',
  }), { status: 400, code: 'FOLLOWUP_REPO_MISMATCH' });
});

test('disposing a follow-up does not link two unrecognized repository identities', async () => {
  const { store, sm, order } = await seedFixture();
  await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, { nextGoal: 'Check the successor' });
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, (current) => ({
    patch: { followupHook: { ...current.followupHook, projectRepo: 'cloga/..' } },
  }));
  const successor = await store.createWorkOrder(sm.sessionId, {
    ...order, workOrderId: 'wo_bad_repo', configSnapshot: { projectRepo: { repo: 'cloga/..' } },
  });
  const attempted = await disposeWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    disposition: 'dispatched_successor',
    successorWorkOrder: { roomId: sm.sessionId, workOrderId: successor.workOrderId },
    verifySuccessorExists: true,
  });
  assert.equal(attempted.status, 403);
  assert.equal(attempted.code, 'FOLLOWUP_REPO_MISMATCH');
  assert.equal((await store.getWorkOrder(sm.sessionId, order.workOrderId)).followupHook.successorWorkOrder, null);
});

test('AC2 strict pr_merged gate: completed, Draft, green CI, verified-only, and cross-repo PR are never treated as merged', async () => {
  const precond = normalizeFollowupSpec({
    precondition: { kind: 'pr_merged', prNumber: 42, repo: 'cloga/web-agent-hub' },
    nextGoal: 'Run post-merge release check',
  }, { boundRepo: 'cloga/web-agent-hub' }).precondition;

  // Draft PR -> false
  assert.equal(hasTrustedPrMergedEvidence({
    repo: 'cloga/web-agent-hub', prNumber: 42, merged: true, isDraft: true, state: 'merged', mergeCommitSha: 'abc1234',
  }, precond), false);

  // Open / CI green but not merged -> false
  assert.equal(hasTrustedPrMergedEvidence({
    repo: 'cloga/web-agent-hub', prNumber: 42, merged: false, isDraft: false, state: 'open', checksPassed: true,
  }, precond), false);

  // Wrong repo -> false
  assert.equal(hasTrustedPrMergedEvidence({
    repo: 'other/repo', prNumber: 42, merged: true, isDraft: false, state: 'merged', mergeCommitSha: 'abc1234',
  }, precond), false);

  // Wrong PR number -> false
  assert.equal(hasTrustedPrMergedEvidence({
    repo: 'cloga/web-agent-hub', prNumber: 99, merged: true, isDraft: false, state: 'merged', mergeCommitSha: 'abc1234',
  }, precond), false);

  // Missing mergeCommitSha and mergedAt -> false
  assert.equal(hasTrustedPrMergedEvidence({
    repo: 'cloga/web-agent-hub', prNumber: 42, merged: true, isDraft: false, state: 'merged',
  }, precond), false);

  // Valid same-repo non-draft merged PR with mergeCommitSha -> true
  assert.equal(hasTrustedPrMergedEvidence({
    repo: 'CLOGA/web-agent-hub', prNumber: 42, merged: true, isDraft: false, state: 'merged', mergeCommitSha: 'deadbeef1234',
  }, precond), true);

  // Trying to dispose with successor before trusted pr_merged evidence is rejected
  const { store, sm, order } = await seedFixture();
  await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'pr_merged', prNumber: 42 },
    nextGoal: 'Deploy after PR #42 merges',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
  });
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({
    patch: { status: 'completed', verificationStatus: 'verified', verifiedAt: new Date().toISOString() },
  }));
  const rejected = await disposeWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    disposition: 'dispatched_successor',
    successorWorkOrder: { roomId: sm.sessionId, workOrderId: 'wo_b_premature' },
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'FOLLOWUP_PRECONDITION_UNMET');
});

test('AC3: crash recovery, rollover successor following, received-undisposed bounded retry, and zero duplicate wakes', async () => {
  const { store, sm, order } = await seedFixture();
  const dispatched = [];

  await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: 'Launch B after A',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
  });

  // Simulate session rollover/compaction: sm_lead_1 archived -> sm_lead_2 is legal successor
  const sm2 = await store.createSession({
    sessionId: 'sm_lead_2',
    hostId: 'host_sm_2',
    memberId: 'owner',
    isSuperMaster: true,
    agentType: 'dsh',
    title: 'Super Master (Successor)',
  });
  await store.updateSession(sm.sessionId, {
    archivedAt: new Date().toISOString(),
    nextSessionId: sm2.sessionId,
  });

  const resolved = await resolveFollowupOwnerSession(store, await store.getWorkOrder(sm.sessionId, order.workOrderId));
  assert.equal(resolved.sessionId, sm2.sessionId);

  // Crash scenario: workOrder became verified, callback crashed before markFollowupWakePending!
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({
    patch: { status: 'completed', verificationStatus: 'verified', verifiedAt: new Date().toISOString() },
  }));

  const now0 = Date.now();
  const r1 = await reconcileWorkOrderFollowup({
    store,
    order: await store.getWorkOrder(sm.sessionId, order.workOrderId),
    nowMs: now0,
    dispatch: makeFakeDispatch(store, dispatched),
    authorizeRunner: async () => true,
    buildRunnerContext: makeRunnerContext(sm2),
  });
  assert.equal(r1.followupHook.status, FOLLOWUP_STATUSES.ENQUEUED);
  assert.equal(r1.followupHook.wakeSessionId, sm2.sessionId);
  assert.equal(dispatched.length, 1);

  // Duplicate reconcile within short window coalesces -> zero duplicate wake
  const rDup = await reconcileWorkOrderFollowup({
    store,
    order: r1,
    nowMs: now0 + 5000,
    dispatch: makeFakeDispatch(store, dispatched),
    authorizeRunner: async () => true,
    buildRunnerContext: makeRunnerContext(sm2),
  });
  assert.equal(dispatched.length, 1);
  assert.equal(rDup.followupHook.wakeAttempts, 1);

  // Super Master receives turn but forgets to dispose -> received (undisposed)
  const received = await reconcileFollowupTurnCompleted(
    store,
    { roomId: sm.sessionId, workOrderId: order.workOrderId, followupId: r1.followupHook.followupId },
    sm2.sessionId,
    r1.followupHook.wakeTurnId,
    { messageId: 'm_noop_1', role: 'assistant', status: 'completed' },
  );
  await store.updateSession(sm2.sessionId, { queueActiveTurns: {}, superMasterActiveTurns: {} });
  assert.equal(received.followupHook.status, FOLLOWUP_STATUSES.RECEIVED);

  // After 15 min missed-check window, reconciler re-wakes (attempt 2), then attempt 3, then exhausts -> BLOCKED
  let current = received;
  for (let attempt = 2; attempt <= MAX_FOLLOWUP_WAKE_ATTEMPTS; attempt += 1) {
    current = await reconcileWorkOrderFollowup({
      store,
      order: current,
      nowMs: now0 + attempt * (FOLLOWUP_MISSED_CHECK_MS + 1000),
      dispatch: makeFakeDispatch(store, dispatched),
      authorizeRunner: async () => true,
      buildRunnerContext: makeRunnerContext(sm2),
    });
    assert.equal(current.followupHook.status, FOLLOWUP_STATUSES.ENQUEUED);
    assert.equal(current.followupHook.wakeAttempts, attempt);
    current = await reconcileFollowupTurnCompleted(
      store,
      { roomId: sm.sessionId, workOrderId: order.workOrderId, followupId: current.followupHook.followupId },
      sm2.sessionId,
      current.followupHook.wakeTurnId,
      { messageId: `m_noop_${attempt}`, role: 'assistant', status: 'completed' },
    );
    await store.updateSession(sm2.sessionId, { queueActiveTurns: {}, superMasterActiveTurns: {} });
  }
  const exhausted = await reconcileWorkOrderFollowup({
    store,
    order: current,
    nowMs: now0 + (MAX_FOLLOWUP_WAKE_ATTEMPTS + 1) * (FOLLOWUP_MISSED_CHECK_MS + 1000),
    dispatch: makeFakeDispatch(store, dispatched),
    authorizeRunner: async () => true,
    buildRunnerContext: makeRunnerContext(sm2),
  });
  assert.equal(exhausted.followupHook.status, FOLLOWUP_STATUSES.BLOCKED);
  assert.equal(dispatched.length, MAX_FOLLOWUP_WAKE_ATTEMPTS);
});

test('AC4: no double-wake with #33 leadTriage, ACL revocation blocks wake, and stopped order cancels hook', async () => {
  const { store, sm, order } = await seedFixture();
  const dispatched = [];

  await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: 'Launch B after A',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
  });

  // Case 1: #33 active triage -> follow-up must NOT wake parent Super Master
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({
    patch: { status: 'failed', triageState: LEAD_TRIAGE, verificationStatus: LEAD_TRIAGE },
  }));
  await reconcileWorkOrderFollowup({
    store,
    order: await store.getWorkOrder(sm.sessionId, order.workOrderId),
    nowMs: Date.now(),
    dispatch: makeFakeDispatch(store, dispatched),
    authorizeRunner: async () => true,
    buildRunnerContext: makeRunnerContext(sm),
  });
  assert.equal(dispatched.length, 0, 'Must not wake parent while #33 triage is active');

  // Case 2: #33 lead_triage_incomplete with active handback intent -> must NOT double-wake parent
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({
    patch: {
      triageState: '',
      verificationStatus: LEAD_TRIAGE_INCOMPLETE,
      triageAttempts: 1,
      triageParentHandbackAttempt: 0,
      triageParentHandbackLeaseUntil: 0,
    },
  }));
  await reconcileWorkOrderFollowup({
    store,
    order: await store.getWorkOrder(sm.sessionId, order.workOrderId),
    nowMs: Date.now(),
    dispatch: makeFakeDispatch(store, dispatched),
    authorizeRunner: async () => true,
    buildRunnerContext: makeRunnerContext(sm),
  });
  assert.equal(dispatched.length, 0, 'Must not double-wake while #33 parent handback is pending');

  // Case 3: ACL revoked -> wake is blocked, nothing dispatched
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({
    patch: { status: 'completed', verificationStatus: 'verified', verifiedAt: new Date().toISOString() },
  }));
  const aclBlocked = await reconcileWorkOrderFollowup({
    store,
    order: await store.getWorkOrder(sm.sessionId, order.workOrderId),
    nowMs: Date.now(),
    dispatch: makeFakeDispatch(store, dispatched),
    authorizeRunner: async () => false,
    buildRunnerContext: makeRunnerContext(sm),
  });
  assert.equal(dispatched.length, 0);
  assert.equal(aclBlocked.followupHook.status, FOLLOWUP_STATUSES.BLOCKED);
  assert.ok(summarizeFollowupHook(aclBlocked.followupHook).followupId);
});

test('AC1-AC4 HTTP E2E: API register/query/cancel/stop + verified wake + followupOf zero-duplicate successor + unregistered silence', async () => {
  const prevAuth = process.env.HUB_SESSION_SECRET;
  const prevMem = process.env.HUB_ALLOW_MEMORY_STORE;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_SESSION_SECRET = 'test-followup-secret-1234567890';
  process.env.HUB_ALLOW_MEMORY_STORE = '1';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', displayName: 'Owner', role: 'owner', workspaceKey: 'owner' },
  ]);
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    const token = signSessionToken('owner');
    const cookie = buildSessionCookie(token, { secure: false }).split(';')[0];
    const makeReq = (params, body = null) => ({
      params,
      headers: new Map([['cookie', cookie]]),
      query: new URLSearchParams(),
      json: async () => body ?? {},
    });

    const nowIso = new Date().toISOString();
    await store.upsertHost({
      hostId: 'host_sm',
      displayName: 'SM Host',
      adapterType: 'dsh',
      online: true,
      lastSeenAt: nowIso,
      capabilities: { github: true, scopedTools: true },
      workspaceTree: [{ workspaceId: 'ws_1', title: 'wah', path: '/tmp/wah', git: { repo: 'cloga/web-agent-hub', pushHealth: 'healthy', canCreatePr: true, canGitPush: true } }],
    });
    await store.upsertHost({
      hostId: 'host_worker',
      displayName: 'Worker Host',
      adapterType: 'copilot-cli',
      online: true,
      lastSeenAt: nowIso,
      capabilities: { github: true, sdkAvailable: true },
      workspaceTree: [{ workspaceId: 'ws_1', title: 'wah', path: '/tmp/wah', git: { repo: 'cloga/web-agent-hub', pushHealth: 'healthy', canCreatePr: true, canGitPush: true } }],
    });
    await store.saveSuperMasterPolicy('owner', { parallelVerification: true, verificationMode: 'light', delegationMode: 'strict' });
    const sm = await store.createSession({
      sessionId: 'sm_e2e',
      hostId: 'host_sm',
      memberId: 'owner',
      isSuperMaster: true,
      agentType: 'dsh',
      title: 'Super Master E2E',
    });

    // 1. Unregistered work order stays silent after verification (no followup wake enqueued)
    const plainRes = await handleCreateWorkOrder(makeReq({ sessionId: sm.sessionId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/web-agent-hub',
      title: 'Plain Order',
      prompt: 'Do plain work',
      acceptanceCriteria: ['Unit tests pass cleanly'],
    }));
    assert.equal(plainRes.status, 201);
    const plainWoId = plainRes.jsonBody.workOrder.workOrderId;
    await store.mutateWorkOrder(sm.sessionId, plainWoId, () => ({
      patch: { status: 'completed', nodes: { host_worker: { hostId: 'host_worker', status: 'completed', resultPreview: 'ok' } } },
    }));
    const plainVerify = await handleVerifyWorkOrder(makeReq({ sessionId: sm.sessionId, workOrderId: plainWoId }, {
      verdict: 'verified',
      evidence: 'Verified commit abc1234 and tests green.',
    }));
    assert.equal(plainVerify.status, 200);
    assert.equal((await store.listPendingTurns('host_sm')).length, 0, 'Unregistered work order must remain silent');

    // 2. Dispatch work order A with inline followup registration
    const resA = await handleCreateWorkOrder(makeReq({ sessionId: sm.sessionId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/web-agent-hub',
      title: 'Order A',
      prompt: 'Implement A',
      acceptanceCriteria: ['Order A tests pass cleanly'],
      followup: {
        precondition: { kind: 'verified' },
        nextGoal: 'Dispatch Order B once A is verified',
        dedupeKey: 'e2e-a-to-b',
      },
    }));
    assert.equal(resA.status, 201);
    const woAId = resA.jsonBody.workOrder.workOrderId;
    const fuId = resA.jsonBody.workOrder.followupHook.followupId;
    assert.equal(resA.jsonBody.workOrder.followupHook.status, FOLLOWUP_STATUSES.REGISTERED);

    // Query via GET /followup
    const getRes = await handleGetWorkOrderFollowup(makeReq({ sessionId: sm.sessionId, workOrderId: woAId }));
    assert.equal(getRes.status, 200);
    assert.equal(getRes.jsonBody.followup.followupId, fuId);

    // Verify A -> triggers durable pendingTurn wake on host_sm with zero new user message / browser closed
    await store.updateSession(sm.sessionId, { nativeContextNeedsCheckpoint: true });
    await store.mutateWorkOrder(sm.sessionId, woAId, () => ({
      patch: { status: 'completed', nodes: { host_worker: { hostId: 'host_worker', status: 'completed', resultPreview: 'A done' } } },
    }));
    const verifyA = await handleVerifyWorkOrder(makeReq({ sessionId: sm.sessionId, workOrderId: woAId }, {
      verdict: 'verified',
      evidence: 'Order A verified with commit deadbeef.',
    }));
    assert.equal(verifyA.status, 200);
    const pendingOnSm = await store.listPendingTurns('host_sm');
    assert.equal(pendingOnSm.length, 1, 'Verified A must enqueue real Super Master wake turn');
    const archived = await store.getSession(sm.sessionId);
    const nextId = archived.nextSessionId;
    assert.ok(archived.archivedAt && nextId);
    assert.equal(archived.automaticRolloverReason, 'native_checkpoint_recovery');
    assert.equal(pendingOnSm[0].sessionId, nextId, 'The wake must target the new phase');
    assert.equal(pendingOnSm[0].envelope.payload.runnerEpoch, 1);
    assert.notEqual((await store.getSession(nextId)).nativeContextNeedsCheckpoint, true);
    assert.equal(verifyA.jsonBody.workOrder.followupHook.status, FOLLOWUP_STATUSES.ENQUEUED);

    // Reconciler tick during active enqueue produces zero duplicate wakes
    await reconcileAllExpiredRoomBatches(store, Date.now() + 1000);
    assert.equal((await store.listPendingTurns('host_sm')).length, 1);

    // Super Master dispatches successor B with followupOf -> links & disposes A; duplicate call returns existing B (0 dupes)
    const resB1 = await handleCreateWorkOrder(makeReq({ sessionId: nextId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/web-agent-hub',
      title: 'Order B',
      prompt: 'Run B after A',
      acceptanceCriteria: ['Order B tests pass cleanly'],
      followupOf: { roomId: sm.sessionId, workOrderId: woAId, followupId: fuId },
    }));
    assert.equal(resB1.status, 201);
    assert.deepEqual(resB1.jsonBody.followupDisposition, { followupId: fuId, status: FOLLOWUP_STATUSES.DISPOSED });
    const woBId = resB1.jsonBody.workOrder.workOrderId;

    const resB2 = await handleCreateWorkOrder(makeReq({ sessionId: nextId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/web-agent-hub',
      title: 'Order B duplicate attempt',
      prompt: 'Run B after A again',
      acceptanceCriteria: ['Order B tests pass cleanly'],
      followupOf: { roomId: sm.sessionId, workOrderId: woAId, followupId: fuId },
    }));
    assert.equal(resB2.status, 200);
    assert.equal(resB2.jsonBody.deduplicated, true);
    assert.equal(resB2.jsonBody.workOrder.workOrderId, woBId);
    assert.deepEqual(resB2.jsonBody.followupDisposition, resB1.jsonBody.followupDisposition);

    const afterGetA = await handleGetWorkOrderFollowup(makeReq({ sessionId: sm.sessionId, workOrderId: woAId }));
    assert.equal(afterGetA.jsonBody.followup.status, FOLLOWUP_STATUSES.DISPOSED);
    assert.equal(afterGetA.jsonBody.followup.successorWorkOrder.workOrderId, woBId);

    // 3. Retroactive register on B + stop B -> cancels hook and never revives
    const retroReg = await handleUpsertWorkOrderFollowup(makeReq({ sessionId: nextId, workOrderId: woBId }, {
      precondition: { kind: 'verified' },
      nextGoal: 'Order C after B',
    }));
    assert.equal(retroReg.status, 201);
    const stopB = await handleStopWorkOrder(makeReq({ sessionId: nextId, workOrderId: woBId }, {}));
    assert.equal(stopB.status, 200);
    assert.equal(stopB.jsonBody.workOrder.followupHook.status, FOLLOWUP_STATUSES.CANCELLED);

    // Explicit DELETE cancel on already-cancelled hook is idempotent
    const delB = await handleCancelWorkOrderFollowup(makeReq({ sessionId: nextId, workOrderId: woBId }, { reason: 'cleanup' }));
    assert.equal(delB.status, 200);
    assert.equal(delB.jsonBody.followup.status, FOLLOWUP_STATUSES.CANCELLED);

    // 4. Rejected verdict (rework) must NOT prematurely wake Super Master as blocked_handback
    const resR = await handleCreateWorkOrder(makeReq({ sessionId: nextId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/web-agent-hub',
      title: 'Order Rework',
      prompt: 'Implement R',
      acceptanceCriteria: ['Order R tests pass cleanly'],
      followup: { precondition: { kind: 'verified' }, nextGoal: 'Do next after R' },
    }));
    assert.equal(resR.status, 201);
    const woRId = resR.jsonBody.workOrder.workOrderId;
    const pendingBeforeReject = (await store.listPendingTurns('host_sm')).length;
    const rejRes = await handleVerifyWorkOrder(makeReq({ sessionId: nextId, workOrderId: woRId }, {
      verdict: 'rejected',
      evidence: 'Missing unit test coverage, needs rework.',
    }));
    assert.equal(rejRes.status, 200);
    assert.equal(rejRes.jsonBody.workOrder.followupHook.status, FOLLOWUP_STATUSES.REGISTERED);
    assert.equal((await store.listPendingTurns('host_sm')).length, pendingBeforeReject, 'Rejected verdict must not wake follow-up');

    // 5. Cross-repo followupOf is rejected (FOLLOWUP_REPO_MISMATCH) and terminal-without-successor rejects followupOf
    const crossRepo = await handleCreateWorkOrder(makeReq({ sessionId: nextId }, {
      targetHostId: 'host_worker',
      projectRepo: 'other/repo',
      title: 'Cross Repo B',
      prompt: 'Wrong repo',
      acceptanceCriteria: ['Should fail repo check'],
      followupOf: { roomId: nextId, workOrderId: woRId, followupId: resR.jsonBody.workOrder.followupHook.followupId },
    }));
    assert.equal(crossRepo.status, 403);
    assert.equal(crossRepo.jsonBody.code, 'FOLLOWUP_REPO_MISMATCH');

    // Dispose woRId as no_action -> subsequent followupOf must be rejected (409 FOLLOWUP_ALREADY_TERMINAL)
    const dispR = await handleUpsertWorkOrderFollowup(makeReq({ sessionId: nextId, workOrderId: woRId }, {
      action: 'dispose',
      disposition: 'no_action',
      note: 'No follow-up needed',
    }));
    assert.equal(dispR.status, 200);
    const afterNoAction = await handleCreateWorkOrder(makeReq({ sessionId: nextId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/web-agent-hub',
      title: 'Orphan Attempt',
      prompt: 'Should reject',
      acceptanceCriteria: ['Should fail terminal check'],
      followupOf: { roomId: nextId, workOrderId: woRId, followupId: resR.jsonBody.workOrder.followupHook.followupId },
    }));
    assert.equal(afterNoAction.status, 409);
    assert.equal(afterNoAction.jsonBody.code, 'FOLLOWUP_ALREADY_TERMINAL');
  } finally {
    resetStoreForTest(null);
    if (prevAuth === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevAuth;
    if (prevMem === undefined) delete process.env.HUB_ALLOW_MEMORY_STORE;
    else process.env.HUB_ALLOW_MEMORY_STORE = prevMem;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
  }
});
