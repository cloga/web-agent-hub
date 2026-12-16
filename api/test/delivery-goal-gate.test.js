'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore, AzureStorageStore } = require('../src/lib/store');
const { signSessionToken, buildSessionCookie } = require('../src/lib/auth');
const { PREMERGE_REQUIRED_CHECKS } = require('../src/lib/githubIssueEvidence');
const { projectLiveRelease } = require('../src/lib/liveE2e');
const { normalizeReleaseStatus } = require('../src/lib/workOrderInbox');
const { BATCH_QUIET_MS, runPostMergeDeployCoordinator } = require('../src/lib/postMergeDeployCoordinator');
const { SOURCE_REPO, createPostMergeDeployReader } = require('../src/lib/postMergeDeployEvidence');
const {
  computeScenarioDigest,
  verifyScenarioIntegrity,
  evaluateDeliveryGoalGate,
  handleRegisterGoalGate,
  handleGetGoalGate,
  handleRegisterScenario,
  handleRecordEvidence,
  handleSettleGoalGate,
} = require('../src/lib/deliveryGoalGate');

const REPO = 'example/web-agent-hub';
const PR_NUMBER = 131;
const PR_HEAD_SHA = '1'.repeat(40);
const MERGE_SHA = '2'.repeat(40);
const OLD_MERGE_SHA = '9'.repeat(40);
const DSH_MANIFEST_SHA256 = 'a'.repeat(64);
const COPILOT_MANIFEST_SHA256 = 'b'.repeat(64);
const DEPLOY_MANIFEST_SHA256 = 'c'.repeat(64);
const RECOMMENDED = Object.freeze({ dsh: '0.2.99', 'copilot-cli': '0.2.103' });

const BASE_TIME = Date.now() + 5_000;
const isoAt = (offsetSec) => new Date(BASE_TIME + offsetSec * 1000).toISOString();

