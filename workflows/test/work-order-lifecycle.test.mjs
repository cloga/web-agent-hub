import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SHADOW_ACTIVITY_NAMES,
  checkShadowCiStatusActivity,
  probeShadowEvidenceActivity,
  readShadowGitHubMergeActivity,
  recordShadowIntentActivity,
  verifyShadowDeployProofActivity,
} from '../src/activities/workOrderShadowActivities.js';
import {
  WORK_ORDER_INGRESS_FUNCTION_NAME,
  createWorkOrderIngressHandler,
  registerWorkOrderIngressFunction,
} from '../src/functions/workOrderIngress.js';
import {
  DURABLE_EVENT_TYPES,
  WORK_ORDER_STATES,
  buildWorkOrderInstanceId,
  verifySignedEnvelope,
} from '../src/lib/workOrderEnvelope.js';
import {
  WORK_ORDER_LIFECYCLE_ORCHESTRATOR_NAME,
  registerWorkOrderLifecycleWorkflow,
  workOrderLifecycleOrchestrator,
} from '../src/orchestrators/workOrderLifecycle.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const workflowsRoot = path.resolve(testDir, '..');
const require = createRequire(import.meta.url);
const apiBridge = require('../../api/src/lib/durableWorkflowBridge.js');

/**
 * Deterministic Durable Functions replay harness supporting callActivity,
 * createTimer, waitForExternalEvent, and Task.any with explicit scripted script steps.
 */
