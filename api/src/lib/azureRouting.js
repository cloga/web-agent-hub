'use strict';

const { findMemberById } = require('./auth');
const { EVENT_TYPES } = require('./protocol');
const { isValidProfileId, normalizeRepo, parseAzureOverride, resolveAzureBindingForRepo, uuid } = require('./azureAuth');
const preparedEnvelopes = new WeakSet();

function cleanContext(raw) {
  if (!raw || !isValidProfileId(raw.profileId)) return null;
  return {
    profileId: raw.profileId,
    ...(uuid(raw.subscriptionId) ? { subscriptionId: uuid(raw.subscriptionId) } : {}),
    ...(uuid(raw.tenantId) ? { tenantId: uuid(raw.tenantId) } : {}),
  };
}
function parseFrozenAzureContext(raw) {
  if (raw === null) return null;
  const context = cleanContext(raw);
  if (!context || (raw.subscriptionId != null && !context.subscriptionId) || (raw.tenantId != null && !context.tenantId)) {
    throw Object.assign(new Error('The stored work-order Azure selection is invalid.'), { code: 'invalid_azure_config' });
  }
  return context;
}

function frozenWorkOrderAzureContext(order, hostId) {
  const nodes = order.configSnapshot?.nodes || {};
  const targets = order.targetHostIds || Object.keys(nodes);
  const node = nodes[hostId] || (targets.length === 1 ? nodes[targets[0]] : null);
  if (node?.azureContext !== undefined) return parseFrozenAzureContext(node.azureContext);
  const spec = order.queuedDispatchSpec;
  if (spec?.azureContext !== undefined) return parseFrozenAzureContext(spec.azureContext);
  for (const fields of [spec, order.configSnapshot, order]) {
    if (!fields) continue;
    const { azureProfileId, azureSubscriptionId } = parseAzureOverride(fields);
    if (azureProfileId) return cleanContext({ profileId: azureProfileId, subscriptionId: azureSubscriptionId });
  }
  // An execution snapshot without a profile froze an unbound route. Unrouted legacy orders have no snapshot.
  return node ? null : undefined;
}

function ownsWorkOrderAzure(member, room, order) {
  return member.role === 'owner' && room?.memberId === member.memberId
    && (!Object.hasOwn(order, 'createdBy') || order.createdBy?.memberId === member.memberId);
}

