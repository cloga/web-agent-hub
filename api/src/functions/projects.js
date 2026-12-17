'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { app } = require('@azure/functions');
const { authenticateMemberRequest, canMemberAccessSession, loadMembers } = require('../lib/auth');
const { isHostExecutionHealthy, isHostOnline } = require('../lib/hostCapacity');
const { normalizeGitRepoSpec } = require('../lib/groupChat');
const { PROJECT_COORDINATOR_ROLE, ROLES } = require('../lib/protocol');
const { loadNodeAndHostMaps } = require('../lib/roomParticipants');
const { getStore } = require('../lib/store');
const { mapWithConcurrency } = require('../lib/storeShared');
const {
  applyProjectInput, buildProjectOverview, isProjectWorkOrder, matchesCoordinator, matchingProjectWorkspaces,
  optionalResourceId, projectError, projectWorkspace, validateFields, validateProjectId,
} = require('../lib/projects');

const COORDINATOR_FIELDS = new Set(['sessionId', 'hostId']);
const reply = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });

async function readJson(request) {
  try {
    return await request.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw projectError(400, 'INVALID_PROJECT', 'Invalid JSON body.');
  }
}

function ownerRoute(handler) {
  return async (request, context) => {
    const member = authenticateMemberRequest(request);
    if (!member) return reply(401, { error: 'Unauthorized' });
    if (member.role !== ROLES.OWNER) return reply(403, { error: 'Forbidden' });
    try {
      return await handler(request, getStore(), member);
    } catch (error) {
      if (typeof error.code === 'string' && /^(INVALID_PROJECT|PROJECT_)/.test(error.code)
        && error.status >= 400 && error.status < 500) {
        return reply(error.status, { error: error.message, code: error.code });
      }
      context?.error('[projects] Request failed.', error.name);
      throw error;
    }
  };
}

async function getProject(request, store, member) {
  const project = await store.getProject(member.memberId, validateProjectId(request.params?.projectId));
  if (!project) throw projectError(404, 'PROJECT_NOT_FOUND', 'Project not found.');
  return project;
}

async function loadProjectHosts(store) {
  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  const hosts = [...hostMap.values()].flatMap((host) => {
    const node = nodeMap.get(host.hostId);
    if (node?.enabled === false || node?.disabled === true) return [];
    return [{ ...host, registered: Boolean(node), displayName: node?.displayName || host.displayName,
      adapterType: node?.adapterType || host.adapterType }];
  });
  return { hosts, nodeMap };
}

async function overview(store, project) {
  const ownerId = project.ownerMemberId;
  const [sessions, memories, { hosts }] = await Promise.all([
    store.listSessionsForMember(ownerId), store.listSuperMasterMemory(ownerId), loadProjectHosts(store),
  ]);
  const ledgerIds = sessions
    .filter((session) => session.kind === 'room' || (session.isSuperMaster && !session.hidden)
      || matchesCoordinator(project, session))
    .map((session) => session.sessionId);
  const orders = await mapWithConcurrency(ledgerIds, 4,
    (id) => store.listWorkOrders(id, 200, { includeAll: true, projection: 'summary' }));
  const matching = orders.flat().filter((order) => isProjectWorkOrder(project, order));
  const workOrders = (await mapWithConcurrency(matching, 4, (order) => order.createdBy?.memberId
    ? order : store.getWorkOrder(order.roomId, order.workOrderId)))
    .filter((order) => order && (!order.createdBy?.memberId || order.createdBy.memberId === ownerId));
  return buildProjectOverview({ project, sessions, workOrders, memories, hosts, nowMs: Date.now() });
}

const handleProjects = ownerRoute(async (request, store, member) => {
  if (request.method === 'GET') return reply(200, { projects: await store.listProjects(member.memberId) });
  const project = applyProjectInput(await readJson(request), {
    ownerMemberId: member.memberId, projectId: `proj_${randomUUID()}`, nowMs: Date.now(),
  });
  return reply(201, { project: await store.saveProject(member.memberId, project, { expected: null }) });
});

