'use strict';

const crypto = require('node:crypto');
const { ROLES, sanitizeId } = require('./protocol');

const MAX_DECISIONS = 20;
const MAX_REGISTRY_JSON_CHARS = 28_000;
const CAS_MAX_RETRIES = 4;
const ALLOWED_CATEGORIES = Object.freeze(['l3_merge', 'design_choice', 'host_action', 'chief_handoff', 'other']);
const ALLOWED_STATUSES = Object.freeze(['pending', 'resolved', 'dismissed']);
const ALLOWED_WAKE_STATUSES = Object.freeze([
  'dispatched',
  'queued',
  'approval_dispatched',
  'question_dispatched',
  'host_synced',
  'write_back_only',
  'dispatch_failed',
  'forbidden',
  'skipped',
  'dismissed',
]);
const TERMINAL_WAKE_OK_STATUSES = new Set([
  'dispatched',
  'queued',
  'approval_dispatched',
  'question_dispatched',
  'host_synced',
  'dismissed',
]);
const ALLOWED_OPTION_STYLES = Object.freeze(['primary', 'secondary', 'danger']);
const DEFAULT_OPTIONS = Object.freeze([
  Object.freeze({ id: 'approve', label: '确认批准', style: 'primary' }),
  Object.freeze({ id: 'defer', label: '暂缓', style: 'secondary' }),
]);

const OPTION_ID_RE = /^[a-zA-Z0-9_.:-]{1,40}$/;
const HEAD_SHA_RE = /^[0-9a-f]{7,40}$/i;
const GITHUB_PR_PATH_RE = /^\/[^/]+\/[^/]+\/pull\/\d+(?:\/.*)?$/i;
const ADO_PR_PATH_RE = /^\/[^/]+\/.+\/pullrequest\/\d+(?:\/.*)?$/i;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cleanSingleLine(raw) {
  return typeof raw === 'string' ? raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim() : '';
}

function cleanMultiline(raw) {
  return typeof raw === 'string' ? raw.replace(/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/g, ' ').trim() : '';
}

function validatePrUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: '' };
  if (typeof raw !== 'string') return { ok: false, error: 'prUrl must be a string.' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: '' };
  if (trimmed.length > 512) return { ok: false, error: 'prUrl is too long.' };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'prUrl must be a valid HTTPS pull request URL.' };
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return { ok: false, error: 'prUrl must use HTTPS without embedded credentials.' };
  }
  const host = parsed.hostname.toLowerCase();
  const isGithubPr = host === 'github.com' && GITHUB_PR_PATH_RE.test(parsed.pathname);
  const isAdoPr = host === 'dev.azure.com' && ADO_PR_PATH_RE.test(parsed.pathname);
  if (!isGithubPr && !isAdoPr) {
    return { ok: false, error: 'prUrl must be a GitHub or Azure DevOps pull request URL.' };
  }
  parsed.hash = '';
  return { ok: true, value: parsed.toString() };
}

function validatePrNumber(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    return { ok: false, error: 'prNumber must be a positive integer.' };
  }
  return { ok: true, value: n };
}

function validateHeadSha(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: '' };
  if (typeof raw !== 'string') return { ok: false, error: 'headSha must be a string.' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: '' };
  if (!HEAD_SHA_RE.test(trimmed)) {
    return { ok: false, error: 'headSha must be 7 to 40 hexadecimal characters.' };
  }
  return { ok: true, value: trimmed.toLowerCase() };
}

function validateOptions(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, value: DEFAULT_OPTIONS.map((o) => ({ ...o })) };
  }
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 3) {
    return { ok: false, error: 'options must be an array of 1 to 3 items.' };
  }
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) return { ok: false, error: 'Each option must be an object.' };
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id || !OPTION_ID_RE.test(id)) {
      return { ok: false, error: 'Option id must be 1 to 40 safe characters.' };
    }
    if (seen.has(id)) return { ok: false, error: `Duplicate option id: ${id}.` };
    seen.add(id);
    const label = cleanSingleLine(entry.label);
    if (!label || label.length > 60) {
      return { ok: false, error: 'Option label must be 1 to 60 characters.' };
    }
    const style = entry.style === undefined || entry.style === null || entry.style === ''
      ? 'secondary'
      : String(entry.style).trim().toLowerCase();
    if (!ALLOWED_OPTION_STYLES.includes(style)) {
      return { ok: false, error: `Invalid option style: ${style}.` };
    }
    out.push({ id, label, style });
  }
  return { ok: true, value: out };
}

