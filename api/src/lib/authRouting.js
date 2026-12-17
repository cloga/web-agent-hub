'use strict';

const { findMemberById, canMemberAccessAgentNode } = require('./auth');
const { EVENT_TYPES } = require('./protocol');
const { prepareAzureEnvelope, authorizeStoredAzureEnvelope } = require('./azureRouting');
const { normalizeRepo, resolveGithubBindingForRepo } = require('./githubAuth');
const { isAdoGitHost, parseAdoGitRepo } = require('./adoGit.cjs');
const prepared = new WeakMap();
const routed = (envelope) => envelope && [EVENT_TYPES.TURN_START, EVENT_TYPES.ROOM_WORK_ORDER].includes(envelope.type);

async function githubRepoForSession(store, session, payload, host) {
  if (session.sessionRole === 'super_master_verifier' && payload.projectRepo?.repo) {
    const order = await store.getWorkOrder(session.targetWorkOrderRoomId, session.targetWorkOrderId);
    if (!order || order.verificationRunId !== session.verificationRunId || order.verifierSessionId !== session.sessionId
      || order.verifierHostId !== session.hostId || !['preparing', 'verifying'].includes(order.verificationStatus)) return null;
    // An isolated verifier without a matching checkout must not inherit the host's first workspace profile.
    const delegated = require('./superMasterVerifier').delegatedReviewBase(order);
    if (!delegated || delegated.repo !== payload.projectRepo.repo) return null;
    return { repo: delegated.repo, repoHost: 'github.com' };
  }
  const workspaceId = payload.workspaceId || session.workspaceId;
  const workspacePath = payload.workspacePath || session.workspacePath;
  const superMaster = session.sessionRole === 'super_master' || (session.isSuperMaster && !session.sessionRole);
  if (superMaster && !workspaceId && !workspacePath && !session.projectRepo) return null;
  const tree = Array.isArray(host?.workspaceTree) ? host.workspaceTree : [];
  const workspace = tree.find((ws) => (workspaceId && ws.workspaceId === workspaceId)
    || (workspacePath && ws.path === workspacePath)) || (!superMaster && !workspaceId && !workspacePath ? tree[0] : null);
  if (isAdoGitHost(workspace?.git?.remoteHost) || parseAdoGitRepo(workspace?.git?.repo)) return null;
  let project = session.projectRepo;
  const parentId = session.workOrderRoomId || session.sourceSessionId;
  if (!project && parentId && parentId !== session.sessionId) {
    const parent = await store.getSession(parentId);
    if (parent?.memberId === session.memberId) project = parent.projectRepo;
  }
  const workspaceRepo = normalizeRepo(workspace?.git?.repo);
  const repo = workspaceRepo || normalizeRepo(typeof project === 'string' ? project : project?.repo);
  if (!repo) return null;
  // Canonical project repos use two segments only for GitHub.com.
  return { repo, repoHost: workspace?.git?.remoteHost || (workspaceRepo ? '' : 'github.com') };
}

async function githubContextForSession(store, session, hostId, payload) {
  const member = session && findMemberById(session.memberId);
  if (!member || member.role !== 'owner' || session.kind === 'room' || session.hostId !== hostId) return null;
  const [node, hosts] = await Promise.all([store.getAgentNode(hostId), store.listHosts()]);
  const host = hosts.find((item) => item.hostId === hostId);
  if ((!node && !host) || (node && (node.enabled === false || node.disabled === true))
    || !canMemberAccessAgentNode(member, hostId, node)) return null;
  const target = await githubRepoForSession(store, session, payload, host);
  if (!target) return null;
  const { repo, repoHost } = target;
  const binding = resolveGithubBindingForRepo(await store.getGithubConfig(member.memberId), repo,
    repoHost === 'github.com' ? host?.githubAuth : null);
  return binding ? { ...binding, repo } : null;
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
  if (envelope.type === EVENT_TYPES.TURN_START && session
    && (!envelope.hostId || envelope.hostId === hostId)
    && (!actorId || (actor?.role === 'owner' && actor.memberId === session.memberId))) {
    const context = await githubContextForSession(store, session, hostId, payload);
    // A queued task cannot silently switch accounts after an owner changes its binding.
    if (context && (!stored || (previous?.profileId === context.profileId && previous?.repo === context.repo
      && previous?.personal === context.personal))) {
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

module.exports = { prepareHostEnvelope, authorizeStoredHostEnvelope };
