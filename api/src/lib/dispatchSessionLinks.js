'use strict';

const { canMemberAccessSession, findMemberById } = require('./auth');
const { callbackMessageId } = require('./callbackReceipts');
const { EVENT_TYPES, PROJECT_COORDINATOR_ROLE, buildEnvelope, memberGroup } = require('./protocol');
const { loadNodeAndHostMaps } = require('./roomParticipants');
const { canMemberAccessSessionRecord } = require('./workOrderVisibility');
const { getHumanDecisionForMember } = require('./humanDecisions');
const { isInternalWorkOrder } = require('./workOrderInbox');
const { MAX_ROLLOVER_HOPS, READONLY_INTERNAL_ROLES, matchesRolloverLineage } = require('./sessionRolloverLineage');

const MAX_LINKS = 16;
const MAX_ORDER_HOPS = 16;

const isCoordinator = (session) => session && !session.hidden && !READONLY_INTERNAL_ROLES.has(session.sessionRole)
  && (session.isSuperMaster || session.sessionRole === PROJECT_COORDINATOR_ROLE);
const ownerOf = (order) => order.createdBy?.memberId || '';
const repoOf = (order) => String(order.configSnapshot?.projectRepo?.repo || order.projectRepo?.repo || '').toLowerCase();
const sameOrderScope = (a, b) => (a.projectId || '') === (b.projectId || '')
  && (!ownerOf(a) || !ownerOf(b) || ownerOf(a) === ownerOf(b))
  && (!repoOf(a) || !repoOf(b) || repoOf(a) === repoOf(b));
const hasExecution = (order) => order.status !== 'queued_blocked'
  && Object.values(order.nodes || {}).some((node) => node?.execSessionId);

const orderKey = (roomId, workOrderId) => `${roomId}/${workOrderId}`;

function buildLedger(snapshots, memberId) {
  const byRef = new Map();
  for (const { roomId, orders } of snapshots) {
    for (const order of orders) {
      if (order?.workOrderId && order.roomId === roomId
        && (!ownerOf(order) || ownerOf(order) === memberId) && !isInternalWorkOrder(order)) {
        byRef.set(orderKey(roomId, order.workOrderId), order);
      }
    }
  }
  const successors = new Map();
  const add = (parent, child) => {
    if (!parent || !child || parent === child || !sameOrderScope(parent, child)) return;
    if (!successors.has(parent)) successors.set(parent, new Set());
    successors.get(parent).add(child);
  };
  const lookup = (ref) => ref && byRef.get(orderKey(ref.roomId, ref.workOrderId));
  for (const order of byRef.values()) {
    add(order.continuationOf ? lookup(order.continuationOf) : lookup(order.pivotRoot), order);
    add(order, order.supersededBy ? lookup(order.supersededBy) : byRef.get(orderKey(order.roomId, order.supersededByWorkOrderId)));
  }
  return { byRef, successors };
}

function finalExecutions(anchor, successors, initialNodes) {
  const visiting = new Set();
  const memo = new Map();
  function visit(order, depth) {
    if (depth > MAX_ORDER_HOPS || visiting.has(order)) return null;
    if (memo.has(order)) return memo.get(order);
    visiting.add(order);
    const children = [...(successors.get(order) || [])].filter((child) => sameOrderScope(anchor, child))
      .map((child) => visit(child, depth + 1));
    const reached = children.filter(Boolean).flat();
    const current = reached.length ? [...new Set(reached)] : children.includes(null) ? null : hasExecution(order)
      ? [{ order, nodes: order === anchor && initialNodes ? initialNodes : Object.values(order.nodes) }] : [];
    visiting.delete(order);
    memo.set(order, current);
    return current;
  }
  return visit(anchor, 0) || [];
}

function withoutDispatchSessionLinks(message) {
  if (!message.dispatchedSessions && !message.dispatchDecisionId && !message.dispatchSourceMessageId) return message;
  const { dispatchedSessions, dispatchDecisionId, dispatchSourceMessageId, ...clean } = message;
  return clean;
}

async function withDispatchSessionLinks(record, resolve, { includeEmpty = false } = {}) {
  const { dispatchedSessions: _ignored, ...base } = record || {};
  try {
    const dispatchedSessions = await resolve();
    return includeEmpty || dispatchedSessions.length ? { ...base, dispatchedSessions } : base;
  } catch (error) {
    console.warn('[dispatch-session-links] Could not resolve receipt targets:', error.message);
    return includeEmpty ? { ...base, dispatchedSessions: [] } : base;
  }
}

function workOrderReference(message) {
  return [message.superMasterVerificationMeta, message.workOrderMeta, message.dispatchMeta]
    .find((ref) => ref?.workOrderId && (ref === message.superMasterVerificationMeta || message.role === 'system'));
}

