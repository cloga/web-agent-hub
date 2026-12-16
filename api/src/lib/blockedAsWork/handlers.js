'use strict';

const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessAgentNode,
  canMemberAccessSession,
  findMemberById,
  verifySecret,
} = require('../auth');
const { ROLES } = require('../protocol');
const { getStore } = require('../store');
const {
  claimBlockedWorkOrder,
  completeReadonlyEvidenceTask,
  recordCriticVerdictToLedger,
  executeBlockedCompensation,
  recordExplicitL3Approval,
  inheritBlockedAsWorkContinuation,
  evaluateBlockedAsWork,
} = require('./lifecycle');
const { isPlainObject, validStrictId } = require('./state');

const reply = (status, jsonBody) => ({
  status,
  headers: { 'Cache-Control': 'no-store' },
  jsonBody,
});

const errorReply = (status, code, error, extra = {}) => reply(status, {
  ok: false,
  code,
  error,
  ...extra,
});

function getHeader(request, name) {
  if (!request || !request.headers) return '';
  if (typeof request.headers.get === 'function') {
    return String(request.headers.get(name) || '');
  }
  const lower = name.toLowerCase();
  for (const [key, val] of Object.entries(request.headers)) {
    if (key.toLowerCase() === lower) return String(val || '');
  }
  return '';
}

function readRouteParams(req) {
  const roomId = String(req?.params?.roomId || '').trim();
  const workOrderId = String(req?.params?.workOrderId || '').trim();
  if (!validStrictId(roomId) || !validStrictId(workOrderId)) return null;
  return { roomId, workOrderId };
}

function authenticateOwner(req, env) {
  const member = authenticateMemberRequest(req, env);
  if (!member) return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Authentication required.' };
  if (member.role !== ROLES.OWNER) return { ok: false, status: 403, code: 'OWNER_REQUIRED', error: 'Hub Owner role is required.' };
  return { ok: true, source: 'owner', actorId: member.memberId, member };
}

async function authenticateOwnerOrBoundHost(req, store, env, { roomId, workOrderId, allowVerifierHeader = false } = {}) {
  const hostToken = getHeader(req, 'x-hub-host-token');
  if (hostToken) {
    const hostAuth = await authenticateHostRequestAsync(req, store, env);
    const storedNode = hostAuth && typeof store.getAgentNode === 'function'
      ? (hostAuth.agentNode || await store.getAgentNode(hostAuth.hostId))
      : null;
    if (!hostAuth || storedNode?.enabled === false) {
      return { ok: false, status: 403, code: 'HOST_AUTH_REQUIRED', error: 'Authenticated enabled host credentials required.' };
    }
    const [room, order] = await Promise.all([
      store.getSession(roomId),
      store.getWorkOrder(roomId, workOrderId),
    ]);
    if (!room || !order) return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Work order not found.' };
    const member = findMemberById(order.createdBy?.memberId || room.memberId || '', env);
    if (!member || !canMemberAccessSession(member, room) || !canMemberAccessAgentNode(member, hostAuth.hostId, storedNode)) {
      return { ok: false, status: 403, code: 'AUTHORITY_REVOKED', error: 'Host is not authorized for this work order.' };
    }
    const boundHosts = new Set([
      ...(order.targetHostIds || []),
      ...Object.keys(order.nodes || {}),
      order.targetHostId,
      order.verifierHostId,
      order.blockedAsWork?.readonlyEvidenceTask?.assignedHostId,
    ].filter(Boolean));
    if (!boundHosts.has(hostAuth.hostId)) {
      return { ok: false, status: 403, code: 'HOST_NOT_BOUND', error: `Host "${hostAuth.hostId}" is not bound to this work order.` };
    }
    return {
      ok: true,
      source: 'host_token',
      actorId: hostAuth.hostId,
      hostId: hostAuth.hostId,
      member,
      agentNode: storedNode,
    };
  }

  if (allowVerifierHeader) {
    const verifierSecret = String(env?.HUB_BLOCKED_AS_WORK_VERIFIER_TOKEN || '').trim();
    const provided = getHeader(req, 'x-hub-verifier-token').trim();
    if (verifierSecret && provided && verifySecret(provided, verifierSecret)) {
      const room = await store.getSession(roomId);
      const member = room?.memberId ? findMemberById(room.memberId, env) : null;
      if (!room || !member) return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Work order room not found.' };
      return { ok: true, source: 'verifier_token', actorId: 'independent_verifier', member };
    }
  }

  return authenticateOwner(req, env);
}

async function handleGetBlockedAsWork(req, { store, env = process.env, now = Date.now } = {}) {
  const auth = authenticateOwner(req, env);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  store ||= getStore(env);
  const res = await evaluateBlockedAsWork({ store, ...params, nowMs: now() });
  if (!res.ok) return errorReply(res.status, res.code, res.error);
  return reply(200, { ok: true, evaluation: res.evaluation });
}

