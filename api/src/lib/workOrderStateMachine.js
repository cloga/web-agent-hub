'use strict';

function freezeSet(values) {
  const set = new Set(values);
  const forbidden = () => {
    throw new TypeError('Cannot mutate frozen canonical status set');
  };
  Object.defineProperties(set, {
    add: { value: forbidden, enumerable: false, configurable: false },
    delete: { value: forbidden, enumerable: false, configurable: false },
    clear: { value: forbidden, enumerable: false, configurable: false },
  });
  return Object.freeze(set);
}

const WORK_ORDER_STATUSES = freezeSet([
  'queued',
  'queued_blocked',
  'running',
  'preparing',
  'retrying',
  'reworking',
  'verifying',
  'needs_human_decision',
  'escalated',
  'needs_lead_triage',
  'lead_triage_incomplete',
  'needs_lead_triage_incomplete',
  'completed',
  'done',
  'partial',
  'blocked',
  'offline',
  'timed_out',
  'failed',
  'error',
  'merged',
  'resolved',
  'stopped',
  'cancelled',
  'canceled',
  'archived',
  'superseded',
]);

const TERMINAL_WORK_ORDER_STATUSES = freezeSet([
  'merged',
  'resolved',
  'stopped',
  'cancelled',
  'canceled',
  'archived',
  'superseded',
]);

const VERIFICATION_STATUSES = freezeSet([
  'pending_delivery',
  'pending_verification',
  'pending_verification_serial',
  'preparing',
  'verifying',
  'verified',
  'rejected',
  'reworking',
  'escalated',
  'needs_lead_triage',
  'lead_triage_incomplete',
  'needs_lead_triage_incomplete',
  'needs_human_decision',
  'merged_externally',
  'failed',
  'error',
  'blocked',
  'stopped',
  'superseded',
]);

const MERGE_STATE_STATUSES = freezeSet([
  'merge_eligible',
  'awaiting_l3_approval',
  'awaiting_ado_completion',
  'merging',
  'waiting_sync_ci',
  'sync_ready',
  'stale_head',
  'inconclusive',
  'dispatch_failed',
  'failed',
  'merged',
  'cancelled',
  'canceled',
  'resolved',
]);

const TERMINAL_MERGE_STATE_STATUSES = freezeSet([
  'merged',
  'cancelled',
  'canceled',
  'resolved',
]);

const RETRYABLE_MERGE_STATE_STATUSES = freezeSet([
  'failed',
  'dispatch_failed',
  'inconclusive',
  'sync_ready',
  'waiting_sync_ci',
]);

const TERMINAL_WORK_ORDER_REFINEMENTS = Object.freeze({
  merged: freezeSet(['resolved', 'archived']),
  resolved: freezeSet(['archived', 'superseded']),
  stopped: freezeSet(['cancelled', 'canceled', 'resolved', 'archived', 'superseded']),
  cancelled: freezeSet(['resolved', 'archived', 'superseded']),
  canceled: freezeSet(['resolved', 'archived', 'superseded']),
  superseded: freezeSet(['archived']),
  archived: freezeSet([]),
});

