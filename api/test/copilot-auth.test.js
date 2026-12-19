'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const load = Module._load;
Module._load = function (name, ...args) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return load.call(this, name, ...args);
};

const { signSessionToken } = require('../src/lib/auth');
const { AzureStorageStore, MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { EVENT_TYPES } = require('../src/lib/protocol');
const { normalizeControlPlaneTelemetry } = require('../src/lib/superMaster');
const handlers = require('../src/functions/copilotAuth');
const { handleAppendMessage } = require('../src/functions/sessions');
const { handleAdminListAgents, handleHostHeartbeat, handleListHosts } = require('../src/functions/hosts');
const { handleSuperMasterDirectory } = require('../src/functions/superMaster');

function setup(t) {
  process.env.HUB_SESSION_SECRET = 'copilot-auth-test-secret-123456789';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    { memberId: 'owner2', role: 'owner', allowedHosts: ['*'] },
    { memberId: 'family', role: 'family', allowedHosts: ['*'] },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ pc: 'host-token', dsh: 'dsh-token' });
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://unit.test;AccessKey=dummy-test-key';
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, options) => {
    sent.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: true, status: 202 };
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  });
  const store = new MemoryStore();
  resetStoreForTest(store);
  return { store, sent };
}

function memberReq(body = {}, memberId = 'owner', params = {}) {
  return {
    params,
    headers: new Map(memberId ? [['cookie', `hub_session=${signSessionToken(memberId, process.env)}`]] : []),
    json: async () => body,
  };
}

function hostReq(body = {}, hostId = 'pc', params = {}) {
  return {
    params: { hostId, ...params },
    headers: new Map([
      ['x-hub-host-id', hostId],
      ['authorization', `Bearer ${hostId === 'pc' ? 'host-token' : 'dsh-token'}`],
    ]),
    json: async () => body,
  };
}

test('Copilot quota is bounded, owner-only, excluded from the directory and clearable in both stores', async (t) => {
  const { store } = setup(t);
  const fetchedAt = '2026-12-17T00:00:00.000Z';
  const resetDate = '2027-01-01T00:00:00.000Z';
  const dirtyQuota = { fetchedAt, login: 'SECRET', quotaSnapshots: {
    premium_interactions: {
      isUnlimitedEntitlement: false, remainingPercentage: 20, entitlementRequests: 100,
      usedRequests: 80, resetDate, overageAllowedWithExhaustedQuota: true,
      usageAllowedWithExhaustedQuota: false, secret: { token: 'SECRET' },
    },
    chat: { remainingPercentage: 101, entitlementRequests: -2, usedRequests: 1e99, resetDate: '2026-02-30', isUnlimitedEntitlement: 'true' },
    completions: { isUnlimitedEntitlement: true, entitlementRequests: -1 },
    SECRET: { remainingPercentage: 1 },
  } };
  const expected = { fetchedAt, quotaSnapshots: {
    premium_interactions: {
      isUnlimitedEntitlement: false, remainingPercentage: 20, entitlementRequests: 100,
      usedRequests: 80, resetDate, overageAllowedWithExhaustedQuota: true,
      usageAllowedWithExhaustedQuota: false,
    },
    completions: { isUnlimitedEntitlement: true, entitlementRequests: -1 },
  } };
  await store.saveAgentNode({ agentId: 'pc', adapterType: 'copilot-cli', allowedMembers: ['*'] });
  assert.equal((await handleHostHeartbeat(hostReq({ adapterType: 'copilot-cli', copilotQuota: dirtyQuota }))).status, 200);
  assert.equal((await handleHostHeartbeat(hostReq({ adapterType: 'dsh', copilotQuota: dirtyQuota }, 'dsh'))).status, 200);
  assert.deepEqual((await store.getHost('pc')).copilotQuota, expected);
  assert.equal((await store.getHost('dsh')).copilotQuota, undefined);
  const ownerHosts = (await handleListHosts(memberReq())).jsonBody.hosts;
  assert.deepEqual(ownerHosts.find((host) => host.hostId === 'pc').copilotQuota, expected);
  assert.ok((await handleListHosts(memberReq({}, 'family'))).jsonBody.hosts.every((host) => !Object.hasOwn(host, 'copilotQuota')));
  const managed = await handleAdminListAgents(memberReq());
  assert.deepEqual(managed.jsonBody.agents.find((host) => host.hostId === 'pc').copilotQuota, expected);
  assert.equal((await handleAdminListAgents(memberReq({}, 'family'))).status, 403);
  const directory = await handleSuperMasterDirectory(memberReq());
  assert.equal(directory.status, 200);
  assert.doesNotMatch(JSON.stringify(directory.jsonBody), /copilotQuota|SECRET/);

  const azure = Object.assign(Object.create(AzureStorageStore.prototype), { _ensureInit: async () => {} });
  let entity;
  azure.hostsTable = {
    getEntity: async () => { if (!entity) throw { statusCode: 404 }; return structuredClone(entity); },
    upsertEntity: async (value) => { entity = structuredClone(value); },
  };
  await azure.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli', copilotQuota: dirtyQuota });
  assert.doesNotMatch(JSON.stringify(entity), /SECRET/);
  for (const hostStore of [store, azure]) {
    assert.deepEqual((await hostStore.getHost('pc')).copilotQuota, expected);
    await hostStore.upsertHost({ hostId: 'pc' });
    assert.deepEqual((await hostStore.getHost('pc')).copilotQuota, expected);
  }
  await azure.upsertHost({ hostId: 'pc', copilotQuota: null });
  assert.equal((await azure.getHost('pc')).copilotQuota, undefined);
  assert.equal((await handleHostHeartbeat(hostReq({ adapterType: 'copilot-cli', copilotQuota: null }))).status, 200);
  assert.equal((await store.getHost('pc')).copilotQuota, undefined);
});

