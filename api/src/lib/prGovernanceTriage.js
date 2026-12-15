'use strict';

const { createHash } = require('node:crypto');

const TICK_MS = 15 * 60 * 1000;
const MAX_PROBES = 3;
const PROBE_WINDOW_MS = 3 * TICK_MS;
const iso = (ms) => new Date(ms).toISOString();

function reserveProbe(prior, nowMs) {
  const probe = prior || {
    source: 'pr_patrol',
    status: 'inconclusive',
    attempts: 0,
    maxAttempts: MAX_PROBES,
    deadlineAt: iso(nowMs + PROBE_WINDOW_MS),
    nextCheckAt: iso(nowMs),
  };
  if (probe.status === 'exhausted_unconfirmed') return null;
  if (nowMs >= Date.parse(probe.deadlineAt)) {
    return { ...probe, status: 'exhausted_unconfirmed', nextCheckAt: null };
  }
  if (nowMs < Date.parse(probe.nextCheckAt)) return null;
  const attempts = probe.attempts + 1;
  return {
    ...probe,
    attempts,
    lastCheckedAt: iso(nowMs),
    ...(attempts >= probe.maxAttempts
      ? { status: 'exhausted_unconfirmed', nextCheckAt: null }
      : { nextCheckAt: iso(nowMs + TICK_MS) }),
  };
}

function classifyWork(pr, orders, gap) {
  const current = orders.filter((order) => order.attributedHeadSha === pr.headSha);
  const human = current.filter((order) => order.humanBoundary);
  const unresolved = current.filter((order) => order.probe);
  const ci = pr.checkReadback?.ciStatus;
  const responsibility = (candidates = current, role = 'work_order_owner') => (
    candidates.length === 1
      ? { role, roomId: candidates[0].roomId, workOrderId: candidates[0].workOrderId }
      : { role: role === 'owner_approval' ? role : 'governance_review' }
  );
  const block = (state, category, nextAction, owner = responsibility(), probe = null) =>
    ({ state, category, nextAction, responsibility: owner, probe });

  if (gap) return block('inconclusive', gap, 'read_pr_evidence');
  if (human.length) return block('human_decision', 'explicit_human_boundary', 'await_existing_approval',
    responsibility(human, 'owner_approval'));
  if (unresolved.length) {
    const probe = unresolved.length === 1 ? unresolved[0].probe : null;
    return block('inconclusive', 'work_order_evidence',
      probe?.status === 'exhausted_unconfirmed' ? 'inspect_unconfirmed_evidence' : 'follow_existing_work_order_probe',
      responsibility(unresolved), probe);
  }
  if (pr.mergeable === false || pr.mergeableState === 'dirty') {
    return block('needs_rework', 'merge_conflict', 'review_rework_under_existing_gates');
  }
  if (ci === 'failed') return block('needs_rework', 'ci_failed', 'review_rework_under_existing_gates');
  if (ci === 'pending' || current.some((order) => order.isLive)) {
    return block('in_progress', ci === 'pending' ? 'ci_pending' : 'work_order_active', 'observe');
  }
  if (ci === 'none' || current.some((order) => order.blocked)) {
    return block('inconclusive', 'missing_evidence', 'read_pr_evidence');
  }
  return null;
}

function projectTriage(pr, items, nowMs) {
  return Object.values(items || {}).map((item) => {
    const active = !pr.timingPaused && pr.observationState === 'complete';
    const responsibility = triageResponsibility(pr);
    const sameOwner = item.wakeOwner?.role === responsibility.role
      && item.wakeOwner?.roomId === responsibility.roomId
      && item.wakeOwner?.workOrderId === responsibility.workOrderId
      && item.wakeBinding === triageBinding(pr);
    return {
      ...item.action,
      state: active ? 'pending_review' : 'paused',
      recommendation: pr.ledgerState === 'unlinked' ? 'review_unlinked_pr'
        : (pr.blockedWork?.nextAction || 'review_linked_pr'),
      responsibility,
      wakeSignal: active && pr.ledgerState === 'linked' && sameOwner && nowMs < Date.parse(item.wakeUntil)
        ? { id: item.action.id, kind: 'review_pr_triage', expiresAt: item.wakeUntil }
        : null,
    };
  });
}

function triageBinding(pr) {
  const bindings = (pr.linkedWorkOrders || []).map(({ binding }) => binding).filter(Boolean).sort();
  return createHash('sha256').update(bindings.join(':')).digest('hex');
}

function triageResponsibility(pr) {
  const bound = pr.linkedWorkOrders?.filter((link) => link.binding) || [];
  const [link] = bound;
  return pr.blockedWork?.responsibility || (bound.length === 1
    ? { role: 'work_order_owner', roomId: link.roomId, workOrderId: link.workOrderId }
    : { role: 'governance_review' });
}

function stampBlockedWork(block, prior, nowMs) {
  if (!block) return null;
  const sameBlock = prior?.state === block.state && prior.category === block.category;
  return {
    ...block,
    firstObservedAt: (sameBlock && prior.firstObservedAt) || iso(nowMs),
    reviewDueAt: block.state === 'in_progress' ? null
      : (block.probe?.deadlineAt || (sameBlock && prior.reviewDueAt) || iso(nowMs + TICK_MS)),
  };
}

module.exports = { TICK_MS, reserveProbe, classifyWork, projectTriage, stampBlockedWork, triageResponsibility, triageBinding };