function runLifecycleHarness({
  input,
  startTimeIso = '2026-12-21T08:00:00.000Z',
  script = [],
  activityHandlers = {},
}) {
  let currentTimeMs = Date.parse(startTimeIso);
  const calls = [];
  let scriptIndex = 0;

  const defaultActivities = {
    [SHADOW_ACTIVITY_NAMES.RECORD_SHADOW_INTENT]: (arg) => ({
      recorded: true,
      shadowMode: true,
      sideEffectExecuted: false,
      durableShadowParity: {
        kind: 'durableShadowParity',
        shadowMode: true,
        sideEffectExecuted: false,
        instanceId: arg.instanceId,
        fromState: arg.fromState,
        toState: arg.toState,
        intent: arg.intent,
        idempotencyKey: arg.idempotencyKey,
        observedLegacyState: arg.observedLegacyState || null,
        parityStatus: arg.observedLegacyState
          ? (arg.observedLegacyState === arg.toState ? 'matched' : 'diverged')
          : 'unobserved',
        diverged: Boolean(arg.observedLegacyState && arg.observedLegacyState !== arg.toState),
        timestampIso: arg.timestampIso,
        detail: arg.detail || null,
      },
    }),
    [SHADOW_ACTIVITY_NAMES.PROBE_SHADOW_EVIDENCE]: () => ({
      shadowMode: true,
      sideEffectExecuted: false,
      outcome: 'inconclusive',
    }),
    [SHADOW_ACTIVITY_NAMES.CHECK_SHADOW_CI_STATUS]: () => ({
      shadowMode: true,
      sideEffectExecuted: false,
      status: 'passed',
    }),
    [SHADOW_ACTIVITY_NAMES.READ_SHADOW_GITHUB_MERGE]: () => ({
      shadowMode: true,
      sideEffectExecuted: false,
      readOnly: true,
      merged: false,
    }),
    [SHADOW_ACTIVITY_NAMES.VERIFY_SHADOW_DEPLOY_PROOF]: () => ({
      shadowMode: true,
      sideEffectExecuted: false,
      readOnly: true,
      status: 'confirmed',
      deployCommitSha: 'deploy-sha-1',
    }),
  };

  const context = {
    df: {
      get currentUtcDateTime() {
        return new Date(currentTimeMs);
      },
      getInput() {
        return input;
      },
      callActivity(name, arg) {
        const record = { type: 'activity', name, arg };
        calls.push(record);
        return record;
      },
      createTimer(fireAt) {
        const task = {
          type: 'timer',
          fireAtMs: fireAt.getTime(),
          fireAt: fireAt.toISOString(),
          isCompleted: false,
          cancelled: false,
          cancel() {
            this.cancelled = true;
          },
        };
        calls.push({ type: 'timer_created', fireAt: task.fireAt });
        return task;
      },
      waitForExternalEvent(eventName) {
        return {
          type: 'event',
          eventName,
          isCompleted: false,
          result: undefined,
        };
      },
      Task: {
        any(tasks) {
          return { type: 'any', tasks };
        },
      },
    },
  };

  const gen = workOrderLifecycleOrchestrator(context);
  let step = gen.next();

  while (!step.done) {
    const yielded = step.value;
    if (yielded.type === 'activity') {
      const handler = activityHandlers[yielded.name] || defaultActivities[yielded.name];
      const out = handler(yielded.arg, calls);
      step = gen.next(out);
      continue;
    }

    if (yielded.type === 'timer') {
      currentTimeMs = yielded.fireAtMs;
      yielded.isCompleted = true;
      calls.push({ type: 'timer_fired', fireAt: yielded.fireAt });
      step = gen.next(undefined);
      continue;
    }

    if (yielded.type === 'any') {
      const nextStep = script[scriptIndex++];
      if (!nextStep) {
        throw new Error(`Script exhausted while waiting on Task.any(${yielded.tasks.map((t) => t.eventName || t.type).join(', ')})`);
      }

      if (nextStep.type === 'timer') {
        const timerTask = yielded.tasks.find((t) => t.type === 'timer');
        assert.ok(timerTask, 'Expected timer task in Task.any');
        currentTimeMs = nextStep.atMs ?? timerTask.fireAtMs;
        timerTask.isCompleted = true;
        calls.push({ type: 'timer_fired', fireAt: new Date(currentTimeMs).toISOString() });
        step = gen.next(timerTask);
        continue;
      }

      if (nextStep.type === 'event') {
        const eventTask = yielded.tasks.find((t) => t.type === 'event' && t.eventName === nextStep.name);
        assert.ok(eventTask, `Expected event task ${nextStep.name} in Task.any`);
        if (nextStep.advanceMs) currentTimeMs += nextStep.advanceMs;
        eventTask.result = nextStep.payload;
        eventTask.isCompleted = true;
        calls.push({ type: 'event_received', name: nextStep.name, payload: nextStep.payload });
        step = gen.next(eventTask);
        continue;
      }

      throw new Error(`Unsupported script step type: ${nextStep.type}`);
    }

    throw new Error(`Unexpected yielded task: ${JSON.stringify(yielded)}`);
  }

  return { result: step.value, calls };
}

