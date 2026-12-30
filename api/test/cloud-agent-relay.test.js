'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  sha256Hex,
  signSessionToken,
  buildSessionCookie,
} = require('../src/lib/auth');
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { indexedTable } = require('./helpers/indexed-table');
const {
  sanitizeAdapterType,
  sanitizeAdapterLabel,
  sanitizeHostCapabilities,
  sanitizeHostModels,
  sanitizeMessageCitations,
  sanitizeExternalArtifacts,
  sanitizeTurnOptions,
} = require('../src/lib/storeShared');
const {
  handleHostHeartbeat,
  handleListHosts,
  handleAdminCreateAgent,
  handleAdminUpdateAgent,
} = require('../src/functions/hosts');
const {
  handleCreateSession,
  handleUpdateSession,
  handleSubmitTurn,
  handleAppendMessage,
  handleListMessages,
  handleCreateShare,
  handleCreateRoomArtifact,
  handleSendPeerMessage,
  handleReadPeerReferences,
} = require('../src/functions/sessions');
const {
  handlePresignAttachment,
  handleUploadAttachment,
} = require('../src/functions/attachments');
const { handleSessionQueue } = require('../src/functions/sessionQueue');
const { handlePubsubCommand } = require('../src/functions/pubsub');

function makeEnv() {
  return {
    HUB_SESSION_SECRET: 'test-cloud-relay-secret-key-9876543210',
    HUB_MEMBERS_JSON: JSON.stringify([
      {
        memberId: 'owner',
        displayName: 'Owner',
        role: 'owner',
        passcode: `sha256:${sha256Hex('owner-pass')}`,
        allowedHosts: ['*'],
      },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'cloud-relay-1': 'secret-cloud-relay-token',
      'cloud-normal-1': 'secret-cloud-normal-token',
      'local-pc-1': 'secret-local-token',
      'copilot-a-relay': 'secret-copilot-relay-token',
      'copilot-z-normal': 'secret-copilot-normal-token',
    }),
    WEB_PUBSUB_CONNECTION_STRING:
      'Endpoint=https://unit-test.webpubsub.local;AccessKey=dGVzdC1hY2Nlc3Mta2V5LTEyMzQ1Njc4OTA=;Version=1.0;',
  };
}

function makeReq({ method = 'POST', url = 'http://localhost/api/test', headers = {}, body = null, params = {}, query = {} } = {}) {
  return {
    method,
    url,
    headers: {
      get(name) {
        const lower = name.toLowerCase();
        for (const [k, v] of Object.entries(headers)) {
          if (k.toLowerCase() === lower) return v;
        }
        return null;
      },
    },
    params,
    query,
    async json() {
      if (body === null) throw new Error('No body');
      return body;
    },
  };
}

function ownerHeaders(env) {
  const token = signSessionToken('owner', env);
  const cookie = buildSessionCookie(token).split(';')[0];
  return { cookie };
}

test('storeShared sanitizers validate custom adapterType, adapterLabel, grouped models, capabilities, citations, and externalArtifacts', () => {
  assert.equal(sanitizeAdapterType('dsh'), 'dsh');
  assert.equal(sanitizeAdapterType('copilot-cli'), 'copilot-cli');
  assert.equal(sanitizeAdapterType('other'), 'other');
  assert.equal(sanitizeAdapterType('cloud-agent'), 'cloud-agent');
  assert.equal(sanitizeAdapterType('Custom-Worker-2'), 'custom-worker-2');
  assert.equal(sanitizeAdapterType('bad slug!'), 'other');
  assert.equal(sanitizeAdapterType('1starts-with-digit'), 'other');
  assert.equal(sanitizeAdapterType('a'), 'other');

  assert.equal(sanitizeAdapterLabel('  Cloud\x00\nWorker  '), 'Cloud  Worker');
  assert.equal(sanitizeAdapterLabel('x'.repeat(80)).length, 48);

  const models = sanitizeHostModels([
    { id: 'model-alpha', label: 'Model Alpha', group: 'Reasoning', subModes: ['research', 'research', ''] },
    { id: 'model-beta', label: 'Model Beta' },
    { id: '', label: 'Skip Me' },
  ]);
  assert.deepEqual(models, [
    { id: 'model-alpha', label: 'Model Alpha', group: 'Reasoning', subModes: ['research'] },
    { id: 'model-beta', label: 'Model Beta' },
  ]);

  const caps = sanitizeHostCapabilities({
    unifiedPremerge: true,
    workspaceMode: 'cloud',
    relayOnly: true,
    subModes: [
      { id: 'research', label: 'Deep Research', group: 'Analysis', supportsModelSwitch: true },
      { id: 'quick', label: 'Quick Answer', supportsModelSwitch: false },
      { id: '', label: 'Invalid' },
    ],
    supportsFileFetch: false,
    supportsRepoInit: false,
    supportsMcp: false,
    supportsSteer: true,
    supportsApprovals: false,
    supportsQuestions: false,
    supportsCitations: true,
    supportsExternalArtifacts: true,
    supportsNamedAgents: true,
    supportsContextFileUrls: true,
  });
  assert.equal(caps.unifiedPremerge, true);
  assert.equal(caps.workspaceMode, 'cloud');
  assert.equal(caps.relayOnly, true);
  assert.deepEqual(caps.subModes, [
    { id: 'research', label: 'Deep Research', group: 'Analysis', supportsModelSwitch: true },
    { id: 'quick', label: 'Quick Answer', supportsModelSwitch: false },
  ]);
  assert.equal(caps.supportsFileFetch, false);
  assert.equal(caps.supportsCitations, true);
  assert.equal(caps.supportsExternalArtifacts, true);
  assert.equal(caps.supportsNamedAgents, true);
  assert.equal(caps.supportsContextFileUrls, true);

  const citations = sanitizeMessageCitations([
    { title: 'Design Doc', url: 'https://docs.example.test/design', source: 'Wiki', snippet: 'Architecture overview', label: '[1]' },
    { title: 'Title Only Without Url' },
    { title: 'XSS Link', url: 'javascript:alert(1)' },
    { url: 'data:text/html,<script>alert(1)</script>' },
    { url: 'vbscript:msgbox(1)' },
    { title: '', url: 'not-a-url' },
  ]);
  assert.equal(citations.length, 3);
  assert.equal(citations[0].url, 'https://docs.example.test/design');
  assert.equal(citations[1].title, 'Title Only Without Url');
  assert.equal(citations[2].title, 'XSS Link');
  assert.equal(citations[2].url, undefined);

  const artifacts = sanitizeExternalArtifacts([
    { title: 'Q4 Report', url: 'https://artifacts.example.test/q4', kind: 'report', subtitle: 'Updated today', badge: 'Draft' },
    { title: 'Bad JS', url: 'javascript:alert(1)' },
    { title: 'Bad Data', url: 'data:text/plain;base64,SGk=' },
    { title: '', url: 'https://artifacts.example.test/no-title' },
    { title: 'No URL' },
  ]);
  assert.deepEqual(artifacts, [
    { title: 'Q4 Report', url: 'https://artifacts.example.test/q4', kind: 'report', subtitle: 'Updated today', badge: 'Draft' },
  ]);

  const turnOpts = sanitizeTurnOptions({
    subMode: 'research',
    namedAgentId: 'agent-analyst-1',
    timeZone: 'America/Los_Angeles',
    contextFileUrls: [
      'https://files.example.test/a.pdf',
      'javascript:alert(1)',
      'https://files.example.test/a.pdf',
      'http://files.example.test/b.md',
    ],
  });
  assert.deepEqual(turnOpts, {
    subMode: 'research',
    namedAgentId: 'agent-analyst-1',
    timeZone: 'America/Los_Angeles',
    contextFileUrls: [
      'https://files.example.test/a.pdf',
      'http://files.example.test/b.md',
    ],
  });
  assert.deepEqual(sanitizeTurnOptions({ disableSkills: true }), { disableSkills: true });
  assert.deepEqual(sanitizeTurnOptions({ disableSkills: false }), {});
  assert.deepEqual(sanitizeTurnOptions({ disableSkills: 'true' }), {});
});

