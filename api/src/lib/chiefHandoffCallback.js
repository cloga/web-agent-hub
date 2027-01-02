'use strict';

const { findMemberById, signSessionToken } = require('./auth');
const { EVENT_TYPES, buildEnvelope, sessionGroup } = require('./protocol');
const { sendToGroup: defaultSendToGroup } = require('./webPubSub');
const { callbackClientItemId, callbackMessageId, isVoiceCallbackSession, callbackWakeStatus } = require('./callbackReceipts');
const {
  createDispatchSessionLinkResolver, publishDispatchSessionMessage, withDispatchSessionLinks, withoutDispatchSessionLinks,
} = require('./dispatchSessionLinks');

const MAX_PENDING_CALLBACKS = 30;
const MAX_CARD_BODY_CHARS = 4000;
const MAX_VOICE_CARD_BODY_CHARS = 1200;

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
  highPrivacy = false,
  runId = '',
} = {}) {
  if (!store || !chiefSessionId || !turnId || !sourceSessionId || !memberId || (scope !== 'action' && scope !== 'readonly')) return false;
  const source = await store.getSession(sourceSessionId);
  if (!source || source.chiefHandoffs?.some((receipt) => receipt?.handoffTurnId === turnId && receipt.consumedAt)) return false;
  const entry = {
    turnId,
    sourceSessionId,
    memberId,
    summary: cleanSingleLine(summary || 'Chief 转交事项', 200),
    scope,
    highPrivacy: Boolean(highPrivacy),
    ...(runId ? { runId } : {}),
    createdAt: new Date().toISOString(),
  };
  const { session } = await store.mutateSession(chiefSessionId, (latest) => latest.chiefHandoffCallbacks?.[turnId]
    ? { abort: true }
    : { patch: { chiefHandoffCallbacks: upsertChiefHandoffCallbackMap(latest.chiefHandoffCallbacks, turnId, entry) } });
  return Boolean(session);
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

function buildChiefHandoffWakePrompt(entry, { ok, body, cardId }) {
  const summary = cleanSingleLine(entry?.summary || 'Chief 转交事项', 200);
  const turnId = cleanSingleLine(entry?.turnId || '', 64);
  return [
    `[Chief 交接${ok ? '完成' : '失败'}回调 · turnId=${turnId} · callbackMessageId=${cardId}] ${summary}`,
    cleanSingleLine(body, 200),
    '仅在需要后续编排或补救时回复。结果卡已完整交代时不要回复或复述，不要重复执行。',
  ].filter(Boolean).join('\n');
}

async function claimMatchingCallbacks(store, chiefSession, candidateTurnIds) {
  const latest = await store.getSession(chiefSession.sessionId);
  if (!candidateTurnIds.some((id) => latest?.chiefHandoffCallbacks?.[id] && !latest.chiefHandoffCallbacks[id].claimedAt)) return [];
  const claimedAt = new Date().toISOString();
  const { result } = await store.mutateSession(chiefSession.sessionId, (current) => {
    const next = { ...current.chiefHandoffCallbacks };
    const claimed = [];
    for (const id of candidateTurnIds) {
      if (next[id] && !next[id].claimedAt) {
        next[id] = { ...next[id], turnId: id, claimedAt };
        claimed.push(next[id]);
      }
    }
    return claimed.length ? { patch: { chiefHandoffCallbacks: next }, result: claimed } : { abort: true };
  }, { preserveUpdatedAt: true });
  return result || [];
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
  const isSystemFailure = message.role === 'system' && ['failed', 'error', 'cancelled'].includes(message.status);
  if (!isAssistantReply && !isSystemFailure) return [];

  const uniqueTurnIds = [...new Set(turnIds.map((id) => String(id || '').trim()).filter(Boolean))];
  if (uniqueTurnIds.length === 0) return [];

  const claimedEntries = await claimMatchingCallbacks(store, chiefSession, uniqueTurnIds);
  if (claimedEntries.length === 0) return [];

  const ok = isAssistantReply && !['failed', 'error', 'cancelled'].includes(message.status);
  const body = String(message.content || message.error || '').trim();
  const results = [];

  for (const entry of claimedEntries) {
    try {
      const sourceSession = await store.getSession(entry.sourceSessionId);
      const cardId = callbackMessageId('chief', entry.turnId);
      if (!sourceSession || sourceSession.archivedAt
        || sourceSession.chiefHandoffs?.some((receipt) => receipt?.handoffTurnId === entry.turnId && receipt.consumedAt)
        || await store.getMessage(entry.sourceSessionId, cardId)) {
        results.push({ turnId: entry.turnId, posted: false, wakeStatus: 'skipped' });
        continue;
      }

      const isVoiceSession = await isVoiceCallbackSession(store, sourceSession);
      const content = formatChiefHandoffCallbackCard(entry, {
        ok,
        body,
        maxBodyChars: isVoiceSession ? MAX_VOICE_CARD_BODY_CHARS : MAX_CARD_BODY_CHARS,
      });
      const requester = findMemberById(entry.memberId);
      const resolver = createDispatchSessionLinkResolver(store, requester);
      const card = await withDispatchSessionLinks({
        messageId: cardId,
        role: 'assistant',
        content,
        // Entries registered before privacy tracking must stay off the speaker.
        meta: { chiefCallback: true, scope: entry.scope, highPrivacy: entry.highPrivacy !== false, handoffTurnId: entry.turnId },
        senderId: chiefSession.hostId || 'chief',
        senderName: 'Chief (Super Master)',
        hostId: chiefSession.hostId || '',
      }, () => resolver.forHandoff(sourceSession, {
        chiefSessionId: chiefSession.sessionId, handoffTurnId: entry.turnId, scope: entry.scope,
      }));
      const saved = await store.appendMessage(entry.sourceSessionId, card, { insertOnly: true });
      if (saved) {
        await sendToGroup({
          group: sessionGroup(entry.sourceSessionId),
          message: buildEnvelope(EVENT_TYPES.MESSAGE_CREATED, { message: withoutDispatchSessionLinks(saved) }, {
            sessionId: entry.sourceSessionId,
            hostId: chiefSession.hostId || '',
          }),
        }).catch(() => {});
        await publishDispatchSessionMessage(sendToGroup, sourceSession, saved);
      }

      let wakeStatus = isVoiceSession ? 'skipped_voice_session' : 'skipped';
      const canWake = Boolean(
        saved
        && !isVoiceSession
        && sourceSession.kind !== 'room'
        && sourceSession.chatPreferences?.executionMode !== 'readonly',
      );
      if (canWake && requester) {
        const wakeFn = typeof enqueueSessionTurnImpl === 'function'
          ? enqueueSessionTurnImpl
          : require('../functions/sessionQueue').enqueueSessionTurn;
        const clientItemId = callbackClientItemId('chief', entry.turnId);
        const prompt = buildChiefHandoffWakePrompt(entry, { ok, body, cardId });
        try {
          const token = signSessionToken(requester.memberId);
          const res = await wakeFn(
            {
              method: 'POST',
              headers: { cookie: `hub_session=${token}` },
              params: { sessionId: entry.sourceSessionId },
            },
            { prompt, clientItemId },
            { internalCallback: { kind: 'chief', refId: entry.turnId, callbackMessageId: cardId } },
          );
          wakeStatus = callbackWakeStatus(res);
        } catch (error) {
          console.warn('[chief.handoff] Callback wake failed:', error.message);
          wakeStatus = 'wake_failed';
        }
      }
      results.push({ turnId: entry.turnId, posted: Boolean(saved), wakeStatus, messageId: saved?.messageId || '' });
    } catch (error) {
      console.warn('[chief.handoff] Callback publication failed:', error.message);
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
