'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
let postInvocation;
const originalLoad = Module._load;
Module._load = function (request) {
  if (request === '@azure/functions') return { app: { http() {}, hook: { postInvocation(fn) { postInvocation = fn; } } } };
  return originalLoad.apply(this, arguments);
};
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { summarizeAnomalies, recordAnomaly, MAX_RECORDS } = require('../src/lib/anomalyInbox');
const { buildReflection } = require('../src/lib/autonomousPatrol');
const { signSessionToken, buildSessionCookie } = require('../src/lib/auth');
const {
  handleSuperMasterAnomalies, handleSuperMasterReflection, handleSuperMasterPatrolPresets, handleSuperMasterDirectory,
} = require('../src/functions/superMaster');

function azureStore() {
  const store = Object.create(AzureStorageStore.prototype);
  const rows = new Map();
  let version = 0;
  const error = (statusCode) => Object.assign(new Error(`Storage ${statusCode}`), { statusCode });
  store._ensureInit = async () => {};
  store.sessionsTable = {
    async getEntity(pk, rk) {
      const row = rows.get(`${pk}:${rk}`);
      if (!row) throw error(404);
      return structuredClone(row);
    },
    async createEntity(row) {
      const key = `${row.partitionKey}:${row.rowKey}`;
      if (rows.has(key)) throw error(409);
      rows.set(key, { ...row, etag: String(++version) });
    },
    async updateEntity(row, mode, { etag }) {
      const key = `${row.partitionKey}:${row.rowKey}`;
      if (rows.get(key)?.etag !== etag) throw error(412);
      rows.set(key, { ...row, etag: String(++version) });
    },
    async deleteEntity(pk, rk, { etag }) {
      if (rows.get(`${pk}:${rk}`)?.etag !== etag) throw error(412);
      rows.delete(`${pk}:${rk}`);
    },
    async *listEntities({ queryOptions }) {
      const pk = queryOptions.filter.match(/PartitionKey eq '([^']+)'/)[1];
      for (const row of [...rows.values()]) if (row.partitionKey === pk) yield structuredClone(row);
    },
  };
  return { store, rows };
}

for (const kind of ['memory', 'azure']) {
  test(`${kind}: bounded persistence, fingerprint aggregation, redaction, TTL and idempotent presets`, async () => {
    const { store, rows } = kind === 'azure' ? azureStore() : { store: new MemoryStore() };
    const input = {
      category: 'api_5xx', source: 'test', memberId: 'owner',
      message: 'Failure 42 Bearer credential', sample: { token: 'secret-value', url: 'https://example.test?' + 'sig=private' },
    };
    await store.recordAnomaly(input);
    await store.recordAnomaly({ ...input, message: 'Failure 43 Bearer other-credential' });
    let records = await store.listAnomalies();
    assert.equal(records.length, 1);
    assert.equal(records[0].occurrences, 2);
    assert.doesNotMatch(JSON.stringify(records), /secret-value|private|other-credential/);
    await store.recordAnomaly({ ...input, source: 'expired' }, Date.now() - 8 * 86400000);
    assert.equal((await store.listAnomalies()).length, 1);
    for (let i = 0; i <= MAX_RECORDS; i++) await store.recordAnomaly({ ...input, source: `route-${i}`, sample: 'x'.repeat(100000) });
    records = await store.listAnomalies();
    assert.equal(records.length, MAX_RECORDS);
    for (const row of rows?.values() || []) assert.ok(Buffer.byteLength(row.payloadJson, 'utf16le') < 64000);
    const task = { taskId: 'daily-platform-patrol', enabled: true };
    await Promise.all([store.enablePatrolPreset('owner', task), store.enablePatrolPreset('owner', task)]);
    assert.equal((await store.listPatrolPresets('owner')).length, 1);
    assert.equal((await store.listPatrolPresets('other')).length, 0);
  });
}

test('Azure optimistic concurrency preserves occurrences', async () => {
  const { store } = azureStore();
  await Promise.all(Array.from({ length: 5 }, () => store.recordAnomaly({ category: 'api_5xx', source: 'race', message: 'error' })));
  assert.equal((await store.listAnomalies())[0].occurrences, 5);
});