test('MemoryStore persists citations, externalArtifacts, relayOnly, adapterLabel, and custom adapterType', async () => {
  const store = new MemoryStore();
  await store.upsertHost({
    hostId: 'cloud-normal-1',
    displayName: 'Cloud Normal',
    adapterType: 'cloud-agent',
    adapterLabel: 'Cloud Agent',
    models: [{ id: 'fast-1', label: 'Fast 1', group: 'Standard' }],
    capabilities: { workspaceMode: 'cloud', supportsCitations: true, supportsExternalArtifacts: true },
  });
  const host = await store.getHost('cloud-normal-1');
  assert.equal(host.adapterType, 'cloud-agent');
  assert.equal(host.adapterLabel, 'Cloud Agent');
  assert.deepEqual(host.models, [{ id: 'fast-1', label: 'Fast 1', group: 'Standard' }]);
  assert.equal(host.capabilities.workspaceMode, 'cloud');
  assert.equal(host.capabilities.supportsCitations, true);

  const relaySession = await store.createSession({
    memberId: 'owner',
    hostId: 'cloud-normal-1',
    agentType: 'cloud-agent',
    adapterLabel: 'Cloud Agent',
    relayOnly: true,
    workspacePath: 'virtual://cloud-space',
  });
  assert.equal(relaySession.agentType, 'cloud-agent');
  assert.equal(relaySession.adapterLabel, 'Cloud Agent');
  assert.equal(relaySession.relayOnly, true);
  await assert.rejects(
    () => store.appendMessage(relaySession.sessionId, { turnId: 't_blocked', role: 'assistant', content: 'blocked' }),
    (err) => err && err.code === 'RELAY_ONLY_NO_CLOUD_STORAGE',
  );

  const session = await store.createSession({
    memberId: 'owner',
    hostId: 'cloud-normal-1',
    agentType: 'cloud-agent',
    adapterLabel: 'Cloud Agent',
    workspacePath: 'virtual://cloud-space',
  });
  assert.equal(session.agentType, 'cloud-agent');
  assert.equal(session.adapterLabel, 'Cloud Agent');
  assert.equal(session.relayOnly, undefined);

  const savedMsg = await store.appendMessage(session.sessionId, {
    turnId: 't_1',
    role: 'assistant',
    content: 'Summary with sources',
    citations: [
      { title: 'Spec', url: 'https://example.test/spec', source: 'Docs' },
      { url: 'javascript:evil()' },
    ],
    externalArtifacts: [
      { title: 'Deck', url: 'https://example.test/deck', kind: 'slides' },
      { title: 'Unsafe', url: 'data:text/html,bad' },
    ],
  });
  assert.equal(savedMsg.citations.length, 1);
  assert.equal(savedMsg.citations[0].url, 'https://example.test/spec');
  assert.equal(savedMsg.externalArtifacts.length, 1);
  assert.equal(savedMsg.externalArtifacts[0].kind, 'slides');

  const listed = await store.listMessages(session.sessionId);
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0].citations, savedMsg.citations);
  assert.deepEqual(listed[0].externalArtifacts, savedMsg.externalArtifacts);
});

test('hosts heartbeat, GET /api/hosts, and admin node CRUD preserve custom adapterType, adapterLabel, grouped models, and capabilities', async (t) => {
  const previous = { ...process.env };
  const env = makeEnv();
  Object.assign(process.env, env);
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => {
    resetStoreForTest(null);
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key];
    }
    Object.assign(process.env, previous);
  });

  const hbRes = await handleHostHeartbeat(makeReq({
    headers: {
      'x-hub-host-id': 'cloud-relay-1',
      'x-hub-host-token': 'secret-cloud-relay-token',
    },
    body: {
      displayName: 'Cloud Relay Worker',
      adapterType: 'cloud-agent',
      adapterLabel: 'Cloud Relay',
      models: [
        { id: 'balanced', label: 'Balanced', group: 'Default' },
        { id: 'deep', label: 'Deep Think', group: 'Advanced' },
      ],
      capabilities: {
        workspaceMode: 'cloud',
        relayOnly: true,
        subModes: [{ id: 'chat', label: 'Chat' }, { id: 'analyst', label: 'Analyst', group: 'Pro' }],
        supportsCitations: true,
        supportsExternalArtifacts: true,
        supportsFileFetch: false,
      },
    },
  }));
  assert.equal(hbRes.status, 200);

  const listRes = await handleListHosts(makeReq({ method: 'GET', headers: ownerHeaders(env) }));
  assert.equal(listRes.status, 200);
  const listed = listRes.jsonBody.hosts.find((h) => h.hostId === 'cloud-relay-1');
  assert.ok(listed);
  assert.equal(listed.adapterType, 'cloud-agent');
  assert.equal(listed.adapterLabel, 'Cloud Relay');
  assert.deepEqual(listed.models, [
    { id: 'balanced', label: 'Balanced', group: 'Default' },
    { id: 'deep', label: 'Deep Think', group: 'Advanced' },
  ]);
  assert.equal(listed.capabilities.workspaceMode, 'cloud');
  assert.equal(listed.capabilities.relayOnly, true);
  assert.equal(listed.capabilities.subModes.length, 2);

  const createNodeRes = await handleAdminCreateAgent(makeReq({
    headers: ownerHeaders(env),
    body: {
      agentId: 'custom-worker-9',
      displayName: 'Custom Node',
      adapterType: 'custom-worker',
      adapterLabel: 'Custom Worker',
      capabilities: { workspaceMode: 'none', supportsNamedAgents: true },
    },
  }));
  assert.equal(createNodeRes.status, 201);
  assert.equal(createNodeRes.jsonBody.agent.adapterType, 'custom-worker');
  assert.equal(createNodeRes.jsonBody.agent.adapterLabel, 'Custom Worker');
  assert.equal(createNodeRes.jsonBody.agent.capabilities.workspaceMode, 'none');

  const patchNodeRes = await handleAdminUpdateAgent(makeReq({
    method: 'PATCH',
    headers: ownerHeaders(env),
    params: { agentId: 'custom-worker-9' },
    body: {
      adapterType: 'cloud-agent',
      adapterLabel: 'Updated Cloud',
      capabilities: { workspaceMode: 'cloud', relayOnly: true },
    },
  }));
  assert.equal(patchNodeRes.status, 200);
  assert.equal(patchNodeRes.jsonBody.agent.adapterType, 'cloud-agent');
  assert.equal(patchNodeRes.jsonBody.agent.adapterLabel, 'Updated Cloud');
  assert.equal(patchNodeRes.jsonBody.agent.capabilities.relayOnly, true);
});

