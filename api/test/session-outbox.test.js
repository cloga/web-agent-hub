'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore, AzureStorageStore, pendingTurnDigest } = require('../src/lib/store');
const { createQueueService } = require('../src/lib/sessionQueue');

function azureFixture() {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  const rows = new Map();
  const blobs = new Map();
  const blobTimes = new Map();
  let version = 0;
  let conflicts = 0;
  const key = (pk, rk) => `${pk}|${rk}`;
  const table = {
    async createEntity(entity) {
      const id = key(entity.partitionKey, entity.rowKey);
      if (rows.has(id)) throw Object.assign(new Error('EntityAlreadyExists'), { statusCode: 409 });
      rows.set(id, { ...structuredClone(entity), etag: String(++version) });
    },
    async getEntity(pk, rk) {
      const row = rows.get(key(pk, rk));
      if (!row) throw Object.assign(new Error('ResourceNotFound'), { statusCode: 404 });
      return structuredClone(row);
    },
    async upsertEntity(entity) {
      rows.set(key(entity.partitionKey, entity.rowKey), { ...structuredClone(entity), etag: String(++version) });
    },
    async updateEntity(entity, mode, options) {
      assert.equal(mode, 'Replace');
      const id = key(entity.partitionKey, entity.rowKey);
      if (rows.get(id)?.etag !== options.etag) {
        conflicts++;
        throw Object.assign(new Error('UpdateConditionNotSatisfied'), { statusCode: 412 });
      }
      if (typeof entity.payloadJson === 'string') {
        assert.ok(entity.payloadJson.length < 32768, 'session Table property stays below 64KiB UTF-16');
      }
      rows.set(id, { ...structuredClone(entity), etag: String(++version) });
    },
    async deleteEntity(pk, rk) { rows.delete(key(pk, rk)); },
    async *listEntities({ queryOptions }) {
      const filter = String(queryOptions?.filter || '');
      const eqMatch = filter.match(/PartitionKey eq '([^']+)'/);
      const geMatch = filter.match(/PartitionKey ge '([^']+)'/);
      const ltMatch = filter.match(/PartitionKey lt '([^']+)'/);
      for (const entity of rows.values()) {
        if (eqMatch && entity.partitionKey !== eqMatch[1]) continue;
        if (geMatch && entity.partitionKey < geMatch[1]) continue;
        if (ltMatch && entity.partitionKey >= ltMatch[1]) continue;
        yield structuredClone(entity);
      }
    },
  };
  store.sessionsTable = table;
  store.messagesTable = table;
  const listBlobsPrefixes = [];
  store.blobContainer = {
    async *listBlobsFlat({ prefix }) {
      listBlobsPrefixes.push(prefix);
      for (const name of blobs.keys()) if (name.startsWith(prefix)) yield {
        name, properties: { lastModified: blobTimes.get(name) },
      };
    },
    getBlockBlobClient(id) {
      return {
        async uploadData(buffer) { blobs.set(id, Buffer.from(buffer)); blobTimes.set(id, new Date()); },
        async downloadToBuffer() {
          assert.ok(blobs.has(id), 'referenced payload Blob exists');
          return blobs.get(id);
        },
        async deleteIfExists() { blobs.delete(id); },
      };
    },
  };
  return { store, table, rows, blobs, blobTimes, listBlobsPrefixes, conflicts: () => conflicts };
}

test('Azure insert-only terminal receipts return the winning payload to concurrent callbacks', async () => {
  const { store, rows, blobs } = azureFixture();
  await store.createSession({ sessionId: 'exec', hostId: 'host', memberId: 'owner' });
  const receipt = { messageId: 'm_receipt', turnId: 'turn', role: 'system', status: 'failed', content: 'a'.repeat(350000) };
  const outputs = await Promise.all(['First failure', 'Second failure'].map((executionError) =>
    store.appendMessage('exec', { ...receipt, executionError }, { insertOnly: true })));
  assert.deepEqual(outputs[0], outputs[1]);
  assert.deepEqual(await store.getInsertedMessage('exec', receipt.messageId), outputs[0]);
  assert.equal([...rows.values()].filter((row) => row.messageId === 'm_receipt').length, 1);
  assert.equal(blobs.size, 1);
  blobs.clear();
  await assert.rejects(store.getInsertedMessage('exec', receipt.messageId), /referenced payload Blob exists/);
});

