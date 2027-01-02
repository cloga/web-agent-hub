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

test('device_health distinguishes fresh gateway, hardware telemetry and stale battery observations', async t => {
  const { store, request } = fixture(t);
  const registry = await store.getDeviceRegistry();
  const [row] = Object.values(registry.value.devices);
  const telemetryUpdatedAt = stamp(60_000);
  const batteryUpdatedAt = stamp(1_800_000);
  row.diagnostics = { hardwareHealth: {
    updatedAt: stamp(), telemetryUpdatedAt, batteryUpdatedAt, batteryAgeMs: 0, batteryStale: false,
    battery: { level: 8, charging: false, voltageMv: 3560 }, uptimeS: 420,
  } };
  store.getDeviceRegistry = async () => registry;
  const [device] = (await request({ sections: 'device_health' })).jsonBody.sections.device_health.devices;
  assert.equal(device.observedAt, row.lastSeenAt);
  assert.equal(device.hardwareObservedAt, telemetryUpdatedAt);
  assert.equal(device.hardwareAgeMs - device.ageMs, Date.parse(row.lastSeenAt) - Date.parse(telemetryUpdatedAt));
  assert.equal(device.hardwareStale, false);
  assert.equal(device.batteryUpdatedAt, batteryUpdatedAt);
  assert.equal(device.batteryAgeMs - device.hardwareAgeMs, 1_740_000);
  assert.equal(device.batteryStale, true);
  assert.deepEqual([device.batteryLevel, device.charging, device.batteryVoltageMv, device.uptimeS], [8, false, 3560, 420]);
});

