'use strict';

const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, authenticateMemberRequest, canMemberAccessAgentNode } = require('../lib/auth');
const { ROLES, sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { matchingProjectWorkspaces, validateProjectId } = require('../lib/projects');
const {
  MAX_MEMORY_ITEMS, MAX_REPO_MEMORY_ITEMS, MAX_MEMORY_PROMPT_CHARS, MEMORY_CATEGORIES, MEMORY_ID,
  chiefScope, eligibleMemory, formatSuperMasterMemoryBlock, memoryError, memoryScope, memoryStatus, normalizeScope,
  projectMemory, projectRepoScopes, saveHubMemory, sortHubMemory,
} = require('../lib/hubMemory');
const { readMemoryTurn, validBatch } = require('../lib/hubMemoryTurns');
const { listDreamingProposals, reviewDreamingProposal } = require('../lib/hubMemoryProposals');
const { previewSleepCycle, applySleepCycle } = require('../lib/hubMemorySleep');

const reply = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });
const failure = (status, code, error) => reply(status, { ok: false, code, error });

function hostAllowed(member, hostId, nodes) {
  const node = nodes.get(hostId);
  return node?.enabled !== false && node?.disabled !== true && canMemberAccessAgentNode(member, hostId, node);
}

async function json(request) {
  try { return await request.json(); } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw memoryError(400, 'INVALID_BODY', 'Invalid JSON body.');
  }
}

async function optionalJson(request) {
  if (typeof request.text === 'function') {
    const raw = await request.text();
    if (!raw || !raw.trim()) return {};
    try { return JSON.parse(raw); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw memoryError(400, 'INVALID_BODY', 'Invalid JSON body.');
    }
  }
  if (typeof request.json !== 'function') return {};
  try {
    const parsed = await request.json();
    return parsed === undefined ? {} : parsed;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw memoryError(400, 'INVALID_BODY', 'Invalid JSON body.');
  }
}

async function resolveSleepContext(request, store, member, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw memoryError(400, 'INVALID_MEMORY', 'Request body must be a JSON object.');
  }
  const query = new URL(request.url || 'http://localhost/').searchParams;
  const rawProjectId = query.get('projectId')
    ?? (Object.hasOwn(body, 'projectId') && body.projectId !== null && body.projectId !== '' ? body.projectId : null);
  let project;
  let repoScopes;
  if (rawProjectId !== null) {
    if (member.role !== ROLES.OWNER) throw memoryError(403, 'MEMORY_SCOPE_FORBIDDEN', 'Forbidden.');
    project = await store.getProject(member.memberId, validateProjectId(rawProjectId));
    if (!project || project.archived) throw memoryError(404, 'PROJECT_NOT_FOUND', 'Project not found.');
    repoScopes = projectRepoScopes(project);
  }
  const rawScope = query.get('scope')
    ?? (Object.hasOwn(body, 'scope') && body.scope !== null && body.scope !== '' ? body.scope : null);
  let scope = null;
  if (rawScope !== null) {
    scope = normalizeScope(rawScope);
    if (!scope) throw memoryError(400, 'INVALID_MEMORY', 'Invalid scope.');
  }
  let acceptsScope;
  if (project) {
    if (scope && !repoScopes.has(scope)) {
      throw memoryError(403, 'MEMORY_SCOPE_FORBIDDEN', 'Choose an authorized project scope.');
    }
    acceptsScope = scope ? (value) => value === scope : (value) => repoScopes.has(value);
  } else {
    const nodes = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
    const chief = (value) => chiefScope(value) && (!value.startsWith('host:') || hostAllowed(member, value.slice(5), nodes));
    if (scope && !chief(scope)) {
      throw memoryError(403, 'MEMORY_SCOPE_FORBIDDEN', 'Repository memory is managed from its project.');
    }
    acceptsScope = scope ? (value) => value === scope : chief;
  }
  const sleepOptions = {};
  if (Object.hasOwn(body, 'similarityMergeThreshold')) sleepOptions.similarityMergeThreshold = body.similarityMergeThreshold;
  if (Object.hasOwn(body, 'borderlineLow')) sleepOptions.borderlineLow = body.borderlineLow;
  if (Object.hasOwn(body, 'dedupAcrossScopes')) sleepOptions.dedupAcrossScopes = body.dedupAcrossScopes;
  return { acceptsScope, sleepOptions };
}