const handleProject = ownerRoute(async (request, store, member) => {
  const existing = await getProject(request, store, member);
  if (request.method === 'GET') return reply(200, await overview(store, existing));
  if (request.method === 'DELETE') {
    await store.deleteProject(member.memberId, existing.projectId, { expected: existing });
    return reply(200, { deleted: true, projectId: existing.projectId });
  }
  const project = applyProjectInput(await readJson(request), {
    ownerMemberId: member.memberId, projectId: existing.projectId, existing, nowMs: Date.now(),
  });
  return reply(200, { project: await store.saveProject(member.memberId, project, { expected: existing }) });
});

function ensureLinkable(session, project, hosts, nodeMap) {
  if (!session || session.memberId !== project.ownerMemberId) {
    throw projectError(404, 'PROJECT_SESSION_NOT_FOUND', 'Session not found.');
  }
  if (session.kind !== 'direct' || session.isSuperMaster || session.sessionRole || session.workOrderId
    || session.hidden || session.archivedAt || session.shared || session.allowPeerMessages
    || session.queueDispatch || session.queuedTurns?.length) {
    throw projectError(409, 'PROJECT_SESSION_UNAVAILABLE', 'Choose an idle, private direct session.');
  }
  const host = hosts.find((item) => item.hostId === session.hostId);
  const workspaces = matchingProjectWorkspaces(host, project.primaryRepo);
  if (!workspaces
    .some((workspace) => workspace.workspaceId === session.workspaceId && workspace.path === session.workspacePath)) {
    throw projectError(409, 'PROJECT_SESSION_REPO_MISMATCH', 'The session workspace does not match the primary repository.');
  }
  if (isHostOnline(host) && session.dshSessionId && workspaces.some((workspace) =>
    workspace.sessions?.some((chat) => chat.sessionId === session.dshSessionId && chat.busy))) {
    throw projectError(409, 'PROJECT_SESSION_UNAVAILABLE', 'Choose an idle, private direct session.');
  }
  // An existing direct session on a shared host may already have non-owner subscribers.
  if (loadMembers().some((member) => member.memberId !== project.ownerMemberId
    && canMemberAccessSession(member, session, nodeMap.get(session.hostId), nodeMap))) {
    throw projectError(409, 'PROJECT_SESSION_SHARED_HOST', 'Create a new coordinator on this host instead of linking a session visible to other members.');
  }
}

function coordinatorBound() {
  return projectError(409, 'PROJECT_COORDINATOR_BOUND', 'This Project already has a coordinator or a pending binding.');
}

async function reserveCoordinator(store, project, sessionId) {
  if (project.coordinatorSessionId === sessionId) return project;
  try {
    return await store.saveProject(project.ownerMemberId, {
      ...project, coordinatorSessionId: sessionId, updatedAt: new Date().toISOString(),
    }, { expected: project });
  } catch (error) {
    if (error.code !== 'PROJECT_CHANGED') throw error;
    const latest = await store.getProject(project.ownerMemberId, project.projectId);
    if (!latest || latest.archived || latest.primaryRepo !== project.primaryRepo) throw error;
    if (latest.coordinatorSessionId === sessionId) return latest;
    if (latest.coordinatorSessionId) throw coordinatorBound();
    throw error;
  }
}

