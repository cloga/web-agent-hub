'use strict';

const { isDeepStrictEqual } = require('node:util');
const { normalizeRepo } = require('./githubAuth');
const { createGitHubIssueReader } = require('./githubIssueEvidence');
const { HOST_ONLINE_TTL_MS } = require('./hostCapacity');
const { roomSweepSignal } = require('./roomSweepDeadline');
const { authorizedMergeOwner, confirmedMergePatch, notifyMergeResult, dispatchHostPrMerge,
  reconcileTier1BranchUpdate, branchSyncFallback } = require('./superMasterVerifier');
const { getMainReceipt, isActiveAppend } = require('./workOrderAppendLifecycle');
const { boundWorkOrderPr, matchesExecutionReceipt, isTerminalExecutionReceipt } = require('./workOrderDeliveryEvidence');
const { hasPendingMergeReceipt } = require('./workOrderInbox');
const { sendToUser } = require('./webPubSub');

const MAX_READS = 3;
const READ_WINDOW_MS = 15 * 60_000;
const READ_TIMEOUT_MS = 1500;
const MERGED_TURN_GRACE_MS = 5 * 60_000;
const STALE_EXECUTION_MS = 30 * 60_000;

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

async function reconcileTier1Sync({ store, order, nowMs, send, hosts }) {
  const { mergeState: merge } = order;
  if (!hasPendingMergeReceipt(order)) return order;
  if (merge.status === 'waiting_sync_ci') {
    const reader = createGitHubIssueReader(merge.repo, { signal: roomSweepSignal(AbortSignal.timeout(8500)) });
    order = await reconcileTier1BranchUpdate({ store, order, reader, nowMs });
    if (order.mergeState?.status !== 'sync_ready') {
      if (order.mergeState?.status === 'failed') await notifyMergeResult(order, send);
      return order;
    }
  }
  const ready = order.mergeState;
  if (!await authorizedMergeOwner(store, order)) return order;
  if (nowMs >= ready.syncReadyDeadlineAt) {
    const saved = await store.mutateWorkOrder(order.roomId, order.workOrderId, async (latest) => (
      isDeepStrictEqual(ready, latest.mergeState) && await authorizedMergeOwner(store, latest)
        ? { patch: branchSyncFallback(latest, 'REDISPATCH_EXHAUSTED', nowMs), result: { expired: true } }
        : { abort: true }
    ));
    if (saved.result?.expired) await notifyMergeResult(saved.workOrder, send);
    return saved.workOrder || order;
  }
  const result = await dispatchHostPrMerge({
    store, workOrder: order, hosts: hosts.filter((host) => host.hostId === ready.hostId), sendToUser, nowMs,
  });
  if (result.workOrder && (!result.workOrder.mergeState || result.workOrder.mergeState.status === 'failed')) {
    await notifyMergeResult(result.workOrder, send);
  }
  return result.workOrder || order;
}

