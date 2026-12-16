'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest, canMemberAccessSession, canMemberAccessAgentNode } = require('../lib/auth');
const { getStore } = require('../lib/store');
const { INTERNAL_SUPER_MASTER_ROLES, mapWithConcurrency } = require('../lib/storeShared');
const { isInternalWorkOrder } = require('../lib/workOrderInbox');
const { COLUMNS, issueLinkKey, scopeRepo, aggregateDeliveryTargets, parseCursor, serializeDeliveryBoard } = require('../lib/deliveryBoard');

const headers = { 'Cache-Control': 'no-store' };
const reply = (status, code, error) => ({ status, headers, jsonBody: { code, error } });
const unauthorized = () => reply(401, 'UNAUTHORIZED', 'Unauthorized');

async function boardScope(store, member) {
  const [nodes, sessions] = await Promise.all([
    store.listAgentNodes({ strict: true }), store.listSessionsForMember(member.memberId, member.role === 'owner'),
  ]);
  const nodeMap = new Map(nodes.map((node) => [node.agentId, node]));
  const access = (hostId, workspaceId) => {
    const node = nodeMap.get(hostId);
    return canMemberAccessAgentNode(member, hostId, node)
      && (member.role === 'owner' || !node?.hiddenWorkspaces?.[member.memberId]?.includes(workspaceId));
  };
  const owners = sessions.filter((session) => (session.kind === 'room' || session.isSuperMaster)
    && !INTERNAL_SUPER_MASTER_ROLES.includes(session.sessionRole)
    && (member.role === 'owner' || session.memberId === member.memberId)
    && canMemberAccessSession(member, session, nodeMap.get(session.hostId), nodeMap)
    && (session.kind !== 'room' || (session.participants || []).every((id) => {
      const config = session.participantConfigs?.[id];
      return access(config?.hostId || id, config?.workspaceId);
    })));
  return {
    owners: new Map(owners.map((session) => [session.sessionId, scopeRepo(session.projectRepo)])),
    allows: (order) => !order.internal && !isInternalWorkOrder(order)
      && order.targets.every(([hostId, workspaces]) => access(hostId)
        && (member.role === 'owner' || workspaces.every((id) => id != null && access(hostId, id)))),
  };
}

async function readBoard(store, member, request, now) {
  const scope = await boardScope(store, member);
  const rooms = [...scope.owners.keys()];
  let lists;
  for (let attempt = 0; attempt < 3 && !lists; attempt++) {
    const source = await store.getWorkOrderLedgerSources(rooms, { tableOnly: true });
    lists = await source.load();
  }
  if (!lists) throw new Error('Delivery board sources changed while reading work orders.');
  const records = [];
  for (const [index, list] of lists.entries()) {
    const roomId = rooms[index];
    const sessionRepo = scope.owners.get(roomId);
    for (const order of list) {
      if (!order || !order.workOrderId || order.roomId !== roomId) {
        throw new Error('Delivery board source has no usable Table summary.');
      }
      if (scope.allows(order)) records.push({ order, sessionRepo });
    }
  }
  const repos = new Set(records.map(({ order, sessionRepo }) => scopeRepo(order.boundRepo) || sessionRepo).filter(Boolean));
  const links = await mapWithConcurrency([...repos], 8, (repo) => store.listPublishedWorkOrderIssueLinks(repo));
  const linksByOrder = new Map(links.flat().map((link) => [issueLinkKey(link.issue.repo, link), link]));

  // Do not serve cached visibility or let a long cold read outlive a revocation.
  const current = authenticateMemberRequest(request);
  if (!current || current.memberId !== member.memberId || current.role !== member.role) return null;
  const fresh = await boardScope(store, current);
  const visible = records.filter(({ order, sessionRepo }) =>
    fresh.owners.get(order.roomId) === sessionRepo && fresh.allows(order));
  return aggregateDeliveryTargets(visible, linksByOrder, now);
}

async function handleDeliveryBoard(request, context) {
  try {
    const member = authenticateMemberRequest(request);
    if (!member) return unauthorized();
    const params = new URL(request.url).searchParams;
    const rawCursor = params.get('cursor');
    const cursor = parseCursor(rawCursor);
    const column = params.get('column');
    if ((rawCursor !== null && !cursor) || (column !== null && (!COLUMNS.includes(column) || column !== cursor?.column))
      || params.getAll('column').length > 1 || params.getAll('cursor').length > 1) {
      return reply(400, 'INVALID_DELIVERY_BOARD_CURSOR', 'Supply a valid cursor for the requested column.');
    }
    const now = Date.now();
    const columns = await readBoard(getStore(), member, request, now);
    if (!columns) return unauthorized();
    const body = serializeDeliveryBoard(columns, { member, now, cursor });
    if (!body) return reply(409, 'DELIVERY_BOARD_CHANGED', 'Refresh the delivery board before paging.');
    return { status: 200, headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' }, body };
  } catch (error) {
    context?.error?.('Delivery board unavailable', error);
    return reply(503, 'DELIVERY_BOARD_UNAVAILABLE', 'Delivery board unavailable. Retry the request.');
  }
}

app.http('super-master-delivery-board', {
  route: 'super-master/delivery-board',
  methods: ['GET'],
  authLevel: 'anonymous',
  handler: handleDeliveryBoard,
});

module.exports = { handleDeliveryBoard };