const { indexedTable } = require('./helpers/indexed-table');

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
    listEntities({ queryOptions } = {}) {
      const filter = String(queryOptions?.filter || '');
      const pkMatch = /PartitionKey eq '([^']+)'/.exec(filter);
      const scan = async function* () {
        for (const row of rows.values()) {
          if (pkMatch && row.partitionKey !== pkMatch[1]) continue;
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

  if (supportsCas) {
    table.createEntity = async (entity) => {
      const key = keyOf(entity.partitionKey, entity.rowKey);
      if (rows.has(key)) throw makeError(409);
      rows.set(key, { ...structuredClone(entity), etag: String(++version) });
    };
    table.updateEntity = async (entity, _mode, { etag } = {}) => {
      const key = keyOf(entity.partitionKey, entity.rowKey);
      const current = rows.get(key);
      if (!current) throw makeError(404);
      if (etag && current.etag !== etag) throw makeError(412);
      rows.set(key, { ...structuredClone(entity), etag: String(++version) });
    };
  }
  return { table, rows };
}

function createMockBlobContainer() {
  const blobs = new Map();
  return {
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

function createAzureStore({ hostsSupportsCas = true } = {}) {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  store.authTable = createMockTableClient().table;
  store.hostsTable = createMockTableClient({ supportsCas: hostsSupportsCas }).table;
  store.sessionsTable = indexedTable().table;
  store.messagesTable = indexedTable().table;
  store.blobContainer = createMockBlobContainer();
  return store;
}

function makeEnv() {
  return {
    HUB_SESSION_SECRET: 'test-delivery-goal-gate-session-secret',
    HUB_MEMBERS_JSON: JSON.stringify([
      { memberId: 'owner', role: 'owner' },
      { memberId: 'reader', role: 'family' },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'dsh-host-1': 'dsh-token-1',
      'copilot-host-1': 'copilot-token-1',
      'rogue-host': 'rogue-token',
    }),
    HUB_GOAL_GATE_ACCEPTOR_TOKEN: 'acceptor-secret-token',
    HUB_GOAL_GATE_RELEASE_TOKEN: 'release-secret-token',
  };
}

function makeReq(roomId, workOrderId, { headers = {}, body = {} } = {}) {
  return {
    headers: new Headers(headers),
    params: { roomId, workOrderId },
    json: async () => body,
  };
}

function buildVerifiedMergedWorkOrder({
  repo = REPO,
  prNumber = PR_NUMBER,
  roomId = 'room-1',
  workOrderId = 'wo-131',
  riskTier = 'L2',
  liveTrack = 'protocol_live',
  docsTestsOnly = false,
  merged = true,
  approvedHeadSha = '',
  humanApprovedAt = '',
  pendingHumanApproval = false,
  isolatedCritic = true,
  ciComplete = true,
  prHeadSha = PR_HEAD_SHA,
  mergeCommitSha = MERGE_SHA,
} = {}) {
  const prUrl = `https://github.com/${repo}/pull/${prNumber}`;
  const prReady = {
    state: 'pr_ready',
    repo,
    prNumber,
    prUrl,
    headSha: prHeadSha,
    riskTier,
    requiresHumanApproval: riskTier === 'L3',
    ...(liveTrack ? { live_e2e: { track: liveTrack } } : {}),
  };
  const checkRuns = PREMERGE_REQUIRED_CHECKS.map((name, idx) => ({
    name,
    headSha: prHeadSha,
    status: 'completed',
    conclusion: ciComplete || idx > 0 ? 'success' : 'failure',
  }));
  return {
    workOrderId,
    roomId,
    title: 'Delivery Goal Gate End-to-End Target',
    status: 'completed',
    headSha: prHeadSha,
    riskTier,
    targetHostIds: ['copilot-host-1'],
    nodes: {
      'copilot-host-1': { hostId: 'copilot-host-1', execSessionId: 'exec-session-1', status: 'completed' },
    },
    projectRepo: { repo },
    configSnapshot: { projectRepo: { repo } },
    verificationStrategy: 'hub_unified_premerge',
    verificationRunId: 'sm_verify_wo_131_r1',
    verificationStatus: pendingHumanApproval ? 'escalated' : 'verified',
    pendingHumanApproval,
    ...(approvedHeadSha ? { approvedHeadSha } : {}),
    ...(humanApprovedAt ? { humanApprovedAt } : {}),
    deliveryEvidence: prReady,
    verificationPrecheck: {
      passed: ciComplete,
      inFlight: false,
      deliveryKey: '1:0',
      prReady,
      githubVerification: {
        status: ciComplete ? 'passed' : 'blocked',
        repo,
        prNumber,
        headSha: prHeadSha,
        runId: 8801,
        docsTestsOnly,
        checkRuns,
      },
    },
    verificationHistory: isolatedCritic
      ? [{
        verdict: 'verified',
        isolatedVerifier: true,
        stage1ShortCircuit: false,
        reviewedSha: prHeadSha,
        verificationRunId: 'sm_verify_wo_131_r1',
        at: isoAt(-30),
      }]
      : [{
        verdict: 'verified',
        isolatedVerifier: false,
        stage1ShortCircuit: true,
        reviewedSha: prHeadSha,
        verificationRunId: 'sm_verify_wo_131_r1',
        at: isoAt(-30),
      }],
    mergeState: merged
      ? {
        repo,
        prNumber,
        prUrl,
        headSha: prHeadSha,
        riskTier,
        hostId: 'copilot-host-1',
        status: 'merged',
        dispatchedAt: isoAt(-10),
        mergedAt: isoAt(0),
        mergeCommitSha,
        reviewerVerified: isolatedCritic,
        reviewedHeadSha: prHeadSha,
        ...(approvedHeadSha ? { approvedHeadSha } : {}),
      }
      : {
        repo,
        prNumber,
        prUrl,
        headSha: prHeadSha,
        riskTier,
        hostId: 'copilot-host-1',
        status: 'merging',
        dispatchedAt: isoAt(-10),
        reviewerVerified: isolatedCritic,
        reviewedHeadSha: prHeadSha,
      },
    ...(merged ? {
      releaseStatus: {
        merged: { status: 'confirmed', prNumber, sha: mergeCommitSha, verifiedAt: isoAt(0) },
        stage: 'merged',
        deployedCommit: '',
        liveVerified: false,
        probeTrack: liveTrack || '',
        probeEvidence: '',
        checkedAt: '',
      },
    } : {}),
    createdAt: isoAt(-120),
    updatedAt: isoAt(0),
  };
}

function coordinatorReader(overrides = {}) {
  return {
    enabled: true,
    merge: async () => ({ status: 'verified' }),
    compare: async (base, head) => base === head ? 'identical' : base < head ? 'ahead' : 'behind',
    hostTargets: async () => ({}),
    rolloutTarget: async (adapter, deployed) => ({
      commitSha: deployed.sha, version: adapter === 'dsh' ? '0.2.100' : '0.2.104',
      sha256: adapter === 'dsh' ? DSH_MANIFEST_SHA256 : COPILOT_MANIFEST_SHA256,
    }),
    liveDeployment: async () => null,
    deployRun: async () => ({ status: 'unavailable' }),
    ...overrides,
  };
}

function productionManifest(sha) {
  return { sha, version: '0.2.104', sha256: DEPLOY_MANIFEST_SHA256,
    manifestUrl: 'https://ai.cloga.cc/releases/copilot-worker/manifest.json' };
}

test('merge-only and stale queued orders never acquire a production batch or lose not_applicable', async () => {
  const store = new MemoryStore();
  const { roomId, workOrderId, ownerHeaders, opts } = await seedFixture(store, { repo: SOURCE_REPO, liveTrack: '' });
  const read = () => store.getWorkOrder(roomId, workOrderId);
  const reader = coordinatorReader({ liveDeployment: async () => productionManifest(MERGE_SHA) });
  const tick = (order, seconds) => runPostMergeDeployCoordinator({
    store, orders: [order], reader, nowMs: Date.parse(isoAt(seconds)),
  });
  const stale = await read();
  await tick(stale, 1);
  const registration = await handleRegisterGoalGate(makeReq(roomId, workOrderId, { headers: ownerHeaders, body: {
    profile: 'merge_only', notApplicableReasons: {
      deployment: 'Merge is the only requested delivery', host_rollout: 'No host rollout requested',
      deployment_probe: 'No live probe requested', independent_scenario: 'No scenario requested',
    },
  } }), opts(2));
  assert.equal(registration.status, 200);
  await tick(stale, 121);
  await tick(await read(), 181);
  const release = (await read()).releaseStatus;
  assert.equal(release.deployed.status, 'not_applicable');
  assert.equal(release.hostUpdated.status, 'not_applicable');
  assert.equal(release.deploymentBatch, undefined);
  assert.equal(release.stage, 'merged');
  assert.equal((await store.getPostMergeDeployBatch()).value.members, undefined);
});

test('a SHA-bound upload failure survives later skipped, unavailable and unrelated in-flight runs', async () => {
  const store = new MemoryStore();
  const order = buildVerifiedMergedWorkOrder({ repo: SOURCE_REPO });
  const { roomId, workOrderId } = order;
  await store.createWorkOrder(roomId, order);
  let run = { status: 'no_failed_upload', failures: [{
    sha: MERGE_SHA, failedAt: Date.parse(isoAt(1)), runUrl: 'https://github.com/cloga/web-agent-hub-deploy/actions/runs/1/attempts/1',
  }] };
  let live = productionManifest('1'.repeat(40));
  const reader = coordinatorReader({ liveDeployment: async () => live, deployRun: async () => run });
  const tick = async (seconds) => {
    await runPostMergeDeployCoordinator({ store, orders: [await store.getWorkOrder(roomId, workOrderId)], reader, nowMs: Date.parse(isoAt(seconds)) });
    return (await store.getWorkOrder(roomId, workOrderId)).releaseStatus.deployed;
  };
  const failed = await tick(1);
  assert.equal(failed.status, 'failed');
  for (const [index, status] of ['no_failed_upload', 'unavailable', 'in_progress'].entries()) {
    run = { status };
    assert.deepEqual(await tick(121 + 60 * index), failed);
  }
  live = productionManifest(MERGE_SHA);
  assert.equal((await tick(301)).status, 'confirmed');
});

test('production reconciliation reports a stalled deploy and then a stalled live probe without inventing evidence', async () => {
  const store = new MemoryStore();
  const order = buildVerifiedMergedWorkOrder({ repo: SOURCE_REPO, liveTrack: 'api_live' });
  const { roomId, workOrderId } = order;
  await store.createSession({ sessionId: roomId, memberId: 'owner', hostId: 'host' });
  await store.createWorkOrder(roomId, order);
  let live = null;
  let probeTimedOut = false;
  const reader = coordinatorReader({
    liveDeployment: async () => {
      if (probeTimedOut) throw new DOMException('External probe timed out', 'TimeoutError');
      return live;
    },
    deployRun: async () => ({ status: 'in_progress' }),
  });
  const tick = async (seconds) => {
    await runPostMergeDeployCoordinator({
      store, orders: [await store.getWorkOrder(roomId, workOrderId)], reader, nowMs: Date.parse(isoAt(seconds)),
    });
    return (await store.getWorkOrder(roomId, workOrderId)).releaseStatus;
  };
  await tick(1);
  assert.equal((await store.listAnomalies()).length, 0);
  probeTimedOut = true;
  await assert.rejects(tick(901), { name: 'TimeoutError' });
  probeTimedOut = false;
  assert.equal((await tick(902)).deployed.status, 'unconfirmed');
  let anomalies = await store.listAnomalies();
  assert.equal(anomalies.filter((row) => row.message.includes('DEPLOY_CONFIRMATION_STALLED')).length, 1);
  live = productionManifest(MERGE_SHA);
  assert.equal((await tick(903)).deployed.status, 'confirmed');
  assert.equal((await tick(1804)).liveVerified, false);
  anomalies = await store.listAnomalies();
  assert.equal(anomalies.filter((row) => row.message.includes('LIVE_PROBE_STALLED')).length, 1);
  assert.ok(anomalies.every((row) => row.memberId === 'owner' && row.workOrderId === workOrderId));
});

test('host reconciliation samples time after reading the directory and rejects timestamps still in the future', async () => {
  const store = new MemoryStore();
  const order = buildVerifiedMergedWorkOrder({ repo: SOURCE_REPO });
  const { roomId, workOrderId } = order;
  await store.createWorkOrder(roomId, order);
  const reader = coordinatorReader({
    hostTargets: async () => ({ dsh: { version: '0.2.100', previousVersion: '0.2.99' } }),
    liveDeployment: async () => productionManifest(MERGE_SHA),
  });
  const tick = async (seconds, firstHeartbeat) => {
    await runPostMergeDeployCoordinator({
      store, orders: [await store.getWorkOrder(roomId, workOrderId)], reader,
      nowMs: Date.parse(isoAt(seconds)), clock: () => Date.parse(isoAt(seconds + 2)),
      hosts: [
        { hostId: 'dsh-live', adapterType: 'dsh', version: '0.2.100', lastSeenAt: isoAt(firstHeartbeat) },
        { hostId: 'dsh-future', adapterType: 'dsh', version: '0.2.100', lastSeenAt: isoAt(seconds + 60) },
      ],
      nodes: [{ agentId: 'dsh-future', adapterType: 'dsh' }],
    });
    return (await store.getWorkOrder(roomId, workOrderId)).releaseStatus.hostUpdated;
  };
  await tick(10, 9);
  const observation = await tick(130, 131);
  assert.equal(observation.status, 'partial');
  assert.deepEqual(observation.hosts.map(({ status }) => status), ['offline_or_stale', 'confirmed']);
});

for (const [name, createStore] of [['memory', () => new MemoryStore()], ['Azure', createAzureStore]]) {
  test(`${name}: a superseding deployment requires its digest or a real legacy semver advance`, async () => {
    const store = createStore();
    const order = buildVerifiedMergedWorkOrder({ repo: SOURCE_REPO });
    const { roomId, workOrderId } = order;
    await store.createWorkOrder(roomId, order);
    const deployedSha = '3'.repeat(40);
    const targetVersion = '0.2.102';
    const laterOrder = buildVerifiedMergedWorkOrder({ repo: SOURCE_REPO, roomId, workOrderId: 'wo-later', prNumber: 132, mergeCommitSha: deployedSha });
    await store.createWorkOrder(roomId, laterOrder);
    const reader = coordinatorReader({
      hostTargets: async (ref) => ({ dsh: {
        version: ref.mergeCommitSha === deployedSha ? targetVersion : '0.2.100',
        previousVersion: '0.2.100',
      } }),
      liveDeployment: async () => productionManifest(deployedSha),
      rolloutTarget: async (adapter, deployment) => {
        assert.equal(adapter, 'dsh');
        assert.equal(deployment.sha, deployedSha);
        return { commitSha: deployedSha, version: targetVersion, sha256: DSH_MANIFEST_SHA256 };
      },
    });
    const tick = async (seconds, version, currentSha) => {
      await runPostMergeDeployCoordinator({
        store, orders: await Promise.all([workOrderId, laterOrder.workOrderId].map((id) => store.getWorkOrder(roomId, id))),
        reader, nowMs: Date.parse(isoAt(seconds)),
        hosts: [{ hostId: 'dsh-host', adapterType: 'dsh', version, updateStatus: { currentSha }, lastSeenAt: isoAt(seconds - 1) }], nodes: [],
      });
      return (await store.getWorkOrder(roomId, workOrderId)).releaseStatus;
    };
    await tick(10, '0.2.100');
    const stale = await tick(130, '0.2.100');
    assert.equal(stale.deployed.sha, deployedSha);
    assert.equal(stale.deploymentBatch.batchId, (await store.getWorkOrder(roomId, laterOrder.workOrderId)).releaseStatus.deploymentBatch.batchId);
    assert.equal(stale.hostUpdated.status, 'unconfirmed');
    assert.equal(stale.hostUpdated.targets.dsh, targetVersion);
    assert.equal((await tick(190, '0.2.103', COPILOT_MANIFEST_SHA256)).hostUpdated.status, 'unconfirmed');
    assert.equal((await tick(250, '0.2.103')).hostUpdated.status, 'confirmed');
  });

  test(`${name}: simultaneous sweeps persist one batch for consecutive merges and confirm exact/ancestor coverage`, async () => {
    const store = createStore();
    const orders = Array.from({ length: 5 }, (_, index) => buildVerifiedMergedWorkOrder({
      repo: SOURCE_REPO, roomId: `room-${index % 2}`, workOrderId: `wo-${index}`, prNumber: 200 - index,
      mergeCommitSha: String(index + 2).repeat(40),
    }));
    let live = productionManifest('1'.repeat(40));
    const reader = coordinatorReader({ liveDeployment: async () => live });
    const read = (order) => store.getWorkOrder(order.roomId, order.workOrderId);
    const tick = async (nowMs, seen = orders) => runPostMergeDeployCoordinator({
      store, orders: await Promise.all(seen.map(read)), reader, nowMs,
    });
    for (const order of orders) await store.createWorkOrder(order.roomId, order);
    await tick(BASE_TIME, orders.slice(0, 2));
    await tick(BASE_TIME + 90_000);
    await tick(BASE_TIME + 90_000 + BATCH_QUIET_MS - 1);
    const open = await store.getPostMergeDeployBatch();
    assert.equal(open.value.status, 'collecting');
    assert.equal(open.value.members.length, 5);
    assert.equal((await read(orders[0])).releaseStatus.deployed.note, 'live_version_does_not_contain_merge');
    assert.equal(normalizeReleaseStatus(await read(orders[0])).hostUpdated.status, 'not_applicable');
    const sealedAt = BASE_TIME + 90_000 + BATCH_QUIET_MS;
    live = productionManifest(orders[4].mergeState.mergeCommitSha);
    await Promise.all([tick(sealedAt), tick(sealedAt)]);
    const sealed = await store.getPostMergeDeployBatch();
    assert.equal(sealed.value.status, 'published');
    assert.equal(sealed.value.targetSha, live.sha);
    assert.deepEqual(sealed.value.workOrderIds.toSorted(), orders.map(({ workOrderId }) => workOrderId).toSorted());
    assert.equal(await store.savePostMergeDeployBatch(open.etag, { status: 'collecting' }), false);
    await tick(sealedAt + 60_000);
    assert.deepEqual(await store.getPostMergeDeployBatch(), sealed);
    for (const [index, order] of orders.entries()) {
      const { releaseStatus } = await read(order);
      assert.equal(releaseStatus.deploymentBatch.batchId, sealed.value.batchId);
      assert.equal(releaseStatus.stage, 'deployed');
      assert.equal(releaseStatus.deployedCommit, live.sha);
      assert.equal(releaseStatus.deployed.comparison, index === 4 ? 'identical' : 'ahead');
      assert.equal(releaseStatus.liveVerified, false);
    }
  });

  test(`${name}: a stalled batch publication resumes with the original claim`, async () => {
    const store = createStore();
    const order = buildVerifiedMergedWorkOrder({ repo: SOURCE_REPO });
    const { roomId, workOrderId } = order;
    const read = () => store.getWorkOrder(roomId, workOrderId);
    const tick = async (nowMs, signal) => runPostMergeDeployCoordinator({
      store, orders: [await read()], reader: coordinatorReader(), nowMs, signal,
    });
    await store.createWorkOrder(roomId, order);
    await tick(BASE_TIME);
    const abort = new AbortController();
    const save = store.savePostMergeDeployBatch.bind(store);
    store.savePostMergeDeployBatch = async (etag, value) => {
      const written = await save(etag, value);
      if (written && value.status === 'sealed') abort.abort();
      return written;
    };
    await assert.rejects(tick(BASE_TIME + BATCH_QUIET_MS, abort.signal), { name: 'AbortError' });
    const sealed = await store.getPostMergeDeployBatch();
    assert.equal(sealed.value.status, 'sealed');
    assert.equal((await read()).releaseStatus.deploymentBatch, undefined);
    await tick(BASE_TIME + BATCH_QUIET_MS + 60_000);
    assert.equal((await read()).releaseStatus.deploymentBatch.batchId, sealed.value.batchId);
    assert.equal((await store.getPostMergeDeployBatch()).value.status, 'published');
  });

  test(`${name}: unknown, failed and in-flight deploys cannot settle; same-version hosts must converge by digest`, async () => {
    const store = createStore();
    const order = buildVerifiedMergedWorkOrder({ repo: SOURCE_REPO });
    const { roomId, workOrderId } = order;
    const read = () => store.getWorkOrder(roomId, workOrderId);
    let live = null;
    let run = { status: 'unavailable' };
    const targets = { dsh: '0.2.100', 'copilot-cli': '0.2.104' };
    let artifactSha = OLD_MERGE_SHA;
    const reader = coordinatorReader({
      liveDeployment: async () => live, deployRun: async () => run,
      hostTargets: async () => Object.fromEntries(Object.entries(targets).map(([adapter, version]) => [adapter, { version, previousVersion: version }])),
      rolloutTarget: async (adapter, deployed) => ({
        ...await coordinatorReader().rolloutTarget(adapter, deployed), commitSha: artifactSha,
      }),
    });
    const tick = async (seconds, versions, digests = {}) => {
      const hosts = Object.entries(versions).map(([adapterType, version]) => ({
        hostId: `${adapterType}-host`, adapterType, version, updateStatus: { currentSha: digests[adapterType] }, lastSeenAt: isoAt(seconds - 1),
      }));
      await runPostMergeDeployCoordinator({
        store, orders: [await read()], reader, nowMs: Date.parse(isoAt(seconds)), hosts,
        nodes: Object.keys(targets).map((adapterType) => ({ agentId: `${adapterType}-host`, adapterType })),
      });
      return normalizeReleaseStatus(await read());
    };
    await store.createWorkOrder(roomId, order);
    let release = await tick(10, { dsh: targets.dsh, 'copilot-cli': '0.2.103' });
    assert.equal(release.deployed.status, 'inconclusive');
    assert.equal(release.hostUpdated.status, 'unconfirmed');
    live = productionManifest('1'.repeat(40));
    run = { status: 'in_progress' };
    release = await tick(130, { dsh: targets.dsh });
    assert.equal(release.deployed.status, 'unconfirmed');
    assert.equal(release.deployed.note, 'production_deployment_in_progress');
    assert.equal(release.hostUpdated.status, 'unconfirmed');
    run = { status: 'no_failed_upload', failures: [{ sha: '1'.repeat(40), failedAt: Date.parse(isoAt(180)) }] };
    release = await tick(190, { dsh: '0.2.101', 'copilot-cli': '0.2.103' });
    assert.equal(release.deployed.status, 'unconfirmed');
    assert.equal(release.hostUpdated.status, 'unconfirmed');
    run = { status: 'no_failed_upload', failures: [{
      sha: MERGE_SHA, failedAt: Date.parse(isoAt(240)), runUrl: 'https://github.com/cloga/web-agent-hub-deploy/actions/runs/1/attempts/1',
    }] };
    release = await tick(250, targets);
    assert.equal(release.deployed.status, 'failed');
    assert.equal(release.stage, 'merged');
    assert.equal(release.hostUpdated.status, 'unconfirmed');
    live = productionManifest(MERGE_SHA);
    const digests = { dsh: DSH_MANIFEST_SHA256.slice(0, 12), 'copilot-cli': COPILOT_MANIFEST_SHA256 };
    artifactSha = '1'.repeat(40);
    release = await tick(310, targets, digests);
    assert.equal(release.deployed.status, 'confirmed');
    assert.equal(release.stage, 'deployed');
    assert.equal(release.hostUpdated.status, 'unconfirmed', 'a matching digest cannot prove a manifest that predates the merge');
    artifactSha = MERGE_SHA;
    assert.equal((await tick(370, targets, { dsh: digests.dsh })).hostUpdated.status, 'partial', 'legacy same-version heartbeat is not evidence');
    assert.equal((await tick(430, { ...targets, 'copilot-cli': '0.2.103' }, digests)).hostUpdated.status, 'partial', 'digest cannot override a lower version');
    assert.equal((await tick(490, { ...targets, 'copilot-cli': '0.2.105' }, digests)).hostUpdated.status, 'confirmed');
  });
}

test('deployment reader verifies the public source, complete adapter diff, and merge ancestry, never the private workflow head', async () => {
  const ref = { prNumber: 999, headSha: PR_HEAD_SHA, mergeCommitSha: MERGE_SHA };
  const liveSha = '3'.repeat(40);
  const baseSha = '8'.repeat(40);
  const json = (data, options) => Response.json(data, options);
  const reader = createPostMergeDeployReader({
    env: { HUB_PUBLIC_URL: 'https://ai.cloga.cc' }, nowMs: BASE_TIME,
    fetchImpl: async (url, opts) => {
      const { pathname: path, searchParams } = new URL(url);
      assert.equal(opts.headers.Authorization, undefined);
      if (path.endsWith('/manifest.json')) return json({ format: 'web-agent-hub-copilot-worker-manifest-v1',
        commit: liveSha.slice(0, 12), version: '0.2.104', sha256: DEPLOY_MANIFEST_SHA256 });
      if (path.endsWith(`/commits/${liveSha.slice(0, 12)}`)) return json({ sha: liveSha });
      if (path.endsWith(`/commits/${MERGE_SHA}`)) return json({ sha: MERGE_SHA, parents: [{ sha: baseSha }] });
      if (path.endsWith(`/compare/${MERGE_SHA}...${liveSha}`)) return json({
        status: 'ahead', base_commit: { sha: MERGE_SHA }, merge_base_commit: { sha: MERGE_SHA },
      });
      if (path.endsWith('/pulls/999')) return json({ number: 999, merged: true, merged_at: isoAt(0),
        state: 'closed', base: { ref: 'main', repo: { full_name: SOURCE_REPO } },
        merge_commit_sha: MERGE_SHA, head: { sha: PR_HEAD_SHA }, changed_files: 2 });
      if (path.endsWith('/pulls/999/files')) return json([
        { status: 'renamed', filename: 'docs/new', previous_filename: 'adapters/shared/retired.mjs' },
        { status: 'modified', filename: 'api/src/server.js' },
      ]);
      if (path.endsWith('/contents/adapters/dsh-plugin/package.json')) return json({ version: searchParams.get('ref') === MERGE_SHA ? '0.2.100' : '0.2.99' });
      if (path.endsWith('/contents/adapters/copilot-worker/package.json')) return json({ version: '0.2.103' });
      assert.fail(`Unexpected request: ${path}`);
    },
  });
  const merge = await reader.merge(ref);
  assert.equal(merge.status, 'verified');
  assert.deepEqual(await reader.hostTargets(ref, merge), {
    'copilot-cli': { version: '0.2.103', previousVersion: '0.2.103' },
    dsh: { version: '0.2.100', previousVersion: '0.2.99' },
  });
  assert.equal((await reader.liveDeployment()).sha, liveSha);
  assert.equal(await reader.compare(MERGE_SHA, liveSha), 'ahead');
  assert.deepEqual(await reader.deployRun(), { status: 'unavailable' });
});

test('private workflow history skips cooldown runs and only reports a failed upload if its public SHA is proven', async () => {
  const deployRepo = 'cloga/web-agent-hub-deploy';
  for (const [id, uploadConclusion, publicSha, expected] of [
    [77, 'failure', MERGE_SHA, 'failed'], [78, 'skipped', MERGE_SHA, 'no_failed_upload'], [79, 'failure', '', 'unavailable'],
  ]) {
    const reader = createPostMergeDeployReader({
      env: { HUB_PUBLIC_URL: 'https://ai.cloga.cc', HUB_GITHUB_PATROL_TOKENS_JSON: JSON.stringify({ [deployRepo]: 'test-read' }) },
      nowMs: Date.parse(isoAt(10)),
      fetchImpl: async (url, opts) => {
        const { hostname, pathname } = new URL(url);
        if (hostname === 'example.blob.core.windows.net') {
          assert.equal(opts.headers, undefined);
          return new Response(`${isoAt(2)} Checked out ${SOURCE_REPO}@${publicSha} with detached HEAD.\n`);
        }
        assert.equal(opts.headers.Authorization, 'Bearer test-read');
        if (pathname.endsWith('/deploy-swa.yml/runs')) {
          assert.ok(Number(new URL(url).searchParams.get('per_page')) > 1);
          const common = { head_branch: 'main', path: '.github/workflows/deploy-swa.yml', status: 'completed', head_sha: OLD_MERGE_SHA };
          return Response.json({ workflow_runs: [
            { ...common, id: 80, run_attempt: 1, event: 'schedule', conclusion: 'success' },
            { ...common, id, run_attempt: 2, event: 'workflow_dispatch', conclusion: 'failure' },
          ] });
        }
        if (pathname.endsWith(`/runs/${id}/attempts/2/jobs`)) return Response.json({ total_count: 1, jobs: [{ id: 78, name: 'deploy', status: 'completed', steps: [
          { name: 'Resolve exact public commit', conclusion: 'success', started_at: isoAt(1), completed_at: isoAt(3) },
          { name: 'Deploy to Azure Static Web Apps', conclusion: uploadConclusion, completed_at: isoAt(4) },
        ] }] });
        assert.ok(pathname.endsWith('/jobs/78/logs'));
        return Response.redirect('https://example.blob.core.windows.net/logs/78');
      },
    });
    const result = await reader.deployRun();
    assert.equal(result.status, expected === 'failed' ? 'no_failed_upload' : expected);
    assert.equal(result.failures[0]?.sha, expected === 'failed' ? MERGE_SHA : undefined);
  }
});

test('adapter release lookup requires the live artifact version and source to match the covering deployment', async () => {
  const deployedSha = 'c'.repeat(40);
  const artifactSha = 'd'.repeat(40);
  const unrelatedSha = 'e'.repeat(40);
  for (const [reported, commit, accepted] of [
    ['0.2.102', artifactSha, true], ['0.2.103', artifactSha, false], ['0.2.102', unrelatedSha, false],
  ]) {
    const reader = createPostMergeDeployReader({
      env: { HUB_PUBLIC_URL: 'https://ai.cloga.cc' }, nowMs: BASE_TIME,
      fetchImpl: async (url) => {
        const path = new URL(url).pathname;
        if (path.includes('/contents/adapters/')) {
          assert.equal(new URL(url).searchParams.get('ref'), deployedSha);
          return Response.json({ version: path.includes('/dsh-plugin/') ? '0.2.102' : '0.2.104' });
        }
        if (path.endsWith('/dsh-plugin/manifest.json')) return Response.json({
          format: 'web-agent-hub-dsh-plugin-manifest-v1', commit, version: reported,
          sha256: DSH_MANIFEST_SHA256, minShellVersion: '0.2.24',
        });
        if (path.includes('/compare/')) return Response.json({
          status: commit === artifactSha ? 'ahead' : 'diverged',
          base_commit: { sha: commit }, merge_base_commit: { sha: artifactSha },
        });
        assert.fail(`Unexpected request: ${path}`);
      },
    });
    const deployed = productionManifest(deployedSha);
    assert.deepEqual(await reader.rolloutTarget('dsh', deployed), accepted
      ? { commitSha: artifactSha, version: '0.2.102', sha256: DSH_MANIFEST_SHA256, minShellVersion: '0.2.24' } : null);
    assert.deepEqual(await reader.rolloutTarget('copilot-cli', deployed),
      { commitSha: deployedSha, version: '0.2.104', sha256: DEPLOY_MANIFEST_SHA256 });
    assert.equal(await reader.rolloutTarget('copilot-cli', { ...deployed, version: '0.2.105' }), null);
  }
});

async function seedFixture(store, orderOverrides = {}, { dshBusy = false, dshShellVersion = '0.2.24' } = {}) {
  const env = makeEnv();
  const roomId = orderOverrides.roomId || 'room-1';
  const workOrderId = orderOverrides.workOrderId || 'wo-131';
  await store.createSession({ sessionId: roomId, hostId: 'copilot-host-1', memberId: 'owner', isSuperMaster: true });
  await store.saveAgentNode({ agentId: 'dsh-host-1', displayName: 'DSH Host', adapterType: 'dsh', enabled: true, allowedMembers: ['owner'] });
  await store.saveAgentNode({ agentId: 'copilot-host-1', displayName: 'Copilot Host', adapterType: 'copilot-cli', enabled: true, allowedMembers: ['owner'] });
  await store.upsertHost({
    hostId: 'dsh-host-1',
    adapterType: 'dsh',
    version: '0.2.99',
    shellVersion: dshShellVersion,
    activeTurnsCount: dshBusy ? 1 : 0,
    busy: dshBusy,
    lastSeenAt: isoAt(5),
  });
  await store.upsertHost({
    hostId: 'copilot-host-1',
    adapterType: 'copilot-cli',
    version: '0.2.103',
    activeTurnsCount: 0,
    busy: false,
    lastSeenAt: isoAt(5),
  });
  const order = buildVerifiedMergedWorkOrder({ roomId, workOrderId, ...orderOverrides });
  await store.createWorkOrder(roomId, order);

  const ownerCookie = buildSessionCookie(signSessionToken('owner', env)).split(';')[0];
  const readerCookie = buildSessionCookie(signSessionToken('reader', env)).split(';')[0];
  return {
    env,
    roomId,
    workOrderId,
    ownerHeaders: { cookie: ownerCookie },
    readerHeaders: { cookie: readerCookie },
    acceptorHeaders: { 'x-hub-acceptor-token': 'acceptor-secret-token', 'x-hub-acceptor-id': 'qa-acceptor' },
    releaseHeaders: { 'x-hub-release-token': 'release-secret-token', 'x-hub-verifier-id': 'swa-release-bot' },
    dshHostHeaders: { 'x-hub-host-id': 'dsh-host-1', 'x-hub-host-token': 'dsh-token-1' },
    copilotHostHeaders: { 'x-hub-host-id': 'copilot-host-1', 'x-hub-host-token': 'copilot-token-1' },
    opts: (offsetSec = 60) => ({ store, env, recommendedVersions: RECOMMENDED, now: () => BASE_TIME + offsetSec * 1000 }),
  };
}

function baseScenarioBody(overrides = {}) {
  return {
    scenarioId: 'scn_live_rollout',
    version: 1,
    title: 'End-to-end user delivery flow on deployed Hub and hosts',
    description: 'Verifies live production deployment and both adapters execute a real user flow.',
    targetProfile: 'host_rollout',
    steps: [
      { id: 'step_open', action: 'Open production Hub session', target: 'production-swa' },
      { id: 'step_run', action: 'Run live turn on DSH and Copilot hosts', target: 'dsh+copilot-cli' },
    ],
    expectations: [
      { id: 'exp_manifest_match', description: 'Production manifest commit matches merge SHA', required: true },
      { id: 'exp_user_reply', description: 'Live user turn completes without error on both adapters', required: true },
    ],
    registeredBy: 'qa-acceptor',
    ...overrides,
  };
}

test('Goal Gate accepts a batch descendant for deployment, but requires a probe and independent scenario on the actual deployed SHA', async () => {
  const store = new MemoryStore();
  const { roomId, workOrderId, ownerHeaders, releaseHeaders, opts } = await seedFixture(store, { repo: SOURCE_REPO, liveTrack: 'api_live' });
  const request = (headers, body) => makeReq(roomId, workOrderId, { headers, body });
  const reg = await handleRegisterGoalGate(request(ownerHeaders, {
    profile: 'cloud_deploy', deploymentTarget: 'production-swa', notApplicableReasons: { host_rollout: 'No runtime adapter changes' },
  }), opts(1));
  assert.equal(reg.status, 200);
  const deployedSha = '3'.repeat(40);
  for (const seconds of [2, 122]) {
    await runPostMergeDeployCoordinator({
      store, orders: [await store.getWorkOrder(roomId, workOrderId)], nowMs: Date.parse(isoAt(seconds)),
      reader: coordinatorReader({ liveDeployment: async () => productionManifest(deployedSha) }),
    });
  }
  const evaluation = await handleGetGoalGate(request(ownerHeaders), opts(123));
  assert.equal(evaluation.jsonBody.evaluation.nodes.deployment.status, 'passed');
  assert.equal(evaluation.jsonBody.evaluation.auditChain.mergeCommitSha, MERGE_SHA);
  assert.equal(evaluation.jsonBody.evaluation.auditChain.deployedCommitSha, deployedSha);
  assert.equal(evaluation.jsonBody.evaluation.nodes.deployment_probe.status, 'pending');
  const staleDeployment = await handleRecordEvidence(request(releaseHeaders, {
    kind: 'deployment', receiptId: 'batch-replace-with-old', deploymentTarget: 'production-swa',
    deployedCommitSha: MERGE_SHA, manifestSha256: DEPLOY_MANIFEST_SHA256,
  }), opts(123));
  assert.equal(staleDeployment.jsonBody.code, 'EVIDENCE_SHA_MISMATCH');
  const probe = { kind: 'deployment_probe', deploymentTarget: 'production-swa',
    probeTrack: 'api_live', liveVerified: true, probeEvidence: 'Verified production API behavior' };
  const wrong = await handleRecordEvidence(request(releaseHeaders, {
    ...probe, receiptId: 'batch-probe-wrong', deployedCommitSha: MERGE_SHA,
  }), opts(124));
  assert.equal(wrong.jsonBody.code, 'EVIDENCE_SHA_MISMATCH');
  const actual = await handleRecordEvidence(request(releaseHeaders, {
    ...probe, receiptId: 'batch-probe-actual', deployedCommitSha: deployedSha,
  }), opts(125));
  assert.equal(actual.status, 200);
  assert.equal(actual.jsonBody.evaluation.nodes.deployment_probe.status, 'passed');
  assert.notEqual(actual.jsonBody.evaluation.nodes.independent_scenario.status, 'passed');
});

test('Goal Gate accepts a reused DSH artifact from the verified batch with receipts bound to the actual deployment', async () => {
  const store = new MemoryStore();
  const f = await seedFixture(store, { repo: SOURCE_REPO, liveTrack: 'api_live' });
  const { roomId, workOrderId, ownerHeaders, releaseHeaders, dshHostHeaders, opts } = f;
  const request = (headers, body) => makeReq(roomId, workOrderId, { headers, body });
  const registration = await handleRegisterGoalGate(request(ownerHeaders, {
    profile: 'host_rollout', deploymentTarget: 'production-swa',
    hostRollout: { applicableAdapters: ['dsh'], notApplicableAdapters: { 'copilot-cli': 'Only the DSH adapter changed' } },
  }), opts(1));
  assert.equal(registration.status, 200);
  const deployedSha = '4'.repeat(40);
  const artifactSha = '3'.repeat(40);
  const targetVersion = '0.2.100';
  const reader = coordinatorReader({
    hostTargets: async () => ({ dsh: { version: '0.2.99', previousVersion: '0.2.98' } }),
    liveDeployment: async () => productionManifest(deployedSha),
    rolloutTarget: async () => ({ commitSha: artifactSha, version: targetVersion, sha256: DSH_MANIFEST_SHA256, minShellVersion: '0.2.24' }),
  });
  for (const seconds of [2, 122]) {
    await runPostMergeDeployCoordinator({
      store, orders: [await store.getWorkOrder(roomId, workOrderId)], reader, nowMs: Date.parse(isoAt(seconds)),
    });
  }
  const manifest = { kind: 'host_manifest', adapterType: 'dsh', version: targetVersion, sha256: DSH_MANIFEST_SHA256, minShellVersion: '0.2.24' };
  for (const [label, overrides] of [['old', { commitSha: MERGE_SHA }], ['unproven', { commitSha: deployedSha }],
    ['digest', { sha256: COPILOT_MANIFEST_SHA256 }], ['shell', { minShellVersion: '0.2.23' }]]) {
    const response = await handleRecordEvidence(request(releaseHeaders, {
      ...manifest, commitSha: artifactSha, receiptId: `batch-manifest-${label}`, ...overrides,
    }), opts(123));
    assert.equal(response.status, 409);
  }
  const acceptedManifest = await handleRecordEvidence(request(releaseHeaders, {
    ...manifest, commitSha: artifactSha, receiptId: 'batch-manifest-actual',
  }), opts(124));
  assert.equal(acceptedManifest.status, 200);
  const receipt = { kind: 'host_effective_receipt', hostId: 'dsh-host-1', adapterType: 'dsh', runningVersion: targetVersion,
    manifestSha256: DSH_MANIFEST_SHA256, shellVersion: '0.2.24' };
  const wrong = await handleRecordEvidence(request(dshHostHeaders, {
    ...receipt, deployedCommitSha: artifactSha, receiptId: 'batch-host-artifact-sha',
  }), opts(125));
  assert.equal(wrong.jsonBody.code, 'EVIDENCE_SHA_MISMATCH');
  const actual = await handleRecordEvidence(request(dshHostHeaders, {
    ...receipt, deployedCommitSha: deployedSha, receiptId: 'batch-host-deployed-sha',
  }), opts(126));
  assert.equal(actual.status, 200);
  const evaluation = await handleGetGoalGate(request(ownerHeaders), opts(127));
  assert.equal(evaluation.jsonBody.evaluation.nodes.host_rollout.status, 'passed');
  assert.equal(evaluation.jsonBody.evaluation.nodes.deployment_probe.status, 'pending');
  const scenario = await handleRegisterScenario(request(f.acceptorHeaders, baseScenarioBody()), opts(128));
  assert.equal(scenario.status, 201);
  const rejectedScenario = await handleRecordEvidence(request(f.acceptorHeaders, {
    kind: 'independent_scenario', receiptId: 'batch-scenario-no-versions', deploymentTarget: 'production-swa',
    deployedCommitSha: deployedSha, scenarioId: scenario.jsonBody.scenario.scenarioId, scenarioVersion: 1,
    scenarioDigest: scenario.jsonBody.scenario.digest, passed: true, expectationResults: [],
  }), opts(129));
  assert.equal(rejectedScenario.jsonBody.code, 'MISSING_OBSERVED_HOST_VERSIONS');
});

test('same target blocks settlement across merge-no-deploy, deploy SHA mismatch, single-adapter rollout, and probe-pass/scenario-fail before settling once', async () => {
  const store = new MemoryStore();
  const f = await seedFixture(store);
  const { roomId, workOrderId } = f;

  // Register host_rollout DoD covering both DSH and Copilot
  const reg = await handleRegisterGoalGate(makeReq(roomId, workOrderId, {
    headers: f.ownerHeaders,
    body: {
      profile: 'host_rollout',
      deploymentTarget: 'production-swa',
      recheckIntervalSec: 120,
      hostRollout: {
        applicableAdapters: ['dsh', 'copilot-cli'],
        requiredVersions: { dsh: '0.2.100', 'copilot-cli': '0.2.104' },
        targetHostIds: { dsh: ['dsh-host-1'], 'copilot-cli': ['copilot-host-1'] },
      },
      implementerIds: ['dev-implementer'],
    },
  }), f.opts(10));
  assert.equal(reg.status, 200);

  // Register independent versioned Scenario v1
  const scnRes = await handleRegisterScenario(makeReq(roomId, workOrderId, {
    headers: f.acceptorHeaders,
    body: baseScenarioBody(),
  }), f.opts(15));
  assert.equal(scnRes.status, 201);
  const scenario = scnRes.jsonBody.scenario;
  assert.equal(verifyScenarioIntegrity(scenario).valid, true);

  // Failure 1: Merge confirmed, but deployment NOT triggered
  const settle1 = await handleSettleGoalGate(makeReq(roomId, workOrderId, {
    headers: f.ownerHeaders,
    body: { idempotencyKey: 'settle-try-1' },
  }), f.opts(20));
  assert.equal(settle1.status, 409);
  assert.equal(settle1.jsonBody.code, 'GOAL_GATE_NOT_READY');
  assert.equal(settle1.jsonBody.settled, false);
  assert.equal(settle1.jsonBody.evaluation.nodes.merge.status, 'passed');
  assert.equal(settle1.jsonBody.evaluation.nodes.deployment.status, 'pending');
  assert.ok(settle1.jsonBody.evaluation.missingItems.some((m) => m.code === 'DEPLOYMENT_NOT_TRIGGERED'));
  let persisted = await store.getWorkOrder(roomId, workOrderId);
  assert.equal(persisted.goalGate.tracking.settled, false);
  assert.equal(persisted.goalGate.tracking.owner, 'release_pipeline');
  assert.equal(persisted.goalGate.tracking.nextCheckAt, isoAt(140));
  assert.ok(persisted.goalGate.tracking.missingItems.some((m) => m.code === 'DEPLOYMENT_NOT_TRIGGERED'));

  // Workflow trigger alone does NOT establish deployment
  const wfOnly = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'deployment',
      receiptId: 'dep-triggered-1',
      status: 'triggered',
      deploymentTarget: 'production-swa',
      deployedCommitSha: MERGE_SHA,
      deployedAt: isoAt(25),
    },
  }), f.opts(30));
  assert.equal(wfOnly.status, 409);
  assert.equal(wfOnly.jsonBody.code, 'DEPLOYMENT_WORKFLOW_ONLY_NOT_CONFIRMED');
  assert.equal(wfOnly.jsonBody.evaluation.nodes.deployment.status, 'pending');

  // Failure 2: Deployment SHA mismatch (PR head SHA instead of merge SHA, and old SHA)
  for (const [receiptId, badSha] of [['dep-bad-head', PR_HEAD_SHA], ['dep-bad-old', OLD_MERGE_SHA]]) {
    const badDep = await handleRecordEvidence(makeReq(roomId, workOrderId, {
      headers: f.releaseHeaders,
      body: {
        kind: 'deployment',
        receiptId,
        status: 'confirmed',
        environmentKind: 'authorized_live',
        deploymentTarget: 'production-swa',
        deployedCommitSha: badSha,
        version: '1.0.1',
        manifestSha256: DEPLOY_MANIFEST_SHA256,
        deployedAt: isoAt(35),
      },
    }), f.opts(40));
    assert.equal(badDep.status, 409);
    assert.equal(badDep.jsonBody.code, 'EVIDENCE_SHA_MISMATCH');
    assert.equal(badDep.jsonBody.evaluation.settled, false);
  }
  persisted = await store.getWorkOrder(roomId, workOrderId);
  assert.ok(persisted.goalGate.rejectedEvidence.some((r) => r.code === 'EVIDENCE_SHA_MISMATCH'));
  assert.equal(persisted.goalGate.tracking.owner, 'release_pipeline');
  assert.ok(persisted.goalGate.tracking.nextCheckAt);

  // Record valid authorized live deployment for exact MERGE_SHA
  const goodDep = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'deployment',
      receiptId: 'dep-live-1',
      status: 'confirmed',
      environmentKind: 'authorized_live',
      deploymentTarget: 'production-swa',
      deployedCommitSha: MERGE_SHA,
      version: '1.0.2',
      manifestSha256: DEPLOY_MANIFEST_SHA256,
      deployedAt: isoAt(45),
    },
  }), f.opts(50));
  assert.equal(goodDep.status, 200);
  assert.equal(goodDep.jsonBody.evaluation.nodes.deployment.status, 'passed');
  persisted = await store.getWorkOrder(roomId, workOrderId);
  assert.equal(projectLiveRelease(persisted.releaseStatus).stage, 'deployed');
  assert.equal(projectLiveRelease(persisted.releaseStatus).deployedCommit, MERGE_SHA);

  // Failure 3: Host rollout only ONE adapter side (DSH) converges; Copilot still missing
  const dshMan = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'host_manifest',
      receiptId: 'man-dsh-1',
      adapterType: 'dsh',
      commitSha: MERGE_SHA,
      version: '0.2.100',
      sha256: DSH_MANIFEST_SHA256,
      publishedAt: isoAt(55),
    },
  }), f.opts(60));
  assert.equal(dshMan.status, 200);

  const dshRcpt = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.dshHostHeaders,
    body: {
      kind: 'host_effective_receipt',
      receiptId: 'rcpt-dsh-1',
      hostId: 'dsh-host-1',
      adapterType: 'dsh',
      deployedCommitSha: MERGE_SHA,
      runningVersion: '0.2.100',
      manifestSha256: DSH_MANIFEST_SHA256,
      effectiveAt: isoAt(65),
    },
  }), f.opts(70));
  assert.equal(dshRcpt.status, 200);
  assert.equal(dshRcpt.jsonBody.evaluation, undefined, 'host callers must not receive owner-only evaluation/auditChain');
  assert.equal(dshRcpt.jsonBody.receipt.adapterConverged, true);
  const singleSideRead = await handleGetGoalGate(makeReq(roomId, workOrderId, { headers: f.ownerHeaders }), f.opts(71));
  assert.equal(singleSideRead.jsonBody.evaluation.nodes.host_rollout.status, 'pending');
  assert.equal(singleSideRead.jsonBody.evaluation.auditChain.hostVersions.dsh.converged, true);
  assert.equal(singleSideRead.jsonBody.evaluation.auditChain.hostVersions['copilot-cli'].converged, false);
  assert.equal(singleSideRead.jsonBody.evaluation.settled, false);
  const settleSingleSide = await handleSettleGoalGate(makeReq(roomId, workOrderId, {
    headers: f.ownerHeaders,
    body: { idempotencyKey: 'settle-try-single-host' },
  }), f.opts(72));
  assert.equal(settleSingleSide.status, 409);
  persisted = await store.getWorkOrder(roomId, workOrderId);
  assert.equal(persisted.releaseStatus.hostUpdated.status, 'pending');
  assert.ok(persisted.goalGate.tracking.missingItems.some((m) => m.code === 'HOST_MANIFEST_MISSING_copilot-cli'));
  assert.ok(persisted.goalGate.tracking.nextCheckAt);

  // Converge second adapter side (Copilot)
  assert.equal((await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'host_manifest',
      receiptId: 'man-copilot-1',
      adapterType: 'copilot-cli',
      commitSha: MERGE_SHA,
      version: '0.2.104',
      sha256: COPILOT_MANIFEST_SHA256,
      publishedAt: isoAt(75),
    },
  }), f.opts(80))).status, 200);

  const copRcpt = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.copilotHostHeaders,
    body: {
      kind: 'host_effective_receipt',
      receiptId: 'rcpt-copilot-1',
      hostId: 'copilot-host-1',
      adapterType: 'copilot-cli',
      deployedCommitSha: MERGE_SHA,
      runningVersion: '0.2.104',
      manifestSha256: COPILOT_MANIFEST_SHA256,
      effectiveAt: isoAt(85),
    },
  }), f.opts(90));
  assert.equal(copRcpt.status, 200);
  assert.equal(copRcpt.jsonBody.evaluation, undefined);
  assert.equal(copRcpt.jsonBody.receipt.adapterConverged, true);
  const bothSidesRead = await handleGetGoalGate(makeReq(roomId, workOrderId, { headers: f.ownerHeaders }), f.opts(91));
  assert.equal(bothSidesRead.jsonBody.evaluation.nodes.host_rollout.status, 'passed');
  persisted = await store.getWorkOrder(roomId, workOrderId);
  assert.equal(persisted.releaseStatus.hostUpdated.status, 'confirmed');

  // Seed matching #247 protocol_live server probe slot and record passing deployment_probe
  await store.saveProtocolProbe('dsh-host-1', undefined, {
    runId: 'probe-run-131',
    track: 'protocol_live',
    dryRun: true,
    targetDeploymentCommit: MERGE_SHA,
    hostId: 'dsh-host-1',
    adapterType: 'dsh',
    adapterVersion: '0.2.100',
    status: 'passed',
    receivedAt: isoAt(95),
  });
  const probePass = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'deployment_probe',
      receiptId: 'probe-live-1',
      environmentKind: 'authorized_live',
      deployedCommitSha: MERGE_SHA,
      deploymentTarget: 'production-swa',
      probeTrack: 'protocol_live',
      probeHostId: 'dsh-host-1',
      probeRunId: 'probe-run-131',
      liveVerified: true,
      probeEvidence: 'protocol_live dryRun loopback passed on dsh-host-1 (latency=42ms)',
      checkedAt: isoAt(96),
    },
  }), f.opts(100));
  assert.equal(probePass.status, 200);
  assert.equal(probePass.jsonBody.evaluation.nodes.deployment_probe.status, 'passed');
  persisted = await store.getWorkOrder(roomId, workOrderId);
  assert.equal(projectLiveRelease(persisted.releaseStatus).stage, 'live_verified');
  assert.equal(normalizeReleaseStatus(persisted).liveVerified, true);

  // Failure 4: Probe passed, BUT independent user Scenario FAILED
  const scnFail = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.acceptorHeaders,
    body: {
      kind: 'independent_scenario',
      receiptId: 'scn-run-fail-1',
      environmentKind: 'authorized_live',
      scenarioId: scenario.scenarioId,
      scenarioVersion: scenario.version,
      scenarioDigest: scenario.digest,
      deployedCommitSha: MERGE_SHA,
      deploymentTarget: 'production-swa',
      observedHostVersions: { dsh: '0.2.100', 'copilot-cli': '0.2.104' },
      passed: false,
      expectationResults: [
        { id: 'exp_manifest_match', passed: true },
        { id: 'exp_user_reply', passed: false, detail: 'Live turn timed out on DSH' },
      ],
      evidenceSummary: 'Scenario failed on exp_user_reply',
      executedAt: isoAt(110),
    },
  }), f.opts(115));
  assert.equal(scnFail.status, 200);
  assert.equal(scnFail.jsonBody.observationPassed, false);
  assert.equal(scnFail.jsonBody.evaluation.nodes.deployment_probe.status, 'passed');
  assert.equal(scnFail.jsonBody.evaluation.nodes.independent_scenario.status, 'failed');
  assert.equal(scnFail.jsonBody.evaluation.settled, false);

  const settleProbeOnly = await handleSettleGoalGate(makeReq(roomId, workOrderId, {
    headers: f.ownerHeaders,
    body: { idempotencyKey: 'settle-try-scn-failed' },
  }), f.opts(120));
  assert.equal(settleProbeOnly.status, 409);
  assert.equal(settleProbeOnly.jsonBody.code, 'GOAL_GATE_NOT_READY');
  persisted = await store.getWorkOrder(roomId, workOrderId);
  assert.equal(persisted.goalGate.tracking.settled, false);
  assert.equal(persisted.goalGate.tracking.owner, 'independent_acceptor');
  assert.equal(persisted.goalGate.tracking.nextAction, 'remediate_failed_scenario');
  assert.ok(persisted.goalGate.tracking.missingItems.some((m) => m.code === 'INDEPENDENT_SCENARIO_FAILED'));

  // Now independent acceptor records authorized live Scenario PASS
  const scnPass = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.acceptorHeaders,
    body: {
      kind: 'independent_scenario',
      receiptId: 'scn-run-pass-1',
      environmentKind: 'authorized_live',
      scenarioId: scenario.scenarioId,
      scenarioVersion: scenario.version,
      scenarioDigest: scenario.digest,
      deployedCommitSha: MERGE_SHA,
      deploymentTarget: 'production-swa',
      observedHostVersions: { dsh: '0.2.100', 'copilot-cli': '0.2.104' },
      passed: true,
      expectationResults: [
        { id: 'exp_manifest_match', passed: true },
        { id: 'exp_user_reply', passed: true },
      ],
      evidenceSummary: 'Both expectations verified in authorized live environment',
      executedAt: isoAt(130),
    },
  }), f.opts(135));
  assert.equal(scnPass.status, 200);
  assert.equal(scnPass.jsonBody.observationPassed, true);
  assert.equal(scnPass.jsonBody.evaluation.readyToSettle, true);
  assert.equal(scnPass.jsonBody.evaluation.settled, false);

  // Settle ONCE and verify complete distinguishable audit chain
  const settled = await handleSettleGoalGate(makeReq(roomId, workOrderId, {
    headers: f.ownerHeaders,
    body: { idempotencyKey: 'settle-final-1', note: 'Verified live rollout and scenario acceptance.' },
  }), f.opts(140));
  assert.equal(settled.status, 200);
  assert.equal(settled.jsonBody.settled, true);
  assert.equal(settled.jsonBody.deduplicated, false);
  const chain = settled.jsonBody.evaluation.auditChain;
  assert.equal(chain.prHeadSha, PR_HEAD_SHA);
  assert.equal(chain.mergeCommitSha, MERGE_SHA);
  assert.notEqual(chain.prHeadSha, chain.mergeCommitSha);
  assert.equal(chain.deploymentTarget, 'production-swa');
  assert.equal(chain.deployedCommitSha, MERGE_SHA);
  assert.equal(chain.hostVersions.dsh.manifestVersion, '0.2.100');
  assert.equal(chain.hostVersions['copilot-cli'].manifestVersion, '0.2.104');
  assert.equal(chain.scenario.scenarioId, 'scn_live_rollout');
  assert.equal(chain.scenario.scenarioVersion, 1);
  assert.equal(chain.scenario.scenarioDigest, scenario.digest);
  assert.equal(chain.settlement.status, 'settled');
  assert.ok(chain.settlement.settlementDigest);

  // Same idempotencyKey returns deduplicated 200; second distinct settlement is rejected 409
  const retrySame = await handleSettleGoalGate(makeReq(roomId, workOrderId, {
    headers: f.ownerHeaders,
    body: { idempotencyKey: 'settle-final-1' },
  }), f.opts(145));
  assert.equal(retrySame.status, 200);
  assert.equal(retrySame.jsonBody.deduplicated, true);
  assert.equal(retrySame.jsonBody.settlement.settlementId, settled.jsonBody.settlement.settlementId);

  const secondSettle = await handleSettleGoalGate(makeReq(roomId, workOrderId, {
    headers: f.ownerHeaders,
    body: { idempotencyKey: 'settle-final-2' },
  }), f.opts(150));
  assert.equal(secondSettle.status, 409);
  assert.equal(secondSettle.jsonBody.code, 'GOAL_GATE_ALREADY_SETTLED');
});

