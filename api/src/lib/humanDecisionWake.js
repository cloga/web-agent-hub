'use strict';

const { canMemberAccessSession } = require('./auth');
const { PROJECT_COORDINATOR_ROLE, ROLES, ROUTED_FOLLOWUP_ROLE } = require('./protocol');
const { isRelayOnlyTarget } = require('./cloudAgentSanitizers');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const { LEAD_TRIAGE_ROLE } = require('./leadTriage');
const { activeProjectForLead, isProjectCoordinator } = require('./projects');

const HARD_DENIAL_CODES = new Set([
  'DIRECT_PHASE_ARCHIVED',
  'SUPER_MASTER_ARCHIVED',
  'VERIFIER_READONLY_ARCHIVE',
  'PROJECT_SESSION_UNAVAILABLE',
]);

const READONLY_INTERNAL_ROLES = new Set([
  VERIFIER_ROLE,
  LEAD_TRIAGE_ROLE,
  ROUTED_FOLLOWUP_ROLE,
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

async function isReadonlyWatchTarget(store, session) {
  if (!session || !session.dshSessionId || session.kind === 'room') return false;
  if (typeof store.listHosts !== 'function') return true;
  const hosts = await store.listHosts();
  const host = (Array.isArray(hosts) ? hosts : []).find((item) => item && item.hostId === session.hostId);
  return Boolean(
    host?.adapterType === 'copilot-cli'
    && (host.workspaceTree || []).some((workspace) =>
      (workspace.sessions || []).some((entry) => entry && entry.sessionId === session.dshSessionId)),
  );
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
  const hasDeniedOutbox = (latestSession.queueOutbox || []).some(
    (entry) => entry && entry.turnId === turnId && Boolean(entry.deniedAt),
  );
  if (hasDeniedOutbox) {
    return {
      status: 'write_back_only',
      turnId,
      ...(latestSession.queueError ? { error: String(latestSession.queueError).slice(0, 300) } : {}),
    };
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

async function detectAcrossSourceAndSuccessor(store, sourceSessionId, latestSource, memberId, clientItemId) {
  const candidates = [];
  for (const sid of [sourceSessionId, latestSource?.nextSessionId, latestSource?.rolloverTargetId]) {
    if (sid && !candidates.includes(sid)) candidates.push(sid);
  }
  for (const sid of candidates) {
    const detected = await detectQueuedOrDispatched(store, sid, memberId, clientItemId, null);
    if (detected) return detected;
  }
  return null;
}

async function appendPassiveWriteBack(store, session, member, sourceSessionId, content) {
  if (!session || session.archivedAt || session.rolloverTargetId) return false;
  if (READONLY_INTERNAL_ROLES.has(session.sessionRole)) return false;
  if ((session.isSuperMaster || session.sessionRole === PROJECT_COORDINATOR_ROLE) && session.memberId !== member.memberId) {
    return false;
  }
  if (member.role !== ROLES.OWNER && session.memberId !== member.memberId) return false;
  if (typeof store.appendMessage !== 'function') return false;

  try {
    if (await isRelayOnlyTarget(store, session)) return false;
    if (await isReadonlyWatchTarget(store, session)) return false;
    if (isProjectCoordinator(session) && !await activeProjectForLead(store, session)) return false;
    const nodes = typeof store.listAgentNodes === 'function' ? await store.listAgentNodes() : [];
    const nodeMap = new Map((Array.isArray(nodes) ? nodes : []).map((node) => [node.agentId, node]));
    if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
      return false;
    }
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
  questionDispatched = false,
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
      sessionWakeStatus: approvalDispatched ? 'approval_dispatched' : (questionDispatched ? 'question_dispatched' : 'skipped'),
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
      sessionWakeStatus: approvalDispatched ? 'approval_dispatched' : (questionDispatched ? 'question_dispatched' : 'skipped'),
    };
  }

  const content = formatDecisionWriteBackContent(item);

  // Runtime approval and live question hooks already wake the blocked turn via realtime frames;
  // dismissed items intentionally record an audit line without waking the Agent.
  const isLiveQuestionHandled = Boolean(item.questionId && !item.questionTimedOut && questionDispatched);
  if (item.approvalId || isLiveQuestionHandled || item.status === 'dismissed') {
    const writeBackOk = await appendPassiveWriteBack(store, session, member, item.sourceSessionId, content);
    const sessionWakeStatus = item.approvalId
      ? (approvalDispatched ? 'approval_dispatched' : (writeBackOk ? 'write_back_only' : 'skipped'))
      : (isLiveQuestionHandled ? 'question_dispatched' : (writeBackOk ? 'dismissed' : 'skipped'));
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
    const latestSourceOnOk = typeof store.getSession === 'function'
      ? await store.getSession(item.sourceSessionId).catch(() => null)
      : null;
    const writeBackOk = await appendPassiveWriteBack(store, latestSourceOnOk, member, item.sourceSessionId, content);
    return {
      writeBackOk,
      turnDispatched: false,
      turnQueued: false,
      wakeTurnId: '',
      sessionWakeStatus: writeBackOk ? 'write_back_only' : 'skipped',
    };
  }

  // Re-read source session after wake attempt (coordinator rollover may have archived source and enqueued on successor).
  const latestSource = typeof store.getSession === 'function'
    ? await store.getSession(item.sourceSessionId).catch(() => null)
    : null;
  const partial = await detectAcrossSourceAndSuccessor(
    store,
    item.sourceSessionId,
    latestSource,
    member.memberId,
    clientItemId,
  );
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

  const writeBackOk = await appendPassiveWriteBack(store, latestSource, member, item.sourceSessionId, content);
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
