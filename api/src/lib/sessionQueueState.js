'use strict';

const { isInteractiveSuperMasterSession } = require('./superMaster');
const { queuedCallback } = require('./callbackReceipts');

const MAX_QUEUE_CHARS = 30000;
// Session rows are chunked across up to 12 x 28,000-char Table properties.
const MAX_SESSION_CHARS = 280000;

class QueueError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function liveEditLock(session, now = Date.now()) {
  const lock = session.queueEditLock;
  return lock && Date.parse(lock.expiresAt) > now
    && (session.queuedTurns || []).some((item) => item.id === lock.itemId && !queuedCallback(item)) ? lock : null;
}

function queueSnapshot(session) {
  const handoff = session.kind !== 'room' && Object.entries(session.queueActiveTurns || {})
    .find(([, turn]) => turn.recoverOfTurnId && !turn.cancelRequestedAt);
  return {
    sessionId: session.sessionId,
    queuedTurns: (session.queuedTurns || []).filter((item) => !queuedCallback(item)),
    editLock: liveEditLock(session),
    queueVersion: Number(session.queueVersion || 0),
    queueCollapsed: Boolean(session.queueCollapsed),
    queueError: session.queueError || '',
    queuePaused: session.queuePaused || null,
    recoveredTurnIds: Array.isArray(session.queueRecoveredTurns) ? session.queueRecoveredTurns : [],
    recoveryResolutions: session.queueRecoveryResolutions || [],
    ...(handoff ? { recoveryHandoff: { turnId: handoff[0], hostId: handoff[1].hostId, createdAt: handoff[1].createdAt } } : {}),
    ...(isInteractiveSuperMasterSession(session) && session.activeRunner ? { activeRunner: session.activeRunner } : {}),
  };
}

function queuePatch(session, patch) {
  const result = { ...patch, queueVersion: Number(session.queueVersion || 0) + 1 };
  const prevQueuedLen = JSON.stringify(session.queuedTurns || []).length;
  const nextQueuedLen = JSON.stringify(
    Object.prototype.hasOwnProperty.call(result, 'queuedTurns') ? (result.queuedTurns || []) : (session.queuedTurns || []),
  ).length;
  if (nextQueuedLen > prevQueuedLen && nextQueuedLen > MAX_QUEUE_CHARS) {
    throw new QueueError(413, 'Session queue exceeds the storage budget; shorten or remove queued messages.');
  }
  const prevSessionLen = JSON.stringify(session).length;
  const nextSessionLen = JSON.stringify({ ...session, ...result }).length;
  if (nextSessionLen > prevSessionLen && nextSessionLen > MAX_SESSION_CHARS) {
    throw new QueueError(413, 'Session queue exceeds the storage budget; shorten or remove queued messages.');
  }
  return result;
}

module.exports = { QueueError, liveEditLock, queueSnapshot, queuePatch, MAX_QUEUE_CHARS, MAX_SESSION_CHARS };
