'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function load(request, ...args) {
  if (request === '@azure/functions') return { app: { http() {} } };
  return originalLoad.call(this, request, ...args);
};
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const azure = require('../src/lib/azureAuth');
const handlers = require('../src/functions/azureAuth');
const { mergeAgentWithHeartbeat, handleHostHeartbeat, handleListPendingTurns } = require('../src/functions/hosts');
const { handleCreateSession, handleSubmitTurn, handleUpdateSession, handleCreateWorkOrder, handleRetryWorkOrder } = require('../src/functions/sessions');
const { handleSuperMasterDirectory } = require('../src/functions/superMaster');
const { prepareAzureEnvelope } = require('../src/lib/azureRouting');
const UUID = '12345678-1234-1234-1234-123456789012';

function setup() {
  process.env.HUB_SESSION_SECRET = 'azure-auth-test-secret-123456789';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    { memberId: 'family', role: 'family', allowedHosts: ['*'] },
    { memberId: 'kid', role: 'kid', allowedHosts: ['*'] },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ pc: 'host-token', other: 'other-token' });
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const store = new MemoryStore();
  resetStoreForTest(store);
  return store;
}

function request(body = {}, memberId = 'owner', params = {}) {
  return {
    params, headers: new Map([['cookie', `hub_session=${signSessionToken(memberId, process.env)}`]]),
    json: async () => body,
  };
}
function hostRequest(body, hostId = 'pc') {
  return { headers: new Map([['x-hub-host-id', hostId], ['authorization', `Bearer ${hostId === 'pc' ? 'host-token' : 'other-token'}`]]), json: async () => body };
}
function summary() {
  return {
    cliAvailable: true, checkedAt: '2026-12-11T00:00:00Z', accessToken: 'SECRET',
    profiles: [{ profileId: 'work', status: 'authenticated', user: 'user@example.com',
      tenantId: UUID, subscriptionId: UUID, subscriptionName: 'Work', subscriptionCount: 1,
      subscriptions: [{ id: UUID, name: 'Work', tenantId: UUID, isDefault: true, token: 'SECRET' }],
      error: 'Bearer SECRET', stdout: 'SECRET', refreshToken: 'SECRET' }],
  };
}

test('Azure member APIs are owner-only and never cache authorization responses', async () => {
  setup();
  for (const memberId of ['owner', 'family', 'kid']) {
    for (const handler of [handlers.handleGetAzureConfig, handlers.handlePutAzureBindings]) {
      const result = await handler(request({ bindings: {} }, memberId));
      assert.equal(result.status, memberId === 'owner' ? 200 : 403);
      assert.equal(result.headers['Cache-Control'], 'no-store');
    }
  }
});

test('Phase 2 operations are durable, owner-only, host-bound, sanitized and single-claim', async (t) => {
  const store = setup();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 202 });
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://unit.test;AccessKey=dummy-test-key';
  t.after(() => { globalThis.fetch = originalFetch; delete process.env.WEB_PUBSUB_CONNECTION_STRING; });
  await store.upsertHost({ hostId: 'pc' });
  for (const handler of [handlers.handleAzureLogin, handlers.handleAzureAction,
    handlers.handleGetAzureOperation, handlers.handleCancelAzureOperation]) {
    assert.equal(typeof handler, 'function');
    const forbidden = await handler(request({}, 'family'));
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.headers['Cache-Control'], 'no-store');
  }
  const started = await handlers.handleAzureLogin(request({ profileId: 'team' }, 'owner', { hostId: 'pc' }));
  assert.equal(started.status, 202);
  const operationId = started.jsonBody.operationId;
  const read = () => handlers.handleGetAzureOperation(request({}, 'owner', { operationId }));
  const waiting = await read();
  assert.equal(waiting.headers['Cache-Control'], 'no-store');
  assert.deepEqual(waiting.jsonBody, { operationId, hostId: 'pc', profileId: 'team',
    expiresAt: started.jsonBody.expiresAt, status: 'pending', phase: 'awaiting_host' });
  assert.ok(await store.getAzureOperation(operationId));
  assert.equal((await handlers.handleAzureLogin(request({ profileId: 'team' }, 'owner', { hostId: 'pc' }))).status, 409);
  const claim = { ...hostRequest({}), url: `https://hub/api/hosts/azure/command?operationId=${operationId}&profileId=team&type=azure.auth_start` };
  assert.equal((await handlers.handleValidateAzureCommand(claim)).status, 200);
  assert.equal((await read()).jsonBody.phase, 'host_claimed');
  assert.equal((await handlers.handleValidateAzureCommand(claim)).status, 409);
  const progress = { operationId, profileId: 'team', status: 'code_ready',
    verificationUri: 'https://microsoft.com/devicelogin', userCode: 'ABCD12345', accessToken: 'SECRET', error: 'Bearer SECRET' };
  assert.equal((await handlers.handleAzureAuthStatus(hostRequest(progress, 'other'))).status, 404);
  assert.equal((await handlers.handleAzureAuthStatus(hostRequest(progress))).status, 200);
  const state = await handlers.handleGetAzureOperation(request({}, 'owner', { operationId }));
  assert.equal(state.jsonBody.userCode, 'ABCD12345');
  assert.doesNotMatch(JSON.stringify(state), /SECRET|accessToken|Bearer/);
  assert.equal((await handlers.handleAzureAuthStatus(hostRequest({ ...progress, profileId: 'other' }))).status, 404);
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => '' });
  assert.equal((await handlers.handleCancelAzureOperation(request({}, 'owner', { operationId }))).status, 503);
  assert.deepEqual((await read()).jsonBody, { ...waiting.jsonBody, phase: 'cancelling' });
  assert.equal((await handlers.handleAzureAuthStatus(hostRequest(progress))).status, 200);
  assert.deepEqual((await read()).jsonBody, { ...waiting.jsonBody, phase: 'cancelling' });
  globalThis.fetch = async () => ({ ok: true, status: 202 });
  assert.equal((await handlers.handleCancelAzureOperation(request({}, 'owner', { operationId }))).status, 202);
  assert.equal((await handlers.handleAzureAuthStatus(hostRequest({ ...progress, status: 'succeeded' }))).status, 200);
  assert.deepEqual((await read()).jsonBody, { operationId, hostId: 'pc', profileId: 'team',
    expiresAt: started.jsonBody.expiresAt, status: 'succeeded' });
  assert.equal((await handlers.handleCancelAzureOperation(request({}, 'owner', { operationId }))).status, 409);
});

