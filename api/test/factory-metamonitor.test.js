'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { MemoryStore } = require('../src/lib/store');
const { signSessionToken, buildSessionCookie, sha256Hex } = require('../src/lib/auth');
const {
  CONTROL_PLANES,
  PLANE_STATES,
  METAMONITOR_STATE_KEY,
  P0_DETECTION_SLA_MS,
  P0_FIRST_ACTION_SLA_MS,
  evaluateFactoryHealth,
  runFactoryMetamonitor,
  readFactoryMetamonitorHeartbeat,
} = require('../src/lib/factoryMetamonitor');
const { registerWorkOrderFollowup } = require('../src/lib/workOrderFollowup');
const { evaluateWorkOrderDependencies } = require('../src/lib/workOrderDependencies');
const { confirmedMergePatch } = require('../src/lib/superMasterVerifier');
const { setSuperMasterCadence, runSuperMasterCadence } = require('../src/lib/superMasterCadence');
const { scanSuperMasterProactive } = require('../src/lib/superMasterProactive');
const { wakeSuperMasterOnStall } = require('../src/lib/superMasterThroughputWake');
const { startProbe, readProbe } = require('../src/lib/protocolLive');

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const BASE_MS = Date.UTC(2026, 11, 15, 6, 0, 0);

const MEMBERS = [
  { memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['h1', 'h2'] },
  { memberId: 'reader', displayName: 'Reader', role: 'family', allowedHosts: ['h1'] },
];

const ENV = {
  NODE_ENV: 'test',
  HUB_SESSION_SECRET: 'factory-metamonitor-test-secret-0123456789',
  HUB_MEMBERS_JSON: JSON.stringify(MEMBERS),
};
const POLLING_ENV = { ...ENV, HUB_ENABLE_POLLING_MONITORS: '1' };

function loadFactoryFunctionsWithCapture() {
  const httpRoutes = [];
  const timers = [];
  const targetPath = require.resolve('../src/functions/factoryMetamonitor');
  delete require.cache[targetPath];
  const originalLoad = Module._load;
  Module._load = function (name) {
    if (name === '@azure/functions') {
      return {
        app: {
          http(nameArg, opts) { httpRoutes.push({ name: nameArg, ...opts }); },
          timer(nameArg, opts) { timers.push({ name: nameArg, ...opts }); },
        },
      };
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    const mod = require('../src/functions/factoryMetamonitor');
    return { mod, httpRoutes, timers };
  } finally {
    Module._load = originalLoad;
  }
}

async function seedHealthyFactory(nowMs = BASE_MS) {
  const store = new MemoryStore();
  const sm = await store.createSession({
    sessionId: 'sm_main',
    hostId: 'h1',
    memberId: 'owner',
    isSuperMaster: true,
    title: 'Main Super Master',
    projectRepo: { repo: 'org/repo' },
  });
  await store.mutateSession(sm.sessionId, () => ({
    patch: {
      createdAt: new Date(nowMs - DAY_MS).toISOString(),
      superMasterCadence: {
        version: 2,
        tasks: {
          daily_proactive: { enabled: true, lastSuccessAt: new Date(nowMs - 30 * MINUTE_MS).toISOString() },
          weekly_dreaming: { enabled: true, lastSuccessAt: new Date(nowMs - DAY_MS).toISOString() },
        },
        actions: {},
      },
    },
  }));
  const leaseUntil = nowMs + 2 * MINUTE_MS;
  await store.claimRoomBatchSweep(nowMs, leaseUntil);
  await store.finishRoomBatchSweep(leaseUntil, nowMs + MINUTE_MS, null);
  return { store, sm };
}

test('closure budget skips unreachable and deferred wakes; stall-only writes are not read-only', async (t) => {
  const nowMs = Math.ceil(Date.now() / (9 * MINUTE_MS)) * 9 * MINUTE_MS;
  t.mock.method(Date, 'now', () => nowMs);
  const { store, sm } = await seedHealthyFactory(nowMs);
  await store.upsertHost({ hostId: 'h1' });
  await store.createSession({ sessionId: 'sm_busy', memberId: 'owner', hostId: 'h1', isSuperMaster: true });
  await store.updateSession('sm_busy', { superMasterActiveTurns: { busy: { hostId: 'h1' } } });
  for (let index = 0; index < 9; index++) {
    const runner = index === 8 ? sm.sessionId : index % 2 ? 'sm_busy' : 'sm_unreachable';
    await store.createWorkOrder(sm.sessionId, { workOrderId: `stall_${index}`, ownerKind: 'super_master',
      createdBy: { memberId: 'owner' }, targetHostIds: ['h1'], dispatchedBySuperMasterSessionId: runner,
      createdAt: new Date(nowMs - index).toISOString(), archivedAt: new Date(nowMs).toISOString(), status: 'blocked',
      closedReason: 'dependency_permanently_blocked',
      dependencyState: { stalled: true, stallReason: 'work_order:failed:failed', stalledAt: new Date(nowMs).toISOString() },
    });
  }
  const first = await runFactoryMetamonitor({ store, nowMs, members: MEMBERS });
  assert.equal(first.sideEffectsDispatched, 1);
  assert.match((await store.listPendingTurns('h1'))[0]?.envelope.payload.prompt || '', /stall_8/);
  const scope = { createdBy: { memberId: 'owner' }, targetHostIds: ['h1'] };
  await store.createWorkOrder(sm.sessionId, { ...scope, workOrderId: 'failure', status: 'failed' });
  await store.createWorkOrder(sm.sessionId, { ...scope, workOrderId: 'waiting', status: 'queued_blocked',
    dispatchedBySuperMasterSessionId: 'sm_busy',
    dependsOn: [{ kind: 'verified', roomId: sm.sessionId, workOrderId: 'failure' }] });
  const second = await runFactoryMetamonitor({ store, nowMs: nowMs + 1, members: MEMBERS });
  assert.equal((await store.getWorkOrder(sm.sessionId, 'waiting')).dependencyState.stalled, true);
  assert.equal(second.sideEffectsDispatched, 0, 'runner is still busy');
  assert.equal(second.readOnly, false, 'persisting only the stall is still a business write');
});

test('an exhausted factory snapshot CAS never dispatches notices from the report-only fallback', async (t) => {
  const { store, sm } = await seedHealthyFactory();
  let attempts = 0;
  const save = store.saveProtocolProbe.bind(store);
  t.mock.method(store, 'saveProtocolProbe', async (key, ...args) => {
    if (key !== METAMONITOR_STATE_KEY) return save(key, ...args);
    if (++attempts === 6) await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'late_exhaustion', status: 'failed', ownerKind: 'super_master',
      createdBy: { memberId: 'owner' }, targetHostIds: ['h1'],
      verificationStatus: 'lead_triage_incomplete', triageAttempts: 2,
    });
    return false;
  });
  const result = await runFactoryMetamonitor({ store, nowMs: BASE_MS, members: MEMBERS, recordAnomalies: false });
  assert.equal(result.persisted, false);
  assert.match(result.persistError, /CAS retries/);
  assert.equal(result.readOnly, true);
  assert.equal((await store.getWorkOrder(sm.sessionId, 'late_exhaustion')).closureNotices, undefined);
  assert.deepEqual(await store.listMessages(sm.sessionId), []);
});

test('scheduled factory checks share a durable five-minute lease and only signal persistent P0s', async (t) => {
  const { runFactoryMetamonitorTick } = require('../src/lib/factoryMetamonitorTick');
  const { store } = await seedHealthyFactory();
  const wake = t.mock.method(require('../src/lib/superMasterThroughputWake'), 'wakeSuperMasterOnStall', async () => {});
  const tick = (minutes) => runFactoryMetamonitorTick({ store, env: ENV, nowMs: BASE_MS + minutes * MINUTE_MS });

  const first = await Promise.all([tick(0), tick(0)]);
  assert.equal(first.filter((r) => r?.persisted).length, 1);
  assert.deepEqual(await tick(4), { skipped: true, reason: 'not_due', nextAtMs: BASE_MS + 5 * MINUTE_MS });
  const heartbeat = await readFactoryMetamonitorHeartbeat({ store, nowMs: BASE_MS + 5 * MINUTE_MS + 10_000 });
  assert.equal(heartbeat.checkCount, 1);
  assert.equal(heartbeat.stale, false);
  assert.equal((await tick(5)).alerts.find((a) => a.plane === 'roomBatchSweep').occurrences, 1);
  assert.ok(wake.mock.calls.every(({ arguments: [args] }) => args.findings.length === 0));
  await tick(10);
  const signals = wake.mock.calls.flatMap(({ arguments: [args] }) => args.findings);
  assert.ok(signals.some(({ kind, plane }) => kind === 'critical_factory_health' && plane === 'roomBatchSweep'));
  assert.ok(wake.mock.calls.every(({ arguments: [args] }) =>
    args.source === 'factory_metamonitor' && args.member.memberId === 'owner'));
});

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`factory exception wake orchestrates without local writes on ${adapterType}`, async (t) => {
    const oldMembers = process.env.HUB_MEMBERS_JSON;
    process.env.HUB_MEMBERS_JSON = ENV.HUB_MEMBERS_JSON;
    t.after(() => {
      if (oldMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
      else process.env.HUB_MEMBERS_JSON = oldMembers;
    });
    const load = Module._load;
    t.mock.method(Module, '_load', function (name) {
      if (name === '@azure/functions') return { app: { http() {}, timer() {}, hook: { postInvocation() {} } } };
      return load.apply(this, arguments);
    });
    t.mock.timers.enable({ apis: ['Date'], now: BASE_MS });
    const { store, sm } = await seedHealthyFactory();
    await store.upsertHost({ hostId: 'h1', adapterType, lastSeenAt: new Date().toISOString() });
    await store.saveSuperMasterPolicy('owner', { localEditPolicy: 'allow_edit', reasoningEffort: 'xhigh' });
    const { drainSessionQueue, settleSessionQueue, submitSessionTurn } = require('../src/functions/sessionQueue');
    let response;
    const submit = async (...args) => {
      const [, sessionId, member, body, options] = args;
      assert.equal(sessionId, sm.sessionId);
      assert.equal(member.memberId, 'owner');
      assert.equal(body.executionMode, 'autopilot');
      assert.equal(body.reasoningEffort, 'medium');
      assert.equal(options.superMasterLeaseToken, (await store.getSession(sessionId)).superMasterLease.token);
      assert.match(body.prompt, /Inspect live GitHub and Hub ledger evidence first/);
      assert.match(body.prompt, /reversible L1\/L2 orchestration: dispose verified-satisfied or obsolete wake_pending/);
      assert.match(body.prompt, /dispatch, append, or reroute bounded L2 remediation/);
      assert.match(body.prompt, /Hard-stop and escalate to the owner for L3 only:.*protected policy paths;.*irreversible or destructive actions;.*new cloud resources or cost;.*interactive auth, secrets, or credentials; external communications;.*CI, Critic, owner approval, or merge gates/);
      assert.match(body.prompt, /bound to the exact head SHA.*Never edit local files, self-merge, or deploy directly/);
      response = await submitSessionTurn(...args);
      return response;
    };
    assert.equal((await wakeSuperMasterOnStall({
      store, source: 'factory_metamonitor', member: MEMBERS[0], nowMs: BASE_MS, submit, env: POLLING_ENV,
      findings: [{ kind: 'critical_factory_health', plane: 'cadence', state: 'failed' }],
    })).reason, 'enqueued');
    const pending = await store.listPendingTurns('h1');
    assert.equal(pending.length, 1);
    const { payload } = pending[0].envelope;
    assert.equal(payload.superMasterNativeAutopilot, true);
    assert.equal(payload.localEditPolicy, 'orchestrate_only');
    assert.equal(payload.executionMode, 'readonly');
    assert.equal(payload.reasoningEffort, 'medium');
    assert.equal(payload.autoApprove, false);
    assert.equal((await store.getSuperMasterPolicy('owner')).localEditPolicy, 'allow_edit');

    const { turnId } = response.jsonBody;
    await store.ackPendingTurn('h1', turnId);
    const receipt = await store.appendMessage(sm.sessionId, {
      turnId, role: 'system', status: 'failed', failurePhase: 'pre_start', zeroSideEffect: true,
    });
    await settleSessionQueue(store, sm.sessionId, [turnId], 'h1', { receipt });
    t.mock.timers.setTime(BASE_MS + MINUTE_MS);
    await drainSessionQueue(store, sm.sessionId);
    const retry = await store.listPendingTurns('h1');
    assert.equal(retry.length, 1);
    assert.notEqual(retry[0].turnId, turnId);
    assert.equal(retry[0].envelope.payload.localEditPolicy, 'orchestrate_only');
    assert.equal(retry[0].envelope.payload.reasoningEffort, 'medium');
    assert.equal(retry[0].envelope.payload.superMasterNativeAutopilot, true);
  });
}

test('throughput wakes keep owner, idle, host and per-source CAS cooldown gates', async (t) => {
  const { store, sm } = await seedHealthyFactory();
  const key = `!throughput-wake:${sha256Hex('owner')}`;
  const submit = t.mock.fn(async () => ({ status: 202, jsonBody: { turnId: 'wake' } }));
  const wake = (overrides = {}) => wakeSuperMasterOnStall({
    store, source: 'factory_metamonitor', member: MEMBERS[0], nowMs: BASE_MS, submit, env: POLLING_ENV,
    findings: [{ kind: 'critical_factory_health', plane: 'cadence', state: 'failed' }], ...overrides,
  });
  assert.equal((await wake({ member: MEMBERS[1] })).reason, 'owner_required');
  assert.equal((await wake({ member: { ...MEMBERS[0], memberId: 'another-owner' } })).reason, 'owner_session_unavailable');

  const host = { hostId: 'h1', adapterType: 'dsh', lastSeenAt: new Date(BASE_MS).toISOString() };
  await store.upsertHost({ ...host, controlPlane: { readonlyCapable: false } });
  assert.equal((await wake()).reason, 'readonly_host_unavailable');
  assert.equal((await wake({ source: 'pr_governance' })).reason, 'readonly_host_unavailable');
  await store.upsertHost({ ...host, controlPlane: { readonlyCapable: true } });
  await store.mutateSession(sm.sessionId, () => ({ patch: { queueActiveTurns: { humanTurn: { hostId: 'h1' } } } }));
  assert.equal((await wake()).reason, 'owner_busy');
  await store.mutateSession(sm.sessionId, () => ({ patch: { queueActiveTurns: {} } }));
  assert.equal(await store.getProtocolProbe(key), null, 'Deferrals must not reserve cooldown');

  const save = store.saveProtocolProbe.bind(store);
  const cas = t.mock.method(store, 'saveProtocolProbe', async (probeKey, etag, value) => {
    // Another writer wins after our read, so this attempt must not enqueue.
    await save(probeKey, etag, { pr_governance: BASE_MS });
    return save(probeKey, etag, value);
  });
  assert.equal((await wake()).reason, 'reservation_contended');
  cas.mock.restore();
  assert.equal(submit.mock.callCount(), 0);
  assert.equal((await wake()).reason, 'enqueued');

  assert.equal((await wake({ source: 'pr_governance', findings: [{ kind: 'stalled_pr' }] })).reason, 'enqueued');
  const [, , , body, options] = submit.mock.calls[1].arguments;
  assert.equal(body.executionMode, 'readonly');
  assert.equal(body.reasoningEffort, 'low');
  assert.match(body.prompt, /Report the blocker and next action under existing gates/);
  assert.match(body.prompt, /not approval to edit, merge, deploy, redispatch, or bypass a human boundary/);
  assert.equal(options.superMasterOrchestrateOnly, undefined);
});

