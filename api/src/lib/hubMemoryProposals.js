'use strict';

const { randomUUID } = require('node:crypto');
const { ROLES } = require('./protocol');
const {
  MEMORY_ID, buildMemoryWrite, checkMemoryWriteLimits, containsCredential, memoryError, memoryScope,
  memoryStatus, memoryVersion, normalizeScope, projectRepoScopes, reviseMemory, validateInput,
  activeReaddGuards, deactivatedMemoryGuards, memoryKind, memorySubjectKey, normalizeMemorySubject, readdGuard,
  readdGuardError, readdGuardId,
} = require('./hubMemory');
const { buildCrystalMetadata } = require('./hubMemoryCrystal');
const { evidenceKey, hash, validId, verifyDreamingEvidence } = require('./hubMemoryDreamingEvidence');

const DAY_MS = 86400000;
const MAX_PENDING = 20;
const REVIEW_MS = 30 * DAY_MS;
const MAX_CANDIDATES = 5;
const MAX_RECEIPT_BYTES = 16000;
const DRAFT_FIELDS = ['scope', 'category', 'memoryKind', 'title', 'content', 'tags', 'expiresAt'];
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const keysAllowed = (value, keys) => record(value) && Object.keys(value).every((key) => keys.includes(key));
const conflict = (code, message) => memoryError(409, code, message);
const stale = () => conflict('DREAMING_STALE', 'Memory changed after this proposal was prepared.');
const unavailable = () => memoryError(403, 'DREAMING_EVIDENCE_UNAVAILABLE', 'The original evidence is no longer available.');

function requireOwner(member) {
  if (!member?.memberId || member.role !== ROLES.OWNER) {
    throw memoryError(403, 'DREAMING_OWNER_REQUIRED', 'Only the memory owner can review Dreaming proposals.');
  }
}

function validateCandidate(candidate) {
  if (!keysAllowed(candidate, ['op', 'targetMemoryId', 'evidenceRef', 'reason', 'draft'])
    || !['add', 'update', 'archive'].includes(candidate.op)
    || (candidate.op === 'add' ? candidate.targetMemoryId !== null
      : typeof candidate.targetMemoryId !== 'string' || !MEMORY_ID.test(candidate.targetMemoryId))
    || typeof candidate.reason !== 'string' || !candidate.reason.trim() || candidate.reason.length > 240) return false;
  const { evidenceRef, draft } = candidate;
  if (!keysAllowed(evidenceRef, ['type', 'roomId', 'workOrderId']) || evidenceRef.type !== 'work_order'
    || !validId(evidenceRef.roomId) || !validId(evidenceRef.workOrderId)) return false;
  if (candidate.op === 'archive') return !Object.hasOwn(candidate, 'draft') && !containsCredential(candidate);
  if (!keysAllowed(draft, DRAFT_FIELDS) || !draft.scope || !draft.category || !draft.title || !draft.content) return false;
  try { validateInput(draft); }
  catch (error) {
    if (error.status === 400) return false;
    throw error;
  }
  return !containsCredential(candidate);
}

function parseCandidates(content) {
  if (typeof content !== 'string' || Buffer.byteLength(content) > MAX_RECEIPT_BYTES) return null;
  const text = `\n${content.trimEnd().replaceAll('\r\n', '\n')}`;
  const fence = '\n```json\n';
  const start = text.indexOf(fence);
  if (start < 0 || start !== text.lastIndexOf(fence) || !text.endsWith('\n```')) return null;
  let parsed;
  try { parsed = JSON.parse(text.slice(start + fence.length, -4)); }
  catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (!keysAllowed(parsed, ['state', 'candidates']) || parsed.state !== 'weekly_dreaming'
    || !Array.isArray(parsed.candidates) || parsed.candidates.length > MAX_CANDIDATES) return null;
  return parsed.candidates;
}