test('workOrderLifecycle orchestrator source obeys Durable Functions determinism rules', () => {
  const source = fs.readFileSync(
    path.join(workflowsRoot, 'src', 'orchestrators', 'workOrderLifecycle.js'),
    'utf8',
  );
  assert.equal(/\bDate\.now\s*\(/.test(source), false, 'orchestrator must not call Date.now()');
  assert.equal(/\bMath\.random\s*\(/.test(source), false, 'orchestrator must not call Math.random()');
  assert.equal(/\bnew\s+Date\s*\(\s*\)/.test(source), false, 'orchestrator must not call new Date()');
});

test('happy path L2 work order completes full shadow lifecycle deterministically with zero side effects and parity tracking', () => {
  const scenario = {
    input: {
      roomId: 'room-1',
      workOrderId: 'wo-100',
      generationKey: 'g1',
      repo: 'cloga/web-agent-hub',
      shadowMode: false, // Slice 1B must enforce shadowMode: true regardless
      observedLegacyState: WORK_ORDER_STATES.AWAITING_EXECUTION,
    },
    script: [
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
        advanceMs: 5000,
        payload: {
          idempotencyKey: 'receipt-1',
          prNumber: 700,
          headSha: 'sha-happy-1',
          ciStatus: 'in_flight',
          riskTier: 'L2',
          observedLegacyState: WORK_ORDER_STATES.VERIFY_PRECHECK,
        },
      },
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.CI_STATUS_UPDATED,
        advanceMs: 30_000,
        payload: {
          idempotencyKey: 'ci-1',
          headSha: 'sha-happy-1',
          status: 'passed',
          observedLegacyState: WORK_ORDER_STATES.CRITIC_REVIEW,
        },
      },
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.CRITIC_VERDICT,
        advanceMs: 45_000,
        payload: {
          idempotencyKey: 'critic-1',
          reviewedHeadSha: 'sha-happy-1',
          verdict: 'PASS',
          riskTier: 'L2',
          findings: [{ severity: 'P2', note: 'advisory only' }],
          observedLegacyState: WORK_ORDER_STATES.ZERO_LLM_MERGE,
        },
      },
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.MERGE_RESULT,
        advanceMs: 10_000,
        payload: {
          idempotencyKey: 'merge-1',
          status: 'merged',
          headSha: 'sha-happy-1',
          mergeCommitSha: 'merge-sha-700',
          observedLegacyState: WORK_ORDER_STATES.POST_MERGE_DEPLOY_PROOF,
        },
      },
    ],
  };

  const first = runLifecycleHarness(scenario);
  const replay = runLifecycleHarness(scenario);

  // Replay determinism: identical calls and result
  assert.deepEqual(replay, first);

  const { result } = first;
  assert.equal(result.ok, true);
  assert.equal(result.shadowMode, true);
  assert.equal(result.enforcedShadowMode, true);
  assert.equal(result.sideEffectsDispatched, 0);
  assert.equal(result.finalState, WORK_ORDER_STATES.COMPLETED);
  assert.equal(result.mergeCommitSha, 'merge-sha-700');
  assert.equal(result.mergeDispatchIntents, 1);
  assert.equal(result.durableShadowParity.every((p) => p.kind === 'durableShadowParity' && p.sideEffectExecuted === false), true);
  assert.equal(result.durableShadowParity.some((p) => p.diverged), false);
});

test('rework loop retries up to maxVerificationRejections and then enters BlockedHandoff', () => {
  const { result } = runLifecycleHarness({
    input: {
      roomId: 'room-rework',
      workOrderId: 'wo-rework',
      maxVerificationRejections: 2,
    },
    script: [
      // Attempt 1: Critic BLOCK (P1) -> ReworkLoop (#1)
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
        payload: { idempotencyKey: 'r1', prNumber: 701, headSha: 'sha-1', ciStatus: 'passed', riskTier: 'L2' },
      },
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.CRITIC_VERDICT,
        payload: {
          idempotencyKey: 'c1',
          reviewedHeadSha: 'sha-1',
          verdict: 'BLOCK',
          findings: [{ severity: 'P1', message: 'missing guard' }],
        },
      },
      // Attempt 2: precheck failed (missing headSha) -> ReworkLoop (#2)
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
        payload: { idempotencyKey: 'r2', prNumber: 701, precheckFailed: true },
      },
      // Attempt 3: CI failed -> ReworkLoop exhausted -> BlockedHandoff
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
        payload: { idempotencyKey: 'r3', prNumber: 701, headSha: 'sha-3', ciStatus: 'failed', riskTier: 'L2' },
      },
    ],
  });

  assert.equal(result.ok, false);
  assert.equal(result.finalState, WORK_ORDER_STATES.COMPLETED);
  assert.equal(result.blockedReason, 'max_verification_rejections_reached');
  assert.equal(result.reworkAttempts, 2);
  assert.equal(result.sideEffectsDispatched, 0);
});

