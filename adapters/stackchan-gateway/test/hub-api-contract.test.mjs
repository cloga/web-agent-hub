import assert from 'node:assert/strict';
import http from 'node:http';
import Module, { createRequire } from 'node:module';
import test from 'node:test';

import { createStackChanGateway } from '../src/gateway.mjs';
import { createHubClient } from '../src/hubClient.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';

const require = createRequire(import.meta.url);

function installAzureFunctionsFallback() {
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === '@azure/functions') {
      try {
        return origLoad.call(this, request, parent, isMain);
      } catch (err) {
        if (err?.code === 'MODULE_NOT_FOUND') {
          return { app: { http() {} } };
        }
        throw err;
      }
    }
    return origLoad.call(this, request, parent, isMain);
  };
}

function loadHubApiModules() {
  installAzureFunctionsFallback();
  const { signSessionToken } = require('../../../api/src/lib/auth');
  const { MemoryStore, resetStoreForTest } = require('../../../api/src/lib/store');
  const {
    handlePostDeviceHeartbeat,
    handlePostDeviceCommand,
  } = require('../../../api/src/functions/devices');
  const { handleSubmitTurn } = require('../../../api/src/functions/sessionTurnIngress');
  const { handleUploadAttachment } = require('../../../api/src/functions/attachments');
  const { createSessionCrudHandlers } = require('../../../api/src/lib/sessionCrudHandlers');
  const { createListMessagesHandler } = require('../../../api/src/lib/sessionMessageHelpers');
  const { handleStopSession } = require('../../../api/src/lib/sessionControlHandlers');

  const { handleCreateSession } = createSessionCrudHandlers({
    pickRandomLeadHost: () => '',
    reconcileRoomBatchTimeout: async () => null,
  });
  const handleListMessages = createListMessagesHandler({
    reconcileRoomBatchTimeout: async () => null,
    computeRoomBusyMeta: () => ({ busy: false, activeTurnCount: 0 }),
  });

  return {
    signSessionToken,
    MemoryStore,
    resetStoreForTest,
    handlePostDeviceHeartbeat,
    handlePostDeviceCommand,
    handleCreateSession,
    handleSubmitTurn,
    handleListMessages,
    handleStopSession,
    handleUploadAttachment,
  };
}

const hubApi = loadHubApiModules();

