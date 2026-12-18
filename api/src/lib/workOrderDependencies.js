'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { normalizeRepo: normalizeGitHubRepo, premergeReadTokenForRepo } = require('./githubAuth');
const { parseAdoGitRepo } = require('./adoGit.cjs');
const { createGitHubIssueReader } = require('./githubIssueEvidence');
const { LEAD_TRIAGE_INCOMPLETE, hasExhaustedLeadTriage } = require('./leadTriage');
const { hasPendingMergeReceipt } = require('./workOrderInbox');
const { boundWorkOrderPr } = require('./workOrderDeliveryEvidence');
const {
  cancelledFollowupHook, isOrderStoppedOrSuperseded, retireReplacedWake, TERMINAL_FOLLOWUP_STATUSES,
} = require('./workOrderFollowup');
const { isExternallyMergedDelivery } = require('./workOrderMergeState');
const {
  orderRepo, ownerOf, orderTime, isExecuting, isClosed, prerequisiteQuietSince, isRejectedDelivery, isUnreachable,
  hasActiveDeliveryAppend, matchesDependencyScope, mergedPrNumber, hasMergedDependencyPr, createWorkOrderLineage,
} = require('./workOrderLineage');

const MAX_DEPENDS_ON = 16;
const MAX_CONFLICT_PATHS = 20;
const MAX_CONFLICT_SCOPE_LEN = 120;
const DEQUEUE_LEASE_MS = 60 * 1000;
const DEAD_PREREQUISITE_AGE_MS = 15 * 60 * 1000;
const MAX_PR_READS = 16;
const VALID_DEPENDENCY_KINDS = new Set(['verified', 'terminal', 'pr_merged']);
const normalizeRepo = (value) => parseAdoGitRepo(value)?.repo || normalizeGitHubRepo(value);

function createDependencyPrReader({ signal, env = process.env } = {}) {
  return async (repo, prNumber) => {
    const reader = createGitHubIssueReader(repo, { signal, env });
    const { value, unavailable } = await reader.getPullRequest(prNumber, premergeReadTokenForRepo(repo, env));
    if (unavailable || !value) return { unavailable: true };
    return { state: value.state, merged: value.merged === true, headSha: value.head?.sha, mergedAt: value.merged_at };
  };
}

function normalizeConflictScope(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, MAX_CONFLICT_SCOPE_LEN);
  return trimmed;
}

