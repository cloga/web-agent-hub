'use strict';

const { normalizeRepo: normalizeGitHubRepo } = require('./githubAuth');
const { parseAdoGitRepo } = require('./adoGit.cjs');
const normalizeRepo = (value) => parseAdoGitRepo(value)?.repo || normalizeGitHubRepo(value);
const { boundWorkOrderPr } = require('./workOrderDeliveryEvidence');
const { isInternalWorkOrder } = require('./workOrderInbox');
const { isActiveAppend } = require('./workOrderAppendLifecycle');

const MAX_LINEAGE_ORDERS = 64;
const DEAD_STATUSES = new Set([
  'stopped', 'cancelled', 'canceled', 'archived', 'superseded', 'failed', 'blocked',
  'timed_out', 'offline', 'error',
]);
const orderRepo = (order) => normalizeRepo(order?.configSnapshot?.projectRepo?.repo || order?.projectRepo?.repo);
const ownerOf = (order) => order?.createdBy?.memberId || '';
const orderTime = (value) => Number.isFinite(value) ? value : Date.parse(value || '') || 0;
const isExecuting = (order) => ['running', 'retrying'].includes(order.status);

function isClosed(order) {
  return Boolean(order.stoppedAt || order.archivedAt || order.humanResolvedAt
    || order.cancelledAt || order.revokedAt || order.supersededBy || order.supersededAt || order.autoArchivedReason === 'superseded'
    || order.supersededByWorkOrderId || ['stopped', 'superseded'].includes(order.verificationStatus)
    || ['stopped', 'cancelled', 'canceled', 'archived', 'superseded'].includes(order.status));
}

function lifecycleLeaseUntil(order) {
  return Math.max(
    orderTime(order.verificationLeaseUntil),
    ['preparing', 'verifying'].includes(order.verificationStatus) ? orderTime(order.verificationDeadlineAt) : 0,
    orderTime(order.triageWakeLeaseUntil),
    orderTime(order.triageParentHandbackLeaseUntil),
  );
}

const hasActiveDeliveryAppend = (order) => (order.appends || []).some(isActiveAppend);
const isRejectedDelivery = (order) => order.verificationStatus === 'rejected';

function isUnreachable(order, nowMs) {
  if (isClosed(order)) return true;
  if (lifecycleLeaseUntil(order) > nowMs || hasActiveDeliveryAppend(order)) return false;
  const phase = order.verificationStatus || order.status;
  if (phase === 'lead_triage_incomplete' || order.status === 'lead_triage_incomplete') return true;
  if (['needs_human_decision', 'escalated', 'needs_lead_triage', 'pending_verification', 'preparing', 'verifying'].includes(phase)) return false;
  return (DEAD_STATUSES.has(order.status) || (isRejectedDelivery(order) && !isExecuting(order)))
    && !order.verificationReworkPending;
}

function matchesDependencyScope(parent, target, dep) {
  if (!target || isInternalWorkOrder(target)) return false;
  const room = parent.roomId || dep.roomId;
  const repo = orderRepo(parent) || normalizeRepo(dep.repo);
  return (!parent.roomId || !dep.roomId || dep.roomId === parent.roomId)
    && (!room || !target.roomId || target.roomId === room)
    && (!dep.repo || normalizeRepo(dep.repo) === repo)
    && (!repo || !orderRepo(target) || orderRepo(target) === repo)
    && (!ownerOf(parent) || !ownerOf(target) || ownerOf(parent) === ownerOf(target));
}

function dependencyPr(order) {
  const binding = boundWorkOrderPr(order);
  return binding?.repo === orderRepo(order) ? binding : null;
}

function mergedPrNumber(order) {
  const merge = order?.mergeState;
  return merge?.status === 'merged' && (!merge.repo || normalizeRepo(merge.repo) === orderRepo(order))
    ? Number(merge.prNumber || order.acceptedDelivery?.prNumber) : 0;
}

function hasMergedDependencyPr(order, binding) {
  const merge = order.mergeState;
  return binding && !hasActiveDeliveryAppend(order) && mergedPrNumber(order) === binding.prNumber
    && (!binding.headSha || (merge.headSha
      ? String(merge.headSha).toLowerCase() === binding.headSha : !order.appends?.length));
}

function prerequisiteQuietSince(order, nowMs) {
  const lease = lifecycleLeaseUntil(order);
  if ((!isClosed(order) && (isExecuting(order) || hasActiveDeliveryAppend(order))) || lease > nowMs) return Infinity;
  // Dependency-state writes touch updatedAt without representing activity on a queued intermediary.
  return Math.max(lease, ...[
    order.createdAt, order.status !== 'queued_blocked' ? order.updatedAt : '',
    order.supersededAt, order.archivedAt, order.stoppedAt, order.humanResolvedAt, order.cancelledAt,
    order.revokedAt, order.lastTriagedAt, order.triageParentHandbackAt, order.verifiedAt, order.completedAt,
    order.verificationCompletedAt, order.mergeState?.mergedAt,
    ...(order.appends || []).flatMap((append) => [append?.completedAt, append?.finishedAt, append?.updatedAt]),
  ].map(orderTime));
}