test('query aggregates hourly buckets, filters the requested window and identifies recurring fingerprints', async () => {
  const store = new MemoryStore();
  const now = Date.now();
  const input = { category: 'api_5xx', source: 'route', message: 'failure' };
  await store.recordAnomaly(input, now);
  await store.recordAnomaly(input, now - 2 * 3600000);
  assert.equal(summarizeAnomalies(await store.listAnomalies(), { hours: 1, now }).total, 1);
  const summary = summarizeAnomalies(await store.listAnomalies(), { hours: 24, now, minOccurrences: 2 });
  assert.equal(summary.total, 2);
  assert.equal(summary.recurring, 1);
  assert.equal(summary.bySeverity.error, 2);
  assert.equal(summary.top[0].recurring, true);
});

test('telemetry failure does not alter committed work orders; failure transitions are captured once', async () => {
  const store = new MemoryStore();
  await store.createSession({ sessionId: 'room', memberId: 'owner', hostId: 'home-pc', kind: 'room' });
  const order = await store.createWorkOrder('room', { status: 'running' });
  await store.mutateWorkOrder('room', order.workOrderId, () => ({ patch: { status: 'failed' } }));
  await store.mutateWorkOrder('room', order.workOrderId, () => ({ patch: { summary: 'updated' } }));
  assert.equal((await store.listAnomalies())[0].occurrences, 1);
  store.recordAnomaly = async () => { throw new Error('Offline storage'); };
  await recordAnomaly(store, { category: 'api_5xx' });
  assert.equal((await store.createWorkOrder('room', { status: 'blocked' })).status, 'blocked');
});

test('ask_agents and host upgrade observations use actual runtime telemetry fields', async () => {
  const store = new MemoryStore();
  const run = await store.saveSuperMasterRun({ runId: 'run', memberId: 'owner', results: [{ hostId: 'h', status: 'pending' }] });
  await store.mutateSuperMasterRun(run.runId, (r) => ({ ...r, results: [{ hostId: 'h', status: 'timeout' }] }));
  await store.mutateSuperMasterRun(run.runId, (r) => r);
  await store.upsertHost({ hostId: 'h', updateStatus: { lastResult: 'error', lastError: 'Upgrade failed' } });
  await store.upsertHost({ hostId: 'h', updateStatus: { lastResult: 'deferred-busy' } });
  const summary = summarizeAnomalies(await store.listAnomalies());
  assert.equal(summary.byCategory.ask_agents_error, 1);
  assert.equal(summary.byCategory.host_upgrade_issue, 2);
});

function request(path = '', memberId = 'owner', method = 'GET', body = {}) {
  const cookie = memberId ? buildSessionCookie(signSessionToken(memberId), { secure: false }).split(';')[0] : '';
  return { url: `http://localhost/api/super-master/${path}`, method, headers: { cookie }, async json() { return body; } };
}

