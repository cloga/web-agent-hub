'use strict';

const { isDeepStrictEqual } = require('node:util');
const { redact } = require('../anomalyInbox');
const { hasHumanBoundary } = require('../humanBoundaryGate');
const { roomSweepSignal, withRoomSweepDeadline } = require('../roomSweepDeadline');
const { hasPendingVerificationBaseRetry, isVerificationBaseRetryDue } = require('../workOrderSerialVerification');
const {
  WORK_ORDER_SWEEP_STATES,
  INCONCLUSIVE_STATUSES,
  TERMINAL_SLA_RECOVERY_STATUSES,
  parseTimeMs,
  isoAt,
  sha256Hex,
  isClosedForSweep,
  extractWorkOrderPriority,
  isHighPriorityWorkOrder,
  classifyWorkOrderSweepState,
  workOrderGeneration,
  currentSlaRecovery,
  isSlaBreached,
  detectHostDisconnectUncertain,
  detectMissingCallbackUncertain,
  isInconclusiveDue,
  isHandoffReadInconclusive,
  classifyDueWorkOrder,
  compareDueCandidates,
} = require('./classify');
const {
  DEFAULT_INCONCLUSIVE_WINDOW_MS,
  DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS,
  MAX_CHECKED_SOURCES,
  MAX_REJECTED_RECEIPTS,
  resolveWorkOrderOwner,
  buildCompletionSettlementPatch,
  enterInconclusiveState,
  probeWorkOrderEvidence,
} = require('./evidenceProbe');

const DUE_SWEEP_PAGE_SIZE = 32;
const DEFAULT_RESERVED_DUE_CAPACITY = 8;
const DEFAULT_MAX_DUE_PER_TICK = 16;
const DEFAULT_REGULAR_ACTIVE_BUDGET = 32;
const DEFAULT_MAX_DISCOVERY_PAGES = 64;
const DEFAULT_MAX_TRACKED_DUE_IDS = 64;

const DEFAULT_INCONCLUSIVE_BACKOFF_BASE_MS = 60 * 1000;
const DEFAULT_EVIDENCE_READ_TIMEOUT_MS = 1500;

const DEFAULT_SLA_RECOVERY_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_SLA_RECOVERY_BUDGET = 2;

