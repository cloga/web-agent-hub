'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore, AzureStorageStore } = require('../src/lib/store');
const { summarizeAnomalies } = require('../src/lib/anomalyInbox');

function storageError(statusCode, code = '') {
  return Object.assign(new Error(`Storage ${statusCode}${code ? ` (${code})` : ''}`), { statusCode, code });
}

function createInMemoryTable() {
  const rows = new Map();
  let version = 0;
  const keyOf = (pk, rk) => `${pk}\0${rk}`;

  const checkCondition = (action) => {
    const [op, row, , opts = {}] = action;
    const key = keyOf(row.partitionKey, row.rowKey);
    const existing = rows.get(key);
    if (op === 'create') {
      if (existing) throw storageError(409, 'EntityAlreadyExists');
    } else if (op === 'update') {
      if (!existing) throw storageError(404, 'ResourceNotFound');
      if (opts.etag && opts.etag !== '*' && existing.etag !== opts.etag) {
        throw storageError(412, 'UpdateConditionNotSatisfied');
      }
    } else if (op === 'delete') {
      if (!existing) throw storageError(404, 'ResourceNotFound');
      if (opts.etag && opts.etag !== '*' && existing.etag !== opts.etag) {
        throw storageError(412, 'UpdateConditionNotSatisfied');
      }
    }
  };

  const applyAction = (action) => {
    const [op, row, mode = 'Replace'] = action;
    const key = keyOf(row.partitionKey, row.rowKey);
    if (op === 'create') {
      rows.set(key, { ...structuredClone(row), etag: String(++version) });
    } else if (op === 'update') {
      const prev = rows.get(key);
      const next = mode === 'Merge' ? { ...prev, ...structuredClone(row) } : structuredClone(row);
      rows.set(key, { ...next, etag: String(++version) });
    } else if (op === 'delete') {
      rows.delete(key);
    }
  };

  return {
    rows,
    async getEntity(pk, rk) {
      const row = rows.get(keyOf(pk, rk));
      if (!row) throw storageError(404, 'ResourceNotFound');
      return structuredClone(row);
    },
    async createEntity(row) {
      checkCondition(['create', row]);
      applyAction(['create', row]);
    },
    async updateEntity(row, mode = 'Replace', opts = {}) {
      checkCondition(['update', row, mode, opts]);
      applyAction(['update', row, mode, opts]);
    },
    async upsertEntity(row, mode = 'Replace') {
      const key = keyOf(row.partitionKey, row.rowKey);
      const prev = rows.get(key);
      const next = prev && mode === 'Merge' ? { ...prev, ...structuredClone(row) } : structuredClone(row);
      rows.set(key, { ...next, etag: String(++version) });
    },
    async deleteEntity(pk, rk, opts = {}) {
      checkCondition(['delete', { partitionKey: pk, rowKey: rk }, 'Replace', opts]);
      applyAction(['delete', { partitionKey: pk, rowKey: rk }]);
    },
    async submitTransaction(actions) {
      for (const action of actions) checkCondition(action);
      for (const action of actions) applyAction(action);
    },
    async *listEntities({ queryOptions } = {}) {
      const filter = String(queryOptions?.filter || '');
      const pkMatch = filter.match(/PartitionKey eq '([^']+)'/);
      for (const row of [...rows.values()]) {
        if (pkMatch && row.partitionKey !== pkMatch[1]) continue;
        yield structuredClone(row);
      }
    },
  };
}

function createInMemoryBlobContainer() {
  const blobs = new Map();
  return {
    blobs,
    getBlockBlobClient(key) {
      return {
        async upload(data) {
          blobs.set(key, Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(String(data)));
        },
        async downloadToBuffer() {
          if (!blobs.has(key)) throw storageError(404, 'BlobNotFound');
          return Buffer.from(blobs.get(key));
        },
        async deleteIfExists() {
          blobs.delete(key);
        },
      };
    },
  };
}

function createStore(kind) {
  if (kind === 'memory') return new MemoryStore();
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  store._ledgerRevision = 0;
  store.hostsTable = createInMemoryTable();
  store.sessionsTable = createInMemoryTable();
  store.messagesTable = createInMemoryTable();
  store.blobContainer = createInMemoryBlobContainer();
  return store;
}

