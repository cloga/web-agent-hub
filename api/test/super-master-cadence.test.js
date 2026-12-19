'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { METAMONITOR_STATE_KEY } = require('../src/lib/factoryMetamonitor');
const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
const { MemoryStore } = require('../src/lib/store');
const { saveHubMemory } = require('../src/lib/hubMemory');
const { runSuperMasterCadence, getSuperMasterCadence, setSuperMasterCadence } = require('../src/lib/superMasterCadence');
const { captureTelemetryBaseline, loadTelemetryFlywheel } = require('../src/lib/telemetryFlywheel');
require('../src/functions/hosts');
const { dispatchAutomaticWorkOrder } = require('../src/functions/sessions');
Module._load = originalLoad;
const NOW = Date.parse('2026-12-12T00:00:00Z');
const member = { memberId: 'cadence-member', role: 'family', allowedHosts: ['h1'] };
async function fixture() {
  const store = new MemoryStore();
  for (const sessionId of ['sm_a', 'sm_b']) {
    await store.createSession({ sessionId, hostId: 'h1', memberId: member.memberId, isSuperMaster: true });
  }
  await healthyHost(store, 'h1', member.memberId);
  return store;
}
async function healthyHost(store, hostId, memberId) {
  await store.saveAgentNode({ agentId: hostId, adapterType: 'copilot-cli', allowedMembers: [memberId] });
  await store.upsertHost({
    hostId, adapterType: 'copilot-cli', version: '99.0.0',
    controlPlane: { sdkAvailable: true, readonlyCapable: true, autoUpdateEnabled: true },
    workspaceTree: [{ workspaceId: 'ws', path: 'C:\\work\\repo', git: { repo: 'org/repo', pushHealth: 'ok' } }],
  });
  store.hosts.get(hostId).lastSeenAt = new Date(NOW).toISOString();
}
const successfulDispatch = async () => ({ status: 201, jsonBody: { workOrder: { workOrderId: 'wo_dispatched' } } });
const tick = (args) => runSuperMasterCadence({ dispatch: successfulDispatch, ...args });

async function assertPopulatedDreamingPrompt(withReview) {
  const store = await fixture();
  const owner = { ...member, role: 'owner' };
  const nowMs = Date.now() + 1000;
  const earlier = (ms) => new Date(nowMs - ms).toISOString();
  const host = store.hosts.get('h1');
  host.lastSeenAt = earlier(1000);
  host.workspaceTree[0].git.remoteHost = 'github.com';
  for (const id of ['sm_a', 'sm_b']) store.sessions.get(id).createdAt = earlier(3600000);
  await setSuperMasterCadence({ store, member: owner, settings: { daily_proactive: false } });
  const manual = await loadTelemetryFlywheel({ store, member: owner, nowMs: nowMs - 60000 });
  await captureTelemetryBaseline(store, manual, 'manual');
  await store.saveProtocolProbe(METAMONITOR_STATE_KEY, undefined, {
    overallStatus: 'failed',
    alerts: { active: [{ status: 'open', severity: 'P0', plane: 'cadence', reason: 'PRIVATE_FACTORY_DETAIL' }] },
    planeStates: { cadence: { state: 'failed' } },
  });
  const tools = Array.from({ length: 5 }, (_, i) => ({
    tool: `tool_${i}_${'x'.repeat(55)}`, calls: 1, failures: { timeout: 1 },
    latency: { buckets: [0, 0, 0, 0, 0, 0, 0, 1], totalMs: 9900 - i, maxMs: 9900 - i },
  }));
  await store.appendMessage('sm_a', { role: 'assistant', content: 'PRIVATE_REASONING_BODY', createdAt: earlier(1000), senderHostId: 'h1',
    reasoningMeta: { effectiveEffort: 'high', toolCalls: 1, durationMs: 29000, ttftMs: 1200, toolBreakdown: tools } });
  const evidenceRef = { type: 'work_order', roomId: 'sm_a', workOrderId: `wo_${'verified'.repeat(7)}` };
  await store.createWorkOrder('sm_a', {
    workOrderId: evidenceRef.workOrderId, targetHostId: 'h1', targetWorkspaceId: 'ws', projectRepo: { repo: 'org/repo' },
    ...(withReview ? { status: 'completed', verificationStatus: 'verified', verifiedAt: earlier(1000) } : {}),
    createdAt: earlier(5 * 3600000), completedAt: earlier(3 * 3600000), verificationStartedAt: earlier(2 * 3600000),
    mergeState: { status: 'merged', repo: 'org/repo', prNumber: 199, mergedAt: earlier(60000) },
    releaseStatus: { deployed: { status: 'confirmed', verifiedAt: earlier(1000) } },
    reviewMetrics: {
      reviewRounds: 3, repeatCategoryBlockCount: 5,
      lastRoundRepeatCategories: Array.from({ length: 5 }, (_, i) => `category_${i}_${'y'.repeat(36)}`),
    },
  });
  let target;
  if (withReview) {
    await store.createWorkOrder('sm_a', {
      workOrderId: `wo_${'overflow'.repeat(7)}`, targetHostId: 'h1', projectRepo: { repo: 'org/repo' },
      createdAt: earlier(6 * 3600000), status: 'completed', verificationStatus: 'verified', verifiedAt: earlier(1000),
    });
    target = await saveHubMemory(store, owner.memberId, {
      id: `sm_${'a'.repeat(77)}`, scope: 'repo:org/repo', category: 'decision',
      title: '\u56de\u5f52'.repeat(40), content: 'PRIVATE_MEMORY_CONTENT',
    });
  }
  const prompts = [];
  const outcome = await tick({ store, nowMs, members: [owner], dispatch: async ({ body }) => {
    assert.equal(body.executionMode, 'readonly');
    prompts.push(body.prompt);
    return { status: 201, jsonBody: {
      workOrder: { workOrderId: 'wo_dispatched', nodes: { h1: { execSessionId: 'exec', turnId: 'turn' } } },
    } };
  } });
  assert.equal(outcome.dispatched, 1);
  assert.ok(Buffer.byteLength(prompts[0]) <= 1800);
  const [boundary, json] = prompts[0].split('\n');
  assert.match(boundary, /^READONLY L1\. No external communications, mail or Teams\./);
  assert.match(boundary, /Do not read private conversations.*at most 3 readonly checks within 5 minutes/);
  assert.doesNotMatch(json, /PRIVATE_/);
  const { flywheelDigest, reasoningTelemetry, memoryReview, sessions } = JSON.parse(json);
  assert.deepEqual(Object.values(flywheelDigest.prStageP50Ms), [7200000, 3600000, 7140000, 59000]);
  assert.equal(flywheelDigest.firstPassRate, 0);
  assert.ok(flywheelDigest.slowTools.length, 'leading slow tool must remain available');
  const [toolLabel, p95] = flywheelDigest.slowTools[0];
  assert.ok(withReview ? tools[0].tool.startsWith(toolLabel.replace(/\.\.\.$/, '')) : toolLabel === tools[0].tool);
  assert.equal(p95, 9900);
  assert.equal(flywheelDigest.failingTools[0][1], 1);
  assert.equal(flywheelDigest.repeatCategories[0][1], 1);
  assert.deepEqual(flywheelDigest.openP0Planes, ['cadence']);
  assert.equal(flywheelDigest.bottlenecks.length, 3);
  assert.equal(flywheelDigest.deltaVsLastBaseline.capturedAt, earlier(60000));
  assert.equal(flywheelDigest.deltaVsLastBaseline.changes.repeatCategoryBlocks, 5);
  assert.equal(reasoningTelemetry.durP95, 29000);
  assert.deepEqual(reasoningTelemetry.tiers, { unconfirmed: 1 });
  if (withReview) {
    assert.ok(sessions.some((session) => session.sessionId === 'sm_a'));
    assert.deepEqual(memoryReview.evidence.map(({ ref }) => ref), [evidenceRef]);
    assert.equal(memoryReview.targets[0].id, target.id);
    assert.equal(memoryReview.targets[0].kind, 'decision');
    assert.ok(memoryReview.targets[0].title.startsWith('\u56de\u5f52'));
    const { dreamingRun } = (await store.getSession('sm_a')).superMasterCadence.tasks.weekly_dreaming;
    assert.deepEqual(Object.keys(dreamingRun.evidence), [`sm_a:${evidenceRef.workOrderId}`]);
  } else assert.equal(memoryReview, undefined);
  const { report } = await loadTelemetryFlywheel({ store, member: owner, nowMs });
  assert.deepEqual(report.baselineHistory.map((row) => row.source), ['weekly_dreaming', 'manual']);
  assert.equal(report.toolHealth.topFailing.length, 5);
  assert.equal(report.toolHealth.topSlow.length, 5);
  assert.equal(report.reviewFriction.topRepeatCategories.length, 5);
  assert.ok(flywheelDigest.slowTools.length + flywheelDigest.failingTools.length + flywheelDigest.repeatCategories.length < 15);
}

