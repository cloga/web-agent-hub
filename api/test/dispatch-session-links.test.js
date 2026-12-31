'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createDispatchSessionLinkResolver } = require('../src/lib/dispatchSessionLinks');

const member = { memberId: 'alice', role: 'member', allowedHosts: ['chief-host', 'node-a', 'node-b'] };
const chief = { sessionId: 'chief', memberId: 'alice', hostId: 'chief-host', isSuperMaster: true };
const order = (workOrderId, nodes, fields = {}) => ({
  workOrderId, roomId: 'chief', title: workOrderId, createdBy: { memberId: 'alice' }, nodes, ...fields,
});
const ref = (workOrderId) => ({ roomId: 'chief', workOrderId });
const node = (hostId, execSessionId) => ({ hostId, execSessionId, status: 'running' });
const session = (sessionId, hostId, fields = {}) => ({
  sessionId, hostId, memberId: 'alice', title: `Title ${sessionId}`, ...fields,
});

function fixture(orders, sessions, options = {}) {
  const store = {
    async getSession(id) { return [...sessions, chief].find((item) => item.sessionId === id); },
    async listWorkOrders(roomId) { return orders.filter((item) => item.roomId === roomId); },
  };
  return () => createDispatchSessionLinkResolver(store, member, { nodeMap: new Map(), ...options });
}

test('turn receipts include independent orders and only the matched append target', async () => {
  const resolve = fixture([
    order('new', { a: node('node-a', 'a:one'), b: node('node-b', 'b') }, { sourceTurnId: 't_new' }),
    order('existing', { a: node('node-a', 'a:one'), b: node('node-b', 'b') }, {
      appends: [{ sourceMessageId: 'm_t_steer', targetHostId: 'node-b', execSessionId: 'b' }],
    }),
    order('unrelated', { a: node('node-a', 'a:one') }, { sourceTurnId: 't_elsewhere' }),
  ], [session('a:one', 'node-a'), session('b', 'node-b')])();
  const links = await resolve.forTurn(chief, ['t_new', 't_steer']);
  assert.deepEqual(links.map(({ workOrderId, sessionId }) => [workOrderId, sessionId]), [
    ['new', 'a:one'], ['new', 'b'], ['existing', 'b'],
  ]);
  assert.deepEqual(links[0], {
    sessionId: 'a:one', title: 'Title a:one', hostId: 'node-a', hostName: 'node-a',
    workOrderId: 'new', roomId: 'chief', status: 'running', href: '/?session=a%3Aone',
  });
});

test('queued receipts refresh to a continuation, pivot, and current live phase', async () => {
  const orders = [
    order('root', {}, { sourceMessageId: 'm_t_start', status: 'queued_blocked', pivotRoot: ref('root') }),
  ];
  const scope = fixture(orders, [
    session('first', 'node-a'),
    session('phase-1', 'node-b', { archivedAt: '2026-12-31', nextSessionId: 'phase-2' }),
    session('phase-2', 'node-b', { phaseRootSessionId: 'phase-1', rolloverTargetId: 'phase-3' }),
    session('phase-3', 'node-b', { phaseRootSessionId: 'phase-1' }),
  ]);
  assert.deepEqual(await scope().forTurn(chief, ['t_start']), []);
  orders.push(
    order('retry', { a: node('node-a', 'first') }, { continuationOf: ref('root'), pivotRoot: ref('root') }),
    order('pivot', { b: node('node-b', 'phase-1') }, { pivotRoot: ref('retry') }),
  );
  assert.deepEqual((await scope().forTurn(chief, ['t_start'])).map(({ workOrderId, href, title }) => (
    [workOrderId, href, title]
  )), [['pivot', '/?session=phase-3', 'Title phase-3']]);
});

