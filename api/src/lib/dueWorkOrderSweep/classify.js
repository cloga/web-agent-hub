'use strict';

const { createHash } = require('node:crypto');
const { hasHumanBoundary } = require('../humanBoundaryGate');
const { LEAD_TRIAGE, LEAD_TRIAGE_INCOMPLETE } = require('../leadTriage');
const { isMissedHandoffDue } = require('../missedHandoffs');
const { isActiveAppend } = require('../workOrderAppendLifecycle');
const { hasPendingMergeReceipt } = require('../workOrderInbox');
const { serialDeliveryParts, hasPendingVerificationBaseRetry, canRetryVerificationBase } = require('../workOrderSerialVerification');
const { VERIFIER_ROUTE_UNAVAILABLE, isWaitingForVerifier, isStrandedVerifierRecovery,
  canRetryVerifierRoute, canRescheduleVerifier } = require('../verificationRouteRetry');
const { detectBlockedWorkOrderReply } = require('../workOrders');

const DEFAULT_P0_SLA_MS = 15 * 60 * 1000;
const CLOCK_SKEW_TOLERANCE_MS = 1000;

const WORK_ORDER_SWEEP_STATES = Object.freeze({
  RUNNING: 'running',
  QUEUED: 'queued',
  RETRYING: 'retrying',
  BLOCKED: 'blocked',
  TERMINAL: 'terminal',
});

const INCONCLUSIVE_STATUSES = Object.freeze({
  INCONCLUSIVE: 'inconclusive',
  RESOLVED_COMPLETED: 'resolved_completed',
  RESOLVED_IN_FLIGHT: 'resolved_in_flight',
  RESOLVED_SAFE_TO_COMPENSATE: 'resolved_safe_to_compensate',
  EXHAUSTED_UNCONFIRMED: 'exhausted_unconfirmed',
});

const PRIORITY_TABLE = Object.freeze({
  p0: { label: 'P0', rank: 0 },
  critical: { label: 'P0', rank: 0 },
  urgent: { label: 'P0', rank: 0 },
  p1: { label: 'P1', rank: 1 },
  high: { label: 'P1', rank: 1 },
  p2: { label: 'P2', rank: 2 },
  medium: { label: 'P2', rank: 2 },
  normal: { label: 'P2', rank: 2 },
  p3: { label: 'P3', rank: 3 },
  low: { label: 'P3', rank: 3 },
});

const SHA_RE = /^[0-9a-f]{7,64}$/i;

function parseTimeMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function isoAt(nowMs) {
  return new Date(nowMs).toISOString();
}

function sha256Hex(parts, length = 24) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, length);
}

function isClosedForSweep(order) {
  if (!order || typeof order !== 'object') return true;
  return Boolean(
    order.stoppedAt
    || order.archivedAt
    || order.cancelledAt
    || order.revokedAt
    || order.status === 'stopped'
    || order.status === 'cancelled'
    || order.status === 'canceled'
    || order.status === 'archived'
    || order.status === 'superseded'
    || order.verificationStatus === 'stopped'
    || order.supersededBy
    || order.supersededByWorkOrderId
    || order.continuationReservation
    || order.verificationStatus === 'superseded'
    || order.humanResolvedAt,
  );
}

function extractWorkOrderPriority(order) {
  if (!order || typeof order !== 'object') return { label: 'P2', rank: 2, explicit: false };
  const rawCandidates = [
    order.priority,
    order.configSnapshot?.priority,
    order.sla?.priority,
    order.deliveryPlan?.priority,
    order.issueEvidence?.priority?.status,
    order.githubIssue?.priority?.status,
    order.dispatchMeta?.priority,
  ];
  for (const raw of rawCandidates) {
    if (typeof raw !== 'string') continue;
    const key = raw.trim().toLowerCase();
    if (Object.hasOwn(PRIORITY_TABLE, key)) {
      return { ...PRIORITY_TABLE[key], explicit: true };
    }
  }
  return { label: 'P2', rank: 2, explicit: false };
}

function isHighPriorityWorkOrder(order) {
  const prio = extractWorkOrderPriority(order);
  return prio.explicit && prio.rank <= 1;
}

function isP0WorkOrder(order) {
  const prio = extractWorkOrderPriority(order);
  return prio.explicit && prio.rank === 0;
}

function classifyWorkOrderSweepState(order) {
  if (!order || typeof order !== 'object' || isClosedForSweep(order) || order.verificationStatus === VERIFIER_ROUTE_UNAVAILABLE) {
    return WORK_ORDER_SWEEP_STATES.TERMINAL;
  }
  const status = String(order.status || '').toLowerCase();
  const verification = String(order.verificationStatus || '').toLowerCase();
  const appends = Array.isArray(order.appends) ? order.appends.filter(Boolean) : [];

  if (status === 'retrying'
    || appends.some((append) => String(append.status || '').toLowerCase() === 'retrying')
    || order.verificationReworkPending === true
    || order.verificationAutoRestartPending === true
    || order.triageState === LEAD_TRIAGE
    || Boolean(order.handoffRecovery?.pendingAttempt)) {
    return WORK_ORDER_SWEEP_STATES.RETRYING;
  }

  if (status === 'running'
    || appends.some((append) => String(append.status || '').toLowerCase() === 'running')
    || ['preparing', 'verifying', 'reworking'].includes(verification)
    || hasPendingMergeReceipt(order)) {
    return WORK_ORDER_SWEEP_STATES.RUNNING;
  }

  if (status === 'blocked'
    || order.dependencyState === 'permanently_blocked'
    || order.dependencyState?.status === 'permanently_blocked'
    || verification === 'escalated'
    || verification === LEAD_TRIAGE_INCOMPLETE
    || order.escalationTier === 'needs_human_decision'
    || order.pendingHumanApproval === true
    || order.pendingApproval === true
    || (['failed', 'offline', 'timed_out', 'error', 'partial'].includes(status) && verification !== 'verified')) {
    return WORK_ORDER_SWEEP_STATES.BLOCKED;
  }

  if (status === 'queued'
    || status === 'queued_blocked'
    || appends.some((append) => String(append.status || '').toLowerCase() === 'queued')
    || isWaitingForVerifier(order) || ['pending_delivery', 'pending_verification'].includes(verification)) {
    return WORK_ORDER_SWEEP_STATES.QUEUED;
  }

  if (status === 'completed') {
    const curInc = currentInconclusiveState(order);
    if (curInc?.status === INCONCLUSIVE_STATUSES.INCONCLUSIVE) {
      return WORK_ORDER_SWEEP_STATES.RUNNING;
    }
    return WORK_ORDER_SWEEP_STATES.TERMINAL;
  }

  return currentInconclusiveState(order)?.status === INCONCLUSIVE_STATUSES.INCONCLUSIVE
    ? WORK_ORDER_SWEEP_STATES.BLOCKED
    : WORK_ORDER_SWEEP_STATES.TERMINAL;
}