test('scenario tampering, weakening, implementer self-registration, replay, and synthetic-only evidence cannot bypass Goal Gate', async () => {
  const store = new MemoryStore();
  const f = await seedFixture(store, { liveTrack: 'api_live' });
  const { roomId, workOrderId } = f;

  assert.equal((await handleRegisterGoalGate(makeReq(roomId, workOrderId, {
    headers: f.ownerHeaders,
    body: {
      profile: 'cloud_deploy',
      deploymentTarget: 'production-swa',
      notApplicableReasons: { host_rollout: 'Cloud API change only; no adapter packaging modified.' },
      implementerIds: ['dev-bot'],
    },
  }), f.opts(10))).status, 200);

  // Host execution path or implementer identity cannot register a Scenario
  assert.equal((await handleRegisterScenario(makeReq(roomId, workOrderId, {
    headers: f.copilotHostHeaders,
    body: baseScenarioBody({ targetProfile: 'cloud_deploy' }),
  }), f.opts(12))).status, 403);

  const implReg = await handleRegisterScenario(makeReq(roomId, workOrderId, {
    headers: f.acceptorHeaders,
    body: baseScenarioBody({ targetProfile: 'cloud_deploy', registeredBy: 'dev-bot' }),
  }), f.opts(13));
  assert.equal(implReg.status, 403);
  assert.equal(implReg.jsonBody.code, 'IMPLEMENTER_CANNOT_REGISTER_SCENARIO');

  const implRole = await handleRegisterScenario(makeReq(roomId, workOrderId, {
    headers: f.ownerHeaders,
    body: baseScenarioBody({ targetProfile: 'cloud_deploy', actorRole: 'implementer' }),
  }), f.opts(14));
  assert.equal(implRole.status, 403);

  // Valid Scenario v1 registration by independent acceptor
  const v1Res = await handleRegisterScenario(makeReq(roomId, workOrderId, {
    headers: f.acceptorHeaders,
    body: baseScenarioBody({ targetProfile: 'cloud_deploy' }),
  }), f.opts(15));
  assert.equal(v1Res.status, 201);
  const v1 = v1Res.jsonBody.scenario;

  // Cannot replace scenarioId or weaken required expectations without explicit supersedeReason
  const replaceAttempt = await handleRegisterScenario(makeReq(roomId, workOrderId, {
    headers: f.acceptorHeaders,
    body: baseScenarioBody({ scenarioId: 'scn_easy_swap', version: 2, targetProfile: 'cloud_deploy' }),
  }), f.opts(16));
  assert.equal(replaceAttempt.status, 409);
  assert.equal(replaceAttempt.jsonBody.code, 'SCENARIO_REPLACEMENT_REJECTED');

  const weakenAttempt = await handleRegisterScenario(makeReq(roomId, workOrderId, {
    headers: f.acceptorHeaders,
    body: baseScenarioBody({
      version: 2,
      targetProfile: 'cloud_deploy',
      expectations: [{ id: 'exp_manifest_match', description: 'Only manifest check', required: true }],
    }),
  }), f.opts(17));
  assert.equal(weakenAttempt.status, 409);
  assert.equal(weakenAttempt.jsonBody.code, 'SCENARIO_WEAKENING_REJECTED');

  // Synthetic deployment / probe / scenario CANNOT satisfy cloud_deploy live goal
  const synthDep = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'deployment',
      receiptId: 'synth-dep-1',
      status: 'confirmed',
      synthetic: true,
      environmentKind: 'synthetic',
      deploymentTarget: 'production-swa',
      deployedCommitSha: MERGE_SHA,
      version: '1.0.2',
      manifestSha256: DEPLOY_MANIFEST_SHA256,
      deployedAt: isoAt(20),
    },
  }), f.opts(25));
  assert.equal(synthDep.status, 409);
  assert.equal(synthDep.jsonBody.code, 'SYNTHETIC_EVIDENCE_NOT_LIVE');
  assert.equal(synthDep.jsonBody.evaluation.nodes.deployment.status, 'pending');

  // Pre-merge stale deployment timestamp is rejected
  const staleDep = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'deployment',
      receiptId: 'stale-dep-1',
      status: 'confirmed',
      environmentKind: 'authorized_live',
      deploymentTarget: 'production-swa',
      deployedCommitSha: MERGE_SHA,
      version: '1.0.2',
      manifestSha256: DEPLOY_MANIFEST_SHA256,
      deployedAt: isoAt(-60),
    },
  }), f.opts(26));
  assert.equal(staleDep.status, 409);
  assert.equal(staleDep.jsonBody.code, 'STALE_EVIDENCE_TIMESTAMP');

  // Valid live deployment + live probe
  assert.equal((await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'deployment',
      receiptId: 'live-dep-1',
      status: 'confirmed',
      environmentKind: 'authorized_live',
      deploymentTarget: 'production-swa',
      deployedCommitSha: MERGE_SHA,
      version: '1.0.2',
      manifestSha256: DEPLOY_MANIFEST_SHA256,
      deployedAt: isoAt(30),
    },
  }), f.opts(35))).status, 200);

  // Replaying receiptId with different payload is rejected; identical retry is idempotent
  const replayId = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'deployment',
      receiptId: 'live-dep-1',
      status: 'confirmed',
      environmentKind: 'authorized_live',
      deploymentTarget: 'production-swa',
      deployedCommitSha: MERGE_SHA,
      version: '1.0.99',
      manifestSha256: DEPLOY_MANIFEST_SHA256,
      deployedAt: isoAt(30),
    },
  }), f.opts(36));
  assert.equal(replayId.status, 409);
  assert.equal(replayId.jsonBody.code, 'REPLAYED_EVIDENCE_ID');

  const idempotentDep = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'deployment',
      receiptId: 'live-dep-1',
      status: 'confirmed',
      environmentKind: 'authorized_live',
      deploymentTarget: 'production-swa',
      deployedCommitSha: MERGE_SHA,
      version: '1.0.2',
      manifestSha256: DEPLOY_MANIFEST_SHA256,
      deployedAt: isoAt(30),
    },
  }), f.opts(37));
  assert.equal(idempotentDep.status, 200);
  assert.equal(idempotentDep.jsonBody.deduplicated, true);

  // Pre-deployment probe timestamp rejected
  const staleProbe = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'deployment_probe',
      receiptId: 'stale-probe-1',
      environmentKind: 'authorized_live',
      deployedCommitSha: MERGE_SHA,
      deploymentTarget: 'production-swa',
      probeTrack: 'api_live',
      liveVerified: true,
      probeEvidence: 'old green probe before deploy',
      checkedAt: isoAt(20),
    },
  }), f.opts(40));
  assert.equal(staleProbe.status, 409);
  assert.equal(staleProbe.jsonBody.code, 'STALE_EVIDENCE_TIMESTAMP');

  // Valid live probe
  assert.equal((await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'deployment_probe',
      receiptId: 'live-probe-1',
      environmentKind: 'authorized_live',
      deployedCommitSha: MERGE_SHA,
      deploymentTarget: 'production-swa',
      probeTrack: 'api_live',
      liveVerified: true,
      probeEvidence: 'GET /api/health returned 200 on deployed commit',
      checkedAt: isoAt(45),
    },
  }), f.opts(50))).status, 200);

  // Synthetic scenario pass cannot settle live cloud_deploy target
  const synthScn = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.acceptorHeaders,
    body: {
      kind: 'independent_scenario',
      receiptId: 'synth-scn-1',
      synthetic: true,
      environmentKind: 'synthetic',
      scenarioId: v1.scenarioId,
      scenarioVersion: v1.version,
      scenarioDigest: v1.digest,
      deployedCommitSha: MERGE_SHA,
      deploymentTarget: 'production-swa',
      passed: true,
      expectationResults: [
        { id: 'exp_manifest_match', passed: true },
        { id: 'exp_user_reply', passed: true },
      ],
      executedAt: isoAt(55),
    },
  }), f.opts(60));
  assert.equal(synthScn.status, 409);
  assert.equal(synthScn.jsonBody.code, 'SYNTHETIC_EVIDENCE_NOT_LIVE');

  // Inline expectation override or tampered digest is rejected
  const inlineOverride = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.acceptorHeaders,
    body: {
      kind: 'independent_scenario',
      receiptId: 'inline-override-1',
      environmentKind: 'authorized_live',
      scenarioId: v1.scenarioId,
      scenarioVersion: v1.version,
      scenarioDigest: v1.digest,
      expectations: [{ id: 'exp_fake', description: 'trivial', required: true }],
      deployedCommitSha: MERGE_SHA,
      deploymentTarget: 'production-swa',
      passed: true,
      expectationResults: [{ id: 'exp_manifest_match', passed: true }, { id: 'exp_user_reply', passed: true }],
      executedAt: isoAt(56),
    },
  }), f.opts(61));
  assert.equal(inlineOverride.status, 409);
  assert.equal(inlineOverride.jsonBody.code, 'SCENARIO_INLINE_OVERRIDE_REJECTED');

  // Upgrade Scenario to v2 (adding a third expectation) -> old v1 receipt cannot replay against v2
  const v2Res = await handleRegisterScenario(makeReq(roomId, workOrderId, {
    headers: f.acceptorHeaders,
    body: baseScenarioBody({
      version: 2,
      targetProfile: 'cloud_deploy',
      expectations: [
        { id: 'exp_manifest_match', description: 'Production manifest commit matches merge SHA', required: true },
        { id: 'exp_user_reply', description: 'Live user turn completes without error on both adapters', required: true },
        { id: 'exp_audit_chain', description: 'Audit chain exposes distinct PR head and merge commit', required: true },
      ],
    }),
  }), f.opts(65));
  assert.equal(v2Res.status, 201);
  const v2 = v2Res.jsonBody.scenario;

  const replayOldV1 = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.acceptorHeaders,
    body: {
      kind: 'independent_scenario',
      receiptId: 'replay-v1-1',
      environmentKind: 'authorized_live',
      scenarioId: v1.scenarioId,
      scenarioVersion: v1.version,
      scenarioDigest: v1.digest,
      deployedCommitSha: MERGE_SHA,
      deploymentTarget: 'production-swa',
      passed: true,
      expectationResults: [
        { id: 'exp_manifest_match', passed: true },
        { id: 'exp_user_reply', passed: true },
      ],
      executedAt: isoAt(68),
    },
  }), f.opts(70));
  assert.equal(replayOldV1.status, 409);
  assert.equal(replayOldV1.jsonBody.code, 'SCENARIO_VERSION_OR_DIGEST_MISMATCH');

  // Simulate direct storage tampering of Scenario expectations without matching digest
  await store.mutateWorkOrder(roomId, workOrderId, (latest) => ({
    patch: {
      goalGate: {
        ...latest.goalGate,
        scenario: {
          ...latest.goalGate.scenario,
          expectations: latest.goalGate.scenario.expectations.map((e) => ({ ...e, description: 'tampered expectation' })),
        },
      },
    },
  }));
  const tamperedRead = await handleGetGoalGate(makeReq(roomId, workOrderId, { headers: f.ownerHeaders }), f.opts(75));
  assert.equal(tamperedRead.status, 200);
  assert.equal(tamperedRead.jsonBody.evaluation.nodes.independent_scenario.status, 'blocked');
  assert.equal(tamperedRead.jsonBody.evaluation.auditChain.scenario.integrityVerified, false);
  assert.ok(tamperedRead.jsonBody.evaluation.missingItems.some((m) => m.code === 'SCENARIO_TAMPERED'));

  const settleTampered = await handleSettleGoalGate(makeReq(roomId, workOrderId, {
    headers: f.ownerHeaders,
    body: { idempotencyKey: 'settle-tampered' },
  }), f.opts(76));
  assert.equal(settleTampered.status, 409);

  // Restore untampered v2 scenario digest; omitting a required expectation still fails even if body.passed=true
  await store.mutateWorkOrder(roomId, workOrderId, (latest) => ({
    patch: { goalGate: { ...latest.goalGate, scenario: v2 } },
  }));
  assert.equal(computeScenarioDigest(v2), v2.digest);
  const partialExp = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.acceptorHeaders,
    body: {
      kind: 'independent_scenario',
      receiptId: 'live-scn-v2-omitted-exp',
      environmentKind: 'authorized_live',
      scenarioId: v2.scenarioId,
      scenarioVersion: v2.version,
      scenarioDigest: v2.digest,
      deployedCommitSha: MERGE_SHA,
      deploymentTarget: 'production-swa',
      passed: true,
      expectationResults: [
        { id: 'exp_manifest_match', passed: true },
        { id: 'exp_user_reply', passed: true },
      ],
      executedAt: isoAt(78),
    },
  }), f.opts(79));
  assert.equal(partialExp.status, 200);
  assert.equal(partialExp.jsonBody.observationPassed, false);
  assert.equal(partialExp.jsonBody.evaluation.nodes.independent_scenario.status, 'failed');
  assert.equal(partialExp.jsonBody.evaluation.readyToSettle, false);

  assert.equal((await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.acceptorHeaders,
    body: {
      kind: 'independent_scenario',
      receiptId: 'live-scn-v2-pass',
      environmentKind: 'authorized_live',
      scenarioId: v2.scenarioId,
      scenarioVersion: v2.version,
      scenarioDigest: v2.digest,
      deployedCommitSha: MERGE_SHA,
      deploymentTarget: 'production-swa',
      passed: true,
      expectationResults: [
        { id: 'exp_manifest_match', passed: true },
        { id: 'exp_user_reply', passed: true },
        { id: 'exp_audit_chain', passed: true },
      ],
      executedAt: isoAt(80),
    },
  }), f.opts(85))).status, 200);

  const settleCloud = await handleSettleGoalGate(makeReq(roomId, workOrderId, {
    headers: f.ownerHeaders,
    body: { idempotencyKey: 'settle-cloud-1' },
  }), f.opts(90));
  assert.equal(settleCloud.status, 200);
  assert.equal(settleCloud.jsonBody.settled, true);
  assert.equal(settleCloud.jsonBody.evaluation.nodes.host_rollout.status, 'not_applicable');
  assert.match(settleCloud.jsonBody.evaluation.nodes.host_rollout.notApplicableReason, /Cloud API change only/);
});

