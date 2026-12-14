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
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const github = require('../src/lib/githubAuth');
const handlers = require('../src/functions/githubAuth');
const copilotAuth = require('../src/functions/copilotAuthStatus');
const { handleHostHeartbeat, mergeAgentWithHeartbeat, handleListPendingTurns } = require('../src/functions/hosts');
const { handleSuperMasterDirectory } = require('../src/functions/superMaster');
const { handleNegotiate } = require('../src/functions/pubsub');
const { EVENT_TYPES } = require('../src/lib/protocol');
const profile = (profileId = 'work') => ({ profileId, status: 'authenticated', login: 'octocat', host: 'github.com', checkedAt: new Date().toISOString() });

function setup(t) {
  process.env.HUB_SESSION_SECRET = 'github-auth-test-secret-123456789';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    { memberId: 'owner2', role: 'owner', allowedHosts: ['*'] },
    { memberId: 'family', role: 'family', allowedHosts: ['*'] },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ pc: 'host-token', other: 'other-token' });
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://unit.test;AccessKey=dummy-test-key';
  const originalFetch = globalThis.fetch;
  const messages = [];
  globalThis.fetch = async (url, options) => {
    messages.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: true, status: 202 };
  };
  t.after(() => { globalThis.fetch = originalFetch; delete process.env.WEB_PUBSUB_CONNECTION_STRING; });
  const store = new MemoryStore();
  resetStoreForTest(store);
  return { store, messages };
}
function request(body = {}, memberId = 'owner', params = {}) {
  return { params, headers: new Map(memberId ? [['cookie', `hub_session=${signSessionToken(memberId, process.env)}`]] : []), json: async () => body };
}
function hostRequest(body = {}, hostId = 'pc', params = {}) {
  return { params: { hostId, ...params }, headers: new Map([
    ['x-hub-host-id', hostId], ['authorization', `Bearer ${hostId === 'pc' ? 'host-token' : 'other-token'}`],
  ]), json: async () => body };
}
async function start(store, body = {}, memberId = 'owner') {
  const previous = (await store.listHosts()).find((host) => host.hostId === 'pc');
  await store.upsertHost({ hostId: 'pc', githubAuth: { ...previous?.githubAuth, deviceLoginConfigured: true } });
  return handlers.handleGithubLogin(request({ profileId: 'work', ...body }, memberId, { hostId: 'pc' }));
}
const opRequest = (operationId, body = {}, hostId = 'pc') => hostRequest({ profileId: 'work', ...body }, hostId, { opId: operationId });

test('Copilot probe is one-time, Owner-bound, and cancelled results cannot revive it', async (t) => {
  const { store, messages } = setup(t);
  const startedAt = new Date().toISOString();
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli', startedAt, copilotAuthProbe: true });
  const startProbe = (member, body = {}) => copilotAuth.startProbe(request(body, member, { hostId: 'pc' }));
  assert.equal((await startProbe('family')).status, 403);
  assert.equal((await startProbe('owner', { command: 'copilot login' })).status, 400);
  const first = await startProbe('owner');
  assert.equal(first.status, 202);
  const { operationId } = first.jsonBody;
  const ownerRequest = (member) => request({}, member, { operationId });
  const hostProbe = (handler, body = {}, host = 'pc') => handler(hostRequest({ operationId, startedAt, ...body }, host));
  assert.equal((await copilotAuth.getProbe(ownerRequest('owner2'))).status, 404);
  assert.equal((await startProbe('owner')).status, 409);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].body.type, 'copilot.auth_probe');
  assert.equal((await hostProbe(copilotAuth.claimProbe, {}, 'other')).status, 404);
  assert.equal((await hostProbe(copilotAuth.claimProbe, { startedAt: '2020-01-01T00:00:00.000Z' })).status, 404);
  const claims = await Promise.all([hostProbe(copilotAuth.claimProbe), hostProbe(copilotAuth.claimProbe)]);
  assert.deepEqual(claims.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await copilotAuth.cancelProbe(ownerRequest('owner'))).status, 200);
  assert.equal((await hostProbe(copilotAuth.finishProbe, { status: 'reported_authenticated' })).status, 409);
  assert.equal((await copilotAuth.getProbe(ownerRequest('owner'))).jsonBody.status, 'cancelled');
});

test('Copilot management round trip needs neither a live model nor alternate adapter support', async (t) => {
  const { store, messages } = setup(t);
  const { createCopilotProbeReceiver, probeCopilotAuth } =
    await import('../../adapters/copilot-worker/src/copilotAuthStatus.mjs');
  const startedAt = new Date().toISOString();
  await store.upsertHost({ hostId: 'other', adapterType: 'dsh', startedAt, copilotAuthProbe: true });
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli' });
  const start = (hostId) => copilotAuth.startProbe(request({}, 'owner', { hostId }));
  assert.equal((await start('other')).jsonBody.error, 'unsupported');
  assert.equal((await start('pc')).jsonBody.error, 'unsupported');
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli', startedAt, copilotAuthProbe: true });
  let probes = 0;
  const probeReceiver = createCopilotProbeReceiver({
    hubUrl: 'https://hub.test', hostId: 'pc', hostToken: 'host-token', logger: { warn: assert.fail },
    getStartedAt: () => startedAt,
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(options.headers['X-Hub-Host-Id'], 'pc');
      const handler = url.endsWith('/claim') ? copilotAuth.claimProbe : copilotAuth.finishProbe;
      const result = await handler(hostRequest(body));
      return { status: result.status, ok: result.status === 200, json: async () => result.jsonBody };
    },
    check: (signal) => probeCopilotAuth(() => ({
      start() {},
      async getAuthStatus() {
        probes++;
        return { isAuthenticated: false, statusMessage: 'private-config-sentinel' };
      },
      stop() {},
    }), signal),
  });
  const operation = await start('pc');
  const { operationId } = operation.jsonBody;
  await probeReceiver.receive({ ...messages[0].body, hostId: 'other' });
  assert.equal(probes, 0);
  await Promise.all([probeReceiver.receive(messages[0].body), probeReceiver.receive(messages[0].body)]);
  assert.equal(probes, 1);
  const status = await copilotAuth.getProbe(request({}, 'owner', { operationId }));
  assert.deepEqual(status.jsonBody, { operationId, expiresAt: operation.jsonBody.expiresAt, status: 'not_authenticated' });
  const next = await start('pc');
  const priorMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'family' }]);
  try { await probeReceiver.receive(messages[1].body); } finally { process.env.HUB_MEMBERS_JSON = priorMembers; }
  await probeReceiver.receive(messages[1].body);
  assert.equal(probes, 1);
  assert.equal((await copilotAuth.getProbe(request({}, 'owner', { operationId: next.jsonBody.operationId }))).jsonBody.status, 'revoked');
  await store.saveAgentNode({ agentId: 'pc', adapterType: 'dsh' });
  assert.equal((await copilotAuth.getProbe(request({}, 'owner', { operationId: next.jsonBody.operationId }))).status, 404);
});