test('Pure Relay Mode end-to-end server contract enforces zero cloud persistence and dispatches turn.start over Web PubSub', async (t) => {
  const previous = { ...process.env };
  const originalFetch = globalThis.fetch;
  const env = makeEnv();
  Object.assign(process.env, env);
  const store = new MemoryStore();
  resetStoreForTest(store);

  const dispatchedFrames = [];
  let failPubSub = false;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('unit-test.webpubsub.local')) {
      if (failPubSub) {
        return { ok: false, status: 503, text: async () => 'service unavailable' };
      }
      dispatchedFrames.push({
        url: String(url),
        body: opts && opts.body ? JSON.parse(opts.body) : null,
      });
      return { ok: true, status: 202, text: async () => '' };
    }
    return originalFetch(url, opts);
  };

  t.after(() => {
    globalThis.fetch = originalFetch;
    resetStoreForTest(null);
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key];
    }
    Object.assign(process.env, previous);
  });

  await handleHostHeartbeat(makeReq({
    headers: { 'x-hub-host-id': 'cloud-relay-1', 'x-hub-host-token': 'secret-cloud-relay-token' },
    body: {
      displayName: 'Cloud Relay',
      adapterType: 'cloud-agent',
      adapterLabel: 'Zero-Persist Relay',
      capabilities: { workspaceMode: 'cloud', relayOnly: true, supportsCitations: true },
    },
  }));
  await handleHostHeartbeat(makeReq({
    headers: { 'x-hub-host-id': 'local-pc-1', 'x-hub-host-token': 'secret-local-token' },
    body: {
      displayName: 'Local PC',
      adapterType: 'dsh',
      capabilities: { workspaceMode: 'local' },
    },
  }));

  const headers = ownerHeaders(env);

  // Local host ignores raw client-supplied workspacePath (never trusts unwhitelisted paths) and rejects ungrouped creation.
  const localRawPathRes = await handleCreateSession(makeReq({
    headers,
    body: { hostId: 'local-pc-1', workspacePath: 'relative/not-allowed' },
  }));
  assert.equal(localRawPathRes.status, 201);
  assert.equal(localRawPathRes.jsonBody.session.workspacePath, '');
  const localUngroupedRes = await handleCreateSession(makeReq({
    headers,
    body: { hostId: 'local-pc-1', workspaceId: '__ungrouped__' },
  }));
  assert.equal(localUngroupedRes.status, 400);

  // Relay-only host rejects room sessions.
  const roomRes = await handleCreateSession(makeReq({
    headers,
    body: { kind: 'room', hostId: 'cloud-relay-1', participants: ['cloud-relay-1', 'local-pc-1'] },
  }));
  assert.equal(roomRes.status, 400);
  assert.equal(roomRes.jsonBody.code, 'RELAY_ONLY_DIRECT_ONLY');

  // Direct session on relay-only cloud host succeeds with empty/virtual workspace and forces relayOnly: true.
  const createRes = await handleCreateSession(makeReq({
    headers,
    body: { hostId: 'cloud-relay-1', workspacePath: 'virtual://workspace-a', title: 'Private Relay Chat' },
  }));
  assert.equal(createRes.status, 201);
  const session = createRes.jsonBody.session;
  assert.equal(session.agentType, 'cloud-agent');
  assert.equal(session.adapterLabel, 'Zero-Persist Relay');
  assert.equal(session.relayOnly, true);
  assert.equal(session.workspacePath, 'virtual://workspace-a');
  assert.equal(session.dshSessionId, '');

  // Reject attachments on relay-only turn submit.
  const attSubmitRes = await handleSubmitTurn(makeReq({
    headers,
    params: { sessionId: session.sessionId },
    body: { prompt: 'Check file', attachments: [{ id: 'a1', name: 'doc.txt', url: 'https://example.test/doc.txt' }] },
  }));
  assert.equal(attSubmitRes.status, 400);
  assert.equal(attSubmitRes.jsonBody.code, 'RELAY_ONLY_NO_CLOUD_ATTACHMENTS');

  // Pure Relay deliveryMode === 'queue' relays session.queue.command directly to host with ZERO cloud storage writes.
  dispatchedFrames.length = 0;
  const queueSubmitRes = await handleSubmitTurn(makeReq({
    headers,
    params: { sessionId: session.sessionId },
    body: { prompt: 'Queue me', deliveryMode: 'queue', subMode: 'tasks', model: 'balanced', clientItemId: 'cid-q1' },
  }));
  assert.equal(queueSubmitRes.status, 202);
  assert.equal(queueSubmitRes.headers['Cache-Control'], 'no-store');
  assert.equal(queueSubmitRes.jsonBody.queued, true);
  assert.equal(queueSubmitRes.jsonBody.relayOnly, true);
  assert.equal(dispatchedFrames.length, 1);
  assert.equal(dispatchedFrames[0].body.type, 'session.queue.command');
  assert.equal(dispatchedFrames[0].body.payload.operation, 'POST');
  assert.equal(dispatchedFrames[0].body.payload.prompt, 'Queue me');
  assert.equal(dispatchedFrames[0].body.payload.subMode, 'tasks');
  assert.equal(dispatchedFrames[0].body.payload.clientItemId, 'cid-q1');
  assert.equal(dispatchedFrames[0].body.payload.relayOnly, true);

  // Pure Relay queue route POST/PATCH/DELETE/STEER/GET all relay to host without persisting to cloud storage.
  dispatchedFrames.length = 0;
  const queueRouteRes = await handleSessionQueue(makeReq({
    method: 'POST',
    headers,
    params: { sessionId: session.sessionId },
    body: { prompt: 'Queue item' },
  }));
  assert.equal(queueRouteRes.status, 202);
  assert.equal(queueRouteRes.jsonBody.queued, true);
  assert.equal(queueRouteRes.jsonBody.relayOnly, true);
  const queuedItemId = queueRouteRes.jsonBody.itemId;
  assert.ok(queuedItemId);

  const queueAttachRes = await handleSessionQueue(makeReq({
    method: 'POST',
    headers,
    params: { sessionId: session.sessionId },
    body: { prompt: 'With attachment', attachments: [{ id: 'a1', name: 'doc.txt', url: 'https://example.test/doc.txt' }] },
  }));
  assert.equal(queueAttachRes.status, 400);
  assert.equal(queueAttachRes.jsonBody.code, 'RELAY_ONLY_NO_CLOUD_ATTACHMENTS');

  const queuePatchRes = await handleSessionQueue(makeReq({
    method: 'PATCH',
    headers,
    params: { sessionId: session.sessionId, itemId: queuedItemId },
    body: { prompt: 'Edited prompt', editLock: 'release', lockToken: 'tok-1' },
  }));
  assert.equal(queuePatchRes.status, 202);
  assert.equal(queuePatchRes.jsonBody.relayOnly, true);

  dispatchedFrames.length = 0;
  const queueCollapseRes = await handleSessionQueue(makeReq({
    method: 'PATCH',
    headers,
    params: { sessionId: session.sessionId },
    body: { queueCollapsed: true },
  }));
  assert.equal(queueCollapseRes.status, 202);
  assert.equal(queueCollapseRes.jsonBody.relayOnly, true);
  assert.equal(dispatchedFrames.length, 1);
  assert.equal(dispatchedFrames[0].body.type, 'session.queue.command');
  assert.equal(dispatchedFrames[0].body.payload.operation, 'PATCH');
  assert.equal(dispatchedFrames[0].body.payload.queueCollapsed, true);

  const queueSteerRes = await handleSessionQueue(makeReq({
    method: 'POST',
    headers,
    params: { sessionId: session.sessionId, itemId: queuedItemId },
    body: {},
  }), { operation: 'STEER' });
  assert.equal(queueSteerRes.status, 202);
  assert.equal(queueSteerRes.jsonBody.relayOnly, true);

  const queueDeleteRes = await handleSessionQueue(makeReq({
    method: 'DELETE',
    headers,
    params: { sessionId: session.sessionId, itemId: queuedItemId },
  }));
  assert.equal(queueDeleteRes.status, 202);
  assert.equal(queueDeleteRes.jsonBody.relayOnly, true);

  const queueGetRes = await handleSessionQueue(makeReq({
    method: 'GET',
    headers,
    params: { sessionId: session.sessionId },
  }));
  assert.equal(queueGetRes.status, 200);
  assert.equal(queueGetRes.jsonBody.relayOnly, true);
  assert.equal(queueGetRes.jsonBody.queueVersion, -1);

  const storedAfterQueue = await store.getSession(session.sessionId);
  assert.deepEqual(storedAfterQueue.queuedTurns || [], []);

  // Successful relay-only turn submit dispatches over Web PubSub and persists ZERO messages / ZERO pending turns.
  dispatchedFrames.length = 0;
  const submitRes = await handleSubmitTurn(makeReq({
    headers,
    params: { sessionId: session.sessionId },
    body: {
      prompt: 'Sensitive prompt that must never touch cloud storage',
      model: 'balanced',
      subMode: 'research',
      namedAgentId: 'agent-briefing',
      timeZone: 'UTC',
      contextFileUrls: ['https://files.example.test/brief.pdf', 'javascript:alert(1)'],
      externalSessionId: 'ext-conv-42',
    },
  }));
  assert.equal(submitRes.status, 202);
  assert.equal(submitRes.jsonBody.relayOnly, true);
  assert.equal(submitRes.jsonBody.realtimeDispatched, true);
  assert.equal(submitRes.jsonBody.message.role, 'user');
  assert.equal(submitRes.jsonBody.message.relayOnly, true);
  assert.equal(submitRes.jsonBody.message.content, 'Sensitive prompt that must never touch cloud storage');

  assert.equal((await store.listMessages(session.sessionId)).length, 0);
  assert.equal((await store.listPendingTurns('cloud-relay-1')).length, 0);
  assert.equal((await store.getSession(session.sessionId)).title, 'Private Relay Chat');

  assert.equal(dispatchedFrames.length, 1);
  assert.ok(dispatchedFrames[0].url.includes(encodeURIComponent('host:cloud-relay-1')));
  const envFrame = dispatchedFrames[0].body;
  assert.equal(envFrame.type, 'turn.start');
  assert.equal(envFrame.sessionId, session.sessionId);
  assert.equal(envFrame.turnId, submitRes.jsonBody.turnId);
  assert.equal(envFrame.payload.relayOnly, true);
  assert.equal(envFrame.payload.prompt, 'Sensitive prompt that must never touch cloud storage');
  assert.equal(envFrame.payload.subMode, 'research');
  assert.equal(envFrame.payload.namedAgentId, 'agent-briefing');
  assert.equal(envFrame.payload.timeZone, 'UTC');
  assert.deepEqual(envFrame.payload.contextFileUrls, ['https://files.example.test/brief.pdf']);
  assert.equal(envFrame.payload.externalSessionId, 'ext-conv-42');
  assert.equal(envFrame.payload.workspacePath, 'virtual://workspace-a');

  // If Web PubSub fails, return 503 RELAY_HOST_UNAVAILABLE and NEVER persist to pending turns.
  failPubSub = true;
  const offlineRes = await handleSubmitTurn(makeReq({
    headers,
    params: { sessionId: session.sessionId },
    body: { prompt: 'Offline test prompt' },
  }));
  assert.equal(offlineRes.status, 503);
  assert.equal(offlineRes.jsonBody.code, 'RELAY_HOST_UNAVAILABLE');
  assert.equal((await store.listMessages(session.sessionId)).length, 0);
  assert.equal((await store.listPendingTurns('cloud-relay-1')).length, 0);
  failPubSub = false;

  // Reject POST /messages on relay-only session with 403 RELAY_ONLY_NO_CLOUD_STORAGE.
  const appendRes = await handleAppendMessage(makeReq({
    headers: { 'x-hub-host-id': 'cloud-relay-1', 'x-hub-host-token': 'secret-cloud-relay-token' },
    params: { sessionId: session.sessionId },
    body: { turnId: submitRes.jsonBody.turnId, role: 'assistant', content: 'Must not be saved' },
  }));
  assert.equal(appendRes.status, 403);
  assert.equal(appendRes.jsonBody.code, 'RELAY_ONLY_NO_CLOUD_STORAGE');
  assert.equal((await store.listMessages(session.sessionId)).length, 0);

  // Reject attachment presign & upload on relay-only session with 403 RELAY_ONLY_NO_CLOUD_STORAGE.
  const presignRes = await handlePresignAttachment(makeReq({
    headers,
    params: { sessionId: session.sessionId },
    body: { sessionId: session.sessionId, name: 'report.pdf', contentType: 'application/pdf', size: 1024 },
  }));
  assert.equal(presignRes.status, 403);
  assert.equal(presignRes.jsonBody.code, 'RELAY_ONLY_NO_CLOUD_STORAGE');

  const uploadRes = await handleUploadAttachment(makeReq({
    headers,
    params: { sessionId: session.sessionId },
    body: { name: 'report.txt', contentType: 'text/plain', dataBase64: Buffer.from('hello').toString('base64') },
  }));
  assert.equal(uploadRes.status, 403);
  assert.equal(uploadRes.jsonBody.code, 'RELAY_ONLY_NO_CLOUD_STORAGE');

  // Reject share link creation on relay-only session with 403 RELAY_ONLY_NO_CLOUD_STORAGE.
  const shareRes = await handleCreateShare(makeReq({
    headers,
    params: { sessionId: session.sessionId },
    body: {},
  }));
  assert.equal(shareRes.status, 403);
  assert.equal(shareRes.jsonBody.code, 'RELAY_ONLY_NO_CLOUD_STORAGE');

  // GET /messages triggers session.sync with relayOnly: true and returns empty cloud message list.
  dispatchedFrames.length = 0;
  const listMsgRes = await handleListMessages(makeReq({
    method: 'GET',
    url: `http://localhost/api/sessions/${session.sessionId}/messages`,
    headers,
    params: { sessionId: session.sessionId },
  }));
  assert.equal(listMsgRes.status, 200);
  assert.deepEqual(listMsgRes.jsonBody.messages, []);
  assert.equal(listMsgRes.jsonBody.relayOnly, true);
  assert.equal(listMsgRes.jsonBody.syncRequested, true);
  assert.equal(Object.hasOwn(listMsgRes.jsonBody, 'hostSessionActive'), false);
  assert.equal(dispatchedFrames.length, 1);
  assert.equal(dispatchedFrames[0].body.type, 'session.sync');
  assert.equal(dispatchedFrames[0].body.payload.relayOnly, true);

  // When host heartbeat reports this session in activeSessionIds, GET /messages exposes hostSessionActive: true (without leaking content).
  const relayHost = await store.getHost('cloud-relay-1');
  await store.upsertHost({
    ...relayHost,
    activeSessionIds: [session.sessionId],
    activeTurnIds: ['t_relay_live_1'],
    lastSeenAt: new Date().toISOString(),
  });
  const activeRelayMsgRes = await handleListMessages(makeReq({
    method: 'GET',
    url: `http://localhost/api/sessions/${session.sessionId}/messages`,
    headers,
    params: { sessionId: session.sessionId },
  }));
  assert.equal(activeRelayMsgRes.status, 200);
  assert.deepEqual(activeRelayMsgRes.jsonBody.messages, []);
  assert.equal(activeRelayMsgRes.jsonBody.hostSessionActive, true);
  await store.upsertHost({ ...relayHost, activeSessionIds: [], activeTurnIds: [], lastSeenAt: new Date().toISOString() });

  // Relay-only host authenticating via hostAuth cannot upload/presign attachments even without sessionId.
  const hostNoSidPresign = await handlePresignAttachment(makeReq({
    headers: { 'x-hub-host-id': 'cloud-relay-1', 'x-hub-host-token': 'secret-cloud-relay-token' },
    body: { memberId: 'owner-1', filename: 'leak.txt', mime: 'text/plain', size: 10 },
  }));
  assert.equal(hostNoSidPresign.status, 403);
  assert.equal(hostNoSidPresign.jsonBody.code, 'RELAY_ONLY_NO_CLOUD_STORAGE');

  // Defense-in-depth: store.appendMessage rejects relayOnly sessions directly.
  await assert.rejects(
    () => store.appendMessage(session.sessionId, { role: 'assistant', content: 'blocked' }),
    (err) => err && err.code === 'RELAY_ONLY_NO_CLOUD_STORAGE',
  );

  // Room PATCH cannot add a relayOnly host participant.
  const localRoomRes = await handleCreateSession(makeReq({
    headers,
    body: { kind: 'room', title: 'Local Room', participants: ['local-pc-1'] },
  }));
  assert.equal(localRoomRes.status, 201);
  const patchRoomRes = await handleUpdateSession(makeReq({
    method: 'PATCH',
    headers,
    params: { sessionId: localRoomRes.jsonBody.session.sessionId },
    body: { participants: ['local-pc-1', 'cloud-relay-1'] },
  }));
  assert.equal(patchRoomRes.status, 400);
  assert.equal(patchRoomRes.jsonBody.code, 'RELAY_ONLY_DIRECT_ONLY');

  // Creating a child session from a relay-only sourceSessionId does NOT persist a dispatch notice into the relay-only source session.
  const childFromRelayRes = await handleCreateSession(makeReq({
    headers,
    body: { hostId: 'local-pc-1', sourceSessionId: session.sessionId, title: 'Spawned Task' },
  }));
  assert.equal(childFromRelayRes.status, 201);
  assert.equal((await store.listMessages(session.sessionId)).length, 0);

  // Pinned chatPreferences.model is honored on relayOnly turns when body.model is omitted.
  const pinRes = await handleUpdateSession(makeReq({
    method: 'PATCH',
    headers,
    params: { sessionId: session.sessionId },
    body: { chatPreferences: { model: { expectedRevision: 0, value: { mode: 'pinned', id: 'deep-mode' } } } },
  }));
  assert.equal(pinRes.status, 200);
  dispatchedFrames.length = 0;
  const pinnedTurnRes = await handleSubmitTurn(makeReq({
    headers,
    params: { sessionId: session.sessionId },
    body: { prompt: 'Run with pinned model' },
  }));
  assert.equal(pinnedTurnRes.status, 202);
  const pinnedFrame = dispatchedFrames.find((f) => f.body?.type === 'turn.start');
  assert.equal(pinnedFrame.body.payload.model, 'deep-mode');

  // Peer-message between a local session and a relay-only session fails closed.
  const peerRes = await handleSendPeerMessage(makeReq({
    headers: { 'x-hub-host-id': 'local-pc-1', 'x-hub-host-token': 'secret-local-token' },
    params: { sessionId: session.sessionId },
    body: { fromSessionId: localRawPathRes.jsonBody.session.sessionId, text: 'Do not persist' },
  }));
  assert.equal(peerRes.status, 403);
  assert.equal(peerRes.jsonBody.code, 'RELAY_ONLY_NO_CLOUD_STORAGE');

  // Monotonic relayOnly merge: admin node capabilities.relayOnly=false cannot override live heartbeat relayOnly=true.
  const adminCreateRelay = await handleAdminCreateAgent(makeReq({
    headers,
    body: {
      agentId: 'cloud-relay-1',
      displayName: 'Cloud Relay',
      adapterType: 'cloud-agent',
      capabilities: { workspaceMode: 'cloud', relayOnly: false, supportsAttachments: false, supportsFiles: false, supportsModelSwitch: false, allowQueue: false },
    },
  }));
  assert.equal(adminCreateRelay.status, 201);
  const listHostsAfter = await handleListHosts(makeReq({ method: 'GET', headers }));
  const mergedRelay = listHostsAfter.jsonBody.hosts.find((h) => h.hostId === 'cloud-relay-1');
  assert.equal(mergedRelay.capabilities.relayOnly, true);
  assert.equal(mergedRelay.capabilities.supportsAttachments, false);
  assert.equal(mergedRelay.capabilities.supportsFiles, false);
  assert.equal(mergedRelay.capabilities.supportsModelSwitch, false);
  assert.equal(mergedRelay.capabilities.allowQueue, false);

  // Even when admin node has relayOnly=false, session creation MUST remain monotonically relayOnly=true:
  // direct sessions still set relayOnly=true, and rooms / super-master sessions are still rejected.
  const directAfterAdminOverride = await handleCreateSession(makeReq({
    headers,
    body: { hostId: 'cloud-relay-1', workspacePath: 'virtual://workspace-b' },
  }));
  assert.equal(directAfterAdminOverride.status, 201);
  assert.equal(directAfterAdminOverride.jsonBody.session.relayOnly, true);

  const roomAfterAdminOverride = await handleCreateSession(makeReq({
    headers,
    body: { kind: 'room', title: 'Blocked Room', participants: ['cloud-relay-1', 'local-pc-1'] },
  }));
  assert.equal(roomAfterAdminOverride.status, 400);
  assert.equal(roomAfterAdminOverride.jsonBody.code, 'RELAY_ONLY_DIRECT_ONLY');

  // Room PATCH sending participantConfigs WITHOUT participants cannot swap an existing participant onto a relayOnly host.
  const patchConfigOnlyRes = await handleUpdateSession(makeReq({
    method: 'PATCH',
    headers,
    params: { sessionId: localRoomRes.jsonBody.session.sessionId },
    body: { participantConfigs: { 'local-pc-1': { hostId: 'cloud-relay-1' } } },
  }));
  assert.equal(patchConfigOnlyRes.status, 400);
  assert.equal(patchConfigOnlyRes.jsonBody.code, 'RELAY_ONLY_DIRECT_ONLY');

  // POST /artifacts and store.saveRoomArtifact reject relayOnly sessions.
  const artifactRes = await handleCreateRoomArtifact(makeReq({
    headers,
    params: { sessionId: session.sessionId },
    body: { kind: 'report', filename: 'secret.txt', content: 'must not persist' },
  }));
  assert.equal(artifactRes.status, 403);
  assert.equal(artifactRes.jsonBody.code, 'RELAY_ONLY_NO_CLOUD_STORAGE');
  await assert.rejects(
    () => store.saveRoomArtifact(session.sessionId, { filename: 'secret.txt', content: 'must not persist' }),
    (err) => err && err.code === 'RELAY_ONLY_NO_CLOUD_STORAGE',
  );

  // Room with virtual participant (pid !== hostId): partial participantConfigs PATCH preserves existing backing hostId.
  const virtualRoomRes = await handleCreateSession(makeReq({
    headers,
    body: {
      kind: 'room',
      title: 'Virtual Room',
      participants: ['coder-1'],
      participantConfigs: { 'coder-1': { hostId: 'local-pc-1' } },
    },
  }));
  assert.equal(virtualRoomRes.status, 201);
  const partialPatchRes = await handleUpdateSession(makeReq({
    method: 'PATCH',
    headers,
    params: { sessionId: virtualRoomRes.jsonBody.session.sessionId },
    body: { participantConfigs: { 'coder-1': { displayName: 'Coder One' } } },
  }));
  assert.equal(partialPatchRes.status, 200);
  assert.equal(partialPatchRes.jsonBody.session.hostId, 'local-pc-1');
  assert.equal(partialPatchRes.jsonBody.session.participantConfigs['coder-1'].hostId, 'local-pc-1');

  // Super Master host auto-selection & eligibleSuperMasterHosts must exclude relayOnly hosts even when they sort first and are copilot-cli.
  const relayHbRes = await handleHostHeartbeat(makeReq({
    headers: { 'x-hub-host-id': 'copilot-a-relay', 'x-hub-host-token': 'secret-copilot-relay-token' },
    body: {
      displayName: 'Copilot Relay',
      adapterType: 'copilot-cli',
      capabilities: { workspaceMode: 'cloud', relayOnly: true, sdkAvailable: true, readonlyCapable: true },
    },
  }));
  assert.equal(relayHbRes.status, 200);
  const normalHbRes = await handleHostHeartbeat(makeReq({
    headers: { 'x-hub-host-id': 'copilot-z-normal', 'x-hub-host-token': 'secret-copilot-normal-token' },
    body: {
      displayName: 'Copilot Normal',
      adapterType: 'copilot-cli',
      capabilities: { workspaceMode: 'local', sdkAvailable: true, readonlyCapable: true },
    },
  }));
  assert.equal(normalHbRes.status, 200);
  const smAutoRes = await handleCreateSession(makeReq({
    headers,
    body: { isSuperMaster: true, hostId: '', title: 'Chief Auto' },
  }));
  assert.equal(smAutoRes.status, 201);
  assert.equal(smAutoRes.jsonBody.session.hostId, 'copilot-z-normal');

  // Ordinary direct session can read peer-references (directory + another session's messages),
  // and Pure Relay target sessions expose relayOnly: true + explicit relayNotice.
  await store.appendMessage(childFromRelayRes.jsonBody.session.sessionId, {
    role: 'user',
    content: 'Context from another session to take over',
  });
  const ordinaryHostHeaders = { 'x-hub-host-id': 'local-pc-1', 'x-hub-host-token': 'secret-local-token' };
  const dirRefRes = await handleReadPeerReferences(makeReq({
    method: 'GET',
    url: `http://localhost/api/sessions/${localRawPathRes.jsonBody.session.sessionId}/peer-references`,
    headers: ordinaryHostHeaders,
    params: { sessionId: localRawPathRes.jsonBody.session.sessionId },
  }));
  assert.equal(dirRefRes.status, 200);
  assert.equal(dirRefRes.jsonBody.mode, 'directory');
  const relayDirEntry = dirRefRes.jsonBody.references.find((s) => s.sessionId === session.sessionId);
  assert.equal(relayDirEntry?.relayOnly, true);
  assert.equal(dirRefRes.jsonBody.references.some((s) => s.sessionId === smAutoRes.jsonBody.session.sessionId), false);

  const normalRefRes = await handleReadPeerReferences(makeReq({
    method: 'GET',
    url: `http://localhost/api/sessions/${localRawPathRes.jsonBody.session.sessionId}/peer-references?refSessionId=${childFromRelayRes.jsonBody.session.sessionId}`,
    headers: ordinaryHostHeaders,
    params: { sessionId: localRawPathRes.jsonBody.session.sessionId },
  }));
  assert.equal(normalRefRes.status, 200);
  assert.equal(normalRefRes.jsonBody.mode, 'messages_index');
  assert.equal(normalRefRes.jsonBody.totalMessages, 1);
  assert.equal(normalRefRes.jsonBody.relayOnly, undefined);
  assert.ok(normalRefRes.jsonBody.messages[0].content.includes('Context from another session'));

  const relayRefRes = await handleReadPeerReferences(makeReq({
    method: 'GET',
    url: `http://localhost/api/sessions/${localRawPathRes.jsonBody.session.sessionId}/peer-references?refSessionId=${session.sessionId}`,
    headers: ordinaryHostHeaders,
    params: { sessionId: localRawPathRes.jsonBody.session.sessionId },
  }));
  assert.equal(relayRefRes.status, 200);
  assert.equal(relayRefRes.jsonBody.mode, 'messages_index');
  assert.equal(relayRefRes.jsonBody.totalMessages, 0);
  assert.equal(relayRefRes.jsonBody.relayOnly, true);
  assert.ok(String(relayRefRes.jsonBody.relayNotice || '').includes('Pure Relay'));

  // Host-level capabilities.relayOnly is also detected even when session.relayOnly is absent on the session record.
  const hostOnlyRelaySession = await store.createSession({
    hostId: 'copilot-a-relay',
    ownerMemberId: 'owner-1',
    workspaceKey: 'owner-1',
    title: 'Legacy Session On Relay Host',
    relayOnly: false,
  });
  const dirHostRelayRes = await handleReadPeerReferences(makeReq({
    method: 'GET',
    url: `http://localhost/api/sessions/${localRawPathRes.jsonBody.session.sessionId}/peer-references`,
    headers: ordinaryHostHeaders,
    params: { sessionId: localRawPathRes.jsonBody.session.sessionId },
  }));
  assert.equal(dirHostRelayRes.status, 200);
  const hostRelayDirEntry = dirHostRelayRes.jsonBody.references.find((s) => s.sessionId === hostOnlyRelaySession.sessionId);
  assert.equal(hostRelayDirEntry?.relayOnly, true);

  const hostRelayRefRes = await handleReadPeerReferences(makeReq({
    method: 'GET',
    url: `http://localhost/api/sessions/${localRawPathRes.jsonBody.session.sessionId}/peer-references?refSessionId=${hostOnlyRelaySession.sessionId}`,
    headers: ordinaryHostHeaders,
    params: { sessionId: localRawPathRes.jsonBody.session.sessionId },
  }));
  assert.equal(hostRelayRefRes.status, 200);
  assert.equal(hostRelayRefRes.jsonBody.relayOnly, true);
  assert.ok(String(hostRelayRefRes.jsonBody.relayNotice || '').includes('Pure Relay'));
});