test('Chief patrol preserves legacy cooldown and backs off stable findings until a new finding resets it', async (t) => {
  const { store } = await seedHealthyFactory();
  const key = `!throughput-wake:${sha256Hex('owner')}`;
  const hour = 60 * MINUTE_MS;
  const first = { kind: 'critical_factory_health', plane: 'cadence', state: 'failed' };
  const second = { kind: 'critical_factory_health', plane: 'fleetHealth', state: 'failed' };
  const reordered = [{ ...second }, { state: 'failed', plane: 'cadence', kind: 'critical_factory_health' }, first];
  const changed = [first, { ...second, state: 'missed_trigger' }];
  const submit = t.mock.fn(async () => ({ status: 202, jsonBody: { turnId: 'wake' } }));
  const wake = async (nowMs, findings = [first, second]) => {
    await store.upsertHost({ hostId: 'h1', adapterType: 'dsh', lastSeenAt: new Date(nowMs).toISOString() });
    return (await wakeSuperMasterOnStall({
      store, member: MEMBERS[0], source: 'factory_metamonitor', findings, nowMs, submit, env: POLLING_ENV,
    })).reason;
  };
  await store.saveProtocolProbe(key, undefined, { factory_metamonitor: BASE_MS + hour });
  assert.equal(await wake(BASE_MS + hour - 1), 'cooldown');
  let last = BASE_MS + hour;
  assert.equal(await wake(last), 'enqueued');
  assert.match((await store.getProtocolProbe(key)).value.factory_metamonitor.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(await wake(last + hour, reordered), 'unchanged_cooldown');
  for (const delay of [4, 12, 24, 24]) {
    assert.equal(await wake(last + delay * hour - 1, reordered), 'unchanged_cooldown');
    last += delay * hour;
    assert.equal(await wake(last, reordered), 'enqueued');
  }
  assert.equal(await wake(last + hour - 1, changed), 'cooldown');
  assert.equal(await wake(last + hour, changed), 'enqueued');
  assert.equal(await wake(last + 5 * hour - 1, changed), 'unchanged_cooldown');
  assert.equal(await wake(last + 5 * hour, changed), 'enqueued');
  assert.equal(submit.mock.callCount(), 7);
});

test('Chief restores the previous backoff on rejection without overwriting another source', async (t) => {
  const { store } = await seedHealthyFactory();
  const key = `!throughput-wake:${sha256Hex('owner')}`;
  const source = 'factory_metamonitor';
  const hour = 60 * MINUTE_MS;
  const wake = async (nowMs, submit) => {
    await store.upsertHost({ hostId: 'h1', adapterType: 'dsh', lastSeenAt: new Date(nowMs).toISOString() });
    return wakeSuperMasterOnStall({
      store, source, member: MEMBERS[0], nowMs, submit, env: POLLING_ENV,
      findings: [{ kind: 'critical_factory_health', plane: 'cadence', state: 'failed' }],
    });
  };
  const accepted = async () => ({ status: 202, jsonBody: { turnId: 'wake' } });
  await wake(BASE_MS, accepted);
  await wake(BASE_MS + 4 * hour, accepted);
  const previous = (await store.getProtocolProbe(key)).value[source];
  const due = BASE_MS + 16 * hour;
  const legacyDeadline = due + hour;
  await assert.rejects(() => wake(due, async () => {
    const current = await store.getProtocolProbe(key);
    await store.saveProtocolProbe(key, current.etag, { ...current.value, pr_governance: legacyDeadline });
    return { status: 409, jsonBody: { error: 'Queue busy' } };
  }), /not accepted/);
  assert.deepEqual((await store.getProtocolProbe(key)).value, { [source]: previous, pr_governance: legacyDeadline });
  assert.equal((await wake(due, async () => ({ status: 202, jsonBody: { queued: true } }))).reason, 'enqueued');
  assert.equal((await wake(due + 1, accepted)).reason, 'unchanged_cooldown');

  const uncertain = due + 24 * hour;
  await assert.rejects(() => wake(uncertain, async () => { throw new Error('test: enqueue reply lost'); }), /reply lost/);
  assert.equal((await wake(uncertain + 1, accepted)).reason, 'unchanged_cooldown');

  const replaced = { ...previous, lastWakeAtMs: uncertain + 24 * hour, reservationId: 'new-owner' };
  await assert.rejects(() => wake(replaced.lastWakeAtMs, async () => {
    const current = await store.getProtocolProbe(key);
    await store.saveProtocolProbe(key, current.etag, { ...current.value, [source]: replaced });
    return { status: 403, jsonBody: { error: 'Not authorized' } };
  }), /not accepted/);
  assert.deepEqual((await store.getProtocolProbe(key)).value[source], replaced);
});

test('Chief restarts backoff for a different platform cause on the same failed plane', async (t) => {
  const { runFactoryMetamonitorTick } = require('../src/lib/factoryMetamonitorTick');
  const { store } = await seedHealthyFactory();
  t.mock.timers.enable({ apis: ['Date'], now: BASE_MS });
  await store.saveProtocolProbe('!factory-metamonitor:control', undefined, {
    pausedPlanes: CONTROL_PLANES.filter((plane) => plane !== 'verification'),
  });
  const submit = t.mock.fn(async () => ({ status: 202, jsonBody: { turnId: 'wake' } }));
  const wake = t.mock.method(require('../src/lib/superMasterThroughputWake'), 'wakeSuperMasterOnStall',
    (args) => wakeSuperMasterOnStall({ ...args, submit }));
  const observe = async (minutes, signalKey) => {
    const nowMs = BASE_MS + minutes * MINUTE_MS;
    t.mock.timers.setTime(nowMs);
    await store.upsertHost({ hostId: 'h1', adapterType: 'dsh', lastSeenAt: new Date(nowMs).toISOString() });
    await store.recordAnomaly({ category: 'api_5xx', source: 'verification_runtime', severity: 'critical', signalKey });
    const report = await runFactoryMetamonitorTick({ store, env: POLLING_ENV, nowMs });
    assert.equal(report.planes.verification.state, 'failed');
  };
  await observe(0, 'verifier_capacity_lost');
  await observe(5, 'verifier_capacity_lost');
  assert.equal((await wake.mock.calls.at(-1).result).reason, 'enqueued');
  await observe(65, 'verifier_capacity_lost');
  assert.equal((await wake.mock.calls.at(-1).result).reason, 'unchanged_cooldown');
  await observe(85, 'verifier_result_store_failed');
  assert.equal((await wake.mock.calls.at(-1).result).reason, 'enqueued');
  assert.equal(submit.mock.callCount(), 2);
});

test('factory delegates each project-only P0 and does not escalate archived or inactive Projects', async (t) => {
  const { runFactoryMetamonitorTick } = require('../src/lib/factoryMetamonitorTick');
  const { store } = await seedHealthyFactory();
  const chief = t.mock.method(require('../src/lib/superMasterThroughputWake'), 'wakeSuperMasterOnStall', async () => {});
  const wakes = t.mock.method(require('../src/lib/projectPatrolWake'), 'wakeProjectLeadOnPatrol', async () => ({ reason: 'enqueued' }));
  await store.saveProtocolProbe('!factory-metamonitor:control', undefined, { pausedPlanes: ['fleetHealth'] });
  const names = ['alpha', 'beta', 'archived', 'pending', 'east', 'west', 'north', 'south', 'last'];
  for (const name of names) {
    const projectId = `proj_${name}`;
    const roomId = `lead-${name}`;
    const repo = `org/${name}`;
    await store.saveProject('owner', {
      projectId, slug: name, ownerMemberId: 'owner', primaryRepo: repo,
      coordinatorSessionId: roomId, archived: name === 'archived', coordinatorPending: name === 'pending',
    });
    await store.createSession({
      sessionId: roomId, kind: 'direct', hostId: 'h1', memberId: 'owner',
      sessionRole: 'project_coordinator', projectId, projectRepo: { repo },
    });
    for (const [workOrderId, fields] of [
      ['verify', { verificationStatus: 'pending_verification', completedAt: new Date(BASE_MS - 60 * MINUTE_MS).toISOString() }],
      ['followup', { followupHook: { status: 'blocked', wakeAttempts: 3, maxWakeAttempts: 3 } }],
    ]) {
      await seedWorkOrder(store, roomId, {
        workOrderId, status: 'completed', projectId, createdBy: { memberId: 'owner' },
        configSnapshot: { projectRepo: { repo } }, updatedAt: new Date(BASE_MS - 60 * MINUTE_MS).toISOString(), ...fields,
      });
    }
  }
  await runFactoryMetamonitorTick({ store, env: ENV, nowMs: BASE_MS });
  const nowMs = BASE_MS + 5 * MINUTE_MS;
  const lease = nowMs + MINUTE_MS;
  await store.claimRoomBatchSweep(nowMs, lease);
  await store.finishRoomBatchSweep(lease, nowMs, null);
  const result = await runFactoryMetamonitorTick({ store, env: ENV, nowMs });
  const persisted = (await store.getProtocolProbe(METAMONITOR_STATE_KEY)).value;
  for (const plane of ['schedulerFollowup', 'verification']) {
    const alert = result.alerts.find((entry) => entry.plane === plane);
    assert.equal(alert.projectId, undefined);
    assert.equal(alert.hasGlobalCause, undefined);
    assert.deepEqual(alert.causes.map(({ projectId }) => projectId).sort(), names.map((name) => `proj_${name}`).sort());
    assert.equal(persisted.alerts.active.find((entry) => entry.plane === plane).causes.length, 8);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(persisted)) <= 24_000);
  assert.equal(chief.mock.callCount(), 0, JSON.stringify(chief.mock.calls.map(({ arguments: [args] }) => args.findings)));
  assert.deepEqual(result.projectWakes.filter(({ reason }) => reason === 'project_inactive')
    .map(({ projectId }) => projectId).sort(), ['proj_archived', 'proj_pending']);
  assert.deepEqual(wakes.mock.calls.map(({ arguments: [args] }) => args.project.projectId).sort(),
    names.filter((name) => !['archived', 'pending'].includes(name)).map((name) => `proj_${name}`).sort());
  for (const { arguments: [{ project, findings }] } of wakes.mock.calls) {
    assert.deepEqual(findings.map(({ plane }) => plane).sort(), ['schedulerFollowup', 'verification']);
    assert.ok(findings.every(({ projectId }) => projectId === project.projectId));
  }

  const alphaVerification = async (at) => {
    await store.claimRoomBatchSweep(at, at + MINUTE_MS);
    await store.finishRoomBatchSweep(at + MINUTE_MS, at, null);
    await runFactoryMetamonitorTick({ store, env: ENV, nowMs: at });
    return wakes.mock.calls.findLast(({ arguments: [args] }) => args.project.projectId === 'proj_alpha')
      .arguments[0].findings.filter(({ plane }) => plane === 'verification').map(({ workOrderId }) => workOrderId).sort();
  };
  await store.mutateWorkOrder('lead-last', 'verify', () => ({ patch: { verificationStatus: 'verified' } }));
  const baselineAt = nowMs + 5 * MINUTE_MS;
  assert.deepEqual(await alphaVerification(baselineAt), ['verify']);
  await seedWorkOrder(store, 'lead-alpha', {
    workOrderId: 'verify-extra', status: 'completed', verificationStatus: 'pending_verification',
    createdAt: new Date(BASE_MS - 120 * MINUTE_MS).toISOString(),
    completedAt: new Date(BASE_MS - 60 * MINUTE_MS).toISOString(), projectId: 'proj_alpha',
    createdBy: { memberId: 'owner' }, configSnapshot: { projectRepo: { repo: 'org/alpha' } },
  });
  const changedAt = baselineAt + 60 * MINUTE_MS;
  assert.deepEqual(await alphaVerification(changedAt), ['verify', 'verify-extra']);
  const activeSamples = async () => (await store.getProtocolProbe(METAMONITOR_STATE_KEY)).value.alerts.active
    .find(({ plane }) => plane === 'verification').causes;
  assert.equal((await activeSamples()).length, 8);
  assert.ok(!(await activeSamples()).some(({ workOrderId }) => workOrderId === 'verify-extra'));
  await store.mutateWorkOrder('lead-south', 'verify', () => ({ patch: { verificationStatus: 'verified' } }));
  assert.deepEqual(await alphaVerification(changedAt + 5 * MINUTE_MS), ['verify', 'verify-extra']);
  assert.equal((await activeSamples()).length, 8);
});

test('factory delegates mixed evidence to its Project and Chief, and unscoped fleet/cadence only to Chief', async (t) => {
  const { runFactoryMetamonitorTick } = require('../src/lib/factoryMetamonitorTick');
  const { store, sm } = await seedHealthyFactory();
  const chief = t.mock.method(require('../src/lib/superMasterThroughputWake'), 'wakeSuperMasterOnStall', async () => {});
  const projectId = 'proj_platform';
  await store.saveProject('owner', {
    projectId, slug: 'platform', ownerMemberId: 'owner', primaryRepo: 'org/repo', additionalRepos: [],
    coordinatorSessionId: 'lead',
  });
  for (const sessionId of ['lead', 'old-lead']) {
    await store.createSession({
      sessionId, kind: 'direct', hostId: 'h1', memberId: 'owner', sessionRole: 'project_coordinator',
      projectId, projectRepo: { repo: 'org/repo' },
    });
  }
  await store.updateSession('old-lead', { archivedAt: new Date(BASE_MS - MINUTE_MS).toISOString() });
  for (const roomId of ['old-lead', sm.sessionId]) {
    await seedWorkOrder(store, roomId, {
      workOrderId: `verify-${roomId}`, status: 'completed', verificationStatus: 'pending_verification',
      completedAt: new Date(BASE_MS - 60 * MINUTE_MS).toISOString(), projectId,
      createdBy: { memberId: 'owner' }, configSnapshot: { projectRepo: { repo: 'org/repo' } },
    });
  }
  await store.saveProtocolProbe('!factory-metamonitor:control', undefined, {
    planeHeartbeats: { cadence: { status: 'failed' }, fleetHealth: { status: 'failed' } },
  });
  const result = await runFactoryMetamonitorTick({ store, env: ENV, nowMs: BASE_MS });
  const verification = result.alerts.find(({ plane }) => plane === 'verification');
  assert.equal(verification.projectId, undefined);
  assert.equal(verification.hasGlobalCause, true);
  assert.equal((await store.getProtocolProbe(METAMONITOR_STATE_KEY)).value.alerts.active
    .find(({ plane }) => plane === 'verification').hasGlobalCause, true);
  assert.deepEqual(verification.causes.map(({ projectId: id, roomId, workOrderId, reason }) =>
    [id, roomId, workOrderId, reason]), [[projectId, 'old-lead', 'verify-old-lead', 'verification_pending']]);
  const wakes = t.mock.method(require('../src/lib/projectPatrolWake'), 'wakeProjectLeadOnPatrol', async () => ({ reason: 'enqueued' }));
  await runFactoryMetamonitorTick({ store, env: ENV, nowMs: BASE_MS + 5 * MINUTE_MS });
  assert.deepEqual(wakes.mock.calls[0].arguments[0].findings.map(({ projectId: id, workOrderId }) =>
    [id, workOrderId]), [[projectId, 'verify-old-lead']]);
  assert.ok(chief.mock.calls.at(-1).arguments[0].findings.some(({ plane }) => plane === 'verification'));
  // The unowned verification stall disappears; the Project's archived-phase evidence remains.
  await store.mutateWorkOrder(sm.sessionId, `verify-${sm.sessionId}`, () => ({ patch: { verificationStatus: 'verified' } }));
  const third = await runFactoryMetamonitorTick({ store, env: ENV, nowMs: BASE_MS + 10 * MINUTE_MS });
  assert.equal(third.alerts.find(({ plane }) => plane === 'verification').projectId, projectId);
  assert.equal((await store.getProtocolProbe(METAMONITOR_STATE_KEY)).value.alerts.active
    .find(({ plane }) => plane === 'verification').hasGlobalCause, undefined);
  assert.equal(wakes.mock.callCount(), 2);
  assert.ok(wakes.mock.calls.every(({ arguments: [args] }) => args.project.projectId === projectId
    && args.source === 'factory_metamonitor' && args.findings.every(({ plane }) => plane === 'verification')));
  const global = chief.mock.calls.at(-1).arguments[0].findings.map(({ plane }) => plane);
  assert.ok(global.includes('cadence'));
  assert.ok(global.includes('fleetHealth'));
  assert.ok(!global.includes('verification'));
});

test('factory scheduler and repeated sweep timeouts attribute only verified Project ledger items', async (t) => {
  const { store } = await seedHealthyFactory();
  const projectId = 'proj_sweep';
  const roomId = 'lead-sweep';
  await store.createSession({
    sessionId: roomId, kind: 'direct', memberId: 'owner', sessionRole: 'project_coordinator', projectId,
    projectRepo: { repo: 'org/repo' },
  });
  await store.saveProject('owner', {
    projectId, ownerMemberId: 'owner', primaryRepo: 'org/repo', additionalRepos: [], coordinatorSessionId: roomId, slug: 'sweep',
  });
  await seedWorkOrder(store, roomId, {
    workOrderId: 'own', projectId, createdBy: { memberId: 'owner' }, status: 'completed',
    configSnapshot: { projectRepo: 'org/repo' }, updatedAt: new Date(BASE_MS - 60 * MINUTE_MS).toISOString(),
    followupHook: { status: 'blocked', wakeAttempts: 3, maxWakeAttempts: 3 },
  });
  store.roomBatchSweepCursor = { slowRooms: [{ roomId, stage: 'orders', timeouts: 3 }] };
  const report = await evaluateFactoryHealth({ store, members: MEMBERS, nowMs: BASE_MS, env: ENV });
  assert.deepEqual(report.planes.roomBatchSweep.causes, [{ projectId, roomId, reason: 'room_sweep_timeouts' }]);
  assert.equal(report.planes.roomBatchSweep.projectId, projectId);
  assert.deepEqual(report.planes.schedulerFollowup.causes, [{ projectId, roomId, workOrderId: 'own', reason: 'scheduler_recovery_exhausted' }]);
  assert.equal(report.planes.schedulerFollowup.projectId, projectId);
  const { runFactoryMetamonitorTick } = require('../src/lib/factoryMetamonitorTick');
  const chief = t.mock.method(require('../src/lib/superMasterThroughputWake'), 'wakeSuperMasterOnStall', async () => {});
  const wake = t.mock.method(require('../src/lib/projectPatrolWake'), 'wakeProjectLeadOnPatrol', async () => ({ reason: 'enqueued' }));
  await runFactoryMetamonitorTick({ store, nowMs: BASE_MS + 5 * MINUTE_MS, env: ENV });
  const overdue = await runFactoryMetamonitorTick({ store, nowMs: BASE_MS + 10 * MINUTE_MS, env: ENV });
  const sweepAlert = overdue.alerts.find(({ plane }) => plane === 'roomBatchSweep');
  assert.equal(sweepAlert.projectId, undefined, 'A global heartbeat outage must win over the local timeout');
  assert.equal(sweepAlert.hasGlobalCause, true);
  assert.deepEqual(sweepAlert.causes, [{ projectId, roomId, reason: 'room_sweep_timeouts' }]);
  assert.match(sweepAlert.reason, /cadence/);
  assert.ok(chief.mock.calls.at(-1).arguments[0].findings.some(({ plane }) => plane === 'roomBatchSweep'));
  assert.deepEqual(wake.mock.calls.at(-1).arguments[0].findings.map(({ plane }) => plane).sort(),
    ['roomBatchSweep', 'schedulerFollowup']);
  store.roomBatchSweepCursor.slowRooms.push({ roomId: 'global-room', stage: 'orders', timeouts: 3 });
  const mixed = await evaluateFactoryHealth({ store, members: MEMBERS, nowMs: BASE_MS, env: ENV });
  assert.equal(mixed.planes.roomBatchSweep.projectId, undefined);
});