test('a later legacy heartbeat clears the Copilot management capability', async (t) => {
  const { store } = setup(t);
  const startedAt = new Date().toISOString();
  await store.saveAgentNode({ agentId: 'pc', adapterType: 'copilot-cli' });
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli', startedAt, copilotAuthProbe: true });
  await handleHostHeartbeat(hostRequest({ adapterType: 'dsh', startedAt }));
  const host = (await store.listHosts()).find((h) => h.hostId === 'pc');
  const node = await store.getAgentNode('pc');
  assert.equal(host.copilotAuthProbe, false);
  assert.equal(mergeAgentWithHeartbeat(node, host, Date.now(), { role: 'owner' }).copilotAuthProbe, false);
});

test('all GitHub owner routes reject unauthenticated and non-owner callers', async (t) => {
  setup(t);
  for (const handler of [handlers.handleGetGithubConfig, handlers.handlePutGithubBindings, handlers.handleGithubLogin,
    handlers.handlePutGithubOauthClient, handlers.handleGithubAction, handlers.handleGetGithubOperation, handlers.handleCancelGithubOperation]) {
    for (const [memberId, status] of [[null, 401], ['family', 403]]) {
      const result = await handler(request({}, memberId));
      assert.equal(result.status, status);
      assert.equal(result.headers['Cache-Control'], 'no-store');
    }
  }
  for (const handler of [handlers.handleUpdateGithubOperation, handlers.handleGithubStatus]) {
    assert.equal((await handler(request())).status, 401);
  }
});

test('Owner OAuth client configuration rejects tokens, preserves bindings, and falls back to server environment on clear', async (t) => {
  setup(t);
  const key = 'HUB_GITHUB_OAUTH_CLIENT_ID', previous = process.env[key];
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  process.env[key] = 'Iv1.exampleEnv';
  const put = (value) => handlers.handlePutGithubOauthClient(request({ oauthClientId: value }));
  for (const prefix of ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_']) {
    assert.deepEqual((await put(` ${prefix.toUpperCase()}example `)).jsonBody, { error: 'invalid_oauth_client_id' });
  }
  for (const value of [null, undefined, 12345678, 'a/b:cdef', 'a'.repeat(81), 'f'.repeat(40)]) assert.equal((await put(value)).status, 400);
  await handlers.handlePutGithubBindings(request({ bindings: { 'example/*': { profileId: 'work' } } }));
  assert.deepEqual((await put(' Ov23liExample ')).jsonBody, {
    oauthClientId: 'Ov23liExample', hubDeviceLoginConfigured: true, oauthClientIdSource: 'hub_config',
  });
  const get = (memberId) => handlers.handleGetGithubConfig(request({}, memberId));
  assert.deepEqual((await get()).jsonBody.bindings, { 'example/*': { profileId: 'work' } });
  assert.equal((await get('owner2')).jsonBody.oauthClientId, '');
  await handlers.handlePutGithubBindings(request({ bindings: { 'example/repo': { profileId: 'work' } } }));
  assert.equal((await get()).jsonBody.oauthClientId, 'Ov23liExample');
  const explicit = await handlers.handlePutGithubBindings(request({
    bindings: { 'example/repo': { profileId: 'work' } }, oauthClientId: 'Iv1.explicitApp',
  }));
  assert.equal(explicit.status, 200);
  assert.equal((await get()).jsonBody.oauthClientId, 'Iv1.explicitApp');
  assert.deepEqual((await put('')).jsonBody, {
    oauthClientId: '', hubDeviceLoginConfigured: true, oauthClientIdSource: 'hub_env',
  });
});

test('login dispatches only the authoritative client ID and only to capable hosts', async (t) => {
  const { store, messages } = setup(t);
  await store.saveGithubConfig('owner', { bindings: {}, oauthClientId: '0123456789abcdef0123' });
  for (const [hostId, githubAuth, status] of [
    ['modern', { supportsRemoteClientId: true }, 202],
    ['legacy', { deviceLoginConfigured: true }, 202],
    ['unconfigured', {}, 409],
  ]) {
    await store.upsertHost({ hostId, githubAuth });
    const result = await handlers.handleGithubLogin(request({ profileId: 'work', clientId: 'untrustedExample' }, 'owner', { hostId }));
    assert.equal(result.status, status);
    assert.equal(result.jsonBody.clientId, undefined);
  }
  assert.deepEqual(messages.map(({ body }) => body.payload.clientId), ['0123456789abcdef0123', undefined]);
});

test('bindings normalize names, prefer exact repositories and prohibit paths/native isolation escapes', async (t) => {
  const { store } = setup(t);
  const result = await handlers.handlePutGithubBindings(request({ bindings: {
    'Acme/*': { profileId: 'work', token: 'SECRET' }, 'ACME/Repo': { profileId: 'personal' },
  } }));
  assert.equal(result.status, 200);
  assert.deepEqual(result.jsonBody.bindings, { 'acme/*': { profileId: 'work' }, 'acme/repo': { profileId: 'personal' } });
  assert.deepEqual(github.resolveGithubBindingForRepo(result.jsonBody.bindings, 'ACME/REPO'), { profileId: 'personal' });
  assert.deepEqual(github.resolveGithubBindingForRepo(result.jsonBody.bindings, 'acme/other'), { profileId: 'work' });
  for (const name of ['../repo', 'acme/..', 'acme/.', 'https://github.com/acme/repo', 'acme/repo.git']) {
    assert.equal((await handlers.handlePutGithubBindings(request({ bindings: { [name]: { profileId: 'work' } } }))).status, 400);
  }
  for (const profileId of ['../work', 'default', 'native', '..', 'a/b', 'a'.repeat(49)]) {
    assert.equal((await handlers.handlePutGithubBindings(request({ bindings: { 'acme/repo': { profileId } } }))).status, 400);
    assert.equal((await start(store, { profileId })).status, 400);
  }
  assert.equal((await handlers.handlePutGithubBindings(request({ bindings: { 'ACME/repo': { profileId: 'work' }, 'acme/repo': { profileId: 'work' } } }))).status, 400);
});

test('heartbeat inventory is bounded, allowlisted, persisted and owner-only without displacing live state', async (t) => {
  const { store } = setup(t);
  const raw = { cliAvailable: true, checkedAt: new Date().toISOString(), token: 'SECRET',
    profiles: Array.from({ length: 70 }, (_, i) => ({ ...profile(`p${i}`), token: 'SECRET', deviceCode: 'SECRET' })) };
  await handleHostHeartbeat(hostRequest({ githubAuth: raw, workspaceTree: [{ workspaceId: 'w', sessions: [{ sessionId: 'live' }] }] }));
  const hb = (await store.listHosts())[0];
  assert.ok(hb.githubAuth.profiles.length <= 16);
  assert.doesNotMatch(JSON.stringify(hb.githubAuth), /SECRET|token|deviceCode/);
  await store.upsertHost({ hostId: 'pc', busy: true });
  assert.deepEqual((await store.listHosts())[0].githubAuth, hb.githubAuth);
  assert.equal(mergeAgentWithHeartbeat(null, hb, Date.now(), { role: 'family' }).githubAuth, undefined);
  assert.ok(mergeAgentWithHeartbeat(null, hb, Date.now(), { role: 'owner' }).githubAuth);
  const dirty = github.sanitizeGithubAuth({ profiles: [{ ...profile(), login: 'ghp_secret', host: 'evil.test' }] });
  assert.notEqual(dirty.profiles[0]?.status, 'authenticated');
  const live = 'x'.repeat(27500);
  await store.upsertHost({ hostId: 'large', models: [live], githubAuth: raw });
  const large = (await store.listHosts()).find((h) => h.hostId === 'large');
  assert.equal(large.models[0], live);
  assert.ok(JSON.stringify(large).length <= 28000);
});