function hasActiveSerialVerification(order) {
  if (!order || order.verificationStatus !== 'pending_verification') return false;
  const serial = order.verificationSerial;
  if (!serial || typeof serial !== 'object') return false;
  if (!serial.turnId || !Number.isFinite(parseTimeMs(serial.deadlineAt))) return false;
  return String(serial.deliveryKey || '') === serialDeliveryParts(order).join(':');
}

const isActiveSweepAppend = (append) => isActiveAppend(append) || append?.status === 'retrying';

function activeExecutionStage(order) {
  if (!order || typeof order !== 'object') return 'main';
  if (hasPendingMergeReceipt(order)) return 'merging';
  if (['preparing', 'verifying'].includes(order.verificationStatus)) return 'verifying';
  if (hasActiveSerialVerification(order)) return 'verifying_serial';
  if (order.triageState === LEAD_TRIAGE || order.verificationStatus === LEAD_TRIAGE_INCOMPLETE) return 'triage';
  if (Array.isArray(order.appends) && order.appends.some(isActiveSweepAppend)) return 'append';
  return 'main';
}

function canRecoverRunningAppend(order) {
  return !isClosedForSweep(order) && activeExecutionStage(order) === 'append' && !hasHumanBoundary(order)
    && !order.humanDecisions?.some((decision) => decision?.status === 'pending')
    && Boolean(order.appends?.some((append) => append?.status === 'running'));
}

function collectCurrentGenerationTurnIds(order) {
  const ids = new Set();
  if (!order || typeof order !== 'object') return [];
  const stage = activeExecutionStage(order);
  if (stage === 'merging') {
    return [];
  }
  if (stage === 'verifying') {
    if (order.verifierTurnId) ids.add(String(order.verifierTurnId));
    else if (order.verificationRunId) ids.add(`t_${order.verificationRunId}`);
    return [...ids];
  }
  if (stage === 'verifying_serial') {
    if (order.verificationSerial?.turnId) ids.add(String(order.verificationSerial.turnId));
    return [...ids];
  }
  if (stage === 'triage') {
    const ordinal = Math.max(1, Number(order.triageAttempts || 0) + Number(order.hostRestartRecoveryAttempts || 0));
    if (order.triageState === LEAD_TRIAGE && order.triageWakeSessionId) {
      ids.add(`t_${order.triageWakeSessionId}`);
    } else if (order.verificationStatus === LEAD_TRIAGE_INCOMPLETE
      && order.triageParentTurnId
      && Number(order.triageParentHandbackAttempt || 0) >= ordinal) {
      ids.add(String(order.triageParentTurnId));
    }
    return [...ids];
  }
  if (stage === 'append') {
    for (const append of order.appends) {
      if (isActiveSweepAppend(append) && append.turnId) {
        ids.add(String(append.turnId));
      }
    }
    return [...ids];
  }
  for (const node of Object.values(order.nodes || {})) {
    if (node?.turnId) ids.add(String(node.turnId));
  }
  if (order.turnId) ids.add(String(order.turnId));
  return [...ids];
}

function isUndispatchedLeadTriage(order) {
  if (!order || order.triageState !== LEAD_TRIAGE) return false;
  const ordinal = Math.max(1, Number(order.triageAttempts || 0) + Number(order.hostRestartRecoveryAttempts || 0));
  return !order.triageWakeSessionId
    && !order.triageRecoverySessionId
    && !Number(order.triageWakeLeaseUntil || 0)
    && Number(order.triageDeliveredAttempt || 0) < ordinal;
}

function isUndispatchedQueuedBlocked(order) {
  if (!order || order.status !== 'queued_blocked' || order.dequeuedAt) return false;
  if (Object.keys(order.nodes || {}).length > 0) return false;
  return !(Array.isArray(order.appends) && order.appends.some((a) => ['queued', 'running', 'retrying'].includes(a?.status)));
}

function isUndispatchedReworkPending(order) {
  if (!order || order.verificationReworkPending !== true) return false;
  const appends = Array.isArray(order.appends) ? order.appends.filter(Boolean) : [];
  if (appends.some((a) => ['queued', 'running', 'retrying'].includes(a.status))) return false;
  if (order.verificationReworkAppendId && appends.some((a) => a.appendId === order.verificationReworkAppendId)) return false;
  return true;
}

function isUndispatchedPendingVerification(order) {
  if (!order || generationLifecyclePhase(order) !== 'pending_verif') return false;
  if (hasActiveSerialVerification(order)) return false;
  return ['pending_delivery', 'pending_verification'].includes(order.verificationStatus);
}

