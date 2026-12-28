'use strict';

const crypto = require('node:crypto');
const {
  EVENT_TYPES,
  buildEnvelope,
  hostGroup,
  sanitizeId,
  sessionGroup,
} = require('./protocol');
const { sendToGroup: defaultSendToGroup } = require('./webPubSub');

const ASK_SOURCES = Object.freeze(['approval', 'question', 'decision']);
const ASK_OPTION_KINDS = Object.freeze(['allow_once', 'allow_always', 'deny', 'text']);
const DEFAULT_ASK_TTL_MS = 5 * 60 * 1000;
const MAX_ASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STORED_PENDING_ASKS = 20;
const MAX_SINGLE_ASK_JSON_CHARS = 24000;
const MAX_PENDING_ASKS_JSON_CHARS = 48000;
const MAX_ASK_QUESTIONS = 20;
const MAX_ASK_OPTIONS = 32;
const MAX_CODE_CHARS = 16000;
const MAX_ANSWER_TEXT_CHARS = 8000;
const MAX_OPTION_LABEL_CHARS = 240;

const ASK_SUPERSEDED_ERROR = 'This prompt is no longer active; refresh to view the current question.';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value, limit = 1000) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, limit);
}

function isSafeAnswerText(value, limit = MAX_ANSWER_TEXT_CHARS) {
  return typeof value === 'string'
    && value.length <= limit
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
}

function resolveTimestamps(input = {}, nowMs = Date.now(), defaultTtlMs = DEFAULT_ASK_TTL_MS) {
  const createdParsed = typeof input.createdAt === 'string' ? Date.parse(input.createdAt) : NaN;
  const createdMs = Number.isFinite(createdParsed) ? createdParsed : nowMs;
  const explicitExpires = typeof input.expiresAt === 'string' ? Date.parse(input.expiresAt) : NaN;
  let expiresMs;
  if (Number.isFinite(explicitExpires)) {
    expiresMs = explicitExpires;
  } else {
    const rawTtl = Number(input.ttlMs);
    const ttlMs = Number.isFinite(rawTtl) && rawTtl > 0
      ? Math.min(Math.floor(rawTtl), MAX_ASK_TTL_MS)
      : defaultTtlMs;
    expiresMs = createdMs + ttlMs;
  }
  return {
    createdAt: new Date(createdMs).toISOString(),
    expiresAt: new Date(expiresMs).toISOString(),
  };
}

function normalizeAskOption(raw, defaultKind = 'text') {
  if (typeof raw === 'string') {
    const label = cleanText(raw, MAX_OPTION_LABEL_CHARS);
    if (!label) return null;
    return { label, description: '', kind: ASK_OPTION_KINDS.includes(defaultKind) ? defaultKind : 'text' };
  }
  if (!isPlainObject(raw)) return null;
  const label = cleanText(String(raw.label ?? raw.title ?? raw.value ?? ''), MAX_OPTION_LABEL_CHARS);
  if (!label) return null;
  const description = cleanText(String(raw.description ?? ''), 500);
  const rawKind = String(raw.kind || defaultKind || 'text').trim().toLowerCase();
  const kind = ASK_OPTION_KINDS.includes(rawKind) ? rawKind : 'text';
  return { label, description, kind };
}

function normalizeAskQuestion(raw, index = 0, { defaultKind = 'text', defaultCustom = false } = {}) {
  const item = isPlainObject(raw) ? raw : { question: String(raw || '') };
  const rawOptions = Array.isArray(item.options) ? item.options : (Array.isArray(item.choices) ? item.choices : []);
  const options = [];
  const seenLabels = new Set();
  for (const opt of rawOptions) {
    if (options.length >= MAX_ASK_OPTIONS) break;
    const normalized = normalizeAskOption(opt, defaultKind);
    if (!normalized || seenLabels.has(normalized.label)) continue;
    seenLabels.add(normalized.label);
    options.push(normalized);
  }
  const id = sanitizeId(item.id, `q_${index}`);
  const header = cleanText(String(item.header ?? item.title ?? ''), 120);
  const question = cleanText(String(item.question ?? item.prompt ?? item.text ?? ''), 2000);
  const multi = Boolean(item.multi ?? item.multiSelect ?? item.multiple ?? false);
  const hasExplicitCustom = item.custom !== undefined || item.allowCustom !== undefined || item.allowFreeform !== undefined;
  const custom = hasExplicitCustom
    ? Boolean(item.custom ?? item.allowCustom ?? item.allowFreeform)
    : (options.length === 0 ? true : Boolean(defaultCustom));
  const secret = item.secret === true;
  return {
    id,
    header,
    question,
    multi,
    custom,
    ...(secret ? { secret: true } : {}),
    options,
  };
}