const pending = (row, nowMs) => row.status === 'pending' && nowMs < Date.parse(row.reviewBy);
const versions = (ids, items) => ids.map((id) => memoryVersion(items.find((item) => item.id === id)));
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function planCandidate(items, guards, candidate, scope, proposalId, nowMs) {
  const { op, targetMemoryId, draft } = candidate;
  if (draft && normalizeScope(draft.scope) !== scope) throw unavailable();
  const sameScope = items.filter((item) => memoryScope(item) === scope && memoryStatus(item, nowMs) === 'active');
  const subjectKey = draft && memorySubjectKey(draft);
  const matches = draft ? sameScope.filter((item) => memorySubjectKey(item) === subjectKey) : [];
  const target = targetMemoryId ? sameScope.find((item) => item.id === targetMemoryId) : matches[0];
  const guarded = draft && guards.has(readdGuardId(subjectKey));
  if (guarded) {
    const archivedTarget = !target && targetMemoryId && items.find((item) => item.id === targetMemoryId
      && memoryScope(item) === scope && memoryStatus(item, nowMs) !== 'invalid');
    if (op === 'add' || (archivedTarget && memorySubjectKey(archivedTarget) === subjectKey)
      || (target && memorySubjectKey(target) !== subjectKey)) throw readdGuardError();
  }
  if (targetMemoryId && !target) throw stale();
  if (target?.pinned) throw conflict('DREAMING_PINNED', 'Dreaming cannot change a pinned memory.');
  if (matches.length > 1 || (targetMemoryId && matches.some((item) => item !== target))) {
    throw conflict('DREAMING_AMBIGUOUS', 'More than one memory matches this subject.');
  }
  const contentChanged = target && draft && target.content.normalize('NFC').trim() !== draft.content.normalize('NFC').trim();
  if (target && draft) {
    if (memoryKind(target) !== memoryKind(draft)) throw stale();
    if (!contentChanged && normalizeMemorySubject(target.title) === normalizeMemorySubject(draft.title) && draft.category === target.category
      && (!draft.tags || equal(draft.tags, target.tags || []))
      && (!Object.hasOwn(draft, 'expiresAt') || target.memoryKind === 'fact' || draft.expiresAt === (target.expiresAt || null))) return null;
  }
  const replace = target && draft && target.memoryKind === 'fact' && draft.memoryKind === 'fact' && contentChanged;
  if (replace && guarded) throw readdGuardError();
  if (op === 'add' && target && !replace) throw conflict('DREAMING_AMBIGUOUS', 'This subject already has an active memory.');
  const mode = replace ? 'replace' : op;
  const input = { ...draft, scope, source: 'dreaming' };
  if (mode === 'archive') input.active = false;
  const memoryId = ['update', 'archive'].includes(mode) ? target.id : '';
  if (!memoryId) {
    input.id = `sm_${proposalId}`;
    if (items.some((item) => item.id === input.id)) throw stale();
    if (replace) input.supersedes = target.id;
  }
  if (target?.memoryKind === 'fact' && !replace) delete input.expiresAt;
  const writes = buildMemoryWrite(items, input, { memoryId, expectedScope: scope, nowMs, checkLimits: false });
  if (mode !== 'archive' && memoryStatus(writes[0], nowMs) !== 'active') throw stale();
  const before = writes.map(({ id }) => items.find((item) => item.id === id) || null);
  if (before.some(containsCredential)) throw conflict('DREAMING_SENSITIVE', 'This change cannot be staged for review.');
  return { mode, before, writes };
}

const receiptResult = (status, counts = {}) => ({
  status, queued: 0, rejected: 0, noOp: 0, saturated: 0, suppressed: 0, ...counts,
});

