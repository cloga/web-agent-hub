'use strict';

const crypto = require('node:crypto');
const CATEGORIES = ['api_5xx', 'work_order_failure', 'ask_agents_error', 'host_upgrade_issue', 'game_fallback'];
const TTL_MS = 7 * 86400000;
const MAX_RECORDS = 500;

function redact(value, limit = 800, sanitizeUrl = (url) => url.split('?')[0]) {
  return String(value ?? '').slice(0, Math.max(2048, limit * 2))
    .replace(/(?:Bearer\s+)[^\s"',;]+/gi, 'Bearer [redacted]')
    .replace(/((?:token|password|secret|api[_-]?key|authorization|cookie|sig)\s*["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi, '$1[redacted]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, sanitizeUrl)
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]')
    .slice(0, limit);
}

function normalizeAnomaly(input, now = Date.now()) {
  if (!CATEGORIES.includes(input.category)) throw new Error('Invalid anomaly category.');
  const message = redact(input.message);
  const source = redact(input.source, 120);
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify([
    input.category, source, message.replace(/\b\d+\b/g, '#'),
  ])).digest('hex').slice(0, 24);
  const scope = String(input.memberId || '');
  const hour = Math.floor(now / 3600000);
  const anomalyId = crypto.createHash('sha256').update(`${scope}:${input.hostId || ''}:${input.sessionId || ''}:${fingerprint}:${hour}`).digest('hex');
  return {
    anomalyId, fingerprint, category: input.category,
    severity: ['warning', 'error', 'critical'].includes(input.severity) ? input.severity : 'error',
    source, memberId: scope, hostId: String(input.hostId || '').slice(0, 100),
    workOrderId: String(input.workOrderId || '').slice(0, 100),
    sessionId: String(input.sessionId || '').slice(0, 100),
    message, sample: redact(typeof input.sample === 'string' ? input.sample : JSON.stringify(input.sample ?? {}), 1600),
    occurrences: 1, firstSeenAt: new Date(now).toISOString(), lastSeenAt: new Date(now).toISOString(),
  };
}

async function recordAnomaly(store, input) {
  try { await store.recordAnomaly(input); } catch { /* Telemetry must not change the primary operation. */ }
}

function summarizeAnomalies(records, { hours = 24, category, minOccurrences = 1, now = Date.now() } = {}) {
  const groups = new Map();
  for (const record of records) {
    if (Date.parse(record.lastSeenAt) < now - hours * 3600000 || (category && record.category !== category)) continue;
    const old = groups.get(record.fingerprint);
    if (!old) groups.set(record.fingerprint, { ...record });
    else {
      old.occurrences += record.occurrences;
      if (record.firstSeenAt < old.firstSeenAt) old.firstSeenAt = record.firstSeenAt;
      if (record.lastSeenAt > old.lastSeenAt) Object.assign(old, {
        lastSeenAt: record.lastSeenAt, message: record.message, sample: record.sample,
      });
    }
  }
  const items = [...groups.values()].filter((r) => r.occurrences >= minOccurrences)
    .sort((a, b) => b.occurrences - a.occurrences || b.lastSeenAt.localeCompare(a.lastSeenAt))
    .map(({ memberId, ...r }) => ({ ...r, recurring: r.occurrences >= 2 }));
  const byCategory = {};
  const bySeverity = {};
  for (const r of items) {
    byCategory[r.category] = (byCategory[r.category] || 0) + r.occurrences;
    bySeverity[r.severity] = (bySeverity[r.severity] || 0) + r.occurrences;
  }
  return {
    total: items.reduce((n, r) => n + r.occurrences, 0), recurring: items.filter((r) => r.recurring).length,
    byCategory, bySeverity, top: items.slice(0, 20), items,
    retention: { hours: 168, maxRecords: MAX_RECORDS, bucketHours: 1 },
  };
}

async function recordWorkOrder(store, before, order) {
  if (!order) return;
  const status = order.verificationStatus === 'escalated' ? 'escalated' : order.status;
  const previous = before?.verificationStatus === 'escalated' ? 'escalated' : before?.status;
  if (status === previous || !['failed', 'blocked', 'timed_out', 'timeout', 'escalated', 'error'].includes(status)) return;
  const session = await store.getSession(order.roomId);
  await recordAnomaly(store, {
    category: 'work_order_failure', source: 'work_orders', message: `Work order ${status}`,
    memberId: session?.memberId, sessionId: order.roomId, workOrderId: order.workOrderId,
    hostId: order.targetHostId, sample: order.escalationMeta?.whyNotSelfHealable
      || order.escalationMeta?.blockerCategory || order.verificationEvidence || order.error || order.summary,
  });
}

module.exports = { CATEGORIES, TTL_MS, MAX_RECORDS, redact, normalizeAnomaly, recordAnomaly, summarizeAnomalies, recordWorkOrder };
