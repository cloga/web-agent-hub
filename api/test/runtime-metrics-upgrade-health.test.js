'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  LATENCY_BUCKETS_MS,
  RING_1M_CAPACITY,
  RING_5M_CAPACITY,
  createHistogram,
  observeHistogram,
  snapshotHistogram,
  sanitizeHistogram,
  createRuntimeMetricsRing,
  formatPrometheusMetrics,
  getHubRuntimeMetricsRing,
  resetHubRuntimeMetricsRingForTest,
} = require('../src/lib/runtimeMetricsRing');
const {
  UPGRADE_STAGES,
  UPGRADE_OUTCOMES,
  sanitizeUpgradeHealth,
  summarizeFleetUpgradeHealth,
} = require('../src/lib/upgradeHealth');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { signSessionToken } = require('../src/lib/auth');
const { handleHostHeartbeat } = require('../src/functions/hosts');
const { handleGetHostTelemetry } = require('../src/functions/hostTelemetry');
const { readFleetHealth } = require('../src/lib/fleetHealth');
const { handleFleetMetrics } = require('../src/functions/runtimeMetrics');

function makeHeaders(map = {}) {
  const entries = Object.entries(map).map(([k, v]) => [k.toLowerCase(), String(v)]);
  return {
    get(name) {
      const target = String(name || '').toLowerCase();
      const found = entries.find(([k]) => k === target);
      return found ? found[1] : null;
    },
    entries() { return entries[Symbol.iterator](); },
    [Symbol.iterator]() { return entries[Symbol.iterator](); },
  };
}

function makeReq({ headers = {}, body = {}, params = {}, query = {}, url = 'https://hub.example.test/api/test' } = {}) {
  const sp = new URLSearchParams(query);
  const fullUrl = sp.toString() ? `${url}?${sp.toString()}` : url;
  return {
    headers: makeHeaders({ 'content-type': 'application/json', ...headers }),
    params,
    query: sp,
    url: fullUrl,
    async json() { return body; },
  };
}

test('Zero-PII ring buffers enforce 24h(1m=1440) and 7d(5m=2016) capacities and exact Eureka latency buckets', () => {
  assert.deepEqual(LATENCY_BUCKETS_MS, [50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000]);
  assert.equal(RING_1M_CAPACITY, 1440);
  assert.equal(RING_5M_CAPACITY, 2016);

  const h = createHistogram();
  for (const ms of [12, 45, 80, 240, 490, 999, 3200, 45000]) {
    observeHistogram(h, ms);
  }
  const snap = snapshotHistogram(h);
  assert.equal(snap.count, 8);
  assert.equal(snap.sumMs, 12 + 45 + 80 + 240 + 490 + 999 + 3200 + 45000);
  assert.equal(snap.buckets[0], 2); // <= 50ms: 12, 45
  assert.equal(snap.buckets[snap.buckets.length - 1], 1); // > 30000ms: 45000
  assert.equal(typeof snap.p50Ms, 'number');
  assert.equal(typeof snap.p95Ms, 'number');
  assert.ok(snap.p95Ms >= snap.p50Ms);

  // Ring buffer capacity caps strictly at 1440 (1m) and 2016 (5m)
  const ring = createRuntimeMetricsRing();
  const baseMs = Date.UTC(2026, 11, 30, 0, 0, 0);
  for (let i = 0; i < 1500; i++) {
    ring.recordHeartbeat({
      adapterType: 'copilot-cli',
      nowMs: baseMs + i * 60_000,
      wopenedMs: [35],
      firstDownMs: [120],
    });
  }
  const summary = ring.snapshot(baseMs + 1500 * 60_000);
  assert.equal(summary.ring1m24h.capacity, 1440);
  assert.equal(summary.ring1m24h.points.length <= 1440, true);
  assert.equal(summary.ring5m7d.capacity, 2016);
  assert.equal(summary.totals.heartbeats, 1500);
  assert.equal(summary.histograms.wopened.count, 1500);
  assert.equal(summary.histograms.firstDown.count, 1500);
});

