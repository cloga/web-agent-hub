'use strict';

function mergeReconciliationGeneration(order) {
  return `${Number(order.batchAttempt || 1)}:${(order.appends || []).length}`;
}

function isExternallyMergedDelivery(order) {
  return order?.status === 'completed'
    && order.mergeState?.status === 'merged'
    && order.mergeState.reconciliation?.externalGeneration === mergeReconciliationGeneration(order);
}

function deliveryAppends(appends = []) {
  return Array.isArray(appends)
    ? appends.filter((a) => a && !a.isolatedFailure && ['completed', 'blocked', 'failed'].includes(a.status))
    : [];
}

function deliveryKey(order) {
  return `${Number(order.batchAttempt || 1)}:${deliveryAppends(order.appends).length}`;
}

module.exports = { mergeReconciliationGeneration, isExternallyMergedDelivery, deliveryAppends, deliveryKey };
