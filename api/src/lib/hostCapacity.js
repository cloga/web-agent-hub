'use strict';

const { copilotAuthStatus } = require('./hostCopilotAuth');
const { sanitizeTransportMetrics } = require('./runtimeMetricsRing');

const HOST_ONLINE_TTL_MS = 90_000;
const HOST_LOAD_TTL_MS = 60_000;
const HOST_TELEMETRY_CLOCK_SKEW_MS = 5_000;
const HOST_LOAD_HISTORY_MAX = 5;
const HOST_RECOVERY_TTL_MS = 24 * 60 * 60 * 1000;
const EVENT_LOOP_LAG_MAX_MS = 60_000;
const RECOVERY_REASONS = new Set(['suspected_overload_crash', 'process_restarted', 'network_or_sleep']);
const UNKNOWN_LOAD = Object.freeze({
  cpuPct: 'unknown', memoryPct: 'unknown', diskFreePct: null, diskFreeGb: null,
  orphanWorktreesCount: null, freshness: 'unknown',
});

function measuredQueue(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function measuredEventLoopLag(value) {
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.min(EVENT_LOOP_LAG_MAX_MS, Math.round(value));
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
  const eventLoopLagMs = measuredEventLoopLag(raw?.eventLoopLagMs);
  return cpuPct === 'unknown' && memoryPct === 'unknown'
    && diskFreePct === null && diskFreeGb === null && orphanWorktreesCount === null && eventLoopLagMs === null ? null
    : {
      cpuPct, memoryPct, diskFreePct, diskFreeGb, orphanWorktreesCount,
      ...(eventLoopLagMs !== null ? { eventLoopLagMs } : {}),
      sampledAtMs,
    };
}

function normalizeLoadHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const byTs = new Map();
  for (const item of raw) {
    const normalized = measuredLoad(item, item?.sampledAtMs);
    if (normalized) byTs.set(normalized.sampledAtMs, normalized);
  }
  return [...byTs.values()]
    .sort((a, b) => a.sampledAtMs - b.sampledAtMs)
    .slice(-HOST_LOAD_HISTORY_MAX);
}

function normalizeRecoveryRecord(raw, nowMs) {
  if (!raw || typeof raw !== 'object') return null;
  const recoveredAtMs = Date.parse(raw.recoveredAt);
  if (!Number.isFinite(recoveredAtMs)) return null;
  if (Number.isFinite(nowMs) && (nowMs - recoveredAtMs > HOST_RECOVERY_TTL_MS || recoveredAtMs - nowMs > HOST_TELEMETRY_CLOCK_SKEW_MS)) {
    return null;
  }
  const offlineDurationMs = Number.isSafeInteger(raw.offlineDurationMs) && raw.offlineDurationMs > 0
    ? raw.offlineDurationMs
    : null;
  const reason = RECOVERY_REASONS.has(raw.reason) ? raw.reason : 'network_or_sleep';
  const lastLoadBeforeOffline = measuredLoad(raw.lastLoadBeforeOffline, raw.lastLoadBeforeOffline?.sampledAtMs);
  return {
    recoveredAt: new Date(recoveredAtMs).toISOString(),
    ...(offlineDurationMs !== null ? { offlineDurationMs } : {}),
    processRestarted: Boolean(raw.processRestarted),
    reason,
    ...(lastLoadBeforeOffline ? { lastLoadBeforeOffline } : {}),
  };
}

function classifyDisconnectReason({ processRestarted, lastLoadBeforeOffline, recentHistory = [] }) {
  const samples = [...recentHistory, ...(lastLoadBeforeOffline ? [lastLoadBeforeOffline] : [])];
  let peakCpu = -1;
  let peakMem = -1;
  let peakLag = -1;
  for (const item of samples) {
    if (typeof item?.cpuPct === 'number') peakCpu = Math.max(peakCpu, item.cpuPct);
    if (typeof item?.memoryPct === 'number') peakMem = Math.max(peakMem, item.memoryPct);
    if (typeof item?.eventLoopLagMs === 'number') peakLag = Math.max(peakLag, item.eventLoopLagMs);
  }
  if (processRestarted) {
    return (peakMem >= 90 || peakCpu >= 90 || peakLag >= 1_000)
      ? 'suspected_overload_crash'
      : 'process_restarted';
  }
  return 'network_or_sleep';
}

