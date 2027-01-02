'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === '@azure/functions') {
    return { app: { http() {}, timer() {}, hook: { postInvocation() {} } } };
  }
  return originalLoad.apply(this, arguments);
};

const {
  MemoryStore,
  AzureStorageStore,
  resetStoreForTest,
  pendingTurnDigest,
  fitHostRecordToBudget,
  MAX_HOST_PAYLOAD_CHARS,
} = require('../src/lib/store');
const { handleAckPendingTurn, handleListPendingTurns, mergeAgentWithHeartbeat, RECOMMENDED_ADAPTER_VERSIONS } = require('../src/functions/hosts');
const sessionQueue = require('../src/functions/sessionQueue');
const { handleAppendMessage, handleAppendWorkOrder, reconcileWorkOrderLiveness, submitTurnForMember } = require('../src/functions/sessions');
const { returnVerifierRework } = require('../src/functions/workOrders');
const { buildSessionCookie, sha256Hex, signSessionToken } = require('../src/lib/auth');
const { callbackMessageId } = require('../src/lib/callbackReceipts');
const { messageRichFields } = require('../src/lib/cloudAgentSanitizers');
const { bindWorkOrderTurn, executionReceiptId, findStoredAppendReceipt } = require('../src/lib/workOrderAppendLifecycle');
const { createQueueService } = require('../src/lib/sessionQueue');
const { shouldDeferBackgroundWake } = require('../src/lib/superMaster');
const { extractWorkOrderDeliveryEvidence } = require('../src/lib/workOrderDeliveryEvidence');
const { runStage1DeterministicPrecheck } = require('../src/lib/superMasterVerifier');
const { classifyWorkOrder } = require('../src/lib/workOrderInbox');
const { isHostRestartInterruption, isSingleHostInfraFailure } = require('../src/lib/leadTriage');
const { runFactoryMetamonitor } = require('../src/lib/factoryMetamonitor');
const { readFleetHealth, remediateFleetHost } = require('../src/lib/fleetHealth');
const { reconcileClosedHumanBoundary } = require('../src/lib/humanBoundaryGate');
const { withSuperMasterLease, compactSuperMaster } = require('../src/lib/superMasterSessions');
const { registerWorkOrderFollowup, wakeWorkOrderFollowup, FOLLOWUP_LEASE_MS } = require('../src/lib/workOrderFollowup');
const { captureTelemetryBaseline, loadTelemetryFlywheel, SNAPSHOT_COOLDOWN_MS } = require('../src/lib/telemetryFlywheel');
const { applyTableActions, indexedTable } = require('./helpers/indexed-table');
const { applyProjectInput, projectWorkspace } = require('../src/lib/projects');
const { matchWorkspaceForRepo } = require('../src/lib/groupChat');

function createMockTableClient({ supportsCas = true } = {}) {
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
    listEntities({ queryOptions, abortSignal } = {}) {
      const filter = String(queryOptions?.filter || '');
      const pkMatch = /PartitionKey eq '([^']+)'/.exec(filter);
      const pkGeMatch = /PartitionKey ge '([^']+)'/.exec(filter);
      const pkLtMatch = /PartitionKey lt '([^']+)'/.exec(filter);
      const pkNeMatch = /PartitionKey ne '([^']+)'/.exec(filter);
      const claimHosts = [...filter.matchAll(/(claimHost\d+) eq '([^']+)'/g)];
      const memberMatch = /memberId eq '([^']+)'/.exec(filter);
      const messageMatch = /messageId eq '([^']+)'/.exec(filter);
      const lower = /RowKey ge '([^']*)'/.exec(filter);
      const after = /RowKey gt '([^']*)'/.exec(filter);
      const scan = async function* () {
        const candidates = [...rows.values()];
        if (after) candidates.sort((a, b) => a.rowKey < b.rowKey ? -1 : a.rowKey > b.rowKey ? 1 : 0);
        for (const row of candidates) {
          abortSignal?.throwIfAborted();
          if (pkMatch && row.partitionKey !== pkMatch[1]) continue;
          if (pkGeMatch && row.partitionKey < pkGeMatch[1]) continue;
          if (pkLtMatch && row.partitionKey >= pkLtMatch[1]) continue;
          if (pkNeMatch && row.partitionKey === pkNeMatch[1]) continue;
          if (claimHosts.length && !claimHosts.some(([, field, value]) => row[field] === value)) continue;
          if (filter.includes("not (claimFenceJson eq 'null')") && row.claimFenceJson === 'null') continue;
          if (memberMatch && row.memberId !== memberMatch[1]) continue;
          if (messageMatch && row.messageId !== messageMatch[1]) continue;
          if (lower && row.rowKey < lower[1]) continue;
          if (after && row.rowKey <= after[1]) continue;
          yield structuredClone(row);
        }
      };
      return Object.assign(scan(), {
        async *byPage({ maxPageSize }) {
          let page = [];
          for await (const row of scan()) {
            if (page.length === maxPageSize) {
              yield Object.assign(page, { continuationToken: 'next' });
              page = [];
            }
            page.push(row);
          }
          if (page.length) yield page;
        },
      });
    },
  };

  if (supportsCas) {
    table.submitTransaction = async (actions) => {
      applyTableActions(rows, actions, keyOf,
        (entry) => rows.set(keyOf(entry.partitionKey, entry.rowKey), { ...structuredClone(entry), etag: String(++version) }));
    };
    table.createEntity = async (entity) => {
      const key = keyOf(entity.partitionKey, entity.rowKey);
      if (rows.has(key)) throw makeError(409);
      rows.set(key, { ...structuredClone(entity), etag: String(++version) });
    };
    table.updateEntity = async (entity, mode, { etag } = {}) => {
      const key = keyOf(entity.partitionKey, entity.rowKey);
      const current = rows.get(key);
      if (!current) throw makeError(404);
      if (etag && current.etag !== etag) throw makeError(412);
      rows.set(key, { ...(mode === 'Merge' ? current : {}), ...structuredClone(entity), etag: String(++version) });
    };
  }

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
          if (!blobs.has(key)) {
            throw Object.assign(new Error('BlobNotFound'), { statusCode: 404 });
          }
          return Buffer.from(blobs.get(key));
        },
        async deleteIfExists() {
          blobs.delete(key);
        },
      };
    },
  };
}

function createAzureStore({ hostsSupportsCas = true } = {}) {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  store.authTable = createMockTableClient().table;
  store.hostsTable = createMockTableClient({ supportsCas: hostsSupportsCas }).table;
  store.sessionsTable = createMockTableClient({ supportsCas: true }).table;
  store.messagesTable = indexedTable().table;
  store.blobContainer = createMockBlobContainer();
  return store;
}

const STORE_FACTORIES = [
  { name: 'MemoryStore', create: () => new MemoryStore() },
  { name: 'AzureStorageStore(CAS)', create: () => createAzureStore({ hostsSupportsCas: true }) },
  { name: 'AzureStorageStore(non-CAS)', create: () => createAzureStore({ hostsSupportsCas: false }) },
];

test('Store Parity: Fleet heartbeat evidence survives host reads and gates automatic/manual updates', async (t) => {
  for (const { name, create } of STORE_FACTORIES) {
    await t.test(name, async () => {
      const store = create();
      const hostId = 'fleet-worker';
      const owner = { memberId: 'owner' };
      await store.saveAgentNode({ agentId: hostId, adapterType: 'copilot-cli' });
      const idle = { hostId, adapterType: 'copilot-cli', version: '0.1.0', activeTurnsCount: 0,
        activeTurnIds: [], controlPlane: { autoUpdateEnabled: true } };
      let sends = 0;
      const run = () => remediateFleetHost({ store, hostId, owner, bypassCooldown: true, dispatch: async () => {
        sends++;
        return { sent: true };
      } });
      const assertBlocked = async () => {
        const report = await readFleetHealth({ store, owner });
        assert.equal(report.hosts[0].safeUpdateEligible, false);
        assert.equal((await run()).reason, 'unsafe_or_no_update');
        assert.equal(sends, 0);
      };

      await store.upsertHost({ ...idle, activeTurnsReported: false, fleetUpdateVeto: true });
      for (const hb of [await store.getHost(hostId), ...(await store.listHosts({ readOnly: true }))]) {
        assert.deepEqual([hb.activeTurnsReported, hb.fleetUpdateVeto], [false, true]);
      }
      await store.upsertHost({ ...idle, activeTurnsReported: false, fleetUpdateVeto: false });
      await assertBlocked();

      await store.upsertHost({ ...idle, activeTurnsReported: true, fleetUpdateVeto: true });
      await assertBlocked();
      // Neither an auth-only write nor a heartbeat omitting policy can clear a veto.
      const reportAuth = () => store.upsertHost({ hostId, copilotAuthStatus: 'authenticated' }, { authOnly: true });
      if (name === 'AzureStorageStore(non-CAS)') await assert.rejects(reportAuth(), /requires a storage ETag/);
      else await reportAuth();
      const { controlPlane, ...partial } = idle;
      await store.upsertHost({ ...partial, activeTurnsReported: true });
      assert.equal((await store.getHost(hostId)).fleetUpdateVeto, true);
      await assertBlocked();

      await store.upsertHost({ ...idle, activeTurnsReported: true, fleetUpdateVeto: false });
      await store.upsertHost(idle);
      assert.equal((await store.getHost(hostId)).activeTurnsReported, false);
      await assertBlocked();
      await store.upsertHost({ ...idle, activeTurnsReported: true });
      assert.equal((await run()).dispatched, true);
      assert.equal(sends, 1);
    });
  }
});

test('Store Parity: Project CRUD and workspace readiness preserve distinct ADO and GitHub identities', async (t) => {
  for (const { name, create } of STORE_FACTORIES) {
    await t.test(name, async () => {
      const store = create();
      const nowMs = Date.now();
      const org = 'example-org';
      const projectName = 'Core%20'.repeat(12) + 'Team';
      const key = `dev.azure.com/${org}/${projectName.toLowerCase()}/flight%20review`;
      const address = `https://${org}.visualstudio.com/DefaultCollection/${projectName}/_git/Flight%20Review`;
      const primary = applyProjectInput({ name: 'Flight', slug: 'flight', primaryRepo: address, additionalRepos: ['Acme/Flight'] },
        { ownerMemberId: 'owner', projectId: 'proj_flight', nowMs });
      await store.saveProject('owner', primary, { expected: null });
      const saved = await store.getProject('owner', primary.projectId);
      assert.equal(saved.primaryRepo, key);
      assert.deepEqual(saved.additionalRepos, ['acme/flight']);
      const updated = applyProjectInput({ description: 'Flight review' },
        { ownerMemberId: 'owner', projectId: primary.projectId, existing: saved, nowMs });
      await store.saveProject('owner', updated, { expected: saved });
      assert.equal((await store.listProjects('owner'))[0].description, 'Flight review');
      await store.upsertHost({
        hostId: 'flight', lastSeenAt: new Date(nowMs).toISOString(),
        controlPlane: { canCreatePr: true, ghPrOwners: ['acme'] },
        workspaceTree: [
          { workspaceId: 'ado', path: '/ado', git: { repo: key, remoteHost: 'ssh.dev.azure.com', pushTransport: 'ssh',
            sshIdentityVerified: true, pushHealth: 'ok', canGitPush: true, canCreatePr: false } },
          { workspaceId: 'github', path: '/github', git: { repo: 'acme/flight', remoteHost: 'github.com', pushTransport: 'https',
            pushHealth: 'ok', canGitPush: true, canCreatePr: true } },
        ],
      });
      const host = mergeAgentWithHeartbeat(null, await store.getHost('flight'), nowMs);
      assert.equal(matchWorkspaceForRepo(host.workspaceTree, address).matched.workspaceId, 'ado');
      const git = projectWorkspace(host, saved.primaryRepo).git;
      assert.equal(git.repo, key);
      assert.equal(git.canGitPush, true);
      assert.equal(git.canCreatePr, false);
      assert.equal(projectWorkspace(host, 'Acme/Flight').git.canCreatePr, true);
      assert.equal(await store.deleteProject('owner', primary.projectId, { expected: updated }), true);
      assert.equal(await store.getProject('owner', primary.projectId), null);
    });
  }
});

test('both stores clear resolved gate flags on approval and retirement without changing audit evidence', async (t) => {
  for (const { name, create } of STORE_FACTORIES.slice(0, 2)) await t.test(name, async () => {
    const store = create();
    const dirty = {
      status: 'completed', verificationStatus: 'escalated', escalationTier: 'needs_human_decision',
      pendingHumanApproval: true, verificationAlertPending: true,
      humanDecisions: [{ action: 'approve', status: 'applied', note: 'audit' }],
      blockedAsWork: { state: 'awaiting_human_decision', blockerType: 'l3_human_decision',
        criticLedger: [{ evidenceId: 'receipt' }], receiptIndex: { receipt: { verdict: 'escalated' } } },
      followupHook: { status: 'received', auditTrail: [{ state: 'received' }] },
    };
    for (const fields of [
      { humanApprovedAt: '2026-12-10', pendingHumanApproval: false },
      { humanResolvedAt: '2026-12-10' },
      { verificationStatus: 'verified', pendingHumanApproval: false },
      { verificationStatus: 'verified', mergeState: { status: 'merged' } },
      { verificationStatus: 'superseded', archivedAt: '2026-12-10' },
    ]) {
      await store.createWorkOrder('room', { ...dirty, workOrderId: 'order' });
      await store.mutateWorkOrder('room', 'order', () => ({ patch: fields }));
      const saved = await store.getWorkOrder('room', 'order');
      assert.equal(saved.pendingHumanApproval, false);
      assert.equal(saved.verificationAlertPending, false);
      assert.equal(saved.escalationTier, '');
      assert.equal(saved.blockedAsWork.state, 'resolved');
      assert.deepEqual(saved.humanDecisions, dirty.humanDecisions);
      assert.deepEqual(saved.followupHook, dirty.followupHook);
      assert.deepEqual(saved.blockedAsWork.criticLedger, dirty.blockedAsWork.criticLedger);
      assert.deepEqual(saved.blockedAsWork.receiptIndex, dirty.blockedAsWork.receiptIndex);
    }
    const historical = await store.createWorkOrder('room', { ...dirty, workOrderId: 'historical', archivedAt: '2026-12-10' });
    const reconciled = await reconcileClosedHumanBoundary(store, historical);
    assert.equal(reconciled.updatedAt, historical.updatedAt);
    assert.equal(reconciled.pendingHumanApproval, false);
    const revision = (await store.getWorkOrderLedgerSources(['room'])).revision;
    assert.equal(await reconcileClosedHumanBoundary(store, historical), null, 'Even a stale patrol snapshot must not rewrite the order');
    assert.deepEqual((await store.getWorkOrderLedgerSources(['room'])).revision, revision);
    assert.deepEqual(await store.getWorkOrder('room', 'historical'), reconciled);
  });
});

test('a prior release cannot close fresh approval or rejected rework after append and retry', async (t) => {
  for (const { name, create } of STORE_FACTORIES.slice(0, 2)) await t.test(name, async () => {
    const { classifyWorkOrder } = require('../src/lib/workOrderInbox');
    const store = create();
    const headSha = 'a'.repeat(40);
    for (const [workOrderId, replacement, priorMerge] of [
      ['append', { appends: [{ status: 'blocked' }] }, { status: 'merged', headSha, deliveryKey: '1:0' }],
      ['retry', { batchAttempt: 2 }, undefined],
    ]) {
      await store.createWorkOrder('room', { workOrderId, status: 'completed', verificationStatus: 'verified',
        batchAttempt: 1, mergeState: priorMerge, releaseStatus: { stage: 'deployed' } });
      await store.mutateWorkOrder('room', workOrderId, () => ({ patch: {
        ...replacement, verificationStatus: 'rejected', headSha: '', verificationReworkPending: true,
      } }));
      assert.equal(classifyWorkOrder(await store.getWorkOrder('room', workOrderId)), 'in_flight');
      await store.mutateWorkOrder('room', workOrderId, () => ({ patch: {
        verificationStatus: 'escalated', verificationReworkPending: false,
        pendingHumanApproval: true, verificationAlertPending: true, escalationTier: 'needs_human_decision',
        blockedAsWork: { state: 'awaiting_human_decision' },
      } }));
      const current = await store.getWorkOrder('room', workOrderId);
      assert.equal(current.pendingHumanApproval, true);
      assert.equal(current.verificationAlertPending, true);
      assert.equal(current.blockedAsWork.state, 'awaiting_human_decision');
      assert.equal(classifyWorkOrder(current), 'needs_decision');
      assert.equal(await reconcileClosedHumanBoundary(store, current), null);
      assert.equal(current.releaseStatus.stage, 'deployed', 'keep the prior release receipt for audit');
    }
  });
});

test('bounded claim references and conflict fences follow committed work-order writes on both stores', async (t) => {
  for (const { name, create } of STORE_FACTORIES.slice(0, 2)) {
    await t.test(name, async () => {
      const store = create();
      const roomId = 'room_claim';
      const createdBy = { memberId: 'owner' };
      await store.createWorkOrder(roomId, { workOrderId: 'wo_one', createdBy, status: 'queued_blocked', conflictPaths: ['api'],
        queuedDispatchSpec: { candidateHostIds: ['one', 'two'] } });
      await store.createWorkOrder(roomId, { workOrderId: 'wo_pin', createdBy, status: 'queued_blocked',
        queuedDispatchSpec: { targetHostId: 'two' } });
      assert.deepEqual(await store.listQueuedClaimRefs('one', 5), [{ roomId, workOrderId: 'wo_one', memberId: 'owner' }]);
      assert.equal((await store.listQueuedClaimRefs('two', 1)).length, 1);
      assert.deepEqual(await store.listClaimFences(), []);
      await store.mutateWorkOrder(roomId, 'wo_one', () => ({ patch: {
        dequeueLease: { token: 'test-lease', expiresAt: Date.now() + 30_000 },
      } }));
      assert.deepEqual((await store.listClaimFences()).map(({ workOrderId, status }) => [workOrderId, status]), [['wo_one', 'queued_blocked']]);
      await store.mutateWorkOrder(roomId, 'wo_one', () => ({ patch: { status: 'running', dequeueLease: null } }));
      assert.deepEqual(await store.listQueuedClaimRefs('one', 5), []);
      assert.deepEqual((await store.listClaimFences()).map(({ workOrderId, status }) => [workOrderId, status]), [['wo_one', 'running']]);
    });
  }
});

test('claim fence reads skip settled history but retain unprojected active orders', async (t) => {
  for (const { name, create } of STORE_FACTORIES.slice(0, 2)) {
    await t.test(name, async () => {
      const store = create();
      const roomId = 'room_history';
      for (let i = 0; i < 520; i++) {
        const workOrderId = `wo_closed_${i}`;
        await store.createWorkOrder(roomId, { workOrderId, status: 'stopped', conflictPaths: ['api'] });
        if (store.sessionsTable) {
          const row = await store.sessionsTable.getEntity(`wo_${roomId}`, workOrderId);
          delete row.claimFenceJson;
          await store.sessionsTable.updateEntity(row, 'Replace');
        }
      }
      await store.createWorkOrder(roomId, { workOrderId: 'wo_legacy', status: 'running', conflictPaths: ['api'] });
      if (store.sessionsTable) {
        const row = await store.sessionsTable.getEntity(`wo_${roomId}`, 'wo_legacy');
        delete row.claimFenceJson;
        await store.sessionsTable.updateEntity(row, 'Replace');
      }
      assert.deepEqual((await store.listClaimFences()).map(({ workOrderId }) => workOrderId), ['wo_legacy']);
    });
  }
});

test('Azure claim queries follow sparse continuation pages before reporting no work', async () => {
  const store = createAzureStore();
  await store.createWorkOrder('room', { workOrderId: 'wo_queue', status: 'queued_blocked',
    queuedDispatchSpec: { candidateHostIds: ['worker'] }, createdBy: { memberId: 'member' } });
  await store.createWorkOrder('room', { workOrderId: 'wo_active', status: 'running', conflictPaths: ['api'] });
  const table = store.sessionsTable;
  const list = table.listEntities.bind(table);
  table.listEntities = (options) => {
    const query = list(options);
    return { async *byPage(pageOptions) {
      for (let i = 0; i < 10; i++) yield Object.assign([], { continuationToken: `empty-${i}` });
      yield* query.byPage(pageOptions);
    } };
  };
  assert.deepEqual((await store.listQueuedClaimRefs('worker', 12)).map(({ workOrderId }) => workOrderId), ['wo_queue']);
  assert.deepEqual((await store.listClaimFences()).map(({ workOrderId }) => workOrderId), ['wo_active']);
});

