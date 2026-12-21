import {
  DURABLE_EVENT_TYPES,
  WORK_ORDER_STATES,
  buildActivityIdempotencyKey,
  buildWorkOrderInstanceId,
} from '../lib/workOrderEnvelope.js';
import {
  SHADOW_ACTIVITY_NAMES,
  registerWorkOrderShadowActivities,
} from '../activities/workOrderShadowActivities.js';

export const WORK_ORDER_LIFECYCLE_ORCHESTRATOR_NAME = 'workOrderLifecycleOrchestrator';

export const DEFAULT_LIVENESS_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_INCONCLUSIVE_WINDOW_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_INCONCLUSIVE_ATTEMPTS = 3;
export const DEFAULT_CI_WAIT_WINDOW_MS = 30 * 60 * 1000;
export const DEFAULT_CI_POLL_INTERVAL_MS = 2 * 60 * 1000;
export const DEFAULT_MAX_VERIFICATION_REJECTIONS = 3;
export const DEFAULT_MERGE_LEASE_TIMEOUT_MS = 120 * 1000;
export const DEFAULT_TIER1_SYNC_WINDOW_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_BRANCH_SYNC_ATTEMPTS = 1;
export const DEFAULT_MERGE_RECONCILE_DELAYS_MS = Object.freeze([60 * 1000, 120 * 1000, 240 * 1000]);
export const DEFAULT_MERGE_RECONCILE_WINDOW_MS = 15 * 60 * 1000;