async function handleBlockedTakeover(req, { store, env = process.env, now = Date.now } = {}) {
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  store ||= getStore(env);
  const auth = await authenticateOwnerOrBoundHost(req, store, env, params);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const body = await req.json().catch(() => null);
  if (!isPlainObject(body)) return errorReply(400, 'INVALID_BODY', 'Expected a JSON object body.');

  const res = await claimBlockedWorkOrder({
    store,
    roomId: params.roomId,
    workOrderId: params.workOrderId,
    blockerType: body.blockerType,
    reason: body.reason,
    detectedAt: body.detectedAt,
    owner: body.owner,
    deadlineMs: body.deadlineMs,
    nextCheckMs: body.nextCheckMs,
    dependencies: body.dependencies,
    blockerCategory: body.blockerCategory,
    checkedControlPlanes: body.checkedControlPlanes,
    whyNotSelfHealable: body.whyNotSelfHealable,
    missingArtifacts: body.missingArtifacts,
    internalConflict: body.internalConflict,
    hostId: auth.source === 'host_token' ? auth.hostId : body.hostId,
    adapterType: body.adapterType,
    idempotencyKey: body.idempotencyKey,
    actorId: auth.actorId,
    nowMs: now(),
  });
  if (!res.ok) return errorReply(res.status, res.code, res.error);
  if (auth.source === 'host_token') {
    return reply(200, {
      ok: true,
      deduplicated: res.deduplicated === true,
      ack: {
        state: res.blockedAsWork.state,
        blockerType: res.blockedAsWork.blockerType,
        owner: res.blockedAsWork.owner,
        deadlineAt: res.blockedAsWork.deadlineAt,
        nextCheckAt: res.blockedAsWork.nextCheckAt,
        ...(res.readonlyEvidenceTask ? { readonlyEvidenceTaskId: res.readonlyEvidenceTask.taskId } : {}),
      },
    });
  }
  return reply(200, {
    ok: true,
    deduplicated: res.deduplicated === true,
    ...(res.downgradedFromHuman ? { downgradedFromHuman: true } : {}),
    blockedAsWork: res.blockedAsWork,
    ...(res.readonlyEvidenceTask ? { readonlyEvidenceTask: res.readonlyEvidenceTask } : {}),
  });
}

async function handleCompleteEvidenceTask(req, { store, env = process.env, now = Date.now } = {}) {
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  store ||= getStore(env);
  const auth = await authenticateOwnerOrBoundHost(req, store, env, params);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const body = await req.json().catch(() => null);
  if (!isPlainObject(body)) return errorReply(400, 'INVALID_BODY', 'Expected a JSON object body.');

  const res = await completeReadonlyEvidenceTask({
    store,
    roomId: params.roomId,
    workOrderId: params.workOrderId,
    taskId: String(body.taskId || '').trim(),
    evidenceRefs: body.evidenceRefs,
    redactedPreview: body.redactedPreview,
    hostId: auth.source === 'host_token' ? auth.hostId : body.hostId,
    adapterType: body.adapterType,
    idempotencyKey: body.idempotencyKey,
    actorId: auth.actorId,
    nowMs: now(),
  });
  if (!res.ok) return errorReply(res.status, res.code, res.error);
  if (auth.source === 'host_token') {
    return reply(200, {
      ok: true,
      deduplicated: res.deduplicated === true,
      ack: {
        taskId: res.readonlyEvidenceTask.taskId,
        status: res.readonlyEvidenceTask.status,
        consumesReworkBudget: false,
      },
    });
  }
  return reply(200, {
    ok: true,
    deduplicated: res.deduplicated === true,
    readonlyEvidenceTask: res.readonlyEvidenceTask,
    blockedAsWork: res.blockedAsWork,
  });
}

async function handleRecordCriticVerdict(req, { store, env = process.env, now = Date.now } = {}) {
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  store ||= getStore(env);
  const auth = await authenticateOwnerOrBoundHost(req, store, env, { ...params, allowVerifierHeader: true });
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const body = await req.json().catch(() => null);
  if (!isPlainObject(body)) return errorReply(400, 'INVALID_BODY', 'Expected a JSON object body.');

  const res = await recordCriticVerdictToLedger({
    store,
    roomId: params.roomId,
    workOrderId: params.workOrderId,
    body,
    actor: auth,
    env,
    nowMs: now(),
  });
  if (!res.ok) return errorReply(res.status, res.code, res.error, { counted: false });
  if (auth.source === 'host_token') {
    return reply(200, {
      ok: true,
      deduplicated: res.deduplicated === true,
      ack: {
        counted: res.counted === true,
        verdict: res.effectiveVerdict || res.verdict,
        verificationAttempts: res.verificationAttempts,
        boundedPivotClaimed: res.boundedPivotClaimed === true,
        pivotReasonCode: res.pivotDecision?.reasonCode || '',
      },
    });
  }
  return reply(200, {
    ok: true,
    deduplicated: res.deduplicated === true,
    counted: res.counted === true,
    verdict: res.effectiveVerdict || res.verdict,
    circuitBreakerTripped: res.circuitBreakerTripped === true,
    boundedPivotClaimed: res.boundedPivotClaimed === true,
    verificationAttempts: res.verificationAttempts,
    boundedPivot: res.boundedPivot,
    pivotDecision: res.pivotDecision || null,
    ...(res.readonlyEvidenceTask ? { readonlyEvidenceTask: res.readonlyEvidenceTask } : {}),
    blockedAsWork: res.blockedAsWork,
  });
}

