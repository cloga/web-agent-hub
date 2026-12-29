'use strict';

const crypto = require('node:crypto');
const { authenticateHostRequestAsync, authenticateMemberRequest, canMemberAccessSession } = require('./auth');
const { authorizeDeviceGatewaySessionAccess, resolveDeviceGatewayArchivedPhase } = require('./deviceGatewayAuth');
const { migrateMemberDeviceRolloverGrants } = require('./deviceRegistry');
const { isStackChanKind } = require('./deviceRelayProjection');
const { isProjectCoordinator } = require('./projects');
const { EVENT_TYPES, ROUTED_FOLLOWUP_ROLE, buildEnvelope, sanitizeId, sessionGroup } = require('./protocol');
const { loadNodeAndHostMaps } = require('./roomParticipants');
const { getStore } = require('./store');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const { LEAD_TRIAGE_ROLE } = require('./leadTriage');
const { sendToGroup } = require('./webPubSub');
const { decideTurnCompaction, extractSessionCompactionContext } = require('./compactionDecide');

const DIRECT_PHASE_PROFILES = Object.freeze({
  direct: Object.freeze({
    profile: 'direct',
    journalWarningBytes: 250 * 1024 * 1024,
    ttftWarningMs: 45 * 1000,
    ttftWarningWindow: 5,
    ttftWarningMinSlow: 2,
    compactionThresholdRatio: 0.8,
    messageWarningCount: 400,
  }),
  stackchan: Object.freeze({
    profile: 'stackchan',
    journalWarningBytes: 50 * 1024 * 1024,
    ttftWarningMs: 15 * 1000,
    ttftWarningWindow: 5,
    ttftWarningMinSlow: 2,
    compactionThresholdRatio: 0.6,
    messageWarningCount: 80,
  }),
});

const JOURNAL_WARNING_BYTES = DIRECT_PHASE_PROFILES.direct.journalWarningBytes;
const TTFT_WARNING_MS = DIRECT_PHASE_PROFILES.direct.ttftWarningMs;
const TTFT_WARNING_WINDOW = DIRECT_PHASE_PROFILES.direct.ttftWarningWindow;
const TTFT_WARNING_MIN_SLOW = DIRECT_PHASE_PROFILES.direct.ttftWarningMinSlow;
const MESSAGE_WARNING_COUNT = DIRECT_PHASE_PROFILES.direct.messageWarningCount;

function normalizeDirectPhaseProfile(value) {
  const clean = String(value || '').trim().toLowerCase();
  if (clean === 'stackchan' || clean === 'voice') return 'stackchan';
  if (clean === 'direct' || clean === 'default') return 'direct';
  return '';
}

function resolveDirectPhaseProfile(session, options = {}) {
  const explicit = normalizeDirectPhaseProfile(options?.profile || options?.phaseProfile);
  if (explicit) return DIRECT_PHASE_PROFILES[explicit];
  const fromSession = normalizeDirectPhaseProfile(session?.phaseProfile);
  if (fromSession) return DIRECT_PHASE_PROFILES[fromSession];
  return DIRECT_PHASE_PROFILES.direct;
}