test('Weekly Dreaming compares before capture and fits populated telemetry into 1800 UTF-8 bytes',
  () => assertPopulatedDreamingPrompt(false));
test('Weekly Dreaming fits populated telemetry alongside verified evidence and a scoped target into 1800 UTF-8 bytes',
  () => assertPopulatedDreamingPrompt(true));

async function recordCriticalFallback(store, nowMs, sessionId = 'sm_a', repo = 'org/repo') {
  await store.updateSession(sessionId, { projectRepo: { repo } });
  await store.recordAnomaly({
    category: 'silent_degradation', severity: 'critical', source: 'verification_strategy',
    memberId: member.memberId, sessionId, hostId: 'h1', message: 'Fallback',
  }, nowMs - 1);
}

test('healthy daily cadence and isolated warning complete without an LLM handoff', async () => {
  const store = await fixture();
  const nowMs = Date.now();
  Object.assign(store.hosts.get('h1'), {
    lastSeenAt: new Date(nowMs).toISOString(), mcpServers: [{ status: 'error' }],
    version: '0.1.0', updateAvailableSince: new Date(nowMs - 90_000_000).toISOString(),
  });
  await setSuperMasterCadence({ store, member, settings: { weekly_dreaming: false } });
  await store.recordAnomaly({
    category: 'silent_degradation', severity: 'warning', source: 'verification_strategy',
    memberId: member.memberId, sessionId: 'sm_a', hostId: 'h1', message: 'Fallback',
  }, nowMs - 1000);
  const outcome = await tick({
    store, nowMs, members: [member], dispatch: () => assert.fail('No persistent or high-impact anomaly'),
  });
  assert.deepEqual(outcome, { completed: 1, dispatched: 0, repaired: 0, mode: 'active' });
  const daily = (await store.getSession('sm_a')).superMasterCadence.tasks.daily_proactive;
  assert.equal(daily.lastSuccessAt, new Date(nowMs).toISOString());
  assert.equal(daily.result.findings.find((finding) => finding.defect === 'host_update_stale').hostHealth.updateLagHours, 25);
});

test('daily cadence targets corroborated inbox and failed deployment evidence without leaking samples', async () => {
  const store = await fixture();
  const nowMs = Date.now();
  store.hosts.get('h1').lastSeenAt = new Date(nowMs).toISOString();
  store.hosts.get('h1').workspaceTree[0].git.repo = 'cloga/web-agent-hub';
  await store.updateSession('sm_a', { projectRepo: { repo: 'cloga/web-agent-hub' } });
  await setSuperMasterCadence({ store, member, settings: { weekly_dreaming: false } });
  const upload = {
    status: 'failed', source: 'post_merge_production', note: 'production_upload_failed',
    failedAt: nowMs - 5000, sha: 'b'.repeat(40),
    runUrl: 'https://github.com/cloga/web-agent-hub-deploy/actions/runs/123/attempts/1',
  };
  for (const workOrderId of ['wo_upload', 'wo_resolved']) {
    await store.createWorkOrder('sm_a', {
      roomId: 'sm_a', workOrderId, targetHostIds: ['h1'], taskType: 'implementation',
      configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
      ...(workOrderId === 'wo_resolved' ? { humanResolvedAt: new Date(nowMs - 1000).toISOString() } : {}),
      releaseStatus: { deployed: upload },
    });
  }
  for (const [index, baseline] of ['sm_a', 'sm_a', 'inaccessible', 'inaccessible'].entries()) {
    await store.recordAnomaly({
      category: 'silent_degradation', severity: 'warning', source: 'verification_strategy',
      memberId: member.memberId, sessionId: baseline, hostId: 'h1',
      message: 'Fallback', sample: 'PRIVATE_SAMPLE_SHOULD_NOT_LEAVE_STORAGE',
    }, nowMs - (index % 2 + 1) * 3_600_000);
  }
  const calls = [];
  const outcome = await tick({
    store, nowMs, members: [member],
    dispatch: async ({ body }) => { calls.push(body); return successfulDispatch(); },
  });
  assert.equal(outcome.dispatched, 2);
  assert.ok(calls.every((body) => body.executionMode === 'readonly' && body.projectRepo.repo === 'cloga/web-agent-hub'));
  assert.ok(calls.some((body) => body.prompt.includes('wo_upload') && body.prompt.includes(upload.sha)));
  assert.ok(calls.some((body) => body.prompt.includes('verification_strategy') && body.prompt.includes('"occurrences":2')));
  assert.doesNotMatch(JSON.stringify(calls), /PRIVATE_SAMPLE|inaccessible|wo_resolved/);
});

