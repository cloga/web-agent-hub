'use strict';

const crypto = require('node:crypto');
const { app } = require('@azure/functions');
const {
  authenticateHostRequestAsync,
  canMemberAccessSession,
  findMemberById,
} = require('../lib/auth');
const {
  EVENT_TYPES,
  ROLES,
  buildEnvelope,
  hostGroup,
  sessionGroup,
  sanitizeId,
} = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { A2A_INLINE_MAX_CHARS, spillA2aTextPayload, buildA2aPayloadMeta } = require('../lib/a2aPayload');
const { consumeSourceCallback } = require('../lib/callbackReceipts');
const {
  sendToGroup: defaultSendToGroup,
  sendToUser: defaultSendToUser,
} = require('../lib/webPubSub');
const {
  createHumanDecision,
  recordHumanDecisionWake,
  resolveHumanDecision,
} = require('../lib/humanDecisions');
const {
  MAX_TASK_CHARS,
  cleanSingleLine,
  cleanMultiline,
  classifyHostActionOutcome,
  buildDirectHostActionPrompt,
  formatHostActionCallbackCard,
  publishCallbackCardIfNeeded,
  authorizeTargetHostForMember,
} = require('../lib/hostActionHelpers');

const MAX_SUMMARY_CHARS = 200;
const MAX_ANSWER_CHARS = A2A_INLINE_MAX_CHARS;
const MAX_ERROR_CHARS = 500;
const DEFAULT_ACTION_TIMEOUT_SECONDS = 180;
const MIN_ACTION_TIMEOUT_SECONDS = 15;
const MAX_ACTION_TIMEOUT_SECONDS = 300;
const DEFAULT_INLINE_WAIT_SECONDS = 90;
const MAX_INLINE_WAIT_SECONDS = 180;
const APPROVAL_WAIT_GRACE_MS = 300_000;
const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });

function isHostActionPolicyAllowed(member) {
  if (!member || !member.memberId) return false;
  if (member.role === ROLES.KID) return false;
  return String(member.approvalPolicy || '').trim().toLowerCase() !== 'deny_unsafe';
}

function getQueryParam(request, name) {
  if (request?.query && typeof request.query.get === 'function') return request.query.get(name);
  if (request?.query && typeof request.query === 'object') return request.query[name];
  if (request?.url) {
    try { return new URL(request.url, 'http://localhost').searchParams.get(name); } catch { return null; }
  }
  return null;
}

