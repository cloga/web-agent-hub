'use strict';

const { createHash } = require('node:crypto');
const { deliveryAppends, deriveWorkOrderStatus, detectBlockedWorkOrderReply } = require('./workOrders');
const { classifyTrustedDeliveryState, isTrustedInFlightWaitPayload } = require('./criticAcceptance');
const { extractWorkOrderDeliveryEvidence } = require('./workOrderDeliveryEvidence');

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

function getAppendReceipt(store, sessionId, turnId) {
  return store.getInsertedMessage(sessionId, appendReceiptId(turnId));
}

async function findStoredAppendReceipt(store, order, append) {
  const { sessionId } = appendTarget(order, append);
  const rawCanonical = await getAppendReceipt(store, sessionId, append.turnId);
  const canonical = rawCanonical && !rawCanonical.workOrderWait ? rawCanonical : null;
  if (canonical || append.execSessionId || !isActiveAppend(append)) return canonical;
  const earliest = append.createdAt || append.startedAt || '';
  let before = '';
  let receipt = null;
  for (;;) {
    const page = await store.listMessagePage(sessionId, { limit: 100, before });
    if (!page) throw new Error('Legacy append receipt cursor is missing.');
    for (const message of [...page.messages].reverse()) {
      if (message.turnId === append.turnId && !message.workOrderWait
        && ['assistant', 'system'].includes(message.role)) receipt = message;
    }
    if (!page.hasMore || page.messages[0]?.createdAt < earliest) return receipt;
    if (!page.nextBeforeCursor || page.nextBeforeCursor === before) throw new Error('Legacy append receipt cursor did not advance.');
    before = page.nextBeforeCursor;
  }
}

async function persistExecutionReceipt(store, session, hostId, message, persisted = null, rawReceipt = message) {
  const { sessionId, workOrderRoomId, workOrderId } = session;
  const order = workOrderRoomId && workOrderId && message.turnId
    ? await store.getWorkOrder(workOrderRoomId, workOrderId) : null;
  const expectedBinding = order ? {
    workOrderId: order.workOrderId,
    turnId: message.turnId,
    repo: order.verificationPrecheck?.prReady?.repo || order.configSnapshot?.projectRepo?.repo || order.projectRepo?.repo || '',
    prNumber: order.verificationPrecheck?.prReady?.prNumber || order.prNumber || 0,
    headSha: order.headSha || order.verificationPrecheck?.headSha || '',
  } : null;
  const append = findBoundAppend(order, hostId, sessionId, message.turnId);
  if (!append) {
    if (isTrustedInFlightWaitPayload(message, expectedBinding)) {
      return persisted || store.appendMessage(sessionId, { ...message, workOrderWait: true });
    }
    return persisted || store.appendMessage(sessionId, message);
  }
  const receiptId = appendReceiptId(message.turnId);
  if (isTrustedInFlightWaitPayload(message, expectedBinding)) {
    const messageId = message.messageId === receiptId ? undefined : message.messageId;
    return persisted || store.appendMessage(sessionId, { ...message, messageId, workOrderWait: true });
  }
  const prior = await findStoredAppendReceipt(store, order, append);
  if (prior?.messageId === receiptId) return prior;
  return store.appendMessage(sessionId, {
    ...(prior || persisted || {
      ...message,
      deliveryEvidenceResolved: true,
      deliveryEvidence: readAppendOutcome(message, rawReceipt, order, {
        sessionId, turnId: append.turnId, allowLegacyCompletion: true,
      }).deliveryEvidence,
    }),
    messageId: receiptId,
  }, { insertOnly: true });
}

