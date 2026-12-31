'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const stateMachine = require('../src/lib/workOrderStateMachine');
const workOrders = require('../src/lib/workOrders');
const { reconcileMergeReceipt } = require('../src/lib/workOrderMergeReconciliation');

const {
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
} = stateMachine;

test('canonical status sets are frozen, immutable, and satisfy subset/disjoint invariants', () => {
  const allSets = [
    WORK_ORDER_STATUSES,
    TERMINAL_WORK_ORDER_STATUSES,
    VERIFICATION_STATUSES,
    MERGE_STATE_STATUSES,
    TERMINAL_MERGE_STATE_STATUSES,
    RETRYABLE_MERGE_STATE_STATUSES,
  ];
  for (const set of allSets) {
    assert.ok(set instanceof Set);
    assert.equal(Object.isFrozen(set), true);
    assert.throws(() => set.add('bogus_state'), TypeError);
    assert.throws(() => set.delete([...set][0]), TypeError);
    assert.throws(() => set.clear(), TypeError);
  }

  for (const status of TERMINAL_WORK_ORDER_STATUSES) {
    assert.equal(WORK_ORDER_STATUSES.has(status), true, `terminal work-order status ${status} must be canonical`);
  }
  for (const status of TERMINAL_MERGE_STATE_STATUSES) {
    assert.equal(MERGE_STATE_STATUSES.has(status), true, `terminal merge status ${status} must be canonical`);
    assert.equal(RETRYABLE_MERGE_STATE_STATUSES.has(status), false, `terminal merge status ${status} must not be retryable`);
  }
  for (const status of RETRYABLE_MERGE_STATE_STATUSES) {
    assert.equal(MERGE_STATE_STATUSES.has(status), true, `retryable merge status ${status} must be canonical`);
  }

  // Verify re-export parity via workOrders.js
  assert.equal(workOrders.WORK_ORDER_STATUSES, WORK_ORDER_STATUSES);
  assert.equal(workOrders.TERMINAL_WORK_ORDER_STATUSES, TERMINAL_WORK_ORDER_STATUSES);
  assert.equal(workOrders.VERIFICATION_STATUSES, VERIFICATION_STATUSES);
  assert.equal(workOrders.MERGE_STATE_STATUSES, MERGE_STATE_STATUSES);
  assert.equal(workOrders.TERMINAL_MERGE_STATE_STATUSES, TERMINAL_MERGE_STATE_STATUSES);
  assert.equal(workOrders.RETRYABLE_MERGE_STATE_STATUSES, RETRYABLE_MERGE_STATE_STATUSES);
});

test('canTransitionWorkOrderStatus allows legal lifecycle transitions and rejects silent terminal regressions', () => {
  assert.equal(canTransitionWorkOrderStatus('', 'queued'), true);
  assert.equal(canTransitionWorkOrderStatus('queued', 'running'), true);
  assert.equal(canTransitionWorkOrderStatus('running', 'completed'), true);
  assert.equal(canTransitionWorkOrderStatus('completed', 'merged'), true);
  assert.equal(canTransitionWorkOrderStatus('merged', 'archived'), true);
  assert.equal(canTransitionWorkOrderStatus('merged', 'resolved'), true);
  assert.equal(canTransitionWorkOrderStatus('failed', 'retrying'), true);
  assert.equal(canTransitionWorkOrderStatus('retrying', 'running'), true);
  assert.equal(canTransitionWorkOrderStatus('merged', 'merged'), true);

  // Silent regression from terminal states to non-terminal states is forbidden
  for (const terminal of ['merged', 'cancelled', 'resolved', 'stopped', 'archived', 'superseded']) {
    for (const nonTerminal of ['queued', 'running', 'retrying', 'verifying', 'completed', 'failed']) {
      assert.equal(
        canTransitionWorkOrderStatus(terminal, nonTerminal),
        false,
        `${terminal} -> ${nonTerminal} must be rejected without reopen reason`,
      );
      assert.equal(
        canTransitionWorkOrderStatus(terminal, nonTerminal, { reason: '   ' }),
        false,
        `${terminal} -> ${nonTerminal} must reject blank reopen reason`,
      );
      assert.equal(
        canTransitionWorkOrderStatus(terminal, nonTerminal, { reason: 'explicit_human_reopen' }),
        true,
        `${terminal} -> ${nonTerminal} must succeed with explicit reopen reason`,
      );
    }
  }

  // Unknown statuses rejected
  assert.equal(canTransitionWorkOrderStatus('running', 'nonexistent_status'), false);
  assert.equal(canTransitionWorkOrderStatus('nonexistent_status', 'running'), false);
});

