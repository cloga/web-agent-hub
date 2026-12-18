'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Module = require('node:module');
const { performance } = require('node:perf_hooks');
const { gzipSync, gunzipSync } = require('node:zlib');
const { indexedTable } = require('./helpers/indexed-table');

const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === '@azure/functions') {
    return { app: { http() {} } };
  }
  return origLoad.apply(this, arguments);
};

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.HUB_ALLOW_MEMORY_STORE = '1';
process.env.HUB_SESSION_SECRET = process.env.HUB_SESSION_SECRET || 'test-ledger-perf-secret-157';
process.env.HUB_MEMBERS_JSON = JSON.stringify([
  { memberId: 'owner_157', role: 'owner', displayName: 'Owner', username: 'owner_157' },
  { memberId: 'member_a_157', role: 'member', displayName: 'Member A', username: 'member_a_157' },
  { memberId: 'member_b_157', role: 'member', displayName: 'Member B', username: 'member_b_157' },
  { memberId: 'owner_bulk_157', role: 'owner', displayName: 'Owner Bulk', username: 'owner_bulk_157' },
]);

const {
  MemoryStore,
  AzureStorageStore,
  resetStoreForTest,
} = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const cookieFor = (memberId) => buildSessionCookie(signSessionToken(memberId)).split(';')[0];
const { AzureLedgerPageCache } = require('../src/lib/ledgerSnapshotCache');
const { buildWorkOrderListSummary } = require('../src/lib/storeShared');
const { projectWorkOrderInbox } = require('../src/lib/workOrderInbox');
const { loadProactiveScope } = require('../src/lib/superMasterProactive');
const {
  handleSuperMasterWorkOrders,
  handleSuperMasterWorkOrdersBulkResolve,
} = require('../src/functions/superMaster');

function makeReq({ method = 'GET', url = 'http://localhost/api/super-master/work-orders', headers = {}, body = null } = {}) {
  const normalized = {};
  for (const [k, v] of Object.entries(headers)) normalized[k.toLowerCase()] = v;
  return {
    method,
    url,
    headers: { get: (name) => normalized[String(name).toLowerCase()] || null },
    async json() { return body; },
  };
}

function createMockAzureStore({ tableScanDelayMs = 0, blobReadDelayMs = 0, ledgerViewTable } = {}) {
  const metrics = {
    tableScans: 0,
    pointReads: 0,
    orderQueries: [],
    blobUploads: 0,
    blobDownloads: 0,
    viewBytes: 0,
  };
  const makeTable = () => {
    const { table } = indexedTable({ emptyPage: true });
    const get = table.getEntity;
    table.getEntity = (...args) => { metrics.pointReads++; return get(...args); };
    const list = table.listEntities;
    table.listEntities = (options) => {
      metrics.tableScans++;
      const filter = options?.queryOptions?.filter || '';
      if (filter.startsWith("PartitionKey eq 'wo_")) metrics.orderQueries.push(filter);
      if (!tableScanDelayMs) return list(options);
      const iterate = async function* (iterator) {
        await new Promise((r) => setTimeout(r, tableScanDelayMs));
        yield* iterator;
      };
      return Object.assign(iterate(list(options)), {
        byPage: (pageOptions) => iterate(list(options).byPage(pageOptions)),
      });
    };
    return table;
  };
  let version = 0;
  const blobs = new Map();
  const backing = {
    hostsTable: makeTable(), sessionsTable: makeTable(), messagesTable: makeTable(), authTable: makeTable(),
  };
  backing.blobContainer = {
    async createIfNotExists() {},
    getBlockBlobClient(blobKey) {
      return {
        async uploadData(buf) {
          if (blobKey.startsWith('work-orders/')) metrics.blobUploads++;
          const etag = String(++version);
          blobs.set(blobKey, { data: Buffer.from(buf), etag });
          return { etag };
        },
        async downloadToBuffer(offset = 0, count, { conditions } = {}) {
          if (blobKey.startsWith('work-orders/')) {
            metrics.blobDownloads++;
            if (blobReadDelayMs > 0) await new Promise((r) => setTimeout(r, blobReadDelayMs));
          }
          const blob = blobs.get(blobKey);
          if (!blob) throw Object.assign(new Error('Blob missing'), { statusCode: 404 });
          if (conditions?.ifMatch && conditions.ifMatch !== blob.etag) throw Object.assign(new Error('Blob changed'), { statusCode: 412 });
          const result = blob.data.subarray(offset, count === undefined ? undefined : offset + count);
          if (blobKey.startsWith('ledger-views/')) metrics.viewBytes += result.length;
          return result;
        },
        async deleteIfExists() {
          blobs.delete(blobKey);
        },
      };
    },
  };
  const open = () => Object.assign(Object.create(AzureStorageStore.prototype), backing, {
    _initialized: true,
    _ledgerRevision: 0,
    ...(ledgerViewTable && { _azureLedgerPages: new AzureLedgerPageCache(ledgerViewTable, backing.blobContainer) }),
  });
  return { store: open(), open, metrics, blobs };
}