test('Phase 2 rejects offline hosts, invalid IDs and every native-profile mutation', async () => {
  const store = setup();
  await store.upsertHost({ hostId: 'pc' });
  for (const profileId of ['default', '../team', 'Upper']) {
    assert.equal((await handlers.handleAzureLogin(request({ profileId }, 'owner', { hostId: 'pc' }))).status, 400);
  }
  assert.equal((await handlers.handleAzureLogin(request({ profileId: 'team' }, 'owner', { hostId: '../pc' }))).status, 404);
  store.hosts.get('pc').lastSeenAt = '2020-01-01T00:00:00Z';
  assert.equal((await handlers.handleAzureLogin(request({ profileId: 'team' }, 'owner', { hostId: 'pc' }))).status, 409);
});

test('Azure changes notify only fresh same-machine siblings, which authenticate the re-probe', async (t) => {
  const store = setup(), deliveries = [], recipients = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    deliveries.push(JSON.parse(init.body));
    recipients.push(new URL(url).pathname);
    return { ok: true, status: 202 };
  });
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://unit.test;AccessKey=dummy-test-key';
  t.after(() => delete process.env.WEB_PUBSUB_CONNECTION_STRING);
  const group = `mg_${'a'.repeat(32)}`;
  for (const [hostId, machineGroupId] of [['pc', group], ['other', group], ['disabled', group], ['offline', group], ['remote', `mg_${'b'.repeat(32)}`]]) {
    await store.upsertHost({ hostId, machineGroupId });
  }
  await store.saveAgentNode({ agentId: 'disabled', enabled: false });
  store.hosts.get('offline').lastSeenAt = '2020-01-01T00:00:00Z';
  for (const action of ['login', 'set-subscription', 'logout', 'refresh']) {
    const start = action === 'login' ? handlers.handleAzureLogin : handlers.handleAzureAction;
    const profileId = action === 'refresh' ? 'default' : 'team';
    const started = await start(request({ profileId, action, subscriptionId: UUID }, 'owner', { hostId: 'pc' }));
    assert.equal(started.status, 202);
    const { operationId } = started.jsonBody;
    const claim = (hostId, type) => handlers.handleValidateAzureCommand({ ...hostRequest({}, hostId),
      url: `https://hub/api/hosts/azure/command?operationId=${operationId}&profileId=${profileId}&type=${type}` });
    const command = deliveries.at(-1);
    assert.equal((await claim('other', 'azure.auth_refresh')).status, 404, 'not authorized before completion');
    assert.equal((await claim('pc', command.type)).status, 200);
    const status = hostRequest({ operationId, profileId, status: 'succeeded', profile: { ...summary().profiles[0], profileId } });
    const before = deliveries.length;
    assert.equal((await handlers.handleAzureAuthStatus(status)).status, 200);
    assert.equal((await handlers.handleAzureAuthStatus(status)).status, 200);
    if (action === 'refresh') {
      assert.equal(deliveries.length, before, 'a probe does not cascade');
      continue;
    }
    assert.equal(deliveries.length, before + 1, 'completion fanout is not repeated by a duplicate receipt');
    assert.deepEqual(deliveries.at(-1).payload, { operationId, profileId });
    assert.equal(deliveries.at(-1).hostId, 'other');
    assert.equal(deliveries.at(-1).type, 'azure.auth_refresh');
    assert.match(recipients.at(-1), /\/users\/host%3Aother\/:send$/);
    assert.equal((await claim('pc', 'azure.auth_refresh')).status, 404);
    assert.equal((await claim('other', 'azure.auth_refresh')).status, 200);
  }
});

test('durable Azure operation slots and concurrent ETag claims agree across storage instances', async () => {
  setup();
  const rows = new Map();
  let revision = 0;
  const table = {
    async getEntity(partition, key) {
      const row = rows.get(`${partition}:${key}`);
      if (!row) throw { statusCode: 404 };
      return structuredClone(row);
    },
    async submitTransaction(actions) {
      for (const [action, row, , options] of actions) {
        const old = rows.get(`${row.partitionKey}:${row.rowKey}`);
        if (action === 'create' && old) throw { statusCode: 409 };
        if (action === 'update' && old?.etag !== options.etag) throw { statusCode: 412 };
      }
      for (const [, row] of actions) rows.set(`${row.partitionKey}:${row.rowKey}`, { ...row, etag: String(++revision) });
    },
    async updateEntity(row, mode, options) {
      assert.equal(mode, 'Replace');
      const key = `${row.partitionKey}:${row.rowKey}`;
      if (rows.get(key)?.etag !== options.etag) throw { statusCode: 412 };
      rows.set(key, { ...row, etag: String(++revision) });
    },
  };
  const stores = [0, 1].map(() => Object.assign(Object.create(AzureStorageStore.prototype), { sessionsTable: table, _ensureInit: async () => {} }));
  const record = { operationId: UUID, hostId: 'pc', profileId: 'team', expiresAt: new Date(Date.now() + 60000).toISOString(),
    state: { status: 'pending' }, claimed: false };
  const concurrent = await Promise.all(stores.map((store, i) => store.createAzureOperation({ ...record,
    operationId: `00000000-0000-0000-0000-00000000000${i}` })));
  assert.equal(concurrent.filter(Boolean).length, 1);
  const operationId = concurrent.find(Boolean).operationId;
  assert.equal((await stores[1].getAzureOperation(operationId)).profileId, 'team');
  const claims = await Promise.all(stores.map((store) => store.updateAzureOperation(operationId, (current) => {
    if (current.claimed) return null;
    return { ...current, claimed: true };
  })));
  assert.equal(claims.filter(Boolean).length, 1);
  await stores[0].updateAzureOperation(operationId, (current) => ({ ...current, state: { status: 'succeeded' } }));
  assert.ok(await stores[1].createAzureOperation(record));
  assert.equal(await stores[0].getAzureOperation(operationId), null);
  table.getEntity = async () => { throw { statusCode: 503 }; };
  await assert.rejects(stores[0].getAzureOperation(UUID), (error) => error.statusCode === 503);
});