async function handleHostActionCreate(
  request,
  { store: injectedStore = null, sendToGroup = defaultSendToGroup, nowImpl = Date.now } = {},
) {
  const store = injectedStore || getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'UNAUTHORIZED', error: 'Invalid host token.' } };
  }

  const targetHostId = sanitizeId(request?.params?.hostId);
  if (!targetHostId) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_TARGET_HOST', error: 'Valid target hostId is required.' } };
  }
  if (targetHostId === hostAuth.hostId) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'SELF_ACTION_FORBIDDEN', error: 'Cannot run cross-host action against the same host; execute locally instead.' } };
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_BODY', error: 'Invalid JSON body.' } };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_BODY', error: 'Request body must be a JSON object.' } };
  }

  const sourceSessionId = sanitizeId(body.sourceSessionId);
  const sourceTurnId = sanitizeId(body.sourceTurnId || '');
  const summary = cleanSingleLine(body.summary, MAX_SUMMARY_CHARS);
  const task = cleanMultiline(body.task, MAX_TASK_CHARS);
  const workspaceId = sanitizeId(body.workspaceId || '');
  const workspacePath = typeof body.workspacePath === 'string' ? cleanSingleLine(body.workspacePath, 500) : '';
  if (!sourceSessionId || !summary || !task) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_PARAMS', error: 'sourceSessionId, summary, and task are required.' } };
  }

  // Strict 1-hop guard prevents A -> B -> C propagation.
  const hopCount = Number.isFinite(Number(body.hopCount)) ? Math.max(0, Math.floor(Number(body.hopCount))) : 0;
  if (hopCount >= 1) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'HOP_LIMIT_EXCEEDED', error: 'Direct cross-host action is strictly limited to 1 hop.' } };
  }

  const sourceSession = await store.getSession(sourceSessionId);
  if (!sourceSession || sourceSession.archivedAt || sourceSession.hostId !== hostAuth.hostId) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'SOURCE_SESSION_FORBIDDEN', error: 'Source session does not belong to this host.' } };
  }
  if (sourceSession.isSuperMaster || sourceSession.kind === 'room' || sourceSession.workOrderId || Boolean(sourceSession.sessionRole)) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'SOURCE_NOT_ALLOWED', error: 'Direct cross-host action is only allowed from ordinary direct sessions.' } };
  }
  const sourceMode = String(
    sourceSession.executionMode
    || sourceSession.chatPreferences?.executionMode
    || body.executionMode
    || '',
  ).trim().toLowerCase();
  if (sourceMode === 'readonly' || sourceMode === 'no_tools') {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'READONLY_SESSION_FORBIDDEN', error: 'Read-only or no-tools sessions cannot initiate cross-host write actions.' } };
  }

  const member = findMemberById(sourceSession.memberId);
  if (!member) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'MEMBER_NOT_FOUND', error: 'Source session member is no longer active.' } };
  }
  if (!isHostActionPolicyAllowed(member)) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'HOST_ACTION_POLICY_DENIED', error: 'Member policy does not permit cross-host write actions.' } };
  }

  const now = nowImpl();
  const targetCheck = await authorizeTargetHostForMember(store, member, targetHostId, workspaceId, now);
  if (!targetCheck.ok) {
    return { status: targetCheck.status, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: targetCheck.code, error: targetCheck.error } };
  }

  const rawActionTimeout = Number(body.actionTimeoutSeconds ?? body.timeoutSeconds);
  const actionTimeoutSeconds = Number.isFinite(rawActionTimeout) && rawActionTimeout > 0
    ? Math.max(MIN_ACTION_TIMEOUT_SECONDS, Math.min(MAX_ACTION_TIMEOUT_SECONDS, Math.floor(rawActionTimeout)))
    : DEFAULT_ACTION_TIMEOUT_SECONDS;
  const rawWaitSec = Number(body.waitSeconds);
  const waitSeconds = Number.isFinite(rawWaitSec) && rawWaitSec >= 0
    ? Math.min(MAX_INLINE_WAIT_SECONDS, Math.floor(rawWaitSec))
    : DEFAULT_INLINE_WAIT_SECONDS;

  const runId = `hac_${now}_${crypto.randomBytes(4).toString('hex')}`;
  const approvalId = `apr_${runId}`;
  const nowIso = new Date(now).toISOString();
  const inlineWaitDeadlineAt = new Date(now + APPROVAL_WAIT_GRACE_MS + waitSeconds * 1000).toISOString();
  const targetDisplayName = targetCheck.merged.displayName || targetHostId;
  const prompt = buildDirectHostActionPrompt({ sourceSession, sourceHostId: hostAuth.hostId, targetHostId, targetDisplayName, summary, task });
  const approvalTitle = `跨机执行 · ${targetDisplayName}`.slice(0, 120);
  const requesterLabel = cleanSingleLine(member.displayName || member.memberId, 40);
  const scopeParts = [`发起人：${requesterLabel} (${member.role || 'member'})`];
  if (workspaceId) scopeParts.push(`workspaceId：${workspaceId}`);
  if (workspacePath) scopeParts.push(`路径：${workspacePath}`);
  const headerLine = `${summary}（${scopeParts.join(' · ')}）`;
  const remainingForTask = Math.max(60, 496 - headerLine.length);
  const taskPreview = task.length > remainingForTask ? `${task.slice(0, remainingForTask - 1)}…` : task;
  const approvalSummary = `${headerLine}\n\n${taskPreview}`.slice(0, 500);

  let decisionId = '';
  if (typeof store.getHumanDecisions === 'function' && typeof store.saveHumanDecisions === 'function') {
    const decRes = await createHumanDecision(store, {
      memberId: member.memberId,
      sourceSessionId,
      sourceTurnId,
      sourceSessionTitle: sourceSession.title || sourceSessionId,
      approvalId,
      hostActionRunId: runId,
      hostId: hostAuth.hostId,
      title: approvalTitle,
      summary: approvalSummary,
      category: 'host_action',
      options: [
        { id: 'allowed-once', label: '批准执行', style: 'primary' },
        { id: 'rejected', label: '拒绝', style: 'danger' },
      ],
      now,
    });
    if (decRes?.ok && decRes.decision) {
      decisionId = decRes.decision.decisionId || decRes.decision.id || '';
    }
  }

  const runRecord = {
    runId,
    kind: 'host_action',
    sourceSessionId,
    sourceTurnId,
    sourceHostId: hostAuth.hostId,
    superMasterSessionId: sourceSessionId,
    targetHostId,
    targetDisplayName,
    memberId: member.memberId,
    summary,
    task,
    prompt,
    ...(workspaceId ? { workspaceId } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    approvalId,
    decisionId,
    actionTimeoutSeconds,
    hopCount: hopCount + 1,
    executionMode: 'hitl',
    allowWrite: true,
    targets: [targetHostId],
    status: 'pending_approval',
    notifySessionOnComplete: waitSeconds === 0,
    consumedInline: false,
    callbackClaimId: '',
    callbackMessageId: '',
    inlineWaitDeadlineAt,
    results: [{
      hostId: targetHostId,
      displayName: targetDisplayName,
      status: 'pending',
      answer: '',
      sources: [],
      error: '',
      checkedAt: nowIso,
    }],
    createdAt: nowIso,
    approvedAt: '',
    approvedBy: '',
    completedAt: '',
    deadlineAt: '',
  };

  await store.saveSuperMasterRun(runRecord);

  // Immediately pop inline approval banner inside the originating session stream.
  await sendToGroup({
    group: sessionGroup(sourceSessionId),
    message: buildEnvelope(EVENT_TYPES.TURN_APPROVAL_REQUEST, {
      approvalId,
      decisionId,
      hostActionRunId: runId,
      targetHostId,
      toolName: 'run_host_action',
      title: approvalTitle,
      summary: approvalSummary,
    }, {
      sessionId: sourceSessionId,
      hostId: hostAuth.hostId,
      ...(sourceTurnId ? { turnId: sourceTurnId } : {}),
    }),
  }).catch(() => {});

  return {
    status: 202,
    headers: NO_STORE_HEADERS,
    jsonBody: {
      ok: true,
      runId,
      approvalId,
      decisionId,
      targetHostId,
      targetDisplayName,
      status: 'pending_approval',
    },
  };
}

