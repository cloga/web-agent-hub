'use strict';

const { normalizeRepo } = require('./githubAuth');
const {
  HOST_ONLINE_TTL_MS, hasRepoWriteToolchains, isHostExecutionHealthy, isHostOnline,
  normalizeHostCapacity, opaqueMachineGroupId, projectHostTelemetry, workspaceBaseDrift,
} = require('./hostCapacity');
const { sanitizeId } = require('./protocol');
const { COPILOT_SIGNED_OUT, copilotAuthStatus } = require('./hostCopilotAuth');

const CORDON = 'node.hub/cordoned';
const MEMORY = 'node.hub/memory-pressure';
const OFFLINE = 'node.hub/offline';
const UNHEALTHY = 'node.hub/execution-unhealthy';
const GITHUB_AUTH = 'auth.hub/github-degraded';
const PLAYWRIGHT = 'node.hub/playwright-required';
const AZ = 'node.hub/az-required';
const NO_SCHEDULE = 'NoSchedule';
const PREFER_NO_SCHEDULE = 'PreferNoSchedule';
const DEFAULT_MAX_BASE_DRIFT_COMMITS = 20;

const iso = (ms) => Number.isFinite(ms) ? new Date(ms).toISOString() : null;
const measured = (pct) => Number.isFinite(pct) && pct >= 0 && pct <= 100;

function online(host, nowMs) {
  return host.online !== false && host.status !== 'offline'
    && (host.lastSeenAt != null ? isHostOnline(host, nowMs) : host.online === true);
}

function freshLoad(host, nowMs) {
  if (!online(host, nowMs)) return null;
  const raw = host.loadSummary;
  const load = raw?.freshness === 'fresh' && raw.sampledAtMs === undefined
    ? raw : projectHostTelemetry(host, nowMs).loadSummary;
  return load.freshness === 'fresh' ? {
    cpuPct: measured(load.cpuPct) ? load.cpuPct : null,
    memoryPct: measured(load.memoryPct) ? load.memoryPct : null,
    memoryAt: raw.sampledAtMs ?? (Date.parse(host.lastSeenAt) || 0),
  } : null;
}

function collectMachineLoads(hosts, nowMs) {
  const groups = new Map();
  const key = (host) => opaqueMachineGroupId(host.machineGroupId) || host;
  for (const host of hosts) {
    const load = freshLoad(host, nowMs);
    if (!load) continue;
    const id = key(host);
    const existing = groups.get(id);
    if (!existing) {
      groups.set(id, load);
      continue;
    }
    if (load.cpuPct !== null && (existing.cpuPct === null || load.cpuPct > existing.cpuPct)) {
      existing.cpuPct = load.cpuPct;
    }
    if (load.memoryPct !== null && (existing.memoryPct === null || load.memoryPct > existing.memoryPct
      || (load.memoryPct === existing.memoryPct && load.memoryAt > existing.memoryAt))) {
      existing.memoryPct = load.memoryPct;
      existing.memoryAt = load.memoryAt;
    }
  }
  return new Map(hosts.map((host) => [host, groups.get(key(host)) || null]));
}

function condition(type, value, reason, message, at) {
  return { type, status: value === null ? 'Unknown' : value ? 'True' : 'False',
    reason, message, lastTransitionTime: iso(at) };
}

function workspaceBaseDriftCondition(host) {
  let worst = null;
  for (const workspace of Array.isArray(host.workspaceTree) ? host.workspaceTree : []) {
    const sample = workspaceBaseDrift(workspace?.git);
    if (sample && (!worst || sample.behindBase > worst.behindBase)) worst = sample;
  }
  if (!worst) return [];
  const drifted = worst.behindBase > DEFAULT_MAX_BASE_DRIFT_COMMITS;
  return [condition('WorkspaceBaseDrift', drifted, drifted ? 'WorkspaceBaseDriftExceeded' : 'WorkspaceBaseDriftWithinLimit',
    `A reported workspace is ${worst.behindBase} commits behind its local base (default limit: ${DEFAULT_MAX_BASE_DRIFT_COMMITS}).`,
    Date.parse(worst.baseDriftCheckedAt))];
}

