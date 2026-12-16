'use strict';

const HOST_ONLINE_TTL_MS = 90_000;

function isHostOnline(host, nowMs = Date.now()) {
  if (!host?.lastSeenAt) return false;
  const ts = Date.parse(host.lastSeenAt);
  return Number.isFinite(ts) && (nowMs - ts) < HOST_ONLINE_TTL_MS;
}

function normalizeHostCapacity(host = {}, { legacyBusy = false } = {}) {
  const count = (value, fallback = 0) => (
    value !== null && value !== '' && Number.isFinite(Number(value))
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(Number(value))))
      : fallback
  );
  const treeBusy = Array.isArray(host.workspaceTree) && host.workspaceTree.some((workspace) => (
    Array.isArray(workspace?.sessions) && workspace.sessions.some((session) => session?.busy)
  ));
  const reportsBusy = host.busy || host.status === 'busy' || legacyBusy || treeBusy;
  const draining = Array.isArray(host.drainingSessionIds)
    ? host.drainingSessionIds.slice(0, 200).some((id) => typeof id === 'string' && /^[\w.-]{1,64}$/.test(id))
    : host.draining;
  const activeTurnsCount = host.activeTurnsCount === null
    ? null
    : count(host.activeTurnsCount, reportsBusy || draining === true ? null : 0);
  const busy = draining === true || (activeTurnsCount === null ? Boolean(reportsBusy) : activeTurnsCount > 0);
  return {
    activeTurnsCount,
    ...(typeof draining === 'boolean' ? { draining } : {}),
    ...(host.queuedTurnsCount !== undefined ? { queuedTurnsCount: count(host.queuedTurnsCount) } : {}),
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
  return (left.activeTurnsCount ?? Number(left.busy)) - (right.activeTurnsCount ?? Number(right.busy));
}

module.exports = { HOST_ONLINE_TTL_MS, isHostOnline, normalizeHostCapacity, compareHostCapacity, isHostExecutionHealthy };