function setupHubEnv(t) {
  const env = {
    HUB_SESSION_SECRET: 'test-only-stackchan-contract-secret',
    HUB_MEMBERS_JSON: JSON.stringify([
      { role: 'owner', memberId: 'owner', allowedHosts: ['*'], workspaceKey: 'owner' },
      { role: 'kid', memberId: 'kid', allowedHosts: ['kid-host'], workspaceKey: 'kid' },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'stackchan-gw': 'gw-contract-token-1',
      'compute-host': 'compute-contract-token-1',
      'other-host': 'other-contract-token-1',
      'kid-host': 'kid-contract-token-1',
    }),
  };
  for (const [key, value] of Object.entries(env)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => (prev === undefined ? delete process.env[key] : (process.env[key] = prev)));
  }
  const store = new hubApi.MemoryStore();
  hubApi.resetStoreForTest(store);
  t.after(() => hubApi.resetStoreForTest());
  return store;
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function startRealHubServer(t) {
  const observedRequests = [];

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const method = String(req.method || 'GET').toUpperCase();
      const pathname = parsedUrl.pathname;
      const rawBody = method === 'GET' || method === 'HEAD' ? '' : await readRawBody(req);
      let parsedBody = {};
      if (rawBody) {
        parsedBody = JSON.parse(rawBody);
      }

      observedRequests.push({
        method,
        pathname,
        headers: { ...req.headers },
      });

      const makeRequest = (params = {}) => ({
        method,
        url: parsedUrl.toString(),
        headers: req.headers,
        params,
        json: async () => parsedBody,
      });

      let result = null;
      if (method === 'POST' && pathname === '/api/devices/heartbeat') {
        result = await hubApi.handlePostDeviceHeartbeat(makeRequest());
      } else if (method === 'POST' && /^\/api\/devices\/([^/]+)\/command$/.test(pathname)) {
        const [, deviceId] = pathname.match(/^\/api\/devices\/([^/]+)\/command$/);
        result = await hubApi.handlePostDeviceCommand(makeRequest({ deviceId: decodeURIComponent(deviceId) }));
      } else if (method === 'POST' && pathname === '/api/sessions') {
        result = await hubApi.handleCreateSession(makeRequest());
      } else if (method === 'POST' && /^\/api\/sessions\/([^/]+)\/turns$/.test(pathname)) {
        const [, sessionId] = pathname.match(/^\/api\/sessions\/([^/]+)\/turns$/);
        result = await hubApi.handleSubmitTurn(makeRequest({ sessionId: decodeURIComponent(sessionId) }));
      } else if (method === 'GET' && /^\/api\/sessions\/([^/]+)\/messages$/.test(pathname)) {
        const [, sessionId] = pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/);
        result = await hubApi.handleListMessages(makeRequest({ sessionId: decodeURIComponent(sessionId) }));
      } else if (method === 'POST' && /^\/api\/sessions\/([^/]+)\/stop$/.test(pathname)) {
        const [, sessionId] = pathname.match(/^\/api\/sessions\/([^/]+)\/stop$/);
        result = await hubApi.handleStopSession(makeRequest({ sessionId: decodeURIComponent(sessionId) }));
      } else if (method === 'POST' && /^\/api\/sessions\/([^/]+)\/attachments$/.test(pathname)) {
        const [, sessionId] = pathname.match(/^\/api\/sessions\/([^/]+)\/attachments$/);
        result = await hubApi.handleUploadAttachment(makeRequest({ sessionId: decodeURIComponent(sessionId) }));
      }

      if (!result) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Unhandled route: ${method} ${pathname}` }));
        return;
      }

      const status = Number(result.status) || 200;
      const body = JSON.stringify(result.jsonBody ?? {});
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Internal Server Error' }));
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise((resolve) => server.close(resolve)));

  return {
    hubUrl: `http://127.0.0.1:${port}`,
    observedRequests,
  };
}