async function reconcileMergeReceipt({ store, order, nowMs, send, hosts = [] }) {
  if (['waiting_sync_ci', 'sync_ready'].includes(order.mergeState?.status)) {
    return reconcileTier1Sync({ store, order, nowMs, send, hosts });
  }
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

function runningMergeCandidate(order, nowMs) {
  if (order.status !== 'running' || order.stoppedAt || order.supersededBy || order.humanResolvedAt
    || order.verificationStatus === 'stopped' || (order.appends || []).some(isActiveAppend)) return null;
  const binding = boundWorkOrderPr(order);
  if (!binding || (order.mergeState?.repo && normalizeRepo(order.mergeState.repo) !== binding.repo)
    || (order.mergeState?.prNumber && order.mergeState.prNumber !== binding.prNumber)
    || (order.mergeState?.headSha && order.mergeState.headSha !== binding.headSha)) return null;
  const latestStart = Math.max(...[
    order.createdAt, ...Object.values(order.nodes || {}).map((node) => node.startedAt),
    ...(order.appends || []).map((append) => append.startedAt),
  ].map(Date.parse).filter(Number.isFinite));
  if (!Number.isFinite(latestStart) || nowMs - latestStart < MERGED_TURN_GRACE_MS) return null;
  return {
    ...binding,
    dispatchedAt: new Date(latestStart).toISOString(),
    expectedBaseRef: order.mergeState?.expectedBaseRef || order.verificationPrecheck?.reviewBase?.ref,
  };
}

async function settledExecution(store, order, nowMs) {
  const nodes = Object.entries(order.nodes || {});
  if (!nodes.length) return false;
  for (const [hostId, node] of nodes) {
    if (['completed', 'blocked', 'offline', 'timed_out', 'failed', 'stopped', 'cancelled'].includes(node.status)) continue;
    if (node.status !== 'running' || !node.turnId || !node.execSessionId) return false;
    const host = await store.getHost(hostId);
    const seen = Date.parse(host?.lastSeenAt);
    const fresh = nowMs - seen < HOST_ONLINE_TTL_MS;
    if (fresh && host.activeTurnIds?.includes(node.turnId)) return false;
    const receipt = await getMainReceipt(store, node.execSessionId, node.turnId);
    if (receipt && matchesExecutionReceipt(receipt, order, node.execSessionId, node.turnId)
      && isTerminalExecutionReceipt(receipt)) {
      if (!(nowMs - Date.parse(receipt.createdAt) >= MERGED_TURN_GRACE_MS)) return false;
      continue;
    }

    const lastActivity = Date.parse(node.backgroundWait?.lastHeartbeatAt || node.startedAt || order.createdAt);
    if (!(nowMs - lastActivity >= STALE_EXECUTION_MS)
      || Date.parse(node.backgroundWait?.deadlineAt) > nowMs
      || await store.getPendingTurn(hostId, node.turnId)) return false;
    // Unknown/truncated activity is not a negative heartbeat. An offline host needs a full stale window.
    if (fresh ? (!Array.isArray(host.activeTurnIds) || seen < lastActivity) : !(nowMs - seen >= STALE_EXECUTION_MS)) return false;
  }
  return true;
}

async function reconcileRunningMergedOrder({ store, order, candidate, reader, nowMs, send }) {
  const receipt = await reader.readMergeReceipt(candidate, nowMs, { allowLegacyBinding: true });
  roomSweepSignal()?.throwIfAborted();
  const age = nowMs - Date.parse(receipt.mergedAt);
  if (!receipt.mergeCommitSha || age < MERGED_TURN_GRACE_MS) return null;
  const at = new Date(nowMs).toISOString();
  const saved = await store.mutateWorkOrder(order.roomId, order.workOrderId, async (latest) => {
    const current = runningMergeCandidate(latest, nowMs);
    if (!isDeepStrictEqual(current, candidate) || latest.batchAttempt !== order.batchAttempt
      || !isDeepStrictEqual(latest.nodes, order.nodes) || !isDeepStrictEqual(latest.appends, order.appends)
      || !isDeepStrictEqual(latest.mergeState, order.mergeState)) return { abort: true };
    if (!await settledExecution(store, latest, nowMs)) return { abort: true, result: 'execution_unsettled' };

    roomSweepSignal()?.throwIfAborted();
    const { repo, prNumber } = candidate;
    const mergeState = {
      ...latest.mergeState, repo, prNumber, headSha: receipt.headSha,
      prUrl: `https://github.com/${repo}/pull/${prNumber}`,
      reconciliation: { ...latest.mergeState?.reconciliation, reason: 'stale_execution' },
    };
    // A GitHub receipt confirms the merge, not a Hub review or human approval.
    const confirmed = confirmedMergePatch({ ...latest, mergeState }, {
      ...receipt, verifiedAt: at, source: 'github_pull_request',
    });
    const nodes = Object.fromEntries(Object.entries(latest.nodes).map(([id, node]) => [id, node.status === 'running'
      ? { ...node, status: 'completed', completedAt: at, backgroundWait: null, mergeReconciledAt: at }
      : node]));
    return {
      patch: { status: 'completed', nodes, mergeState: confirmed.mergeState, releaseStatus: confirmed.releaseStatus },
      result: 'reconciled',
    };
  });
  if (saved.result === 'reconciled') await notifyMergeResult(saved.workOrder, send);
  if (saved.result === 'execution_unsettled' && age >= STALE_EXECUTION_MS) {
    return { kind: 'merged_execution_unsettled', repo: candidate.repo, prNumber: candidate.prNumber };
  }
  return null;
}

module.exports = { reconcileMergeReceipt, runningMergeCandidate, reconcileRunningMergedOrder };
