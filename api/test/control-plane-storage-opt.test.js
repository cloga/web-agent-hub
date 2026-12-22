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

const { sha256Hex } = require('../src/lib/auth');
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { handleHostHeartbeat, flushHeartbeatOrchestrationSweeps } = require('../src/functions/hosts');
const sessionsModule = require('../src/functions/sessions');

async function registerHost(store, hostId, token) {
  await store.saveAgentNode({
    agentId: hostId,
    displayName: hostId,
    adapterType: 'copilot-cli',
    allowedMembers: ['owner'],
    tokenHash: `sha256:${sha256Hex(token)}`,
  });
}

function makeHeartbeatRequest(hostId, token, body = {}) {
  return {
    headers: new Headers({
      'x-hub-host-id': hostId,
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    }),
    async json() {
      return {
        adapterType: 'copilot-cli',
        status: 'online',
        busy: false,
        activeTurnsCount: 0,
        queuedTurnsCount: 0,
        turnInventoryComplete: true,
        ...body,
      };
    },
  };
}

test('concurrent host heartbeats coalesce room batch sweeps to a single in-flight run', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));

  await registerHost(store, 'host-a', 'tok-a');
  await registerHost(store, 'host-b', 'tok-b');

  let calls = 0;
  let releaseFirst;
  const firstEntered = new Promise((resolve) => {
    t.mock.method(sessionsModule, 'runRoomBatchSweepTick', async () => {
      calls += 1;
      if (calls === 1) {
        resolve();
        await new Promise((r) => { releaseFirst = r; });
      }
      return { verificationBaseRetryPending: false };
    });
  });

  const r1 = await handleHostHeartbeat(makeHeartbeatRequest('host-a', 'tok-a'));
  assert.equal(r1.status, 200);
  await firstEntered;

  // Second concurrent heartbeat while first sweep is still in-flight must coalesce instead of starting a parallel sweep.
  const r2 = await handleHostHeartbeat(makeHeartbeatRequest('host-b', 'tok-b'));
  assert.equal(r2.status, 200);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(calls, 1);

  releaseFirst();
  await flushHeartbeatOrchestrationSweeps(store);

  // Subsequent heartbeat after first sweep finishes runs normally.
  const r3 = await handleHostHeartbeat(makeHeartbeatRequest('host-a', 'tok-a'));
  assert.equal(r3.status, 200);
  await flushHeartbeatOrchestrationSweeps(store);
  assert.equal(calls, 2);
});

test('heartbeat liveness returns 200 OK within bounded timeout when anomaly contradiction persistence stalls', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));

  await registerHost(store, 'host-degraded', 'tok-deg');

  let recordAnomalyCalls = 0;
  let stallTimer = null;
  let releaseStall;
  t.mock.method(store, 'recordAnomaly', async () => {
    recordAnomalyCalls += 1;
    await new Promise((resolve) => {
      releaseStall = resolve;
      stallTimer = setTimeout(resolve, 1500);
    });
  });
  t.after(() => {
    if (stallTimer) clearTimeout(stallTimer);
    if (releaseStall) releaseStall();
  });

  const startedAt = Date.now();
  const res = await handleHostHeartbeat(makeHeartbeatRequest('host-degraded', 'tok-deg', {
    workspaceTree: [{
      workspaceId: 'ws-1',
      title: 'repo',
      path: 'C:\\repo',
      git: {
        repo: 'acme/repo',
        remoteHost: 'github.com',
        pushTransport: 'https',
        pushHealth: 'blocked',
        pushHealthReason: 'gh not authenticated',
      },
      sessions: [],
    }],
    controlPlane: {
      canCreatePr: true,
      ghPrOwners: ['acme'],
      toolchains: { gh: 'auth:acme' },
    },
  }));
  const elapsedMs = Date.now() - startedAt;
  assert.equal(recordAnomalyCalls, 1);
  assert.equal(res.status, 200);
  assert.equal(res.jsonBody.ok, true);
  assert.ok(elapsedMs < 3000, `expected bounded heartbeat timeout, took ${elapsedMs}ms`);
  if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
  if (releaseStall) releaseStall();
  await flushHeartbeatOrchestrationSweeps(store);
});

