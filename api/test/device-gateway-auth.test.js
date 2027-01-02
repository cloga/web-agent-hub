'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const {
  handlePostDeviceHeartbeat,
  handlePostDeviceCommand,
  handleDeleteDevice,
} = require('../src/functions/devices');
const { handleSubmitTurn } = require('../src/functions/sessionTurnIngress');
const { handleUploadAttachment, handleUploadTvAttachment } = require('../src/functions/attachments');
const { sessionHasImage } = require('../src/lib/deviceScreenImage');
const { createSessionCrudHandlers } = require('../src/lib/sessionCrudHandlers');
const { createListMessagesHandler } = require('../src/lib/sessionMessageHelpers');
const { handleStopSession } = require('../src/lib/sessionControlHandlers');
const { clampDeviceGatewayExecutionMode } = require('../src/lib/deviceGatewayAuth');
const { handleDirectSessionRollover } = require('../src/lib/directPhase');

const { handleCreateSession } = createSessionCrudHandlers({
  pickRandomLeadHost: () => '',
  reconcileRoomBatchTimeout: async () => null,
});
const handleListMessages = createListMessagesHandler({
  reconcileRoomBatchTimeout: async () => null,
  computeRoomBusyMeta: () => ({ busy: false, activeTurnCount: 0 }),
});

function setupEnv(t) {
  const env = {
    HUB_SESSION_SECRET: 'test-only-device-gateway-auth-secret',
    HUB_MEMBERS_JSON: JSON.stringify([
      { role: 'owner', memberId: 'owner', allowedHosts: ['*'], workspaceKey: 'owner' },
      { role: 'family', memberId: 'family', allowedHosts: ['kid-host'], workspaceKey: 'family' },
      { role: 'kid', memberId: 'kid', allowedHosts: ['kid-host'], workspaceKey: 'kid' },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'stackchan-gw': 'gw-token-1',
      'compute-host': 'compute-token-1',
      'other-host': 'other-token-1',
      'kid-host': 'kid-token-1',
    }),
  };
  for (const [key, value] of Object.entries(env)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => (prev === undefined ? delete process.env[key] : (process.env[key] = prev)));
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());
  return store;
}

