'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === '@azure/functions') {
    return { app: { http() {}, timer() {}, hook: { postInvocation() {} } } };
  }
  return originalLoad.apply(this, arguments);
};

const { signSessionToken, sha256Hex } = require('../src/lib/auth');
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { roomSweepSignal } = require('../src/lib/roomSweepDeadline');
const { evaluateWorkOrderDependencies } = require('../src/lib/workOrderDependencies');
const patrol = require('../src/lib/prGovernancePatrol');
const factoryMonitor = require('../src/lib/factoryMetamonitorTick');
const { handleHostHeartbeat } = require('../src/functions/hosts');
const sessions = require('../src/functions/sessions');
const wake = require('../src/lib/superMasterThroughputWake');
const { workOrderGeneration } = require('../src/lib/dueWorkOrderSweep');
const {
  PATROL_INTERVAL_MS,
  UNMANAGED_MILESTONES,
  READY_GATE_UNHANDLED_MS,
  READBACK_STATES,
  runPrGovernancePatrol,
  readPrGovernanceSnapshot,
  runPrGovernancePatrolTick,
} = require('../src/lib/prGovernancePatrol');
const {
  handlePrGovernance,
  handlePrGovernanceGet,
  handlePrGovernanceRun,
} = require('../src/functions/prGovernancePatrol');

const HOUR_MS = 60 * 60 * 1000;
const MIN_MS = 60 * 1000;
const BASE_TIME = Date.parse('2026-12-15T00:00:00.000Z');
const sha = (n, prefix = 'a') => n.toString(16).padStart(40, prefix);

const { applyTableActions } = require('./helpers/indexed-table');

function createMockTableClient() {
  const rows = new Map();
  let version = 0;
  const makeError = (statusCode) => Object.assign(new Error(`MockTable ${statusCode}`), { statusCode });
  const keyOf = (pk, rk) => `${pk}\u0000${rk}`;

  const table = {
    async getEntity(pk, rk) {
      const row = rows.get(keyOf(pk, rk));
      if (!row) throw makeError(404);
      return structuredClone(row);
    },
    async createEntity(entity) {
      const key = keyOf(entity.partitionKey, entity.rowKey);
      if (rows.has(key)) throw makeError(409);
      rows.set(key, { ...structuredClone(entity), etag: String(++version) });
    },
    async updateEntity(entity, _mode, { etag } = {}) {
      const key = keyOf(entity.partitionKey, entity.rowKey);
      const current = rows.get(key);
      if (!current) throw makeError(404);
      if (etag && current.etag !== etag) throw makeError(412);
      rows.set(key, { ...structuredClone(entity), etag: String(++version) });
    },
    async upsertEntity(entity) {
      const key = keyOf(entity.partitionKey, entity.rowKey);
      rows.set(key, { ...structuredClone(entity), etag: String(++version) });
    },
    async deleteEntity(pk, rk, opts) {
      const key = keyOf(pk, rk);
      const current = rows.get(key);
      if (!current) throw makeError(404);
      if (opts?.etag && current.etag !== opts.etag) throw makeError(412);
      rows.delete(key);
    },
    async submitTransaction(actions) {
      applyTableActions(rows, actions, keyOf,
        (entry) => rows.set(keyOf(entry.partitionKey, entry.rowKey), { ...structuredClone(entry), etag: String(++version) }));
    },
    listEntities({ queryOptions, abortSignal } = {}) {
      const filter = String(queryOptions?.filter || '');
      const pkMatch = /PartitionKey eq '([^']+)'/.exec(filter);
      const memberMatch = /memberId eq '([^']+)'/.exec(filter);
      const lower = /RowKey ge '([^']*)'/.exec(filter);
      const upper = /RowKey lt '([^']*)'/.exec(filter);
      const after = /RowKey gt '([^']*)'/.exec(filter);
      const scan = async function* () {
        const candidates = [...rows.values()].sort((a, b) =>
          (a.partitionKey < b.partitionKey ? -1 : a.partitionKey > b.partitionKey ? 1 : 0)
          || (a.rowKey < b.rowKey ? -1 : a.rowKey > b.rowKey ? 1 : 0));
        for (const row of candidates) {
          abortSignal?.throwIfAborted();
          if (pkMatch && row.partitionKey !== pkMatch[1]) continue;
          if (memberMatch && row.memberId !== memberMatch[1]) continue;
          if (lower && row.rowKey < lower[1]) continue;
          if (upper && row.rowKey >= upper[1]) continue;
          if (after && row.rowKey <= after[1]) continue;
          yield structuredClone(row);
        }
      };
      return Object.assign(scan(), {
        async *byPage({ maxPageSize }) {
          let page = [];
          for await (const row of scan()) {
            page.push(row);
            if (page.length === maxPageSize) {
              yield page;
              page = [];
            }
          }
          if (page.length) yield page;
        },
      });
    },
  };
  return { table, rows };
}

function createMockBlobContainer() {
  const blobs = new Map();
  return {
    async *listBlobsFlat({ prefix = '' } = {}) {
      for (const name of blobs.keys()) {
        if (name.startsWith(prefix)) yield { name };
      }
    },
    getBlockBlobClient(key) {
      return {
        async uploadData(buf) {
          blobs.set(key, Buffer.isBuffer(buf) ? Buffer.from(buf) : Buffer.from(String(buf), 'utf8'));
        },
        async downloadToBuffer() {
          if (!blobs.has(key)) throw Object.assign(new Error('BlobNotFound'), { statusCode: 404 });
          return Buffer.from(blobs.get(key));
        },
        async deleteIfExists() {
          blobs.delete(key);
        },
      };
    },
  };
}

function createAzureBacking() {
  return {
    authTable: createMockTableClient().table,
    hostsTable: createMockTableClient().table,
    sessionsTable: createMockTableClient().table,
    messagesTable: createMockTableClient().table,
    blobContainer: createMockBlobContainer(),
  };
}

function createAzureStore(backing = createAzureBacking()) {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  store.authTable = backing.authTable;
  store.hostsTable = backing.hostsTable;
  store.sessionsTable = backing.sessionsTable;
  store.messagesTable = backing.messagesTable;
  store.blobContainer = backing.blobContainer;
  return { store, backing };
}

