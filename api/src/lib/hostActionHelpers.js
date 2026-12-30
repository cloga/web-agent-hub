'use strict';

const crypto = require('node:crypto');
const {
  canMemberAccessAgentNode,
  canMemberDispatchHost,
  findMemberById,
  signSessionToken,
} = require('./auth');
const {
  EVENT_TYPES,
  ROLES,
  buildEnvelope,
  sessionGroup,
} = require('./protocol');
const { sendToGroup: defaultSendToGroup } = require('./webPubSub');
const { mergeAgentWithHeartbeat } = require('../functions/hosts');
const { callbackClientItemId, callbackMessageId, isVoiceCallbackSession, callbackWakeStatus } = require('./callbackReceipts');

const MAX_TASK_CHARS = 6000;
const HOST_ACTION_OK_RE = /\[HOST_ACTION_OK\]/gi;
const HOST_ACTION_FAILED_RE = /\[HOST_ACTION_FAILED\]/gi;
const UNMARKED_FAILURE_PATTERNS = Object.freeze([
  /^\s*(?:\*{0,2})(?:执行受阻|执行失败|操作失败|任务失败|无法执行|部署失败)(?:\*{0,2})(?:$|[\s：:，,。!！\-—])/m,
  /Host key verification failed/i,
  /退出码[：:\s*]*[1-9]\d*/,
  /\bexit\s*code[：:\s*]*[1-9]\d*/i,
]);

function cleanSingleLine(raw, maxLen = 200) {
  return typeof raw === 'string'
    ? raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen)
    : '';
}

function cleanMultiline(raw, maxLen = MAX_TASK_CHARS) {
  return typeof raw === 'string'
    ? raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').trim().slice(0, maxLen)
    : '';
}

