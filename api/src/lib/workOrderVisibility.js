'use strict';

const { canMemberAccessAgentNode } = require('./auth');
const { ROUTED_FOLLOWUP_ROLE, sanitizeId } = require('./protocol');

function canMemberAccessSessionRecord(member, session, nodeMap) {
  if (!member || !session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) return false;
  if (session.memberId !== member.memberId && member.role !== 'owner') return false;
  if (session.kind === 'room') {
    const participants = Array.isArray(session.participants) ? session.participants : [];
    const cfgs = (session.participantConfigs && typeof session.participantConfigs === 'object')
      ? session.participantConfigs
      : {};
    if (participants.length === 0) return true;
    return participants.some((pid) => {
      const cfg = cfgs[pid];
      const hid = (cfg && cfg.hostId) ? sanitizeId(cfg.hostId) : sanitizeId(pid);
      return canMemberAccessAgentNode(member, hid, nodeMap.get(hid) || null);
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

module.exports = { canMemberAccessSessionRecord, workOrderTargetIds, canAccessWorkOrder };
