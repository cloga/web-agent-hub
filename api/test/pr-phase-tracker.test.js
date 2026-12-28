'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  MAX_CI_FIX_ATTEMPTS,
  CI_FAILURE_MAX_AGE_MS,
  derivePrPhase,
  evaluateCiAutoFixAction,
  isPrPhaseNeedsYou,
} = require('../src/lib/prPhaseTracker');
const inbox = require('../src/lib/workOrderInbox');
const { buildWorkOrderListSummary } = require('../src/lib/storeShared');

const NOW = Date.parse('2026-12-28T12:00:00.000Z');

test('derivePrPhase resolves all four phases and returns null for drafts or missing PRs without settled commits', () => {
  // Draft PR always returns null regardless of checks or autoMergeEnabled
  assert.equal(derivePrPhase({ state: 'OPEN', draft: true, autoMergeEnabled: true }), null);
  assert.equal(derivePrPhase({ state: 'OPEN', isDraft: true, checks: 'failure' }, { ciFixState: { exhausted: true } }), null);

  // No PR
  assert.equal(derivePrPhase(null), null);
  assert.equal(derivePrPhase(null, { settledCommits: true }), 'settled');

  // MERGED / CLOSED -> settled
  assert.equal(derivePrPhase({ state: 'MERGED' }), 'settled');
  assert.equal(derivePrPhase({ state: 'CLOSED' }), 'settled');

  // OPEN -> review / merging / ci_failed
  assert.equal(derivePrPhase({ state: 'OPEN', checks: 'success' }), 'review');
  assert.equal(derivePrPhase({ state: 'OPEN', autoMergeEnabled: true, checks: 'pending' }), 'merging');
  assert.equal(derivePrPhase({ state: 'OPEN', checks: 'failure' }), 'review');
  assert.equal(
    derivePrPhase({ state: 'OPEN', checks: 'failure', autoMergeEnabled: true }, { ciFixState: { exhausted: true } }),
    'ci_failed',
  );
  assert.equal(
    derivePrPhase({ state: 'OPEN', checks: 'failure' }, { ciFixState: { haltedNoNewRun: true } }),
    'ci_failed',
  );
});

test('isPrPhaseNeedsYou returns true only for ci_failed', () => {
  assert.equal(isPrPhaseNeedsYou('ci_failed'), true);
  assert.equal(isPrPhaseNeedsYou('review'), false);
  assert.equal(isPrPhaseNeedsYou('merging'), false);
  assert.equal(isPrPhaseNeedsYou('settled'), false);
  assert.equal(isPrPhaseNeedsYou(null), false);
});