test('operation protocol is durable, host/owner bound, sanitized and code-ready constrained', async (t) => {
  const { store, messages } = setup(t);
  const started = await start(store);
  assert.equal(started.status, 202);
  const id = started.jsonBody.operationId;
  assert.equal((await store.getGithubOperation(id)).profileId, 'work');
  assert.equal((await start(store)).status, 409);
  assert.equal(messages[0].body.type, EVENT_TYPES.GITHUB_AUTH_START);
  assert.equal(messages[0].body.payload.hostId, 'pc');
  assert.equal((await handlers.handleGetGithubOperation(request({}, 'owner2', { opId: id }))).status, 404);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'pending' }, 'other'))).status, 404);
  const mismatchedRoute = opRequest(id, { status: 'pending' });
  mismatchedRoute.params.hostId = 'other';
  assert.equal((await handlers.handleUpdateGithubOperation(mismatchedRoute)).status, 404);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'unknown' }))).status, 400);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { profileId: 'other', status: 'pending' }))).status, 404);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { profileId: undefined, status: 'pending' }))).status, 200);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, {
    status: 'code_ready', verificationUri: 'https://evil.test/login/device', userCode: 'ABCD-1234',
  }))).status, 400);
  const code = await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'code_ready',
    verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234', deviceCode: 'SECRET', token: 'SECRET' }));
  assert.equal(code.status, 200);
  let state = await handlers.handleGetGithubOperation(request({}, 'owner', { opId: id }));
  assert.equal(state.jsonBody.userCode, 'ABCD-1234');
  assert.doesNotMatch(JSON.stringify(state), /SECRET|deviceCode|token/);
  await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'pending' }));
  assert.equal((await handlers.handleGetGithubOperation(request({}, 'owner', { opId: id }))).jsonBody.status, 'code_ready');
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'succeeded' }))).status, 400);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'succeeded', profile: profile('other') }))).status, 400);
  await store.upsertHost({ hostId: 'pc', models: ['live-model'], busy: true, activeTurnsCount: 2 });
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'succeeded', profile: profile() }))).status, 200);
  const refreshed = await handlers.handleGetGithubConfig(request());
  assert.equal(refreshed.jsonBody.hosts[0].githubAuth.profiles[0].login, 'octocat');
  assert.equal((await store.listHosts())[0].activeTurnsCount, 2);
  assert.deepEqual((await store.listHosts())[0].models, ['live-model']);
  state = await handlers.handleGetGithubOperation(request({}, 'owner', { opId: id }));
  assert.equal(state.jsonBody.status, 'succeeded');
  assert.equal(state.jsonBody.userCode, undefined);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'failed' }))).status, 409);
});

test('only configured hosts receive login; a hidden expired code can still finalize', async (t) => {
  const { store, messages } = setup(t);
  for (const deviceLoginConfigured of [undefined, false]) {
    await store.upsertHost({ hostId: 'pc', githubAuth: { deviceLoginConfigured } });
    const result = await handlers.handleGithubLogin(request({ profileId: 'work' }, 'owner', { hostId: 'pc' }));
    assert.equal(result.jsonBody.error, 'device_login_unconfigured');
  }
  assert.equal(messages.length, 0);
  const { operationId } = (await start(store)).jsonBody;
  const expiresAt = new Date(Date.now() - 1000).toISOString();
  await handlers.handleUpdateGithubOperation(opRequest(operationId, { status: 'awaiting_device_login',
    verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234', expiresAt }));
  const hidden = await handlers.handleGetGithubOperation(request({}, 'owner', { opId: operationId }));
  assert.equal(hidden.jsonBody.status, 'pending');
  assert.equal(hidden.jsonBody.userCode, undefined);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(operationId, { status: 'succeeded', profile: profile() }))).status, 200);
  assert.equal((await store.listHosts())[0].githubAuth.deviceLoginConfigured, true);
});