async function reconcileInconclusiveWorkOrder({
  store,
  room,
  order,
  hostMap,
  isHostOnline,
  evidenceReaders = {},
  nowMs = Date.now(),
  windowMs = DEFAULT_INCONCLUSIVE_WINDOW_MS,
  maxAttempts = DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS,
  backoffBaseMs = DEFAULT_INCONCLUSIVE_BACKOFF_BASE_MS,
  authorizeOwner = null,
}) {
  if (!store || !order || isClosedForSweep(order) || (order.orchestrationEngine === 'durable_v1' && order.durableShadowMode !== true)) {
    return { workOrder: order, changed: false, verdict: 'closed' };
  }
  const gen = workOrderGeneration(order);
  const at = isoAt(nowMs);
  const owner = await resolveWorkOrderOwner(store, room, order, authorizeOwner);
  const ownerSessionId = owner.ownerSessionId || order.dispatchedBySuperMasterSessionId || order.roomId || '';
  const ownerMemberId = owner.ownerMemberId || room?.memberId || '';

  // Ensure an active Inconclusive record exists before reserving a bounded read.
  let current = order;
  if (!current.inconclusiveState || current.inconclusiveState.generationKey !== gen.key) {
    const disconnect = detectHostDisconnectUncertain(current, hostMap, isHostOnline, nowMs, room);
    const missingCb = detectMissingCallbackUncertain(current, nowMs);
    const initialReason = disconnect
      ? 'host_disconnected'
      : (missingCb ? 'missing_terminal_callback' : 'evidence_incomplete');
    const initialGaps = disconnect
      ? ['dispatch_receipt', 'host_execution_status']
      : ['terminal_callback', 'dispatch_receipt', 'host_execution_status'];
    const entered = await enterInconclusiveState({
      store,
      room,
      order: current,
      reason: initialReason,
      evidenceGaps: initialGaps,
      adapterType: disconnect?.adapterType || '',
      nowMs,
      windowMs,
      maxAttempts,
      authorizeOwner,
    });
    current = entered.workOrder;
  }

  const inc = current.inconclusiveState;
  if (!inc || inc.status !== INCONCLUSIVE_STATUSES.INCONCLUSIVE) {
    return { workOrder: current, changed: false, verdict: inc?.disposition || inc?.status || 'none' };
  }
  if (!isInconclusiveDue(current, nowMs)) {
    return { workOrder: current, changed: false, verdict: 'deferred_until_next_check' };
  }

  // Reserve the bounded read atomically before performing external/storage reads.
  const claim = await store.mutateWorkOrder(current.roomId, current.workOrderId, (latest) => {
    if (isClosedForSweep(latest)) return { abort: true };
    if (workOrderGeneration(latest).key !== gen.key) return { abort: true };
    if (!isDeepStrictEqual(latest.inconclusiveState, inc)) return { abort: true };
    const prior = latest.inconclusiveState;
    if (!prior || prior.status !== INCONCLUSIVE_STATUSES.INCONCLUSIVE) return { abort: true };
    const deadlineMs = parseTimeMs(prior.deadlineAt);
    const priorMax = Math.max(1, Number(prior.maxAttempts || maxAttempts));
    const priorAttempts = Number(prior.attempts || 0);
    if (priorAttempts >= priorMax || (Number.isFinite(deadlineMs) && nowMs >= deadlineMs)) {
      return {
        patch: {
          inconclusiveState: {
            ...prior,
            status: INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED,
            exhaustedAt: at,
            nextCheckAt: '',
            lastCheckedAt: at,
            disposition: 'unconfirmed_bounded_handoff',
            nextAction: 'inspect_unconfirmed_evidence',
            ownerSessionId: prior.ownerSessionId || ownerSessionId,
            ownerMemberId: prior.ownerMemberId || ownerMemberId,
          },
          attentionSince: latest.attentionSince || prior.openedAt || at,
        },
        result: { exhaustedBeforeProbe: true },
      };
    }

    const attempts = priorAttempts + 1;
    const effectiveDeadlineMs = Number.isFinite(deadlineMs) ? deadlineMs : (nowMs + windowMs);
    const nextMs = Math.min(effectiveDeadlineMs, nowMs + backoffBaseMs * (2 ** (attempts - 1)));
    const reserved = {
      ...prior,
      deadlineAt: isoAt(effectiveDeadlineMs),
      attempts,
      lastCheckedAt: at,
      nextCheckAt: isoAt(nextMs),
      ownerSessionId: prior.ownerSessionId || ownerSessionId,
      ownerMemberId: prior.ownerMemberId || ownerMemberId,
    };
    return {
      patch: { inconclusiveState: reserved },
      result: { reserved },
    };
  });

  if (claim.result?.exhaustedBeforeProbe) {
    return { workOrder: claim.workOrder, changed: true, verdict: 'exhausted_unconfirmed' };
  }
  if (!claim.result?.reserved) {
    return { workOrder: claim.workOrder || current, changed: false, verdict: 'concurrent_claim' };
  }

  const reservedState = claim.result.reserved;
  const parsedDeadlineMs = parseTimeMs(reservedState.deadlineAt);
  const remainingMs = Number.isFinite(parsedDeadlineMs)
    ? Math.max(200, Math.min(DEFAULT_EVIDENCE_READ_TIMEOUT_MS, parsedDeadlineMs - nowMs))
    : DEFAULT_EVIDENCE_READ_TIMEOUT_MS;
  const probeSignal = roomSweepSignal(AbortSignal.timeout(remainingMs));

  const observation = await probeWorkOrderEvidence({
    store,
    room,
    order: claim.workOrder,
    generation: gen,
    hostMap,
    isHostOnline,
    evidenceReaders,
    nowMs,
    signal: probeSignal,
  });
  roomSweepSignal()?.throwIfAborted();

  const saved = await store.mutateWorkOrder(current.roomId, current.workOrderId, (latest) => {
    if (isClosedForSweep(latest)) return { abort: true };
    if (workOrderGeneration(latest).key !== gen.key) return { abort: true };
    if (!isDeepStrictEqual(latest.inconclusiveState, reservedState)) return { abort: true };
    const mergedChecked = [...(reservedState.checkedSources || []), ...(observation.checkedSources || [])]
      .slice(-MAX_CHECKED_SOURCES);
    const mergedRejected = [...(reservedState.rejectedReceipts || []), ...(observation.rejectedReceipts || [])]
      .slice(-MAX_REJECTED_RECEIPTS);
    const lastAuthoritativeEventAt = observation.latestEventAt
      && (!reservedState.lastAuthoritativeEventAt || observation.latestEventAt > reservedState.lastAuthoritativeEventAt)
      ? observation.latestEventAt
      : reservedState.lastAuthoritativeEventAt;
    const lastAuthoritativeSeq = Math.max(
      Number(reservedState.lastAuthoritativeSeq || 0),
      Number(observation.latestEventSeq || 0),
    );
    const adapterType = observation.detectedAdapterType || reservedState.adapterType || '';

    if (observation.verdict === 'confirmed_completed') {
      const completed = {
        ...reservedState,
        status: INCONCLUSIVE_STATUSES.RESOLVED_COMPLETED,
        evidenceGaps: [],
        nextCheckAt: '',
        lastCheckedAt: at,
        adapterType,
        checkedSources: mergedChecked,
        rejectedReceipts: mergedRejected,
        disposition: 'converged_completed',
        nextAction: 'none',
        lastAuthoritativeEventAt,
        lastAuthoritativeSeq,
      };
      const settlement = buildCompletionSettlementPatch(latest, observation.completedReceipt, at);
      return {
        patch: {
          ...settlement,
          inconclusiveState: completed,
          ...(latest.slaRecovery && latest.slaRecovery.generationKey === gen.key
            && !TERMINAL_SLA_RECOVERY_STATUSES.has(latest.slaRecovery.status) ? {
            slaRecovery: {
              ...latest.slaRecovery,
              status: 'resolved_completed',
              completedAt: at,
              nextCheckAt: '',
              lastUpdatedAt: at,
            },
          } : {}),
        },
        result: { verdict: 'confirmed_completed' },
      };
    }

    if (observation.verdict === 'confirmed_not_executed') {
      const safe = {
        ...reservedState,
        status: INCONCLUSIVE_STATUSES.RESOLVED_SAFE_TO_COMPENSATE,
        evidenceGaps: [],
        nextCheckAt: '',
        lastCheckedAt: at,
        adapterType,
        checkedSources: mergedChecked,
        rejectedReceipts: mergedRejected,
        disposition: 'confirmed_not_executed',
        nextAction: 'safe_compensation_ready',
        lastAuthoritativeEventAt,
        lastAuthoritativeSeq,
      };
      return {
        patch: { inconclusiveState: safe },
        result: { verdict: 'confirmed_not_executed' },
      };
    }

    const attemptsExhausted = reservedState.attempts >= reservedState.maxAttempts
      || nowMs >= parseTimeMs(reservedState.deadlineAt);
    const nextReason = observation.errorReason || reservedState.reason;

    if (observation.verdict === 'confirmed_in_flight') {
      const inFlight = {
        ...reservedState,
        status: attemptsExhausted ? INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED : INCONCLUSIVE_STATUSES.INCONCLUSIVE,
        reason: reservedState.reason,
        evidenceGaps: observation.evidenceGaps,
        adapterType,
        checkedSources: mergedChecked,
        rejectedReceipts: mergedRejected,
        disposition: attemptsExhausted ? 'unconfirmed_bounded_handoff' : 'converged_in_flight',
        nextAction: attemptsExhausted ? 'inspect_unconfirmed_evidence' : 'readonly_evidence_probe',
        nextCheckAt: attemptsExhausted ? '' : reservedState.nextCheckAt,
        exhaustedAt: attemptsExhausted ? at : '',
        lastAuthoritativeEventAt,
        lastAuthoritativeSeq,
      };
      return {
        patch: {
          inconclusiveState: inFlight,
          ...(attemptsExhausted ? { attentionSince: latest.attentionSince || reservedState.openedAt || at } : {}),
        },
        result: { verdict: attemptsExhausted ? 'exhausted_unconfirmed' : 'confirmed_in_flight' },
      };
    }

    const unresolved = {
      ...reservedState,
      status: attemptsExhausted ? INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED : INCONCLUSIVE_STATUSES.INCONCLUSIVE,
      reason: nextReason,
      evidenceGaps: observation.evidenceGaps,
      adapterType,
      checkedSources: mergedChecked,
      rejectedReceipts: mergedRejected,
      disposition: attemptsExhausted ? 'unconfirmed_bounded_handoff' : 'awaiting_evidence',
      nextAction: attemptsExhausted ? 'inspect_unconfirmed_evidence' : 'readonly_evidence_probe',
      nextCheckAt: attemptsExhausted ? '' : reservedState.nextCheckAt,
      exhaustedAt: attemptsExhausted ? at : '',
      lastAuthoritativeEventAt,
      lastAuthoritativeSeq,
    };
    return {
      patch: {
        inconclusiveState: unresolved,
        ...(attemptsExhausted ? { attentionSince: latest.attentionSince || reservedState.openedAt || at } : {}),
      },
      result: { verdict: attemptsExhausted ? 'exhausted_unconfirmed' : 'inconclusive' },
    };
  });

  return {
    workOrder: saved.workOrder || claim.workOrder,
    changed: Boolean(saved.result),
    verdict: saved.result?.verdict || 'concurrent_update',
  };
}

