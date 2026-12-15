'use strict';

const { normalizeRepo } = require('./githubAuth');

const MAX_DEPENDS_ON = 16;
const MAX_CONFLICT_PATHS = 20;
const MAX_CONFLICT_SCOPE_LEN = 120;
const DEQUEUE_LEASE_MS = 60 * 1000;
const VALID_DEPENDENCY_KINDS = new Set(['verified', 'terminal', 'pr_merged']);

const PERMANENTLY_FAILED_ORDER_STATUSES = new Set([
  'stopped', 'cancelled', 'superseded', 'failed', 'blocked', 'timed_out', 'offline', 'error',
]);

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

function validatePrerequisiteRefs(dependsOn, existingOrdersMap, { boundRepo = '' } = {}) {
  const normBoundRepo = normalizeRepo(boundRepo);
  for (const dep of dependsOn || []) {
    if (dep.kind === 'pr_merged') continue;
    const target = existingOrdersMap.get(dep.workOrderId);
    if (!target) {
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

function findActiveConflicts(workOrder, allOrders) {
  const scope = workOrder.conflictScope || '';
  const paths = Array.isArray(workOrder.conflictPaths) ? workOrder.conflictPaths : [];
  if (!scope && paths.length === 0) return [];
  const repo = normalizeRepo(workOrder.configSnapshot?.projectRepo?.repo || workOrder.projectRepo?.repo || '');
  const conflicts = [];
  for (const other of allOrders || []) {
    if (!other || other.workOrderId === workOrder.workOrderId) continue;
    if (other.stoppedAt || !['running', 'retrying'].includes(other.status)) continue;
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

async function evaluateWorkOrderDependencies(workOrder, {
  roomOrders = [],
  prReader = null,
} = {}) {
  const orderMap = new Map();
  for (const o of roomOrders || []) {
    if (o?.workOrderId) orderMap.set(o.workOrderId, o);
  }
  const dependsOn = Array.isArray(workOrder?.dependsOn) ? workOrder.dependsOn : [];
  const waiting = [];
  const permanent = [];

  for (const dep of dependsOn) {
    if (dep.kind === 'pr_merged') {
      const mergedLocally = (roomOrders || []).some((o) =>
        o?.mergeState?.status === 'merged'
        && Number(o.mergeState.prNumber || o.acceptedDelivery?.prNumber || 0) === dep.prNumber
        && normalizeRepo(o.configSnapshot?.projectRepo?.repo || o.projectRepo?.repo || '') === dep.repo);
      if (mergedLocally) continue;
      if (typeof prReader === 'function') {
        try {
          const pr = await prReader(dep.repo, dep.prNumber);
          if (pr?.merged === true) continue;
          if (pr?.state === 'closed' && pr?.merged === false) {
            permanent.push({
              ...dep,
              reason: `PR ${dep.repo}#${dep.prNumber} was closed without merging.`,
            });
            continue;
          }
          waiting.push({
            ...dep,
            reason: pr?.unavailable
              ? `Waiting for GitHub PR ${dep.repo}#${dep.prNumber} status (temporarily unavailable).`
              : `Waiting for PR ${dep.repo}#${dep.prNumber} to merge.`,
          });
        } catch {
          waiting.push({ ...dep, reason: `Waiting for GitHub PR ${dep.repo}#${dep.prNumber} status.` });
        }
      } else {
        waiting.push({ ...dep, reason: `Waiting for PR ${dep.repo}#${dep.prNumber} to merge.` });
      }
      continue;
    }

    const prereq = orderMap.get(dep.workOrderId);
    if (!prereq) {
      permanent.push({
        ...dep,
        reason: `Prerequisite work order ${dep.workOrderId} no longer exists.`,
      });
      continue;
    }

    const isReadonlySettled = (prereq.taskType || prereq.configSnapshot?.taskType) === 'review'
      && prereq.configSnapshot?.executionMode === 'readonly'
      && prereq.status === 'completed'
      && prereq.verificationStatus === '';

    if (dep.kind === 'terminal') {
      if (prereq.status === 'completed' || prereq.verificationStatus === 'verified') continue;
      if (prereq.stoppedAt || prereq.supersededBy
        || (PERMANENTLY_FAILED_ORDER_STATUSES.has(prereq.status) && prereq.status !== 'queued_blocked')) {
        permanent.push({
          ...dep,
          reason: `Prerequisite ${dep.workOrderId} ended in terminal failure/stop (${prereq.stoppedAt ? 'stopped' : prereq.status}).`,
        });
        continue;
      }
      if (prereq.status === 'queued_blocked' && prereq.dependencyState?.status === 'permanently_blocked') {
        permanent.push({
          ...dep,
          reason: `Prerequisite ${dep.workOrderId} is permanently blocked.`,
        });
        continue;
      }
      waiting.push({ ...dep, reason: `Waiting for ${dep.workOrderId} to finish (${prereq.status}).` });
      continue;
    }

    // kind === 'verified'
    if (prereq.verificationStatus === 'verified' || isReadonlySettled) continue;
    if (prereq.stoppedAt || prereq.supersededBy
      || prereq.verificationStatus === 'stopped'
      || prereq.verificationStatus === 'escalated'
      || (PERMANENTLY_FAILED_ORDER_STATUSES.has(prereq.status) && prereq.status !== 'queued_blocked')) {
      permanent.push({
        ...dep,
        reason: `Prerequisite ${dep.workOrderId} cannot reach verified (${prereq.stoppedAt ? 'stopped' : (prereq.verificationStatus || prereq.status)}).`,
      });
      continue;
    }
    if (prereq.status === 'queued_blocked' && prereq.dependencyState?.status === 'permanently_blocked') {
      permanent.push({
        ...dep,
        reason: `Prerequisite ${dep.workOrderId} is permanently blocked.`,
      });
      continue;
    }
    waiting.push({
      ...dep,
      reason: `Waiting for ${dep.workOrderId} to be verified (${prereq.verificationStatus || prereq.status}).`,
    });
  }

  if (permanent.length > 0) {
    return {
      state: 'permanently_blocked',
      reason: permanent.map((item) => item.reason).join(' '),
      blockers: permanent,
    };
  }

  const conflicts = findActiveConflicts(workOrder, roomOrders);
  if (conflicts.length > 0) {
    for (const c of conflicts) {
      waiting.push({
        ...c,
        reason: c.kind === 'conflict_scope'
          ? `Waiting for active conflicting work order ${c.workOrderId} (scope: ${c.scope}).`
          : `Waiting for active conflicting work order ${c.workOrderId} (overlapping paths).`,
      });
    }
  }

  if (waiting.length > 0) {
    return {
      state: 'waiting',
      reason: waiting.map((item) => item.reason).join(' '),
      blockers: waiting,
    };
  }

  return { state: 'ready', reason: '', blockers: [] };
}

module.exports = {
  MAX_DEPENDS_ON,
  MAX_CONFLICT_PATHS,
  DEQUEUE_LEASE_MS,
  normalizeConflictScope,
  normalizeConflictPaths,
  normalizeDependsOn,
  validatePrerequisiteRefs,
  detectDependencyCycle,
  pathsOverlap,
  findActiveConflicts,
  evaluateWorkOrderDependencies,
};
