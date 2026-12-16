'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// Allow running locally even when @azure/functions is not installed in api/node_modules
const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === '@azure/functions') {
    return { app: { http() {} } };
  }
  return origLoad.apply(this, arguments);
};

const {
  MAX_ROOM_PARTICIPANTS,
  MAX_ALL_FANOUT,
  MAX_ROLE_PROMPT_CHARS,
  MAX_PEER_ROLE_SUMMARY_CHARS,
  DEFAULT_INLINE_MESSAGE_MAX_BYTES,
  DEFAULT_ENVELOPE_INLINE_BUDGET_BYTES,
  DEFAULT_TIMELINE_PAGE_BYTES,
  advanceParticipantReadCursor,
  buildGroupChatContext,
  buildGroupChatPrompt,
  normalizeParticipantConfigs,
  parseRoomMentions,
  resolveInitialRoomTargets,
  resolveNextHandoffTarget,
  sha256Utf8,
  sliceUtf8Page,
  summarizeBatchState,
} = require('../src/lib/groupChat');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const {
  handleAckParticipantCursor,
  handleAppendMessage,
  handleCreateRoomArtifact,
  handleCreateSession,
  handleGetParticipantCursor,
  handleListMessages,
  handleReadArtifactPage,
  handleReadMessagePage,
  handleStopSession,
  handleSubmitTurn,
  handleUpdateSession,
  reconcileAllExpiredRoomBatches,
  selectFallbackLeadHost,
  pickRandomLeadHost,
} = require('../src/functions/sessions');

function makeReq({ headers = {}, body = {}, params = {}, query = {} } = {}) {
  return {
    headers,
    params,
    query,
    async json() {
      return body;
    },
  };
}

test('group lead election and healthy fallback use capacity without losing participant bindings', () => {
  const participants = ['small-role', 'large-role', 'full-role', 'bad-role'];
  const participantConfigs = Object.fromEntries(participants.map((pid) => [pid, { hostId: pid.replace('-role', '') }]));
  const hosts = [
    { hostId: 'small', activeTurnsCount: 1, maxRecommendedConcurrency: 4 },
    { hostId: 'large', activeTurnsCount: 2, maxRecommendedConcurrency: 16 },
    { hostId: 'full', activeTurnsCount: 4, maxRecommendedConcurrency: 1 },
    { hostId: 'bad', activeTurnsCount: 0, health: 'failed' },
  ];
  const hostMap = new Map(hosts.map((host) => [host.hostId, { ...host, lastSeenAt: new Date().toISOString() }]));
  assert.equal(pickRandomLeadHost(participants, hostMap, { participantConfigs }), 'small-role');
  const choose = (batchSnapshot = {}) => selectFallbackLeadHost({
    leadHostId: 'former', hostMap, nodeMap: new Map(), batchSnapshot,
    initiator: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    participantInfos: participants.map((participantId) => ({ participantId, hostId: participantConfigs[participantId].hostId })),
  });
  assert.equal(choose().participantId, 'small-role');
  assert.equal(choose({ tasks: {
    small: { participantId: 'small-role', status: 'completed' },
    large: { participantId: 'large-role', status: 'completed' },
  } }).participantId, 'small-role');
  hostMap.get('small').activeTurnsCount = 0;
  assert.equal(choose().hostId, 'small');
  assert.equal(choose({ tasks: {
    full: { participantId: 'full-role', status: 'completed' },
  } }).hostId, 'small', 'A completed worker with more active turns must not displace an idle worker');
  hostMap.get('small').controlPlane = { sdkAvailable: false, sdkStatus: 'missing' };
  assert.equal(pickRandomLeadHost(participants, hostMap, { participantConfigs }), 'small-role');
  assert.equal(choose().hostId, 'small', 'Unrestricted ACP/CLI execution must not require the SDK');
});

for (const stage of ['workers', 'summary']) {
  test(`Copilot sign-out excludes Group Chat automatic ${stage} targets`, async (t) => {
    const env = { ...process.env };
    t.after(() => { process.env = env; resetStoreForTest(null); });
    process.env.HUB_SESSION_SECRET = 'group-routing-test-secret';
    process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'owner', allowedHosts: ['*'] }]);
    process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ lead: 'lead-token', worker: 'worker-token' });
    delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    const store = new MemoryStore();
    resetStoreForTest(store);
    for (const [hostId, adapterType] of [['lead', 'copilot-cli'], ['signedout', 'copilot-cli'], ['worker', 'dsh']]) {
      await store.upsertHost({ hostId, adapterType, displayName: hostId });
    }
    const expire = (hostId) => store.upsertHost({ hostId, controlPlane: { copilotAuthStatus: 'auth_required' } });
    const headers = { cookie: buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0] };
    const { jsonBody: { session } } = await handleCreateSession(makeReq({
      headers, body: { kind: 'room', participants: ['lead', 'signedout', 'worker'], leadHostId: 'lead' },
    }));
    const params = { sessionId: session.sessionId };
    const reply = (hostId, turnId, content) => handleAppendMessage(makeReq({
      params, headers: { 'x-hub-host-id': hostId, 'x-hub-host-token': `${hostId}-token` }, body: { turnId, content },
    }));
    const root = await handleSubmitTurn(makeReq({ params, headers, body: { prompt: 'Coordinate the team' } }));
    await expire('signedout');
    const workers = await reply('lead', root.jsonBody.turns[0].turnId,
      stage === 'workers' ? '@signedout check logs; @worker check results' : '@worker check results');
    if (stage === 'workers') {
      assert.deepEqual(workers.jsonBody.batch.workers.map(({ hostId }) => hostId), ['worker']);
      assert.deepEqual(workers.jsonBody.batch.skippedHosts.map(({ hostId }) => hostId), ['signedout']);
    } else {
      await expire('lead');
      const completed = await reply('worker', workers.jsonBody.batch.workers[0].turnId, 'Results confirmed');
      assert.equal(completed.jsonBody.handoff?.toHostId, 'worker');
    }
    assert.deepEqual(await store.listPendingTurns('signedout'), []);
  });
}

test('groupChat: parses @displayName with spaces, @hostId, @all, and blocks self-mention in Phase 2 handoff', () => {
  const infos = [
    { hostId: 'example-dsh', displayName: '家里 DSH 助手', adapterType: 'dsh' },
    { hostId: 'mom-copilot', displayName: '妈妈电脑-copilot', adapterType: 'copilot-cli' },
  ];

  const m1 = parseRoomMentions('@家里 DSH 助手 帮我整理表格', infos);
  assert.equal(m1.isAll, false);
  assert.deepEqual(m1.mentionedHostIds, ['example-dsh']);

  const mAll = parseRoomMentions('@all 一起看下这个问题', infos);
  assert.equal(mAll.isAll, true);
  assert.deepEqual(mAll.mentionedHostIds, ['example-dsh', 'mom-copilot']);

  // Human bare `@` defaults to @all in resolveInitialRoomTargets (since no-@ already routes to lead)
  const bareAtRes = resolveInitialRoomTargets({
    prompt: '@ 一起看下这个方案',
    participants: ['example-dsh', 'mom-copilot'],
    participantInfos: infos,
    leadHostId: 'example-dsh',
  });
  assert.equal(bareAtRes.reason, 'mention_all');
  assert.deepEqual(bareAtRes.targetHostIds.sort(), ['example-dsh', 'mom-copilot']);

  // Email addresses must NOT trigger bare-@ @all routing
  const emailRes = resolveInitialRoomTargets({
    prompt: '请发邮件到 test@example.com 确认',
    participants: ['example-dsh', 'mom-copilot'],
    participantInfos: infos,
    leadHostId: 'example-dsh',
  });
  assert.equal(emailRes.reason, 'lead_default');
  assert.deepEqual(emailRes.targetHostIds, ['example-dsh']);

  // Agent replies mentioning bare `@` in prose must NOT be flagged as @all
  const agentBareCheck = parseRoomMentions('群聊里输入 @ 默认会触发全体讨论', infos, { allowAll: true });
  assert.equal(agentBareCheck.isAll, false);

  // Phase 2 handoff: excludes self and ignores @all broadcast storms
  assert.equal(
    resolveNextHandoffTarget({
      replyText: '我再问一下 @example-dsh 自己',
      fromHostId: 'example-dsh',
      participantInfos: infos,
      hopChain: { hopsUsed: 0, stopped: false },
      maxHops: 3,
    }),
    null,
  );
  assert.equal(
    resolveNextHandoffTarget({
      replyText: '@all 大家都来看看',
      fromHostId: 'example-dsh',
      participantInfos: infos,
      hopChain: { hopsUsed: 0, stopped: false },
      maxHops: 3,
    }),
    null,
  );

  // Valid handoff increments hopDepth
  const hop = resolveNextHandoffTarget({
    replyText: '文档已整理好，@mom-copilot 请帮我提交到仓库。',
    fromHostId: 'example-dsh',
    participantInfos: infos,
    hopChain: { hopsUsed: 1, stopped: false },
    maxHops: 3,
  });
  assert.deepEqual(hop, { nextHostId: 'mom-copilot', nextHopDepth: 2, maxHops: 3 });

  // Hard cap blocks handoff once hopsUsed === maxHops
  assert.equal(
    resolveNextHandoffTarget({
      replyText: '@mom-copilot 继续',
      fromHostId: 'example-dsh',
      participantInfos: infos,
      hopChain: { hopsUsed: 3, stopped: false },
      maxHops: 3,
    }),
    null,
  );

  const prompt = buildGroupChatPrompt({
    roomTitle: '研发协作群',
    targetHost: infos[0],
    participantInfos: infos,
    recentMessages: [{ role: 'user', senderName: '爸爸', content: '查一下日志' }],
    currentPrompt: '@example-dsh 开始',
    speakerName: '爸爸',
    hopDepth: 0,
    maxHops: 3,
  });
  assert.ok(prompt.includes('[Group Chat 协作群：研发协作群]'));
  assert.ok(prompt.includes('@mom-copilot'));
  assert.ok(prompt.includes('剩余自动接力次数：3'));
});