test('device_health ages legacy hardware at read time, never from gateway lastSeenAt', () => {
  const { deviceSection } = require('../src/lib/quickSummaryLive');
  const now = Date.now();
  const read = hardwareHealth => deviceSection('device_health', [
    { lastSeenAt: new Date(now).toISOString(), diagnostics: { hardwareHealth } },
  ], { member: {}, query: {}, now }).devices[0];
  const legacy = read({ updatedAt: new Date(now - 300_001).toISOString(), batteryLevel: 0 });
  assert.equal(legacy.hardwareStale, true);
  assert.equal(legacy.batteryAgeMs, 300_001);
  assert.equal(legacy.batteryStale, true);
  const empty = read(null);
  assert.equal(empty.hardwareObservedAt, null);
  assert.equal(empty.batteryAgeMs, null);
  assert.equal(empty.batteryStale, false);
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

const preset = 'work_orders_prs';
const sensitive = 'Bearer sampleValue ghp_fake sk-test eyJfake.test.value password=unsafe secret="a b" token=unsafe'
  + ' 192.168.1.2 10.0.0.9 172.31.0.5 127.0.0.1 ::1 a@example.invalid';
const leaks = /PRIVATE_FIXTURE|sampleValue|ghp_|sk-test|eyJfake|unsafe|a b|192\.168|10\.0\.0|172\.31|127\.0|::1|example\.invalid/i;

test('one scoped bridge GET lists all 16 blocked orders newest-first and redacts before filtering', async t => {
  const { store, request } = fixture(t);
  const { buildQuickSummaryTool } = await import('../../adapters/shared/bridge/quick-summary.mjs');
  t.mock.method(globalThis, 'fetch', async () => Response.json([]));
  const blocked = Array.from({ length: 16 }, (_, i) => ({
    workOrderId: `wo_${i}`, status: 'blocked', updatedAt: stamp((16 - i) * 1000), targetHostId: 'h1',
    title: `Queue ${i}\n${sensitive}`, escalationMeta: { whyNotSelfHealable: `Paused ${sensitive}` },
    prompt: marker, nodes: { h1: { resultPreview: marker } }, projectRepo: { repo: 'fixture/visible' },
  }));
  store.sessions.set('room', { sessionId: 'room', kind: 'room', memberId: 'm2' });
  store.listWorkOrders = async id => id === 'room' ? blocked.slice(8) : [
    ...blocked.slice(0, 8), { workOrderId: 'finished', status: 'completed', closed: true },
    { workOrderId: marker, status: 'blocked', targetHostId: 'h2' },
    { workOrderId: marker, status: 'blocked', queuedDispatchSpec: { targetHostId: 'h1', workspaceId: 'hidden' } },
  ];
  const get = t.mock.fn(async (method, path) => {
    assert.equal(method, 'GET');
    const { jsonBody } = await request(Object.fromEntries(new URL(path, 'https://hub.invalid').searchParams), 'h1');
    return { ok: true, data: jsonBody };
  });
  const tool = buildQuickSummaryTool({ _hubApiRequest: get }, { sessionId: 's1', turnId: 't1' });
  const result = await tool.execute({ preset, workOrderStatus: 'blocked', limit: 20 });
  assert.equal(get.mock.callCount(), 1);
  const orders = result.sections[preset].workOrders;
  assert.equal(orders.counts.blocked, 16);
  assert.equal(orders.matched, 16);
  assert.equal(orders.truncated, false);
  assert.deepEqual(orders.items.map(i => i.id), blocked.map(o => o.workOrderId).reverse());
  assert.equal(orders.oldestBlocked, blocked[0].updatedAt);
  assert.match(orders.items[0].title, /^Queue 15/);
  assert.match(orders.items[0].blocker, /^Paused/);
  assert.doesNotMatch(JSON.stringify(result), leaks);
  const read = async filters => (await request({ preset, ...filters })).jsonBody.sections[preset].workOrders;
  assert.equal((await read({ workOrderStatus: 'blocked' })).items.length, 10);
  assert.deepEqual((await read({ query: 'quEUE\x00 11' })).items.map(i => i.id), ['wo_11']);
  assert.equal((await read({ query: 'unsafe' })).matched, 0);
  assert.equal((await read({ query: 'FIXTURE/Visible' })).matched, 16);
  assert.deepEqual((await read({ workOrderStatus: 'closed' })).items.map(i => i.id), ['finished']);
});

test('detail byte budget preserves 20 multibyte titles and blockers on cold and warm responses', async t => {
  const { store, request } = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json([]));
  store.listWorkOrders = async () => Array.from({ length: 21 }, (_, i) => ({
    workOrderId: `wo_${i}`, status: 'blocked', updatedAt: stamp(i * 1000),
    title: '标题'.repeat(80), error: '阻塞'.repeat(80), projectRepo: 'fixture/visible',
  }));
  for (const hit of [false, true]) {
    const { jsonBody } = await request({ preset, workOrderStatus: 'blocked', limit: 20 });
    const { workOrders } = jsonBody.sections[preset];
    assert.equal(jsonBody.cache.hit, hit);
    assert.equal(workOrders.matched, 21);
    assert.equal(workOrders.items.length, 20);
    assert.ok(workOrders.items.every(item => item.title && item.blocker));
    assert.equal(workOrders.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(jsonBody)) <= 12000);
  }
});

