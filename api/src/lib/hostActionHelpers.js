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
const { isSessionBoundToStackChan, normalizeDirectPhaseProfile } = require('./directPhase');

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

function formatHostActionCallbackCard(run, { status, answer, error }) {
  const targetLabel = cleanSingleLine(run?.targetDisplayName || run?.targetHostId || '远端宿主机', 80);
  const summary = cleanSingleLine(run?.summary || '跨机执行任务', 200);
  const ok = status === 'completed';
  const badge = ok ? '✅ 跨机执行完成' : (status === 'timeout' ? '⏱️ 跨机执行超时' : '⚠️ 跨机执行失败');
  const lines = [
    `**${badge}** · \`${targetLabel}\`（\`${run?.runId || ''}\`）`,
    `- **任务**：${summary}`,
  ];
  const body = cleanMultiline(stripHostActionMarkers(ok ? answer : (error || answer)), 6000);
  if (body) lines.push('', body);
  return lines.join('\n');
}

function buildHostActionWakePrompt(run, { status, answer, error }) {
  const targetLabel = cleanSingleLine(run?.targetDisplayName || run?.targetHostId || '远端宿主机', 80);
  const summary = cleanSingleLine(run?.summary || '跨机执行任务', 200);
  const runId = cleanSingleLine(run?.runId || '', 64);
  const body = cleanMultiline(stripHostActionMarkers(status === 'completed' ? answer : (error || answer)), 3000);
  if (status === 'completed') {
    return [
      `[跨机执行完成回调 · runId=${runId}] 目标宿主机 ${targetLabel} 已完成「${summary}」。`,
      '请立即根据以下执行结果继续后续步骤、执行必要验证或向用户汇报（无需重复执行已完成操作）：',
      body || '（远端未返回额外正文）',
    ].join('\n');
  }
  const label = status === 'timeout' ? '超时' : '失败';
  return [
    `[跨机执行${label}回调 · runId=${runId}] 目标宿主机 ${targetLabel} 执行「${summary}」${label}。`,
    '请立即分析报错原因并主动采取补救措施（如需重新发起跨机审批请先修正根因，严禁原样死循环重试），然后向用户汇报：',
    body || '（远端未返回具体错误信息）',
  ].join('\n');
}

async function wakeSourceSessionForHostAction(
  store,
  run,
  session,
  { status, answer, error, enqueueSessionTurnImpl = null } = {},
) {
  if (!run?.runId || !run?.sourceSessionId || !session || session.archivedAt) return 'skipped';
  if (session.kind === 'room' || session.chatPreferences?.executionMode === 'readonly') return 'skipped';
  if (
    normalizeDirectPhaseProfile(session.phaseProfile) === 'stackchan'
    || await isSessionBoundToStackChan(store, session.sessionId)
  ) {
    return 'skipped';
  }
  const requester = findMemberById(run.memberId);
  if (!requester) return 'skipped';

  const wakeClaimId = `wk_${crypto.randomBytes(6).toString('hex')}`;
  const claimed = await store.mutateSuperMasterRun(run.runId, (latest) => {
    if (!latest || latest.callbackWakeStatus || latest.callbackWakeClaimId) return null;
    return { ...latest, callbackWakeClaimId: wakeClaimId };
  }).catch(() => null);
  if (!claimed || claimed.callbackWakeClaimId !== wakeClaimId || claimed.callbackWakeStatus) return 'skipped';

  const wakeFn = typeof enqueueSessionTurnImpl === 'function'
    ? enqueueSessionTurnImpl
    : require('../functions/sessionQueue').enqueueSessionTurn;
  const clientItemId = `hac_cb_${String(run.runId).replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 64);
  const prompt = buildHostActionWakePrompt(claimed, { status, answer, error });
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
    );
    if (res && res.status >= 200 && res.status < 300) {
      wakeStatus = res.jsonBody?.queued ? 'queued' : 'dispatched';
    }
  } catch {
    wakeStatus = 'wake_failed';
  }
  await store.mutateSuperMasterRun(run.runId, (latest) => (
    latest ? { ...latest, callbackWakeStatus: wakeStatus } : null
  )).catch(() => {});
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
    if (latest.consumedInline === true && latest.notifySessionOnComplete !== true) return null;
    return { ...latest, callbackClaimId: claimId };
  });
  if (!claimed || claimed.callbackClaimId !== claimId || claimed.callbackMessageId) return null;

  try {
    const session = typeof store.getSession === 'function'
      ? await store.getSession(run.sourceSessionId).catch(() => null)
      : null;
    if (!session || session.archivedAt || typeof store.appendMessage !== 'function') return null;
    const answerText = String(entry?.answer || '');
    const errorText = String(entry?.error || '');
    const content = formatHostActionCallbackCard(claimed, {
      status: finalStatus,
      answer: answerText,
      error: errorText,
    });
    const senderName = cleanSingleLine(claimed.targetDisplayName || claimed.targetHostId || 'Remote Host', 80);
    const saved = await store.appendMessage(run.sourceSessionId, {
      role: 'assistant',
      content,
      senderId: claimed.targetHostId,
      senderName,
      hostId: claimed.targetHostId,
    });
    const messageId = saved?.messageId || '';
    await store.mutateSuperMasterRun(run.runId, (latest) => (
      latest ? { ...latest, callbackMessageId: messageId || `cb_${Date.now()}` } : null
    )).catch(() => {});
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
        enqueueSessionTurnImpl,
      }).catch(() => {});
    }
    return saved;
  } catch {
    await store.mutateSuperMasterRun(run.runId, (latest) => (
      latest && latest.callbackClaimId === claimId && !latest.callbackMessageId ? { ...latest, callbackClaimId: '' } : null
    )).catch(() => {});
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