test('non-relay cloud host persists sanitized citations/externalArtifacts and forwards generic turn options', async (t) => {
  const previous = { ...process.env };
  const originalFetch = globalThis.fetch;
  const env = makeEnv();
  Object.assign(process.env, env);
  const store = new MemoryStore();
  resetStoreForTest(store);

  const dispatchedFrames = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('unit-test.webpubsub.local')) {
      dispatchedFrames.push({ url: String(url), body: opts && opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 202, text: async () => '' };
    }
    return originalFetch(url, opts);
  };

  t.after(() => {
    globalThis.fetch = originalFetch;
    resetStoreForTest(null);
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key];
    }
    Object.assign(process.env, previous);
  });

  await handleHostHeartbeat(makeReq({
    headers: { 'x-hub-host-id': 'cloud-normal-1', 'x-hub-host-token': 'secret-cloud-normal-token' },
    body: {
      displayName: 'Cloud Normal',
      adapterType: 'cloud-agent',
      models: [{ id: 'deep-1', label: 'Deep Research', group: 'Reasoning' }, 'fast-1'],
      capabilities: { workspaceMode: 'none', supportsCitations: true, supportsExternalArtifacts: true },
    },
  }));

  const headers = ownerHeaders(env);
  const createRes = await handleCreateSession(makeReq({
    headers,
    body: { hostId: 'cloud-normal-1', workspacePath: '' },
  }));
  assert.equal(createRes.status, 201);
  const session = createRes.jsonBody.session;
  assert.equal(session.relayOnly, undefined);
  assert.equal(session.agentType, 'cloud-agent');

  const submitRes = await handleSubmitTurn(makeReq({
    headers,
    params: { sessionId: session.sessionId },
    body: {
      prompt: 'Summarize documents',
      subMode: 'summary',
      namedAgentId: 'agent-docs',
      timeZone: 'Europe/London',
      contextFileUrls: ['https://docs.example.test/file1.md'],
    },
  }));
  assert.equal(submitRes.status, 202);
  const turnStart = dispatchedFrames.find((f) => f.body?.type === 'turn.start');
  assert.ok(turnStart);
  assert.equal(turnStart.body.payload.subMode, 'summary');
  assert.equal(turnStart.body.payload.namedAgentId, 'agent-docs');
  assert.equal(turnStart.body.payload.timeZone, 'Europe/London');
  assert.deepEqual(turnStart.body.payload.contextFileUrls, ['https://docs.example.test/file1.md']);

  const appendRes = await handleAppendMessage(makeReq({
    headers: { 'x-hub-host-id': 'cloud-normal-1', 'x-hub-host-token': 'secret-cloud-normal-token' },
    params: { sessionId: session.sessionId },
    body: {
      turnId: submitRes.jsonBody.turnId,
      role: 'assistant',
      content: 'Here is the summary.',
      citations: [
        { title: 'Source A', url: 'https://docs.example.test/file1.md', source: 'Drive', label: '[1]' },
        { url: 'javascript:alert(1)' },
      ],
      externalArtifacts: [
        { title: 'Generated Sheet', url: 'https://docs.example.test/sheet', kind: 'spreadsheet', badge: 'New' },
        { title: 'Bad Link', url: 'data:text/html,xss' },
      ],
    },
  }));
  assert.equal(appendRes.status, 201);
  assert.equal(appendRes.jsonBody.message.citations.length, 1);
  assert.equal(appendRes.jsonBody.message.citations[0].title, 'Source A');
  assert.equal(appendRes.jsonBody.message.externalArtifacts.length, 1);
  assert.equal(appendRes.jsonBody.message.externalArtifacts[0].title, 'Generated Sheet');

  // Non-relay host with grouped model objects validates participantConfigs.model against object IDs.
  const groupedRoomRes = await handleCreateSession(makeReq({
    headers,
    body: {
      kind: 'room',
      title: 'Grouped Model Room',
      participants: ['cloud-normal-1'],
      participantConfigs: { 'cloud-normal-1': { model: 'deep-1' } },
    },
  }));
  assert.equal(groupedRoomRes.status, 201);
  assert.equal(groupedRoomRes.jsonBody.session.participantConfigs['cloud-normal-1'].model, 'deep-1');
});