test('Azure SDK round-trips a recent failure expiry and cleans up rejected ledger views', async (t) => {
  const { TableClient } = require('@azure/data-tables');
  const { createHttpHeaders } = require('@azure/core-rest-pipeline');
  const failedAt = Date.parse('2026-01-05T00:00:00.123Z');
  const expiresAt = failedAt + 86_400_001;
  t.mock.timers.enable({ apis: ['Date'], now: failedAt + 1 });
  t.after(() => resetStoreForTest());

  let manifest, rejectStatus;
  let etag = 0;
  const ledgerViewTable = new TableClient('https://table.example.invalid', 'sessions', {
    retryOptions: { maxRetries: 0 },
    httpClient: {
      async sendRequest(request) {
        const reply = (status, body) => ({
          request, status, headers: createHttpHeaders({ 'content-type': 'application/json' }),
          bodyAsText: JSON.stringify(body),
        });
        if (request.method === 'GET') return manifest ? reply(200, manifest) : reply(404);
        assert.ok(['POST', 'PUT'].includes(request.method));
        const row = JSON.parse(request.body);
        for (const [key, value] of Object.entries(row)) {
          if (typeof value === 'number' && Number.isInteger(value) && !row[`${key}@odata.type`]
            && (value < -2147483648 || value > 2147483647)) {
            return reply(400, { 'odata.error': { code: 'InvalidInput', message: { value: `${key} exceeds Edm.Int32` } } });
          }
        }
        if (request.method === 'PUT') assert.equal(request.headers.get('if-match'), manifest['odata.etag']);
        if (rejectStatus === 400 || rejectStatus === 412) return reply(rejectStatus);
        manifest = { ...row, 'odata.etag': `W/"${++etag}"` };
        return reply(rejectStatus || 204);
      },
    },
  });
  const { store, open, blobs } = createMockAzureStore({ ledgerViewTable });
  const memory = new MemoryStore();
  const memberId = 'member_a_157';
  const roomId = 'wire42';
  const time = new Date(failedAt).toISOString();
  for (const backing of [store, memory]) {
    await backing.saveAgentNode({ agentId: 'visible', allowedMembers: [memberId] });
    await backing.createSession({ sessionId: roomId, memberId, hostId: 'visible', kind: 'room', participants: ['visible'] });
    await backing.createWorkOrder(roomId, {
      workOrderId: 'wire_failure', title: 'Recent failure', targetHostId: 'visible',
      status: 'failed', completedAt: time,
    });
  }
  const ledger = async (backing) => {
    resetStoreForTest(backing);
    return handleSuperMasterWorkOrders(makeReq({ headers: { cookie: cookieFor(memberId) } }), {
      error: (...args) => t.diagnostic(args.join(' ')),
    });
  };
  const before = await ledger(memory);
  assert.equal(before.status, 200);
  assert.deepEqual(await ledger(open()), before);
  assert.equal(manifest['expiresAt@odata.type'], 'Edm.Int64');
  assert.equal(manifest.expiresAt, String(expiresAt));
  assert.equal(before.jsonBody.workOrders.length, 1);
  const firstBlob = manifest.blobKey;

  t.mock.timers.setTime(expiresAt - 1);
  assert.deepEqual(await ledger(open()), await ledger(memory));
  assert.equal(manifest.blobKey, firstBlob, 'valid through the last millisecond before expiry');
  delete manifest['expiresAt@odata.type'];
  assert.deepEqual(await ledger(open()), await ledger(memory), 'also accepts a legacy decimal-string expiry');

  t.mock.timers.setTime(expiresAt);
  for (const status of [400, 412, 503]) {
    rejectStatus = status;
    const response = await ledger(open());
    if (status === 412) assert.deepEqual(response, await ledger(memory));
    else assert.equal(response.status, 503);
    const views = [...blobs.keys()].filter((key) => key.startsWith('ledger-views/'));
    assert.deepEqual(views, [manifest.blobKey], `only the published view survives HTTP ${status}`);
    if (status !== 503) assert.equal(manifest.blobKey, firstBlob);
  }
  assert.notEqual(manifest.blobKey, firstBlob);
  assert.equal(manifest.expiresAt, undefined, 'replacement omits the expiry once the failure goes stale');
  assert.deepEqual(await ledger(open()), await ledger(memory));
  assert.equal((await ledger(open())).jsonBody.workOrders[0].autoArchivedReason, 'stale');
});

