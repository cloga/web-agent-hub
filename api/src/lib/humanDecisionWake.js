'use strict';

const { ROLES } = require('./protocol');
const { isRelayOnlyTarget } = require('./cloudAgentSanitizers');

const HARD_DENIAL_CODES = new Set([
  'DIRECT_PHASE_ARCHIVED',
  'SUPER_MASTER_ARCHIVED',
  'VERIFIER_READONLY_ARCHIVE',
]);

function formatDecisionWriteBackContent(item) {
  const chosenLabel = item.status === 'dismissed'
    ? '已忽略'
    : (item.chosenOption?.label || item.chosenOption?.id || '');
  const notePart = item.note ? `（备注：${item.note}）` : '';
  const shaPart = item.headSha ? ` [SHA: ${item.headSha.slice(0, 12)}]` : '';
  return `[待你拍板已处理] ${item.title} → ${chosenLabel}${notePart}${shaPart}`;
}

function buildDecisionClientItemId(decisionId) {
  const safe = String(decisionId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  return `decision_${safe || 'unknown'}`.slice(0, 64);
}

async function detectQueuedOrDispatched(store, sessionId, memberId, clientItemId, snapshotBody = null) {
  if (!sessionId || typeof store.getSession !== 'function') return null;
  const latestSession = await store.getSession(sessionId).catch(() => null);
  if (!latestSession) return null;
  const receipt = (latestSession.queueReceipts || []).find(
    (entry) => entry && entry.memberId === memberId && entry.clientItemId === clientItemId,
  );
  if (!receipt || !receipt.itemId) return null;
  const itemId = receipt.itemId;
  const turnId = `t_${itemId}`;
  const queuedTurns = Array.isArray(snapshotBody?.queuedTurns)
    ? snapshotBody.queuedTurns
    : (Array.isArray(latestSession.queuedTurns) ? latestSession.queuedTurns : []);
  if (queuedTurns.some((entry) => entry && entry.id === itemId)) {
    return { status: 'queued', turnId };
  }
  const hasActiveOrDispatch = Boolean(
    latestSession.queueActiveTurns?.[turnId]
    || latestSession.queueDispatch?.turnId === turnId
    || (latestSession.queueOutbox || []).some((entry) => entry && entry.turnId === turnId && !entry.deniedAt),
  );
  if (hasActiveOrDispatch) {
    return { status: 'dispatched', turnId };
  }
  if (typeof store.getMessage === 'function') {
    const persisted = await store.getMessage(sessionId, `m_${turnId}`).catch(() => null);
    if (persisted?.role === 'user') {
      if (latestSession.queueError) {
        return { status: 'write_back_only', turnId, error: String(latestSession.queueError).slice(0, 300) };
      }
      return { status: 'dispatched', turnId };
    }
  }
  return null;
}

async function appendPassiveWriteBack(store, session, member, sourceSessionId, content) {
  const canWriteSession = Boolean(
    session && !session.archivedAt && (member.role === ROLES.OWNER || session.memberId === member.memberId),
  );
  if (!canWriteSession || typeof store.appendMessage !== 'function') return false;
  if (await isRelayOnlyTarget(store, session).catch(() => false)) return false;
  try {
    await store.appendMessage(sourceSessionId, {
      role: 'user',
      content,
      senderId: member.memberId,
      senderName: member.displayName || member.memberId,
    });
    return true;
  } catch {
    return false;
  }
}

async function wakeOrWriteBackDecisionSource({
  store,
  request,
  member,
  item,
  viaHost = false,
  alreadyResolved = false,
  approvalDispatched = false,
  enqueueSessionTurnImpl = null,
}) {
  if (viaHost || alreadyResolved) {
    return {
      writeBackOk: false,
      turnDispatched: false,
      turnQueued: false,
      wakeTurnId: '',
      sessionWakeStatus: 'skipped',
    };
  }

  if (!item.sourceSessionId) {
    return {
      writeBackOk: false,
      turnDispatched: false,
      turnQueued: false,
      wakeTurnId: '',
      sessionWakeStatus: approvalDispatched ? 'approval_dispatched' : 'skipped',
    };
  }

  const session = typeof store.getSession === 'function'
    ? await store.getSession(item.sourceSessionId).catch(() => null)
    : null;
  if (!session || session.archivedAt) {
    return {
      writeBackOk: false,
      turnDispatched: false,
      turnQueued: false,
      wakeTurnId: '',
      sessionWakeStatus: approvalDispatched ? 'approval_dispatched' : 'skipped',
    };
  }

  const content = formatDecisionWriteBackContent(item);

  // Runtime approval hooks already wake the blocked turn via turn.approval_decision;
  // dismissed items intentionally record an audit line without waking the Agent.
  if (item.approvalId || item.status === 'dismissed') {
    const writeBackOk = await appendPassiveWriteBack(store, session, member, item.sourceSessionId, content);
    const sessionWakeStatus = item.approvalId
      ? (approvalDispatched ? 'approval_dispatched' : (writeBackOk ? 'write_back_only' : 'skipped'))
      : (writeBackOk ? 'dismissed' : 'skipped');
    return {
      writeBackOk,
      turnDispatched: false,
      turnQueued: false,
      wakeTurnId: '',
      sessionWakeStatus,
    };
  }

  const wakeFn = typeof enqueueSessionTurnImpl === 'function'
    ? enqueueSessionTurnImpl
    : require('../functions/sessionQueue').enqueueSessionTurn;
  const clientItemId = buildDecisionClientItemId(item.decisionId);

  let wakeRes = null;
  let caughtErr = null;
  try {
    wakeRes = await wakeFn(
      {
        method: 'POST',
        headers: request.headers,
        params: { sessionId: item.sourceSessionId },
      },
      {
        prompt: content,
        clientItemId,
      },
    );
  } catch (err) {
    caughtErr = err;
  }

  if (wakeRes && wakeRes.status >= 200 && wakeRes.status < 300) {
    const body = wakeRes.jsonBody && typeof wakeRes.jsonBody === 'object' ? wakeRes.jsonBody : {};
    if (body.relayOnly) {
      const dispatched = Boolean(body.realtimeDispatched);
      return {
        writeBackOk: true,
        turnDispatched: dispatched,
        turnQueued: !dispatched,
        wakeTurnId: String(body.turnId || ''),
        sessionWakeStatus: dispatched ? 'dispatched' : 'queued',
      };
    }
    const targetSessionId = body.sessionId || item.sourceSessionId;
    const detected = await detectQueuedOrDispatched(store, targetSessionId, member.memberId, clientItemId, body);
    if (detected?.status === 'queued') {
      return {
        writeBackOk: true,
        turnDispatched: false,
        turnQueued: true,
        wakeTurnId: detected.turnId,
        sessionWakeStatus: 'queued',
      };
    }
    if (detected?.status === 'dispatched') {
      return {
        writeBackOk: true,
        turnDispatched: true,
        turnQueued: false,
        wakeTurnId: detected.turnId,
        sessionWakeStatus: 'dispatched',
      };
    }
    if (detected?.status === 'write_back_only') {
      return {
        writeBackOk: true,
        turnDispatched: false,
        turnQueued: false,
        wakeTurnId: '',
        sessionWakeStatus: 'write_back_only',
        ...(detected.error ? { wakeError: detected.error } : {}),
      };
    }
    if (body.turnId) {
      return {
        writeBackOk: true,
        turnDispatched: true,
        turnQueued: false,
        wakeTurnId: String(body.turnId),
        sessionWakeStatus: 'dispatched',
      };
    }
    const writeBackOk = await appendPassiveWriteBack(store, session, member, item.sourceSessionId, content);
    return {
      writeBackOk,
      turnDispatched: false,
      turnQueued: false,
      wakeTurnId: '',
      sessionWakeStatus: writeBackOk ? 'write_back_only' : 'skipped',
    };
  }

  // If mutate succeeded before a transient drain failure, avoid duplicating the user message.
  const partial = await detectQueuedOrDispatched(store, item.sourceSessionId, member.memberId, clientItemId, null);
  if (partial?.status === 'queued') {
    return {
      writeBackOk: true,
      turnDispatched: false,
      turnQueued: true,
      wakeTurnId: partial.turnId,
      sessionWakeStatus: 'queued',
    };
  }
  if (partial?.status === 'dispatched') {
    return {
      writeBackOk: true,
      turnDispatched: true,
      turnQueued: false,
      wakeTurnId: partial.turnId,
      sessionWakeStatus: 'dispatched',
    };
  }
  if (partial?.status === 'write_back_only') {
    return {
      writeBackOk: true,
      turnDispatched: false,
      turnQueued: false,
      wakeTurnId: '',
      sessionWakeStatus: 'write_back_only',
      ...(partial.error ? { wakeError: partial.error } : {}),
    };
  }

  const status = Number(wakeRes?.status) || 500;
  const code = String(wakeRes?.jsonBody?.code || '');
  const wakeError = String(
    wakeRes?.jsonBody?.error || caughtErr?.message || 'Failed to wake source session.',
  ).slice(0, 300);

  if (status === 401 || status === 403 || status === 404 || HARD_DENIAL_CODES.has(code)) {
    return {
      writeBackOk: false,
      turnDispatched: false,
      turnQueued: false,
      wakeTurnId: '',
      sessionWakeStatus: status === 403 ? 'forbidden' : 'skipped',
      wakeError,
    };
  }

  const writeBackOk = await appendPassiveWriteBack(store, session, member, item.sourceSessionId, content);
  return {
    writeBackOk,
    turnDispatched: false,
    turnQueued: false,
    wakeTurnId: '',
    sessionWakeStatus: writeBackOk ? 'write_back_only' : 'skipped',
    wakeError,
  };
}

module.exports = {
  buildDecisionClientItemId,
  formatDecisionWriteBackContent,
  wakeOrWriteBackDecisionSource,
};