test('evaluateCiAutoFixAction bounds attempts to MAX_CI_FIX_ATTEMPTS, halts on no_new_run, and ignores stale/disabled/draft failures', () => {
  assert.equal(MAX_CI_FIX_ATTEMPTS, 3);
  assert.equal(CI_FAILURE_MAX_AGE_MS, 24 * 60 * 60 * 1000);

  const openFailedPr = {
    state: 'OPEN',
    draft: false,
    checks: 'failure',
    failedRunId: 'run_101',
    failedAt: new Date(NOW - 60_000).toISOString(),
  };

  // Disabled / draft / passing / >24h old -> noop
  assert.deepEqual(evaluateCiAutoFixAction(openFailedPr, null, { enabled: false, nowMs: NOW }), {
    action: 'noop',
    reason: 'disabled',
  });
  assert.deepEqual(evaluateCiAutoFixAction({ ...openFailedPr, draft: true }, null, { nowMs: NOW }), {
    action: 'noop',
    reason: 'draft_pr',
  });
  assert.deepEqual(evaluateCiAutoFixAction({ ...openFailedPr, checks: 'success' }, null, { nowMs: NOW }), {
    action: 'noop',
    reason: 'checks_not_failing',
  });
  assert.deepEqual(
    evaluateCiAutoFixAction(
      { ...openFailedPr, failedAt: new Date(NOW - CI_FAILURE_MAX_AGE_MS - 1).toISOString() },
      null,
      { nowMs: NOW },
    ),
    { action: 'noop', reason: 'failure_too_old' },
  );

  // Attempt 1 -> dispatch_fix
  const step1 = evaluateCiAutoFixAction(openFailedPr, null, { nowMs: NOW });
  assert.equal(step1.action, 'dispatch_fix');
  assert.equal(step1.attempt, 1);
  assert.equal(step1.failedRunId, 'run_101');
  assert.equal(step1.nextState.attempts, 1);
  assert.equal(step1.nextState.lastAttemptRunId, 'run_101');

  // Same failedRunId without producing a new CI run -> halt immediately (escalate_ci_failed)
  const halted = evaluateCiAutoFixAction(openFailedPr, step1.nextState, { nowMs: NOW + 60_000 });
  assert.equal(halted.action, 'escalate_ci_failed');
  assert.equal(halted.reason, 'no_new_run');
  assert.equal(halted.nextState.haltedNoNewRun, true);
  assert.equal(derivePrPhase(openFailedPr, { ciFixState: halted.nextState }), 'ci_failed');

  // Distinct failed runs proceed up to 3 attempts, then escalate on 4th failure
  const step2 = evaluateCiAutoFixAction({ ...openFailedPr, failedRunId: 'run_102' }, step1.nextState, { nowMs: NOW + 120_000 });
  assert.equal(step2.action, 'dispatch_fix');
  assert.equal(step2.attempt, 2);

  const step3 = evaluateCiAutoFixAction({ ...openFailedPr, failedRunId: 'run_103' }, step2.nextState, { nowMs: NOW + 180_000 });
  assert.equal(step3.action, 'dispatch_fix');
  assert.equal(step3.attempt, 3);

  const exhausted = evaluateCiAutoFixAction({ ...openFailedPr, failedRunId: 'run_104' }, step3.nextState, { nowMs: NOW + 240_000 });
  assert.equal(exhausted.action, 'escalate_ci_failed');
  assert.equal(exhausted.reason, 'max_attempts_reached');
  assert.equal(exhausted.nextState.exhausted, true);
  assert.equal(derivePrPhase(openFailedPr, { ciFixState: exhausted.nextState }), 'ci_failed');
});

test('workOrderInbox attaches computed prPhase and elevates ci_failed to needs_decision without breaking existing buckets', () => {
  const baseOrder = {
    workOrderId: 'wo_pr_1',
    roomId: 'sm',
    status: 'completed',
    verificationStatus: 'verified',
    createdAt: '2026-12-27T00:00:00Z',
    completedAt: '2026-12-27T01:00:00Z',
    updatedAt: '2026-12-27T01:00:00Z',
    ownerKind: 'super_master',
  };

  // Review / Merging / Settled preserve completed_digest for verified order
  const [reviewOrder] = inbox.projectWorkOrderInbox([
    { ...baseOrder, prDelivery: { state: 'OPEN', checks: 'success' } },
  ], NOW);
  assert.equal(reviewOrder.prPhase, 'review');
  assert.equal(reviewOrder.bucket, 'completed_digest');

  const [mergingOrder] = inbox.projectWorkOrderInbox([
    { ...baseOrder, prDelivery: { state: 'OPEN', autoMergeEnabled: true } },
  ], NOW);
  assert.equal(mergingOrder.prPhase, 'merging');
  assert.equal(mergingOrder.bucket, 'completed_digest');

  const [settledOrder] = inbox.projectWorkOrderInbox([
    { ...baseOrder, prDelivery: { state: 'MERGED' } },
  ], NOW);
  assert.equal(settledOrder.prPhase, 'settled');
  assert.equal(settledOrder.bucket, 'completed_digest');

  // ci_failed escalates to needs_decision and is protected from stale cleanup
  const [ciFailedOrder] = inbox.projectWorkOrderInbox([
    {
      ...baseOrder,
      prDelivery: { state: 'OPEN', checks: 'failure' },
      ciFixState: { attempts: 3, exhausted: true },
    },
  ], NOW);
  assert.equal(ciFailedOrder.prPhase, 'ci_failed');
  assert.equal(ciFailedOrder.bucket, 'needs_decision');
  assert.equal(ciFailedOrder.staleEligible, false);
  assert.equal(ciFailedOrder.decisionBrief.decisionKind, 'circuit_breaker');

  // Human resolution still closes a ci_failed order
  const [resolvedCiFailed] = inbox.projectWorkOrderInbox([
    {
      ...baseOrder,
      humanResolvedAt: new Date(NOW).toISOString(),
      prDelivery: { state: 'OPEN', checks: 'failure' },
      ciFixState: { attempts: 3, exhausted: true },
    },
  ], NOW);
  assert.equal(resolvedCiFailed.bucket, 'completed_digest');
});