test('an aborted Azure continuation is not reported as an empty claim read', async () => {
  const store = createAzureStore();
  for (const read of [
    (signal) => store.listQueuedClaimRefs('worker', 12, { abortSignal: signal }),
    (signal) => store.listClaimFences({ abortSignal: signal }),
  ]) {
    const stop = new AbortController();
    store.sessionsTable.listEntities = () => ({ async *byPage() {
      yield Object.assign([], { continuationToken: 'next' });
      stop.abort();
    } });
    await assert.rejects(read(stop.signal), { name: 'AbortError' });
  }
});

test('Azure cordon and heartbeat updates preserve one another under ETag conflicts', async () => {
  const store = createAzureStore();
  await store.upsertHost({ hostId: 'worker', activeTurnsCount: 1 });
  const table = store.hostsTable;
  const update = table.updateEntity.bind(table);
  let heartbeatRace = true;
  let cordonRace = false;
  table.updateEntity = async (entity, mode, opts) => {
    if (mode === 'Replace' && heartbeatRace) {
      heartbeatRace = false;
      await store.setHostCordon('worker', true, 'maintenance');
    } else if (mode === 'Merge' && cordonRace) {
      cordonRace = false;
      await store.upsertHost({ hostId: 'worker', activeTurnsCount: 3 });
    }
    return update(entity, mode, opts);
  };
  await store.upsertHost({ hostId: 'worker', activeTurnsCount: 2, cordoned: false });
  const host = await store.getHost('worker');
  assert.equal(host.activeTurnsCount, 2);
  assert.equal(host.cordoned, true);
  assert.equal(host.cordonedReason, 'maintenance');
  assert.deepEqual(await store.listHosts(), [host]);
  const { lastSeenAt, payloadJson } = await table.getEntity('host', 'worker');
  const repeated = await store.setHostCordon('worker', true, 'maintenance');
  assert.equal(repeated.cordonedAt, host.cordonedAt);
  assert.equal((await table.getEntity('host', 'worker')).payloadJson, payloadJson);
  assert.equal((await table.getEntity('host', 'worker')).lastSeenAt, lastSeenAt);
  cordonRace = true;
  assert.equal((await store.setHostCordon('worker', false, '')).cordoned, false);
  assert.equal((await store.getHost('worker')).activeTurnsCount, 3);
  assert.equal((await store.getHost('worker')).cordoned, false);
  assert.equal(await store.setHostCordon('missing', true, ''), null);
});

test('telemetry baseline rings enforce cooldown and exact bounds on both durable store paths', async (t) => {
  const member = { memberId: 'owner', role: 'owner', allowedHosts: ['*'] };
  for (const { name, create } of STORE_FACTORIES) {
    await t.test(name, async () => {
      const store = create();
      const start = Date.now() - 13 * SNAPSHOT_COOLDOWN_MS;
      const load = (index) => loadTelemetryFlywheel({ store, member, nowMs: start + index * SNAPSHOT_COOLDOWN_MS });
      const first = await load(0);
      const concurrent = await Promise.all(Array.from({ length: 8 }, () => captureTelemetryBaseline(store, first, 'manual')));
      assert.equal(concurrent.filter((result) => result.created).length, 1);
      assert.equal(new Set(concurrent.map((result) => result.snapshot.capturedAt)).size, 1);
      await store.createSession({ sessionId: 'created-later', memberId: 'owner', hostId: 'worker', isSuperMaster: true });
      for (let i = 1; i < 14; i++) {
        const flywheel = await load(i);
        assert.equal((await captureTelemetryBaseline(store, flywheel, 'manual')).created, true);
      }
      const final = await loadTelemetryFlywheel({ store, member, nowMs: Date.now() + 1000 });
      assert.equal(final.report.baselineHistory.length, 12, 'new sessions do not invalidate otherwise visible baselines');
      assert.equal(final.report.baselineHistory[0].capturedAt, new Date(start + 13 * SNAPSHOT_COOLDOWN_MS).toISOString());
      assert.equal(final.report.baselineHistory.at(-1).capturedAt, new Date(start + 2 * SNAPSHOT_COOLDOWN_MS).toISOString());
      const { value } = await store.getProtocolProbe(final.baselineScope.key);
      assert.equal(value.history.length, 12);
      assert.ok(value.history.every((entry) => Buffer.byteLength(JSON.stringify(entry)) < 4000));
      assert.ok(Buffer.byteLength(JSON.stringify(value), 'utf16le') < 65536);
      assert.equal(final.report.deltaVsLastBaseline.changes.mergedCount.delta, 0);
      assert.doesNotMatch(JSON.stringify(final.report.baselineHistory), /visibility/);
    });
  }
});

test('readonly Azure reasoning page does not backfill an unindexed legacy conversation', async () => {
  const store = createAzureStore();
  await store.createSession({ sessionId: 'legacy-sm', hostId: 'worker', memberId: 'owner', isSuperMaster: true });
  store.messagesTable.createEntity = () => assert.fail('Read-only telemetry must not create message-index state');
  const page = await store.listMessagePage('legacy-sm', { readOnly: true });
  assert.equal(page.unavailable, true);
  assert.deepEqual(page.messages, []);
});

test('callback metadata belongs to storage, never to host message fields', () => {
  const handoffTurnId = 't_callback';
  const fields = messageRichFields({
    role: 'assistant', messageId: callbackMessageId('chief', handoffTurnId), clientMessageId: 'local-id',
    meta: { chiefCallback: true, handoffTurnId, scope: 'readonly', highPrivacy: false },
  });
  assert.equal(fields.meta, undefined);
  assert.equal(fields.clientMessageId, 'local-id');
});

test('host writes cannot reserve callback IDs or replace private cards on either store', async (t) => {
  for (const { name, create } of STORE_FACTORIES.slice(0, 2)) {
    await t.test(name, async () => {
      const store = create();
      const sessionId = 'voice';
      const hostId = 'worker';
      await store.createSession({ sessionId, hostId, memberId: 'owner', phaseProfile: 'stackchan' });
      const append = (fields) => handleAppendMessage({
        params: { sessionId }, json: async () => ({ role: 'assistant', content: 'Host reply', ...fields }),
      }, { authenticatedHost: { hostId }, store });
      const handoffTurnId = 't_readonly';
      const messageId = callbackMessageId('chief', handoffTurnId);
      const meta = { chiefCallback: true, scope: 'readonly', highPrivacy: true, handoffTurnId };
      assert.equal((await append({ messageId: [messageId] })).jsonBody.code, 'INVALID_MESSAGE_ID');
      for (const id of [messageId, callbackMessageId('host', 'ha_task'), 'cb_vbr_vbr_task']) {
        const denied = await append({ messageId: id });
        assert.equal(denied.status, 400);
        assert.equal(denied.jsonBody.code, 'RESERVED_MESSAGE_ID');
        assert.equal(await store.getMessage(sessionId, id), null);
      }
      const card = await store.appendMessage(sessionId, {
        messageId, role: 'assistant', content: 'Private result', meta: { ...meta, extra: 'not stored' },
      }, { insertOnly: true });
      assert.deepEqual(card.meta, meta);
      for (const fields of [
        { messageId, meta: { ...meta, highPrivacy: false } },
        { messageId: ` ${messageId} `, role: 'system' },
        { messageId: messageId.replace('m_', 'm _'), status: 'interrupted' },
      ]) {
        assert.equal((await append(fields)).status, 400);
        assert.deepEqual(await store.getMessage(sessionId, messageId), card);
      }
      const normal = await append({ messageId: 'm_host', meta, clientMessageId: 'client-1' });
      assert.equal(normal.status, 201);
      assert.equal(normal.jsonBody.message.meta, undefined);
      assert.equal(normal.jsonBody.message.clientMessageId, 'client-1');
      assert.equal((await store.getSession(sessionId)).messageCount, 2);
    });
  }
});

test('restart receipt is annotated in place on both stores, including after a duplicate callback', async (t) => {
  for (const [name, create, failFirstAnnotation] of [
    ['MemoryStore', () => new MemoryStore()],
    ['AzureStorageStore', createAzureStore],
    ['AzureStorageStore after a transient merge failure', createAzureStore, true],
  ]) {
    await t.test(name, async (t) => {
      const store = create();
      const sessionId = 'restart';
      const hostId = 'worker';
      const turnId = 't_original';
      const messageId = `m_restart_${sha256Hex(turnId).slice(0, 40)}`;
      await store.createSession({ sessionId, hostId, memberId: 'owner' });
      await store.appendMessage(sessionId, { role: 'user', turnId, content: 'original task' });
      await store.updateSession(sessionId, {
        queueActiveTurns: { [turnId]: { hostId, memberId: 'owner', restartReplayEligible: true } },
      });
      const body = {
        messageId, turnId, role: 'assistant', status: 'interrupted', content: 'a'.repeat(350000),
        interruption: { reason: 'worker_restart', interruptedTurnId: turnId, recoverable: true, hadToolExecution: false },
      };
      const append = (fields) => handleAppendMessage({
        params: { sessionId }, json: async () => fields,
      }, { authenticatedHost: { hostId }, store });
      let warnings;
      if (failFirstAnnotation) {
        warnings = t.mock.method(console, 'warn', () => {});
        const publish = store.messagesTable.submitTransaction.bind(store.messagesTable);
        let failed = false;
        t.mock.method(store.messagesTable, 'submitTransaction', async (actions, options) => {
          if (!failed && actions.some(([, row]) => row.recoveryMetaJson)) {
            failed = true;
            throw Object.assign(new Error('Table unavailable'), { statusCode: 503 });
          }
          return publish(actions, options);
        });
      }
      assert.equal((await append(body)).status, 201);
      if (failFirstAnnotation) {
        assert.ok(warnings.mock.calls.some(({ arguments: args }) =>
          args[0].includes('Recovery receipt annotation failed') && args.at(-1) === 503));
        assert.equal((await store.getInsertedMessage(sessionId, messageId)).recoveryMeta, undefined);
      }
      assert.equal((await append({ ...body, content: 'changed callback payload' })).status, 201);

      const session = await store.getSession(sessionId);
      assert.equal(session.messageCount, 2);
      assert.equal(session.messageSeq, 2);
      assert.equal(session.lastMessagePreview, body.content.slice(0, 100));
      assert.equal(session.queuedTurns.length, 1);
      assert.equal(session.queuedTurns[0].prompt, 'original task');
      assert.equal(session.queuedTurns[0].awaitingSettleConfirm, undefined);
      const receipt = await store.getInsertedMessage(sessionId, messageId);
      assert.equal(receipt.seq, 2);
      assert.equal(receipt.content, body.content);
      assert.equal(receipt.recoveryMeta.reason, 'worker_restart_auto_retry');
      assert.deepEqual(await store.getMessage(sessionId, messageId, { createdAt: receipt.createdAt }), receipt);
      assert.equal(await store.getMessage(sessionId, messageId, { createdAt: '2020-01-01T00:00:00.000Z' }), null);
      const page = await store.listMessagePage(sessionId);
      assert.equal(page.totalCount, 2);
      assert.deepEqual(page.messages.filter((entry) => entry.messageId === messageId), [receipt]);
      assert.deepEqual((await store.listMessagePage(sessionId, { after: page.messages[0].messageId })).messages, [receipt]);
      if (store instanceof AzureStorageStore) {
        const blobs = [];
        for await (const blob of store.blobContainer.listBlobsFlat({ prefix: `messages/${sessionId}/${messageId}` })) blobs.push(blob.name);
        assert.equal(blobs.length, 1);
      }
    });
  }
});

test('Azure recovery annotation refuses a stale row and preserves context counters on timestamped receipts', async () => {
  const store = createAzureStore();
  const sessionId = 'sm';
  await store.createSession({ sessionId, hostId: 'worker', memberId: 'owner', isSuperMaster: true });
  const receipt = await store.appendMessage(sessionId, {
    messageId: 'm_failure', turnId: 't_failed', role: 'system', status: 'failed', content: 'failed before start',
  });
  const before = await store.getSession(sessionId);
  const meta = { interruptedTurnId: receipt.turnId, reason: 'pre_start_auto_retry' };
  await assert.rejects(store.updateMessageRecoveryMeta(sessionId, { ...receipt, seq: receipt.seq + 1 }, meta), /not found/);
  assert.deepEqual(await store.getMessage(sessionId, receipt.messageId), receipt);
  await store.updateMessageRecoveryMeta(sessionId, receipt, meta);
  assert.deepEqual(await store.getSession(sessionId), before);
  assert.deepEqual(await store.listMessages(sessionId), [{ ...receipt, recoveryMeta: meta }]);
});

test('Azure: a verifier cleanup error does not abort cancellation or skip remaining rows', async (t) => {
  const store = createAzureStore();
  for (const turnId of ['first', 'second']) {
    await store.enqueuePendingTurn('a', turnId, { sessionId: 'verifier', turnId, type: 'turn.start', payload: {} });
  }
  t.mock.method(store.messagesTable, 'deleteEntity', async () => {
    throw Object.assign(new Error('Table unavailable'), { statusCode: 503 });
  }, { times: 1 });
  await store.deletePendingTurnsForSession('a', 'verifier');
  assert.deepEqual((await store.listPendingTurns('a')).map((row) => row.turnId), ['first']);
});

test('Azure: a counter failure after inserting the immediate message preserves its receipt before FIFO', async (t) => {
  const store = createAzureStore();
  const member = { memberId: 'owner', role: 'owner' };
  await store.createSession({ sessionId: 'sm', memberId: 'owner', hostId: 'a', isSuperMaster: true });
  await store.saveAgentNode({ agentId: 'a', adapterType: 'copilot-cli', allowedMembers: ['owner'] });
  await store.upsertHost({ hostId: 'a', adapterType: 'copilot-cli', controlPlane: { sdkAvailable: true } });
  const starts = [];
  const service = createQueueService({
    store, publish: async () => {}, resolveMember: async () => member, submit: submitTurnForMember,
    dispatch: async (_store, _host, envelope) => { starts.push(envelope.turnId); return { sent: true }; },
  });
  await service.mutate('sm', member, 'POST', '', { prompt: 'Later', clientItemId: 'later' });
  const update = store.sessionsTable.updateEntity;
  let failed = false;
  t.mock.method(store.sessionsTable, 'updateEntity', async (entity, ...args) => {
    if (!failed && entity.partitionKey === 'session' && JSON.parse(entity.payloadJson).messageCount === 1) {
      failed = true;
      throw Object.assign(new Error('Message count update unavailable'), { statusCode: 503 });
    }
    return update(entity, ...args);
  });
  const result = await service.submitImmediate('sm', member, { prompt: 'First' });
  assert.equal(failed, true);
  assert.equal(result.status, 202);
  const { turnId, message } = result.jsonBody;
  assert.deepEqual(await store.getInsertedMessage('sm', `m_${turnId}`), message);
  await service.drain('sm');
  await service.drain('sm');
  assert.deepEqual(starts, [turnId]);
  assert.deepEqual((await store.getSession('sm')).queuedTurns.map((q) => q.prompt), ['Later']);
});

test('Azure: late host cleanup excludes new epochs and a replacement between read and delete', async (t) => {
  const store = createAzureStore();
  const enqueue = (turnId, runnerEpoch) => store.enqueuePendingTurn('a', turnId, {
    type: 'turn.start', sessionId: 'sm', turnId, payload: { runnerEpoch },
  });
  await enqueue('old', 1);
  await enqueue('reused', 1);
  await enqueue('new', 3);
  const remove = store.messagesTable.deleteEntity;
  t.mock.method(store.messagesTable, 'deleteEntity', async (pk, id, opts) => {
    if (id === 'reused') await enqueue(id, 3);
    return remove(pk, id, opts);
  });
  assert.equal(await store.deletePendingTurnsForSession('a', 'sm', { beforeRunnerEpoch: 2 }), 1);
  assert.equal(await store.getPendingTurn('a', 'old'), null);
  for (const id of ['new', 'reused']) assert.equal((await store.getPendingTurn('a', id)).envelope.payload.runnerEpoch, 3);
});

test('only a higher claim can reuse an unsent retirement; a host ACK remains final', async () => {
  for (const store of [new MemoryStore(), createAzureStore()]) {
    const turnId = 't_followup_retry';
    const enqueue = (seq) => store.enqueuePendingTurn('a', turnId, {
      type: 'turn.start', sessionId: 'sm', turnId, payload: { runnerEpoch: seq },
    }, { dispatchLeaseSeq: seq, dispatchLeaseToken: `claim:${seq}` });
    const first = await enqueue(1);
    const retire = () => store.ackPendingTurn('a', turnId, { expectedDigest: pendingTurnDigest(first), retireUnsent: true });
    assert.equal(await retire(), true);
    assert.equal(await enqueue(1), null);
    const retry = await enqueue(2);
    assert.equal(retry.envelope.payload.runnerEpoch, 2);
    assert.equal(await retire(), false);
    assert.deepEqual(await store.getPendingTurn('a', turnId), retry);
    assert.equal(await store.ackPendingTurn('a', turnId), true);
    assert.equal(await enqueue(3), null);
  }
});