function resolveInheritedRecoveryBudget(order, genKey = '', defaultBudget = DEFAULT_SLA_RECOVERY_BUDGET, maxReadProbes = DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS) {
  const existingRec = order?.slaRecovery;
  const existing = existingRec?.budget;
  const maxAttempts = Math.max(
    1,
    Number(
      existing?.maxAttempts
      ?? order?.recoveryBudget?.maxAttempts
      ?? order?.sla?.recoveryBudget
      ?? order?.maxRecoveryAttempts
      ?? order?.maxTriageAttempts
      ?? defaultBudget,
    ) || defaultBudget,
  );
  const usedAttempts = Math.max(
    0,
    Number(existing?.usedAttempts ?? order?.recoveryBudget?.usedAttempts ?? 0) || 0,
  );
  const effectiveMaxReadProbes = Math.max(
    1,
    Number(existing?.maxReadProbes ?? order?.recoveryBudget?.maxReadProbes ?? maxReadProbes) || maxReadProbes,
  );
  const sameGen = Boolean(genKey && existingRec?.generationKey === genKey);
  const incSameGen = Boolean(genKey && order?.inconclusiveState?.generationKey === genKey);
  const usedReadProbes = Math.max(
    0,
    Number(
      (sameGen ? existing?.usedReadProbes : undefined)
      ?? (incSameGen ? order?.inconclusiveState?.attempts : 0),
    ) || 0,
  );
  return {
    maxAttempts,
    usedAttempts,
    remainingAttempts: Math.max(0, maxAttempts - usedAttempts),
    maxReadProbes: effectiveMaxReadProbes,
    usedReadProbes,
  };
}

async function reserveHandoffReadRetry({
  store,
  room,
  order,
  nowMs = Date.now(),
  windowMs = DEFAULT_INCONCLUSIVE_WINDOW_MS,
  maxAttempts = DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS,
  backoffBaseMs = DEFAULT_INCONCLUSIVE_BACKOFF_BASE_MS,
  authorizeOwner = null,
}) {
  if (!store || !order || isClosedForSweep(order)) return { proceed: false, workOrder: order };
  if (!isHandoffReadInconclusive(order) || !isInconclusiveDue(order, nowMs)) {
    return { proceed: false, workOrder: order };
  }
  const gen = workOrderGeneration(order);
  const at = isoAt(nowMs);
  const owner = await resolveWorkOrderOwner(store, room, order, authorizeOwner);
  const ownerSessionId = owner.ownerSessionId || order.dispatchedBySuperMasterSessionId || order.roomId || '';
  const ownerMemberId = owner.ownerMemberId || room?.memberId || '';
  const inc = order.inconclusiveState;
  const claim = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => {
    if (isClosedForSweep(latest) || workOrderGeneration(latest).key !== gen.key) return { abort: true };
    if (!isDeepStrictEqual(latest.inconclusiveState, inc)) return { abort: true };
    const prior = latest.inconclusiveState;
    const deadlineMs = parseTimeMs(prior.deadlineAt);
    const priorMax = Math.max(1, Number(prior.maxAttempts || maxAttempts));
    const priorAttempts = Number(prior.attempts || 0);
    if (priorAttempts >= priorMax || (Number.isFinite(deadlineMs) && nowMs >= deadlineMs)) {
      return {
        patch: {
          inconclusiveState: {
            ...prior,
            status: INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED,
            exhaustedAt: at,
            nextCheckAt: '',
            lastCheckedAt: at,
            disposition: 'unconfirmed_bounded_handoff',
            nextAction: 'inspect_unconfirmed_evidence',
            ownerSessionId: prior.ownerSessionId || ownerSessionId,
            ownerMemberId: prior.ownerMemberId || ownerMemberId,
          },
        },
        result: { proceed: false, exhausted: true },
      };
    }
    const attempts = priorAttempts + 1;
    const effectiveDeadlineMs = Number.isFinite(deadlineMs) ? deadlineMs : (nowMs + windowMs);
    const nextMs = Math.min(effectiveDeadlineMs, nowMs + backoffBaseMs * (2 ** (attempts - 1)));
    const reserved = {
      ...prior,
      attempts,
      lastCheckedAt: at,
      nextCheckAt: isoAt(nextMs),
      ownerSessionId: prior.ownerSessionId || ownerSessionId,
      ownerMemberId: prior.ownerMemberId || ownerMemberId,
    };
    return { patch: { inconclusiveState: reserved }, result: { proceed: true, reserved } };
  });
  return {
    proceed: Boolean(claim.result?.proceed),
    exhausted: Boolean(claim.result?.exhausted),
    reservedState: claim.result?.reserved || null,
    workOrder: claim.workOrder || order,
  };
}

