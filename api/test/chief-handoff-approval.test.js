'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  handleChiefHandoff, handleListHumanDecisions, handleResolveHumanDecision, handlePubsubCommand, signSessionToken,
  buildDeferredChiefHandoffRunId, createDeferredChiefHandoffApproval, resolveChiefHandoffApproval, HOST_TOKEN,
  makeRequest, setupFixture,
} = require('./chief-handoff-fixture');

test('deferred handoff only invalidates the authorized Decision Inboxes after persisting the card and run', async (t) => {
  const store = await setupFixture(t);
  const members = JSON.parse(process.env.HUB_MEMBERS_JSON);
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    ...members,
    { memberId: 'owner-2', role: 'owner' },
    { memberId: 'family-1', role: 'family' },
  ]);
  const events = [];
  const runId = buildDeferredChiefHandoffRunId('s_ordinary', 't_voice_live');
  const decisionIdsAtNotify = [];
  const input = {
    hostAuth: { hostId: 'host-a' },
    sourceSession: await store.getSession('s_ordinary'),
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_voice_live',
    chiefSession: await store.getSession('s_chief'),
    member: members[0],
    summary: 'Synthetic deferred handoff',
    prompt: 'Only Chief should see this prompt after approval.',
    sendToGroup: async ({ group, message }) => {
      events.push({ group, type: message.type, payload: message.payload, sessionId: message.sessionId });
      decisionIdsAtNotify.push((await store.getSuperMasterRun(runId))?.decisionId);
      return { sent: true };
    },
  };
  const deferred = await createDeferredChiefHandoffApproval(store, input);
  assert.equal(deferred.status, 202);
  assert.deepEqual(events.sort((a, b) => a.group.localeCompare(b.group)), [
    { group: 'member:owner-1', type: 'decision.inbox.changed', payload: {}, sessionId: undefined },
    { group: 'member:owner-2', type: 'decision.inbox.changed', payload: {}, sessionId: undefined },
  ]);
  assert.deepEqual(decisionIdsAtNotify, [deferred.jsonBody.decisionId, deferred.jsonBody.decisionId]);
  const readInbox = (memberId) => handleListHumanDecisions({
    headers: { cookie: `hub_session=${signSessionToken(memberId)}` },
    url: 'http://localhost/api/decisions?status=all',
  });
  const ownerInbox = (await readInbox('owner-2')).jsonBody;
  assert.equal(ownerInbox.pendingCount, 1);
  assert.equal(ownerInbox.decisions[0].category, 'chief_handoff');
  assert.equal((await readInbox('family-1')).jsonBody.pendingCount, 0);
  const replay = await createDeferredChiefHandoffApproval(store, input);
  assert.equal(replay.jsonBody.decisionId, deferred.jsonBody.decisionId);
  assert.equal(events.length, 2);
  assert.equal((await store.listMessages('s_ordinary', 20)).length, 0);
  assert.equal((await store.listMessages('s_chief', 20)).length, 0);
});

