'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const {
  createQueueService,
  RESUME_INTERRUPTED_PREFIX,
} = require('../src/lib/sessionQueue');
const { signSessionToken } = require('../src/lib/auth');
const { VERIFIER_ROLE } = require('../src/lib/superMasterVerifier');
const { LEAD_TRIAGE_ROLE } = require('../src/lib/leadTriage');
require('../src/functions/sessions');
const {
  handleSessionQueue,
  settleSessionQueue,
  drainSessionQueue,
  recoverHostQueues,
} = require('../src/functions/sessionQueue');
Module._load = originalLoad;

function makeFixture(overrides = {}) {
  const store = new MemoryStore();
  const member = { memberId: 'owner', role: 'owner', allowedHosts: ['*'], displayName: 'Owner' };
  const events = [];
  const sent = [];
  const submitted = [];
  const service = createQueueService({
    store,
    resolveMember: () => member,
    publish: async (snap) => events.push(snap),
    submit: async (_store, session, _member, body, opts) => {
      submitted.push({ sessionId: session.sessionId, turnId: opts.turnId, body });
      await store.appendMessage(session.sessionId, {
        turnId: opts.turnId,
        role: 'user',
        content: body.prompt,
        attachments: body.attachments || [],
        ...(body.replyToMessageId ? { replyToMessageId: body.replyToMessageId } : {}),
        ...(body.model ? { requestedModel: body.model } : {}),
        ...(body.executionMode ? { executionMode: body.executionMode } : {}),
        ...(body.pageContext ? { pageContext: body.pageContext } : {}),
        senderId: member.memberId,
      });
      const envelope = { type: 'turn.start', sessionId: session.sessionId, turnId: opts.turnId, payload: body };
      await opts.dispatch(store, session.hostId, envelope);
      return { status: 202, jsonBody: { turnId: opts.turnId } };
    },
    dispatch: async (_store, hostId, envelope) => {
      sent.push({ hostId, envelope });
      return { sent: true };
    },
    preStartMaxAutoRetries: 2,
    preStartRetryDelaysMs: [5000, 15000],
    ...overrides,
  });
  return { store, member, events, sent, submitted, service };
}

