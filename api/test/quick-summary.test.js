'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { AzureStorageStore, MemoryStore, buildWorkOrderListSummary, resetStoreForTest } = require('../src/lib/store');
const { signSessionToken } = require('../src/lib/auth');
const { sanitizeTurnTelemetryRecord } = require('../src/lib/turnTelemetryLedger');
const { sanitizeDeviceDiagnostics } = require('../src/lib/deviceRelayProjection');

const marker = 'PRIVATE_FIXTURE';
const stamp = (age = 0) => new Date(Date.now() - age).toISOString();
const diagnostics = {
  hardwareHealth: { tempC: 41, batteryLevel: 72, wifiSsid: marker },
  audioFrontend: { vadAvailable: true }, asrCircuit: { state: 'closed', consecutiveFailures: 1 },
  asrTelemetry: { total: 8, failed: 1 }, voiceprints: { profiles: [{ id: marker, name: marker }] },
  ambientGate: { dropped: 2, text: marker }, cloudConnectivity: { online: false, reason: marker },
  turnTrace: { total: 4, byDecision: { replied: 2, [marker]: 2 }, recent: [marker] },
  e2eTelemetry: { total: 1, recent: [{ ts: stamp(), ok: true, toolCalls: 3, backgrounded: true,
    handoffReason: 'heavy_tools', ttfaMs: 94, agentTtftMs: 35, sttMs: 9, ttsFirstMs: 12,
    toolWaitMs: 21, pauseDiagnosis: 'gen_wait_tool', transcript: marker }] },
};

test('heartbeat and ledger retain bounded counters, not raw trace content', () => {
  const d = sanitizeDeviceDiagnostics(diagnostics);
  assert.deepEqual(d.turnTrace, { total: 4, byDecision: { replied: 2 } });
  assert.equal(d.e2eTelemetry.recent[0].handoffReason, 'heavy_tools');
  assert.equal(sanitizeTurnTelemetryRecord({ effortFallback: true }).effortFallback, true);
});

function fixture(t) {
  const store = new MemoryStore();
  const env = {
    HUB_SESSION_SECRET: 'synthetic-summary-test-only-signing-key',
    HUB_MEMBERS_JSON: JSON.stringify(['m1', 'm2', 'm3'].map((memberId, i) => ({
      memberId, displayName: memberId, passcode: 'test-only', role: i ? 'family' : 'owner', allowedHosts: ['h1'],
    }))),
    HUB_HOST_TOKENS_JSON: JSON.stringify({ h1: 'synthetic-host-token-1', h2: 'synthetic-host-token-2' }),
  };
  for (const [key, value] of Object.entries(env)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; });
  }
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());
  const sessions = [
    { sessionId: 's1', memberId: 'm2', hostId: 'h1', isSuperMaster: true, updatedAt: stamp() },
    { sessionId: 's2', memberId: 'm3', hostId: 'h1', updatedAt: stamp() },
    { sessionId: 's3', memberId: 'm2', hostId: 'h1', workspaceId: 'hidden', updatedAt: stamp() },
  ];
  store.sessions = new Map(sessions.map(s => [s.sessionId, s]));
  store.listAgentNodes = async () => [
    { agentId: 'h1', allowedMembers: ['m2', 'm3'], hiddenWorkspaces: { m2: ['hidden'] } },
    { agentId: 'h2', allowedMembers: [] },
  ];
  store.listHosts = async () => [{ hostId: 'h1', lastSeenAt: stamp(),
    lastRecovery: { recoveredAt: stamp(50), reason: 'process_restarted' },
    transportMetrics: { wsReconnectCount: 2, wopened: { buckets: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0] } },
    workspaceTree: ['visible', 'hidden'].map(workspaceId => ({ workspaceId, path: marker,
      git: { remoteHost: 'github.com', repo: `fixture/${workspaceId}` } })) }];
  store.listAnomalies = async () => sessions.map(s => ({ ...s, lastSeenAt: stamp(), message: marker, category: 'client_error' }));
  store.getDeviceRegistry = async () => ({ value: { devices: {
    d1: { deviceId: 'd1', hostId: 'h1', kind: 'stackchan', lastSeenAt: stamp(500), hardwareReachable: true,
      diagnostics, commandTraces: [{ createdAt: stamp(), status: 'completed', ok: true, error: marker }] },
    d2: { deviceId: 'd2', hostId: 'h2', kind: 'camera', lastSeenAt: stamp() },
  } } });
  store.listWorkOrders = async () => [
    { workOrderId: 'w1', status: 'blocked', targetHostId: 'h1', title: marker },
    { workOrderId: marker, status: 'running', configSnapshot: { nodes: { h1: { workspaceId: 'hidden' } } } },
    { workOrderId: marker, status: 'running', targetHostId: 'h2' },
  ];
  const request = async (params, member = 'm2') => {
    const { handleQuickSummary } = require('../src/functions/quickSummary');
    const headers = member.startsWith('h') ? { 'x-hub-host-token': `synthetic-host-token-${member.slice(1)}` }
      : member ? { cookie: `hub_session=${signSessionToken(member)}` } : {};
    return handleQuickSummary({ query: new URLSearchParams({ sessionId: 's1', ...params }), headers });
  };
  return { store, request };
}

