'use strict';

const { CHIEF_READONLY, deniesChiefMutation } = require('../lib/chiefTurnAccess');
const { app } = require('@azure/functions');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessAgentNode,
  canMemberAccessSession,
  findMemberById,
} = require('../lib/auth');
const { EVENT_TYPES, ROLES, buildEnvelope, hostGroup, sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { sendToGroup } = require('../lib/webPubSub');
const {
  ALLOWED_STATUSES,
  createHumanDecision,
  getHumanDecisionForMember,
  listHumanDecisions,
  recordHumanDecisionWake,
  resolveHumanDecision,
} = require('../lib/humanDecisions');
const {
  INTERNAL_SESSION_ROLES,
  canMemberDismissSessionAttention,
  collectDerivedPendingDecisions,
  mergeStandaloneAndDerivedDecisions,
} = require('../lib/humanDecisionAggregator');
const { loadNodeAndHostMaps } = require('../lib/roomParticipants');
const { createDecisionDispatchProjector } = require('../lib/humanDecisionLedgerSource');
const {
  buildDecisionClientItemId,
  detectAcrossSourceAndSuccessor,
  wakeOrWriteBackDecisionSource,
} = require('../lib/humanDecisionWake');
const { resolveHostActionApproval } = require('./hostAction');
const { broadcastChiefHandoffInboxChanged, resolveChiefHandoffApproval } = require('../lib/chiefHandoffApproval');

const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });
const TERMINAL_WOKEN_STATUSES = new Set([
  'dispatched',
  'queued',
  'approval_dispatched',
  'question_dispatched',
  'host_synced',
]);

async function dispatchChiefHandoffDecision(store, member, item) {
  const isApprove = item.status === 'resolved' && item.chosenOption?.id === 'allowed-once';
  const decision = isApprove ? 'allowed-once' : 'rejected';
  const res = await resolveChiefHandoffApproval({
    store,
    runId: item.chiefHandoffRunId,
    approvalId: item.approvalId || '',
    member,
    decision,
    fromInbox: true,
  });
  if (!isApprove) {
    const authorized = res.authorized !== false && res.status !== 403;
    return {
      authorized,
      dispatched: Boolean(res.ok),
      sessionWakeStatus: !authorized ? 'forbidden' : (item.status === 'dismissed' ? 'dismissed' : 'host_synced'),
      wakeTurnId: '',
      wakeError: !authorized ? '当前账号无权操作该转交 Chief 审批单。' : '',
    };
  }
  const authorized = res.authorized !== false && res.status !== 403;
  if (res.ok && res.dispatched) {
    return {
      authorized: true,
      dispatched: true,
      sessionWakeStatus: res.queued ? 'queued' : 'dispatched',
      wakeTurnId: res.turnId || '',
      wakeError: '',
    };
  }
  if (res.ok && res.status === 'rejected') {
    return {
      authorized: true,
      dispatched: false,
      sessionWakeStatus: 'host_synced',
      wakeTurnId: '',
      wakeError: '',
    };
  }
  return {
    authorized,
    dispatched: false,
    sessionWakeStatus: authorized ? 'dispatch_failed' : 'forbidden',
    wakeTurnId: '',
    wakeError: authorized
      ? (res.error || '转交 Chief 派发失败，请确认 Chief 会话与宿主机在线后重试。')
      : '当前账号无权向 Chief 派发该任务。',
  };
}

async function dispatchHostActionDecision(store, member, item, { sendToUserImpl = null, sendToGroupImpl = null } = {}) {
  const decision = item.status === 'resolved' && item.chosenOption?.id === 'allowed-once'
    ? 'allowed-once'
    : 'rejected';
  const res = await resolveHostActionApproval({
    store,
    runId: item.hostActionRunId,
    approvalId: item.approvalId || '',
    member,
    decision,
    fromInbox: true,
    ...(typeof sendToUserImpl === 'function' ? { sendToUser: sendToUserImpl } : {}),
    ...(typeof sendToGroupImpl === 'function' ? { sendToGroup: sendToGroupImpl } : {}),
  });
  if (decision !== 'allowed-once') {
    return { authorized: res.status !== 403, dispatched: Boolean(res.ok) };
  }
  return { authorized: res.authorized !== false && res.status !== 403, dispatched: Boolean(res.ok && res.dispatched) };
}