test('Azure insert-only receipt keeps its blob when a committed create returns a retry conflict', async (t) => {
  const { store, blobs } = azureFixture();
  await store.createSession({ sessionId: 'exec', hostId: 'host', memberId: 'owner' });
  const create = store.messagesTable.createEntity.bind(store.messagesTable);
  t.mock.method(store.messagesTable, 'createEntity', async (entity) => {
    await create(entity);
    if (entity.messageId === 'm_receipt') throw Object.assign(new Error('Retry conflict'), { statusCode: 409 });
  });
  const message = { messageId: 'm_receipt', turnId: 'turn', role: 'system', status: 'failed', content: 'a'.repeat(350000) };
  const saved = await store.appendMessage('exec', message, { insertOnly: true });
  assert.deepEqual(await store.getInsertedMessage('exec', message.messageId), saved);
  assert.equal(blobs.size, 1);
  assert.equal((await store.getSession('exec')).messageCount, 1);
});

for (const size of [16384, 40000, 350000]) {
  test(`immutable Azure outbox round-trips ${size} characters with bounded Table properties and cleans payloads`, async () => {
    const { store, rows, blobs } = azureFixture();
    const payload = {
      createdAt: new Date().toISOString(),
      envelopes: [{ hostId: 'host', turnId: 'turn', envelope: { payload: { prompt: 'x'.repeat(size) } } }],
    };
    await store.putQueueOutbox('s', 'out', payload);
    await store.putQueueOutbox('s', 'out', { ...payload, envelopes: [] });
    assert.deepEqual((await store.getQueueOutbox('s', 'out')).envelopes, payload.envelopes);
    assert.equal(await store.getQueueOutbox('other-session', 'out'), null);
    for (const row of rows.values()) {
      for (const value of Object.values(row)) if (typeof value === 'string') assert.ok(value.length < 32768);
      assert.ok(Buffer.byteLength(JSON.stringify(row), 'utf16le') < 1024 * 1024);
    }
    assert.equal(blobs.size, size > 336000 ? 1 : 0, 'losing immutable Blob upload is reclaimed');
    assert.deepEqual(await store.listQueueOutboxes('s'), [{ outboxId: 'out', createdAt: payload.createdAt }]);
    await store.deleteQueueOutbox('s', 'out');
    await store.deleteQueueOutbox('s', 'out');
    assert.equal(rows.size, 0);
    assert.equal(blobs.size, 0);
  });
}

test('Azure outbox never converts unavailable storage or missing Blob payloads into a successful read', async () => {
  const { store } = azureFixture();
  const origGetEntity = store.messagesTable.getEntity.bind(store.messagesTable);
  store.messagesTable.getEntity = async () => { throw Object.assign(new Error('unavailable'), { statusCode: 503 }); };
  await assert.rejects(store.getQueueOutbox('s', 'out'), /unavailable/);
  await assert.rejects(store.deleteQueueOutbox('s', 'out'), /unavailable/);
  await assert.rejects(store.ackPendingTurn('host', 'turn'), /unavailable/);
  store.messagesTable.getEntity = origGetEntity;
  await store.enqueuePendingTurn('host', 'turn', { sessionId: 's', turnId: 'turn', payload: {} });
  store.messagesTable.deleteEntity = async () => { throw Object.assign(new Error('pending delete unavailable'), { statusCode: 503 }); };
  await assert.rejects(store.ackPendingTurn('host', 'turn'), /pending delete unavailable/);
});