test('copilotAuth login enforces owner role, adapter capability, single active op and full device-code lifecycle', async (t) => {
  const { store, sent } = setup(t);
  await store.upsertHost({
    hostId: 'pc',
    adapterType: 'copilot-cli',
    controlPlane: normalizeControlPlaneTelemetry({
      runtimeMode: 'http-release',
      autoUpdateEnabled: true,
      copilotAuthDeviceLogin: true,
    }),
  });
  await store.upsertHost({ hostId: 'dsh', adapterType: 'dsh' });
  await store.createSession({ sessionId: 'sess-1', hostId: 'pc', memberId: 'owner' });

  // Unauthenticated and non-owner rejected across login, poll, and cancel endpoints.
  assert.equal((await handlers.handleCopilotLogin(memberReq({}, '', { hostId: 'pc' }))).status, 401);
  assert.equal((await handlers.handleCopilotLogin(memberReq({}, 'family', { hostId: 'pc' }))).status, 403);
  assert.equal((await handlers.handleGetCopilotOperation(memberReq({}, '', { opId: '00000000-0000-0000-0000-000000000000' }))).status, 401);
  assert.equal((await handlers.handleGetCopilotOperation(memberReq({}, 'family', { opId: '00000000-0000-0000-0000-000000000000' }))).status, 403);
  assert.equal((await handlers.handleCancelCopilotOperation(memberReq({}, '', { hostId: 'pc', opId: '00000000-0000-0000-0000-000000000000' }))).status, 401);
  assert.equal((await handlers.handleCancelCopilotOperation(memberReq({}, 'family', { hostId: 'pc', opId: '00000000-0000-0000-0000-000000000000' }))).status, 403);

  // DSH adapter rejected with unsupported_adapter.
  const dshRes = await handlers.handleCopilotLogin(memberReq({}, 'owner', { hostId: 'dsh' }));
  assert.equal(dshRes.status, 409);
  assert.equal(dshRes.jsonBody.error, 'unsupported_adapter');

  // Older copilot-cli without copilotAuthDeviceLogin rejected with adapter_upgrade_required.
  await store.upsertHost({ hostId: 'old-pc', adapterType: 'copilot-cli', controlPlane: {} });
  const oldRes = await handlers.handleCopilotLogin(memberReq({}, 'owner', { hostId: 'old-pc' }));
  assert.equal(oldRes.status, 409);
  assert.equal(oldRes.jsonBody.error, 'adapter_upgrade_required');

  // Start device-code login on capable copilot-cli host.
  const started = await handlers.handleCopilotLogin(memberReq({ sessionId: 'sess-1' }, 'owner', { hostId: 'pc' }));
  assert.equal(started.status, 202);
  const { operationId } = started.jsonBody;
  assert.ok(operationId);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.type, EVENT_TYPES.COPILOT_AUTH_START);
  assert.equal(sent[0].body.payload.operationId, operationId);

  // Concurrent login returns 409 host_busy with activeOperation.
  const busy = await handlers.handleCopilotLogin(memberReq({ sessionId: 'sess-1' }, 'owner', { hostId: 'pc' }));
  assert.equal(busy.status, 409);
  assert.equal(busy.jsonBody.error, 'host_busy');
  assert.equal(busy.jsonBody.activeOperation.operationId, operationId);

  // Another owner cannot inspect or cancel the operation.
  assert.equal((await handlers.handleGetCopilotOperation(memberReq({}, 'owner2', { opId: operationId }))).status, 404);

  // Reject unsafe, non-canonical, or arbitrary external verification URIs and malformed userCodes from host.
  for (const uri of [
    'http://github.com/login/device',
    'https://evil.attacker.com/login/device',
    'https://a..b.ghe.com/login/device',
    'https://sub.sub.ghe.com/login/device',
    'https://github.com/foo/../login/device',
    'https://github.com/login/device?',
    'https://github.com/login/device#',
    'https://github.com:443/login/device',
    'https://@github.com/login/device',
  ]) {
    const badUri = await handlers.handleUpdateCopilotOperation(hostReq({
      status: 'code_ready',
      verificationUri: uri,
      userCode: 'ABCD-1234',
    }, 'pc', { opId: operationId }));
    assert.equal(badUri.status, 400, `must reject ${uri}`);
  }

  const badCode = await handlers.handleUpdateCopilotOperation(hostReq({
    status: 'code_ready',
    verificationUri: 'https://github.com/login/device',
    userCode: 'INVALID',
  }, 'pc', { opId: operationId }));
  assert.equal(badCode.status, 400);

  // Valid code_ready update canonicalizes uppercase single-label *.ghe.com host.
  const ready = await handlers.handleUpdateCopilotOperation(hostReq({
    status: 'code_ready',
    verificationUri: 'https://ACME.GHE.COM/login/device',
    userCode: 'ABCD-1234',
  }, 'pc', { opId: operationId }));
  assert.equal(ready.status, 200);
  const polled = await handlers.handleGetCopilotOperation(memberReq({}, 'owner', { opId: operationId }));
  assert.equal(polled.status, 200);
  assert.equal(polled.jsonBody.status, 'code_ready');
  assert.equal(polled.jsonBody.userCode, 'ABCD-1234');
  assert.equal(polled.jsonBody.verificationUri, 'https://acme.ghe.com/login/device');

  // Transition to succeeded locks terminal state.
  const done = await handlers.handleUpdateCopilotOperation(hostReq({ status: 'succeeded' }, 'pc', { opId: operationId }));
  assert.equal(done.status, 200);
  const afterTerminal = await handlers.handleUpdateCopilotOperation(hostReq({ status: 'failed', error: 'login_failed' }, 'pc', { opId: operationId }));
  assert.equal(afterTerminal.status, 409);

  // Room session matching uses getRoomHostIds (participants + participantConfigs).
  await store.createSession({
    sessionId: 'room-1',
    kind: 'room',
    memberId: 'owner',
    participants: ['dev-alias'],
    participantConfigs: { 'dev-alias': { hostId: 'pc', role: 'developer' } },
  });
  const roomStart = await handlers.handleCopilotLogin(memberReq({ sessionId: 'room-1' }, 'owner', { hostId: 'pc' }));
  assert.equal(roomStart.status, 202);
  const op2 = roomStart.jsonBody.operationId;

  // Early code_ready expiry persists timed_out and immediately frees the slot for retry.
  await handlers.handleUpdateCopilotOperation(hostReq({
    status: 'code_ready',
    verificationUri: 'https://github.com/login/device',
    userCode: 'WXYZ-9999',
    expiresAt: new Date(Date.now() + 30).toISOString(),
  }, 'pc', { opId: op2 }));
  await new Promise((r) => setTimeout(r, 50));
  const expiredPoll = await handlers.handleGetCopilotOperation(memberReq({}, 'owner', { opId: op2 }));
  assert.equal(expiredPoll.status, 200);
  assert.equal(expiredPoll.jsonBody.status, 'timed_out');

  // Cancel flow on a fresh operation dispatches COPILOT_AUTH_CANCEL.
  const started3 = await handlers.handleCopilotLogin(memberReq({ sessionId: 'sess-1' }, 'owner', { hostId: 'pc' }));
  assert.equal(started3.status, 202);
  const op3 = started3.jsonBody.operationId;
  const cancelled = await handlers.handleCancelCopilotOperation(memberReq({}, 'owner', { hostId: 'pc', opId: op3 }));
  assert.equal(cancelled.status, 202);
  assert.equal(sent.at(-1).body.type, EVENT_TYPES.COPILOT_AUTH_CANCEL);
  assert.equal(sent.at(-1).body.payload.operationId, op3);
});

