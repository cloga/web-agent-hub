'use strict';

function normalizeHostCapacity(host = {}, { legacyBusy = false } = {}) {
  const count = (value, fallback = 0) => (
    value !== null && value !== '' && Number.isFinite(Number(value))
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(Number(value))))
      : fallback
  );
  const treeBusy = Array.isArray(host.workspaceTree) && host.workspaceTree.some((workspace) => (
    Array.isArray(workspace?.sessions) && workspace.sessions.some((session) => session?.busy)
  ));
  const activeTurnsCount = count(host.activeTurnsCount,
    host.busy || host.status === 'busy' || legacyBusy || treeBusy ? 1 : 0);
  const rawMax = Number(host.maxRecommendedConcurrency ?? host.maxConcurrency ?? NaN);
  const maxRecommendedConcurrency = Number.isFinite(rawMax)
    ? Math.max(1, Math.min(32, Math.floor(rawMax)))
    : 4;
  const draining = Array.isArray(host.drainingSessionIds)
    ? host.drainingSessionIds.slice(0, 200).some((id) => typeof id === 'string' && /^[\w.-]{1,64}$/.test(id))
    : host.draining;
  const busy = activeTurnsCount > 0 || draining === true;
  return {
    activeTurnsCount,
    ...(typeof draining === 'boolean' ? { draining } : {}),
    ...(host.queuedTurnsCount !== undefined ? { queuedTurnsCount: count(host.queuedTurnsCount) } : {}),
    maxRecommendedConcurrency,
    loadState: !busy ? 'idle'
      : activeTurnsCount < maxRecommendedConcurrency ? 'available' : 'saturated',
    busy,
  };
}

function isHostExecutionHealthy(host = {}, { requireSdk = false } = {}) {
  return host.health !== 'unhealthy' && host.health !== 'failed'
    && (!requireSdk || (host.sdkAvailable !== false && host.capabilities?.sdkAvailable !== false
    && host.controlPlane?.sdkAvailable !== false
    && !['missing', 'unavailable', 'not-installed'].includes(host.controlPlane?.sdkStatus)));
}

function compareHostCapacity(a, b) {
  const left = normalizeHostCapacity(a);
  const right = normalizeHostCapacity(b);
  const rank = { idle: 0, available: 1, saturated: 2 };
  return rank[left.loadState] - rank[right.loadState]
    || left.activeTurnsCount / left.maxRecommendedConcurrency
      - right.activeTurnsCount / right.maxRecommendedConcurrency;
}

module.exports = { normalizeHostCapacity, compareHostCapacity, isHostExecutionHealthy };
