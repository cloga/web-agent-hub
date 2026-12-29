'use strict';

const crypto = require('node:crypto');
const {
  canMemberAccessAgentNode,
  canMemberDispatchHost,
} = require('./auth');
const {
  EVENT_TYPES,
  ROLES,
  buildEnvelope,
  sessionGroup,
} = require('./protocol');
const { sendToGroup: defaultSendToGroup } = require('./webPubSub');
const { mergeAgentWithHeartbeat } = require('../functions/hosts');

const MAX_TASK_CHARS = 6000;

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

function buildDirectHostActionPrompt({ sourceSession, sourceHostId, summary, task }) {
  const title = cleanSingleLine(sourceSession?.title || sourceSession?.sessionId || '来源会话', 120);
  return [
    '[受控跨机单跳执行 · Direct 1-Hop Host Action（已获人工批准）]',
    `- 发起宿主机：${sourceHostId}`,
    `- 来源会话：${title} (${sourceSession?.sessionId || ''})`,
    `- 操作摘要：${summary}`,
    '- 安全与边界：本次为单跳受控执行（hopCount=1），严禁再跳往其他宿主机，禁止执行未授权的 L3 合并/强推/删库/删除云资源或修改受保护控制面文件；严禁泄露任何明文密钥或 Token。',
    '- 输出要求：完成后直接返回简洁、可核验的执行结果与关键证据（退出码、服务状态、变更摘要或报错原因）。',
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
  const body = cleanMultiline(ok ? answer : (error || answer), 6000);
  if (body) lines.push('', body);
  return lines.join('\n');
}

async function publishCallbackCardIfNeeded(store, run, { sendToGroup = defaultSendToGroup } = {}) {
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
    const content = formatHostActionCallbackCard(claimed, {
      status: finalStatus,
      answer: String(entry?.answer || ''),
      error: String(entry?.error || ''),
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
  buildDirectHostActionPrompt,
  formatHostActionCallbackCard,
  publishCallbackCardIfNeeded,
  authorizeTargetHostForMember,
};