async function interruptedWake(t, store) {
  const member = { memberId: 'owner', role: 'owner' };
  const nodes = new Map([['a', { agentId: 'a', adapterType: 'copilot-cli', allowedMembers: ['owner'] }]]);
  await store.createSession({ sessionId: 'sm', memberId: 'owner', hostId: 'a', isSuperMaster: true });
  await store.createWorkOrder('sm', { workOrderId: 'wake', ownerKind: 'super_master', targetHostIds: ['a'],
    title: 'Follow up', status: 'completed', verificationStatus: 'verified' });
  const { workOrder } = await registerWorkOrderFollowup(store, 'sm', 'wake', {
    precondition: { kind: 'verified' }, nextGoal: 'Verify delivery', ownerMemberId: 'owner', ownerSuperMasterSessionId: 'sm',
  });
  const wake = (dispatch) => wakeWorkOrderFollowup({
    store, order: workOrder, authorizeRunner: async () => true, buildRunnerContext: async () => ({ member }),
    dispatch,
  });
  await assert.rejects(wake(async (target, hostId, envelope, options) => {
    await target.enqueuePendingTurn(hostId, envelope.turnId, envelope, options);
    throw new Error('Interrupted before activation');
  }), /Interrupted before activation/);
  const [pending] = await store.listPendingTurns('a');
  assert.ok(pending);
  t.mock.timers.tick(FOLLOWUP_LEASE_MS + 1);
  const host = await store.upsertHost({ hostId: 'a', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
  const checkpoint = () => withSuperMasterLease(store, 'sm', (runner) =>
    compactSuperMaster(store, runner, member, nodes, new Map([['a', host]])));
  return { checkpoint, pending, wake };
}

for (const { name, create } of STORE_FACTORIES.slice(0, 2)) {
  test(`${name}: native compaction stats survive message paging and insert-only retries`, async () => {
    const store = create();
    await store.createSession({ sessionId: 'sm', memberId: 'owner', hostId: 'a', isSuperMaster: true });
    const compactMeta = { runnerEpoch: 3, reason: 'native_sdk_compaction', native: true, count: 2, failed: true, failedCount: 1,
      preCompactionTokens: 120000, postCompactionTokens: 38000, tokensRemoved: 82000, messagesRemoved: 37 };
    const message = { messageId: 'native-notice', role: 'system', content: 'SDK compacted' };
    const append = (meta) => store.appendMessage('sm', { ...message, compactMeta: meta }, { insertOnly: true });
    await append({ ...compactMeta, summary: 'not stored' });
    await append({ ...compactMeta, count: 5 });
    assert.deepEqual((await store.getMessage('sm', message.messageId)).compactMeta, compactMeta);
    const page = await store.listMessagePage('sm', { limit: 5 });
    assert.equal(page.totalCount, 1);
    assert.deepEqual(page.messages.map((row) => row.compactMeta), [compactMeta]);
  });

  test(`${name}: lease veto after packet persistence leaves the inactive wake checkpointable`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const store = create();
    const { pending, wake, checkpoint } = await interruptedWake(t, store);
    const put = store.putQueueOutbox.bind(store);
    t.mock.method(store, 'putQueueOutbox', async (...args) => {
      const packet = await put(...args);
      t.mock.timers.tick(FOLLOWUP_LEASE_MS + 1);
      return packet;
    }, { times: 1 });
    await assert.rejects(wake(() => assert.fail('the interrupted wake is already pending')), /lost its runner lease/);
    await store.upsertHost({ hostId: 'a', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
    const compacted = await checkpoint();
    assert.equal(compacted.status, 201);
    assert.deepEqual((await store.getMessage('sm', compacted.message.messageId)).compactMeta, { runnerEpoch: 2, reason: 'manual' });
    assert.equal(await store.getPendingTurn('a', pending.turnId), null);
    assert.deepEqual(await store.listQueueOutboxes('sm'), []);
    assert.equal((await store.getWorkOrder('sm', 'wake')).followupHook.wakeAttempts, 0);
  });

  test(`${name}: expiry between wake registration and charging releases only the unsent attempt`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const store = create();
    const { pending, wake, checkpoint } = await interruptedWake(t, store);
    const mutate = store.mutateSession.bind(store);
    let packet;
    t.mock.method(store, 'mutateSession', async (...args) => {
      const result = await mutate(...args);
      if (!packet && result.session?.superMasterActiveTurns?.[pending.turnId]) {
        packet = result.session.queueActiveTurns[pending.turnId].nativeWakeOutboxId;
        t.mock.timers.tick(FOLLOWUP_LEASE_MS + 1);
      }
      return result;
    });
    const order = await wake(() => assert.fail('the interrupted wake is already pending'));
    assert.ok(packet);
    assert.equal(order.followupHook.status, 'wake_pending');
    assert.equal(order.followupHook.wakeAttempts, 0);
    const session = await store.getSession('sm');
    assert.equal(session.superMasterActiveTurns?.[pending.turnId], undefined);
    assert.equal(session.queueActiveTurns?.[pending.turnId], undefined);
    assert.equal(await store.getPendingTurn('a', pending.turnId), null);
    assert.equal(await store.getQueueOutbox('sm', packet), null);
    assert.equal((await checkpoint()).status, 201);
  });

  for (const delayed of ['ackPendingTurn', 'deleteQueueOutbox']) {
    test(`${name}: late ${delayed} cannot delete a same-epoch follow-up retry`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const store = create();
      const { pending, wake } = await interruptedWake(t, store);
      const pollOnly = async (target, hostId, envelope, options) => {
        assert.ok(await target.enqueuePendingTurn(hostId, envelope.turnId, envelope, options));
        await options.beforeSend();
        return { sent: false, reason: 'pubsub_not_configured' };
      };
      const put = store.putQueueOutbox.bind(store);
      t.mock.method(store, 'putQueueOutbox', async (...args) => {
        const packet = await put(...args);
        // The hook changes after authorization but before activation can charge it.
        await store.mutateWorkOrder('sm', 'wake', (order) => ({ patch: {
          followupHook: { ...order.followupHook, wakeLeaseUntil: 0 },
        } }));
        return packet;
      }, { times: 1 });
      const cleanup = store[delayed].bind(store);
      let winner;
      t.mock.method(store, delayed, async (...args) => {
        t.mock.timers.tick(FOLLOWUP_LEASE_MS + 1);
        winner = (await wake(pollOnly)).followupHook;
        return cleanup(...args);
      }, { times: 1 });

      await wake(pollOnly);
      assert.equal(winner.status, 'enqueued');
      assert.equal(winner.wakeAttempts, 1);
      assert.equal(winner.wakeTurnId, pending.turnId);
      const retry = await store.getPendingTurn('a', pending.turnId);
      assert.ok(retry, 'the winner still needs its polling delivery');
      assert.equal(retry.dispatchLeaseSeq, winner.wakeLeaseSeq);
      const active = (await store.getSession('sm')).queueActiveTurns[pending.turnId];
      const packet = await store.getQueueOutbox('sm', active.nativeWakeOutboxId);
      assert.equal(packet?.nativeWake?.sourceMessageId, winner.wakeMessageId);
    });
  }
}

test('Azure: a peer claiming an interrupted wake at the session write fences the checkpoint', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const store = createAzureStore();
  const peer = Object.assign(createAzureStore(), { sessionsTable: store.sessionsTable });
  const { checkpoint, pending } = await interruptedWake(t, store);
  const before = await peer.getWorkOrder('sm', 'wake');
  const update = store.sessionsTable.updateEntity;
  let claimed = false;
  t.mock.method(store.sessionsTable, 'updateEntity', async (entity, ...args) => {
    if (!claimed && entity.partitionKey === 'session' && JSON.parse(entity.payloadJson).runnerEpoch === 2) {
      claimed = true;
      assert.deepEqual(await peer.getWorkOrder('sm', 'wake'), before);
      await peer.mutateWorkOrder('sm', 'wake', (order) => ({ patch: {
        followupHook: { ...order.followupHook, wakeLeaseUntil: Date.now() + FOLLOWUP_LEASE_MS },
      } }));
    }
    return update(entity, ...args);
  });
  const result = await checkpoint();
  assert.ok(claimed);
  assert.equal(result.status, 409);
  assert.equal((await store.getSession('sm')).runnerEpoch || 1, 1);
  assert.deepEqual(await store.getPendingTurn('a', pending.turnId), pending);
});

for (const { name, create } of STORE_FACTORIES) {
  test(`${name}: replacing a pinned order blocks only that checkpoint, not a subsequent retry`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const store = create();
    const { checkpoint, pending, wake } = await interruptedWake(t, store);
    const before = await store.getWorkOrder('sm', 'wake');
    const getHost = store.getHost.bind(store);
    t.mock.method(store, 'getHost', async (id) => {
      await store.createWorkOrder('sm', {
        ...before, followupHook: { ...before.followupHook, wakeLeaseUntil: Date.now() + FOLLOWUP_LEASE_MS },
      });
      return getHost(id);
    }, { times: 1 });
    assert.equal((await checkpoint()).status, 409);
    assert.deepEqual(await store.getPendingTurn('a', pending.turnId), pending);
    await store.mutateWorkOrder('sm', 'wake', () => ({ patch: { followupHook: before.followupHook } }));
    assert.equal((await checkpoint()).status, 201);
    assert.equal(await store.getPendingTurn('a', pending.turnId), null);
    const retry = await wake(async (target, hostId, envelope, options) => {
      await target.enqueuePendingTurn(hostId, envelope.turnId, envelope, options);
      return { sent: await options.beforeSend() };
    });
    assert.equal(retry.followupHook.wakeAttempts, 1);
    assert.equal((await store.getPendingTurn('a', pending.turnId)).envelope.payload.runnerEpoch, 2);
  });
}

test('a stale executor cannot publish a work order or release a newer claim for the same order', async () => {
  for (const store of [new MemoryStore(), createAzureStore()]) {
    const workOrderId = 'task';
    const reserve = (leaseId) => store.reserveWorkOrderDispatch('room', 'feature', { workOrderId, leaseId }, {
      allowReplace: (prior) => !prior.committed && prior.leaseId === 'old',
    });
    assert.ok((await reserve('old')).reserved);
    assert.ok((await reserve('current')).reserved);
    assert.equal(await store.releaseWorkOrderDispatch('room', 'feature', workOrderId, 'old'), false);
    const record = { workOrderId, appends: [{ content: 'x'.repeat(340_000) }] };
    const save = (id) => store.createWorkOrder('room', record, {
      ifAbsent: true, executor: { key: 'feature', leaseId: id, expiresAt: Date.now() + 60000 },
    });
    assert.equal(await save('old'), null);
    assert.equal(await store.getWorkOrder('room', workOrderId), null);
    if (store.blobContainer) assert.deepEqual(await Array.fromAsync(store.blobContainer.listBlobsFlat()), []);
    assert.equal((await save('current')).workOrderId, workOrderId);
    assert.equal(await store.releaseWorkOrderDispatch('room', 'feature', workOrderId, 'current'), false);
    assert.equal((await reserve('next')).reserved, false);
    for (const opts of [{ includeAll: true }, { sweepAfterId: '' }]) {
      assert.deepEqual((await store.listWorkOrders('room', 1, opts)).map((o) => o.workOrderId), ['task']);
    }
  }
});

test('fenced verifier rework distinguishes withdrawal, host delivery and stale pending reads', async (t) => {
  const env = {
    HUB_HOST_TOKEN: 'append-rework-host-token',
    HUB_MEMBERS_JSON: JSON.stringify([{ memberId: 'owner', role: 'owner' }]),
    WEB_PUBSUB_CONNECTION_STRING: 'Endpoint=https://pubsub.example.test;AccessKey=test-key',
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  for (const { name, create } of STORE_FACTORIES.slice(0, 2)) {
    for (const mode of [
      'withdraw and retry', 'heartbeat then withdraw', 'poll wins', 'host ACK wins CAS',
      'receipt wins rollback', 'binding changes during poll', 'unproven ACK',
    ]) await t.test(`${name}: ${mode}`, async (t) => {
      const store = create();
      resetStoreForTest(store);
      t.after(() => resetStoreForTest());
      const sent = [];
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(new URL(url).hostname, 'pubsub.example.test');
        sent.push(JSON.parse(options.body));
        return { ok: true, status: 202 };
      });
      await store.upsertHost({ hostId: 'worker' });
      await store.saveAgentNode({ agentId: 'worker', allowedMembers: ['owner'], tokenHash: `sha256:${sha256Hex(env.HUB_HOST_TOKEN)}` });
      await store.createSession({ sessionId: 'room', hostId: 'lead', memberId: 'owner', isSuperMaster: true });
      await store.createSession({ sessionId: 'exec', hostId: 'worker', memberId: 'owner', workOrderRoomId: 'room', workOrderId: 'task' });
      const turnId = 'tr_run', appendId = 'app_run';
      const headers = new Headers({ authorization: `Bearer ${env.HUB_HOST_TOKEN}`, 'x-hub-host-id': 'worker' });
      const poll = async () => {
        const response = await handleListPendingTurns({ headers });
        assert.equal(response.status, 200);
        return response.jsonBody.pendingTurns;
      };
      await store.createWorkOrder('room', {
        workOrderId: 'task', title: 'Rework', status: 'completed', verificationStatus: 'rejected',
        dispatchedBySuperMasterSessionId: 'room', targetHostIds: ['worker'],
        nodes: { worker: { hostId: 'worker', execSessionId: 'exec', status: 'completed' } },
        verificationRunId: 'run', verificationReworkRunId: 'run', verificationReworkPending: true,
        verificationReworkAppendId: appendId, verificationReworkTurnId: turnId,
        verificationReworkEvidence: 'Repair the result.', appends: [{ appendId: 'prior', status: 'completed' }],
      });
      const load = () => store.getWorkOrder('room', 'task');
      const before = await load();
      const rework = () => returnVerifierRework(store, before, {
        ok: true, actorType: 'host', hostId: 'lead', dispatchSource: 'lead_auto', delegatedBySuperMaster: true,
        member: { memberId: 'owner', role: 'owner' },
      });
      const enqueue = store.enqueuePendingTurn.bind(store);
      if (mode === 'unproven ACK') {
        await enqueue('worker', turnId, { sessionId: 'exec', turnId, payload: {} }, { dispatchLeaseSeq: 2 });
        assert.equal(await store.ackPendingTurn('worker', turnId), true);
        await assert.rejects(rework(), /acknowledg/i);
        assert.equal((await load()).appends.at(-1).dispatchStatus, 'pending');
        assert.equal(sent.filter((event) => event.turnId === turnId).length, 0);
        return;
      }

      if (mode === 'host ACK wins CAS') {
        const mutate = store.mutateSession.bind(store);
        t.mock.method(store, 'mutateSession', (id, mutator, options) => mutate(id, async (current) => {
          const change = await mutator(current);
          if (id !== 'exec' || !current.queueActiveTurns?.[turnId] || !change?.patch?.queueActiveTurns
            || change.patch.queueActiveTurns[turnId]) return change;
          const ack = await handleAckPendingTurn({ headers, params: { turnId } });
          assert.equal(ack.jsonBody.acked, true);
          return change;
        }, options));
      }
      if (mode === 'receipt wins rollback') {
        const ack = store.ackPendingTurn.bind(store);
        t.mock.method(store, 'ackPendingTurn', async (hostId, id, options) => {
          const retired = await ack(hostId, id, options);
          assert.ok(retired && options?.retireUnsent);
          // A terminal receipt commits after pending withdrawal but before order rollback.
          await store.appendMessage('exec', {
            messageId: executionReceiptId(turnId, true), turnId, role: 'assistant', status: 'completed', content: 'Done.',
          }, { insertOnly: true });
          return retired;
        }, { times: 1 });
      }
      let firstPending;
      t.mock.method(store, 'enqueuePendingTurn', async (hostId, id, ...args) => {
        const pending = await enqueue(hostId, id, ...args);
        assert.equal(id, turnId);
        firstPending = pending;
        if (mode === 'poll wins') assert.deepEqual((await poll()).map((entry) => entry.turnId), [turnId]);
        if (mode === 'heartbeat then withdraw') {
          const getPending = t.mock.method(store, 'getPendingTurn');
          await sessionQueue.recoverHostQueues(store, 'worker');
          assert.ok(getPending.mock.calls.some(({ arguments: args }) => args[1] === turnId), 'Recovery inspected the pending append');
          getPending.mock.restore();
          assert.equal((await store.getSession('exec')).queueActiveTurns[turnId].deliveredAt, undefined);
        }
        if (mode === 'binding changes during poll') {
          const getPending = store.getPendingTurn.bind(store);
          const changeBinding = t.mock.method(store, 'getPendingTurn', async (...args) => {
            const row = await getPending(...args);
            await store.mutateWorkOrder('room', 'task', () => ({ patch: { stoppedAt: new Date().toISOString() } }));
            return row;
          }, { times: 1 });
          assert.deepEqual(await poll(), []);
          assert.equal(changeBinding.mock.callCount(), 1);
          assert.equal(pendingTurnDigest(await getPending(hostId, id)), pendingTurnDigest(pending), 'The stale poll did not ACK the fenced row');
          assert.equal((await store.getSession('exec')).queueActiveTurns[turnId].deliveredAt, undefined);
          await store.mutateWorkOrder('room', 'task', () => ({ patch: { stoppedAt: '' } }));
          assert.deepEqual((await poll()).map((entry) => entry.turnId), [turnId]);
        }
        await store.updateSession('exec', { workspacePath: 'revoked-workspace' });
        return pending;
      }, { times: 1 });
      const retry = ['withdraw and retry', 'heartbeat then withdraw'].includes(mode);
      if (retry) {
        const mutate = store.mutateWorkOrder.bind(store);
        const interrupted = new Error('Interrupted before recording the rework response');
        t.mock.method(store, 'mutateWorkOrder', (roomId, workOrderId, mutator, options) => mutate(roomId, workOrderId, async (order) => {
          const change = await mutator(order);
          if (change?.patch?.verificationReworkPending === false && order.appends.length === before.appends.length) throw interrupted;
          return change;
        }, options));
        await assert.rejects(rework(), interrupted);
        assert.deepEqual({ ...await load(), updatedAt: before.updatedAt }, before);
        assert.equal(await store.getPendingTurn('worker', turnId), null);
        assert.equal((await store.getSession('exec')).queueActiveTurns?.[turnId], undefined);
        assert.equal(sent.filter((event) => event.turnId === turnId).length, 0);
        assert.equal(await enqueue('worker', turnId, firstPending.envelope, {
          dispatchLeaseSeq: firstPending.dispatchLeaseSeq, reportAcknowledged: true,
        }), null, 'A stale producer cannot reclaim or acknowledge a withdrawn fence');
        await store.updateSession('exec', { workspacePath: '' });
      }
      const order = await rework();
      assert.equal(order.verificationReworkPending, false);
      assert.deepEqual(order.appends.slice(0, -1), before.appends);
      assert.equal(order.appends.at(-1).appendId, appendId);
      assert.equal(order.appends.at(-1).dispatchStatus, 'queued');
      assert.equal(order.verificationStatus, 'pending_delivery');
      const deliveries = sent.filter((event) => event.type === 'turn.start' && event.turnId === turnId);
      const pending = await store.getPendingTurn('worker', turnId);
      if (!retry) {
        assert.equal(deliveries.length, 0, 'No send after poll exposure or a host ACK');
        if (['host ACK wins CAS', 'receipt wins rollback'].includes(mode)) assert.equal(pending, null);
        else assert.equal(pendingTurnDigest(pending), pendingTurnDigest(firstPending));
        if (mode === 'receipt wins rollback') assert.ok(await findStoredAppendReceipt(store, order, order.appends.at(-1)));
        else assert.ok((await store.getSession('exec')).queueActiveTurns[turnId].deliveredAt);
      } else {
        assert.equal(deliveries.length, 0, 'Reclaimed background dispatch is HTTP-only');
        assert.equal(pending.envelope.payload.workOrderAppendId, appendId);
        assert.ok(pending.dispatchLeaseSeq > firstPending.dispatchLeaseSeq);
      }
    });
  }
});

test('denied append rollback releases only its matching executor in the same mutation', async () => {
  for (const store of [new MemoryStore(), createAzureStore()]) {
    const executor = { key: 'feature', leaseId: 'original', expiresAt: Date.now() + 60000 };
    const reserve = (leaseId) => store.reserveWorkOrderDispatch('room', executor.key, { workOrderId: 'task', leaseId });
    assert.ok((await reserve(executor.leaseId)).reserved);
    await store.createWorkOrder('room', { workOrderId: 'task' });
    await store.mutateWorkOrder('room', 'task', () => ({ patch: { appends: [{ appendId: 'repair', status: 'running' }] } }), { executor });
    const undo = (leaseId) => store.mutateWorkOrder('room', 'task', () => ({
      patch: { appends: [] }, releaseExecutor: { ...executor, leaseId },
    }));
    assert.equal((await undo('stale')).result.staleExecutor, true);
    assert.equal((await store.getWorkOrder('room', 'task')).appends.length, 1);
    assert.equal((await reserve('new')).reserved, false);
    assert.deepEqual((await undo(executor.leaseId)).workOrder.appends, []);
    assert.equal(await store.releaseWorkOrderDispatch('room', executor.key, 'task', executor.leaseId), true);
    assert.ok((await reserve('new')).reserved);
  }
});

for (const append of [false, true]) for (const takeoverWins of [false, true]) {
  test(`Azure ${append ? 'append' : 'creation'}: ${takeoverWins ? 'takeover' : 'publication'} wins one atomic claim`, async (t) => {
    const store = createAzureStore();
    const table = store.sessionsTable;
    const workOrderId = 'initial';
    const executor = { key: 'slot', leaseId: 'first', expiresAt: Date.now() + 120000 };
    if (append) await store.createWorkOrder('room', { workOrderId, appends: [] });
    await store.reserveWorkOrderDispatch('room', 'slot', { workOrderId, leaseId: 'first' });
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const original = table.submitTransaction;
    t.mock.method(table, 'submitTransaction', async (actions) => {
      entered.resolve();
      await resume.promise;
      return original(actions);
    }, { times: 1 });
    const save = append
      ? store.mutateWorkOrder('room', workOrderId, () => ({
        patch: { appends: [{ appendId: 'repair', status: 'queued' }] }, result: { saved: true },
      }), { executor })
      : store.createWorkOrder('room', { workOrderId }, { ifAbsent: true, executor });
    await Promise.race([entered.promise, save.then(() => assert.fail('Expected atomic publication.'))]);
    const replacing = Promise.withResolvers();
    const replace = Promise.withResolvers();
    const update = table.updateEntity;
    t.mock.method(table, 'updateEntity', async (...args) => {
      replacing.resolve();
      await replace.promise;
      return update(...args);
    }, { times: 1 });
    const takeover = store.reserveWorkOrderDispatch('room', 'slot', { workOrderId: 'replacement', leaseId: 'second' },
      { allowReplace: (prior) => !prior.committed });
    await Promise.race([replacing.promise, takeover.then(() => assert.fail('Expected conditional takeover.'))]);
    if (takeoverWins) {
      replace.resolve();
      await takeover;
      resume.resolve();
    } else {
      resume.resolve();
      await save;
      replace.resolve();
    }
    assert.equal((await takeover).reserved, takeoverWins);
    const result = await save;
    if (append) {
      assert.equal(Boolean(result.result.staleExecutor), takeoverWins);
      assert.equal((await store.getWorkOrder('room', workOrderId)).appends.length, takeoverWins ? 0 : 1);
    } else {
      assert.equal(Boolean(result), !takeoverWins);
      assert.equal(Boolean(await store.getWorkOrder('room', workOrderId)), !takeoverWins);
    }
  });
}

test('protocol probe slot is bounded per host and rejects stale cross-instance receipts', async () => {
  const a = createAzureStore();
  const b = Object.assign(createAzureStore(), { sessionsTable: a.sessionsTable });
  const record = { runId: 'original' };
  assert.equal(await a.getProtocolProbe('host'), null);
  const creates = await Promise.all([a, b].map(store => store.saveProtocolProbe('host', undefined, record)));
  assert.deepEqual(creates.sort(), [false, true]);
  const old = await b.getProtocolProbe('host');
  assert.deepEqual(old.value, record);
  assert.equal(await a.saveProtocolProbe('host', old.etag, { runId: 'new' }), true);
  assert.equal(await b.saveProtocolProbe('host', old.etag, { ...record, status: 'passed' }), false);
  assert.equal((await b.getProtocolProbe('host')).value.runId, 'new');
  assert.equal(await a.getProtocolProbe('another'), null);
});