test('per-session PATCH relayOnly monotonicity, local-workspace relay host, and file.fetch guard', async (t) => {
  const previous = { ...process.env };
  const originalFetch = globalThis.fetch;
  const env = makeEnv();
  Object.assign(process.env, env);
  const store = new MemoryStore();
  resetStoreForTest(store);

  const dispatchedFrames = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('unit-test.webpubsub.local')) {
      dispatchedFrames.push({ url: String(url), body: opts && opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 202, text: async () => '' };
    }
    return originalFetch(url, opts);
  };

  t.after(() => {
    globalThis.fetch = originalFetch;
    resetStoreForTest(null);
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key];
    }
    Object.assign(process.env, previous);
  });

  await handleHostHeartbeat(makeReq({
    headers: { 'x-hub-host-id': 'local-pc-1', 'x-hub-host-token': 'secret-local-token' },
    body: {
      displayName: 'Local PC',
      adapterType: 'copilot-cli',
      workspaceTree: [{ workspaceId: 'ws-alpha', title: 'Alpha Repo', path: '/workspaces/alpha' }],
      capabilities: { workspaceMode: 'local' },
    },
  }));
  await handleHostHeartbeat(makeReq({
    headers: { 'x-hub-host-id': 'copilot-a-relay', 'x-hub-host-token': 'secret-copilot-relay-token' },
    body: {
      displayName: 'Local Relay PC',
      adapterType: 'copilot-cli',
      workspaceTree: [{ workspaceId: 'ws-secure', title: 'Secure Repo', path: '/workspaces/secure' }],
      capabilities: { workspaceMode: 'local', relayOnly: true },
    },
  }));

  const headers = ownerHeaders(env);

  // Local workspace host with relayOnly: true preserves workspaceMode: 'local' and binds whitelisted workspaceId.
  const localRelayHostSessionRes = await handleCreateSession(makeReq({
    headers,
    body: { hostId: 'copilot-a-relay', workspaceId: 'ws-secure', title: 'Local Relay WS' },
  }));
  assert.equal(localRelayHostSessionRes.status, 201);
  assert.equal(localRelayHostSessionRes.jsonBody.session.relayOnly, true);
  assert.equal(localRelayHostSessionRes.jsonBody.session.workspaceId, 'ws-secure');
  assert.equal(localRelayHostSessionRes.jsonBody.session.workspacePath, '/workspaces/secure');

  // Empty direct session on a normal local host can be upgraded monotonically to relayOnly: true via PATCH.
  const emptyRes = await handleCreateSession(makeReq({
    headers,
    body: { hostId: 'local-pc-1', workspaceId: 'ws-alpha', title: 'Upgradable Session' },
  }));
  assert.equal(emptyRes.status, 201);
  const emptySessionId = emptyRes.jsonBody.session.sessionId;
  assert.equal(emptyRes.jsonBody.session.relayOnly, undefined);

  const upgradeRes = await handleUpdateSession(makeReq({
    method: 'PATCH',
    headers,
    params: { sessionId: emptySessionId },
    body: { relayOnly: true },
  }));
  assert.equal(upgradeRes.status, 200);
  assert.equal(upgradeRes.jsonBody.session.relayOnly, true);
  assert.equal(upgradeRes.jsonBody.session.workspacePath, '/workspaces/alpha');

  // Idempotent PATCH relayOnly: true remains 200; downgrading to false is rejected (monotonic).
  const idempotentRes = await handleUpdateSession(makeReq({
    method: 'PATCH',
    headers,
    params: { sessionId: emptySessionId },
    body: { relayOnly: true },
  }));
  assert.equal(idempotentRes.status, 200);

  const downgradeRes = await handleUpdateSession(makeReq({
    method: 'PATCH',
    headers,
    params: { sessionId: emptySessionId },
    body: { relayOnly: false },
  }));
  assert.equal(downgradeRes.status, 400);
  assert.equal(downgradeRes.jsonBody.code, 'RELAY_ONLY_IMMUTABLE');

  // PubSub file.fetch is blocked for BOTH per-session relayOnly and host-level relayOnly sessions.
  dispatchedFrames.length = 0;
  const perSessionFetchRes = await handlePubsubCommand(makeReq({
    headers,
    body: {
      hostId: 'local-pc-1',
      sessionId: emptySessionId,
      type: 'file.fetch',
      payload: { path: '/workspaces/alpha/secret.txt', requestId: 'req-1' },
    },
  }));
  assert.equal(perSessionFetchRes.status, 400);
  assert.equal(perSessionFetchRes.jsonBody.code, 'RELAY_ONLY_NO_CLOUD_ATTACHMENTS');
  assert.equal(dispatchedFrames.length, 0);

  const hostRelayFetchRes = await handlePubsubCommand(makeReq({
    headers,
    body: {
      hostId: 'copilot-a-relay',
      sessionId: localRelayHostSessionRes.jsonBody.session.sessionId,
      type: 'file.fetch',
      payload: { path: '/workspaces/secure/secret.txt', requestId: 'req-2' },
    },
  }));
  assert.equal(hostRelayFetchRes.status, 400);
  assert.equal(hostRelayFetchRes.jsonBody.code, 'RELAY_ONLY_NO_CLOUD_ATTACHMENTS');
  assert.equal(dispatchedFrames.length, 0);

  // Non-empty normal session rejects PATCH relayOnly: true (409) and STILL allows file.fetch.
  const normalRes = await handleCreateSession(makeReq({
    headers,
    body: { hostId: 'local-pc-1', workspaceId: 'ws-alpha', title: 'Normal Session' },
  }));
  assert.equal(normalRes.status, 201);
  const normalSessionId = normalRes.jsonBody.session.sessionId;
  await store.appendMessage(normalSessionId, { role: 'user', content: 'Already persisted' });

  const nonEmptyUpgradeRes = await handleUpdateSession(makeReq({
    method: 'PATCH',
    headers,
    params: { sessionId: normalSessionId },
    body: { relayOnly: true },
  }));
  assert.equal(nonEmptyUpgradeRes.status, 409);
  assert.equal(nonEmptyUpgradeRes.jsonBody.code, 'RELAY_ONLY_SESSION_NOT_EMPTY');

  const normalFetchRes = await handlePubsubCommand(makeReq({
    headers,
    body: {
      hostId: 'local-pc-1',
      sessionId: normalSessionId,
      type: 'file.fetch',
      payload: { path: '/workspaces/alpha/README.md', requestId: 'req-3' },
    },
  }));
  assert.equal(normalFetchRes.status, 202);
  assert.equal(dispatchedFrames.length, 1);

  // Session with active queueDispatch reservation rejects PATCH relayOnly: true with 409 and aborts mutation (no write).
  const dispatchingRes = await handleCreateSession(makeReq({
    headers,
    body: { hostId: 'local-pc-1', workspaceId: 'ws-alpha', title: 'Dispatching Session' },
  }));
  assert.equal(dispatchingRes.status, 201);
  const dispatchingId = dispatchingRes.jsonBody.session.sessionId;
  const reserved = await store.updateSession(dispatchingId, {
    queueDispatch: { itemId: 'item-1', turnId: 'turn-1', startedAt: new Date().toISOString() },
  });
  const beforeUpdatedAt = reserved.updatedAt;
  let mutateWriteCount = 0;
  const origMutate = store.mutateSession.bind(store);
  store.mutateSession = async (sid, fn) => origMutate(sid, async (latest) => {
    const out = await fn(latest);
    if (out && !out.abort) mutateWriteCount += 1;
    return out;
  });
  const busyUpgradeRes = await handleUpdateSession(makeReq({
    method: 'PATCH',
    headers,
    params: { sessionId: dispatchingId },
    body: { relayOnly: true },
  }));
  store.mutateSession = origMutate;
  assert.equal(busyUpgradeRes.status, 409);
  assert.equal(busyUpgradeRes.jsonBody.code, 'RELAY_ONLY_SESSION_NOT_EMPTY');
  assert.equal(mutateWriteCount, 0);
  assert.equal((await store.getSession(dispatchingId)).updatedAt, beforeUpdatedAt);

  // Room session rejects PATCH relayOnly: true.
  const roomRes = await handleCreateSession(makeReq({
    headers,
    body: { kind: 'room', title: 'Room A', participants: ['local-pc-1'] },
  }));
  assert.equal(roomRes.status, 201);
  const roomPatchRes = await handleUpdateSession(makeReq({
    method: 'PATCH',
    headers,
    params: { sessionId: roomRes.jsonBody.session.sessionId },
    body: { relayOnly: true },
  }));
  assert.equal(roomPatchRes.status, 400);
  assert.equal(roomPatchRes.jsonBody.code, 'RELAY_ONLY_DIRECT_ONLY');
});