function isDispatchSessionReceipt(session, message) {
  return Boolean(!message.hidden && (message.dispatchedSessions || message.dispatchDecisionId || workOrderReference(message)
    || (message.role === 'assistant' && (message.messageId?.startsWith('m_chh_cb_')
      || (isCoordinator(session) && message.turnId)))));
}

function createDispatchSessionLinkResolver(store, member, { nodeMap, hostMap, hostId, abortSignal } = {}) {
  const sessions = new Map();
  const ledgers = new Map();
  const snapshots = new Map();
  let maps;
  const getSession = (id) => {
    if (!id) return null;
    if (!sessions.has(id)) sessions.set(id, store.getSession(id));
    return sessions.get(id);
  };
  const getMaps = () => maps ||= (nodeMap ? Promise.resolve({ nodeMap, hostMap }) : loadNodeAndHostMaps(store));
  const access = (session, nodes) => Boolean(member?.memberId && session && !session.hidden
    && !READONLY_INTERNAL_ROLES.has(session.sessionRole) && canMemberAccessSessionRecord(member, session, nodes)
    && canMemberAccessSession(member, session, nodes.get(session.hostId) || null, nodes));

  async function readLedger(session) {
    const { nodeMap: nodes } = await getMaps();
    if (!access(session, nodes)) return null;
    const phaseIds = new Set([session.sessionId]);
    let phase = session;
    while (isCoordinator(phase) && phase.memberId === member.memberId && phaseIds.size <= MAX_ROLLOVER_HOPS) {
      const nextId = phase.nextSessionId || phase.rolloverTargetId;
      if (!nextId || phaseIds.has(nextId)) break;
      const next = await getSession(nextId);
      if (!matchesRolloverLineage(session, next) || !access(next, nodes)) break;
      phaseIds.add(nextId);
      phase = next;
    }
    const signal = abortSignal || AbortSignal.timeout(4000);
    const rooms = await Promise.all([...phaseIds].map((roomId) => {
      if (!snapshots.has(roomId)) {
        snapshots.set(roomId, store.listWorkOrders(roomId, 200, { includeAll: true, abortSignal: signal })
          .then((orders) => ({ roomId, orders })));
      }
      return snapshots.get(roomId);
    }));
    return buildLedger(rooms, member.memberId);
  }

  function getLedger(session) {
    if (!member?.memberId || !session || typeof store.listWorkOrders !== 'function') return null;
    if (!ledgers.has(session.sessionId)) ledgers.set(session.sessionId, readLedger(session));
    return ledgers.get(session.sessionId);
  }

  async function liveTarget(node, order) {
    const { nodeMap: nodes, hostMap: hosts } = await getMaps();
    const origin = await getSession(node?.execSessionId);
    if (!origin || origin.hostId !== node.hostId
      || (origin.workOrderId && origin.workOrderId !== order.workOrderId)
      || (origin.workOrderRoomId && origin.workOrderRoomId !== order.roomId)) return null;
    let target = origin;
    const visited = new Set();
    for (let hop = 0; hop <= MAX_ROLLOVER_HOPS; hop += 1) {
      if (visited.has(target.sessionId) || target.memberId !== member.memberId || !access(target, nodes)) return null;
      visited.add(target.sessionId);
      const nextId = target.nextSessionId || target.rolloverTargetId;
      if (!nextId) {
        if (target.archivedAt || (hostId && target.hostId !== hostId)) return null;
        const { sessionId } = target;
        return {
          sessionId, title: target.title || order.title || sessionId, hostId: target.hostId,
          hostName: nodes.get(target.hostId)?.displayName || hosts?.get(target.hostId)?.displayName
            || (target.hostId === node.hostId && node.displayName) || target.hostId,
          workOrderId: order.workOrderId, roomId: order.roomId, status: node.status || order.status || '',
          href: `/?session=${encodeURIComponent(sessionId)}`,
        };
      }
      if (hop === MAX_ROLLOVER_HOPS) return null;
      const next = await getSession(nextId);
      if (!matchesRolloverLineage(origin, next)) return null;
      target = next;
    }
    return null;
  }

  async function linksFor(anchors, ledger) {
    const result = new Map();
    for (const { order: anchor, nodes: initialNodes } of anchors) {
      for (const { order, nodes } of finalExecutions(anchor, ledger.successors, initialNodes)) {
        for (const node of nodes) {
          const link = node?.execSessionId && await liveTarget(node, order);
          if (!link) continue;
          const key = `${link.workOrderId}/${link.sessionId}`;
          if (!result.has(key)) result.set(key, link);
          if (result.size === MAX_LINKS) return [...result.values()];
        }
      }
    }
    return [...result.values()];
  }

  async function forTurn(session, turnIds, sourceMessageIds = []) {
    if (!isCoordinator(session) || session.memberId !== member?.memberId) return [];
    const turns = new Set(turnIds.filter(Boolean));
    const messages = new Set([...turns].map((id) => `m_${id}`).concat(sourceMessageIds.filter(Boolean)));
    if (!messages.size) return [];
    const ledger = await getLedger(session);
    if (!ledger) return [];
    const anchors = [];
    for (const order of ledger.byRef.values()) {
      if (order.roomId !== session.sessionId) continue;
      if (turns.has(order.sourceTurnId) || messages.has(order.sourceMessageId)) {
        anchors.push({ order });
      } else {
        const matched = (order.appends || []).filter((append) => messages.has(append?.sourceMessageId));
        if (matched.length) anchors.push({ order, nodes: matched.map((append) => ({
          hostId: append.targetHostId, execSessionId: append.execSessionId, status: append.status,
        })) });
      }
    }
    return linksFor(anchors, ledger);
  }

  async function forOrder(roomId, workOrderId, knownOrder = null) {
    if (!roomId || !workOrderId || !member?.memberId) return [];
    if (knownOrder && knownOrder.workOrderId === workOrderId && knownOrder.roomId === roomId) {
      return linksFor([{ order: knownOrder }], { successors: new Map() });
    }
    const ledger = await getLedger(await getSession(roomId));
    const order = ledger?.byRef.get(orderKey(roomId, workOrderId));
    return order ? linksFor([{ order }], ledger) : [];
  }

  async function forHandoff(source, receipt) {
    if (!receipt || receipt.scope !== 'action' || source?.memberId !== member?.memberId) return [];
    const { nodeMap: nodes } = await getMaps();
    if (!access(source, nodes)) return [];
    return forTurn(await getSession(receipt.chiefSessionId), [receipt.handoffTurnId]);
  }

  async function forDecision(item) {
    if (!item || (item.memberId && item.memberId !== member?.memberId)) return [];
    if (item.workOrderId) return forOrder(item.workOrderRoomId || item.workOrderSessionId || item.sourceSessionId, item.workOrderId);
    if (!item.chiefHandoffRunId && !item.sourceTurnId && !item.sourceMessageId) return [];
    const source = item.sourceSessionId && await getSession(item.sourceSessionId);
    if (item.chiefHandoffRunId) {
      if (!source || typeof store.getSuperMasterRun !== 'function') return [];
      const run = await store.getSuperMasterRun(item.chiefHandoffRunId);
      if (run?.memberId !== member.memberId || run.sourceSessionId !== source.sessionId || !run.handoffTurnId) return [];
      return forHandoff(source, source.chiefHandoffs?.find((receipt) => receipt.handoffTurnId === run.handoffTurnId
        && receipt.chiefSessionId === run.chiefSessionId));
    }
    return forTurn(source, [item.sourceTurnId], [item.sourceMessageId]);
  }

  async function forMessage(session, message) {
    if (message.role === 'assistant' && message.messageId?.startsWith('m_chh_cb_')) {
      const receipt = session.chiefHandoffs?.find((entry) => entry.handoffTurnId
        && callbackMessageId('chief', entry.handoffTurnId) === message.messageId);
      return forHandoff(session, receipt);
    }
    if (message.dispatchDecisionId && typeof store.getHumanDecisions === 'function') {
      const lookup = await getHumanDecisionForMember(store, { member, decisionId: message.dispatchDecisionId });
      return lookup.ok ? forDecision(lookup.item) : [];
    }
    const ref = workOrderReference(message);
    if (ref) return forOrder(ref.roomId || session.sessionId, ref.workOrderId);
    return message.role === 'assistant' ? forTurn(session, [message.turnId, ...(message.steeredTurnIds || [])],
      [message.dispatchSourceMessageId]) : [];
  }

  return { forTurn, forOrder, forHandoff, forDecision, forMessage };
}

async function publishDispatchSessionMessage(send, session, message) {
  if (!message.dispatchedSessions?.length) return;
  await send({
    group: memberGroup(session.memberId),
    message: buildEnvelope(EVENT_TYPES.MESSAGE_CREATED, { message }, {
      sessionId: session.sessionId, hostId: message.hostId || session.hostId, turnId: message.turnId,
    }),
  }).catch((error) => console.warn('[dispatch-session-links] Could not publish receipt targets:', error.message));
}

async function enrichCoordinatorReply(store, session, message, sourceMessageId) {
  if (!isCoordinator(session) || message.hidden || message.role !== 'assistant' || !message.turnId) return message;
  const member = findMemberById(session.memberId);
  if (!member) return message;
  const entry = sourceMessageId ? { ...message, dispatchSourceMessageId: sourceMessageId } : message;
  const resolver = createDispatchSessionLinkResolver(store, member);
  return withDispatchSessionLinks(entry, () => resolver.forMessage(session, entry));
}

module.exports = {
  enrichCoordinatorReply, createDispatchSessionLinkResolver, publishDispatchSessionMessage,
  isDispatchSessionReceipt, withDispatchSessionLinks, withoutDispatchSessionLinks,
};