function makePr(repo, number, {
  draft = false,
  headSha = sha(number),
  title = `PR #${number}`,
  author = 'dev',
  createdAt = '2026-12-14T12:00:00.000Z',
  updatedAt = '2026-12-14T18:00:00.000Z',
  state = 'open',
  mergeable = true,
} = {}) {
  return {
    number,
    title,
    state,
    draft,
    mergeable,
    user: { login: author },
    html_url: `https://github.com/${repo}/pull/${number}`,
    head: { sha: headSha, ref: `feat-${number}` },
    base: { ref: 'main', repo: { full_name: repo } },
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

function makeWorkspace(workspaceId, repo, remoteHost = 'github.com') {
  return {
    workspaceId,
    title: workspaceId,
    path: path.resolve('workspaces', workspaceId),
    git: { repo, remoteHost },
  };
}

function setEnv(t, values) {
  const before = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function createStoreFactoryList() {
  return [
    { name: 'MemoryStore', create: () => ({ store: new MemoryStore(), restart: (prev) => prev }) },
    {
      name: 'AzureStorageStore',
      create: () => {
        const backing = createAzureBacking();
        const { store } = createAzureStore(backing);
        return { store, backing, restart: () => createAzureStore(backing).store };
      },
    },
  ];
}

const OWNER = { memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['*'] };
const FAMILY = { memberId: 'family', displayName: 'Family', role: 'family', allowedHosts: ['shared'] };

async function seedStandardHosts(store) {
  await store.saveAgentNode({
    agentId: 'shared',
    displayName: 'Shared',
    adapterType: 'copilot-cli',
    allowedMembers: ['owner', 'family'],
    hiddenWorkspaces: { family: ['ws-hidden'] },
  });
  await store.upsertHost({
    hostId: 'shared',
    adapterType: 'copilot-cli',
    lastSeenAt: new Date(BASE_TIME).toISOString(),
    workspaceTree: [
      makeWorkspace('ws-alpha', 'acme/alpha', 'github.com'),
      makeWorkspace('ws-beta', 'acme/beta', 'ssh.github.com'),
      makeWorkspace('ws-hidden', 'acme/hidden', 'github.com'),
      makeWorkspace('ws-gitlab', 'acme/gitlab-mirror', 'gitlab.com'),
      { workspaceId: 'ws-nogit', title: 'acme/no-git', path: path.resolve('workspaces', 'nogit') },
    ],
  });
  await store.saveAgentNode({
    agentId: 'private-host',
    displayName: 'Private',
    adapterType: 'dsh',
    allowedMembers: ['owner'],
  });
  await store.upsertHost({
    hostId: 'private-host',
    adapterType: 'dsh',
    lastSeenAt: new Date(BASE_TIME).toISOString(),
    workspaceTree: [makeWorkspace('ws-gamma', 'acme/gamma', 'github.com')],
  });
}

test('default heartbeat keeps room batch sweep and queue recovery without polling monitors', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  setEnv(t, {
    HUB_HOST_TOKENS_JSON: JSON.stringify({ shared: 'heartbeat-token' }),
    HUB_ENABLE_POLLING_MONITORS: undefined,
  });
  const cadence = t.mock.method(sessions, 'runSuperMasterAutomationTick', async () => {});
  const prTick = t.mock.method(patrol, 'runPrGovernancePatrolTick', async () => {});
  const factoryTick = t.mock.method(factoryMonitor, 'runFactoryMetamonitorTick', async () => {});
  const sweep = t.mock.method(sessions, 'runRoomBatchSweepTick', async () => ({ verificationBaseRetryPending: true }));
  const recover = t.mock.method(require('../src/functions/sessionQueue'), 'recoverHostQueues', async () => {});

  const response = await handleHostHeartbeat({
    headers: new Headers({ authorization: 'Bearer heartbeat-token', 'x-hub-host-id': 'shared' }),
    json: async () => ({}),
  });
  assert.equal(response.status, 200);
  assert.equal(response.jsonBody.verificationBaseRetryPending, true);
  assert.equal(sweep.mock.callCount(), 1);
  assert.deepEqual(recover.mock.calls[0]?.arguments.slice(0, 2), [store, 'shared']);
  assert.deepEqual([cadence, prTick, factoryTick].map(({ mock }) => mock.callCount()), [0, 0, 0]);
});

test('authenticated heartbeat isolates a cancelled PR patrol and throttles each patrol independently', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  setEnv(t, {
    HUB_HOST_TOKENS_JSON: JSON.stringify({ shared: 'heartbeat-token', other: 'other-token' }),
    HUB_ENABLE_POLLING_MONITORS: '1',
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: BASE_TIME });
  t.mock.method(sessions, 'runRoomBatchSweepTick', async () => {});
  const cadenceStarted = Promise.withResolvers();
  const releaseCadence = Promise.withResolvers();
  t.mock.method(sessions, 'runSuperMasterAutomationTick', async ({ triggerHostId }) => {
    if (triggerHostId !== 'shared') return;
    cadenceStarted.resolve();
    await releaseCadence.promise;
  });
  t.mock.method(console, 'error', () => {});
  let factoryAttempts = 0;
  const factoryTick = t.mock.method(factoryMonitor, 'runFactoryMetamonitorTick', async ({ nowMs }) => {
    if (++factoryAttempts === 1) return { skipped: true, reason: 'lease_lost' };
    return { nextAtMs: nowMs + 4 * MIN_MS, skipped: true, reason: 'not_due' };
  });
  let aborted = false;
  let prAttempts = 0;
  const prTick = t.mock.method(patrol, 'runPrGovernancePatrolTick', async () => {
    if (++prAttempts > 1) return { nextAtMs: Date.now() + PATROL_INTERVAL_MS };
    await new Promise((_, reject) => {
      const signal = roomSweepSignal();
      signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
    });
  });
  const heartbeat = (hostId, token) => handleHostHeartbeat({
    headers: new Headers({ authorization: `Bearer ${token}`, 'x-hub-host-id': hostId }),
    json: async () => ({}),
  });
  assert.equal((await heartbeat('shared', 'invalid')).status, 401);
  assert.equal(prTick.mock.callCount(), 0);
  const first = heartbeat('shared', 'heartbeat-token');
  await cadenceStarted.promise;
  const overlapping = heartbeat('shared', 'heartbeat-token');
  await new Promise(setImmediate);
  const patrolsDuringCadence = [prTick.mock.callCount(), factoryTick.mock.callCount()];
  releaseCadence.resolve();
  assert.deepEqual(patrolsDuringCadence, [0, 0], 'patrols must not compete with in-flight cadence');
  assert.equal((await overlapping).status, 200);
  await new Promise(setImmediate);
  assert.equal(factoryTick.mock.callCount(), 1);
  assert.equal((await heartbeat('other', 'other-token')).status, 200);
  t.mock.timers.tick(4_500);
  assert.equal((await first).status, 200);
  assert.equal(aborted, true);
  assert.equal(prTick.mock.callCount(), 1);
  t.mock.timers.setTime(BASE_TIME + MIN_MS);
  assert.equal((await heartbeat('shared', 'heartbeat-token')).status, 200);
  assert.equal(prTick.mock.callCount(), 2);
  assert.equal(factoryTick.mock.callCount(), 2, 'lease loss retries promptly');
  t.mock.timers.setTime(BASE_TIME + 4 * MIN_MS);
  assert.equal((await heartbeat('other', 'other-token')).status, 200);
  assert.equal(factoryTick.mock.callCount(), 2);
  t.mock.timers.setTime(BASE_TIME + 5 * MIN_MS);
  assert.equal((await heartbeat('other', 'other-token')).status, 200);
  assert.equal(factoryTick.mock.callCount(), 3, 'honor the persisted due time, not another full interval');
  assert.equal(prTick.mock.callCount(), 2);
  t.mock.timers.setTime(BASE_TIME + 16 * MIN_MS);
  assert.equal((await heartbeat('shared', 'heartbeat-token')).status, 200);
  assert.equal(prTick.mock.callCount(), 3);
});

test('merged zombie releases path and PR dependencies without granting approval or closing live work', async (t) => {
  const store = new MemoryStore();
  const repo = 'acme/alpha';
  const nowMs = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  await seedStandardHosts(store);
  await store.upsertHost({ hostId: 'shared', activeTurnIds: ['t_live'], lastSeenAt: new Date(nowMs).toISOString() });
  await store.createSession({ sessionId: 'sm-owner', memberId: 'owner', hostId: 'shared', isSuperMaster: true });
  setEnv(t, { HUB_MEMBERS_JSON: JSON.stringify([OWNER]) });
  const startedAt = new Date(nowMs - HOUR_MS).toISOString();
  for (const [id, turnId, number] of [
    ['zombie', 't_zombie', 318], ['live', 't_live', 319], ['changed', 't_changed', 320],
    ['pending', 't_pending', 321], ['append', 't_append', 322], ['issue', 't_issue', 323], ['receipt', 't_receipt', 324],
    ['conflicting', 't_conflicting', 325], ['queued-append', 't_queued_append', 326], ['race', 't_race', 327],
  ]) {
    const binding = { repo, prNumber: number, headSha: sha(number) };
    await store.createWorkOrder('sm-owner', {
      workOrderId: id, status: 'running', createdAt: startedAt,
      pendingHumanApproval: id === 'zombie', dispatchedBySuperMasterSessionId: 'sm-owner',
      verificationStatus: id === 'zombie' ? 'escalated' : id === 'append' ? 'pending_verification' : 'pending_delivery',
      configSnapshot: { projectRepo: { repo } },
      conflictPaths: [id === 'zombie' ? 'api/src' : `docs/${id}.md`],
      ...(['zombie', 'live', 'changed', 'conflicting', 'queued-append', 'race'].includes(id) ? binding : {}),
      ...(id === 'pending' ? { verificationAutoRestartPending: true, verificationReworkPending: true } : {}),
      nodes: { shared: {
        status: id === 'append' ? 'completed' : 'running', startedAt, turnId: id === 'append' ? 't_original' : turnId,
        execSessionId: `execution_${id}`,
        ...(['pending', 'conflicting'].includes(id) ? { backgroundWait: {
          deliveryBinding: { ...binding, turnId, workOrderId: id, ...(id === 'conflicting' ? {
            prNumber: undefined, headSha: sha(399),
          } : {}) },
        } } : {}),
      } },
      ...(id === 'append' ? { appends: [{
        status: 'running', rework: true, appendId: 'append-rework', startedAt, turnId, execSessionId: 'execution_append',
        targetHostId: 'shared', backgroundWait: { deliveryBinding: { ...binding, turnId, workOrderId: id } },
      }] } : id === 'queued-append' ? { appends: [{ status: 'queued', appendId: 'not-yet-dispatched' }] } : {}),
    });
  }
  await store.saveWorkOrderIssueLink({
    issue: { repo, number: 42, key: `${repo}#42` }, roomId: 'sm-owner', workOrderId: 'issue',
    sourceCreatedAt: startedAt, prNumbers: [323],
  }, async () => true);
  await store.createSession({
    sessionId: 'execution_receipt', hostId: 'shared', memberId: 'owner', hidden: true,
    workOrderId: 'receipt', workOrderRoomId: 'sm-owner',
  });
  await store.appendMessage('execution_receipt', {
    turnId: 't_receipt', role: 'assistant', status: 'completed', createdAt: new Date(nowMs - 20 * MIN_MS).toISOString(),
    content: `\`\`\`json\n${JSON.stringify({
      state: 'pr_ready', prNumber: 324, prUrl: `https://github.com/${repo}/pull/324`, headSha: sha(324),
    })}\n\`\`\``,
  });
  const queued = await store.createWorkOrder('sm-owner', {
    workOrderId: 'queued', status: 'queued_blocked', prompt: 'Run after the merged change.',
    createdBy: { memberId: 'owner' }, configSnapshot: { projectRepo: { repo } },
    dependsOn: [{ kind: 'pr_merged', repo, prNumber: 318 }],
    conflictPaths: ['api/src/functions/hosts.js'],
    queuedDispatchSpec: { targetHostId: 'shared', executionMode: 'readonly', projectRepo: { repo } },
  });
  const blockers = await evaluateWorkOrderDependencies(queued, {
    roomOrders: await store.listWorkOrders('sm-owner'), prReader: async () => ({ merged: true }),
  });
  assert.ok(blockers.blockers.some(({ kind }) => kind === 'conflict_paths'));
  const mergedAt = new Date(nowMs - 40 * MIN_MS).toISOString();
  const fetchImpl = async (input, { method }) => {
    assert.equal(method, 'GET');
    const tail = new URL(input).pathname.split('/').at(-1);
    if (tail === 'pulls') return Response.json([]);
    const number = Number(tail);
    if (number === 327) {
      await store.mutateWorkOrder('sm-owner', 'race', ({ nodes }) => ({ patch: {
        nodes: { shared: { ...nodes.shared, startedAt: new Date().toISOString(), turnId: 't_new' } },
      } }));
    }
    return Response.json({
      ...makePr(repo, number, { state: 'closed', headSha: sha(number === 320 ? 321 : number) }),
      merged: true, merged_at: mergedAt, merge_commit_sha: sha(number, 'b'),
    });
  };
  for (let offset = 0; offset < 10; offset += 1) {
    const tickAt = nowMs + offset * PATROL_INTERVAL_MS;
    t.mock.timers.setTime(tickAt);
    await store.upsertHost({ hostId: 'shared', activeTurnIds: ['t_live'], lastSeenAt: new Date(tickAt).toISOString() });
    await runPrGovernancePatrol({ store, member: OWNER, repoFilter: repo, nowMs: tickAt, fetchImpl });
  }
  const zombie = await store.getWorkOrder('sm-owner', 'zombie');
  assert.equal(zombie.status, 'completed');
  assert.equal(zombie.verificationStatus, 'escalated');
  assert.equal(zombie.pendingHumanApproval, true);
  assert.equal(zombie.mergeState.reconciliation.source, 'github_pull_request');
  assert.equal(zombie.mergeState.mergedAt, mergedAt);
  assert.equal(zombie.releaseStatus.merged.sha, sha(318, 'b'));
  assert.equal((await store.getWorkOrder('sm-owner', 'live')).status, 'running');
  assert.equal((await store.getWorkOrder('sm-owner', 'changed')).status, 'running');
  for (const id of ['conflicting', 'queued-append', 'race']) {
    assert.equal((await store.getWorkOrder('sm-owner', id)).status, 'running', id);
  }
  for (const id of ['pending', 'append', 'issue', 'receipt']) {
    const reconciled = await store.getWorkOrder('sm-owner', id);
    assert.equal(reconciled.status, 'completed', id);
    assert.equal(reconciled.verificationStatus, 'merged_externally', id);
    assert.equal(reconciled.mergeState.status, 'merged', id);
    assert.equal(reconciled.verificationReworkPending, false, id);
    assert.equal(reconciled.verificationAutoRestartPending, false, id);
    assert.ok(!(reconciled.appends || []).some((append) => append.status === 'running'), id);
    assert.equal((await sessions.triggerSuperMasterWorkOrderVerification(store, 'sm-owner', reconciled))?.workOrder?.verificationStatus,
      'merged_externally');
  }
  const promoted = await sessions.promoteQueuedBlockedWorkOrder(store, 'sm-owner', 'queued', {
    nowMs, prReader: () => assert.fail('Local GitHub receipt should satisfy the PR dependency'),
  });
  assert.equal(promoted.state, 'dispatched');
  assert.equal((await store.getWorkOrder('sm-owner', 'queued')).status, 'running');
  const pending = await store.getWorkOrder('sm-owner', 'pending');
  const dependent = (kind) => evaluateWorkOrderDependencies({
    workOrderId: 'dependent', dependsOn: [{ kind, workOrderId: 'pending' }],
  }, { roomOrders: [pending] });
  assert.equal((await dependent('terminal')).state, 'ready');
  assert.match((await dependent('verified')).blockers[0].reason, /outside Hub verification/);
  await sessions.runRoomBatchSweepTick(store);
  const afterSweep = await store.getWorkOrder('sm-owner', 'pending');
  assert.equal(afterSweep.status, 'completed');
  assert.equal(afterSweep.verificationStatus, 'merged_externally');
  assert.equal(await store.getPendingTurn('shared', 't_pending'), null);
  const { evaluateFactoryHealth } = require('../src/lib/factoryMetamonitor');
  const health = await evaluateFactoryHealth({ store, members: [OWNER], nowMs: Date.now() + HOUR_MS });
  assert.ok(!health.alerts.some(({ plane }) => plane === 'verification'));
});

test('persistent PR stall wakes the owner once across cold starts, while healthy ticks never queue work', async (t) => {
  const { store, backing } = createAzureStore();
  const repo = 'acme/alpha';
  const ownerSessionId = 'sm-owner';
  setEnv(t, { HUB_MEMBERS_JSON: JSON.stringify([OWNER]), HUB_ENABLE_POLLING_MONITORS: '1' });
  t.mock.timers.enable({ apis: ['Date'], now: BASE_TIME });
  await store.saveAgentNode({ agentId: 'shared', allowedMembers: ['owner'] });
  await store.createSession({ sessionId: ownerSessionId, memberId: 'owner', hostId: 'shared', isSuperMaster: true });
  const queue = require('../src/functions/sessionQueue');
  const submit = queue.submitSessionTurn;
  const enqueue = t.mock.method(queue, 'submitSessionTurn',
    async (activeStore, sessionId, member, body, options) => {
      assert.equal(sessionId, ownerSessionId);
      assert.equal(member.memberId, 'owner');
      assert.equal(body.executionMode, 'readonly');
      assert.equal(body.reasoningEffort, 'low');
      assert.match(body.prompt, /"kind":"stalled_pr","repo":"acme\/alpha","prNumber":21/);
      if (Date.now() >= BASE_TIME + 150 * MIN_MS) return submit(activeStore, sessionId, member, body, options);
      return { status: 202, jsonBody: { turnId: 'queued-wake' } };
    });
  const pr = makePr(repo, 21);
  const fetchImpl = async (input) => Response.json(new URL(input).pathname.endsWith('/pulls') ? [pr] : {
    total_count: 1, check_runs: [{ id: 21, name: 'CI', head_sha: pr.head.sha, status: 'completed', conclusion: 'success' }],
  });
  for (const minute of [0, 15, 30, 45, 90]) {
    const nowMs = BASE_TIME + minute * MIN_MS;
    t.mock.timers.setTime(nowMs);
    const current = createAzureStore(backing).store;
    await current.upsertHost({
      hostId: 'shared', lastSeenAt: new Date(nowMs).toISOString(),
      workspaceTree: [makeWorkspace('ws-alpha', repo)],
    });
    const result = await runPrGovernancePatrolTick({ store: current, members: [OWNER], nowMs, fetchImpl });
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(enqueue.mock.callCount(), minute < 30 ? 0 : 1);
  }
  const nowMs = BASE_TIME + 270 * MIN_MS;
  t.mock.timers.setTime(nowMs);
  await store.upsertHost({ hostId: 'shared', lastSeenAt: new Date(nowMs).toISOString() });
  const attempt = () => wake.wakeSuperMasterOnStall({
    store: createAzureStore(backing).store, member: OWNER, source: 'pr_governance', nowMs,
    findings: [{ kind: 'stalled_pr', repo, prNumber: 21 }],
  });
  await Promise.all([attempt(), attempt()]);
  assert.equal(enqueue.mock.callCount(), 2);
  const pending = await store.listPendingTurns('shared');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].sessionId, ownerSessionId);
  assert.equal(pending[0].envelope.payload.executionMode, 'readonly');
  assert.equal(pending[0].envelope.payload.reasoningEffort, 'low');
});

test('PR governance delegates primary and additional repo stalls without waking Chief for unavailable Leads', async (t) => {
  const { store, backing } = createAzureStore();
  setEnv(t, { HUB_MEMBERS_JSON: JSON.stringify([OWNER]), HUB_ENABLE_POLLING_MONITORS: '1' });
  t.mock.timers.enable({ apis: ['Date'], now: BASE_TIME });
  const repos = ['acme/alpha', 'acme/docs', 'acme/unbound-lead', 'acme/global'];
  const [primaryRepo, additionalRepo, unboundRepo] = repos;
  await store.saveAgentNode({ agentId: 'shared', adapterType: 'dsh', allowedMembers: ['owner'] });
  await store.saveProject('owner', {
    projectId: 'proj_alpha', slug: 'alpha', ownerMemberId: 'owner', primaryRepo, additionalRepos: [additionalRepo],
    coordinatorSessionId: 'lead', archived: false,
  });
  await store.saveProject('owner', {
    projectId: 'proj_unbound', slug: 'unbound', ownerMemberId: 'owner', primaryRepo: unboundRepo, additionalRepos: [],
    archived: false,
  });
  await store.createSession({
    sessionId: 'lead', memberId: 'owner', hostId: 'shared', kind: 'direct', workspaceId: 'ws0', workspacePath: '/work/ws0',
    sessionRole: 'project_coordinator', projectId: 'proj_alpha', projectRepo: { repo: primaryRepo },
  });
  const chief = t.mock.method(wake, 'wakeSuperMasterOnStall', async () => {});
  const fetchImpl = async (input) => {
    const [, , owner, name, suffix] = new URL(input).pathname.split('/');
    const index = repos.indexOf(`${owner}/${name}`);
    assert.ok(index >= 0);
    const pr = makePr(repos[index], 21 + index);
    return Response.json(suffix === 'pulls' ? [pr] : {
      total_count: 1, check_runs: [{ id: 21, name: 'CI', head_sha: pr.head.sha, status: 'completed', conclusion: 'success' }],
    });
  };
  let latest;
  for (const minute of [0, 15, 30]) {
    const nowMs = BASE_TIME + minute * MIN_MS;
    t.mock.timers.setTime(nowMs);
    await store.upsertHost({
      hostId: 'shared', adapterType: 'dsh', lastSeenAt: new Date(nowMs).toISOString(),
      controlPlane: { scopedTools: true },
      workspaceTree: repos.map((repo, i) => ({ ...makeWorkspace(`ws${i}`, repo), path: `/work/ws${i}` })),
    });
    latest = await runPrGovernancePatrolTick({ store: createAzureStore(backing).store, members: [OWNER], nowMs, fetchImpl });
    assert.equal(latest.ok, true, JSON.stringify(latest.errors));
  }
  assert.deepEqual(chief.mock.calls.at(-1).arguments[0].findings.map(({ repo }) => repo), ['acme/global']);
  assert.ok(latest.results[0].projectWakes.some(({ projectId, reason }) => projectId === 'proj_unbound' && reason === 'no_active_coordinator'));
  const [pending] = await store.listPendingTurns('shared');
  assert.equal(pending.sessionId, 'lead');
  const { payload } = pending.envelope;
  assert.equal(payload.isSuperMaster, undefined);
  assert.equal(payload.turnProfile, 'project_coordinator_background');
  assert.equal(payload.executionMode, 'readonly');
  assert.equal(payload.reasoningEffort, 'low');
  assert.equal(payload.localEditPolicy, 'orchestrate_only');
  assert.match(payload.prompt, /acme\/alpha/);
  assert.match(payload.prompt, /acme\/docs/);
  assert.doesNotMatch(payload.prompt, /acme\/global|acme\/unbound-lead/);
  assert.deepEqual((await patrol.readProjectPrStalls(createAzureStore(backing).store, 'owner', repos.slice(0, 2), Date.now()))
    .map(({ repo }) => repo), repos.slice(0, 2));
  const { filterQueuePendingTurns } = require('../src/functions/sessionQueue');
  const [allowed] = await filterQueuePendingTurns(store, [pending], { forHostPoll: true });
  assert.equal(allowed.envelope.payload.reasoningEffort, 'low');
});