test('a failed scheduled check does not reserve the next five minutes', async (t) => {
  const { runFactoryMetamonitorTick } = require('../src/lib/factoryMetamonitorTick');
  const { store } = await seedHealthyFactory();
  const save = store.saveProtocolProbe.bind(store);
  let fail = false;
  t.mock.method(store, 'saveProtocolProbe', (key, ...args) => {
    if (fail && key === METAMONITOR_STATE_KEY) throw new Error('test persistence failure');
    return save(key, ...args);
  });
  const tick = (offsetMs) => runFactoryMetamonitorTick({ store, env: ENV, nowMs: BASE_MS + offsetMs });
  assert.equal((await tick(0)).persisted, true);
  fail = true;
  await assert.rejects(tick(5 * MINUTE_MS), /test persistence failure/);
  fail = false;
  const retry = await tick(5 * MINUTE_MS + 30_000);
  assert.equal(retry.persisted, true);
  assert.equal(retry.heartbeat.checkCount, 2);
});

test('a timed-out factory claim can be retried after lease expiry without postponing a newer winner', async (t) => {
  const { FACTORY_TICK_LEASE_MS, runFactoryMetamonitorTick } = require('../src/lib/factoryMetamonitorTick');
  const { roomSweepSignal, withRoomSweepDeadline } = require('../src/lib/roomSweepDeadline');
  const { store } = await seedHealthyFactory();
  const get = store.getProtocolProbe.bind(store);
  const save = store.saveProtocolProbe.bind(store);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: BASE_MS });
  let blocked;
  const entered = new Promise((resolve) => { blocked = resolve; });
  const read = t.mock.method(store, 'getProtocolProbe', (key) => {
    const signal = roomSweepSignal();
    if (key !== METAMONITOR_STATE_KEY || !signal) return get(key);
    signal.throwIfAborted();
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      blocked();
    });
  });
  const tick = (nowMs) => runFactoryMetamonitorTick({ store, env: ENV, nowMs });
  const first = withRoomSweepDeadline(BASE_MS + 4500, () => tick(BASE_MS));
  const rejected = assert.rejects(first, /deadline reached/);
  await entered;
  assert.deepEqual(await tick(BASE_MS + 1000), {
    skipped: true, reason: 'lease_active', nextAtMs: BASE_MS + FACTORY_TICK_LEASE_MS,
  });
  t.mock.timers.tick(4500);
  await rejected;
  read.mock.restore();
  const retryMs = BASE_MS + FACTORY_TICK_LEASE_MS;
  const winner = await tick(retryMs);
  assert.equal(winner.persisted, true);
  assert.equal(winner.heartbeat.checkCount, 1);
  assert.equal((await tick(retryMs + 1)).nextAtMs, retryMs + 5 * MINUTE_MS);

  // A stale completion cannot replace a claim that beat it to the tick row.
  const completionMs = retryMs + 5 * MINUTE_MS;
  t.mock.method(store, 'saveProtocolProbe', async (key, etag, value) => {
    if (value.lastSuccessAtMs === completionMs && !value.token) {
      assert.equal(await save(key, etag, { token: 'newer', leaseUntil: completionMs + FACTORY_TICK_LEASE_MS }), true);
    }
    return save(key, etag, value);
  });
  assert.deepEqual(await tick(completionMs), { skipped: true, reason: 'lease_lost' });
  assert.equal((await tick(completionMs + 1)).nextAtMs, completionMs + FACTORY_TICK_LEASE_MS);
});

async function seedWorkOrder(store, roomId, wo) {
  const created = await store.createWorkOrder(roomId, wo);
  if (wo.updatedAt) {
    const stored = store.workOrders.get(roomId)?.get(created.workOrderId);
    if (stored) stored.updatedAt = wo.updatedAt;
    created.updatedAt = wo.updatedAt;
  }
  return created;
}

test('Patch B: factory verification backlog includes only visible, owner-bound Project Lead sessions', async () => {
  const { store } = await seedHealthyFactory();
  for (const [sessionId, extras] of [
    ['lead', {}], ['hidden-lead', {}], ['family-lead', { memberId: 'reader' }],
    ['internal-triage', { isSuperMaster: true, sessionRole: 'super_master_lead_triage' }],
  ]) {
    await store.createSession({ sessionId, hostId: 'h1', memberId: 'owner', sessionRole: 'project_coordinator', ...extras });
    if (sessionId === 'hidden-lead') await store.mutateSession(sessionId, () => ({ patch: { hidden: true } }));
    await seedWorkOrder(store, sessionId, {
      workOrderId: sessionId, status: 'completed', verificationStatus: 'pending_verification',
      completedAt: new Date(BASE_MS - 10 * MINUTE_MS).toISOString(),
    });
  }
  const report = await evaluateFactoryHealth({ store, members: MEMBERS, nowMs: BASE_MS, env: ENV });
  assert.deepEqual(report.planes.verification.stalledPending.map(({ workOrderId }) => workOrderId), ['lead']);
});

function makeHttpRequest({ cookie = '', url = 'https://hub.example.test/api/super-master/factory-health' } = {}) {
  const headers = new Headers();
  if (cookie) headers.set('cookie', cookie);
  return { url, headers };
}

test('dead prerequisite sweep reanchors, releases merged dependencies, and batches only broken lineages without dispatch', async () => {
  const { store, sm } = await seedHealthyFactory();
  const repo = 'org/repo';
  const old = BASE_MS - 20 * MINUTE_MS;
  const nowMs = BASE_MS + 30_000;
  const ref = (workOrderId) => ({ kind: 'verified', workOrderId, roomId: sm.sessionId, repo });
  const add = (workOrderId, patch) => seedWorkOrder(store, sm.sessionId, {
    roomId: sm.sessionId, workOrderId, createdBy: { memberId: 'owner' }, projectRepo: { repo },
    status: 'completed', createdAt: new Date(old).toISOString(), updatedAt: new Date(old).toISOString(),
    ...patch,
  });
  const queued = (id, root) => add(id, { status: 'queued_blocked', dependsOn: [ref(root)],
    dependencyState: { status: 'waiting', blockers: [ref(root)], checkedAt: new Date(nowMs - 1).toISOString() } });
  await add('pivot-root', { status: 'superseded' });
  await add('pivot-new', { status: 'running', continuationOf: ref('pivot-root') });
  await add('merge-root', { status: 'superseded', mergeState: { status: 'merged', repo, prNumber: 54 } });
  await add('broken', { verificationStatus: 'lead_triage_incomplete' });
  await add('leased', { verificationStatus: 'lead_triage_incomplete', triageParentHandbackLeaseUntil: nowMs + MINUTE_MS });
  await add('recent', { status: 'superseded', supersededAt: new Date(nowMs - 14 * MINUTE_MS).toISOString() });
  for (const [id, root] of [['wait-pivot', 'pivot-root'], ['wait-merge', 'merge-root'], ['wait-broken', 'broken'],
    ['wait-child', 'wait-broken'], ['wait-lease', 'leased'], ['wait-recent', 'recent']]) {
    await queued(id, root);
  }
  const options = { store, nowMs, env: ENV, members: MEMBERS };
  await evaluateFactoryHealth(options);
  assert.equal((await store.getWorkOrder(sm.sessionId, 'wait-pivot')).dependencyState.blockers[0].workOrderId, 'pivot-root');
  const report = await runFactoryMetamonitor(options);
  assert.equal(report.modelCalls, 0);
  assert.equal(report.sideEffectsDispatched, 0);
  assert.equal(report.readOnly, false);
  const pivot = await store.getWorkOrder(sm.sessionId, 'wait-pivot');
  assert.equal(pivot.dependencyState.blockers[0].workOrderId, 'pivot-new');
  assert.equal(pivot.dependsOn[0].workOrderId, 'pivot-root');
  assert.equal(pivot.dependencyRecovery.resolutions[0].replacementWorkOrderId, 'pivot-new');
  const merged = await store.getWorkOrder(sm.sessionId, 'wait-merge');
  assert.equal(merged.dependencyState.status, 'ready');
  assert.equal(merged.dependencyRecovery.resolutions[0].outcome, 'pr_merged');
  assert.equal(merged.status, 'queued_blocked');
  assert.deepEqual(report.planes.schedulerFollowup.stalledQueuedBlocked
    .filter((item) => item.reason === 'queued_blocked_dead_prereq').map((item) => item.workOrderId).sort(),
  ['wait-broken', 'wait-child']);
  assert.equal(report.openedAlerts.filter((item) => item.plane === 'schedulerFollowup').length, 1);
  const second = await runFactoryMetamonitor({ ...options, nowMs: nowMs + 1 });
  assert.equal(second.openedAlerts.filter((item) => item.plane === 'schedulerFollowup').length, 0);
  assert.deepEqual((await store.getWorkOrder(sm.sessionId, 'wait-pivot')).dependencyRecovery, pivot.dependencyRecovery);
});

test('a stale prerequisite is not reported dead on a failed GitHub read and a confirmed PR releases it durably', async (t) => {
  const { store, sm } = await seedHealthyFactory();
  const repo = 'org/repo';
  const aged = new Date(BASE_MS - 15 * MINUTE_MS).toISOString();
  const scope = {
    roomId: sm.sessionId, createdBy: { memberId: 'owner' }, projectRepo: { repo }, createdAt: aged, updatedAt: aged,
  };
  await seedWorkOrder(store, sm.sessionId, {
    ...scope, workOrderId: 'root', status: 'superseded', deliveryEvidence: { repo, prNumber: 92 },
  });
  await seedWorkOrder(store, sm.sessionId, {
    ...scope, workOrderId: 'waiter', status: 'queued_blocked',
    dependsOn: [{ kind: 'verified', workOrderId: 'root', roomId: sm.sessionId, repo }],
    dependencyState: { status: 'waiting', blockers: [], checkedAt: aged },
  });
  const url = `https://github.com/${repo}/pull/92`;
  let merged = false;
  const fetch = t.mock.method(globalThis, 'fetch', async (target) => {
    assert.equal(target, `https://api.github.com/repos/${repo}/pulls/92`);
    return merged ? Response.json({ number: 92, html_url: url, base: { repo: { full_name: repo } }, state: 'closed', merged: true })
      : new Response(null, { status: 503 });
  });
  const options = { store, nowMs: BASE_MS - 1, env: ENV, members: MEMBERS };
  await runFactoryMetamonitor(options);
  assert.equal(fetch.mock.callCount(), 0);
  options.nowMs++;
  const unavailable = await runFactoryMetamonitor(options);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(unavailable.planes.schedulerFollowup.stalledQueuedBlocked.length, 0);
  assert.equal((await store.getWorkOrder(sm.sessionId, 'waiter')).dependencyRecovery, undefined);
  merged = true;
  const recovered = await runFactoryMetamonitor(options);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(recovered.planes.schedulerFollowup.dependencyRecoveries.length, 1);
  const waiter = await store.getWorkOrder(sm.sessionId, 'waiter');
  const roomOrders = await store.listWorkOrders(sm.sessionId);
  const reevaluated = await evaluateWorkOrderDependencies(waiter, { roomOrders, prReader: () => ({ unavailable: true }) });
  assert.equal(reevaluated.state, 'ready');
  roomOrders.find((order) => order.workOrderId === 'root').deliveryEvidence.prNumber = 93;
  assert.equal((await evaluateWorkOrderDependencies(waiter, { roomOrders, prReader: () => ({ unavailable: true }) })).state, 'waiting');
});

test('dead prerequisite timing follows transitive failures, recent lineage endings and expired recovery leases', async () => {
  const { store, sm } = await seedHealthyFactory();
  const old = new Date(BASE_MS - 60 * MINUTE_MS).toISOString();
  const recent = new Date(BASE_MS - MINUTE_MS).toISOString();
  const repo = 'org/repo';
  const ref = (workOrderId) => ({ kind: 'verified', workOrderId, roomId: sm.sessionId, repo });
  const add = (workOrderId, patch) => seedWorkOrder(store, sm.sessionId, {
    roomId: sm.sessionId, workOrderId, createdBy: { memberId: 'owner' }, projectRepo: { repo },
    status: 'completed', createdAt: old, updatedAt: old, ...patch,
  });
  const queue = (id, dep) => add(id, { status: 'queued_blocked', dependsOn: [ref(dep)],
    dependencyState: { status: 'waiting', blockers: [ref(dep)], checkedAt: old } });
  await add('triaged', { verificationStatus: 'lead_triage_incomplete', lastTriagedAt: old, updatedAt: recent });
  await queue('middle', 'triaged');
  await queue('leaf', 'middle');
  await add('pivot-root', { status: 'superseded', supersededAt: old, supersededBy: ref('pivot-tail') });
  await add('pivot-tail', { status: 'stopped', stoppedAt: recent });
  await queue('by-pivot', 'pivot-root');
  await add('lease-root', { verificationStatus: 'lead_triage_incomplete', triageParentHandbackLeaseUntil: BASE_MS + MINUTE_MS });
  await queue('by-lease', 'lease-root');
  await add('rework-root', {
    verificationStatus: 'lead_triage_incomplete',
    appends: [{ appendId: 'work', status: 'failed', rework: true, completedAt: recent }],
  });
  await queue('by-rework', 'rework-root');
  const scan = async (nowMs) => {
    store.roomBatchSweepNotBefore = nowMs + MINUTE_MS;
    const report = await evaluateFactoryHealth({ store, nowMs, env: ENV, members: MEMBERS });
    return report.planes.schedulerFollowup.stalledQueuedBlocked
      .filter((item) => item.reason === 'queued_blocked_dead_prereq').map((item) => item.workOrderId).sort();
  };
  assert.deepEqual(await scan(BASE_MS), []);
  assert.deepEqual(await scan(BASE_MS + 14 * MINUTE_MS - 1), []);
  assert.deepEqual(await scan(BASE_MS + 14 * MINUTE_MS), ['by-pivot', 'by-rework', 'leaf', 'middle']);
  assert.deepEqual(await scan(BASE_MS + 16 * MINUTE_MS), ['by-lease', 'by-pivot', 'by-rework', 'leaf', 'middle']);
});