test('Azure ACK repair compares the original command and never deletes through a concurrent replacement', async (t) => {
  const { store } = azureFixture();
  const enqueue = (prompt) => store.enqueuePendingTurn('host', 'turn', { sessionId: 's', turnId: 'turn', payload: { prompt } });
  await enqueue('original');
  const expectedDigest = pendingTurnDigest(await store.getPendingTurn('host', 'turn'));
  const original = await store.messagesTable.getEntity('pendingTurn:host', 'turn');
  t.mock.method(store.messagesTable, 'deleteEntity', async (_pk, _id, options) => {
    assert.equal(options.etag, original.etag);
    await enqueue('replacement');
    throw Object.assign(new Error('ETag mismatch'), { statusCode: 412 });
  }, { times: 1 });
  assert.equal(await store.ackPendingTurn('host', 'turn', { expectedDigest }), false);
  assert.equal(await store.ackPendingTurn('host', 'turn', { expectedDigest }), false);
  const pending = await store.getPendingTurn('host', 'turn');
  assert.equal(pending.envelope.payload.prompt, 'replacement');
  assert.equal(await store.ackPendingTurn('host', 'turn', { expectedDigest: pendingTurnDigest(pending) }), true);
  assert.equal(await store.getPendingTurn('host', 'turn'), null);
});

test('large two-host outbox survives an interrupted Azure ETag dequeue and racing recovery workers', async () => {
  const f = azureFixture();
  const { store } = f;
  await store.sessionsTable.createEntity({
    partitionKey: 'session', rowKey: 's',
    payloadJson: JSON.stringify({ sessionId: 's', memberId: 'owner', hostId: 'host', queuedTurns: [] }),
  });
  let preparations = 0;
  const sent = [];
  const options = {
    store, publish: async () => {}, resolveMember: async () => ({ memberId: 'owner' }),
    submit: async (_store, _session, _member, _body, opts) => {
      preparations++;
      for (const hostId of ['host', 'other-host']) await opts.dispatch(store, hostId, {
        turnId: `${opts.turnId}_${hostId}`, payload: { prompt: 'history '.repeat(2048) },
      });
      return { status: 202, jsonBody: { turnId: opts.turnId } };
    },
    dispatch: async (_store, hostId, envelope) => sent.push({ hostId, envelope }),
  };
  const service = createQueueService(options);
  await Promise.all(['a', 'b', 'c'].map((id) =>
    service.mutate('s', { memberId: 'owner' }, 'POST', '', { clientItemId: id, prompt: id })));
  assert.ok(f.conflicts() > 0);
  const update = store.sessionsTable.updateEntity.bind(store.sessionsTable);
  let interrupted = true;
  store.sessionsTable.updateEntity = async (entity, ...args) => {
    if (interrupted && JSON.parse(entity.payloadJson).queueOutbox?.length) throw new Error('interrupted CAS');
    return update(entity, ...args);
  };
  await assert.rejects(service.drain('s'), /interrupted CAS/);
  assert.equal((await store.getSession('s')).queuedTurns.length, 3);
  assert.equal(sent.length, 0);
  assert.equal((await store.listQueueOutboxes('s')).length, 1);
  interrupted = false;
  // No handoff has happened yet; pending-turn retrieval is unnecessary in this storage-only fixture.
  store.getPendingTurn = async () => null;
  await Promise.all(Array.from({ length: 4 }, () => createQueueService(options).drain('s')));
  const session = await store.getSession('s');
  assert.equal(preparations, 1);
  assert.equal(session.queuedTurns.length, 2);
  assert.equal(sent.length, 2);
  assert.equal(new Set(sent.map((s) => s.envelope.turnId)).size, 2);
  assert.equal((await store.listQueueOutboxes('s')).length, 0);
});

test('Memory outboxes detach payload objects from callers and remain session scoped', async () => {
  const store = new MemoryStore();
  const payload = { createdAt: new Date().toISOString(), envelopes: [{ turnId: 'original' }] };
  await store.putQueueOutbox('s', 'out', payload);
  payload.envelopes.length = 0;
  const record = await store.getQueueOutbox('s', 'out');
  record.envelopes.length = 0;
  assert.equal((await store.getQueueOutbox('s', 'out')).envelopes.length, 1);
  assert.equal(await store.getQueueOutbox('other', 'out'), null);
});

