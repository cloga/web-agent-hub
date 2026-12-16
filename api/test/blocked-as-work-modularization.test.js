'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const blockedAsWork = require('../src/lib/blockedAsWork');

test('blocked-as-work facade retains the legacy CommonJS exports', () => {
  const constants = [
    'BLOCKED_AS_WORK_SCHEMA_VERSION',
    'BLOCKER_TYPES',
    'BLOCKED_STATES',
    'HOST_ADAPTER_TYPES',
    'GENUINE_L3_BOUNDARIES',
    'LOSSLESS_BOUNDARY_INVARIANTS',
    'MAX_VERIFICATION_REJECTIONS',
    'MAX_BOUNDED_PIVOTS',
    'HANDOFF_COOLDOWN_MS',
    'MAX_HANDOFF_COMPENSATIONS',
    'DEFAULT_TAKEOVER_DEADLINE_MS',
    'DEFAULT_RECHECK_INTERVAL_MS',
    'DEFAULT_EVIDENCE_TASK_TTL_MS',
  ];
  const functions = [
    'canonicalJson',
    'canonicalHash',
    'computeCriticEntryDigest',
    'computeBudgetLedgerDigest',
    'ensureBlockedAsWorkState',
    'verifyBlockedAsWorkIntegrity',
    'resolveTrustedBudgetLineage',
    'resolveWorkOrderGeneration',
    'hasActiveHumanDecisionGate',
    'hasActiveL3Boundary',
    'isContinuationPivotCandidate',
    'buildUntrustedLedgerHoldPatch',
    'enterUntrustedLedgerHold',
    'buildSyncFromHandleVerifyPatch',
    'syncContinuationRootFromHandleVerify',
    'buildReworkFailureTakeoverPatch',
    'claimBlockedWorkOrder',
    'completeReadonlyEvidenceTask',
    'recordCriticVerdictToLedger',
    'executeBlockedCompensation',
    'recordExplicitL3Approval',
    'inheritBlockedAsWorkContinuation',
    'evaluateBlockedAsWork',
    'handleGetBlockedAsWork',
    'handleBlockedTakeover',
    'handleCompleteEvidenceTask',
    'handleRecordCriticVerdict',
    'handleExecuteCompensation',
    'handleHandoffContinuation',
    'handleRecordL3Approval',
  ];

  assert.deepEqual(Reflect.ownKeys(blockedAsWork), [...constants, ...functions]);
  for (const name of constants) {
    assert.notEqual(blockedAsWork[name], undefined, name);
  }
  for (const name of functions) {
    assert.equal(typeof blockedAsWork[name], 'function', name);
  }
});

test('blocked-as-work facade does not exceed 600 lines', () => {
  const facade = fs.readFileSync(require.resolve('../src/lib/blockedAsWork'), 'utf8');
  const lines = facade.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();

  assert.ok(lines.length <= 600, `Expected at most 600 facade lines, found ${lines.length}`);
});