test('Azure expiry, pre-claim cancellation and transport failures fail closed', async (t) => {
  const store = setup(), originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 202 });
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://unit.test;AccessKey=dummy-test-key';
  t.after(() => { globalThis.fetch = originalFetch; delete process.env.WEB_PUBSUB_CONNECTION_STRING; });
  await store.upsertHost({ hostId: 'pc' });
  const start = () => handlers.handleAzureLogin(request({ profileId: 'team' }, 'owner', { hostId: 'pc' }));
  let operationId = (await start()).jsonBody.operationId;
  const cancel = await handlers.handleCancelAzureOperation(request({}, 'owner', { operationId }));
  assert.equal(cancel.status, 202);
  assert.equal((await store.getAzureOperation(operationId)).state.status, 'cancelled');
  operationId = (await start()).jsonBody.operationId;
  await store.updateAzureOperation(operationId, (current) => ({ ...current, expiresAt: '2020-01-01T00:00:00Z', cancelRequested: true }));
  const expired = await handlers.handleGetAzureOperation(request({}, 'owner', { operationId }));
  assert.equal(expired.jsonBody.status, 'timed_out');
  assert.equal(expired.jsonBody.phase, undefined);
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => 'Bearer SECRET' });
  assert.equal((await start()).status, 503);
  const owner2 = { memberId: 'owner2', role: 'owner', allowedHosts: ['*'] };
  process.env.HUB_MEMBERS_JSON = JSON.stringify([...JSON.parse(process.env.HUB_MEMBERS_JSON), owner2]);
  assert.equal((await handlers.handleGetAzureOperation(request({}, 'owner2', { operationId }))).status, 404);
});

test('Azure client selections cannot override bindings or impersonate another owner', async () => {
  const store = setup();
  const members = JSON.parse(process.env.HUB_MEMBERS_JSON);
  members.push({ memberId: 'other-owner', role: 'owner', allowedHosts: ['*'] });
  process.env.HUB_MEMBERS_JSON = JSON.stringify(members);
  await store.saveAzureConfig('owner', { bindings: { 'example-org/repo': { profileId: 'bound' } } });
  const room = await store.createSession({
    memberId: 'owner', hostId: 'pc', kind: 'room',
    projectRepo: { repo: 'example-org/repo' }, azureProfileId: 'injected',
  });
  const work = await store.createWorkOrder(room.sessionId, {
    workOrderId: 'other-owner-task', nodes: {}, configSnapshot: {},
    createdBy: { memberId: 'other-owner' },
  });
  const event = await prepareAzureEnvelope(store, 'pc', {
    type: 'room.work_order', sessionId: room.sessionId, payload: { workOrder: work },
  });
  assert.equal(event.payload.azureContext, undefined);
  const own = await prepareAzureEnvelope(store, 'pc', {
    type: 'turn.start', sessionId: room.sessionId,
    payload: { member: { memberId: 'owner' }, azureContext: { profileId: 'injected' }, azureProfileId: 'injected' },
  });
  assert.deepEqual(own.payload.azureContext, { profileId: 'bound' });
  for (const memberId of ['family', 'kid', 'other-owner']) {
    const forbidden = await prepareAzureEnvelope(store, 'pc', {
      type: 'turn.start', sessionId: room.sessionId, payload: { member: { memberId, role: 'owner' } },
    });
    assert.equal(forbidden.payload.azureContext, undefined);
  }
});