test('Project patrol backs off the whole scoped set across restarts and resets for new scoped findings', async (t) => {
  const { store, backing } = createAzureStore();
  const { wakeProjectLeadOnPatrol } = require('../src/lib/projectPatrolWake');
  t.mock.timers.enable({ apis: ['Date'], now: BASE_TIME });
  const repo = 'acme/alpha';
  const project = {
    projectId: 'proj_alpha', slug: 'alpha', ownerMemberId: 'owner', primaryRepo: repo, coordinatorSessionId: 'lead',
  };
  await store.saveProject('owner', project);
  await store.saveAgentNode({ agentId: 'shared', adapterType: 'dsh', allowedMembers: ['owner'] });
  await store.createSession({
    sessionId: 'lead', memberId: 'owner', hostId: 'shared', kind: 'direct', workspaceId: 'ws0', workspacePath: '/work/ws0',
    sessionRole: 'project_coordinator', projectId: project.projectId, projectRepo: { repo },
  });
  const dispatch = t.mock.method(require('../src/lib/sessionTurnDispatch'), 'dispatchTurnStartReliably', async () => ({ sent: true }));
  const key = `!project-patrol-wake:${sha256Hex('owner/proj_alpha')}:pr_governance`;
  await store.saveProtocolProbe(key, undefined, { nextWakeAtMs: BASE_TIME + HOUR_MS });
  const stable = Array.from({ length: 7 }, (_, index) => ({ kind: 'stalled_pr', repo, prNumber: index + 1 }));
  const changed = [...stable, { kind: 'merged_execution_unsettled', repo, prNumber: 8 }];
  const wakeAt = async (nowMs, findings) => {
    t.mock.timers.setTime(nowMs);
    const current = createAzureStore(backing).store;
    await current.upsertHost({
      hostId: 'shared', adapterType: 'dsh', lastSeenAt: new Date(nowMs).toISOString(),
      controlPlane: { scopedTools: true }, workspaceTree: [{ ...makeWorkspace('ws0', repo), path: '/work/ws0' }],
    });
    return (await wakeProjectLeadOnPatrol({
      store: current, member: OWNER, project, source: 'pr_governance', findings, nowMs,
      env: { HUB_ENABLE_POLLING_MONITORS: '1' },
    })).reason;
  };
  let last = BASE_TIME + HOUR_MS;
  assert.equal(await wakeAt(last - 1, stable), 'cooldown');
  assert.equal(await wakeAt(last, stable), 'enqueued');
  const reordered = [...stable].reverse().concat(stable[0], { kind: 'stalled_pr', repo: 'acme/other', prNumber: 99 });
  assert.equal(await wakeAt(last + HOUR_MS, reordered), 'unchanged_cooldown');
  for (const hours of [4, 12, 24]) {
    assert.equal(await wakeAt(last + hours * HOUR_MS - 1, reordered), 'unchanged_cooldown');
    last += hours * HOUR_MS;
    assert.equal(await wakeAt(last, reordered), 'enqueued');
  }
  assert.equal(await wakeAt(last + HOUR_MS - 1, changed), 'cooldown');
  assert.equal(await wakeAt(last + HOUR_MS, changed), 'enqueued');
  assert.equal(await wakeAt(last + 5 * HOUR_MS, changed), 'enqueued');
  assert.equal(dispatch.mock.callCount(), 6);
});

test('constants match #124 P0 acceptance specification', () => {
  assert.equal(PATROL_INTERVAL_MS, 15 * MIN_MS);
  assert.equal(READY_GATE_UNHANDLED_MS, 30 * MIN_MS);
  assert.deepEqual(
    UNMANAGED_MILESTONES.map((m) => [m.key, m.thresholdMs]),
    [['2h', 2 * HOUR_MS], ['24h', 24 * HOUR_MS], ['48h', 48 * HOUR_MS]],
  );
  assert.deepEqual(READBACK_STATES, {
    COMPLETE: 'complete',
    UNREADABLE: 'unreadable',
    PERMISSION_DENIED: 'permission_denied',
  });
});

