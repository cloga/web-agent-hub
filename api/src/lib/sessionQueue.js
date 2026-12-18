'use strict';

const { isDeepStrictEqual } = require('node:util');
const crypto = require('node:crypto');
const { EXECUTION_MODES, sanitizeId } = require('./protocol');
const { sanitizePageContext } = require('./pageContext');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const { LEAD_TRIAGE_ROLE } = require('./leadTriage');
const {
  isOrdinarySuperMaster, isInteractiveSuperMasterSession, isBackgroundWake, isNativeWakeReplay, nativeWakeOutboxId, runnerEpoch,
  shouldDeferNativeBackgroundCheckpoint,
} = require('./superMaster');
const { withSuperMasterLease, retireCheckpointWakes } = require('./superMasterSessions');
const { deliveryPatch } = require('./superMasterHandover');
const { SUPER_MASTER_REASONING_EFFORTS } = require('./superMasterReasoning');
const { resolveDirectChatReasoning } = require('./chatPreferences');
const { bindWorkOrderTurn } = require('./workOrderAppendLifecycle');
const { hasActiveBackgroundWake, pendingWakeYieldPatch, reconcileDeferredBackgroundWake } = require('./backgroundWakePriority');
const {
  activeProjectForLead, canRequestProjectLeadLocalEdit, getProjectLeadLocalEditPolicy, isInteractiveProjectLead, isProjectCoordinator,
} = require('./projects');

const MAX_QUEUE_ITEMS = 20;
const EDIT_TTL_MS = 45000;
const PREPARATION_TTL_MS = 120000;
const ORPHAN_GRACE_MS = 10 * 60000;
const ORPHAN_IDLE_GRACE_MS = 60000;
const ORPHAN_IDLE_CONFIRM_MS = 25000;
const DRAIN_RECOVERY_GRACE_MS = 35 * 60000;
const MAX_QUEUE_CHARS = 30000;
// store.js chunks session rows across up to 12 x 28,000-char Table properties (336,000 chars total).
const MAX_SESSION_CHARS = 280000;
const OUTBOX_RETRY_BASE_MS = 5000;
const OUTBOX_RETRY_MAX_MS = 120000;
const OUTBOX_MAX_ATTEMPTS = 8;
const PRE_START_MAX_AUTO_RETRIES = 2;
const PRE_START_RETRY_DELAYS_MS = Object.freeze([5000, 15000]);
const NATIVE_CONTEXT_RETRY_LIMIT = 1;
const NATIVE_CONTEXT_RECOVERY_NOTICE = '上下文自动恢复未成功。请选择「继续刚才那条」重新建立上下文，或跳过该回合。';
const FRESH_PAGE_CONTEXT_NOTICE = '原回合的页面上下文无法恢复。请跳过该回合，并带当前页面上下文重新提交。';

function nativeRecoveryReceiptPatch(turnId, sourceMessageId, failurePhase, {
  requireFreshPage, nativeContextRejection, dependencyWake, hiddenFollowup, hiddenTriageHandback, canReplayNativeSource,
}) {
  const recoveryMeta = { interruptedTurnId: turnId, sourceMessageId, canResume: false, failurePhase, zeroSideEffect: true };
  if (requireFreshPage) return { content: FRESH_PAGE_CONTEXT_NOTICE, recoveryMeta };
  if (nativeContextRejection) {
    const content = dependencyWake ? '上游依赖唤醒未能恢复上下文，本轮未执行。'
      : hiddenFollowup ? '后台跟进未能恢复上下文，本轮未执行。请在重点跟进中查看处置状态。'
      : hiddenTriageHandback ? '后台分诊接管未能恢复上下文，本轮未执行。系统将按重试策略重新接管。' : null;
    if (content) return { hidden: true, content, recoveryMeta };
  }
  return canReplayNativeSource ? { content: NATIVE_CONTEXT_RECOVERY_NOTICE } : {};
}
const RESUME_INTERRUPTED_PREFIX = '【续跑提示】上一回合在执行中途中断。请先核查已完成的工单、文件改动或外部操作，避免重复副作用，再继续完成未完部分：\n\n';

function isInteractiveHumanSession(session) {
  if (!session || typeof session !== 'object') return false;
  if (session.workOrderId || session.hidden) return false;
  if ([VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(session.sessionRole)) return false;
  return true;
}

function usesRunnerLedger(session) {
  return session.isSuperMaster || isInteractiveProjectLead(session);
}

function resolveProjectLeadTurnEditPolicy(project, session, member, item, { replay = false } = {}) {
  const canEdit = project && canRequestProjectLeadLocalEdit(session, member);
  const defaultPolicy = getProjectLeadLocalEditPolicy(canEdit ? project : null);
  const localEditOverride = canEdit && defaultPolicy === 'orchestrate_only' && item.allowLocalEditOnce === true && !replay
    ? 'turn_once' : '';
  return { localEditPolicy: localEditOverride ? 'allow_local_edit' : defaultPolicy, localEditOverride };
}

function declineSteer(reason, message) {
  return { allowed: false, reason, message };
}

function steerDeclinedResponse({ reason, message }) {
  return { status: 202, jsonBody: { steerDeclinedReason: reason, steerDeclinedMessage: message } };
}

function steerTransitionBusy() {
  return declineSteer('transition_busy', '宿主正在交接或处理另一条指令，消息已保留在原队列位置。');
}

function coordinatorSteerEligibility(session, item, localEditPolicy, expectedParentId = '') {
  const parents = Object.entries(session.queueActiveTurns || {}).filter(([, turn]) => !turn.parentTurnIds?.length);
  const [[parentTurnId, parent] = []] = parents;
  const runner = session.superMasterActiveTurns?.[parentTurnId];
  if (parents.length !== 1 || parent.hostId !== session.hostId || parent.cancelRequestedAt
    || runner?.cancelRequestedAt || (expectedParentId && parentTurnId !== expectedParentId)) {
    return declineSteer('active_parent_unavailable', '当前没有可接收插队的单一运行轮次，消息将按原队列顺序发送。');
  }
  if (!parent.localEditPolicy || parent.localEditPolicy !== localEditPolicy) {
    return declineSteer('local_edit_policy_mismatch', parent.localEditPolicy
      ? '当前轮次与排队消息的本机执行权限不同，已保留在原队列位置。'
      : '无法确认当前轮次的本机执行权限，消息已保留在原队列位置。');
  }
  // Steer only sends a prompt. Attachments, page content and explicit tool modes need a separate start.
  if (item.attachments?.length || item.pageContext || (item.executionMode && item.executionMode !== 'autopilot')) {
    return declineSteer('requires_separate_turn', '这条消息包含附件、页面上下文或独立执行模式，需等待当前轮次结束后单独发送。');
  }
  return { allowed: true, reason: '', message: '', parentTurnId };
}

async function recheckCoordinatorSteer(store, session, item, localEditPolicy, { coordinatorSteerParentTurnId, preparationOwner }) {
  if (!coordinatorSteerParentTurnId) return steerDeclinedResponse(
    declineSteer('active_parent_unavailable', '无法确认原插队目标，消息将按原队列顺序发送。'));
  const current = await store.getSession(session.sessionId);
  if (!current || current.queueDispatch?.leaseOwner !== preparationOwner || current.hostId !== session.hostId) {
    throw new QueueError(409, 'Preparation was cancelled or replaced; command was not dispatched.');
  }
  const decision = coordinatorSteerEligibility(current, item, localEditPolicy, coordinatorSteerParentTurnId);
  return decision.allowed ? null : steerDeclinedResponse(decision);
}

function isClosedQueuePhase(session) {
  return (isOrdinarySuperMaster(session) || isProjectCoordinator(session))
    && (session.archivedAt || session.rolloverTargetId);
}

async function assertActiveProjectQueue(store, session) {
  if (isProjectCoordinator(session) && !await activeProjectForLead(store, session)) {
    throw new QueueError(409, 'Open the current Project Lead chat before changing its queue.', 'PROJECT_SESSION_UNAVAILABLE');
  }
}

function findOriginalUserMessage(messages, sourceTurnId, turnId) {
  const list = Array.isArray(messages) ? messages : [];
  if (sourceTurnId) {
    const bySource = list.find((m) => m && m.role === 'user' && m.turnId === sourceTurnId);
    if (bySource) return bySource;
  }
  if (turnId && turnId !== sourceTurnId) {
    const byTurn = list.find((m) => m && m.role === 'user' && m.turnId === turnId);
    if (byTurn) return byTurn;
  }
  return null;
}

function isNativeReplaySource(message) {
  return message?.role === 'user' && !message.hidden && !message.superMasterVerificationMeta;
}

function isQueueReceipt(message) {
  return message.workOrderWait !== true && (message.role === 'assistant' || message.role === 'system');
}

function isRestartReplayReceipt(receipt) {
  const evidence = receipt?.interruption;
  return receipt?.role === 'assistant' && receipt.status === 'interrupted'
    && evidence?.reason === 'worker_restart' && evidence.interruptedTurnId === receipt.turnId
    && evidence.recoverable === true && evidence.hadToolExecution === false
    && !(receipt.steeredTurnIds?.length || receipt.toolCallCount > 0 || receipt.toolEvents?.length
      || receipt.attachments?.length || receipt.artifacts?.length);
}

// The transcript can commit before the completion index. Only examine the
// suffix after this wake's own trigger, which is not itself a receipt.
async function findWakeReceipt(store, sessionId, turnId, sourceMessageId) {
  let after = sourceMessageId;
  for (;;) {
    const page = await store.listMessagePage(sessionId, { after, limit: 100 });
    if (!page) throw new Error('Background wake receipt cursor is missing.');
    const receipt = page.messages.find((entry) => entry.turnId === turnId && isQueueReceipt(entry));
    if (receipt || !page.hasMore) return receipt;
    if (!page.nextAfterCursor || page.nextAfterCursor === after) throw new Error('Background wake receipt cursor did not advance.');
    after = page.nextAfterCursor;
  }
}

function needsFreshPageContext(session, receipt, active) {
  return (isInteractiveSuperMasterSession(session) || isInteractiveProjectLead(session)) && receipt.role === 'system' && receipt.status === 'failed'
    && receipt.zeroSideEffect === true && (receipt.failurePhase === 'native_context' && active?.pageContextFree !== true
      || receipt.failurePhase === 'pre_start' && active?.pageContextFree === false);
}

function sanitizeQueuedReplyTo(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.messageId !== 'string') return null;
  const messageId = sanitizeId(raw.messageId);
  if (!messageId) return null;
  const role = ['user', 'assistant', 'system'].includes(raw.role) ? raw.role : '';
  const senderName = typeof raw.senderName === 'string'
    ? raw.senderName.slice(0, 400).replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 80) : '';
  const excerpt = [raw.excerpt, raw.preview, raw.snippet]
    .filter((text) => typeof text === 'string')
    .map((text) => text.slice(0, 4096)
      .replace(/^[ \t]*(?:`{3,}|~{3,}).*$/gm, '')
      .replace(/^[ \t]*(?:>[ \t]*)+/gm, '')
      .replace(/^[ \t]*(?:#{1,6}|[-*+]|\d+[.)])[ \t]+/gm, '')
      .replace(/!?\[([^\]\r\n]*)\]\([^\s)]*(?:\([^)]*\)[^\s)]*)?\)/g, '$1')
      .replace(/<\/?[a-z][^<>]*>/gi, ' ')
      .replace(/(`+|\*{1,3}|_{1,3}|~~)(\S(?:.*?\S)?)\1/g, '$2')
      .replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim())
    .find(Boolean) || '';
  return {
    messageId,
    ...(role ? { role } : {}),
    ...(senderName ? { senderName } : {}),
    ...(excerpt ? { excerpt: excerpt.length > 200 ? `${excerpt.slice(0, 199).replace(/[\uD800-\uDBFF]$/, '')}…` : excerpt } : {}),
  };
}

function persistedQueueExecutionOptions(record) {
  return {
    ...(EXECUTION_MODES.includes(record.executionMode) ? { executionMode: record.executionMode } : {}),
    ...(record.superMasterOrchestrateOnly === true ? { superMasterOrchestrateOnly: true } : {}),
  };
}

function buildRecoveredQueueItem(userMsg, {
  id,
  sessionId,
  createdBy,
  nowIso,
  promptPrefix = '',
  clientItemId = '',
  extra = {},
}) {
  const rawPrompt = typeof userMsg.content === 'string' ? userMsg.content : '';
  let prompt = rawPrompt;
  if (promptPrefix && !rawPrompt.startsWith('【续跑提示】')) {
    prompt = `${promptPrefix}${rawPrompt}`.slice(0, 8000);
  }
  const attachments = Array.isArray(userMsg.attachments) ? userMsg.attachments : [];
  const replyTo = sanitizeQueuedReplyTo({
    ...userMsg.replyToMeta,
    messageId: userMsg.replyToMessageId || userMsg.replyToMeta?.messageId,
  });
  const model = String(userMsg.requestedModel || '').slice(0, 100);
  let pageContext;
  if (userMsg.pageContext) {
    try {
      pageContext = sanitizePageContext(userMsg.pageContext);
    } catch {
      pageContext = undefined;
    }
  }
  return {
    id,
    sessionId,
    prompt,
    attachments,
    replyTo,
    model,
    ...(pageContext ? { pageContext } : {}),
    ...persistedQueueExecutionOptions(userMsg),
    ...(clientItemId ? { clientItemId: String(clientItemId).slice(0, 100) } : {}),
    createdBy: String(createdBy || userMsg.senderId || '').slice(0, 80),
    createdAt: nowIso,
    updatedAt: nowIso,
    ...extra,
  };
}

class QueueError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function liveEditLock(session, now = Date.now()) {
  const lock = session.queueEditLock;
  return lock && Date.parse(lock.expiresAt) > now
    && (session.queuedTurns || []).some((item) => item.id === lock.itemId) ? lock : null;
}

