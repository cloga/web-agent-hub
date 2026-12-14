'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { handleListMessages, handleAppendMessage } = require('../src/functions/sessions');

async function stores() {
  const memory = new MemoryStore();
  await memory.createSession({ sessionId: 'page', memberId: 'owner', hostId: 'a' });
  const azureSession = new MemoryStore();
  await azureSession.createSession({ sessionId: 'page', memberId: 'owner', hostId: 'a' });
  const rows = new Map(), queries = [], reads = [];
  const receipts = new Set();
  let failReceipt = false;
  const azure = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    getSession: azureSession.getSession.bind(azureSession),
    mutateSession: (sessionId, mutate, options) => {
      if (!options?.replyReceiptId) return azureSession.mutateSession(sessionId, mutate, options);
      return AzureStorageStore.prototype.mutateSession.call(azure, sessionId, mutate, options);
    },
    sessionsTable: {
      async getEntity(partitionKey, rowKey) {
        if (receipts.has(rowKey)) return { partitionKey, rowKey };
        const session = await azureSession.getSession(rowKey);
        if (!session) throw Object.assign(new Error('Missing'), { statusCode: 404 });
        const payloadJson = JSON.stringify(session);
        return { partitionKey, rowKey, payloadJson, etag: payloadJson };
      },
      async submitTransaction([[, receipt], [, replacement, , { etag }]]) {
        if (failReceipt) {
          failReceipt = false;
          throw new Error('Injected receipt failure');
        }
        return azureSession.mutateSession(replacement.rowKey, (latest) => {
          if (receipts.has(receipt.rowKey)) throw Object.assign(new Error('Already exists'), { statusCode: 409 });
          if (etag !== JSON.stringify(latest)) throw Object.assign(new Error('Changed'), { statusCode: 412 });
          receipts.add(receipt.rowKey);
          return { patch: JSON.parse(replacement.payloadJson) };
        });
      },
    },
    blobContainer: { async *listBlobsFlat() {} },
    messagesTable: {
      async upsertEntity(row) { rows.set(row.rowKey, structuredClone(row)); },
      async createEntity(row) {
        if (rows.has(row.rowKey)) throw Object.assign(new Error('Already exists'), { statusCode: 409 });
        rows.set(row.rowKey, structuredClone(row));
      },
      async getEntity(pk, key) {
        reads.push(key);
        if (!rows.has(key)) throw Object.assign(new Error('Missing'), { statusCode: 404 });
        return structuredClone(rows.get(key));
      },
      async deleteEntity(pk, key) {
        if (rows.get(key)?.partitionKey !== pk) throw Object.assign(new Error('Missing'), { statusCode: 404 });
        rows.delete(key);
      },
      async *listEntities({ queryOptions }) {
        queries.push(queryOptions);
        const { filter, select } = queryOptions;
        const ge = filter.match(/seq ge (\d+)/), lt = filter.match(/seq lt (\d+)/);
        const id = filter.match(/messageId eq '([^']+)'/);
        for (const row of rows.values()) {
          if (ge && !(row.seq >= Number(ge[1]))) continue;
          if (lt && !(row.seq < Number(lt[1]))) continue;
          if (id && row.messageId !== id[1]) continue;
          yield select ? Object.fromEntries(select.map((key) => [key, row[key]])) : structuredClone(row);
        }
      },
    },
  });
  for (let i = 1; i <= 251; i++) {
    const message = { messageId: `m${i}`, content: `Message ${i}`, createdAt: new Date(1700000000000 + i).toISOString(),
      seq: i * 2, role: i % 2 ? 'user' : 'assistant' };
    await memory.appendMessage('page', message);
    await azure.appendMessage('page', message);
  }
  return { memory, azure, rows, queries, reads, azureSession, failNextReceipt: () => { failReceipt = true; } };
}

test('Azure repairs reply bookkeeping once after the row was saved but accounting failed', async () => {
  const { azure, azureSession, failNextReceipt } = await stores();
  const reply = { messageId: 'reply_fault', role: 'assistant', content: 'original' };
  failNextReceipt();
  await assert.rejects(azure.appendMessage('page', reply, { insertOnly: true }), /Injected receipt failure/);
  assert.equal((await azureSession.getSession('page')).messageCount, 251);
  const retry = () => azure.appendMessage('page', { ...reply, content: 'replacement' }, { insertOnly: true });
  const recorded = await Promise.all([retry(), retry()]);
  assert.equal(recorded[0].content, 'original');
  assert.deepEqual(recorded[0], recorded[1]);
  const session = await azureSession.getSession('page');
  assert.equal(session.lastMessagePreview, 'original');
  assert.equal(session.messageCount, 252);
});

