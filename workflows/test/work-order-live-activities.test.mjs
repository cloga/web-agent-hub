import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import {
  LIVE_ACTION_CALLBACK_PATH,
  LIVE_ACTIVITY_NAMES,
  createLiveActivityHandlers,
  createSignedLiveActionRequest,
} from '../src/activities/workOrderLiveActivities.js';
import { SHADOW_ACTIVITY_NAMES } from '../src/activities/workOrderShadowActivities.js';
import { DURABLE_EVENT_TYPES, WORK_ORDER_STATES } from '../src/lib/workOrderEnvelope.js';
import {
  registerWorkOrderLifecycleWorkflow,
  workOrderLifecycleOrchestrator,
} from '../src/orchestrators/workOrderLifecycle.js';

const require = createRequire(import.meta.url);
const apiActions = require('../../api/src/lib/durableWorkflowActions.js');

function runOrchestrator({
  input,
  startTimeIso = '2026-12-21T08:00:00.000Z',
  script = [],
  activityHandlers = {},
}) {
  let currentTimeMs = Date.parse(startTimeIso);
  const calls = [];
  let scriptIndex = 0;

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
        return { type: 'event', eventName, isCompleted: false, result: undefined };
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
      const handler = activityHandlers[yielded.name];
      if (!handler) {
        throw new Error(`Unexpected activity call: ${yielded.name}`);
      }
      step = gen.next(handler(yielded.arg, calls));
      continue;
    }
    if (yielded.type === 'timer') {
      currentTimeMs = yielded.fireAtMs;
      yielded.isCompleted = true;
      step = gen.next(undefined);
      continue;
    }
    if (yielded.type === 'any') {
      const nextStep = script[scriptIndex++];
      assert.ok(nextStep, `Test script exhausted at step ${scriptIndex - 1}`);
      if (nextStep.type === 'timer') {
        const timerTask = yielded.tasks.find((t) => t.type === 'timer');
        assert.ok(timerTask, 'Expected timer task in Task.any');
        currentTimeMs = timerTask.fireAtMs;
        timerTask.isCompleted = true;
        step = gen.next(timerTask);
        continue;
      }
      if (nextStep.advanceMs) {
        currentTimeMs += nextStep.advanceMs;
      }
      const eventTask = yielded.tasks.find((t) => t.type === 'event' && t.eventName === nextStep.eventName);
      assert.ok(eventTask, `Expected external event ${nextStep.eventName}`);
      eventTask.isCompleted = true;
      eventTask.result = nextStep.payload;
      step = gen.next(eventTask);
      continue;
    }
    throw new Error(`Unknown yielded value: ${JSON.stringify(yielded)}`);
  }

  return { result: step.value, calls };
}

