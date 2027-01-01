'use strict';

const { decideTurnCompaction, extractSessionCompactionContext } = require('./compactionDecide');
const { PROJECT_COORDINATOR_ROLE, ROUTED_FOLLOWUP_ROLE, sanitizeId } = require('./protocol');

const INTERNAL_SESSION_ROLES = Object.freeze(new Set([
  'super_master_verifier',
  'super_master_lead_triage',
  ROUTED_FOLLOWUP_ROLE,
]));

const PHASE_ROLLOVER_PROFILES = Object.freeze({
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

const JOURNAL_WARNING_BYTES = PHASE_ROLLOVER_PROFILES.direct.journalWarningBytes;
const TTFT_WARNING_MS = PHASE_ROLLOVER_PROFILES.direct.ttftWarningMs;
const TTFT_WARNING_WINDOW = PHASE_ROLLOVER_PROFILES.direct.ttftWarningWindow;
const TTFT_WARNING_MIN_SLOW = PHASE_ROLLOVER_PROFILES.direct.ttftWarningMinSlow;
const MESSAGE_WARNING_COUNT = PHASE_ROLLOVER_PROFILES.direct.messageWarningCount;
// Even after tool wait is deducted, a multi-step turn can include several model passes before any text.
const HEAVY_TOOL_CALLS = 6;

function normalizePhaseProfile(value) {
  const clean = String(value || '').trim().toLowerCase();
  if (clean === 'stackchan' || clean === 'voice') return 'stackchan';
  if (clean === 'direct' || clean === 'default') return 'direct';
  return '';
}

function resolvePhaseProfile(session, options = {}) {
  const explicit = normalizePhaseProfile(options?.profile || options?.phaseProfile);
  if (explicit) return PHASE_ROLLOVER_PROFILES[explicit];
  const fromSession = normalizePhaseProfile(session?.phaseProfile);
  if (fromSession) return PHASE_ROLLOVER_PROFILES[fromSession];
  return PHASE_ROLLOVER_PROFILES.direct;
}

function isDirectChatPhaseSession(session) {
  if (!session || session.kind === 'room' || session.isSuperMaster || session.hidden) return false;
  if (session.sessionRole === PROJECT_COORDINATOR_ROLE) return false;
  if (session.workOrderId && session.workOrderRoomId) return false;
  if (INTERNAL_SESSION_ROLES.has(session.sessionRole)) return false;
  return true;
}

function sessionPhaseKind(session) {
  if (!session || typeof session !== 'object' || session.kind === 'room' || session.hidden) return '';
  if (session.archivedAt || session.rolloverTargetId) return '';
  if (session.isSuperMaster && (!session.sessionRole || session.sessionRole === 'super_master')
    && !session.workOrderId && !session.targetWorkOrderId) return 'super_master';
  if (session.sessionRole === PROJECT_COORDINATOR_ROLE && !session.isSuperMaster
    && !session.workOrderId && !session.targetWorkOrderId) {
    return 'project_coordinator';
  }
  if (isDirectChatPhaseSession(session)) return 'direct';
  return '';
}

function isPhaseRolloverEligibleSession(session) {
  return Boolean(sessionPhaseKind(session));
}

function finiteNonNeg(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function messageToolCalls(msg) {
  const tel = msg.turnTelemetry;
  const meta = msg.reasoningMeta;
  const count = (value) => {
    const n = finiteNonNeg(value);
    return Number.isSafeInteger(n) ? n : 0;
  };
  // These are overlapping views of the same calls; never sum across sources or count step revisions twice.
  let calls = Math.max(count(tel?.toolCalls), count(meta?.toolCalls), count(msg.toolCallCount));
  for (const rows of [tel?.toolBreakdown, meta?.toolBreakdown, msg.toolBreakdown]) {
    if (Array.isArray(rows)) calls = Math.max(calls, rows.reduce((sum, row) => sum + count(row?.calls), 0));
  }
  if (Array.isArray(msg.toolEvents)) {
    const steps = new Set();
    for (const event of msg.toolEvents) {
      if (event && typeof event === 'object') steps.add(event.ordinal ?? event.id ?? Symbol());
    }
    calls = Math.max(calls, steps.size);
  }
  return calls;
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

function evaluateSessionPhaseRolloverRecommendation(session, messages = [], options = {}) {
  const kind = sessionPhaseKind(session);
  if (!kind) return null;
  const profile = kind === 'direct'
    ? resolvePhaseProfile(session, options)
    : PHASE_ROLLOVER_PROFILES.direct;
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
      if (messageToolCalls(m) >= HEAVY_TOOL_CALLS) continue;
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
  const compactionPct = (() => {
    if (!overCompaction) return 0;
    const effTokens = finiteNonNeg(compaction?.effectiveTokens);
    const cw = finiteNonNeg(compactionContext?.contextWindow ?? session.compactionState?.contextWindow);
    if (effTokens !== null && cw && cw > 0) return Math.min(100, Math.round((effTokens / cw) * 100));
    return Math.round(profile.compactionThresholdRatio * 100);
  })();
  const thresholds = {
    journalWarningBytes: profile.journalWarningBytes,
    ttftWarningMs: profile.ttftWarningMs,
    ttftWarningWindow: profile.ttftWarningWindow,
    ttftWarningMinSlow: profile.ttftWarningMinSlow,
    compactionThresholdRatio: profile.compactionThresholdRatio,
    messageWarningCount: profile.messageWarningCount,
  };
  const canStartNewSession = kind === 'direct';
  if (!overJournal && !overTtft && !overCompaction && !overMessages) {
    if (compaction && options?.includeDiagnostics === true) {
      return {
        recommended: false,
        profile: profile.profile,
        sessionKind: kind,
        canStartNewSession,
        reason: compaction.reason,
        overJournal: false,
        overTtft: false,
        overCompaction: false,
        overMessages: false,
        journalBytes: bytes ?? 0,
        messageCount,
        ttftSlowCount: slowCount,
        ttftWindow: checkedCount,
        maxTtftSec: 0,
        compactionPct: 0,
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
    sessionKind: kind,
    canStartNewSession,
    reason,
    overJournal,
    overTtft,
    overMessages,
    ...(compaction ? { overCompaction, compaction } : { overCompaction: false }),
    journalBytes: bytes ?? 0,
    messageCount,
    ttftSlowCount: slowCount,
    ttftWindow: checkedCount,
    maxTtftSec: overTtft ? Math.round(maxSlowTtftMs / 1000) : 0,
    compactionPct,
    thresholds,
  };
}

module.exports = {
  PHASE_ROLLOVER_PROFILES,
  DIRECT_PHASE_PROFILES: PHASE_ROLLOVER_PROFILES,
  JOURNAL_WARNING_BYTES,
  TTFT_WARNING_MS,
  TTFT_WARNING_WINDOW,
  TTFT_WARNING_MIN_SLOW,
  MESSAGE_WARNING_COUNT,
  normalizePhaseProfile,
  resolvePhaseProfile,
  isDirectChatPhaseSession,
  sessionPhaseKind,
  isPhaseRolloverEligibleSession,
  extractMessageTtftMs,
  evaluateSessionPhaseRolloverRecommendation,
};
