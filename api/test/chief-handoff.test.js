'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

const origLoad = Module._load;
const routes = new Map();
Module._load = function (name, ...args) {
  return name === '@azure/functions' ? { app: { http(name, route) { routes.set(name, route); } } } : origLoad.call(this, name, ...args);
};
require('../src/functions/superMasterProjects');
const { handleChiefHandoff, handleChiefHandoffReadback } = require('../src/functions/chiefHandoff');
const { handleListHumanDecisions, handleResolveHumanDecision } = require('../src/functions/decisions');
const { handlePubsubCommand } = require('../src/functions/pubsub');
const { signSessionToken } = require('../src/lib/auth');
const { buildDeferredChiefHandoffRunId, createDeferredChiefHandoffApproval, resolveChiefHandoffApproval } = require('../src/lib/chiefHandoffApproval');
require('../src/functions/sessions');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
Module._load = origLoad;

const HOST_TOKEN = 'synthetic-host-token-handoff-test';

function makeRequest(body, token = HOST_TOKEN) {
  return {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    json: async () => body,
  };
}

async function setupFixture(t, { withChief = true } = {}) {
  const prevEnv = {
    HUB_SESSION_SECRET: process.env.HUB_SESSION_SECRET,
    HUB_MEMBERS_JSON: process.env.HUB_MEMBERS_JSON,
    HUB_HOST_TOKENS_JSON: process.env.HUB_HOST_TOKENS_JSON,
  };
  process.env.HUB_SESSION_SECRET = 'synthetic-handoff-secret-for-tests';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner-1', displayName: 'Owner', role: 'owner', passcode: 'p1', allowedHosts: [] },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'host-a': HOST_TOKEN,
    'host-b': 'synthetic-other-host-token',
  });
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));

  const now = new Date().toISOString();
  await store.saveAgentNode({ agentId: 'host-a', allowedMembers: ['owner-1'], displayName: 'Home Copilot' });
  await store.saveAgentNode({ agentId: 'host-b', allowedMembers: ['owner-1'], displayName: 'Chief Host' });
  await store.upsertHost({ hostId: 'host-a', adapterType: 'copilot-cli', lastSeenAt: now });
  await store.upsertHost({ hostId: 'host-b', adapterType: 'copilot-cli', lastSeenAt: now });

  await store.createSession({
    sessionId: 's_ordinary',
    hostId: 'host-a',
    memberId: 'owner-1',
    title: 'agent-practices sync',
    workspaceTitle: 'agent-practices',
  });
  await store.createSession({
    sessionId: 's_workorder',
    hostId: 'host-a',
    memberId: 'owner-1',
    workOrderId: 'wo_1',
    title: 'WO child',
  });
  if (withChief) {
    await store.createSession({
      sessionId: 's_chief',
      hostId: 'host-b',
      memberId: 'owner-1',
      isSuperMaster: true,
      title: 'Chief',
    });
  }
  return store;
}

test('handleChiefHandoff enforces host auth, source ownership, session kind, and action approval', async (t) => {
  await setupFixture(t);

  const unauth = await handleChiefHandoff(makeRequest({ sourceSessionId: 's_ordinary', sourceTurnId: 't1', summary: 's', prompt: 'p' }, ''));
  assert.equal(unauth.status, 401);

  const spoofedHost = await handleChiefHandoff(makeRequest(
    { sourceSessionId: 's_ordinary', sourceTurnId: 't1', summary: 's', prompt: 'p', scope: 'readonly' },
    'synthetic-other-host-token',
  ));
  assert.equal(spoofedHost.status, 403);
  assert.equal(spoofedHost.jsonBody.code, 'SOURCE_SESSION_FORBIDDEN');

  const fromChief = await handleChiefHandoff(makeRequest(
    { sourceSessionId: 's_chief', sourceTurnId: 't1', summary: 's', prompt: 'p', scope: 'readonly' },
    'synthetic-other-host-token',
  ));
  assert.equal(fromChief.status, 403);
  assert.equal(fromChief.jsonBody.code, 'HANDOFF_SOURCE_NOT_ALLOWED');

  const fromWo = await handleChiefHandoff(makeRequest(
    { sourceSessionId: 's_workorder', sourceTurnId: 't1', summary: 's', prompt: 'p', scope: 'readonly' },
  ));
  assert.equal(fromWo.status, 403);
  assert.equal(fromWo.jsonBody.code, 'HANDOFF_SOURCE_NOT_ALLOWED');

  const unapprovedAction = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't1',
    summary: 'Sync practices across fleet',
    prompt: 'Sync agent-practices PR #62 to all hosts',
    scope: 'action',
    userApproved: false,
  }));
  assert.equal(unapprovedAction.status, 403);
  assert.equal(unapprovedAction.jsonBody.code, 'HANDOFF_APPROVAL_REQUIRED');
});

