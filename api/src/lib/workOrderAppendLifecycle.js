'use strict';

const { createHash } = require('node:crypto');
const { deliveryAppends, latestDeliveryAppend, deriveWorkOrderStatus, detectBlockedWorkOrderReply } = require('./workOrders');
const { canMemberAccessSession } = require('./auth');
const { canAccessWorkOrderTargets } = require('./workOrderContinuation');
const { redact } = require('./anomalyInbox');

const isActiveAppend = (append) => ['queued', 'running'].includes(append?.status);
const PREVIEW_LIMIT = 2400;
const RECEIPT_LIMIT = 12000;
const REDACTION_LIMIT = RECEIPT_LIMIT * 12;
const receiptDigest = (text) => createHash('sha256').update(text).digest('hex');
function redactReceipt(text) {
  let malformed = false;
  const masked = text
    .replace(/-----BEGIN [^\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\r\n]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[a-z0-9_-]+/gi, '[redacted]')
    .replace(/(\b(?:proxy-authorization|authorization|set-cookie|cookie)\b["']?[ \t]*[:=])[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/gi, '$1 [redacted]')
    .replace(/(\b(?:token|password|secret|api[_-]?key|sig|accountkey)\b["']?[ \t]*[:=][ \t]*)(?:"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|(["'])[^\r\n]*)/gi,
      (_, label, unterminated) => {
        if (unterminated) malformed = true;
        return `${label}[redacted]`;
      });
  return malformed ? null : redact(masked, REDACTION_LIMIT);
}

function deliveryPreview(message) {
  const text = String(message.content || '').trim();
  const truncated = text.length > PREVIEW_LIMIT;
  return {
    resultPreview: text.slice(0, PREVIEW_LIMIT), resultPreviewTruncated: truncated,
    receiptMessageId: message.messageId,
    ...(truncated ? { receiptCreatedAt: message.createdAt, receiptDigest: receiptDigest(text) } : {}),
  };
}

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

async function persistExecutionReceipt(store, session, hostId, message, persisted = null) {
  const { sessionId, workOrderRoomId, workOrderId } = session;
  const order = workOrderRoomId && workOrderId && message.turnId
    ? await store.getWorkOrder(workOrderRoomId, workOrderId) : null;
  const append = findBoundAppend(order, hostId, sessionId, message.turnId);
  if (!append) return persisted || store.appendMessage(sessionId, message);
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
    ...(failed ? { resultPreview: '', receiptMessageId: message.messageId } : deliveryPreview(message)),
    error: failed ? (message.executionError || content || 'Execution failed.').slice(0, 400)
      : blocked?.blocked ? (blocked.reason || content || 'Execution blocked.').slice(0, 400) : '',
  };
}

function verificationReceiptSources(order) {
  const latest = latestDeliveryAppend(order.appends);
  const sources = latest
    ? [{ ...appendTarget(order, latest), row: latest }]
    : Object.entries(order.nodes || {}).map(([hostId, row]) => ({ hostId, sessionId: row.execSessionId, row }));
  const clipped = (row) => row?.status === 'completed' && (row.resultPreviewTruncated === true
    || (row.resultPreviewTruncated === undefined && row.resultPreview?.length >= PREVIEW_LIMIT));
  const needed = sources.filter(({ row }) => clipped(row));
  if (!latest && !sources.some(({ row }) => row.resultPreview)
    && clipped({ status: order.status, resultPreview: order.resultPreview })) needed.push({ row: {} });
  return needed;
}

function verificationReceiptKey(order) {
  return JSON.stringify([deliveryKey(order), order.status, order.verificationRunId, order.verificationStatus,
    verificationReceiptSources(order).map(({ hostId, sessionId, row }) =>
      [hostId, sessionId, row.appendId, row.turnId, row.receiptMessageId, row.receiptCreatedAt, row.receiptDigest, row.resultPreview])]);
}

function evidencePendingPatch(order, status) {
  return { verificationStatus: 'evidence_pending', verificationAlertPending: false,
    verificationPrecheck: { ...order.verificationPrecheck, passed: null, deliveryEvidence: status } };
}

async function readVerificationReceipts(store, order, member, nodeMap) {
  const sources = verificationReceiptSources(order);
  if (!sources.length) return { status: 'complete' };
  if (sources.length > 4) return { status: 'incomplete' };
  if (!await canAccessWorkOrderTargets(store, member, order, nodeMap)) return { status: 'unavailable' };
  const excerpts = [];
  const allowed = (session, hostId, nodes) => session && session.hostId === hostId && nodes.get(hostId)?.enabled !== false
    && session.workOrderId === order.workOrderId && session.workOrderRoomId === order.roomId
    && canMemberAccessSession(member, session, nodes.get(hostId), nodes);
  for (const { hostId, sessionId, row } of sources) {
    if (!sessionId || !row.turnId || !row.receiptMessageId || nodeMap.get(hostId)?.enabled === false) {
      return { status: 'unavailable' };
    }
    const session = await store.getSession(sessionId);
    if (!allowed(session, hostId, nodeMap)) return { status: 'unavailable' };
    let message;
    try {
      message = row.appendId && row.receiptMessageId === appendReceiptId(row.turnId)
        ? await getAppendReceipt(store, sessionId, row.turnId)
        : await store.getMessage(sessionId, row.receiptMessageId, { createdAt: row.receiptCreatedAt });
    } catch (error) {
      console.warn('[work-order] Verification receipt read failed.', error.name);
      return { status: 'unavailable' };
    }
    if (!message) return { status: 'unavailable' };
    const text = String(message.content || '').trim();
    if (message.sessionId !== sessionId || message.turnId !== row.turnId || message.role !== 'assistant'
      || message.messageId !== row.receiptMessageId || ['failed', 'cancelled', 'stopped'].includes(message.status)
      || (row.receiptCreatedAt && message.createdAt !== row.receiptCreatedAt)
      || (row.receiptDigest ? receiptDigest(text) !== row.receiptDigest : !text.startsWith(row.resultPreview))
      || text.length > RECEIPT_LIMIT || (row.resultPreviewTruncated && text.length <= PREVIEW_LIMIT)) {
      return { status: 'incomplete' };
    }
    const redacted = redactReceipt(text);
    const redactedPrefix = redactReceipt(text.slice(0, PREVIEW_LIMIT));
    // Do not return the preview again or expose the remainder of a redaction that crossed its boundary.
    if (redacted === null || redactedPrefix === null
      || redacted.length > RECEIPT_LIMIT || !redacted.startsWith(redactedPrefix)) return { status: 'incomplete' };
    const tail = redacted.slice(redactedPrefix.length);
    if (!tail.trim()) return { status: 'incomplete' };
    excerpts.push({ hostId, ...(row.appendId ? { appendId: row.appendId } : {}), tail });
  }
  const currentNodes = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
  for (const { hostId, sessionId } of sources) {
    if (!allowed(await store.getSession(sessionId), hostId, currentNodes)) return { status: 'unavailable' };
  }
  return { status: 'recovered', excerpts };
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
  persistExecutionReceipt, settleAppend, verifiedDelivery, deliveryPreview,
  readVerificationReceipts, verificationReceiptSources, verificationReceiptKey, evidencePendingPatch,
};