test('exact order detail and keyword lookup enforce session, target and workspace ACLs without disclosing misses', async t => {
  const { store, request } = fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json([]));
  const order = { workOrderId: 'task.1', title: 'Build', status: 'running', targetHostId: 'h1',
    updatedAt: stamp(), summary: `Ready ${sensitive}`, verificationStatus: 'verifying',
    configSnapshot: { projectRepo: { repo: 'fixture/visible' } }, deliveryEvidence: { prNumber: 917 },
    prompt: marker, verificationEvidence: marker, appends: [{ result: marker }] };
  store.sessions.set('project', { sessionId: 'project', memberId: 'm1', sessionRole: 'project_coordinator' });
  const entries = [
    order, { ...order, workOrderId: 'hidden', workspaceId: 'hidden', title: marker },
    { ...order, workOrderId: 'foreign', targetHostId: 'h2', title: marker },
    { ...order, workOrderId: 'hidden-repo', configSnapshot: { projectRepo: 'fixture/hidden' }, title: marker },
  ];
  store.workOrders.set('s1', new Map(entries.map(o => [o.workOrderId, o])));
  store.workOrders.set('project', new Map([['project-order', { ...order, workOrderId: 'project-order' }]]));
  store.listWorkOrders = MemoryStore.prototype.listWorkOrders.bind(store);
  const read = async (filters, member) => (await request({ preset, ...filters }, member)).jsonBody.sections[preset];
  const { workOrders: { detail } } = await read({ workOrderId: 'task.1' });
  assert.equal(detail.id, 'task.1');
  assert.equal(detail.status, 'active');
  assert.equal(detail.verificationStatus, 'verifying');
  assert.equal(detail.prNumber, 917);
  assert.match(detail.summary, /^Ready/);
  assert.doesNotMatch(JSON.stringify(detail), leaks);
  for (const query of ['TASK.1', '#917']) {
    assert.deepEqual((await read({ query })).workOrders.items.map(i => i.id), ['task.1']);
  }
  const missing = await read({ workOrderId: 'absent' });
  assert.equal(missing.workOrders.detail, null);
  assert.deepEqual(await read({ workOrderId: 'hidden' }), missing);
  assert.deepEqual(await read({ workOrderId: 'foreign' }), missing);
  assert.deepEqual(await read({ workOrderId: 'hidden-repo' }), missing);
  assert.doesNotMatch(JSON.stringify(missing), /Build|PRIVATE_FIXTURE/);
  assert.equal((await read({ workOrderId: 'project-order' }, 'm1')).workOrders.detail.id, 'project-order');
  const before = fetch.mock.callCount();
  assert.equal((await read({ repo: 'fixture/hidden', includeDetails: 1 })).sectionStatus, 'forbidden');
  assert.equal(fetch.mock.callCount(), before);
  const originalNodes = await store.listAgentNodes();
  originalNodes[0].hiddenWorkspaces.m2.push('visible');
  store.listAgentNodes = async () => originalNodes;
  assert.equal((await read({ repo: 'fixture/visible', includeDetails: 1 })).sectionStatus, 'forbidden');
  assert.equal(fetch.mock.callCount(), before);
});

test('activity ranks only accessible repositories; exact PR outside the first page uses its own head and no raw fields', async t => {
  const { store, request } = fixture(t);
  const [host] = await store.listHosts();
  store.listHosts = async () => [{ ...host, workspaceTree: ['a', 'b', 'z', 'hidden'].map(workspaceId => ({
    workspaceId, path: marker, git: { remoteHost: 'github.com', repo: `fixture/${workspaceId}` },
  })) }];
  store.listWorkOrders = async () => ['hidden', 'a', 'z', 'b'].map((workspaceId, i) => ({
    workOrderId: `task-${i}`, status: 'running', updatedAt: stamp(i * 10000), title: marker,
    targetHostId: workspaceId === 'a' ? 'h2' : 'h1', workspaceId,
    configSnapshot: { projectRepo: `fixture/${workspaceId}` },
  }));
  const calls = [];
  const sha = 'b'.repeat(40);
  const at = stamp();
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    if (url.includes('/check-runs')) return Response.json({ total_count: 1,
      check_runs: [{ name: marker, head_sha: sha, status: 'completed', conclusion: 'success' }] });
    const repo = url.split('/repos/')[1].split('/pulls')[0];
    const exact = url.endsWith('/pulls/917');
    const pr = { number: exact ? 917 : 1, title: `Build ${sensitive}`, state: exact ? 'closed' : 'open',
      draft: false, updated_at: at, html_url: `https://github.com/${repo}/pull/${exact ? 917 : 1}`,
      base: { ref: 'main', repo: { full_name: repo } }, head: { ref: marker, sha }, user: { login: marker } };
    return Response.json(exact ? pr : [pr]);
  });
  const read = async filters => (await request({ preset, ...filters })).jsonBody.sections[preset];
  const compact = await read({ prState: 'open' });
  assert.deepEqual(compact.pullRequests.map(r => r.repo), ['fixture/z', 'fixture/b']);
  assert.doesNotMatch(JSON.stringify(compact), /Build|PRIVATE_FIXTURE/);
  assert.ok(calls.every(url => !url.includes('/hidden/')));
  const snapshot = await read({ repo: 'fixture/z', prNumber: 917, prState: 'all' });
  assert.equal(snapshot.sectionStatus, 'ok');
  const [pr] = snapshot.pullRequests[0].items;
  assert.deepEqual([pr.number, pr.state, pr.isDraft, pr.updatedAt, pr.headSha, pr.ciStatus, pr.ciSummary.passed],
    [917, 'closed', false, at, sha, 'passed', 1]);
  assert.match(pr.title, /^Build/);
  assert.doesNotMatch(JSON.stringify(pr), leaks);
  assert.ok(calls.at(-1).endsWith(`/commits/${sha}/check-runs?per_page=30&filter=latest`));
  assert.equal((await read({ repo: 'fixture/z', includeDetails: 1 })).pullRequests[0].items[0].state, 'open');
});