test('P1-3: stale prPhase yields to confirmed merge, ledgerEvidence fallback resolves review, and buildWorkOrderListSummary preserves ci_failed & merging', () => {
  const baseOrder = {
    workOrderId: 'wo_p13_1',
    roomId: 'sm',
    status: 'completed',
    verificationStatus: 'verified',
    projectRepo: 'example-owner/web-agent-hub',
    createdAt: '2026-12-27T00:00:00Z',
    completedAt: '2026-12-27T01:00:00Z',
    updatedAt: '2026-12-27T01:00:00Z',
    ownerKind: 'super_master',
  };

  // (a) Stale prPhase: 'ci_failed' with confirmed merge resolves to 'settled' & completed_digest
  const staleMerged = {
    ...baseOrder,
    prPhase: 'ci_failed',
    mergeState: { status: 'merged', prNumber: 997, repo: 'example-owner/web-agent-hub' },
  };
  assert.equal(inbox.resolveWorkOrderPrPhase(staleMerged), 'settled');
  assert.equal(inbox.classifyWorkOrder(staleMerged), 'completed_digest');
  const [projectedStaleMerged] = inbox.projectWorkOrderInbox([staleMerged], NOW);
  assert.equal(projectedStaleMerged.prPhase, 'settled');
  assert.equal(projectedStaleMerged.bucket, 'completed_digest');

  const staleReleaseMerged = {
    ...baseOrder,
    prPhase: 'ci_failed',
    releaseStatus: { merged: { status: 'confirmed', prNumber: 997 } },
  };
  assert.equal(inbox.resolveWorkOrderPrPhase(staleReleaseMerged), 'settled');
  assert.equal(inbox.projectWorkOrderInbox([staleReleaseMerged], NOW)[0].prPhase, 'settled');

  // (b) deliveryEvidence without top-level deliverySummary resolves to 'review', and mergeState-only PR also resolves to 'review'
  const fromDeliveryEvidence = {
    ...baseOrder,
    deliveryEvidence: { prNumber: 997, repo: 'example-owner/web-agent-hub', prUrl: 'https://github.com/example-owner/web-agent-hub/pull/997' },
  };
  assert.equal(inbox.resolveWorkOrderPrPhase(fromDeliveryEvidence), 'review');
  assert.equal(inbox.projectWorkOrderInbox([fromDeliveryEvidence], NOW)[0].prPhase, 'review');

  const fromMergeStateOnly = {
    ...baseOrder,
    mergeState: { status: 'pending', prNumber: 998 },
  };
  assert.equal(inbox.resolveWorkOrderPrPhase(fromMergeStateOnly), 'review');

  // (c) ci_failed and autoMergeEnabled merging project identically before AND after buildWorkOrderListSummary
  const ciFailedFull = {
    ...baseOrder,
    workOrderId: 'wo_p13_ci',
    prDelivery: { state: 'OPEN', checks: 'failure', failedRunId: 'run_42' },
    ciFixState: { attempts: 3, exhausted: true, lastAttemptRunId: 'run_42' },
  };
  const [beforeSummary] = inbox.projectWorkOrderInbox([ciFailedFull], NOW);
  const [afterSummary] = inbox.projectWorkOrderInbox([buildWorkOrderListSummary(ciFailedFull)], NOW);
  assert.deepEqual([beforeSummary.bucket, beforeSummary.prPhase], ['needs_decision', 'ci_failed']);
  assert.deepEqual([afterSummary.bucket, afterSummary.prPhase], ['needs_decision', 'ci_failed']);

  const mergingFull = {
    ...baseOrder,
    workOrderId: 'wo_p13_merge',
    mergeState: { status: 'pending', prNumber: 999, autoMergeEnabled: true },
  };
  const [beforeMerge] = inbox.projectWorkOrderInbox([mergingFull], NOW);
  const [afterMerge] = inbox.projectWorkOrderInbox([buildWorkOrderListSummary(mergingFull)], NOW);
  assert.deepEqual([beforeMerge.bucket, beforeMerge.prPhase], ['completed_digest', 'merging']);
  assert.deepEqual([afterMerge.bucket, afterMerge.prPhase], ['completed_digest', 'merging']);
});

