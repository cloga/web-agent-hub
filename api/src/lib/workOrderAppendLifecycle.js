'use strict';

const { createHash } = require('node:crypto');
const { EVENT_TYPES } = require('./protocol');
const { deliveryAppends, deriveWorkOrderStatus, detectBlockedWorkOrderReply, isUnifiedPremergeOrder } = require('./workOrders');
const { deliveryKey } = require('./workOrderMergeState');
const { classifyTrustedDeliveryState, isTrustedInFlightWaitPayload } = require('./criticAcceptance');
const { extractWorkOrderDeliveryEvidence, matchesExecutionReceipt, isTerminalExecutionReceipt } = require('./workOrderDeliveryEvidence');
const { buildResultArtifactRef } = require('./workOrderResultArtifact');

const isActiveAppend = (append) => ['queued', 'running'].includes(append?.status);
const isStoppedWorkOrder = (order) => order.stoppedAt || order.status === 'stopped'
  || order.verificationStatus === 'stopped' || order.supersededBy;

const isFencedAppendPending = (pending) => pending?.dispatchLeaseSeq > 0 && Boolean(pending.envelope?.payload?.workOrderAppendId);
const appendDispatchLeaseSeq = (append) => append?.dispatchLeaseSeq || 1;

function matchesAppendRegistration(active, hostId, dispatchLeaseSeq) {
  return active?.hostId === hostId && (active.workOrderAppendLeaseSeq || 1) === dispatchLeaseSeq;
}

function appendTarget(order, append) {
  const hostId = append.targetHostId || (order.targetHostIds || Object.keys(order.nodes || {}))[0];
  return { hostId, sessionId: append.execSessionId || order.nodes?.[hostId]?.execSessionId };
}

function promoteQueuedAppend(order, appends, hostId, sessionId, startedAt) {
  const sameExecution = (append) => {
    const target = appendTarget(order, append);
    return target.hostId === hostId && target.sessionId === sessionId;
  };
  const running = appends.find((append) => append?.status === 'running' && sameExecution(append));
  if (running) return running;
  const index = appends.findIndex((append) => append?.status === 'queued' && sameExecution(append));
  if (index < 0) return null;
  const queued = appends[index];
  // Older append requests saved the requester but no durable dispatch intent.
  const promoted = {
    ...queued, status: 'running', startedAt: queued.startedAt || startedAt,
    ...(!queued.dispatchStatus && queued.requestedBy?.memberId ? { dispatchStatus: 'pending' } : {}),
  };
  appends[index] = promoted;
  return promoted;
}

function reserveAppendRecovery(order, append, attempt, reason, nowMs) {
  const { hostId } = appendTarget(order, append);
  const key = JSON.stringify([order.roomId, order.workOrderId, append.appendId, attempt]);
  const recovery = {
    ...append,
    turnId: `t_append_recovery_${createHash('sha256').update(key).digest('hex').slice(0, 32)}`,
    startedAt: new Date(nowMs).toISOString(),
    route: 'resume',
    dispatchStatus: 'pending',
    orphanRecoveryAttempts: attempt,
    orphanRecoveryReason: reason,
  };
  const node = order.nodes?.[hostId];
  return {
    appends: order.appends.map((a) => a === append ? recovery : a),
    ...(!append.execSessionId && node?.turnId === append.turnId
      ? { nodes: { ...order.nodes, [hostId]: { ...node, turnId: recovery.turnId } } } : {}),
  };
}

function findBoundAppend(order, hostId, sessionId, turnId) {
  return turnId && order?.appends?.find((append) => {
    if (append?.turnId !== turnId) return false;
    const target = appendTarget(order, append);
    return target.hostId === hostId && target.sessionId === sessionId;
  });
}

function findBoundMainNode(order, hostId, sessionId, turnId) {
  const node = order?.nodes?.[hostId];
  return turnId && node?.turnId === turnId && node.execSessionId === sessionId ? node : null;
}

function workOrderTurnFields(order, append) {
  const projectRepo = order.configSnapshot?.projectRepo || order.projectRepo;
  return {
    workOrderId: order.workOrderId,
    workOrderRoomId: order.roomId,
    ...(isUnifiedPremergeOrder(order) ? { verificationStrategy: order.verificationStrategy } : {}),
    ...(append?.appendId ? { workOrderAppendId: append.appendId } : {}),
    ...(projectRepo?.repo ? { projectRepo } : {}),
  };
}