test('large ledger (>=650 synthetic orders with mixed ACL & Blob payloads) avoids per-page rescans, avoids Blob downloads, preserves ACL & drift safety, and completes well under 20s', async () => {
  const { store, metrics } = createMockAzureStore({ tableScanDelayMs: 8, blobReadDelayMs: 25 });
  resetStoreForTest(store);
  try {
    const owner = { memberId: 'owner_157', role: 'owner', displayName: 'Owner' };
    const memberA = { memberId: 'member_a_157', role: 'member', displayName: 'Member A' };
    const memberB = { memberId: 'member_b_157', role: 'member', displayName: 'Member B' };
    const cookieA = cookieFor(memberA.memberId);
    const cookieB = cookieFor(memberB.memberId);

    await store.saveAgentNode({
      agentId: 'node_a', displayName: 'Node A', adapterType: 'dsh',
      allowedMembers: [memberA.memberId], enabled: true,
    });
    await store.saveAgentNode({
      agentId: 'node_b', displayName: 'Node B', adapterType: 'copilot-cli',
      allowedMembers: [memberB.memberId], enabled: true,
    });

    const smA = await store.createSession({
      memberId: memberA.memberId, hostId: 'node_a', title: 'SM A',
      isSuperMaster: true, projectRepo: { repo: 'cloga/web-agent-hub' },
    });
    const roomA = await store.createSession({
      memberId: memberA.memberId, hostId: 'node_a', title: 'Room A',
      kind: 'room', participants: ['node_a'], projectRepo: { repo: 'cloga/web-agent-hub' },
    });
    const smB = await store.createSession({
      memberId: memberB.memberId, hostId: 'node_b', title: 'SM B',
      isSuperMaster: true, projectRepo: { repo: 'cloga/private-repo' },
    });

    const baseMs = Date.now() - 5 * 24 * 60 * 60 * 1000;
    const bigEvidence = 'E'.repeat(40_000);

    // 660 visible orders for Member A (mix of stale failed, superseded pairs, completed, running, and Blob payloads)
    for (let i = 0; i < 660; i += 1) {
      const ownerSessionId = i % 2 === 0 ? smA.sessionId : roomA.sessionId;
      const createdAt = new Date(baseMs + i * 60_000).toISOString();
      const isBlob = i % 5 === 0;
      const isFailed = i < 400;
      const isSuccessor = i >= 400 && i < 500;
      const isRunning = i === 659;
      const woRecord = {
        workOrderId: `wo_a_${String(i).padStart(4, '0')}`,
        roomId: ownerSessionId,
        title: isFailed
          ? `修复任务看板大台账超时与投影性能问题批次 ${i % 100}`
          : isSuccessor
            ? `修复任务看板大台账超时与投影性能问题批次 ${i - 400}`
            : `常规交付工单编号 ${i}`,
        status: isRunning ? 'running' : isFailed ? 'failed' : 'completed',
        verificationStatus: isRunning ? 'pending_verification' : isFailed ? 'failed' : 'verified',
        targetHostId: 'node_a',
        targetHostIds: ['node_a'],
        nodes: {
          node_a: {
            hostId: 'node_a',
            displayName: 'Node A',
            status: isRunning ? 'running' : isFailed ? 'failed' : 'completed',
            startedAt: isRunning ? new Date(Date.now() - 4 * 60_000).toISOString() : createdAt,
          },
        },
        createdAt,
        updatedAt: createdAt,
        ...(isBlob ? { verificationEvidence: bigEvidence } : {}),
      };
      if (isBlob) {
        // Seed realistic Blob-backed work orders (with listSummaryJson on indexed records, and 16 legacy Blob records without listSummaryJson)
        const blobKey = `work-orders/${ownerSessionId}/${woRecord.workOrderId}/payload.json`;
        await store.blobContainer.getBlockBlobClient(blobKey).uploadData(Buffer.from(JSON.stringify(woRecord), 'utf8'));
        const isLegacyBlob = i < 80; // 16 legacy Blob records (i = 0,5,10,...,75) without listSummaryJson
        const summaryCopy = buildWorkOrderListSummary({ ...woRecord, verificationEvidence: bigEvidence.slice(0, 600) });
        await store.sessionsTable.upsertEntity({
          partitionKey: `wo_${ownerSessionId}`,
          rowKey: woRecord.workOrderId,
          roomId: ownerSessionId,
          updatedAt: createdAt,
          payloadJson: '',
          payloadBlobKey: blobKey,
          ...(isLegacyBlob ? {} : { listSummaryJson: JSON.stringify(summaryCopy) }),
        });
      } else {
        await store.createWorkOrder(ownerSessionId, woRecord);
      }
    }

    // 20 orders for Member B (must never leak into Member A's ledger or snapshot cache)
    for (let i = 0; i < 20; i += 1) {
      await store.createWorkOrder(smB.sessionId, {
        workOrderId: `wo_b_${String(i).padStart(3, '0')}`,
        title: `Private Member B Order ${i}`,
        status: 'completed',
        verificationStatus: 'verified',
        targetHostId: 'node_b',
        targetHostIds: ['node_b'],
        createdAt: new Date(baseMs + i * 60_000).toISOString(),
      });
    }

    assert.ok(metrics.blobUploads >= 130, `expected >=130 Blob-backed work orders, got ${metrics.blobUploads}`);

    // Reset counters before full 7-page refresh
    metrics.tableScans = 0;
    metrics.orderQueries.length = 0;
    metrics.blobDownloads = 0;

    const startedAt = performance.now();
    const collected = new Map();
    let offset = 0;
    let snapshotKey = '';
    let total = null;
    let httpRequests = 0;
    while (true) {
      const qs = new URLSearchParams({ limit: '100', offset: String(offset), status: 'all' });
      if (offset > 0 && snapshotKey) qs.set('snapshotKey', snapshotKey);
      const res = await handleSuperMasterWorkOrders(makeReq({
        headers: { cookie: cookieA },
        url: `http://localhost/api/super-master/work-orders?${qs.toString()}`,
      }));
      httpRequests += 1;
      assert.equal(res.status, 200);
      const data = res.jsonBody;
      if (total === null) {
        total = data.total;
        snapshotKey = data.snapshotKey;
      } else {
        assert.equal(data.total, total);
        assert.equal(data.snapshotKey, snapshotKey);
      }
      for (const order of data.workOrders) {
        assert.equal(collected.has(order.workOrderId), false, `duplicate ${order.workOrderId}`);
        assert.ok(!order.workOrderId.startsWith('wo_b_'), 'Member B order leaked into Member A');
        collected.set(order.workOrderId, order);
      }
      offset += data.workOrders.length;
      if (!data.hasMore) break;
    }
    const elapsedMs = performance.now() - startedAt;

    assert.equal(httpRequests, 7);
    assert.equal(collected.size, 660);
    assert.equal(total, 660);
    const refreshTableScans = metrics.orderQueries.length;
    const refreshBlobDownloads = metrics.blobDownloads;
    assert.equal(refreshTableScans, 2, 'only the two visible legacy rooms need materialization');
    // Only the 16 legacy Blob records without listSummaryJson are downloaded (in parallel, once across all 7 pages — NOT 132*7=924!)
    assert.equal(refreshBlobDownloads, 16, `expected only 16 legacy Blob downloads across 7 pages (0 for 116 indexed Blobs), got ${refreshBlobDownloads}`);
    assert.ok(elapsedMs < 5000, `expected 7-page refresh well below 20s budget, got ${elapsedMs.toFixed(1)}ms`);

    // Verify currentRunStartedAt is populated on the actively running order
    const runningSummary = collected.get('wo_a_0659');
    assert.ok(runningSummary.currentRunStartedAt, 'actively running order should expose currentRunStartedAt');

    // Verify single-order getWorkOrder still returns full Blob payload
    const fullOrder = await store.getWorkOrder(smA.sessionId, 'wo_a_0000');
    assert.equal(fullOrder.verificationEvidence.length, bigEvidence.length);

    // Verify strict ACL isolation: Member B passing Member A's snapshotKey NEVER gets Member A's data
    const crossMemberRes = await handleSuperMasterWorkOrders(makeReq({
      headers: { cookie: cookieB },
      url: `http://localhost/api/super-master/work-orders?limit=100&offset=0&status=all&snapshotKey=${snapshotKey}`,
    }));
    assert.equal(crossMemberRes.status, 200);
    assert.equal(crossMemberRes.jsonBody.total, 20);
    assert.ok(crossMemberRes.jsonBody.workOrders.every((o) => o.workOrderId.startsWith('wo_b_')));

    // Verify snapshot drift invalidation on concurrent mutation
    const page0 = await handleSuperMasterWorkOrders(makeReq({
      headers: { cookie: cookieA },
      url: 'http://localhost/api/super-master/work-orders?limit=100&offset=0&status=all',
    }));
    await store.createWorkOrder(smA.sessionId, {
      workOrderId: 'wo_a_new_concurrent',
      title: 'Concurrent new order',
      status: 'queued',
      targetHostId: 'node_a',
      targetHostIds: ['node_a'],
    });
    const page1AfterDrift = await handleSuperMasterWorkOrders(makeReq({
      headers: { cookie: cookieA },
      url: `http://localhost/api/super-master/work-orders?limit=100&offset=100&status=all&snapshotKey=${page0.jsonBody.snapshotKey}`,
    }));
    assert.equal(page1AfterDrift.status, 200);
    assert.equal(page1AfterDrift.jsonBody.total, 661);
    assert.notEqual(page1AfterDrift.jsonBody.snapshotKey, page0.jsonBody.snapshotKey);

    // Verify loadProactiveScope reuses lightweight summary projection (0 Blob downloads) and stays fast
    metrics.blobDownloads = 0;
    const proactiveStart = performance.now();
    const scope = await loadProactiveScope(store, memberA, Date.now());
    const proactiveMs = performance.now() - proactiveStart;
    assert.equal(scope.orders.length, 661);
    assert.equal(metrics.blobDownloads, 16, 'loadProactiveScope should skip all 116 summary-indexed Blobs and only read 16 legacy Blobs in parallel');
    assert.ok(proactiveMs < 2000, `loadProactiveScope should stay well under 8s heartbeat limit, got ${proactiveMs.toFixed(1)}ms`);

    console.log(
      `[ledger-perf-157] 660 visible (+20 foreign) orders, 132 Blobs: `
      + `httpRequests=${httpRequests}, refreshTableScans=${refreshTableScans}, `
      + `refreshBlobDownloads=${refreshBlobDownloads}, refreshMs=${elapsedMs.toFixed(1)}, proactiveMs=${proactiveMs.toFixed(1)}`,
    );
  } finally {
    resetStoreForTest();
  }
});