test('filters other owners, denied nodes, hidden workspaces, routed roles, and host-only readers', async () => {
  const orders = [
    order('mine', {
      a: node('node-a', 'allowed'), b: node('node-b', 'denied'), c: node('node-a', 'foreign'),
      d: node('node-a', 'hidden-workspace'), e: node('node-a', 'routed'),
    }, { sourceTurnId: 't_start' }),
    order('foreign-order', { a: node('node-a', 'allowed') }, {
      sourceTurnId: 't_start', createdBy: { memberId: 'bob' },
    }),
  ];
  const sessions = [
    session('allowed', 'node-a'), session('denied', 'node-b'), session('foreign', 'node-a', { memberId: 'bob' }),
    session('hidden-workspace', 'node-a', { workspaceId: 'private' }),
    session('routed', 'node-a', { sessionRole: 'super_master_routed_followup' }),
  ];
  const nodeMap = new Map([
    ['node-a', { hiddenWorkspaces: { alice: ['private'] } }], ['node-b', { allowedMembers: ['bob'] }],
  ]);
  assert.deepEqual((await fixture(orders, sessions, { nodeMap })().forTurn(chief, ['t_start']))
    .map(({ sessionId }) => sessionId), ['allowed']);
  assert.deepEqual(await fixture(orders, sessions, { nodeMap, hostId: 'chief-host' })().forTurn(chief, ['t_start']), []);
});

test('follows a continuation in the next phase of the same ledger, not a different ledger', async () => {
  const archived = { ...chief, archivedAt: '2026-12-31', nextSessionId: 'chief-next' };
  const rooms = [
    order('initial', { a: node('node-a', 'old-worker') }, { sourceTurnId: 't_launch' }),
    order('next', { b: node('node-b', 'new-worker') }, { roomId: 'chief-next', continuationOf: ref('initial') }),
    order('unrelated', { a: node('node-a', 'old-worker') }, { roomId: 'other', pivotRoot: ref('initial') }),
  ];
  const resolve = fixture(rooms, [
    archived, { ...chief, sessionId: 'chief-next' }, { ...chief, sessionId: 'other' },
    session('old-worker', 'node-a'), session('new-worker', 'node-b'),
  ])();
  assert.deepEqual((await resolve.forTurn(archived, ['t_launch'])).map(({ roomId, workOrderId, sessionId }) => (
    [roomId, workOrderId, sessionId]
  )), [['chief-next', 'next', 'new-worker']]);
});

test('message list refreshes old replies and both notice types; opening a denied execution link returns 403', async (t) => {
  const { handleListMessages } = require('../src/functions/sessions');
  const { signSessionToken } = require('../src/lib/auth');
  const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  const env = {
    HUB_SESSION_SECRET: 'synthetic-dispatch-links-secret',
    HUB_MEMBERS_JSON: JSON.stringify([member, { ...member, memberId: 'bob' }].map((entry) => ({ ...entry, passcode: 'test' }))),
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const read = (memberId, sessionId) => handleListMessages({
    params: { sessionId }, headers: { cookie: `hub_session=${signSessionToken(memberId)}` },
  });
  await store.createSession(chief);
  await store.createSession(session('worker-chat', 'node-a', { workOrderId: 'dispatch', workOrderRoomId: 'chief' }));
  await store.createWorkOrder('chief', order('dispatch', {}, { status: 'queued_blocked', sourceTurnId: 't_launch' }));
  await store.appendMessage('chief', { turnId: 't_launch', role: 'assistant', content: 'Queued' });
  await store.appendMessage('chief', { role: 'system', content: 'Dispatch notice', dispatchMeta: ref('dispatch') });
  await store.appendMessage('chief', { role: 'system', content: 'Verification notice', superMasterVerificationMeta: ref('dispatch') });
  assert.deepEqual((await read('alice', 'chief')).jsonBody.messages.map((message) => message.dispatchedSessions), [[], [], []]);
  await store.mutateWorkOrder('chief', 'dispatch', () => ({
    patch: { status: 'running', nodes: { 'node-a': node('node-a', 'worker-chat') } },
  }));
  assert.deepEqual((await read('alice', 'chief')).jsonBody.messages.map((message) => message.dispatchedSessions[0].href),
    Array(3).fill('/?session=worker-chat'));
  const { createDecisionDispatchProjector } = require('../src/lib/humanDecisionLedgerSource');
  const decision = await createDecisionDispatchProjector(store, member)({ sourceSessionId: 'chief', workOrderId: 'dispatch' });
  assert.equal(decision.dispatchedSessions[0].href, '/?session=worker-chat');
  assert.equal((await read('bob', 'worker-chat')).status, 403);
  await store.saveAgentNode({ agentId: 'node-a', allowedMembers: ['bob'] });
  assert.equal((await read('alice', 'worker-chat')).status, 403);
  assert.deepEqual((await read('alice', 'chief')).jsonBody.messages.map((message) => message.dispatchedSessions), [[], [], []]);
});