function readAppendOutcome(message, rawReceipt, order, binding) {
  const content = String(message.content || '');
  const failed = message.role === 'system' || ['failed', 'cancelled', 'stopped'].includes(message.status);
  const blocked = failed ? null : detectBlockedWorkOrderReply(content, message.status);
  const status = failed ? 'failed' : blocked?.blocked ? 'blocked' : 'completed';
  let deliveryEvidence = null;
  if (status === 'completed' && (message.status == null || message.status === 'completed') && !message.executionError) {
    // Trust only the stored resolution, including null; older receipts still need extraction.
    deliveryEvidence = message.deliveryEvidenceResolved === true
      ? message.deliveryEvidence ?? null : extractWorkOrderDeliveryEvidence(rawReceipt, order, binding);
  }
  return {
    status,
    completedAt: message.createdAt,
    resultPreview: failed ? '' : content.trim().slice(0, 2400),
    error: failed ? (message.executionError || content || 'Execution failed.').slice(0, 400)
      : blocked?.blocked ? (blocked.reason || content || 'Execution blocked.').slice(0, 400) : '',
    receiptMessageId: message.messageId,
    deliveryEvidence,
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

function settleAppend(order, targetAppend, message, hostId, sessionId, rawReceipt = message) {
  if (!isActiveAppend(targetAppend)) return { abort: true };
  const index = order.appends.indexOf(targetAppend);
  const appends = [...order.appends];
  const nodes = { ...order.nodes };
  const node = nodes[hostId];
  const expectedBinding = {
    workOrderId: order.workOrderId,
    turnId: targetAppend.turnId || message.turnId || '',
    repo: order.verificationPrecheck?.prReady?.repo || order.configSnapshot?.projectRepo?.repo || order.projectRepo?.repo || '',
    prNumber: order.verificationPrecheck?.prReady?.prNumber || order.prNumber || 0,
    headSha: order.headSha || order.verificationPrecheck?.headSha || '',
  };
  const trustedState = classifyTrustedDeliveryState(message, {
    nowMs: Date.parse(message?.createdAt || '') || Date.now(),
    priorWaitState: targetAppend.backgroundWait || null,
    seenEventIds: targetAppend.seenDeliveryEventIds || [],
    expectedBinding,
  });
  if (trustedState.phase === 'in_flight') {
    if (trustedState.isDuplicate) return { abort: true };
    appends[index] = {
      ...targetAppend,
      status: 'running',
      deliveryPhase: 'in_flight',
      backgroundWait: trustedState.backgroundWait,
      seenDeliveryEventIds: trustedState.seenEventIds,
    };
    return { patch: { appends, status: deriveWorkOrderStatus(nodes, order.targetHostIds, appends) }, result: { inFlightWait: true } };
  }
  if (trustedState.isDuplicate) return { abort: true };
  const effectiveMessage = trustedState.phase === 'failed_or_timed_out' ? {
    ...message,
    status: 'failed',
    ...(trustedState.reason === 'background_wait_deadline_exceeded'
      ? { executionError: '后台等待（Critic/CI）超过最大时限，已转入有界恢复。' } : {}),
  } : message;
  const outcome = readAppendOutcome(effectiveMessage, rawReceipt, order, { sessionId, turnId: targetAppend.turnId });
  const acceptedDelivery = verifiedDelivery(order);
  const isolatedFailure = Boolean(acceptedDelivery && outcome.status !== 'completed' && !targetAppend.rework);
  appends[index] = {
    ...targetAppend, ...outcome, deliveryPhase: trustedState.phase, backgroundWait: null,
    seenDeliveryEventIds: trustedState.seenEventIds, ...(isolatedFailure ? { isolatedFailure: true } : {}),
  };

  const sameExecution = (a) => a && appendTarget(order, a).sessionId === sessionId;
  const queued = appends.findIndex((a) => sameExecution(a) && a.status === 'queued');
  let running = appends.find((a) => sameExecution(a) && a.status === 'running');
  if (queued >= 0 && !running && (!targetAppend.execSessionId || node.status !== 'running')) {
    running = { ...appends[queued], status: 'running', startedAt: appends[queued].startedAt || message.createdAt };
    appends[queued] = running;
  }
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
  const clearStalePrecheck = !restoreAcceptance && !isolatedFailure && outcome.status === 'completed';
  return {
    patch: {
      nodes, appends, status,
      ...(clearStalePrecheck ? { verificationPrecheck: null } : {}),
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
  persistExecutionReceipt, settleAppend, verifiedDelivery,
};