test('merge_only enforces explicit not_applicable reasons, rejects live-track downgrade, and settles docs/test exempt changes cleanly', async () => {
  const store = new MemoryStore();
  // 1. Live-track PR cannot downgrade to merge_only
  const liveFix = await seedFixture(store, { workOrderId: 'wo-live', liveTrack: 'web_live' });
  const conflict = await handleRegisterGoalGate(makeReq(liveFix.roomId, liveFix.workOrderId, {
    headers: liveFix.ownerHeaders,
    body: {
      profile: 'merge_only',
      notApplicableReasons: {
        deployment: 'Skipping deploy',
        host_rollout: 'No host change',
        deployment_probe: 'Skipping probe',
        independent_scenario: 'Skipping scenario',
      },
    },
  }), liveFix.opts(10));
  assert.equal(conflict.status, 409);
  assert.equal(conflict.jsonBody.code, 'DOD_PROFILE_CONFLICTS_WITH_LIVE_E2E');

  // 2. Missing auditable not_applicable reasons rejected with 400
  const docsFix = await seedFixture(store, {
    roomId: 'room-docs',
    workOrderId: 'wo-docs',
    riskTier: 'L1',
    liveTrack: 'exempt',
    docsTestsOnly: true,
  });
  const missingReason = await handleRegisterGoalGate(makeReq(docsFix.roomId, docsFix.workOrderId, {
    headers: docsFix.ownerHeaders,
    body: { profile: 'merge_only', notApplicableReasons: { deployment: 'Docs only' } },
  }), docsFix.opts(10));
  assert.equal(missingReason.status, 400);

  // 3. Complete merge_only registration with verified exempt diff settles cleanly
  const okReg = await handleRegisterGoalGate(makeReq(docsFix.roomId, docsFix.workOrderId, {
    headers: docsFix.ownerHeaders,
    body: {
      profile: 'merge_only',
      notApplicableReasons: {
        deployment: 'Documentation and unit test files only; no production deploy artifact.',
        host_rollout: 'No adapter runtime files changed.',
        deployment_probe: 'Verified exempt docs/tests-only PR.',
        independent_scenario: 'No user-facing runtime change.',
      },
    },
  }), docsFix.opts(15));
  assert.equal(okReg.status, 200);
  assert.equal(okReg.jsonBody.evaluation.readyToSettle, true);
  assert.equal(okReg.jsonBody.evaluation.nodes.deployment.status, 'not_applicable');
  assert.equal(okReg.jsonBody.evaluation.nodes.host_rollout.status, 'not_applicable');

  const settled = await handleSettleGoalGate(makeReq(docsFix.roomId, docsFix.workOrderId, {
    headers: docsFix.ownerHeaders,
    body: { idempotencyKey: 'settle-merge-only-1' },
  }), docsFix.opts(20));
  assert.equal(settled.status, 200);
  assert.equal(settled.jsonBody.settled, true);
});

