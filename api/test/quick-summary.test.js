'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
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
  assert.equal(read.mock.callCount(), 2);
  assert.equal((await request({ preset: 'device_health' }, 'm1')).jsonBody.sections.device_health.devices
    .find(d => d.deviceId === 'd1').voiceprints.profileCount, 1);
});