test('authenticated queries enforce bounds, isolate members, preserve 25KB directory budget, and enable presets idempotently', async () => {
  process.env.HUB_ALLOW_DEV_DEFAULTS = '1';
  process.env.HUB_SESSION_SECRET = 'anomaly-test-secret-at-least-16';
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    for (const handler of [handleSuperMasterAnomalies, handleSuperMasterReflection, handleSuperMasterPatrolPresets]) {
      assert.equal((await handler(request('', null))).status, 401);
    }
    for (const query of ['hours=0', 'hours=169', 'hours=1.5', 'minOccurrences=-1', 'category=bad']) {
      assert.equal((await handleSuperMasterAnomalies(request(`anomalies?${query}`))).status, 400);
    }
    assert.equal((await handleSuperMasterReflection(request('reflection?days=31'))).status, 400);
    await store.recordAnomaly({ category: 'api_5xx', memberId: 'owner', message: 'Private error' });
    assert.equal((await handleSuperMasterAnomalies(request('anomalies', 'wife'))).jsonBody.total, 0);
    await store.recordAnomaly({ category: 'api_5xx', memberId: 'wife', hostId: 'denied-host', message: 'Revoked host evidence' });
    await store.recordAnomaly({ category: 'api_5xx', memberId: 'wife', sessionId: 'missing-session', message: 'Removed session evidence' });
    assert.equal((await handleSuperMasterAnomalies(request('anomalies', 'wife'))).jsonBody.total, 0);
    assert.equal((await handleSuperMasterAnomalies(request('anomalies'))).jsonBody.total, 3);
    const directory = await handleSuperMasterDirectory(request('directory'));
    assert.equal(directory.status, 200);
    assert.equal(directory.jsonBody.anomalies24h.total, 3);
    assert.ok(Buffer.byteLength(JSON.stringify({ anomalies24h: directory.jsonBody.anomalies24h })) < 200);
    for (let i = 0; i < 100; i++) {
      await store.createSession({ sessionId: `sm_${i}`, memberId: 'owner', hostId: 'home-pc', isSuperMaster: true });
      await store.createWorkOrder(`sm_${i}`, { status: 'running', title: 'Large pointer title '.repeat(30) });
    }
    const large = await handleSuperMasterDirectory(request('directory'));
    assert.equal(large.status, 200);
    assert.ok(Buffer.byteLength(JSON.stringify(large.jsonBody)) < 25000);
    assert.equal(large.jsonBody.anomalies24h, undefined);
    assert.equal((await handleSuperMasterReflection(request('reflection'))).status, 200);
    const body = { presetId: 'daily-platform-patrol', timeZone: 'Asia/Shanghai' };
    await handleSuperMasterPatrolPresets(request('patrol/presets', 'owner', 'POST', body));
    const result = await handleSuperMasterPatrolPresets(request('patrol/presets', 'owner', 'POST', body));
    assert.equal(result.jsonBody.scheduledTasks.length, 1);
    assert.equal(result.jsonBody.scheduledTasks[0].status, 'pending_host_installation');
    assert.equal((await handleSuperMasterPatrolPresets(request('patrol/presets', 'wife'))).jsonBody.scheduledTasks.length, 0);
    assert.equal((await handleSuperMasterPatrolPresets(request('', 'owner', 'POST', { ...body, timeZone: 'invalid' }))).status, 400);
  } finally { resetStoreForTest(); }
});

test('reflection distills repeated rejections, escalations, latency and anomalies without authorizing actions', () => {
  const now = Date.now();
  const orders = Array.from({ length: 2 }, (_, i) => ({
    workOrderId: `w${i}`, status: 'timed_out', verificationStatus: 'escalated',
    updatedAt: new Date(now).toISOString(), escalationMeta: { reason: 'Missing credential' },
    verificationHistory: [{ verdict: 'rejected', evidence: 'Missing regression evidence', at: new Date(now).toISOString() }],
  }));
  const result = buildReflection(orders, { items: [{ recurring: true, occurrences: 2, message: 'HTTP failure', fingerprint: 'fp' }] });
  assert.equal(result.guardrailCandidates.length, 3);
  assert.equal(result.guardrailCandidates.find((r) => r.kind === 'escalation').level, 'L3');
  assert.equal(result.platformFixCandidates[0].level, 'L2');
  assert.ok([...result.guardrailCandidates, ...result.platformFixCandidates].every((r) => r.automaticAction === false));
});

test('HTTP hook captures unhandled/5xx errors and game failures, never successful or non-HTTP invocations', async () => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    const invocationContext = { options: { trigger: { type: 'httpTrigger' } }, functionName: 'gameStep' };
    await postInvocation({ invocationContext, result: { status: 503 } });
    await postInvocation({ invocationContext, error: new Error('token=private') });
    await postInvocation({ invocationContext, result: { status: 200 } });
    await postInvocation({ invocationContext: { options: { trigger: { type: 'timerTrigger' } } }, error: new Error('timer') });
    const result = summarizeAnomalies(await store.listAnomalies());
    assert.equal(result.byCategory.api_5xx, 2);
    assert.equal(result.byCategory.game_fallback, 2);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  } finally { resetStoreForTest(); }
});
