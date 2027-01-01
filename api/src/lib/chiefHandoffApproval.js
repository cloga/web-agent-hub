'use strict';

const crypto = require('node:crypto');
const { canMemberAccessSession, findMemberById, loadMembers } = require('./auth');
const { EVENT_TYPES, ROLES, buildEnvelope, memberGroup, sanitizeId } = require('./protocol');
const { isInteractiveSuperMasterSession } = require('./superMaster');
const { sendToGroup: defaultSendToGroup } = require('./webPubSub');
const { createHumanDecision, recordHumanDecisionWake, resolveHumanDecision } = require('./humanDecisions');
const { registerChiefHandoffCallback } = require('./chiefHandoffCallback');
const { buildPublicRepoRedactionGuardrail } = require('./chiefHandoffPolicy');

const MAX_SUMMARY_CHARS = 200;
const MAX_PROMPT_CHARS = 8000;
const MAX_STORED_HANDOFF_RECEIPTS = 30;
const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });

async function broadcastChiefHandoffInboxChanged(memberId, sendToGroup = defaultSendToGroup) {
  const recipients = new Set([memberId, ...loadMembers().filter((member) => member.role === ROLES.OWNER)
    .map((member) => member.memberId)]);
  const message = buildEnvelope(EVENT_TYPES.DECISION_INBOX_CHANGED, {});
  const signal = AbortSignal.timeout(2000);
  await Promise.all([...recipients].map(async (recipient) => {
    try {
      const result = await sendToGroup({ group: memberGroup(recipient), message, signal });
      if (!result?.sent && result?.reason !== 'pubsub_not_configured') {
        console.warn('[chief-handoff] Decision Inbox notification failed; clients will poll.', result?.status || result?.reason);
      }
    } catch (error) {
      console.warn('[chief-handoff] Decision Inbox notification failed; clients will poll.', error.message);
    }
  }));
}

function isChiefHandoffPolicyAllowed(member) {
  if (!member || !member.memberId) return false;
  if (member.role === ROLES.KID) return false;
  return String(member.approvalPolicy || '').trim().toLowerCase() !== 'deny_unsafe';
}

function resolveQueuedHandoffTurn(chiefSession, memberId, clientItemId) {
  if (!chiefSession || !clientItemId) return { turnId: null, queueItemId: null };
  const receipt = (chiefSession.queueReceipts || []).find(
    (r) => r && r.memberId === memberId && r.clientItemId === clientItemId && r.itemId,
  );
  if (receipt) {
    return { turnId: `t_${receipt.itemId}`, queueItemId: receipt.itemId };
  }
  const queuedItem = (chiefSession.queuedTurns || []).find(
    (q) => q && q.clientItemId === clientItemId && q.id,
  );
  if (queuedItem) {
    return { turnId: `t_${queuedItem.id}`, queueItemId: queuedItem.id };
  }
  return { turnId: null, queueItemId: null };
}

function appendHandoffReceipt(existing, entry) {
  const list = Array.isArray(existing) ? existing.filter((r) => r && typeof r === 'object') : [];
  let preservedScope = null;
  let consumedAt;
  const filtered = list.filter((r) => {
    const matchesTurn = entry.handoffTurnId && r.handoffTurnId === entry.handoffTurnId;
    const matchesClient = entry.clientItemId && r.clientItemId === entry.clientItemId;
    if (matchesTurn || matchesClient) {
      if (matchesTurn && r.consumedAt) consumedAt = r.consumedAt;
      if (r.scope === 'action' || (!preservedScope && r.scope)) {
        preservedScope = r.scope;
      }
      return false;
    }
    return true;
  });
  filtered.push({ ...entry, ...(preservedScope ? { scope: preservedScope } : {}), ...(consumedAt ? { consumedAt } : {}) });
  return filtered.slice(-MAX_STORED_HANDOFF_RECEIPTS);
}

async function saveHandoffReceipt(store, sessionId, receipt) {
  const { session } = await store.mutateSession(sessionId, (latest) => ({
    patch: { chiefHandoffs: appendHandoffReceipt(latest.chiefHandoffs, receipt) },
  }));
  if (!session) throw new Error('Chief handoff receipt session no longer exists.');
}