function normalizeApprovalAsk(input = {}, { nowMs = Date.now() } = {}) {
  const raw = isPlainObject(input) ? input : {};
  const id = sanitizeId(raw.id || raw.approvalId) || `apr_${crypto.randomBytes(6).toString('hex')}`;
  const sessionId = sanitizeId(raw.sessionId);
  const turnId = cleanText(String(raw.turnId || ''), 128);
  const toolName = cleanText(String(raw.toolName || ''), 120);
  const title = cleanText(String(raw.title || (toolName ? `Confirm action: ${toolName}` : 'Confirm action')), 240);
  const detail = cleanText(String(raw.detail ?? raw.summary ?? raw.description ?? ''), 2000);
  const rawCode = raw.code ?? raw.command ?? raw.diff ?? '';
  const code = typeof rawCode === 'string' ? rawCode.slice(0, MAX_CODE_CHARS) : '';
  const danger = raw.danger !== undefined
    ? Boolean(raw.danger)
    : (raw.isDangerous !== undefined
      ? Boolean(raw.isDangerous)
      : (String(raw.riskLevel || '').toLowerCase() === 'high'
        || String(raw.riskTier || '').toUpperCase() === 'L3'));
  const { createdAt, expiresAt } = resolveTimestamps(raw, nowMs, DEFAULT_ASK_TTL_MS);

  let questions;
  if (Array.isArray(raw.questions) && raw.questions.length > 0) {
    questions = raw.questions.slice(0, MAX_ASK_QUESTIONS).map((q, idx) => normalizeAskQuestion(q, idx));
  } else {
    const defaultOptions = [
      { label: 'Allow once', description: 'Approve this single action', kind: 'allow_once' },
      ...(raw.allowAlways === true
        ? [{ label: 'Allow always', description: 'Approve matching actions in this session', kind: 'allow_always' }]
        : []),
      { label: 'Deny', description: 'Reject this action', kind: 'deny' },
    ];
    const normalizedOptions = Array.isArray(raw.options) && raw.options.length > 0
      ? raw.options.slice(0, MAX_ASK_OPTIONS).map((opt) => normalizeAskOption(opt)).filter(Boolean)
      : defaultOptions;
    questions = [
      {
        id: 'approval',
        header: cleanText(String(raw.header || toolName || 'Approval'), 120),
        question: cleanText(String(raw.question || detail || title), 2000),
        multi: false,
        custom: Boolean(raw.custom ?? raw.allowCustom ?? false),
        ...(raw.secret === true ? { secret: true } : {}),
        options: normalizedOptions.length > 0 ? normalizedOptions : defaultOptions,
      },
    ];
  }

  const hostId = sanitizeId(raw.hostId);
  return {
    id,
    source: 'approval',
    sessionId,
    ...(hostId ? { hostId } : {}),
    turnId,
    title,
    detail,
    code,
    danger,
    questions,
    createdAt,
    expiresAt,
  };
}