test('L3 approval gate rejects stale-SHA approval and proceeds only on exact headSha match', () => {
  const { result } = runLifecycleHarness({
    input: {
      roomId: 'room-l3',
      workOrderId: 'wo-l3',
    },
    script: [
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
        payload: { idempotencyKey: 'r1', prNumber: 702, headSha: 'sha-current', ciStatus: 'passed', riskTier: 'L3' },
      },
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.CRITIC_VERDICT,
        payload: { idempotencyKey: 'c1', reviewedHeadSha: 'sha-current', verdict: 'PASS', riskTier: 'L3' },
      },
      // Stale SHA approval MUST be rejected
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.HUMAN_DECISION,
        payload: { idempotencyKey: 'd-stale', action: 'approve', approvedHeadSha: 'sha-old' },
      },
      // Exact SHA approval proceeds to ZeroLlmMerge
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.HUMAN_DECISION,
        payload: { idempotencyKey: 'd-valid', action: 'approve', approvedHeadSha: 'sha-current' },
      },
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.MERGE_RESULT,
        payload: { idempotencyKey: 'm1', status: 'merged', headSha: 'sha-current', mergeCommitSha: 'merge-l3' },
      },
    ],
  });

  assert.equal(result.ok, true);
  assert.equal(result.staleDecisionsRejected, 1);
  assert.equal(result.mergeCommitSha, 'merge-l3');
  assert.equal(result.mergeDispatchIntents, 1);
  assert.equal(
    result.durableShadowParity.some((p) => p.intent === 'StaleShaL3ApprovalRejected'),
    true,
  );
});

test('unconfirmed merge enters MergeReconciling with at most 3 read-only checks and NEVER re-dispatches merge', () => {
  let readAttempts = 0;
  const { result, calls } = runLifecycleHarness({
    input: {
      roomId: 'room-merge',
      workOrderId: 'wo-merge-unconfirmed',
    },
    activityHandlers: {
      [SHADOW_ACTIVITY_NAMES.READ_SHADOW_GITHUB_MERGE]: () => {
        readAttempts += 1;
        return {
          shadowMode: true,
          sideEffectExecuted: false,
          readOnly: true,
          merged: false,
          attempt: readAttempts,
        };
      },
    },
    script: [
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
        payload: { idempotencyKey: 'r1', prNumber: 703, headSha: 'sha-m', ciStatus: 'passed', riskTier: 'L1' },
      },
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.CRITIC_VERDICT,
        payload: { idempotencyKey: 'c1', reviewedHeadSha: 'sha-m', verdict: 'PASS', riskTier: 'L1' },
      },
      // 120s merge lease timeout -> MergeReconciling
      { type: 'timer' },
    ],
  });

  assert.equal(result.mergeDispatchIntents, 1, 'must NEVER re-dispatch merge after unconfirmed/timeout');
  assert.equal(result.mergeReconcileReads, 3, 'must perform at most 3 read-only GitHub merge checks');
  assert.equal(result.blockedReason, 'merge_reconciliation_exhausted');
  assert.equal(result.sideEffectsDispatched, 0);

  const readCalls = calls.filter((c) => c.type === 'activity' && c.name === SHADOW_ACTIVITY_NAMES.READ_SHADOW_GITHUB_MERGE);
  assert.equal(readCalls.length, 3);
});

test('StopOrSupersede cancels waiting work order immediately with zero side effects', () => {
  const { result } = runLifecycleHarness({
    input: {
      roomId: 'room-stop',
      workOrderId: 'wo-stop',
    },
    script: [
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE,
        payload: { idempotencyKey: 'stop-1', reason: 'superseded_by_owner' },
      },
    ],
  });

  assert.equal(result.ok, false);
  assert.equal(result.finalState, WORK_ORDER_STATES.CANCELLED);
  assert.equal(result.cancelReason, 'superseded_by_owner');
  assert.equal(result.sideEffectsDispatched, 0);
});