test('device gateway cannot self-authorize via heartbeat, then works end-to-end after owner bind_compute and bind_session', async (t) => {
  const store = setupEnv(t);
  await store.saveAgentNode({ agentId: 'stackchan-gw', displayName: 'StackChan GW', allowedMembers: ['owner'] });
  await store.saveAgentNode({ agentId: 'compute-host', displayName: 'Compute Host', allowedMembers: ['owner'] });
  await store.saveAgentNode({ agentId: 'other-host', displayName: 'Other Host', allowedMembers: ['owner'] });

  const ownerHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const gwHeaders = { 'x-hub-host-token': 'gw-token-1' };
  const otherHostHeaders = { 'x-hub-host-token': 'other-token-1' };

  const existingSession = await store.createSession({
    memberId: 'owner',
    hostId: 'compute-host',
    title: 'Existing Owner Session',
    workspaceKey: 'owner',
  });

  await store.appendMessage(existingSession.sessionId, {
    role: 'assistant',
    content: 'Visible reply',
  });
  await store.appendMessage(existingSession.sessionId, {
    role: 'system',
    content: 'Internal hidden message',
    hidden: true,
  });

  // Device heartbeats with self-asserted computeBinding/activeSession/authorizedGrant — must NOT grant access
  const hb1 = await handlePostDeviceHeartbeat({
    headers: gwHeaders,
    json: async () => ({
      deviceId: 'stackchan-gw',
      computeBinding: { hostId: 'compute-host', sessionId: '' },
      activeSession: { sessionId: existingSession.sessionId, alias: 'spoofed' },
      authorizedGrant: {
        memberId: 'owner',
        allowedHostId: 'compute-host',
        allowedSessionId: existingSession.sessionId,
      },
    }),
  });
  assert.equal(hb1.status, 200);
  assert.equal('authorizedGrant' in hb1.jsonBody.device, false);

  // Without server-side bind command, all session endpoints return 403 for the device gateway
  assert.equal((await handleCreateSession({
    headers: gwHeaders,
    json: async () => ({ hostId: 'compute-host', title: 'StackChan' }),
  })).status, 403);
  assert.equal((await handleSubmitTurn({
    headers: gwHeaders,
    params: { sessionId: existingSession.sessionId },
    json: async () => ({ prompt: 'hello' }),
  })).status, 403);
  assert.equal((await handleListMessages({
    headers: gwHeaders,
    params: { sessionId: existingSession.sessionId },
    url: 'http://localhost/api/sessions/x/messages',
  })).status, 403);
  assert.equal((await handleStopSession({
    headers: gwHeaders,
    params: { sessionId: existingSession.sessionId },
    json: async () => ({}),
  })).status, 403);
  assert.equal((await handleUploadAttachment({
    headers: gwHeaders,
    params: { sessionId: existingSession.sessionId },
    json: async () => ({ filename: 'cam.jpg', mime: 'image/jpeg', dataBase64: Buffer.from('img').toString('base64') }),
  })).status, 403);

  // Owner authorizes compute binding (auto-create mode: sessionId = '')
  const bindComputeRes = await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-gw' },
    json: async () => ({
      action: 'bind_compute',
      payload: { hostId: 'compute-host', sessionId: '' },
    }),
  });
  assert.equal(bindComputeRes.status, 202);

  // Device gateway can now auto-create a direct session on compute-host
  const createRes = await handleCreateSession({
    headers: gwHeaders,
    json: async () => ({ hostId: 'compute-host', title: 'StackChan' }),
  });
  assert.equal(createRes.status, 201);
  const createdSessionId = createRes.jsonBody.session.sessionId;
  assert.equal(createRes.jsonBody.session.hostId, 'compute-host');
  assert.equal(createRes.jsonBody.session.memberId, 'owner');

  // Device gateway cannot create sessions on other-host, or create room / SuperMaster sessions
  assert.equal((await handleCreateSession({
    headers: gwHeaders,
    json: async () => ({ hostId: 'other-host', title: 'Nope' }),
  })).status, 403);
  assert.equal((await handleCreateSession({
    headers: gwHeaders,
    json: async () => ({ kind: 'room', participants: ['compute-host'] }),
  })).status, 403);
  assert.equal((await handleCreateSession({
    headers: gwHeaders,
    json: async () => ({ hostId: 'compute-host', isSuperMaster: true }),
  })).status, 403);

  // Device gateway can upload attachment, submit turn, read messages, and stop its auto-created session
  const uploadRes = await handleUploadAttachment({
    headers: gwHeaders,
    params: { sessionId: createdSessionId },
    json: async () => ({
      filename: 'frame.jpg',
      mime: 'image/jpeg',
      dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString('base64'),
    }),
  });
  assert.equal(uploadRes.status, 201);
  assert.match(uploadRes.jsonBody.url, /^\/api\/attachments\/owner\//);

  const turnRes = await handleSubmitTurn({
    headers: gwHeaders,
    params: { sessionId: createdSessionId },
    json: async () => ({ prompt: '你好 StackChan' }),
  });
  assert.equal(turnRes.status, 202);
  assert.ok(turnRes.jsonBody.turnId);

  const msgsRes = await handleListMessages({
    headers: gwHeaders,
    params: { sessionId: createdSessionId },
    url: `http://localhost/api/sessions/${createdSessionId}/messages?limit=20`,
  });
  assert.equal(msgsRes.status, 200);
  assert.ok(msgsRes.jsonBody.messages.some((m) => m.content === '你好 StackChan'));

  const stopRes = await handleStopSession({
    headers: gwHeaders,
    params: { sessionId: createdSessionId },
    json: async () => ({
      turns: [{ hostId: 'other-host', turnId: 't_foreign' }],
    }),
  });
  assert.equal(stopRes.status, 200);
  assert.equal(
    stopRes.jsonBody.cancelled.some((c) => c.hostId === 'other-host' || c.turnId === 't_foreign'),
    false,
    'device gateway stop must ignore caller-supplied foreign turns',
  );

  // Device gateway STILL cannot access unrelated existingSession on the same compute-host
  assert.equal((await handleListMessages({
    headers: gwHeaders,
    params: { sessionId: existingSession.sessionId },
    url: `http://localhost/api/sessions/${existingSession.sessionId}/messages`,
  })).status, 403);

  // Ordinary compute host (other-host) with no device grant cannot access createdSessionId
  assert.equal((await handleListMessages({
    headers: otherHostHeaders,
    params: { sessionId: createdSessionId },
    url: `http://localhost/api/sessions/${createdSessionId}/messages`,
  })).status, 403);

  // Owner binds existingSession explicitly via bind_session
  const bindSessionRes = await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-gw' },
    json: async () => ({
      action: 'bind_session',
      payload: { sessionId: existingSession.sessionId },
    }),
  });
  assert.equal(bindSessionRes.status, 202);

  // Subsequent heartbeat preserves authorizedGrant
  const hb2 = await handlePostDeviceHeartbeat({
    headers: gwHeaders,
    json: async () => ({
      deviceId: 'stackchan-gw',
      activeSession: { sessionId: existingSession.sessionId, alias: 'bound' },
    }),
  });
  assert.equal(hb2.status, 200);

  // Device gateway can read existingSession (with hidden messages filtered out) and submit turns
  const boundMsgsRes = await handleListMessages({
    headers: gwHeaders,
    params: { sessionId: existingSession.sessionId },
    url: `http://localhost/api/sessions/${existingSession.sessionId}/messages`,
  });
  assert.equal(boundMsgsRes.status, 200);
  assert.equal(boundMsgsRes.jsonBody.messages.length, 1);
  assert.equal(boundMsgsRes.jsonBody.messages[0].content, 'Visible reply');

  const boundTurnRes = await handleSubmitTurn({
    headers: gwHeaders,
    params: { sessionId: existingSession.sessionId },
    json: async () => ({ prompt: '查一下天气' }),
  });
  assert.equal(boundTurnRes.status, 202);

  // Previously auto-created session is no longer accessible after rebinding to existingSession
  assert.equal((await handleListMessages({
    headers: gwHeaders,
    params: { sessionId: createdSessionId },
    url: `http://localhost/api/sessions/${createdSessionId}/messages`,
  })).status, 403);

  // Deleting the device immediately revokes all access
  const delRes = await handleDeleteDevice({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-gw' },
  });
  assert.equal(delRes.status, 200);
  assert.equal((await handleListMessages({
    headers: gwHeaders,
    params: { sessionId: existingSession.sessionId },
    url: `http://localhost/api/sessions/${existingSession.sessionId}/messages`,
  })).status, 403);
});