test('Azure ETag conflict replays handoff completion against terminal denial without erasing it', async () => {
  const f = azureFixture();
  const { store } = f;
  await store.createSession({ sessionId: 's', memberId: 'owner', hostId: 'host' });
  const service = createQueueService({
    store, publish: async () => {}, resolveMember: async () => ({ memberId: 'owner' }),
  });
  const createdAt = new Date().toISOString();
  await store.putQueueOutbox('s', 'out', {
    createdAt, memberId: 'owner',
    envelopes: [{ hostId: 'host', turnId: 'turn', envelope: { sessionId: 's', turnId: 'turn', payload: {} } }],
  });
  await store.enqueuePendingTurn('host', 'turn', { sessionId: 's', turnId: 'turn', payload: {} });
  await store.updateSession('s', {
    queueActiveTurns: { turn: { hostId: 'host' } },
    queueOutbox: [{ outboxId: 'out', hostId: 'host', turnId: 'turn', memberId: 'owner', createdAt }],
  });
  const update = store.sessionsTable.updateEntity.bind(store.sessionsTable);
  let raced = false;
  store.sessionsTable.updateEntity = async (entity, ...args) => {
    if (!raced && JSON.parse(entity.payloadJson).queueOutbox?.length === 0) {
      raced = true;
      await service.denyPending('s', 'host', 'turn', 'owner');
    }
    return update(entity, ...args);
  };
  await service.flushOutbox('s');
  assert.ok(raced);
  assert.ok(f.conflicts() > 0, 'real stale ETag write was rejected and mutator retried');
  assert.deepEqual((await store.getSession('s')).queueOutbox, []);
  assert.deepEqual((await store.getSession('s')).queueActiveTurns, {});
  assert.match((await store.getSession('s')).queueError, /authorized|permitted/);
  assert.equal(await store.getPendingTurn('host', 'turn'), null);
  assert.equal(await store.getQueueOutbox('s', 'out'), null);
});

for (const backend of ['memory', 'azure']) {
  test(`${backend}: input that outlives the orphan grace cannot acquire a dangling session pointer`, async () => {
    const store = backend === 'memory' ? new MemoryStore() : azureFixture().store;
    await store.createSession({ sessionId: 's', memberId: 'owner', hostId: 'host' });
    const service = createQueueService({ store });
    const put = store.putQueueOutbox.bind(store);
    const clock = Date.now;
    store.putQueueOutbox = async (...args) => {
      const saved = await put(...args);
      Date.now = () => clock() + 11 * 60000;
      await service.cleanupOutboxes('s');
      return saved;
    };
    try {
      await assert.rejects(service.submitImmediate('s', { memberId: 'owner' }, { prompt: 'expired upload' }),
        (error) => error.status === 409);
      assert.equal((await store.getSession('s')).queueDispatch, undefined);
      assert.deepEqual(await store.listQueueOutboxes('s'), []);
    } finally { Date.now = clock; }
  });

  test(`${backend}: concurrent cleanup protects unlinked input and crash recovery dispatches it once`, async () => {
    const store = backend === 'memory' ? new MemoryStore() : azureFixture().store;
    await store.createSession({ sessionId: 's', memberId: 'owner', hostId: 'host' });
    const sent = [];
    const options = {
      store, publish: async () => {}, resolveMember: async () => ({ memberId: 'owner' }),
      submit: async (_store, _session, _member, body, opts) => {
        await opts.dispatch(store, 'host', { turnId: opts.turnId, payload: { prompt: body.prompt } });
        return { status: 202, jsonBody: { turnId: opts.turnId } };
      },
      dispatch: async (_store, _host, envelope) => sent.push(envelope),
    };
    const service = createQueueService(options);
    const put = store.putQueueOutbox.bind(store);
    let inputId;
    store.putQueueOutbox = async (sid, id, payload) => {
      const saved = await put(sid, id, payload);
      if (id.startsWith('input_')) {
        inputId = id;
        // A different delivery finishes while this input has no session pointer yet.
        await createQueueService(options).cleanupOutboxes(sid);
        assert.ok(await store.getQueueOutbox(sid, id), 'fresh in-flight input survives cleanup');
      }
      return saved;
    };
    const mutate = store.mutateSession.bind(store);
    let crash = true;
    store.mutateSession = async (...args) => {
      const result = await mutate(...args);
      if (crash && result.session?.queueDispatch?.inputOutboxId) {
        crash = false;
        throw new Error('crash after linking protected input');
      }
      return result;
    };
    store.getPendingTurn = async () => null;
    await assert.rejects(service.submitImmediate('s', { memberId: 'owner' }, { prompt: 'x'.repeat(350000) }),
      /crash after linking protected input/);
    const session = await store.getSession('s');
    await store.updateSession('s', {
      queueDispatch: { ...session.queueDispatch, leaseExpiresAt: new Date(0).toISOString() },
    });
    await createQueueService(options).drain('s');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].payload.prompt.length, 350000);
    assert.equal((await store.getSession('s')).queueDispatch, null);
    // Payloads with no remaining pointer become reclaimable after the grace window.
    const clock = Date.now;
    Date.now = () => clock() + 11 * 60000;
    try { await service.cleanupOutboxes('s'); } finally { Date.now = clock; }
    assert.equal(await store.getQueueOutbox('s', inputId), null);
  });
}

