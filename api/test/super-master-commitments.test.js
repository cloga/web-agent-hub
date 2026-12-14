'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
const { MemoryStore, AzureStorageStore, resetStoreForTest, packMessagePayloadForTable } = require('../src/lib/store');
const { signSessionToken, buildSessionCookie } = require('../src/lib/auth');
const { handleSuperMasterCommitments: handle, handleSuperMasterDirectory } = require('../src/functions/superMaster');
const { registerWorkOrderFollowup } = require('../src/lib/workOrderFollowup');
const { registerCommitment, updateCommitment, listCommitments, listCommitmentHistory,
  summarizeCommitments } = require('../src/lib/superMasterCommitments');
Module._load = originalLoad;

const input = {
  superMasterSessionId: 'session-a', sourceMessageId: 'message-a', itemKey: 'collaboration',
  title: 'Improve collaboration receipts', project: 'example/project', nextAction: 'Review receipt shape',
  acceptance: ['Tests pass at https://ci.example/results?buildId=25', 'Deployment confirmed'],
};

test('commitment survives another session, deduplicates replay and waits for full evidence', async () => {
  const store = new MemoryStore();
  const memberId = 'member-a';
  let canReadSource = true;
  let canReadOrder = true;
  let order = { roomId: 'room-a', workOrderId: 'work-a', status: 'partial' };
  const access = {
    source: async () => canReadSource,
    order: async () => canReadOrder ? order : null,
  };
  const items = await Promise.all(Array.from({ length: 10 }, () =>
    registerCommitment(store, memberId, input, access, { proposed: true })));
  assert.equal(new Set(items.map((item) => item.id)).size, 1);
  const [{ id }] = items;
  assert.equal(items[0].acceptance[0], input.acceptance[0]);
  await assert.rejects(registerCommitment(store, memberId, { ...input, acceptance: [
    input.acceptance[0].replace('buildId=25', 'buildId=26'), input.acceptance[1],
  ] }, access), { code: 'COMMITMENT_KEY_CONFLICT' });
  await assert.rejects(registerCommitment(store, memberId, { ...input, nextAction: 'Review a different receipt' }, access),
    { code: 'COMMITMENT_KEY_CONFLICT' });
  await registerCommitment(store, memberId, { ...input, itemKey: 'second-item', nextAction: 'Review a different receipt' }, access);
  const fromAnotherSession = await listCommitments(store, memberId, access);
  assert.equal(fromAnotherSession.items.length, 2);
  assert.equal(fromAnotherSession.items.find((item) => item.id === id).status, 'proposed');
  assert.deepEqual((await listCommitments(store, 'member-b', access)).items, []);

  const update = (patch) => updateCommitment(store, memberId, id, patch, access);
  await update({ action: 'confirm' });
  const linked = await update({ action: 'link', roomId: 'room-a', workOrderId: 'work-a' });
  assert.equal(linked.status, 'open');
  assert.deepEqual(linked.workOrder, { roomId: 'room-a', workOrderId: 'work-a' });
  const evidence = ['https://ci.example/results?buildId=25', 'https://release.example/manifest/abc1234'];
  await assert.rejects(update({ action: 'complete', evidence }), { code: 'COMMITMENT_DELIVERY_UNVERIFIED' });
  order = { ...order, status: 'completed', verificationStatus: 'verified', verifiedAt: '2026-01-02T00:00:00Z',
    acceptedDelivery: { deliveryKey: '1:0', verifiedAt: '2026-01-02T00:00:00Z', evidence: 'Independent acceptance' } };
  await assert.rejects(update({ action: 'complete', evidence: evidence.slice(0, 1) }), { code: 'COMMITMENT_EVIDENCE_REQUIRED' });
  assert.equal((await listCommitments(store, memberId, access)).items.length, 2);
  await assert.rejects(update({ action: 'complete', evidence: [evidence[0] + '&sig=synthetic', evidence[1]] }), { code: 'INVALID_COMMITMENT' });
  const completed = await update({ action: 'complete', evidence });
  assert.equal(completed.status, 'completed');
  assert.deepEqual(completed.evidence, evidence);
  assert.equal((await listCommitments(store, memberId, access)).items.length, 1);
  canReadOrder = false;
  assert.equal((await listCommitments(store, memberId, access, { history: true })).items.length, 1);
  canReadSource = false;
  assert.deepEqual((await listCommitments(store, memberId, access)).items, []);
  await assert.rejects(update({ action: 'cancel', reason: 'Obsolete' }), { code: 'COMMITMENT_NOT_FOUND' });
});