test('room sweep lease deduplicates Azure workers and recovers after a lost invocation', async () => {
  const a = createAzureStore();
  const b = Object.assign(createAzureStore(), { sessionsTable: a.sessionsTable });
  const [first, second] = await Promise.all([a, b].map((store) => store.claimRoomBatchSweep(1_000, 121_000)));
  assert.equal([first, second].filter(Boolean).length, 1);
  const [holder, peer] = first ? [a, b] : [b, a];
  assert.equal(await peer.claimRoomBatchSweep(61_000, 181_000), false);
  assert.equal(await holder.finishRoomBatchSweep(121_000, 61_000), true);
  assert.equal(await peer.claimRoomBatchSweep(60_999, 180_999), false);
  assert.deepEqual(await peer.claimRoomBatchSweep(61_000, 181_000), { cursor: null });

  assert.deepEqual(await holder.claimRoomBatchSweep(181_000, 301_000), { cursor: null });
  assert.equal(await peer.finishRoomBatchSweep(181_000, 121_000), false);
  assert.equal(await peer.claimRoomBatchSweep(181_001, 301_001), false);
});

test('an Azure room sweep losing the CAS on an expired row cannot erase its checkpoint', async (t) => {
  const a = createAzureStore();
  const b = Object.assign(createAzureStore(), { sessionsTable: a.sessionsTable });
  const cursor = { roomId: 'room_b', stage: 'orders', afterOrderId: 'order_a' };
  assert.ok(await a.claimRoomBatchSweep(1_000, 121_000));
  assert.equal(await a.finishRoomBatchSweep(121_000, 2_000, cursor), true);

  const update = a.sessionsTable.updateEntity.bind(a.sessionsTable);
  const conflicts = [];
  t.mock.method(a.sessionsTable, 'updateEntity', async (...args) => {
    try { return await update(...args); }
    catch (error) { conflicts.push(error.statusCode); throw error; }
  });
  const claims = await Promise.all([a, b].map((store) => store.claimRoomBatchSweep(2_000, 122_000)));
  assert.deepEqual(conflicts, [412]);
  assert.deepEqual(claims.filter(Boolean), [{ cursor }]);
  assert.equal(await b.finishRoomBatchSweep(121_000, 2_001, null), false);
  assert.deepEqual(await a.claimRoomBatchSweep(122_000, 242_000), { cursor }, 'expired replacement lease retains cursor');
});

test('verification retry shares the scan fence but does not wait for or move the scan throttle', async (t) => {
  for (const [label, grabStores] of [
    ['memory', () => { const store = new MemoryStore(); return [store, store]; }],
    ['Azure', () => {
      const store = createAzureStore();
      return [store, Object.assign(createAzureStore(), { sessionsTable: store.sessionsTable })];
    }],
  ]) await t.test(label, async () => {
    const [a, b] = grabStores();
    const cursor = { roomId: 'room', baseRetries: [{ roomId: 'room', workOrderId: 'retry' }] };
    const options = { baseRetryOnly: true };
    assert.equal(await a.claimRoomBatchSweep(1_000, 121_000, options), false, 'no pending retry');
    assert.ok(await a.claimRoomBatchSweep(1_000, 121_000));
    assert.equal(await b.claimRoomBatchSweep(2_000, 122_000, options), false, 'scan owns the lease');
    assert.equal(await a.finishRoomBatchSweep(121_000, 61_000, cursor), true);
    const claims = await Promise.all([a, b].map((s) => s.claimRoomBatchSweep(2_000, 122_000, options)));
    assert.deepEqual(claims.filter(Boolean), [{ cursor, nextScanAt: 61_000 }]);
    assert.equal(await a.claimRoomBatchSweep(61_000, 181_000), false, 'retry owns the lease');
    const recovered = await b.claimRoomBatchSweep(122_000, 242_000, options);
    assert.deepEqual(recovered, { cursor, nextScanAt: 61_000 }, 'expired retry leaves the checkpoint intact');
    assert.equal(await a.finishRoomBatchSweep(122_000, 61_000, null), false);
    const { baseRetries, ...remaining } = recovered.cursor;
    assert.equal(await b.finishRoomBatchSweep(242_000, recovered.nextScanAt, remaining), true);
    assert.equal(await a.claimRoomBatchSweep(123_000, 243_000, options), false, 'drained cursor has no retry');
    assert.deepEqual(await a.claimRoomBatchSweep(123_000, 243_000), { cursor: remaining });
  });
});

test('room sweep keyset pages agree across stores despite inserts, deletes and reordered activity', async () => {
  for (const store of [new MemoryStore(), createAzureStore()]) {
    for (const id of ['z', 'a', 'Z']) {
      await store.createSession({ sessionId: id, memberId: 'owner' });
      await store.createWorkOrder('room', { workOrderId: id });
    }
    const sessionsAfter = async (id) => (await store.listSessionsForMember('', true, { sweepAfterId: id, limit: 1 }))
      .map((row) => row.sessionId);
    const ordersAfter = async (id) => (await store.listWorkOrders('room', 1, { sweepAfterId: id }))
      .map((row) => row.workOrderId);
    assert.deepEqual(await sessionsAfter(''), ['Z']);
    assert.deepEqual(await ordersAfter(''), ['Z']);
    await store.deleteSession('Z');
    await store.createSession({ sessionId: 'A', memberId: 'owner' });
    await store.createWorkOrder('room', { workOrderId: 'A' });
    await store.mutateWorkOrder('room', 'z', () => ({ patch: { title: 'still last' } }));
    assert.deepEqual(await sessionsAfter('Z'), ['a']);
    assert.deepEqual(await ordersAfter('Z'), ['a']);
    assert.deepEqual(await ordersAfter('a'), ['z']);
  }
});

function prReady(headSha = 'a'.repeat(40)) {
  return {
    state: 'pr_ready', repo: 'cloga/web-agent-hub', prNumber: 145,
    prUrl: 'https://github.com/cloga/web-agent-hub/pull/145', headSha, riskTier: 'L2',
    requiredChecks: ['API'],
    checkRuns: [{ name: 'API', headSha, status: 'completed', conclusion: 'success' }],
  };
}

test('delivery evidence round-trips through MemoryStore and Azure Table/Blob, including budget trimming', async () => {
  for (const store of [new MemoryStore(), createAzureStore()]) {
    const original = prReady();
    const followup = prReady('b'.repeat(40));
    const prompt = 'Work order context. '.repeat(2000);
    await store.createWorkOrder('room', {
      workOrderId: 'evidence', prompt, deliveryEvidence: original,
      appends: [{ appendId: 'followup', deliveryEvidence: followup }],
    });
    const fromTable = await store.getWorkOrder('room', 'evidence');
    if (store instanceof AzureStorageStore) {
      assert.ok(fromTable.prompt.length < prompt.length);
      assert.ok((await store.sessionsTable.getEntity('wo_room', 'evidence')).payloadJson);
    }
    assert.deepEqual(fromTable.deliveryEvidence, original);
    assert.deepEqual(fromTable.appends[0].deliveryEvidence, followup);

    await store.mutateWorkOrder('room', 'evidence', (order) => ({
      patch: { appends: [{ ...order.appends[0], content: 'x'.repeat(340_000) }] },
    }));
    if (store instanceof AzureStorageStore) {
      assert.ok((await store.sessionsTable.getEntity('wo_room', 'evidence')).payloadBlobKey);
    }
    const fromBlob = await store.getWorkOrder('room', 'evidence');
    assert.deepEqual(fromBlob.deliveryEvidence, original);
    assert.deepEqual(fromBlob.appends[0].deliveryEvidence, followup);
  }
});

test('ledger projections keep a missing merge receipt in flight even when the order overflows to Blob', async () => {
  for (const store of [new MemoryStore(), createAzureStore()]) {
    await store.createWorkOrder('room', {
      workOrderId: 'merge', status: 'completed', verificationStatus: 'verified', verificationRunId: 'review',
      verificationStrategy: 'hub_unified_premerge',
      mergeState: { status: 'inconclusive', verificationRunId: 'review' },
      appends: [{ content: 'x'.repeat(340_000), status: 'completed' }],
    });
    if (store instanceof AzureStorageStore) {
      assert.ok((await store.sessionsTable.getEntity('wo_room', 'merge')).listSummaryJson);
    }
    const [projected] = await store.listWorkOrders('room', 1, { projection: 'summary' });
    assert.equal(classifyWorkOrder(projected), 'in_flight');
  }
});

async function startEvidenceOrder(store, { append = false } = {}) {
  await store.createSession({ sessionId: 'room', memberId: 'owner', kind: 'room', participants: ['worker'] });
  await store.createSession({
    sessionId: 'execution', memberId: 'owner', hostId: 'worker',
    workOrderId: 'evidence', workOrderRoomId: 'room',
  });
  await store.createWorkOrder('room', {
    workOrderId: 'evidence', status: 'running', verificationStrategy: 'hub_unified_premerge',
    configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
    targetHostIds: ['worker'],
    nodes: { worker: { status: 'running', turnId: 'original', execSessionId: 'execution' } },
    appends: append ? [{
      appendId: 'followup', status: 'queued', turnId: 'followup',
      targetHostId: 'worker', execSessionId: 'execution',
    }] : [],
  });
  return async (turnId, fields, expectedStatus = 201, hostId = 'worker') => {
    const response = await handleAppendMessage({
      params: { sessionId: 'execution' },
      json: async () => ({ role: 'assistant', status: 'completed', turnId, ...fields }),
    }, { authenticatedHost: { hostId }, store });
    assert.equal(response.status, expectedStatus, JSON.stringify(response.jsonBody?.error));
    return store.getWorkOrder('room', 'evidence');
  };
}

test('work-order promotion retries an interrupted append with its original identity on both stores', async (t) => {
  const env = {
    HUB_SESSION_SECRET: 'test-append-promotion',
    HUB_MEMBERS_JSON: JSON.stringify([{ memberId: 'owner', role: 'owner' }]),
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  for (const { name, create } of STORE_FACTORIES.slice(0, 2)) {
    for (const mode of ['primary', 'append', 'revoked']) {
      await t.test(`${name}: ${mode}`, async (t) => {
        const primary = mode === 'primary';
        const store = create();
        resetStoreForTest(store);
        t.after(() => resetStoreForTest());
        const complete = await startEvidenceOrder(store, { append: !primary });
        const load = () => store.getWorkOrder('room', 'evidence');
        const predecessor = primary ? 'original' : 'followup';
        if (!primary) await store.mutateWorkOrder('room', 'evidence', (order) => ({
          patch: {
            nodes: { worker: { ...order.nodes.worker, status: 'completed' } },
            appends: [{ ...order.appends[0], status: 'running', dispatchStatus: 'queued' }],
          },
        }));
        await store.upsertHost({ hostId: 'worker' });
        const cookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
        const append = (key) => handleAppendWorkOrder({
          params: { sessionId: 'room', workOrderId: 'evidence' },
          headers: new Headers({ cookie }),
          json: async () => ({ content: `Follow-up ${key}`, idempotencyKey: key }),
        });
        const interrupted = new Error('Pending row write interrupted');
        t.mock.method(store, 'enqueuePendingTurn', async () => { throw interrupted; }, { times: 1 });
        await assert.rejects(append('second'), interrupted);
        const second = (await load()).appends.at(-1);
        assert.equal(second.status, 'queued');
        assert.equal(await store.getPendingTurn('worker', second.turnId), null);
        const thirdResponse = await append('third');
        assert.equal(thirdResponse.status, 200);
        const third = thirdResponse.jsonBody.append;
        assert.equal(await store.getPendingTurn('worker', third.turnId), null, 'third must not overtake second');

        const failure = { role: 'system', status: 'failed', content: 'Predecessor failed.' };
        if (mode === 'revoked') {
          await store.mutateWorkOrder('room', 'evidence', (order) => ({
            patch: { appends: order.appends.map((entry) => entry.appendId === second.appendId
              ? { ...entry, requestedBy: { memberId: 'former-member' } } : entry) },
          }));
          const order = await complete(predecessor, failure);
          const failed = order.appends.find((entry) => entry.appendId === second.appendId);
          assert.equal(failed.status, 'failed');
          assert.match(failed.error, /no longer authorized/);
          assert.equal(await store.getPendingTurn('worker', second.turnId), null);
          assert.equal((await store.getPendingTurn('worker', third.turnId))?.envelope.payload.workOrderAppendId, third.appendId);
          return;
        }
        if (primary) {
          t.mock.method(store, 'enqueuePendingTurn', async () => { throw interrupted; }, { times: 1 });
          await assert.rejects(complete(predecessor, failure), interrupted);
          await reconcileWorkOrderLiveness(store, 'room', await load(), Date.now(), { appendOnly: true });
        } else {
          await store.mutateWorkOrder('room', 'evidence', (order) => ({
            patch: { appends: order.appends.map((entry) => {
              if (entry.appendId !== second.appendId) return entry;
              const { dispatchStatus, ...legacy } = entry;
              return legacy;
            }) },
          }));
          await Promise.all([complete(predecessor, failure), complete(predecessor, failure)]);
        }
        const pending = await store.getPendingTurn('worker', second.turnId);
        assert.equal(pending?.envelope.payload.workOrderAppendId, second.appendId);
        assert.equal((await load()).appends.find((entry) => entry.appendId === second.appendId).dispatchStatus, 'queued');
        assert.equal((await store.listMessages('execution')).filter((msg) => msg.role === 'user' && msg.turnId === second.turnId).length, 1);
        assert.equal(await store.getPendingTurn('worker', third.turnId), null);
        await complete(second.turnId, { content: 'Second completed.' });
        assert.equal((await store.getPendingTurn('worker', third.turnId))?.envelope.payload.workOrderAppendId, third.appendId);
      });
    }
  }
});

test('late queue ACKs cannot settle a newer registration or delete a replaced pending row', async (t) => {
  for (const { name, create } of STORE_FACTORIES.slice(0, 2)) {
    await t.test(name, async (t) => {
      const store = create();
      resetStoreForTest(store);
      t.after(() => resetStoreForTest());
      await store.saveAgentNode({ agentId: 'worker', tokenHash: `sha256:${sha256Hex('test-ack-token')}` });
      await store.createSession({ sessionId: 'direct', hostId: 'worker' });
      await store.updateSession('direct', { queueActiveTurns: {
        old: { hostId: 'worker', createdAt: '2026-01-01T00:00:00.000Z' },
        newer: { hostId: 'worker', createdAt: '2026-01-01T00:00:01.000Z' },
      } });
      const envelope = (turnId, prompt) => ({ type: 'turn.start', sessionId: 'direct', turnId, payload: { prompt } });
      const ack = async (turnId) => {
        const result = await handleAckPendingTurn({
          params: { turnId },
          headers: new Headers({ 'x-hub-host-id': 'worker', authorization: 'Bearer test-ack-token' }),
        });
        assert.equal(result.status, 200);
        return result.jsonBody.acked;
      };
      await store.enqueuePendingTurn('worker', 'old', envelope('old', 'old'));
      assert.equal(await ack('old'), true);
      await sessionQueue.settleSessionQueue(store, 'direct', ['old'], 'worker');
      assert.deepEqual((await store.getSession('direct')).queueActiveTurns, {
        newer: { hostId: 'worker', createdAt: '2026-01-01T00:00:01.000Z' },
      });
      await store.enqueuePendingTurn('worker', 'newer', envelope('newer', 'first write'));
      const getPending = store.getPendingTurn.bind(store);
      t.mock.method(store, 'getPendingTurn', async (hostId, turnId) => {
        const observed = await getPending(hostId, turnId);
        await store.enqueuePendingTurn(hostId, turnId, envelope(turnId, 'replacement'));
        return observed;
      }, { times: 1 });
      assert.equal(await ack('newer'), false);
      assert.equal((await getPending('worker', 'newer'))?.envelope.payload.prompt, 'replacement');
      assert.equal((await store.getSession('direct')).queueActiveTurns.newer.deliveredAt, undefined);
    });
  }
});

test('long original and append callbacks persist exact-SHA candidates, not independently verified evidence', async () => {
  for (const store of [new MemoryStore(), createAzureStore()]) {
    const complete = await startEvidenceOrder(store);
    const original = prReady();
    const longReply = 'Implementation notes.\n'.repeat(150);
    const order = await complete('original', {
      status: undefined, deliveryState: 'has_result',
      content: `${longReply}\`\`\`json\n${JSON.stringify(original)}\n\`\`\``,
    });
    assert.ok(!order.nodes.worker.resultPreview.includes('pr_ready'));
    assert.deepEqual(order.deliveryEvidence, original);
    const originalPrecheck = runStage1DeterministicPrecheck(order);
    assert.equal(originalPrecheck.passed, false);
    assert.match(originalPrecheck.shortCircuitReason, /Independent GitHub/);

    await store.mutateWorkOrder('room', 'evidence', () => ({
      patch: { appends: [{
        appendId: 'followup', status: 'running', turnId: 'followup',
        targetHostId: 'worker', execSessionId: 'execution',
      }] },
    }));
    const followup = prReady('b'.repeat(40));
    const { state, ...fields } = followup;
    const afterAppend = await complete('followup', {
      status: undefined, deliveryState: 'has_result',
      content: longReply,
      result: `${longReply}~~~json\n${JSON.stringify({ ...fields, status: state })}\n~~~`,
    });
    assert.deepEqual(afterAppend.deliveryEvidence, original);
    assert.ok(!afterAppend.appends[0].resultPreview.includes('pr_ready'));
    assert.deepEqual(afterAppend.appends[0].deliveryEvidence, followup);
    const appendPrecheck = runStage1DeterministicPrecheck(afterAppend);
    assert.equal(appendPrecheck.passed, false);
    assert.match(appendPrecheck.shortCircuitReason, /Independent GitHub/);
    assert.equal(appendPrecheck.headSha, followup.headSha);
  }
});

test('both adapters supply primary and append candidates during a rolling bridge update, but cannot pass Stage-1 alone', async (t) => {
  const { WebAgentHubBridge } = await import('../../adapters/shared/bridge.mjs');
  const root = mkdtempSync(join(tmpdir(), 'wah-evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [adapterType, storeFactory] of [['copilot-cli', () => new MemoryStore()], ['dsh', createAzureStore]]) {
    for (const mode of ['legacy', 'bound', 'structured']) {
      await t.test(`${adapterType}: ${mode} envelope`, async (t) => {
        const legacy = mode === 'legacy';
        const store = storeFactory();
        const complete = await startEvidenceOrder(store);
        for (const [turnId, headSha] of [['original', 'a'.repeat(40)], ['followup', 'b'.repeat(40)]]) {
          await t.test(turnId, async () => {
            const isAppend = turnId === 'followup';
            if (isAppend) await store.mutateWorkOrder('room', 'evidence', () => ({
              patch: { appends: [{
                appendId: 'followup', status: 'running', turnId, targetHostId: 'worker', execSessionId: 'execution',
              }] },
            }));
            const evidence = prReady(headSha);
            const receipts = [];
            const bridge = new WebAgentHubBridge({
              hubUrl: 'https://hub.example', hostId: 'worker', hostToken: 'fixture', adapterType, workspacesBaseRoot: root,
              runTurnPreflightImpl: async () => ({ ok: true, githubTaskContext: null }),
              runner: { runTurn: async ({ hubTools }) => {
                const tool = hubTools.find((item) => item.name === 'submit_pr_ready');
                if (mode === 'structured') {
                  const result = await tool.execute({ prNumber: 145, headSha, riskTier: 'L2', passedChecks: ['API'] });
                  assert.equal(result.staged, true);
                  return { text: 'All changes are ready for independent review.' };
                }
                assert.equal(tool, undefined);
                return { text: isAppend ? JSON.stringify(evidence, null, 2) : `\`\`\`json\n${JSON.stringify(evidence)}\n\`\`\`` };
              } },
              fetchImpl: async (url, init) => {
                if (String(url).endsWith('/messages')) receipts.push(JSON.parse(init.body));
                return { ok: true, status: 201, json: async () => ({}) };
              },
              logger: { info() {}, warn() {}, error() {} },
            });
            bridge.publishToSession = () => {};
            const envelope = {
              v: '1.0', type: 'turn.start', sessionId: 'execution', turnId, hostId: 'worker',
              payload: {
                prompt: 'Deliver the PR.', reportFailureToHub: true,
                ...(legacy ? {} : {
                  workOrderId: 'evidence', workOrderRoomId: 'room', projectRepo: { repo: evidence.repo },
                  ...(isAppend ? { workOrderAppendId: 'followup' } : {}),
                }),
                member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
              },
            };
            const bound = await bindWorkOrderTurn(store, await store.getSession('execution'), 'worker', envelope);
            await bridge._runTurn(mode === 'structured' ? bound.envelope : envelope);
            assert.equal(receipts.length, 1);
            const [receipt] = receipts;
            assert.equal(receipt.role, 'assistant');
            assert.equal(receipt.status, 'completed');
            assert.equal(receipt.deliveryState, 'has_result');
            assert.deepEqual(receipt.deliveryEvidence, mode === 'structured' ? evidence : undefined);
            assert.deepEqual(receipt.deliveryBinding, {
              sessionId: 'execution', turnId,
              ...(legacy ? {} : {
                workOrderId: 'evidence', roomId: 'room', repo: evidence.repo,
                ...(isAppend ? { workOrderAppendId: 'followup' } : {}),
              }),
            });
            const assigned = await store.getWorkOrder('room', 'evidence');
            assert.deepEqual(extractWorkOrderDeliveryEvidence(receipt, assigned, { sessionId: 'execution', turnId }), evidence);
            for (const invalid of [
              { content: `[WORK_ORDER_BLOCKED]\n${receipt.content}` },
              { status: 'interrupted' },
              { deliveryState: 'in_flight' },
              { deliveryBinding: { ...receipt.deliveryBinding, prNumber: evidence.prNumber + 1 } },
              { deliveryBinding: { ...receipt.deliveryBinding, headSha: 'c'.repeat(40) } },
              { deliveryBinding: { ...receipt.deliveryBinding, workOrderAppendId: 'wrong-append' } },
            ]) {
              assert.equal(extractWorkOrderDeliveryEvidence({ ...receipt, ...invalid }, assigned, { sessionId: 'execution', turnId }), null);
            }
            const order = await complete(turnId, receipt);
            const precheck = runStage1DeterministicPrecheck(order);
            assert.equal(precheck.passed, false);
            assert.match(precheck.shortCircuitReason, /Independent GitHub/);
            assert.equal(precheck.headSha, headSha);
            assert.deepEqual(isAppend ? order.appends[0].deliveryEvidence : order.deliveryEvidence, evidence);
          });
        }
      });
    }
  }
});

test('Super Master Steer terminal and orphan recovery settle both active ledgers on both stores', async (t) => {
  const members = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'owner' }]);
  t.after(() => {
    if (members === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = members;
  });
  for (const [name, create] of [['Memory', () => new MemoryStore()], ['Azure', createAzureStore]]) {
    for (const mode of ['failure receipt', 'timeout receipt', 'idle orphan', 'old receipt replay', 'receipt write interrupted']) {
      await t.test(`${name}: ${mode}`, async (t) => {
        const store = create();
        const now = Date.now();
        const old = new Date(now - 100 * 60_000).toISOString();
        const hostId = 'host';
        const sessionId = 'sm';
        const queueTurn = { hostId, createdAt: old };
        const smTurn = { hostId, runnerEpoch: 1, startedAt: old };
        const fallbackParent = mode === 'failure receipt' ? 'other-parent' : 'parent';
        await store.saveAgentNode({ agentId: hostId, adapterType: 'copilot-cli', allowedMembers: ['owner'] });
        await store.upsertHost({ hostId, adapterType: 'copilot-cli' });
        await store.createSession({ sessionId, hostId, memberId: 'owner', isSuperMaster: true, sessionRole: 'super_master' });
        await store.updateSession(sessionId, {
          queueActiveTurns: {
            parent: queueTurn,
            absorbed: { ...queueTurn, parentTurnIds: ['parent'] },
            fallback: { ...queueTurn, parentTurnIds: [fallbackParent] },
          },
          superMasterActiveTurns: {
            parent: { ...smTurn, sourceMessageId: 'p' },
            absorbed: { ...smTurn, sourceMessageId: 'a', steerParentTurnId: 'parent' },
            fallback: { ...smTurn, sourceMessageId: 'f', steerParentTurnId: fallbackParent },
          },
        });
        for (const [messageId, turnId] of [['p', 'parent'], ['a', 'absorbed'], ['f', 'fallback']]) {
          await store.appendMessage(sessionId, { messageId, turnId, role: 'user', content: turnId });
        }
        await store.enqueuePendingTurn(hostId, 'fallback', {
          type: 'turn.start', hostId, sessionId, turnId: 'fallback', payload: { member: { memberId: 'owner' } },
        });
        const failure = { turnId: 'parent', role: 'system', status: 'failed', content: 'Parent failed' };
        const append = (body) => handleAppendMessage({
          params: { sessionId }, json: async () => body,
        }, { authenticatedHost: { hostId }, store });
        const recover = (tick, activeTurnIds = []) => sessionQueue.recoverHostQueues(store, hostId, {
          activeSessionIds: [], activeTurnIds, now: tick, orphanIdleConfirmMs: 1,
        });
        if (mode === 'idle orphan') {
          await recover(now, ['absorbed']);
          assert.ok((await store.getSession(sessionId)).superMasterActiveTurns.absorbed);
          await recover(now + 2);
          await recover(now + 4);
        } else if (mode === 'old receipt replay') {
          assert.equal((await append(failure)).status, 201);
          assert.ok((await store.getSession(sessionId)).superMasterActiveTurns.absorbed);
          const current = await store.getSession(sessionId);
          // A legacy heartbeat could have dropped only the queue ledger row.
          const { absorbed, ...queueActiveTurns } = current.queueActiveTurns;
          await store.updateSession(sessionId, { queueActiveTurns });
          await recover(now + 2, ['absorbed']);
          assert.ok((await store.getSession(sessionId)).superMasterActiveTurns.absorbed);
          await recover(now + 4);
          await recover(now + 6);
        } else if (mode === 'receipt write interrupted') {
          const error = new Error('Interrupted after storing completion and before settling the queue');
          t.mock.method(sessionQueue, 'settleSessionQueue', async () => { throw error; }, { times: 1 });
          await assert.rejects(append({ ...failure, steeredTurnIds: ['absorbed'] }), error);
          assert.ok((await store.getSession(sessionId)).queueActiveTurns.absorbed);
          assert.ok((await store.getSession(sessionId)).superMasterActiveTurns.absorbed);
          assert.equal((await append(failure)).status, 201);
        } else {
          const terminal = { ...failure, timedOut: mode === 'timeout receipt',
            steeredTurnIds: mode === 'failure receipt' ? ['absorbed', 'fallback'] : ['absorbed'] };
          const response = await append(terminal);
          assert.equal(response.status, 201);
          assert.deepEqual(response.jsonBody.message.steeredTurnIds, ['absorbed']);
          assert.equal((await append(terminal)).status, 201);
        }
        const session = await store.getSession(sessionId);
        assert.deepEqual(Object.keys(session.queueActiveTurns), ['fallback']);
        assert.deepEqual(Object.keys(session.superMasterActiveTurns), ['fallback']);
        assert.ok(await store.getPendingTurn(hostId, 'fallback'));
        assert.equal(shouldDeferBackgroundWake(session), true);
        assert.equal((await append({ turnId: 'fallback', role: 'assistant', content: 'Standalone result' })).status, 201);
        const settled = await store.getSession(sessionId);
        assert.deepEqual(settled.queueActiveTurns, {});
        assert.deepEqual(settled.superMasterActiveTurns, {});
        assert.equal(shouldDeferBackgroundWake(settled), false);
        assert.equal((await store.listMessages(sessionId)).filter((m) => m.turnId === 'absorbed' && m.role === 'user').length, 1);
      });
    }
  }
});

