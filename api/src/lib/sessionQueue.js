'use strict';

const crypto = require('node:crypto');
const { EXECUTION_MODES, sanitizeId } = require('./protocol');
const { sanitizePageContext } = require('./pageContext');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const { LEAD_TRIAGE_ROLE } = require('./leadTriage');
const { isInteractiveSuperMasterSession, runnerEpoch } = require('./superMaster');
const { SUPER_MASTER_REASONING_EFFORTS } = require('./superMasterReasoning');
const { prepareHostEnvelope, sameHostAuthBinding } = require('./authRouting');

const MAX_QUEUE_ITEMS = 20;
const EDIT_TTL_MS = 45000;
const PREPARATION_TTL_MS = 120000;
const ORPHAN_GRACE_MS = 10 * 60000;
const ORPHAN_IDLE_GRACE_MS = 60000;
const ORPHAN_IDLE_CONFIRM_MS = 25000;
const DRAIN_RECOVERY_GRACE_MS = 35 * 60000;
const STALE_ACTIVE_TURN_TTL_MS = 90 * 60000;
const MAX_QUEUE_CHARS = 30000;
// store.js chunks session rows across up to 12 x 28,000-char Table properties (336,000 chars total).
const MAX_SESSION_CHARS = 280000;
const OUTBOX_RETRY_BASE_MS = 5000;
const OUTBOX_RETRY_MAX_MS = 120000;
const OUTBOX_MAX_ATTEMPTS = 8;
const PRE_START_MAX_AUTO_RETRIES = 2;
const PRE_START_RETRY_DELAYS_MS = Object.freeze([5000, 15000]);
const RESUME_INTERRUPTED_PREFIX = '【续跑提示】上一回合在执行中途中断。请先核查已完成的工单、文件改动或外部操作，避免重复副作用，再继续完成未完部分：\n\n';

function rejectedModel(value) {
  return /^ *(?:⚠️\s*)?(?:Execution failed:\s*)?Model\s+["']([a-z0-9][a-z0-9._/-]{0,79})["']\s+is not available\b/i
    .exec(String(value || ''))?.[1] || '';
}

function isRecoveryModelId(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value)
    && !['auto', 'fusion'].includes(value.toLowerCase());
}

function isInteractiveHumanSession(session) {
  if (!session || typeof session !== 'object') return false;
  if (session.workOrderId || session.hidden) return false;
  if ([VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(session.sessionRole)) return false;
  return true;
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
  const replyTo = userMsg.replyToMeta && typeof userMsg.replyToMeta === 'object'
    ? { messageId: userMsg.replyToMessageId || userMsg.replyToMeta.messageId || '', ...userMsg.replyToMeta }
    : (userMsg.replyToMessageId ? { messageId: userMsg.replyToMessageId } : null);
  const model = String(userMsg.requestedModel || '').slice(0, 100);
  const executionMode = typeof userMsg.executionMode === 'string' && EXECUTION_MODES.includes(userMsg.executionMode)
    ? userMsg.executionMode : '';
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
    ...(executionMode ? { executionMode } : {}),
    ...(clientItemId ? { clientItemId: String(clientItemId).slice(0, 100) } : {}),
    createdBy: String(createdBy || userMsg.senderId || '').slice(0, 80),
    createdAt: nowIso,
    updatedAt: nowIso,
    ...extra,
  };
}

class QueueError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function liveEditLock(session, now = Date.now()) {
  const lock = session.queueEditLock;
  return lock && Date.parse(lock.expiresAt) > now
    && (session.queuedTurns || []).some((item) => item.id === lock.itemId) ? lock : null;
}

function queueSnapshot(session) {
  const { recoveryContext, ...publicPause } = session.queuePaused || {};
  const queuePaused = session.queuePaused ? {
    ...publicPause,
    failedModel: publicPause.failedModel || rejectedModel(publicPause.errorSummary),
    ...(recoveryContext?.failureMessageId ? { failureMessageId: recoveryContext.failureMessageId } : {}),
  } : null;
  return {
    sessionId: session.sessionId,
    queuedTurns: (session.queuedTurns || []).map(({ modelRecovery, ...item }) => item),
    editLock: liveEditLock(session),
    queueVersion: Number(session.queueVersion || 0),
    queueCollapsed: Boolean(session.queueCollapsed),
    queueError: session.queueError || '',
    queuePaused,
  };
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
    || Boolean(session.activeHopChain && !session.activeHopChain.stopped
      && Object.keys(session.activeHopChain.activeTurns || {}).length > 0);
}

function unconfirmedRecoveryPause(session, turnId, errorSummary) {
  const pause = session.queuePaused;
  if (pause?.recoveryTurnId !== turnId) return {};
  const { recoveryContext, recoveryTurnId, ...previous } = pause;
  return { queuePaused: {
    ...previous, interruptedTurnId: turnId, canChangeModel: false, failurePhase: 'orphan', zeroSideEffect: false, errorSummary,
  } };
}

function isModelRecoveryPause(pause) {
  return pause?.reason === 'model_recovery' || Boolean(rejectedModel(pause?.errorSummary));
}

