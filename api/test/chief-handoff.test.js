'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

const origLoad = Module._load;
Module._load = function (name, ...args) {
  return name === '@azure/functions' ? { app: { http() {} } } : origLoad.call(this, name, ...args);
};
const { handleChiefHandoff, handleChiefHandoffReadback } = require('../src/functions/chiefHandoff');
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
