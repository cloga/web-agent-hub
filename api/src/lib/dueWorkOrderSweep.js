'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { redact } = require('./anomalyInbox');
const { canMemberAccessSession, loadMembers } = require('./auth');
const { createGitHubIssueReader } = require('./githubIssueEvidence');
const { hasHumanBoundary } = require('./humanBoundaryGate');
const { appendOrphanReason } = require('./hostRestartRecovery');
const { reportedTurnState } = require('./turnLiveness');
const { LEAD_TRIAGE, LEAD_TRIAGE_INCOMPLETE, canAccessLeadTriage, resolveLeadTriageParent } = require('./leadTriage');
const { isMissedHandoffDue } = require('./missedHandoffs');
const { roomSweepSignal } = require('./roomSweepDeadline');
const { canAccessWorkOrderTargets } = require('./workOrderContinuation');
const { appendTarget, findStoredAppendReceipt, getMainReceipt, isActiveAppend } = require('./workOrderAppendLifecycle');
const { hasPendingMergeReceipt } = require('./workOrderInbox');
const { serialDeliveryParts } = require('./workOrderSerialVerification');
const { deriveWorkOrderStatus, detectBlockedWorkOrderReply } = require('./workOrders');

const DUE_SWEEP_PAGE_SIZE = 32;
const DEFAULT_RESERVED_DUE_CAPACITY = 8;
const DEFAULT_MAX_DUE_PER_TICK = 16;
const DEFAULT_REGULAR_ACTIVE_BUDGET = 32;
const DEFAULT_MAX_DISCOVERY_PAGES = 64;
const DEFAULT_MAX_TRACKED_DUE_IDS = 64;

const DEFAULT_INCONCLUSIVE_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS = 3;
const DEFAULT_INCONCLUSIVE_BACKOFF_BASE_MS = 60 * 1000;
const DEFAULT_EVIDENCE_READ_TIMEOUT_MS = 1500;