test('preserves pre-merge L3/Critic/CI safeguards, active-turn deferral, and explicit host restart authorization', async () => {
  const store = new MemoryStore();

  // 1. Unapproved L3 PR stays blocked even if merged record exists
  const l3Fix = await seedFixture(store, {
    roomId: 'room-l3',
    workOrderId: 'wo-l3',
    riskTier: 'L3',
    liveTrack: 'exempt',
    docsTestsOnly: true,
    approvedHeadSha: '',
    pendingHumanApproval: true,
  });
  const l3Eval = evaluateDeliveryGoalGate({
    workOrder: {
      ...(await store.getWorkOrder(l3Fix.roomId, l3Fix.workOrderId)),
      goalGate: {
        dod: {
          profile: 'merge_only',
          notApplicableReasons: {
            deployment: 'Docs only change.',
            host_rollout: 'No host change.',
            deployment_probe: 'Docs only change.',
            independent_scenario: 'Docs only change.',
          },
        },
      },
    },
    recommendedVersions: RECOMMENDED,
    nowMs: BASE_TIME + 10_000,
  });
  assert.equal(l3Eval.nodes.ci_and_review.status, 'blocked');
  assert.ok(l3Eval.missingItems.some((m) => m.code === 'L3_HUMAN_APPROVAL_REQUIRED'));
  assert.equal(l3Eval.readyToSettle, false);

  // 2. Text-only receipt without confirmed merge NEVER passes merge node
  const unmerged = await seedFixture(store, {
    roomId: 'room-text',
    workOrderId: 'wo-text',
    merged: false,
  });
  await store.mutateWorkOrder(unmerged.roomId, unmerged.workOrderId, () => ({
    patch: { resultPreview: 'PR #131 merged, deployed to production-swa, and live verified!' },
  }));
  const textEval = evaluateDeliveryGoalGate({
    workOrder: await store.getWorkOrder(unmerged.roomId, unmerged.workOrderId),
    recommendedVersions: RECOMMENDED,
    nowMs: BASE_TIME + 10_000,
  });
  assert.equal(textEval.nodes.merge.status, 'pending');
  assert.equal(textEval.auditChain.mergeCommitSha, '');

  // 3. Active host turn & required shell restart authorization block host_rollout until idle + authorized
  const hrFix = await seedFixture(store, {
    roomId: 'room-hr',
    workOrderId: 'wo-hr',
    riskTier: 'L3',
    approvedHeadSha: PR_HEAD_SHA,
    humanApprovedAt: isoAt(-20),
    pendingHumanApproval: false,
    liveTrack: 'protocol_live',
  }, { dshBusy: true, dshShellVersion: '0.2.23' });

  assert.equal((await handleRegisterGoalGate(makeReq(hrFix.roomId, hrFix.workOrderId, {
    headers: hrFix.ownerHeaders,
    body: {
      profile: 'host_rollout',
      deploymentTarget: 'production-swa',
      hostRollout: {
        applicableAdapters: ['dsh'],
        notApplicableAdapters: { 'copilot-cli': 'DSH thin-shell only change; copilot-worker unchanged.' },
        requiresHostRestart: true,
        targetHostIds: { dsh: ['dsh-host-1'] },
      },
    },
  }), hrFix.opts(10))).status, 200);

  assert.equal((await handleRecordEvidence(makeReq(hrFix.roomId, hrFix.workOrderId, {
    headers: hrFix.releaseHeaders,
    body: {
      kind: 'deployment',
      receiptId: 'hr-dep-1',
      status: 'confirmed',
      environmentKind: 'authorized_live',
      deploymentTarget: 'production-swa',
      deployedCommitSha: MERGE_SHA,
      version: '1.0.2',
      manifestSha256: DEPLOY_MANIFEST_SHA256,
      deployedAt: isoAt(20),
    },
  }), hrFix.opts(25))).status, 200);

  // Manifest below RECOMMENDED_ADAPTER_VERSIONS rejected
  const lowVer = await handleRecordEvidence(makeReq(hrFix.roomId, hrFix.workOrderId, {
    headers: hrFix.releaseHeaders,
    body: {
      kind: 'host_manifest',
      receiptId: 'hr-man-low',
      adapterType: 'dsh',
      commitSha: MERGE_SHA,
      version: '0.2.98',
      sha256: DSH_MANIFEST_SHA256,
      publishedAt: isoAt(30),
    },
  }), hrFix.opts(35));
  assert.equal(lowVer.status, 409);
  assert.equal(lowVer.jsonBody.code, 'HOST_MANIFEST_VERSION_BELOW_RECOMMENDED');

  // Valid DSH manifest requiring minShellVersion bump
  const hrMan = await handleRecordEvidence(makeReq(hrFix.roomId, hrFix.workOrderId, {
    headers: hrFix.releaseHeaders,
    body: {
      kind: 'host_manifest',
      receiptId: 'hr-man-1',
      adapterType: 'dsh',
      commitSha: MERGE_SHA,
      version: '0.2.100',
      minShellVersion: '0.2.24',
      minShellVersionBump: true,
      requiresHostRestart: true,
      sha256: DSH_MANIFEST_SHA256,
      publishedAt: isoAt(30),
    },
  }), hrFix.opts(36));
  assert.equal(hrMan.status, 200);
  assert.equal(hrMan.jsonBody.evaluation.nodes.host_rollout.status, 'blocked');
  assert.equal(hrMan.jsonBody.evaluation.auditChain.hostSafeguards.activeTurnsBlocking, true);
  assert.equal(hrMan.jsonBody.evaluation.auditChain.hostSafeguards.hostRestartAuthRequired, true);
  assert.equal(hrMan.jsonBody.evaluation.auditChain.hostSafeguards.hostRestartAuthSatisfied, false);
  assert.ok(hrMan.jsonBody.evaluation.missingItems.some((m) => m.code === 'HOST_ACTIVE_TURN_DEFERRED_dsh'));
  assert.ok(hrMan.jsonBody.evaluation.missingItems.some((m) => m.code === 'HOST_ROLLOUT_AUTHORIZATION_REQUIRED_dsh'));

  // Host receipt while busy is rejected even when restartedHost is omitted
  const busyOmit = await handleRecordEvidence(makeReq(hrFix.roomId, hrFix.workOrderId, {
    headers: hrFix.dshHostHeaders,
    body: {
      kind: 'host_effective_receipt',
      receiptId: 'hr-rcpt-busy-omit',
      hostId: 'dsh-host-1',
      adapterType: 'dsh',
      deployedCommitSha: MERGE_SHA,
      runningVersion: '0.2.100',
      shellVersion: '0.2.24',
      manifestSha256: DSH_MANIFEST_SHA256,
      effectiveAt: isoAt(40),
    },
  }), hrFix.opts(42));
  assert.equal(busyOmit.status, 409);
  assert.equal(busyOmit.jsonBody.code, 'HOST_ACTIVE_TURN_DEFERRED');
  assert.equal(busyOmit.jsonBody.evaluation, undefined);

  // Once active turn finishes, receipt WITHOUT Owner authorization is STILL rejected even if restartedHost is omitted
  await store.upsertHost({
    hostId: 'dsh-host-1',
    adapterType: 'dsh',
    version: '0.2.99',
    shellVersion: '0.2.23',
    activeTurnsCount: 0,
    busy: false,
    lastSeenAt: isoAt(44),
  });
  const unauthRestart = await handleRecordEvidence(makeReq(hrFix.roomId, hrFix.workOrderId, {
    headers: hrFix.dshHostHeaders,
    body: {
      kind: 'host_effective_receipt',
      receiptId: 'hr-rcpt-unauth',
      hostId: 'dsh-host-1',
      adapterType: 'dsh',
      deployedCommitSha: MERGE_SHA,
      runningVersion: '0.2.100',
      shellVersion: '0.2.24',
      manifestSha256: DSH_MANIFEST_SHA256,
      effectiveAt: isoAt(45),
    },
  }), hrFix.opts(46));
  assert.equal(unauthRestart.status, 409);
  assert.equal(unauthRestart.jsonBody.code, 'HOST_RESTART_UNAUTHORIZED');

  // Owner grants explicit host_rollout_authorization bound to mergeCommitSha + targetVersion at t+50
  assert.equal((await handleRecordEvidence(makeReq(hrFix.roomId, hrFix.workOrderId, {
    headers: hrFix.ownerHeaders,
    body: {
      kind: 'host_rollout_authorization',
      receiptId: 'hr-auth-1',
      adapterType: 'dsh',
      mergeCommitSha: MERGE_SHA,
      targetVersion: '0.2.100',
      note: 'Owner approved DSH thin-shell upgrade after active turns drained.',
      approvedAt: isoAt(50),
    },
  }), hrFix.opts(52))).status, 200);

  // Retroactive receipt (effectiveAt before approvedAt) is rejected
  const retroactiveRcpt = await handleRecordEvidence(makeReq(hrFix.roomId, hrFix.workOrderId, {
    headers: hrFix.dshHostHeaders,
    body: {
      kind: 'host_effective_receipt',
      receiptId: 'hr-rcpt-retro',
      hostId: 'dsh-host-1',
      adapterType: 'dsh',
      deployedCommitSha: MERGE_SHA,
      runningVersion: '0.2.100',
      shellVersion: '0.2.24',
      manifestSha256: DSH_MANIFEST_SHA256,
      effectiveAt: isoAt(49),
    },
  }), hrFix.opts(53));
  assert.equal(retroactiveRcpt.status, 409);
  assert.equal(retroactiveRcpt.jsonBody.code, 'HOST_RESTART_UNAUTHORIZED');

  // Receipt still reporting old shellVersion < minShellVersion is rejected
  const oldShellRcpt = await handleRecordEvidence(makeReq(hrFix.roomId, hrFix.workOrderId, {
    headers: hrFix.dshHostHeaders,
    body: {
      kind: 'host_effective_receipt',
      receiptId: 'hr-rcpt-old-shell',
      hostId: 'dsh-host-1',
      adapterType: 'dsh',
      deployedCommitSha: MERGE_SHA,
      runningVersion: '0.2.100',
      shellVersion: '0.2.23',
      manifestSha256: DSH_MANIFEST_SHA256,
      effectiveAt: isoAt(54),
    },
  }), hrFix.opts(55));
  assert.equal(oldShellRcpt.status, 409);
  assert.equal(oldShellRcpt.jsonBody.code, 'HOST_SHELL_VERSION_BELOW_MINIMUM');

  // Now authenticated post-approval host receipt with upgraded shellVersion succeeds and converges DSH
  const okRestart = await handleRecordEvidence(makeReq(hrFix.roomId, hrFix.workOrderId, {
    headers: hrFix.dshHostHeaders,
    body: {
      kind: 'host_effective_receipt',
      receiptId: 'hr-rcpt-ok',
      hostId: 'dsh-host-1',
      adapterType: 'dsh',
      deployedCommitSha: MERGE_SHA,
      runningVersion: '0.2.100',
      shellVersion: '0.2.24',
      manifestSha256: DSH_MANIFEST_SHA256,
      restartedHost: true,
      effectiveAt: isoAt(55),
    },
  }), hrFix.opts(60));
  assert.equal(okRestart.status, 200);
  assert.equal(okRestart.jsonBody.evaluation, undefined);
  assert.equal(okRestart.jsonBody.receipt.adapterConverged, true);
  const hrOwnerRead = await handleGetGoalGate(makeReq(hrFix.roomId, hrFix.workOrderId, { headers: hrFix.ownerHeaders }), hrFix.opts(61));
  assert.equal(hrOwnerRead.jsonBody.evaluation.nodes.host_rollout.status, 'passed');
  assert.equal(hrOwnerRead.jsonBody.evaluation.auditChain.hostVersions['copilot-cli'].applicable, false);
  assert.match(hrOwnerRead.jsonBody.evaluation.auditChain.hostVersions['copilot-cli'].notApplicableReason, /DSH thin-shell only/);

  // Later heartbeat drift back to old version after effectiveAt blocks host_rollout again
  const savedOrder = await store.getWorkOrder(hrFix.roomId, hrFix.workOrderId);
  const driftEval = evaluateDeliveryGoalGate({
    workOrder: savedOrder,
    hosts: [{
      hostId: 'dsh-host-1',
      adapterType: 'dsh',
      version: '0.2.99',
      shellVersion: '0.2.24',
      activeTurnsCount: 0,
      busy: false,
      lastSeenAt: isoAt(70),
    }],
    agentNodes: await store.listAgentNodes(),
    recommendedVersions: RECOMMENDED,
    nowMs: BASE_TIME + 75_000,
  });
  assert.equal(driftEval.nodes.host_rollout.status, 'pending');
  assert.ok(driftEval.missingItems.some((m) => m.code === 'HOST_VERSION_DRIFT_dsh'));
});

