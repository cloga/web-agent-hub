'use strict';

const { normalizeRepo } = require('./githubAuth');
const { boundWorkOrderPr } = require('./workOrderDeliveryEvidence');
const { isInternalWorkOrder } = require('./workOrderInbox');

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

function hasActiveRework(order) {
  return Boolean(order.verificationReworkAppendId && (order.appends || []).some((append) =>
    append?.appendId === order.verificationReworkAppendId && ['queued', 'running', 'retrying'].includes(append.status)));
}

function isUnreachable(order, nowMs) {
  if (isClosed(order)) return true;
  if (lifecycleLeaseUntil(order) > nowMs || hasActiveRework(order)) return false;
  const phase = order.verificationStatus || order.status;
  if (phase === 'lead_triage_incomplete' || order.status === 'lead_triage_incomplete') return true;
  if (['needs_human_decision', 'escalated', 'needs_lead_triage', 'pending_verification', 'preparing', 'verifying'].includes(phase)) return false;
  return DEAD_STATUSES.has(order.status) && !order.verificationReworkPending;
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

function hasMergedDependencyPr(order, binding) {
  const merge = order.mergeState;
  return binding && merge?.status === 'merged'
    && (!merge.repo || normalizeRepo(merge.repo) === binding.repo)
    && Number(merge.prNumber || order.acceptedDelivery?.prNumber) === binding.prNumber;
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
    add(ns, 'pivot', refId(order, order.pivotRoot), order);
    add(ns, 'pr', prKey(binding), order);
  }

  function trace(root, parent) {
    const ns = scope(root);
    const candidates = [root];
    if (!ns || ns !== scope(parent)) return { candidates, truncated: false };
    const visited = new Set([root.workOrderId, parent.workOrderId]);
    const expand = (kind, key) => key ? index.get(indexKey(ns, kind, key)) || [] : [];
    for (let cursor = 0; cursor < candidates.length; cursor++) {
      const current = candidates[cursor];
      const successor = byId.get(refId(current, current.supersededBy)
        || (!current.supersededBy ? current.supersededByWorkOrderId : ''));
      const edges = [
        successor ? [successor] : [],
        expand('continuation', current.workOrderId),
        expand('pivot', refId(current, current.pivotRoot) || current.workOrderId),
        expand('pr', prKey(prBindings.get(current.workOrderId))),
      ];
      for (const group of edges) {
        for (const order of group) {
          if (visited.has(order.workOrderId) || scope(order) !== ns || isInternalWorkOrder(order)) continue;
          if (candidates.length === MAX_LINEAGE_ORDERS) return { candidates, truncated: true };
          visited.add(order.workOrderId);
          candidates.push(order);
        }
      }
    }
    return { candidates, truncated: false };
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
  orderRepo, ownerOf, orderTime, isExecuting, isClosed, lifecycleLeaseUntil, hasActiveRework, isUnreachable,
  matchesDependencyScope, hasMergedDependencyPr, createWorkOrderLineage,
};