async function isSessionBoundToStackChan(store, sessionId) {
  const safeSid = sanitizeId(sessionId);
  if (!safeSid || !store || typeof store.getDeviceRegistry !== 'function') return false;
  try {
    const current = await store.getDeviceRegistry();
    const devices = current?.value?.devices;
    if (!devices || typeof devices !== 'object' || Array.isArray(devices)) return false;
    for (const rec of Object.values(devices)) {
      if (!rec || typeof rec !== 'object' || !isStackChanKind(rec.kind)) continue;
      const hasServerBinding = Boolean(
        rec.authorizedGrant
        || rec.desiredConfig?.activeSession
        || rec.desiredConfig?.computeBinding,
      );
      if (hasServerBinding) {
        if (
          rec.authorizedGrant?.allowedSessionId === safeSid
          || rec.authorizedGrant?.createdSessionId === safeSid
          || rec.desiredConfig?.activeSession?.sessionId === safeSid
          || rec.desiredConfig?.computeBinding?.sessionId === safeSid
        ) {
          return true;
        }
        continue;
      }
      if (
        rec.activeSession?.sessionId === safeSid
        || rec.computeBinding?.sessionId === safeSid
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function finiteNonNeg(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function sumToolWaitMs(msg) {
  const breakdown = msg.turnTelemetry && typeof msg.turnTelemetry.latencyBreakdown === 'object'
    ? msg.turnTelemetry.latencyBreakdown : null;
  const fromLedger = finiteNonNeg(breakdown?.toolWaitMs);
  if (fromLedger !== null && fromLedger > 0) return fromLedger;
  const toolBreakdown = Array.isArray(msg.reasoningMeta?.toolBreakdown) ? msg.reasoningMeta.toolBreakdown : null;
  if (toolBreakdown && toolBreakdown.length > 0) {
    let sum = 0;
    for (const row of toolBreakdown) {
      const ms = finiteNonNeg(row?.latency?.totalMs);
      if (ms !== null) sum += ms;
    }
    if (sum > 0) return sum;
  }
  const toolEvents = Array.isArray(msg.toolEvents) ? msg.toolEvents : null;
  if (toolEvents && toolEvents.length > 0) {
    let sum = 0;
    for (const ev of toolEvents) {
      const ms = finiteNonNeg(ev?.durationMs);
      if (ms !== null) sum += ms;
    }
    if (sum > 0) return sum;
  }
  return 0;
}

function extractMessageTtftMs(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const num = finiteNonNeg(msg.reasoningMeta?.ttftMs ?? msg.turnTelemetry?.ttftMs);
  if (num === null) return null;
  const tel = msg.turnTelemetry;
  const breakdown = tel && typeof tel.latencyBreakdown === 'object' ? tel.latencyBreakdown : null;
  const durationMs = finiteNonNeg(msg.reasoningMeta?.durationMs)
    ?? finiteNonNeg(msg.durationMs)
    ?? finiteNonNeg(tel?.durationMs)
    ?? finiteNonNeg(breakdown?.totalMs);
  const toolWaitMs = sumToolWaitMs(msg);
  const approvalWaitMs = finiteNonNeg(breakdown?.approvalWaitMs)
    ?? finiteNonNeg(msg.reasoningMeta?.approvalWaitMs)
    ?? 0;
  const waitMs = toolWaitMs + approvalWaitMs;
  if (durationMs !== null && waitMs > 0) {
    return Math.min(num, Math.max(0, durationMs - waitMs));
  }
  return num;
}

function evaluateDirectPhaseRolloverRecommendation(session, messages = [], options = {}) {
  if (!isDirectChatPhaseSession(session) || isArchivedDirectPhase(session)) return null;
  const profile = resolveDirectPhaseProfile(session, options);
  const bytes = finiteNonNeg(session.journalBytes);
  const overJournal = bytes !== null && bytes >= profile.journalWarningBytes;
  const activeSid = sanitizeId(session.sessionId);
  let checkedCount = 0;
  let slowCount = 0;
  let maxSlowTtftMs = 0;
  let currentPhaseListCount = 0;
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (!m || typeof m !== 'object') continue;
      if (activeSid && m._phaseSessionId && sanitizeId(m._phaseSessionId) !== activeSid) continue;
      currentPhaseListCount += 1;
      if (checkedCount >= profile.ttftWarningWindow || m.role !== 'assistant' || m.status === 'failed') continue;
      const ttftMs = extractMessageTtftMs(m);
      if (ttftMs === null) continue;
      checkedCount += 1;
      if (ttftMs >= profile.ttftWarningMs) {
        if (ttftMs > maxSlowTtftMs) maxSlowTtftMs = ttftMs;
        slowCount += 1;
      }
    }
  }
  const overTtft = slowCount >= profile.ttftWarningMinSlow;
  const messageCount = Math.max(finiteNonNeg(session.messageCount) ?? 0, currentPhaseListCount);
  const overMessages = messageCount >= profile.messageWarningCount;
  const compactionContext = extractSessionCompactionContext(session, messages, {
    ...(options && typeof options === 'object' ? options : {}),
    defaultThresholdRatio: profile.compactionThresholdRatio,
  });
  const compaction = compactionContext ? decideTurnCompaction(compactionContext) : null;
  const overCompaction = Boolean(compaction?.shouldCompact);
  const thresholds = {
    journalWarningBytes: profile.journalWarningBytes,
    ttftWarningMs: profile.ttftWarningMs,
    compactionThresholdRatio: profile.compactionThresholdRatio,
    messageWarningCount: profile.messageWarningCount,
  };
  if (!overJournal && !overTtft && !overCompaction && !overMessages) {
    if (compaction && options?.includeDiagnostics === true) {
      return {
        recommended: false,
        profile: profile.profile,
        reason: compaction.reason,
        overJournal: false,
        overTtft: false,
        overCompaction: false,
        overMessages: false,
        messageCount,
        ttftSlowCount: slowCount,
        ttftWindow: checkedCount,
        maxTtftSec: 0,
        thresholds,
        compaction,
      };
    }
    return null;
  }
  const reason = overJournal && overTtft
    ? 'journal_and_ttft'
    : (overJournal
      ? 'journal_size'
      : (overTtft
        ? 'slow_ttft'
        : (overCompaction ? 'compaction_pressure' : 'message_count')));
  return {
    recommended: true,
    profile: profile.profile,
    reason,
    overJournal,
    overTtft,
    overMessages,
    ...(compaction ? { overCompaction, compaction } : { overCompaction: false }),
    messageCount,
    ttftSlowCount: slowCount,
    ttftWindow: checkedCount,
    maxTtftSec: overTtft ? Math.round(maxSlowTtftMs / 1000) : 0,
    thresholds,
  };
}

function directPhaseCreateFields({ isRoom, superMaster, sessionRole, previousSessionId, phaseNumber, phaseRootSessionId, titleCustom, preferredModel, phaseProfile } = {}) {
  if (isRoom || superMaster || sessionRole === 'project_coordinator') return {};
  const cleanModel = String(preferredModel || '').trim().slice(0, 100);
  const cleanProfile = normalizeDirectPhaseProfile(phaseProfile);
  return {
    ...(previousSessionId ? { previousSessionId: sanitizeId(previousSessionId) } : {}),
    ...(Number.isFinite(Number(phaseNumber)) && Number(phaseNumber) >= 2 ? { phaseNumber: Math.floor(Number(phaseNumber)) } : {}),
    ...(phaseRootSessionId ? { phaseRootSessionId: sanitizeId(phaseRootSessionId) } : {}),
    ...(titleCustom ? { titleCustom: true } : {}),
    ...(cleanModel ? { preferredModel: cleanModel } : {}),
    ...(cleanProfile ? { phaseProfile: cleanProfile } : {}),
  };
}

function normalizeJournalBytes(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.floor(num);
}

function isDirectChatPhaseSession(session) {
  if (!session || session.kind === 'room' || session.isSuperMaster || session.hidden) return false;
  if (isProjectCoordinator(session)) return false;
  if (session.workOrderId && session.workOrderRoomId) return false;
  if ([VERIFIER_ROLE, LEAD_TRIAGE_ROLE, ROUTED_FOLLOWUP_ROLE].includes(session.sessionRole)) return false;
  return true;
}

function isArchivedDirectPhase(session) {
  return isDirectChatPhaseSession(session) && Boolean(session.archivedAt || session.rolloverTargetId);
}

function archivedDirectPhaseResponse(session) {
  return {
    status: 409,
    jsonBody: {
      error: '该单聊阶段已归档，请在新阶段继续对话。',
      code: 'DIRECT_PHASE_ARCHIVED',
      nextSessionId: session?.nextSessionId || session?.rolloverTargetId || '',
    },
  };
}

function isDirectSessionBusy(session, host) {
  if (Object.keys(session.queueActiveTurns || {}).length > 0) return true;
  if ((session.queuedTurns || []).length > 0 || (session.queueOutbox || []).length > 0) return true;
  if (session.queueDispatch && Date.parse(session.queueDispatch.leaseExpiresAt || 0) > Date.now()) return true;
  if (Array.isArray(host?.activeSessionIds) && host.activeSessionIds.includes(session.sessionId)) return true;
  return false;
}

async function migrateDirectSessionFavorite(store, memberId, previous, nextId) {
  if (!memberId || typeof store.getSessionFavorites !== 'function' || typeof store.saveSessionFavorites !== 'function') return;
  const prevIdKey = JSON.stringify([previous.sessionId]);
  const prevNativeKey = previous.dshSessionId ? JSON.stringify([previous.hostId, previous.dshSessionId]) : '';
  const nextKey = JSON.stringify([nextId]);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const record = await store.getSessionFavorites(memberId);
    const refs = Array.isArray(record?.refs) ? record.refs : [];
    let changed = false;
    const seen = new Set();
    const updated = [];
    for (const ref of refs) {
      if (!ref || typeof ref !== 'object') continue;
      const matches = ref.sessionId === previous.sessionId
        || ref.key === prevIdKey
        || (prevNativeKey && ref.key === prevNativeKey);
      const entry = matches ? { key: nextKey, sessionId: nextId } : ref;
      if (matches) changed = true;
      const dedupeKey = entry.sessionId || entry.key;
      if (dedupeKey && !seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        updated.push(entry);
      }
    }
    if (!changed) return;
    const saved = await store.saveSessionFavorites(memberId, record.revision ?? 0, updated);
    if (saved) return;
  }
}

async function rolloverDirectSession(store, session, member, { host = null, reason = '', phaseProfile = '' } = {}) {
  const previousId = session.sessionId;
  let next = session.rolloverTargetId ? await store.getSession(session.rolloverTargetId) : null;
  if (!session.rolloverTargetId) {
    const pending = typeof store.listPendingTurns === 'function'
      ? await store.listPendingTurns(session.hostId, { limit: 1, sessionId: previousId, metadataOnly: true })
      : [];
    if (pending.length > 0 || isDirectSessionBusy(session, host)) {
      const err = new Error('当前会话有正在执行的回合，请等待完成后再开启新阶段。');
      err.status = 409;
      err.code = 'DIRECT_SESSION_BUSY';
      throw err;
    }
    const intent = await store.mutateSession(previousId, (latest) => {
      if (!latest || latest.archivedAt || latest.rolloverTargetId || isDirectSessionBusy(latest, host)) {
        return { abort: true };
      }
      const targetId = `s_${crypto.randomBytes(8).toString('hex')}`;
      return { patch: { rolloverTargetId: targetId }, result: { targetId } };
    });
    if (!intent.result) {
      const err = new Error('当前会话正在执行或已归档，无法开启新阶段。');
      err.status = 409;
      err.code = 'DIRECT_SESSION_BUSY';
      throw err;
    }
    session = intent.session;
  }

  const nextId = session.rolloverTargetId;
  const nextPhaseNumber = Math.max(2, (Number(session.phaseNumber) || 1) + 1);
  const phaseRootSessionId = session.phaseRootSessionId || previousId;
  const effectivePhaseProfile = normalizeDirectPhaseProfile(phaseProfile || session.phaseProfile);
  if (!next) {
    next = await store.createSession({
      sessionId: nextId,
      memberId: session.memberId || member.memberId,
      kind: 'direct',
      hostId: session.hostId,
      agentType: session.agentType || 'copilot',
      workspaceId: session.workspaceId || '',
      workspaceTitle: session.workspaceTitle || '',
      workspacePath: session.workspacePath || '',
      workspaceKey: session.workspaceKey || '',
      title: session.title || '新对话',
      ...(session.titleCustom ? { titleCustom: true } : {}),
      ...(session.chatPreferences ? { chatPreferences: session.chatPreferences } : {}),
      ...(session.preferredModel ? { preferredModel: session.preferredModel } : {}),
      ...(session.azureContext ? { azureContext: session.azureContext } : {}),
      ...(session.relayOnly ? { relayOnly: true } : {}),
      ...(effectivePhaseProfile ? { phaseProfile: effectivePhaseProfile } : {}),
      dshSessionId: '',
      journalBytes: 0,
      previousSessionId: previousId,
      phaseNumber: nextPhaseNumber,
      phaseRootSessionId,
      ifNotExists: true,
    });
  }

  const cleanReason = String(reason || '').trim().slice(0, 120);
  const notice = `已开启阶段 ${nextPhaseNumber}（新原生会话日志），向上翻页可无缝回看上一阶段消息。`;
  const message = await store.appendMessage(nextId, {
    messageId: `m_phase_${nextId}`,
    role: 'system',
    content: notice,
    resetMeta: {
      previousSessionId: previousId,
      phaseNumber: nextPhaseNumber,
      ...(cleanReason ? { reason: cleanReason } : {}),
    },
  }, { insertOnly: true });

  const { session: previousSession } = await store.mutateSession(previousId, (latest) => {
    if (!latest || latest.rolloverTargetId !== nextId) return { abort: true };
    return {
      patch: {
        nextSessionId: nextId,
        archivedAt: latest.archivedAt || new Date().toISOString(),
      },
      result: true,
    };
  });

  await migrateDirectSessionFavorite(store, member.memberId, session, nextId).catch((err) => {
    console.warn('[direct-phase] Favorite migration skipped:', err?.message || err);
  });

  await sendToGroup({
    group: sessionGroup(previousId),
    message: buildEnvelope(EVENT_TYPES.SESSION_PHASE_CHANGED, {
      sessionId: nextId,
      previousSessionId: previousId,
      phaseNumber: nextPhaseNumber,
      ...(cleanReason ? { reason: cleanReason } : {}),
    }, { sessionId: previousId }),
  }).catch(() => {});

  return {
    session: next,
    previousSession: previousSession || { ...session, nextSessionId: nextId },
    sessionId: nextId,
    message,
    notice,
  };
}

async function handleDirectSessionRollover(request) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) return { status: 400, jsonBody: { error: 'Missing sessionId' } };

  const store = getStore();
  let member = authenticateMemberRequest(request);
  const hostAuth = member ? null : await authenticateHostRequestAsync(request, store);
  if (!member && !hostAuth) return { status: 401, jsonBody: { error: 'Unauthorized' } };

  const session = await store.getSession(sessionId);
  if (!session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) {
    return { status: 404, jsonBody: { error: 'Session not found' } };
  }

  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  let deviceAuth = null;
  if (hostAuth) {
    deviceAuth = await authorizeDeviceGatewaySessionAccess(store, hostAuth, session, { nodeMap });
    if (!deviceAuth) {
      const archivedFollow = await resolveDeviceGatewayArchivedPhase(store, hostAuth, session, { nodeMap });
      if (archivedFollow) return archivedFollow;
      return { status: 403, jsonBody: { error: 'Forbidden' } };
    }
    member = deviceAuth.member;
  } else if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    return { status: 403, jsonBody: { error: 'Forbidden' } };
  }
  if (!isDirectChatPhaseSession(session)) {
    return { status: 409, jsonBody: { error: '仅普通单聊支持该阶段切换接口。', code: 'UNSUPPORTED_SESSION_TYPE' } };
  }
  if (session.archivedAt) {
    return {
      status: 409,
      jsonBody: {
        error: '该阶段已归档，请在新阶段继续对话。',
        code: 'DIRECT_PHASE_ARCHIVED',
        nextSessionId: session.nextSessionId || session.rolloverTargetId || '',
      },
    };
  }

  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const rolloverPhaseProfile = (deviceAuth && isStackChanKind(deviceAuth.deviceKind))
    ? 'stackchan'
    : (normalizeDirectPhaseProfile(session.phaseProfile) || ((await isSessionBoundToStackChan(store, sessionId)) ? 'stackchan' : ''));
  try {
    const result = await rolloverDirectSession(store, session, member, {
      host: hostMap.get(session.hostId) || null,
      reason: body && typeof body.reason === 'string' ? body.reason : '',
      phaseProfile: rolloverPhaseProfile,
    });
    if (result?.sessionId) {
      await migrateMemberDeviceRolloverGrants(store, {
        memberId: member.memberId,
        previousSessionId: sessionId,
        nextSessionId: result.sessionId,
      });
    }
    return { status: 201, headers: { 'Cache-Control': 'no-store' }, jsonBody: result };
  } catch (error) {
    if (error.status && error.code) {
      return { status: error.status, jsonBody: { error: error.message, code: error.code } };
    }
    throw error;
  }
}