test('enforces authentication and role boundaries across every endpoint', async () => {
  const store = new MemoryStore();
  const f = await seedFixture(store);
  const { roomId, workOrderId } = f;

  // Unauthenticated -> 401; non-owner -> 403
  assert.equal((await handleGetGoalGate(makeReq(roomId, workOrderId), f.opts(1))).status, 401);
  assert.equal((await handleGetGoalGate(makeReq(roomId, workOrderId, { headers: f.readerHeaders }), f.opts(1))).status, 403);
  assert.equal((await handleRegisterGoalGate(makeReq(roomId, workOrderId, { headers: f.readerHeaders, body: { profile: 'merge_only' } }), f.opts(1))).status, 403);
  assert.equal((await handleSettleGoalGate(makeReq(roomId, workOrderId, { headers: f.readerHeaders }), f.opts(1))).status, 403);
  assert.equal((await handleRegisterScenario(makeReq(roomId, workOrderId, { headers: f.readerHeaders, body: baseScenarioBody() }), f.opts(1))).status, 403);

  // Host token cannot post deployment evidence or host_rollout_authorization
  assert.equal((await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.dshHostHeaders,
    body: { kind: 'deployment', receiptId: 'x1' },
  }), f.opts(1))).status, 403);
  assert.equal((await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: { kind: 'host_rollout_authorization', receiptId: 'x2' },
  }), f.opts(1))).status, 401);

  // Register DoD + DSH manifest, then verify host_effective_receipt rejects wrong host credential and disabled host
  assert.equal((await handleRegisterGoalGate(makeReq(roomId, workOrderId, {
    headers: f.ownerHeaders,
    body: { profile: 'host_rollout', deploymentTarget: 'production-swa' },
  }), f.opts(5))).status, 200);
  assert.equal((await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'host_manifest',
      receiptId: 'auth-man-dsh',
      adapterType: 'dsh',
      commitSha: MERGE_SHA,
      version: '0.2.100',
      sha256: DSH_MANIFEST_SHA256,
      publishedAt: isoAt(6),
    },
  }), f.opts(7))).status, 200);

  // Copilot host cannot forge a receipt for dsh-host-1
  const spoofedHost = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.copilotHostHeaders,
    body: {
      kind: 'host_effective_receipt',
      receiptId: 'spoof-1',
      hostId: 'dsh-host-1',
      adapterType: 'dsh',
      deployedCommitSha: MERGE_SHA,
      runningVersion: '0.2.100',
      manifestSha256: DSH_MANIFEST_SHA256,
      effectiveAt: isoAt(8),
    },
  }), f.opts(10));
  assert.equal(spoofedHost.status, 403);
  assert.equal(spoofedHost.jsonBody.code, 'HOST_ID_MISMATCH');

  // Disabled host agentNode is rejected
  await store.saveAgentNode({ agentId: 'dsh-host-1', displayName: 'DSH Host', adapterType: 'dsh', enabled: false, allowedMembers: ['owner'] });
  const disabledHost = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.dshHostHeaders,
    body: {
      kind: 'host_effective_receipt',
      receiptId: 'disabled-1',
      hostId: 'dsh-host-1',
      adapterType: 'dsh',
      deployedCommitSha: MERGE_SHA,
      runningVersion: '0.2.100',
      manifestSha256: DSH_MANIFEST_SHA256,
      effectiveAt: isoAt(9),
    },
  }), f.opts(11));
  assert.equal(disabledHost.status, 403);
});