function playwrightReadiness(host) {
  const tools = host.controlPlane?.toolchains;
  const probe = host.controlPlane?.probes?.playwrightBrowser;
  if (probe?.ok === false || tools?.playwright === false) return false;
  return probe?.ok === true || tools?.playwright === true || /^\d{1,3}\.\d{1,3}$/.test(tools?.playwright)
    ? true : null;
}

function requiredToolchainTaints(host, requiredToolchains = []) {
  const taints = [];
  if (requiredToolchains.includes('playwright') && playwrightReadiness(host) !== true) {
    taints.push({ key: PLAYWRIGHT, effect: NO_SCHEDULE, reason: 'PlaywrightNotVerified' });
  }
  const azAvailable = host.azureAuth?.cliAvailable ?? /^\d{1,3}\.\d{1,3}$/.test(host.controlPlane?.toolchains?.az);
  if (requiredToolchains.includes('az') && !azAvailable) {
    taints.push({ key: AZ, effect: NO_SCHEDULE, reason: 'AzureCliNotVerified' });
  }
  return taints;
}

function deriveNodeConditions(host, nowMs = Date.now(), load = freshLoad(host, nowMs)) {
  const seenAt = Date.parse(host.lastSeenAt);
  const isOnline = online(host, nowMs);
  const { probes, toolchains } = host.controlPlane || {};
  const copilotAuth = copilotAuthStatus(host);
  const signedOut = copilotAuth === 'signed_out';
  const healthy = isHostExecutionHealthy(host, { requireSdk: host.adapterType === 'copilot-cli' })
    && !['failed', 'unhealthy'].includes(host.status) && probes?.spawnPipe?.ok !== false;
  const ready = !isOnline
    ? condition('Ready', false, 'HostOffline', 'No current online heartbeat.',
      host.status !== 'offline' && host.online !== false && seenAt + HOST_ONLINE_TTL_MS <= nowMs
        ? seenAt + HOST_ONLINE_TTL_MS : seenAt)
    : healthy
      ? condition('Ready', true, 'HeartbeatCurrent', 'Heartbeat is current and execution is not degraded.', seenAt)
      : signedOut
        ? condition('Ready', false, 'CopilotSignedOut', 'Copilot CLI is not signed in.',
          firstTimestamp(host.copilotAuthFailedAt, host.lastSeenAt))
        : condition('Ready', false, 'ExecutionUnhealthy', 'The runtime reports an execution failure.', seenAt);

  const memoryPressure = measured(load?.memoryPct) ? load.memoryPct >= 90 : null;
  const githubProbe = probes?.githubApi;
  const profiles = Array.isArray(host.githubAuth?.profiles) ? host.githubAuth.profiles : [];
  const githubFailed = githubProbe?.ok === false
    || Object.values(githubProbe?.profiles || {}).some((profile) => profile?.ok === false)
    || host.githubAuth?.cliAvailable === false || host.githubAuth?.probeTimedOut === true
    || profiles.some((profile) => ['auth_required', 'error'].includes(profile?.status))
    || toolchains?.gh === 'unauth' || toolchains?.gh === null;
  const authDegraded = !isOnline ? null : signedOut || githubFailed ? true
    : githubProbe?.ok === true || profiles.some((profile) => profile?.status === 'authenticated')
      || /^auth:/.test(toolchains?.gh || '') || copilotAuth === 'authenticated' ? false : null;
  const toolingLimited = !isOnline ? null
    : !hasRepoWriteToolchains(host) || playwrightReadiness(host) === false ? true
      : hasRepoWriteToolchains(host, { requireVerified: true }) ? false : null;
  const cordoned = host.cordoned === true;

  return [
    ready,
    condition('MemoryPressure', memoryPressure, memoryPressure === null ? 'MemoryUnobserved'
      : memoryPressure ? 'MemoryThresholdReached' : 'MemoryBelowThreshold',
    memoryPressure === null ? 'No fresh memory sample.'
      : memoryPressure ? 'Fresh memory utilization is at least 90%.' : 'Fresh memory utilization is below 90%.',
    memoryPressure === null ? null : load.memoryAt || null),
    signedOut && isOnline ? condition('AuthDegraded', true, 'CopilotSignedOut', 'Copilot CLI is not signed in.',
      firstTimestamp(host.copilotAuthFailedAt, host.lastSeenAt))
      : authDegraded === false && copilotAuth === 'authenticated'
        ? condition('AuthDegraded', false, 'CopilotAuthReportedReady', 'Copilot CLI authentication was verified.',
          firstTimestamp(host.copilotAuthObservedAt, host.lastSeenAt))
      : condition('AuthDegraded', authDegraded, authDegraded === null ? 'GitHubAuthUnobserved'
      : authDegraded ? 'GitHubAuthDegraded' : 'GitHubAuthReportedReady',
    authDegraded === null ? 'No current GitHub authentication result.'
      : authDegraded ? 'GitHub authentication or connectivity needs attention.' : 'GitHub authentication or connectivity was verified.',
    authDegraded === null ? null : firstTimestamp(probes?.checkedAt, host.githubAuth?.checkedAt, host.lastSeenAt)),
    condition('Cordoned', cordoned, cordoned ? 'OperatorCordoned' : 'NotCordoned',
      cordoned ? 'An operator cordoned this runtime.' : 'No operator cordon is active.', Date.parse(host.cordonedAt)),
    condition('ToolingLimited', toolingLimited, toolingLimited === null ? 'ToolingUnobserved'
      : toolingLimited ? 'ToolingUnavailable' : 'CoreToolingAvailable',
    toolingLimited === null ? 'No current core toolchain result.'
      : toolingLimited ? 'A core toolchain or Playwright is unavailable.' : 'Node.js and Git are available.',
    toolingLimited === null ? null : firstTimestamp(probes?.checkedAt, host.lastSeenAt)),
    ...(isOnline ? workspaceBaseDriftCondition(host) : []),
  ];
}