test('AzureStorageStore: PATCH relayOnly succeeds on empty session with zero message-table writes and rejects non-empty sessions', async (t) => {
  const previous = { ...process.env };
  const env = makeEnv();
  Object.assign(process.env, env);

  const hosts = indexedTable();
  const sessions = indexedTable();
  const messages = indexedTable();
  const auth = indexedTable();
  const store = Object.assign(Object.create(AzureStorageStore.prototype), {
    hostsTable: hosts.table,
    sessionsTable: sessions.table,
    messagesTable: messages.table,
    authTable: auth.table,
    blobContainer: { createIfNotExists: async () => {} },
    storageCredential: null,
    blobPublicBaseUrl: '',
    _initialized: false,
    _ledgerRevision: 0,
  });
  resetStoreForTest(store);
  t.after(() => {
    resetStoreForTest(null);
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key];
    }
    Object.assign(process.env, previous);
  });

  await handleHostHeartbeat(makeReq({
    headers: { 'x-hub-host-id': 'local-az-1', 'x-hub-host-token': 'secret-az-token' },
    body: {
      displayName: 'Azure Test PC',
      adapterType: 'copilot-cli',
      workspaceTree: [{ workspaceId: 'ws-az', title: 'AZ Repo', path: '/workspaces/az' }],
      capabilities: { workspaceMode: 'local' },
    },
  }));
  const headers = ownerHeaders(env);

  // 1. Empty session upgrade succeeds (200) without writing any index/message entity to messagesTable.
  const emptyRes = await handleCreateSession(makeReq({
    headers,
    body: { hostId: 'local-az-1', workspaceId: 'ws-az', title: 'Empty Azure Session' },
  }));
  assert.equal(emptyRes.status, 201);
  const emptyId = emptyRes.jsonBody.session.sessionId;
  const upgradeRes = await handleUpdateSession(makeReq({
    method: 'PATCH',
    headers,
    params: { sessionId: emptyId },
    body: { relayOnly: true },
  }));
  assert.equal(upgradeRes.status, 200);
  assert.equal(upgradeRes.jsonBody.session.relayOnly, true);
  assert.equal(messages.rows.size, 0, 'empty Pure Relay upgrade must not write message-index rows');

  // 2. Session with an indexed message rejects upgrade with 409.
  const indexedRes = await handleCreateSession(makeReq({
    headers,
    body: { hostId: 'local-az-1', workspaceId: 'ws-az', title: 'Indexed Session' },
  }));
  const indexedId = indexedRes.jsonBody.session.sessionId;
  await store.appendMessage(indexedId, { role: 'user', content: 'persisted indexed message' });
  const indexedUpgradeRes = await handleUpdateSession(makeReq({
    method: 'PATCH',
    headers,
    params: { sessionId: indexedId },
    body: { relayOnly: true },
  }));
  assert.equal(indexedUpgradeRes.status, 409);
  assert.equal(indexedUpgradeRes.jsonBody.code, 'RELAY_ONLY_SESSION_NOT_EMPTY');

  // 3. Session with an unindexed legacy message row rejects upgrade with 409 without mutating messagesTable.
  const legacyRes = await handleCreateSession(makeReq({
    headers,
    body: { hostId: 'local-az-1', workspaceId: 'ws-az', title: 'Legacy Session' },
  }));
  const legacyId = legacyRes.jsonBody.session.sessionId;
  const legacyMsg = {
    messageId: 'm_legacy_1',
    sessionId: legacyId,
    role: 'user',
    content: 'legacy row',
    createdAt: '2026-01-01T00:00:00.000Z',
    seq: 1,
  };
  await messages.table.createEntity({
    partitionKey: legacyId,
    rowKey: '2026-01-01T00:00:00.000Z_m_legacy_1',
    messageId: legacyMsg.messageId,
    seq: '1',
    createdAt: legacyMsg.createdAt,
    payloadJson: JSON.stringify(legacyMsg),
  });
  const rowsBeforeLegacyCheck = messages.rows.size;
  const legacyUpgradeRes = await handleUpdateSession(makeReq({
    method: 'PATCH',
    headers,
    params: { sessionId: legacyId },
    body: { relayOnly: true },
  }));
  assert.equal(legacyUpgradeRes.status, 409);
  assert.equal(legacyUpgradeRes.jsonBody.code, 'RELAY_ONLY_SESSION_NOT_EMPTY');
  assert.equal(messages.rows.size, rowsBeforeLegacyCheck);

  // 4. Both MemoryStore and AzureStorageStore reject non-integer listMessages limits loudly.
  const mem = new MemoryStore();
  await assert.rejects(() => mem.listMessages(emptyId, { limit: 1 }), TypeError);
  await assert.rejects(() => store.listMessages(emptyId, { limit: 1 }), TypeError);
});