test('Store Parity: MemoryStore, AzureStorageStore(CAS), and AzureStorageStore(non-CAS) persist identical Goal Gate chains and handle concurrent CAS conflicts', async () => {
  const factories = [
    { name: 'MemoryStore', create: () => new MemoryStore() },
    { name: 'AzureStorageStore(CAS)', create: () => createAzureStore({ hostsSupportsCas: true }) },
    { name: 'AzureStorageStore(non-CAS)', create: () => createAzureStore({ hostsSupportsCas: false }) },
  ];

  const snapshots = [];
  for (const factory of factories) {
    const store = factory.create();
    const f = await seedFixture(store, { liveTrack: 'api_live' });
    const { roomId, workOrderId } = f;

    assert.equal((await handleRegisterGoalGate(makeReq(roomId, workOrderId, {
      headers: f.ownerHeaders,
      body: {
        profile: 'host_rollout',
        deploymentTarget: 'production-swa',
        hostRollout: {
          applicableAdapters: ['dsh', 'copilot-cli'],
          requiredVersions: { dsh: '0.2.100', 'copilot-cli': '0.2.104' },
          targetHostIds: { dsh: ['dsh-host-1'], 'copilot-cli': ['copilot-host-1'] },
        },
      },
    }), f.opts(10))).status, 200, factory.name);

    const scn = (await handleRegisterScenario(makeReq(roomId, workOrderId, {
      headers: f.acceptorHeaders,
      body: baseScenarioBody(),
    }), f.opts(15))).jsonBody.scenario;

    assert.equal((await handleRecordEvidence(makeReq(roomId, workOrderId, {
      headers: f.releaseHeaders,
      body: {
        kind: 'deployment',
        receiptId: 'parity-dep-1',
        status: 'confirmed',
        environmentKind: 'authorized_live',
        deploymentTarget: 'production-swa',
        deployedCommitSha: MERGE_SHA,
        version: '1.0.2',
        manifestSha256: DEPLOY_MANIFEST_SHA256,
        deployedAt: isoAt(20),
      },
    }), f.opts(25))).status, 200, factory.name);

    // Run DSH & Copilot manifest writes concurrently to exercise CAS retries on AzureStorageStore
    const [dshM, copM] = await Promise.all([
      handleRecordEvidence(makeReq(roomId, workOrderId, {
        headers: f.releaseHeaders,
        body: {
          kind: 'host_manifest',
          receiptId: 'parity-man-dsh',
          adapterType: 'dsh',
          commitSha: MERGE_SHA,
          version: '0.2.100',
          sha256: DSH_MANIFEST_SHA256,
          publishedAt: isoAt(30),
        },
      }), f.opts(35)),
      handleRecordEvidence(makeReq(roomId, workOrderId, {
        headers: f.releaseHeaders,
        body: {
          kind: 'host_manifest',
          receiptId: 'parity-man-copilot',
          adapterType: 'copilot-cli',
          commitSha: MERGE_SHA,
          version: '0.2.104',
          sha256: COPILOT_MANIFEST_SHA256,
          publishedAt: isoAt(30),
        },
      }), f.opts(35)),
    ]);
    assert.equal(dshM.status, 200, factory.name);
    assert.equal(copM.status, 200, factory.name);

    // Concurrent host effective receipts from both adapters
    const [dshR, copR] = await Promise.all([
      handleRecordEvidence(makeReq(roomId, workOrderId, {
        headers: f.dshHostHeaders,
        body: {
          kind: 'host_effective_receipt',
          receiptId: 'parity-rcpt-dsh',
          hostId: 'dsh-host-1',
          adapterType: 'dsh',
          deployedCommitSha: MERGE_SHA,
          runningVersion: '0.2.100',
          manifestSha256: DSH_MANIFEST_SHA256,
          effectiveAt: isoAt(40),
        },
      }), f.opts(45)),
      handleRecordEvidence(makeReq(roomId, workOrderId, {
        headers: f.copilotHostHeaders,
        body: {
          kind: 'host_effective_receipt',
          receiptId: 'parity-rcpt-copilot',
          hostId: 'copilot-host-1',
          adapterType: 'copilot-cli',
          deployedCommitSha: MERGE_SHA,
          runningVersion: '0.2.104',
          manifestSha256: COPILOT_MANIFEST_SHA256,
          effectiveAt: isoAt(40),
        },
      }), f.opts(45)),
    ]);
    assert.equal(dshR.status, 200, factory.name);
    assert.equal(copR.status, 200, factory.name);

    assert.equal((await handleRecordEvidence(makeReq(roomId, workOrderId, {
      headers: f.releaseHeaders,
      body: {
        kind: 'deployment_probe',
        receiptId: 'parity-probe-1',
        environmentKind: 'authorized_live',
        deployedCommitSha: MERGE_SHA,
        deploymentTarget: 'production-swa',
        probeTrack: 'api_live',
        liveVerified: true,
        probeEvidence: 'live API probe passed',
        checkedAt: isoAt(50),
      },
    }), f.opts(55))).status, 200, factory.name);

    assert.equal((await handleRecordEvidence(makeReq(roomId, workOrderId, {
      headers: f.acceptorHeaders,
      body: {
        kind: 'independent_scenario',
        receiptId: 'parity-scn-1',
        environmentKind: 'authorized_live',
        scenarioId: scn.scenarioId,
        scenarioVersion: scn.version,
        scenarioDigest: scn.digest,
        deployedCommitSha: MERGE_SHA,
        deploymentTarget: 'production-swa',
        observedHostVersions: { dsh: '0.2.100', 'copilot-cli': '0.2.104' },
        passed: true,
        expectationResults: [
          { id: 'exp_manifest_match', passed: true },
          { id: 'exp_user_reply', passed: true },
        ],
        executedAt: isoAt(60),
      },
    }), f.opts(65))).status, 200, factory.name);

    // Concurrent settlement attempts with distinct keys: exactly ONE succeeds, the other gets 409
    const [s1, s2] = await Promise.all([
      handleSettleGoalGate(makeReq(roomId, workOrderId, {
        headers: f.ownerHeaders,
        body: { idempotencyKey: 'parity-settle-a' },
      }), f.opts(70)),
      handleSettleGoalGate(makeReq(roomId, workOrderId, {
        headers: f.ownerHeaders,
        body: { idempotencyKey: 'parity-settle-b' },
      }), f.opts(70)),
    ]);
    assert.deepEqual([s1.status, s2.status].sort(), [200, 409], factory.name);

    // Readback from store confirms persisted settled state + releaseStatus parity
    const readback = await handleGetGoalGate(makeReq(roomId, workOrderId, { headers: f.ownerHeaders }), f.opts(75));
    assert.equal(readback.status, 200, factory.name);
    assert.equal(readback.jsonBody.evaluation.settled, true, factory.name);
    const saved = await store.getWorkOrder(roomId, workOrderId);
    assert.equal(saved.goalGate.settlement.status, 'settled', factory.name);
    assert.equal(projectLiveRelease(saved.releaseStatus).stage, 'live_verified', factory.name);
    assert.equal(saved.releaseStatus.hostUpdated.status, 'confirmed', factory.name);

    const { settlementId: _id, settlementDigest: _dig, ...stableSettlement } = readback.jsonBody.evaluation.auditChain.settlement;
    snapshots.push({
      overallStatus: readback.jsonBody.evaluation.overallStatus,
      settled: readback.jsonBody.evaluation.settled,
      nodeStatuses: Object.fromEntries(Object.entries(readback.jsonBody.evaluation.nodes).map(([k, v]) => [k, v.status])),
      auditChain: { ...readback.jsonBody.evaluation.auditChain, settlement: stableSettlement },
    });
  }

  assert.deepEqual(snapshots[1], snapshots[0]);
  assert.deepEqual(snapshots[2], snapshots[0]);
});