test('failed Table inserts leave aged Blobs discoverable without per-session hot-path ListBlobs scans', async () => {
  const { store, blobs, blobTimes, listBlobsPrefixes } = azureFixture();
  const create = store.messagesTable.createEntity.bind(store.messagesTable);
  store.messagesTable.createEntity = async () => { throw Object.assign(new Error('before insert'), { statusCode: 503 }); };
  await assert.rejects(store.putQueueOutbox('s', 'out', {
    createdAt: new Date().toISOString(), envelopes: [{ payload: 'x'.repeat(350000) }],
  }), /before insert/);
  assert.equal(blobs.size, 1);
  assert.equal((await store.listQueueOutboxes('s')).length, 0);
  const service = createQueueService({ store });
  // Default hot-path cleanupOutboxes must never trigger listBlobsFlat.
  await service.cleanupOutboxes('s');
  assert.equal(listBlobsPrefixes.length, 0, 'default cleanupOutboxes must not call listBlobsFlat');
  assert.equal(blobs.size, 1);
  // Explicit includeBlobs / global cleanup protects young uploads and live reservations, then reclaims aged orphans.
  await service.cleanupOutboxes('s', { includeBlobs: true });
  assert.equal(blobs.size, 1, 'young upload protected');
  for (const name of blobs.keys()) blobTimes.set(name, new Date(0));
  await create({
    partitionKey: 'session', rowKey: 's',
    payloadJson: JSON.stringify({ sessionId: 's', queueDispatch: { outboxId: 'out' } }),
  });
  await service.cleanupOutboxes('s', { includeBlobs: true });
  assert.equal(blobs.size, 1, 'live reservation protected even when upload is old');
  await store.updateSession('s', { queueDispatch: null });
  await service.cleanupOutboxes('s', { includeBlobs: true });
  assert.equal(blobs.size, 0, 'unreferenced failed upload reclaimed');
  store.messagesTable.createEntity = create;
  await store.putQueueOutbox('deleted-session', 'saved', {
    createdAt: new Date().toISOString(), envelopes: [{ payload: 'y'.repeat(350000) }],
  });
  for (const name of blobs.keys()) blobTimes.set(name, new Date(0));
  await store.cleanupQueueOutboxBlobs('', Date.now());
  assert.equal(blobs.size, 1, 'accepted Table row protects its Blob without a session reference');
  store.messagesTable.createEntity = async () => { throw Object.assign(new Error('before insert'), { statusCode: 503 }); };
  await assert.rejects(store.putQueueOutbox('deleted-session', 'orphan', {
    createdAt: new Date().toISOString(), envelopes: [{ payload: 'z'.repeat(350000) }],
  }), /before insert/);
  for (const name of blobs.keys()) blobTimes.set(name, new Date(0));
  await store.cleanupQueueOutboxBlobs('', Date.now());
  assert.equal(blobs.size, 1, 'global sweep reclaims missing-session orphan but retains accepted payload');
});