test('cookie and owning host only; target ACL before cache; member, role and normalized filters isolate hits', async t => {
  const { request, store } = fixture(t);
  const params = { sections: 'session_stats,device_health' };
  assert.equal((await request(params, '')).status, 401);
  assert.equal((await request(params, 'h2')).status, 403);
  assert.equal((await request({ ...params, sessionId: '' }, 'h1')).status, 400);
  const cold = await request(params, 'h1');
  assert.equal(cold.status, 200);
  assert.equal(cold.jsonBody.cache.hit, false);
  assert.equal((await request({ sections: 'device_health,session_stats' })).jsonBody.cache.hit, true);
  for (const targetSessionId of ['s2', 's3', 'missing']) {
    const { sections, cache } = (await request({ ...params, targetSessionId })).jsonBody;
    assert.equal(sections.session_stats.sectionStatus, 'forbidden');
    assert.equal(sections.device_health.sectionStatus, 'ok');
    assert.equal(cache.hit, false);
  }
  assert.equal((await request(params, 'm3')).jsonBody.sections.session_stats.sectionStatus, 'forbidden');
  assert.equal((await request({ ...params, turns: '3' })).jsonBody.cache.hit, false);
  store.sessions.get('s1').workspaceId = 'hidden';
  assert.equal((await request(params)).jsonBody.sections.session_stats.sectionStatus, 'forbidden');
  for (const bad of [{ preset: 'anything' }, { preset: 'session_stats', turns: '101' },
    { preset: 'model_routing', windowHours: '169' }, { ...params, targetSessionId: 's1!' }]) {
    assert.equal((await request(bad)).status, 400);
  }
});

test('six bounded sections: authorized aggregates only, partial PR outage, no raw labels or history reads', async t => {
  const { store, request } = fixture(t);
  for (let i = 1; i <= 23; i++) {
    await store.appendTelemetryTurn({ sessionId: i > 21 ? `s${i - 20}` : 's1', hostId: 'h1', recordedAt: stamp(i * 1000),
      modelObserved: 'model-1', reasoningEffort: 'high', finishReason: i === 1 ? 'failed' : 'completed',
      effortFallback: i === 1, errorKind: i === 1 ? marker : '', traceId: `${marker}${i}`,
      latencyBreakdown: { ttftMs: i, totalMs: i * 10, toolWaitMs: i * 2 }, toolSummary: { calls: 2 },
      escalationMeta: { mode: 'automatic', triggered: i === 1, fromModel: 'model-0', toModel: 'model-1' } });
  }
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const read = t.mock.method(store, 'getDeviceRegistry');
  const first = (await request({ preset: 'all' })).jsonBody;
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE_FIXTURE/);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 5800);
  assert.equal(read.mock.callCount(), 1);
  const s = first.sections;
  assert.equal(Object.keys(s).length, 6);
  const [device] = s.device_health.devices;
  assert.equal(device.batteryLevel, 72);
  assert.equal(device.tempC, 41);
  assert.equal(device.commandStatus, 'completed');
  assert.ok(device.ageMs >= 0 && device.observedAt);
  assert.equal(device.voiceprints, undefined);
  assert.equal(s.disconnect_trace.hosts[0].transportMetrics.wsReconnectCount, 2);
  assert.equal(s.disconnect_trace.hosts[0].lastRecovery.reason, 'process_restarted');
  assert.equal(s.disconnect_trace.hosts[0].recentAnomalies.length, 1);
  assert.equal(s.disconnect_trace.devices[0].ambientGate.dropped, 2);
  assert.equal(s.session_stats.turns, 20);
  assert.deepEqual(s.session_stats.ttftMs, { p50: 10, p90: 18, p95: 19 });
  assert.equal(s.session_stats.toolCalls, 40);
  assert.equal(s.session_stats.failureRate, 0.05);
  assert.equal(s.model_routing.turns, 21);
  assert.equal(s.model_routing.escalation.triggered, 1);
  assert.equal(s.model_routing.fallback.effort, 1);
  assert.equal(s.voice_e2e.devices[0].ttfaMs.p90, 94);
  assert.equal(s.voice_e2e.devices[0].heavyHandoffs, 1);
  assert.equal(s.work_orders_prs.workOrders.counts.blocked, 1);
  assert.equal(s.work_orders_prs.workOrders.total, 1);
  assert.equal(s.work_orders_prs.sectionStatus, 'unavailable');
  assert.equal(s.work_orders_prs.pullRequests[0].status, 'unavailable');
  await request({ preset: 'all' });
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(read.mock.callCount(), 1, 'healthy sibling sections stay warm during a PR outage');
  assert.equal((await request({ preset: 'device_health' }, 'm1')).jsonBody.sections.device_health.devices
    .find(d => d.deviceId === 'd1').voiceprints.profileCount, 1);
});

