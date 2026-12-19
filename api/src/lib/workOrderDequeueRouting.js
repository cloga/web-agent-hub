'use strict';

const { canMemberAccessAgentNode, canMemberDispatchHost } = require('./auth');
const { collectMachineLoads, evaluateHostSchedulability, requiredToolchainTaints, DEFAULT_MAX_BASE_DRIFT_COMMITS } = require('./clusterModel');
const { getRoomHostIds, matchWorkspaceForRepo } = require('./groupChat');
const { createHostLoadComparator, hasRepoWriteToolchains, isHostExecutionHealthy, isHostOnline, normalizeHostCapacity,
  workspaceBaseDrift } = require('./hostCapacity');
const { ROLES } = require('./protocol');
const { COPILOT_SIGNED_OUT, copilotAuthStatus } = require('./hostCopilotAuth');
const { parseAdoGitRepo } = require('./adoGit.cjs');

function requiresRepoWrite(executionMode) {
  return executionMode !== 'readonly' && executionMode !== 'no_tools';
}

function normalizeRequiredToolchains(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 2 || raw.some((tool) => tool !== 'az' && tool !== 'playwright')) return null;
  return [...new Set(raw)].sort();
}

function hasVerifiedWriteReadiness(git, ado = false) {
  return git?.pushHealth === 'ok' && (ado || git.canCreatePr === true) && git.canGitPush === true;
}

function workspaceWriteRejection(git, ado) {
  if (git?.pushHealth === 'blocked') return 'push_health_blocked';
  if (git?.pushHealth === 'warning') {
    const reason = git.pushHealthReason;
    return /^[a-z][a-z0-9_-]{0,63}$/.test(reason || '')
      ? `push_health_warning:${reason}` : 'push_health_warning';
  }
  if (git?.canGitPush === false) return 'cannot_git_push';
  if (!ado && git?.canCreatePr === false) return 'cannot_create_pr';
  return '';
}

function workspaceBaseDriftRejection(git, { maxBaseDriftCommits, allowStaleBase } = {}) {
  const sample = workspaceBaseDrift(git);
  const threshold = Number.isSafeInteger(maxBaseDriftCommits) && maxBaseDriftCommits >= 0
    ? maxBaseDriftCommits : DEFAULT_MAX_BASE_DRIFT_COMMITS;
  return sample && sample.behindBase > threshold && allowStaleBase !== true ? {
    reason: 'workspace_base_drift_exceeded',
    metadata: { consumeRetryBudget: false, tripCircuitBreaker: false, behindBase: sample.behindBase,
      threshold, baseBranch: sample.baseBranch ?? null },
  } : null;
}

function selectWorkspaceForDequeueHost(workspaceTree, repo, {
  preferredWorkspaceId, hiddenWorkspaceIds, isWriteTask, requireVerifiedWriteReadiness, projectScoped,
  maxBaseDriftCommits, allowStaleBase,
} = {}) {
  if (!repo) return { workspace: null, reason: '' };
  const ado = Boolean(projectScoped && parseAdoGitRepo(repo));
  const tree = projectScoped ? require('./projects').matchingProjectWorkspaces({ workspaceTree }, repo) : workspaceTree;
  const match = matchWorkspaceForRepo(tree, repo, { preferredWorkspaceId, hiddenWorkspaceIds });
  const candidates = match.status === 'ready' ? [match.matched]
    : match.status === 'ambiguous' ? match.candidates : [];
  candidates.sort((a, b) => (isWriteTask ? Number(hasVerifiedWriteReadiness(b.git, ado)) - Number(hasVerifiedWriteReadiness(a.git, ado)) : 0)
    || Number(b.workspaceId.startsWith('managed:')) - Number(a.workspaceId.startsWith('managed:'))
    || a.workspaceId.localeCompare(b.workspaceId));

  let rejection = '';
  let baseDriftRejection;
  for (const workspace of candidates) {
    const reason = isWriteTask ? workspaceWriteRejection(workspace.git, ado)
      || ((ado || requireVerifiedWriteReadiness) && !hasVerifiedWriteReadiness(workspace.git, ado)
        ? 'write_capability_unverified' : '') : '';
    if (reason) {
      rejection ||= reason;
      continue;
    }
    const drift = workspaceBaseDriftRejection(workspace.git, { maxBaseDriftCommits, allowStaleBase });
    if (!drift) return { workspace, reason: '' };
    baseDriftRejection ||= drift;
  }
  return baseDriftRejection ? { workspace: null, ...baseDriftRejection }
    : { workspace: null, reason: rejection || 'workspace_not_found' };
}