function formatHandoffPrompt({ sourceSession, sourceTurnId, summary, prompt, scope, isVoice = null, voiceprintAudit }) {
  const title = String(sourceSession.title || '未命名会话').trim().slice(0, 120);
  const workspace = String(sourceSession.workspaceTitle || sourceSession.workspacePath || '').trim().slice(0, 160);
  const scopeLabel = scope === 'readonly' ? 'readonly · 只读查询' : 'action · 用户已确认执行';
  const redactionLine = buildPublicRepoRedactionGuardrail(sourceSession, { isVoice });
  const lines = [
    `[受控会话转交 · ${scopeLabel}]`,
    ...(voiceprintAudit?.authMode === 'voiceprint_owner_auto'
      ? [`- 已通过 Owner 声纹自动直转 · 审计编号 ${voiceprintAudit.auditId} · ${voiceprintAudit.readonlyCategory}。仅限只读排查，不得派写单或执行任何更改。`] : []),
    `- 来源会话：${title} (${sourceSession.sessionId}${sourceSession.hostId ? `, host=${sourceSession.hostId}` : ''}${workspace ? `, workspace=${workspace}` : ''})`,
    ...(sourceTurnId ? [`- 来源轮次：${sourceTurnId}`] : []),
    `- 摘要：${summary}`,
    ...(redactionLine ? [`- ${redactionLine}`] : []),
    '',
    '[转交内容 — 来自单机工作区会话的提议，请按 Chief 权限边界与实际状态核验后处理]',
    prompt,
  ];
  return lines.join('\n');
}

function findPrimaryChiefSession(sessions, memberId) {
  return (sessions || [])
    .filter((s) => s && s.memberId === memberId && isInteractiveSuperMasterSession(s))
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))[0]
    || null;
}

function buildDeferredChiefHandoffRunId(sourceSessionId, sourceTurnId, scope = 'action') {
  const normalizedScope = scope === 'readonly' ? 'readonly' : 'action';
  const hash = crypto
    .createHash('sha256')
    .update(`${String(sourceSessionId || '')}:${String(sourceTurnId || '')}:${normalizedScope}`)
    .digest('hex')
    .slice(0, 16);
  return `chh_${hash}`;
}

async function dispatchChiefHandoffToChief(store, {
  sourceSession,
  sourceSessionId,
  sourceTurnId,
  chiefSession,
  member,
  summary,
  prompt,
  scope,
  isVoice = null,
  asyncCallback = false,
  voiceprintAudit = null,
  clientItemId,
  submitInteractiveSessionTurnImpl = null,
}) {
  const submitTurn = typeof submitInteractiveSessionTurnImpl === 'function'
    ? submitInteractiveSessionTurnImpl
    : require('../functions/sessionQueue').submitInteractiveSessionTurn;
  const formattedPrompt = formatHandoffPrompt({
    sourceSession,
    sourceTurnId,
    summary,
    prompt,
    scope,
    isVoice,
    voiceprintAudit,
  });
  const effectiveClientItemId = clientItemId || voiceprintAudit?.auditId || `handoff_${sourceSessionId}_${sourceTurnId}_${scope}`.slice(0, 96);
  const turnBody = {
    prompt: formattedPrompt,
    clientItemId: effectiveClientItemId,
    queueWhenBusy: true,
    ...(scope === 'readonly' ? { executionMode: 'readonly', chiefReadonly: true } : {}),
  };

  const dispatched = await submitTurn(store, chiefSession, member, turnBody);
  if (!dispatched || dispatched.status < 200 || dispatched.status >= 300) {
    return {
      ok: false,
      response: dispatched || { status: 502, jsonBody: { error: 'Failed to dispatch handoff to Chief.', code: 'CHIEF_DISPATCH_FAILED' } },
    };
  }

  const targetChiefSessionId = dispatched.jsonBody?.session?.sessionId || chiefSession.sessionId;
  const queued = Boolean(dispatched.jsonBody?.queued);
  let resolvedTurnId = sanitizeId(dispatched.jsonBody?.turnId) || null;
  let queueItemId = null;
  if (!resolvedTurnId) {
    const latestChief = await store.getSession(targetChiefSessionId);
    const resolved = resolveQueuedHandoffTurn(latestChief, member.memberId, effectiveClientItemId);
    resolvedTurnId = sanitizeId(resolved.turnId) || null;
    queueItemId = resolved.queueItemId || null;
  }

  if (voiceprintAudit && !resolvedTurnId) {
    return { ok: false, response: { status: 502, jsonBody: {
      code: 'HANDOFF_RECEIPT_MISSING', error: 'Cannot resolve Chief turn for voice audit.',
    } } };
  }
  if (resolvedTurnId || effectiveClientItemId) {
    const receipt = {
      handoffTurnId: resolvedTurnId,
      queueItemId,
      clientItemId: effectiveClientItemId,
      chiefSessionId: targetChiefSessionId,
      scope,
      summary,
      sourceTurnId,
      createdAt: new Date().toISOString(),
      ...(voiceprintAudit ? { voiceprintAudit: { ...voiceprintAudit, handoffTurnId: resolvedTurnId } } : {}),
    };
    await saveHandoffReceipt(store, sourceSessionId, receipt);
    if (voiceprintAudit) await saveHandoffReceipt(store, targetChiefSessionId, receipt);
    if ((scope === 'action' || (scope === 'readonly' && (isVoice || asyncCallback))) && resolvedTurnId) {
      await registerChiefHandoffCallback(store, targetChiefSessionId, {
        turnId: resolvedTurnId,
        sourceSessionId,
        memberId: member.memberId,
        summary,
        scope,
      }).catch((error) => console.warn('[chief.handoff] Callback registration failed:', error.message));
    }
  }

  return {
    ok: true,
    chiefSessionId: targetChiefSessionId,
    turnId: resolvedTurnId,
    queued,
    scope,
    summary,
  };
}