function checkCompensationSafetyGates(order, owner, recovery, nowMs) {
  if (!order || isClosedForSweep(order)) return { allowed: false, reason: 'order_closed' };
  if (hasHumanBoundary(order) || order.pendingHumanApproval || order.pendingApproval
    || order.escalationTier === 'needs_human_decision'
    || (Array.isArray(order.humanDecisions) && order.humanDecisions.some((d) => d?.status === 'pending'))) {
    return { allowed: false, reason: 'human_boundary_gate' };
  }
  if (!owner?.ok || !owner.ownerSessionId) return { allowed: false, reason: owner?.reason || 'owner_unauthorized' };
  if (!recovery || recovery.budget.remainingAttempts <= 0) return { allowed: false, reason: 'budget_exhausted' };
  const deadlineMs = parseTimeMs(recovery.deadlineAt);
  if (Number.isFinite(deadlineMs) && nowMs >= deadlineMs) return { allowed: false, reason: 'recovery_deadline_expired' };
  if (recovery.compensationClaimedAt || recovery.compensatedAt) return { allowed: false, reason: 'already_compensated' };
  return { allowed: true, reason: 'gates_passed' };
}

async function reconcileSlaOverdueWorkOrder({
  store,
  room,
  order,
  hostMap,
  isHostOnline,
  evidenceReaders = {},
  executeSafeCompensation = null,
  authorizeOwner = null,
  nowMs = Date.now(),
  recoveryWindowMs = DEFAULT_SLA_RECOVERY_WINDOW_MS,
  defaultBudget = DEFAULT_SLA_RECOVERY_BUDGET,
  inconclusiveWindowMs = DEFAULT_INCONCLUSIVE_WINDOW_MS,
  maxInconclusiveAttempts = DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS,
  backoffBaseMs = DEFAULT_INCONCLUSIVE_BACKOFF_BASE_MS,
}) {
  if (!store || !order || isClosedForSweep(order) || (order.orchestrationEngine === 'durable_v1' && order.durableShadowMode !== true)) {
    return { workOrder: order, created: false, compensated: false, mode: 'none' };
  }
  if (!isSlaBreached(order, nowMs) && !currentSlaRecovery(order)) {
    return { workOrder: order, created: false, compensated: false, mode: 'none' };
  }

  const gen = workOrderGeneration(order);
  const state = classifyWorkOrderSweepState(order);
  const priority = extractWorkOrderPriority(order);
  const at = isoAt(nowMs);
  const owner = await resolveWorkOrderOwner(store, room, order, authorizeOwner);
  const actionId = `sla_rec_${sha256Hex([gen.roomId, gen.workOrderId, gen.key], 24)}`;

  // Step 1: Record attention reminder AND idempotently create one owned recovery action for this generation.
  const ensure = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => {
    if (isClosedForSweep(latest)) return { abort: true };
    if (workOrderGeneration(latest).key !== gen.key) return { abort: true };
    const existing = latest.slaRecovery;
    if (existing && existing.generationKey === gen.key && existing.actionId === actionId) {
      if (latest.attentionSince && latest.slaBreachedAt) return { abort: true };
      return {
        patch: {
          attentionSince: latest.attentionSince || at,
          slaBreachedAt: latest.slaBreachedAt || at,
        },
        result: { created: false },
      };
    }

    // Inherit persistent budget from prior generations/restarts without resetting usedAttempts.
    const inheritedBudget = resolveInheritedRecoveryBudget(latest, gen.key, defaultBudget, maxInconclusiveAttempts);
    const inheritedDeadline = (existing && existing.generationKey === gen.key && existing.deadlineAt)
      ? existing.deadlineAt
      : isoAt(nowMs + Math.max(60_000, Number(recoveryWindowMs) || DEFAULT_SLA_RECOVERY_WINDOW_MS));
    const recovery = {
      actionId,
      roomId: gen.roomId,
      workOrderId: gen.workOrderId,
      generationKey: gen.key,
      batchAttempt: gen.batchAttempt,
      verificationRunId: gen.verificationRunId,
      turnId: gen.activeTurnIds[0] || '',
      priority: priority.label,
      sweepState: state,
      ownerSessionId: owner.ownerSessionId || latest.dispatchedBySuperMasterSessionId || latest.roomId || '',
      ownerMemberId: owner.ownerMemberId || room?.memberId || '',
      mode: 'readonly_probe',
      status: 'probing',
      createdAt: at,
      lastUpdatedAt: at,
      deadlineAt: inheritedDeadline,
      nextCheckAt: at,
      budget: inheritedBudget,
      compensationKey: '',
      compensationClaimedAt: '',
      compensatedAt: '',
      disposition: '',
      nextAction: 'readonly_evidence_probe',
      exhaustedAt: '',
    };
    return {
      patch: {
        attentionSince: latest.attentionSince || at,
        slaBreachedAt: latest.slaBreachedAt || at,
        slaRecovery: recovery,
      },
      result: { created: true },
    };
  });

  let current = ensure.workOrder || order;
  const created = Boolean(ensure.result?.created);
  const recovery = current.slaRecovery;
  if (!recovery || recovery.generationKey !== gen.key) {
    return { workOrder: current, created, compensated: false, mode: 'stale_generation' };
  }
  if (TERMINAL_SLA_RECOVERY_STATUSES.has(recovery.status)) {
    return {
      workOrder: current,
      created,
      compensated: false,
      mode: recovery.status === 'compensating' ? 'already_claimed' : recovery.status,
    };
  }

  // Step 2: Always run bounded zero-LLM read-only evidence convergence FIRST when state is not yet proven.
  const incStatus = current.inconclusiveState?.generationKey === gen.key
    ? current.inconclusiveState.status
    : '';
  let probeVerdict = incStatus === INCONCLUSIVE_STATUSES.RESOLVED_SAFE_TO_COMPENSATE
    ? 'confirmed_not_executed'
    : (incStatus === INCONCLUSIVE_STATUSES.RESOLVED_COMPLETED
      ? 'confirmed_completed'
      : (incStatus === INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED ? 'exhausted_unconfirmed' : 'unknown'));

  if (![INCONCLUSIVE_STATUSES.RESOLVED_COMPLETED, INCONCLUSIVE_STATUSES.RESOLVED_SAFE_TO_COMPENSATE,
    INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED].includes(incStatus)) {
    const probed = await reconcileInconclusiveWorkOrder({
      store,
      room,
      order: current,
      hostMap,
      isHostOnline,
      evidenceReaders,
      nowMs,
      windowMs: inconclusiveWindowMs,
      maxAttempts: maxInconclusiveAttempts,
      backoffBaseMs,
      authorizeOwner,
    });
    current = probed.workOrder;
    probeVerdict = probed.verdict;
  }

  // Sync read-probe count and handle non-compensation verdicts (ZERO side effects when unknown/in-flight/completed!).
  const curIncAfterProbe = current.inconclusiveState?.generationKey === gen.key ? current.inconclusiveState : null;
  if (probeVerdict === 'confirmed_completed'
    || curIncAfterProbe?.status === INCONCLUSIVE_STATUSES.RESOLVED_COMPLETED) {
    const finalized = await store.mutateWorkOrder(current.roomId, current.workOrderId, (latest) => {
      if (!latest.slaRecovery || latest.slaRecovery.actionId !== actionId) return { abort: true };
      if (TERMINAL_SLA_RECOVERY_STATUSES.has(latest.slaRecovery.status)) return { abort: true };
      return {
        patch: {
          slaRecovery: {
            ...latest.slaRecovery,
            status: 'resolved_completed',
            disposition: 'converged_completed',
            nextAction: 'none',
            nextCheckAt: '',
            completedAt: at,
            lastUpdatedAt: at,
            budget: {
              ...latest.slaRecovery.budget,
              usedReadProbes: Number(latest.inconclusiveState?.attempts || latest.slaRecovery.budget.usedReadProbes || 0),
            },
          },
        },
      };
    });
    return { workOrder: finalized.workOrder || current, created, compensated: false, mode: 'resolved_completed' };
  }

  if (curIncAfterProbe?.status === INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED
    || nowMs >= parseTimeMs(current.slaRecovery?.deadlineAt)) {
    const exhausted = await store.mutateWorkOrder(current.roomId, current.workOrderId, (latest) => {
      if (!latest.slaRecovery || latest.slaRecovery.actionId !== actionId) return { abort: true };
      if (TERMINAL_SLA_RECOVERY_STATUSES.has(latest.slaRecovery.status)) {
        return { abort: true };
      }
      return {
        patch: {
          slaRecovery: {
            ...latest.slaRecovery,
            status: 'bounded_handoff',
            mode: 'readonly_probe',
            disposition: 'unconfirmed_bounded_handoff',
            nextAction: 'inspect_unconfirmed_evidence',
            nextCheckAt: '',
            exhaustedAt: at,
            lastUpdatedAt: at,
            budget: {
              ...latest.slaRecovery.budget,
              usedReadProbes: Number(latest.inconclusiveState?.attempts || latest.slaRecovery.budget.usedReadProbes || 0),
            },
          },
        },
      };
    });
    return { workOrder: exhausted.workOrder || current, created, compensated: false, mode: 'bounded_handoff' };
  }

  if (curIncAfterProbe?.status !== INCONCLUSIVE_STATUSES.RESOLVED_SAFE_TO_COMPENSATE) {
    // Unknown or confirmed in-flight -> strictly ZERO side-effect calls!
    const synced = await store.mutateWorkOrder(current.roomId, current.workOrderId, (latest) => {
      if (!latest.slaRecovery || latest.slaRecovery.actionId !== actionId) return { abort: true };
      if (latest.slaRecovery.status !== 'probing') return { abort: true };
      if (latest.inconclusiveState?.generationKey !== gen.key
        || latest.inconclusiveState?.status !== INCONCLUSIVE_STATUSES.INCONCLUSIVE) return { abort: true };
      const nextCheck = latest.inconclusiveState?.nextCheckAt || latest.slaRecovery.nextCheckAt;
      const usedReadProbes = Number(latest.inconclusiveState?.attempts || latest.slaRecovery.budget.usedReadProbes || 0);
      const disp = latest.inconclusiveState?.disposition || 'awaiting_evidence';
      if (latest.slaRecovery.nextCheckAt === nextCheck
        && latest.slaRecovery.budget.usedReadProbes === usedReadProbes
        && latest.slaRecovery.disposition === disp) {
        return { abort: true };
      }
      return {
        patch: {
          slaRecovery: {
            ...latest.slaRecovery,
            mode: 'readonly_probe',
            status: 'probing',
            disposition: disp,
            nextCheckAt: nextCheck,
            lastUpdatedAt: at,
            budget: { ...latest.slaRecovery.budget, usedReadProbes },
          },
        },
      };
    });
    return { workOrder: synced.workOrder || current, created, compensated: false, mode: 'readonly_probe' };
  }

  // Step 3: Affirmatively confirmed NOT executed -> re-verify owner ACL and reserve AT MOST ONE compensation via CAS.
  const compensationKey = `comp_${sha256Hex([gen.roomId, gen.workOrderId, gen.key], 24)}`;
  const freshOwner = await resolveWorkOrderOwner(store, room, current, authorizeOwner);
  const gateCheck = checkCompensationSafetyGates(current, freshOwner, current.slaRecovery, nowMs);
  if (!gateCheck.allowed) {
    if (gateCheck.reason === 'already_compensated') {
      return { workOrder: current, created, compensated: false, mode: 'already_claimed' };
    }
    const blocked = await store.mutateWorkOrder(current.roomId, current.workOrderId, (latest) => {
      if (!latest.slaRecovery || latest.slaRecovery.actionId !== actionId) return { abort: true };
      if (TERMINAL_SLA_RECOVERY_STATUSES.has(latest.slaRecovery.status)) {
        return { abort: true };
      }
      const nextAction = gateCheck.reason === 'human_boundary_gate'
        ? 'human_decision_required'
        : (gateCheck.reason === 'budget_exhausted' ? 'owner_review_budget_exhausted' : 'owner_review_gate_blocked');
      return {
        patch: {
          slaRecovery: {
            ...latest.slaRecovery,
            status: 'blocked_by_gate',
            disposition: gateCheck.reason,
            nextAction,
            nextCheckAt: '',
            exhaustedAt: at,
            lastUpdatedAt: at,
          },
        },
      };
    });
    return { workOrder: blocked.workOrder || current, created, compensated: false, mode: 'blocked_by_gate', gateReason: gateCheck.reason };
  }

  // Atomic CAS claim re-validates owner ACL against latest and ensures concurrent sweeps produce at most one compensation.
  const claim = await store.mutateWorkOrder(current.roomId, current.workOrderId, async (latest) => {
    if (isClosedForSweep(latest)) return { abort: true };
    if (workOrderGeneration(latest).key !== gen.key) return { abort: true };
    if (latest.inconclusiveState?.generationKey !== gen.key
      || latest.inconclusiveState?.status !== INCONCLUSIVE_STATUSES.RESOLVED_SAFE_TO_COMPENSATE) return { abort: true };
    const latestRec = latest.slaRecovery;
    if (!latestRec || latestRec.actionId !== actionId || latestRec.status !== 'probing') return { abort: true };
    const latestOwner = await resolveWorkOrderOwner(store, room, latest, authorizeOwner);
    const latestGate = checkCompensationSafetyGates(latest, latestOwner, latestRec, nowMs);
    if (!latestGate.allowed) {
      if (latestGate.reason === 'already_compensated') return { abort: true };
      const nextAction = latestGate.reason === 'human_boundary_gate'
        ? 'human_decision_required'
        : (latestGate.reason === 'budget_exhausted' ? 'owner_review_budget_exhausted' : 'owner_review_gate_blocked');
      return {
        patch: {
          slaRecovery: {
            ...latestRec,
            status: 'blocked_by_gate',
            disposition: latestGate.reason,
            nextAction,
            nextCheckAt: '',
            exhaustedAt: at,
            lastUpdatedAt: at,
          },
        },
        result: { claimed: false, blockedReason: latestGate.reason },
      };
    }
    const nextUsed = latestRec.budget.usedAttempts + 1;
    const nextRemaining = Math.max(0, latestRec.budget.maxAttempts - nextUsed);
    const nextBudget = {
      ...latestRec.budget,
      usedAttempts: nextUsed,
      remainingAttempts: nextRemaining,
      usedReadProbes: Number(latest.inconclusiveState?.attempts || latestRec.budget.usedReadProbes || 0),
    };
    return {
      patch: {
        recoveryBudget: {
          maxAttempts: nextBudget.maxAttempts,
          usedAttempts: nextBudget.usedAttempts,
          remainingAttempts: nextBudget.remainingAttempts,
        },
        slaRecovery: {
          ...latestRec,
          mode: 'safe_compensation',
          status: 'compensating',
          compensationKey,
          compensationClaimedAt: at,
          nextCheckAt: '',
          lastUpdatedAt: at,
          budget: nextBudget,
        },
      },
      result: { claimed: true, compensationKey },
    };
  });

  if (claim.result?.blockedReason) {
    return {
      workOrder: claim.workOrder || current,
      created,
      compensated: false,
      mode: 'blocked_by_gate',
      gateReason: claim.result.blockedReason,
    };
  }
  if (!claim.result?.claimed) {
    return { workOrder: claim.workOrder || current, created, compensated: false, mode: 'already_claimed' };
  }

  let execResult = null;
  let execError = null;
  if (typeof executeSafeCompensation === 'function') {
    try {
      execResult = await executeSafeCompensation({
        store,
        room,
        order: claim.workOrder,
        recovery: claim.workOrder.slaRecovery,
        generation: gen,
        compensationKey,
        nowMs,
      });
    } catch (error) {
      execError = redact(error?.message || String(error || 'safe_compensation_failed'), 240);
    }
  }

  const done = await store.mutateWorkOrder(current.roomId, current.workOrderId, (latest) => {
    if (!latest.slaRecovery || latest.slaRecovery.compensationKey !== compensationKey
      || latest.slaRecovery.status !== 'compensating') return { abort: true };
    return {
      patch: {
        slaRecovery: {
          ...latest.slaRecovery,
          status: execError ? 'bounded_handoff' : 'compensated',
          compensatedAt: execError ? '' : at,
          exhaustedAt: execError ? at : '',
          disposition: execError ? 'compensation_failed' : 'compensated_once',
          nextAction: execError ? 'inspect_compensation_failure' : 'none',
          ...(execError ? { lastError: execError } : {}),
          ...(execResult && typeof execResult === 'object' && execResult.detail
            ? { compensationDetail: redact(String(execResult.detail), 160) }
            : {}),
          lastUpdatedAt: at,
        },
      },
    };
  });

  return {
    workOrder: done.workOrder || claim.workOrder,
    created,
    compensated: !execError,
    compensationKey,
    mode: execError ? 'compensation_failed' : 'compensated',
  };
}