test('authenticated handler follows a durable source across session replacement and recloses no partial work', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());
  process.env.HUB_SESSION_SECRET = 'synthetic-commitment-secret';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner', passcode: '0000' },
    { memberId: 'member-a', role: 'family', passcode: '0000' },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'host-a': 'synthetic-host-token', 'host-b': 'synthetic-other-token' });
  const hostHeaders = { 'x-hub-host-id': 'host-a', 'x-hub-host-token': 'synthetic-host-token' };
  const cookie = (id) => buildSessionCookie(signSessionToken(id), { secure: false }).split(';')[0];
  const request = (method, { headers = { cookie: cookie('member-a') }, body, id, query = '' } = {}) => handle({
    method, headers, url: `http://localhost/api/super-master/commitments${query}`, params: { commitmentId: id },
    json: async () => body,
  });
  const session = { memberId: 'member-a', hostId: 'host-a', isSuperMaster: true, title: 'Synthetic session' };
  await store.saveAgentNode({ agentId: 'host-a', allowedMembers: ['member-a'] });
  await store.createSession({ ...session, sessionId: 'session-a' });
  await store.createSession({ ...session, sessionId: 'session-b', previousSessionId: 'session-a' });
  for (const [sid, mid] of [['session-a', 'message-a'], ['session-b', 'message-b']]) {
    await store.appendMessage(sid, { role: 'user', senderType: 'member', senderId: session.memberId, messageId: mid, content: 'Synthetic source body' });
  }
  const proposal = await request('POST', { headers: hostHeaders, body: input });
  assert.equal(proposal.status, 200);
  const { id } = proposal.jsonBody.item;
  assert.equal(proposal.jsonBody.item.status, 'proposed');
  assert.equal((await request('PATCH', { headers: hostHeaders, id, body: { action: 'confirm' } })).status, 401);
  const recovered = await request('GET', { headers: hostHeaders, query: '?superMasterSessionId=session-b&sourceMessageId=message-b' });
  assert.equal(recovered.jsonBody.items[0].id, id);
  const directory = await handleSuperMasterDirectory({
    headers: hostHeaders, url: 'http://localhost/api/super-master/directory?superMasterSessionId=session-b&sourceMessageId=message-b',
  });
  assert.equal(directory.status, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(directory.jsonBody)) < 25000);
  assert.deepEqual(directory.jsonBody.commitmentSummary.unlinked.items, [{
    id, status: 'proposed', nextAction: input.nextAction,
  }]);
  assert.equal(directory.jsonBody.commitmentSummary.due.count, 0);
  const ownerDirectory = await handleSuperMasterDirectory({
    headers: { cookie: cookie('owner') }, url: 'http://localhost/api/super-master/directory',
  });
  assert.equal(ownerDirectory.jsonBody.commitmentSummary.unlinked.count, 0);
  const pointLookup = t.mock.method(store, 'getMessageBySource', async () => { throw new Error('injected point read failure'); });
  const degradedDirectory = await handleSuperMasterDirectory({
    headers: hostHeaders, url: 'http://localhost/api/super-master/directory?superMasterSessionId=session-b&sourceMessageId=message-b',
  });
  assert.equal(degradedDirectory.status, 200);
  assert.deepEqual(degradedDirectory.jsonBody.commitmentSummary, { unavailable: true });
  assert.deepEqual(degradedDirectory.jsonBody.activeWorkOrders, directory.jsonBody.activeWorkOrders);
  pointLookup.mock.restore();
  assert.ok(!JSON.stringify(recovered.jsonBody).includes('Synthetic source body'));
  assert.deepEqual((await request('GET', { headers: { cookie: cookie('owner') } })).jsonBody.items, []);
  assert.equal((await request('POST', { headers: { cookie: cookie('owner') }, body: input })).status, 404);
  assert.equal((await request('GET', { headers: { ...hostHeaders, 'x-hub-host-id': 'host-b',
    'x-hub-host-token': 'synthetic-other-token' }, query: '?superMasterSessionId=session-a&sourceMessageId=message-a' })).status, 403);
  assert.equal((await request('PATCH', { id, body: { action: 'confirm' } })).jsonBody.item.status, 'open');

  await store.createWorkOrder('session-b', { workOrderId: 'real-order', status: 'partial', targetHostIds: ['host-a'] });
  const existingHook = await registerWorkOrderFollowup(store, 'session-b', 'real-order', {
    nextGoal: 'Review authoritative receipt', precondition: { kind: 'verified' },
    ownerMemberId: session.memberId, ownerSuperMasterSessionId: 'session-b',
  });

  test('Azure source ACL reads are direct point lookups for both message row formats', async () => {
    const createdAt = '2026-01-03T01:02:03.004Z';
    const message = { messageId: 'message-a', createdAt, role: 'user' };
    const calls = [];
    let existing = '20260103010203004_message-a';
    const store = Object.assign(Object.create(AzureStorageStore.prototype), {
      _ensureInit: async () => {},
      messagesTable: {
        async getEntity(partition, rowKey) {
          calls.push([partition, rowKey]);
          if (rowKey !== existing) throw Object.assign(new Error('missing'), { statusCode: 404 });
          return packMessagePayloadForTable(JSON.stringify(message)).fields;
        },
      },
    });
    assert.deepEqual(await store.getMessageBySource('session-a', 'message-a', createdAt), message);
    assert.deepEqual(calls.splice(0), [['session-a', existing]]);
    existing = 'once_message-a';
    assert.deepEqual(await store.getMessageBySource('session-a', 'message-a', createdAt), message);
    assert.deepEqual(calls.splice(0), [['session-a', '20260103010203004_message-a'], ['session-a', existing]]);
    assert.equal(await store.getMessageBySource('session-a', 'message-a', '2026-01-03T02:00:00Z'), null);
  });
  assert.ok(existingHook.ok);
  const link = { action: 'link', roomId: 'session-b', workOrderId: 'real-order' };
  const linked = await request('PATCH', { id, body: link });
  assert.equal(linked.jsonBody.item.followup.nextGoal, 'Review authoritative receipt');
  await request('PATCH', { id, body: link });
  assert.deepEqual((await request('GET', { id })).jsonBody.events.map((entry) => entry.action), ['confirm', 'link']);
  const evidence = ['https://ci.example/runs/25', 'https://release.example/manifest/abc1234'];
  assert.equal((await request('PATCH', { id, body: { action: 'complete', evidence } })).status, 409);
  await store.mutateWorkOrder('session-b', 'real-order', () => ({ patch: {
    status: 'completed', verificationStatus: 'verified', verifiedAt: '2026-01-02T00:00:00Z',
    acceptedDelivery: { deliveryKey: '1:0', verifiedAt: '2026-01-02T00:00:00Z', evidence: 'Independent acceptance' },
  } }));
  assert.equal((await request('PATCH', { id, body: { action: 'complete', evidence: ['https://ci.example/runs/25'] } })).status, 409);
  assert.equal((await request('PATCH', { id, body: { action: 'complete', evidence } })).jsonBody.item.status, 'completed');
  assert.equal((await store.getWorkOrder('session-b', 'real-order')).followupHook.followupId, existingHook.followup.followupId);
  assert.equal((await store.listWorkOrders('session-b')).length, 1);
  await store.saveAgentNode({ agentId: 'host-a', allowedMembers: ['owner'] });
  assert.deepEqual((await request('GET', { query: '?history=1' })).jsonBody.items, []);
  assert.equal((await request('GET', { id })).status, 404);
  assert.equal((await request('GET', { query: '?view=summary' })).jsonBody.summary.unlinked.count, 0);
  assert.equal((await request('PATCH', { id, body: { action: 'cancel', reason: 'Obsolete' } })).status, 404);
  await store.saveAgentNode({ agentId: 'host-a', allowedMembers: ['member-a'] });

  t.mock.method(store, 'mutateCommitment', async () => { throw new Error('injected storage failure'); });
  const failed = await request('POST', { body: { ...input, itemKey: 'not-written' } });
  assert.equal(failed.status, 503);
  assert.equal(failed.jsonBody.item, undefined);
  assert.deepEqual((await request('GET')).jsonBody.items, []);
});

