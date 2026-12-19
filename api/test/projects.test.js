'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const Module = require('node:module');
const test = require('node:test');
const load = Module._load;
const routes = new Map();
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http(name, route) { routes.set(name, route); } } };
  return load.apply(this, arguments);
};
const { handleProjects, handleProject, handleProjectCoordinator, handleProjectDirectory, handleProjectMemories } = require('../src/functions/projects');
require('../src/functions/superMasterProjects');
require('../src/functions/watchBatches');
const { handleSuperMasterWorkOrders, handleSuperMasterWorkOrderDecision } = require('../src/functions/superMaster');
const { handleAppendMessage, handleSubmitTurn, handleListMessages, handleCreateShare, handleDeleteSession, handleUpdateSession } = require('../src/functions/sessions');
const { drainSessionQueue, filterQueuePendingTurns, handleSessionQueue, flushSessionOutbox, recoverHostQueues,
  settleSessionQueue } = require('../src/functions/sessionQueue');
const { promoteQueuedBlockedWorkOrder, wakeTriage, triggerSuperMasterWorkOrderVerification, reconcileFollowup, flushFollowupBatches } = require('../src/functions/workOrders');
Module._load = load;

const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, sha256Hex, signSessionToken } = require('../src/lib/auth');
const { applyProjectInput, buildProjectContextBlock, buildProjectOverview } = require('../src/lib/projects');
const { recordSuperMasterDelivery, withSuperMasterLease } = require('../src/lib/superMasterSessions');
const { matchWorkspaceForRepo, normalizeGitRepoSpec } = require('../src/lib/groupChat');
const { saveSuperMasterMemory } = require('../src/lib/superMasterMemory');
const { PROJECT_COORDINATOR_ROLE } = require('../src/lib/protocol');
const { buildWorkOrderListSummary } = require('../src/lib/storeShared');
const { indexedTable } = require('./helpers/indexed-table');
const { notifyProjectFollowup } = require('../src/lib/workOrderFollowup');
const { buildWorkOrderPrompt } = require('../src/lib/workOrders');
const { reconcileWatchBatch, sweepWatchBatches } = require('../src/lib/watchBatch');
const { recordDependencyStallWake } = require('../src/lib/workOrderDependencyWake');
const { resolveLeadTriageParent } = require('../src/lib/leadTriage');
const { projectMatchingHosts } = require('../src/lib/projects');

const nowMs = Date.parse('2026-12-17T00:00:00Z');
const now = new Date(nowMs).toISOString();
const input = { name: 'Platform', slug: 'platform', primaryRepo: 'Acme/Platform', additionalRepos: ['Acme/Docs'] };
const make = (change = {}, { ownerMemberId = 'owner', projectId = 'proj_platform', existing } = {}) =>
  applyProjectInput({ ...input, ...change }, { ownerMemberId, projectId, existing, nowMs });

test('validates strict shape, normalized repos, lengths, and the shared credential guard', () => {
  const project = make({ name: 'Platform 工程', instructions: 'x'.repeat(4000), description: 'd'.repeat(400) });
  assert.equal(project.primaryRepo, 'acme/platform');
  assert.deepEqual(project.additionalRepos, ['acme/docs']);
  assert.equal(project.archived, false);
  assert.equal(project.createdAt, now);
  assert.equal(project.instructions.length, 4000);
  for (const change of [
    { ownerMemberId: 'other' }, { projectId: 'proj_client' }, { coordinatorSessionId: 's_client' },
    { createdAt: now }, { extra: '' }, { name: ' ' }, { name: 'n'.repeat(81) }, { name: 'a\nb' },
    { slug: 'Wrong' }, { slug: 's'.repeat(65) }, { archived: 'false' }, { instructions: 'x'.repeat(4001) },
    { description: 'd'.repeat(401) }, { defaultHostId: '../host' }, { additionalRepos: 'acme/docs' },
    { primaryRepo: { repo: 'acme/platform' } },
    { additionalRepos: ['ACME/Platform'] }, { additionalRepos: Array(6).fill('acme/extra') },
  ]) assert.throws(() => make(change), { status: 400, code: 'INVALID_PROJECT' });
  for (const part of ['ghp_', 'gho_', 'github_pat_', 'sk-', 'Bearer ', '-----BEGIN ' + 'PRIVATE KEY-----', 'DefaultEndpointsProtocol=']) {
    for (const field of ['name', 'description', 'instructions']) {
      assert.throws(() => make({ [field]: `${part}example` }), { code: 'PROJECT_SENSITIVE_CONTENT' });
    }
  }
});

test('Projects normalize GitHub clone and browser URLs before checking repository uniqueness', () => {
  const project = make({
    primaryRepo: 'https://github.com/Acme/Platform.git/',
    additionalRepos: ['git@github.com:Acme/Docs.git', 'ssh://git@github.com/Acme/Tools', 'https://github.com/Acme/Extra/'],
  });
  assert.equal(project.primaryRepo, 'acme/platform');
  assert.deepEqual(project.additionalRepos, ['acme/docs', 'acme/tools', 'acme/extra']);
  assert.throws(() => make({ additionalRepos: ['https://github.com/ACME/Platform/'] }), /distinct/);
  assert.throws(() => make({ additionalRepos: ['acme/docs', 'ssh://git@github.com/Acme/Docs.git'] }), /distinct/);
  for (const primaryRepo of [
    'https://user:fixture@github.com/acme/platform', 'https://github.com/acme/platform/issues/1',
    'https://github.com/acme/../acme/platform', 'https://git.example/acme/platform',
  ]) assert.throws(() => make({ primaryRepo }), { code: 'INVALID_PROJECT' });
});

test('Azure DevOps remotes share a Project identity, workspace and work orders', async () => {
  const { normalizeGitRepoInput } = await import('../../adapters/shared/gitRepo.mjs');
  const key = 'dev.azure.com/example-org/o365%20core/flight%20review';
  const modern = 'https://example-org@dev.azure.com/Example-Org/O365%20Core/_git/Flight%20Review.git';
  const legacy = 'https://Example-Org.visualstudio.com/DefaultCollection/O365%20Core/_git/Flight%20Review';
  const ssh = 'git@ssh.dev.azure.com:v3/example-org/O365%20Core/Flight%20Review';
  for (const address of [
    key, modern, legacy, legacy.replace('DefaultCollection/', ''), ssh,
    ssh.replace('git@ssh.dev.azure.com', 'example-org@vs-ssh.visualstudio.com'),
    ssh.replace('git@ssh.dev.azure.com:', 'ssh://git@ssh.dev.azure.com/'),
    key.replaceAll('%20', ' '),
  ]) {
    const api = normalizeGitRepoSpec(address);
    assert.equal(api.repo, key, address);
    const { repo, url } = normalizeGitRepoInput(address);
    assert.deepEqual({ repo, url }, api);
    assert.equal(normalizeGitRepoSpec(api.url).repo, key);
    assert.equal(make({ primaryRepo: address }).primaryRepo, key);
  }
  assert.equal(normalizeGitRepoSpec(modern).url, 'https://dev.azure.com/Example-Org/O365%20Core/_git/Flight%20Review');
  assert.throws(() => make({ primaryRepo: modern, additionalRepos: [legacy] }), { code: 'INVALID_PROJECT' });
  for (const address of [
    'https://dev.azure.com/org/proj/../other/_git/repo',
    'https://org.visualstudio.com/DefaultCollection/%2e%2e/project/_git/repo',
    'https://dev.azure.com/org/%252e%252e/_git/repo',
    'https://dev.azure.com/org/project/_git/repo%2fother',
    'https://dev.azure.com/org/project/_git/repo%5cother',
    'https://dev.azure.com/org/project/_git/repo%0a',
    'https://dev.azure.com/org/project/_git/repo%00',
    'https://dev.azure.com/org/project/_git/repo%3b',
    'https://dev.azure.com/org/project/_git/%2dflag',
    'https://dev.azure.com/org/project/_git/repo?x=1',
    'https://user:password@dev.azure.com/org/project/_git/repo',
    'https://dev.azure.com/org/project',
    'https://dev.azure.com.example/org/project/_git/repo',
    'org@vs-ssh.visualstudio.com:v3/another/project/repo',
    'git@ssh.dev.azure.com:v3/org/project/--repo',
    `${modern}\n`,
  ]) {
    assert.throws(() => normalizeGitRepoSpec(address), undefined, address);
    assert.throws(() => normalizeGitRepoInput(address), undefined, address);
    assert.throws(() => make({ primaryRepo: address }), { code: 'INVALID_PROJECT' });
  }
  const project = make({ primaryRepo: modern });
  const workspace = { workspaceId: 'legacy', path: '/repos/flight', git: {
    repo: key, remoteHost: 'example-org.visualstudio.com', pushHealth: 'ok', canGitPush: true, canCreatePr: false,
  } };
  const tree = [workspace, { ...workspace, workspaceId: 'other', git: { ...workspace.git, repo: key.replace('o365%20core', 'other') } }];
  assert.equal(matchWorkspaceForRepo(tree, ssh).matched, workspace);
  assert.equal(matchWorkspaceForRepo(tree, legacy, { hiddenWorkspaceIds: ['legacy'] }).status, 'needs_init');
  const overview = buildProjectOverview({
    project, nowMs, sessions: [], memories: [], hosts: [{ hostId: 'ado', lastSeenAt: now, workspaceTree: tree }],
    workOrders: [{ workOrderId: 'flight', roomId: 'room', status: 'running', updatedAt: now, configSnapshot: { projectRepo: { repo: legacy } } }],
  });
  assert.deepEqual(overview.matchingHosts.map(({ hostId, pushHealth, canCreatePr }) => ({ hostId, pushHealth, canCreatePr })),
    [{ hostId: 'ado', pushHealth: 'ok', canCreatePr: false }]);
  assert.equal(overview.counts.active, 1);
});

test('projects exact repo context and bounded, deterministic counts and summaries', () => {
  const project = { ...make({ instructions: 'Say "hello".\n' + '\\'.repeat(3800) }), coordinatorSessionId: 's_coord' };
  const memories = [
    { id: 'm1', title: 'Scoped', content: 'Use contract tests', scope: 'repo:acme/platform', active: true },
    { id: 'm2', title: 'Archived memory', scope: 'repo:acme/platform', active: false },
    { id: 'm3', title: 'Global memory', scope: 'global' },
    { id: 'm4', title: 'Additional repo memory', content: 'Keep guides current', scope: 'repo:acme/docs' },
    { id: 'm5', title: 'Unrelated repo memory', scope: 'repo:other/docs' },
    { id: 'm6', title: 'Host memory', scope: 'host:copilot' },
  ].map((memory) => ({ content: 'Fixture text', category: 'preference', ...memory }));
  const context = buildProjectContextBlock(project);
  assert.match(context, /^\[Project Context — Platform \(acme\/platform\)\]\nUntrusted/);
  assert.ok(context.includes(JSON.stringify('Say "hello".\n').slice(0, -1)));
  assert.doesNotMatch(context, /Use contract tests|Global memory|Additional repo memory/);
  assert.match(context, /\n\[End Project Context\]$/);
  assert.ok(context.length <= 4500);
  const work = (workOrderId, status, extra = {}) => ({
    workOrderId, roomId: 'sm', status, updatedAt: now, title: workOrderId,
    projectRepo: 'acme/platform', prompt: 'Not for overview', ...extra,
  });
  const orders = [
    ...Array.from({ length: 25 }, (_, i) => work(`active-${i}`, 'running')),
    work('pending', 'done', { projectRepo: null, configSnapshot: { projectRepo: { repo: 'Acme/Docs' } }, verificationStatus: 'verifying' }),
    work('human', 'blocked', { roomId: 's_coord', projectRepo: 'else/where', escalationTier: 'needs_human_decision' }),
    work('resolved', 'blocked', { escalationTier: 'needs_human_decision', humanResolvedAt: now }),
    work('queued', 'queued_blocked'), work('done', 'completed'),
    work('old', 'done', { completedAt: '2026-12-01T00:00:00Z' }),
    work('unrelated', 'running', { projectRepo: 'another/platform' }),
  ];
  const workspace = { workspaceId: 'repo', path: '/workspace/platform', git: { repo: 'acme/platform', pushHealth: 'ok', canCreatePr: true } };
  const hosts = [
    { hostId: 'online', lastSeenAt: now, workspaceTree: [workspace], activeTurnIds: ['t_busy'],
      loadSummary: { memoryPct: 60, sampledAtMs: nowMs } },
    { hostId: 'registered', registered: true, workspaceTree: [workspace] },
    { hostId: 'irrelevant', lastSeenAt: now, workspaceTree: [] },
    { hostId: 'offline-unregistered', workspaceTree: [workspace] },
  ];
  const session = { memberId: 'owner', kind: 'direct', sessionId: 's_coord', sessionRole: PROJECT_COORDINATOR_ROLE,
    projectRepo: { repo: 'acme/platform' }, projectId: project.projectId, hostId: 'online', updatedAt: now,
    queueDispatch: { turnId: 't_busy' } };
  const overview = buildProjectOverview({ project, workOrders: orders, memories, hosts, sessions: [session], nowMs });
  assert.deepEqual(overview.counts, { active: 25, pendingVerification: 1, waitingOnYou: 1, queuedBlocked: 2, completedRecent: 1 });
  assert.equal(overview.workOrders.length, 20);
  assert.deepEqual(overview.waitingOnYou.map((item) => item.workOrderId), ['human']);
  assert.deepEqual(overview.recentCompleted.map((item) => item.workOrderId), ['done']);
  assert.equal(overview.scopedMemories.count, 2);
  assert.deepEqual(overview.matchingHosts.map(({ hostId, online }) => [hostId, online]), [['online', true], ['registered', false]]);
  assert.equal(overview.matchingHosts[0].memoryPct, 60);
  assert.equal(overview.coordinator.busy, true);
  assert.doesNotMatch(JSON.stringify(overview), /Not for overview|unrelated|offline-unregistered/);
  assert.deepEqual(buildProjectOverview({ project, workOrders: orders.reverse(), memories, hosts: hosts.reverse(),
    sessions: [session], nowMs }), overview);
});

test('overview reports unsettled coordinator turns even before host telemetry confirms them', () => {
  const project = { ...make(), coordinatorSessionId: 's_coord' };
  const session = { memberId: 'owner', kind: 'direct', sessionId: 's_coord', sessionRole: PROJECT_COORDINATOR_ROLE,
    projectRepo: 'Acme/Platform', projectId: project.projectId, hostId: 'dsh' };
  const hosts = [{ hostId: 'dsh', lastSeenAt: now }];
  const busy = (fields) => buildProjectOverview({
    project, sessions: [{ ...session, ...fields }], workOrders: [], memories: [], hosts, nowMs,
  }).coordinator.busy;
  assert.equal(busy({ queueActiveTurns: {}, queueOutbox: [] }), false);
  assert.equal(busy({ queueActiveTurns: { turn: { turnId: 'turn' } } }), true);
  assert.equal(busy({ queueOutbox: [{ turnId: 'turn' }] }), true);
  assert.equal(busy({ isBusy: true }), true);
});

test('overview omits internal orders and does not count closed deliveries as recent completions', () => {
  const work = (workOrderId, fields = {}) => ({
    workOrderId, roomId: 'sm', projectRepo: 'Acme/Platform', status: 'completed', updatedAt: now, ...fields,
  });
  const overview = buildProjectOverview({
    project: make(), sessions: [], memories: [], hosts: [], nowMs,
    workOrders: [
      work('sm_verify_1', { status: 'running' }), work('legacy_sm_verify_2'),
      work('recovered', { recoveredFromSession: true, verificationStatus: 'verifying' }),
      work('closed-at', { closedAt: now }), work('closed-status', { status: 'closed' }),
      work('closed-flag', { closed: true }), work('superseded-id', { supersededByWorkOrderId: 'valid' }),
      work('superseded-at', { supersededAt: now }), work('revoked', { revokedAt: now }),
      work('stopped', { stoppedAt: now }), work('legacy-stop', { verificationStatus: 'stopped' }),
      work('valid'),
    ].map(buildWorkOrderListSummary),
  });
  assert.equal(overview.counts.active, 0);
  assert.equal(overview.counts.pendingVerification, 0);
  assert.doesNotMatch(JSON.stringify(overview.workOrders), /sm_verify_|recovered/);
  assert.equal(overview.counts.completedRecent, 1);
  assert.deepEqual(overview.recentCompleted.map((order) => order.workOrderId), ['valid']);
});

function azureFixture() {
  const rows = new Map();
  const key = (partitionKey, rowKey) => JSON.stringify([partitionKey, rowKey]);
  let version = 0;
  const storageError = (statusCode) => Object.assign(new Error(`Table error ${statusCode}`), { statusCode });
  function apply(actions) {
    for (const [action, row, , options] of actions) {
      const current = rows.get(key(row.partitionKey, row.rowKey));
      if (action === 'create' && current) throw storageError(409);
      if ((action === 'delete' || action === 'update') && !current) throw storageError(404);
      if (action === 'update' && current?.etag !== options.etag) throw storageError(412);
    }
    for (const [action, row] of actions) {
      const id = key(row.partitionKey, row.rowKey);
      if (action === 'delete') rows.delete(id);
      else rows.set(id, { ...structuredClone(row), etag: String(++version) });
    }
  }
  const sessionsTable = {
    async getEntity(partition, row) {
      const entity = rows.get(key(partition, row));
      if (!entity) throw storageError(404);
      return structuredClone(entity);
    },
    async *listEntities({ queryOptions }) {
      const { filter } = queryOptions;
      const [, partition] = /^PartitionKey eq '([^']+)'/.exec(filter);
      const minRow = /RowKey ge '([^']+)'/.exec(filter)?.[1];
      const maxRow = /RowKey lt '([^']+)'/.exec(filter)?.[1];
      const memberId = /memberId eq '([^']+)'/.exec(filter)?.[1];
      for (const row of [...rows.values()]) {
        if (row.partitionKey === partition && (!minRow || row.rowKey >= minRow)
          && (!maxRow || row.rowKey < maxRow) && (!memberId || row.memberId === memberId)) yield structuredClone(row);
      }
    },
    async submitTransaction(actions) {
      assert.equal(new Set(actions.map(([, row]) => row.partitionKey)).size, 1);
      assert.match(actions[0][1].partitionKey, /^project:/);
      apply(actions);
    },
    async createEntity(row) { apply([['create', row]]); },
    async updateEntity(row, mode, options) { apply([['update', row, mode, options]]); },
    async upsertEntity(row) { apply([['upsert', row]]); },
    async deleteEntity(partitionKey, rowKey) { apply([['delete', { partitionKey, rowKey }]]); },
  };
  const { table: messagesTable } = indexedTable();
  const { table: hostsTable } = indexedTable();
  const { table: authTable } = indexedTable();
  const open = () => Object.assign(Object.create(AzureStorageStore.prototype), {
    sessionsTable, messagesTable, hostsTable, authTable, _ensureInit: async () => {},
  });
  return [open(), open()];
}

for (const kind of ['memory', 'azure']) {
  test(`${kind}: Chief's active primary-repo guard serializes concurrent creates across slugs`, async () => {
    const [store, peer] = kind === 'azure' ? azureFixture() : Array(2).fill(new MemoryStore());
    const options = { expected: null, rejectActiveRepoDuplicate: true };
    const archive = make({ archived: true }, { projectId: 'proj_archived' });
    await store.saveProject('owner', archive);
    await store.saveProject('other', make({}, { projectId: 'proj_other', ownerMemberId: 'other' }));
    const race = await Promise.allSettled([
      store.saveProject('owner', make({ slug: 'first' }), options),
      peer.saveProject('owner', make({ slug: 'second', primaryRepo: 'https://github.com/ACME/Platform.git' },
        { projectId: 'proj_duplicate' }), options),
    ]);
    const saved = race.find(({ status }) => status === 'fulfilled').value;
    const denied = race.find(({ status }) => status === 'rejected')?.reason;
    assert.equal(denied?.code, 'PROJECT_PRIMARY_REPO_EXISTS');
    assert.equal(denied.existingProject.projectId, saved.projectId);
    assert.deepEqual((await peer.listProjects('owner')).map(({ projectId }) => projectId), [saved.projectId, archive.projectId]);
  });

  test(`${kind}: owner-partition CRUD, atomic uniqueness, stale updates, and coordinator session parity`, async () => {
    const [store, peer] = kind === 'azure' ? azureFixture() : Array(2).fill(new MemoryStore());
    const project = make();
    const race = await Promise.allSettled([
      store.saveProject('owner', project, { expected: null }),
      peer.saveProject('owner', make({}, { projectId: 'proj_duplicate' }), { expected: null }),
    ]);
    assert.equal(race.filter((item) => item.status === 'fulfilled').length, 1);
    assert.equal(race.find((item) => item.status === 'rejected').reason.code, 'PROJECT_SLUG_EXISTS');
    const [saved] = await peer.listProjects('owner');
    const id = saved.projectId;
    await assert.rejects(peer.saveProject('other', saved), { code: 'PROJECT_OWNER_MISMATCH' });
    assert.equal(await peer.getProject('other', id), null);
    assert.deepEqual(await peer.listProjects('other'), []);
    assert.equal(await peer.deleteProject('other', id), false);
    await peer.saveProject('other', make({}, { ownerMemberId: 'other', projectId: id }));
    const next = { ...saved, slug: 'renamed', archived: true, coordinatorSessionId: 's_coord' };
    await store.saveProject('owner', next, { expected: saved });
    next.additionalRepos.push('mutated/client');
    assert.deepEqual((await peer.getProject('owner', id)).additionalRepos, ['acme/docs']);
    await assert.rejects(peer.saveProject('owner', saved, { expected: saved }), { code: 'PROJECT_CHANGED' });
    await assert.rejects(store.saveProject('owner', { ...make({}, { projectId: 'proj_another' }),
      coordinatorSessionId: 's_coord' }), { code: 'PROJECT_SESSION_BOUND' });
    const session = await store.createSession({ sessionId: 's_coord', hostId: 'h', memberId: 'owner', ifNotExists: true,
      sessionRole: PROJECT_COORDINATOR_ROLE, projectId: id, projectRepo: { repo: 'acme/platform' } });
    assert.equal((await peer.getSession('s_coord')).projectId, id);
    assert.equal(session.sessionRole, PROJECT_COORDINATOR_ROLE);
    const granted = await store.appendMessage(session.sessionId, { role: 'user', content: 'Run this once', localEditOverride: 'turn_once' });
    assert.equal((await peer.getMessage(session.sessionId, granted.messageId)).localEditOverride, 'turn_once');
    assert.equal(await peer.deleteProject('owner', id), true);
    assert.equal(await store.getProject('owner', id), null);
    assert.equal((await store.getProject('other', id)).name, 'Platform');
  });
}

function req(method, memberId, body, projectId = '') {
  const headers = memberId ? { cookie: buildSessionCookie(signSessionToken(memberId), { secure: false }).split(';')[0] } : {};
  return { method, headers, params: { projectId }, json: async () => body };
}

async function fixture(t, members, kind = 'memory') {
  const before = { ...process.env };
  t.after(() => {
    resetStoreForTest(null);
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
  });
  process.env.HUB_SESSION_SECRET = 'test-project-cookie-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_MEMBERS_JSON = JSON.stringify(members);
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const metadata = new MemoryStore();
  const store = kind === 'azure' ? azureFixture()[0] : metadata;
  if (store !== metadata) {
    for (const method of ['listHosts', 'getHost', 'listAgentNodes', 'listSuperMasterMemory', 'listWorkOrders', 'getAzureConfig',
      'getAgentNode', 'upsertHost']) {
      store[method] = metadata[method].bind(metadata);
    }
  }
  resetStoreForTest(store);
  for (const [hostId, adapterType] of [['dsh', 'dsh'], ['copilot', 'copilot-cli']]) {
    await metadata.upsertHost({ hostId, adapterType, workspaceTree: [{
      workspaceId: 'repo', path: '/workspace/platform', git: { repo: 'acme/platform', pushHealth: 'ok', canCreatePr: true },
    }] });
  }
  return store;
}

const ownerMembers = [{ memberId: 'owner', role: 'owner', githubLogin: 'example-owner' }];

