'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { signSessionToken, buildSessionCookie } = require('../src/lib/auth');
const { PROJECT_COORDINATOR_ROLE } = require('../src/lib/protocol');
const {
  canUseSingleHostLookup,
  loadNodeAndHostMapsForHost,
  loadNodeAndHostMapsForSession,
} = require('../src/lib/roomParticipants');
const { submitTurnForMember, handleSubmitTurn } = require('../src/functions/sessions');

function spyStoreReads(store) {
  const counts = {
    getHost: [],
    getAgentNode: [],
    listHosts: 0,
    listAgentNodes: 0,
  };
  const origGetHost = store.getHost.bind(store);
  const origGetAgentNode = store.getAgentNode.bind(store);
  const origListHosts = store.listHosts.bind(store);
  const origListAgentNodes = store.listAgentNodes.bind(store);

  store.getHost = async (hostId) => {
    counts.getHost.push(hostId);
    return origGetHost(hostId);
  };
  store.getAgentNode = async (agentId) => {
    counts.getAgentNode.push(agentId);
    return origGetAgentNode(agentId);
  };
  store.listHosts = async (...args) => {
    counts.listHosts += 1;
    return origListHosts(...args);
  };
  store.listAgentNodes = async (...args) => {
    counts.listAgentNodes += 1;
    return origListAgentNodes(...args);
  };

  return counts;
}