async function handleExecuteCompensation(req, { store, env = process.env, now = Date.now } = {}) {
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  store ||= getStore(env);
  const auth = await authenticateOwnerOrBoundHost(req, store, env, params);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const body = await req.json().catch(() => null);
  if (!isPlainObject(body)) return errorReply(400, 'INVALID_BODY', 'Expected a JSON object body.');

  const res = await executeBlockedCompensation({
    store,
    roomId: params.roomId,
    workOrderId: params.workOrderId,
    kind: body.kind,
    idempotencyKey: body.idempotencyKey,
    summary: body.summary,
    requiresL3Approval: body.requiresL3Approval === true,
    actionExecutionMode: body.actionExecutionMode,
    hostId: auth.source === 'host_token' ? auth.hostId : body.hostId,
    adapterType: body.adapterType,
    evidenceRefs: body.evidenceRefs,
    actorId: auth.actorId,
    nowMs: now(),
  });
  if (!res.ok) return errorReply(res.status, res.code, res.error, { executed: false });
  if (auth.source === 'host_token') {
    return reply(200, {
      ok: true,
      executed: res.executed === true,
      deduplicated: res.deduplicated === true,
      ...(res.suppressedBy ? { suppressedBy: res.suppressedBy } : {}),
      ...(res.cooldownUntil ? { cooldownUntil: res.cooldownUntil } : {}),
    });
  }
  return reply(200, {
    ok: true,
    executed: res.executed === true,
    deduplicated: res.deduplicated === true,
    ...(res.suppressedBy ? { suppressedBy: res.suppressedBy } : {}),
    ...(res.cooldownUntil ? { cooldownUntil: res.cooldownUntil } : {}),
    ...(res.compensation ? { compensation: res.compensation } : {}),
    blockedAsWork: res.blockedAsWork,
  });
}

async function handleHandoffContinuation(req, { store, env = process.env, now = Date.now } = {}) {
  const auth = authenticateOwner(req, env);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  const body = await req.json().catch(() => null);
  if (!isPlainObject(body)) return errorReply(400, 'INVALID_BODY', 'Expected a JSON object body.');
  const targetRoomId = String(body.targetRoomId || params.roomId).trim();
  const targetWorkOrderId = String(body.targetWorkOrderId || '').trim();
  if (!validStrictId(targetRoomId) || !validStrictId(targetWorkOrderId)) {
    return errorReply(400, 'INVALID_TARGET_WORK_ORDER', 'Valid targetRoomId and targetWorkOrderId are required.');
  }

  store ||= getStore(env);
  const res = await inheritBlockedAsWorkContinuation({
    store,
    sourceRoomId: params.roomId,
    sourceWorkOrderId: params.workOrderId,
    targetRoomId,
    targetWorkOrderId,
    targetHostId: body.targetHostId,
    member: auth.member,
    idempotencyKey: body.idempotencyKey,
    nowMs: now(),
  });
  if (!res.ok) return errorReply(res.status, res.code, res.error);
  return reply(200, {
    ok: true,
    deduplicated: res.deduplicated === true,
    blockedAsWork: res.blockedAsWork,
  });
}

async function handleRecordL3Approval(req, { store, env = process.env, now = Date.now } = {}) {
  const auth = authenticateOwner(req, env);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  const body = await req.json().catch(() => null);
  if (!isPlainObject(body)) return errorReply(400, 'INVALID_BODY', 'Expected a JSON object body.');

  store ||= getStore(env);
  const res = await recordExplicitL3Approval({
    store,
    roomId: params.roomId,
    workOrderId: params.workOrderId,
    approvedHeadSha: body.approvedHeadSha,
    approvedActionKind: body.approvedActionKind,
    approvalNote: body.note,
    ttlMs: body.ttlMs,
    approvedBy: auth.actorId,
    nowMs: now(),
  });
  if (!res.ok) return errorReply(res.status, res.code, res.error);
  return reply(200, {
    ok: true,
    approval: res.approval,
    blockedAsWork: res.blockedAsWork,
  });
}

module.exports = {
  handleGetBlockedAsWork,
  handleBlockedTakeover,
  handleCompleteEvidenceTask,
  handleRecordCriticVerdict,
  handleExecuteCompensation,
  handleHandoffContinuation,
  handleRecordL3Approval,
};