for (const factory of createStoreFactoryList()) {
  test(`[${factory.name}] multi-page pagination (>1 page, no hard PR cap) discovers all Draft and unlinked PRs with zero writes`, async () => {
    const { store } = factory.create();
    await store.saveAgentNode({ agentId: 'h1', allowedMembers: ['owner'] });
    await store.upsertHost({
      hostId: 'h1',
      adapterType: 'copilot-cli',
      lastSeenAt: new Date(BASE_TIME).toISOString(),
      workspaceTree: [makeWorkspace('ws-big', 'acme/big-repo')],
    });
    await store.createSession({
      sessionId: 'sm-owner',
      memberId: 'owner',
      hostId: 'h1',
      isSuperMaster: true,
    });
    // Link PR #2 via active work order, PR #4 via explicit issue link on terminal order.
    await store.createWorkOrder('sm-owner', {
      workOrderId: 'wo-active',
      roomId: 'sm-owner',
      status: 'running',
      configSnapshot: { projectRepo: { repo: 'acme/big-repo' } },
      deliveryEvidence: { state: 'pr_ready', repo: 'acme/big-repo', prNumber: 2, prUrl: 'https://github.com/acme/big-repo/pull/2', headSha: sha(2) },
      createdAt: new Date(BASE_TIME - HOUR_MS).toISOString(),
      updatedAt: new Date(BASE_TIME - MIN_MS).toISOString(),
    });
    await store.createWorkOrder('sm-owner', {
      workOrderId: 'wo-ended',
      roomId: 'sm-owner',
      status: 'completed',
      configSnapshot: { projectRepo: { repo: 'acme/big-repo' } },
      createdAt: new Date(BASE_TIME - 5 * HOUR_MS).toISOString(),
      updatedAt: new Date(BASE_TIME - 4 * HOUR_MS).toISOString(),
    });
    await store.saveWorkOrderIssueLink({
      issue: { repo: 'acme/big-repo', number: 99, key: 'acme/big-repo#99' },
      roomId: 'sm-owner',
      workOrderId: 'wo-ended',
      sourceCreatedAt: new Date(BASE_TIME - 5 * HOUR_MS).toISOString(),
      prNumbers: [4],
      linkedAt: new Date(BASE_TIME - 4 * HOUR_MS).toISOString(),
    }, async () => true);

    // Create 35 open PRs (>30 to verify no hard PR count cap) across 4 pages of 10.
    const totalPrs = 35;
    const allPrs = Array.from({ length: totalPrs }, (_, idx) =>
      makePr('acme/big-repo', idx + 1, { draft: (idx + 1) % 3 === 0 }));
    const seenMethods = new Set();
    const pageRequests = [];

    const fetchImpl = async (input, options) => {
      seenMethods.add(options.method);
      assert.equal(options.redirect, 'manual');
      const url = new URL(input);
      if (url.pathname === '/repos/acme/big-repo/pulls') {
        const page = Number(url.searchParams.get('page') || 1);
        const perPage = Number(url.searchParams.get('per_page') || 10);
        pageRequests.push(page);
        const slice = allPrs.slice((page - 1) * perPage, page * perPage);
        const hasNext = page * perPage < allPrs.length;
        const headers = hasNext
          ? { Link: `<https://api.github.com/repos/acme/big-repo/pulls?state=open&sort=created&direction=asc&per_page=${perPage}&page=${page + 1}>; rel="next"` }
          : {};
        return Response.json(slice, { headers });
      }
      if (url.pathname.endsWith('/check-runs')) {
        const headSha = url.pathname.split('/')[5];
        return Response.json({
          total_count: 1,
          check_runs: [{ id: 1, name: 'ci', head_sha: headSha, status: 'completed', conclusion: 'success' }],
        });
      }
      throw new Error(`Unexpected URL: ${input}`);
    };

    const res = await runPrGovernancePatrol({
      store,
      member: OWNER,
      nowMs: BASE_TIME,
      fetchImpl,
      perPage: 10,
      respectSchedule: false,
    });

    assert.equal(res.ok, true);
    assert.equal(res.skipped, false);
    assert.deepEqual([...seenMethods], ['GET']);
    assert.deepEqual(pageRequests, [1, 2, 3, 4]);
    assert.equal(res.snapshot.repos.length, 1);
    assert.equal(res.snapshot.repos[0].readbackState, 'complete');
    assert.equal(res.snapshot.repos[0].pagesFetched, 4);
    assert.equal(res.snapshot.pullRequests.length, totalPrs);
    assert.equal(res.snapshot.summary.openPrCount, totalPrs);
    assert.equal(res.snapshot.summary.draftPrCount, 11);
    assert.equal(res.snapshot.summary.linkedCount, 2);
    assert.equal(res.snapshot.summary.unlinkedCount, totalPrs - 2);
    assert.equal(res.snapshot.summary.pendingReviewCount, totalPrs - 2);

    const pr2 = res.snapshot.pullRequests.find((p) => p.prNumber === 2);
    const pr3 = res.snapshot.pullRequests.find((p) => p.prNumber === 3);
    const pr4 = res.snapshot.pullRequests.find((p) => p.prNumber === 4);
    assert.equal(pr2.ledgerState, 'linked');
    assert.equal(pr2.governanceStatus, 'managed');
    assert.equal(pr3.isDraft, true);
    assert.equal(pr3.ledgerState, 'unlinked');
    assert.equal(pr3.governanceStatus, 'pending_review');
    assert.equal(pr4.ledgerState, 'linked');
    assert.equal(pr4.governanceStatus, 'unmanaged');

    // Verify zero work orders were created or mutated.
    const ordersAfter = await store.listWorkOrders('sm-owner', 200, { includeAll: true });
    assert.equal(ordersAfter.length, 2);
    assert.equal(res.snapshot.policy.zeroModelCalls, true);
    assert.equal(res.snapshot.policy.autoClaimUnlinked, false);
    assert.equal(res.snapshot.policy.autoWriteBackGitHub, false);
    assert.equal(res.snapshot.policy.autoCloseByAge, false);
    assert.equal(res.snapshot.policy.autoRedispatch, false);
    assert.equal(res.snapshot.policy.maxPrCountCap, null);
  });

  test(`[${factory.name}] distinguishes complete (incl. empty), unreadable, and permission_denied without leaking credentials`, async () => {
    const { store } = factory.create();
    const secretToken = 'patrol-secret-token-xyz-999';
    await store.saveAgentNode({ agentId: 'h1', allowedMembers: ['owner'] });
    await store.upsertHost({
      hostId: 'h1',
      adapterType: 'copilot-cli',
      lastSeenAt: new Date(BASE_TIME).toISOString(),
      workspaceTree: [
        makeWorkspace('w1', 'acme/empty-ok'),
        makeWorkspace('w2', 'acme/private-404'),
        makeWorkspace('w3', 'acme/forbidden-403'),
        makeWorkspace('w4', 'acme/unauthorized-401'),
        makeWorkspace('w5', 'acme/ratelimit-403'),
        makeWorkspace('w6', 'acme/ratelimit-429'),
        makeWorkspace('w7', 'acme/timeout-repo'),
        makeWorkspace('w8', 'acme/truncated-repo'),
        makeWorkspace('w9', 'acme/redirect-repo'),
        makeWorkspace('w10', 'acme/cycle-repo'),
        makeWorkspace('w11', 'acme/ssrf-link-repo'),
      ],
    });

    const authHeadersByRepo = new Map();
    const fetchImpl = async (input, options) => {
      const url = new URL(input);
      const repo = `${url.pathname.split('/')[2]}/${url.pathname.split('/')[3]}`;
      authHeadersByRepo.set(repo, options.headers.Authorization || null);
      if (repo === 'acme/empty-ok') return Response.json([]);
      if (repo === 'acme/private-404') return Response.json({ message: `Not Found ${secretToken}` }, { status: 404 });
      if (repo === 'acme/forbidden-403') return Response.json({ message: `Resource not accessible ${secretToken}` }, { status: 403 });
      if (repo === 'acme/unauthorized-401') return Response.json({ message: 'Bad credentials' }, { status: 401 });
      if (repo === 'acme/ratelimit-403') {
        return Response.json({ message: 'API rate limit exceeded' }, { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
      }
      if (repo === 'acme/ratelimit-429') return Response.json({ message: 'Too many requests' }, { status: 429, headers: { 'retry-after': '60' } });
      if (repo === 'acme/timeout-repo') throw new DOMException(`Timed out ${secretToken}`, 'TimeoutError');
      if (repo === 'acme/truncated-repo') {
        const page = Number(url.searchParams.get('page') || 1);
        return Response.json([makePr(repo, page)], {
          headers: { Link: `<https://api.github.com/repos/${repo}/pulls?state=open&sort=created&direction=asc&per_page=1&page=${page + 1}>; rel="next"` },
        });
      }
      if (repo === 'acme/redirect-repo') return new Response('', { status: 302, headers: { Location: 'https://evil.invalid/steal' } });
      if (repo === 'acme/cycle-repo') {
        return Response.json([makePr(repo, 1)], {
          headers: { Link: `<${input}>; rel="next"` },
        });
      }
      if (repo === 'acme/ssrf-link-repo') {
        return Response.json([makePr(repo, 1)], {
          headers: { Link: '<https://evil.invalid/repos/acme/ssrf-link-repo/pulls?page=2>; rel="next"' },
        });
      }
      throw new Error(`Unexpected repo ${repo}`);
    };

    const res = await runPrGovernancePatrol({
      store,
      member: OWNER,
      nowMs: BASE_TIME,
      fetchImpl,
      perPage: 1,
      maxPagesPerRun: 2,
      respectSchedule: false,
      resolveToken: (r) => (r === 'acme/empty-ok' ? secretToken : ''),
    });

    assert.equal(res.ok, true);
    assert.equal(authHeadersByRepo.get('acme/empty-ok'), `Bearer ${secretToken}`);
    assert.equal(authHeadersByRepo.get('acme/private-404'), null);
    assert.doesNotMatch(JSON.stringify(res), new RegExp(secretToken));

    const byRepo = new Map(res.snapshot.repos.map((r) => [r.repo, r]));
    assert.equal(byRepo.get('acme/empty-ok').readbackState, 'complete');
    assert.equal(byRepo.get('acme/empty-ok').openPrCount, 0);

    for (const r of ['acme/private-404', 'acme/forbidden-403', 'acme/unauthorized-401']) {
      assert.equal(byRepo.get(r).readbackState, 'permission_denied', `${r} must be permission_denied`);
    }
    for (const r of ['acme/ratelimit-403', 'acme/ratelimit-429', 'acme/timeout-repo', 'acme/truncated-repo', 'acme/redirect-repo', 'acme/cycle-repo', 'acme/ssrf-link-repo']) {
      assert.equal(byRepo.get(r).readbackState, 'unreadable', `${r} must be unreadable`);
    }
    assert.equal(byRepo.get('acme/truncated-repo').truncated, true);
    assert.ok(byRepo.get('acme/truncated-repo').pageCheckpoint?.nextUrl);
    assert.equal(res.snapshot.summary.completeRepos, 1);
    assert.equal(res.snapshot.summary.permissionDeniedRepos, 3);
    assert.equal(res.snapshot.summary.unreadableRepos, 7);
  });

  test(`[${factory.name}] 2h / 24h / 48h unmanaged milestones, Ready 30m separate reminder, and no age-based closure`, async () => {
    const { store } = factory.create();
    await store.saveAgentNode({ agentId: 'h1', allowedMembers: ['owner'] });
    await store.upsertHost({
      hostId: 'h1',
      adapterType: 'copilot-cli',
      lastSeenAt: new Date(BASE_TIME).toISOString(),
      workspaceTree: [makeWorkspace('w1', 'acme/timing')],
    });

    let prReadySha = sha(10);
    let prReadyChecks = [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success' }];
    let prReadyTotal = 1;
    let includePr20 = true;

    const fetchImpl = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/repos/acme/timing/pulls') {
        const list = [
          makePr('acme/timing', 10, { draft: false, headSha: prReadySha }),
          makePr('acme/timing', 11, { draft: true, headSha: sha(11) }),
          makePr('acme/timing', 12, { draft: false, headSha: sha(12) }), // zero checks -> not gate-satisfied
          ...(includePr20 ? [makePr('acme/timing', 20, { draft: false, headSha: sha(20) })] : []),
        ];
        return Response.json(list);
      }
      const headSha = url.pathname.split('/')[5];
      if (headSha === prReadySha) {
        return Response.json({
          total_count: prReadyTotal,
          check_runs: prReadyChecks.map((c) => ({ ...c, head_sha: headSha })),
        });
      }
      if (headSha === sha(11)) {
        return Response.json({
          total_count: 1,
          check_runs: [{ id: 2, name: 'ci', head_sha: headSha, status: 'completed', conclusion: 'success' }],
        });
      }
      if (headSha === sha(12)) {
        return Response.json({ total_count: 0, check_runs: [] });
      }
      return Response.json({
        total_count: 1,
        check_runs: [{ id: 3, name: 'ci', head_sha: headSha, status: 'in_progress', conclusion: null }],
      });
    };

    const tick = (offsetMs) => runPrGovernancePatrol({
      store, member: OWNER, nowMs: BASE_TIME + offsetMs, fetchImpl, respectSchedule: false,
    });

    // t = 0: initial observation -> 0 alerts.
    let res = await tick(0);
    assert.equal(res.newAlerts.length, 0);
    assert.equal(res.snapshot.readyUnhandled.length, 0);

    // t = 29m59s: just below 30m -> still no Ready-30m alert.
    res = await tick(30 * MIN_MS - 1000);
    assert.equal(res.newAlerts.length, 0);
    assert.equal(res.snapshot.readyUnhandled.length, 0);

    // t = 30m: Ready + green PR #10 triggers ready_gate_30m separately; Draft #11, zero-checks #12, pending #20 do NOT.
    res = await tick(30 * MIN_MS);
    assert.equal(res.newAlerts.length, 1);
    assert.equal(res.newAlerts[0].alertType, 'ready_gate_30m');
    assert.equal(res.newAlerts[0].prNumber, 10);
    assert.equal(res.newTriageActionCount, 1);
    assert.deepEqual(res.snapshot.triageActions.map(({ milestone, recommendation, wakeSignal }) =>
      [milestone, recommendation, wakeSignal]), [['ready_gate_30m', 'review_unlinked_pr', null]]);
    assert.equal(res.snapshot.readyUnhandled.length, 1);
    assert.equal(res.snapshot.readyUnhandled[0].prNumber, 10);

    // t = 45m: deduplicated — no repeat ready_gate_30m alert.
    res = await tick(45 * MIN_MS);
    assert.equal(res.newAlerts.length, 0);
    assert.equal(res.snapshot.readyUnhandled.length, 1);

    // t = 1h59m59s: just below 2h -> no unmanaged milestone yet.
    res = await tick(2 * HOUR_MS - 1000);
    assert.equal(res.newAlerts.length, 0);

    // t = 2h: all 4 unmanaged PRs emit 2h milestone once.
    res = await tick(2 * HOUR_MS);
    assert.equal(res.newAlerts.length, 4);
    assert.ok(res.newAlerts.every((a) => a.alertType === 'unmanaged_milestone' && a.milestone === '2h'));
    assert.equal(res.newTriageActionCount, 4);

    // t = 2h15m: deduplicated — zero new alerts.
    res = await tick(2 * HOUR_MS + 15 * MIN_MS);
    assert.equal(res.newAlerts.length, 0);

    // PR #20 closes cleanly on GitHub -> removed on complete readback.
    includePr20 = false;
    res = await tick(3 * HOUR_MS);
    assert.equal(res.snapshot.pullRequests.some((p) => p.prNumber === 20), false);

    // New commit pushed to PR #10 -> ready_gate_30m timer resets for the new headSha.
    prReadySha = sha(10, 'b');
    res = await tick(3 * HOUR_MS + 15 * MIN_MS);
    assert.equal(res.snapshot.readyUnhandled.length, 0);
    res = await tick(3 * HOUR_MS + 45 * MIN_MS);
    assert.equal(res.newAlerts.length, 1);
    assert.equal(res.newAlerts[0].alertType, 'ready_gate_30m');
    assert.equal(res.newAlerts[0].headSha, prReadySha);

    // t = 24h: emits 24h milestone for remaining 3 open PRs.
    res = await tick(24 * HOUR_MS);
    assert.equal(res.newAlerts.length, 3);
    assert.ok(res.newAlerts.every((a) => a.milestone === '24h'));
    assert.equal(res.snapshot.triageActions.filter((a) => a.milestone === '24h').length, 3);

    // t = 48h: emits 48h milestone for remaining 3 open PRs.
    res = await tick(48 * HOUR_MS);
    assert.equal(res.newAlerts.length, 3);
    assert.ok(res.newAlerts.every((a) => a.milestone === '48h'));
    assert.equal(res.snapshot.triageActions.filter((a) => a.milestone === '48h').length, 3);

    // t = 720h (30 days): never closes PRs by age, never duplicates milestones.
    res = await tick(720 * HOUR_MS);
    assert.equal(res.newAlerts.length, 0);
    assert.equal(res.snapshot.pullRequests.length, 3);
    assert.equal(res.newTriageActionCount, 0);
  });

  test(`[${factory.name}] unknown states (unreadable, permission_denied, incomplete checks) pause timing and never count as continuous unmanaged`, async () => {
    const { store } = factory.create();
    await store.saveAgentNode({ agentId: 'h1', allowedMembers: ['owner'] });
    await store.upsertHost({
      hostId: 'h1',
      adapterType: 'copilot-cli',
      lastSeenAt: new Date(BASE_TIME).toISOString(),
      workspaceTree: [makeWorkspace('w1', 'acme/pause-repo')],
    });

    let mode = 'complete'; // 'complete' | 'unreadable' | 'permission_denied' | 'incomplete_checks'
    const fetchImpl = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/repos/acme/pause-repo/pulls') {
        if (mode === 'unreadable') return Response.json({ message: 'Server error' }, { status: 503 });
        if (mode === 'permission_denied') return Response.json({ message: 'Forbidden' }, { status: 403 });
        return Response.json([makePr('acme/pause-repo', 7, { draft: false, headSha: sha(7) })]);
      }
      if (mode === 'incomplete_checks') {
        // total_count > returned check_runs -> incomplete check readback.
        return Response.json({
          total_count: 5,
          check_runs: [{ id: 1, name: 'ci', head_sha: sha(7), status: 'completed', conclusion: 'success' }],
        });
      }
      return Response.json({
        total_count: 1,
        check_runs: [{ id: 1, name: 'ci', head_sha: sha(7), status: 'completed', conclusion: 'success' }],
      });
    };

    const tick = (offsetMs) => runPrGovernancePatrol({
      store, member: OWNER, nowMs: BASE_TIME + offsetMs, fetchImpl, respectSchedule: false,
    });

    // t = 0m: complete observation (0ms accumulated).
    let res = await tick(0);
    assert.equal(res.snapshot.pullRequests[0].unmanagedEvidenceMs, 0);
    assert.equal(res.snapshot.pullRequests[0].readyGateEvidenceMs, 0);

    // t = 15m: complete -> 15m evidenced unmanaged & 15m readyGate.
    res = await tick(15 * MIN_MS);
    assert.equal(res.snapshot.pullRequests[0].unmanagedEvidenceMs, 15 * MIN_MS);
    assert.equal(res.snapshot.pullRequests[0].readyGateEvidenceMs, 15 * MIN_MS);
    assert.equal(res.newAlerts.length, 0);

    // t = 30m -> 150m (2 hours wall-clock!): unreadable -> PR preserved, timing PAUSED, zero alerts!
    mode = 'unreadable';
    res = await tick(30 * MIN_MS);
    assert.equal(res.snapshot.pullRequests.length, 1, 'PR must not be dropped during unreadable readback');
    assert.equal(res.snapshot.pullRequests[0].timingPaused, true);
    assert.equal(res.snapshot.pullRequests[0].observationState, 'unreadable');
    assert.equal(res.snapshot.pullRequests[0].unmanagedEvidenceMs, 15 * MIN_MS);
    assert.equal(res.snapshot.pullRequests[0].readyGateEvidenceMs, 15 * MIN_MS);
    assert.equal(res.newAlerts.length, 0);

    // t = 150m: permission_denied -> still paused, still 15m evidenced!
    mode = 'permission_denied';
    res = await tick(150 * MIN_MS);
    assert.equal(res.snapshot.pullRequests[0].timingPaused, true);
    assert.equal(res.snapshot.pullRequests[0].observationState, 'permission_denied');
    assert.equal(res.snapshot.pullRequests[0].unmanagedEvidenceMs, 15 * MIN_MS);
    assert.equal(res.snapshot.pullRequests[0].readyGateEvidenceMs, 15 * MIN_MS);
    assert.equal(res.newAlerts.length, 0);

    // t = 210m: incomplete_checks -> still paused, still 15m evidenced!
    mode = 'incomplete_checks';
    res = await tick(210 * MIN_MS);
    assert.equal(res.snapshot.pullRequests[0].timingPaused, true);
    assert.equal(res.snapshot.pullRequests[0].observationState, 'incomplete_checks');
    assert.equal(res.snapshot.pullRequests[0].unmanagedEvidenceMs, 15 * MIN_MS);
    assert.equal(res.snapshot.pullRequests[0].readyGateEvidenceMs, 15 * MIN_MS);
    assert.equal(res.snapshot.paused.length, 1);
    assert.equal(res.newAlerts.length, 0);

    // t = 240m (4 hours wall-clock!): recovers to complete -> unknown window adds 0ms!
    mode = 'complete';
    res = await tick(240 * MIN_MS);
    assert.equal(res.snapshot.pullRequests[0].timingPaused, false);
    assert.equal(res.snapshot.pullRequests[0].unmanagedEvidenceMs, 15 * MIN_MS);
    assert.equal(res.snapshot.pullRequests[0].readyGateEvidenceMs, 15 * MIN_MS);
    assert.equal(res.newAlerts.length, 0);

    // t = 255m (+15m new complete evidence -> total 30m readyGate!): now Ready-30m fires, still no 2h milestone!
    res = await tick(255 * MIN_MS);
    assert.equal(res.snapshot.pullRequests[0].readyGateEvidenceMs, 30 * MIN_MS);
    assert.equal(res.snapshot.pullRequests[0].unmanagedEvidenceMs, 30 * MIN_MS);
    assert.equal(res.newAlerts.length, 1);
    assert.equal(res.newAlerts[0].alertType, 'ready_gate_30m');

    // t = 345m (+90m more complete evidence -> total 120m = 2h): now 2h milestone fires!
    res = await tick(345 * MIN_MS);
    assert.equal(res.snapshot.pullRequests[0].unmanagedEvidenceMs, 120 * MIN_MS);
    assert.equal(res.newAlerts.length, 1);
    assert.equal(res.newAlerts[0].milestone, '2h');
  });

  test(`[${factory.name}] cross-repo isolation, member ACL, and restart checkpoint deduplication`, async () => {
    const instance = factory.create();
    let store = instance.store;
    await seedStandardHosts(store);
    await store.createSession({
      sessionId: 'sm-owner',
      memberId: 'owner',
      hostId: 'shared',
      isSuperMaster: true,
    });
    // Active work order for acme/alpha#5 must NOT link acme/beta#5!
    await store.createWorkOrder('sm-owner', {
      workOrderId: 'wo-alpha-5',
      roomId: 'sm-owner',
      status: 'running',
      configSnapshot: { projectRepo: { repo: 'acme/alpha' } },
      mergeState: { status: 'merging', repo: 'acme/alpha', prNumber: 5, prUrl: 'https://github.com/acme/alpha/pull/5', headSha: sha(5) },
      createdAt: new Date(BASE_TIME - MIN_MS).toISOString(),
      updatedAt: new Date(BASE_TIME - MIN_MS).toISOString(),
    });

    const fetchImpl = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/repos/acme/alpha/pulls') {
        return Response.json([makePr('acme/alpha', 5, { draft: false, headSha: sha(5) })]);
      }
      if (url.pathname === '/repos/acme/beta/pulls') {
        return Response.json([makePr('acme/beta', 5, { draft: false, headSha: sha(55) })]);
      }
      if (url.pathname === '/repos/acme/hidden/pulls') {
        return Response.json([makePr('acme/hidden', 1, { draft: true, headSha: sha(1) })]);
      }
      if (url.pathname === '/repos/acme/gamma/pulls') {
        return Response.json({ message: 'Forbidden' }, { status: 403 });
      }
      if (url.pathname.endsWith('/check-runs')) {
        const headSha = url.pathname.split('/')[5];
        return Response.json({
          total_count: 1,
          check_runs: [{ id: 1, name: 'ci', head_sha: headSha, status: 'completed', conclusion: 'success' }],
        });
      }
      throw new Error(`Unexpected URL: ${input}`);
    };

    // Owner patrols all 4 GitHub repos (gitlab and nogit excluded).
    let res = await runPrGovernancePatrol({ store, member: OWNER, nowMs: BASE_TIME, fetchImpl, respectSchedule: false });
    assert.deepEqual(res.snapshot.repos.map((r) => r.repo), ['acme/alpha', 'acme/beta', 'acme/gamma', 'acme/hidden']);
    const alpha5 = res.snapshot.pullRequests.find((p) => p.repo === 'acme/alpha' && p.prNumber === 5);
    const beta5 = res.snapshot.pullRequests.find((p) => p.repo === 'acme/beta' && p.prNumber === 5);
    assert.equal(alpha5.ledgerState, 'linked');
    assert.equal(alpha5.governanceStatus, 'managed');
    assert.equal(beta5.ledgerState, 'unlinked');
    assert.equal(beta5.governanceStatus, 'pending_review');
    assert.equal(res.snapshot.repos.find((r) => r.repo === 'acme/gamma').readbackState, 'permission_denied');

    // Family member ONLY sees acme/alpha and acme/beta (never acme/hidden or acme/gamma).
    const famRes = await runPrGovernancePatrol({ store, member: FAMILY, nowMs: BASE_TIME, fetchImpl, respectSchedule: false });
    assert.deepEqual(famRes.snapshot.repos.map((r) => r.repo), ['acme/alpha', 'acme/beta']);
    assert.equal(famRes.snapshot.pullRequests.some((p) => p.repo === 'acme/hidden' || p.repo === 'acme/gamma'), false);

    // Advance owner 2h -> beta#5 and hidden#1 emit Ready-30m / 2h milestones; alpha#5 stays managed (0 alerts).
    res = await runPrGovernancePatrol({ store, member: OWNER, nowMs: BASE_TIME + 2 * HOUR_MS, fetchImpl, respectSchedule: false });
    assert.equal(res.newAlerts.some((a) => a.repo === 'acme/alpha'), false);
    assert.equal(res.newAlerts.filter((a) => a.repo === 'acme/beta' && a.milestone === '2h').length, 1);
    assert.equal(res.newAlerts.filter((a) => a.repo === 'acme/beta' && a.alertType === 'ready_gate_30m').length, 1);
    assert.equal(res.newAlerts.filter((a) => a.repo === 'acme/hidden' && a.milestone === '2h').length, 1);

    // Simulate cold restart (brand-new AzureStorageStore instance on same backing Table!).
    store = instance.restart(store);

    // Respects 15-minute schedule on restart: +10m is skipped (not_due).
    const skipped = await runPrGovernancePatrol({
      store, member: OWNER, nowMs: BASE_TIME + 2 * HOUR_MS + 10 * MIN_MS, fetchImpl, respectSchedule: true,
    });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.reason, 'not_due');

    // +15m after restart runs cleanly: ZERO duplicate alerts, exact preserved duration (2h15m)!
    const afterRestart = await runPrGovernancePatrol({
      store, member: OWNER, nowMs: BASE_TIME + 2 * HOUR_MS + 15 * MIN_MS, fetchImpl, respectSchedule: true,
    });
    assert.equal(afterRestart.skipped, false);
    assert.equal(afterRestart.newAlerts.length, 0);
    const beta5After = afterRestart.snapshot.pullRequests.find((p) => p.repo === 'acme/beta' && p.prNumber === 5);
    assert.equal(beta5After.unmanagedEvidenceMs, 2 * HOUR_MS + 15 * MIN_MS);
    assert.equal(beta5After.readyGateEvidenceMs, 2 * HOUR_MS + 15 * MIN_MS);

    // Revoke family access to acme/beta -> read-only snapshot immediately hides persisted acme/beta state.
    await store.saveAgentNode({
      agentId: 'shared',
      displayName: 'Shared',
      adapterType: 'copilot-cli',
      allowedMembers: ['owner', 'family'],
      hiddenWorkspaces: { family: ['ws-hidden', 'ws-beta'] },
    });
    const famSnap = await readPrGovernanceSnapshot({ store, member: FAMILY, nowMs: BASE_TIME + 3 * HOUR_MS });
    assert.deepEqual(famSnap.repos.map((r) => r.repo), ['acme/alpha']);
    assert.equal(famSnap.pullRequests.some((p) => p.repo === 'acme/beta'), false);
  });
}