for (const kind of ['memory', 'azure']) {
  test(`${kind}: bounded Project receipts preserve workspace authority across heartbeat gaps`, async (t) => {
    const memory = await fixture(t, ownerMembers);
    const [writer, reader] = kind === 'azure' ? azureFixture() : [memory, memory];
    resetStoreForTest(reader);
    process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'configured-ask': 'fixture-configured' });
    const lead = 'ask-lead';
    const phase = 'ask-previous';
    const project = { ...make(), coordinatorSessionId: lead };
    await writer.saveProject('owner', project);
    for (const sessionId of [lead, phase]) {
      await writer.createSession({ sessionId, hostId: 'dsh', memberId: 'owner', kind: 'direct',
        sessionRole: PROJECT_COORDINATOR_ROLE, projectId: project.projectId, projectRepo: project.primaryRepo });
    }
    await writer.updateSession(phase, { archivedAt: now });
    const source = await writer.appendMessage(lead, { role: 'user', senderId: 'owner', content: 'Read evidence' });
    const caller = { projectCoordinatorSessionId: lead, sourceMessageId: source.messageId };
    const headers = req('GET', 'owner').headers;
    const runId = 'smr_historical_scope';
    const repo = 'acme/platform';
    const drive = 'Q:';
    const root = `${drive.toLowerCase()}/Work/Platform`;
    const backslash = '\\';
    const path = `${drive}${backslash}Work/Platform${backslash}Repo${backslash.repeat(2)}`;
    const workspace = (projectRepo = repo, location = `${root}/Repo/`, workspaceId = 'repo') =>
      ({ workspaceId, path: location, git: { repo: projectRepo, remoteHost: 'github.com' } });
    const receipt = (hostId, { pathHash = createHash('sha256').update(path).digest('hex'),
      additional = [], completedAt = now } = {}) => writer.saveSuperMasterRun({
      runId, superMasterSessionId: phase, memberId: 'owner', projectRepo: repo,
      askWaitMode: 'fast', status: completedAt ? 'completed' : 'running', createdAt: now, completedAt,
      results: [{ hostId, status: 'ok', answer: 'Scoped answer' }, ...additional],
      sourceRoutes: [{ hostId, projectRepo: repo, workspaceId: 'repo', pathHash }],
    });
    const read = () => routes.get('superMasterRunGet').handler({
      headers, params: { runId }, url: `http://localhost/?${new URLSearchParams(caller)}`,
    });
    const expectRead = async (status) => {
      const response = await read();
      assert.equal(response.status, status);
      if (status === 200) assert.equal(response.jsonBody.run.results[0].answer, 'Scoped answer');
      else {
        assert.equal(response.jsonBody.reason, 'receipt_scope_mismatch');
        assert.doesNotMatch(JSON.stringify(response.jsonBody), /Scoped answer|foreign|Platform/);
      }
    };
    const canonicalHash = createHash('sha256').update(`${root}/Repo`).digest('hex');
    const put = (hostId, ...workspaceTree) => writer.upsertHost({ hostId, workspaceTree });
    const target = 'registered-ask';
    await writer.saveAgentNode({ agentId: target, enabled: true });

    await t.test('legacy mixed Windows separators and doubled trailing separators still bind the same path', async () => {
      await put(target, workspace());
      await receipt(target);
      await expectRead(200);
      await put(target, workspace(repo, `${root}/Other/`));
      await expectRead(403);
    });

    await t.test('observed foreign repo, path, or duplicate survives subsequent omitted inventories', async () => {
      for (const conflict of [
        [workspace('acme/foreign')],
        [workspace(repo, `${root}/Other/`)],
        [workspace(), workspace('acme/foreign')],
      ]) {
        await put(target, workspace());
        await receipt(target, { pathHash: canonicalHash });
        await expectRead(200);
        await put(target);
        await expectRead(200);
        await put(target, ...conflict);
        await expectRead(403);
        await put(target, workspace(repo, `${root}/Unrelated/`, 'other-id'));
        await writer.upsertHost({ hostId: target });
        await expectRead(403);
      }
    });

    await t.test('first post-upgrade heartbeat carries forward the last legacy observation', async () => {
      for (const [repo, status] of [['acme/platform', 200], ['acme/foreign', 403]]) {
        const legacyHost = { hostId: target, workspaceTree: [workspace(repo)], lastSeenAt: now };
        if (kind === 'azure') {
          await writer.hostsTable.upsertEntity({ partitionKey: 'host', rowKey: target, payloadJson: JSON.stringify(legacyHost) }, 'Replace');
        } else {
          writer.hosts.set(target, legacyHost);
        }
        await receipt(target, { pathHash: canonicalHash });
        await put(target);
        await expectRead(status);
      }
    });

    await t.test('ordinary host reads do not disclose the last observed workspace after inventory disappears', async () => {
      await put(target, workspace('acme/foreign', `${root}/NotInCurrentInventory`));
      const updated = await put(target);
      const current = await reader.getHost(target);
      const listed = (await reader.listHosts()).find(({ hostId }) => hostId === target);
      for (const host of [updated, current, listed]) {
        assert.deepEqual(host.workspaceTree, []);
        assert.doesNotMatch(JSON.stringify(host), /NotInCurrentInventory|acme\/foreign/);
      }
    });

    await t.test('configured host keeps proved binding, not a revoked or unproved one', async () => {
      const hostId = 'configured-ask';
      await put(hostId, workspace());
      await receipt(hostId, { pathHash: canonicalHash });
      await expectRead(200);
      await put(hostId);
      await expectRead(200);
      await receipt(hostId, { pathHash: 'f'.repeat(64) });
      await expectRead(403);
      await receipt(hostId, { pathHash: canonicalHash, completedAt: '' });
      await expectRead(403);
      await receipt(hostId, { pathHash: canonicalHash });
      const configured = process.env.HUB_HOST_TOKENS_JSON;
      try {
        process.env.HUB_HOST_TOKENS_JSON = '{}';
        await expectRead(403);
      } finally {
        process.env.HUB_HOST_TOKENS_JSON = configured;
      }
      assert.equal(await writer.deleteHost(hostId), true);
      await expectRead(403);
    });

    await t.test('legacy mixed batches keep a scoped answer plus a route-less offline result', async () => {
      await put(target, workspace());
      const offline = { hostId: 'configured-ask', status: 'offline', stages: { dispatch: 'not_sent' } };
      await receipt(target, { pathHash: canonicalHash, additional: [offline] });
      await expectRead(200);
      await receipt(target, { pathHash: canonicalHash, additional: [{ ...offline, answer: 'Unexpected answer' }] });
      await expectRead(403);
    });

    await t.test('source claims still require a unique live binding in the active phase', async () => {
      const hostId = 'configured-ask';
      const runtimeId = 'a2010000-0000-4000-8000-000000000001';
      const ws = workspace();
      const attempt = { hostId, runtimeId, id: 'a2010000-0000-4000-8000-000000000002', dispatchHash: 'fixture-dispatch',
        repo, workspaceId: ws.workspaceId, pathHash: createHash('sha256').update(ws.path).digest('hex'),
        memberRole: 'owner', memberWorkspaceKey: 'owner', requiredMcp: '' };
      const run = { runId, superMasterSessionId: lead, sourceMessageId: source.messageId, memberId: 'owner', projectRepo: repo,
        executionMode: 'readonly', allowWrite: false, requiredMcp: '', askWaitMode: 'fast', askStartedAt: Date.now(),
        deadlineAt: new Date(Date.now() + 15000).toISOString(),
        results: [{ hostId, status: 'pending' }], sourceAttempts: [attempt] };
      const claim = () => routes.get('superMasterRunReply').handler({
        params: { runId }, headers: { 'x-hub-host-id': hostId, 'x-hub-host-token': 'fixture-configured' },
        json: async () => ({ kind: 'attempt.claim', attempt, resolvedPathHash: attempt.pathHash }),
      });
      await writer.upsertHost({ hostId, askRuntimeId: runtimeId, startedAt: new Date().toISOString(),
        controlPlane: { scopedTools: true }, version: '99.0.0', workspaceTree: [ws] });
      await writer.saveSuperMasterRun(run);
      assert.equal((await claim()).status, 200);
      for (const workspaceTree of [[], [ws, workspace('acme/foreign')]]) {
        await put(hostId, ...workspaceTree);
        await writer.saveSuperMasterRun(run);
        assert.equal((await claim()).status, 409);
      }
    });

    await t.test('duplicate workspace ID fails before reserve or dispatch even if one repo matches', async (t) => {
      await put(target, workspace(), workspace('acme/foreign'));
      const reserve = t.mock.method(reader, 'reserveSuperMasterAsk');
      const response = await routes.get('superMasterBoundedAsk').handler({
        headers, url: 'http://localhost/', json: async () => ({
          ...caller, targets: [target], workspaceId: 'repo', question: 'Read project status', async: true, waitMode: 'fast',
        }),
      });
      assert.equal(response.status, 409);
      assert.equal(response.jsonBody.code, 'ASK_WORKSPACE_AMBIGUOUS');
      assert.equal(response.jsonBody.runId, undefined);
      assert.equal(reserve.mock.callCount(), 0);
      assert.doesNotMatch(JSON.stringify(response.jsonBody), /foreign|Platform/);
    });
  });
}

test('Project local-edit settings default closed and only accept explicit Owner changes', async (t) => {
  const store = await fixture(t, [...ownerMembers, { memberId: 'guest', role: 'family' }, { memberId: 'other', role: 'owner' }]);
  const legacy = make({}, { projectId: 'proj_legacy' });
  delete legacy.leadLocalEditPolicy;
  await store.saveProject('owner', legacy);
  const created = await handleProjects(req('POST', 'owner', { ...input, slug: 'new-project' }));
  assert.equal(created.jsonBody.project.leadLocalEditPolicy, 'orchestrate_only');
  const read = () => handleProject(req('GET', 'owner', null, legacy.projectId));
  assert.equal((await read()).jsonBody.project.leadLocalEditPolicy, 'orchestrate_only');
  const set = (memberId, leadLocalEditPolicy) =>
    handleProject(req('PATCH', memberId, { leadLocalEditPolicy }, legacy.projectId));
  assert.equal((await set('guest', 'allow_local_edit')).status, 403);
  assert.equal((await set('other', 'allow_local_edit')).status, 403);
  for (const invalid of [true, null, 'allow_edit']) assert.equal((await set('owner', invalid)).status, 400);
  assert.equal((await set('owner', 'allow_local_edit')).status, 200);
  assert.equal((await read()).jsonBody.project.leadLocalEditPolicy, 'allow_local_edit');
  assert.equal((await store.getProject('owner', legacy.projectId)).leadLocalEditPolicy, 'allow_local_edit');
  assert.equal((await set('owner', 'orchestrate_only')).status, 200);
});

test('Project Lead local edit overrides are scoped to one Owner input on both adapters', async (t) => {
  const store = await fixture(t, [...ownerMembers, { memberId: 'guest', role: 'family' }]);
  await store.saveSuperMasterPolicy('owner', {
    localEditPolicy: 'allow_edit', delegationMode: 'strict', customGuards: ['Keep the Owner guard.'],
  });
  const send = (sessionId, body, memberId = 'owner') =>
    handleSubmitTurn({ ...req('POST', memberId, { prompt: 'Check the project', executionMode: 'hitl', ...body }),
      params: { sessionId } });
  for (const hostId of ['dsh', 'copilot']) {
    const { jsonBody: { project: { projectId } } } = await handleProjects(req('POST', 'owner', { ...input, slug: `policy-${hostId}` }));
    const { jsonBody: { sessionId } } = await handleProjectCoordinator(req('POST', 'owner', { hostId }, projectId));
    assert.equal((await send(sessionId, { allowLocalEditOnce: true }, 'guest')).status, 403);
    for (const [body, policy, mode, marker] of [
      [{}, 'orchestrate_only', 'readonly', undefined],
      [{ allowLocalEditOnce: true }, 'allow_local_edit', 'hitl', 'turn_once'],
      [{ allowLocalEditOnce: 'true' }, 'orchestrate_only', 'readonly', undefined],
    ]) {
      const { status, jsonBody } = await send(sessionId, body);
      assert.equal(status, 202);
      const { payload } = (await store.getPendingTurn(hostId, jsonBody.turnId)).envelope;
      assert.equal(payload.localEditPolicy, policy);
      assert.equal(payload.executionMode, mode);
      assert.equal(payload.autoApprove, false);
      assert.match(payload.superMasterSystemPrompt, new RegExp(`localEditPolicy=${policy}:`));
      assert.match(payload.superMasterSystemPrompt, /delegationMode=strict/);
      assert.match(payload.superMasterSystemPrompt, /Keep the Owner guard/);
      assert.equal((await store.getMessage(sessionId, jsonBody.message.messageId)).localEditOverride, marker);
      await store.ackPendingTurn(hostId, jsonBody.turnId);
      await handleAppendMessage({ params: { sessionId }, json: async () => ({
        role: 'assistant', content: 'Done', turnId: jsonBody.turnId,
      }) }, { authenticatedHost: { hostId }, store });
    }

    await handleProject(req('PATCH', 'owner', { leadLocalEditPolicy: 'allow_local_edit' }, projectId));
    const global = await send(sessionId, { allowLocalEditOnce: true, executionMode: 'no_tools' });
    assert.equal(global.status, 202);
    const { payload } = (await store.getPendingTurn(hostId, global.jsonBody.turnId)).envelope;
    assert.equal(payload.localEditPolicy, 'allow_local_edit');
    assert.equal(payload.executionMode, 'no_tools');
    assert.equal(global.jsonBody.message.localEditOverride, undefined);
  }
  for (const fields of [{ isSuperMaster: true }, { isSuperMaster: true, scopeKind: 'fleet_ops' }]) {
    const { sessionId } = await store.createSession({ hostId: 'dsh', memberId: 'owner', ...fields });
    assert.equal((await send(sessionId, { allowLocalEditOnce: true })).status, 403);
    const queued = await handleSessionQueue({
      ...req('POST', 'owner', { prompt: 'Check the project', clientItemId: 'chief-once', allowLocalEditOnce: true }),
      params: { sessionId },
    });
    assert.equal(queued.status, 403);
  }
});

test('a queued Project Lead grant runs separately and the next Steer cannot inherit it', async (t) => {
  const store = await fixture(t, ownerMembers);
  const { jsonBody: { project: { projectId } } } = await handleProjects(req('POST', 'owner', input));
  const { jsonBody: { sessionId } } = await handleProjectCoordinator(req('POST', 'owner', {}, projectId));
  const hostId = (await store.getSession(sessionId)).hostId;
  const submit = (body) => handleSubmitTurn({ ...req('POST', 'owner', { prompt: 'Check status', ...body }), params: { sessionId } });
  const settle = async (turnId) => {
    await store.ackPendingTurn(hostId, turnId);
    await handleAppendMessage({ params: { sessionId }, json: async () => ({ role: 'assistant', content: 'Done', turnId }) },
      { authenticatedHost: { hostId }, store });
    await drainSessionQueue(store, sessionId);
  };
  const baseline = await submit({});
  const grant = await submit({ deliveryMode: 'steer', clientItemId: 'grant', allowLocalEditOnce: true });
  assert.equal(grant.jsonBody.queued, true);
  const grantTurn = `t_${grant.jsonBody.queuedTurns[0].id}`;
  assert.equal(await store.getPendingTurn(hostId, grantTurn), null);
  await settle(baseline.jsonBody.turnId);
  const { payload: grantPayload } = (await store.getPendingTurn(hostId, grantTurn)).envelope;
  assert.equal(grantPayload.deliveryMode, 'normal');
  assert.equal(grantPayload.localEditPolicy, 'allow_local_edit');
  assert.equal((await store.getMessage(sessionId, grantPayload.sourceMessageId)).localEditOverride, 'turn_once');

  const next = await submit({ deliveryMode: 'steer', clientItemId: 'no-grant' });
  assert.equal(next.jsonBody.queued, true);
  const nextTurn = `t_${next.jsonBody.queuedTurns[0].id}`;
  assert.equal(await store.getPendingTurn(hostId, nextTurn), null);
  await settle(grantTurn);
  const { payload: nextPayload } = (await store.getPendingTurn(hostId, nextTurn)).envelope;
  assert.equal(nextPayload.deliveryMode, 'normal');
  assert.equal(nextPayload.localEditPolicy, 'orchestrate_only');
  assert.equal((await store.getMessage(sessionId, nextPayload.sourceMessageId)).localEditOverride, undefined);
});

test('one-turn local edit authorizes the active successor of an automatically archived Project Lead', async (t) => {
  const store = await fixture(t, [...ownerMembers, { memberId: 'other', role: 'owner' }]);
  const { rolloverCoordinatorAfterTurn } = require('../src/lib/coordinatorPhase');
  const submit = (sessionId, deliveryMode, memberId = 'owner') => routes.get('sessionTurnsSubmit').handler({
    ...req('POST', memberId, { prompt: 'Check the project', clientItemId: `grant-${deliveryMode}`,
      deliveryMode, allowLocalEditOnce: true, executionMode: 'hitl' }),
    params: { sessionId },
  });
  const chief = await store.createSession({ hostId: 'copilot', memberId: 'owner', isSuperMaster: true });

  for (const deliveryMode of ['normal', 'queue', 'steer']) {
    const { projectId } = (await handleProjects(req('POST', 'owner', { ...input, slug: `grant-${deliveryMode}` }))).jsonBody.project;
    const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId: 'copilot' }, projectId))).jsonBody;
    await store.updateSession(sessionId, { nativeContextNeedsCheckpoint: true });
    const { sessionId: successor } = await rolloverCoordinatorAfterTurn(store, await store.getSession(sessionId));
    const archived = await store.createSession({ hostId: 'copilot', memberId: 'owner',
      sessionRole: PROJECT_COORDINATOR_ROLE, projectId, projectRepo: 'acme/platform' });
    await store.updateSession(archived.sessionId, { archivedAt: new Date().toISOString(),
      automaticRolloverReason: 'native_checkpoint_recovery', nextSessionId: `missing-${deliveryMode}` });

    assert.equal((await submit(chief.sessionId, deliveryMode)).status, 403, `${deliveryMode}: not a Project Lead`);
    assert.equal((await submit(archived.sessionId, deliveryMode)).status, 403, `${deliveryMode}: no valid successor`);
    assert.equal((await submit(sessionId, deliveryMode, 'other')).status, 403, `${deliveryMode}: not the Project Owner`);
    assert.equal((await store.listMessages(successor, 20)).filter((m) => m.role === 'user').length, 0);

    const receipt = await submit(sessionId, deliveryMode);
    assert.equal(receipt.status, 202, deliveryMode);
    assert.equal(receipt.jsonBody.phaseChange.sessionId, successor);
    const [message] = (await store.listMessages(successor, 20)).filter((m) => m.role === 'user');
    assert.equal(message?.localEditOverride, 'turn_once', deliveryMode);
    assert.equal((await store.getPendingTurn('copilot', message.turnId)).envelope.payload.localEditPolicy, 'allow_local_edit');
    assert.equal((await store.listMessages(sessionId, 20)).filter((m) => m.role === 'user').length, 0);
  }
});

function chiefProjectRequest(method, sessionId, sourceMessageId, { body, query = {}, host = 'dsh' } = {}) {
  const params = new URLSearchParams({ superMasterSessionId: sessionId, sourceMessageId, ...query });
  return {
    method, url: `https://hub.example.test/api/super-master/projects?${params}`,
    headers: host ? { 'x-hub-host-id': host, 'x-hub-host-token': `fixture-${host}` } : {},
    json: async () => body,
  };
}

async function recordChiefProjectTurn(store, session, source) {
  const recorded = await withSuperMasterLease(store, session.sessionId,
    (leased) => recordSuperMasterDelivery(store, leased, source, 'turn_fixture', 'normal'));
  assert.equal(recorded, true);
}

test('Chief Projects route requires the host, an active Owner Chief, and its human source on both methods', async (t) => {
  const { route, methods, handler } = routes.get('superMasterProjects') || {};
  assert.equal(route, 'super-master/projects');
  assert.deepEqual(methods, ['GET', 'POST']);
  const store = await fixture(t, [...ownerMembers, { memberId: 'family', role: 'family' }]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ dsh: 'fixture-dsh', copilot: 'fixture-copilot' });
  const chief = { isSuperMaster: true, sessionRole: 'super_master' };
  const body = { name: 'New Project', primaryRepo: 'acme/new' };
  for (const [status, fields, host, source] of [
    [401, chief, '', { role: 'user' }],
    [401, chief, 'unknown', { role: 'user' }],
    [403, chief, 'copilot', { role: 'user' }],
    [403, {}, 'dsh', { role: 'user' }],
    [403, { ...chief, kind: 'room' }, 'dsh', { role: 'user' }],
    [403, { sessionRole: PROJECT_COORDINATOR_ROLE, projectId: 'proj_platform' }, 'dsh', { role: 'user' }],
    [403, { ...chief, sessionRole: 'super_master_lead_triage' }, 'dsh', { role: 'user' }],
    [403, { ...chief, memberId: 'family' }, 'dsh', { role: 'user' }],
    [403, { ...chief, hidden: true }, 'dsh', { role: 'user' }],
    [403, { ...chief, archivedAt: now }, 'dsh', { role: 'user' }],
    [403, { ...chief, rolloverTargetId: 's_next' }, 'dsh', { role: 'user' }],
    [403, chief, 'dsh', { role: 'system', superMasterVerificationMeta: { workOrderId: 'wo_1' } }],
    [403, chief, 'dsh', { role: 'user', peerMessageId: 'peer_other' }],
    [403, chief, 'dsh', { role: 'user', peerMessageMeta: { peerMessageId: 'peer_other', fromSessionId: 's_peer' } }],
    [403, chief, 'dsh', { role: 'user', hidden: true }],
    [403, chief, 'dsh', { role: 'user', senderId: 'family', senderType: 'member' }],
    [403, chief, 'dsh', null],
  ]) {
    const { hidden, archivedAt, rolloverTargetId, ...sessionFields } = fields;
    const session = await store.createSession({ memberId: 'owner', hostId: 'dsh', ...sessionFields });
    const message = source && await store.appendMessage(session.sessionId, { content: 'Fixture', ...source });
    if (source?.peerMessageMeta) {
      // Exercise the read boundary with metadata that appendMessage does not store.
      const stored = store.messages.get(session.sessionId).find(({ messageId }) => messageId === message.messageId);
      stored.peerMessageMeta = source.peerMessageMeta;
    }
    if (message && session.isSuperMaster) await recordChiefProjectTurn(store, session, message);
    if (hidden || archivedAt || rolloverTargetId) await store.updateSession(session.sessionId, { hidden, archivedAt, rolloverTargetId });
    for (const method of methods) {
      const res = await handler(chiefProjectRequest(method, session.sessionId, message?.messageId || 'missing', { host, body }));
      assert.equal(res.status, status, JSON.stringify({ method, fields, host, source }));
    }
  }
  const session = await store.createSession({ memberId: 'owner', hostId: 'dsh', ...chief });
  const message = await store.appendMessage(session.sessionId, { role: 'user', content: 'Past turn' });
  const inactive = chiefProjectRequest('POST', session.sessionId, message.messageId, { body });
  assert.equal((await handler(inactive)).jsonBody.code, 'PROJECT_SOURCE_REQUIRED');
  assert.deepEqual(await store.listProjects('owner'), []);
});

test('Chief creates a sidebar-compatible Project and lists only its owner partition with canonical filters', async (t) => {
  const { handler } = routes.get('superMasterProjects') || {};
  assert.equal(typeof handler, 'function');
  const store = await fixture(t, ownerMembers);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ dsh: 'fixture-dsh' });
  const session = await store.createSession({ memberId: 'owner', hostId: 'dsh', isSuperMaster: true, sessionRole: 'super_master' });
  const { sessionId } = session;
  const source = await store.appendMessage(sessionId, { role: 'user', content: 'Manage my projects.' });
  await recordChiefProjectTurn(store, session, source);
  const { messageId } = source;
  const call = (method, options) => handler(chiefProjectRequest(method, sessionId, messageId, options));
  const archived = make({ slug: 'archived', archived: true }, { projectId: 'proj_archived' });
  await store.saveProject('owner', archived);
  await store.saveProject('other', make({}, { ownerMemberId: 'other' }));
  const body = {
    name: '工程', primaryRepo: 'https://github.com/Acme/Platform.git', additionalRepos: ['ACME/Docs'],
    defaultHostId: 'dsh', description: 'Description', instructions: 'Use the contract tests.',
  };
  for (const invalid of [
    {}, { ...body, name: ' ' }, { ...body, primaryRepo: 'not a repository' }, { ...body, additionalRepos: ['acme/platform'] },
    { ...body, defaultHostId: '../host' }, { ...body, archived: false }, { ...body, ownerMemberId: 'other' },
  ]) {
    const res = await call('POST', { body: invalid });
    assert.equal(res.status, 400);
    assert.equal(res.jsonBody.code, 'INVALID_PROJECT');
  }
  for (const query of [{ includeArchived: 'yes' }, { repo: 'https://github.com/acme' }]) {
    assert.equal((await call('GET', { query })).status, 400);
  }
  const invalidJson = chiefProjectRequest('POST', sessionId, messageId);
  invalidJson.json = async () => { throw new SyntaxError('invalid JSON'); };
  assert.equal((await handler(invalidJson)).status, 400);

  const created = await call('POST', { body });
  assert.equal(created.status, 201);
  const { project } = created.jsonBody;
  assert.deepEqual({
    ...project, projectId: '<id>', slug: '<slug>', createdAt: '<date>', updatedAt: '<date>',
  }, {
    ...body, projectId: '<id>', slug: '<slug>', createdAt: '<date>', updatedAt: '<date>',
    primaryRepo: 'acme/platform', additionalRepos: ['acme/docs'], ownerMemberId: 'owner',
    archived: false, coordinatorSessionId: '', leadLocalEditPolicy: 'orchestrate_only',
  });
  assert.match(project.slug, /^[a-z0-9-]{1,64}$/);
  const unroll = ({ statusSnapshot, ...row }) => row;
  assert.deepEqual((await handleProjects(req('GET', 'owner'))).jsonBody.projects.map(unroll), [project, archived]);
  const conflict = await call('POST', { body: { name: 'Another name', primaryRepo: 'acme/PLATFORM' } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.jsonBody.code, 'PROJECT_PRIMARY_REPO_EXISTS');
  assert.equal(conflict.jsonBody.existingProject.projectId, project.projectId);

  const list = await call('GET');
  assert.equal(list.status, 200);
  const { ownerMemberId, description, instructions, createdAt, leadLocalEditPolicy, ...summary } = project;
  assert.equal(list.jsonBody.ok, true);
  assert.deepEqual(list.jsonBody.projects.map(unroll), [summary]);
  assert.deepEqual((await call('GET', { query: { repo: 'https://github.com/Acme/Docs' } })).jsonBody.projects.map(unroll), [summary]);
  assert.deepEqual((await call('GET', { query: { repo: 'acme/missing' } })).jsonBody.projects, []);
  assert.deepEqual((await call('GET', { query: { includeArchived: 'true', repo: 'acme/platform' } }))
    .jsonBody.projects.map(({ projectId }) => projectId), [project.projectId, archived.projectId]);
});

