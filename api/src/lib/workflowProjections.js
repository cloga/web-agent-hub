'use strict';

const { authenticateHostRequestAsync, authenticateMemberRequest, canMemberAccessAgentNode, loadMembers } = require('./auth');
const { projectError, validateProjectId } = require('./projects');
const { EVENT_TYPES, ROLES, buildEnvelope, hostGroup, memberGroup, sanitizeId, sessionGroup } = require('./protocol');
const { getStore } = require('./store');
const webPubSub = require('./webPubSub');

const WORKFLOW_STATUSES = Object.freeze(['running', 'limit_reached', 'resuming', 'completed', 'failed', 'cancelled']);
const WORKFLOW_PHASE_STATUSES = Object.freeze(['pending', 'active', 'completed', 'paused', 'failed']);
const WORKFLOW_LIMIT_KEYS = Object.freeze(['maxConcurrentSubagents', 'maxTotalSubagents', 'timeoutSeconds', 'maxAiCredits']);
const STATUS_SET = new Set(WORKFLOW_STATUSES);
const PHASE_STATUS_SET = new Set(WORKFLOW_PHASE_STATUSES);
const LIMIT_KEY_SET = new Set(WORKFLOW_LIMIT_KEYS);
const INT_LIMIT_KEYS = new Set(['maxConcurrentSubagents', 'maxTotalSubagents']);
const DEFAULT_LIMIT_SUGGESTIONS = Object.freeze({
  maxConcurrentSubagents: 4, maxTotalSubagents: 20, timeoutSeconds: 1800, maxAiCredits: 20,
});
const MAX_LIST_RUNS = 50;
const MAX_PHASES = 50;
const memoryStores = new WeakMap();
const reply = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

const cleanText = (v, max) => (typeof v === 'string'
  ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max) : '');