function makeReq({ headers = {}, body = null, params = {}, query = {} } = {}) {
  return {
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

test('loadNodeAndHostMapsForSession: point-reads host and node for ordinary 1:1 direct chat', async () => {
  const store = new MemoryStore();
  await store.upsertHost({ hostId: 'host-a', displayName: 'Host A', adapterType: 'copilot-cli', status: 'online' });
  await store.upsertHost({ hostId: 'host-b', displayName: 'Host B', adapterType: 'dsh', status: 'online' });
  await store.saveAgentNode({ agentId: 'host-a', displayName: 'Node A', adapterType: 'copilot-cli', allowedMembers: ['*'] });
  await store.saveAgentNode({ agentId: 'host-b', displayName: 'Node B', adapterType: 'dsh', allowedMembers: ['*'] });

  const counts = spyStoreReads(store);
  const session = { sessionId: 's_1', kind: 'direct', hostId: 'host-a' };

  assert.equal(canUseSingleHostLookup(session), true);
  const { hostMap, nodeMap } = await loadNodeAndHostMapsForSession(store, session);

  assert.equal(counts.listHosts, 0);
  assert.equal(counts.listAgentNodes, 0);
  assert.deepEqual(counts.getHost, ['host-a']);
  assert.deepEqual(counts.getAgentNode, ['host-a']);
  assert.equal(hostMap.size, 1);
  assert.equal(nodeMap.size, 1);
  assert.equal(hostMap.get('host-a')?.displayName, 'Host A');
  assert.equal(nodeMap.get('host-a')?.displayName, 'Node A');
  assert.equal(hostMap.has('host-b'), false);
  assert.equal(nodeMap.has('host-b'), false);
});

test('loadNodeAndHostMapsForSession: falls back to full scan for room, Super Master, Project Coordinator, and missing hostId', async () => {
  const cases = [
    { name: 'room', session: { sessionId: 's_room', kind: 'room', hostId: 'host-a', participants: ['host-a'] } },
    { name: 'super_master', session: { sessionId: 's_sm', kind: 'direct', hostId: 'host-a', isSuperMaster: true } },
    { name: 'project_coordinator', session: { sessionId: 's_pc', kind: 'direct', hostId: 'host-a', sessionRole: PROJECT_COORDINATOR_ROLE } },
    { name: 'missing_host', session: { sessionId: 's_nohost', kind: 'direct', hostId: '' } },
  ];

  for (const tc of cases) {
    const store = new MemoryStore();
    await store.upsertHost({ hostId: 'host-a', displayName: 'Host A', status: 'online' });
    await store.saveAgentNode({ agentId: 'host-a', displayName: 'Node A', allowedMembers: ['*'] });
    const counts = spyStoreReads(store);

    assert.equal(canUseSingleHostLookup(tc.session), false, tc.name);
    const { hostMap, nodeMap } = await loadNodeAndHostMapsForSession(store, tc.session);

    assert.equal(counts.listHosts, 1, `${tc.name} should call listHosts`);
    assert.equal(counts.listAgentNodes, 1, `${tc.name} should call listAgentNodes`);
    assert.equal(counts.getHost.length, 0, `${tc.name} should not call getHost`);
    assert.equal(counts.getAgentNode.length, 0, `${tc.name} should not call getAgentNode`);
    assert.equal(hostMap.get('host-a')?.displayName, 'Host A');
    assert.equal(nodeMap.get('host-a')?.displayName, 'Node A');
  }
});

test('loadNodeAndHostMapsForHost: handles missing records and partial stores without getHost/getAgentNode', async () => {
  const store = new MemoryStore();
  const counts = spyStoreReads(store);
  const empty = await loadNodeAndHostMapsForHost(store, 'missing-host');
  assert.equal(counts.listHosts, 0);
  assert.equal(counts.listAgentNodes, 0);
  assert.equal(empty.hostMap.size, 0);
  assert.equal(empty.nodeMap.size, 0);

  let fallbackHostsCalls = 0;
  let fallbackNodesCalls = 0;
  const legacyStore = {
    async listHosts() {
      fallbackHostsCalls += 1;
      return [{ hostId: 'h1', displayName: 'H1' }, { hostId: 'h2', displayName: 'H2' }];
    },
    async listAgentNodes() {
      fallbackNodesCalls += 1;
      return [{ agentId: 'h1', displayName: 'N1' }, { agentId: 'h2', displayName: 'N2' }];
    },
  };
  const fallback = await loadNodeAndHostMapsForHost(legacyStore, 'h1');
  assert.equal(fallbackHostsCalls, 1);
  assert.equal(fallbackNodesCalls, 1);
  assert.equal(fallback.hostMap.size, 1);
  assert.equal(fallback.nodeMap.size, 1);
  assert.equal(fallback.hostMap.get('h1')?.displayName, 'H1');
  assert.equal(fallback.nodeMap.get('h1')?.displayName, 'N1');
});

test('submitTurnForMember: ordinary 1:1 direct chat uses point reads without full-table scan', async () => {
  const store = new MemoryStore();
  await store.upsertHost({
    hostId: 'work-pc',
    displayName: 'Work PC',
    adapterType: 'copilot-cli',
    status: 'online',
    lastSeenAt: new Date().toISOString(),
    models: ['gpt-5.4'],
    defaultModel: 'gpt-5.4',
  });
  await store.saveAgentNode({
    agentId: 'work-pc',
    displayName: 'Work PC',
    adapterType: 'copilot-cli',
    defaultCopilotAccount: 'cloga',
    allowedMembers: ['*'],
  });
  const session = await store.createSession({
    title: 'Direct chat',
    kind: 'direct',
    hostId: 'work-pc',
    memberId: 'owner',
    agentType: 'copilot',
  });
  const member = { memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['*'] };
  const dispatched = [];
  const counts = spyStoreReads(store);

  const res = await submitTurnForMember(store, session, member, { prompt: 'hello direct' }, {
    dispatch: async (_store, hostId, envelope) => {
      dispatched.push({ hostId, envelope });
      return { sent: true };
    },
  });

  assert.equal(res.status, 202);
  assert.equal(counts.listHosts, 0);
  assert.equal(counts.listAgentNodes, 0);
  assert.deepEqual(counts.getHost, ['work-pc']);
  assert.deepEqual(counts.getAgentNode, ['work-pc']);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].hostId, 'work-pc');
  assert.equal(dispatched[0].envelope.payload.copilotAccount, 'cloga');
});

test('submitTurnForMember: missing/offline host and ACL denial work via point reads without full scan', async () => {
  const store = new MemoryStore();
  await store.saveAgentNode({
    agentId: 'restricted-pc',
    displayName: 'Restricted PC',
    adapterType: 'dsh',
    allowedMembers: ['owner'],
  });
  const session = await store.createSession({
    title: 'Offline direct chat',
    kind: 'direct',
    hostId: 'restricted-pc',
    memberId: 'owner',
  });
  const counts = spyStoreReads(store);

  const denied = await submitTurnForMember(
    store,
    session,
    { memberId: 'guest', displayName: 'Guest', role: 'family', allowedHosts: ['restricted-pc'] },
    { prompt: 'should be denied' },
    { dispatch: async () => ({ sent: true }) },
  );
  assert.equal(denied.status, 403);
  assert.equal(denied.jsonBody.error, 'Host not permitted.');
  assert.equal(counts.listHosts, 0);
  assert.equal(counts.listAgentNodes, 0);

  const allowed = await submitTurnForMember(
    store,
    session,
    { memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['*'] },
    { prompt: 'send while host record is missing/offline' },
    { dispatch: async () => ({ sent: false, reason: 'pubsub_not_configured' }) },
  );
  assert.equal(allowed.status, 202);
  assert.equal(allowed.jsonBody.realtimeDispatched, false);
  assert.equal(counts.listHosts, 0);
  assert.equal(counts.listAgentNodes, 0);
  assert.deepEqual(counts.getHost, ['restricted-pc', 'restricted-pc']);
  assert.deepEqual(counts.getAgentNode, ['restricted-pc', 'restricted-pc']);
});