async function listWorkOrdersPageIsolated(store, roomId, limit, { sweepAfterId = '', abortSignal, onError } = {}) {
  try {
    const orders = await store.listWorkOrders(roomId, limit, { sweepAfterId, abortSignal });
    const valid = [];
    let lastId = sweepAfterId;
    for (const order of orders || []) {
      if (!order || typeof order !== 'object' || !order.workOrderId) continue;
      if (order.workOrderId > lastId) lastId = order.workOrderId;
      valid.push(order);
    }
    return {
      orders: valid,
      lastId,
      hasMore: Array.isArray(orders) && orders.length >= limit,
      failed: false,
    };
  } catch (error) {
    if (abortSignal?.aborted) throw error;
    // Fallback: list lightweight summaries (avoids failing blobs) and fetch each record in isolation.
    try {
      const summaries = await store.listWorkOrders(roomId, limit, {
        sweepAfterId,
        abortSignal,
        projection: 'summary',
      });
      const recovered = [];
      let lastId = sweepAfterId;
      for (const summary of summaries || []) {
        abortSignal?.throwIfAborted();
        const wid = summary?.workOrderId;
        if (!wid) continue;
        if (wid > lastId) lastId = wid;
        try {
          const full = typeof store.getWorkOrder === 'function'
            ? await store.getWorkOrder(roomId, wid)
            : summary;
          if (full && full.workOrderId) recovered.push(full);
        } catch (itemError) {
          if (abortSignal?.aborted) throw itemError;
          onError?.({
            roomId: redact(roomId, 100),
            workOrderId: redact(wid, 100),
            error: redact(itemError?.message || String(itemError), 240),
            stage: 'item_read',
          });
        }
      }
      return {
        orders: recovered,
        lastId,
        hasMore: Array.isArray(summaries) && summaries.length >= limit && lastId > sweepAfterId,
        failed: false,
      };
    } catch (summaryError) {
      if (abortSignal?.aborted) throw summaryError;
      const failedId = typeof error?.workOrderId === 'string' && error.workOrderId > sweepAfterId
        ? error.workOrderId
        : (typeof summaryError?.workOrderId === 'string' && summaryError.workOrderId > sweepAfterId
          ? summaryError.workOrderId
          : '');
      onError?.({
        roomId: redact(roomId, 100),
        workOrderId: redact(failedId, 100),
        error: redact(error?.message || String(error), 240),
        stage: 'page_read',
      });
      if (failedId) {
        return { orders: [], lastId: failedId, hasMore: true, failed: true };
      }
      return { orders: [], lastId: sweepAfterId, hasMore: false, failed: true };
    }
  }
}