test('a readonly Chief source can list projects but cannot create one', async (t) => {
  const store = await setupFixture(t);
  const { jsonBody: { turnId } } = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary', sourceTurnId: 't1', summary: 'Status', prompt: 'Check status', scope: 'readonly',
  }));
  const { sourceMessageId } = (await store.getSession('s_chief')).superMasterActiveTurns[turnId];
  const call = (method) => routes.get('superMasterProjects').handler({
    ...makeRequest({ name: 'Fixture', primaryRepo: 'test/fixture' }, 'synthetic-other-host-token'),
    method, url: `https://example.test/api/super-master/projects?superMasterSessionId=s_chief&sourceMessageId=${sourceMessageId}`,
  });
  assert.equal((await call('GET')).status, 200);
  assert.equal((await call('POST')).status, 403);
  assert.deepEqual(await store.listProjects('owner-1'), []);
});

test('handleChiefHandoff returns 404 when member has no active Chief session', async (t) => {
  await setupFixture(t, { withChief: false });
  const res = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't1',
    summary: 'Check fleet',
    prompt: 'Which hosts are online?',
    scope: 'readonly',
  }));
  assert.equal(res.status, 404);
  assert.equal(res.jsonBody.code, 'CHIEF_SESSION_NOT_FOUND');
});

test('handleChiefHandoff dispatches readonly and approved action handoffs to Chief with provenance', async (t) => {
  const store = await setupFixture(t);
  await store.createSession({
    sessionId: 's_chief_archived',
    hostId: 'host-b',
    memberId: 'owner-1',
    isSuperMaster: true,
    title: 'Chief (archived)',
  });
  const futureTs = new Date(Date.now() + 60_000).toISOString();
  await store.updateSession('s_chief_archived', {
    archivedAt: futureTs,
    rolloverTargetId: 's_chief',
    updatedAt: futureTs,
  });

  const readonlyRes = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_ro_1',
    summary: 'Check online hosts',
    prompt: 'List online hosts and their versions.',
    scope: 'readonly',
  }));
  assert.equal(readonlyRes.status, 202);
  assert.equal(readonlyRes.jsonBody.ok, true);
  assert.equal(readonlyRes.jsonBody.chiefSessionId, 's_chief');
  assert.equal(readonlyRes.jsonBody.scope, 'readonly');

  const pendingReadonly = await store.getPendingTurn('host-b', readonlyRes.jsonBody.turnId);
  assert.equal(pendingReadonly?.envelope?.payload?.executionMode, 'readonly');

  const actionRes = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_act_1',
    summary: 'Sync agent-practices PR #62',
    prompt: 'Sync agent-practices@main to all online hosts.',
    scope: 'action',
    userApproved: true,
  }));
  assert.equal(actionRes.status, 202);
  assert.equal(actionRes.jsonBody.ok, true);
  assert.equal(actionRes.jsonBody.scope, 'action');

  const chiefSession = await store.getSession('s_chief');
  const msgs = await store.listMessages('s_chief', 20);
  const allPrompts = [
    ...msgs.map((m) => m.content || ''),
    ...(chiefSession?.queuedTurns || []).map((q) => q.prompt || ''),
  ].join('\n');
  assert.match(allPrompts, /\[受控会话转交 · readonly · 只读查询\]/);
  assert.match(allPrompts, /\[受控会话转交 · action · 用户已确认执行\]/);
  assert.match(allPrompts, /s_ordinary/);
});

function makeReadbackRequest(turnId, sourceSessionId, token = HOST_TOKEN) {
  const qs = sourceSessionId ? `?sourceSessionId=${encodeURIComponent(sourceSessionId)}` : '';
  return {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    params: { turnId },
    url: `https://hub.example.test/api/super-master/handoff/${encodeURIComponent(turnId || '')}${qs}`,
  };
}