test('Pure Relay accepts bounded inline image attachments on turns and queue with zero cloud storage persistence', async (t) => {
  const previous = { ...process.env };
  const originalFetch = globalThis.fetch;
  const env = makeEnv();
  Object.assign(process.env, env);
  const store = new MemoryStore();
  resetStoreForTest(store);

  const dispatchedFrames = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('unit-test.webpubsub.local')) {
      dispatchedFrames.push({
        url: String(url),
        body: opts && opts.body ? JSON.parse(opts.body) : null,
      });
      return { ok: true, status: 202, text: async () => '' };
    }
    return originalFetch(url, opts);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    resetStoreForTest(null);
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key];
    }
    Object.assign(process.env, previous);
  });

  await store.upsertHost({
    hostId: 'relay-img-host',
    displayName: 'Relay Image Host',
    adapterType: 'copilot-cli',
    capabilities: { workspaceMode: 'local', relayOnly: true, supportsAttachments: true },
  });
  const headers = ownerHeaders(env);
  const sessRes = await handleCreateSession(makeReq({
    headers,
    body: { hostId: 'relay-img-host', title: 'Relay Image Chat' },
  }));
  assert.equal(sessRes.status, 201);
  const sessionId = sessRes.jsonBody.session.sessionId;
  const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  // 1. Valid inline image turn (even with empty prompt) succeeds with zero cloud messages/attachments persisted.
  dispatchedFrames.length = 0;
  const imgTurnRes = await handleSubmitTurn(makeReq({
    headers,
    params: { sessionId },
    body: {
      prompt: '',
      attachments: [{ inline: true, filename: 'shot.png', mime: 'image/png', dataBase64: tinyPngBase64 }],
    },
  }));
  assert.equal(imgTurnRes.status, 202);
  assert.equal(imgTurnRes.jsonBody.relayOnly, true);
  assert.equal(imgTurnRes.jsonBody.message.attachments.length, 1);
  assert.equal(imgTurnRes.jsonBody.message.attachments[0].inline, true);
  assert.equal(imgTurnRes.jsonBody.message.attachments[0].filename, 'shot.png');
  assert.equal(imgTurnRes.jsonBody.message.attachments[0].dataBase64, undefined, 'HTTP response omits raw base64');
  assert.equal(dispatchedFrames.length, 1);
  assert.equal(dispatchedFrames[0].body.type, 'turn.start');
  assert.equal(dispatchedFrames[0].body.payload.attachments.length, 1);
  assert.equal(dispatchedFrames[0].body.payload.attachments[0].dataBase64, tinyPngBase64);
  assert.equal((await store.listMessages(sessionId)).length, 0);

  // 2. Valid inline image queue POST forwards base64 to host without writing to cloud storage.
  dispatchedFrames.length = 0;
  const queueImgRes = await handleSessionQueue(makeReq({
    method: 'POST',
    headers,
    params: { sessionId },
    body: {
      prompt: 'Inspect queued image',
      attachments: [{ inline: true, filename: 'queued.png', mime: 'image/png', dataBase64: tinyPngBase64 }],
    },
  }));
  assert.equal(queueImgRes.status, 202);
  assert.equal(queueImgRes.jsonBody.queued, true);
  assert.equal(dispatchedFrames.length, 1);
  assert.equal(dispatchedFrames[0].body.type, 'session.queue.command');
  assert.equal(dispatchedFrames[0].body.payload.attachments[0].dataBase64, tinyPngBase64);

  // 3. Reject non-image inline MIME, oversized inline payload, and >4 inline images.
  const badMimeRes = await handleSubmitTurn(makeReq({
    headers,
    params: { sessionId },
    body: {
      prompt: 'Bad mime',
      attachments: [{ inline: true, filename: 'note.txt', mime: 'text/plain', dataBase64: Buffer.from('hi').toString('base64') }],
    },
  }));
  assert.equal(badMimeRes.status, 400);
  assert.equal(badMimeRes.jsonBody.code, 'RELAY_ONLY_IMAGE_ONLY');

  const oversizedRes = await handleSubmitTurn(makeReq({
    headers,
    params: { sessionId },
    body: {
      prompt: 'Too big',
      attachments: [{ inline: true, filename: 'huge.png', mime: 'image/png', dataBase64: 'A'.repeat(680_004) }],
    },
  }));
  assert.equal(oversizedRes.status, 400);
  assert.equal(oversizedRes.jsonBody.code, 'RELAY_INLINE_ATTACHMENT_TOO_LARGE');

  const tooManyRes = await handleSubmitTurn(makeReq({
    headers,
    params: { sessionId },
    body: {
      prompt: 'Too many',
      attachments: Array.from({ length: 5 }, (_, i) => ({
        inline: true, filename: `p${i}.png`, mime: 'image/png', dataBase64: tinyPngBase64,
      })),
    },
  }));
  assert.equal(tooManyRes.status, 400);
  assert.equal(tooManyRes.jsonBody.code, 'RELAY_INLINE_ATTACHMENT_LIMIT');

  // 4. Web CloudAgentUi enables attachBtn in image-only relay mode when supportsAttachments !== false, and preserves local preview on history merge.
  const CloudAgentUi = require('../../web/cloud-agent-ui.js');
  const caps = CloudAgentUi.resolveHostCapabilities({ adapterType: 'copilot-cli', capabilities: { relayOnly: true, supportsAttachments: true } }, { relayOnly: true });
  assert.equal(caps.allowCloudUpload, false);
  assert.equal(caps.allowRelayInlineImages, true);

  const attrs = new Map();
  const fileAttrs = new Map([['accept', 'image/png,.txt']]);
  const fakeEls = {
    attachBtn: {
      disabled: true,
      title: '',
      classList: { toggle() {} },
      setAttribute(k, v) { attrs.set(k, v); },
    },
    fileInput: {
      dataset: {},
      getAttribute(k) { return fileAttrs.get(k) || ''; },
      setAttribute(k, v) { fileAttrs.set(k, v); },
    },
  };
  CloudAgentUi.syncCapabilityControls(fakeEls, caps, { sessionId, hasActiveSession: true });
  assert.equal(fakeEls.attachBtn.disabled, false);
  assert.equal(fakeEls.attachBtn.title, CloudAgentUi.RELAY_IMAGE_ATTACH_TITLE);
  assert.equal(fileAttrs.get('accept'), CloudAgentUi.RELAY_IMAGE_ACCEPT);

  const relayStore = CloudAgentUi.createRelaySessionStore();
  relayStore.recordUserMessage(sessionId, {
    messageId: 'm_1',
    turnId: 't_1',
    content: '',
    attachments: [{ inline: true, filename: 'shot.png', mime: 'image/png', size: 68, dataBase64: tinyPngBase64 }],
  });
  relayStore.reconcileHistory(sessionId, {
    messages: [{
      messageId: 'm_1',
      turnId: 't_1',
      role: 'user',
      content: '',
      attachments: [{ inline: true, filename: 'shot.png', mime: 'image/png', size: 68 }],
    }],
  });
  assert.equal(relayStore.getMessages(sessionId)[0].attachments[0].dataBase64, tinyPngBase64);

  // 5. Defense-in-depth: non-relay sessions reject inline/dataBase64 attachments on both turn and queue ingress so bytes never leak to cloud storage.
  await store.upsertHost({
    hostId: 'normal-host-1',
    displayName: 'Normal Host',
    adapterType: 'copilot-cli',
    capabilities: { workspaceMode: 'local', relayOnly: false, supportsAttachments: true },
  });
  const normalSessRes = await handleCreateSession(makeReq({
    headers,
    body: { hostId: 'normal-host-1', title: 'Normal Chat' },
  }));
  assert.equal(normalSessRes.status, 201);
  const normalSessionId = normalSessRes.jsonBody.session.sessionId;
  const nonRelayTurnRes = await handleSubmitTurn(makeReq({
    headers,
    params: { sessionId: normalSessionId },
    body: {
      prompt: 'Should reject inline image',
      attachments: [{ inline: true, filename: 'shot.png', mime: 'image/png', dataBase64: tinyPngBase64 }],
    },
  }));
  assert.equal(nonRelayTurnRes.status, 400);
  assert.equal(nonRelayTurnRes.jsonBody.code, 'INLINE_ATTACHMENTS_RELAY_ONLY');
  assert.equal((await store.listMessages(normalSessionId)).length, 0);

  const nonRelayQueueRes = await handleSessionQueue(makeReq({
    method: 'POST',
    headers,
    params: { sessionId: normalSessionId },
    body: {
      clientItemId: 'q-inline-reject-1',
      prompt: 'Should reject queued inline image',
      attachments: [{ inline: true, filename: 'shot.png', mime: 'image/png', dataBase64: tinyPngBase64 }],
    },
  }));
  assert.equal(nonRelayQueueRes.status, 400);
  assert.equal(nonRelayQueueRes.jsonBody.code, 'INLINE_ATTACHMENTS_RELAY_ONLY');
  const normalSessionAfter = await store.getSession(normalSessionId);
  assert.equal((normalSessionAfter.queuedTurns || []).length, 0);
});


