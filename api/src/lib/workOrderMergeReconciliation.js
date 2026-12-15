'use strict';

const { isDeepStrictEqual } = require('node:util');
const { createGitHubIssueReader } = require('./githubIssueEvidence');
const { roomSweepSignal } = require('./roomSweepDeadline');
const { authorizedMergeOwner, confirmedMergePatch, notifyMergeResult } = require('./superMasterVerifier');
const { hasPendingMergeReceipt } = require('./workOrderInbox');

const MAX_READS = 3;
const READ_WINDOW_MS = 15 * 60_000;
const READ_TIMEOUT_MS = 1500;

function due(order, nowMs) {
  if (!hasPendingMergeReceipt(order)) return false;
  const merge = order.mergeState;
  if (!(Date.parse(merge.dispatchedAt) <= nowMs) || merge.reconciliation?.exhaustedAt) return false;
  if (merge.status === 'merging' || merge.code === 'MERGE_DISPATCH_UNCONFIRMED') return Date.parse(merge.leaseUntil) <= nowMs;
  return !merge.reconciliation || Date.parse(merge.reconciliation.nextCheckAt) <= nowMs;
}

function exhausted(check, at) {
  return { ...check, exhaustedAt: at, nextCheckAt: '', nextAction: 'inspect_merge_evidence' };
}

async function reconcileMergeReceipt({ store, order, nowMs, send }) {
  if (!due(order, nowMs)) return order;
  const { roomId, workOrderId } = order;
  const at = new Date(nowMs).toISOString();
  // Reserve the read before leaving storage. A cold worker inherits the same deadline and attempt count.
  const claim = await store.mutateWorkOrder(roomId, workOrderId, async (latest) => {
    const merge = latest.mergeState;
    if (!isDeepStrictEqual(merge, order.mergeState) || !due(latest, nowMs)) return { abort: true };
    const parent = await authorizedMergeOwner(store, latest);
    if (!parent) return { abort: true };
    const prior = merge.reconciliation;
    if (prior && (prior.attempts >= MAX_READS || nowMs >= Date.parse(prior.deadlineAt))) {
      return { patch: { mergeState: { ...merge, reconciliation: exhausted(prior, at) } } };
    }
    const attempts = (prior?.attempts ?? 0) + 1;
    const deadlineAt = prior?.deadlineAt || new Date(nowMs + READ_WINDOW_MS).toISOString();
    const next = Math.min(Date.parse(deadlineAt), nowMs + 60_000 * 2 ** (attempts - 1));
    const reconciliation = {
      ownerSessionId: parent.sessionId, attempts, deadlineAt, lastCheckedAt: at,
      firstCheckedAt: prior?.firstCheckedAt || at, nextCheckAt: new Date(next).toISOString(),
      nextAction: 'read_github_merge', reason: 'read_pending',
    };
    return {
      patch: { mergeState: { ...merge, status: 'inconclusive', code: 'MERGE_UNCONFIRMED', reconciliation } },
      result: { memberId: parent.memberId },
    };
  });
  if (!claim.result) return claim.workOrder;

  const merge = claim.workOrder.mergeState;
  const check = merge.reconciliation;
  const signal = roomSweepSignal(AbortSignal.timeout(Math.min(READ_TIMEOUT_MS, Date.parse(check.deadlineAt) - nowMs)));
  const receipt = await createGitHubIssueReader(merge.repo, { signal }).readMergeReceipt(merge, nowMs);
  roomSweepSignal()?.throwIfAborted();
  const saved = await store.mutateWorkOrder(roomId, workOrderId, async (latest) => {
    // A host callback, a replacement claim or a changed delivery always beats this observation.
    if (!isDeepStrictEqual(latest.mergeState, merge)) return { abort: true };
    const parent = await authorizedMergeOwner(store, latest);
    if (!parent || parent.sessionId !== check.ownerSessionId || parent.memberId !== claim.result.memberId) return { abort: true };
    if (receipt.mergeCommitSha) {
      return {
        patch: confirmedMergePatch(latest, { ...receipt, verifiedAt: at, source: 'github_pull_request' }),
        result: { confirmed: true },
      };
    }
    const observed = { ...check, reason: receipt.reason };
    const reconciliation = check.attempts >= MAX_READS ? exhausted(observed, at) : observed;
    return { patch: { mergeState: { ...merge, reconciliation } } };
  });
  if (saved.result?.confirmed) await notifyMergeResult(saved.workOrder, send);
  return saved.workOrder;
}

module.exports = { reconcileMergeReceipt };