test('Tier 1 pre_start zeroSideEffect auto-retries up to 2 times at queue head, respects notBeforeAt, is idempotent, then pauses', async () => {
  const f = makeFixture();
  await f.store.createSession({ sessionId: 's1', memberId: 'owner', hostId: 'h1' });
  const t0 = Date.parse('2026-12-14T00:00:00.000Z');

  // Original user message with persisted metadata (pageContext is execution-only per page-context contract)
  const attachments = [{ attachmentId: 'att_1', filename: 'spec.md' }];
  await f.store.appendMessage('s1', {
    messageId: 'm_u1',
    turnId: 't_orig',
    role: 'user',
    content: 'original task',
    attachments,
    replyToMessageId: 'm_quote',
    replyToMeta: { messageId: 'm_quote', senderName: 'Owner', preview: 'quoted' },
    requestedModel: 'gpt-5',
    executionMode: 'autopilot',
    senderId: 'owner',
  });
  // Existing follow-up item in queue
  await f.service.mutate('s1', f.member, 'POST', '', { prompt: 'second task', clientItemId: 'c2' });
  // Simulate t_orig active
  await f.store.updateSession('s1', {
    queueActiveTurns: { t_orig: { hostId: 'h1', memberId: 'owner', createdAt: new Date(t0).toISOString() } },
  });

  // Attempt 1 pre_start failure
  const receipt1 = await f.store.appendMessage('s1', {
    messageId: 'm_err1',
    turnId: 't_orig',
    role: 'system',
    status: 'failed',
    failurePhase: 'pre_start',
    zeroSideEffect: true,
    content: '⚠️ Copilot SDK 启动超时',
  });
  await f.service.settle('s1', ['t_orig'], 'h1');
  const r1 = await f.service.applyFailureRecovery('s1', {
    turnId: 't_orig',
    receipt: receipt1,
    activeTurn: { hostId: 'h1', memberId: 'owner' },
    now: t0,
  });
  assert.equal(r1.tier, 'pre_start_auto_retry');
  assert.equal(r1.autoRetryCount, 1);

  // Strict idempotency: replaying the same turnId must be a no-op
  const dup = await f.service.applyFailureRecovery('s1', {
    turnId: 't_orig',
    receipt: receipt1,
    activeTurn: { hostId: 'h1', memberId: 'owner' },
    now: t0 + 100,
  });
  assert.equal(dup, null);

  const after1 = await f.store.getSession('s1');
  assert.equal(after1.queuedTurns.length, 2);
  assert.equal(after1.queuedTurns[0].prompt, 'original task', 'must re-enqueue at index 0');
  assert.deepEqual(after1.queuedTurns[0].attachments, attachments);
  assert.equal(after1.queuedTurns[0].replyTo.messageId, 'm_quote');
  assert.equal(after1.queuedTurns[0].model, 'gpt-5');
  assert.equal(after1.queuedTurns[0].executionMode, 'autopilot');
  assert.equal(after1.queuedTurns[1].prompt, 'second task');
  assert.equal(after1.queuePaused, null);

  // drain() before notBeforeAt (t0 + 5000) must NOT skip head to pop 'second task'
  const earlyDrain = await f.service.drain('s1', { now: t0 + 4000 });
  assert.equal(earlyDrain, null);
  assert.equal(f.sent.length, 0);

  // drain() at t0 + 5000 dispatches retry #1 and persists lightweight queueActiveTurns (no prompt!)
  await f.service.drain('s1', { now: t0 + 5000 });
  assert.equal(f.sent.length, 1);
  const retry1TurnId = f.sent[0].envelope.turnId;
  const active1 = (await f.store.getSession('s1')).queueActiveTurns[retry1TurnId];
  assert.equal(active1.autoRetryCount, 1);
  assert.equal(active1.sourceTurnId, 't_orig');
  assert.equal(active1.memberId, 'owner');
  assert.equal(active1.prompt, undefined, 'queueActiveTurns must never store full prompt');

  // Attempt 2 pre_start failure -> autoRetryCount becomes 2 (15s backoff)
  const receipt2 = await f.store.appendMessage('s1', {
    messageId: 'm_err2',
    turnId: retry1TurnId,
    role: 'system',
    status: 'failed',
    failurePhase: 'pre_start',
    zeroSideEffect: true,
    content: '⚠️ Copilot SDK 启动超时 #2',
  });
  await f.service.settle('s1', [retry1TurnId], 'h1');
  const r2 = await f.service.applyFailureRecovery('s1', {
    turnId: retry1TurnId,
    receipt: receipt2,
    activeTurn: active1,
    now: t0 + 6000,
  });
  assert.equal(r2.tier, 'pre_start_auto_retry');
  assert.equal(r2.autoRetryCount, 2);

  // Before 15s backoff -> blocked
  assert.equal(await f.service.drain('s1', { now: t0 + 20000 }), null);
  // At 15s backoff -> dispatches retry #2
  await f.service.drain('s1', { now: t0 + 21000 });
  assert.equal(f.sent.length, 2);
  const retry2TurnId = f.sent[1].envelope.turnId;
  const active2 = (await f.store.getSession('s1')).queueActiveTurns[retry2TurnId];
  assert.equal(active2.autoRetryCount, 2);

  // Attempt 3 pre_start failure -> retries exhausted -> transitions to Tier 2 pause!
  const receipt3 = await f.store.appendMessage('s1', {
    messageId: 'm_err3',
    turnId: retry2TurnId,
    role: 'system',
    status: 'failed',
    failurePhase: 'pre_start',
    zeroSideEffect: true,
    content: '⚠️ Copilot SDK 启动超时 #3',
  });
  await f.service.settle('s1', [retry2TurnId], 'h1');
  const r3 = await f.service.applyFailureRecovery('s1', {
    turnId: retry2TurnId,
    receipt: receipt3,
    activeTurn: active2,
    now: t0 + 22000,
  });
  assert.equal(r3.tier, 'tier2_pause');
  assert.equal(r3.reason, 'pre_start_retries_exhausted');
  assert.equal(r3.paused, true);

  const pausedSession = await f.store.getSession('s1');
  assert.equal(pausedSession.queuePaused.reason, 'pre_start_retries_exhausted');
  assert.equal(pausedSession.queuePaused.zeroSideEffect, true);
  // drain() strictly refuses while paused
  assert.equal(await f.service.drain('s1', { now: t0 + 100000 }), null);
  assert.equal(f.sent.length, 2);

  // resume_interrupted on pre_start_retries_exhausted replays original prompt verbatim (NO prefix)
  await f.service.recover('s1', f.member, { action: 'resume_interrupted', now: t0 + 101000 });
  assert.equal(f.sent.length, 3);
  assert.equal(f.sent[2].envelope.payload.prompt, 'original task');
  assert.equal((await f.store.getSession('s1')).queuePaused, null);
});