test('Azure repairs newly accounted append receipts without recounting legacy receipts', async () => {
  const { azure, azureSession, failNextReceipt } = await stores();
  const legacy = { messageId: 'm_wa_legacy', role: 'assistant', content: 'legacy' };
  const fresh = { messageId: 'm_wa_new', role: 'assistant', content: 'saved append' };
  await azure.appendMessage('page', legacy, { insertOnly: true });
  const options = { insertOnly: true, recoverAccounting: true };
  await azure.appendMessage('page', legacy, options);
  assert.equal((await azureSession.getSession('page')).messageCount, 252);
  failNextReceipt();
  await assert.rejects(azure.appendMessage('page', fresh, options), /Injected receipt failure/);
  const retry = () => azure.appendMessage('page', { ...fresh, content: 'different' }, options);
  const [first, second] = await Promise.all([retry(), retry()]);
  assert.equal(first.content, 'saved append');
  assert.deepEqual(first, second);
  assert.equal((await azureSession.getSession('page')).messageCount, 253);
});

test('Azure heartbeat replay repairs accounting for the stored canonical reply', async () => {
  const { azure, azureSession, failNextReceipt } = await stores();
  const turnId = 't_recover_accounting';
  const messageId = `reply_${createHash('sha256').update(turnId).digest('hex').slice(0, 32)}`;
  failNextReceipt();
  await assert.rejects(azure.appendMessage('page', {
    messageId, turnId, role: 'assistant', content: 'original',
  }, { insertOnly: true }), /Injected receipt failure/);
  const receipt = await azure.getInsertedMessage('page', messageId);
  const replay = () => handleAppendMessage({ params: { sessionId: 'page' }, json: async () => receipt }, {
    authenticatedHost: { hostId: 'a' }, persistedMessage: receipt, store: azure,
  });
  assert.equal((await replay()).status, 201);
  assert.equal((await replay()).status, 201);
  const session = await azureSession.getSession('page');
  assert.equal(session.lastMessagePreview, 'original');
  assert.equal(session.messageCount, 252);
});

test('memory and Azure pages traverse tail windows exactly once with gaps, exclusive cursors and correct totals', async () => {
  const fixture = await stores();
  for (const store of [fixture.memory, fixture.azure]) {
    const ids = [];
    let before = '';
    do {
      const page = await store.listMessagePage('page', { limit: 60, before });
      assert.equal(page.totalCount, 251);
      assert.ok(page.messages.length <= 60);
      assert.equal(page.nextBeforeCursor, page.messages[0].messageId);
      assert.ok(page.messages.every((m, i) => !i || m.seq > page.messages[i - 1].seq));
      ids.unshift(...page.messages.map((m) => m.messageId));
      before = page.hasMore ? page.nextBeforeCursor : '';
    } while (before);
    assert.deepEqual(ids, Array.from({ length: 251 }, (_, i) => `m${i + 1}`));
    assert.equal((await store.listMessagePage('page', { limit: 1 })).messages[0].messageId, 'm251');
    assert.equal((await store.listMessagePage('page', { limit: 200 })).messages.length, 200);
    assert.deepEqual((await store.listMessagePage('page', { before: 'm1' })).messages, []);
    assert.equal(await store.listMessagePage('page', { before: 'missing' }), null);
  }
  assert.ok(fixture.queries.every((query) => query.select && !query.select.includes('payloadJson')));
  assert.ok(fixture.queries.some((query) => /seq ge/.test(query.filter)));
});

test('Azure hydrates only returned payloads and counts legacy sessions once using projected metadata', async () => {
  const { azure, queries, reads, azureSession } = await stores();
  await azureSession.updateSession('page', { messageCount: undefined });
  queries.length = 0; reads.length = 0;
  const tail = await azure.listMessagePage('page', { limit: 60 });
  assert.equal(tail.totalCount, 251);
  assert.equal(reads.length, 60);
  assert.equal(queries.filter((q) => !q.filter.includes('seq ')).length, 1);
  queries.length = 0; reads.length = 0;
  await azure.listMessagePage('page', { limit: 60 });
  assert.equal(reads.length, 60);
  assert.ok(queries.every((q) => q.filter.includes('seq ')), 'do not repeat full metadata scans');
});