const handleProjectCoordinator = ownerRoute(async (request, store, member) => {
  let project = await getProject(request, store, member);
  if (project.archived) throw projectError(409, 'PROJECT_ARCHIVED', 'Unarchive the Project before opening its coordinator.');
  const body = await readJson(request);
  validateFields(body, COORDINATOR_FIELDS);
  const requestedSessionId = optionalResourceId(body.sessionId ?? '', 'sessionId');
  const requestedHostId = optionalResourceId(body.hostId ?? '', 'hostId');
  if (requestedSessionId && requestedHostId) {
    throw projectError(400, 'INVALID_PROJECT', 'Choose either an existing session or a host.');
  }
  const reservedId = project.coordinatorSessionId;
  if (reservedId && requestedSessionId && requestedSessionId !== reservedId) throw coordinatorBound();
  const bound = reservedId && await store.getSession(reservedId);
  if (matchesCoordinator(project, bound)) {
    if (requestedHostId && requestedHostId !== bound.hostId) throw coordinatorBound();
    return reply(200, { project, sessionId: bound.sessionId });
  }

  const generatedId = `s_proj_${createHash('sha256').update(`${member.memberId}:${project.projectId}`).digest('hex').slice(0, 40)}`;
  const sessionId = reservedId || requestedSessionId || generatedId;
  const linking = reservedId ? reservedId !== generatedId : Boolean(requestedSessionId);
  if (linking && requestedHostId) throw coordinatorBound();
  const { hosts, nodeMap } = await loadProjectHosts(store);
  let hostChoice;
  if (linking) {
    const existing = await store.getSession(sessionId);
    if (!matchesCoordinator(project, existing)) ensureLinkable(existing, project, hosts, nodeMap);
  } else {
    const hostId = requestedHostId || project.defaultHostId;
    const nowMs = Date.now();
    const candidates = hosts.filter((host) => (!hostId || host.hostId === hostId)
      && isHostOnline(host, nowMs) && isHostExecutionHealthy(host, { requireSdk: host.adapterType === 'copilot-cli' }))
      .sort((a, b) => a.hostId.localeCompare(b.hostId));
    for (const host of candidates) {
      const workspace = projectWorkspace(host, project.primaryRepo);
      if (workspace) { hostChoice = { host, workspace }; break; }
    }
    if (!hostChoice) throw projectError(409, 'PROJECT_NO_HOST', 'No healthy online host has a matching primary repository workspace.');
  }

  project = await reserveCoordinator(store, project, sessionId);
  const fields = {
    sessionRole: PROJECT_COORDINATOR_ROLE, projectId: project.projectId,
    projectRepo: normalizeGitRepoSpec(project.primaryRepo),
  };
  let session;
  if (linking) {
    ({ session } = await store.mutateSession(sessionId, (current) => {
      if (matchesCoordinator(project, current)) return { abort: true };
      ensureLinkable(current, project, hosts, nodeMap);
      return { patch: fields };
    }));
  } else {
    const { host, workspace } = hostChoice;
    session = await store.createSession({
      ...fields, sessionId, memberId: member.memberId, workspaceKey: member.workspaceKey,
      hostId: host.hostId, workspaceId: workspace.workspaceId, workspaceTitle: workspace.title,
      workspacePath: workspace.path, agentType: host.adapterType === 'copilot-cli' ? 'copilot' : 'dsh',
      title: project.name, ifNotExists: true,
    });
  }
  if (!matchesCoordinator(project, session)) {
    throw projectError(409, 'PROJECT_SESSION_UNAVAILABLE', 'Could not bind the coordinator session. Refresh and retry.');
  }
  if (requestedHostId && session.hostId !== requestedHostId) throw coordinatorBound();
  const latest = await store.getProject(member.memberId, project.projectId);
  if (latest?.archived || latest?.coordinatorSessionId !== sessionId) {
    throw projectError(409, 'PROJECT_CHANGED', 'The Project changed. Refresh and retry.');
  }
  return reply(200, { project: latest, sessionId });
});

app.http('projectsCollection', { methods: ['GET', 'POST'], route: 'projects', authLevel: 'anonymous', handler: handleProjects });
app.http('projectItem', { methods: ['GET', 'PATCH', 'DELETE'], route: 'projects/{projectId}', authLevel: 'anonymous', handler: handleProject });
app.http('projectCoordinator', {
  methods: ['POST'], route: 'projects/{projectId}/coordinator', authLevel: 'anonymous', handler: handleProjectCoordinator,
});

module.exports = { handleProjects, handleProject, handleProjectCoordinator };
