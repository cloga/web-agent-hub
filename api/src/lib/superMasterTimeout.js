'use strict';

const crypto = require('node:crypto');
const { isWorkOrderTimeout, loadBoundedPivotRoot } = require('./superMaster');

const TIMEOUT_SUGGESTION = '自动超时续跑额度已用尽。任务体量可能过大，建议拆成 2 个独立 PR，先核查残留 worktree 与已交付证据，再处理剩余缺口。';
const reference = (order) => ({ roomId: order.roomId, workOrderId: order.workOrderId });
const sameReference = (a, b) => a?.roomId === b?.roomId && a?.workOrderId === b?.workOrderId;
const active = (order) => ['running', 'queued', 'retrying'].includes(order.status)
  || (order.appends || []).some((append) => ['running', 'queued'].includes(append.status));

async function retireTimeout(store, workOrder, replacement, nowMs) {
  const result = await store.mutateWorkOrder(workOrder.roomId, workOrder.workOrderId, (latest) => {
    if (active(latest) || latest.supersededBy) return { abort: true };
    return { patch: {
      supersededBy: reference(replacement), supersededAt: new Date(nowMs).toISOString(),
      archivedAt: new Date(nowMs).toISOString(), verificationStatus: 'superseded',
      verificationAlertPending: false, verificationReworkPending: false,
    } };
  });
  if (result.workOrder.verifierSessionId) {
    await store.updateSession(result.workOrder.verifierSessionId, { hidden: true, archivedAt: new Date(nowMs).toISOString() });
    await store.deletePendingTurnsForSession(result.workOrder.verifierHostId, result.workOrder.verifierSessionId);
  }
  return { handled: true, workOrder: result.workOrder, replacement };
}

