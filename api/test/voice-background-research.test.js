'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

const registeredRoutes = [];
const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') {
    return {
      app: {
        http(routeName, options) {
          registeredRoutes.push({ routeName, ...options });
        },
      },
    };
  }
  return originalLoad.apply(this, arguments);
};

const { MemoryStore } = require('../src/lib/store');
const { EVENT_TYPES, hostGroup, sessionGroup } = require('../src/lib/protocol');
const {
  handleVoiceBackgroundResearch,
  handleVoiceBackgroundResearchGet,
} = require('../src/functions/voiceBackgroundResearch');
const {
  formatVoiceBackgroundResearchCard,
  publishVoiceBackgroundResearchCallback,
} = require('../src/lib/voiceBackgroundResearchCallback');

function setupEnv() {
  process.env.HUB_SESSION_SECRET = 'voice-bg-research-test-secret';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['host-a', 'host-b'] },
    { memberId: 'limited', displayName: 'Limited', role: 'member', allowedHosts: ['host-a'] },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'host-a': 'tok-a',
    'host-b': 'tok-b',
  });
}

function makeReq({ hostToken = 'tok-a', params = {}, body = {} } = {}) {
  const headers = {};
  if (hostToken) headers['x-hub-host-token'] = hostToken;
  return {
    headers,
    params,
    async json() { return body; },
  };
}

