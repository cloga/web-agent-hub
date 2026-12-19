'use strict';

const { canMemberAccessSession, findMemberById } = require('./auth');
const { ROLES } = require('./protocol');

const sameOrder = (a, b) => Boolean(a && b && a.roomId === b.roomId && a.workOrderId === b.workOrderId);

const denied = (reason) => ({ ok: false, reason });

function continuationSourceState(source, replacement, {
  allowStoppedSource = false, reservationKey, requireReservation = false,
} = {}) {
  if (source.stoppedAt && !allowStoppedSource) return denied('stopped');
  if (source.supersededBy && !sameOrder(source.supersededBy, replacement)) return denied('superseded');
  const reservation = source.continuationReservation;
  if ((reservation && (!reservationKey || reservation.key !== reservationKey) && !sameOrder(reservation.replacement, replacement))
    || (requireReservation && !sameOrder(reservation?.replacement, replacement) && !sameOrder(source.supersededBy, replacement))) {
    return denied('in_progress');
  }
  return { ok: true };
}

async function reserveWorkOrderContinuation(store, source, key, replacement, authorize = () => true, options) {
  const { result } = await store.mutateWorkOrder(source.roomId, source.workOrderId, (latest) => {
    const state = continuationSourceState(latest, null, { ...options, reservationKey: key });
    if (!state.ok) return { abort: true, result: state };
    if (!authorize(latest)) return { abort: true, result: denied('revoked') };
    const existing = latest.continuationReservation;
    if (existing) return { abort: true, result: { ok: true, replacement: existing.replacement } };
    return { patch: { continuationReservation: { key, replacement } }, result: { ok: true, replacement } };
  });
  return result || denied('not_found');
}

function explicitContinuationAccess(order) {
  return order.explicitContinuation === true && !order.automationMeta
    ? { allowStoppedSource: true, requireReservation: true }
    : {};
}

async function canAccessWorkOrderTargets(store, member, order, nodeMap) {
  const spec = order.queuedDispatchSpec;
  const targets = new Set([...(order.targetHostIds || []), ...Object.keys(order.nodes || {}),
    ...Object.keys(order.configSnapshot?.nodes || {}), order.targetHostId, spec?.targetHostId].filter(Boolean));
  if (!targets.size) {
    // The shortlist is an execution scope, not an assignment or a grant to manage the order.
    const lateBound = order.singleDeliveryExecutor === true
      || (Array.isArray(spec?.candidateHostIds) && spec.candidateHostIds.length > 0);
    const unassignedState = order.status === 'queued_blocked' || order.stoppedAt
      || ['blocked', 'cancelled', 'canceled', 'stopped'].includes(order.status);
    if (!member || order.dequeuedAt || !lateBound || !unassignedState) return false;
    const room = await store.getSession(order.roomId);
    return Boolean(room && (member.role === ROLES.OWNER || member.memberId === room.memberId
      || member.memberId === order.createdBy?.memberId)
      && canMemberAccessSession(member, room, nodeMap.get(room.hostId), nodeMap));
  }
  for (const hostId of targets) {
    const frozen = order.configSnapshot?.nodes?.[hostId];
    const node = order.nodes?.[hostId];
    let workspaceId = frozen?.workspaceId || node?.workspaceId || (spec?.targetHostId === hostId ? spec.workspaceId : '');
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

async function evaluateContinuationLineage(store, member, sourceRef, rootRef, nodeMap, { target, targetRoom, env } = {}) {
  if (!sourceRef?.roomId || !sourceRef.workOrderId) return denied('not_found');
  if (!member) return denied('forbidden');
  const access = (actor, session) => canMemberAccessSession(actor, session, nodeMap.get(session.hostId), nodeMap);
  const seen = new Set();
  let source;
  for (let ref = sourceRef; ref;) {
    const key = `${ref.roomId}/${ref.workOrderId}`;
    if (seen.has(key) || seen.size >= 32) return denied('not_found');
    seen.add(key);
    const [order, room] = await Promise.all([store.getWorkOrder(ref.roomId, ref.workOrderId), store.getSession(ref.roomId)]);
    if (!room || !access(member, room)) return denied('forbidden');
    if (!sameOrder(order, ref)) return denied('not_found');
    if (sameOrder(ref, sourceRef)) source = order;
    const creatorId = Object.hasOwn(order, 'createdBy') ? order.createdBy?.memberId : room.memberId;
    const creator = creatorId === member.memberId ? member : findMemberById(creatorId, env);
    if (!creator || !access(creator, room) || (target && !access(creator, target))
      || (targetRoom && !access(creator, targetRoom))) return denied('forbidden');
    if (!await canAccessWorkOrderTargets(store, member, order, nodeMap)
      || (creator !== member && !await canAccessWorkOrderTargets(store, creator, order, nodeMap))) return denied('forbidden');
    ref = order.continuationOf || (rootRef && !seen.has(`${rootRef.roomId}/${rootRef.workOrderId}`) ? rootRef : null);
  }
  return { ok: true, sourceOrder: source };
}

async function evaluateContinuationAccess(store, member, sourceRef, rootRef, target, nodeMap, replacement = null, options) {
  if (!sourceRef?.roomId || !sourceRef.workOrderId) return denied('not_found');
  if (!member || !target.hostId || (target.workspacePath && !target.workspaceId)) return denied('forbidden');
  const access = (session) => canMemberAccessSession(member, session, nodeMap.get(session.hostId), nodeMap);
  if (nodeMap.get(target.hostId)?.enabled === false || !access(target)) return denied('forbidden');
  const targetRoomId = options?.targetRoomId;
  const targetRoom = targetRoomId && await store.getSession(targetRoomId);
  if (targetRoomId && (!targetRoom || !access(targetRoom))) return denied('forbidden');
  const lineage = await evaluateContinuationLineage(store, member, sourceRef, rootRef, nodeMap, { target, targetRoom, env: options?.env });
  if (!lineage.ok) return lineage;
  const state = continuationSourceState(lineage.sourceOrder, replacement, options);
  return state.ok ? { ...state, sourceOrder: lineage.sourceOrder } : state;
}

async function canAccessContinuation(...args) {
  return (await evaluateContinuationAccess(...args)).ok;
}

module.exports = {
  sameOrder, reserveWorkOrderContinuation, evaluateContinuationAccess, evaluateContinuationLineage, canAccessContinuation,
  canAccessWorkOrderTargets, explicitContinuationAccess,
};