function firstTimestamp(...values) {
  return values.map((value) => Date.parse(value)).find(Number.isFinite);
}

function deriveNodeTaints(host, conditions) {
  const taints = [];
  const get = (type) => conditions.find((item) => item.type === type);
  if (host.cordoned === true) taints.push({ key: CORDON, effect: NO_SCHEDULE, reason: 'OperatorCordoned' });
  if (get('MemoryPressure')?.status === 'True') {
    taints.push({ key: MEMORY, effect: NO_SCHEDULE, reason: 'MemoryThresholdReached' });
  }
  const ready = get('Ready');
  if (host.online === false || ready?.reason === 'HostOffline') {
    taints.push({ key: OFFLINE, effect: NO_SCHEDULE, reason: 'HostOffline' });
  } else if (ready?.reason === 'CopilotSignedOut') {
    taints.push({ key: COPILOT_SIGNED_OUT, effect: NO_SCHEDULE, reason: 'CopilotSignedOut' });
  } else if (ready?.status === 'False') {
    taints.push({ key: UNHEALTHY, effect: NO_SCHEDULE, reason: 'ExecutionUnhealthy' });
  }
  if (get('AuthDegraded')?.reason === 'GitHubAuthDegraded') {
    taints.push({ key: GITHUB_AUTH, effect: PREFER_NO_SCHEDULE, reason: 'GitHubAuthDegraded' });
  }
  return taints;
}