async function handleMemory(request, { legacy = false, projectPath = false } = {}) {
  const member = authenticateMemberRequest(request);
  if (!member) return failure(401, 'UNAUTHORIZED', 'Member authentication required.');
  const store = getStore();
  const method = String(request.method || 'GET').toUpperCase();
  const query = new URL(request.url || 'http://localhost/').searchParams;
  const projectId = projectPath ? request.params?.projectId : query.get('projectId');
  try {
    let project;
    let repoScopes;
    if (projectPath || projectId !== null) {
      if (member.role !== ROLES.OWNER) return failure(403, 'MEMORY_SCOPE_FORBIDDEN', 'Forbidden.');
      project = await store.getProject(member.memberId, validateProjectId(projectId));
      if (!project || project.archived) return failure(404, 'PROJECT_NOT_FOUND', 'Project not found.');
      repoScopes = projectRepoScopes(project);
    }
    const rawScope = query.get('scope');
    const scope = rawScope === null ? null : normalizeScope(rawScope);
    if (scope === '') return failure(400, 'INVALID_MEMORY', 'Invalid scope.');
    const memoryId = request.params?.memoryId;
    if (memoryId && (typeof memoryId !== 'string' || !MEMORY_ID.test(memoryId))) {
      return failure(400, 'INVALID_MEMORY', 'Invalid memoryId.');
    }
    if (method === 'GET') {
      const category = query.get('category');
      if (category && !MEMORY_CATEGORIES.includes(category)) return failure(400, 'INVALID_MEMORY', 'Invalid category.');
      const now = Date.now();
      const all = await store.listSuperMasterMemory(member.memberId);
      const includeArchived = query.get('includeArchived') === '1';
      const active = eligibleMemory(all, now);
      const nodes = (!legacy && (scope?.startsWith('host:') || all.some((item) => memoryScope(item).startsWith('host:'))))
        ? new Map((await store.listAgentNodes()).map((node) => [node.agentId, node])) : new Map();
      const chief = (value) => chiefScope(value)
        && (legacy || !value.startsWith('host:') || hostAllowed(member, value.slice(5), nodes));
      const relevantHosts = new Set();
      if (project && (scope?.startsWith('host:') || all.some((item) => memoryScope(item).startsWith('host:')))) {
        if (project.defaultHostId) relevantHosts.add(project.defaultHostId);
        for (const host of await store.listHosts()) {
          if ([...repoScopes].some((repo) => matchingProjectWorkspaces(host, repo.slice(5)).length)) relevantHosts.add(host.hostId);
        }
      }
      const inheritedScope = (value) => value === 'global'
        || (value.startsWith('host:') && relevantHosts.has(value.slice(5)) && hostAllowed(member, value.slice(5), nodes));
      if (project && scope && !repoScopes.has(scope) && !inheritedScope(scope)) {
        return failure(403, 'MEMORY_SCOPE_FORBIDDEN', 'Choose an authorized project scope.');
      }
      const editable = project ? (value) => repoScopes.has(value) : chief;
      const visible = (value) => scope ? (value === scope && (project ? editable(value) || inheritedScope(value)
        : chief(value) || value.startsWith('repo:'))) : (legacy || editable(value));
      const record = (item) => ({ ...item, scope: memoryScope(item), memoryStatus: memoryStatus(item, now),
        readOnly: !legacy && !editable(memoryScope(item)) });
      const source = includeArchived ? all.filter((item) => memoryStatus(item, now) !== 'invalid') : active;
      const items = sortHubMemory(source.filter((item) => visible(memoryScope(item))
        && (!category || item.category === category)
        && (!project || editable(memoryScope(item)) || memoryStatus(item, now) === 'active'))).map(record);
      if (memoryId) {
        const item = items.find((row) => row.id === memoryId)
          || (project && !scope ? active.filter((row) => inheritedScope(memoryScope(row))).map(record).find((row) => row.id === memoryId) : null);
        return item ? reply(200, { ok: true, item }) : failure(404, 'MEMORY_NOT_FOUND', 'Memory not found.');
      }
      const accepts = project ? (value) => value === 'global' || repoScopes.has(value) : chief;
      const activeCount = active.filter((item) => visible(memoryScope(item))).length;
      const projection = projectMemory(active, { accepts, nowMs: now, indexed: false });
      return reply(200, {
        ok: true, items, activeCount, maxItems: project ? MAX_REPO_MEMORY_ITEMS : MAX_MEMORY_ITEMS,
        ...(project ? {
          maxItemsPerRepo: MAX_REPO_MEMORY_ITEMS,
          inherited: sortHubMemory(active.filter((item) => inheritedScope(memoryScope(item)))).map(record),
        } : {
          chiefActiveCount: active.filter((item) => chief(memoryScope(item))).length,
          maxPromptChars: MAX_MEMORY_PROMPT_CHARS, promptChars: formatSuperMasterMemoryBlock(active.filter((item) => chief(memoryScope(item))), { nowMs: now }).length,
        }),
        ...(projection.reason ? { projectionFallback: projection.reason } : {}),
      });
    }
    if (!['POST', 'PATCH', 'DELETE'].includes(method)) return failure(405, 'INVALID_MEMORY', 'Method not allowed.');
    if (method !== 'POST' && !memoryId) return failure(400, 'INVALID_MEMORY', 'memoryId is required.');
    let body = method === 'DELETE' ? { active: false } : await json(request);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return failure(400, 'INVALID_MEMORY', 'Memory must be an object.');
    if (project) {
      if ((scope && !repoScopes.has(scope)) || (scope && Object.hasOwn(body, 'scope') && normalizeScope(body.scope) !== scope)) {
        return failure(403, 'MEMORY_SCOPE_FORBIDDEN', 'Only project repository memory is writable.');
      }
      body = {
        ...(method === 'POST' && !projectPath && !Object.hasOwn(body, 'scope') ? { scope: scope || `repo:${project.primaryRepo}` } : {}),
        ...body, ...(method === 'POST' || Object.hasOwn(body, 'source') ? { source: 'project_lead' } : {}),
      };
      if (scope) repoScopes = new Set([scope]);
    } else if (scope) {
      if (!chiefScope(scope) && !legacy) return failure(403, 'MEMORY_SCOPE_FORBIDDEN', 'Repository memory is edited from its project.');
      if (Object.hasOwn(body, 'scope') && normalizeScope(body.scope) !== scope) return failure(400, 'INVALID_MEMORY', 'Memory scope does not match the filter.');
      if (method === 'POST') body = { ...body, scope };
    }
    const nowMs = Date.now();
    if (Object.hasOwn(body, 'ttlDays')) {
      const { ttlDays, ...fields } = body;
      if (body.memoryKind !== 'fact' || Object.hasOwn(body, 'expiresAt') || ![1, 7, 14].includes(ttlDays)) {
        return failure(400, 'INVALID_MEMORY', 'Choose a 1, 7, or 14 day fact expiry.');
      }
      body = { ...fields, expiresAt: new Date(nowMs + ttlDays * 86400000).toISOString() };
    }
    const nodes = !legacy && !project
      ? new Map((await store.listAgentNodes()).map((node) => [node.agentId, node])) : new Map();
    const item = await saveHubMemory(store, member.memberId, body, {
      memoryId: method === 'POST' ? '' : memoryId, repoScopes,
      chiefAccepts: !legacy && !project
        ? (value) => chiefScope(value) && (value === 'global' || hostAllowed(member, value.slice(5), nodes)) : undefined,
      expectedScope: method === 'POST' ? null : scope, nowMs,
    });
    return reply(method === 'POST' && !legacy ? 201 : 200, { ok: true, item });
  } catch (error) {
    if ([400, 403, 404].includes(error.status)) return failure(error.status, error.code, error.message);
    console.warn('[hub-memory] Memory storage unavailable.');
    return failure(503, 'MEMORY_UNAVAILABLE', 'Memory storage unavailable. Retry later.');
  }
}