test('contract: bind_compute mints authorizedGrant, X-Hub-Host-Token succeeds across session lifecycle, and wrong header X-Host-Token fails with 401', async (t) => {
  const store = setupHubEnv(t);
  await store.saveAgentNode({ agentId: 'stackchan-gw', displayName: 'StackChan GW', allowedMembers: ['owner'] });
  await store.saveAgentNode({ agentId: 'compute-host', displayName: 'Compute Host', allowedMembers: ['owner'] });
  await store.saveAgentNode({ agentId: 'other-host', displayName: 'Other Host', allowedMembers: ['owner'] });

  const { hubUrl, observedRequests } = await startRealHubServer(t);
  const ownerCookie = `hub_session=${hubApi.signSessionToken('owner')}`;
  const hostToken = 'gw-contract-token-1';

  const hubClient = createHubClient({ hubUrl, hostToken, timeoutMs: 5000 });
  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    hubUrl,
    hostToken,
    hubClient,
  });
  const deviceSync = createHubDeviceSync({
    hubUrl,
    hostToken,
    deviceId: 'stackchan-gw',
    displayName: 'StackChan GW',
    gateway,
  });

  // 1. Initial heartbeat registers device with real X-Hub-Host-Token header
  const initialBeat = await deviceSync.beat();
  assert.equal(initialBeat.ok, true);
  assert.equal(observedRequests.at(-1).headers['x-hub-host-token'], hostToken);
  assert.equal('x-host-token' in observedRequests.at(-1).headers, false);

  // 2. Regression guard: wrong header name (X-Host-Token) is rejected with 401
  const wrongHeaderRes = await fetch(`${hubUrl}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Host-Token': hostToken },
    body: JSON.stringify({ hostId: 'compute-host', title: 'Wrong Header' }),
  });
  assert.equal(wrongHeaderRes.status, 401);

  // 3. Before member authorization, real hubClient calls are rejected with 403
  await assert.rejects(
    () => hubClient.createSession({ hostId: 'compute-host', title: 'Unbound' }),
    /\(403\)/,
  );

  // 4. Member-authorized bind_compute mints authorizedGrant on the server
  const bindRes = await fetch(`${hubUrl}/api/devices/stackchan-gw/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({
      action: 'bind_compute',
      payload: { hostId: 'compute-host', sessionId: '', model: 'gpt-5.4' },
    }),
  });
  assert.equal(bindRes.status, 202);

  const registry = await store.getDeviceRegistry();
  const deviceRecord = registry?.value?.devices?.['stackchan-gw'];
  assert.ok(deviceRecord?.authorizedGrant, 'bind_compute must mint authorizedGrant');
  assert.equal(deviceRecord.authorizedGrant.memberId, 'owner');
  assert.equal(deviceRecord.authorizedGrant.allowedHostId, 'compute-host');

  // 5. Gateway pulls and applies bind_compute via real heartbeat
  const syncBeat = await deviceSync.beat();
  assert.equal(syncBeat.ok, true);
  assert.equal(syncBeat.executedCount, 1);
  assert.equal(gateway.getStatus().computeBinding?.hostId, 'compute-host');

  // 6. Real createHubClient succeeds on POST /api/sessions, /turns, GET /messages, POST /stop
  const created = await hubClient.createSession({ hostId: 'compute-host', title: 'StackChan Auto' });
  assert.ok(created.sessionId);

  const turn = await hubClient.sendTurn(created.sessionId, { prompt: '测试真实契约链路' });
  assert.ok(turn.turnId);

  const messages = await hubClient.listMessages(created.sessionId, { limit: 20 });
  assert.ok(messages.some((m) => m.content === '测试真实契约链路'));

  const stop = await hubClient.stopTurn(created.sessionId);
  assert.ok(stop);

  // Verify every gateway -> Hub API call sent X-Hub-Host-Token and never X-Host-Token
  const gatewayCalls = observedRequests.filter((r) => r.pathname.startsWith('/api/sessions') && r.headers['x-hub-host-token']);
  assert.ok(gatewayCalls.length >= 4, 'expected createSession, sendTurn, listMessages, stopTurn calls');
  for (const req of gatewayCalls) {
    assert.equal(req.headers['x-hub-host-token'], hostToken);
    assert.equal('x-host-token' in req.headers, false);
  }

  // 7. Unauthorized compute host is still rejected with 403
  await assert.rejects(
    () => hubClient.createSession({ hostId: 'other-host', title: 'Forbidden Host' }),
    /\(403\)/,
  );
});