test('daily cadence uses a current owner-bound patrol alert, not a stale or resolved one', async () => {
  const owner = { ...member, role: 'owner' };
  const nowMs = Date.now();
  for (const state of ['stale', 'resolved', 'open']) {
    const store = await fixture();
    store.hosts.get('h1').lastSeenAt = new Date(nowMs).toISOString();
    store.hosts.get('h1').workspaceTree[0].git.repo = 'cloga/web-agent-hub';
    await setSuperMasterCadence({ store, member: owner, settings: { weekly_dreaming: false } });
    await store.saveProtocolProbe(METAMONITOR_STATE_KEY, undefined, {
      lastCheckedAt: new Date(nowMs - (state === 'stale' ? 600_000 : 1000)).toISOString(),
      alerts: { active: [{
        alertId: 'fm_verification', owner: owner.memberId, plane: 'verification', state: 'missed_trigger',
        severity: 'P0', status: state === 'resolved' ? 'resolved' : 'open', reason: 'PRIVATE_PATROL_REASON',
      }] },
    });
    const calls = [];
    await tick({ store, nowMs, members: [owner], dispatch: async ({ body }) => { calls.push(body); return successfulDispatch(); } });
    assert.equal(calls.length, state === 'open' ? 1 : 0);
    if (state === 'open') {
      assert.match(calls[0].prompt, /fm_verification.*audit_pending_and_expired_verification_leases/);
      assert.doesNotMatch(calls[0].prompt, /PRIVATE_PATROL_REASON/);
    }
  }
});

test('defaults are enabled server-owned tasks; concurrent/repeated ticks claim one authoritative session', async () => {
  const store = await fixture();
  let dispatches = 0;
  const dispatch = async ({ body }) => { dispatches++; assert.equal(body.executionMode, 'readonly'); return successfulDispatch(); };
  const ticks = await Promise.all(Array.from({ length: 5 }, () => tick({ store, nowMs: NOW, dispatch, members: [member] })));
  assert.equal(ticks.reduce((n, r) => n + r.completed, 0), 2);
  const state = await getSuperMasterCadence({ store, member });
  assert.equal(state.ownerSessionId, 'sm_a');
  assert.deepEqual(state.tasks.map((t) => [t.taskId, t.enabled, t.source]), [
    ['daily_proactive', true, 'server'], ['weekly_dreaming', true, 'server'],
  ]);
  assert.equal((await tick({ store, nowMs: NOW + 1000, members: [member] })).completed, 0);
  assert.equal(dispatches, 1, 'weekly Dreaming must execute, not only persist metadata');
  assert.equal((await store.getSession('sm_b')).superMasterCadence, undefined);
  const snapshot = (await store.getSession('sm_a')).superMasterCadence;
  assert.ok(snapshot.tasks.daily_proactive.lastSuccessAt);
  assert.ok(snapshot.tasks.weekly_dreaming.lastSuccessAt);
});

test('disabled switches persist through registration, repeated ticks and other task updates', async () => {
  const store = await fixture();
  await setSuperMasterCadence({ store, member, settings: { daily_proactive: false } });
  await setSuperMasterCadence({ store, member, settings: { weekly_dreaming: false } });
  assert.equal((await tick({ store, nowMs: NOW, members: [member] })).completed, 0);
  assert.ok((await getSuperMasterCadence({ store, member })).tasks.every((t) => !t.enabled));
  await store.updateSession('sm_a', { hostId: 'no-longer-authorized' });
  assert.equal((await getSuperMasterCadence({ store, member })).ownerSessionId, 'sm_a');
  assert.equal((await tick({ store, nowMs: NOW + 86400000, members: [member] })).completed, 0);
  await assert.rejects(setSuperMasterCadence({ store, member, settings: { daily_proactive: 'false' } }), /boolean/);
});

test('cadence routing does not treat the drain flag as an active turn', async () => {
  const store = await fixture();
  await healthyHost(store, 'h2', member.memberId);
  Object.assign(store.hosts.get('h1'), { activeTurnsCount: 0, draining: true, busy: true });
  const dispatched = [];
  await tick({
    store, nowMs: NOW, members: [{ ...member, allowedHosts: ['h1', 'h2'] }],
    dispatch: async ({ body }) => { dispatched.push(body.targetHostId); return successfulDispatch(); },
  });
  assert.deepEqual(dispatched, ['h1']);
});

test('scan failure propagates and a later tick recovers without marking failed attempt successful', async () => {
  const store = await fixture();
  const listHosts = store.listHosts.bind(store);
  store.listHosts = async () => { throw new Error('storage down'); };
  await assert.rejects(tick({ store, nowMs: NOW, members: [member] }), /storage down/);
  const failed = await getSuperMasterCadence({ store, member });
  assert.equal(failed.tasks[0].lastSuccessAt, null);
  assert.equal(failed.tasks[0].lastFailureAt, new Date(NOW).toISOString());
  assert.equal(failed.tasks[0].lastFailureCode, 'CADENCE_FAILED');
  assert.ok((await store.listAnomalies()).some((row) => row.category === 'cadence_failure'));
  assert.doesNotMatch(JSON.stringify(await store.listAnomalies()), /storage down/);
  store.listHosts = listHosts;
  store.hosts.get('h1').lastSeenAt = new Date(NOW + 5 * 60000 + 1).toISOString();
  const recovered = await tick({ store, nowMs: NOW + 5 * 60000 + 1, members: [member] });
  assert.equal(recovered.completed, 2);
});