function normalizeConflictPaths(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  if (raw.length > MAX_CONFLICT_PATHS) return null;
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    const norm = item.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!norm || norm.startsWith('/') || norm.split('/').includes('..')) return null;
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function normalizeDependsOn(raw, { defaultRoomId = '', boundRepo = '' } = {}) {
  if (raw === undefined || raw === null) return { ok: true, dependsOn: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, code: 'INVALID_DEPENDENCY', error: 'dependsOn must be an array.' };
  }
  if (raw.length > MAX_DEPENDS_ON) {
    return { ok: false, code: 'INVALID_DEPENDENCY', error: `dependsOn exceeds maximum of ${MAX_DEPENDS_ON} entries.` };
  }
  const normBoundRepo = normalizeRepo(boundRepo);
  const out = [];
  const seen = new Set();

  for (const entry of raw) {
    if (typeof entry === 'string') {
      const workOrderId = entry.trim();
      if (!workOrderId || !/^[a-zA-Z0-9_-]{3,80}$/.test(workOrderId)) {
        return { ok: false, code: 'INVALID_DEPENDENCY', error: `Invalid prerequisite workOrderId: ${String(entry)}` };
      }
      const dep = {
        kind: 'verified',
        workOrderId,
        ...(defaultRoomId ? { roomId: defaultRoomId } : {}),
        ...(normBoundRepo ? { repo: normBoundRepo } : {}),
      };
      const key = `verified:${dep.roomId || ''}:${dep.workOrderId}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(dep);
      }
      continue;
    }

    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, code: 'INVALID_DEPENDENCY', error: 'Each dependsOn entry must be a workOrderId string or dependency object.' };
    }
    const kind = String(entry.kind || 'verified').trim().toLowerCase();
    if (!VALID_DEPENDENCY_KINDS.has(kind)) {
      return { ok: false, code: 'INVALID_DEPENDENCY', error: `Unsupported dependency kind: ${kind}` };
    }
    const depRepo = entry.repo ? normalizeRepo(entry.repo) : normBoundRepo;
    if (entry.repo && !depRepo) {
      return { ok: false, code: 'INVALID_DEPENDENCY', error: `Invalid dependency repo: ${String(entry.repo)}` };
    }
    if (kind === 'pr_merged' && (parseAdoGitRepo(normBoundRepo) || parseAdoGitRepo(depRepo))) {
      return { ok: false, code: 'INVALID_DEPENDENCY', error: 'PR-merge dependencies require GitHub evidence; use verified or terminal for Azure DevOps.' };
    }
    if (normBoundRepo && depRepo && depRepo !== normBoundRepo) {
      return {
        ok: false,
        code: 'CROSS_REPO_DEPENDENCY',
        error: `Dependency repo (${depRepo}) must match work order repo (${normBoundRepo}).`,
      };
    }

    if (kind === 'pr_merged') {
      const prNumber = Number(entry.prNumber);
      if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
        return { ok: false, code: 'INVALID_DEPENDENCY', error: 'pr_merged dependency requires a positive integer prNumber.' };
      }
      if (!depRepo) {
        return { ok: false, code: 'INVALID_DEPENDENCY', error: 'pr_merged dependency requires a valid repository (owner/repo).' };
      }
      const key = `pr_merged:${depRepo}#${prNumber}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ kind: 'pr_merged', repo: depRepo, prNumber });
      }
      continue;
    }

    const workOrderId = String(entry.workOrderId || '').trim();
    if (!workOrderId || !/^[a-zA-Z0-9_-]{3,80}$/.test(workOrderId)) {
      return { ok: false, code: 'INVALID_DEPENDENCY', error: `Invalid prerequisite workOrderId: ${String(entry.workOrderId || '')}` };
    }
    const roomId = String(entry.roomId || defaultRoomId || '').trim();
    const dep = {
      kind,
      workOrderId,
      ...(roomId ? { roomId } : {}),
      ...(depRepo ? { repo: depRepo } : {}),
    };
    const key = `${kind}:${roomId}:${workOrderId}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(dep);
    }
  }

  return { ok: true, dependsOn: out };
}

function validatePrerequisiteRefs(dependsOn, existingOrdersMap, { boundRepo = '', roomId = '', memberId = '' } = {}) {
  const normBoundRepo = normalizeRepo(boundRepo);
  for (const dep of dependsOn || []) {
    if (dep.kind === 'pr_merged') continue;
    const target = existingOrdersMap.get(dep.workOrderId);
    if (!target || (roomId && ((dep.roomId && dep.roomId !== roomId) || (target.roomId && target.roomId !== roomId)))
      || (memberId && ownerOf(target) && ownerOf(target) !== memberId)) {
      return {
        ok: false,
        code: 'UNKNOWN_DEPENDENCY',
        error: `Prerequisite work order ${dep.workOrderId} was not found in this session.`,
      };
    }
    const targetRepo = normalizeRepo(target.configSnapshot?.projectRepo?.repo || target.projectRepo?.repo || '');
    if (normBoundRepo && targetRepo && targetRepo !== normBoundRepo) {
      return {
        ok: false,
        code: 'CROSS_REPO_DEPENDENCY',
        error: `Prerequisite ${dep.workOrderId} belongs to ${targetRepo}, not ${normBoundRepo}.`,
      };
    }
  }
  return { ok: true };
}

function detectDependencyCycle(candidateWorkOrderId, candidateDependsOn, existingOrders) {
  const adj = new Map();
  for (const order of existingOrders || []) {
    if (!order?.workOrderId || order.stoppedAt || order.status === 'stopped') continue;
    const refs = (order.dependsOn || [])
      .filter((d) => d && d.kind !== 'pr_merged' && d.workOrderId)
      .map((d) => d.workOrderId);
    adj.set(order.workOrderId, refs);
  }
  const candidateRefs = (candidateDependsOn || [])
    .filter((d) => d && d.kind !== 'pr_merged' && d.workOrderId)
    .map((d) => d.workOrderId);
  adj.set(candidateWorkOrderId, candidateRefs);

  const visited = new Set();
  const stack = new Set();
  const trail = [];

  function dfs(node) {
    if (stack.has(node)) {
      const start = trail.indexOf(node);
      return start >= 0 ? [...trail.slice(start), node] : [node, node];
    }
    if (visited.has(node)) return null;
    visited.add(node);
    stack.add(node);
    trail.push(node);
    for (const next of adj.get(node) || []) {
      const cycle = dfs(next);
      if (cycle) return cycle;
    }
    trail.pop();
    stack.delete(node);
    return null;
  }

  const cycle = dfs(candidateWorkOrderId);
  return cycle ? { hasCycle: true, cycle } : { hasCycle: false, cycle: [] };
}

function pathsOverlap(pathsA, pathsB) {
  if (!Array.isArray(pathsA) || !pathsA.length || !Array.isArray(pathsB) || !pathsB.length) return false;
  for (const a of pathsA) {
    for (const b of pathsB) {
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true;
    }
  }
  return false;
}

function findActiveConflicts(workOrder, allOrders, { claimFencesAt = 0 } = {}) {
  const scope = workOrder.conflictScope || '';
  const paths = Array.isArray(workOrder.conflictPaths) ? workOrder.conflictPaths : [];
  if (!scope && paths.length === 0) return [];
  const repo = normalizeRepo(workOrder.configSnapshot?.projectRepo?.repo || workOrder.projectRepo?.repo || '');
  const conflicts = [];
  for (const other of allOrders || []) {
    if (!other || (other.workOrderId === workOrder.workOrderId && (other.roomId === workOrder.roomId
      || !other.roomId || !workOrder.roomId))) continue;
    const claiming = claimFencesAt && other.status === 'queued_blocked' && other.dequeueLease?.expiresAt > claimFencesAt;
    if (isClosed(other) || (!claiming && !hasActiveDeliveryAppend(other) && (!isExecuting(other)
      || other.verificationStatus === LEAD_TRIAGE_INCOMPLETE || other.mergeState?.status === 'merged'))) continue;
    const otherRepo = normalizeRepo(other.configSnapshot?.projectRepo?.repo || other.projectRepo?.repo || '');
    if (repo && otherRepo && repo !== otherRepo) continue;
    if (scope && other.conflictScope && scope === other.conflictScope) {
      conflicts.push({ kind: 'conflict_scope', workOrderId: other.workOrderId, scope });
      continue;
    }
    if (paths.length && pathsOverlap(paths, other.conflictPaths)) {
      conflicts.push({ kind: 'conflict_paths', workOrderId: other.workOrderId });
    }
  }
  return conflicts;
}

function createWorkOrderDependencyContext(roomId, roomOrders) {
  const room = roomOrders.filter((order) => !roomId || !order?.roomId || order.roomId === roomId);
  return { roomId, room, lineage: createWorkOrderLineage(room) };
}

function terminalStallStatus(order, { pr = false } = {}) {
  if (!order || hasActiveDeliveryAppend(order) || hasPendingMergeReceipt(order)
    || (!isClosed(order) && isExecuting(order))
    || order.triageState === 'needs_lead_triage' || order.verificationReworkPending
    || ['pending_verification', 'preparing', 'verifying', 'needs_lead_triage'].includes(order.verificationStatus)) return '';
  if (order.verificationStatus === LEAD_TRIAGE_INCOMPLETE) {
    return hasExhaustedLeadTriage(order) ? LEAD_TRIAGE_INCOMPLETE : '';
  }
  if (order.stoppedAt || order.status === 'stopped' || order.verificationStatus === 'stopped') return pr ? '' : 'stopped';
  if (order.verificationStatus === 'escalated' || order.status === 'escalated') return 'escalated';
  if (order.status === 'failed' || order.verificationStatus === 'failed') return 'failed';
  if (pr && (order.status === 'blocked' || order.verificationStatus === 'blocked')) return 'blocked';
  return '';
}

async function evaluateWorkOrderDependencies(workOrder, {
  roomOrders = [],
  prReader = null,
  nowMs = Date.now(),
  context = null,
  monitor = false,
  conflictOrders,
  claimFencesAt = 0,
} = {}) {
  const { room, lineage } = context?.roomId === workOrder.roomId && context
    ? context : createWorkOrderDependencyContext(workOrder.roomId, roomOrders);
  const prReads = new Map();
  async function readPr(repo, prNumber) {
    if (typeof prReader !== 'function') return null;
    const key = `${repo}#${prNumber}`;
    if (!prReads.has(key)) {
      if (prReads.size >= MAX_PR_READS) return { unavailable: true };
      prReads.set(key, Promise.resolve().then(() => prReader(repo, prNumber)).catch(() => ({ unavailable: true })));
    }
    return prReads.get(key);
  }

  const quietCutoff = nowMs - DEAD_PREREQUISITE_AGE_MS;
  const fitsQuietWindow = (since) => since > 0 && since <= quietCutoff;
  const prKey = ({ repo, prNumber }) => `${repo}#${prNumber}`;
  const unresolvedLinkedRecovery = (order) => [order.supersededBy, order.continuationReservation?.replacement]
    .some((ref) => ref && (ref.roomId !== order.roomId || !lineage.byId.has(ref.workOrderId)));
  const hasInFlightRecovery = (order) => unresolvedLinkedRecovery(order)
    || (!isClosed(order) && (prerequisiteQuietSince(order, nowMs) === Infinity
      || order.triageState === 'needs_lead_triage' || order.verificationReworkPending
      || ['pending_verification', 'preparing', 'verifying', 'needs_lead_triage'].includes(order.verificationStatus)
      || (order.verificationStatus === LEAD_TRIAGE_INCOMPLETE && !hasExhaustedLeadTriage(order))));
  const hasActiveRecovery = (order) => hasInFlightRecovery(order)
    || (!terminalStallStatus(order, { pr: true }) && !isUnreachable(order, nowMs));

  async function inspect(parent, dep) {
    if (dep.kind === 'pr_merged') {
      if (orderRepo(parent) && dep.repo !== orderRepo(parent)) {
        return { dep, reason: 'PR dependency is outside the work order repository.' };
      }
      // An explicit PR dependency is on that immutable GitHub event, not the current delivery.
      const merged = room.some((order) => matchesDependencyScope(parent, order, dep)
        && orderRepo(order) === dep.repo && mergedPrNumber(order) === dep.prNumber);
      const pr = merged ? { merged: true } : await readPr(dep.repo, dep.prNumber);
      if (pr?.merged === true) return { dep, ready: true };
      if (pr?.state === 'closed' && pr.merged === false) {
        return { dep, stallReason: `pr:${prKey(dep)}:closed_unmerged`,
          reason: `PR ${dep.repo}#${dep.prNumber} was closed without merging.` };
      }
      const tracked = (pr?.state === 'open' ? room : []).filter((order) => order !== parent
        && matchesDependencyScope(parent, order, dep) && orderRepo(order) === dep.repo
        && lineage.prBindings.get(order.workOrderId)?.prNumber === dep.prNumber)
        .sort((a, b) => orderTime(b.createdAt) - orderTime(a.createdAt) || b.workOrderId.localeCompare(a.workOrderId))[0];
      const stalled = terminalStallStatus(tracked, { pr: true });
      let stallReason, stallUncertain;
      if (stalled) {
        const { candidates, predecessors = [], truncated } = lineage.trace(tracked, parent);
        stallUncertain = truncated;
        if (!truncated && !predecessors.some(hasInFlightRecovery)
          && !candidates.some((order) => !lineage.waitsOn(order, tracked, parent) && hasActiveRecovery(order))) {
          stallReason = `pr:${prKey(dep)}:${stalled}`;
        }
      }
      return { dep, pending: true, stallReason, stallUncertain: stallUncertain || pr?.state !== 'open',
        reason: pr?.unavailable
        ? `Waiting for GitHub PR ${dep.repo}#${dep.prNumber} status (temporarily unavailable).`
        : `Waiting for PR ${dep.repo}#${dep.prNumber} to merge.` };
    }

    const root = lineage.byId.get(dep.workOrderId);
    const queuedSince = orderTime(parent.createdAt);
    if (!matchesDependencyScope(parent, root, dep)) {
      return { dep, quietSince: queuedSince, reason: `Prerequisite work order ${dep.workOrderId} is not available in this scope.` };
    }
    const { candidates, truncated } = lineage.trace(root, parent);
    const valid = candidates.filter((order) => !lineage.waitsOn(order, root, parent));
    const quietSince = Math.max(queuedSince, ...valid.map((order) => prerequisiteQuietSince(order, nowMs)));
    const rootStale = fitsQuietWindow(Math.max(queuedSince, prerequisiteQuietSince(root, nowMs)));
    const activeAppends = new Set(valid.filter((order) => !isClosed(order) && hasActiveDeliveryAppend(order)));
    const activeAppendPrs = new Set([...activeAppends].flatMap((order) => {
      const binding = lineage.prBindings.get(order.workOrderId);
      const previousMerge = mergedPrNumber(order);
      return [...(binding ? [prKey(binding)] : []), ...(previousMerge ? [`${orderRepo(order)}#${previousMerge}`] : [])];
    }));
    const sharesReopenedPr = (binding) => binding && activeAppendPrs.has(prKey(binding));
    const externalMergeOnly = (order) => dep.kind === 'verified' && !activeAppends.has(order)
      && (order.verificationStatus === 'merged_externally' || isExternallyMergedDelivery(order));
    // Same-PR aliases must not turn a known external closeout into proof of verification.
    const externalMergePrs = new Set(valid.filter(externalMergeOnly)
      .filter((order) => mergedPrNumber(order))
      .map((order) => `${orderRepo(order)}#${mergedPrNumber(order)}`));
    const canUseMergeReceipt = (order, binding) => binding
      && !externalMergeOnly(order) && !externalMergePrs.has(prKey(binding));
    const resolved = (order, outcome, binding, mergedAt) => ({
      dep, ready: true, rootStale,
      resolution: order !== root || outcome === 'pr_merged' ? {
        workOrderId: root.workOrderId, replacementWorkOrderId: order.workOrderId, outcome,
        ...(binding ? { repo: binding.repo, prNumber: binding.prNumber, ...(binding.headSha ? { headSha: binding.headSha } : {}) } : {}),
        ...(orderTime(mergedAt) ? { mergedAt } : {}),
      } : null,
    });
    for (const order of valid) {
      const binding = lineage.prBindings.get(order.workOrderId);
      if (isRejectedDelivery(order) || activeAppends.has(order) || sharesReopenedPr(binding)) continue;
      const receipt = binding && parent.dependencyRecovery?.resolutions?.find((entry) =>
        entry.outcome === 'pr_merged' && entry.workOrderId === root.workOrderId
        && entry.replacementWorkOrderId === order.workOrderId && entry.repo === binding.repo
        && entry.prNumber === binding.prNumber && (entry.headSha || '') === binding.headSha);
      if (canUseMergeReceipt(order, binding) && (hasMergedDependencyPr(order, binding) || receipt)) {
        return resolved(order, 'pr_merged', binding, receipt?.mergedAt);
      }
      if (order.verificationStatus === 'verified') return resolved(order, 'verified');
      if (order.status === 'completed' && !isClosed(order)
        && !['lead_triage_incomplete', 'needs_human_decision', 'escalated'].includes(order.verificationStatus)) {
        if (dep.kind === 'terminal') return resolved(order, 'terminal');
        if ((order.taskType || order.configSnapshot?.taskType) === 'review'
          && order.configSnapshot?.executionMode === 'readonly' && order.verificationStatus === '') {
          return resolved(order, 'verified');
        }
      }
    }
    let unavailable = false;
    const live = valid.filter((order) => !isUnreachable(order, nowMs)
      && !(externalMergeOnly(order) && order.verificationStatus === 'merged_externally')
      && (activeAppends.has(order) || !sharesReopenedPr(lineage.prBindings.get(order.workOrderId))));
    const stalledDelivery = !truncated && !valid.some(hasActiveRecovery)
      && valid.filter((order) => terminalStallStatus(order))
        .sort((a, b) => Number(a === root) - Number(b === root) || orderTime(b.createdAt) - orderTime(a.createdAt)
          || b.workOrderId.localeCompare(a.workOrderId))[0];
    for (const order of valid) {
      const binding = lineage.prBindings.get(order.workOrderId);
      if (canUseMergeReceipt(order, binding) && !isRejectedDelivery(order) && !activeAppends.has(order)
        && !sharesReopenedPr(binding)) {
        if (!stalledDelivery && (!Number.isFinite(quietSince)
          || (monitor && (valid.some(hasInFlightRecovery) || !fitsQuietWindow(quietSince))))) {
          unavailable ||= typeof prReader === 'function';
          continue;
        }
        const pr = await readPr(binding.repo, binding.prNumber);
        if (pr?.merged === true && (!binding.headSha || binding.headSha === pr.headSha?.toLowerCase())) {
          return resolved(order, 'pr_merged', binding, pr.mergedAt);
        }
        if (typeof prReader === 'function' && (!pr || pr.unavailable || !['open', 'closed'].includes(pr.state))) {
          unavailable = true;
        }
      }
    }
    // Prefer a live successor to the original anchor, then running work and the most recent attempt.
    live.sort((a, b) => Number(a === root) - Number(b === root) || Number(isExecuting(b)) - Number(isExecuting(a))
      || orderTime(b.createdAt) - orderTime(a.createdAt) || a.workOrderId.localeCompare(b.workOrderId));
    const stallReason = stalledDelivery && !unavailable
      ? `work_order:${stalledDelivery.workOrderId}:${terminalStallStatus(stalledDelivery)}` : '';
    return {
      stallReason, stallUncertain: truncated || Boolean(stalledDelivery && unavailable),
      dep, live, quietSince, rootStale, pending: truncated || unavailable,
      pendingReason: truncated ? 'lineage exceeds the exploration limit' : 'GitHub PR status is unavailable',
      reason: externalMergeOnly(root)
        ? `Prerequisite ${dep.workOrderId} merged outside Hub verification without a verified delivery.`
        : `Prerequisite ${dep.workOrderId} cannot reach ${dep.kind === 'terminal' ? 'completion' : 'verified'}`
        + ` (${root.stoppedAt ? 'stopped' : (root.verificationStatus || root.status)}); no live delivery lineage.`,
    };
  }

  const nodes = new Map();
  const dependents = new Map();
  const pending = [workOrder];
  const discovered = new Set([workOrder.workOrderId]);
  for (const order of pending) {
    const checks = [];
    for (const dep of order.dependsOn || []) {
      const check = await inspect(order, dep);
      checks.push(check);
      for (const candidate of check.live || []) {
        if (candidate.status !== 'queued_blocked') continue;
        const id = candidate.workOrderId;
        if (!dependents.has(id)) dependents.set(id, new Set());
        dependents.get(id).add(order.workOrderId);
        if (!discovered.has(id)) {
          discovered.add(id);
          pending.push(candidate);
        }
      }
    }
    nodes.set(order.workOrderId, checks);
  }
  const dead = new Set();
  const quietDead = new Set();
  const surviving = (check) => check.live?.find((order) => !dead.has(order.workOrderId));
  const broken = (check) => !check.ready && !check.pending && !surviving(check);
  const staleBroken = (check) => broken(check) && fitsQuietWindow(check.quietSince)
    && (check.live || []).every((order) => quietDead.has(order.workOrderId));
  // A queued ancestor can be permanently blocked now, but isn't stale until its causal failure is.
  for (const [result, predicate] of [[dead, broken], [quietDead, staleBroken]]) {
    const queue = [];
    const mark = (id) => {
      if (result.has(id) || !nodes.get(id).some(predicate)) return;
      result.add(id);
      queue.push(id);
    };
    for (const id of nodes.keys()) mark(id);
    for (const id of queue) {
      for (const dependent of dependents.get(id) || []) mark(dependent);
    }
  }

  const waiting = [];
  const permanent = [];
  const resolutions = [];
  const recoverable = [];
  for (const check of nodes.get(workOrder.workOrderId)) {
    const { dep } = check;
    if (check.ready) {
      if (check.resolution) {
        resolutions.push(check.resolution);
        if (check.rootStale) recoverable.push(check.resolution);
      }
    } else if (broken(check)) {
      permanent.push({ ...dep, reason: check.reason });
    } else {
      const current = surviving(check);
      if (current && current.workOrderId !== dep.workOrderId) {
        const resolution = { workOrderId: dep.workOrderId, replacementWorkOrderId: current.workOrderId, outcome: 'waiting' };
        resolutions.push(resolution);
        if (check.rootStale) recoverable.push(resolution);
      }
      waiting.push(current ? {
        ...dep, workOrderId: current.workOrderId,
        reason: `Waiting for ${current.workOrderId} to ${dep.kind === 'terminal' ? 'finish' : 'be verified'}`
          + ` (${current.verificationStatus || current.status}).`,
      } : { ...dep, reason: check.pendingReason
        ? `Waiting for ${dep.workOrderId}: ${check.pendingReason}.` : check.reason });
    }
  }

  for (const c of findActiveConflicts(workOrder, conflictOrders ?? room, { claimFencesAt })) {
    waiting.push({
      ...c,
      reason: c.kind === 'conflict_scope'
        ? `Waiting for active conflicting work order ${c.workOrderId} (scope: ${c.scope}).`
        : `Waiting for active conflicting work order ${c.workOrderId} (overlapping paths).`,
    });
  }
  const blockers = permanent.length ? permanent : waiting;
  const checks = nodes.get(workOrder.workOrderId);
  const stalls = checks.filter((check) => check.stallReason && !check.ready);
  const keyOf = ({ dep }) => JSON.stringify([dep.kind, dep.roomId, dep.workOrderId, dep.repo, dep.prNumber]);
  const uncertainStallKeys = checks.filter((check) => check.stallUncertain).map(keyOf);
  return {
    state: permanent.length ? 'permanently_blocked' : waiting.length ? 'waiting' : 'ready',
    reason: blockers.map((item) => item.reason).join(' '),
    blockers,
    ...(stalls.length ? { stallReason: stalls[0].stallReason, stallEntries: stalls.map((check) => [keyOf(check), check.stallReason]) } : {}),
    ...(uncertainStallKeys.length ? { uncertainStallKeys } : {}),
    ...(resolutions.length ? { resolutions } : {}),
    ...(monitor ? { stallEvidence: { deadPrerequisites: nodes.get(workOrder.workOrderId)
      .filter(staleBroken).map(({ dep }) => dep.workOrderId), recoverable } } : {}),
  };
}