function azureFixture(orders = []) {
  const turns = [];
  const rows = orders.map(order => ({
    payloadJson: JSON.stringify(order), listSummaryJson: JSON.stringify(buildWorkOrderListSummary(order)),
  }));
  return Object.assign(Object.create(AzureStorageStore.prototype), {
    async _ensureInit() {},
    sessionsTable: {
      async upsertEntity(row) { turns.push(row); },
      async *listEntities({ queryOptions }) { yield* queryOptions.filter.includes('wo_s1') ? rows : turns; },
    },
  });
}

for (const source of ['memory', 'azure']) {
  test(`${source}: model identities survive ingestion, switches and failure clusters without prefix collisions`, async t => {
    const { store, request } = fixture(t);
    if (source === 'azure') {
      const azure = azureFixture();
      store.appendTelemetryTurn = azure.appendTelemetryTurn.bind(azure);
      store.listTelemetryTurns = azure.listTelemetryTurns.bind(azure);
    }
    const from = 'provider-a/small-v1';
    const to = 'Provider-B/Model+V2:'.padEnd(120, 'x');
    const other = `${to.slice(0, -1)}y`;
    for (const [i, modelObserved] of [to, other, '', 'unsafe label', `${to}z`, 'scheme://invalid'].entries()) {
      await store.appendTelemetryTurn({ sessionId: 's1', hostId: 'h1', traceId: `tr-${i}`, modelObserved,
        modelRequested: i === 2 ? from : '', finishReason: i === 0 ? 'failed' : 'completed',
        escalationMeta: i === 0 ? { mode: 'automatic', triggered: true, fromModel: from, toModel: to } : null });
    }
    const { sections } = (await request({ sections: 'session_stats,model_routing' })).jsonBody;
    assert.deepEqual(sections.session_stats.models, { [to]: 1, [other]: 1, [from]: 1, unknown: 3 });
    assert.deepEqual(sections.model_routing.escalation.switches, [{ from, to, count: 1 }]);
    assert.equal(sections.model_routing.failureClusters[0].model, to);
  });

  test(`${source}: lifecycle overrides stale status before counts and ranking; internal orders are absent`, async t => {
    const { store, request } = fixture(t);
    t.mock.method(globalThis, 'fetch', async () => Response.json([]));
    const at = stamp();
    const closed = [
      { archivedAt: at }, { supersededAt: at }, { supersededBy: 'next' }, { supersededByWorkOrderId: 'next' },
      { autoArchivedReason: 'superseded' }, { verificationStatus: 'superseded' }, { humanResolvedAt: at },
      { stoppedAt: at }, { cancelledAt: at }, { revokedAt: at }, { verificationStatus: 'stopped' },
      { closed: true }, { closedAt: at }, { verificationStatus: 'verified' },
      { mergeState: { status: 'merged' } },
    ];
    const orders = ['blocked', 'queued_blocked', 'escalated', 'queued', 'waiting', 'pending'].flatMap(status =>
      closed.map((patch, i) => ({ workOrderId: `${status}-${i}`, status, updatedAt: at, ...patch })));
    const retired = orders.length;
    orders.push(
      { workOrderId: 'sm_verify_1', status: 'running' },
      { workOrderId: 'legacy_sm_verify_2', status: 'blocked' },
      { workOrderId: 'recovered', status: 'queued', recoveredFromSession: true },
      { workOrderId: 'current', status: 'blocked' },
      { workOrderId: 'queue', status: 'queued' },
      { workOrderId: 'retry', status: 'retrying', supersededBy: 'old-link' },
    );
    const backend = source === 'azure' ? azureFixture(orders) : store;
    if (source === 'memory') store.workOrders.set('s1', new Map(orders.map(o => [o.workOrderId, o])));
    store.listWorkOrders = Object.getPrototypeOf(backend).listWorkOrders.bind(backend);
    for (const member of ['m1', 'm2']) {
      const { workOrders } = (await request({ preset: 'work_orders_prs' }, member)).jsonBody.sections.work_orders_prs;
      assert.deepEqual(workOrders.counts, { active: 1, blocked: 1, pending: 1, closed: retired });
      assert.equal(workOrders.total, retired + 3);
      assert.deepEqual(workOrders.top.map(item => item.id), ['current', 'queue', 'retry']);
    }
  });
}

