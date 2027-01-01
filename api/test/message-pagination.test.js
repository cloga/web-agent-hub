'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { handleListMessages } = require('../src/functions/sessions');
const { indexedTable } = require('./helpers/indexed-table');

async function stores(count = 251) {
  const memory = new MemoryStore();
  await memory.createSession({ sessionId: 'page', memberId: 'owner', hostId: 'a' });
  const azureSession = new MemoryStore();
  await azureSession.createSession({ sessionId: 'page', memberId: 'owner', hostId: 'a' });
  const { table, rows, metrics } = indexedTable({ emptyPage: true, serverPageSize: 41 });
  const azure = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    getSession: azureSession.getSession.bind(azureSession),
    mutateSession: azureSession.mutateSession.bind(azureSession),
    messagesTable: table,
  });
  for (let i = 1; i <= count; i++) {
    const message = { messageId: `m${i}`, content: `Message ${i}`, createdAt: new Date(1700000000000 + i).toISOString(),
      seq: i * 2, role: i % 2 ? 'user' : 'assistant' };
    await memory.appendMessage('page', message);
    await azure.appendMessage('page', message);
  }
  return { memory, azure, rows, metrics, azureSession };
}

for (const kind of ['memory', 'azure']) {
  test(`${kind}: adaptive metadata survives point and page reads without injected text`, async () => {
    const store = (await stores(0))[kind];
    const escalationMeta = { triggered: true, mode: 'automatic', toModel: 'gpt-6.2-sol', reasons: ['logic', 'private text'],
      rawUserUtterance: 'private text', classifierMs: 0.12, fromEffort: 'none', toEffort: 'high', costTier: 'elevated' };
    await store.appendMessage('page', { messageId: 'm_t_voice', turnId: 't_voice', role: 'user', content: 'wrapper', escalationMeta });
    const row = await store.getMessage('page', 'm_t_voice');
    assert.deepEqual(row.escalationMeta.reasons, ['logic']);
    assert.equal(row.escalationMeta.toModel, 'gpt-6.2-sol');
    assert.doesNotMatch(JSON.stringify(row), /private text|rawUserUtterance/);
    assert.deepEqual((await store.listMessagePage('page', { limit: 1 })).messages[0].escalationMeta, row.escalationMeta);
  });

  test(`${kind}: phase notices keep reset metadata in point and paginated reads`, async () => {
    const store = (await stores(0))[kind];
    const append = (messageId, meta = {}) => store.appendMessage('page',
      { messageId, role: 'system', content: 'Phase notice', ...meta }, { insertOnly: true });
    const projectReset = { previousSessionId: 's_project_previous' };
    const chiefReset = { previousSessionId: 's_chief_previous', carriedQueueCount: 2, cancelledTurnCount: 0 };
    await append('legacy');
    await append('project', { resetMeta: projectReset });
    await append('chief', { resetMeta: chiefReset });
    const [legacy, project, chief] = (await store.listMessagePage('page')).messages;
    assert.equal(Object.hasOwn(legacy, 'resetMeta'), false);
    assert.deepEqual(project.resetMeta, projectReset);
    assert.deepEqual(chief.resetMeta, chiefReset);
    assert.deepEqual((await store.getMessage('page', 'project')).resetMeta, projectReset);
    assert.deepEqual((await append('chief')).resetMeta, chiefReset, 'idempotent appends return the stored metadata');
  });
}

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
  assert.ok(fixture.metrics.queries.some((query) => /RowKey gt '!m1r/.test(query.filter)));
});