function normalizeQuestionAsk(input = {}, { nowMs = Date.now() } = {}) {
  const raw = isPlainObject(input) ? input : {};
  const id = sanitizeId(raw.id || raw.questionId) || `q_${crypto.randomBytes(6).toString('hex')}`;
  const sessionId = sanitizeId(raw.sessionId);
  const turnId = cleanText(String(raw.turnId || ''), 128);
  const rawQuestions = Array.isArray(raw.questions) && raw.questions.length > 0
    ? raw.questions
    : (raw.question ? [raw] : []);
  const questions = rawQuestions
    .slice(0, MAX_ASK_QUESTIONS)
    .map((q, idx) => normalizeAskQuestion(q, idx, { defaultKind: 'text', defaultCustom: false }));
  const firstQuestion = questions[0]?.question || '';
  const title = cleanText(String(raw.title || questions[0]?.header || firstQuestion || 'Assistant question'), 240);
  const detail = cleanText(String(raw.detail ?? raw.description ?? ''), 2000);
  const rawCode = raw.code ?? raw.diff ?? '';
  const code = typeof rawCode === 'string' ? rawCode.slice(0, MAX_CODE_CHARS) : '';
  const danger = Boolean(raw.danger);
  const { createdAt, expiresAt } = resolveTimestamps(raw, nowMs, DEFAULT_ASK_TTL_MS);

  const hostId = sanitizeId(raw.hostId);
  return {
    id,
    source: 'question',
    sessionId,
    ...(hostId ? { hostId } : {}),
    turnId,
    title,
    detail,
    code,
    danger,
    questions,
    createdAt,
    expiresAt,
  };
}

function normalizeDecisionAsk(input = {}, { nowMs = Date.now() } = {}) {
  const raw = isPlainObject(input) ? input : {};
  const fallbackId = raw.workOrderId
    ? `dec_${sanitizeId(raw.workOrderId)}`
    : `dec_${crypto.randomBytes(6).toString('hex')}`;
  const id = sanitizeId(raw.id || raw.decisionId) || fallbackId;
  const sessionId = sanitizeId(raw.sessionId || raw.roomId);
  const turnId = cleanText(String(raw.turnId || raw.workOrderId || ''), 128);
  const brief = isPlainObject(raw.decisionBrief) ? raw.decisionBrief : null;
  const title = cleanText(String(raw.title || brief?.badgeLabel || 'Human decision required'), 240);
  const detail = cleanText(String(raw.detail ?? brief?.whatHappened ?? raw.summary ?? ''), 2000);
  const rawCode = raw.code ?? raw.diff ?? '';
  const code = typeof rawCode === 'string' ? rawCode.slice(0, MAX_CODE_CHARS) : '';
  const danger = raw.danger !== undefined
    ? Boolean(raw.danger)
    : Boolean(
      raw.pendingHumanApproval
      || String(raw.riskTier || raw.deliverySummary?.riskTier || '').toUpperCase() === 'L3',
    );
  const { createdAt, expiresAt } = resolveTimestamps(raw, nowMs, 24 * 60 * 60 * 1000);

  let questions;
  if (Array.isArray(raw.questions) && raw.questions.length > 0) {
    questions = raw.questions.slice(0, MAX_ASK_QUESTIONS).map((q, idx) => normalizeAskQuestion(q, idx));
  } else {
    const defaultOptions = [
      ...(raw.pendingHumanApproval
        ? [{ label: 'Approve', description: 'Approve this delivery', kind: 'allow_once' }]
        : []),
      { label: 'Request rework', description: 'Send concrete rework guidance', kind: 'text' },
      { label: 'Resolve / Close', description: 'Close without further execution', kind: 'deny' },
    ];
    const normalizedOptions = Array.isArray(raw.options) && raw.options.length > 0
      ? raw.options.slice(0, MAX_ASK_OPTIONS).map((opt) => normalizeAskOption(opt)).filter(Boolean)
      : defaultOptions;
    questions = [
      {
        id: 'decision',
        header: cleanText(String(raw.header || brief?.badgeLabel || 'Decision'), 120),
        question: cleanText(String(raw.question || brief?.whatToDo || detail || title), 2000),
        multi: false,
        custom: Boolean(raw.custom ?? raw.allowCustom ?? true),
        ...(raw.secret === true ? { secret: true } : {}),
        options: normalizedOptions.length > 0 ? normalizedOptions : defaultOptions,
      },
    ];
  }

  const hostId = sanitizeId(raw.hostId);
  return {
    id,
    source: 'decision',
    sessionId,
    ...(hostId ? { hostId } : {}),
    turnId,
    title,
    detail,
    code,
    danger,
    questions,
    createdAt,
    expiresAt,
  };
}

