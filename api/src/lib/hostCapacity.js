'use strict';

const { copilotAuthStatus } = require('./hostCopilotAuth');

const HOST_ONLINE_TTL_MS = 90_000;
const HOST_LOAD_TTL_MS = 60_000;
const HOST_TELEMETRY_CLOCK_SKEW_MS = 5_000;
const UNKNOWN_LOAD = Object.freeze({
  cpuPct: 'unknown', memoryPct: 'unknown', diskFreePct: null, diskFreeGb: null,
  orphanWorktreesCount: null, freshness: 'unknown',
});

function measuredQueue(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function opaqueMachineGroupId(value) {
  return typeof value === 'string' && value.length === 35 && /^mg_[0-9a-f]{32}$/.test(value) ? value : null;
}

function measuredLoad(raw, sampledAtMs) {
  if (!Number.isSafeInteger(sampledAtMs) || sampledAtMs <= 0) return null;
  const bucket = (value) => Number.isInteger(value) && value >= 0 && value <= 100 && value % 10 === 0
    ? value : 'unknown';
  const cpuPct = bucket(raw?.cpuPct);
  const memoryPct = bucket(raw?.memoryPct);
  const nonnegative = (value) => Number.isFinite(value) && value >= 0 ? value : null;
  const percent = nonnegative(raw?.diskFreePct);
  const diskFreePct = percent <= 100 ? percent : null;
  const diskFreeGb = nonnegative(raw?.diskFreeGb);
  const orphanWorktreesCount = measuredQueue(raw?.orphanWorktreesCount);
  return cpuPct === 'unknown' && memoryPct === 'unknown'
    && diskFreePct === null && diskFreeGb === null && orphanWorktreesCount === null ? null
    : { cpuPct, memoryPct, diskFreePct, diskFreeGb, orphanWorktreesCount, sampledAtMs };
}

function workspaceBaseDrift(git) {
  const behindBase = measuredQueue(git?.behindBase);
  if (behindBase === null) return null;
  const { baseBranch, baseDriftCheckedAt } = git;
  const checkedAt = typeof baseDriftCheckedAt === 'string' ? Date.parse(baseDriftCheckedAt) : NaN;
  return {
    behindBase,
    ...(typeof baseBranch === 'string' && /^[A-Za-z0-9._/-]{1,120}$/.test(baseBranch) ? { baseBranch } : {}),
    ...(Number.isFinite(checkedAt) && new Date(checkedAt).toISOString() === baseDriftCheckedAt ? { baseDriftCheckedAt } : {}),
  };
}

function collectWorkspaceBaseDrift(tree) {
  if (!Array.isArray(tree)) return null;
  // Keep the sanitizer's row order so a duplicated workspace ID cannot borrow another row's sample.
  const entries = tree.slice(0, 20).flatMap((ws) => {
    if (!ws || typeof ws !== 'object') return [];
    const workspaceId = String(ws.workspaceId || '').trim().slice(0, 80);
    return workspaceId ? [{ workspaceId, drift: workspaceBaseDrift(ws.git) }] : [];
  });
  return entries.some(({ drift }) => drift) ? entries : null;
}

function normalizeHostHeartbeatTelemetry(body, receivedAtMs) {
  const { ageMs, freshness } = body.loadSummary || {};
  const workspaceBaseDriftSamples = collectWorkspaceBaseDrift(body.workspaceTree);
  return {
    machineGroupId: opaqueMachineGroupId(body.machineGroupId),
    loadSummary: freshness === 'fresh' && Number.isSafeInteger(ageMs) && ageMs >= 0 && ageMs <= HOST_LOAD_TTL_MS
      ? measuredLoad(body.loadSummary, receivedAtMs - ageMs) : null,
    ...(workspaceBaseDriftSamples ? { workspaceBaseDriftSamples } : {}),
  };
}

function normalizeStoredHostTelemetry(host) {
  return {
    ...(Object.hasOwn(host, 'machineGroupId') ? { machineGroupId: opaqueMachineGroupId(host.machineGroupId) } : {}),
    ...(Object.hasOwn(host, 'loadSummary') ? { loadSummary: measuredLoad(host.loadSummary, host.loadSummary?.sampledAtMs) } : {}),
    ...(Array.isArray(host.workspaceTree) && Array.isArray(host.workspaceBaseDriftSamples)
      ? { workspaceBaseDriftSamples: host.workspaceBaseDriftSamples.slice(0, 20) } : {}),
  };
}

function fleetHeartbeatEvidence(host, previous) {
  return {
    // A partial write can preserve a veto, but cannot refresh earlier proof of idle.
    activeTurnsReported: host.activeTurnsReported === true && measuredQueue(host.activeTurnsCount) !== null,
    fleetUpdateVeto: typeof host.fleetUpdateVeto === 'boolean' ? host.fleetUpdateVeto : previous.fleetUpdateVeto === true,
  };
}

function resourcePressure({ memoryPct, diskFreePct, diskFreeGb }) {
  const memoryHigh = typeof memoryPct === 'number' && memoryPct >= 90;
  const diskLow = (typeof diskFreePct === 'number' && diskFreePct <= 5)
    || (typeof diskFreeGb === 'number' && diskFreeGb < 2);
  return memoryHigh ? (diskLow ? 'critical' : 'memory_high') : (diskLow ? 'disk_low' : 'none');
}

function projectHostTelemetry(heartbeat, nowMs) {
  const lastSeenAtMs = Date.parse(heartbeat?.lastSeenAt);
  const heartbeatAgeMs = nowMs - lastSeenAtMs;
  const freshHeartbeat = heartbeatAgeMs >= -HOST_TELEMETRY_CLOCK_SKEW_MS && heartbeatAgeMs <= HOST_ONLINE_TTL_MS;
  const machineGroupId = opaqueMachineGroupId(heartbeat?.machineGroupId);
  const measured = freshHeartbeat && measuredLoad(heartbeat.loadSummary, heartbeat.loadSummary?.sampledAtMs);
  // Never make a sample younger than it was when the writer stored the heartbeat.
  const sampleAgeMs = measured ? Math.max(nowMs, lastSeenAtMs) - measured.sampledAtMs : Infinity;
  let loadSummary = UNKNOWN_LOAD;
  if (sampleAgeMs >= 0 && sampleAgeMs <= HOST_LOAD_TTL_MS) {
    const { sampledAtMs, ...metrics } = measured;
    loadSummary = { ...metrics, freshness: 'fresh' };
  }
  return {
    queuedTurnsCount: freshHeartbeat ? measuredQueue(heartbeat.queuedTurnsCount) : null,
    ...(machineGroupId ? { machineGroupId } : {}),
    loadSummary,
    resourcePressure: resourcePressure(loadSummary),
  };
}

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
    ...(host.queuedTurnsCount !== undefined ? { queuedTurnsCount: measuredQueue(host.queuedTurnsCount) } : {}),
    busy,
  };
}