test('real host wire updates omit body IDs and normalize explicit host failure states', async (t) => {
  const { store, messages } = setup(t);
  for (const status of ['login_failed', 'cli_unavailable', 'auth_required', 'device_login_unconfigured']) {
    const operationId = (await start(store)).jsonBody.operationId;
    const updated = await handlers.handleUpdateGithubOperation(hostRequest({ status }, 'pc', { opId: operationId }));
    assert.equal(updated.status, 200);
    const record = await store.getGithubOperation(operationId);
    assert.equal(record.state.status, 'failed');
    assert.equal(record.state.error, status);
  }
  const operationId = (await start(store)).jsonBody.operationId;
  const expiresAt = new Date(Date.now() + 60000).toISOString();
  const code = { status: 'awaiting_device_login', expiresAt,
    verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234' };
  for (const update of [{ status: 'pending' }, code, code, { status: 'pending' }]) {
    assert.equal((await handlers.handleUpdateGithubOperation(opRequest(operationId, update))).status, 200);
  }
  const { state } = await store.getGithubOperation(operationId);
  assert.equal(state.status, 'code_ready');
  assert.equal(state.expiresAt, expiresAt);
  assert.equal((await handlers.handleUpdateGithubOperation(hostRequest({ status: 'succeeded',
    profile: profile() }, 'pc', { opId: operationId }))).status, 200);
  const action = await handlers.handleGithubAction(request({ profileId: 'work', action: 'refresh' }, 'owner', { hostId: 'pc' }));
  assert.equal(action.status, 202);
  assert.equal(messages.at(-1).body.payload.hostId, 'pc');
  await handlers.handleCancelGithubOperation(request({}, 'owner', { hostId: 'pc', opId: action.jsonBody.operationId }));
  assert.equal(messages.at(-1).body.payload.hostId, 'pc');
  const legacy = profile('Work.profile-with.dots');
  assert.equal(github.sanitizeGithubAuth({ profiles: [legacy] }).profiles[0].profileId, legacy.profileId);
  const timedOut = (await start(store)).jsonBody.operationId;
  assert.equal((await handlers.handleUpdateGithubOperation(hostRequest({ status: 'timeout' }, 'pc', { opId: timedOut }))).status, 200);
  assert.equal((await store.getGithubOperation(timedOut)).state.status, 'timed_out');
});

test('browser PubSub tokens cannot bypass owner auth routes with direct GitHub command injection', async (t) => {
  const { store } = setup(t);
  await store.upsertHost({ hostId: 'pc' });
  const session = await store.createSession({ memberId: 'owner', hostId: 'pc' });
  const claimsOf = (result) => {
    const token = new URL(result.jsonBody.url).searchParams.get('access_token');
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  };
  for (const memberId of ['owner', 'family']) {
    const negotiated = await handleNegotiate(request({ sessionId: session.sessionId }, memberId));
    const claims = claimsOf(negotiated);
    assert.ok(claims.role.some((role) => role.startsWith('webpubsub.joinLeaveGroup.')));
    assert.ok(claims.role.every((role) => !role.startsWith('webpubsub.sendToGroup')));
  }
  const hostClaims = claimsOf(await handleNegotiate(hostRequest()));
  assert.ok(hostClaims.role.includes('webpubsub.sendToGroup'));
});

test('turn delivery resolves owner bindings from authoritative repository state and strips client contexts', async (t) => {
  const { store, messages } = setup(t);
  const { sendToGroup } = require('../src/lib/webPubSub');
  await store.upsertHost({ hostId: 'pc', workspaceTree: [{ workspaceId: 'ws', git: { repo: 'Acme/Repo' } }] });
  await store.saveGithubConfig('owner', { bindings: { 'acme/*': { profileId: 'wildcard' }, 'acme/repo': { profileId: 'work' } } });
  await store.saveGithubConfig('owner2', { bindings: { 'acme/repo': { profileId: 'other-owner-profile' } } });
  const session = await store.createSession({ memberId: 'owner', hostId: 'pc', workspaceId: 'ws' });
  const envelope = { type: 'turn.start', sessionId: session.sessionId, turnId: 'turn', hostId: 'pc',
    payload: { member: { memberId: 'owner' }, githubContext: { profileId: 'injected', token: 'SECRET' },
      githubBindings: { 'acme/repo': 'injected' }, githubProfileId: 'injected' } };
  await sendToGroup({ group: 'host:pc', message: envelope });
  assert.deepEqual(messages.at(-1).body.payload.githubContext, { profileId: 'work', repo: 'acme/repo' });
  assert.deepEqual(messages.at(-1).body.payload.githubBindings, { 'acme/repo': 'work' });
  assert.doesNotMatch(JSON.stringify(messages.at(-1)), /injected|SECRET|other-owner-profile/);
  await store.saveGithubConfig('owner', { bindings: { 'acme/repo': { profileId: 'changed' } } });
  await store.enqueuePendingTurn('pc', 'turn', envelope);
  assert.equal((await store.listPendingTurns('pc'))[0].envelope.payload.githubContext.profileId, 'work');
  const pending = await handleListPendingTurns(hostRequest());
  assert.equal(pending.jsonBody.pendingTurns[0].envelope.payload.githubContext, undefined);
  for (const [memberId, hostId] of [['family', 'pc'], ['owner2', 'pc'], ['owner', 'other']]) {
    await sendToGroup({ group: `host:${hostId}`, message: {
      ...envelope, payload: { ...envelope.payload, member: { memberId } },
    } });
    assert.equal(messages.at(-1).body.payload.githubContext, undefined);
    assert.equal(messages.at(-1).body.payload.githubBindings, undefined);
  }
});

test('optional sessions must belong to caller and host; disabled/offline hosts fail', async (t) => {
  const { store } = setup(t);
  store.sessions.set('foreign', { sessionId: 'foreign', memberId: 'owner2', hostId: 'pc' });
  store.sessions.set('wronghost', { sessionId: 'wronghost', memberId: 'owner', hostId: 'other' });
  store.sessions.set('mine', { sessionId: 'mine', memberId: 'owner', hostId: 'pc' });
  for (const sessionId of ['foreign', 'wronghost', '../mine', 'missing']) {
    assert.notEqual((await start(store, { sessionId })).status, 202);
  }
  assert.equal((await start(store, { sessionId: 'mine', repo: 'Acme/Repo' })).status, 202);
  store.hosts.get('pc').lastSeenAt = '2020-01-01T00:00:00Z';
  assert.equal((await handlers.handleGithubLogin(request({ profileId: 'other' }, 'owner', { hostId: 'pc' }))).status, 409);
  await store.saveAgentNode({ agentId: 'pc', enabled: false });
  assert.equal((await start(store, { profileId: 'other' })).status, 404);
});

test('bound login success replaces stale required snapshot with safe authenticated login and increasing timestamp', async (t) => {
  const { store, messages } = setup(t);
  await store.upsertHost({ hostId: 'pc' });
  store.sessions.set('mine', { sessionId: 'mine', memberId: 'owner', hostId: 'pc' });
  await handlers.handleGithubStatus(hostRequest({ sessionId: 'mine', profileId: 'work', repo: 'acme/repo', status: 'auth_required' }));
  await store.mutateSession('mine', (current) => ({ patch: {
    githubAuthStatuses: current.githubAuthStatuses.map((entry) => ({ ...entry, ts: new Date(Date.now() + 10000).toISOString() })),
  } }));
  const before = (await store.getSession('mine')).githubAuthStatuses[0];
  const operationId = (await start(store, { sessionId: 'mine', repo: 'acme/repo' })).jsonBody.operationId;
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(operationId, {
    status: 'succeeded', profile: { ...profile(), token: 'SECRET' },
  }))).status, 200);
  const snapshots = (await store.getSession('mine')).githubAuthStatuses;
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].payload.status, 'authenticated');
  assert.equal(snapshots[0].payload.login, 'octocat');
  assert.ok(Date.parse(snapshots[0].ts) > Date.parse(before.ts));
  assert.equal(messages.at(-1).body.type, EVENT_TYPES.GITHUB_AUTH_STATUS);
  assert.doesNotMatch(JSON.stringify(snapshots), /SECRET|userCode|verificationUri|token/);
});

test('cancel is immediately terminal even if transport fails and rejects late success/replay', async (t) => {
  const { store } = setup(t);
  const id = (await start(store)).jsonBody.operationId;
  assert.equal((await handlers.handleCancelGithubOperation(request({}, 'owner', { hostId: 'other', opId: id }))).status, 404);
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => '' });
  assert.equal((await handlers.handleCancelGithubOperation(request({}, 'owner', { hostId: 'pc', opId: id }))).status, 503);
  assert.equal((await store.getGithubOperation(id)).state.status, 'cancelled');
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'succeeded', profile: profile() }))).status, 409);
  let dispatches = 0, entered, release;
  const dispatchEntered = new Promise((resolve) => { entered = resolve; });
  const finishDispatch = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (_url, { signal }) => {
    assert.ok(signal instanceof AbortSignal && !signal.aborted);
    dispatches++; entered(); await finishDispatch; return { ok: true, status: 202 };
  };
  const cancel = () => handlers.handleCancelGithubOperation(request({}, 'owner', { hostId: 'pc', opId: id }));
  const first = cancel();
  await dispatchEntered;
  try {
    const pending = await cancel();
    assert.equal(pending.status, 202);
    assert.equal(pending.jsonBody.cancelDelivered, false);
    assert.equal(dispatches, 1);
  } finally { release(); }
  assert.equal((await first).jsonBody.cancelDelivered, true);
  assert.equal((await cancel()).jsonBody.cancelDelivered, true);
  assert.equal(dispatches, 1);
});