test('Tier 2 mid_turn & orphan pause queue, block drain, and support resume_interrupted (with prefix) & skip_and_continue', async () => {
  const f = makeFixture();
  await f.store.createSession({ sessionId: 's2', memberId: 'owner', hostId: 'h1' });

  await f.store.appendMessage('s2', {
    messageId: 'm_u_mid',
    turnId: 't_mid',
    role: 'user',
    content: 'deploy release v2',
    attachments: [{ attachmentId: 'att_rel' }],
    requestedModel: 'claude-sonnet',
    senderId: 'owner',
  });
  await f.service.mutate('s2', f.member, 'POST', '', { prompt: 'followup verify', clientItemId: 'c_follow' });
  await f.store.updateSession('s2', {
    queueActiveTurns: { t_mid: { hostId: 'h1', memberId: 'owner' } },
  });

  const midReceipt = await f.store.appendMessage('s2', {
    messageId: 'm_err_mid',
    turnId: 't_mid',
    role: 'system',
    status: 'failed',
    failurePhase: 'mid_turn',
    zeroSideEffect: false,
    content: '⚠️ 执行中途超时',
  });
  await f.service.settle('s2', ['t_mid'], 'h1');
  const outcome = await f.service.applyFailureRecovery('s2', {
    turnId: 't_mid',
    receipt: midReceipt,
    activeTurn: { hostId: 'h1', memberId: 'owner' },
  });
  assert.equal(outcome.paused, true);
  assert.equal(outcome.reason, 'mid_turn');

  // Persisted receipt has recoveryMeta
  const persistedReceipt = await f.store.getMessage('s2', 'm_err_mid');
  assert.equal(persistedReceipt.recoveryMeta.reason, 'mid_turn');
  assert.equal(persistedReceipt.recoveryMeta.canResume, true);

  // drain() is blocked
  assert.equal(await f.service.drain('s2'), null);
  assert.equal(f.sent.length, 0);

  // resume_interrupted prepends anti-duplicate-side-effect prefix and dispatches immediately
  await f.service.recover('s2', f.member, { action: 'resume_interrupted' });
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0].envelope.payload.prompt.startsWith(RESUME_INTERRUPTED_PREFIX));
  assert.ok(f.sent[0].envelope.payload.prompt.includes('deploy release v2'));
  assert.deepEqual(f.sent[0].envelope.payload.attachments, [{ attachmentId: 'att_rel' }]);
  assert.equal(f.sent[0].envelope.payload.model, 'claude-sonnet');

  // Idempotent second call does NOT double-enqueue
  await f.service.recover('s2', f.member, { action: 'resume_interrupted', turnId: 't_mid' });
  assert.equal(f.sent.length, 1);

  // Once resumed turn finishes normally, remaining queue ('followup verify') drains automatically
  const resumedTurnId = f.sent[0].envelope.turnId;
  await f.service.settle('s2', [resumedTurnId], 'h1');
  await f.service.drain('s2');
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].envelope.payload.prompt, 'followup verify');

  // Now test orphan -> skip_and_continue
  await f.service.mutate('s2', f.member, 'POST', '', { prompt: 'third task', clientItemId: 'c_third' });
  const activeFollowId = f.sent[1].envelope.turnId;
  const orphanReceipt = await f.store.appendMessage('s2', {
    messageId: 'm_orphan_1',
    turnId: activeFollowId,
    role: 'system',
    status: 'failed',
    failurePhase: 'orphan',
    zeroSideEffect: false,
    content: '上一回合因宿主机重启或中断未返回结果，后续队列已暂停等待恢复或跳过。',
  });
  await f.service.settle('s2', [activeFollowId], 'h1');
  await f.service.applyFailureRecovery('s2', { turnId: activeFollowId, receipt: orphanReceipt });
  assert.equal((await f.store.getSession('s2')).queuePaused.reason, 'orphan');
  assert.equal(await f.service.drain('s2'), null);

  await f.service.recover('s2', f.member, { action: 'skip_and_continue' });
  assert.equal((await f.store.getSession('s2')).queuePaused, null);
  assert.equal(f.sent.length, 3);
  assert.equal(f.sent[2].envelope.payload.prompt, 'third task');
});