const DEFAULT_SLA_RECOVERY_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_SLA_RECOVERY_BUDGET = 2;
const DEFAULT_P0_SLA_MS = 15 * 60 * 1000;
const CLOCK_SKEW_TOLERANCE_MS = 1000;
const MAX_CHECKED_SOURCES = 8;
const MAX_REJECTED_RECEIPTS = 6;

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
  if (!order || typeof order !== 'object' || isClosedForSweep(order)) {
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
    || ['pending_delivery', 'pending_verification'].includes(verification)) {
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
    if (isMissedHandoffDue(order, nowMs)) {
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

async function resolveWorkOrderOwner(store, room, order, authorizeOwner = null) {
  const isSuperMasterOwned = Boolean(order?.dispatchedBySuperMasterSessionId || order?.ownerKind === 'super_master');
  const targetRoomId = String(order?.roomId || room?.sessionId || '');
  let freshRoom = null;
  if (targetRoomId && typeof store?.getSession === 'function') {
    try {
      freshRoom = await store.getSession(targetRoomId);
    } catch (error) {
      if (roomSweepSignal()?.aborted) throw error;
      return {
        ok: false,
        reason: 'owner_lookup_failed',
        ownerSessionId: String(order?.dispatchedBySuperMasterSessionId || targetRoomId),
        ownerMemberId: String(room?.memberId || order?.ownerMemberId || ''),
      };
    }
  } else {
    freshRoom = room || null;
  }

  let ownerSession = null;
  if (isSuperMasterOwned) {
    try {
      const parent = await resolveLeadTriageParent(store, order);
      ownerSession = parent && !parent.archivedAt ? parent : null;
    } catch (error) {
      if (roomSweepSignal()?.aborted) throw error;
      return {
        ok: false,
        reason: 'owner_lookup_failed',
        ownerSessionId: String(order?.dispatchedBySuperMasterSessionId || targetRoomId),
        ownerMemberId: String(freshRoom?.memberId || room?.memberId || order?.ownerMemberId || ''),
      };
    }
  } else {
    ownerSession = freshRoom && !freshRoom.archivedAt ? freshRoom : null;
  }

  const fallbackOwnerId = String(ownerSession?.sessionId || order?.dispatchedBySuperMasterSessionId || targetRoomId);
  const ownerMemberId = String(ownerSession?.memberId || freshRoom?.memberId || room?.memberId || order?.ownerMemberId || '');
  // For rolled-over Super Master orders, the original partition room may be archived while
  // resolveLeadTriageParent resolves the active successor; archived group rooms still fail closed.
  const roomArchivedInvalid = Boolean(
    targetRoomId && (!freshRoom || (freshRoom.archivedAt && (!isSuperMasterOwned || freshRoom.kind === 'room'))),
  );
  if (!ownerSession?.sessionId || roomArchivedInvalid) {
    return {
      ok: false,
      reason: freshRoom?.archivedAt ? 'room_archived' : 'missing_owner_session',
      ownerSessionId: fallbackOwnerId,
      ownerMemberId,
    };
  }
  if (typeof authorizeOwner === 'function') {
    try {
      const allowed = await authorizeOwner({ store, room: freshRoom || room, order, ownerSession, ownerMemberId });
      return {
        ok: Boolean(allowed),
        reason: allowed ? 'authorized' : 'owner_acl_denied',
        ownerSessionId: ownerSession.sessionId,
        ownerMemberId,
        ownerSession,
      };
    } catch (error) {
      if (roomSweepSignal()?.aborted) throw error;
      return {
        ok: false,
        reason: 'owner_acl_error',
        ownerSessionId: ownerSession.sessionId,
        ownerMemberId,
        ownerSession,
      };
    }
  }

  // Strictly fail-closed production ACL check (mirrors authorizedMergeOwner / missedHandoffs).
  if (!ownerMemberId) {
    return {
      ok: false,
      reason: 'missing_owner_member',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId: '',
      ownerSession,
    };
  }
  let members;
  try {
    members = loadMembers();
  } catch {
    return {
      ok: false,
      reason: 'member_directory_unavailable',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId,
      ownerSession,
    };
  }
  const member = members.find((m) => m.memberId === ownerMemberId);
  if (!member) {
    return {
      ok: false,
      reason: 'owner_member_not_found',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId,
      ownerSession,
    };
  }
  const ownerHostId = String(ownerSession.hostId || (ownerSession.kind === 'room' ? ownerSession.leadHostId : '') || '');
  if (!ownerHostId) {
    return {
      ok: false,
      reason: 'missing_owner_host',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId,
      ownerSession,
    };
  }
  if (typeof store.listAgentNodes !== 'function') {
    return {
      ok: false,
      reason: 'acl_store_unavailable',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId,
      ownerSession,
    };
  }
  let nodes;
  try {
    nodes = await store.listAgentNodes();
  } catch (error) {
    if (roomSweepSignal()?.aborted) throw error;
    return {
      ok: false,
      reason: 'acl_store_read_failed',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId,
      ownerSession,
    };
  }
  const nodeMap = new Map((Array.isArray(nodes) ? nodes : []).map((n) => [n.agentId, n]));
  const ownerNode = nodeMap.get(ownerHostId);
  if (!ownerNode || ownerNode.enabled === false || ownerNode.disabled === true || ownerNode.revokedAt) {
    return {
      ok: false,
      reason: 'owner_host_revoked',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId,
      ownerSession,
    };
  }
  const boundTargets = [...new Set([
    ...(Array.isArray(order?.targetHostIds) ? order.targetHostIds : []),
    ...Object.keys(order?.nodes || {}),
    order?.targetHostId,
  ].filter(Boolean))];
  for (const tid of boundTargets) {
    const tNode = nodeMap.get(tid);
    if (!tNode || tNode.enabled === false || tNode.disabled === true || tNode.revokedAt) {
      return {
        ok: false,
        reason: 'target_host_revoked',
        ownerSessionId: ownerSession.sessionId,
        ownerMemberId,
        ownerSession,
      };
    }
  }
  try {
    const allowed = ownerSession.isSuperMaster
      ? await canAccessLeadTriage(store, member, ownerSession, order, nodeMap)
      : (canMemberAccessSession(member, ownerSession, ownerNode, nodeMap)
        && await canAccessWorkOrderTargets(store, member, order, nodeMap));
    if (!allowed) {
      return {
        ok: false,
        reason: 'owner_acl_denied',
        ownerSessionId: ownerSession.sessionId,
        ownerMemberId,
        ownerSession,
      };
    }
  } catch (error) {
    if (roomSweepSignal()?.aborted) throw error;
    return {
      ok: false,
      reason: 'owner_acl_error',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId,
      ownerSession,
    };
  }
  return {
    ok: true,
    reason: 'authorized',
    ownerSessionId: ownerSession.sessionId,
    ownerMemberId,
    ownerSession,
  };
}

function buildCompletionSettlementPatch(latest, receipt, at) {
  const stage = activeExecutionStage(latest);
  const receiptSha = receipt?.headSha && SHA_RE.test(String(receipt.headSha))
    ? String(receipt.headSha)
    : '';
  const basePatch = receiptSha ? { headSha: receiptSha } : {};

  // Never corrupt verifying/merging/triage contracts by overwriting stage-owned fields.
  if (stage === 'verifying' || stage === 'verifying_serial' || stage === 'merging' || stage === 'triage') {
    return basePatch;
  }

  const targetIds = Array.isArray(latest.targetHostIds) && latest.targetHostIds.length
    ? latest.targetHostIds
    : Object.keys(latest.nodes || {});

  if (stage === 'append') {
    const appends = Array.isArray(latest.appends) ? latest.appends.map((a) => (a ? { ...a } : a)) : [];
    let settled = false;
    for (let i = 0; i < appends.length; i += 1) {
      const append = appends[i];
      if (!append || !['queued', 'running', 'retrying'].includes(append.status)) continue;
      if ((receipt?.turnId && append.turnId === String(receipt.turnId))
        || (receipt?.appendId && append.appendId === String(receipt.appendId))
        || (!receipt?.turnId && !receipt?.appendId)) {
        appends[i] = { ...append, status: 'completed', completedAt: append.completedAt || at };
        settled = true;
      }
    }
    if (!settled) return basePatch;
    return {
      ...basePatch,
      appends,
      status: deriveWorkOrderStatus(latest.nodes || {}, targetIds, appends),
    };
  }

  // Main execution stage: settle matching running node(s) so nodes and derived status stay consistent.
  const nodes = latest.nodes && typeof latest.nodes === 'object' ? { ...latest.nodes } : {};
  let settledAny = false;
  for (const [hid, node] of Object.entries(nodes)) {
    if (!node || node.status !== 'running') continue;
    const matchesNode = (receipt?.hostId && hid === String(receipt.hostId))
      || (receipt?.turnId && node.turnId === String(receipt.turnId))
      || Boolean(receipt?.deploymentSha || receipt?.mergeCommitSha)
      || (!receipt?.hostId && !receipt?.turnId);
    if (matchesNode) {
      nodes[hid] = { ...node, status: 'completed', completedAt: node.completedAt || at };
      settledAny = true;
    }
  }
  if (!settledAny && Object.keys(nodes).length === 0) {
    return { ...basePatch, status: 'completed' };
  }
  const derived = Object.keys(nodes).length
    ? deriveWorkOrderStatus(nodes, targetIds, latest.appends)
    : 'completed';
  return {
    ...basePatch,
    ...(settledAny ? { nodes } : {}),
    status: derived,
  };
}

function appendBounded(list, item, maxLen) {
  const next = Array.isArray(list) ? list.slice(-(maxLen - 1)) : [];
  next.push(item);
  return next;
}

function mergeEvidenceGaps(existing = [], additions = []) {
  const set = new Set((Array.isArray(existing) ? existing : []).filter((v) => typeof v === 'string' && v));
  for (const gap of Array.isArray(additions) ? additions : []) {
    if (typeof gap === 'string' && gap) set.add(gap);
  }
  return [...set].slice(0, 8);
}

async function enterInconclusiveState({
  store,
  room,
  order,
  reason = 'evidence_incomplete',
  evidenceGaps = ['terminal_outcome_proof'],
  adapterType = '',
  rejectedReceipt = null,
  nowMs = Date.now(),
  windowMs = DEFAULT_INCONCLUSIVE_WINDOW_MS,
  maxAttempts = DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS,
  authorizeOwner = null,
}) {
  if (!store || !order || isClosedForSweep(order)) return { workOrder: order, entered: false };
  const owner = await resolveWorkOrderOwner(store, room, order, authorizeOwner);
  const ownerSessionId = owner.ownerSessionId || order.dispatchedBySuperMasterSessionId || order.roomId || '';
  const ownerMemberId = owner.ownerMemberId || room?.memberId || '';
  const gen = workOrderGeneration(order);
  const at = isoAt(nowMs);
  const effectiveWindowMs = Math.max(60_000, Number(windowMs) || DEFAULT_INCONCLUSIVE_WINDOW_MS);
  const effectiveMaxAttempts = Math.max(1, Number(maxAttempts) || DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS);

  const saved = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => {
    if (isClosedForSweep(latest)) return { abort: true };
    const latestGen = workOrderGeneration(latest);
    if (latestGen.key !== gen.key) return { abort: true };
    const prior = latest.inconclusiveState;
    const sameGen = prior && prior.generationKey === gen.key;
    if (sameGen && [
      INCONCLUSIVE_STATUSES.RESOLVED_COMPLETED,
      INCONCLUSIVE_STATUSES.RESOLVED_SAFE_TO_COMPENSATE,
      INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED,
    ].includes(prior.status)) {
      if (!rejectedReceipt) return { abort: true };
      const rejectedReceipts = appendBounded(prior.rejectedReceipts, {
        turnId: redact(String(rejectedReceipt.turnId || ''), 64),
        batchAttempt: Number(rejectedReceipt.batchAttempt || 0),
        verificationRunId: redact(String(rejectedReceipt.verificationRunId || ''), 64),
        reason: redact(String(rejectedReceipt.reason || 'stale_receipt'), 80),
        at,
      }, MAX_REJECTED_RECEIPTS);
      return { patch: { inconclusiveState: { ...prior, rejectedReceipts } }, result: { entered: false, recordedRejection: true } };
    }

    const openedAt = sameGen && prior.openedAt ? prior.openedAt : at;
    const deadlineAt = sameGen && prior.deadlineAt ? prior.deadlineAt : isoAt(nowMs + effectiveWindowMs);
    const nextCheckAt = sameGen && prior.nextCheckAt ? prior.nextCheckAt : at;
    const rejectedReceipts = rejectedReceipt
      ? appendBounded(sameGen ? prior.rejectedReceipts : [], {
        turnId: redact(String(rejectedReceipt.turnId || ''), 64),
        batchAttempt: Number(rejectedReceipt.batchAttempt || 0),
        verificationRunId: redact(String(rejectedReceipt.verificationRunId || ''), 64),
        reason: redact(String(rejectedReceipt.reason || 'stale_receipt'), 80),
        at,
      }, MAX_REJECTED_RECEIPTS)
      : (sameGen && Array.isArray(prior.rejectedReceipts) ? prior.rejectedReceipts : []);

    const nextState = {
      status: INCONCLUSIVE_STATUSES.INCONCLUSIVE,
      reason: String(reason || (sameGen ? prior.reason : 'evidence_incomplete')),
      evidenceGaps: mergeEvidenceGaps(sameGen ? prior.evidenceGaps : [], evidenceGaps),
      ownerSessionId: ownerSessionId || (sameGen ? prior.ownerSessionId : ''),
      ownerMemberId: ownerMemberId || (sameGen ? prior.ownerMemberId : ''),
      workOrderId: gen.workOrderId,
      roomId: gen.roomId,
      generationKey: gen.key,
      batchAttempt: gen.batchAttempt,
      turnId: gen.activeTurnIds[0] || '',
      adapterType: String(adapterType || (sameGen ? prior.adapterType : '') || ''),
      openedAt,
      lastCheckedAt: sameGen ? (prior.lastCheckedAt || '') : '',
      nextCheckAt,
      deadlineAt,
      attempts: sameGen ? Number(prior.attempts || 0) : 0,
      maxAttempts: sameGen ? Number(prior.maxAttempts || effectiveMaxAttempts) : effectiveMaxAttempts,
      checkedSources: sameGen && Array.isArray(prior.checkedSources) ? prior.checkedSources : [],
      rejectedReceipts,
      exhaustedAt: '',
      disposition: sameGen ? (prior.disposition || '') : '',
      nextAction: 'readonly_evidence_probe',
      lastAuthoritativeEventAt: sameGen ? (prior.lastAuthoritativeEventAt || '') : '',
      lastAuthoritativeSeq: sameGen ? Number(prior.lastAuthoritativeSeq || 0) : 0,
    };
    return {
      patch: {
        inconclusiveState: nextState,
      },
      result: { entered: !sameGen || prior.status !== INCONCLUSIVE_STATUSES.INCONCLUSIVE },
    };
  });

  return { workOrder: saved.workOrder || order, entered: Boolean(saved.result?.entered), result: saved.result };
}

async function recordIncomingWorkOrderReceipt({
  store,
  room = null,
  order,
  receipt,
  nowMs = Date.now(),
  windowMs = DEFAULT_INCONCLUSIVE_WINDOW_MS,
  maxAttempts = DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS,
  authorizeOwner = null,
}) {
  const verdict = validateReceiptGeneration(order, receipt, nowMs);
  if (!verdict.trusted) {
    const res = await enterInconclusiveState({
      store,
      room,
      order,
      reason: 'stale_or_out_of_order_receipt',
      evidenceGaps: ['current_generation_terminal_proof'],
      rejectedReceipt: { ...receipt, reason: verdict.reason },
      nowMs,
      windowMs,
      maxAttempts,
      authorizeOwner,
    });
    return { accepted: false, verdict, workOrder: res.workOrder };
  }

  const gen = workOrderGeneration(order);
  const at = isoAt(nowMs);
  const saved = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => {
    if (isClosedForSweep(latest)) return { abort: true };
    if (workOrderGeneration(latest).key !== gen.key) return { abort: true };
    const recheck = validateReceiptGeneration(latest, receipt, nowMs);
    if (!recheck.trusted) return { abort: true };
    const prior = currentInconclusiveState(latest);
    const eventAt = recheck.observedAt || at;
    const eventSeq = Math.max(Number(prior?.lastAuthoritativeSeq || 0), recheck.seq || 0);
    if (recheck.outcome === 'completed') {
      const settlement = buildCompletionSettlementPatch(latest, receipt, at);
      const patch = {
        ...settlement,
        ...(prior ? {
          inconclusiveState: {
            ...prior,
            status: INCONCLUSIVE_STATUSES.RESOLVED_COMPLETED,
            evidenceGaps: [],
            nextCheckAt: '',
            lastCheckedAt: at,
            disposition: 'converged_completed',
            nextAction: 'none',
            lastAuthoritativeEventAt: eventAt,
            lastAuthoritativeSeq: eventSeq,
          },
        } : {}),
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
      };
      return { patch, result: { accepted: true, outcome: 'completed' } };
    }
    if (recheck.outcome === 'in_flight') {
      const nextInc = prior ? {
        ...prior,
        disposition: 'converged_in_flight',
        lastCheckedAt: at,
        lastAuthoritativeEventAt: eventAt,
        lastAuthoritativeSeq: eventSeq,
      } : undefined;
      return {
        patch: { ...(nextInc ? { inconclusiveState: nextInc } : {}) },
        result: { accepted: true, outcome: 'in_flight' },
      };
    }
    return {
      patch: {
        ...(prior ? {
          inconclusiveState: {
            ...prior,
            lastCheckedAt: at,
            lastAuthoritativeEventAt: eventAt,
            lastAuthoritativeSeq: eventSeq,
          },
        } : {}),
      },
      result: { accepted: true, outcome: recheck.outcome },
    };
  });

  return {
    accepted: Boolean(saved.result?.accepted),
    verdict,
    outcome: saved.result?.outcome || verdict.outcome,
    workOrder: saved.workOrder || order,
  };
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

function isUndispatchedStageAction(order) {
  return isUndispatchedQueuedBlocked(order)
    || isUndispatchedLeadTriage(order)
    || isUndispatchedReworkPending(order)
    || isUndispatchedPendingVerification(order);
}

async function defaultReadDispatchEvidence({ store, room, order, generation, nowMs }) {
  if (isUndispatchedQueuedBlocked(order)) {
    return { status: 'ok', signal: 'not_executed', zeroSideEffect: true, detail: 'queued_blocked_never_dispatched' };
  }
  if (isUndispatchedLeadTriage(order)) {
    return { status: 'ok', signal: 'not_executed', zeroSideEffect: true, detail: 'lead_triage_never_dispatched' };
  }
  if (isUndispatchedReworkPending(order)) {
    return { status: 'ok', signal: 'not_executed', zeroSideEffect: true, detail: 'rework_pending_never_dispatched' };
  }
  if (isUndispatchedPendingVerification(order)) {
    return { status: 'ok', signal: 'not_executed', zeroSideEffect: true, detail: 'verification_trigger_never_dispatched' };
  }
  const stage = activeExecutionStage(order);
  const activeAppend = stage === 'append' ? (order.appends || []).find((append) => isActiveAppend(append)) : null;
  const hostId = stage === 'verifying'
    ? String(order.verifierHostId || primaryTargetHostId(order))
    : (stage === 'verifying_serial'
      ? String(order.verificationSerial?.hostId || (room?.isSuperMaster ? room.hostId : '') || '')
      : (stage === 'triage'
        ? String(order.triageParentHostId || (room?.isSuperMaster ? room.hostId : '') || '')
        : (stage === 'append' && activeAppend?.targetHostId
          ? String(activeAppend.targetHostId)
          : primaryTargetHostId(order))));
  const turnId = generation.activeTurnIds[0] || '';

  if (hostId && turnId && typeof store.getPendingTurn === 'function') {
    const pending = await store.getPendingTurn(hostId, turnId);
    if (pending) {
      const expiresMs = parseTimeMs(pending.expiresAt);
      if (!Number.isFinite(expiresMs) || expiresMs > nowMs) {
        return { status: 'ok', signal: 'in_flight', detail: 'pending_turn_queued_on_host', turnId };
      }
      return { status: 'missing', signal: 'unknown', detail: 'pending_turn_expired_unconfirmed', turnId };
    }
  }

  // Never treat a pre-verification/pre-merge worker receipt as proof of a later verification/merge/triage stage.
  if (stage === 'merging' || stage === 'verifying' || stage === 'verifying_serial' || stage === 'triage') {
    return { status: 'missing', signal: 'unknown', detail: `awaiting_${stage}_evidence` };
  }

  if (stage === 'append') {
    const activeAppend = (order.appends || []).find((append) => isActiveAppend(append));
    if (activeAppend && typeof store.getInsertedMessage === 'function') {
      const appendReceipt = await findStoredAppendReceipt(store, order, activeAppend);
      if (appendReceipt) {
        return {
          status: 'ok',
          receipt: {
            ...appendReceipt,
            roomId: order.roomId,
            workOrderId: order.workOrderId,
            batchAttempt: generation.batchAttempt,
            appendId: activeAppend.appendId,
            turnId: activeAppend.turnId,
            hostId: activeAppend.targetHostId || hostId,
            observedAt: appendReceipt.createdAt,
          },
          detail: 'stored_append_receipt',
        };
      }
    }
    return { status: 'missing', signal: 'unknown', detail: 'no_stored_append_receipt' };
  }

  const execSessionId = order.nodes?.[hostId]?.execSessionId || '';
  if (execSessionId && turnId && typeof store.getInsertedMessage === 'function') {
    const mainReceipt = await getMainReceipt(store, execSessionId, turnId);
    if (mainReceipt) {
      return {
        status: 'ok',
        receipt: {
          ...mainReceipt,
          roomId: order.roomId,
          workOrderId: order.workOrderId,
          batchAttempt: generation.batchAttempt,
          turnId,
          hostId,
          observedAt: mainReceipt.createdAt,
        },
        detail: 'stored_main_receipt',
      };
    }
  }

  return { status: 'missing', signal: 'unknown', detail: 'no_stored_dispatch_or_terminal_receipt' };
}

async function defaultReadHostEvidence({ store, room, order, generation, hostMap, isHostOnline, nowMs }) {
  if (isUndispatchedStageAction(order)) {
    return { status: 'ok', signal: 'not_executed', zeroSideEffect: true, detail: 'stage_action_not_dispatched_to_host' };
  }
  const stage = activeExecutionStage(order);
  const runningAppend = stage === 'append' ? (order.appends || []).find((a) => a?.status === 'running') : null;
  let hostId = primaryTargetHostId(order);
  let execSessionId = order.nodes?.[hostId]?.execSessionId || '';
  if (stage === 'verifying') {
    hostId = String(order.verifierHostId || hostId);
    execSessionId = String(order.verifierSessionId || '');
  } else if (stage === 'verifying_serial') {
    hostId = String(order.verificationSerial?.hostId || (room?.isSuperMaster ? room.hostId : '') || '');
    execSessionId = String(order.verificationSerial?.sessionId || '');
  } else if (stage === 'append') {
    const activeAppend = runningAppend || (order.appends || []).find(isActiveAppend);
    if (activeAppend) ({ hostId, sessionId: execSessionId } = appendTarget(order, activeAppend));
  } else if (stage === 'triage') {
    hostId = String(order.triageParentHostId || (room?.isSuperMaster ? room.hostId : '') || '');
    execSessionId = order.verificationStatus === LEAD_TRIAGE_INCOMPLETE
      ? String(order.triageParentSessionId || '')
      : String(order.triageWakeSessionId || order.triageParentSessionId || '');
  }
  if (!hostId) return { status: 'missing', signal: 'unknown', detail: 'no_target_host' };
  const host = hostMap?.get(hostId) || null;
  if (!host) return { status: 'unreadable', signal: 'unknown', detail: 'host_record_unavailable', hostId };
  const online = typeof isHostOnline === 'function' ? Boolean(isHostOnline(host, nowMs)) : Boolean(host.online);
  const adapterType = String(host.adapterType || 'unknown');
  if (!online) {
    return { status: 'unreadable', signal: 'unknown', detail: `host_offline:${adapterType}`, hostId, adapterType };
  }

  const turnId = runningAppend?.turnId || generation.activeTurnIds[0] || '';
  const reported = reportedTurnState(host, turnId, nowMs);
  if (reported === 'stalled') {
    return { status: 'ok', signal: 'unknown', detail: `host_turn_stalled:${adapterType}`, hostId, adapterType };
  }
  if (reported === 'active') {
    return { status: 'ok', signal: 'in_flight', detail: `host_heartbeat_turn_active:${adapterType}`, hostId, adapterType };
  }
  if (execSessionId && turnId && typeof store.getSession === 'function') {
    const execSession = await store.getSession(execSessionId);
    if (execSession && runningAppend) {
      const reason = appendOrphanReason(runningAppend, host, nowMs);
      // A lost turn may already have produced side effects; this is not proof of non-execution.
      if (reason) return { status: 'ok', signal: 'unknown', detail: `append_orphaned:${reason}`, hostId, adapterType };
    }
    if (reported === 'unknown' && (execSession?.queueActiveTurns?.[turnId] || execSession?.superMasterActiveTurns?.[turnId])) {
      return { status: 'ok', signal: 'in_flight', detail: `host_turn_active:${adapterType}`, hostId, adapterType };
    }
  }
  return { status: 'ok', signal: 'unknown', detail: `host_online_turn_absent:${adapterType}`, hostId, adapterType };
}

async function defaultReadCiEvidence({ order, generation, nowMs, signal }) {
  const repo = order.mergeState?.repo
    || order.deliveryEvidence?.repo
    || order.verificationPrecheck?.prReady?.repo
    || '';
  const prNumber = Number(
    order.mergeState?.prNumber
    || order.deliveryEvidence?.prNumber
    || order.verificationPrecheck?.prReady?.prNumber
    || order.prNumber
    || 0,
  );
  const headSha = String(
    order.mergeState?.headSha
    || order.deliveryEvidence?.headSha
    || generation.headSha
    || '',
  );
  if (!repo || !Number.isSafeInteger(prNumber) || prNumber < 1 || !/^[0-9a-f]{40}$/i.test(headSha)) {
    return { status: 'not_applicable', signal: 'none', detail: 'no_bound_pr_or_sha' };
  }
  // Never issue live network reads if mergeState already owns GitHub merge reconciliation
  // or if no explicit PR/CI check is needed without an injected reader.
  if (order.mergeState && !currentInconclusiveState(order)) {
    return { status: 'not_applicable', signal: 'none', detail: 'delegated_to_merge_reconciler' };
  }
  const reader = createGitHubIssueReader(repo, { signal });
  if (order.mergeState?.dispatchedAt) {
    const receipt = await reader.readMergeReceipt({ prNumber, headSha, dispatchedAt: order.mergeState.dispatchedAt }, nowMs);
    if (receipt.mergeCommitSha) {
      return {
        status: 'ok',
        receipt: {
          roomId: order.roomId,
          workOrderId: order.workOrderId,
          batchAttempt: generation.batchAttempt,
          headSha,
          mergeCommitSha: receipt.mergeCommitSha,
          mergedAt: receipt.mergedAt,
          merged: true,
          outcome: 'completed',
        },
        detail: 'github_merge_confirmed',
      };
    }
    const unavailable = receipt.reason === 'github_unavailable';
    return {
      status: unavailable ? 'unreadable' : 'missing',
      signal: 'unknown',
      detail: receipt.reason || 'merge_unconfirmed',
    };
  }
  const check = await reader.verifyPremerge({ prNumber, headSha });
  if (check.status === 'pending') {
    return { status: 'ok', signal: 'in_flight', detail: 'github_ci_pending' };
  }
  if (check.status === 'passed') {
    return { status: 'ok', signal: 'ci_passed', detail: 'github_ci_passed' };
  }
  const unavailable = /unavailable|rate-limited/i.test(String(check.reason || ''));
  return {
    status: unavailable ? 'unreadable' : 'missing',
    signal: 'unknown',
    detail: redact(String(check.reason || 'ci_not_confirmed'), 120),
  };
}

async function probeWorkOrderEvidence({
  store,
  room,
  order,
  generation,
  hostMap,
  isHostOnline,
  evidenceReaders = {},
  nowMs = Date.now(),
  signal = null,
}) {
  const at = isoAt(nowMs);
  const sources = [
    {
      name: 'dispatch_queue',
      gap: 'dispatch_receipt',
      run: evidenceReaders.readDispatchEvidence || defaultReadDispatchEvidence,
    },
    {
      name: 'host_status',
      gap: 'host_execution_status',
      run: evidenceReaders.readHostEvidence || defaultReadHostEvidence,
    },
    {
      name: 'ci_status',
      gap: 'ci_status',
      run: evidenceReaders.readCiEvidence || (evidenceReaders.enableLiveGithubReads ? defaultReadCiEvidence : null),
    },
    {
      name: 'deployment_status',
      gap: 'deployment_status',
      run: evidenceReaders.readDeploymentEvidence || null,
    },
  ];

  const checkedSources = [];
  const rejectedReceipts = [];
  const gaps = [];
  let confirmedCompleted = false;
  let confirmedInFlight = false;
  let affirmativeNotExecuted = false;
  let anyUnreadableOrDenied = false;
  let anyExternalSideEffect = false;
  let anyConflictOrUnknown = false;
  let latestEventAt = '';
  let latestEventSeq = 0;
  let detectedAdapterType = '';
  let completedReceipt = null;
  let lastErrorReason = '';

  for (const src of sources) {
    if (typeof src.run !== 'function') continue;
    let outcome;
    try {
      outcome = await src.run({ store, room, order, generation, hostMap, isHostOnline, nowMs, signal });
    } catch (error) {
      if (roomSweepSignal()?.aborted) throw error;
      const isProbeTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      const code = Number(error?.status || error?.statusCode || 0);
      const denied = !isProbeTimeout && (code === 401 || code === 403
        || /permission|forbidden|unauthorized|denied/i.test(String(error?.message || '')));
      anyUnreadableOrDenied = true;
      lastErrorReason = denied ? 'permission_denied' : 'source_unreadable';
      gaps.push(denied ? `${src.gap}:permission_denied` : src.gap);
      checkedSources.push({
        source: src.name,
        status: denied ? 'permission_denied' : 'unreadable',
        detail: isProbeTimeout ? 'probe_timeout' : redact(error?.message || String(error), 120),
        at,
      });
      continue;
    }

    if (!outcome || outcome.status === 'not_applicable') continue;
    if (outcome.adapterType && !detectedAdapterType) detectedAdapterType = String(outcome.adapterType);

    if (outcome.status === 'permission_denied' || outcome.permissionDenied === true) {
      anyUnreadableOrDenied = true;
      lastErrorReason = 'permission_denied';
      gaps.push(`${src.gap}:permission_denied`);
      checkedSources.push({
        source: src.name,
        status: 'permission_denied',
        detail: redact(String(outcome.detail || 'permission_denied'), 120),
        at,
      });
      continue;
    }

    if (outcome.status === 'unreadable' || outcome.unreadable === true) {
      anyUnreadableOrDenied = true;
      lastErrorReason = lastErrorReason || 'source_unreadable';
      gaps.push(src.gap);
      checkedSources.push({
        source: src.name,
        status: 'unreadable',
        detail: redact(String(outcome.detail || 'unreadable'), 120),
        at,
      });
      continue;
    }

    if (outcome.receipt) {
      const checked = validateReceiptGeneration(order, outcome.receipt, nowMs);
      if (!checked.trusted) {
        anyConflictOrUnknown = true;
        rejectedReceipts.push({
          turnId: redact(String(outcome.receipt.turnId || ''), 64),
          batchAttempt: Number(outcome.receipt.batchAttempt || 0),
          verificationRunId: redact(String(outcome.receipt.verificationRunId || ''), 64),
          reason: checked.reason,
          at,
        });
        gaps.push('current_generation_terminal_proof');
        checkedSources.push({
          source: src.name,
          status: 'stale_generation',
          detail: checked.reason,
          at,
        });
        continue;
      }
      if (checked.observedAt && (!latestEventAt || checked.observedAt > latestEventAt)) {
        latestEventAt = checked.observedAt;
      }
      if (checked.seq > latestEventSeq) latestEventSeq = checked.seq;
      if (checked.outcome === 'completed') {
        confirmedCompleted = true;
        completedReceipt = outcome.receipt;
      } else if (checked.outcome === 'in_flight') {
        confirmedInFlight = true;
      } else if (checked.outcome === 'not_executed') {
        affirmativeNotExecuted = true;
      } else {
        anyConflictOrUnknown = true;
        gaps.push(src.gap);
      }
      checkedSources.push({
        source: src.name,
        status: 'ok',
        detail: redact(String(outcome.detail || checked.outcome), 120),
        at,
      });
      continue;
    }

    const sig = String(outcome.signal || '').toLowerCase();
    if (sig === 'completed' || outcome.confirmedCompleted === true) {
      confirmedCompleted = true;
      completedReceipt = outcome;
    } else if (sig === 'in_flight' || sig === 'pending' || outcome.inFlight === true) {
      confirmedInFlight = true;
    } else if (sig === 'not_executed' || outcome.confirmedNotExecuted === true || outcome.zeroSideEffect === true) {
      affirmativeNotExecuted = true;
    } else if (sig === 'ci_passed' || sig === 'external_activity') {
      anyExternalSideEffect = true;
      gaps.push(src.gap);
    } else {
      anyConflictOrUnknown = true;
      gaps.push(src.gap);
    }

    checkedSources.push({
      source: src.name,
      status: outcome.status || 'ok',
      detail: redact(String(outcome.detail || sig || 'observed'), 120),
      at,
    });
  }

  let verdict = 'inconclusive';
  if (confirmedCompleted) {
    verdict = 'confirmed_completed';
  } else if (confirmedInFlight) {
    verdict = 'confirmed_in_flight';
  } else if (affirmativeNotExecuted && !anyUnreadableOrDenied && !anyExternalSideEffect
    && !anyConflictOrUnknown && gaps.length === 0) {
    verdict = 'confirmed_not_executed';
  }

  return {
    verdict,
    evidenceGaps: verdict === 'confirmed_completed' || verdict === 'confirmed_not_executed'
      ? []
      : mergeEvidenceGaps(
        verdict === 'confirmed_in_flight' ? ['terminal_outcome_pending'] : ['terminal_outcome_proof'],
        gaps,
      ),
    checkedSources: checkedSources.slice(-MAX_CHECKED_SOURCES),
    rejectedReceipts: rejectedReceipts.slice(-MAX_REJECTED_RECEIPTS),
    latestEventAt,
    latestEventSeq,
    detectedAdapterType,
    completedReceipt,
    errorReason: lastErrorReason,
  };
}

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
  if (!store || !order || isClosedForSweep(order)) {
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
  if (!store || !order || isClosedForSweep(order)) {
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
    if (!order || !order.workOrderId || seenIds.has(order.workOrderId)) return;
    seenIds.add(order.workOrderId);
    if (!resolvedHostMap && typeof getHostMap === 'function' && isHighPriorityWorkOrder(order)
      && !isClosedForSweep(order)) {
      resolvedHostMap = await getHostMap();
    }
    const meta = classifyDueWorkOrder(order, nowMs, resolvedHostMap, isHostOnline, room);
    if (Object.hasOwn(stateCounts, meta.state)) {
      stateCounts[meta.state] += 1;
    }
    if (meta.isPriorityDue) {
      dueById.set(order.workOrderId, { order, meta });
    }
    if (meta.isTrackedPriority) {
      trackedById.add(order.workOrderId);
    }
  };

  // Pass 1a: Individually read previously tracked due IDs so page-1 faults cannot hide known P0s.
  const trackedIds = Array.isArray(room?.dueSweep?.trackedDueIds) ? room.dueSweep.trackedDueIds : [];
  for (const wid of trackedIds.slice(0, DEFAULT_MAX_TRACKED_DUE_IDS)) {
    checkDeadline?.();
    if (!wid || typeof store.getWorkOrder !== 'function') continue;
    try {
      const order = await store.getWorkOrder(room.sessionId, wid);
      if (order) await inspectOrder(order);
    } catch (error) {
      if (abortSignal?.aborted) throw error;
      // Preserve transiently unreadable tracked due IDs rather than silently wiping them.
      unreadableTrackedIds.push(wid);
      onError?.({
        roomId: redact(room.sessionId, 100),
        workOrderId: redact(wid, 100),
        error: redact(error?.message || String(error), 240),
        stage: 'tracked_due_read',
      });
    }
  }

  // Pass 1b: Single-pass keyset scan across pages to discover newly due / tail-page P0s
  // while buffering both the resumable regular slice and independent 15-minute handoff slice.
  let afterId = '';
  let scanReachedEnd = false;
  const collectHandoff = typeof handoffAfterOrderId === 'string' && handoffLimit > 0;
  for (let pageIndex = 0; pageIndex < maxDiscoveryPages; pageIndex += 1) {
    checkDeadline?.();
    const page = await listWorkOrdersPageIsolated(store, room.sessionId, pageSize, {
      sweepAfterId: afterId,
      abortSignal,
      onError,
    });
    if (page.failed) anyPageFailed = true;
    for (const order of page.orders) {
      await inspectOrder(order);
      if (order.workOrderId > regularAfterOrderId) {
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
    if (!page.hasMore || page.lastId <= afterId) {
      scanReachedEnd = !page.failed;
      break;
    }
    afterId = page.lastId;
  }
  if (!scanReachedEnd) bufferedRegularComplete = false;

  const dueCandidates = [...dueById.values()].sort(compareDueCandidates);
  const nextTrackedSet = new Set(dueCandidates.map((entry) => entry.order.workOrderId));
  for (const wid of trackedById) nextTrackedSet.add(wid);
  for (const wid of unreadableTrackedIds) {
    if (!seenIds.has(wid)) nextTrackedSet.add(wid);
  }
  const nextTrackedIds = [...nextTrackedSet].slice(0, DEFAULT_MAX_TRACKED_DUE_IDS);
  return {
    dueCandidates,
    stateCounts,
    nextTrackedIds,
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
  }, { preserveUpdatedAt: true }).catch(() => {});
}

module.exports = {
  canRecoverRunningAppend,
  DUE_SWEEP_PAGE_SIZE,
  DEFAULT_RESERVED_DUE_CAPACITY,
  DEFAULT_MAX_DUE_PER_TICK,
  DEFAULT_REGULAR_ACTIVE_BUDGET,
  DEFAULT_MAX_DISCOVERY_PAGES,
  DEFAULT_INCONCLUSIVE_WINDOW_MS,
  DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS,
  DEFAULT_INCONCLUSIVE_BACKOFF_BASE_MS,
  DEFAULT_SLA_RECOVERY_WINDOW_MS,
  DEFAULT_SLA_RECOVERY_BUDGET,
  DEFAULT_P0_SLA_MS,
  WORK_ORDER_SWEEP_STATES,
  INCONCLUSIVE_STATUSES,
  TERMINAL_SLA_RECOVERY_STATUSES,
  isClosedForSweep,
  extractWorkOrderPriority,
  isHighPriorityWorkOrder,
  isP0WorkOrder,
  classifyWorkOrderSweepState,
  activeExecutionStage,
  hasActiveSerialVerification,
  workOrderGeneration,
  currentInconclusiveState,
  currentSlaRecovery,
  validateReceiptGeneration,
  resolveSlaDeadlineMs,
  isSlaBreached,
  isInconclusiveDue,
  isHandoffReadInconclusive,
  classifyDueWorkOrder,
  compareDueCandidates,
  resolveWorkOrderOwner,
  enterInconclusiveState,
  reserveHandoffReadRetry,
  recordIncomingWorkOrderReceipt,
  probeWorkOrderEvidence,
  reconcileInconclusiveWorkOrder,
  reconcileSlaOverdueWorkOrder,
  listWorkOrdersPageIsolated,
  collectDuePriorityCandidates,
  persistDueSweepState,
};