test('token boundaries preserve ordinary IDs, repo names, searchable text and PR titles without exposing tokens', async t => {
  const { store, request } = fixture(t);
  const repo = 'fixture/task-board';
  const text = 'task-1 disk-usage risk-level keyJson';
  const title = `${text} (sk-fake) ghp_fake eyJfake.test.value`;
  const [host] = await store.listHosts();
  host.workspaceTree[0].git.repo = repo;
  store.listHosts = async () => [host];
  store.workOrders.set('s1', new Map(text.split(' ').map(workOrderId => [workOrderId,
    { workOrderId, title, status: 'blocked', error: title, projectRepo: repo, summary: title }])));
  store.listWorkOrders = MemoryStore.prototype.listWorkOrders.bind(store);
  t.mock.method(globalThis, 'fetch', async url => url.includes('/check-runs')
    ? Response.json({ total_count: 0, check_runs: [] })
    : Response.json([{ number: 9, title, state: 'open', draft: false, updated_at: stamp(),
      html_url: `https://github.com/${repo}/pull/9`, base: { ref: 'main', repo: { full_name: repo } },
      head: { ref: 'feature', sha: 'd'.repeat(40) } }]));
  const read = async filters => (await request({ preset, ...filters })).jsonBody.sections[preset];
  const section = await read({ query: 'keyJson', repo });
  assert.equal(section.sectionStatus, 'ok');
  assert.deepEqual(section.workOrders.items.map(i => i.id).sort(), text.split(' ').sort());
  assert.ok(section.workOrders.items.every(i => i.repo === repo && i.title.startsWith(text) && i.blocker.startsWith(text)));
  assert.ok(section.pullRequests[0].items[0].title.startsWith(text));
  assert.doesNotMatch(JSON.stringify(section), /sk-fake|ghp_fake|eyJfake/);
  const { detail } = (await read({ workOrderId: 'task-1' })).workOrders;
  assert.ok(detail.summary.startsWith(text));
  assert.doesNotMatch(JSON.stringify(detail), /sk-fake|ghp_fake|eyJfake/);
});

test('compact order IDs use the same token boundary as detailed lists, including warm reads', async t => {
  const { store, request } = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json([]));
  store.listWorkOrders = async () => ['sk-fake', 'ghp_fake', 'eyJfake.test.value', 'task-42'].map(workOrderId =>
    ({ workOrderId, status: 'blocked', targetHostId: 'h1' }));
  for (const hit of [false, true]) {
    const { jsonBody } = await request({ preset });
    assert.equal(jsonBody.cache.hit, hit);
    assert.deepEqual(jsonBody.sections[preset].workOrders.top, [{ id: 'task-42', status: 'blocked' }]);
    assert.doesNotMatch(JSON.stringify(jsonBody), /sk-fake|ghp_fake|eyJfake/);
  }
});

