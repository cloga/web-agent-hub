'use strict';

const MAX_CI_FIX_ATTEMPTS = 3;
const CI_FAILURE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PR_PHASES = Object.freeze(['review', 'merging', 'settled', 'ci_failed']);

function derivePrPhase(pr, { settledCommits = false, ciFixState = null } = {}) {
  if (!pr || typeof pr !== 'object') {
    return settledCommits === true ? 'settled' : null;
  }
  if (pr.draft === true || pr.isDraft === true) {
    return null;
  }

  const state = String(pr.state || '').trim().toUpperCase();
  if (state === 'MERGED' || state === 'CLOSED' || pr.merged === true) {
    return 'settled';
  }

  if (state === 'OPEN') {
    const checks = String(pr.checks ?? pr.checksStatus ?? '').trim().toLowerCase();
    if (checks === 'failure' && (ciFixState?.exhausted === true || ciFixState?.haltedNoNewRun === true)) {
      return 'ci_failed';
    }
    if (pr.autoMergeEnabled === true) {
      return 'merging';
    }
    return 'review';
  }

  return settledCommits === true ? 'settled' : null;
}

function evaluateCiAutoFixAction(pr, ciFixState = null, { enabled = true, nowMs = Date.now() } = {}) {
  const prev = (ciFixState && typeof ciFixState === 'object') ? ciFixState : {};
  const attempts = Number.isInteger(prev.attempts) && prev.attempts >= 0 ? prev.attempts : 0;
  const lastAttemptRunId = prev.lastAttemptRunId != null && prev.lastAttemptRunId !== ''
    ? String(prev.lastAttemptRunId)
    : '';

  if (!enabled) {
    return { action: 'noop', reason: 'disabled' };
  }
  if (!pr || typeof pr !== 'object') {
    return { action: 'noop', reason: 'no_pr' };
  }
  if (pr.draft === true || pr.isDraft === true) {
    return { action: 'noop', reason: 'draft_pr' };
  }
  const state = String(pr.state || '').trim().toUpperCase();
  if (state && state !== 'OPEN') {
    return { action: 'noop', reason: 'pr_not_open' };
  }
  const checks = String(pr.checks ?? pr.checksStatus ?? '').trim().toLowerCase();
  if (checks !== 'failure') {
    return { action: 'noop', reason: 'checks_not_failing' };
  }

  const failedAtRaw = pr.failedAt ?? pr.checksFailedAt ?? pr.failureAt ?? null;
  const failedAtMs = typeof failedAtRaw === 'number'
    ? failedAtRaw
    : (typeof failedAtRaw === 'string' && failedAtRaw ? Date.parse(failedAtRaw) : NaN);
  if (Number.isFinite(failedAtMs) && (nowMs - failedAtMs) > CI_FAILURE_MAX_AGE_MS) {
    return { action: 'noop', reason: 'failure_too_old' };
  }

  const failedRunId = pr.failedRunId != null && pr.failedRunId !== '' ? String(pr.failedRunId) : '';
  if (prev.haltedNoNewRun === true || (attempts > 0 && lastAttemptRunId && failedRunId && lastAttemptRunId === failedRunId)) {
    return {
      action: 'escalate_ci_failed',
      reason: 'no_new_run',
      nextState: {
        ...prev,
        attempts,
        ...(lastAttemptRunId ? { lastAttemptRunId } : {}),
        haltedNoNewRun: true,
      },
    };
  }

  if (prev.exhausted === true || attempts >= MAX_CI_FIX_ATTEMPTS) {
    return {
      action: 'escalate_ci_failed',
      reason: 'max_attempts_reached',
      nextState: {
        ...prev,
        attempts,
        ...(lastAttemptRunId ? { lastAttemptRunId } : {}),
        exhausted: true,
      },
    };
  }

  const nextAttempts = attempts + 1;
  const lastAttemptAt = new Date(nowMs).toISOString();
  return {
    action: 'dispatch_fix',
    attempt: nextAttempts,
    failedRunId,
    nextState: {
      ...prev,
      attempts: nextAttempts,
      lastAttemptRunId: failedRunId,
      lastAttemptAt,
      exhausted: false,
      haltedNoNewRun: false,
    },
  };
}

function isPrPhaseNeedsYou(phase) {
  return phase === 'ci_failed';
}

function compactPrDeliverySummary(record) {
  if (!record || typeof record !== 'object') return {};
  const out = {};
  const pr = record.prDelivery || record.pr || record.pullRequest;
  if (pr && typeof pr === 'object' && !Array.isArray(pr)) {
    const state = typeof pr.state === 'string' ? pr.state.trim().toUpperCase().slice(0, 16) : '';
    const checks = typeof (pr.checks ?? pr.checksStatus) === 'string'
      ? String(pr.checks ?? pr.checksStatus).trim().toLowerCase().slice(0, 24) : '';
    const compactPr = {
      ...(state ? { state } : {}),
      ...(pr.draft === true || pr.isDraft === true ? { draft: true } : {}),
      ...(pr.merged === true ? { merged: true } : {}),
      ...(checks ? { checks } : {}),
      ...(pr.autoMergeEnabled === true ? { autoMergeEnabled: true } : {}),
      ...(pr.failedRunId ? { failedRunId: String(pr.failedRunId).slice(0, 64) } : {}),
      ...(pr.failedAt ? { failedAt: String(pr.failedAt).slice(0, 40) } : {}),
    };
    if (Object.keys(compactPr).length) out.prDelivery = compactPr;
  }
  const fix = record.ciFixState || pr?.ciFixState;
  if (fix && typeof fix === 'object' && !Array.isArray(fix)) {
    const compactFix = {
      ...(Number.isInteger(fix.attempts) && fix.attempts >= 0 ? { attempts: fix.attempts } : {}),
      ...(fix.exhausted === true ? { exhausted: true } : {}),
      ...(fix.haltedNoNewRun === true ? { haltedNoNewRun: true } : {}),
      ...(fix.lastAttemptRunId ? { lastAttemptRunId: String(fix.lastAttemptRunId).slice(0, 64) } : {}),
      ...(fix.lastAttemptAt ? { lastAttemptAt: String(fix.lastAttemptAt).slice(0, 40) } : {}),
    };
    if (Object.keys(compactFix).length) out.ciFixState = compactFix;
  }
  if (record.settledCommits === true) out.settledCommits = true;
  return out;
}

module.exports = {
  MAX_CI_FIX_ATTEMPTS,
  CI_FAILURE_MAX_AGE_MS,
  PR_PHASES,
  derivePrPhase,
  evaluateCiAutoFixAction,
  isPrPhaseNeedsYou,
  compactPrDeliverySummary,
};