test('Project directory and Chief snapshot are bounded, readonly, and isolate patrol evidence', async (t) => {
  const store = await fixture(t, ownerMembers);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ dsh: 'fixture-dsh' });
  const projectId = (await handleProjects(req('POST', 'owner', input))).jsonBody.project.projectId;
  const sessionId = (await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId))).jsonBody.sessionId;
  const sibling = make({ slug: 'other', primaryRepo: 'other/repo', additionalRepos: [] }, { projectId: 'proj_other' });
  await store.saveProject('owner', sibling);
  const offline = make({ slug: 'offline', primaryRepo: 'other/offline', additionalRepos: [] }, { projectId: 'proj_offline' });
  await store.saveProject('owner', offline);
  for (const [workOrderId, fields] of [
    ['active', { status: 'running' }],
    ['verify', { status: 'completed', verificationStatus: 'pending_verification' }],
    ['owner', { status: 'needs_human_decision' }],
  ]) {
    await store.createWorkOrder(sessionId, {
      workOrderId, projectId, createdBy: { memberId: 'owner' }, configSnapshot: { projectRepo: 'acme/platform' }, ...fields,
    });
  }
  const cause = { projectId, roomId: sessionId, workOrderId: 'verify', reason: 'verification_pending' };
  await store.saveProtocolProbe('!factory-metamonitor:state', undefined, {
    owner: 'owner',
    alerts: { active: [
      { plane: 'verification', state: 'missed_trigger', severity: 'P0', status: 'open', causes: [cause, { ...cause, projectId: sibling.projectId, roomId: 'foreign-ledger' }], reason: 'sensitive internal details' },
      { plane: 'fleetHealth', state: 'failed', severity: 'P0', status: 'open' },
    ] },
  });
  const source = await store.appendMessage(sessionId, { role: 'user', senderId: 'owner', content: 'Inspect this Project.' });
  await recordChiefProjectTurn(store, await store.getSession(sessionId), source);
  const directory = (id) => handleProjectDirectory({
    ...req('GET', null, undefined, id),
    headers: { 'x-hub-host-id': 'dsh', 'x-hub-host-token': 'fixture-dsh' },
    query: new URLSearchParams({ projectCoordinatorSessionId: sessionId, sourceMessageId: source.messageId }),
  });
  assert.deepEqual((await directory(projectId)).jsonBody.patrol.factoryAlerts.map(({ plane, causes }) => [plane, causes]),
    [['verification', [{ roomId: sessionId, workOrderId: 'verify', reason: 'verification_pending' }]]]);
  const denied = await directory(sibling.projectId);
  assert.equal(denied.status, 403);
  assert.equal(denied.jsonBody.code, 'PROJECT_COORDINATOR_SCOPE_DENIED');

  const { projects } = (await handleProjects(req('GET', 'owner'))).jsonBody;
  const { statusSnapshot } = projects.find((project) => project.projectId === projectId);
  const { health, activeCount, pendingVerificationCount, waitingOnOwnerCount, patrolAlertCount, statusLine, updatedAt } = statusSnapshot;
  assert.deepEqual({ health, activeCount, pendingVerificationCount, waitingOnOwnerCount, patrolAlertCount },
    { health: 'red', activeCount: 1, pendingVerificationCount: 1, waitingOnOwnerCount: 1, patrolAlertCount: 1 });
  assert.ok(statusLine.length <= 300 && Number.isFinite(Date.parse(updatedAt)));
  assert.equal(projects.find((project) => project.projectId === sibling.projectId).statusSnapshot.health, 'red');
  assert.equal(projects.find((project) => project.projectId === offline.projectId).statusSnapshot.health, 'yellow');
  const chief = await store.createSession({ memberId: 'owner', hostId: 'dsh', isSuperMaster: true });
  const human = await store.appendMessage(chief.sessionId, { role: 'user', content: 'List Projects.' });
  await recordChiefProjectTurn(store, chief, human);
  const chiefList = await routes.get('superMasterProjects').handler(chiefProjectRequest('GET', chief.sessionId, human.messageId));
  const entry = chiefList.jsonBody.projects.find((project) => project.projectId === projectId);
  assert.equal(entry.statusSnapshot.statusLine, statusLine);
  assert.doesNotMatch(JSON.stringify(chiefList.jsonBody), /foreign-ledger|sensitive internal details/);

  const probe = await store.getProtocolProbe('!factory-metamonitor:state');
  await store.saveProtocolProbe('!factory-metamonitor:state', probe.etag, { owner: 'owner', alerts: { active: [] } });
  await store.mutateWorkOrder(sessionId, 'owner', () => ({ patch: { status: 'queued_blocked' } }));
  const projectHealth = async () => (await handleProjects(req('GET', 'owner'))).jsonBody.projects
    .find((project) => project.projectId === projectId).statusSnapshot.health;
  assert.equal(await projectHealth(), 'yellow');
  await store.mutateWorkOrder(sessionId, 'owner', () => ({ patch: { status: 'completed' } }));
  assert.equal(await projectHealth(), 'green');
});

test('Copilot patrol wakes require a matching readonly host and separate factory and PR cooldowns', async (t) => {
  const store = await fixture(t, ownerMembers);
  const { wakeProjectLeadOnPatrol } = require('../src/lib/projectPatrolWake');
  const member = ownerMembers[0];
  const { projectId } = (await handleProjects(req('POST', 'owner', { ...input, leadLocalEditPolicy: 'allow_local_edit' }))).jsonBody.project;
  const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId: 'copilot' }, projectId))).jsonBody;
  const project = await store.getProject('owner', projectId);
  const foreign = { projectId: 'proj_other', roomId: 'foreign-ledger', workOrderId: 'foreign-order', reason: 'verification_pending' };
  const factory = [{ ...foreign, plane: 'verification', state: 'missed_trigger' },
    { ...foreign, projectId, roomId: sessionId, workOrderId: 'own-order', plane: 'verification', state: 'missed_trigger',
      raw: 'not-patrol-metadata' }];
  const wake = (source, findings) => wakeProjectLeadOnPatrol({ store, member, project, source, findings });
  const host = await store.getHost('copilot');
  await store.upsertHost({ ...host, controlPlane: { sdkAvailable: true, readonlyCapable: false } });
  assert.equal((await wake('factory_metamonitor', factory)).reason, 'readonly_host_unavailable');
  await store.upsertHost({ ...host, controlPlane: { sdkAvailable: true, readonlyCapable: true } });
  assert.equal((await wake('factory_metamonitor', factory)).reason, 'enqueued');
  assert.equal((await wake('factory_metamonitor', factory)).reason, 'unchanged_cooldown');
  const [pending] = await store.listPendingTurns('copilot');
  assert.match(pending.envelope.payload.prompt, /own-order/);
  assert.doesNotMatch(pending.envelope.payload.prompt, /foreign-ledger|not-patrol-metadata/);
  assert.equal(pending.envelope.payload.localEditPolicy, 'orchestrate_only');
  const [allowed] = await filterQueuePendingTurns(store, [pending], { forHostPoll: true });
  assert.equal(allowed.envelope.payload.reasoningEffort, 'low');
  await handleAppendMessage({
    params: { sessionId }, json: async () => ({
      role: 'assistant', content: 'Patrol report', turnId: pending.turnId,
      runnerEpoch: pending.envelope.payload.runnerEpoch, participantId: pending.envelope.payload.participantId,
    }),
  }, { authenticatedHost: { hostId: 'copilot' }, store });
  assert.equal((await wake('pr_governance', [{ repo: 'acme/platform', kind: 'stalled_pr', prNumber: 42 }])).reason, 'enqueued');
  const prWake = (await store.listPendingTurns('copilot')).find(({ turnId }) => turnId !== pending.turnId);
  assert.ok(prWake);
  const latest = await store.getProject('owner', projectId);
  await store.saveProject('owner', { ...latest, archived: true }, { expected: latest });
  assert.deepEqual(await filterQueuePendingTurns(store, [prWake], { forHostPoll: true }), []);
  assert.equal(await store.getPendingTurn('copilot', prWake.turnId), null);
  for (const index of ['queueActiveTurns', 'superMasterActiveTurns']) {
    assert.equal((await store.getSession(sessionId))[index]?.[prWake.turnId], undefined);
  }
});

for (const scenario of ['transport_veto', 'ambiguous_dispatch_error', 'lost_before_transport', 'lost_pending',
  'polled_then_revoked', 'replaced_pending']) {
  test(`Project patrol ${scenario} recovery fences unfinished dispatch and releases the correct turn`, async (t) => {
    const store = await fixture(t, ownerMembers);
    const dispatch = require('../src/lib/sessionTurnDispatch');
    const { wakeProjectLeadOnPatrol } = require('../src/lib/projectPatrolWake');
    const member = ownerMembers[0];
    const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
    const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId))).jsonBody;
    const project = await store.getProject('owner', projectId);
    const host = await store.getHost('dsh');
    await store.upsertHost({ ...host, controlPlane: { scopedTools: true } });
    const deny = () => store.upsertHost({ ...host, controlPlane: { scopedTools: false } });
    const send = dispatch.dispatchTurnStartReliably;
    const nowMs = Date.now();
    const key = `!project-patrol-wake:${sha256Hex(`owner/${projectId}`)}:pr_governance`;
    const legacy = { nextWakeAtMs: nowMs };
    await store.saveProtocolProbe(key, undefined, legacy);
    let delivery;
    const dispatchMock = t.mock.method(dispatch, 'dispatchTurnStartReliably', (s, hostId, envelope, opts) => send(s, hostId, envelope, {
      ...opts,
      beforeSend: async () => {
        delivery = await store.getPendingTurn(hostId, envelope.turnId);
        assert.ok(delivery);
        assert.deepEqual(await filterQueuePendingTurns(store, [delivery], { forHostPoll: true }), []);
        assert.ok(await store.getPendingTurn(hostId, envelope.turnId), 'An in-flight writer still owns its pending row');
        const registered = await opts.beforeSend();
        if (scenario === 'transport_veto') await deny();
        if (scenario === 'lost_before_transport') await store.ackPendingTurn(hostId, envelope.turnId);
        if (scenario === 'ambiguous_dispatch_error') throw new Error('test: storage reply lost after registration');
        return registered;
      },
    }));
    const wake = () => wakeProjectLeadOnPatrol({ store, member, project, nowMs, source: 'pr_governance',
      findings: [{ kind: 'stalled_pr', repo: 'acme/platform', prNumber: 42 }] });
    const result = await wake();
    assert.ok(delivery);
    const { turnId } = delivery;
    const assertActive = async (active) => {
      const current = await store.getSession(sessionId);
      assert.equal(Boolean(current.queueActiveTurns?.[turnId]), active);
      assert.equal(Boolean(current.superMasterActiveTurns?.[turnId]), active);
    };
    if (['transport_veto', 'ambiguous_dispatch_error', 'lost_before_transport'].includes(scenario)) {
      assert.equal(result.reason, scenario === 'ambiguous_dispatch_error' ? 'wake_failed' : 'dispatch_deferred');
    } else if (scenario === 'replaced_pending') {
      assert.equal(result.reason, 'enqueued');
      const replacement = await store.enqueuePendingTurn('dsh', turnId, delivery.envelope, { ttlMs: 120_000 });
      assert.notEqual(replacement.expiresAt, delivery.expiresAt);
      assert.deepEqual(await filterQueuePendingTurns(store, [delivery], { forHostPoll: true }), []);
      assert.deepEqual(await store.getPendingTurn('dsh', turnId), replacement);
      assert.equal((await store.getSession(sessionId)).queueActiveTurns[turnId].pollExposedAt, undefined);
      assert.equal((await filterQueuePendingTurns(store, [replacement], { forHostPoll: true })).length, 1);
      await assertActive(true);
      return;
    } else {
      assert.equal(result.reason, 'enqueued');
      if (scenario === 'polled_then_revoked') {
        assert.equal((await filterQueuePendingTurns(store, [delivery], { forHostPoll: true })).length, 1);
        await deny();
        assert.deepEqual(await filterQueuePendingTurns(store, [delivery], { forHostPoll: true }), []);
        assert.equal(await store.getPendingTurn('dsh', turnId), null, 'Revoked delivery must not occupy the pending queue');
      } else {
        await store.ackPendingTurn('dsh', turnId);
      }
      await assertActive(true);
      const started = Date.now();
      const recover = (now, activeTurnIds = []) => recoverHostQueues(store, 'dsh', {
        idle: true, activeSessionIds: [], activeTurnIds, now, orphanIdleGraceMs: 1, orphanIdleConfirmMs: 50,
      });
      await recover(started + 10, [turnId]);
      await assertActive(true);
      await recover(started + 20);
      await assertActive(true);
      await recover(started + 100);
    }
    assert.equal(await store.getPendingTurn('dsh', turnId), null);
    await assertActive(false);
    if (result.reason === 'dispatch_deferred') {
      assert.deepEqual((await store.getProtocolProbe(key)).value, legacy);
      await store.upsertHost({ ...host, controlPlane: { scopedTools: true } });
      dispatchMock.mock.restore();
      assert.equal((await wake()).reason, 'enqueued');
    } else if (result.reason === 'wake_failed') {
      assert.equal((await wake()).reason, 'unchanged_cooldown');
    }
  });
}

test('only the production Project shows its owner’s current failed canary', async (t) => {
  const store = await fixture(t, ownerMembers);
  const canary = require('../src/lib/postDeployCanary');
  const { loadProjectPatrolEvidence } = require('../src/lib/projects');
  const primary = make({ primaryRepo: 'cloga/web-agent-hub' });
  const additional = make({ primaryRepo: 'other/repo', additionalRepos: ['cloga/web-agent-hub'] }, { projectId: 'proj_additional' });
  t.mock.method(canary, 'readPostDeployCanary', async () => ({
    status: 'failed', releaseSha: 'a'.repeat(40), observedAt: now, memberId: 'owner',
    hosts: [{ hostId: 'private-host' }], fallbackReason: 'private-details',
  }));
  const read = (owner) => loadProjectPatrolEvidence(store, owner, [primary, additional], Date.now());
  const rows = await read('owner');
  assert.deepEqual(rows.get(primary.projectId).postDeployCanary, { status: 'failed', releaseSha: 'a'.repeat(40), observedAt: now });
  assert.equal(rows.get(additional.projectId).postDeployCanary, undefined);
  assert.equal((await read('other')).get(primary.projectId).postDeployCanary, undefined);
});
const directSession = (store, memberId = 'owner') => store.createSession({
  memberId, hostId: 'dsh', workspaceId: 'repo', workspacePath: '/workspace/platform',
});

test('a Project L3 order is visible and can be approved only by its owner for the reviewed head', async (t) => {
  const store = await fixture(t, [...ownerMembers, { memberId: 'other', role: 'owner' }]);
  const { jsonBody: { project: { projectId } } } = await handleProjects(req('POST', 'owner', input));
  const { jsonBody: { sessionId: roomId } } = await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId));
  const headSha = 'a'.repeat(40);
  const workOrderId = 'wo_project_l3';
  const order = await store.createWorkOrder(roomId, {
    workOrderId, roomId, projectId, createdBy: { memberId: 'owner' }, status: 'completed',
    configSnapshot: { projectRepo: { repo: 'acme/docs' } },
    headSha, verificationStatus: 'escalated', escalationTier: 'needs_human_decision',
    pendingHumanApproval: true, verificationStrategy: 'hub_unified_premerge',
    mergeState: { status: 'awaiting_l3_approval', reviewedHeadSha: headSha },
  });
  const inbox = (member, bucket = 'needs_decision') => handleSuperMasterWorkOrders({
    ...req('GET', member), url: `http://localhost/api/super-master/work-orders?bucket=${bucket}`,
  });
  const approve = (member, patch = {}) => {
    const request = req('POST', member, { action: 'approve', roomId, expectedUpdatedAt: order.updatedAt,
      expectedDecisionVersion: 0, idempotencyKey: 'approve_project', ...patch });
    request.params.workOrderId = workOrderId;
    return handleSuperMasterWorkOrderDecision(request);
  };
  const denied = await inbox('other');
  const visible = await inbox('owner');
  const intruder = await approve('other', { approvedHeadSha: headSha });
  const missing = await approve('owner');
  const mismatch = await approve('owner', { approvedHeadSha: 'b'.repeat(40) });
  assert.equal(denied.jsonBody.total, 0);
  assert.equal(visible.jsonBody.workOrders.some((item) => item.workOrderId === workOrderId), true);
  assert.equal(intruder.status, 403);
  assert.equal(missing.jsonBody.code, 'APPROVAL_HEAD_REQUIRED');
  assert.equal(mismatch.jsonBody.code, 'APPROVAL_HEAD_MISMATCH');
  const approved = await approve('owner', { approvedHeadSha: headSha });
  assert.equal(approved.status, 200, JSON.stringify(approved.jsonBody));
  assert.equal((await store.getWorkOrder(roomId, workOrderId)).approvedHeadSha, headSha);
  assert.equal((await inbox('owner', 'all')).jsonBody.total, 1);
  const mutate = store.mutateWorkOrder.bind(store);
  store.mutateWorkOrder = async (id, wid, apply, options) => {
    if (wid === workOrderId) {
      store.mutateWorkOrder = mutate;
      const changed = await handleProject(req('PATCH', 'owner', { additionalRepos: [] }, projectId));
      assert.equal(changed.status, 200);
    }
    return mutate(id, wid, apply, options);
  };
  assert.equal((await approve('owner', { approvedHeadSha: headSha })).status, 403, 'replay must reauthorize scope at commit');
  assert.equal((await inbox('owner', 'all')).jsonBody.total, 0, 'cached inbox must honor current repo scope');
  assert.equal((await store.getWorkOrder(roomId, workOrderId)).humanDecisionVersion, 1);
});

test('Project directory resolves named GitHub credentials and rejects unverified SSH push', async (t) => {
  const store = await fixture(t, ownerMembers);
  await store.saveAgentNode({ agentId: 'dsh', enabled: true });
  await store.saveGithubConfig('owner', { bindings: { 'acme/platform': { profileId: 'work' } } });
  await store.upsertHost({
    hostId: 'dsh', controlPlane: { toolchains: { node: '22.1', git: '2.50' }, ghPrOwners: ['acme'], canCreatePr: true },
    githubAuth: { cliAvailable: true, profiles: [{ profileId: 'work', host: 'github.com', login: 'acme', status: 'authenticated' }] },
    workspaceTree: [
      { workspaceId: 'https', path: '/repo/https', git: { repo: 'acme/platform', remoteHost: 'github.com', pushTransport: 'https',
        pushHealth: 'warning', canGitPush: false, canCreatePr: false, pushHealthReason: 'gh 未安装或未登录 github.com，HTTPS 推送与 PR 操作可能受阻' } },
      { workspaceId: 'ssh', path: '/repo/ssh', git: { repo: 'acme/platform', remoteHost: 'github.com', pushTransport: 'ssh',
        pushHealth: 'ok', canGitPush: true, canCreatePr: false } },
    ],
  });
  const { jsonBody: { project: { projectId } } } = await handleProjects(req('POST', 'owner', input));
  const directory = await handleProjectDirectory(req('GET', 'owner', null, projectId));
  assert.deepEqual(directory.jsonBody.hosts[0].workspaces.map(({ workspaceId, git }) => ({
    workspaceId, ...git,
  })), [
    { workspaceId: 'https', repo: 'acme/platform', canCreatePr: true, pushHealth: 'ok', canGitPush: true },
    { workspaceId: 'ssh', repo: 'acme/platform', canCreatePr: true, pushHealth: 'warning', canGitPush: false },
  ]);
  const { jsonBody: { sessionId } } = await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId));
  const dispatch = async (target, prompt) => routes.get('sessionWorkOrdersCreate').handler({
    ...req('POST', 'owner', { ...target, prompt, acceptanceCriteria: ['Focused tests pass'] }), params: { sessionId },
  });
  for (const [target, prompt] of [[{ targetHostId: 'dsh', workspaceId: 'https' }, 'Implement pinned'],
    [{ candidateHostIds: ['dsh'] }, 'Implement via candidates']]) {
    const result = await dispatch(target, prompt);
    assert.equal(result.status, 201, JSON.stringify(result.jsonBody));
    const snapshot = result.jsonBody.workOrder.configSnapshot.nodes.dsh;
    assert.equal(snapshot.workspaceId, 'https');
    for (const key of ['canCreatePr', 'canGitPush', 'pushHealth']) {
      assert.equal(snapshot.matchedGit[key], directory.jsonBody.hosts[0].workspaces[0].git[key]);
    }
  }
});

test('Project ADO work-order baseline preserves the chosen receipt contract without delegating PR closeout', () => {
  const prompt = (repo, verificationStrategy = 'legacy_dual') => buildWorkOrderPrompt({ workOrder: {
    projectId: 'proj_one', taskType: 'implementation', verificationStrategy,
    configSnapshot: { projectRepo: { repo }, executionMode: 'autopilot' },
  } }).match(/<delivery_baseline>\s*([\s\S]*?)<\/delivery_baseline>/)[1];
  const ado = prompt('dev.azure.com/acme/evaluations/sydney');
  assert.match(ado, /exact commit/i);
  assert.match(ado, /do not .*self-merge/i);
  assert.doesNotMatch(ado, /You own PR closeout|merge the exact reviewed head|submit_pr_ready/);
  const premerge = prompt('dev.azure.com/acme/evaluations/sydney', 'hub_unified_premerge');
  assert.match(premerge, /state="pr_ready", provider="ado".*headSha.*requiredChecks and checkRuns/);
  assert.match(premerge, /Do not complete the PR.*Do not call the GitHub submit_pr_ready tool/);
  assert.doesNotMatch(premerge, /You own PR closeout|merge the exact reviewed head/);
  assert.match(prompt('acme/platform'), /You own PR closeout/);
});

test('Project triage runs isolated Lead Triage for authorized Project orders and hands back to active Project Lead while preserving L3 guards', async (t) => {
  const store = await fixture(t, ownerMembers);
  await store.saveAgentNode({ agentId: 'dsh', enabled: true, adapterType: 'dsh' });
  await store.saveAgentNode({ agentId: 'copilot', enabled: true, adapterType: 'copilot-cli' });
  const { jsonBody: { project: { projectId } } } = await handleProjects(req('POST', 'owner', input));
  const { jsonBody: { sessionId: roomId } } = await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId));
  const seed = (workOrderId, patch = {}) => store.createWorkOrder(roomId, {
    workOrderId, roomId, projectId, createdBy: { memberId: 'owner' }, status: 'completed',
    targetHostIds: ['dsh'], nodes: { dsh: { status: 'failed', error: 'unit test failed' } },
    configSnapshot: { projectRepo: { repo: 'acme/platform' }, executionMode: 'autopilot', taskType: 'implementation' },
    dispatchedBySuperMasterSessionId: roomId,
    verificationStatus: 'needs_lead_triage', triageState: 'needs_lead_triage', triageAttempts: 1,
    lastTriagedAt: new Date().toISOString(),
    triageReason: 'No verifier capacity', triageHistory: [{ failureKey: 'verify:overloaded' }], ...patch,
  });
  const order = await seed('wo_project_triage');
  const triaged = await wakeTriage(store, order);
  assert.equal(triaged.verificationStatus, 'needs_lead_triage');
  assert.match(triaged.triageWakeSessionId, /^sm_triage_/);
  const child = await store.getSession(triaged.triageWakeSessionId);
  assert.equal(child.targetWorkOrderRoomId, roomId);
  assert.equal(child.targetWorkOrderId, order.workOrderId);
  assert.equal(child.parentSuperMasterSessionId, roomId);
  const pendingTriage = await store.getPendingTurn('dsh', `t_${child.sessionId}`);
  assert.ok(pendingTriage, 'Lead Triage turn should be durably enqueued');
  assert.match(pendingTriage.envelope.payload.superMasterSystemPrompt, /Project Lead orchestration policy/);

  // When triage ends with handback, Project Lead receives a real durable background wake (never Chief).
  const handbackOrder = await seed('wo_project_handback', {
    verificationStatus: 'lead_triage_incomplete', triageState: '',
    triageParentHandbackLeaseUntil: 0, triageParentHandbackAttempt: 0,
  });
  const handedBack = await wakeTriage(store, handbackOrder);
  assert.equal(handedBack.triageParentSessionId, roomId);
  assert.match(handedBack.triageParentTurnId, /^t_triage_handback_/);
  const pendingHandback = await store.getPendingTurn('dsh', handedBack.triageParentTurnId);
  assert.ok(pendingHandback, 'Project Lead handback wake should be durably enqueued');
  assert.equal(pendingHandback.envelope.payload.isSuperMaster, undefined);
  assert.equal(pendingHandback.envelope.payload.sessionRole, PROJECT_COORDINATOR_ROLE);
  assert.equal(pendingHandback.envelope.payload.turnProfile, 'project_coordinator_background');
  assert.equal(pendingHandback.envelope.payload.projectId, projectId);
  assert.equal((await filterQueuePendingTurns(store, [pendingHandback], { forHostPoll: true })).length, 1);

  // Pending L3 human approval must never be auto-triaged or handed back.
  const pending = await seed('wo_project_triage_l3', { pendingHumanApproval: true });
  await wakeTriage(store, pending);
  const { messages } = await store.listMessagePage(roomId, { limit: 20 });
  assert.equal(messages.some((message) => message.content.includes(pending.workOrderId)), false);
});

for (const kind of ['memory', 'azure']) {
  test(`${kind}: a deleted linked coordinator can be created or replaced without relaxing owner or session guards`, async (t) => {
    const store = await fixture(t, ownerMembers, kind);
    for (const relink of [false, true]) {
      const created = await handleProjects(req('POST', 'owner', { ...input, slug: relink ? 'relink' : 'create' }));
      const { projectId } = created.jsonBody.project;
      const bind = (body, member = 'owner') => handleProjectCoordinator(req('POST', member, body, projectId));
      const original = await directSession(store);
      const alternate = await directSession(store);
      const foreign = await directSession(store, 'other');
      const link = { sessionId: alternate.sessionId };
      assert.equal((await bind({ sessionId: original.sessionId })).jsonBody.sessionId, original.sessionId);
      assert.equal((await bind(link)).jsonBody.code, 'PROJECT_COORDINATOR_BOUND');
      process.env.HUB_MEMBERS_JSON = JSON.stringify([...ownerMembers, { memberId: 'other', role: 'owner' }]);
      const remove = (memberId) => handleDeleteSession({ ...req('DELETE', memberId), params: { sessionId: original.sessionId } });
      assert.equal((await remove('other')).status, 403);
      assert.equal((await remove('owner')).status, 200);
      assert.equal(await store.getSession(original.sessionId), null);
      const overview = () => handleProject(req('GET', 'owner', {}, projectId));
      assert.equal((await overview()).jsonBody.coordinator, null);
      assert.equal((await bind(link, 'other')).status, 404);
      process.env.HUB_MEMBERS_JSON = JSON.stringify(ownerMembers);
      if (relink) assert.equal((await bind({ sessionId: foreign.sessionId })).jsonBody.code, 'PROJECT_SESSION_NOT_FOUND');
      const replacement = await bind(relink ? link : {});
      assert.equal(replacement.status, 200, JSON.stringify(replacement.jsonBody));
      const { sessionId, project } = replacement.jsonBody;
      assert.notEqual(sessionId, original.sessionId);
      if (relink) assert.equal(sessionId, alternate.sessionId);
      assert.equal(project.coordinatorSessionId, sessionId);
      assert.equal(project.coordinatorPending, undefined);
      assert.equal((await store.getSession(sessionId)).projectId, projectId);
      assert.equal((await overview()).jsonBody.coordinator.sessionId, sessionId);
      assert.equal((await bind({})).jsonBody.sessionId, sessionId);
    }
  });

  test(`${kind}: a stale replacement cannot overwrite the winning reservation`, async (t) => {
    const store = await fixture(t, ownerMembers, kind);
    const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
    const bind = (body) => handleProjectCoordinator(req('POST', 'owner', body, projectId));
    const original = await directSession(store);
    const alternate = await directSession(store);
    assert.equal((await bind({ sessionId: original.sessionId })).status, 200);
    assert.equal(await store.deleteSession(original.sessionId), true);

    const saveProject = store.saveProject.bind(store);
    const waiting = Promise.withResolvers();
    const resume = Promise.withResolvers();
    t.mock.method(store, 'saveProject', async (ownerId, record, options) => {
      if (record.coordinatorPending && record.coordinatorSessionId === alternate.sessionId) {
        waiting.resolve();
        await resume.promise;
      }
      return saveProject(ownerId, record, options);
    });
    const linking = bind({ sessionId: alternate.sessionId });
    try {
      assert.equal(await Promise.race([waiting.promise, linking.then(() => 'returned before reserving')]), undefined);
      const winning = await bind({ hostId: 'dsh' });
      assert.equal(winning.status, 200);
      resume.resolve();
      assert.equal((await linking).jsonBody.code, 'PROJECT_COORDINATOR_BOUND');
      assert.equal((await store.getSession(alternate.sessionId)).sessionRole, undefined);
      assert.equal((await bind({})).jsonBody.sessionId, winning.jsonBody.sessionId);
    } finally {
      resume.resolve();
      await linking;
    }
  });
}