test('daily scan success at the exact abandonment timestamp is not recorded as a scan failure', async () => {
  const store = await fixture();
  await setSuperMasterCadence({ store, member, settings: { weekly_dreaming: false } });
  const expiredAt = new Date(NOW - 1).toISOString();
  const { superMasterCadence } = await store.getSession('sm_a');
  superMasterCadence.actions = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`legacy_${i}`, {
    token: 'stale', leaseUntil: expiredAt, startedAt: expiredAt, dispatchKey: `frozen_${i}`,
    finding: { targetHostId: `missing_${i}`, defect: 'obsolete', dedupeKey: `obsolete_${i}`, summary: 'PRIVATE_FINDING' },
    body: { targetHostId: `missing_${i}`, projectRepo: { repo: 'org/repo' }, prompt: 'PRIVATE_ACTION' },
  }]));
  await store.updateSession('sm_a', { superMasterCadence });
  const outcome = await tick({ store, nowMs: NOW, members: [member], dispatch: () => assert.fail('Out-of-scope route') });
  assert.equal(outcome.completed, 1);
  const daily = (await getSuperMasterCadence({ store, member })).tasks[0];
  assert.equal(daily.lastSuccessAt, new Date(NOW).toISOString());
  assert.equal(daily.lastFailureAt, null);
  assert.equal(daily.lastFailureCode, null);
  assert.equal(daily.nextDueAt, new Date(NOW + 86_400_000).toISOString());
  const stored = (await store.getSession('sm_a')).superMasterCadence;
  assert.equal(stored.tasks.daily_proactive.lastFailureCode, undefined);
  assert.equal(stored.tasks.daily_proactive.result.abandonedActions, 8);
  assert.ok(Object.values(stored.actions).every((record) => record.abandoned && record.doneAt === daily.lastSuccessAt));
  const anomalies = await store.listAnomalies();
  assert.ok(anomalies.some((row) => row.category === 'cadence_failure' && /ACTION_ABANDONED/.test(row.message)));
  assert.doesNotMatch(JSON.stringify(anomalies), /PRIVATE_|missing_/);
});

test('already persisted same-timestamp abandonment does not appear as a daily scan failure', async () => {
  const store = await fixture();
  const at = new Date(NOW).toISOString();
  await store.updateSession('sm_a', {
    superMasterCadence: { tasks: { daily_proactive: {
      lastSuccessAt: at, lastFailureAt: at, lastFailureCode: 'CADENCE_ACTION_ABANDONED',
    } } },
  });
  const daily = (await getSuperMasterCadence({ store, member })).tasks[0];
  assert.equal(daily.lastSuccessAt, at);
  assert.equal(daily.lastFailureAt, null);
  assert.equal(daily.lastFailureCode, null);
});

test('repeated dispatch failure abandons the reservation after two attempts without changing its dispatch key', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const store = await fixture();
  await setSuperMasterCadence({ store, member, settings: { weekly_dreaming: false } });
  await recordCriticalFallback(store, NOW);
  const keys = [];
  const dispatch = async ({ body }) => { keys.push(body.dispatchKey); throw new Error('PRIVATE_DISPATCH_ERROR'); };
  await assert.rejects(tick({ store, nowMs: NOW, members: [member], dispatch }), /PRIVATE_DISPATCH_ERROR/);
  const retryAt = NOW + 300_001;
  t.mock.timers.setTime(retryAt);
  store.hosts.get('h1').lastSeenAt = new Date(retryAt).toISOString();
  assert.equal((await tick({ store, nowMs: retryAt, members: [member], dispatch })).completed, 1);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  const daily = (await getSuperMasterCadence({ store, member })).tasks[0];
  assert.equal(daily.lastSuccessAt, new Date(retryAt).toISOString());
  assert.equal(daily.lastFailureAt, new Date(NOW).toISOString());
  assert.equal(daily.lastFailureCode, 'CADENCE_FAILED');
  assert.doesNotMatch(JSON.stringify(await store.listAnomalies()), /PRIVATE_DISPATCH_ERROR/);
});

test('daily and weekly exact due boundaries and weekly synthesis never includes message bodies', async () => {
  const store = await fixture();
  const run = (nowMs) => {
    store.hosts.get('h1').lastSeenAt = new Date(nowMs).toISOString();
    return tick({ store, nowMs, members: [member] });
  };
  assert.equal((await run(NOW)).completed, 2);
  assert.equal((await run(NOW + 86400000 - 1)).completed, 0);
  assert.equal((await run(NOW + 86400000)).completed, 1);
  assert.equal((await run(NOW + 7 * 86400000)).completed, 2);
  assert.equal(store.workOrders.size, 0);
  assert.equal(store.sessions.size, 2);
});

test('authenticated heartbeat scopes cadence to authorized associated members, not every member', async () => {
  const store = await fixture();
  const other = { memberId: 'other', role: 'family', allowedHosts: ['h1', 'h2'] };
  await store.saveAgentNode({ agentId: 'h1', adapterType: 'copilot-cli', allowedMembers: [member.memberId] });
  await healthyHost(store, 'h2', other.memberId);
  await store.createSession({ sessionId: 'other_sm', hostId: 'h2', memberId: other.memberId, isSuperMaster: true });
  await store.createSession({ sessionId: 'other_denied_sm', hostId: 'h1', memberId: other.memberId, isSuperMaster: true });
  const args = { store, nowMs: NOW, members: [member, other] };
  assert.equal((await tick({ ...args, triggerHostId: 'unknown' })).completed, 0);
  assert.equal((await tick({ ...args, triggerHostId: 'h1' })).completed, 2);
  assert.equal((await store.getSession('other_sm')).superMasterCadence, undefined);
  assert.equal((await tick({ ...args, triggerHostId: 'h2' })).completed, 2);
  await assert.rejects(tick({ ...args, triggerHostId: '' }), /triggerHostId/);
});

