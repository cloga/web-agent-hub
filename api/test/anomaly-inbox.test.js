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
const {
  CATEGORIES,
  summarizeAnomalies,
  recordAnomaly,
  recordUnifiedPremergeDegradation,
  recordHostGhPushContradiction,
  recordRunawayTurn,
  MAX_RECORDS,
} = require('../src/lib/anomalyInbox');
const { buildReflection } = require('../src/lib/autonomousPatrol');
const { signSessionToken, buildSessionCookie, sha256Hex } = require('../src/lib/auth');
const { handleHostHeartbeat, RECOMMENDED_ADAPTER_VERSIONS } = require('../src/functions/hosts');
const { handleAppendMessage } = require('../src/functions/sessions');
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

test('ask_agents and host upgrade observations are edge-triggered and ignore busy deferrals', async () => {
  const store = new MemoryStore();
  const run = await store.saveSuperMasterRun({ runId: 'run', memberId: 'owner', results: [{ hostId: 'h', status: 'pending' }] });
  await store.mutateSuperMasterRun(run.runId, (r) => ({ ...r, results: [{ hostId: 'h', status: 'timeout' }] }));
  await store.mutateSuperMasterRun(run.runId, (r) => r);

  // Repeated heartbeats with the same upgrade error record only once (no 15x spam per 5m poll)
  await store.upsertHost({ hostId: 'h', updateStatus: { lastResult: 'error', lastError: 'Upgrade failed' } });
  await store.upsertHost({ hostId: 'h', updateStatus: { lastResult: 'error', lastError: 'Upgrade failed' } });
  await store.upsertHost({ hostId: 'h', updateStatus: { lastResult: 'error', lastError: 'Upgrade failed' } });
  // Normal busy deferrals must not emit host_upgrade_issue error anomalies
  await store.upsertHost({ hostId: 'h', updateStatus: { lastResult: 'deferred' } });
  await store.upsertHost({ hostId: 'h', updateStatus: { lastResult: 'deferred-busy' } });
  // Recovery followed by a distinct rollback transition records a second anomaly once
  await store.upsertHost({ hostId: 'h', updateStatus: { lastResult: 'up-to-date', lastError: '' } });
  await store.upsertHost({ hostId: 'h', updateStatus: { lastResult: 'rolled-back', lastError: 'Early exit' } });
  await store.upsertHost({ hostId: 'h', updateStatus: { lastResult: 'rolled-back', lastError: 'Early exit' } });
  // Auth-only update must not re-trigger upgrade anomalies
  await store.upsertHost({ hostId: 'h', adapterType: 'copilot-cli', copilotAuthStatus: 'authenticated' }, { authOnly: true });

  const summary = summarizeAnomalies(await store.listAnomalies());
  assert.equal(summary.byCategory.ask_agents_error, 1);
  assert.equal(summary.byCategory.host_upgrade_issue, 2);
});

test('ask_agents_error preserves redacted code, reason, and error in sample and distinguishes root causes', async () => {
  const store = new MemoryStore();
  const run = await store.saveSuperMasterRun({
    runId: 'run-detail',
    memberId: 'owner',
    superMasterSessionId: 'sm-1',
    results: [
      { hostId: 'h-ro', status: 'pending' },
      { hostId: 'h-ws', status: 'pending' },
      { hostId: 'h-to', status: 'pending' },
      { hostId: 'h-rt', status: 'pending' },
    ],
  });
  await store.mutateSuperMasterRun(run.runId, (r) => ({
    ...r,
    results: [
      { hostId: 'h-ro', status: 'failed', preflightFailure: 'readonly_unsupported', error: 'Host does not support readonly Bearer secret-tok-123' },
      { hostId: 'h-ws', status: 'failed', failureReason: 'workspace_unavailable', reason: 'repo missing', error: 'Workspace not found' },
      { hostId: 'h-to', status: 'timeout', error: 'Timed out after 25s' },
      { hostId: 'h-rt', status: 'error', error: 'Runtime crash token=supersecret' },
    ],
  }));

  const anomalies = (await store.listAnomalies()).filter((a) => a.category === 'ask_agents_error');
  assert.equal(anomalies.length, 4);
  const byHost = Object.fromEntries(anomalies.map((a) => [a.hostId, a]));

  assert.equal(byHost['h-ro'].message, 'ask_agents failed (readonly_unsupported)');
  assert.match(byHost['h-ro'].sample, /"code":"readonly_unsupported"/);
  assert.doesNotMatch(byHost['h-ro'].sample, /secret-tok-123/);
  assert.match(byHost['h-ro'].sample, /Bearer \[redacted\]/);

  assert.equal(byHost['h-ws'].message, 'ask_agents failed (workspace_unavailable)');
  assert.match(byHost['h-ws'].sample, /"code":"workspace_unavailable"/);
  assert.match(byHost['h-ws'].sample, /"reason":"repo missing"/);

  assert.equal(byHost['h-to'].message, 'ask_agents timeout');
  assert.match(byHost['h-to'].sample, /"error":"Timed out after 25s"/);

  assert.equal(byHost['h-rt'].message, 'ask_agents error');
  assert.doesNotMatch(byHost['h-rt'].sample, /supersecret/);
  assert.match(byHost['h-rt'].sample, /token=\[redacted\]/);

  // Distinct root causes produce distinct fingerprints so they do not collapse into one bucket.
  const fps = new Set(anomalies.map((a) => a.fingerprint));
  assert.equal(fps.size, 4);
});