async function collectDuePriorityCandidates({
  store,
  room,
  nowMs,
  hostMap = null,
  getHostMap = null,
  isHostOnline,
  pageSize = DUE_SWEEP_PAGE_SIZE,
  maxDiscoveryPages = DEFAULT_MAX_DISCOVERY_PAGES,
  discoveryDeadlineAtMs = Infinity,
  regularAfterOrderId = '',
  regularBufferLimit = DEFAULT_REGULAR_ACTIVE_BUDGET * 4,
  handoffAfterOrderId = null,
  handoffLimit = 0,
  abortSignal,
  checkDeadline,
  onError,
}) {
  const stateCounts = {
    [WORK_ORDER_SWEEP_STATES.RUNNING]: 0,
    [WORK_ORDER_SWEEP_STATES.QUEUED]: 0,
    [WORK_ORDER_SWEEP_STATES.RETRYING]: 0,
    [WORK_ORDER_SWEEP_STATES.BLOCKED]: 0,
  };
  const dueById = new Map();
  const trackedById = new Set();
  const trackedBaseRetryIds = new Set();
  const unreadableTrackedIds = [];
  const seenIds = new Set();
  const bufferedRegular = [];
  const bufferedHandoff = [];
  let bufferedRegularComplete = true;
  let bufferedRegularLastId = regularAfterOrderId;
  let handoffOverflowSeen = false;
  let anyPageFailed = false;
  let resolvedHostMap = hostMap;

  const inspectOrder = async (order) => {
    if (!order?.workOrderId || seenIds.has(order.workOrderId) || (order.orchestrationEngine === 'durable_v1' && order.durableShadowMode !== true && !hasPendingVerificationBaseRetry(order))) return;
    if (!resolvedHostMap && typeof getHostMap === 'function' && isHighPriorityWorkOrder(order)
      && !hasPendingVerificationBaseRetry(order) && !isClosedForSweep(order)) {
      resolvedHostMap = await getHostMap();
    }
    seenIds.add(order.workOrderId);
    const meta = classifyDueWorkOrder(order, nowMs, resolvedHostMap, isHostOnline, room);
    if (Object.hasOwn(stateCounts, meta.state)) {
      stateCounts[meta.state] += 1;
    }
    if (meta.isPriorityDue) {
      dueById.set(order.workOrderId, { order, meta });
    }
    if (meta.isTrackedPriority) {
      (hasPendingVerificationBaseRetry(order) ? trackedBaseRetryIds : trackedById).add(order.workOrderId);
    }
  };

  // Pass 1a: Individually read previously tracked due IDs so page-1 faults cannot hide known P0s.
  const trackedIds = (Array.isArray(room?.dueSweep?.trackedDueIds) ? room.dueSweep.trackedDueIds : [])
    .filter(Boolean).slice(0, DEFAULT_MAX_TRACKED_DUE_IDS);
  const pendingTrackedIds = new Set(trackedIds);
  const runDiscoverySlice = (deadline, action) => withRoomSweepDeadline(deadline, async (signal) => {
    const scopedSignal = roomSweepSignal(abortSignal);
    try {
      await action(() => { checkDeadline?.(); scopedSignal?.throwIfAborted(); }, scopedSignal);
    } catch (error) {
      if (abortSignal?.aborted || !signal?.aborted) throw error;
    }
  });
  if (typeof store.getWorkOrder === 'function' && trackedIds.length) {
    const trackedDeadline = maxDiscoveryPages === 0 ? discoveryDeadlineAtMs
      : Date.now() + Math.max(0, (discoveryDeadlineAtMs - Date.now()) / 2);
    await runDiscoverySlice(trackedDeadline, async (check) => {
      for (let i = 0; i < trackedIds.length; i += DEFAULT_RESERVED_DUE_CAPACITY) {
        check();
        const ids = trackedIds.slice(i, i + DEFAULT_RESERVED_DUE_CAPACITY);
        const loaded = await Promise.allSettled(ids.map(async (id) => store.getWorkOrder(room.sessionId, id)));
        for (let j = 0; j < ids.length; j++) {
          const wid = ids[j];
          try {
            if (loaded[j].status === 'rejected') throw loaded[j].reason;
            await inspectOrder(loaded[j].value);
          } catch (error) {
            if (abortSignal?.aborted) throw error;
            unreadableTrackedIds.push(wid);
            onError?.({
              roomId: redact(room.sessionId, 100),
              workOrderId: redact(wid, 100),
              error: redact(error?.message || String(error), 240),
              stage: 'tracked_due_read',
            });
          }
          pendingTrackedIds.delete(wid);
        }
      }
    });
  }

  // Resume priority discovery independently of the regular and handoff cursors.
  let afterId = room.dueSweep?.discoveryAfterOrderId || '';
  let scanReachedEnd = false;
  const collectRegular = afterId <= regularAfterOrderId;
  const collectHandoff = typeof handoffAfterOrderId === 'string' && afterId <= handoffAfterOrderId && handoffLimit > 0;
  if (maxDiscoveryPages > 0) await runDiscoverySlice(discoveryDeadlineAtMs, async (check, signal) => {
    for (let pageIndex = 0; pageIndex < maxDiscoveryPages; pageIndex += 1) {
      check();
      const page = await listWorkOrdersPageIsolated(store, room.sessionId, pageSize, {
        sweepAfterId: afterId, abortSignal: signal, onError,
      });
      check();
      if (page.failed) anyPageFailed = true;
      for (const order of page.orders) {
        await inspectOrder(order);
        if (collectRegular && order.workOrderId > regularAfterOrderId) {
          if (bufferedRegular.length < regularBufferLimit) {
            bufferedRegular.push(order);
            bufferedRegularLastId = order.workOrderId;
          } else {
            bufferedRegularComplete = false;
          }
        }
        if (collectHandoff && order.workOrderId > handoffAfterOrderId) {
          if (bufferedHandoff.length < handoffLimit) {
            bufferedHandoff.push(order);
          } else {
            handoffOverflowSeen = true;
          }
        }
      }
      if (page.lastId > afterId) afterId = page.lastId;
      else if (page.hasMore) break;
      if (!page.hasMore) {
        scanReachedEnd = !page.failed;
        break;
      }
    }
  });
  if (!scanReachedEnd || !collectRegular) bufferedRegularComplete = false;

  const dueCandidates = [...dueById.values()].sort(compareDueCandidates);
  const nextTrackedSet = new Set([...trackedBaseRetryIds].slice(0, DEFAULT_RESERVED_DUE_CAPACITY));
  for (const { order } of dueCandidates) nextTrackedSet.add(order.workOrderId);
  for (const wid of trackedBaseRetryIds) nextTrackedSet.add(wid);
  for (const wid of trackedById) nextTrackedSet.add(wid);
  for (const wid of [...pendingTrackedIds, ...unreadableTrackedIds]) {
    if (!seenIds.has(wid)) nextTrackedSet.add(wid);
  }
  const nextTrackedIds = [...nextTrackedSet].slice(0, DEFAULT_MAX_TRACKED_DUE_IDS);
  return {
    dueCandidates,
    stateCounts,
    nextTrackedIds,
    nextDiscoveryAfterOrderId: scanReachedEnd ? '' : afterId,
    bufferedRegular,
    bufferedRegularComplete,
    bufferedRegularLastId,
    bufferedHandoff,
    handoffOverflowSeen,
    handoffReachedEnd: Boolean(collectHandoff && scanReachedEnd && !handoffOverflowSeen),
    scanReachedEnd,
    anyPageFailed,
  };
}