async function contextForSession(store, session, hostId, payload = {}, visited = new Set()) {
  const member = findMemberById(session && session.memberId);
  if (!member || member.role !== 'owner') return null;
  if (session.sessionId) {
    if (visited.has(session.sessionId)) return null;
    visited.add(session.sessionId);
  }
  // Only execution sessions freeze resolved bindings; ordinary sessions resolve each new dispatch.
  if (session.workOrderId) return cleanContext(session.azureContext);
  const override = cleanContext({ profileId: session.azureProfileId, subscriptionId: session.azureSubscriptionId });
  if (override) return override;
  const parentId = session.workOrderRoomId || session.sourceSessionId;
  let parent = null;
  if (parentId && parentId !== session.sessionId) {
    parent = await store.getSession(parentId);
    if (!parent || parent.memberId !== member.memberId) parent = null;
  }
  // The target's primary workspace git.repo is authoritative, not a client-supplied path.
  const host = hostId && typeof store.listHosts === 'function'
    ? (await store.listHosts()).find((item) => item.hostId === hostId) : null;
  const tree = host && Array.isArray(host.workspaceTree) ? host.workspaceTree : [];
  const workspaceId = payload.workspaceId || session.workspaceId;
  const workspacePath = payload.workspacePath || session.workspacePath;
  const workspace = tree.find((ws) => (workspaceId && ws.workspaceId === workspaceId)
    || (workspacePath && ws.path === workspacePath)) || (!workspaceId && !workspacePath ? tree[0] : null);
  const project = session.projectRepo || (parent && parent.projectRepo);
  const repo = normalizeRepo((workspace && workspace.git && workspace.git.repo) || '')
    || normalizeRepo(typeof project === 'string' ? project : project && project.repo);
  if (!repo) return parent ? contextForSession(store, { ...parent, azureProfileId: null }, parent.hostId, {}, visited) : null;
  const config = await store.getAzureConfig(member.memberId);
  return resolveAzureBindingForRepo(config, repo);
}
async function initializeSessionAzureContext(store, session) {
  const context = await contextForSession(store, session, session.hostId);
  if (context) session.azureContext = context;
  else delete session.azureContext;
  return session;
}
async function prepareAzureEnvelope(store, hostId, envelope) {
  if (!envelope || ![EVENT_TYPES.TURN_START, EVENT_TYPES.ROOM_WORK_ORDER].includes(envelope.type)) return envelope;
  // Dispatch, durable enqueue and WebPubSub share one snapshot even if settings change mid-send.
  if (preparedEnvelopes.has(envelope)) return envelope;
  const payload = { ...(envelope.payload || {}) };
  delete payload.azureContext;
  delete payload.azureProfileId;
  delete payload.azureSubscriptionId;
  const sessionId = envelope.sessionId || payload.sessionId;
  const session = sessionId ? await store.getSession(sessionId) : null;
  // Re-check the actual actor as well as the persisted session owner, including dispatch/resume.
  const actorId = payload.member && payload.member.memberId;
  const actor = actorId ? findMemberById(actorId) : null;
  if (session && (!actorId || (actor && actor.role === 'owner' && actor.memberId === session.memberId))) {
    let targetSession = session;
    if (envelope.type === EVENT_TYPES.ROOM_WORK_ORDER && payload.workOrder && payload.workOrder.workOrderId) {
      const work = await store.getWorkOrder(session.sessionId, payload.workOrder.workOrderId);
      if (work) {
        const creator = work.createdBy && findMemberById(work.createdBy.memberId);
        const node = (work.nodes || {})[hostId];
        const execution = node ? await store.getSession(node.execSessionId) : null;
        if (work.createdBy && (!creator || creator.role !== 'owner' || creator.memberId !== session.memberId)) targetSession = null;
        else if (execution && (execution.memberId !== session.memberId || execution.hostId !== hostId)) targetSession = null;
        else if (execution) targetSession = execution;
        else if (work.configSnapshot) {
          const snapshots = Object.values(work.configSnapshot.nodes || {});
          const snapshot = (work.configSnapshot.nodes || {})[hostId]
            || snapshots.find((item) => item && item.hostId === hostId);
          targetSession = {
            ...session, workOrderId: work.workOrderId,
            azureContext: cleanContext(snapshot && snapshot.azureContext),
          };
        }
      }
    }
    const context = targetSession ? await contextForSession(store, targetSession, hostId || targetSession.hostId, payload) : null;
    if (context) payload.azureContext = context;
  }
  const prepared = { ...envelope, payload };
  preparedEnvelopes.add(prepared);
  return prepared;
}

async function authorizeStoredAzureEnvelope(store, envelope) {
  if (!envelope || ![EVENT_TYPES.TURN_START, EVENT_TYPES.ROOM_WORK_ORDER].includes(envelope.type)) return envelope;
  const payload = { ...(envelope.payload || {}) };
  const context = cleanContext(payload.azureContext);
  delete payload.azureContext;
  delete payload.azureProfileId;
  delete payload.azureSubscriptionId;
  const session = envelope.sessionId ? await store.getSession(envelope.sessionId) : null;
  const owner = session && findMemberById(session.memberId);
  const actorId = payload.member && payload.member.memberId;
  if (context && owner && owner.role === 'owner' && (!actorId || actorId === owner.memberId)) payload.azureContext = context;
  return { ...envelope, payload };
}

module.exports = {
  cleanContext, contextForSession, initializeSessionAzureContext, prepareAzureEnvelope,
  authorizeStoredAzureEnvelope, frozenWorkOrderAzureContext, ownsWorkOrderAzure,
};