async function bindWorkOrderTurn(store, session, hostId, envelope) {
  if (envelope?.type !== EVENT_TYPES.TURN_START) return { envelope };
  const payload = envelope.payload || {};
  if (!session?.workOrderId && !session?.workOrderRoomId && !payload.workOrderId && !payload.workOrderRoomId) return { envelope };
  if (!session?.workOrderId || !session.workOrderRoomId || session.archivedAt
    || session.hostId !== hostId || envelope.sessionId !== session.sessionId) return null;
  const order = await store.getWorkOrder(session.workOrderRoomId, session.workOrderId);
  if (order?.workOrderId !== session.workOrderId || order.roomId !== session.workOrderRoomId || isStoppedWorkOrder(order)) return null;
  const append = findBoundAppend(order, hostId, session.sessionId, envelope.turnId);
  const node = append ? null : findBoundMainNode(order, hostId, session.sessionId, envelope.turnId);
  if (append ? !isActiveAppend(append) : (order.status !== 'running' || node?.status !== 'running' || node.stoppedAt)) return null;
  const fields = workOrderTurnFields(order, append);
  for (const key of ['workOrderId', 'workOrderRoomId', 'workOrderAppendId', 'verificationStrategy']) {
    if (payload[key] && payload[key] !== fields[key]) return null;
  }
  if (payload.projectRepo?.repo && fields.projectRepo?.repo
    && String(payload.projectRepo.repo).toLowerCase() !== String(fields.projectRepo.repo).toLowerCase()) return null;
  return { order, append, node, envelope: { ...envelope, payload: { ...payload, ...fields } } };
}

function executionReceiptId(turnId, append) {
  return `m_w${append ? 'a' : 'm'}_${createHash('sha256').update(turnId).digest('hex').slice(0, 40)}`;
}

function getMainReceipt(store, sessionId, turnId) {
  return store.getInsertedMessage(sessionId, executionReceiptId(turnId, false));
}

async function findStoredAppendReceipt(store, order, append) {
  const { sessionId } = appendTarget(order, append);
  const stored = await store.getInsertedMessage(sessionId, executionReceiptId(append.turnId, true));
  const canonical = stored && matchesExecutionReceipt(stored, order, sessionId, append.turnId)
    && isTerminalExecutionReceipt(stored) ? stored : null;
  if (canonical || append.execSessionId || !isActiveAppend(append)) return canonical;
  return findLegacyReceipt(store, order, sessionId, append.turnId, append.createdAt || append.startedAt || '');
}

async function findLegacyReceipt(store, order, sessionId, turnId, earliest, { preferSuccess = false } = {}) {
  let before = '';
  let receipt = null;
  for (;;) {
    const page = await store.listMessagePage(sessionId, { limit: 100, before });
    if (!page) throw new Error('Legacy work-order receipt cursor is missing.');
    for (const message of [...page.messages].reverse()) {
      if (!matchesExecutionReceipt(message, order, sessionId, turnId) || !isTerminalExecutionReceipt(message)) continue;
      if (preferSuccess && message.role === 'assistant' && classifyTrustedDeliveryState(message).phase === 'has_result') return message;
      receipt = message;
    }
    if (!page.hasMore || page.messages[0]?.createdAt < earliest) return receipt;
    if (!page.nextBeforeCursor || page.nextBeforeCursor === before) throw new Error('Legacy work-order receipt cursor did not advance.');
    before = page.nextBeforeCursor;
  }
}