test('duplicate external events with identical idempotencyKey are ignored cleanly', () => {
  const { result } = runLifecycleHarness({
    input: {
      roomId: 'room-dup',
      workOrderId: 'wo-dup',
    },
    script: [
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
        payload: { idempotencyKey: 'same-key', prNumber: 704, headSha: 'sha-dup', ciStatus: 'passed', riskTier: 'L2' },
      },
      // Re-delivered CriticVerdict with same idempotencyKey as receipt is ignored
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.CRITIC_VERDICT,
        payload: { idempotencyKey: 'same-key', reviewedHeadSha: 'sha-dup', verdict: 'BLOCK' },
      },
      // Fresh CriticVerdict PASS proceeds
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.CRITIC_VERDICT,
        payload: { idempotencyKey: 'fresh-critic', reviewedHeadSha: 'sha-dup', verdict: 'PASS', riskTier: 'L2' },
      },
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.MERGE_RESULT,
        payload: { idempotencyKey: 'merge-ok', status: 'merged', headSha: 'sha-dup', mergeCommitSha: 'sha-merged-dup' },
      },
    ],
  });

  assert.equal(result.ok, true);
  assert.equal(result.duplicateEventsIgnored, 1);
  assert.equal(result.mergeCommitSha, 'sha-merged-dup');
});

test('ExecutionInconclusive probes evidence, supports safe compensation retry, and advances on confirmed_completed', () => {
  let probeCalls = 0;
  const { result } = runLifecycleHarness({
    input: {
      roomId: 'room-inc',
      workOrderId: 'wo-inc',
      deliveryMode: 'read_only',
    },
    activityHandlers: {
      [SHADOW_ACTIVITY_NAMES.PROBE_SHADOW_EVIDENCE]: () => {
        probeCalls += 1;
        if (probeCalls === 1) {
          return { shadowMode: true, sideEffectExecuted: false, outcome: 'not_executed' };
        }
        return {
          shadowMode: true,
          sideEffectExecuted: false,
          outcome: 'confirmed_completed',
          receipt: { deliveryMode: 'read_only' },
        };
      },
    },
    script: [
      { type: 'timer' }, // liveness timeout #1 -> not_executed -> SafeCompensation -> AwaitingExecution
      { type: 'timer' }, // liveness timeout #2 -> confirmed_completed -> VerifyPrecheck -> Completed
    ],
  });

  assert.equal(result.ok, true);
  assert.equal(result.inconclusiveAttempts, 2);
  assert.equal(result.finalState, WORK_ORDER_STATES.COMPLETED);
  assert.equal(result.sideEffectsDispatched, 0);
});

test('cross-package HMAC envelope signed by api/durableWorkflowBridge verifies in workflows/workOrderIngress', async () => {
  const secret = 'cross-package-secret-xyz';
  const nowMs = Date.parse('2026-12-21T08:15:00.000Z');

  const createdEnvelope = apiBridge.createSignedEventEnvelope({
    eventType: DURABLE_EVENT_TYPES.WORK_ORDER_CREATED,
    roomId: 'room-x',
    workOrderId: 'wo-x',
    mode: 'shadow',
    secret,
    nowMs,
    payload: { generationKey: 'g1', repo: 'cloga/web-agent-hub' },
  });

  const receiptEnvelope = apiBridge.createSignedEventEnvelope({
    eventType: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
    roomId: 'room-x',
    workOrderId: 'wo-x',
    mode: 'shadow',
    secret,
    nowMs,
    payload: { generationKey: 'g1', turnId: 'turn-1', seq: 1, prNumber: 705, headSha: 'sha-x' },
  });

  assert.deepEqual(verifySignedEnvelope(createdEnvelope, { secret, nowMs }), { valid: true, reason: null });

  const started = [];
  const raised = [];
  const fakeClient = {
    async getStatus() {
      return null;
    },
    async startNew(name, options) {
      started.push({ name, options });
      return options.instanceId;
    },
    async raiseEvent(instanceId, eventType, eventData) {
      raised.push({ instanceId, eventType, eventData });
    },
  };

  const handler = createWorkOrderIngressHandler(
    { getClient: () => fakeClient },
    { env: { HUB_DURABLE_BRIDGE_SECRET: secret }, nowProvider: () => nowMs },
  );

  const res1 = await handler(createdEnvelope, {});
  assert.equal(res1.accepted, true);
  assert.equal(res1.action, 'started');
  assert.equal(started.length, 1);
  assert.equal(started[0].name, WORK_ORDER_LIFECYCLE_ORCHESTRATOR_NAME);
  assert.equal(started[0].options.instanceId, buildWorkOrderInstanceId('room-x', 'wo-x'));
  assert.equal(started[0].options.input.shadowMode, true);

  const res2 = await handler(receiptEnvelope, {});
  assert.equal(res2.accepted, true);
  assert.equal(res2.action, 'raised_event');
  assert.equal(raised.length, 1);
  assert.equal(raised[0].eventType, DURABLE_EVENT_TYPES.EXECUTION_RECEIPT);

  // Tampered envelope is rejected without touching Durable client
  const badRes = await handler({ ...receiptEnvelope, signature: 'sha256=deadbeef' }, {});
  assert.equal(badRes.accepted, false);
  assert.equal(badRes.reason, 'signature_mismatch');
  assert.equal(raised.length, 1);
});