function evaluateDequeueHostCandidate(hostId, {
  hostMap, nodeMap, member, roomHostIds, preferredWorkspaceId, targetRepo, isWriteTask, nowMs, mergeHost,
  requireVerifiedWriteReadiness, allowMaintenance = false, machineLoads, requireAvailableCapacity = false, requiredToolchains,
  projectScoped, maxBaseDriftCommits, allowStaleBase,
}) {
  const reject = (reason, temporary = false, metadata) => ({
    candidate: null, reason, ...(temporary ? { temporary } : {}), ...(metadata ? { metadata } : {}),
  });
  if (roomHostIds && !roomHostIds.has(hostId)) return reject('outside_room_scope');
  const node = nodeMap.get(hostId);
  if (projectScoped && (!node || node.enabled === false || node.disabled === true)) return reject('host_unregistered');
  if (!canMemberAccessAgentNode(member, hostId, node)) return reject('acl_denied');
  const host = hostMap.get(hostId);
  if (!host) return reject('host_offline');
  const offline = !isHostOnline(host, nowMs) || host.status === 'offline' || host.online === false;
  if (offline && !requireAvailableCapacity) return reject('host_offline');
  const merged = mergeHost(node, host);
  const probes = merged.controlPlane?.probes;
  const ado = Boolean(projectScoped && parseAdoGitRepo(targetRepo?.repo));
  // The merged directory view does not retain the raw heartbeat's health field.
  const healthOptions = { requireSdk: merged.adapterType === 'copilot-cli' };
  const healthy = isHostExecutionHealthy(host, healthOptions) && isHostExecutionHealthy(merged, healthOptions);
  const signedOut = [host, merged].some((entry) => copilotAuthStatus(entry) === 'signed_out');
  const availability = offline ? 'host_offline' : signedOut ? COPILOT_SIGNED_OUT : !healthy ? 'host_unhealthy'
    : normalizeHostCapacity(merged).draining ? 'host_draining'
      : probes?.spawnPipe?.ok === false ? 'spawn_pipe_unhealthy'
        : isWriteTask && targetRepo?.repo && !ado && probes?.githubApi?.ok === false ? 'github_api_unhealthy' : '';
  const workspaceOptions = {
    preferredWorkspaceId,
    projectScoped,
    maxBaseDriftCommits,
    allowStaleBase,
    hiddenWorkspaceIds: member.role !== ROLES.OWNER ? node?.hiddenWorkspaces?.[member.memberId] : [],
  };
  const checkToolchains = () => {
    const blockingTaints = requiredToolchainTaints({ ...host, ...merged }, requiredToolchains);
    return blockingTaints.length ? { ...reject(blockingTaints[0].key), blockingTaints } : null;
  };
  if (availability && availability !== COPILOT_SIGNED_OUT) {
    if (!requireAvailableCapacity) return reject(availability);
    // An availability fault is not evidence that an unrelated workspace could run this order.
    const { workspace, reason, metadata } = selectWorkspaceForDequeueHost(merged.workspaceTree, targetRepo?.repo, workspaceOptions);
    if (reason) return reject(reason, Boolean(metadata), metadata);
    if (!canMemberDispatchHost(member, hostId, { workspaceId: workspace?.workspaceId || preferredWorkspaceId }, nodeMap).allowed) {
      return reject('acl_denied');
    }
    return checkToolchains() || reject(availability, true);
  }
  if (!signedOut && isWriteTask && targetRepo?.repo && !hasRepoWriteToolchains(merged, { requireVerified: requireVerifiedWriteReadiness })) {
    return reject('toolchains_unready');
  }

  const { workspace, reason, metadata } = selectWorkspaceForDequeueHost(merged.workspaceTree, targetRepo?.repo, {
    ...workspaceOptions, isWriteTask: isWriteTask && !signedOut, requireVerifiedWriteReadiness,
  });
  if (reason) {
    if (metadata) return reject(reason, true, metadata);
    if (requireAvailableCapacity && isWriteTask) {
      const { workspace: reported } = selectWorkspaceForDequeueHost(merged.workspaceTree, targetRepo?.repo, workspaceOptions);
      if (reported && (reported.git?.githubProfileReady === false || reason === 'push_health_warning:github_auth_required') && canMemberDispatchHost(
        member, hostId, { workspaceId: reported.workspaceId }, nodeMap,
      ).allowed) return checkToolchains() || reject('auth.hub/github-degraded', true);
    }
    return reject(reason);
  }
  const workspaceId = workspace?.workspaceId || preferredWorkspaceId || '';
  if (!canMemberDispatchHost(member, hostId, { workspaceId }, nodeMap).allowed) return reject('acl_denied');
  const toolchainRejection = checkToolchains();
  if (toolchainRejection) return toolchainRejection;
  const { schedulable, blockingTaints, scorePenalty } = evaluateHostSchedulability({
    ...host, ...merged, ...(signedOut ? { adapterType: 'copilot-cli', copilotAuthStatus: 'signed_out' } : {}),
  }, {
    nowMs, machineLoad: machineLoads?.get(host), repo: targetRepo?.repo, requirePush: isWriteTask, workspace,
    allowCordoned: allowMaintenance, allowMemoryPressure: allowMaintenance,
  });
  if (!schedulable) return { ...reject(blockingTaints[0].key, true), blockingTaints };
  // The bridge reports backlog, not a configurable slot limit. Do not jump its local queue.
  if (requireAvailableCapacity && hasHostBacklog(host)) return reject('host_saturated', true);
  return { candidate: { hostId, host: merged, workspace, workspaceId, scorePenalty }, reason: '' };
}

