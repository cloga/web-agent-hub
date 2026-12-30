'use strict';

const { findMemberById, signSessionToken } = require('./auth');
const { EVENT_TYPES, buildEnvelope, sessionGroup } = require('./protocol');
const { sendToGroup: defaultSendToGroup } = require('./webPubSub');
const { isSessionBoundToStackChan, normalizeDirectPhaseProfile } = require('./directPhase');

const MAX_PENDING_CALLBACKS = 30;
const MAX_CARD_BODY_CHARS = 4000;
const MAX_VOICE_CARD_BODY_CHARS = 1200;
const MAX_WAKE_BODY_CHARS = 2500;

async function isVoiceOrDeviceSession(store, session) {
  if (!session) return false;
  if (normalizeDirectPhaseProfile(session.phaseProfile) === 'stackchan') return true;
  if (session.sessionId && await isSessionBoundToStackChan(store, session.sessionId)) return true;
  return false;
}

function cleanSingleLine(raw, maxLen = 200) {
  return typeof raw === 'string'
    ? raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen)
    : '';
}

function cleanMultiline(raw, maxLen = MAX_CARD_BODY_CHARS) {
  return typeof raw === 'string'
    ? raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').trim().slice(0, maxLen)
    : '';
}

function upsertChiefHandoffCallbackMap(existingMap, turnId, entry) {
  const next = existingMap && typeof existingMap === 'object' && !Array.isArray(existingMap)
    ? { ...existingMap }
    : {};
  next[turnId] = entry;
  const keys = Object.keys(next);
  if (keys.length > MAX_PENDING_CALLBACKS) {
    keys.sort((a, b) => String(next[a]?.createdAt || '').localeCompare(String(next[b]?.createdAt || '')));
    for (const oldKey of keys.slice(0, keys.length - MAX_PENDING_CALLBACKS)) {
      delete next[oldKey];
    }
  }
  return next;
}

async function registerChiefHandoffCallback(store, chiefSessionId, {
  turnId,
  sourceSessionId,
  memberId,
  summary,
  scope = 'action',
  runId = '',
} = {}) {
  if (!store || !chiefSessionId || !turnId || !sourceSessionId || !memberId || scope !== 'action') return false;
  const entry = {
    turnId,
    sourceSessionId,
    memberId,
    summary: cleanSingleLine(summary || 'Chief 转交事项', 200),
    scope,
    ...(runId ? { runId } : {}),
    createdAt: new Date().toISOString(),
  };
  if (typeof store.mutateSession === 'function') {
    await store.mutateSession(chiefSessionId, (latest) => ({
      patch: {
        chiefHandoffCallbacks: upsertChiefHandoffCallbackMap(latest?.chiefHandoffCallbacks, turnId, entry),
      },
    })).catch(() => {});
    return true;
  }
  if (typeof store.getSession === 'function' && typeof store.updateSession === 'function') {
    const latest = await store.getSession(chiefSessionId).catch(() => null);
    if (!latest) return false;
    await store.updateSession(chiefSessionId, {
      chiefHandoffCallbacks: upsertChiefHandoffCallbackMap(latest.chiefHandoffCallbacks, turnId, entry),
    }).catch(() => {});
    return true;
  }
  return false;
}

function formatChiefHandoffCallbackCard(entry, { ok, body, maxBodyChars = MAX_CARD_BODY_CHARS }) {
  const summary = cleanSingleLine(entry?.summary || 'Chief 转交事项', 200);
  const badge = ok ? '✅ Chief 交接已完成' : '⚠️ Chief 交接执行失败';
  const lines = [
    `**${badge}** · \`${cleanSingleLine(entry?.turnId || '', 64)}\``,
    `- **事项**：${summary}`,
  ];
  const cleanBody = cleanMultiline(body, maxBodyChars);
  if (cleanBody) lines.push('', cleanBody);
  return lines.join('\n');
}

function buildChiefHandoffWakePrompt(entry, { ok, body }) {
  const summary = cleanSingleLine(entry?.summary || 'Chief 转交事项', 200);
  const turnId = cleanSingleLine(entry?.turnId || '', 64);
  const cleanBody = cleanMultiline(body, MAX_WAKE_BODY_CHARS);
  if (ok) {
    return [
      `[Chief 交接完成回调 · turnId=${turnId}] Chief 已完成「${summary}」。`,
      '请立即基于以下 Chief 执行结果继续后续步骤、核验状态或向用户汇报（无需重复执行 Chief 已完成的工作）：',
      cleanBody || '（Chief 未返回额外正文）',
    ].join('\n');
  }
  return [
    `[Chief 交接失败回调 · turnId=${turnId}] Chief 执行「${summary}」失败。`,
    '请立即分析失败原因并主动采取补救措施或向用户说明阻塞点（严禁原样死循环重复转交）：',
    cleanBody || '（Chief 未返回具体错误信息）',
  ].join('\n');
}