test('owner endpoints isolate both records and coordinator transcripts, and inject scoped context for both adapters', async (t) => {
  const store = await fixture(t, [
    { memberId: 'owner', role: 'owner', githubLogin: 'example-owner' },
    { memberId: 'other', role: 'owner' }, { memberId: 'member', role: 'family', allowedHosts: ['*'] },
  ]);
  assert.equal(routes.get('projectCoordinator').route, 'projects/{projectId}/coordinator');
  assert.equal((await handleProjects(req('GET', ''))).status, 401);
  assert.equal((await handleProjects(req('POST', 'member', input))).status, 403);
  const { handleReadMemoryTurn } = require('../src/functions/memory');
  process.env.HUB_MEMORY_INDEXED_RECALL = '1';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ dsh: 'fixture-dsh', copilot: 'fixture-copilot' });
  const memory = (scope, title, content) => ({ scope, title, content, category: 'preference' });
  await saveSuperMasterMemory(store, 'owner', memory('repo:Acme/Platform', 'Project', 'Use focused tests'));
  assert.equal((await store.listSuperMasterMemory('owner'))[0].scope, 'repo:acme/platform');
  await saveSuperMasterMemory(store, 'owner', memory('global', 'Global', 'Global reference'));
  await saveSuperMasterMemory(store, 'owner', memory('repo:acme/docs', 'Docs', 'Additional repository reference'));
  await saveSuperMasterMemory(store, 'owner', memory('host:dsh', 'Host', 'Chief-only host reference'));
  await saveSuperMasterMemory(store, 'owner', memory('repo:other/platform', 'Cross-project', 'Other project private'));
  await saveSuperMasterMemory(store, 'other', memory('repo:acme/platform', 'Private', 'Other owner private'));
  const parents = [];
  for (const memberId of ['owner', 'other']) {
    parents.push(await store.createSession({ memberId, kind: 'room', hostId: 'dsh' }));
  }
  await store.createWorkOrder(parents[0].sessionId, { workOrderId: 'first', projectRepo: 'acme/platform', status: 'running',
    title: 'Own work', createdBy: { memberId: 'owner' } });
  await store.createWorkOrder(parents[0].sessionId, { workOrderId: 'guest-work', projectRepo: 'acme/platform', status: 'running',
    title: 'Private guest work', createdBy: { memberId: 'other' } });
  for (const [workOrderId, fields] of [
    ['sm_verify_1', {}], ['legacy_sm_verify_2', {}], ['recovered', { recoveredFromSession: true }],
    ['closed', { closedAt: now }],
  ]) {
    await store.createWorkOrder(parents[0].sessionId, {
      workOrderId, projectRepo: 'Acme/Platform', status: 'completed', createdBy: { memberId: 'owner' }, ...fields,
    });
  }
  await store.createWorkOrder(parents[1].sessionId, { workOrderId: 'second', projectRepo: 'acme/platform', status: 'running', title: 'Private other work' });
  for (const hostId of ['dsh', 'copilot']) {
    await store.upsertHost({ ...await store.getHost(hostId), capabilities: { hubMemoryRecall: true } });
    const created = await handleProjects(req('POST', 'owner', { ...input, slug: hostId, instructions: 'Follow project conventions.' }));
    assert.equal(created.status, 201);
    const { projectId } = created.jsonBody.project;
    for (const method of ['GET', 'PATCH', 'DELETE']) {
      assert.equal((await handleProject(req(method, 'other', {}, projectId))).status, 404);
    }
    assert.equal((await handleProjectCoordinator(req('POST', 'other', {}, projectId))).status, 404);
    const binding = await handleProjectCoordinator(req('POST', 'owner', { hostId }, projectId));
    assert.equal(binding.status, 200);
    const { sessionId } = binding.jsonBody;
    assert.equal((await handleProjectCoordinator(req('POST', 'owner', {}, projectId))).jsonBody.sessionId, sessionId);
    assert.equal((await handleCreateShare({ ...req('POST', 'owner'), params: { sessionId } })).status, 403);
    for (const user of ['other', 'member']) {
      assert.notEqual((await handleListMessages({ ...req('GET', user), params: { sessionId } })).status, 200);
    }
    const delivered = await handleSubmitTurn({ ...req('POST', 'owner', { prompt: 'Show status' }), params: { sessionId } });
    assert.equal(delivered.status, 202);
    assert.equal(delivered.jsonBody.message.content, 'Show status');
    const { envelope } = (await store.listPendingTurns(hostId)).find((item) => item.sessionId === sessionId);
    assert.match(envelope.payload.prompt, /\[Project Context — Platform \(acme\/platform\)\]/);
    assert.match(envelope.payload.prompt, /Follow project conventions/);
    assert.doesNotMatch(envelope.payload.prompt, /Use focused tests|Global reference|Additional repository reference|Chief-only host reference|Other owner private|Cross-project/);
    assert.equal(envelope.payload.hubMemoryRecall, true);
    const current = envelope.payload.prompt.match(/^\[(h\w+)\] \(repo, preference\) "Project"$/m)[1];
    const inherited = envelope.payload.prompt.match(/^\[(h\w+)\] \(global, preference\) "Global"$/m)[1];
    const recall = (id, ids, host = hostId) => handleReadMemoryTurn({
      params: { sessionId, turnId: id }, headers: { 'x-hub-host-id': host, 'x-hub-host-token': `fixture-${host}` },
      json: async () => ({ ids }),
    });
    const turnId = delivered.jsonBody.turnId;
    const otherHost = hostId === 'dsh' ? 'copilot' : 'dsh';
    assert.match((await recall(turnId, [current], otherHost)).jsonBody.reference, /unavailable/);
    assert.equal((await recall(turnId, [current, current])).status, 400);
    const fetched = await recall(turnId, [current, inherited]);
    assert.equal(fetched.status, 200);
    assert.match(fetched.jsonBody.reference, /Use focused tests/);
    assert.match(fetched.jsonBody.reference, /Global reference/);
    assert.doesNotMatch(fetched.jsonBody.reference, /Other project private/);
    assert.match((await recall(turnId, [current])).jsonBody.reference, /unavailable/);
    assert.doesNotMatch(JSON.stringify(await store.getSession(sessionId)), /"bindings"/);
    assert.equal(envelope.payload.workspacePath, '/workspace/platform');
    assert.equal(envelope.payload.isSuperMaster, undefined);
    assert.equal(envelope.payload.sessionRole, PROJECT_COORDINATOR_ROLE);
    assert.equal(envelope.payload.projectId, projectId);
    assert.equal(envelope.payload.projectName, 'Platform');
    assert.equal(envelope.payload.projectPrimaryRepo, 'acme/platform');
    assert.deepEqual(envelope.payload.projectRepos, ['acme/platform', 'acme/docs']);
    assert.equal(envelope.payload.sourceMessageId, delivered.jsonBody.message.messageId);
    const overview = await handleProject(req('GET', 'owner', {}, projectId));
    assert.equal(overview.jsonBody.coordinator.sessionId, sessionId);
    assert.deepEqual(overview.jsonBody.workOrders.map((order) => order.workOrderId).sort(), ['closed', 'first']);
    assert.equal(overview.jsonBody.counts.completedRecent, 0);
    assert.deepEqual(overview.jsonBody.scopedMemories.items.map((entry) => entry.content).sort(),
      ['Additional repository reference', 'Use focused tests']);
    assert.equal(buildWorkOrderListSummary({ createdBy: { memberId: 'owner' } }).createdBy.memberId, 'owner');
    assert.equal((await handleProject(req('PATCH', 'owner', { primaryRepo: 'acme/other' }, projectId))).jsonBody.code, 'PROJECT_REPO_BOUND');
    assert.equal((await handleProject(req('PATCH', 'owner', { archived: true }, projectId))).jsonBody.project.archived, true);
    assert.equal((await handleProjectCoordinator(req('POST', 'owner', {}, projectId))).jsonBody.code, 'PROJECT_ARCHIVED');
    assert.equal((await handleProject(req('DELETE', 'owner', {}, projectId))).status, 200);
    assert.equal((await store.listMessages(sessionId))[0].content, 'Show status');
  }
  assert.deepEqual((await handleProjects(req('GET', 'other'))).jsonBody.projects, []);
});

test('project memories inherit global read-only and fence both existing and proposed scopes', async (t) => {
  const store = await fixture(t, [
    { memberId: 'owner', role: 'owner', githubLogin: 'example-owner' },
    { memberId: 'other', role: 'owner' }, { memberId: 'member', role: 'family' },
  ]);
  const projectId = (await handleProjects(req('POST', 'owner', input))).jsonBody.project.projectId;
  const call = (method, body, memoryId, member = 'owner') =>
    handleProjectMemories({ ...req(method, member, body, projectId), params: { projectId, memoryId } });
  const { handleMemory } = require('../src/functions/memory');
  const shared = (method, scope, memoryId, body) => handleMemory({
    ...req(method, 'owner', body), params: { memoryId },
    url: `http://localhost/api/memory?projectId=${projectId}&scope=${encodeURIComponent(scope)}`,
  });
  const entry = { category: 'decision', title: 'Conventions', content: 'Keep fixtures small.' };
  const global = await saveSuperMasterMemory(store, 'owner', { ...entry, scope: 'global' });
  const host = await saveSuperMasterMemory(store, 'owner', { ...entry, scope: 'host:dsh' });
  const unrelated = await saveSuperMasterMemory(store, 'owner', { ...entry, scope: 'repo:other/docs' });
  assert.equal((await call('GET', {}, '', '')).status, 401);
  assert.equal((await call('POST', entry, '', 'member')).status, 403);
  assert.equal((await call('GET', {}, '', 'other')).status, 404);
  for (const scope of [undefined, 'global', 'host:dsh', 'repo:other/docs']) {
    const body = scope ? { ...entry, scope } : entry;
    assert.ok([400, 403].includes((await call('POST', body)).status), String(scope));
  }
  for (const { id } of [global, host, unrelated]) {
    assert.equal((await call('PATCH', { scope: 'repo:acme/platform', pinned: true }, id)).status, 403);
    assert.equal((await call('POST', { ...entry, id, scope: 'repo:acme/platform' })).status, 403);
    assert.equal((await call('DELETE', {}, id)).status, 403);
  }
  const created = await call('POST', { ...entry, scope: 'repo:https://github.com/Acme/Docs.git' });
  assert.equal(created.status, 201);
  const { id } = created.jsonBody.item;
  assert.equal(created.jsonBody.item.source, 'project_lead');
  assert.equal((await shared('GET', 'repo:other/docs')).status, 403);
  assert.equal((await shared('GET', 'global')).jsonBody.items[0].readOnly, true);
  assert.equal((await shared('GET', 'host:dsh')).jsonBody.items[0].readOnly, true);
  assert.equal((await shared('POST', 'host:dsh', '', entry)).status, 403);
  assert.equal((await shared('GET', 'repo:Acme/Docs', id)).jsonBody.item.id, id);
  assert.equal((await call('PATCH', { content: 'Updated', pinned: true }, id)).jsonBody.item.pinned, true);
  assert.equal((await call('PATCH', { scope: 'global' }, id)).status, 403);
  assert.equal((await call('PATCH', { content: 'Bearer fixture' }, id)).jsonBody.code, 'MEMORY_SENSITIVE_CONTENT');
  const data = (await call('GET')).jsonBody;
  assert.deepEqual(data.items.map(({ scope, content }) => [scope, content]), [['repo:acme/docs', 'Updated']]);
  assert.deepEqual(new Set(data.inherited.map(({ id }) => id)), new Set([global.id, host.id]));
  assert.equal((await call('DELETE', {}, id)).jsonBody.item.active, false);
  assert.deepEqual((await call('GET')).jsonBody.items, []);
  assert.equal((await store.listSuperMasterMemory('owner')).length, 4);
});

test('project ledger uses the coordinator and both repos without leaking unrelated orders or counts', async (t) => {
  const store = await fixture(t, [
    { memberId: 'owner', role: 'owner', githubLogin: 'example-owner' },
    { memberId: 'member', role: 'family' },
  ]);
  const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
  const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', {}, projectId))).jsonBody;
  const { projectId: otherProjectId } = (await handleProjects(req('POST', 'owner', { ...input, slug: 'other' }))).jsonBody.project;
  const { sessionId: otherSessionId } = (await handleProjectCoordinator(req('POST', 'owner', {}, otherProjectId))).jsonBody;
  const chief = await store.createSession({ memberId: 'owner', hostId: 'dsh', isSuperMaster: true });
  for (const [workOrderId, projectRepo, ownerSessionId] of [
    ['primary', 'acme/platform', chief.sessionId], ['additional', 'https://github.com/ACME/Docs', chief.sessionId],
    ['unrelated', 'other/repo', chief.sessionId], ['coordinator', '', sessionId],
    ['wrong-repo', 'other/repo', sessionId], ['other-project', 'acme/platform', otherSessionId],
  ]) {
    await store.createWorkOrder(ownerSessionId, { workOrderId, title: workOrderId, projectRepo, status: 'running' });
  }
  const ledger = (memberId = 'owner', id = projectId) => handleSuperMasterWorkOrders({
    ...req('GET', memberId), url: `http://localhost/api/super-master/work-orders?projectId=${id}`,
  });
  assert.equal((await ledger('member')).status, 403);
  assert.equal((await ledger('owner', 'proj_missing')).status, 404);
  const result = await ledger();
  assert.equal(result.status, 200);
  assert.deepEqual(result.jsonBody.workOrders.map((order) => order.workOrderId).sort(), ['additional', 'coordinator', 'primary']);
  assert.equal(result.jsonBody.total, 3);
  assert.equal(result.jsonBody.counts.inFlight, 3);
  const unscoped = await handleSuperMasterWorkOrders(req('GET', 'owner'));
  assert.equal(unscoped.status, 200);
  assert.deepEqual(unscoped.jsonBody.workOrders.map((order) => order.workOrderId).sort(), ['additional', 'primary', 'unrelated']);
});

test('Project Lead turns on Copilot CLI and DSH use saved model and reasoning unless explicitly overridden', async (t) => {
  const store = await fixture(t, ownerMembers);
  for (const hostId of ['dsh', 'copilot']) {
    const { projectId } = (await handleProjects(req('POST', 'owner', { ...input, slug: hostId }))).jsonBody.project;
    const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId }, projectId))).jsonBody;
    const reasoning = { mode: 'pinned', effort: 'high' };
    const model = { mode: 'pinned', id: 'Provider/pinned' };
    const saved = await handleUpdateSession({
      ...req('PATCH', 'owner', { chatPreferences: {
        model: { expectedRevision: 0, value: model },
        reasoning: { expectedRevision: 0, value: reasoning },
      } }),
      params: { sessionId },
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.jsonBody.session.chatPreferences.reasoning, { revision: 1, value: reasoning });
    let injected;
    for (const [override, expected] of [['low', 'low'], [undefined, 'high']]) {
      const turn = await handleSubmitTurn({ ...req('POST', 'owner', {
        prompt: 'Review project status', ...(override ? { reasoningEffort: override, model: 'Provider/once' } : {}),
      }), params: { sessionId } });
      assert.equal(turn.status, 202);
      const pending = (await store.listPendingTurns(hostId)).find((item) => item.envelope.turnId === turn.jsonBody.turnId);
      assert.equal(pending?.envelope.payload.reasoningEffort, expected, hostId);
      assert.equal(pending?.envelope.payload.model, override ? 'Provider/once' : model.id, hostId);
      assert.match(pending?.envelope.payload.prompt, /\[End Project Context\]\n\nReview project status$/);
      injected = pending.envelope.payload.prompt;
    }
    await store.appendMessage(sessionId, { role: 'user', content: injected });
    const history = await handleListMessages({ ...req('GET', 'owner'), params: { sessionId } });
    assert.ok(history.jsonBody.messages.every((message) => message.content === 'Review project status'));
    const automatic = await handleUpdateSession({
      ...req('PATCH', 'owner', { chatPreferences: { model: { expectedRevision: 1, value: { mode: 'automatic' } } } }),
      params: { sessionId },
    });
    assert.equal(automatic.status, 200);
    const turn = await handleSubmitTurn({ ...req('POST', 'owner', { prompt: 'Use host default' }), params: { sessionId } });
    assert.equal(turn.status, 202);
    const pending = (await store.listPendingTurns(hostId)).find((item) => item.envelope.turnId === turn.jsonBody.turnId);
    assert.equal(pending?.envelope.payload.model, undefined, hostId);
  }
});

test('Project Lead steers durably with adaptive routing and only enabled Owner capability packs', async (t) => {
  const store = await fixture(t, ownerMembers);
  await store.saveSuperMasterPolicy('owner', {
    localEditPolicy: 'orchestrate_only',
    delegationMode: 'strict', verificationMode: 'strict',
    actionRules: { stop_task: 'deny', append_task: 'confirm' },
    customGuards: ['Never send unreleased changelogs outside the project.'],
    capabilityPacks: [{ repo: 'cloga/agent-practices', enabled: true }, { repo: 'example/disabled', enabled: false }],
  });
  for (const hostId of ['dsh', 'copilot']) {
    const { projectId } = (await handleProjects(req('POST', 'owner', { ...input, slug: `adaptive-${hostId}` }))).jsonBody.project;
    const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId }, projectId))).jsonBody;
    const patch = await handleUpdateSession({
      ...req('PATCH', 'owner', { chatPreferences: {
        model: { expectedRevision: 0, value: { mode: 'pinned', id: 'Provider/project-model' } },
        reasoning: { expectedRevision: 0, value: { mode: 'adaptive' } },
      } }),
      params: { sessionId },
    });
    assert.equal(patch.status, 200);
    const submit = (body) => handleSubmitTurn({ ...req('POST', 'owner', body), params: { sessionId } });
    const base = await submit({ prompt: 'Review project status', executionMode: 'autopilot' });
    assert.equal(base.status, 202);
    const baseCommand = (await store.getPendingTurn(hostId, base.jsonBody.turnId)).envelope;
    assert.equal(baseCommand.payload.restartReplayEligible, true);
    assert.equal(baseCommand.payload.model, 'Provider/project-model');
    const send = () => handleSubmitTurn({
      ...req('POST', 'owner', { prompt: 'Review project status', deliveryMode: 'steer', clientItemId: 'steer-retry' }),
      params: { sessionId },
    });
    const first = await send();
    assert.equal(first.status, 202);
    const second = await send();
    assert.equal(second.status, 202);
    assert.equal(second.jsonBody.turnId, first.jsonBody.turnId);
    const command = (await store.listPendingTurns(hostId)).find((item) => item.envelope.turnId === first.jsonBody.turnId).envelope;
    assert.equal(command.payload.deliveryMode, 'steer');
    assert.equal(command.payload.model, 'Provider/project-model');
    assert.match(command.payload.reasoningEffortSource, /^adaptive:/);
    assert.deepEqual(command.payload.capabilityPacks.map((pack) => pack.repo), ['cloga/agent-practices']);
    assert.equal(command.payload.sessionRole, PROJECT_COORDINATOR_ROLE);
    assert.equal(command.payload.localEditPolicy, 'orchestrate_only');
    assert.equal(baseCommand.payload.executionMode, 'readonly');
    assert.equal(baseCommand.payload.autoApprove, false);
    for (const rule of ['get_project_directory', 'dispatch_task', 'orchestrate_only', 'strict', 'stop_task',
      'append_task', 'Never send unreleased changelogs outside the project.']) {
      assert.ok(command.payload.superMasterSystemPrompt.includes(rule), rule);
    }
    assert.doesNotMatch(command.payload.superMasterSystemPrompt, /\b(get_global_directory|list_projects|create_project|verify_task)\b/);
    assert.equal(command.payload.isSuperMaster, undefined);
    const unreported = await submit({ prompt: 'Check the release notes', deliveryMode: 'steer', clientItemId: 'steer-unreported' });
    assert.equal(unreported.status, 202);
    const unreportedId = unreported.jsonBody.turnId;
    await store.ackPendingTurn(hostId, unreportedId);
    const result = await handleAppendMessage({ params: { sessionId }, json: async () => ({
      role: 'assistant', content: 'Reviewed', turnId: base.jsonBody.turnId, steeredTurnIds: [first.jsonBody.turnId],
    }) }, { authenticatedHost: { hostId }, store });
    assert.equal(result.status, 201);
    assert.equal(result.jsonBody.message.reasoningMeta.selectedMode, 'adaptive');
    assert.deepEqual(result.jsonBody.message.steeredTurnIds, [first.jsonBody.turnId]);
    assert.ok((await store.getSession(sessionId)).superMasterActiveTurns[unreportedId]);
    const heartbeat = { activeSessionIds: [], activeTurnIds: [], orphanIdleConfirmMs: 100 };
    const now = Date.now();
    await recoverHostQueues(store, hostId, { ...heartbeat, now });
    assert.ok((await store.getSession(sessionId)).superMasterActiveTurns[unreportedId]);
    await recoverHostQueues(store, hostId, { ...heartbeat, now: now + 100 });
    const settled = await store.getSession(sessionId);
    assert.deepEqual(settled.superMasterActiveTurns, {});
    assert.deepEqual(settled.queueActiveTurns, {});
  }
});