function hasHostBacklog(host) {
  const capacity = normalizeHostCapacity(host);
  return capacity.queuedTurnsCount > 0 || (capacity.activeTurnsCount === null && capacity.busy);
}

function selectDequeueHost({
  hostMap, nodeMap, roomSession, member, preferredHostId, preferredWorkspaceId,
  targetRepo, isWriteTask, nowMs, mergeHost, candidateHostIds = null, requiredToolchains, projectScoped = false,
  maxBaseDriftCommits, allowStaleBase,
}) {
  const roomHostIds = roomSession?.isSuperMaster || projectScoped ? null : new Set(getRoomHostIds(roomSession));
  const ado = Boolean(projectScoped && parseAdoGitRepo(targetRepo?.repo));
  const candidateScope = candidateHostIds && new Set(candidateHostIds);
  const evaluate = (hostId, allowMaintenance, machineLoads) => evaluateDequeueHostCandidate(hostId, {
    hostMap, nodeMap, member, roomHostIds, targetRepo, isWriteTask, nowMs, mergeHost, requiredToolchains, projectScoped,
    maxBaseDriftCommits, allowStaleBase,
    requireVerifiedWriteReadiness: Boolean(candidateScope),
    preferredWorkspaceId: hostId === preferredHostId ? preferredWorkspaceId : '',
    allowMaintenance, machineLoads, requireAvailableCapacity: Boolean(candidateScope),
  });
  const preferred = preferredHostId && !candidateScope ? evaluate(preferredHostId, true) : null;
  let evaluatedCount = Number(Boolean(preferred));
  let chosen = preferred?.candidate || null;
  const blockingTaintKeys = new Set();
  const capacityBlockers = new Set();
  let baseDriftRejection;
  if (!chosen) {
    const candidates = [];
    const loadHosts = new Map();
    const machineLoads = collectMachineLoads([...hostMap].filter(([hostId]) => candidateScope
      || canMemberAccessAgentNode(member, hostId, nodeMap.get(hostId))).map(([, heartbeat]) => heartbeat), nowMs);
    for (const hostId of roomHostIds || hostMap.keys()) {
      const heartbeat = hostMap.get(hostId);
      const alreadyEvaluated = preferred && hostId === preferredHostId;
      const eligibleForEvaluation = !candidateScope || candidateScope.has(hostId);
      const { candidate, blockingTaints, temporary, reason, metadata } = alreadyEvaluated ? preferred
        : eligibleForEvaluation ? evaluate(hostId, false, machineLoads) : {};
      if (eligibleForEvaluation && !alreadyEvaluated) evaluatedCount++;
      if (candidate) candidates.push(candidate);
      for (const { key } of blockingTaints || []) blockingTaintKeys.add(key);
      if (temporary) capacityBlockers.add(reason);
      if (metadata) baseDriftRejection ||= { reason, metadata };
      if (candidate || (isHostOnline(heartbeat, nowMs) && heartbeat.status !== 'offline' && heartbeat.online !== false
        && canMemberAccessAgentNode(member, hostId, nodeMap.get(hostId)))) {
        loadHosts.set(hostId, candidate ? { ...heartbeat, ...candidate.host } : heartbeat);
      }
    }
    const byLoad = createHostLoadComparator(loadHosts.values(), nowMs);
    const preferredAdapter = nodeMap.get(preferredHostId)?.adapterType || hostMap.get(preferredHostId)?.adapterType;
    const adapterRank = ({ host }) => Number(host.adapterType === (preferredAdapter || 'copilot-cli'));
    const priorityRank = (a, b) => (isWriteTask
      ? Number(hasVerifiedWriteReadiness(b.workspace?.git, ado)) - Number(hasVerifiedWriteReadiness(a.workspace?.git, ado)) : 0)
      || a.scorePenalty - b.scorePenalty;
    const loadRank = (a, b, priority) => byLoad(loadHosts.get(a.hostId), loadHosts.get(b.hostId), priority);
    candidates.sort((a, b) => (candidateScope
      ? loadRank(a, b, () => priorityRank(a, b)) || adapterRank(b) - adapterRank(a)
      : priorityRank(a, b) || adapterRank(b) - adapterRank(a) || loadRank(a, b))
      || a.hostId.localeCompare(b.hostId));
    chosen = candidates[0] || null;
  }
  return {
    chosen,
    rerouted: Boolean(chosen && chosen.hostId !== preferredHostId),
    preferredHostId,
    preferredRejectionReason: preferred?.reason || '',
    blockingTaintKeys: [...blockingTaintKeys].sort(),
    capacityBlockers: [...capacityBlockers].sort(),
    ...(!chosen && baseDriftRejection ? { baseDriftRejection } : {}),
    evaluatedCount,
  };
}

module.exports = { evaluateDequeueHostCandidate, selectDequeueHost, selectWorkspaceForDequeueHost, hasHostBacklog,
  hasVerifiedWriteReadiness, normalizeRequiredToolchains, requiresRepoWrite, workspaceBaseDriftRejection,
  DEFAULT_MAX_BASE_DRIFT_COMMITS };