for (const factory of createStoreFactoryList()) {
  test(`[${factory.name}] triage wake keeps one key and expiry across restart, head return and PR reopening`, async () => {
    const instance = factory.create();
    let { store } = instance;
    await seedStandardHosts(store);
    const repo = 'acme/alpha';
    const roomId = 'sm-triage';
    await store.createSession({ sessionId: roomId, memberId: 'owner', hostId: 'shared', isSuperMaster: true });
    await store.createWorkOrder(roomId, {
      workOrderId: 'wo-linked', roomId, status: 'completed',
      deliveryEvidence: { repo, prNumber: 1, headSha: sha(1) },
    });
    let open = true;
    let headSha = sha(1);
    const fetchImpl = async (input, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'manual');
      const { pathname } = new URL(input);
      if (pathname === `/repos/${repo}/pulls`) {
        return Response.json(open ? [makePr(repo, 1, { headSha })] : []);
      }
      assert.equal(pathname, `/repos/${repo}/commits/${headSha}/check-runs`);
      return Response.json({ total_count: 1, check_runs: [{ head_sha: headSha, status: 'completed', conclusion: 'success' }] });
    };
    const tick = (minutes) => runPrGovernancePatrol({
      store, member: OWNER, repoFilter: repo, nowMs: BASE_TIME + minutes * MIN_MS, fetchImpl, respectSchedule: false,
    });
    await tick(0);
    const first = await tick(30);
    const [item] = first.snapshot.triageActions;
    assert.equal(item.id, `pr_triage:${repo}#1:${headSha}:ready_gate_30m`);
    assert.equal(item.wakeSignal.expiresAt, new Date(BASE_TIME + 45 * MIN_MS).toISOString());
    store = instance.restart(store);
    const snapshot = await readPrGovernanceSnapshot({ store, member: OWNER, repoFilter: repo, nowMs: BASE_TIME + 31 * MIN_MS });
    assert.deepEqual(snapshot.wakeSignals, [item.wakeSignal]);
    await store.mutateWorkOrder(roomId, 'wo-linked', () => ({ patch: { batchAttempt: 2 } }));
    const changedGeneration = await readPrGovernanceSnapshot({
      store, member: OWNER, repoFilter: repo, nowMs: BASE_TIME + 31 * MIN_MS,
    });
    assert.equal(changedGeneration.wakeSignals.length, 0);
    assert.equal((await tick(31)).snapshot.wakeSignals.length, 0);
    assert.equal((await tick(45)).snapshot.wakeSignals.length, 0);
    headSha = sha(1, 'b');
    await tick(50);
    const changed = await tick(80);
    assert.equal(changed.newTriageActionCount, 1);
    assert.notEqual(changed.snapshot.triageActions[0].id, item.id);
    assert.deepEqual(changed.snapshot.triageActions[0].responsibility, { role: 'governance_review' });
    open = false;
    assert.equal((await tick(90)).snapshot.triageActions.length, 0);
    open = true;
    headSha = sha(1);
    await tick(100);
    const reopened = await tick(130);
    assert.equal(reopened.newTriageActionCount, 0);
    assert.equal(reopened.snapshot.triageActions[0].id, item.id);
    assert.equal(reopened.snapshot.wakeSignals.length, 0);
  });

  test(`[${factory.name}] same-head read-only probing pauses timing and stops at attempt or time limits`, async () => {
    const instance = factory.create();
    let { store } = instance;
    await seedStandardHosts(store);
    const repo = 'acme/alpha';
    let headSha = sha(1);
    let details = 0;
    const fetchImpl = async (input, options) => {
      assert.equal(options.method, 'GET');
      const { pathname } = new URL(input);
      if (pathname === `/repos/${repo}/pulls`) return Response.json([makePr(repo, 1, { headSha, mergeable: null })]);
      if (pathname === `/repos/${repo}/pulls/1`) {
        details += 1;
        // Even a clean result for a different head is unknown, not a basis for a Ready action.
        return Response.json(makePr(repo, 1, { headSha: sha(2) }));
      }
      return Response.json({ total_count: 1, check_runs: [{ head_sha: headSha, status: 'completed', conclusion: 'success' }] });
    };
    const tick = (minutes) => runPrGovernancePatrol({
      store, member: OWNER, repoFilter: repo, nowMs: BASE_TIME + minutes * MIN_MS, fetchImpl, respectSchedule: false,
    });
    const first = await tick(0);
    assert.equal(first.snapshot.blockedWork[0].category, 'pr_detail_mismatch');
    assert.equal(first.snapshot.blockedWork[0].probe.attempts, 1);
    store = instance.restart(store);
    await tick(5);
    assert.equal(details, 1);
    await tick(15);
    const exhausted = await tick(30);
    assert.equal(details, 3);
    assert.deepEqual(
      { ...exhausted.snapshot.blockedWork[0].probe },
      {
        source: 'pr_patrol', kind: 'mergeability', status: 'exhausted_unconfirmed', attempts: 3, maxAttempts: 3,
        deadlineAt: new Date(BASE_TIME + 45 * MIN_MS).toISOString(), nextCheckAt: null,
        lastCheckedAt: new Date(BASE_TIME + 30 * MIN_MS).toISOString(),
      },
    );
    const later = await tick(180);
    assert.equal(details, 3, 'no details after the budget is exhausted');
    assert.equal(later.snapshot.blockedWork[0].nextAction, 'inspect_unconfirmed_evidence');
    assert.equal(later.snapshot.pullRequests[0].unmanagedEvidenceMs, 0);
    assert.equal(later.snapshot.triageActions.length, 0);
    headSha = sha(2);
    const recovered = await tick(195);
    assert.equal(details, 4);
    assert.equal(recovered.snapshot.pullRequests[0].readyGateEvidenceMs, 0);
    assert.equal(recovered.snapshot.blockedWork.length, 0);
    headSha = sha(3);
    await tick(210);
    assert.equal(details, 5);
    const timedOut = await tick(255);
    assert.equal(details, 5);
    assert.equal(timedOut.snapshot.blockedWork[0].probe.attempts, 1);
    assert.equal(timedOut.snapshot.blockedWork[0].probe.status, 'exhausted_unconfirmed');
  });
}

test('Patch B: PR governance correlates visible Project Lead work and removes it when hidden', async () => {
  const store = new MemoryStore();
  await seedStandardHosts(store);
  const repo = 'acme/alpha';
  for (const [sessionId, extras] of [
    ['lead', {}], ['hidden-lead', {}], ['foreign-lead', { memberId: 'other' }],
    ['verifier', { isSuperMaster: true, sessionRole: 'super_master_verifier' }],
  ]) {
    await store.createSession({ sessionId, memberId: OWNER.memberId, hostId: 'shared',
      sessionRole: 'project_coordinator', projectRepo: { repo }, ...extras });
    if (sessionId === 'hidden-lead') await store.mutateSession(sessionId, () => ({ patch: { hidden: true } }));
    await store.createWorkOrder(sessionId, { workOrderId: sessionId, targetHostId: 'shared', status: 'running',
      deliveryEvidence: { repo, prNumber: 1, headSha: sha(1) } });
  }
  const fetchImpl = async (url) => new URL(url).pathname === `/repos/${repo}/pulls`
    ? Response.json([makePr(repo, 1)]) : Response.json({ total_count: 0, check_runs: [] });
  const opts = { store, member: OWNER, repoFilter: repo, nowMs: BASE_TIME };
  const scan = await runPrGovernancePatrol({ ...opts, fetchImpl, respectSchedule: false });
  assert.deepEqual(scan.snapshot.pullRequests[0].linkedWorkOrders.map(({ workOrderId }) => workOrderId), ['lead']);
  await store.mutateSession('lead', () => ({ patch: { hidden: true } }));
  const reread = await readPrGovernanceSnapshot(opts);
  assert.deepEqual(reread.pullRequests[0].linkedWorkOrders, []);
});

