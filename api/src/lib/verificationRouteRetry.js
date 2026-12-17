'use strict';

const { sanitizeId, WAITING_VERIFIER, VERIFIER_ROUTE_UNAVAILABLE } = require('./protocol');
const { canRetryVerificationBase, serialDeliveryParts } = require('./workOrderSerialVerification');
const { LEAD_TRIAGE_INCOMPLETE, LEAD_TRIAGE_ROLE, leadTriageFailureKey } = require('./leadTriage');
const { boundPrReady } = require('./workOrderDeliveryEvidence');
const { roomSweepSignal } = require('./roomSweepDeadline');

const ROUTE_BACKOFF_MS = [2, 5, 10, 15].map((minutes) => minutes * 60_000);
const ROUTE_WINDOW_MS = 35 * 60_000;
const TRANSIENT_FAILURE_KEY = /^(?:verify-route:\d+:\d+|verification-base-unavailable:\d+:[^:]*:[^:]*)$/;
const RECOVERY_PAGE_SIZE = 32;

function isVerifierRecoveryOwner(session) {
  return session.isSuperMaster && ![LEAD_TRIAGE_ROLE, 'super_master_verifier'].includes(session.sessionRole);
}

function isWaitingForVerifier(order) {
  return order?.verificationStatus === WAITING_VERIFIER;
}

function canRetryVerifierRoute(order) {
  return canRetryVerificationBase(order) && !order.verificationAutoRestartPending && !order.triageState
    && !order.acceptedDelivery && !order.mergeState && !order.supersededAt
    && !order.leadTriageContinuation && !order.timeoutContinuation?.replacement
    && order.autoArchivedReason !== 'superseded';
}

function isStrandedVerifierRecovery(order, nowMs = Date.now()) {
  if (order?.verificationStatus !== LEAD_TRIAGE_INCOMPLETE || !canRetryVerifierRoute(order)
    || order.verificationRouteRecoveryAttemptedAt
    || order.handoffRecovery?.pendingAttempt
    || Number(order.triageParentHandbackLeaseUntil || 0) > nowMs
    || Number(order.reviewRounds ?? 0) !== 0 || Number(order.reviewMetrics?.reviewRounds ?? 0) !== 0
    || order.verificationHistory?.some((entry) => entry?.verdict || entry?.stage1ShortCircuit
      || entry?.isolatedVerifier || entry?.priorCriticRejection)) return false;
  const history = order.triageHistory;
  if (!Array.isArray(history) || !history.length) return false;
  const currentKeys = new Set([
    `verify-route:${serialDeliveryParts(order).join(':')}`,
    leadTriageFailureKey(order, 'verification-base-unavailable'),
  ]);
  let lastOrigin;
  for (const [index, entry] of history.entries()) {
    if (entry?.roomId !== order.roomId || entry?.workOrderId !== order.workOrderId || entry.recoveryKind) return false;
    if (TRANSIENT_FAILURE_KEY.test(entry.failureKey)) {
      lastOrigin = entry.failureKey;
      continue;
    }
    // An unresolved child result is not a new cause; it must bind to the preceding investigation.
    const prior = history[index - 1];
    if (!prior?.completedSessionId || entry.failureKey !== leadTriageFailureKey(order, `lead-result:${prior.completedSessionId}`)
      || !prior.completedAt || !prior.checkedControlPlanes?.length || !prior.investigationEvidence) return false;
  }
  if (!currentKeys.has(lastOrigin)) return false;
  const candidate = boundPrReady(order);
  return Boolean(candidate?.riskTier && candidate.live_e2e !== null);
}