test('Azure ledger retries first head conflicts and adopts the concurrent winner', async (t) => {
  for (const statusCode of [409, 412]) {
    await t.test(String(statusCode), async (t) => {
      const { store } = createMockAzureStore();
      const create = store.sessionsTable.createEntity.bind(store.sessionsTable);
      let attempts = 0;
      t.mock.method(store.sessionsTable, 'createEntity', async (row) => {
        assert.equal(row.rowKey, '!ledger1');
        if (++attempts === (statusCode === 412 ? 2 : 1)) await create({ ...row, generation: 'winner' });
        throw Object.assign(new Error('head creation raced'), { statusCode });
      });
      const source = await store.getWorkOrderLedgerSources(['first']);
      assert.deepEqual(source.revision, [['winner', 0]]);
      assert.deepEqual(await source.load(), [[]]);
    });
  }
});

test('Azure ledger rebuilds corrupt checkpoints from canonical rows on a cold instance', async (t) => {
  const { store, open, metrics, blobs } = createMockAzureStore();
  const order = { roomId: 'repair', workOrderId: 'first', title: 'Canonical order', status: 'failed' };
  await store.sessionsTable.createEntity({ partitionKey: 'wo_repair', rowKey: 'first', payloadJson: JSON.stringify(order) });
  const load = async (backing) => (await backing.getWorkOrderLedgerSources(['repair'])).load();
  const expected = await load(store);
  assert.equal(expected[0][0].title, order.title);
  const [[key, original]] = blobs;
  const checkpoint = JSON.parse(gunzipSync(original.data));
  for (const [label, data] of [
    ['broken gzip', Buffer.from('not gzip')],
    ['broken JSON', gzipSync('{')],
    ['broken records', gzipSync(JSON.stringify({ ...checkpoint, records: [[]] }))],
  ]) {
    await t.test(label, async () => {
      blobs.set(key, { ...original, data });
      metrics.orderQueries.length = 0;
      assert.deepEqual(await load(open()), expected);
      assert.equal(metrics.orderQueries.length, 1);
      assert.match(metrics.orderQueries[0], /RowKey ge '-'/);
      assert.deepEqual(await load(open()), expected);
      assert.equal(metrics.orderQueries.length, 1, 'a repaired checkpoint must not scan again');
    });
  }
});

