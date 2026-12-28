'use strict';

const { canMemberAccessSession, loadMembers } = require('./auth');
const { buildEnvelope, EVENT_TYPES, sessionGroup } = require('./protocol');
const { activeProjectForLead, isProjectCoordinator, isInteractiveProjectLead, matchesCoordinator } = require('./projects');
const { rolloverProjectLead } = require('./projectCoordinator');
const { hasSuperMasterPhaseQueueWork, isOrdinarySuperMaster,
  isInteractiveSuperMasterSession } = require('./superMaster');
const { rolloverSuperMaster, withSuperMasterLease } = require('./superMasterSessions');
const { sendToGroup } = require('./webPubSub');
const { loadNodeAndHostMaps } = require('./roomParticipants');
const { decideTurnCompaction, extractSessionCompactionContext } = require('./compactionDecide');

function automaticPhaseInfo({ session, previousSession }) {
  return { sessionId: session.sessionId, previousSessionId: previousSession.sessionId,
    automatic: true, reason: previousSession.automaticRolloverReason };
}

async function rolloverCoordinatorIfNeeded(store, session, member, nodeMap, hostMap) {
  const recoveringIntent = session.rolloverTargetId && session.automaticRolloverReason;
  // Phase rollover is manual-first; only finish an already-recorded automatic rollover intent.
  if (!recoveringIntent) return null;
  const lead = isProjectCoordinator(session);
  if (session.memberId !== member.memberId
    || hasSuperMasterPhaseQueueWork(session)
    || !canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) return null;

  const project = lead ? await store.getProject(session.memberId, session.projectId) : null;
  if (lead && (!project || project.archived || project.coordinatorPending || !matchesCoordinator(project, session))) return null;
  const reason = recoveringIntent;

  let phase;
  if (lead) {
    try {
      phase = await rolloverProjectLead(store, project, session, [...hostMap.values()].filter((host) =>
        nodeMap.get(host.hostId)?.enabled !== false && !nodeMap.get(host.hostId)?.disabled
        && canMemberAccessSession(member, { ...session, hostId: host.hostId }, nodeMap.get(host.hostId) || null, nodeMap)),
      { automaticReason: reason });
    } catch (error) {
      if (['PROJECT_COORDINATOR_BUSY', 'PROJECT_NO_HOST'].includes(error.code)) return null;
      throw error;
    }
  } else {
    const response = await rolloverSuperMaster(store, session, member, nodeMap, hostMap, { automaticReason: reason });
    if (response.status !== 201) return null;
    phase = response.jsonBody;
  }
  const phaseChange = automaticPhaseInfo(phase);
  try {
    const delivery = await sendToGroup({ group: sessionGroup(session.sessionId),
      message: buildEnvelope(EVENT_TYPES.SESSION_PHASE_CHANGED, phaseChange, { sessionId: session.sessionId }) });
    if (!delivery.sent && delivery.reason !== 'pubsub_not_configured') {
      console.warn('[coordinator-phase] Realtime notification unavailable; phase persisted.', session.sessionId, delivery.status);
    }
  } catch (error) {
    console.warn('[coordinator-phase] Realtime notification failed; phase persisted.', session.sessionId, error.message);
  }
  return { ...phase, phaseChange };
}

async function prepareCoordinatorIngress(store, session, member, nodeMap, hostMap, clientItemId) {
  if (session.memberId !== member.memberId || !(isOrdinarySuperMaster(session) || isProjectCoordinator(session))) return null;
  if (hasSuperMasterPhaseQueueWork(session)) return null;
  // Phase rollover is manual-first; only follow or finish an already-recorded automatic rollover.
  if (!session.automaticRolloverReason) return null;
  return withSuperMasterLease(store, session.sessionId, async (current) => {
    if (clientItemId && current.queueReceipts?.some((receipt) =>
      receipt.memberId === member.memberId && receipt.clientItemId === clientItemId)) return null;
    if (current.archivedAt && current.automaticRolloverReason && current.nextSessionId) {
      const next = await store.getSession(current.nextSessionId);
      if (next?.previousSessionId === current.sessionId && next.memberId === member.memberId
        && (isInteractiveSuperMasterSession(next) || (isInteractiveProjectLead(next) && await activeProjectForLead(store, next)))
        && canMemberAccessSession(member, next, nodeMap.get(next.hostId) || null, nodeMap)) {
        return { session: next, previousSession: current, phaseChange: automaticPhaseInfo({ session: next, previousSession: current }) };
      }
    }
    return rolloverCoordinatorIfNeeded(store, current, member, nodeMap, hostMap);
  }, { waitMs: 3000 });
}

function withAutomaticPhase(response, phase) {
  return phase?.phaseChange ? { ...response, jsonBody: {
    ...response.jsonBody, session: response.jsonBody?.session || phase.session, previousSession: phase.previousSession,
    phaseChange: phase.phaseChange,
  } } : response;
}

async function prepareBackgroundCoordinatorPhase(store, session) {
  const member = loadMembers().find((candidate) => candidate.memberId === session.memberId);
  if (!member || hasSuperMasterPhaseQueueWork(session)) return session;
  const { nodeMap, hostMap } = await loadNodeAndHostMaps(store);
  const phase = await prepareCoordinatorIngress(store, session, member, nodeMap, hostMap);
  return phase?.session || session;
}

async function rolloverCoordinatorAfterTurn(store, session) {
  if (!(isInteractiveSuperMasterSession(session) || isInteractiveProjectLead(session))) return;
  try {
    const current = await store.getSession(session.sessionId);
    if (!current || current.archivedAt) return;
    const member = loadMembers().find((candidate) => candidate.memberId === current.memberId);
    if (!member || hasSuperMasterPhaseQueueWork(current)) return;
    const { nodeMap, hostMap } = await loadNodeAndHostMaps(store);
    return (await prepareCoordinatorIngress(store, current, member, nodeMap, hostMap))?.phaseChange;
  } catch (error) {
    console.warn('[coordinator-phase] Turn persisted; phase transition will retry on ingress.', session.sessionId, error.message);
  }
}

function evaluateCoordinatorCompactionRecommendation(session, messages = [], options = {}) {
  if (!session || session.archivedAt || !(isOrdinarySuperMaster(session) || isProjectCoordinator(session))) return null;
  const compactionContext = extractSessionCompactionContext(session, messages, options);
  if (!compactionContext) return null;
  const compaction = decideTurnCompaction(compactionContext);
  if (!compaction.shouldCompact && options?.includeDiagnostics !== true) return null;
  return {
    recommended: compaction.shouldCompact,
    reason: compaction.shouldCompact ? 'compaction_pressure' : compaction.reason,
    compaction,
  };
}

module.exports = { evaluateCoordinatorCompactionRecommendation, prepareBackgroundCoordinatorPhase,
  prepareCoordinatorIngress, rolloverCoordinatorAfterTurn, rolloverCoordinatorIfNeeded, withAutomaticPhase };