for (const backend of ['memory', 'azure']) {
  test(`${backend}: large pending handoff uses Blob-capable storage and honors the seven-day recovery retention`, async () => {
    const store = backend === 'memory' ? new MemoryStore() : azureFixture().store;
    const envelope = { type: 'turn.start', turnId: 'turn', payload: { prompt: 'x'.repeat(350000) } };
    await store.enqueuePendingTurn('host', 'turn', envelope, { ttlMs: 7 * 86400000 });
    assert.deepEqual((await store.getPendingTurn('host', 'turn')).envelope, envelope);
    assert.equal((await store.listPendingTurns('host', { now: Date.now() + 6 * 86400000 })).length, 1);
    assert.equal((await store.listPendingTurns('host', { now: Date.now() + 8 * 86400000 })).length, 0);
  });
}

test('AzureStorageStore.upsertHost uses ETag CAS with 409/412 retry to prevent lost updates', async () => {
  const f = azureFixture();
  const { store } = f;
  store.hostsTable = store.sessionsTable;
  const readHost = async (hostId) => JSON.parse((await store.hostsTable.getEntity('host', hostId)).payloadJson);

  // Concurrent creation race (409) merges cleanly without failing
  const [r1, r2] = await Promise.all([
    store.upsertHost({ hostId: 'h_cas', displayName: 'Node A', adapterType: 'dsh' }),
    store.upsertHost({ hostId: 'h_cas', activeTurnsCount: 3, adapterType: 'dsh' }),
  ]);
  assert.equal(r1.hostId, 'h_cas');
  assert.equal(r2.hostId, 'h_cas');
  const created = await readHost('h_cas');
  assert.equal(created.displayName, 'Node A');
  assert.equal(created.activeTurnsCount, 3);

  // Concurrent update race (412) preserves disjoint fields from both writers
  const origGet = store.hostsTable.getEntity.bind(store.hostsTable);
  let barrierRelease;
  const barrier = new Promise((resolve) => { barrierRelease = resolve; });
  let firstReads = 0;
  store.hostsTable.getEntity = async (...args) => {
    const res = await origGet(...args);
    if (firstReads < 2) {
      firstReads += 1;
      if (firstReads === 2) barrierRelease();
      await barrier;
    }
    return res;
  };
  await Promise.all([
    store.upsertHost({ hostId: 'h_cas', version: '0.2.61' }),
    store.upsertHost({ hostId: 'h_cas', busy: true }),
  ]);
  assert.ok(f.conflicts() > 0, 'concurrent upsertHost must hit and retry ETag 412 conflict');
  const merged = await readHost('h_cas');
  assert.equal(merged.version, '0.2.61');
  assert.equal(merged.busy, true);
});