test('concurrent heartbeats from different associated hosts share authoritative member CAS', async () => {
  const store = await fixture();
  const allowed = { ...member, allowedHosts: ['h1', 'h2'] };
  await store.updateSession('sm_b', { hostId: 'h2' });
  const results = await Promise.all(['h1', 'h2', 'h1', 'h2'].map((triggerHostId) =>
    tick({ store, nowMs: NOW, members: [allowed], triggerHostId })));
  assert.equal(results.reduce((sum, r) => sum + r.completed, 0), 2);
  assert.equal((await store.getSession('sm_b')).superMasterCadence, undefined);
});

test('daily diagnoses and backend repairs are actually invoked once under concurrent heartbeats', async () => {
  const store = await fixture();
  const nowMs = Date.now();
  store.hosts.get('h1').lastSeenAt = new Date(nowMs).toISOString();
  await recordCriticalFallback(store, nowMs);
  const root = {
    roomId: 'sm_b', workOrderId: 'timeout', status: 'failed', error: 'SDK timed_out',
    dispatchedBySuperMasterSessionId: 'sm_b',
    targetHostIds: ['h1'], configSnapshot: { projectRepo: { repo: 'org/repo' } },
  };
  store.listWorkOrders = async (id) => id === 'sm_b' ? [root] : [];
  const dispatched = [], repaired = [];
  const dispatch = async (input) => { dispatched.push(input.body); return successfulDispatch(); };
  const repair = async ({ finding, ownerSession }) => {
    repaired.push(finding);
    assert.equal(ownerSession.sessionId, 'sm_b', 'repair owner is the actual work-order owner, not the cadence leader');
    return { status: 200, jsonBody: { workOrder: { workOrderId: 'replacement', roomId: 'sm_b' } } };
  };
  await Promise.all(Array.from({ length: 4 }, () =>
    tick({ store, nowMs, members: [member], triggerHostId: 'h1', dispatch, repair })));
  assert.equal(repaired.length, 1);
  assert.equal(repaired[0].roomId, 'sm_b');
  assert.equal(repaired[0].defect, 'orphan_timeout');
  assert.equal(repaired[0].workOrderId, 'timeout');
  assert.ok(repaired[0].dispatchKey);
  const diagnosis = dispatched.filter((b) => b.automationMeta.operation === 'diagnosis');
  assert.equal(diagnosis.length, 1);
  assert.equal(diagnosis[0].executionMode, 'readonly');
  assert.equal(diagnosis[0].taskType, 'readonly');
  assert.equal(diagnosis[0].automationMeta.riskTier, 'L1');
  const dreaming = dispatched.filter((b) => b.automationMeta.kind === 'dreaming');
  assert.equal(dreaming.length, 1);
  assert.equal(dreaming[0].executionMode, 'readonly');
  assert.match(dreaming[0].prompt, /No external communications|no external communications/);
  assert.doesNotMatch(JSON.stringify(dispatched), /lastMessagePreview|PRIVATE_MESSAGE/);
  assert.ok(Buffer.byteLength(JSON.stringify((await store.getSession('sm_a')).superMasterCadence)) <= 28000);
});

test('ordinary room timeout cannot reserve an unsupported repair or block daily and weekly completion', async () => {
  const store = await fixture();
  await store.createSession({
    sessionId: 'room', memberId: member.memberId, kind: 'room', participants: ['h1'],
    projectRepo: { repo: 'org/repo' },
  });
  store.listWorkOrders = async (id) => id === 'room' ? [{
    roomId: 'room', workOrderId: 'ordinary-timeout', status: 'failed', error: 'SDK timed_out',
    targetHostIds: ['h1'], configSnapshot: { projectRepo: { repo: 'org/repo' } },
  }] : [];
  let dispatches = 0;
  const dispatch = async () => { dispatches++; return successfulDispatch(); };
  const repair = async () => { assert.fail('Ordinary room work orders are not eligible for backend recovery.'); };
  const result = await tick({ store, nowMs: NOW, members: [member], dispatch, repair });
  assert.equal(result.completed, 2);
  assert.equal(result.repaired, 0);
  assert.equal(dispatches, 1, 'Weekly Dreaming still dispatches.');
  const state = (await store.getSession('sm_a')).superMasterCadence;
  assert.ok(Object.values(state.actions).every((record) => record.doneAt));
  assert.equal(state.tasks.daily_proactive.result.findings.find(
    (finding) => finding.workOrderId === 'ordinary-timeout',
  ).autoFixable, false);
  assert.equal((await tick({ store, nowMs: NOW + 5 * 60000 + 1, members: [member], dispatch, repair })).completed, 0);
});

test('failed dispatch is explicit and resumes the same durable key after a crash without duplicate children', async () => {
  const store = await fixture();
  const nowMs = Date.now() + 1000;
  const previous = nowMs - 7 * 86400000;
  const previousIso = new Date(previous).toISOString();
  for (const session of store.sessions.values()) session.createdAt = new Date(previous - 1000).toISOString();
  store.hosts.get('h1').lastSeenAt = new Date(nowMs).toISOString();
  const load = (at) => loadTelemetryFlywheel({ store, member, nowMs: at });
  await captureTelemetryBaseline(store, await load(previous), 'weekly_dreaming');
  const keys = [], prompts = [], children = new Set();
  let crash = true;
  const dispatch = async ({ body }) => {
    keys.push(body.dispatchKey);
    prompts.push(body.prompt);
    children.add(body.dispatchKey);
    if (crash) throw new Error('connection lost after durable child creation');
    return successfulDispatch();
  };
  await assert.rejects(tick({ store, nowMs, members: [member], dispatch }), /connection lost/);
  const state = await getSuperMasterCadence({ store, member });
  assert.equal(state.tasks.find((t) => t.taskId === 'weekly_dreaming').lastSuccessAt, null);
  assert.deepEqual((await load(nowMs)).report.baselineHistory.map((row) => row.capturedAt), [previousIso]);
  crash = false;
  const later = nowMs + 5 * 60000 + 1;
  store.hosts.get('h1').lastSeenAt = new Date(later).toISOString();
  await tick({ store, nowMs: later, members: [member], dispatch });
  assert.equal(children.size, 1);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(prompts[0], prompts[1]);
  assert.equal(JSON.parse(prompts[1].split('\n')[1]).flywheelDigest.deltaVsLastBaseline.capturedAt, previousIso);
  assert.deepEqual((await load(later)).report.baselineHistory.map((row) => row.capturedAt), [
    new Date(nowMs).toISOString(), previousIso,
  ]);
});