test('Option B deferred approval creates Decision Inbox card without dispatching, then dispatches to Chief on owner approval (and rejects/retries cleanly)', async (t) => {
  const store = await setupFixture(t);
  const ownerCookie = `hub_session=${signSessionToken('owner-1')}`;

  // 1. Submit deferred action handoff (as from a readonly StackChan voice front-desk session)
  const deferred = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_voice_1',
    summary: '给网页端加上会话改名功能',
    prompt: '请让合适节点在 web/ 中实现会话改名并跑完验证提 PR。',
    scope: 'action',
    userApproved: false,
    deferApproval: true,
  }));
  assert.equal(deferred.status, 202);
  assert.equal(deferred.jsonBody.pendingApproval, true);
  assert.equal(deferred.jsonBody.status, 'pending_approval');
  assert.match(deferred.jsonBody.runId, /^chh_/);
  assert.match(deferred.jsonBody.approvalId, /^apr_chh_/);
  assert.ok(deferred.jsonBody.decisionId);

  // Chief must NOT have received any turn yet before human approval
  assert.equal((await store.listMessages('s_chief', 20)).length, 0);

  // Same turn replay is idempotent (no duplicate Decision Inbox card)
  const replay = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_voice_1',
    summary: '给网页端加上会话改名功能',
    prompt: '重复触发',
    scope: 'action',
    userApproved: false,
    deferApproval: true,
  }));
  assert.equal(replay.status, 202);
  assert.equal(replay.jsonBody.deduplicated, true);
  assert.equal(replay.jsonBody.runId, deferred.jsonBody.runId);
  assert.equal(replay.jsonBody.decisionId, deferred.jsonBody.decisionId);

  // Decision Inbox exposes the pending chief_handoff item to the signed-in owner
  const listed = await handleListHumanDecisions({
    headers: { cookie: ownerCookie },
    url: 'http://localhost/api/decisions?status=pending',
  });
  assert.equal(listed.status, 200);
  const dec = listed.jsonBody.decisions.find((d) => d.decisionId === deferred.jsonBody.decisionId);
  assert.ok(dec);
  assert.equal(dec.category, 'chief_handoff');
  assert.equal(dec.chiefHandoffRunId, deferred.jsonBody.runId);

  // Host token MUST NOT be able to self-approve or close its own deferred chief_handoff (fail-closed 403)
  const hostApproveAttempt = await handleResolveHumanDecision({
    headers: { authorization: `Bearer ${HOST_TOKEN}` },
    params: { decisionId: deferred.jsonBody.decisionId },
    json: async () => ({ sessionId: 's_ordinary', optionId: 'allowed-once' }),
  });
  assert.equal(hostApproveAttempt.status, 403);
  assert.equal((await store.listMessages('s_chief', 20)).length, 0);

  // Create a second deferred handoff for real owner approval across Chief phase rollover + archived source session
  const deferred2 = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_voice_2',
    summary: '修复登录页移动端溢出',
    prompt: '请安排节点修复 360px 溢出并验证。',
    scope: 'action',
    userApproved: false,
    deferApproval: true,
  }));
  assert.equal(deferred2.status, 202);

  // Simulate Chief rolling over to Phase 2 AND StackChan source session rolling over/archiving before owner clicks Approve
  await store.updateSession('s_chief', { archivedAt: new Date().toISOString(), nextSessionId: 's_chief_p2' });
  await store.createSession({
    sessionId: 's_chief_p2',
    hostId: 'host-b',
    memberId: 'owner-1',
    isSuperMaster: true,
    previousSessionId: 's_chief',
    title: 'Chief P2',
  });
  await store.updateSession('s_ordinary', { archivedAt: new Date().toISOString() });

  const approveRequest = {
    headers: { cookie: ownerCookie },
    params: { decisionId: deferred2.jsonBody.decisionId },
    json: async () => ({ optionId: 'allowed-once' }),
  };
  const inboxUpdates = [];
  const sendToGroupImpl = async ({ group, message }) => {
    const inbox = await handleListHumanDecisions({
      headers: { cookie: ownerCookie },
      url: 'http://localhost/api/decisions?status=all',
    });
    inboxUpdates.push({
      group, type: message.type,
      wake: inbox.jsonBody.decisions.find((d) => d.decisionId === deferred2.jsonBody.decisionId)?.wakeStatus,
    });
    return { sent: true };
  };
  const approvals = await Promise.all([approveRequest, approveRequest].map((request) =>
    handleResolveHumanDecision(request, { sendToGroupImpl })));
  const approved = approvals.find((res) => !res.jsonBody.alreadyResolved);
  assert.equal(approved.status, 200);
  assert.equal(approved.jsonBody.sessionWakeStatus, 'dispatched');
  assert.ok(approved.jsonBody.wakeTurnId);
  assert.equal(approved.jsonBody.turnDispatched, true);
  assert.equal(approvals.filter((res) => res.jsonBody.alreadyResolved).length, 1);
  assert.deepEqual(inboxUpdates, [{ group: 'member:owner-1', type: 'decision.inbox.changed', wake: 'dispatched' }]);

  // Chief Phase 2 received the turn with structured handoff prompt; archived source was NOT woken
  const chiefP2Msgs = await store.listMessages('s_chief_p2', 20);
  assert.equal(chiefP2Msgs.length, 1);
  assert.match(chiefP2Msgs[0].content, /修复登录页移动端溢出/);

  // Re-open s_ordinary for rejection & legacy approval tests
  await store.updateSession('s_ordinary', { archivedAt: '' });

  // Rejection closes run & Decision Inbox cleanly without dispatching to Chief
  const deferred3 = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_voice_3',
    summary: '不要执行这个任务',
    prompt: '拒绝测试',
    scope: 'action',
    userApproved: false,
    deferApproval: true,
  }));
  const rejected = await handleResolveHumanDecision({
    headers: { cookie: ownerCookie },
    params: { decisionId: deferred3.jsonBody.decisionId },
    json: async () => ({ optionId: 'rejected' }),
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.jsonBody.sessionWakeStatus, 'host_synced');
  const rejectedRun = await store.getSuperMasterRun(deferred3.jsonBody.runId);
  assert.equal(rejectedRun.status, 'rejected');
  assert.equal((await store.listMessages('s_chief_p2', 20)).length, 1);
  assert.equal(rejected.jsonBody.writeBackOk, true);
  assert.equal((await store.getSession('s_ordinary')).queuedTurns?.length || 0, 0);

  // Older clients may still send a decision for an already rendered approval.
  const deferred4 = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_voice_4',
    summary: '内联卡片批准转交',
    prompt: '请 Chief 安排检查 CI。',
    scope: 'action',
    userApproved: false,
    deferApproval: true,
  }));
  const inlineRes = await handlePubsubCommand({
    headers: { cookie: ownerCookie },
    json: async () => ({
      type: 'turn.approval_decision',
      hostId: 'host-a',
      sessionId: 's_ordinary',
      turnId: 't_voice_4',
      payload: { approvalId: deferred4.jsonBody.approvalId, decision: 'allowed-once' },
    }),
  });
  assert.equal(inlineRes.status, 202);
  assert.equal(inlineRes.jsonBody.ok, true);
  assert.ok(['dispatched', 'queued'].includes(inlineRes.jsonBody.status));
  const afterInline = await handleListHumanDecisions({
    headers: { cookie: ownerCookie },
    url: 'http://localhost/api/decisions?status=resolved',
  });
  const syncedDec = afterInline.jsonBody.decisions.find((d) => d.decisionId === deferred4.jsonBody.decisionId);
  assert.equal(syncedDec?.status, 'resolved');
  assert.ok(['dispatched', 'queued'].includes(syncedDec?.wakeStatus));
});