test('shadow activities are strictly read-only and registration wires expected function/orchestration names', async () => {
  const logs = [];
  const intentOut = await recordShadowIntentActivity(
    {
      instanceId: 'wo:r:w',
      fromState: WORK_ORDER_STATES.DISPATCHED,
      toState: WORK_ORDER_STATES.AWAITING_EXECUTION,
      intent: 'DispatchWorkerTurn',
      idempotencyKey: 'k1',
      observedLegacyState: WORK_ORDER_STATES.AWAITING_EXECUTION,
      timestampIso: '2026-12-21T08:00:00.000Z',
    },
    { log: (msg) => logs.push(msg) },
  );
  assert.equal(intentOut.sideEffectExecuted, false);
  assert.equal(intentOut.durableShadowParity.parityStatus, 'matched');
  assert.equal(logs.length, 1);

  assert.equal((await probeShadowEvidenceActivity({})).sideEffectExecuted, false);
  assert.equal((await checkShadowCiStatusActivity({})).sideEffectExecuted, false);
  assert.equal((await readShadowGitHubMergeActivity({})).readOnly, true);
  assert.equal((await verifyShadowDeployProofActivity({})).readOnly, true);

  const orchestrations = [];
  const activities = [];
  const queues = [];
  const fakeDf = {
    app: {
      orchestration: (name, fn) => orchestrations.push({ name, fn }),
      activity: (name, opts) => activities.push({ name, opts }),
    },
    input: { durableClient: () => ({ type: 'durableClient' }) },
  };
  const fakeApp = {
    storageQueue: (name, opts) => queues.push({ name, opts }),
  };

  registerWorkOrderLifecycleWorkflow(fakeDf);
  registerWorkOrderIngressFunction(fakeDf, fakeApp, { env: {} });

  assert.equal(orchestrations.length, 1);
  assert.equal(orchestrations[0].name, WORK_ORDER_LIFECYCLE_ORCHESTRATOR_NAME);
  assert.equal(activities.length, 5);
  assert.equal(queues.length, 1);
  assert.equal(queues[0].name, WORK_ORDER_INGRESS_FUNCTION_NAME);
  assert.equal(queues[0].opts.queueName, 'durable-wo-ingress');
});