test('immutable success repairs interrupted inventory/session projection through host retry or owner poll', async (t) => {
  for (const failedMethod of ['updateGithubProfile', 'mutateSession']) {
    for (const retry of ['host', 'owner']) {
      const { store } = setup(t);
      store.sessions.set('mine', { sessionId: 'mine', memberId: 'owner', hostId: 'pc' });
      await store.upsertHost({ hostId: 'pc' });
      await handlers.handleGithubStatus(hostRequest({ sessionId: 'mine', profileId: 'work', repo: 'acme/repo', status: 'auth_required' }));
      const id = (await start(store, { sessionId: 'mine', repo: 'acme/repo' })).jsonBody.operationId;
      const original = store[failedMethod];
      store[failedMethod] = async () => { throw new Error('temporary_storage_failure'); };
      const body = { status: 'succeeded', profile: profile() };
      await assert.rejects(handlers.handleUpdateGithubOperation(opRequest(id, body)), /temporary_storage_failure/);
      assert.equal((await store.getGithubOperation(id)).state.status, 'succeeded');
      assert.equal((await store.getGithubOperation(id)).successProjectionPending, true);
      assert.equal((await start(store)).status, 409);
      assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'failed' }))).status, 409);
      store[failedMethod] = original;
      const result = retry === 'host'
        ? await handlers.handleUpdateGithubOperation(opRequest(id, { ...body, profile: { ...body.profile, login: 'replacement' } }))
        : await handlers.handleGetGithubOperation(request({}, 'owner', { opId: id }));
      assert.equal(result.status, 200);
      assert.equal((await store.getGithubOperation(id)).successProjectionPending, false);
      const snapshot = (await store.getSession('mine')).githubAuthStatuses[0];
      assert.equal(snapshot.payload.status, 'authenticated');
      assert.equal(snapshot.payload.login, 'octocat', 'repair cannot replace the original terminal outcome');
      assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, body))).status, 200);
      assert.equal((await start(store)).status, 202);
    }
  }
});

test('expiry is persisted and cannot be revived; actions cannot expose device codes', async (t) => {
  const { store } = setup(t);
  const id = (await start(store)).jsonBody.operationId;
  await store.updateGithubOperation(id, (r) => ({ ...r, expiresAt: '2020-01-01T00:00:00Z' }));
  assert.equal((await handlers.handleGetGithubOperation(request({}, 'owner', { opId: id }))).jsonBody.status, 'timed_out');
  assert.equal((await store.getGithubOperation(id)).state.status, 'timed_out');
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'succeeded', profile: profile() }))).status, 409);
  const action = await handlers.handleGithubAction(request({ profileId: 'work', action: 'logout' }, 'owner', { hostId: 'pc' }));
  assert.equal(action.status, 202);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(action.jsonBody.operationId, { status: 'code_ready', verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234' }))).status, 400);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(action.jsonBody.operationId, { status: 'succeeded' }))).status, 200);
});

test('status delivery is session/owner/host checked, durable-deduped, bounded TTL and retries failed sends', async (t) => {
  const { store, messages } = setup(t);
  await store.upsertHost({ hostId: 'pc' });
  store.sessions.set('mine', { sessionId: 'mine', hostId: 'pc', memberId: 'owner' });
  store.sessions.set('foreign', { sessionId: 'foreign', hostId: 'other', memberId: 'owner' });
  store.sessions.set('family', { sessionId: 'family', hostId: 'pc', memberId: 'family' });
  const body = { sessionId: 'mine', profileId: 'work', repo: 'Acme/Repo', status: 'auth_required',
    userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', token: 'SECRET' };
  for (const bad of [{ ...body, sessionId: 'foreign' }, { ...body, sessionId: 'family' }, { ...body, profileId: '../p' }, { ...body, repo: '../repo' }]) {
    assert.notEqual((await handlers.handleGithubStatus(hostRequest(bad))).status, 200);
  }
  assert.equal((await handlers.handleGithubStatus(hostRequest(body))).status, 200);
  assert.equal((await handlers.handleGithubStatus(hostRequest({ ...body, status: 'error' }))).jsonBody.deduped, true);
  assert.equal(messages.length, 1);
  assert.match(messages[0].url, /session%3Amine/);
  assert.equal(messages[0].body.type, EVENT_TYPES.GITHUB_AUTH_STATUS);
  assert.deepEqual(messages[0].body.payload, { sessionId: 'mine', hostId: 'pc', profileId: 'work', repo: 'acme/repo', status: 'auth_required' });
  assert.deepEqual((await store.getSession('mine')).githubAuthStatuses[0], messages[0].body);
  assert.doesNotMatch(JSON.stringify(messages), /SECRET|userCode|verificationUri/);
  const realNow = Date.now;
  Date.now = () => realNow() + 61000;
  try { assert.equal((await handlers.handleGithubStatus(hostRequest(body))).jsonBody.deduped, false); }
  finally { Date.now = realNow; }
  const retryBody = { ...body, repo: 'acme/retry' };
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => '' });
  assert.equal((await handlers.handleGithubStatus(hostRequest(retryBody))).status, 503);
  assert.equal((await store.getSession('mine')).githubAuthStatuses.length, 2);
  globalThis.fetch = async () => ({ ok: true, status: 202 });
  assert.equal((await handlers.handleGithubStatus(hostRequest(retryBody))).jsonBody.deduped, false);
});

function tableMock() {
  const rows = new Map();
  let version = 0;
  const keyOf = (r) => `${r.partitionKey}:${r.rowKey}`;
  return {
    rows,
    async getEntity(partition, key) {
      const row = rows.get(`${partition}:${key}`);
      if (!row) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return structuredClone(row);
    },
    async submitTransaction(actions) {
      for (const [type, row, , options] of actions) {
        const old = rows.get(keyOf(row));
        if (type === 'create' && old) throw { statusCode: 409 };
        if (type === 'update' && old?.etag !== options.etag) throw { statusCode: 412 };
      }
      for (const [, row] of actions) rows.set(keyOf(row), { ...row, etag: String(++version) });
    },
    async createEntity(row) {
      if (rows.has(keyOf(row))) throw { statusCode: 409 };
      rows.set(keyOf(row), { ...row, etag: String(++version) });
    },
    async updateEntity(row, mode, options) {
      assert.equal(mode, 'Replace');
      if (rows.get(keyOf(row))?.etag !== options.etag) throw { statusCode: 412 };
      rows.set(keyOf(row), { ...row, etag: String(++version) });
    },
    async upsertEntity(row) { rows.set(keyOf(row), { ...row, etag: String(++version) }); },
  };
}
test('Copilot results are no longer readable after expiry even after permissions return', async (t) => {
  const { store } = setup(t);
  const startedAt = new Date().toISOString();
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli', startedAt, copilotAuthProbe: true });
  const started = await copilotAuth.startProbe(request({}, 'owner', { hostId: 'pc' }));
  const { operationId } = started.jsonBody;
  assert.equal((await copilotAuth.claimProbe(hostRequest({ operationId, startedAt }))).status, 200);
  assert.equal((await copilotAuth.finishProbe(hostRequest({ operationId, startedAt, status: 'reported_authenticated' }))).status, 200);
  const now = Date.now, members = process.env.HUB_MEMBERS_JSON;
  Date.now = () => Date.parse(started.jsonBody.expiresAt);
  try {
    process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'family' }]);
    assert.equal((await copilotAuth.getProbe(request({}, 'owner', { operationId }))).status, 403);
    process.env.HUB_MEMBERS_JSON = members;
    assert.equal((await copilotAuth.getProbe(request({}, 'owner', { operationId }))).jsonBody.status, 'expired');
  } finally { Date.now = now; process.env.HUB_MEMBERS_JSON = members; }
});