test('Prometheus exposition enforces strict zero-PII allowlisted labels and rejects/strips account/IP/token/hostId', () => {
  const ring = createRuntimeMetricsRing();
  const nowMs = Date.UTC(2026, 11, 30, 10, 0, 0);
  const fakeToken = ['synthetic', 'bearer', 'secret987654'].join('_');
  const fakeLocalPath = ['/opt', 'private-home', 'alice', 'secret.bin'].join('/');
  ring.recordHeartbeat({
    adapterType: 'copilot-cli',
    nowMs,
    wopenedMs: [40, 320],
    firstDownMs: [95, 1800],
    // Adversarial PII fields that must NEVER leak into Prometheus output
    hostId: 'secret-laptop-alice',
    memberId: 'alice@example.test',
    ip: '198.51.100.42',
    token: fakeToken,
    userAgent: 'Mozilla/5.0 SecretBrowser',
  });
  ring.recordUpgradeTransition({
    adapterType: 'dsh',
    stage: 'apply',
    outcome: 'blocked',
    errorCode: 'EACCES',
    hostId: 'secret-laptop-alice',
    path: fakeLocalPath,
    nowMs,
  });

  const text = formatPrometheusMetrics({
    ringSnapshot: ring.snapshot(nowMs),
    hosts: [
      {
        hostId: 'secret-laptop-alice',
        adapterType: 'copilot-cli',
        online: true,
        updateStatus: { upgradeHealth: { stage: 'commit', outcome: 'committed' } },
      },
      {
        hostId: 'secret-box-bob',
        adapterType: 'dsh',
        online: true,
        updateStatus: { upgradeHealth: { stage: 'apply', outcome: 'blocked', errorCode: 'EACCES' } },
      },
    ],
  });

  assert.match(text, /wah_ws_open_seconds_bucket\{le="0\.05"\}/);
  assert.match(text, /wah_ws_open_seconds_bucket\{le="\+Inf"\} 2/);
  assert.match(text, /wah_ws_first_byte_seconds_count 2/);
  assert.match(text, /wah_upgrade_stage_transitions_total\{adapter="dsh",stage="apply",outcome="blocked",error_code="EACCES"\} 1/);
  assert.match(text, /wah_hosts_online\{adapter="copilot-cli"\} 1/);
  assert.match(text, /wah_hosts_upgrade_in_stage\{adapter="dsh",stage="apply",outcome="blocked"\} 1/);

  // Strict zero-PII assertions
  for (const forbidden of [
    'secret-laptop-alice',
    'secret-box-bob',
    'alice@example.test',
    '198.51.100.42',
    fakeToken,
    'SecretBrowser',
    fakeLocalPath,
    'host_id=',
    'member_id=',
    'email=',
    'ip=',
    'token=',
  ]) {
    assert.equal(text.includes(forbidden), false, `Prometheus output leaked forbidden PII token: ${forbidden}`);
  }
});

