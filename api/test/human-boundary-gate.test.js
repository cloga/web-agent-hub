'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { evaluateHumanBoundaryGate } = require('../src/lib/humanBoundaryGate');

test('human boundary requires evidence for both external decisions and L3 approvals', () => {
  for (const blockerCategory of [
    'cost_or_cloud_resource', 'product_or_safety_policy',
    'interactive_auth', 'new_secret_or_credential',
  ]) {
    assert.equal(evaluateHumanBoundaryGate({ blockerCategory }).allowed, false, blockerCategory);
    assert.equal(evaluateHumanBoundaryGate({ blockerCategory, checkedControlPlanes: ['provider'],
      whyNotSelfHealable: 'The provider requires an owner decision on this request.' }).allowed, true, blockerCategory);
  }
  const blockerCategory = 'l3_human_approval';
  assert.equal(evaluateHumanBoundaryGate({ blockerCategory }).allowed, false);
  assert.equal(evaluateHumanBoundaryGate({ blockerCategory, order: { pendingHumanApproval: true } }).allowed, true);
});

test('offline boundary requires positive directory evidence and rejects any online alternative', () => {
  const blockerCategory = 'host_offline_unreachable';
  assert.equal(evaluateHumanBoundaryGate({ blockerCategory }).allowed, false);
  assert.equal(evaluateHumanBoundaryGate({ blockerCategory, candidates: [{ online: false }] }).allowed, true);
  assert.equal(evaluateHumanBoundaryGate({
    blockerCategory, candidates: [{ online: false }, { online: true }],
  }).allowed, false);
  for (const originalHost of [{ online: true }, undefined]) {
    assert.equal(evaluateHumanBoundaryGate({
      blockerCategory, candidates: [{ online: false }], originalHosts: [originalHost],
    }).allowed, false);
  }
  assert.equal(evaluateHumanBoundaryGate({
    blockerCategory, candidates: [{ online: false }], originalHosts: [{ online: false }],
  }).allowed, true);
});

test('unclassified defects and unsupported exhaustion cannot enter the human inbox', () => {
  for (const blockerCategory of ['ordinary_bug', '', 'self_heal_exhausted', 'autonomy_budget_exhausted']) {
    assert.equal(evaluateHumanBoundaryGate({ blockerCategory }).allowed, false, blockerCategory);
  }
  for (const blockerCategory of ['self_heal_exhausted', 'autonomy_budget_exhausted']) {
    assert.equal(evaluateHumanBoundaryGate({
      blockerCategory, checkedControlPlanes: ['directory'], whyNotSelfHealable: 'not possible',
    }).allowed, false);
    assert.equal(evaluateHumanBoundaryGate({
      blockerCategory, checkedControlPlanes: ['directory', 'worktree'],
      whyNotSelfHealable: 'Both alternate nodes were tried and independent worktrees reproduced the failure.',
    }).allowed, false);
    const outcome = { completedAt: '2026-12-13T00:00:00Z', checkedControlPlanes: ['directory', 'worktree'],
      investigationEvidence: 'Both alternate nodes were tried and reproduced the failure.' };
    const first = { ...outcome, completedSessionId: 'round1' };
    assert.equal(evaluateHumanBoundaryGate({ blockerCategory, triageHistory: [first, first] }).allowed, false);
    assert.equal(evaluateHumanBoundaryGate({
      blockerCategory, triageHistory: [first, { ...outcome, completedSessionId: 'round2' }],
    }).allowed, true);
  }
});
