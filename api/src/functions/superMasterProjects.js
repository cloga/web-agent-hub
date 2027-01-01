'use strict';

const { randomUUID } = require('node:crypto');
const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, findMemberById } = require('../lib/auth');
const { applyProjectInput, loadProjectStatusSnapshots, normalizeRepo, projectError, validateFields } = require('../lib/projects');
const { ROLES, sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { isInteractiveSuperMasterSession } = require('../lib/superMaster');
const { CHIEF_READONLY, deniesChiefMutation } = require('../lib/chiefTurnAccess');

const CREATE_FIELDS = new Set(['name', 'primaryRepo', 'additionalRepos', 'defaultHostId', 'description', 'instructions']);
const reply = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });

function projectSummary(project) {
  const { projectId, name, slug, primaryRepo, additionalRepos, defaultHostId, archived, coordinatorSessionId, updatedAt } = project;
  return { projectId, name, slug, primaryRepo, additionalRepos, defaultHostId, archived, coordinatorSessionId, updatedAt };
}

async function authorizeChief(request, store, query) {
  const host = await authenticateHostRequestAsync(request, store);
  if (!host) throw projectError(401, 'UNAUTHORIZED', 'Host authentication required.');
  const sessionId = query.get('superMasterSessionId');
  const session = sessionId && sanitizeId(sessionId) === sessionId && await store.getSession(sessionId);
  if (!session || session.kind !== 'direct' || session.hostId !== host.hostId || !isInteractiveSuperMasterSession(session)
    || findMemberById(session.memberId)?.role !== ROLES.OWNER) {
    throw projectError(403, 'PROJECT_CHIEF_REQUIRED', 'An active Owner Super Master session on this host is required.');
  }
  const node = host.agentNode || await store.getAgentNode(host.hostId);
  if (node?.enabled === false || node?.disabled === true) {
    throw projectError(403, 'PROJECT_CHIEF_REQUIRED', 'The Super Master host is disabled.');
  }
  const sourceMessageId = query.get('sourceMessageId');
  const active = sourceMessageId && sanitizeId(sourceMessageId) === sourceMessageId
    && Object.values(session.superMasterActiveTurns || {})
      .some((turn) => turn.hostId === host.hostId && turn.sourceMessageId === sourceMessageId);
  const source = active && await store.getMessage(sessionId, sourceMessageId);
  if (source?.role !== 'user' || source.hidden || source.peerMessageId || source.peerMessageMeta
    || (source.senderId && source.senderId !== session.memberId)
    || (source.senderType && !['user', 'human', 'member'].includes(source.senderType))) {
    throw projectError(403, 'PROJECT_SOURCE_REQUIRED', 'An active turn bound to a human message from this Owner session is required.');
  }
  if (request.method !== 'GET' && await deniesChiefMutation(store, session, source)) {
    throw projectError(403, 'PROJECT_CHIEF_READONLY', CHIEF_READONLY.error);
  }
  return session.memberId;
}

async function listProjects(store, memberId, query) {
  const includeArchived = query.get('includeArchived') ?? 'false';
  if (!['true', 'false'].includes(includeArchived)) {
    throw projectError(400, 'INVALID_PROJECT', 'includeArchived must be true or false.');
  }
  const repoFilter = query.get('repo');
  const repo = normalizeRepo(repoFilter);
  if (repoFilter !== null && !repo) {
    throw projectError(400, 'INVALID_PROJECT', 'Invalid repo filter.');
  }
  const projects = (await store.listProjects(memberId)).filter((project) => (includeArchived === 'true' || !project.archived)
    && (!repo || [project.primaryRepo, ...project.additionalRepos].some((value) => normalizeRepo(value) === repo)));
  const snapshots = await loadProjectStatusSnapshots(store, memberId, projects);
  return projects.map((project) => ({
    ...projectSummary(project),
    ...(snapshots.has(project.projectId) ? { statusSnapshot: snapshots.get(project.projectId) } : {}),
  }));
}

async function createProject(request, store, memberId) {
  let input;
  try {
    input = await request.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw projectError(400, 'INVALID_PROJECT', 'Invalid JSON body.');
  }
  validateFields(input, CREATE_FIELDS);
  const slug = randomUUID();
  const project = applyProjectInput({ ...input, slug }, {
    ownerMemberId: memberId, projectId: `proj_${slug}`, nowMs: Date.now(),
  });
  return store.saveProject(memberId, project, { expected: null, rejectActiveRepoDuplicate: true });
}

app.http('superMasterProjects', {
  methods: ['GET', 'POST'],
  route: 'super-master/projects',
  authLevel: 'anonymous',
  async handler(request, context) {
    const store = getStore();
    try {
      const query = new URL(request.url).searchParams;
      const memberId = await authorizeChief(request, store, query);
      if (request.method === 'GET') return reply(200, { ok: true, projects: await listProjects(store, memberId, query) });
      return reply(201, { ok: true, project: await createProject(request, store, memberId) });
    } catch (error) {
      if (error.status >= 400 && error.status < 500 && /^(UNAUTHORIZED$|INVALID_PROJECT|PROJECT_)/.test(error.code)) {
        return reply(error.status, {
          ok: false, code: error.code, error: error.message,
          ...(error.existingProject ? { existingProject: projectSummary(error.existingProject) } : {}),
        });
      }
      context?.error('[super-master/projects] Request failed.', error.name);
      throw error;
    }
  },
});
