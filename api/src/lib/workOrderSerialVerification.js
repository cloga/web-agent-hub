'use strict';

const { deliveryAppends } = require('./workOrders');
const { isLeadTriageHandbackMessage } = require('./leadTriage');
const { hasHumanBoundary } = require('./humanBoundaryGate');

const serialDeliveryParts = (order) => [Number(order.batchAttempt || 1), deliveryAppends(order.appends).length];

function hasPendingVerificationBaseRetry(order) {
  return order?.verificationStatus === 'pending_verification' && Number.isFinite(order.verificationBaseRetry?.notBefore);
}

function canRetryVerificationBase(order) {
  return order?.status === 'completed' && !order.verificationReworkPending
    && !order.stoppedAt && !order.archivedAt && !order.cancelledAt && !order.revokedAt
    && !order.supersededBy && !order.supersededByWorkOrderId && !order.continuationReservation
    && !order.humanApprovedAt && !order.humanResolvedAt && !order.pendingApproval && !hasHumanBoundary(order)
    && !order.humanDecisions?.some((decision) => decision?.status === 'pending')
    && !order.appends?.some((append) => ['running', 'queued', 'retrying'].includes(append?.status));
}

function isVerificationBaseRetryDue(order, nowMs = Date.now()) {
  return hasPendingVerificationBaseRetry(order) && order.verificationBaseRetry.notBefore <= nowMs
    && canRetryVerificationBase(order);
}

function serialSource(actor) {
  const source = actor.sourceMessage;
  return !actor.verifierSession && !actor.reworkIntent && source?.superMasterVerificationMeta && !isLeadTriageHandbackMessage(source)
    && !require('./workOrderFollowup').isFollowupWakeMessage(source)
    ? source : null;
}

function matchesSerialSource(order, actor, source) {
  const meta = source.superMasterVerificationMeta;
  const current = order.verificationSerial;
  if (!current || meta.roomId !== order.roomId || meta.workOrderId !== order.workOrderId) return false;
  // Previously issued triggers used matching deterministic message and turn suffixes.
  const turnId = meta.turnId || (source.messageId?.startsWith('m_verify_') && `t_${source.messageId.slice(2)}`);
  return current.sessionId === actor.superMasterSessionId && current.turnId === turnId
    && (!current.sourceMessageId || current.sourceMessageId === source.messageId)
    && current.deliveryKey === serialDeliveryParts(order).join(':')
    && meta.deliveryKey === current.deliveryKey && order.verificationNotifiedDeliveryKey === current.deliveryKey
    && Date.parse(current.deadlineAt) > Date.now();
}

module.exports = {
  matchesSerialSource, serialDeliveryParts, serialSource,
  hasPendingVerificationBaseRetry, canRetryVerificationBase, isVerificationBaseRetryDue,
};