test('a newly settled replacement gets a full 15 minutes before a stalled promotion alert', async (t) => {
  const { store, sm } = await seedHealthyFactory();
  const old = new Date(BASE_MS - 60 * MINUTE_MS).toISOString();
  const finished = new Date(BASE_MS).toISOString();
  const repo = 'org/repo';
  const ref = (workOrderId) => ({ kind: 'verified', workOrderId, roomId: sm.sessionId, repo });
  const add = (workOrderId, patch) => seedWorkOrder(store, sm.sessionId, {
    roomId: sm.sessionId, workOrderId, createdBy: { memberId: 'owner' }, projectRepo: { repo },
    status: 'completed', createdAt: old, updatedAt: old, ...patch,
  });
  await add('old-root', { status: 'superseded', supersededAt: old });
  await add('new-attempt', { continuationOf: ref('old-root'), verificationStatus: 'verified', verifiedAt: finished });
  await add('waiter', {
    status: 'queued_blocked', dependsOn: [ref('old-root')],
    dependencyState: { status: 'waiting', blockers: [ref('old-root')], checkedAt: old },
  });
  await add('remote-root', { status: 'superseded', supersededAt: old });
  await add('remote-attempt', { continuationOf: ref('remote-root'), status: 'superseded', prNumber: 54 });
  await add('remote-waiter', {
    status: 'queued_blocked', dependsOn: [ref('remote-root')],
    dependencyState: { status: 'waiting', blockers: [ref('remote-root')], checkedAt: old },
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    number: 54, html_url: `https://github.com/${repo}/pull/54`, base: { repo: { full_name: repo } },
    state: 'closed', merged: true, merged_at: finished,
  }));
  await add('old-verified', { verificationStatus: 'verified', verifiedAt: old });
  await add('previous-blocker', { continuationOf: ref('old-verified'), verificationStatus: 'verified', verifiedAt: finished });
  await add('persisted-anchor-waiter', {
    status: 'queued_blocked', dependsOn: [ref('old-verified')],
    dependencyState: { status: 'waiting', blockers: [ref('previous-blocker')], checkedAt: old },
  });
  const scan = async (nowMs) => {
    const report = await evaluateFactoryHealth({ store, nowMs, env: ENV, members: MEMBERS });
    return report.planes.schedulerFollowup.stalledQueuedBlocked
      .filter((item) => item.reason === 'dependencies_ready_not_promoted')
      .map((item) => [item.workOrderId, item.ageMs]).sort();
  };
  assert.deepEqual(await scan(BASE_MS), []);
  assert.deepEqual(await scan(BASE_MS + 15 * MINUTE_MS - 1), []);
  assert.deepEqual(await scan(BASE_MS + 15 * MINUTE_MS), [
    ['persisted-anchor-waiter', 15 * MINUTE_MS], ['remote-waiter', 15 * MINUTE_MS], ['waiter', 15 * MINUTE_MS],
  ]);
});

test('a failed replacement becomes a dead prerequisite after its own quiet window, not a rejected ancestor wait', async () => {
  const { store, sm } = await seedHealthyFactory();
  const old = new Date(BASE_MS - 60 * MINUTE_MS).toISOString();
  const recent = new Date(BASE_MS).toISOString();
  const repo = 'org/repo';
  const ref = (workOrderId) => ({ kind: 'verified', workOrderId, roomId: sm.sessionId, repo });
  const add = (workOrderId, patch) => seedWorkOrder(store, sm.sessionId, {
    roomId: sm.sessionId, workOrderId, createdBy: { memberId: 'owner' }, projectRepo: { repo },
    createdAt: old, updatedAt: old, ...patch,
  });
  await add('rejected', { status: 'completed', verificationStatus: 'rejected', pivotRoot: ref('rejected') });
  await add('failed-replacement', { status: 'failed', pivotRoot: ref('rejected'), updatedAt: recent });
  const queued = await add('waiter', {
    status: 'queued_blocked', dependsOn: [ref('failed-replacement')],
    dependencyState: { status: 'waiting', blockers: [ref('failed-replacement')], checkedAt: old },
  });
  const roomOrders = await store.listWorkOrders(sm.sessionId);
  assert.equal((await evaluateWorkOrderDependencies(queued, { roomOrders })).state, 'permanently_blocked');
  for (const [ageMs, expected] of [[15 * MINUTE_MS - 1, []], [15 * MINUTE_MS, ['failed-replacement']]]) {
    const report = await evaluateFactoryHealth({ store, nowMs: BASE_MS + ageMs, env: ENV, members: MEMBERS });
    const reports = report.planes.schedulerFollowup.stalledQueuedBlocked.filter((item) => item.workOrderId === 'waiter');
    assert.deepEqual(reports.flatMap((item) => item.prerequisiteIds || []), expected);
    assert.ok(reports.every((item) => item.reason === 'queued_blocked_dead_prereq'));
  }
});

test('stale anchors do not trigger GitHub reads for running siblings, successors or active rework appends', async (t) => {
  const { store, sm } = await seedHealthyFactory();
  const repo = 'org/repo';
  const old = new Date(BASE_MS - 20 * MINUTE_MS).toISOString();
  const ref = (workOrderId) => ({ kind: 'verified', workOrderId, roomId: sm.sessionId, repo });
  const add = (workOrderId, patch) => seedWorkOrder(store, sm.sessionId, {
    roomId: sm.sessionId, workOrderId, createdBy: { memberId: 'owner' }, projectRepo: { repo },
    createdAt: old, updatedAt: old, ...patch,
  });
  await add('old-root', { status: 'superseded', supersededBy: ref('live'), prNumber: 90 });
  await add('live', { status: 'running', prNumber: 90 });
  await add('unrelated-running', { status: 'running', prNumber: 91 });
  await add('rework', { status: 'completed', verificationStatus: 'lead_triage_incomplete', prNumber: 92,
    appends: [{ appendId: 'automatic', status: 'queued', rework: true }] });
  await add('waiter', { status: 'queued_blocked', dependsOn: [ref('old-root'), ref('unrelated-running'), ref('rework')],
    dependencyState: { status: 'waiting', blockers: [ref('old-root')], checkedAt: old } });
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const report = await runFactoryMetamonitor({ store, nowMs: BASE_MS, env: ENV, members: MEMBERS });
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(report.planes.schedulerFollowup.stalledQueuedBlocked.length, 0);
  const waiter = await store.getWorkOrder(sm.sessionId, 'waiter');
  assert.deepEqual(waiter.dependencyState.blockers.map((b) => b.workOrderId), ['live', 'unrelated-running', 'rework']);
});

test('all control planes report healthy with zero model calls and zero side effects when operating normally', async () => {
  const { store } = await seedHealthyFactory(BASE_MS);
  const report = await evaluateFactoryHealth({ store, members: MEMBERS, nowMs: BASE_MS + 30_000, env: ENV });

  assert.equal(report.ok, true);
  assert.equal(report.overallStatus, PLANE_STATES.HEALTHY);
  assert.equal(report.readOnly, true);
  assert.equal(report.modelCalls, 0);
  assert.equal(report.sideEffectsDispatched, 0);
  assert.equal(report.publishTriggered, false);
  for (const plane of CONTROL_PLANES) {
    assert.equal(report.planes[plane].state, PLANE_STATES.HEALTHY, `${plane} should be healthy`);
  }
  assert.equal(report.alerts.length, 0);
  assert.equal(report.incompleteGoals.coveragePct, 100);
  assert.equal(report.incompleteGoals.unownedBlockedCount, 0);
});

test('metamonitor alerts once for recent capable Super Master orders missing pre-merge repo config', async () => {
  const { store, sm } = await seedHealthyFactory();
  const nowMs = BASE_MS + 30_000;
  const order = {
    ownerKind: 'super_master', taskType: 'implementation', status: 'running',
    targetHostIds: ['worker'], createdAt: new Date(BASE_MS).toISOString(),
    verificationStrategy: 'legacy_dual', verificationFallbackReason: 'premerge_repo_unconfigured',
  };
  for (const [workOrderId, overrides] of [
    ['recent', {}],
    ['promoted', { createdAt: new Date(BASE_MS - DAY_MS).toISOString(), dequeuedAt: order.createdAt }],
    ['old', { createdAt: new Date(BASE_MS - DAY_MS).toISOString() }],
    ['legacy-host', { verificationFallbackReason: 'host_legacy' }],
    ['wrong-repo', { verificationFallbackReason: 'repo_out_of_scope' }],
    ['readonly', { configSnapshot: { executionMode: 'readonly' } }],
    ['ordinary', { ownerKind: 'room' }],
  ]) await seedWorkOrder(store, sm.sessionId, { ...order, workOrderId, ...overrides });

  const run = () => runFactoryMetamonitor({ store, members: MEMBERS, nowMs, env: ENV });
  const report = await run();
  assert.deepEqual(report.planes.verification.premergeConfigFallbacks.map((item) => item.workOrderId).sort(),
    ['promoted', 'recent']);
  const [alert] = report.alerts;
  assert.equal(alert.plane, 'verification');
  assert.equal(alert.nextAction, 'inspect_premerge_repo_configuration');
  assert.match(alert.reason, /premerge_repo_unconfigured/);
  assert.equal(report.modelCalls, 0);
  assert.equal((await run()).openedAlerts.length, 0);
  assert.equal((await store.listAnomalies()).length, 1);
});

test('metamonitor detects verified open PRs without a merge owner strictly after 15 minutes', async (t) => {
  const { store, sm } = await seedHealthyFactory();
  const nowMs = BASE_MS + 30_000;
  const bound = { projectRepo: { repo: 'org/repo' } };
  const order = {
    status: 'completed', taskType: 'implementation', verificationStatus: 'verified',
    verifiedAt: new Date(nowMs - 15 * MINUTE_MS - 1).toISOString(),
    configSnapshot: bound,
  };
  const sha = 'a'.repeat(40);
  for (const [workOrderId, overrides] of [
    ['stranded', { deliveryEvidence: { repo: 'org/repo', prNumber: 12, headSha: sha } }],
    ['boundary', { prNumber: 13, verifiedAt: new Date(nowMs - 15 * MINUTE_MS).toISOString() }],
    ['state-merged', { prNumber: 14, mergeState: { status: 'merged' } }],
    ['release-merged', { prNumber: 15, releaseStatus: { merged: { status: 'confirmed' } } }],
    ['host-merging', { verificationStrategy: 'hub_unified_premerge', mergeState: { prNumber: 16, status: 'merging' } }],
    ['separate-merge-order', { prNumber: 17, headSha: sha }],
    ['no-bound-pr', { resultPreview: 'PR #18' }],
    ['human-gate', { prNumber: 19, pendingHumanApproval: true }],
    ['readonly-review', { prNumber: 20, taskType: 'review' }],
    ['wrong-repo', { deliveryEvidence: { repo: 'other/repo', prNumber: 21 } }],
    ['old-head-merge-order', { prNumber: 22, headSha: sha }],
    ['completed-merge-order', { prNumber: 23, headSha: sha }],
    ['legacy-github-binding', { headSha: sha, verificationPrecheck: {
      headSha: sha, reviewBase: { repo: 'org/repo', prNumber: 24, sha: 'b'.repeat(40) },
    } }],
    ['blocked-merge-order', { prNumber: 25, headSha: sha }],
    ['obsolete-github-receipt', { prNumber: 26, headSha: sha, verificationPrecheck: {
      githubMergeReceipt: {
        repo: 'org/repo', prNumber: 26, headSha: 'b'.repeat(40),
        mergeCommitSha: 'c'.repeat(40), mergedAt: order.verifiedAt,
      },
    } }],
    ['historical-merged-pr', { prNumber: 27, headSha: sha }],
    ['unavailable-pr', { prNumber: 28, headSha: sha }],
    ['head-replaced', { prNumber: 29, headSha: sha }],
  ]) await seedWorkOrder(store, sm.sessionId, { ...order, workOrderId, ...overrides });
  await store.createSession({ sessionId: 'merge_room', kind: 'room', memberId: 'owner' });
  for (const [workOrderId, prNumber, headSha, projectRepo] of [
    ['matching', 17, sha, bound.projectRepo],
    ['other-repo', 12, sha, { repo: 'org/other' }],
    ['stale-head', 22, 'b'.repeat(40), bound.projectRepo],
    ['base-sha-not-reviewed', 24, 'b'.repeat(40), bound.projectRepo],
  ]) {
    await seedWorkOrder(store, 'merge_room', {
      workOrderId, status: 'running',
      configSnapshot: { projectRepo, deliveryContract: { state: 'pr_merged', prNumber, headSha } },
    });
  }
  await seedWorkOrder(store, 'merge_room', {
    workOrderId: 'permanently-blocked', status: 'queued_blocked', dependencyState: { status: 'permanently_blocked' },
    configSnapshot: { ...bound, deliveryContract: { state: 'pr_merged', prNumber: 25, headSha: sha } },
  });
  await seedWorkOrder(store, 'merge_room', {
    workOrderId: 'confirmed', status: 'completed', verificationStatus: 'verified',
    configSnapshot: { ...bound, deliveryContract: { state: 'pr_merged', prNumber: 23, headSha: sha } },
    verificationPrecheck: { githubOperationVerification: {
      state: 'pr_merged', status: 'passed', repo: 'org/repo', prNumber: 23, headSha: sha,
    } },
  });
  const reads = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'GET');
    const prNumber = Number(/^https:\/\/api\.github\.com\/repos\/org\/repo\/pulls\/([1-9]\d*)$/.exec(url)?.[1]);
    assert.ok(prNumber);
    reads.push(prNumber);
    if (prNumber === 28) return new Response(null, { status: 503 });
    return Response.json({
      number: prNumber, html_url: `https://github.com/org/repo/pull/${prNumber}`,
      state: prNumber === 27 ? 'closed' : 'open', merged: prNumber === 27,
      head: { sha: prNumber === 29 ? 'f'.repeat(40) : sha }, base: { repo: { full_name: 'org/repo' } },
    });
  });
  const report = await runFactoryMetamonitor({ store, members: MEMBERS, nowMs, env: ENV });
  assert.deepEqual(report.planes.schedulerFollowup.stalledVerifiedMerges
    .map(({ workOrderId, repo, prNumber }) => [workOrderId, repo, prNumber]).sort(),
  [
    ['blocked-merge-order', 'org/repo', 25], ['legacy-github-binding', 'org/repo', 24],
    ['obsolete-github-receipt', 'org/repo', 26], ['old-head-merge-order', 'org/repo', 22], ['stranded', 'org/repo', 12],
  ]);
  assert.deepEqual(reads.sort((a, b) => a - b), [12, 22, 24, 25, 26, 27, 28, 29]);
  assert.equal(report.planes.schedulerFollowup.verifiedMergeChecks.unavailable, 1);
  assert.equal(report.alerts.find((item) => item.plane === 'schedulerFollowup').nextAction, 'inspect_verified_pr_merge_ownership');
  assert.equal(report.modelCalls, 0);
  assert.equal(report.sideEffectsDispatched, 0);
});

test('bounded PR rotation retains a confirmed stall until a conclusive check clears it', async (t) => {
  const { store, sm } = await seedHealthyFactory();
  const nowMs = BASE_MS + 30_000;
  const repo = 'org/repo';
  const headSha = 'a'.repeat(40);
  for (const [index, prNumber] of [1, 2, 3, 4, 5, 6, 7, 8, 9, 9].entries()) {
    await seedWorkOrder(store, sm.sessionId, {
      workOrderId: `work-${index}`, prNumber, headSha, status: 'completed', verificationStatus: 'verified',
      verifiedAt: new Date(nowMs - 16 * MINUTE_MS).toISOString(),
      configSnapshot: { projectRepo: { repo } },
    });
  }
  const reads = [];
  let firstState = 'open';
  t.mock.method(globalThis, 'fetch', async (url) => {
    const prNumber = Number(new URL(url).pathname.split('/').at(-1));
    reads.push(prNumber);
    if (prNumber === 1 && firstState === 'unavailable') return new Response(null, { status: 503 });
    return Response.json({
      number: prNumber, html_url: `https://github.com/${repo}/pull/${prNumber}`, state: prNumber === 1 ? firstState : 'closed',
      head: { sha: headSha }, base: { repo: { full_name: repo } },
    });
  });
  const tick = (offset) => runFactoryMetamonitor({ store, members: MEMBERS, nowMs: nowMs + offset, env: ENV });
  let verifiedStall;
  for (const offset of [0, MINUTE_MS]) {
    const before = reads.length;
    const report = await tick(offset);
    assert.ok(reads.length - before <= 8);
    if (reads.slice(before).includes(1)) {
      verifiedStall = report.alerts.find(({ plane }) => plane === 'schedulerFollowup');
      assert.equal(verifiedStall?.nextAction, 'inspect_verified_pr_merge_ownership');
    }
  }
  assert.deepEqual(reads.sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  firstState = 'unavailable';
  for (const offset of [2 * MINUTE_MS, 3 * MINUTE_MS]) {
    const report = await tick(offset);
    const alert = report.alerts.find(({ plane }) => plane === 'schedulerFollowup');
    assert.equal(alert?.alertId, verifiedStall.alertId);
    assert.equal(alert?.deadlineAt, verifiedStall.deadlineAt);
    assert.equal(report.planes.schedulerFollowup.stalledVerifiedMerges[0]?.prNumber, 1);
  }
  firstState = 'closed';
  await tick(4 * MINUTE_MS);
  const recovered = await tick(5 * MINUTE_MS);
  assert.equal(recovered.alerts.some(({ plane }) => plane === 'schedulerFollowup'), false);
  assert.equal(recovered.resolvedAlerts.some(({ alertId }) => alertId === verifiedStall.alertId), true);
});

test('stall persistence is not truncated to the eight records shown in a report', async (t) => {
  const { store, sm } = await seedHealthyFactory();
  const nowMs = BASE_MS + 30_000;
  const repo = 'org/repo';
  const headSha = 'a'.repeat(40);
  for (let prNumber = 1; prNumber <= 9; prNumber++) {
    await seedWorkOrder(store, sm.sessionId, {
      workOrderId: `work-${prNumber}`, prNumber, headSha, status: 'completed', verificationStatus: 'verified',
      verifiedAt: new Date(nowMs - 16 * MINUTE_MS).toISOString(),
      configSnapshot: { projectRepo: { repo } },
    });
  }
  let closedThrough = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const prNumber = Number(new URL(url).pathname.split('/').at(-1));
    return Response.json({
      number: prNumber, html_url: `https://github.com/${repo}/pull/${prNumber}`,
      state: prNumber <= closedThrough ? 'closed' : 'open',
      head: { sha: headSha }, base: { repo: { full_name: repo } },
    });
  });
  const tick = (offset) => runFactoryMetamonitor({ store, members: MEMBERS, nowMs: nowMs + offset * MINUTE_MS, env: ENV });
  const first = await tick(0);
  const alert = first.alerts.find(({ plane }) => plane === 'schedulerFollowup');
  const second = await tick(1);
  assert.equal(second.planes.schedulerFollowup.stalledVerifiedMerges.length, 8);
  closedThrough = 8;
  const third = await tick(2);
  assert.deepEqual(third.planes.schedulerFollowup.stalledVerifiedMerges.map(({ prNumber }) => prNumber), [9]);
  assert.equal(third.alerts.find(({ plane }) => plane === 'schedulerFollowup')?.alertId, alert.alertId);
  closedThrough = 9;
  assert.equal((await tick(3)).resolvedAlerts.some(({ alertId }) => alertId === alert.alertId), true);
});