test('groupChat end-to-end: create room, @all fanout, Phase 2 controlled handoff, maxHops cap, and global stop', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-group-chat-secret-key-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'example-dsh': 'tok-dsh',
    'mom-copilot': 'tok-cop',
  });
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;

  const store = new MemoryStore();
  await store.upsertHost({ hostId: 'example-dsh', displayName: '家里 DSH 助手', adapterType: 'dsh', machine: 'LAPTOP-1' });
  await store.upsertHost({ hostId: 'mom-copilot', displayName: '妈妈电脑-copilot', adapterType: 'copilot-cli', machine: 'LAPTOP-1' });
  resetStoreForTest(store);

  const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];

  try {
    // 1. Create Group Chat room with 2 participants and maxHops=2
    const createRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: {
          kind: 'room',
          title: 'DSH + Copilot 协作群',
          participants: ['example-dsh', 'mom-copilot'],
          maxHops: 2,
        },
      }),
    );
    assert.equal(createRes.status, 201);
    const room = createRes.jsonBody.session;
    assert.equal(room.kind, 'room');
    assert.deepEqual(room.participants, ['example-dsh', 'mom-copilot']);
    assert.equal(room.maxHops, 2);
    assert.ok(['example-dsh', 'mom-copilot'].includes(room.leadHostId), 'room must always auto-assign a leadHostId');
    assert.equal(room.autoSummarizeAll, true);

    // 1b. Submit message without @mention -> routes directly to the mandatory leadHostId
    const leadDefaultTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '大家先记一下背景，等会再点名处理' },
      }),
    );
    assert.equal(leadDefaultTurn.status, 202);
    assert.equal(leadDefaultTurn.jsonBody.routeReason, 'lead_default');
    assert.equal(leadDefaultTurn.jsonBody.turns.length, 1);
    assert.equal(leadDefaultTurn.jsonBody.turns[0].hostId, room.leadHostId);

    // 2. Submit @all turn -> dispatches all online members including the lead in parallel blind-answer round 1
    const nonLeadHostId = room.leadHostId === 'example-dsh' ? 'mom-copilot' : 'example-dsh';
    const allTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@all 汇报一下各自状态' },
      }),
    );
    assert.equal(allTurn.status, 202);
    assert.equal(allTurn.jsonBody.routeReason, 'mention_all');
    assert.equal(allTurn.jsonBody.turns.length, 2);
    const nonLeadAllTurn = allTurn.jsonBody.turns.find((t) => t.hostId === nonLeadHostId);
    const leadAllTurn = allTurn.jsonBody.turns.find((t) => t.hostId === room.leadHostId);
    assert.ok(nonLeadAllTurn && leadAllTurn);
    assert.equal(nonLeadAllTurn.replyToTurnId, allTurn.jsonBody.turnId);
    assert.equal(leadAllTurn.replyToTurnId, allTurn.jsonBody.turnId);

    // 3. Submit @example-dsh turn -> single target (force leadHostId to example-dsh for deterministic handoff check)
    await store.updateSession(room.sessionId, { leadHostId: 'example-dsh' });
    const singleTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@家里 DSH 助手 先看文档再转交' },
      }),
    );
    assert.equal(singleTurn.status, 202);
    assert.equal(singleTurn.jsonBody.turns.length, 1);
    assert.equal(singleTurn.jsonBody.turns[0].hostId, 'example-dsh');

    // Late reply from Question 1 arriving AFTER Question 2 still anchors to Question 1's turnId
    const lateReplyFromQ1 = await handleAppendMessage(
      makeReq({
        headers: {
          'x-hub-host-token': nonLeadHostId === 'mom-copilot' ? 'tok-cop' : 'tok-dsh',
          'x-hub-host-id': nonLeadHostId,
        },
        params: { sessionId: room.sessionId },
        body: {
          turnId: allTurn.jsonBody.turns[0].turnId,
          role: 'assistant',
          content: '我回复的是第一个问题 @example-dsh',
        },
      }),
    );
    assert.equal(lateReplyFromQ1.status, 201);
    assert.equal(lateReplyFromQ1.jsonBody.message.replyToTurnId, allTurn.jsonBody.turnId);
    // Stale late reply from Q1 must NOT trigger a Phase 2 handoff on Q2's chain
    assert.equal(lateReplyFromQ1.jsonBody.handoff, undefined);

    // 4. Phase 2: example-dsh (explicitly mentioned) replies; clear leadHostId in store to test legacy handoff path
    await store.updateSession(room.sessionId, { leadHostId: '' });
    const legacySingleTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@家里 DSH 助手 继续处理' },
      }),
    );
    assert.equal(legacySingleTurn.status, 202);
    // Ensure we test legacy handoff with explicit leadHostId='' on the active chain
    const curSess = await store.getSession(room.sessionId);
    await store.updateSession(room.sessionId, {
      leadHostId: '',
      activeHopChain: { ...curSess.activeHopChain, leadHostId: '', mode: 'legacy_mention', phase: 'legacy_handoff' },
    });
    const hop1 = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-dsh', 'x-hub-host-id': 'example-dsh' },
        params: { sessionId: room.sessionId },
        body: {
          turnId: legacySingleTurn.jsonBody.turns[0].turnId,
          role: 'assistant',
          content: '文档已分析完毕，@mom-copilot 请帮我写脚本处理。',
        },
      }),
    );
    assert.equal(hop1.status, 201);
    assert.equal(hop1.jsonBody.message.senderId, 'example-dsh');
    assert.equal(hop1.jsonBody.message.senderName, '家里 DSH 助手');
    assert.ok(hop1.jsonBody.handoff);
    assert.equal(hop1.jsonBody.handoff.toHostId, 'mom-copilot');
    assert.equal(hop1.jsonBody.handoff.hopDepth, 1);

    // 5. Phase 2: mom-copilot replies and hands back to @example-dsh (hop 2/2)
    const hop2 = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-cop', 'x-hub-host-id': 'mom-copilot' },
        params: { sessionId: room.sessionId },
        body: {
          turnId: hop1.jsonBody.handoff.nextTurnId,
          role: 'assistant',
          content: '脚本已跑完，@example-dsh 请做最终核对。',
        },
      }),
    );
    assert.equal(hop2.status, 201);
    assert.equal(hop2.jsonBody.handoff.toHostId, 'example-dsh');
    assert.equal(hop2.jsonBody.handoff.hopDepth, 2);

    // 6. Hop 3 must be BLOCKED because maxHops=2 is reached
    const hop3Blocked = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-dsh', 'x-hub-host-id': 'example-dsh' },
        params: { sessionId: room.sessionId },
        body: {
          turnId: hop2.jsonBody.handoff.nextTurnId,
          role: 'assistant',
          content: '再转给 @mom-copilot 看看',
        },
      }),
    );
    assert.equal(hop3Blocked.status, 201);
    assert.equal(hop3Blocked.jsonBody.handoff, undefined);

    // 7. Global Stop halts active hop chain immediately
    const freshTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@example-dsh 开始新任务' },
      }),
    );
    assert.equal(freshTurn.status, 202);

    const stopRes = await handleStopSession(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: {},
      }),
    );
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.jsonBody.stopped, true);

    const afterStop = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-dsh', 'x-hub-host-id': 'example-dsh' },
        params: { sessionId: room.sessionId },
        body: {
          turnId: freshTurn.jsonBody.turnId,
          role: 'assistant',
          content: '尝试移交给 @mom-copilot',
        },
      }),
    );
    assert.equal(afterStop.status, 201);
    assert.equal(afterStop.jsonBody.handoff, undefined);

    // 8. PATCH updates room title and maxHops
    const patchRes = await handleUpdateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { title: '家庭运维群', maxHops: 0 },
      }),
    );
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.jsonBody.session.title, '家庭运维群');
    assert.equal(patchRes.jsonBody.session.maxHops, 0);

    // 8b. Phase A: participantConfigs validates model/workspace, increments sessionEpoch on change, and persists effectiveModel
    await store.upsertHost({
      hostId: 'example-dsh',
      displayName: '家里 DSH 助手',
      adapterType: 'dsh',
      machine: 'LAPTOP-1',
      models: ['deepseek/deepseek-chat', 'github-copilot/gpt-5.4'],
      workspaceTree: [{ workspaceId: 'ws-hub', title: 'web-agent-hub', path: 'D:\\web-agent-hub', sessions: [] }],
    });
    const cfgPatch1 = await handleUpdateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: {
          participantConfigs: {
            'example-dsh': { model: 'deepseek/deepseek-chat', workspaceId: 'ws-hub', rolePrompt: '负责方案整理' },
          },
        },
      }),
    );
    assert.equal(cfgPatch1.status, 200);
    assert.equal(cfgPatch1.jsonBody.session.participantConfigs['example-dsh'].workspacePath, 'D:\\web-agent-hub');
    assert.equal(cfgPatch1.jsonBody.session.participantConfigs['example-dsh'].rolePrompt, '负责方案整理');

    // Changing model increments sessionEpoch so underlying Session forks cleanly
    const cfgPatch2 = await handleUpdateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: {
          participantConfigs: {
            'example-dsh': { model: 'github-copilot/gpt-5.4', workspaceId: 'ws-hub', rolePrompt: '负责方案整理' },
          },
        },
      }),
    );
    assert.equal(cfgPatch2.status, 200);
    assert.equal(cfgPatch2.jsonBody.session.participantConfigs['example-dsh'].sessionEpoch, 1);

    // Unsupported model is rejected with 400
    const badModelPatch = await handleUpdateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { participantConfigs: { 'example-dsh': { model: 'fake/non-existent' } } },
      }),
    );
    assert.equal(badModelPatch.status, 400);

    // Persisting assistant reply records effectiveModel
    const effReply = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-dsh', 'x-hub-host-id': 'example-dsh' },
        params: { sessionId: room.sessionId },
        body: { turnId: 't_eff_1', role: 'assistant', content: 'done', effectiveModel: 'github-copilot/gpt-5.4' },
      }),
    );
    assert.equal(effReply.status, 201);
    assert.equal(effReply.jsonBody.message.effectiveModel, 'github-copilot/gpt-5.4');

    // 9. Messages list includes sender metadata and externalSessionId (explicit or DSH fallback)
    const copilotWithSid = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-cop', 'x-hub-host-id': 'mom-copilot' },
        params: { sessionId: room.sessionId },
        body: {
          turnId: 't_ext_sid',
          role: 'assistant',
          content: '已查完本地日志',
          externalSessionId: 'copilot-uuid-1234',
        },
      }),
    );
    assert.equal(copilotWithSid.status, 201);
    assert.equal(copilotWithSid.jsonBody.message.externalSessionId, 'copilot-uuid-1234');

    const listRes = await handleListMessages(
      makeReq({ headers: { cookie: ownerCookie }, params: { sessionId: room.sessionId } }),
    );
    assert.equal(listRes.status, 200);
    assert.ok(listRes.jsonBody.messages.some((m) => m.senderId === 'mom-copilot' && m.externalSessionId === 'copilot-uuid-1234'));
    assert.ok(listRes.jsonBody.messages.some((m) => m.senderId === 'example-dsh' && String(m.externalSessionId || '').startsWith('hub-')));

    // 10. Room list exposes accurate busy / idle status across turn lifecycle
    const { handleListSessions } = require('../src/functions/sessions');
    const idleRooms = await handleListSessions(makeReq({ headers: { cookie: ownerCookie } }));
    const idleRoom = idleRooms.jsonBody.sessions.find((s) => s.sessionId === room.sessionId);
    assert.equal(idleRoom.busy, false);
    assert.equal(idleRoom.activeTurnCount, 0);

    const busyTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@example-dsh 汇报进度' },
      }),
    );
    assert.equal(busyTurn.status, 202);
    const busyRooms = await handleListSessions(makeReq({ headers: { cookie: ownerCookie } }));
    const busyRoom = busyRooms.jsonBody.sessions.find((s) => s.sessionId === room.sessionId);
    assert.equal(busyRoom.busy, true);
    assert.equal(busyRoom.activeTurnCount, 1);

    await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-dsh', 'x-hub-host-id': 'example-dsh' },
        params: { sessionId: room.sessionId },
        body: { turnId: busyTurn.jsonBody.turns[0].turnId, role: 'assistant', content: '已完成汇报' },
      }),
    );
    const afterDoneRooms = await handleListSessions(makeReq({ headers: { cookie: ownerCookie } }));
    const afterDoneRoom = afterDoneRooms.jsonBody.sessions.find((s) => s.sessionId === room.sessionId);
    assert.equal(afterDoneRoom.busy, false);
    assert.equal(afterDoneRoom.activeTurnCount, 0);

    // 11. @all parallel blind-answer (lead + non-lead) triggers lead summary once all finish and clears cleanly
    const parallelTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@all 并发测试' },
      }),
    );
    assert.equal(parallelTurn.status, 202);
    assert.equal(parallelTurn.jsonBody.turns.length, 2);
    const [t1, t2] = parallelTurn.jsonBody.turns;
    const tokByHost = { 'example-dsh': 'tok-dsh', 'mom-copilot': 'tok-cop' };
    const firstDone = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': tokByHost[t1.hostId], 'x-hub-host-id': t1.hostId },
        params: { sessionId: room.sessionId },
        body: { turnId: t1.turnId, role: 'assistant', content: '成员盲答回复 1' },
      }),
    );
    assert.equal(firstDone.status, 201);
    assert.equal(firstDone.jsonBody.handoff, undefined);
    const secondDone = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': tokByHost[t2.hostId], 'x-hub-host-id': t2.hostId },
        params: { sessionId: room.sessionId },
        body: { turnId: t2.turnId, role: 'assistant', content: '成员盲答回复 2' },
      }),
    );
    assert.equal(secondDone.status, 201);
    assert.ok(secondDone.jsonBody.handoff && secondDone.jsonBody.handoff.phase === 'lead_summary');
    const summaryHostId = secondDone.jsonBody.handoff.toHostId;
    const summaryTurnId = secondDone.jsonBody.handoff.nextTurnId;
    await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': tokByHost[summaryHostId], 'x-hub-host-id': summaryHostId },
        params: { sessionId: room.sessionId },
        body: { turnId: summaryTurnId, role: 'assistant', content: '群主最终总结' },
      }),
    );
    const afterParallelRooms = await handleListSessions(makeReq({ headers: { cookie: ownerCookie } }));
    const afterParallelRoom = afterParallelRooms.jsonBody.sessions.find((s) => s.sessionId === room.sessionId);
    assert.equal(afterParallelRoom.busy, false);
    assert.equal(afterParallelRoom.activeTurnCount, 0);

    // 12. System reply clears activeTurns without triggering handoff, and GET /messages self-heals stale activeTurns
    const sysTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@example-dsh 触发系统消息' },
      }),
    );
    assert.equal(sysTurn.status, 202);
    const sysTid = sysTurn.jsonBody.turns[0].turnId;
    await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-dsh', 'x-hub-host-id': 'example-dsh' },
        params: { sessionId: room.sessionId },
        body: { turnId: sysTid, role: 'system', content: '执行中止 @mom-copilot' },
      }),
    );
    const afterSysRooms = await handleListSessions(makeReq({ headers: { cookie: ownerCookie } }));
    const afterSysRoom = afterSysRooms.jsonBody.sessions.find((s) => s.sessionId === room.sessionId);
    assert.equal(afterSysRoom.busy, false);
    assert.equal(afterSysRoom.activeTurnCount, 0);

    // Simulate a stale activeTurns entry whose turnId already exists in messages and verify GET /messages self-heals it
    const curRoom = await store.getSession(room.sessionId);
    await store.updateSession(room.sessionId, {
      activeHopChain: {
        ...(curRoom.activeHopChain || {}),
        stopped: false,
        updatedAt: new Date().toISOString(),
        activeTurns: { [sysTid]: 'example-dsh' },
      },
    });
    const healedMsgRes = await handleListMessages(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
      }),
    );
    assert.equal(healedMsgRes.status, 200);
    assert.equal(healedMsgRes.jsonBody.session.busy, false);
    assert.equal(healedMsgRes.jsonBody.session.activeTurnCount, 0);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('groupChat V1.5: lead orchestration, parallel Fan-In, @all auto-summary, timeout sweep, idempotency, stop, and ACL', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-group-chat-v15-secret-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'lead-a': 'tok-lead',
    'worker-b': 'tok-b',
    'worker-c': 'tok-c',
    'worker-off': 'tok-off',
  });
  process.env.HUB_ROOM_BATCH_TIMEOUT_MS = '5000';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;

  const store = new MemoryStore();
  await store.upsertHost({ hostId: 'lead-a', displayName: '群主A', adapterType: 'dsh', machine: 'M1', models: ['gpt-5.4'] });
  await store.upsertHost({ hostId: 'worker-b', displayName: '工兵B', adapterType: 'copilot-cli', machine: 'M2', models: ['gpt-5.4'] });
  await store.upsertHost({ hostId: 'worker-c', displayName: '工兵C', adapterType: 'dsh', machine: 'M3', models: ['gpt-5.4'] });
  // worker-off is intentionally offline (lastSeenAt 10 minutes ago)
  store.hosts.set('worker-off', {
    hostId: 'worker-off',
    displayName: '离线D',
    adapterType: 'dsh',
    machine: 'M4',
    lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
  });
  // Configure agent node ACLs: worker-c is owner-only (not allowed for family)
  await store.saveAgentNode({ agentId: 'lead-a', displayName: '群主A', adapterType: 'dsh', allowedMembers: ['owner', 'wife'], tokenHash: 'h1' });
  await store.saveAgentNode({ agentId: 'worker-b', displayName: '工兵B', adapterType: 'copilot-cli', allowedMembers: ['owner', 'wife'], tokenHash: 'h2' });
  await store.saveAgentNode({ agentId: 'worker-c', displayName: '工兵C', adapterType: 'dsh', allowedMembers: ['owner'], tokenHash: 'h3' });
  await store.saveAgentNode({ agentId: 'worker-off', displayName: '离线D', adapterType: 'dsh', allowedMembers: ['owner', 'wife'], tokenHash: 'h4' });
  resetStoreForTest(store);

  const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
  const wifeCookie = buildSessionCookie(signSessionToken('wife'), { secure: false }).split(';')[0];

  try {
    // Reject invalid leadHostId not in participants
    const badCreate = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: {
          kind: 'room',
          title: '无效群主测试',
          participants: ['lead-a', 'worker-b'],
          leadHostId: 'worker-c',
        },
      }),
    );
    assert.equal(badCreate.status, 400);

    // Create V1.5 room with leadHostId='lead-a' and default autoSummarizeAll=true
    const createRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: {
          kind: 'room',
          title: 'V1.5 编排群',
          participants: ['lead-a', 'worker-b', 'worker-c', 'worker-off'],
          leadHostId: 'lead-a',
          maxHops: 2,
        },
      }),
    );
    assert.equal(createRes.status, 201);
    const room = createRes.jsonBody.session;
    assert.equal(room.leadHostId, 'lead-a');
    assert.equal(room.autoSummarizeAll, true);

    // Scenario 1: No @mention routes to Lead; explicit @worker-b goes direct without waking Lead
    const noAt = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '请安排并行排查线上问题' },
      }),
    );
    assert.equal(noAt.status, 202);
    assert.equal(noAt.jsonBody.routeReason, 'lead_default');
    assert.equal(noAt.jsonBody.turns.length, 1);
    assert.equal(noAt.jsonBody.turns[0].hostId, 'lead-a');

    // Scenario 2: Lead dispatches 2 workers in parallel (+ 1 offline worker skipped).
    // Out-of-order completion + explicit @lead-a mention + duplicate callback => triggers Lead summary EXACTLY ONCE!
    const leadDispatchRes = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-lead', 'x-hub-host-id': 'lead-a' },
        params: { sessionId: room.sessionId },
        body: {
          turnId: noAt.jsonBody.turns[0].turnId,
          role: 'assistant',
          content: '分工如下：@worker-b 查前端日志，@worker-c 查后端日志，@worker-off 查网络',
        },
      }),
    );
    assert.equal(leadDispatchRes.status, 201);
    assert.ok(leadDispatchRes.jsonBody.batch);
    assert.equal(leadDispatchRes.jsonBody.batch.workers.length, 2);
    assert.equal(leadDispatchRes.jsonBody.batch.skippedHosts.length, 1);
    assert.equal(leadDispatchRes.jsonBody.batch.skippedHosts[0].hostId, 'worker-off');

    const [w1, w2] = leadDispatchRes.jsonBody.batch.workers;
    const tokByHost = { 'lead-a': 'tok-lead', 'worker-b': 'tok-b', 'worker-c': 'tok-c' };

    // Out-of-order: w2 replies first (and even manually @lead-a -> must NOT trigger summary yet!)
    const w2Reply = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': tokByHost[w2.hostId], 'x-hub-host-id': w2.hostId },
        params: { sessionId: room.sessionId },
        body: { turnId: w2.turnId, role: 'assistant', content: '@lead-a 后端日志已查完，无异常' },
      }),
    );
    assert.equal(w2Reply.status, 201);
    assert.equal(w2Reply.jsonBody.handoff, undefined);

    // Duplicate callback for w2 -> idempotent no-op
    const w2Dup = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': tokByHost[w2.hostId], 'x-hub-host-id': w2.hostId },
        params: { sessionId: room.sessionId },
        body: { turnId: w2.turnId, role: 'assistant', content: '重复回调' },
      }),
    );
    assert.equal(w2Dup.status, 201);
    assert.equal(w2Dup.jsonBody.handoff, undefined);

    // Now w1 completes -> triggers Lead final summary EXACTLY ONCE!
    const w1Reply = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': tokByHost[w1.hostId], 'x-hub-host-id': w1.hostId },
        params: { sessionId: room.sessionId },
        body: { turnId: w1.turnId, role: 'assistant', content: '前端日志发现 1 个超时请求' },
      }),
    );
    assert.equal(w1Reply.status, 201);
    assert.ok(w1Reply.jsonBody.handoff);
    assert.equal(w1Reply.jsonBody.handoff.toHostId, 'lead-a');
    assert.equal(w1Reply.jsonBody.handoff.phase, 'lead_summary');
    const summaryTurnId = w1Reply.jsonBody.handoff.nextTurnId;

    // Duplicate callback for w1 after summary already triggered -> must NOT re-trigger!
    const w1Dup = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': tokByHost[w1.hostId], 'x-hub-host-id': w1.hostId },
        params: { sessionId: room.sessionId },
        body: { turnId: w1.turnId, role: 'assistant', content: '再次重复回调' },
      }),
    );
    assert.equal(w1Dup.jsonBody.handoff, undefined);

    // Lead summary phase CAN dispatch next round of workers when maxHops budget remains!
    const summaryNextRound = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-lead', 'x-hub-host-id': 'lead-a' },
        params: { sessionId: room.sessionId },
        body: { turnId: summaryTurnId, role: 'assistant', content: '阶段汇总完成，进入第2轮：@worker-b 帮我做红队复核' },
      }),
    );
    assert.equal(summaryNextRound.status, 201);
    assert.ok(summaryNextRound.jsonBody.batch);
    assert.equal(summaryNextRound.jsonBody.batch.workers.length, 1);
    assert.equal(summaryNextRound.jsonBody.batch.workers[0].hostId, 'worker-b');
    const r2WorkerTurnId = summaryNextRound.jsonBody.batch.workers[0].turnId;

    // Round 2 worker completes -> triggers round 2 summary (now at maxHops=2, budget exhausted)
    const r2WorkerReply = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-b', 'x-hub-host-id': 'worker-b' },
        params: { sessionId: room.sessionId },
        body: { turnId: r2WorkerTurnId, role: 'assistant', content: '红队复核完成' },
      }),
    );
    assert.equal(r2WorkerReply.status, 201);
    assert.equal(r2WorkerReply.jsonBody.handoff.phase, 'lead_summary');
    const r2SummaryTurnId = r2WorkerReply.jsonBody.handoff.nextTurnId;

    // At maxHops=2, Lead trying to @worker-b again is stopped cleanly by round budget
    const summaryAtCap = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-lead', 'x-hub-host-id': 'lead-a' },
        params: { sessionId: room.sessionId },
        body: { turnId: r2SummaryTurnId, role: 'assistant', content: '总结完毕，@worker-b 超出上限不应再派活' },
      }),
    );
    assert.equal(summaryAtCap.status, 201);
    assert.equal(summaryAtCap.jsonBody.batch, undefined);
    assert.equal(summaryAtCap.jsonBody.handoff, undefined);

    // Explicit @worker-b goes direct without forcing Lead
    const directMention = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@worker-b 单独帮我看一下版本号' },
      }),
    );
    assert.equal(directMention.status, 202);
    assert.equal(directMention.jsonBody.routeReason, 'mention');
    assert.equal(directMention.jsonBody.turns.length, 1);
    assert.equal(directMention.jsonBody.turns[0].hostId, 'worker-b');
    const directReply = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-b', 'x-hub-host-id': 'worker-b' },
        params: { sessionId: room.sessionId },
        body: { turnId: directMention.jsonBody.turns[0].turnId, role: 'assistant', content: '版本号 0.2.9' },
      }),
    );
    assert.equal(directReply.jsonBody.handoff, undefined);

    // Scenario 3: @all dispatches all online members (including lead) in parallel blind-answer round 1, then lead summarizes once all settle!
    const allTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@all 讨论一下发布方案' },
      }),
    );
    assert.equal(allTurn.status, 202);
    assert.equal(allTurn.jsonBody.routeReason, 'mention_all');
    assert.equal(allTurn.jsonBody.turns.length, 3); // lead-a, worker-b, worker-c (worker-off skipped)
    assert.equal(allTurn.jsonBody.skippedHosts.length, 1);
    const leadAllTask = allTurn.jsonBody.turns.find((t) => t.hostId === 'lead-a');
    const bAllTask = allTurn.jsonBody.turns.find((t) => t.hostId === 'worker-b');
    const cAllTask = allTurn.jsonBody.turns.find((t) => t.hostId === 'worker-c');
    assert.ok(leadAllTask && bAllTask && cAllTask);

    // lead-a completes its blind answer first -> still waiting on worker-b and worker-c
    const leadBlindReply = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-lead', 'x-hub-host-id': 'lead-a' },
        params: { sessionId: room.sessionId },
        body: { turnId: leadAllTask.turnId, role: 'assistant', content: '群主盲答：建议灰度发布。' },
      }),
    );
    assert.equal(leadBlindReply.status, 201);
    assert.equal(leadBlindReply.jsonBody.handoff, undefined);

    // worker-b fails with system error -> does NOT stall batch!
    const bFail = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-b', 'x-hub-host-id': 'worker-b' },
        params: { sessionId: room.sessionId },
        body: { turnId: bAllTask.turnId, role: 'system', status: 'failed', error: '模型不可用', content: '⚠️ 模型不可用' },
      }),
    );
    assert.equal(bFail.jsonBody.handoff, undefined);

    // Scenario 4: worker-c never responds -> timeout sweep reconciles expired batch and triggers Lead summary once!
    const sweepRes = await reconcileAllExpiredRoomBatches(store, Date.now() + 60 * 1000);
    assert.equal(sweepRes.triggered, 1);
    const afterSweep = await store.getSession(room.sessionId);
    assert.equal(afterSweep.activeHopChain.phase, 'lead_summary');
    assert.equal(afterSweep.activeHopChain.activeBatch.tasks[cAllTask.turnId].status, 'timed_out');
    assert.equal(afterSweep.activeHopChain.activeBatch.summaryTriggered, true);
    const sweepSummary = summarizeBatchState(afterSweep.activeHopChain.activeBatch);
    assert.equal(sweepSummary.pending, 0);
    assert.equal(sweepSummary.timedOut, 1);
    assert.ok(sweepSummary.terminalTurnIds.includes(cAllTask.turnId));
    assert.ok(sweepSummary.terminalTurnIds.includes(bAllTask.turnId));
    const listAfterSweep = await handleListMessages(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
      }),
    );
    assert.equal(listAfterSweep.status, 200);
    assert.ok(listAfterSweep.jsonBody.session.activeBatch.terminalTurnIds.includes(cAllTask.turnId));

    // Scenario 5: Global stop cancels active chain; late callback after stop does NOT re-trigger Lead!
    const stopRes = await handleStopSession(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: {},
      }),
    );
    assert.equal(stopRes.status, 200);
    const lateReply = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-c', 'x-hub-host-id': 'worker-c' },
        params: { sessionId: room.sessionId },
        body: { turnId: cAllTask.turnId, role: 'assistant', content: '迟到的回复' },
      }),
    );
    assert.equal(lateReply.status, 201);
    assert.equal(lateReply.jsonBody.handoff, undefined);

    // Scenario 6: Non-owner (wife) cannot use Lead to access owner-only node or restricted workspace!
    const wifeRoomRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: {
          kind: 'room',
          title: '权限隔离测试群',
          participants: ['lead-a', 'worker-b'],
          leadHostId: 'lead-a',
        },
      }),
    );
    const sharedRoom = wifeRoomRes.jsonBody.session;
    // 6a. Mixed-ACL room containing owner-only worker-c blocks wife at room entry (403)
    await store.updateSession(sharedRoom.sessionId, { participants: ['lead-a', 'worker-b', 'worker-c'] });
    const blockedEntry = await handleSubmitTurn(
      makeReq({
        headers: { cookie: wifeCookie },
        params: { sessionId: sharedRoom.sessionId },
        body: { prompt: '请帮我查一下' },
      }),
    );
    assert.equal(blockedEntry.status, 403);

    // 6b. Even when wife can enter the room, if worker-c is later restricted (or has hiddenWorkspace for wife),
    // Lead's parallel dispatch re-checks wife's initiator permissions and skips worker-c without elevating!
    await store.saveAgentNode({
      agentId: 'worker-c',
      displayName: '工兵C',
      adapterType: 'dsh',
      allowedMembers: ['owner', 'wife'],
      hiddenWorkspaces: { wife: ['ws-secret'] },
      tokenHash: 'h3',
    });
    await store.updateSession(sharedRoom.sessionId, {
      participants: ['lead-a', 'worker-b', 'worker-c'],
      participantConfigs: {
        'worker-c': { workspaceId: 'ws-secret', workspacePath: '/secret/repo', workspaceTitle: 'Secret' },
      },
    });
    const wifeTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: wifeCookie },
        params: { sessionId: sharedRoom.sessionId },
        body: { prompt: '请帮我查一下' },
      }),
    );
    assert.equal(wifeTurn.status, 202);
    const leadTriesRestrictedWs = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-lead', 'x-hub-host-id': 'lead-a' },
        params: { sessionId: sharedRoom.sessionId },
        body: { turnId: wifeTurn.jsonBody.turns[0].turnId, role: 'assistant', content: '请 @worker-c 和 @worker-b 协助' },
      }),
    );
    assert.equal(leadTriesRestrictedWs.status, 201);
    assert.ok(leadTriesRestrictedWs.jsonBody.batch);
    assert.deepEqual(
      leadTriesRestrictedWs.jsonBody.batch.workers.map((w) => w.hostId),
      ['worker-b'],
    );
    assert.equal(leadTriesRestrictedWs.jsonBody.batch.skippedHosts.length, 1);
    assert.equal(leadTriesRestrictedWs.jsonBody.batch.skippedHosts[0].hostId, 'worker-c');

    // Scenario 7: When primary Lead is offline, fallback lead election picks an online permitted member
    // (preferring completed Copilot workers) to summarize instead of dumping a raw error block.
    store.hosts.get('lead-a').lastSeenAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const hostMapNow = new Map((await store.listHosts()).map((h) => [h.hostId, h]));
    const nodeMapNow = new Map((await store.listAgentNodes()).map((n) => [n.agentId, n]));
    const fallbackPicked = selectFallbackLeadHost({
      leadHostId: 'lead-a',
      participantInfos: [
        { hostId: 'lead-a', displayName: '群主A', adapterType: 'dsh' },
        { hostId: 'worker-b', displayName: '工兵B', adapterType: 'copilot-cli' },
        { hostId: 'worker-c', displayName: '工兵C', adapterType: 'dsh' },
      ],
      batchSnapshot: {
        workers: {
          'worker-b': { status: 'done' },
          'worker-c': { status: 'done' },
        },
      },
      initiator: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      hostMap: hostMapNow,
      nodeMap: nodeMapNow,
    });
    assert.ok(fallbackPicked);
    assert.ok(['worker-b', 'worker-c'].includes(fallbackPicked.hostId));
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('groupChat: multi-line rolePrompt preserves up to 4000 chars, summarizes peer roles, and does not fork sessionEpoch', () => {
  const longMultiLine = '第一行：负责架构审查与风险清单\r\n第二行：输出改动范围与验证命令\n' + '细节说明。'.repeat(900);
  const normalized = normalizeParticipantConfigs(
    {
      'example-dsh': { rolePrompt: longMultiLine },
      'mom-copilot': { rolePrompt: '负责前端实现\n并执行移动端 360px 检查' },
    },
    ['example-dsh', 'mom-copilot'],
    {
      prevConfigs: {
        'example-dsh': { rolePrompt: '旧职责', sessionEpoch: 2 },
      },
    },
  );

  assert.equal(normalized['example-dsh'].rolePrompt.length, MAX_ROLE_PROMPT_CHARS);
  assert.ok(normalized['example-dsh'].rolePrompt.includes('第一行：负责架构审查与风险清单\n第二行：输出改动范围与验证命令'));
  assert.ok(!normalized['example-dsh'].rolePrompt.includes('\r'));
  // Changing only rolePrompt must not increment sessionEpoch
  assert.equal(normalized['example-dsh'].sessionEpoch, 2);

  const prompt = buildGroupChatPrompt({
    roomTitle: '架构评审群',
    targetHost: {
      hostId: 'mom-copilot',
      displayName: '妈妈电脑-copilot',
      rolePrompt: normalized['mom-copilot'].rolePrompt,
    },
    participantInfos: [
      { hostId: 'example-dsh', displayName: '家里 DSH 助手', rolePrompt: normalized['example-dsh'].rolePrompt },
      { hostId: 'mom-copilot', displayName: '妈妈电脑-copilot', rolePrompt: normalized['mom-copilot'].rolePrompt },
    ],
    currentPrompt: '请开始审查',
  });

  // Self receives full multi-line rolePrompt with non-privilege clarification
  assert.ok(prompt.includes('你的专属角色与职责（仅本群提示词约束，不改变工具或目录权限）：\n负责前端实现\n并执行移动端 360px 检查'));
  // Peer role is condensed to a single-line bounded summary rather than injecting 4000 chars
  assert.ok(prompt.includes('职责摘要：第一行：负责架构审查与风险清单 第二行：输出改动范围与验证命令'));
  const peerLine = prompt.split('\n').find((line) => line.startsWith('群内其他 Agent 成员：')) || '';
  assert.ok(peerLine.length < MAX_PEER_ROLE_SUMMARY_CHARS + 120);
});