function normalizeAsk(input = {}, options = {}) {
  const raw = isPlainObject(input) ? input : {};
  const source = String(raw.source || '').trim().toLowerCase();
  if (source === 'approval') return normalizeApprovalAsk(raw, options);
  if (source === 'question') return normalizeQuestionAsk(raw, options);
  if (source === 'decision') return normalizeDecisionAsk(raw, options);
  if (raw.approvalId) return normalizeApprovalAsk(raw, options);
  if (raw.questionId || Array.isArray(raw.questions)) return normalizeQuestionAsk(raw, options);
  if (raw.decisionId || raw.workOrderId || raw.decisionBrief) return normalizeDecisionAsk(raw, options);
  return null;
}

function isAskExpired(ask, nowMs = Date.now()) {
  if (!ask || typeof ask !== 'object') return true;
  if (!ask.expiresAt) return false;
  const parsed = Date.parse(ask.expiresAt);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

function mapDecisionAliasToKind(rawDecision) {
  const token = String(rawDecision || '').trim().toLowerCase();
  if (token === 'allow_once' || token === 'allowed-once' || token === 'allow' || token === 'approve') return 'allow_once';
  if (token === 'allow_always' || token === 'allowed-always') return 'allow_always';
  if (token === 'deny' || token === 'rejected' || token === 'reject') return 'deny';
  return '';
}

function optionToBridgeDecision(kind) {
  if (kind === 'allow_once') return { bridgeDecision: 'allowed-once', allowAlways: false };
  if (kind === 'allow_always') return { bridgeDecision: 'allowed-once', allowAlways: true };
  if (kind === 'deny') return { bridgeDecision: 'rejected', allowAlways: false };
  return { bridgeDecision: '', allowAlways: false };
}

function validateSingleQuestionAnswer(q, item) {
  if (!isPlainObject(item)) {
    return { ok: false, error: `Answer for question "${q.id}" must be an object.` };
  }
  const hasSelected = item.selected !== undefined;
  const selected = hasSelected ? item.selected : [];
  if (!Array.isArray(selected) || selected.length > MAX_ASK_OPTIONS) {
    return { ok: false, error: `Selected options for "${q.id}" must be a bounded array.` };
  }
  const cleanSelected = [];
  for (const val of selected) {
    if (!isSafeAnswerText(val, 1000) || !val.trim()) {
      return { ok: false, error: `Invalid option value for "${q.id}".` };
    }
    cleanSelected.push(val);
  }
  const uniqueSelected = Array.from(new Set(cleanSelected));
  if (!q.multi && uniqueSelected.length > 1) {
    return { ok: false, error: `Question "${q.id}" allows only a single selection.` };
  }
  const allowedLabels = new Set((q.options || []).map((opt) => opt.label));
  if (uniqueSelected.length > 0) {
    if (allowedLabels.size === 0) {
      return { ok: false, error: `Question "${q.id}" does not define selectable options.` };
    }
    for (const label of uniqueSelected) {
      if (!allowedLabels.has(label)) {
        return { ok: false, error: `Selection "${label}" is not a valid option for "${q.id}".` };
      }
    }
  }
  const hasCustom = item.custom !== undefined && item.custom !== null && item.custom !== '';
  let customValue = '';
  if (hasCustom) {
    if (!q.custom) {
      return { ok: false, error: `Question "${q.id}" does not allow custom freeform answers.` };
    }
    if (!isSafeAnswerText(item.custom, MAX_ANSWER_TEXT_CHARS)) {
      return { ok: false, error: `Custom answer for "${q.id}" is invalid or too long.` };
    }
    customValue = item.custom.trim();
  }
  if (uniqueSelected.length === 0 && !customValue) {
    return { ok: false, error: `Question "${q.id}" requires a selection or custom answer.` };
  }
  const matchedOption = uniqueSelected.length === 1
    ? (q.options || []).find((opt) => opt.label === uniqueSelected[0]) || null
    : null;
  return {
    ok: true,
    answer: {
      id: q.id,
      selected: uniqueSelected,
      ...(customValue ? { custom: customValue } : {}),
    },
    storedAnswer: q.secret === true
      ? {
        id: q.id,
        selected: uniqueSelected.length > 0 ? ['[redacted]'] : [],
        ...(customValue ? { custom: '[redacted]' } : {}),
      }
      : {
        id: q.id,
        selected: uniqueSelected,
        ...(customValue ? { custom: customValue } : {}),
      },
    matchedOption,
  };
}

function validateAskAnswer(ask, answerPayload) {
  if (!ask || typeof ask !== 'object') {
    return { ok: false, error: 'Missing ask definition.' };
  }
  if (!isPlainObject(answerPayload)) {
    return { ok: false, error: 'Answer payload must be a JSON object.' };
  }
  if (answerPayload.cancelled !== undefined && typeof answerPayload.cancelled !== 'boolean') {
    return { ok: false, error: 'cancelled must be a boolean.' };
  }
  const questions = Array.isArray(ask.questions) ? ask.questions : [];
  if (questions.length === 0) {
    return { ok: false, error: 'Ask has no answerable questions.' };
  }

  if (answerPayload.cancelled === true) {
    return {
      ok: true,
      cancelled: true,
      decisionKind: ask.source === 'approval' ? 'deny' : '',
      bridgeDecision: ask.source === 'approval' ? 'rejected' : '',
      allowAlways: false,
      bridgeAnswers: [],
      storedAnswer: { cancelled: true, answers: [] },
    };
  }

  // Direct decision shorthand for single-question approval/decision asks: { decision: 'allow_once' | 'allow_always' | 'deny' }
  if (answerPayload.decision !== undefined && questions.length === 1) {
    const q = questions[0];
    const desiredKind = mapDecisionAliasToKind(answerPayload.decision);
    const matchingOption = (q.options || []).find((opt) => (
      (desiredKind && opt.kind === desiredKind) || opt.label === answerPayload.decision
    ));
    if (!matchingOption) {
      return { ok: false, error: `Decision "${String(answerPayload.decision)}" is not allowed for this prompt.` };
    }
    const customRaw = answerPayload.custom ?? answerPayload.note;
    const hasCustom = customRaw !== undefined && customRaw !== null && customRaw !== '';
    if (hasCustom && !q.custom) {
      return { ok: false, error: 'This prompt does not allow custom freeform text.' };
    }
    if (hasCustom && !isSafeAnswerText(customRaw, MAX_ANSWER_TEXT_CHARS)) {
      return { ok: false, error: 'Custom answer text is invalid or too long.' };
    }
    const customTrimmed = hasCustom ? customRaw.trim() : '';
    const bridge = optionToBridgeDecision(matchingOption.kind);
    const answerEntry = {
      id: q.id,
      selected: [matchingOption.label],
      ...(customTrimmed ? { custom: customTrimmed } : {}),
    };
    return {
      ok: true,
      cancelled: false,
      decisionKind: matchingOption.kind,
      bridgeDecision: bridge.bridgeDecision,
      allowAlways: bridge.allowAlways,
      bridgeAnswers: [answerEntry],
      storedAnswer: {
        decision: matchingOption.kind,
        answers: [q.secret === true ? { id: q.id, selected: ['[redacted]'], ...(customTrimmed ? { custom: '[redacted]' } : {}) } : answerEntry],
      },
    };
  }

  let candidateAnswers;
  if (Array.isArray(answerPayload.answers)) {
    candidateAnswers = answerPayload.answers;
  } else if (questions.length === 1 && (answerPayload.selected !== undefined || answerPayload.custom !== undefined || answerPayload.note !== undefined)) {
    candidateAnswers = [{
      id: questions[0].id,
      ...(answerPayload.selected !== undefined ? { selected: answerPayload.selected } : {}),
      ...(answerPayload.custom !== undefined
        ? { custom: answerPayload.custom }
        : (answerPayload.note !== undefined ? { custom: answerPayload.note } : {})),
    }];
  } else {
    return { ok: false, error: 'Supply answers matching the prompt questions.' };
  }

  if (candidateAnswers.length === 0 || candidateAnswers.length > MAX_ASK_QUESTIONS) {
    return { ok: false, error: 'Supply at least one valid answer.' };
  }

  const questionIds = new Set(questions.map((q) => q.id));
  const answerById = new Map();
  for (let i = 0; i < candidateAnswers.length; i += 1) {
    const rawAns = candidateAnswers[i];
    if (!isPlainObject(rawAns)) {
      return { ok: false, error: 'Each answer entry must be an object.' };
    }
    const targetId = rawAns.id !== undefined ? String(rawAns.id) : (questions.length === 1 ? questions[0].id : '');
    if (!targetId || !questionIds.has(targetId)) {
      return { ok: false, error: `Unknown question id "${targetId}".` };
    }
    if (answerById.has(targetId)) {
      return { ok: false, error: `Duplicate answer for question "${targetId}".` };
    }
    answerById.set(targetId, rawAns);
  }

  const bridgeAnswers = [];
  const storedAnswers = [];
  let matchedFirstOption = null;
  for (const q of questions) {
    const rawAns = answerById.get(q.id);
    if (!rawAns) {
      return { ok: false, error: `Missing answer for question "${q.id}".` };
    }
    const checked = validateSingleQuestionAnswer(q, rawAns);
    if (!checked.ok) return checked;
    bridgeAnswers.push(checked.answer);
    storedAnswers.push(checked.storedAnswer);
    if (!matchedFirstOption && checked.matchedOption) {
      matchedFirstOption = checked.matchedOption;
    }
  }

  const bridge = matchedFirstOption ? optionToBridgeDecision(matchedFirstOption.kind) : { bridgeDecision: '', allowAlways: false };
  return {
    ok: true,
    cancelled: false,
    decisionKind: matchedFirstOption ? matchedFirstOption.kind : '',
    bridgeDecision: bridge.bridgeDecision,
    allowAlways: bridge.allowAlways,
    bridgeAnswers,
    storedAnswer: {
      ...(matchedFirstOption ? { decision: matchedFirstOption.kind } : {}),
      answers: storedAnswers,
    },
  };
}

function projectPendingAsks(rawAsks, nowMs = Date.now()) {
  const list = Array.isArray(rawAsks) ? rawAsks.filter((entry) => entry && typeof entry === 'object' && entry.id) : [];
  return list.map((entry) => {
    if (entry.status === 'pending' && isAskExpired(entry, nowMs)) {
      return { ...entry, status: 'expired' };
    }
    return entry;
  });
}

function findActivePendingAsk(session, nowMs = Date.now()) {
  const asks = projectPendingAsks(session?.pendingAsks, nowMs);
  for (let i = asks.length - 1; i >= 0; i -= 1) {
    if (asks[i].status === 'pending') return asks[i];
  }
  return null;
}

async function getActiveSessionAsk(store, sessionId, { nowMs = Date.now() } = {}) {
  const cleanSessionId = sanitizeId(sessionId);
  if (!cleanSessionId || !store || typeof store.getSession !== 'function') return null;
  const session = await store.getSession(cleanSessionId);
  if (!session) return null;
  return findActivePendingAsk(session, nowMs);
}

function compactClosedAsk(entry) {
  return {
    id: entry.id,
    source: entry.source,
    status: entry.status,
    ...(entry.hostId ? { hostId: entry.hostId } : {}),
    ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
    ...(entry.answeredAt ? { answeredAt: entry.answeredAt } : {}),
    ...(entry.answeredBy ? { answeredBy: entry.answeredBy } : {}),
    ...(entry.supersededAt ? { supersededAt: entry.supersededAt } : {}),
    ...(entry.supersededBy ? { supersededBy: entry.supersededBy } : {}),
  };
}

function fitPendingAsksToBudget(entries, { maxEntries = MAX_STORED_PENDING_ASKS, maxChars = MAX_PENDING_ASKS_JSON_CHARS } = {}) {
  let list = entries
    .filter((entry) => entry && entry.status !== 'expired')
    .map((entry) => (entry.status === 'pending' ? entry : compactClosedAsk(entry)));
  if (list.length > maxEntries) list = list.slice(-maxEntries);
  while (list.length > 1 && JSON.stringify(list).length > maxChars) {
    const closedIdx = list.findIndex((entry) => entry.status !== 'pending');
    if (closedIdx >= 0) list.splice(closedIdx, 1);
    else list.shift();
  }
  return list;
}

async function registerSessionAsk(store, sessionId, rawAsk, { nowMs = Date.now(), supersedeExisting = true, hostId = '' } = {}) {
  const cleanSessionId = sanitizeId(sessionId);
  if (!cleanSessionId) {
    return { ok: false, status: 400, code: 'INVALID_SESSION_ID', error: 'Missing or invalid sessionId.' };
  }
  const forcedHostId = sanitizeId(hostId);
  const input = {
    ...(isPlainObject(rawAsk) ? rawAsk : {}),
    sessionId: cleanSessionId,
    ...(forcedHostId ? { hostId: forcedHostId } : {}),
  };
  const normalized = normalizeAsk(input, { nowMs });
  if (!normalized || !ASK_SOURCES.includes(normalized.source) || !normalized.questions.length) {
    return { ok: false, status: 400, code: 'INVALID_ASK', error: 'Invalid ask payload; source and at least one question are required.' };
  }
  if (JSON.stringify({ ...normalized, status: 'pending' }).length > MAX_SINGLE_ASK_JSON_CHARS) {
    return { ok: false, status: 400, code: 'INVALID_ASK', error: 'Ask payload exceeds maximum allowed size.' };
  }

  const nowIso = new Date(nowMs).toISOString();
  const { session, result } = await store.mutateSession(cleanSessionId, (latest) => {
    if (latest.relayOnly === true) {
      return {
        abort: true,
        result: {
          ok: false,
          status: 403,
          code: 'RELAY_ONLY_NO_CLOUD_STORAGE',
          error: 'Relay-only sessions do not persist asks to cloud storage.',
        },
      };
    }
    const existingList = projectPendingAsks(latest.pendingAsks, nowMs);
    const sameExisting = existingList.find((entry) => entry.id === normalized.id);
    if (sameExisting) {
      if (sameExisting.status === 'pending') {
        return { abort: true, result: { ok: true, status: 200, ask: sameExisting, deduplicated: true } };
      }
      return {
        abort: true,
        result: {
          ok: false,
          status: 409,
          code: 'ASK_ALREADY_CONSUMED',
          error: 'An ask with this askId has already been closed.',
          currentAskId: findActivePendingAsk({ pendingAsks: existingList }, nowMs)?.id || null,
        },
      };
    }

    const effectiveHostId = normalized.hostId || sanitizeId(latest.hostId);
    const updated = existingList.map((entry) => (
      supersedeExisting && entry.status === 'pending'
        ? compactClosedAsk({ ...entry, status: 'superseded', supersededAt: nowIso, supersededBy: normalized.id })
        : entry
    ));
    const storedAsk = { ...normalized, ...(effectiveHostId ? { hostId: effectiveHostId } : {}), status: 'pending' };
    if (JSON.stringify(storedAsk).length > MAX_SINGLE_ASK_JSON_CHARS) {
      return { abort: true, result: { ok: false, status: 400, code: 'INVALID_ASK', error: 'Ask payload exceeds maximum allowed size.' } };
    }
    updated.push(storedAsk);
    return {
      patch: { pendingAsks: fitPendingAsksToBudget(updated) },
      result: { ok: true, status: 201, ask: storedAsk },
    };
  });

  if (!session) {
    return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', error: 'Session not found.' };
  }
  return result;
}

async function respondToSessionAsk(
  store,
  sessionId,
  askId,
  answerPayload,
  { actorMemberId = '', nowMs = Date.now(), sendToGroup = defaultSendToGroup } = {},
) {
  const cleanSessionId = sanitizeId(sessionId);
  const cleanAskId = sanitizeId(askId);
  if (!cleanSessionId || !cleanAskId) {
    return { ok: false, status: 400, code: 'INVALID_ASK_REQUEST', error: 'Missing sessionId or askId.' };
  }

  const nowIso = new Date(nowMs).toISOString();
  const { session, result } = await store.mutateSession(cleanSessionId, (latest) => {
    const projected = projectPendingAsks(latest.pendingAsks, nowMs);
    const currentActive = findActivePendingAsk({ pendingAsks: projected }, nowMs);
    const targetIdx = projected.findIndex((entry) => entry.id === cleanAskId);
    const target = targetIdx >= 0 ? projected[targetIdx] : null;

    if (!target || target.status !== 'pending' || !currentActive || currentActive.id !== cleanAskId) {
      return {
        abort: true,
        result: {
          ok: false,
          status: 409,
          code: 'ASK_SUPERSEDED',
          error: ASK_SUPERSEDED_ERROR,
          currentAskId: currentActive ? currentActive.id : null,
        },
      };
    }

    const validation = validateAskAnswer(target, answerPayload);
    if (!validation.ok) {
      return {
        abort: true,
        result: {
          ok: false,
          status: 400,
          code: 'INVALID_ASK_ANSWER',
          error: validation.error,
        },
      };
    }

    const answeredBy = String(actorMemberId || '').slice(0, 64);
    const consumed = { ...target, status: 'answered', answeredAt: nowIso, answeredBy, answer: validation.storedAnswer };
    const nextAsks = projected.slice();
    nextAsks[targetIdx] = compactClosedAsk(consumed);
    return {
      patch: { pendingAsks: fitPendingAsksToBudget(nextAsks) },
      result: { ok: true, status: 200, ask: consumed, validation },
    };
  });

  if (!session) {
    return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', error: 'Session not found.' };
  }
  if (!result || !result.ok) {
    return result || { ok: false, status: 500, code: 'ASK_UPDATE_FAILED', error: 'Unable to update ask.' };
  }

  const { ask, validation } = result;
  const targetHostId = sanitizeId(ask.hostId || session.hostId);
  const isApprovalEnvelope = ask.source === 'approval'
    || (ask.source === 'decision' && Boolean(validation.bridgeDecision));
  const envelopeType = isApprovalEnvelope
    ? EVENT_TYPES.TURN_APPROVAL_DECISION
    : EVENT_TYPES.TURN_QUESTION_ANSWER;
  const envelopeMeta = {
    sessionId: cleanSessionId,
    ...(targetHostId ? { hostId: targetHostId } : {}),
    ...(ask.turnId ? { turnId: ask.turnId } : {}),
  };
  const approvalPayload = {
    approvalId: ask.id,
    askId: ask.id,
    decision: validation.bridgeDecision || 'rejected',
    ...(validation.allowAlways ? { scope: 'always' } : {}),
    answeredBy: ask.answeredBy,
    answeredAt: ask.answeredAt,
  };
  const hostEnvelope = buildEnvelope(envelopeType, isApprovalEnvelope ? approvalPayload : {
    questionId: ask.id,
    askId: ask.id,
    cancelled: Boolean(validation.cancelled),
    answers: validation.bridgeAnswers,
    answeredBy: ask.answeredBy,
    answeredAt: ask.answeredAt,
  }, envelopeMeta);
  const sessionEnvelope = buildEnvelope(envelopeType, isApprovalEnvelope ? approvalPayload : {
    questionId: ask.id,
    askId: ask.id,
    cancelled: Boolean(validation.cancelled),
    answers: validation.storedAnswer.answers,
    answeredBy: ask.answeredBy,
    answeredAt: ask.answeredAt,
  }, envelopeMeta);

  let hostDispatched = false;
  let sessionDispatched = false;
  if (typeof sendToGroup === 'function') {
    if (targetHostId) {
      const hostRes = await sendToGroup({ group: hostGroup(targetHostId), message: hostEnvelope }).catch(() => null);
      hostDispatched = Boolean(hostRes && hostRes.sent);
    }
    const sessRes = await sendToGroup({ group: sessionGroup(cleanSessionId), message: sessionEnvelope }).catch(() => null);
    sessionDispatched = Boolean(sessRes && sessRes.sent);
  }

  return {
    ok: true,
    status: 200,
    ask,
    envelopeType,
    dispatched: {
      host: hostDispatched,
      session: sessionDispatched,
    },
  };
}

module.exports = {
  ASK_SOURCES,
  ASK_OPTION_KINDS,
  DEFAULT_ASK_TTL_MS,
  MAX_ASK_TTL_MS,
  MAX_STORED_PENDING_ASKS,
  MAX_SINGLE_ASK_JSON_CHARS,
  MAX_PENDING_ASKS_JSON_CHARS,
  ASK_SUPERSEDED_ERROR,
  normalizeAskOption,
  normalizeAskQuestion,
  normalizeApprovalAsk,
  normalizeQuestionAsk,
  normalizeDecisionAsk,
  normalizeAsk,
  validateAskAnswer,
  compactClosedAsk,
  fitPendingAsksToBudget,
  projectPendingAsks,
  findActivePendingAsk,
  registerSessionAsk,
  getActiveSessionAsk,
  respondToSessionAsk,
};