async function seedStandardHostsAndSessions(store, now) {
  const nowIso = new Date(now).toISOString();
  await store.createSession({
    sessionId: 's_voice_1',
    hostId: 'host-a',
    memberId: 'owner',
    kind: 'direct',
    title: 'StackChan Voice',
    phaseProfile: 'stackchan',
    workspaceId: 'ws_main',
    workspacePath: '/repo/main',
    preferredModel: 'gemini-4-carbon',
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  await store.createSession({
    sessionId: 's_chief_1',
    hostId: 'host-a',
    memberId: 'owner',
    kind: 'direct',
    isSuperMaster: true,
    title: 'Chief',
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  await store.createSession({
    sessionId: 's_room_1',
    hostId: 'host-a',
    memberId: 'owner',
    kind: 'room',
    title: 'Room',
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  await store.createSession({
    sessionId: 's_wo_1',
    hostId: 'host-a',
    memberId: 'owner',
    kind: 'direct',
    workOrderId: 'wo_123',
    title: 'Work Order Exec',
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  await store.createSession({
    sessionId: 's_archived_1',
    hostId: 'host-a',
    memberId: 'owner',
    kind: 'direct',
    title: 'Archived',
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  await store.updateSession('s_archived_1', { archivedAt: nowIso });

  await store.saveAgentNode({
    agentId: 'host-a',
    allowedMembers: ['owner', 'limited'],
    displayName: 'Home Copilot',
    adapterType: 'copilot-cli',
  });
  await store.upsertHost({
    hostId: 'host-a',
    adapterType: 'copilot-cli',
    displayName: 'Home Copilot',
    status: 'online',
    lastSeenAt: nowIso,
    defaultModel: 'gemini-4-carbon',
    modelsSource: 'live',
    models: ['gemini-4-carbon', 'gemini-4-neon', 'gpt-6.2-sol', 'gpt-6.3-astra'],
    capabilities: { readonlyCapable: true, sdkAvailable: true },
    controlPlane: { sdkStatus: 'available', sdkAvailable: true, readonlyCapable: true },
  });

  await store.saveAgentNode({
    agentId: 'host-b',
    allowedMembers: ['owner'],
    displayName: 'Dell 7400',
    adapterType: 'copilot-cli',
  });
  await store.upsertHost({
    hostId: 'host-b',
    adapterType: 'copilot-cli',
    displayName: 'Dell 7400',
    status: 'online',
    lastSeenAt: nowIso,
    defaultModel: 'gemini-4-neon',
    models: ['gemini-4-neon', 'gpt-6.2-sol'],
    capabilities: { readonlyCapable: true, sdkAvailable: true },
    controlPlane: { sdkStatus: 'available', sdkAvailable: true, readonlyCapable: true },
  });
}

test('registers POST and GET voice background research routes', () => {
  const postRoute = registeredRoutes.find((r) => r.routeName === 'voiceBackgroundResearchPost');
  const getRoute = registeredRoutes.find((r) => r.routeName === 'voiceBackgroundResearchGet');
  assert.ok(postRoute);
  assert.equal(postRoute.route, 'sessions/{sessionId}/background-research');
  assert.deepEqual(postRoute.methods, ['POST']);
  assert.ok(getRoute);
  assert.equal(getRoute.route, 'sessions/{sessionId}/background-research/{runId}');
  assert.deepEqual(getRoute.methods, ['GET']);
});

test('POST rejects unauthenticated, wrong host, and forbidden session types', async () => {
  setupEnv();
  const store = new MemoryStore();
  const now = Date.now();
  await seedStandardHostsAndSessions(store, now);

  const validBody = { summary: '排查延迟', question: '分析语音链路 P95 延迟原因' };

  // Unauthenticated
  const unauth = await handleVoiceBackgroundResearch(
    makeReq({ hostToken: '', params: { sessionId: 's_voice_1' }, body: validBody }),
    { store },
  );
  assert.equal(unauth.status, 401);
  assert.equal(unauth.jsonBody.code, 'UNAUTHORIZED');

  // Wrong host token
  const wrongHost = await handleVoiceBackgroundResearch(
    makeReq({ hostToken: 'tok-b', params: { sessionId: 's_voice_1' }, body: validBody }),
    { store },
  );
  assert.equal(wrongHost.status, 403);
  assert.equal(wrongHost.jsonBody.code, 'SOURCE_SESSION_FORBIDDEN');

  // Forbidden session types: isSuperMaster, room, workOrderId, archivedAt
  for (const sessionId of ['s_chief_1', 's_room_1', 's_wo_1', 's_archived_1']) {
    const res = await handleVoiceBackgroundResearch(
      makeReq({ params: { sessionId }, body: validBody }),
      { store },
    );
    assert.equal(res.status, 403, `expected 403 for ${sessionId}`);
    assert.equal(res.jsonBody.code, 'SOURCE_NOT_ALLOWED');
  }
});

test('POST allows same-host dispatch, upgrades model, and sends readonly research envelope', async () => {
  setupEnv();
  const store = new MemoryStore();
  const now = Date.now();
  await seedStandardHostsAndSessions(store, now);

  const sent = [];
  const sendToGroupImpl = async (args) => {
    sent.push(args);
    return { sent: true };
  };

  const res = await handleVoiceBackgroundResearch(
    makeReq({
      params: { sessionId: 's_voice_1' },
      body: {
        summary: '对比 ASR 方案',
        question: '对比火山引擎和 Azure ASR 的中文延迟与成本权衡',
      },
    }),
    { store, sendToGroupImpl, nowImpl: () => now },
  );

  assert.equal(res.status, 202);
  assert.equal(res.jsonBody.ok, true);
  assert.match(res.jsonBody.runId, /^vbr_/);
  assert.equal(res.jsonBody.targetHostId, 'host-a');
  assert.equal(res.jsonBody.model, 'gpt-6.3-astra');
  assert.equal(res.jsonBody.reasoningEffort, 'high');
  assert.equal(res.jsonBody.status, 'running');

  assert.equal(sent.length, 1);
  assert.equal(sent[0].group, hostGroup('host-a'));
  assert.equal(sent[0].message.type, EVENT_TYPES.SUPER_MASTER_ASK);
  const payload = sent[0].message.payload;
  assert.equal(payload.runId, res.jsonBody.runId);
  assert.equal(payload.purpose, 'voice_background_research');
  assert.equal(payload.executionMode, 'readonly');
  assert.equal(payload.allowWrite, false);
  assert.equal(payload.disableSkills, false);
  assert.equal(payload.allowReadonlyDiagnostics, true);
  assert.equal(payload.model, 'gpt-6.3-astra');
  assert.equal(payload.reasoningEffort, 'high');
  assert.equal(payload.workspaceId, 'ws_main');
  assert.equal(payload.workspacePath, '/repo/main');

  const storedRun = await store.getSuperMasterRun(res.jsonBody.runId);
  assert.ok(storedRun);
  assert.equal(storedRun.kind, 'voice_background_research');
  assert.equal(storedRun.async, true);
  assert.equal(storedRun.sourceSessionId, 's_voice_1');
  assert.equal(storedRun.targetHostId, 'host-a');
  assert.equal(storedRun.model, 'gpt-6.3-astra');

  // Cross-host dispatch must NOT forward source host's workspaceId/workspacePath
  const crossRes = await handleVoiceBackgroundResearch(
    makeReq({
      params: { sessionId: 's_voice_1' },
      body: { summary: '跨机检查', question: '检查另一台宿主机状态', targetHostId: 'host-b' },
    }),
    { store, sendToGroupImpl, nowImpl: () => now },
  );
  assert.equal(crossRes.status, 202);
  assert.equal(crossRes.jsonBody.targetHostId, 'host-b');
  const crossPayload = sent[1].message.payload;
  assert.equal(crossPayload.workspaceId, undefined);
  assert.equal(crossPayload.workspacePath, undefined);
});

test('POST enforces 3-concurrent-run cap and frees slots when runs complete or expire', async () => {
  setupEnv();
  const store = new MemoryStore();
  let clock = 1_700_000_000_000;
  await seedStandardHostsAndSessions(store, clock);

  const sendToGroupImpl = async () => ({ sent: true });
  const runIds = [];

  for (let i = 1; i <= 3; i += 1) {
    const res = await handleVoiceBackgroundResearch(
      makeReq({
        params: { sessionId: 's_voice_1' },
        body: { summary: `研究 ${i}`, question: `问题 ${i}`, timeoutSeconds: 60 },
      }),
      { store, sendToGroupImpl, nowImpl: () => clock },
    );
    assert.equal(res.status, 202, `run ${i} should succeed`);
    runIds.push(res.jsonBody.runId);
  }

  // 4th concurrent run must be rejected with 429
  const fourth = await handleVoiceBackgroundResearch(
    makeReq({
      params: { sessionId: 's_voice_1' },
      body: { summary: '研究 4', question: '问题 4', timeoutSeconds: 60 },
    }),
    { store, sendToGroupImpl, nowImpl: () => clock },
  );
  assert.equal(fourth.status, 429);
  assert.equal(fourth.jsonBody.code, 'CONCURRENCY_LIMIT_EXCEEDED');

  // Complete run 1 -> slot opens
  await store.mutateSuperMasterRun(runIds[0], (latest) => ({
    ...latest,
    status: 'completed',
    completedAt: new Date(clock + 1000).toISOString(),
  }));

  const afterComplete = await handleVoiceBackgroundResearch(
    makeReq({
      params: { sessionId: 's_voice_1' },
      body: { summary: '研究 4 重试', question: '问题 4', timeoutSeconds: 60 },
    }),
    { store, sendToGroupImpl, nowImpl: () => clock + 2000 },
  );
  assert.equal(afterComplete.status, 202);

  // Advance clock past 60s expiry (and refresh host heartbeat) -> expired slots pruned
  clock += 120_000;
  await store.upsertHost({
    hostId: 'host-a',
    adapterType: 'copilot-cli',
    displayName: 'Home Copilot',
    status: 'online',
    lastSeenAt: new Date(clock).toISOString(),
    defaultModel: 'gemini-4-carbon',
    models: ['gemini-4-carbon', 'gpt-6.3-astra'],
    capabilities: { readonlyCapable: true, sdkAvailable: true },
  });

  const afterExpiry = await handleVoiceBackgroundResearch(
    makeReq({
      params: { sessionId: 's_voice_1' },
      body: { summary: '过期后新研究', question: '问题 5', timeoutSeconds: 60 },
    }),
    { store, sendToGroupImpl, nowImpl: () => clock },
  );
  assert.equal(afterExpiry.status, 202);
});

test('publishVoiceBackgroundResearchCallback appends card, broadcasts via sendToGroup, and is idempotent', async () => {
  setupEnv();
  const store = new MemoryStore();
  const now = Date.now();
  await seedStandardHostsAndSessions(store, now);

  const run = {
    runId: 'vbr_test_1',
    kind: 'voice_background_research',
    sourceSessionId: 's_voice_1',
    sourceHostId: 'host-a',
    targetHostId: 'host-a',
    summary: '语音延迟分析',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'high',
    status: 'completed',
    results: [{
      hostId: 'host-a',
      status: 'ok',
      answer: '核心结论：主要耗时来自 TTS 首包等待。',
      error: '',
    }],
  };

  const broadcasts = [];
  const sendToGroup = async (args) => {
    broadcasts.push(args);
    return { sent: true };
  };
  const appendedPayloads = [];
  const origAppend = store.appendMessage.bind(store);
  store.appendMessage = async (sid, msg, opts) => {
    appendedPayloads.push({ sid, msg, opts });
    return origAppend(sid, msg, opts);
  };

  const first = await publishVoiceBackgroundResearchCallback(store, run, { sendToGroup });
  assert.equal(first.posted, true);
  assert.equal(first.cardId, 'cb_vbr_vbr_test_1');

  assert.equal(appendedPayloads.length, 1);
  assert.equal(appendedPayloads[0].opts?.insertOnly, true);
  assert.equal(appendedPayloads[0].msg.meta?.backgroundResearch, true);
  assert.equal(appendedPayloads[0].msg.meta?.runId, 'vbr_test_1');

  const saved = await store.getMessage('s_voice_1', 'cb_vbr_vbr_test_1');
  assert.ok(saved);
  assert.equal(saved.role, 'assistant');
  assert.equal(saved.turnId, 'vbr_test_1');
  assert.equal(saved.status, 'completed');
  assert.equal(saved.senderName, '后台深度研究');
  assert.match(saved.content, /语音延迟分析/);
  assert.match(saved.content, /gpt-6\.3-astra \/ high/);
  assert.match(saved.content, /核心结论：主要耗时来自 TTS 首包等待/);

  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].group, sessionGroup('s_voice_1'));
  assert.equal(broadcasts[0].message.type, EVENT_TYPES.MESSAGE_CREATED);
  assert.equal(broadcasts[0].message.payload.message.messageId, 'cb_vbr_vbr_test_1');

  // Replay must be idempotent
  const replay = await publishVoiceBackgroundResearchCallback(store, run, { sendToGroup });
  assert.equal(replay.posted, false);
  assert.equal(replay.skipped, true);
  assert.equal(broadcasts.length, 1);

  // Format helper respects maxBodyChars truncation
  const truncated = formatVoiceBackgroundResearchCard(run, { ok: true, body: 'a'.repeat(500), maxBodyChars: 50 });
  assert.ok(truncated.includes('…'));
});

test('GET readback returns completed answer and rejects cross-session/host access', async () => {
  setupEnv();
  const store = new MemoryStore();
  const now = Date.now();
  await seedStandardHostsAndSessions(store, now);

  const sendToGroupImpl = async () => ({ sent: true });
  const created = await handleVoiceBackgroundResearch(
    makeReq({
      params: { sessionId: 's_voice_1' },
      body: { summary: '读回测试', question: '给出结论' },
    }),
    { store, sendToGroupImpl, nowImpl: () => now },
  );
  assert.equal(created.status, 202);
  const { runId } = created.jsonBody;

  await store.mutateSuperMasterRun(runId, (latest) => ({
    ...latest,
    status: 'completed',
    completedAt: new Date(now + 5000).toISOString(),
    results: [{
      ...latest.results[0],
      status: 'ok',
      answer: '研究完成：推荐方案 B。',
      checkedAt: new Date(now + 5000).toISOString(),
    }],
  }));

  const okRes = await handleVoiceBackgroundResearchGet(
    makeReq({ hostToken: 'tok-a', params: { sessionId: 's_voice_1', runId } }),
    { store },
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.jsonBody.ok, true);
  assert.equal(okRes.jsonBody.status, 'completed');
  assert.equal(okRes.jsonBody.answer, '研究完成：推荐方案 B。');
  assert.equal(okRes.jsonBody.model, 'gpt-6.3-astra');
  assert.equal(okRes.jsonBody.reasoningEffort, 'high');

  // Wrong session
  const wrongSession = await handleVoiceBackgroundResearchGet(
    makeReq({ hostToken: 'tok-a', params: { sessionId: 's_other', runId } }),
    { store },
  );
  assert.equal(wrongSession.status, 403);
  assert.equal(wrongSession.jsonBody.code, 'FORBIDDEN');

  // Wrong host
  const wrongHost = await handleVoiceBackgroundResearchGet(
    makeReq({ hostToken: 'tok-b', params: { sessionId: 's_voice_1', runId } }),
    { store },
  );
  assert.equal(wrongHost.status, 403);
  assert.equal(wrongHost.jsonBody.code, 'FORBIDDEN');

  // Unauthenticated
  const unauth = await handleVoiceBackgroundResearchGet(
    makeReq({ hostToken: '', params: { sessionId: 's_voice_1', runId } }),
    { store },
  );
  assert.equal(unauth.status, 401);
});