test('LRU, expiry, role isolation and races with committed mutations', async () => {
  const { summaryCache } = require('../src/lib/quickSummaryCache');
  const store = new MemoryStore();
  const cache = summaryCache(store);
  const read = (id, now = 0, role = 'family') => cache.read([id, role], 'device_health', now, () => ({ sectionStatus: 'ok' }));
  for (let n = 0; n < 128; n++) await read(n);
  assert.equal((await read(0, 1)).hit, true);
  assert.equal((await read(0, 1, 'owner')).hit, false);
  assert.equal((await read(1, 2)).hit, false);
  assert.equal((await read(0, 9999)).hit, true);
  assert.equal((await read(0, 10000)).hit, false);
  const pending = Promise.withResolvers();
  const stale = cache.read([0, 'family'], 'device_health', 20000, () => pending.promise);
  await store.saveDeviceRegistry(undefined, { devices: {} });
  pending.resolve({ sectionStatus: 'ok' });
  await stale;
  assert.equal((await read(0, 20001)).hit, false);
});

test('store writes invalidate their section, upstream failures retry, scope changes reject a formerly visible device', async t => {
  const { store, request } = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json([]));
  const section = async (preset, filters = {}) => (await request({ preset, ...filters })).jsonBody;
  for (const [name, write] of [
    ['session_stats', () => store.appendTelemetryTurn({ sessionId: 's1', finishReason: 'completed' })],
    ['device_health', () => store.saveDeviceRegistry(undefined, { devices: {} })],
    ['disconnect_trace', () => store.upsertHost({ hostId: 'h1', lastSeenAt: stamp() })],
    ['work_orders_prs', () => store.createWorkOrder('s1', { workOrderId: 'w2', status: 'running' })],
    ['work_orders_prs', () => store.mutateWorkOrder('s1', 'w2', () => ({ patch: { status: 'blocked' } }))],
  ]) {
    await section(name);
    assert.equal((await section(name)).cache.hit, true, name);
    await write();
    assert.equal((await section(name)).cache.hit, false, name);
  }
  t.mock.method(store, 'getDeviceRegistry', async () => { throw Error(marker); }, { times: 1 });
  const mixed = { sections: 'device_health,session_stats', deviceId: 'd1' };
  const failed = (await request(mixed)).jsonBody;
  assert.equal(failed.sections.device_health.sectionStatus, 'unavailable');
  assert.equal(failed.sections.session_stats.turns, 1);
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE_FIXTURE/);
  assert.equal((await request(mixed)).jsonBody.sections.device_health.sectionStatus, 'ok');
  store.listAgentNodes = async () => [{ agentId: 'h1', allowedMembers: [] }];
  assert.equal((await request(mixed)).jsonBody.sections.device_health.sectionStatus, 'forbidden');
});