async function createDeferredChiefHandoffApproval(store, {
  hostAuth,
  sourceSession,
  sourceSessionId,
  sourceTurnId,
  chiefSession,
  member,
  summary,
  prompt,
  scope = 'action',
  privacyGated = false,
  isVoice = null,
  voiceprintAudit = null,
  sendToGroup = defaultSendToGroup,
  nowImpl = Date.now,
}) {
  const effectiveScope = scope === 'readonly' ? 'readonly' : 'action';
  if (!isChiefHandoffPolicyAllowed(member)) {
    return {
      status: 403,
      headers: NO_STORE_HEADERS,
      jsonBody: { error: 'Member policy does not permit Chief action handoffs.', code: 'CHIEF_HANDOFF_POLICY_DENIED' },
    };
  }
  const runId = buildDeferredChiefHandoffRunId(sourceSessionId, sourceTurnId, effectiveScope);
  const existing = typeof store.getSuperMasterRun === 'function'
    ? await store.getSuperMasterRun(runId).catch(() => null)
    : null;
  if (existing && existing.kind === 'chief_handoff' && existing.sourceSessionId === sourceSessionId) {
    return {
      status: 202,
      headers: NO_STORE_HEADERS,
      jsonBody: {
        ok: true,
        pending: existing.status === 'pending_approval',
        pendingApproval: existing.status === 'pending_approval',
        deduplicated: true,
        status: existing.status,
        runId: existing.runId,
        approvalId: existing.approvalId || `apr_${runId}`,
        decisionId: existing.decisionId || '',
        chiefSessionId: existing.chiefSessionId || chiefSession.sessionId,
        turnId: existing.handoffTurnId || null,
        scope: existing.scope || effectiveScope,
        summary: existing.summary || summary,
        ...(existing.privacyGated ? { privacyGated: true } : {}),
        ...(existing.fallbackReason ? { fallbackReason: existing.fallbackReason } : {}),
      },
    };
  }

  const now = nowImpl();
  const nowIso = new Date(now).toISOString();
  const approvalId = `apr_${runId}`;
  const clientItemId = voiceprintAudit ? runId : `handoff_${sourceSessionId}_${sourceTurnId}_${effectiveScope}`.slice(0, 96);
  const fallbackReason = voiceprintAudit?.fallbackReason;
  const title = (privacyGated ? `隐私查询待确认 · ${summary}` : `转交 Chief · ${summary}`).slice(0, 120);
  const sourceLabel = String(sourceSession.title || sourceSessionId).replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 60);
  const headerLine = privacyGated
    ? `来源：${sourceLabel} · 涉及个人隐私/敏感数据，已拦截语音公放，需在已登录网页端确认后仅在网页返回`
    : `来源：${sourceLabel} · 需由已登录 Hub 账号批准后派发给 Chief 执行`;
  const reasonLine = fallbackReason ? `\n转人工审批：${fallbackReason} · ${effectiveScope}` : '';
  const remainingForPrompt = Math.max(80, 496 - headerLine.length - reasonLine.length);
  const promptPreview = prompt.length > remainingForPrompt ? `${prompt.slice(0, remainingForPrompt - 1)}…` : prompt;
  const approvalSummary = `${headerLine}${reasonLine}\n\n${promptPreview}`.slice(0, 500);

  const decRes = await createHumanDecision(store, {
    memberId: member.memberId,
    sourceSessionId,
    sourceTurnId,
    sourceSessionTitle: sourceSession.title || sourceSessionId,
    approvalId,
    chiefHandoffRunId: runId,
    hostId: hostAuth.hostId,
    title,
    summary: approvalSummary,
    copyText: prompt,
    category: 'chief_handoff',
    options: [
      { id: 'allowed-once', label: '批准转交 Chief', style: 'primary' },
      { id: 'rejected', label: '拒绝', style: 'danger' },
    ],
    now,
  });
  if (!decRes.ok) {
    return {
      status: decRes.status,
      headers: NO_STORE_HEADERS,
      jsonBody: { error: decRes.error, code: 'DECISION_CREATE_FAILED' },
    };
  }
  const { decisionId } = decRes.decision;

  const runRecord = {
    runId,
    kind: 'chief_handoff',
    sourceSessionId,
    sourceTurnId,
    sourceHostId: hostAuth.hostId,
    sourceSessionTitle: String(sourceSession.title || '').slice(0, 120),
    sourceWorkspaceTitle: String(sourceSession.workspaceTitle || '').slice(0, 160),
    sourceWorkspacePath: String(sourceSession.workspacePath || '').slice(0, 260),
    superMasterSessionId: sourceSessionId,
    chiefSessionId: chiefSession.sessionId,
    memberId: member.memberId,
    summary,
    prompt,
    scope: effectiveScope,
    ...(voiceprintAudit ? { voiceprintAudit, fallbackReason } : {}),
    ...(privacyGated ? { privacyGated: true } : {}),
    ...(typeof isVoice === 'boolean' ? { isVoice } : {}),
    clientItemId,
    approvalId,
    decisionId,
    status: 'pending_approval',
    handoffTurnId: '',
    results: [],
    createdAt: nowIso,
    approvedAt: '',
    approvedBy: '',
    completedAt: '',
    error: '',
  };

  await store.saveSuperMasterRun(runRecord);
  if (voiceprintAudit) {
    await saveHandoffReceipt(store, sourceSessionId, {
      clientItemId, sourceTurnId, chiefSessionId: chiefSession.sessionId, handoffTurnId: null,
      scope: effectiveScope, summary: voiceprintAudit.summary, createdAt: nowIso, voiceprintAudit,
    });
  }

  await broadcastChiefHandoffInboxChanged(member.memberId, sendToGroup);

  return {
    status: 202,
    headers: NO_STORE_HEADERS,
    jsonBody: {
      ok: true,
      pending: true,
      pendingApproval: true,
      status: 'pending_approval',
      runId,
      approvalId,
      decisionId,
      chiefSessionId: chiefSession.sessionId,
      turnId: null,
      scope: effectiveScope,
      ...(fallbackReason ? { fallbackReason } : {}),
      ...(privacyGated ? { privacyGated: true } : {}),
      summary,
    },
  };
}

