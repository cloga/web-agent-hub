'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
let proactive, endpoints, stores, auth;
try {
  proactive = require('../src/lib/superMasterProactive');
  endpoints = require('../src/functions/superMaster');
  stores = require('../src/lib/store');
  auth = require('../src/lib/auth');
} finally { Module._load = originalLoad; }

const NOW = Date.parse('2026-12-12T00:00:00Z');
const iso = (offset = 0) => new Date(NOW + offset).toISOString();
const member = { memberId: 'reader', role: 'family', allowedHosts: ['h1'] };
function fixture() {
  const sessions = [
    { sessionId: 'sm', memberId: 'reader', hostId: 'h1', isSuperMaster: true, projectRepo: { repo: 'org/repo' } },
    { sessionId: 'mixed', memberId: 'reader', kind: 'room', participants: ['h1', 'secret'] },
    { sessionId: 'foreign', memberId: 'other', hostId: 'h1', isSuperMaster: true },
  ];
  const orders = new Map([['sm', []], ['mixed', []], ['foreign', []]]);
  const store = {
    async listHosts() { return [{
      hostId: 'h1', adapterType: 'copilot-cli', lastSeenAt: iso(), version: '0.0.1',
      controlPlane: { autoUpdateEnabled: false, sdkAvailable: false },
      mcpServers: [{ name: 'PRIVATE_MCP', status: 'error', error: 'PRIVATE_BODY' }],
      workspaceTree: [{ workspaceId: 'ws', git: { repo: 'org/repo', pushHealth: 'blocked' } }],
    }]; },
    async listAgentNodes() { return [
      { agentId: 'h1', allowedMembers: ['reader'] },
      { agentId: 'secret', allowedMembers: ['other'] },
    ]; },
    async listSessionsForMember() { return sessions; },
    async listSuperMasterRuns() { return []; },
    async listMessages() { return []; },
    async listWorkOrders(id) { return orders.get(id) || []; },
  };
  return { store, sessions, orders };
}
const failed = (extra = {}) => ({
  workOrderId: 'failed', roomId: 'sm', targetHostIds: ['h1'], status: 'failed',
  dispatchedBySuperMasterSessionId: 'sm',
  error: 'SDK timeout after 2400 seconds PRIVATE_BODY', updatedAt: iso(-3600000),
  configSnapshot: { projectRepo: { repo: 'org/repo' } }, ...extra,
});

test('live probe failures produce a scoped read-only triage finding without exposing probe evidence', async () => {
  const f = fixture();
  const sha = 'a'.repeat(40);
  const releaseStatus = { stage: 'live_failed', deployedCommit: sha, deployed: { status: 'confirmed', sha },
    probeTrack: 'api_live', liveVerified: false, checkedAt: iso(-1000), probeEvidence: 'PRIVATE_BODY' };
  f.orders.get('sm').push(failed({ workOrderId: 'live', releaseStatus }),
    failed({ workOrderId: 'recovered', releaseStatus: { ...releaseStatus, stage: 'live_verified', liveVerified: true } }),
    failed({ workOrderId: 'closed', releaseStatus, humanResolvedAt: iso() }));
  f.orders.get('foreign').push(failed({ workOrderId: 'foreign', releaseStatus }));
  const scan = await proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW });
  const findings = scan.findings.filter((item) => item.defect === 'LIVE_PROBE_FAILED');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].autoFixable, false);
  assert.equal(findings[0].investigation, undefined, 'the cadence must not dispatch an LLM investigation');
  assert.equal(findings[0].roomId, 'sm');
  assert.equal(findings[0].workOrderId, 'live');
  assert.ok(findings[0].summary.includes(sha.slice(0, 12)));
  assert.doesNotMatch(JSON.stringify(findings), /PRIVATE_BODY/);
});

test('only an overdue, current and owned incomplete triage is reported read-only', async () => {
  const f = fixture();
  f.store.getSession = async (id) => f.sessions.find((s) => s.sessionId === id);
  const stalled = (workOrderId, extra = {}) => failed({ workOrderId, verificationStatus: 'lead_triage_incomplete',
    triageAttempts: 2, lastTriagedAt: iso(-660000), ...extra });
  f.orders.get('sm').push(stalled('stalled'), stalled('handed-back', { triageParentHandbackAttempt: 2 }),
    stalled('young', { lastTriagedAt: iso(-600000) }), stalled('stopped', { stoppedAt: iso() }),
    stalled('resolved', { humanResolvedAt: iso() }), stalled('internal', { internal: true }),
    stalled('no-owner', { dispatchedBySuperMasterSessionId: '' }), stalled('foreign-owner', { dispatchedBySuperMasterSessionId: 'foreign' }),
    stalled('replaced'), failed({ workOrderId: 'replacement', continuationOf: { roomId: 'sm', workOrderId: 'replaced' } }));
  const result = await proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW });
  const findings = result.findings.filter((s) => s.category === 'stalled_triage');
  assert.deepEqual(findings.map((s) => [s.workOrderId, s.defect, s.autoFixable]), [['stalled', 'lead_triage_incomplete', false]]);
});