test('Critic R1 regressions: AzureStorageStore mutateSuperMasterRun parity, cross-surface dispatch_failed reconciliation, and reject-race terminal handling', async (t) => {
  const { AzureStorageStore } = require('../src/lib/azureStorageStore');

  // Finding 1 regression: AzureStorageStore.mutateSuperMasterRun must succeed on chief_handoff runs (both with results:[] and legacy runs omitting results)
  const rows = new Map();
  let etagCounter = 1;
  const fakeTable = {
    async upsertEntity(entity) {
      rows.set(`${entity.partitionKey}|${entity.rowKey}`, { ...entity, etag: `e_${etagCounter++}`, timestamp: new Date().toISOString() });
    },
    async getEntity(pk, rk) {
      const hit = rows.get(`${pk}|${rk}`);
      if (!hit) { const err = new Error('Not found'); err.statusCode = 404; throw err; }
      return { ...hit };
    },
    async updateEntity(entity, _mode, opts) {
      const key = `${entity.partitionKey}|${entity.rowKey}`;
      const cur = rows.get(key);
      if (!cur || (opts?.etag && opts.etag !== cur.etag)) { const err = new Error('Conflict'); err.statusCode = 412; throw err; }
      rows.set(key, { ...entity, etag: `e_${etagCounter++}`, timestamp: new Date().toISOString() });
    },
  };
  const azStore = Object.create(AzureStorageStore.prototype);
  azStore._ensureInit = async () => {};
  azStore.sessionsTable = fakeTable;
  await azStore.saveSuperMasterRun({ runId: 'chh_az_legacy', kind: 'chief_handoff', status: 'pending_approval' });
  const mutatedLegacy = await azStore.mutateSuperMasterRun('chh_az_legacy', (latest) => ({ ...latest, status: 'dispatching' }));
  assert.equal(mutatedLegacy.status, 'dispatching');
  const mutatedRejected = await azStore.mutateSuperMasterRun('chh_az_legacy', (latest) => ({ ...latest, status: 'rejected' }));
  assert.equal(mutatedRejected.status, 'rejected');

  // Finding 3a + 3b regressions on MemoryStore
  const store = await setupFixture(t);
  const ownerCookie = `hub_session=${signSessionToken('owner-1')}`;

  // (a) Transient dispatch failure -> retry_wake recovers cleanly & inline reject cannot flip dispatch_failed to rejected
  const dFail = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_retry_1',
    summary: '瞬断后可重试转交',
    prompt: '请 Chief 安排处理',
    scope: 'action',
    userApproved: false,
    deferApproval: true,
  }));
  // Archive Chief temporarily so first Decision Inbox approval fails with dispatch_failed
  await store.updateSession('s_chief', { archivedAt: new Date().toISOString() });
  const firstTry = await handleResolveHumanDecision({
    headers: { cookie: ownerCookie },
    params: { decisionId: dFail.jsonBody.decisionId },
    json: async () => ({ optionId: 'allowed-once' }),
  });
  assert.equal(firstTry.status, 200);
  assert.equal(firstTry.jsonBody.sessionWakeStatus, 'dispatch_failed');

  // Mark run dispatch_failed (simulating mid-dispatch error) and confirm inline reject CANNOT overwrite it
  await store.mutateSuperMasterRun(dFail.jsonBody.runId, (latest) => ({ ...latest, status: 'dispatch_failed', error: 'temporary' }));
  const inlineRejectOnFailed = await handlePubsubCommand({
    headers: { cookie: ownerCookie },
    json: async () => ({
      type: 'turn.approval_decision',
      hostId: 'host-a',
      sessionId: 's_ordinary',
      turnId: 't_retry_1',
      payload: { approvalId: dFail.jsonBody.approvalId, decision: 'rejected' },
    }),
  });
  assert.equal(inlineRejectOnFailed.status, 202);
  assert.equal((await store.getSuperMasterRun(dFail.jsonBody.runId)).status, 'dispatch_failed');

  // Restore Chief and verify inline Approve reconciles Decision Inbox wakeStatus from dispatch_failed -> dispatched
  await store.updateSession('s_chief', { archivedAt: '' });
  const inlineRecover = await handlePubsubCommand({
    headers: { cookie: ownerCookie },
    json: async () => ({
      type: 'turn.approval_decision',
      hostId: 'host-a',
      sessionId: 's_ordinary',
      turnId: 't_retry_1',
      payload: { approvalId: dFail.jsonBody.approvalId, decision: 'allowed-once' },
    }),
  });
  assert.equal(inlineRecover.status, 202);
  assert.ok(['dispatched', 'queued'].includes(inlineRecover.jsonBody.status));
  const afterRecoverList = await handleListHumanDecisions({
    headers: { cookie: ownerCookie },
    url: 'http://localhost/api/decisions?status=resolved',
  });
  const recoveredDec = afterRecoverList.jsonBody.decisions.find((d) => d.decisionId === dFail.jsonBody.decisionId);
  assert.ok(['dispatched', 'queued'].includes(recoveredDec?.wakeStatus), `expected reconciled wakeStatus, got ${recoveredDec?.wakeStatus}`);
  assert.equal(recoveredDec?.wakeError || '', '');

  // (b) retry_wake from Decision Inbox recovers dispatch_failed directly
  const dRetryInbox = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_retry_2',
    summary: '待你拍板重试恢复',
    prompt: '请 Chief 安排处理 2',
    scope: 'action',
    userApproved: false,
    deferApproval: true,
  }));
  await store.updateSession('s_chief', { archivedAt: new Date().toISOString() });
  const failRes = await handleResolveHumanDecision({
    headers: { cookie: ownerCookie },
    params: { decisionId: dRetryInbox.jsonBody.decisionId },
    json: async () => ({ optionId: 'allowed-once' }),
  });
  assert.equal(failRes.jsonBody.sessionWakeStatus, 'dispatch_failed');
  await store.updateSession('s_chief', { archivedAt: '' });
  const retryRequest = {
    headers: { cookie: ownerCookie },
    params: { decisionId: dRetryInbox.jsonBody.decisionId },
    json: async () => ({ action: 'retry_wake' }),
  };
  const retryRes = await handleResolveHumanDecision(retryRequest);
  assert.equal(retryRes.status, 200);
  assert.ok(['dispatched', 'queued'].includes(retryRes.jsonBody.sessionWakeStatus));
  assert.ok(retryRes.jsonBody.wakeTurnId);
  const retriedAgain = await handleResolveHumanDecision(retryRequest);
  assert.equal(retriedAgain.jsonBody.alreadyWoken, true);
  assert.equal(retriedAgain.jsonBody.wakeTurnId, retryRes.jsonBody.wakeTurnId);
  assert.equal((await store.getSuperMasterRun(dRetryInbox.jsonBody.runId)).handoffTurnId, retryRes.jsonBody.wakeTurnId);

  // (c) Inline reject racing ahead of Decision Inbox Approve settles cleanly as host_synced (no infinite dispatch_failed loop)
  const dRace = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_race_reject',
    summary: '并发拒绝竞态测试',
    prompt: '并发拒绝测试',
    scope: 'action',
    userApproved: false,
    deferApproval: true,
  }));
  // Simulate inline rejection winning on the run record before Decision Inbox processes Approve
  const member = { memberId: 'owner-1', role: 'owner', displayName: 'Owner' };
  const raceReject = await resolveChiefHandoffApproval({
    store,
    runId: dRace.jsonBody.runId,
    member,
    decision: 'rejected',
    fromInbox: true, // keep Decision Inbox pending to simulate race with an incoming Inbox Approve
  });
  assert.equal(raceReject.ok, true);
  assert.equal(raceReject.status, 'rejected');
  const lateInboxApprove = await handleResolveHumanDecision({
    headers: { cookie: ownerCookie },
    params: { decisionId: dRace.jsonBody.decisionId },
    json: async () => ({ optionId: 'allowed-once' }),
  });
  assert.equal(lateInboxApprove.status, 200);
  assert.equal(lateInboxApprove.jsonBody.sessionWakeStatus, 'host_synced');
});