function createWorkOrderLineage(orders) {
  const byId = new Map(orders.filter((order) => order?.workOrderId).map((order) => [order.workOrderId, order]));
  const index = new Map();
  const prBindings = new Map();
  const scope = (order) => {
    const repo = orderRepo(order);
    return order.roomId && repo && ownerOf(order) ? JSON.stringify([order.roomId, repo, ownerOf(order)]) : '';
  };
  const refId = (order, ref) => ref?.roomId === order.roomId ? ref.workOrderId : '';
  const successorId = (order) => refId(order, order.supersededBy)
    || (!order.supersededBy ? order.supersededByWorkOrderId : '');
  const prKey = (binding) => binding ? `${binding.repo}#${binding.prNumber}` : '';
  const indexKey = (namespace, kind, value) => JSON.stringify([namespace, kind, value]);
  function add(namespace, kind, value, order) {
    if (!value) return;
    const key = indexKey(namespace, kind, value);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(order);
  }
  const ordered = [...byId.values()].sort((a, b) => a.workOrderId.localeCompare(b.workOrderId));
  for (const order of ordered) {
    if (isInternalWorkOrder(order)) continue;
    const ns = scope(order);
    const binding = dependencyPr(order);
    if (binding) prBindings.set(order.workOrderId, binding);
    if (!ns) continue;
    add(ns, 'continuation', refId(order, order.continuationOf), order);
    add(ns, 'supersededSource', successorId(order), order);
    add(ns, 'pivot', refId(order, order.pivotRoot), order);
    add(ns, 'pr', prKey(binding), order);
    const previousMerge = mergedPrNumber(order);
    if (previousMerge && hasActiveDeliveryAppend(order) && binding?.prNumber !== previousMerge) {
      add(ns, 'pr', `${orderRepo(order)}#${previousMerge}`, order);
    }
  }

  function trace(root, parent) {
    const ns = scope(root);
    const candidates = [root];
    if (!ns || ns !== scope(parent)) return { candidates, truncated: false };
    const expand = (kind, key) => key ? index.get(indexKey(ns, kind, key)) || [] : [];
    // Pivot roots and PR aliases can discover siblings, but never turn known predecessors into replacements.
    const visited = new Set([root.workOrderId, parent.workOrderId]);
    const predecessors = [root];
    for (const order of predecessors) {
      const sources = [
        [byId.get(refId(order, order.pivotRoot)), byId.get(refId(order, order.continuationOf))],
        expand('supersededSource', order.workOrderId),
      ];
      for (const group of sources) {
        for (const source of group) {
          if (!source || visited.has(source.workOrderId) || scope(source) !== ns) continue;
          if (predecessors.length === MAX_LINEAGE_ORDERS) return { candidates, truncated: true };
          visited.add(source.workOrderId);
          predecessors.push(source);
        }
      }
    }
    for (let cursor = 0; cursor < candidates.length; cursor++) {
      const current = candidates[cursor];
      const successor = byId.get(successorId(current));
      const groups = [
        { orders: successor ? [successor] : [] },
        { orders: expand('continuation', current.workOrderId) },
        { inferred: true, orders: expand('pivot', refId(current, current.pivotRoot) || current.workOrderId) },
        { inferred: true, samePr: true, orders: expand('pr', prKey(prBindings.get(current.workOrderId))) },
        { inferred: true, samePr: true, orders: !isClosed(current) && hasActiveDeliveryAppend(current)
          ? expand('pr', `${orderRepo(current)}#${mergedPrNumber(current)}`) : [] },
      ];
      const currentAt = orderTime(current.createdAt);
      for (const group of groups) {
        for (const order of group.orders) {
          if (visited.has(order.workOrderId) || scope(order) !== ns || isInternalWorkOrder(order)) continue;
          const reopened = group.samePr && !isClosed(order) && hasActiveDeliveryAppend(order);
          // A newly opened append is current work even when its same-PR record predates the anchor.
          const candidateAt = group.inferred && !reopened ? orderTime(order.createdAt) : 0;
          if (candidateAt && candidateAt < currentAt) continue;
          if (candidates.length === MAX_LINEAGE_ORDERS) return { candidates, truncated: true };
          visited.add(order.workOrderId);
          candidates.push(order);
        }
      }
    }
    return { candidates, predecessors: predecessors.slice(1), truncated: false };
  }

  function waitsOn(order, root, parent) {
    if (order.status !== 'queued_blocked' || order === root) return false;
    const visited = new Set([order.workOrderId]);
    const pending = [order];
    for (let i = 0; i < pending.length; i++) {
      for (const dep of pending[i].dependsOn || []) {
        const target = byId.get(dep.workOrderId);
        if (dep.kind === 'pr_merged' || !matchesDependencyScope(pending[i], target, dep)) continue;
        if (dep.workOrderId === root.workOrderId || dep.workOrderId === parent.workOrderId) return true;
        if (target.status !== 'queued_blocked' || visited.has(dep.workOrderId)) continue;
        visited.add(dep.workOrderId);
        pending.push(target);
      }
    }
    return false;
  }
  return { byId, prBindings, trace, waitsOn };
}

module.exports = {
  orderRepo, ownerOf, orderTime, isExecuting, isClosed, hasActiveDeliveryAppend, prerequisiteQuietSince,
  isRejectedDelivery, isUnreachable,
  matchesDependencyScope, mergedPrNumber, hasMergedDependencyPr, createWorkOrderLineage,
};
