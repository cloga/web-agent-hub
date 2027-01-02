'use strict';

const { createHash } = require('node:crypto');
const { sanitizeId } = require('./protocol');

const prefixes = { chief: 'chh_cb_', host: 'hac_cb_' };
const RESEARCH_CALLBACK_PREFIX = 'cb_vbr_';
const cardPrefixes = [RESEARCH_CALLBACK_PREFIX, ...Object.values(prefixes).map((prefix) => `m_${prefix}`)];

function isReservedCallbackMessageId(raw) {
  // Compare the key both stores will use, before any host receipt can be persisted.
  const id = sanitizeId(raw);
  return cardPrefixes.some((prefix) => id.startsWith(prefix));
}

function legacyCallbackClientItemId(kind, refId) {
  return `${prefixes[kind]}${String(refId).replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 64);
}

function callbackClientItemId(kind, refId) {
  return /^[a-zA-Z0-9_-]{1,57}$/.test(refId)
    ? `${prefixes[kind]}${refId}` : `${prefixes[kind]}.${callbackMessageId(kind, refId).slice(-32)}`;
}

function callbackMessageId(kind, refId) {
  return `m_${prefixes[kind]}${createHash('sha256').update(refId).digest('hex').slice(0, 32)}`;
}

function storedChiefCallbackFields(message) {
  const { chiefCallback, scope, highPrivacy, handoffTurnId } = message.meta || {};
  if (message.role !== 'assistant' || chiefCallback !== true || typeof highPrivacy !== 'boolean'
    || (scope !== 'readonly' && scope !== 'action') || !handoffTurnId || sanitizeId(handoffTurnId) !== handoffTurnId
    || message.messageId !== callbackMessageId('chief', handoffTurnId)) return {};
  return { meta: { chiefCallback, scope, highPrivacy, handoffTurnId } };
}

function queuedCallback(item) {
  if (item.internalCallback) return item.internalCallback;
  const key = String(item.clientItemId || '');
  for (const [kind, prefix] of Object.entries(prefixes)) {
    if (key.startsWith(prefix)) return { kind, refId: key.slice(prefix.length) };
  }
  return null;
}

function callbackMessageFields({ kind, refId, callbackMessageId: cardId }) {
  return { hidden: true, callbackMeta: { kind, refId, callbackMessageId: cardId } };
}

function isCallbackWakeInput(message) {
  return message?.role === 'user' && message.hidden === true && Boolean(message.callbackMeta);
}

async function isCallbackWakeTurn(store, session, turnId, activeTurn = null) {
  if (typeof turnId !== 'string' || !turnId.startsWith('t_q_')) return false;
  return Boolean(session.queueActiveTurns?.[turnId]?.callbackWake || activeTurn?.callbackWake)
    || isCallbackWakeInput(await store.getMessage(session.sessionId, `m_${turnId}`));
}

async function hideCallbackFailure(store, session, entry) {
  if (['failed', 'error', 'timed_out', 'cancelled', 'stopped', 'interrupted'].includes(entry.status)
    && await isCallbackWakeTurn(store, session, entry.turnId)) entry.hidden = true;
}

async function isVoiceCallbackSession(store, session) {
  const { isSessionBoundToStackChan, normalizeDirectPhaseProfile } = require('./directPhase');
  return normalizeDirectPhaseProfile(session.phaseProfile) === 'stackchan'
    || await isSessionBoundToStackChan(store, session.sessionId);
}

async function callbackConsumed(store, session, callback) {
  if (callback.kind === 'chief') {
    return (session.chiefHandoffs || []).some((receipt) => receipt?.consumedAt
      && receipt.handoffTurnId === callback.refId);
  }
  const run = await store.getSuperMasterRun(callback.refId);
  return !run || run.sourceSessionId !== session.sessionId || run.consumedInline === true;
}

async function canEnqueueCallback(store, session, clientItemId, callback) {
  return Object.hasOwn(prefixes, callback.kind) && sanitizeId(callback.refId) === callback.refId
    && Boolean(callback.refId) && callbackMessageId(callback.kind, callback.refId) === callback.callbackMessageId
    && clientItemId === callbackClientItemId(callback.kind, callback.refId)
    && session.kind !== 'room' && session.chatPreferences?.executionMode !== 'readonly'
    && !await isVoiceCallbackSession(store, session) && !await callbackConsumed(store, session, callback);
}

async function obsoleteCallback(store, session, item, callback) {
  // Old wakes copied the card's contents and have no trusted card reference. Keep their card, not their wake.
  if (!item.internalCallback) return true;
  if (hasNewerQueuedHuman(session, item) || await callbackConsumed(store, session, callback) || await isVoiceCallbackSession(store, session)
    || session.chatPreferences?.executionMode === 'readonly') return true;
  const { afterSeq } = item.internalCallback;
  let before = '';
  for (;;) {
    const page = await store.listMessagePage(session.sessionId, { limit: 60, before });
    if (!page?.messages.length) return false;
    if (page.messages.some((message) => message.seq > afterSeq
      && message.role === 'user' && !message.hidden && !message.callbackMeta
      && !message.superMasterVerificationMeta && message.senderType !== 'agent' && !message.fromHostId)) return true;
    const first = page.messages[0];
    if (!page.hasMore || first.seq <= afterSeq) return false;
    before = first.messageId;
  }
}

function hasNewerQueuedHuman(session, callback) {
  const queue = session.queuedTurns || [];
  const receipts = session.queueReceipts || [];
  const receiptIndex = receipts.findIndex((receipt) => receipt.itemId === callback.id);
  const queueIndex = queue.findIndex((item) => item.id === callback.id);
  return queue.some((item, index) => {
    if (queuedCallback(item) || item.sourceTurnId || item.retryOfTurnId || item.recoverOfTurnId || item.nativeReplayMessageId) return false;
    const humanReceiptIndex = receipts.findIndex((receipt) => receipt.itemId === item.id);
    // Submission order, not the user-editable FIFO order, decides same-tick races.
    if (receiptIndex >= 0 && humanReceiptIndex >= 0) return humanReceiptIndex > receiptIndex;
    return item.createdAt > callback.createdAt || (item.createdAt === callback.createdAt && index > queueIndex);
  });
}

function removeWaitingCallbacks(session, matches) {
  const queue = session.queuedTurns || [];
  const runningItemId = session.queueDispatch?.itemId;
  const queuedTurns = queue.filter((item) => item.id === runningItemId || !matches(item));
  if (queuedTurns.length === queue.length) return null;
  return {
    queuedTurns,
    queueVersion: Number(session.queueVersion || 0) + 1,
    ...(session.queueEditLock && !queuedTurns.some((item) => item.id === session.queueEditLock.itemId)
      ? { queueEditLock: null } : {}),
  };
}

function retireCallbackReservation(session, itemId) {
  const patch = {
    ...removeWaitingCallbacks({ ...session, queueDispatch: null }, (item) => item.id === itemId),
    queueDispatch: null,
  };
  const turnId = session.queueDispatch?.turnId;
  const registered = session.superMasterActiveTurns?.[turnId];
  // Coordinator preparation registers the input before the host outbox commits.
  if (session.queueDispatch?.itemId === itemId && registered?.sourceMessageId === `m_${turnId}` && !registered.deliveredAt) {
    patch.superMasterActiveTurns = { ...session.superMasterActiveTurns };
    delete patch.superMasterActiveTurns[turnId];
  }
  return patch;
}

async function consumeSourceCallback(store, sessionId, kind, refId) {
  const consumedAt = new Date().toISOString();
  const { session, result } = await store.mutateSession(sessionId, (latest) => {
    const removal = removeWaitingCallbacks(latest, (item) => item.internalCallback
      ? item.internalCallback.kind === kind && item.internalCallback.refId === refId
      : item.clientItemId === legacyCallbackClientItemId(kind, refId));
    const patch = kind === 'chief' ? {
      chiefHandoffs: (latest.chiefHandoffs || []).map((receipt) => receipt?.handoffTurnId === refId
        && !receipt.consumedAt ? { ...receipt, consumedAt } : receipt),
    } : {};
    // Host readback has already marked the run. Fence even an empty queue against an in-flight enqueue.
    return { patch: { ...patch, ...removal }, result: Boolean(removal) };
  }, { preserveUpdatedAt: true });
  if (result) await require('../functions/sessionQueue').broadcastSessionQueue(session);
}

function callbackWakeStatus(response) {
  if (!(response?.status >= 200 && response.status < 300)) return 'wake_failed';
  if (response.jsonBody?.callbackSkipped) return 'skipped';
  return response.jsonBody?.queued ? 'queued' : 'dispatched';
}

function callbackQueueResult(session, callback, drained) {
  if (drained?.jsonBody?.message?.callbackMeta?.callbackMessageId === callback.callbackMessageId) {
    return { turnId: drained.jsonBody.turnId, queued: false };
  }
  const queued = session.queuedTurns?.some((item) => item.internalCallback?.callbackMessageId === callback.callbackMessageId) || false;
  return { queued, callbackSkipped: !queued };
}

function queuedInputFields(options, previous) {
  return {
    ...(options.messageCreatedAt ? { createdAt: previous?.createdAt || options.messageCreatedAt } : {}),
    ...(options.queuedAt ? { enqueuedAt: options.queuedAt } : {}),
    ...(previous?.seq ? { seq: previous.seq } : {}),
    ...(options.internalCallback ? callbackMessageFields(options.internalCallback) : {}),
  };
}

module.exports = {
  RESEARCH_CALLBACK_PREFIX, isReservedCallbackMessageId, storedChiefCallbackFields,
  callbackClientItemId, callbackMessageId, queuedCallback, queuedInputFields, isVoiceCallbackSession, callbackQueueResult,
  canEnqueueCallback, obsoleteCallback, removeWaitingCallbacks, retireCallbackReservation, consumeSourceCallback, callbackWakeStatus,
  isCallbackWakeInput, isCallbackWakeTurn, hideCallbackFailure,
};