async function queueDreamingProposals(store, member, run, content, nowMs, isCurrent) {
  requireOwner(member);
  const candidates = parseCandidates(content);
  return store.mutateHubMemoryProposals(member.memberId, run.runId, async (items, proposals, receipt) => {
    if (receipt) return { result: receipt.result };
    if (!await isCurrent()) return { result: receiptResult('unavailable') };
    const result = receiptResult(candidates ? 'processed' : 'invalid_receipt');
    const writes = [];
    const known = new Set(proposals.map(({ id }) => id));
    const guards = activeReaddGuards(proposals, nowMs);
    const remaining = MAX_PENDING - proposals.filter((row) => pending(row, nowMs)).length;
    const resolved = new Map();
    for (const candidate of candidates || []) {
      if (!validateCandidate(candidate)) { result.rejected++; continue; }
      const { op, targetMemoryId, evidenceRef, reason, draft } = candidate;
      const key = evidenceKey(evidenceRef);
      const fingerprint = Object.hasOwn(run.evidence, key) && run.evidence[key];
      if (!fingerprint) { result.rejected++; continue; }
      if (!resolved.has(key)) resolved.set(key, await verifyDreamingEvidence(store, member, evidenceRef, fingerprint, nowMs));
      const scope = resolved.get(key);
      if (!scope || scope !== run.scope) { result.rejected++; continue; }
      const id = `dream_${hash([run.runId, op, targetMemoryId ?? JSON.parse(memorySubjectKey(draft)), key])}`;
      if (known.has(id)) { result.noOp++; continue; }
      known.add(id);
      let plan;
      try { plan = planCandidate(items, guards, candidate, scope, id, nowMs); }
      catch (error) {
        if (![400, 403, 409].includes(error.status)) throw error;
        if (error.code === 'DREAMING_READD_GUARDED') result.suppressed++;
        else result.rejected++;
        continue;
      }
      if (!plan) { result.noOp++; continue; }
      if (writes.length >= remaining) { result.saturated++; continue; }
      const input = draft && { ...draft, scope };
      if (input?.memoryKind === 'fact' && ['add', 'replace'].includes(plan.mode)) input.expiresAt = plan.writes[0].expiresAt;
      const candidateObs = resolveCrystalObservations(run, key, draft);
      const crystal = candidateObs ? buildCrystalMetadata(candidateObs, run.crystalConfig, nowMs) : undefined;
      writes.push({
        id, runId: run.runId, revision: randomUUID(), status: 'pending', op, mode: plan.mode, targetMemoryId,
        scope, evidenceRef, fingerprint, reason: reason.trim(), ...(input ? { draft: input } : {}),
        ...(crystal ? { crystal } : {}),
        before: plan.before, after: plan.writes,
        createdAt: new Date(nowMs).toISOString(), reviewBy: new Date(nowMs + REVIEW_MS).toISOString(),
      });
    }
    if (!await isCurrent()) return { result: receiptResult('unavailable') };
    result.queued = writes.length;
    return { proposals: writes, receipt: { result }, result };
  });
}

function resolveCrystalObservations(run, key, draft) {
  const source = run?.crystalObservations;
  if (!source) return null;
  if (Array.isArray(source)) return source;
  if (record(source)) {
    if (draft?.title && Array.isArray(source[normalizeMemorySubject(draft.title)])) return source[normalizeMemorySubject(draft.title)];
    if (Array.isArray(source[key])) return source[key];
  }
  return null;
}

function attachProposalCrystalSignals(proposal, observations, { config, nowMs = Date.now() } = {}) {
  if (!record(proposal)) throw memoryError(400, 'INVALID_DREAMING_REVIEW', 'Proposal must be an object.');
  return {
    ...proposal,
    crystal: buildCrystalMetadata(observations, config, nowMs),
  };
}

function publicProposal(row) {
  const { id, revision, status, op, mode, scope, evidenceRef, reason, createdAt, reviewBy, review, undo, crystal } = row;
  const preview = (item) => item && Object.fromEntries([...DRAFT_FIELDS, 'active', 'supersededBy']
    .filter((key) => Object.hasOwn(item, key)).map((key) => [key, item[key]]));
  const before = row.mode === 'replace' ? row.before[1] : row.before[0];
  return { id, revision, status, op, mode, scope, evidenceRef, reason, createdAt, reviewBy,
    before: preview(before), after: preview(row.after[0]),
    ...(crystal ? { crystal } : {}), ...(review ? { review } : {}), ...(undo ? { undo } : {}) };
}

