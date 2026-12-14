'use strict';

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
    if (order?.verificationStatus === 'lead_triage_incomplete' && order.triageInternalRecovery) {
      return deny('同单恢复尚未完成；分诊轮次用尽不是人工决策边界。');
    }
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

function hasHumanBoundary(order) {
  if (order.pendingHumanApproval === true) return true;
  if (order.triageState === 'needs_lead_triage') return false;
  if (order.escalationTier === HUMAN_TIER) return true;
  // Older alerts have no tier. Their original offline snapshots cannot be refreshed by projection.
  return !Object.hasOwn(order, 'escalationTier') && (LEGACY_BOUNDARIES.has(order.escalationMeta?.blockerCategory)
    || (order.verificationStatus === 'escalated' && order.escalationMeta?.reworkFailed === true));
}

function humanDecisionPatch(meta) {
  return {
    escalationTier: HUMAN_TIER, triageState: '', triageReason: '',
    verificationStatus: 'escalated', verificationAlertPending: true, escalationMeta: meta,
  };
}

module.exports = { HUMAN_TIER, HUMAN_BOUNDARIES, evaluateHumanBoundaryGate, hasHumanBoundary, humanDecisionPatch };