test('handleChiefHandoffReadback enforces auth, source ownership, receipt binding, and readonly-only scope', async (t) => {
  const store = await setupFixture(t);

  const unauth = await handleChiefHandoffReadback(makeReadbackRequest('t_1', 's_ordinary', ''));
  assert.equal(unauth.status, 401);

  const missingSource = await handleChiefHandoffReadback(makeReadbackRequest('t_1', ''));
  assert.equal(missingSource.status, 400);

  const wrongHost = await handleChiefHandoffReadback(makeReadbackRequest('t_1', 's_ordinary', 'synthetic-other-host-token'));
  assert.equal(wrongHost.status, 403);
  assert.equal(wrongHost.jsonBody.code, 'SOURCE_SESSION_FORBIDDEN');

  const unknownTurn = await handleChiefHandoffReadback(makeReadbackRequest('t_nonexistent', 's_ordinary'));
  assert.equal(unknownTurn.status, 404);
  assert.equal(unknownTurn.jsonBody.code, 'HANDOFF_NOT_FOUND');

  // Approved action handoffs ARE readable via readback endpoint with scope='action'
  const actionRes = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_act_rb',
    summary: 'Action handoff',
    prompt: 'Execute something',
    scope: 'action',
    userApproved: true,
  }));
  assert.equal(actionRes.status, 202);
  assert.ok(actionRes.jsonBody.turnId);

  const actionRunning = await handleChiefHandoffReadback(makeReadbackRequest(actionRes.jsonBody.turnId, 's_ordinary'));
  assert.equal(actionRunning.status, 200);
  assert.equal(actionRunning.jsonBody.scope, 'action');
  assert.equal(actionRunning.jsonBody.status, 'running');

  // Replaying the same sourceTurnId with scope='readonly' must NEVER downgrade the action receipt's scope
  await store.updateSession('s_chief', {
    superMasterActiveTurns: { t_followup_bg_replay: { hostId: 'host-b', createdAt: new Date().toISOString() } },
  });
  const queuedAction = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_same_turn_replay',
    summary: 'Queued action handoff',
    prompt: 'Execute queued action',
    scope: 'action',
    userApproved: true,
  }));
  assert.equal(queuedAction.status, 202);
  assert.ok(queuedAction.jsonBody.turnId);
  await store.appendMessage('s_chief', {
    messageId: 'm_action_reply',
    turnId: queuedAction.jsonBody.turnId,
    role: 'assistant',
    content: 'APPROVED_ACTION_OUTPUT',
  });
  const readonlyReplay = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_same_turn_replay',
    summary: 'Readonly replay attempt',
    prompt: 'Attempt downgrade',
    scope: 'readonly',
  }));
  assert.equal(readonlyReplay.status, 202);
  assert.notEqual(readonlyReplay.jsonBody.turnId, queuedAction.jsonBody.turnId);
  const actionDone = await handleChiefHandoffReadback(makeReadbackRequest(queuedAction.jsonBody.turnId, 's_ordinary'));
  assert.equal(actionDone.status, 200);
  assert.equal(actionDone.jsonBody.scope, 'action');
  assert.equal(actionDone.jsonBody.status, 'completed');
  assert.equal(actionDone.jsonBody.reply, 'APPROVED_ACTION_OUTPUT');

  // Unrelated Chief messages must never be returned
  await store.appendMessage('s_chief', {
    messageId: 'm_secret_chief',
    turnId: 't_unrelated_chief_turn',
    role: 'assistant',
    content: 'SENSITIVE_CHIEF_CONTEXT',
  });
  const unrelated = await handleChiefHandoffReadback(makeReadbackRequest('t_unrelated_chief_turn', 's_ordinary'));
  assert.equal(unrelated.status, 404);
});