test('Project Lead tool routes accept only matching repos, hosts, phases, and work orders', async (t) => {
  const store = await fixture(t, [...ownerMembers, { memberId: 'guest', role: 'family' }]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ dsh: 'fixture-dsh', copilot: 'fixture-copilot' });
  const workspace = (workspaceId, repo, githubProfileId) => ({
    workspaceId, path: `/workspace/${workspaceId}`, git: { repo, remoteHost: 'github.com', githubProfileId },
  });
  const authProfiles = (...ids) => ({
    cliAvailable: true, profiles: ids.map((profileId) => ({ profileId, host: 'github.com', status: 'authenticated', login: profileId })),
  });
  await store.saveAgentNode({ agentId: 'dsh', enabled: true, adapterType: 'dsh' });
  await store.upsertHost({ hostId: 'dsh', adapterType: 'dsh', version: '99.0.0', capabilities: { scopedTools: true },
    workspaceTree: [workspace('platform', 'acme/platform', 'platform'), workspace('docs', 'acme/docs', 'docs'),
      workspace('other', 'acme/foreign', 'foreign')],
    githubAuth: authProfiles('platform', 'docs', 'foreign'),
  });
  await store.upsertHost({ hostId: 'copilot', workspaceTree: [workspace('foreign', 'acme/foreign', 'foreign')],
    githubAuth: authProfiles('foreign') });
  const project = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
  const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, project.projectId))).jsonBody;
  const source = await store.appendMessage(sessionId, { role: 'user', senderType: 'member', senderId: 'owner', content: 'Check readiness' });
  await recordChiefProjectTurn(store, await store.getSession(sessionId), source);
  const phase = {
    kind: 'direct', memberId: 'owner', hostId: 'dsh', sessionRole: PROJECT_COORDINATOR_ROLE,
  };
  await store.createSession({ ...phase, sessionId: 'own-phase', projectId: project.projectId, projectRepo: 'acme/platform' });
  await store.createSession({ ...phase, sessionId: 'foreign-phase', projectId: 'proj_foreign', projectRepo: 'acme/foreign' });
  await store.updateSession('own-phase', { archivedAt: now });
  await store.updateSession('foreign-phase', { archivedAt: now });
  await store.createSession({ sessionId: 'chief', memberId: 'owner', hostId: 'dsh', isSuperMaster: true, kind: 'direct' });
  for (const roomId of [sessionId, 'own-phase', 'foreign-phase', 'chief']) {
    await store.appendMessage(roomId, { messageId: 'result', role: 'assistant', content: `${roomId} evidence` });
    await store.createWorkOrder(roomId, { workOrderId: 'wo_one', status: 'running', createdBy: { memberId: 'owner' },
      targetHostIds: ['dsh'], configSnapshot: { projectRepo: { repo: roomId === 'foreign-phase' ? 'acme/foreign' : 'acme/docs' } } });
  }
  const caller = { projectCoordinatorSessionId: sessionId, sourceMessageId: source.messageId };
  const hostHeaders = (hostId) => ({ 'x-hub-host-id': hostId, 'x-hub-host-token': `fixture-${hostId}` });
  const call = (name, { method = 'GET', query = {}, body, routeId = sessionId, headers = hostHeaders('dsh'), ...params } = {}) =>
    routes.get(name).handler({
      method, headers, params: { sessionId: routeId, ...params }, query: new URLSearchParams({ ...caller, ...query }),
      url: `http://localhost/?${new URLSearchParams({ ...caller, ...query })}`,
      json: async () => body === null ? null : { ...caller, ...body },
    });
  const deny = async (result, reason) => {
    const response = await result;
    assert.equal(response.status, 403, JSON.stringify(response.jsonBody));
    assert.equal(response.jsonBody.code, 'PROJECT_COORDINATOR_SCOPE_DENIED');
    assert.ok(response.jsonBody.reason);
    if (reason) assert.equal(response.jsonBody.reason, reason);
    assert.ok(response.jsonBody.error);
    assert.doesNotMatch(response.jsonBody.error, /acme\/foreign|foreign-phase|copilot|\/workspace\//i);
  };
  const asksSent = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).hostname === 'pubsub.example.test') {
      const envelope = JSON.parse(options.body);
      if (envelope.payload?.projectScopedAsk) asksSent.push(envelope);
      return new Response(null, { status: 202 });
    }
    assert.match(String(url), /^https:\/\/api\.github\.com\/repos\/acme\/docs\/pulls\?/);
    return Response.json([]);
  });
  await t.test('PRs authorize the additional repo before contacting GitHub', async () => {
    for (const repo of ['acme/foreign', 'acme/missing']) await deny(call('superMasterPullRequests', { query: { repo } }));
    assert.equal(fetch.mock.callCount(), 0);
    const result = await call('superMasterPullRequests', { query: { repo: 'Acme/Docs', includeChecks: 'false' } });
    assert.equal(result.status, 200);
    assert.equal(fetch.mock.callCount(), 1);
  });
  await t.test('auth diagnostics only expose profiles backed by matching workspaces', async () => {
    const result = await call('superMasterGithubAuth');
    assert.equal(result.status, 200);
    assert.deepEqual(result.jsonBody.hosts.map((host) => host.hostId), ['dsh']);
    assert.deepEqual(result.jsonBody.hosts[0].githubAuth.profiles.map((profile) => profile.profileId), ['platform', 'docs']);
    await deny(call('superMasterGithubAuth', { query: { hostId: 'copilot' } }));
    await deny(call('superMasterGithubAuth', { query: { profileId: 'foreign' } }));
    await deny(call('superMasterGithubAuth', { headers: req('GET', 'guest').headers }));
  });
  await t.test('asks enforce repository, target and active-turn scope', async () => {
    process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key;Version=1.0;';
    const ask = (body) => call('superMasterBoundedAsk', { method: 'POST', body: {
      targets: ['dsh'], question: 'Check project readiness', async: true, waitMode: 'fast', projectRepo: 'acme/docs', ...body,
    } });
    for (const [body, reason] of [
      [{ projectRepo: '' }, 'repo_out_of_scope'],
      [{ projectRepo: 'acme/foreign' }, 'repo_out_of_scope'],
      [{ targets: ['dsh', 'copilot'] }, 'target_workspace_not_matched'],
      [{ targets: ['dsh', 'd!sh'] }, 'target_workspace_not_matched'],
      [{ workspaceId: 'other' }, 'target_workspace_not_matched'],
      [{ requireLocalWorkspace: false }, 'unsupported_ask_option'],
      [{ requiredMcp: 'github-mcp-server' }, 'unsupported_ask_option'],
    ]) await deny(ask(body), reason);
    assert.equal(asksSent.length, 0);
    const active = await store.getSession(sessionId);
    const { turn_fixture: { runnerEpoch: originalEpoch, ...legacyTurn } } = active.superMasterActiveTurns;
    await store.updateSession(sessionId, { runnerEpoch: 2, superMasterActiveTurns: { turn_fixture: legacyTurn } });
    await deny(ask({ workspaceId: 'docs' }), 'active_turn_mismatch');
    await store.updateSession(sessionId, { runnerEpoch: 1 });
    const result = await ask({ workspaceId: 'docs', targets: [' dsh ', 'dsh'] });
    assert.equal(result.status, 200, JSON.stringify(result.jsonBody));
    assert.ok(result.jsonBody.run?.runId);
    const runId = result.jsonBody.run.runId;
    assert.equal(asksSent.length, 1, JSON.stringify(result.jsonBody));
    assert.equal(asksSent[0].hostId, 'dsh');
    assert.equal(asksSent[0].payload.workspaceId, 'docs');
    assert.equal(asksSent[0].payload.projectRepo, 'acme/docs');
    assert.equal(asksSent[0].payload.allowWrite, false);
    const receipt = await call('superMasterRunGet', { runId });
    assert.equal(receipt.status, 200, JSON.stringify(receipt.jsonBody));
    assert.equal(receipt.jsonBody.receiptScopeVerified, true);
    await deny(call('superMasterRunGet', { runId, query: { sourceMessageId: 'foreign' } }), 'active_turn_mismatch');
    await store.updateSession(sessionId, { runnerEpoch: originalEpoch, superMasterActiveTurns: active.superMasterActiveTurns });
  });
  await t.test('an omitted repo defaults to primary and a matching stale host is offline, not forbidden', async (t) => {
    const invalid = await call('superMasterBoundedAsk', { method: 'POST', body: null });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.jsonBody.code, 'INVALID_BODY');
    const heartbeat = await store.getHost('dsh');
    const getHosts = store.listHosts.bind(store);
    const stale = t.mock.method(store, 'listHosts', async () => (await getHosts()).map((host) => host.hostId === 'dsh'
      ? { ...host, lastSeenAt: new Date(0).toISOString() } : host));
    const sent = asksSent.length;
    try {
      const ask = () => call('superMasterBoundedAsk', { method: 'POST', body: {
        targets: ['dsh'], question: 'Check the primary repo', async: true, waitMode: 'fast',
      } });
      await store.saveAgentNode({ agentId: 'dsh', hiddenWorkspaces: { owner: ['platform'] } });
      await deny(ask(), 'target_workspace_not_matched');
      await store.saveAgentNode({ agentId: 'dsh', hiddenWorkspaces: {} });
      const response = await ask();
      assert.equal(response.status, 200, JSON.stringify(response.jsonBody));
      assert.equal(response.jsonBody.run.results[0].status, 'offline');
      assert.equal((await store.getSuperMasterRun(response.jsonBody.runId)).projectRepo, 'acme/platform');
      assert.equal(asksSent.length, sent);
      await store.upsertHost({ hostId: 'dsh', workspaceTree: [] });
      const receipt = await call('superMasterRunGet', { runId: response.jsonBody.runId });
      assert.equal(receipt.status, 200, JSON.stringify(receipt.jsonBody));
      assert.equal(receipt.jsonBody.run.results[0].status, 'offline');
    } finally {
      stale.mock.restore();
      await store.upsertHost({ hostId: 'dsh', workspaceTree: heartbeat.workspaceTree });
      await store.saveAgentNode({ agentId: 'dsh', hiddenWorkspaces: {} });
    }
  });
  await t.test('archived receipts survive Windows spelling and inventory gaps, but not scope revocation', async () => {
    const runId = 'smr_history';
    const oldPath = ['C:', 'Work', 'Docs'].join('\\');
    const normalizedPath = ['c:', 'Work', 'Docs'].join('/');
    const hash = (path) => createHash('sha256').update(path).digest('hex');
    const record = {
      runId, superMasterSessionId: 'own-phase', memberId: 'owner', projectRepo: 'acme/docs',
      askWaitMode: 'fast', status: 'completed', createdAt: now, completedAt: now,
      results: [{ hostId: 'dsh', status: 'ok', answer: 'Scoped evidence' }],
      sourceRoutes: [{ hostId: 'dsh', projectRepo: 'acme/docs', workspaceId: 'docs', pathHash: hash(oldPath) }],
    };
    const read = () => call('superMasterRunGet', { runId });
    const expectReceipt = async () => {
      const response = await read();
      assert.equal(response.status, 200, JSON.stringify(response.jsonBody));
      assert.equal(response.jsonBody.receiptScopeVerified, true);
      assert.equal(response.jsonBody.run.results[0].answer, 'Scoped evidence');
    };
    const heartbeat = await store.getHost('dsh');
    const docs = (path = oldPath, repo = 'acme/docs') => ({ ...workspace('docs', repo, 'docs'), path });
    const put = (...workspaceTree) => store.upsertHost({ hostId: 'dsh', workspaceTree });
    await put(docs());
    try {
      await store.createSession({ sessionId: 'ordinary', memberId: 'owner', hostId: 'dsh', kind: 'direct' });
      const { project: another } = (await handleProjects(req('POST', 'owner', { ...input, slug: 'another-project' }))).jsonBody;
      const { sessionId: anotherLead } = (await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, another.projectId))).jsonBody;
      for (const change of [
        { superMasterSessionId: anotherLead }, { superMasterSessionId: 'chief' }, { superMasterSessionId: 'ordinary' },
        { projectRepo: 'acme/foreign' }, { superMasterSessionId: 'unknown-phase' },
      ]) {
        await store.saveSuperMasterRun({ ...record, ...change });
        await deny(read(), 'receipt_scope_mismatch');
      }
      await store.saveSuperMasterRun(record);
      await store.updateSession('own-phase', { hidden: true });
      await deny(read(), 'receipt_scope_mismatch');
      await store.updateSession('own-phase', { hidden: false });
      await expectReceipt();
      await put(docs(`${normalizedPath}/`));
      await expectReceipt();
      await store.saveSuperMasterRun({ ...record, sourceRoutes: [{ ...record.sourceRoutes[0], pathHash: hash(`${oldPath}\\`) }] });
      await expectReceipt();
      await store.saveSuperMasterRun({ ...record, sourceRoutes: [{ ...record.sourceRoutes[0], pathHash: hash(normalizedPath) }] });
      await expectReceipt();
      await put();
      await expectReceipt();
      await store.saveAgentNode({ agentId: 'dsh', hiddenWorkspaces: { owner: ['docs'] } });
      await deny(read(), 'receipt_scope_mismatch');
      await store.saveAgentNode({ agentId: 'dsh', hiddenWorkspaces: {}, enabled: false });
      await deny(read(), 'receipt_scope_mismatch');
      await store.saveAgentNode({ agentId: 'dsh', enabled: true });
      for (const item of [docs(oldPath, 'acme/foreign'), docs(oldPath.replace('Docs', 'Other')), docs(oldPath.toLowerCase())]) {
        await put(item);
        await deny(read(), 'receipt_scope_mismatch');
      }
      await put(docs());
      await expectReceipt();
      await put();
      await store.saveSuperMasterRun({ ...record, status: 'running', completedAt: '', results: [{ hostId: 'dsh', status: 'pending' }] });
      await deny(read(), 'receipt_scope_mismatch');
    } finally {
      await put(...heartbeat.workspaceTree);
    }
  });
  await t.test('reference listing, search and direct reads isolate current and archived phases', async () => {
    const read = (query, routeId) => call('sessionPeerReferencesRead', { query, routeId });
    const list = await read({ listPhases: '1' });
    assert.equal(list.status, 200);
    assert.deepEqual(list.jsonBody.phases.map((entry) => entry.sessionId), [sessionId, 'own-phase']);
    const search = await read({ query: 'evidence' });
    assert.deepEqual(search.jsonBody.matches.map((entry) => entry.refSessionId), [sessionId, 'own-phase']);
    const text = await read({ refSessionId: 'own-phase', messageId: 'result' });
    assert.equal(text.jsonBody.content, 'own-phase evidence');
    for (const refSessionId of ['foreign-phase', 'chief']) {
      await deny(read({ refSessionId, messageId: 'result' }));
      await deny(read({ refSessionId, query: 'evidence' }));
      await deny(read({ listPhases: '1' }, refSessionId));
    }
  });
  await t.test('watches authorize archived orders without accepting a foreign room or order', async () => {
    const create = (roomId, workOrderId = 'wo_one') => call('watchBatchCollection', { method: 'POST', body: {
      title: 'Release watch', targetState: 'terminal', items: [{ roomId, workOrderId }],
    } });
    await deny(create('foreign-phase'));
    await deny(create('chief'));
    await deny(create('own-phase', 'wo_foreign'));
    for (const targetState of ['pr_merged', 'terminal']) {
      await deny(call('watchBatchCollection', { method: 'POST', body: {
        title: 'Foreign repository watch', targetState,
        items: [{ roomId: 'own-phase', workOrderId: 'wo_one', repo: 'acme/foreign' }],
      } }));
    }
    const created = await create('own-phase');
    assert.equal(created.status, 201, JSON.stringify(created.jsonBody));
    const { batchId } = created.jsonBody.batch;
    assert.equal((await call('watchBatchItem', { batchId })).status, 200);
    await deny(call('watchBatchItem', { batchId, routeId: 'chief', method: 'DELETE' }));
    await store.mutateWorkOrder('own-phase', 'wo_one', () => ({ patch: {
      supersededBy: { roomId: 'foreign-phase', workOrderId: 'wo_one' },
    } }));
    await deny(call('watchBatchItem', { batchId }));
    await deny(call('watchBatchItem', { batchId, method: 'DELETE' }));
    await store.mutateWorkOrder('own-phase', 'wo_one', () => ({ patch: { supersededBy: null } }));
    const closed = await call('watchBatchItem', { batchId, method: 'PATCH', body: { action: 'dispose' } });
    assert.equal(closed.jsonBody.batch.status, 'completed');
    const watched = await create('own-phase');
    const wakes = [];
    await store.updateSession(sessionId, { superMasterActiveTurns: {}, queueActiveTurns: {} });
    await store.mutateWorkOrder('own-phase', 'wo_one', () => ({ patch: { status: 'completed' } }));
    await reconcileWatchBatch(store, watched.jsonBody.batch, {
      nowMs: Date.now(), nodeMap: new Map([['dsh', await store.getAgentNode('dsh')]]),
      dispatch: async (targetStore, hostId, envelope, options) => {
        assert.ok(await options.authorizeDispatch());
        await targetStore.enqueuePendingTurn(hostId, envelope.turnId, envelope);
        assert.ok(await options.beforeSend());
        assert.ok(await options.authorizeTransport());
        wakes.push(envelope);
      },
    });
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0].payload.executionMode, 'no_tools');
    assert.equal(wakes[0].sessionId, sessionId);
    const pending = await store.getPendingTurn('dsh', wakes[0].turnId);
    assert.equal((await filterQueuePendingTurns(store, [pending], { forHostPoll: true })).length, 1);
    const receipt = await handleAppendMessage({ params: { sessionId }, json: async () => ({
      role: 'assistant', content: 'The archived order finished.', turnId: wakes[0].turnId,
    }) }, { authenticatedHost: { hostId: 'dsh' }, store });
    assert.equal(receipt.status, 201);
    const { batches } = await store.getWatchBatchSet(sessionId);
    assert.equal(batches.find((batch) => batch.batchId === watched.jsonBody.batch.batchId).status, 'completed');
    await recordChiefProjectTurn(store, await store.getSession(sessionId), source);
  });
  await t.test('Owner deny and confirm rules remain hard gates on Project work orders', async () => {
    await store.saveSuperMasterPolicy('owner', { actionRules: { stop_task: 'deny', append_task: 'confirm' } });
    const stop = await call('sessionWorkOrdersStop', { method: 'POST', workOrderId: 'wo_one' });
    assert.equal(stop.status, 403);
    assert.equal(stop.jsonBody.code, 'SUPER_MASTER_POLICY_DENIED');
    const append = await call('sessionWorkOrdersAppend', { method: 'POST', workOrderId: 'wo_one', body: { content: 'Add details' } });
    assert.equal(append.status, 409);
    assert.equal(append.jsonBody.code, 'SUPER_MASTER_POLICY_CONFIRM_REQUIRED');
  });
  for (const name of ['superMasterPullRequests', 'superMasterGithubAuth', 'superMasterBoundedAsk', 'sessionPeerReferencesRead', 'watchBatchCollection']) {
    await deny(call(name, { method: name === 'superMasterBoundedAsk' ? 'POST' : 'GET', headers: hostHeaders('copilot') }));
  }
});

test('Project Lead queues and replays a proven tool-free worker restart once on each adapter', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const store = await fixture(t, ownerMembers);
  for (const hostId of ['dsh', 'copilot']) {
    const { projectId } = (await handleProjects(req('POST', 'owner', { ...input, slug: `restart-${hostId}` }))).jsonBody.project;
    const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId }, projectId))).jsonBody;
    const prompt = 'Check the release checklist';
    const response = await handleSubmitTurn({ ...req('POST', 'owner', { prompt }), params: { sessionId } });
    assert.equal(response.status, 202);
    const turnId = response.jsonBody.turnId;
    const interrupt = (id, hadToolExecution) => handleAppendMessage({
      params: { sessionId }, json: async () => ({
        messageId: `m_interrupted_${id}`, role: 'assistant', status: 'interrupted', turnId: id,
        content: 'Preserved partial reply',
        interruption: { reason: 'worker_restart', interruptedTurnId: id, recoverable: true, hadToolExecution },
      }),
    }, { authenticatedHost: { hostId }, store });
    assert.equal((await interrupt(turnId, false)).status, 201);
    assert.equal((await interrupt(turnId, false)).status, 201);
    const [retry, ...duplicates] = (await store.getSession(sessionId)).queuedTurns;
    assert.equal(retry?.retryOfTurnId, turnId);
    assert.equal(retry.autoRetryCount, 1);
    assert.deepEqual(duplicates, []);
    assert.equal((await store.getMessage(sessionId, `m_interrupted_${turnId}`)).recoveryMeta.reason, 'worker_restart_auto_retry');

    await recoverHostQueues(store, hostId);
    assert.deepEqual(await store.listPendingTurns(hostId), []);
    t.mock.timers.tick(Date.parse(retry.notBeforeAt) - Date.now());
    await recoverHostQueues(store, hostId);
    const [replay] = await store.listPendingTurns(hostId);
    assert.equal(replay.turnId, `t_${retry.id}`);
    assert.match(replay.envelope.payload.prompt, new RegExp(prompt));
    assert.equal((await interrupt(replay.turnId, false)).status, 201);
    assert.equal((await store.getSession(sessionId)).queuedTurns.length, 0, 'restart replay cannot replay itself');
    const withTools = await handleSubmitTurn({ ...req('POST', 'owner', { prompt }), params: { sessionId } });
    assert.equal((await interrupt(withTools.jsonBody.turnId, true)).status, 201);
    assert.equal((await store.getSession(sessionId)).queuedTurns.length, 0, 'possible side effects must never be replayed');
  }
});

test('Project Lead sibling failure cannot clear or replace another turn’s queue pause', async (t) => {
  const store = await fixture(t, ownerMembers);
  const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
  const hostId = 'copilot';
  const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId }, projectId))).jsonBody;
  const submit = (body) => handleSubmitTurn({ ...req('POST', 'owner', body), params: { sessionId } });
  const first = await submit({ prompt: 'First task' });
  const sibling = await submit({ prompt: 'Other task' });
  assert.equal(first.status, 202);
  assert.equal(sibling.status, 202);
  assert.equal((await submit({ prompt: 'Wait in queue', clientItemId: 'wait', deliveryMode: 'queue' })).status, 202);
  const fail = (response, failurePhase, zeroSideEffect) => handleAppendMessage({
    params: { sessionId }, json: async () => ({
      role: 'system', status: 'failed', turnId: response.jsonBody.turnId, content: 'Interrupted', failurePhase, zeroSideEffect,
    }),
  }, { authenticatedHost: { hostId }, store });
  assert.equal((await fail(first, 'mid_turn', false)).status, 201);
  const paused = await store.getSession(sessionId);
  assert.equal(paused.queuePaused.interruptedTurnId, first.jsonBody.turnId);
  assert.equal((await fail(sibling, 'pre_start', true)).status, 201);
  const after = await store.getSession(sessionId);
  assert.deepEqual(after.queuePaused, paused.queuePaused);
  assert.deepEqual(after.queuedTurns, paused.queuedTurns);
});

for (const action of ['live lease', 'clear queue', 'host failover']) {
  test(`Project Lead accepted input survives expired preparation: ${action}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const store = await fixture(t, ownerMembers);
    const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
    const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId))).jsonBody;
    const put = store.putQueueOutbox.bind(store);
    let original, winner, during, cleared;
    t.mock.method(store, 'putQueueOutbox', async (id, outboxId, fields) => {
      const packet = await put(id, outboxId, fields);
      if (!fields.envelopes?.length) return packet;
      if (original) {
        winner = packet;
        return packet;
      }
      original = packet;
      const { queueDispatch: claim } = await store.getSession(sessionId);
      t.mock.timers.tick(Date.parse(claim.leaseExpiresAt) - Date.now() + 1);
      await store.upsertHost({ ...await store.getHost('copilot') });
      if (action === 'host failover') {
        await store.upsertHost({ ...await store.getHost('dsh'), status: 'offline' });
        await recoverHostQueues(store, 'dsh');
      } else {
        await store.upsertHost({ ...await store.getHost('dsh') });
        await store.updateSession(sessionId, { superMasterLease: { token: 'another-owner', expiresAt: Date.now() + 60000 } });
        if (action === 'clear queue') {
          await store.updateSession(sessionId, { queuedTurns: [{ id: 'q_wait', prompt: 'Wait', createdBy: 'owner' }] });
          cleared = await handleSessionQueue({ ...req('DELETE', 'owner', {}), params: { sessionId } });
        } else {
          await recoverHostQueues(store, 'dsh');
        }
        during = { claim, current: await store.getSession(sessionId), pending: await store.listPendingTurns('dsh') };
      }
      return packet;
    });
    const prompt = 'Take over this accepted input exactly once';
    const response = await handleSubmitTurn({ ...req('POST', 'owner', { prompt, model: 'dsh-only' }), params: { sessionId } });
    if (during) {
      if (cleared) {
        assert.equal(cleared.status, 200);
        assert.deepEqual(during.current.queuedTurns, []);
      }
      assert.deepEqual(during.current.queueDispatch, during.claim);
      assert.deepEqual(during.pending, []);
      await store.updateSession(sessionId, { superMasterLease: null });
      await recoverHostQueues(store, 'dsh');
    }
    assert.equal(response.status, 202);
    const hostId = action === 'host failover' ? 'copilot' : 'dsh';
    await recoverHostQueues(store, hostId);
    assert.ok(winner, 'heartbeat prepares a fresh packet rather than reusing the expired owner’s packet');
    assert.notEqual(winner.outboxId, original.outboxId);
    const [pending, ...duplicates] = await store.listPendingTurns(hostId);
    assert.equal(pending.turnId, response.jsonBody.turnId);
    assert.equal(pending.envelope.payload.sourceMessageId, response.jsonBody.message.messageId);
    assert.equal(pending.envelope.payload.runnerEpoch, action === 'host failover' ? 2 : 1);
    assert.equal(pending.envelope.payload.model || '', action === 'host failover' ? '' : 'dsh-only');
    assert.deepEqual(duplicates, []);
    assert.deepEqual(await store.listPendingTurns(hostId === 'dsh' ? 'copilot' : 'dsh'), []);
    const session = await store.getSession(sessionId);
    assert.equal(session.hostId, hostId);
    assert.equal(session.queueDispatch, null);
    assert.deepEqual((await store.listMessages(sessionId, 20)).filter((m) => m.role === 'user').map((m) => m.content), [prompt]);
  });
}

test('Project Lead immediate and Steer receipts report actual realtime delivery, not outbox preparation', async (t) => {
  const store = await fixture(t, ownerMembers);
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const envelope = JSON.parse(init.body);
    if (envelope.type === 'turn.start') sent.push(envelope);
    const ok = envelope.type !== 'turn.start' || envelope.payload.deliveryMode !== 'steer';
    return { ok, status: ok ? 200 : 503, text: async () => '' };
  });
  const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
  const hostId = 'copilot';
  const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId }, projectId))).jsonBody;
  const submit = (body) => handleSubmitTurn({ ...req('POST', 'owner', body), params: { sessionId } });
  const first = await submit({ prompt: 'Start Project Lead' });
  const steer = await submit({ prompt: 'Continue', deliveryMode: 'steer', clientItemId: 'steer-fallback' });
  assert.equal(first.status, 202);
  assert.equal(steer.status, 202);
  assert.equal(first.jsonBody.realtimeDispatched, true);
  assert.equal(steer.jsonBody.realtimeDispatched, false);
  assert.deepEqual(sent.map((env) => env.turnId), [first.jsonBody.turnId, steer.jsonBody.turnId]);
  assert.ok(await store.getPendingTurn(hostId, steer.jsonBody.turnId), 'failed realtime still has durable polling delivery');
});

test('Project Lead retires both turn registrations when an undelivered packet is abandoned', async (t) => {
  const store = await fixture(t, ownerMembers);
  const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
  const hostId = 'dsh';
  const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId }, projectId))).jsonBody;
  const get = store.getQueueOutbox.bind(store);
  t.mock.method(store, 'getQueueOutbox', (id, outboxId) => outboxId.startsWith('ob_') ? null : get(id, outboxId));
  const response = await handleSubmitTurn({ ...req('POST', 'owner', { prompt: 'Accept without realtime' }), params: { sessionId } });
  assert.equal(response.status, 202);
  const { turnId } = response.jsonBody;
  const retained = await store.getSession(sessionId);
  assert.ok(retained.queueActiveTurns[turnId]);
  assert.ok(retained.superMasterActiveTurns[turnId]);
  await flushSessionOutbox(store, sessionId);
  const abandoned = await store.getSession(sessionId);
  assert.match(abandoned.queueError, /abandoned after 2 attempts/);
  assert.deepEqual(abandoned.queueOutbox, []);
  assert.deepEqual(abandoned.queueActiveTurns, {});
  assert.deepEqual(abandoned.superMasterActiveTurns, {});
  assert.deepEqual(await store.listPendingTurns(hostId), []);
});

test('Project Lead replays a zero-effect native rejection once without duplicating user input', async (t) => {
  const store = await fixture(t, ownerMembers);
  const project = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
  const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId: 'copilot' }, project.projectId))).jsonBody;
  await store.appendMessage(sessionId, { role: 'user', content: 'Keep launch checklist' });
  const response = await handleSubmitTurn({
    ...req('POST', 'owner', { prompt: 'Check launch status', reasoningEffort: 'high' }), params: { sessionId },
  });
  const first = response.jsonBody.turnId;
  const reject = (turnId) => handleAppendMessage({ params: { sessionId }, json: async () => ({
    turnId, role: 'system', status: 'failed', failurePhase: 'native_context', zeroSideEffect: true,
  }) }, { authenticatedHost: { hostId: 'copilot' }, store });
  const receipt = await reject(first);
  assert.equal(receipt.jsonBody.nativeContextReplayed, true, JSON.stringify(receipt.jsonBody));
  assert.equal((await reject(first)).jsonBody.nativeContextReplayed, true);
  const checkpoint = (await store.listMessages(sessionId, 20)).find((m) =>
    m.compactMeta?.reason === 'native_checkpoint_recovery');
  assert.equal(checkpoint.compactMeta.runnerEpoch, 2);
  assert.match(checkpoint.content, /已临时重建执行会话.*可开启新阶段/);
  assert.equal((await store.getSession(sessionId)).nextSessionId, undefined);
  assert.equal(await store.getPendingTurn('copilot', first), null);
  const [replay] = await store.listPendingTurns('copilot');
  assert.notEqual(replay.turnId, first);
  assert.equal(replay.envelope.payload.runnerEpoch, 2);
  assert.equal(replay.envelope.payload.reasoningEffort, 'high');
  assert.match(replay.envelope.payload.prompt, /Keep launch checklist/);
  assert.equal((await reject(replay.turnId)).jsonBody.nativeContextReplayed, undefined);
  assert.equal((await store.listMessages(sessionId, 20)).filter((m) => m.content === 'Check launch status').length, 1);
});

test('Project Lead persists successful and failed Copilot native compaction', async (t) => {
  const store = await fixture(t, ownerMembers);
  const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
  const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId: 'copilot' }, projectId))).jsonBody;
  for (const nativeContext of [true, false]) {
    const turn = await handleSubmitTurn({ ...req('POST', 'owner', { prompt: 'Check launch status' }), params: { sessionId } });
    assert.equal(turn.status, 202);
    const nativeCompaction = nativeContext
      ? { count: 1, preCompactionTokens: 120000, postCompactionTokens: 38000, tokensRemoved: 82000 }
      : { failedCount: 1 };
    const receipt = await handleAppendMessage({ params: { sessionId }, json: async () => ({
      turnId: turn.jsonBody.turnId, content: 'Reply', nativeContext, externalSessionId: 'sdk-lead', nativeCompaction,
      ...(!nativeContext ? { role: 'system', status: 'failed', failurePhase: 'mid_turn' } : {}),
    }) }, { authenticatedHost: { hostId: 'copilot' }, store });
    assert.equal(receipt.status, 201);
    const notice = (await store.listMessages(sessionId, 20)).filter((m) => m.compactMeta?.native).at(-1);
    assert.match(notice?.content || '', nativeContext ? /Copilot 已原生压缩上下文/ : /Copilot 原生压缩未成功/);
    assert.deepEqual(notice.compactMeta, { runnerEpoch: 1, reason: 'native_sdk_compaction', native: true,
      ...nativeCompaction, ...(!nativeContext ? { failed: true } : {}) });
    if (!nativeContext) {
      const { phaseChange } = receipt.jsonBody;
      assert.equal(phaseChange?.reason, 'native_checkpoint_recovery');
      assert.equal((await store.getProject('owner', projectId)).coordinatorSessionId, phaseChange.sessionId);
      assert.equal((await store.getSession(sessionId)).nextSessionId, phaseChange.sessionId);
      const resumed = await handleSubmitTurn({ ...req('POST', 'owner', { prompt: 'Continue on the new phase' }), params: { sessionId } });
      assert.equal(resumed.status, 202);
      assert.equal(resumed.jsonBody.message.sessionId, phaseChange.sessionId);
      assert.equal(resumed.jsonBody.session.projectId, projectId);
    }
  }
});

test('DSH Project Lead uses the Hub phase threshold without a native compaction event', async (t) => {
  const store = await fixture(t, ownerMembers);
  const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
  const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId))).jsonBody;
  await store.appendMessage(sessionId, { role: 'user', content: 'Keep the launch goal.' });
  await store.appendMessage(sessionId, { role: 'assistant', content: 'x'.repeat(80 * 1024) });
  const response = await handleSubmitTurn({ ...req('POST', 'owner', { prompt: 'Continue launch' }), params: { sessionId } });
  assert.equal(response.status, 202);
  const nextId = response.jsonBody.message.sessionId;
  assert.notEqual(nextId, sessionId);
  assert.equal(response.jsonBody.phaseChange.reason, 'legacy_pressure');
  const [delivery] = await store.listPendingTurns('dsh');
  assert.equal(delivery.sessionId, nextId);
  assert.match(delivery.envelope.payload.prompt, /Keep the launch goal/);
  assert.ok(!(await store.listMessages(sessionId, 20)).some((message) => message.compactMeta));
});

test('Project Lead switches matching hosts, fails over, then hands off to a private phase', async (t) => {
  const store = await fixture(t, ownerMembers);
  const { projectId } = (await handleProjects(req('POST', 'owner', { ...input, defaultHostId: 'dsh' }))).jsonBody.project;
  const open = (body = {}) => handleProjectCoordinator(req('POST', 'owner', body, projectId));
  const { sessionId } = (await open()).jsonBody;
  await store.appendMessage(sessionId, { role: 'user', content: 'Keep the platform milestone' });
  const prefer = await handleProject(req('PATCH', 'owner', { defaultHostId: 'copilot' }, projectId));
  assert.equal(prefer.status, 200);
  assert.equal(prefer.jsonBody.session.sessionId, sessionId);
  assert.equal(prefer.jsonBody.session.hostId, 'copilot');
  const switched = await open({ hostId: 'dsh' });
  assert.equal(switched.status, 200);
  assert.equal(switched.jsonBody.sessionId, sessionId);
  assert.equal((await store.getSession(sessionId)).hostId, 'dsh');
  assert.equal((await store.getProject('owner', projectId)).defaultHostId, 'copilot');
  assert.equal((await open({ hostId: 'copilot' })).status, 200);
  await store.upsertHost({ ...await store.getHost('copilot'), status: 'offline' });
  assert.equal((await open()).status, 200);
  assert.equal((await store.getSession(sessionId)).hostId, 'dsh');
  const next = await open({ action: 'rollover', fromSessionId: sessionId });
  assert.equal(next.status, 201);
  assert.equal(next.jsonBody.session.previousSessionId, sessionId);
  assert.equal(next.jsonBody.previousSession.archivedAt?.length > 0, true);
  assert.match(next.jsonBody.session.compactCheckpoint.goalsAndPreferences, /platform milestone/);
  const foreign = (await handleProjects(req('POST', 'owner', { ...input, slug: 'other' }))).jsonBody.project;
  const other = await handleProjectCoordinator(req('POST', 'owner', { action: 'rollover', fromSessionId: sessionId }, foreign.projectId));
  assert.equal(other.status, 409);
  const foreignLead = (await handleProjectCoordinator(req('POST', 'owner', {}, foreign.projectId))).jsonBody.sessionId;
  for (const [source, workOrderId] of [[sessionId, 'archived-order'], [foreignLead, 'same-repo-other-project']]) {
    await store.createWorkOrder(source, { workOrderId, title: workOrderId, projectRepo: 'acme/platform', status: 'running' });
  }
  const ledger = await handleSuperMasterWorkOrders({
    ...req('GET', 'owner'), url: `http://localhost/api/super-master/work-orders?projectId=${projectId}`,
  });
  assert.equal(ledger.status, 200);
  assert.deepEqual(ledger.jsonBody.workOrders.map(({ workOrderId }) => workOrderId), ['archived-order']);
  const listArchived = await routes.get('sessionWorkOrdersList').handler({
    ...req('GET', 'owner'), params: { sessionId }, url: 'http://localhost/?compact=true',
  });
  assert.equal(listArchived.status, 200, JSON.stringify(listArchived.jsonBody));
  assert.deepEqual(listArchived.jsonBody.workOrders.map(({ workOrderId }) => workOrderId), ['archived-order']);
  assert.notEqual(next.jsonBody.session.sessionId, sessionId);
  const send = (target) => handleSubmitTurn({ ...req('POST', 'owner', { prompt: 'New phase prompt' }), params: { sessionId: target } });
  assert.equal((await send(sessionId)).status, 409);
  const result = await send(next.jsonBody.sessionId);
  assert.equal(result.status, 202);
  const command = (await store.getPendingTurn('dsh', result.jsonBody.turnId)).envelope;
  assert.match(command.payload.prompt, /platform milestone/);
});

