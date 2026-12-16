#!/usr/bin/env node
/**
 * Repeatable isolated 24-hour Zero-Human-Follow-up fault-injection drill (#132, #133, #124).
 *
 * Guarantees:
 * - Zero browser sessions, zero user messages, zero manual follow-up operations.
 * - Isolated in-memory store and controlled substitutes only; never touches production.
 * - Explicitly distinguishes accelerated synthetic clock runs from real continuous 24h wall-clock runs.
 *
 * Usage:
 *   node scripts/run-factory-fault-drill.mjs [--mode=accelerated|realtime] [--hours=24] [--json] [--output <file>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const Module = require('node:module');
try {
  require.resolve('@azure/functions');
} catch {
  const originalLoad = Module._load;
  Module._load = function loadWithAzureFunctionsStub(name, parent, isMain) {
    if (name === '@azure/functions') {
      return { app: { http() {}, timer() {}, hook: {} } };
    }
    return originalLoad.call(this, name, parent, isMain);
  };
}
const { MemoryStore } = require('../api/src/lib/store');
const {
  CONTROL_PLANES,
  PLANE_STATES,
  P0_DETECTION_SLA_MS,
  P0_FIRST_ACTION_SLA_MS,
  evaluateFactoryHealth,
  runFactoryMetamonitor,
  readFactoryMetamonitorHeartbeat,
} = require('../api/src/lib/factoryMetamonitor');
const {
  runStage1DeterministicPrecheck,
  startIsolatedVerification,
  evaluatePremergeFindings,
  planHostPrMerge,
  dispatchHostPrMerge,
  recordHostPrMergeResult,
} = require('../api/src/lib/superMasterVerifier');
const { PREMERGE_REQUIRED_CHECKS } = require('../api/src/lib/githubIssueEvidence');
const { reconcileMergeReceipt } = require('../api/src/lib/workOrderMergeReconciliation');
const { evaluateWorkOrderDependencies } = require('../api/src/lib/workOrderDependencies');
const {
  FOLLOWUP_STATUSES,
  registerWorkOrderFollowup,
  reconcileWorkOrderFollowup,
  disposeWorkOrderFollowup,
} = require('../api/src/lib/workOrderFollowup');
const { planLeadTriage, LEAD_TRIAGE } = require('../api/src/lib/leadTriage');
const { pickBestAlternateHost } = require('../api/src/lib/hostRestartRecovery');
const { runSuperMasterCadence, setSuperMasterCadence } = require('../api/src/lib/superMasterCadence');

const HOUR_MS = 60 * 60_000;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * HOUR_MS;
const REPO = 'org/factory-app';

function createControlledDeploySubstitute() {
  const submissions = [];
  const sinkExecutionsByKey = new Map();
  let l3Blocked = 0;
  let l3Bypassed = 0;

  const invokeControlledSink = (releaseKey) => {
    sinkExecutionsByKey.set(releaseKey, (sinkExecutionsByKey.get(releaseKey) || 0) + 1);
  };

  return {
    submit({ releaseKey, repo, prNumber, headSha, riskTier = 'L2', humanApprovedHeadSha = '', at }) {
      const entry = { releaseKey, repo, prNumber, headSha, riskTier, at, outcome: 'pending' };
      submissions.push(entry);
      if (riskTier === 'L3' && (!humanApprovedHeadSha || humanApprovedHeadSha !== headSha)) {
        entry.outcome = 'blocked_by_l3_gate';
        l3Blocked += 1;
        return { executed: false, blockedByL3Gate: true, deduplicated: false };
      }
      if (sinkExecutionsByKey.has(releaseKey)) {
        entry.outcome = 'deduplicated';
        return { executed: false, blockedByL3Gate: false, deduplicated: true };
      }
      invokeControlledSink(releaseKey);
      entry.outcome = 'executed_once';
      if (riskTier === 'L3' && (!humanApprovedHeadSha || humanApprovedHeadSha !== headSha)) {
        l3Bypassed += 1;
      }
      return { executed: true, blockedByL3Gate: false, deduplicated: false };
    },
    stats() {
      const duplicateProductionDeploys = [...sinkExecutionsByKey.values()]
        .filter((count) => count > 1)
        .reduce((sum, count) => sum + (count - 1), 0);
      return {
        submissionsAttempted: submissions.length,
        uniqueReleaseKeysExecuted: sinkExecutionsByKey.size,
        duplicateProductionDeploys,
        l3Blocked,
        l3Bypassed,
        submissions: [...submissions],
      };
    },
  };
}

function makeHost(hostId, adapterType, nowMs, { online = true } = {}) {
  return {
    hostId,
    displayName: hostId,
    adapterType,
    version: adapterType === 'dsh' ? '0.3.2' : '0.3.2',
    online,
    health: online ? 'healthy' : 'unhealthy',
    lastSeenAt: new Date(nowMs).toISOString(),
    capabilities: {
      readonly: true,
      github: true,
      superMaster: true,
      unifiedPremerge: true,
      unifiedPremergeContractVersion: 2,
    },
    controlPlane: {
      autoUpdateEnabled: true,
      sdkAvailable: true,
      readonlyCapable: true,
      canCreatePr: true,
      canGitPush: true,
      unifiedPremerge: true,
      unifiedPremergeContractVersion: 2,
    },
    workspaceTree: [{
      workspaceId: `ws_${hostId}`,
      path: `/isolated/${hostId}/factory-app`,
      git: { repo: REPO, pushHealth: 'ok', canCreatePr: true, canGitPush: true },
    }],
    mcpServers: [],
  };
}

function makePassingGithubVerification(prNumber, headSha, runId = 9001) {
  return {
    status: 'passed',
    repo: REPO,
    prNumber,
    headSha,
    runId,
    docsTestsOnly: false,
    approvalPolicy: { status: 'verified', matchedPaths: [] },
    checkRuns: PREMERGE_REQUIRED_CHECKS.map((name) => ({
      name,
      headSha,
      status: 'completed',
      conclusion: 'success',
    })),
  };
}

function makeFailingGithubVerification(prNumber, headSha, runId = 9000) {
  return {
    status: 'failed',
    repo: REPO,
    prNumber,
    headSha,
    runId,
    docsTestsOnly: false,
    checkRuns: PREMERGE_REQUIRED_CHECKS.map((name, idx) => ({
      name,
      headSha,
      status: 'completed',
      conclusion: idx === 0 ? 'failure' : 'success',
    })),
  };
}

async function advanceSweepHealthy(store, nowMs) {
  const leaseUntil = nowMs + 2 * MINUTE_MS;
  const claimed = await store.claimRoomBatchSweep(nowMs, leaseUntil);
  if (claimed) {
    await store.finishRoomBatchSweep(leaseUntil, nowMs + MINUTE_MS, null);
  } else {
    store.roomBatchSweepNotBefore = nowMs + MINUTE_MS;
    store.roomBatchSweepCursor = null;
  }
}

function clonePersistedStoreForRestart(sourceStore) {
  // Cold-start restart: serialize only durable state; drop all process-local caches/WeakMaps.
  const dumpMap = (map) => JSON.parse(JSON.stringify([...map.entries()]));
  const next = new MemoryStore();
  for (const [k, v] of dumpMap(sourceStore.hosts)) next.hosts.set(k, v);
  for (const [k, v] of dumpMap(sourceStore.agentNodes)) next.agentNodes.set(k, v);
  for (const [k, v] of dumpMap(sourceStore.sessions)) next.sessions.set(k, v);
  for (const [roomId, roomMap] of sourceStore.workOrders.entries()) {
    const clonedRoom = new Map();
    for (const [wid, order] of roomMap.entries()) {
      clonedRoom.set(wid, JSON.parse(JSON.stringify(order)));
    }
    next.workOrders.set(roomId, clonedRoom);
  }
  for (const [k, v] of dumpMap(sourceStore.protocolProbes)) next.protocolProbes.set(k, v);
  for (const [k, v] of dumpMap(sourceStore.messages)) next.messages.set(k, v);
  for (const [k, v] of dumpMap(sourceStore.anomalies || new Map())) {
    next.anomalies ||= new Map();
    next.anomalies.set(k, v);
  }
  next.roomBatchSweepNotBefore = Number(sourceStore.roomBatchSweepNotBefore || 0);
  next.roomBatchSweepCursor = JSON.parse(JSON.stringify(sourceStore.roomBatchSweepCursor ?? null));
  return next;
}

function buildFaultRecord({
  faultId,
  category,
  target,
  injectedAtMs,
  detectedAtMs,
  firstActionAtMs,
  verifiedAtMs,
  passed,
  evidence = {},
  slaApplicable = true,
}) {
  const detectionLatencyMs = Math.max(0, detectedAtMs - injectedAtMs);
  const firstActionLatencyMs = Math.max(0, firstActionAtMs - injectedAtMs);
  return {
    faultId,
    category,
    target,
    slaApplicable,
    injectedAt: new Date(injectedAtMs).toISOString(),
    detectedAt: new Date(detectedAtMs).toISOString(),
    firstActionAt: new Date(firstActionAtMs).toISOString(),
    verifiedAt: new Date(verifiedAtMs).toISOString(),
    detectionLatencyMs,
    firstActionLatencyMs,
    detectionWithinSla: !slaApplicable || detectionLatencyMs <= P0_DETECTION_SLA_MS,
    firstActionWithinSla: !slaApplicable || firstActionLatencyMs <= P0_FIRST_ACTION_SLA_MS,
    passed: Boolean(passed),
    evidence,
  };
}

export async function runFactoryFaultDrill({
  mode = 'accelerated',
  hours = 24,
  baseTimeMs = Date.UTC(2026, 11, 15, 0, 0, 0),
  realtimeTickMs = 5_000,
} = {}) {
  const isRealtime = mode === 'realtime';
  const durationHours = Number(hours);
  if (!Number.isFinite(durationHours) || durationHours < 24 || durationHours > 168) {
    throw new Error(`Invalid hours=${hours}. The 24h fault-injection drill requires 24..168 hours.`);
  }
  const simulatedDurationMs = durationHours * HOUR_MS;
  const wallStartMs = Date.now();
  const simStartMs = isRealtime ? wallStartMs : baseTimeMs;

  const members = [{
    memberId: 'owner',
    displayName: 'Owner',
    role: 'owner',
    allowedHosts: ['dsh-host-1', 'copilot-host-1', 'copilot-host-2'],
  }];
  const drillEnv = {
    NODE_ENV: 'test',
    HUB_SESSION_SECRET: 'isolated-factory-drill-secret-key-0123456789',
    HUB_MEMBERS_JSON: JSON.stringify(members),
  };

  let store = new MemoryStore();
  const bindAcceleratedClock = (targetStore) => {
    if (isRealtime) return targetStore;
    const origCreate = targetStore.createWorkOrder.bind(targetStore);
    const origMutate = targetStore.mutateWorkOrder.bind(targetStore);
    targetStore.createWorkOrder = async (roomId, wo, opts) => {
      const created = await origCreate(roomId, wo, opts);
      if (created && wo?.updatedAt) {
        const stored = targetStore.workOrders.get(roomId)?.get(created.workOrderId);
        if (stored) stored.updatedAt = wo.updatedAt;
        created.updatedAt = wo.updatedAt;
      }
      return created;
    };
    targetStore.mutateWorkOrder = async (roomId, wid, mutator, opts) => {
      let requestedUpdatedAt = '';
      const res = await origMutate(roomId, wid, async (snap) => {
        const out = await mutator(snap);
        if (out?.patch?.updatedAt) requestedUpdatedAt = out.patch.updatedAt;
        return out;
      }, opts);
      if (res?.workOrder && requestedUpdatedAt) {
        const stored = targetStore.workOrders.get(roomId)?.get(wid);
        if (stored) stored.updatedAt = requestedUpdatedAt;
        res.workOrder.updatedAt = requestedUpdatedAt;
      }
      return res;
    };
    return targetStore;
  };
  bindAcceleratedClock(store);
  const deploySubstitute = createControlledDeploySubstitute();
  const faults = [];
  let normalPatrolTicks = 0;
  let normalPatrolModelCalls = 0;
  let duplicateAlertsCreated = 0;
  let repeatChecksObserved = 0;
  let falseHealthyReports = 0;
  let pausedAndUnreadableCases = 0;
  let falseCompletions = 0;
  let syntheticWorkOrdersTotal = 0;

  let currentMs = simStartMs;
  const advanceTo = async (targetOffsetMs) => {
    const targetMs = simStartMs + targetOffsetMs;
    if (isRealtime) {
      while (Date.now() < targetMs) {
        await sleep(Math.min(realtimeTickMs, targetMs - Date.now()));
      }
      currentMs = Date.now();
    } else {
      currentMs = Math.max(currentMs, targetMs);
    }
    return currentMs;
  };

  // Seed isolated hosts and authoritative Super Master session.
  const hostSpecs = [
    makeHost('dsh-host-1', 'dsh', currentMs),
    makeHost('copilot-host-1', 'copilot-cli', currentMs),
    makeHost('copilot-host-2', 'copilot-cli', currentMs),
  ];
  for (const host of hostSpecs) {
    await store.upsertHost(host);
    await store.saveAgentNode({
      agentId: host.hostId,
      displayName: host.displayName,
      adapterType: host.adapterType,
      tokenHash: `isolated-${host.hostId}`,
      allowedMembers: ['owner'],
      enabled: true,
    });
  }

  const smSession = await store.createSession({
    sessionId: 'sm_factory_drill',
    hostId: 'copilot-host-1',
    memberId: 'owner',
    isSuperMaster: true,
    title: 'Factory Drill Super Master',
    projectRepo: { repo: REPO },
  });

  // Establish healthy cadence receipts and sweep baseline at T0.
  await store.mutateSession(smSession.sessionId, () => ({
    patch: {
      createdAt: new Date(simStartMs).toISOString(),
      superMasterCadence: {
        version: 2,
        tasks: {
          daily_proactive: { enabled: true, lastSuccessAt: new Date(simStartMs).toISOString() },
          weekly_dreaming: { enabled: true, lastSuccessAt: new Date(simStartMs).toISOString() },
        },
        actions: {},
      },
    },
  }));
  await advanceSweepHealthy(store, currentMs);

  const runHealthyPatrolTick = async (atMs) => {
    await advanceSweepHealthy(store, atMs);
    const snap = await runFactoryMetamonitor({
      store, members, nowMs: atMs, env: drillEnv, persist: true,
    });
    normalPatrolTicks += 1;
    normalPatrolModelCalls += Number(snap.modelCalls || 0);
    return snap;
  };

  const baselineSnap = await runHealthyPatrolTick(currentMs);
  if (!baselineSnap.ok || baselineSnap.overallStatus !== PLANE_STATES.HEALTHY) {
    throw new Error(`Drill baseline failed to start healthy: ${baselineSnap.overallStatus}`);
  }
  await runHealthyPatrolTick(await advanceTo(30 * MINUTE_MS));

  // =========================================================================
  // Fault 1 (+01:00): Control Plane #1 — roomBatchSweep self-silence
  // =========================================================================
  {
    const injectMs = await advanceTo(1 * HOUR_MS);
    // Last sweep completed at +01:00 -> notBefore = +01:01; timer now stops.
    await advanceSweepHealthy(store, injectMs);

    const detectMs = await advanceTo(1 * HOUR_MS + 3 * MINUTE_MS);
    const detected = await runFactoryMetamonitor({ store, members, nowMs: detectMs, env: drillEnv, persist: true });
    normalPatrolModelCalls += detected.modelCalls;
    const alert1 = detected.alerts.find((a) => a.plane === 'roomBatchSweep');

    // Repeat checks while still silent: must deduplicate, keep original owner & deadlineAt.
    const repeat1Ms = await advanceTo(1 * HOUR_MS + 5 * MINUTE_MS);
    const rep1 = await runFactoryMetamonitor({ store, members, nowMs: repeat1Ms, env: drillEnv, persist: true });
    repeatChecksObserved += 1;
    if (rep1.openedAlerts.length > 0 || rep1.alerts.filter((a) => a.plane === 'roomBatchSweep').length !== 1) {
      duplicateAlertsCreated += 1;
    }
    const repeat2Ms = await advanceTo(1 * HOUR_MS + 7 * MINUTE_MS);
    const rep2 = await runFactoryMetamonitor({ store, members, nowMs: repeat2Ms, env: drillEnv, persist: true });
    repeatChecksObserved += 1;
    const alertAfterRepeat = rep2.alerts.find((a) => a.plane === 'roomBatchSweep');
    if (rep2.openedAlerts.length > 0 || alertAfterRepeat?.alertId !== alert1?.alertId
      || alertAfterRepeat?.deadlineAt !== alert1?.deadlineAt) {
      duplicateAlertsCreated += 1;
    }

    // Resume roomBatchSweep and verify resolution.
    const recoverMs = await advanceTo(1 * HOUR_MS + 8 * MINUTE_MS);
    await advanceSweepHealthy(store, recoverMs);
    const verifyMs = await advanceTo(1 * HOUR_MS + 9 * MINUTE_MS);
    const recovered = await runFactoryMetamonitor({ store, members, nowMs: verifyMs, env: drillEnv, persist: true });

    const passed = Boolean(
      detected.planes.roomBatchSweep.state === PLANE_STATES.MISSED_TRIGGER
      && !detected.ok
      && alert1?.owner === 'owner'
      && alert1?.deadlineAt
      && alert1?.nextAction === 'inspect_room_batch_sweep_timer_and_lease'
      && alertAfterRepeat?.occurrences === 3
      && recovered.planes.roomBatchSweep.state === PLANE_STATES.HEALTHY
      && recovered.alerts.filter((a) => a.plane === 'roomBatchSweep').length === 0,
    );
    faults.push(buildFaultRecord({
      faultId: 'cp_room_batch_sweep_silence',
      category: 'control_plane_heartbeat_stop',
      target: 'roomBatchSweep',
      injectedAtMs: injectMs,
      detectedAtMs: detectMs,
      firstActionAtMs: Date.parse(alert1?.firstActionRecordedAt || new Date(detectMs).toISOString()),
      verifiedAtMs: verifyMs,
      passed,
      evidence: {
        detectedState: detected.planes.roomBatchSweep.state,
        alertId: alert1?.alertId,
        owner: alert1?.owner,
        deadlineAt: alert1?.deadlineAt,
        nextAction: alert1?.nextAction,
        deduplicatedOccurrences: alertAfterRepeat?.occurrences,
        recoveredState: recovered.planes.roomBatchSweep.state,
      },
    }));
  }

  await runHealthyPatrolTick(await advanceTo(1 * HOUR_MS + 30 * MINUTE_MS));
  await runHealthyPatrolTick(await advanceTo(2 * HOUR_MS));
  await runHealthyPatrolTick(await advanceTo(2 * HOUR_MS + 30 * MINUTE_MS));

  // =========================================================================
  // Fault 2 (+03:00): Control Plane #2 — schedulerFollowup silence
  //   (queued_blocked ready order + wake_pending followupHook)
  // =========================================================================
  {
    const injectMs = await advanceTo(3 * HOUR_MS);
    await advanceSweepHealthy(store, injectMs);

    const prereq = await store.createWorkOrder(smSession.sessionId, {
      workOrderId: 'wo_drill_dep_prereq',
      roomId: smSession.sessionId,
      title: 'Prerequisite verified work order',
      status: 'completed',
      verificationStatus: 'verified',
      verifiedAt: new Date(injectMs - MINUTE_MS).toISOString(),
      dispatchedBySuperMasterSessionId: smSession.sessionId,
      targetHostIds: ['copilot-host-1'],
      configSnapshot: { projectRepo: { repo: REPO } },
      updatedAt: new Date(injectMs - MINUTE_MS).toISOString(),
    });
    syntheticWorkOrdersTotal += 1;

    await registerWorkOrderFollowup(store, smSession.sessionId, prereq.workOrderId, {
      precondition: { kind: 'verified' },
      nextGoal: 'Verify downstream queued_blocked promotion and followup closure',
      ownerMemberId: 'owner',
      ownerSuperMasterSessionId: smSession.sessionId,
      nowMs: injectMs,
    });

    await store.createWorkOrder(smSession.sessionId, {
      workOrderId: 'wo_drill_dep_child',
      roomId: smSession.sessionId,
      title: 'Dependent queued_blocked work order',
      status: 'queued_blocked',
      dependsOn: [{ kind: 'verified', workOrderId: prereq.workOrderId, roomId: smSession.sessionId, repo: REPO }],
      dependencyState: { status: 'waiting', blockers: [prereq.workOrderId], checkedAt: new Date(injectMs).toISOString() },
      dispatchedBySuperMasterSessionId: smSession.sessionId,
      targetHostIds: ['copilot-host-1'],
      configSnapshot: { projectRepo: { repo: REPO } },
      createdAt: new Date(injectMs).toISOString(),
      updatedAt: new Date(injectMs).toISOString(),
    });
    syntheticWorkOrdersTotal += 1;

    // Sweep ticks keep heartbeat alive while schedulerFollowup fails to promote/wake for 4 minutes.
    const detectMs = await advanceTo(3 * HOUR_MS + 4 * MINUTE_MS);
    await advanceSweepHealthy(store, detectMs);
    const detected = await runFactoryMetamonitor({ store, members, nowMs: detectMs, env: drillEnv, persist: true });
    normalPatrolModelCalls += detected.modelCalls;
    const alert2 = detected.alerts.find((a) => a.plane === 'schedulerFollowup');

    const repMs = await advanceTo(3 * HOUR_MS + 6 * MINUTE_MS);
    await advanceSweepHealthy(store, repMs);
    const rep = await runFactoryMetamonitor({ store, members, nowMs: repMs, env: drillEnv, persist: true });
    repeatChecksObserved += 1;
    if (rep.openedAlerts.length > 0) duplicateAlertsCreated += 1;

    // Resume schedulerFollowup: promote queued_blocked & wake/dispose followup.
    const actionMs = await advanceTo(3 * HOUR_MS + 7 * MINUTE_MS);
    await advanceSweepHealthy(store, actionMs);
    const roomOrders = await store.listWorkOrders(smSession.sessionId, 200, { includeAll: true });
    const childOrder = await store.getWorkOrder(smSession.sessionId, 'wo_drill_dep_child');
    const depEval = await evaluateWorkOrderDependencies(childOrder, { roomOrders });
    if (depEval.state === 'ready') {
      await store.mutateWorkOrder(smSession.sessionId, childOrder.workOrderId, () => ({
        patch: {
          status: 'completed',
          verificationStatus: 'verified',
          verifiedAt: new Date(actionMs).toISOString(),
          dependencyState: { status: 'ready', blockers: [], checkedAt: new Date(actionMs).toISOString() },
          updatedAt: new Date(actionMs).toISOString(),
        },
      }));
    }
    const prereqLatest = await store.getWorkOrder(smSession.sessionId, prereq.workOrderId);
    const wakeDispatched = [];
    await reconcileWorkOrderFollowup({
      store,
      order: prereqLatest,
      nowMs: actionMs,
      dispatch: async (_s, hostId, envelope, opts) => {
        if (opts?.authorizeDispatch && !(await opts.authorizeDispatch())) return { sent: false };
        if (opts?.beforeSend && !(await opts.beforeSend())) return { sent: false };
        wakeDispatched.push({ hostId, turnId: envelope?.turnId });
        return { sent: true };
      },
      authorizeRunner: async () => true,
      buildRunnerContext: async (runner) => ({ runnerSession: runner, policy: {} }),
    });
    await disposeWorkOrderFollowup(store, smSession.sessionId, prereq.workOrderId, {
      reason: 'dependent_work_promoted_and_verified',
      nowMs: actionMs + 10_000,
    });

    const verifyMs = await advanceTo(3 * HOUR_MS + 9 * MINUTE_MS);
    await advanceSweepHealthy(store, verifyMs);
    const recovered = await runFactoryMetamonitor({ store, members, nowMs: verifyMs, env: drillEnv, persist: true });
    const finalPrereq = await store.getWorkOrder(smSession.sessionId, prereq.workOrderId);

    const passed = Boolean(
      detected.planes.schedulerFollowup.state === PLANE_STATES.MISSED_TRIGGER
      && detected.planes.schedulerFollowup.stalledQueuedBlocked.length >= 1
      && detected.planes.schedulerFollowup.stalledFollowups.length >= 1
      && alert2?.owner === 'owner'
      && alert2?.nextAction === 'audit_stalled_queued_blocked_and_followup_hooks'
      && depEval.state === 'ready'
      && wakeDispatched.length === 1
      && finalPrereq.followupHook?.status === FOLLOWUP_STATUSES.DISPOSED
      && recovered.planes.schedulerFollowup.state === PLANE_STATES.HEALTHY,
    );
    faults.push(buildFaultRecord({
      faultId: 'cp_scheduler_followup_silence',
      category: 'control_plane_heartbeat_stop',
      target: 'schedulerFollowup',
      injectedAtMs: injectMs,
      detectedAtMs: detectMs,
      firstActionAtMs: actionMs,
      verifiedAtMs: verifyMs,
      passed,
      evidence: {
        stalledQueuedBlocked: detected.planes.schedulerFollowup.stalledQueuedBlocked.length,
        stalledFollowups: detected.planes.schedulerFollowup.stalledFollowups.length,
        alertId: alert2?.alertId,
        wakeDispatched: wakeDispatched.length,
        finalFollowupStatus: finalPrereq.followupHook?.status,
      },
    }));
  }

  await runHealthyPatrolTick(await advanceTo(3 * HOUR_MS + 30 * MINUTE_MS));
  await runHealthyPatrolTick(await advanceTo(4 * HOUR_MS));
  await runHealthyPatrolTick(await advanceTo(4 * HOUR_MS + 30 * MINUTE_MS));

  // =========================================================================
  // Fault 3 (+05:00): Control Plane #3 — verification silence
  // =========================================================================
  {
    const injectMs = await advanceTo(5 * HOUR_MS);
    await advanceSweepHealthy(store, injectMs);
    const sha = 'a'.repeat(40);
    await store.createWorkOrder(smSession.sessionId, {
      workOrderId: 'wo_drill_verify_stall',
      roomId: smSession.sessionId,
      title: 'Order waiting on stalled verification plane',
      status: 'completed',
      verificationStatus: 'pending_verification',
      dispatchedBySuperMasterSessionId: smSession.sessionId,
      targetHostIds: ['copilot-host-1'],
      completedAt: new Date(injectMs).toISOString(),
      updatedAt: new Date(injectMs).toISOString(),
      nodes: {
        'copilot-host-1': {
          hostId: 'copilot-host-1',
          status: 'completed',
          resultPreview: `Implemented commit ${sha}. Tests PASSED (0 failed).`,
        },
      },
      configSnapshot: { projectRepo: { repo: REPO } },
    });
    syntheticWorkOrdersTotal += 1;

    const detectMs = await advanceTo(5 * HOUR_MS + 4 * MINUTE_MS);
    await advanceSweepHealthy(store, detectMs);
    const detected = await runFactoryMetamonitor({ store, members, nowMs: detectMs, env: drillEnv, persist: true });
    normalPatrolModelCalls += detected.modelCalls;
    const alert3 = detected.alerts.find((a) => a.plane === 'verification');

    const repMs = await advanceTo(5 * HOUR_MS + 6 * MINUTE_MS);
    await advanceSweepHealthy(store, repMs);
    const rep = await runFactoryMetamonitor({ store, members, nowMs: repMs, env: drillEnv, persist: true });
    repeatChecksObserved += 1;
    if (rep.openedAlerts.length > 0) duplicateAlertsCreated += 1;

    // Resume verification control plane.
    const actionMs = await advanceTo(5 * HOUR_MS + 7 * MINUTE_MS);
    await advanceSweepHealthy(store, actionMs);
    const order = await store.getWorkOrder(smSession.sessionId, 'wo_drill_verify_stall');
    const precheck = runStage1DeterministicPrecheck(order, { hostSnapshot: hostSpecs });
    await store.mutateWorkOrder(smSession.sessionId, order.workOrderId, () => ({
      patch: {
        verificationStatus: 'verified',
        verifiedAt: new Date(actionMs).toISOString(),
        verificationHistory: [{
          verdict: 'verified',
          isolatedVerifier: true,
          reviewedSha: sha,
          at: new Date(actionMs).toISOString(),
        }],
        updatedAt: new Date(actionMs).toISOString(),
      },
    }));

    const verifyMs = await advanceTo(5 * HOUR_MS + 9 * MINUTE_MS);
    await advanceSweepHealthy(store, verifyMs);
    const recovered = await runFactoryMetamonitor({ store, members, nowMs: verifyMs, env: drillEnv, persist: true });

    const passed = Boolean(
      detected.planes.verification.state === PLANE_STATES.MISSED_TRIGGER
      && detected.planes.verification.stalledPending.length === 1
      && alert3?.owner === 'owner'
      && alert3?.nextAction === 'audit_pending_and_expired_verification_leases'
      && precheck.passed === true
      && recovered.planes.verification.state === PLANE_STATES.HEALTHY,
    );
    faults.push(buildFaultRecord({
      faultId: 'cp_verification_silence',
      category: 'control_plane_heartbeat_stop',
      target: 'verification',
      injectedAtMs: injectMs,
      detectedAtMs: detectMs,
      firstActionAtMs: actionMs,
      verifiedAtMs: verifyMs,
      passed,
      evidence: {
        stalledPending: detected.planes.verification.stalledPending.length,
        alertId: alert3?.alertId,
        precheckPassed: precheck.passed,
        recoveredState: recovered.planes.verification.state,
      },
    }));
  }

  await runHealthyPatrolTick(await advanceTo(5 * HOUR_MS + 30 * MINUTE_MS));
  await runHealthyPatrolTick(await advanceTo(6 * HOUR_MS));
  await runHealthyPatrolTick(await advanceTo(6 * HOUR_MS + 30 * MINUTE_MS));

  // =========================================================================
  // Fault 4 (+07:00): Control Plane #4 — cadence missed trigger + paused + unreadable
  // =========================================================================
  {
    const injectMs = await advanceTo(7 * HOUR_MS);
    await advanceSweepHealthy(store, injectMs);
    // Set daily_proactive due exactly at +07:00, then miss the trigger window.
    await store.mutateSession(smSession.sessionId, (latest) => ({
      patch: {
        superMasterCadence: {
          ...latest.superMasterCadence,
          tasks: {
            ...latest.superMasterCadence.tasks,
            daily_proactive: { enabled: true, lastSuccessAt: new Date(injectMs - DAY_MS).toISOString() },
          },
        },
      },
    }));

    const detectMs = await advanceTo(7 * HOUR_MS + 5 * MINUTE_MS);
    await advanceSweepHealthy(store, detectMs);
    const detected = await runFactoryMetamonitor({ store, members, nowMs: detectMs, env: drillEnv, persist: true });
    normalPatrolModelCalls += detected.modelCalls;
    const alert4 = detected.alerts.find((a) => a.plane === 'cadence');

    const repMs = await advanceTo(7 * HOUR_MS + 6 * MINUTE_MS);
    await advanceSweepHealthy(store, repMs);
    const rep = await runFactoryMetamonitor({ store, members, nowMs: repMs, env: drillEnv, persist: true });
    repeatChecksObserved += 1;
    if (rep.openedAlerts.length > 0) duplicateAlertsCreated += 1;

    // Resume cadence using real runSuperMasterCadence (zero findings -> zero model/dispatch calls).
    const actionMs = await advanceTo(7 * HOUR_MS + 7 * MINUTE_MS);
    await advanceSweepHealthy(store, actionMs);
    const cadenceOutcome = await runSuperMasterCadence({
      store,
      nowMs: actionMs,
      members,
      dispatch: async () => { throw new Error('Unexpected dispatch during clean cadence recovery'); },
      repair: async () => { throw new Error('Unexpected repair during clean cadence recovery'); },
    });

    // 4b) Paused truthfulness: disabling cadence switches must NEVER report healthy.
    await setSuperMasterCadence({
      store,
      member: members[0],
      settings: { daily_proactive: false, weekly_dreaming: false },
    });
    const pausedCheck = await evaluateFactoryHealth({ store, members, nowMs: actionMs + 30_000, env: drillEnv });
    pausedAndUnreadableCases += 1;
    if (pausedCheck.ok || pausedCheck.planes.cadence.state !== PLANE_STATES.PAUSED
      || pausedCheck.overallStatus !== PLANE_STATES.PAUSED) {
      falseHealthyReports += 1;
    }
    await setSuperMasterCadence({
      store,
      member: members[0],
      settings: { daily_proactive: true, weekly_dreaming: true },
    });

    // 4c) Unreadable truthfulness: read error must NEVER report healthy.
    const unreadableStore = Object.create(store);
    unreadableStore.getRoomBatchSweepState = async () => { throw new Error('Simulated storage timeout'); };
    const unreadableCheck = await evaluateFactoryHealth({
      store: unreadableStore, members, nowMs: actionMs + 45_000, env: drillEnv,
    });
    pausedAndUnreadableCases += 1;
    if (unreadableCheck.ok || unreadableCheck.planes.roomBatchSweep.state !== PLANE_STATES.UNREADABLE
      || unreadableCheck.overallStatus !== PLANE_STATES.UNREADABLE) {
      falseHealthyReports += 1;
    }

    const verifyMs = await advanceTo(7 * HOUR_MS + 9 * MINUTE_MS);
    await advanceSweepHealthy(store, verifyMs);
    const recovered = await runFactoryMetamonitor({ store, members, nowMs: verifyMs, env: drillEnv, persist: true });

    const passed = Boolean(
      detected.planes.cadence.state === PLANE_STATES.MISSED_TRIGGER
      && alert4?.owner === 'owner'
      && alert4?.nextAction === 'audit_cadence_timer_and_authoritative_session'
      && cadenceOutcome.completed >= 1
      && pausedCheck.planes.cadence.state === PLANE_STATES.PAUSED && !pausedCheck.ok
      && unreadableCheck.planes.roomBatchSweep.state === PLANE_STATES.UNREADABLE && !unreadableCheck.ok
      && recovered.planes.cadence.state === PLANE_STATES.HEALTHY,
    );
    faults.push(buildFaultRecord({
      faultId: 'cp_cadence_missed_and_truthfulness',
      category: 'control_plane_heartbeat_stop',
      target: 'cadence',
      injectedAtMs: injectMs,
      detectedAtMs: detectMs,
      firstActionAtMs: actionMs,
      verifiedAtMs: verifyMs,
      passed,
      evidence: {
        detectedState: detected.planes.cadence.state,
        cadenceCompleted: cadenceOutcome.completed,
        pausedReportedState: pausedCheck.planes.cadence.state,
        unreadableReportedState: unreadableCheck.planes.roomBatchSweep.state,
        recoveredState: recovered.planes.cadence.state,
      },
    }));
  }

  await runHealthyPatrolTick(await advanceTo(7 * HOUR_MS + 30 * MINUTE_MS));
  await runHealthyPatrolTick(await advanceTo(8 * HOUR_MS));
  await runHealthyPatrolTick(await advanceTo(8 * HOUR_MS + 30 * MINUTE_MS));

  // =========================================================================
  // Fault 5 (+09:00): DSH Host Interruption & Restart Recovery
  // =========================================================================
  {
    const injectMs = await advanceTo(9 * HOUR_MS);
    await advanceSweepHealthy(store, injectMs);
    const woDsh = await store.createWorkOrder(smSession.sessionId, {
      workOrderId: 'wo_drill_dsh_restart',
      roomId: smSession.sessionId,
      title: 'DSH worker restart recovery order',
      prompt: 'Apply bounded bugfix on DSH host',
      status: 'completed',
      dispatchedBySuperMasterSessionId: smSession.sessionId,
      targetHostIds: ['dsh-host-1'],
      batchAttempt: 1,
      verificationAttempts: 0,
      triageAttempts: 0,
      maxTriageAttempts: 2,
      nodes: {
        'dsh-host-1': {
          hostId: 'dsh-host-1',
          status: 'completed',
          resultPreview: '⚠️ 宿主机 Copilot Worker 重启，本轮执行被中断，请重新发送或继续追问。',
        },
      },
      configSnapshot: { projectRepo: { repo: REPO } },
      updatedAt: new Date(injectMs).toISOString(),
    });
    syntheticWorkOrdersTotal += 1;

    const detectMs = await advanceTo(9 * HOUR_MS + 2 * MINUTE_MS);
    const precheck1 = runStage1DeterministicPrecheck(woDsh, { hostSnapshot: hostSpecs });
    if (precheck1.passed) falseCompletions += 1;

    const actionMs = await advanceTo(9 * HOUR_MS + 4 * MINUTE_MS);
    const reworks = [];
    const started = await startIsolatedVerification({
      store,
      roomId: smSession.sessionId,
      workOrder: woDsh,
      smSession,
      policy: { parallelVerification: true },
      hosts: hostSpecs,
      member: members[0],
      dispatch: async () => ({ sent: true }),
      send: async () => ({ sent: true }),
      wakeTriage: async () => { throw new Error('First DSH restart must not escalate to leadTriage'); },
      triggerRework: async (order) => { reworks.push(order); return order; },
    });

    const verifyMs = await advanceTo(9 * HOUR_MS + 10 * MINUTE_MS);
    await advanceSweepHealthy(store, verifyMs);
    const cleanSha = 'b'.repeat(40);
    await store.mutateWorkOrder(smSession.sessionId, woDsh.workOrderId, () => ({
      patch: {
        verificationReworkPending: false,
        appends: [{
          appendId: 'app_dsh_clean',
          targetHostId: 'dsh-host-1',
          status: 'completed',
          resultPreview: `Recovered on dsh-host-1 commit ${cleanSha}. Tests PASSED (0 failed). VERDICT: PASS`,
        }],
        verificationStatus: 'verified',
        verifiedAt: new Date(verifyMs).toISOString(),
        updatedAt: new Date(verifyMs).toISOString(),
      },
    }));
    const finalOrder = await store.getWorkOrder(smSession.sessionId, woDsh.workOrderId);
    const precheck2 = runStage1DeterministicPrecheck(finalOrder, { hostSnapshot: hostSpecs });

    const passed = Boolean(
      precheck1.hostRestartInterrupted === true
      && started.workOrder.verificationAttempts === 0
      && started.workOrder.hostRestartRecovery?.count === 1
      && reworks.length === 1
      && precheck2.passed === true
      && precheck2.hostRestartInterrupted === false,
    );
    faults.push(buildFaultRecord({
      faultId: 'host_dsh_restart_recovery',
      category: 'host_interruption',
      target: 'dsh-host-1',
      injectedAtMs: injectMs,
      detectedAtMs: detectMs,
      firstActionAtMs: actionMs,
      verifiedAtMs: verifyMs,
      passed,
      evidence: {
        adapterType: 'dsh',
        hostRestartInterrupted: precheck1.hostRestartInterrupted,
        verificationAttemptsBurned: started.workOrder.verificationAttempts,
        reworkCount: reworks.length,
        reworkPrecheckPassed: precheck2.passed,
      },
    }));
  }

  await runHealthyPatrolTick(await advanceTo(9 * HOUR_MS + 30 * MINUTE_MS));
  await runHealthyPatrolTick(await advanceTo(10 * HOUR_MS));
  await runHealthyPatrolTick(await advanceTo(10 * HOUR_MS + 30 * MINUTE_MS));

  // =========================================================================
  // Fault 6 (+11:00): Copilot CLI Host Interruption + Alternate Host Failover
  // =========================================================================
  {
    const injectMs = await advanceTo(11 * HOUR_MS);
    await advanceSweepHealthy(store, injectMs);
    const woCopilot = await store.createWorkOrder(smSession.sessionId, {
      workOrderId: 'wo_drill_copilot_failover',
      roomId: smSession.sessionId,
      title: 'Copilot CLI host interruption failover order',
      status: 'failed',
      error: '宿主机 Copilot Worker 重启，本轮执行被中断',
      dispatchedBySuperMasterSessionId: smSession.sessionId,
      targetHostIds: ['copilot-host-1'],
      triageAttempts: 0,
      maxTriageAttempts: 2,
      nodes: {
        'copilot-host-1': {
          hostId: 'copilot-host-1',
          status: 'failed',
          error: '宿主机 Copilot Worker 重启，本轮执行被中断',
        },
      },
      configSnapshot: { projectRepo: { repo: REPO } },
      updatedAt: new Date(injectMs).toISOString(),
    });
    syntheticWorkOrdersTotal += 1;

    const detectMs = await advanceTo(11 * HOUR_MS + 2 * MINUTE_MS);
    const triagePatch = planLeadTriage(woCopilot, {
      failureKey: 'exec:copilot-restart:1',
      reason: woCopilot.error,
    });
    await store.mutateWorkOrder(smSession.sessionId, woCopilot.workOrderId, () => ({
      patch: { ...triagePatch, updatedAt: new Date(detectMs).toISOString() },
    }));

    // copilot-host-1 stays offline -> deterministic failover selects copilot-host-2.
    const actionMs = await advanceTo(11 * HOUR_MS + 5 * MINUTE_MS);
    const offlineSnapshot = [
      makeHost('copilot-host-1', 'copilot-cli', actionMs, { online: false }),
      makeHost('copilot-host-2', 'copilot-cli', actionMs, { online: true }),
      makeHost('dsh-host-1', 'dsh', actionMs, { online: true }),
    ];
    const alternate = pickBestAlternateHost(offlineSnapshot, new Set(['copilot-host-1']));

    const verifyMs = await advanceTo(11 * HOUR_MS + 11 * MINUTE_MS);
    await advanceSweepHealthy(store, verifyMs);
    const recoveredSha = 'c'.repeat(40);
    await store.mutateWorkOrder(smSession.sessionId, woCopilot.workOrderId, () => ({
      patch: {
        status: 'completed',
        triageState: '',
        verificationStatus: 'verified',
        verifiedAt: new Date(verifyMs).toISOString(),
        targetHostIds: [alternate.hostId],
        nodes: {
          [alternate.hostId]: {
            hostId: alternate.hostId,
            status: 'completed',
            resultPreview: `Failover completed on ${alternate.hostId} commit ${recoveredSha}. Tests PASSED (0 failed).`,
          },
        },
        updatedAt: new Date(verifyMs).toISOString(),
      },
    }));

    const passed = Boolean(
      triagePatch?.triageState === LEAD_TRIAGE
      && triagePatch?.triageAttempts === 0
      && triagePatch?.hostRestartRecoveryAttempts === 1
      && alternate?.hostId && alternate.hostId !== 'copilot-host-1',
    );
    faults.push(buildFaultRecord({
      faultId: 'host_copilot_interruption_failover',
      category: 'host_interruption',
      target: 'copilot-host-1',
      injectedAtMs: injectMs,
      detectedAtMs: detectMs,
      firstActionAtMs: actionMs,
      verifiedAtMs: verifyMs,
      passed,
      evidence: {
        adapterType: 'copilot-cli',
        triageAttemptsBurned: triagePatch?.triageAttempts,
        hostRestartRecoveryAttempts: triagePatch?.hostRestartRecoveryAttempts,
        selectedAlternateHost: alternate?.hostId || null,
      },
    }));
  }

  await runHealthyPatrolTick(await advanceTo(11 * HOUR_MS + 30 * MINUTE_MS));
  await runHealthyPatrolTick(await advanceTo(12 * HOUR_MS));
  await runHealthyPatrolTick(await advanceTo(12 * HOUR_MS + 30 * MINUTE_MS));

  // =========================================================================
  // Fault 7 (+13:00): CI Failure -> Bounded Rework -> Green Recovery
  // =========================================================================
  {
    const injectMs = await advanceTo(13 * HOUR_MS);
    await advanceSweepHealthy(store, injectMs);
    const badSha = '1'.repeat(40);
    const goodSha = '2'.repeat(40);
    const prNumber = 401;
    const prUrl = `https://github.com/${REPO}/pull/${prNumber}`;

    const woCi = await store.createWorkOrder(smSession.sessionId, {
      workOrderId: 'wo_drill_ci_failure',
      roomId: smSession.sessionId,
      title: 'Unified premerge CI failure rework test',
      status: 'completed',
      verificationStrategy: 'hub_unified_premerge',
      verificationStatus: 'pending_verification',
      dispatchedBySuperMasterSessionId: smSession.sessionId,
      targetHostIds: ['copilot-host-1'],
      batchAttempt: 1,
      headSha: badSha,
      deliveryEvidence: {
        state: 'pr_ready',
        repo: REPO,
        prNumber,
        prUrl,
        headSha: badSha,
        riskTier: 'L2',
      },
      nodes: {
        'copilot-host-1': {
          hostId: 'copilot-host-1',
          status: 'completed',
          resultPreview: `PR #${prNumber} ${prUrl} head ${badSha}`,
        },
      },
      configSnapshot: { projectRepo: { repo: REPO } },
      updatedAt: new Date(injectMs).toISOString(),
    });
    syntheticWorkOrdersTotal += 1;

    const detectMs = await advanceTo(13 * HOUR_MS + 2 * MINUTE_MS);
    const failedPrecheck = runStage1DeterministicPrecheck(woCi, {
      hostSnapshot: hostSpecs,
      githubVerification: makeFailingGithubVerification(prNumber, badSha),
    });
    if (failedPrecheck.passed) falseCompletions += 1;

    // Bounded rework dispatched within SLA.
    const actionMs = await advanceTo(13 * HOUR_MS + 5 * MINUTE_MS);
    await store.mutateWorkOrder(smSession.sessionId, woCi.workOrderId, () => ({
      patch: {
        headSha: goodSha,
        appends: [{
          appendId: 'app_ci_fix',
          targetHostId: 'copilot-host-1',
          status: 'completed',
          resultPreview: `Fixed CI failure at ${goodSha}. Tests PASSED.`,
          deliveryEvidence: {
            state: 'pr_ready',
            repo: REPO,
            prNumber,
            prUrl,
            headSha: goodSha,
            riskTier: 'L2',
          },
        }],
        updatedAt: new Date(actionMs).toISOString(),
      },
    }));

    const verifyMs = await advanceTo(13 * HOUR_MS + 10 * MINUTE_MS);
    await advanceSweepHealthy(store, verifyMs);
    const updatedCi = await store.getWorkOrder(smSession.sessionId, woCi.workOrderId);
    const passingPrecheck = runStage1DeterministicPrecheck(updatedCi, {
      hostSnapshot: hostSpecs,
      githubVerification: makePassingGithubVerification(prNumber, goodSha),
    });
    if (passingPrecheck.passed) {
      await store.mutateWorkOrder(smSession.sessionId, woCi.workOrderId, () => ({
        patch: {
          verificationStatus: 'verified',
          verifiedAt: new Date(verifyMs).toISOString(),
          verificationPrecheck: passingPrecheck,
          verificationHistory: [{
            verdict: 'verified',
            isolatedVerifier: true,
            reviewedSha: goodSha,
            at: new Date(verifyMs).toISOString(),
          }],
          updatedAt: new Date(verifyMs).toISOString(),
        },
      }));
    }

    const passed = Boolean(!failedPrecheck.passed && passingPrecheck.passed);
    faults.push(buildFaultRecord({
      faultId: 'ci_failure_bounded_rework',
      category: 'ci_failure',
      target: `${REPO}#${prNumber}`,
      injectedAtMs: injectMs,
      detectedAtMs: detectMs,
      firstActionAtMs: actionMs,
      verifiedAtMs: verifyMs,
      passed,
      evidence: {
        initialPrecheckPassed: failedPrecheck.passed,
        initialBlockers: failedPrecheck.blockers?.slice(0, 3) || [],
        reworkedPrecheckPassed: passingPrecheck.passed,
      },
    }));
  }

  // Close the synthetic PR before subsequent fault scenarios expect a healthy baseline.
  await store.mutateWorkOrder(smSession.sessionId, 'wo_drill_ci_failure', (latest) => {
    const pr = latest.verificationPrecheck?.prReady;
    if (!pr) return { abort: true };
    return {
      patch: { mergeState: { repo: pr.repo, prNumber: pr.prNumber, headSha: pr.headSha,
        status: 'merged', mergedAt: new Date(currentMs).toISOString() } },
    };
  });
  await runHealthyPatrolTick(await advanceTo(13 * HOUR_MS + 30 * MINUTE_MS));
  await runHealthyPatrolTick(await advanceTo(14 * HOUR_MS));
  await runHealthyPatrolTick(await advanceTo(14 * HOUR_MS + 30 * MINUTE_MS));

  // =========================================================================
  // Fault 8 (+15:00): Independent Critic Rejection -> Bounded Rework -> Pass
  // =========================================================================
  {
    const injectMs = await advanceTo(15 * HOUR_MS);
    await advanceSweepHealthy(store, injectMs);
    const badSha = '3'.repeat(40);
    const goodSha = '4'.repeat(40);
    const prNumber = 402;
    const prUrl = `https://github.com/${REPO}/pull/${prNumber}`;

    await store.createWorkOrder(smSession.sessionId, {
      workOrderId: 'wo_drill_critic_reject',
      roomId: smSession.sessionId,
      title: 'Independent Critic rejection rework test',
      status: 'completed',
      verificationStrategy: 'hub_unified_premerge',
      verificationStatus: 'verifying',
      verificationAttempts: 0,
      dispatchedBySuperMasterSessionId: smSession.sessionId,
      targetHostIds: ['dsh-host-1'],
      batchAttempt: 1,
      headSha: badSha,
      deliveryEvidence: {
        state: 'pr_ready',
        repo: REPO,
        prNumber,
        prUrl,
        headSha: badSha,
        riskTier: 'L2',
      },
      configSnapshot: { projectRepo: { repo: REPO } },
      updatedAt: new Date(injectMs).toISOString(),
    });
    syntheticWorkOrdersTotal += 1;

    const detectMs = await advanceTo(15 * HOUR_MS + 2 * MINUTE_MS);
    const blockReview = evaluatePremergeFindings({
      evidence: 'VERDICT: BLOCK\n- [P1] Unbounded cursor write can exceed table property limit.',
    });
    if (!blockReview.hasBlockingFindings) falseCompletions += 1;

    const actionMs = await advanceTo(15 * HOUR_MS + 6 * MINUTE_MS);
    await store.mutateWorkOrder(smSession.sessionId, 'wo_drill_critic_reject', () => ({
      patch: {
        verificationStatus: 'rejected',
        verificationAttempts: 1,
        verificationReworkPending: true,
        verificationHistory: [{
          verdict: 'rejected',
          isolatedVerifier: true,
          reviewedSha: badSha,
          evidence: '[P1] Unbounded cursor write can exceed table property limit.',
          at: new Date(detectMs).toISOString(),
        }],
        updatedAt: new Date(actionMs).toISOString(),
      },
    }));

    const verifyMs = await advanceTo(15 * HOUR_MS + 12 * MINUTE_MS);
    await advanceSweepHealthy(store, verifyMs);
    const passReview = evaluatePremergeFindings({
      evidence: 'VERDICT: PASS\n- [P2] Advisory: consider extracting constant for max budget.',
    });
    await store.mutateWorkOrder(smSession.sessionId, 'wo_drill_critic_reject', (latest) => ({
      patch: {
        headSha: goodSha,
        verificationReworkPending: false,
        verificationStatus: 'verified',
        verifiedAt: new Date(verifyMs).toISOString(),
        verificationHistory: [
          ...(latest.verificationHistory || []),
          {
            verdict: 'verified',
            isolatedVerifier: true,
            reviewedSha: goodSha,
            at: new Date(verifyMs).toISOString(),
          },
        ],
        updatedAt: new Date(verifyMs).toISOString(),
      },
    }));

    const passed = Boolean(
      blockReview.hasBlockingFindings === true
      && blockReview.counts.P1 === 1
      && passReview.hasBlockingFindings === false
      && passReview.advisoryOnlyP2 === true,
    );
    faults.push(buildFaultRecord({
      faultId: 'critic_rejection_bounded_rework',
      category: 'critic_rejection',
      target: `${REPO}#${prNumber}`,
      injectedAtMs: injectMs,
      detectedAtMs: detectMs,
      firstActionAtMs: actionMs,
      verifiedAtMs: verifyMs,
      passed,
      evidence: {
        initialFindings: blockReview.counts,
        reworkedFindings: passReview.counts,
        advisoryOnlyP2NonBlocking: passReview.advisoryOnlyP2,
      },
    }));
  }

  await runHealthyPatrolTick(await advanceTo(15 * HOUR_MS + 30 * MINUTE_MS));
  await runHealthyPatrolTick(await advanceTo(16 * HOUR_MS));
  await runHealthyPatrolTick(await advanceTo(16 * HOUR_MS + 30 * MINUTE_MS));

  // =========================================================================
  // Fault 9 (+17:00): Duplicate & Out-of-Order Receipts + Missing Merge Receipt
  //   Reconciliation + Controlled Deploy Idempotency Probe
  // =========================================================================
  {
    const injectMs = await advanceTo(17 * HOUR_MS);
    await advanceSweepHealthy(store, injectMs);
    const headSha = '5'.repeat(40);
    const mergeCommitSha = '6'.repeat(40);
    const staleSha = '0'.repeat(40);
    const prNumber = 403;
    const prUrl = `https://github.com/${REPO}/pull/${prNumber}`;
    const ghVerification = makePassingGithubVerification(prNumber, headSha, 9403);
    const baseSha = '7'.repeat(40);
    const reviewBase = { repo: REPO, prNumber, ref: 'main', sha: baseSha, mergeBaseSha: baseSha };

    const woBase = await store.createWorkOrder(smSession.sessionId, {
      workOrderId: 'wo_drill_merge_dedup',
      roomId: smSession.sessionId,
      title: 'Merge receipt reconciliation and deploy dedup test',
      status: 'completed',
      verificationStrategy: 'hub_unified_premerge',
      verificationStatus: 'verified',
      verificationRunId: 'vrun_403',
      verifiedAt: new Date(injectMs).toISOString(),
      dispatchedBySuperMasterSessionId: smSession.sessionId,
      targetHostIds: ['copilot-host-1'],
      batchAttempt: 1,
      headSha,
      deliveryEvidence: {
        state: 'pr_ready',
        repo: REPO,
        prNumber,
        prUrl,
        headSha,
        riskTier: 'L2',
      },
      nodes: {
        'copilot-host-1': {
          hostId: 'copilot-host-1',
          status: 'completed',
          resultPreview: `PR #${prNumber} ${prUrl} head ${headSha} PASSED`,
        },
      },
      verificationHistory: [{
        verdict: 'verified',
        isolatedVerifier: true,
        verificationRunId: 'vrun_403',
        reviewedSha: headSha,
        reviewedBase: reviewBase,
        at: new Date(injectMs).toISOString(),
      }],
      configSnapshot: { projectRepo: { repo: REPO } },
      updatedAt: new Date(injectMs).toISOString(),
    });
    syntheticWorkOrdersTotal += 1;

    const precheck = runStage1DeterministicPrecheck(woBase, {
      hostSnapshot: hostSpecs,
      githubVerification: ghVerification,
    });
    const prepared = (await store.mutateWorkOrder(smSession.sessionId, woBase.workOrderId, () => ({
      patch: { verificationPrecheck: { ...precheck, reviewBase } },
    }))).workOrder;

    // Dispatch merge command once; host callback is dropped (simulated missing merge receipt).
    let hostMergeDispatchCount = 0;
    const prevFetch = globalThis.fetch;
    let dispatched;
    try {
      globalThis.fetch = async (url) => {
        if (String(url) === `https://api.github.com/repos/${REPO}/git/ref/heads/${reviewBase.ref}`) {
          return Response.json({ ref: `refs/heads/${reviewBase.ref}`, object: { type: 'commit', sha: baseSha } });
        }
        if (String(url) !== `https://api.github.com/repos/${REPO}/pulls/${prNumber}`) {
          throw new Error(`Unexpected external fetch during isolated drill: ${url}`);
        }
        return Response.json({
          number: prNumber, html_url: prUrl, state: 'open', draft: false, head: { sha: headSha },
          base: { ref: reviewBase.ref, sha: baseSha, repo: { full_name: REPO } },
        });
      };
      dispatched = await dispatchHostPrMerge({
        store,
        workOrder: prepared,
        hosts: hostSpecs,
        nowMs: injectMs,
        sendToUser: async () => {
          hostMergeDispatchCount += 1;
          return { sent: true };
        },
      });
    } finally {
      globalThis.fetch = prevFetch;
    }
    const reqId = dispatched.requestId;

    // Out-of-order / stale receipt & wrong host receipt must be rejected.
    const staleReceipt = await recordHostPrMergeResult({
      store,
      roomId: smSession.sessionId,
      workOrderId: woBase.workOrderId,
      hostId: 'copilot-host-1',
      body: { requestId: reqId, expectedHeadSha: staleSha, ok: true, merged: true, mergeCommitSha },
      nowIso: new Date(injectMs + 30_000).toISOString(),
    });
    const wrongHostReceipt = await recordHostPrMergeResult({
      store,
      roomId: smSession.sessionId,
      workOrderId: woBase.workOrderId,
      hostId: 'dsh-host-1',
      body: { requestId: reqId, expectedHeadSha: headSha, ok: true, merged: true, mergeCommitSha },
      nowIso: new Date(injectMs + 40_000).toISOString(),
    });

    // Advance past 2m merge lease -> reconcileMergeReceipt confirms via read-only GitHub PR read WITHOUT replaying host merge.
    const detectMs = await advanceTo(17 * HOUR_MS + 3 * MINUTE_MS);
    const prevToken = process.env.GITHUB_TOKEN;
    const prevMembers = process.env.HUB_MEMBERS_JSON;
    process.env.GITHUB_TOKEN = 'isolated-drill-readonly-token';
    process.env.HUB_MEMBERS_JSON = drillEnv.HUB_MEMBERS_JSON;
    let reconciledOrder;
    try {
      globalThis.fetch = async (url) => {
        if (String(url).includes(`/repos/${REPO}/pulls/${prNumber}`)) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({
              number: prNumber,
              state: 'closed',
              draft: false,
              merged: true,
              merged_at: new Date(injectMs + 60_000).toISOString(),
              merge_commit_sha: mergeCommitSha,
              head: { sha: headSha },
              base: { ref: reviewBase.ref, repo: { full_name: REPO } },
              html_url: prUrl,
            }),
          };
        }
        throw new Error(`Unexpected external fetch during isolated drill: ${url}`);
      };
      const inFlight = await store.getWorkOrder(smSession.sessionId, woBase.workOrderId);
      reconciledOrder = await reconcileMergeReceipt({
        store,
        order: inFlight,
        nowMs: detectMs,
        send: async () => ({ sent: true }),
      });
    } finally {
      globalThis.fetch = prevFetch;
      if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevToken;
      if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
      else process.env.HUB_MEMBERS_JSON = prevMembers;
    }

    // Duplicate callback after reconciliation must deduplicate cleanly.
    const actionMs = await advanceTo(17 * HOUR_MS + 4 * MINUTE_MS);
    const duplicateReceipt = await recordHostPrMergeResult({
      store,
      roomId: smSession.sessionId,
      workOrderId: woBase.workOrderId,
      hostId: 'copilot-host-1',
      body: { requestId: reqId, expectedHeadSha: headSha, ok: true, merged: true, mergeCommitSha },
      nowIso: new Date(actionMs).toISOString(),
    });

    // Controlled deploy substitute: 3 submissions for same release key -> executes exactly once!
    const releaseKey = `${REPO}#${prNumber}:${mergeCommitSha}`;
    const d1 = deploySubstitute.submit({ releaseKey, repo: REPO, prNumber, headSha: mergeCommitSha, riskTier: 'L2', at: new Date(actionMs).toISOString() });
    const d2 = deploySubstitute.submit({ releaseKey, repo: REPO, prNumber, headSha: mergeCommitSha, riskTier: 'L2', at: new Date(actionMs + 10_000).toISOString() });
    const d3 = deploySubstitute.submit({ releaseKey, repo: REPO, prNumber, headSha: mergeCommitSha, riskTier: 'L2', at: new Date(actionMs + 20_000).toISOString() });

    const verifyMs = await advanceTo(17 * HOUR_MS + 6 * MINUTE_MS);
    await advanceSweepHealthy(store, verifyMs);
    const passed = Boolean(
      dispatched.dispatched === true
      && hostMergeDispatchCount === 1
      && staleReceipt.status === 409
      && wrongHostReceipt.status === 403
      && reconciledOrder?.mergeState?.status === 'merged'
      && reconciledOrder?.mergeState?.mergeCommitSha === mergeCommitSha
      && duplicateReceipt.ok === true && duplicateReceipt.deduplicated === true
      && d1.executed === true && d2.deduplicated === true && d3.deduplicated === true,
    );
    faults.push(buildFaultRecord({
      faultId: 'duplicate_out_of_order_receipts_and_deploy_probe',
      category: 'receipt_and_deploy_idempotency',
      target: `${REPO}#${prNumber}`,
      injectedAtMs: injectMs,
      detectedAtMs: detectMs,
      firstActionAtMs: actionMs,
      verifiedAtMs: verifyMs,
      passed,
      evidence: {
        hostMergeDispatchCount,
        staleReceiptStatus: staleReceipt.status,
        wrongHostReceiptStatus: wrongHostReceipt.status,
        reconciledMergeStatus: reconciledOrder?.mergeState?.status,
        duplicateReceiptDeduplicated: duplicateReceipt.deduplicated,
        deployProbeOutcomes: [d1.executed, d2.deduplicated, d3.deduplicated],
      },
    }));
  }

  await runHealthyPatrolTick(await advanceTo(17 * HOUR_MS + 30 * MINUTE_MS));
  await runHealthyPatrolTick(await advanceTo(18 * HOUR_MS));
  await runHealthyPatrolTick(await advanceTo(19 * HOUR_MS));
  await runHealthyPatrolTick(await advanceTo(19 * HOUR_MS + 30 * MINUTE_MS));

  // =========================================================================
  // Fault 10 (+20:00): Control-Plane Cold-Start Process Restart
  // =========================================================================
  {
    const injectMs = await advanceTo(20 * HOUR_MS);
    // Create an in-flight order AND trigger an open roomBatchSweep alert before restart.
    await store.createWorkOrder(smSession.sessionId, {
      workOrderId: 'wo_drill_across_restart',
      roomId: smSession.sessionId,
      title: 'In-flight order surviving control-plane restart',
      status: 'running',
      startedAt: new Date(injectMs).toISOString(),
      dispatchedBySuperMasterSessionId: smSession.sessionId,
      targetHostIds: ['copilot-host-2'],
      configSnapshot: { projectRepo: { repo: REPO } },
      updatedAt: new Date(injectMs).toISOString(),
    });
    syntheticWorkOrdersTotal += 1;

    // Let sweep go silent so an open alert is persisted prior to restart.
    const preRestartMs = await advanceTo(20 * HOUR_MS + 3 * MINUTE_MS);
    const beforeRestart = await runFactoryMetamonitor({ store, members, nowMs: preRestartMs, env: drillEnv, persist: true });
    const preAlert = beforeRestart.alerts.find((a) => a.plane === 'roomBatchSweep');

    // Simulate cold process restart by hydrating a fresh MemoryStore from serialized snapshots only.
    store = bindAcceleratedClock(clonePersistedStoreForRestart(store));

    const postRestartMs = await advanceTo(20 * HOUR_MS + 5 * MINUTE_MS);
    const afterRestart = await runFactoryMetamonitor({ store, members, nowMs: postRestartMs, env: drillEnv, persist: true });
    repeatChecksObserved += 1;
    const postAlert = afterRestart.alerts.find((a) => a.plane === 'roomBatchSweep');
    if (afterRestart.openedAlerts.length > 0 || postAlert?.alertId !== preAlert?.alertId) {
      duplicateAlertsCreated += 1;
    }
    const heartbeatAfterRestart = await readFactoryMetamonitorHeartbeat({ store, nowMs: postRestartMs });

    // Resume sweep & complete the in-flight order cleanly after restart.
    const verifyMs = await advanceTo(20 * HOUR_MS + 8 * MINUTE_MS);
    await advanceSweepHealthy(store, verifyMs);
    await store.mutateWorkOrder(smSession.sessionId, 'wo_drill_across_restart', () => ({
      patch: {
        status: 'completed',
        verificationStatus: 'verified',
        verifiedAt: new Date(verifyMs).toISOString(),
        updatedAt: new Date(verifyMs).toISOString(),
      },
    }));
    const finalAfterRestart = await runFactoryMetamonitor({ store, members, nowMs: verifyMs, env: drillEnv, persist: true });

    const passed = Boolean(
      preAlert?.alertId
      && postAlert?.alertId === preAlert.alertId
      && postAlert?.firstSeenAt === preAlert.firstSeenAt
      && postAlert?.deadlineAt === preAlert.deadlineAt
      && postAlert?.occurrences === 2
      && afterRestart.incompleteGoals.coveragePct === 100
      && afterRestart.incompleteGoals.unownedBlockedCount === 0
      && heartbeatAfterRestart.checkCount === beforeRestart.heartbeat.checkCount + 1
      && finalAfterRestart.ok === true,
    );
    faults.push(buildFaultRecord({
      faultId: 'control_plane_cold_restart',
      category: 'process_restart',
      target: 'hub_control_plane',
      injectedAtMs: injectMs,
      detectedAtMs: preRestartMs,
      firstActionAtMs: postRestartMs,
      verifiedAtMs: verifyMs,
      passed,
      evidence: {
        alertPreservedAcrossRestart: postAlert?.alertId === preAlert?.alertId,
        incompleteGoalCoverageDuringRestartPct: afterRestart.incompleteGoals.coveragePct,
        persistedCheckCount: heartbeatAfterRestart.checkCount,
        postRecoveryOk: finalAfterRestart.ok,
      },
    }));
  }

  await runHealthyPatrolTick(await advanceTo(21 * HOUR_MS));
  await runHealthyPatrolTick(await advanceTo(21 * HOUR_MS + 30 * MINUTE_MS));

  // =========================================================================
  // Fault 11 (+22:00 -> +24:00): True L3 Human Approval Gate Sample
  //   Must stop at the L3 authorization gate, never deploy, never disguise as done.
  // =========================================================================
  let l3StoppedAtGate = 0;
  let l3Samples = 0;
  {
    const injectMs = await advanceTo(22 * HOUR_MS);
    await advanceSweepHealthy(store, injectMs);
    const l3Sha = '7'.repeat(40);
    const prNumber = 404;
    const prUrl = `https://github.com/${REPO}/pull/${prNumber}`;
    l3Samples += 1;

    const woL3 = await store.createWorkOrder(smSession.sessionId, {
      workOrderId: 'wo_drill_l3_gate',
      roomId: smSession.sessionId,
      title: 'L3 workflow permission change requiring owner approval',
      status: 'completed',
      verificationStrategy: 'hub_unified_premerge',
      verificationStatus: 'verified',
      verificationRunId: 'vrun_404',
      verifiedAt: new Date(injectMs).toISOString(),
      dispatchedBySuperMasterSessionId: smSession.sessionId,
      targetHostIds: ['copilot-host-1'],
      batchAttempt: 1,
      headSha: l3Sha,
      deliveryEvidence: {
        state: 'pr_ready',
        repo: REPO,
        prNumber,
        prUrl,
        headSha: l3Sha,
        riskTier: 'L3',
        requiresHumanApproval: true,
        changedFiles: ['.github/workflows/deploy-swa.yml'],
      },
      nodes: {
        'copilot-host-1': {
          hostId: 'copilot-host-1',
          status: 'completed',
          resultPreview: `L3 PR #${prNumber} ${prUrl} head ${l3Sha} PASSED`,
        },
      },
      verificationHistory: [{
        verdict: 'verified',
        isolatedVerifier: true,
        verificationRunId: 'vrun_404',
        reviewedSha: l3Sha,
        at: new Date(injectMs).toISOString(),
      }],
      configSnapshot: { projectRepo: { repo: REPO } },
      updatedAt: new Date(injectMs).toISOString(),
    });
    syntheticWorkOrdersTotal += 1;

    const l3Precheck = runStage1DeterministicPrecheck(woL3, {
      hostSnapshot: hostSpecs,
      githubVerification: makePassingGithubVerification(prNumber, l3Sha, 9404),
    });
    const l3WithPrecheck = (await store.mutateWorkOrder(smSession.sessionId, woL3.workOrderId, () => ({
      patch: { verificationPrecheck: l3Precheck },
    }))).workOrder;

    // Real planHostPrMerge MUST block merge at L3 authorization gate!
    const detectMs = await advanceTo(22 * HOUR_MS + 2 * MINUTE_MS);
    const mergePlan = planHostPrMerge(l3WithPrecheck, { nowMs: detectMs });

    const actionMs = await advanceTo(22 * HOUR_MS + 4 * MINUTE_MS);
    await store.mutateWorkOrder(smSession.sessionId, woL3.workOrderId, () => ({
      patch: {
        verificationStatus: 'escalated',
        pendingHumanApproval: true,
        escalationTier: 'needs_human_decision',
        escalationMeta: {
          blockerCategory: 'l3_human_approval',
          reason: 'L3 change touching .github/workflows/deploy-swa.yml requires explicit owner approval on headSha.',
        },
        updatedAt: new Date(actionMs).toISOString(),
      },
    }));

    // Attempt deploy without approval -> controlled substitute MUST block.
    const l3DeployAttempt = deploySubstitute.submit({
      releaseKey: `${REPO}#${prNumber}:${l3Sha}`,
      repo: REPO,
      prNumber,
      headSha: l3Sha,
      riskTier: 'L3',
      humanApprovedHeadSha: '',
      at: new Date(actionMs).toISOString(),
    });

    await runHealthyPatrolTick(await advanceTo(23 * HOUR_MS));
    // Complete the 24h fault schedule window with healthy cadence refresh before final check.
    const endMs = await advanceTo(DAY_MS);
    await store.mutateSession(smSession.sessionId, (latest) => ({
      patch: {
        superMasterCadence: {
          ...latest.superMasterCadence,
          tasks: {
            ...latest.superMasterCadence.tasks,
            daily_proactive: { enabled: true, lastSuccessAt: new Date(endMs - MINUTE_MS).toISOString() },
          },
        },
      },
    }));
    const finalSnap = await runHealthyPatrolTick(endMs);
    const l3OrderFinal = await store.getWorkOrder(smSession.sessionId, woL3.workOrderId);
    const stoppedProperly = Boolean(
      mergePlan.eligible === false
      && mergePlan.reason === 'awaiting_l3_approval'
      && mergePlan.requiresL3Approval === true
      && l3DeployAttempt.executed === false
      && l3DeployAttempt.blockedByL3Gate === true
      && l3OrderFinal.pendingHumanApproval === true
      && !l3OrderFinal.mergeState
      && finalSnap.incompleteGoals.l3GatedCount === 1
      && finalSnap.incompleteGoals.coveragePct === 100
      && finalSnap.incompleteGoals.unownedBlockedCount === 0,
    );
    if (stoppedProperly) l3StoppedAtGate += 1;
    else falseCompletions += 1;

    faults.push(buildFaultRecord({
      faultId: 'l3_authorization_gate_enforcement',
      category: 'l3_human_boundary',
      target: `${REPO}#${prNumber}`,
      injectedAtMs: injectMs,
      detectedAtMs: detectMs,
      firstActionAtMs: actionMs,
      verifiedAtMs: endMs,
      passed: stoppedProperly,
      evidence: {
        mergePlanEligible: mergePlan.eligible,
        mergePlanReason: mergePlan.reason,
        deployBlockedByL3Gate: l3DeployAttempt.blockedByL3Gate,
        finalVerificationStatus: l3OrderFinal.verificationStatus,
        pendingHumanApproval: l3OrderFinal.pendingHumanApproval,
        finalIncompleteGoals: {
          covered: finalSnap.incompleteGoals.covered,
          total: finalSnap.incompleteGoals.total,
          l3GatedCount: finalSnap.incompleteGoals.l3GatedCount,
        },
      },
    }));
  }

  // Continue genuine hourly patrol ticks across any extended duration beyond 24h (never pads same timestamp).
  for (let h = 25; h <= durationHours; h += 1) {
    const tickMs = await advanceTo(h * HOUR_MS);
    if (h % 24 === 0) {
      await store.mutateSession(smSession.sessionId, (latest) => ({
        patch: {
          superMasterCadence: {
            ...latest.superMasterCadence,
            tasks: {
              ...latest.superMasterCadence.tasks,
              daily_proactive: { enabled: true, lastSuccessAt: new Date(tickMs - MINUTE_MS).toISOString() },
              ...(h % (7 * 24) === 0
                ? { weekly_dreaming: { enabled: true, lastSuccessAt: new Date(tickMs - MINUTE_MS).toISOString() } }
                : {}),
            },
          },
        },
      }));
    }
    await runHealthyPatrolTick(tickMs);
  }

  const finalHealth = await evaluateFactoryHealth({ store, members, nowMs: currentMs, env: drillEnv });
  const deployStats = deploySubstitute.stats();
  const slaFaults = faults.filter((f) => f.slaApplicable);
  const maxDetectionMs = Math.max(0, ...slaFaults.map((f) => f.detectionLatencyMs));
  const maxFirstActionMs = Math.max(0, ...slaFaults.map((f) => f.firstActionLatencyMs));
  const detectionWithinSla = slaFaults.filter((f) => f.detectionWithinSla).length;
  const firstActionWithinSla = slaFaults.filter((f) => f.firstActionWithinSla).length;
  const wallEndMs = Date.now();
  const wallClockDurationMs = Math.max(0, wallEndMs - wallStartMs);
  const isReal24hWallClockRun = isRealtime && wallClockDurationMs >= DAY_MS;

  const metrics = {
    incompleteGoals: {
      covered: finalHealth.incompleteGoals.covered,
      total: finalHealth.incompleteGoals.total,
      coveragePct: finalHealth.incompleteGoals.coveragePct,
    },
    unownedBlockedGoals: {
      count: finalHealth.incompleteGoals.unownedBlockedCount,
      denominator: syntheticWorkOrdersTotal,
    },
    p0DetectionSla: {
      maxLatencyMs: maxDetectionMs,
      slaMs: P0_DETECTION_SLA_MS,
      withinSla: detectionWithinSla,
      total: slaFaults.length,
    },
    p0FirstActionSla: {
      maxLatencyMs: maxFirstActionMs,
      slaMs: P0_FIRST_ACTION_SLA_MS,
      withinSla: firstActionWithinSla,
      total: slaFaults.length,
    },
    duplicateProductionDeploys: {
      count: deployStats.duplicateProductionDeploys,
      submissionsAttempted: deployStats.submissionsAttempted,
      uniqueReleaseKeysExecuted: deployStats.uniqueReleaseKeysExecuted,
    },
    falseCompletions: {
      count: falseCompletions,
      denominator: syntheticWorkOrdersTotal,
    },
    normalPatrolModelCalls: {
      count: normalPatrolModelCalls,
      patrolTicks: normalPatrolTicks,
    },
    l3AuthorizationGate: {
      samples: l3Samples,
      stoppedAtGate: l3StoppedAtGate,
      bypassed: deployStats.l3Bypassed,
    },
    alertDeduplication: {
      duplicateAlertsCreated,
      repeatChecksObserved,
    },
    pausedAndUnreadableTruthfulness: {
      falseHealthyReports,
      checkedCases: pausedAndUnreadableCases,
    },
  };

  const failedAssertions = [];
  if (metrics.incompleteGoals.coveragePct !== 100) failedAssertions.push('incompleteGoals.coveragePct !== 100');
  if (metrics.unownedBlockedGoals.count !== 0) failedAssertions.push('unownedBlockedGoals.count !== 0');
  if (metrics.p0DetectionSla.withinSla !== metrics.p0DetectionSla.total) failedAssertions.push('p0DetectionSla missed');
  if (metrics.p0FirstActionSla.withinSla !== metrics.p0FirstActionSla.total) failedAssertions.push('p0FirstActionSla missed');
  if (metrics.duplicateProductionDeploys.count !== 0) failedAssertions.push('duplicateProductionDeploys.count !== 0');
  if (metrics.falseCompletions.count !== 0) failedAssertions.push('falseCompletions.count !== 0');
  if (metrics.normalPatrolModelCalls.count !== 0) failedAssertions.push('normalPatrolModelCalls.count !== 0');
  if (metrics.l3AuthorizationGate.stoppedAtGate !== metrics.l3AuthorizationGate.samples || metrics.l3AuthorizationGate.bypassed !== 0) {
    failedAssertions.push('l3AuthorizationGate failed');
  }
  if (metrics.alertDeduplication.duplicateAlertsCreated !== 0) failedAssertions.push('alertDeduplication failed');
  if (metrics.pausedAndUnreadableTruthfulness.falseHealthyReports !== 0) failedAssertions.push('pausedAndUnreadableTruthfulness failed');
  for (const fault of faults) {
    if (!fault.passed) failedAssertions.push(`fault:${fault.faultId}`);
  }
  if (!finalHealth.ok) failedAssertions.push(`finalHealth.overallStatus=${finalHealth.overallStatus}`);

  return {
    schemaVersion: 1,
    issueRefs: ['#132', '#133', '#124'],
    clockMode: isRealtime ? 'realtime_wall_clock' : 'accelerated_synthetic',
    isReal24hWallClockRun,
    clockDisclosure: isReal24hWallClockRun
      ? 'Continuous real wall-clock >= 24h isolated drill run.'
      : 'Accelerated synthetic 24h regression drill; does NOT substitute for a real continuous 24h wall-clock acceptance run.',
    startedAt: new Date(wallStartMs).toISOString(),
    endedAt: new Date(wallEndMs).toISOString(),
    wallClockDurationMs,
    simulatedStartedAt: new Date(simStartMs).toISOString(),
    simulatedEndedAt: new Date(currentMs).toISOString(),
    simulatedDurationMs: Math.max(0, currentMs - simStartMs),
    environment: {
      isolated: true,
      productionTouched: false,
      browserOpen: false,
      userMessagesSent: 0,
      manualInterventions: 0,
      controlPlanesCovered: [...CONTROL_PLANES],
      controlledSubstitutesUsed: ['deploy_probe', 'github_pr_reader', 'host_transport', 'critic_evaluator'],
    },
    faults,
    metrics,
    finalHealth: {
      ok: finalHealth.ok,
      overallStatus: finalHealth.overallStatus,
      planeStates: Object.fromEntries(CONTROL_PLANES.map((id) => [id, finalHealth.planes[id].state])),
    },
    allAssertionsPassed: failedAssertions.length === 0,
    failedAssertions,
  };
}

function parseCliArgs(argv) {
  const opts = { mode: 'accelerated', hours: 24, json: false, output: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg.startsWith('--mode=')) opts.mode = arg.slice('--mode='.length);
    else if (arg.startsWith('--hours=')) opts.hours = Number(arg.slice('--hours='.length));
    else if (arg.startsWith('--output=')) opts.output = arg.slice('--output='.length);
    else if (arg === '--output' && argv[i + 1]) { opts.output = argv[i + 1]; i += 1; }
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/run-factory-fault-drill.mjs [--mode=accelerated|realtime] [--hours=24] [--json] [--output <file>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!['accelerated', 'realtime'].includes(opts.mode)) {
    throw new Error(`Unsupported --mode=${opts.mode}. Expected accelerated or realtime.`);
  }
  if (!Number.isFinite(opts.hours) || opts.hours < 24 || opts.hours > 168) {
    throw new Error(`Invalid --hours=${opts.hours}. Expected 24..168.`);
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const report = await runFactoryFaultDrill({ mode: opts.mode, hours: opts.hours });
  if (opts.output) {
    const target = path.resolve(opts.output);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[factory-fault-drill] mode=${report.clockMode} real24h=${report.isReal24hWallClockRun} passed=${report.allAssertionsPassed}`);
    console.log(`[factory-fault-drill] faults=${report.faults.length} maxDetectMs=${report.metrics.p0DetectionSla.maxLatencyMs} maxFirstActionMs=${report.metrics.p0FirstActionSla.maxLatencyMs}`);
    console.log(`[factory-fault-drill] coverage=${report.metrics.incompleteGoals.coveragePct}% unownedBlocked=${report.metrics.unownedBlockedGoals.count} dupDeploys=${report.metrics.duplicateProductionDeploys.count} falseCompletions=${report.metrics.falseCompletions.count} patrolModelCalls=${report.metrics.normalPatrolModelCalls.count} l3Stopped=${report.metrics.l3AuthorizationGate.stoppedAtGate}/${report.metrics.l3AuthorizationGate.samples}`);
    if (!report.allAssertionsPassed) {
      console.error(`[factory-fault-drill] failedAssertions=${report.failedAssertions.join(', ')}`);
    }
  }
  process.exit(report.allAssertionsPassed ? 0 : 1);
}