test('handleChiefHandoffReadback tracks running -> completed reply and queued turns accurately', async (t) => {
  const store = await setupFixture(t);

  // Dispatch readonly handoff (runs immediately since Chief is idle)
  const roRes = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_ro_rb_1',
    summary: 'Check host offline reason',
    prompt: 'Inspect host-a telemetry.',
    scope: 'readonly',
  }));
  assert.equal(roRes.status, 202);
  const handoffTurnId = roRes.jsonBody.turnId;
  assert.ok(handoffTurnId);

  // While running (pending turn / queueActiveTurns exists, no assistant message yet)
  const running = await handleChiefHandoffReadback(makeReadbackRequest(handoffTurnId, 's_ordinary'));
  assert.equal(running.status, 200);
  assert.equal(running.jsonBody.status, 'running');
  assert.equal(running.jsonBody.reply, null);

  // Second readonly handoff while Chief has an active background wake -> stays queued with resolved turnId
  await store.updateSession('s_chief', {
    superMasterActiveTurns: { t_followup_bg_1: { hostId: 'host-b', createdAt: new Date().toISOString() } },
  });
  const queuedRes = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_ro_rb_2',
    summary: 'Queued readonly check',
    prompt: 'Check second host.',
    scope: 'readonly',
  }));
  assert.equal(queuedRes.status, 202);
  assert.equal(queuedRes.jsonBody.queued, true);
  assert.ok(queuedRes.jsonBody.turnId, 'queued handoff must resolve deterministic turnId');

  const queuedStatus = await handleChiefHandoffReadback(makeReadbackRequest(queuedRes.jsonBody.turnId, 's_ordinary'));
  assert.equal(queuedStatus.status, 200);
  assert.equal(queuedStatus.jsonBody.status, 'queued');
  assert.equal(queuedStatus.jsonBody.reply, null);

  // Add an unrelated Chief message and then the matching assistant reply for the first turn
  await store.appendMessage('s_chief', {
    messageId: 'm_other',
    turnId: 't_other',
    role: 'assistant',
    content: 'OTHER_REPLY',
  });
  await store.appendMessage('s_chief', {
    messageId: 'm_ro_reply',
    turnId: handoffTurnId,
    role: 'assistant',
    content: 'host-a went offline due to sleep/DNS outage.',
  });

  const completed = await handleChiefHandoffReadback(makeReadbackRequest(handoffTurnId, 's_ordinary'));
  assert.equal(completed.status, 200);
  assert.equal(completed.jsonBody.status, 'completed');
  assert.equal(completed.jsonBody.reply, 'host-a went offline due to sleep/DNS outage.');
  assert.equal(completed.jsonBody.replyTruncated, false);
  assert.equal(completed.jsonBody.messageId, 'm_ro_reply');
});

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