async function persistExecutionReceipt(store, session, hostId, message, { persisted, rawReceipt = message, orphanedAt } = {}) {
  const { sessionId, workOrderRoomId, workOrderId } = session;
  if (!workOrderRoomId || !workOrderId) return persisted || store.appendMessage(sessionId, message);
  const order = message.turnId ? await store.getWorkOrder(workOrderRoomId, workOrderId) : null;
  const append = findBoundAppend(order, hostId, sessionId, message.turnId);
  const node = append ? null : findBoundMainNode(order, hostId, sessionId, message.turnId);
  const turnId = append?.turnId || node?.turnId;
  if (order?.workOrderId !== workOrderId || order.roomId !== workOrderRoomId
    || !matchesExecutionReceipt(rawReceipt, order, sessionId, turnId)) return null;
  if (orphanedAt !== undefined && isStoppedWorkOrder(order)) return null;
  const deadlineMs = Date.parse((append || node).backgroundWait?.deadlineAt || '');
  if (orphanedAt !== undefined && Number.isFinite(deadlineMs)) {
    if (orphanedAt < deadlineMs) return null;
    message = {
      ...message, status: 'timed_out', content: '后台等待（Critic/CI）超过最大时限，已转入有界恢复。',
    };
  }
  const expectedBinding = {
    workOrderId: order.workOrderId,
    turnId,
    repo: order.verificationPrecheck?.prReady?.repo || order.configSnapshot?.projectRepo?.repo || order.projectRepo?.repo || '',
    prNumber: order.verificationPrecheck?.prReady?.prNumber || order.prNumber || 0,
    headSha: order.headSha || order.verificationPrecheck?.headSha || '',
  };
  const receiptId = executionReceiptId(turnId, append);
  const messageId = /^m_w[am]_[a-f0-9]{40}$/.test(message.messageId) ? undefined : message.messageId;
  const mainReceipt = append ? null : await getMainReceipt(store, sessionId, turnId);
  if (isTrustedInFlightWaitPayload(rawReceipt, expectedBinding)) {
    return mainReceipt || persisted || store.appendMessage(sessionId, { ...message, messageId, workOrderWait: true });
  }
  if (!isTerminalExecutionReceipt(rawReceipt)) return null;
  const resolveReceipt = () => ({
    ...message,
    deliveryEvidenceResolved: true,
    deliveryEvidence: extractWorkOrderDeliveryEvidence(rawReceipt, order, { sessionId, turnId }),
  });
  if (append && classifyTrustedDeliveryState(rawReceipt, { seenEventIds: append.seenDeliveryEventIds }).isDuplicate) return null;
  const prior = append ? await findStoredAppendReceipt(store, order, append)
    : mainReceipt || await findLegacyReceipt(store, order, sessionId, turnId, node.startedAt || order.createdAt || '', { preferSuccess: true });
  if (prior && (!append || prior.messageId === receiptId)) return prior;
  return store.appendMessage(sessionId, {
    ...(prior || persisted || resolveReceipt()),
    messageId: receiptId,
  }, { insertOnly: true });
}

function readAppendOutcome(message, rawReceipt, order, binding) {
  const content = String(message.content || '');
  const failed = message.role === 'system' || ['failed', 'timed_out', 'cancelled', 'stopped'].includes(message.status);
  const blocked = failed ? null : detectBlockedWorkOrderReply(content, message.status);
  const status = failed ? 'failed' : blocked?.blocked ? 'blocked' : 'completed';
  let deliveryEvidence = null;
  if (status === 'completed' && (message.status == null || message.status === 'completed') && !message.executionError) {
    // Trust only the stored resolution, including null; older receipts still need extraction.
    deliveryEvidence = message.deliveryEvidenceResolved === true
      ? message.deliveryEvidence ?? null : extractWorkOrderDeliveryEvidence(rawReceipt, order, binding);
  }
  const resultArtifact = failed ? null : buildResultArtifactRef({
    sessionId: binding?.sessionId || '',
    messageId: message.messageId,
    createdAt: message.createdAt,
    content,
    previewLength: 2400,
  });
  return {
    status,
    completedAt: message.createdAt,
    resultPreview: failed ? '' : content.trim().slice(0, 2400),
    ...(resultArtifact ? { resultArtifact } : {}),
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

function settleAppend(order, targetAppend, message, hostId, sessionId, rawReceipt = message) {
  if (!isActiveAppend(targetAppend) || findBoundAppend(order, hostId, sessionId, rawReceipt.turnId) !== targetAppend
    || !matchesExecutionReceipt(rawReceipt, order, sessionId, targetAppend.turnId)) return { abort: true };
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
  if (trustedState.isDuplicate || (message.workOrderWait
    ? trustedState.phase !== 'failed_or_timed_out' : !isTerminalExecutionReceipt(message))) return { abort: true };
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

  const running = (!targetAppend.execSessionId || node.status !== 'running')
    ? promoteQueuedAppend(order, appends, hostId, sessionId, message.createdAt) : null;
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
      ...(outcome.resultArtifact ? { latestAppendArtifact: outcome.resultArtifact } : {}),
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
  findBoundMainNode,
  appendDispatchLeaseSeq, appendTarget, findBoundAppend, findStoredAppendReceipt,
  isActiveAppend, isFencedAppendPending, matchesAppendRegistration,
  bindWorkOrderTurn, executionReceiptId, getMainReceipt, isStoppedWorkOrder, persistExecutionReceipt,
  promoteQueuedAppend, reserveAppendRecovery,
  settleAppend, verifiedDelivery, workOrderTurnFields,
};