async function handleReadMemoryTurn(request) {
  const store = getStore();
  try {
    const host = await authenticateHostRequestAsync(request, store);
    if (!host) return failure(401, 'UNAUTHORIZED', 'Host authentication required.');
    const { sessionId, turnId } = request.params || {};
    const body = await json(request);
    if (!sessionId || sanitizeId(sessionId) !== sessionId || !turnId || sanitizeId(turnId) !== turnId
      || !body || Object.keys(body).length !== 1 || !validBatch(body.ids)) {
      return failure(400, 'INVALID_MEMORY_BATCH', 'Supply 1–2 distinct memory handles.');
    }
    return reply(200, { reference: await readMemoryTurn(store, host.hostId, sessionId, turnId, body.ids) });
  } catch (error) {
    if (error.code === 'INVALID_BODY') return failure(400, error.code, error.message);
    console.warn('[hub-memory] Turn detail unavailable due to a storage failure.');
    return failure(503, 'MEMORY_UNAVAILABLE', 'Memory storage unavailable.');
  }
}

async function handleMemoryProposals(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return failure(401, 'UNAUTHORIZED', 'Member authentication required.');
  if (member.role !== ROLES.OWNER) return failure(403, 'DREAMING_OWNER_REQUIRED', 'Only the memory owner can review proposals.');
  const store = getStore();
  try {
    if (request.method === 'GET') return reply(200, await listDreamingProposals(store, member));
    if (request.method !== 'POST') return failure(405, 'INVALID_DREAMING_REVIEW', 'Method not allowed.');
    const body = await json(request);
    if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'revision')) {
      return failure(400, 'INVALID_DREAMING_REVIEW', 'Supply the reviewed proposal revision.');
    }
    const { proposalId, action } = request.params || {};
    return reply(200, { proposal: await reviewDreamingProposal(store, member, proposalId, action, body.revision) });
  } catch (error) {
    if ([400, 403, 404, 409, 410].includes(error.status)) return failure(error.status, error.code, error.message);
    console.warn('[hub-memory] Dreaming review storage unavailable.');
    return failure(503, 'MEMORY_UNAVAILABLE', 'Memory storage unavailable. Retry later.');
  }
}