test('contract: bind_session mints authorizedGrant and rejects unbound, forged, room, and SuperMaster targets with 403', async (t) => {
  const store = setupHubEnv(t);
  await store.saveAgentNode({ agentId: 'stackchan-gw', displayName: 'StackChan GW', allowedMembers: ['owner'] });
  await store.saveAgentNode({ agentId: 'compute-host', displayName: 'Compute Host', allowedMembers: ['owner'] });

  const { hubUrl } = await startRealHubServer(t);
  const ownerCookie = `hub_session=${hubApi.signSessionToken('owner')}`;
  const hostToken = 'gw-contract-token-1';

  const directSession = await store.createSession({
    memberId: 'owner',
    hostId: 'compute-host',
    title: 'Direct Session',
    workspaceKey: 'owner',
  });
  const unboundSession = await store.createSession({
    memberId: 'owner',
    hostId: 'compute-host',
    title: 'Unbound Session',
    workspaceKey: 'owner',
  });
  const roomSession = await store.createSession({
    memberId: 'owner',
    hostId: 'compute-host',
    kind: 'room',
    participants: ['compute-host'],
    title: 'Group Room',
    workspaceKey: 'owner',
  });
  const superMasterSession = await store.createSession({
    memberId: 'owner',
    hostId: 'compute-host',
    isSuperMaster: true,
    sessionRole: 'super_master',
    title: 'Super Master',
    workspaceKey: 'owner',
  });

  const hubClient = createHubClient({ hubUrl, hostToken, timeoutMs: 5000 });
  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    hubUrl,
    hostToken,
    hubClient,
  });
  const deviceSync = createHubDeviceSync({
    hubUrl,
    hostToken,
    deviceId: 'stackchan-gw',
    displayName: 'StackChan GW',
    gateway,
  });

  // 1. Forged self-asserted authorizedGrant via raw heartbeat does NOT grant access
  const forgedHb = await fetch(`${hubUrl}/api/devices/heartbeat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Host-Token': hostToken },
    body: JSON.stringify({
      deviceId: 'stackchan-gw',
      activeSession: { sessionId: directSession.sessionId, alias: 'forged' },
      authorizedGrant: {
        memberId: 'owner',
        allowedHostId: 'compute-host',
        allowedSessionId: directSession.sessionId,
      },
    }),
  });
  assert.equal(forgedHb.status, 200);
  await assert.rejects(() => hubClient.listMessages(directSession.sessionId), /\(403\)/);
  await assert.rejects(() => hubClient.sendTurn(directSession.sessionId, { prompt: 'forged' }), /\(403\)/);
  await assert.rejects(() => hubClient.stopTurn(directSession.sessionId), /\(403\)/);

  // 2. Non-direct sessions (room / SuperMaster) cannot be bound even by owner
  for (const forbiddenSession of [roomSession, superMasterSession]) {
    const res = await fetch(`${hubUrl}/api/devices/stackchan-gw/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
      body: JSON.stringify({ action: 'bind_session', payload: { sessionId: forbiddenSession.sessionId } }),
    });
    assert.equal(res.status, 403, `bind_session must reject non-direct session ${forbiddenSession.title}`);
  }

  // 3. Forged room / SuperMaster creation directly via POST /api/sessions is rejected with 403
  for (const payload of [
    { kind: 'room', participants: ['compute-host'] },
    { hostId: 'compute-host', isSuperMaster: true },
  ]) {
    const res = await fetch(`${hubUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Host-Token': hostToken },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 403);
  }

  // 4. Member-authorized bind_session mints authorizedGrant for the direct session
  const bindRes = await fetch(`${hubUrl}/api/devices/stackchan-gw/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ action: 'bind_session', payload: { sessionId: directSession.sessionId } }),
  });
  assert.equal(bindRes.status, 202);

  const registry = await store.getDeviceRegistry();
  const grant = registry?.value?.devices?.['stackchan-gw']?.authorizedGrant;
  assert.equal(grant?.memberId, 'owner');
  assert.equal(grant?.allowedSessionId, directSession.sessionId);

  const syncBeat = await deviceSync.beat();
  assert.equal(syncBeat.ok, true);
  assert.equal(gateway.getStatus().activeSession?.sessionId, directSession.sessionId);

  // 5. Bound direct session succeeds end-to-end
  const turn = await hubClient.sendTurn(directSession.sessionId, { prompt: '已授权会话对话' });
  assert.ok(turn.turnId);
  const messages = await hubClient.listMessages(directSession.sessionId, { limit: 20 });
  assert.ok(messages.some((m) => m.content === '已授权会话对话'));
  const stop = await hubClient.stopTurn(directSession.sessionId);
  assert.ok(stop);

  // 6. Unbound, room, and SuperMaster sessions are all rejected with 403
  for (const target of [unboundSession, roomSession, superMasterSession]) {
    await assert.rejects(() => hubClient.listMessages(target.sessionId), /\(403\)/);
    await assert.rejects(() => hubClient.sendTurn(target.sessionId, { prompt: 'nope' }), /\(403\)/);
    await assert.rejects(() => hubClient.stopTurn(target.sessionId), /\(403\)/);
  }
});