test('canTransitionMergeState enforces legal merge lifecycle and blocks terminal regressions', () => {
  assert.equal(canTransitionMergeState('', 'merge_eligible'), true);
  assert.equal(canTransitionMergeState('merge_eligible', 'merging'), true);
  assert.equal(canTransitionMergeState('awaiting_l3_approval', 'merging'), true);
  assert.equal(canTransitionMergeState('merging', 'waiting_sync_ci'), true);
  assert.equal(canTransitionMergeState('waiting_sync_ci', 'sync_ready'), true);
  assert.equal(canTransitionMergeState('sync_ready', 'merging'), true);
  assert.equal(canTransitionMergeState('merging', 'inconclusive'), true);
  assert.equal(canTransitionMergeState('inconclusive', 'merged'), true);
  assert.equal(canTransitionMergeState('dispatch_failed', 'merging'), true);
  assert.equal(canTransitionMergeState('failed', 'merging'), true);

  // In-flight merging cannot silently regress back to pre-merge gate states
  assert.equal(canTransitionMergeState('merging', 'merge_eligible'), false);
  assert.equal(canTransitionMergeState('merging', 'awaiting_l3_approval'), false);
  assert.equal(canTransitionMergeState('merging', 'merge_eligible', { resetReason: 'new_commit_pushed' }), true);

  // Terminal merge states cannot silently regress to non-terminal states
  for (const terminal of ['merged', 'cancelled', 'resolved']) {
    for (const nonTerminal of ['merge_eligible', 'awaiting_l3_approval', 'merging', 'waiting_sync_ci', 'sync_ready', 'inconclusive', 'failed']) {
      assert.equal(
        canTransitionMergeState(terminal, nonTerminal),
        false,
        `mergeState ${terminal} -> ${nonTerminal} must be rejected without reset/reopen reason`,
      );
      assert.equal(
        canTransitionMergeState(terminal, nonTerminal, { reopenReason: 'revert_and_reopen' }),
        true,
        `mergeState ${terminal} -> ${nonTerminal} must succeed with explicit reopenReason`,
      );
    }
  }

  // Merged cannot regress to cancelled without explicit reason
  assert.equal(canTransitionMergeState('merged', 'cancelled'), false);
  assert.equal(canTransitionMergeState('merged', 'resolved'), true);
});