test('project discussion room: repo/toolkit normalization, git matching, fail-closed dispatch, and explicit confirm repo-init', async () => {
  const {
    normalizeGitRepoSpec,
    normalizeToolkits,
    matchWorkspaceForRepo,
  } = require('../src/lib/groupChat');
  const { handleInitRoomRepo } = require('../src/functions/sessions');

  // 1. Repo & toolkit normalization + injection rejection
  const r1 = normalizeGitRepoSpec('https://github.com/Example-Org/Web-Agent-Hub.git');
  assert.equal(r1.repo, 'example-org/web-agent-hub');
  assert.throws(() => normalizeGitRepoSpec('example-org/repo;rm -rf /'), /非法字符/);
  assert.throws(() => normalizeGitRepoSpec({ url: 'example-org/web-agent-hub', ref: '--upload-pack=evil' }), /非法的分支/);
  const toolkitConfig = JSON.stringify([{ id: 'engineering-toolkit', repo: 'example-org/engineering-toolkit' }]);
  const tks = normalizeToolkits(['engineering-toolkit', 'example-org/custom-skills'], {
    HUB_PRESET_TOOLKITS_JSON: toolkitConfig,
  });
  assert.equal(tks.length, 2);
  assert.equal(tks[0].repo, 'example-org/engineering-toolkit');
  assert.equal(tks[1].repo, 'example-org/custom-skills');

  // 2. End-to-end room creation, auto-match, fail-closed dispatch, and explicit repo-init
  const prevEnv = { ...process.env };
  const store = new MemoryStore();
  resetStoreForTest(store);
  process.env.HUB_SESSION_SECRET = 'project-room-secret-123456';
  process.env.HUB_PRESET_TOOLKITS_JSON = toolkitConfig;
  process.env.HUB_HOST_TOKEN = 'tok-global';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', displayName: 'Owner', role: 'owner', passcode: '1234', allowedHosts: ['*'], workspaceKey: 'owner' },
  ]);

  try {
    const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];

    await store.saveAgentNode({ agentId: 'ready-dsh', displayName: '就绪节点', adapterType: 'dsh', allowedMembers: ['owner'], tokenHash: 'h1' });
    await store.saveAgentNode({ agentId: 'missing-cop', displayName: '缺失节点', adapterType: 'copilot-cli', allowedMembers: ['owner'], tokenHash: 'h2' });
    await store.saveAgentNode({ agentId: 'ambig-dsh', displayName: '多目录节点', adapterType: 'dsh', allowedMembers: ['owner'], tokenHash: 'h3' });

    const nowIso = new Date().toISOString();
    await store.upsertHost({
      hostId: 'ready-dsh',
      displayName: '就绪节点',
      adapterType: 'dsh',
      lastSeenAt: nowIso,
      workspaceTree: [
        {
          workspaceId: 'ws-main',
          title: 'web-agent-hub',
          path: 'C:\\work\\web-agent-hub',
          git: { repo: 'example-org/web-agent-hub', branch: 'main', commit: 'abc1234', dirty: true },
        },
        {
          workspaceId: 'ws-tk',
          title: 'engineering-toolkit',
          path: 'C:\\work\\engineering-toolkit',
          git: { repo: 'example-org/engineering-toolkit', branch: 'main', commit: 'def5678', dirty: false },
        },
      ],
    });
    await store.upsertHost({
      hostId: 'missing-cop',
      displayName: '缺失节点',
      adapterType: 'copilot-cli',
      lastSeenAt: nowIso,
      workspaceTree: [
        { workspaceId: 'ws-other', title: 'other', path: 'C:\\work\\other', git: { repo: 'example-org/other', branch: 'main', commit: '1111111', dirty: false } },
      ],
    });
    await store.upsertHost({
      hostId: 'ambig-dsh',
      displayName: '多目录节点',
      adapterType: 'dsh',
      lastSeenAt: nowIso,
      workspaceTree: [
        { workspaceId: 'ws-a', title: 'copy-a', path: 'C:\\a\\web-agent-hub', git: { repo: 'example-org/web-agent-hub', branch: 'main', commit: 'abc1234', dirty: false } },
        { workspaceId: 'ws-b', title: 'copy-b', path: 'C:\\b\\web-agent-hub', git: { repo: 'example-org/web-agent-hub', branch: 'feat', commit: '9999999', dirty: false } },
      ],
    });

    const createRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: {
          kind: 'room',
          participants: ['ready-dsh', 'missing-cop', 'ambig-dsh'],
          projectRepo: { url: 'example-org/web-agent-hub', ref: 'main' },
          toolkits: ['engineering-toolkit'],
        },
      }),
    );
    assert.equal(createRes.status, 201);
    const room = createRes.jsonBody.session;
    assert.equal(room.projectRepo.repo, 'example-org/web-agent-hub');
    assert.equal(room.projectRepo.ref, 'main');
    assert.equal(room.toolkits[0].repo, 'example-org/engineering-toolkit');
    // Auto-matched single workspace for ready-dsh; fail-closed (no unrelated workspace) for missing-cop & ambig-dsh
    assert.equal(room.participantConfigs['ready-dsh'].workspaceId, 'ws-main');
    assert.equal(room.participantConfigs['ready-dsh'].repoStatus, 'ready');
    assert.equal(room.participantConfigs['missing-cop'].repoStatus, 'needs_init');
    assert.equal(room.participantConfigs['missing-cop'].workspacePath, undefined);
    assert.equal(room.participantConfigs['ambig-dsh'].repoStatus, 'ambiguous');
    assert.equal(room.participantConfigs['ambig-dsh'].workspacePath, undefined);

    // @all discussion dispatches to ALL online participants — nodes without a local clone
    // participate in remote/discussion mode instead of being skipped!
    const turnRes = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@all 评审架构' },
      }),
    );
    assert.equal(turnRes.status, 202);
    // 3-member room with mandatory lead: @all dispatches all 3 online members (including lead) in parallel blind-answer round 1 with ZERO skipped!
    assert.equal(turnRes.jsonBody.turns.length, 3);
    assert.equal(turnRes.jsonBody.skippedHosts, undefined);

    // Prompt builder injects remote/discussion context when target has no local clone
    const remotePrompt = buildGroupChatPrompt({
      roomTitle: room.title,
      targetHost: {
        hostId: 'missing-cop',
        displayName: '无本地仓库节点',
      },
      participantInfos: [{ hostId: 'missing-cop', displayName: '无本地仓库节点' }],
      currentPrompt: '评审架构',
      projectRepo: room.projectRepo,
      toolkits: room.toolkits,
    });
    assert.ok(remotePrompt.includes('本机未克隆该仓库'));

    // Prompt builder injects project repo + git status + read-only toolkit context
    const prompt = buildGroupChatPrompt({
      roomTitle: room.title,
      targetHost: {
        hostId: 'ready-dsh',
        displayName: '就绪节点',
        workspacePath: 'C:\\work\\web-agent-hub',
        matchedGit: { repo: 'example-org/web-agent-hub', branch: 'main', commit: 'abc1234', dirty: true },
        toolkitStatuses: [{ id: 'engineering-toolkit', name: 'engineering-toolkit', repo: 'example-org/engineering-toolkit', status: 'ready', workspacePath: 'C:\\work\\engineering-toolkit' }],
      },
      participantInfos: [{ hostId: 'ready-dsh', displayName: '就绪节点' }],
      currentPrompt: '评审架构',
      projectRepo: room.projectRepo,
      toolkits: room.toolkits,
    });
    assert.ok(prompt.includes('[项目讨论室上下文]'));
    assert.ok(prompt.includes('example-org/web-agent-hub'));
    assert.ok(prompt.includes('有未提交修改'));
    assert.ok(prompt.includes('[附加通用工具箱（只读上下文，严禁修改）]'));
    assert.ok(prompt.includes('C:\\work\\engineering-toolkit'));

    // Explicit confirm required for repo-init
    const noConfirm = await handleInitRoomRepo(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { hostId: 'missing-cop', targetType: 'project' },
      }),
    );
    assert.equal(noConfirm.status, 400);

    const confirmed = await handleInitRoomRepo(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { hostId: 'missing-cop', confirm: true, targetType: 'project' },
      }),
    );
    assert.equal(confirmed.status, 202);
    assert.equal(confirmed.jsonBody.repo, 'example-org/web-agent-hub');
    assert.equal(confirmed.jsonBody.hostId, 'missing-cop');

    // matchWorkspaceForRepo honors preferredWorkspaceId for disambiguation
    const disamb = matchWorkspaceForRepo(store.hosts.get('ambig-dsh').workspaceTree, 'example-org/web-agent-hub', { preferredWorkspaceId: 'ws-b' });
    assert.equal(disamb.status, 'ready');
    assert.equal(disamb.matched.workspaceId, 'ws-b');

    // Compatibility fallback matches exact owner/repo workspaceId/title when older adapter omits ws.git
    const legacyMatch = matchWorkspaceForRepo(
      [{ workspaceId: 'example-org/Example-portal', title: 'example-org/Example-portal', path: 'C:\\work\\Example-portal' }],
      'example-org/example-portal',
    );
    assert.equal(legacyMatch.status, 'ready');
    assert.equal(legacyMatch.matched.path, 'C:\\work\\Example-portal');
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('groupChat mandatory lead: random default, offline auto-failover, and @all lead-only-summary without double speaking', async () => {
  const prevEnv = { ...process.env };
  try {
    process.env.HUB_MEMBERS_JSON = JSON.stringify([
      { memberId: 'dad', displayName: 'Dad', role: 'owner', workspaceKey: 'owner', passcode: '1234' },
    ]);
    process.env.HUB_HOSTS_JSON = JSON.stringify([
      { hostId: 'lead-1', displayName: '群主1', token: 'tok-l1', adapterType: 'copilot-cli' },
      { hostId: 'mem-2', displayName: '成员2', token: 'tok-m2', adapterType: 'dsh' },
      { hostId: 'mem-3', displayName: '成员3', token: 'tok-m3', adapterType: 'dsh' },
    ]);
    process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
      'lead-1': 'tok-l1',
      'mem-2': 'tok-m2',
      'mem-3': 'tok-m3',
    });
    process.env.HUB_SESSION_SECRET = 'test-mandatory-lead-secret';
    delete process.env.HUB_STORAGE_CONNECTION_STRING;
    const store = new MemoryStore();
    resetStoreForTest(store);
    const nowIso = new Date().toISOString();
    const staleIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await store.upsertHost({ hostId: 'lead-1', displayName: '群主1', adapterType: 'copilot-cli' });
    store.hosts.get('lead-1').lastSeenAt = staleIso;
    await store.upsertHost({ hostId: 'mem-2', displayName: '成员2', adapterType: 'dsh' });
    await store.upsertHost({ hostId: 'mem-3', displayName: '成员3', adapterType: 'dsh' });

    const ownerCookie = buildSessionCookie(signSessionToken('dad'), { secure: false }).split(';')[0];

    // 1. Creating a room without leadHostId randomly picks an ONLINE participant (not offline lead-1)
    const createRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: { kind: 'room', participants: ['lead-1', 'mem-2', 'mem-3'] },
      }),
    );
    assert.equal(createRes.status, 201);
    const room = createRes.jsonBody.session;
    assert.ok(['mem-2', 'mem-3'].includes(room.leadHostId), 'auto-assigned lead should prefer online members');
    assert.equal(room.autoSummarizeAll, true);

    // 2. When current lead goes offline, submitting a turn automatically fails over to an online member and persists it
    const originalLead = room.leadHostId;
    const otherOnline = originalLead === 'mem-2' ? 'mem-3' : 'mem-2';
    store.hosts.get(originalLead).lastSeenAt = staleIso;

    const failoverTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '请帮我安排下一步' },
      }),
    );
    assert.equal(failoverTurn.status, 202);
    assert.equal(failoverTurn.jsonBody.leadHostId, otherOnline);
    assert.equal(failoverTurn.jsonBody.turns.length, 1);
    assert.equal(failoverTurn.jsonBody.turns[0].hostId, otherOnline);
    const persistedAfterFailover = await store.getSession(room.sessionId);
    assert.equal(persistedAfterFailover.leadHostId, otherOnline);

    // An online but signed-out lead cannot receive automatic turns or @all.
    await store.upsertHost({ hostId: 'lead-1', controlPlane: { copilotAuthStatus: 'auth_required' } });
    await store.updateSession(room.sessionId, { leadHostId: 'lead-1' });
    const signedOutLead = await handleSubmitTurn(makeReq({
      headers: { cookie: ownerCookie },
      params: { sessionId: room.sessionId },
      body: { prompt: '请继续安排下一步' },
    }));
    assert.equal(signedOutLead.jsonBody.leadHostId, otherOnline);
    assert.deepEqual(signedOutLead.jsonBody.turns.map((turn) => turn.hostId), [otherOnline]);

    // 3. @all when only the lead can execute -> dispatches to the lead once without a summary batch.
    const soloAllTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@all 只有群主在线时测试' },
      }),
    );
    assert.equal(soloAllTurn.status, 202);
    assert.equal(soloAllTurn.jsonBody.turns.length, 1);
    assert.equal(soloAllTurn.jsonBody.turns[0].hostId, otherOnline);
    assert.match(soloAllTurn.jsonBody.skippedHosts.find((host) => host.hostId === 'lead-1').reason, /Copilot 未登录/);
    assert.equal(soloAllTurn.jsonBody.activeBatch, undefined);

    // 4. Bring lead-1 back online -> @all dispatches BOTH online members (lead-1 + lead otherOnline) in parallel blind-answer round 1, then otherOnline summarizes once all finish
    await store.upsertHost({ hostId: 'lead-1', lastSeenAt: nowIso, controlPlane: { copilotAuthStatus: 'authenticated' } });
    const allWithSummaryTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@all 大家一起讨论方案' },
      }),
    );
    assert.equal(allWithSummaryTurn.status, 202);
    assert.equal(allWithSummaryTurn.jsonBody.turns.length, 2);
    const memberTurn = allWithSummaryTurn.jsonBody.turns.find((t) => t.hostId === 'lead-1');
    const leadBlindTurn = allWithSummaryTurn.jsonBody.turns.find((t) => t.hostId === otherOnline);
    assert.ok(memberTurn && leadBlindTurn);
    assert.ok(allWithSummaryTurn.jsonBody.activeBatch);

    const memberReply = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-l1', 'x-hub-host-id': 'lead-1' },
        params: { sessionId: room.sessionId },
        body: { turnId: memberTurn.turnId, role: 'assistant', content: '我建议采用方案 A。' },
      }),
    );
    assert.equal(memberReply.status, 201);
    assert.equal(memberReply.jsonBody.handoff, undefined);

    const leadBlindReply = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': otherOnline === 'mem-2' ? 'tok-m2' : 'tok-m3', 'x-hub-host-id': otherOnline },
        params: { sessionId: room.sessionId },
        body: { turnId: leadBlindTurn.turnId, role: 'assistant', content: '我独立倾向方案 B。' },
      }),
    );
    assert.equal(leadBlindReply.status, 201);
    assert.ok(leadBlindReply.jsonBody.handoff);
    assert.equal(leadBlindReply.jsonBody.handoff.phase, 'lead_summary');
    assert.equal(leadBlindReply.jsonBody.handoff.toHostId, otherOnline);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('groupChat @all fanout: 6-8 member rooms dispatch all non-lead members without silent drops and surface truncated hosts', async () => {
  assert.equal(MAX_ALL_FANOUT, MAX_ROOM_PARTICIPANTS);
  assert.equal(MAX_ALL_FANOUT, 8);

  // 1. Unit check on resolveInitialRoomTargets when a tighter maxFanout cap is applied:
  //    - autoSummarizeAll=true: lead does NOT consume non-lead discussion slots; overflow goes to truncatedHostIds
  //    - autoSummarizeAll=false: lead is preserved and displaced/overflow hosts go to truncatedHostIds (never silently dropped)
  const sixParticipants = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'];
  const sixInfos = sixParticipants.map((hostId) => ({ hostId, displayName: hostId }));

  const cappedAutoSum = resolveInitialRoomTargets({
    prompt: '@all 排查问题',
    participants: sixParticipants,
    participantInfos: sixInfos,
    leadHostId: 'm1',
    autoSummarizeAll: true,
    maxFanout: 4,
  });
  assert.equal(cappedAutoSum.reason, 'mention_all');
  assert.deepEqual(cappedAutoSum.targetHostIds, ['m2', 'm3', 'm4', 'm5', 'm1']);
  assert.deepEqual(cappedAutoSum.truncatedHostIds, ['m6']);

  const cappedNoAutoSum = resolveInitialRoomTargets({
    prompt: '@all 排查问题',
    participants: sixParticipants,
    participantInfos: sixInfos,
    leadHostId: 'm6',
    autoSummarizeAll: false,
    maxFanout: 4,
  });
  assert.equal(cappedNoAutoSum.reason, 'mention_all');
  assert.deepEqual(cappedNoAutoSum.targetHostIds, ['m1', 'm2', 'm3', 'm6']);
  assert.deepEqual(cappedNoAutoSum.truncatedHostIds, ['m4', 'm5']);

  // 2. End-to-end 6-member and 8-member rooms: @all with lead dispatches all 5 and 7 non-lead members respectively
  const prevEnv = { ...process.env };
  try {
    const eightIds = ['host-1', 'host-2', 'host-3', 'host-4', 'host-5', 'host-6', 'host-7', 'host-8'];
    process.env.HUB_MEMBERS_JSON = JSON.stringify([
      { memberId: 'owner', displayName: 'Owner', role: 'owner', workspaceKey: 'owner', passcode: '1234' },
    ]);
    process.env.HUB_HOST_TOKENS_JSON = JSON.stringify(
      Object.fromEntries(eightIds.map((id) => [id, `tok-${id}`])),
    );
    process.env.HUB_SESSION_SECRET = 'test-all-fanout-8-secret';
    delete process.env.HUB_STORAGE_CONNECTION_STRING;
    delete process.env.WEB_PUBSUB_CONNECTION_STRING;

    const store = new MemoryStore();
    resetStoreForTest(store);
    const nowIso = new Date().toISOString();
    for (const id of eightIds) {
      await store.upsertHost({ hostId: id, displayName: `节点-${id}`, adapterType: 'dsh', lastSeenAt: nowIso });
    }

    const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];

    // 6-member room (1 lead + 5 non-lead): expects 5 non-lead dispatches, 0 skipped
    const sixRoomRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: {
          kind: 'room',
          title: '六人群测试',
          participants: eightIds.slice(0, 6),
          leadHostId: 'host-1',
        },
      }),
    );
    assert.equal(sixRoomRes.status, 201);
    const sixAllTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: sixRoomRes.jsonBody.session.sessionId },
        body: { prompt: '@all 请全体排查' },
      }),
    );
    assert.equal(sixAllTurn.status, 202);
    assert.equal(sixAllTurn.jsonBody.routeReason, 'mention_all');
    assert.deepEqual(
      sixAllTurn.jsonBody.turns.map((t) => t.hostId),
      ['host-2', 'host-3', 'host-4', 'host-5', 'host-6', 'host-1'],
    );
    assert.equal(sixAllTurn.jsonBody.activeBatch.total, 6);
    assert.equal(sixAllTurn.jsonBody.skippedHosts, undefined);

    // 8-member full room (1 lead + 7 non-lead): expects all 8 dispatches (including lead), 0 skipped
    const eightRoomRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: {
          kind: 'room',
          title: '满员八人群测试',
          participants: eightIds,
          leadHostId: 'host-1',
        },
      }),
    );
    assert.equal(eightRoomRes.status, 201);
    const eightAllTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: eightRoomRes.jsonBody.session.sessionId },
        body: { prompt: '@all 满员群全员讨论' },
      }),
    );
    assert.equal(eightAllTurn.status, 202);
    assert.equal(eightAllTurn.jsonBody.routeReason, 'mention_all');
    assert.deepEqual(
      eightAllTurn.jsonBody.turns.map((t) => t.hostId),
      ['host-2', 'host-3', 'host-4', 'host-5', 'host-6', 'host-7', 'host-8', 'host-1'],
    );
    assert.equal(eightAllTurn.jsonBody.activeBatch.total, 8);
    assert.equal(eightAllTurn.jsonBody.skippedHosts, undefined);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('groupChat configurable maxHops and maxParallelWorkers default to 5 and allow custom bounds', () => {
  const {
    DEFAULT_MAX_HOPS,
    DEFAULT_MAX_PARALLEL_WORKERS,
    clampMaxHops,
    clampMaxParallelWorkers,
    resolveLeadWorkerTargets,
  } = require('../src/lib/groupChat');

  assert.equal(DEFAULT_MAX_HOPS, 5);
  assert.equal(DEFAULT_MAX_PARALLEL_WORKERS, 5);
  assert.equal(clampMaxHops(undefined), 5);
  assert.equal(clampMaxHops(12), 12);
  assert.equal(clampMaxHops(99), 20);
  assert.equal(clampMaxParallelWorkers(undefined), 5);
  assert.equal(clampMaxParallelWorkers(7), 7);
  assert.equal(clampMaxParallelWorkers(0), 1);

  const participants = [
    { hostId: 'lead', displayName: '群主' },
    { hostId: 'w1', displayName: 'W1' },
    { hostId: 'w2', displayName: 'W2' },
    { hostId: 'w3', displayName: 'W3' },
    { hostId: 'w4', displayName: 'W4' },
    { hostId: 'w5', displayName: 'W5' },
    { hostId: 'w6', displayName: 'W6' },
  ];
  const decision = resolveLeadWorkerTargets({
    replyText: '@w1 @w2 @w3 @w4 @w5 @w6 一起并发排查',
    leadHostId: 'lead',
    participantInfos: participants,
    hopChain: { roundsUsed: 0, turnsUsed: 1, maxRounds: 8 },
    maxHops: 8,
    maxParallelWorkers: 5,
  });
  assert.deepEqual(decision.targetHostIds, ['w1', 'w2', 'w3', 'w4', 'w5']);

  const customCap = resolveLeadWorkerTargets({
    replyText: '@w1 @w2 @w3 @w4 并发',
    leadHostId: 'lead',
    participantInfos: participants,
    hopChain: { roundsUsed: 0, turnsUsed: 1, maxRounds: 8 },
    maxHops: 8,
    maxParallelWorkers: 2,
  });
  assert.deepEqual(customCap.targetHostIds, ['w1', 'w2']);
});