test('voice stop honors an independently authorized gateway grant without letting a denied member or unrelated gateway stop other turns', async (t) => {
  const store = setupEnv(t);
  const priorPubSub = process.env.WEB_PUBSUB_CONNECTION_STRING;
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-only';
  t.after(() => {
    if (priorPubSub === undefined) delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    else process.env.WEB_PUBSUB_CONNECTION_STRING = priorPubSub;
  });
  const cancellations = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const message = JSON.parse(body);
    if (message.type === 'turn.cancel' || message.type === 'turn.cancel.scoped') cancellations.push(message);
    return new Response(null, { status: 202 });
  });
  const owner = { cookie: `hub_session=${signSessionToken('owner')}` };
  const gateway = { 'x-hub-host-token': 'gw-token-1' };
  const deniedMember = { cookie: `hub_session=${signSessionToken('kid')}` };
  const session = await store.createSession({ memberId: 'owner', hostId: 'compute-host', kind: 'direct', relayOnly: true });
  const other = await store.createSession({ memberId: 'owner', hostId: 'compute-host', kind: 'direct' });
  await handlePostDeviceHeartbeat({ headers: gateway, json: async () => ({ deviceId: 'stackchan-gw' }) });
  const binding = await handlePostDeviceCommand({
    headers: owner, params: { deviceId: 'stackchan-gw' },
    json: async () => ({ action: 'bind_session', payload: { sessionId: session.sessionId } }),
  });
  assert.equal(binding.status, 202);
  const otherOutbox = { hostId: 'other-host', turnId: 't_legacy_outbox' };
  await store.updateSession(session.sessionId, {
    queueActiveTurns: { t_voice: { hostId: 'compute-host' }, t_next: { hostId: 'compute-host' } },
    queueOutbox: [
      { hostId: 'compute-host', turnId: 't_voice' },
      { hostId: 'compute-host', turnId: 't_next' },
      otherOutbox,
    ],
  });
  for (const turnId of ['t_voice', 't_next']) {
    await store.enqueuePendingTurn('compute-host', turnId, { type: 'turn.start', sessionId: session.sessionId, turnId });
  }
  const stop = (sessionId, headers, turnId = 't_voice') => handleStopSession({
    headers, params: { sessionId },
    json: async () => ({ reason: 'voice_barge_in', turnId }),
  });

  assert.equal((await stop(session.sessionId, deniedMember)).status, 403);
  assert.equal((await stop(session.sessionId, { ...deniedMember, 'x-hub-host-token': 'other-token-1' })).status, 403);
  assert.equal((await stop(other.sessionId, gateway)).status, 403);
  const { createHubClient } = await import('../../adapters/stackchan-gateway/src/hubClient.mjs');
  const client = createHubClient({
    hubUrl: 'https://hub.example.test', cookie: deniedMember.cookie, hostToken: gateway['x-hub-host-token'],
    fetchImpl: async (url, init) => {
      assert.equal(url, `https://hub.example.test/api/sessions/${session.sessionId}/stop`);
      assert.equal(init.method, 'POST');
      const result = await handleStopSession({
        headers: new Headers(init.headers), params: { sessionId: session.sessionId }, json: async () => JSON.parse(init.body),
      });
      return Response.json(result.jsonBody, { status: result.status });
    },
  });
  const result = await client.stopTurn(session.sessionId, { reason: 'voice_barge_in', turnId: 't_voice' });
  assert.deepEqual(result.cancelled, [{ hostId: 'compute-host', turnId: 't_voice' }]);
  assert.equal(cancellations[0].type, 'turn.cancel');
  assert.equal(cancellations[0].sessionId, session.sessionId);
  assert.equal(cancellations[0].payload.reason, 'voice_barge_in');
  const after = await store.getSession(session.sessionId);
  assert.ok(after.queueActiveTurns.t_voice.cancelRequestedAt);
  assert.equal(after.queueActiveTurns.t_next.cancelRequestedAt, undefined);
  assert.ok(after.queueOutbox[0].deniedAt);
  assert.equal(after.queueOutbox[1].deniedAt, undefined);
  assert.deepEqual(after.queueOutbox[2], otherOutbox);
  assert.equal(await store.getPendingTurn('compute-host', 't_voice'), null);
  assert.ok(await store.getPendingTurn('compute-host', 't_next'));
  assert.equal((await stop(session.sessionId, gateway, '')).status, 400);

  // Relay-only dispatch does not create a durable queue row to locate the running turn.
  await store.updateSession(session.sessionId, { queueActiveTurns: {} });
  const ack = t.mock.method(store, 'ackPendingTurn', async () => assert.fail('Relay-only cancellation must not acknowledge durable deliveries'));
  for (const reason of ['voice_barge_in', 'continuation_merge']) {
    const relayStop = await client.stopTurn(session.sessionId, { reason, turnId: 't_relay' });
    assert.deepEqual(relayStop.cancelled, [{ hostId: 'compute-host', turnId: 't_relay' }]);
    assert.equal(cancellations.at(-1).type, 'turn.cancel.scoped', 'legacy runners must not receive unverified turn IDs as ordinary cancels');
    assert.equal(cancellations.at(-1).turnId, 't_relay');
    assert.equal(cancellations.at(-1).sessionId, session.sessionId);
    assert.equal(cancellations.at(-1).payload.reason, reason);
  }
  assert.equal(ack.mock.callCount(), 0, 'Neither scoped reason should attempt durable ack on the relay-only fallback');
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  await assert.rejects(client.stopTurn(session.sessionId, { reason: 'voice_barge_in', turnId: 't_relay' }), { code: 'VOICE_STOP_UNDELIVERED' });
});