test('Blocked-as-Work uses exact evidence, reuses the work-order probe, and projects current ACL', async () => {
  const store = new MemoryStore();
  await seedStandardHosts(store);
  const repo = 'acme/alpha';
  const roomId = 'sm-family';
  await store.saveAgentNode({ agentId: 'target', allowedMembers: ['family'] });
  const member = { ...FAMILY, allowedHosts: ['shared', 'target'] };
  await store.createSession({ sessionId: roomId, memberId: member.memberId, hostId: 'shared', isSuperMaster: true });
  const order = (n, extras) => ({
    roomId, workOrderId: `wo-${n}`, targetHostId: 'target', status: 'blocked',
    deliveryEvidence: { repo, prNumber: n, headSha: sha(n) }, ...extras,
  });
  const incOrder = order(4, {});
  const probe = {
    status: 'inconclusive', attempts: 2, maxAttempts: 3,
    nextCheckAt: new Date(BASE_TIME + MIN_MS).toISOString(),
    deadlineAt: new Date(BASE_TIME + 3 * MIN_MS).toISOString(),
  };
  await Promise.all([
    order(1, {}), order(2, {}), order(3, {}),
    { ...incOrder, inconclusiveState: { ...probe, generationKey: workOrderGeneration(incOrder).key } },
    order(5, { pendingHumanApproval: true }),
    order(6, { pendingHumanApproval: true, headSha: sha(60) }),
    order(7, { status: 'running' }),
  ].map((o) => store.createWorkOrder(roomId, o)));
  const fetchImpl = async (input, options) => {
    assert.equal(options.method, 'GET');
    const { pathname } = new URL(input);
    if (pathname === `/repos/${repo}/pulls`) {
      return Response.json(Array.from({ length: 7 }, (_, index) =>
        makePr(repo, index + 1, { mergeable: index === 1 ? null : true })));
    }
    if (pathname === `/repos/${repo}/pulls/2`) {
      return Response.json({ ...makePr(repo, 2, { mergeable: false }), mergeable_state: 'dirty' });
    }
    const headSha = pathname.split('/')[5];
    if (headSha === sha(3)) return Response.json({ total_count: 0, check_runs: [] });
    return Response.json({
      total_count: 1,
      check_runs: [{
        head_sha: headSha, status: headSha === sha(7) ? 'in_progress' : 'completed',
        conclusion: headSha === sha(1) ? 'failure' : (headSha === sha(7) ? null : 'success'),
      }],
    });
  };
  const tick = (minutes) => runPrGovernancePatrol({
    store, member, repoFilter: repo, nowMs: BASE_TIME + minutes * MIN_MS, fetchImpl, respectSchedule: false,
  });
  const result = await tick(0);
  const byPr = new Map(result.snapshot.blockedWork.map((entry) => [entry.prNumber, entry]));
  assert.deepEqual([...byPr.values()].map(({ state, category }) => [state, category]), [
    ['needs_rework', 'ci_failed'], ['needs_rework', 'merge_conflict'], ['inconclusive', 'missing_evidence'],
    ['inconclusive', 'work_order_evidence'], ['human_decision', 'explicit_human_boundary'], ['in_progress', 'ci_pending'],
  ]);
  assert.deepEqual(byPr.get(4).probe, { ...probe, source: 'work_order_sweep' });
  assert.equal(byPr.get(5).responsibility.role, 'owner_approval');
  assert.equal(byPr.get(1).responsibility.workOrderId, 'wo-1');
  assert.equal((await store.getWorkOrder(roomId, 'wo-4')).inconclusiveState.attempts, 2);
  const due = await tick(120);
  assert.equal(due.snapshot.blockedWork[0].reviewDueAt, byPr.get(1).reviewDueAt);
  assert.ok(due.snapshot.wakeSignals.length > 0);
  await store.mutateWorkOrder(roomId, 'wo-4', () => ({ patch: { batchAttempt: 2 } }));
  const advanced = await readPrGovernanceSnapshot({ store, member, repoFilter: repo, nowMs: BASE_TIME + 121 * MIN_MS });
  assert.ok(!advanced.blockedWork.some((entry) => entry.prNumber === 4));
  await store.saveAgentNode({ agentId: 'target', allowedMembers: ['owner'] });
  const revoked = await readPrGovernanceSnapshot({ store, member, repoFilter: repo, nowMs: BASE_TIME + 121 * MIN_MS });
  assert.equal(revoked.pullRequests.length, 7);
  assert.equal(revoked.triageActions.length, 0);
  assert.equal(revoked.blockedWork.length, 0);
  assert.equal(revoked.wakeSignals.length, 0);
  assert.ok(revoked.pullRequests.every((pr) => pr.linkedWorkOrders.length === 0));
});

test('exhausted missing-check budget does not block mergeability read after CI recovers', async () => {
  const { store } = createAzureStore();
  await seedStandardHosts(store);
  const repo = 'acme/alpha';
  const roomId = 'sm-recovered';
  await store.createSession({ sessionId: roomId, memberId: 'owner', hostId: 'shared', isSuperMaster: true });
  await store.createWorkOrder(roomId, {
    roomId, workOrderId: 'wo-linked', status: 'completed',
    deliveryEvidence: { repo, prNumber: 1, headSha: sha(1) },
  });
  let ciRecovered = false;
  let details = 0;
  const fetchImpl = async (input) => {
    const { pathname } = new URL(input);
    if (pathname === `/repos/${repo}/pulls`) return Response.json([makePr(repo, 1, { mergeable: null })]);
    if (pathname === `/repos/${repo}/pulls/1`) {
      details += 1;
      return Response.json(makePr(repo, 1, { mergeable: ciRecovered ? true : null }));
    }
    return Response.json(ciRecovered
      ? { total_count: 1, check_runs: [{ head_sha: sha(1), status: 'completed', conclusion: 'success' }] }
      : { total_count: 0, check_runs: [] });
  };
  const tick = (minutes) => runPrGovernancePatrol({
    store, member: OWNER, repoFilter: repo, nowMs: BASE_TIME + minutes * MIN_MS, fetchImpl, respectSchedule: false,
  });
  await tick(0);
  await tick(15);
  const exhausted = await tick(30);
  assert.equal(exhausted.snapshot.blockedWork[0].probe.kind, 'evidence');
  assert.equal(exhausted.snapshot.blockedWork[0].probe.status, 'exhausted_unconfirmed');
  assert.equal(details, 0, 'a PR with no checks cannot spend the Ready probe budget');
  ciRecovered = true;
  const recovered = await tick(45);
  assert.equal(details, 1);
  assert.equal(recovered.snapshot.pullRequests[0].timingPaused, false);
  assert.equal(recovered.snapshot.blockedWork.length, 0);
  const ready = await tick(75);
  assert.equal(ready.snapshot.triageActions[0].milestone, 'ready_gate_30m');
});

test('mid-run interruption resumes remaining repos on cold restart without duplicating completed repo alerts', async () => {
  const backing = createAzureBacking();
  let { store } = createAzureStore(backing);
  await store.saveAgentNode({ agentId: 'h1', allowedMembers: ['owner'] });
  await store.upsertHost({
    hostId: 'h1',
    adapterType: 'copilot-cli',
    lastSeenAt: new Date(BASE_TIME).toISOString(),
    workspaceTree: [makeWorkspace('w1', 'acme/first'), makeWorkspace('w2', 'acme/second')],
  });

  let crashOnSecond = false;
  const requestedRepos = [];
  const fetchImpl = async (input) => {
    const url = new URL(input);
    const parts = url.pathname.split('/');
    const repo = `${parts[2]}/${parts[3]}`;
    if (url.pathname.endsWith('/pulls')) {
      requestedRepos.push(repo);
      if (crashOnSecond && repo === 'acme/second') {
        throw new Error('Simulated process crash mid-patrol');
      }
      return Response.json([makePr(repo, 1, { draft: false, headSha: sha(repo === 'acme/first' ? 1 : 2) })]);
    }
    const headSha = parts[5];
    return Response.json({
      total_count: 1,
      check_runs: [{ id: 1, name: 'ci', head_sha: headSha, status: 'completed', conclusion: 'success' }],
    });
  };

  // Baseline at t = 0.
  await runPrGovernancePatrol({ store, member: OWNER, nowMs: BASE_TIME, fetchImpl, respectSchedule: false });

  // At t = 2h, crash mid-run right after acme/first finishes (persisting its 2h + ready_gate_30m alerts).
  requestedRepos.length = 0;
  crashOnSecond = true;
  await assert.rejects(
    () => runPrGovernancePatrol({ store, member: OWNER, nowMs: BASE_TIME + 2 * HOUR_MS, fetchImpl, respectSchedule: false }),
    /Simulated process crash/,
  );

  // Cold restart with fresh store instance; while lease is still active (+1m), concurrent tick skips.
  store = createAzureStore(backing).store;
  const blocked = await runPrGovernancePatrol({
    store, member: OWNER, nowMs: BASE_TIME + 2 * HOUR_MS + MIN_MS, fetchImpl, respectSchedule: true,
  });
  assert.equal(blocked.skipped, true);
  assert.equal(blocked.reason, 'lease_active');

  // After lease expires (+5m), resumed tick skips already-completed acme/first and finishes acme/second!
  requestedRepos.length = 0;
  crashOnSecond = false;
  const resumed = await runPrGovernancePatrol({
    store, member: OWNER, nowMs: BASE_TIME + 2 * HOUR_MS + 5 * MIN_MS, fetchImpl, respectSchedule: true,
  });
  assert.equal(resumed.skipped, false);
  assert.deepEqual(requestedRepos, ['acme/second']);
  assert.equal(resumed.newAlerts.every((a) => a.repo === 'acme/second'), true);
  assert.equal(resumed.newAlerts.filter((a) => a.milestone === '2h').length, 1);
  assert.equal(resumed.newAlerts.filter((a) => a.alertType === 'ready_gate_30m').length, 1);
  assert.equal(resumed.snapshot.cursor.interrupted, false);
});

test('HTTP GET/POST /api/super-master/pr-governance enforces auth, ACL, read-only GET, and 15m timer sweep', async (t) => {
  setEnv(t, {
    HUB_SESSION_SECRET: 'pr-governance-http-test-secret-1234',
    HUB_HOST_TOKENS_JSON: JSON.stringify({ shared: 'shared-host-token', 'private-host': 'priv-token' }),
    HUB_MEMBERS_JSON: JSON.stringify([OWNER, FAMILY]),
  });
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  await seedStandardHosts(store);
  await store.createSession({ sessionId: 'sm-family', memberId: 'family', hostId: 'shared', isSuperMaster: true });
  await store.createSession({
    sessionId: 'sm-verifier', memberId: 'family', hostId: 'shared', isSuperMaster: true, sessionRole: 'super_master_verifier',
  });

  const ownerCookie = `hub_session=${signSessionToken('owner')}`;
  const familyCookie = `hub_session=${signSessionToken('family')}`;
  let fetchCount = 0;
  const fetchImpl = async (input) => {
    fetchCount += 1;
    const url = new URL(input);
    const repo = `${url.pathname.split('/')[2]}/${url.pathname.split('/')[3]}`;
    if (url.pathname.endsWith('/pulls')) {
      return Response.json([makePr(repo, 3, { draft: true, headSha: sha(3) })]);
    }
    const headSha = url.pathname.split('/')[5];
    return Response.json({
      total_count: 1,
      check_runs: [{ id: 1, name: 'ci', head_sha: headSha, status: 'completed', conclusion: 'success' }],
    });
  };

  // Unauthenticated -> 401
  assert.equal((await handlePrGovernanceGet({ url: 'http://localhost/api/super-master/pr-governance', headers: {} }, { store })).status, 401);
  assert.equal((await handlePrGovernanceRun({ url: 'http://localhost/api/super-master/pr-governance', headers: {} }, { store, fetchImpl })).status, 401);

  // Invalid repo -> 400; hidden or restricted repo -> 403 without touching GitHub
  assert.equal((await handlePrGovernanceGet({
    url: 'http://localhost/api/super-master/pr-governance?repo=https://bad.invalid/x',
    headers: { cookie: familyCookie },
  }, { store })).status, 400);
  assert.equal((await handlePrGovernanceGet({
    url: 'http://localhost/api/super-master/pr-governance?repo=acme/hidden',
    headers: { cookie: familyCookie },
  }, { store })).status, 403);
  assert.equal((await handlePrGovernanceRun({
    method: 'POST',
    url: 'http://localhost/api/super-master/pr-governance',
    headers: { cookie: familyCookie },
    async text() { return JSON.stringify({ repo: 'acme/gamma' }); },
  }, { store, fetchImpl })).status, 403);
  assert.equal((await handlePrGovernanceRun({
    method: 'POST',
    url: 'http://localhost/api/super-master/pr-governance',
    headers: { cookie: familyCookie },
    async text() { return '{invalid json'; },
  }, { store, fetchImpl })).status, 400);
  assert.equal(fetchCount, 0);

  // GET before any patrol is strictly read-only (0 GitHub calls).
  const initialGet = await handlePrGovernance({
    method: 'GET',
    url: 'http://localhost/api/super-master/pr-governance',
    headers: { cookie: ownerCookie },
  }, { store, nowMs: BASE_TIME });
  assert.equal(initialGet.status, 200);
  assert.equal(initialGet.headers['Cache-Control'], 'no-store');
  assert.equal(initialGet.jsonBody.summary.unpatrolledRepos, 4);
  assert.equal(fetchCount, 0);

  // Controlled POST triggers one zero-model patrol cycle for family's authorized repo.
  const postRes = await handlePrGovernance({
    method: 'POST',
    url: 'http://localhost/api/super-master/pr-governance',
    headers: { cookie: familyCookie },
    async text() { return JSON.stringify({ repo: 'acme/alpha' }); },
  }, { store, fetchImpl, nowMs: BASE_TIME });
  assert.equal(postRes.status, 200);
  assert.equal(postRes.jsonBody.repos.length, 1);
  assert.equal(postRes.jsonBody.repos[0].repo, 'acme/alpha');
  assert.equal(postRes.jsonBody.pullRequests.length, 1);
  assert.ok(fetchCount >= 2);

  // Super Master host auth works for main session, blocked for verifier role and wrong host.
  const hostHeaders = { authorization: 'Bearer shared-host-token', 'x-hub-host-id': 'shared' };
  const hostGet = await handlePrGovernanceGet({
    url: 'http://localhost/api/super-master/pr-governance?superMasterSessionId=sm-family&repo=acme/alpha',
    headers: hostHeaders,
  }, { store, nowMs: BASE_TIME });
  assert.equal(hostGet.status, 200);
  assert.equal(hostGet.jsonBody.pullRequests.length, 1);

  assert.equal((await handlePrGovernanceGet({
    url: 'http://localhost/api/super-master/pr-governance?superMasterSessionId=sm-verifier',
    headers: hostHeaders,
  }, { store, nowMs: BASE_TIME })).status, 403);
  assert.equal((await handlePrGovernanceGet({
    url: 'http://localhost/api/super-master/pr-governance?superMasterSessionId=sm-family',
    headers: { authorization: 'Bearer priv-token', 'x-hub-host-id': 'private-host' },
  }, { store, nowMs: BASE_TIME })).status, 403);

  // 15-minute timer sweep executes for members with visible repos and respects cadence.
  const tick1 = await runPrGovernancePatrolTick({ store, nowMs: BASE_TIME + PATROL_INTERVAL_MS, fetchImpl });
  assert.equal(tick1.ok, true);
  assert.equal(tick1.runsExecuted, 2);
  const tick2 = await runPrGovernancePatrolTick({ store, nowMs: BASE_TIME + PATROL_INTERVAL_MS + 5 * MIN_MS, fetchImpl });
  assert.equal(tick2.runsExecuted, 0);
  assert.equal(tick2.runsSkipped, 2);
});