test('unconfirmed and deferred weekly dispatches do not write snapshots or complete cadence', async () => {
  for (const mode of ['policy', 'missing', 'offline', 'capacity', 'invalid-receipt']) {
    const store = await fixture();
    if (mode === 'offline') store.hosts.get('h1').lastSeenAt = new Date(NOW - 91000).toISOString();
    if (mode === 'capacity') {
      await store.updateSession('sm_a', {
        superMasterCadence: { actions: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`busy_${i}`, {
          taskId: 'daily_proactive', leaseUntil: new Date(NOW + 60000).toISOString(),
        }])) },
      });
      await setSuperMasterCadence({ store, member, settings: { daily_proactive: false } });
    }
    const dispatch = mode === 'missing' ? undefined : async () => {
      assert.notEqual(mode, 'capacity', 'a deferred order must not dispatch');
      if (mode === 'invalid-receipt') return { status: 201, jsonBody: {} };
      return { status: 403, jsonBody: { error: 'Denied' } };
    };
    await assert.rejects(runSuperMasterCadence({ store, nowMs: NOW, members: [member], dispatch }),
      /dispatch|healthy|403/i);
    const state = await getSuperMasterCadence({ store, member });
    assert.equal(state.tasks.find((t) => t.taskId === 'weekly_dreaming').lastSuccessAt, null);
    const { report } = await loadTelemetryFlywheel({ store, member, nowMs: NOW });
    assert.deepEqual(report.baselineHistory, [], mode);
  }
});

test('a failed baseline write after confirmed dispatch retries capture without dispatching again', async (t) => {
  const store = await fixture();
  await setSuperMasterCadence({ store, member, settings: { daily_proactive: false } });
  const save = store.saveProtocolProbe.bind(store);
  let dispatches = 0;
  let fail = true;
  t.mock.method(store, 'saveProtocolProbe', (key, ...args) => {
    if (key.startsWith('!telemetry-flywheel:')) {
      assert.equal(dispatches, 1, 'no baseline writes before confirmed dispatch');
      if (fail) throw new Error('baseline storage unavailable');
    }
    return save(key, ...args);
  });
  const dispatch = async () => { dispatches++; return successfulDispatch(); };
  await assert.rejects(tick({ store, nowMs: NOW, members: [member], dispatch }), /baseline storage unavailable/);
  assert.equal((await getSuperMasterCadence({ store, member })).tasks[1].lastSuccessAt, null);
  fail = false;
  const later = NOW + 5 * 60000 + 1;
  store.hosts.get('h1').lastSeenAt = new Date(later).toISOString();
  const manual = await loadTelemetryFlywheel({ store, member, nowMs: later - 1 });
  assert.equal((await captureTelemetryBaseline(store, manual, 'manual')).created, true);
  assert.equal((await tick({ store, nowMs: later, members: [member], dispatch })).completed, 1);
  assert.equal(dispatches, 1);
  const { report } = await loadTelemetryFlywheel({ store, member, nowMs: later });
  assert.deepEqual(report.baselineHistory.map(({ capturedAt, source }) => [capturedAt, source]), [
    [new Date(later - 1).toISOString(), 'manual'],
    [new Date(NOW).toISOString(), 'weekly_dreaming'],
  ]);
});

test('one host/defect circuit spans projects and sessions with a strict 24h boundary', async () => {
  const store = await fixture();
  const host = store.hosts.get('h1');
  const now = Date.now();
  host.workspaceTree.push({ workspaceId: 'ws2', path: 'C:\\work\\second', git: { repo: 'org/second' } });
  await setSuperMasterCadence({ store, member, settings: { weekly_dreaming: false } });
  const keys = [];
  const dispatch = async ({ body }) => { keys.push(body.dispatchKey); return successfulDispatch(); };
  const run = async (nowMs) => {
    host.lastSeenAt = new Date(nowMs).toISOString();
    await recordCriticalFallback(store, nowMs);
    await recordCriticalFallback(store, nowMs, 'sm_b', 'org/second');
    await store.mutateSession('sm_a', (latest) => ({
      patch: { superMasterCadence: {
        ...latest.superMasterCadence,
        tasks: { ...latest.superMasterCadence.tasks, daily_proactive: {
          ...latest.superMasterCadence.tasks.daily_proactive, lastSuccessAt: null,
        } },
      } },
    }));
    return tick({ store, nowMs, members: [member], dispatch });
  };
  await run(now);
  assert.equal(keys.length, 1, 'same host/defect in a second project cannot bypass the circuit');
  await run(now + 86400000 - 1);
  assert.equal(keys.length, 1);
  await run(now + 86400000);
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1], 'a new allowed cycle gets a new durable dispatch key');
});

test('actual standard automatic dispatcher durably queues one readonly Dreaming child', async () => {
  const store = await fixture();
  const nowMs = Date.now();
  store.hosts.get('h1').lastSeenAt = new Date(nowMs).toISOString();
  const result = await tick({ store, nowMs, members: [member], dispatch: dispatchAutomaticWorkOrder });
  assert.equal(result.dispatched, 1);
  const orders = await store.listWorkOrders('sm_a', 200, { includeAll: true });
  assert.equal(orders.length, 1);
  assert.equal(orders[0].configSnapshot.executionMode, 'readonly');
  assert.equal(orders[0].automationMeta.kind, 'dreaming');
  assert.equal(orders[0].automationDispatchComplete, true);
  assert.equal((await store.listPendingTurns('h1')).length, 1);
  await tick({ store, nowMs: nowMs + 1000, members: [member], dispatch: dispatchAutomaticWorkOrder });
  assert.equal((await store.listWorkOrders('sm_a', 200, { includeAll: true })).length, 1);
  assert.equal((await store.listPendingTurns('h1')).length, 1);
});