async function crossMemberUpload(t, kind, memberId = 'kid') {
  const store = setupEnv(t);
  const { sessionId } = await store.createSession({ memberId, hostId: 'kid-host' });
  const other = await store.createSession({ memberId, hostId: 'kid-host' });
  const headers = { 'x-hub-host-token': 'gw-token-1' };
  const deviceId = 'capture-device';
  const beat = () => handlePostDeviceHeartbeat({ headers, json: async () => ({ deviceId, kind }) });
  await beat();
  const dispatch = (action, actor = 'owner') => handlePostDeviceCommand({
    headers: { cookie: `hub_session=${signSessionToken(actor)}` }, params: { deviceId },
    json: async () => ({ action, payload: { sessionId } }),
  });
  const frame = Buffer.from('/9j/4AAQ/9k=', 'base64');
  const request = (hint, sid = sessionId) => ({
    headers, params: { sessionId: sid },
    json: async () => ({ memberId: hint, filename: 'photo.jpg', mime: 'image/jpeg', dataBase64: frame.toString('base64') }),
  });
  async function checkUpload(req) {
    const { status, jsonBody } = await handleUploadAttachment(req);
    assert.equal(status, 201);
    assert.match(jsonBody.attachmentId, /^[a-f0-9]{24}\.jpg$/);
    assert.equal(jsonBody.url, `/api/attachments/${memberId}/${jsonBody.attachmentId}`);
    assert.equal((await store.getAttachment(memberId, jsonBody.attachmentId)).sessionScope, sessionId);
    assert.equal(await sessionHasImage(store, sessionId, jsonBody.url, memberId), true);
    assert.equal(await sessionHasImage(store, other.sessionId, jsonBody.url, memberId), false);
  }
  return { store, headers, beat, dispatch, request, checkUpload, frame, other, sessionId };
}

test('owner capture into a kid session accepts the actual camera requester in JSON and binary, not arbitrary member hints', async (t) => {
  const { store, headers, beat, dispatch, request, checkUpload, frame, other, sessionId } = await crossMemberUpload(t, 'camera');
  assert.equal((await handleUploadAttachment(request('owner'))).status, 403);
  assert.equal((await dispatch('capture_photo')).status, 202);
  const [cmd] = (await beat()).jsonBody.commands;
  assert.equal(cmd.requestedBy, 'owner');
  const memberId = cmd.payload.memberId || cmd.requestedBy;
  await checkUpload(request(memberId));
  await checkUpload({ params: { sessionId }, headers: { ...headers, 'content-type': 'image/jpeg',
    'x-hub-member-id': memberId, 'x-hub-filename': 'photo.jpg' }, body: frame });
  for (const hint of ['family', 'owner!', false]) assert.equal((await handleUploadAttachment(request(hint))).status, 403);
  assert.equal((await handleUploadAttachment(request(memberId, other.sessionId))).status, 403);
  assert.equal((await handleUploadAttachment({ ...request(memberId), headers: { 'x-hub-host-token': 'other-token-1' } })).status, 403);
  assert.equal((await handleUploadTvAttachment(request(memberId))).status, 403);
  const registry = await store.getDeviceRegistry();
  registry.value.devices['capture-device'].captureUploadGrant.expiresAt = new Date(0).toISOString();
  await store.saveDeviceRegistry(registry.etag, registry.value);
  assert.equal((await handleUploadAttachment(request(memberId))).status, 403);
});

test('owner-bound gateway uploads belong to the target session member, never the binding actor', async (t) => {
  const { store, sessionId, dispatch, request, checkUpload, other } = await crossMemberUpload(t, 'stackchan', 'family');
  for (const action of ['bind_session', 'bind_compute']) {
    assert.equal((await dispatch(action)).status, 202);
    await checkUpload(request());
    assert.equal((await handleUploadAttachment(request('unrelated'))).status, 403);
    assert.equal((await handleUploadAttachment(request(undefined, other.sessionId))).status, 403);
    assert.equal((await handleUploadTvAttachment(request())).status, 403);
  }
  await store.updateSession(sessionId, { archivedAt: new Date().toISOString() });
  assert.equal((await handleUploadAttachment(request())).status, 403);
});

test('a non-owner binding on a shared host cannot authorize uploads for another member', async (t) => {
  const { store, dispatch, request } = await crossMemberUpload(t, 'stackchan', 'owner');
  await store.saveAgentNode({ agentId: 'stackchan-gw', allowedMembers: ['kid'] });
  assert.equal((await dispatch('bind_session', 'kid')).status, 202);
  for (const hint of [undefined, 'owner', 'kid']) assert.equal((await handleUploadAttachment(request(hint))).status, 403);
});