for (const complete of [false, true]) {
  test(`Copilot ${complete ? 'result' : 'claim'} rejects eligibility loss during committed-row readback`, async (t) => {
    const { store } = setup(t);
    const startedAt = new Date().toISOString();
    await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli', startedAt, copilotAuthProbe: true });
    const table = store.sessionsTable = tableMock();
    store._ensureInit = async () => {};
    const get = table.getEntity;
    const update = table.updateEntity;
    let replaced = false;
    table.updateEntity = (row, mode, options) => update({ ...row, timestamp: new Date().toISOString() }, mode, options);
    table.getEntity = async (partition, key) => {
      const row = await get(partition, key);
      if (row.payloadJson && !replaced) {
        const record = JSON.parse(row.payloadJson);
        if (record.claimed && record.state.status === (complete ? 'reported_authenticated' : 'pending')) {
          replaced = true;
          await store.saveAgentNode({ agentId: 'pc', enabled: false });
        }
      }
      return row;
    };
    const started = await copilotAuth.startProbe(request({}, 'owner', { hostId: 'pc' }));
    const { operationId } = started.jsonBody;
    const claim = await copilotAuth.claimProbe(hostRequest({ operationId, startedAt }));
    if (complete) assert.equal(claim.status, 200);
    const res = complete
      ? await copilotAuth.finishProbe(hostRequest({ operationId, startedAt, status: 'reported_authenticated' }))
      : claim;
    assert.equal(replaced, true);
    assert.equal(res.status, 409);
  });
}

test('Copilot claim is denied when the heartbeat becomes stale during committed readback', async (t) => {
  const { store } = setup(t);
  const startedAt = new Date().toISOString();
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli', startedAt, copilotAuthProbe: true });
  const table = store.sessionsTable = tableMock();
  store._ensureInit = async () => {};
  const update = table.updateEntity, get = table.getEntity, list = store.listHosts.bind(store);
  let stale = false;
  table.updateEntity = (row, mode, options) => update({ ...row, timestamp: new Date().toISOString() }, mode, options);
  table.getEntity = async (partition, key) => {
    const row = await get(partition, key);
    if (row.payloadJson && JSON.parse(row.payloadJson).claimed) stale = true;
    return row;
  };
  store.listHosts = async () => (await list()).map((host) => stale
    ? { ...host, lastSeenAt: new Date(Date.now() - 91000).toISOString() } : host);
  const { jsonBody: { operationId } } = await copilotAuth.startProbe(request({}, 'owner', { hostId: 'pc' }));
  assert.equal((await copilotAuth.claimProbe(hostRequest({ operationId, startedAt }))).status, 409);
});

test('Copilot result read revalidates the Owner after awaiting the target', async (t) => {
  const { store } = setup(t);
  const startedAt = new Date().toISOString();
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli', startedAt, copilotAuthProbe: true });
  const { jsonBody: { operationId } } = await copilotAuth.startProbe(request({}, 'owner', { hostId: 'pc' }));
  assert.equal((await copilotAuth.claimProbe(hostRequest({ operationId, startedAt }))).status, 200);
  assert.equal((await copilotAuth.finishProbe(hostRequest({ operationId, startedAt, status: 'reported_authenticated' }))).status, 200);
  const members = process.env.HUB_MEMBERS_JSON, list = store.listHosts.bind(store);
  store.listHosts = async () => {
    process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'family' }]);
    return list();
  };
  try {
    assert.equal((await copilotAuth.getProbe(request({}, 'owner', { operationId }))).status, 403);
  } finally { process.env.HUB_MEMBERS_JSON = members; store.listHosts = list; }
  assert.equal((await copilotAuth.getProbe(request({}, 'owner', { operationId }))).jsonBody.status, 'revoked');
});

for (const backend of ['memory', 'azure']) {
  test(`Copilot ${backend}: cancellation during final eligibility check wins over claim`, async (t) => {
    const { store } = setup(t);
    const startedAt = new Date().toISOString();
    await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli', startedAt, copilotAuthProbe: true });
    if (backend === 'azure') {
      const table = store.sessionsTable = tableMock();
      store._ensureInit = async () => {};
      const update = table.updateEntity;
      table.updateEntity = (row, mode, options) => update({ ...row, timestamp: new Date().toISOString() }, mode, options);
    }
    const { jsonBody: { operationId } } = await copilotAuth.startProbe(request({}, 'owner', { hostId: 'pc' }));
    const poll = () => request({}, 'owner', { operationId });
    const list = store.listHosts.bind(store);
    let checks = 0;
    store.listHosts = async () => {
      if (++checks === 2) assert.equal((await copilotAuth.cancelProbe(poll())).jsonBody.status, 'cancelled');
      return list();
    };
    const body = { operationId, startedAt };
    assert.equal((await copilotAuth.claimProbe(hostRequest(body))).status, 409);
    assert.equal((await copilotAuth.finishProbe(hostRequest({ ...body, status: 'reported_authenticated' }))).status, 409);
    assert.equal((await copilotAuth.getProbe(poll())).jsonBody.status, 'cancelled');
  });
}

test('Copilot Azure: disabling the target during execution grant prevents acknowledgment', async (t) => {
  const { store } = setup(t);
  const startedAt = new Date().toISOString();
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli', startedAt, copilotAuthProbe: true });
  const table = store.sessionsTable = tableMock();
  store._ensureInit = async () => {};
  const { jsonBody: { operationId } } = await copilotAuth.startProbe(request({}, 'owner', { hostId: 'pc' }));
  const update = table.updateEntity;
  table.updateEntity = async (row, mode, options) => {
    if (JSON.parse(row.payloadJson).state.status === 'pending' && JSON.parse(row.payloadJson).claimConfirmed) {
      await store.saveAgentNode({ agentId: 'pc', enabled: false });
    }
    return update({ ...row, timestamp: new Date().toISOString() }, mode, options);
  };
  assert.equal((await copilotAuth.claimProbe(hostRequest({ operationId, startedAt }))).status, 409);
});

test('Copilot Azure: cancellation wins an ETag conflict at execution grant', async (t) => {
  const { store } = setup(t);
  const startedAt = new Date().toISOString();
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli', startedAt, copilotAuthProbe: true });
  const table = store.sessionsTable = tableMock();
  store._ensureInit = async () => {};
  const { jsonBody: { operationId } } = await copilotAuth.startProbe(request({}, 'owner', { hostId: 'pc' }));
  const ownerRequest = () => request({}, 'owner', { operationId });
  const update = table.updateEntity;
  let conflicted = false;
  table.updateEntity = async (row, mode, options) => {
    if (JSON.parse(row.payloadJson).claimConfirmed && !conflicted) {
      conflicted = true;
      assert.equal((await copilotAuth.cancelProbe(ownerRequest())).jsonBody.status, 'cancelled');
    }
    return update({ ...row, timestamp: new Date().toISOString() }, mode, options);
  };
  assert.equal((await copilotAuth.claimProbe(hostRequest({ operationId, startedAt }))).status, 409);
  assert.equal(conflicted, true);
  assert.equal((await copilotAuth.getProbe(ownerRequest())).jsonBody.status, 'cancelled');
});

