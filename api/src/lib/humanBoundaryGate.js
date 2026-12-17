'use strict';

const { deliveryKey, isExternallyMergedDelivery } = require('./workOrderMergeState');

const HUMAN_TIER = 'needs_human_decision';
const HUMAN_BOUNDARIES = Object.freeze([
  'cost_or_cloud_resource', 'product_or_safety_policy', 'l3_human_approval',
  'interactive_auth', 'new_secret_or_credential',
  'host_offline_unreachable', 'autonomy_budget_exhausted', 'self_heal_exhausted',
]);
const LEGACY_BOUNDARIES = new Set([
  'l3_human_approval', 'interactive_auth', 'new_secret_or_credential', 'host_offline_unreachable', 'self_heal_exhausted',
]);

function evaluateHumanBoundaryGate({
  blockerCategory, candidates = [], originalHosts = [], triageHistory = [], maxTriageAttempts = 2,
  order, checkedControlPlanes = [], whyNotSelfHealable = '',
} = {}) {
  const deny = (reason) => ({ allowed: false, reason });
  if (!HUMAN_BOUNDARIES.includes(blockerCategory)) return deny('未提供有效的人工决策边界。');
  if (blockerCategory === 'host_offline_unreachable'
    && (!candidates.length || [...candidates, ...originalHosts].some((host) => host?.online !== false))) {
    return deny('目录未证实同仓库的全部候选节点均离线；请检查在线节点或改派。');
  }
  if (['autonomy_budget_exhausted', 'self_heal_exhausted'].includes(blockerCategory)) {
    const investigations = new Set(triageHistory.filter((entry) => entry.completedSessionId
      && entry.completedAt && entry.checkedControlPlanes?.some((plane) => plane.trim())
      && String(entry.investigationEvidence || '').replace(/\s/g, '').length >= 30)
      .map((entry) => entry.completedSessionId));
    if (investigations.size < maxTriageAttempts) return deny('台账缺少完整且绑定分诊会话的自治排查证据。');
  }
  if (blockerCategory === 'l3_human_approval' && !(order?.pendingHumanApproval
    || order?.configSnapshot?.detectedHighRiskActions?.length
    || order?.humanDecisions?.some((decision) => decision.status === 'pending'))) {
    return deny('工单台账未记录待审批事项或已冻结的高风险操作。');
  }
  if (['cost_or_cloud_resource', 'product_or_safety_policy', 'interactive_auth', 'new_secret_or_credential'].includes(blockerCategory)
    && (!checkedControlPlanes.some((plane) => typeof plane === 'string' && plane.trim())
      || String(whyNotSelfHealable).replace(/\s/g, '').length < 15)) {
    return deny('缺少已核查的控制面与必须由人工处理的具体事项。');
  }
  return { allowed: true, escalationTier: HUMAN_TIER };
}

function isRetiredWorkOrder(order) {
  if (order.archivedAt || order.supersededAt || order.verificationStatus === 'superseded'
    || ['archived', 'superseded'].includes(order.status)) return true;
  // A legacy link or contextual projection can survive a new live execution.
  return Boolean((order.supersededBy || order.supersededByWorkOrderId || order.autoArchivedReason === 'superseded')
    && !['running', 'retrying'].includes(order.status)
    && !['preparing', 'verifying'].includes(order.verificationStatus)
    && !(order.appends || []).some((append) => ['queued', 'running'].includes(append?.status)));
}

function isCurrentMergedDelivery(order) {
  const { mergeState: merge, releaseStatus: release } = order;
  if ((merge?.status && merge.status !== 'merged')
    || (merge?.headSha && order.headSha && String(merge.headSha).toLowerCase() !== String(order.headSha).toLowerCase())
    || order.verificationReworkPending
    || ['running', 'retrying'].includes(order.status)
    || (order.appends || []).some((append) => ['queued', 'running'].includes(append?.status))) return false;
  if (merge?.reconciliation?.externalGeneration) {
    return ['verified', 'merged_externally', 'escalated'].includes(order.verificationStatus) && isExternallyMergedDelivery(order);
  }
  // An append/retry leaves old receipts readable, but they no longer close a new delivery.
  if (!['', 'verified', 'merged_externally'].includes(order.verificationStatus || '')
    || (merge?.verificationRunId && merge.verificationRunId !== order.verificationRunId)) return false;
  const key = deliveryKey(order);
  const receiptKey = merge?.deliveryKey || release?.deliveryKey;
  if (receiptKey ? receiptKey !== key : key !== '1:0' && !merge?.verificationRunId) return false;
  return merge?.status === 'merged' || release?.merged?.status === 'confirmed'
    || release?.deployed?.status === 'confirmed' || release?.hostUpdated?.status === 'confirmed'
    || ['merged', 'deployed', 'live_verified', 'live_failed'].includes(release?.stage);
}

