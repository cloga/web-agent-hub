'use strict';

const { createHash } = require('node:crypto');
const { deliveryAppends, deriveWorkOrderStatus, detectBlockedWorkOrderReply } = require('./workOrders');

const isActiveAppend = (append) => ['queued', 'running'].includes(append?.status);

function appendTarget(order, append) {
  const hostId = append.targetHostId || (order.targetHostIds || Object.keys(order.nodes || {}))[0];
  return { hostId, sessionId: append.execSessionId || order.nodes?.[hostId]?.execSessionId };
}

function currentAppendGeneration(order, append) {
  return !append.supersededByRetry
    && (append.dispatchGeneration === undefined || append.dispatchGeneration === Number(order.batchAttempt || 1));
}

function mayHaveDispatchedAppend(append) {
  return append.dispatchGeneration === undefined || append.dispatchStatus !== 'pending';
}

function findBoundAppend(order, hostId, sessionId, turnId) {
  return turnId && order?.appends?.find((append) => {
    if (append?.turnId !== turnId || !currentAppendGeneration(order, append)) return false;
    const target = appendTarget(order, append);
    return target.hostId === hostId && target.sessionId === sessionId && order.nodes?.[hostId]?.execSessionId === sessionId;
  });
}

function nextQueuedAppend(order, appends, hostId, sessionId, nodeSettled = false) {
  const sameExecution = (a) => a && currentAppendGeneration(order, a)
    && appendTarget(order, a).hostId === hostId && appendTarget(order, a).sessionId === sessionId;
  const queued = appends.find((a) => sameExecution(a) && a.status === 'queued');
  const nodeStatus = order.nodes[hostId]?.status;
  if (!queued || appends.some((a) => sameExecution(a) && a.status === 'running')
    || (!nodeSettled && (nodeStatus === 'running' || (!queued.rework && ['offline', 'timed_out'].includes(nodeStatus))))) return null;
  return queued;
}

function promoteQueuedAppend(order, appends, hostId, sessionId, startedAt, { nodeSettled = false, confirmedTurnId } = {}) {
  const queued = nextQueuedAppend(order, appends, hostId, sessionId, nodeSettled);
  if (!queued || queued.dispatchStatus === 'pending') return null;
  if (!queued.rework && queued.turnId !== confirmedTurnId) return null;
  const running = { ...queued, status: 'running', startedAt: queued.startedAt || startedAt };
  appends[appends.indexOf(queued)] = running;
  return running;
}

function appendReceiptId(turnId) {
  return `m_wa_${createHash('sha256').update(turnId).digest('hex').slice(0, 40)}`;
}

function getAppendReceipt(store, sessionId, turnId) {
  return store.getInsertedMessage(sessionId, appendReceiptId(turnId));
}

async function findStoredAppendReceipt(store, order, append) {
  const { sessionId } = appendTarget(order, append);
  const canonical = await getAppendReceipt(store, sessionId, append.turnId);
  if (canonical || append.execSessionId || !isActiveAppend(append)) return canonical;
  const earliest = append.createdAt || append.startedAt || '';
  let before = '';
  let receipt = null;
  for (;;) {
    const page = await store.listMessagePage(sessionId, { limit: 100, before });
    if (!page) throw new Error('Legacy append receipt cursor is missing.');
    for (const message of [...page.messages].reverse()) {
      if (message.turnId === append.turnId && ['assistant', 'system'].includes(message.role)) receipt = message;
    }
    if (!page.hasMore || page.messages[0]?.createdAt < earliest) return receipt;
    if (!page.nextBeforeCursor || page.nextBeforeCursor === before) throw new Error('Legacy append receipt cursor did not advance.');
    before = page.nextBeforeCursor;
  }
}

async function persistExecutionReceipt(store, session, hostId, message, persisted = null, knownOrder) {
  const { sessionId, workOrderRoomId, workOrderId } = session;
  const order = knownOrder !== undefined ? knownOrder : (workOrderRoomId && workOrderId && message.turnId
    ? await store.getWorkOrder(workOrderRoomId, workOrderId) : null);
  const append = findBoundAppend(order, hostId, sessionId, message.turnId);
  if (!append || (!append.cancelRequestedAt && append.dispatchGeneration !== undefined && append.dispatchStatus !== 'queued')) {
    return persisted || store.appendMessage(sessionId, message);
  }
  const prior = await findStoredAppendReceipt(store, order, append);
  const receiptId = appendReceiptId(message.turnId);
  if (prior?.messageId === receiptId) return prior;
  return store.appendMessage(sessionId, { ...(prior || persisted || message), messageId: receiptId }, { insertOnly: true });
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
    ...(message.messageId ? { receiptMessageId: message.messageId } : {}),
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

function settleAppend(order, targetAppend, message, hostId, sessionId, { dispatchFailed = false } = {}) {
  if (!isActiveAppend(targetAppend) || (targetAppend.dispatchGeneration !== undefined
    && targetAppend.dispatchStatus === 'pending' && !dispatchFailed)) return { abort: true };
  const index = order.appends.indexOf(targetAppend);
  const appends = [...order.appends];
  const nodes = { ...order.nodes };
  const node = nodes[hostId];
  const outcome = readAppendOutcome(message);
  const acceptedDelivery = verifiedDelivery(order);
  const isolatedFailure = Boolean(acceptedDelivery && outcome.status !== 'completed' && !targetAppend.rework);
  appends[index] = { ...targetAppend, ...outcome, ...(isolatedFailure ? { isolatedFailure: true } : {}),
    ...(dispatchFailed ? { dispatchStatus: 'failed' } : {}) };
  const running = promoteQueuedAppend(order, appends, hostId, sessionId, message.createdAt, { nodeSettled: !targetAppend.execSessionId })
    || appends.find((a) => a?.status === 'running' && a === findBoundAppend(order, hostId, sessionId, a.turnId));
  // Rows dispatched before append identity was stored still encode the active turn on the node.
  if (!targetAppend.execSessionId && !isolatedFailure) {
    const legacyRunner = running && !running.execSessionId ? running : null;
    nodes[hostId] = {
      ...node,
      status: legacyRunner ? 'running' : outcome.status,
      turnId: legacyRunner?.turnId || node.turnId,
      activeAppendId: legacyRunner?.appendId || '',
      completedAt: legacyRunner ? node.completedAt : outcome.completedAt,
      effectiveModel: message.effectiveModel || node.effectiveModel || '',
      latestAppendPreview: outcome.resultPreview,
      error: legacyRunner ? '' : outcome.error,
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

module.exports = {
  appendTarget, findBoundAppend, findStoredAppendReceipt, isActiveAppend,
  mayHaveDispatchedAppend, nextQueuedAppend, persistExecutionReceipt, promoteQueuedAppend, settleAppend, verifiedDelivery,
};