/**
 * Hub-authoritative approval transition called ONLY by authenticated human member endpoints
 * (inline chat card in pubsub.js or global Decision Inbox in decisions.js).
 */
async function resolveHostActionApproval({
  store: injectedStore = null,
  runId: explicitRunId = '',
  approvalId = '',
  expectedSessionId = '',
  member,
  decision = 'rejected',
  fromInbox = false,
  sendToUser = defaultSendToUser,
  sendToGroup = defaultSendToGroup,
  nowImpl = Date.now,
} = {}) {
  const store = injectedStore || getStore();
  if (!member || !member.memberId) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Signed-in member required.' };
  }
  const cleanRunId = sanitizeId(explicitRunId || (typeof approvalId === 'string' && approvalId.startsWith('apr_hac_') ? approvalId.slice(4) : ''));
  if (!cleanRunId || !cleanRunId.startsWith('hac_')) {
    return { ok: false, status: 400, code: 'INVALID_RUN_ID', error: 'Invalid host action runId.' };
  }

  const run = await store.getSuperMasterRun(cleanRunId);
  if (!run || run.kind !== 'host_action') {
    return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Host action run not found.' };
  }
  if (expectedSessionId && run.sourceSessionId !== expectedSessionId) {
    return { ok: false, status: 403, code: 'FORBIDDEN', error: 'Host action does not belong to this session.' };
  }
  if (member.role !== ROLES.OWNER && run.memberId !== member.memberId) {
    return { ok: false, status: 403, code: 'FORBIDDEN', error: 'Forbidden: cannot approve another member host action.' };
  }

  const sourceSession = typeof store.getSession === 'function'
    ? await store.getSession(run.sourceSessionId).catch(() => null)
    : null;
  if (sourceSession) {
    const sourceNode = typeof store.getAgentNode === 'function' ? await store.getAgentNode(sourceSession.hostId) : null;
    if (!canMemberAccessSession(member, sourceSession, sourceNode)) {
      return { ok: false, status: 403, code: 'FORBIDDEN', error: 'Forbidden: no access to source session.' };
    }
  }

  const normalizedDecision = decision === 'allowed-once' ? 'allowed-once' : 'rejected';
  const now = nowImpl();
  const nowIso = new Date(now).toISOString();

  if (run.status !== 'pending_approval') {
    return {
      ok: true,
      alreadyResolved: true,
      runId: cleanRunId,
      status: run.status,
      dispatched: run.status === 'running' || run.status === 'completed',
    };
  }

  const broadcastApprovalClosed = async () => {
    if (!run.sourceSessionId) return;
    await sendToGroup({
      group: sessionGroup(run.sourceSessionId),
      message: buildEnvelope(EVENT_TYPES.TURN_APPROVAL_DECISION, {
        approvalId: run.approvalId,
        hostActionRunId: cleanRunId,
        decision: normalizedDecision,
        fromInbox: Boolean(fromInbox),
      }, {
        sessionId: run.sourceSessionId,
        hostId: run.sourceHostId,
        ...(run.sourceTurnId ? { turnId: run.sourceTurnId } : {}),
      }),
    }).catch(() => {});
  };

  const syncDecisionInbox = async (wakeStatus) => {
    if (fromInbox || !run.decisionId || typeof store.getHumanDecisions !== 'function') return;
    const res = await resolveHumanDecision(store, {
      decisionId: run.decisionId,
      member,
      optionId: normalizedDecision,
      note: '已在原会话处理',
      action: 'resolve',
    }).catch(() => null);
    if (res?.ok && !res.alreadyResolved) {
      await recordHumanDecisionWake(store, {
        decisionId: run.decisionId,
        wakeStatus,
        wakeAttempts: 1,
      }).catch(() => {});
    }
  };

  if (normalizedDecision !== 'allowed-once') {
    const rejectNonce = `rej_${crypto.randomBytes(6).toString('hex')}`;
    const rejected = await store.mutateSuperMasterRun(cleanRunId, (latest) => {
      if (!latest || latest.status !== 'pending_approval') return null;
      return {
        ...latest,
        status: 'rejected',
        rejectNonce,
        approvedBy: member.memberId,
        completedAt: nowIso,
        results: (latest.results || []).map((r) => ({ ...r, status: 'cancelled', error: '用户已拒绝本次跨机操作。', checkedAt: nowIso })),
      };
    });
    const wonReject = Boolean(rejected && rejected.rejectNonce === rejectNonce);
    if (wonReject) {
      await syncDecisionInbox('host_synced');
      await broadcastApprovalClosed();
    }
    return {
      ok: true,
      alreadyResolved: !wonReject,
      runId: cleanRunId,
      status: rejected?.status || run.status,
      dispatched: false,
    };
  }

  // Always authorize and execute under the originating requester's identity/role/workspace
  // (never escalate a non-owner request to an approving Owner's role or workspace).
  const requester = findMemberById(run.memberId);
  if (!requester) {
    return {
      ok: false,
      status: 403,
      code: 'MEMBER_NOT_FOUND',
      authorized: false,
      dispatched: false,
      error: 'Requesting member is no longer active.',
    };
  }
  if (!isHostActionPolicyAllowed(requester) || !isHostActionPolicyAllowed(member)) {
    return {
      ok: false,
      status: 403,
      code: 'HOST_ACTION_POLICY_DENIED',
      authorized: false,
      dispatched: false,
      error: 'Member policy does not permit cross-host write actions.',
    };
  }

  // Re-verify target host ACL and online state for the requester (and approver if distinct).
  const requesterCheck = await authorizeTargetHostForMember(store, requester, run.targetHostId, run.workspaceId || '', now);
  if (!requesterCheck.ok) {
    return {
      ok: false,
      status: requesterCheck.status,
      code: requesterCheck.code,
      authorized: requesterCheck.status !== 403,
      dispatched: false,
      error: requesterCheck.error,
    };
  }
  if (member.memberId !== requester.memberId) {
    const approverCheck = await authorizeTargetHostForMember(store, member, run.targetHostId, run.workspaceId || '', now);
    if (!approverCheck.ok) {
      return {
        ok: false,
        status: approverCheck.status,
        code: approverCheck.code,
        authorized: approverCheck.status !== 403,
        dispatched: false,
        error: approverCheck.error,
      };
    }
  }

  const timeoutSec = Math.max(
    MIN_ACTION_TIMEOUT_SECONDS,
    Math.min(MAX_ACTION_TIMEOUT_SECONDS, Number(run.actionTimeoutSeconds) || DEFAULT_ACTION_TIMEOUT_SECONDS),
  );
  const deadlineAt = new Date(now + timeoutSec * 1000).toISOString();
  const inlineDeadlineMs = Date.parse(run.inlineWaitDeadlineAt || '');
  const approvedAfterInlineWindow = Number.isFinite(inlineDeadlineMs) && now > inlineDeadlineMs;

  const approveNonce = `apr_${crypto.randomBytes(6).toString('hex')}`;
  const transitioned = await store.mutateSuperMasterRun(cleanRunId, (latest) => {
    if (!latest || latest.status !== 'pending_approval') return null;
    return {
      ...latest,
      status: 'running',
      approveNonce,
      approvedAt: nowIso,
      approvedBy: member.memberId,
      deadlineAt,
      notifySessionOnComplete: Boolean(latest.notifySessionOnComplete || approvedAfterInlineWindow),
    };
  });

  if (!transitioned || transitioned.approveNonce !== approveNonce) {
    return {
      ok: true,
      alreadyResolved: true,
      runId: cleanRunId,
      status: transitioned?.status || 'running',
      dispatched: transitioned?.status === 'running' || transitioned?.status === 'completed',
    };
  }

  const payload = {
    runId: cleanRunId,
    sourceSessionId: run.sourceSessionId,
    sourceHostId: run.sourceHostId,
    summary: run.summary,
    task: run.task,
    prompt: run.prompt,
    ...(run.workspaceId ? { workspaceId: run.workspaceId } : {}),
    ...(run.workspacePath ? { workspacePath: run.workspacePath } : {}),
    hopCount: 1,
    timeoutMs: timeoutSec * 1000,
    deadlineAt,
    approvedBy: member.memberId,
    approvedAt: nowIso,
    member: {
      memberId: requester.memberId,
      displayName: requester.displayName,
      role: requester.role,
      workspaceKey: requester.workspaceKey,
      approvalPolicy: requester.approvalPolicy,
    },
  };

  const envelope = buildEnvelope(EVENT_TYPES.HOST_ACTION_RUN, payload, {
    sessionId: run.sourceSessionId,
    hostId: run.targetHostId,
  });

  let dispatched = false;
  let dispatchErr = '';
  try {
    const dispatch = await sendToUser({ userId: hostGroup(run.targetHostId), message: envelope });
    dispatched = Boolean(dispatch?.sent === true);
    if (!dispatched) dispatchErr = dispatch?.error || 'Web PubSub failed to deliver host action to target host.';
  } catch (err) {
    dispatchErr = err?.message || 'Failed to deliver host action to target host.';
  }

  if (!dispatched) {
    // Revert cleanly to pending_approval so Decision Inbox retry can re-dispatch once target host reconnects.
    await store.mutateSuperMasterRun(cleanRunId, (latest) => {
      if (!latest || latest.status !== 'running' || latest.approveNonce !== approveNonce) return null;
      const entry = latest.results?.[0];
      if (entry && entry.status !== 'pending') return null;
      return { ...latest, status: 'pending_approval', approveNonce: '', approvedAt: '', approvedBy: '', deadlineAt: '' };
    }).catch(() => {});
    return {
      ok: false,
      status: 502,
      code: 'DISPATCH_FAILED',
      authorized: true,
      dispatched: false,
      error: dispatchErr,
    };
  }

  await syncDecisionInbox('host_synced');
  await broadcastApprovalClosed();

  return {
    ok: true,
    alreadyResolved: false,
    runId: cleanRunId,
    status: 'running',
    authorized: true,
    dispatched: true,
    deadlineAt,
  };
}