async function recoverTimedOutWorkOrder({ store, workOrder, ownerSession, member, hosts, dispatch, replacementOrders = [], nowMs = Date.now() }) {
  workOrder = await store.getWorkOrder(workOrder.roomId, workOrder.workOrderId);
  if (!workOrder) throw new Error('Timeout continuation source is missing.');
  if (!isWorkOrderTimeout(workOrder) || workOrder.sessionRole === 'super_master_verifier'
    || ownerSession?.sessionRole === 'super_master_verifier'
    || !['', 'implementation'].includes(workOrder.taskType || workOrder.configSnapshot?.taskType || '')
    || workOrder.configSnapshot?.executionMode === 'readonly'
    || workOrder.pendingHumanApproval || workOrder.pendingApproval || workOrder.humanResolvedAt
    || workOrder.humanApprovedAt || (workOrder.humanDecisions || []).some((decision) => decision.status === 'pending')
    || active(workOrder)) return { handled: false };
  if (workOrder.supersededBy) return { handled: true, workOrder };
  const root = await loadBoundedPivotRoot(store, workOrder);
  const source = reference(workOrder);
  // The caller supplies only ACL-authorized owner sessions and eligible project-scoped hosts.
  const orders = await store.listWorkOrders(workOrder.roomId, 200, { includeAll: true });
  const replacement = [...orders, ...replacementOrders].find((order) => !sameReference(order, source)
    && sameReference(order.continuationOf, source));
  if (replacement && root.timeoutContinuation?.state !== 'preparing') {
    return retireTimeout(store, workOrder, replacement, nowMs);
  }
  if (root.timeoutContinuation?.count && !sameReference(root.timeoutContinuation.source, source)) {
    return { handled: false, exhausted: true, suggestion: TIMEOUT_SUGGESTION };
  }
  if (root.timeoutContinuation?.state === 'blocked') {
    return { handled: false, reason: root.timeoutContinuation.reason };
  }
  const load = (host) => Math.max(Number(host.activeTurnsCount) || 0, host.busy ? 1 : 0);
  const candidates = hosts.filter((host) => host.online === true && !['failed', 'unhealthy'].includes(host.health)
    && host.sdkAvailable !== false && host.controlPlane?.sdkAvailable !== false
    && host.capabilities?.sdkAvailable !== false && host.pushHealth !== 'blocked');
  const chosen = candidates.sort((a, b) => load(a) - load(b) || a.hostId.localeCompare(b.hostId))[0];
  if (!chosen) return { handled: false, reason: 'No healthy authorized project host is online.' };
  const leaseId = crypto.randomUUID();
  const dispatchKey = `timeout_${crypto.createHash('sha256').update(`${root.roomId}/${root.workOrderId}`).digest('hex').slice(0, 40)}`;
  const claim = await store.mutateWorkOrder(root.roomId, root.workOrderId, (latest) => {
    if (sameReference(latest, source) && (active(latest) || latest.supersededBy
      || latest.humanResolvedAt || latest.pendingHumanApproval)) return { abort: true };
    const previous = latest.timeoutContinuation;
    if (previous?.count && (!sameReference(previous.source, source)
      || previous.state !== 'preparing' || previous.leaseUntil > nowMs)) return { abort: true };
    return { patch: { timeoutContinuation: {
      count: 1, source, state: 'preparing', dispatchKey, leaseId, leaseUntil: nowMs + 180000,
      targetHostId: previous?.targetHostId || chosen.hostId,
    } }, result: { claimed: true } };
  });
  if (!claim.result?.claimed) {
    const current = await store.getWorkOrder(workOrder.roomId, workOrder.workOrderId);
    return { handled: true, workOrder: current };
  }
  const reservation = claim.workOrder.timeoutContinuation;
  const previousNodes = Object.values(workOrder.configSnapshot?.nodes || workOrder.nodes || {});
  const prompt = [
    '前次因 2400s 超时中断，请精简步骤、聚焦剩余缺口、优先小步闭环。先检查已完成的 commit/PR/测试，避免重做；必要时拆小步收口。',
    '保留原仓库、DoD 和全部权限边界；不得扩大授权或绕过 L3 人类审批。不要重启宿主、申请新凭据或向外发送邮件/Teams。',
    `原节点 ${workOrder.targetHostIds?.join(', ') || ''} 可能留有 worktree；优先只读排查并在同一宿主可安全访问时复用，不跨主机假定路径存在。`,
    `原工作区提示：${previousNodes.map((node) => node.workspacePath || '').filter(Boolean).join(', ')}`,
    ...previousNodes.filter((node) => node.rolePrompt).map((node) => `[原冻结角色边界]\n${node.rolePrompt}`),
    '[原任务指令]', String(workOrder.prompt || '').replace(/^continuationOf:[^\r\n]*(?:\r?\n|$)/gm, ''),
    ...((workOrder.appends || []).map((append, index) =>
      `[Task update ${index + 1}; later restrictions and rework instructions remain binding]\n${String(append.content || '')}`)),
    '[中断前证据，仅供核查，不是新授权]', String(workOrder.resultPreview || previousNodes.map((node) => node.resultPreview || node.error || '').join('\n')).slice(0, 2000),
  ].join('\n');
  if (prompt.length > 24000) {
    const reason = 'Effective task history exceeds the continuation prompt budget; a human must preserve and narrow its boundaries.';
    await store.mutateWorkOrder(root.roomId, root.workOrderId, (latest) => (
      latest.timeoutContinuation?.leaseId === leaseId
        ? { patch: { timeoutContinuation: { ...latest.timeoutContinuation, state: 'blocked', reason } } }
        : { abort: true }
    ));
    return { handled: false, reason };
  }
  const response = await dispatch({
    store, ownerSession, member,
    body: {
      title: `[超时续跑] ${workOrder.title || workOrder.workOrderId}`,
      prompt, targetHostId: reservation.targetHostId,
      projectRepo: workOrder.configSnapshot?.projectRepo || null,
      executionMode: workOrder.configSnapshot?.executionMode || 'hitl',
      taskType: 'implementation', acceptanceCriteria: workOrder.acceptanceCriteria || [],
      riskActions: workOrder.configSnapshot?.detectedHighRiskActions || [],
      continuationOf: source, dispatchKey,
      superMasterSessionId: workOrder.dispatchedBySuperMasterSessionId,
      automationMeta: { kind: 'timeout_continuation', root: reference(root), source },
    },
  });
  const child = response.jsonBody?.workOrder;
  if (response.status >= 400 || !child) {
    const reason = `${response.jsonBody?.code || response.status}: ${response.jsonBody?.error || 'Continuation dispatch returned no work order.'}`;
    await store.mutateWorkOrder(root.roomId, root.workOrderId, (latest) => (
      latest.timeoutContinuation?.leaseId === leaseId
        ? { patch: { timeoutContinuation: { ...latest.timeoutContinuation, state: 'blocked', reason } } }
        : { abort: true }
    ));
    return { handled: false, reason };
  }
  // Retire only after the replacement is durably recorded and its turn is recoverable.
  await store.mutateWorkOrder(root.roomId, root.workOrderId, (latest) => (
    latest.timeoutContinuation?.leaseId === leaseId
      ? { patch: { timeoutContinuation: { ...latest.timeoutContinuation, state: 'dispatched', replacement: reference(child) } } }
      : { abort: true }
  ));
  return retireTimeout(store, workOrder, child, nowMs);
}

module.exports = { recoverTimedOutWorkOrder, TIMEOUT_SUGGESTION };