test('repository normalization cannot turn a token into a fetchable or visible name', async t => {
  const { store, request } = fixture(t);
  const repo = 'fixture/eyJfake.test.value';
  const [host] = await store.listHosts();
  host.workspaceTree[0].git.repo = repo;
  store.listHosts = async () => [host];
  store.listWorkOrders = async () => [{ workOrderId: 'task-42', status: 'blocked', projectRepo: repo }];
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json([]));
  const { jsonBody } = await request({ preset, includeDetails: 1 });
  assert.equal(fetch.mock.callCount(), 0);
  assert.doesNotMatch(JSON.stringify(jsonBody), /eyjfake/i);
  assert.equal((await request({ preset, repo, includeDetails: 1 })).jsonBody.sections[preset].sectionStatus, 'forbidden');
});

test('an exact PR hit is cacheable across a sibling PR miss, but not across CI, auth or transport failures', async t => {
  const { store, request } = fixture(t);
  const [host] = await store.listHosts();
  host.workspaceTree.push({ workspaceId: 'other', path: marker, git: { remoteHost: 'github.com', repo: 'fixture/other' } });
  store.listHosts = async () => [host];
  store.listWorkOrders = async () => [];
  const sha = 'd'.repeat(40);
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    const repo = url.split('/repos/')[1].split(/\/(?:pulls|commits)\//)[0];
    if (url.includes('/check-runs')) {
      if (repo === 'fixture/other') return new Response(null, { status: 404 });
      return Response.json({ total_count: 1, check_runs: [{ head_sha: sha, status: 'completed', conclusion: 'success' }] });
    }
    const number = Number(url.split('/').at(-1));
    if (number === 4 || (repo === 'fixture/other' && number !== 3)) {
      return new Response(null, { status: number === 2 ? 503 : number === 5 ? 403 : 404 });
    }
    return Response.json({ number, title: 'Example', state: 'open', draft: false, updated_at: stamp(),
      html_url: `https://github.com/${repo}/pull/${number}`, base: { ref: 'main', repo: { full_name: repo } },
      head: { ref: 'feature', sha } });
  });
  const read = async (prNumber, filters) => (await request({ preset, prNumber, ...filters })).jsonBody;
  const result = (await read(1)).sections[preset];
  assert.equal(result.sectionStatus, 'ok');
  assert.equal(result.repoCount, 2);
  assert.deepEqual(result.pullRequests.flatMap(r => r.items.map(p => [r.repo, p.number, p.ciStatus])),
    [['fixture/visible', 1, 'passed']]);
  assert.equal((await read(1)).cache.hit, true);
  assert.equal(fetch.mock.callCount(), 3);
  for (const [prNumber, filters] of [[2], [3], [4], [5], [1, { repo: 'fixture/other' }]]) {
    assert.equal((await read(prNumber, filters)).sections[preset].sectionStatus, 'unavailable');
    assert.equal((await read(prNumber, filters)).cache.hit, false);
  }
});