test('multi-page check-runs, truncated->complete recovery, and linked awaiting_l3_approval Ready 30m reminder', async () => {
  const { store } = createAzureStore();
  await store.saveAgentNode({ agentId: 'h1', allowedMembers: ['owner'] });
  await store.upsertHost({
    hostId: 'h1',
    adapterType: 'copilot-cli',
    lastSeenAt: new Date(BASE_TIME).toISOString(),
    workspaceTree: [makeWorkspace('w1', 'acme/checks-repo')],
  });
  await store.createSession({ sessionId: 'sm-owner', memberId: 'owner', hostId: 'h1', isSuperMaster: true });
  await store.createWorkOrder('sm-owner', {
    workOrderId: 'wo-l3-pr1',
    roomId: 'sm-owner',
    status: 'completed',
    verificationStrategy: 'hub_unified_premerge',
    verificationStatus: 'escalated',
    headSha: sha(1),
    configSnapshot: { projectRepo: { repo: 'acme/checks-repo' } },
    mergeState: {
      status: 'awaiting_l3_approval',
      repo: 'acme/checks-repo',
      prNumber: 1,
      prUrl: 'https://github.com/acme/checks-repo/pull/1',
      headSha: sha(1),
    },
    createdAt: new Date(BASE_TIME - HOUR_MS).toISOString(),
    updatedAt: new Date(BASE_TIME - HOUR_MS).toISOString(),
  });

  const prs = [makePr('acme/checks-repo', 1, { draft: false, headSha: sha(1) }), makePr('acme/checks-repo', 2, { draft: true, headSha: sha(2) })];
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/repos/acme/checks-repo/pulls') {
      const page = Number(url.searchParams.get('page') || 1);
      const perPage = Number(url.searchParams.get('per_page') || 100);
      const slice = prs.slice((page - 1) * perPage, page * perPage);
      const hasNext = page * perPage < prs.length;
      return Response.json(slice, {
        headers: hasNext
          ? { Link: `<https://api.github.com/repos/acme/checks-repo/pulls?state=open&sort=created&direction=asc&per_page=${perPage}&page=${page + 1}>; rel="next"` }
          : {},
      });
    }
    const headSha = url.pathname.split('/')[5];
    const page = Number(url.searchParams.get('page') || 1);
    if (headSha === sha(1)) {
      // Two pages of check-runs totaling 2 successful checks.
      if (page === 1) {
        return Response.json({
          total_count: 2,
          check_runs: [{ id: 101, name: 'api-unit', head_sha: headSha, status: 'completed', conclusion: 'success' }],
        }, {
          headers: { Link: `<https://api.github.com/repos/acme/checks-repo/commits/${headSha}/check-runs?per_page=1&filter=latest&page=2>; rel="next"` },
        });
      }
      return Response.json({
        total_count: 2,
        check_runs: [{ id: 102, name: 'adapters-guardrails', head_sha: headSha, status: 'completed', conclusion: 'success' }],
      });
    }
    return Response.json({ total_count: 0, check_runs: [] });
  };

  // t = 0: full complete readback with 2-page check-runs!
  let res = await runPrGovernancePatrol({
    store, member: OWNER, nowMs: BASE_TIME, fetchImpl, respectSchedule: false, perPage: 1, maxPagesPerRun: 5, checkPerPage: 1,
  });
  assert.equal(res.snapshot.repos[0].readbackState, 'complete');
  assert.equal(res.snapshot.pullRequests.length, 2);
  const pr1 = res.snapshot.pullRequests.find((p) => p.prNumber === 1);
  assert.equal(pr1.ledgerState, 'linked');
  assert.equal(pr1.governanceStatus, 'unmanaged');
  assert.equal(pr1.ciStatus, 'passed');
  assert.equal(pr1.gateSatisfied, true);

  // t = 15m: truncated pagination (maxPagesPerRun=1) -> unreadable, pageCheckpoint saved, PRs preserved & paused!
  res = await runPrGovernancePatrol({
    store, member: OWNER, nowMs: BASE_TIME + 15 * MIN_MS, fetchImpl, respectSchedule: false, perPage: 1, maxPagesPerRun: 1, checkPerPage: 1,
  });
  assert.equal(res.snapshot.repos[0].readbackState, 'unreadable');
  assert.equal(res.snapshot.repos[0].reason, 'truncated');
  assert.ok(res.snapshot.cursor.pageCheckpoint?.nextUrl);
  assert.equal(res.snapshot.pullRequests.length, 2);
  assert.equal(res.snapshot.pullRequests[0].timingPaused, true);
  assert.equal(res.snapshot.pullRequests[0].readyGateEvidenceMs, 0);

  // t = 30m: recover to complete -> pageCheckpoint clears, unknown gap adds 0ms.
  res = await runPrGovernancePatrol({
    store, member: OWNER, nowMs: BASE_TIME + 30 * MIN_MS, fetchImpl, respectSchedule: false, perPage: 1, maxPagesPerRun: 5, checkPerPage: 1,
  });
  assert.equal(res.snapshot.repos[0].readbackState, 'complete');
  assert.equal(res.snapshot.cursor.pageCheckpoint, null);
  assert.equal(res.newAlerts.length, 0);

  // t = 60m (+30m complete evidence after recovery) -> awaiting_l3_approval Ready PR #1 surfaces in readyUnhandled!
  res = await runPrGovernancePatrol({
    store, member: OWNER, nowMs: BASE_TIME + 60 * MIN_MS, fetchImpl, respectSchedule: false, perPage: 1, maxPagesPerRun: 5, checkPerPage: 1,
  });
  assert.equal(res.newAlerts.length, 1);
  assert.equal(res.newAlerts[0].alertType, 'ready_gate_30m');
  assert.equal(res.newAlerts[0].prNumber, 1);
  assert.equal(res.newAlerts[0].ledgerState, 'linked');
  assert.equal(res.newAlerts[0].recommendedAction, 'ready_pr_needs_disposition');
  assert.equal(res.snapshot.readyUnhandled.length, 1);
});

test('Critic regressions: real GitHub /repositories/<id> Link pagination, repo-ID mismatch & userinfo rejection', async () => {
  const { store } = createAzureStore();
  await store.saveAgentNode({ agentId: 'h1', allowedMembers: ['owner'] });
  await store.upsertHost({
    hostId: 'h1',
    adapterType: 'copilot-cli',
    lastSeenAt: new Date(BASE_TIME).toISOString(),
    workspaceTree: [
      makeWorkspace('w1', 'acme/numeric-ok'),
      makeWorkspace('w2', 'acme/numeric-mismatch'),
      makeWorkspace('w3', 'acme/userinfo-link'),
    ],
  });

  const makeRepoPr = (repo, number, repoId) => {
    const base = makePr(repo, number, { draft: false, headSha: sha(number) });
    base.base.repo.id = repoId;
    return base;
  };

  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/repos/acme/numeric-ok/pulls') {
      return Response.json([makeRepoPr('acme/numeric-ok', 1, 1494886019)], {
        headers: { Link: '<https://api.github.com/repositories/1494886019/pulls?state=open&per_page=1&page=2>; rel="next"' },
      });
    }
    if (url.pathname === '/repositories/1494886019/pulls') {
      return Response.json([makeRepoPr('acme/numeric-ok', 2, 1494886019)]);
    }
    if (url.pathname === `/repos/acme/numeric-ok/commits/${sha(1)}/check-runs`) {
      return Response.json({
        total_count: 2,
        check_runs: [{ id: 1, name: 'ci-1', head_sha: sha(1), status: 'completed', conclusion: 'success' }],
      }, {
        headers: { Link: `<https://api.github.com/repositories/1494886019/commits/${sha(1)}/check-runs?per_page=1&filter=latest&page=2>; rel="next"` },
      });
    }
    if (url.pathname === `/repositories/1494886019/commits/${sha(1)}/check-runs`) {
      return Response.json({
        total_count: 2,
        check_runs: [{ id: 2, name: 'ci-2', head_sha: sha(1), status: 'completed', conclusion: 'success' }],
      });
    }
    if (url.pathname === `/repos/acme/numeric-ok/commits/${sha(2)}/check-runs`) {
      return Response.json({
        total_count: 1,
        check_runs: [{ id: 3, name: 'ci', head_sha: sha(2), status: 'completed', conclusion: 'success' }],
      });
    }
    if (url.pathname === '/repos/acme/numeric-mismatch/pulls') {
      return Response.json([makeRepoPr('acme/numeric-mismatch', 1, 1001)], {
        headers: { Link: '<https://api.github.com/repositories/9999/pulls?state=open&per_page=1&page=2>; rel="next"' },
      });
    }
    if (url.pathname === '/repos/acme/userinfo-link/pulls') {
      return Response.json([makeRepoPr('acme/userinfo-link', 1, 1002)], {
        headers: { Link: '<https://user:pass@api.github.com/repos/acme/userinfo-link/pulls?page=2>; rel="next"' },
      });
    }
    throw new Error(`Unexpected URL: ${input}`);
  };

  const res = await runPrGovernancePatrol({ store, member: OWNER, nowMs: BASE_TIME, fetchImpl, respectSchedule: false, perPage: 1 });
  const byRepo = new Map(res.snapshot.repos.map((r) => [r.repo, r]));
  assert.equal(byRepo.get('acme/numeric-ok').readbackState, 'complete');
  assert.equal(byRepo.get('acme/numeric-ok').pagesFetched, 2);
  assert.equal(byRepo.get('acme/numeric-ok').openPrCount, 2);
  const okPr1 = res.snapshot.pullRequests.find((p) => p.repo === 'acme/numeric-ok' && p.prNumber === 1);
  assert.equal(okPr1.ciStatus, 'passed');
  assert.equal(okPr1.ciSummary.total, 2);
  assert.equal(byRepo.get('acme/numeric-mismatch').readbackState, 'unreadable');
  assert.equal(byRepo.get('acme/numeric-mismatch').reason, 'invalid_pagination_link');
  assert.equal(byRepo.get('acme/userinfo-link').readbackState, 'unreadable');
  assert.equal(byRepo.get('acme/userinfo-link').reason, 'invalid_pagination_link');
});

test('Critic regressions: session.projectRepo cannot bypass workspace ACL, disabled host token blocked, and revoked cursor hidden', async (t) => {
  const secretToken = 'private-owner-token-should-never-be-sent';
  setEnv(t, {
    HUB_SESSION_SECRET: 'pr-governance-acl-regression-secret',
    HUB_HOST_TOKENS_JSON: JSON.stringify({ shared: 'shared-tok', disabled: 'disabled-tok' }),
    HUB_MEMBERS_JSON: JSON.stringify([OWNER, FAMILY]),
    HUB_GITHUB_PREMERGE_READ_REPO: 'acme/gamma',
    HUB_GITHUB_PREMERGE_READ_TOKEN: secretToken,
  });
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  await seedStandardHosts(store);
  await store.saveAgentNode({ agentId: 'disabled', allowedMembers: ['owner', 'family'], enabled: false });
  await store.upsertHost({
    hostId: 'disabled',
    adapterType: 'copilot-cli',
    lastSeenAt: new Date(BASE_TIME).toISOString(),
    workspaceTree: [makeWorkspace('ws-dis', 'acme/disabled-repo')],
  });
  await store.createSession({ sessionId: 'sm-disabled', memberId: 'owner', hostId: 'disabled', isSuperMaster: true });
  // Family creates a room pointing to owner-only repo acme/gamma via user-writable projectRepo.
  await store.createSession({
    sessionId: 'room-forged',
    memberId: 'family',
    hostId: 'shared',
    kind: 'room',
    participants: ['shared'],
    projectRepo: { repo: 'acme/gamma' },
  });

  const familyCookie = `hub_session=${signSessionToken('family')}`;
  let githubCalls = 0;
  const fetchImpl = async () => {
    githubCalls += 1;
    return Response.json([]);
  };

  // Family still gets 403 for acme/gamma and zero GitHub calls are made.
  const deniedGet = await handlePrGovernanceGet({
    url: 'http://localhost/api/super-master/pr-governance?repo=acme/gamma',
    headers: { cookie: familyCookie },
  }, { store, nowMs: BASE_TIME });
  assert.equal(deniedGet.status, 403);
  const deniedPost = await handlePrGovernanceRun({
    method: 'POST',
    url: 'http://localhost/api/super-master/pr-governance',
    headers: { cookie: familyCookie },
    async text() { return JSON.stringify({ repo: 'acme/gamma' }); },
  }, { store, fetchImpl, nowMs: BASE_TIME });
  assert.equal(deniedPost.status, 403);
  assert.equal(githubCalls, 0);

  // Disabled host authenticating via HUB_HOST_TOKENS_JSON is rejected BEFORE session lookup (no session oracle).
  const disabledHostGet = await handlePrGovernanceGet({
    url: 'http://localhost/api/super-master/pr-governance?superMasterSessionId=nonexistent-session',
    headers: { authorization: 'Bearer disabled-tok', 'x-hub-host-id': 'disabled' },
  }, { store, nowMs: BASE_TIME });
  assert.equal(disabledHostGet.status, 403);
  assert.equal(disabledHostGet.jsonBody.code, 'HOST_DISABLED');

  // After family patrols acme/alpha + acme/beta and loses acme/beta access, cursor.repoCursor must not leak acme/beta.
  await runPrGovernancePatrol({ store, member: FAMILY, nowMs: BASE_TIME, fetchImpl, respectSchedule: false });
  await store.saveAgentNode({
    agentId: 'shared',
    displayName: 'Shared',
    adapterType: 'copilot-cli',
    allowedMembers: ['owner', 'family'],
    hiddenWorkspaces: { family: ['ws-hidden', 'ws-beta'] },
  });
  const snapAfterRevoke = await readPrGovernanceSnapshot({ store, member: FAMILY, nowMs: BASE_TIME + MIN_MS });
  assert.equal(snapAfterRevoke.cursor.repoCursor, null);
  assert.equal(snapAfterRevoke.cursor.pageCheckpoint, null);
});

