'use strict';

const { randomBytes } = require('node:crypto');
const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, findMemberById, canMemberAccessSession } = require('../lib/auth');
const { directText, escalationDisabled, evaluateSemanticComplexity, unsafeSource } = require('../lib/adaptiveModelEscalation');
const { continuationPrompt, manualLock, selectEscalation } = require('../lib/turnEscalationPolicy');
const { DIRECT_CHAT_REASONING_ADAPTERS } = require('../lib/chatPreferences');
const { isHostOnline } = require('../lib/hostCapacity');
const { isPlainObject } = require('../lib/pageContext');
const { ROLES, sanitizeId } = require('../lib/protocol');
const { MAX_QUEUE_ITEMS, persistedQueueExecutionOptions } = require('../lib/sessionQueue');
const { queuePatch, QueueError } = require('../lib/sessionQueueState');
const { isBackgroundWake, isInteractiveSuperMasterSession, runnerEpoch } = require('../lib/superMaster');
const { getStore } = require('../lib/store');
const { broadcastSessionQueue } = require('./sessionQueue');

const reply = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });
const failure = (status, code) => reply(status, { ok: false, code });
const deny = (code, status = 403) => ({ abort: true, result: failure(status, code) });
const already = () => deny('ALREADY_ESCALATED_THIS_TURN', 409);
const topics = new Map([
  ['diagnosis', '排查根因'], ['architecture', '架构设计'], ['boundary', '权限边界'], ['logic', '逻辑推导'],
  ['planning', '分步规划'], ['code', '代码审查'], ['tradeoff', '多步权衡'], ['compare', '方案比较'],
  ['constraints', '约束条件'], ['dimensions', '风险与成本'], ['conditional', '前提假设'], ['steps', '步骤验证'],
]);

function parseRequest(body) {
  if (!isPlainObject(body) || Object.keys(body).some(k => !['targetEffort', 'reason', 'focusSummary'].includes(k))) return null;
  const { reason, focusSummary = '', targetEffort = 'high' } = body;
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 160
    || typeof focusSummary !== 'string' || focusSummary.length > 400
    || !directText(reason) || (focusSummary && !directText(focusSummary))
    || /request_model_escalation/i.test(`${reason} ${focusSummary}`)
    || !['high', 'xhigh', 'max', 'xxhigh', 'max+', 'ultra'].includes(targetEffort)) return null;
  // Free text is not a second prompt. Only known semantic topics may cross the queue boundary.
  const { reasons } = evaluateSemanticComplexity(focusSummary || reason);
  const focus = reasons.map(tag => topics.get(tag)).filter(Boolean).join('、');
  return { targetEffort: ['high', 'xhigh'].includes(targetEffort) ? targetEffort : 'max',
    focusSummary: focus || '核对关键推理与结论' };
}