test('submitTurnForMember: room chat preserves full-map loading behavior', async () => {
  const store = new MemoryStore();
  await store.upsertHost({
    hostId: 'host-a',
    displayName: 'Host A',
    adapterType: 'dsh',
    status: 'online',
    lastSeenAt: new Date().toISOString(),
  });
  await store.saveAgentNode({
    agentId: 'host-a',
    displayName: 'Host A',
    adapterType: 'dsh',
    allowedMembers: ['*'],
  });
  const room = await store.createSession({
    title: 'Group room',
    kind: 'room',
    hostId: 'host-a',
    participants: ['host-a'],
    leadHostId: 'host-a',
    memberId: 'owner',
  });
  const counts = spyStoreReads(store);

  const res = await submitTurnForMember(
    store,
    room,
    { memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['*'] },
    { prompt: 'hello room' },
    { dispatch: async () => ({ sent: true }) },
  );

  assert.equal(res.status, 202);
  assert.equal(counts.listHosts, 1);
  assert.equal(counts.listAgentNodes, 1);
  assert.equal(counts.getHost.length, 0);
  assert.equal(counts.getAgentNode.length, 0);
});

test('handleSubmitTurn: HTTP ingress for 1:1 direct chat performs point reads for ACL and submission', async () => {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  const prevPubSub = process.env.WEB_PUBSUB_CONNECTION_STRING;
  const sessionQueue = require('../src/functions/sessionQueue');
  const origSubmitSessionTurn = sessionQueue.submitSessionTurn;
  try {
    process.env.HUB_SESSION_SECRET = 'test-direct-point-read-secret-123456';
    process.env.HUB_MEMBERS_JSON = JSON.stringify([
      { memberId: 'owner', displayName: 'Owner', role: 'owner', passcode: 'pass', allowedHosts: ['*'] },
      { memberId: 'guest', displayName: 'Guest', role: 'family', passcode: 'pass', allowedHosts: ['home-pc'] },
    ]);
    delete process.env.WEB_PUBSUB_CONNECTION_STRING;

    const store = new MemoryStore();
    resetStoreForTest(store);
    await store.upsertHost({
      hostId: 'home-pc',
      displayName: 'Home PC',
      adapterType: 'dsh',
      status: 'online',
      lastSeenAt: new Date().toISOString(),
    });
    await store.saveAgentNode({
      agentId: 'home-pc',
      displayName: 'Home PC',
      adapterType: 'dsh',
      allowedMembers: ['owner'],
    });
    const session = await store.createSession({
      title: 'Direct HTTP',
      kind: 'direct',
      hostId: 'home-pc',
      memberId: 'owner',
    });

    const counts = spyStoreReads(store);
    const guestCookie = buildSessionCookie(signSessionToken('guest', process.env));
    const denied = await handleSubmitTurn(makeReq({
      headers: { cookie: guestCookie },
      params: { sessionId: session.sessionId },
      body: { prompt: 'denied via http' },
    }));
    assert.equal(denied.status, 403);
    assert.equal(counts.listHosts, 0);
    assert.equal(counts.listAgentNodes, 0);
    assert.deepEqual(counts.getHost, ['home-pc']);
    assert.deepEqual(counts.getAgentNode, ['home-pc']);

    sessionQueue.submitSessionTurn = (s, sid, m, b) => submitTurnForMember(s, session, m, b, {
      dispatch: async () => ({ sent: true }),
    });
    const ownerCookie = buildSessionCookie(signSessionToken('owner', process.env));
    const res = await handleSubmitTurn(makeReq({
      headers: { cookie: ownerCookie },
      params: { sessionId: session.sessionId },
      body: { prompt: 'hello via http' },
    }));

    assert.equal(res.status, 202);
    assert.equal(counts.listHosts, 0);
    assert.equal(counts.listAgentNodes, 0);
    assert.deepEqual(counts.getHost, ['home-pc', 'home-pc', 'home-pc']);
    assert.deepEqual(counts.getAgentNode, ['home-pc', 'home-pc', 'home-pc']);
  } finally {
    sessionQueue.submitSessionTurn = origSubmitSessionTurn;
    resetStoreForTest();
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
    if (prevPubSub === undefined) delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    else process.env.WEB_PUBSUB_CONNECTION_STRING = prevPubSub;
  }
});