function generationLifecyclePhase(order) {
  if (!order || typeof order !== 'object') return 'exec';
  if (String(order.status || '') === 'queued_blocked') return 'qb';
  if (hasPendingMergeReceipt(order)) return 'merging';
  if (order.verificationReworkPending === true) return 'rework_pending';
  if (['preparing', 'verifying', 'reworking'].includes(order.verificationStatus)) return 'verifying';
  if (order.triageState === LEAD_TRIAGE) {
    return isUndispatchedLeadTriage(order) ? 'triage_pending' : 'triage';
  }
  if (order.verificationStatus === LEAD_TRIAGE_INCOMPLETE) return 'triage_handback';
  const hasActive = Array.isArray(order.appends) && order.appends.some(isActiveSweepAppend);
  const status = String(order.status || '').toLowerCase();
  if (!hasActive && !['running', 'queued', 'retrying'].includes(status)) {
    if (['pending_delivery', 'pending_verification'].includes(order.verificationStatus)) {
      return hasActiveSerialVerification(order) ? 'verifying_serial' : 'pending_verif';
    }
    if (status === 'completed') return 'settled';
  }
  return 'exec';
}

function workOrderGeneration(order) {
  const batchAttempt = Math.max(1, Number(order?.batchAttempt || 1));
  const appends = Array.isArray(order?.appends) ? order.appends.filter(Boolean) : [];
  const appendExecution = appends.filter(isActiveSweepAppend).map((append) => [
    append.appendId || '', append.turnId || '', append.status, append.orphanRecoveryAttempts || 0,
  ]);
  const latestAppend = appends.length ? appends[appends.length - 1] : null;
  const appendCount = appends.length;
  const latestAppendId = String(latestAppend?.appendId || '');
  const verificationRunId = String(order?.verificationRunId || '');
  const verificationRunAttempt = Math.max(0, Number(order?.verificationRunAttempt || 0));
  const triageOrdinal = Math.max(
    0,
    Number(order?.triageAttempts || 0) + Number(order?.hostRestartRecoveryAttempts || 0),
  );
  const activeTurnIds = collectCurrentGenerationTurnIds(order);
  const boundHostIds = [...new Set([
    ...(Array.isArray(order?.targetHostIds) ? order.targetHostIds : []),
    order?.targetHostId,
    order?.verifierHostId,
    order?.triageParentHostId,
    ...Object.keys(order?.nodes || {}),
  ].filter(Boolean))];
  const phase = generationLifecyclePhase(order);
  const dequeuedAt = String(order?.dequeuedAt || '');
  const key = [
    String(order?.roomId || ''),
    String(order?.workOrderId || ''),
    `b${batchAttempt}`,
    `a${appendCount}:${latestAppendId}`,
    `v${verificationRunAttempt}:${verificationRunId}`,
    `t${triageOrdinal}`,
    ...(phase !== 'exec' || dequeuedAt ? [`p${phase}:${dequeuedAt}`] : []),
    // Keep the suffix after the final append settles so an old persisted key cannot become current again.
    ...(appendCount ? [`x${sha256Hex(appendExecution)}`] : []),
  ].join('|');
  return {
    roomId: String(order?.roomId || ''),
    workOrderId: String(order?.workOrderId || ''),
    batchAttempt,
    appendCount,
    latestAppendId,
    verificationRunId,
    verificationRunAttempt,
    triageOrdinal,
    activeTurnIds,
    boundHostIds,
    headSha: String(order?.headSha || order?.verificationPrecheck?.headSha || ''),
    key,
  };
}

function currentInconclusiveState(order) {
  const inc = order?.inconclusiveState;
  if (!inc || typeof inc !== 'object') return null;
  return inc.generationKey === workOrderGeneration(order).key ? inc : null;
}

function currentSlaRecovery(order) {
  const rec = order?.slaRecovery;
  if (!rec || typeof rec !== 'object') return null;
  return rec.generationKey === workOrderGeneration(order).key ? rec : null;
}

function generationStartMs(order) {
  const appends = Array.isArray(order?.appends) ? order.appends.filter(Boolean) : [];
  const latestAppend = appends.length ? appends[appends.length - 1] : null;
  const nodeStarts = Object.values(order?.nodes || {})
    .map((node) => parseTimeMs(node?.startedAt))
    .filter(Number.isFinite);
  const candidates = [
    parseTimeMs(order?.generationStartedAt),
    parseTimeMs(latestAppend?.startedAt || latestAppend?.createdAt),
    nodeStarts.length ? Math.max(...nodeStarts) : NaN,
    parseTimeMs(order?.startedAt),
    parseTimeMs(order?.createdAt),
  ].filter(Number.isFinite);
  return candidates.length ? candidates[0] : NaN;
}