async function persistDueSweepState(store, room, patch, nowMs) {
  if (!store || !room?.sessionId || typeof store.mutateSession !== 'function') return;
  await store.mutateSession(room.sessionId, (latest) => {
    if (!latest || (latest.archivedAt && !(latest.isSuperMaster && latest.nextSessionId))) return { abort: true };
    const prior = latest.dueSweep || {};
    const next = {
      ...prior,
      ...patch,
      lastSweepAt: isoAt(nowMs),
    };
    if (isDeepStrictEqual(prior, next)) return { abort: true };
    return { patch: { dueSweep: next } };
  }, { preserveUpdatedAt: true });
}

function rememberVerificationBaseRetry(refs, order) {
  const { roomId, workOrderId, verificationBaseRetry: { notBefore } } = order;
  const generation = workOrderGeneration(order).key;
  if (refs.length < DEFAULT_RESERVED_DUE_CAPACITY && !refs.some((ref) =>
    ref.roomId === roomId && ref.workOrderId === workOrderId
      && ref.generation === generation && ref.notBefore === notBefore)) {
    refs.push({ roomId, workOrderId, generation, notBefore });
  }
}

async function dispatchRememberedVerificationBaseRetry(store, ref, nowMs, trigger) {
  const { roomId, workOrderId, generation, notBefore } = ref;
  const matches = (order) => isVerificationBaseRetryDue(order, nowMs)
    && Boolean(order.dispatchedBySuperMasterSessionId || order.ownerKind === 'super_master' || order.projectId)
    && workOrderGeneration(order).key === generation && order.verificationBaseRetry.notBefore === notBefore;
  const order = await store.getWorkOrder(roomId, workOrderId);
  if (!matches(order)) return true;
  const result = await trigger(store, roomId, order, {
    nowMs,
    preparationGuard: (latest, leaseUntil) => Boolean(leaseUntil) || (matches(latest)
      && latest.dispatchedBySuperMasterSessionId === order.dispatchedBySuperMasterSessionId && latest.ownerKind === order.ownerKind
      && latest.projectId === order.projectId && isDeepStrictEqual(latest.verificationBaseRetry, order.verificationBaseRetry)),
  });
  return !matches(result?.workOrder || order);
}

module.exports = {
  DUE_SWEEP_PAGE_SIZE,
  DEFAULT_RESERVED_DUE_CAPACITY,
  DEFAULT_MAX_DUE_PER_TICK,
  DEFAULT_REGULAR_ACTIVE_BUDGET,
  DEFAULT_MAX_DISCOVERY_PAGES,
  DEFAULT_INCONCLUSIVE_BACKOFF_BASE_MS,
  DEFAULT_SLA_RECOVERY_WINDOW_MS,
  DEFAULT_SLA_RECOVERY_BUDGET,
  reconcileInconclusiveWorkOrder,
  reserveHandoffReadRetry,
  reconcileSlaOverdueWorkOrder,
  listWorkOrdersPageIsolated,
  collectDuePriorityCandidates,
  persistDueSweepState,
  rememberVerificationBaseRetry,
  dispatchRememberedVerificationBaseRetry,
};