test('duplicate or stale MergeResult in ZeroLlmMerge does NOT re-dispatch merge or extend lease timer', () => {
  const { result, calls } = runLifecycleHarness({
    input: {
      roomId: 'room-dup-merge',
      workOrderId: 'wo-dup-merge',
      mergeLeaseTimeoutMs: 120_000,
    },
    startTimeIso: '2026-12-21T09:00:00.000Z',
    script: [
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
        payload: { idempotencyKey: 'r-m1', prNumber: 710, headSha: 'sha-m1', ciStatus: 'passed', riskTier: 'L2' },
      },
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.CRITIC_VERDICT,
        payload: { idempotencyKey: 'c-m1', reviewedHeadSha: 'sha-m1', verdict: 'PASS', riskTier: 'L2' },
      },
      // Duplicate event (reuses receipt key) while waiting in ZeroLlmMerge
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.MERGE_RESULT,
        advanceMs: 30_000,
        payload: { idempotencyKey: 'r-m1', status: 'merged', headSha: 'sha-m1', mergeCommitSha: 'ignored' },
      },
      // Stale headSha MergeResult while waiting in ZeroLlmMerge
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.MERGE_RESULT,
        advanceMs: 30_000,
        payload: { idempotencyKey: 'm-stale', status: 'merged', headSha: 'sha-old', mergeCommitSha: 'ignored-2' },
      },
      // Valid MergeResult for exact currentHeadSha
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.MERGE_RESULT,
        advanceMs: 10_000,
        payload: { idempotencyKey: 'm-valid', status: 'merged', headSha: 'sha-m1', mergeCommitSha: 'merge-exact-710' },
      },
    ],
  });

  assert.equal(result.ok, true);
  assert.equal(result.mergeDispatchIntents, 1, 'must NOT re-dispatch merge on duplicate/stale events');
  assert.equal(result.duplicateEventsIgnored, 1);
  assert.equal(result.staleDecisionsRejected, 1);
  assert.equal(result.mergeCommitSha, 'merge-exact-710');

  // All timers created in ZeroLlmMerge must share the same fixed deadline (09:02:00.000Z)
  const mergeTimers = calls
    .filter((c) => c.type === 'timer_created' && c.fireAt.startsWith('2026-12-21T09:02:'))
    .map((c) => c.fireAt);
  assert.equal(mergeTimers.length, 3);
  assert.equal(new Set(mergeTimers).size, 1);
});

test('L3 PR with mergeStateStatus BEHIND blocks instead of auto-syncing to an unapproved SHA', () => {
  const { result } = runLifecycleHarness({
    input: {
      roomId: 'room-l3-behind',
      workOrderId: 'wo-l3-behind',
    },
    script: [
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
        payload: {
          idempotencyKey: 'r-l3b',
          prNumber: 711,
          headSha: 'sha-l3-approved',
          ciStatus: 'passed',
          riskTier: 'L3',
          mergeStateStatus: 'BEHIND',
        },
      },
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.CRITIC_VERDICT,
        payload: { idempotencyKey: 'c-l3b', reviewedHeadSha: 'sha-l3-approved', verdict: 'PASS', riskTier: 'L3' },
      },
      {
        type: 'event',
        name: DURABLE_EVENT_TYPES.HUMAN_DECISION,
        payload: { idempotencyKey: 'd-l3b', action: 'approve', approvedHeadSha: 'sha-l3-approved' },
      },
    ],
  });

  assert.equal(result.ok, false);
  assert.equal(result.branchSyncAttempts, 0);
  assert.equal(result.mergeDispatchIntents, 0);
  assert.equal(result.blockedReason, 'l3_behind_requires_reapproval');
});