function normalizeIso(value, fallback = null) {
  if (value === null) return null;
  if (typeof value !== 'string' || !value.trim()) return fallback;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

function isValidLimitValue(key, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  return INT_LIMIT_KEYS.has(key) ? Number.isInteger(value) && value >= 1 : value > 0;
}

function suggestNextLimitValue(limitKey, currentValue) {
  if (!LIMIT_KEY_SET.has(limitKey)) return null;
  if (typeof currentValue === 'number' && Number.isFinite(currentValue) && currentValue > 0) {
    return INT_LIMIT_KEYS.has(limitKey)
      ? Math.max(2, Math.ceil(currentValue * 2))
      : Math.round(currentValue * 2 * 1000) / 1000;
  }
  return DEFAULT_LIMIT_SUGGESTIONS[limitKey];
}

function validateLimitsOverride(rawLimits) {
  if (!isPlainObject(rawLimits)) return { ok: false, error: 'limits must be a plain object.' };
  const entries = Object.entries(rawLimits);
  if (entries.length === 0) return { ok: false, error: 'limits override must specify at least one valid limit key.' };
  const limits = {};
  for (const [key, value] of entries) {
    if (!LIMIT_KEY_SET.has(key)) return { ok: false, error: `Unsupported limit key: ${key}.` };
    if (!isValidLimitValue(key, value)) {
      const rule = INT_LIMIT_KEYS.has(key) ? 'an integer >= 1' : 'a positive number';
      return { ok: false, error: `Invalid value for ${key}: expected ${rule}.` };
    }
    limits[key] = value;
  }
  return { ok: true, limits };
}

function normalizeLimits(inputLimits, existingLimits) {
  const out = {};
  if (isPlainObject(existingLimits)) {
    for (const k of WORKFLOW_LIMIT_KEYS) if (isValidLimitValue(k, existingLimits[k])) out[k] = existingLimits[k];
  }
  if (isPlainObject(inputLimits)) {
    for (const k of WORKFLOW_LIMIT_KEYS) {
      if (!Object.hasOwn(inputLimits, k)) continue;
      if (inputLimits[k] === null) delete out[k];
      else if (isValidLimitValue(k, inputLimits[k])) out[k] = inputLimits[k];
    }
  }
  return out;
}

function normalizePhases(inputPhases, existingPhases) {
  const src = Array.isArray(inputPhases) ? inputPhases : (Array.isArray(existingPhases) ? existingPhases : []);
  return src.slice(0, MAX_PHASES).filter((item) => item && typeof item === 'object').map((phase, idx) => {
    const title = cleanText(phase.title, 160) || `Phase ${idx + 1}`;
    const detail = cleanText(phase.detail, 400);
    const status = PHASE_STATUS_SET.has(phase.status) ? phase.status : 'pending';
    return detail ? { title, detail, status } : { title, status };
  });
}

function normalizeLimitReached(input, existing, status, nowIso) {
  if (input === null) return null;
  if (input === undefined) {
    return (status === 'resuming' || status === 'completed') ? null : (existing ? structuredClone(existing) : null);
  }
  if (!isPlainObject(input)) return null;
  const rawKey = typeof input.limitKey === 'string' ? input.limitKey : (typeof input.key === 'string' ? input.key : '');
  const limitKey = LIMIT_KEY_SET.has(rawKey) ? rawKey : cleanText(rawKey, 64);
  const currentValue = typeof input.currentValue === 'number' && Number.isFinite(input.currentValue) ? input.currentValue : null;
  const suggestedRaw = input.suggestedValue;
  const suggestedValue = (LIMIT_KEY_SET.has(limitKey) && isValidLimitValue(limitKey, suggestedRaw))
    ? suggestedRaw
    : (typeof suggestedRaw === 'number' && Number.isFinite(suggestedRaw) && suggestedRaw > 0
      ? suggestedRaw : suggestNextLimitValue(limitKey, currentValue));
  return {
    limitKey,
    currentValue,
    suggestedValue,
    message: cleanText(input.message, 400),
    at: normalizeIso(input.at, nowIso),
  };
}

function normalizeWorkflowProjection(input, existing = null) {
  const src = isPlainObject(input) ? input : {};
  const prev = isPlainObject(existing) ? existing : {};
  const nowIso = new Date().toISOString();
  const runId = sanitizeId(src.runId ?? prev.runId);
  if (!runId) throw projectError(400, 'INVALID_WORKFLOW_RUN', 'Invalid workflow runId.');
  const status = STATUS_SET.has(src.status) ? src.status : (STATUS_SET.has(prev.status) ? prev.status : 'running');
  const phases = normalizePhases(src.phases, prev.phases);
  let currentPhaseIndex = null;
  if (Number.isInteger(src.currentPhaseIndex) && src.currentPhaseIndex >= 0) {
    currentPhaseIndex = phases.length > 0 ? Math.min(src.currentPhaseIndex, phases.length - 1) : src.currentPhaseIndex;
  } else if (src.currentPhaseIndex !== null) {
    const derived = phases.findIndex((p) => p.status === 'active' || p.status === 'paused' || p.status === 'failed');
    if (derived >= 0) currentPhaseIndex = derived;
    else if (Number.isInteger(prev.currentPhaseIndex) && prev.currentPhaseIndex >= 0) {
      currentPhaseIndex = phases.length > 0 ? Math.min(prev.currentPhaseIndex, phases.length - 1) : prev.currentPhaseIndex;
    }
  }
  const derivedTitle = currentPhaseIndex !== null && phases[currentPhaseIndex] ? phases[currentPhaseIndex].title : '';
  const updatedAt = normalizeIso(src.updatedAt, nowIso);
  return {
    runId,
    workflowName: Object.hasOwn(src, 'workflowName') ? cleanText(src.workflowName, 160) : cleanText(prev.workflowName, 160),
    projectId: cleanText(src.projectId ?? prev.projectId, 128),
    sessionId: sanitizeId(src.sessionId ?? prev.sessionId),
    hostId: sanitizeId(src.hostId ?? prev.hostId),
    status,
    phases,
    currentPhaseIndex,
    currentPhase: Object.hasOwn(src, 'currentPhase') ? cleanText(src.currentPhase, 160) : (derivedTitle || cleanText(prev.currentPhase, 160)),
    limits: normalizeLimits(src.limits, prev.limits),
    limitReached: normalizeLimitReached(src.limitReached, prev.limitReached, status, updatedAt),
    summary: Object.hasOwn(src, 'summary') ? cleanText(src.summary, 1000) : cleanText(prev.summary, 1000),
    error: Object.hasOwn(src, 'error') ? cleanText(src.error, 1000) : cleanText(prev.error, 1000),
    updatedAt,
    resumedAt: Object.hasOwn(src, 'resumedAt') ? normalizeIso(src.resumedAt, null) : normalizeIso(prev.resumedAt, null),
    resumedBy: Object.hasOwn(src, 'resumedBy')
      ? (src.resumedBy ? sanitizeId(src.resumedBy) || cleanText(src.resumedBy, 64) : null) : (prev.resumedBy || null),
  };
}

function workflowPartition(ownerMemberId, projectId) {
  if (typeof ownerMemberId !== 'string' || !ownerMemberId || ownerMemberId.length > 128) {
    throw projectError(400, 'INVALID_PROJECT_OWNER', 'Invalid Project owner.');
  }
  return `projectWorkflow:${Buffer.from(ownerMemberId, 'utf8').toString('base64url')}:${validateProjectId(projectId)}`;
}

function validateRunId(runId) {
  const safe = sanitizeId(runId);
  if (!safe || safe !== String(runId || '').trim()) throw projectError(400, 'INVALID_WORKFLOW_RUN', 'Invalid workflow runId.');
  return safe;
}

function getMemoryPartition(store, partitionKey, create = false) {
  let byPartition = memoryStores.get(store);
  if (!byPartition) {
    if (!create) return null;
    byPartition = new Map();
    memoryStores.set(store, byPartition);
  }
  let rows = byPartition.get(partitionKey);
  if (!rows && create) {
    rows = new Map();
    byPartition.set(partitionKey, rows);
  }
  return rows || null;
}

const sortWorkflowRuns = (runs) => runs.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  || String(a.runId || '').localeCompare(String(b.runId || '')));