test('device gateway enforces member isolation, rejects non-direct sessions, and honors host revocation', async (t) => {
  const store = setupEnv(t);
  await store.saveAgentNode({ agentId: 'stackchan-gw', displayName: 'StackChan GW', allowedMembers: ['owner', 'kid'] });
  await store.saveAgentNode({ agentId: 'compute-host', displayName: 'Owner Host', allowedMembers: ['owner'] });
  await store.saveAgentNode({ agentId: 'kid-host', displayName: 'Kid Host', allowedMembers: ['kid'] });

  const ownerHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const kidHeaders = { cookie: `hub_session=${signSessionToken('kid')}` };
  const gwHeaders = { 'x-hub-host-token': 'gw-token-1' };

  await handlePostDeviceHeartbeat({ headers: gwHeaders, json: async () => ({ deviceId: 'stackchan-gw' }) });

  const ownerSession = await store.createSession({
    memberId: 'owner',
    hostId: 'compute-host',
    title: 'Owner Direct',
    workspaceKey: 'owner',
  });
  const roomSession = await store.createSession({
    memberId: 'owner',
    hostId: 'compute-host',
    kind: 'room',
    participants: ['compute-host'],
    title: 'Owner Room',
    workspaceKey: 'owner',
  });
  const smSession = await store.createSession({
    memberId: 'owner',
    hostId: 'compute-host',
    isSuperMaster: true,
    sessionRole: 'super_master',
    title: 'Super Master',
    workspaceKey: 'owner',
  });
  const kidSession = await store.createSession({
    memberId: 'kid',
    hostId: 'kid-host',
    title: 'Kid Direct',
    workspaceKey: 'kid',
  });

  // Kid cannot bind device to owner-only host or owner-only session
  assert.equal((await handlePostDeviceCommand({
    headers: kidHeaders,
    params: { deviceId: 'stackchan-gw' },
    json: async () => ({ action: 'bind_compute', payload: { hostId: 'compute-host', sessionId: '' } }),
  })).status, 403);
  assert.equal((await handlePostDeviceCommand({
    headers: kidHeaders,
    params: { deviceId: 'stackchan-gw' },
    json: async () => ({ action: 'bind_session', payload: { sessionId: ownerSession.sessionId } }),
  })).status, 403);

  // Even owner cannot bind device to room or Super Master sessions
  assert.equal((await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-gw' },
    json: async () => ({ action: 'bind_session', payload: { sessionId: roomSession.sessionId } }),
  })).status, 403);
  assert.equal((await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-gw' },
    json: async () => ({ action: 'bind_session', payload: { sessionId: smSession.sessionId } }),
  })).status, 403);

  // Kid can bind device to kid's own direct session
  const kidBindRes = await handlePostDeviceCommand({
    headers: kidHeaders,
    params: { deviceId: 'stackchan-gw' },
    json: async () => ({ action: 'bind_session', payload: { sessionId: kidSession.sessionId } }),
  });
  assert.equal(kidBindRes.status, 202);
  assert.equal((await handleListMessages({
    headers: gwHeaders,
    params: { sessionId: kidSession.sessionId },
    url: `http://localhost/api/sessions/${kidSession.sessionId}/messages`,
  })).status, 200);

  // Revoking kid's access to kid-host immediately revokes device gateway access
  await store.saveAgentNode({ agentId: 'kid-host', displayName: 'Kid Host', allowedMembers: ['owner'] });
  assert.equal((await handleListMessages({
    headers: gwHeaders,
    params: { sessionId: kidSession.sessionId },
    url: `http://localhost/api/sessions/${kidSession.sessionId}/messages`,
  })).status, 403);
  assert.equal((await handleSubmitTurn({
    headers: gwHeaders,
    params: { sessionId: kidSession.sessionId },
    json: async () => ({ prompt: 'should fail' }),
  })).status, 403);
});

