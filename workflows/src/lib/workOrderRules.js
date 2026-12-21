import { WORK_ORDER_STATES, buildWorkOrderInstanceId } from './workOrderEnvelope.js';

export const DEFAULT_LIVENESS_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_INCONCLUSIVE_WINDOW_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_INCONCLUSIVE_ATTEMPTS = 3;
export const DEFAULT_CI_WAIT_WINDOW_MS = 30 * 60 * 1000;
export const DEFAULT_CI_POLL_INTERVAL_MS = 2 * 60 * 1000;
export const DEFAULT_MAX_VERIFICATION_REJECTIONS = 3;
export const DEFAULT_MERGE_LEASE_TIMEOUT_MS = 120 * 1000;
export const DEFAULT_TIER1_SYNC_WINDOW_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_BRANCH_SYNC_ATTEMPTS = 1;
export const DEFAULT_MERGE_RECONCILE_DELAYS_MS = Object.freeze([60 * 1000, 120 * 1000, 240 * 1000]);
export const DEFAULT_MERGE_RECONCILE_WINDOW_MS = 15 * 60 * 1000;
export const DEFAULT_DEPLOY_PROOF_WINDOW_MS = 15 * 60 * 1000;
export const DEFAULT_DEPLOY_PROOF_POLL_INTERVAL_MS = 60 * 1000;

function positiveIntOr(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

export function normalizeWorkOrderInput(rawInput) {
  const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const roomId = String(input.roomId || '').trim();
  const workOrderId = String(input.workOrderId || '').trim();
  const instanceId = buildWorkOrderInstanceId(roomId, workOrderId);

  // Slice 1D: default to read-only shadow mode unless explicitly started with shadowMode: false.
  const shadowMode = input.shadowMode !== false;

  return {
    roomId,
    workOrderId,
    instanceId,
    generationKey: String(input.generationKey || 'g0').trim() || 'g0',
    repo: String(input.repo || '').trim(),
    deliveryMode: String(input.deliveryMode || 'unified_premerge').trim() || 'unified_premerge',
    shadowMode,
    requestedShadowMode: shadowMode,
    livenessTimeoutMs: positiveIntOr(input.livenessTimeoutMs, DEFAULT_LIVENESS_TIMEOUT_MS),
    inconclusiveWindowMs: positiveIntOr(input.inconclusiveWindowMs, DEFAULT_INCONCLUSIVE_WINDOW_MS),
    maxInconclusiveAttempts: positiveIntOr(input.maxInconclusiveAttempts, DEFAULT_MAX_INCONCLUSIVE_ATTEMPTS),
    ciWaitWindowMs: positiveIntOr(input.ciWaitWindowMs, DEFAULT_CI_WAIT_WINDOW_MS),
    ciPollIntervalMs: positiveIntOr(input.ciPollIntervalMs, DEFAULT_CI_POLL_INTERVAL_MS),
    maxVerificationRejections: positiveIntOr(input.maxVerificationRejections, DEFAULT_MAX_VERIFICATION_REJECTIONS),
    mergeLeaseTimeoutMs: positiveIntOr(input.mergeLeaseTimeoutMs, DEFAULT_MERGE_LEASE_TIMEOUT_MS),
    tier1SyncWindowMs: positiveIntOr(input.tier1SyncWindowMs, DEFAULT_TIER1_SYNC_WINDOW_MS),
    maxBranchSyncAttempts: positiveIntOr(input.maxBranchSyncAttempts, DEFAULT_MAX_BRANCH_SYNC_ATTEMPTS),
    mergeReconcileWindowMs: positiveIntOr(input.mergeReconcileWindowMs, DEFAULT_MERGE_RECONCILE_WINDOW_MS),
    deployProofWindowMs: positiveIntOr(input.deployProofWindowMs, DEFAULT_DEPLOY_PROOF_WINDOW_MS),
    deployProofPollIntervalMs: positiveIntOr(input.deployProofPollIntervalMs, DEFAULT_DEPLOY_PROOF_POLL_INTERVAL_MS),
    observedLegacyState: input.observedLegacyState || null,
  };
}

export function hasBlockingFindings(findings) {
  if (!Array.isArray(findings)) return false;
  return findings.some((item) => {
    const severity = String(typeof item === 'string' ? item : item?.severity || '').trim().toUpperCase();
    return severity === 'P0' || severity === 'P1';
  });
}

export function evaluateVerifyPrecheck(receipt, defaultDeliveryMode) {
  const r = receipt && typeof receipt === 'object' ? receipt : {};
  const mode = String(r.deliveryMode || defaultDeliveryMode || 'unified_premerge').trim().toLowerCase();

  if (mode === 'read_only' || mode === 'review' || mode === 'deterministic_receipt_verified') {
    return { nextState: WORK_ORDER_STATES.FOLLOWUP_SIGNAL, reason: mode };
  }

  if (r.precheckFailed === true || !r.prNumber || !r.headSha) {
    return { nextState: WORK_ORDER_STATES.REWORK_LOOP, reason: 'precheck_failed' };
  }

  const ciStatus = String(r.ciStatus || 'in_flight').trim().toLowerCase();
  if (ciStatus === 'passed') {
    return { nextState: WORK_ORDER_STATES.CRITIC_REVIEW, reason: 'ci_passed' };
  }
  if (ciStatus === 'failed') {
    return { nextState: WORK_ORDER_STATES.REWORK_LOOP, reason: 'ci_failed' };
  }
  return { nextState: WORK_ORDER_STATES.AWAITING_CI, reason: 'ci_in_flight' };
}

export function evaluateCriticVerdict(verdictEvent, defaultRiskTier) {
  const v = verdictEvent && typeof verdictEvent === 'object' ? verdictEvent : {};
  const verdict = String(v.verdict || '').trim().toUpperCase();
  const riskTier = String(v.riskTier || defaultRiskTier || '').trim().toUpperCase();

  if (verdict === 'BLOCK' || hasBlockingFindings(v.findings)) {
    return { nextState: WORK_ORDER_STATES.REWORK_LOOP, reason: 'critic_blocked' };
  }
  if (verdict === 'PASS') {
    if (riskTier === 'L3') {
      return { nextState: WORK_ORDER_STATES.L3_APPROVAL_GATE, reason: 'l3_requires_owner_approval' };
    }
    if (riskTier === 'L1' || riskTier === 'L2') {
      return { nextState: WORK_ORDER_STATES.ZERO_LLM_MERGE, reason: 'critic_passed_auto_merge_eligible' };
    }
    return { nextState: WORK_ORDER_STATES.BLOCKED_HANDOFF, reason: 'missing_risk_tier' };
  }
  return { nextState: WORK_ORDER_STATES.BLOCKED_HANDOFF, reason: 'critic_missing_or_ambiguous_verdict' };
}