function normalizeHostHeartbeatTelemetry(body, receivedAtMs) {
  const { ageMs, freshness } = body.loadSummary || {};
  const transportMetrics = Object.hasOwn(body, 'transportMetrics') ? sanitizeTransportMetrics(body.transportMetrics) : null;
  return {
    machineGroupId: opaqueMachineGroupId(body.machineGroupId),
    loadSummary: freshness === 'fresh' && Number.isSafeInteger(ageMs) && ageMs >= 0 && ageMs <= HOST_LOAD_TTL_MS
      ? measuredLoad(body.loadSummary, receivedAtMs - ageMs) : null,
    ...(transportMetrics ? { transportMetrics } : {}),
  };
}

function normalizeStoredHostTelemetry(host) {
  const transportMetrics = Object.hasOwn(host, 'transportMetrics') ? sanitizeTransportMetrics(host.transportMetrics) : null;
  return {
    ...(Object.hasOwn(host, 'machineGroupId') ? { machineGroupId: opaqueMachineGroupId(host.machineGroupId) } : {}),
    ...(Object.hasOwn(host, 'loadSummary') ? { loadSummary: measuredLoad(host.loadSummary, host.loadSummary?.sampledAtMs) } : {}),
    ...(transportMetrics ? { transportMetrics } : {}),
  };
}

function mergeStoredHostTelemetry(existing = {}, incoming = {}, nowMs = Date.now()) {
  const base = {
    ...normalizeStoredHostTelemetry(existing),
    ...normalizeStoredHostTelemetry(incoming),
  };
  const existingHistory = normalizeLoadHistory([
    ...(Array.isArray(existing.loadHistory) ? existing.loadHistory : []),
    ...(existing.loadSummary ? [existing.loadSummary] : []),
  ]);
  const incomingLoad = Object.hasOwn(incoming, 'loadSummary')
    ? measuredLoad(incoming.loadSummary, incoming.loadSummary?.sampledAtMs)
    : null;
  const loadHistory = normalizeLoadHistory([
    ...existingHistory,
    ...(incomingLoad ? [incomingLoad] : []),
  ]);

  let lastRecovery = normalizeRecoveryRecord(existing.lastRecovery, nowMs);
  const prevSeenMs = Date.parse(existing.lastSeenAt);
  if (Number.isFinite(prevSeenMs) && (nowMs - prevSeenMs) > HOST_ONLINE_TTL_MS) {
    const prevStarted = typeof existing.startedAt === 'string' && existing.startedAt.trim() ? existing.startedAt.trim() : null;
    const nextStarted = typeof incoming.startedAt === 'string' && incoming.startedAt.trim() ? incoming.startedAt.trim() : prevStarted;
    const processRestarted = Boolean(prevStarted && nextStarted && prevStarted !== nextStarted);
    const lastLoadBeforeOffline = existingHistory[existingHistory.length - 1]
      || measuredLoad(existing.loadSummary, existing.loadSummary?.sampledAtMs)
      || null;
    lastRecovery = {
      recoveredAt: new Date(nowMs).toISOString(),
      offlineDurationMs: Math.max(1, Math.round(nowMs - prevSeenMs)),
      processRestarted,
      reason: classifyDisconnectReason({
        processRestarted,
        lastLoadBeforeOffline,
        recentHistory: existingHistory,
      }),
      ...(lastLoadBeforeOffline ? { lastLoadBeforeOffline } : {}),
    };
  }

  return {
    ...base,
    ...(loadHistory.length ? { loadHistory } : {}),
    ...(lastRecovery ? { lastRecovery } : {}),
  };
}