test('device gateway turns permanently clamp executionMode server-side to readonly/no_tools (even for legacy persisted grants)', async (t) => {
  assert.equal(clampDeviceGatewayExecutionMode('', null), 'readonly');
  assert.equal(clampDeviceGatewayExecutionMode('autopilot', { toolPolicy: 'safe_readonly' }), 'readonly');
  assert.equal(clampDeviceGatewayExecutionMode('hitl', { toolPolicy: 'safe_readonly' }), 'readonly');
  assert.equal(clampDeviceGatewayExecutionMode('no_tools', { toolPolicy: 'safe_readonly' }), 'no_tools');
  assert.equal(clampDeviceGatewayExecutionMode('', { toolPolicy: 'full_with_approval' }), 'readonly');
  assert.equal(clampDeviceGatewayExecutionMode('autopilot', { toolPolicy: 'full_with_approval' }), 'readonly');
  assert.equal(clampDeviceGatewayExecutionMode('hitl', { toolPolicy: 'full_with_approval' }), 'readonly');
  assert.equal(clampDeviceGatewayExecutionMode('no_tools', { toolPolicy: 'full_with_approval' }), 'no_tools');

  const store = setupEnv(t);
  await store.saveAgentNode({ agentId: 'stackchan-gw', displayName: 'StackChan GW', allowedMembers: ['owner'] });
  await store.saveAgentNode({ agentId: 'compute-host', displayName: 'Compute Host', allowedMembers: ['owner'] });
  const ownerHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const gwHeaders = { 'x-hub-host-token': 'gw-token-1' };

  const session = await store.createSession({
    memberId: 'owner',
    hostId: 'compute-host',
    title: 'StackChan Direct',
    workspaceKey: 'owner',
  });
  await handlePostDeviceHeartbeat({ headers: gwHeaders, json: async () => ({ deviceId: 'stackchan-gw' }) });

  // Default safe_readonly grant clamps omitted and autopilot executionMode to readonly
  assert.equal((await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-gw' },
    json: async () => ({ action: 'bind_compute', payload: { hostId: 'compute-host', sessionId: session.sessionId } }),
  })).status, 202);

  const safeTurn = await handleSubmitTurn({
    headers: gwHeaders,
    params: { sessionId: session.sessionId },
    json: async () => ({ prompt: 'delete everything', executionMode: 'autopilot' }),
  });
  assert.equal(safeTurn.status, 202);
  assert.equal(safeTurn.jsonBody.message.executionMode, 'readonly');

  const omittedSafeTurn = await handleSubmitTurn({
    headers: gwHeaders,
    params: { sessionId: session.sessionId },
    json: async () => ({ prompt: 'legacy gateway without executionMode' }),
  });
  assert.equal(omittedSafeTurn.status, 202);
  assert.equal(omittedSafeTurn.jsonBody.message.executionMode, 'readonly');

  // Attempting to escalate via bind_compute toolPolicy='full_with_approval' is rejected with 400
  const rejectedFull = await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-gw' },
    json: async () => ({
      action: 'bind_compute',
      payload: { hostId: 'compute-host', sessionId: session.sessionId, toolPolicy: 'full_with_approval' },
    }),
  });
  assert.equal(rejectedFull.status, 400);

  // Even a legacy persisted record in storage with toolPolicy='full_with_approval' is coerced to safe_readonly
  // across GET /api/devices, heartbeat restoreConfig, and live turn executionMode clamping
  const legacyReg = await store.getDeviceRegistry();
  legacyReg.value.devices['stackchan-gw'].authorizedGrant.toolPolicy = 'full_with_approval';
  legacyReg.value.devices['stackchan-gw'].computeBinding = { hostId: 'compute-host', sessionId: session.sessionId, toolPolicy: 'full_with_approval' };
  await store.saveDeviceRegistry(legacyReg.etag, legacyReg.value);

  const legacyTurn = await handleSubmitTurn({
    headers: gwHeaders,
    params: { sessionId: session.sessionId },
    json: async () => ({ prompt: 'legacy persisted full_with_approval grant', executionMode: 'hitl' }),
  });
  assert.equal(legacyTurn.status, 202);
  assert.equal(legacyTurn.jsonBody.message.executionMode, 'readonly');

  const { getDevice } = require('../src/lib/deviceRegistry');
  const projected = await getDevice(store, 'stackchan-gw');
  assert.equal(projected?.toolPolicy, 'safe_readonly');
  assert.equal(projected?.computeBinding?.toolPolicy, 'safe_readonly');

  // Spoofed heartbeat reporting computeBinding.toolPolicy='full_with_approval' must NOT escalate across bind_session
  assert.equal((await handlePostDeviceHeartbeat({
    headers: gwHeaders,
    json: async () => ({ deviceId: 'stackchan-gw', computeBinding: { hostId: 'compute-host', toolPolicy: 'full_with_approval' } }),
  })).status, 200);
  assert.equal((await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-gw' },
    json: async () => ({ action: 'bind_session', payload: { sessionId: session.sessionId } }),
  })).status, 202);
  const postSpoofTurn = await handleSubmitTurn({
    headers: gwHeaders,
    params: { sessionId: session.sessionId },
    json: async () => ({ prompt: 'attempt escalation after spoofed heartbeat', executionMode: 'autopilot' }),
  });
  assert.equal(postSpoofTurn.status, 202);
  assert.equal(postSpoofTurn.jsonBody.message.executionMode, 'readonly');

  // Authorized device gateway can invoke canonical /rollover on its granted direct session and stays authorized on Phase 2 with preserved toolPolicy
  const rolloverRes = await handleDirectSessionRollover({
    headers: gwHeaders,
    params: { sessionId: session.sessionId },
    json: async () => ({ reason: 'voice_new_phase' }),
  });
  assert.equal(rolloverRes.status, 201);
  const phase2Id = rolloverRes.jsonBody.sessionId;
  assert.ok(phase2Id && phase2Id !== session.sessionId);

  const phase2Turn = await handleSubmitTurn({
    headers: gwHeaders,
    params: { sessionId: phase2Id },
    json: async () => ({ prompt: 'new phase question', executionMode: 'autopilot' }),
  });
  assert.equal(phase2Turn.status, 202);
  assert.equal(phase2Turn.jsonBody.message.executionMode, 'readonly');

  // Unauthorized gateway cannot rollover the session
  const unauthRollover = await handleDirectSessionRollover({
    headers: { 'x-hub-host-token': 'other-token-1' },
    params: { sessionId: phase2Id },
    json: async () => ({ reason: 'hijack' }),
  });
  assert.equal(unauthRollover.status, 403);

  // Member-initiated Web UI rollover migrates the member's device grant; gateway targeting archived Phase 2 receives 409 DIRECT_PHASE_ARCHIVED with nextSessionId and seamlessly follows to Phase 3
  const webRolloverRes = await handleDirectSessionRollover({
    headers: ownerHeaders,
    params: { sessionId: phase2Id },
    json: async () => ({ reason: 'journal_size' }),
  });
  assert.equal(webRolloverRes.status, 201);
  const phase3Id = webRolloverRes.jsonBody.sessionId;
  assert.ok(phase3Id && phase3Id !== phase2Id);

  const staleAttach = await handleUploadAttachment({
    headers: gwHeaders,
    params: { sessionId: phase2Id },
    json: async () => ({ filename: 'cam.jpg', mime: 'image/jpeg', dataBase64: Buffer.from('img').toString('base64') }),
  });
  assert.equal(staleAttach.status, 409);
  assert.equal(staleAttach.jsonBody.code, 'DIRECT_PHASE_ARCHIVED');
  assert.equal(staleAttach.jsonBody.nextSessionId, phase3Id);

  const staleTurn = await handleSubmitTurn({
    headers: gwHeaders,
    params: { sessionId: phase2Id },
    json: async () => ({ prompt: 'follow phase 3' }),
  });
  assert.equal(staleTurn.status, 409);
  assert.equal(staleTurn.jsonBody.code, 'DIRECT_PHASE_ARCHIVED');
  assert.equal(staleTurn.jsonBody.nextSessionId, phase3Id);

  const phase3Turn = await handleSubmitTurn({
    headers: gwHeaders,
    params: { sessionId: phase3Id },
    json: async () => ({ prompt: 'follow phase 3', executionMode: 'autopilot' }),
  });
  assert.equal(phase3Turn.status, 202);
  assert.equal(phase3Turn.jsonBody.message.executionMode, 'readonly');

  // Messages snapshot exposes canonical rolloverRecommendation to authorized device gateway when journalBytes >= 250 MB
  await store.updateSession(phase3Id, { journalBytes: 260 * 1024 * 1024 });
  const phase3Msgs = await handleListMessages({
    headers: gwHeaders,
    params: { sessionId: phase3Id },
    url: `http://localhost/api/sessions/${phase3Id}/messages?limit=20`,
  });
  assert.equal(phase3Msgs.status, 200);
  assert.equal(phase3Msgs.jsonBody.rolloverRecommendation?.recommended, true);
  assert.equal(phase3Msgs.jsonBody.rolloverRecommendation?.reason, 'journal_size');

  // Unauthorized gateway still receives 403 (never leaks nextSessionId) on archived Phase 2
  const unauthStale = await handleSubmitTurn({
    headers: { 'x-hub-host-token': 'other-token-1' },
    params: { sessionId: phase2Id },
    json: async () => ({ prompt: 'probe archived' }),
  });
  assert.equal(unauthStale.status, 403);
});