test('flushOutbox backs off after repeated failures and abandons non-denied poison pills after max attempts', async () => {
  const store = new MemoryStore();
  await store.createSession({ sessionId: 's_poison', memberId: 'owner', hostId: 'host' });
  const createdAt = new Date().toISOString();
  await store.putQueueOutbox('s_poison', 'ob_poison', {
    createdAt, memberId: 'owner',
    envelopes: [{ hostId: 'host', turnId: 't_poison', envelope: { sessionId: 's_poison', turnId: 't_poison', payload: {} } }],
  });
  await store.updateSession('s_poison', {
    queueActiveTurns: { t_poison: { hostId: 'host' } },
    queueOutbox: [{ outboxId: 'ob_poison', hostId: 'host', turnId: 't_poison', memberId: 'owner', createdAt }],
  });

  let dispatchCalls = 0;
  const service = createQueueService({
    store,
    publish: async () => {},
    resolveMember: async () => ({ memberId: 'owner' }),
    dispatch: async () => {
      dispatchCalls += 1;
      throw new Error('permanent storage failure');
    },
    outboxMaxAttempts: 3,
    outboxRetryBaseMs: 80,
    outboxRetryMaxMs: 400,
  });

  // Attempt 1 fails -> immediate retry allowed (leaseExpiresAt = epoch 0)
  await assert.rejects(service.flushOutbox('s_poison'), /permanent storage failure/);
  assert.equal(dispatchCalls, 1);
  assert.equal((await store.getSession('s_poison')).queueOutbox[0].attempts, 1);

  // Attempt 2 fails -> enters backoff window (leaseExpiresAt >= now + 80ms)
  const before2 = Date.now();
  await assert.rejects(service.flushOutbox('s_poison'), /permanent storage failure/);
  assert.equal(dispatchCalls, 2);
  const after2 = (await store.getSession('s_poison')).queueOutbox[0];
  assert.equal(after2.attempts, 2);
  assert.ok(Date.parse(after2.leaseExpiresAt) >= before2 + 60);

  // Within backoff window -> flushOutbox skips without hammering dispatch
  await service.flushOutbox('s_poison');
  assert.equal(dispatchCalls, 2);

  // Wait past backoff -> Attempt 3 hits maxAttempts and abandons poison pill
  await new Promise((resolve) => setTimeout(resolve, 100));
  await service.flushOutbox('s_poison');
  assert.equal(dispatchCalls, 3);
  const terminal = await store.getSession('s_poison');
  assert.deepEqual(terminal.queueOutbox, []);
  assert.deepEqual(terminal.queueActiveTurns, {});
  assert.match(terminal.queueError, /Outbox delivery abandoned after 3 attempts/);
  assert.equal(await store.getQueueOutbox('s_poison', 'ob_poison'), null);
});

test('recoverHostQueues throttles global cleanup across sessions and skips per-session scans on idle history', async () => {
  const { recoverHostQueues } = require('../src/functions/sessionQueue');
  const store = new MemoryStore();
  const baseNow = Date.now();
  const oldIso = new Date(baseNow - 60 * 60 * 1000).toISOString();
  await store.createSession({ sessionId: 's_idle_clean', memberId: 'owner', hostId: 'h_throttle' });
  await store.createSession({ sessionId: 's_idle_orphan', memberId: 'owner', hostId: 'h_throttle' });
  store.sessions.get('s_idle_clean').updatedAt = oldIso;
  store.sessions.get('s_idle_orphan').updatedAt = oldIso;
  await store.putQueueOutbox('s_idle_orphan', 'ob_stale', { createdAt: oldIso, envelopes: [] });

  let globalBlobCleanups = 0;
  let perSessionBlobCleanups = 0;
  let globalOutboxScans = 0;
  const listedSessions = [];
  store.cleanupQueueOutboxBlobs = async (prefix) => {
    if (!prefix) globalBlobCleanups += 1;
    else perSessionBlobCleanups += 1;
    return 0;
  };
  const origListAll = store.listAllQueueOutboxes.bind(store);
  store.listAllQueueOutboxes = async (opts) => {
    globalOutboxScans += 1;
    return origListAll(opts);
  };
  const origListOutboxes = store.listQueueOutboxes.bind(store);
  store.listQueueOutboxes = async (sid) => {
    listedSessions.push(sid);
    return origListOutboxes(sid);
  };

  // First call runs 1 global outbox table scan + 1 global blob sweep, touching only s_idle_orphan (never s_idle_clean).
  await recoverHostQueues(store, 'h_throttle', { now: baseNow });
  assert.equal(globalBlobCleanups, 1);
  assert.equal(perSessionBlobCleanups, 0);
  assert.equal(globalOutboxScans, 1);
  assert.deepEqual(listedSessions, ['s_idle_orphan']);
  assert.equal(await store.getQueueOutbox('s_idle_orphan', 'ob_stale'), null);

  // Subsequent calls within the 1-hour window do zero global or per-session outbox scans.
  await recoverHostQueues(store, 'h_throttle', { now: baseNow + 30 * 60 * 1000 });
  assert.equal(globalBlobCleanups, 1);
  assert.equal(perSessionBlobCleanups, 0);
  assert.equal(globalOutboxScans, 1);
  assert.deepEqual(listedSessions, ['s_idle_orphan']);

  // After 1 hour elapses, the next scheduled global sweep runs once.
  await recoverHostQueues(store, 'h_throttle', { now: baseNow + 60 * 60 * 1000 });
  assert.equal(globalBlobCleanups, 2);
  assert.equal(perSessionBlobCleanups, 0);
  assert.equal(globalOutboxScans, 2);
  assert.deepEqual(listedSessions, ['s_idle_orphan']);

  // Explicit force flags still run on demand.
  await recoverHostQueues(store, 'h_throttle', { now: baseNow + 60 * 60 * 1000 + 1000, forceBlobCleanup: true, forceStaleSweep: true });
  assert.equal(globalBlobCleanups, 3);
  assert.equal(perSessionBlobCleanups, 0);
  assert.equal(globalOutboxScans, 3);
});