async function handleMemorySleepPreview(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return failure(401, 'UNAUTHORIZED', 'Member authentication required.');
  if (String(request.method || 'POST').toUpperCase() !== 'POST') {
    return failure(405, 'INVALID_MEMORY', 'Method not allowed.');
  }
  const store = getStore();
  try {
    const body = await optionalJson(request);
    const { acceptsScope, sleepOptions } = await resolveSleepContext(request, store, member, body);
    const all = await store.listSuperMasterMemory(member.memberId);
    const scoped = all.filter((item) => acceptsScope(memoryScope(item)));
    const preview = previewSleepCycle(scoped, { ...sleepOptions, nowMs: Date.now() });
    return reply(200, { ok: true, ...preview });
  } catch (error) {
    if ([400, 403, 404, 409].includes(error.status)) return failure(error.status, error.code, error.message);
    console.warn('[hub-memory] Sleep preview unavailable due to a storage failure.');
    return failure(503, 'MEMORY_UNAVAILABLE', 'Memory storage unavailable. Retry later.');
  }
}

async function handleMemorySleepApply(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return failure(401, 'UNAUTHORIZED', 'Member authentication required.');
  if (String(request.method || 'POST').toUpperCase() !== 'POST') {
    return failure(405, 'INVALID_MEMORY', 'Method not allowed.');
  }
  const store = getStore();
  try {
    const body = await json(request);
    const { acceptsScope, sleepOptions } = await resolveSleepContext(request, store, member, body);
    const result = await applySleepCycle(store, member.memberId, {
      ...sleepOptions,
      confirm: body.confirm,
      archiveIds: body.archiveIds,
      acceptsScope,
      nowMs: Date.now(),
    });
    return reply(200, result);
  } catch (error) {
    if ([400, 403, 404, 409].includes(error.status)) return failure(error.status, error.code, error.message);
    console.warn('[hub-memory] Sleep apply unavailable due to a storage failure.');
    return failure(503, 'MEMORY_UNAVAILABLE', 'Memory storage unavailable. Retry later.');
  }
}

const handleSuperMasterMemory = (request) => handleMemory(request, { legacy: true });
const handleProjectMemories = (request) => handleMemory(request, { projectPath: true });
app.http('hubMemory', {
  methods: ['GET', 'POST'], authLevel: 'anonymous', route: 'memory', handler: (request) => handleMemory(request),
});
app.http('hubMemoryProposals', {
  methods: ['GET'], authLevel: 'anonymous', route: 'memory/proposals', handler: handleMemoryProposals,
});
app.http('hubMemoryProposalReview', {
  methods: ['POST'], authLevel: 'anonymous', route: 'memory/proposals/{proposalId}/{action}', handler: handleMemoryProposals,
});
app.http('hubMemorySleepPreview', {
  methods: ['POST'], authLevel: 'anonymous', route: 'memory/sleep/preview', handler: handleMemorySleepPreview,
});
app.http('hubMemorySleepApply', {
  methods: ['POST'], authLevel: 'anonymous', route: 'memory/sleep/apply', handler: handleMemorySleepApply,
});
app.http('hubMemoryItem', {
  methods: ['GET', 'PATCH', 'DELETE'], authLevel: 'anonymous', route: 'memory/{memoryId}', handler: (request) => handleMemory(request),
});
app.http('hubMemoryTurnBatch', {
  methods: ['POST'], authLevel: 'anonymous', route: 'sessions/{sessionId}/turns/{turnId}/memory', handler: handleReadMemoryTurn,
});

module.exports = {
  handleMemory,
  handleReadMemoryTurn,
  handleMemoryProposals,
  handleMemorySleepPreview,
  handleMemorySleepApply,
  handleSuperMasterMemory,
  handleProjectMemories,
};