test('Copilot Owner cannot read a result from an offline Worker or recover it on a fresh heartbeat', async (t) => {
  const { store } = setup(t);
  const startedAt = new Date().toISOString();
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli', startedAt, copilotAuthProbe: true });
  const { jsonBody: { operationId } } = await copilotAuth.startProbe(request({}, 'owner', { hostId: 'pc' }));
  const body = { operationId, startedAt };
  const poll = () => copilotAuth.getProbe(request({}, 'owner', { operationId }));
  assert.equal((await copilotAuth.claimProbe(hostRequest(body))).status, 200);
  assert.equal((await copilotAuth.finishProbe(hostRequest({ ...body, status: 'reported_authenticated' }))).status, 200);
  const list = store.listHosts.bind(store);
  store.listHosts = async () => (await list()).map((host) => ({
    ...host, lastSeenAt: new Date(Date.now() - 91000).toISOString(),
  }));
  try { assert.equal((await poll()).status, 404); }
  finally { store.listHosts = list; }
  assert.equal((await poll()).jsonBody.status, 'revoked');
});

test('Copilot claim committed by storage at expiry is not acknowledged', async (t) => {
  const { store } = setup(t);
  const startedAt = new Date().toISOString();
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli', startedAt, copilotAuthProbe: true });
  const table = store.sessionsTable = tableMock();
  store._ensureInit = async () => {};
  const update = table.updateEntity;
  table.updateEntity = (row, mode, options) => update({
    ...row, timestamp: JSON.parse(row.payloadJson).expiresAt,
  }, mode, options);
  const started = await copilotAuth.startProbe(request({}, 'owner', { hostId: 'pc' }));
  const { operationId } = started.jsonBody;
  assert.equal((await copilotAuth.claimProbe(hostRequest({ operationId, startedAt }))).status, 409);
  assert.equal((await copilotAuth.finishProbe(hostRequest({ operationId, startedAt, status: 'reported_authenticated' }))).status, 409);
});

test('Copilot result committed by storage after expiry is not published', async (t) => {
  const { store } = setup(t);
  const startedAt = new Date().toISOString();
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli', startedAt, copilotAuthProbe: true });
  store.sessionsTable = tableMock();
  store._ensureInit = async () => {};
  const table = store.sessionsTable;
  const originalUpdate = table.updateEntity;
  table.updateEntity = async (row, mode, options) => {
    const record = JSON.parse(row.payloadJson);
    const timestamp = record.state.status === 'reported_authenticated'
      ? new Date(Date.parse(record.expiresAt) + 1).toISOString() : new Date().toISOString();
    return originalUpdate({ ...row, timestamp }, mode, options);
  };
  const start = await copilotAuth.startProbe(request({}, 'owner', { hostId: 'pc' }));
  const { operationId } = start.jsonBody;
  assert.equal((await copilotAuth.claimProbe(hostRequest({ operationId, startedAt }))).status, 200);
  const result = await copilotAuth.finishProbe(hostRequest({ operationId, startedAt, status: 'reported_authenticated' }));
  assert.equal(result.status, 409);
  assert.equal((await copilotAuth.getProbe(request({}, 'owner', { operationId }))).jsonBody.status, 'expired');
});

test('Copilot claim is denied if the target loses eligibility during the storage write', async (t) => {
  const { store } = setup(t);
  const startedAt = new Date().toISOString();
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli', startedAt, copilotAuthProbe: true });
  store.sessionsTable = tableMock();
  store._ensureInit = async () => {};
  const table = store.sessionsTable;
  const originalUpdate = table.updateEntity;
  table.updateEntity = async (row, mode, options) => {
    const record = JSON.parse(row.payloadJson);
    if (record.claimed && record.state.status === 'pending') {
      await store.upsertHost({ hostId: 'pc', copilotAuthProbe: false });
    }
    return originalUpdate(row, mode, options);
  };
  const start = await copilotAuth.startProbe(request({}, 'owner', { hostId: 'pc' }));
  const { operationId } = start.jsonBody;
  assert.equal((await copilotAuth.claimProbe(hostRequest({ operationId, startedAt }))).status, 409);
  await store.upsertHost({ hostId: 'pc', copilotAuthProbe: true });
  assert.equal((await copilotAuth.claimProbe(hostRequest({ operationId, startedAt }))).status, 404);
  assert.equal((await copilotAuth.getProbe(request({}, 'owner', { operationId }))).status, 404);
  assert.ok([...table.rows.values()].some((row) => row.payloadJson
    && JSON.parse(row.payloadJson).state.status === 'revoked'));
});

test('Copilot eligibility version survives ordinary heartbeats but not capability loss and restoration', async (t) => {
  const { store } = setup(t);
  const startedAt = new Date().toISOString();
  const heartbeat = { hostId: 'pc', adapterType: 'copilot-cli', startedAt, copilotAuthProbe: true };
  await store.upsertHost(heartbeat);
  const { jsonBody: { operationId } } = await copilotAuth.startProbe(request({}, 'owner', { hostId: 'pc' }));
  await store.upsertHost({ ...heartbeat, models: ['synthetic'] });
  assert.equal((await copilotAuth.claimProbe(hostRequest({ operationId, startedAt }))).status, 200);
  await store.upsertHost({ ...heartbeat, copilotAuthProbe: false });
  await store.upsertHost(heartbeat);
  assert.equal((await copilotAuth.finishProbe(hostRequest({ operationId, startedAt, status: 'not_authenticated' }))).status, 404);
});

test('Azure config patches preserve both fields when two tabs write concurrently', async () => {
  const sessionsTable = tableMock();
  const [first, second] = [0, 1].map(() =>
    Object.assign(Object.create(AzureStorageStore.prototype), { sessionsTable, _ensureInit: async () => {} }));
  const bindings = { 'example/*': { profileId: 'work' } };
  const oauthClientId = 'Iv1.exampleApp';
  await Promise.all([first.patchGithubConfig('owner', { bindings }), second.patchGithubConfig('owner', { oauthClientId })]);
  assert.deepEqual(await first.getGithubConfig('owner'), { bindings, oauthClientId });
  await Promise.all([first.patchGithubConfig('owner', { oauthClientId: '' }), second.patchGithubConfig('owner', { bindings: {} })]);
  assert.deepEqual(await second.getGithubConfig('owner'), { bindings: {} });
});

test('Azure ignores an invalid stored Client ID and can replace it without losing bindings', async () => {
  const sessionsTable = tableMock();
  const store = Object.assign(Object.create(AzureStorageStore.prototype), { sessionsTable, _ensureInit: async () => {} });
  const bindings = { 'example/*': { profileId: 'work' } };
  await sessionsTable.createEntity({
    partitionKey: 'github_config', rowKey: 'owner', payloadJson: JSON.stringify({ bindings, oauthClientId: 'invalid/id' }),
  });
  assert.deepEqual(await store.getGithubConfig('owner'), { bindings });
  const oauthClientId = 'Iv1.exampleApp';
  assert.deepEqual(await store.patchGithubConfig('owner', { oauthClientId }), { bindings, oauthClientId });
});