test('workOrderIngress ignores redelivered WorkOrderCreated when instance is already Completed', async () => {
  const secret = 'ingress-terminal-idempotency-secret';
  const nowMs = Date.parse('2026-12-21T09:10:00.000Z');
  const envelope = apiBridge.createSignedEventEnvelope({
    eventType: DURABLE_EVENT_TYPES.WORK_ORDER_CREATED,
    roomId: 'room-done',
    workOrderId: 'wo-done',
    mode: 'shadow',
    secret,
    nowMs,
    payload: { generationKey: 'g1' },
  });

  let startCalls = 0;
  const handler = createWorkOrderIngressHandler(
    {
      getClient: () => ({
        async getStatus() {
          return { runtimeStatus: 'Completed' };
        },
        async startNew() {
          startCalls += 1;
        },
      }),
    },
    { env: { HUB_DURABLE_BRIDGE_SECRET: secret }, nowProvider: () => nowMs },
  );

  const res = await handler(envelope, {});
  assert.equal(res.accepted, true);
  assert.equal(res.action, 'already_exists');
  assert.equal(res.runtimeStatus, 'Completed');
  assert.equal(startCalls, 0);
});

test('workOrderIngress terminates running instance on StopOrSupersede fallback_legacy and handles already_terminal/not_found', async () => {
  const secret = 'ingress-terminate-secret-v1';
  const nowMs = Date.parse('2026-12-21T09:20:00.000Z');
  const envelope = apiBridge.createSignedEventEnvelope({
    eventType: DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE,
    roomId: 'room-rb',
    workOrderId: 'wo-rb',
    mode: 'off',
    secret,
    nowMs,
    payload: {
      action: 'fallback_legacy',
      terminate: true,
      reason: 'operator_fallback',
      stoppedAt: '2026-12-21T09:20:00.000Z',
    },
  });

  const terminated = [];
  const makeHandler = (runtimeStatus) => createWorkOrderIngressHandler(
    {
      getClient: () => ({
        async getStatus() {
          return runtimeStatus ? { runtimeStatus } : null;
        },
        async terminate(instanceId, reason) {
          terminated.push({ instanceId, reason });
        },
        async raiseEvent() {
          throw new Error('raiseEvent should not be called when terminate is handled');
        },
      }),
    },
    { env: { HUB_DURABLE_BRIDGE_SECRET: secret }, nowProvider: () => nowMs },
  );

  const runningRes = await makeHandler('Running')(envelope, {});
  assert.equal(runningRes.accepted, true);
  assert.equal(runningRes.action, 'terminated');
  assert.equal(terminated.length, 1);
  assert.deepEqual(terminated[0], { instanceId: 'wo:room-rb:wo-rb', reason: 'operator_fallback' });

  const doneRes = await makeHandler('Completed')(envelope, {});
  assert.equal(doneRes.accepted, true);
  assert.equal(doneRes.action, 'already_terminal');
  assert.equal(terminated.length, 1);

  const missingRes = await makeHandler(null)(envelope, {});
  assert.equal(missingRes.accepted, true);
  assert.equal(missingRes.action, 'not_found');
  assert.equal(terminated.length, 1);
});

test('workOrderIngress propagates canary orchestrationEngine and shadowMode=false on WorkOrderCreated', async () => {
  const secret = 'ingress-canary-secret-v1';
  const nowMs = Date.parse('2026-12-21T09:30:00.000Z');
  const envelope = apiBridge.createSignedEventEnvelope({
    eventType: DURABLE_EVENT_TYPES.WORK_ORDER_CREATED,
    roomId: 'room-canary',
    workOrderId: 'wo-canary',
    mode: 'canary',
    secret,
    nowMs,
    payload: {
      generationKey: '1:0',
      repo: 'cloga/web-agent-hub',
      orchestrationEngine: 'durable_v1',
    },
  });

  const started = [];
  const handler = createWorkOrderIngressHandler(
    {
      getClient: () => ({
        async getStatus() { return null; },
        async startNew(name, options) { started.push({ name, options }); },
      }),
    },
    { env: { HUB_DURABLE_BRIDGE_SECRET: secret }, nowProvider: () => nowMs },
  );

  const res = await handler(envelope, {});
  assert.equal(res.accepted, true);
  assert.equal(res.action, 'started');
  assert.equal(started.length, 1);
  assert.equal(started[0].options.input.orchestrationEngine, 'durable_v1');
  assert.equal(started[0].options.input.shadowMode, false);
});