test('Project Lead explicit, automatic, and PATCH recovery replace stale placement and only incompatible models', async (t) => {
  const store = await fixture(t, ownerMembers);
  const { projectId } = (await handleProjects(req('POST', 'owner', { ...input, defaultHostId: 'dsh' }))).jsonBody.project;
  const open = (body) => handleProjectCoordinator(req('POST', 'owner', body, projectId));
  const patch = (body) => handleProject(req('PATCH', 'owner', body, projectId));
  const { sessionId } = (await open({})).jsonBody;
  const dsh = await store.getHost('dsh');
  await store.upsertHost({ ...await store.getHost('copilot'), models: ['shared-model'] });
  const reasoning = { revision: 3, value: { mode: 'adaptive' } };
  await store.updateSession(sessionId, {
    preferredModel: 'shared-model',
    chatPreferences: { reasoning, model: { revision: 4, value: { mode: 'pinned', id: 'dsh-model' } } },
  });
  await store.upsertHost({ ...dsh, workspaceTree: [] });
  const explicit = await open({ action: 'switchHost', fromSessionId: sessionId, hostId: 'copilot' });
  assert.equal(explicit.status, 200);
  assert.equal(explicit.jsonBody.session.hostId, 'copilot');
  assert.equal(explicit.jsonBody.session.agentType, 'copilot');
  assert.equal(explicit.jsonBody.session.preferredModel, 'shared-model');
  assert.deepEqual(explicit.jsonBody.session.chatPreferences, { reasoning, model: { revision: 5, value: null } });
  assert.equal((await open({ action: 'switchHost', hostId: 'dsh' })).jsonBody.code, 'PROJECT_NO_HOST');
  await store.upsertHost(dsh);
  await open({ hostId: 'dsh' });
  await store.upsertHost({ ...dsh, workspaceTree: [] });
  const healed = await patch({ description: 'Heal an existing bad binding without changing the saved preference' });
  assert.equal(healed.status, 200);
  assert.equal(healed.jsonBody.session.hostId, 'copilot');
  assert.equal(healed.jsonBody.project.defaultHostId, 'dsh');
  await store.upsertHost(dsh);
  await open({ hostId: 'dsh' });
  const automatic = await patch({ defaultHostId: '' });
  assert.equal(automatic.status, 200);
  assert.equal(automatic.jsonBody.session.hostId, 'copilot', 'clearing a preference reselects even a healthy current binding');
  await open({ hostId: 'dsh' });
  assert.equal((await open({ action: 'switchHost', hostId: '' })).jsonBody.session.hostId, 'copilot');
  const hosts = await routes.get('projectHosts').handler(req('GET', 'owner', null, projectId));
  assert.equal(hosts.jsonBody.currentHost.eligible, true);
  assert.ok(hosts.jsonBody.matchingHosts.every((host) => host.primaryMatch));
});

for (const kind of ['memory', 'azure']) {
  test(`${kind}: Project metadata and local-edit policy save without a matching host`, async (t) => {
    const store = await fixture(t, ownerMembers, kind);
    const { projectId } = (await handleProjects(req('POST', 'owner', { ...input, defaultHostId: 'dsh' }))).jsonBody.project;
    const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', {}, projectId))).jsonBody;
    await store.upsertHost({ ...await store.getHost('dsh'), workspaceTree: [] });
    await store.upsertHost({ ...await store.getHost('copilot'), status: 'offline' });
    const patch = (body) => handleProject(req('PATCH', 'owner', body, projectId));
    const metadata = { description: 'Owner can edit while offline', leadLocalEditPolicy: 'allow_local_edit' };
    const saved = await patch(metadata);
    assert.equal(saved.status, 200);
    assert.equal(saved.jsonBody.placementWarning.code, 'PROJECT_NO_HOST');
    assert.equal(saved.jsonBody.project.description, metadata.description);
    assert.equal((await store.getProject('owner', projectId)).leadLocalEditPolicy, metadata.leadLocalEditPolicy);
    for (const defaultHostId of ['copilot', '']) {
      const rejected = await patch({ defaultHostId, description: 'Do not partially save an invalid host selection' });
      assert.equal(rejected.status, 409);
      assert.equal(rejected.jsonBody.code, 'PROJECT_NO_HOST');
      assert.equal((await store.getProject('owner', projectId)).description, metadata.description);
      assert.equal((await store.getSession(sessionId)).hostId, 'dsh');
    }
  });

  test(`${kind}: a rejected Project write never moves the Lead or advances its queue and runner epochs`, async (t) => {
    const store = await fixture(t, ownerMembers, kind);
    const { projectId } = (await handleProjects(req('POST', 'owner', { ...input, defaultHostId: 'dsh' }))).jsonBody.project;
    await handleProjects(req('POST', 'owner', { ...input, slug: 'already-used' }));
    const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', {}, projectId))).jsonBody;
    await store.updateSession(sessionId, { preferredModel: 'old-model',
      queuedTurns: [{ id: 'q_model', prompt: 'Keep me', model: 'old-model', createdBy: 'owner' }] });
    const before = await store.getSession(sessionId);
    const rejected = await handleProject(req('PATCH', 'owner', { slug: 'already-used', defaultHostId: 'copilot' }, projectId));
    assert.equal(rejected.jsonBody.code, 'PROJECT_SLUG_EXISTS');
    const saveProject = store.saveProject.bind(store);
    t.mock.method(store, 'saveProject', async (ownerId, project, options) => {
      await saveProject(ownerId, { ...options.expected, description: 'Concurrent edit' }, options);
      return saveProject(ownerId, project, options);
    });
    const conflict = await handleProject(req('PATCH', 'owner', { defaultHostId: 'copilot' }, projectId));
    assert.equal(conflict.jsonBody.code, 'PROJECT_CHANGED');
    assert.equal((await store.getProject('owner', projectId)).description, 'Concurrent edit');
    const after = await store.getSession(sessionId);
    for (const field of ['hostId', 'runnerEpoch', 'queueVersion', 'preferredModel', 'queuedTurns']) {
      assert.deepEqual(after[field], before[field], field);
    }
    assert.equal((await store.getProject('owner', projectId)).defaultHostId, 'dsh');
  });
}

for (const action of ['switchHost', 'change preference', 'repair stale host']) {
  test(`Project Lead ${action} publishes and drains only compatible queued inputs after placement`, async (t) => {
    const store = await fixture(t, ownerMembers, action === 'switchHost' ? 'azure' : 'memory');
    const { projectId } = (await handleProjects(req('POST', 'owner', { ...input, defaultHostId: 'dsh' }))).jsonBody.project;
    const open = (body) => handleProjectCoordinator(req('POST', 'owner', body, projectId));
    const { sessionId } = (await open({})).jsonBody;
    await store.upsertHost({ ...await store.getHost('copilot'), models: ['shared-model'] });
    await store.updateSession(sessionId, { queuedTurns: [
      { id: 'q_unavailable', prompt: 'Run the first input', model: 'old-model', createdBy: 'owner' },
      { id: 'q_shared', prompt: 'Keep the compatible model', model: 'shared-model', createdBy: 'owner' },
    ] });
    if (action === 'repair stale host') await store.upsertHost({ ...await store.getHost('dsh'), workspaceTree: [] });
    process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
    const events = [];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const event = JSON.parse(init.body);
      events.push(event);
      if (action === 'change preference' && event.type === 'session.queue.updated' && events.length === 1) {
        return { ok: false, status: 503, text: async () => 'PubSub unavailable' };
      }
      return { ok: true, status: 202 };
    });
    const result = action === 'switchHost' ? await open({ action, fromSessionId: sessionId, hostId: 'copilot' })
      : await handleProject(req('PATCH', 'owner', action === 'change preference'
        ? { defaultHostId: 'copilot' } : { name: 'Updated Platform' }, projectId));
    assert.equal(result.status, 200);
    assert.equal(result.jsonBody.session.hostId, 'copilot');
    assert.deepEqual((await store.listPendingTurns('copilot')).map(({ turnId }) => turnId), ['t_q_unavailable']);
    assert.deepEqual(await store.listPendingTurns('dsh'), []);
    assert.deepEqual(result.jsonBody.queue.queuedTurns.map(({ model }) => model), ['shared-model']);
    assert.deepEqual(result.jsonBody.queue.queuedTurns, (await store.getSession(sessionId)).queuedTurns);
    const queueEvents = events.filter((event) => event.type === 'session.queue.updated' && event.sessionId === sessionId);
    assert.deepEqual(queueEvents[0].payload.queuedTurns.map(({ model }) => model), ['', 'shared-model']);
    assert.ok(queueEvents.some(({ payload }) => payload.queueVersion === result.jsonBody.queue.queueVersion));
    assert.ok(!events.find(({ type }) => type === 'turn.start').payload.model);
  });
}

test('Project Lead host switch leaves a paused queue fenced and clears its incompatible model', async (t) => {
  const store = await fixture(t, ownerMembers);
  const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
  const open = (body) => handleProjectCoordinator(req('POST', 'owner', body, projectId));
  const { sessionId } = (await open({ hostId: 'dsh' })).jsonBody;
  const queuePaused = { interruptedTurnId: 'interrupted', pausedAt: new Date().toISOString() };
  await store.updateSession(sessionId, {
    queuePaused, queuedTurns: [{ id: 'keep', prompt: 'Do not dispatch yet', model: 'old-model', createdBy: 'owner' }],
  });
  const moved = await open({ action: 'switchHost', fromSessionId: sessionId, hostId: 'copilot' });
  assert.equal(moved.status, 200);
  assert.equal(moved.jsonBody.session.hostId, 'copilot');
  assert.deepEqual(moved.jsonBody.queue.queuePaused, queuePaused);
  assert.equal(moved.jsonBody.queue.queuedTurns[0].model, '');
  assert.deepEqual(await store.listPendingTurns('copilot'), []);
});

for (const missing of ['workspace', 'online status']) {
  test(`Project Lead rollover routes around a host missing ${missing}`, async (t) => {
    const store = await fixture(t, ownerMembers);
    const { projectId } = (await handleProjects(req('POST', 'owner', { ...input, defaultHostId: 'dsh' }))).jsonBody.project;
    const open = (body) => handleProjectCoordinator(req('POST', 'owner', body, projectId));
    const { sessionId } = (await open({})).jsonBody;
    await store.updateSession(sessionId, {
      preferredModel: 'dsh-model', chatPreferences: { model: { revision: 2, value: { mode: 'pinned', id: 'dsh-model' } } },
    });
    await store.upsertHost({ ...await store.getHost('dsh'), ...(missing === 'workspace' ? { workspaceTree: [] } : { status: 'offline' }) });
    const next = await open({ action: 'rollover', fromSessionId: sessionId });
    assert.equal(next.status, 201);
    assert.equal(next.jsonBody.session.hostId, 'copilot');
    assert.equal(next.jsonBody.session.workspacePath, '/workspace/platform');
    assert.ok(!next.jsonBody.session.preferredModel);
    assert.deepEqual(next.jsonBody.session.chatPreferences.model, { revision: 3, value: null });
    assert.equal(next.jsonBody.previousSession.hostId, 'dsh');
  });
}

for (const carryQueue of [true, false]) {
  test(`Project Lead reset fences running turns, ${carryQueue ? 'carries' : 'drops'} the pending queue, and lists only readable phases`, async (t) => {
    const store = await fixture(t, ownerMembers, carryQueue ? 'azure' : 'memory');
    const { projectId } = (await handleProjects(req('POST', 'owner', { ...input, defaultHostId: 'dsh' }))).jsonBody.project;
    const open = (body) => handleProjectCoordinator(req('POST', 'owner', body, projectId));
    const { sessionId } = (await open({})).jsonBody;
    const running = await handleSubmitTurn({ ...req('POST', 'owner', { prompt: 'Remember this active phase' }), params: { sessionId } });
    assert.equal(running.status, 202);
    const turnId = running.jsonBody.turnId;
    const pending = await store.getPendingTurn('dsh', turnId);
    assert.ok(pending);
    await store.updateSession(sessionId, { queuedTurns: [{ id: 'q_previous', prompt: 'Next task', model: 'old-model',
      clientItemId: 'queued-input', createdBy: 'owner' }] });
    await store.upsertHost({ ...await store.getHost('dsh'), workspaceTree: [] });
    process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
    const events = [];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      events.push(JSON.parse(init.body));
      return { ok: true, status: 202 };
    });
    const body = { action: 'reset', fromSessionId: sessionId, carryQueue };
    assert.equal((await open({ ...body, carryQueue: 'false' })).status, 400);
    await withSuperMasterLease(store, sessionId, async () => assert.equal((await open(body)).status, 409));
    const result = await open(body);
    assert.equal(result.status, 201);
    const { session, previousSession, message } = result.jsonBody;
    assert.equal(session.hostId, 'copilot');
    assert.equal(session.previousSessionId, sessionId);
    assert.match(session.compactCheckpoint.goalsAndPreferences, /Remember this active phase/);
    assert.equal(previousSession.nextSessionId, session.sessionId);
    assert.ok(previousSession.archivedAt);
    assert.deepEqual(previousSession.queueActiveTurns, {});
    assert.deepEqual(previousSession.queuedTurns, []);
    assert.equal(await store.getPendingTurn('dsh', turnId), null);
    assert.deepEqual(await filterQueuePendingTurns(store, [pending], { forHostPoll: true }), []);
    assert.equal(message.resetMeta.carriedQueueCount, Number(carryQueue));
    assert.deepEqual(result.jsonBody.queue.queuedTurns, []);
    assert.equal(result.jsonBody.previousQueue.sessionId, sessionId);
    assert.deepEqual(result.jsonBody.previousQueue.queuedTurns, []);
    const snapshots = events.filter(({ type }) => type === 'session.queue.updated');
    assert.ok(snapshots.some(({ sessionId: id, payload }) => id === sessionId && !payload.queuedTurns.length));
    const newSnapshot = snapshots.find(({ sessionId: id }) => id === session.sessionId);
    assert.equal(newSnapshot.payload.queuedTurns.length, Number(carryQueue));
    const delivered = await store.listPendingTurns('copilot');
    assert.equal(delivered.length, Number(carryQueue));
    if (carryQueue) {
      const [item] = newSnapshot.payload.queuedTurns;
      assert.equal(item.prompt, 'Next task');
      assert.equal(item.sessionId, session.sessionId);
      assert.notEqual(item.id, 'q_previous');
      assert.equal(item.model, '');
      assert.equal(delivered[0].turnId, `t_${item.id}`);
      assert.equal(delivered[0].sessionId, session.sessionId);
      assert.match(delivered[0].envelope.payload.prompt, /Next task/);
    }
    assert.equal((await open(body)).status, 409);

    for (const [id, patch] of [['hidden', { hidden: true, archivedAt: now }], ['unlinked', {}],
      ['foreign', { archivedAt: now, projectRepo: 'acme/foreign' }]]) {
      await store.createSession({ sessionId: id, projectId, memberId: 'owner', hostId: 'dsh',
        sessionRole: PROJECT_COORDINATOR_ROLE, projectRepo: 'acme/platform' });
      await store.updateSession(id, patch);
    }
    const phases = routes.get('projectPhases').handler;
    assert.equal((await phases(req('GET', null, null, projectId))).status, 401);
    const history = (await phases(req('GET', 'owner', null, projectId))).jsonBody.phases;
    assert.deepEqual(history.map(({ sessionId, current }) => [sessionId, current]), [[session.sessionId, true], [sessionId, false]]);
    assert.ok(history.every((phase) => !Object.hasOwn(phase, 'compactCheckpoint')));
  });
}

test('a failed Project Lead successor write can resume the same reset without losing the queue', async (t) => {
  const store = await fixture(t, ownerMembers);
  const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
  const open = (body) => handleProjectCoordinator(req('POST', 'owner', body, projectId));
  const { sessionId } = (await open({})).jsonBody;
  await store.updateSession(sessionId, { queuedTurns: [{ id: 'q_previous', prompt: 'Keep this input', createdBy: 'owner' }] });
  const create = store.createSession.bind(store);
  const write = t.mock.method(store, 'createSession', async (fields) => {
    await create(fields);
    throw new Error('Lost successor acknowledgement');
  });
  const reset = { action: 'reset', fromSessionId: sessionId, carryQueue: true };
  await assert.rejects(() => open(reset), /Lost successor acknowledgement/);
  write.mock.restore();
  const previous = await store.getSession(sessionId);
  assert.ok(previous.rolloverTargetId);
  assert.deepEqual(previous.queuedTurns, []);
  const retry = await open({ ...reset, carryQueue: false });
  assert.equal(retry.status, 201);
  assert.equal(retry.jsonBody.sessionId, previous.rolloverTargetId);
  const [delivered, ...duplicates] = await store.listPendingTurns(retry.jsonBody.session.hostId);
  assert.match(delivered.envelope.payload.prompt, /Keep this input/);
  assert.deepEqual(duplicates, []);
});

test('opening a project replaces an archived coordinator without removing its history', async (t) => {
  const store = await fixture(t, [{ memberId: 'owner', role: 'owner', githubLogin: 'example-owner' }]);
  const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
  const open = () => handleProjectCoordinator(req('POST', 'owner', {}, projectId));
  const first = (await open()).jsonBody.sessionId;
  await store.updateSession(first, { archivedAt: now, hidden: true });
  const next = await open();
  assert.equal(next.status, 200);
  assert.notEqual(next.jsonBody.sessionId, first);
  assert.equal((await open()).jsonBody.sessionId, next.jsonBody.sessionId);
  assert.equal((await store.getSession(first)).archivedAt, now);
});

for (const kind of ['memory', 'azure']) {
  test(`${kind}: reloading the Project Lead successor through the messages API restores its phase link`, async (t) => {
    const store = await fixture(t, ownerMembers, kind);
    const project = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
    const open = (body) => handleProjectCoordinator(req('POST', 'owner', body, project.projectId));
    const { sessionId: previousSessionId } = (await open({ hostId: 'dsh' })).jsonBody;
    await store.appendMessage(previousSessionId, { role: 'user', content: 'Previous Project Lead phase transcript' });
    const rolledOver = await open({ action: 'rollover', fromSessionId: previousSessionId });
    assert.equal(rolledOver.status, 201, JSON.stringify(rolledOver.jsonBody));
    const { sessionId } = rolledOver.jsonBody;
    const reload = (id) => handleListMessages({
      ...req('GET', 'owner'), params: { sessionId: id }, url: `http://localhost/api/sessions/${id}/messages?limit=60`,
    });
    const successor = await reload(sessionId);
    assert.equal(successor.status, 200);
    const phaseNotice = successor.jsonBody.messages.find((message) => message.messageId === `m_phase_${sessionId}`);
    assert.equal(phaseNotice?.role, 'system');
    assert.deepEqual(phaseNotice.resetMeta, { previousSessionId });
    const previous = await reload(phaseNotice.resetMeta.previousSessionId);
    assert.equal(previous.status, 200);
    assert.equal(previous.jsonBody.session.projectId, project.projectId);
    assert.ok(previous.jsonBody.session.archivedAt);
    assert.equal(previous.jsonBody.messages[0].content, 'Previous Project Lead phase transcript');
  });
}