test('Critic regressions: host scope isolation, non-evicting receiptIndex, reworked append delivery, latest Critic verdict, shared protocol_live snapshot, merge_only scenario SHA, and extended implementers', async () => {
  const store = new MemoryStore();
  const f = await seedFixture(store, { liveTrack: 'protocol_live' });
  const { roomId, workOrderId } = f;

  assert.equal((await handleRegisterGoalGate(makeReq(roomId, workOrderId, {
    headers: f.ownerHeaders,
    body: {
      profile: 'host_rollout',
      deploymentTarget: 'production-swa',
      hostRollout: {
        applicableAdapters: ['dsh'],
        notApplicableAdapters: { 'copilot-cli': 'DSH only rollout test.' },
        targetHostIds: { dsh: ['dsh-host-1'] },
      },
    },
  }), f.opts(10))).status, 200);

  assert.equal((await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'deployment',
      receiptId: 'dep-orig',
      status: 'confirmed',
      environmentKind: 'authorized_live',
      deploymentTarget: 'production-swa',
      deployedCommitSha: MERGE_SHA,
      version: '1.0.2',
      manifestSha256: DEPLOY_MANIFEST_SHA256,
      deployedAt: isoAt(15),
    },
  }), f.opts(16))).status, 200);

  assert.equal((await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'host_manifest',
      receiptId: 'man-dsh-scope',
      adapterType: 'dsh',
      commitSha: MERGE_SHA,
      version: '0.2.100',
      sha256: DSH_MANIFEST_SHA256,
      publishedAt: isoAt(18),
    },
  }), f.opts(19))).status, 200);

  // P1 #1: Non-target/unregistered env-only rogue-host cannot mutate Goal Gate, leak evaluation, or evict receiptIndex
  const rogueHeaders = { 'x-hub-host-id': 'rogue-host', 'x-hub-host-token': 'rogue-token' };
  const rogueRes = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: rogueHeaders,
    body: {
      kind: 'host_effective_receipt',
      receiptId: 'rogue-rcpt-1',
      hostId: 'rogue-host',
      adapterType: 'dsh',
      deployedCommitSha: MERGE_SHA,
      runningVersion: '0.2.100',
      manifestSha256: DSH_MANIFEST_SHA256,
      effectiveAt: isoAt(20),
    },
  }), f.opts(21));
  assert.equal(rogueRes.status, 403);
  assert.equal(rogueRes.jsonBody.code, 'HOST_NOT_IN_ROLLOUT_SCOPE');
  assert.equal(rogueRes.jsonBody.evaluation, undefined);

  // Even a registered copilot-host-1 outside targetHostIds is rejected without mutating receiptIndex or history
  const outOfScope = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.copilotHostHeaders,
    body: {
      kind: 'host_effective_receipt',
      receiptId: 'out-of-scope-1',
      hostId: 'copilot-host-1',
      adapterType: 'copilot-cli',
      deployedCommitSha: MERGE_SHA,
      runningVersion: '0.2.104',
      manifestSha256: COPILOT_MANIFEST_SHA256,
      effectiveAt: isoAt(20),
    },
  }), f.opts(21));
  assert.equal(outOfScope.status, 403);
  assert.equal(outOfScope.jsonBody.evaluation, undefined);

  // Replaying dep-orig with altered payload is STILL rejected (never evicted)
  const replayDep = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'deployment',
      receiptId: 'dep-orig',
      status: 'confirmed',
      environmentKind: 'authorized_live',
      deploymentTarget: 'production-swa',
      deployedCommitSha: MERGE_SHA,
      version: '9.9.9',
      manifestSha256: DEPLOY_MANIFEST_SHA256,
      deployedAt: isoAt(15),
    },
  }), f.opts(22));
  assert.equal(replayDep.status, 409);
  assert.equal(replayDep.jsonBody.code, 'REPLAYED_EVIDENCE_ID');

  // P1 #5: protocol_live requires probeHostId+probeRunId on liveVerified=true AND survives shared-slot overwrite
  const unrefProbe = await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'deployment_probe',
      receiptId: 'probe-unref-1',
      environmentKind: 'authorized_live',
      deployedCommitSha: MERGE_SHA,
      deploymentTarget: 'production-swa',
      probeTrack: 'protocol_live',
      liveVerified: true,
      probeEvidence: 'self-reported without server probe slot',
      checkedAt: isoAt(25),
    },
  }), f.opts(26));
  assert.equal(unrefProbe.status, 400);
  assert.equal(unrefProbe.jsonBody.code, 'PROTOCOL_PROBE_REF_REQUIRED');

  await store.saveProtocolProbe('dsh-host-1', undefined, {
    runId: 'probe-wo1',
    track: 'protocol_live',
    dryRun: true,
    targetDeploymentCommit: MERGE_SHA,
    hostId: 'dsh-host-1',
    adapterType: 'dsh',
    adapterVersion: '0.2.100',
    status: 'passed',
    receivedAt: isoAt(24),
  });
  assert.equal((await handleRecordEvidence(makeReq(roomId, workOrderId, {
    headers: f.releaseHeaders,
    body: {
      kind: 'deployment_probe',
      receiptId: 'probe-snap-1',
      environmentKind: 'authorized_live',
      deployedCommitSha: MERGE_SHA,
      deploymentTarget: 'production-swa',
      probeTrack: 'protocol_live',
      probeHostId: 'dsh-host-1',
      probeRunId: 'probe-wo1',
      liveVerified: true,
      probeEvidence: 'server-verified protocol_live loopback',
      checkedAt: isoAt(26),
    },
  }), f.opts(27))).status, 200);

  // Overwrite shared host probe slot with another PR's probe -> wo-1 remains passed via immutable snapshot
  const priorSlot = await store.getProtocolProbe('dsh-host-1');
  await store.saveProtocolProbe('dsh-host-1', priorSlot.etag, {
    runId: 'probe-wo2',
    track: 'protocol_live',
    dryRun: true,
    targetDeploymentCommit: OLD_MERGE_SHA,
    hostId: 'dsh-host-1',
    adapterType: 'dsh',
    adapterVersion: '0.2.100',
    status: 'passed',
    receivedAt: isoAt(28),
  });
  const afterOverwrite = await handleGetGoalGate(makeReq(roomId, workOrderId, { headers: f.ownerHeaders }), f.opts(29));
  assert.equal(afterOverwrite.jsonBody.evaluation.nodes.deployment_probe.status, 'passed');

  // P1 #3: Reworked work order with round-1 top-level deliveryEvidence (SHA1) and append deliveryEvidence (SHA2) passes ci_and_review
  const sha2 = '3'.repeat(40);
  const reworked = buildVerifiedMergedWorkOrder({
    roomId: 'room-rw',
    workOrderId: 'wo-rw',
    prHeadSha: sha2,
    liveTrack: 'exempt',
    docsTestsOnly: true,
  });
  reworked.deliveryEvidence = { ...reworked.deliveryEvidence, headSha: PR_HEAD_SHA };
  reworked.appends = [{
    appendId: 'app-rework-1',
    status: 'completed',
    targetHostId: 'rework-host',
    execSessionId: 'rework-exec-session',
    deliveryEvidence: { ...reworked.verificationPrecheck.prReady, headSha: sha2 },
  }];
  reworked.verificationPrecheck.deliveryKey = '1:1';
  const rwEval = evaluateDeliveryGoalGate({
    workOrder: {
      ...reworked,
      goalGate: {
        dod: {
          profile: 'merge_only',
          notApplicableReasons: {
            deployment: 'Docs/tests only.',
            host_rollout: 'No host change.',
            deployment_probe: 'Docs/tests only.',
            independent_scenario: 'Docs/tests only.',
          },
        },
      },
    },
    recommendedVersions: RECOMMENDED,
    nowMs: BASE_TIME + 30_000,
  });
  assert.equal(rwEval.nodes.ci_and_review.status, 'passed');
  assert.equal(rwEval.nodes.merge.status, 'passed');
  assert.equal(rwEval.readyToSettle, true);

  // P1 #4: Superseded verified Critic entry followed by a rejected Critic entry MUST NOT pass ci_and_review
  const rejectedLatest = buildVerifiedMergedWorkOrder({ roomId: 'room-rej', workOrderId: 'wo-rej' });
  rejectedLatest.verificationRunId = 'run-2';
  rejectedLatest.verificationHistory = [
    { verdict: 'verified', isolatedVerifier: true, stage1ShortCircuit: false, reviewedSha: PR_HEAD_SHA, verificationRunId: 'run-1', at: isoAt(-40) },
    { verdict: 'rejected', isolatedVerifier: true, stage1ShortCircuit: false, reviewedSha: PR_HEAD_SHA, verificationRunId: 'run-2', at: isoAt(-20) },
  ];
  const rejEval = evaluateDeliveryGoalGate({ workOrder: rejectedLatest, recommendedVersions: RECOMMENDED, nowMs: BASE_TIME + 30_000 });
  assert.equal(rejEval.nodes.ci_and_review.status, 'pending');
  assert.equal(rejEval.auditChain.premergeSafeguards.independentCriticPassed, false);
  assert.ok(rejEval.missingItems.some((m) => m.code === 'INDEPENDENT_CRITIC_REQUIRED'));

  // P2 #1 & #2: merge_only with requireScenario=true rejects mismatched deployedCommitSha AND excludes targetHostId/targets/appends implementers
  const mOnlyFix = await seedFixture(store, {
    roomId: 'room-mo-scn',
    workOrderId: 'wo-mo-scn',
    liveTrack: 'exempt',
    docsTestsOnly: true,
  });
  await store.mutateWorkOrder(mOnlyFix.roomId, mOnlyFix.workOrderId, (latest) => ({
    patch: {
      targetHostId: 'legacy-host',
      targets: [{ hostId: 'targets-host', sessionId: 'targets-sess' }],
      appends: [{
        appendId: 'app-1',
        status: 'completed',
        targetHostId: 'append-host',
        execSessionId: 'append-sess',
        deliveryEvidence: latest.deliveryEvidence,
      }],
      verificationPrecheck: { ...latest.verificationPrecheck, deliveryKey: '1:1' },
    },
  }));
  assert.equal((await handleRegisterGoalGate(makeReq(mOnlyFix.roomId, mOnlyFix.workOrderId, {
    headers: mOnlyFix.ownerHeaders,
    body: {
      profile: 'merge_only',
      requireScenario: true,
      notApplicableReasons: {
        deployment: 'Merge-only target.',
        host_rollout: 'No host change.',
        deployment_probe: 'Docs/tests only.',
      },
    },
  }), mOnlyFix.opts(10))).status, 200);

  for (const forbiddenRegistrar of ['legacy-host', 'targets-host', 'targets-sess', 'append-host', 'append-sess']) {
    const blocked = await handleRegisterScenario(makeReq(mOnlyFix.roomId, mOnlyFix.workOrderId, {
      headers: mOnlyFix.acceptorHeaders,
      body: baseScenarioBody({ targetProfile: 'merge_only', registeredBy: forbiddenRegistrar }),
    }), mOnlyFix.opts(12));
    assert.equal(blocked.status, 403, `expected ${forbiddenRegistrar} to be blocked as implementer`);
  }

  const moScn = (await handleRegisterScenario(makeReq(mOnlyFix.roomId, mOnlyFix.workOrderId, {
    headers: mOnlyFix.acceptorHeaders,
    body: baseScenarioBody({ targetProfile: 'merge_only' }),
  }), mOnlyFix.opts(14))).jsonBody.scenario;

  const wrongMergeSha = await handleRecordEvidence(makeReq(mOnlyFix.roomId, mOnlyFix.workOrderId, {
    headers: mOnlyFix.acceptorHeaders,
    body: {
      kind: 'independent_scenario',
      receiptId: 'mo-bad-sha',
      environmentKind: 'authorized_live',
      scenarioId: moScn.scenarioId,
      scenarioVersion: moScn.version,
      scenarioDigest: moScn.digest,
      deployedCommitSha: OLD_MERGE_SHA,
      passed: true,
      expectationResults: [
        { id: 'exp_manifest_match', passed: true },
        { id: 'exp_user_reply', passed: true },
      ],
      executedAt: isoAt(18),
    },
  }), mOnlyFix.opts(20));
  assert.equal(wrongMergeSha.status, 409);
  assert.equal(wrongMergeSha.jsonBody.code, 'EVIDENCE_SHA_MISMATCH');
});