test('exact Azure bindings win over owner wildcards; an Owner can switch or clear a direct-session override', async () => {
  const store = setup();
  await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli',
    workspaceTree: [{ workspaceId: 'ws', path: 'C:\\repo', git: { repo: 'example-org/repo' }, sessions: [{ sessionId: 'native-watch' }] }] });
  const config = await handlers.handlePutAzureBindings(request({ bindings: {
    'Example-Org/*': { profileId: 'wild', accessToken: 'SECRET' },
    'example-org/repo': { profileId: 'exact', tenantId: UUID, subscriptionId: UUID },
  } }));
  assert.equal(config.status, 200);
  assert.doesNotMatch(JSON.stringify(config), /SECRET|accessToken/);
  assert.deepEqual(azure.resolveAzureBindingForRepo(config.jsonBody, 'example-org/second'), { profileId: 'wild' });
  assert.equal(azure.resolveAzureBindingForRepo(config.jsonBody, 'other-org/repo'), null);
  assert.equal(azure.resolveAzureBindingForRepo(config.jsonBody, 'example-org/*'), null, 'wildcard is not a target repo');
  for (const key of ['*/repo', 'example-org/re*', 'example-org/..']) {
    assert.throws(() => azure.sanitizeAzureConfig({ bindings: { [key]: { profileId: 'wild' } } }), /Invalid Azure/);
  }
  const { jsonBody: { session } } = await handleCreateSession(request({ hostId: 'pc', workspaceId: 'ws', azureProfileId: 'personal' }));
  const turn = async () => (await prepareAzureEnvelope(store, 'pc', {
    type: 'turn.start', sessionId: session.sessionId, payload: { azureSubscriptionId: UUID },
  })).payload;
  assert.deepEqual(await turn(), { azureContext: { profileId: 'personal' } });
  const patch = (body, member = 'owner', sessionId = session.sessionId) => handleUpdateSession(request(body, member, { sessionId }));
  assert.equal((await patch({ azureProfileId: 'default' }, 'family')).status, 403);
  assert.equal((await patch({ azureProfileId: '../native' })).status, 400);
  assert.equal((await patch({ azureSubscriptionId: UUID })).status, 400);
  assert.equal((await patch({ azureProfileId: 'team', azureSubscriptionId: UUID })).status, 200);
  assert.deepEqual((await turn()).azureContext, { profileId: 'team', subscriptionId: UUID });
  const watch = await store.createSession({ memberId: 'owner', hostId: 'pc', dshSessionId: 'native-watch' });
  assert.equal((await patch({ azureProfileId: 'team' }, 'owner', watch.sessionId)).status, 403);
  const listed = await handlers.handleListAzureSessions(request({}, 'owner', { hostId: 'pc' }));
  assert.deepEqual(listed.jsonBody.sessions.map(({ sessionId, azureProfileId }) => [sessionId, azureProfileId]), [[session.sessionId, 'team']]);
  assert.equal((await patch({ azureProfileId: null })).status, 200);
  assert.deepEqual((await turn()).azureContext, { profileId: 'exact', tenantId: UUID, subscriptionId: UUID });
});

test('Azure strict profiles, credential-free allowlist and owner-only heartbeat visibility', async () => {
  const store = setup();
  for (const id of ['../work', 'Work', 'a/b', '', 'a'.repeat(33)]) {
    assert.equal(azure.isValidProfileId(id), false);
  }
  assert.equal(azure.isValidProfileId('default'), true);
  const clean = azure.sanitizeAzureAuth(summary());
  assert.ok(!JSON.stringify(clean).includes('SECRET'));
  assert.equal(clean.profiles[0].profileId, 'work');
  const many = summary();
  many.profiles[0].subscriptions = Array.from({ length: 20 }, (_, i) => ({
    id: `12345678-1234-1234-1234-${String(i).padStart(12, '0')}`, name: 'Subscription',
  }));
  assert.equal(azure.sanitizeAzureAuth(many).profiles[0].subscriptions.length, 10);
  await handleHostHeartbeat(hostRequest({ azureAuth: summary() }));
  const hb = (await store.listHosts()).find((host) => host.hostId === 'pc');
  assert.ok(!JSON.stringify(hb.azureAuth).includes('SECRET'));
  for (const member of [null, { role: 'family' }, { role: 'kid' }]) {
    assert.equal(mergeAgentWithHeartbeat(null, hb, Date.now(), member).azureAuth, undefined);
  }
  assert.equal(mergeAgentWithHeartbeat(null, hb, Date.now(), { role: 'owner' }).azureAuth.profiles.length, 1);
});

test('Azure bindings normalize repositories, reject traversal and UUID impostors; stores isolate and sanitize', async () => {
  const store = setup();
  const config = { bindings: { 'Example-Org/Repo': { profileId: 'work', subscriptionId: UUID, token: 'SECRET' } }, token: 'SECRET' };
  await store.saveAzureConfig('owner', config);
  const saved = await store.getAzureConfig('owner');
  assert.deepEqual(saved, { bindings: { 'example-org/repo': { profileId: 'work', subscriptionId: UUID } } });
  assert.equal(await store.getAzureConfig('family'), null);
  assert.equal(azure.normalizeRepo('Example-Org/.github'), 'example-org/.github');
  assert.deepEqual(azure.resolveAzureBindingForRepo(saved, 'EXAMPLE-ORG/REPO'), { profileId: 'work', subscriptionId: UUID });
  assert.deepEqual(azure.resolveAzureBindingForRepo(saved.bindings, 'EXAMPLE-ORG/REPO'), { profileId: 'work', subscriptionId: UUID });
  assert.equal(azure.resolveAzureBindingForRepo(saved.bindings, 'example-org/unbound'), null);
  assert.equal(azure.resolveAzureBindingForRepo(null, 'example-org/repo'), null);
  for (const bindings of [{ '../repo': { profileId: 'work' } }, { 'o/r': { profileId: '../p' } }, { 'o/r': { profileId: 'work', tenantId: 'evil' } }]) {
    assert.throws(() => azure.sanitizeAzureConfig({ bindings }));
  }
  const table = Object.create(AzureStorageStore.prototype);
  const rows = new Map();
  table._ensureInit = async () => {};
  table.sessionsTable = {
    upsertEntity: async (entity) => rows.set(entity.rowKey, structuredClone(entity)),
    getEntity: async (_partition, id) => {
      if (!rows.has(id)) throw { statusCode: 404 };
      return rows.get(id);
    },
  };
  await table.saveAzureConfig('owner', config);
  assert.deepEqual(await table.getAzureConfig('owner'), saved);
  assert.equal(await table.getAzureConfig('family'), null);
  table.sessionsTable.getEntity = async () => { throw { statusCode: 503 }; };
  await assert.rejects(table.getAzureConfig('owner'), (error) => error.statusCode === 503);
});