test('append receipt crash replay preserves direct Stage-1 delivery evidence on both stores', async (t) => {
  const success = { ...prReady(), tests: { passed: true } };
  const failure = { ...success, tests: { passed: false } };
  const fence = (value) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
  for (const [name, create] of [['MemoryStore', () => new MemoryStore()], ['AzureStorageStore', createAzureStore]]) {
    for (const [label, fields, expected] of [
      ['explicit conflict', { content: fence(success), deliveryEvidence: failure, deliveryEvidenceResolved: true }, null],
      ['result conflict', { content: fence(success), result: fence(failure) }, null],
      ['explicit failure', { content: fence(prReady()), deliveryEvidence: failure }, failure],
      ['explicit success', { content: 'Rework complete.', deliveryEvidence: success }, success],
      ['legacy completion', { status: undefined, durationMs: 42, content: fence(success) }, success],
      ['result success with large message', {
        status: undefined, deliveryState: 'has_result', content: 'Rework complete.\n'.repeat(22_000), result: fence(success),
      }, success],
    ]) {
      await t.test(`${name}: ${label}`, async (t) => {
        const verify = (order) => {
          assert.equal(order.appends[0].status, 'completed');
          const precheck = runStage1DeterministicPrecheck(order);
          assert.equal(precheck.passed, false);
          assert.equal(precheck.prReady?.headSha, expected?.headSha);
          assert.deepEqual(order.appends[0].deliveryEvidence, expected);
        };
        const direct = await startEvidenceOrder(create(), { append: true });
        await direct('original', { content: 'Initial delivery.' });
        verify(await direct('followup', fields));

        const store = create();
        const complete = await startEvidenceOrder(store, { append: true });
        await complete('original', { content: 'Initial delivery.' });
        const crash = new Error('Interrupted after receipt write, before work-order settlement');
        t.mock.method(store, 'mutateWorkOrder', async () => { throw crash; }, { times: 1 });
        await assert.rejects(complete('followup', fields), crash);

        const unsettled = await store.getWorkOrder('room', 'evidence');
        assert.equal(unsettled.appends[0].status, 'running');
        const receipt = await findStoredAppendReceipt(store, unsettled, unsettled.appends[0]);
        assert.ok(receipt);
        const replayed = await reconcileWorkOrderLiveness(store, 'room', unsettled, Date.now(), { hostMap: new Map() });
        verify(replayed);
        assert.equal(replayed.appends[0].receiptMessageId, receipt.messageId);
        assert.equal(receipt.deliveryEvidenceResolved, true);
        assert.deepEqual(receipt.deliveryEvidence, expected);
      });
    }
  }
});

test('work-order append queue drain and legacy outbox/pending replay preserve the frozen binding', async (t) => {
  const membersJson = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'owner' }]);
  t.after(() => {
    if (membersJson === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = membersJson;
  });
  for (const [name, create] of [['MemoryStore', () => new MemoryStore()], ['AzureStorageStore', createAzureStore]]) {
    await t.test(name, async (t) => {
      const store = create();
      const complete = await startEvidenceOrder(store, { append: true });
      await store.upsertHost({ hostId: 'worker' });
      const now = new Date().toISOString();
      const turnId = 't_queued_append';
      await store.mutateWorkOrder('room', 'evidence', (order) => ({
        patch: { appends: [{ ...order.appends[0], turnId }] },
      }));
      await store.updateSession('execution', {
        queuedTurns: [{ id: 'queued_append', prompt: 'Complete the append.', createdBy: 'owner', createdAt: now }],
      });
      const crash = new Error('Interrupted after outbox commit, before pending handoff');
      t.mock.method(store, 'enqueuePendingTurn', async () => { throw crash; }, { times: 1 });
      await assert.rejects(sessionQueue.drainSessionQueue(store, 'execution'), crash);
      const [ref] = (await store.getSession('execution')).queueOutbox;
      const prepared = await store.getQueueOutbox('execution', ref.outboxId);
      const expected = {
        workOrderId: 'evidence', workOrderRoomId: 'room', workOrderAppendId: 'followup',
        verificationStrategy: 'hub_unified_premerge',
        projectRepo: { repo: 'cloga/web-agent-hub' },
      };
      const assertBinding = (envelope) => {
        assert.equal(envelope.turnId, turnId);
        for (const [key, value] of Object.entries(expected)) assert.deepEqual(envelope.payload[key], value, key);
      };
      assertBinding(prepared.envelopes[0].envelope);

      const legacy = structuredClone(prepared);
      for (const key of Object.keys(expected)) delete legacy.envelopes[0].envelope.payload[key];
      await store.deleteQueueOutbox('execution', ref.outboxId);
      await store.putQueueOutbox('execution', ref.outboxId, legacy);
      await sessionQueue.recoverHostQueues(store, 'worker', { activeTurnIds: [turnId] });
      const pending = await store.getPendingTurn('worker', turnId);
      assertBinding(pending.envelope);
      assert.deepEqual((await store.getSession('execution')).queueOutbox, []);

      const oldPending = { ...pending, envelope: legacy.envelopes[0].envelope };
      const [replay] = await sessionQueue.filterQueuePendingTurns(store, [oldPending]);
      assertBinding(replay.envelope);
      const queue = createQueueService({ store });
      await assert.rejects(queue.recover('execution', { memberId: 'owner' }, { action: 'resume_interrupted', turnId }),
        { status: 409, message: 'Use work-order retry or append to resume this execution.' });

      const evidence = prReady();
      const deliveryBinding = {
        workOrderId: 'evidence', roomId: 'room', workOrderAppendId: 'followup', sessionId: 'execution', turnId,
      };
      await complete(turnId, {
        content: 'Append complete.', deliveryState: 'has_result', deliveryEvidence: evidence,
        deliveryBinding: { ...deliveryBinding, workOrderAppendId: 'wrong' },
      }, 409);
      const settled = await complete(turnId, {
        content: 'Append complete.', deliveryState: 'has_result', deliveryEvidence: evidence, deliveryBinding,
      });
      assert.deepEqual(settled.appends[0].deliveryEvidence, evidence);
      assert.deepEqual(await sessionQueue.filterQueuePendingTurns(store, [oldPending]), []);
    });
  }
});

test('outbox recovery cannot dispatch a primary turn once stoppedAt is set', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const store = new MemoryStore();
  await startEvidenceOrder(store);
  const now = new Date().toISOString();
  await store.mutateWorkOrder('room', 'evidence', (order) => ({
    patch: { nodes: { worker: { ...order.nodes.worker, turnId: 't_primary' } } },
  }));
  await store.updateSession('execution', {
    queuedTurns: [{ id: 'primary', prompt: 'Run the work order.', createdBy: 'owner', createdAt: now }],
  });
  const enqueue = store.enqueuePendingTurn.bind(store);
  const interrupted = new Error('Pending handoff interrupted');
  const dispatch = t.mock.fn(async (_store, hostId, envelope) => enqueue(hostId, envelope.turnId, envelope));
  const queue = createQueueService({
    store, publish: async () => {}, resolveMember: async () => ({ memberId: 'owner' }),
    submit: async (_store, session, _member, body, options) => {
      await options.dispatch(store, session.hostId, {
        type: 'turn.start', sessionId: session.sessionId, turnId: options.turnId, payload: { prompt: body.prompt },
      });
      return { status: 202 };
    },
    dispatch,
  });
  t.mock.method(store, 'getPendingTurn', async () => { throw interrupted; }, { times: 1 });
  await assert.rejects(queue.drain('execution'), interrupted);
  assert.equal((await store.getSession('execution')).queueOutbox.length, 1);
  await store.mutateWorkOrder('room', 'evidence', () => ({ patch: { stoppedAt: now } }));
  await queue.drain('execution');
  assert.equal(dispatch.mock.callCount(), 0);
  assert.deepEqual((await store.getSession('execution')).queueOutbox, []);
});

test('a late primary failure settles the durable success, even after the initial ledger update crashed', async (t) => {
  for (const [name, create] of [['MemoryStore', () => new MemoryStore()], ['AzureStorageStore', createAzureStore]]) {
    await t.test(name, async (t) => {
      const store = create();
      const complete = await startEvidenceOrder(store);
      const evidence = prReady();
      const crash = new Error('Interrupted after success was written');
      t.mock.method(store, 'mutateWorkOrder', async () => { throw crash; }, { times: 1 });
      await assert.rejects(complete('original', { content: 'Delivered.', deliveryEvidence: evidence }), crash);
      const [success] = await store.listMessages('execution');
      assert.match(success.messageId, /^m_wm_[a-f0-9]{40}$/);
      assert.equal((await store.getWorkOrder('room', 'evidence')).nodes.worker.status, 'running');

      const envelope = { type: 'turn.start', sessionId: 'execution', turnId: 'original', payload: {} };
      await store.enqueuePendingTurn('worker', 'original', envelope);
      const pending = await store.getPendingTurn('worker', 'original');
      assert.deepEqual(await sessionQueue.filterQueuePendingTurns(store, [pending]), [], 'Durable success fences replay before ledger settlement');
      const failure = { role: 'system', status: 'failed', content: 'Receipt POST timed out.', messageId: 'm_late_failure' };
      const order = await complete('original', failure);
      assert.equal(order.nodes.worker.status, 'completed');
      assert.equal(order.nodes.worker.resultPreview, 'Delivered.');
      assert.deepEqual(order.deliveryEvidence, evidence);
      await complete('original', { ...failure, messageId: success.messageId });
      assert.deepEqual(await store.listMessages('execution'), [success]);
    });
  }
});

test('heartbeat replays primary receipts after a crash and honors the background wait deadline', async (t) => {
  const membersJson = process.env.HUB_MEMBERS_JSON;
  const pubSubConnection = process.env.WEB_PUBSUB_CONNECTION_STRING;
  t.after(() => {
    if (membersJson === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = membersJson;
    if (pubSubConnection === undefined) delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    else process.env.WEB_PUBSUB_CONNECTION_STRING = pubSubConnection;
  });
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'owner' }]);
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://queue.example;AccessKey=test-only;';
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202 }));

  for (const [name, create] of [['MemoryStore', () => new MemoryStore()], ['AzureStorageStore', createAzureStore]]) {
    for (const [outcome, terminal] of [
      ['orphan', null],
      ['wait-deadline', null],
      ['completed', { role: 'assistant', status: 'completed' }],
      ['failed', { role: 'system', status: 'failed' }],
      ['timed_out', { role: 'system', status: 'timed_out' }],
    ]) {
      await t.test(`${name}: ${outcome}`, async (t) => {
        const store = create();
        const complete = await startEvidenceOrder(store, { append: true });
        const now = Date.now();
        await store.mutateWorkOrder('room', 'evidence', (order) => ({
          patch: { appends: [{ ...order.appends[0], turnId: 't_next' }],
            nodes: { worker: { ...order.nodes.worker, startedAt: new Date(now - 3600_000).toISOString() } } },
        }));
        let seenAt = now;
        t.mock.method(Date, 'now', () => seenAt);
        for (const offset of [-60_000, -30_000, 0]) {
          seenAt = now + offset;
          await store.upsertHost({ hostId: 'worker', startedAt: new Date(now - 3600_000).toISOString(),
            busy: false, activeTurnIds: [], activeTurnsCount: 0, queuedTurnsCount: 0 });
        }
        await store.updateSession('execution', {
          queueActiveTurns: { original: { hostId: 'worker', createdAt: new Date(now - 3600000).toISOString() } },
          queuedTurns: [{ id: 'next', prompt: 'Run the next turn', createdBy: 'owner', createdAt: new Date(now).toISOString() }],
        });
        const crash = new Error('Interrupted after receipt write, before ledger settlement');
        const interrupt = async (fields) => {
          t.mock.method(store, 'mutateWorkOrder', async () => { throw crash; }, { times: 1 });
          await assert.rejects(complete('original', fields), crash);
        };
        const waitPayload = {
          content: 'Waiting on CI.', deliveryState: 'in_flight',
          backgroundWait: { kind: 'ci', ref: 'ci-run', status: 'in_progress' },
        };
        const errors = t.mock.method(console, 'error', () => {});
        const idleHost = { activeSessionIds: [], activeTurnIds: [], hostStartedAt: new Date(now).toISOString() };
        let deadline = now;
        if (outcome !== 'orphan') {
          const waiting = await complete('original', waitPayload);
          assert.equal(waiting.nodes.worker.deliveryPhase, 'in_flight');
          const [wait] = await store.listMessages('execution');
          assert.equal(wait.workOrderWait, true);
          deadline = Date.parse(waiting.nodes.worker.backgroundWait.deadlineAt);
          await sessionQueue.recoverHostQueues(store, 'worker', { ...idleHost, now: deadline - 1 });
          assert.deepEqual(errors.mock.calls.map((call) => call.arguments), []);
          assert.ok((await store.getSession('execution')).queueActiveTurns.original);
          assert.equal((await store.getWorkOrder('room', 'evidence')).nodes.worker.status, 'running');
          assert.deepEqual(await store.listMessages('execution'), [wait]);
        }

        const evidence = prReady();
        if (terminal) await interrupt({ ...terminal, content: 'CI finished.', deliveryEvidence: evidence });
        // A late wait must not mask a persisted terminal receipt.
        if (outcome === 'completed') await store.appendMessage('execution', {
          ...waitPayload, turnId: 'original', role: 'assistant', status: 'completed', workOrderWait: true,
        });
        await sessionQueue.recoverHostQueues(store, 'worker', {
          ...idleHost, now: outcome === 'wait-deadline' ? deadline : now,
        });
        assert.deepEqual(errors.mock.calls.map((call) => call.arguments), []);
        const session = await store.getSession('execution');
        assert.deepEqual(Object.keys(session.queueActiveTurns), ['t_next']);
        assert.deepEqual(session.queuedTurns, []);
        assert.ok(await store.getPendingTurn('worker', 't_next'));
        const order = await store.getWorkOrder('room', 'evidence');
        assert.equal(order.nodes.worker.status, outcome === 'wait-deadline' ? 'timed_out' : (terminal ? outcome : 'failed'));
        if (outcome === 'completed') assert.deepEqual(order.deliveryEvidence, evidence);
        if (!terminal) {
          const orphan = (await store.listMessages('execution')).find((m) => m.turnId === 'original' && m.role === 'system');
          assert.equal(orphan?.failurePhase, 'orphan');
        }
      });
    }
  }
});