test('Azure rebuilds the v3 ledger and hydrates older Blob summaries for delivery evidence and triage', async () => {
  const { store, open, blobs } = createMockAzureStore();
  const gates = [{
    workOrderId: 'hold', status: 'blocked', blockedAsWork: { state: 'awaiting_human_decision' },
    verificationHistory: [{ verdict: 'rejected', blockingFindings: [{ severity: 'P1', message: 'web/app.js:17 breaks PR #42.' }] }],
    verificationPrecheck: { prReady: {
      prNumber: 42, prUrl: 'https://github.com/example-owner/work/pull/42', headSha: 'b'.repeat(40),
      checkRuns: [{ name: 'Web', status: 'completed', conclusion: 'failure' }],
    } },
    configSnapshot: { detectedHighRiskActions: ['Update production permissions'] },
  }, {
    workOrderId: 'external', status: 'completed', verificationStatus: 'escalated', pendingHumanApproval: true,
    mergeState: { status: 'merged', reconciliation: { externalGeneration: '1:0' } },
  }, {
    workOrderId: 'exhausted', status: 'failed', verificationStatus: 'lead_triage_incomplete', triageAttempts: 1, maxTriageAttempts: 1,
    triageReason: 'The only configured recovery attempt could not reach runner-west.',
  }];
  const legacySummaries = [];
  for (const order of gates) {
    const blobKey = `old-orders/${order.workOrderId}.json`;
    const full = { ...order, roomId: 'legacy' };
    const { blockedAsWork, mergeState, maxTriageAttempts, verificationHistory, verificationPrecheck, configSnapshot, ...summary } = full;
    const legacy = { ...summary, inboxPrIdentityVersion: maxTriageAttempts ? 2 : 3,
      ...(mergeState ? { mergeState: { status: mergeState.status } } : {}) };
    legacySummaries.push([order.workOrderId, [0, legacy]]);
    await store.blobContainer.getBlockBlobClient(blobKey).uploadData(Buffer.from(JSON.stringify(full)));
    await store.sessionsTable.createEntity({
      partitionKey: 'wo_legacy', rowKey: order.workOrderId, payloadBlobKey: blobKey,
      listSummaryJson: JSON.stringify(legacy),
    });
  }
  const source = await store.getWorkOrderLedgerSources(['legacy']);
  const [[generation, revision]] = source.revision;
  await store.blobContainer.getBlockBlobClient(`ledger-checkpoints/v3/legacy/${generation}.json.gz`)
    .uploadData(gzipSync(JSON.stringify({ generation, revision, fingerprint: '0', records: legacySummaries })));
  const load = async () => (await (await open().getWorkOrderLedgerSources(['legacy'])).load())[0];
  const { classifyWorkOrder, workOrderInboxState } = require('../src/lib/workOrderInbox');
  const { ledgerEvidenceFor } = require('../src/lib/workOrderLedgerEvidence');
  for (const rows of [await load(), await load()]) {
    assert.equal(rows.length, 3);
    assert.ok(rows.every((row) => classifyWorkOrder(row) === 'needs_decision'));
    const held = rows.find((row) => row.workOrderId === 'hold');
    assert.deepEqual(ledgerEvidenceFor(held), ledgerEvidenceFor(gates[0]), 'old Blob and cold checkpoint preserve the same projection as a full MemoryStore record');
    assert.equal(ledgerEvidenceFor(held).deliverySummary.checksFailed, 1);
    assert.equal(ledgerEvidenceFor(held).latestReview.blockingFindings[0].severity, 'P1');
    const exhausted = workOrderInboxState(rows.find((row) => row.workOrderId === 'exhausted'));
    assert.equal(exhausted.triageReason, gates[2].triageReason);
    assert.equal(exhausted.decisionBrief.whyNeedYou, gates[2].triageReason);
  }
  assert.ok(blobs.has(`ledger-checkpoints/v4/legacy/${generation}.json.gz`));
});