test('handleAppendMessage persists allowlisted authRequired and senderHostId metadata on failed system messages', async (t) => {
  const { store } = setup(t);
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli' });
  await store.createSession({ sessionId: 'sess-auth', hostId: 'pc', memberId: 'owner' });

  const res = await handleAppendMessage(hostReq({
    turnId: 't_auth_1',
    role: 'system',
    status: 'failed',
    content: '⚠️ This session is not signed in.',
    authRequired: { kind: 'copilot', ignoredSecret: 'drop-me' },
  }, 'pc', { sessionId: 'sess-auth' }), { store });
  assert.equal(res.status, 201);
  assert.deepEqual(res.jsonBody.message.authRequired, { kind: 'copilot' });
  assert.equal(res.jsonBody.message.senderHostId, 'pc');

  const stored = await store.listMessages('sess-auth');
  assert.deepEqual(stored[0].authRequired, { kind: 'copilot' });
  assert.equal(stored[0].senderHostId, 'pc');

  const invalid = await handleAppendMessage(hostReq({
    turnId: 't_auth_2',
    role: 'system',
    status: 'failed',
    content: '⚠️ other failure',
    authRequired: { kind: 'invalid' },
  }, 'pc', { sessionId: 'sess-auth' }), { store });
  assert.equal(invalid.status, 201);
  assert.equal(invalid.jsonBody.message.authRequired, undefined);
});