function stripHostActionMarkers(text) {
  return String(text || '')
    .replace(HOST_ACTION_OK_RE, '')
    .replace(HOST_ACTION_FAILED_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function classifyHostActionOutcome(rawStatus, rawAnswer = '', rawError = '') {
  const norm = String(rawStatus || 'ok').trim().toLowerCase();
  const cleanAnswer = stripHostActionMarkers(rawAnswer);
  const cleanError = cleanSingleLine(rawError || '', 1000);
  if (norm === 'timeout') {
    return { status: 'timeout', answer: cleanAnswer, error: cleanError };
  }
  if (norm !== 'ok' && norm !== 'completed') {
    return { status: 'failed', answer: cleanAnswer, error: cleanError };
  }
  const hasFailedMarker = /\[HOST_ACTION_FAILED\]/i.test(String(rawAnswer || ''));
  const hasOkMarker = /\[HOST_ACTION_OK\]/i.test(String(rawAnswer || ''));
  if (hasFailedMarker || cleanError) {
    return { status: 'failed', answer: cleanAnswer, error: cleanError };
  }
  if (hasOkMarker) {
    return { status: 'completed', answer: cleanAnswer, error: cleanError };
  }
  if (UNMARKED_FAILURE_PATTERNS.some((re) => re.test(cleanAnswer))) {
    return { status: 'failed', answer: cleanAnswer, error: cleanError };
  }
  return { status: 'completed', answer: cleanAnswer, error: cleanError };
}

function buildDirectHostActionPrompt({ sourceSession, sourceHostId, targetHostId = '', targetDisplayName = '', summary, task }) {
  const title = cleanSingleLine(sourceSession?.title || sourceSession?.sessionId || '来源会话', 120);
  const targetLabel = cleanSingleLine(targetDisplayName || targetHostId || '目标宿主机', 80);
  return [
    '[受控跨机单跳执行 · Direct 1-Hop Host Action（已获人工批准）]',
    `- 发起宿主机：${sourceHostId}`,
    `- 来源会话：${title} (${sourceSession?.sessionId || ''})`,
    `- 操作摘要：${summary}`,
    `- 本机直接执行：你当前已直接运行在目标宿主机（${targetLabel}）本地，请直接在当前环境执行本地命令，严禁对本机或目标主机名执行 ssh 跳转。`,
    '- 安全与边界：本次为单跳受控执行（hopCount=1），严禁再跳往其他宿主机，禁止执行未授权的 L3 合并/强推/删库/删除云资源或修改受保护控制面文件；严禁泄露任何明文密钥或 Token。',
    '- 输出与状态标记：完成后直接返回简洁、可核验的执行结果与关键证据（退出码、服务状态、变更摘要或报错原因），并在最后一行单独输出 `[HOST_ACTION_OK]`（全部成功且核验通过）或 `[HOST_ACTION_FAILED]`（任一步骤失败、受阻或未完成）。',
    '',
    '任务说明：',
    task,
  ].join('\n');
}

function formatHostActionCallbackCard(run, { status, answer, error, maxBodyChars = 6000 }) {
  const targetLabel = cleanSingleLine(run?.targetDisplayName || run?.targetHostId || '远端宿主机', 80);
  const summary = cleanSingleLine(run?.summary || '跨机执行任务', 200);
  const ok = status === 'completed';
  const badge = ok ? '✅ 跨机执行完成' : (status === 'timeout' ? '⏱️ 跨机执行超时' : '⚠️ 跨机执行失败');
  const lines = [
    `**${badge}** · \`${targetLabel}\`（\`${run?.runId || ''}\`）`,
    `- **任务**：${summary}`,
  ];
  const body = cleanMultiline(stripHostActionMarkers(ok ? answer : (error || answer)), maxBodyChars);
  if (body) lines.push('', body);
  return lines.join('\n');
}

function buildHostActionWakePrompt(run, { status, answer, error, cardId }) {
  const targetLabel = cleanSingleLine(run?.targetDisplayName || run?.targetHostId || '远端宿主机', 80);
  const summary = cleanSingleLine(run?.summary || '跨机执行任务', 200);
  const runId = cleanSingleLine(run?.runId || '', 64);
  const body = cleanSingleLine(stripHostActionMarkers(status === 'completed' ? answer : (error || answer)), 160);
  const label = status === 'completed' ? '完成' : status === 'timeout' ? '超时' : '失败';
  return [
    `[跨机执行${label}回调 · runId=${runId} · callbackMessageId=${cardId}] ${targetLabel}：${summary}`,
    body,
    '仅在需要后续编排或补救时回复。结果卡已完整交代时不要回复或复述，不要重复执行。',
  ].filter(Boolean).join('\n');
}

async function wakeSourceSessionForHostAction(
  store,
  run,
  session,
  { status, answer, error, cardId, isVoiceSession, enqueueSessionTurnImpl = null } = {},
) {
  if (!run?.runId || !run?.sourceSessionId || !session || session.archivedAt) return 'skipped';
  if (!isVoiceSession && (session.kind === 'room' || session.chatPreferences?.executionMode === 'readonly')) return 'skipped';
  const requester = findMemberById(run.memberId);
  if (!isVoiceSession && !requester) return 'skipped';

  const wakeClaimId = `wk_${crypto.randomBytes(6).toString('hex')}`;
  const claimed = await store.mutateSuperMasterRun(run.runId, (latest) => {
    if (!latest || latest.consumedInline || latest.callbackWakeStatus || latest.callbackWakeClaimId) return null;
    if (isVoiceSession) return { ...latest, callbackWakeStatus: 'skipped_voice_session' };
    return { ...latest, callbackWakeClaimId: wakeClaimId };
  });
  if (isVoiceSession) return claimed?.callbackWakeStatus || 'skipped_voice_session';
  if (!claimed || claimed.callbackWakeClaimId !== wakeClaimId || claimed.callbackWakeStatus) return 'skipped';

  const wakeFn = typeof enqueueSessionTurnImpl === 'function'
    ? enqueueSessionTurnImpl
    : require('../functions/sessionQueue').enqueueSessionTurn;
  const clientItemId = callbackClientItemId('host', run.runId);
  const prompt = buildHostActionWakePrompt(claimed, { status, answer, error, cardId });
  let wakeStatus = 'wake_failed';
  try {
    const token = signSessionToken(requester.memberId);
    const res = await wakeFn(
      {
        method: 'POST',
        headers: { cookie: `hub_session=${token}` },
        params: { sessionId: run.sourceSessionId },
      },
      { prompt, clientItemId },
      { internalCallback: { kind: 'host', refId: run.runId, callbackMessageId: cardId } },
    );
    wakeStatus = callbackWakeStatus(res);
  } catch (error) {
    console.warn('[host.action] Callback wake failed:', error.message);
  }
  await store.mutateSuperMasterRun(run.runId, (latest) => (
    latest ? { ...latest, callbackWakeStatus: wakeStatus } : null
  ));
  return wakeStatus;
}

async function publishCallbackCardIfNeeded(
  store,
  run,
  { sendToGroup = defaultSendToGroup, enqueueSessionTurnImpl = null } = {},
) {
  if (!run || !run.sourceSessionId || run.callbackMessageId) return null;
  const entry = Array.isArray(run.results) && run.results[0] ? run.results[0] : null;
  const finalStatus = String(run.status || entry?.status || '');
  if (!['completed', 'failed', 'timeout'].includes(finalStatus)) return null;

  const claimId = `cb_${crypto.randomBytes(6).toString('hex')}`;
  const claimed = await store.mutateSuperMasterRun(run.runId, (latest) => {
    if (!latest || latest.callbackMessageId || latest.callbackClaimId) return null;
    if (latest.consumedInline === true) return null;
    return { ...latest, callbackClaimId: claimId };
  });
  if (!claimed || claimed.callbackClaimId !== claimId || claimed.callbackMessageId) return null;

  try {
    const session = await store.getSession(run.sourceSessionId);
    if (!session || session.archivedAt) return null;
    const isVoiceSession = await isVoiceCallbackSession(store, session);
    const answerText = String(entry?.answer || '');
    const errorText = String(entry?.error || '');
    const content = formatHostActionCallbackCard(claimed, {
      status: finalStatus,
      answer: answerText,
      error: errorText,
      ...(isVoiceSession ? { maxBodyChars: 1200 } : {}),
    });
    const senderName = cleanSingleLine(claimed.targetDisplayName || claimed.targetHostId || 'Remote Host', 80);
    const cardId = callbackMessageId('host', run.runId);
    const saved = await store.appendMessage(run.sourceSessionId, {
      messageId: cardId,
      role: 'assistant',
      content,
      senderId: claimed.targetHostId,
      senderName,
      hostId: claimed.targetHostId,
    }, { insertOnly: true });
    await store.mutateSuperMasterRun(run.runId, (latest) => (
      latest ? { ...latest, callbackMessageId: saved.messageId } : null
    ));
    if (saved) {
      await sendToGroup({
        group: sessionGroup(run.sourceSessionId),
        message: buildEnvelope(EVENT_TYPES.MESSAGE_CREATED, { message: saved }, {
          sessionId: run.sourceSessionId,
          hostId: claimed.targetHostId,
        }),
      }).catch(() => {});
      await wakeSourceSessionForHostAction(store, claimed, session, {
        status: finalStatus,
        answer: answerText,
        error: errorText,
        cardId,
        isVoiceSession,
        enqueueSessionTurnImpl,
      }).catch((error) => console.warn('[host.action] Callback wake failed:', error.message));
    }
    return saved;
  } catch (error) {
    console.warn('[host.action] Callback publication failed:', error.message);
    await store.mutateSuperMasterRun(run.runId, (latest) => (
      latest && latest.callbackClaimId === claimId && !latest.callbackMessageId ? { ...latest, callbackClaimId: '' } : null
    )).catch((releaseError) => console.warn('[host.action] Callback claim release failed:', releaseError.message));
    return null;
  }
}

async function authorizeTargetHostForMember(store, member, targetHostId, workspaceId = '', now = Date.now()) {
  const [node, heartbeat] = await Promise.all([
    typeof store.getAgentNode === 'function' ? store.getAgentNode(targetHostId, { readOnly: true }) : null,
    typeof store.getHost === 'function' ? store.getHost(targetHostId) : null,
  ]);
  if (node && (node.enabled === false || node.disabled === true)) {
    return { ok: false, status: 403, code: 'TARGET_HOST_DISABLED', error: `Target host '${targetHostId}' is disabled.` };
  }
  const nodeMap = node ? new Map([[targetHostId, node]]) : new Map();
  if (!canMemberAccessAgentNode(member, targetHostId, node)) {
    return { ok: false, status: 403, code: 'TARGET_HOST_FORBIDDEN', error: `Member does not have access to target host '${targetHostId}'.` };
  }
  const dispatchPerm = canMemberDispatchHost(member, targetHostId, workspaceId ? { workspaceId } : null, nodeMap);
  if (!dispatchPerm || !dispatchPerm.allowed) {
    return { ok: false, status: 403, code: 'TARGET_HOST_FORBIDDEN', error: dispatchPerm?.reason || `Member cannot dispatch to '${targetHostId}'.` };
  }
  const merged = mergeAgentWithHeartbeat(node, heartbeat, now, member);
  if (merged.ownerOnly && member.role !== ROLES.OWNER) {
    return { ok: false, status: 403, code: 'TARGET_HOST_OWNER_ONLY', error: `Target host '${targetHostId}' requires owner role.` };
  }
  if (!merged.online) {
    return { ok: false, status: 409, code: 'TARGET_HOST_OFFLINE', error: `Target host '${targetHostId}' is currently offline.` };
  }
  return { ok: true, node, heartbeat, merged };
}

module.exports = {
  MAX_TASK_CHARS,
  cleanSingleLine,
  cleanMultiline,
  classifyHostActionOutcome,
  buildDirectHostActionPrompt,
  buildHostActionWakePrompt,
  formatHostActionCallbackCard,
  publishCallbackCardIfNeeded,
  authorizeTargetHostForMember,
};