async function startReviewedDream(adapterType = 'copilot-cli') {
  const { persistExecutionReceipt } = require('../src/lib/workOrderAppendLifecycle');
  const store = await fixture();
  await store.saveAgentNode({ ...await store.getAgentNode('h1'), adapterType });
  store.hosts.get('h1').adapterType = adapterType;
  const owner = { ...member, role: 'owner' };
  const nowMs = Date.now();
  store.hosts.get('h1').lastSeenAt = new Date(nowMs).toISOString();
  await setSuperMasterCadence({ store, member: owner, settings: { daily_proactive: false } });
  const evidenceRef = { type: 'work_order', roomId: 'sm_a', workOrderId: 'verified-fixture' };
  await store.createWorkOrder('sm_a', {
    workOrderId: evidenceRef.workOrderId, targetHostId: 'h1',
    configSnapshot: { projectRepo: { repo: 'org/repo' } }, status: 'completed', verificationStatus: 'verified',
    title: 'Use a focused cross-adapter smoke check', verifiedAt: new Date(nowMs - 1000).toISOString(),
  });
  let dispatches = 0;
  const run = (at) => tick({ store, nowMs: at, members: [owner], dispatch: async (args) => {
    dispatches++;
    assert.equal(args.body.executionMode, 'readonly');
    assert.ok(Buffer.byteLength(args.body.prompt) <= 1800);
    assert.match(args.body.prompt, /verified-fixture/);
    return dispatchAutomaticWorkOrder(args);
  } });
  await run(nowMs);
  const order = (await store.listWorkOrders('sm_a', 200, { includeAll: true })).find((row) => row.automationMeta?.kind === 'dreaming');
  const node = order.nodes.h1;
  const session = await store.getSession(node.execSessionId);
  const candidate = { op: 'add', targetMemoryId: null, evidenceRef, reason: 'Verified project decision', draft: {
    scope: 'repo:org/repo', category: 'decision', memoryKind: 'decision', title: 'Smoke checks', content: 'Run the focused check.',
  } };
  const receipt = {
    role: 'assistant', status: 'completed', senderHostId: 'h1', turnId: node.turnId,
    content: '```json\n' + JSON.stringify({ state: 'weekly_dreaming', candidates: [candidate] }) + '\n```',
  };
  const finish = async (patch = {}) => {
    assert.ok(await persistExecutionReceipt(store, session, 'h1', receipt));
    await store.mutateWorkOrder('sm_a', order.workOrderId, () => ({
      patch: { status: 'completed', nodes: { h1: { ...node, status: 'completed' } }, ...patch },
    }));
  };
  return { store, owner, nowMs, evidenceRef, order, run, finish, dispatchCount: () => dispatches };
}

test('both runtimes use one reserved Weekly Dreaming turn; foreground recall does not wait for the queue', { timeout: 5000 }, async () => {
  const { prepareMemoryTurn } = require('../src/lib/hubMemoryTurns');
  for (const adapter of ['copilot-cli', 'dsh']) {
    const f = await startReviewedDream(adapter);
    await f.finish();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const mutate = f.store.mutateHubMemoryProposals.bind(f.store);
    f.store.mutateHubMemoryProposals = async (...args) => {
      entered.resolve();
      await release.promise;
      return mutate(...args);
    };
    f.store.listMessagePage = async () => assert.fail('Cadence must not scan execution or private transcript history.');
    const reconcile = f.run(f.nowMs + 1000);
    try {
      await Promise.race([entered.promise, reconcile.then(() => assert.fail('Receipt did not enter the proposal guard.'))]);
      const foreground = await prepareMemoryTurn(f.store, 'h1', { sessionId: 'sm_a', turnId: 'foreground', payload: {
        hubMemoryContext: true, isSuperMaster: true, prompt: 'Continue without inherited proposals.',
      } });
      assert.equal(foreground.payload.hubMemoryContext, undefined);
      assert.equal(foreground.payload.superMasterSystemPrompt, undefined);
      assert.deepEqual(await f.store.listSuperMasterMemory(f.owner.memberId), []);
    } finally {
      release.resolve();
      await reconcile;
    }
    await Promise.all([f.run(f.nowMs + 1000), f.run(f.nowMs + 1000), f.run(f.nowMs + 2000)]);
    assert.equal(f.dispatchCount(), 1);
    const proposals = await f.store.listHubMemoryProposals(f.owner.memberId);
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].status, 'pending');
    assert.deepEqual(proposals[0].evidenceRef, f.evidenceRef);
    assert.doesNotMatch(JSON.stringify(proposals), /Use a focused cross-adapter smoke check/);
  }
});

test('disabled Weekly Dreaming does not ingest an outstanding receipt, including after re-enabling', async () => {
  const f = await startReviewedDream();
  await setSuperMasterCadence({ store: f.store, member: f.owner, settings: { weekly_dreaming: false } });
  await f.finish();
  await f.run(f.nowMs + 1000);
  await setSuperMasterCadence({ store: f.store, member: f.owner, settings: { weekly_dreaming: true } });
  await f.run(f.nowMs + 2000);
  assert.equal(f.dispatchCount(), 1);
  assert.deepEqual(await f.store.listHubMemoryProposals(f.owner.memberId), []);
});

test('Weekly Dreaming rejects a canonical result no longer bound to the reserved dispatch key', async () => {
  const f = await startReviewedDream();
  await f.finish({ dispatchKey: 'another_dispatch' });
  await f.run(f.nowMs + 1000);
  const state = await getSuperMasterCadence({ store: f.store, member: f.owner });
  assert.equal(state.tasks.find((task) => task.taskId === 'weekly_dreaming').proposalReceipt.status, 'unavailable');
  assert.deepEqual(await f.store.listHubMemoryProposals(f.owner.memberId), []);
});

