'use strict';

const { deliveryAppends } = require('./workOrders');
const { isLeadTriageHandbackMessage } = require('./leadTriage');

const serialDeliveryParts = (order) => [Number(order.batchAttempt || 1), deliveryAppends(order.appends).length];

function serialSource(actor) {
  const source = actor.sourceMessage;
  return !actor.verifierSession && !actor.leadTriageSession && !actor.reworkIntent
    && source?.superMasterVerificationMeta && !isLeadTriageHandbackMessage(source)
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

function isCurrentVerificationReader(order, actor) {
  const meta = actor.sourceMessage?.superMasterVerificationMeta;
  if (!meta || meta.roomId !== order.roomId || meta.workOrderId !== order.workOrderId
    || actor.sourceMessage.role !== 'system'
    || order.stoppedAt || order.supersededBy || order.humanResolvedAt || order.pendingHumanApproval || order.pendingApproval) return false;
  if (actor.verifierSession) return !actor.verifierSession.archivedAt && ['preparing', 'verifying'].includes(order.verificationStatus)
    && meta.verificationRunId === order.verificationRunId && order.verificationRunId === actor.verifierSession.verificationRunId
    && order.verificationDeliveryKey === serialDeliveryParts(order).join(':')
    && order.verifierSessionId === actor.verifierSession.sessionId && order.verifierHostId === actor.hostId;
  const source = serialSource(actor);
  return source && order.verificationStatus === 'pending_verification' && matchesSerialSource(order, actor, source);
}

module.exports = { matchesSerialSource, serialDeliveryParts, serialSource, isCurrentVerificationReader };