async function handleHostActionReadback(request, { store: injectedStore = null } = {}) {
  const store = injectedStore || getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'UNAUTHORIZED', error: 'Invalid host token.' } };
  }

  const runId = sanitizeId(request?.params?.runId);
  const sourceSessionId = sanitizeId(getQueryParam(request, 'sourceSessionId'));
  if (!runId || !sourceSessionId) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_PARAMS', error: 'runId and sourceSessionId are required.' } };
  }

  let run = await store.getSuperMasterRun(runId);
  if (!run || run.kind !== 'host_action') {
    return { status: 404, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'NOT_FOUND', error: 'Host action run not found.' } };
  }
  if (run.sourceHostId !== hostAuth.hostId || run.sourceSessionId !== sourceSessionId) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'FORBIDDEN', error: 'Run does not belong to this host/session.' } };
  }

  const terminal = ['completed', 'failed', 'timeout', 'rejected', 'cancelled'].includes(String(run.status || ''));
  if (terminal) {
    const marked = await store.mutateSuperMasterRun(runId, (latest) => (
      latest && !latest.consumedInline ? { ...latest, consumedInline: true } : null
    ));
    if (marked) run = marked;
    await consumeSourceCallback(store, sourceSessionId, 'host', runId);
  }

  const entry = Array.isArray(run.results) && run.results[0] ? run.results[0] : null;
  return {
    status: 200,
    headers: NO_STORE_HEADERS,
    jsonBody: {
      ok: true,
      runId,
      decisionId: run.decisionId || '',
      approvalId: run.approvalId || '',
      targetHostId: run.targetHostId || entry?.hostId || '',
      targetDisplayName: run.targetDisplayName || entry?.displayName || '',
      summary: run.summary || '',
      status: String(run.status || 'pending_approval'),
      answer: String(entry?.answer || ''),
      ...buildA2aPayloadMeta(entry),
      error: String(entry?.error || ''),
      callbackMessageId: run.callbackMessageId || '',
      createdAt: run.createdAt || '',
      approvedAt: run.approvedAt || '',
      completedAt: run.completedAt || '',
    },
  };
}