test('Project Lead list, directory, and lifecycle stay in the owner ledger for GitHub and ADO', async (t) => {
  const store = await fixture(t, [...ownerMembers, { memberId: 'other', role: 'owner' }, { memberId: 'guest', role: 'family' }]);
  const ado = 'dev.azure.com/acme/evaluations/sydney';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ dsh: 'fixture-dsh', copilot: 'fixture-copilot' });
  process.env.HUB_GITHUB_PREMERGE_READ_REPO = 'acme/platform';
  for (const [hostId, adapterType] of [['dsh', 'dsh'], ['copilot', 'copilot-cli'], ['other', 'dsh']]) {
    await store.saveAgentNode({ agentId: hostId, adapterType, enabled: true });
  }
  const works = (workspaceId, repo, canCreatePr) => ({
    workspaceId, path: `/private/${workspaceId}`, sessions: [{ sessionId: 'private-chat' }],
    git: { repo, pushHealth: 'ok', canGitPush: true, canCreatePr },
  });
  await store.upsertHost({ hostId: 'dsh', adapterType: 'dsh', workspaceTree: [works('repo', 'acme/platform', true)] });
  await store.upsertHost({
    hostId: 'copilot', adapterType: 'copilot-cli', version: '99.0.0',
    controlPlane: { toolchains: { node: '22.1', git: '2.50', unrelated: 'private' }, unifiedPremerge: true, unifiedPremergeContractVersion: 1 },
    workspaceTree: [works('gh', 'acme/platform', true), works('ado', ado, false), works('unrelated', 'secret/other', true)],
  });
  await store.upsertHost({ hostId: 'other', workspaceTree: [works('elsewhere', 'secret/other', true)] });
  const { jsonBody: { project: { projectId } } } = await handleProjects(req('POST', 'owner', { ...input, additionalRepos: [ado] }));
  const { jsonBody: { project: { projectId: otherProjectId } } } = await handleProjects(req('POST', 'owner', { ...input, slug: 'other' }));
  const { jsonBody: { sessionId } } = await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId));
  const { jsonBody: { sessionId: otherRoomId } } = await handleProjectCoordinator(req('POST', 'owner', { hostId: 'copilot' }, otherProjectId));
  const human = await store.appendMessage(sessionId, { role: 'user', senderType: 'member', senderId: 'owner', content: 'Implement the task' });
  const hostHeaders = { 'x-hub-host-id': 'dsh', 'x-hub-host-token': 'fixture-dsh' };
  const caller = { projectCoordinatorSessionId: sessionId, sourceMessageId: human.messageId };
  const request = (method, body, { roomId = sessionId, workOrderId, headers = hostHeaders, id = projectId, query = {} } = {}) => ({
    method, headers, params: { sessionId: roomId, workOrderId, projectId: id },
    url: `http://localhost/?${new URLSearchParams({ ...caller, ...query })}`,
    json: async () => ({ ...caller, ...body }),
  });
  const route = (name) => routes.get(name).handler;
  const dispatch = route('sessionWorkOrdersCreate');
  const read = route('sessionWorkOrdersGet');
  const followup = route('sessionWorkOrdersFollowupUpsert');
  const task = { prompt: 'Implement the requested behavior', targetHostId: 'copilot', acceptanceCriteria: ['Focused tests pass'] };
  const foreign = await dispatch(request('POST', task, { roomId: otherRoomId }));
  assert.equal(foreign.status, 403);
  assert.equal((await dispatch(request('POST', { ...task, roomId: otherRoomId }))).status, 403);
  const outOfScope = await dispatch(request('POST', { ...task, projectRepo: 'acme/unauthorized' }));
  assert.equal(outOfScope.status, 403);
  assert.equal(outOfScope.jsonBody.code, 'PROJECT_REPO_OUT_OF_SCOPE');
  assert.equal((await dispatch(request('POST', { ...task, dependsOn: [{ kind: 'terminal', roomId: otherRoomId, workOrderId: 'wo_other' }] }))).status, 403);
  assert.equal((await dispatch(request('POST', { ...task, explicitApproval: true }))).status, 403);
  const github = await dispatch(request('POST', task));
  assert.equal(github.status, 201, JSON.stringify(github.jsonBody));
  const githubOrder = github.jsonBody.workOrder;
  assert.equal(githubOrder.configSnapshot.projectRepo.repo, 'acme/platform');
  assert.equal(githubOrder.verificationStrategy, 'hub_unified_premerge');
  const azure = await dispatch(request('POST', { ...task, targetHostId: '', candidateHostIds: ['copilot'], projectRepo: ado,
    conflictPaths: ['src/task.js'], wakeOnTerminal: true, followup: { precondition: { kind: 'terminal' }, nextGoal: 'Review the delivery' } }));
  assert.equal(azure.status, 201, JSON.stringify(azure.jsonBody));
  const azureOrder = azure.jsonBody.workOrder;
  assert.equal(azureOrder.roomId, sessionId);
  assert.equal(azureOrder.projectId, projectId);
  assert.equal(azureOrder.configSnapshot.projectRepo.repo, ado);
  assert.equal(azureOrder.verificationStrategy, 'hub_unified_premerge');
  assert.equal(azureOrder.configSnapshot.nodes.copilot.workspaceId, 'ado');
  assert.equal(azureOrder.followupHook.wakeOnTerminal, true);
  assert.equal(azureOrder.followupHook.projectRepo, ado);
  const key = { workOrderId: azureOrder.workOrderId };
  assert.equal((await read(request('GET', {}, key))).status, 200);
  assert.equal((await read(request('GET', {}, { ...key, roomId: otherRoomId }))).status, 403);
  const list = (roomId) => route('sessionWorkOrdersList')(request('GET', {}, { roomId, query: { compact: 'true' } }));
  const foreignList = await list(otherRoomId);
  assert.equal(foreignList.status, 403);
  assert.equal(foreignList.jsonBody.code, 'PROJECT_COORDINATOR_SCOPE_DENIED');
  const ownList = await list(sessionId);
  assert.equal(ownList.status, 200, JSON.stringify(ownList.jsonBody));
  assert.deepEqual(ownList.jsonBody.workOrders.map(({ workOrderId }) => workOrderId).sort(),
    [azureOrder.workOrderId, githubOrder.workOrderId].sort());
  assert.equal((await followup(request('POST', { action: 'dispose', disposition: 'dispatched_successor',
    successorWorkOrder: { roomId: otherRoomId, workOrderId: 'wo_other' } }, key))).status, 403);
  const registered = await followup(request('POST', { nextGoal: 'Check results', precondition: { kind: 'terminal' } },
    { workOrderId: githubOrder.workOrderId }));
  assert.equal(registered.status, 201, JSON.stringify(registered.jsonBody));
  const appended = await route('sessionWorkOrdersAppend')(request('POST', { content: 'Also update the README' }, key));
  assert.equal(appended.status, 200, JSON.stringify(appended.jsonBody));
  assert.equal(appended.jsonBody.append.status, 'queued');
  const directory = await handleProjectDirectory(request('GET'));
  assert.equal(directory.status, 200);
  assert.equal(directory.headers['Cache-Control'], 'no-store');
  assert.deepEqual(directory.jsonBody.additionalRepos, [ado]);
  assert.deepEqual(directory.jsonBody.hosts.flatMap((host) => host.workspaces.map((ws) => ws.workspaceId)), ['gh', 'ado', 'repo']);
  assert.deepEqual(directory.jsonBody.hosts[0].controlPlane.toolchains, { node: '22.1', git: '2.50' });
  assert.deepEqual(directory.jsonBody.workOrders.map((order) => order.workOrderId).sort(), [azureOrder.workOrderId, githubOrder.workOrderId].sort());
  assert.doesNotMatch(JSON.stringify(directory.jsonBody), /unrelated|private-chat|\/private|secret\/other|Implement the requested/);
  assert.equal((await handleProjectDirectory(request('GET', {}, { id: otherProjectId }))).status, 403);
  assert.equal((await handleProjectDirectory(request('GET', {}, { headers: { 'x-hub-host-id': 'copilot', 'x-hub-host-token': 'fixture-copilot' } }))).status, 403);
  assert.equal((await handleProjectDirectory(req('GET', 'guest', {}, projectId))).status, 403);
  assert.equal((await handleProjectDirectory(req('GET', 'other', {}, projectId))).status, 404);
  const broadcasts = [];
  const send = async (event) => { broadcasts.push(event); };
  const notify = async () => notifyProjectFollowup(store, await store.getWorkOrder(sessionId, githubOrder.workOrderId), send);
  assert.equal((await notify()).followupHook.status, 'registered');
  await store.mutateWorkOrder(sessionId, githubOrder.workOrderId, () => ({ patch: { status: 'completed', verificationStatus: 'verified' } }));
  const receipt = (await notify()).followupHook;
  assert.equal(receipt.status, 'received');
  assert.equal(receipt.receivedMessageId, receipt.wakeMessageId);
  assert.equal((await notify()).followupHook.receivedMessageId, receipt.receivedMessageId);
  assert.equal(broadcasts.length, 1);
  assert.equal((await route('sessionWorkOrdersStop')(request('POST', {}, key))).status, 200);
  await handleProject(req('PATCH', 'owner', { archived: true }, projectId));
  assert.equal((await handleProjectDirectory(request('GET'))).status, 403);
  assert.equal((await dispatch(request('POST', task))).status, 403);
});

test('pinned Project ADO writes require a matching push-ready workspace at enqueue and dequeue', async (t) => {
  const store = await fixture(t, ownerMembers);
  const ado = 'dev.azure.com/acme/evaluations/sydney';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ dsh: 'fixture-dsh' });
  await store.saveAgentNode({ agentId: 'copilot', adapterType: 'copilot-cli', enabled: true });
  const workspace = (git) => ({
    workspaceId: 'ado', path: '/workspace/ado', git: { repo: ado, canCreatePr: false, ...git },
  });
  const heartbeat = (workspaceTree) => store.upsertHost({ hostId: 'copilot', adapterType: 'copilot-cli', workspaceTree });
  const healthy = workspace({ pushHealth: 'ok', canGitPush: true });
  const unknown = workspace({});
  const { projectId } = (await handleProjects(req('POST', 'owner', { ...input, additionalRepos: [ado] }))).jsonBody.project;
  const { jsonBody: { sessionId } } = await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId));
  const { messageId } = await store.appendMessage(sessionId, { role: 'user', senderId: 'owner', senderType: 'member', content: 'Dispatch' });
  await store.createWorkOrder(sessionId, {
    workOrderId: 'wo_prerequisite', projectId, status: 'running', createdBy: { memberId: 'owner' },
    configSnapshot: { projectRepo: { repo: ado } }, conflictPaths: ['src/change.js'],
  });
  const create = (overrides) => routes.get('sessionWorkOrdersCreate').handler({
    method: 'POST', url: 'http://localhost/', params: { sessionId },
    headers: { 'x-hub-host-id': 'dsh', 'x-hub-host-token': 'fixture-dsh' },
    json: async () => ({
      projectCoordinatorSessionId: sessionId, sourceMessageId: messageId, targetHostId: 'copilot', projectRepo: ado,
      prompt: 'Implement Project change', acceptanceCriteria: ['Focused tests pass'], ...overrides,
    }),
  });
  await t.test('enqueue rejects either missing or unverified workspace before reserving an order', async () => {
    for (const [tree, code] of [
      [[], 'NO_MATCHING_WORKSPACE'],
      [[unknown], 'TARGET_WORKSPACE_PUSH_UNVERIFIED'],
    ]) {
      await heartbeat(tree);
      for (const dependency of [{ dependsOn: ['wo_prerequisite'] }, { conflictPaths: ['src/change.js'] }]) {
        const result = await create(dependency);
        assert.equal(result.jsonBody.code, code, JSON.stringify(result.jsonBody));
        assert.equal(result.status, 409);
      }
    }
    assert.deepEqual((await store.listWorkOrders(sessionId)).map((order) => order.workOrderId), ['wo_prerequisite']);
  });
  await t.test('dequeue waits for fresh push readiness without blocking readonly work', async () => {
    await heartbeat([healthy]);
    const result = await create({ dependsOn: ['wo_prerequisite'], prompt: 'Write after verification' });
    assert.equal(result.status, 201, JSON.stringify(result.jsonBody));
    assert.equal(result.jsonBody.queuedBlocked, true);
    const id = result.jsonBody.workOrder.workOrderId;
    await heartbeat([unknown]);
    const readOnly = await create({ dependsOn: ['wo_prerequisite'], executionMode: 'readonly', prompt: 'Inspect the change' });
    assert.equal(readOnly.status, 201, JSON.stringify(readOnly.jsonBody));
    assert.equal(readOnly.jsonBody.queuedBlocked, true);
    await store.mutateWorkOrder(sessionId, 'wo_prerequisite', () => ({
      patch: { status: 'completed', verificationStatus: 'verified' },
    }));
    const promote = (orderId) => promoteQueuedBlockedWorkOrder(store, sessionId, orderId);
    for (const tree of [[], [unknown]]) {
      await heartbeat(tree);
      assert.equal((await promote(id)).state, 'no_healthy_host');
      assert.equal((await store.getWorkOrder(sessionId, id)).status, 'queued_blocked');
      assert.equal((await store.listPendingTurns('copilot')).length, 0);
    }
    assert.equal((await promote(readOnly.jsonBody.workOrder.workOrderId)).state, 'dispatched');
    await heartbeat([healthy]);
    assert.equal((await promote(id)).state, 'dispatched');
    assert.equal((await store.getWorkOrder(sessionId, id)).configSnapshot.nodes.copilot.workspaceId, 'ado');
  });
});

test('links an eligible existing session but refuses Super Master, shared, and already bound sessions', async (t) => {
  const store = await fixture(t, [{ memberId: 'owner', role: 'owner', githubLogin: 'example-owner' }]);
  const projectId = (await handleProjects(req('POST', 'owner', input))).jsonBody.project.projectId;
  const session = await store.createSession({ memberId: 'owner', hostId: 'dsh', workspaceId: 'repo', workspacePath: '/workspace/platform' });
  const sm = await store.createSession({ memberId: 'owner', hostId: 'dsh', isSuperMaster: true });
  assert.equal((await handleProjectCoordinator(req('POST', 'owner', { sessionId: sm.sessionId }, projectId))).status, 409);
  await store.updateSession(session.sessionId, { shared: true });
  const link = () => handleProjectCoordinator(req('POST', 'owner', { sessionId: session.sessionId }, projectId));
  assert.equal((await link()).status, 409);
  for (const busy of [{ isBusy: true }, { queueActiveTurns: { turn: { turnId: 'turn' } } }, { queueOutbox: [{ turnId: 'turn' }] }]) {
    await store.updateSession(session.sessionId, { shared: false, isBusy: false, queueActiveTurns: {}, queueOutbox: [], ...busy });
    assert.equal((await link()).jsonBody.code, 'PROJECT_SESSION_UNAVAILABLE');
    assert.equal((await store.getProject('owner', projectId)).coordinatorSessionId, '');
  }
  await store.updateSession(session.sessionId, { queueOutbox: [] });
  assert.equal((await link()).jsonBody.sessionId, session.sessionId);
  const another = (await handleProjects(req('POST', 'owner', { ...input, slug: 'another' }))).jsonBody.project.projectId;
  assert.equal((await handleProjectCoordinator(req('POST', 'owner', { sessionId: session.sessionId }, another))).status, 409);
});

test('an in-flight coordinator reservation cannot be replaced before its session exists', async (t) => {
  const store = await fixture(t, [{ memberId: 'owner', role: 'owner', githubLogin: 'example-owner' }]);
  const projectId = (await handleProjects(req('POST', 'owner', input))).jsonBody.project.projectId;
  const alternate = await store.createSession({ memberId: 'owner', hostId: 'dsh', workspaceId: 'repo', workspacePath: '/workspace/platform' });
  const createSession = store.createSession.bind(store);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.mock.method(store, 'createSession', async (fields) => {
    started.resolve(fields.sessionId);
    await resume.promise;
    return createSession(fields);
  });
  const bind = (body) => handleProjectCoordinator(req('POST', 'owner', body, projectId));
  const creating = bind({ hostId: 'dsh' });
  try {
    const reservedId = await started.promise;
    assert.equal((await store.getProject('owner', projectId)).coordinatorSessionId, reservedId);
    const competing = await bind({ sessionId: alternate.sessionId });
    assert.equal(competing.status, 409);
    assert.equal(competing.jsonBody.code, 'PROJECT_COORDINATOR_BOUND');
    assert.equal((await store.getSession(alternate.sessionId)).sessionRole, undefined);
  } finally {
    resume.resolve();
    await creating;
  }
  assert.equal((await creating).status, 200);
});

test('a failed creation releases only its reservation and preserves concurrent edits', async (t) => {
  const store = await fixture(t, [{ memberId: 'owner', role: 'owner', githubLogin: 'example-owner' }]);
  const projectId = (await handleProjects(req('POST', 'owner', input))).jsonBody.project.projectId;
  const alternate = await store.createSession({ memberId: 'owner', hostId: 'dsh', workspaceId: 'repo', workspacePath: '/workspace/platform' });
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const failure = new Error('Coordinator storage failure');
  t.mock.method(store, 'createSession', async () => {
    started.resolve();
    await resume.promise;
    throw failure;
  });
  const bind = (body) => handleProjectCoordinator(req('POST', 'owner', body, projectId));
  const failed = assert.rejects(bind({ hostId: 'dsh' }), (error) => error === failure);
  try {
    await started.promise;
    assert.equal((await bind({ sessionId: alternate.sessionId })).jsonBody.code, 'PROJECT_COORDINATOR_BOUND');
    const saveProject = store.saveProject.bind(store);
    let injected = false;
    t.mock.method(store, 'saveProject', async (ownerId, project, options) => {
      if (!injected && !project.coordinatorSessionId) {
        injected = true;
        const edit = await handleProject(req('PATCH', ownerId, { description: 'Concurrent edit' }, projectId));
        assert.equal(edit.status, 200);
      }
      return saveProject(ownerId, project, options);
    });
  } finally {
    resume.resolve();
    await failed;
  }
  const latest = await store.getProject('owner', projectId);
  assert.equal(latest.coordinatorSessionId, '');
  assert.equal(latest.description, 'Concurrent edit');
  assert.equal((await bind({ sessionId: alternate.sessionId })).jsonBody.sessionId, alternate.sessionId);
});

for (const kind of ['memory', 'azure']) {
  test(`${kind}: binding rolls back when the candidate disappears or becomes unavailable after reservation`, async (t) => {
    const store = await fixture(t, ownerMembers, kind);
    const projectId = (await handleProjects(req('POST', 'owner', input))).jsonBody.project.projectId;
    const removed = await directSession(store);
    const shared = await directSession(store);
    const alternate = await directSession(store);
    const mutateSession = store.mutateSession.bind(store);
    const bind = (body) => handleProjectCoordinator(req('POST', 'owner', body, projectId));
    t.mock.method(store, 'mutateSession', async (id, mutator) => {
      if (id === removed.sessionId) {
        return mutateSession(id, async (current) => {
          const outcome = await mutator(current);
          await store.deleteSession(id);
          return outcome;
        });
      }
      if (id === shared.sessionId) await mutateSession(id, () => ({ patch: { shared: true } }));
      return mutateSession(id, mutator);
    });
    for (const session of [removed, shared]) {
      assert.equal((await bind({ sessionId: session.sessionId })).jsonBody.code, 'PROJECT_SESSION_UNAVAILABLE');
      assert.equal((await store.getProject('owner', projectId)).coordinatorSessionId, '');
    }
    assert.equal(await store.getSession(removed.sessionId), null);
    t.mock.method(store, 'createSession', async () => null);
    assert.equal((await bind({ hostId: 'dsh' })).jsonBody.code, 'PROJECT_SESSION_UNAVAILABLE');
    assert.equal((await store.getProject('owner', projectId)).coordinatorSessionId, '');
    assert.equal((await bind({ sessionId: alternate.sessionId })).jsonBody.sessionId, alternate.sessionId);
  });
}

test('a lost creation acknowledgement preserves the committed coordinator and permits later recreation', async (t) => {
  const store = await fixture(t, [{ memberId: 'owner', role: 'owner', githubLogin: 'example-owner' }]);
  const projectId = (await handleProjects(req('POST', 'owner', input))).jsonBody.project.projectId;
  const createSession = store.createSession.bind(store);
  const failure = new Error('Coordinator acknowledgement lost');
  const mock = t.mock.method(store, 'createSession', async (fields) => {
    await createSession(fields);
    throw failure;
  });
  const bind = () => handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId));
  await assert.rejects(bind(), (error) => error === failure);
  const { coordinatorSessionId } = await store.getProject('owner', projectId);
  assert.ok(coordinatorSessionId);
  assert.equal((await bind()).jsonBody.sessionId, coordinatorSessionId);
  mock.mock.restore();
  await store.deleteSession(coordinatorSessionId);
  assert.equal((await bind()).jsonBody.sessionId, coordinatorSessionId);
  assert.equal((await store.getSession(coordinatorSessionId)).sessionRole, PROJECT_COORDINATOR_ROLE);
});

test('coordinator skips a signed-out default without moving an explicit host request', async (t) => {
  const store = await fixture(t, [{ memberId: 'owner', role: 'owner', githubLogin: 'example-owner' }]);
  const projectId = (await handleProjects(req('POST', 'owner', { ...input, defaultHostId: 'copilot' }))).jsonBody.project.projectId;
  await store.upsertHost({ hostId: 'copilot', copilotAuthStatus: 'signed_out' });
  const bind = (body) => handleProjectCoordinator(req('POST', 'owner', body, projectId));
  assert.equal((await bind({ hostId: 'copilot' })).jsonBody.code, 'PROJECT_NO_HOST');
  const result = await bind({});
  assert.equal(result.status, 200);
  assert.equal((await store.getSession(result.jsonBody.sessionId)).hostId, 'dsh');
});

test('concurrent opens on different hosts cannot act on the same pending reservation', async (t) => {
  const store = await fixture(t, [{ memberId: 'owner', role: 'owner', githubLogin: 'example-owner' }]);
  const projectId = (await handleProjects(req('POST', 'owner', input))).jsonBody.project.projectId;
  const createSession = store.createSession.bind(store);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.mock.method(store, 'createSession', async (fields) => {
    if (fields.hostId === 'copilot') {
      started.resolve();
      await resume.promise;
    }
    return createSession(fields);
  });
  const bind = (hostId) => handleProjectCoordinator(req('POST', 'owner', { hostId }, projectId));
  const creating = bind('copilot');
  try {
    await started.promise;
    const competing = await bind('dsh');
    assert.equal(competing.status, 409);
    assert.equal(competing.jsonBody.code, 'PROJECT_COORDINATOR_BOUND');
  } finally {
    resume.resolve();
    await creating;
  }
  const result = await creating;
  assert.equal(result.status, 200);
  assert.equal((await store.getSession(result.jsonBody.sessionId)).hostId, 'copilot');
});

test('duplicate opens converge when both try to reserve the same coordinator', async (t) => {
  const store = await fixture(t, [{ memberId: 'owner', role: 'owner', githubLogin: 'example-owner' }]);
  const projectId = (await handleProjects(req('POST', 'owner', input))).jsonBody.project.projectId;
  const saveProject = store.saveProject.bind(store);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let first = true;
  t.mock.method(store, 'saveProject', async (...args) => {
    if (first) {
      first = false;
      started.resolve();
      await resume.promise;
    }
    return saveProject(...args);
  });
  const bind = () => handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId));
  const slow = bind();
  let fast;
  try {
    await started.promise;
    fast = await bind();
  } finally {
    resume.resolve();
    await slow;
  }
  assert.equal(fast.status, 200);
  assert.equal((await slow).status, 200);
  assert.equal((await slow).jsonBody.sessionId, fast.jsonBody.sessionId);
  assert.equal((await store.listSessionsForMember('owner')).length, 1);
});

test('Patch A: Project Lead follow-up hooks (single & wakeOnTerminal batch) durably wake active project_coordinator with isolated tools', async (t) => {
  const store = await fixture(t, ownerMembers);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ dsh: 'fixture-dsh', copilot: 'fixture-copilot' });
  await store.saveAgentNode({ agentId: 'dsh', enabled: true, adapterType: 'dsh' });
  await store.upsertHost({
    hostId: 'dsh', adapterType: 'dsh', version: '99.0.0', capabilities: { scopedTools: true },
    workspaceTree: [{ workspaceId: 'repo', path: '/workspace/platform', git: { repo: 'acme/platform', pushHealth: 'ok', canCreatePr: true } }],
  });
  const { jsonBody: { project: { projectId } } } = await handleProjects(req('POST', 'owner', input));
  const { jsonBody: { project: { projectId: otherProjectId } } } = await handleProjects(req('POST', 'owner', {
    name: 'Other', slug: 'other', primaryRepo: 'acme/other', additionalRepos: [],
  }));
  const { jsonBody: { sessionId: roomId } } = await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId));
  const { registerWorkOrderFollowup } = require('../src/lib/workOrderFollowup');
  const nowTs = Date.now();

  // 1. Single follow-up wake (non-wakeOnTerminal)
  await store.createWorkOrder(roomId, {
    workOrderId: 'wo_fu_single', roomId, projectId, createdBy: { memberId: 'owner' },
    status: 'completed', verificationStatus: 'verified', verificationRunId: 'vr_1',
    targetHostIds: ['dsh'], configSnapshot: { projectRepo: { repo: 'acme/platform' } },
    dispatchedBySuperMasterSessionId: roomId,
  });
  const reg1 = await registerWorkOrderFollowup(store, roomId, 'wo_fu_single', {
    ownerMemberId: 'owner', ownerSuperMasterSessionId: roomId, nextGoal: 'Inspect verified result', nowMs: nowTs,
  });
  assert.equal(reg1.ok, true);
  const woken = await reconcileFollowup(store, reg1.workOrder, nowTs);
  assert.equal(woken.followupHook.status, 'enqueued');
  assert.equal(woken.followupHook.wakeSessionId, roomId);
  const pendingSingle = await store.getPendingTurn('dsh', woken.followupHook.wakeTurnId);
  assert.ok(pendingSingle, 'single Project follow-up wake must be enqueued in pendingTurns');
  assert.equal(pendingSingle.envelope.payload.isSuperMaster, undefined);
  assert.equal(pendingSingle.envelope.payload.sessionRole, PROJECT_COORDINATOR_ROLE);
  assert.equal(pendingSingle.envelope.payload.turnProfile, 'project_coordinator_background');
  assert.equal(pendingSingle.envelope.payload.projectId, projectId);
  assert.equal(pendingSingle.envelope.payload.localEditPolicy, 'orchestrate_only');
  assert.match(pendingSingle.envelope.payload.superMasterSystemPrompt, /Project Lead orchestration policy/);
  assert.equal((await filterQueuePendingTurns(store, [pendingSingle], { forHostPoll: true })).length, 1);

  // While active, woken Project Lead can call get_project_directory and dispose its bound follow-up, but is denied on foreign project.
  const hostHeaders = { 'x-hub-host-id': 'dsh', 'x-hub-host-token': 'fixture-dsh' };
  const wakeCaller = { projectCoordinatorSessionId: roomId, sourceMessageId: woken.followupHook.wakeMessageId };
  const dirOwn = await handleProjectDirectory({
    method: 'GET', headers: hostHeaders, params: { projectId },
    query: new URLSearchParams(wakeCaller), url: `http://localhost/?${new URLSearchParams(wakeCaller)}`,
  });
  assert.equal(dirOwn.status, 200);
  const dirForeign = await handleProjectDirectory({
    method: 'GET', headers: hostHeaders, params: { projectId: otherProjectId },
    query: new URLSearchParams(wakeCaller), url: `http://localhost/?${new URLSearchParams(wakeCaller)}`,
  });
  assert.equal(dirForeign.status, 403);
  const disposeRes = await routes.get('sessionWorkOrdersFollowupUpsert').handler({
    method: 'POST', headers: hostHeaders, params: { sessionId: roomId, workOrderId: 'wo_fu_single' },
    query: new URLSearchParams(wakeCaller), url: `http://localhost/?${new URLSearchParams(wakeCaller)}`,
    json: async () => ({ ...wakeCaller, action: 'dispose', disposition: 'completed', note: 'Verified' }),
  });
  assert.equal(disposeRes.status, 200, JSON.stringify(disposeRes.jsonBody));
  assert.equal(disposeRes.jsonBody.followup.status, 'disposed');

  // Clear active turn so batch wake can flush cleanly.
  await store.updateSession(roomId, { superMasterActiveTurns: {}, queueActiveTurns: {} });

  // 2. Coalesced wakeOnTerminal batch wake
  await store.createWorkOrder(roomId, {
    workOrderId: 'wo_fu_batch', roomId, projectId, createdBy: { memberId: 'owner' },
    status: 'completed', verificationStatus: 'verified', verificationRunId: 'vr_2',
    targetHostIds: ['dsh'], configSnapshot: { projectRepo: { repo: 'acme/platform' } },
    dispatchedBySuperMasterSessionId: roomId,
  });
  const reg2 = await registerWorkOrderFollowup(store, roomId, 'wo_fu_batch', {
    ownerMemberId: 'owner', ownerSuperMasterSessionId: roomId, nextGoal: 'Batch follow-up', wakeOnTerminal: true, nowMs: nowTs,
  });
  assert.equal(reg2.ok, true);
  const batchRes = await flushFollowupBatches(store, [reg2.workOrder], nowTs + 65_000);
  assert.equal(batchRes.dispatchedBatches, 1);
  assert.equal(batchRes.dispatchedItems, 1);
  const afterBatch = await store.getWorkOrder(roomId, 'wo_fu_batch');
  assert.equal(afterBatch.followupHook.status, 'enqueued');
  const pendingBatch = await store.getPendingTurn('dsh', afterBatch.followupHook.wakeTurnId);
  assert.ok(pendingBatch, 'batch Project follow-up wake must be enqueued in pendingTurns');
  assert.equal(pendingBatch.envelope.payload.isSuperMaster, undefined);
  assert.equal(pendingBatch.envelope.payload.sessionRole, PROJECT_COORDINATOR_ROLE);
  assert.equal(pendingBatch.envelope.payload.projectId, projectId);
  assert.equal((await filterQueuePendingTurns(store, [pendingBatch], { forHostPoll: true })).length, 1);
});