function buildClusterTopology(hosts, nowMs = Date.now()) {
  const records = hosts.filter((host) => host?.hostId && sanitizeId(host.hostId) === host.hostId)
    .sort((a, b) => a.hostId.localeCompare(b.hostId));
  const loads = collectMachineLoads(records, nowMs);
  const groups = new Map();
  const runtimes = records.map((host) => {
    const machineGroupId = opaqueMachineGroupId(host.machineGroupId);
    const machineId = machineGroupId || `host:${host.hostId}`;
    const conditions = deriveNodeConditions(host, nowMs, loads.get(host));
    const runtime = {
      hostId: host.hostId,
      machineId,
      adapterType: ['dsh', 'copilot-cli'].includes(host.adapterType) ? host.adapterType : 'other',
      activeTurnsCount: online(host, nowMs) ? normalizeHostCapacity(host).activeTurnsCount : null,
      conditions,
      taints: deriveNodeTaints(host, conditions),
    };
    if (!groups.has(machineId)) groups.set(machineId, { machineGroupId, runtimes: [], load: loads.get(host) });
    groups.get(machineId).runtimes.push(runtime);
    return runtime;
  });
  const machines = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([machineId, group]) => {
    const { machineGroupId, runtimes: members, load } = group;
    const types = new Set(members.flatMap((runtime) => runtime.conditions.map(({ type }) => type)));
    const conditions = [...types].map((type) => {
      const observations = members.flatMap((runtime) => runtime.conditions.filter((item) => item.type === type));
      if (type === 'Cordoned' && observations.some(({ status }) => status === 'False')) {
        if (observations.some(({ status }) => status === 'True')) {
          return condition(type, false, 'SomeRuntimesCordoned', 'Some, but not all, runtimes are cordoned.');
        }
        return observations[0];
      }
      return observations.find(({ status }) => status === 'True')
        || observations.find(({ status, reason }) => type === 'Ready' ? reason === 'ExecutionUnhealthy' : status === 'Unknown')
        || observations[0];
    });
    const cordoned = conditions.some(({ type, status }) => type === 'Cordoned' && status === 'True');
    return {
      machineId, machineGroupId,
      hostIds: members.map(({ hostId }) => hostId),
      loadSummary: { cpuPct: load?.cpuPct ?? null, memoryPct: load?.memoryPct ?? null,
        freshness: load && (load.cpuPct !== null || load.memoryPct !== null) ? 'fresh' : 'unknown' },
      conditions,
      taints: deriveNodeTaints({ cordoned }, conditions),
    };
  });
  const untainted = ({ taints }) => !taints.some(({ effect }) => effect === NO_SCHEDULE);
  return { machines, runtimes, summary: {
    machineCount: machines.length,
    runtimeCount: runtimes.length,
    readyRuntimeCount: runtimes.filter(({ conditions }) => conditions[0].status === 'True').length,
    schedulableRuntimeCount: runtimes.filter(untainted).length,
  } };
}

function evaluateHostSchedulability(host, {
  nowMs = Date.now(), machineLoad = freshLoad(host, nowMs), repo, requirePush, workspace, requirePlaywright,
  requiredToolchains = [], tolerations = [], allowCordoned = false, allowMemoryPressure = false,
} = {}) {
  const taints = deriveNodeTaints(host, deriveNodeConditions(host, nowMs, machineLoad))
    .filter(({ key }) => requirePush !== false || key !== GITHUB_AUTH);
  const targetRepo = normalizeRepo(repo);
  if (requirePush && targetRepo) {
    const matches = (workspace ? [workspace] : host.workspaceTree || [])
      .filter((entry) => normalizeRepo(entry?.git?.repo) === targetRepo);
    if (matches.length && matches.every(({ git }) => git.githubProfileReady === false)) {
      const soft = taints.findIndex(({ key }) => key === GITHUB_AUTH);
      if (soft !== -1) taints.splice(soft, 1);
      taints.push({ key: GITHUB_AUTH, effect: NO_SCHEDULE, reason: 'GitHubProfileUnauthorized' });
    }
  }
  taints.push(...requiredToolchainTaints(host, requirePlaywright ? [...requiredToolchains, 'playwright'] : requiredToolchains));
  const untolerated = taints.filter(({ key, effect }) => !(key === CORDON && allowCordoned === true)
    && !(key === MEMORY && allowMemoryPressure === true)
    && (key === COPILOT_SIGNED_OUT
      || !tolerations.some((toleration) => toleration?.key === key && (!toleration.effect || toleration.effect === effect))));
  const blockingTaints = untolerated.filter(({ effect }) => effect === NO_SCHEDULE);
  const warnings = untolerated.filter(({ effect }) => effect === PREFER_NO_SCHEDULE);
  return { schedulable: blockingTaints.length === 0, scorePenalty: warnings.length, blockingTaints, warnings };
}

module.exports = {
  deriveNodeConditions, deriveNodeTaints, buildClusterTopology, evaluateHostSchedulability, collectMachineLoads, requiredToolchainTaints,
  DEFAULT_MAX_BASE_DRIFT_COMMITS,
};