test('Copilot terminal receipts taint only the assigned runtime and recover without changing heartbeat freshness', async (t) => {
  const { store } = setup(t);
  const heartbeat = (body = {}) => handleHostHeartbeat(hostReq({ adapterType: 'copilot-cli', ...body }));
  assert.equal((await heartbeat({ activeTurnsCount: 2 })).status, 200);
  const before = await store.getHost('pc');
  await store.createSession({ sessionId: 'session-auth', hostId: 'pc', memberId: 'owner' });
  const receipt = (turnId, role, status, content, extra) => handleAppendMessage(
    hostReq({ turnId, role, status, content, ...extra }, 'pc', { sessionId: 'session-auth' }), { store },
  );
  await receipt('github', 'system', 'failed', 'This session is not signed in.', { authRequired: { kind: 'github' } });
  assert.notEqual((await store.getHost('pc')).copilotAuthStatus, 'signed_out');
  assert.equal((await receipt('failed', 'system', 'failed', '⚠️ This session is not signed in.')).status, 201);
  const failed = await store.getHost('pc');
  assert.equal(failed.copilotAuthStatus, 'signed_out');
  assert.ok(Number.isFinite(Date.parse(failed.copilotAuthFailedAt)));
  assert.equal(failed.lastSeenAt, before.lastSeenAt);
  assert.equal(failed.activeTurnsCount, 2);

  await heartbeat({ copilotAuthStatus: 'unknown' });
  await heartbeat();
  const card = async () => (await handleSuperMasterDirectory(memberReq())).jsonBody.agents.find((host) => host.hostId === 'pc');
  assert.equal((await card()).online, true);
  assert.equal((await card()).copilotAuthStatus, 'signed_out');
  assert.equal((await card()).authDegraded, true);
  await receipt('still-failed', 'assistant', 'failed', 'Failed');
  assert.equal((await store.getHost('pc')).copilotAuthStatus, 'signed_out');
  await receipt('success', 'assistant', 'completed', 'Done');
  assert.equal((await card()).copilotAuthStatus, 'authenticated');
  assert.equal((await card()).authDegraded, false);
  assert.equal((await store.getHost('pc')).copilotAuthFailedAt, undefined);

  await heartbeat({ controlPlane: { copilotAuthStatus: 'signed_out' } });
  assert.equal((await card()).copilotAuthStatus, 'signed_out');
  store.agentNodes.set('pc', { agentId: 'pc', adapterType: 'copilot-cli', allowedMembers: ['*'], displayName: 'n'.repeat(16000) });
  const compact = await handleSuperMasterDirectory(memberReq());
  assert.equal(compact.status, 200);
  assert.equal(compact.jsonBody.agentCapabilitiesCompacted, true);
  assert.equal(compact.jsonBody.agents.find((host) => host.hostId === 'pc').copilotAuthStatus, 'signed_out');
  await heartbeat({ copilotAuthStatus: 'authenticated' });
  assert.equal((await card()).copilotAuthStatus, 'authenticated');
});

