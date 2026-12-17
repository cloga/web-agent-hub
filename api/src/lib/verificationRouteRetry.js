'use strict';

const { sanitizeId } = require('./protocol');
const { canRetryVerificationBase, serialDeliveryParts } = require('./workOrderSerialVerification');
const { LEAD_TRIAGE_INCOMPLETE, leadTriageFailureKey } = require('./leadTriage');

const WAITING_VERIFIER = 'waiting_verifier';
const VERIFIER_ROUTE_UNAVAILABLE = 'verification_route_unavailable';
const ROUTE_BACKOFF_MS = [2, 5, 10, 15].map((minutes) => minutes * 60_000);
const ROUTE_WINDOW_MS = 35 * 60_000;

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
    || order.verificationHistory?.some((entry) => entry?.isolatedVerifier || entry?.priorCriticRejection)) return false;
  const history = order.triageHistory;
  if (!Array.isArray(history) || !history.length) return false;
  const currentKeys = new Set([
    `verify-route:${serialDeliveryParts(order).join(':')}`,
    leadTriageFailureKey(order, 'verification-base-unavailable'),
  ]);
  return currentKeys.has(history.at(-1)?.failureKey) && history.every((entry) => (
    (entry?.roomId === order.roomId && entry?.workOrderId === order.workOrderId)
    && /^(?:verify-route:\d+:\d+|verification-base-unavailable:\d+:[^:]*:[^:]*)$/.test(entry.failureKey)
  ));
}

function canRescheduleVerifier(order, nowMs = Date.now(), hostRecovery = false) {
  return isWaitingForVerifier(order)
    ? canRetryVerifierRoute(order) && order.verificationRouteRetry?.deliveryKey === serialDeliveryParts(order).join(':')
      && (hostRecovery || order.verificationRouteRetry.nextRetryAt <= nowMs)
    : isStrandedVerifierRecovery(order, nowMs);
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
};
