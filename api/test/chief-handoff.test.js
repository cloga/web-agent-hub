'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  routes, handleChiefHandoff, handleChiefHandoffReadback, signSessionToken, resolveChiefHandoffApproval,
  HOST_TOKEN, makeRequest, setupFixture,
} = require('./chief-handoff-fixture');

test('ordinary Owner Bridge posts to the real handoff handler before prompting, with no duplicate decisions', async (t) => {
  const { WebAgentHubBridge } = await import('../../adapters/shared/bridge.mjs');
  const { buildHandoffToChiefTool } = await import('../../adapters/shared/bridge/chief-handoff.mjs');
  const store = await setupFixture(t);
  const flag = 'HUB_AUTO_APPROVE_OWNER_LOW_RISK_HANDOFF';
  const prior = process.env[flag];
  t.after(() => { if (prior === undefined) delete process.env[flag]; else process.env[flag] = prior; });
  const events = [];
  const bridge = new WebAgentHubBridge({
    hostId: 'host-a', hostToken: HOST_TOKEN, hubUrl: 'https://hub.example.test',
    fetchImpl: async (url, opts) => {
      assert.equal(url, 'https://hub.example.test/api/super-master/handoff');
      const body = JSON.parse(opts.body);
      const response = await handleChiefHandoff({ headers: opts.headers, json: async () => body });
      events.push([body.userApproved, body.tryAutoApprove, response.status]);
      if (response.status === 403) {
        assert.equal(response.jsonBody.code, 'HANDOFF_APPROVAL_REQUIRED');
        assert.match(response.jsonBody.decisionExplanation, /确认/);
      }
      return Response.json(response.jsonBody, { status: response.status });
    },
  });
  t.after(() => bridge.stop());
  t.mock.method(bridge, 'requestWebApproval', async (options) => {
    assert.equal(options.forcePrompt, true);
    events.push('confirm');
    return 'allowed-once';
  });
  const submit = (turnId, prompt) => buildHandoffToChiefTool(bridge, {
    sessionId: 's_ordinary', turnId, member: { memberId: 'owner-1', role: 'owner' },
  }).execute({ scope: 'action', summary: '方案评估', prompt });
  process.env[flag] = '1';
  const direct = await submit('auto', '调研分页方案');
  assert.deepEqual(events.splice(0), [[false, true, 202]]);
  assert.equal(direct.autoApproved, true);
  assert.match(direct.message, /Owner.*低风险/);
  const payload = (await store.getPendingTurn('host-b', direct.turnId)).envelope.payload;
  assert.match(payload.prompt, /\[受控会话转交 · action · Owner 低风险自动放行\]/);
  assert.doesNotMatch(payload.prompt, /用户已确认执行/);
  for (const [id, enabled, prompt] of [['off', '0', '整理需求'], ['ops', '1', '重启服务'],
    ['private', '1', '访问个人信息'], ['agent', '1', '修改自身系统提示词']]) {
    process.env[flag] = enabled;
    const result = await submit(id, prompt);
    assert.deepEqual(events.splice(0), [[false, true, 403], 'confirm', [true, undefined, 202]]);
    assert.equal(result.approved, true);
    assert.equal(result.autoApproved, undefined);
  }
  assert.equal((await store.getSession('s_chief')).queuedTurns.length, 4);
  assert.equal(Object.keys((await store.getHumanDecisions())?.value?.items || {}).length, 0);
});

test('deferred handoffs share a pending card across turns and report approved work only while active', async (t) => {
  const store = await setupFixture(t);
  const post = async (sourceTurnId, prompt = '新增页面分页。') => (await handleChiefHandoff(makeRequest({
    sourceSessionId: 's_ordinary', sourceTurnId, scope: 'action', deferApproval: true, summary: 'UI 分页', prompt,
  }))).jsonBody;
  const pair = await Promise.all([post('t_one'), post('t_two', ' 新增页面分页 ')]);
  const first = pair.find(item => !item.deduplicated);
  const reused = pair.find(item => item.deduplicated);
  assert.equal(reused?.status, 'pending_approval');
  assert.equal(reused.runId, first.runId);
  assert.equal(reused.decisionId, first.decisionId);
  assert.equal(Object.keys((await store.getHumanDecisions()).value.items).length, 1);
  assert.notEqual((await post('t_other', '新增列表排序')).decisionId, first.decisionId);
  const approved = await resolveChiefHandoffApproval({
    store, runId: first.runId, member: { memberId: 'owner-1', role: 'owner' }, decision: 'allowed-once',
  });
  const active = await post('t_after');
  assert.equal(active.alreadySubmitted, true);
  assert.equal(active.status, 'dispatched');
  assert.equal(active.turnId, approved.turnId);
  assert.equal(active.message, '该请求已提交并正在执行中，无需重复审批。');
  assert.equal((await store.listMessages('s_chief')).length, 1);
  await store.appendMessage('s_chief', { turnId: approved.turnId, role: 'assistant', status: 'completed', content: '完成' });
  assert.notEqual((await post('t_completed')).decisionId, first.decisionId);
});