async function listProjectWorkflowRuns({ ownerMemberId, projectId, store = getStore() }) {
  const partitionKey = workflowPartition(ownerMemberId, projectId);
  if (!store.sessionsTable) {
    const rows = getMemoryPartition(store, partitionKey, false);
    return sortWorkflowRuns(rows ? [...rows.values()].map((item) => structuredClone(item)) : []).slice(0, MAX_LIST_RUNS);
  }
  await store._ensureInit();
  const runs = [];
  for await (const row of store.sessionsTable.listEntities({ queryOptions: { filter: `PartitionKey eq '${partitionKey}'` } })) {
    if (typeof row.payloadJson === 'string') runs.push(JSON.parse(row.payloadJson));
  }
  return sortWorkflowRuns(runs).slice(0, MAX_LIST_RUNS);
}

async function getProjectWorkflowRun({ ownerMemberId, projectId, runId, store = getStore() }) {
  const partitionKey = workflowPartition(ownerMemberId, projectId);
  const rowKey = validateRunId(runId);
  if (!store.sessionsTable) {
    const hit = getMemoryPartition(store, partitionKey, false)?.get(rowKey);
    return hit ? structuredClone(hit) : null;
  }
  await store._ensureInit();
  try {
    const row = await store.sessionsTable.getEntity(partitionKey, rowKey);
    return row?.payloadJson ? JSON.parse(row.payloadJson) : null;
  } catch (error) {
    if (error.statusCode === 404) return null;
    throw error;
  }
}

async function upsertProjectWorkflowRun({ ownerMemberId, projectId, runId, patch, store = getStore() }) {
  const partitionKey = workflowPartition(ownerMemberId, projectId);
  const rowKey = validateRunId(runId);
  const existing = await getProjectWorkflowRun({ ownerMemberId, projectId, runId: rowKey, store });
  const next = normalizeWorkflowProjection({ ...(isPlainObject(patch) ? patch : {}), runId: rowKey, projectId }, existing);
  if (!store.sessionsTable) {
    getMemoryPartition(store, partitionKey, true).set(rowKey, structuredClone(next));
    return structuredClone(next);
  }
  await store._ensureInit();
  await store.sessionsTable.upsertEntity({ partitionKey, rowKey, payloadJson: JSON.stringify(next) }, 'Replace');
  return structuredClone(next);
}