test('scan emits safe host metadata and excludes mixed-target and foreign work orders', async () => {
  const f = fixture();
  f.orders.get('sm').push(failed(), failed({
    workOrderId: 'hidden', targetHostIds: ['h1'], nodes: { secret: {} },
  }));
  f.orders.get('mixed').push(failed({ workOrderId: 'hidden2', targetHostIds: ['secret'] }));
  f.orders.get('foreign').push(failed({ workOrderId: 'foreign' }));
  const result = await proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW });
  assert.equal(result.findings.filter((s) => s.category === 'orphan_timeout').length, 1);
  for (const defect of ['host_update', 'sdk_unavailable', 'mcp_error', 'push_blocked']) {
    assert.ok(result.findings.some((s) => s.defect === defect), defect);
  }
  for (const s of result.findings) {
    for (const key of ['category', 'severity', 'autoFixable', 'dedupeKey', 'targetHostId', 'summary', 'suggestedAction', 'recentlyDispatched']) {
      assert.notEqual(s[key], undefined, key);
    }
    assert.equal(s.autoFixable, s.category === 'orphan_timeout');
  }
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|secret|hidden2|foreign/);
});

test('persisted muted host defects suppress only matching health findings and clearing restores them', async () => {
  const f = fixture();
  const nodes = await f.store.listAgentNodes();
  nodes[0].roles = ['readonly-ci'];
  nodes[0].mutedDefects = ['sdk_unavailable', 'push_blocked', 'orphan_timeout'];
  f.store.listAgentNodes = async () => nodes;
  f.orders.get('sm').push(failed());
  const hosts = await f.store.listHosts();
  hosts[0].mutedDefects = ['host_update', 'mcp_error'];
  f.store.listHosts = async () => hosts;
  const scan = () => proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW });
  const muted = await scan();
  assert.ok(!muted.findings.some((s) => ['sdk_unavailable', 'push_blocked'].includes(s.defect)));
  for (const defect of ['host_update', 'mcp_error', 'orphan_timeout']) {
    assert.ok(muted.findings.some((s) => s.defect === defect), defect);
  }
  nodes[0].mutedDefects = [];
  const restored = await scan();
  for (const defect of ['sdk_unavailable', 'push_blocked']) {
    assert.ok(restored.findings.some((s) => s.defect === defect), defect);
  }
});

test('ordinary room timeouts and unavailable Super Master owners remain scan-only findings', async () => {
  const f = fixture();
  f.sessions.push({
    sessionId: 'room', memberId: 'reader', kind: 'room', participants: ['h1'],
    projectRepo: { repo: 'org/repo' },
  });
  f.orders.set('room', [failed({ roomId: 'room', dispatchedBySuperMasterSessionId: '' })]);
  f.orders.set('sm', [
    failed({ workOrderId: 'missing-owner', dispatchedBySuperMasterSessionId: 'missing' }),
    failed({ workOrderId: 'foreign-owner', dispatchedBySuperMasterSessionId: 'foreign' }),
    failed({ workOrderId: 'room-owner', dispatchedBySuperMasterSessionId: 'room' }),
  ]);
  const result = await proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW });
  const timeouts = result.findings.filter((s) => s.category === 'orphan_timeout');
  assert.equal(timeouts.length, 4);
  assert.ok(timeouts.every((s) => s.autoFixable === false));
});

test('canonical anomaly inbox feeds scoped findings without leaking raw text or unattributed failures to non-owners', async () => {
  const store = new stores.MemoryStore();
  await store.saveAgentNode({ agentId: 'h1', allowedMembers: ['reader'] });
  await store.upsertHost({ hostId: 'h1', adapterType: 'copilot-cli' });
  await store.createSession({
    sessionId: 'native_sm', hostId: 'h1', memberId: 'reader', isSuperMaster: true,
  });
  await store.recordAnomaly({
    category: 'ask_agents_error', source: 'ask_agents', memberId: 'reader',
    sessionId: 'native_sm', hostId: 'h1', message: 'PRIVATE_NATIVE_ERROR',
  });
  await store.recordAnomaly({ category: 'api_5xx', source: 'http', message: 'PRIVATE_PLATFORM_ERROR' });
  const nowMs = Date.now();
  const result = await proactive.scanSuperMasterProactive({ store, member, nowMs });
  assert.equal(result.findings.filter((f) => f.category === 'runtime_anomaly').length, 1);
  assert.equal(result.findings.find((f) => f.category === 'runtime_anomaly').projectRepo, undefined,
    'Native Super Master ask telemetry is host/session-scoped, not falsely project-bound');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|platform_runtime_error/);
  const owner = await proactive.scanSuperMasterProactive({
    store, member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] }, nowMs,
  });
  assert.ok(owner.findings.some((f) => f.defect === 'platform_runtime_error'));
});

