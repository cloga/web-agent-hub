'use strict';

function mergeReconciliationGeneration(order) {
  return `${Number(order.batchAttempt || 1)}:${(order.appends || []).length}`;
}

function isExternallyMergedDelivery(order) {
  return order?.status === 'completed'
    && order.mergeState?.status === 'merged'
    && order.mergeState.reconciliation?.externalGeneration === mergeReconciliationGeneration(order);
}

module.exports = { mergeReconciliationGeneration, isExternallyMergedDelivery };