test('Clearing the queue clears queuePaused; background/workOrder/verifier/leadTriage/cancelled turns never pause or auto-retry', async () => {
  const f = makeFixture();
  // Clearing queue clears queuePaused
  await f.store.createSession({ sessionId: 's_clear', memberId: 'owner', hostId: 'h1' });
  await f.service.mutate('s_clear', f.member, 'POST', '', { prompt: 'q1', clientItemId: 'c1' });
  await f.store.updateSession('s_clear', {
    queuePaused: { reason: 'mid_turn', interruptedTurnId: 't_x' },
  });
  const cleared = await f.service.mutate('s_clear', f.member, 'DELETE', '', {});
  assert.equal(cleared.queuePaused, null);

  // Excluded sessions
  for (const [sid, patch] of [
    ['s_wo', { workOrderId: 'wo_1' }],
    ['s_hidden', { hidden: true }],
    ['s_verifier', { sessionRole: VERIFIER_ROLE }],
    ['s_triage', { sessionRole: LEAD_TRIAGE_ROLE }],
  ]) {
    await f.store.createSession({ sessionId: sid, memberId: 'owner', hostId: 'h1' });
    await f.store.updateSession(sid, patch);
    await f.service.mutate(sid, f.member, 'POST', '', { prompt: 'next', clientItemId: `c_${sid}` });
    const rec = await f.store.appendMessage(sid, {
      turnId: `t_${sid}`,
      role: 'system',
      status: 'failed',
      failurePhase: 'mid_turn',
      zeroSideEffect: false,
      content: 'failed',
    });
    const out = await f.service.applyFailureRecovery(sid, { turnId: `t_${sid}`, receipt: rec });
    assert.equal(out, null, `excluded session ${sid} must not enter recovery state machine`);
    assert.equal((await f.store.getSession(sid)).queuePaused || null, null);
  }

  // Cancelled turn in interactive session must NOT pause
  await f.store.createSession({ sessionId: 's_cancel', memberId: 'owner', hostId: 'h1' });
  await f.service.mutate('s_cancel', f.member, 'POST', '', { prompt: 'after cancel', clientItemId: 'c_after' });
  const cancelRec = await f.store.appendMessage('s_cancel', {
    turnId: 't_cancel',
    role: 'system',
    status: 'cancelled',
    content: '已取消',
  });
  assert.equal(await f.service.applyFailureRecovery('s_cancel', { turnId: 't_cancel', receipt: cancelRec }), null);
  assert.equal((await f.store.getSession('s_cancel')).queuePaused || null, null);
});