function validateReceiptGeneration(order, receipt, nowMs = Date.now()) {
  if (!order || !receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return { trusted: false, reason: 'invalid_receipt' };
  }
  const gen = workOrderGeneration(order);
  const stage = activeExecutionStage(order);

  // Check explicit mismatches first so diagnostics pinpoint the exact stale/wrong field.
  if (receipt.workOrderId && String(receipt.workOrderId) !== gen.workOrderId) {
    return { trusted: false, reason: 'work_order_mismatch' };
  }
  if (receipt.roomId && String(receipt.roomId) !== gen.roomId) {
    return { trusted: false, reason: 'room_mismatch' };
  }
  if (receipt.generationKey && String(receipt.generationKey) !== gen.key) {
    return { trusted: false, reason: 'wrong_generation_key' };
  }
  if (receipt.batchAttempt !== undefined && receipt.batchAttempt !== null
    && Number(receipt.batchAttempt) !== gen.batchAttempt) {
    return { trusted: false, reason: 'wrong_generation_batch' };
  }
  if (receipt.verificationRunId && gen.verificationRunId
    && String(receipt.verificationRunId) !== gen.verificationRunId) {
    return { trusted: false, reason: 'wrong_generation_verification_run' };
  }
  if (receipt.appendId && gen.latestAppendId
    && String(receipt.appendId) !== gen.latestAppendId) {
    return { trusted: false, reason: 'wrong_generation_append' };
  }
  if (receipt.turnId && gen.activeTurnIds.length > 0
    && !gen.activeTurnIds.includes(String(receipt.turnId))) {
    return { trusted: false, reason: 'wrong_generation_turn' };
  }
  if (receipt.hostId && gen.boundHostIds.length > 0
    && !gen.boundHostIds.includes(String(receipt.hostId))) {
    return { trusted: false, reason: 'host_mismatch' };
  }
  if (receipt.headSha && gen.headSha
    && String(receipt.headSha).toLowerCase() !== gen.headSha.toLowerCase()) {
    return { trusted: false, reason: 'head_sha_mismatch' };
  }

  // Require explicit workOrderId and room/generation identity binding (never trust anonymous receipts).
  const hasOrderIdentity = Boolean(
    gen.workOrderId
    && receipt.workOrderId
    && String(receipt.workOrderId) === gen.workOrderId
    && (!gen.roomId || String(receipt.roomId || '') === gen.roomId || receipt.generationKey === gen.key),
  );
  const hasBatchBinding = Boolean(
    (receipt.batchAttempt !== undefined && receipt.batchAttempt !== null && Number(receipt.batchAttempt) === gen.batchAttempt)
    || (receipt.generationKey && receipt.generationKey === gen.key),
  );

  const matchedTurn = Boolean(
    receipt.turnId && gen.activeTurnIds.length > 0 && gen.activeTurnIds.includes(String(receipt.turnId)),
  );
  const matchedExternalSha = Boolean(
    (receipt.mergeCommitSha && SHA_RE.test(String(receipt.mergeCommitSha))
      && (!gen.headSha || String(receipt.headSha || '').toLowerCase() === gen.headSha.toLowerCase()))
    || (receipt.deploymentSha && SHA_RE.test(String(receipt.deploymentSha))
      && (!gen.headSha || String(receipt.deploymentSha).toLowerCase() === gen.headSha.toLowerCase())),
  );
  const matchedVerifierRun = Boolean(
    stage === 'verifying' && receipt.verificationRunId && receipt.verificationRunId === gen.verificationRunId,
  );

  const hasBindingProof = Boolean(
    hasOrderIdentity
    && hasBatchBinding
    && (matchedTurn || matchedExternalSha || matchedVerifierRun || receipt.generationKey === gen.key),
  );
  if (!hasBindingProof) {
    return { trusted: false, reason: 'missing_generation_provenance' };
  }

  const curInc = currentInconclusiveState(order);
  const observedMs = parseTimeMs(receipt.observedAt || receipt.completedAt || receipt.mergedAt || receipt.createdAt);
  const startedMs = generationStartMs(order);
  if (Number.isFinite(observedMs)) {
    if (observedMs > nowMs + 60_000) {
      return { trusted: false, reason: 'future_timestamp_receipt' };
    }
    if (Number.isFinite(startedMs) && observedMs < startedMs - CLOCK_SKEW_TOLERANCE_MS) {
      return { trusted: false, reason: 'out_of_order_before_generation' };
    }
    const watermarkMs = parseTimeMs(curInc?.lastAuthoritativeEventAt);
    if (Number.isFinite(watermarkMs) && observedMs < watermarkMs) {
      return { trusted: false, reason: 'out_of_order_receipt' };
    }
  }
  const priorSeq = Number(curInc?.lastAuthoritativeSeq || 0);
  if (receipt.seq !== undefined && receipt.seq !== null && Number.isFinite(Number(receipt.seq))) {
    if (priorSeq > 0 && Number(receipt.seq) < priorSeq) {
      return { trusted: false, reason: 'out_of_order_seq' };
    }
  }

  const rawOutcome = String(receipt.outcome || receipt.phase || receipt.status || '').trim().toLowerCase();
  const isSystemOrError = receipt.role === 'system'
    || Boolean(receipt.executionError)
    || ['failed', 'error', 'timed_out', 'offline', 'interrupted', 'blocked', 'cancelled', 'canceled', 'stopped'].includes(rawOutcome);
  const isBlockedReply = !isSystemOrError && typeof receipt.content === 'string'
    && Boolean(detectBlockedWorkOrderReply(receipt.content, receipt.status)?.blocked);

  let outcome = 'unknown';
  if (isSystemOrError || isBlockedReply) {
    outcome = 'failed_or_interrupted';
  } else if (['in_flight', 'running', 'queued', 'pending', 'preparing', 'verifying', 'in_progress'].includes(rawOutcome)
    || receipt.workOrderWait === true) {
    outcome = 'in_flight';
  } else if (['not_executed', 'never_executed', 'zero_side_effect', 'not_started'].includes(rawOutcome)
    || receipt.neverExecuted === true || receipt.zeroSideEffect === true) {
    outcome = 'not_executed';
  } else if (['completed', 'done', 'verified', 'merged', 'success', 'succeeded', 'has_result'].includes(rawOutcome)
    || receipt.merged === true || receipt.confirmedCompleted === true
    || (receipt.role === 'assistant' && !receipt.status && Number.isFinite(receipt.durationMs))) {
    outcome = 'completed';
  }

  return {
    trusted: true,
    reason: 'matched',
    outcome,
    observedAt: Number.isFinite(observedMs) ? isoAt(observedMs) : '',
    seq: Number.isFinite(Number(receipt.seq)) ? Number(receipt.seq) : 0,
  };
}