test('Critic regressions: mid-body response.json() timeout, cross-repo order guard, acceptedDelivery.precheck.prReady, and dedup on check re-run & lease loss', async () => {
  const { store } = createAzureStore();
  await store.saveAgentNode({
    agentId: 'h1',
    allowedMembers: ['owner', 'family'],
    hiddenWorkspaces: { family: ['ws-secret-dup'] },
  });
  await store.upsertHost({
    hostId: 'h1',
    adapterType: 'copilot-cli',
    lastSeenAt: new Date(BASE_TIME).toISOString(),
    workspaceTree: [
      makeWorkspace('ws-a', 'acme/alpha'),
      makeWorkspace('ws-b', 'acme/beta'),
    ],
  });
  await store.createSession({ sessionId: 'sm-owner', memberId: 'owner', hostId: 'h1', isSuperMaster: true });

  // Order bound to acme/alpha with cross-repo deliveryEvidence claiming acme/beta#5 MUST NOT link acme/beta#5!
  await store.createWorkOrder('sm-owner', {
    workOrderId: 'wo-cross',
    roomId: 'sm-owner',
    status: 'running',
    configSnapshot: { projectRepo: { repo: 'acme/alpha' } },
    deliveryEvidence: { state: 'pr_ready', repo: 'acme/beta', prNumber: 5, prUrl: 'https://github.com/acme/beta/pull/5', headSha: sha(5) },
    createdAt: new Date(BASE_TIME - MIN_MS).toISOString(),
    updatedAt: new Date(BASE_TIME - MIN_MS).toISOString(),
  });
  // Active order holding PR #7 solely under acceptedDelivery.precheck.prReady (verificationPrecheck cleared) MUST link acme/alpha#7!
  await store.createWorkOrder('sm-owner', {
    workOrderId: 'wo-accepted-nested',
    roomId: 'sm-owner',
    status: 'running',
    verificationPrecheck: null,
    configSnapshot: { projectRepo: { repo: 'acme/alpha' } },
    acceptedDelivery: {
      precheck: {
        prReady: { repo: 'acme/alpha', prNumber: 7, prUrl: 'https://github.com/acme/alpha/pull/7', headSha: sha(7) },
      },
    },
    createdAt: new Date(BASE_TIME - MIN_MS).toISOString(),
    updatedAt: new Date(BASE_TIME - MIN_MS).toISOString(),
  });

  // 1) Mid-body TimeoutError during response.json() marks repo unreadable cleanly and releases lease.
  const midBodyTimeoutFetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/repos/acme/alpha/pulls') {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        async json() { throw new DOMException('Body stream timed out', 'TimeoutError'); },
      };
    }
    return Response.json([]);
  };
  const timeoutRes = await runPrGovernancePatrol({
    store, member: OWNER, nowMs: BASE_TIME, fetchImpl: midBodyTimeoutFetch, respectSchedule: false,
  });
  assert.equal(timeoutRes.ok, true);
  assert.equal(timeoutRes.snapshot.cursor.leaseActive, false);
  assert.equal(timeoutRes.snapshot.cursor.interrupted, false);
  assert.equal(timeoutRes.snapshot.repos.find((r) => r.repo === 'acme/alpha').readbackState, 'unreadable');
  assert.equal(timeoutRes.snapshot.repos.find((r) => r.repo === 'acme/alpha').reason, 'timeout');

  // 2) Cross-repo contamination blocked, acceptedDelivery.precheck.prReady linked, and transient CI re-run does NOT duplicate ready_gate_30m!
  let betaCheckStatus = 'passed'; // 'passed' | 'pending'
  const normalFetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/repos/acme/alpha/pulls') {
      return Response.json([makePr('acme/alpha', 7, { draft: false, headSha: sha(7) })]);
    }
    if (url.pathname === '/repos/acme/beta/pulls') {
      return Response.json([makePr('acme/beta', 5, { draft: false, headSha: sha(5) })]);
    }
    const headSha = url.pathname.split('/')[5];
    if (headSha === sha(5) && betaCheckStatus === 'pending') {
      return Response.json({
        total_count: 1,
        check_runs: [{ id: 1, name: 'ci', head_sha: headSha, status: 'in_progress', conclusion: null }],
      });
    }
    return Response.json({
      total_count: 1,
      check_runs: [{ id: 1, name: 'ci', head_sha: headSha, status: 'completed', conclusion: 'success' }],
    });
  };

  let res = await runPrGovernancePatrol({ store, member: OWNER, nowMs: BASE_TIME + 15 * MIN_MS, fetchImpl: normalFetch, respectSchedule: false });
  const alpha7 = res.snapshot.pullRequests.find((p) => p.repo === 'acme/alpha' && p.prNumber === 7);
  const beta5 = res.snapshot.pullRequests.find((p) => p.repo === 'acme/beta' && p.prNumber === 5);
  assert.equal(alpha7.ledgerState, 'linked');
  assert.equal(alpha7.governanceStatus, 'managed');
  assert.equal(beta5.ledgerState, 'unlinked', 'acme/alpha order must never link acme/beta#5');
  assert.equal(beta5.governanceStatus, 'pending_review');

  // +30m -> beta#5 emits ready_gate_30m once.
  res = await runPrGovernancePatrol({ store, member: OWNER, nowMs: BASE_TIME + 45 * MIN_MS, fetchImpl: normalFetch, respectSchedule: false });
  assert.equal(res.newAlerts.filter((a) => a.alertType === 'ready_gate_30m').length, 1);

  // Transient CI check re-run (in_progress) at +60m, then green again at +75m -> +105m (+30m green again on SAME headSha).
  betaCheckStatus = 'pending';
  res = await runPrGovernancePatrol({ store, member: OWNER, nowMs: BASE_TIME + 60 * MIN_MS, fetchImpl: normalFetch, respectSchedule: false });
  assert.equal(res.snapshot.readyUnhandled.length, 0);
  betaCheckStatus = 'passed';
  res = await runPrGovernancePatrol({ store, member: OWNER, nowMs: BASE_TIME + 75 * MIN_MS, fetchImpl: normalFetch, respectSchedule: false });
  assert.equal(res.newAlerts.length, 0);
  res = await runPrGovernancePatrol({ store, member: OWNER, nowMs: BASE_TIME + 105 * MIN_MS, fetchImpl: normalFetch, respectSchedule: false });
  assert.equal(res.newAlerts.filter((a) => a.alertType === 'ready_gate_30m').length, 0, 'same (streakId, headSha) must never re-emit duplicate ready_gate_30m');
  assert.equal(res.snapshot.readyUnhandled.length, 1);

  // 3) Lease loss fencing: if another worker steals an expired lease mid-run, the stale worker aborts without writing subsequent repos!
  let secondRepoFetchedByStale = false;
  const racingFetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/repos/acme/alpha/pulls') {
      // Simulate worker 2 claiming the lease after expiry (+10m) while worker 1 is mid-fetch!
      const worker2 = await runPrGovernancePatrol({
        store, member: OWNER, nowMs: BASE_TIME + 200 * MIN_MS + 10 * MIN_MS, fetchImpl: normalFetch, respectSchedule: false,
      });
      assert.equal(worker2.ok, true);
      return Response.json([makePr('acme/alpha', 7, { draft: false, headSha: sha(7) })]);
    }
    if (url.pathname === '/repos/acme/beta/pulls') {
      secondRepoFetchedByStale = true;
    }
    return Response.json([]);
  };
  const staleRes = await runPrGovernancePatrol({
    store, member: OWNER, nowMs: BASE_TIME + 200 * MIN_MS, fetchImpl: racingFetch, respectSchedule: false,
  });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.skipped, true);
  assert.equal(staleRes.reason, 'lease_lost');
  assert.equal(secondRepoFetchedByStale, false);
});

test('Critic R2 regressions: appends[].deliveryEvidence linkage, expired lease abort without writes, check-runs total upper bound, and repoFilter checkpoint clear', async () => {
  const { store } = createAzureStore();
  await store.saveAgentNode({ agentId: 'h1', allowedMembers: ['owner'] });
  await store.upsertHost({
    hostId: 'h1',
    adapterType: 'copilot-cli',
    lastSeenAt: new Date(BASE_TIME).toISOString(),
    workspaceTree: [makeWorkspace('ws-a', 'acme/append-repo')],
  });
  await store.createSession({ sessionId: 'sm-owner', memberId: 'owner', hostId: 'h1', isSuperMaster: true });
  await store.createWorkOrder('sm-owner', {
    workOrderId: 'wo-append-42',
    roomId: 'sm-owner',
    status: 'completed',
    verificationStatus: 'verifying',
    verificationPrecheck: null,
    deliveryEvidence: null,
    configSnapshot: { projectRepo: { repo: 'acme/append-repo' } },
    appends: [
      {
        appendId: 'a1',
        status: 'completed',
        deliveryEvidence: {
          state: 'pr_ready',
          repo: 'acme/append-repo',
          prNumber: 42,
          prUrl: 'https://github.com/acme/append-repo/pull/42',
          headSha: sha(42),
        },
      },
    ],
    createdAt: new Date(BASE_TIME - MIN_MS).toISOString(),
    updatedAt: new Date(BASE_TIME - MIN_MS).toISOString(),
  });

  // 1) Lease expiring during slow fetch aborts cleanly before writing any PR or repo row.
  let fakeWall = BASE_TIME;
  const expiredLeaseRes = await runPrGovernancePatrol({
    store,
    member: OWNER,
    nowMs: BASE_TIME,
    respectSchedule: false,
    wallClock: () => fakeWall,
    fetchImpl: async (input) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/pulls')) {
        fakeWall += 5 * MIN_MS; // Exceeds 4-minute PATROL_LEASE_MS before any writes!
        return Response.json([makePr('acme/append-repo', 42, { draft: false, headSha: sha(42) })]);
      }
      return Response.json({
        total_count: 1,
        check_runs: [{ id: 1, name: 'ci', head_sha: sha(42), status: 'completed', conclusion: 'success' }],
      });
    },
  });
  assert.equal(expiredLeaseRes.ok, false);
  assert.equal(expiredLeaseRes.reason, 'lease_lost');
  assert.equal(expiredLeaseRes.snapshot.pullRequests.length, 0, 'expired lease must never write PR rows');
  assert.equal(expiredLeaseRes.snapshot.repos[0].readbackState, 'unpatrolled');

  // 2) After lease expiry, normal patrol links PR #42 from appends[].deliveryEvidence, and check-runs with runs.length > total_count fails closed.
  let badCheckTotal = true;
  const fetchAppendRepo = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/pulls')) {
      const page = Number(url.searchParams.get('page') || 1);
      const perPage = Number(url.searchParams.get('per_page') || 100);
      const list = [makePr('acme/append-repo', 42, { draft: false, headSha: sha(42) }), makePr('acme/append-repo', 43, { draft: false, headSha: sha(43) })];
      const slice = list.slice((page - 1) * perPage, page * perPage);
      const hasNext = page * perPage < list.length;
      return Response.json(slice, {
        headers: hasNext
          ? { Link: `<https://api.github.com/repos/acme/append-repo/pulls?state=open&per_page=${perPage}&page=${page + 1}>; rel="next"` }
          : {},
      });
    }
    const headSha = url.pathname.split('/')[5];
    if (headSha === sha(43) && badCheckTotal) {
      // Malformed total_count < check_runs.length must NOT evaluate as passed!
      return Response.json({
        total_count: 1,
        check_runs: [
          { id: 1, name: 'ci-a', head_sha: headSha, status: 'completed', conclusion: 'success' },
          { id: 2, name: 'ci-b', head_sha: headSha, status: 'completed', conclusion: 'neutral' },
        ],
      });
    }
    return Response.json({
      total_count: 1,
      check_runs: [{ id: 1, name: 'ci', head_sha: headSha, status: 'completed', conclusion: 'success' }],
    });
  };

  let res = await runPrGovernancePatrol({
    store, member: OWNER, nowMs: BASE_TIME + 6 * MIN_MS, fetchImpl: fetchAppendRepo, respectSchedule: false,
  });
  const pr42 = res.snapshot.pullRequests.find((p) => p.prNumber === 42);
  const pr43 = res.snapshot.pullRequests.find((p) => p.prNumber === 43);
  assert.equal(pr42.ledgerState, 'linked');
  assert.equal(pr42.governanceStatus, 'managed');
  assert.equal(pr43.timingPaused, true);
  assert.equal(pr43.gateSatisfied, false);

  // 3) Truncated full patrol sets cursor.pageCheckpoint; subsequent single-repo repoFilter completion clears it!
  badCheckTotal = false;
  res = await runPrGovernancePatrol({
    store, member: OWNER, nowMs: BASE_TIME + 25 * MIN_MS, fetchImpl: fetchAppendRepo, respectSchedule: false, perPage: 1, maxPagesPerRun: 1,
  });
  assert.equal(res.snapshot.cursor.pageCheckpoint?.repo, 'acme/append-repo');

  res = await runPrGovernancePatrol({
    store, member: OWNER, nowMs: BASE_TIME + 30 * MIN_MS, fetchImpl: fetchAppendRepo, respectSchedule: false, repoFilter: 'acme/append-repo',
  });
  assert.equal(res.snapshot.repos[0].readbackState, 'complete');
  assert.equal(res.snapshot.cursor.pageCheckpoint, null);
});


