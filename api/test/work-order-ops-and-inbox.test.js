'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { explainVerificationStrategy, isHostOpsWorkOrder, VERIFICATION_STRATEGIES } = require('../src/lib/workOrders');
const { isUnfulfillableReadonlyGap } = require('../src/lib/workOrderOpsClassification');
const { buildMergedIssueIndex, resolveRelatedMergedPr } = require('../src/lib/humanDecisionEvidence');
const { parseWorkOrderTitlePrefixes } = require('../src/lib/workOrderInbox');
const { recoverTimedOutWorkOrder } = require('../src/lib/superMasterTimeout');
const { LEAD_TRIAGE } = require('../src/lib/leadTriage');

const CAPABLE_HOST = {
  hostId: 'home-dell-7400-dsh',
  online: true,
  controlPlane: { unifiedPremerge: true, unifiedPremergeContractVersion: 1 },
};

test('explainVerificationStrategy exempts Host Ops work orders from hub_unified_premerge (#1404)', () => {
  const env = { HUB_GITHUB_PREMERGE_READ_REPO: 'cloga/web-agent-hub' };

  const byTitle = explainVerificationStrategy({
    isSuperMasterWorkOrder: true,
    taskType: 'implementation',
    title: '[Host Ops] 排查恢复 dell-7400 Home Assistant 小米之家集成 unavailable',
    prompt: '在 dell-7400 本机排查并恢复 Home Assistant 集成',
    executionMode: 'autopilot',
    projectRepo: 'cloga/web-agent-hub',
    targetHosts: [CAPABLE_HOST],
    env,
  });
  assert.equal(byTitle.verificationStrategy, VERIFICATION_STRATEGIES.LEGACY_DUAL);
  assert.equal(byTitle.verificationFallbackReason, 'host_ops_order');

  const byTaskType = explainVerificationStrategy({
    isSuperMasterWorkOrder: true,
    taskType: 'host_ops',
    title: '恢复 Home Assistant 集成',
    executionMode: 'autopilot',
    projectRepo: 'cloga/web-agent-hub',
    targetHosts: [CAPABLE_HOST],
    env,
  });
  assert.equal(byTaskType.verificationStrategy, VERIFICATION_STRATEGIES.LEGACY_DUAL);
  assert.equal(byTaskType.verificationFallbackReason, 'host_ops_order');

  const byPrompt = explainVerificationStrategy({
    isSuperMasterWorkOrder: true,
    taskType: 'implementation',
    title: '排查恢复 dell-7400 Home Assistant 小米之家集成 unavailable 并打开客厅电视',
    prompt: '严格为宿主机运维操作：严禁修改任何 git 仓库代码，排查并恢复 xiaomi_home 集成。',
    executionMode: 'autopilot',
    projectRepo: 'cloga/web-agent-hub',
    targetHosts: [CAPABLE_HOST],
    env,
  });
  assert.equal(byPrompt.verificationStrategy, VERIFICATION_STRATEGIES.LEGACY_DUAL);
  assert.equal(byPrompt.verificationFallbackReason, 'host_ops_order');

  const normalCode = explainVerificationStrategy({
    isSuperMasterWorkOrder: true,
    taskType: 'implementation',
    title: 'feat(web): add dedicated camera workspace',
    prompt: 'Implement camera workspace in web/camera-workspace.js and open a PR.',
    executionMode: 'autopilot',
    projectRepo: 'cloga/web-agent-hub',
    targetHosts: [CAPABLE_HOST],
    env,
  });
  assert.equal(normalCode.verificationStrategy, VERIFICATION_STRATEGIES.HUB_UNIFIED_PREMERGE);
  assert.equal(normalCode.verificationFallbackReason, null);
  assert.equal(isHostOpsWorkOrder({ title: '[自治改派] [Host Ops] restart gateway' }), true);
});

test('resolveRelatedMergedPr detects merged PR even when issue number is truncated out of work-order title (#1404)', () => {
  const mergedOrder = {
    workOrderId: 'wo_merged_1334',
    title: 'feat(stackchan): add dual-mic DOA telemetry (#1319)',
    projectRepo: 'cloga/web-agent-hub',
    status: 'completed',
    verificationStatus: 'verified',
    mergeState: { status: 'merged', prNumber: 1334, prUrl: 'https://github.com/cloga/web-agent-hub/pull/1334' },
    updatedAt: '2026-12-30T13:27:37.000Z',
  };
  const staleTruncatedOrder = {
    workOrderId: 'wo_stale_doa',
    title: '[自治改派] feat(stackchan): add dual-mic DOA telemetry, gaze arbitration, manifest p',
    projectRepo: 'cloga/web-agent-hub',
    blockedReason: '仅本机隔离 worktree 提交并验证，尚未推送远端（关联 Tracking Issue #1319 / #931）。',
  };

  const mergedByIssue = buildMergedIssueIndex([mergedOrder]);
  const hit = resolveRelatedMergedPr(staleTruncatedOrder, staleTruncatedOrder.workOrderId, 'cloga/web-agent-hub', null, mergedByIssue);
  assert.deepEqual(hit, {
    issueNumber: 1319,
    prNumber: 1334,
    prUrl: 'https://github.com/cloga/web-agent-hub/pull/1334',
    workOrderId: 'wo_merged_1334',
  });
});

test('parseWorkOrderTitlePrefixes extracts Readonly Audit and Host Ops tags cleanly (#1404)', () => {
  const parsed = parseWorkOrderTitlePrefixes('[自治改派] [Readonly Audit] 核查 dell-7400 stackchan-gateway');
  assert.equal(parsed.title, '核查 dell-7400 stackchan-gateway');
  assert.deepEqual(parsed.tags, ['自治改派', 'Readonly Audit']);
});

test('recoverTimedOutWorkOrder skips autonomous reassignment for readonly unfulfillable evidence gaps (#1404)', async () => {
  const readonlyOrder = {
    roomId: 'sm_room',
    workOrderId: 'wo_ro_audit',
    title: '[Readonly Audit] 核查 dell-7400 DSH 热更新日志',
    status: 'blocked',
    triageState: LEAD_TRIAGE,
    verificationStatus: LEAD_TRIAGE,
    triageWakeSessionId: 's_triage_1',
    configSnapshot: { executionMode: 'readonly', taskType: 'research' },
    blockedReason: 'DSH updater 默认日志仅在 Cordis 内存缓冲，从设计上未被持久化，只读无法获取。',
  };
  assert.equal(isUnfulfillableReadonlyGap(readonlyOrder), true);

  let dispatched = false;
  const res = await recoverTimedOutWorkOrder({
    store: { getWorkOrder: async () => readonlyOrder },
    workOrder: readonlyOrder,
    ownerSession: { sessionId: 'sm_room' },
    member: { memberId: 'owner', role: 'owner' },
    hosts: [CAPABLE_HOST],
    dispatch: async () => { dispatched = true; return { status: 200, jsonBody: {} }; },
    leadTriageSessionId: 's_triage_1',
  });
  assert.equal(res.handled, false);
  assert.equal(res.reason, 'readonly_unfulfillable_evidence_gap');
  assert.equal(dispatched, false);
});
