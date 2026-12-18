'use strict';

const { canMemberAccessAgentNode, canMemberAccessSession } = require('./auth');
const { PROJECT_COORDINATOR_ROLE, ROUTED_FOLLOWUP_ROLE, sanitizeId } = require('./protocol');

function canMemberAccessSessionRecord(member, session, nodeMap) {
  if (!member || !session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) return false;
  if (session.sessionRole === PROJECT_COORDINATOR_ROLE) return canMemberAccessSession(member, session);
  if (session.memberId !== member.memberId && member.role !== 'owner') return false;
  if (session.kind === 'room') {
    const participants = Array.isArray(session.participants) ? session.participants : [];
    if (!participants.length) return true;
    return participants.some((pid) => {
      const hostId = sanitizeId(session.participantConfigs?.[pid]?.hostId || pid);
      return canMemberAccessAgentNode(member, hostId, nodeMap.get(hostId) || null);
    });
  }
  return canMemberAccessAgentNode(member, session.hostId, nodeMap.get(session.hostId) || null);
}

function workOrderTargetIds(order) {
  return [...new Set([
    order.targetHostId, ...(order.targetHostIds || []),
    ...(order.targets || []).map((target) => target.hostId),
    ...Object.keys(order.nodes || {}), ...Object.values(order.nodes || {}).map((node) => node?.hostId),
  ].filter(Boolean))];
}

function canAccessWorkOrder(member, order, nodeMap) {
  return workOrderTargetIds(order).every((id) => canMemberAccessAgentNode(member, id, nodeMap.get(id) || null));
}

function isVisibleWorkOrderOwner(member, session, nodeMap) {
  return !session.hidden && (session.isSuperMaster || session.kind === 'room')
    && !['super_master_verifier', 'super_master_lead_triage'].includes(session.sessionRole)
    && canMemberAccessSessionRecord(member, session, nodeMap);
}

async function resolveHumanWorkOrderLedger(store, member, session, nodeMap) {
  if (session?.sessionRole === PROJECT_COORDINATOR_ROLE) {
    if (!canMemberAccessSessionRecord(member, session, nodeMap)) return null;
    const resolved = await require('./projects').resolveProjectPhase(store, session);
    return resolved ? { session, project: resolved.project } : null;
  }
  return session && isVisibleWorkOrderOwner(member, session, nodeMap) ? { session } : null;
}

function humanLedgerContainsOrder(ledger, order) {
  return Boolean(ledger && order && (ledger.project
    ? require('./projects').projectOwnsOrder(ledger.project, order, ledger.session)
    : !order.projectId));
}

module.exports = { canMemberAccessSessionRecord, workOrderTargetIds, canAccessWorkOrder, isVisibleWorkOrderOwner,
  resolveHumanWorkOrderLedger, humanLedgerContainsOrder };