async function claim(store, session, hostId, turnId, input, started) {
  if (session.hostId !== hostId) return deny('HOST_MISMATCH');
  const active = session.queueActiveTurns?.[turnId];
  const chief = session.superMasterActiveTurns?.[turnId];
  if (active?.hostId !== hostId || active.cancelRequestedAt || active.completedAt || session.archivedAt
    || session.rolloverTargetId || session.superMasterCompletedTurns?.[turnId]
    || (session.isSuperMaster && (chief?.hostId !== hostId || chief.completedAt || chief.cancelRequestedAt
      || chief.runnerEpoch !== runnerEpoch(session)))) return deny('TURN_NOT_ACTIVE', 409);
  const member = findMemberById(active.memberId);
  if (member?.role !== ROLES.OWNER || session.memberId !== member.memberId
    || session.kind === 'room' || session.hidden || session.workOrderId || session.targetWorkOrderId
    || (session.isSuperMaster ? !isInteractiveSuperMasterSession(session) : session.sessionRole)
    || isBackgroundWake(turnId) || unsafeSource(active) || active.followupWakeTurnId || active.nativeReplayMessageId || active.recoverOfTurnId
    || active.steeredBy || active.parentTurnIds?.length) return deny('TURN_INELIGIBLE');
  if (active.escalatedOnce || active.escalationMeta?.triggered) return already();
  const source = await store.getMessage(session.sessionId, `m_${turnId}`);
  if (source?.role !== 'user' || source.turnId !== turnId || source.sessionId !== session.sessionId
    || source.hidden || source.callbackMeta || source.fromSessionId || unsafeSource(source)
    || source.executionMode === 'no_tools') return deny('TURN_INELIGIBLE');
  const policy = source.midTurnPolicy;
  if (source.escalationMeta?.triggered || source.escalationMeta?.mode === 'mid_turn_agent' || policy?.mode === 'automatic') return already();
  if (!policy || source.senderType === 'agent' || source.escalationMeta?.mode === 'ineligible') return deny('TURN_INELIGIBLE');
  if (policy.mode === 'disabled' || escalationDisabled({ session })) return deny('ESCALATION_DISABLED');
  if (policy.mode === 'manual_downgrade' || manualLock(session)) return deny('MANUAL_DOWNGRADE_LOCKED');
  const node = await store.getAgentNode(hostId);
  if (node?.enabled === false || node?.disabled || !canMemberAccessSession(member, session, node)) return deny('TURN_INELIGIBLE');
  const host = await store.getHost(hostId);
  if (!isHostOnline(host) || !DIRECT_CHAT_REASONING_ADAPTERS.has(host.adapterType)) return deny('HOST_UNAVAILABLE', 409);
  const meta = selectEscalation(host, policy, input.targetEffort, performance.now() - started);
  if (!meta) return deny('NO_HIGHER_TIER', 409);
  const queued = session.queuedTurns || [];
  if (queued.length >= MAX_QUEUE_ITEMS || session.queuePaused) return deny('QUEUE_UNAVAILABLE', 409);
  const id = `q_escalate_${randomBytes(12).toString('hex')}`;
  const now = new Date().toISOString();
  const continuation = {
    id, clientItemId: id, sessionId: session.sessionId, hostId, createdAt: now, updatedAt: now, createdBy: member.memberId,
    ...persistedQueueExecutionOptions(source), executionMode: policy.executionMode, disableSkills: policy.disableSkills,
    prompt: continuationPrompt(input.focusSummary),
    attachments: [], escalationSourceTurnId: turnId,
    escalatedOnce: true, escalationMeta: meta, model: meta.toModel, reasoningEffort: meta.toEffort,
    focusSummary: input.focusSummary,
  };
  // The ETag protects both the single-use marker and the durable continuation. No send inside the retry loop.
  const queueActiveTurns = { ...session.queueActiveTurns, [turnId]: { ...active, escalatedOnce: true } };
  return {
    patch: queuePatch(session, { queueActiveTurns, queuedTurns: [...queued, continuation] }),
    result: reply(202, { ok: true, queued: true, escalatedOnce: true, continuationTurnId: `t_${id}`,
      model: meta.toModel, reasoningEffort: meta.toEffort }),
  };
}

async function handleTurnEscalation(request) {
  const started = performance.now();
  const store = getStore();
  const auth = await authenticateHostRequestAsync(request, store);
  if (!auth) return failure(401, 'UNAUTHORIZED');
  const { sessionId, turnId } = request.params || {};
  if (!sessionId || !turnId || sanitizeId(sessionId) !== sessionId || sanitizeId(turnId) !== turnId) {
    return failure(400, 'INVALID_TURN');
  }
  let body;
  try { body = await request.json(); } catch { return failure(400, 'INVALID_PARAMS'); }
  const input = parseRequest(body);
  if (!input) return failure(400, 'INVALID_PARAMS');
  let outcome;
  try {
    outcome = await store.mutateSession(sessionId, session => claim(store, session, auth.hostId, turnId, input, started));
  } catch (error) {
    if (error instanceof QueueError) return failure(error.status, 'QUEUE_UNAVAILABLE');
    console.warn('[turn.escalate] Could not confirm the session write.', error.statusCode);
    return failure(503, 'ESCALATION_UNCONFIRMED');
  }
  if (outcome.result?.status === 202) {
    await broadcastSessionQueue(outcome.session).catch(() => {
      console.warn('[turn.escalate] Continuation committed; queue notification failed.');
    });
  }
  return outcome.result || failure(404, 'SESSION_NOT_FOUND');
}

app.http('turnEscalation', {
  methods: ['POST'], authLevel: 'anonymous', route: 'sessions/{sessionId}/turns/{turnId}/escalate', handler: handleTurnEscalation,
});

module.exports = { handleTurnEscalation };
