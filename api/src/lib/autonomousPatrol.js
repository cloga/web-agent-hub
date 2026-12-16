'use strict';

const { ISSUE_PATROL_CATEGORY, redact } = require('./anomalyInbox');
const { hasHumanBoundary } = require('./humanBoundaryGate');

const BOUNDARY = 'L1/L2: bounded, reversible repairs within existing repository and permissions, with tests and PR evidence. L3: credentials, access expansion, production policy, destructive actions or human approvals require a human decision. Never send external messages automatically.';
const PRESETS = Object.freeze([
  {
    taskId: 'daily-platform-patrol', title: 'Daily platform patrol', schedule: '0 3 * * *',
    prompt: `Inspect runtime anomalies, failed work orders, host upgrades and platform health. Read agent roles and mutedDefects from the global directory; never report or repair an intentionally muted defect whose exact key appears in that host's mutedDefects. Investigate before repairing; deduplicate existing orders. ${BOUNDARY}`,
  },
  {
    taskId: 'weekly-dreaming-reflection', title: 'Weekly Dreaming reflection', schedule: '0 4 * * 0',
    prompt: `Read /api/super-master/reflection?days=7. Distill repeated evidence into guardrail and platform-fix candidates; propose focused regression cases, not speculative policy. ${BOUNDARY}`,
  },
]);

function buildReflection(orders, anomalies, { days = 7, now = Date.now() } = {}) {
  const friction = new Map();
  const add = (kind, reason, evidence, count = 1, requiresHumanDecision = false) => {
    const message = redact(reason || kind, 500);
    const key = `${kind}:${message.replace(/\b\d+\b/g, '#')}`;
    const entry = friction.get(key) || { kind, reason: message, occurrences: 0, evidence: [] };
    entry.occurrences += count;
    entry.requiresHumanDecision ||= requiresHumanDecision;
    if (entry.evidence.length < 10) entry.evidence.push(evidence);
    friction.set(key, entry);
  };
  const cutoff = now - days * 86400000;
  for (const order of orders) {
    const time = Date.parse(order.updatedAt || order.createdAt);
    if (!Number.isFinite(time) || time < cutoff) continue;
    const evidence = { roomId: order.roomId, workOrderId: order.workOrderId };
    const human = hasHumanBoundary(order);
    if (order.verificationStatus === 'escalated' || order.status === 'escalated') {
      add('escalation', order.escalationMeta?.whyNotSelfHealable || order.escalationMeta?.blockerCategory
        || order.escalationMeta?.reason || order.escalationReason || order.verificationEvidence || 'Escalated work order', evidence);
    }
    for (const review of order.verificationHistory || []) {
      const at = Date.parse(review.at || review.reviewedAt || order.updatedAt);
      if (at < cutoff) continue;
      if (review.verdict === 'rejected' || review.status === 'rejected') add('rejection', review.reason || review.evidence || review.summary || review.feedback, evidence, 1, human);
    }
    const durationMs = Number(order.durationMs) || Date.parse(order.completedAt || order.updatedAt) - Date.parse(order.startedAt || order.createdAt);
    const timedOut = ['timed_out', 'timeout'].includes(order.status) || order.timedOut;
    if (timedOut || durationMs >= 20 * 60000) {
      add('latency', timedOut ? 'Work order timeout' : 'Work order duration >= 20 minutes', evidence, 1, human);
    }
  }
  for (const anomaly of anomalies.items) {
    if (anomaly.recurring && anomaly.category !== ISSUE_PATROL_CATEGORY) {
      add('runtime', anomaly.message, { fingerprint: anomaly.fingerprint, category: anomaly.category }, anomaly.occurrences);
    }
  }
  const repeated = [...friction.values()].filter((entry) => entry.occurrences >= 2);
  const candidate = (entry) => {
    const human = entry.requiresHumanDecision || entry.kind === 'escalation' || /credential|permission|oauth|2fa|secret|approval|production policy/i.test(entry.reason);
    return {
      ...entry, level: human ? 'L3' : entry.kind === 'runtime' ? 'L2' : 'L1',
      requiresHumanDecision: human, automaticAction: false,
      suggestedAction: human ? 'Request a scoped human decision with evidence.' : 'Investigate, then dispatch a bounded repair with regression evidence.',
    };
  };
  return {
    days, generatedAt: new Date(now).toISOString(), boundary: BOUNDARY,
    guardrailCandidates: repeated.filter((e) => e.kind !== 'runtime').map(candidate),
    platformFixCandidates: repeated.filter((e) => e.kind === 'runtime').map(candidate),
    observationCount: [...friction.values()].reduce((n, e) => n + e.occurrences, 0),
    anomalyRetentionDays: 7,
  };
}

module.exports = { PRESETS, BOUNDARY, buildReflection };