async function claimMatchingCallbacks(store, chiefSession, candidateTurnIds) {
  const latestSnapshot = typeof store.getSession === 'function'
    ? await store.getSession(chiefSession.sessionId).catch(() => chiefSession)
    : chiefSession;
  const rawMap = latestSnapshot?.chiefHandoffCallbacks;
  if (!rawMap || typeof rawMap !== 'object') return [];
  const matchedIds = candidateTurnIds.filter((id) => id && rawMap[id] && !rawMap[id].claimedAt);
  if (matchedIds.length === 0) return [];

  if (typeof store.mutateSession === 'function') {
    const mutation = await store.mutateSession(chiefSession.sessionId, (latest) => {
      const map = latest?.chiefHandoffCallbacks;
      if (!map || typeof map !== 'object') return { abort: true, result: [] };
      const next = { ...map };
      const claimedThisAttempt = [];
      for (const id of candidateTurnIds) {
        if (id && next[id] && !next[id].claimedAt) {
          claimedThisAttempt.push({ ...next[id], turnId: id });
          delete next[id];
        }
      }
      if (claimedThisAttempt.length === 0) return { abort: true, result: [] };
      return { patch: { chiefHandoffCallbacks: next }, result: claimedThisAttempt };
    }).catch(() => null);
    return Array.isArray(mutation?.result) ? mutation.result : [];
  }

  const claimed = matchedIds.map((id) => ({ ...rawMap[id], turnId: id }));
  if (typeof store.updateSession === 'function') {
    const next = { ...rawMap };
    for (const id of matchedIds) delete next[id];
    await store.updateSession(chiefSession.sessionId, { chiefHandoffCallbacks: next }).catch(() => {});
  }
  return claimed;
}

async function publishChiefHandoffCallbacksIfNeeded(store, {
  chiefSession,
  turnIds = [],
  message,
  sendToGroup = defaultSendToGroup,
  enqueueSessionTurnImpl = null,
} = {}) {
  if (!store || !chiefSession?.isSuperMaster || !message || message.hidden) return [];
  const isAssistantReply = message.role === 'assistant';
  const isSystemFailure = message.role === 'system' && message.status === 'failed';
  if (!isAssistantReply && !isSystemFailure) return [];

  const uniqueTurnIds = [...new Set(turnIds.map((id) => String(id || '').trim()).filter(Boolean))];
  if (uniqueTurnIds.length === 0) return [];

  const claimedEntries = await claimMatchingCallbacks(store, chiefSession, uniqueTurnIds);
  if (claimedEntries.length === 0) return [];

  const ok = isAssistantReply && message.status !== 'failed';
  const body = String(message.content || message.error || '').trim();
  const results = [];

  for (const entry of claimedEntries) {
    try {
      const sourceSession = typeof store.getSession === 'function'
        ? await store.getSession(entry.sourceSessionId).catch(() => null)
        : null;
      if (!sourceSession || sourceSession.archivedAt || typeof store.appendMessage !== 'function') {
        results.push({ turnId: entry.turnId, posted: false, wakeStatus: 'skipped' });
        continue;
      }

      const isVoiceSession = await isVoiceOrDeviceSession(store, sourceSession);
      const content = formatChiefHandoffCallbackCard(entry, {
        ok,
        body,
        maxBodyChars: isVoiceSession ? MAX_VOICE_CARD_BODY_CHARS : MAX_CARD_BODY_CHARS,
      });
      const saved = await store.appendMessage(entry.sourceSessionId, {
        role: 'assistant',
        content,
        senderId: chiefSession.hostId || 'chief',
        senderName: 'Chief (Super Master)',
        hostId: chiefSession.hostId || '',
      });
      if (saved) {
        await sendToGroup({
          group: sessionGroup(entry.sourceSessionId),
          message: buildEnvelope(EVENT_TYPES.MESSAGE_CREATED, { message: saved }, {
            sessionId: entry.sourceSessionId,
            hostId: chiefSession.hostId || '',
          }),
        }).catch(() => {});
      }

      let wakeStatus = 'skipped';
      const canWake = Boolean(
        saved
        && !isVoiceSession
        && sourceSession.kind !== 'room'
        && sourceSession.chatPreferences?.executionMode !== 'readonly',
      );
      const requester = canWake ? findMemberById(entry.memberId) : null;
      if (canWake && requester) {
        const wakeFn = typeof enqueueSessionTurnImpl === 'function'
          ? enqueueSessionTurnImpl
          : require('../functions/sessionQueue').enqueueSessionTurn;
        const clientItemId = `chh_cb_${String(entry.turnId).replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 64);
        const prompt = buildChiefHandoffWakePrompt(entry, { ok, body });
        try {
          const token = signSessionToken(requester.memberId);
          const res = await wakeFn(
            {
              method: 'POST',
              headers: { cookie: `hub_session=${token}` },
              params: { sessionId: entry.sourceSessionId },
            },
            { prompt, clientItemId },
          );
          wakeStatus = res && res.status >= 200 && res.status < 300
            ? (res.jsonBody?.queued ? 'queued' : 'dispatched')
            : 'wake_failed';
        } catch {
          wakeStatus = 'wake_failed';
        }
      }
      results.push({ turnId: entry.turnId, posted: Boolean(saved), wakeStatus, messageId: saved?.messageId || '' });
    } catch {
      results.push({ turnId: entry.turnId, posted: false, wakeStatus: 'error' });
    }
  }
  return results;
}

module.exports = {
  registerChiefHandoffCallback,
  formatChiefHandoffCallbackCard,
  buildChiefHandoffWakePrompt,
  publishChiefHandoffCallbacksIfNeeded,
};
