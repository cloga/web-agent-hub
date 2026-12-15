'use strict';

const { canMemberAccessSession, findMemberById } = require('./auth');

const sameOrder = (a, b) => Boolean(a && b && a.roomId === b.roomId && a.workOrderId === b.workOrderId);

async function reserveWorkOrderContinuation(store, source, key, replacement, authorize = () => true) {
  const { result } = await store.mutateWorkOrder(source.roomId, source.workOrderId, (latest) => {
    if (latest.stoppedAt || !authorize(latest)) return { abort: true };
    const existing = latest.continuationReservation;
    if (existing) return { abort: true, result: existing.key === key ? existing.replacement : null };
    if (latest.supersededBy) return { abort: true };
    return { patch: { continuationReservation: { key, replacement } }, result: replacement };
  });
  return result || null;
}

async function canAccessWorkOrderTargets(store, member, order, nodeMap) {
  const targets = new Set([...(order.targetHostIds || []), ...Object.keys(order.nodes || {}), order.targetHostId].filter(Boolean));
  if (!targets.size) return false;
  for (const hostId of targets) {
    const frozen = order.configSnapshot?.nodes?.[hostId];
    const node = order.nodes?.[hostId];
    let workspaceId = frozen?.workspaceId || node?.workspaceId;
    const workspacePath = frozen?.workspacePath || node?.workspacePath;
    if (workspacePath && !workspaceId) {
      const host = (await store.listHosts()).find((entry) => entry.hostId === hostId);
      workspaceId = host?.workspaceTree?.find((workspace) => workspace.path === workspacePath)?.workspaceId;
      if (!workspaceId) return false;
    }
    if (!canMemberAccessSession(member, { kind: 'direct', hostId, workspaceId }, nodeMap.get(hostId), nodeMap)) return false;
  }
  return true;
}

async function canAccessContinuation(store, member, sourceRef, rootRef, target, nodeMap, replacement = null) {
  if (!sourceRef?.roomId || !sourceRef.workOrderId || !target.hostId
    || (target.workspacePath && !target.workspaceId)) return false;
  const access = (actor, session) => canMemberAccessSession(actor, session, nodeMap.get(session.hostId), nodeMap);
  const targetNode = nodeMap.get(target.hostId);
  if (targetNode?.enabled === false || !access(member, target)) return false;
  const seen = new Set();
  for (let ref = sourceRef; ref;) {
    const key = `${ref.roomId}/${ref.workOrderId}`;
    if (seen.has(key) || seen.size >= 32) return false;
    seen.add(key);
    const [order, room] = await Promise.all([store.getWorkOrder(ref.roomId, ref.workOrderId), store.getSession(ref.roomId)]);
    if (!sameOrder(order, ref) || !room) return false;
    if (sameOrder(ref, sourceRef) && (order.stoppedAt || (replacement && order.continuationReservation
      && !sameOrder(order.continuationReservation.replacement, replacement)))) return false;
    const creatorId = Object.hasOwn(order, 'createdBy') ? order.createdBy?.memberId : room.memberId;
    const creator = creatorId === member.memberId ? member : findMemberById(creatorId);
    if (!creator || !access(member, room) || !access(creator, room) || !access(creator, target)) return false;
    if (!await canAccessWorkOrderTargets(store, member, order, nodeMap)
      || (creator !== member && !await canAccessWorkOrderTargets(store, creator, order, nodeMap))) return false;
    ref = order.continuationOf || (rootRef && !seen.has(`${rootRef.roomId}/${rootRef.workOrderId}`) ? rootRef : null);
  }
  return true;
}

module.exports = { sameOrder, reserveWorkOrderContinuation, canAccessContinuation, canAccessWorkOrderTargets };