test('Azure API config response uses sanitized metadata and config replacement rejects bad bindings', async () => {
  const store = setup();
  await store.upsertHost({ hostId: 'pc', azureAuth: summary() });
  const put = await handlers.handlePutAzureBindings(request({ bindings: { 'Example-Org/Repo': { profileId: 'work', token: 'SECRET' } }, token: 'SECRET' }));
  assert.equal(put.status, 200);
  const get = await handlers.handleGetAzureConfig(request());
  assert.equal(get.headers['Cache-Control'], 'no-store');
  assert.equal(get.jsonBody.bindings['example-org/repo'].profileId, 'work');
  assert.equal(get.jsonBody.hosts[0].azureAuth.profiles[0].profileId, 'work');
  assert.ok(!JSON.stringify(get.jsonBody).includes('SECRET'));
  assert.equal((await handlers.handlePutAzureBindings(request({ bindings: { 'example-org/repo': { profileId: '../p' } } }))).status, 400);
  assert.equal((await store.getAzureConfig('owner')).bindings['example-org/repo'].profileId, 'work');
});

test('Azure direct sends and durable fallback share the same allowlisted task context', async () => {
  const store = setup();
  await store.saveAzureConfig('owner', { bindings: { 'example-org/repo': { profileId: 'work' } } });
  const session = await store.createSession({ memberId: 'owner', hostId: 'pc', kind: 'room', projectRepo: { repo: 'example-org/repo' } });
  const child = await store.createSession({ memberId: 'owner', hostId: 'pc', workOrderRoomId: session.sessionId });
  assert.deepEqual(child.azureContext, { profileId: 'work' });
  const originalFetch = globalThis.fetch;
  const messages = [];
  globalThis.fetch = async (_url, init) => { messages.push(JSON.parse(init.body)); return { ok: true, status: 202 }; };
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://unit.test;AccessKey=dummy-test-key';
  try {
    const { sendToGroup } = require('../src/lib/webPubSub');
    for (const type of ['turn.start', 'room.work_order']) {
      await sendToGroup({ group: 'host:pc', message: { type, sessionId: child.sessionId, payload: { azureContext: { profileId: '../bad', token: 'SECRET' } } } });
      assert.deepEqual(messages.at(-1).payload.azureContext, { profileId: 'work' });
    }
    await store.enqueuePendingTurn('pc', 'resume', { type: 'turn.start', turnId: 'resume', sessionId: child.sessionId, payload: {} });
    assert.deepEqual((await store.listPendingTurns('pc'))[0].envelope.payload.azureContext, { profileId: 'work' });
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  }
});

test('Azure work-order fanout resolves the targeted host execution session', async () => {
  const store = setup();
  const room = await store.createSession({ memberId: 'owner', hostId: 'pc', kind: 'room' });
  const a = await store.createSession({ memberId: 'owner', hostId: 'pc', workOrderId: 'fanout', azureContext: { profileId: 'account-a' } });
  const b = await store.createSession({ memberId: 'owner', hostId: 'other', workOrderId: 'fanout', azureContext: { profileId: 'account-b' } });
  const work = await store.createWorkOrder(room.sessionId, {
    workOrderId: 'fanout', nodes: { pc: { execSessionId: a.sessionId }, other: { execSessionId: b.sessionId } },
  });
  const event = await prepareAzureEnvelope(store, 'other', {
    type: 'room.work_order', sessionId: room.sessionId, payload: { workOrder: work },
  });
  assert.deepEqual(event.payload.azureContext, { profileId: 'account-b' });
});

test('Azure directory preserves private-data-free CLI readiness through capability compaction', async (t) => {
  const store = setup();
  const inventory = summary();
  const tenantId = '98765432-4321-4321-4321-210987654321';
  const profile = { ...inventory.profiles[0], profileId: 'azure-private-profile', tenantId };
  const signedOut = { profileId: 'signed-out', status: 'auth_required' };
  const states = [
    { az: 'auth:2', azureAuth: { ...inventory, profiles: [profile, { ...profile, profileId: 'team' }, signedOut] } },
    { az: 'installed', azureAuth: { cliAvailable: true, profiles: [signedOut, { profileId: 'failed', status: 'error' }] } },
    { az: null, azureAuth: { cliAvailable: false, profiles: [] } },
    { az: null },
  ];
  const expected = new Map();
  const privateValues = [UUID, tenantId, profile.user, profile.profileId, inventory.accessToken];
  async function addHost(index) {
    const hostId = `pc-${index}`;
    const { az, azureAuth } = states[index % states.length];
    expected.set(hostId, az);
    const adapterType = Math.floor(index / states.length) % 2 ? 'copilot-cli' : 'dsh';
    await store.saveAgentNode({ agentId: hostId, adapterType, allowedMembers: ['*'] });
    await store.upsertHost({
      hostId, adapterType,
      ...(azureAuth ? { azureAuth } : {}),
      controlPlane: { toolchains: { az: '2.67' } },
      workspaceTree: [{
        workspaceId: 'project', path: `/fixtures/${'项目目录/'.repeat(55)}${hostId}`, git: { repo: 'owner/project' },
      }],
    });
  }
  function assertReadiness(directory, { includeAzureMetadata = false } = {}) {
    assert.equal(directory.status, 200);
    const { agents } = directory.jsonBody;
    assert.deepEqual(new Map(agents.map((agent) => [agent.hostId, agent.controlPlane.toolchains.az])), expected);
    if (!includeAzureMetadata) assert.ok(agents.every((agent) => !Object.hasOwn(agent, 'azureAuth')));
    const publicData = includeAzureMetadata ? agents.map((agent) => agent.controlPlane.toolchains) : directory.jsonBody;
    const serialized = JSON.stringify(publicData);
    for (const value of privateValues) assert.ok(!serialized.includes(value), `Azure metadata leaked: ${value}`);
    const bytes = Buffer.byteLength(JSON.stringify({ ok: true, httpStatus: 200, ...directory.jsonBody }));
    assert.ok(bytes < 16000, `directory tool response is ${bytes} UTF-8 bytes`);
    return bytes;
  }

  for (let index = 0; index < states.length; index++) await addHost(index);
  const full = await handleSuperMasterDirectory(request());
  assertReadiness(full, { includeAzureMetadata: true });
  assert.equal(full.jsonBody.azureMetadataTruncated, undefined);
  const { azureAuth } = full.jsonBody.agents.find((agent) => agent.hostId === 'pc-0');
  assert.deepEqual(Object.keys(azureAuth).sort(), ['checkedAt', 'cliAvailable', 'profiles']);
  assert.deepEqual(Object.keys(azureAuth.profiles[0]).sort(), ['profileId', 'status', 'subscriptionId', 'subscriptionName', 'tenantId', 'user']);

  for (let index = states.length; index < 18; index++) await addHost(index);
  const room = await store.createSession({ memberId: 'owner', hostId: 'pc-0', kind: 'room', participants: ['pc-0'] });
  await store.createWorkOrder(room.sessionId, { workOrderId: 'active', status: 'running', title: 'Active', ownerKind: 'super_master', nodes: {}, configSnapshot: {} });
  const ownerDirectory = await handleSuperMasterDirectory(request());
  const bytes = assertReadiness(ownerDirectory);
  assert.equal(ownerDirectory.jsonBody.azureMetadataTruncated, true);
  assert.equal(ownerDirectory.jsonBody.agentCapabilitiesCompacted, true);
  assert.ok(ownerDirectory.jsonBody.activeWorkOrders.some((item) => item.workOrderId === 'active'));
  assert.ok(ownerDirectory.jsonBody.delegatedWorkOrders.some((item) => item.workOrderId === 'active'));
  for (const memberId of ['family', 'kid']) assertReadiness(await handleSuperMasterDirectory(request({}, memberId)));
  t.diagnostic(`compacted owner directory: ${bytes} UTF-8 bytes (including bridge fields)`);
});

