'use strict';

const { createHash } = require('node:crypto');
const { deliveryAppends, deriveWorkOrderStatus, detectBlockedWorkOrderReply } = require('./workOrders');

const isActiveAppend = (append) => ['queued', 'running'].includes(append?.status);

function appendTarget(order, append) {
  const hostId = append.targetHostId || (order.targetHostIds || Object.keys(order.nodes || {}))[0];
  return { hostId, sessionId: append.execSessionId || order.nodes?.[hostId]?.execSessionId };
}

function findBoundAppend(order, hostId, sessionId, turnId) {
  return turnId && order?.appends?.find((append) => {
    if (append?.turnId !== turnId) return false;
    const target = appendTarget(order, append);
    return target.hostId === hostId && target.sessionId === sessionId;
  });
}

function appendReceiptId(turnId) {
  return `m_wa_${createHash('sha256').update(turnId).digest('hex').slice(0, 40)}`;
}

function readAppendOutcome(message) {
  const content = String(message.content || '');
  const failed = message.role === 'system' || ['failed', 'cancelled', 'stopped'].includes(message.status);
  const blocked = failed ? null : detectBlockedWorkOrderReply(content, message.status);
  return {
    status: failed ? 'failed' : blocked?.blocked ? 'blocked' : 'completed',
    completedAt: message.createdAt,
    resultPreview: failed ? '' : content.trim().slice(0, 2400),
    error: failed ? (message.executionError || content || 'Execution failed.').slice(0, 400)
      : blocked?.blocked ? (blocked.reason || content || 'Execution blocked.').slice(0, 400) : '',
    receiptMessageId: message.messageId,
  };
}

function verifiedDelivery(order) {
  if (order.verificationStatus !== 'verified' || (order.status === 'running' && order.acceptedDelivery)) return order.acceptedDelivery;
  return {
    deliveryKey: deliveryKey(order),
    headSha: order.headSha || '',
    evidence: order.verificationEvidence || '',
    verifiedAt: order.verifiedAt || '',
    precheck: order.verificationPrecheck || null,
  };
}

function deliveryKey(order) {
  return `${Number(order.batchAttempt || 1)}:${deliveryAppends(order.appends).length}`;
}

function settleAppend(order, targetAppend, message, hostId, sessionId) {
  if (!isActiveAppend(targetAppend)) return { abort: true };
  const index = order.appends.indexOf(targetAppend);
  const appends = [...order.appends];
  const nodes = { ...order.nodes };
  const node = nodes[hostId];
  const outcome = readAppendOutcome(message);
  const acceptedDelivery = verifiedDelivery(order);
  const isolatedFailure = Boolean(acceptedDelivery && outcome.status !== 'completed' && !targetAppend.rework);
  appends[index] = { ...targetAppend, ...outcome, ...(isolatedFailure ? { isolatedFailure: true } : {}) };

  const sameExecution = (a) => a && appendTarget(order, a).sessionId === sessionId;
  const queued = appends.findIndex((a) => sameExecution(a) && a.status === 'queued');
  let running = appends.find((a) => sameExecution(a) && a.status === 'running');
  const hasRemaining = queued >= 0 || Boolean(running);
  if (queued >= 0 && !running && (!targetAppend.execSessionId || node.status !== 'running')) {
    running = { ...appends[queued], status: 'running', startedAt: appends[queued].startedAt || message.createdAt };
    appends[queued] = running;
  }
  // Rows dispatched before append identity was stored still encode the active turn on the node.
  if (!targetAppend.execSessionId && !isolatedFailure) {
    nodes[hostId] = {
      ...node,
      status: hasRemaining ? 'running' : outcome.status,
      turnId: running?.turnId || node.turnId,
      activeAppendId: running?.appendId || '',
      completedAt: hasRemaining ? node.completedAt : outcome.completedAt,
      effectiveModel: message.effectiveModel || node.effectiveModel || '',
      latestAppendPreview: outcome.resultPreview,
      error: hasRemaining ? '' : outcome.error,
    };
  }
  const status = deriveWorkOrderStatus(nodes, order.targetHostIds, appends);
  const restoreAcceptance = isolatedFailure && status === 'completed'
    && order.verificationStatus === 'pending_delivery' && !order.pendingHumanApproval
    && acceptedDelivery.deliveryKey === deliveryKey({ ...order, appends });
  return {
    patch: {
      nodes, appends, status,
      ...(acceptedDelivery ? { acceptedDelivery } : {}),
      ...(restoreAcceptance ? {
        verificationStatus: 'verified', verificationEvidence: acceptedDelivery.evidence,
        headSha: acceptedDelivery.headSha, verificationPrecheck: acceptedDelivery.precheck,
        verifiedAt: acceptedDelivery.verifiedAt,
      } : {}),
    },
    result: { completedAppend: appends[index], completedAppendIndex: index + 1 },
  };
}

module.exports = { appendReceiptId, appendTarget, findBoundAppend, isActiveAppend, settleAppend, verifiedDelivery };