test('hidden repositories are never fetched; CI bound to exact head, not inferred from missing checks', async t => {
  const { request } = fixture(t);
  const sha = 'a'.repeat(40);
  const calls = [];
  const repo = 'fixture/visible';
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    if (url.includes('/check-runs')) return Response.json({ total_count: 0, check_runs: [] });
    return Response.json([{ number: 4, state: 'open', draft: false, title: marker, updated_at: stamp(),
      html_url: `https://github.com/${repo}/pull/4`, base: { ref: 'main', repo: { full_name: repo } },
      head: { ref: marker, sha } }]);
  });
  const read = async repo => (await request({ preset: 'work_orders_prs', repo })).jsonBody.sections.work_orders_prs;
  assert.equal((await read('fixture/hidden')).sectionStatus, 'forbidden');
  assert.equal(calls.length, 0);
  const result = await read(repo);
  assert.equal(result.sectionStatus, 'ok');
  assert.equal(result.pullRequests[0].items[0].ciStatus, 'unknown');
  assert.equal(result.pullRequests[0].items[0].headSha, sha);
  assert.ok(calls[1].includes(`/commits/${sha}/check-runs`));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FIXTURE/);
});

test('strict byte limit preserves parseable status for every selected section on cold and warm reads', async t => {
  const { store, request } = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json([]));
  const { value: { devices: { d1 } } } = await store.getDeviceRegistry();
  store.getDeviceRegistry = async () => ({ value: { devices: Object.fromEntries(Array.from({ length: 10 }, (_, i) =>
    [i, { ...d1, deviceId: `${i}${'x'.repeat(74)}` }])) } });
  const [host] = await store.listHosts();
  store.listHosts = async () => Array.from({ length: 10 }, (_, i) => ({ ...host, hostId: `h${i}` }));
  for (const hit of [false, true]) {
    const { jsonBody } = await request({ preset: 'all' }, 'm1');
    assert.equal(jsonBody.truncated, true);
    assert.equal(jsonBody.cache.hit, hit);
    assert.ok(Buffer.byteLength(JSON.stringify(jsonBody)) <= 5800);
    assert.equal(Object.keys(jsonBody.sections).length, 6);
    assert.ok(Object.values(jsonBody.sections).every(s => s.sectionStatus === 'ok'));
  }
});

test('synthetic three sequential reads vs cold/warm one-call bridge: timings, bytes and store reads', async t => {
  const { buildQuickSummaryTool } = await import('../../adapters/shared/bridge/quick-summary.mjs');
  const { request, store } = fixture(t);
  const read = t.mock.method(store, 'getDeviceRegistry');
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  let calls = 0;
  const tool = buildQuickSummaryTool({
    async _hubApiRequest(method, path) {
      calls++;
      await delay(5);
      const params = new URLSearchParams(path.split('?')[1]);
      const { jsonBody } = await request(Object.fromEntries(params), 'h1');
      return { ok: true, data: jsonBody };
    },
  }, { sessionId: 's1' });
  const sections = ['device_health', 'disconnect_trace', 'voice_e2e'];
  const measure = async (label, inputs) => {
    const start = performance.now();
    const before = read.mock.callCount();
    calls = 0;
    let bytes = 0;
    for (const input of inputs) {
      const data = await tool.execute(input);
      assert.ok(Object.values(data.sections).every(s => s.sectionStatus === 'ok'));
      assert.equal(data.cache.hit, label === 'warm');
      bytes += Buffer.byteLength(JSON.stringify(data));
    }
    const ms = performance.now() - start;
    const reads = read.mock.callCount() - before;
    t.diagnostic(`${label}: ${calls} calls, ${reads} registry reads, ${ms.toFixed(2)} ms, ${bytes} bytes`);
    return { calls, bytes, reads };
  };
  const baseline = await measure('sequential', sections.map(preset => ({ preset })));
  const cold = await measure('cold', [{ sections }]);
  const warm = await measure('warm', [{ sections }]);
  assert.deepEqual([baseline.calls, cold.calls, warm.calls], [3, 1, 1]);
  assert.deepEqual([baseline.reads, cold.reads, warm.reads], [3, 1, 0]);
  assert.ok(cold.bytes < baseline.bytes);
});
