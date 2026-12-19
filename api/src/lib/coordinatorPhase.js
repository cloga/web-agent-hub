'use strict';

const { canMemberAccessSession, loadMembers } = require('./auth');
const { buildEnvelope, EVENT_TYPES, sessionGroup } = require('./protocol');
const { activeProjectForLead, isProjectCoordinator, isInteractiveProjectLead, matchesCoordinator } = require('./projects');
const { rolloverProjectLead } = require('./projectCoordinator');
const { coordinatorContextSwitchReason } = require('./coordinatorContext');
const { hasSuperMasterPhaseQueueWork, isOrdinarySuperMaster,
  isInteractiveSuperMasterSession } = require('./superMaster');
const { rolloverSuperMaster, withSuperMasterLease } = require('./superMasterSessions');
const { sendToGroup } = require('./webPubSub');
const { loadNodeAndHostMaps } = require('./roomParticipants');

function automaticPhaseInfo({ session, previousSession }) {
  return { sessionId: session.sessionId, previousSessionId: previousSession.sessionId,
    automatic: true, reason: previousSession.automaticRolloverReason };
}

async function rolloverCoordinatorIfNeeded(store, session, member, nodeMap, hostMap, { messages } = {}) {
  const recoveringIntent = session.rolloverTargetId && session.automaticRolloverReason;
  const lead = isProjectCoordinator(session);
  if (session.memberId !== member.memberId || (session.archivedAt && !recoveringIntent)
    || (!recoveringIntent && !(isInteractiveSuperMasterSession(session) || isInteractiveProjectLead(session)))
    || hasSuperMasterPhaseQueueWork(session)
    || !canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) return null;

  const project = lead ? (recoveringIntent ? await store.getProject(session.memberId, session.projectId)
    : await activeProjectForLead(store, session)) : null;
  if (lead && (!project || project.archived || project.coordinatorPending || !matchesCoordinator(project, session))) return null;
  messages ??= (await store.listMessagePage(session.sessionId, { limit: 80 })).messages;
  const reason = recoveringIntent || coordinatorContextSwitchReason(session, messages, hostMap.get(session.hostId));
  if (!reason) return null;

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
  const messages = (await store.listMessagePage(session.sessionId, { limit: 80 })).messages;
  if (!session.automaticRolloverReason && !coordinatorContextSwitchReason(session, messages, hostMap.get(session.hostId))) return null;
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

module.exports = { prepareBackgroundCoordinatorPhase, prepareCoordinatorIngress, rolloverCoordinatorAfterTurn,
  rolloverCoordinatorIfNeeded, withAutomaticPhase };