function request(path = '', memberId = 'owner', method = 'GET', body = {}) {
  const cookie = memberId ? buildSessionCookie(signSessionToken(memberId), { secure: false }).split(';')[0] : '';
  return { url: `http://localhost/api/super-master/${path}`, method, headers: { cookie }, async json() { return body; } };
}

test('authenticated queries enforce bounds, isolate members, preserve the directory budget, and enable presets idempotently', async () => {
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
    assert.equal(large.status, 200, `100 distinct sessions need ${large.jsonBody.requiredBytes} bytes`);
    assert.ok(Buffer.byteLength(JSON.stringify(large.jsonBody)) < 16000);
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

test('reflection groups timeout aliases together, not with ordinary slow orders', () => {
  const updatedAt = new Date().toISOString();
  const orders = ['timed_out', 'timeout', 'completed'].map((status) => ({ status, updatedAt, durationMs: 1200000 }));
  const { guardrailCandidates } = buildReflection(orders, { items: [] });
  assert.deepEqual(guardrailCandidates.map(({ reason, occurrences }) => [reason, occurrences]), [['Work order timeout', 2]]);
});

test('reflection retains a human decision boundary across grouped rejection and latency evidence', () => {
  const updatedAt = new Date().toISOString();
  const order = { updatedAt, durationMs: 1200000, verificationHistory: [{ at: updatedAt, verdict: 'rejected', evidence: '缺少验证' }] };
  for (const orders of [[order, { ...order, pendingHumanApproval: true }], [{ ...order, escalationTier: 'needs_human_decision' }, order]]) {
    const { guardrailCandidates } = buildReflection(orders, { items: [] });
    assert.deepEqual(guardrailCandidates.map(({ kind, level, requiresHumanDecision, automaticAction }) =>
      [kind, level, requiresHumanDecision, automaticAction]), [['rejection', 'L3', true, false], ['latency', 'L3', true, false]]);
  }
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

test('silent_degradation category and unified premerge degradation probe aggregate hourly and fail open', async () => {
  assert.ok(CATEGORIES.includes('silent_degradation'));
  const store = new MemoryStore();
  const recommendedVersion = RECOMMENDED_ADAPTER_VERSIONS['copilot-cli'];

  // Up-to-date host missing unifiedPremerge capability -> records warning
  await recordUnifiedPremergeDegradation(store, {
    verificationStrategy: 'legacy_dual',
    isSuperMasterWorkOrder: true,
    isReadOnly: false,
    parallelVerification: true,
    memberId: 'owner',
    sessionId: 'sm_1',
    workOrderId: 'wo_1',
    recommendedVersions: RECOMMENDED_ADAPTER_VERSIONS,
    targetHosts: [{
      hostId: 'node-up-to-date',
      adapterType: 'copilot-cli',
      version: recommendedVersion,
      recommendedVersion,
      capabilities: {},
    }],
  });
  // Same hour repeat aggregates into the same fingerprint bucket
  await recordUnifiedPremergeDegradation(store, {
    verificationStrategy: 'legacy_dual',
    isSuperMasterWorkOrder: true,
    isReadOnly: false,
    parallelVerification: true,
    memberId: 'owner',
    sessionId: 'sm_1',
    workOrderId: 'wo_2',
    recommendedVersions: RECOMMENDED_ADAPTER_VERSIONS,
    targetHosts: [{
      hostId: 'node-up-to-date',
      adapterType: 'copilot-cli',
      version: recommendedVersion,
      recommendedVersion,
      capabilities: {},
    }],
  });

  // Non-contradictory cases must not emit silent_degradation
  await recordUnifiedPremergeDegradation(store, {
    verificationStrategy: 'hub_unified_premerge',
    isSuperMasterWorkOrder: true,
    targetHosts: [{ hostId: 'node-ok', adapterType: 'copilot-cli', version: recommendedVersion, recommendedVersion }],
  });
  await recordUnifiedPremergeDegradation(store, {
    verificationStrategy: 'legacy_dual',
    isSuperMasterWorkOrder: true,
    isReadOnly: true,
    targetHosts: [{ hostId: 'node-ro', adapterType: 'copilot-cli', version: recommendedVersion, recommendedVersion }],
  });
  await recordUnifiedPremergeDegradation(store, {
    verificationStrategy: 'legacy_dual',
    isSuperMasterWorkOrder: true,
    targetHosts: [{ hostId: 'node-old', adapterType: 'copilot-cli', version: '0.2.50', recommendedVersion }],
  });

  const records = await store.listAnomalies();
  assert.equal(records.length, 1);
  assert.equal(records[0].category, 'silent_degradation');
  assert.equal(records[0].severity, 'warning');
  assert.equal(records[0].hostId, 'node-up-to-date');
  assert.equal(records[0].occurrences, 2);
  assert.match(records[0].sample, /legacy_dual/);
  assert.match(records[0].sample, new RegExp(recommendedVersion.replace(/\./g, '\\.')));

  // Fail-open when telemetry storage throws
  store.recordAnomaly = async () => { throw new Error('telemetry offline'); };
  await assert.doesNotReject(() => recordUnifiedPremergeDegradation(store, {
    verificationStrategy: 'legacy_dual',
    isSuperMasterWorkOrder: true,
    targetHosts: [{ hostId: 'node-up-to-date', adapterType: 'copilot-cli', version: recommendedVersion, recommendedVersion }],
  }));
});

test('silent_degradation heartbeat gh push contradiction probe detects same-owner HTTPS mismatch, deduplicates hourly, and fails open', async (t) => {
  t.mock.method(require('../src/lib/factoryMetamonitorTick'), 'runFactoryMetamonitorTick', async () => {});
  t.mock.method(require('../src/lib/prGovernancePatrol'), 'runPrGovernancePatrolTick', async () => {});
  process.env.HUB_ALLOW_DEV_DEFAULTS = '1';
  process.env.HUB_SESSION_SECRET = 'anomaly-test-secret-at-least-16';
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    await store.saveAgentNode({
      agentId: 'host-gh-probe',
      displayName: 'GH Probe Host',
      adapterType: 'copilot-cli',
      allowedMembers: ['owner'],
      tokenHash: `sha256:${sha256Hex('host-token-gh-probe')}`,
    });
    const makeHeartbeatReq = (workspaceTree) => ({
      headers: new Headers({
        'x-hub-host-id': 'host-gh-probe',
        authorization: 'Bearer host-token-gh-probe',
      }),
      async json() {
        return {
          displayName: 'GH Probe Host',
          adapterType: 'copilot-cli',
          version: RECOMMENDED_ADAPTER_VERSIONS['copilot-cli'],
          controlPlane: {
            canCreatePr: true,
            ghPrOwners: ['cloga'],
            toolchains: { gh: 'auth:cloga', git: '2.55.0' },
          },
          workspaceTree,
        };
      },
    });

    const contradictedTree = [{
      workspaceId: 'ws-hub',
      title: 'web-agent-hub',
      path: '/repos/web-agent-hub',
      git: {
        repo: 'cloga/web-agent-hub',
        branch: 'main',
        remoteHost: 'github.com',
        pushTransport: 'https',
        pushHealth: 'blocked',
        pushHealthReason: 'gh 未安装或未登录 github.com',
      },
    }];

    // Two heartbeats in the same hour aggregate into 1 record with occurrences=2
    const res1 = await handleHostHeartbeat(makeHeartbeatReq(contradictedTree));
    const res2 = await handleHostHeartbeat(makeHeartbeatReq(contradictedTree));
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);

    // Non-contradictory workspaces (different owner or SSH transport) must not trigger
    await recordHostGhPushContradiction(store, {
      hostId: 'host-other-owner',
      controlPlane: { canCreatePr: true, toolchains: { gh: 'auth:cloga' } },
      workspaceTree: [
        {
          workspaceId: 'ws-other',
          git: { repo: 'other-org/repo', remoteHost: 'github.com', pushTransport: 'https', pushHealthReason: 'gh 未安装或未登录 github.com' },
        },
        {
          workspaceId: 'ws-ssh',
          git: { repo: 'cloga/ssh-repo', remoteHost: 'github.com', pushTransport: 'ssh', pushHealthReason: 'gh 未安装或未登录 github.com' },
        },
      ],
    });

    const records = await store.listAnomalies();
    assert.equal(records.length, 1);
    assert.equal(records[0].category, 'silent_degradation');
    assert.equal(records[0].severity, 'warning');
    assert.equal(records[0].source, 'heartbeat_gh_probe');
    assert.equal(records[0].hostId, 'host-gh-probe');
    assert.equal(records[0].occurrences, 2);
    assert.match(records[0].sample, /cloga\/web-agent-hub/);

    // Query API accepts category=silent_degradation
    const apiRes = await handleSuperMasterAnomalies(request('anomalies?category=silent_degradation'));
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.jsonBody.total, 2);
    assert.equal(apiRes.jsonBody.byCategory.silent_degradation, 2);

    // Telemetry error never blocks heartbeat
    store.recordAnomaly = async () => { throw new Error('storage down'); };
    const res3 = await handleHostHeartbeat(makeHeartbeatReq(contradictedTree));
    assert.equal(res3.status, 200);
  } finally {
    resetStoreForTest();
  }
});

test('runaway_turn category records warning and circuit-breaker telemetry, ignores empty snapshots, and fails open', async () => {
  assert.ok(CATEGORIES.includes('runaway_turn'));
  const store = new MemoryStore();

  await recordRunawayTurn(store, { runaway: null, memberId: 'owner', sessionId: 's1', hostId: 'h1' });
  await recordRunawayTurn(store, { runaway: { alerts: [], breach: null, latestAlert: null }, memberId: 'owner', sessionId: 's1', hostId: 'h1' });
  assert.equal((await store.listAnomalies()).length, 0);

  await recordRunawayTurn(store, {
    memberId: 'owner',
    sessionId: 's1',
    hostId: 'h1',
    turnId: 't1',
    runaway: {
      breach: null,
      latestAlert: { code: 'critic_round_warn', severity: 'warning', count: 4, limit: 3, subagentLabel: 'critic-final', label: '运行预算告警：第 4 轮' },
      alerts: [{ code: 'critic_round_warn', severity: 'warning', count: 4, limit: 3, subagentLabel: 'critic-final', label: '运行预算告警：第 4 轮' }],
      stats: { rootToolCalls: 92, maxSubagentSteps: 18, maxCriticSubagentSteps: 18, criticRounds: 4 },
    },
  });

  await recordRunawayTurn(store, {
    memberId: 'owner',
    sessionId: 's1',
    hostId: 'h1',
    turnId: 't2',
    runaway: {
      breach: { code: 'critic_subagent_step_cap', severity: 'error', count: 50, limit: 50, subagentLabel: 'critic-final', label: '运行预算熔断：50/50 步' },
      latestAlert: { code: 'critic_subagent_step_cap', severity: 'error', count: 50, limit: 50, subagentLabel: 'critic-final', label: '运行预算熔断：50/50 步' },
      alerts: [
        { code: 'critic_subagent_step_warn', severity: 'warning', count: 25, limit: 25 },
        { code: 'critic_subagent_step_cap', severity: 'error', count: 50, limit: 50 },
      ],
      stats: { rootToolCalls: 140, maxSubagentSteps: 50, maxCriticSubagentSteps: 50, criticRounds: 2 },
    },
  });

  const summary = summarizeAnomalies(await store.listAnomalies(), { category: 'runaway_turn' });
  assert.equal(summary.total, 2);
  assert.equal(summary.byCategory.runaway_turn, 2);
  assert.equal(summary.bySeverity.warning, 1);
  assert.equal(summary.bySeverity.error, 1);
  const breachRow = summary.items.find((r) => r.source === 'runaway_circuit_breaker');
  assert.ok(breachRow);
  assert.match(breachRow.sample, /critic_subagent_step_cap/);
  assert.match(breachRow.sample, /"breached":true/);

  // Fail-open when telemetry storage throws
  store.recordAnomaly = async () => { throw new Error('telemetry offline'); };
  await assert.doesNotReject(() => recordRunawayTurn(store, {
    memberId: 'owner',
    sessionId: 's1',
    hostId: 'h1',
    turnId: 't3',
    runaway: { breach: { code: 'tool_call_cap', severity: 'error', count: 300, limit: 300, label: '熔断' } },
  }));
});

test('handleAppendMessage records runaway_turn telemetry once and skips duplicate message retries', async () => {
  process.env.HUB_ALLOW_DEV_DEFAULTS = '1';
  process.env.HUB_SESSION_SECRET = 'anomaly-test-secret-at-least-16';
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    await store.saveAgentNode({
      agentId: 'host-runaway-e2e',
      displayName: 'Runaway Host',
      adapterType: 'copilot-cli',
      allowedMembers: ['owner'],
      tokenHash: `sha256:${sha256Hex('host-token-runaway-e2e')}`,
    });
    const session = await store.createSession({
      sessionId: 's_runaway_e2e',
      title: 'Runaway E2E',
      memberId: 'owner',
      hostId: 'host-runaway-e2e',
      kind: 'direct',
    });
    const makeReq = () => ({
      params: { sessionId: session.sessionId },
      headers: new Headers({
        'x-hub-host-id': 'host-runaway-e2e',
        authorization: 'Bearer host-token-runaway-e2e',
      }),
      json: async () => ({
        messageId: 'm_runaway_once',
        turnId: 't_runaway_e2e',
        role: 'system',
        status: 'failed',
        error: '运行预算熔断：子代理 critic-final 已连续执行 50/50 步',
        content: '⚠️ 运行预算熔断：子代理 critic-final 已连续执行 50/50 步',
        turnTelemetry: {
          runaway: {
            breach: {
              code: 'critic_subagent_step_cap',
              severity: 'error',
              count: 50,
              limit: 50,
              subagentLabel: 'critic-final',
              label: '运行预算熔断：子代理 critic-final 已连续执行 50/50 步',
            },
            alerts: [{ code: 'critic_subagent_step_cap', severity: 'error', count: 50, limit: 50 }],
            stats: { rootToolCalls: 95, maxSubagentSteps: 50, maxCriticSubagentSteps: 50, criticRounds: 2 },
          },
        },
      }),
    });

    const res1 = await handleAppendMessage(makeReq());
    const res2 = await handleAppendMessage(makeReq());
    assert.equal(res1.status, 201);
    assert.equal(res2.status, 201);

    const records = (await store.listAnomalies()).filter((r) => r.category === 'runaway_turn');
    assert.equal(records.length, 1);
    assert.equal(records[0].occurrences, 1, 'duplicate message retry must not double-count runaway_turn');
    assert.equal(records[0].source, 'runaway_circuit_breaker');
    assert.equal(records[0].hostId, 'host-runaway-e2e');
    assert.equal(records[0].sessionId, 's_runaway_e2e');

    // Super Master turn retries omit body.messageId and deduplicate via superMasterCompletedTurns.
    const smSession = await store.createSession({
      sessionId: 's_sm_runaway',
      title: 'SM Runaway',
      memberId: 'owner',
      hostId: 'host-runaway-e2e',
      kind: 'direct',
      isSuperMaster: true,
    });
    const makeSmReq = (turnId) => ({
      params: { sessionId: smSession.sessionId },
      headers: new Headers({
        'x-hub-host-id': 'host-runaway-e2e',
        authorization: 'Bearer host-token-runaway-e2e',
      }),
      json: async () => ({
        turnId,
        role: 'system',
        status: 'failed',
        error: '运行预算熔断：工具调用已达上限',
        content: '⚠️ 运行预算熔断：工具调用已达上限',
        turnTelemetry: {
          runaway: {
            breach: { code: 'tool_call_cap', severity: 'error', count: 300, limit: 300, label: '运行预算熔断：工具调用已达上限' },
            alerts: [{ code: 'tool_call_cap', severity: 'error', count: 300, limit: 300 }],
            stats: { rootToolCalls: 300, maxSubagentSteps: 0, maxCriticSubagentSteps: 0, criticRounds: 0 },
          },
        },
      }),
    });
    const smRes1 = await handleAppendMessage(makeSmReq('t_sm_dup'));
    const smRes2 = await handleAppendMessage(makeSmReq('t_sm_dup'));
    assert.equal(smRes1.status, 201);
    assert.equal(smRes2.status, 201);
    assert.equal(smRes1.jsonBody.message.messageId, smRes2.jsonBody.message.messageId);
    const smRecords = (await store.listAnomalies()).filter((r) => r.sessionId === 's_sm_runaway');
    assert.equal(smRecords.length, 1);
    assert.equal(smRecords[0].occurrences, 1, 'Super Master retry without messageId must not double-count runaway_turn');

    // Cancelled Super Master turn must not record runaway_turn telemetry.
    await store.updateSession(smSession.sessionId, {
      queueActiveTurns: {
        t_sm_cancelled: {
          hostId: 'host-runaway-e2e',
          cancelRequestedAt: new Date().toISOString(),
        },
      },
    });
    const cancelRes = await handleAppendMessage(makeSmReq('t_sm_cancelled'));
    assert.equal(cancelRes.status, 201);
    assert.equal(cancelRes.jsonBody.message.status, 'cancelled');
    const smRecordsAfterCancel = (await store.listAnomalies()).filter((r) => r.sessionId === 's_sm_runaway');
    assert.equal(smRecordsAfterCancel[0].occurrences, 1, 'cancelled Super Master turn must not increment runaway_turn');
  } finally {
    resetStoreForTest();
  }
});

