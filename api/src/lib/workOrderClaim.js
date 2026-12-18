'use strict';

const { canMemberAccessAgentNode, canMemberAccessSession, loadMembers } = require('./auth');
const { collectMachineLoads, deriveNodeConditions } = require('./clusterModel');
const { hasRepoWriteToolchains } = require('./hostCapacity');
const { hasHostBacklog } = require('./workOrderDequeueRouting');

const CLAIM_LIMIT = 12;
const CLAIM_BUDGET_MS = 8_000;
const CLAIM_PASSES_PER_BATCH = 4;
const DEDUP_MS = 60_000;
const MAX_RECENT_EVENTS = 512;
const CLAIM_HOST_FIELDS = Array.from({ length: 8 }, (_, i) => `claimHost${i}`);
const MAX_INLINE_FENCE_CHARS = 24 * 1024;
const runtime = new WeakMap();

function queuedClaimHostIds(order) {
  const spec = order.queuedDispatchSpec;
  if (order.status !== 'queued_blocked' || !spec || order.stoppedAt || order.dequeuedAt) return [];
  const pinned = spec.targetHostId || order.targetHostId || order.targetHostIds?.[0];
  if (pinned) return !spec.candidateHostIds || spec.candidateHostIds.includes(pinned) ? [pinned] : [];
  return spec.candidateHostIds || [];
}

function workOrderClaimFields(order) {
  const fenceJson = JSON.stringify(claimFence(order));
  return {
    claimMemberId: order.createdBy?.memberId || '',
    ...Object.fromEntries(queuedClaimHostIds(order).slice(0, CLAIM_HOST_FIELDS.length)
      .map((hostId, i) => [CLAIM_HOST_FIELDS[i], hostId])),
    ...(fenceJson.length <= MAX_INLINE_FENCE_CHARS ? { claimFenceJson: fenceJson } : {}),
  };
}

function claimFence(order) {
  const { orderRepo, isClosed, isExecuting, hasActiveDeliveryAppend } = require('./workOrderLineage');
  if (isClosed(order) || (!order.conflictScope && !order.conflictPaths?.length)) return null;
  const active = hasActiveDeliveryAppend(order)
    || (isExecuting(order) && order.verificationStatus !== 'lead_triage_incomplete' && order.mergeState?.status !== 'merged');
  if (!active && !(order.status === 'queued_blocked' && order.dequeueLease?.expiresAt)) return null;
  return {
    roomId: order.roomId, workOrderId: order.workOrderId,
    status: active ? 'running' : 'queued_blocked',
    configSnapshot: { projectRepo: { repo: orderRepo(order) } },
    conflictScope: order.conflictScope, conflictPaths: order.conflictPaths,
    ...(active ? {} : { dequeueLease: { expiresAt: order.dequeueLease.expiresAt } }),
  };
}

async function claimEligibleWorkOrdersForHost(store, hostId, { hostMap, nodeMap, machineLoads } = {}) {
  const { loadNodeAndHostMaps } = require('./roomParticipants');
  const { promoteQueuedBlockedWorkOrder } = require('../functions/workOrders');
  const deadlineAt = Date.now() + CLAIM_BUDGET_MS;
  const abortSignal = AbortSignal.timeout(CLAIM_BUDGET_MS);
  const summary = { evaluated: 0, claimed: 0, blockers: {} };
  const note = (reason) => {
    // Keep diagnostics to reason codes, not workspace-supplied suffixes or error strings.
    const code = reason.split(':', 1)[0];
    summary.blockers[code] = (summary.blockers[code] || 0) + 1;
  };
  if (!hostMap || !nodeMap) ({ hostMap, nodeMap } = await loadNodeAndHostMaps(store));
  const memberMap = new Map(loadMembers().filter((member) => canMemberAccessAgentNode(member, hostId, nodeMap.get(hostId)))
    .map((member) => [member.memberId, member]));
  if (!memberMap.size || !hostMap.has(hostId)) return summary;
  let refs;
  try {
    refs = await store.listQueuedClaimRefs(hostId, CLAIM_LIMIT, { abortSignal });
  } catch (error) {
    if (!abortSignal.aborted) throw error;
    note('budget_exhausted');
    return summary;
  }
  const rooms = new Map();
  for (const ref of refs) {
    if (Date.now() >= deadlineAt) {
      note('budget_exhausted');
      break;
    }
    const member = memberMap.get(ref.memberId);
    if (!member) {
      note('acl_denied');
      continue;
    }
    if (!rooms.has(ref.roomId)) rooms.set(ref.roomId, await store.getSession(ref.roomId));
    const room = rooms.get(ref.roomId);
    if (!room || room.archivedAt || !canMemberAccessSession(member, room, nodeMap.get(room.hostId), nodeMap)) {
      note('room_ineligible');
      continue;
    }
    summary.evaluated++;
    try {
      const result = await promoteQueuedBlockedWorkOrder(store, ref.roomId, ref.workOrderId, {
        hostMap, nodeMap, machineLoads, claimHostId: hostId, abortSignal,
      });
      if (result.changed && result.hostId === hostId) {
        summary.claimed++;
        if (result.state !== 'dispatched') note(result.state);
        break;
      }
      note(result.state);
    } catch {
      if (abortSignal.aborted) {
        note('budget_exhausted');
        break;
      }
      note('claim_failed');
    }
  }
  return summary;
}