async function persistDirectPhaseSessionTelemetry(store, { sessionId, session, body, entry }) {
  const reportedJournalBytes = normalizeJournalBytes(body?.journalBytes);
  const compactionPhaseProfile = session?.phaseProfile
    || (String(session?.compactionState?.thrashPhase || '').trim().toLowerCase() === 'suspended'
      && await isSessionBoundToStackChan(store, sessionId) ? 'stackchan' : '');
  const nextCompactionState = require('./compactionDecide').buildSessionCompactionStatePatch(
    session, body, entry, compactionPhaseProfile ? { phaseProfile: compactionPhaseProfile } : {},
  );
  const hasJournalUpdate = reportedJournalBytes !== null && reportedJournalBytes !== session?.journalBytes;
  if (!hasJournalUpdate && !nextCompactionState) return;
  await store.updateSession(sessionId, {
    ...(hasJournalUpdate ? { journalBytes: reportedJournalBytes } : {}),
    ...(nextCompactionState ? { compactionState: nextCompactionState } : {}),
  }).catch(() => {});
}

module.exports = {
  DIRECT_PHASE_PROFILES,
  JOURNAL_WARNING_BYTES,
  TTFT_WARNING_MS,
  TTFT_WARNING_WINDOW,
  TTFT_WARNING_MIN_SLOW,
  MESSAGE_WARNING_COUNT,
  normalizeDirectPhaseProfile,
  resolveDirectPhaseProfile,
  isSessionBoundToStackChan,
  persistDirectPhaseSessionTelemetry,
  directPhaseCreateFields,
  normalizeJournalBytes,
  isDirectChatPhaseSession,
  isArchivedDirectPhase,
  isDirectSessionBusy,
  archivedDirectPhaseResponse,
  evaluateDirectPhaseRolloverRecommendation,
  rolloverDirectSession,
  handleDirectSessionRollover,
};
