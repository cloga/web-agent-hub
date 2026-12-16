'use strict';

const { canMemberAccessAgentNode, canMemberDispatchHost } = require('./auth');
const { getRoomHostIds, matchWorkspaceForRepo } = require('./groupChat');
const { createHostLoadComparator, hasRepoWriteToolchains, isHostExecutionHealthy, isHostOnline, normalizeHostCapacity } = require('./hostCapacity');
const { ROLES } = require('./protocol');

function hasVerifiedWriteReadiness(workspace) {
  const git = workspace?.git;
  return git?.pushHealth === 'ok' && git.canCreatePr === true && git.canGitPush === true;
}

function workspaceWriteRejection(git) {
  if (git?.pushHealth === 'blocked') return 'push_health_blocked';
  if (git?.pushHealth === 'warning') {
    const reason = git.pushHealthReason;
    return /^[a-z][a-z0-9_-]{0,63}$/.test(reason || '')
      ? `push_health_warning:${reason}` : 'push_health_warning';
  }
  if (git?.canGitPush === false) return 'cannot_git_push';
  if (git?.canCreatePr === false) return 'cannot_create_pr';
  return '';
}

function selectWorkspaceForDequeueHost(workspaceTree, repo, {
  preferredWorkspaceId, hiddenWorkspaceIds, isWriteTask, requireVerifiedWriteReadiness,
} = {}) {
  if (!repo) return { workspace: null, reason: '' };
  const match = matchWorkspaceForRepo(workspaceTree, repo, { preferredWorkspaceId, hiddenWorkspaceIds });
  const candidates = match.status === 'ready' ? [match.matched]
    : match.status === 'ambiguous' ? match.candidates : [];
  candidates.sort((a, b) => Number(hasVerifiedWriteReadiness(b)) - Number(hasVerifiedWriteReadiness(a))
    || Number(b.workspaceId.startsWith('managed:')) - Number(a.workspaceId.startsWith('managed:'))
    || a.workspaceId.localeCompare(b.workspaceId));

  let rejection = '';
  for (const workspace of candidates) {
    const reason = isWriteTask ? workspaceWriteRejection(workspace.git)
      || (requireVerifiedWriteReadiness && !hasVerifiedWriteReadiness(workspace) ? 'write_capability_unverified' : '') : '';
    if (!reason) return { workspace, reason: '' };
    rejection ||= reason;
  }
  return { workspace: null, reason: rejection || 'workspace_not_found' };
}

function evaluateDequeueHostCandidate(hostId, {
  hostMap, nodeMap, member, roomHostIds, preferredWorkspaceId, targetRepo, isWriteTask, nowMs, mergeHost,
  requireVerifiedWriteReadiness,
}) {
  const reject = (reason) => ({ candidate: null, reason });
  if (roomHostIds && !roomHostIds.has(hostId)) return reject('outside_room_scope');
  const node = nodeMap.get(hostId);
  if (!canMemberAccessAgentNode(member, hostId, node)) return reject('acl_denied');
  const host = hostMap.get(hostId);
  if (!isHostOnline(host, nowMs) || host.status === 'offline' || host.online === false) {
    return reject('host_offline');
  }

  const merged = mergeHost(node, host);
  // The merged directory view does not retain the raw heartbeat's health field.
  const healthOptions = { requireSdk: merged.adapterType === 'copilot-cli' };
  if (!isHostExecutionHealthy(host, healthOptions) || !isHostExecutionHealthy(merged, healthOptions)) return reject('host_unhealthy');
  if (normalizeHostCapacity(merged).draining) return reject('host_draining');
  const probes = merged.controlPlane?.probes;
  if (probes?.spawnPipe?.ok === false) return reject('spawn_pipe_unhealthy');
  if (isWriteTask && targetRepo?.repo && probes?.githubApi?.ok === false) return reject('github_api_unhealthy');
  if (isWriteTask && targetRepo?.repo && !hasRepoWriteToolchains(merged, { requireVerified: requireVerifiedWriteReadiness })) {
    return reject('toolchains_unready');
  }

  const { workspace, reason } = selectWorkspaceForDequeueHost(merged.workspaceTree, targetRepo?.repo, {
    preferredWorkspaceId, isWriteTask, requireVerifiedWriteReadiness,
    hiddenWorkspaceIds: member.role !== ROLES.OWNER ? node?.hiddenWorkspaces?.[member.memberId] : [],
  });
  if (reason) return reject(reason);
  const workspaceId = workspace?.workspaceId || preferredWorkspaceId || '';
  if (!canMemberDispatchHost(member, hostId, { workspaceId }, nodeMap).allowed) return reject('acl_denied');
  return { candidate: { hostId, host: merged, workspace, workspaceId }, reason: '' };
}

