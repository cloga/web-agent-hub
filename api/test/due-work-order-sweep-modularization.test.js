'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const sweep = require('../src/lib/dueWorkOrderSweep');

test('due work-order sweep facade stays thin', () => {
  const facade = readFileSync(require.resolve('../src/lib/dueWorkOrderSweep'), 'utf8');
  const lineCount = facade.replace(/\r?\n$/, '').split(/\r?\n/).length;
  const maxLines = 60;
  assert.ok(lineCount <= maxLines, `Expected at most ${maxLines} facade lines, got ${lineCount}`);
});

test('due work-order sweep facade preserves the public exports', () => {
  const expectedExports = [
    'canRecoverRunningAppend',
    'DUE_SWEEP_PAGE_SIZE',
    'DEFAULT_RESERVED_DUE_CAPACITY',
    'DEFAULT_MAX_DUE_PER_TICK',
    'DEFAULT_REGULAR_ACTIVE_BUDGET',
    'DEFAULT_MAX_DISCOVERY_PAGES',
    'DEFAULT_INCONCLUSIVE_WINDOW_MS',
    'DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS',
    'DEFAULT_INCONCLUSIVE_BACKOFF_BASE_MS',
    'DEFAULT_SLA_RECOVERY_WINDOW_MS',
    'DEFAULT_SLA_RECOVERY_BUDGET',
    'DEFAULT_P0_SLA_MS',
    'WORK_ORDER_SWEEP_STATES',
    'INCONCLUSIVE_STATUSES',
    'TERMINAL_SLA_RECOVERY_STATUSES',
    'isClosedForSweep',
    'extractWorkOrderPriority',
    'isHighPriorityWorkOrder',
    'isP0WorkOrder',
    'classifyWorkOrderSweepState',
    'activeExecutionStage',
    'hasActiveSerialVerification',
    'workOrderGeneration',
    'currentInconclusiveState',
    'currentSlaRecovery',
    'validateReceiptGeneration',
    'resolveSlaDeadlineMs',
    'isSlaBreached',
    'isInconclusiveDue',
    'isHandoffReadInconclusive',
    'classifyDueWorkOrder',
    'compareDueCandidates',
    'resolveWorkOrderOwner',
    'enterInconclusiveState',
    'reserveHandoffReadRetry',
    'recordIncomingWorkOrderReceipt',
    'probeWorkOrderEvidence',
    'reconcileInconclusiveWorkOrder',
    'reconcileSlaOverdueWorkOrder',
    'listWorkOrdersPageIsolated',
    'collectDuePriorityCandidates',
    'persistDueSweepState',
  ];
  assert.deepEqual(Reflect.ownKeys(sweep), expectedExports);
  for (const name of expectedExports) {
    assert.notEqual(sweep[name], undefined, `Missing value for ${name}`);
  }
});