function resolveCurrentStageAnchorMs(order) {
  const stage = activeExecutionStage(order);
  const phase = generationLifecyclePhase(order);
  if (phase === 'rework_pending') {
    return [
      parseTimeMs(order.verifiedAt),
      parseTimeMs(order.verificationStartedAt),
      parseTimeMs(order.createdAt),
      parseTimeMs(order.updatedAt),
    ].find(Number.isFinite);
  }
  if (stage === 'verifying') {
    return [
      parseTimeMs(order.verificationStartedAt),
      parseTimeMs(order.verificationDispatchedAt),
      parseTimeMs(order.completedAt),
      parseTimeMs(order.startedAt),
      parseTimeMs(order.createdAt),
    ].find(Number.isFinite);
  }
  if (phase === 'triage_handback') {
    const ordinal = Math.max(1, Number(order.triageAttempts || 0) + Number(order.hostRestartRecoveryAttempts || 0));
    const deliveredHandbackAt = Number(order.triageParentHandbackAttempt || 0) >= ordinal
      ? parseTimeMs(order.triageParentHandbackAt)
      : NaN;
    return [
      deliveredHandbackAt,
      parseTimeMs(order.lastTriagedAt),
      parseTimeMs(order.completedAt),
      parseTimeMs(order.createdAt),
      parseTimeMs(order.updatedAt),
    ].find(Number.isFinite);
  }
  if (stage === 'triage') {
    return [
      parseTimeMs(order.lastTriagedAt),
      parseTimeMs(order.completedAt),
      parseTimeMs(order.createdAt),
      parseTimeMs(order.updatedAt),
    ].find(Number.isFinite);
  }
  if (phase === 'verifying_serial') {
    const serialDeadline = parseTimeMs(order.verificationSerial?.deadlineAt);
    const serialStart = [
      parseTimeMs(order.verificationSerial?.startedAt),
      parseTimeMs(order.verificationSerial?.notifiedAt),
      Number.isFinite(serialDeadline) ? serialDeadline - 30 * 60_000 : NaN,
    ].find(Number.isFinite);
    const completionTimes = [
      serialStart,
      parseTimeMs(order.completedAt),
      parseTimeMs(order.finishedAt),
      ...Object.values(order.nodes || {}).flatMap((node) => [parseTimeMs(node?.completedAt), parseTimeMs(node?.finishedAt)]),
      ...(Array.isArray(order.appends) ? order.appends : []).flatMap((append) => [
        parseTimeMs(append?.completedAt),
        parseTimeMs(append?.finishedAt),
      ]),
    ].filter(Number.isFinite);
    if (completionTimes.length) return Math.max(...completionTimes);
    return [parseTimeMs(order.createdAt), parseTimeMs(order.updatedAt)].find(Number.isFinite);
  }
  if (phase === 'pending_verif') {
    const completionTimes = [
      parseTimeMs(order.completedAt),
      parseTimeMs(order.finishedAt),
      ...Object.values(order.nodes || {}).flatMap((node) => [parseTimeMs(node?.completedAt), parseTimeMs(node?.finishedAt)]),
      ...(Array.isArray(order.appends) ? order.appends : []).flatMap((append) => [
        parseTimeMs(append?.completedAt),
        parseTimeMs(append?.finishedAt),
      ]),
    ].filter(Number.isFinite);
    if (completionTimes.length) return Math.max(...completionTimes);
    return [parseTimeMs(order.createdAt), parseTimeMs(order.updatedAt)].find(Number.isFinite);
  }
  if (stage === 'append') {
    const activeAppends = (Array.isArray(order.appends) ? order.appends : [])
      .filter((a) => a && ['queued', 'running', 'retrying'].includes(a.status));
    const appendStarts = activeAppends
      .map((a) => parseTimeMs(a.startedAt || a.createdAt))
      .filter(Number.isFinite);
    if (appendStarts.length) return Math.max(...appendStarts);
  }
  const nodeStarts = [
    ...Object.values(order.nodes || {}).map((node) => parseTimeMs(node?.startedAt)),
    parseTimeMs(order.dequeuedAt),
  ].filter(Number.isFinite);
  if (nodeStarts.length) return Math.max(...nodeStarts);
  return [
    parseTimeMs(order.startedAt),
    parseTimeMs(order.createdAt),
  ].find(Number.isFinite);
}

