'use strict';

const { createHash, randomUUID } = require('node:crypto');

const TERMINAL_WINDOW_MS = 120000;
const uuid = (value) => typeof value === 'string'
  && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const hashSourceValue = (value) => createHash('sha256').update(value).digest('hex');
const askElapsed = (run, now = Date.now()) => Math.min(240000, Math.max(0, now - run.askStartedAt));

function createSourceAttempt(target, workspace, runtimeId, requiredMcp) {
  const repo = String(workspace?.git?.repo || '').toLowerCase();
  if (!uuid(runtimeId) || !target.workspaceId || !target.workspacePath
    || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo) || repo !== target.projectRepo.toLowerCase()) return null;
  return {
    hostId: target.hostId,
    id: randomUUID(),
    runtimeId,
    workspaceId: target.workspaceId,
    repo,
    pathHash: hashSourceValue(target.workspacePath),
    toolScope: 'adapter-readonly-v1',
    requiredMcp,
  };
}

function matchAttempt(attempt, witness) {
  return Boolean(attempt && witness && attempt.id === witness.id
    && attempt.runtimeId === witness.runtimeId && attempt.dispatchHash === witness.dispatchHash);
}

function findSourceAttempt(run, hostId) {
  return run.sourceAttempts?.find((attempt) => attempt.hostId === hostId);
}

function acceptsSourceReply(run, hostId, witness, status) {
  const attempt = findSourceAttempt(run, hostId);
  if (status === 'ok' && attempt?.terminal && attempt.terminal.outcome !== 'completed') return false;
  return attempt ? matchAttempt(attempt, witness) && Boolean(attempt.claimId && attempt.claimId === witness.claimId) : !witness;
}

async function recordUnboundAskStage(store, runId, hostId, kind) {
  const key = kind === 'ask.received' ? 'receivedMs' : 'startedMs';
  const eligibleTarget = (run) => run.askWaitMode && !findSourceAttempt(run, hostId)
    && run.results.find((r) => r.hostId === hostId && r.stages?.dispatch !== 'not_sent'
      && (r.status === 'pending' || r.receiptId));
  const updated = await store.mutateSuperMasterRun(runId, (run) => {
    const now = Date.now();
    const target = eligibleTarget(run);
    if (!target || !(now < Date.parse(run.deadlineAt)) || target.stages?.[key] !== undefined) return null;
    return { ...run, results: run.results.map((r) => r === target
      ? { ...r, stages: { ...r.stages, [key]: askElapsed(run, now) } } : r) };
  });
  return updated && Date.now() < Date.parse(updated.deadlineAt) && eligibleTarget(updated)?.stages?.[key] !== undefined
    ? { status: 200, jsonBody: { ok: true } }
    : { status: 409, jsonBody: { code: 'ASK_STAGE_CONFLICT', error: 'The source is no longer accepting this stage.' } };
}

async function recordSourceAttemptEvent(store, runId, hostId, body, authorizeClaim) {
  const claim = body.kind === 'attempt.claim';
  const started = body.kind === 'attempt.started';
  if (claim ? typeof body.resolvedPathHash !== 'string' || !/^[0-9a-f]{64}$/.test(body.resolvedPathHash)
    : !started && !['not_started', 'completed', 'failed', 'cancelled'].includes(body.outcome)) {
    return { status: 400, jsonBody: { code: 'INVALID_ATTEMPT_EVENT', error: 'Invalid source attempt evidence.' } };
  }
  const claimId = claim ? randomUUID() : null;
  const updated = await store.mutateSuperMasterRun(runId, async (run) => {
    const attempt = findSourceAttempt(run, hostId);
    if (!matchAttempt(attempt, body.attempt)) return null;
    const deadline = Date.parse(run.deadlineAt);
    const now = Date.now();
    if (!Number.isFinite(deadline)) return null;
    let patch;
    if (claim) {
      if (now >= deadline || attempt.claimId || !run.results.some((r) => r.hostId === hostId && r.status === 'pending')) return null;
      if (!await authorizeClaim(run, attempt) || Date.now() >= deadline) return null;
      patch = { claimId, resolvedPathHash: body.resolvedPathHash,
        ...(run.askWaitMode ? { receivedMs: askElapsed(run, now) } : {}) };
    } else if (started) {
      if (!run.askWaitMode || now >= deadline || !acceptsSourceReply(run, hostId, body.attempt)
        || attempt.terminal || attempt.startedMs !== undefined) return null;
      patch = { startedMs: askElapsed(run, now) };
    } else {
      if (!acceptsSourceReply(run, hostId, body.attempt) || attempt.terminal || now >= deadline + TERMINAL_WINDOW_MS
        || (attempt.startedMs !== undefined && body.outcome === 'not_started')
        || (body.outcome !== 'completed' && run.results.some((r) => r.hostId === hostId && r.status === 'ok'))) return null;
      patch = { terminal: { outcome: body.outcome, observedAt: new Date(now).toISOString() } };
    }
    return { ...run, sourceAttempts: run.sourceAttempts.map((r) => r === attempt ? { ...r, ...patch } : r) };
  });
  const attempt = updated && findSourceAttempt(updated, hostId);
  const accepted = matchAttempt(attempt, body.attempt) && (claim
    ? attempt.claimId === claimId && await authorizeClaim(updated, attempt) && Date.now() < Date.parse(updated.deadlineAt)
    : acceptsSourceReply(updated, hostId, body.attempt) && (started
      ? attempt.startedMs !== undefined && !attempt.terminal && Date.now() < Date.parse(updated.deadlineAt)
      : attempt.terminal?.outcome === body.outcome));
  return accepted
    ? { status: 200, jsonBody: { ok: true, ...(claim ? { claimId } : {}) } }
    : { status: 409, jsonBody: { code: 'ASK_ATTEMPT_CONFLICT', error: 'The source attempt is no longer accepting this event.' } };
}

module.exports = { createSourceAttempt, acceptsSourceReply, recordSourceAttemptEvent, recordUnboundAskStage,
  hashSourceValue, askElapsed, TERMINAL_WINDOW_MS, isAskRuntimeId: uuid };