test('POST /api/sessions/{sessionId}/queue/recover enforces ACL, readonly watch, and verifier session gates', async () => {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_SESSION_SECRET = 'test-secret-for-queue-recover';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner', allowedHosts: ['*'], displayName: 'Owner' },
    { memberId: 'guest', role: 'family', allowedHosts: ['other_host'], displayName: 'Guest' },
  ]);
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    await store.upsertHost({
      hostId: 'h_ro',
      adapterType: 'copilot-cli',
      status: 'online',
      workspaceTree: [{ workspaceId: 'w1', path: '/repo', sessions: [{ sessionId: 'ext_ro_1' }] }],
    });
    await store.createSession({ sessionId: 's_ro', memberId: 'owner', hostId: 'h_ro', dshSessionId: 'ext_ro_1' });
    await store.createSession({ sessionId: 's_ver', memberId: 'owner', hostId: 'h_ok' });
    await store.updateSession('s_ver', { sessionRole: VERIFIER_ROLE });
    await store.createSession({ sessionId: 's_ok', memberId: 'owner', hostId: 'h_ok' });

    const ownerToken = signSessionToken('owner');
    const guestToken = signSessionToken('guest');
    const req = (sessionId, token, body) => ({
      method: 'POST',
      params: { sessionId },
      headers: token ? { cookie: `hub_session=${token}` } : {},
      json: async () => body,
    });

    // 401 unauthenticated
    const r401 = await handleSessionQueue(req('s_ok', '', { action: 'skip_and_continue' }), { operation: 'RECOVER' });
    assert.equal(r401.status, 401);

    // 403 unauthorized member
    const r403acl = await handleSessionQueue(req('s_ok', guestToken, { action: 'skip_and_continue' }), { operation: 'RECOVER' });
    assert.equal(r403acl.status, 403);

    // 403 readonly watch session
    const r403ro = await handleSessionQueue(req('s_ro', ownerToken, { action: 'skip_and_continue' }), { operation: 'RECOVER' });
    assert.equal(r403ro.status, 403);

    // 403 verifier session
    const r403ver = await handleSessionQueue(req('s_ver', ownerToken, { action: 'skip_and_continue' }), { operation: 'RECOVER' });
    assert.equal(r403ver.status, 403);
    assert.equal(r403ver.jsonBody.code, 'VERIFIER_READONLY_ARCHIVE');

    // 400 invalid action
    const r400 = await handleSessionQueue(req('s_ok', ownerToken, { action: 'bogus' }), { operation: 'RECOVER' });
    assert.equal(r400.status, 400);

    // 200 valid skip_and_continue clears queuePaused
    await store.updateSession('s_ok', { queuePaused: { reason: 'mid_turn', interruptedTurnId: 't_1' } });
    const r200 = await handleSessionQueue(req('s_ok', ownerToken, { action: 'skip_and_continue' }), { operation: 'RECOVER' });
    assert.equal(r200.status, 200);
    assert.equal(r200.jsonBody.ok, true);
    assert.equal(r200.jsonBody.queuePaused, null);
  } finally {
    resetStoreForTest();
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
  }
});

async function setupInteractiveSessionForSettle(store, { sessionId = 's_atomic', hostId = 'h1', turnId = 't_active', now = Date.parse('2026-12-14T00:00:00.000Z') } = {}) {
  await store.upsertHost({
    hostId,
    adapterType: 'copilot-cli',
    status: 'online',
    workspaceTree: [],
  });
  await store.createSession({ sessionId, memberId: 'owner', hostId });
  await store.appendMessage(sessionId, {
    messageId: `m_user_${turnId}`,
    turnId,
    role: 'user',
    content: 'primary task',
    senderId: 'owner',
  });
  await store.updateSession(sessionId, {
    queuedTurns: [{
      id: 'q_follow',
      sessionId,
      prompt: 'follow-up task must not dispatch before recovery',
      attachments: [],
      replyTo: null,
      model: '',
      clientItemId: 'c_follow',
      createdBy: 'owner',
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
    }],
    queueActiveTurns: {
      [turnId]: { hostId, memberId: 'owner', createdAt: new Date(now).toISOString() },
    },
  });
  return { sessionId, hostId, turnId, now };
}

function withTestMembers(fn) {
  return async () => {
    const prevSecret = process.env.HUB_SESSION_SECRET;
    const prevMembers = process.env.HUB_MEMBERS_JSON;
    process.env.HUB_SESSION_SECRET = 'test-secret-for-atomic-recovery';
    process.env.HUB_MEMBERS_JSON = JSON.stringify([
      { memberId: 'owner', role: 'owner', allowedHosts: ['*'], displayName: 'Owner' },
    ]);
    try {
      await fn();
    } finally {
      resetStoreForTest();
      if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
      else process.env.HUB_SESSION_SECRET = prevSecret;
      if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
      else process.env.HUB_MEMBERS_JSON = prevMembers;
    }
  };
}