test('approved action Chief handoff registers callback, pushes completion/failure card, wakes writable source session once, and skips wake for readonly source', async (t) => {
  const store = await setupFixture(t);
  const { publishChiefHandoffCallbacksIfNeeded } = require('../src/lib/chiefHandoffCallback');

  // 1. Synchronous web readonly handoff does NOT register an async callback
  const roRes = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_ro_cb',
    summary: '只读查询不注册异步回调',
    prompt: '查询状态',
    scope: 'readonly',
  }));
  assert.equal(roRes.status, 202);
  const chiefAfterRo = await store.getSession('s_chief');
  assert.equal(chiefAfterRo.chiefHandoffCallbacks?.[roRes.jsonBody.turnId], undefined);

  // 1b. Non-blocking readonly handoff (asyncCallback: true, e.g. voice front-desk) DOES register an async callback and pushes completion card
  const asyncRoRes = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_ro_async_cb',
    summary: '语音只读后台查询',
    prompt: '查询跨机状态',
    scope: 'readonly',
    asyncCallback: true,
  }));
  assert.equal(asyncRoRes.status, 202);
  const asyncRoTurnId = asyncRoRes.jsonBody.turnId;
  const chiefAfterAsyncRo = await store.getSession('s_chief');
  assert.equal(chiefAfterAsyncRo.chiefHandoffCallbacks?.[asyncRoTurnId]?.sourceSessionId, 's_ordinary');
  assert.equal(chiefAfterAsyncRo.chiefHandoffCallbacks?.[asyncRoTurnId]?.scope, 'readonly');
  const asyncRoCb = await publishChiefHandoffCallbacksIfNeeded(store, {
    chiefSession: chiefAfterAsyncRo,
    turnIds: [asyncRoTurnId],
    message: { role: 'assistant', content: '所有宿主机均在线正常。' },
    sendToGroup: async () => ({ sent: true }),
    enqueueSessionTurnImpl: async () => ({ status: 202, jsonBody: { ok: true, queued: false } }),
  });
  assert.equal(asyncRoCb.length, 1);
  assert.equal(asyncRoCb[0].posted, true);
  const ordMsgsAfterAsyncRo = (await store.listMessages('s_ordinary')).filter((m) => m.role === 'assistant');
  assert.equal(ordMsgsAfterAsyncRo.length, 1);
  assert.match(ordMsgsAfterAsyncRo[0].content, /✅ Chief 交接已完成/);
  assert.match(ordMsgsAfterAsyncRo[0].content, /所有宿主机均在线正常/);

  // 2. Approved action handoff registers callback on Chief session
  const actRes = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_act_cb_ok',
    summary: '清理 3 张排队工单',
    prompt: '请核销已合入的排队工单',
    scope: 'action',
    userApproved: true,
  }));
  assert.equal(actRes.status, 202);
  const handoffTurnId = actRes.jsonBody.turnId;
  assert.ok(handoffTurnId);
  const chiefAfterAct = await store.getSession('s_chief');
  assert.equal(chiefAfterAct.chiefHandoffCallbacks?.[handoffTurnId]?.sourceSessionId, 's_ordinary');

  const sentGroups = [];
  const wakes = [];
  const sendToGroup = async (args) => { sentGroups.push(args); return { sent: true }; };
  const enqueueSessionTurnImpl = async (req, body) => {
    wakes.push({ sessionId: req.params.sessionId, prompt: body.prompt, clientItemId: body.clientItemId });
    return { status: 202, jsonBody: { ok: true, queued: false } };
  };

  // Chief finishes turn -> pushes ✅ card & wakes s_ordinary once
  const cbOk = await publishChiefHandoffCallbacksIfNeeded(store, {
    chiefSession: chiefAfterAct,
    turnIds: [handoffTurnId],
    message: { role: 'assistant', content: '已完成核销，3 张排队单均已关闭。' },
    sendToGroup,
    enqueueSessionTurnImpl,
  });
  assert.equal(cbOk.length, 1);
  assert.equal(cbOk[0].posted, true);
  assert.equal(cbOk[0].wakeStatus, 'dispatched');
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].sessionId, 's_ordinary');
  assert.match(wakes[0].prompt, /Chief 交接完成回调/);
  assert.match(wakes[0].prompt, /3 张排队单均已关闭/);
  const ordMsgs = (await store.listMessages('s_ordinary')).filter((m) => m.role === 'assistant');
  assert.equal(ordMsgs.length, 2);
  assert.match(ordMsgs[1].content, /✅ Chief 交接已完成/);
  assert.ok(sentGroups.some((g) => g.group === 'session:s_ordinary'));

  // Duplicate callback call is a strict no-op (atomically claimed/removed)
  const cbDup = await publishChiefHandoffCallbacksIfNeeded(store, {
    chiefSession: await store.getSession('s_chief'),
    turnIds: [handoffTurnId],
    message: { role: 'assistant', content: 'duplicate' },
    sendToGroup,
    enqueueSessionTurnImpl,
  });
  assert.equal(cbDup.length, 0);
  assert.equal(wakes.length, 1);

  // 3. Failure callback pushes ⚠️ card & wakes writable source session
  const actFailRes = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_act_cb_fail',
    summary: '派发跨机任务',
    prompt: '请执行跨机任务',
    scope: 'action',
    userApproved: true,
  }));
  assert.equal(actFailRes.status, 202);
  const cbFail = await publishChiefHandoffCallbacksIfNeeded(store, {
    chiefSession: await store.getSession('s_chief'),
    turnIds: [actFailRes.jsonBody.turnId],
    message: { role: 'system', status: 'failed', content: '目标宿主机离线，派发失败。' },
    sendToGroup,
    enqueueSessionTurnImpl,
  });
  assert.equal(cbFail.length, 1);
  assert.equal(cbFail[0].posted, true);
  assert.equal(cbFail[0].wakeStatus, 'dispatched');
  assert.equal(wakes.length, 2);
  assert.match(wakes[1].prompt, /Chief 交接失败回调/);
  const ordMsgs2 = (await store.listMessages('s_ordinary')).filter((m) => m.role === 'assistant');
  assert.equal(ordMsgs2.length, 3);
  assert.match(ordMsgs2[2].content, /⚠️ Chief 交接执行失败/);

  // 4. Readonly source session receives card in stream but skips enqueueSessionTurn wake
  await store.createSession({
    sessionId: 's_ro_frontdesk',
    hostId: 'host-a',
    memberId: 'owner-1',
    title: 'StackChan Frontdesk',
    chatPreferences: { executionMode: 'readonly' },
  });
  async function approveVoiceAction(sourceSessionId, sourceTurnId, summary, prompt) {
    const deferred = await handleChiefHandoff(makeRequest({ sourceSessionId, sourceTurnId, summary, prompt, scope: 'action', userApproved: true }));
    assert.equal(deferred.jsonBody.status, 'pending_approval');
    const approved = await resolveChiefHandoffApproval({ store, runId: deferred.jsonBody.runId,
      member: { memberId: 'owner-1', role: 'owner' }, decision: 'allowed-once' });
    assert.equal(approved.dispatched, true);
    return approved.turnId;
  }
  const roTurnId = await approveVoiceAction('s_ro_frontdesk', 't_ro_frontdesk_cb', '后台代改代码', '请派单修改配置');
  const cbRo = await publishChiefHandoffCallbacksIfNeeded(store, {
    chiefSession: await store.getSession('s_chief'),
    turnIds: [roTurnId],
    message: { role: 'assistant', content: 'PR 已合入。' },
    sendToGroup,
    enqueueSessionTurnImpl,
  });
  assert.equal(cbRo.length, 1);
  assert.equal(cbRo[0].posted, true);
  assert.equal(cbRo[0].wakeStatus, 'skipped');
  assert.equal(wakes.length, 2);
  const roMsgs = (await store.listMessages('s_ro_frontdesk')).filter((m) => m.role === 'assistant');
  assert.equal(roMsgs.length, 1);
  assert.match(roMsgs[0].content, /✅ Chief 交接已完成/);

  // 5. Critic regression: stale chiefSession snapshot + mutateSession 412 retry & concurrent claimer lose cleanly without duplicates
  const staleChiefSnapshot = { sessionId: 's_chief', hostId: 'host-b', isSuperMaster: true }; // missing chiefHandoffCallbacks
  const raceActRes = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_act_cb_retry',
    summary: '412 冲突重试单次认领',
    prompt: '并发认领回归测试',
    scope: 'action',
    userApproved: true,
  }));
  assert.equal(raceActRes.status, 202);
  const raceTurnId = raceActRes.jsonBody.turnId;

  // Simulate a 412 retry where mutator runs twice before committing, and a concurrent loser where attempt 1 sees entry already gone
  const origMutate = store.mutateSession.bind(store);
  let retrySimDone = false;
  store.mutateSession = async (sid, mutator) => {
    if (sid === 's_chief' && !retrySimDone) {
      retrySimDone = true;
      const cur = await store.getSession(sid);
      mutator(cur); // simulated failed 412 attempt 0
    }
    return origMutate(sid, mutator);
  };
  const cbRetry = await publishChiefHandoffCallbacksIfNeeded(store, {
    chiefSession: staleChiefSnapshot,
    turnIds: [raceTurnId],
    message: { role: 'assistant', content: '冲突重试后仅发一次。' },
    sendToGroup,
    enqueueSessionTurnImpl,
  });
  assert.equal(cbRetry.length, 1);
  assert.equal(cbRetry[0].posted, true);
  assert.equal(wakes.length, 3);

  // Concurrent loser: attempt 0 sees stale entry, attempt 1 sees empty map -> must return [] and NOT duplicate!
  const loserStore = {
    getSession: async () => ({
      sessionId: 's_chief',
      hostId: 'host-b',
      isSuperMaster: true,
      chiefHandoffCallbacks: { [raceTurnId]: { turnId: raceTurnId, sourceSessionId: 's_ordinary', memberId: 'owner-1', summary: 'race' } },
    }),
    mutateSession: async (_sid, mutator) => {
      mutator({ chiefHandoffCallbacks: { [raceTurnId]: { turnId: raceTurnId, sourceSessionId: 's_ordinary', memberId: 'owner-1', summary: 'race' } } });
      const second = mutator({ chiefHandoffCallbacks: {} });
      return { session: { sessionId: 's_chief', chiefHandoffCallbacks: {} }, result: second?.result ?? null };
    },
  };
  const cbLoser = await publishChiefHandoffCallbacksIfNeeded(loserStore, {
    chiefSession: staleChiefSnapshot,
    turnIds: [raceTurnId],
    message: { role: 'assistant', content: 'loser should not emit' },
    sendToGroup,
    enqueueSessionTurnImpl,
  });
  assert.equal(cbLoser.length, 0);
  assert.equal(wakes.length, 3);

  // 6. StackChan voice-bound session (even without chatPreferences.executionMode='readonly') posts compact card and MUST NOT auto-wake!
  await store.createSession({
    sessionId: 's_stackchan_voice',
    hostId: 'host-a',
    memberId: 'owner-1',
    title: 'StackChan',
    phaseProfile: 'stackchan',
    chatPreferences: { executionMode: 'autopilot' },
  });
  const voiceTurnId = await approveVoiceAction('s_stackchan_voice', 't_sc_voice_cb', '语音前台转交任务', '排查语音网关');
  await store.createSession({ sessionId: 's_remote_exec', memberId: 'owner-1', hostId: 'host-b', title: 'Remote execution', workOrderId: 'wo_1' });
  await store.createWorkOrder('s_chief', {
    workOrderId: 'wo_1', roomId: 's_chief', sourceTurnId: voiceTurnId, createdBy: { memberId: 'owner-1' },
    nodes: {
      'host-a': { hostId: 'host-a', execSessionId: 's_workorder' },
      'host-b': { hostId: 'host-b', execSessionId: 's_remote_exec' },
    },
  });
  const longBody = '长报告正文。'.repeat(500);
  const cbSc = await publishChiefHandoffCallbacksIfNeeded(store, {
    chiefSession: await store.getSession('s_chief'),
    turnIds: [voiceTurnId],
    message: { role: 'assistant', content: longBody },
    sendToGroup,
    enqueueSessionTurnImpl,
  });
  assert.equal(cbSc.length, 1);
  assert.equal(cbSc[0].posted, true);
  assert.equal(cbSc[0].wakeStatus, 'skipped_voice_session');
  assert.equal(wakes.length, 3, 'StackChan voice session must never be auto-woken by Chief handoff callback');
  const scMsgs = (await store.listMessages('s_stackchan_voice')).filter((m) => m.role === 'assistant');
  assert.equal(scMsgs.length, 1);
  assert.ok(scMsgs[0].content.length < 1500, 'StackChan callback card should stay compact');
  assert.doesNotMatch(scMsgs[0].content, /\/\?session=/);
  assert.deepEqual(scMsgs[0].dispatchedSessions.map((link) => link.sessionId), ['s_workorder', 's_remote_exec']);
  const voiceFrames = sentGroups.filter((sent) => sent.message?.payload?.message?.messageId === scMsgs[0].messageId);
  assert.equal(voiceFrames.find((sent) => sent.group === 'session:s_stackchan_voice').message.payload.message.dispatchedSessions, undefined);
  assert.deepEqual(voiceFrames.find((sent) => sent.group === 'member:owner-1').message.payload.message.dispatchedSessions,
    scMsgs[0].dispatchedSessions);
  const { handleListMessages } = require('../src/functions/sessions');
  const webRead = await handleListMessages({
    params: { sessionId: 's_stackchan_voice' }, headers: { cookie: `hub_session=${signSessionToken('owner-1')}` },
  });
  assert.deepEqual(webRead.jsonBody.messages.find((message) => message.messageId === scMsgs[0].messageId).dispatchedSessions,
    scMsgs[0].dispatchedSessions);
  await store.appendMessage('s_chief', { turnId: voiceTurnId, role: 'assistant', content: 'Dispatch accepted.' });
  const toolRead = await handleChiefHandoffReadback({
    ...makeRequest(), params: { turnId: voiceTurnId }, query: new URLSearchParams({ sourceSessionId: 's_stackchan_voice' }),
  });
  assert.equal(toolRead.jsonBody.status, 'completed');
  assert.deepEqual(toolRead.jsonBody.dispatchedSessions.map((link) => link.sessionId), ['s_workorder']);
});