test('summary prioritizes overdue commitments independently of the unlinked page, bounds previews, and rechecks order ACL', async () => {
  const store = new MemoryStore();
  const member = 'member-a';
  const access = { source: async () => true, order: async () => ({ status: 'running' }) };
  await Promise.all(Array.from({ length: 15 }, (_, index) =>
    registerCommitment(store, member, { ...input, itemKey: `candidate-${index}` }, access)));
  const due = await registerCommitment(store, member, {
    ...input, itemKey: 'overdue', checkDate: '2000-01-01', nextAction: '核'.repeat(65),
  }, access);
  await updateCommitment(store, member, due.id, { action: 'link', roomId: 'room-a', workOrderId: 'work-a' }, access);
  const summary = await summarizeCommitments(store, member, access, '2000-01-01');
  assert.equal(summary.unlinked.count, 12);
  assert.equal(summary.unlinked.limited, true);
  assert.equal(summary.unlinked.items.length, 2);
  assert.deepEqual(summary.due.items, [{
    id: due.id, status: 'open', checkDate: '2000-01-01', linked: true, nextAction: '核'.repeat(60),
  }]);
  assert.equal((await summarizeCommitments(store, member, { ...access, order: async () => null }, '2000-01-01')).due.count, 0);
  assert.equal((await summarizeCommitments(store, member, { ...access, source: async () => false }, '2000-01-01')).unlinked.count, 0);
});