async function hasActiveVerifierReplacement(store, order, memberId) {
  const abortSignal = roomSweepSignal(AbortSignal.timeout(2500));
  const matches = (ref) => ref?.roomId === order.roomId && ref?.workOrderId === order.workOrderId;
  const containsReplacement = async (roomId) => {
    let after = '';
    while (true) {
      abortSignal.throwIfAborted();
      const page = await store.listWorkOrders(roomId, RECOVERY_PAGE_SIZE, {
        sweepAfterId: after, projection: 'summary', abortSignal,
      });
      abortSignal.throwIfAborted();
      for (const row of page) {
        if (!(row.workOrderId > after)) throw new Error('Invalid verifier replacement ledger cursor.');
        after = row.workOrderId;
        if (!matches(row) && [row.continuationOf, row.pivotRoot].some(matches)
          && !row.stoppedAt && !row.archivedAt && !row.cancelledAt && !row.revokedAt
          && !row.supersededBy && !row.supersededAt && !row.supersededByWorkOrderId
          && row.autoArchivedReason !== 'superseded' && !['stopped', 'superseded'].includes(row.verificationStatus)
          && !['failed', 'stopped', 'superseded', 'cancelled', 'canceled'].includes(row.status)) return true;
      }
      if (page.length < RECOVERY_PAGE_SIZE) return false;
    }
  };
  if (await containsReplacement(order.roomId)) return true;
  let after = '';
  while (true) {
    abortSignal.throwIfAborted();
    const page = await store.listSessionsForMember(memberId, false, {
      sweepAfterId: after, limit: RECOVERY_PAGE_SIZE, abortSignal,
    });
    abortSignal.throwIfAborted();
    for (const session of page) {
      if (!(session.sessionId > after)) throw new Error('Invalid verifier replacement owner cursor.');
      after = session.sessionId;
      if (session.sessionId !== order.roomId && session.memberId === memberId
        && isVerifierRecoveryOwner(session) && await containsReplacement(session.sessionId)) return true;
    }
    if (page.length < RECOVERY_PAGE_SIZE) return false;
  }
}

function canRescheduleVerifier(order, nowMs = Date.now(), hostRecovery = false) {
  return isWaitingForVerifier(order)
    ? canRetryVerifierRoute(order) && order.verificationRouteRetry?.deliveryKey === serialDeliveryParts(order).join(':')
      && Number.isFinite(order.verificationRouteRetry.nextRetryAt)
      && (hostRecovery || order.verificationRouteRetry.nextRetryAt <= nowMs)
    : isStrandedVerifierRecovery(order, nowMs);
}

function isVerifierRouteRetryStalled(order, nowMs) {
  const retry = order.verificationRouteRetry;
  return isWaitingForVerifier(order) && canRescheduleVerifier(order, nowMs)
    && Math.max(retry.deadlineAt, retry.lastFailedAt, retry.nextRetryAt) <= nowMs;
}

function verifierRouteRetryPatch(order, { deliveryKey, reason, exclusions = [], nowMs, stranded = false }) {
  const prior = isWaitingForVerifier(order) ? order.verificationRouteRetry : null;
  const attempts = (prior?.attempts || 0) + 1;
  const waitingSince = prior?.waitingSince ?? nowMs;
  const deadlineAt = waitingSince + ROUTE_WINDOW_MS;
  const delay = ROUTE_BACKOFF_MS[attempts - 1];
  const exhausted = delay === undefined || deadlineAt <= nowMs;
  return {
    verificationStatus: exhausted ? VERIFIER_ROUTE_UNAVAILABLE : WAITING_VERIFIER,
    verificationRouteRetry: {
      deliveryKey, attempts, maxAttempts: ROUTE_BACKOFF_MS.length + 1, waitingSince, deadlineAt,
      nextRetryAt: exhausted ? null : Math.min(deadlineAt, nowMs + delay),
      lastReason: reason, lastFailedAt: nowMs,
      excludedHosts: [...exclusions].sort((a, b) => Number(a.reason === 'offline') - Number(b.reason === 'offline'))
        .slice(0, 8).map(({ hostId, reason }) => ({ hostId: sanitizeId(hostId, 'unknown'), reason })),
    },
    verificationAlertPending: false,
    verificationEvidence: exhausted ? 'Bounded verifier recovery exhausted; no independent review was started.'
      : 'Waiting for an eligible verifier and current review inputs.',
    ...(stranded ? { verificationRouteRecoveryAttemptedAt: new Date(nowMs).toISOString() } : {}),
  };
}

module.exports = {
  WAITING_VERIFIER, VERIFIER_ROUTE_UNAVAILABLE, isWaitingForVerifier, isStrandedVerifierRecovery,
  canRetryVerifierRoute, canRescheduleVerifier, verifierRouteRetryPatch,
  isVerifierRouteRetryStalled, isVerifierRecoveryOwner, hasActiveVerifierReplacement,
};
