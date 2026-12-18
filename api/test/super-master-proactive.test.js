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

test('Patch B: proactive scan reports stalled verification only for visible, authorized Project Lead work', async () => {
  const { store, sessions, orders } = fixture();
  store.getGithubConfig = async () => null;
  for (const [sessionId, extras] of [
    ['lead', {}], ['hidden-lead', { hidden: true }], ['foreign-lead', { memberId: 'other' }],
    ['routed', { sessionRole: 'super_master_routed_followup', isSuperMaster: true }],
  ]) {
    sessions.push({ sessionId, memberId: member.memberId, hostId: 'h1', kind: 'direct',
      sessionRole: 'project_coordinator', ...extras });
    orders.set(sessionId, [failed({ roomId: sessionId, workOrderId: sessionId, status: 'completed',
      verificationStatus: 'pending_verification', verificationStartedAt: iso(-3600000) })]);
  }
  const stalled = (result) => result.findings.filter(({ category }) => category === 'stalled_verification')
    .map(({ workOrderId }) => workOrderId);
  assert.deepEqual(stalled(await proactive.scanSuperMasterProactive({ store, member: { ...member, role: 'owner' }, nowMs: NOW })), ['lead']);
  assert.deepEqual(stalled(await proactive.scanSuperMasterProactive({ store, member, nowMs: NOW })), []);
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

test('patrol reports actionable auth, Git, resource and stale-update warnings without leaking local probe data', async () => {
  const { store, orders, sessions } = fixture();
  sessions.length = 1;
  const host = (await store.listHosts())[0];
  Object.assign(host, {
    updateAvailableSince: iso(-86_400_001),
    controlPlane: { autoUpdateEnabled: true, toolchains: { git: null } },
    loadSummary: { memoryPct: 90, diskFreePct: 4, diskFreeGb: 8, orphanWorktreesCount: 5, sampledAtMs: NOW, path: 'PRIVATE' },
    workspaceTree: [
      ...['github_unauthorized', 'github_profile_not_authenticated', 'github_etimedout'].map((reason, i) => ({
        workspaceId: `ws-${i}`, git: { repo: `org/project-${i}`, pushHealth: 'warning', pushHealthReason: `${reason}; PRIVATE` },
      })),
      { workspaceId: 'ws-local-1', path: 'PRIVATE', git: { branch: 'main' } },
      { workspaceId: 'ws-local-2', path: 'PRIVATE', git: { commit: 'abc1234' } },
      { workspaceId: 'ws-not-git' },
      { workspaceId: 'ws-hidden', git: { repo: 'org/PRIVATE', pushHealth: 'blocked' } },
    ],
  });
  const nodes = await store.listAgentNodes();
  nodes[0].hiddenWorkspaces = { reader: ['ws-hidden'] };
  store.listAgentNodes = async () => nodes;
  store.listHosts = async () => [host];
  const scan = async () => (await proactive.scanSuperMasterProactive({ store, member, nowMs: NOW })).findings;
  const findings = await scan();
  const unauthorized = findings.find((finding) => finding.defect === 'github_unauthorized');
  assert.equal(unauthorized.projectRepo, 'org/project-0');
  assert.equal(unauthorized.severity, 'warning');
  assert.equal(unauthorized.autoFixable, false);
  assert.equal(findings.find((finding) => finding.defect === 'github_profile_not_authenticated').projectRepo, 'org/project-1');
  assert.deepEqual(findings.filter((finding) => finding.defect === 'git_unavailable')
    .map((finding) => finding.projectRepo || '').sort(), ['', 'org/project-0', 'org/project-1', 'org/project-2']);
  assert.deepEqual(findings.find((finding) => finding.defect === 'resource_pressure').hostHealth,
    { resourcePressure: 'critical', memoryPct: 90, diskFreePct: 4, diskFreeGb: 8 });
  assert.equal(findings.find((finding) => finding.defect === 'orphan_worktrees').hostHealth.orphanWorktreesCount, 5);
  assert.deepEqual(findings.find((finding) => finding.defect === 'host_update_stale').hostHealth, {
    updateLagHours: 86_400_001 / 3_600_000, updateStale: true, updateAvailableSince: iso(-86_400_001),
  });
  assert.doesNotMatch(JSON.stringify(findings), /PRIVATE|github_etimedout|push_blocked/);
  orders.get('sm').push(failed({
    configSnapshot: { projectRepo: { repo: unauthorized.projectRepo } },
    targetHostIds: ['h1'], createdAt: iso(-1),
    automationMeta: { kind: 'proactive_repair', dedupeKey: unauthorized.dedupeKey },
  }));
  nodes[0].mutedDefects = ['github_profile_not_authenticated'];
  host.loadSummary.sampledAtMs = NOW - 60_001;
  host.updateAvailableSince = iso(-86_400_000);
  const rescanned = await scan();
  assert.equal(rescanned.find((finding) => finding.defect === 'github_unauthorized').recentlyDispatched, true);
  assert.ok(!rescanned.some((f) => ['github_profile_not_authenticated', 'resource_pressure', 'orphan_worktrees', 'host_update_stale']
    .includes(f.defect)));
});

test('patrol warns on visible managed or marked Git workspaces without Git inspection metadata', async () => {
  const { store } = fixture();
  const [host] = await store.listHosts();
  const nodes = await store.listAgentNodes();
  nodes[0].hiddenWorkspaces = { reader: ['hidden'] };
  store.listHosts = async () => [host];
  store.listAgentNodes = async () => nodes;
  const plain = { workspaceId: 'plain', path: 'PRIVATE' };
  const hidden = { workspaceId: 'hidden', gitWorkspace: true, path: 'PRIVATE' };
  const scan = async () => (await proactive.scanSuperMasterProactive({ store, member, nowMs: NOW }))
    .findings.filter((finding) => finding.defect === 'git_unavailable');
  for (const workspace of [
    { workspaceId: 'managed:org/project', managed: true },
    { workspaceId: 'worktree', gitWorkspace: true, path: 'PRIVATE' },
  ]) {
    host.workspaceTree = [plain, hidden, workspace];
    host.controlPlane = { toolchains: { git: null } };
    const findings = await scan();
    assert.equal(findings.length, 1, workspace.workspaceId);
    assert.equal(findings[0].projectRepo, undefined);
    assert.equal(findings[0].severity, 'warning');
    assert.equal(findings[0].autoFixable, false);
    assert.doesNotMatch(JSON.stringify(findings), /PRIVATE/);
    host.controlPlane = { toolchains: {} };
    assert.deepEqual(await scan(), [], 'an unreported Git probe is not a failure');
  }
  host.workspaceTree = [plain, hidden];
  host.controlPlane = { toolchains: { git: null } };
  assert.deepEqual(await scan(), [], 'plain workspaces and hidden markers do not trigger warnings');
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