test('verification timeout uses last real progress and superseded/internal/replaced orders are not orphans', async () => {
  const f = fixture();
  f.orders.get('sm').push(
    failed({ workOrderId: 'stalled', verificationStatus: 'verifying', verificationStartedAt: iso(-3600000), updatedAt: iso(-1000) }),
    failed({ workOrderId: 'moving', verificationStatus: 'verifying', verificationStartedAt: iso(-3600000), verificationLastProgressAt: iso(-1000) }),
    failed({ workOrderId: 'old', supersededBy: { roomId: 'sm', workOrderId: 'new' } }),
    failed({ workOrderId: 'internal', sessionRole: 'verifier', taskType: 'verification' }),
    failed({ workOrderId: 'root' }),
    { workOrderId: 'child', targetHostIds: ['h1'], status: 'running', continuationOf: { roomId: 'sm', workOrderId: 'root' } },
  );
  const result = await proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW });
  assert.equal(result.findings.filter((s) => s.category === 'stalled_verification').length, 1);
  assert.equal(result.findings.find((s) => s.category === 'stalled_verification').autoFixable, true);
  assert.equal(result.findings.filter((s) => s.category === 'orphan_timeout').length, 0);
  assert.ok(result.findings.some((s) => s.category === 'decision_inbox'));
});

test('repair recency requires actual same-scope repair orders and strict last24h boundary', async () => {
  const f = fixture();
  const first = await proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW });
  const signal = first.findings.find((s) => s.defect === 'sdk_unavailable');
  const repair = (extra = {}) => ({
    workOrderId: 'repair', targetHostIds: ['h1'], status: 'running', createdAt: iso(-86400000 + 1),
    configSnapshot: { projectRepo: { repo: 'org/repo' } },
    automationMeta: { kind: 'proactive_repair', dedupeKey: signal.dedupeKey }, ...extra,
  });
  for (const [order, expected] of [
    [repair(), true], [repair({ createdAt: iso(-86400000) }), false],
    [repair({ createdAt: iso(1) }), false],
    [repair({ automationMeta: { kind: 'dreaming', dedupeKey: signal.dedupeKey } }), false],
    [repair({ automationMeta: { kind: 'proactive_repair', operation: 'diagnosis', dedupeKey: signal.dedupeKey } }), false],
    [repair({ targetHostIds: ['secret'] }), false],
    [repair({ configSnapshot: { projectRepo: { repo: 'org/private' } } }), false],
  ]) {
    f.orders.set('sm', [order]);
    const result = await proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW });
    assert.equal(result.findings.find((s) => s.defect === 'sdk_unavailable').recentlyDispatched, expected);
  }
});

test('optional anomaly storage is scoped by member, accessible session, project AND host; errors propagate', async () => {
  const f = fixture();
  const base = {
    memberId: 'reader', sessionId: 'sm', hostId: 'h1', projectRepo: { repo: 'org/repo' },
    category: 'capability_pack_sync_failed', createdAt: iso(-1000), message: 'PRIVATE_BODY',
  };
  f.store.listRuntimeAnomalies = async () => [
    base, { ...base, memberId: 'other' }, { ...base, sessionId: 'foreign' },
    { ...base, hostId: 'secret' }, { ...base, projectRepo: { repo: 'org/private' } },
    { ...base, sessionId: '' },
  ];
  const result = await proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW });
  assert.equal(result.findings.filter((s) => s.category === 'runtime_anomaly').length, 1);
  assert.ok(result.findings.some((s) => s.defect === 'capability_pack_sync_failed'));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_BODY|org\/private|foreign/);
  f.store.listRuntimeAnomalies = async () => { throw new Error('storage unavailable'); };
  await assert.rejects(proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW }), /storage unavailable/);
});

test('hidden projects and node snapshot values cannot influence findings or dedupe recency', async () => {
  const f = fixture();
  const nodes = await f.store.listAgentNodes();
  nodes[0].hiddenWorkspaces = { reader: ['private_ws'] };
  f.store.listAgentNodes = async () => nodes;
  const hosts = await f.store.listHosts();
  hosts[0].workspaceTree.push({
    workspaceId: 'private_ws', git: { repo: 'org/PRIVATE_PROJECT', pushHealth: 'blocked' },
  });
  f.store.listHosts = async () => hosts;
  f.orders.get('sm').push(
    failed({ workOrderId: 'snapshot_hidden', configSnapshot: { nodes: { h1: { hostId: 'secret' } } } }),
    failed({ workOrderId: 'private', configSnapshot: { projectRepo: { repo: 'org/PRIVATE_PROJECT' } } }),
  );
  const result = await proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW });
  assert.equal(result.findings.filter((s) => s.category === 'orphan_timeout').length, 0);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PROJECT|private_project|snapshot_hidden|secret/);
});