function queuedDependencyBasis(order) {
  const { dependsOn, conflictScope, conflictPaths, dependencyState, dependencyRecovery,
    queuedDispatchSpec, configSnapshot, targetHostIds } = order;
  return [
    dependsOn, conflictScope, conflictPaths, dependencyState, dependencyRecovery, queuedDispatchSpec, targetHostIds,
    configSnapshot?.projectRepo, configSnapshot?.executionMode, configSnapshot?.deliveryContract,
    order.roomId, order.projectId, order.projectRepo, order.targetHostId, order.createdBy?.memberId, order.continuationOf, order.pivotRoot, order.explicitContinuation,
    order.pendingApproval, order.pendingHumanApproval, order.escalationTier, order.escalationMeta?.blockerCategory,
    order.riskTier, order.verificationScopeRequiresApproval, order.dispatchSource, order.prompt, configSnapshot?.detectedHighRiskActions,
    order.triageState, order.verificationStatus, order.taskType, order.acceptanceCriteria,
  ];
}

function matchesQueuedDependencySnapshot(latest, previous, { allowClosed = false } = {}) {
  return latest?.status === 'queued_blocked' && (allowClosed || !isClosed(latest))
    && isDeepStrictEqual(queuedDependencyBasis(latest), queuedDependencyBasis(previous));
}