test('Consecutive Chief handoffs queue in FIFO session queue when Chief already has an active turn (#1445)', async (t) => {
  const store = await setupFixture(t);

  const first = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_h_1',
    summary: '第一个转交任务',
    prompt: '实现生日蛋糕表情动画',
    scope: 'action',
    userApproved: true,
  }));
  assert.equal(first.status, 202);
  assert.equal(first.jsonBody.queued, false, 'first handoff on idle Chief should dispatch immediately');

  const second = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_h_2',
    summary: '第二个转交任务',
    prompt: '实现被难住表情动画',
    scope: 'action',
    userApproved: true,
  }));
  assert.equal(second.status, 202);
  assert.equal(second.jsonBody.queued, true, 'second handoff while Chief is busy must enter session queue');

  const third = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_h_3',
    summary: '第三个转交任务',
    prompt: '实现陪玩模式小手柄',
    scope: 'action',
    userApproved: true,
  }));
  assert.equal(third.status, 202);
  assert.equal(third.jsonBody.queued, true, 'third handoff while Chief is busy must also enter session queue');

  const chiefAfter = await store.getSession('s_chief');
  assert.equal((chiefAfter.queuedTurns || []).length, 2, 'Chief queue must hold 2nd and 3rd handoffs in FIFO order');
  assert.match(chiefAfter.queuedTurns[0].prompt, /第二个转交任务/);
  assert.match(chiefAfter.queuedTurns[1].prompt, /第三个转交任务/);
  const chiefMessages = await store.listMessages('s_chief', 20);
  assert.equal(chiefMessages.length, 1, 'only the active 1st handoff message should be in Chief transcript while 2nd/3rd wait in queue');
});