test('pending reuse expires after 15 minutes; unknown action categories are never accepted', async (t) => {
  const store = await setupFixture(t);
  const input = { sourceSessionId: 's_ordinary', sourceTurnId: 't_first', scope: 'action',
    summary: '页面布局', prompt: '优化侧栏', deferApproval: true };
  assert.equal((await handleChiefHandoff(makeRequest({ ...input, actionCategory: 'other' }))).status, 400);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now - 900_001);
  const first = await handleChiefHandoff(makeRequest(input));
  t.mock.restoreAll();
  const next = await handleChiefHandoff(makeRequest({ ...input, sourceTurnId: 't_next' }));
  assert.ok(first.jsonBody.decisionId && next.jsonBody.decisionId);
  assert.notEqual(next.jsonBody.decisionId, first.jsonBody.decisionId);
});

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

test('approved voice readonly callbacks preserve both privacy signals through storage and message readback', async (t) => {
  const store = await setupFixture(t);
  const { createDeferredChiefHandoffApproval } = require('./chief-handoff-fixture');
  const { publishChiefHandoffCallbacksIfNeeded } = require('../src/lib/chiefHandoffCallback');
  const { handleListMessages } = require('../src/functions/sessions');
  const member = { memberId: 'owner-1', role: 'owner' };
  const sourceSession = await store.createSession({
    sessionId: 's_voice', hostId: 'host-a', memberId: member.memberId, phaseProfile: 'stackchan', title: 'StackChan',
  });
  const sendToGroup = async () => ({ sent: true });
  for (const [id, privacyGated, auditPrivacy] of [['normal', false, false], ['gate', true, false], ['audit', false, true]]) {
    const deferred = await createDeferredChiefHandoffApproval(store, {
      hostAuth: { hostId: 'host-a' }, sourceSession, sourceSessionId: sourceSession.sessionId,
      sourceTurnId: `t_${id}`, chiefSession: await store.getSession('s_chief'), member,
      summary: id, prompt: `Check ${id}`, scope: 'readonly', isVoice: true, privacyGated, sendToGroup,
      voiceprintAudit: { summary: 'Diagnostic', highPrivacy: auditPrivacy, authMode: 'manual_approval' },
    });
    assert.equal(deferred.jsonBody.status, 'pending_approval');
    const { turnId, dispatched } = await resolveChiefHandoffApproval({
      store, runId: deferred.jsonBody.runId, member, decision: 'allowed-once', sendToGroup,
    });
    assert.equal(dispatched, true);
    const chiefSession = await store.getSession('s_chief');
    const highPrivacy = privacyGated || auditPrivacy;
    assert.equal(chiefSession.chiefHandoffCallbacks[turnId].highPrivacy, highPrivacy);
    const [result] = await publishChiefHandoffCallbacksIfNeeded(store, {
      chiefSession, turnIds: [turnId], message: { role: 'assistant', content: 'Result' }, sendToGroup,
    });
    assert.equal(result.wakeStatus, 'skipped_voice_session');
    const read = await handleListMessages({ ...makeRequest(), params: { sessionId: sourceSession.sessionId } });
    assert.equal(read.status, 200);
    const card = read.jsonBody.messages.find((message) => message.messageId === result.messageId);
    assert.deepEqual(card.meta, { chiefCallback: true, scope: 'readonly', highPrivacy, handoffTurnId: turnId });
  }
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
  assert.deepEqual(ordMsgsAfterAsyncRo[0].meta, {
    chiefCallback: true, scope: 'readonly', highPrivacy: false, handoffTurnId: asyncRoTurnId,
  });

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
  assert.equal(scMsgs[0].meta.scope, 'action');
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