function resolveSlaDeadlineMs(order) {
  if (!order || typeof order !== 'object') return NaN;
  const adjustForPostDequeueExecution = (deadlineMs) => {
    const dequeuedMs = parseTimeMs(order.dequeuedAt);
    if (Number.isFinite(dequeuedMs) && Number.isFinite(deadlineMs) && deadlineMs <= dequeuedMs
      && order.slaRecovery?.status === 'compensated'
      && order.slaRecovery?.sweepState === WORK_ORDER_SWEEP_STATES.QUEUED
      && order.status !== 'queued_blocked') {
      const windowMs = Math.max(60_000, Number(order.sla?.windowMs || DEFAULT_P0_SLA_MS) || DEFAULT_P0_SLA_MS);
      return dequeuedMs + windowMs;
    }
    return deadlineMs;
  };
  const explicit = [
    parseTimeMs(order.slaDueAt),
    parseTimeMs(order.sla?.dueAt),
    parseTimeMs(order.dueAt),
  ].find(Number.isFinite);
  if (Number.isFinite(explicit)) return adjustForPostDequeueExecution(explicit);

  const attentionMs = parseTimeMs(order.attentionSince);
  const curGenKey = workOrderGeneration(order).key;
  const stageAnchorMs = resolveCurrentStageAnchorMs(order);
  const hasPriorGenState = Boolean(
    (order.slaRecovery && order.slaRecovery.generationKey !== curGenKey)
    || (order.inconclusiveState && order.inconclusiveState.generationKey !== curGenKey),
  );
  const priorGenAttentionStale = Boolean(
    hasPriorGenState
    && Number.isFinite(stageAnchorMs)
    && Number.isFinite(attentionMs)
    && attentionMs <= stageAnchorMs,
  );
  if (Number.isFinite(attentionMs) && !priorGenAttentionStale) {
    const graceMs = Math.max(0, Number(order.sla?.graceMs ?? order.slaGraceMs ?? 0) || 0);
    return adjustForPostDequeueExecution(attentionMs + graceMs);
  }

  const prio = extractWorkOrderPriority(order);
  if (prio.explicit && prio.rank === 0) {
    const windowMs = Math.max(60_000, Number(order.sla?.windowMs || DEFAULT_P0_SLA_MS) || DEFAULT_P0_SLA_MS);
    const stage = activeExecutionStage(order);
    const phase = generationLifecyclePhase(order);
    if (stage === 'verifying') {
      const explicitVerifDeadline = parseTimeMs(order.verificationDeadlineAt);
      if (Number.isFinite(explicitVerifDeadline)) {
        // Leave 5m margin beyond verificationDeadlineAt so deterministic reconcileVerificationRun always fires first.
        return explicitVerifDeadline + 5 * 60_000;
      }
    }
    if (phase === 'verifying_serial') {
      const serialDeadline = parseTimeMs(order.verificationSerial?.deadlineAt);
      if (Number.isFinite(serialDeadline)) return serialDeadline + 5 * 60_000;
    }
    if (phase === 'triage' || phase === 'triage_pending') {
      // Leave margin beyond TRIAGE_DEADLINE_MS (15m) so deterministic wakeLeadTriage timeout closure runs first.
      if (Number.isFinite(stageAnchorMs)) return stageAnchorMs + Math.max(windowMs, 15 * 60_000) + 5 * 60_000;
    }
    if (phase === 'triage_handback') {
      // Leave margin beyond missedHandoffs dueHandback (15m undelivered / 30m delivered).
      const ordinal = Math.max(1, Number(order.triageAttempts || 0) + Number(order.hostRestartRecoveryAttempts || 0));
      const handbackAt = Number(order.triageParentHandbackAttempt || 0) >= ordinal
        ? parseTimeMs(order.triageParentHandbackAt)
        : NaN;
      if (Number.isFinite(handbackAt)) return handbackAt + 35 * 60_000;
      if (Number.isFinite(stageAnchorMs)) return stageAnchorMs + Math.max(windowMs, 15 * 60_000) + 5 * 60_000;
    }
    if (Number.isFinite(stageAnchorMs)) return stageAnchorMs + windowMs;
  }
  return NaN;
}

function isSlaBreached(order, nowMs) {
  if (isClosedForSweep(order)) return false;
  if (classifyWorkOrderSweepState(order) === WORK_ORDER_SWEEP_STATES.TERMINAL) return false;
  const deadlineMs = resolveSlaDeadlineMs(order);
  return Number.isFinite(deadlineMs) && nowMs >= deadlineMs;
}

function primaryTargetHostId(order) {
  if (!order || typeof order !== 'object') return '';
  if (Array.isArray(order.targetHostIds) && order.targetHostIds.length) return String(order.targetHostIds[0] || '');
  if (order.targetHostId) return String(order.targetHostId);
  const nodeKeys = Object.keys(order.nodes || {});
  if (nodeKeys.length) return String(nodeKeys[0] || '');
  return String(order.verifierHostId || '');
}

function detectHostDisconnectUncertain(order, hostMap, isHostOnline, nowMs, room = null) {
  if (!order || isClosedForSweep(order)) return null;
  const state = classifyWorkOrderSweepState(order);
  if (![WORK_ORDER_SWEEP_STATES.RUNNING, WORK_ORDER_SWEEP_STATES.RETRYING].includes(state)) return null;
  const stage = activeExecutionStage(order);
  let hostId = primaryTargetHostId(order);
  if (stage === 'triage') {
    // Never check the offline worker host while triage is running on an online Super Master host.
    hostId = String(order.triageParentHostId || (room?.isSuperMaster ? room.hostId : '') || '');
  } else if (stage === 'verifying' && order.verifierHostId) {
    hostId = String(order.verifierHostId);
  } else if (stage === 'verifying_serial') {
    hostId = String(order.verificationSerial?.hostId || (room?.isSuperMaster ? room.hostId : '') || '');
  } else if (stage === 'append') {
    const activeAppend = (order.appends || []).find((a) => isActiveAppend(a));
    if (activeAppend?.targetHostId) hostId = String(activeAppend.targetHostId);
  }
  if (!hostId || !hostMap) return null;
  const host = hostMap.get(hostId) || null;
  const online = typeof isHostOnline === 'function' ? Boolean(isHostOnline(host, nowMs)) : Boolean(host?.online);
  if (online) return null;
  const adapterType = String(host?.adapterType || order.nodes?.[hostId]?.adapterType || order.adapterType || 'unknown');
  return { hostId, adapterType };
}

function detectMissingCallbackUncertain(order, nowMs) {
  if (!order || isClosedForSweep(order)) return false;
  const state = classifyWorkOrderSweepState(order);
  if (![WORK_ORDER_SWEEP_STATES.RUNNING, WORK_ORDER_SWEEP_STATES.QUEUED, WORK_ORDER_SWEEP_STATES.RETRYING].includes(state)) {
    return false;
  }
  const inVerificationStage = ['preparing', 'verifying'].includes(order.verificationStatus);
  const verificationExpiry = inVerificationStage
    ? (order.verificationStatus === 'verifying'
      ? parseTimeMs(order.verificationDeadlineAt || order.verificationLeaseUntil)
      : parseTimeMs(order.verificationLeaseUntil))
    : NaN;
  const expectedBy = [
    parseTimeMs(order.expectedCallbackBy),
    parseTimeMs(order.callbackDeadlineAt),
    verificationExpiry,
  ].find(Number.isFinite);
  return Number.isFinite(expectedBy) && nowMs >= expectedBy;
}