test('AzureStorageStore.listGamesForMember pushes memberId filter, skips mismatched gameType blobs, and matches MemoryStore parity', async () => {
  const games = [
    { gameId: 'g1', memberId: 'alice', gameType: 'werewolf', createdAt: '2026-12-01T00:00:00Z', blob: true },
    { gameId: 'g2', memberId: 'alice', gameType: 'undercover', createdAt: '2026-12-03T00:00:00Z', blob: true },
    { gameId: 'g3', memberId: 'alice', gameType: 'werewolf', createdAt: '2026-12-02T00:00:00Z', blob: true },
    { gameId: 'g4', memberId: 'bob', gameType: 'werewolf', createdAt: '2026-12-04T00:00:00Z', blob: true },
  ];

  const mem = new MemoryStore();
  for (const g of games) await mem.saveGame(g);

  const seenFilters = [];
  const downloadedBlobs = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const azure = Object.create(AzureStorageStore.prototype);
  azure._ensureInit = async () => {};
  azure.sessionsTable = {
    async *listEntities({ queryOptions } = {}) {
      seenFilters.push(queryOptions?.filter || '');
      for (const g of games) {
        if (queryOptions?.filter?.includes("memberId eq 'alice'") && g.memberId !== 'alice') continue;
        yield {
          partitionKey: 'game',
          rowKey: g.gameId,
          memberId: g.memberId,
          gameType: g.gameType,
          payloadBlobKey: `games/${g.gameId}.json`,
        };
      }
    },
  };
  azure.blobContainer = {
    getBlockBlobClient(key) {
      return {
        async downloadToBuffer() {
          downloadedBlobs.push(key);
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          inFlight -= 1;
          const id = key.replace(/^games\/|\.json$/g, '');
          return Buffer.from(JSON.stringify(games.find((g) => g.gameId === id)), 'utf8');
        },
      };
    },
  };

  const [azureRes, memRes] = await Promise.all([
    azure.listGamesForMember('alice', { gameType: 'werewolf', limit: 10 }),
    mem.listGamesForMember('alice', { gameType: 'werewolf', limit: 10 }),
  ]);

  assert.equal(seenFilters[0], "PartitionKey eq 'game' and memberId eq 'alice'");
  assert.deepEqual(downloadedBlobs.sort(), ['games/g1.json', 'games/g3.json']);
  assert.ok(maxInFlight >= 2, `expected concurrent blob reads, saw maxInFlight=${maxInFlight}`);
  assert.deepEqual(azureRes.map((g) => g.gameId), memRes.map((g) => g.gameId));
  assert.deepEqual(azureRes.map((g) => g.gameId), ['g3', 'g1']);
});

test('AzureStorageStore.listPendingTurns decodes blob-backed turns concurrently and matches MemoryStore parity', async () => {
  const now = Date.parse('2026-12-22T00:00:00Z');
  const future = '2026-12-22T01:00:00Z';
  const past = '2026-12-21T23:00:00Z';

  const rows = [
    { rowKey: 't1', etag: 'e1', expiresAt: future, payloadBlobKey: 'pending/t1.json', createdAt: '2026-12-22T00:00:01Z' },
    { rowKey: 't2', etag: 'e2', expiresAt: future, payloadBlobKey: 'pending/t2.json', createdAt: '2026-12-22T00:00:02Z' },
    { rowKey: 't3', etag: 'e3', expiresAt: past, payloadBlobKey: 'pending/t3.json', createdAt: '2026-12-22T00:00:00Z' },
    { rowKey: 't4', etag: 'e4', expiresAt: future, ackedAt: '2026-12-22T00:00:03Z', payloadBlobKey: 'pending/t4.json' },
  ];
  const deleted = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const azure = Object.create(AzureStorageStore.prototype);
  azure._ensureInit = async () => {};
  azure.messagesTable = {
    async *listEntities() {
      for (const row of rows) yield row;
    },
    async deleteEntity(_pk, rk) {
      deleted.push(rk);
    },
  };
  azure._downloadJsonBlob = async (blobKey) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 15));
    inFlight -= 1;
    const id = blobKey.replace(/^pending\/|\.json$/g, '');
    const row = rows.find((r) => r.rowKey === id);
    return Buffer.from(JSON.stringify({ turnId: id, createdAt: row.createdAt, expiresAt: row.expiresAt }), 'utf8');
  };

  const turns = await azure.listPendingTurns('host-1', { now, limit: 10 });
  assert.deepEqual(turns.map((t) => t.turnId), ['t1', 't2']);
  assert.deepEqual(deleted, ['t3']);
  assert.ok(maxInFlight >= 2, `expected concurrent pending turn blob reads, saw maxInFlight=${maxInFlight}`);
});