test('Round 2 Issue 1: stale merge receipts across appends, retries, verificationRunId, or active merging never mask ci_failed/merging as settled', () => {
  const baseOrder = {
    workOrderId: 'wo_r2_1',
    roomId: 'sm',
    status: 'completed',
    verificationStatus: 'verified',
    projectRepo: 'example-owner/web-agent-hub',
    createdAt: '2026-12-27T00:00:00Z',
    completedAt: '2026-12-27T01:00:00Z',
    updatedAt: '2026-12-27T01:00:00Z',
    ownerKind: 'super_master',
  };
  const ciFailedPr = {
    prDelivery: { state: 'OPEN', checks: 'failure', failedRunId: 'run_new' },
    ciFixState: { attempts: 3, exhausted: true, lastAttemptRunId: 'run_new' },
  };

  // 1. Completed append (deliveryKey 1:1) vs stale mergeState.deliveryKey 1:0
  const afterAppend = {
    ...baseOrder,
    appends: [{ status: 'completed' }],
    mergeState: { status: 'merged', deliveryKey: '1:0', prNumber: 997 },
    ...ciFailedPr,
  };
  const [projAppend] = inbox.projectWorkOrderInbox([afterAppend], NOW);
  assert.equal(projAppend.prPhase, 'ci_failed');
  assert.equal(projAppend.bucket, 'needs_decision');

  // 2. Retry (batchAttempt 2 -> deliveryKey 2:0) vs stale mergeState.deliveryKey 1:0
  const afterRetry = {
    ...baseOrder,
    batchAttempt: 2,
    mergeState: { status: 'merged', deliveryKey: '1:0', prNumber: 997 },
    ...ciFailedPr,
  };
  const [projRetry] = inbox.projectWorkOrderInbox([afterRetry], NOW);
  assert.equal(projRetry.prPhase, 'ci_failed');
  assert.equal(projRetry.bucket, 'needs_decision');

  // 3. New verificationRunId ('vr_2') vs stale mergeState.verificationRunId ('vr_1')
  const afterNewRun = {
    ...baseOrder,
    verificationRunId: 'vr_2',
    mergeState: { status: 'merged', verificationRunId: 'vr_1', prNumber: 997 },
    ...ciFailedPr,
  };
  const [projNewRun] = inbox.projectWorkOrderInbox([afterNewRun], NOW);
  assert.equal(projNewRun.prPhase, 'ci_failed');
  assert.equal(projNewRun.bucket, 'needs_decision');

  // 4. Prior confirmed releaseStatus.merged with active mergeState.status === 'merging'
  const activeMerging = {
    ...baseOrder,
    releaseStatus: { merged: { status: 'confirmed', prNumber: 997 } },
    mergeState: { status: 'merging', prNumber: 997 },
  };
  const [projMerging] = inbox.projectWorkOrderInbox([activeMerging], NOW);
  assert.equal(projMerging.prPhase, 'merging');

  // 5. Normal current merged delivery with stale prPhase: 'ci_failed' still settles cleanly
  const currentMerged = {
    ...baseOrder,
    prPhase: 'ci_failed',
    mergeState: { status: 'merged', deliveryKey: '1:0', prNumber: 997 },
  };
  const [projSettled] = inbox.projectWorkOrderInbox([currentMerged], NOW);
  assert.equal(projSettled.prPhase, 'settled');
  assert.equal(projSettled.bucket, 'completed_digest');
});