test('10,000-order ledger reads bounded pages even across cold API instances', async (t) => {
  const { store, open, metrics } = createMockAzureStore();
  const memory = new MemoryStore();
  t.after(() => resetStoreForTest());
  const memberId = 'member_a_157';
  const roomId = 'scale42';
  for (const backing of [store, memory]) {
    await backing.saveAgentNode({ agentId: 'visible', allowedMembers: [memberId] });
    await backing.saveAgentNode({ agentId: 'private', allowedMembers: ['member_b_157'] });
    await backing.createSession({ sessionId: roomId, memberId, hostId: 'visible', kind: 'room', participants: ['visible'] });
  }
  const synthetic = new Map();
  const tied = '2026-01-01T00:00:00.000Z';
  for (let i = 0; i < 10_000; i++) {
    const workOrderId = `scale_${String(i).padStart(5, '0')}`;
    const order = {
      workOrderId, roomId, title: `Order ${i}`, createdAt: tied, updatedAt: tied,
      targetHostId: i % 10 === 0 ? 'private' : 'visible',
      status: i % 3 === 0 ? 'running' : 'completed',
      ...(i % 7 === 0 ? { pendingHumanApproval: true, verificationStatus: 'escalated' } : {}),
    };
    synthetic.set(workOrderId, order);
    await store.sessionsTable.createEntity({ partitionKey: `wo_${roomId}`, rowKey: workOrderId, payloadJson: JSON.stringify(order) });
  }
  memory.workOrders.set(roomId, synthetic);
  const ledger = async (backing, offset = 0, snapshotKey = '', limit = 100) => {
    resetStoreForTest(backing);
    const query = new URLSearchParams({ offset, limit, snapshotKey });
    const response = await handleSuperMasterWorkOrders(makeReq({
      headers: { cookie: cookieFor(memberId) }, url: `http://localhost/api/super-master/work-orders?${query}`,
    }), { error: (...args) => t.diagnostic(args.join(' ')) });
    assert.equal(response.status, 200);
    const { generatedAt, ...body } = response.jsonBody;
    return body;
  };
  const expected = await ledger(memory);
  const initialized = await ledger(store);
  assert.deepEqual(initialized, expected);
  assert.equal(initialized.total, 9000);
  assert.ok(initialized.counts.needsDecision && initialized.counts.inFlight && initialized.counts.completedDigest);
  assert.equal(metrics.orderQueries.length, 1, 'legacy rows are materialized once in a key range');

  metrics.orderQueries.length = 0;
  const timings = [];
  for (let i = 0; i < 20; i++) {
    metrics.tableScans = metrics.viewBytes = metrics.pointReads = 0;
    const start = performance.now();
    const first = await ledger(open());
    timings.push(performance.now() - start);
    assert.deepEqual(first, expected);
    assert.equal(metrics.tableScans, 2, 'only current session and node ACL listings');
    assert.equal(metrics.pointReads, 2, 'one room revision and one view manifest');
    assert.ok(metrics.viewBytes < 16 * 1024, 'only one compressed page crosses the storage boundary');
  }
  assert.equal(metrics.orderQueries.length, 0, 'a persisted ledger page must never read order rows');

  const ids = [];
  for (let offset = 0; offset < expected.total; offset += 97) {
    const page = await ledger(open(), offset, expected.snapshotKey, 97);
    assert.equal(page.snapshotKey, expected.snapshotKey);
    ids.push(...page.workOrders.map(({ workOrderId }) => workOrderId));
  }
  assert.deepEqual(ids, [...synthetic.values()].filter((row) => row.targetHostId === 'visible').map(({ workOrderId }) => workOrderId));
  assert.equal(metrics.orderQueries.length, 0);

  // An old generation cannot be served after an atomic order mutation or an ACL change.
  await store.mutateWorkOrder(roomId, 'scale_00001', () => ({ patch: { targetHostId: 'private' } }));
  const changed = await ledger(open(), 0, expected.snapshotKey);
  assert.equal(changed.total, expected.total - 1);
  assert.notEqual(changed.snapshotKey, expected.snapshotKey);
  assert.equal(metrics.orderQueries.length, 1);
  assert.match(metrics.orderQueries[0], /RowKey gt '!ledger1_0000000000000000'/);
  await store.saveAgentNode({ agentId: 'private', allowedMembers: [memberId] });
  assert.equal((await ledger(open())).total, 10_000);
  await store.mutateWorkOrder(roomId, 'scale_00002', () => ({ patch: { recoveredFromSession: true } }));
  await store.sessionsTable.deleteEntity(`wo_${roomId}`, '!ledger1_0000000000000002');
  metrics.orderQueries.length = 0;
  assert.equal((await ledger(open())).total, 9999, 'a missing delta must not yield a stale ledger');
  assert.equal(metrics.orderQueries.length, 2, 'fingerprint mismatch repairs the checkpoint from canonical rows');
  assert.equal((await ledger(open())).total, 9999);
  assert.equal(metrics.orderQueries.length, 2, 'repaired view does not regress to a partition read');
  timings.sort((a, b) => a - b);
  t.diagnostic(`10k ledger cold first-page P95=${timings[18].toFixed(1)} ms, 1 HTTP request, 0 work-order queries, <16 KiB view read`);
});