test('Staged upgrade health state machine tracks stage->...->commit, blocked(EACCES), restored rollback, and cross-restart persistence', async (t) => {
  assert.ok(UPGRADE_STAGES.includes('stage'));
  assert.ok(UPGRADE_STAGES.includes('drain'));
  assert.ok(UPGRADE_STAGES.includes('apply'));
  assert.ok(UPGRADE_STAGES.includes('handoff'));
  assert.ok(UPGRADE_STAGES.includes('activate'));
  assert.ok(UPGRADE_STAGES.includes('health'));
  assert.ok(UPGRADE_STAGES.includes('register'));
  assert.ok(UPGRADE_STAGES.includes('commit'));
  assert.ok(UPGRADE_OUTCOMES.includes('blocked'));
  assert.ok(UPGRADE_OUTCOMES.includes('restored'));
  assert.ok(UPGRADE_OUTCOMES.includes('committed'));

  const esm = await import(pathToFileURL(path.resolve(__dirname, '../../adapters/shared/upgradeHealth.mjs')).href);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-upgrade-health-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const statePath = path.join(tmpDir, 'upgrade-health.json');

  // 1. Download/stage/apply != committed; only commit marks committed
  const tracker = esm.createUpgradeHealthTracker({ statePath });
  const attemptId = tracker.beginAttempt({ fromVersion: '0.2.150', toVersion: '0.2.154', fromSha: 'a'.repeat(64), toSha: 'b'.repeat(64), trigger: 'automatic' });
  tracker.recordStage('download', 'succeeded');
  tracker.recordStage('verify', 'succeeded');
  tracker.recordStage('stage', 'succeeded');
  tracker.recordStage('drain', 'in_progress');
  assert.equal(tracker.getSnapshot().outcome, 'in_progress');
  assert.equal(tracker.getSnapshot().committedAt, null);

  tracker.recordStage('apply', 'succeeded');
  tracker.recordStage('handoff', 'in_progress');
  assert.notEqual(tracker.getSnapshot().outcome, 'committed');

  // Simulate process restart: a fresh tracker loads persisted statePath and resumes same attemptId
  const trackerAfterRestart = esm.createUpgradeHealthTracker({ statePath });
  assert.equal(trackerAfterRestart.getSnapshot().attemptId, attemptId);
  assert.equal(trackerAfterRestart.getSnapshot().stage, 'handoff');
  trackerAfterRestart.recordStage('activate', 'succeeded');
  trackerAfterRestart.recordStage('health', 'succeeded');
  trackerAfterRestart.recordStage('register', 'succeeded');
  trackerAfterRestart.recordStage('commit', 'committed');
  const committedSnap = trackerAfterRestart.getSnapshot();
  assert.equal(committedSnap.attemptId, attemptId);
  assert.equal(committedSnap.stage, 'commit');
  assert.equal(committedSnap.outcome, 'committed');
  assert.ok(committedSnap.committedAt);

  // 2. EACCES permission error -> outcome=blocked, errorCode=EACCES
  const blockedTracker = esm.createUpgradeHealthTracker({ statePath: path.join(tmpDir, 'blocked.json') });
  blockedTracker.beginAttempt({ fromVersion: '0.2.150', toVersion: '0.2.154' });
  const fakePrivPath = ['/opt', 'private-home', 'alice', 'secret.bin'].join('/');
  const permErr = Object.assign(new Error(`EACCES: permission denied, open ${fakePrivPath}`), { code: 'EACCES' });
  blockedTracker.recordError('apply', permErr);
  const blockedSnap = blockedTracker.getSnapshot();
  assert.equal(blockedSnap.stage, 'apply');
  assert.equal(blockedSnap.outcome, 'blocked');
  assert.equal(blockedSnap.errorCode, 'EACCES');
  assert.equal(JSON.stringify(blockedSnap).includes(fakePrivPath), false, 'must never persist raw local file paths');

  // 3. Automatic rollback -> outcome=restored, distinct from committed
  const rbTracker = esm.createUpgradeHealthTracker({ statePath: path.join(tmpDir, 'rollback.json') });
  const rbAttempt = rbTracker.beginAttempt({ fromVersion: '0.2.150', toVersion: '0.2.154' });
  rbTracker.recordStage('activate', 'in_progress');
  rbTracker.recordRollback({ stage: 'health', errorCode: 'EARLY_EXIT', restoredVersion: '0.2.150' });
  const rbSnap = rbTracker.getSnapshot();
  assert.equal(rbSnap.attemptId, rbAttempt);
  assert.equal(rbSnap.outcome, 'restored');
  assert.equal(rbSnap.errorCode, 'EARLY_EXIT');
  assert.equal(rbSnap.committedAt, null);
  assert.ok(rbSnap.restoredAt);

  // 4. API sanitizer rejects forged stages/PII and computes accurate fleet rollup
  const sanitized = sanitizeUpgradeHealth({
    ...rbSnap,
    stage: 'health',
    errorCode: 'EARLY_EXIT',
    secretLeak: 'should-be-dropped',
    history: [...rbSnap.history, { stage: 'not_a_real_stage', outcome: 'hacked' }],
  });
  assert.equal(sanitized.secretLeak, undefined);
  assert.ok(sanitized.history.every((h) => UPGRADE_STAGES.includes(h.stage)));

  const rollup = summarizeFleetUpgradeHealth([
    { hostId: 'h1', updateStatus: { upgradeHealth: committedSnap } },
    { hostId: 'h2', updateStatus: { upgradeHealth: blockedSnap } },
    { hostId: 'h3', updateStatus: { upgradeHealth: rbSnap } },
  ]);
  assert.equal(rollup.committed, 1);
  assert.equal(rollup.blocked, 1);
  assert.equal(rollup.restored, 1);
  assert.equal(rollup.byStage.apply, 1);
});

