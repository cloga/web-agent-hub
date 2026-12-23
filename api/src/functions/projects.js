'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, authenticateMemberRequest, canMemberAccessSession, loadMembers } = require('../lib/auth');
const { isHostExecutionHealthy, isHostOnline } = require('../lib/hostCapacity');
const { normalizeGitRepoSpec } = require('../lib/groupChat');
const { PROJECT_COORDINATOR_ROLE, ROLES } = require('../lib/protocol');
const { loadNodeAndHostMaps } = require('../lib/roomParticipants');
const { queueSnapshot } = require('../lib/sessionQueue');
const { getStore } = require('../lib/store');
const { mapWithConcurrency } = require('../lib/storeShared');
const { handleProjectMemories } = require('./memory');
const {
  handleListProjectWorkflows, handleUpsertProjectWorkflow, handleResumeProjectWorkflow,
} = require('../lib/workflowProjections');
const { isInternalWorkOrder } = require('../lib/workOrderInbox');
const { withSuperMasterLease } = require('../lib/superMasterSessions');
const {
  compactProjectLead, currentProjectHost, ensureProjectLeadHost, projectLeadConflict, resetProjectLead, rolloverProjectLead, workspaceFields,
} = require('../lib/projectCoordinator');
const { loadGithubReadinessBindings, mergeAgentWithHeartbeat } = require('./hosts');
const {
  activeCoordinatorProject, applyProjectInput, authenticateProjectCoordinator, buildProjectDirectory, buildProjectOverview,
  chooseProjectHost, getProjectLeadLocalEditPolicy, isProjectSessionBusy, isProjectWorkOrder, isReadableProjectPhase, matchesCoordinator, matchesProjectPhase,
  loadProjectPatrolEvidence, loadProjectStatusSnapshots, matchingProjectWorkspaces, normalizeRepo, optionalResourceId, projectError, projectMatchingHosts,
  validateFields, validateProjectId,
} = require('../lib/projects');

const COORDINATOR_FIELDS = new Set(['sessionId', 'hostId', 'action', 'fromSessionId', 'carryQueue']);
const reply = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });

async function readJson(request) {
  try {
    return await request.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw projectError(400, 'INVALID_PROJECT', 'Invalid JSON body.');
  }
}

function ownerRoute(handler, hostCaller) {
  return async (request, context) => {
    try {
      const store = getStore();
      const member = authenticateMemberRequest(request);
      if (member) {
        if (member.role !== ROLES.OWNER) return reply(403, { error: 'Forbidden' });
        return await handler(request, store, member);
      }
      if (hostCaller) {
        const actor = await hostCaller(request, store);
        if (!actor.ok) return reply(actor.status, { error: actor.error, code: actor.code });
        return await handler(request, store, actor.member, actor.project);
      }
      return reply(401, { error: 'Unauthorized' });
    } catch (error) {
      if (typeof error.code === 'string' && /^(INVALID_PROJECT|PROJECT_|INVALID_MEMORY|MEMORY_)/.test(error.code)
        && error.status >= 400 && error.status < 500) {
        return reply(error.status, { error: error.message, code: error.code });
      }
      context?.error('[projects] Request failed.', error.name);
      throw error;
    }
  };
}

const handleProjectDirectory = ownerRoute(async (request, store, member, boundProject) => {
  const project = boundProject || await getProject(request, store, member);
  const nowMs = Date.now();
  const [{ hosts, nodeMap }, sessions, patrolById] = await Promise.all([
    loadProjectHosts(store, { member, nowMs }),
    project.coordinatorSessionId && !project.archived && !project.coordinatorPending
      ? store.listSessionsForMember(project.ownerMemberId) : [],
    project.archived ? new Map() : loadProjectPatrolEvidence(store, member.memberId, [project], nowMs),
  ]);
  const phaseById = new Map(sessions.filter((phase) => isReadableProjectPhase(project, phase)).map((phase) => [phase.sessionId, phase]));
  const active = await activeCoordinatorProject(store, phaseById.get(project.coordinatorSessionId));
  const workOrders = active?.projectId === project.projectId
    ? (await mapWithConcurrency([...phaseById.keys()], 4,
      (id) => store.listWorkOrders(id, 200, { includeAll: true, projection: 'summary' }))).flat() : [];
  return reply(200, buildProjectDirectory({
    project, member, hosts, nodeMap, workOrders, phaseById, patrol: patrolById.get(project.projectId), nowMs,
  }));
}, async (request, store) => {
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Unauthorized' };
  const query = request.query || new URL(request.url).searchParams;
  const sessionId = query.get('projectCoordinatorSessionId');
  const session = sessionId && sessionId.length <= 64 && await store.getSession(sessionId);
  const actor = await authenticateProjectCoordinator(request, store, session, query.get('sourceMessageId'), hostAuth, {
    allowBackgroundWake: true,
  });
  if (actor.ok && actor.project.projectId !== validateProjectId(request.params?.projectId)) {
    return { ok: false, status: 403, code: 'PROJECT_COORDINATOR_SCOPE_DENIED', error: 'Project Lead cannot read another Project.' };
  }
  return actor;
});