function selectDequeueHost({
  hostMap, nodeMap, roomSession, member, preferredHostId, preferredWorkspaceId,
  targetRepo, isWriteTask, nowMs, mergeHost, candidateHostIds = null,
}) {
  const roomHostIds = roomSession?.isSuperMaster ? null : new Set(getRoomHostIds(roomSession));
  const candidateScope = candidateHostIds && new Set(candidateHostIds);
  const evaluate = (hostId) => evaluateDequeueHostCandidate(hostId, {
    hostMap, nodeMap, member, roomHostIds, targetRepo, isWriteTask, nowMs, mergeHost,
    requireVerifiedWriteReadiness: Boolean(candidateScope),
    preferredWorkspaceId: hostId === preferredHostId ? preferredWorkspaceId : '',
  });
  const preferred = preferredHostId && !candidateScope ? evaluate(preferredHostId) : null;
  let evaluatedCount = Number(Boolean(preferred));
  let chosen = preferred?.candidate || null;
  if (!chosen) {
    const candidates = [];
    const loadHosts = new Map();
    for (const hostId of roomHostIds || hostMap.keys()) {
      const heartbeat = hostMap.get(hostId);
      const alreadyEvaluated = preferred && hostId === preferredHostId;
      const eligibleForEvaluation = !candidateScope || candidateScope.has(hostId);
      const { candidate } = alreadyEvaluated ? preferred : eligibleForEvaluation ? evaluate(hostId) : {};
      if (eligibleForEvaluation && !alreadyEvaluated) evaluatedCount++;
      if (candidate) candidates.push(candidate);
      if (candidate || (isHostOnline(heartbeat, nowMs) && heartbeat.status !== 'offline' && heartbeat.online !== false
        && canMemberAccessAgentNode(member, hostId, nodeMap.get(hostId)))) {
        loadHosts.set(hostId, candidate ? { ...heartbeat, ...candidate.host } : heartbeat);
      }
    }
    const byLoad = createHostLoadComparator(loadHosts.values(), nowMs);
    const preferredAdapter = nodeMap.get(preferredHostId)?.adapterType || hostMap.get(preferredHostId)?.adapterType;
    const adapterRank = ({ host }) => Number(host.adapterType === (preferredAdapter || 'copilot-cli'));
    const loadRank = (a, b) => byLoad(loadHosts.get(a.hostId), loadHosts.get(b.hostId));
    candidates.sort((a, b) => Number(hasVerifiedWriteReadiness(b.workspace)) - Number(hasVerifiedWriteReadiness(a.workspace))
      || (candidateScope ? loadRank(a, b) || adapterRank(b) - adapterRank(a)
        : adapterRank(b) - adapterRank(a) || loadRank(a, b))
      || a.hostId.localeCompare(b.hostId));
    chosen = candidates[0] || null;
  }
  return {
    chosen,
    rerouted: Boolean(chosen && chosen.hostId !== preferredHostId),
    preferredHostId,
    preferredRejectionReason: preferred?.reason || '',
    evaluatedCount,
  };
}

module.exports = { evaluateDequeueHostCandidate, selectDequeueHost, selectWorkspaceForDequeueHost };