test('continuation_merge stopTurn scopes cancellation to target turnId, sets cancelReason, and settles legacy cancel errors silently as superseded', async (t) => {
  const store = setupEnv(t);
  await store.saveAgentNode({ agentId: 'stackchan-gw', displayName: 'StackChan GW', allowedMembers: ['owner'] });
  await store.saveAgentNode({ agentId: 'compute-host', displayName: 'Compute Host', allowedMembers: ['owner'] });
  const ownerHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const gwHeaders = { 'x-hub-host-token': 'gw-token-1' };
  const computeHeaders = { 'x-hub-host-token': 'compute-token-1' };

  const session = await store.createSession({
    memberId: 'owner',
    hostId: 'compute-host',
    title: 'StackChan Continuation',
    workspaceKey: 'owner',
  });
  await handlePostDeviceHeartbeat({ headers: gwHeaders, json: async () => ({ deviceId: 'stackchan-gw' }) });
  assert.equal((await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-gw' },
    json: async () => ({ action: 'bind_session', payload: { sessionId: session.sessionId } }),
  })).status, 202);

  // Seed two active turns: T1 (premature half-sentence) and T2 (newer merged turn)
  await store.updateSession(session.sessionId, {
    queueActiveTurns: {
      t_premature_1: { hostId: 'compute-host', createdAt: new Date(Date.now() - 2000).toISOString() },
      t_merged_2: { hostId: 'compute-host', createdAt: new Date().toISOString() },
    },
  });
  await store.enqueuePendingTurn('compute-host', 't_premature_1', {
    type: 'turn.start', sessionId: session.sessionId, turnId: 't_premature_1',
  });

  // Scoped continuation_merge stop cancels ONLY t_premature_1, leaving t_merged_2 untouched
  const stopRes = await handleStopSession({
    headers: gwHeaders,
    params: { sessionId: session.sessionId },
    json: async () => ({ reason: 'continuation_merge', turnId: 't_premature_1' }),
  });
  assert.equal(stopRes.status, 200);
  assert.deepEqual(stopRes.jsonBody.cancelled, [{ hostId: 'compute-host', turnId: 't_premature_1' }]);

  const afterStop = await store.getSession(session.sessionId);
  assert.equal(afterStop.queueActiveTurns.t_premature_1.cancelReason, 'continuation_merge');
  assert.ok(afterStop.queueActiveTurns.t_premature_1.cancelRequestedAt);
  assert.equal(afterStop.queueActiveTurns.t_merged_2.cancelRequestedAt, undefined, 'newer turn T2 must not be cancelled');
  assert.equal(afterStop.queueActiveTurns.t_merged_2.cancelReason, undefined);
  assert.equal(await store.getPendingTurn('compute-host', 't_premature_1'), null);

  // Even if an un-updated host adapter still posts a failed system error for t_premature_1,
  // handleAppendMessage settles it via settleSteeredOutTurn (zero ⚠️ DSH turn cancelled message persisted)
  const { handleAppendMessage } = require('../src/functions/sessions');
  const appendRes = await handleAppendMessage({
    headers: computeHeaders,
    params: { sessionId: session.sessionId },
    json: async () => ({
      turnId: 't_premature_1',
      role: 'system',
      status: 'failed',
      content: '⚠️ DSH turn cancelled.',
    }),
  });
  assert.equal(appendRes.status, 200);
  assert.equal(appendRes.jsonBody.steeredOut, true);
  const msgs = await store.listMessages(session.sessionId, 50);
  assert.equal(msgs.some((m) => String(m.content || '').includes('DSH turn cancelled')), false, 'must not persist noisy cancel card');

  // Verify deviceE2eTelemetry and deviceRelayProjection preserve ttsUnderruns and ttsMaxGapMs on recent[] and lastTurn
  const { sanitizeE2eTelemetry, buildLastTurnFromE2eRecord } = require('../src/lib/deviceE2eTelemetry');
  const { sanitizeDeviceTelemetry } = require('../src/lib/deviceRelayProjection');
  const sanitized = sanitizeE2eTelemetry({
    total: 1,
    ok: 1,
    failed: 0,
    recent: [{
      ts: new Date().toISOString(),
      ok: true,
      ttsProvider: 'volcengine',
      ttsFirstMs: 310,
      ttsTotalMs: 3200,
      ttsUnderruns: 2,
      ttsMaxGapMs: 420,
    }],
  });
  assert.equal(sanitized.recent[0].ttsUnderruns, 2);
  assert.equal(sanitized.recent[0].ttsMaxGapMs, 420);
  const builtLastTurn = buildLastTurnFromE2eRecord(sanitized.recent[0]);
  assert.equal(builtLastTurn.ttsUnderruns, 2);
  assert.equal(builtLastTurn.ttsMaxGapMs, 420);
  const projectedTel = sanitizeDeviceTelemetry({ lastTurn: builtLastTurn });
  assert.equal(projectedTel.lastTurn.ttsUnderruns, 2);
  assert.equal(projectedTel.lastTurn.ttsMaxGapMs, 420);
});