function fleetHeartbeatEvidence(host, previous) {
  return {
    drainingSessionIds: Array.isArray(host.drainingSessionIds) ? host.drainingSessionIds : [],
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

function projectHostLoadDiagnostics(heartbeat, nowMs) {
  const lastSeenAtMs = Date.parse(heartbeat?.lastSeenAt);
  const heartbeatAgeMs = nowMs - lastSeenAtMs;
  const freshHeartbeat = heartbeatAgeMs >= -HOST_TELEMETRY_CLOCK_SKEW_MS && heartbeatAgeMs <= HOST_ONLINE_TTL_MS;
  let lastKnownLoad = null;
  if (!freshHeartbeat) {
    const history = normalizeLoadHistory([
      ...(Array.isArray(heartbeat?.loadHistory) ? heartbeat.loadHistory : []),
      ...(heartbeat?.loadSummary ? [heartbeat.loadSummary] : []),
    ]).filter((item) => item.sampledAtMs <= nowMs + HOST_TELEMETRY_CLOCK_SKEW_MS);
    const latest = history[history.length - 1] || null;
    if (latest) {
      lastKnownLoad = {
        ...latest,
        ageMs: Math.max(0, Math.round(nowMs - latest.sampledAtMs)),
      };
    }
  }
  const lastRecovery = normalizeRecoveryRecord(heartbeat?.lastRecovery, nowMs);
  return {
    ...(lastKnownLoad ? { lastKnownLoad } : {}),
    ...(lastRecovery ? { lastRecovery } : {}),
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
  const sessionsDraining = Array.isArray(host.drainingSessionIds)
    && host.drainingSessionIds.slice(0, 200).some((id) => typeof id === 'string' && /^[\w.-]{1,64}$/.test(id));
  // A legacy drain without an inventory cannot establish that a successor is accepting work.
  const draining = sessionsDraining && !Array.isArray(host.activeTurnIds) ? true : host.draining;
  const activeTurnsCount = host.activeTurnsCount === null
    ? null
    : count(host.activeTurnsCount, reportsBusy || sessionsDraining || draining === true ? null : 0);
  const busy = draining === true || sessionsDraining || (activeTurnsCount === null ? Boolean(reportsBusy) : activeTurnsCount > 0);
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

function isHostMemoryPressured(host, nowMs = Date.now()) {
  if (!host || typeof host !== 'object') return false;
  if (host.resourcePressure === 'memory_high' || host.resourcePressure === 'critical') return true;
  const load = host.loadSummary?.freshness === 'fresh'
    ? host.loadSummary
    : (host.lastSeenAt ? projectHostTelemetry(host, nowMs).loadSummary : host.loadSummary);
  return typeof load?.memoryPct === 'number' && load.memoryPct >= 90;
}

function compareHostCapacity(a, b) {
  const memDiff = Number(isHostMemoryPressured(a)) - Number(isHostMemoryPressured(b));
  if (memDiff !== 0) return memDiff;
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
    const machine = machines.get(groupKey) || { demand: 0, cpu: null, memory: null, unknownQueues: 0, reportedPressure: false };
    const { activeTurnsCount, busy } = normalizeHostCapacity(host);
    const queue = measuredQueue(telemetry.queuedTurnsCount);
    const demand = (activeTurnsCount || Number(busy)) + (queue ?? 1);
    const load = telemetry.loadSummary;
    // Work belongs to individual nodes; CPU and memory samples describe the same machine.
    machine.demand += demand;
    machine.unknownQueues += Number(queue === null);
    if (typeof load.cpuPct === 'number') machine.cpu = Math.max(machine.cpu ?? 0, load.cpuPct);
    if (typeof load.memoryPct === 'number') machine.memory = Math.max(machine.memory ?? 0, load.memoryPct);
    if (['memory_high', 'disk_low', 'critical'].includes(host.resourcePressure)) machine.reportedPressure = true;
    machines.set(groupKey, machine);
    nodes.set(host, { machine, demand, queue, load });
  }
  const pressure = ({ cpu, memory }) => Math.max(cpu ?? 50, memory ?? 50);
  const missingMetrics = ({ cpu, memory }) => Number(cpu === null) + Number(memory === null);
  const saturated = ({ machine, load }) => machine.reportedPressure
    || resourcePressure({ ...load, memoryPct: machine.memory }) !== 'none';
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
  HOST_ONLINE_TTL_MS, HOST_TELEMETRY_CLOCK_SKEW_MS, HOST_LOAD_HISTORY_MAX, HOST_RECOVERY_TTL_MS,
  isHostOnline, normalizeHostCapacity, compareHostCapacity, isHostMemoryPressured, isHostExecutionHealthy,
  normalizeHostHeartbeatTelemetry, normalizeStoredHostTelemetry, mergeStoredHostTelemetry,
  classifyDisconnectReason, fleetHeartbeatEvidence, projectHostTelemetry, projectHostLoadDiagnostics,
  normalizeLoadHistory, createHostLoadComparator, hasRepoWriteToolchains, opaqueMachineGroupId,
};