test('10,000 indexed messages use one covering key range for tail, history and reconnect', async (t) => {
  const { azure, metrics, memory } = await stores(10_000);
  const durations = [];
  for (const options of [{ limit: 60 }, { limit: 60, before: 'm5000' }, { limit: 60, after: 'm5000' }]) {
    const start = performance.now();
    metrics.reads.length = 0;
    metrics.queries.length = 0;
    metrics.rows = metrics.bytes = metrics.pages = 0;
    const page = await azure.listMessagePage('page', options);
    durations.push(performance.now() - start);
    assert.deepEqual(page, await memory.listMessagePage('page', options));
    assert.equal(page.totalCount, 10_000);
    assert.equal(metrics.queries.length, 1);
    assert.equal(metrics.pages, 3, 'empty continuation plus two covering pages, with only the remaining rows requested');
    assert.equal(metrics.reads.length, options.before || options.after ? 2 : 1, 'state and optional cursor only');
    assert.ok(metrics.rows <= 63);
    assert.ok(metrics.bytes < 64 * 1024);
    assert.match(metrics.queries[0].filter, /RowKey ge '!m1[fr]' and RowKey lt '!m1[fr]g'/);
  }
  t.diagnostic(`10k messages: ${Math.max(...durations).toFixed(1)} ms max, <=63 Table rows, <64 KiB, 0 body point reads`);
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

test('empty sessions and tied sequence/timestamp cursors retain every message', async () => {
  const { memory, azure } = await stores();
  for (const store of [memory, azure]) {
    await store.appendMessage('page', { messageId: 'tie', seq: 500, role: 'user', content: 'Tied seq',
      createdAt: new Date(1700000000250).toISOString() });
    const backward = await store.listMessagePage('page', { before: 'tie', limit: 1 });
    assert.equal(backward.messages[0].messageId, 'm250');
    assert.equal((await store.listMessagePage('page', { after: 'm250', limit: 1 })).messages[0].messageId, 'tie');
  }
  const page = await azure.listMessagePage('page', { limit: 60 });
  assert.equal(page.totalCount, 252);
  assert.equal(page.messages.at(-1).messageId, 'm251');
  const empty = new MemoryStore();
  await empty.createSession({ sessionId: 'empty', memberId: 'owner', hostId: 'a' });
  assert.deepEqual((await empty.listMessagePage('empty')).messages, []);
  assert.equal((await empty.listMessagePage('empty')).hasMore, false);
});

test('Azure message indexes carry sequences above Edm.Int32 without changing numeric cursors', async (t) => {
  const { memory, azure } = await stores(0);
  const table = azure.messagesTable;
  const publish = table.submitTransaction.bind(table);
  const seq = 2 ** 31;
  t.mock.method(table, 'submitTransaction', async (actions) => {
    for (const [, row] of actions) {
      assert.ok(!Object.values(row).some((value) => Number.isInteger(value) && value >= seq),
        'Azure Table rejects untyped integers outside Edm.Int32');
    }
    return publish(actions);
  });
  const createdAt = '2026-01-01T00:00:00.000Z';
  for (const store of [memory, azure]) {
    assert.equal((await store.appendMessage('page', { messageId: 'high', seq, createdAt })).seq, seq);
    assert.equal((await store.appendMessage('page', { messageId: 'next', createdAt })).seq, seq + 1);
    assert.equal((await store.appendMessage('page', { messageId: 'high', createdAt })).seq, seq);
  }
  for (const options of [{ limit: 1 }, { before: 'next' }, { after: 'high' }]) {
    assert.deepEqual(await azure.listMessagePage('page', options), await memory.listMessagePage('page', options));
  }
});

test('Azure queued promotion recomputes its timestamp floor when a newer append wins the index ETag', async (t) => {
  const { azure } = await stores(0);
  const table = azure.messagesTable;
  const publish = table.submitTransaction.bind(table);
  await azure.appendMessage('page', { content: 'Initial message' });
  let winner;
  let injected = false;
  const enqueuedAt = '2026-01-01T00:00:00.000Z';
  t.mock.method(table, 'submitTransaction', async (actions) => {
    if (!injected) {
      injected = true;
      winner = await azure.appendMessage('page', {
        role: 'assistant', content: 'Concurrent reply', createdAt: new Date(Date.now() + 10_000).toISOString(),
      });
    }
    return publish(actions);
  });
  const input = { messageId: 'm_t_q_queued', role: 'user', content: 'Queued input', enqueuedAt };
  const promoted = await azure.appendMessage('page', input);
  const replay = await azure.appendMessage('page', input);
  assert.equal(promoted.enqueuedAt, enqueuedAt);
  assert.equal(promoted.seq, winner.seq + 1);
  assert.ok(promoted.createdAt > winner.createdAt);
  assert.deepEqual(replay, promoted);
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

test('legacy backfill resumes after an interrupted batch and counts concurrent appends once', async (t) => {
  const { azure, metrics } = await stores(0);
  const recoveryMeta = { reason: 'pre_start_auto_retry', interruptedTurnId: 'legacy-turn' };
  for (let i = 1; i <= 37; i++) {
    const message = { messageId: `legacy${i}`, createdAt: new Date(1700000000000 + i).toISOString(), content: `Legacy ${i}` };
    const rowKey = i === 37 ? 'once_legacy37' : message.createdAt.replace(/\D/g, '') + `_${message.messageId}`;
    await azure.messagesTable.createEntity({ ...message, partitionKey: 'page', rowKey, payloadJson: JSON.stringify(message),
      ...(i === 37 ? { recoveryMetaJson: JSON.stringify(recoveryMeta) } : {}) });
  }
  const publish = azure.messagesTable.submitTransaction.bind(azure.messagesTable);
  let commits = 0;
  const failure = t.mock.method(azure.messagesTable, 'submitTransaction', async (actions) => {
    if (++commits === 2) throw Object.assign(new Error('interrupted'), { statusCode: 503 });
    await publish(actions);
  });
  await assert.rejects(azure.listMessagePage('page'), /interrupted/);
  failure.mock.restore();
  metrics.queries.length = 0;
  const { messages } = await azure.listMessagePage('page');
  assert.notEqual(metrics.queries[0].filter.match(/RowKey gt '([^']*)'/)[1], '');
  assert.deepEqual(messages.map((m) => m.messageId), Array.from({ length: 37 }, (_, i) => `legacy${i + 1}`));
  assert.deepEqual(messages.at(-1).recoveryMeta, recoveryMeta);
  assert.deepEqual((await azure.listMessagePage('page', { after: 'legacy36' })).messages, [messages.at(-1)]);
  const appends = await Promise.all(['winner', 'retry'].map((content) =>
    azure.appendMessage('page', { messageId: 'same', content }, { insertOnly: true })));
  assert.deepEqual(appends[0], appends[1]);
  const page = await azure.listMessagePage('page', { after: 'legacy37' });
  assert.equal(page.totalCount, 38);
  assert.deepEqual(page.messages, [appends[0]]);
});

test('phase search reads only a bounded window of unindexed Azure history without backfill', async (t) => {
  const { azure, metrics, rows } = await stores(0);
  for (let i = 0; i < 8; i++) {
    const message = { messageId: `legacy${i}`, seq: i + 1, content: `Legacy conversation ${i}` };
    await azure.messagesTable.createEntity({
      partitionKey: 'page', rowKey: `2026121200000000${i}_legacy${i}`, payloadJson: JSON.stringify(message),
    });
  }
  t.mock.method(azure, '_ensureMessageIndex', () => assert.fail('Search must not migrate legacy history'));
  const page = await azure.listMessagePage('page', { limit: 3, readOnly: true, includeLegacy: true });
  assert.deepEqual(page.messages.map((message) => message.messageId), ['legacy0', 'legacy1', 'legacy2']);
  assert.equal(page.hasMore, true);
  assert.equal(rows.size, 8);
  assert.equal(metrics.queries.length, 1);
  assert.equal(metrics.rows, 4);
});