function isInconclusiveDue(order, nowMs) {
  const inc = currentInconclusiveState(order);
  if (!inc || inc.status !== INCONCLUSIVE_STATUSES.INCONCLUSIVE || inc.exhaustedAt) return false;
  const nextMs = parseTimeMs(inc.nextCheckAt);
  const deadlineMs = parseTimeMs(inc.deadlineAt);
  if (Number.isFinite(deadlineMs) && nowMs >= deadlineMs) return true;
  if (!Number.isFinite(nextMs)) return true;
  return nowMs >= nextMs;
}

const TERMINAL_SLA_RECOVERY_STATUSES = new Set([
  'resolved_completed',
  'compensated',
  'compensating',
  'bounded_handoff',
  'blocked_by_gate',
]);

function isHandoffReadInconclusive(order) {
  const inc = order?.inconclusiveState;
  if (!inc || inc.status !== INCONCLUSIVE_STATUSES.INCONCLUSIVE || inc.exhaustedAt) return false;
  if (inc.generationKey !== workOrderGeneration(order).key) return false;
  return Array.isArray(inc.evidenceGaps) && inc.evidenceGaps.includes('handoff_exit_or_receipt');
}

function classifyDueWorkOrder(order, nowMs, hostMap = null, isHostOnline = null, room = null) {
  const state = classifyWorkOrderSweepState(order);
  const priority = extractWorkOrderPriority(order);
  if (!order || isClosedForSweep(order) || state === WORK_ORDER_SWEEP_STATES.TERMINAL) {
    return {
      isPriorityDue: false,
      isTrackedPriority: false,
      priority,
      state: WORK_ORDER_SWEEP_STATES.TERMINAL,
      dueAtMs: Infinity,
      slaBreached: false,
      hasActiveInconclusive: false,
      hostDisconnected: null,
      missingCallback: false,
      reasons: [],
    };
  }

  const genKey = workOrderGeneration(order).key;
  const curInc = order.inconclusiveState?.generationKey === genKey ? order.inconclusiveState : null;
  const curRec = order.slaRecovery?.generationKey === genKey ? order.slaRecovery : null;
  if (isWaitingForVerifier(order) || isStrandedVerifierRecovery(order, nowMs)) {
    const waiting = isWaitingForVerifier(order);
    const eligible = waiting && Boolean(order.dispatchedBySuperMasterSessionId || order.ownerKind === 'super_master')
      && canRetryVerifierRoute(order);
    const due = eligible && canRescheduleVerifier(order, nowMs);
    return {
      isPriorityDue: due, isTrackedPriority: eligible, priority, state,
      dueAtMs: waiting ? order.verificationRouteRetry?.nextRetryAt ?? Infinity : Infinity,
      slaBreached: false, hasActiveInconclusive: false, hostDisconnected: null, missingCallback: false,
      reasons: due ? ['verification_route_retry_due'] : [],
    };
  }
  if (hasPendingVerificationBaseRetry(order)) {
    const dueAtMs = order.verificationBaseRetry.notBefore;
    const eligible = Boolean(order.dispatchedBySuperMasterSessionId || order.ownerKind === 'super_master')
      && canRetryVerificationBase(order);
    const due = eligible && nowMs >= dueAtMs;
    // This is a new review, not recovery of the previous verification turn.
    return {
      isPriorityDue: due, isTrackedPriority: eligible, priority, state, dueAtMs,
      slaBreached: false, hasActiveInconclusive: false, hostDisconnected: null, missingCallback: false,
      reasons: due ? ['verification_base_retry_due'] : [],
    };
  }

  // Exclude already-disposed current-generation orders so they never saturate maxDuePerTick and starve fresh P0s.
  if (curRec && TERMINAL_SLA_RECOVERY_STATUSES.has(curRec.status)) {
    return {
      isPriorityDue: false,
      isTrackedPriority: false,
      priority,
      state,
      dueAtMs: Infinity,
      slaBreached: false,
      hasActiveInconclusive: false,
      hostDisconnected: null,
      missingCallback: false,
      reasons: [],
    };
  }
  if (curInc && [INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED, INCONCLUSIVE_STATUSES.RESOLVED_COMPLETED].includes(curInc.status)
    && !curRec) {
    return {
      isPriorityDue: false,
      isTrackedPriority: false,
      priority,
      state,
      dueAtMs: Infinity,
      slaBreached: false,
      hasActiveInconclusive: false,
      hostDisconnected: null,
      missingCallback: false,
      reasons: [],
    };
  }

  const slaDeadlineMs = resolveSlaDeadlineMs(order);
  const slaBreached = Number.isFinite(slaDeadlineMs) && nowMs >= slaDeadlineMs;
  const incDue = isInconclusiveDue(order, nowMs);

  // Active inconclusive / probing orders still inside their backoff window remain tracked,
  // but do not occupy due execution slots until nextCheckAt/deadlineAt arrives (unless SLA just breached without a recovery record).
  if (curInc && curInc.status === INCONCLUSIVE_STATUSES.INCONCLUSIVE && !incDue && (!slaBreached || Boolean(curRec))) {
    return {
      isPriorityDue: false,
      isTrackedPriority: true,
      priority,
      state,
      dueAtMs: parseTimeMs(curInc.nextCheckAt || curInc.deadlineAt) || Infinity,
      slaBreached,
      hasActiveInconclusive: false,
      hostDisconnected: null,
      missingCallback: false,
      reasons: [],
    };
  }

  const reasons = [];
  const dueTimes = [];
  if (slaBreached) {
    reasons.push('sla_breached');
    dueTimes.push(slaDeadlineMs);
  }

  if (incDue) {
    reasons.push('inconclusive_probe_due');
    const incNext = parseTimeMs(curInc?.nextCheckAt);
    const incDeadline = parseTimeMs(curInc?.deadlineAt);
    dueTimes.push(Number.isFinite(incNext) ? incNext : (Number.isFinite(incDeadline) ? incDeadline : nowMs));
  }

  const explicitDueMs = [parseTimeMs(order.dueAt), parseTimeMs(order.nextCheckAt)].find(Number.isFinite);
  if (Number.isFinite(explicitDueMs) && nowMs >= explicitDueMs) {
    reasons.push('explicit_due');
    dueTimes.push(explicitDueMs);
  }

  const hostDisconnected = detectHostDisconnectUncertain(order, hostMap, isHostOnline, nowMs, room);
  const missingCallback = detectMissingCallbackUncertain(order, nowMs);

  const highPrio = priority.explicit && priority.rank <= 1;
  if (highPrio) {
    if (isMissedHandoffDue(order, nowMs, room)) {
      reasons.push('priority_missed_handoff');
      dueTimes.push(parseTimeMs(order.verificationLeaseUntil || order.triageParentHandbackLeaseUntil) || nowMs);
    }
    if (hostDisconnected) {
      reasons.push('priority_host_disconnected');
      dueTimes.push(nowMs);
    }
    if (missingCallback) {
      reasons.push('priority_missing_callback');
      dueTimes.push(nowMs);
    }
    if (state === WORK_ORDER_SWEEP_STATES.BLOCKED || state === WORK_ORDER_SWEEP_STATES.RETRYING) {
      reasons.push(`priority_${state}`);
      dueTimes.push(parseTimeMs(order.lastTriagedAt || order.updatedAt || order.createdAt) || nowMs);
    }
    if (!Number.isFinite(explicitDueMs) && !Number.isFinite(slaDeadlineMs)) {
      reasons.push('priority_active');
      dueTimes.push(parseTimeMs(order.createdAt) || nowMs);
    }
  }

  const recoveryDue = Boolean(
    curRec
    && !TERMINAL_SLA_RECOVERY_STATUSES.has(curRec.status)
    && (!curRec.nextCheckAt || nowMs >= parseTimeMs(curRec.nextCheckAt)),
  );
  if (recoveryDue) {
    reasons.push('sla_recovery_pending');
    dueTimes.push(parseTimeMs(curRec.nextCheckAt || curRec.createdAt) || nowMs);
  }

  const isPriorityDue = reasons.length > 0;
  return {
    isPriorityDue,
    isTrackedPriority: isPriorityDue || Boolean(curInc?.status === INCONCLUSIVE_STATUSES.INCONCLUSIVE) || Boolean(curRec),
    priority,
    state,
    dueAtMs: dueTimes.length ? Math.min(...dueTimes) : Infinity,
    slaBreached,
    hasActiveInconclusive: incDue,
    hostDisconnected,
    missingCallback,
    reasons,
  };
}