test('explicit evidence and fenced evidence must agree on PR identity and exact-head required conclusions', async () => {
  const explicit = prReady();
  for (const [label, change, accepted] of [
    ['optional failure', {
      checkRuns: [...explicit.checkRuns, { name: 'optional', headSha: explicit.headSha, status: 'completed', conclusion: 'failure' }],
    }, true],
    ['old SHA failure', {
      checkRuns: [...explicit.checkRuns, { ...explicit.checkRuns[0], headSha: 'b'.repeat(40), conclusion: 'failure' }],
    }, true],
    ['required failure', { checkRuns: [{ ...explicit.checkRuns[0], conclusion: 'failure' }] }, false],
    ['conflicting head', { headSha: 'b'.repeat(40) }, false],
    ['wrong PR number in URL', { prUrl: 'https://github.com/cloga/web-agent-hub/pull/146' }, false],
    ['wrong bound repo', { repo: 'cloga/other', prUrl: 'https://github.com/cloga/other/pull/145' }, false],
  ]) {
    const complete = await startEvidenceOrder(new MemoryStore());
    const content = `\`\`\`json\n${JSON.stringify({ ...explicit, ...change })}\n\`\`\``;
    const order = await complete('original', { deliveryEvidence: explicit, content });
    assert.deepEqual(order.deliveryEvidence ?? null, accepted ? explicit : null, label);
  }
});

test('delivery evidence merges missing gate fields but rejects conflicting values', async (t) => {
  const base = prReady();
  for (const [label, explicit, fenced, expected, blocker] of [
    ['fenced CI failure', {}, { ciStatus: 'failure' }, { ciStatus: 'failure' }, /Structured CI status reports failure/],
    ['fenced test failure', {}, { tests: { passed: false } }, { tests: { passed: false } }, /Structured test evidence reports failure/],
    ['fenced L3', { riskTier: undefined }, { riskTier: ' l3 ' }, { riskTier: 'L3', requiresHumanApproval: true }],
    ['fenced approval flag', {}, { requiresHumanApproval: true }, { requiresHumanApproval: true }],
    ['normalized agreement', { ciStatus: ' SUCCESS ', tests: { passed: true } },
      { ciStatus: 'success', tests: { passed: true } }, { ciStatus: 'success', tests: { passed: true } }],
    ['conflicting CI status', { ciStatus: 'success' }, { ciStatus: 'failure' }, null],
    ['conflicting tests', { tests: { passed: true } }, { tests: { passed: false } }, null],
    ['conflicting risk tiers', {}, { riskTier: 'L3' }, null],
  ]) {
    await t.test(label, async () => {
      const complete = await startEvidenceOrder(new MemoryStore());
      const order = await complete('original', {
        deliveryEvidence: { ...base, ...explicit },
        content: `\`\`\`json\n${JSON.stringify({ ...base, ...fenced })}\n\`\`\``,
      });
      assert.deepEqual(order.deliveryEvidence ?? null, expected ? { ...base, ...expected } : null);
      if (blocker || !expected) {
        const precheck = runStage1DeterministicPrecheck(order);
        assert.equal(precheck.passed, false);
        assert.equal(precheck.inFlight, false);
        assert.match(precheck.shortCircuitReason, blocker || /requires structured pr_ready evidence/);
      }
    });
  }
});

test('fence markers inside JSON strings cannot hide conflicting exact-head failures', async () => {
  const explicit = prReady();
  for (const [separator, marker] of [['\u2028', '```'], ['\u2029', '~~~']]) {
    const failed = {
      note: ['escaped " and \\', marker, 'trailing \\'].join(separator),
      ...explicit,
      checkRuns: [{ ...explicit.checkRuns[0], conclusion: 'failure' }],
    };
    const content = [`${marker}json`, JSON.stringify(failed), marker].join(separator);
    const complete = await startEvidenceOrder(new MemoryStore());
    const order = await complete('original', { deliveryEvidence: explicit, content });
    assert.equal(order.deliveryEvidence ?? null, null, marker);
    const precheck = runStage1DeterministicPrecheck(order);
    assert.equal(precheck.passed, false);
    assert.equal(precheck.inFlight, false);

    const completeFencedOnly = await startEvidenceOrder(new MemoryStore());
    const fencedOnly = await completeFencedOnly('original', { content });
    assert.deepEqual(fencedOnly.deliveryEvidence?.checkRuns, failed.checkRuns, marker);
  }
});

test('complementary model-reported checks are not independent GitHub evidence', async () => {
  const evidence = prReady();
  const api = evidence.checkRuns[0];
  const web = { ...api, name: 'Web' };
  const deliveryEvidence = {
    ...evidence, requiredChecks: ['API', 'Web'],
    checkRuns: [
      api,
      { ...web, status: 'queued', conclusion: '' },
      { ...web, headSha: 'b'.repeat(40) },
    ],
  };
  const content = `\`\`\`json\n${JSON.stringify({
    ...evidence, requiredChecks: ['API', 'Web'],
    checkRuns: [{ ...api, name: 'api' }, web, { ...web, name: 'Optional' }],
  })}\n\`\`\``;
  for (const store of [new MemoryStore(), createAzureStore()]) {
    const complete = await startEvidenceOrder(store);
    const order = await complete('original', { deliveryEvidence, content, result: content });
    assert.deepEqual(order.deliveryEvidence?.checkRuns, [api, web]);
    const precheck = runStage1DeterministicPrecheck(order);
    assert.equal(precheck.passed, false);
    assert.match(precheck.shortCircuitReason, /Independent GitHub/);
  }
});

test('fenced delivery evidence recognizes all supported line endings', async () => {
  const evidence = prReady();
  evidence.requiredChecks[0] = 'API\u2028Smoke';
  evidence.checkRuns[0].name = evidence.requiredChecks[0];
  for (const separator of ['\n', '\r\n', '\r', '\u2028', '\u2029']) {
    const complete = await startEvidenceOrder(new MemoryStore());
    const content = [
      'Implementation notes', '   ~~~~JSON ', ...JSON.stringify(evidence, null, 2).split('\n'), '   ~~~~~ ',
    ].join(separator);
    const order = await complete('original', { content });
    assert.deepEqual(order.deliveryEvidence, evidence, JSON.stringify(separator));
  }
});

test('oversized JSON fences and too many candidates do not persist evidence', async () => {
  const evidence = prReady();
  const fence = (value) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;
  const valid = fence(evidence);
  const nonDelivery = fence({ note: 'not delivery evidence' });
  const withinLimit = await startEvidenceOrder(new MemoryStore());
  const orderWithinLimit = await withinLimit('original', { result: nonDelivery.repeat(15), content: valid });
  assert.deepEqual(orderWithinLimit.deliveryEvidence, evidence);
  for (const fields of [
    { content: fence({ ...evidence, note: 'x'.repeat(64 * 1024) }) },
    { result: nonDelivery.repeat(16), content: valid },
  ]) {
    const complete = await startEvidenceOrder(new MemoryStore());
    const order = await complete('original', fields);
    assert.equal(order.deliveryEvidence ?? null, null);
  }

  const complete = await startEvidenceOrder(new MemoryStore());
  const started = performance.now();
  const order = await complete('original', {
    content: `\`\`\`json\u2028${'x'.repeat(1_000_000)}\u2029\`\`\`\n${valid}`,
  });
  assert.equal(order.deliveryEvidence ?? null, null);
  assert.ok(performance.now() - started < 1500, 'long malformed block must be rejected promptly');
});

test('a closing fence accepts the exact body size limit but rejects one character over it', async () => {
  const evidence = prReady();
  const body = JSON.stringify(evidence);
  for (const excess of [0, 1]) {
    const padding = ' '.repeat(64 * 1024 - body.length - 1 + excess);
    const complete = await startEvidenceOrder(new MemoryStore());
    const order = await complete('original', {
      deliveryEvidence: excess ? evidence : undefined,
      content: `~~~json\n${body}${padding}\n~~~`,
    });
    assert.deepEqual(order.deliveryEvidence ?? null, excess ? null : evidence);
  }
});

test('bound unsuccessful or conflicting receipts cannot supply PR evidence for primary or append delivery', async () => {
  const evidence = prReady();
  for (const invalid of [
    { status: undefined, durationMs: 42 }, { status: 'blocked' }, { status: 'cancelled' },
    { status: 'timed_out' }, { role: 'system', status: 'failed' }, { status: 'stopped' },
    { result: `${'long reply\n'.repeat(250)}[WORK_ORDER_BLOCKED]` },
    { result: `${'long reply\n'.repeat(250)}[work_order_blocked]` },
    { content: 'Implementation notes\n[Work_Order_Blocked]' },
    { deliveryEvidence: { ...evidence, headSha: 'bad-sha' } },
    ...[
      { content: `\`\`\`json\n${JSON.stringify(evidence)}\n\`\`\`\n[WORK_ORDER_BLOCKED]` },
      { content: JSON.stringify({ ...evidence, prUrl: 'https://github.com/cloga/other/pull/145', repo: 'cloga/other' }) },
      { content: JSON.stringify({ ...evidence, headSha: 'bad-sha' }) },
      { deliveryEvidence: { ...evidence, checkRuns: [{ ...evidence.checkRuns[0], conclusion: 'failure' }] } },
    ].map((fields) => ({ status: undefined, durationMs: 42, deliveryEvidence: undefined, content: JSON.stringify(evidence), ...fields })),
  ]) {
    const store = new MemoryStore();
    const complete = await startEvidenceOrder(store, { append: true });
    const fields = { deliveryEvidence: evidence, content: 'Implementation notes', ...invalid };
    const order = await complete('original', fields);
    assert.equal(order.deliveryEvidence ?? null, null);
    const afterAppend = await complete('followup', fields);
    assert.notEqual(afterAppend.appends[0].status, 'running');
    if (['failed', 'stopped'].includes(fields.status)) {
      assert.equal(order.nodes.worker.status, 'failed');
      assert.equal(afterAppend.appends[0].status, 'failed');
    }
    assert.equal(afterAppend.appends[0].deliveryEvidence ?? null, null);
    assert.equal(runStage1DeterministicPrecheck(afterAppend).passed, false);
  }
});

test('wrong or invalid callbacks cannot settle the turn or reserve the canonical append receipt on either store', async () => {
  for (const create of [() => new MemoryStore(), createAzureStore]) {
    for (const append of [false, true]) {
      const store = create();
      const complete = await startEvidenceOrder(store, { append });
      if (append) await complete('original', { content: 'Initial delivery.' });
      const turnId = append ? 'followup' : 'original';
      const content = JSON.stringify(prReady());
      const assertStillRunning = async (order) => {
        assert.equal(append ? order.appends[0].status : order.nodes.worker.status, 'running');
        if (append) assert.equal(await findStoredAppendReceipt(store, order, order.appends[0]), null);
      };
      await assertStillRunning(await complete(turnId, { content }, 403, 'other-worker'));
      for (const fields of [
        { turnId: undefined }, { turnId: 'another-turn' }, { workOrderId: 'another-order' },
        { deliveryBinding: { workOrderId: 'another-order' } }, { deliveryBinding: { turnId: 'another-turn' } },
        { deliveryBinding: { sessionId: 'another-execution' } }, { status: 'in_progress' },
        { status: undefined }, { status: undefined, role: 'system', durationMs: 42 },
        { deliveryState: 'in_flight', backgroundWait: {
          kind: 'ci', ref: 'fixture-check', deliveryBinding: { workOrderId: 'another-order' },
        } },
      ]) {
        await assertStillRunning(await complete(turnId, { content, ...fields }, 409));
      }
      const order = await complete(turnId, { status: undefined, durationMs: 42, content });
      assert.equal(append ? order.appends[0].status : order.nodes.worker.status, 'completed');
      assert.deepEqual(append ? order.appends[0].deliveryEvidence : order.deliveryEvidence, prReady());
      if (append) assert.equal((await findStoredAppendReceipt(store, order, order.appends[0])).turnId, turnId);
    }
  }
});

test('bound legacy waits cannot supply Stage-1 evidence', async () => {
  for (const append of [false, true]) {
    const turnId = append ? 'followup' : 'original';
    const content = JSON.stringify(prReady());
    const waitStore = new MemoryStore();
    const send = await startEvidenceOrder(waitStore, { append });
    if (append) await send('original', { content: 'Initial delivery.' });
    const waiting = await send(turnId, {
      status: undefined, content, deliveryState: 'in_flight',
      backgroundWait: { kind: 'ci', ref: 'fixture-check', status: 'in_progress' },
    });
    assert.equal(append ? waiting.appends[0].status : waiting.nodes.worker.status, 'running');
    assert.equal(waiting.deliveryEvidence ?? null, null);
    assert.equal(waiting.appends[0]?.deliveryEvidence ?? null, null);
    assert.equal(runStage1DeterministicPrecheck(waiting).inFlight, true);
  }
});