test('Azure durable outbox cleanup lease coordinates across cold-started instances and concurrent heartbeats', async () => {
  const { recoverHostQueues } = require('../src/functions/sessionQueue');
  const f = azureFixture();
  const makeInstance = () => {
    const inst = Object.create(AzureStorageStore.prototype);
    inst._ensureInit = async () => {};
    inst.sessionsTable = f.table;
    inst.messagesTable = f.table;
    inst.blobContainer = f.store.blobContainer;
    return inst;
  };
  const instA = makeInstance();
  const instB = makeInstance();
  const baseNow = Date.now();
  const oldIso = new Date(baseNow - 30 * 60 * 1000).toISOString();

  for (let i = 0; i < 20; i += 1) {
    await instA.createSession({ sessionId: `s_hist_${i}`, memberId: 'owner', hostId: 'h_azure' });
  }
  await instA.putQueueOutbox('s_hist_3', 'ob_aged', { createdAt: oldIso, envelopes: [] });
  await instA.putQueueOutbox('s_hist_4', 'ob_fresh', { createdAt: new Date(baseNow).toISOString(), envelopes: [] });

  // Two cold-started instances racing concurrently: ETag/409 CAS ensures only ONE runs global ListBlobs.
  await Promise.all([
    recoverHostQueues(instA, 'h_azure', { now: baseNow }),
    recoverHostQueues(instB, 'h_azure', { now: baseNow }),
  ]);
  assert.deepEqual(f.listBlobsPrefixes, ['queue-outbox/'], 'exactly one global ListBlobs across concurrent cold starts');
  assert.equal(await instA.getQueueOutbox('s_hist_3', 'ob_aged'), null, 'aged orphan outbox row reclaimed via range scan');
  assert.ok(await instA.getQueueOutbox('s_hist_4', 'ob_fresh'), 'fresh outbox row protected within orphan grace');

  // A brand-new cold-started instance 10 minutes later honors the durable maintenance row -> zero ListBlobs!
  const instC = makeInstance();
  await recoverHostQueues(instC, 'h_azure', { now: baseNow + 10 * 60 * 1000 });
  assert.deepEqual(f.listBlobsPrefixes, ['queue-outbox/'], 'cold-started instance honors durable 1-hour cooldown');

  // After the 1-hour durable cooldown expires, a fresh instance runs the next single global sweep.
  const instD = makeInstance();
  await recoverHostQueues(instD, 'h_azure', { now: baseNow + 60 * 60 * 1000 + 1 });
  assert.deepEqual(f.listBlobsPrefixes, ['queue-outbox/', 'queue-outbox/']);
  assert.equal(await instD.getQueueOutbox('s_hist_4', 'ob_fresh'), null, 'previously fresh orphan reclaimed once aged');
});