test('a failed auth observation cannot abort work-order and queue settlement', async (t) => {
  const { store } = setup(t);
  const sessionId = 'auth-storage-fault';
  const turnId = 'turn-auth-failure';
  const workOrderRoomId = 'room-auth-fault';
  const workOrderId = 'wo-auth-fault';
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli' });
  await store.createSession({ sessionId: workOrderRoomId, hostId: 'pc', memberId: 'owner' });
  await store.createSession({ sessionId, hostId: 'pc', memberId: 'owner', workOrderId, workOrderRoomId });
  await store.createWorkOrder(workOrderRoomId, {
    workOrderId, status: 'running', targetHostIds: ['pc'],
    nodes: { pc: { hostId: 'pc', execSessionId: sessionId, turnId, status: 'running' } },
  });
  await store.updateSession(sessionId, { queueActiveTurns: { [turnId]: { hostId: 'pc' } } });
  const authWrite = t.mock.method(store, 'upsertHost', async () => { throw new Error('private storage diagnostic'); });
  const warning = t.mock.method(console, 'warn', () => {});

  const result = await handleAppendMessage(hostReq({
    role: 'system', status: 'failed', turnId, content: 'This session is not signed in.',
  }, 'pc', { sessionId }), { store });
  assert.equal(result.status, 201);
  assert.equal(authWrite.mock.calls[0].arguments[1].authOnly, true);
  assert.equal((await store.listMessages(sessionId)).length, 1);
  assert.equal((await store.getWorkOrder(workOrderRoomId, workOrderId)).nodes.pc.status, 'failed');
  assert.equal((await store.getSession(sessionId)).queueActiveTurns?.[turnId], undefined);
  assert.match(JSON.stringify(warning.mock.calls.map(({ arguments: args }) => args)), /COPILOT_AUTH_OBSERVATION_FAILED/);
  assert.doesNotMatch(JSON.stringify(warning.mock.calls.map(({ arguments: args }) => args)), /private storage diagnostic/);
});