function hasCurrentHumanApproval(order) {
  return Boolean(order.humanApprovedAt && (!order.headSha
    || String(order.headSha).toLowerCase() === String(order.approvedHeadSha || '').toLowerCase()));
}

function hasPendingHumanApproval(order) {
  return order.pendingHumanApproval === true || order.pendingApproval === true
    || (order.mergeState?.status === 'awaiting_l3_approval' && !hasCurrentHumanApproval(order));
}

function isHumanBoundaryClosed(order) {
  // An out-of-band merge retires execution, not a genuine unapproved Hub decision.
  const externalApprovalPending = isExternallyMergedDelivery(order)
    && !hasCurrentHumanApproval(order) && (hasPendingHumanApproval(order)
      || hasBlockedHumanDecision(order.blockedAsWork) || order.escalationTier === HUMAN_TIER);
  return isRetiredWorkOrder(order) || Boolean(order.humanResolvedAt) || (isCurrentMergedDelivery(order) && !externalApprovalPending)
    || (!hasPendingHumanApproval(order) && (order.verificationStatus === 'verified' || hasCurrentHumanApproval(order)));
}

function hasBlockedHumanDecision(state) {
  return state?.state === 'awaiting_human_decision' || state?.blockerType === 'l3_human_decision'
    || (state?.unblockAction?.requiresL3Approval === true && state.unblockAction.status !== 'completed');
}

function hasHumanBoundary(order) {
  if (isHumanBoundaryClosed(order)) return false;
  if (hasPendingHumanApproval(order)) return true;
  if (order.stoppedAt || order.cancelledAt || order.revokedAt || ['stopped', 'canceled', 'cancelled'].includes(order.status)
    || order.verificationStatus === 'stopped') return false;
  if (hasBlockedHumanDecision(order.blockedAsWork)) return true;
  if (order.triageState === 'needs_lead_triage') return false;
  if ([order.status, order.verificationStatus, order.escalationTier].includes(HUMAN_TIER)) return true;
  // Older alerts have no tier. Their original offline snapshots cannot be refreshed by projection.
  return !Object.hasOwn(order, 'escalationTier') && (LEGACY_BOUNDARIES.has(order.escalationMeta?.blockerCategory)
    || (order.verificationStatus === 'escalated' && order.escalationMeta?.reworkFailed === true));
}

function closedHumanBoundaryPatch(order) {
  if (!isHumanBoundaryClosed(order)) return null;
  const state = order.blockedAsWork;
  const awaiting = hasBlockedHumanDecision(state);
  const legacyAlert = !Object.hasOwn(order, 'escalationTier') && LEGACY_BOUNDARIES.has(order.escalationMeta?.blockerCategory);
  const dirty = awaiting || legacyAlert || order.escalationTier === HUMAN_TIER
    || order.pendingHumanApproval === true || order.pendingApproval === true;
  if (!dirty) return null;
  return {
    escalationTier: '',
    pendingHumanApproval: false,
    pendingApproval: false,
    verificationAlertPending: false,
    ...(awaiting ? { blockedAsWork: {
      ...state, state: 'resolved', blockerType: '', deadlineAt: '', nextCheckAt: '',
      ...(state.unblockAction ? { unblockAction: { ...state.unblockAction, status: 'completed' } } : {}),
    } } : {}),
  };
}

async function reconcileClosedHumanBoundary(store, order) {
  if (!closedHumanBoundaryPatch(order)) return null;
  const { workOrder, result } = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => {
    const patch = closedHumanBoundaryPatch(latest);
    return patch ? { patch, maintenance: true, result: true } : { abort: true };
  });
  return result === true ? workOrder : null;
}

function humanDecisionPatch(meta) {
  return {
    escalationTier: HUMAN_TIER, triageState: '', triageReason: '',
    verificationStatus: 'escalated', verificationAlertPending: true, escalationMeta: meta,
  };
}

module.exports = {
  HUMAN_TIER, HUMAN_BOUNDARIES, evaluateHumanBoundaryGate, hasHumanBoundary, humanDecisionPatch, hasPendingHumanApproval,
  isRetiredWorkOrder, isCurrentMergedDelivery, isHumanBoundaryClosed, hasBlockedHumanDecision,
  closedHumanBoundaryPatch, reconcileClosedHumanBoundary,
};