async function dispatchHostApprovalDecision(store, member, item, sendToGroupImpl) {
  const dispatchFn = typeof sendToGroupImpl === 'function' ? sendToGroupImpl : sendToGroup;
  try {
    const node = typeof store.getAgentNode === 'function' ? await store.getAgentNode(item.hostId) : null;
    let canDispatch = canMemberAccessAgentNode(member, item.hostId, node);
    if (canDispatch && item.sourceSessionId) {
      const session = typeof store.getSession === 'function' ? await store.getSession(item.sourceSessionId) : null;
      canDispatch = Boolean(
        session
        && !session.archivedAt
        && session.hostId === item.hostId
        && canMemberAccessSession(member, session, node),
      );
    }
    if (!canDispatch) return { authorized: false, dispatched: false };
    const dispatch = await dispatchFn({
      group: hostGroup(item.hostId),
      message: buildEnvelope(
        EVENT_TYPES.TURN_APPROVAL_DECISION,
        {
          approvalId: item.approvalId,
          decision: item.status === 'resolved' && item.chosenOption?.id === 'allowed-once'
            ? 'allowed-once'
            : 'rejected',
          fromInbox: true,
        },
        {
          sessionId: item.sourceSessionId || undefined,
          hostId: item.hostId,
          turnId: item.sourceTurnId || undefined,
        },
      ),
    });
    return { authorized: true, dispatched: Boolean(dispatch?.sent) };
  } catch {
    return { authorized: true, dispatched: false };
  }
}

function readQueryParam(request, name) {
  if (request?.query && typeof request.query.get === 'function') return String(request.query.get(name) || '');
  if (request?.query && typeof request.query === 'object') return String(request.query[name] || '');
  if (typeof request?.url === 'string') {
    try { return String(new URL(request.url, 'http://localhost').searchParams.get(name) || ''); } catch { return ''; }
  }
  return '';
}

async function resolveCallerForCreate(request, store, sessionIdHint = '') {
  const directMember = authenticateMemberRequest(request, process.env);
  if (directMember) {
    const sid = sanitizeId(sessionIdHint || '');
    let session = null;
    if (sid && typeof store.getSession === 'function') {
      const candidate = await store.getSession(sid);
      if (!candidate) {
        return { forbidden: true, status: 404, error: 'Source session not found.' };
      }
      if (directMember.role !== ROLES.OWNER && candidate.memberId !== directMember.memberId) {
        return { forbidden: true, status: 403, error: 'Forbidden: cannot attach another member session.' };
      }
      session = candidate;
    }
    return { member: directMember, viaHost: false, sessionId: session ? sid : '', session };
  }

  const hostAuth = await authenticateHostRequestAsync(request, store, process.env);
  if (!hostAuth) return null;
  const sid = sanitizeId(sessionIdHint || '');
  if (!sid) return null;
  const session = typeof store.getSession === 'function' ? await store.getSession(sid) : null;
  if (!session || session.archivedAt || session.hostId !== hostAuth.hostId || !session.memberId) return null;
  const member = findMemberById(session.memberId, process.env);
  return member ? { member, viaHost: true, hostId: hostAuth.hostId, sessionId: sid, session } : null;
}

async function handleCreateHumanDecision(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid JSON body.' } };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Body must be a JSON object.' } };
  }

  const store = getStore();
  const caller = await resolveCallerForCreate(request, store, body.sessionId || body.sourceSessionId || '');
  if (!caller) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  }
  if (caller.forbidden) {
    return { status: caller.status || 403, headers: NO_STORE_HEADERS, jsonBody: { error: caller.error || 'Forbidden' } };
  }

  if (caller.viaHost && await deniesChiefMutation(store, caller.session, null, 'decision')) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: CHIEF_READONLY };
  }
  const result = await createHumanDecision(store, {
    memberId: caller.member.memberId,
    sourceSessionId: caller.sessionId,
    sourceTurnId: body.sourceTurnId || body.turnId || '',
    sourceSessionTitle: body.sourceSessionTitle || caller.session?.title || '',
    approvalId: caller.viaHost ? body.approvalId : '',
    questionId: caller.viaHost ? body.questionId : '',
    questionPayload: caller.viaHost ? body.questionPayload : null,
    hostId: caller.viaHost ? (caller.hostId || '') : '',
    title: body.title,
    summary: body.summary,
    category: body.category,
    prUrl: body.prUrl,
    prNumber: body.prNumber,
    headSha: body.headSha,
    options: body.options,
  });

  if (!result.ok) {
    return { status: result.status || 400, headers: NO_STORE_HEADERS, jsonBody: { error: result.error } };
  }
  return {
    status: result.deduplicated ? 200 : 201,
    headers: NO_STORE_HEADERS,
    jsonBody: { ok: true, decision: result.decision },
  };
}