test('Atomic settle: concurrent drain racing settleSessionQueue dispatches zero follow-up turns', withTestMembers(async () => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const { sessionId, hostId, turnId, now } = await setupInteractiveSessionForSettle(store, { sessionId: 's_race' });
  const receipt = await store.appendMessage(sessionId, {
    messageId: 'm_fail_race',
    turnId,
    role: 'system',
    status: 'failed',
    failurePhase: 'mid_turn',
    zeroSideEffect: false,
    content: 'mid-turn timeout',
  });

  const origMutate = store.mutateSession.bind(store);
  let mutateCalls = 0;
  let raceDrained = false;
  store.mutateSession = async (sid, mutator, opts) => {
    const res = await origMutate(sid, mutator, opts);
    mutateCalls += 1;
    if (sid === sessionId && mutateCalls === 1 && !raceDrained) {
      raceDrained = true;
      await drainSessionQueue(store, sessionId, { now });
    }
    return res;
  };

  await settleSessionQueue(store, sessionId, [turnId], hostId, { receipt, now });

  const pending = await store.listPendingTurns(hostId);
  assert.equal(pending.length, 0, 'racing drain must dispatch zero follow-up turns');
  const after = await store.getSession(sessionId);
  assert.equal(Object.keys(after.queueActiveTurns || {}).length, 0);
  assert.equal(after.queuePaused?.reason, 'mid_turn');
  assert.equal(after.queuedTurns.length, 1);
  assert.equal(after.queuedTurns[0].id, 'q_follow');
}));

test('Atomic settle: commit failure keeps active turn and skips drain; retry after recovery commits once without follow-up dispatch', withTestMembers(async () => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const { sessionId, hostId, turnId, now } = await setupInteractiveSessionForSettle(store, { sessionId: 's_commit_fail' });
  const receipt = await store.appendMessage(sessionId, {
    messageId: 'm_fail_commit',
    turnId,
    role: 'system',
    status: 'failed',
    failurePhase: 'mid_turn',
    zeroSideEffect: false,
    content: 'mid-turn crash',
  });

  const origMutate = store.mutateSession.bind(store);
  let failWrites = true;
  store.mutateSession = async (sid, mutator, opts) => {
    if (sid === sessionId && failWrites) {
      throw new Error('Injected Table 503 commit failure');
    }
    return origMutate(sid, mutator, opts);
  };

  await assert.rejects(
    () => settleSessionQueue(store, sessionId, [turnId], hostId, { receipt, now }),
    /Injected Table 503 commit failure/,
  );

  failWrites = false;
  const duringFailure = await store.getSession(sessionId);
  assert.ok(duringFailure.queueActiveTurns[turnId], 'active turn must remain when atomic settle fails');
  assert.equal(await drainSessionQueue(store, sessionId, { now }), null);
  assert.equal((await store.listPendingTurns(hostId)).length, 0);

  await recoverHostQueues(store, hostId, { idle: true, now: now + 1000 });
  assert.equal((await store.listPendingTurns(hostId)).length, 0);
  const after = await store.getSession(sessionId);
  assert.equal(Object.keys(after.queueActiveTurns || {}).length, 0);
  assert.equal(after.queuePaused?.reason, 'mid_turn');
  assert.equal(after.queuedTurns.length, 1);
  assert.equal(after.queuedTurns[0].id, 'q_follow');
}));

test('Atomic settle: dropped response after commit commits pause/retry atomically, skips drain, and retry does not replay', withTestMembers(async () => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const { sessionId, hostId, turnId, now } = await setupInteractiveSessionForSettle(store, { sessionId: 's_drop_resp' });
  const receipt = await store.appendMessage(sessionId, {
    messageId: 'm_fail_drop',
    turnId,
    role: 'system',
    status: 'failed',
    failurePhase: 'pre_start',
    zeroSideEffect: true,
    content: 'SDK startup timeout',
  });

  const origMutate = store.mutateSession.bind(store);
  let dropNextResponse = true;
  store.mutateSession = async (sid, mutator, opts) => {
    const res = await origMutate(sid, mutator, opts);
    if (sid === sessionId && dropNextResponse) {
      dropNextResponse = false;
      throw new Error('ECONNRESET: dropped response after server commit');
    }
    return res;
  };

  await assert.rejects(
    () => settleSessionQueue(store, sessionId, [turnId], hostId, { receipt, now }),
    /dropped response after server commit/,
  );

  const mid = await store.getSession(sessionId);
  assert.equal(Object.keys(mid.queueActiveTurns || {}).length, 0);
  assert.equal(mid.queuedTurns.length, 2, 'retry item must be committed atomically with active removal');
  assert.equal(mid.queuedTurns[0].retryOfTurnId, turnId);
  assert.equal(mid.queuedTurns[1].id, 'q_follow');
  assert.equal((await store.listPendingTurns(hostId)).length, 0, 'must not drain after unconfirmed settle');

  await settleSessionQueue(store, sessionId, [turnId], hostId, { receipt, now: now + 1000 });
  const afterReplay = await store.getSession(sessionId);
  assert.equal(afterReplay.queuedTurns.length, 2);
  assert.equal(afterReplay.queuedTurns.filter((q) => q.retryOfTurnId === turnId).length, 1);
  assert.equal((await store.listPendingTurns(hostId)).length, 0, 'notBeforeAt still blocks dispatch');

  await drainSessionQueue(store, sessionId, { now: now + 5000 });
  await drainSessionQueue(store, sessionId, { now: now + 6000 });
  const pending = await store.listPendingTurns(hostId);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].envelope.payload.prompt, 'primary task');
}));