test('Approved Chief handoff immediately reclaims a dead unactivated background follow-up wake instead of queuing for 15m (#1512)', async (t) => {
  const store = await setupFixture(t);
  const { FOLLOWUP_STATUSES, FOLLOWUP_MESSAGE_KIND, followupWakeIds } = require('../src/lib/workOrderFollowup');
  const { buildEnvelope, EVENT_TYPES, sessionGroup } = require('../src/lib/protocol');
  const nowMs = Date.now();
  await store.updateSession('s_chief', { nativeContextSessionId: 'sdk_chief_warm' });
  const hook = {
    followupId: 'fu_dead_handoff',
    ownerSuperMasterSessionId: 's_chief',
    status: FOLLOWUP_STATUSES.WAKE_PENDING,
    wakeTrigger: 'terminal_completed',
    wakeEventKey: 'terminal:completed:1:0',
    wakeAttempts: 0,
    maxWakeAttempts: 3,
    wakeLeaseUntil: nowMs - 60_000,
    wakeLeaseSeq: 3,
    wakeTurnId: '',
    wakeMessageId: '',
    registeredAt: '2027-01-01T00:12:28.885Z',
  };
  await store.createWorkOrder('s_chief', {
    workOrderId: 'wo_dead_followup',
    title: 'Benchmark continuation',
    status: 'completed',
    verificationStatus: 'verified',
    dispatchedBySuperMasterSessionId: 's_chief',
    followupHook: hook,
  });
  const { messageId, turnId } = followupWakeIds('s_chief', 'wo_dead_followup', hook, 1);
  await store.appendMessage('s_chief', {
    messageId, role: 'system', hidden: true, content: 'stale followup wake',
    superMasterVerificationMeta: {
      kind: FOLLOWUP_MESSAGE_KIND, roomId: 's_chief', workOrderId: 'wo_dead_followup',
      followupId: hook.followupId, wakeEventKey: hook.wakeEventKey, wakeAttempt: 1,
      quietPolicy: { hidden: true, redDotAllowed: false },
    },
  });
  const outboxId = `wake_${turnId}_1_3`;
  await store.putQueueOutbox('s_chief', outboxId, { createdAt: new Date(nowMs - 180_000).toISOString(), nativeWake: { turnId } });
  const envelope = buildEnvelope(EVENT_TYPES.TURN_START, {
    isSuperMaster: true, runnerEpoch: 1, sourceMessageId: messageId,
    executionMode: 'readonly', deliveryMode: 'queue', autoApprove: false, queueManaged: true,
    quietPolicy: { hidden: true, redDotAllowed: false }, member: { memberId: 'owner-1', role: 'owner' },
  }, { sessionId: 's_chief', turnId, hostId: 'host-b', sessionGroup: sessionGroup('s_chief') });
  const seededPending = await store.enqueuePendingTurn('host-b', turnId, envelope, { dispatchLeaseUntil: nowMs + 60_000, dispatchLeaseSeq: 3 });
  assert.ok(seededPending, 'pending turn must be seeded before lease expiry');
  await store.updateSession('s_chief', {
    superMasterActiveTurns: { [turnId]: { hostId: 'host-b', sourceMessageId: messageId, runnerEpoch: 1, startedAt: new Date(nowMs - 180_000).toISOString(), nativeWakeOutboxId: outboxId } },
    queueActiveTurns: { [turnId]: { hostId: 'host-b', createdAt: new Date(nowMs - 180_000).toISOString(), nativeWakeOutboxId: outboxId } },
  });

  const res = await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary',
    sourceTurnId: 't_h_unblock',
    summary: '把 StackChan 语音模型从 deepseek-flash 换到 Neo 做对比',
    prompt: '核查 Neo 模型并做对比',
    scope: 'action',
    userApproved: true,
  }));
  assert.equal(res.status, 202);
  assert.equal(res.jsonBody.queued, false, 'handoff must reclaim dead wake and dispatch immediately');
  assert.ok(res.jsonBody.turnId);

  const chiefAfter = await store.getSession('s_chief');
  assert.equal((chiefAfter.queuedTurns || []).length, 0);
  assert.equal(chiefAfter.superMasterActiveTurns[turnId], undefined);
  assert.equal(chiefAfter.queueActiveTurns[turnId], undefined);
  assert.equal(chiefAfter.deferredBackgroundWake, null);
  assert.equal(chiefAfter.nativeContextSessionId, 'sdk_chief_warm', 'warm native session must stay intact');
  assert.equal(await store.getPendingTurn('host-b', turnId), null);
  assert.deepEqual(await store.listQueueOutboxes('s_chief'), []);
});