test('Azure conditional inserts converge and reload without relying on process memory', async () => {
  const rows = new Map();
  const notFound = () => Object.assign(new Error('missing'), { statusCode: 404 });
  const conflict = (statusCode) => Object.assign(new Error('conflict'), { statusCode });
  const table = {
    async getEntity(partition, id) {
      const row = rows.get(`${partition}/${id}`);
      if (!row) throw notFound();
      return structuredClone(row);
    },
    async createEntity(entity) {
      const key = `${entity.partitionKey}/${entity.rowKey}`;
      if (rows.has(key)) throw conflict(409);
      rows.set(key, { ...entity, etag: 'initial' });
    },
    async submitTransaction([update, create]) {
      const [operation, entity, mode, { etag }] = update;
      const [auditOperation, event] = create;
      assert.equal(operation, 'update');
      assert.equal(auditOperation, 'create');
      const key = `${entity.partitionKey}/${entity.rowKey}`;
      const auditKey = `${event.partitionKey}/${event.rowKey}`;
      assert.equal(mode, 'Replace');
      if (rows.get(key)?.etag !== etag) throw conflict(412);
      if (rows.has(auditKey)) throw conflict(409);
      rows.set(key, { ...entity, etag: `${etag}+1` });
      rows.set(auditKey, event);
    },
    listEntities({ queryOptions }) {
      const [, partition, after] = /PartitionKey eq '([^']+)' and RowKey gt '([^']*)'/.exec(queryOptions.filter);
      const before = /RowKey lt '([^']+)'/.exec(queryOptions.filter)?.[1];
      const dueBy = /checkDate le '([^']+)'/.exec(queryOptions.filter)?.[1];
      return { async *byPage() {
        yield [...rows.values()].filter((row) => row.partitionKey === partition && row.rowKey > after
          && (!before || row.rowKey < before)
          && (!queryOptions.filter.includes('active eq true') || row.active)
          && (!queryOptions.filter.includes('linked eq false') || row.linked === false)
          && (!dueBy || (row.checkDate && row.checkDate <= dueBy))).sort((a, b) => a.rowKey.localeCompare(b.rowKey));
      } };
    },
  };
  const client = () => Object.assign(Object.create(AzureStorageStore.prototype), { _ensureInit: async () => {}, sessionsTable: table });
  const access = { source: async () => true };
  const attempts = await Promise.all(Array.from({ length: 10 }, () => registerCommitment(client(), 'member-a', input, access)));
  assert.equal(rows.size, 1);
  assert.equal(new Set(attempts.map(({ id }) => id)).size, 1);
  const [item] = (await listCommitments(client(), 'member-a', access)).items;
  const defer = { action: 'defer', reason: 'Wait for upstream', checkDate: '2000-01-01' };
  const deferred = await updateCommitment(client(), 'member-a', item.id, defer, access);
  assert.ok(deferred.due);
  assert.equal((await summarizeCommitments(client(), 'member-a', access, '2000-01-01')).due.items[0].id, item.id);
  for (let i = 0; i < 10; i++) {
    await updateCommitment(client(), 'member-a', item.id, { action: 'resume' }, access);
    await updateCommitment(client(), 'member-a', item.id, defer, access);
  }
  await updateCommitment(client(), 'member-a', item.id, { action: 'cancel', reason: 'No longer needed' }, access);
  const trail = await listCommitmentHistory(client(), 'member-a', item.id, access);
  assert.equal(trail.events[0].reason, 'Wait for upstream');
  assert.equal(trail.events.length, 20);
  const last = await listCommitmentHistory(client(), 'member-a', item.id, access, trail.next);
  assert.deepEqual(last.events.map(({ action }) => action), ['defer', 'cancel']);
  assert.deepEqual((await listCommitments(client(), 'member-a', access)).items, []);
  assert.equal((await listCommitments(client(), 'member-a', access, { history: true })).items[0].id, item.id);
  assert.deepEqual((await listCommitments(client(), 'member-b', access, { history: true })).items, []);

  let pages = 0;
  const sparse = client();
  sparse.sessionsTable = { listEntities() { return { async *byPage() {
    for (let i = 0; i < 3; i++) {
      pages++;
      yield Object.assign([], { continuationToken: 'more' });
    }
  } }; } };
  const limited = await summarizeCommitments(sparse, 'member-a', access, '2000-01-01');
  assert.equal(pages, 4, 'at most two service pages per category even if no rows match yet');
  assert.deepEqual(limited.due, { count: 0, items: [], limited: true });
});