const STATE_URGENCY = Object.freeze({
  [WORK_ORDER_SWEEP_STATES.BLOCKED]: 0,
  [WORK_ORDER_SWEEP_STATES.RETRYING]: 1,
  [WORK_ORDER_SWEEP_STATES.RUNNING]: 2,
  [WORK_ORDER_SWEEP_STATES.QUEUED]: 3,
  [WORK_ORDER_SWEEP_STATES.TERMINAL]: 4,
});

function compareDueCandidates(a, b) {
  if (a.meta.priority.rank !== b.meta.priority.rank) {
    return a.meta.priority.rank - b.meta.priority.rank;
  }
  if (a.meta.slaBreached !== b.meta.slaBreached) {
    return a.meta.slaBreached ? -1 : 1;
  }
  if (a.meta.dueAtMs !== b.meta.dueAtMs) {
    return a.meta.dueAtMs - b.meta.dueAtMs;
  }
  const sa = STATE_URGENCY[a.meta.state] ?? 4;
  const sb = STATE_URGENCY[b.meta.state] ?? 4;
  if (sa !== sb) return sa - sb;
  return String(a.order.workOrderId || '').localeCompare(String(b.order.workOrderId || ''));
}

module.exports = {
  DEFAULT_P0_SLA_MS,
  WORK_ORDER_SWEEP_STATES,
  INCONCLUSIVE_STATUSES,
  TERMINAL_SLA_RECOVERY_STATUSES,
  SHA_RE,
  parseTimeMs,
  isoAt,
  sha256Hex,
  isClosedForSweep,
  extractWorkOrderPriority,
  isHighPriorityWorkOrder,
  isP0WorkOrder,
  classifyWorkOrderSweepState,
  hasActiveSerialVerification,
  activeExecutionStage,
  canRecoverRunningAppend,
  isUndispatchedLeadTriage,
  isUndispatchedQueuedBlocked,
  isUndispatchedReworkPending,
  isUndispatchedPendingVerification,
  workOrderGeneration,
  currentInconclusiveState,
  currentSlaRecovery,
  validateReceiptGeneration,
  resolveSlaDeadlineMs,
  isSlaBreached,
  primaryTargetHostId,
  detectHostDisconnectUncertain,
  detectMissingCallbackUncertain,
  isInconclusiveDue,
  isHandoffReadInconclusive,
  classifyDueWorkOrder,
  compareDueCandidates,
};