test('reviewerVerified === false cannot enter merging in normalizeMergeStateTransition or assertMergeStateConsistency', () => {
  assert.throws(
    () => normalizeMergeStateTransition(
      { status: 'merge_eligible', reviewerVerified: false },
      { status: 'merging', reviewerVerified: false },
    ),
    (err) => err.code === 'MERGE_REVIEWER_UNVERIFIED',
  );

  // Even if next omits reviewerVerified, inheriting reviewerVerified === false from current must still block
  assert.throws(
    () => normalizeMergeStateTransition(
      { status: 'sync_ready', reviewerVerified: false },
      { status: 'merging' },
    ),
    (err) => err.code === 'MERGE_REVIEWER_UNVERIFIED',
  );

  // Explicit reviewerVerified: true succeeds
  const allowed = normalizeMergeStateTransition(
    { status: 'merge_eligible', reviewerVerified: true },
    { status: 'merging', reviewerVerified: true, requestId: 'req_1' },
  );
  assert.equal(allowed.status, 'merging');
  assert.equal(allowed.reviewerVerified, true);

  // assertMergeStateConsistency rejects reviewerVerified: false in merging
  assert.throws(
    () => assertMergeStateConsistency({
      status: 'completed',
      verificationStatus: 'verified',
      mergeState: { status: 'merging', reviewerVerified: false },
    }),
    (err) => err.code === 'MERGE_REVIEWER_UNVERIFIED',
  );

  // assertMergeStateConsistency rejects terminal work-order status paired with active merging
  assert.throws(
    () => assertMergeStateConsistency({
      status: 'cancelled',
      mergeState: { status: 'merging', reviewerVerified: true },
    }),
    (err) => err.code === 'MERGE_STATE_ORDER_STATUS_CONFLICT',
  );

  // assertMergeStateConsistency rejects unknown statuses
  assert.throws(
    () => assertMergeStateConsistency({ status: 'unknown_status' }),
    (err) => err.code === 'INVALID_WORK_ORDER_STATUS',
  );
  assert.throws(
    () => assertMergeStateConsistency({ status: 'completed', verificationStatus: 'unknown_verif' }),
    (err) => err.code === 'INVALID_VERIFICATION_STATUS',
  );
  assert.throws(
    () => assertMergeStateConsistency({ status: 'completed', mergeState: { status: 'unknown_merge' } }),
    (err) => err.code === 'INVALID_MERGE_STATE_STATUS',
  );
});

test('normalizeMergeStateTransition rejects silent terminal regression and clearing, and records reopenReason on explicit reopen', () => {
  assert.throws(
    () => normalizeMergeStateTransition(
      { status: 'merged', mergeCommitSha: 'a'.repeat(40) },
      { status: 'inconclusive', code: 'MERGE_UNCONFIRMED' },
    ),
    (err) => err.code === 'MERGE_STATE_TERMINAL_REGRESSION',
  );

  assert.throws(
    () => normalizeMergeStateTransition({ status: 'merged' }, null),
    (err) => err.code === 'MERGE_STATE_TERMINAL_REGRESSION',
  );

  const cleared = normalizeMergeStateTransition({ status: 'merged' }, null, { resetReason: 'manual_reset' });
  assert.equal(cleared, null);

  const reopened = normalizeMergeStateTransition(
    { status: 'cancelled', prNumber: 42 },
    { status: 'merge_eligible', prNumber: 42, reviewerVerified: true },
    { reason: 'owner_reopened_pr' },
  );
  assert.equal(reopened.status, 'merge_eligible');
  assert.equal(reopened.reopenReason, 'owner_reopened_pr');
});

test('workOrderMergeReconciliation parity: terminal mergeState orders never regress during reconcileMergeReceipt', async () => {
  const nowMs = Date.parse('2026-12-31T12:00:00.000Z');
  let mutateCalls = 0;
  const store = {
    mutateWorkOrder: async () => {
      mutateCalls += 1;
      throw new Error('mutateWorkOrder should not be called for terminal mergeState');
    },
  };

  for (const terminalStatus of ['merged', 'cancelled', 'resolved']) {
    const order = {
      roomId: 'room_1',
      workOrderId: `wo_${terminalStatus}`,
      status: 'completed',
      verificationStrategy: 'hub_unified_premerge',
      verificationStatus: 'verified',
      mergeState: {
        status: terminalStatus,
        repo: 'owner/repo',
        prNumber: 101,
        dispatchedAt: new Date(nowMs - 600_000).toISOString(),
        leaseUntil: new Date(nowMs - 60_000).toISOString(),
      },
    };
    const result = await reconcileMergeReceipt({ store, order, nowMs, send: async () => {} });
    assert.equal(result.mergeState.status, terminalStatus);
  }
  assert.equal(mutateCalls, 0);
});