for (const kind of ['memory', 'azure']) {
  test(`${kind}: upsertHost authOnly preserves previous fields and never emits duplicate host_upgrade_issue`, async () => {
    const store = createStore(kind);
    const missing = await store.upsertHost(
      { hostId: 'host-auth', adapterType: 'copilot-cli', copilotAuthStatus: 'authenticated' },
      { authOnly: true, authObservedAtMs: 1700000000000 },
    );
    assert.equal(missing, null);

    const initial = await store.upsertHost({
      hostId: 'host-auth',
      displayName: 'Home Copilot',
      adapterType: 'copilot-cli',
      version: '0.2.100',
      updateStatus: {
        lastResult: 'error',
        lastError: 'Bundle sha256 mismatch',
        latestVersion: '0.2.101',
        lastCheckedAt: '2026-12-31T10:00:00.000Z',
      },
    });
    assert.equal(summarizeAnomalies(await store.listAnomalies()).byCategory.host_upgrade_issue, 1);

    const afterAuth = await store.upsertHost(
      { hostId: 'host-auth', adapterType: 'copilot-cli', copilotAuthStatus: 'authenticated' },
      { authOnly: true, authObservedAtMs: 1700000005000 },
    );
    assert.ok(afterAuth);
    assert.equal(afterAuth.displayName, 'Home Copilot');
    assert.equal(afterAuth.version, '0.2.100');
    assert.equal(afterAuth.lastSeenAt, initial.lastSeenAt);
    assert.equal(afterAuth.copilotAuthStatus, 'authenticated');
    assert.deepEqual(afterAuth.updateStatus, initial.updateStatus);

    const persisted = await store.getHost('host-auth');
    assert.equal(persisted.displayName, 'Home Copilot');
    assert.equal(persisted.copilotAuthStatus, 'authenticated');
    assert.equal(persisted.lastSeenAt, initial.lastSeenAt);
    assert.equal(summarizeAnomalies(await store.listAnomalies()).byCategory.host_upgrade_issue, 1);
  });

  test(`${kind}: upsertHost failure transition, repeated heartbeat dedup, and new lastCheckedAt recurrence parity`, async () => {
    const store = createStore(kind);
    const failedAtT1 = {
      lastResult: 'error',
      lastError: 'HTTP 503 fetching manifest',
      latestVersion: '0.2.110',
      lastCheckedAt: '2026-12-31T11:00:00.000Z',
    };

    await store.upsertHost({ hostId: 'host-hb', adapterType: 'copilot-cli', updateStatus: failedAtT1 });
    await store.upsertHost({ hostId: 'host-hb', adapterType: 'copilot-cli', updateStatus: failedAtT1 });
    await store.upsertHost({ hostId: 'host-hb', adapterType: 'copilot-cli', updateStatus: failedAtT1 });
    assert.equal(summarizeAnomalies(await store.listAnomalies()).byCategory.host_upgrade_issue, 1);

    // A fresh poll attempt with a new lastCheckedAt records a recurrence once.
    const failedAtT2 = { ...failedAtT1, lastCheckedAt: '2026-12-31T11:05:00.000Z' };
    await store.upsertHost({ hostId: 'host-hb', adapterType: 'copilot-cli', updateStatus: failedAtT2 });
    await store.upsertHost({ hostId: 'host-hb', adapterType: 'copilot-cli', updateStatus: failedAtT2 });
    assert.equal(summarizeAnomalies(await store.listAnomalies()).byCategory.host_upgrade_issue, 2);

    // Healthy recovery does not emit an anomaly; subsequent rollback emits once.
    await store.upsertHost({
      hostId: 'host-hb',
      adapterType: 'copilot-cli',
      updateStatus: { lastResult: 'up-to-date', lastError: '', latestVersion: '0.2.110', lastCheckedAt: '2026-12-31T11:10:00.000Z' },
    });
    assert.equal(summarizeAnomalies(await store.listAnomalies()).byCategory.host_upgrade_issue, 2);

    const rolledBack = {
      lastResult: 'rolled-back',
      lastError: 'Early exit',
      latestVersion: '0.2.110',
      lastCheckedAt: '2026-12-31T11:15:00.000Z',
    };
    await store.upsertHost({ hostId: 'host-hb', adapterType: 'copilot-cli', updateStatus: rolledBack });
    await store.upsertHost({ hostId: 'host-hb', adapterType: 'copilot-cli', updateStatus: rolledBack });
    assert.equal(summarizeAnomalies(await store.listAnomalies()).byCategory.host_upgrade_issue, 3);
  });

  test(`${kind}: mutateSession CAS conflict retry preserves concurrent patches and enforces maxRetries`, async () => {
    const store = createStore(kind);
    await store.createSession({ sessionId: 'sess-cas', memberId: 'owner', hostId: 'home-pc', title: 'initial' });

    let attemptsA = 0;
    let releaseA;
    const enteredA = new Promise((resolve) => {
      releaseA = resolve;
    });
    let continueA;
    const waitA = new Promise((resolve) => {
      continueA = resolve;
    });

    const pA = store.mutateSession('sess-cas', async (snapshot) => {
      attemptsA += 1;
      if (attemptsA === 1) {
        releaseA();
        await waitA;
      }
      return { patch: { preferredModel: 'gpt-5', seenTitle: snapshot.title }, result: attemptsA };
    }, { retryBaseDelayMs: 0 });

    await enteredA;
    const pB = store.mutateSession('sess-cas', async () => ({
      patch: { title: 'updated-by-B' },
      result: 'B',
    }), { retryBaseDelayMs: 0 });
    await pB;
    continueA();

    const resA = await pA;
    assert.equal(attemptsA, 2);
    assert.equal(resA.result, 2);
    assert.equal(resA.session.title, 'updated-by-B');
    assert.equal(resA.session.preferredModel, 'gpt-5');
    assert.equal(resA.session.seenTitle, 'updated-by-B');

    const persisted = await store.getSession('sess-cas');
    assert.equal(persisted.title, 'updated-by-B');
    assert.equal(persisted.preferredModel, 'gpt-5');

    // Exceeding maxRetries throws the same conflict error on both stores.
    await assert.rejects(
      () => store.mutateSession('sess-cas', async () => {
        await store.mutateSession('sess-cas', async () => ({ patch: { title: 'interloper' } }), { retryBaseDelayMs: 0 });
        return { patch: { title: 'stale-writer' } };
      }, { maxRetries: 1, retryBaseDelayMs: 0 }),
      /Concurrent session update conflict exceeded retries/,
    );
  });

  test(`${kind}: mutateWorkOrder CAS conflict retry preserves concurrent patches and enforces maxRetries`, async () => {
    const store = createStore(kind);
    await store.createSession({ sessionId: 'room-cas', memberId: 'owner', hostId: 'home-pc', kind: 'room' });
    const order = await store.createWorkOrder('room-cas', { status: 'queued', summary: 'initial' });

    let attemptsA = 0;
    let releaseA;
    const enteredA = new Promise((resolve) => {
      releaseA = resolve;
    });
    let continueA;
    const waitA = new Promise((resolve) => {
      continueA = resolve;
    });

    const pA = store.mutateWorkOrder('room-cas', order.workOrderId, async (snapshot) => {
      attemptsA += 1;
      if (attemptsA === 1) {
        releaseA();
        await waitA;
      }
      return { patch: { status: 'running', seenSummary: snapshot.summary }, result: attemptsA };
    });

    await enteredA;
    await store.mutateWorkOrder('room-cas', order.workOrderId, async () => ({
      patch: { summary: 'updated-by-B' },
      result: 'B',
    }));
    continueA();

    const resA = await pA;
    assert.equal(attemptsA, 2);
    assert.equal(resA.result, 2);
    assert.equal(resA.workOrder.summary, 'updated-by-B');
    assert.equal(resA.workOrder.status, 'running');
    assert.equal(resA.workOrder.seenSummary, 'updated-by-B');

    const persisted = await store.getWorkOrder('room-cas', order.workOrderId);
    assert.equal(persisted.summary, 'updated-by-B');
    assert.equal(persisted.status, 'running');

    await assert.rejects(
      () => store.mutateWorkOrder('room-cas', order.workOrderId, async () => {
        await store.mutateWorkOrder('room-cas', order.workOrderId, async () => ({ patch: { summary: 'interloper' } }));
        return { patch: { summary: 'stale-writer' } };
      }, { maxRetries: 1 }),
      /Concurrent work order update conflict exceeded retries/,
    );
  });
}