test('End-to-end Hub heartbeat -> /api/hosts/telemetry -> /api/fleet/health -> Owner-only /api/fleet/metrics', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  resetHubRuntimeMetricsRingForTest();
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevHostTokens = process.env.HUB_HOST_TOKENS_JSON;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_SESSION_SECRET = 'metrics-e2e-test-secret-0123456789';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'h-cop': 'tok-cop', 'h-dsh': 'tok-dsh' });
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['*'] },
    { memberId: 'kid', displayName: 'Kid', role: 'kid', allowedHosts: ['h-cop'] },
  ]);
  t.after(() => {
    resetStoreForTest(null);
    resetHubRuntimeMetricsRingForTest();
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET; else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevHostTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON; else process.env.HUB_HOST_TOKENS_JSON = prevHostTokens;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON; else process.env.HUB_MEMBERS_JSON = prevMembers;
  });

  await store.saveAgentNode({ agentId: 'h-cop', displayName: 'Home Copilot', adapterType: 'copilot-cli', allowedMembers: ['owner', 'kid'] });
  await store.saveAgentNode({ agentId: 'h-dsh', displayName: 'Home DSH', adapterType: 'dsh', allowedMembers: ['owner'] });

  const sharedMetrics = await import(pathToFileURL(path.resolve(__dirname, '../../adapters/shared/runtimeMetrics.mjs')).href);
  const hostMetrics = sharedMetrics.createHostRuntimeMetrics();
  hostMetrics.recordWsOpen(65);
  hostMetrics.recordFirstDown(180);
  const transportSnapshot = hostMetrics.snapshot();

  const hb1 = await handleHostHeartbeat(makeReq({
    headers: { 'x-hub-host-token': 'tok-cop', 'x-hub-host-id': 'h-cop' },
    body: {
      displayName: 'Home Copilot',
      adapterType: 'copilot-cli',
      version: '0.2.154',
      transportMetrics: transportSnapshot,
      updateStatus: {
        managed: true,
        mode: 'http',
        currentVersion: '0.2.154',
        lastResult: 'updated',
        upgradeHealth: {
          attemptId: 'att-1',
          fromVersion: '0.2.153',
          toVersion: '0.2.154',
          stage: 'commit',
          outcome: 'committed',
          committedAt: new Date().toISOString(),
        },
      },
    },
  }));
  assert.equal(hb1.status, 200);

  const hb2 = await handleHostHeartbeat(makeReq({
    headers: { 'x-hub-host-token': 'tok-dsh', 'x-hub-host-id': 'h-dsh' },
    body: {
      displayName: 'Home DSH',
      adapterType: 'dsh',
      version: '0.2.142',
      updateStatus: {
        managed: true,
        mode: 'http',
        currentVersion: '0.2.142',
        lastResult: 'error',
        upgradeHealth: {
          attemptId: 'att-2',
          fromVersion: '0.2.142',
          toVersion: '0.2.143',
          stage: 'apply',
          outcome: 'blocked',
          errorCode: 'EACCES',
        },
      },
    },
  }));
  assert.equal(hb2.status, 200);

  const ownerCookie = `hub_session=${signSessionToken('owner')}`;
  const kidCookie = `hub_session=${signSessionToken('kid')}`;

  // 1. GET /api/hosts/telemetry surfaces transportMetrics and upgradeHealth
  const telRes = await handleGetHostTelemetry(makeReq({ headers: { cookie: ownerCookie } }));
  assert.equal(telRes.status, 200);
  const copSnap = telRes.jsonBody.hosts.find((h) => h.hostId === 'h-cop');
  const dshSnap = telRes.jsonBody.hosts.find((h) => h.hostId === 'h-dsh');
  assert.equal(copSnap.transportMetrics.wopened.count, 1);
  assert.equal(copSnap.transportMetrics.firstDown.count, 1);
  assert.equal(copSnap.upgradeHealth.stage, 'commit');
  assert.equal(copSnap.upgradeHealth.outcome, 'committed');
  assert.equal(dshSnap.upgradeHealth.stage, 'apply');
  assert.equal(dshSnap.upgradeHealth.outcome, 'blocked');
  assert.equal(dshSnap.upgradeHealth.errorCode, 'EACCES');

  // 2. readFleetHealth surfaces per-host upgradeHealth and fleet rollup
  const fleet = await readFleetHealth({ store, owner: { memberId: 'owner', role: 'owner' } });
  assert.equal(fleet.upgradeHealth.committed, 1);
  assert.equal(fleet.upgradeHealth.blocked, 1);
  assert.equal(fleet.hosts.find((h) => h.hostId === 'h-dsh').upgradeHealth.errorCode, 'EACCES');

  // 3. GET /api/fleet/metrics enforces Owner-only ACL (401/403) and serves JSON + zero-PII Prometheus
  assert.equal((await handleFleetMetrics(makeReq({ url: 'https://hub.example.test/api/fleet/metrics' }))).status, 401);
  assert.equal((await handleFleetMetrics(makeReq({ headers: { cookie: kidCookie }, url: 'https://hub.example.test/api/fleet/metrics' }))).status, 403);

  const jsonMetrics = await handleFleetMetrics(makeReq({
    headers: { cookie: ownerCookie },
    url: 'https://hub.example.test/api/fleet/metrics',
  }));
  assert.equal(jsonMetrics.status, 200);
  assert.equal(jsonMetrics.headers['Cache-Control'], 'no-store');
  assert.equal(jsonMetrics.jsonBody.ok, true);
  assert.equal(jsonMetrics.jsonBody.histograms.wopened.count, 1);
  assert.equal(jsonMetrics.jsonBody.histograms.firstDown.count, 1);
  assert.equal(jsonMetrics.jsonBody.upgradeHealth.blocked, 1);

  const promMetrics = await handleFleetMetrics(makeReq({
    headers: { cookie: ownerCookie },
    query: { format: 'prometheus' },
    url: 'https://hub.example.test/api/fleet/metrics',
  }));
  assert.equal(promMetrics.status, 200);
  assert.match(promMetrics.headers['Content-Type'], /^text\/plain/);
  assert.equal(promMetrics.headers['Cache-Control'], 'no-store');
  assert.match(promMetrics.body, /wah_ws_open_seconds_count 1/);
  assert.match(promMetrics.body, /wah_ws_first_byte_seconds_count 1/);
  assert.equal(promMetrics.body.includes('h-cop'), false, 'hostId must never leak into Prometheus text');
  assert.equal(promMetrics.body.includes('h-dsh'), false, 'hostId must never leak into Prometheus text');

  // 4. Repeated identical heartbeats MUST NOT double-count cumulative histograms or upgrade transitions
  const hb1Repeat = await handleHostHeartbeat(makeReq({
    headers: { 'x-hub-host-token': 'tok-cop', 'x-hub-host-id': 'h-cop' },
    body: {
      displayName: 'Home Copilot',
      adapterType: 'copilot-cli',
      version: '0.2.154',
      transportMetrics: transportSnapshot,
      updateStatus: {
        managed: true,
        mode: 'http',
        currentVersion: '0.2.154',
        lastResult: 'updated',
        upgradeHealth: {
          attemptId: 'att-1',
          fromVersion: '0.2.153',
          toVersion: '0.2.154',
          stage: 'commit',
          outcome: 'committed',
          committedAt: hb1.jsonBody.host.updateStatus.upgradeHealth.committedAt,
          updatedAt: hb1.jsonBody.host.updateStatus.upgradeHealth.updatedAt,
        },
      },
    },
  }));
  assert.equal(hb1Repeat.status, 200);
  const ringAfterRepeat = getHubRuntimeMetricsRing().snapshot();
  assert.equal(ringAfterRepeat.histograms.wopened.count, 1, 'repeated heartbeat must not double-count wopened');
  assert.equal(ringAfterRepeat.histograms.firstDown.count, 1, 'repeated heartbeat must not double-count firstDown');

  // 5. Incremental new WS open on same bootId adds exact delta (+1)
  hostMetrics.recordWsOpen(120, { reconnect: true });
  hostMetrics.recordFirstDown(210);
  await handleHostHeartbeat(makeReq({
    headers: { 'x-hub-host-token': 'tok-cop', 'x-hub-host-id': 'h-cop' },
    body: {
      displayName: 'Home Copilot',
      adapterType: 'copilot-cli',
      version: '0.2.154',
      transportMetrics: hostMetrics.snapshot(),
    },
  }));
  const ringAfterDelta = getHubRuntimeMetricsRing().snapshot();
  assert.equal(ringAfterDelta.histograms.wopened.count, 2);
  assert.equal(ringAfterDelta.histograms.firstDown.count, 2);
  assert.equal(ringAfterDelta.totals.wsReconnects, 1);

  // 6. Regression (P1 #5): repeated identical heartbeats WITHOUT bootId MUST NOT double-count histograms or wsReconnects
  const noBootRing = createRuntimeMetricsRing();
  const noBootSnap = {
    wopened: { buckets: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0], count: 1, sumMs: 25 },
    firstDown: { buckets: [0, 1, 0, 0, 0, 0, 0, 0, 0, 0], count: 1, sumMs: 80 },
    wsOpenedCount: 1,
    wsReconnectCount: 1,
  };
  for (let i = 0; i < 3; i += 1) {
    noBootRing.recordHeartbeat({ hostId: 'h-noboot', adapterType: 'stackchan-gateway', transportMetrics: noBootSnap });
  }
  const nbSummary = noBootRing.snapshot();
  assert.equal(nbSummary.histograms.wopened.count, 1, 'omitted bootId must not double-count wopened');
  assert.equal(nbSummary.histograms.firstDown.count, 1, 'omitted bootId must not double-count firstDown');
  assert.equal(nbSummary.totals.wsReconnects, 1, 'omitted bootId must not double-count wsReconnects');

  // 7. Regression (P1 #3 + Round 2 Blocker 2): StackChan device heartbeat preserves updateStatus.upgradeHealth,
  // feeds ring under adapter="stackchan", AND appears in /api/fleet/metrics JSON rollup + Prometheus live gauge
  const { handlePostDeviceHeartbeat } = require('../src/functions/devices');
  const devHbRes = await handlePostDeviceHeartbeat(makeReq({
    headers: { 'x-hub-host-token': 'tok-cop', 'x-hub-host-id': 'h-cop' },
    body: {
      deviceId: 'sc-gw-1',
      displayName: 'StackChan GW',
      kind: 'stackchan',
      updateStatus: {
        state: 'error',
        currentSha: 'c'.repeat(64),
        upgradeHealth: {
          attemptId: 'upg_sc_1',
          fromVersion: '0.3.1',
          toVersion: '0.3.2',
          stage: 'stage',
          outcome: 'blocked',
          errorCode: 'EACCES',
        },
      },
    },
  }));
  assert.equal(devHbRes.status, 200);
  assert.equal(devHbRes.jsonBody.device.updateStatus.upgradeHealth.stage, 'stage');
  assert.equal(devHbRes.jsonBody.device.updateStatus.upgradeHealth.outcome, 'blocked');

  const fleetJsonWithSc = await handleFleetMetrics(makeReq({
    headers: { cookie: ownerCookie },
    url: 'https://hub.example.test/api/fleet/metrics',
  }));
  assert.equal(fleetJsonWithSc.status, 200);
  assert.equal(fleetJsonWithSc.jsonBody.upgradeHealth.blocked, 2, 'must include both DSH host and StackChan device blocked states');
  assert.equal(fleetJsonWithSc.jsonBody.upgradeHealth.byStage.stage, 1);

  const fleetPromWithSc = await handleFleetMetrics(makeReq({
    headers: { cookie: ownerCookie },
    query: { format: 'prometheus' },
    url: 'https://hub.example.test/api/fleet/metrics',
  }));
  assert.equal(fleetPromWithSc.status, 200);
  assert.match(fleetPromWithSc.body, /wah_upgrade_stage_transitions_total\{adapter="stackchan",stage="stage",outcome="blocked",error_code="EACCES"\} 1/);
  assert.match(fleetPromWithSc.body, /wah_hosts_upgrade_in_stage\{adapter="stackchan",stage="stage",outcome="blocked"\} 1/);
  assert.equal(fleetPromWithSc.body.includes('sc-gw-1'), false, 'deviceId must never leak into Prometheus text');
});