function isHostExecutionHealthy(host = {}, { requireSdk = false } = {}) {
  return host.health !== 'unhealthy' && host.health !== 'failed'
    && copilotAuthStatus(host) !== 'signed_out'
    && (!requireSdk || (host.sdkAvailable !== false && host.capabilities?.sdkAvailable !== false
    && host.controlPlane?.sdkAvailable !== false
    && !['missing', 'unavailable', 'not-installed'].includes(host.controlPlane?.sdkStatus)));
}

function compareHostCapacity(a, b) {
  const left = normalizeHostCapacity(a);
  const right = normalizeHostCapacity(b);
  return (left.activeTurnsCount ?? Number(left.busy)) - (right.activeTurnsCount ?? Number(right.busy));
}

function hasRepoWriteToolchains(host, { requireVerified = false } = {}) {
  const tools = host.controlPlane?.toolchains;
  // Old heartbeats can omit these probes; explicit probe failures still fail closed.
  return [tools?.node, tools?.git].every((tool) => (tool === undefined && !requireVerified)
    || (typeof tool === 'string' && /^\d{1,3}\.\d{1,3}$/.test(tool)));
}

function createHostLoadComparator(hosts, nowMs = Date.now()) {
  const machines = new Map();
  const nodes = new Map();
  for (const host of hosts) {
    const telemetry = host.loadSummary?.freshness === 'fresh' ? host : projectHostTelemetry(host, nowMs);
    const groupKey = opaqueMachineGroupId(telemetry.machineGroupId) || host;
    const machine = machines.get(groupKey) || { demand: 0, cpu: null, memory: null, unknownQueues: 0 };
    const { activeTurnsCount, busy } = normalizeHostCapacity(host);
    const queue = measuredQueue(telemetry.queuedTurnsCount);
    const demand = (activeTurnsCount || Number(busy)) + (queue ?? 1);
    const load = telemetry.loadSummary;
    // Work belongs to individual nodes; CPU and memory samples describe the same machine.
    machine.demand += demand;
    machine.unknownQueues += Number(queue === null);
    if (typeof load.cpuPct === 'number') machine.cpu = Math.max(machine.cpu ?? 0, load.cpuPct);
    if (typeof load.memoryPct === 'number') machine.memory = Math.max(machine.memory ?? 0, load.memoryPct);
    machines.set(groupKey, machine);
    nodes.set(host, { machine, demand, queue, load });
  }
  const pressure = ({ cpu, memory }) => Math.max(cpu ?? 50, memory ?? 50);
  const missingMetrics = ({ cpu, memory }) => Number(cpu === null) + Number(memory === null);
  const saturated = ({ machine, load }) => resourcePressure({ ...load, memoryPct: machine.memory }) !== 'none';
  return (a, b, comparePriority) => {
    const left = nodes.get(a);
    const right = nodes.get(b);
    const leftPressure = pressure(left.machine);
    const rightPressure = pressure(right.machine);
    return Number(saturated(left)) - Number(saturated(right))
      || (comparePriority?.() ?? 0)
      || Number(leftPressure >= 90) - Number(rightPressure >= 90)
      || left.machine.demand - right.machine.demand
      || leftPressure - rightPressure
      || missingMetrics(left.machine) - missingMetrics(right.machine)
      || left.machine.unknownQueues - right.machine.unknownQueues
      || left.demand - right.demand
      || Number(left.queue === null) - Number(right.queue === null)
      || compareHostCapacity(a, b);
  };
}

module.exports = {
  HOST_ONLINE_TTL_MS, HOST_TELEMETRY_CLOCK_SKEW_MS, isHostOnline, normalizeHostCapacity, compareHostCapacity, isHostExecutionHealthy,
  normalizeHostHeartbeatTelemetry, normalizeStoredHostTelemetry, fleetHeartbeatEvidence, projectHostTelemetry, createHostLoadComparator,
  workspaceBaseDrift,
  hasRepoWriteToolchains, opaqueMachineGroupId,
};