test('shadowMode=false dispatches live production activities and counts side effects', () => {
  const { result, calls } = runOrchestrator({
    input: {
      roomId: 'room-live',
      workOrderId: 'wo-live-1',
      generationKey: 'g1',
      repo: 'cloga/web-agent-hub',
      shadowMode: false,
    },
    script: [
      {
        eventName: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
        advanceMs: 5_000,
        payload: {
          idempotencyKey: 'evt-receipt-1',
          prNumber: 777,
          headSha: 'a'.repeat(40),
          riskTier: 'L2',
          ciStatus: 'in_flight',
        },
      },
      { type: 'timer' }, // triggers CHECK_LIVE_CI_STATUS
      {
        eventName: DURABLE_EVENT_TYPES.CRITIC_VERDICT,
        advanceMs: 10_000,
        payload: {
          idempotencyKey: 'evt-critic-1',
          verdict: 'PASS',
          reviewedHeadSha: 'a'.repeat(40),
          riskTier: 'L2',
        },
      },
      {
        eventName: DURABLE_EVENT_TYPES.MERGE_RESULT,
        advanceMs: 10_000,
        payload: {
          idempotencyKey: 'evt-merge-1',
          status: 'merged',
          headSha: 'a'.repeat(40),
          mergeCommitSha: 'b'.repeat(40),
        },
      },
    ],
    activityHandlers: {
      [LIVE_ACTIVITY_NAMES.CHECK_LIVE_CI_STATUS]: (arg) => {
        assert.equal(arg.roomId, 'room-live');
        assert.equal(arg.workOrderId, 'wo-live-1');
        assert.equal(arg.prNumber, 777);
        return { shadowMode: false, sideEffectExecuted: false, status: 'passed', headSha: arg.headSha };
      },
      [LIVE_ACTIVITY_NAMES.EXECUTE_LIFECYCLE_ACTION]: (arg) => ({
        ok: true,
        shadowMode: false,
        sideEffectExecuted: true,
        action: arg.action,
      }),
      [LIVE_ACTIVITY_NAMES.VERIFY_LIVE_DEPLOY_PROOF]: (arg) => {
        assert.equal(arg.mergeCommitSha, 'b'.repeat(40));
        return { shadowMode: false, sideEffectExecuted: false, status: 'confirmed', deployCommitSha: 'b'.repeat(40) };
      },
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.shadowMode, false);
  assert.equal(result.enforcedShadowMode, false);
  assert.equal(result.finalState, WORK_ORDER_STATES.COMPLETED);
  assert.equal(result.sideEffectsDispatched, 3); // DispatchCriticTurn + DispatchZeroLlmMerge + EmitFollowupWake

  const activityCalls = calls.filter((c) => c.type === 'activity');
  assert.equal(
    activityCalls.some((c) => Object.values(SHADOW_ACTIVITY_NAMES).includes(c.name)),
    false,
    'live mode must never invoke shadow activities',
  );
  const liveActions = activityCalls
    .filter((c) => c.name === LIVE_ACTIVITY_NAMES.EXECUTE_LIFECYCLE_ACTION)
    .map((c) => c.arg.action);
  assert.deepEqual(liveActions, ['DispatchCriticTurn', 'DispatchZeroLlmMerge', 'EmitFollowupWake']);
});

test('shadowMode=false routes inconclusive probe, rework, merge reconcile, and blocked handoff to live activities', () => {
  const { result, calls } = runOrchestrator({
    input: {
      roomId: 'room-live',
      workOrderId: 'wo-live-2',
      generationKey: 'g2',
      repo: 'cloga/web-agent-hub',
      shadowMode: false,
      maxInconclusiveAttempts: 2,
      maxVerificationRejections: 1,
    },
    script: [
      { type: 'timer' }, // liveness deadline -> PROBE_LIVE_EVIDENCE -> confirmed_completed
      {
        eventName: DURABLE_EVENT_TYPES.CRITIC_VERDICT,
        advanceMs: 5_000,
        payload: {
          idempotencyKey: 'evt-critic-block',
          verdict: 'BLOCK',
          reviewedHeadSha: 'c'.repeat(40),
          riskTier: 'L2',
          findings: [{ severity: 'P1', summary: 'Fix bug' }],
        },
      },
      {
        eventName: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
        advanceMs: 5_000,
        payload: {
          idempotencyKey: 'evt-receipt-2',
          prNumber: 778,
          headSha: 'd'.repeat(40),
          riskTier: 'L2',
          ciStatus: 'passed',
        },
      },
      {
        eventName: DURABLE_EVENT_TYPES.CRITIC_VERDICT,
        advanceMs: 5_000,
        payload: {
          idempotencyKey: 'evt-critic-pass',
          verdict: 'PASS',
          reviewedHeadSha: 'd'.repeat(40),
          riskTier: 'L2',
        },
      },
      { type: 'timer' }, // merge lease timeout -> MERGE_RECONCILING -> READ_LIVE_GITHUB_MERGE
    ],
    activityHandlers: {
      [LIVE_ACTIVITY_NAMES.PROBE_LIVE_EVIDENCE]: () => ({
        shadowMode: false,
        sideEffectExecuted: false,
        outcome: 'confirmed_completed',
        receipt: { prNumber: 778, headSha: 'c'.repeat(40), riskTier: 'L2', ciStatus: 'passed' },
      }),
      [LIVE_ACTIVITY_NAMES.READ_LIVE_GITHUB_MERGE]: () => ({
        shadowMode: false,
        sideEffectExecuted: false,
        readOnly: true,
        merged: false,
      }),
      [LIVE_ACTIVITY_NAMES.EXECUTE_LIFECYCLE_ACTION]: (arg) => ({
        ok: true,
        shadowMode: false,
        sideEffectExecuted: true,
        action: arg.action,
      }),
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.shadowMode, false);
  assert.equal(result.blockedReason, 'merge_reconciliation_exhausted');
  assert.equal(result.mergeReconcileReads, 3);

  const liveActions = calls
    .filter((c) => c.type === 'activity' && c.name === LIVE_ACTIVITY_NAMES.EXECUTE_LIFECYCLE_ACTION)
    .map((c) => c.arg.action);
  assert.deepEqual(liveActions, [
    'DispatchCriticTurn',
    'DispatchReworkTurn',
    'DispatchCriticTurn',
    'DispatchZeroLlmMerge',
    'ProjectBlockedHandoff',
    'EmitFollowupWake',
  ]);
  assert.equal(result.sideEffectsDispatched, 6);
});

test('POST_MERGE_DEPLOY_PROOF polls while pending until confirmed and times out cleanly when window expires', () => {
  let deployChecks = 0;
  const confirmed = runOrchestrator({
    input: {
      roomId: 'room-dp',
      workOrderId: 'wo-dp-1',
      repo: 'cloga/web-agent-hub',
      shadowMode: false,
      deployProofWindowMs: 180_000,
      deployProofPollIntervalMs: 60_000,
    },
    script: [
      {
        eventName: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
        advanceMs: 1_000,
        payload: { idempotencyKey: 'r1', prNumber: 800, headSha: 'a'.repeat(40), riskTier: 'L2', ciStatus: 'passed' },
      },
      {
        eventName: DURABLE_EVENT_TYPES.CRITIC_VERDICT,
        advanceMs: 1_000,
        payload: { idempotencyKey: 'c1', verdict: 'PASS', reviewedHeadSha: 'a'.repeat(40), riskTier: 'L2' },
      },
      {
        eventName: DURABLE_EVENT_TYPES.MERGE_RESULT,
        advanceMs: 1_000,
        payload: { idempotencyKey: 'm1', status: 'merged', headSha: 'a'.repeat(40), mergeCommitSha: 'b'.repeat(40) },
      },
      { type: 'timer' }, // poll #2 after first pending
    ],
    activityHandlers: {
      [LIVE_ACTIVITY_NAMES.EXECUTE_LIFECYCLE_ACTION]: (arg) => ({ ok: true, sideEffectExecuted: true, action: arg.action }),
      [LIVE_ACTIVITY_NAMES.VERIFY_LIVE_DEPLOY_PROOF]: () => {
        deployChecks += 1;
        return deployChecks === 1
          ? { status: 'pending', deployCommitSha: null }
          : { status: 'confirmed', deployCommitSha: 'b'.repeat(40) };
      },
    },
  });
  assert.equal(confirmed.result.ok, true);
  assert.equal(confirmed.result.blockedReason, null);
  assert.equal(deployChecks, 2);

  let timeoutChecks = 0;
  const timedOut = runOrchestrator({
    input: {
      roomId: 'room-dp',
      workOrderId: 'wo-dp-2',
      repo: 'cloga/web-agent-hub',
      shadowMode: false,
      deployProofWindowMs: 120_000,
      deployProofPollIntervalMs: 60_000,
    },
    script: [
      {
        eventName: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
        advanceMs: 1_000,
        payload: { idempotencyKey: 'r2', prNumber: 801, headSha: 'a'.repeat(40), riskTier: 'L2', ciStatus: 'passed' },
      },
      {
        eventName: DURABLE_EVENT_TYPES.CRITIC_VERDICT,
        advanceMs: 1_000,
        payload: { idempotencyKey: 'c2', verdict: 'PASS', reviewedHeadSha: 'a'.repeat(40), riskTier: 'L2' },
      },
      {
        eventName: DURABLE_EVENT_TYPES.MERGE_RESULT,
        advanceMs: 1_000,
        payload: { idempotencyKey: 'm2', status: 'merged', headSha: 'a'.repeat(40), mergeCommitSha: 'b'.repeat(40) },
      },
      { type: 'timer' }, // +60s
      { type: 'timer' }, // +120s -> window exhausted
    ],
    activityHandlers: {
      [LIVE_ACTIVITY_NAMES.EXECUTE_LIFECYCLE_ACTION]: (arg) => ({ ok: true, sideEffectExecuted: true, action: arg.action }),
      [LIVE_ACTIVITY_NAMES.VERIFY_LIVE_DEPLOY_PROOF]: () => {
        timeoutChecks += 1;
        return { status: 'pending', deployCommitSha: null };
      },
    },
  });
  assert.equal(timedOut.result.ok, false);
  assert.equal(timedOut.result.blockedReason, 'deploy_proof_timeout');
  assert.equal(timeoutChecks, 3);
});

test('createLiveActivityHandlers signs requests verified by api/durableWorkflowActions and rejects missing config', async () => {
  const secret = 'cross-pkg-live-secret-v1';
  const nowMs = Date.parse('2026-12-21T10:00:00.000Z');
  const seenRequests = [];

  const handlers = createLiveActivityHandlers({
    env: {
      HUB_PUBLIC_URL: 'https://ai.cloga.cc/',
      HUB_DURABLE_BRIDGE_SECRET: secret,
    },
    nowProvider: () => nowMs,
    fetchImpl: async (url, init) => {
      seenRequests.push({ url, init });
      const parsed = JSON.parse(init.body);
      const verification = apiActions.verifySignedDurableAction(parsed, {
        secret,
        nowMs,
        headers: init.headers,
      });
      assert.equal(verification.valid, true, `Expected valid signature, got ${verification.reason}`);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          action: parsed.action,
          sideEffectExecuted: true,
          dispatched: true,
        }),
      };
    },
  });

  const out = await handlers.executeLifecycleActionActivity({
    action: 'DispatchZeroLlmMerge',
    instanceId: 'wo:room-9:wo-9',
    roomId: 'room-9',
    workOrderId: 'wo-9',
    idempotencyKey: 'wo:room-9:wo-9:g1:DispatchHostPrMerge:1',
    detail: { prNumber: 901, headSha: 'e'.repeat(40) },
  });

  assert.equal(out.shadowMode, false);
  assert.equal(out.sideEffectExecuted, true);
  assert.equal(out.dispatched, true);
  assert.equal(seenRequests.length, 1);
  assert.equal(seenRequests[0].url, `https://ai.cloga.cc${LIVE_ACTION_CALLBACK_PATH}`);

  // Missing HUB_PUBLIC_URL must fail explicitly
  const unconfigured = createLiveActivityHandlers({ env: { HUB_DURABLE_BRIDGE_SECRET: secret } });
  await assert.rejects(
    () => unconfigured.probeLiveEvidenceActivity({ roomId: 'r', workOrderId: 'w', idempotencyKey: 'k' }),
    /HUB_PUBLIC_URL is required/,
  );

  // Sanity check createSignedLiveActionRequest + registerWorkOrderLifecycleWorkflow registers both shadow & live
  const signed = createSignedLiveActionRequest({
    action: 'CheckCiStatus',
    roomId: 'room-9',
    workOrderId: 'wo-9',
    idempotencyKey: 'k1',
    secret,
    nowMs,
  });
  assert.equal(apiActions.verifySignedDurableAction(signed, { secret, nowMs }).valid, true);

  const registeredActivities = [];
  const fakeDf = {
    app: {
      orchestration() {},
      activity(name) {
        registeredActivities.push(name);
      },
    },
  };
  registerWorkOrderLifecycleWorkflow(fakeDf);
  for (const name of Object.values(SHADOW_ACTIVITY_NAMES)) {
    assert.ok(registeredActivities.includes(name), `Missing shadow activity ${name}`);
  }
  for (const name of Object.values(LIVE_ACTIVITY_NAMES)) {
    assert.ok(registeredActivities.includes(name), `Missing live activity ${name}`);
  }
});