test('Azure table heartbeat persistence sanitizes inventory and preserves it when omitted', async () => {
  setup();
  const table = Object.create(AzureStorageStore.prototype);
  table._ensureInit = async () => {};
  let entity = null;
  table.hostsTable = {
    getEntity: async () => { if (!entity) throw { statusCode: 404 }; return entity; },
    upsertEntity: async (value) => { entity = structuredClone(value); },
  };
  const saved = await table.upsertHost({ hostId: 'pc', azureAuth: summary() });
  assert.ok(!JSON.stringify(saved).includes('SECRET'));
  const next = await table.upsertHost({ hostId: 'pc' });
  assert.deepEqual(next.azureAuth, saved.azureAuth);
});

test('Azure work-order dispatch and retry freeze resolved profiles on both adapter types', async () => {
  for (const adapterType of ['dsh', 'copilot-cli']) {
    const override = adapterType === 'copilot-cli' ? { azureProfileId: 'task', azureSubscriptionId: UUID } : {};
    const expected = override.azureProfileId ? { profileId: 'task', subscriptionId: UUID } : { profileId: 'bound' };
    const store = setup();
    await store.saveAgentNode({ agentId: 'pc', adapterType, allowedMembers: ['*'] });
    await store.upsertHost({
      hostId: 'pc', adapterType,
      workspaceTree: [{ workspaceId: 'ws', title: 'Repo', path: 'C:\\repo', git: { repo: 'example-org/repo' }, sessions: [] }],
    });
    await store.saveAzureConfig('owner', { bindings: { 'example-org/repo': { profileId: 'bound' } } });
    const room = await store.createSession({
      memberId: 'owner', hostId: 'pc', kind: 'room', participants: ['pc'], projectRepo: { repo: 'example-org/repo', ref: 'main' },
    });
    const result = await handleCreateWorkOrder(request({
      title: 'Deployment', prompt: 'Check deployment', targetHostId: 'pc', executionMode: 'hitl',
      ...override,
    }, 'owner', { sessionId: room.sessionId }));
    assert.equal(result.status, 201, JSON.stringify(result.jsonBody));
    const work = result.jsonBody.workOrder;
    const child = await store.getSession(work.nodes.pc.execSessionId);
    assert.deepEqual(child.azureContext, expected);
    assert.equal(work.configSnapshot.azureProfileId, undefined);
    let pending = await store.listPendingTurns('pc');
    assert.deepEqual(pending[0].envelope.payload.azureContext, expected);
    const event = await prepareAzureEnvelope(store, 'pc', {
      type: 'room.work_order', sessionId: room.sessionId, payload: { workOrder: work },
    });
    assert.deepEqual(event.payload.azureContext, expected);
    await store.mutateWorkOrder(room.sessionId, work.workOrderId, (latest) => ({
      patch: { status: 'failed', nodes: { ...latest.nodes, pc: { ...latest.nodes.pc, status: 'failed', execSessionId: '' } } },
    }));
    await store.updateSession(room.sessionId, { azureProfileId: 'changed', azureContext: { profileId: 'changed' } });
    await store.saveAzureConfig('owner', { bindings: { 'example-org/repo': { profileId: 'changed' } } });
    const retryFor = (memberId) => handleRetryWorkOrder(request({}, memberId, { sessionId: room.sessionId, workOrderId: work.workOrderId }));
    const members = JSON.parse(process.env.HUB_MEMBERS_JSON);
    process.env.HUB_MEMBERS_JSON = JSON.stringify([...members, { memberId: 'other-owner', role: 'owner', allowedHosts: ['*'] }]);
    assert.equal((await retryFor('other-owner')).status, 403, "cannot copy another owner's frozen profile into a replacement execution session");
    const retry = await retryFor('owner');
    assert.equal(retry.status, 202);
    pending = await store.listPendingTurns('pc');
    for (const item of pending) assert.deepEqual(item.envelope.payload.azureContext, expected);
  }
});