function evictResolvedIfNeeded(items, incomingDecision = null, protectedKey = '') {
  const needsEviction = () => {
    const count = Object.keys(items).length + (incomingDecision ? 1 : 0);
    if (count > MAX_DECISIONS) return true;
    const probe = incomingDecision ? { ...items, [incomingDecision.decisionId]: incomingDecision } : items;
    return JSON.stringify({ items: probe }).length > MAX_REGISTRY_JSON_CHARS;
  };
  while (needsEviction()) {
    let oldestKey = '';
    let oldestStamp = '';
    for (const [key, item] of Object.entries(items)) {
      if (!item || item.status === 'pending' || (protectedKey && key === protectedKey)) continue;
      const stamp = `${String(item.resolvedAt || item.createdAt || '')}|${key}`;
      if (!oldestKey || stamp < oldestStamp) {
        oldestKey = key;
        oldestStamp = stamp;
      }
    }
    if (!oldestKey) return false;
    delete items[oldestKey];
  }
  return true;
}

function sanitizeQuestionPayload(raw) {
  if (!isPlainObject(raw) || !Array.isArray(raw.questions)) return null;
  const out = [];
  for (const q of raw.questions.slice(0, 5)) {
    if (!isPlainObject(q)) continue;
    const id = typeof q.id === 'string' ? sanitizeId(q.id.slice(0, 60)) : '';
    const question = cleanMultiline(q.question || '').slice(0, 400);
    if (!id || !question) continue;
    const header = cleanSingleLine(q.header || '').slice(0, 80);
    const detail = cleanMultiline(q.detail || '').slice(0, 300);
    const options = Array.isArray(q.options)
      ? q.options.slice(0, 8).map((opt) => {
        if (!isPlainObject(opt)) return null;
        const label = cleanSingleLine(opt.label || '').slice(0, 80);
        if (!label) return null;
        const description = cleanSingleLine(opt.description || '').slice(0, 140);
        return description ? { label, description } : { label };
      }).filter(Boolean)
      : [];
    out.push({
      id,
      ...(header ? { header } : {}),
      question,
      ...(detail ? { detail } : {}),
      options,
      multiSelect: Boolean(q.multiSelect),
      allowCustom: q.allowCustom !== false,
    });
  }
  if (out.length === 0) return null;
  const payload = { questions: out };
  return JSON.stringify(payload).length <= 4000 ? payload : { questions: out.slice(0, 1) };
}