test('stall ledger overflow waits for a complete clean PR rotation before clearing', async (t) => {
  const { store, sm } = await seedHealthyFactory();
  const nowMs = BASE_MS + 30_000;
  const repo = 'org/repo';
  const headSha = 'a'.repeat(40);
  const otherRoom = await store.createSession({ sessionId: 'other_room', kind: 'room', memberId: 'owner' });
  for (let i = 0; i < 257; i++) {
    await seedWorkOrder(store, i < 150 ? sm.sessionId : otherRoom.sessionId, {
      workOrderId: `work-${i}`, prNumber: i % 9 + 1, headSha,
      status: 'completed', verificationStatus: 'verified', verifiedAt: new Date(nowMs - 16 * MINUTE_MS).toISOString(),
      configSnapshot: { projectRepo: { repo } },
    });
  }
  let state = 'open';
  t.mock.method(globalThis, 'fetch', async (url) => {
    const prNumber = Number(new URL(url).pathname.split('/').at(-1));
    return Response.json({
      number: prNumber, html_url: `https://github.com/${repo}/pull/${prNumber}`,
      state, head: { sha: headSha }, base: { repo: { full_name: repo } },
    });
  });
  const tick = (offset) => runFactoryMetamonitor({ store, members: MEMBERS, nowMs: nowMs + offset * MINUTE_MS, env: ENV });
  await tick(0);
  const overflow = await tick(1);
  assert.equal(overflow.planes.schedulerFollowup.verifiedMergeChecks.overflow, true);
  state = 'closed';
  assert.equal((await tick(2)).planes.schedulerFollowup.state, PLANE_STATES.MISSED_TRIGGER);
  assert.equal((await tick(3)).planes.schedulerFollowup.state, PLANE_STATES.MISSED_TRIGGER);
  const clean = await tick(4);
  assert.equal(clean.planes.schedulerFollowup.state, PLANE_STATES.HEALTHY);
  assert.equal(clean.planes.schedulerFollowup.verifiedMergeChecks.overflow, false);
});

test('verified merge monitoring binds the accepted append, not the original delivery PR', async (t) => {
  const { store, sm } = await seedHealthyFactory();
  const nowMs = BASE_MS + 30_000;
  const repo = 'org/repo';
  const headSha = 'a'.repeat(40);
  const original = {
    status: 'completed', verificationStatus: 'verified',
    verifiedAt: new Date(nowMs - 16 * MINUTE_MS).toISOString(),
    headSha: 'b'.repeat(40), configSnapshot: { projectRepo: { repo } },
    deliveryEvidence: { repo, prNumber: 1, headSha: 'b'.repeat(40) },
    verificationPrecheck: { deliveryKey: '1:0', headSha: 'b'.repeat(40), reviewBase: { repo, prNumber: 1 } },
    acceptedDelivery: { deliveryKey: '1:1' },
  };
  await seedWorkOrder(store, sm.sessionId, {
    ...original, workOrderId: 'serial-append',
    appends: [{ status: 'completed', deliveryEvidence: { repo, prNumber: 2, headSha } }],
  });
  await seedWorkOrder(store, sm.sessionId, {
    ...original, workOrderId: 'serial-append-after-merge',
    releaseStatus: { merged: { status: 'confirmed', prNumber: 1 } },
    appends: [{ status: 'completed', deliveryEvidence: { repo, prNumber: 3, headSha } }],
  });
  const reads = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const prNumber = Number(new URL(url).pathname.split('/').at(-1));
    reads.push(prNumber);
    return Response.json({
      number: prNumber, html_url: `https://github.com/${repo}/pull/${prNumber}`, state: prNumber === 2 ? 'closed' : 'open',
      head: { sha: prNumber === 1 ? 'b'.repeat(40) : headSha }, base: { repo: { full_name: repo } },
    });
  });
  const report = await runFactoryMetamonitor({ store, members: MEMBERS, nowMs, env: ENV });
  assert.deepEqual(reads, [2, 3]);
  assert.deepEqual(report.planes.schedulerFollowup.stalledVerifiedMerges.map(({ prNumber }) => prNumber), [3]);
});

test('independent heartbeat stop on each control plane is detected <=5m with unique owner, deadline, bounded nextAction, and alert deduplication', async () => {
  // 1) roomBatchSweep heartbeat stopped
  {
    const { store } = await seedHealthyFactory(BASE_MS);
    const detectMs = BASE_MS + 3 * MINUTE_MS; // 2m past notBefore (BASE_MS + 1m)
    const first = await runFactoryMetamonitor({ store, members: MEMBERS, nowMs: detectMs, env: ENV, persist: true });
    assert.equal(first.ok, false);
    assert.equal(first.planes.roomBatchSweep.state, PLANE_STATES.MISSED_TRIGGER);
    assert.equal(first.alerts.length, 1);
    const alert = first.alerts[0];
    assert.equal(alert.plane, 'roomBatchSweep');
    assert.equal(alert.severity, 'P0');
    assert.equal(alert.owner, 'owner');
    assert.equal(alert.ownerSessionId, 'sm_main');
    assert.equal(Date.parse(alert.deadlineAt) - Date.parse(alert.firstSeenAt), P0_FIRST_ACTION_SLA_MS);
    assert.equal(alert.nextAction, 'inspect_room_batch_sweep_timer_and_lease');
    assert.equal(alert.publishTriggered, false);
    assert.equal(first.openedAlerts.length, 1);
    const anomaliesAfterFirst = await store.listAnomalies();
    assert.equal(anomaliesAfterFirst.length, 1);
    assert.equal(anomaliesAfterFirst[0].category, 'silent_degradation');
    assert.equal(anomaliesAfterFirst[0].sessionId, '', 'Control-plane anomaly must omit top-level sessionId');

    // Regression: P0 metamonitor anomaly within the live 24h window must never crash scanSuperMasterProactive / runSuperMasterCadence.
    // Anchor an isolated store to liveNowMs so daily_proactive is deterministically due and weekly_dreaming is not, on any host date.
    {
      const liveNowMs = Date.now();
      const { store: liveStore, sm: liveSm } = await seedHealthyFactory(liveNowMs);
      await liveStore.mutateSession(liveSm.sessionId, (latest) => ({
        patch: {
          superMasterCadence: {
            ...latest.superMasterCadence,
            tasks: {
              daily_proactive: { enabled: true, lastSuccessAt: new Date(liveNowMs - 2 * DAY_MS).toISOString() },
              weekly_dreaming: { enabled: true, lastSuccessAt: new Date(liveNowMs - DAY_MS).toISOString() },
            },
          },
        },
      }));
      await liveStore.upsertHost({
        hostId: 'h1', displayName: 'h1', adapterType: 'copilot-cli', online: true, health: 'healthy',
        lastSeenAt: new Date(liveNowMs).toISOString(),
        capabilities: { readonly: true, github: true, superMaster: true },
        controlPlane: { autoUpdateEnabled: true, sdkAvailable: true, readonlyCapable: true },
        workspaceTree: [{ workspaceId: 'ws', path: '/isolated/h1/repo', git: { repo: 'org/repo' } }],
        mcpServers: [],
      });
      // Force a live P0 metamonitor anomaly stamped at wall-clock Date.now().
      liveStore.roomBatchSweepNotBefore = liveNowMs - 4 * MINUTE_MS;
      const liveAlertRes = await runFactoryMetamonitor({
        store: liveStore, members: MEMBERS, nowMs: liveNowMs, env: ENV, persist: true,
      });
      assert.equal(liveAlertRes.openedAlerts.length, 2);
      const origLoad = Module._load;
      Module._load = function (name) {
        if (name === '@azure/functions') return { app: { http() {}, timer() {}, hook: {} } };
        return origLoad.apply(this, arguments);
      };
      try {
        const afterAnomalyMs = Date.now();
        const scan = await scanSuperMasterProactive({ store: liveStore, member: MEMBERS[0], nowMs: afterAnomalyMs });
        assert.equal(scan.mode, 'scan_only');
        const cadenceRes = await runSuperMasterCadence({ store: liveStore, members: [MEMBERS[0]], nowMs: afterAnomalyMs });
        assert.equal(cadenceRes.mode, 'active');
        assert.equal(cadenceRes.completed, 1, 'daily_proactive must actually execute scanSuperMasterProactive without throwing');
      } finally {
        Module._load = origLoad;
      }
    }

    // Second check while still silent -> deduplicated! No new alert, no deadline drift, no duplicate anomaly.
    const second = await runFactoryMetamonitor({ store, members: MEMBERS, nowMs: detectMs + 2 * MINUTE_MS, env: ENV, persist: true });
    assert.equal(second.alerts.length, 1);
    assert.equal(second.openedAlerts.length, 0);
    assert.equal(second.deduplicatedAlerts, 1);
    assert.equal(second.alerts[0].alertId, alert.alertId);
    assert.equal(second.alerts[0].firstSeenAt, alert.firstSeenAt);
    assert.equal(second.alerts[0].deadlineAt, alert.deadlineAt);
    assert.equal(second.alerts[0].occurrences, 2);
    assert.equal((await store.listAnomalies()).length, 1);

    // Recovery clears alert into resolvedAlerts
    const recoverMs = detectMs + 4 * MINUTE_MS;
    await store.claimRoomBatchSweep(recoverMs, recoverMs + 2 * MINUTE_MS);
    await store.finishRoomBatchSweep(recoverMs + 2 * MINUTE_MS, recoverMs + MINUTE_MS, null);
    const resolved = await runFactoryMetamonitor({ store, members: MEMBERS, nowMs: recoverMs + 10_000, env: ENV, persist: true });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.alerts.length, 0);
    assert.equal(resolved.resolvedAlerts.length, 1);
    assert.equal(resolved.resolvedAlerts[0].status, 'resolved');
  }

  // 2) schedulerFollowup stopped (stalled queued_blocked + stalled followupHook)
  {
    const { store, sm } = await seedHealthyFactory(BASE_MS);
    const prereq = await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'wo_prereq',
      roomId: sm.sessionId,
      status: 'completed',
      verificationStatus: 'verified',
      verifiedAt: new Date(BASE_MS).toISOString(),
      dispatchedBySuperMasterSessionId: sm.sessionId,
      targetHostIds: ['h1'],
      configSnapshot: { projectRepo: { repo: 'org/repo' } },
    });
    await registerWorkOrderFollowup(store, sm.sessionId, prereq.workOrderId, {
      precondition: { kind: 'verified' },
      nextGoal: 'Dispatch downstream task after prereq verification',
      ownerMemberId: 'owner',
      ownerSuperMasterSessionId: sm.sessionId,
      nowMs: BASE_MS,
    });
    await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'wo_child_blocked',
      roomId: sm.sessionId,
      status: 'queued_blocked',
      dependsOn: [{ kind: 'verified', workOrderId: prereq.workOrderId, roomId: sm.sessionId, repo: 'org/repo' }],
      dependencyState: { status: 'waiting', blockers: [prereq.workOrderId], checkedAt: new Date(BASE_MS).toISOString() },
      dispatchedBySuperMasterSessionId: sm.sessionId,
      targetHostIds: ['h1'],
      configSnapshot: { projectRepo: { repo: 'org/repo' } },
      updatedAt: new Date(BASE_MS).toISOString(),
    });
    const checkMs = BASE_MS + 4 * MINUTE_MS;
    store.roomBatchSweepNotBefore = checkMs + MINUTE_MS;
    const res = await runFactoryMetamonitor({ store, members: MEMBERS, nowMs: checkMs, env: ENV, persist: true });
    assert.equal(res.planes.schedulerFollowup.state, PLANE_STATES.MISSED_TRIGGER);
    assert.equal(res.planes.schedulerFollowup.stalledQueuedBlocked.length, 1);
    assert.equal(res.planes.schedulerFollowup.stalledFollowups.length, 1);
    assert.equal(res.alerts.find((a) => a.plane === 'schedulerFollowup')?.nextAction, 'audit_stalled_queued_blocked_and_followup_hooks');
  }

  // 3) verification stopped (stalled pending_verification + expired verifying lease)
  {
    const { store, sm } = await seedHealthyFactory(BASE_MS);
    await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'wo_v_pending',
      roomId: sm.sessionId,
      status: 'completed',
      verificationStatus: 'pending_verification',
      dispatchedBySuperMasterSessionId: sm.sessionId,
      targetHostIds: ['h1'],
      completedAt: new Date(BASE_MS).toISOString(),
      updatedAt: new Date(BASE_MS).toISOString(),
    });
    await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'wo_v_expired',
      roomId: sm.sessionId,
      status: 'completed',
      verificationStatus: 'verifying',
      verificationLeaseUntil: new Date(BASE_MS - 30 * MINUTE_MS).toISOString(),
      verificationDeadlineAt: new Date(BASE_MS).toISOString(),
      dispatchedBySuperMasterSessionId: sm.sessionId,
      targetHostIds: ['h1'],
      updatedAt: new Date(BASE_MS).toISOString(),
    });
    const checkMs = BASE_MS + 3 * MINUTE_MS;
    store.roomBatchSweepNotBefore = checkMs + MINUTE_MS;
    const res = await runFactoryMetamonitor({ store, members: MEMBERS, nowMs: checkMs, env: ENV, persist: true });
    assert.equal(res.planes.verification.state, PLANE_STATES.MISSED_TRIGGER);
    assert.equal(res.planes.verification.stalledPending.length, 1);
    assert.equal(res.planes.verification.expiredLeases.length, 1);
    assert.equal(res.alerts.find((a) => a.plane === 'verification')?.owner, 'owner');
  }

  // 4) cadence stopped (daily_proactive missed window beyond 5m Managed SWA heartbeat grace)
  {
    const { store, sm } = await seedHealthyFactory(BASE_MS);
    await store.mutateSession(sm.sessionId, (latest) => ({
      patch: {
        superMasterCadence: {
          ...latest.superMasterCadence,
          tasks: {
            ...latest.superMasterCadence.tasks,
            daily_proactive: { enabled: true, lastSuccessAt: new Date(BASE_MS - DAY_MS).toISOString() },
          },
        },
      },
    }));
    const checkMs = BASE_MS + 5 * MINUTE_MS;
    store.roomBatchSweepNotBefore = checkMs + MINUTE_MS;
    const res = await runFactoryMetamonitor({ store, members: MEMBERS, nowMs: checkMs, env: ENV, persist: true });
    assert.equal(res.planes.cadence.state, PLANE_STATES.MISSED_TRIGGER);
    assert.equal(res.alerts.find((a) => a.plane === 'cadence')?.nextAction, 'audit_cadence_timer_and_authoritative_session');
  }
});