test('web/decision-inbox.js renders prPhase pill and handles 409 ASK_SUPERSEDED cleanly with refresh prompt', async () => {
  const inboxSrc = fs.readFileSync(path.resolve(__dirname, '../../web/decision-inbox.js'), 'utf8');
  assert.doesNotMatch(inboxSrc, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);

  class Element {
    constructor(tag) {
      this.tagName = tag;
      this.className = '';
      this.children = [];
      this.dataset = {};
      this.events = {};
      this.attributes = {};
      this.classList = { add() {} };
    }
    set textContent(value) { this._text = String(value ?? ''); this.children = []; }
    get textContent() { return this._text || this.children.map((c) => c.textContent).join(''); }
    append(...children) { this.children.push(...children); }
    setAttribute(name, value) { this.attributes[name] = value; }
    querySelectorAll() { return []; }
    addEventListener(event, cb) { this.events[event] = cb; }
  }

  const browser = vm.createContext({
    document: { createElement: (tag) => new Element(tag), activeElement: null },
    crypto: { randomUUID: () => 'test-uuid-prphase' },
  });
  vm.runInContext(inboxSrc, browser);

  const list = new Element('div');
  let refreshes = 0;
  const order = {
    roomId: 'sm',
    workOrderId: 'wo_ci_1',
    status: 'completed',
    bucket: 'needs_decision',
    prPhase: 'ci_failed',
    updatedAt: '2026-12-28T00:00:00Z',
    deliverySummary: { prNumber: 997 },
  };
  const ui = new browser.DecisionInbox({
    tabs: new Element('div'),
    list,
    api: async () => {
      throw Object.assign(new Error('This prompt is no longer active'), {
        status: 409,
        data: { code: 'ASK_SUPERSEDED', currentAskId: 'apr_new' },
      });
    },
    refresh: async () => { refreshes += 1; },
    onUpdate: () => {},
  });

  ui.render([order]);
  assert.match(list.textContent, /CI Failed/);

  // Test other phase labels render cleanly in completed_digest
  const digestList = new Element('div');
  const digestUi = new browser.DecisionInbox({ tabs: new Element('div'), list: digestList, api: async () => ({}), refresh: async () => {}, onUpdate: () => {} });
  digestUi.render([
    { ...order, workOrderId: 'wo_rev', bucket: 'completed_digest', prPhase: 'review' },
    { ...order, workOrderId: 'wo_mrg', bucket: 'completed_digest', prPhase: 'merging' },
    { ...order, workOrderId: 'wo_set', bucket: 'completed_digest', prPhase: 'settled' },
  ]);
  assert.match(digestList.textContent, /Review/);
  assert.match(digestList.textContent, /Merging/);
  assert.match(digestList.textContent, /Settled/);

  // 409 ASK_SUPERSEDED triggers refresh and surfaces user message + refresh button
  await ui.decide(order, 'resolve');
  assert.equal(refreshes, 1);
  assert.match(list.textContent, /该提示已失效或已被更新的提问替代/);
  assert.match(list.textContent, /刷新当前问题/);
});