test('host signal dedupe is stable across session order and isolated between visible projects', async () => {
  const f = fixture();
  const hosts = await f.store.listHosts();
  hosts[0].workspaceTree.push({ workspaceId: 'ws2', git: { repo: 'org/second' } });
  f.store.listHosts = async () => hosts;
  const before = await proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW });
  const sdk = before.findings.filter((s) => s.defect === 'sdk_unavailable');
  assert.equal(sdk.length, 2);
  assert.notEqual(sdk[0].dedupeKey, sdk[1].dedupeKey);
  f.sessions.reverse();
  const after = await proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW });
  assert.deepEqual(after, before);
  hosts[0].lastSeenAt = iso(-91000);
  assert.deepEqual((await proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW })).findings, []);
});

test('only the correctly bound ACL-visible verifier session supplies current progress', async () => {
  const f = fixture();
  for (const id of ['live', 'stale']) {
    f.orders.get('sm').push(failed({
      workOrderId: id, verificationStatus: 'verifying', verificationStartedAt: iso(-3600000),
      verifierSessionId: `verifier_${id}`, verifierHostId: 'h1', verificationRunId: 'current_run',
    }));
    f.sessions.push({
      sessionId: `verifier_${id}`, memberId: 'reader', hostId: 'h1', sessionRole: 'super_master_verifier',
      targetWorkOrderId: id, targetWorkOrderRoomId: 'sm',
      verificationRunId: id === 'live' ? 'current_run' : 'different_run',
      updatedAt: iso(-1000), lastMessagePreview: 'PRIVATE_BODY',
    });
  }
  const result = await proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW });
  assert.equal(result.findings.filter((s) => s.category === 'stalled_verification').length, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_BODY/);
});

test('crashed verifier restarts remain actionable through pending_verification and fresh preparing leases', async () => {
  const f = fixture();
  for (const verificationStatus of ['pending_verification', 'preparing', 'verifying']) {
    f.orders.set('sm', [failed({
      workOrderId: 'resumable', verificationStatus, verificationAutoRestartPending: true,
      verificationStartedAt: iso(-1000), updatedAt: iso(-1000),
    })]);
    const result = await proactive.scanSuperMasterProactive({ store: f.store, member, nowMs: NOW });
    const signal = result.findings.find((s) => s.defect === 'stalled_verification');
    assert.ok(signal, verificationStatus);
    assert.equal(signal.autoFixable, true);
    assert.equal(signal.roomId, 'sm');
    assert.equal(signal.workOrderId, 'resumable');
  }
});

test('proactive endpoint reuses authentication and rejects anonymous requests', async (t) => {
  const previous = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'proactive-test-only-secret';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([member]);
  const store = new stores.MemoryStore();
  stores.resetStoreForTest(store);
  t.after(() => { stores.resetStoreForTest(null); process.env = previous; });
  const req = { url: 'http://localhost/api/super-master/proactive-scan', headers: {} };
  assert.equal((await endpoints.handleSuperMasterProactiveScan(req)).status, 401);
  req.headers.cookie = auth.buildSessionCookie(auth.signSessionToken('reader'), { secure: false }).split(';')[0];
  const response = await endpoints.handleSuperMasterProactiveScan(req);
  assert.equal(response.status, 200);
  assert.deepEqual(response.jsonBody.findings, []);
  await store.createSession({ sessionId: 'sm_reader', hostId: 'h1', memberId: 'reader', isSuperMaster: true });
  const update = await endpoints.handleSuperMasterCadencePut({
    ...req, async json() { return { daily_proactive: false }; },
  });
  assert.equal(update.status, 200);
  const settings = await endpoints.handleSuperMasterCadenceGet(req);
  assert.equal(settings.jsonBody.tasks.find((s) => s.taskId === 'daily_proactive').enabled, false);
  const directory = await endpoints.handleSuperMasterDirectory(req);
  assert.equal(directory.jsonBody.serverTasks.find((s) => s.taskId === 'daily_proactive').enabled, false);
  assert.deepEqual(directory.jsonBody.scheduledTasks, [], 'server definitions must not become host task telemetry');
  const invalid = await endpoints.handleSuperMasterCadencePut({
    ...req, async json() { return { daily_proactive: 'false' }; },
  });
  assert.equal(invalid.status, 400);
});
