'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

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
  fitHostRecordToBudget,
  MAX_HOST_PAYLOAD_CHARS,
} = require('../src/lib/store');
const { mergeAgentWithHeartbeat, RECOMMENDED_ADAPTER_VERSIONS } = require('../src/functions/hosts');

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
    async *listEntities({ queryOptions } = {}) {
      const filter = String(queryOptions?.filter || '');
      const pkMatch = /PartitionKey eq '([^']+)'/.exec(filter);
      const memberMatch = /memberId eq '([^']+)'/.exec(filter);
      for (const row of [...rows.values()]) {
        if (pkMatch && row.partitionKey !== pkMatch[1]) continue;
        if (memberMatch && row.memberId !== memberMatch[1]) continue;
        yield structuredClone(row);
      }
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
  store.hostsTable = createMockTableClient({ supportsCas: hostsSupportsCas }).table;
  store.sessionsTable = createMockTableClient({ supportsCas: true }).table;
  store.messagesTable = createMockTableClient({ supportsCas: true }).table;
  store.blobContainer = createMockBlobContainer();
  return store;
}

const STORE_FACTORIES = [
  { name: 'MemoryStore', create: () => new MemoryStore() },
  { name: 'AzureStorageStore(CAS)', create: () => createAzureStore({ hostsSupportsCas: true }) },
  { name: 'AzureStorageStore(non-CAS)', create: () => createAzureStore({ hostsSupportsCas: false }) },
];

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
      version: RECOMMENDED_ADAPTER_VERSIONS['copilot-cli'],
      machine: 'win-box',
      startedAt: '2026-12-14T10:00:00.000Z',
      models: ['gpt-5.4', 'claude-sonnet-4.6'],
      workspaces: ['ws-main'],
      capabilities: {
        unifiedPremerge: true,
        unifiedPremergeContractVersion: 1,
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
      assert.equal(record.version, RECOMMENDED_ADAPTER_VERSIONS['copilot-cli']);
      assert.deepEqual(record.capabilities, {
        unifiedPremerge: true,
        unifiedPremergeContractVersion: 1,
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
      verificationStrategy: 'hub_unified_premerge',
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
    assert.equal(created.verificationStrategy, 'hub_unified_premerge');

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
    assert.equal(fetched.verificationStrategy, 'hub_unified_premerge');
    assert.equal(fetched.verificationStatus, 'verified');
    assert.equal(fetched.verificationEvidence, 'PR #166 CI green');
    assert.deepEqual(fetched.acceptanceCriteria, ['Store parity passes', 'No field loss']);
    assert.deepEqual(fetched.targetHostIds, ['parity-host-1']);
    assert.equal(fetched.nodes['parity-host-1'].status, 'completed');
    assert.equal(fetched.configSnapshot.projectRepo.repo, 'cloga/web-agent-hub');
    assert.equal(fetched.appends.length, 1);
    assert.equal(fetched.appends[0].appendId, 'app_1');
  });
}
