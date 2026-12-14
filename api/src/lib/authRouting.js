'use strict';

const { findMemberById, canMemberAccessAgentNode } = require('./auth');
const { EVENT_TYPES } = require('./protocol');
const { prepareAzureEnvelope, authorizeStoredAzureEnvelope } = require('./azureRouting');
const { normalizeRepo, resolveGithubBindingForRepo } = require('./githubAuth');
const prepared = new WeakMap();
const routed = (envelope) => envelope && [EVENT_TYPES.TURN_START, EVENT_TYPES.TURN_MODEL_RECOVERY, EVENT_TYPES.ROOM_WORK_ORDER].includes(envelope.type);

async function githubContextForSession(store, session, hostId, payload, visited = new Set()) {
  const member = session && findMemberById(session.memberId);
  if (!member || member.role !== 'owner' || session.kind === 'room' || session.hostId !== hostId
    || visited.has(session.sessionId)) return null;
  visited.add(session.sessionId);
  const [node, hosts] = await Promise.all([store.getAgentNode(hostId), store.listHosts()]);
  const host = hosts.find((item) => item.hostId === hostId);
  if ((!node && !host) || (node && (node.enabled === false || node.disabled === true))
    || !canMemberAccessAgentNode(member, hostId, node)) return null;
  const workspaceId = payload.workspaceId || session.workspaceId;
  const workspacePath = payload.workspacePath || session.workspacePath;
  const tree = Array.isArray(host?.workspaceTree) ? host.workspaceTree : [];
  const workspace = tree.find((ws) => (workspaceId && ws.workspaceId === workspaceId)
    || (workspacePath && ws.path === workspacePath)) || (!workspaceId && !workspacePath ? tree[0] : null);
  let project = session.projectRepo;
  const parentId = session.workOrderRoomId || session.sourceSessionId;
  if (!project && parentId && !visited.has(parentId)) {
    const parent = await store.getSession(parentId);
    if (parent?.memberId === member.memberId) project = parent.projectRepo;
  }
  const repo = normalizeRepo(workspace?.git?.repo)
    || normalizeRepo(typeof project === 'string' ? project : project?.repo);
  if (!repo) return null;
  const binding = resolveGithubBindingForRepo(await store.getGithubConfig(member.memberId), repo);
  return binding ? { profileId: binding.profileId, repo } : null;
}

async function projectGithubEnvelope(store, hostId, envelope, stored = false) {
  const payload = { ...(envelope.payload || {}) }, previous = payload.githubContext;
  delete payload.githubContext;
  delete payload.githubBindings;
  delete payload.githubProfileId;
  const sessionId = envelope.sessionId || payload.sessionId;
  const session = sessionId ? await store.getSession(sessionId) : null;
  const actorId = payload.member?.memberId;
  const actor = actorId ? findMemberById(actorId) : null;
  if ([EVENT_TYPES.TURN_START, EVENT_TYPES.TURN_MODEL_RECOVERY].includes(envelope.type) && session
    && (!envelope.hostId || envelope.hostId === hostId)
    && (!actorId || (actor?.role === 'owner' && actor.memberId === session.memberId))) {
    const context = await githubContextForSession(store, session, hostId, payload);
    // A queued task cannot silently switch accounts after an owner changes its binding.
    if (context && (!stored || (previous?.profileId === context.profileId && previous?.repo === context.repo))) {
      payload.githubContext = context;
      payload.githubBindings = { [context.repo]: context.profileId };
    }
  }
  return { ...envelope, payload };
}
async function prepareHostEnvelope(store, hostId, envelope) {
  if (!routed(envelope)) return envelope;
  const cached = prepared.get(envelope)?.get(hostId);
  if (cached) return cached;
  const azure = await prepareAzureEnvelope(store, hostId, envelope);
  const next = await projectGithubEnvelope(store, hostId, azure);
  const cache = prepared.get(envelope) || new Map();
  cache.set(hostId, next);
  prepared.set(envelope, cache);
  prepared.set(next, new Map([[hostId, next]]));
  return next;
}
async function authorizeStoredHostEnvelope(store, envelope, hostId = envelope?.hostId) {
  if (!routed(envelope)) return envelope;
  const azure = await authorizeStoredAzureEnvelope(store, envelope);
  return projectGithubEnvelope(store, hostId, azure, true);
}

function sameHostAuthBinding(before, after) {
  const { azureContext: a, githubContext: g } = before?.payload || {};
  const { azureContext: b, githubContext: h } = after?.payload || {};
  return a?.profileId === b?.profileId && a?.subscriptionId === b?.subscriptionId && a?.tenantId === b?.tenantId
    && g?.profileId === h?.profileId && g?.repo === h?.repo;
}

module.exports = { prepareHostEnvelope, authorizeStoredHostEnvelope, sameHostAuthBinding };