function retireOutboxTurn(session, turnId) {
  const active = { ...session.queueActiveTurns };
  const turn = active[turnId];
  if (turn?.cancelRequestedAt || turn?.recoveryAuthorizedAt) return { queueActiveTurns: active };
  delete active[turnId];
  const patch = { queueActiveTurns: active };
  if (turn?.modelRecovery && session.superMasterActiveTurns?.[turnId]) {
    const smActive = { ...session.superMasterActiveTurns };
    delete smActive[turnId];
    patch.superMasterActiveTurns = smActive;
  }
  if (turn?.modelRecovery && session.queuePaused?.recoveryTurnId === turnId) {
    const { recoveryTurnId, ...pause } = session.queuePaused;
    patch.queuePaused = pause;
    patch.queueRecoveredTurns = (session.queueRecoveredTurns || []).filter((id) => id !== pause.interruptedTurnId);
  }
  return patch;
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
  resolveMember,
  validateModelRecovery,
  outboxRetryBaseMs = OUTBOX_RETRY_BASE_MS,
  outboxRetryMaxMs = OUTBOX_RETRY_MAX_MS,
  outboxMaxAttempts = OUTBOX_MAX_ATTEMPTS,
  preStartMaxAutoRetries = PRE_START_MAX_AUTO_RETRIES,
  preStartRetryDelaysMs = PRE_START_RETRY_DELAYS_MS,
}) {
  async function broadcast(session) {
    await publish(queueSnapshot(session));
  }

  async function mutate(sessionId, member, method, itemId, body = {}) {
    const newId = `q_${crypto.randomBytes(12).toString('hex')}`;
    const { session, result } = await store.mutateSession(sessionId, (latest) => {
      const queue = [...(latest.queuedTurns || [])];
      const lock = liveEditLock(latest);
      const ownsLock = lock && lock.memberId === member.memberId && lock.lockToken === body.lockToken;
      const preparing = latest.queueDispatch && Date.parse(latest.queueDispatch.leaseExpiresAt) > Date.now();
      const index = queue.findIndex((item) => item.id === itemId);
      const now = new Date().toISOString();
      let patch = {};
      if (latest.queuePaused?.recoveryTurnId && method !== 'POST'
        && (itemId || method === 'DELETE')) {
        throw new QueueError(409, 'Wait for the model recovery attempt before changing the queue.');
      }
      if (method === 'POST') {
        const interactiveSuperMaster = isInteractiveSuperMasterSession(latest);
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
        const reasoningEffort = interactiveSuperMaster ? String(body.reasoningEffort ?? '').trim().toLowerCase() : '';
        if (reasoningEffort && !SUPER_MASTER_REASONING_EFFORTS.includes(reasoningEffort)) {
          throw new QueueError(400, 'Invalid Super Master reasoning effort.');
        }
        queue.push({
          id: newId, sessionId, prompt: body.prompt, attachments,
          replyTo: body.replyTo || null, model: String(body.model || '').slice(0, 100),
          ...(pageContext ? { pageContext } : {}),
          ...(body.executionMode ? { executionMode: body.executionMode } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          clientItemId: key, createdBy: member.memberId, createdAt: now, updatedAt: now,
        });
        patch = {
          queuedTurns: queue,
          queueCollapsed: false,
          queueReceipts: [...receipts, { memberId: member.memberId, clientItemId: key, itemId: newId }].slice(-50),
        };
      } else if (!itemId) {
        if (method === 'DELETE') {
          if (lock && !ownsLock) throw new QueueError(409, 'Queue is being edited in another window.');
          if (preparing) throw new QueueError(409, 'A queued message is being dispatched.');
          patch = {
            queuedTurns: [], queueCollapsed: false, queueEditLock: null, queueDispatch: null, queueError: '',
            ...(isModelRecoveryPause(latest.queuePaused) ? {} : { queuePaused: null }),
          };
        } else if (method === 'PATCH' && typeof body.queueCollapsed === 'boolean') {
          patch = { queueCollapsed: body.queueCollapsed };
        } else {
          throw new QueueError(400, 'queueCollapsed must be a boolean.');
        }
      } else {
        if (index < 0) throw new QueueError(404, 'Queued message not found.');
        if (preparing && (latest.queueDispatch.itemId === itemId || body.editLock || body.targetIndex !== undefined)) {
          throw new QueueError(409, 'Queued message is being dispatched.');
        }
        if (lock && lock.itemId === itemId && !ownsLock) throw new QueueError(409, 'Message is being edited in another window.');
        if (method === 'DELETE') {
          queue.splice(index, 1);
          patch = {
            queuedTurns: queue,
            ...(lock?.itemId === itemId ? { queueEditLock: null } : {}),
            ...(queue.length === 0 && latest.queuePaused && !isModelRecoveryPause(latest.queuePaused) ? { queuePaused: null } : {}),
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
            queue.splice(body.targetIndex, 0, queue.splice(index, 1)[0]);
            patch.queuedTurns = queue;
          }
          if (!Object.keys(patch).length) throw new QueueError(400, 'No queue mutation supplied.');
        } else {
          throw new QueueError(400, 'Unsupported queue operation.');
        }
      }
      if (!preparing && latest.queueDispatch?.itemId === itemId) {
        patch.queueDispatch = null;
        patch.queueError = '';
      }
      if (patch.queueDispatch === null && latest.queueDispatch
        && latest.activeHopChain?.rootTurnId === latest.queueDispatch.turnId) {
        patch.activeHopChain = { ...latest.activeHopChain, stopped: true, phase: 'done', activeTurns: {} };
      }
      return { patch: queuePatch(latest, patch), result: true };
    });
    if (!session) throw new QueueError(404, 'Session not found.');
    if (result) await broadcast(session);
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
          const result = await dispatch(store, entry.hostId, prepared.envelope, { authorizeDispatch });
          deliveries.push({ turnId: entry.turnId, sent: Boolean(result?.sent) });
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
              ...retireOutboxTurn(latest, entry.turnId),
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
              ...retireOutboxTurn(latest, entry.turnId),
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

  async function cleanupOutboxes(sessionId, { completedOutboxIds = [] } = {}) {
    const before = Date.now() - ORPHAN_GRACE_MS;
    for (const record of await store.listQueueOutboxes(sessionId)) {
      // Only a known terminal record may bypass protection of the write-before-CAS window.
      if (!completedOutboxIds.includes(record.outboxId) && !(Date.parse(record.createdAt) < before)) continue;
      const latest = await store.getSession(sessionId);
      if (latest?.queueDispatch?.outboxId === record.outboxId
        || latest?.queueDispatch?.inputOutboxId === record.outboxId
        || latest?.queuePaused?.recoveryContext?.sourceOutboxId === record.outboxId
        || Object.values(latest?.queueActiveTurns || {}).some((turn) => turn.recoveryContext?.sourceOutboxId === record.outboxId)
        || latest?.queueOutbox?.some((ref) => ref.outboxId === record.outboxId)) continue;
      await store.deleteQueueOutbox(sessionId, record.outboxId);
    }
    await store.cleanupQueueOutboxBlobs(sessionId, before);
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
      const previous = latest.queueDispatch;
      if (previous && Date.parse(previous.leaseExpiresAt) > now) return { abort: true };
      if (previous && steerItemId && previous.itemId !== steerItemId) throw new QueueError(409, 'Another queued message is being dispatched.');
      if (liveEditLock(latest, now)) return { abort: true };
      if (latest.queuePaused && (steerItemId || (!previous
        && latest.queuePaused.recoveryTurnId !== `t_${latest.queuedTurns?.[0]?.id}`))) return { abort: true };
      if (!previous && ((!steerItemId && hasActiveTurns(latest))
        || (latest.queueOutbox || []).length)) return { abort: true };
      const item = previous?.inputOutboxId
        ? { ...(await store.getQueueOutbox(sessionId, previous.inputOutboxId)).body, id: previous.itemId }
        : (latest.queuedTurns || []).find((q) => q.id === (previous?.itemId || steerItemId))
        || (!steerItemId && !previous ? (latest.queuedTurns || [])[0] : null);
      if (!item) {
        if (steerItemId) throw new QueueError(404, 'Queued message already consumed or removed.');
        return { abort: true };
      }
      if (!previous && !steerItemId && item.notBeforeAt) {
        const notBeforeMs = Date.parse(item.notBeforeAt);
        if (Number.isFinite(notBeforeMs) && notBeforeMs > now) return { abort: true };
      }
      if (steerItemId && !await resolveMember(member?.memberId, latest)) {
        throw new QueueError(403, 'Steering member is no longer authorized or host is not permitted.');
      }
      const reservation = {
        itemId: item.id, turnId: previous?.turnId || `t_${item.id}`,
        outboxId: previous?.outboxId || `ob_${crypto.randomUUID()}`,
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
        deliveryMode: previous?.deliveryMode || (steerItemId ? 'steer' : 'normal'),
        leaseOwner: owner, leaseExpiresAt: new Date(now + PREPARATION_TTL_MS).toISOString(),
      };
      return { patch: { queueDispatch: reservation }, result: { reservation, item } };
    });
    if (!claim) return null;
    return finishPreparation(sessionId, session, claim, owner);
  }

  async function submitImmediate(sessionId, member, body, { superMasterLeaseToken = '' } = {}) {
    const owner = crypto.randomUUID();
    const turnId = `t_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const inputOutboxId = `input_${crypto.randomUUID()}`;
    const createdAt = new Date().toISOString();
    await store.putQueueOutbox(sessionId, inputOutboxId, { createdAt, memberId: member.memberId, body });
    const reservation = {
      itemId: turnId, turnId, outboxId: `ob_${crypto.randomUUID()}`, inputOutboxId,
      createdAt, memberId: member.memberId, deliveryMode: body.deliveryMode === 'steer' ? 'steer' : 'normal',
      ...(superMasterLeaseToken ? { superMasterLeaseToken } : {}),
      leaseOwner: owner, leaseExpiresAt: new Date(Date.now() + PREPARATION_TTL_MS).toISOString(),
    };
    const { session, result } = await store.mutateSession(sessionId, (latest) => {
      if (isModelRecoveryPause(latest.queuePaused) || latest.queuePaused?.recoveryTurnId) {
        return { abort: true, result: 'Resolve the paused failed turn first, or add this message to the queue.' };
      }
      if (latest.queueDispatch || Date.now() - Date.parse(createdAt) >= ORPHAN_GRACE_MS) {
        return { abort: true, result: 'A queued message is being dispatched; retry shortly.' };
      }
      return { patch: { queueDispatch: reservation }, result: true };
    });
    if (result !== true) {
      await store.deleteQueueOutbox(sessionId, inputOutboxId);
      throw new QueueError(409, result || 'Could not reserve this turn; retry shortly.');
    }
    return finishPreparation(sessionId, session, { reservation, item: { ...body, id: turnId } }, owner);
  }

  async function finishPreparation(sessionId, session, claim, owner) {
    try {
      const initiator = await resolveMember(claim.reservation.memberId, session);
      if (!initiator) throw new QueueError(403, 'Queued message author is no longer authorized or host is not permitted.');
      const recovery = claim.item.modelRecovery;
      if (recovery) await validateModelRecovery(session, initiator, recovery.pause.recoveryContext, claim.item.model, recovery.runtimeId);
      let prepared = await store.getQueueOutbox(sessionId, claim.reservation.outboxId);
      if (!prepared) {
        const envelopes = [];
        let completedDuringSubmit = false;
        const source = recovery?.pause.recoveryContext;
        const originalEnvelope = source?.sourceOutboxId ? (await store.getQueueOutbox(sessionId, source.sourceOutboxId))
          ?.envelopes?.find((entry) => entry.turnId === source.sourcePreparedTurnId && entry.hostId === source.hostId)?.envelope : null;
        if (recovery && !originalEnvelope) {
          throw new QueueError(409, 'The original prepared turn is missing. Nothing was sent; inspect the original session.');
        }
        const response = await submit(store, session, initiator, {
          ...claim.item, replyToMessageId: claim.item.replyTo?.messageId || claim.item.replyToMessageId || '',
          deliveryMode: claim.reservation.deliveryMode,
        }, {
          turnId: claim.reservation.turnId,
          preparationOwner: owner,
          superMasterLeaseToken: claim.reservation.superMasterLeaseToken,
          messageCreatedAt: claim.reservation.createdAt,
          ...(recovery ? { modelRecovery: recovery, originalEnvelope } : {}),
          ...(session.isSuperMaster ? {
            afterPreparation: async (response) => {
              await store.putQueueOutbox(sessionId, claim.reservation.outboxId, {
                createdAt: new Date().toISOString(), memberId: claim.reservation.memberId, envelopes, response,
              });
              const result = await finishPreparation(sessionId, session, claim, owner);
              completedDuringSubmit = true;
              return result;
            },
          } : {}),
          dispatch: async (_store, hostId, envelope) => {
            const bindingSession = (session.kind !== 'room' && hostId !== session.hostId)
              ? ((await store.getSession(sessionId)) || session)
              : session;
            let preparedEnvelope = {
              ...envelope,
              payload: { ...envelope.payload, queueBinding: queueRoutingBinding(bindingSession, envelope) },
            };
            if (preparedEnvelope.payload.interactiveQueueTurn) {
              preparedEnvelope = await prepareHostEnvelope(store, hostId, preparedEnvelope);
              if (recovery && !sameHostAuthBinding(originalEnvelope, preparedEnvelope)) {
                throw new QueueError(409, 'GitHub or Azure binding changed since the failed turn. Nothing was sent.');
              }
            }
            envelopes.push({ hostId, turnId: envelope.turnId, envelope: preparedEnvelope });
            return { sent: false, reason: 'prepared_outbox' };
          },
        });
        if (completedDuringSubmit) return response;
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
      const { session: committed, result: committedByUs } = await store.mutateSession(sessionId, async (latest) => {
        if (latest.queueDispatch?.leaseOwner !== owner) return { abort: true };
        if (recovery) await validateModelRecovery(latest, initiator, recovery.pause.recoveryContext, claim.item.model, recovery.runtimeId);
        const active = { ...(latest.queueActiveTurns || {}) };
        const parents = Object.entries(active).filter(([, turn]) => !turn.parentTurnIds?.length).map(([id]) => id);
        const nowIso = new Date().toISOString();
        for (const entry of envelopes) active[entry.turnId] = {
          hostId: entry.hostId,
          createdAt: active[entry.turnId]?.createdAt || nowIso,
          ...(claim.reservation.memberId ? { memberId: String(claim.reservation.memberId).slice(0, 80) } : {}),
          ...(Number.isInteger(Number(claim.reservation.autoRetryCount)) && Number(claim.reservation.autoRetryCount) > 0
            ? { autoRetryCount: Number(claim.reservation.autoRetryCount) } : {}),
          ...(claim.reservation.sourceTurnId ? { sourceTurnId: sanitizeId(claim.reservation.sourceTurnId) } : {}),
          ...(recovery ? { modelRecovery: true } : {}),
          ...(entry.envelope.payload?.interactiveQueueTurn ? { recoveryContext: {
            ...queueRoutingBinding(latest, entry.envelope),
            hostId: entry.hostId,
            sourceMessageId: recovery?.pause.sourceMessageId || response.jsonBody.message?.messageId || '',
            sourceOutboxId: recovery?.pause.recoveryContext.sourceOutboxId || claim.reservation.outboxId,
            sourcePreparedTurnId: recovery?.pause.recoveryContext.sourcePreparedTurnId || entry.turnId,
            model: entry.envelope.payload.model || '',
            executionMode: entry.envelope.payload.executionMode,
            sessionEpoch: entry.envelope.payload.sessionEpoch || 0,
            localEditPolicy: entry.envelope.payload.localEditPolicy || '',
            reasoningEffort: entry.envelope.payload.reasoningEffort || '',
          } } : {}),
          ...(claim.reservation.steeredBy ? { steeredBy: claim.reservation.steeredBy } : {}),
          ...(claim.reservation.deliveryMode === 'steer' ? { parentTurnIds: parents } : {}),
        };
        const superMasterRecovery = recovery && latest.isSuperMaster && envelopes[0];
        return {
          patch: queuePatch(latest, {
            queuedTurns: (latest.queuedTurns || []).filter((item) => item.id !== claim.item.id),
            queueDispatch: null, queueEditLock: null, queueError: '',
            queueActiveTurns: active,
            ...(superMasterRecovery ? { superMasterActiveTurns: {
              ...latest.superMasterActiveTurns,
              [superMasterRecovery.turnId]: {
                hostId: superMasterRecovery.hostId, sourceMessageId: recovery.pause.sourceMessageId,
                runnerEpoch: runnerEpoch(latest), startedAt: nowIso,
              },
            } } : {}),
            queueOutbox: [...(latest.queueOutbox || []), ...envelopes.map(({ hostId, turnId }) => ({
              outboxId: claim.reservation.outboxId, turnId, hostId, itemId: claim.item.id,
              memberId: claim.reservation.memberId,
              ...(claim.reservation.steeredBy ? { steeredBy: claim.reservation.steeredBy } : {}),
              createdAt: prepared.createdAt, attempts: 0,
            }))],
          }),
          result: true,
        };
      });
      if (!committedByUs) throw new QueueError(409, 'Preparation was cancelled or replaced; command was not dispatched.');
      if (claim.reservation.inputOutboxId) {
        await cleanupOutboxes(sessionId, { completedOutboxIds: [claim.reservation.inputOutboxId] });
      }
      await broadcast(committed);
      const deliveries = await flushOutbox(sessionId);
      const sent = new Set(deliveries.filter((d) => d.sent).map((d) => d.turnId));
      return { ...response, jsonBody: {
        ...response.jsonBody,
        realtimeDispatched: sent.size > 0,
        ...(response.jsonBody.turns ? { turns: response.jsonBody.turns.map((turn) => ({
          ...turn, realtimeDispatched: sent.has(turn.turnId),
        })) } : {}),
      } };
    } catch (error) {
      const { session: failed, result: changed } = await store.mutateSession(sessionId, (latest) => {
        if (latest.queueDispatch?.leaseOwner !== owner) return { abort: true };
        const denied = error instanceof QueueError && error.status === 403;
        return {
          patch: queuePatch(latest, {
            queueDispatch: (denied || claim.item.modelRecovery) ? null : { ...latest.queueDispatch, leaseExpiresAt: new Date(0).toISOString() },
            ...((denied || claim.item.modelRecovery) ? {
              queuedTurns: (latest.queuedTurns || []).filter((item) => item.id !== claim.item.id),
              ...(latest.activeHopChain?.rootTurnId === claim.reservation.turnId
                ? { activeHopChain: { ...latest.activeHopChain, stopped: true, phase: 'done', activeTurns: {} } } : {}),
            } : {}),
            ...(claim.item.modelRecovery ? {
              queuePaused: claim.item.modelRecovery.pause,
              queueRecoveredTurns: (latest.queueRecoveredTurns || []).filter((id) => id !== claim.item.recoverOfTurnId),
            } : {}),
            queueError: String(error.message).slice(0, 300),
          }),
          result: true,
        };
      });
      if (changed) {
        await broadcast(failed);
        if (error instanceof QueueError && error.status === 403) {
          await cleanupOutboxes(sessionId, {
            completedOutboxIds: [claim.reservation.outboxId, claim.reservation.inputOutboxId],
          });
        }
      }
      throw error;
    }
  }

  async function settle(sessionId, turnIds, hostId, { priorOrphanTurnIds = [], receipt = null } = {}) {
    const result = await store.mutateSession(sessionId, (latest) => {
      const active = { ...(latest.queueActiveTurns || {}) };
      const parentTurnId = turnIds[0];
      const parentIsActiveForHost = active[parentTurnId]?.hostId === hostId;
      const outboxSet = new Set(
        (latest.queueOutbox || []).filter((entry) => entry.hostId === hostId).map((entry) => entry.turnId),
      );
      const completed = new Set(turnIds.filter((id) => id === parentTurnId
        || (active[id]?.hostId === hostId && active[id].parentTurnIds?.includes(parentTurnId))));
      if (parentIsActiveForHost && latest.kind !== 'room' && Array.isArray(priorOrphanTurnIds)) {
        for (const orphanId of priorOrphanTurnIds) {
          if (active[orphanId]?.hostId === hostId && !active[orphanId].cancelRequestedAt && !outboxSet.has(orphanId)) {
            completed.add(orphanId);
          }
        }
      }
      let changed = false;
      for (const turnId of completed) {
        if (active[turnId]?.hostId === hostId) { delete active[turnId]; changed = true; }
      }
      const outbox = (latest.queueOutbox || []).filter((entry) => entry.hostId !== hostId || !completed.has(entry.turnId));
      const completingRecovery = parentIsActiveForHost && latest.queuePaused?.recoveryTurnId === parentTurnId;
      const patch = { queueActiveTurns: active, queueOutbox: outbox };
      return changed || outbox.length !== (latest.queueOutbox || []).length
        ? { patch: completingRecovery ? queuePatch(latest, {
          ...patch,
          ...(receipt?.role === 'assistant' && receipt.status !== 'failed' && receipt.turnId === parentTurnId
            ? { queuePaused: null } : unconfirmedRecoveryPause(latest, parentTurnId, 'Recovery outcome is not confirmed.')),
        }) : patch,
          result: (latest.queueOutbox || []).filter((entry) => entry.hostId === hostId && completed.has(entry.turnId))
            .map((entry) => entry.outboxId) } : { abort: true };
    });
    await cleanupOutboxes(sessionId, { completedOutboxIds: result.result || [] });
    if (result.session && Array.isArray(result.result)) await broadcast(result.session);
    return result;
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

    const sourceTurnId = sanitizeId(activeTurn?.sourceTurnId) || safeTurnId;
    const messages = await store.listMessages(sessionId, 500);
    const originalUserMsg = findOriginalUserMessage(messages, sourceTurnId, safeTurnId);
    const nowIso = new Date(now).toISOString();
    const isPreStartZero = receipt.failurePhase === 'pre_start' && receipt.zeroSideEffect === true;
    const prevAutoRetryCount = Math.max(0, Number(activeTurn?.autoRetryCount || 0));
    const recoveryContext = activeTurn?.recoveryContext;
    const failedModel = rejectedModel(receipt.error || receipt.content);
    const modelRecovery = Boolean(failedModel || activeTurn?.modelRecovery);
    const canChangeModel = Boolean(modelRecovery && isPreStartZero && current.kind !== 'room'
      && recoveryContext?.sourceOutboxId && recoveryContext.sourceMessageId === originalUserMsg?.messageId
      && EXECUTION_MODES.includes(recoveryContext.executionMode)
      && activeTurn?.memberId);

    if (!modelRecovery && isPreStartZero && prevAutoRetryCount < preStartMaxAutoRetries && originalUserMsg) {
      const nextRetry = prevAutoRetryCount + 1;
      const delays = Array.isArray(preStartRetryDelaysMs) && preStartRetryDelaysMs.length > 0
        ? preStartRetryDelaysMs : PRE_START_RETRY_DELAYS_MS;
      const delayMs = Math.max(0, Number(delays[prevAutoRetryCount] ?? delays[delays.length - 1] ?? 15000));
      const notBeforeAt = new Date(now + delayMs).toISOString();
      const retryItemId = `q_retry_${crypto.randomBytes(10).toString('hex')}`;
      const retryItem = buildRecoveredQueueItem(originalUserMsg, {
        id: retryItemId,
        sessionId,
        createdBy: activeTurn?.memberId || originalUserMsg.senderId || current.memberId || '',
        nowIso,
        clientItemId: `retry_${safeTurnId}`,
        extra: {
          autoRetryCount: nextRetry,
          sourceTurnId,
          retryOfTurnId: safeTurnId,
          notBeforeAt,
        },
      });
      const recoveryMeta = {
        interruptedTurnId: safeTurnId,
        sourceTurnId,
        sourceMessageId: originalUserMsg.messageId || '',
        reason: 'pre_start_auto_retry',
        failurePhase: 'pre_start',
        zeroSideEffect: true,
        autoRetryCount: nextRetry,
        canResume: true,
        paused: false,
        notBeforeAt,
      };
      const { session: updated, result: applied } = await store.mutateSession(sessionId, (latest) => {
        if (!isInteractiveHumanSession(latest)) return { abort: true };
        if (isModelRecoveryPause(latest.queuePaused)) return { abort: true };
        const handled = Array.isArray(latest.queueRecoveryHandled) ? latest.queueRecoveryHandled : [];
        if (handled.includes(safeTurnId)) return { abort: true };
        const queue = [...(latest.queuedTurns || [])];
        if (queue.some((item) => item.retryOfTurnId === safeTurnId)) return { abort: true };
        queue.unshift(retryItem);
        return {
          patch: queuePatch(latest, {
            queuedTurns: queue,
            queueCollapsed: false,
            queuePaused: null,
            queueRecoveryHandled: [...handled, safeTurnId].slice(-30),
          }),
          result: true,
        };
      });
      if (!applied) return null;
      if (receipt.messageId && typeof store.appendMessage === 'function') {
        await store.appendMessage(sessionId, { ...receipt, recoveryMeta }).catch(() => {});
      }
      await broadcast(updated);
      return { tier: 'pre_start_auto_retry', autoRetryCount: nextRetry, notBeforeAt, recoveryMeta };
    }

    const reason = modelRecovery ? 'model_recovery' : receipt.failurePhase === 'native_context' ? 'native_context' : isPreStartZero
      ? 'pre_start_retries_exhausted'
      : (receipt.failurePhase === 'orphan' ? 'orphan' : 'mid_turn');
    const failurePhase = ['pre_start', 'mid_turn', 'orphan', 'native_context'].includes(receipt.failurePhase)
      ? receipt.failurePhase
      : (reason === 'orphan' ? 'orphan' : 'mid_turn');
    const zeroSideEffect = Boolean(isPreStartZero
      || (reason === 'native_context' && receipt.zeroSideEffect === true));
    const errorSummary = String(receipt.error || receipt.content || '').replace(/\s+/g, ' ').trim().slice(0, 200);

    const { session: updated, result: outcome } = await store.mutateSession(sessionId, (latest) => {
      if (!isInteractiveHumanSession(latest)) return { abort: true };
      const handled = Array.isArray(latest.queueRecoveryHandled) ? latest.queueRecoveryHandled : [];
      if (handled.includes(safeTurnId)) return { abort: true };
      if ((modelRecovery || isModelRecoveryPause(latest.queuePaused))
        && latest.queuePaused && latest.queuePaused.interruptedTurnId !== safeTurnId
        && latest.queuePaused.recoveryTurnId !== safeTurnId) return { abort: true };
      const hasQueued = (latest.queuedTurns || []).length > 0;
      const paused = (hasQueued || canChangeModel || activeTurn?.modelRecovery) ? {
        reason,
        interruptedTurnId: safeTurnId,
        sourceTurnId,
        sourceMessageId: originalUserMsg?.messageId || '',
        failurePhase,
        zeroSideEffect,
        autoRetryCount: prevAutoRetryCount,
        pausedAt: nowIso,
        errorSummary,
        ...(modelRecovery ? {
          failedModel,
          canChangeModel,
          ...(canChangeModel ? { recoveryContext: {
            ...recoveryContext,
            memberId: activeTurn.memberId,
            failureMessageId: receipt.messageId,
            nativeSessionId: sanitizeId(receipt.externalSessionId) || current.nativeContextSessionId || '',
          } } : {}),
        } : {}),
      } : null;
      const patch = {
        queueRecoveryHandled: [...handled, safeTurnId].slice(-30),
        ...(paused ? { queuePaused: paused, queueCollapsed: false } : {}),
      };
      return {
        patch: paused ? queuePatch(latest, patch) : patch,
        result: { paused },
      };
    });
    if (!outcome) return null;
    const recoveryMeta = {
      interruptedTurnId: safeTurnId,
      sourceTurnId,
      sourceMessageId: originalUserMsg?.messageId || '',
      reason,
      failurePhase,
      zeroSideEffect,
      autoRetryCount: prevAutoRetryCount,
      canResume: !modelRecovery && Boolean(originalUserMsg),
      paused: Boolean(outcome.paused),
      pausedAt: nowIso,
    };
    if (receipt.messageId && typeof store.appendMessage === 'function') {
      await store.appendMessage(sessionId, { ...receipt, recoveryMeta }).catch(() => {});
    }
    if (outcome.paused) {
      await broadcast(updated);
    }
    return { tier: 'tier2_pause', reason, paused: Boolean(outcome.paused), recoveryMeta };
  }

  async function recover(sessionId, member, { action, turnId = '', model, now = Date.now() } = {}) {
    if (!['resume_interrupted', 'resume_with_model', 'skip_and_continue'].includes(action)) {
      throw new QueueError(400, 'Unsupported queue recovery action.');
    }
    const current = await store.getSession(sessionId);
    if (!current) throw new QueueError(404, 'Session not found.');
    if (!isInteractiveHumanSession(current)) throw new QueueError(403, 'This is not an interactive user session.');
    const paused = current.queuePaused || null;
    const withModel = action === 'resume_with_model';
    const requestedTurnId = sanitizeId(turnId);
    if (turnId && (typeof turnId !== 'string' || turnId !== requestedTurnId)) throw new QueueError(400, 'Invalid interrupted turn ID.');
    if (withModel ? (!requestedTurnId || !isRecoveryModelId(model)) : model !== undefined) {
      throw new QueueError(400, 'Choose an exact, supported model ID for the interrupted turn.');
    }
    if (requestedTurnId && paused?.interruptedTurnId !== requestedTurnId && (paused || withModel || action === 'skip_and_continue')) {
      throw new QueueError(409, 'This failure is not the current pause. Refresh the session.');
    }
    const samePause = (latest) => (latest.queuePaused?.interruptedTurnId || '') === (paused?.interruptedTurnId || '')
      && latest.queuePaused?.pausedAt === paused?.pausedAt;
    const checkIdle = (latest) => {
      if (!samePause(latest) || latest.queuePaused?.recoveryTurnId || latest.queueDispatch || liveEditLock(latest)
        || hasActiveTurns(latest) || (latest.queueOutbox || []).length) {
        throw new QueueError(409, 'Queue state changed or is still active; refresh and wait for it to settle.');
      }
    };

    if (action === 'skip_and_continue') {
      const { session: updated, result: changed } = await store.mutateSession(sessionId, (latest) => {
        checkIdle(latest);
        if (!latest.queuePaused && !latest.queueError) return { abort: true };
        return {
          patch: queuePatch(latest, { queuePaused: null, queueError: '' }),
          result: true,
        };
      });
      if (changed) await broadcast(updated);
      await drain(sessionId, { now });
      return queueSnapshot(await store.getSession(sessionId));
    }

    const targetTurnId = requestedTurnId || sanitizeId(paused?.interruptedTurnId);
    if (!targetTurnId) {
      throw new QueueError(400, 'No interrupted turn available to resume.');
    }
    const messages = await store.listMessages(sessionId, 500);
    const failedReceipt = messages.find((m) => m && m.role === 'system' && m.status === 'failed' && m.turnId === targetTurnId) || null;
    const meta = (paused && paused.interruptedTurnId === targetTurnId)
      ? paused
      : (failedReceipt?.recoveryMeta || failedReceipt || null);
    const failedModel = meta?.failedModel || rejectedModel(meta?.errorSummary || failedReceipt?.error || failedReceipt?.content);
    if (!withModel && (failedModel || meta?.reason === 'model_recovery')) {
      throw new QueueError(409, 'This model was rejected. Choose another model if safe, or skip the interrupted turn.');
    }
    if (!paused && (current.queueRecoveredTurns || []).includes(targetTurnId)) return queueSnapshot(current);
    if (!paused && (failedReceipt?.recoveryMeta?.canResume !== true || failedReceipt.recoveryMeta.paused
      || messages.some((message) => message.role === 'user' && Number(message.seq) > Number(failedReceipt.seq)))) {
      throw new QueueError(409, 'This failure cannot be safely resumed. Refresh the session.');
    }
    const sourceTurnId = sanitizeId(meta?.sourceTurnId) || targetTurnId;
    const originalUserMsg = findOriginalUserMessage(messages, sourceTurnId, targetTurnId);
    if (!originalUserMsg) {
      throw new QueueError(404, 'Original interrupted user message not found.');
    }
    const context = paused?.recoveryContext;
    if (withModel && (!paused?.canChangeModel || !context || context.sourceMessageId !== originalUserMsg.messageId
      || paused.failurePhase !== 'pre_start' || paused.zeroSideEffect !== true)) {
      throw new QueueError(409, 'The failed turn may have run or its execution context is missing. Review it before taking further action.');
    }
    if (withModel && model === failedModel) {
      throw new QueueError(409, 'Choose a different model; this model was rejected for the interrupted turn.');
    }
    if (withModel && member.memberId !== context.memberId) {
      throw new QueueError(403, 'Only the original sender may choose a replacement model for this turn.');
    }
    const replacement = withModel ? await validateModelRecovery(current, member, context, model) : null;
    const isZeroSideEffect = Boolean(
      meta && meta.zeroSideEffect === true
      && (['pre_start', 'native_context'].includes(meta.failurePhase) || meta.reason === 'pre_start_retries_exhausted'),
    );
    const nowIso = new Date(now).toISOString();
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
        ...(withModel ? { model, executionMode: context.executionMode, modelRecovery: { pause: paused, runtimeId: replacement.runtimeId } } : {}),
      },
    });
    const { session: updated, result: changed } = await store.mutateSession(sessionId, async (latest) => {
      const recovered = Array.isArray(latest.queueRecoveredTurns) ? latest.queueRecoveredTurns : [];
      const queue = [...(latest.queuedTurns || [])];
      const alreadyQueued = queue.some((item) => item.recoverOfTurnId === targetTurnId);
      if (alreadyQueued || recovered.includes(targetTurnId)) return { abort: true };
      checkIdle(latest);
      if (withModel) await validateModelRecovery(latest, member, context, model, replacement.runtimeId);
      queue.unshift(resumeItem);
      return {
        patch: queuePatch(latest, {
          queuedTurns: queue,
          queuePaused: withModel ? { ...paused, recoveryTurnId: `t_${resumeItemId}` } : null,
          queueError: '',
          queueCollapsed: false,
          queueRecoveredTurns: [...recovered, targetTurnId].slice(-30),
        }),
        result: true,
      };
    });
    if (changed) {
      await broadcast(updated);
      await drain(sessionId, { now });
    }
    const latest = await store.getSession(sessionId);
    if (withModel && changed && !latest.queuePaused?.recoveryTurnId
      && latest.queuePaused?.interruptedTurnId === targetTurnId && latest.queueError) {
      throw new QueueError(409, latest.queueError);
    }
    return queueSnapshot(latest);
  }

  return {
    mutate,
    drain,
    submitImmediate,
    settle,
    flushOutbox,
    cleanupOutboxes,
    denyPending,
    applyFailureRecovery,
    recover,
  };
}

module.exports = {
  createQueueService,
  queueSnapshot,
  liveEditLock,
  hasActiveTurns,
  queueRoutingBinding,
  rejectedModel,
  isRecoveryModelId,
  isInteractiveHumanSession,
  QueueError,
  MAX_QUEUE_CHARS,
  MAX_SESSION_CHARS,
  ORPHAN_GRACE_MS,
  ORPHAN_IDLE_GRACE_MS,
  ORPHAN_IDLE_CONFIRM_MS,
  DRAIN_RECOVERY_GRACE_MS,
  STALE_ACTIVE_TURN_TTL_MS,
  OUTBOX_RETRY_BASE_MS,
  OUTBOX_RETRY_MAX_MS,
  OUTBOX_MAX_ATTEMPTS,
  PRE_START_MAX_AUTO_RETRIES,
  PRE_START_RETRY_DELAYS_MS,
  RESUME_INTERRUPTED_PREFIX,
};