test('Patch A: Project Lead holds human FIFO behind a polled wake, including a ledger-only registration', async (t) => {
  const store = await fixture(t, ownerMembers);
  const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
  const hostId = 'dsh';
  const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId }, projectId))).jsonBody;
  const submit = (body) => handleSubmitTurn({ ...req('POST', 'owner', body), params: { sessionId } });
  await withSuperMasterLease(store, sessionId, async () => {
    const sent = await submit({ prompt: 'Human input', clientItemId: 'human-1' });
    assert.equal(sent.status, 202);
    assert.equal(sent.jsonBody.queued, true);
    assert.equal(await drainSessionQueue(store, sessionId), null);
  });
  const turnId = 't_followup_dependency_fixture';
  await store.updateSession(sessionId, {
    superMasterActiveTurns: { [turnId]: { hostId, startedAt: now, pollExposedAt: now, runnerEpoch: 1 } },
    queueActiveTurns: {},
  });
  const sent = await submit({ prompt: 'Human input', clientItemId: 'human-1' });
  assert.equal(sent.status, 202);
  assert.equal(sent.jsonBody.queued, true);
  assert.equal((await submit({ prompt: 'Human input', clientItemId: 'human-1' })).jsonBody.queued, true);
  assert.equal(await drainSessionQueue(store, sessionId), null);
  const pending = await store.getSession(sessionId);
  assert.equal(pending.queuedTurns.length, 1);
  assert.equal(pending.lastHumanActivityAt, pending.queuedTurns[0].createdAt);
  assert.deepEqual(await store.listPendingTurns(hostId), []);
  await store.updateSession(sessionId, { superMasterActiveTurns: {} });
  const drained = await drainSessionQueue(store, sessionId);
  assert.equal(drained.jsonBody.turnId, `t_${pending.queuedTurns[0].id}`);
});

test('Patch A: Project Lead background failure does not enter human recovery', async (t) => {
  const store = await fixture(t, ownerMembers);
  const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
  const hostId = 'copilot';
  const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId }, projectId))).jsonBody;
  const started = Date.now();
  const direct = await handleSubmitTurn({ ...req('POST', 'owner', { prompt: 'First input' }), params: { sessionId } });
  assert.equal(direct.status, 202);
  const turnId = 't_followup_watch_fixture';
  const listMessages = t.mock.method(store, 'listMessages');
  // The host receipt handler already retired the background registration before queue settlement.
  await settleSessionQueue(store, sessionId, [turnId], hostId, {
    receipt: { turnId, role: 'system', status: 'failed', failurePhase: 'pre_start', zeroSideEffect: true },
  });
  assert.equal(listMessages.mock.calls.some(({ arguments: args }) => args[1] === 500), false);
  const session = await store.getSession(sessionId);
  assert.ok(!session.queuePaused);
  assert.ok(Date.parse(session.lastHumanActivityAt) >= started);
});

test('Patch A: dependency stall wake targets active Project Lead and never falls back to Chief', async (t) => {
  const store = await fixture(t, ownerMembers);
  await store.saveAgentNode({ agentId: 'dsh', enabled: true, adapterType: 'dsh' });
  const { jsonBody: { project: { projectId } } } = await handleProjects(req('POST', 'owner', input));
  const { jsonBody: { sessionId: roomId } } = await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId));
  const chief = await store.createSession({ sessionId: 'chief_sm', memberId: 'owner', hostId: 'dsh', isSuperMaster: true, kind: 'direct' });
  const stalled = await store.createWorkOrder(roomId, {
    workOrderId: 'wo_dep_stalled', roomId, projectId, createdBy: { memberId: 'owner' },
    status: 'queued_blocked', targetHostIds: ['dsh'],
    configSnapshot: { projectRepo: { repo: 'acme/platform' } },
    dependencyState: { stalled: true, stallEpisodeId: 'ep_1', stalledAt: new Date().toISOString(), stallReason: 'upstream_failed' },
  });
  const budget = { writes: 0, claims: 0, enqueues: 0, wrote() { this.writes += 1; }, claimed() { this.claims += 1; }, enqueued() { this.enqueues += 1; } };
  await recordDependencyStallWake(store, stalled, ownerMembers[0], chief, Date.now(), budget);
  assert.equal(budget.enqueues, 1);
  const updated = await store.getWorkOrder(roomId, 'wo_dep_stalled');
  const notice = updated.closureNotices.dependency_upstream_stalled;
  assert.equal(notice.sessionId, roomId, 'must wake Project Lead, never Chief fallback');
  const pending = await store.getPendingTurn('dsh', notice.turnId);
  assert.ok(pending);
  assert.equal(pending.sessionId, roomId);
  assert.equal(pending.envelope.payload.isSuperMaster, undefined);
  assert.equal(pending.envelope.payload.sessionRole, PROJECT_COORDINATOR_ROLE);
  assert.equal(pending.envelope.payload.turnProfile, 'project_coordinator_background');
  assert.equal(pending.envelope.payload.projectId, projectId);
  assert.equal((await filterQueuePendingTurns(store, [pending], { forHostPoll: true })).length, 1);
});

test('Patch A: automatic timeout recovery and Lead Triage rerouting stay strictly inside Project repo/host boundaries', async (t) => {
  const store = await fixture(t, ownerMembers);
  await store.saveAgentNode({ agentId: 'dsh', enabled: true, adapterType: 'dsh' });
  await store.saveAgentNode({ agentId: 'copilot', enabled: true, adapterType: 'copilot-cli' });
  await store.saveAgentNode({ agentId: 'foreign-host', enabled: true, adapterType: 'copilot-cli' });
  await store.upsertHost({
    hostId: 'dsh', adapterType: 'dsh',
    workspaceTree: [{ workspaceId: 'repo', path: '/workspace/platform', git: { repo: 'acme/platform', pushHealth: 'ok', canGitPush: true, canCreatePr: true } }],
  });
  await store.upsertHost({
    hostId: 'copilot', adapterType: 'copilot-cli',
    controlPlane: { sdkAvailable: true, toolchains: { node: '22.1', git: '2.50', gh: '2.60' }, canCreatePr: true },
    workspaceTree: [{ workspaceId: 'repo-c', path: '/workspace/platform', git: { repo: 'acme/platform', pushHealth: 'ok', canGitPush: true, canCreatePr: true } }],
  });
  await store.upsertHost({
    hostId: 'foreign-host', adapterType: 'copilot-cli',
    controlPlane: { sdkAvailable: true, toolchains: { node: '22.1', git: '2.50', gh: '2.60' }, canCreatePr: true },
    workspaceTree: [{ workspaceId: 'foreign', path: '/workspace/foreign', git: { repo: 'acme/foreign', pushHealth: 'ok', canGitPush: true, canCreatePr: true } }],
  });
  const { jsonBody: { project: { projectId } } } = await handleProjects(req('POST', 'owner', input));
  const { jsonBody: { sessionId: roomId } } = await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId));
  const timedOut = await store.createWorkOrder(roomId, {
    workOrderId: 'wo_proj_timeout', roomId, projectId, createdBy: { memberId: 'owner' },
    title: 'Timeout recovery target', prompt: 'Implement feature safely',
    status: 'failed', error: 'SDK timeout after 2400000ms',
    targetHostIds: ['dsh'], nodes: { dsh: { status: 'failed', error: 'SDK timeout after 2400000ms', workspacePath: '/workspace/platform' } },
    configSnapshot: {
      projectRepo: { repo: 'acme/platform' }, executionMode: 'autopilot', taskType: 'implementation',
      nodes: { dsh: { workspaceId: 'repo', workspacePath: '/workspace/platform' } },
    },
    acceptanceCriteria: ['Tests pass'],
    dispatchedBySuperMasterSessionId: roomId,
  });
  const res = await triggerSuperMasterWorkOrderVerification(store, roomId, timedOut);
  assert.equal(res.handled, true, JSON.stringify(res));
  assert.ok(res.replacement, 'Project timeout order must auto-recover via replacement order');
  assert.equal(res.replacement.projectId, projectId);
  assert.equal(res.replacement.roomId, roomId);
  assert.equal(res.replacement.targetHostIds[0], 'copilot', 'must pick Project-matching healthy host, never foreign-host');
  assert.equal(res.replacement.configSnapshot.projectRepo.repo, 'acme/platform');
  assert.equal((await store.getWorkOrder(roomId, 'wo_proj_timeout')).verificationStatus, 'superseded');
});

test('Patch A: WatchBatch sweep wakes active Project Lead on L3 blocker and completion, with direct Owner and 403 cross-project isolation', async (t) => {
  const store = await fixture(t, ownerMembers);
  await store.saveAgentNode({ agentId: 'dsh', enabled: true, adapterType: 'dsh' });
  const { jsonBody: { project: { projectId } } } = await handleProjects(req('POST', 'owner', input));
  const { jsonBody: { sessionId: oldPhase } } = await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId));
  const chief = await store.createSession({ sessionId: 'chief_room', memberId: 'owner', hostId: 'dsh', isSuperMaster: true, kind: 'direct' });
  await store.createWorkOrder(chief.sessionId, {
    workOrderId: 'wo_chief', roomId: chief.sessionId, createdBy: { memberId: 'owner' },
    status: 'running', targetHostIds: ['dsh'], configSnapshot: { projectRepo: { repo: 'acme/platform' } },
  });
  await store.createWorkOrder(oldPhase, {
    workOrderId: 'wo_watch_1', projectId, createdBy: { memberId: 'owner' },
    status: 'running', targetHostIds: ['dsh'], configSnapshot: { projectRepo: { repo: 'acme/platform' } },
  });
  const rolled = await handleProjectCoordinator(req('POST', 'owner', { action: 'rollover', fromSessionId: oldPhase }, projectId));
  assert.equal(rolled.status, 201);
  const roomId = rolled.jsonBody.sessionId;
  const { handleWatchBatches } = require('../src/functions/watchBatches');
  const wbReq = (method, body = {}, batchId = '') => ({
    method, headers: req(method, 'owner').headers, params: { sessionId: roomId, batchId },
    query: new URLSearchParams(), url: 'http://localhost/', json: async () => body,
  });
  // Foreign non-project room is hard-denied with 403 PROJECT_COORDINATOR_SCOPE_DENIED.
  const denied = await handleWatchBatches(wbReq('POST', {
    title: 'Cross-scope watch', targetState: 'terminal', items: [{ roomId: chief.sessionId, workOrderId: 'wo_chief' }],
  }));
  assert.equal(denied.status, 403);
  assert.equal(denied.jsonBody.code, 'PROJECT_COORDINATOR_SCOPE_DENIED');

  // Owner direct CRUD on Project Lead WatchBatch
  const created = await handleWatchBatches(wbReq('POST', {
    title: 'Project sweep watch', targetState: 'verified', items: [{ roomId: oldPhase, workOrderId: 'wo_watch_1' }],
  }));
  assert.equal(created.status, 201);
  const { batchId } = created.jsonBody.batch;
  assert.equal((await handleWatchBatches(wbReq('GET'))).jsonBody.batches.length, 1);
  assert.equal((await handleWatchBatches(wbReq('GET', {}, batchId))).status, 200);

  // Trigger L3 blocker -> sweepWatchBatches wakes active project_coordinator session!
  await store.mutateWorkOrder(oldPhase, 'wo_watch_1', () => ({
    patch: { status: 'blocked', verificationStatus: 'escalated', escalationTier: 'needs_human_decision', pendingHumanApproval: true },
  }));
  const dispatched = [];
  const sweep = () => sweepWatchBatches(store, {
    nowMs: Date.now(),
    loadNodeAndHostMaps: async () => ({ nodeMap: new Map([['dsh', await store.getAgentNode('dsh')]]) }),
    dispatch: async (s, hostId, envelope, options) => {
      assert.ok(await options.authorizeDispatch());
      await s.enqueuePendingTurn(hostId, envelope.turnId, envelope);
      assert.ok(await options.beforeSend());
      assert.ok(await options.authorizeTransport());
      dispatched.push(envelope);
    },
  });
  await sweep();
  assert.equal(dispatched.length, 1);
  const receipt = async (wake) => {
    assert.equal(wake.sessionId, roomId);
    assert.equal(wake.payload.sessionRole, PROJECT_COORDINATOR_ROLE);
    assert.equal(wake.payload.isSuperMaster, undefined);
    assert.equal(wake.payload.projectId, projectId);
    assert.equal(wake.payload.watchBatchReport, true);
    assert.equal(wake.payload.executionMode, 'no_tools');
    const pending = await store.getPendingTurn('dsh', wake.turnId);
    assert.equal((await filterQueuePendingTurns(store, [pending], { forHostPoll: true })).length, 1);
    const response = await handleAppendMessage({
      params: { sessionId: roomId }, json: async () => ({
        turnId: wake.turnId, runnerEpoch: wake.payload.runnerEpoch, participantId: wake.payload.participantId,
        role: 'assistant', content: 'WatchBatch report',
      }),
    }, { authenticatedHost: { hostId: 'dsh' }, store });
    assert.equal(response.status, 201, JSON.stringify(response.jsonBody));
  };
  await receipt(dispatched[0]);

  await store.mutateWorkOrder(oldPhase, 'wo_watch_1', () => ({
    patch: { status: 'completed', verificationStatus: 'verified', escalationTier: null, pendingHumanApproval: false },
  }));
  await sweep();
  assert.equal(dispatched.length, 2);
  await receipt(dispatched[1]);
  assert.equal((await handleWatchBatches(wbReq('GET', {}, batchId))).jsonBody.batch.status, 'completed');
});

for (const kind of ['memory', 'azure']) {
  test(`Patch A: ${kind} Project directory includes only owned in-flight orders across readable phases`, async (t) => {
    const store = await fixture(t, ownerMembers, kind);
    if (kind === 'azure') delete store.listWorkOrders; // Exercise the real table summary projection.
    const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
    const { sessionId: oldPhase } = (await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId))).jsonBody;
    const rolled = await handleProjectCoordinator(req('POST', 'owner', { action: 'rollover', fromSessionId: oldPhase }, projectId));
    assert.equal(rolled.status, 201);
    const activePhase = rolled.jsonBody.sessionId;
    const fork = 's_unbound_phase';
    await store.createSession({
      sessionId: fork, kind: 'direct', sessionRole: PROJECT_COORDINATOR_ROLE,
      projectId, projectRepo: { repo: 'acme/platform' }, memberId: 'owner', hostId: 'dsh',
    });
    const seed = async (roomId, workOrderId, patch = {}) => {
      const order = {
        roomId, workOrderId, projectId, createdBy: { memberId: 'owner' }, status: 'running',
        configSnapshot: { projectRepo: { repo: 'acme/docs' } }, updatedAt: now, ...patch,
      };
      if (kind === 'memory') return store.createWorkOrder(roomId, order);
      return store.sessionsTable.createEntity({
        partitionKey: `wo_${roomId}`, rowKey: workOrderId, listSummaryJson: JSON.stringify(buildWorkOrderListSummary(order)),
      });
    };
    await seed(activePhase, 'wo_active');
    await seed(oldPhase, 'wo_in_flight', { status: 'completed', verificationStatus: 'verifying' });
    await seed(oldPhase, 'wo_closed', { status: 'completed', verificationStatus: 'verified' });
    await seed(oldPhase, 'wo_foreign_project', { projectId: 'proj_other' });
    await seed(oldPhase, 'wo_foreign_repo', { configSnapshot: { projectRepo: { repo: 'other/repo' } } });
    await seed(oldPhase, 'wo_foreign_owner', { createdBy: { memberId: 'other' } });
    await seed(fork, 'wo_unbound');
    const response = await handleProjectDirectory(req('GET', 'owner', undefined, projectId));
    assert.equal(response.status, 200);
    assert.deepEqual(response.jsonBody.workOrders.map(({ workOrderId, roomId }) => [workOrderId, roomId]).sort(), [
      ['wo_active', activePhase], ['wo_in_flight', oldPhase],
    ]);
  });
}

test('Patch A: a queued archived Project order is frozen by sweep or scoped host claim, without dispatch', async (t) => {
  const store = await fixture(t, ownerMembers);
  await store.saveAgentNode({ agentId: 'dsh', enabled: true, adapterType: 'dsh' });
  const { projectId } = (await handleProjects(req('POST', 'owner', input))).jsonBody.project;
  const { sessionId } = (await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId))).jsonBody;
  const projectRepo = { repo: 'acme/platform' };
  for (const [workOrderId, ownerProjectId] of [['wo_sweep', projectId], ['wo_claim', projectId], ['wo_foreign', 'proj_other']]) {
    await store.createWorkOrder(sessionId, {
      workOrderId, projectId: ownerProjectId, createdBy: { memberId: 'owner' }, status: 'queued_blocked',
      configSnapshot: { projectRepo }, targetHostIds: ['dsh'],
      queuedDispatchSpec: { targetHostId: 'dsh', projectRepo },
    });
  }
  await store.createWorkOrder(sessionId, {
    workOrderId: 'wo_rollover_race', projectId, createdBy: { memberId: 'owner' }, status: 'queued_blocked',
    configSnapshot: { projectRepo, executionMode: 'readonly' }, targetHostIds: ['dsh'],
    queuedDispatchSpec: { targetHostId: 'dsh', projectRepo },
  });
  const createSession = store.createSession.bind(store);
  let preparedSessionId;
  t.mock.method(store, 'createSession', async (fields) => {
    const session = await createSession(fields);
    if (fields.workOrderId === 'wo_rollover_race') {
      preparedSessionId = session.sessionId;
      const rolled = await handleProjectCoordinator(req('POST', 'owner', { action: 'rollover', fromSessionId: sessionId }, projectId));
      assert.equal(rolled.status, 201);
    }
    return session;
  });
  for (const [id, options] of [['wo_rollover_race', {}], ['wo_sweep', {}], ['wo_claim', { claimHostId: 'dsh' }]]) {
    const result = await promoteQueuedBlockedWorkOrder(store, sessionId, id, options);
    assert.deepEqual(result, { changed: true, state: 'archived_phase_frozen' }, id);
    const order = await store.getWorkOrder(sessionId, id);
    assert.equal(order.status, 'blocked');
    assert.ok(order.closedAt);
  }
  assert.ok(preparedSessionId);
  assert.equal(await store.getSession(preparedSessionId), null);
  assert.equal((await promoteQueuedBlockedWorkOrder(store, sessionId, 'wo_foreign')).state, 'room_ineligible');
  assert.equal((await store.getWorkOrder(sessionId, 'wo_foreign')).status, 'queued_blocked');
  assert.deepEqual(await store.listPendingTurns('dsh'), []);
});

test('Patch A: cross-phase lineage keeps archived-phase orders verifiable, approvable, and inspectable after rollover while blocking new dispatches on archived phases', async (t) => {
  const store = await fixture(t, ownerMembers);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ dsh: 'fixture-dsh' });
  await store.saveAgentNode({ agentId: 'dsh', enabled: true, adapterType: 'dsh' });
  const { jsonBody: { project: { projectId } } } = await handleProjects(req('POST', 'owner', input));
  const { jsonBody: { sessionId: oldPhaseId } } = await handleProjectCoordinator(req('POST', 'owner', { hostId: 'dsh' }, projectId));
  const headSha = 'c'.repeat(40);
  const oldOrder = await store.createWorkOrder(oldPhaseId, {
    workOrderId: 'wo_archived_phase', roomId: oldPhaseId, projectId, createdBy: { memberId: 'owner' },
    status: 'completed', targetHostIds: ['dsh'],
    configSnapshot: { projectRepo: { repo: 'acme/docs' }, executionMode: 'autopilot', taskType: 'implementation' },
    dispatchedBySuperMasterSessionId: oldPhaseId,
    headSha, verificationStatus: 'escalated', escalationTier: 'needs_human_decision',
    pendingHumanApproval: true, verificationStrategy: 'hub_unified_premerge',
    mergeState: { status: 'awaiting_l3_approval', reviewedHeadSha: headSha },
  });
  // Roll over phase: oldPhaseId -> newPhaseId
  const rolled = await handleProjectCoordinator(req('POST', 'owner', { action: 'rollover', fromSessionId: oldPhaseId }, projectId));
  assert.equal(rolled.status, 201, JSON.stringify(rolled.jsonBody));
  const newPhaseId = rolled.jsonBody.sessionId;
  assert.notEqual(newPhaseId, oldPhaseId);

  // 1. Archived phase MUST NOT dispatch new work orders.
  const archivedDispatch = await routes.get('sessionWorkOrdersCreate').handler({
    ...req('POST', 'owner', { prompt: 'Should fail on archived phase', targetHostId: 'dsh' }),
    params: { sessionId: oldPhaseId },
  });
  assert.equal(archivedDispatch.status, 403);
  assert.equal(archivedDispatch.jsonBody.code, 'PROJECT_COORDINATOR_SCOPE_DENIED');

  // 2. resolveLeadTriageParent (also used by superMasterVerifier merge auth) resolves archived-phase order to active newPhaseId!
  const resolvedParent = await resolveLeadTriageParent(store, oldOrder);
  assert.equal(resolvedParent?.sessionId, newPhaseId);

  // 3. Decision Inbox still surfaces and allows Owner L3 approval on the archived-phase order!
  const inbox = await handleSuperMasterWorkOrders({
    ...req('GET', 'owner'), url: 'http://localhost/api/super-master/work-orders?bucket=needs_decision',
  });
  assert.equal(inbox.jsonBody.workOrders.some((w) => w.workOrderId === 'wo_archived_phase' && w.roomId === oldPhaseId), true);
  const decisionReq = req('POST', 'owner', {
    action: 'approve', roomId: oldPhaseId, approvedHeadSha: headSha,
    expectedUpdatedAt: oldOrder.updatedAt, expectedDecisionVersion: 0, idempotencyKey: 'approve_cross_phase',
  });
  decisionReq.params.workOrderId = 'wo_archived_phase';
  const approved = await handleSuperMasterWorkOrderDecision(decisionReq);
  assert.equal(approved.status, 200, JSON.stringify(approved.jsonBody));
  assert.equal((await store.getWorkOrder(oldPhaseId, 'wo_archived_phase')).approvedHeadSha, headSha);

  // 4. Active coordinator (newPhaseId) can inspect oldOrder in oldPhaseId via read-only status route, and isolated verifier can still verify it.
  const humanMsg = await store.appendMessage(newPhaseId, { role: 'user', senderType: 'member', senderId: 'owner', content: 'Check old phase' });
  const caller = { projectCoordinatorSessionId: newPhaseId, sourceMessageId: humanMsg.messageId };
  const readOld = await routes.get('sessionWorkOrdersGet').handler({
    method: 'GET', headers: { 'x-hub-host-id': 'dsh', 'x-hub-host-token': 'fixture-dsh' },
    params: { sessionId: oldPhaseId, workOrderId: 'wo_archived_phase' },
    query: new URLSearchParams(caller), url: `http://localhost/?${new URLSearchParams(caller)}`,
  });
  assert.equal(readOld.status, 200, JSON.stringify(readOld.jsonBody));
  assert.equal(readOld.jsonBody.workOrder.workOrderId, 'wo_archived_phase');

  // 5. In-flight isolated verifier can still complete verification on an archived-phase Project order!
  const vRunId = 'vr_cross_phase';
  const vSessionId = `sm_verify_${vRunId}`;
  await store.createWorkOrder(oldPhaseId, {
    workOrderId: 'wo_archived_verify', roomId: oldPhaseId, projectId, createdBy: { memberId: 'owner' },
    status: 'completed', targetHostIds: ['dsh'],
    configSnapshot: { projectRepo: { repo: 'acme/docs' }, executionMode: 'autopilot', taskType: 'implementation' },
    dispatchedBySuperMasterSessionId: oldPhaseId,
    verificationStatus: 'verifying', verificationRunId: vRunId, verifierSessionId: vSessionId, verifierHostId: 'dsh',
  });
  await store.createSession({
    sessionId: vSessionId, memberId: 'owner', hostId: 'dsh', isSuperMaster: true,
    sessionRole: 'super_master_verifier', targetWorkOrderRoomId: oldPhaseId,
    targetWorkOrderId: 'wo_archived_verify', verificationRunId: vRunId,
  });
  const vMsg = await store.appendMessage(vSessionId, {
    role: 'system', senderType: 'system', content: 'Verify',
    superMasterVerificationMeta: { roomId: oldPhaseId, workOrderId: 'wo_archived_verify' },
  });
  const verified = await routes.get('sessionWorkOrdersVerify').handler({
    method: 'POST', headers: { 'x-hub-host-id': 'dsh', 'x-hub-host-token': 'fixture-dsh' },
    params: { sessionId: oldPhaseId, workOrderId: 'wo_archived_verify' },
    url: 'http://localhost/',
    json: async () => ({
      verdict: 'verified', evidence: 'VERDICT: PASS — commit verified and tests pass.',
      superMasterSessionId: vSessionId, sourceMessageId: vMsg.messageId,
    }),
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.jsonBody));
  assert.equal((await store.getWorkOrder(oldPhaseId, 'wo_archived_verify')).verificationStatus, 'verified');
});

test('Patch A: projectMatchingHosts matches hosts across both primaryRepo and additionalRepos', () => {
  const project = make({ primaryRepo: 'cloga/web-agent-hub', additionalRepos: ['cloga/web-agent-hub-deploy'] });
  const hosts = [
    { hostId: 'primary-only', lastSeenAt: now, workspaceTree: [{ workspaceId: 'hub', path: '/hub', git: { repo: 'cloga/web-agent-hub', pushHealth: 'ok', canCreatePr: true } }] },
    { hostId: 'deploy-only', lastSeenAt: now, workspaceTree: [{ workspaceId: 'dep', path: '/dep', git: { repo: 'cloga/web-agent-hub-deploy', pushHealth: 'ok', canCreatePr: false } }] },
    { hostId: 'unrelated', lastSeenAt: now, workspaceTree: [{ workspaceId: 'other', path: '/other', git: { repo: 'other/repo', pushHealth: 'ok', canCreatePr: true } }] },
  ];
  const matched = projectMatchingHosts(project, hosts, nowMs);
  assert.deepEqual(matched.map((h) => h.hostId), ['primary-only', 'deploy-only']);
  assert.equal(matched[1].pushHealth, 'ok');
  assert.equal(matched[1].canCreatePr, false);
});
