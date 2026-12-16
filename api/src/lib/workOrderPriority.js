'use strict';

const PRIORITY_TABLE = Object.freeze({
  p0: { label: 'P0', rank: 0 },
  critical: { label: 'P0', rank: 0 },
  urgent: { label: 'P0', rank: 0 },
  p1: { label: 'P1', rank: 1 },
  high: { label: 'P1', rank: 1 },
  p2: { label: 'P2', rank: 2 },
  medium: { label: 'P2', rank: 2 },
  normal: { label: 'P2', rank: 2 },
  p3: { label: 'P3', rank: 3 },
  low: { label: 'P3', rank: 3 },
});

function extractWorkOrderPriority(order) {
  const rawCandidates = [
    order?.priority,
    order?.configSnapshot?.priority,
    order?.sla?.priority,
    order?.deliveryPlan?.priority,
    order?.issueEvidence?.priority?.status,
    order?.githubIssue?.priority?.status,
    order?.dispatchMeta?.priority,
  ];
  for (const raw of rawCandidates) {
    if (typeof raw !== 'string') continue;
    const key = raw.trim().toLowerCase();
    if (Object.hasOwn(PRIORITY_TABLE, key)) return { ...PRIORITY_TABLE[key], explicit: true };
  }
  return { label: 'P2', rank: 2, explicit: false };
}

module.exports = { extractWorkOrderPriority };