const MERGE_STATE_TRANSITIONS = Object.freeze({
  merge_eligible: freezeSet([
    'merging', 'awaiting_l3_approval', 'awaiting_ado_completion',
    'waiting_sync_ci', 'sync_ready', 'inconclusive', 'dispatch_failed', 'failed',
    'merged', 'cancelled', 'canceled', 'resolved',
  ]),
  awaiting_l3_approval: freezeSet([
    'merging', 'merge_eligible', 'awaiting_ado_completion',
    'waiting_sync_ci', 'sync_ready', 'inconclusive', 'dispatch_failed', 'failed',
    'merged', 'cancelled', 'canceled', 'resolved',
  ]),
  awaiting_ado_completion: freezeSet([
    'merging', 'inconclusive', 'dispatch_failed', 'failed',
    'merged', 'cancelled', 'canceled', 'resolved',
  ]),
  merging: freezeSet([
    'waiting_sync_ci', 'sync_ready', 'stale_head', 'inconclusive', 'dispatch_failed', 'failed',
    'merged', 'cancelled', 'canceled', 'resolved',
  ]),
  waiting_sync_ci: freezeSet([
    'sync_ready', 'stale_head', 'merging', 'inconclusive', 'dispatch_failed', 'failed',
    'merged', 'cancelled', 'canceled', 'resolved',
  ]),
  sync_ready: freezeSet([
    'merging', 'waiting_sync_ci', 'stale_head', 'inconclusive', 'dispatch_failed', 'failed',
    'merged', 'cancelled', 'canceled', 'resolved',
  ]),
  stale_head: freezeSet([
    'merge_eligible', 'awaiting_l3_approval', 'awaiting_ado_completion',
    'merged', 'cancelled', 'canceled', 'resolved',
  ]),
  inconclusive: freezeSet([
    'merging', 'waiting_sync_ci', 'sync_ready', 'stale_head', 'dispatch_failed', 'failed',
    'merged', 'cancelled', 'canceled', 'resolved',
  ]),
  dispatch_failed: freezeSet([
    'merging', 'waiting_sync_ci', 'sync_ready', 'inconclusive', 'failed',
    'merged', 'cancelled', 'canceled', 'resolved',
  ]),
  failed: freezeSet([
    'merging', 'waiting_sync_ci', 'sync_ready', 'inconclusive', 'dispatch_failed',
    'merged', 'cancelled', 'canceled', 'resolved',
  ]),
  merged: freezeSet(['resolved']),
  cancelled: freezeSet(['resolved']),
  canceled: freezeSet(['resolved']),
  resolved: freezeSet([]),
});

function normalizeStatus(value) {
  return String(value || '').trim().toLowerCase();
}

function extractReopenReason(options) {
  if (!options || typeof options !== 'object') return '';
  const raw = options.reason ?? options.reopenReason ?? options.resetReason ?? '';
  return typeof raw === 'string' ? raw.trim() : '';
}

function stateMachineError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function canTransitionWorkOrderStatus(from, to, options = {}) {
  const next = normalizeStatus(to);
  if (!next || !WORK_ORDER_STATUSES.has(next)) return false;
  const prev = normalizeStatus(from);
  if (!prev) return true;
  if (!WORK_ORDER_STATUSES.has(prev)) return false;
  if (prev === next) return true;
  if (TERMINAL_WORK_ORDER_STATUSES.has(prev)) {
    if (extractReopenReason(options)) return true;
    return Boolean(TERMINAL_WORK_ORDER_REFINEMENTS[prev]?.has(next));
  }
  return true;
}

function canTransitionMergeState(from, to, options = {}) {
  const next = normalizeStatus(to);
  if (!next || !MERGE_STATE_STATUSES.has(next)) return false;
  const prev = normalizeStatus(from);
  if (!prev) return true;
  if (!MERGE_STATE_STATUSES.has(prev)) return false;
  if (prev === next) return true;
  if (TERMINAL_MERGE_STATE_STATUSES.has(prev)) {
    if (extractReopenReason(options)) return true;
    return Boolean(MERGE_STATE_TRANSITIONS[prev]?.has(next));
  }
  if (extractReopenReason(options)) return true;
  return Boolean(MERGE_STATE_TRANSITIONS[prev]?.has(next));
}