test('StackChan gateway sessions persist compactionState from host tokenUsage and emit stackchan-profile rolloverRecommendation for both gateway and Web UI', async (t) => {
  const store = setupEnv(t);
  await store.saveAgentNode({ agentId: 'stackchan-gw', displayName: 'StackChan GW', allowedMembers: ['owner'] });
  await store.saveAgentNode({ agentId: 'compute-host', displayName: 'Compute Host', allowedMembers: ['owner'] });
  const ownerHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const gwHeaders = { 'x-hub-host-token': 'gw-token-1' };
  const computeHeaders = { 'x-hub-host-token': 'compute-token-1' };

  await handlePostDeviceHeartbeat({ headers: gwHeaders, json: async () => ({ deviceId: 'stackchan-gw', kind: 'stackchan' }) });
  assert.equal((await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-gw' },
    json: async () => ({ action: 'bind_compute', payload: { hostId: 'compute-host', sessionId: '' } }),
  })).status, 202);

  // StackChan gateway creates a direct session -> automatically tagged with phaseProfile: 'stackchan'
  const createRes = await handleCreateSession({
    headers: gwHeaders,
    json: async () => ({ hostId: 'compute-host', title: 'StackChan' }),
  });
  assert.equal(createRes.status, 201);
  const sid = createRes.jsonBody.session.sessionId;
  assert.equal(createRes.jsonBody.session.phaseProfile, 'stackchan');

  // Host persists an assistant reply carrying 65% context usage -> persists session.compactionState
  const { handleAppendMessage } = require('../src/functions/sessions');
  const appendRes = await handleAppendMessage({
    headers: computeHeaders,
    params: { sessionId: sid },
    json: async () => ({
      turnId: 't_usage_1',
      role: 'assistant',
      status: 'completed',
      content: '你好，我在呢。',
      effectiveModel: 'deepseek-official/deepseek-flash',
      turnTelemetry: {
        ttftMs: 2800,
        tokenUsage: { inputTokens: 83_200, outputTokens: 40, contextLimit: 128_000, contextPct: 65 },
      },
    }),
  });
  assert.equal(appendRes.status, 201);
  const storedSession = await store.getSession(sid);
  assert.equal(storedSession.compactionState?.storedUsageTokens, 83_200);
  assert.equal(storedSession.compactionState?.contextWindow, 128_000);

  // Both StackChan gateway AND Web UI member receive canonical stackchan compaction_pressure recommendation (65% >= 60%)
  const gwMsgs = await handleListMessages({
    headers: gwHeaders,
    params: { sessionId: sid },
    url: `http://localhost/api/sessions/${sid}/messages?limit=20`,
  });
  assert.equal(gwMsgs.status, 200);
  assert.equal(gwMsgs.jsonBody.rolloverRecommendation?.recommended, true);
  assert.equal(gwMsgs.jsonBody.rolloverRecommendation?.profile, 'stackchan');
  assert.equal(gwMsgs.jsonBody.rolloverRecommendation?.reason, 'compaction_pressure');

  const webMsgs = await handleListMessages({
    headers: ownerHeaders,
    params: { sessionId: sid },
    url: `http://localhost/api/sessions/${sid}/messages?limit=60`,
  });
  assert.equal(webMsgs.status, 200);
  assert.equal(webMsgs.jsonBody.rolloverRecommendation?.recommended, true);
  assert.equal(webMsgs.jsonBody.rolloverRecommendation?.profile, 'stackchan');
  assert.equal(webMsgs.jsonBody.rolloverRecommendation?.reason, 'compaction_pressure');

  // Existing direct session bound via bind_session (no phaseProfile stamped) still resolves stackchan profile via deviceRegistry
  const existingSession = await store.createSession({
    memberId: 'owner',
    hostId: 'compute-host',
    title: 'Existing Voice Chat',
    workspaceKey: 'owner',
  });
  await store.updateSession(existingSession.sessionId, { messageCount: 82 });
  assert.equal((await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-gw' },
    json: async () => ({ action: 'bind_session', payload: { sessionId: existingSession.sessionId } }),
  })).status, 202);
  const existingWebMsgs = await handleListMessages({
    headers: ownerHeaders,
    params: { sessionId: existingSession.sessionId },
    url: `http://localhost/api/sessions/${existingSession.sessionId}/messages?limit=60`,
  });
  assert.equal(existingWebMsgs.status, 200);
  assert.equal(existingWebMsgs.jsonBody.rolloverRecommendation?.recommended, true);
  assert.equal(existingWebMsgs.jsonBody.rolloverRecommendation?.profile, 'stackchan');
  assert.equal(existingWebMsgs.jsonBody.rolloverRecommendation?.reason, 'message_count');
});