test('message API validates pagination, preserves legacy shape and enforces the same ACL for history pages', async (t) => {
  const env = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'pagination-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  const { memory } = await stores();
  resetStoreForTest(memory);
  t.after(() => { process.env = env; resetStoreForTest(null); });
  const headers = { cookie: buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0] };
  const request = (query, authenticated = true) => ({ url: `http://localhost/api/sessions/page/messages${query}`,
    params: { sessionId: 'page' }, headers: authenticated ? headers : {} });
  const page = await handleListMessages(request('?limit=60'));
  assert.equal(page.status, 200);
  assert.equal(page.jsonBody.messages.length, 60);
  assert.equal(page.jsonBody.nextBeforeCursor, 'm192');
  assert.equal(page.jsonBody.hasMore, true);
  assert.equal(page.jsonBody.totalCount, 251);
  const old = await handleListMessages(request(''));
  assert.equal(old.jsonBody.messages.length, 150);
  assert.equal(old.jsonBody.hasMore, true);
  assert.equal(old.jsonBody.oldestMessageId, 'm102');
  for (const query of ['?limit=0', '?limit=201', '?limit=1.5', '?limit=', '?before=m2&after=m3', '?limit=60&before=bad%27id']) {
    assert.equal((await handleListMessages(request(query))).status, 400, query);
  }
  assert.equal((await handleListMessages(request('?limit=60&before=unknown'))).status, 404);
  assert.equal((await handleListMessages(request('?limit=60&before=m192', false))).status, 401);
  const forward = await handleListMessages(request('?limit=60&after=m1'));
  assert.equal(forward.jsonBody.messages[0].messageId, 'm2');
  assert.equal(forward.jsonBody.nextAfterCursor, 'm61');
  assert.equal(forward.jsonBody.hasMore, true);
});

test('forward pages catch up across more than one reconnect window without duplicates', async () => {
  const fixture = await stores();
  for (const store of [fixture.memory, fixture.azure]) {
    const ids = [];
    let after = 'm1';
    do {
      const page = await store.listMessagePage('page', { limit: 60, after });
      ids.push(...page.messages.map((m) => m.messageId));
      after = page.hasMore ? page.nextAfterCursor : '';
    } while (after);
    assert.deepEqual(ids, Array.from({ length: 250 }, (_, i) => `m${i + 2}`));
    assert.deepEqual((await store.listMessagePage('page', { after: 'm251' })).messages, []);
    assert.equal(await store.listMessagePage('page', { after: 'missing' }), null);
    assert.equal((await store.listMessagePage('page', { before: 'm2', limit: 1 })).hasMore, false);
  }
});

test('empty sessions, tied sequence cursors and pre-sequence history retain every message', async () => {
  const { memory, azure, rows, azureSession } = await stores();
  for (const store of [memory, azure]) {
    await store.appendMessage('page', { messageId: 'tie', seq: 500, role: 'user', content: 'Tied seq',
      createdAt: new Date(1700000000500).toISOString() });
    const backward = await store.listMessagePage('page', { before: 'tie', limit: 1 });
    assert.equal(backward.messages[0].messageId, 'm250');
    assert.equal((await store.listMessagePage('page', { after: 'm250', limit: 1 })).messages[0].messageId, 'tie');
  }
  for (const row of rows.values()) delete row.seq;
  await azureSession.updateSession('page', { messageCount: undefined });
  const page = await azure.listMessagePage('page', { limit: 60 });
  assert.equal(page.totalCount, 252);
  assert.equal(page.messages.at(-1).messageId, 'tie');
  const empty = new MemoryStore();
  await empty.createSession({ sessionId: 'empty', memberId: 'owner', hostId: 'a' });
  assert.deepEqual((await empty.listMessagePage('empty')).messages, []);
  assert.equal((await empty.listMessagePage('empty')).hasMore, false);
});

test('Azure permanent-session metadata round-trips across Table string chunks and rejects oversized state', async () => {
  const rows = new Map();
  const azure = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {}, listHosts: async () => [],
    sessionsTable: {
      async getEntity(pk, key) {
        const row = rows.get(`${pk}/${key}`);
        if (!row) throw Object.assign(new Error('Missing'), { statusCode: 404 });
        return structuredClone(row);
      },
      async upsertEntity(row) { rows.set(`${row.partitionKey}/${row.rowKey}`, { ...row, etag: 'etag' }); },
      async updateEntity(row) { await this.upsertEntity(row); },
      async *listEntities() { yield* rows.values(); },
    },
  });
  await azure.createSession({ sessionId: 'large', memberId: 'owner', hostId: 'a', isSuperMaster: true });
  const checkpoint = { goalsAndPreferences: '中😀'.repeat(12000) };
  await azure.updateSession('large', { compactCheckpoint: checkpoint });
  assert.ok(rows.get('session/large').payloadChunkCount > 1);
  assert.deepEqual((await azure.getSession('large')).compactCheckpoint, checkpoint);
  assert.deepEqual((await azure.listSessionsForMember('owner'))[0].compactCheckpoint, checkpoint);
  await azure.updateSession('large', { compactCheckpoint: { version: 1 } });
  assert.equal(rows.get('session/large').payloadChunkCount, undefined);
  await assert.rejects(azure.updateSession('large', { oversized: 'x'.repeat(400000) }), /bounded Table entity budget/);
  assert.deepEqual((await azure.getSession('large')).compactCheckpoint, { version: 1 });
});