test('both adapters can runtime-preflight unknown telemetry without claiming confirmed readiness', async () => {
  for (const adapterType of ['copilot-cli', 'dsh']) {
    const store = await fixture();
    await store.saveAgentNode({ ...await store.getAgentNode('h1'), adapterType });
    const host = store.hosts.get('h1');
    host.adapterType = adapterType;
    host.controlPlane = { autoUpdateEnabled: true };
    const nowMs = Date.now();
    host.lastSeenAt = new Date(nowMs).toISOString();
    await tick({ store, nowMs, members: [member], dispatch: dispatchAutomaticWorkOrder });
    const [order] = await store.listWorkOrders('sm_a');
    assert.equal(order.automationMeta.readiness, 'runtime_preflight');
    const [queued] = await store.listPendingTurns('h1');
    assert.equal(queued.envelope.payload.executionMode, 'readonly');
    assert.equal(queued.envelope.payload.autoApprove, false);
  }
});

test('resolved signals cannot abandon a durable child after enqueue failure', async (t) => {
  const store = await fixture();
  await setSuperMasterCadence({ store, member, settings: { weekly_dreaming: false } });
  const host = store.hosts.get('h1');
  const nowMs = Date.now();
  await recordCriticalFallback(store, nowMs);
  host.lastSeenAt = new Date(nowMs).toISOString();
  const enqueue = store.enqueuePendingTurn.bind(store);
  let unavailable = true;
  t.mock.method(store, 'enqueuePendingTurn', async (...args) => {
    if (unavailable) throw new Error('Queue unavailable');
    return enqueue(...args);
  });
  await assert.rejects(tick({ store, nowMs, members: [member], dispatch: dispatchAutomaticWorkOrder }), /Queue unavailable/);
  const [child] = await store.listWorkOrders('sm_a');
  store.anomalies.clear();
  unavailable = false;
  host.lastSeenAt = new Date(nowMs + 300001).toISOString();
  const result = await tick({ store, nowMs: nowMs + 300001, members: [member], dispatch: dispatchAutomaticWorkOrder });
  assert.equal(result.dispatched, 1);
  assert.equal(result.completed, 1);
  assert.equal((await store.listWorkOrders('sm_a')).length, 1);
  const [queued] = await store.listPendingTurns('h1');
  assert.equal(queued.envelope.turnId, child.nodes.h1.turnId);
  assert.ok(Object.values((await store.getSession('sm_a')).superMasterCadence.actions).every((a) => a.doneAt));
});

test('automatic replay rejects a revoked frozen workspace even when the repository remains visible', async (t) => {
  const store = await fixture();
  const ownerSession = await store.getSession('sm_a');
  const nowMs = Date.now();
  store.hosts.get('h1').lastSeenAt = new Date(nowMs).toISOString();
  const enqueue = store.enqueuePendingTurn.bind(store);
  let unavailable = true;
  t.mock.method(store, 'enqueuePendingTurn', async (...args) => {
    if (unavailable) throw new Error('Queue unavailable');
    return enqueue(...args);
  });
  await assert.rejects(tick({ store, nowMs, members: [member], dispatch: dispatchAutomaticWorkOrder }), /Queue unavailable/);
  const [reservation] = Object.values((await store.getSession('sm_a')).superMasterCadence.actions);
  const body = reservation.body;
  await store.saveAgentNode({
    ...await store.getAgentNode('h1'), hiddenWorkspaces: { [member.memberId]: ['ws'] },
  });
  store.hosts.get('h1').workspaceTree.push({
    workspaceId: 'visible', path: 'C:\\work\\visible', git: { repo: 'org/repo' },
  });
  unavailable = false;
  const result = await dispatchAutomaticWorkOrder({ store, ownerSession, member, body });
  assert.equal(result.status, 403);
  assert.equal(result.jsonBody.code, 'AUTOMATION_ROUTE_REVOKED');
  assert.equal((await store.listPendingTurns('h1')).length, 0);
  assert.equal((await store.listWorkOrders('sm_a')).length, 1);
});

test('missing backend repair or a timeout response without a replacement remains an explicit failure', async () => {
  for (const repair of [undefined, async () => ({
    status: 200, jsonBody: { workOrder: { workOrderId: 'root', roomId: 'sm_a' } },
  })]) {
    const store = await fixture();
    store.listWorkOrders = async (id) => id === 'sm_a' ? [{
      workOrderId: 'root', roomId: 'sm_a', targetHostIds: ['h1'], status: 'timed_out',
      dispatchedBySuperMasterSessionId: 'sm_a',
      configSnapshot: { projectRepo: { repo: 'org/repo' } },
    }] : [];
    await assert.rejects(tick({ store, nowMs: NOW, members: [member], repair }), /repair callback|replacement/);
    assert.equal((await getSuperMasterCadence({ store, member })).tasks[0].lastSuccessAt, null);
  }
});

test('authoritative cadence owner ignores internal super_master_lead_triage sessions', async () => {
  const store = new MemoryStore();
  await store.saveAgentNode({ agentId: 'h1', adapterType: 'copilot-cli', allowedMembers: [member.memberId] });
  await store.upsertHost({
    hostId: 'h1', adapterType: 'copilot-cli',
    workspaceTree: [{ workspaceId: 'ws', path: '/repos/org', git: { repo: 'org/repo' } }],
    controlPlane: { autoUpdateEnabled: true, sdkAvailable: true, readonlyCapable: true },
  });
  store.hosts.get('h1').lastSeenAt = new Date(NOW).toISOString();
  await store.createSession({
    sessionId: 'sm_triage_internal', memberId: member.memberId, hostId: 'h1',
    isSuperMaster: true, sessionRole: 'super_master_lead_triage',
    createdAt: '2026-12-01T00:00:00.000Z',
  });
  await store.createSession({
    sessionId: 'sm_primary', memberId: member.memberId, hostId: 'h1',
    isSuperMaster: true, sessionRole: 'super_master',
    createdAt: '2026-12-02T00:00:00.000Z',
  });
  const before = await getSuperMasterCadence({ store, member });
  assert.equal(before.ownerSessionId, 'sm_primary');
  const result = await tick({ store, nowMs: NOW, members: [member], triggerHostId: 'h1' });
  assert.equal(result.completed, 2);
  const after = await getSuperMasterCadence({ store, member });
  assert.equal(after.ownerSessionId, 'sm_primary');
  assert.ok(after.tasks.find((t) => t.taskId === 'daily_proactive').lastSuccessAt);
  assert.ok(after.tasks.find((t) => t.taskId === 'daily_proactive').nextDueAt);
});