test('Azure storage operations and status dedup use ETags across instances, not process maps', async (t) => {
  setup(t);
  const table = tableMock();
  const stores = [0, 1].map(() => Object.assign(Object.create(AzureStorageStore.prototype), { sessionsTable: table, _ensureInit: async () => {} }));
  const record = { hostId: 'pc', profileId: 'work', action: 'login', memberId: 'owner',
    expiresAt: new Date(Date.now() + 60000).toISOString(), state: { status: 'pending' } };
  const created = await Promise.all(stores.map((s, i) => s.createGithubOperation({ ...record, operationId: `00000000-0000-0000-0000-00000000000${i}` })));
  assert.equal(created.filter(Boolean).length, 1);
  const id = created.find(Boolean).operationId;
  const updated = await Promise.all(stores.map((s) => s.updateGithubOperation(id, (r) => {
    if (r.state.status !== 'pending') return null;
    return { ...r, state: { status: 'cancelled' } };
  })));
  assert.equal(updated.filter(Boolean).length, 1);
  const claims = await Promise.all(stores.map((s) => s.claimGithubStatus('pc', 'mine', 'work', 'acme/repo')));
  assert.equal(claims.filter(Boolean).length, 1);
  const lease = claims.find(Boolean);
  await stores[0].finishGithubStatus(lease, false);
  assert.ok(await stores[1].claimGithubStatus('pc', 'mine', 'work', 'acme/repo'));
  await stores[0].saveGithubConfig('owner', { bindings: { 'acme/*': { profileId: 'work' } } });
  assert.deepEqual(await stores[1].getGithubConfig('owner'), { bindings: { 'acme/*': { profileId: 'work' } } });
  const replacement = { ...record, operationId: '10000000-0000-0000-0000-000000000001' };
  assert.ok(await stores[1].createGithubOperation(replacement));
  assert.equal((await stores[0].getGithubOperation(id)).state.status, 'cancelled');
  table.getEntity = async () => { throw { statusCode: 503 }; };
  await assert.rejects(stores[0].getGithubOperation(id), (e) => e.statusCode === 503);
  await assert.rejects(stores[0].claimGithubStatus('pc', 'mine', 'work', 'acme/repo'), (e) => e.statusCode === 503);
  await assert.rejects(stores[0].getGithubConfig('owner'), (e) => e.statusCode === 503);
});

test('Azure heartbeat round-trips sanitized GitHub metadata and preserves it when omitted', async (t) => {
  setup(t);
  const table = tableMock();
  const store = Object.assign(Object.create(AzureStorageStore.prototype), { hostsTable: table, _ensureInit: async () => {} });
  const saved = await store.upsertHost({ hostId: 'pc', githubAuth: { cliAvailable: true, profiles: [{ ...profile(), token: 'SECRET' }] } });
  assert.doesNotMatch(JSON.stringify(saved), /SECRET|token/);
  const next = await store.upsertHost({ hostId: 'pc' });
  assert.deepEqual(next.githubAuth, saved.githubAuth);
  table.getEntity = async () => { throw { statusCode: 503 }; };
  await assert.rejects(store.upsertHost({ hostId: 'pc' }), (e) => e.statusCode === 503);
});

test('success patches inventory using ETags without resetting heartbeat/liveness and ignores older profile state', async (t) => {
  setup(t);
  const table = tableMock();
  const store = Object.assign(Object.create(AzureStorageStore.prototype), { hostsTable: table, _ensureInit: async () => {} });
  const time = new Date(Date.now() - 10000).toISOString();
  const host = { hostId: 'pc', models: ['model'], activeTurnsCount: 3, busy: true,
    lastSeenAt: time, githubAuth: { cliAvailable: true, checkedAt: time, profiles: [{ ...profile(), checkedAt: time }] } };
  await table.upsertEntity({ partitionKey: 'host', rowKey: 'pc', payloadJson: JSON.stringify(host), lastSeenAt: time });
  const originalUpdate = table.updateEntity;
  let concurrent = true;
  table.updateEntity = async (...args) => {
    if (concurrent) {
      concurrent = false;
      const current = await table.getEntity('host', 'pc');
      const next = JSON.parse(current.payloadJson);
      next.activeTurnsCount = 4;
      next.models = ['new-model'];
      await table.upsertEntity({ ...current, payloadJson: JSON.stringify(next) });
    }
    return originalUpdate(...args);
  };
  assert.equal(await store.updateGithubProfile('pc', profile()), true);
  let next = JSON.parse((await table.getEntity('host', 'pc')).payloadJson);
  assert.equal(next.activeTurnsCount, 4);
  assert.deepEqual(next.models, ['new-model']);
  assert.equal(next.lastSeenAt, time);
  assert.equal(await store.updateGithubProfile('pc', { ...profile(), status: 'auth_required', checkedAt: time }), false);
  assert.equal(await store.updateGithubProfile('pc', { ...profile(), status: 'auth_required', checkedAt: null }), false);
  next = JSON.parse((await table.getEntity('host', 'pc')).payloadJson);
  assert.equal(next.githubAuth.profiles[0].status, 'authenticated');
});

test('directory inventory remains owner-only and yields to live ledgers under the UTF-8 budget', async (t) => {
  const { store } = setup(t);
  for (let i = 0; i < 20; i++) {
    await store.saveAgentNode({ agentId: `pc-${i}`, allowedMembers: ['*'] });
    await store.upsertHost({ hostId: `pc-${i}`, githubAuth: { cliAvailable: true, profiles: Array.from({ length: 16 }, (_, j) => profile(`p${j}`)) } });
  }
  const room = await store.createSession({ memberId: 'owner', hostId: 'pc-0', kind: 'room', participants: ['pc-0'] });
  await store.createWorkOrder(room.sessionId, { workOrderId: 'active', status: 'running', title: 'Active',
    ownerKind: 'super_master', nodes: {}, configSnapshot: {} });
  const ownerDirectory = await handleSuperMasterDirectory(request());
  assert.equal(ownerDirectory.status, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(ownerDirectory.jsonBody)) < 25000);
  assert.ok(ownerDirectory.jsonBody.activeWorkOrders.some((w) => w.workOrderId === 'active'));
  const familyDirectory = await handleSuperMasterDirectory(request({}, 'family'));
  assert.ok(familyDirectory.jsonBody.agents.every((a) => !Object.hasOwn(a, 'githubAuth')));
});

test('dispatch failures are durable and do not relay transport secrets; revoked owners cannot update/status', async (t) => {
  const { store } = setup(t);
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => 'Bearer SECRET' });
  const failed = await start(store);
  assert.equal(failed.status, 503);
  const state = await store.getGithubOperation(failed.jsonBody.operationId);
  assert.equal(state.state.status, 'failed');
  assert.doesNotMatch(JSON.stringify(state), /SECRET|Bearer/);
  globalThis.fetch = async () => ({ ok: true, status: 202 });
  const id = (await start(store)).jsonBody.operationId;
  store.sessions.set('mine', { sessionId: 'mine', hostId: 'pc', memberId: 'owner' });
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'family', allowedHosts: ['*'] }]);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'succeeded', profile: profile() }))).status, 404);
  assert.equal((await handlers.handleGithubStatus(hostRequest({ sessionId: 'mine', profileId: 'work', repo: 'acme/repo', status: 'auth_required' }))).status, 404);
});