test('Copilot account inventory, host default, session override, and reply provenance copilotAccount work end to end', async (t) => {
  const { store } = setup(t);
  const { handleListHosts, handleAdminUpdateAgent } = require('../src/functions/hosts');
  const { handleUpdateSession } = require('../src/functions/sessions');
  const { resolveEffectiveCopilotAccount } = require('../src/lib/copilotQuota');
  const { buildMessageReasoningMeta } = require('../src/lib/superMasterReasoning');

  await store.saveAgentNode({
    agentId: 'pc', displayName: 'Home Copilot', adapterType: 'copilot-cli', allowedMembers: ['*'],
  });
  await handleHostHeartbeat(hostReq({
    adapterType: 'copilot-cli',
    copilotAccounts: {
      activeAccount: 'cloga',
      accounts: [
        { login: 'lochen_microsoft', host: 'https://github.com' },
        { login: 'cloga', host: 'https://github.com' },
        { login: 'bad/user', host: 'http://evil' },
      ],
    },
    copilotQuota: {
      fetchedAt: new Date().toISOString(),
      account: 'cloga',
      quotaSnapshots: { premium_interactions: { remainingPercentage: 24.1, usedRequests: 759000, entitlementRequests: 1000000 } },
    },
  }));

  // Owner sees sanitized copilotAccounts & quota.account; non-owner does not.
  const ownerHosts = await handleListHosts(memberReq({}, 'owner'));
  const pcOwner = ownerHosts.jsonBody.hosts.find((h) => h.hostId === 'pc');
  assert.equal(pcOwner.copilotAccounts.activeAccount, 'cloga');
  assert.deepEqual(pcOwner.copilotAccounts.accounts.map((a) => a.login), ['lochen_microsoft', 'cloga']);
  assert.equal(pcOwner.copilotQuota.account, 'cloga');

  const guestHosts = await handleListHosts(memberReq({}, 'family'));
  const pcGuest = guestHosts.jsonBody.hosts.find((h) => h.hostId === 'pc');
  assert.equal(pcGuest.copilotAccounts, undefined);
  assert.equal(pcGuest.defaultCopilotAccount, undefined);

  // Host default account switch via PATCH /api/agents/manage/:id
  const updHost = await handleAdminUpdateAgent(memberReq({ defaultCopilotAccount: '@lochen_microsoft' }, 'owner', { agentId: 'pc' }));
  assert.equal(updHost.status, 200);
  assert.equal((await store.getAgentNode('pc')).defaultCopilotAccount, 'lochen_microsoft');

  // Session-level override via PATCH /api/sessions/:id (owner only)
  await store.createSession({ sessionId: 'sess-acct', hostId: 'pc', memberId: 'owner', agentType: 'copilot' });
  const nodeMap = new Map([['pc', await store.getAgentNode('pc')]]);
  const hostMap = new Map([['pc', await store.getHost('pc')]]);
  assert.equal(resolveEffectiveCopilotAccount(await store.getSession('sess-acct'), nodeMap, hostMap), 'lochen_microsoft');

  const denied = await handleUpdateSession(memberReq({ copilotAccount: 'cloga' }, 'family', { sessionId: 'sess-acct' }));
  assert.equal(denied.status, 403);

  const badHost = await handleAdminUpdateAgent(memberReq({ defaultCopilotAccount: '..' }, 'owner', { agentId: 'pc' }));
  assert.equal(badHost.status, 400);

  const badAcct = await handleUpdateSession(memberReq({ copilotAccount: '..' }, 'owner', { sessionId: 'sess-acct' }));
  assert.equal(badAcct.status, 400);

  await store.createSession({ sessionId: 'room-acct', kind: 'room', memberId: 'owner', participants: ['pc'] });
  const roomReject = await handleUpdateSession(memberReq({ copilotAccount: 'cloga' }, 'owner', { sessionId: 'room-acct' }));
  assert.equal(roomReject.status, 400);

  const setSess = await handleUpdateSession(memberReq({ copilotAccount: 'cloga' }, 'owner', { sessionId: 'sess-acct' }));
  assert.equal(setSess.status, 200);
  assert.equal(resolveEffectiveCopilotAccount(await store.getSession('sess-acct'), nodeMap, hostMap), 'cloga');

  // Non-owner members must not see session.copilotAccount or reasoningMeta.copilotAccount in list/messages APIs
  const { handleListMessages } = require('../src/functions/sessions');
  await store.createSession({ sessionId: 'sess-family', hostId: 'pc', memberId: 'family', agentType: 'copilot' });
  await store.updateSession('sess-family', { copilotAccount: 'lochen_microsoft' });
  await handleAppendMessage(hostReq({
    turnId: 't_priv', role: 'assistant', status: 'completed', content: 'hi',
    turnTelemetry: { configuredModel: 'gpt-5', copilotAccount: 'lochen_microsoft' },
  }, 'pc', { sessionId: 'sess-family' }), { store });
  const famMsgs = await handleListMessages(memberReq({}, 'family', { sessionId: 'sess-family' }));
  assert.equal(famMsgs.status, 200);
  assert.equal(famMsgs.jsonBody.session.copilotAccount, undefined);
  assert.equal(famMsgs.jsonBody.messages.find((m) => m.turnId === 't_priv')?.reasoningMeta?.copilotAccount, undefined);

  const clearSess = await handleUpdateSession(memberReq({ copilotAccount: '' }, 'owner', { sessionId: 'sess-acct' }));
  assert.equal(clearSess.status, 200);
  assert.equal(resolveEffectiveCopilotAccount(await store.getSession('sess-acct'), nodeMap, hostMap), 'lochen_microsoft');

  // Reply provenance reasoningMeta preserves sanitized copilotAccount and rejects '..'
  const meta = buildMessageReasoningMeta({
    turnTelemetry: { configuredModel: 'gpt-5', copilotAccount: '@lochen_microsoft' },
    replyNodeAlias: 'Home Copilot',
  });
  assert.equal(meta.copilotAccount, 'lochen_microsoft');
  const badMeta = buildMessageReasoningMeta({
    turnTelemetry: { configuredModel: 'gpt-5', copilotAccount: '..' },
    replyNodeAlias: 'Home Copilot',
  });
  assert.equal(badMeta.copilotAccount, undefined);

  // Per-account quota snapshots (byAccount) are sanitized, bounded, and preserved
  const { sanitizeCopilotQuota } = require('../src/lib/copilotQuota');
  const q = sanitizeCopilotQuota({
    fetchedAt: '2026-12-19T13:00:00Z',
    account: 'cloga',
    quotaSnapshots: { premium_interactions: { remainingPercentage: 24, usedRequests: 760000, entitlementRequests: 1000000 } },
    byAccount: {
      cloga: { fetchedAt: '2026-12-19T13:00:00Z', quotaSnapshots: { premium_interactions: { remainingPercentage: 24 } } },
      lochen_microsoft: { fetchedAt: '2026-12-19T13:00:01Z', quotaSnapshots: { premium_interactions: { remainingPercentage: 49.7 } } },
      '..': { fetchedAt: '2026-12-19T13:00:01Z', quotaSnapshots: { premium_interactions: { remainingPercentage: 99 } } },
    },
  });
  assert.equal(q.byAccount.cloga.quotaSnapshots.premium_interactions.remainingPercentage, 24);
  assert.equal(q.byAccount.lochen_microsoft.quotaSnapshots.premium_interactions.remainingPercentage, 49.7);
  assert.equal(q.byAccount['..'], undefined);
});