async function handleHostActionDetach(
  request,
  { store: injectedStore = null, sendToGroup = defaultSendToGroup, enqueueSessionTurnImpl = null } = {},
) {
  const store = injectedStore || getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'UNAUTHORIZED', error: 'Invalid host token.' } };
  }

  const runId = sanitizeId(request?.params?.runId);
  let body = {};
  try { body = await request.json(); } catch {}
  const sourceSessionId = sanitizeId(body?.sourceSessionId || getQueryParam(request, 'sourceSessionId'));
  if (!runId || !sourceSessionId) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_PARAMS', error: 'runId and sourceSessionId are required.' } };
  }

  const run = await store.getSuperMasterRun(runId);
  if (!run || run.kind !== 'host_action') {
    return { status: 404, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'NOT_FOUND', error: 'Host action run not found.' } };
  }
  if (run.sourceHostId !== hostAuth.hostId || run.sourceSessionId !== sourceSessionId) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'FORBIDDEN', error: 'Run does not belong to this host/session.' } };
  }

  const updated = await store.mutateSuperMasterRun(runId, (latest) => (
    latest ? { ...latest, notifySessionOnComplete: true } : null
  )) || run;

  if (['completed', 'failed', 'timeout'].includes(String(updated.status || '')) && !updated.callbackMessageId && !updated.consumedInline) {
    await publishCallbackCardIfNeeded(store, updated, { sendToGroup, enqueueSessionTurnImpl });
  }

  return {
    status: 200,
    headers: NO_STORE_HEADERS,
    jsonBody: { ok: true, runId, status: updated.status, notifySessionOnComplete: true },
  };
}