test('explicit Azure continuations use only the authorized source snapshot unless the owner supplies an override', async (t) => {
  for (const [label, bindings, override, expected] of [
    ['explicit subscription', {}, { azureProfileId: 'staging', azureSubscriptionId: UUID }, { profileId: 'staging', subscriptionId: UUID }],
    ['repository binding with tenant', { 'example-org/repo': { profileId: 'staging', subscriptionId: UUID, tenantId: UUID } }, {},
      { profileId: 'staging', subscriptionId: UUID, tenantId: UUID }],
    ['no binding', {}, {}, undefined],
    ['intentional replacement override', {}, { azureProfileId: 'staging', azureSubscriptionId: UUID }, { profileId: 'selected' }],
  ]) {
    await t.test(label, async () => {
      const store = setup();
      await store.saveAgentNode({ agentId: 'pc', adapterType: 'copilot-cli', allowedMembers: ['*'] });
      await store.upsertHost({ hostId: 'pc', adapterType: 'copilot-cli',
        workspaceTree: [{ workspaceId: 'ws', path: 'C:\\repo', git: { repo: 'example-org/repo' } }] });
      await store.saveAzureConfig('owner', { bindings });
      const room = await store.createSession({
        memberId: 'owner', hostId: 'pc', kind: 'room', participants: ['pc'], projectRepo: { repo: 'example-org/repo' },
      });
      const create = (fields, memberId) => handleCreateWorkOrder(request({
        prompt: 'Check deployment', targetHostId: 'pc', executionMode: 'hitl', ...fields,
      }, memberId, { sessionId: room.sessionId }));
      const source = await create(override);
      assert.equal(source.status, 201, JSON.stringify(source.jsonBody));
      const workOrderId = source.jsonBody.workOrder.workOrderId;
      const continuationOf = { roomId: room.sessionId, workOrderId };
      await store.mutateWorkOrder(room.sessionId, workOrderId, (latest) => ({
        patch: { status: 'failed', nodes: { pc: { ...latest.nodes.pc, status: 'failed' } } },
      }));
      await store.updateSession(room.sessionId, { azureProfileId: 'new-session-selection' });
      await store.saveAzureConfig('owner', { bindings: { 'example-org/repo': { profileId: 'prod' } } });
      assert.equal((await create({ continuationOf, azureProfileId: '../invalid' })).status, 400);
      assert.equal((await create({ continuationOf, azureProfileId: 'selected' }, 'family')).status, 403);
      if (expected) {
        const members = JSON.parse(process.env.HUB_MEMBERS_JSON);
        process.env.HUB_MEMBERS_JSON = JSON.stringify([...members, { memberId: 'other-owner', role: 'owner', allowedHosts: ['*'] }]);
        assert.equal((await create({ continuationOf }, 'other-owner')).status, 403);
      }
      const child = await create({ continuationOf, prompt: 'Continue deployment',
        azureContext: { profileId: 'spoofed' },
        ...(label === 'intentional replacement override' ? { azureProfileId: 'selected' } : {}),
      });
      assert.equal(child.status, 201, JSON.stringify(child.jsonBody));
      const order = child.jsonBody.workOrder;
      assert.deepEqual(order.configSnapshot.nodes.pc.azureContext, expected);
      assert.deepEqual((await store.getSession(order.nodes.pc.execSessionId)).azureContext, expected);
      assert.deepEqual((await store.getPendingTurn('pc', order.nodes.pc.turnId)).envelope.payload.azureContext, expected);
    });
  }
});

test('Azure directory preserves the minimum active ledger and fails explicitly only when irreducible', async () => {
  const store = setup();
  await store.saveAgentNode({ agentId: 'pc' });
  const room = await store.createSession({ memberId: 'owner', hostId: 'pc', kind: 'room', participants: ['pc'] });
  for (let index = 0; index < 120; index++) {
    await store.createWorkOrder(room.sessionId, { workOrderId: `live-${index}`, status: 'running', title: 'Active', nodes: {}, configSnapshot: {} });
  }
  const response = await handleSuperMasterDirectory(request());
  assert.equal(response.status, 200);
  assert.equal(response.jsonBody.activeWorkOrders.length, 120);
  assert.equal(response.jsonBody.directoryMetadataTruncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(response.jsonBody)) < 16000);
  for (let index = 120; index < 300; index++) {
    await store.createWorkOrder(room.sessionId, { workOrderId: `live-${index}`, status: 'running', title: 'Active'.repeat(20) });
  }
  const irreducible = await handleSuperMasterDirectory(request());
  assert.equal(irreducible.status, 413);
  assert.equal(irreducible.jsonBody.code, 'DIRECTORY_BUDGET_EXCEEDED');
  assert.ok(Buffer.byteLength(JSON.stringify(irreducible.jsonBody)) < 16000);
  assert.equal((await store.listWorkOrders(room.sessionId, 200, { includeAll: true })).length, 300);
});

test('Azure owner-room notifications cannot resolve owner bindings for family-created failed tasks', async () => {
  const store = setup();
  const room = await store.createSession({ memberId: 'owner', hostId: 'pc', kind: 'room', azureProfileId: 'private' });
  const work = await store.createWorkOrder(room.sessionId, {
    workOrderId: 'family-task', status: 'failed', nodes: {}, configSnapshot: {},
    createdBy: { memberId: 'family', role: 'owner' },
  });
  const event = await prepareAzureEnvelope(store, 'pc', { type: 'room.work_order', sessionId: room.sessionId, payload: { workOrder: work } });
  assert.equal(event.payload.azureContext, undefined);
});