async function getProject(request, store, member, { localEditUpdate = false } = {}) {
  const project = await store.getProject(member.memberId, validateProjectId(request.params?.projectId));
  if (!project && localEditUpdate) {
    throw projectError(403, 'PROJECT_LOCAL_EDIT_FORBIDDEN', 'Only the Project Owner can change its local edit policy.');
  }
  if (!project) throw projectError(404, 'PROJECT_NOT_FOUND', 'Project not found.');
  return project;
}

async function loadProjectHosts(store, { member, nowMs } = {}) {
  const [{ hostMap, nodeMap }, githubConfig] = await Promise.all([
    loadNodeAndHostMaps(store), member && loadGithubReadinessBindings(store, member),
  ]);
  const hosts = [...hostMap.values()].flatMap((host) => {
    const node = nodeMap.get(host.hostId);
    if (node?.enabled === false || node?.disabled === true) return [];
    const workspaceTree = member && node
      ? mergeAgentWithHeartbeat(node, host, nowMs, member, githubConfig, { preserveReportedGitCapabilities: true }).workspaceTree
      : host.workspaceTree;
    return [{ ...host, workspaceTree, registered: Boolean(node), displayName: node?.displayName || host.displayName,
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
      || (matchesProjectPhase(project, session) && !session.hidden))
    .map((session) => session.sessionId);
  const sessionById = new Map(sessions.map((session) => [session.sessionId, session]));
  const orders = await mapWithConcurrency(ledgerIds, 4,
    (id) => store.listWorkOrders(id, 200, { includeAll: true, projection: 'summary' }));
  const matching = orders.flat().filter((order) => !isInternalWorkOrder(order)
    && isProjectWorkOrder(project, order, sessionById.get(order.roomId)));
  const workOrders = (await mapWithConcurrency(matching, 4, (order) => order.createdBy?.memberId
    ? order : store.getWorkOrder(order.roomId, order.workOrderId)))
    .filter((order) => order && (!order.createdBy?.memberId || order.createdBy.memberId === ownerId));
  return buildProjectOverview({ project, sessions, workOrders, memories, hosts, nowMs: Date.now() });
}

const handleProjects = ownerRoute(async (request, store, member) => {
  if (request.method === 'GET') {
    const projects = await store.listProjects(member.memberId);
    const snapshots = await loadProjectStatusSnapshots(store, member.memberId, projects);
    return reply(200, { projects: projects.map((project) => ({
      ...projectSettings(project),
      ...(snapshots.has(project.projectId) ? { statusSnapshot: snapshots.get(project.projectId) } : {}),
    })) });
  }
  const project = applyProjectInput(await readJson(request), {
    ownerMemberId: member.memberId, projectId: `proj_${randomUUID()}`, nowMs: Date.now(),
  });
  return reply(201, { project: await store.saveProject(member.memberId, project, { expected: null }) });
});

function projectSettings(project) {
  return { ...project, leadLocalEditPolicy: getProjectLeadLocalEditPolicy(project) };
}

async function reconcilePlacementQueue(store, result) {
  const { broadcastSessionQueue, drainSessionQueue } = require('./sessionQueue');
  const { session, reset, previousSession } = result;
  const publish = async (record) => {
    try {
      await broadcastSessionQueue(record);
    } catch (error) {
      console.warn('[project-lead] Queue broadcast failed; clients will reconcile by polling.', record.sessionId, error.message);
    }
  };
  await Promise.all([publish(session), ...(reset && previousSession ? [publish(previousSession)] : [])]);
  let latest;
  if (session.queuedTurns?.length) {
    try {
      await drainSessionQueue(store, session.sessionId);
    } catch (error) {
      console.warn('[project-lead] Queue drain deferred to recovery.', session.sessionId, error.message);
    }
  }
  try {
    latest = await store.getSession(session.sessionId);
    if (!latest) console.warn('[project-lead] Session missing during queue refresh.', session.sessionId);
  } catch (error) {
    console.warn('[project-lead] Queue refresh deferred to polling.', session.sessionId, error.message);
  }
  return {
    ...result, ...(latest ? { session: latest, queue: queueSnapshot(latest) } : {}),
    ...(reset && previousSession ? { previousQueue: queueSnapshot(previousSession) } : {}),
  };
}

const handleProject = ownerRoute(async (request, store, member) => {
  const input = request.method === 'PATCH' ? await readJson(request) : null;
  const existing = await getProject(request, store, member, { localEditUpdate: input != null && Object.hasOwn(input, 'leadLocalEditPolicy') });
  if (request.method === 'GET') return reply(200, await overview(store, projectSettings(existing)));
  if (request.method === 'DELETE') {
    await store.deleteProject(member.memberId, existing.projectId, { expected: existing });
    return reply(200, { deleted: true, projectId: existing.projectId });
  }
  const project = applyProjectInput(input, {
    ownerMemberId: member.memberId, projectId: existing.projectId, existing, nowMs: Date.now(),
  });
  const changed = project.defaultHostId !== (existing.defaultHostId || '');
  let saved;
  const persist = async () => { saved = await store.saveProject(member.memberId, project, { expected: existing }); };
  if (!changed) await persist();
  let placement;
  try {
    if (!project.archived && !existing.archived && existing.coordinatorSessionId && !existing.coordinatorPending) {
      const bound = await store.getSession(existing.coordinatorSessionId);
      if (matchesCoordinator(existing, bound) && !bound.archivedAt && !bound.hidden && !bound.rolloverTargetId) {
        const { hosts } = await loadProjectHosts(store);
        const active = currentProjectHost(existing, bound, hosts);
        if (changed || !active || workspaceFields(active).agentType !== bound.agentType) {
          placement = await withSuperMasterLease(store, bound.sessionId, async (current) => {
            const session = await ensureProjectLeadHost(store, current, hosts, {
              requestedHostId: changed ? project.defaultHostId : '', automatic: changed && !project.defaultHostId,
              beforePlacement: changed ? persist : undefined,
            });
            return reply(200, { session });
          });
        }
      }
    }
  } catch (error) {
    if (!saved) throw error;
    if (['PROJECT_NO_HOST', 'PROJECT_COORDINATOR_BUSY', 'PROJECT_SESSION_UNAVAILABLE'].includes(error.code)) {
      return reply(200, { project: saved, placementWarning: { code: error.code, error: error.message } });
    }
    console.warn('[project-lead] Project saved but placement reconciliation failed.', project.projectId, error.message);
    return reply(200, { project: saved, placementWarning: {
      code: 'PROJECT_PLACEMENT_DEFERRED', error: 'Could not refresh the Project Lead host. Retry the host switch.',
    } });
  }
  if (placement?.status === 409) {
    return saved ? reply(200, { project: saved, placementWarning: placement.jsonBody }) : placement;
  }
  if (!saved) await persist();
  return reply(200, placement ? await reconcilePlacementQueue(store, { project: saved, ...placement.jsonBody }) : { project: saved });
});

const handleProjectHosts = ownerRoute(async (request, store, member) => {
  const project = await getProject(request, store, member);
  const [{ hosts }, session] = await Promise.all([
    loadProjectHosts(store, { member, nowMs: Date.now() }),
    project.coordinatorSessionId && !project.coordinatorPending ? store.getSession(project.coordinatorSessionId) : null,
  ]);
  let currentHost = null;
  if (matchesCoordinator(project, session) && !session.hidden && !session.archivedAt) {
    const host = hosts.find((item) => item.hostId === session.hostId);
    currentHost = {
      hostId: session.hostId, displayName: host?.displayName || session.hostId,
      online: host?.status !== 'offline' && isHostOnline(host, Date.now()),
      eligible: Boolean(currentProjectHost(project, session, hosts)),
    };
  }
  return reply(200, { matchingHosts: projectMatchingHosts(project, hosts, Date.now()), currentHost });
});

const handleProjectPhases = ownerRoute(async (request, store, member) => {
  const project = await getProject(request, store, member);
  const sessions = await store.listSessionsForMember(member.memberId);
  const phases = sessions.filter((session) => isReadableProjectPhase(project, session)
    && (!project.coordinatorPending || session.sessionId !== project.coordinatorSessionId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)
      || Number(b.sessionId === project.coordinatorSessionId) - Number(a.sessionId === project.coordinatorSessionId)
      || (b.archivedAt || '').localeCompare(a.archivedAt || '') || a.sessionId.localeCompare(b.sessionId))
    .map(({ sessionId, title, createdAt, archivedAt }) => ({
      sessionId, title, createdAt, archivedAt, current: sessionId === project.coordinatorSessionId,
    }));
  return reply(200, { phases });
});

function ensureLinkable(session, project, hosts, nodeMap) {
  if (!session || session.memberId !== project.ownerMemberId) {
    throw projectError(404, 'PROJECT_SESSION_NOT_FOUND', 'Session not found.');
  }
  const host = hosts.find((item) => item.hostId === session.hostId);
  if (session.kind !== 'direct' || session.isSuperMaster || session.sessionRole || session.workOrderId
    || session.hidden || session.archivedAt || session.shared || session.allowPeerMessages
    || session.queuedTurns?.length || isProjectSessionBusy(session, host)) {
    throw projectError(409, 'PROJECT_SESSION_UNAVAILABLE', 'Choose an idle, private direct session.');
  }
  if (!matchingProjectWorkspaces(host, project.primaryRepo)
    .some((workspace) => workspace.workspaceId === session.workspaceId && workspace.path === session.workspacePath)) {
    throw projectError(409, 'PROJECT_SESSION_REPO_MISMATCH', 'The session workspace does not match the primary repository.');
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

function coordinatorUnavailable() {
  return projectError(409, 'PROJECT_SESSION_UNAVAILABLE', 'Could not bind the coordinator session. Refresh and retry.');
}

function coordinatorReply(project, session, requestedHostId) {
  if (!matchesCoordinator(project, session) || session.archivedAt || session.hidden
    || (requestedHostId && requestedHostId !== session.hostId)) {
    throw coordinatorBound();
  }
  return reply(200, { project, sessionId: session.sessionId });
}

async function reserveCoordinator(store, project, sessionId) {
  try {
    const saved = await store.saveProject(project.ownerMemberId, {
      ...project, coordinatorSessionId: sessionId, coordinatorPending: true, updatedAt: new Date().toISOString(),
    }, { expected: project });
    return { project: saved, acquired: true };
  } catch (error) {
    if (error.code !== 'PROJECT_CHANGED') throw error;
    const latest = await store.getProject(project.ownerMemberId, project.projectId);
    if (!latest || latest.archived || normalizeRepo(latest.primaryRepo) !== normalizeRepo(project.primaryRepo)) throw error;
    if (!latest.coordinatorPending && !(latest.coordinatorSessionId && await store.getSession(latest.coordinatorSessionId))) throw error;
    if (latest.coordinatorSessionId === sessionId) return { project: latest, acquired: false };
    throw coordinatorBound();
  }
}

async function settleCoordinator(store, project, keepBinding, previousId = '') {
  const { ownerMemberId, projectId, coordinatorSessionId } = project;
  for (let attempt = 0; ; attempt++) {
    const latest = await store.getProject(ownerMemberId, projectId);
    if (!latest?.coordinatorPending || latest.coordinatorSessionId !== coordinatorSessionId) return latest;
    const { coordinatorPending, ...record } = latest;
    try {
      return await store.saveProject(ownerMemberId, {
        ...record, coordinatorSessionId: keepBinding ? coordinatorSessionId : previousId, updatedAt: new Date().toISOString(),
      }, { expected: latest });
    } catch (error) {
      if (error.code !== 'PROJECT_CHANGED' || attempt >= 7) throw error;
    }
  }
}

const handleProjectCoordinator = ownerRoute(async (request, store, member) => {
  let project = await getProject(request, store, member);
  if (project.archived) throw projectError(409, 'PROJECT_ARCHIVED', 'Unarchive the Project before opening its coordinator.');
  const body = await readJson(request);
  validateFields(body, COORDINATOR_FIELDS);
  const requestedSessionId = optionalResourceId(body.sessionId ?? '', 'sessionId');
  const requestedHostId = optionalResourceId(body.hostId ?? '', 'hostId');
  const fromSessionId = optionalResourceId(body.fromSessionId ?? '', 'fromSessionId');
  const action = body.action ?? '';
  const switchHost = action === 'switchHost';
  const phaseAction = ['compact', 'rollover', 'reset'].includes(action);
  const hasHost = Object.hasOwn(body, 'hostId');
  if (requestedSessionId && hasHost) {
    throw projectError(400, 'INVALID_PROJECT', 'Choose either an existing session or a host.');
  }
  if ((!phaseAction && !switchHost && action !== '') || (phaseAction && (!fromSessionId || hasHost || requestedSessionId))
    || (!action && fromSessionId) || (switchHost && (!hasHost || requestedSessionId || typeof body.hostId !== 'string'))
    || (Object.hasOwn(body, 'carryQueue') && (action !== 'reset' || typeof body.carryQueue !== 'boolean'))) {
    throw projectError(400, 'INVALID_PROJECT', 'Choose a current session and a valid phase action.');
  }
  const reservedId = project.coordinatorSessionId;
  const bound = reservedId && await store.getSession(reservedId);
  const inactive = matchesCoordinator(project, bound) && (bound.archivedAt || bound.hidden);
  if (action && ((fromSessionId && fromSessionId !== reservedId) || project.coordinatorPending || !matchesCoordinator(project, bound))) {
    throw projectLeadConflict();
  }
  if (project.coordinatorPending) {
    if (requestedSessionId && requestedSessionId !== reservedId) throw coordinatorBound();
    return coordinatorReply(project, bound, requestedHostId);
  }
  if (bound && (!inactive || bound.rolloverTargetId || action)) {
    if (!matchesCoordinator(project, bound) || (requestedSessionId && requestedSessionId !== reservedId)) throw coordinatorBound();
    const { hosts } = await loadProjectHosts(store);
    const result = await withSuperMasterLease(store, reservedId, async (session) => {
      project = await getProject(request, store, member);
      if (project.archived || project.coordinatorPending || !matchesCoordinator(project, session)) throw projectLeadConflict();
      const host = hosts.find((item) => item.hostId === session.hostId);
      if (action === 'reset' || (!action && !hasHost && session.rolloverTargetId && session.rolloverForce)) {
        return reply(201, await resetProjectLead(store, project, session, hosts, { carryQueue: body.carryQueue }));
      }
      if (action === 'rollover' || (!action && !hasHost && session.rolloverTargetId)) {
        return reply(201, await rolloverProjectLead(store, project, session, hosts));
      }
      if (action === 'compact') return reply(201, { project, ...await compactProjectLead(store, session, host) });
      const updated = await ensureProjectLeadHost(store, session, hosts, { requestedHostId, automatic: hasHost && body.hostId === '' });
      return {
        ...reply(200, { project, sessionId: updated.sessionId, session: updated }),
        reconcileQueue: hasHost || updated.runnerEpoch !== session.runnerEpoch,
      };
    });
    const { reconcileQueue, ...response } = result;
    const { status, jsonBody } = response;
    return reconcileQueue || jsonBody.reset
      ? reply(status, await reconcilePlacementQueue(store, jsonBody)) : response;
  }

  // An archived row retains its transcript, so a replacement needs a different stable ID.
  const bindingKey = `${member.memberId}:${project.projectId}${inactive ? `:replace:${reservedId}` : ''}`;
  const generatedId = !bound && /^s_proj_[a-f0-9]{40}$/.test(reservedId)
    ? reservedId : `s_proj_${createHash('sha256').update(bindingKey).digest('hex').slice(0, 40)}`;
  const sessionId = requestedSessionId || generatedId;
  const linking = Boolean(requestedSessionId);
  const { hosts, nodeMap } = await loadProjectHosts(store);
  let hostChoice;
  if (linking) {
    ensureLinkable(await store.getSession(sessionId), project, hosts, nodeMap);
  } else {
    hostChoice = chooseProjectHost(hasHost && body.hostId === '' ? { ...project, defaultHostId: '' } : project, hosts, requestedHostId);
    if (!hostChoice) throw projectError(409, 'PROJECT_NO_HOST', 'No healthy online host has a matching primary repository workspace.');
  }

  const reservation = await reserveCoordinator(store, project, sessionId);
  project = reservation.project;
  // Only the request that won the Project CAS may change the session or roll back the binding.
  if (!reservation.acquired) return coordinatorReply(project, await store.getSession(sessionId), requestedHostId);
  const fields = {
    sessionRole: PROJECT_COORDINATOR_ROLE, projectId: project.projectId,
    projectRepo: normalizeGitRepoSpec(project.primaryRepo),
  };
  let session;
  try {
    if (linking) {
      ({ session } = await store.mutateSession(sessionId, (current) => {
        if (matchesCoordinator(project, current)) return { abort: true };
        ensureLinkable(current, project, hosts, nodeMap);
        return { patch: fields };
      }));
    } else {
      session = await store.createSession({
        ...fields, sessionId, memberId: member.memberId, workspaceKey: member.workspaceKey,
        ...workspaceFields(hostChoice),
        title: project.name, ifNotExists: true,
      });
    }
    if (!matchesCoordinator(project, session)) {
      throw coordinatorUnavailable();
    }
  } catch (error) {
    let current;
    try {
      // The session write may have committed even if the storage call failed.
      current = await store.getSession(sessionId);
      await settleCoordinator(store, project, matchesCoordinator(project, current), reservedId);
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'Could not settle the failed coordinator reservation.');
    }
    if (linking && error.statusCode === 404 && !current) throw coordinatorUnavailable();
    throw error;
  }
  const latest = await settleCoordinator(store, project, true);
  if (latest?.archived || latest?.coordinatorSessionId !== sessionId) {
    throw projectError(409, 'PROJECT_CHANGED', 'The Project changed. Refresh and retry.');
  }
  return coordinatorReply(latest, session, requestedHostId);
});

app.http('projectsCollection', { methods: ['GET', 'POST'], route: 'projects', authLevel: 'anonymous', handler: handleProjects });
app.http('projectItem', { methods: ['GET', 'PATCH', 'DELETE'], route: 'projects/{projectId}', authLevel: 'anonymous', handler: handleProject });
app.http('projectDirectory', {
  methods: ['GET'], route: 'projects/{projectId}/directory', authLevel: 'anonymous', handler: handleProjectDirectory,
});
app.http('projectCoordinator', {
  methods: ['POST'], route: 'projects/{projectId}/coordinator', authLevel: 'anonymous', handler: handleProjectCoordinator,
});
app.http('projectHosts', { methods: ['GET'], route: 'projects/{projectId}/hosts', authLevel: 'anonymous', handler: handleProjectHosts });
app.http('projectPhases', { methods: ['GET'], route: 'projects/{projectId}/phases', authLevel: 'anonymous', handler: handleProjectPhases });
app.http('projectMemories', {
  methods: ['GET', 'POST'], route: 'projects/{projectId}/memories', authLevel: 'anonymous', handler: handleProjectMemories,
});
app.http('projectMemoryItem', {
  methods: ['PATCH', 'DELETE'], route: 'projects/{projectId}/memories/{memoryId}', authLevel: 'anonymous', handler: handleProjectMemories,
});
app.http('projectWorkflows', {
  methods: ['GET'], route: 'projects/{projectId}/workflows', authLevel: 'anonymous', handler: handleListProjectWorkflows,
});
app.http('projectWorkflowRun', {
  methods: ['POST'], route: 'projects/{projectId}/workflows/{runId}', authLevel: 'anonymous', handler: handleUpsertProjectWorkflow,
});
app.http('projectWorkflowResume', {
  methods: ['POST'], route: 'projects/{projectId}/workflows/{runId}/resume', authLevel: 'anonymous', handler: handleResumeProjectWorkflow,
});

module.exports = {
  handleProjects, handleProject, handleProjectCoordinator, handleProjectDirectory, handleProjectMemories, handleProjectPhases,
  handleListProjectWorkflows, handleUpsertProjectWorkflow, handleResumeProjectWorkflow,
};