test('explicit failed, paused, and unreadable states are never reported as healthy and suppress duplicate actions', async () => {
  // Paused via env HUB_FACTORY_PAUSED_PLANES and via cadence disable switches
  {
    const { store } = await seedHealthyFactory(BASE_MS);
    const pausedEnv = { ...ENV, HUB_FACTORY_PAUSED_PLANES: 'roomBatchSweep' };
    const paused1 = await runFactoryMetamonitor({ store, members: MEMBERS, nowMs: BASE_MS + 30_000, env: pausedEnv, persist: true });
    assert.equal(paused1.ok, false, 'Paused plane must never report ok=true');
    assert.equal(paused1.overallStatus, PLANE_STATES.PAUSED);
    assert.equal(paused1.planes.roomBatchSweep.state, PLANE_STATES.PAUSED);
    assert.equal(paused1.alerts[0].severity, 'P2');
    assert.equal(paused1.alerts[0].autoActionSuppressed, true);
    assert.equal((await store.listAnomalies()).length, 0, 'Paused state must not spam P0 anomalies');

    const paused2 = await runFactoryMetamonitor({ store, members: MEMBERS, nowMs: BASE_MS + 90_000, env: pausedEnv, persist: true });
    assert.equal(paused2.openedAlerts.length, 0, 'Repeated paused checks must not open duplicate alerts');
    assert.equal(paused2.deduplicatedAlerts, 1);

    await setSuperMasterCadence({ store, member: MEMBERS[0], settings: { daily_proactive: false, weekly_dreaming: false } });
    const cadencePaused = await evaluateFactoryHealth({ store, members: MEMBERS, nowMs: BASE_MS + 30_000, env: ENV });
    assert.equal(cadencePaused.ok, false);
    assert.equal(cadencePaused.planes.cadence.state, PLANE_STATES.PAUSED);
    assert.equal(cadencePaused.overallStatus, PLANE_STATES.PAUSED);
  }

  // Failed states across planes (slowRooms >= 3, exhausted merge reconciliation, expired cadence claim lease)
  {
    const { store, sm } = await seedHealthyFactory(BASE_MS);
    store.roomBatchSweepCursor = { slowRooms: [{ roomId: sm.sessionId, stage: 'orders', timeouts: 3 }] };
    await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'wo_merge_exhausted',
      roomId: sm.sessionId,
      status: 'completed',
      verificationStrategy: 'hub_unified_premerge',
      verificationStatus: 'verified',
      dispatchedBySuperMasterSessionId: sm.sessionId,
      targetHostIds: ['h1'],
      mergeState: {
        status: 'inconclusive',
        code: 'MERGE_UNCONFIRMED',
        repo: 'org/repo',
        prNumber: 99,
        headSha: 'a'.repeat(40),
        reconciliation: {
          attempts: 3,
          exhaustedAt: new Date(BASE_MS).toISOString(),
          reason: 'github_read_unavailable',
        },
      },
    });
    await store.mutateSession(sm.sessionId, (latest) => ({
      patch: {
        superMasterCadence: {
          ...latest.superMasterCadence,
          tasks: {
            ...latest.superMasterCadence.tasks,
            daily_proactive: {
              enabled: true,
              claimToken: 'stuck-token',
              leaseUntil: new Date(BASE_MS - 5 * MINUTE_MS).toISOString(),
              lastSuccessAt: new Date(BASE_MS - 60 * MINUTE_MS).toISOString(),
            },
          },
        },
      },
    }));

    const failed = await evaluateFactoryHealth({ store, members: MEMBERS, nowMs: BASE_MS + 30_000, env: ENV });
    assert.equal(failed.ok, false);
    assert.equal(failed.overallStatus, PLANE_STATES.FAILED);
    assert.equal(failed.planes.roomBatchSweep.state, PLANE_STATES.FAILED);
    assert.equal(failed.planes.schedulerFollowup.state, PLANE_STATES.FAILED);
    assert.equal(failed.planes.cadence.state, PLANE_STATES.FAILED);
  }

  // Unreadable states (sweep entity read failure, work-order list failure, persisted state slot read failure)
  {
    const { store } = await seedHealthyFactory(BASE_MS);
    const brokenSweep = Object.create(store);
    brokenSweep.getRoomBatchSweepState = async () => { throw new Error('Table service 503'); };
    const r1 = await evaluateFactoryHealth({ store: brokenSweep, members: MEMBERS, nowMs: BASE_MS + 30_000, env: ENV });
    assert.equal(r1.ok, false);
    assert.equal(r1.overallStatus, PLANE_STATES.UNREADABLE);
    assert.equal(r1.planes.roomBatchSweep.state, PLANE_STATES.UNREADABLE);
    assert.match(r1.planes.roomBatchSweep.readError, /503/);
    assert.equal(r1.alerts[0].autoActionSuppressed, true);

    const brokenOrders = Object.create(store);
    brokenOrders.listWorkOrders = async () => { throw new Error('Storage partition unreachable'); };
    const r2 = await evaluateFactoryHealth({ store: brokenOrders, members: MEMBERS, nowMs: BASE_MS + 30_000, env: ENV });
    assert.equal(r2.ok, false);
    assert.equal(r2.planes.schedulerFollowup.state, PLANE_STATES.UNREADABLE);
    assert.equal(r2.planes.verification.state, PLANE_STATES.UNREADABLE);
    assert.equal(r2.incompleteGoals.readable, false);
    assert.equal(r2.incompleteGoals.coveragePct, null);

    const brokenStateSlot = Object.create(store);
    brokenStateSlot.getProtocolProbe = async (key) => {
      if (key === METAMONITOR_STATE_KEY) throw new Error('State slot read timeout');
      return store.getProtocolProbe(key);
    };
    const r3 = await evaluateFactoryHealth({ store: brokenStateSlot, members: MEMBERS, nowMs: BASE_MS + 30_000, env: ENV });
    assert.equal(r3.ok, false, 'Unreadable metamonitor state slot must never report ok=true');
    assert.equal(r3.overallStatus, PLANE_STATES.UNREADABLE);
  }
});

test('strict read-only invariant and zero collision with protocolLive probes', async () => {
  const { store } = await seedHealthyFactory(BASE_MS);
  const mutated = [];
  for (const method of ['claimRoomBatchSweep', 'finishRoomBatchSweep', 'mutateWorkOrder', 'mutateSession', 'createWorkOrder', 'enqueuePendingTurn']) {
    const orig = store[method].bind(store);
    store[method] = async (...args) => {
      mutated.push(method);
      return orig(...args);
    };
  }

  // evaluateFactoryHealth must perform zero mutations
  const readOnlyReport = await evaluateFactoryHealth({ store, members: MEMBERS, nowMs: BASE_MS + 30_000, env: ENV });
  assert.equal(readOnlyReport.ok, true);
  assert.deepEqual(mutated, []);

  // runFactoryMetamonitor must also never mutate business tables/leases
  const persistedReport = await runFactoryMetamonitor({ store, members: MEMBERS, nowMs: BASE_MS + 30_000, env: ENV, persist: true });
  assert.equal(persistedReport.persisted, true);
  assert.deepEqual(mutated, []);

  // Zero collision with protocolLive host probe stored in the same partition
  await store.upsertHost({ hostId: 'worker-1', adapterType: 'copilot-cli' });
  const ownerCookie = buildSessionCookie(signSessionToken('owner', ENV)).split(';')[0];
  const probeStart = await startProbe(
    { headers: new Headers({ cookie: ownerCookie }), params: { hostId: 'worker-1' }, json: async () => ({ dryRun: true, targetDeploymentCommit: 'a'.repeat(40) }) },
    { store, env: ENV, sendToUser: async () => ({ sent: true }) },
  );
  assert.equal(probeStart.status, 202);
  const probeRead = await readProbe(
    { headers: new Headers({ cookie: ownerCookie }), params: { hostId: 'worker-1', runId: probeStart.jsonBody.runId } },
    { store, env: ENV },
  );
  assert.equal(probeRead.status, 200);
  const hb = await readFactoryMetamonitorHeartbeat({ store, nowMs: BASE_MS + 35_000, env: POLLING_ENV });
  assert.equal(hb.ok, true);
  assert.equal(hb.checkCount, 1);
});

test('AzureStorageStore-compatible _getRoomBatchSweepEntity and ETag CAS parity', async () => {
  const { store } = await seedHealthyFactory(BASE_MS);
  const azureLikeStore = {
    async _getRoomBatchSweepEntity() {
      return {
        partitionKey: 'maintenance',
        rowKey: 'room-batch-sweep',
        notBefore: new Date(BASE_MS + MINUTE_MS).toISOString(),
        cursorJson: 'null',
        timestamp: new Date(BASE_MS).toISOString(),
      };
    },
    listSessionsForMember: (...args) => store.listSessionsForMember(...args),
    listWorkOrders: (...args) => store.listWorkOrders(...args),
    listAnomalies: (...args) => store.listAnomalies(...args),
    listHosts: (...args) => store.listHosts(...args),
    listAgentNodes: (...args) => store.listAgentNodes(...args),
    listProjects: (...args) => store.listProjects(...args),
    getGithubConfig: (...args) => store.getGithubConfig(...args),
    getProtocolProbe: (...args) => store.getProtocolProbe(...args),
    saveProtocolProbe: (...args) => store.saveProtocolProbe(...args),
    recordAnomaly: (...args) => store.recordAnomaly(...args),
  };

  const res = await runFactoryMetamonitor({
    store: azureLikeStore, members: MEMBERS, nowMs: BASE_MS + 30_000, env: ENV, persist: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.persisted, true);
  assert.equal(res.planes.roomBatchSweep.state, PLANE_STATES.HEALTHY);
  assert.equal(res.planes.roomBatchSweep.lastSuccessAt, new Date(BASE_MS).toISOString());
});

test('independent factory timer preserves its schedule when polling is enabled', (t) => {
  const previous = process.env.HUB_ENABLE_POLLING_MONITORS;
  process.env.HUB_ENABLE_POLLING_MONITORS = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.HUB_ENABLE_POLLING_MONITORS;
    else process.env.HUB_ENABLE_POLLING_MONITORS = previous;
  });
  const { timers } = loadFactoryFunctionsWithCapture();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].name, 'factoryMetamonitorSweep');
  assert.equal(timers[0].schedule, '30 */1 * * * *');
});

test('default-off factory health GET reports paused cadence and retains live room sweep faults', async () => {
  const { mod } = loadFactoryFunctionsWithCapture();
  const { store, sm } = await seedHealthyFactory();
  await store.updateSession(sm.sessionId, { superMasterCadence: { tasks: {} } });
  const cookie = buildSessionCookie(signSessionToken('owner', ENV)).split(';')[0];
  const response = await mod.handleFactoryHealthGet(makeHttpRequest({ cookie }), null, {
    store, env: ENV, nowMs: BASE_MS + 3 * MINUTE_MS,
  });
  assert.equal(response.status, 200);
  const { planes, alerts, modelCalls, readOnly } = response.jsonBody;
  assert.equal(planes.cadence.state, PLANE_STATES.PAUSED);
  assert.equal(planes.cadence.reason, 'polling_monitors_disabled');
  assert.equal(planes.roomBatchSweep.state, PLANE_STATES.MISSED_TRIGGER);
  assert.deepEqual(alerts.filter((a) => a.severity === 'P0').map((a) => a.plane), ['roomBatchSweep']);
  assert.equal(modelCalls, 0);
  assert.equal(readOnly, true);
  assert.equal(await store.getProtocolProbe(METAMONITOR_STATE_KEY), null);
});

test('default-off manual factory check persists a pause but no false critical cadence incident', async () => {
  const { mod } = loadFactoryFunctionsWithCapture();
  const { store, sm } = await seedHealthyFactory();
  await store.updateSession(sm.sessionId, { superMasterCadence: { tasks: {} } });
  const cookie = buildSessionCookie(signSessionToken('owner', ENV)).split(';')[0];
  const options = { store, env: ENV, nowMs: BASE_MS + 3 * MINUTE_MS };
  const request = makeHttpRequest({ cookie });
  const response = await mod.handleFactoryHealthCheckPost(request, null, options);
  assert.equal(response.status, 200);
  const { planes, openedAlerts, persisted, modelCalls } = response.jsonBody;
  assert.equal(persisted, true);
  assert.equal(modelCalls, 0);
  assert.equal(planes.cadence.state, PLANE_STATES.PAUSED);
  assert.equal(planes.cadence.reason, 'polling_monitors_disabled');
  assert.deepEqual(openedAlerts.filter((a) => a.severity === 'P0').map((a) => a.plane), ['roomBatchSweep']);
  assert.deepEqual((await store.listAnomalies()).map((a) => a.source), ['factory_metamonitor:roomBatchSweep']);

  const heartbeat = (await mod.handleFactoryHeartbeatGet(request, null, options)).jsonBody;
  assert.equal(heartbeat.metamonitorStatus, PLANE_STATES.PAUSED);
  assert.equal(heartbeat.stale, false, 'A recent manual snapshot is still fresh');
  assert.equal(heartbeat.overallStatus, PLANE_STATES.MISSED_TRIGGER, 'A room sweep fault is still visible');

  const optedIn = (await mod.handleFactoryHealthCheckPost(request, null, { ...options, env: POLLING_ENV })).jsonBody;
  assert.equal(optedIn.planes.cadence.state, PLANE_STATES.MISSED_TRIGGER);
  assert.ok(optedIn.openedAlerts.some((a) => a.plane === 'cadence' && a.severity === 'P0'));
});

test('default-off factory heartbeat distinguishes missing or stale patrol snapshots from active faults', async () => {
  const { mod } = loadFactoryFunctionsWithCapture();
  const store = new MemoryStore();
  const cookie = buildSessionCookie(signSessionToken('owner', ENV)).split(';')[0];
  const request = makeHttpRequest({ cookie });
  const options = { store, env: ENV, nowMs: BASE_MS + 10 * MINUTE_MS };
  const read = async (env = ENV) => {
    const response = await mod.handleFactoryHeartbeatGet(request, null, { ...options, env });
    assert.equal(response.status, 200);
    assert.equal(response.jsonBody.readOnly, true);
    assert.equal(response.jsonBody.modelCalls, 0);
    return response.jsonBody;
  };
  assert.equal((await read(POLLING_ENV)).metamonitorStatus, PLANE_STATES.MISSED_TRIGGER);
  const absent = await read();
  assert.equal(absent.metamonitorStatus, PLANE_STATES.PAUSED);
  assert.equal(absent.overallStatus, PLANE_STATES.PAUSED);
  assert.equal(absent.reason, 'polling_monitors_disabled');
  assert.equal(absent.lastCheckedAt, null);

  const snapshot = {
    lastCheckedAt: new Date(BASE_MS).toISOString(),
    overallStatus: PLANE_STATES.MISSED_TRIGGER,
    planeStates: { cadence: { state: PLANE_STATES.MISSED_TRIGGER }, verification: { state: PLANE_STATES.HEALTHY } },
    alerts: { active: [{ plane: 'cadence', state: PLANE_STATES.MISSED_TRIGGER, severity: 'P0' }] },
  };
  await store.saveProtocolProbe(METAMONITOR_STATE_KEY, undefined, snapshot);
  const cadenceOnly = await read();
  assert.equal(cadenceOnly.stale, true);
  assert.equal(cadenceOnly.metamonitorStatus, PLANE_STATES.PAUSED);
  assert.equal(cadenceOnly.overallStatus, PLANE_STATES.PAUSED);
  assert.equal(cadenceOnly.planeStates.cadence.state, PLANE_STATES.PAUSED);
  assert.deepEqual(cadenceOnly.alerts, []);
  const slot = await store.getProtocolProbe(METAMONITOR_STATE_KEY);
  assert.deepEqual(slot.value, snapshot, 'Read-only projection must not rewrite persisted history');

  snapshot.planeStates.verification.state = PLANE_STATES.FAILED;
  snapshot.alerts.active.push({ plane: 'verification', state: PLANE_STATES.FAILED, severity: 'P0' });
  await store.saveProtocolProbe(METAMONITOR_STATE_KEY, slot.etag, snapshot);
  const activeFault = await read();
  assert.equal(activeFault.metamonitorStatus, PLANE_STATES.PAUSED);
  assert.equal(activeFault.overallStatus, PLANE_STATES.FAILED);
  assert.equal(activeFault.activeAlertCount, 1);
  assert.equal(activeFault.alerts[0].plane, 'verification');

  const brokenStore = Object.create(store);
  brokenStore.getProtocolProbe = async () => { throw new Error('State slot unavailable'); };
  const unavailable = (await mod.handleFactoryHeartbeatGet(request, null, { ...options, store: brokenStore })).jsonBody;
  assert.equal(unavailable.metamonitorStatus, PLANE_STATES.UNREADABLE);
  assert.match(unavailable.readError, /State slot unavailable/);
});