test('legacy backfill racing a visible append never permanently double-counts its row', async () => {
  const { azure, azureSession } = await stores();
  await azureSession.updateSession('page', { messageCount: undefined });
  const upsert = azure.messagesTable.upsertEntity.bind(azure.messagesTable);
  let observed = false;
  azure.messagesTable.upsertEntity = async (row) => {
    await upsert(row);
    const duringAppend = await azure.listMessagePage('page', { limit: 1 });
    assert.equal(duringAppend.messages[0].messageId, 'racing');
    observed = true;
  };
  await azure.appendMessage('page', { messageId: 'racing', role: 'user', content: 'Concurrent append' });
  assert.equal(observed, true);
  assert.equal((await azure.listMessagePage('page')).totalCount, 252);
});

test('assistant provenance is recorded by the assigned host and survives history reads after a move', async (t) => {
  const { memory, azure, azureSession } = await stores();
  const savedTokens = process.env.HUB_HOST_TOKENS_JSON;
  const tokens = { a: 'fixture-host-a', b: 'fixture-host-b' };
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify(tokens);
  t.after(() => {
    resetStoreForTest(null);
    if (savedTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON;
    else process.env.HUB_HOST_TOKENS_JSON = savedTokens;
  });
  for (const [store, sessions] of [[memory, memory], [azure, azureSession]]) {
    resetStoreForTest(store);
    const append = (hostId, data, credential = tokens[hostId]) => handleAppendMessage({
      params: { sessionId: 'page' },
      headers: new Headers({ 'x-hub-host-id': hostId, 'x-hub-host-token': credential }),
      json: async () => ({ content: 'A reply', executionNode: 'forged', ...data }),
    });
    assert.equal((await append('a', {}, tokens.b)).status, 403);
    assert.equal((await append('b', {})).status, 403);
    const recorded = {
      messageId: 'reply_recorded',
      turnId: 't_recorded',
      effectiveModel: 'gpt-5.5', requestedModel: 'auto', responseModel: 'gpt-6.3-astra',
      nativeResponseIds: ['native-a', 'native-b', 'native-a', 'invalid id'],
      durationMs: 32000,
      turnTelemetry: { requestedEffort: 'xhigh', effectiveEffort: 'auto', effortFallback: true },
    };
    const [first, retry] = await Promise.all([append('a', recorded), append('a', { ...recorded, messageId: undefined })]);
    assert.equal(first.status, 201);
    assert.deepEqual(retry, first);
    assert.equal((await store.listMessagePage('page', { limit: 1 })).totalCount, 252);
    assert.equal((await sessions.getSession('page')).lastMessagePreview, 'A reply');
    assert.deepEqual(await append('a', { ...recorded, content: 'Different reply', durationMs: 1 }), first);
    const reply = first.jsonBody.message;
    assert.match(reply.executionNode, /^node-[a-f0-9]{10}$/);
    assert.equal(reply.effectiveModel, 'gpt-6.3-astra');
    assert.equal(reply.modelConfirmed, true);
    assert.deepEqual(reply.nativeResponseIds, ['native-a', 'native-b']);
    const lateFailure = await append('a', { turnId: recorded.turnId, role: 'system', status: 'failed' });
    assert.deepEqual(lateFailure, first);
    assert.equal(reply.reasoningMeta.effortFallback, true);
    await sessions.updateSession('page', { hostId: 'b' });
    assert.equal((await append('b', { turnId: recorded.turnId, messageId: reply.messageId, responseModel: 'gpt-5.5' })).status, 409);
    const second = (await append('b', {
      effectiveModel: 'gpt-5.5', modelConfirmed: true, requestedModel: 'gpt-5.5',
    })).jsonBody.message;
    assert.notEqual(second.executionNode, reply.executionNode);
    assert.equal(second.effectiveModel, undefined);
    assert.equal(second.modelConfirmed, false);
    assert.deepEqual((await store.listMessagePage('page', { limit: 2 })).messages, [reply, second]);
  }
});