async function createHumanDecision(store, input = {}) {
  const {
    memberId,
    sourceSessionId = '',
    sourceTurnId = '',
    sourceSessionTitle = '',
    approvalId = '',
    hostActionRunId = '',
    chiefHandoffRunId = '',
    chiefHandoffFingerprint = '',
    chiefHandoffSince = 0,
    questionId = '',
    questionPayload = null,
    hostId = '',
    title,
    summary,
    copyText = '',
    category = 'other',
    prUrl,
    prNumber,
    headSha,
    options,
    now = Date.now(),
  } = input;

  const safeMemberId = sanitizeId(memberId || '');
  if (!safeMemberId) return { ok: false, status: 400, error: 'Invalid memberId.' };

  const cleanTitle = cleanSingleLine(title);
  if (!cleanTitle || cleanTitle.length > 120) {
    return { ok: false, status: 400, error: 'title must be 1 to 120 characters.' };
  }
  const cleanSummary = cleanMultiline(summary);
  if (!cleanSummary || cleanSummary.length > 500) {
    return { ok: false, status: 400, error: 'summary must be 1 to 500 characters.' };
  }
  const cleanCopyText = typeof copyText === 'string' && copyText.trim()
    ? cleanMultiline(copyText).slice(0, 6000)
    : '';
  const cleanCategory = category === undefined || category === null || category === ''
    ? 'other'
    : String(category).trim().toLowerCase();
  if (!ALLOWED_CATEGORIES.includes(cleanCategory)) {
    return { ok: false, status: 400, error: `Invalid category: ${cleanCategory}.` };
  }

  const prUrlCheck = validatePrUrl(prUrl);
  if (!prUrlCheck.ok) return { ok: false, status: 400, error: prUrlCheck.error };

  const prNumCheck = validatePrNumber(prNumber);
  if (!prNumCheck.ok) return { ok: false, status: 400, error: prNumCheck.error };

  const shaCheck = validateHeadSha(headSha);
  if (!shaCheck.ok) return { ok: false, status: 400, error: shaCheck.error };

  const optionsCheck = validateOptions(options);
  if (!optionsCheck.ok) return { ok: false, status: 400, error: optionsCheck.error };

  const safeSourceSessionId = sanitizeId(sourceSessionId || '');
  const safeSourceTurnId = sanitizeId(sourceTurnId || '');
  const safeApprovalId = typeof approvalId === 'string' ? sanitizeId(approvalId.slice(0, 80)) : '';
  const safeHostActionRunId = typeof hostActionRunId === 'string' && hostActionRunId.startsWith('hac_')
    ? sanitizeId(hostActionRunId.slice(0, 80))
    : '';
  const safeChiefHandoffRunId = typeof chiefHandoffRunId === 'string' && chiefHandoffRunId.startsWith('chh_')
    ? sanitizeId(chiefHandoffRunId.slice(0, 80))
    : '';
  const safeQuestionId = typeof questionId === 'string' ? sanitizeId(questionId.slice(0, 80)) : '';
  const safeQuestionPayload = safeQuestionId ? sanitizeQuestionPayload(questionPayload) : null;
  const safeHostId = typeof hostId === 'string' ? sanitizeId(hostId.slice(0, 80)) : '';
  const cleanSessionTitle = cleanSingleLine(sourceSessionTitle).slice(0, 120);
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  for (let attempt = 0; attempt < CAS_MAX_RETRIES; attempt += 1) {
    const current = await store.getHumanDecisions();
    const etag = current?.etag;
    const items = isPlainObject(current?.value?.items) ? { ...current.value.items } : {};

    for (const existing of Object.values(items)) {
      if (!existing || existing.status !== 'pending' || existing.memberId !== safeMemberId) continue;
      // Compare inside the inbox CAS so simultaneous turns cannot both create cards.
      if (safeChiefHandoffRunId && chiefHandoffFingerprint && existing.chiefHandoffRunId
        && existing.sourceSessionId === safeSourceSessionId && existing.chiefHandoffFingerprint === chiefHandoffFingerprint
        && Date.parse(existing.createdAt) >= chiefHandoffSince) {
        return { ok: true, deduplicated: true, decision: structuredClone(existing) };
      }
      if (safeApprovalId && existing.approvalId) {
        if (existing.approvalId === safeApprovalId) {
          return { ok: true, deduplicated: true, decision: structuredClone(existing) };
        }
        continue;
      }
      if (safeQuestionId && existing.questionId) {
        if (existing.questionId === safeQuestionId) {
          return { ok: true, deduplicated: true, decision: structuredClone(existing) };
        }
        continue;
      }
      if (
        !safeApprovalId &&
        !existing.approvalId &&
        !safeQuestionId &&
        !existing.questionId &&
        (existing.sourceSessionId || '') === safeSourceSessionId &&
        existing.title === cleanTitle &&
        (existing.headSha || '') === shaCheck.value
      ) {
        return { ok: true, deduplicated: true, decision: structuredClone(existing) };
      }
    }

    const decisionId = `dec_${nowMs.toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
    const decision = {
      id: decisionId,
      decisionId,
      memberId: safeMemberId,
      sourceSessionId: safeSourceSessionId,
      sourceTurnId: safeSourceTurnId,
      sourceSessionTitle: cleanSessionTitle,
      ...(safeApprovalId ? { approvalId: safeApprovalId } : {}),
      ...(safeHostActionRunId ? { hostActionRunId: safeHostActionRunId } : {}),
      ...(safeChiefHandoffRunId ? { chiefHandoffRunId: safeChiefHandoffRunId } : {}),
      ...(safeChiefHandoffRunId && chiefHandoffFingerprint ? { chiefHandoffFingerprint } : {}),
      ...(safeQuestionId ? { questionId: safeQuestionId } : {}),
      ...(safeQuestionPayload ? { questionPayload: safeQuestionPayload } : {}),
      ...(safeHostId ? { hostId: safeHostId } : {}),
      title: cleanTitle,
      summary: cleanSummary,
      ...(cleanCopyText ? { copyText: cleanCopyText } : {}),
      category: cleanCategory,
      prUrl: prUrlCheck.value,
      prNumber: prNumCheck.value,
      headSha: shaCheck.value,
      options: optionsCheck.value.map((o) => ({ ...o })),
      status: 'pending',
      chosenOption: null,
      note: '',
      resolvedBy: '',
      createdAt: nowIso,
      resolvedAt: '',
    };

    if (!evictResolvedIfNeeded(items, decision)) {
      return { ok: false, status: 409, error: 'Decision inbox is full of pending items.' };
    }

    items[decisionId] = decision;
    const saved = await store.saveHumanDecisions(etag, { items });
    if (saved) {
      return { ok: true, deduplicated: false, decision: structuredClone(decision) };
    }
  }

  return { ok: false, status: 409, error: 'Concurrent decision update conflict. Please retry.' };
}

async function listHumanDecisions(store, { memberId = '', includeAll = false, status = 'all' } = {}) {
  const safeMemberId = sanitizeId(memberId || '');
  const cleanStatus = String(status || 'all').trim().toLowerCase();
  const current = await store.getHumanDecisions();
  const rawItems = isPlainObject(current?.value?.items) ? Object.values(current.value.items) : [];

  const visible = rawItems.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    return includeAll === true || (safeMemberId && item.memberId === safeMemberId);
  });

  const pendingCount = visible.reduce((acc, item) => acc + (item.status === 'pending' ? 1 : 0), 0);

  const filtered = cleanStatus === 'all'
    ? visible
    : visible.filter((item) => item.status === cleanStatus);

  filtered.sort((a, b) => {
    const pa = a.status === 'pending' ? 0 : 1;
    const pb = b.status === 'pending' ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const timeCmp = String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    if (timeCmp !== 0) return timeCmp;
    return String(b.decisionId || '').localeCompare(String(a.decisionId || ''));
  });

  return {
    items: filtered.map((item) => structuredClone(item)),
    pendingCount,
  };
}

async function resolveHumanDecision(store, input = {}) {
  const {
    decisionId,
    member,
    optionId = '',
    note = '',
    action = 'resolve',
    hostScope = null,
    now = Date.now(),
  } = input;

  const safeDecisionId = sanitizeId(decisionId || '');
  if (!safeDecisionId) return { ok: false, status: 400, error: 'Invalid decisionId.' };
  if (!member || !sanitizeId(member.memberId || '')) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  const cleanAction = String(action || 'resolve').trim().toLowerCase();
  if (cleanAction !== 'resolve' && cleanAction !== 'dismiss' && cleanAction !== 'mark_expired') {
    return { ok: false, status: 400, error: 'action must be resolve, dismiss, or mark_expired.' };
  }

  if (note !== undefined && note !== null && typeof note !== 'string') {
    return { ok: false, status: 400, error: 'note must be a string.' };
  }
  const cleanNote = cleanMultiline(note || '');
  if (cleanNote.length > 500) {
    return { ok: false, status: 400, error: 'note must be at most 500 characters.' };
  }

  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  for (let attempt = 0; attempt < CAS_MAX_RETRIES; attempt += 1) {
    const current = await store.getHumanDecisions();
    const etag = current?.etag;
    const items = isPlainObject(current?.value?.items) ? { ...current.value.items } : {};
    const existing = items[safeDecisionId];
    if (!existing) {
      return { ok: false, status: 404, error: 'Decision not found.' };
    }
    if (member.role !== ROLES.OWNER && existing.memberId !== member.memberId) {
      return { ok: false, status: 403, error: 'Forbidden' };
    }
    if (hostScope) {
      if (existing.chiefHandoffRunId || existing.hostActionRunId) {
        return {
          ok: false,
          status: 403,
          error: 'Only signed-in members may resolve Hub-authoritative approval decisions.',
        };
      }
      const scopeHostId = sanitizeId(hostScope.hostId || '');
      const scopeSessionId = sanitizeId(hostScope.sessionId || '');
      if (
        (!existing.approvalId && !existing.questionId) ||
        !scopeHostId ||
        !scopeSessionId ||
        existing.hostId !== scopeHostId ||
        existing.sourceSessionId !== scopeSessionId
      ) {
        return {
          ok: false,
          status: 403,
          error: 'Host may only sync-close its own approval- or question-bound session decisions.',
        };
      }
    } else if (cleanAction === 'mark_expired') {
      return { ok: false, status: 403, error: 'Only the originating host may mark a question expired.' };
    }
    if (existing.status !== 'pending') {
      return { ok: true, alreadyResolved: true, item: structuredClone(existing) };
    }

    let next;
    if (cleanAction === 'mark_expired') {
      if (!existing.questionId) {
        return { ok: false, status: 400, error: 'mark_expired is only valid for question-bound decisions.' };
      }
      next = {
        ...existing,
        questionTimedOut: true,
        questionTimedOutAt: nowIso,
      };
    } else if (cleanAction === 'dismiss') {
      next = {
        ...existing,
        status: 'dismissed',
        chosenOption: null,
        note: cleanNote,
        resolvedBy: member.memberId,
        resolvedAt: nowIso,
      };
    } else {
      const cleanOptionId = typeof optionId === 'string' ? optionId.trim() : '';
      const matched = Array.isArray(existing.options)
        ? existing.options.find((opt) => opt && opt.id === cleanOptionId)
        : null;
      if (!matched && !(existing.questionId && !cleanOptionId && cleanNote)) {
        return { ok: false, status: 400, error: 'Invalid optionId for this decision.' };
      }
      const chosenOption = matched
        ? { ...matched }
        : { id: 'custom', label: cleanNote.slice(0, 60), style: 'primary' };
      next = {
        ...existing,
        status: 'resolved',
        chosenOption,
        note: cleanNote,
        resolvedBy: member.memberId,
        resolvedAt: nowIso,
      };
    }

    items[safeDecisionId] = next;
    const saved = await store.saveHumanDecisions(etag, { items });
    if (saved) {
      return { ok: true, alreadyResolved: false, item: structuredClone(next) };
    }
  }

  return { ok: false, status: 409, error: 'Concurrent decision update conflict. Please retry.' };
}

async function getHumanDecisionForMember(store, { decisionId, member } = {}) {
  const safeDecisionId = sanitizeId(decisionId || '');
  if (!safeDecisionId) return { ok: false, status: 400, error: 'Invalid decisionId.' };
  if (!member || !sanitizeId(member.memberId || '')) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }
  const current = await store.getHumanDecisions();
  const items = isPlainObject(current?.value?.items) ? current.value.items : {};
  const existing = items[safeDecisionId];
  if (!existing) return { ok: false, status: 404, error: 'Decision not found.' };
  if (member.role !== ROLES.OWNER && existing.memberId !== member.memberId) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  return { ok: true, item: structuredClone(existing) };
}

async function recordHumanDecisionWake(
  store,
  {
    decisionId,
    wakeStatus = '',
    wakeTurnId = '',
    wakeError = '',
    wakeClientItemId = '',
    wakeAttempts = null,
    now = Date.now(),
  } = {},
) {
  const safeDecisionId = sanitizeId(decisionId || '');
  if (!safeDecisionId) return { ok: false, status: 400, error: 'Invalid decisionId.' };
  const cleanStatus = String(wakeStatus || '').trim().toLowerCase();
  if (!ALLOWED_WAKE_STATUSES.includes(cleanStatus)) {
    return { ok: false, status: 400, error: `Invalid wakeStatus: ${cleanStatus}.` };
  }
  const cleanTurnId = cleanSingleLine(wakeTurnId).slice(0, 80);
  const cleanError = TERMINAL_WAKE_OK_STATUSES.has(cleanStatus)
    ? ''
    : cleanSingleLine(wakeError).slice(0, 180);
  const cleanClientItemId = cleanSingleLine(wakeClientItemId).slice(0, 64);
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  for (let attempt = 0; attempt < CAS_MAX_RETRIES; attempt += 1) {
    const current = await store.getHumanDecisions();
    const etag = current?.etag;
    const items = isPlainObject(current?.value?.items) ? { ...current.value.items } : {};
    const existing = items[safeDecisionId];
    if (!existing) return { ok: false, status: 404, error: 'Decision not found.' };
    if (TERMINAL_WAKE_OK_STATUSES.has(existing.wakeStatus) && !TERMINAL_WAKE_OK_STATUSES.has(cleanStatus)) {
      return { ok: true, preservedTerminal: true, item: structuredClone(existing) };
    }

    const nextAttempts = Number.isSafeInteger(Number(wakeAttempts)) && Number(wakeAttempts) > 0
      ? Number(wakeAttempts)
      : Math.max(1, Number(existing.wakeAttempts) || 0);
    const next = {
      ...existing,
      wakeStatus: cleanStatus,
      wakeTurnId: cleanTurnId || (cleanStatus === 'dispatched' || cleanStatus === 'queued' ? (existing.wakeTurnId || '') : ''),
      wakeError: cleanError,
      wakeClientItemId: cleanClientItemId || existing.wakeClientItemId || '',
      wakeAttempts: nextAttempts,
      wakeUpdatedAt: nowIso,
    };

    items[safeDecisionId] = next;
    if (!evictResolvedIfNeeded(items, null, safeDecisionId)) {
      return { ok: false, status: 409, error: 'Decision inbox exceeded size budget.' };
    }
    const saved = await store.saveHumanDecisions(etag, { items });
    if (saved) {
      return { ok: true, item: structuredClone(next) };
    }
  }

  return { ok: false, status: 409, error: 'Concurrent decision wake update conflict.' };
}

module.exports = {
  MAX_DECISIONS,
  CAS_MAX_RETRIES,
  ALLOWED_CATEGORIES,
  ALLOWED_STATUSES,
  ALLOWED_WAKE_STATUSES,
  ALLOWED_OPTION_STYLES,
  DEFAULT_OPTIONS,
  createHumanDecision,
  listHumanDecisions,
  resolveHumanDecision,
  getHumanDecisionForMember,
  recordHumanDecisionWake,
};