test('projectWorkOrderInbox O(N) successor indexing handles 700 orders with failed/similar titles well under 1s', () => {
  const baseMs = Date.now() - 4 * 24 * 60 * 60 * 1000;
  const orders = [];
  for (let i = 0; i < 700; i += 1) {
    const isFailed = i < 450;
    orders.push({
      roomId: 'sm_perf',
      workOrderId: `wo_${i}`,
      projectRepo: 'cloga/web-agent-hub',
      title: isFailed
        ? `修复大台账分页超时与重复扫描问题分组任务 ${i % 150}`
        : `修复大台账分页超时与重复扫描问题分组任务 ${i - 450}`,
      status: isFailed ? 'failed' : 'completed',
      verificationStatus: isFailed ? 'failed' : 'verified',
      createdAt: new Date(baseMs + i * 1000).toISOString(),
      updatedAt: new Date(baseMs + i * 1000).toISOString(),
    });
  }
  // Measure synchronous projection work, not time Windows spends scheduling parallel CI lanes.
  const windows = process.platform === 'win32';
  const cpuStart = process.cpuUsage();
  const t0 = performance.now();
  const projected = projectWorkOrderInbox(orders, Date.now());
  const wallMs = performance.now() - t0;
  const { user, system } = process.cpuUsage(cpuStart);
  const elapsedMs = windows ? (user + system) / 1000 : wallMs;
  assert.equal(projected.length, 700);
  assert.equal(projected.filter((o) => o.autoArchivedReason === 'superseded').length, 450);
  assert.ok(elapsedMs < 1000,
    `expected O(N) projection <1000ms ${windows ? 'CPU' : 'wall time'} for 700 orders, got ${elapsedMs.toFixed(1)}ms`);
});

test('project bulk archives only confirmed eligible orders in the owned project', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());
  const memberId = 'owner_bulk_157', repo = 'cloga/web-agent-hub', at = '2025-01-01T00:00:00.000Z';
  async function phase(projectId, workOrderIds) {
    const session = await store.createSession({
      memberId, projectId, projectRepo: repo, sessionRole: 'project_coordinator', kind: 'direct', title: projectId,
    });
    await store.saveProject(memberId, {
      projectId, slug: projectId.replace('_', '-'), ownerMemberId: memberId, coordinatorSessionId: session.sessionId, primaryRepo: repo,
    });
    for (const workOrderId of workOrderIds) {
      await store.createWorkOrder(session.sessionId, {
        projectId, workOrderId, status: 'failed', title: workOrderId, createdBy: { memberId },
        configSnapshot: { projectRepo: repo }, createdAt: at, updatedAt: at, completedAt: at,
      });
    }
    return session.sessionId;
  }
  const own = await phase('proj_bulk', ['selected', 'unselected']);
  const other = await phase('proj_other', ['foreign']);
  const send = (workOrderIds, idempotencyKey, projectId = 'proj_bulk', caller = memberId) => handleSuperMasterWorkOrdersBulkResolve(makeReq({
    method: 'POST', headers: { cookie: cookieFor(caller) },
    body: { scope: 'stale', projectId, workOrderIds, idempotencyKey },
  }));
  assert.equal((await send(['selected', 'foreign'], 'mixed_project')).status, 404);
  assert.equal((await send(['selected'], 'member_project', 'proj_bulk', 'member_a_157')).status, 403);
  assert.equal((await send(['selected'], 'other_owner', 'proj_bulk', 'owner_157')).status, 404);
  assert.ok(!(await store.getWorkOrder(own, 'selected')).humanResolvedAt);
  const result = await send(['selected'], 'archive_project');
  assert.equal(result.status, 200);
  assert.deepEqual(result.jsonBody.workOrders.map((order) => order.workOrderId), ['selected']);
  assert.equal(result.jsonBody.remainingCount, 1);
  assert.equal((await send(['selected'], 'archive_project')).jsonBody.alreadyResolvedCount, 1);
  assert.equal((await send(['foreign'], 'archive_project', 'proj_other')).status, 409);
  assert.ok(!(await store.getWorkOrder(own, 'unselected')).humanResolvedAt);
  assert.ok(!(await store.getWorkOrder(other, 'foreign')).humanResolvedAt);
});