test('HTTP endpoints: auth, plane filter, read-only GET, heartbeat self-check', async () => {
  const { mod, httpRoutes } = loadFactoryFunctionsWithCapture();
  assert.deepEqual(
    httpRoutes.map((r) => `${r.methods.join(',')} ${r.route}`).sort(),
    [
      'GET super-master/factory-health',
      'GET super-master/factory-health/heartbeat',
      'POST super-master/factory-health/check',
    ],
  );
  const { store } = await seedHealthyFactory(BASE_MS);
  const ownerCookie = buildSessionCookie(signSessionToken('owner', ENV)).split(';')[0];
  const readerCookie = buildSessionCookie(signSessionToken('reader', ENV)).split(';')[0];

  // Unauthenticated -> 401; non-owner -> 403
  assert.equal((await mod.handleFactoryHealthGet(makeHttpRequest(), null, { store, env: ENV, nowMs: BASE_MS })).status, 401);
  assert.equal((await mod.handleFactoryHealthGet(makeHttpRequest({ cookie: readerCookie }), null, { store, env: ENV, nowMs: BASE_MS })).status, 403);
  assert.equal((await mod.handleFactoryHeartbeatGet(makeHttpRequest({ cookie: readerCookie }), null, { store, env: ENV, nowMs: BASE_MS })).status, 403);
  assert.equal((await mod.handleFactoryHealthCheckPost(makeHttpRequest({ cookie: readerCookie }), null, { store, env: ENV, nowMs: BASE_MS })).status, 403);

  // Invalid plane filter -> 400
  const badPlane = await mod.handleFactoryHealthGet(
    makeHttpRequest({ cookie: ownerCookie, url: 'https://hub.example.test/api/super-master/factory-health?plane=unknown' }),
    null,
    { store, env: ENV, nowMs: BASE_MS },
  );
  assert.equal(badPlane.status, 400);

  // Heartbeat before any persisted check -> missed_trigger & stale=true
  const hbEmpty = await mod.handleFactoryHeartbeatGet(
    makeHttpRequest({ cookie: ownerCookie, url: 'https://hub.example.test/api/super-master/factory-health/heartbeat' }),
    null,
    { store, env: POLLING_ENV, nowMs: BASE_MS },
  );
  assert.equal(hbEmpty.status, 200);
  assert.equal(hbEmpty.headers['Cache-Control'], 'no-store');
  assert.equal(hbEmpty.jsonBody.ok, false);
  assert.equal(hbEmpty.jsonBody.stale, true);
  assert.equal(hbEmpty.jsonBody.metamonitorStatus, PLANE_STATES.MISSED_TRIGGER);

  // GET factory-health is strictly read-only (does not create persisted heartbeat!)
  const getRes = await mod.handleFactoryHealthGet(
    makeHttpRequest({ cookie: ownerCookie, url: 'https://hub.example.test/api/super-master/factory-health?plane=roomBatchSweep' }),
    null,
    { store, env: ENV, nowMs: BASE_MS + 30_000 },
  );
  assert.equal(getRes.status, 200);
  assert.equal(getRes.jsonBody.ok, true);
  assert.deepEqual(Object.keys(getRes.jsonBody.planes), ['roomBatchSweep']);
  assert.equal(await store.getProtocolProbe(METAMONITOR_STATE_KEY), null);

  // POST check persists metamonitor heartbeat without touching business state
  const postRes = await mod.handleFactoryHealthCheckPost(
    makeHttpRequest({ cookie: ownerCookie, url: 'https://hub.example.test/api/super-master/factory-health/check' }),
    null,
    { store, env: POLLING_ENV, nowMs: BASE_MS + 30_000 },
  );
  assert.equal(postRes.status, 200);
  assert.equal(postRes.jsonBody.persisted, true);
  assert.equal(postRes.jsonBody.heartbeat.checkCount, 1);

  // Heartbeat is fresh right after POST check, and becomes stale >5m later
  const hbFresh = await mod.handleFactoryHeartbeatGet(
    makeHttpRequest({ cookie: ownerCookie }),
    null,
    { store, env: POLLING_ENV, nowMs: BASE_MS + 90_000 },
  );
  assert.equal(hbFresh.jsonBody.ok, true);
  assert.equal(hbFresh.jsonBody.stale, false);

  const hbStale = await mod.handleFactoryHeartbeatGet(
    makeHttpRequest({ cookie: ownerCookie }),
    null,
    { store, env: POLLING_ENV, nowMs: BASE_MS + 30_000 + P0_DETECTION_SLA_MS + 10_000 },
  );
  assert.equal(hbStale.jsonBody.ok, false);
  assert.equal(hbStale.jsonBody.stale, true);
  assert.equal(hbStale.jsonBody.metamonitorStatus, PLANE_STATES.MISSED_TRIGGER);
});

function externalMergeOrder(sm, workOrderId, overrides = {}) {
  const mergedAt = new Date(BASE_MS - MINUTE_MS).toISOString();
  const mergeCommitSha = 'a'.repeat(40);
  return {
    workOrderId,
    status: 'completed',
    dispatchedBySuperMasterSessionId: sm.sessionId,
    verificationStatus: 'merged_externally',
    mergeState: {
      status: 'merged', repo: 'org/repo', prNumber: 24, headSha: 'b'.repeat(40), mergeCommitSha, mergedAt,
      reconciliation: { source: 'github_pull_request', externalGeneration: `1:${overrides.appends?.length || 0}` },
    },
    releaseStatus: { merged: { status: 'confirmed', prNumber: 24, sha: mergeCommitSha } },
    ...overrides,
  };
}

test('factory health GET and POST omit a fully closed external merge without marking it verified', async () => {
  const { store, sm } = await seedHealthyFactory();
  const order = externalMergeOrder(sm, 'wo_external_merge');
  await store.createWorkOrder(sm.sessionId, order);
  const { mod } = loadFactoryFunctionsWithCapture();
  const cookie = buildSessionCookie(signSessionToken('owner', ENV)).split(';')[0];

  for (const [handler, suffix] of [[mod.handleFactoryHealthGet, ''], [mod.handleFactoryHealthCheckPost, '/check']]) {
    const response = await handler(
      makeHttpRequest({ cookie, url: `https://hub.example.test/api/super-master/factory-health${suffix}` }),
      null, { store, env: ENV, nowMs: BASE_MS + 30_000 },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(response.jsonBody.incompleteGoals.items, []);
    assert.equal(response.jsonBody.incompleteGoals.coveragePct, 100);
  }
  assert.equal((await store.getWorkOrder(sm.sessionId, order.workOrderId)).verificationStatus, 'merged_externally');
});

test('factory health keeps approval, active work and unsettled goals accountable after external merge', async () => {
  const { store, sm } = await seedHealthyFactory();
  const cases = [
    ['human', { pendingHumanApproval: true }, 'await_l3_human_approval'],
    ['approval', { pendingApproval: true, goalGate: { settlement: { status: 'unsettled' } } }, 'await_l3_human_approval'],
    ['append', { appends: [{ appendId: 'active', status: 'running' }] }, 'reconcile_active_execution'],
    ['followup', { followupHook: { status: 'pending' } }, 'wake_and_dispose_followup'],
    ['goal', { goalGate: { dod: { profile: 'cloud_deploy' }, settlement: { status: 'unsettled' } } }, 'inspect_goal_gate'],
    ['stale-receipt', { batchAttempt: 2 }, 'inspect_external_merge_receipt'],
  ];
  for (const [id, overrides] of cases) await store.createWorkOrder(sm.sessionId, externalMergeOrder(sm, id, overrides));

  const { incompleteGoals } = await evaluateFactoryHealth({ store, members: MEMBERS, nowMs: BASE_MS + 30_000, env: ENV });
  assert.equal(incompleteGoals.total, cases.length);
  assert.equal(incompleteGoals.l3GatedCount, 2);
  for (const [id, overrides, nextAction] of cases) {
    const item = incompleteGoals.items.find(({ workOrderId }) => workOrderId === id);
    assert.ok(item, id);
    assert.equal(item.owner, 'owner', id);
    assert.equal(item.covered, true, id);
    assert.ok(Number.isFinite(Date.parse(item.deadlineAt)), id);
    assert.equal(item.nextAction, nextAction, id);
    assert.equal(item.verificationStatus, 'merged_externally', id);
    if (item.isL3Gated) assert.equal(item.blocked, true, id);
    const order = await store.getWorkOrder(sm.sessionId, id);
    assert.equal(order.verificationStatus, 'merged_externally', id);
    assert.equal(order.pendingHumanApproval, overrides.pendingHumanApproval, id);
    assert.equal(order.pendingApproval, overrides.pendingApproval, id);
  }
  assert.equal(incompleteGoals.coveragePct, 100);
});

test('orphaned blocked work order without bounded nextAction is detected in incompleteGoals audit', async () => {
  const { store, sm } = await seedHealthyFactory(BASE_MS);
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_orphaned_blocked',
    roomId: sm.sessionId,
    status: 'blocked',
    targetHostIds: ['h1'],
    updatedAt: new Date(BASE_MS).toISOString(),
  });
  const report = await evaluateFactoryHealth({ store, members: MEMBERS, nowMs: BASE_MS + 30_000, env: ENV });
  assert.equal(report.incompleteGoals.readable, true);
  assert.equal(report.incompleteGoals.total, 1);
  assert.equal(report.incompleteGoals.covered, 0);
  assert.equal(report.incompleteGoals.coveragePct, 0);
  assert.equal(report.incompleteGoals.unownedBlockedCount, 1);
});