async function broadcastWorkflowRunUpdate({ ownerMemberId, projectId, run, pubsub = webPubSub }) {
  const envelope = buildEnvelope(EVENT_TYPES.WORKFLOW_RUN_UPDATE, { projectId, run }, {
    projectId, runId: run.runId,
    ...(run.sessionId ? { sessionId: run.sessionId } : {}),
    ...(run.hostId ? { hostId: run.hostId } : {}),
  });
  const tasks = [
    pubsub.sendToGroup({ group: memberGroup(ownerMemberId), message: envelope }),
    pubsub.sendToUser({ userId: `user:${ownerMemberId}`, message: envelope }),
  ];
  if (run.sessionId) tasks.unshift(pubsub.sendToGroup({ group: sessionGroup(run.sessionId), message: envelope }));
  await Promise.allSettled(tasks);
  return envelope;
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw projectError(400, 'INVALID_WORKFLOW_RUN', 'Invalid JSON body.');
  }
}

async function resolveHostProjectAccess(store, hostAuth, projectId) {
  let matchedProject = null;
  let ownerMember = null;
  for (const owner of loadMembers().filter((m) => m.role === ROLES.OWNER)) {
    const candidate = await store.getProject(owner.memberId, projectId);
    if (candidate) { matchedProject = candidate; ownerMember = owner; break; }
  }
  if (!matchedProject || !ownerMember) throw projectError(404, 'PROJECT_NOT_FOUND', 'Project not found.');
  const node = hostAuth.agentNode || (typeof store.getAgentNode === 'function' ? await store.getAgentNode(hostAuth.hostId) : null);
  if (node && (node.enabled === false || node.disabled === true)) {
    throw projectError(403, 'WORKFLOW_HOST_FORBIDDEN', 'Host is disabled.');
  }
  if ((node?.ownerMemberId && node.ownerMemberId !== matchedProject.ownerMemberId)
    || (Array.isArray(node?.allowedMembers) && node.allowedMembers.length > 0
      && !node.allowedMembers.includes('*') && !node.allowedMembers.includes(matchedProject.ownerMemberId))
    || !canMemberAccessAgentNode(ownerMember, hostAuth.hostId, node)) {
    throw projectError(403, 'WORKFLOW_HOST_FORBIDDEN', 'Host does not belong to the Project owner.');
  }
  return matchedProject;
}

function workflowErrorReply(error, context) {
  if (typeof error?.code === 'string' && /^(INVALID_PROJECT|PROJECT_|INVALID_WORKFLOW|WORKFLOW_)/.test(error.code)
    && error.status >= 400 && error.status < 500) {
    return reply(error.status, { error: error.message, code: error.code });
  }
  context?.error?.('[projects/workflows] Request failed.', error?.name);
  throw error;
}

async function handleListProjectWorkflows(request, context) {
  try {
    const store = getStore();
    const member = authenticateMemberRequest(request);
    if (!member) return reply(401, { error: 'Unauthorized' });
    if (member.role !== ROLES.OWNER) return reply(403, { error: 'Forbidden' });
    const projectId = validateProjectId(request.params?.projectId);
    const project = await store.getProject(member.memberId, projectId);
    if (!project) return reply(404, { error: 'Project not found.', code: 'PROJECT_NOT_FOUND' });
    const runs = await listProjectWorkflowRuns({ ownerMemberId: project.ownerMemberId, projectId, store });
    return reply(200, { ok: true, projectId, runs });
  } catch (error) {
    return workflowErrorReply(error, context);
  }
}