function queueSnapshot(session) {
  const handoff = session.kind !== 'room' && Object.entries(session.queueActiveTurns || {})
    .find(([, turn]) => turn.recoverOfTurnId && !turn.cancelRequestedAt);
  return {
    sessionId: session.sessionId,
    queuedTurns: session.queuedTurns || [],
    editLock: liveEditLock(session),
    queueVersion: Number(session.queueVersion || 0),
    queueCollapsed: Boolean(session.queueCollapsed),
    queueError: session.queueError || '',
    queuePaused: session.queuePaused || null,
    recoveredTurnIds: Array.isArray(session.queueRecoveredTurns) ? session.queueRecoveredTurns : [],
    recoveryResolutions: session.queueRecoveryResolutions || [],
    ...(handoff ? { recoveryHandoff: { turnId: handoff[0], hostId: handoff[1].hostId, createdAt: handoff[1].createdAt } } : {}),
    ...(isInteractiveSuperMasterSession(session) && session.activeRunner ? { activeRunner: session.activeRunner } : {}),
  };
}

function findRecoveryResolution(session, turnId, receipt) {
  if (!turnId) return null;
  const resolution = session.queueRecoveryResolutions?.find((item) => item.turnId === turnId);
  if (resolution) return resolution;
  const { resolvedAction, resolvedAt } = receipt?.recoveryMeta || {};
  if (resolvedAction) return { turnId, resolvedAction, ...(resolvedAt ? { resolvedAt } : {}) };
  if (session.queueRecoveredTurns?.includes(turnId) || session.queuedTurns?.some((item) => item.recoverOfTurnId === turnId)) {
    return { turnId, resolvedAction: 'resumed' };
  }
  return null;
}

function recoveryResolutionPatch(session, resolution) {
  return { queueRecoveryResolutions: [...(session.queueRecoveryResolutions || []), resolution].slice(-30) };
}

function queuePressureSnapshot(session) {
  return { queuedTurns: (session.queuedTurns || []).length, queueVersion: Number(session.queueVersion || 0) };
}

function queuePatch(session, patch) {
  const result = { ...patch, queueVersion: Number(session.queueVersion || 0) + 1 };
  const prevQueuedLen = JSON.stringify(session.queuedTurns || []).length;
  const nextQueuedLen = JSON.stringify(
    Object.prototype.hasOwnProperty.call(result, 'queuedTurns') ? (result.queuedTurns || []) : (session.queuedTurns || []),
  ).length;
  if (nextQueuedLen > prevQueuedLen && nextQueuedLen > MAX_QUEUE_CHARS) {
    throw new QueueError(413, 'Session queue exceeds the storage budget; shorten or remove queued messages.');
  }
  const prevSessionLen = JSON.stringify(session).length;
  const nextSessionLen = JSON.stringify({ ...session, ...result }).length;
  if (nextSessionLen > prevSessionLen && nextSessionLen > MAX_SESSION_CHARS) {
    throw new QueueError(413, 'Session queue exceeds the storage budget; shorten or remove queued messages.');
  }
  return result;
}

function hasActiveTurns(session) {
  return Object.keys(session.queueActiveTurns || {}).length > 0
    || hasActiveBackgroundWake(session)
    || Boolean(session.activeHopChain && !session.activeHopChain.stopped
      && Object.keys(session.activeHopChain.activeTurns || {}).length > 0);
}

function hasPendingNativeWakeReplay(session) {
  return (session.queueOutbox || []).some(({ turnId }) => isNativeWakeReplay(turnId));
}

// Old replays only stored the forward link on the rejected wake. Rebuild the
// tracking entry, never a new command or a fresh native retry budget.
function nativeWakeRegistration(session, turnId) {
  if (!isNativeWakeReplay(turnId)) return null;
  const wake = session.superMasterActiveTurns?.[turnId];
  if (!wake || wake.hostId !== session.hostId || !Number.isFinite(Date.parse(wake.startedAt))
    || wake.runnerEpoch !== runnerEpoch(session) || !wake.sourceMessageId) return null;
  const completed = session.superMasterCompletedTurns || {};
  const queuedId = session.queueActiveTurns?.[turnId]?.followupWakeTurnId;
  const originalId = wake.followupWakeTurnId || queuedId
    || Object.keys(completed).find((id) => completed[id].nativeWakeReplayTurnId === turnId);
  const original = completed[originalId];
  if (!originalId?.startsWith('t_followup_') || (queuedId && originalId !== queuedId)) return null;
  if (original && (!original.nativeContextReplayed
    || original.nativeWakeReplayTurnId !== turnId || original.hostId !== wake.hostId
    || original.epoch !== (session.superMasterHostEpoch || 0) || original.runnerEpoch + 1 !== wake.runnerEpoch)) return null;
  return {
    hostId: wake.hostId, createdAt: wake.startedAt, memberId: session.memberId,
    nativeContextRetries: NATIVE_CONTEXT_RETRY_LIMIT, followupWakeTurnId: originalId,
    ...(wake.deliveredAt ? { deliveredAt: wake.deliveredAt } : {}),
  };
}

function retireUndeliveredRegistration(session, entry) {
  const { turnId, hostId } = entry;
  const turn = session.queueActiveTurns?.[turnId];
  // Stop still needs a terminal receipt or idle-host confirmation before advancing.
  if (!turn || turn.hostId !== hostId || turn.cancelRequestedAt) return {};
  const registration = session.superMasterActiveTurns?.[turnId];
  const backup = entry.sourceMessageId && registration?.sourceMessageId === entry.sourceMessageId
    && registration.hostId === hostId && session.hostId === hostId
    && registration.runnerEpoch === entry.runnerEpoch && entry.runnerEpoch === runnerEpoch(session);
  if (backup && (turn.deliveredAt || registration.deliveredAt || session.superMasterCompletedTurns?.[turnId])) return {};
  const queueActiveTurns = { ...session.queueActiveTurns };
  delete queueActiveTurns[turnId];
  if (!turn.followupWakeTurnId && !backup) return { queueActiveTurns };
  const superMasterActiveTurns = { ...session.superMasterActiveTurns };
  delete superMasterActiveTurns[turnId];
  return { queueActiveTurns, superMasterActiveTurns };
}

function isBoundQueueSteer(steer, hostId, parentTurnId) {
  return steer?.hostId === hostId && steer.parentTurnIds?.includes(parentTurnId) === true;
}

async function bindDirectAssistantSteers(store, session, entry, claimedSteers) {
  if (entry.role !== 'assistant' || !entry.turnId) return entry;
  const bound = claimedSteers.filter((id) =>
    isBoundQueueSteer(session.queueActiveTurns?.[id], entry.senderHostId, entry.turnId));
  // A retry can arrive after settlement removed the active steering bindings.
  const previous = entry.messageId && await store.getMessage(session.sessionId, sanitizeId(entry.messageId));
  const saved = previous?.role === 'assistant' && previous.turnId === entry.turnId
    && previous.senderHostId === entry.senderHostId && Array.isArray(previous.steeredTurnIds) ? previous.steeredTurnIds : [];
  const accepted = [...new Set([...saved, ...bound])];
  return accepted.length ? { ...entry, steeredTurnIds: accepted } : entry;
}

function belongsToSuperMasterSteer(session, hostId, turnId, parentTurnId) {
  const active = session.queueActiveTurns?.[turnId];
  const steer = session.superMasterActiveTurns?.[turnId];
  return session.hostId === hostId && !session.archivedAt && !session.rolloverTargetId
    && (!active || (active.hostId === hostId
      && (active.parentTurnIds?.includes(parentTurnId) || (!active.parentTurnIds?.length && steer))))
    && (!steer || (steer.hostId === hostId && (steer.runnerEpoch || 1) === runnerEpoch(session)
      && (steer.steerParentTurnId === parentTurnId
        || (!steer.steerParentTurnId && steer.parentFailedAt && active?.parentTurnIds?.includes(parentTurnId)))))
    && Boolean(active || steer);
}

function queueRoutingBinding(session, envelope) {
  const target = session.kind === 'room'
    ? session.participantConfigs?.[envelope.payload?.participantId] || {} : session;
  return {
    workspaceId: target.workspaceId || '', workspacePath: target.workspacePath || '',
    dshSessionId: session.kind === 'room' ? '' : session.dshSessionId || '',
  };
}

function checkPrompt(prompt, attachments) {
  if (typeof prompt !== 'string' || prompt.length > 8000) {
    throw new QueueError(400, 'Queue prompt must be a string of at most 8000 characters.');
  }
  if (!prompt.trim() && !attachments.length) throw new QueueError(400, 'Prompt or attachment is required.');
}

