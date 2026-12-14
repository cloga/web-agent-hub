'use strict';

const crypto = require('node:crypto');
const { TERMINAL_STATUSES } = require('./workOrderInbox');

const COUNT_KEYS = { needs_decision: 'needsDecision', in_flight: 'inFlight', completed_digest: 'completedDigest' };
const PENDING = new Set(['pending_verification', 'preparing', 'verifying']);

function ledgerPage(records, { view, status, bucket, limit, offset, focus }, summarize) {
  const counts = { needsDecision: 0, inFlight: 0, completedDigest: 0, total: records.length };
  for (const { projection } of records) counts[COUNT_KEYS[projection.bucket]]++;
  const panel = view === 'panel';
  const focused = panel && focus ? records.find(({ order }) => order.workOrderId === focus) : null;
  if (focused) bucket = focused.projection.bucket;
  if (panel && bucket === 'all') {
    bucket = counts.needsDecision ? 'needs_decision' : counts.inFlight ? 'in_flight' : 'completed_digest';
  }
  const matching = records.filter(({ order, projection }) => {
    if (bucket !== 'all' && bucket !== projection.bucket) return false;
    if (status === 'all') return true;
    const pending = PENDING.has(order.verificationStatus);
    const terminal = TERMINAL_STATUSES.has(String(order.status || 'queued').toLowerCase()) && !pending;
    return status === 'pending_verification' ? pending : status === 'terminal' ? terminal : !terminal && !pending;
  });
  const compare = ({ order: a }, { order: b }) => (
    (panel ? Number(Boolean(a.humanAckAt)) - Number(Boolean(b.humanAckAt)) : 0)
    || String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))
    || String(a.workOrderId).localeCompare(String(b.workOrderId))
    || String(a.roomId).localeCompare(String(b.roomId))
  );
  matching.sort(compare);
  const snapshotKey = crypto.createHash('sha256').update(JSON.stringify(matching.map(({ order }) => (
    panel ? [order.roomId, order.workOrderId, order.updatedAt] : [order.roomId, order.workOrderId]
  )))).digest('hex');
  const summary = ({ ownerSession, order, projection }) => summarize(ownerSession, order, projection);
  const workOrders = matching.slice(offset, offset + limit).map(summary);
  const activeWorkOrders = panel && bucket !== 'in_flight' && offset === 0
    ? records.filter(({ projection }) => projection.bucket === 'in_flight').sort(compare).slice(0, limit).map(summary)
    : [];
  return {
    counts, workOrders, total: matching.length, limit, offset, hasMore: offset + workOrders.length < matching.length, snapshotKey,
    ...(panel ? { bucket, activeWorkOrders, ...(focused ? { focusedWorkOrder: summary(focused) } : {}) } : {}),
  };
}

module.exports = { ledgerPage };