function isQueuedHostWait(state) {
  return state?.status === 'waiting' && state.blockers?.length === 0
    // Older scheduler rows identify this wait only by their routing reason.
    && (state.waitingOn === 'host' || /^Dependencies satisfied; waiting for a healthy (?:online )?host(?:\.| \(preferred )/.test(state.reason));
}

function dependencyRecoveryPatch(order, resolutions, at) {
  return resolutions.length && !isDeepStrictEqual(order.dependencyRecovery?.resolutions, resolutions)
    ? { dependencyRecovery: { at, resolutions } } : {};
}

function dependencyStallFields(previous, { stallReason, stallEntries = [], uncertainStallKeys = [] }, checkedAt) {
  const observed = new Map(stallEntries);
  for (const [key, reason] of previous?.stallEntries || []) {
    if (!observed.has(key) && uncertainStallKeys.includes(key)) observed.set(key, reason);
  }
  if (!observed.size) {
    if (uncertainStallKeys.length && previous?.stalled && !previous.stallEntries) {
      const { stalled, stallReason, stalledAt, stallKey, stallEpisodeId } = previous;
      return { stalled, stallReason, stalledAt, ...(stallKey ? { stallKey } : {}), ...(stallEpisodeId ? { stallEpisodeId } : {}) };
    }
    return {};
  }
  const entries = [...observed].sort(([a], [b]) => a.localeCompare(b));
  const stallKey = createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  const same = previous?.stalled && (previous.stallKey
    ? previous.stallKey === stallKey : previous.stallReason === stallReason);
  if (same) return {
    stalled: true, stallReason: previous.stallReason, stalledAt: previous.stalledAt || checkedAt,
    stallKey, stallEntries: entries,
    ...(previous.stallEpisodeId ? { stallEpisodeId: previous.stallEpisodeId } : {}),
  };
  return { stalled: true, stallReason: stallReason || entries[0][1], stallKey, stallEntries: entries,
    stalledAt: checkedAt, stallEpisodeId: randomUUID() };
}

async function persistQueuedDependencyEvaluation(store, order, evaluation, {
  nowMs, recoverable = null, archivedPhase = false, closedPrerequisitePr = false, leaseToken = '', monitorStallOnly = false,
}) {
  const { state: status, blockers, reason, waitingOn, resolutions = [] } = evaluation;
  const previous = order.dependencyState;
  const checkedAt = new Date(nowMs).toISOString();
  const patch = {};
  const stall = archivedPhase ? {} : dependencyStallFields(previous, evaluation, checkedAt);
  const stallChanged = (previous?.stalled === true) !== Boolean(stall.stalled) || previous?.stallReason !== stall.stallReason
    || previous?.stallEpisodeId !== stall.stallEpisodeId || previous?.stallKey !== stall.stallKey;

  if (monitorStallOnly) {
    if (!stallChanged) return { workOrder: null, queueChanged: false };
  } else if (recoverable) {
    const recorded = (entry) => order.dependencyRecovery?.resolutions?.some((prior) => isDeepStrictEqual(prior, entry));
    const quiet = (entry) => recoverable.some((item) => isDeepStrictEqual(item, entry));
    if (!stallChanged && !recoverable.some((entry) => !recorded(entry))) return { workOrder: null, queueChanged: false };
    Object.assign(patch, dependencyRecoveryPatch(order, resolutions.filter((entry) => quiet(entry) || recorded(entry)), checkedAt));
  } else {
    Object.assign(patch, dependencyRecoveryPatch(order, resolutions, checkedAt));
  }
  const hostWait = isQueuedHostWait(previous);
  if (stallChanged || (!(recoverable && hostWait) && (previous?.status !== status || previous?.reason !== reason
    || !isDeepStrictEqual(previous?.blockers, blockers) || hostWait !== (waitingOn === 'host')))) {
    patch.dependencyState = { status, blockers, reason, ...(waitingOn ? { waitingOn } : {}), checkedAt, ...stall };
  }
  const retiring = !monitorStallOnly && (archivedPhase || status === 'permanently_blocked');
  if (!retiring && !Object.keys(patch).length) return { workOrder: null, queueChanged: false };

  const result = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => {
    if (!matchesQueuedDependencySnapshot(latest, order, { allowClosed: archivedPhase })
      || (leaseToken ? latest.dequeueLease?.token !== leaseToken : latest.dequeueLease?.expiresAt > nowMs)) {
      return { abort: true };
    }
    let retirement = {};
    let cancelledWake = null;
    if (retiring) {
      const binding = archivedPhase && boundWorkOrderPr(latest);
      const superseded = archivedPhase && (closedPrerequisitePr || isOrderStoppedOrSuperseded(latest)
        || latest.supersededByWorkOrderId || latest.supersededAt || latest.autoArchivedReason === 'superseded'
        || latest.cancelledAt || (binding?.repo === orderRepo(latest) && hasMergedDependencyPr(latest, binding)));
      const closedReason = archivedPhase
        ? (superseded ? 'superseded' : 'archived_phase_frozen') : 'dependency_permanently_blocked';
      const hook = latest.followupHook;
      if (hook && !TERMINAL_FOLLOWUP_STATUSES.has(hook.status)) {
        cancelledWake = latest;
      }
      retirement = {
        status: superseded ? 'cancelled' : 'blocked',
        verificationStatus: superseded ? 'superseded' : 'blocked',
        verificationReworkPending: false,
        verificationAlertPending: false,
        archivedAt: latest.archivedAt || checkedAt,
        closedAt: latest.closedAt || checkedAt,
        closedReason,
        dequeueLease: null,
        dependencyState: {
          status: archivedPhase ? closedReason : status,
          blockers,
          checkedAt,
          reason: archivedPhase
            ? `Super Master phase was archived; re-dispatch intentional work in the active phase.${reason ? ` ${reason}` : ''}`
            : reason,
          ...stall,
        },
        ...(cancelledWake ? { followupHook: cancelledFollowupHook(hook, closedReason, checkedAt) } : {}),
      };
    }
    return {
      patch: { ...patch, ...(waitingOn === 'host' ? { dequeueLease: null } : {}), ...retirement, updatedAt: checkedAt },
      result: { cancelledWake },
    };
  });
  if (result.result?.cancelledWake) await retireReplacedWake(store, result.result.cancelledWake, { cancelled: true });
  return { workOrder: result.result ? result.workOrder : null, queueChanged: !result.result };
}

module.exports = {
  MAX_DEPENDS_ON,
  MAX_CONFLICT_PATHS,
  DEQUEUE_LEASE_MS,
  DEAD_PREREQUISITE_AGE_MS,
  normalizeConflictScope,
  normalizeConflictPaths,
  normalizeDependsOn,
  validatePrerequisiteRefs,
  detectDependencyCycle,
  pathsOverlap,
  findActiveConflicts,
  createDependencyPrReader,
  createWorkOrderDependencyContext,
  evaluateWorkOrderDependencies,
  isQueuedHostWait,
  dependencyRecoveryPatch,
  matchesQueuedDependencySnapshot,
  dependencyStallFields,
  persistQueuedDependencyEvaluation,
};