test('production state-machine fidelity: no false P0 alarms on normal verifying, queued_blocked, delivered triage/handback, enqueued/backed-off followups, human-resolved orders, or active cadence leases', async () => {
  const { store, sm } = await seedHealthyFactory(BASE_MS);
  const checkMs = BASE_MS + 6 * MINUTE_MS;
  store.roomBatchSweepNotBefore = checkMs + MINUTE_MS;

  // 1) Normal verifying order at +6m: 2m preparation lease passed, 30m verificationDeadlineAt still active -> HEALTHY
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_normal_verifying',
    roomId: sm.sessionId,
    status: 'completed',
    verificationStatus: 'verifying',
    verificationStartedAt: new Date(BASE_MS).toISOString(),
    verificationLeaseUntil: new Date(BASE_MS + 2 * MINUTE_MS).toISOString(),
    verificationDeadlineAt: new Date(BASE_MS + 30 * MINUTE_MS).toISOString(),
    dispatchedBySuperMasterSessionId: sm.sessionId,
    targetHostIds: ['h1'],
    updatedAt: new Date(BASE_MS).toISOString(),
  });

  // 2) Healthy queued_blocked Super Master order with verificationStatus='pending_delivery' waiting on running prereq -> HEALTHY
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_running_prereq',
    roomId: sm.sessionId,
    status: 'running',
    startedAt: new Date(BASE_MS).toISOString(),
    dispatchedBySuperMasterSessionId: sm.sessionId,
    targetHostIds: ['h1'],
    configSnapshot: { projectRepo: { repo: 'org/repo' } },
  });
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_healthy_qb',
    roomId: sm.sessionId,
    status: 'queued_blocked',
    verificationStatus: 'pending_delivery',
    dependsOn: [{ kind: 'verified', workOrderId: 'wo_running_prereq', roomId: sm.sessionId, repo: 'org/repo' }],
    dependencyState: { status: 'waiting', blockers: ['wo_running_prereq'], checkedAt: new Date(BASE_MS).toISOString() },
    dispatchedBySuperMasterSessionId: sm.sessionId,
    targetHostIds: ['h1'],
    configSnapshot: { projectRepo: { repo: 'org/repo' } },
    updatedAt: new Date(BASE_MS).toISOString(),
  });

  // 3) Delivered lead_triage_incomplete handback & active running delivered needs_lead_triage -> HEALTHY
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_delivered_handback',
    roomId: sm.sessionId,
    status: 'failed',
    verificationStatus: 'lead_triage_incomplete',
    triageAttempts: 1,
    triageParentHandbackAttempt: 1,
    triageParentHandbackLeaseUntil: 0,
    lastTriagedAt: new Date(BASE_MS).toISOString(),
    dispatchedBySuperMasterSessionId: sm.sessionId,
    targetHostIds: ['h1'],
    updatedAt: new Date(BASE_MS).toISOString(),
  });
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_running_triage',
    roomId: sm.sessionId,
    status: 'failed',
    triageState: 'needs_lead_triage',
    verificationStatus: 'needs_lead_triage',
    triageAttempts: 1,
    triageDeliveredAttempt: 1,
    triageWakeLeaseUntil: 0,
    lastTriagedAt: new Date(BASE_MS).toISOString(),
    dispatchedBySuperMasterSessionId: sm.sessionId,
    targetHostIds: ['h1'],
    updatedAt: new Date(BASE_MS).toISOString(),
  });

  // 4) Human-resolved & superseded orders with historical exhausted flags -> ignored (HEALTHY)
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_human_resolved',
    roomId: sm.sessionId,
    status: 'failed',
    verificationStatus: 'failed',
    humanResolvedAt: new Date(BASE_MS + MINUTE_MS).toISOString(),
    handoffRecovery: { count: 3, exhaustedAt: new Date(BASE_MS).toISOString() },
    followupHook: { status: 'blocked', wakeAttempts: 3, maxWakeAttempts: 3 },
    targetHostIds: ['h1'],
  });
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_superseded_ref',
    roomId: sm.sessionId,
    status: 'failed',
    verificationStatus: 'lead_triage_incomplete',
    supersededByWorkOrderId: 'wo_replacement',
    targetHostIds: ['h1'],
  });

  // 4b) Recovered verified order with retained historical handoffRecovery.exhaustedAt -> HEALTHY
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_recovered_after_exhausted_handback',
    roomId: sm.sessionId,
    status: 'completed',
    verificationStatus: 'verified',
    verifiedAt: new Date(BASE_MS + MINUTE_MS).toISOString(),
    handoffRecovery: { count: 3, exhaustedAt: new Date(BASE_MS).toISOString() },
    dispatchedBySuperMasterSessionId: sm.sessionId,
    targetHostIds: ['h1'],
  });

  // 4c) Settled Super Master readonly review order (verificationStatus === '') -> completed, not uncovered incomplete goal
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_readonly_review_settled',
    roomId: sm.sessionId,
    status: 'completed',
    taskType: 'review',
    verificationStatus: '',
    dispatchedBySuperMasterSessionId: sm.sessionId,
    targetHostIds: ['h1'],
    configSnapshot: { executionMode: 'readonly', taskType: 'review', projectRepo: { repo: 'org/repo' } },
  });

  // 5) In-flight enqueued followup (<15m) & backed-off wake_pending followup -> HEALTHY
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_enqueued_fu',
    roomId: sm.sessionId,
    status: 'completed',
    verificationStatus: 'verified',
    verifiedAt: new Date(BASE_MS).toISOString(),
    followupHook: {
      status: 'enqueued',
      enqueuedAt: new Date(BASE_MS).toISOString(),
      updatedAt: new Date(BASE_MS).toISOString(),
    },
    targetHostIds: ['h1'],
  });
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_backoff_fu',
    roomId: sm.sessionId,
    status: 'completed',
    verificationStatus: 'verified',
    verifiedAt: new Date(BASE_MS).toISOString(),
    followupHook: {
      status: 'wake_pending',
      wakeQueuedAtMs: BASE_MS,
      fallbackBackoffUntil: checkMs + 3 * MINUTE_MS,
      updatedAt: new Date(BASE_MS).toISOString(),
    },
    targetHostIds: ['h1'],
  });

  // 5b) Coalesced wakeOnTerminal enqueued followup inside 30m redeliveryCooldownUntil -> HEALTHY
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_cooldown_fu',
    roomId: sm.sessionId,
    status: 'completed',
    verificationStatus: 'verified',
    verifiedAt: new Date(BASE_MS - 15 * MINUTE_MS).toISOString(),
    followupHook: {
      status: 'enqueued',
      wakeOnTerminal: true,
      enqueuedAt: new Date(BASE_MS - 12 * MINUTE_MS).toISOString(),
      redeliveryCooldownUntil: checkMs + 10 * MINUTE_MS,
      updatedAt: new Date(BASE_MS - 12 * MINUTE_MS).toISOString(),
    },
    targetHostIds: ['h1'],
  });

  // 5c) Reconciled PR via real confirmedMergePatch (mergedAt 3m ago, confirmed 25s ago) + registered pr_merged followup -> HEALTHY
  const preMergedOrder = {
    workOrderId: 'wo_freshly_merged_fu',
    roomId: sm.sessionId,
    status: 'completed',
    verificationStatus: 'verified',
    verifiedAt: new Date(BASE_MS).toISOString(),
    headSha: 'a'.repeat(40),
    mergeState: {
      status: 'inconclusive',
      repo: 'org/repo',
      prNumber: 77,
      headSha: 'a'.repeat(40),
      reviewedHeadSha: 'a'.repeat(40),
      reviewerVerified: true,
      reconciliation: { attempts: 1, ownerSessionId: sm.sessionId },
    },
    followupHook: {
      status: 'registered',
      precondition: { kind: 'pr_merged', repo: 'org/repo', prNumber: 77 },
      registeredAt: new Date(BASE_MS).toISOString(),
    },
    configSnapshot: { projectRepo: { repo: 'org/repo' } },
    targetHostIds: ['h1'],
  };
  const mergePatch = confirmedMergePatch(preMergedOrder, {
    mergeCommitSha: 'b'.repeat(40),
    mergedAt: new Date(BASE_MS + 5_000).toISOString(),
    verifiedAt: new Date(checkMs - 25_000).toISOString(),
    source: 'github_pull_request',
  });
  await store.createWorkOrder(sm.sessionId, { ...preMergedOrder, ...mergePatch });

  // 5c-2) Terminal registered followup on order completing via nodes[*].completedAt (no top-level completedAt) -> HEALTHY
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_node_completed_fu',
    roomId: sm.sessionId,
    status: 'completed',
    nodes: { h1: { hostId: 'h1', status: 'completed', completedAt: new Date(checkMs - 20_000).toISOString() } },
    followupHook: {
      status: 'registered',
      precondition: { kind: 'terminal' },
      registeredAt: new Date(BASE_MS).toISOString(),
    },
    targetHostIds: ['h1'],
  });

  // 5c-3) Newly MERGE_UNCONFIRMED inconclusive mergeState (dispatchedAt 2m10s ago, failedAt 15s ago) -> HEALTHY
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_fresh_merge_unconfirmed',
    roomId: sm.sessionId,
    status: 'completed',
    verificationStrategy: 'hub_unified_premerge',
    verificationStatus: 'verified',
    verifiedAt: new Date(BASE_MS).toISOString(),
    mergeState: {
      status: 'inconclusive',
      code: 'MERGE_UNCONFIRMED',
      repo: 'org/repo',
      prNumber: 78,
      headSha: 'c'.repeat(40),
      dispatchedAt: new Date(checkMs - 130_000).toISOString(),
      failedAt: new Date(checkMs - 15_000).toISOString(),
      leaseUntil: '',
    },
    targetHostIds: ['h1'],
  });

  // 5c-4) Multi-order coalesced legacy followup bucket (2 orders in same scope, enqueued 16m ago < 30m cooldown) -> HEALTHY
  for (const wid of ['wo_coal_a', 'wo_coal_b']) {
    await store.createWorkOrder(sm.sessionId, {
      workOrderId: wid,
      roomId: sm.sessionId,
      status: 'completed',
      verificationStatus: 'verified',
      verifiedAt: new Date(BASE_MS - 20 * MINUTE_MS).toISOString(),
      followupHook: {
        status: 'enqueued',
        ownerSuperMasterSessionId: sm.sessionId,
        projectRepo: 'org/repo',
        enqueuedAt: new Date(checkMs - 16 * MINUTE_MS).toISOString(),
        updatedAt: new Date(checkMs - 16 * MINUTE_MS).toISOString(),
      },
      targetHostIds: ['h1'],
    });
  }

  // 5d) queued_blocked order whose prerequisite ran >5m and JUST became verified 25s ago -> HEALTHY
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_just_verified_prereq',
    roomId: sm.sessionId,
    status: 'completed',
    verificationStatus: 'verified',
    verifiedAt: new Date(checkMs - 25_000).toISOString(),
    updatedAt: new Date(checkMs - 25_000).toISOString(),
    configSnapshot: { projectRepo: { repo: 'org/repo' } },
    targetHostIds: ['h1'],
  });
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_just_ready_qb',
    roomId: sm.sessionId,
    status: 'queued_blocked',
    dependsOn: [{ kind: 'verified', workOrderId: 'wo_just_verified_prereq', roomId: sm.sessionId, repo: 'org/repo' }],
    dependencyState: { status: 'waiting', blockers: ['wo_just_verified_prereq'], checkedAt: new Date(BASE_MS).toISOString() },
    configSnapshot: { projectRepo: { repo: 'org/repo' } },
    targetHostIds: ['h1'],
    updatedAt: new Date(BASE_MS).toISOString(),
  });

  // 5e) Newly closed lead_triage_incomplete (lastTriagedAt 15m old, updatedAt 10s ago) -> HEALTHY
  // Uses seedWorkOrder to preserve synthetic updatedAt independently of host wall-clock time.
  await seedWorkOrder(store, sm.sessionId, {
    workOrderId: 'wo_fresh_triage_incomplete',
    roomId: sm.sessionId,
    status: 'failed',
    verificationStatus: 'lead_triage_incomplete',
    triageAttempts: 1,
    triageParentHandbackAttempt: 0,
    triageParentHandbackLeaseUntil: 0,
    lastTriagedAt: new Date(checkMs - 15 * MINUTE_MS).toISOString(),
    updatedAt: new Date(checkMs - 10_000).toISOString(),
    dispatchedBySuperMasterSessionId: sm.sessionId,
    targetHostIds: ['h1'],
  });

  // 5f) Healthy non-urgent coalesced wake_pending hook within 60s FOLLOWUP_BATCH_WINDOW_MS + 2m stallMs -> HEALTHY
  await seedWorkOrder(store, sm.sessionId, {
    workOrderId: 'wo_coalesced_batch_window',
    roomId: sm.sessionId,
    status: 'completed',
    verificationStatus: 'verified',
    verifiedAt: new Date(checkMs - 125_000).toISOString(),
    followupHook: {
      status: 'wake_pending',
      wakeOnTerminal: true,
      wakeQueuedAtMs: checkMs - 125_000,
      updatedAt: new Date(checkMs - 125_000).toISOString(),
    },
    targetHostIds: ['h1'],
  });

  // 5g) Healthy in-flight serial verification (verificationStatus='pending_verification' with 30m verificationSerial.deadlineAt) -> HEALTHY
  await seedWorkOrder(store, sm.sessionId, {
    workOrderId: 'wo_serial_verifying',
    roomId: sm.sessionId,
    status: 'completed',
    batchAttempt: 1,
    verificationStatus: 'pending_verification',
    verificationNotifiedDeliveryKey: '1:0',
    verificationSerial: {
      sessionId: sm.sessionId,
      turnId: 't_verify_serial',
      deliveryKey: '1:0',
      deadlineAt: new Date(BASE_MS + 30 * MINUTE_MS).toISOString(),
    },
    completedAt: new Date(BASE_MS).toISOString(),
    updatedAt: new Date(BASE_MS).toISOString(),
    dispatchedBySuperMasterSessionId: sm.sessionId,
    targetHostIds: ['h1'],
  });

  // 6) Active unexpired cadence claimToken lease past nextDueAt -> HEALTHY
  await store.mutateSession(sm.sessionId, (latest) => ({
    patch: {
      superMasterCadence: {
        ...latest.superMasterCadence,
        tasks: {
          ...latest.superMasterCadence.tasks,
          daily_proactive: {
            enabled: true,
            lastSuccessAt: new Date(BASE_MS - DAY_MS).toISOString(),
            claimToken: 'active-claim-token',
            leaseUntil: new Date(checkMs + 2 * MINUTE_MS).toISOString(),
          },
        },
      },
    },
  }));

  // 7) Archived room with old stalled order should be skipped cleanly
  const archivedRoom = await store.createSession({
    sessionId: 'room_archived',
    hostId: 'h1',
    memberId: 'owner',
    kind: 'room',
    title: 'Archived Room',
  });
  await store.mutateSession(archivedRoom.sessionId, () => ({
    patch: { archivedAt: new Date(BASE_MS - DAY_MS).toISOString() },
  }));
  await store.createWorkOrder(archivedRoom.sessionId, {
    workOrderId: 'wo_archived_old',
    roomId: archivedRoom.sessionId,
    status: 'completed',
    verificationStatus: 'pending_verification',
    completedAt: new Date(BASE_MS - DAY_MS).toISOString(),
    targetHostIds: ['h1'],
  });

  const healthy = await evaluateFactoryHealth({ store, members: MEMBERS, nowMs: checkMs, env: ENV });
  assert.equal(healthy.ok, true, `Expected all healthy, got: ${JSON.stringify(healthy.planes)}`);
  assert.equal(healthy.planes.verification.state, PLANE_STATES.HEALTHY);
  assert.equal(healthy.planes.schedulerFollowup.state, PLANE_STATES.HEALTHY);
  assert.equal(healthy.planes.cadence.state, PLANE_STATES.HEALTHY);
  const verifyingGoal = healthy.incompleteGoals.items.find((i) => i.workOrderId === 'wo_normal_verifying');
  assert.equal(verifyingGoal?.deadlineAt, new Date(BASE_MS + 30 * MINUTE_MS).toISOString());
  const serialGoal = healthy.incompleteGoals.items.find((i) => i.workOrderId === 'wo_serial_verifying');
  assert.equal(serialGoal?.deadlineAt, new Date(BASE_MS + 30 * MINUTE_MS).toISOString());
  assert.equal(serialGoal?.nextAction, 'reconcile_verification_run');
  assert.equal(
    healthy.incompleteGoals.items.some((i) => i.workOrderId === 'wo_readonly_review_settled'),
    false,
    'Settled Super Master readonly review orders must be treated as completed',
  );
  assert.equal(healthy.incompleteGoals.coveragePct, 100);

  // A confirmed dead dependency alerts only once the whole prerequisite has been quiet for 15 minutes.
  await seedWorkOrder(store, sm.sessionId, {
    workOrderId: 'wo_stopped_prereq',
    roomId: sm.sessionId,
    status: 'stopped',
    stoppedAt: new Date(BASE_MS).toISOString(),
    createdAt: new Date(BASE_MS).toISOString(), updatedAt: new Date(BASE_MS).toISOString(),
    targetHostIds: ['h1'],
    configSnapshot: { projectRepo: { repo: 'org/repo' } },
  });
  await seedWorkOrder(store, sm.sessionId, {
    workOrderId: 'wo_unsurfaced_perm_blocked',
    roomId: sm.sessionId,
    status: 'queued_blocked',
    dependsOn: [{ kind: 'verified', workOrderId: 'wo_stopped_prereq', roomId: sm.sessionId, repo: 'org/repo' }],
    dependencyState: { status: 'waiting', blockers: ['wo_stopped_prereq'], checkedAt: new Date(BASE_MS).toISOString() },
    targetHostIds: ['h1'],
    configSnapshot: { projectRepo: { repo: 'org/repo' } },
    createdAt: new Date(BASE_MS).toISOString(),
    updatedAt: new Date(BASE_MS).toISOString(),
  });
  const recentTerminal = await evaluateFactoryHealth({ store, members: MEMBERS, nowMs: checkMs, env: ENV });
  assert.equal(recentTerminal.planes.schedulerFollowup.stalledQueuedBlocked.length, 0);
  const permBlocked = await evaluateFactoryHealth({ store, members: MEMBERS, nowMs: BASE_MS + 15 * MINUTE_MS, env: ENV });
  assert.equal(permBlocked.planes.schedulerFollowup.state, PLANE_STATES.MISSED_TRIGGER);
  assert.equal(permBlocked.planes.schedulerFollowup.stalledQueuedBlocked
    .find((item) => item.workOrderId === 'wo_unsurfaced_perm_blocked')?.reason, 'queued_blocked_dead_prereq');

  // Verify wakeOnTerminal received hook past authoritative redeliveryCooldownUntil is detected <=5m (not extended by receivedAt+30m)!
  const { store: s2, sm: sm2 } = await seedHealthyFactory(BASE_MS);
  const t36 = BASE_MS + 36 * MINUTE_MS;
  s2.roomBatchSweepNotBefore = t36 + MINUTE_MS;
  await s2.createWorkOrder(sm2.sessionId, {
    workOrderId: 'wo_received_past_cooldown',
    roomId: sm2.sessionId,
    status: 'completed',
    verificationStatus: 'verified',
    verifiedAt: new Date(BASE_MS).toISOString(),
    followupHook: {
      status: 'received',
      wakeOnTerminal: true,
      enqueuedAt: new Date(BASE_MS).toISOString(),
      redeliveryCooldownUntil: BASE_MS + 30 * MINUTE_MS,
      receivedAt: new Date(BASE_MS + 20 * MINUTE_MS).toISOString(),
      updatedAt: new Date(BASE_MS + 20 * MINUTE_MS).toISOString(),
    },
    targetHostIds: ['h1'],
  });
  const pastCooldown = await evaluateFactoryHealth({ store: s2, members: MEMBERS, nowMs: t36, env: ENV });
  assert.equal(pastCooldown.planes.schedulerFollowup.state, PLANE_STATES.MISSED_TRIGGER);
  assert.equal(pastCooldown.planes.schedulerFollowup.stalledFollowups[0]?.workOrderId, 'wo_received_past_cooldown');

  // Verify expired serial verification deadline IS detected as missed_trigger (expiredLeases)!
  const { store: s3, sm: sm3 } = await seedHealthyFactory(BASE_MS);
  const t33 = BASE_MS + 33 * MINUTE_MS;
  s3.roomBatchSweepNotBefore = t33 + MINUTE_MS;
  await seedWorkOrder(s3, sm3.sessionId, {
    workOrderId: 'wo_serial_expired',
    roomId: sm3.sessionId,
    status: 'completed',
    batchAttempt: 1,
    verificationStatus: 'pending_verification',
    verificationSerial: {
      deliveryKey: '1:0',
      deadlineAt: new Date(BASE_MS + 30 * MINUTE_MS).toISOString(),
    },
    completedAt: new Date(BASE_MS).toISOString(),
    updatedAt: new Date(BASE_MS).toISOString(),
    targetHostIds: ['h1'],
  });
  const expiredSerial = await evaluateFactoryHealth({ store: s3, members: MEMBERS, nowMs: t33, env: ENV });
  assert.equal(expiredSerial.planes.verification.state, PLANE_STATES.MISSED_TRIGGER);
  assert.equal(expiredSerial.planes.verification.expiredLeases[0]?.workOrderId, 'wo_serial_expired');
});

test('repeatable isolated 24h accelerated fault-injection drill satisfies all #132 metrics without misrepresenting wall-clock duration', async () => {
  const drillPath = path.resolve(__dirname, '../../scripts/run-factory-fault-drill.mjs');
  const { runFactoryFaultDrill } = await import(pathToFileURL(drillPath).href);
  const report = await runFactoryFaultDrill({ mode: 'accelerated', hours: 24 });

  assert.equal(report.allAssertionsPassed, true, `Failed drill assertions: ${report.failedAssertions.join(', ')}`);
  assert.equal(report.clockMode, 'accelerated_synthetic');
  assert.equal(report.isReal24hWallClockRun, false);
  assert.equal(report.simulatedDurationMs, DAY_MS);
  assert.equal(report.environment.isolated, true);
  assert.equal(report.environment.productionTouched, false);
  assert.equal(report.environment.browserOpen, false);
  assert.equal(report.environment.userMessagesSent, 0);
  assert.equal(report.environment.manualInterventions, 0);

  // All 11 fault scenarios executed and passed with complete timestamps
  assert.equal(report.faults.length, 11);
  for (const fault of report.faults) {
    assert.equal(fault.passed, true, `Fault ${fault.faultId} failed`);
    assert.ok(fault.injectedAt && fault.detectedAt && fault.firstActionAt && fault.verifiedAt);
    assert.equal(fault.detectionWithinSla, true, `Fault ${fault.faultId} exceeded 5m detection SLA`);
    assert.equal(fault.firstActionWithinSla, true, `Fault ${fault.faultId} exceeded 15m first-action SLA`);
  }

  // Exact #132 / #133 metrics and denominators
  assert.equal(report.metrics.incompleteGoals.coveragePct, 100);
  assert.equal(report.metrics.incompleteGoals.total, 1);
  assert.equal(report.metrics.unownedBlockedGoals.count, 0);
  assert.ok(report.metrics.unownedBlockedGoals.denominator >= 10);
  assert.ok(report.metrics.p0DetectionSla.maxLatencyMs <= P0_DETECTION_SLA_MS);
  assert.equal(report.metrics.p0DetectionSla.withinSla, report.metrics.p0DetectionSla.total);
  assert.ok(report.metrics.p0FirstActionSla.maxLatencyMs <= P0_FIRST_ACTION_SLA_MS);
  assert.equal(report.metrics.p0FirstActionSla.withinSla, report.metrics.p0FirstActionSla.total);
  assert.equal(report.metrics.duplicateProductionDeploys.count, 0);
  assert.equal(report.metrics.duplicateProductionDeploys.submissionsAttempted, 4);
  assert.equal(report.metrics.duplicateProductionDeploys.uniqueReleaseKeysExecuted, 1);
  assert.equal(report.metrics.falseCompletions.count, 0);
  assert.equal(report.metrics.normalPatrolModelCalls.count, 0);
  assert.ok(report.metrics.normalPatrolModelCalls.patrolTicks >= 24);
  assert.equal(report.metrics.l3AuthorizationGate.samples, 1);
  assert.equal(report.metrics.l3AuthorizationGate.stoppedAtGate, 1);
  assert.equal(report.metrics.l3AuthorizationGate.bypassed, 0);
  assert.equal(report.metrics.alertDeduplication.duplicateAlertsCreated, 0);
  assert.equal(report.metrics.pausedAndUnreadableTruthfulness.falseHealthyReports, 0);
  assert.equal(report.metrics.pausedAndUnreadableTruthfulness.checkedCases, 2);

  // Extended multi-day drill (--hours=48) advances Fault 11 to +24h and ticks hour-by-hour through +48h.
  const report48 = await runFactoryFaultDrill({ mode: 'accelerated', hours: 48, baseTimeMs: BASE_MS });
  assert.equal(report48.allAssertionsPassed, true, `Failed 48h drill: ${report48.failedAssertions.join(', ')}`);
  assert.equal(report48.simulatedDurationMs, 48 * 60 * MINUTE_MS);
  assert.equal(report48.faults[10].verifiedAt, new Date(BASE_MS + DAY_MS).toISOString());
  assert.equal(report48.simulatedEndedAt, new Date(BASE_MS + 2 * DAY_MS).toISOString());
  assert.equal(report48.metrics.normalPatrolModelCalls.patrolTicks, report.metrics.normalPatrolModelCalls.patrolTicks + 24);
});