async function listDreamingProposals(store, member, nowMs = Date.now()) {
  requireOwner(member);
  const queue = await store.listHubMemoryProposals(member.memberId);
  const waiting = queue.filter((row) => pending(row, nowMs));
  const applied = queue.filter((row) => row.status === 'applied').sort((a, b) => b.review.at.localeCompare(a.review.at));
  const items = applied.length ? await store.listSuperMasterMemory(member.memberId) : [];
  return {
    pendingCount: waiting.length, maxPending: MAX_PENDING,
    proposals: [...waiting.sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      ...applied.filter((row) => equal(versions(row.after.map(({ id }) => id), items), row.review.afterVersions))]
      .map(publicProposal),
  };
}

async function reviewDreamingProposal(store, member, id, action, revision, at) {
  requireOwner(member);
  if (!/^dream_[0-9a-f]{64}$/.test(id || '') || !['apply', 'ignore', 'undo'].includes(action)
    || typeof revision !== 'string' || !/^[0-9a-f-]{36}$/.test(revision)) {
    throw memoryError(400, 'INVALID_DREAMING_REVIEW', 'Supply a proposal ID, action and reviewed revision.');
  }
  return store.mutateHubMemoryProposals(member.memberId, undefined, async (items, proposals) => {
    const nowMs = at ?? Date.now();
    const row = proposals.find((entry) => entry.id === id);
    if (!row) throw memoryError(404, 'DREAMING_NOT_FOUND', 'Proposal not found.');
    if (row.revision !== revision || row.status !== (action === 'undo' ? 'applied' : 'pending')) throw stale();
    if (action !== 'undo' && !pending(row, nowMs)) throw memoryError(410, 'DREAMING_EXPIRED', 'The review window has expired.');
    const review = { reviewer: member.memberId, at: new Date(nowMs).toISOString() };
    const revised = { ...row, revision: randomUUID() };
    let writes = [];
    const ids = row.after.map((item) => item.id);
    const beforeVersions = versions(ids, items);
    if (action === 'apply') {
      if (!equal(beforeVersions, row.before.map(memoryVersion))) throw stale();
      if (await verifyDreamingEvidence(store, member, row.evidenceRef, row.fingerprint, nowMs) !== row.scope) throw unavailable();
      const plan = planCandidate(items, activeReaddGuards(proposals, nowMs), row, row.scope, id, nowMs);
      if (!plan || plan.mode !== row.mode || !equal(plan.writes.map((item) => item.id), ids)) throw stale();
      writes = plan.writes;
      revised.status = 'applied';
      revised.after = writes;
      revised.review = { ...review, beforeVersions, afterVersions: writes.map(memoryVersion) };
    } else if (action === 'undo') {
      if (!equal(beforeVersions, row.review.afterVersions)) throw stale();
      const current = ids.map((memoryId) => items.find((item) => item.id === memoryId));
      if (current.some((item) => item.pinned || memoryScope(item) !== row.scope)) throw stale();
      const removed = new Set(ids.filter((_, i) => !row.before[i]));
      if (items.some((item) => removed.has(item.supersededBy) && !ids.includes(item.id))) throw stale();
      writes = current.map((item, i) => reviseMemory(row.before[i] || { ...item, active: false }, nowMs));
      revised.status = 'undone';
      revised.undo = { ...review, beforeVersions, afterVersions: writes.map(memoryVersion) };
    } else {
      revised.status = 'ignored';
      revised.review = review;
    }
    if (writes.length) {
      const projectScopes = (await store.listProjects(member.memberId)).filter((project) => !project.archived).map(projectRepoScopes);
      checkMemoryWriteLimits(items, writes, row.scope, projectScopes, nowMs);
    }
    const markers = deactivatedMemoryGuards(items, writes, nowMs);
    if (action !== 'apply') {
      const marker = readdGuard(row.after[0], nowMs);
      markers.set(marker.id, marker);
    }
    return { items: writes, proposals: [revised, ...markers.values()], result: publicProposal(revised) };
  });
}

module.exports = {
  queueDreamingProposals,
  listDreamingProposals,
  reviewDreamingProposal,
  attachProposalCrystalSignals,
  containsCredential,
};