function assertMergeStateConsistency(order) {
  if (!order || typeof order !== 'object') return { ok: true };
  const orderStatus = normalizeStatus(order.status);
  if (orderStatus && !WORK_ORDER_STATUSES.has(orderStatus)) {
    throw stateMachineError(
      'INVALID_WORK_ORDER_STATUS',
      `Unknown work order status "${order.status}".`,
    );
  }
  const verificationStatus = normalizeStatus(order.verificationStatus);
  if (verificationStatus && !VERIFICATION_STATUSES.has(verificationStatus)) {
    throw stateMachineError(
      'INVALID_VERIFICATION_STATUS',
      `Unknown verificationStatus "${order.verificationStatus}".`,
    );
  }
  const merge = order.mergeState;
  if (!merge || typeof merge !== 'object') return { ok: true };
  const mergeStatus = normalizeStatus(merge.status);
  if (mergeStatus && !MERGE_STATE_STATUSES.has(mergeStatus)) {
    throw stateMachineError(
      'INVALID_MERGE_STATE_STATUS',
      `Unknown mergeState.status "${merge.status}".`,
    );
  }
  if (mergeStatus === 'merging' && merge.reviewerVerified === false) {
    throw stateMachineError(
      'MERGE_REVIEWER_UNVERIFIED',
      'Work order cannot enter mergeState.status="merging" when reviewerVerified is false.',
    );
  }
  if (mergeStatus === 'merging' && orderStatus && TERMINAL_WORK_ORDER_STATUSES.has(orderStatus)) {
    throw stateMachineError(
      'MERGE_STATE_ORDER_STATUS_CONFLICT',
      `Work order in terminal status "${orderStatus}" cannot have mergeState.status="merging".`,
    );
  }
  return { ok: true };
}

function normalizeMergeStateTransition(current, next, options = {}) {
  const prevStatus = normalizeStatus(current?.status);
  const reopenReason = extractReopenReason(options);
  if (!next || typeof next !== 'object') {
    if (prevStatus && TERMINAL_MERGE_STATE_STATUSES.has(prevStatus) && !reopenReason) {
      throw stateMachineError(
        'MERGE_STATE_TERMINAL_REGRESSION',
        `Cannot clear terminal mergeState "${prevStatus}" without an explicit reset/reopen reason.`,
      );
    }
    return next ?? null;
  }
  const nextStatus = normalizeStatus(next.status ?? current?.status);
  if (!nextStatus || !MERGE_STATE_STATUSES.has(nextStatus)) {
    throw stateMachineError(
      'INVALID_MERGE_STATE_STATUS',
      `Unknown target mergeState.status "${next.status}".`,
    );
  }
  if (!canTransitionMergeState(prevStatus, nextStatus, options)) {
    const code = prevStatus && TERMINAL_MERGE_STATE_STATUSES.has(prevStatus)
      ? 'MERGE_STATE_TERMINAL_REGRESSION'
      : 'INVALID_MERGE_STATE_TRANSITION';
    throw stateMachineError(
      code,
      `Illegal mergeState transition from "${prevStatus || '(none)'}" to "${nextStatus}".`,
    );
  }
  const reviewerVerified = Object.hasOwn(next, 'reviewerVerified')
    ? next.reviewerVerified
    : current?.reviewerVerified;
  if (nextStatus === 'merging' && reviewerVerified === false) {
    throw stateMachineError(
      'MERGE_REVIEWER_UNVERIFIED',
      'Cannot transition mergeState to "merging" when reviewerVerified is false.',
    );
  }
  const normalized = {
    ...next,
    status: nextStatus,
  };
  if (reopenReason && prevStatus && TERMINAL_MERGE_STATE_STATUSES.has(prevStatus)
    && !TERMINAL_MERGE_STATE_STATUSES.has(nextStatus)) {
    normalized.reopenReason = reopenReason;
  }
  return normalized;
}

module.exports = {
  WORK_ORDER_STATUSES,
  TERMINAL_WORK_ORDER_STATUSES,
  VERIFICATION_STATUSES,
  MERGE_STATE_STATUSES,
  TERMINAL_MERGE_STATE_STATUSES,
  RETRYABLE_MERGE_STATE_STATUSES,
  canTransitionWorkOrderStatus,
  canTransitionMergeState,
  assertMergeStateConsistency,
  normalizeMergeStateTransition,
};
