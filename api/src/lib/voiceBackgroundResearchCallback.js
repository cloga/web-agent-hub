'use strict';

const { EVENT_TYPES, buildEnvelope, sessionGroup } = require('./protocol');
const { isVoiceCallbackSession, RESEARCH_CALLBACK_PREFIX } = require('./callbackReceipts');
const { publishDispatchSessionMessage } = require('./dispatchSessionLinks');
const { sendToGroup: defaultSendToGroup } = require('./webPubSub');

const MAX_VOICE_CARD_BODY_CHARS = 1800;
const MAX_WEB_CARD_BODY_CHARS = 4000;

function cleanSingleLine(raw, maxChars = 160) {
  return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function cleanMultiline(raw, maxChars = MAX_WEB_CARD_BODY_CHARS) {
  const normalized = String(raw || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function formatVoiceBackgroundResearchCard(run, { ok, body, maxBodyChars = MAX_WEB_CARD_BODY_CHARS } = {}) {
  const summary = cleanSingleLine(run?.summary || '后台深度研究', 160);
  const badge = ok ? '✅ 后台深度研究已完成' : '⚠️ 后台深度研究未完成';
  const modelParts = [
    cleanSingleLine(run?.model || '', 80),
    cleanSingleLine(run?.reasoningEffort || '', 24),
  ].filter(Boolean);
  const modelBadge = modelParts.length ? ` · \`${modelParts.join(' / ')}\`` : '';
  const lines = [
    `**${badge}**${modelBadge}`,
    `- **主题**：${summary}`,
  ];
  const cleanBody = cleanMultiline(body, maxBodyChars);
  if (cleanBody) lines.push('', cleanBody);
  return lines.join('\n');
}

async function publishVoiceBackgroundResearchCallback(store, run, { sendToGroup = defaultSendToGroup } = {}) {
  if (!store || !run || run.kind !== 'voice_background_research' || !run.sourceSessionId || run.status === 'running') {
    return { posted: false, skipped: true };
  }

  const cardId = `${RESEARCH_CALLBACK_PREFIX}${run.runId}`;
  const sourceSession = await store.getSession(run.sourceSessionId);
  if (!sourceSession || sourceSession.archivedAt || await store.getMessage(run.sourceSessionId, cardId)) {
    return { posted: false, skipped: true, cardId };
  }

  const entry = Array.isArray(run.results) && run.results[0] ? run.results[0] : null;
  const ok = run.status === 'completed'
    && entry?.status === 'ok'
    && Boolean(String(entry?.answer || '').trim());
  const body = ok
    ? String(entry.answer || '').trim()
    : String(entry?.error || '后台深度研究未返回结果。').trim();

  const isVoice = await isVoiceCallbackSession(store, sourceSession);
  const maxBodyChars = isVoice ? MAX_VOICE_CARD_BODY_CHARS : MAX_WEB_CARD_BODY_CHARS;
  const content = formatVoiceBackgroundResearchCard(run, { ok, body, maxBodyChars });

  const saved = await store.appendMessage(run.sourceSessionId, {
    messageId: cardId,
    turnId: run.runId,
    role: 'assistant',
    status: ok ? 'completed' : 'failed',
    content,
    senderId: run.targetHostId || 'background-research',
    senderName: '后台深度研究',
    hostId: run.targetHostId || '',
    meta: {
      backgroundResearch: true,
      runId: run.runId,
      summary: run.summary || '',
      model: run.model || '',
      reasoningEffort: run.reasoningEffort || '',
    },
  }, { insertOnly: true });

  if (saved) {
    await sendToGroup({
      group: sessionGroup(run.sourceSessionId),
      message: buildEnvelope(EVENT_TYPES.MESSAGE_CREATED, { message: saved }, {
        sessionId: run.sourceSessionId,
        hostId: run.targetHostId || sourceSession.hostId || '',
        turnId: run.runId,
      }),
    }).catch((error) => {
      console.warn('[voice.background_research] Failed to broadcast callback card:', error.message);
    });
    await publishDispatchSessionMessage(sendToGroup, sourceSession, saved);
  }

  return { posted: Boolean(saved), cardId };
}

module.exports = {
  formatVoiceBackgroundResearchCard,
  publishVoiceBackgroundResearchCallback,
};