async function handleHostActionReply(
  request,
  { store: injectedStore = null, sendToGroup = defaultSendToGroup, enqueueSessionTurnImpl = null, nowImpl = Date.now } = {},
) {
  const store = injectedStore || getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'UNAUTHORIZED', error: 'Invalid host token.' } };
  }

  const runId = sanitizeId(request?.params?.runId);
  if (!runId) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_RUN_ID', error: 'Missing runId.' } };
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_BODY', error: 'Invalid JSON body.' } };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_BODY', error: 'Body must be a JSON object.' } };
  }

  const run = await store.getSuperMasterRun(runId);
  if (!run || run.kind !== 'host_action') {
    return { status: 404, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'NOT_FOUND', error: 'Host action run not found.' } };
  }
  if (run.targetHostId !== hostAuth.hostId) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'FORBIDDEN', error: 'Host is not the target of this action run.' } };
  }

  const rawAnswer = cleanMultiline(body.answer || '', 10 * 1024 * 1024);
  const outcome = classifyHostActionOutcome(
    body.status,
    rawAnswer,
    cleanSingleLine(body.error || '', MAX_ERROR_CHARS),
  );
  const spilled = await spillA2aTextPayload(store, {
    scopeSessionId: run.sourceSessionId,
    text: outcome.answer,
    inlineMaxChars: MAX_ANSWER_CHARS,
    kind: 'a2a_host_action',
    filename: `${runId}.txt`,
    createdBy: hostAuth.hostId,
  });
  const finalStatus = outcome.status;
  const answer = spilled.text;
  const payloadMeta = buildA2aPayloadMeta(spilled);
  const error = outcome.error;
  const now = nowImpl();
  const nowIso = new Date(now).toISOString();

  const replyNonce = `rep_${crypto.randomBytes(6).toString('hex')}`;
  const updated = await store.mutateSuperMasterRun(runId, (latest) => {
    if (!latest || latest.status !== 'running') return null;
    const inlineDeadlineMs = Date.parse(latest.inlineWaitDeadlineAt || '');
    const pastInlineWait = Number.isFinite(inlineDeadlineMs) && now > inlineDeadlineMs;
    return {
      ...latest,
      status: finalStatus,
      replyNonce,
      completedAt: nowIso,
      notifySessionOnComplete: Boolean(latest.notifySessionOnComplete || pastInlineWait),
      results: [{
        hostId: latest.targetHostId,
        displayName: latest.targetDisplayName || latest.targetHostId,
        status: finalStatus,
        answer,
        ...payloadMeta,
        sources: [latest.targetDisplayName || latest.targetHostId],
        error,
        checkedAt: nowIso,
      }],
    };
  });

  if (!updated || updated.replyNonce !== replyNonce) {
    return { status: 409, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'ACTION_REPLY_CONFLICT', error: 'Host action run is no longer accepting replies.' } };
  }

  let callbackPosted = false;
  let callbackWakeStatus = '';
  if (updated.notifySessionOnComplete && !updated.consumedInline) {
    const saved = await publishCallbackCardIfNeeded(store, updated, { sendToGroup, enqueueSessionTurnImpl });
    callbackPosted = Boolean(saved);
    if (callbackPosted) {
      const latestAfterWake = await store.getSuperMasterRun(runId).catch(() => null);
      callbackWakeStatus = String(latestAfterWake?.callbackWakeStatus || '');
    }
  }

  return {
    status: 200,
    headers: NO_STORE_HEADERS,
    jsonBody: { ok: true, runId, status: finalStatus, callbackPosted, ...(callbackWakeStatus ? { callbackWakeStatus } : {}) },
  };
}

app.http('hostActionPost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'hosts/{hostId}/action',
  handler: (request) => handleHostActionCreate(request),
});

app.http('hostActionGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'hosts/action/{runId}',
  handler: (request) => handleHostActionReadback(request),
});

app.http('hostActionDetach', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'hosts/action/{runId}/detach',
  handler: (request) => handleHostActionDetach(request),
});

app.http('hostActionReply', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'hosts/action/{runId}/reply',
  handler: (request) => handleHostActionReply(request),
});

module.exports = {
  handleHostActionCreate,
  handleHostActionReadback,
  handleHostActionDetach,
  handleHostActionReply,
  resolveHostActionApproval,
  formatHostActionCallbackCard,
};