for (const { name, create } of STORE_FACTORIES) {
  test(`store parity [${name}]: host upsert/get/list round-trip preserves capabilities, controlPlane, workspaceTree, version and recommendedVersion`, async () => {
    const store = create();
    const input = {
      hostId: 'parity-host-1',
      displayName: 'Parity Node',
      adapterType: 'copilot-cli',
      status: 'online',
      busy: false,
      activeTurnsCount: 0,
      queuedTurnsCount: 1,
      activeTurnIds: ['t_queued'],
      version: RECOMMENDED_ADAPTER_VERSIONS['copilot-cli'],
      machine: 'win-box',
      startedAt: '2026-12-14T10:00:00.000Z',
      models: ['gpt-5.4', 'claude-sonnet-4.6'],
      workspaces: ['ws-main'],
      capabilities: {
        unifiedPremerge: true,
        unifiedPremergeContractVersion: 1,
        pendingTurnWakeup: true,
      },
      controlPlane: {
        autoUpdateEnabled: true,
        sdkAvailable: true,
        readonlyCapable: true,
        canCreatePr: true,
        ghPrOwners: ['cloga'],
        toolchains: { node: '22.22.2', git: '2.55.0', gh: 'auth:cloga' },
      },
      workspaceTree: [
        {
          workspaceId: 'ws-main',
          title: 'web-agent-hub',
          path: '/repos/web-agent-hub',
          git: {
            repo: 'cloga/web-agent-hub',
            branch: 'main',
            commit: '3fa5aac',
            dirty: false,
            remoteHost: 'github.com',
            pushTransport: 'https',
            pushHealth: 'ok',
            canGitPush: true,
            canCreatePr: true,
          },
          sessions: [{ sessionId: 's1', title: 'Main', updatedAt: '2026-12-14T10:05:00.000Z' }],
        },
      ],
      updateStatus: {
        managed: true,
        mode: 'supervisor',
        currentVersion: RECOMMENDED_ADAPTER_VERSIONS['copilot-cli'],
        latestVersion: RECOMMENDED_ADAPTER_VERSIONS['copilot-cli'],
        lastResult: 'up-to-date',
      },
    };

    const written = await store.upsertHost(input);
    const fetched = await store.getHost('parity-host-1');
    const listed = await store.listHosts();

    assert.ok(written);
    assert.ok(fetched);
    assert.equal(listed.length, 1);

    for (const record of [written, fetched, listed[0]]) {
      assert.equal(record.hostId, 'parity-host-1');
      assert.equal(record.adapterType, 'copilot-cli');
      assert.deepEqual(record.activeTurnIds, ['t_queued']);
      assert.equal(record.version, RECOMMENDED_ADAPTER_VERSIONS['copilot-cli']);
      assert.deepEqual(record.capabilities, {
        unifiedPremerge: true,
        unifiedPremergeContractVersion: 1,
        pendingTurnWakeup: true,
      });
      assert.equal(record.controlPlane?.canCreatePr, true);
      assert.equal(record.controlPlane?.toolchains?.gh, 'auth:cloga');
      assert.deepEqual(record.controlPlane?.ghPrOwners, ['cloga']);
      assert.equal(record.workspaceTree.length, 1);
      assert.equal(record.workspaceTree[0].git.repo, 'cloga/web-agent-hub');
      assert.equal(record.workspaceTree[0].git.canCreatePr, true);
    }

    const mergedView = mergeAgentWithHeartbeat(null, fetched, Date.now());
    assert.equal(mergedView.recommendedVersion, RECOMMENDED_ADAPTER_VERSIONS['copilot-cli']);
    assert.deepEqual(mergedView.capabilities, {
      unifiedPremerge: true,
      unifiedPremergeContractVersion: 1,
      pendingTurnWakeup: true,
    });

    // Subsequent partial heartbeat omitting capabilities/controlPlane/workspaceTree must retain persisted fields
    const afterPartial = await store.upsertHost({
      hostId: 'parity-host-1',
      displayName: 'Parity Node',
      adapterType: 'copilot-cli',
      status: 'busy',
      busy: true,
      activeTurnsCount: 1,
      version: RECOMMENDED_ADAPTER_VERSIONS['copilot-cli'],
    });
    const refetched = await store.getHost('parity-host-1');
    for (const record of [afterPartial, refetched]) {
      assert.equal(record.busy, true);
      assert.deepEqual(record.capabilities, {
        unifiedPremerge: true,
        unifiedPremergeContractVersion: 1,
        pendingTurnWakeup: true,
      });
      assert.equal(record.controlPlane?.toolchains?.gh, 'auth:cloga');
      assert.equal(record.workspaceTree.length, 1);
    }
  });

  test(`store parity [${name}]: oversized host record trimmed by fitHostRecordToBudget preserves capabilities and controlPlane`, async () => {
    const store = create();
    const hugeTree = Array.from({ length: 20 }, (_, i) => ({
      workspaceId: `ws_${i}`,
      title: `workspace-${i}-` + 'x'.repeat(30),
      path: `/repos/very/long/path/${i}/` + 'p'.repeat(100),
      sessions: Array.from({ length: 18 }, (_, j) => ({
        sessionId: `sess_${i}_${j}`,
        title: `Session ${i}-${j} ` + 't'.repeat(55),
        updatedAt: '2026-12-14T10:00:00.000Z',
      })),
    }));
    const oversized = {
      hostId: 'parity-budget-host',
      displayName: 'Budget Host',
      adapterType: 'dsh',
      version: RECOMMENDED_ADAPTER_VERSIONS.dsh,
      capabilities: {
        unifiedPremerge: true,
        unifiedPremergeContractVersion: 1,
      },
      controlPlane: {
        autoUpdateEnabled: true,
        canCreatePr: true,
        ghPrOwners: ['cloga'],
        toolchains: { gh: 'auth:cloga' },
      },
      models: Array.from({ length: 50 }, (_, i) => `model-${i}-` + 'm'.repeat(25)),
      workspaces: Array.from({ length: 20 }, (_, i) => `workspace-name-${i}-` + 'w'.repeat(40)),
      workspaceTree: hugeTree,
      scheduledTasks: Array.from({ length: 20 }, (_, i) => ({
        taskId: `task-${i}`,
        title: `Task ${i}`,
        schedule: '0 9 * * *',
        summary: 's'.repeat(250),
      })),
    };

    assert.ok(JSON.stringify(oversized).length > MAX_HOST_PAYLOAD_CHARS, 'fixture must exceed host payload budget');

    const directTrimmed = fitHostRecordToBudget(oversized);
    assert.ok(JSON.stringify(directTrimmed).length <= MAX_HOST_PAYLOAD_CHARS);
    assert.deepEqual(directTrimmed.capabilities, oversized.capabilities);

    await store.upsertHost(oversized);
    const fetched = await store.getHost('parity-budget-host');
    assert.ok(fetched);
    assert.ok(JSON.stringify(fetched).length <= MAX_HOST_PAYLOAD_CHARS);
    assert.deepEqual(fetched.capabilities, {
      unifiedPremerge: true,
      unifiedPremergeContractVersion: 1,
    });
    assert.equal(fetched.controlPlane?.toolchains?.gh, 'auth:cloga');
    assert.equal(fetched.version, RECOMMENDED_ADAPTER_VERSIONS.dsh);
  });

  test(`store parity [${name}]: session create/update/mutate round-trip preserves core fields and superMasterCadence`, async () => {
    const store = create();
    const created = await store.createSession({
      sessionId: 'sm_parity_1',
      memberId: 'owner',
      hostId: 'parity-host-1',
      title: 'Super Master Parity',
      isSuperMaster: true,
      sessionRole: 'super_master',
      preferredModel: 'gpt-5.4',
      workspaceKey: 'default',
      workspaceId: 'ws-main',
      workspaceTitle: 'web-agent-hub',
      workspacePath: '/repos/web-agent-hub',
    });
    assert.equal(created.sessionId, 'sm_parity_1');
    assert.equal(created.isSuperMaster, true);
    assert.equal(created.sessionRole, 'super_master');

    const cadenceState = {
      version: 2,
      tasks: {
        daily_proactive: { enabled: true, lastSuccessAt: '2026-12-14T12:00:00.000Z' },
        weekly_dreaming: { enabled: false, lastSuccessAt: null },
      },
      actions: {},
    };
    await store.updateSession('sm_parity_1', {
      title: 'Super Master Updated',
      superMasterCadence: cadenceState,
      queuedTurns: [{ queueId: 'q1', prompt: 'follow up' }],
    });

    const fetched = await store.getSession('sm_parity_1');
    assert.ok(fetched);
    assert.equal(fetched.sessionId, 'sm_parity_1');
    assert.equal(fetched.memberId, 'owner');
    assert.equal(fetched.hostId, 'parity-host-1');
    assert.equal(fetched.title, 'Super Master Updated');
    assert.equal(fetched.isSuperMaster, true);
    assert.equal(fetched.sessionRole, 'super_master');
    assert.equal(fetched.preferredModel, 'gpt-5.4');
    assert.deepEqual(fetched.superMasterCadence, cadenceState);
    assert.deepEqual(fetched.queuedTurns, [{ queueId: 'q1', prompt: 'follow up' }]);
  });

  test(`store parity [${name}]: workOrder create/mutate/get round-trip preserves core persistence fields`, async () => {
    const store = create();
    await store.createSession({
      sessionId: 'sm_wo_room',
      memberId: 'owner',
      hostId: 'parity-host-1',
      isSuperMaster: true,
      sessionRole: 'super_master',
    });

    const created = await store.createWorkOrder('sm_wo_room', {
      workOrderId: 'wo_parity_1',
      ownerKind: 'super_master',
      taskType: 'implementation',
      title: 'Parity Work Order',
      prompt: 'Implement parity contract',
      acceptanceCriteria: ['Store parity passes', 'No field loss'],
      dispatchedBySuperMasterSessionId: 'sm_wo_room',
      verificationStrategy: 'legacy_dual',
      verificationFallbackReason: 'premerge_repo_unconfigured',
      verificationStatus: 'pending_delivery',
      status: 'running',
      targetHostIds: ['parity-host-1'],
      nodes: {
        'parity-host-1': { status: 'running', turnId: 'turn_1', sessionId: 'exec_1' },
      },
      configSnapshot: {
        executionMode: 'autopilot',
        projectRepo: { repo: 'cloga/web-agent-hub' },
      },
      appends: [],
    });

    assert.equal(created.workOrderId, 'wo_parity_1');
    assert.equal(created.verificationStrategy, 'legacy_dual');
    assert.equal(created.verificationFallbackReason, 'premerge_repo_unconfigured');

    const mutated = await store.mutateWorkOrder('sm_wo_room', 'wo_parity_1', (latest) => ({
      patch: {
        status: 'completed',
        verificationStatus: 'verified',
        verificationEvidence: 'PR #166 CI green',
        nodes: {
          ...latest.nodes,
          'parity-host-1': { ...latest.nodes['parity-host-1'], status: 'completed' },
        },
        appends: [{ appendId: 'app_1', prompt: 'verify', status: 'completed' }],
      },
      result: { transitioned: true },
    }));

    assert.deepEqual(mutated.result, { transitioned: true });
    const fetched = await store.getWorkOrder('sm_wo_room', 'wo_parity_1');
    assert.ok(fetched);
    assert.equal(fetched.workOrderId, 'wo_parity_1');
    assert.equal(fetched.roomId, 'sm_wo_room');
    assert.equal(fetched.ownerKind, 'super_master');
    assert.equal(fetched.taskType, 'implementation');
    assert.equal(fetched.status, 'completed');
    assert.equal(fetched.verificationStrategy, 'legacy_dual');
    assert.equal(fetched.verificationFallbackReason, 'premerge_repo_unconfigured');
    const [listed] = await store.listWorkOrders('sm_wo_room', 5, { projection: 'summary' });
    assert.equal(listed.verificationFallbackReason, 'premerge_repo_unconfigured');
    assert.equal(fetched.verificationStatus, 'verified');
    assert.equal(fetched.verificationEvidence, 'PR #166 CI green');
    assert.deepEqual(fetched.acceptanceCriteria, ['Store parity passes', 'No field loss']);
    assert.deepEqual(fetched.targetHostIds, ['parity-host-1']);
    assert.equal(fetched.nodes['parity-host-1'].status, 'completed');
    assert.equal(fetched.configSnapshot.projectRepo.repo, 'cloga/web-agent-hub');
    assert.equal(fetched.appends.length, 1);
    assert.equal(fetched.appends[0].appendId, 'app_1');
  });

  test(`store parity [${name}]: exhausted triage and a stalled dependency notify their owner once`, async () => {
    const store = create();
    const roomId = 'sm_closure';
    const hostId = 'worker';
    const nowMs = Date.now();
    const repo = 'example/project';
    const members = [{ memberId: 'owner', role: 'owner', allowedHosts: ['*'] }];
    await store.saveAgentNode({ agentId: hostId, adapterType: 'copilot-cli', allowedMembers: ['owner'] });
    await store.upsertHost({ hostId, adapterType: 'copilot-cli' });
    await store.createSession({ sessionId: roomId, memberId: 'owner', hostId, isSuperMaster: true });
    const scope = { createdAt: new Date(nowMs - 1000).toISOString(),
      ownerKind: 'super_master', createdBy: { memberId: 'owner' }, targetHostIds: [hostId],
      configSnapshot: { projectRepo: { repo } } };
    const exhausted = { ...scope, status: 'failed',
      verificationStatus: 'lead_triage_incomplete', triageAttempts: 2, maxTriageAttempts: 2 };
    await store.createWorkOrder(roomId, { ...exhausted, workOrderId: 'upstream',
      title: '[自治改派] [故障改派] Publish the continuation',
      targetHostIds: [hostId, 'healthy-host'], triageReason: 'Generic triage reason.',
      nodes: {
        [hostId]: { status: 'blocked', error: `git push failed with HTTP 401 (token=synthetic-secret ${'x'.repeat(600)})` },
        'healthy-host': { status: 'completed', resultPreview: 'Successfully verified.' },
      } });
    await store.createWorkOrder(roomId, { ...scope, workOrderId: 'downstream', status: 'queued_blocked',
      dependsOn: [{ kind: 'verified', roomId, repo, workOrderId: 'upstream' }] });
    assert.equal(classifyWorkOrder(await store.getWorkOrder(roomId, 'upstream')), 'needs_decision');
    for (const time of [nowMs, nowMs + 60_000]) {
      await runFactoryMetamonitor({ store, nowMs: time, members });
      const order = await store.getWorkOrder(roomId, 'downstream');
      assert.equal(order.status, 'queued_blocked');
      assert.equal(order.dependencyState?.stalled, true);
      assert.equal(order.dependencyState.stallReason, 'work_order:upstream:lead_triage_incomplete');
      assert.equal(order.dependencyState.stalledAt, new Date(nowMs).toISOString());
    }
    const messages = await store.listMessages(roomId, 20);
    const notices = messages.filter((message) => message.messageId.startsWith('m_closure_'));
    assert.equal(notices.length, 1);
    const [{ content, messageId }] = notices;
    assert.match(content, /^⚠️ 自动分诊已暂停：Publish the continuation（example\/project）/);
    assert.match(content, /worker.*git push failed with HTTP 401/);
    assert.match(content, /token=\[redacted\]/);
    assert.match(content, /决策收件箱/);
    assert.match(content, /重新授权/);
    assert.doesNotMatch(content, /lead_triage_exhausted|sm_closure\/upstream|synthetic-secret|healthy-host|Generic triage reason|x{250}/);
    const ledger = (await store.getWorkOrder(roomId, 'upstream')).closureNotices.lead_triage_exhausted;
    assert.deepEqual(ledger, { sessionId: roomId, deliveredAt: new Date(nowMs).toISOString() });
    assert.equal((await store.getInsertedMessage(roomId, messageId)).content, content);
    assert.equal((await store.listPendingTurns(hostId)).filter((turn) => turn.sessionId === roomId).length, 1);
  });

  test(`store parity [${name}]: closure notice uses the reported unblock condition and skips linked successors`, async () => {
    const store = create();
    const roomId = 'sm_notice_successors';
    const nowMs = Date.now();
    const members = [{ memberId: 'owner', role: 'owner', allowedHosts: ['*'] }];
    await store.createSession({ sessionId: roomId, memberId: 'owner', hostId: 'worker', isSuperMaster: true });
    const exhausted = { ownerKind: 'super_master', status: 'blocked', triageAttempts: 2,
      verificationStatus: 'lead_triage_incomplete', targetHostIds: ['worker'], triageReason: 'Generic triage reason.',
      nodes: { worker: { status: 'blocked', error: 'Local verification passed.',
        resultPreview: '[WORK_ORDER_BLOCKED]\nLocal verification passed.\n'
        + '③ 最小解除条件：重新授权 GitHub profile（HTTP 401）。' } } };
    const replacement = { roomId, workOrderId: 'replacement' };
    const successors = {
      superseded: { supersededBy: replacement },
      reserved: { continuationReservation: { replacement } },
      followup: { followupHook: { status: 'enqueued', successorWorkOrder: replacement } },
    };
    for (const [workOrderId, patch] of Object.entries(successors)) {
      await store.createWorkOrder(roomId, { workOrderId, ...exhausted, ...patch });
    }
    await runFactoryMetamonitor({ store, nowMs, members });
    assert.equal((await store.listMessages(roomId, 20)).length, 0);
    for (const workOrderId of Object.keys(successors)) {
      assert.equal((await store.getWorkOrder(roomId, workOrderId)).closureNotices?.lead_triage_exhausted, undefined);
    }
    await store.createWorkOrder(roomId, { workOrderId: 'needs_help', title: 'Resume delivery', prNumber: 528,
      ...exhausted, configSnapshot: { projectRepo: { repo: 'example/project' } } });
    await runFactoryMetamonitor({ store, nowMs: nowMs + 60_000, members });
    const [notice, ...rest] = await store.listMessages(roomId, 20);
    assert.equal(rest.length, 0);
    assert.match(notice.content, /Resume delivery（example\/project PR #528）/);
    assert.match(notice.content, /worker.*重新授权 GitHub profile（HTTP 401）/);
    assert.doesNotMatch(notice.content, /WORK_ORDER_BLOCKED|Local verification passed|Generic triage reason/);
  });

  test(`store parity [${name}]: group dependency stall wakes the dispatching member, not the room creator`, async (t) => {
    const store = create();
    const roomId = 'group_closure';
    const memberId = 'dispatcher';
    const hostId = 'worker';
    const nowMs = Date.now();
    const repo = 'example/project';
    const members = [{ memberId, role: 'family', allowedHosts: ['*'] }, { memberId: 'creator', role: 'owner' }];
    const previousMembers = process.env.HUB_MEMBERS_JSON;
    process.env.HUB_MEMBERS_JSON = JSON.stringify(members);
    t.after(() => {
      if (previousMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
      else process.env.HUB_MEMBERS_JSON = previousMembers;
    });
    await store.saveAgentNode({ agentId: hostId, adapterType: 'copilot-cli', allowedMembers: [memberId] });
    await store.upsertHost({ hostId, adapterType: 'copilot-cli' });
    await store.createSession({ sessionId: roomId, memberId: 'creator', kind: 'room', participants: [hostId] });
    await store.createSession({ sessionId: 'sm_dispatcher', memberId, hostId, isSuperMaster: true });
    await store.createSession({ sessionId: 'sm_creator', memberId: 'creator', hostId, isSuperMaster: true });
    const scope = { createdAt: new Date(nowMs - 1000).toISOString(),
      createdBy: { memberId }, targetHostIds: [hostId], configSnapshot: { projectRepo: { repo } } };
    await store.createWorkOrder(roomId, { ...scope, workOrderId: 'upstream', status: 'failed' });
    await store.createWorkOrder(roomId, { ...scope, workOrderId: 'downstream', status: 'queued_blocked',
      dispatchedBySuperMasterSessionId: 'sm_dispatcher', dependsOn: [{ kind: 'verified', roomId, repo, workOrderId: 'upstream' }] });
    const first = await runFactoryMetamonitor({ store, nowMs, members });
    assert.equal(first.sideEffectsDispatched, 1);
    const next = await runFactoryMetamonitor({ store, nowMs: nowMs + 60_000, members });
    assert.equal(next.sideEffectsDispatched, 0);
    assert.equal((await store.getWorkOrder(roomId, 'downstream')).dependencyState?.stallReason, 'work_order:upstream:failed');
    const pending = await store.listPendingTurns(hostId);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].sessionId, 'sm_dispatcher');
    assert.equal(pending[0].envelope.type, 'turn.start');
    assert.match(pending[0].envelope.payload.prompt, /group_closure\/downstream/);
    assert.deepEqual(await store.listMessages(roomId, 20), []);
    assert.equal((await sessionQueue.filterQueuePendingTurns(store, pending, { forHostPoll: true })).length, 1);
    await store.saveAgentNode({ agentId: hostId, adapterType: 'copilot-cli', allowedMembers: ['creator'] });
    assert.deepEqual(await sessionQueue.filterQueuePendingTurns(store, pending, { forHostPoll: true }), []);
    assert.deepEqual(await store.listPendingTurns(hostId), []);
  });

  test(`store parity [${name}]: a passive stall notice cannot swallow a wake after an uncertain enqueue`, async (t) => {
    const store = create();
    const memberId = 'dispatcher';
    const hostId = 'worker';
    const nowMs = Date.now();
    const roomId = 'sm_dispatcher';
    await store.saveAgentNode({ agentId: hostId, adapterType: 'copilot-cli', allowedMembers: [memberId] });
    await store.upsertHost({ hostId, adapterType: 'copilot-cli' });
    await store.createSession({ sessionId: roomId, memberId, hostId, isSuperMaster: true });
    const scope = { createdBy: { memberId }, ownerKind: 'super_master', targetHostIds: [hostId] };
    await store.createWorkOrder(roomId, { ...scope, workOrderId: 'upstream', status: 'failed' });
    await store.createWorkOrder(roomId, { ...scope, workOrderId: 'downstream', status: 'queued_blocked',
      dependsOn: [{ kind: 'verified', roomId, workOrderId: 'upstream' }],
      closureNotices: { dependency_upstream_stalled: { sessionId: roomId, deliveredAt: new Date(nowMs - 1000).toISOString() } },
    });
    const enqueue = store.enqueuePendingTurn.bind(store);
    const fault = t.mock.method(store, 'enqueuePendingTurn', async (...args) => {
      await enqueue(...args);
      throw new Error('Lost pending turn enqueue response');
    });
    const run = (time) => runFactoryMetamonitor({ store, nowMs: time, members: [{ memberId, role: 'family', allowedHosts: ['*'] }] });
    const failed = await run(nowMs);
    assert.ok(failed.planes.schedulerFollowup.failedItems.some((item) => item.kind === 'work_order_closure_notice_failed'));
    assert.equal((await store.getWorkOrder(roomId, 'downstream')).closureNotices.dependency_upstream_stalled.deliveredAt, undefined);
    assert.deepEqual((await store.getSession(roomId)).superMasterActiveTurns || {}, {});
    const [uncertain] = await store.listPendingTurns(hostId);
    assert.ok(uncertain);
    assert.deepEqual(await sessionQueue.filterQueuePendingTurns(store, [uncertain]), []);
    fault.mock.restore();
    t.mock.method(Date, 'now', () => nowMs + 120_001);
    await store.upsertHost({ hostId, adapterType: 'copilot-cli' });
    await run(nowMs + 120_001);
    const wakes = await store.listPendingTurns(hostId);
    assert.equal(wakes.length, 1);
    const [wake] = wakes;
    assert.equal(wake?.envelope.type, 'turn.start');
    assert.equal(wake.envelope.sessionId, roomId);
    assert.equal(wake.turnId, uncertain.turnId);
    assert.ok((await store.getSession(roomId)).superMasterActiveTurns[wake.turnId]);
    assert.ok((await store.getWorkOrder(roomId, 'downstream')).closureNotices.dependency_upstream_stalled.deliveredAt);
  });

  test(`store parity [${name}]: a non-default triage cap survives Blob-backed inbox projection`, async () => {
    const store = create();
    await store.createSession({ sessionId: 'sm_blob_triage', memberId: 'owner', isSuperMaster: true });
    for (const [id, maxTriageAttempts] of [['exhausted', 1], ['not_exhausted', 3]]) {
      await store.createWorkOrder('sm_blob_triage', { workOrderId: id, status: 'failed',
        verificationStatus: 'lead_triage_incomplete', triageAttempts: id === 'exhausted' ? 1 : 2, maxTriageAttempts,
        appends: [{ appendId: 'historical', status: 'failed', content: 'x'.repeat(340_000) }] });
      if (store instanceof AzureStorageStore) {
        assert.ok((await store.sessionsTable.getEntity('wo_sm_blob_triage', id)).payloadBlobKey);
      }
    }
    const projected = await store.listWorkOrders('sm_blob_triage', 10, { projection: 'summary' });
    assert.equal(classifyWorkOrder(projected.find((order) => order.workOrderId === 'exhausted')), 'needs_decision');
    assert.notEqual(classifyWorkOrder(projected.find((order) => order.workOrderId === 'not_exhausted')), 'needs_decision');
  });

  for (const mode of ['receiptless', 'native_context', 'replay_orphan', 'episode']) {
    test(`store parity [${name}]: dependency wake lifecycle (${mode})`, async (t) => {
      const store = create();
      const now = Date.now();
      t.mock.timers.enable({ apis: ['Date'], now });
      const roomId = 'sm_dependency';
      const hostId = 'worker';
      const members = [{ memberId: 'owner', role: 'owner', allowedHosts: ['*'] }];
      const previousMembers = process.env.HUB_MEMBERS_JSON;
      process.env.HUB_MEMBERS_JSON = JSON.stringify(members);
      t.after(() => {
        if (previousMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
        else process.env.HUB_MEMBERS_JSON = previousMembers;
      });
      await store.saveAgentNode({ agentId: hostId, adapterType: 'copilot-cli', allowedMembers: ['owner'] });
      await store.upsertHost({ hostId, adapterType: 'copilot-cli' });
      await store.createSession({ sessionId: roomId, memberId: 'owner', hostId, isSuperMaster: true });
      const scope = { ownerKind: 'super_master', createdBy: { memberId: 'owner' }, targetHostIds: [hostId] };
      const upstream = (id, status) => store.createWorkOrder(roomId, { ...scope, workOrderId: id, status });
      const downstream = (id, blocker) => store.createWorkOrder(roomId, { ...scope, workOrderId: id, status: 'queued_blocked',
        dependsOn: [{ kind: 'verified', roomId, workOrderId: blocker }] });
      const sweep = (offset = 0) => runFactoryMetamonitor({ store, nowMs: now + offset, members });
      const pending = () => store.listPendingTurns(hostId);
      const complete = (turnId, fields = {}) => handleAppendMessage({ params: { sessionId: roomId }, json: async () => ({
        role: 'assistant', content: 'Reviewed the dependency', turnId, ...fields,
      }) }, { store, authenticatedHost: { hostId } });
      const recover = (offset) => sessionQueue.recoverHostQueues(store, hostId, {
        now: now + offset, idle: true, activeSessionIds: [], activeTurnIds: [],
        hostStartedAt: new Date(now + 500).toISOString(), orphanIdleGraceMs: 1, orphanIdleConfirmMs: 1,
      });
      await upstream('first', 'failed');
      await downstream('blocked', 'first');
      await sweep();
      const [wake] = await pending();
      assert.ok(wake);
      await store.ackPendingTurn(hostId, wake.turnId);
      if (mode === 'receiptless') {
        const active = () => store.getSession(roomId);
        await recover(1000);
        assert.ok((await active()).superMasterActiveTurns[wake.turnId], 'one absent heartbeat is not sufficient');
        await recover(2000);
        assert.equal((await active()).superMasterActiveTurns[wake.turnId], undefined);
        assert.equal((await active()).queueActiveTurns[wake.turnId], undefined);
        assert.ok(!(await store.listMessages(roomId)).some((message) => message.turnId === wake.turnId));
        await upstream('second', 'failed');
        await downstream('next', 'second');
        await sweep(3000);
        assert.match((await pending())[0]?.envelope.payload.prompt || '', /sm_dependency\/next/);
      } else if (mode === 'native_context' || mode === 'replay_orphan') {
        const rejected = { role: 'system', status: 'failed', failurePhase: 'native_context', zeroSideEffect: true,
          content: 'Host-private SDK error' };
        const replay = await complete(wake.turnId, rejected);
        assert.equal(replay.jsonBody.nativeContextReplayed, true);
        const [retry] = await pending();
        assert.match(retry.turnId, /^t_native_wake_/);
        assert.equal(retry.envelope.payload.localEditPolicy, 'orchestrate_only');
        assert.equal((await sessionQueue.filterQueuePendingTurns(store, [retry], { forHostPoll: true })).length, 1);
        if (mode === 'native_context') {
          const failed = await complete(retry.turnId, rejected);
          assert.equal(failed.jsonBody.message.hidden, true);
          assert.doesNotMatch(failed.jsonBody.message.content, /Host-private SDK error/);
        } else {
          await store.ackPendingTurn(hostId, retry.turnId);
          await store.updateSession(roomId, { queueActiveTurns: {} });
          await recover(1000);
          assert.ok((await store.getSession(roomId)).queueActiveTurns[retry.turnId], 'restore the split replay registration');
          await recover(2000);
          assert.ok(!(await store.listMessages(roomId)).some((message) => message.turnId === retry.turnId));
        }
        assert.deepEqual((await store.getSession(roomId)).superMasterActiveTurns, {});
      } else {
        assert.equal((await complete(wake.turnId)).status, 201);
        const setStatus = (status, verificationStatus) => store.mutateWorkOrder(roomId, 'first', () => ({
          patch: { status, verificationStatus },
        }));
        await setStatus('running', '');
        await sweep(1000);
        assert.equal((await store.getWorkOrder(roomId, 'blocked')).dependencyState.stalled, undefined);
        await setStatus('failed', '');
        await Promise.all([sweep(2000), sweep(2000)]);
        const [next] = await pending();
        assert.ok(next, 'the same blocker can stall again after a recovery');
        assert.notEqual(next.turnId, wake.turnId);
        assert.equal((await pending()).length, 1);
        assert.equal((await complete(next.turnId)).status, 201);
        await upstream('second', 'failed');
        await store.mutateWorkOrder(roomId, 'blocked', () => ({
          patch: { dependsOn: [{ kind: 'verified', roomId, workOrderId: 'second' }] },
        }));
        await sweep(3000);
        const [changed] = await pending();
        assert.ok(changed, 'a replacement blocker gets a fresh wake');
        assert.notEqual(changed.turnId, next.turnId);
      }
      if (mode !== 'episode') {
        if (mode === 'receiptless') {
          const [next] = await pending();
          assert.equal((await complete(next.turnId)).status, 201);
        }
        t.mock.timers.tick(300_000);
        await store.upsertHost({ hostId, adapterType: 'copilot-cli' });
        await store.createWorkOrder(roomId, { ...scope, workOrderId: 'ordinary_followup', status: 'completed', verificationStatus: 'verified' });
        const { workOrder } = await registerWorkOrderFollowup(store, roomId, 'ordinary_followup', {
          precondition: { kind: 'verified' }, nextGoal: 'Verify delivery', ownerMemberId: 'owner', ownerSuperMasterSessionId: roomId,
        });
        const followed = await wakeWorkOrderFollowup({
          store, order: workOrder, authorizeRunner: async () => true, buildRunnerContext: async () => ({ member: members[0] }),
          dispatch: require('../src/lib/sessionTurnDispatch').dispatchTurnStartReliably,
        });
        assert.equal(followed.followupHook.status, 'enqueued', 'a normal follow-up can run after dependency-wake recovery');
      }
    });
  }

  test(`store parity [${name}]: a confirmed worker restart bypasses same-runtime orphan confirmation`, async () => {
    const store = create();
    const now = Date.now();
    const startedAt = new Date(now - 90_000).toISOString();
    const hostStartedAt = new Date(now - 1000).toISOString();
    await startEvidenceOrder(store);
    await store.mutateWorkOrder('room', 'evidence', (order) => ({
      patch: { nodes: { worker: { ...order.nodes.worker, startedAt } } },
    }));
    await store.updateSession('execution', { queueActiveTurns: { original: {
      hostId: 'worker', createdAt: startedAt, idleObservedAt: new Date(now - 500).toISOString(),
    } } });
    await sessionQueue.recoverHostQueues(store, 'worker', {
      now, idle: true, hostStartedAt, activeSessionIds: [], activeTurnIds: [], orphanIdleConfirmMs: 1,
    });
    const order = await store.getWorkOrder('room', 'evidence');
    assert.equal(order.nodes.worker.status, 'failed');
    assert.equal(isHostRestartInterruption(order), true);
    const message = (await store.listMessages('execution')).find((item) => item.turnId === 'original');
    assert.equal(message?.interruption?.reason, 'worker_restart');
  });

  test(`store parity [${name}]: declining a silent alert leaves confirmed restart settlement intact`, async (t) => {
    const now = Date.now();
    const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
    for (const scenario of ['approved', 'handback', 'SLA', 'pre-crash progress', 'expired wait', 'active wait']) {
      await t.test(scenario, async () => {
        const store = create();
        await startEvidenceOrder(store);
        const wait = scenario.endsWith('wait') ? { deadlineAt: at(scenario === 'active wait' ? -5 : 1) } : null;
        const { workOrder } = await store.mutateWorkOrder('room', 'evidence', (order) => ({ patch: {
          ...(scenario === 'approved' ? { humanApprovedAt: at(55) } : {}),
          ...(scenario === 'handback' ? { pendingHumanApproval: true } : {}),
          nodes: { worker: { ...order.nodes.worker, startedAt: at(60), backgroundWait: wait } },
        } }));
        if (scenario === 'SLA') {
          const generationKey = require('../src/lib/dueWorkOrderSweep').workOrderGeneration(workOrder).key;
          await store.mutateWorkOrder('room', 'evidence', () => ({ patch: { slaRecovery: { generationKey, status: 'bounded_handoff' } } }));
        }
        if (scenario === 'pre-crash progress') await store.appendMessage('execution', {
          role: 'system', turnId: 'original', content: 'Progress before crash', createdAt: at(2),
        });
        await store.updateSession('execution', { queueActiveTurns: { original: { hostId: 'worker', createdAt: at(60) } } });
        const host = await store.upsertHost({ hostId: 'worker', startedAt: at(1), activeSessionIds: [], activeTurnIds: [] });
        await sessionQueue.recoverHostQueues(store, 'worker', {
          idle: true, hostStartedAt: host.startedAt, heartbeatSeenAt: host.lastSeenAt, activeSessionIds: [], activeTurnIds: [],
        });
        const node = (await store.getWorkOrder('room', 'evidence')).nodes.worker;
        assert.equal(node.status, scenario === 'active wait' ? 'running' : wait ? 'timed_out' : 'failed');
        assert.equal(Boolean((await store.getSession('execution')).queueActiveTurns.original), scenario === 'active wait');
        assert.equal((await store.listAnomalies()).some((row) => row.category === 'silent_work_order_stalled'), false);
      });
    }
  });

  test(`store parity [${name}]: missing old turns replay durable results or use ordinary orphan evidence`, async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    for (const scenario of ['canonical', 'legacy', 'ordinary orphan']) {
      await t.test(scenario, async () => {
        const store = create();
        await startEvidenceOrder(store);
        const startedAt = new Date(now - 60 * 60_000).toISOString();
        const restarted = new Date(now - 5 * 60_000).toISOString();
        const { workOrder } = await store.mutateWorkOrder('room', 'evidence', (order) => ({ patch: {
          ...(scenario !== 'canonical' ? { humanApprovedAt: startedAt } : {}),
          nodes: { worker: { ...order.nodes.worker, startedAt } },
        } }));
        const completed = scenario !== 'ordinary orphan';
        if (completed) await store.appendMessage('execution', {
          ...(scenario === 'canonical' ? { messageId: executionReceiptId('original', false) } : {}),
          role: 'assistant', turnId: 'original', status: 'completed', content: 'Existing result',
        }, { insertOnly: true });
        for (let i = 0; i < 3; i++) {
          now += 1000;
          await store.upsertHost({ hostId: 'worker', startedAt: restarted, activeSessionIds: [], activeTurnIds: [] });
        }
        const next = await reconcileWorkOrderLiveness(store, 'room', workOrder, now, {
          hostMap: new Map([['worker', await store.getHost('worker')]]),
        });
        assert.equal(next.nodes.worker.status, completed ? 'completed' : 'failed');
        if (completed) assert.equal(next.nodes.worker.resultPreview, 'Existing result');
        else assert.equal(next.nodes.worker.failureReason, 'orphan_running_turn_lost');
        assert.equal((await store.listMessages('execution')).length, 1);
      });
    }
  });

  test(`store parity [${name}]: running orphan requires three consecutive heartbeats and 180 seconds`, async (t) => {
    const store = create();
    const started = Date.parse('2026-12-17T08:00:00Z');
    const startedAt = new Date(started).toISOString();
    let now = started;
    t.mock.method(Date, 'now', () => now);
    await store.createSession({ sessionId: 'room', memberId: 'owner', kind: 'room' });
    await store.createSession({ sessionId: 'execution', memberId: 'owner', hostId: 'worker',
      workOrderId: 'order', workOrderRoomId: 'room' });
    await store.createWorkOrder('room', { roomId: 'room', workOrderId: 'order', status: 'running',
      targetHostIds: ['worker'], nodes: { worker: { status: 'running', turnId: 't_work', execSessionId: 'execution', startedAt } } });
    for (const [seconds, activeTurnIds, expectLost] of [
      [120, [], false], [150, [], false], [175, [], false], [180, ['t_work'], false],
      [210, [], false], [240, [], false], [270, undefined, false], [300, [], false], [330, [], false], [360, [], false],
      [420, [], false], [470, [], false], [480, [], true],
    ]) {
      now = started + seconds * 1000;
      if (seconds === 300) await store.appendMessage('execution', { turnId: 't_work', role: 'system',
        content: 'Runner activity', createdAt: new Date(now).toISOString() });
      const host = await store.upsertHost({ hostId: 'worker', startedAt, busy: false, activeTurnsCount: 0,
        queuedTurnsCount: activeTurnIds?.length || 0, activeTurnIds });
      const order = await reconcileWorkOrderLiveness(store, 'room', await store.getWorkOrder('room', 'order'), now, {
        hostMap: new Map([['worker', host]]),
      });
      assert.equal(order.nodes.worker.status, expectLost ? 'failed' : 'running', `heartbeat at ${seconds}s`);
      if (expectLost) {
        assert.equal(order.nodes.worker.failureReason, 'orphan_running_turn_lost');
        assert.equal(isHostRestartInterruption(order), false);
        assert.equal(isSingleHostInfraFailure(order), true);
      }
    }
  });

  test(`store parity [${name}]: workOrder round-trip preserves host-restart recovery and handback boundary fields`, async () => {
    const store = create();
    await store.createSession({
      sessionId: 'sm_restart_room',
      memberId: 'owner',
      hostId: 'parity-host-1',
      isSuperMaster: true,
      sessionRole: 'super_master',
    });
    await store.createWorkOrder('sm_restart_room', {
      workOrderId: 'wo_restart_1',
      status: 'failed',
      verificationStatus: 'needs_lead_triage',
      triageState: 'needs_lead_triage',
      hostRestartRecoveryAttempts: 1,
      maxHostRestartRecoveries: 2,
      triageHistory: [{
        roomId: 'sm_restart_room',
        workOrderId: 'wo_restart_1',
        failureKey: 'exec:1',
        reason: 'host restart interrupted',
        recoveryKind: 'host_restart',
        deterministicRecovery: {
          kind: 'same_host_resume',
          hostId: 'parity-host-1',
          at: '2026-12-15T00:00:00.000Z',
          appendId: 'app_restart_1',
        },
        handbackBoundary: {
          boundary: 'missing_project_repo',
          reason: 'No repo bound',
          checkedControlPlanes: ['directory'],
        },
        at: '2026-12-15T00:00:00.000Z',
      }],
      handoffRecovery: {
        retryCount: 2,
        nextRetryAt: 1765757000000,
        lastFailedAt: '2026-12-15T00:01:00.000Z',
      },
    });
    const fetched = await store.getWorkOrder('sm_restart_room', 'wo_restart_1');
    assert.equal(fetched.hostRestartRecoveryAttempts, 1);
    assert.equal(fetched.maxHostRestartRecoveries, 2);
    assert.equal(fetched.triageHistory[0].recoveryKind, 'host_restart');
    assert.deepEqual(fetched.triageHistory[0].deterministicRecovery, {
      kind: 'same_host_resume',
      hostId: 'parity-host-1',
      at: '2026-12-15T00:00:00.000Z',
      appendId: 'app_restart_1',
    });
    assert.deepEqual(fetched.triageHistory[0].handbackBoundary, {
      boundary: 'missing_project_repo',
      reason: 'No repo bound',
      checkedControlPlanes: ['directory'],
    });
    assert.deepEqual(fetched.handoffRecovery, {
      retryCount: 2,
      nextRetryAt: 1765757000000,
      lastFailedAt: '2026-12-15T00:01:00.000Z',
    });
  });

  test(`store parity [${name}]: workOrder reviewMetrics and verificationHistory blockingFindings survive round-trip, list summary, and budget trimming`, async () => {
    const store = create();
    await store.createSession({
      sessionId: 'sm_metrics_room',
      memberId: 'owner',
      hostId: 'parity-host-1',
      isSuperMaster: true,
      sessionRole: 'super_master',
    });

    const reviewMetrics = {
      reviewRounds: 2,
      reviewScopeMode: 'incremental',
      fallbackReason: '',
      fullReviewCount: 1,
      focusedRereviewCount: 1,
      repeatCategoryBlockCount: 1,
      lastRoundRepeatCategories: ['boundary'],
      lastRunId: 'sm_verify_wo_metrics_1_r2',
    };
    const verificationHistory = [
      {
        verdict: 'rejected',
        evidence: '[P1][boundary] api/src/lib/workOrders.js:42 missing UTF-8 byte boundary guard',
        attempt: 1,
        reviewRound: 1,
        reviewScopeMode: 'full',
        verificationRunId: 'sm_verify_wo_metrics_1_r1',
        at: '2026-12-15T01:00:00.000Z',
        isolatedVerifier: true,
        reviewedSha: '1111111111111111111111111111111111111111',
        blockingFindings: [
          {
            severity: 'P1',
            category: 'boundary',
            file: 'api/src/lib/workOrders.js',
            files: ['api/src/lib/workOrders.js'],
            message: 'Missing UTF-8 byte boundary guard',
          },
        ],
      },
      {
        verdict: 'rejected',
        evidence: '[P1][boundary] api/src/lib/workOrders.js:88 sibling truncation still off-by-one',
        attempt: 2,
        reviewRound: 2,
        reviewScopeMode: 'incremental',
        verificationRunId: 'sm_verify_wo_metrics_1_r2',
        at: '2026-12-15T01:05:00.000Z',
        isolatedVerifier: true,
        reviewedSha: '2222222222222222222222222222222222222222',
        blockingFindings: [
          {
            severity: 'P1',
            category: 'boundary',
            file: 'api/src/lib/workOrders.js',
            files: ['api/src/lib/workOrders.js'],
            message: 'Sibling truncation still off-by-one',
          },
        ],
        repeatCategoryBlockCount: 1,
        repeatCategories: ['boundary'],
      },
    ];

    await store.createWorkOrder('sm_metrics_room', {
      workOrderId: 'wo_metrics_1',
      ownerKind: 'super_master',
      taskType: 'implementation',
      title: 'Metrics Parity Work Order',
      prompt: 'P'.repeat(16000),
      dispatchedBySuperMasterSessionId: 'sm_metrics_room',
      verificationStrategy: 'hub_unified_premerge',
      verificationStatus: 'rejected',
      status: 'completed',
      targetHostIds: ['parity-host-1'],
      nodes: {
        'parity-host-1': { status: 'completed', resultPreview: 'R'.repeat(15000) },
      },
      configSnapshot: {
        executionMode: 'autopilot',
        projectRepo: { repo: 'cloga/web-agent-hub' },
      },
      appends: [],
      reviewMetrics,
      verificationHistory,
    });

    const fetched = await store.getWorkOrder('sm_metrics_room', 'wo_metrics_1');
    assert.ok(fetched);
    assert.deepEqual(fetched.reviewMetrics, reviewMetrics);
    assert.deepEqual(fetched.verificationHistory, verificationHistory);

    const listed = await store.listWorkOrders('sm_metrics_room', 10);
    const listedMatch = listed.find((row) => row.workOrderId === 'wo_metrics_1');
    assert.ok(listedMatch);
    assert.deepEqual(listedMatch.reviewMetrics, reviewMetrics);

    const mutated = await store.mutateWorkOrder('sm_metrics_room', 'wo_metrics_1', (latest) => ({
      patch: {
        verificationStatus: 'verified',
        reviewMetrics: {
          ...latest.reviewMetrics,
          reviewRounds: 3,
          reviewScopeMode: 'repair_patch',
          fallbackReason: 'ancestry_unverifiable',
          focusedRereviewCount: 2,
          lastRunId: 'sm_verify_wo_metrics_1_r3',
        },
      },
      result: { ok: true },
    }));
    assert.deepEqual(mutated.result, { ok: true });
    const refetched = await store.getWorkOrder('sm_metrics_room', 'wo_metrics_1');
    assert.equal(refetched.reviewMetrics.reviewRounds, 3);
    assert.equal(refetched.reviewMetrics.reviewScopeMode, 'repair_patch');
    assert.equal(refetched.reviewMetrics.fallbackReason, 'ancestry_unverifiable');
    assert.equal(refetched.reviewMetrics.fullReviewCount, 1);
    assert.equal(refetched.reviewMetrics.focusedRereviewCount, 2);
    assert.equal(refetched.reviewMetrics.repeatCategoryBlockCount, 1);
    assert.deepEqual(refetched.verificationHistory[0].blockingFindings, verificationHistory[0].blockingFindings);

    // Exercise Blob-overflow + listSummaryJson projection ('summary') across all store implementations.
    await store.mutateWorkOrder('sm_metrics_room', 'wo_metrics_1', (latest) => ({
      patch: {
        appends: [{ appendId: 'app_blob', status: 'completed', content: 'x'.repeat(340_000) }],
        reviewMetrics: latest.reviewMetrics,
        verificationStrategy: 'legacy_dual',
        verificationFallbackReason: 'premerge_repo_unconfigured',
      },
    }));
    if (store instanceof AzureStorageStore) {
      const entity = await store.sessionsTable.getEntity('wo_sm_metrics_room', 'wo_metrics_1');
      assert.ok(entity.payloadBlobKey, 'oversized workOrder must offload to Blob');
      assert.ok(entity.listSummaryJson, 'Blob-backed workOrder must persist listSummaryJson');
      assert.deepEqual(JSON.parse(entity.listSummaryJson).reviewMetrics, refetched.reviewMetrics);
    }
    const summaryList = await store.listWorkOrders('sm_metrics_room', 10, { projection: 'summary' });
    const summaryMatch = summaryList.find((row) => row.workOrderId === 'wo_metrics_1');
    assert.ok(summaryMatch);
    assert.deepEqual(summaryMatch.reviewMetrics, refetched.reviewMetrics);
    assert.equal(summaryMatch.verificationFallbackReason, 'premerge_repo_unconfigured');
  });
}