async function handleUpsertProjectWorkflow(request, context) {
  try {
    const store = getStore();
    const projectId = validateProjectId(request.params?.projectId);
    const runId = validateRunId(request.params?.runId);
    const member = authenticateMemberRequest(request);
    let project;
    let authenticatedHostId = '';
    if (member) {
      if (member.role !== ROLES.OWNER) return reply(403, { error: 'Forbidden' });
      project = await store.getProject(member.memberId, projectId);
      if (!project) return reply(404, { error: 'Project not found.', code: 'PROJECT_NOT_FOUND' });
    } else {
      const hostAuth = await authenticateHostRequestAsync(request, store);
      if (!hostAuth) return reply(401, { error: 'Unauthorized' });
      project = await resolveHostProjectAccess(store, hostAuth, projectId);
      authenticatedHostId = hostAuth.hostId;
    }
    const body = await readJsonBody(request);
    if (!isPlainObject(body)) throw projectError(400, 'INVALID_WORKFLOW_RUN', 'Request body must be a JSON object.');
    const run = await upsertProjectWorkflowRun({
      ownerMemberId: project.ownerMemberId, projectId, runId,
      patch: authenticatedHostId ? { ...body, hostId: authenticatedHostId } : body, store,
    });
    await broadcastWorkflowRunUpdate({ ownerMemberId: project.ownerMemberId, projectId, run });
    return reply(200, { ok: true, run });
  } catch (error) {
    return workflowErrorReply(error, context);
  }
}

async function handleResumeProjectWorkflow(request, context) {
  try {
    const store = getStore();
    const member = authenticateMemberRequest(request);
    if (!member) return reply(401, { error: 'Unauthorized' });
    if (member.role !== ROLES.OWNER) return reply(403, { error: 'Forbidden' });
    const projectId = validateProjectId(request.params?.projectId);
    const runId = validateRunId(request.params?.runId);
    const project = await store.getProject(member.memberId, projectId);
    if (!project) return reply(404, { error: 'Project not found.', code: 'PROJECT_NOT_FOUND' });
    const existing = await getProjectWorkflowRun({ ownerMemberId: project.ownerMemberId, projectId, runId, store });
    if (!existing) return reply(404, { error: 'Workflow run not found.', code: 'WORKFLOW_RUN_NOT_FOUND' });
    if (!existing.hostId) return reply(409, { error: 'Workflow run has no assigned host.', code: 'WORKFLOW_HOST_MISSING' });
    const body = await readJsonBody(request);
    if (!isPlainObject(body)) throw projectError(400, 'INVALID_WORKFLOW_LIMITS', 'Request body must be a JSON object.');
    const checked = validateLimitsOverride(body.limits);
    if (!checked.ok) return reply(400, { error: checked.error, code: 'INVALID_WORKFLOW_LIMITS' });
    const mergedLimits = { ...(existing.limits || {}), ...checked.limits };
    const nowIso = new Date().toISOString();
    const run = await upsertProjectWorkflowRun({
      ownerMemberId: project.ownerMemberId, projectId, runId, store,
      patch: { status: 'resuming', limits: mergedLimits, limitReached: null, resumedAt: nowIso, resumedBy: member.memberId, updatedAt: nowIso },
    });
    const resumeEnvelope = buildEnvelope(
      EVENT_TYPES.WORKFLOW_RESUME,
      { runId: run.runId, projectId, sessionId: run.sessionId, limits: mergedLimits, approvedBy: member.memberId },
      { hostId: run.hostId, projectId, runId: run.runId, ...(run.sessionId ? { sessionId: run.sessionId } : {}) },
    );
    let dispatched = false;
    try {
      const result = await webPubSub.sendToGroup({ group: hostGroup(run.hostId), message: resumeEnvelope });
      dispatched = result?.sent === true;
    } catch { dispatched = false; }
    await broadcastWorkflowRunUpdate({ ownerMemberId: project.ownerMemberId, projectId, run });
    return reply(200, { ok: true, run, dispatched });
  } catch (error) {
    return workflowErrorReply(error, context);
  }
}

module.exports = {
  WORKFLOW_STATUSES, WORKFLOW_PHASE_STATUSES, WORKFLOW_LIMIT_KEYS,
  suggestNextLimitValue, validateLimitsOverride, normalizeWorkflowProjection, workflowPartition,
  listProjectWorkflowRuns, getProjectWorkflowRun, upsertProjectWorkflowRun, broadcastWorkflowRunUpdate,
  handleListProjectWorkflows, handleUpsertProjectWorkflow, handleResumeProjectWorkflow,
};