test('Recover actions (resume_interrupted and skip_and_continue) never replay on stale turnId or concurrent calls', async () => {
  const f = makeFixture();
  await f.store.createSession({ sessionId: 's_noreplay', memberId: 'owner', hostId: 'h1' });
  await f.store.appendMessage('s_noreplay', {
    messageId: 'm_u1',
    turnId: 't_1',
    role: 'user',
    content: 'first task',
    senderId: 'owner',
  });
  await f.service.mutate('s_noreplay', f.member, 'POST', '', { prompt: 'second task', clientItemId: 'c_2' });
  await f.store.updateSession('s_noreplay', {
    queueActiveTurns: { t_1: { hostId: 'h1', memberId: 'owner' } },
  });
  const fail1 = await f.store.appendMessage('s_noreplay', {
    messageId: 'm_f1',
    turnId: 't_1',
    role: 'system',
    status: 'failed',
    failurePhase: 'mid_turn',
    zeroSideEffect: false,
    content: 'interrupted 1',
  });
  await f.service.settle('s_noreplay', ['t_1'], 'h1', {
    failureRecovery: { turnId: 't_1', receipt: fail1, activeTurn: { hostId: 'h1', memberId: 'owner' } },
  });

  await Promise.all([
    f.service.recover('s_noreplay', f.member, { action: 'resume_interrupted', turnId: 't_1' }),
    f.service.recover('s_noreplay', f.member, { action: 'resume_interrupted', turnId: 't_1' }),
  ]);
  assert.equal(f.sent.length, 1, 'concurrent resume_interrupted must not double-dispatch');

  const resumedTurnId = f.sent[0].envelope.turnId;
  const fail2 = await f.store.appendMessage('s_noreplay', {
    messageId: 'm_f2',
    turnId: resumedTurnId,
    role: 'system',
    status: 'failed',
    failurePhase: 'mid_turn',
    zeroSideEffect: false,
    content: 'interrupted 2',
  });
  await f.service.settle('s_noreplay', [resumedTurnId], 'h1', {
    failureRecovery: { turnId: resumedTurnId, receipt: fail2 },
  });
  assert.equal((await f.store.getSession('s_noreplay')).queuePaused?.interruptedTurnId, resumedTurnId);

  await f.service.recover('s_noreplay', f.member, { action: 'resume_interrupted', turnId: 't_1' });
  const afterStale = await f.store.getSession('s_noreplay');
  assert.equal(afterStale.queuePaused?.interruptedTurnId, resumedTurnId, 'stale recover must not clear later pause');
  assert.equal(afterStale.queuedTurns.length, 1);
  assert.equal(afterStale.queuedTurns[0].prompt, 'second task');
  assert.equal(f.sent.length, 1, 'stale recover must not replay t_1');

  await Promise.all([
    f.service.recover('s_noreplay', f.member, { action: 'skip_and_continue' }),
    f.service.recover('s_noreplay', f.member, { action: 'skip_and_continue' }),
  ]);
  assert.equal(f.sent.length, 2, 'concurrent skip_and_continue must dispatch next task exactly once');
  assert.equal(f.sent[1].envelope.payload.prompt, 'second task');
});