async function resolveChiefHandoffApproval({
  store,
  runId: explicitRunId = '',
  approvalId = '',
  expectedSessionId = '',
  member,
  decision = 'rejected',
  fromInbox = false,
  sendToGroup = defaultSendToGroup,
  submitInteractiveSessionTurnImpl = null,
  nowImpl = Date.now,
} = {}) {
  if (!member || !member.memberId) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', authorized: false, dispatched: false, error: 'Signed-in member required.' };
  }
  const cleanRunId = sanitizeId(
    explicitRunId || (typeof approvalId === 'string' && approvalId.startsWith('apr_chh_') ? approvalId.slice(4) : ''),
  );
  if (!cleanRunId || !cleanRunId.startsWith('chh_')) {
    return { ok: false, status: 400, code: 'INVALID_RUN_ID', authorized: false, dispatched: false, error: 'Invalid chief handoff runId.' };
  }

  const run = await store.getSuperMasterRun(cleanRunId);
  if (!run || run.kind !== 'chief_handoff') {
    return { ok: false, status: 404, code: 'NOT_FOUND', authorized: false, dispatched: false, error: 'Chief handoff approval not found.' };
  }
  if (expectedSessionId && run.sourceSessionId !== expectedSessionId) {
    return { ok: false, status: 403, code: 'FORBIDDEN', authorized: false, dispatched: false, error: 'Chief handoff does not belong to this session.' };
  }
  if (member.role !== ROLES.OWNER && run.memberId !== member.memberId) {
    return { ok: false, status: 403, code: 'FORBIDDEN', authorized: false, dispatched: false, error: 'Forbidden: cannot approve another member Chief handoff.' };
  }

  const sourceSession = typeof store.getSession === 'function'
    ? await store.getSession(run.sourceSessionId).catch(() => null)
    : null;
  if (sourceSession) {
    const sourceNode = typeof store.getAgentNode === 'function' ? await store.getAgentNode(sourceSession.hostId) : null;
    if (!canMemberAccessSession(member, sourceSession, sourceNode)) {
      return { ok: false, status: 403, code: 'FORBIDDEN', authorized: false, dispatched: false, error: 'Forbidden: no access to source session.' };
    }
  }

  const normalizedDecision = decision === 'allowed-once' ? 'allowed-once' : 'rejected';
  const nowIso = new Date(nowImpl()).toISOString();

  if (run.status === 'dispatched' || run.status === 'queued') {
    return {
      ok: true,
      alreadyResolved: true,
      authorized: true,
      dispatched: true,
      queued: run.status === 'queued',
      runId: cleanRunId,
      status: run.status,
      chiefSessionId: run.chiefSessionId || '',
      turnId: run.handoffTurnId || '',
    };
  }
  if (run.status === 'rejected') {
    return {
      ok: true,
      alreadyResolved: true,
      authorized: true,
      dispatched: false,
      runId: cleanRunId,
      status: 'rejected',
    };
  }

  const syncDecisionInbox = async (wakeStatus, wakeTurnId = '') => {
    if (fromInbox || !run.decisionId || typeof store.getHumanDecisions !== 'function') return;
    const res = await resolveHumanDecision(store, {
      decisionId: run.decisionId,
      member,
      optionId: normalizedDecision,
      note: '已在原会话处理',
      action: 'resolve',
    }).catch(() => null);
    const shouldReconcileWake = Boolean(
      res?.ok
      && (
        !res.alreadyResolved
        || (
          normalizedDecision === 'allowed-once'
          && res.item?.status === 'resolved'
          && res.item?.chosenOption?.id === 'allowed-once'
          && (wakeStatus === 'dispatched' || wakeStatus === 'queued')
        )
      ),
    );
    if (shouldReconcileWake) {
      await recordHumanDecisionWake(store, {
        decisionId: run.decisionId,
        wakeStatus,
        ...(wakeTurnId ? { wakeTurnId } : {}),
        wakeAttempts: 1,
      }).catch(() => {});
      await broadcastChiefHandoffInboxChanged(run.memberId, sendToGroup);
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
      };
    });
    const wonReject = Boolean(rejected && rejected.rejectNonce === rejectNonce);
    if (wonReject) {
      await syncDecisionInbox('host_synced');
    }
    return {
      ok: true,
      alreadyResolved: !wonReject,
      authorized: true,
      dispatched: false,
      runId: cleanRunId,
      status: rejected?.status || run.status,
    };
  }

  const requester = findMemberById(run.memberId);
  if (!requester) {
    return { ok: false, status: 403, code: 'MEMBER_NOT_FOUND', authorized: false, dispatched: false, error: 'Requesting member is no longer active.' };
  }
  if (!isChiefHandoffPolicyAllowed(requester) || !isChiefHandoffPolicyAllowed(member)) {
    return { ok: false, status: 403, code: 'CHIEF_HANDOFF_POLICY_DENIED', authorized: false, dispatched: false, error: 'Member policy does not permit Chief action handoffs.' };
  }

  const memberSessions = await store.listSessionsForMember(requester.memberId, false);
  const chiefSession = findPrimaryChiefSession(memberSessions, requester.memberId);
  if (!chiefSession) {
    return {
      ok: false,
      status: 404,
      code: 'CHIEF_SESSION_NOT_FOUND',
      authorized: true,
      dispatched: false,
      error: 'No active Chief session found for this member. Open Chief once in the Web UI first.',
    };
  }

  const approveNonce = `apr_${crypto.randomBytes(6).toString('hex')}`;
  const claimed = await store.mutateSuperMasterRun(cleanRunId, (latest) => {
    if (!latest || (latest.status !== 'pending_approval' && latest.status !== 'dispatch_failed')) return null;
    return {
      ...latest,
      status: 'dispatching',
      approveNonce,
      approvedAt: nowIso,
      approvedBy: member.memberId,
      error: '',
    };
  });
  if (!claimed || claimed.approveNonce !== approveNonce) {
    const latest = await store.getSuperMasterRun(cleanRunId).catch(() => claimed);
    const st = latest?.status || 'dispatching';
    return {
      ok: st === 'dispatched' || st === 'queued',
      alreadyResolved: true,
      authorized: true,
      dispatched: st === 'dispatched' || st === 'queued',
      queued: st === 'queued',
      runId: cleanRunId,
      status: st,
      chiefSessionId: latest?.chiefSessionId || '',
      turnId: latest?.handoffTurnId || '',
    };
  }

  const effectiveSource = sourceSession || {
    sessionId: run.sourceSessionId,
    hostId: run.sourceHostId,
    title: run.sourceSessionTitle || run.sourceSessionId,
    workspaceTitle: run.sourceWorkspaceTitle || '',
    workspacePath: run.sourceWorkspacePath || '',
  };

  let dispatchRes;
  try {
    dispatchRes = await dispatchChiefHandoffToChief(store, {
      sourceSession: effectiveSource,
      sourceSessionId: run.sourceSessionId,
      sourceTurnId: run.sourceTurnId,
      chiefSession,
      member: requester,
      summary: run.summary,
      prompt: run.prompt,
      scope: run.scope === 'readonly' ? 'readonly' : 'action',
      isVoice: typeof run.isVoice === 'boolean' ? run.isVoice : null,
      clientItemId: run.clientItemId,
      voiceprintAudit: run.voiceprintAudit,
      submitInteractiveSessionTurnImpl,
    });
  } catch (err) {
    dispatchRes = { ok: false, response: { status: 502, jsonBody: { error: err?.message || 'Chief dispatch error', code: 'CHIEF_DISPATCH_FAILED' } } };
  }

  if (!dispatchRes.ok) {
    const errText = String(dispatchRes.response?.jsonBody?.error || 'Failed to dispatch handoff to Chief.').slice(0, 300);
    await store.mutateSuperMasterRun(cleanRunId, (latest) => (
      latest && latest.approveNonce === approveNonce
        ? { ...latest, status: 'dispatch_failed', error: errText }
        : null
    )).catch(() => {});
    return {
      ok: false,
      status: dispatchRes.response?.status || 502,
      code: dispatchRes.response?.jsonBody?.code || 'CHIEF_DISPATCH_FAILED',
      authorized: true,
      dispatched: false,
      runId: cleanRunId,
      error: errText,
    };
  }

  const finalStatus = dispatchRes.queued ? 'queued' : 'dispatched';
  await store.mutateSuperMasterRun(cleanRunId, (latest) => (
    latest && latest.approveNonce === approveNonce
      ? {
        ...latest,
        status: finalStatus,
        chiefSessionId: dispatchRes.chiefSessionId,
        handoffTurnId: dispatchRes.turnId || '',
        completedAt: new Date(nowImpl()).toISOString(),
        error: '',
      }
      : null
  )).catch(() => {});

  await syncDecisionInbox(finalStatus, dispatchRes.turnId || '');

  return {
    ok: true,
    alreadyResolved: false,
    authorized: true,
    dispatched: true,
    queued: dispatchRes.queued,
    runId: cleanRunId,
    status: finalStatus,
    chiefSessionId: dispatchRes.chiefSessionId,
    turnId: dispatchRes.turnId || '',
  };
}

module.exports = {
  MAX_SUMMARY_CHARS,
  MAX_PROMPT_CHARS,
  MAX_STORED_HANDOFF_RECEIPTS,
  isChiefHandoffPolicyAllowed,
  resolveQueuedHandoffTurn,
  appendHandoffReceipt,
  formatHandoffPrompt,
  findPrimaryChiefSession,
  buildDeferredChiefHandoffRunId,
  dispatchChiefHandoffToChief,
  broadcastChiefHandoffInboxChanged,
  createDeferredChiefHandoffApproval,
  resolveChiefHandoffApproval,
};