test('bulk-resolve scope=stale returns accurate candidate/limit/excluded feedback for zero, small, >100, and needs_decision sets', async () => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    const member = { memberId: 'owner_bulk_157', role: 'owner', displayName: 'Owner' };
    const cookie = cookieFor(member.memberId);
    await store.saveAgentNode({
      agentId: 'node_bulk', displayName: 'Node Bulk', adapterType: 'dsh',
      allowedMembers: [member.memberId], enabled: true,
    });
    const sm = await store.createSession({
      memberId: member.memberId, hostId: 'node_bulk', title: 'SM Bulk',
      isSuperMaster: true, projectRepo: { repo: 'cloga/web-agent-hub' },
    });

    // 1. Zero stale candidates (only 1 needs_decision + 1 in_flight + 1 verified)
    await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'wo_pending_approval', title: 'Pending L3', status: 'completed',
      pendingHumanApproval: true, targetHostId: 'node_bulk', targetHostIds: ['node_bulk'],
    });
    await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'wo_active', title: 'Active', status: 'running',
      targetHostId: 'node_bulk', targetHostIds: ['node_bulk'],
    });
    await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'wo_verified', title: 'Verified', status: 'completed',
      verificationStatus: 'verified', targetHostId: 'node_bulk', targetHostIds: ['node_bulk'],
    });

    const zeroRes = await handleSuperMasterWorkOrdersBulkResolve(makeReq({
      method: 'POST',
      url: 'http://localhost/api/super-master/work-orders/bulk-resolve',
      headers: { cookie },
      body: { scope: 'stale', note: 'test zero', idempotencyKey: 'bulk_zero_157' },
    }));
    assert.equal(zeroRes.status, 200);
    assert.equal(zeroRes.jsonBody.resolvedCount, 0);
    assert.equal(zeroRes.jsonBody.remainingCount, 0);
    assert.equal(zeroRes.jsonBody.batchLimit, 100);
    assert.equal(zeroRes.jsonBody.eligibleCount, 0);
    assert.equal(zeroRes.jsonBody.excludedSummary.needsDecision, 1);
    assert.equal(zeroRes.jsonBody.excludedSummary.inFlight, 1);
    assert.equal(zeroRes.jsonBody.excludedSummary.otherCompleted, 1);

    // 2. >100 candidates (125 stale failed orders + 1 escalated>=2 protected)
    const oldIso = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    for (let i = 0; i < 125; i += 1) {
      await store.createWorkOrder(sm.sessionId, {
        workOrderId: `wo_stale_${String(i).padStart(3, '0')}`,
        title: `Old failure ${i}`, status: 'failed',
        targetHostId: 'node_bulk', targetHostIds: ['node_bulk'],
        createdAt: oldIso, updatedAt: oldIso, completedAt: oldIso,
      });
    }
    await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'wo_escalated_protected', title: 'Circuit breaker',
      status: 'completed', verificationStatus: 'escalated', verificationAttempts: 2,
      escalationTier: 'needs_human_decision',
      escalationMeta: { blockerCategory: 'autonomy_budget_exhausted' },
      targetHostId: 'node_bulk', targetHostIds: ['node_bulk'],
      createdAt: oldIso, updatedAt: oldIso,
    });

    const batch1 = await handleSuperMasterWorkOrdersBulkResolve(makeReq({
      method: 'POST',
      url: 'http://localhost/api/super-master/work-orders/bulk-resolve',
      headers: { cookie },
      body: { scope: 'stale', note: 'batch 1', idempotencyKey: 'bulk_batch1_157' },
    }));
    assert.equal(batch1.status, 200);
    assert.equal(batch1.jsonBody.resolvedCount, 100);
    assert.equal(batch1.jsonBody.remainingCount, 25);
    assert.equal(batch1.jsonBody.batchLimit, 100);
    assert.equal(batch1.jsonBody.eligibleCount, 125);
    assert.equal(batch1.jsonBody.excludedSummary.needsDecision, 2);
    assert.equal(batch1.jsonBody.excludedSummary.escalatedProtected, 1);
    assert.equal(batch1.jsonBody.excludedSummary.inFlight, 1);

    // Idempotent replay does not double-archive
    const replay = await handleSuperMasterWorkOrdersBulkResolve(makeReq({
      method: 'POST',
      url: 'http://localhost/api/super-master/work-orders/bulk-resolve',
      headers: { cookie },
      body: { scope: 'stale', note: 'batch 1', idempotencyKey: 'bulk_batch1_157' },
    }));
    assert.equal(replay.status, 200);
    assert.equal(replay.jsonBody.resolvedCount, 0);
    assert.equal(replay.jsonBody.alreadyResolvedCount, 100);
    assert.equal(replay.jsonBody.remainingCount, 25);

    // Second batch clears remaining 25
    const batch2 = await handleSuperMasterWorkOrdersBulkResolve(makeReq({
      method: 'POST',
      url: 'http://localhost/api/super-master/work-orders/bulk-resolve',
      headers: { cookie },
      body: { scope: 'stale', note: 'batch 2', idempotencyKey: 'bulk_batch2_157' },
    }));
    assert.equal(batch2.status, 200);
    assert.equal(batch2.jsonBody.resolvedCount, 25);
    assert.equal(batch2.jsonBody.remainingCount, 0);
    // Pending approval & escalated circuit breaker remain untouched
    const pendingOrder = await store.getWorkOrder(sm.sessionId, 'wo_pending_approval');
    assert.equal(Boolean(pendingOrder.humanResolvedAt), false);
    const escalatedOrder = await store.getWorkOrder(sm.sessionId, 'wo_escalated_protected');
    assert.equal(Boolean(escalatedOrder.humanResolvedAt), false);
  } finally {
    resetStoreForTest();
  }
});

test('summary projection preserves explicit empty escalationTier so hasHumanBoundary matches full record', async () => {
  const { hasHumanBoundary } = require('../src/lib/humanBoundaryGate');
  const { store, metrics } = createMockAzureStore();
  const bigEvidence = 'x'.repeat(28 * 1024);
  await store.createWorkOrder('sm_tier_157', {
    workOrderId: 'wo_cleared_tier',
    title: 'Cleared human boundary after rework',
    status: 'completed',
    verificationStatus: 'escalated',
    escalationTier: '',
    escalationMeta: { blockerCategory: 'l3_human_approval', reworkFailed: true },
    verificationEvidence: bigEvidence,
  });
  metrics.blobDownloads = 0;
  const [summary] = await store.listWorkOrders('sm_tier_157', 10, { includeAll: true, projection: 'summary' });
  const full = await store.getWorkOrder('sm_tier_157', 'wo_cleared_tier');
  assert.equal(Object.hasOwn(summary, 'escalationTier'), true);
  assert.equal(summary.escalationTier, '');
  assert.equal(hasHumanBoundary(full), false);
  assert.equal(hasHumanBoundary(summary), false);
});