test('Azure task provenance binds the entire durable owner turn, not browser-supplied prompt or role', async () => {
  const store = setup();
  await store.saveAgentNode({ agentId: 'pc' });
  await store.saveAzureConfig('owner', { bindings: { 'example-org/repo': { profileId: 'work' } } });
  const session = await store.createSession({ memberId: 'owner', hostId: 'pc', kind: 'room', projectRepo: { repo: 'example-org/repo' } });
  const validate = (sessionId, turnId, hostId = 'pc') => handlers.handleAzureTaskContext({
    ...hostRequest({}, hostId),
    url: `https://unit.test/api/hosts/azure/task-context?${new URLSearchParams({ sessionId, turnId, prompt: 'SECRET', role: 'owner' })}`,
  });
  assert.equal((await validate(session.sessionId, 'forged')).status, 404);
  for (let index = 0; index < 60; index++) {
    await store.enqueuePendingTurn('pc', `earlier-${index}`, {
      type: 'turn.start', sessionId: session.sessionId, turnId: `earlier-${index}`, payload: {},
    });
  }
  await store.enqueuePendingTurn('pc', 'owner-turn', {
    type: 'turn.start', hostId: 'pc', sessionId: session.sessionId, turnId: 'owner-turn',
    payload: { prompt: 'Owner approved prompt', executionMode: 'readonly', member: { memberId: 'owner', role: 'owner' } },
  });
  assert.equal((await validate(session.sessionId, 'owner-turn', 'other')).status, 404);
  assert.equal((await validate('wrong-session', 'owner-turn')).status, 404);
  const approved = await validate(session.sessionId, 'owner-turn');
  assert.equal(approved.status, 200);
  assert.deepEqual(approved.jsonBody.azureContext, { profileId: 'work' });
  assert.equal(approved.jsonBody.envelope.payload.prompt, 'Owner approved prompt');
  assert.equal(approved.jsonBody.envelope.payload.executionMode, 'readonly');
  assert.ok(!JSON.stringify(approved.jsonBody).includes('SECRET'));
  await store.ackPendingTurn('pc', 'owner-turn');
  assert.equal((await validate(session.sessionId, 'owner-turn')).status, 404);
  const familySession = await store.createSession({ memberId: 'family', hostId: 'pc' });
  await store.enqueuePendingTurn('pc', 'family-turn', {
    type: 'turn.start', sessionId: familySession.sessionId, turnId: 'family-turn',
    payload: { azureContext: { profileId: 'work' }, member: { memberId: 'family', role: 'owner' } },
  });
  assert.equal((await validate(familySession.sessionId, 'family-turn')).status, 403);
});

test('Azure task-context returns null for registered unbound owner turns and table lookup is direct and fail-closed', async () => {
  const store = setup();
  await store.saveAgentNode({ agentId: 'pc' });
  const session = await store.createSession({ memberId: 'owner', hostId: 'pc' });
  await store.enqueuePendingTurn('pc', 'plain', { type: 'turn.start', sessionId: session.sessionId, turnId: 'plain', payload: { prompt: 'Plain task' } });
  const req = {
    ...hostRequest({}),
    url: `https://unit.test/api/hosts/azure/task-context?${new URLSearchParams({ sessionId: session.sessionId, turnId: 'plain' })}`,
  };
  assert.equal((await handlers.handleAzureTaskContext(req)).jsonBody.azureContext, null);
  const record = await store.getPendingTurn('pc', 'plain');
  const table = Object.create(AzureStorageStore.prototype);
  table._ensureInit = async () => {};
  table.messagesTable = {
    getEntity: async (partitionKey, rowKey) => {
      assert.equal(partitionKey, 'pendingTurn:pc');
      assert.equal(rowKey, 'plain');
      return { payloadJson: JSON.stringify(record), expiresAt: record.expiresAt };
    },
  };
  assert.deepEqual(await table.getPendingTurn('pc', 'plain'), record);
  table.messagesTable.getEntity = async () => { throw { statusCode: 404 }; };
  assert.equal(await table.getPendingTurn('pc', 'unknown'), null);
  table.messagesTable.getEntity = async () => { throw { statusCode: 503 }; };
  await assert.rejects(table.getPendingTurn('pc', 'plain'), (error) => error.statusCode === 503);
});

test('Azure ordinary delegated sessions resolve the parent repository live instead of inheriting stale context', async () => {
  const store = setup();
  await store.upsertHost({
    hostId: 'pc',
    workspaceTree: [{ workspaceId: 'ws', path: 'C:\\repo', git: { repo: 'example-org/repo' }, sessions: [] }],
  });
  await store.saveAzureConfig('owner', { bindings: { 'example-org/repo': { profileId: 'old-account' } } });
  const parent = await store.createSession({ memberId: 'owner', hostId: 'pc', workspaceId: 'ws' });
  const child = await store.createSession({ memberId: 'owner', hostId: 'other', sourceSessionId: parent.sessionId });
  assert.deepEqual(child.azureContext, { profileId: 'old-account' });
  for (const profileId of ['new-account', null]) {
    await store.saveAzureConfig('owner', { bindings: profileId ? { 'example-org/repo': { profileId } } : {} });
    const next = await prepareAzureEnvelope(store, 'other', { type: 'turn.start', sessionId: child.sessionId, payload: {} });
    assert.deepEqual(next.payload.azureContext, profileId ? { profileId } : undefined);
  }
});

test('Azure work-order notifications without an execution session retain their frozen binding', async () => {
  const store = setup();
  await store.saveAzureConfig('owner', { bindings: { 'example-org/repo': { profileId: 'old-account' } } });
  const room = await store.createSession({ memberId: 'owner', hostId: 'pc', kind: 'room', projectRepo: { repo: 'example-org/repo' } });
  const work = await store.createWorkOrder(room.sessionId, {
    workOrderId: 'frozen', nodes: {},
    configSnapshot: { nodes: { pc: { hostId: 'pc', azureContext: { profileId: 'old-account' } } } },
    createdBy: { memberId: 'owner' },
  });
  for (const profileId of ['new-account', null]) {
    await store.saveAzureConfig('owner', { bindings: profileId ? { 'example-org/repo': { profileId } } : {} });
    const event = await prepareAzureEnvelope(store, 'pc', {
      type: 'room.work_order', sessionId: room.sessionId, payload: { workOrder: work },
    });
    assert.deepEqual(event.payload.azureContext, { profileId: 'old-account' });
  }
});