test('Atomic settle: pre_start zeroSideEffect near MAX_QUEUE_CHARS falls back to Tier 2 pause without wedging settle or heartbeat', withTestMembers(async () => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const now = Date.parse('2026-12-14T00:00:00.000Z');
  const sessionId = 's_budget_pause';
  const hostId = 'h1';
  const turnId = 't_big_prestart';
  await store.upsertHost({ hostId, adapterType: 'copilot-cli', status: 'online', workspaceTree: [] });
  await store.createSession({ sessionId, memberId: 'owner', hostId });
  await store.appendMessage(sessionId, {
    messageId: 'm_u_big',
    turnId,
    role: 'user',
    content: 'A'.repeat(4000),
    senderId: 'owner',
  });
  const bigQueued = Array.from({ length: 4 }, (_, idx) => ({
    id: `q_big_${idx}`,
    sessionId,
    prompt: 'B'.repeat(6800),
    attachments: [],
    replyTo: null,
    model: '',
    clientItemId: `c_big_${idx}`,
    createdBy: 'owner',
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  }));
  await store.updateSession(sessionId, {
    queuedTurns: bigQueued,
    queueActiveTurns: { [turnId]: { hostId, memberId: 'owner', createdAt: new Date(now).toISOString() } },
  });
  const receipt = await store.appendMessage(sessionId, {
    messageId: 'm_err_big',
    turnId,
    role: 'system',
    status: 'failed',
    failurePhase: 'pre_start',
    zeroSideEffect: true,
    content: 'SDK startup timeout near queue budget',
  });

  // Must not throw 413 or wedge; must atomically remove active and pause with zeroSideEffect=true
  await settleSessionQueue(store, sessionId, [turnId], hostId, { receipt, now });
  const after = await store.getSession(sessionId);
  assert.equal(Object.keys(after.queueActiveTurns || {}).length, 0);
  assert.equal(after.queuedTurns.length, 4, 'queuedTurns must stay within MAX_QUEUE_CHARS');
  assert.equal(after.queuePaused?.zeroSideEffect, true);
  assert.equal(after.queuePaused?.failurePhase, 'pre_start');
  assert.equal((await store.listPendingTurns(hostId)).length, 0, 'must dispatch zero follow-up turns');

  // Heartbeat recovery does not wedge or dispatch follow-up turns
  await recoverHostQueues(store, hostId, { idle: true, now: now + 1000 });
  assert.equal((await store.listPendingTurns(hostId)).length, 0);
}));

test('Atomic settle: session at or above MAX_SESSION_CHARS still pauses on pre_start fallback and mid_turn without 413 wedge', withTestMembers(async () => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const now = Date.parse('2026-12-14T00:00:00.000Z');
  const hostId = 'h1';
  await store.upsertHost({ hostId, adapterType: 'copilot-cli', status: 'online', workspaceTree: [] });

  for (const [sessionId, failurePhase, zeroSideEffect] of [
    ['s_max_sess_pre', 'pre_start', true],
    ['s_max_sess_mid', 'mid_turn', false],
  ]) {
    const turnId = `t_${sessionId}`;
    await store.createSession({ sessionId, memberId: 'owner', hostId });
    await store.appendMessage(sessionId, {
      messageId: `m_u_${sessionId}`,
      turnId,
      role: 'user',
      content: 'task prompt',
      senderId: 'owner',
    });
    await store.updateSession(sessionId, {
      largeNonQueueMetadata: 'X'.repeat(281000),
      queuedTurns: [{
        id: `q_${sessionId}`,
        sessionId,
        prompt: 'follow-up must wait',
        attachments: [],
        replyTo: null,
        model: '',
        clientItemId: `c_${sessionId}`,
        createdBy: 'owner',
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
      }],
      queueActiveTurns: { [turnId]: { hostId, memberId: 'owner', createdAt: new Date(now).toISOString() } },
    });
    const receipt = await store.appendMessage(sessionId, {
      messageId: `m_err_${sessionId}`,
      turnId,
      role: 'system',
      status: 'failed',
      failurePhase,
      zeroSideEffect,
      content: 'failure on oversized session',
    });

    await settleSessionQueue(store, sessionId, [turnId], hostId, { receipt, now });
    const after = await store.getSession(sessionId);
    assert.equal(Object.keys(after.queueActiveTurns || {}).length, 0);
    assert.equal(after.queuePaused?.interruptedTurnId, turnId);
    assert.equal(after.queuePaused?.zeroSideEffect, zeroSideEffect);
    assert.equal(after.queuedTurns.length, 1);
    assert.equal((await store.listPendingTurns(hostId)).length, 0);
  }

  await recoverHostQueues(store, hostId, { idle: true, now: now + 1000 });
  assert.equal((await store.listPendingTurns(hostId)).length, 0);
}));