test('recordRunawayTurn skips info-only alerts and retains full 12 step stats plus subagentStepsByRole (#762)', async () => {
  const store = new MemoryStore();

  await recordRunawayTurn(store, {
    memberId: 'owner',
    sessionId: 's_info',
    hostId: 'h1',
    turnId: 't_info',
    runaway: {
      breach: null,
      latestAlert: { code: 'progress_checkpoint', severity: 'info', count: 25, limit: 50, label: '进展正常，续期预算' },
      alerts: [{ code: 'progress_checkpoint', severity: 'info', count: 25, limit: 50 }],
      stats: { rootToolCalls: 25, leaseRenewals: 1 },
    },
  });
  assert.equal((await store.listAnomalies()).length, 0, 'info-only alert without breach must not record anomaly');

  // Mixed warning + later info alert must still record the warning anomaly.
  await recordRunawayTurn(store, {
    memberId: 'owner',
    sessionId: 's_mixed',
    hostId: 'h1',
    turnId: 't_mixed',
    runaway: {
      breach: null,
      latestAlert: { code: 'subagent_step_progress_info', severity: 'info', count: 80, limit: 80, label: '进展正常' },
      alerts: [
        { code: 'repeat_tool_nudge', severity: 'warning', count: 3, limit: 3, label: '重复工具告警' },
        { code: 'subagent_step_progress_info', severity: 'info', count: 80, limit: 80, label: '进展正常' },
      ],
      stats: { rootToolCalls: 12, totalSubagentSteps: 80 },
    },
  });
  const mixedRecords = (await store.listAnomalies()).filter((r) => r.sessionId === 's_mixed');
  assert.equal(mixedRecords.length, 1, 'later info alert must not hide earlier warning anomaly');
  assert.equal(mixedRecords[0].severity, 'warning');
  assert.equal(JSON.parse(mixedRecords[0].sample).code, 'repeat_tool_nudge');

  await recordRunawayTurn(store, {
    memberId: 'owner',
    sessionId: 's_full',
    hostId: 'h1',
    turnId: 't_full',
    runaway: {
      breach: null,
      latestAlert: { code: 'non_converging_warn', severity: 'warning', count: 3, limit: 3, label: '连续无收敛告警' },
      alerts: [{ code: 'non_converging_warn', severity: 'warning', count: 3, limit: 3 }],
      stats: {
        rootToolCalls: 44,
        subagentCount: 3,
        totalSubagentSteps: 61,
        maxSubagentSteps: 28,
        maxCriticSubagentSteps: 20,
        criticRounds: 2,
        leaseRenewals: 5,
        budgetRenewals: 2,
        containedSubagents: 1,
        maxZeroProgressWindows: 3,
        nonConvergingStreaks: 2,
        checkpointsEmitted: 4,
        subagentStepsByRole: { critic: 20, explore: 13, implementation: 28, general: 0, ignored: 99 },
      },
    },
  });

  const records = (await store.listAnomalies()).filter((r) => r.sessionId === 's_full');
  assert.equal(records.length, 1);
  const sample = JSON.parse(records[0].sample);
  assert.deepEqual(sample.stats, {
    rootToolCalls: 44,
    subagentCount: 3,
    totalSubagentSteps: 61,
    maxSubagentSteps: 28,
    maxCriticSubagentSteps: 20,
    criticRounds: 2,
    leaseRenewals: 5,
    budgetRenewals: 2,
    containedSubagents: 1,
    maxZeroProgressWindows: 3,
    nonConvergingStreaks: 2,
    checkpointsEmitted: 4,
    subagentStepsByRole: { critic: 20, explore: 13, implementation: 28 },
  });
});