test('detail query validation rejects malformed or out-of-range filters before loading data', async t => {
  const { request } = fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json([]));
  for (const filters of [{ workOrderStatus: 'running' }, { workOrderId: '../w' }, { workOrderId: 'a'.repeat(81) },
    { query: 'a'.repeat(65) }, { query: '\x00' }, { limit: 0 }, { limit: 21 }, { limit: '1.5' },
    { prState: 'merged' }, { prNumber: 0 }, { prNumber: 1000000 }, { prNumber: '1e2' },
    { sourceTurnId: 'bad id' }, { includeDetails: 2 }]) {
    assert.equal((await request({ preset, ...filters })).status, 400, JSON.stringify(filters));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

function voiceFixture(t) {
  const { store, request } = fixture(t);
  const { summaryCache } = require('../src/lib/quickSummaryCache');
  const read = t.mock.method(summaryCache(store), 'read');
  t.mock.method(globalThis, 'fetch', async () => Response.json([]));
  const device = { deviceId: 'd1', kind: 'stackchan', authorizedGrant: { memberId: 'm1', allowedSessionId: 'voice' },
    desiredConfig: { ownerProfileId: 'p1', voiceprintMinScore: 0.68, voiceprintAutoReadonlyHandoff: false },
    diagnostics: { voiceprints: { ownerProfileId: 'p1' } } };
  store.getDeviceRegistry = async () => ({ value: { devices: { d1: device } } });
  const session = { sessionId: 'voice', hostId: 'h1', memberId: 'm1' };
  store.sessions.set('voice', session);
  const activate = turnId => {
    const e = { sourceSessionId: 'voice', sourceTurnId: turnId, deviceId: 'd1', profileId: 'p1',
      boundMemberId: 'owner', matched: true, reason: 'matched', multiSpeaker: false, stickyUsed: false,
      complete: true, hasEarlierAudio: false, segmentCount: 1,
      score: 0.65, effectiveMinScore: 0.6, secondBestScore: 0.4, margin: 0.25, minMargin: 0.1,
      rejectionReason: 'disabled', verifiedAt: stamp(5000) };
    session.turnVoiceprintAttestations = { [turnId]: e };
    session.queueActiveTurns = { [turnId]: { hostId: 'h1' } };
    store.messages.set('voice', [{ role: 'user', turnId, executionMode: 'readonly' }]);
    return e;
  };
  const params = { preset, sessionId: 'voice', workOrderStatus: 'blocked' };
  const get = async (filters, base = params) => (await request({ ...base, ...filters }, 'h1')).jsonBody;
  const denied = async (filters, base) => {
    const n = read.mock.callCount();
    const body = await get(filters, base);
    assert.deepEqual(body.sections[preset], { sectionStatus: 'forbidden', code: 'VOICEPRINT_REQUIRED' });
    assert.equal(read.mock.callCount(), n);
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE_FIXTURE/);
  };
  return { store, request, params, device, session, activate, get, denied };
}

test('voice session hints never replace the matching live device grant, even after a cached read', async t => {
  const { device, session, activate, get, denied } = voiceFixture(t);
  activate('t1');
  assert.equal((await get()).sections[preset].sectionStatus, 'ok');
  device.authorizedGrant = { memberId: 'm1', createdSessionId: 'voice', allowedHostId: 'h1' };
  assert.equal((await get()).cache.hit, true);
  const grant = device.authorizedGrant;
  for (const kind of ['camera', undefined, '']) {
    device.kind = kind;
    await denied();
  }
  device.kind = 'stackchan';
  delete device.authorizedGrant;
  for (const hint of ['activeSession', 'computeBinding']) {
    for (const source of [device.desiredConfig, device]) {
      source[hint] = { sessionId: 'voice' };
      await denied();
      delete source[hint];
    }
  }
  await denied();
  session.queueActiveTurns = {};
  await denied({ sourceTurnId: 't1' });
  activate('t1');
  device.desiredConfig.activeSession = { sessionId: 'voice' };
  for (const change of [{ memberId: 'm2' }, { allowedHostId: 'h2' }, { createdSessionId: 'other' },
    { revoked: true }, { revokedAt: stamp() }]) {
    device.authorizedGrant = { ...grant, ...change };
    await denied();
  }
  session.phaseProfile = 'stackchan';
  device.authorizedGrant = null;
  await denied();
});

test('voice details reject incomplete, stitched, missing and malformed audio coverage before a warm read', async t => {
  const { session, activate, get, denied } = voiceFixture(t);
  const e = activate('t1');
  assert.equal((await get()).sections[preset].sectionStatus, 'ok');
  for (const change of [{ complete: false }, { complete: undefined }, { hasEarlierAudio: true }, { hasEarlierAudio: undefined },
    ...[0, -1, 1.5, '1', 9, null, undefined].map(segmentCount => ({ segmentCount })),
    { rejectionReason: 'unsafe_audio' }]) {
    session.turnVoiceprintAttestations.t1 = { ...e, ...change };
    await denied({ sourceTurnId: 't1' });
  }
  session.turnVoiceprintAttestations.t1 = { ...e, segmentCount: 8 };
  assert.equal((await get()).cache.hit, true);
  session.queueActiveTurns.t1.completedAt = stamp();
  await denied();
});

test('a single enrolled voice still requires valid device margin settings before cache access', async t => {
  const { session, activate, get, denied } = voiceFixture(t);
  const e = { ...activate('t1'), secondBestScore: null, margin: null };
  session.turnVoiceprintAttestations.t1 = e;
  assert.equal((await get()).sections[preset].sectionStatus, 'ok');
  for (const minMargin of [null, undefined, -1, 3, '0.1']) {
    session.turnVoiceprintAttestations.t1 = { ...e, minMargin };
    await denied();
  }
});

test('voice checks the current owner turn before any cache access, independent of handoff consent and floor', async t => {
  const { store, request, params, device, session, activate, get, denied } = voiceFixture(t);
  assert.equal((await request(params, 'm1')).jsonBody.sections[preset].workOrders.items[0].title, marker);
  await denied();
  for (const filters of [{ query: 'status' }, { prNumber: 1 }, { prState: 'closed' }, { workOrderId: 'w1' },
    { includeDetails: 1, preset: 'all' }]) {
    await denied(filters, { preset, sessionId: 'voice' });
  }
  activate('t1');
  assert.equal((await get({ sourceTurnId: 't1' })).cache.hit, true);
  const valid = activate('t2');
  assert.equal((await get({ sourceTurnId: 't2' })).cache.hit, true);
  assert.equal((await get()).cache.hit, true);
  await denied({ sourceTurnId: 't1' });
  for (const change of [{ matched: false }, { stickyUsed: true }, { multiSpeaker: true }, { reason: 'sticky_followup' },
    { profileId: '' }, { deviceId: 'other' }, { sourceTurnId: 't1' }, { sourceSessionId: 's1' }, { boundMemberId: 'other' },
    { score: 0.59 }, { effectiveMinScore: null }, { margin: 0.01 }, { secondBestScore: undefined },
    { rejectionReason: 'invalid_competitor', secondBestScore: null }, { verifiedAt: stamp(300001) }, { verifiedAt: stamp(-60000) }]) {
    session.turnVoiceprintAttestations.t2 = { ...valid, ...change };
    await denied();
  }
  session.turnVoiceprintAttestations.t2 = { ...valid, secondBestScore: null, margin: null };
  assert.equal((await get()).cache.hit, true);
  for (const patch of [{ t2: { cancelRequestedAt: stamp() } }, { t2: { callbackWake: true } }, { t2: {}, t3: {} }, {}]) {
    session.queueActiveTurns = patch;
    await denied({ sourceTurnId: 't2' });
  }
  activate('t2');
  for (const patch of [{ executionMode: 'no_tools' }, { chiefReadonly: true }, { turnId: 'other' }]) {
    store.messages.set('voice', [{ role: 'user', turnId: 't2', ...patch }]);
    await denied();
  }
  activate('t2');
  session.archivedAt = stamp();
  await denied();
  delete session.archivedAt;
  device.diagnostics.voiceprints.ownerProfileId = 'p2';
  await denied();
  device.diagnostics.voiceprints.ownerProfileId = 'p1';
  session.memberId = 'm2';
  await denied();
  session.memberId = 'm1';
  session.phaseProfile = 'stackchan';
  device.authorizedGrant.allowedSessionId = 's2';
  await denied();
  store.getDeviceRegistry = async () => { throw Error(marker); };
  await denied();
  assert.equal((await request({ preset, sessionId: 'voice' }, 'h1')).jsonBody.sections[preset].sectionStatus, 'ok');
});