function createQueueService({
  store,
  submit,
  dispatch,
  publish,
  publishPressure,
  resolveMember,
  prepareNativeCheckpoint,
  prepareNativeWakeReplay,
  outboxRetryBaseMs = OUTBOX_RETRY_BASE_MS,
  outboxRetryMaxMs = OUTBOX_RETRY_MAX_MS,
  outboxMaxAttempts = OUTBOX_MAX_ATTEMPTS,
  preStartMaxAutoRetries = PRE_START_MAX_AUTO_RETRIES,
  preStartRetryDelaysMs = PRE_START_RETRY_DELAYS_MS,
}) {
  async function broadcast(session) {
    await publish(queueSnapshot(session));
  }

  async function annotateRecoveryReceipt(sessionId, receipt, recoveryMeta) {
    if (!receipt?.messageId) return;
    try {
      await store.updateMessageRecoveryMeta(sessionId, receipt, recoveryMeta);
    } catch (error) {
      // The queue decision already committed. A transcript annotation failure must not undo it.
      console.warn('[session.queue] Recovery receipt annotation failed after queue commit.', sessionId, receipt.messageId,
        Number.isInteger(error?.statusCode) ? error.statusCode : 'storage_error');
    }
  }

  async function mutate(sessionId, member, method, itemId, body = {}) {
    const newId = `q_${crypto.randomBytes(12).toString('hex')}`;
    const { session, result } = await store.mutateSession(sessionId, async (latest) => {
      await assertActiveProjectQueue(store, latest);
      if (isOrdinarySuperMaster(latest)) {
        if (latest.memberId !== member.memberId) {
          throw new QueueError(403, 'Only the Super Master owner may modify this session queue.');
        }
        if (latest.archivedAt || latest.rolloverTargetId) {
          throw new QueueError(409, '此阶段已归档或正在交接，请打开当前 Super Master 后重试。', 'SUPER_MASTER_ARCHIVED');
        }
      }
      const queue = [...(latest.queuedTurns || [])];
      const lock = liveEditLock(latest);
      const ownsLock = lock && lock.memberId === member.memberId && lock.lockToken === body.lockToken;
      const preparing = latest.queueDispatch && Date.parse(latest.queueDispatch.leaseExpiresAt) > Date.now();
      const keepImmediateInput = usesRunnerLedger(latest) && latest.queueDispatch?.inputOutboxId;
      const index = queue.findIndex((item) => item.id === itemId);
      const now = new Date().toISOString();
      let patch = {};
      if (method === 'POST') {
        if (body.allowLocalEditOnce === true && !canRequestProjectLeadLocalEdit(latest, member)) {
          throw new QueueError(403, 'Only the Project Owner can grant local execution for a Project Lead turn.');
        }
        const interactiveSuperMaster = isInteractiveSuperMasterSession(latest);
        const interactive = interactiveSuperMaster || isInteractiveProjectLead(latest);
        if (interactiveSuperMaster && latest.memberId !== member.memberId) {
          throw new QueueError(403, 'Only the Super Master owner may send this session.');
        }
        const key = String(body.clientItemId || '');
        if (!key || key.length > 100) throw new QueueError(400, 'clientItemId is required (maximum 100 characters).');
        const receipts = latest.queueReceipts || [];
        if (receipts.some((r) => r.memberId === member.memberId && r.clientItemId === key)) return { abort: true };
        if (queue.length >= MAX_QUEUE_ITEMS) throw new QueueError(409, 'Session queue is full (20 messages).');
        if (body.attachments !== undefined && (!Array.isArray(body.attachments) || body.attachments.length > 10
          || body.attachments.some((a) => !a || typeof a !== 'object' || Array.isArray(a)))) {
          throw new QueueError(400, 'Queue attachments must be an array of at most 10 attachment objects.');
        }
        const attachments = body.attachments || [];
        checkPrompt(body.prompt, attachments);
        let pageContext;
        try {
          pageContext = sanitizePageContext(body.pageContext);
        } catch (error) {
          throw new QueueError(400, error.message);
        }
        if (body.executionMode !== undefined && !EXECUTION_MODES.includes(body.executionMode)) {
          throw new QueueError(400, 'Invalid execution mode.');
        }
        let reasoningEffort = '';
        if (interactive) {
          reasoningEffort = String(body.reasoningEffort ?? '').trim().toLowerCase();
          if (isProjectCoordinator(latest) && reasoningEffort === 'model-default') reasoningEffort = 'auto';
          if (reasoningEffort && !SUPER_MASTER_REASONING_EFFORTS.includes(reasoningEffort)) {
            throw new QueueError(400, 'Invalid Super Master reasoning effort.');
          }
        } else if (latest.kind !== 'room' && !latest.dshSessionId && isInteractiveHumanSession(latest)) {
          const hostRecord = typeof store.getHost === 'function'
            ? await store.getHost(latest.hostId).catch(() => null)
            : null;
          const nodeRecord = !hostRecord?.adapterType && typeof store.getAgentNode === 'function'
            ? await store.getAgentNode(latest.hostId).catch(() => null)
            : null;
          const directResolved = resolveDirectChatReasoning({
            session: latest,
            hostAdapterType: hostRecord?.adapterType || nodeRecord?.adapterType || latest.agentType || '',
            bodyReasoningEffort: body.reasoningEffort,
          });
          if (!directResolved.ok) {
            throw new QueueError(directResolved.status, directResolved.error);
          }
          if (body.reasoningEffort !== undefined && body.reasoningEffort !== null && String(body.reasoningEffort).trim()) {
            reasoningEffort = directResolved.reasoningEffort || 'auto';
          } else if (directResolved.reasoningEffort) {
            reasoningEffort = directResolved.reasoningEffort;
          }
        }
        queue.push({
          id: newId, sessionId, prompt: body.prompt, attachments,
          replyTo: sanitizeQueuedReplyTo(body.replyTo), model: String(body.model || '').slice(0, 100),
          ...(pageContext ? { pageContext } : {}),
          ...(body.executionMode ? { executionMode: body.executionMode } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(body.allowLocalEditOnce === true ? { allowLocalEditOnce: true } : {}),
          clientItemId: key, createdBy: member.memberId, createdAt: now, updatedAt: now,
        });
        patch = {
          queuedTurns: queue,
          queueCollapsed: false,
          queueReceipts: [...receipts, { memberId: member.memberId, clientItemId: key, itemId: newId }].slice(-50),
          ...(interactive ? { lastHumanActivityAt: now } : {}),
        };
      } else if (!itemId) {
        if (method === 'DELETE') {
          if (lock && !ownsLock) throw new QueueError(409, 'Queue is being edited in another window.');
          if (preparing) throw new QueueError(409, 'A queued message is being dispatched.');
          patch = {
            queuedTurns: queue.filter((item) => item.nativeReplayMessageId),
            queueCollapsed: false, queueEditLock: null, queueError: '', queuePaused: null,
            // Clear only owns queue items. Stop is the cancellation path for an accepted immediate input.
            ...(keepImmediateInput ? {} : { queueDispatch: null }),
          };
        } else if (method === 'PATCH' && typeof body.queueCollapsed === 'boolean') {
          patch = { queueCollapsed: body.queueCollapsed };
        } else {
          throw new QueueError(400, 'queueCollapsed must be a boolean.');
        }
      } else {
        if (index < 0) throw new QueueError(404, 'Queued message not found.');
        if (queue[index].nativeReplayMessageId) {
          throw new QueueError(409, '正在恢复刚才的消息，不能编辑、移除或越过该消息。');
        }
        if (preparing && (latest.queueDispatch.itemId === itemId || body.editLock || body.targetIndex !== undefined)) {
          throw new QueueError(409, 'Queued message is being dispatched.');
        }
        if (lock && lock.itemId === itemId && !ownsLock) throw new QueueError(409, 'Message is being edited in another window.');
        if (method === 'DELETE') {
          queue.splice(index, 1);
          patch = {
            queuedTurns: queue,
            ...(lock?.itemId === itemId ? { queueEditLock: null } : {}),
            ...(queue.length === 0 && latest.queuePaused ? { queuePaused: null } : {}),
          };
        } else if (method === 'PATCH') {
          if (body.editLock !== undefined) {
            if (!['acquire', 'refresh', 'release'].includes(body.editLock) || !sanitizeId(body.lockToken)
              || String(body.lockToken).length > 100) throw new QueueError(400, 'Invalid edit lock action or window token.');
            if (lock && !ownsLock) throw new QueueError(409, 'Queue is being edited in another window.');
            if (body.editLock === 'refresh' && (!ownsLock || lock.itemId !== itemId)) {
              throw new QueueError(409, 'Editing lease expired; acquire it again before saving.');
            }
            patch.queueEditLock = body.editLock === 'release' ? null : {
              itemId, memberId: member.memberId, lockToken: body.lockToken,
              expiresAt: new Date(Date.now() + EDIT_TTL_MS).toISOString(),
            };
          }
          if (body.prompt !== undefined) {
            checkPrompt(body.prompt, queue[index].attachments || []);
            // A stale editor must not overwrite text after its lease was lost.
            if (body.lockToken && (!ownsLock || lock.itemId !== itemId)) {
              throw new QueueError(409, 'Editing lease expired; acquire it again before saving.');
            }
            queue[index] = { ...queue[index], prompt: body.prompt, updatedAt: now };
            patch.queuedTurns = queue;
          }
          if (body.targetIndex !== undefined) {
            if (lock && !ownsLock) throw new QueueError(409, 'Queue is being edited in another window.');
            if (!Number.isInteger(body.targetIndex) || body.targetIndex < 0 || body.targetIndex >= queue.length) {
              throw new QueueError(400, 'Queue targetIndex is out of range.');
            }
            if (queue[body.targetIndex].nativeReplayMessageId) {
              throw new QueueError(409, '正在恢复刚才的消息，不能越过该消息。');
            }
            queue.splice(body.targetIndex, 0, queue.splice(index, 1)[0]);
            patch.queuedTurns = queue;
          }
          if (!Object.keys(patch).length) throw new QueueError(400, 'No queue mutation supplied.');
        } else {
          throw new QueueError(400, 'Unsupported queue operation.');
        }
      }
      if (!preparing && !keepImmediateInput && latest.queueDispatch?.itemId === itemId) {
        patch.queueDispatch = null;
        patch.queueError = '';
      }
      if (patch.queueDispatch === null && latest.queueDispatch
        && latest.activeHopChain?.rootTurnId === latest.queueDispatch.turnId) {
        patch.activeHopChain = { ...latest.activeHopChain, stopped: true, phase: 'done', activeTurns: {} };
      }
      return {
        patch: queuePatch(latest, patch),
        result: { pressureChanged: patch.queuedTurns && patch.queuedTurns.length !== (latest.queuedTurns || []).length },
      };
    });
    if (!session) throw new QueueError(404, 'Session not found.');
    if (result) {
      await broadcast(session);
      if (result.pressureChanged && isInteractiveSuperMasterSession(session)) await publishPressure?.(session);
    }
    return queueSnapshot(session);
  }

  async function flushOutbox(sessionId) {
    const deliveries = [];
    for (;;) {
      const owner = crypto.randomUUID();
      const { result: entry } = await store.mutateSession(sessionId, (latest) => {
        const outbox = latest.queueOutbox || [];
        const candidate = outbox.find((item) => !item.leaseExpiresAt || Date.parse(item.leaseExpiresAt) <= Date.now());
        if (!candidate) return { abort: true };
        const nextAttempts = (candidate.attempts || 0) + 1;
        return {
          patch: { queueOutbox: outbox.map((item) => item.turnId === candidate.turnId
            ? { ...item, attempts: nextAttempts, leaseOwner: owner,
              leaseExpiresAt: new Date(Date.now() + PREPARATION_TTL_MS).toISOString() } : item) },
          result: { ...candidate, attempts: nextAttempts },
        };
      });
      if (!entry) return deliveries;
      try {
        const latest = await store.getSession(sessionId);
        if (!latest?.queueOutbox?.some((item) => item.turnId === entry.turnId && item.leaseOwner === owner)) continue;
        if (latest.queueOutbox.find((item) => item.turnId === entry.turnId)?.deniedAt) {
          throw new QueueError(403, 'Queued message author is no longer authorized or host is not permitted.');
        }
        const record = await store.getQueueOutbox(sessionId, entry.outboxId);
        const prepared = record?.envelopes.find((e) => e.turnId === entry.turnId && e.hostId === entry.hostId);
        if (!prepared) throw new Error(`Missing persistent queue outbox payload: ${entry.outboxId}`);
        const initiator = await resolveMember(entry.memberId || record.memberId, latest, entry.hostId, prepared.envelope);
        if (!initiator) throw new QueueError(403, 'Queued message author is no longer authorized or host is not permitted.');
        if (entry.steeredBy && !await resolveMember(entry.steeredBy, latest, entry.hostId, prepared.envelope)) {
          throw new QueueError(403, 'Steering member is no longer authorized or host is not permitted.');
        }
        const authorizeDispatch = async () => {
          // Re-run on ETag conflict; never authorize using the originally claimed snapshot.
          const { result } = await store.mutateSession(sessionId, async (current) => {
            const ref = current.queueOutbox?.find((item) => item.turnId === entry.turnId && item.hostId === entry.hostId);
            if (ref?.deniedAt) throw new QueueError(403, 'Queued message author is no longer authorized or host is not permitted.');
            const turn = current.queueActiveTurns?.[entry.turnId];
            if (!turn || turn.cancelRequestedAt) {
              throw new QueueError(403, 'Queued turn is no longer dispatchable.');
            }
            if (!ref || ref.leaseOwner !== owner) throw new QueueError(409, 'Outbox handoff lease changed; recovery will reconcile.');
            if (!await bindWorkOrderTurn(store, current, entry.hostId, prepared.envelope)) {
              throw new QueueError(403, 'Queued work-order binding is no longer valid.');
            }
            if (!await resolveMember(ref.memberId || record.memberId, current, entry.hostId, prepared.envelope)) {
              throw new QueueError(403, 'Queued message author is no longer authorized or host is not permitted.');
            }
            if (ref.steeredBy && !await resolveMember(ref.steeredBy, current, entry.hostId, prepared.envelope)) {
              throw new QueueError(403, 'Steering member is no longer authorized or host is not permitted.');
            }
            return { patch: { queueOutbox: current.queueOutbox }, result: turn.deliveredAt ? 'delivered' : 'ready' };
          });
          if (!result) throw new QueueError(409, 'Outbox session no longer exists.');
          return result === 'ready';
        };
        const active = latest.queueActiveTurns?.[entry.turnId];
        if (active && !active.cancelRequestedAt && !active.deliveredAt
          && !await store.getPendingTurn(entry.hostId, entry.turnId)) {
          const bound = await bindWorkOrderTurn(store, latest, entry.hostId, prepared.envelope);
          if (!bound) {
            throw new QueueError(403, 'Queued work-order binding is no longer valid.');
          }
          const envelope = bound.envelope.payload?.turnProfile === 'super_master_interactive'
            ? { ...bound.envelope, payload: { ...bound.envelope.payload, queuePressure: queuePressureSnapshot(latest) } }
            : bound.envelope;
          const result = await dispatch(store, entry.hostId, envelope, { authorizeDispatch });
          deliveries.push({ turnId: entry.turnId, sent: Boolean(result?.sent), reason: result?.reason });
        }
        const { session: delivered, result: clearedError } = await store.mutateSession(sessionId, (latest) => {
          if (!latest.queueOutbox?.some((item) => item.turnId === entry.turnId && item.leaseOwner === owner)) return { abort: true };
          if (latest.queueOutbox.find((item) => item.turnId === entry.turnId).deniedAt) {
            throw new QueueError(403, 'Queued message author is no longer authorized or host is not permitted.');
          }
          const patch = { queueOutbox: latest.queueOutbox.filter((item) => item.turnId !== entry.turnId || item.leaseOwner !== owner) };
          return {
            patch: latest.queueError ? queuePatch(latest, { ...patch, queueError: '' }) : patch,
            result: Boolean(latest.queueError),
          };
        });
        if (clearedError) await broadcast(delivered);
        await cleanupOutboxes(sessionId, { completedOutboxIds: [entry.outboxId] });
      } catch (error) {
        if (error instanceof QueueError && error.status === 403) {
          const { result: marked } = await store.mutateSession(sessionId, (latest) => {
            if (!latest.queueOutbox?.some((item) => item.turnId === entry.turnId && item.leaseOwner === owner)) return { abort: true };
            return { patch: queuePatch(latest, {
              queueOutbox: latest.queueOutbox.map((item) => item.turnId === entry.turnId
                ? { ...item, deniedAt: item.deniedAt || new Date().toISOString() } : item),
              queueError: error.message,
            }), result: true };
          });
          if (!marked) continue;
          try {
            await store.ackPendingTurn(entry.hostId, entry.turnId);
            if (await store.getPendingTurn(entry.hostId, entry.turnId)) {
              throw new Error('Denied pending delivery could not be removed.');
            }
          } catch (cleanupError) {
            await store.mutateSession(sessionId, (latest) => ({
              patch: queuePatch(latest, {
                queueOutbox: (latest.queueOutbox || []).map((item) => item.turnId === entry.turnId && item.leaseOwner === owner
                  ? { ...item, leaseExpiresAt: new Date(0).toISOString() } : item),
                queueError: String(cleanupError.message).slice(0, 300),
              }),
            }));
            console.error('[session.queue] Denied pending delivery cleanup failed; cancellation retained.', sessionId, entry.turnId, cleanupError.message);
            throw cleanupError;
          }
          const { session: rejected, result: changed } = await store.mutateSession(sessionId, (latest) => {
            if (!latest.queueOutbox?.some((item) => item.turnId === entry.turnId && item.leaseOwner === owner)) return { abort: true };
            const patch = {
              ...retireUndeliveredRegistration(latest, entry),
              queueOutbox: latest.queueOutbox.filter((item) => item.turnId !== entry.turnId),
              queueError: error.message,
            };
            if (latest.activeHopChain?.activeTurns?.[entry.turnId]) {
              const activeTurns = { ...latest.activeHopChain.activeTurns };
              delete activeTurns[entry.turnId];
              patch.activeHopChain = {
                ...latest.activeHopChain, activeTurns,
                ...(!Object.keys(activeTurns).length ? { stopped: true, phase: 'done' } : {}),
              };
            }
            return { patch: queuePatch(latest, patch), result: true };
          });
          if (changed) {
            console.warn('[session.queue] Outbox dispatch permanently denied.', sessionId, entry.turnId, error.message);
            await broadcast(rejected);
            await cleanupOutboxes(sessionId, { completedOutboxIds: [entry.outboxId] });
          }
          continue;
        }
        const attempts = Number(entry.attempts || 1);
        const missingPayload = /Missing persistent queue outbox payload/i.test(String(error?.message || ''));
        const poisonThreshold = missingPayload ? Math.min(2, outboxMaxAttempts) : outboxMaxAttempts;
        if (!entry.deniedAt && attempts >= poisonThreshold) {
          const detail = String(error?.message || 'dispatch error').slice(0, 220);
          const { session: abandoned, result: removed } = await store.mutateSession(sessionId, (latest) => {
            if (!latest.queueOutbox?.some((item) => item.turnId === entry.turnId && item.leaseOwner === owner)) return { abort: true };
            const patch = {
              ...retireUndeliveredRegistration(latest, entry),
              queueOutbox: latest.queueOutbox.filter((item) => item.turnId !== entry.turnId),
              queueError: `Outbox delivery abandoned after ${attempts} attempts: ${detail}`.slice(0, 300),
            };
            if (latest.activeHopChain?.activeTurns?.[entry.turnId]) {
              const activeTurns = { ...latest.activeHopChain.activeTurns };
              delete activeTurns[entry.turnId];
              patch.activeHopChain = {
                ...latest.activeHopChain, activeTurns,
                ...(!Object.keys(activeTurns).length ? { stopped: true, phase: 'done' } : {}),
              };
            }
            return { patch: queuePatch(latest, patch), result: true };
          });
          if (removed) {
            console.error('[session.queue] Abandoning poisoned outbox item after repeated failures.', sessionId, entry.turnId, attempts, detail);
            await broadcast(abandoned);
            await cleanupOutboxes(sessionId, { completedOutboxIds: [entry.outboxId] });
          }
          continue;
        }
        const backoffMs = attempts <= 1
          ? 0
          : Math.min(outboxRetryMaxMs, outboxRetryBaseMs * (2 ** (attempts - 2)));
        const nextLease = new Date(backoffMs > 0 ? Date.now() + backoffMs : 0).toISOString();
        const { session: failed, result: changed } = await store.mutateSession(sessionId, (latest) => {
          if (!latest.queueOutbox?.some((item) => item.turnId === entry.turnId && item.leaseOwner === owner)) return { abort: true };
          return {
            patch: queuePatch(latest, {
              queueOutbox: latest.queueOutbox.map((item) => item.turnId === entry.turnId && item.leaseOwner === owner
                ? { ...item, leaseExpiresAt: nextLease } : item),
              queueError: String(error.message).slice(0, 300),
            }),
            result: true,
          };
        });
        if (changed) await broadcast(failed);
        throw error;
      }
    }
  }

  async function cleanupOutboxes(sessionId, { completedOutboxIds = [], includeBlobs = false, now = Date.now() } = {}) {
    const before = now - ORPHAN_GRACE_MS;
    for (const record of await store.listQueueOutboxes(sessionId)) {
      // Only a known terminal record may bypass protection of the write-before-CAS window.
      if (!completedOutboxIds.includes(record.outboxId) && !(Date.parse(record.createdAt) < before)) continue;
      const latest = await store.getSession(sessionId);
      if (latest?.queueDispatch?.outboxId === record.outboxId
        || latest?.queueDispatch?.inputOutboxId === record.outboxId
        || Object.values(latest?.queueActiveTurns || {}).some((turn) => turn.nativeWakeOutboxId === record.outboxId)
        || Object.entries(latest?.superMasterActiveTurns || {}).some(([id, wake]) =>
          isBackgroundWake(id) && (wake.nativeWakeOutboxId || nativeWakeOutboxId(id, wake.runnerEpoch)) === record.outboxId)
        || latest?.queueOutbox?.some((ref) => ref.outboxId === record.outboxId)) continue;
      await store.deleteQueueOutbox(sessionId, record.outboxId);
    }
    // Normal deletes remove their exact payloadBlobKey via deleteQueueOutbox.
    // Orphan blobs from failed Table inserts are reclaimed by the durable global sweep.
    if (includeBlobs) {
      await store.cleanupQueueOutboxBlobs(sessionId, before);
    }
  }

  async function denyPending(sessionId, hostId, turnId, memberId) {
    const { session, result } = await store.mutateSession(sessionId, (latest) => {
      const outbox = latest.queueOutbox || [];
      const ref = outbox.find((item) => item.turnId === turnId && item.hostId === hostId);
      if (ref?.deniedAt || (!ref && latest.queueActiveTurns?.[turnId]?.hostId !== hostId)) return { abort: true };
      const denied = {
        // A completed handoff may have no payload reference left; cancellation still needs durable recovery.
        ...(ref || { outboxId: `cancel_${turnId}`, hostId, turnId, memberId }),
        deniedAt: new Date().toISOString(),
      };
      return { patch: queuePatch(latest, {
        queueOutbox: ref ? outbox.map((item) => item === ref ? denied : item) : [...outbox, denied],
        queueError: 'Queued message author is no longer authorized or host is not permitted.',
      }), result: true };
    });
    if (result) await broadcast(session);
  }

  async function drain(sessionId, { steerItemId = '', member = null, now = Date.now() } = {}) {
    await cleanupOutboxes(sessionId);
    await flushOutbox(sessionId);
    const owner = crypto.randomUUID();
    const { session, result: claim } = await store.mutateSession(sessionId, async (latest) => {
      if (isClosedQueuePhase(latest)) return { abort: true };
      const steerSuperMaster = steerItemId && isInteractiveSuperMasterSession(latest);
      const steerProjectLead = steerItemId && isInteractiveProjectLead(latest);
      const steerCoordinator = steerSuperMaster || steerProjectLead;
      const defer = (decision) => ({ abort: true, result: steerCoordinator ? { steerDeclined: decision } : null });
      const project = isProjectCoordinator(latest) ? await activeProjectForLead(store, latest) : null;
      if (isProjectCoordinator(latest) && !project) {
        return defer(declineSteer('project_unavailable', '此项目会话已切换，消息仍保留在原队列。'));
      }
      const previous = latest.queueDispatch;
      if (previous && (Date.parse(previous.leaseExpiresAt) > now || (steerCoordinator && previous.itemId !== steerItemId))) {
        return defer(steerTransitionBusy());
      }
      const rebuildInput = previous?.inputOutboxId && usesRunnerLedger(latest);
      // A new manual Steer reserves the queue item, then takes the normal runner lease in submit.
      if ((rebuildInput || (project && (!steerProjectLead || previous))) && latest.superMasterLease?.expiresAt > now) {
        return defer(steerTransitionBusy());
      }
      if (steerCoordinator && latest.queuePaused) {
        return defer(declineSteer('queue_paused', '队列已暂停；请先处理被中断的轮次。'));
      }
      if (previous && steerItemId && previous.itemId !== steerItemId) throw new QueueError(409, 'Another queued message is being dispatched.');
      const replay = latest.queuedTurns?.[0]?.nativeReplayMessageId;
      if (steerItemId && (replay || hasPendingNativeWakeReplay(latest))) {
        if (steerCoordinator) return defer(declineSteer('recovering_turn', '正在恢复上一轮，消息已保留在原队列位置。'));
        throw new QueueError(409, '正在恢复刚才的消息，请稍后插队。');
      }
      if (!replay && liveEditLock(latest, now)) {
        return defer(declineSteer('queue_editing', '队列正在编辑，消息已保留在原队列位置。'));
      }
      if (!previous && !steerItemId && latest.queuePaused) return { abort: true };
      if (!previous && latest.queueOutbox?.length) return defer(steerTransitionBusy());
      const savedInput = previous?.inputOutboxId && await store.getQueueOutbox(sessionId, previous.inputOutboxId);
      if (previous?.inputOutboxId && !savedInput?.body) {
        throw new QueueError(503, 'Saved queue input is unavailable; its reservation is retained for recovery.');
      }
      const item = savedInput
        ? { ...savedInput.body, id: previous.itemId }
        : (latest.queuedTurns || []).find((q) => q.id === (previous?.itemId || steerItemId))
        || (!steerItemId && !previous ? (latest.queuedTurns || [])[0] : null);
      if (!item) {
        if (steerCoordinator) return { abort: true };
        if (steerItemId) throw new QueueError(404, 'Queued message already consumed or removed.');
        return { abort: true };
      }
      if (!previous && item.awaitingSettleConfirm) {
        return defer(declineSteer('recovering_turn', '正在确认上一轮已结束，消息已保留在原队列位置。'));
      }
      if (!previous && !steerItemId && item.notBeforeAt) {
        const notBeforeMs = Date.parse(item.notBeforeAt);
        if (Number.isFinite(notBeforeMs) && notBeforeMs > now) return { abort: true };
      }
      let wakeYield = null;
      if (!previous && !steerItemId && hasActiveTurns(latest)) {
        wakeYield = await pendingWakeYieldPatch(store, latest);
        if (!wakeYield) return { abort: true };
      }
      if (steerItemId && !await resolveMember(member?.memberId, latest)) {
        throw new QueueError(403, 'Steering member is no longer authorized or host is not permitted.');
      }
      let coordinatorSteerParentTurnId = previous?.coordinatorSteerParentTurnId || previous?.superMasterSteerParentTurnId;
      if (!previous && steerCoordinator) {
        if (latest.memberId !== member.memberId) throw new QueueError(403, 'Only the session owner may steer this queue.');
        const author = item.createdBy === member.memberId ? member : await resolveMember(item.createdBy, latest);
        if (!author) throw new QueueError(403, 'Queued message author is no longer authorized or host is not permitted.');
        const { localEditPolicy } = steerProjectLead ? resolveProjectLeadTurnEditPolicy(project, latest, author, item)
          : await require('./superMasterVerificationHandlers').loadSuperMasterPolicy(store, author, {
            orchestrateOnly: item.superMasterOrchestrateOnly === true,
          });
        const decision = coordinatorSteerEligibility(latest, item, localEditPolicy);
        if (!decision.allowed) return defer(decision);
        if (steerSuperMaster) {
          const parent = latest.superMasterActiveTurns?.[decision.parentTurnId];
          const active = latest.queueActiveTurns[decision.parentTurnId];
          const host = await store.getHost(latest.hostId);
          if (parent?.hostId !== latest.hostId || parent.steerParentTurnId
            || !(active.superMasterNativeAutopilot || isBackgroundWake(decision.parentTurnId))
            || host?.adapterType !== 'copilot-cli' || host.controlPlane?.sdkAvailable === false) {
            return defer(declineSteer('native_steer_unavailable', '当前宿主或轮次不支持即时插队，消息已保留在原队列位置。'));
          }
        }
        coordinatorSteerParentTurnId = decision.parentTurnId;
      }
      const reservation = {
        itemId: item.id, turnId: previous?.turnId || `t_${item.id}`,
        // A recovering runner shares the input, never the old owner's immutable host-specific envelope.
        outboxId: previous?.outboxId && !rebuildInput
          ? previous.outboxId : `ob_${crypto.randomUUID()}`,
        ...(previous?.inputOutboxId ? { inputOutboxId: previous.inputOutboxId } : {}),
        createdAt: previous?.createdAt || item.createdAt || new Date(now).toISOString(),
        memberId: item.createdBy || previous?.memberId,
        ...(Number.isInteger(Number(item.autoRetryCount)) && Number(item.autoRetryCount) > 0
          ? { autoRetryCount: Number(item.autoRetryCount) }
          : (Number.isInteger(Number(previous?.autoRetryCount)) && Number(previous.autoRetryCount) > 0
            ? { autoRetryCount: Number(previous.autoRetryCount) } : {})),
        ...(item.sourceTurnId || previous?.sourceTurnId
          ? { sourceTurnId: sanitizeId(item.sourceTurnId || previous.sourceTurnId) } : {}),
        ...(previous?.steeredBy || steerItemId ? { steeredBy: previous?.steeredBy || member.memberId } : {}),
        ...(coordinatorSteerParentTurnId ? { coordinatorSteerParentTurnId } : {}),
        deliveryMode: previous?.deliveryMode || (steerItemId ? 'steer' : 'normal'),
        leaseOwner: owner, leaseExpiresAt: new Date(now + PREPARATION_TTL_MS).toISOString(),
      };
      return { patch: { ...wakeYield, queueDispatch: reservation },
        result: { reservation, item, recoveredInput: Boolean(previous?.inputOutboxId) } };
    });
    if (session?.deferredBackgroundWake) {
      try {
        await reconcileDeferredBackgroundWake(store, session);
      } catch (error) {
        console.error('[session.queue] Background yield will be reconciled on the next drain.', sessionId, error.message);
      }
    }
    if (!claim) return null;
    if (claim.steerDeclined) return steerDeclinedResponse(claim.steerDeclined);
    return finishPreparation(sessionId, session, claim, owner);
  }

  async function submitImmediate(sessionId, member, body, { superMasterLeaseToken = '', superMasterOrchestrateOnly } = {}) {
    const owner = crypto.randomUUID();
    const turnId = `t_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const inputOutboxId = `input_${crypto.randomUUID()}`;
    const createdAt = new Date().toISOString();
    const input = { ...body, superMasterOrchestrateOnly };
    await store.putQueueOutbox(sessionId, inputOutboxId, { createdAt, memberId: member.memberId, body: input });
    const reservation = {
      itemId: turnId, turnId, outboxId: `ob_${crypto.randomUUID()}`, inputOutboxId,
      createdAt, memberId: member.memberId, deliveryMode: body.deliveryMode === 'steer' ? 'steer' : 'normal',
      ...(superMasterLeaseToken ? { superMasterLeaseToken } : {}),
      leaseOwner: owner, leaseExpiresAt: new Date(Date.now() + PREPARATION_TTL_MS).toISOString(),
    };
    const clientItemId = body.clientItemId || turnId;
    const { session, result } = await store.mutateSession(sessionId, (latest) => {
      const projectLead = isInteractiveProjectLead(latest);
      const interactive = isInteractiveSuperMasterSession(latest) || projectLead;
      if (body.deliveryMode !== 'steer' && interactive
        && (hasActiveBackgroundWake(latest) || (projectLead && latest.superMasterLease?.expiresAt > Date.now())
          || latest.queueReceipts?.some((receipt) =>
          receipt.memberId === member.memberId && receipt.clientItemId === clientItemId))) {
        return { abort: true, result: 'queue' };
      }
      return latest.queueDispatch || Date.now() - Date.parse(createdAt) >= ORPHAN_GRACE_MS
        || isClosedQueuePhase(latest)
        || (interactive
          && ((latest.queuedTurns || []).some((item) => item.nativeReplayMessageId) || hasPendingNativeWakeReplay(latest)))
        ? { abort: true } : { patch: { queueDispatch: reservation,
          ...(interactive ? { lastHumanActivityAt: createdAt } : {}) }, result: true };
    });
    if (result === 'queue') {
      await store.deleteQueueOutbox(sessionId, inputOutboxId);
      const snapshot = await mutate(sessionId, member, 'POST', '', {
        ...body, clientItemId,
        replyTo: body.replyToMessageId ? { ...body.replyTo, messageId: body.replyToMessageId } : null,
      });
      return { status: 202, headers: { 'Cache-Control': 'no-store' }, jsonBody: { ...snapshot, queued: true } };
    }
    if (!result) {
      await store.deleteQueueOutbox(sessionId, inputOutboxId);
      if (session?.archivedAt || session?.rolloverTargetId) {
        throw new QueueError(409, '此阶段已归档或正在交接，请打开当前 Super Master 后重试。', 'SUPER_MASTER_ARCHIVED');
      }
      throw new QueueError(409, 'A queued message is being dispatched; retry shortly.');
    }
    return finishPreparation(sessionId, session, { reservation, item: { ...input, id: turnId } }, owner);
  }

  function acceptedInput(turnId, message) {
    return { status: 202, headers: { 'Cache-Control': 'no-store' }, jsonBody: {
      turnId, message, realtimeDispatched: false,
    } };
  }

  async function finishPreparation(sessionId, session, claim, owner, prepared = null) {
    let savedInput = prepared?.response?.jsonBody?.message;
    let accepted = false;
    try {
      const initiator = await resolveMember(claim.reservation.memberId, session);
      if (!initiator) throw new QueueError(403, 'Queued message author is no longer authorized or host is not permitted.');
      prepared ||= await store.getQueueOutbox(sessionId, claim.reservation.outboxId);
      if (!prepared) {
        const envelopes = [];
        let completedDuringSubmit = false;
        const response = await submit(store, session, initiator, {
          ...claim.item, replyToMessageId: claim.item.replyTo?.messageId || claim.item.replyToMessageId || '',
          deliveryMode: claim.reservation.deliveryMode,
        }, {
          turnId: claim.reservation.turnId,
          preparationOwner: owner,
          superMasterLeaseToken: claim.reservation.superMasterLeaseToken,
          coordinatorSteerParentTurnId: claim.reservation.coordinatorSteerParentTurnId || claim.reservation.superMasterSteerParentTurnId,
          superMasterOrchestrateOnly: claim.item.superMasterOrchestrateOnly === true,
          messageCreatedAt: claim.reservation.createdAt,
          ...(!claim.reservation.inputOutboxId && claim.item.nativeReplayMessageId
            ? { nativeReplayMessageId: claim.item.nativeReplayMessageId } : {}),
          ...(claim.item.createdAt && !claim.reservation.inputOutboxId ? { queuedAt: claim.item.createdAt } : {}),
          ...(usesRunnerLedger(session) ? {
            onInputSaved: (message) => { savedInput = message; },
            afterPreparation: async (response) => {
              const packet = await store.putQueueOutbox(sessionId, claim.reservation.outboxId, {
                createdAt: new Date().toISOString(), memberId: claim.reservation.memberId, envelopes, response,
              });
              const result = await finishPreparation(sessionId, session, claim, owner, packet);
              completedDuringSubmit = true;
              accepted = result.status === 202;
              return result;
            },
          } : {}),
          dispatch: async (_store, hostId, envelope) => {
            const bindingSession = (session.kind !== 'room' && (hostId !== session.hostId
              || ((session.isSuperMaster || isProjectCoordinator(session)) && envelope.payload.runnerEpoch !== runnerEpoch(session))))
              ? ((await store.getSession(sessionId)) || session)
              : session;
            const bound = await bindWorkOrderTurn(store, bindingSession, hostId, envelope);
            if (!bound) throw new QueueError(403, 'Queued work-order binding is no longer valid.');
            envelopes.push({ hostId, turnId: envelope.turnId, envelope: {
              ...bound.envelope,
              payload: { ...bound.envelope.payload, queueBinding: queueRoutingBinding(bindingSession, envelope) },
            } });
            return { sent: false, reason: 'prepared_outbox' };
          },
        });
        if (completedDuringSubmit) return response;
        if (claim.reservation.steeredBy && usesRunnerLedger(session)
          && (response.jsonBody.steerDeclinedReason || response.jsonBody.code === 'SUPER_MASTER_TRANSITION_BUSY')) {
          const { session: released, result } = await store.mutateSession(sessionId, (latest) =>
            latest.queueDispatch?.leaseOwner === owner ? {
              patch: queuePatch(latest, { queueDispatch: null }), result: true,
            } : { abort: true });
          if (result) await broadcast(released);
          return response.jsonBody.steerDeclinedReason ? response : steerDeclinedResponse(steerTransitionBusy());
        }
        if (claim.recoveredInput && usesRunnerLedger(session) && response.status === 409) {
          throw new QueueError(409, response.jsonBody.error);
        }
        if (claim.reservation.inputOutboxId && (response.status >= 400 || !envelopes.length)) {
          const { session: released, result } = await store.mutateSession(sessionId, (latest) =>
            latest.queueDispatch?.leaseOwner === owner ? {
              patch: queuePatch(latest, { queueDispatch: null }), result: true,
            } : { abort: true });
          if (result) {
            await cleanupOutboxes(sessionId, { completedOutboxIds: [claim.reservation.inputOutboxId] });
            await broadcast(released);
            await drain(sessionId);
          }
          return response;
        }
        if (response.status >= 400) throw new QueueError(response.status, response.jsonBody.error);
        if (!envelopes.length) throw new QueueError(409, 'No host dispatch was prepared; targets may be unavailable. Queued message retained for retry.');
        prepared = await store.putQueueOutbox(sessionId, claim.reservation.outboxId, {
          createdAt: new Date().toISOString(), memberId: claim.reservation.memberId, envelopes, response,
        });
      }
      const { envelopes, response } = prepared;
      savedInput = response?.jsonBody?.message;
      const { session: committed, result: committedByUs } = await store.mutateSession(sessionId, async (latest) => {
        if (latest.queueDispatch?.leaseOwner !== owner || latest.queueDispatch.outboxId !== claim.reservation.outboxId) {
          return { abort: true };
        }
        const projectLead = isProjectCoordinator(latest);
        if (projectLead && (Date.parse(latest.queueDispatch.leaseExpiresAt) <= Date.now() || !await activeProjectForLead(store, latest))) {
          return { abort: true };
        }
        if ((latest.isSuperMaster && claim.reservation.inputOutboxId) || projectLead) {
          const [entry] = envelopes;
          const active = latest.superMasterActiveTurns?.[claim.reservation.turnId];
          if (envelopes.length !== 1 || entry.turnId !== claim.reservation.turnId || entry.hostId !== latest.hostId
            || active?.hostId !== entry.hostId || active.runnerEpoch !== runnerEpoch(latest)
            || entry.envelope.payload.runnerEpoch !== active.runnerEpoch
            || entry.envelope.payload.sourceMessageId !== active.sourceMessageId) return { abort: true };
        }
        const active = { ...(latest.queueActiveTurns || {}) };
        const steerParentId = claim.reservation.coordinatorSteerParentTurnId || claim.reservation.superMasterSteerParentTurnId;
        const parents = steerParentId ? [steerParentId]
          : Object.keys(active).filter((id) => !active[id].parentTurnIds?.length);
        const nowIso = new Date().toISOString();
        for (const entry of envelopes) active[entry.turnId] = {
          hostId: entry.hostId,
          createdAt: active[entry.turnId]?.createdAt || nowIso,
          ...(entry.envelope.payload?.turnProfile === 'super_master_interactive' ? { interactivePressure: true } : {}),
          ...(entry.envelope.payload?.turnProfile === 'super_master_interactive' || projectLead
            ? { pageContextFree: !sanitizePageContext(claim.item.pageContext) } : {}),
          ...(usesRunnerLedger(latest) && entry.envelope.payload.localEditPolicy ? { localEditPolicy: entry.envelope.payload.localEditPolicy } : {}),
          ...(entry.envelope.payload?.superMasterNativeAutopilot ? { superMasterNativeAutopilot: true } : {}),
          ...(entry.envelope.payload?.restartReplayEligible === true ? { restartReplayEligible: true } : {}),
          ...(claim.reservation.memberId ? { memberId: String(claim.reservation.memberId).slice(0, 80) } : {}),
          ...(Number.isInteger(Number(claim.reservation.autoRetryCount)) && Number(claim.reservation.autoRetryCount) > 0
            ? { autoRetryCount: Number(claim.reservation.autoRetryCount) } : {}),
          ...(claim.reservation.sourceTurnId ? { sourceTurnId: sanitizeId(claim.reservation.sourceTurnId) } : {}),
          ...(claim.item.recoverOfTurnId ? { recoverOfTurnId: claim.item.recoverOfTurnId } : {}),
          ...(!claim.reservation.inputOutboxId && claim.item.nativeContextRetries
            ? { nativeContextRetries: claim.item.nativeContextRetries } : {}),
          ...(!claim.reservation.inputOutboxId && claim.item.nativeReplayMessageId
            ? { nativeReplayMessageId: claim.item.nativeReplayMessageId } : {}),
          ...(claim.reservation.steeredBy ? { steeredBy: claim.reservation.steeredBy } : {}),
          ...(claim.reservation.deliveryMode === 'steer' ? { parentTurnIds: parents } : {}),
        };
        const handoverPhase = envelopes[0]?.envelope.payload?.handoverPhase;
        const handover = deliveryPatch(latest, claim.reservation.turnId, handoverPhase);
        if (handover === null) return { abort: true };
        return {
          patch: { ...queuePatch(latest, {
            queuedTurns: (latest.queuedTurns || []).filter((item) => item.id !== claim.item.id),
            queueDispatch: null,
            queueEditLock: !claim.reservation.inputOutboxId && claim.item.nativeReplayMessageId ? liveEditLock(latest) : null,
            queueError: '',
            queueActiveTurns: active,
            queueOutbox: [...(latest.queueOutbox || []), ...envelopes.map(({ hostId, turnId, envelope }) => ({
              outboxId: claim.reservation.outboxId, turnId, hostId, itemId: claim.item.id,
              memberId: claim.reservation.memberId,
              ...(projectLead ? { runnerEpoch: envelope.payload.runnerEpoch, sourceMessageId: envelope.payload.sourceMessageId } : {}),
              ...(claim.reservation.steeredBy ? { steeredBy: claim.reservation.steeredBy } : {}),
              createdAt: prepared.createdAt, attempts: 0,
            }))],
          }), ...handover },
          result: true,
        };
      });
      if (!committedByUs) throw new QueueError(409, 'Preparation was cancelled or replaced; command was not dispatched.');
      accepted = true;
      if (claim.reservation.inputOutboxId) {
        await cleanupOutboxes(sessionId, { completedOutboxIds: [claim.reservation.inputOutboxId] });
      }
      await broadcast(committed);
      const deliveries = await flushOutbox(sessionId);
      const sent = new Set(deliveries.filter((d) => d.sent).map((d) => d.turnId));
      const dispatch = deliveries.find((d) => d.turnId === claim.reservation.turnId);
      const turns = response.jsonBody.turns?.map((turn) => ({ ...turn, realtimeDispatched: sent.has(turn.turnId) }));
      return {
        ...response,
        ...(usesRunnerLedger(session) ? { dispatch } : {}),
        jsonBody: {
          ...response.jsonBody,
          realtimeDispatched: turns ? turns.some((turn) => turn.realtimeDispatched) : sent.has(claim.reservation.turnId),
          ...(turns ? { turns } : {}),
        },
      };
    } catch (error) {
      const { turnId, inputOutboxId } = claim.reservation;
      const immediate = usesRunnerLedger(session) && inputOutboxId;
      const inputConflict = immediate && error instanceof QueueError && error.status === 409;
      const denied = error instanceof QueueError && error.status === 403;
      // The insert may commit before updating session counters fails. Read its exact row, not the transcript.
      const message = immediate && !denied ? savedInput || await store.getInsertedMessage(sessionId, `m_${turnId}`) : null;
      const saved = message?.role === 'user' && message.turnId === turnId && message.messageId === `m_${turnId}`;
      // Once the durable handoff commits, notification and transport errors cannot undo acceptance.
      if (accepted && saved) {
        console.error('[session.queue] Post-commit delivery failed; input already accepted.', sessionId, turnId, error.message);
        return acceptedInput(turnId, message);
      }
      // Heartbeat recovery cannot revoke a previously accepted input on transient runner contention.
      const release = denied || (immediate && !saved && !claim.recoveredInput);
      const { session: failed, result: changed } = await store.mutateSession(sessionId, (latest) => {
        if (latest.queueDispatch?.leaseOwner !== owner) return { abort: true };
        return {
          patch: queuePatch(latest, {
            queueDispatch: release ? null : { ...latest.queueDispatch, leaseExpiresAt: new Date(0).toISOString() },
            ...(release ? {
              queuedTurns: (latest.queuedTurns || []).filter((item) => item.id !== claim.item.id),
              ...(latest.activeHopChain?.rootTurnId === claim.reservation.turnId
                ? { activeHopChain: { ...latest.activeHopChain, stopped: true, phase: 'done', activeTurns: {} } } : {}),
            } : {}),
            queueError: saved ? '' : String(error.message).slice(0, 300),
          }),
          result: true,
        };
      });
      if (changed) {
        await broadcast(failed);
        if (release) {
          await cleanupOutboxes(sessionId, {
            completedOutboxIds: [claim.reservation.outboxId, claim.reservation.inputOutboxId],
          });
        }
      }
      // A 409 restores the client's draft. A retained or already claimed input must not be resubmitted.
      if (saved && ((failed?.queueDispatch?.turnId === turnId && failed.queueDispatch.inputOutboxId === inputOutboxId)
        || failed?.queueActiveTurns?.[turnId] || failed?.superMasterCompletedTurns?.[turnId]?.sourceMessageId === message.messageId)) {
        if (!inputConflict) console.error('[session.queue] Saved input retained after preparation failed.', sessionId, turnId, error.message);
        return acceptedInput(turnId, message);
      }
      throw error;
    }
  }

  async function recoverNativeContext(session, turnId, hostId) {
    const sessionId = session.sessionId;
    const epoch = runnerEpoch(session);
    const { session: updated, result } = await store.mutateSession(sessionId, async (latest) => {
      const active = latest.superMasterActiveTurns?.[turnId];
      const queuedActive = latest.queueActiveTurns?.[turnId];
      const projectLead = isInteractiveProjectLead(latest);
      if (!(isInteractiveSuperMasterSession(latest) || projectLead) || latest.hostId !== hostId
        || !session.superMasterLease || latest.superMasterLease?.token !== session.superMasterLease.token
        || latest.superMasterLease.expiresAt <= Date.now() || runnerEpoch(latest) !== epoch
        || active?.hostId !== hostId || active.runnerEpoch !== epoch || !active.sourceMessageId
        || queuedActive?.hostId !== hostId || queuedActive.cancelRequestedAt
        || (queuedActive.nativeContextRetries || 0) >= NATIVE_CONTEXT_RETRY_LIMIT
        || latest.queuePaused) return { abort: true };
      const source = await store.getMessage(sessionId, active.sourceMessageId);
      const visible = isNativeReplaySource(source);
      if (projectLead && (!visible || !await activeProjectForLead(store, latest))) return { abort: true };
      if (visible ? queuedActive.pageContextFree !== true
        : !queuedActive.nativeWakeOutboxId || shouldDeferNativeBackgroundCheckpoint(latest)) return { abort: true };
      const wake = !visible && (await store.getQueueOutbox(sessionId, queuedActive.nativeWakeOutboxId))?.nativeWake;
      if (!visible && (!wake || wake.turnId !== turnId || wake.hostId !== hostId || wake.sessionId !== sessionId
        || wake.runnerEpoch !== epoch || wake.sourceMessageId !== source?.messageId || !wake.prompt)) return { abort: true };
      const member = await resolveMember(queuedActive.memberId || latest.memberId, latest);
      if (!member || member.memberId !== latest.memberId) return { abort: true };
      const checkpoint = await prepareNativeCheckpoint(latest, member, turnId);
      if (!checkpoint) return { abort: true };
      const { transition, pending } = checkpoint;

      const smActive = { ...latest.superMasterActiveTurns };
      const queueActive = { ...latest.queueActiveTurns };
      delete smActive[turnId];
      delete queueActive[turnId];
      const outbox = latest.queueOutbox || [];
      const completedOutbox = outbox.find((entry) => entry.turnId === turnId && entry.hostId === hostId);
      const nowIso = new Date().toISOString();
      const replayTurnId = wake ? `t_native_wake_${crypto.randomUUID()}` : '';
      const nextOutbox = outbox.filter((entry) => entry !== completedOutbox);
      let prepared;
      if (wake) {
        const envelope = await prepareNativeWakeReplay({ ...latest, ...transition }, member, source, wake, replayTurnId);
        if (!envelope) return { abort: true };
        const outboxId = `ob_${crypto.randomUUID()}`;
        prepared = { outboxId, createdAt: nowIso, memberId: member.memberId, envelopes: [{ hostId, turnId: replayTurnId, envelope }] };
        nextOutbox.push({ outboxId, createdAt: nowIso, memberId: member.memberId, hostId, turnId: replayTurnId, attempts: 0 });
        smActive[replayTurnId] = {
          hostId, sourceMessageId: active.sourceMessageId, runnerEpoch: runnerEpoch(transition),
          startedAt: nowIso, followupWakeTurnId: turnId,
        };
        const replay = nativeWakeRegistration({ ...latest, ...transition, superMasterActiveTurns: smActive }, replayTurnId);
        if (!replay) return { abort: true };
        queueActive[replayTurnId] = replay;
      }
      const retryItem = visible && buildRecoveredQueueItem(source, {
        id: `q_native_${crypto.randomUUID()}`, sessionId, createdBy: member.memberId,
        nowIso,
        extra: {
          nativeContextRetries: (queuedActive.nativeContextRetries || 0) + 1,
          nativeReplayMessageId: source.messageId,
          sourceTurnId: source.turnId,
          ...(queuedActive.autoRetryCount ? { autoRetryCount: queuedActive.autoRetryCount } : {}),
          ...(active.reasoning?.isOneTurnOverride ? { reasoningEffort: active.reasoning.selectedMode } : {}),
        },
      });
      // Retire the rejection and reserve the replay in the same CAS as the epoch rotation.
      try {
        const patch = queuePatch(latest, {
          ...transition,
          superMasterActiveTurns: smActive,
          queueActiveTurns: queueActive,
          queueOutbox: nextOutbox,
          superMasterCompletedTurns: Object.fromEntries([...Object.entries(latest.superMasterCompletedTurns || {}),
            [turnId, { hostId, sourceMessageId: active.sourceMessageId, epoch: latest.superMasterHostEpoch || 0,
              runnerEpoch: epoch, nativeContextReplayed: true,
              ...(replayTurnId ? { nativeWakeReplayTurnId: replayTurnId, nativeWakeReplayedAt: nowIso } : {}) }],
          ].slice(-50)),
          ...(retryItem ? { queuedTurns: [retryItem, ...(latest.queuedTurns || [])] } : {}),
          queuePaused: null,
          queueError: '',
        });
        if (prepared) await store.putQueueOutbox(sessionId, prepared.outboxId, prepared);
        return {
          patch,
          result: { pending, completedOutboxId: queuedActive.nativeWakeOutboxId || completedOutbox?.outboxId },
        };
      } catch (error) {
        if (!(error instanceof QueueError) || error.status !== 413) throw error;
        console.warn('[session.queue] Native context replay exceeds queue storage budget.', sessionId, turnId);
        return { abort: true };
      }
    });
    if (!result) return null;
    await retireCheckpointWakes(store, hostId, result.pending);
    return { session: updated, completedOutboxId: result.completedOutboxId };
  }

  async function continueNativeContextReplay(sessionId, completedOutboxId) {
    try {
      if (completedOutboxId) await cleanupOutboxes(sessionId, { completedOutboxIds: [completedOutboxId] });
      await broadcast(await store.getSession(sessionId));
    } catch (error) {
      console.warn('[session.queue] Native context replay queue notification or cleanup failed.', sessionId, error.message);
    }
    await drain(sessionId);
  }

  async function buildFailureRecoveryPlan(latest, {
    safeTurnId,
    receipt,
    activeTurn = null,
    messages = [],
    now = Date.now(),
    retryItemId = '',
    basePatch = null,
    requireSettleConfirm = false,
  }) {
    const restartReplay = isRestartReplayReceipt(receipt);
    if (!safeTurnId || (!restartReplay && (receipt?.role !== 'system' || receipt.status !== 'failed'))) return null;
    if (isClosedQueuePhase(latest)) return null;
    if (!isInteractiveHumanSession(latest)) return null;
    const projectLead = isInteractiveProjectLead(latest);
    if (isProjectCoordinator(latest) && (!projectLead || !await activeProjectForLead(store, latest))) return null;
    const handled = Array.isArray(latest.queueRecoveryHandled) ? latest.queueRecoveryHandled : [];
    if (handled.includes(safeTurnId)) return null;

    const effectiveActiveTurn = latest.queueActiveTurns?.[safeTurnId] || activeTurn || null;
    // Background wakes use durable patrol recovery and must never pause or hijack the user FIFO queue.
    if (isBackgroundWake(safeTurnId) || effectiveActiveTurn?.followupWakeTurnId || latest.superMasterCompletedTurns?.[safeTurnId]?.followupWakeTurnId) return null;

    const sourceTurnId = sanitizeId(effectiveActiveTurn?.sourceTurnId) || safeTurnId;
    const sourceMessageId = effectiveActiveTurn?.nativeReplayMessageId;
    const originalUserMsg = (sourceMessageId && await store.getMessage(latest.sessionId, sourceMessageId))
      || findOriginalUserMessage(messages, sourceTurnId, safeTurnId);
    const nowIso = new Date(now).toISOString();
    const isPreStartZero = receipt.failurePhase === 'pre_start' && receipt.zeroSideEffect === true;
    const requireNewPage = needsFreshPageContext(latest, receipt, effectiveActiveTurn);
    const prevAutoRetryCount = Math.max(0, Number(effectiveActiveTurn?.autoRetryCount || 0));
    if (restartReplay && (latest.kind === 'room' || latest.isSuperMaster || (latest.sessionRole && !projectLead)
      || latest.archivedAt || latest.rolloverTargetId || latest.queuePaused
      || effectiveActiveTurn?.restartReplayEligible !== true || effectiveActiveTurn.cancelRequestedAt
      || effectiveActiveTurn.parentTurnIds?.length || prevAutoRetryCount > 0
      || !originalUserMsg || originalUserMsg.turnId !== safeTurnId || !originalUserMsg.content
      || originalUserMsg.attachments?.length || originalUserMsg.replyToMessageId
      || (latest.queuedTurns || []).length >= MAX_QUEUE_ITEMS)) return null;
    // A second failure still gets its own recoverable receipt, not ownership
    // of another turn's explicit pause or permission to clear that pause.
    const siblingPaused = (isInteractiveSuperMasterSession(latest) || projectLead) && latest.queuePaused
      && latest.queuePaused.interruptedTurnId !== safeTurnId;

    if (!siblingPaused && (isPreStartZero || restartReplay) && !requireNewPage
      && prevAutoRetryCount < preStartMaxAutoRetries && originalUserMsg) {
      const queue = [...(latest.queuedTurns || [])];
      if (queue.some((item) => item.retryOfTurnId === safeTurnId)) return null;
      const nextRetry = prevAutoRetryCount + 1;
      const delays = Array.isArray(preStartRetryDelaysMs) && preStartRetryDelaysMs.length > 0
        ? preStartRetryDelaysMs : PRE_START_RETRY_DELAYS_MS;
      const delayMs = Math.max(0, Number(delays[prevAutoRetryCount] ?? delays[delays.length - 1] ?? 15000));
      const notBeforeAt = new Date(now + delayMs).toISOString();
      const itemId = retryItemId || `q_retry_${crypto.randomBytes(10).toString('hex')}`;
      const retryItem = buildRecoveredQueueItem(originalUserMsg, {
        id: itemId,
        sessionId: latest.sessionId,
        createdBy: effectiveActiveTurn?.memberId || originalUserMsg.senderId || latest.memberId || '',
        nowIso,
        clientItemId: `retry_${safeTurnId}`,
        extra: {
          autoRetryCount: nextRetry,
          sourceTurnId,
          retryOfTurnId: safeTurnId,
          notBeforeAt,
          ...(requireSettleConfirm ? { awaitingSettleConfirm: true } : {}),
          ...(effectiveActiveTurn?.nativeContextRetries ? { nativeContextRetries: effectiveActiveTurn.nativeContextRetries } : {}),
          ...(sourceMessageId ? { nativeReplayMessageId: sourceMessageId } : {}),
        },
      });
      const recoveryMeta = {
        interruptedTurnId: safeTurnId,
        sourceTurnId,
        sourceMessageId: originalUserMsg.messageId || '',
        reason: restartReplay ? 'worker_restart_auto_retry' : 'pre_start_auto_retry',
        ...(restartReplay ? {} : { failurePhase: 'pre_start' }),
        zeroSideEffect: true,
        autoRetryCount: nextRetry,
        canResume: true,
        paused: false,
        notBeforeAt,
      };
      queue.unshift(retryItem);
      const retryPatch = {
        queuedTurns: queue,
        queueCollapsed: false,
        queuePaused: null,
        queueRecoveryHandled: [...handled, safeTurnId].slice(-30),
      };
      const prevQueuedLen = JSON.stringify(latest.queuedTurns || []).length;
      const nextQueuedLen = JSON.stringify(queue).length;
      const prevSessionLen = JSON.stringify(latest).length;
      const nextSessionLen = JSON.stringify({
        ...latest,
        ...(basePatch || {}),
        ...retryPatch,
        queueVersion: Number(latest.queueVersion || 0) + 1,
      }).length;
      const fitsBudget = (nextQueuedLen <= prevQueuedLen || nextQueuedLen <= MAX_QUEUE_CHARS)
        && (nextSessionLen <= prevSessionLen || nextSessionLen <= MAX_SESSION_CHARS);
      if (fitsBudget) {
        return {
          patch: retryPatch,
          useQueuePatch: true,
          shouldBroadcast: true,
          outcome: { tier: 'pre_start_auto_retry', autoRetryCount: nextRetry, notBeforeAt, recoveryMeta },
        };
      }
    }

    if (restartReplay) return null;
    const reason = receipt.failurePhase === 'native_context' ? 'native_context' : isPreStartZero
      ? 'pre_start_retries_exhausted'
      : (receipt.failurePhase === 'orphan' ? 'orphan' : 'mid_turn');
    const failurePhase = ['pre_start', 'mid_turn', 'orphan', 'native_context'].includes(receipt.failurePhase)
      ? receipt.failurePhase
      : (reason === 'orphan' ? 'orphan' : 'mid_turn');
    const zeroSideEffect = Boolean((isPreStartZero && reason === 'pre_start_retries_exhausted')
      || (reason === 'native_context' && receipt.zeroSideEffect === true));
    const errorSummary = String(receipt.error || receipt.content || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    const canResume = Boolean(originalUserMsg && !requireNewPage);
    const shouldPause = (latest.queuedTurns || []).length > 0
      || ((reason === 'native_context' || requireNewPage) && zeroSideEffect
        && (isInteractiveSuperMasterSession(latest) || projectLead)
        && isNativeReplaySource(originalUserMsg));
    const paused = shouldPause && !siblingPaused ? {
      reason,
      interruptedTurnId: safeTurnId,
      sourceTurnId,
      sourceMessageId: originalUserMsg?.messageId || '',
      failurePhase,
      zeroSideEffect,
      ...(requireNewPage ? { canResume: false } : {}),
      autoRetryCount: prevAutoRetryCount,
      pausedAt: nowIso,
      errorSummary,
    } : null;
    const recoveryMeta = {
      interruptedTurnId: safeTurnId,
      sourceTurnId,
      sourceMessageId: originalUserMsg?.messageId || '',
      reason,
      failurePhase,
      zeroSideEffect,
      autoRetryCount: prevAutoRetryCount,
      canResume,
      paused: Boolean(paused),
      pausedAt: nowIso,
    };
    return {
      patch: {
        queueRecoveryHandled: [...handled, safeTurnId].slice(-30),
        ...(paused ? {
          queuePaused: paused,
          queueCollapsed: false,
          queueVersion: Number(latest.queueVersion || 0) + 1,
        } : {}),
      },
      useQueuePatch: false,
      shouldBroadcast: Boolean(paused),
      outcome: { tier: 'tier2_pause', reason, paused: Boolean(paused), recoveryMeta },
    };
  }

  function buildHandledRecoveryMeta(latest, {
    safeTurnId,
    receipt,
    activeTurn = null,
    messages = [],
    now = Date.now(),
  }) {
    const restartReplay = isRestartReplayReceipt(receipt);
    if (!safeTurnId || !receipt || (!restartReplay && (receipt.role !== 'system' || receipt.status !== 'failed'))) return null;
    if (!isInteractiveHumanSession(latest) || isBackgroundWake(safeTurnId)) return null;
    const retryItem = (latest.queuedTurns || []).find((item) => item && item.retryOfTurnId === safeTurnId) || null;
    if (retryItem) {
      const sourceTurnId = sanitizeId(retryItem.sourceTurnId || activeTurn?.sourceTurnId) || safeTurnId;
      const originalUserMsg = findOriginalUserMessage(messages, sourceTurnId, safeTurnId);
      return {
        interruptedTurnId: safeTurnId,
        sourceTurnId,
        sourceMessageId: originalUserMsg?.messageId || '',
        reason: restartReplay ? 'worker_restart_auto_retry' : 'pre_start_auto_retry',
        ...(restartReplay ? {} : { failurePhase: 'pre_start' }),
        zeroSideEffect: true,
        autoRetryCount: Math.max(1, Number(retryItem.autoRetryCount || 1)),
        canResume: Boolean(originalUserMsg),
        paused: false,
        notBeforeAt: retryItem.notBeforeAt || '',
      };
    }
    if (restartReplay) return null;
    const paused = latest.queuePaused?.interruptedTurnId === safeTurnId ? latest.queuePaused : null;
    const sourceTurnId = sanitizeId(paused?.sourceTurnId || activeTurn?.sourceTurnId) || safeTurnId;
    const originalUserMsg = findOriginalUserMessage(messages, sourceTurnId, safeTurnId);
    const isPreStartZero = receipt.failurePhase === 'pre_start' && receipt.zeroSideEffect === true;
    const reason = paused?.reason || (receipt.failurePhase === 'native_context'
      ? 'native_context'
      : (isPreStartZero ? 'pre_start_retries_exhausted' : (receipt.failurePhase === 'orphan' ? 'orphan' : 'mid_turn')));
    const failurePhase = paused?.failurePhase
      || (['pre_start', 'mid_turn', 'orphan', 'native_context'].includes(receipt.failurePhase)
        ? receipt.failurePhase
        : (reason === 'orphan' ? 'orphan' : 'mid_turn'));
    const zeroSideEffect = paused
      ? Boolean(paused.zeroSideEffect)
      : Boolean((isPreStartZero && reason === 'pre_start_retries_exhausted')
        || (reason === 'native_context' && receipt.zeroSideEffect === true));
    const autoRetryCount = Math.max(0, Number(paused?.autoRetryCount ?? activeTurn?.autoRetryCount ?? 0));
    return {
      interruptedTurnId: safeTurnId,
      sourceTurnId,
      sourceMessageId: paused?.sourceMessageId || originalUserMsg?.messageId || '',
      reason,
      failurePhase,
      zeroSideEffect,
      autoRetryCount,
      canResume: paused?.canResume !== false && Boolean(originalUserMsg),
      paused: Boolean(paused),
      pausedAt: paused?.pausedAt || receipt.createdAt || new Date(now).toISOString(),
    };
  }

  async function reconcileSuperMasterSteers(session, hostId, { idle, activeTurnIds, now, confirmMs }) {
    const observed = new Set([
      ...Object.keys(session.queueActiveTurns || {}), ...Object.keys(session.superMasterActiveTurns || {}),
    ]);
    await store.mutateSession(session.sessionId, async (latest) => {
      if (latest.hostId !== hostId || latest.superMasterHostEpoch !== session.superMasterHostEpoch
        || runnerEpoch(latest) !== runnerEpoch(session)) return { abort: true };
      const active = { ...latest.queueActiveTurns };
      const steers = { ...latest.superMasterActiveTurns };
      let changed = false;
      for (const id of observed) {
        const turn = active[id];
        const steer = steers[id];
        const parentId = steer?.steerParentTurnId || (turn?.parentTurnIds?.length === 1 && turn.parentTurnIds[0]);
        if (!parentId || !belongsToSuperMasterSteer(latest, hostId, id, parentId)) continue;
        const parent = latest.superMasterCompletedTurns?.[parentId];
        const observedTurn = session.queueActiveTurns?.[id];
        const observedSteer = session.superMasterActiveTurns?.[id];
        const ledger = turn ? active : steers;
        const current = ledger[id];
        const observedIdleAt = Date.parse(current.steerIdleObservedAt || '');
        const parentHasReceipt = parent?.messageId && parent.hostId === hostId
          && parent.epoch === (latest.superMasterHostEpoch || 0) && (parent.runnerEpoch || 1) === runnerEpoch(latest);
        // A linked background wake can disappear from both ledgers without a terminal receipt.
        const receiptlessWake = !parent && steer?.steerParentTurnId === parentId && isBackgroundWake(parentId)
          && !(latest.superMasterLease?.expiresAt > Date.now())
          && latest.queueDispatch?.turnId !== parentId
          && !latest.queueOutbox?.some((entry) => entry.turnId === parentId);
        // ACK alone does not distinguish an injected Steer from an independent queued delivery.
        const confirmedCandidate = idle && activeTurnIds && !activeTurnIds.has(id) && !activeTurnIds.has(parentId)
          && (parentHasReceipt || receiptlessWake)
          && !active[parentId] && !steers[parentId] && !turn?.cancelRequestedAt
          && turn?.createdAt === observedTurn?.createdAt && turn?.deliveredAt === observedTurn?.deliveredAt
          && steer?.sourceMessageId === observedSteer?.sourceMessageId
          && latest.queueDispatch?.turnId !== id
          && !latest.queueOutbox?.some((entry) => entry.turnId === id)
          && !await store.getPendingTurn(hostId, id)
          && (parentHasReceipt || !await store.getPendingTurn(hostId, parentId));
        if (!confirmedCandidate) {
          if (!Number.isFinite(observedIdleAt)) continue;
          const { steerIdleObservedAt, ...rest } = current;
          ledger[id] = rest;
        } else if (!Number.isFinite(observedIdleAt)) {
          ledger[id] = { ...current, steerIdleObservedAt: new Date(now).toISOString() };
        } else if (now - observedIdleAt >= confirmMs) {
          delete active[id];
          delete steers[id];
        } else continue;
        changed = true;
      }
      return changed ? { patch: { queueActiveTurns: active, superMasterActiveTurns: steers } } : { abort: true };
    });
  }

  async function settle(sessionId, turnIds, hostId, { priorOrphans = null, failureRecovery = null } = {}) {
    const recoveryTurnId = failureRecovery
      ? sanitizeId(failureRecovery.turnId || failureRecovery.receipt?.turnId || turnIds[0])
      : '';
    const restartReplay = isRestartReplayReceipt(failureRecovery?.receipt);
    const wantsRecovery = Boolean(
      failureRecovery && recoveryTurnId
      && (restartReplay || (failureRecovery.receipt?.role === 'system'
      && failureRecovery.receipt?.status === 'failed')),
    );
    const messages = wantsRecovery ? await store.listMessages(sessionId, 500) : [];
    const retryItemId = wantsRecovery ? `q_retry_${crypto.randomBytes(10).toString('hex')}` : '';

    const result = await store.mutateSession(sessionId, async (latest) => {
      if (isClosedQueuePhase(latest)) return { abort: true };
      const active = { ...(latest.queueActiveTurns || {}) };
      const superMasterActive = { ...latest.superMasterActiveTurns };
      const interactive = isInteractiveSuperMasterSession(latest) || isInteractiveProjectLead(latest);
      const parentTurnId = turnIds[0];
      const parentIsActiveForHost = active[parentTurnId]?.hostId === hostId;
      const outboxSet = new Set(
        (latest.queueOutbox || []).filter((entry) => entry.hostId === hostId).map((entry) => entry.turnId),
      );
      const parent = latest.superMasterCompletedTurns?.[parentTurnId];
      const boundSuperMasterParent = parent?.hostId === hostId && parent.epoch === (latest.superMasterHostEpoch || 0)
        && (parent.runnerEpoch || 1) === runnerEpoch(latest);
      const completed = new Set(turnIds.filter((id) => id === parentTurnId || (interactive
        ? boundSuperMasterParent && belongsToSuperMasterSteer(latest, hostId, id, parentTurnId)
        : isBoundQueueSteer(active[id], hostId, parentTurnId))));
      if (priorOrphans && parentIsActiveForHost && latest.kind !== 'room' && !interactive
        && isDeepStrictEqual(active[parentTurnId], priorOrphans.parent)) {
        for (const [orphanId, snapshot] of priorOrphans.turns) {
          if (isDeepStrictEqual(active[orphanId], snapshot) && !outboxSet.has(orphanId)
            && !await store.getPendingTurn(hostId, orphanId)) {
            completed.add(orphanId);
          }
        }
      }
      const recoveryActiveTurn = active[recoveryTurnId] || failureRecovery?.activeTurn || null;
      let changed = false;
      let superMasterChanged = false;
      for (const turnId of completed) {
        if (active[turnId]?.hostId === hostId) { delete active[turnId]; changed = true; }
        if (interactive && turnId !== parentTurnId && superMasterActive[turnId]) {
          delete superMasterActive[turnId];
          superMasterChanged = true;
        }
      }
      const outbox = (latest.queueOutbox || []).filter((entry) => entry.hostId !== hostId || !completed.has(entry.turnId));
      const settledChanged = changed || superMasterChanged || outbox.length !== (latest.queueOutbox || []).length;
      const basePatch = {
        ...(settledChanged ? { queueActiveTurns: active, queueOutbox: outbox } : {}),
        ...(superMasterChanged ? { superMasterActiveTurns: superMasterActive } : {}),
        ...(interactive && parentIsActiveForHost && !isBackgroundWake(parentTurnId)
          ? { lastHumanActivityAt: new Date().toISOString() } : {}),
      };
      const recoveryPlan = wantsRecovery && (!restartReplay
        || (parentIsActiveForHost && latest.hostId === hostId && recoveryTurnId === parentTurnId))
        ? await buildFailureRecoveryPlan(latest, {
          safeTurnId: recoveryTurnId,
          receipt: failureRecovery.receipt,
          activeTurn: recoveryActiveTurn,
          messages,
          now: failureRecovery.now ?? Date.now(),
          retryItemId,
          basePatch,
          requireSettleConfirm: true,
        }) : null;
      if (!settledChanged && !recoveryPlan) return { abort: true };
      const completedOutboxIds = settledChanged ? [
        ...(latest.queueOutbox || []).filter((entry) => entry.hostId === hostId && completed.has(entry.turnId))
          .map((entry) => entry.outboxId),
        ...[...completed].map((turnId) => latest.queueActiveTurns?.[turnId])
          .filter((turn) => turn?.hostId === hostId && turn.nativeWakeOutboxId).map((turn) => turn.nativeWakeOutboxId),
      ] : [];
      const mergedPatch = recoveryPlan ? { ...basePatch, ...recoveryPlan.patch } : basePatch;
      const patch = recoveryPlan?.useQueuePatch ? queuePatch(latest, mergedPatch) : mergedPatch;
      return {
        patch,
        result: {
          completedOutboxIds,
          releasedHostSlot: parentIsActiveForHost,
          recovery: recoveryPlan ? recoveryPlan.outcome : null,
          shouldBroadcast: Boolean(recoveryPlan?.shouldBroadcast),
        },
      };
    });
    const completedOutboxIds = Array.isArray(result.result)
      ? result.result
      : (result.result?.completedOutboxIds || []);
    await cleanupOutboxes(sessionId, { completedOutboxIds });
    let finalSession = result.session || null;
    if (result.result?.recovery) {
      const { recovery, shouldBroadcast } = result.result;
      await annotateRecoveryReceipt(sessionId, failureRecovery.receipt, recovery.recoveryMeta);
      if (recovery.tier === 'pre_start_auto_retry') {
        const confirmed = await store.mutateSession(sessionId, (latest) => {
          const queue = Array.isArray(latest.queuedTurns) ? latest.queuedTurns : [];
          const hasPending = queue.some((item) => item && item.retryOfTurnId === recoveryTurnId && item.awaitingSettleConfirm);
          if (!hasPending) return { abort: true };
          const nextQueue = queue.map((item) => {
            if (!item || item.retryOfTurnId !== recoveryTurnId || !item.awaitingSettleConfirm) return item;
            const { awaitingSettleConfirm, ...rest } = item;
            return rest;
          });
          return { patch: { queuedTurns: nextQueue }, result: true };
        });
        if (confirmed?.session) finalSession = confirmed.session;
      }
      if (shouldBroadcast && finalSession) {
        await broadcast(finalSession);
      }
    } else if (wantsRecovery) {
      const latestSession = finalSession || await store.getSession(sessionId);
      const handled = Array.isArray(latestSession?.queueRecoveryHandled) ? latestSession.queueRecoveryHandled : [];
      if (latestSession && !isClosedQueuePhase(latestSession)
        && isInteractiveHumanSession(latestSession) && handled.includes(recoveryTurnId)) {
        if (failureRecovery.receipt?.messageId) {
          const persistedReceipt = messages.find((m) => m && m.messageId === failureRecovery.receipt.messageId)
            || messages.find((m) => m && m.role === 'system' && m.status === 'failed' && m.turnId === recoveryTurnId)
            || null;
          if (!persistedReceipt?.recoveryMeta) {
            const fallbackMeta = buildHandledRecoveryMeta(latestSession, {
              safeTurnId: recoveryTurnId,
              receipt: failureRecovery.receipt,
              activeTurn: failureRecovery.activeTurn || null,
              messages,
              now: failureRecovery.now ?? Date.now(),
            });
            if (fallbackMeta) {
              await annotateRecoveryReceipt(sessionId, failureRecovery.receipt, fallbackMeta);
            }
          }
        }
        if ((latestSession.queuedTurns || []).some((item) => item && item.retryOfTurnId === recoveryTurnId && item.awaitingSettleConfirm)) {
          const confirmed = await store.mutateSession(sessionId, (latest) => {
            const queue = Array.isArray(latest.queuedTurns) ? latest.queuedTurns : [];
            if (!queue.some((item) => item && item.retryOfTurnId === recoveryTurnId && item.awaitingSettleConfirm)) {
              return { abort: true };
            }
            const nextQueue = queue.map((item) => {
              if (!item || item.retryOfTurnId !== recoveryTurnId || !item.awaitingSettleConfirm) return item;
              const { awaitingSettleConfirm, ...rest } = item;
              return rest;
            });
            return { patch: { queuedTurns: nextQueue }, result: true };
          });
          if (confirmed?.session) {
            finalSession = confirmed.session;
            if (confirmed.result) await broadcast(finalSession);
          }
        }
      }
    }
    return finalSession === result.session ? result : { ...result, session: finalSession };
  }

  async function applyFailureRecovery(sessionId, {
    turnId,
    receipt,
    activeTurn = null,
    now = Date.now(),
  } = {}) {
    const safeTurnId = sanitizeId(turnId || receipt?.turnId);
    if (!safeTurnId || !receipt || receipt.role !== 'system' || receipt.status !== 'failed') return null;
    const current = await store.getSession(sessionId);
    if (!isInteractiveHumanSession(current)) return null;
    if (isClosedQueuePhase(current)) return null;
    const messages = await store.listMessages(sessionId, 500);
    const retryItemId = `q_retry_${crypto.randomBytes(10).toString('hex')}`;
    const { session: updated, result: applied } = await store.mutateSession(sessionId, async (latest) => {
      const plan = await buildFailureRecoveryPlan(latest, {
        safeTurnId,
        receipt,
        activeTurn,
        messages,
        now,
        retryItemId,
      });
      if (!plan) return { abort: true };
      return {
        patch: plan.useQueuePatch ? queuePatch(latest, plan.patch) : plan.patch,
        result: { outcome: plan.outcome, shouldBroadcast: plan.shouldBroadcast },
      };
    });
    if (!applied) {
      const latestSession = updated || await store.getSession(sessionId);
      const handled = Array.isArray(latestSession?.queueRecoveryHandled) ? latestSession.queueRecoveryHandled : [];
      if (latestSession && !isClosedQueuePhase(latestSession)
        && isInteractiveHumanSession(latestSession) && handled.includes(safeTurnId)
        && receipt.messageId) {
        const persistedReceipt = messages.find((m) => m && m.messageId === receipt.messageId)
          || messages.find((m) => m && m.role === 'system' && m.status === 'failed' && m.turnId === safeTurnId)
          || null;
        if (!persistedReceipt?.recoveryMeta) {
          const fallbackMeta = buildHandledRecoveryMeta(latestSession, {
            safeTurnId, receipt, activeTurn, messages, now,
          });
          if (fallbackMeta) {
            await annotateRecoveryReceipt(sessionId, receipt, fallbackMeta);
          }
        }
      }
      return null;
    }
    await annotateRecoveryReceipt(sessionId, receipt, applied.outcome.recoveryMeta);
    if (applied.shouldBroadcast && updated) {
      await broadcast(updated);
    }
    return applied.outcome;
  }

  async function recover(sessionId, member, { action, turnId = '', now = Date.now() } = {}) {
    if (!['resume_interrupted', 'skip_and_continue'].includes(action)) {
      throw new QueueError(400, 'Unsupported queue recovery action; expected resume_interrupted or skip_and_continue.');
    }
    const current = await store.getSession(sessionId);
    if (!current) throw new QueueError(404, 'Session not found.');
    await assertActiveProjectQueue(store, current);
    if (isOrdinarySuperMaster(current)) {
      if (current.memberId !== member.memberId) {
        throw new QueueError(403, 'Only the Super Master owner may recover this session.');
      }
      if (current.archivedAt || current.rolloverTargetId) {
        throw new QueueError(409, '此阶段已归档或正在交接，请打开当前 Super Master 后重试。');
      }
    }
    if (action === 'resume_interrupted' && current.workOrderId && current.workOrderRoomId) {
      throw new QueueError(409, 'Use work-order retry or append to resume this execution.');
    }

    const paused = current.queuePaused || null;
    const requestedTurnId = sanitizeId(turnId);
    const targetTurnId = requestedTurnId || sanitizeId(paused?.interruptedTurnId);
    if (!targetTurnId && action === 'resume_interrupted') {
      throw new QueueError(400, 'No interrupted turn available to resume.');
    }
    const messages = targetTurnId ? await store.listMessages(sessionId, 500) : [];
    const failedReceipt = messages.find((m) => m && m.role === 'system' && m.status === 'failed' && m.turnId === targetTurnId) || null;
    const nowIso = new Date(now).toISOString();
    const resolution = {
      turnId: targetTurnId,
      resolvedAction: action === 'resume_interrupted' ? 'resumed' : 'skipped',
      resolvedAt: nowIso,
    };
    async function finish(updated, changed) {
      if (!updated) throw new QueueError(404, 'Session not found.');
      const existing = findRecoveryResolution(updated, targetTurnId, failedReceipt);
      if (changed) await broadcast(updated);
      if (existing && failedReceipt && failedReceipt.recoveryMeta?.resolvedAction !== existing.resolvedAction) {
        await store.updateMessageRecoveryMeta(sessionId, failedReceipt, {
          ...failedReceipt.recoveryMeta,
          interruptedTurnId: targetTurnId,
          canResume: false,
          paused: false,
          resolvedAction: existing.resolvedAction,
          ...(existing.resolvedAt ? { resolvedAt: existing.resolvedAt } : {}),
        });
      }
      if (changed || !updated.queuePaused) await drain(sessionId, { now });
      return {
        ...queueSnapshot(await store.getSession(sessionId)),
        ...(existing ? { recoveryResult: { ...existing, alreadyResolved: !changed } } : {}),
      };
    }
    if (findRecoveryResolution(current, targetTurnId, failedReceipt)) return finish(current, false);

    if (action === 'skip_and_continue') {
      const expectedPausedAt = !requestedTurnId ? String(current.queuePaused?.pausedAt || '') : '';
      const { session: updated, result: changed } = await store.mutateSession(sessionId, async (latest) => {
        await assertActiveProjectQueue(store, latest);
        if (isOrdinarySuperMaster(latest)) {
          if (latest.memberId !== member.memberId) {
            throw new QueueError(403, 'Only the Super Master owner may recover this session.');
          }
          if (latest.archivedAt || latest.rolloverTargetId) {
            throw new QueueError(409, '此阶段已归档或正在交接，请打开当前 Super Master 后重试。');
          }
        }
        if (findRecoveryResolution(latest, targetTurnId, failedReceipt)) return { abort: true };
        if (latest.queuePaused) {
          const latestPausedTurnId = sanitizeId(latest.queuePaused.interruptedTurnId);
          const matchesPause = requestedTurnId
            ? latestPausedTurnId === requestedTurnId
            : (Boolean(targetTurnId)
              && latestPausedTurnId === targetTurnId
              && (!expectedPausedAt || String(latest.queuePaused.pausedAt || '') === expectedPausedAt));
          if (!matchesPause) return { abort: true };
          return {
            patch: queuePatch(latest, { queuePaused: null, queueError: '', ...recoveryResolutionPatch(latest, resolution) }),
            result: true,
          };
        }
        if (requestedTurnId || !latest.queueError) return { abort: true };
        return {
          patch: queuePatch(latest, { queueError: '' }),
          result: true,
        };
      });
      return finish(updated, changed);
    }

    const meta = (paused && paused.interruptedTurnId === targetTurnId)
      ? paused
      : (failedReceipt?.recoveryMeta || failedReceipt || null);
    const sourceTurnId = sanitizeId(meta?.sourceTurnId) || targetTurnId;
    const originalUserMsg = (meta?.sourceMessageId && await store.getMessage(sessionId, meta.sourceMessageId))
      || findOriginalUserMessage(messages, sourceTurnId, targetTurnId);
    if (originalUserMsg?.role !== 'user') {
      throw new QueueError(404, 'Original interrupted user message not found.');
    }
    if (meta?.canResume === false) throw new QueueError(409, FRESH_PAGE_CONTEXT_NOTICE);
    const isZeroSideEffect = Boolean(
      meta && meta.zeroSideEffect === true
      && (['pre_start', 'native_context'].includes(meta.failurePhase) || meta.reason === 'pre_start_retries_exhausted'),
    );
    const resumeItemId = `q_resume_${crypto.randomBytes(10).toString('hex')}`;
    const resumeItem = buildRecoveredQueueItem(originalUserMsg, {
      id: resumeItemId,
      sessionId,
      createdBy: member.memberId,
      nowIso,
      promptPrefix: isZeroSideEffect ? '' : RESUME_INTERRUPTED_PREFIX,
      clientItemId: `recover_${targetTurnId}`,
      extra: {
        sourceTurnId,
        recoverOfTurnId: targetTurnId,
      },
    });
    const needsCheckpoint = (session) => (isInteractiveSuperMasterSession(session) || isInteractiveProjectLead(session))
      && (session.nativeContextNeedsCheckpoint || meta?.failurePhase === 'native_context' || meta?.reason === 'native_context');
    const resume = (lease) => store.mutateSession(sessionId, async (latest) => {
      await assertActiveProjectQueue(store, latest);
      if (isOrdinarySuperMaster(latest)) {
        if (latest.memberId !== member.memberId) {
          throw new QueueError(403, 'Only the Super Master owner may recover this session.');
        }
        if (latest.archivedAt || latest.rolloverTargetId) {
          throw new QueueError(409, '此阶段已归档或正在交接，请打开当前 Super Master 后重试。');
        }
      }
      if (findRecoveryResolution(latest, targetTurnId, failedReceipt)) return { abort: true };
      const latestPausedTurnId = sanitizeId(latest.queuePaused?.interruptedTurnId);
      if (latest.queuePaused && latestPausedTurnId !== targetTurnId) {
        return { abort: true };
      }
      const recovered = Array.isArray(latest.queueRecoveredTurns) ? latest.queueRecoveredTurns : [];
      const queue = [...(latest.queuedTurns || [])];
      if (latest.queuePaused?.canResume === false) throw new QueueError(409, FRESH_PAGE_CONTEXT_NOTICE);
      const pausedForTarget = Boolean(latest.queuePaused && latestPausedTurnId === targetTurnId);
      if (queue[0]?.nativeReplayMessageId) throw new QueueError(409, '正在恢复刚才的消息，请稍后重试。');
      let checkpoint;
      if (needsCheckpoint(latest)) {
        if (!lease || latest.superMasterLease?.token !== lease.token || lease.expiresAt <= Date.now()) {
          throw new QueueError(409, '当前上下文正在变更，请刷新后重试。');
        }
        checkpoint = await prepareNativeCheckpoint(latest, member);
        if (!checkpoint) throw new QueueError(409, '暂时无法安全重建上下文，请等待运行中的回合完成后重试。');
      }
      queue.unshift(checkpoint && isZeroSideEffect ? {
        ...resumeItem, nativeReplayMessageId: originalUserMsg.messageId, nativeContextRetries: NATIVE_CONTEXT_RETRY_LIMIT,
      } : resumeItem);
      return {
        patch: queuePatch(latest, {
          ...checkpoint?.transition,
          queuedTurns: queue,
          ...(pausedForTarget ? { queuePaused: null } : {}),
          queueError: '',
          queueCollapsed: false,
          queueRecoveredTurns: [...recovered, targetTurnId].slice(-30),
          ...recoveryResolutionPatch(latest, resolution),
        }),
        result: checkpoint?.pending || [],
      };
    });
    // Release the runner lease before drain acquires it to send the recovered instruction.
    const resumed = needsCheckpoint(current)
      ? await withSuperMasterLease(store, sessionId, (locked) => resume(locked.superMasterLease))
      : await resume();
    if (resumed.status === 409) throw new QueueError(409, resumed.jsonBody.error);
    const { session: updated, result: pending } = resumed;
    if (pending) await retireCheckpointWakes(store, updated.hostId, pending);
    return finish(updated, Boolean(pending));
  }

  return {
    mutate,
    drain,
    submitImmediate,
    settle,
    reconcileSuperMasterSteers,
    recoverNativeContext,
    continueNativeContextReplay,
    flushOutbox,
    cleanupOutboxes,
    denyPending,
    applyFailureRecovery,
    recover,
  };
}

module.exports = {
  bindDirectAssistantSteers,
  belongsToSuperMasterSteer,
  createQueueService,
  recheckCoordinatorSteer,
  resolveProjectLeadTurnEditPolicy,
  sanitizeQueuedReplyTo,
  queueSnapshot,
  persistedQueueExecutionOptions,
  queuePressureSnapshot,
  liveEditLock,
  hasActiveTurns,
  queueRoutingBinding,
  isInteractiveHumanSession,
  isQueueReceipt,
  isRestartReplayReceipt,
  findWakeReceipt,
  QueueError,
  MAX_QUEUE_ITEMS,
  MAX_QUEUE_CHARS,
  MAX_SESSION_CHARS,
  ORPHAN_GRACE_MS,
  ORPHAN_IDLE_GRACE_MS,
  ORPHAN_IDLE_CONFIRM_MS,
  DRAIN_RECOVERY_GRACE_MS,
  OUTBOX_RETRY_BASE_MS,
  OUTBOX_RETRY_MAX_MS,
  OUTBOX_MAX_ATTEMPTS,
  PRE_START_MAX_AUTO_RETRIES,
  PRE_START_RETRY_DELAYS_MS,
  NATIVE_CONTEXT_RECOVERY_NOTICE,
  FRESH_PAGE_CONTEXT_NOTICE,
  nativeRecoveryReceiptPatch,
  needsFreshPageContext,
  isNativeReplaySource,
  nativeWakeRegistration,
  RESUME_INTERRUPTED_PREFIX,
};