test('single-host multi-participant groupChat: 1 Agent with 2 roles speaks, handoffs, @all summarizes, allows user interjection, creates 0 work orders, and keeps legacy rooms compatible', async () => {
  const prevEnv = { ...process.env };
  const store = new MemoryStore();
  resetStoreForTest(store);
  process.env.HUB_SESSION_SECRET = 'single-host-room-secret-123456';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'solo-pc': 'tok-solo' });
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', displayName: 'Owner', role: 'owner', passcode: '1234', allowedHosts: ['*'], workspaceKey: 'owner' },
  ]);

  const origFetch = global.fetch;
  const pubsubCalls = [];
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://mock.webpubsub.azure.com;AccessKey=testkey123456789012345678901234567890;Version=1.0;';
  process.env.WEB_PUBSUB_HUB = 'agent_hub';
  global.fetch = async (url, opts) => {
    pubsubCalls.push({ url: String(url), body: opts && opts.body ? JSON.parse(opts.body) : null });
    return { ok: true, status: 202, text: async () => '' };
  };

  try {
    const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
    await store.saveAgentNode({
      agentId: 'solo-pc',
      displayName: '家里主力机',
      adapterType: 'dsh',
      allowedMembers: ['owner'],
    });
    await store.upsertHost({
      hostId: 'solo-pc',
      displayName: '家里主力机',
      adapterType: 'dsh',
      lastSeenAt: new Date().toISOString(),
    });

    // 1. Legacy 1-host-1-participant room still works identically without hostId in participantConfigs
    const legacyRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: { kind: 'room', title: '旧版单节点群', participants: ['solo-pc'] },
      }),
    );
    assert.equal(legacyRes.status, 201);
    assert.deepEqual(legacyRes.jsonBody.session.participants, ['solo-pc']);
    assert.equal(legacyRes.jsonBody.session.participantInfos[0].participantId, 'solo-pc');
    assert.equal(legacyRes.jsonBody.session.participantInfos[0].hostId, 'solo-pc');
    assert.equal(legacyRes.jsonBody.session.participantInfos[0].sameHostShared, false);

    // 2. Single-host 2-participant room: Architect (lead) + Tester backed by the same solo-pc host
    const roomRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: {
          kind: 'room',
          title: '单机双角色评审群',
          participants: ['solo-pc', 'solo-pc__r2'],
          leadHostId: 'solo-pc',
          participantConfigs: {
            'solo-pc': { displayName: '架构师', rolePrompt: '负责架构评审与方案收束' },
            'solo-pc__r2': { hostId: 'solo-pc', displayName: '测试员', rolePrompt: '负责边界条件与验收测试' },
          },
        },
      }),
    );
    assert.equal(roomRes.status, 201);
    const room = roomRes.jsonBody.session;
    assert.deepEqual(room.participants, ['solo-pc', 'solo-pc__r2']);
    assert.equal(room.leadHostId, 'solo-pc');
    assert.equal(room.participantInfos.length, 2);
    assert.equal(room.participantInfos[0].sameHostShared, true);
    assert.equal(room.participantInfos[0].sameHostCount, 2);
    assert.equal(room.participantInfos[1].participantId, 'solo-pc__r2');
    assert.equal(room.participantInfos[1].hostId, 'solo-pc');
    assert.equal(room.participantInfos[1].displayName, '测试员');
    assert.equal(room.participantInfos[1].sameHostShared, true);

    // 3. Direct @测试员 routes exclusively to solo-pc__r2 on host:solo-pc with same-host boundary prompt
    pubsubCalls.length = 0;
    const mentionTesterRes = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@测试员 请先自报家门' },
      }),
    );
    assert.equal(mentionTesterRes.status, 202);
    assert.equal(mentionTesterRes.jsonBody.turns.length, 1);
    assert.equal(mentionTesterRes.jsonBody.turns[0].participantId, 'solo-pc__r2');
    assert.equal(mentionTesterRes.jsonBody.turns[0].hostId, 'solo-pc');
    assert.equal(mentionTesterRes.jsonBody.turns[0].displayName, '测试员');

    const turnStartCall = pubsubCalls.find((c) => c.body && c.body.type === 'turn.start');
    assert.ok(turnStartCall, 'expected turn.start dispatched to host:solo-pc');
    assert.ok(turnStartCall.url.includes('host%3Asolo-pc'));
    assert.equal(turnStartCall.body.payload.participantId, 'solo-pc__r2');
    assert.match(turnStartCall.body.payload.prompt, /同一台机器/);
    assert.match(turnStartCall.body.payload.prompt, /派单/);

    const directTesterReply = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-solo', 'x-hub-host-id': 'solo-pc' },
        params: { sessionId: room.sessionId },
        body: {
          turnId: mentionTesterRes.jsonBody.turns[0].turnId,
          participantId: 'solo-pc__r2',
          role: 'assistant',
          content: '我是测试员，已就位。',
        },
      }),
    );
    assert.equal(directTesterReply.status, 201);
    assert.equal(directTesterReply.jsonBody.message.senderId, 'solo-pc__r2');
    assert.equal(directTesterReply.jsonBody.message.senderName, '测试员');

    // 4. User asks room (default routes to lead 架构师) -> 架构师 @测试员 triggers controlled handoff -> 测试员 replies -> auto lead summary
    pubsubCalls.length = 0;
    const askArchRes = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '请拆解这个需求并让测试员评审边界' },
      }),
    );
    assert.equal(askArchRes.status, 202);
    assert.equal(askArchRes.jsonBody.turns[0].participantId, 'solo-pc');

    pubsubCalls.length = 0;
    const archDispatchRes = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-solo', 'x-hub-host-id': 'solo-pc' },
        params: { sessionId: room.sessionId },
        body: {
          turnId: askArchRes.jsonBody.turns[0].turnId,
          participantId: 'solo-pc',
          role: 'assistant',
          content: '方案拆解完毕，请 @测试员 列出 3 个边界用例。',
        },
      }),
    );
    assert.equal(archDispatchRes.status, 201);
    assert.equal(archDispatchRes.jsonBody.message.senderId, 'solo-pc');
    assert.equal(archDispatchRes.jsonBody.message.senderName, '架构师');

    const handoffEvent = pubsubCalls.find((c) => c.body && c.body.type === 'room.handoff');
    assert.ok(handoffEvent, 'expected room.handoff from 架构师 to 测试员');
    assert.equal(handoffEvent.body.payload.fromParticipantId, 'solo-pc');
    assert.equal(handoffEvent.body.payload.toParticipantId, 'solo-pc__r2');
    assert.equal(handoffEvent.body.payload.toHostId, 'solo-pc');
    assert.equal(handoffEvent.body.payload.sameHostShared, true);

    const testerHandoffStart = pubsubCalls.find((c) => c.body && c.body.type === 'turn.start');
    assert.ok(testerHandoffStart);
    assert.equal(testerHandoffStart.body.payload.participantId, 'solo-pc__r2');

    // Tester finishes handoff reply -> auto-triggers lead summary back to 架构师
    pubsubCalls.length = 0;
    const testerReplyRes = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-solo', 'x-hub-host-id': 'solo-pc' },
        params: { sessionId: room.sessionId },
        body: {
          turnId: testerHandoffStart.body.turnId,
          participantId: 'solo-pc__r2',
          role: 'assistant',
          content: '边界用例：1) 同机排队 2) 独立 Session 3) 旧群兼容。',
        },
      }),
    );
    assert.equal(testerReplyRes.status, 201);
    assert.equal(testerReplyRes.jsonBody.message.senderId, 'solo-pc__r2');
    assert.equal(testerReplyRes.jsonBody.message.senderName, '测试员');

    const archSummaryStart = pubsubCalls.find((c) => c.body && c.body.type === 'turn.start');
    assert.ok(archSummaryStart, 'expected lead summary dispatched back to 架构师');
    assert.equal(archSummaryStart.body.payload.participantId, 'solo-pc');

    await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-solo', 'x-hub-host-id': 'solo-pc' },
        params: { sessionId: room.sessionId },
        body: {
          turnId: archSummaryStart.body.turnId,
          participantId: 'solo-pc',
          role: 'assistant',
          content: '架构师汇总：双方已对齐 3 个边界用例。',
        },
      }),
    );

    // 5. @all dispatches both participants (测试员 + lead 架构师) in parallel blind-answer round 1, then auto-triggers lead (架构师) summary
    pubsubCalls.length = 0;
    const allTurnRes = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@all 评估一下这次改动的风险' },
      }),
    );
    assert.equal(allTurnRes.status, 202);
    assert.equal(allTurnRes.jsonBody.turns.length, 2);
    const testerAllTurn = allTurnRes.jsonBody.turns.find((t) => t.participantId === 'solo-pc__r2');
    const archAllTurn = allTurnRes.jsonBody.turns.find((t) => t.participantId === 'solo-pc');
    assert.ok(testerAllTurn && archAllTurn);

    // Tester finishes @all turn first -> still waiting on lead (架构师) blind answer
    pubsubCalls.length = 0;
    await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-solo', 'x-hub-host-id': 'solo-pc' },
        params: { sessionId: room.sessionId },
        body: {
          turnId: testerAllTurn.turnId,
          participantId: 'solo-pc__r2',
          role: 'assistant',
          content: '测试视角风险：同机串行排队需要准确提示。',
        },
      }),
    );
    assert.equal(pubsubCalls.find((c) => c.body && c.body.type === 'turn.start'), undefined);

    // Architect finishes @all blind answer -> lead summary auto-dispatches to solo-pc
    pubsubCalls.length = 0;
    await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-solo', 'x-hub-host-id': 'solo-pc' },
        params: { sessionId: room.sessionId },
        body: {
          turnId: archAllTurn.turnId,
          participantId: 'solo-pc',
          role: 'assistant',
          content: '架构视角风险：需隔离首轮盲答与汇总状态。',
        },
      }),
    );
    const summaryDispatch = pubsubCalls.find((c) => c.body && c.body.type === 'turn.start');
    assert.ok(summaryDispatch, 'expected lead summary dispatched to solo-pc after all participants finished');
    assert.equal(summaryDispatch.body.payload.participantId, 'solo-pc');

    // 6. User can interject at any time and 0 work orders were created
    const interjectRes = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@架构师 补充一下回滚方案' },
      }),
    );
    assert.equal(interjectRes.status, 202);
    assert.equal(interjectRes.jsonBody.turns[0].participantId, 'solo-pc');

    const workOrders = await store.listWorkOrders(room.sessionId);
    assert.equal(workOrders.length, 0);
  } finally {
    global.fetch = origFetch;
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('groupChat @all parallel blind-answer + structured lead summary, solo lead online, and lead round-1 failure failover', async () => {
  const prevEnv = { ...process.env };
  const origFetch = global.fetch;
  const pubsubCalls = [];
  try {
    process.env.HUB_SESSION_SECRET = 'test-blind-answer-secret-123456';
    process.env.HUB_MEMBERS_JSON = JSON.stringify([
      { memberId: 'owner', displayName: 'Owner', role: 'owner', passcode: '1234', allowedHosts: ['*'], workspaceKey: 'owner' },
    ]);
    process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
      'lead-1': 'tok-l1',
      'mem-2': 'tok-m2',
      'mem-3': 'tok-m3',
    });
    process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://mock.webpubsub.azure.com;AccessKey=testkey123456789012345678901234567890;Version=1.0;';
    process.env.WEB_PUBSUB_HUB = 'agent_hub';
    global.fetch = async (url, opts) => {
      pubsubCalls.push({ url: String(url), body: opts && opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 202, text: async () => '' };
    };

    const store = new MemoryStore();
    resetStoreForTest(store);
    const nowIso = new Date().toISOString();
    const staleIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await store.upsertHost({ hostId: 'lead-1', displayName: '主群主', adapterType: 'copilot-cli', lastSeenAt: nowIso });
    await store.upsertHost({ hostId: 'mem-2', displayName: '成员2', adapterType: 'dsh', lastSeenAt: nowIso });
    await store.upsertHost({ hostId: 'mem-3', displayName: '成员3', adapterType: 'dsh', lastSeenAt: nowIso });

    const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
    const roomRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: {
          kind: 'room',
          title: '并行盲答测试群',
          participants: ['lead-1', 'mem-2', 'mem-3'],
          leadHostId: 'lead-1',
          autoSummarizeAll: true,
        },
      }),
    );
    assert.equal(roomRes.status, 201);
    const room = roomRes.jsonBody.session;

    // 1. @all parallel blind-answer + structured Round-2 lead_summary
    pubsubCalls.length = 0;
    const allTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@all 评估技术路线 A vs B' },
      }),
    );
    assert.equal(allTurn.status, 202);
    assert.equal(allTurn.jsonBody.turns.length, 3);
    assert.equal(allTurn.jsonBody.activeBatch.total, 3);

    const turnStartCalls = pubsubCalls.filter((c) => c.body && c.body.type === 'turn.start');
    assert.equal(turnStartCalls.length, 3);
    const leadBlindDispatch = turnStartCalls.find((c) => c.body.payload.participantId === 'lead-1');
    assert.ok(leadBlindDispatch, 'lead must be dispatched in round 1');
    assert.match(leadBlindDispatch.body.payload.prompt, /全员并行盲答阶段/);
    assert.match(leadBlindDispatch.body.payload.prompt, /独立成员身份/);
    assert.match(leadBlindDispatch.body.payload.prompt, /再次唤醒你做最终汇总/);

    const leadT = allTurn.jsonBody.turns.find((t) => t.hostId === 'lead-1');
    const m2T = allTurn.jsonBody.turns.find((t) => t.hostId === 'mem-2');
    const m3T = allTurn.jsonBody.turns.find((t) => t.hostId === 'mem-3');

    // Non-leads finish first -> summary must NOT trigger until lead also finishes round 1
    const r2 = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-m2', 'x-hub-host-id': 'mem-2' },
        params: { sessionId: room.sessionId },
        body: { turnId: m2T.turnId, role: 'assistant', content: '成员2盲答：支持路线 A。' },
      }),
    );
    assert.equal(r2.jsonBody.handoff, undefined);
    const r3 = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-m3', 'x-hub-host-id': 'mem-3' },
        params: { sessionId: room.sessionId },
        body: { turnId: m3T.turnId, role: 'assistant', content: '成员3盲答：支持路线 B。' },
      }),
    );
    assert.equal(r3.jsonBody.handoff, undefined);

    // Lead finishes round 1 -> triggers round-2 structured lead_summary back to lead-1
    pubsubCalls.length = 0;
    const rLead = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-l1', 'x-hub-host-id': 'lead-1' },
        params: { sessionId: room.sessionId },
        body: { turnId: leadT.turnId, role: 'assistant', content: '主群主盲答：倾向路线 A，但需控风险。' },
      }),
    );
    assert.equal(rLead.status, 201);
    assert.ok(rLead.jsonBody.handoff);
    assert.equal(rLead.jsonBody.handoff.phase, 'lead_summary');
    assert.equal(rLead.jsonBody.handoff.toHostId, 'lead-1');

    const summaryCall = pubsubCalls.find((c) => c.body && c.body.type === 'turn.start');
    assert.ok(summaryCall, 'expected lead_summary turn.start');
    assert.equal(summaryCall.body.payload.participantId, 'lead-1');
    assert.match(summaryCall.body.payload.prompt, /全员共识/);
    assert.match(summaryCall.body.payload.prompt, /关键分歧与补充证据/);
    assert.match(summaryCall.body.payload.prompt, /群主独立判断与拍板/);
    assert.match(summaryCall.body.payload.prompt, /第一轮盲答观点/);
    assert.match(summaryCall.body.payload.prompt, /主群主盲答：倾向路线 A/);

    const sessAfterSummaryTrigger = await store.getSession(room.sessionId);
    assert.ok(
      sessAfterSummaryTrigger.activeHopChain.turnsUsed <= sessAfterSummaryTrigger.activeHopChain.maxTotalTurns,
      'maxTotalTurns budget must cover round-1 blind answers + round-2 summary',
    );

    // Complete lead summary
    await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-l1', 'x-hub-host-id': 'lead-1' },
        params: { sessionId: room.sessionId },
        body: { turnId: rLead.jsonBody.handoff.nextTurnId, role: 'assistant', content: '最终三段式汇总完成。' },
      }),
    );

    // 2. Lead round-1 failure while still online -> triggers Lead Failover to a healthy online member
    pubsubCalls.length = 0;
    const failRoundTurn = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@all 再次评审上线风险' },
      }),
    );
    assert.equal(failRoundTurn.status, 202);
    assert.equal(failRoundTurn.jsonBody.turns.length, 3);
    const fLeadT = failRoundTurn.jsonBody.turns.find((t) => t.hostId === 'lead-1');
    const fM2T = failRoundTurn.jsonBody.turns.find((t) => t.hostId === 'mem-2');
    const fM3T = failRoundTurn.jsonBody.turns.find((t) => t.hostId === 'mem-3');

    // Lead fails in round 1 (host still online), mem-3 also fails, only mem-2 succeeds
    await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-l1', 'x-hub-host-id': 'lead-1' },
        params: { sessionId: room.sessionId },
        body: { turnId: fLeadT.turnId, role: 'system', status: 'failed', error: '模型限流', content: '⚠️ 模型限流' },
      }),
    );
    await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-m3', 'x-hub-host-id': 'mem-3' },
        params: { sessionId: room.sessionId },
        body: { turnId: fM3T.turnId, role: 'system', status: 'failed', error: '超时', content: '⚠️ 超时' },
      }),
    );
    pubsubCalls.length = 0;
    const fM2Reply = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-m2', 'x-hub-host-id': 'mem-2' },
        params: { sessionId: room.sessionId },
        body: { turnId: fM2T.turnId, role: 'assistant', content: '成员2正常完成盲答。' },
      }),
    );
    assert.equal(fM2Reply.status, 201);
    assert.ok(fM2Reply.jsonBody.handoff);
    assert.equal(fM2Reply.jsonBody.handoff.phase, 'lead_summary');
    assert.equal(fM2Reply.jsonBody.handoff.toHostId, 'mem-2');
    assert.equal(fM2Reply.jsonBody.handoff.isFallbackLead, true);
    const failoverDispatch = pubsubCalls.find((c) => c.body && c.body.type === 'turn.start');
    assert.ok(failoverDispatch);
    assert.equal(failoverDispatch.body.payload.participantId, 'mem-2');
    assert.match(failoverDispatch.body.payload.prompt, /代理群主/);
    const sessAfterFailover = await store.getSession(room.sessionId);
    assert.equal(sessAfterFailover.leadHostId, 'mem-2');

    // 3. Solo lead online -> single round reply, no activeBatch, no second-round summary
    store.hosts.get('lead-1').lastSeenAt = staleIso;
    store.hosts.get('mem-3').lastSeenAt = staleIso;
    pubsubCalls.length = 0;
    const soloAll = await handleSubmitTurn(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: room.sessionId },
        body: { prompt: '@all 只有群主在线时讨论' },
      }),
    );
    assert.equal(soloAll.status, 202);
    assert.equal(soloAll.jsonBody.turns.length, 1);
    assert.equal(soloAll.jsonBody.turns[0].hostId, 'mem-2');
    assert.equal(soloAll.jsonBody.activeBatch, undefined);
    const soloDispatch = pubsubCalls.find((c) => c.body && c.body.type === 'turn.start');
    assert.ok(soloDispatch);
    assert.match(soloDispatch.body.payload.prompt, /当前群内仅你在线/);
    const soloReply = await handleAppendMessage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-m2', 'x-hub-host-id': 'mem-2' },
        params: { sessionId: room.sessionId },
        body: { turnId: soloAll.jsonBody.turns[0].turnId, role: 'assistant', content: '仅我在线，直接回复。' },
      }),
    );
    assert.equal(soloReply.status, 201);
    assert.equal(soloReply.jsonBody.handoff, undefined);
  } finally {
    global.fetch = origFetch;
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('groupChat shared timeline (Acceptance 1 & 2): 4096 B inline vs 4097 B indexed + UTF-8 paging, and 20x1 KiB burst budget', async () => {
  assert.equal(DEFAULT_INLINE_MESSAGE_MAX_BYTES, 4096);
  assert.equal(DEFAULT_ENVELOPE_INLINE_BUDGET_BYTES, 16384);
  assert.equal(DEFAULT_TIMELINE_PAGE_BYTES, 8192);

  // Acceptance 1a: Exact 4096 UTF-8 bytes -> directly inlined in full (no 700-char truncation!)
  const exact4096 = `${'A'.repeat(4080)}TAIL_MARKER_4096`;
  assert.equal(Buffer.byteLength(exact4096, 'utf8'), 4096);
  const ctx4096 = buildGroupChatContext({
    roomTitle: '边界测试群',
    targetHost: { participantId: 'h1', hostId: 'h1', displayName: 'DSH' },
    participantInfos: [{ participantId: 'h1', hostId: 'h1', displayName: 'DSH' }],
    recentMessages: [
      { messageId: 'm_4096', seq: 1, role: 'assistant', senderName: 'Copilot', content: exact4096 },
    ],
    currentPrompt: '请确认',
  });
  assert.deepEqual(ctx4096.inlinedMessageIds, ['m_4096']);
  assert.equal(ctx4096.indexedMessages.length, 0);
  assert.ok(ctx4096.prompt.includes('TAIL_MARKER_4096'), '4096 B message must be inlined in full through the tail');

  // Acceptance 1b: 4097 UTF-8 bytes -> indexed (NOT truncated to 700 chars) and paged to the last byte
  const exact4097 = `${'B'.repeat(4081)}TAIL_MARKER_4097`;
  assert.equal(Buffer.byteLength(exact4097, 'utf8'), 4097);
  const ctx4097 = buildGroupChatContext({
    roomTitle: '边界测试群',
    targetHost: { participantId: 'h1', hostId: 'h1', displayName: 'DSH' },
    participantInfos: [{ participantId: 'h1', hostId: 'h1', displayName: 'DSH' }],
    recentMessages: [
      { messageId: 'm_4097', seq: 1, role: 'assistant', senderName: 'Copilot', content: exact4097 },
    ],
    currentPrompt: '请确认',
  });
  assert.deepEqual(ctx4097.inlinedMessageIds, []);
  assert.equal(ctx4097.indexedMessages.length, 1);
  assert.equal(ctx4097.indexedMessages[0].messageId, 'm_4097');
  assert.equal(ctx4097.indexedMessages[0].totalBytes, 4097);
  assert.match(ctx4097.prompt, /\[未载入\]/);
  assert.match(ctx4097.prompt, /messageId=m_4097/);
  assert.ok(!ctx4097.prompt.includes('B'.repeat(100)), 'must not silently inline a 700-char prefix of an indexed message');

  // Multi-byte UTF-8 safe paging to final byte
  const utf8Long = `${'中文测试字符'.repeat(800)}末尾结论：DSH 尚未验证`;
  const expectedSha = sha256Utf8(utf8Long);
  let offset = 0;
  let assembled = '';
  let pages = 0;
  while (true) {
    const page = sliceUtf8Page(utf8Long, offset, 2048);
    assert.equal(page.sha256, expectedSha);
    assert.ok(!page.content.includes('\uFFFD'), 'page boundary must never split a UTF-8 codepoint');
    assembled += page.content;
    pages += 1;
    if (page.eof) break;
    offset = page.nextOffset;
  }
  assert.ok(pages >= 5);
  assert.equal(assembled, utf8Long);

  // Acceptance 2: Burst of 20 consecutive 1 KiB short messages -> 16 KiB inline cap, remaining 4 indexed with unreadRange
  const burstMessages = Array.from({ length: 20 }, (_, i) => ({
    messageId: `m_burst_${i + 1}`,
    seq: i + 1,
    role: 'assistant',
    senderName: 'Worker',
    content: `MSG_${String(i + 1).padStart(2, '0')}_${'X'.repeat(1024 - 7)}`,
  }));
  for (const m of burstMessages) {
    assert.equal(Buffer.byteLength(m.content, 'utf8'), 1024);
  }
  const burstCtx = buildGroupChatContext({
    roomTitle: '突发消息群',
    targetHost: { participantId: 'h1', hostId: 'h1', displayName: 'DSH' },
    participantInfos: [{ participantId: 'h1', hostId: 'h1', displayName: 'DSH' }],
    recentMessages: burstMessages,
    currentPrompt: '',
  });
  assert.equal(burstCtx.inlinedMessageIds.length, 16);
  assert.equal(burstCtx.inlineBytesUsed, 16384);
  assert.equal(burstCtx.indexedMessages.length, 4);
  assert.deepEqual(
    burstCtx.indexedMessages.map((m) => m.messageId),
    ['m_burst_17', 'm_burst_18', 'm_burst_19', 'm_burst_20'],
  );
  assert.deepEqual(burstCtx.unreadRange, {
    count: 4,
    firstSeq: 17,
    lastSeq: 20,
    messageIds: ['m_burst_17', 'm_burst_18', 'm_burst_19', 'm_burst_20'],
  });
  assert.match(burstCtx.prompt, /seq #17\.\.#20/);
});

test('groupChat shared timeline API (Acceptance 3): >8 KiB tail counterexample survives >16 messages, contiguous read cursor, room ACL, hash mismatch, and immutable artifacts', async () => {
  const prevEnv = { ...process.env };
  try {
    process.env.HUB_MEMBERS_JSON = JSON.stringify([
      { memberId: 'owner', displayName: 'Owner', role: 'owner', workspaceKey: 'owner', passcode: '1234' },
      { memberId: 'outsider', displayName: 'Outsider', role: 'member', workspaceKey: 'outsider', passcode: '5678' },
    ]);
    process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
      'dsh-host': 'tok-dsh',
      'copilot-host': 'tok-copilot',
      'rogue-host': 'tok-rogue',
    });
    process.env.HUB_SESSION_SECRET = 'test-timeline-api-secret';
    delete process.env.HUB_STORAGE_CONNECTION_STRING;
    delete process.env.WEB_PUBSUB_CONNECTION_STRING;

    const store = new MemoryStore();
    resetStoreForTest(store);
    const nowIso = new Date().toISOString();
    await store.upsertHost({ hostId: 'dsh-host', displayName: 'DSH', adapterType: 'dsh', lastSeenAt: nowIso });
    await store.upsertHost({ hostId: 'copilot-host', displayName: 'Copilot', adapterType: 'copilot-cli', lastSeenAt: nowIso });
    await store.upsertHost({ hostId: 'rogue-host', displayName: 'Rogue', adapterType: 'dsh', lastSeenAt: nowIso });

    const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
    const outsiderCookie = buildSessionCookie(signSessionToken('outsider'), { secure: false }).split(';')[0];

    const roomRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: {
          kind: 'room',
          title: '长消息与游标验收群',
          participants: ['dsh-host', 'copilot-host'],
          leadHostId: 'dsh-host',
        },
      }),
    );
    assert.equal(roomRes.status, 201);
    const sessionId = roomRes.jsonBody.session.sessionId;

    // Message seq #1: short intro
    const m1 = await store.appendMessage(sessionId, {
      messageId: 'm_intro',
      role: 'user',
      senderName: 'Owner',
      content: '第一条简短开场消息',
    });
    assert.equal(m1.seq, 1);

    // Message seq #2: > 8 KiB message with critical tail counterexample "DSH 尚未验证"
    const longBody = `${'背景分析与日志摘录：'.repeat(320)}\n【关键限制】DSH 尚未验证`;
    assert.ok(Buffer.byteLength(longBody, 'utf8') > 8192, 'test message must exceed 8 KiB');
    const mLong = await store.appendMessage(sessionId, {
      messageId: 'm_long_counterexample',
      role: 'assistant',
      senderId: 'copilot-host',
      senderName: 'Copilot',
      content: longBody,
    });
    assert.equal(mLong.seq, 2);

    // Append 18 more messages (> 16 messages after the long message!)
    for (let i = 1; i <= 18; i += 1) {
      await store.appendMessage(sessionId, {
        messageId: `m_follow_${i}`,
        role: 'user',
        senderName: 'Owner',
        content: `后续讨论消息 #${i}`,
      });
    }

    // Verify room context for DSH still surfaces m_long_counterexample (never dropped after 16 messages!)
    const allMsgs = await store.listMessages(sessionId, 500);
    assert.equal(allMsgs.length, 20);
    const dshCtx = buildGroupChatContext({
      roomTitle: '长消息与游标验收群',
      targetHost: { participantId: 'dsh-host', hostId: 'dsh-host', displayName: 'DSH' },
      participantInfos: [
        { participantId: 'dsh-host', hostId: 'dsh-host', displayName: 'DSH' },
        { participantId: 'copilot-host', hostId: 'copilot-host', displayName: 'Copilot' },
      ],
      recentMessages: allMsgs,
      currentPrompt: '请汇总当前验证状态',
    });
    const longIndex = dshCtx.indexedMessages.find((x) => x.messageId === 'm_long_counterexample');
    assert.ok(longIndex, '>8 KiB message must remain indexed even after 18 subsequent messages');
    assert.equal(longIndex.seq, 2);

    // Room ACL check: rogue host & outsider member are blocked with 403
    const rogueRead = await handleReadMessagePage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-rogue', 'x-hub-host-id': 'rogue-host' },
        params: { sessionId, messageId: 'm_long_counterexample' },
        query: { offset: '0', limit: '8192' },
      }),
    );
    assert.equal(rogueRead.status, 403);
    assert.equal(rogueRead.jsonBody.code, 'FORBIDDEN_ROOM_ACL');

    const outsiderRead = await handleReadMessagePage(
      makeReq({
        headers: { cookie: outsiderCookie },
        params: { sessionId, messageId: 'm_long_counterexample' },
        query: { offset: '0', limit: '8192' },
      }),
    );
    assert.equal(outsiderRead.status, 403);

    // Hash mismatch check returns 409 HASH_MISMATCH
    const mismatchRes = await handleReadMessagePage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-dsh', 'x-hub-host-id': 'dsh-host' },
        params: { sessionId, messageId: 'm_long_counterexample' },
        query: { offset: '0', limit: '8192', expectedSha256: 'deadbeef' },
      }),
    );
    assert.equal(mismatchRes.status, 409);
    assert.equal(mismatchRes.jsonBody.code, 'HASH_MISMATCH');

    // Hard Cursor Rule: acking m_intro (seq 1) and m_follow_1 (seq 3) while m_long_counterexample (seq 2) is unread
    // must keep lastReadSeq at 1 (cannot jump past unread seq 2!)
    const partialAck = await handleAckParticipantCursor(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-dsh', 'x-hub-host-id': 'dsh-host' },
        params: { sessionId, participantId: 'dsh-host' },
        body: { readMessageIds: ['m_intro', 'm_follow_1'] },
      }),
    );
    assert.equal(partialAck.status, 200);
    assert.equal(partialAck.jsonBody.cursor.lastReadSeq, 1);
    assert.equal(partialAck.jsonBody.cursor.lastReadMessageId, 'm_intro');
    assert.deepEqual(partialAck.jsonBody.cursor.readMessageIds, ['m_follow_1']);

    // Page 1 (8 KiB) with ackOnEof=1: not EOF yet -> cursor MUST NOT advance!
    const page1 = await handleReadMessagePage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-dsh', 'x-hub-host-id': 'dsh-host' },
        params: { sessionId, messageId: 'm_long_counterexample' },
        query: {
          offset: '0',
          limit: '8192',
          expectedSha256: longIndex.sha256,
          participantId: 'dsh-host',
          ackOnEof: '1',
        },
      }),
    );
    assert.equal(page1.status, 200);
    assert.equal(page1.jsonBody.hasMore, true);
    assert.equal(page1.jsonBody.eof, false);
    const cursorMid = await handleGetParticipantCursor(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-dsh', 'x-hub-host-id': 'dsh-host' },
        params: { sessionId, participantId: 'dsh-host' },
      }),
    );
    assert.equal(cursorMid.jsonBody.cursor.lastReadSeq, 1, 'non-EOF page read must not advance cursor');

    // Page 2 (remaining bytes to EOF) with ackOnEof=1 -> reaches "DSH 尚未验证" and contiguously advances cursor to seq 3!
    const page2 = await handleReadMessagePage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-dsh', 'x-hub-host-id': 'dsh-host' },
        params: { sessionId, messageId: 'm_long_counterexample' },
        query: {
          offset: String(page1.jsonBody.nextOffset),
          limit: '8192',
          expectedSha256: page1.jsonBody.sha256,
          participantId: 'dsh-host',
          ackOnEof: '1',
        },
      }),
    );
    assert.equal(page2.status, 200);
    assert.equal(page2.jsonBody.eof, true);
    assert.equal(page2.jsonBody.hasMore, false);
    const reassembled = page1.jsonBody.content + page2.jsonBody.content;
    assert.equal(reassembled, longBody);
    assert.ok(reassembled.includes('DSH 尚未验证'));
    assert.equal(page2.jsonBody.cursor.lastReadSeq, 3);
    assert.equal(page2.jsonBody.cursor.lastReadMessageId, 'm_follow_1');

    // Immutable room artifact creation + paged read + ACL + no raw host path leak
    const artCreate = await handleCreateRoomArtifact(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-copilot', 'x-hub-host-id': 'copilot-host' },
        params: { sessionId },
        body: {
          kind: 'diff',
          filename: 'C:\\secret\\local\\path\\fix.diff',
          mime: 'text/x-diff',
          content: 'diff --git a/a.js b/a.js\n+console.log("ok");\n',
        },
      }),
    );
    assert.equal(artCreate.status, 201);
    const artId = artCreate.jsonBody.artifact.artifactId;
    const artPage = await handleReadArtifactPage(
      makeReq({
        headers: { 'x-hub-host-token': 'tok-dsh', 'x-hub-host-id': 'dsh-host' },
        params: { sessionId, artifactId: artId },
        query: { offset: '0', limit: '8192', expectedSha256: artCreate.jsonBody.artifact.sha256 },
      }),
    );
    assert.equal(artPage.status, 200);
    assert.equal(artPage.jsonBody.eof, true);
    assert.match(artPage.jsonBody.content, /console\.log\("ok"\)/);

    const artCtx = buildGroupChatContext({
      roomTitle: '产物测试群',
      targetHost: { participantId: 'dsh-host', hostId: 'dsh-host', displayName: 'DSH' },
      participantInfos: [{ participantId: 'dsh-host', hostId: 'dsh-host', displayName: 'DSH' }],
      recentMessages: [
        {
          messageId: 'm_with_art',
          seq: 1,
          role: 'assistant',
          senderName: 'Copilot',
          content: '请查看 diff',
          artifacts: [{
            artifactId: artId,
            kind: 'diff',
            filename: 'C:\\secret\\local\\path\\fix.diff',
            mime: 'text/x-diff',
            sizeBytes: 42,
            sha256: artCreate.jsonBody.artifact.sha256,
          }],
        },
      ],
      currentPrompt: 'review',
    });
    assert.equal(artCtx.indexedArtifacts.length, 1);
    assert.equal(artCtx.indexedArtifacts[0].filename, 'fix.diff');
    assert.ok(!artCtx.prompt.includes('C:\\secret\\local\\path'), 'must never leak raw local host paths');
    assert.match(artCtx.prompt, new RegExp(`artifactId=${artId}`));
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('reconcileAllExpiredRoomBatches isolates a permanently failing work order, recovers healthy orders and two expired rooms in the same sweep, redacts errors, and bounds retries', async () => {
  const { createRoomBatchReconciler, WORK_ORDER_RECONCILE_MAX_FAILURES } = require('../src/lib/roomBatchReconciler');
  const store = new MemoryStore();
  const baseNow = Date.parse('2026-12-14T00:00:00.000Z');
  const expiredDeadline = new Date(baseNow - 60_000).toISOString();

  await store.upsertHost({ hostId: 'lead-a', status: 'online', adapterType: 'copilot-cli' });
  await store.upsertHost({ hostId: 'worker-a', status: 'online', adapterType: 'copilot-cli' });

  const roomWithOrders = await store.createSession({
    sessionId: 'room_wo_iso',
    kind: 'room',
    memberId: 'owner',
    participants: ['lead-a', 'worker-a'],
    leadHostId: 'lead-a',
  });
  await store.createWorkOrder(roomWithOrders.sessionId, {
    workOrderId: 'wo_poison',
    status: 'running',
    triageState: 'needs_lead_triage',
    verificationStatus: 'needs_lead_triage',
    targetHostIds: ['worker-a'],
  });
  await store.createWorkOrder(roomWithOrders.sessionId, {
    workOrderId: 'wo_healthy',
    status: 'failed',
    triageState: 'needs_lead_triage',
    verificationStatus: 'needs_lead_triage',
    targetHostIds: ['worker-a'],
  });

  for (const roomId of ['room_exp_1', 'room_exp_2']) {
    await store.createSession({
      sessionId: roomId,
      kind: 'room',
      memberId: 'owner',
      participants: ['lead-a', 'worker-a'],
      leadHostId: 'lead-a',
    });
    await store.updateSession(roomId, {
      activeHopChain: {
        rootTurnId: `root_${roomId}`,
        phase: 'worker_batch',
        leadHostId: 'lead-a',
        autoSummarizeAll: false,
        stopped: false,
        activeTurns: { [`t_${roomId}`]: 'worker-a' },
        activeBatch: {
          kind: 'all_discussion',
          deadlineAt: expiredDeadline,
          summaryTriggered: false,
          tasks: {
            [`t_${roomId}`]: { turnId: `t_${roomId}`, hostId: 'worker-a', participantId: 'worker-a', status: 'pending' },
          },
        },
      },
    });
  }

  let poisonAttempts = 0;
  let healthyReconciled = 0;
  const reconciler = createRoomBatchReconciler({
    getStore: () => store,
    sendToGroup: async () => ({ sent: true }),
    loadNodeAndHostMaps: async () => ({
      hostMap: new Map([
        ['lead-a', { hostId: 'lead-a', status: 'online' }],
        ['worker-a', { hostId: 'worker-a', status: 'online' }],
      ]),
      nodeMap: new Map(),
    }),
    isHostOnline: () => true,
    canMemberDispatchHost: () => ({ allowed: true }),
    buildParticipantInfos: (pids) => pids.map((pid) => ({ participantId: pid, hostId: pid, displayName: pid })),
    buildGroupTimelinePayload: () => ({}),
    checkParticipantRepoDispatchReady: () => ({ ready: true }),
    dispatchTurnStartReliably: async () => ({ sent: true }),
    reconcileWorkOrderLiveness: async (_store, _rid, wo) => {
      if (wo.workOrderId === 'wo_poison') {
        poisonAttempts += 1;
        throw new Error('Poison storage failure Bearer synthetic-secret-token-12345');
      }
      return wo;
    },
    triggerSuperMasterWorkOrderVerification: async () => {},
    returnVerifierRework: async () => {},
    wakeTriage: async (_store, wo) => {
      if (wo.workOrderId === 'wo_healthy') {
        healthyReconciled += 1;
      }
      return wo;
    },
  });

  // Sweep 1: wo_poison throws, yet wo_healthy AND both expired rooms recover in the same sweep
  const res1 = await reconciler.reconcileAllExpiredRoomBatches(store, baseNow);
  assert.equal(poisonAttempts, 1);
  assert.equal(healthyReconciled, 1, 'healthy work order must not be blocked by failing work order');
  assert.equal(res1.triggered, 2, 'both expired group chats must recover in the same sweep');
  assert.equal((await store.getSession('room_exp_1')).activeHopChain.phase, 'done');
  assert.equal((await store.getSession('room_exp_2')).activeHopChain.phase, 'done');
  assert.ok(Array.isArray(res1.workOrderErrors) && res1.workOrderErrors.length === 1);
  assert.equal(res1.workOrderErrors[0].workOrderId, 'wo_poison');
  assert.doesNotMatch(res1.workOrderErrors[0].error, /synthetic-secret-token-12345/, 'error record must be redacted');

  // Sweep 2 immediately (within backoff): wo_poison is deferred, not retried immediately
  await reconciler.reconcileAllExpiredRoomBatches(store, baseNow + 1000);
  assert.equal(poisonAttempts, 1, 'backoff must defer immediate retry of failing work order');

  // Subsequent sweeps past backoff: retries are strictly bounded to WORK_ORDER_RECONCILE_MAX_FAILURES (default 3)
  const cap = Number.isInteger(WORK_ORDER_RECONCILE_MAX_FAILURES) ? WORK_ORDER_RECONCILE_MAX_FAILURES : 3;
  let cursor = baseNow;
  for (let i = 0; i < cap + 3; i += 1) {
    cursor += 20 * 60 * 1000;
    await reconciler.reconcileAllExpiredRoomBatches(store, cursor);
  }
  assert.equal(poisonAttempts, cap, `failing work order retries must be bounded to ${cap}`);
});