function positiveIntOr(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

export function normalizeWorkOrderInput(rawInput) {
  const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const roomId = String(input.roomId || '').trim();
  const workOrderId = String(input.workOrderId || '').trim();
  const instanceId = buildWorkOrderInstanceId(roomId, workOrderId);

  return {
    roomId,
    workOrderId,
    instanceId,
    generationKey: String(input.generationKey || 'g0').trim() || 'g0',
    repo: String(input.repo || '').trim(),
    deliveryMode: String(input.deliveryMode || 'unified_premerge').trim() || 'unified_premerge',
    // Slice 1B strictly enforces read-only shadow mode regardless of caller input.
    shadowMode: true,
    requestedShadowMode: input.shadowMode !== false,
    livenessTimeoutMs: positiveIntOr(input.livenessTimeoutMs, DEFAULT_LIVENESS_TIMEOUT_MS),
    inconclusiveWindowMs: positiveIntOr(input.inconclusiveWindowMs, DEFAULT_INCONCLUSIVE_WINDOW_MS),
    maxInconclusiveAttempts: positiveIntOr(input.maxInconclusiveAttempts, DEFAULT_MAX_INCONCLUSIVE_ATTEMPTS),
    ciWaitWindowMs: positiveIntOr(input.ciWaitWindowMs, DEFAULT_CI_WAIT_WINDOW_MS),
    ciPollIntervalMs: positiveIntOr(input.ciPollIntervalMs, DEFAULT_CI_POLL_INTERVAL_MS),
    maxVerificationRejections: positiveIntOr(input.maxVerificationRejections, DEFAULT_MAX_VERIFICATION_REJECTIONS),
    mergeLeaseTimeoutMs: positiveIntOr(input.mergeLeaseTimeoutMs, DEFAULT_MERGE_LEASE_TIMEOUT_MS),
    tier1SyncWindowMs: positiveIntOr(input.tier1SyncWindowMs, DEFAULT_TIER1_SYNC_WINDOW_MS),
    maxBranchSyncAttempts: positiveIntOr(input.maxBranchSyncAttempts, DEFAULT_MAX_BRANCH_SYNC_ATTEMPTS),
    mergeReconcileWindowMs: positiveIntOr(input.mergeReconcileWindowMs, DEFAULT_MERGE_RECONCILE_WINDOW_MS),
    observedLegacyState: input.observedLegacyState || null,
  };
}

function nowIso(context) {
  return new Date(context.df.currentUtcDateTime.getTime()).toISOString();
}

function nowMs(context) {
  return context.df.currentUtcDateTime.getTime();
}

function cancelTaskSafely(task) {
  if (task && !task.isCompleted && typeof task.cancel === 'function') {
    task.cancel();
  }
}

function hasBlockingFindings(findings) {
  if (!Array.isArray(findings)) return false;
  return findings.some((item) => {
    const severity = String(typeof item === 'string' ? item : item?.severity || '').trim().toUpperCase();
    return severity === 'P0' || severity === 'P1';
  });
}

function evaluateVerifyPrecheck(receipt, defaultDeliveryMode) {
  const r = receipt && typeof receipt === 'object' ? receipt : {};
  const mode = String(r.deliveryMode || defaultDeliveryMode || 'unified_premerge').trim().toLowerCase();

  if (mode === 'read_only' || mode === 'review' || mode === 'deterministic_receipt_verified') {
    return { nextState: WORK_ORDER_STATES.FOLLOWUP_SIGNAL, reason: mode };
  }

  if (r.precheckFailed === true || !r.prNumber || !r.headSha) {
    return { nextState: WORK_ORDER_STATES.REWORK_LOOP, reason: 'precheck_failed' };
  }

  const ciStatus = String(r.ciStatus || 'in_flight').trim().toLowerCase();
  if (ciStatus === 'passed') {
    return { nextState: WORK_ORDER_STATES.CRITIC_REVIEW, reason: 'ci_passed' };
  }
  if (ciStatus === 'failed') {
    return { nextState: WORK_ORDER_STATES.REWORK_LOOP, reason: 'ci_failed' };
  }
  return { nextState: WORK_ORDER_STATES.AWAITING_CI, reason: 'ci_in_flight' };
}

function evaluateCriticVerdict(verdictEvent, defaultRiskTier) {
  const v = verdictEvent && typeof verdictEvent === 'object' ? verdictEvent : {};
  const verdict = String(v.verdict || '').trim().toUpperCase();
  const riskTier = String(v.riskTier || defaultRiskTier || '').trim().toUpperCase();

  if (verdict === 'BLOCK' || hasBlockingFindings(v.findings)) {
    return { nextState: WORK_ORDER_STATES.REWORK_LOOP, reason: 'critic_blocked' };
  }
  if (verdict === 'PASS') {
    if (riskTier === 'L3') {
      return { nextState: WORK_ORDER_STATES.L3_APPROVAL_GATE, reason: 'l3_requires_owner_approval' };
    }
    if (riskTier === 'L1' || riskTier === 'L2') {
      return { nextState: WORK_ORDER_STATES.ZERO_LLM_MERGE, reason: 'critic_passed_auto_merge_eligible' };
    }
    return { nextState: WORK_ORDER_STATES.BLOCKED_HANDOFF, reason: 'missing_risk_tier' };
  }
  return { nextState: WORK_ORDER_STATES.BLOCKED_HANDOFF, reason: 'critic_missing_or_ambiguous_verdict' };
}

export function* workOrderLifecycleOrchestrator(context) {
  const input = normalizeWorkOrderInput(context.df.getInput());
  const startedAtIso = nowIso(context);
  const seenEventKeys = new Set();
  const transitions = [];
  const durableShadowParity = [];

  let state = WORK_ORDER_STATES.DISPATCHED;
  let stepCounter = 0;
  let currentReceipt = null;
  let currentHeadSha = null;
  let currentPrNumber = null;
  let currentRiskTier = null;
  let currentMergeStateStatus = 'CLEAN';
  let mergeCommitSha = null;
  let blockedReason = null;
  let cancelReason = null;
  let urgentFollowup = false;

  let reworkAttempts = 0;
  let inconclusiveAttempts = 0;
  let inconclusiveWindowStartMs = null;
  let branchSyncAttempts = 0;
  let mergeReconcileReads = 0;
  let mergeDispatchIntents = 0;
  let staleDecisionsRejected = 0;
  let duplicateEventsIgnored = 0;

  function* recordIntent(fromState, toState, intent, { observedLegacyState = null, detail = null } = {}) {
    stepCounter += 1;
    const idempotencyKey = buildActivityIdempotencyKey({
      roomId: input.roomId,
      workOrderId: input.workOrderId,
      generationKey: input.generationKey,
      stage: intent,
      attempt: stepCounter,
    });
    const result = yield context.df.callActivity(SHADOW_ACTIVITY_NAMES.RECORD_SHADOW_INTENT, {
      instanceId: input.instanceId,
      fromState,
      toState,
      intent,
      idempotencyKey,
      observedLegacyState,
      timestampIso: nowIso(context),
      detail,
    });
    if (result?.durableShadowParity) {
      durableShadowParity.push(result.durableShadowParity);
    }
    if (fromState !== toState) {
      transitions.push({ from: fromState, to: toState, intent, at: nowIso(context) });
    }
    return result;
  }

  function isDuplicateEvent(event) {
    const key = String(event?.idempotencyKey || '').trim();
    if (!key) return false;
    if (seenEventKeys.has(key)) {
      duplicateEventsIgnored += 1;
      return true;
    }
    seenEventKeys.add(key);
    return false;
  }

  // Initial transition: Dispatched -> AwaitingExecution
  yield* recordIntent(WORK_ORDER_STATES.DISPATCHED, WORK_ORDER_STATES.AWAITING_EXECUTION, 'DispatchWorkerTurn', {
    observedLegacyState: input.observedLegacyState,
    detail: { deliveryMode: input.deliveryMode, repo: input.repo },
  });
  state = WORK_ORDER_STATES.AWAITING_EXECUTION;

  while (state !== WORK_ORDER_STATES.COMPLETED && state !== WORK_ORDER_STATES.CANCELLED) {
    if (state === WORK_ORDER_STATES.AWAITING_EXECUTION) {
      const livenessDeadlineMs = nowMs(context) + input.livenessTimeoutMs;

      while (state === WORK_ORDER_STATES.AWAITING_EXECUTION) {
        const remainingMs = livenessDeadlineMs - nowMs(context);
        if (remainingMs <= 0) {
          if (inconclusiveWindowStartMs === null) {
            inconclusiveWindowStartMs = nowMs(context);
          }
          yield* recordIntent(state, WORK_ORDER_STATES.EXECUTION_INCONCLUSIVE, 'LivenessDeadlineExpired', {
            detail: { livenessTimeoutMs: input.livenessTimeoutMs },
          });
          state = WORK_ORDER_STATES.EXECUTION_INCONCLUSIVE;
          break;
        }

        const deadline = new Date(livenessDeadlineMs);
        const receiptTask = context.df.waitForExternalEvent(DURABLE_EVENT_TYPES.EXECUTION_RECEIPT);
        const stopTask = context.df.waitForExternalEvent(DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE);
        const timerTask = context.df.createTimer(deadline);

        const winner = yield context.df.Task.any([receiptTask, stopTask, timerTask]);
        if (winner === stopTask) {
          cancelTaskSafely(timerTask);
          const stopEvent = stopTask.result || {};
          if (isDuplicateEvent(stopEvent)) continue;
          cancelReason = stopEvent.reason || 'stopped_or_superseded';
          yield* recordIntent(state, WORK_ORDER_STATES.CANCELLED, 'StopOrSupersede', {
            observedLegacyState: stopEvent.observedLegacyState,
            detail: { reason: cancelReason },
          });
          state = WORK_ORDER_STATES.CANCELLED;
          break;
        }

        if (winner === receiptTask) {
          cancelTaskSafely(timerTask);
          const receipt = receiptTask.result || {};
          if (isDuplicateEvent(receipt)) continue;
          currentReceipt = receipt;
          currentHeadSha = receipt.headSha || currentHeadSha;
          currentPrNumber = receipt.prNumber || currentPrNumber;
          currentRiskTier = receipt.riskTier || currentRiskTier;
          currentMergeStateStatus = String(receipt.mergeStateStatus || currentMergeStateStatus || 'CLEAN').toUpperCase();
          yield* recordIntent(state, WORK_ORDER_STATES.VERIFY_PRECHECK, 'ExecutionReceiptReceived', {
            observedLegacyState: receipt.observedLegacyState,
            detail: { prNumber: currentPrNumber, headSha: currentHeadSha },
          });
          state = WORK_ORDER_STATES.VERIFY_PRECHECK;
          break;
        }

        // Liveness deadline fired
        if (inconclusiveWindowStartMs === null) {
          inconclusiveWindowStartMs = nowMs(context);
        }
        yield* recordIntent(state, WORK_ORDER_STATES.EXECUTION_INCONCLUSIVE, 'LivenessDeadlineExpired', {
          detail: { livenessTimeoutMs: input.livenessTimeoutMs },
        });
        state = WORK_ORDER_STATES.EXECUTION_INCONCLUSIVE;
      }
      continue;
    }

    if (state === WORK_ORDER_STATES.EXECUTION_INCONCLUSIVE) {
      inconclusiveAttempts += 1;
      const probeKey = buildActivityIdempotencyKey({
        roomId: input.roomId,
        workOrderId: input.workOrderId,
        generationKey: input.generationKey,
        stage: 'ProbeEvidence',
        attempt: inconclusiveAttempts,
      });
      const probe = yield context.df.callActivity(SHADOW_ACTIVITY_NAMES.PROBE_SHADOW_EVIDENCE, {
        instanceId: input.instanceId,
        idempotencyKey: probeKey,
        attempt: inconclusiveAttempts,
      });

      if (probe?.outcome === 'confirmed_completed') {
        currentReceipt = probe.receipt || currentReceipt || {};
        currentHeadSha = currentReceipt.headSha || currentHeadSha;
        currentPrNumber = currentReceipt.prNumber || currentPrNumber;
        currentRiskTier = currentReceipt.riskTier || currentRiskTier;
        yield* recordIntent(state, WORK_ORDER_STATES.VERIFY_PRECHECK, 'ProbeEvidenceConfirmed', {
          observedLegacyState: probe.observedLegacyState,
          detail: { attempt: inconclusiveAttempts },
        });
        state = WORK_ORDER_STATES.VERIFY_PRECHECK;
        continue;
      }

      const elapsedMs = inconclusiveWindowStartMs !== null ? nowMs(context) - inconclusiveWindowStartMs : 0;
      if (
        probe?.outcome === 'not_executed'
        && inconclusiveAttempts < input.maxInconclusiveAttempts
        && elapsedMs < input.inconclusiveWindowMs
      ) {
        yield* recordIntent(state, WORK_ORDER_STATES.AWAITING_EXECUTION, 'SafeCompensation', {
          observedLegacyState: probe.observedLegacyState,
          detail: { attempt: inconclusiveAttempts },
        });
        state = WORK_ORDER_STATES.AWAITING_EXECUTION;
        continue;
      }

      blockedReason = 'inconclusive_execution_exhausted';
      yield* recordIntent(state, WORK_ORDER_STATES.BLOCKED_HANDOFF, 'InconclusiveExhausted', {
        observedLegacyState: probe?.observedLegacyState,
        detail: { attempts: inconclusiveAttempts, elapsedMs },
      });
      state = WORK_ORDER_STATES.BLOCKED_HANDOFF;
      continue;
    }

    if (state === WORK_ORDER_STATES.VERIFY_PRECHECK) {
      const precheck = evaluateVerifyPrecheck(currentReceipt, input.deliveryMode);
      yield* recordIntent(state, precheck.nextState, 'VerifyPrecheckEvaluated', {
        observedLegacyState: currentReceipt?.observedLegacyPrecheckState,
        detail: { reason: precheck.reason, prNumber: currentPrNumber, headSha: currentHeadSha },
      });
      state = precheck.nextState;
      continue;
    }

    if (state === WORK_ORDER_STATES.AWAITING_CI) {
      const ciStartMs = nowMs(context);
      let ciPollAttempt = 0;

      while (state === WORK_ORDER_STATES.AWAITING_CI) {
        const elapsedMs = nowMs(context) - ciStartMs;
        const remainingMs = input.ciWaitWindowMs - elapsedMs;
        if (remainingMs <= 0) {
          yield* recordIntent(state, WORK_ORDER_STATES.REWORK_LOOP, 'CiWaitWindowExpired', {
            detail: { elapsedMs },
          });
          state = WORK_ORDER_STATES.REWORK_LOOP;
          break;
        }

        const nextPollDelay = Math.min(input.ciPollIntervalMs, remainingMs);
        const ciEventTask = context.df.waitForExternalEvent(DURABLE_EVENT_TYPES.CI_STATUS_UPDATED);
        const stopTask = context.df.waitForExternalEvent(DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE);
        const timerTask = context.df.createTimer(new Date(nowMs(context) + nextPollDelay));

        const winner = yield context.df.Task.any([ciEventTask, stopTask, timerTask]);
        if (winner === stopTask) {
          cancelTaskSafely(timerTask);
          const stopEvent = stopTask.result || {};
          if (isDuplicateEvent(stopEvent)) continue;
          cancelReason = stopEvent.reason || 'stopped_or_superseded';
          yield* recordIntent(state, WORK_ORDER_STATES.CANCELLED, 'StopOrSupersede', {
            observedLegacyState: stopEvent.observedLegacyState,
            detail: { reason: cancelReason },
          });
          state = WORK_ORDER_STATES.CANCELLED;
          break;
        }

        let ciStatus;
        let observedLegacyState = null;
        if (winner === ciEventTask) {
          cancelTaskSafely(timerTask);
          const event = ciEventTask.result || {};
          if (isDuplicateEvent(event)) continue;
          if (event.headSha && currentHeadSha && event.headSha !== currentHeadSha) {
            yield* recordIntent(state, state, 'StaleCiEventIgnored', {
              detail: { eventHeadSha: event.headSha, currentHeadSha },
            });
            continue;
          }
          ciStatus = String(event.status || 'in_flight').trim().toLowerCase();
          observedLegacyState = event.observedLegacyState || null;
        } else {
          ciPollAttempt += 1;
          const pollResult = yield context.df.callActivity(SHADOW_ACTIVITY_NAMES.CHECK_SHADOW_CI_STATUS, {
            instanceId: input.instanceId,
            prNumber: currentPrNumber,
            headSha: currentHeadSha,
            attempt: ciPollAttempt,
            idempotencyKey: buildActivityIdempotencyKey({
              roomId: input.roomId,
              workOrderId: input.workOrderId,
              generationKey: input.generationKey,
              stage: 'CheckCiStatus',
              attempt: ciPollAttempt,
            }),
          });
          ciStatus = String(pollResult?.status || 'in_flight').trim().toLowerCase();
          observedLegacyState = pollResult?.observedLegacyState || null;
        }

        if (ciStatus === 'passed') {
          yield* recordIntent(state, WORK_ORDER_STATES.CRITIC_REVIEW, 'CiPassed', {
            observedLegacyState,
            detail: { headSha: currentHeadSha },
          });
          state = WORK_ORDER_STATES.CRITIC_REVIEW;
        } else if (ciStatus === 'failed') {
          yield* recordIntent(state, WORK_ORDER_STATES.REWORK_LOOP, 'CiFailed', {
            observedLegacyState,
            detail: { headSha: currentHeadSha },
          });
          state = WORK_ORDER_STATES.REWORK_LOOP;
        }
      }
      continue;
    }

    if (state === WORK_ORDER_STATES.CRITIC_REVIEW) {
      yield* recordIntent(state, state, 'DispatchCriticTurn', {
        detail: { prNumber: currentPrNumber, headSha: currentHeadSha, riskTier: currentRiskTier },
      });

      while (state === WORK_ORDER_STATES.CRITIC_REVIEW) {
        const verdictTask = context.df.waitForExternalEvent(DURABLE_EVENT_TYPES.CRITIC_VERDICT);
        const stopTask = context.df.waitForExternalEvent(DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE);
        const winner = yield context.df.Task.any([verdictTask, stopTask]);

        if (winner === stopTask) {
          const stopEvent = stopTask.result || {};
          if (isDuplicateEvent(stopEvent)) continue;
          cancelReason = stopEvent.reason || 'stopped_or_superseded';
          yield* recordIntent(state, WORK_ORDER_STATES.CANCELLED, 'StopOrSupersede', {
            observedLegacyState: stopEvent.observedLegacyState,
            detail: { reason: cancelReason },
          });
          state = WORK_ORDER_STATES.CANCELLED;
          break;
        }

        const verdictEvent = verdictTask.result || {};
        if (isDuplicateEvent(verdictEvent)) continue;
        if (verdictEvent.reviewedHeadSha && currentHeadSha && verdictEvent.reviewedHeadSha !== currentHeadSha) {
          staleDecisionsRejected += 1;
          yield* recordIntent(state, state, 'StaleCriticVerdictIgnored', {
            detail: { reviewedHeadSha: verdictEvent.reviewedHeadSha, currentHeadSha },
          });
          continue;
        }

        if (verdictEvent.riskTier) {
          currentRiskTier = String(verdictEvent.riskTier).trim().toUpperCase();
        }
        if (verdictEvent.mergeStateStatus) {
          currentMergeStateStatus = String(verdictEvent.mergeStateStatus).trim().toUpperCase();
        }

        const decision = evaluateCriticVerdict(verdictEvent, currentRiskTier);
        if (decision.nextState === WORK_ORDER_STATES.BLOCKED_HANDOFF) {
          blockedReason = decision.reason;
        }
        yield* recordIntent(state, decision.nextState, 'CriticVerdictEvaluated', {
          observedLegacyState: verdictEvent.observedLegacyState,
          detail: { verdict: verdictEvent.verdict, riskTier: currentRiskTier, reason: decision.reason },
        });
        state = decision.nextState;
      }
      continue;
    }

    if (state === WORK_ORDER_STATES.REWORK_LOOP) {
      if (reworkAttempts < input.maxVerificationRejections) {
        reworkAttempts += 1;
        yield* recordIntent(state, WORK_ORDER_STATES.AWAITING_EXECUTION, 'DispatchReworkTurn', {
          detail: { reworkAttempt: reworkAttempts, maxVerificationRejections: input.maxVerificationRejections },
        });
        state = WORK_ORDER_STATES.AWAITING_EXECUTION;
      } else {
        blockedReason = 'max_verification_rejections_reached';
        yield* recordIntent(state, WORK_ORDER_STATES.BLOCKED_HANDOFF, 'ReworkLimitExhausted', {
          detail: { reworkAttempts, maxVerificationRejections: input.maxVerificationRejections },
        });
        state = WORK_ORDER_STATES.BLOCKED_HANDOFF;
      }
      continue;
    }

    if (state === WORK_ORDER_STATES.L3_APPROVAL_GATE) {
      yield* recordIntent(state, state, 'AwaitL3Approval', {
        detail: { requiredHeadSha: currentHeadSha, riskTier: currentRiskTier },
      });

      while (state === WORK_ORDER_STATES.L3_APPROVAL_GATE) {
        const decisionTask = context.df.waitForExternalEvent(DURABLE_EVENT_TYPES.HUMAN_DECISION);
        const stopTask = context.df.waitForExternalEvent(DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE);
        const winner = yield context.df.Task.any([decisionTask, stopTask]);

        if (winner === stopTask) {
          const stopEvent = stopTask.result || {};
          if (isDuplicateEvent(stopEvent)) continue;
          cancelReason = stopEvent.reason || 'stopped_or_superseded';
          yield* recordIntent(state, WORK_ORDER_STATES.CANCELLED, 'StopOrSupersede', {
            observedLegacyState: stopEvent.observedLegacyState,
            detail: { reason: cancelReason },
          });
          state = WORK_ORDER_STATES.CANCELLED;
          break;
        }

        const decision = decisionTask.result || {};
        if (isDuplicateEvent(decision)) continue;
        const action = String(decision.action || '').trim().toLowerCase();

        if (action === 'approve') {
          const approvedSha = String(decision.approvedHeadSha || '').trim();
          if (!approvedSha || approvedSha !== currentHeadSha) {
            staleDecisionsRejected += 1;
            yield* recordIntent(state, state, 'StaleShaL3ApprovalRejected', {
              detail: { approvedHeadSha: approvedSha || null, currentHeadSha },
            });
            continue;
          }
          yield* recordIntent(state, WORK_ORDER_STATES.ZERO_LLM_MERGE, 'L3ApprovedExactSha', {
            observedLegacyState: decision.observedLegacyState,
            detail: { approvedHeadSha: approvedSha },
          });
          state = WORK_ORDER_STATES.ZERO_LLM_MERGE;
          break;
        }

        if (action === 'request_changes') {
          yield* recordIntent(state, WORK_ORDER_STATES.REWORK_LOOP, 'L3RequestedChanges', {
            observedLegacyState: decision.observedLegacyState,
          });
          state = WORK_ORDER_STATES.REWORK_LOOP;
          break;
        }

        if (action === 'reject' || action === 'stop') {
          cancelReason = decision.reason || `human_${action}`;
          yield* recordIntent(state, WORK_ORDER_STATES.CANCELLED, 'L3Rejected', {
            observedLegacyState: decision.observedLegacyState,
            detail: { action },
          });
          state = WORK_ORDER_STATES.CANCELLED;
          break;
        }
      }
      continue;
    }

    if (state === WORK_ORDER_STATES.ZERO_LLM_MERGE) {
      if (currentMergeStateStatus === 'BEHIND') {
        if (currentRiskTier === 'L3') {
          blockedReason = 'l3_behind_requires_reapproval';
          yield* recordIntent(state, WORK_ORDER_STATES.BLOCKED_HANDOFF, 'L3BehindBranchSyncBlocked', {
            detail: { headSha: currentHeadSha, riskTier: currentRiskTier },
          });
          state = WORK_ORDER_STATES.BLOCKED_HANDOFF;
          continue;
        }
        if (branchSyncAttempts < input.maxBranchSyncAttempts) {
          yield* recordIntent(state, WORK_ORDER_STATES.TIER1_BRANCH_SYNC, 'Tier1BranchSyncRequired', {
            detail: { branchSyncAttempts, maxBranchSyncAttempts: input.maxBranchSyncAttempts },
          });
          state = WORK_ORDER_STATES.TIER1_BRANCH_SYNC;
          continue;
        }
      }

      mergeDispatchIntents += 1;
      yield* recordIntent(state, state, 'DispatchHostPrMerge', {
        detail: { prNumber: currentPrNumber, headSha: currentHeadSha, attempt: mergeDispatchIntents },
      });

      const mergeDeadlineMs = nowMs(context) + input.mergeLeaseTimeoutMs;

      while (state === WORK_ORDER_STATES.ZERO_LLM_MERGE) {
        const remainingMs = mergeDeadlineMs - nowMs(context);
        if (remainingMs <= 0) {
          yield* recordIntent(state, WORK_ORDER_STATES.MERGE_RECONCILING, 'MergeLeaseTimeoutReconcile', {
            detail: { mergeLeaseTimeoutMs: input.mergeLeaseTimeoutMs },
          });
          state = WORK_ORDER_STATES.MERGE_RECONCILING;
          break;
        }

        const mergeDeadline = new Date(mergeDeadlineMs);
        const mergeTask = context.df.waitForExternalEvent(DURABLE_EVENT_TYPES.MERGE_RESULT);
        const stopTask = context.df.waitForExternalEvent(DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE);
        const timerTask = context.df.createTimer(mergeDeadline);

        const winner = yield context.df.Task.any([mergeTask, stopTask, timerTask]);
        if (winner === stopTask) {
          cancelTaskSafely(timerTask);
          const stopEvent = stopTask.result || {};
          if (isDuplicateEvent(stopEvent)) continue;
          cancelReason = stopEvent.reason || 'stopped_or_superseded';
          yield* recordIntent(state, WORK_ORDER_STATES.CANCELLED, 'StopOrSupersede', {
            observedLegacyState: stopEvent.observedLegacyState,
            detail: { reason: cancelReason },
          });
          state = WORK_ORDER_STATES.CANCELLED;
          break;
        }

        if (winner === mergeTask) {
          cancelTaskSafely(timerTask);
          const mergeEvent = mergeTask.result || {};
          if (isDuplicateEvent(mergeEvent)) continue;
          if (mergeEvent.headSha && currentHeadSha && mergeEvent.headSha !== currentHeadSha) {
            staleDecisionsRejected += 1;
            yield* recordIntent(state, state, 'StaleMergeResultIgnored', {
              detail: { eventHeadSha: mergeEvent.headSha, currentHeadSha },
            });
            continue;
          }
          const status = String(mergeEvent.status || '').trim().toLowerCase();
          if (status === 'merged' && mergeEvent.mergeCommitSha) {
            mergeCommitSha = String(mergeEvent.mergeCommitSha).trim();
            yield* recordIntent(state, WORK_ORDER_STATES.POST_MERGE_DEPLOY_PROOF, 'MergeConfirmed', {
              observedLegacyState: mergeEvent.observedLegacyState,
              detail: { mergeCommitSha },
            });
            state = WORK_ORDER_STATES.POST_MERGE_DEPLOY_PROOF;
            break;
          }
          if (status === 'unconfirmed') {
            yield* recordIntent(state, WORK_ORDER_STATES.MERGE_RECONCILING, 'MergeUnconfirmedReconcile', {
              observedLegacyState: mergeEvent.observedLegacyState,
              detail: { headSha: currentHeadSha },
            });
            state = WORK_ORDER_STATES.MERGE_RECONCILING;
            break;
          }
          blockedReason = mergeEvent.reason || `merge_${status || 'failed'}`;
          yield* recordIntent(state, WORK_ORDER_STATES.BLOCKED_HANDOFF, 'MergeFailed', {
            observedLegacyState: mergeEvent.observedLegacyState,
            detail: { status, reason: blockedReason },
          });
          state = WORK_ORDER_STATES.BLOCKED_HANDOFF;
          break;
        }

        // 120s merge lease timeout -> never re-merge; transition to MergeReconciling.
        yield* recordIntent(state, WORK_ORDER_STATES.MERGE_RECONCILING, 'MergeLeaseTimeoutReconcile', {
          detail: { mergeLeaseTimeoutMs: input.mergeLeaseTimeoutMs },
        });
        state = WORK_ORDER_STATES.MERGE_RECONCILING;
      }
      continue;
    }

    if (state === WORK_ORDER_STATES.TIER1_BRANCH_SYNC) {
      branchSyncAttempts += 1;
      const syncStartMs = nowMs(context);
      let syncPollAttempt = 0;

      while (state === WORK_ORDER_STATES.TIER1_BRANCH_SYNC) {
        const elapsedMs = nowMs(context) - syncStartMs;
        const remainingMs = input.tier1SyncWindowMs - elapsedMs;
        if (remainingMs <= 0) {
          blockedReason = 'tier1_branch_sync_timeout';
          yield* recordIntent(state, WORK_ORDER_STATES.BLOCKED_HANDOFF, 'Tier1SyncExpired', {
            detail: { elapsedMs },
          });
          state = WORK_ORDER_STATES.BLOCKED_HANDOFF;
          break;
        }

        const nextDelay = Math.min(input.ciPollIntervalMs, remainingMs);
        const ciEventTask = context.df.waitForExternalEvent(DURABLE_EVENT_TYPES.CI_STATUS_UPDATED);
        const stopTask = context.df.waitForExternalEvent(DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE);
        const timerTask = context.df.createTimer(new Date(nowMs(context) + nextDelay));

        const winner = yield context.df.Task.any([ciEventTask, stopTask, timerTask]);
        if (winner === stopTask) {
          cancelTaskSafely(timerTask);
          const stopEvent = stopTask.result || {};
          if (isDuplicateEvent(stopEvent)) continue;
          cancelReason = stopEvent.reason || 'stopped_or_superseded';
          yield* recordIntent(state, WORK_ORDER_STATES.CANCELLED, 'StopOrSupersede', {
            observedLegacyState: stopEvent.observedLegacyState,
            detail: { reason: cancelReason },
          });
          state = WORK_ORDER_STATES.CANCELLED;
          break;
        }

        let syncStatus;
        let updatedSha = null;
        if (winner === ciEventTask) {
          cancelTaskSafely(timerTask);
          const event = ciEventTask.result || {};
          if (isDuplicateEvent(event)) continue;
          syncStatus = String(event.status || 'in_flight').trim().toLowerCase();
          updatedSha = event.headSha || null;
        } else {
          syncPollAttempt += 1;
          const poll = yield context.df.callActivity(SHADOW_ACTIVITY_NAMES.CHECK_SHADOW_CI_STATUS, {
            instanceId: input.instanceId,
            prNumber: currentPrNumber,
            headSha: currentHeadSha,
            stage: 'tier1_sync',
            attempt: syncPollAttempt,
            idempotencyKey: buildActivityIdempotencyKey({
              roomId: input.roomId,
              workOrderId: input.workOrderId,
              generationKey: input.generationKey,
              stage: 'CheckTier1Sync',
              attempt: syncPollAttempt,
            }),
          });
          syncStatus = String(poll?.status || 'in_flight').trim().toLowerCase();
          updatedSha = poll?.headSha || null;
        }

        if (syncStatus === 'sync_ready' || syncStatus === 'passed') {
          currentMergeStateStatus = 'CLEAN';
          if (updatedSha) currentHeadSha = updatedSha;
          yield* recordIntent(state, WORK_ORDER_STATES.ZERO_LLM_MERGE, 'Tier1SyncReady', {
            detail: { headSha: currentHeadSha },
          });
          state = WORK_ORDER_STATES.ZERO_LLM_MERGE;
        } else if (syncStatus === 'conflict' || syncStatus === 'failed') {
          blockedReason = `tier1_branch_sync_${syncStatus}`;
          yield* recordIntent(state, WORK_ORDER_STATES.BLOCKED_HANDOFF, 'Tier1SyncFailed', {
            detail: { syncStatus },
          });
          state = WORK_ORDER_STATES.BLOCKED_HANDOFF;
        }
      }
      continue;
    }

    if (state === WORK_ORDER_STATES.MERGE_RECONCILING) {
      // Bounded read-only GitHub PR checks (<= 3 reads over 15m, never re-merge).
      const reconcileStartMs = nowMs(context);
      let confirmed = false;

      for (const delayMs of DEFAULT_MERGE_RECONCILE_DELAYS_MS) {
        if (nowMs(context) - reconcileStartMs + delayMs > input.mergeReconcileWindowMs) {
          break;
        }
        yield context.df.createTimer(new Date(nowMs(context) + delayMs));
        mergeReconcileReads += 1;
        const readResult = yield context.df.callActivity(SHADOW_ACTIVITY_NAMES.READ_SHADOW_GITHUB_MERGE, {
          instanceId: input.instanceId,
          prNumber: currentPrNumber,
          headSha: currentHeadSha,
          attempt: mergeReconcileReads,
          idempotencyKey: buildActivityIdempotencyKey({
            roomId: input.roomId,
            workOrderId: input.workOrderId,
            generationKey: input.generationKey,
            stage: 'ReadGitHubMerge',
            attempt: mergeReconcileReads,
          }),
        });
        if (readResult?.merged) {
          mergeCommitSha = readResult.mergeCommitSha || mergeCommitSha;
          confirmed = true;
          yield* recordIntent(state, WORK_ORDER_STATES.POST_MERGE_DEPLOY_PROOF, 'MergeReconciledConfirmed', {
            observedLegacyState: readResult.observedLegacyState,
            detail: { mergeCommitSha, reads: mergeReconcileReads },
          });
          state = WORK_ORDER_STATES.POST_MERGE_DEPLOY_PROOF;
          break;
        }
      }

      if (!confirmed) {
        blockedReason = 'merge_reconciliation_exhausted';
        yield* recordIntent(state, WORK_ORDER_STATES.BLOCKED_HANDOFF, 'MergeReconcileExhausted', {
          detail: { reads: mergeReconcileReads },
        });
        state = WORK_ORDER_STATES.BLOCKED_HANDOFF;
      }
      continue;
    }

    if (state === WORK_ORDER_STATES.POST_MERGE_DEPLOY_PROOF) {
      const deployProof = yield context.df.callActivity(SHADOW_ACTIVITY_NAMES.VERIFY_SHADOW_DEPLOY_PROOF, {
        instanceId: input.instanceId,
        repo: input.repo,
        mergeCommitSha,
        idempotencyKey: buildActivityIdempotencyKey({
          roomId: input.roomId,
          workOrderId: input.workOrderId,
          generationKey: input.generationKey,
          stage: 'VerifyDeployProof',
          attempt: 1,
        }),
      });
      const proofStatus = String(deployProof?.status || 'not_applicable').trim().toLowerCase();
      if (proofStatus === 'confirmed' || proofStatus === 'not_applicable') {
        yield* recordIntent(state, WORK_ORDER_STATES.FOLLOWUP_SIGNAL, 'DeployProofSatisfied', {
          observedLegacyState: deployProof?.observedLegacyState,
          detail: { proofStatus, deployCommitSha: deployProof?.deployCommitSha || null },
        });
        state = WORK_ORDER_STATES.FOLLOWUP_SIGNAL;
      } else {
        blockedReason = `deploy_proof_${proofStatus}`;
        yield* recordIntent(state, WORK_ORDER_STATES.BLOCKED_HANDOFF, 'DeployProofFailed', {
          observedLegacyState: deployProof?.observedLegacyState,
          detail: { proofStatus },
        });
        state = WORK_ORDER_STATES.BLOCKED_HANDOFF;
      }
      continue;
    }

    if (state === WORK_ORDER_STATES.BLOCKED_HANDOFF) {
      urgentFollowup = true;
      yield* recordIntent(state, WORK_ORDER_STATES.FOLLOWUP_SIGNAL, 'BlockedHandoffUrgentWake', {
        detail: { blockedReason },
      });
      state = WORK_ORDER_STATES.FOLLOWUP_SIGNAL;
      continue;
    }

    if (state === WORK_ORDER_STATES.FOLLOWUP_SIGNAL) {
      yield* recordIntent(state, WORK_ORDER_STATES.COMPLETED, 'SignalFollowupBucket', {
        detail: { urgent: urgentFollowup, blockedReason, mergeCommitSha },
      });
      state = WORK_ORDER_STATES.COMPLETED;
    }
  }

  return {
    ok: state === WORK_ORDER_STATES.COMPLETED && !blockedReason,
    orchestrator: WORK_ORDER_LIFECYCLE_ORCHESTRATOR_NAME,
    instanceId: input.instanceId,
    shadowMode: true,
    enforcedShadowMode: true,
    sideEffectsDispatched: 0,
    finalState: state,
    blockedReason,
    cancelReason,
    headSha: currentHeadSha,
    mergeCommitSha,
    reworkAttempts,
    inconclusiveAttempts,
    branchSyncAttempts,
    mergeReconcileReads,
    mergeDispatchIntents,
    staleDecisionsRejected,
    duplicateEventsIgnored,
    transitions,
    durableShadowParity,
    startedAt: startedAtIso,
    completedAt: nowIso(context),
  };
}

export function registerWorkOrderLifecycleWorkflow(df) {
  df.app.orchestration(WORK_ORDER_LIFECYCLE_ORCHESTRATOR_NAME, workOrderLifecycleOrchestrator);
  registerWorkOrderShadowActivities(df);
}