test('WebAgentHubBridge captures wopened/firstDown histograms on WS lifecycle and emits transportMetrics in heartbeat', async (t) => {
  const { WebAgentHubBridge } = await import(pathToFileURL(path.resolve(__dirname, '../../adapters/shared/bridge.mjs')).href);
  const EventEmitter = require('node:events');
  const sentHeartbeats = [];
  let activeWs = null;

  class FakeWebSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 0;
      activeWs = this;
    }
    addEventListener(ev, fn) { this.on(ev, fn); }
    send() {}
    close() { this.readyState = 3; this.emit('close'); }
  }

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'h-ws-test',
    hostToken: 'tok-ws',
    displayName: 'WS Metrics Host',
    adapterType: 'copilot-cli',
    WebSocketImpl: FakeWebSocket,
    fetchImpl: async (url, init) => {
      if (url.endsWith('/api/pubsub/negotiate')) {
        return { ok: true, status: 200, async json() { return { mode: 'webpubsub', url: 'wss://ws.example.test' }; } };
      }
      if (url.endsWith('/api/hosts/heartbeat')) {
        sentHeartbeats.push(JSON.parse(init.body));
        return { ok: true, status: 200, async json() { return { ok: true, pendingTurnCount: 0 }; } };
      }
      return { ok: true, status: 200, async json() { return { ok: true, pendingTurns: [] }; } };
    },
    runner: { async runTurn() { return { text: 'ok' }; } },
    logger: { info() {}, warn() {}, error() {} },
    heartbeatIntervalMs: 60_000,
    wsLivenessCheckIntervalMs: 0,
  });
  t.after(() => bridge.stop());

  await bridge._connect();
  assert.ok(activeWs, 'WebSocket should be created');
  activeWs.readyState = 1;
  activeWs.emit('open');
  activeWs.emit('message', { data: JSON.stringify({ type: 'ack', ackId: 1, success: true }) });
  activeWs.emit('message', { data: JSON.stringify({ type: 'ack', ackId: 2, success: true }) });
  await new Promise((r) => setImmediate(r));

  await bridge.sendHeartbeat({ keepalive: true });
  const latestHb = sentHeartbeats.at(-1);
  assert.ok(latestHb.transportMetrics, 'heartbeat must include transportMetrics');
  assert.equal(latestHb.transportMetrics.wopened.count, 1);
  assert.equal(latestHb.transportMetrics.firstDown.count, 1, 'firstDown recorded once per WS open');
  assert.equal(latestHb.transportMetrics.wsOpenedCount, 1);
});