async function handleListHumanDecisions(request) {
  const member = authenticateMemberRequest(request, process.env);
  if (!member) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  }

  const rawStatus = readQueryParam(request, 'status').trim().toLowerCase() || 'all';
  if (rawStatus !== 'all' && !ALLOWED_STATUSES.includes(rawStatus)) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: `Invalid status filter: ${rawStatus}.` } };
  }

  const store = getStore();
  const [standalone, derived] = await Promise.all([
    listHumanDecisions(store, {
      memberId: member.memberId,
      includeAll: member.role === ROLES.OWNER,
      status: 'all',
    }),
    collectDerivedPendingDecisions(store, member),
  ]);
  const { items, pendingCount } = mergeStandaloneAndDerivedDecisions(standalone.items, derived, { statusFilter: rawStatus });

  return {
    status: 200,
    headers: NO_STORE_HEADERS,
    jsonBody: { ok: true, pendingCount, decisions: await Promise.all(items.map(createDecisionDispatchProjector(store, member))) },
  };
}

async function handleResolveHumanDecision(
  request,
  { sendToGroupImpl = sendToGroup, sendToUserImpl = null, enqueueSessionTurnImpl = null } = {},
) {
  const store = getStore();
  const directMember = authenticateMemberRequest(request, process.env);
  let member = directMember;
  let viaHost = false;
  let hostAuth = null;

  if (!member) {
    hostAuth = await authenticateHostRequestAsync(request, store, process.env);
    if (!hostAuth) {
      return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
    }
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid JSON body.' } };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Body must be a JSON object.' } };
  }

  let hostScope = null;
  if (!member) {
    const sid = sanitizeId(body.sessionId || body.sourceSessionId || '');
    if (!sid) {
      return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
    }
    const session = typeof store.getSession === 'function' ? await store.getSession(sid) : null;
    if (!session || session.archivedAt || session.hostId !== hostAuth.hostId || !session.memberId) {
      return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
    }
    member = findMemberById(session.memberId, process.env);
    if (!member) {
      return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
    }
    viaHost = true;
    hostScope = { hostId: hostAuth.hostId, sessionId: sid };
  }

  const decisionId = request.params?.decisionId || '';
  const requestedAction = String(body.action || 'resolve').trim().toLowerCase();

  if (typeof decisionId === 'string' && decisionId.startsWith('sess_att_')) {
    if (viaHost) {
      return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Only signed-in members may dismiss session attention items.' } };
    }
    if (requestedAction !== 'dismiss') {
      return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Session attention items only support action=dismiss.' } };
    }
    const rawSid = decisionId.slice('sess_att_'.length);
    const targetSid = sanitizeId(rawSid);
    if (!targetSid || targetSid !== rawSid) {
      return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid session attention decisionId.' } };
    }
    const [session, maps] = await Promise.all([
      typeof store.getSession === 'function' ? store.getSession(targetSid) : null,
      typeof loadNodeAndHostMaps === 'function' ? loadNodeAndHostMaps(store) : { nodeMap: new Map() },
    ]);
    const nodeMap = maps?.nodeMap || new Map();
    if (!session || session.archivedAt || session.hidden || INTERNAL_SESSION_ROLES.has(session.sessionRole)) {
      return { status: 404, headers: NO_STORE_HEADERS, jsonBody: { error: 'Session not found.' } };
    }
    const canRead = (!session.isSuperMaster || session.memberId === member.memberId || member.role === ROLES.OWNER)
      && canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap);
    if (!canRead || !canMemberDismissSessionAttention(member, session)) {
      return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Forbidden' } };
    }
    const wasApproval = session.pendingApproval === true;
    const wasQuestion = session.pendingQuestion === true;
    const wasPending = wasApproval || wasQuestion;
    if (wasPending && typeof store.updateSession === 'function') {
      await store.updateSession(targetSid, {
        pendingApproval: false,
        pendingQuestion: false,
        pendingApprovalTurnId: '',
        pendingQuestionTurnId: '',
      });
    }
    const nowIso = new Date().toISOString();
    return {
      status: 200,
      headers: NO_STORE_HEADERS,
      jsonBody: {
        ok: true,
        decision: {
          id: decisionId,
          decisionId,
          status: 'dismissed',
          sourceKind: 'session',
          sourceSessionId: targetSid,
          sourceSessionTitle: session.title || session.workspaceTitle || targetSid,
          category: wasApproval ? 'host_action' : 'other',
          resolvedAt: nowIso,
          updatedAt: nowIso,
        },
        alreadyResolved: !wasPending,
        writeBackOk: false,
        approvalDispatched: false,
        questionDispatched: false,
        turnDispatched: false,
        turnQueued: false,
        sessionWakeStatus: 'dismissed',
      },
    };
  }

  const projectDecision = viaHost ? (item) => item : createDecisionDispatchProjector(store, member);
  if (requestedAction === 'retry_wake') {
    if (viaHost) {
      return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Only signed-in members may retry waking a decision.' } };
    }
    const lookup = await getHumanDecisionForMember(store, { decisionId, member });
    if (!lookup.ok) {
      return { status: lookup.status || 400, headers: NO_STORE_HEADERS, jsonBody: { error: lookup.error } };
    }
    let existing = lookup.item;
    if (existing.status !== 'resolved') {
      return { status: 409, headers: NO_STORE_HEADERS, jsonBody: { error: 'Only resolved decisions can retry wake.' } };
    }
    if (TERMINAL_WOKEN_STATUSES.has(existing.wakeStatus)) {
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        jsonBody: {
          ok: true,
          decision: await projectDecision(existing),
          alreadyResolved: true,
          alreadyWoken: true,
          retried: false,
          writeBackOk: existing.wakeStatus !== 'host_synced',
          approvalDispatched: existing.wakeStatus === 'approval_dispatched',
          questionDispatched: existing.wakeStatus === 'question_dispatched',
          turnDispatched: existing.wakeStatus === 'dispatched',
          turnQueued: existing.wakeStatus === 'queued',
          sessionWakeStatus: existing.wakeStatus,
          ...(existing.wakeTurnId ? { wakeTurnId: existing.wakeTurnId } : {}),
        },
      };
    }
    if (!existing.sourceSessionId && !(existing.approvalId && existing.hostId)) {
      return { status: 409, headers: NO_STORE_HEADERS, jsonBody: { error: 'Decision has no target session or host to wake.' } };
    }

    const nextAttempts = Math.max(1, Number(existing.wakeAttempts) || 1) + 1;
    if (existing.chiefHandoffRunId) {
      const dispatch = await dispatchChiefHandoffDecision(store, member, existing);
      const persisted = await recordHumanDecisionWake(store, {
        decisionId: existing.decisionId,
        wakeStatus: dispatch.sessionWakeStatus,
        wakeTurnId: dispatch.wakeTurnId || '',
        wakeError: dispatch.wakeError || '',
        wakeAttempts: nextAttempts,
      });
      if (persisted.ok && persisted.item) existing = persisted.item;
      if (persisted.ok && !persisted.preservedTerminal) {
        await broadcastChiefHandoffInboxChanged(existing.memberId, sendToGroupImpl);
      }
      const finalStatus = persisted.preservedTerminal ? existing.wakeStatus : dispatch.sessionWakeStatus;
      const finalTurnId = persisted.preservedTerminal ? (existing.wakeTurnId || '') : (dispatch.wakeTurnId || '');
      const finalError = persisted.preservedTerminal ? '' : (dispatch.wakeError || '');
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        jsonBody: {
          ok: true,
          decision: await projectDecision(existing),
          alreadyResolved: true,
          alreadyWoken: Boolean(persisted.preservedTerminal),
          retried: !persisted.preservedTerminal,
          writeBackOk: false,
          approvalDispatched: false,
          questionDispatched: false,
          turnDispatched: finalStatus === 'dispatched',
          turnQueued: finalStatus === 'queued',
          sessionWakeStatus: finalStatus,
          ...(finalTurnId ? { wakeTurnId: finalTurnId } : {}),
          ...(finalError ? { wakeError: finalError } : {}),
        },
      };
    }
    if (existing.hostActionRunId) {
      const dispatch = await dispatchHostActionDecision(store, member, existing, { sendToUserImpl, sendToGroupImpl });
      const wakeStatus = dispatch.dispatched ? 'approval_dispatched' : (dispatch.authorized ? 'dispatch_failed' : 'forbidden');
      const wakeError = wakeStatus === 'dispatch_failed'
        ? '跨机执行指令未能送达目标宿主机，请确认目标宿主机在线后重试。'
        : (wakeStatus === 'forbidden' ? '当前账号无权向目标宿主机派发跨机执行指令。' : '');
      const persisted = await recordHumanDecisionWake(store, {
        decisionId: existing.decisionId,
        wakeStatus,
        wakeError,
        wakeAttempts: nextAttempts,
      });
      if (persisted.ok && persisted.item) existing = persisted.item;
      const finalStatus = persisted.preservedTerminal ? existing.wakeStatus : wakeStatus;
      const finalError = persisted.preservedTerminal ? '' : wakeError;
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        jsonBody: {
          ok: true,
          decision: await projectDecision(existing),
          alreadyResolved: true,
          alreadyWoken: Boolean(persisted.preservedTerminal),
          retried: !persisted.preservedTerminal,
          writeBackOk: false,
          approvalDispatched: finalStatus === 'approval_dispatched',
          questionDispatched: false,
          turnDispatched: false,
          turnQueued: false,
          sessionWakeStatus: finalStatus,
          ...(finalError ? { wakeError: finalError } : {}),
        },
      };
    }
    if (existing.approvalId && existing.hostId) {
      const dispatch = await dispatchHostApprovalDecision(store, member, existing, sendToGroupImpl);
      const wakeStatus = dispatch.dispatched ? 'approval_dispatched' : (dispatch.authorized ? 'dispatch_failed' : 'forbidden');
      const wakeError = wakeStatus === 'dispatch_failed'
        ? '实时审批指令未能送达宿主机，请确认宿主机在线后重试或前往原会话确认。'
        : (wakeStatus === 'forbidden' ? '当前账号无权向目标宿主机派发审批指令。' : '');
      const persisted = await recordHumanDecisionWake(store, {
        decisionId: existing.decisionId,
        wakeStatus,
        wakeError,
        wakeAttempts: nextAttempts,
      });
      if (persisted.ok && persisted.item) existing = persisted.item;
      const finalStatus = persisted.preservedTerminal ? existing.wakeStatus : wakeStatus;
      const finalError = persisted.preservedTerminal ? '' : wakeError;
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        jsonBody: {
          ok: true,
          decision: await projectDecision(existing),
          alreadyResolved: true,
          alreadyWoken: Boolean(persisted.preservedTerminal),
          retried: !persisted.preservedTerminal,
          writeBackOk: false,
          approvalDispatched: finalStatus === 'approval_dispatched',
          questionDispatched: false,
          turnDispatched: false,
          turnQueued: false,
          sessionWakeStatus: finalStatus,
          ...(finalError ? { wakeError: finalError } : {}),
        },
      };
    }

    const retryClientItemId = buildDecisionClientItemId(existing.decisionId, nextAttempts);
    const candidateMemberIds = [...new Set([member.memberId, existing.resolvedBy, existing.memberId].filter(Boolean))];
    const candidateClientIds = [...new Set([
      existing.wakeClientItemId,
      buildDecisionClientItemId(existing.decisionId),
      retryClientItemId,
    ].filter(Boolean))];
    const latestSource = typeof store.getSession === 'function'
      ? await store.getSession(existing.sourceSessionId).catch(() => null)
      : null;
    let priorLanded = null;
    let matchedClientId = existing.wakeClientItemId || buildDecisionClientItemId(existing.decisionId);
    for (const candMemberId of candidateMemberIds) {
      for (const candClientId of candidateClientIds) {
        const hit = await detectAcrossSourceAndSuccessor(
          store,
          existing.sourceSessionId,
          latestSource,
          candMemberId,
          candClientId,
        );
        if (hit && (hit.status === 'queued' || hit.status === 'dispatched')) {
          priorLanded = hit;
          matchedClientId = candClientId;
          break;
        }
      }
      if (priorLanded) break;
    }
    if (priorLanded) {
      const persisted = await recordHumanDecisionWake(store, {
        decisionId: existing.decisionId,
        wakeStatus: priorLanded.status,
        wakeTurnId: priorLanded.turnId || '',
        wakeClientItemId: matchedClientId,
        wakeAttempts: Math.max(1, Number(existing.wakeAttempts) || 1),
      });
      if (persisted.ok && persisted.item) existing = persisted.item;
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        jsonBody: {
          ok: true,
          decision: await projectDecision(existing),
          alreadyResolved: true,
          alreadyWoken: true,
          retried: false,
          writeBackOk: true,
          approvalDispatched: false,
          questionDispatched: false,
          turnDispatched: priorLanded.status === 'dispatched',
          turnQueued: priorLanded.status === 'queued',
          sessionWakeStatus: priorLanded.status,
          ...(priorLanded.turnId ? { wakeTurnId: priorLanded.turnId } : {}),
        },
      };
    }

    const wake = await wakeOrWriteBackDecisionSource({
      store,
      request,
      member,
      item: existing,
      viaHost: false,
      alreadyResolved: false,
      approvalDispatched: false,
      questionDispatched: false,
      clientItemId: retryClientItemId,
      skipPassiveFallback: existing.wakeStatus === 'write_back_only',
      enqueueSessionTurnImpl,
    });
    const persisted = await recordHumanDecisionWake(store, {
      decisionId: existing.decisionId,
      wakeStatus: wake.sessionWakeStatus,
      wakeTurnId: wake.wakeTurnId || '',
      wakeError: wake.wakeError || '',
      wakeClientItemId: wake.wakeClientItemId || retryClientItemId,
      wakeAttempts: nextAttempts,
    });
    if (persisted.ok && persisted.item) existing = persisted.item;
    const finalStatus = persisted.preservedTerminal ? existing.wakeStatus : wake.sessionWakeStatus;
    const finalTurnId = persisted.preservedTerminal ? (existing.wakeTurnId || '') : (wake.wakeTurnId || '');
    const finalError = persisted.preservedTerminal ? '' : (wake.wakeError || '');
    return {
      status: 200,
      headers: NO_STORE_HEADERS,
      jsonBody: {
        ok: true,
        decision: await projectDecision(existing),
        alreadyResolved: true,
        alreadyWoken: Boolean(persisted.preservedTerminal),
        retried: !persisted.preservedTerminal,
        writeBackOk: persisted.preservedTerminal ? true : wake.writeBackOk,
        approvalDispatched: finalStatus === 'approval_dispatched',
        questionDispatched: finalStatus === 'question_dispatched',
        turnDispatched: finalStatus === 'dispatched',
        turnQueued: finalStatus === 'queued',
        sessionWakeStatus: finalStatus,
        ...(finalTurnId ? { wakeTurnId: finalTurnId } : {}),
        ...(finalError ? { wakeError: finalError } : {}),
      },
    };
  }

  const result = await resolveHumanDecision(store, {
    decisionId,
    member,
    optionId: body.optionId,
    note: body.note,
    action: body.action || 'resolve',
    hostScope,
  });

  if (!result.ok) {
    return { status: result.status || 400, headers: NO_STORE_HEADERS, jsonBody: { error: result.error } };
  }

  let item = result.item;
  const alreadyResolved = Boolean(result.alreadyResolved);
  let approvalDispatched = false;
  let approvalAuthorized = true;
  let chiefHandoffWake = null;

  if (!viaHost && !alreadyResolved && item.chiefHandoffRunId) {
    chiefHandoffWake = await dispatchChiefHandoffDecision(store, member, item);
    approvalAuthorized = chiefHandoffWake.authorized;
    approvalDispatched = chiefHandoffWake.dispatched;
  } else if (!viaHost && !alreadyResolved && item.hostActionRunId) {
    const dispatch = await dispatchHostActionDecision(store, member, item, { sendToUserImpl, sendToGroupImpl });
    approvalAuthorized = dispatch.authorized;
    approvalDispatched = dispatch.dispatched;
  } else if (!viaHost && !alreadyResolved && item.approvalId && item.hostId) {
    const dispatch = await dispatchHostApprovalDecision(store, member, item, sendToGroupImpl);
    approvalAuthorized = dispatch.authorized;
    approvalDispatched = dispatch.dispatched;
  }

  let questionDispatched = false;
  if (!viaHost && !alreadyResolved && item.questionId && item.hostId && !item.questionTimedOut) {
    try {
      const node = typeof store.getAgentNode === 'function' ? await store.getAgentNode(item.hostId) : null;
      let canDispatchQuestion = canMemberAccessAgentNode(member, item.hostId, node);
      if (canDispatchQuestion && item.sourceSessionId) {
        const session = typeof store.getSession === 'function' ? await store.getSession(item.sourceSessionId) : null;
        canDispatchQuestion = Boolean(
          session
          && !session.archivedAt
          && session.hostId === item.hostId
          && canMemberAccessSession(member, session, node),
        );
      }
      if (canDispatchQuestion) {
        const dispatchFn = typeof sendToGroupImpl === 'function' ? sendToGroupImpl : sendToGroup;
        const firstQuestion = item.questionPayload?.questions?.[0] || null;
        const qId = firstQuestion?.id || 'ask_user';
        const isDismissed = item.status === 'dismissed';
        const isCustom = item.chosenOption?.id === 'custom';
        const chosenLabel = item.chosenOption?.label || item.chosenOption?.id || '';
        const answers = isDismissed ? [] : [{
          id: qId,
          selected: !isCustom && chosenLabel ? [chosenLabel] : [],
          ...(item.note ? { custom: item.note } : (isCustom && chosenLabel ? { custom: chosenLabel } : {})),
        }];
        const dispatch = await dispatchFn({
          group: hostGroup(item.hostId),
          message: buildEnvelope(
            EVENT_TYPES.TURN_QUESTION_ANSWER,
            {
              questionId: item.questionId,
              cancelled: isDismissed,
              answers,
              fromInbox: true,
            },
            {
              sessionId: item.sourceSessionId || undefined,
              hostId: item.hostId,
              turnId: item.sourceTurnId || undefined,
            },
          ),
        });
        questionDispatched = Boolean(dispatch?.sent);
      }
    } catch {
      questionDispatched = false;
    }
  }

  const wake = await wakeOrWriteBackDecisionSource({
    store,
    request,
    member,
    item,
    viaHost,
    alreadyResolved,
    approvalDispatched,
    approvalAuthorized,
    chiefHandoffWake,
    questionDispatched,
    enqueueSessionTurnImpl,
  });

  let preservedTerminal = false;
  if (!alreadyResolved && requestedAction !== 'mark_expired') {
    const persistedWakeStatus = viaHost
      ? (item.status === 'dismissed' ? 'dismissed' : 'host_synced')
      : wake.sessionWakeStatus;
    const persisted = await recordHumanDecisionWake(store, {
      decisionId: item.decisionId,
      wakeStatus: persistedWakeStatus,
      wakeTurnId: wake.wakeTurnId || '',
      wakeError: wake.wakeError || '',
      wakeClientItemId: wake.wakeClientItemId || '',
      wakeAttempts: 1,
    });
    if (persisted.ok && persisted.item) item = persisted.item;
    preservedTerminal = Boolean(persisted.preservedTerminal);
    if (chiefHandoffWake) {
      await broadcastChiefHandoffInboxChanged(item.memberId, sendToGroupImpl);
    }
  }

  const finalStatus = preservedTerminal ? item.wakeStatus : wake.sessionWakeStatus;
  const finalTurnId = preservedTerminal ? (item.wakeTurnId || '') : (wake.wakeTurnId || '');
  const finalError = preservedTerminal ? '' : (wake.wakeError || '');

  return {
    status: 200,
    headers: NO_STORE_HEADERS,
    jsonBody: {
      ok: true,
      decision: await projectDecision(item),
      writeBackOk: preservedTerminal ? (finalStatus !== 'host_synced' && finalStatus !== 'approval_dispatched') : wake.writeBackOk,
      alreadyResolved,
      approvalDispatched: preservedTerminal ? finalStatus === 'approval_dispatched' : approvalDispatched,
      questionDispatched: preservedTerminal ? finalStatus === 'question_dispatched' : questionDispatched,
      turnDispatched: preservedTerminal ? finalStatus === 'dispatched' : wake.turnDispatched,
      turnQueued: preservedTerminal ? finalStatus === 'queued' : wake.turnQueued,
      sessionWakeStatus: finalStatus,
      ...(finalTurnId ? { wakeTurnId: finalTurnId } : {}),
      ...(finalError ? { wakeError: finalError } : {}),
    },
  };
}

app.http('createHumanDecision', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'decisions',
  handler: handleCreateHumanDecision,
});

app.http('listHumanDecisions', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'decisions',
  handler: handleListHumanDecisions,
});

app.http('resolveHumanDecision', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'decisions/{decisionId}/resolve',
  handler: handleResolveHumanDecision,
});

module.exports = {
  handleCreateHumanDecision,
  handleListHumanDecisions,
  handleResolveHumanDecision,
};