function scheduleWorkOrderClaim(store, hostId, trigger, eventKey, { machineGroupId } = {}) {
  let state = runtime.get(store);
  if (!state) runtime.set(store, state = { running: new Map(), recent: new Map() });
  const now = Date.now();
  const key = `${hostId}:${eventKey}`;
  if (state.recent.get(key) > now) return state.running.get(hostId)?.promise;
  state.recent.set(key, now + DEDUP_MS);
  if (state.recent.size > MAX_RECENT_EVENTS) state.recent.delete(state.recent.keys().next().value);
  const recovery = machineGroupId ? { machineGroupId, trigger, key } : null;
  const active = state.running.get(hostId);
  if (active) {
    active.next = { trigger, recovery: recovery || active.next?.recovery };
    return active.promise;
  }
  const run = { next: { trigger, recovery } };
  run.promise = Promise.resolve().then(async () => {
    const reconcile = async ({ trigger: cause, recovery: machineRecovery }) => {
      const { loadNodeAndHostMaps } = require('./roomParticipants');
      const maps = await loadNodeAndHostMaps(store);
      const machineLoads = collectMachineLoads([...maps.hostMap.values()], Date.now());
      const summary = await claimEligibleWorkOrdersForHost(store, hostId, { ...maps, machineLoads });
      console.info('[cluster.claim]', { trigger: cause, hostId, ...summary });
      const group = machineRecovery?.machineGroupId;
      if (group && maps.hostMap.get(hostId)?.machineGroupId === group) {
        for (const host of [...maps.hostMap.values()].filter((h) => h.hostId !== hostId && h.machineGroupId === group).slice(0, 4)) {
          scheduleWorkOrderClaim(store, host.hostId, machineRecovery.trigger, machineRecovery.key);
        }
      }
    };
    let passes = 0;
    try {
      while (run.next) {
        const event = run.next;
        run.next = null;
        try {
          await reconcile(event);
        } catch {
          console.warn('[cluster.claim]', { trigger: event.trigger, hostId, error: 'reconciliation_failed' });
        }
        if (++passes === CLAIM_PASSES_PER_BATCH && run.next) {
          // Yield between bounded batches without dropping a pending edge or starting a poll.
          passes = 0;
          await new Promise(setImmediate);
        }
      }
    } finally {
      state.running.delete(hostId);
    }
  });
  state.running.set(hostId, run);
  return run.promise;
}

function heartbeatClaimTransition(previous, current, nowMs = Date.now()) {
  const currentConditions = deriveNodeConditions(current, nowMs);
  const condition = (conditions, type) => conditions.find((item) => item.type === type);
  if (condition(currentConditions, 'Ready').status !== 'True') return null;
  const before = previous && deriveNodeConditions(previous, nowMs);
  if (!before || condition(before, 'Ready').reason === 'HostOffline' || (current.startedAt && current.startedAt !== previous.startedAt)) {
    return { trigger: 'host_online' };
  }
  const previousSample = deriveNodeConditions(previous, Date.parse(previous.lastSeenAt));
  const memoryRecovered = condition(previousSample, 'MemoryPressure').status === 'True'
    && condition(currentConditions, 'MemoryPressure').status === 'False';
  const priorWorkspaces = new Map((previous.workspaceTree || []).map((ws) => [ws.workspaceId, ws.git]));
  const writeRecovered = (current.workspaceTree || []).some(({ workspaceId, git }) => {
    const prior = priorWorkspaces.get(workspaceId);
    return git && prior && prior.repo === git.repo && ((prior.githubProfileReady === false && git.githubProfileReady === true)
      || (['warning', 'blocked'].includes(prior.pushHealth) && git.pushHealth === 'ok'));
  });
  if (memoryRecovered || condition(before, 'Ready').status !== 'True'
    || (condition(before, 'AuthDegraded').status === 'True' && condition(currentConditions, 'AuthDegraded').status === 'False')
    || (previous.controlPlane?.probes?.githubApi?.ok === false && current.controlPlane?.probes?.githubApi?.ok === true)
    || (!hasRepoWriteToolchains(previous, { requireVerified: true }) && hasRepoWriteToolchains(current, { requireVerified: true }))
    || (previous.draining && !current.draining) || (hasHostBacklog(previous) && !hasHostBacklog(current)) || writeRecovered) {
    return { trigger: 'heartbeat_recovery', ...(memoryRecovered ? { machineGroupId: current.machineGroupId } : {}) };
  }
  return null;
}

module.exports = {
  CLAIM_HOST_FIELDS, queuedClaimHostIds, workOrderClaimFields, claimFence, claimEligibleWorkOrdersForHost,
  scheduleWorkOrderClaim, heartbeatClaimTransition,
};