test('DshHotUpdater emits staged upgradeHealth transitions (blocked, restored, and post-window commit)', async (t) => {
  const zlib = require('node:zlib');
  const crypto = require('node:crypto');
  const { DshHotUpdater, DSH_PLUGIN_MANIFEST_FORMAT, DSH_PLUGIN_BUNDLE_FORMAT } = await import(
    pathToFileURL(path.resolve(__dirname, '../../adapters/dsh-plugin/src/hotUpdater.mjs')).href
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-dsh-uh-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const makeRelease = (version) => {
    const bundleObj = {
      format: DSH_PLUGIN_BUNDLE_FORMAT,
      version,
      entry: 'lib/runtime.mjs',
      files: { 'lib/runtime.mjs': 'export function startRuntime() { return { version: "' + version + '", isBusy: () => false, stop: async () => {} }; }' },
    };
    const rawJson = Buffer.from(JSON.stringify(bundleObj), 'utf8');
    const gz = zlib.gzipSync(rawJson);
    const sha256 = crypto.createHash('sha256').update(gz).digest('hex');
    const uncompressedSha256 = crypto.createHash('sha256').update(rawJson).digest('hex');
    return {
      gz,
      manifest: {
        format: DSH_PLUGIN_MANIFEST_FORMAT,
        version,
        sha256,
        uncompressedSha256,
        bundleUrl: 'https://hub.example.test/releases/dsh-plugin/bundle.bin',
      },
    };
  };

  let currentRel = makeRelease('0.2.150');
  let failImport = false;
  const updater = new DshHotUpdater({
    ctx: {},
    shellVersion: '0.2.143',
    runtimeDir: tmpDir,
    manifestUrl: 'https://hub.example.test/releases/dsh-plugin/manifest.json',
    autoUpdate: true,
    rollbackWindowMs: 120,
    startBaselineRuntime: (_ctx, opts) => ({ version: opts.version, isBusy: () => false, stop: async () => {}, getStatus: opts.getUpdateStatus }),
    importModule: async () => {
      if (failImport) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return { startRuntime: (_ctx, opts) => ({ version: opts.version, isBusy: () => false, stop: async () => {}, getStatus: opts.getUpdateStatus }) };
    },
    fetchImpl: async (url) => {
      if (url.includes('manifest.json')) return { ok: true, status: 200, async json() { return currentRel.manifest; } };
      return { ok: true, status: 200, async arrayBuffer() { return currentRel.gz; } };
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(() => updater.stop());
  updater._startBaselineSync();

  // 1. Successful swap stays in health/in_progress immediately after apply, then commits after rollbackWindowMs
  const okRes = await updater.checkForUpdate({ force: true });
  assert.equal(okRes.updated, true);
  assert.equal(updater.upgradeHealth.getSnapshot().stage, 'health');
  assert.equal(updater.upgradeHealth.getSnapshot().outcome, 'in_progress');
  assert.equal(updater.upgradeHealth.getSnapshot().committedAt, null, 'download/apply alone must not mark committed');

  await new Promise((r) => setTimeout(r, 170));
  const committed = updater.upgradeHealth.getSnapshot();
  assert.equal(committed.stage, 'commit');
  assert.equal(committed.outcome, 'committed');
  assert.ok(committed.committedAt);

  // 2. minShellVersion incompatibility records outcome=blocked, errorCode=INCOMPATIBLE_SHELL
  currentRel = {
    ...makeRelease('0.3.0'),
    manifest: { ...makeRelease('0.3.0').manifest, minShellVersion: '0.3.0' },
  };
  const shellRes = await updater.checkForUpdate({ force: true });
  assert.equal(shellRes.reason, 'shell-upgrade-required');
  assert.equal(updater.upgradeHealth.getSnapshot().outcome, 'blocked');
  assert.equal(updater.upgradeHealth.getSnapshot().errorCode, 'INCOMPATIBLE_SHELL');

  // 3. Broken import with EACCES triggers rollback -> preserves attemptId, versions, history, and exact stage=apply + errorCode=EACCES (P1 #2)
  currentRel = makeRelease('0.2.151');
  failImport = true;
  const rbRes = await updater.checkForUpdate({ force: true });
  assert.equal(rbRes.rolledBack, true);
  const restored = updater.upgradeHealth.getSnapshot();
  assert.equal(restored.outcome, 'restored');
  assert.equal(restored.stage, 'apply');
  assert.equal(restored.errorCode, 'EACCES');
  assert.equal(restored.toVersion, '0.2.151');
  assert.equal(restored.committedAt, null);
  assert.ok(restored.restoredAt);
  assert.ok(restored.history.some((h) => h.stage === 'apply' && h.outcome === 'blocked' && h.errorCode === 'EACCES'));

  // 4. Regression (P1 #4): After a committed upgrade, transient HTTP 503 manifest fetch error MUST NOT clobber committed state
  failImport = false;
  currentRel = makeRelease('0.2.152');
  const okRes2 = await updater.checkForUpdate({ force: true });
  assert.equal(okRes2.updated, true);
  await new Promise((r) => setTimeout(r, 170));
  assert.equal(updater.upgradeHealth.getSnapshot().outcome, 'committed');
  const prevAttemptId = updater.upgradeHealth.getSnapshot().attemptId;
  updater.fetchImpl = async () => ({ ok: false, status: 503, async json() { return {}; } });
  const errPoll = await updater.checkForUpdate({ force: true });
  assert.equal(errPoll.reason, 'error');
  assert.equal(updater.upgradeHealth.getSnapshot().outcome, 'committed', 'manifest poll 503 must not clobber prior committed upgrade');
  assert.equal(updater.upgradeHealth.getSnapshot().attemptId, prevAttemptId);
});

test('CopilotWorkerSupervisor does not falsely commit deferred old release on respawn (P1 #1)', async (t) => {
  const EventEmitter = require('node:events');
  const { CopilotWorkerSupervisor } = await import(
    pathToFileURL(path.resolve(__dirname, '../../adapters/copilot-worker/src/supervisor.mjs')).href
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-cop-uh-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const oldReleaseDir = path.join(tmpDir, 'releases', 'v0.2.150-aaaaaaaa');
  fs.mkdirSync(oldReleaseDir, { recursive: true });
  fs.writeFileSync(path.join(oldReleaseDir, 'worker.mjs'), '// stub', 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'current.json'), JSON.stringify({
    activeReleaseDir: oldReleaseDir,
    version: '0.2.150',
    sha256: 'a'.repeat(64),
    entry: 'worker.mjs',
  }), 'utf8');

  const spawned = [];
  const sup = new CopilotWorkerSupervisor({
    updateMode: 'http',
    runtimeDir: tmpDir,
    manifestUrl: 'https://hub.example.test/releases/copilot-worker/manifest.json',
    autoUpdate: true,
    byTurnDrain: false,
    rollbackWindowMs: 50,
    restartBaseDelayMs: 10,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() { return { version: '0.2.155', sha256: 'b'.repeat(64), bundleUrl: 'bundle.bin' }; },
    }),
    spawnImpl: () => {
      const child = new EventEmitter();
      child.connected = true;
      child.send = (msg) => {
        if (msg?.type === 'status') {
          queueMicrotask(() => child.emit('message', { type: 'status', activeTurns: 1, queuedTurns: 0, sessionIds: ['s_1'], turns: [{ sessionId: 's_1', idleMs: 0 }] }));
        }
      };
      child.kill = () => { child.connected = false; child.emit('exit', 0, null); };
      spawned.push(child);
      return child;
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(() => sup.stop());

  sup.restartBaseDelayMs = 15;
  sup._spawnWorker();
  const deferred = await sup.checkForUpdate();
  assert.equal(deferred.status, 'deferred');
  assert.equal(sup.upgradeHealth.getSnapshot().outcome, 'deferred');

  // Old worker exits and respawns -> MUST NOT commit old release as v0.2.155 or v0.2.150
  spawned[0].emit('exit', 1, null);
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(spawned.length >= 2, 'old worker should have respawned');
  assert.equal(sup.upgradeHealth.getSnapshot().outcome, 'deferred', 'respawning old release must never mark deferred upgrade committed');
  assert.equal(sup.upgradeHealth.getSnapshot().committedAt, null);
});
