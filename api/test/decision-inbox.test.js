'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { buildWorkOrderListSummary } = require('../src/lib/storeShared');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { classifyWorkOrder, countWorkOrderBuckets, buildSuperMasterSystemPrompt, evaluateStrictVerificationGate } = require('../src/lib/superMaster');
const { handleSuperMasterWorkOrders, handleSuperMasterWorkOrderDecision } = require('../src/functions/superMaster');
const { handleAppendWorkOrder, handleAppendMessage, handleRetryWorkOrder } = require('../src/functions/sessions');
const inbox = require('../src/lib/workOrderInbox');
const { handleSuperMasterWorkOrdersBulkResolve } = require('../src/functions/superMaster');
Module._load = originalLoad;

const NOW = Date.parse('2026-12-12T00:00:00Z');
const old = {
  workOrderId: 'old', roomId: 'sm', status: 'failed', createdAt: '2026-12-10T00:00:00Z',
  completedAt: '2026-12-10T00:00:00Z', ownerKind: 'super_master',
};

test('exhausted incomplete triage is visible without creating an approval gate', () => {
  const order = { ...old, verificationStatus: 'lead_triage_incomplete', triageAttempts: 2, maxTriageAttempts: 2 };
  assert.equal(inbox.needsHumanDecision(order), true);
  assert.equal(inbox.countWorkOrderBuckets([order], NOW).needsDecision, 1);
  assert.equal(inbox.needsHumanDecision({ ...order, triageAttempts: 1 }), false);
  assert.equal(inbox.needsHumanDecision({ ...order, humanResolvedAt: new Date(NOW).toISOString() }), false);
});

test('legacy continuation reservations supersede only with a visible, eligible replacement and no human boundary', () => {
  const replacement = { roomId: 'other', workOrderId: 'next', status: 'running', createdAt: new Date(NOW).toISOString() };
  const source = { ...old, status: 'blocked', completedAt: replacement.createdAt,
    verificationStatus: 'lead_triage_incomplete', triageAttempts: 2,
    continuationReservation: { replacement: { roomId: replacement.roomId, workOrderId: replacement.workOrderId } } };
  const project = (raw, ...successors) => inbox.projectWorkOrderInbox([raw, ...successors].map(buildWorkOrderListSummary), NOW)[0];

  for (const successor of [replacement, { ...replacement, status: 'completed', verificationStatus: 'verified' }]) {
    const result = project(source, successor);
    assert.equal(result.autoArchivedReason, 'superseded');
    assert.equal(result.supersededByWorkOrderId, replacement.workOrderId);
    assert.equal(result.bucket, 'completed_digest');
  }
  for (const successor of [
    [], [{ ...replacement, roomId: 'unrelated' }], [{ ...replacement, status: 'queued_blocked' }],
    [{ ...replacement, status: 'failed' }], [{ ...replacement, stoppedAt: new Date(NOW).toISOString() }],
    [{ ...replacement, continuationDispatchPending: true, continuationOf: { roomId: source.roomId, workOrderId: source.workOrderId } }],
  ]) {
    assert.equal(project(source, ...successor).bucket, 'needs_decision');
  }
  for (const overrides of [
    { pendingHumanApproval: true }, { pendingApproval: true },
    { blockedAsWork: { state: 'awaiting_human_decision' } },
    { nodes: { worker: { status: 'retrying' } } },
  ]) {
    const result = project({ ...source, ...overrides }, replacement);
    assert.notEqual(result.bucket, 'completed_digest');
    assert.notEqual(result.autoArchivedReason, 'superseded');
  }
});

test('active status and Decision Inbox agree for closed deliveries and genuine review gates', () => {
  const { isActiveWorkOrderForStatus } = require('../src/lib/workOrders');
  const dirty = {
    status: 'completed', escalationTier: 'needs_human_decision',
    blockedAsWork: { state: 'awaiting_human_decision' },
    followupHook: { status: 'received' },
  };
  for (const [label, order, expected] of [
    ['verified', { ...dirty, verificationStatus: 'verified', pendingHumanApproval: false }, 'completed_digest'],
    ['merged', { ...dirty, pendingHumanApproval: true, mergeState: { status: 'merged' } }, 'completed_digest'],
    ['deployed', { ...dirty, releaseStatus: { stage: 'deployed' } }, 'completed_digest'],
    ['superseded', { ...dirty, verificationStatus: 'superseded', pendingHumanApproval: true }, 'completed_digest'],
    ['archived', { ...dirty, archivedAt: '2026-12-10', pendingHumanApproval: true }, 'completed_digest'],
    ['approved', { ...dirty, verificationStatus: 'escalated', humanApprovedAt: '2026-12-10' }, 'completed_digest'],
    ['historical follow-up', { status: 'timed_out', followupHook: { status: 'wake_pending' } }, 'completed_digest'],
    ['pending L3', { ...dirty, verificationStatus: 'verified', pendingHumanApproval: true }, 'needs_decision'],
    ['new HEAD', { ...dirty, verificationStatus: 'escalated', mergeState: { status: 'merged', headSha: 'a'.repeat(40) },
      humanApprovedAt: '2026-12-10', approvedHeadSha: 'a'.repeat(40), headSha: 'b'.repeat(40) }, 'needs_decision'],
    ['new L3 gate after release', { ...dirty, verificationStatus: 'escalated', releaseStatus: { stage: 'deployed' },
      mergeState: { status: 'awaiting_l3_approval' }, pendingHumanApproval: true }, 'needs_decision'],
    ['append in flight', { ...dirty, verificationStatus: 'verified', appends: [{ status: 'queued' }] }, 'in_flight'],
  ]) {
    assert.equal(isActiveWorkOrderForStatus(order), expected !== 'completed_digest', label);
    assert.equal(inbox.classifyWorkOrder(order), expected, label);
  }
});

test('explicit stop belongs to completed digest despite stale live/verifier flags, except pending human approval', () => {
  for (const verificationStatus of ['pending_delivery', 'pending_verification', 'preparing', 'verifying', 'escalated', 'stopped']) {
    const order = { ...old, completedAt: new Date(NOW).toISOString(), stoppedAt: new Date(NOW).toISOString(),
      verificationStatus, verificationAttempts: 2, verificationReworkPending: true,
      appends: [{ status: 'queued' }], escalationMeta: { blockerCategory: 'self_heal_exhausted' } };
    const projected = inbox.projectWorkOrderInbox([order], NOW)[0];
    assert.equal(projected.bucket, 'completed_digest', verificationStatus);
    assert.equal(projected.decisionBrief, undefined);
    assert.equal(inbox.countWorkOrderBuckets([order], NOW).needsDecision, 0);
    assert.equal(inbox.classifyWorkOrder({ ...order, appends: [], verificationReworkPending: false,
      verificationStatus: 'stopped', pendingHumanApproval: true }, NOW), 'needs_decision');
  }
});

test('failure age follows terminal completion rather than work-order creation or later metadata updates', () => {
  const recent = new Date(NOW - 1000).toISOString();
  for (const patch of [
    { completedAt: recent }, { finishedAt: recent },
    { nodes: { worker: { status: 'failed', completedAt: recent } } },
    { nodes: { worker: { status: 'blocked', finishedAt: recent } } },
    { updatedAt: recent },
  ]) {
    const projection = inbox.projectWorkOrderInbox([{ ...old, completedAt: '', ...patch }], NOW)[0];
    assert.equal(projection.bucket, 'completed_digest', JSON.stringify(patch));
    assert.equal(projection.staleEligible, false);
  }
  const expired = inbox.projectWorkOrderInbox([{ ...old, completedAt: old.createdAt, updatedAt: recent }], NOW)[0];
  assert.equal(expired.bucket, 'completed_digest');
  assert.equal(expired.staleEligible, true);
});

test('legacy ACK audit retains the pre-ACK failure window, including repeated acknowledgements', () => {
  const recent = new Date(NOW - 1000).toISOString();
  const order = { ...old, completedAt: '', updatedAt: recent, humanAckAt: recent, humanDecisions: [
    { action: 'ack', status: 'applied', deliveryStatus: 'failed', reviewedUpdatedAt: old.createdAt, at: recent },
    { action: 'ack', status: 'applied', deliveryStatus: 'failed', reviewedUpdatedAt: recent, at: recent },
  ] };
  assert.equal(inbox.classifyWorkOrder(order, NOW), 'completed_digest');
  assert.equal(inbox.projectWorkOrderInbox([order], NOW)[0].staleEligible, true);
  const fresh = { ...order, nodes: { worker: { status: 'failed', completedAt: recent } } };
  assert.equal(inbox.classifyWorkOrder(fresh, NOW), 'completed_digest');
  assert.equal(inbox.projectWorkOrderInbox([fresh], NOW)[0].staleEligible, false,
    'A fresh failed execution takes precedence over an old human audit for stale cleanup');
});

test('ACK API preserves the original fallback failure time instead of restarting its decision window', async (t) => {
  const f = await fixture(t);
  const failureAt = Date.now() - 23 * 60 * 60 * 1000;
  await f.create({ ...old, workOrderId: 'age_ack', completedAt: '', nodes: {}, verificationStatus: '', verificationAttempts: 0,
    escalationMeta: { blockerCategory: 'interactive_auth' } });
  f.store.workOrders.get('sm').get('age_ack').updatedAt = new Date(failureAt).toISOString();
  for (let version = 0; version < 2; version++) {
    const current = await f.store.getWorkOrder('sm', 'age_ack');
    const result = await f.decide(f.payload('ack', {
      expectedUpdatedAt: current.updatedAt, expectedDecisionVersion: version, idempotencyKey: `age_ack_${version}`,
    }), undefined, 'age_ack');
    assert.equal(result.status, 200);
    assert.equal(result.jsonBody.workOrder.failureReferenceAt, new Date(failureAt).toISOString());
  }
  const saved = await f.store.getWorkOrder('sm', 'age_ack');
  assert.equal(inbox.classifyWorkOrder(saved, failureAt + 86400000), 'needs_decision');
  assert.equal(inbox.classifyWorkOrder(saved, failureAt + 86400001), 'needs_decision');
  assert.equal(saved.humanDecisions[1].reviewedFailureAt, new Date(failureAt).toISOString());
});

test('projection filters internal and all recovered records regardless of title', () => {
  const result = inbox.projectWorkOrderInbox([
    old, { ...old, workOrderId: 'sm_verify_x' }, { ...old, workOrderId: 'legacy_sm_verify_x' },
    { ...old, workOrderId: 'recovered', recoveredFromSession: true, title: '[验收] internal' },
    { ...old, workOrderId: 'user', recoveredFromSession: true, title: '修复移动端输入框溢出' },
  ], NOW);
  assert.deepEqual(result.map((o) => o.workOrderId), ['old']);
  assert.equal(inbox.countWorkOrderBuckets(result, NOW).total, 1);
  assert.equal(result[0].autoArchivedReason, 'stale');
  assert.equal(result[0].staleEligible, true);
});

test('decision boundary is deterministic and conservative', () => {
  for (const delta of [0, 1]) {
    const timestamp = new Date(NOW - 86400000 - delta).toISOString();
    const order = { ...old, createdAt: timestamp, completedAt: timestamp };
    assert.equal(inbox.classifyWorkOrder(order, NOW), 'completed_digest');
    assert.equal(inbox.projectWorkOrderInbox([order], NOW)[0].staleEligible, Boolean(delta));
  }
  assert.equal(inbox.classifyWorkOrder({ ...old, ownerKind: 'room', createdAt: new Date(NOW).toISOString() }, NOW), 'completed_digest');
  assert.equal(inbox.classifyWorkOrder({ status: 'completed', verificationStatus: 'escalated', verificationAttempts: 1 }, NOW), 'completed_digest');
  assert.equal(inbox.classifyWorkOrder({ ...old, verificationStatus: 'escalated', verificationAttempts: 1, createdAt: new Date(NOW).toISOString() }, NOW), 'completed_digest');
  for (const blockerCategory of ['interactive_auth', 'new_secret_or_credential', 'l3_human_approval', 'host_offline_unreachable', 'self_heal_exhausted']) {
    assert.equal(inbox.classifyWorkOrder({ ...old, escalationMeta: { blockerCategory } }, NOW), 'needs_decision');
  }
  for (const status of ['running', 'reworking', 'verifying']) {
    assert.equal(inbox.classifyWorkOrder({ ...old, status, verificationStatus: 'escalated', verificationAttempts: 2 }, NOW), 'in_flight');
  }
});

test('supersession uses creation time, explicit lineage or substantive same-repo similarity', () => {
  const source = { ...old, title: '修复移动端输入框溢出并保留队列按钮', projectRepo: 'example-owner/hub', dispatchKey: 'repair' };
  const fresh = { ...source, workOrderId: 'new', status: 'running', createdAt: '2026-12-11T00:00:00Z' };
  const project = (next) => inbox.projectWorkOrderInbox([source, next], NOW)[0];
  assert.equal(project(fresh).supersededByWorkOrderId, 'new');
  assert.equal(project({ ...fresh, projectRepo: 'other/repo' }).autoArchivedReason, 'stale');
  assert.equal(project({ ...fresh, createdAt: source.createdAt, updatedAt: new Date(NOW).toISOString() }).autoArchivedReason, 'stale');
  assert.equal(project({ ...fresh, projectRepo: '', continuationOf: { roomId: 'sm', workOrderId: 'old' }, status: 'failed' }).autoArchivedReason, 'superseded');
  assert.equal(project({ ...fresh, title: '检查', dispatchKey: '', projectRepo: '' }).autoArchivedReason, 'stale');
  assert.equal(inbox.projectWorkOrderInbox([{ ...source, title: '修复', dispatchKey: '' }, { ...fresh, title: '修复', dispatchKey: '' }], NOW)[0].autoArchivedReason, 'stale');
  assert.equal(source.autoArchivedReason, undefined, 'Projection must not mutate execution records');
  const live = inbox.projectWorkOrderInbox([{ ...source, status: 'running', autoArchivedReason: 'superseded', supersededByWorkOrderId: 'stale_hint' }], NOW)[0];
  assert.equal(live.bucket, 'in_flight');
  assert.equal(live.supersededByWorkOrderId, undefined);
  assert.equal(inbox.projectWorkOrderInbox([{ ...old, createdAt: '', completedAt: '' }], NOW)[0].staleEligible, false, 'Unknown failure time is not proven stale');
});

test('confirmed same-PR history supersedes stopped failures, not live, unconfirmed or unrelated work', () => {
  const source = { ...old, title: 'Retry merge', status: 'completed', verificationStatus: 'escalated',
    verificationAttempts: 2, escalationTier: 'needs_human_decision', projectRepo: 'Example/Hub',
    mergeState: { status: 'failed', prNumber: 211, repo: 'example/hub' } };
  const receipt = { workOrderId: 'merged', roomId: 'other', projectRepo: 'example/hub', title: 'Original delivery',
    status: 'completed', createdAt: '2026-12-09T00:00:00Z' };
  for (const proof of [
    { releaseStatus: { merged: { status: 'confirmed', prNumber: 211 } } },
    { mergeState: { status: 'merged', prNumber: 211 } },
  ]) {
    const [closed] = inbox.projectWorkOrderInbox([source, { ...receipt, ...proof }], NOW);
    assert.equal(closed.bucket, 'completed_digest');
    assert.equal(closed.autoArchivedReason, 'superseded');
    assert.equal(closed.supersededByWorkOrderId, 'merged');
    assert.equal(closed.decisionAbandonEligible, false);
    assert.equal(closed.staleEligible, false);
  }
  const merged = { ...receipt, mergeState: { status: 'merged', prNumber: 211 } };
  for (const candidate of [
    { ...merged, projectRepo: 'example/other' },
    { ...merged, projectRepo: 'invalid' },
    { ...merged, mergeState: { status: 'merged', prNumber: 212 } },
    { ...merged, mergeState: { status: 'failed', prNumber: 211 } },
    { ...merged, prNumber: 212 },
    { ...merged, workOrderId: 'sm_verify_hidden' },
  ]) {
    assert.equal(inbox.projectWorkOrderInbox([source, candidate], NOW)[0].bucket, 'needs_decision');
  }
  const [active] = inbox.projectWorkOrderInbox([{ ...source, nodes: { worker: { status: 'running' } } }, merged], NOW);
  assert.equal(active.bucket, 'in_flight');
  assert.equal(active.autoArchivedReason, undefined);
});

test('canonical PR sources and repo conflicts agree between full records and stored list summaries', async (t) => {
  const blobStore = Object.assign(Object.create(AzureStorageStore.prototype), {
    blobContainer: { getBlockBlobClient: () => ({ uploadData: async () => {} }) },
  });
  const asListSummary = async (order) => {
    const entity = await blobStore._packWorkOrderPayload({ ...order, verificationEvidence: 'x'.repeat(340_000) });
    assert.ok(entity.listSummaryJson, 'This case must exercise the persisted Blob summary');
    return blobStore._readWorkOrderPayload(entity, { projection: 'summary' });
  };
  const projectRepo = { repo: 'bound/repo' };
  const pr = { prNumber: 211, repo: ' Bound/Repo ', prUrl: 'https://github.com/Bound/Repo/pull/211' };
  const foreign = { prNumber: 211, repo: 'Other/Repo' };
  const receipt = {
    workOrderId: 'receipt', roomId: 'other', title: 'Original delivery', projectRepo, status: 'completed',
    mergeState: { status: 'merged', prNumber: 211 },
  };
  await t.test('merge receipts retain both canonical PR identity and delivery timing', async () => {
    const mergedAt = '2026-01-02T03:04:05.000Z';
    const headSha = 'a'.repeat(40);
    const summary = await asListSummary({ ...receipt, mergeState: { status: 'merged', ...pr, mergedAt, headSha, deliveryKey: '1:0' } });
    assert.deepEqual(summary.mergeState, { status: 'merged', ...pr, repo: 'bound/repo', mergedAt, headSha, deliveryKey: '1:0' });
  });
  await t.test('a confirmed receipt for another HEAD does not suppress the current human decision', async () => {
    const full = { ...receipt, verificationStatus: 'verified', pendingHumanApproval: true,
      headSha: 'b'.repeat(40), mergeState: { ...receipt.mergeState, headSha: 'a'.repeat(40), deliveryKey: '1:0' } };
    assert.equal(inbox.classifyWorkOrder(full), 'needs_decision');
    assert.equal(inbox.classifyWorkOrder(await asListSummary(full)), 'needs_decision');
  });
  const contract = { state: 'pr_merged', prNumber: 211, headSha: 'a'.repeat(40) };
  for (const [name, patch, archived, merged = receipt] of [
    ['failed merge-only contract', { status: 'completed', mergeState: { status: 'failed' },
      configSnapshot: { projectRepo, deliveryContract: contract } }, true,
    { ...receipt, mergeState: { status: 'merged' }, configSnapshot: { projectRepo, deliveryContract: contract } }],
    ['primary delivery evidence', { deliveryEvidence: pr }, true],
    ['non-isolated append evidence', { appends: [
      { status: 'completed', deliveryEvidence: pr },
      { status: 'failed', isolatedFailure: true, deliveryEvidence: foreign },
    ] }, true],
    ['accepted precheck', { acceptedDelivery: { precheck: { prReady: pr } } }, true],
    ['release evidence URL', { releaseEvidence: { prUrl: pr.prUrl } }, true],
    ['foreign verification precheck with a bare order number', { prNumber: 211,
      verificationPrecheck: { prReady: foreign } }, false],
    ['foreign verification precheck without another source', { verificationPrecheck: { prReady: foreign } }, false],
    ['invalid explicit precheck repo cannot fall back to the bound repo', {
      verificationPrecheck: { prReady: { ...pr, repo: '' } },
    }, false],
    ['foreign accepted receipt', { acceptedDelivery: foreign }, false],
    ['foreign accepted precheck', { acceptedDelivery: { precheck: { prReady: foreign } } }, false],
    ['foreign delivery evidence', { prNumber: 211, deliveryEvidence: foreign }, false],
    ['foreign non-isolated append evidence', { prNumber: 211,
      appends: [{ status: 'completed', deliveryEvidence: foreign }] }, false],
    ['isolated append cannot supply a PR on its own', { appends: [
      { status: 'failed', isolatedFailure: true, deliveryEvidence: pr },
    ] }, false],
    ['URL cannot disagree with an explicit same-repo identity', { deliveryEvidence: {
      ...pr, prUrl: 'https://github.com/other/repo/pull/211',
    } }, false],
    ['same-repo sources disagree on PR number', { prNumber: 212, deliveryEvidence: pr }, false],
    ['foreign confirmed release is not evidence', { prNumber: 211 }, false, {
      ...receipt, mergeState: undefined, releaseStatus: { merged: { status: 'confirmed', ...foreign } },
    }],
    ['merge reference cannot substitute for a missing binding', {
      projectRepo: undefined, mergeState: { status: 'failed', ...pr },
    }, false],
    ['a newer repository field cannot override the frozen binding', {
      configSnapshot: { projectRepo: { repo: 'other/repo' } }, projectRepo, deliveryEvidence: pr,
    }, false],
  ]) {
    await t.test(name, async () => {
      const source = { ...old, title: 'Failed work', projectRepo, verificationStatus: 'escalated',
        escalationTier: 'needs_human_decision', ...patch };
      const orders = [source, merged];
      const compact = await Promise.all(orders.map(asListSummary));
      for (const [path, pair] of [['full', orders], ['listSummaryJson', compact]]) {
        const [projected] = inbox.projectWorkOrderInbox(pair, NOW);
        assert.equal(projected.bucket, archived ? 'completed_digest' : 'needs_decision', path);
        assert.equal(projected.autoArchivedReason, archived ? 'superseded' : undefined, path);
        assert.equal(projected.supersededByWorkOrderId, archived ? 'receipt' : undefined, path);
      }
    });
  }
});

test('merged PR receipts from legacy summaries only supersede orders for members who can see them', async (t) => {
  const f = await fixture(t);
  await f.store.saveAgentNode({ agentId: 'shared', allowedMembers: ['kid'] });
  await f.store.createSession({ sessionId: 'sharedroom', memberId: 'kid', kind: 'room', participants: ['shared'] });
  const projectRepo = 'example/hub';
  await f.store.createWorkOrder('sharedroom', {
    ...old, workOrderId: 'failed_merge', projectRepo, targetHostIds: ['shared'],
    configSnapshot: { projectRepo: { repo: projectRepo }, deliveryContract: { state: 'pr_merged', prNumber: 211 } },
    escalationMeta: { blockerCategory: 'self_heal_exhausted' },
  });
  await f.store.createWorkOrder('sharedroom', {
    ...old, workOrderId: 'foreign_precheck', projectRepo, targetHostIds: ['shared'],
    prNumber: 211, verificationPrecheck: { prReady: { prNumber: 211, repo: 'other/repo' } },
    escalationMeta: { blockerCategory: 'self_heal_exhausted' },
  });
  await f.create({ workOrderId: 'confirmed_merge', projectRepo, configSnapshot: { projectRepo: { repo: projectRepo } },
    verificationStatus: 'verified',
    mergeState: { status: 'merged', prNumber: 211 } });
  const blobStore = Object.create(AzureStorageStore.prototype);
  blobStore._downloadJsonBlob = async (id) => Buffer.from(JSON.stringify(await f.store.getWorkOrder(
    id === 'confirmed_merge' ? 'sm' : 'sharedroom', id)));
  const list = f.store.listWorkOrders.bind(f.store);
  t.mock.method(f.store, 'listWorkOrders', async (...args) => Promise.all((await list(...args)).map((row) => {
    const { configSnapshot, verificationPrecheck, mergeState, ...summary } = row;
    if (!['failed_merge', 'foreign_precheck', 'confirmed_merge'].includes(row.workOrderId)) return row;
    return blobStore._readWorkOrderPayload({ payloadBlobKey: row.workOrderId, listSummaryJson: JSON.stringify({
      ...summary, inboxPrIdentityIndexed: true,
      ...(mergeState ? { mergeState: { status: mergeState.status } } : {}),
      ...(verificationPrecheck ? { verificationPrecheck: { prReady: { prNumber: 211 } } } : {}),
    }) }, { projection: 'summary' });
  })));
  const owner = (await f.ledger()).jsonBody;
  assert.equal(owner.workOrders.find(({ workOrderId }) => workOrderId === 'failed_merge').autoArchivedReason, 'superseded');
  assert.equal(owner.workOrders.find(({ workOrderId }) => workOrderId === 'foreign_precheck').bucket, 'needs_decision');
  assert.equal(owner.counts.needsDecision, 2, 'The foreign precheck and unrelated fixture escalation remain');
  const kid = (await f.ledger('', { cookie: cookie('kid') })).jsonBody;
  assert.equal(kid.counts.needsDecision, 2);
  assert.ok(kid.workOrders.every((order) => !order.supersededByWorkOrderId && order.decisionAbandonEligible));
});

test('recent escalated failures need an approved tier to remain actionable', () => {
  for (const status of ['failed', 'blocked', 'timed_out', 'error']) {
    for (const verificationAttempts of [1, 2]) {
      const source = { ...old, status, verificationStatus: 'escalated', verificationAttempts,
        completedAt: new Date(NOW - 1000).toISOString() };
      assert.equal(inbox.classifyWorkOrder(source), 'completed_digest');
      const approved = { ...source, escalationTier: 'needs_human_decision' };
      const projected = inbox.projectWorkOrderInbox([approved], NOW)[0];
      assert.equal(projected.bucket, 'needs_decision');
      if (verificationAttempts === 1) assert.equal(projected.decisionBrief.decisionKind, 'timeout_retry');
      for (const closure of [{ humanResolvedAt: new Date(NOW).toISOString() }, { supersededBy: 'new' }]) {
        const closed = inbox.projectWorkOrderInbox([{ ...source, ...closure }], NOW)[0];
        assert.equal(closed.bucket, 'completed_digest');
        assert.equal(closed.decisionBrief, undefined);
      }
    }
    const aged = inbox.projectWorkOrderInbox([{ ...old, status, verificationStatus: 'escalated', verificationAttempts: 1 }], NOW)[0];
    assert.equal(aged.bucket, 'completed_digest');
    assert.equal(aged.staleEligible, true);
  }
});

test('historical failed rework remains actionable without allowing generic alerts or new triage', () => {
  for (const status of ['failed', 'completed']) {
    for (const verificationAttempts of [1, 2]) {
      for (const marker of [{ verificationAlertPending: true }, { escalationMeta: { reworkFailed: true } }]) {
        const source = { ...old, status, verificationStatus: 'escalated', verificationAttempts, ...marker };
        assert.equal(inbox.classifyWorkOrder(source), marker.escalationMeta ? 'needs_decision' : 'completed_digest');
        assert.equal(inbox.classifyWorkOrder({ ...source, escalationTier: '' }), 'completed_digest');
        assert.equal(inbox.classifyWorkOrder({ ...source, triageState: 'needs_lead_triage' }), 'in_flight');
        const approved = { ...source, escalationTier: 'needs_human_decision' };
        const projected = inbox.projectWorkOrderInbox([approved], NOW)[0];
        assert.equal(projected.bucket, 'needs_decision');
        const blockedRework = marker.escalationMeta?.reworkFailed || verificationAttempts === 1;
        assert.equal(projected.decisionBrief.decisionKind, blockedRework ? 'timeout_retry' : 'circuit_breaker');
        assert.equal(projected.decisionBrief.recommendedAction, blockedRework ? 'chat_retry' : 'reject_rework');
        if (blockedRework) assert.match(projected.decisionBrief.whatHappened, /自动返工.*无法启动/);
        assert.equal(projected.staleEligible, false);
        const successor = { ...source, workOrderId: 'new', status: 'running',
          createdAt: new Date(NOW).toISOString(), continuationOf: { roomId: 'sm', workOrderId: 'old' } };
        assert.equal(inbox.projectWorkOrderInbox([source, successor], NOW)[0].bucket, 'completed_digest');
        assert.equal(inbox.projectWorkOrderInbox([{ ...source, humanResolvedAt: new Date(NOW).toISOString() }], NOW)[0].bucket, 'completed_digest');
        assert.equal(inbox.classifyWorkOrder({ ...source, status: 'running' }, NOW), 'in_flight');
      }
    }
  }
  assert.equal(inbox.classifyWorkOrder({ status: 'completed', verificationStatus: 'escalated', verificationAttempts: 1 }, NOW), 'completed_digest');
});

test('briefs use safe Chinese complete sentences for every kind, never raw evidence', () => {
  for (const [patch, kind] of [
    [{ status: 'timed_out', timeoutMs: 120000 }, 'timeout_retry'],
    [{ escalationMeta: { blockerCategory: 'interactive_auth' } }, 'auth_or_credential'],
    [{ pendingHumanApproval: true }, 'approval_or_choice'],
    [{ verificationAttempts: 2, verificationStatus: 'escalated' }, 'circuit_breaker'],
    [{ escalationMeta: { blockerCategory: 'host_offline_unreachable' } }, 'host_offline'],
    [{ escalationMeta: { blockerCategory: 'self_heal_exhausted' } }, 'manual_review'],
  ]) {
    const brief = inbox.buildDecisionBrief({ ...old, ...patch, verificationEvidence: 'wo_secret aaaaaaa RAW_VERIFIER_LOG' });
    assert.equal(brief.decisionKind, kind);
    for (const key of ['badgeLabel', 'whatHappened', 'whyNeedYou', 'whatToDo', 'recommendedAction']) assert.equal(typeof brief[key], 'string');
    assert.doesNotMatch(JSON.stringify(brief), /wo_|aaaaaaa|RAW_VERIFIER_LOG/);
    for (const key of ['whatHappened', 'whyNeedYou', 'whatToDo']) assert.match(brief[key], /。$/);
  }
  const brief = inbox.buildDecisionBrief({ status: 'timed_out', timeoutMs: 120000, targetDisplayName: '开发电脑' });
  assert.match(brief.whatHappened, /120 秒/);
  assert.match(brief.whatHappened, /开发电脑/);
  assert.equal(inbox.buildDecisionBrief({ pendingHumanApproval: true, escalationMeta: { blockerCategory: 'interactive_auth' } }).decisionKind, 'approval_or_choice');
  assert.equal(inbox.buildDecisionBrief({ pendingHumanApproval: true }).recommendedAction, 'approve');
  const scopeChoice = inbox.buildDecisionBrief({ escalationMeta: { blockerCategory: 'l3_human_approval' } });
  assert.equal(scopeChoice.decisionKind, 'approval_or_choice');
  assert.equal(scopeChoice.recommendedAction, 'reject_rework');
  assert.doesNotMatch(scopeChoice.whatToDo, /批准|放行/);
  assert.match(scopeChoice.whatToDo, /方向|范围/);
  assert.match(inbox.buildDecisionBrief({ pendingHumanApproval: true }).whatToDo, /批准/);
});

test('ledger projects actionable approval, latest blocking review and incomplete triage without leaking secrets', async (t) => {
  const f = await fixture(t);
  const headSha = 'a'.repeat(40);
  const at = new Date(NOW).toISOString();
  const repo = 'example-owner/web-agent-hub';
  const prUrl = `https://github.com/${repo}/pull/497`;
  const secret = 'synthetic-secret-value';
  const prReady = { repo, prNumber: 497, prUrl, headSha, riskTier: 'L3', requiresHumanApproval: true };
  await f.create({
    workOrderId: 'approval-ledger', verificationStrategy: 'hub_unified_premerge', pendingHumanApproval: true,
    mergeState: { status: 'awaiting_l3_approval', prNumber: 497, reviewedHeadSha: headSha, reviewerVerified: true },
    verificationPrecheck: { prReady, githubVerification: {
      headSha, repo, prNumber: 497,
      checkRuns: ['api', 'web', 'adapters', 'auth', 'browser'].map((name) => ({ name, status: 'completed', conclusion: 'success' })),
    } },
    configSnapshot: { detectedHighRiskActions: [`更新生产授权; token="${secret}"`, ...Array(9).fill('X'.repeat(90))] },
    escalationMeta: { blockerCategory: 'l3_human_approval', whyNotSelfHealable: '生产权限变更需要明确授权。' },
    verificationHistory: [{ verdict: 'verified', at, awaitingL3Approval: true }],
  });
  const adoRepo = 'dev.azure.com/org/project/repo';
  const adoUrl = 'https://dev.azure.com/org/project/_git/repo/pullrequest/43';
  const adoPr = { ...prReady, provider: 'ado', repo: adoRepo, prUrl: adoUrl, prNumber: 43 };
  const mergeSha = 'b'.repeat(40);
  const adoRun = { status: 'completed', conclusion: 'success' };
  await f.create({
    workOrderId: 'ado-approval-ledger', verificationStrategy: 'hub_unified_premerge', pendingHumanApproval: true,
    configSnapshot: { projectRepo: { repo: adoRepo } },
    mergeState: { status: 'awaiting_l3_approval', provider: 'ado', prNumber: 43, reviewedHeadSha: headSha, reviewerVerified: true },
    verificationPrecheck: { prReady: adoPr, adoVerification: {
      ...adoPr, mergeSha, checkRuns: [
        { ...adoRun, name: 'Source build', sourceSha: headSha },
        { ...adoRun, name: 'PR validation', sourceSha: mergeSha, sourceRef: 'refs/pull/43/merge' },
        { ...adoRun, name: 'Other PR', sourceSha: mergeSha, sourceRef: 'refs/pull/44/merge' },
      ],
    } },
  });
  const blockers = [
    { severity: 'P1', category: 'regression', message: `\`web/inbox.js:17\` breaks PR #497; password="${secret} extra" wo_private` },
    { severity: 'P2', category: 'style', message: 'Advisory only' },
    { severity: 'P0', category: 'correctness', message: `Rollback corrupts the ledger. Bearer ${secret}` },
    { severity: 'P1', category: 'testing', message: 'X'.repeat(400) },
    { severity: 'P1', category: 'testing', message: 'Fourth blocker' },
  ];
  await f.create({
    workOrderId: 'breaker-ledger', verificationEvidence: `log authorization=Bearer ${secret}`,
    verificationHistory: [{ verdict: 'verified', at: '2026-12-11T00:00:00Z' },
      { verdict: 'escalated', rawVerdict: 'rejected', at, findingCounts: { P0: 1, P1: 3, P2: 1 }, blockingFindings: blockers }],
  });
  await f.create({
    workOrderId: 'triage-ledger', status: 'lead_triage_incomplete', verificationStatus: 'lead_triage_incomplete',
    triageState: 'lead_triage_incomplete', triageReason: 'runner-west is offline; diagnostics could not finish.',
  });
  await f.create({
    workOrderId: 'auth-ledger', status: 'blocked', escalationMeta: { blockerCategory: 'interactive_auth' },
    blockedAsWork: { state: 'awaiting_human_decision' }, triageState: 'needs_lead_triage',
    triageReason: 'gh auth login on runner-west requires the owner.', error: `sig=${secret}`,
  });
  const response = await f.ledger();
  assert.equal(response.status, 200);
  const byId = Object.fromEntries(response.jsonBody.workOrders.map((order) => [order.workOrderId, order]));
  const approval = byId['approval-ledger'];
  assert.equal(approval.bucket, 'needs_decision');
  assert.equal(approval.approvalStartsMerge, true);
  assert.deepEqual(approval.deliverySummary, { ...prReady, checksPassed: 5, checksTotal: 5, checksFailed: 0 });
  assert.deepEqual(approval.latestReview, { verdict: 'verified', at, awaitingL3Approval: true, blockingFindings: [] });
  assert.match(approval.decisionBrief.whatHappened, /PR #497.*L3/);
  assert.match(approval.decisionBrief.whyNeedYou, /生产权限变更.*更新生产授权/);
  assert.equal(approval.detectedHighRiskActions.length, 5);
  assert.equal(approval.detectedHighRiskActions[1].length, 72);
  assert.equal(byId['ado-approval-ledger'].approvalStartsMerge, false, 'Azure DevOps approval leaves completion to the human');
  const { provider, ...adoDelivery } = adoPr;
  assert.deepEqual(byId['ado-approval-ledger'].deliverySummary, { ...adoDelivery, checksPassed: 2, checksTotal: 2, checksFailed: 0 });
  const breaker = byId['breaker-ledger'];
  assert.equal(breaker.latestReview.verdict, 'rejected');
  assert.deepEqual(breaker.latestReview.findingCounts, { P0: 1, P1: 3, P2: 1 });
  assert.deepEqual(breaker.latestReview.blockingFindings.map(({ severity }) => severity), ['P0', 'P1', 'P1']);
  assert.match(breaker.latestReview.blockingFindings[1].message, /web\/inbox\.js:17 breaks PR #497/);
  assert.equal(breaker.latestReview.blockingFindings[2].message.length, 320);
  assert.match(breaker.decisionBrief.whatHappened, /1 个 P0、3 个 P1/);
  assert.match(breaker.decisionBrief.whyNeedYou, /Rollback corrupts the ledger/);
  assert.equal(byId['triage-ledger'].bucket, 'in_flight');
  assert.match(byId['triage-ledger'].triageReason, /runner-west is offline/);
  assert.equal(byId['auth-ledger'].bucket, 'needs_decision');
  assert.equal(byId['auth-ledger'].triageState, undefined, 'an earlier internal triage state must not override a human gate in the UI');
  assert.match(byId['auth-ledger'].decisionBrief.whyNeedYou, /gh auth login on runner-west/);
  assert.doesNotMatch(JSON.stringify(byId), new RegExp(`${secret}|wo_private`));
});

test('ledger projection rejects conflicting or unsafe PR evidence and does not infer a green build', () => {
  const { ledgerEvidenceFor } = require('../src/lib/workOrderLedgerEvidence');
  const headSha = 'a'.repeat(40);
  const source = {
    prNumber: 42, prUrl: 'https://dev.azure.com/org/Example%20Project/_git/repo/pullrequest/42', headSha,
    checkRuns: [
      { name: 'API', status: 'completed', conclusion: 'success' },
      { name: 'Web', status: 'completed', conclusion: 'failure' },
      { name: 'Browser', status: 'in_progress' },
      { name: 'Stale', status: 'completed', conclusion: 'success', headSha: 'b'.repeat(40) },
    ],
  };
  assert.deepEqual(ledgerEvidenceFor({ deliveryEvidence: source }).deliverySummary, {
    prNumber: 42, prUrl: source.prUrl, repo: 'dev.azure.com/org/example%20project/repo', headSha,
    checksPassed: 1, checksTotal: 3, checksFailed: 1,
  });
  for (const prUrl of [
    'https://github.com.attacker.test/org/repo/pull/42', 'https://name:password@github.com/org/repo/pull/42',
    'https://github.com/org/repo/pull/42?token=synthetic', 'https://github.com/org/../pull/42',
    'https://github.com/org/repo/pull/43', 'https://dev.azure.com/org/proj/_git/repo/pullrequest/43',
  ]) {
    assert.equal(ledgerEvidenceFor({ deliveryEvidence: { ...source, prUrl } }).deliverySummary, null, prUrl);
  }
  assert.deepEqual(ledgerEvidenceFor({ headSha: 'b'.repeat(40), acceptedDelivery: source }).deliverySummary, { headSha: 'b'.repeat(40) });
  assert.equal(ledgerEvidenceFor({ acceptedDelivery: source, verificationStatus: 'pending_delivery' }).deliverySummary, null);
  assert.deepEqual(ledgerEvidenceFor({ releaseStatus: { merged: { status: 'confirmed', prNumber: 42, sha: headSha } } }).deliverySummary,
    { prNumber: 42 }, 'merge SHA is not assumed to be the PR head');
});

test('bulk resolve authenticates, preflights all ids, archives only eligible stopped work and is idempotent', async (t) => {
  const f = await fixture(t);
  const bulk = (body, headers = { cookie: cookie('owner') }) => handleSuperMasterWorkOrdersBulkResolve({
    headers, json: async () => body && { idempotencyKey: `bulk_${require('node:crypto').randomUUID()}`, ...body },
  }, { warn() {}, error() {} });
  assert.equal((await bulk({ scope: 'stale' }, {})).status, 401);
  assert.equal((await bulk({ scope: 'stale' }, { authorization: 'Bearer worker-token', 'x-hub-host-id': 'worker' })).status, 401);
  for (const body of [null, {}, { scope: 'ids', workOrderIds: [] }, { scope: 'stale', note: 4 }, { scope: 'stale', extra: true }]) assert.equal((await bulk(body)).status, 400);
  await f.create({ ...old, workOrderId: 'stale', verificationStatus: '', verificationAttempts: 0 });
  assert.equal((await bulk({ scope: 'ids', workOrderIds: ['stale', 'missing'] })).status, 404);
  assert.equal((await f.store.getWorkOrder('sm', 'stale')).humanResolvedAt, undefined);
  const first = await bulk({ scope: 'stale', note: '清理历史记录。' });
  assert.equal(first.status, 200);
  assert.equal(first.jsonBody.resolvedCount, 1);
  const saved = await f.store.getWorkOrder('sm', 'stale');
  assert.equal(saved.humanDecisions.length, 1);
  assert.equal(saved.humanDecisions[0].action, 'resolve');
  const replay = await bulk({ scope: 'ids', workOrderIds: ['stale'] });
  assert.equal(replay.jsonBody.alreadyResolvedCount, 1);
  assert.equal((await f.store.getWorkOrder('sm', 'stale')).humanDecisionVersion, 1);
  await f.create({ workOrderId: 'live_bulk', status: 'running' });
  assert.equal((await bulk({ scope: 'ids', workOrderIds: ['live_bulk'] })).status, 409);
});

test('confirmed decision batches close exact IDs, including stopped circuit breakers, without replaying on newer work', async (t) => {
  const f = await fixture(t);
  const ids = ['order', ...Array.from({ length: 115 }, (_, i) => `decision_${i}`)];
  for (const workOrderId of ids.slice(1)) {
    await f.create({ ...old, workOrderId, verificationStatus: '', verificationAttempts: 0,
      escalationMeta: { blockerCategory: 'self_heal_exhausted' } });
  }
  const bulk = (workOrderIds, idempotencyKey = 'close_decisions') => handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') }, json: async () => ({ scope: 'needs_decision', workOrderIds, idempotencyKey }),
  }, { error() {}, warn() {} });
  assert.equal((await bulk()).status, 400);
  assert.equal((await bulk(ids.slice(0, 101))).status, 400);
  assert.equal((await f.ledger()).jsonBody.counts.needsDecision, 116);
  const list = t.mock.method(f.store, 'listWorkOrders');
  const first = await bulk(ids.slice(0, 100));
  assert.equal(list.mock.callCount(), 1);
  assert.equal(first.status, 200);
  assert.equal(first.jsonBody.resolvedCount, 100);
  assert.equal(first.jsonBody.remainingCount, 16);
  assert.ok(first.jsonBody.workOrders.every((row) => row.bucket === 'completed_digest' && !row.decisionAbandonEligible));
  const closed = await f.store.getWorkOrder('sm', 'order');
  assert.ok(closed.humanResolvedAt);
  assert.equal(closed.verificationStatus, 'escalated');
  assert.equal(closed.humanDecisions[0].action, 'resolve');
  assert.equal(closed.humanDecisions[0].scope, 'needs_decision');
  assert.equal(closed.humanDecisions[0].memberId, 'owner');
  assert.equal((await bulk(ids.slice(100))).jsonBody.code, 'IDEMPOTENCY_CONFLICT');
  const replay = await bulk(ids.slice(0, 100).reverse());
  assert.equal(replay.jsonBody.resolvedCount, 0);
  assert.equal(replay.jsonBody.alreadyResolvedCount, 100);
  assert.equal((await f.store.getWorkOrder('sm', 'order')).humanDecisionVersion, 1);
  assert.equal((await bulk(ids.slice(100), 'close_next_batch')).jsonBody.remainingCount, 0);
  assert.equal((await f.ledger()).jsonBody.counts.needsDecision, 0);
});

test('decision batch preflight and CAS protect approvals and live parents, nodes, and appends', async (t) => {
  const f = await fixture(t);
  for (const [id, patch, code] of [
    ['live', { status: 'running' }, 'WORK_ORDER_STILL_ACTIVE'],
    ['live_node', { nodes: { worker: { status: 'running' } } }, 'WORK_ORDER_STILL_ACTIVE'],
    ['live_append', { appends: [{ status: 'queued' }] }, 'WORK_ORDER_STILL_ACTIVE'],
    ['approval', { pendingHumanApproval: true }, 'APPROVAL_PENDING'],
    ['history', { verificationStatus: 'verified' }, 'DECISION_NOT_REQUIRED'],
  ]) {
    await f.create({ workOrderId: id, ...patch });
    const result = await handleSuperMasterWorkOrdersBulkResolve({
      headers: { cookie: cookie('owner') }, json: async () => ({
        scope: 'needs_decision', workOrderIds: ['order', id], idempotencyKey: `protect_${id}`,
      }),
    });
    assert.equal(result.jsonBody.code, code);
    assert.equal((await f.store.getWorkOrder('sm', id)).humanResolvedAt, undefined);
    assert.equal((await f.store.getWorkOrder('sm', 'order')).humanResolvedAt, undefined);
  }
  const mutate = f.store.mutateWorkOrder.bind(f.store);
  t.mock.method(f.store, 'mutateWorkOrder', async (...args) => {
    await mutate('sm', 'order', () => ({ patch: { appends: [{ status: 'running' }] } }));
    return mutate(...args);
  });
  const race = await handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') }, json: async () => ({
      scope: 'needs_decision', workOrderIds: ['order'], idempotencyKey: 'decision_race',
    }),
  });
  assert.equal(race.jsonBody.code, 'WORK_ORDER_STILL_ACTIVE');
  assert.equal(race.jsonBody.refreshRequired, true);
  assert.equal((await f.store.getWorkOrder('sm', 'order')).humanResolvedAt, undefined);
});

test('GET hides internal rows before totals and paging, keeps full folded details and exposes brief/reconciliation schema', async (t) => {
  const f = await fixture(t);
  for (const workOrderId of ['sm_verify_test', 'legacy_sm_verify_test']) await f.create({ workOrderId });
  await f.create({ workOrderId: 'internal_recovered', recoveredFromSession: true, title: '[验收] 自动恢复' });
  await f.create({ workOrderId: 'real_recovered', recoveredFromSession: true, title: '修复会话列表排序问题' });
  const text = '完整技术详情。'.repeat(100);
  await f.store.mutateWorkOrder('sm', 'order', () => ({ patch: {
    resultPreview: text, error: text, dispatchKey: 'key', continuationOf: { roomId: 'prior', workOrderId: 'prior' },
  } }));
  const response = await f.ledger('limit=1');
  assert.equal(response.jsonBody.counts.total, 1);
  assert.equal(response.jsonBody.total, 1);
  const all = (await f.ledger()).jsonBody.workOrders;
  const order = all.find((row) => row.workOrderId === 'order');
  assert.equal(order.summary, text);
  assert.equal(order.error, text);
  assert.equal(order.dispatchKey, 'key');
  assert.deepEqual(order.continuationOf, { roomId: 'prior', workOrderId: 'prior' });
  assert.equal(order.decisionBrief.decisionKind, 'circuit_breaker');
  assert.equal(order.staleEligible, false);
  assert.equal(all.find((row) => row.workOrderId === 'real_recovered'), undefined);
  const internal = await f.store.getWorkOrder('sm', 'sm_verify_test');
  assert.equal((await f.decide(f.payload('resolve', { expectedUpdatedAt: internal.updatedAt }), undefined, internal.workOrderId)).jsonBody.code, 'DECISION_NOT_REQUIRED');
});

test('only visible successors supersede, and obsolete decisions fail without mutating source execution', async (t) => {
  const f = await fixture(t);
  await f.store.mutateWorkOrder('sm', 'order', () => ({ patch: { createdAt: '2026-01-01T00:00:00Z' } }));
  await f.store.createSession({ sessionId: 'kid_successor', memberId: 'kid', hostId: 'worker', isSuperMaster: true });
  await f.store.createWorkOrder('kid_successor', {
    workOrderId: 'successor', status: 'running', createdAt: '2026-01-02T00:00:00Z', targetHostIds: ['worker'],
    continuationOf: { roomId: 'sm', workOrderId: 'order' },
  });
  const ownerOrder = (await f.ledger()).jsonBody.workOrders.find((row) => row.workOrderId === 'order');
  assert.equal(ownerOrder.bucket, 'completed_digest');
  assert.equal(ownerOrder.autoArchivedReason, 'superseded');
  assert.equal(ownerOrder.supersededByWorkOrderId, 'successor');
  const before = await f.store.getWorkOrder('sm', 'order');
  assert.equal((await f.decide(f.payload('resolve', { expectedUpdatedAt: before.updatedAt }))).jsonBody.code, 'DECISION_NOT_REQUIRED');
  assert.equal((await f.store.getWorkOrder('sm', 'order')).humanDecisionVersion, undefined);
  await f.store.createSession({ sessionId: 'member_source', memberId: 'kid', kind: 'room', participants: ['shared'] });
  await f.store.saveAgentNode({ agentId: 'shared', allowedMembers: ['kid'] });
  await f.store.createWorkOrder('member_source', { ...old, workOrderId: 'member_old', targetHostIds: ['shared'],
    escalationMeta: { blockerCategory: 'interactive_auth' } });
  await f.create({ workOrderId: 'hidden_successor', status: 'running', continuationOf: { roomId: 'member_source', workOrderId: 'member_old' } });
  const visible = (await f.ledger('', { cookie: cookie('kid') })).jsonBody;
  assert.equal(visible.counts.total, 1);
  assert.equal(visible.workOrders[0].bucket, 'needs_decision');
  assert.equal(visible.workOrders[0].supersededByWorkOrderId, '');
});

test('realtime transport preserves contextual supersession but never suppresses a new active execution', async (t) => {
  const f = await fixture(t);
  const { sendToGroup } = require('../src/lib/webPubSub');
  const source = { ...f.order, createdAt: '2026-01-01T00:00:00Z' };
  const [projected] = inbox.projectWorkOrderInbox([source, {
    ...source, workOrderId: 'continued', status: 'running', createdAt: '2026-01-02T00:00:00Z',
    continuationOf: { roomId: source.roomId, workOrderId: source.workOrderId },
  }]);
  await sendToGroup({ group: 'member:owner', message: { type: 'room.work_order', payload: { workOrder: projected } } });
  const delivered = f.events.at(-1).message.payload.workOrder;
  assert.equal(delivered.bucket, 'completed_digest');
  assert.equal(delivered.autoArchivedReason, 'superseded');
  assert.equal(delivered.supersededByWorkOrderId, 'continued');
  await sendToGroup({ group: 'member:owner', message: { type: 'room.work_order', payload: { workOrder: { ...projected, status: 'running' } } } });
  assert.equal(f.events.at(-1).message.payload.workOrder.bucket, 'in_flight');
  assert.equal(f.events.at(-1).message.payload.workOrder.supersededByWorkOrderId, '');
});

test('empty and already-resolved bulk requests reserve their keys before a later execution', async (t) => {
  const f = await fixture(t);
  const bulk = (body) => handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') }, json: async () => body,
  }, { error() {}, warn() {} });
  const empty = { scope: 'stale', idempotencyKey: 'empty_stale_request' };
  assert.equal((await bulk(empty)).jsonBody.resolvedCount, 0);
  await f.create({ ...old, workOrderId: 'later_stale', verificationStatus: '', verificationAttempts: 0 });
  const replay = await bulk(empty);
  assert.equal(replay.status, 200);
  assert.equal(replay.jsonBody.resolvedCount, 0);
  assert.equal(replay.jsonBody.remainingCount, 1);
  assert.equal((await f.store.getWorkOrder('sm', 'later_stale')).humanResolvedAt, undefined);
  assert.equal((await bulk({ ...empty, note: 'different request' })).jsonBody.code, 'IDEMPOTENCY_CONFLICT');
  await f.create({ workOrderId: 'already_closed', humanResolvedAt: new Date().toISOString() });
  const ids = { scope: 'ids', workOrderIds: ['already_closed'], idempotencyKey: 'already_resolved_request' };
  assert.equal((await bulk(ids)).jsonBody.alreadyResolvedCount, 1);
  await f.store.mutateWorkOrder('sm', 'already_closed', () => ({ patch: {
    humanResolvedAt: '', escalationMeta: { blockerCategory: 'interactive_auth' }, verificationRunId: 'new_execution',
  } }));
  const second = await bulk(ids);
  assert.equal(second.status, 200);
  assert.equal(second.jsonBody.alreadyResolvedCount, 1);
  assert.equal(second.jsonBody.resolvedCount, 0);
  assert.equal((await f.store.getWorkOrder('sm', 'already_closed')).humanResolvedAt, '');
});

test('shared human-decision broadcasts omit caller-scoped hidden successor evidence', async (t) => {
  const f = await fixture(t);
  await f.store.saveAgentNode({ agentId: 'shared', allowedMembers: ['kid'] });
  await f.store.createSession({ sessionId: 'shared_source', memberId: 'kid', kind: 'room', participants: ['shared'] });
  await f.store.createWorkOrder('shared_source', {
    ...old, roomId: 'shared_source', workOrderId: 'shared_failure', targetHostIds: ['shared'],
  });
  await f.create({ workOrderId: 'hidden_successor', status: 'running',
    continuationOf: { roomId: 'shared_source', workOrderId: 'shared_failure' } });
  const result = await handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') }, json: async () => ({ scope: 'stale', idempotencyKey: 'shared_archive_request' }),
  }, { error() {}, warn() {} });
  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.workOrders[0].supersededByWorkOrderId, 'hidden_successor',
    'Only the owner response may include the owner-visible successor');
  const sharedEvents = f.events.filter(({ message }) => message.payload?.workOrder?.workOrderId === 'shared_failure');
  assert.ok(sharedEvents.some(({ url }) => url.includes('member%3Akid')));
  for (const { message } of sharedEvents) {
    assert.equal(message.payload.workOrder.supersededByWorkOrderId, '');
    assert.equal(message.payload.workOrder.autoArchivedReason, 'stale');
    assert.equal(message.payload.workOrder.bucket, 'completed_digest');
  }
});

test('bulk request reservation is atomic across Azure instances, member-scoped and fails closed on storage errors', async () => {
  const entities = new Map();
  const table = {
    async createEntity(entity) {
      if (entities.has(entity.rowKey)) throw Object.assign(new Error('Conflict'), { statusCode: 409 });
      entities.set(entity.rowKey, structuredClone(entity));
    },
    async getEntity(_partition, key) {
      if (!entities.has(key)) throw Object.assign(new Error('Not found'), { statusCode: 404 });
      return structuredClone(entities.get(key));
    },
  };
  const stores = [0, 1].map(() => Object.assign(Object.create(AzureStorageStore.prototype), {
    sessionsTable: table, _ensureInit: async () => {},
  }));
  assert.equal(await stores[0].getBulkResolveRequest('owner', 'request_key'), null);
  const requests = [{ fingerprint: 'first', selection: [] }, { fingerprint: 'second', selection: [{ workOrderId: 'later' }] }];
  const results = await Promise.all(stores.map((store, i) => store.reserveBulkResolveRequest('owner', 'request_key', requests[i])));
  assert.deepEqual(results, [requests[0], requests[0]]);
  assert.deepEqual(await stores[1].getBulkResolveRequest('owner', 'request_key'), requests[0]);
  assert.deepEqual(await stores[1].reserveBulkResolveRequest('kid', 'request_key', requests[1]), requests[1]);
  table.createEntity = async () => { throw Object.assign(new Error('Storage unavailable'), { statusCode: 503 }); };
  await assert.rejects(() => stores[0].reserveBulkResolveRequest('owner', 'new_key', requests[0]), /Storage unavailable/);
  table.getEntity = async () => { throw Object.assign(new Error('Storage unavailable'), { statusCode: 503 }); };
  await assert.rejects(() => stores[0].getBulkResolveRequest('owner', 'request_key'), /Storage unavailable/);
});

test('GET, decisions and bulk require every execution target, including the targets array', async (t) => {
  const f = await fixture(t);
  await f.store.saveAgentNode({ agentId: 'shared', allowedMembers: ['kid'] });
  await f.store.createSession({ sessionId: 'sharedroom', memberId: 'kid', kind: 'room', participants: ['shared'] });
  const row = await f.store.createWorkOrder('sharedroom', {
    ...old, workOrderId: 'denied_array', targetHostIds: ['shared'], nodes: { shared: { hostId: 'shared' } },
    targets: [{ hostId: 'worker' }], escalationMeta: { blockerCategory: 'interactive_auth' },
  });
  const headers = { cookie: cookie('kid') };
  assert.equal((await f.ledger('', headers)).jsonBody.counts.total, 0);
  assert.equal((await f.decide(f.payload('ack', { roomId: 'sharedroom', expectedUpdatedAt: row.updatedAt }), headers, row.workOrderId)).status, 403);
  const bulk = await handleSuperMasterWorkOrdersBulkResolve({ headers, json: async () => ({ scope: 'ids', workOrderIds: ['denied_array'], idempotencyKey: 'bulk_denied' }) });
  assert.equal(bulk.status, 403);
  const decisionBulk = await handleSuperMasterWorkOrdersBulkResolve({
    headers, json: async () => ({ scope: 'needs_decision', workOrderIds: ['denied_array'], idempotencyKey: 'decision_denied' }),
  });
  assert.equal(decisionBulk.status, 403);
  assert.equal((await f.store.getWorkOrder('sharedroom', row.workOrderId)).humanResolvedAt, undefined);
});

test('stale bulk never closes live, pending approval, unproven-age or legitimate human blockers', async (t) => {
  const f = await fixture(t);
  for (const [workOrderId, patch] of [
    ['stale_safe', {}], ['active', { status: 'running' }], ['rework', { verificationReworkPending: true }],
    ['verify', { verificationStatus: 'verifying' }], ['approval', { pendingHumanApproval: true }],
    ['auth', { escalationMeta: { blockerCategory: 'interactive_auth' } }],
    ['unknown_age', { createdAt: 'invalid', completedAt: '' }], ['circuit', { verificationStatus: 'escalated', verificationAttempts: 2 }],
    ['unknown_meta', { escalationMeta: { blockerCategory: 'internal_refactor' } }],
  ]) await f.create({ ...old, workOrderId, verificationStatus: '', verificationAttempts: 0, ...patch });
  const result = await handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') }, json: async () => ({ scope: 'stale', idempotencyKey: 'bulk_stale' }),
  }, { error() {}, warn() {} });
  assert.equal(result.status, 200);
  assert.deepEqual(result.jsonBody.workOrders.map((row) => row.workOrderId), ['stale_safe']);
  const saved = await f.store.getWorkOrder('sm', 'stale_safe');
  assert.equal(saved.status, 'failed');
  assert.equal(saved.verificationStatus, '');
  assert.ok(saved.humanResolvedAt);
  for (const id of ['active', 'rework', 'verify', 'approval', 'auth', 'unknown_age', 'circuit', 'unknown_meta']) {
    assert.equal((await f.store.getWorkOrder('sm', id)).humanResolvedAt, undefined, id);
  }
});

test('bulk concurrent retries preserve the first audit and CAS rejects work that became active', async (t) => {
  const f = await fixture(t);
  await f.create({ ...old, workOrderId: 'bulk_concurrent', verificationStatus: '', verificationAttempts: 0 });
  const bulk = (idempotencyKey = 'bulk_concurrent') => handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') }, json: async () => ({ scope: 'ids', workOrderIds: ['bulk_concurrent'], note: '历史归档。', idempotencyKey }),
  }, { error() {}, warn() {} });
  const concurrent = await Promise.all([bulk(), bulk()]);
  assert.ok(concurrent.every((result) => result.status === 200), JSON.stringify(concurrent));
  assert.equal(concurrent.reduce((sum, result) => sum + result.jsonBody.resolvedCount, 0), 1);
  assert.equal(concurrent.reduce((sum, result) => sum + result.jsonBody.alreadyResolvedCount, 0), 1);
  const saved = await f.store.getWorkOrder('sm', 'bulk_concurrent');
  assert.equal(saved.humanDecisionVersion, 1);
  assert.equal(saved.humanDecisions.length, 1);
  await f.store.mutateWorkOrder('sm', 'bulk_concurrent', () => ({ patch: { humanResolvedAt: '' } }));
  const replay = await bulk();
  assert.equal(replay.status, 200);
  assert.equal(replay.jsonBody.alreadyResolvedCount, 1);
  assert.equal((await f.store.getWorkOrder('sm', 'bulk_concurrent')).humanResolvedAt, '');
  assert.equal((await f.store.getWorkOrder('sm', 'bulk_concurrent')).humanDecisions.length, 1);
  const mutate = f.store.mutateWorkOrder.bind(f.store);
  let intercepted = false;
  t.mock.method(f.store, 'mutateWorkOrder', async (...args) => {
    if (!intercepted) {
      intercepted = true;
      await mutate('sm', 'bulk_concurrent', () => ({ patch: { status: 'running' } }));
    }
    return mutate(...args);
  });
  const result = await bulk('bulk_new_execution');
  assert.equal(result.status, 409);
  assert.equal(result.jsonBody.refreshRequired, true);
  assert.equal((await f.store.getWorkOrder('sm', 'bulk_concurrent')).humanResolvedAt, '');
});

test('stale cleanup batches more than 100 records and replay never selects newly eligible work', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 101; i++) {
    await f.create({ ...old, workOrderId: `stale_batch_${i}`, verificationStatus: '', verificationAttempts: 0 });
  }
  const bulk = (idempotencyKey) => handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') }, json: async () => ({ scope: 'stale', idempotencyKey }),
  }, { error() {}, warn() {} });
  const first = await bulk('bulk_batch_first');
  assert.equal(first.status, 200);
  assert.equal(first.jsonBody.resolvedCount, 100);
  assert.equal(first.jsonBody.remainingCount, 1);
  const replay = await bulk('bulk_batch_first');
  assert.equal(replay.status, 200);
  assert.equal(replay.jsonBody.resolvedCount, 0);
  assert.equal(replay.jsonBody.alreadyResolvedCount, 100);
  assert.equal(replay.jsonBody.remainingCount, 1);
  const second = await bulk('bulk_batch_second');
  assert.equal(second.jsonBody.resolvedCount, 1);
  assert.equal(second.jsonBody.remainingCount, 0);
});

test('a partial explicit bulk request cannot replay as a successful complete batch', async (t) => {
  const f = await fixture(t);
  for (const workOrderId of ['partial_first', 'partial_second']) {
    await f.create({ ...old, workOrderId, verificationStatus: '', verificationAttempts: 0 });
  }
  const mutate = f.store.mutateWorkOrder.bind(f.store);
  let fail = true;
  t.mock.method(f.store, 'mutateWorkOrder', async (...args) => {
    if (args[1] === 'partial_second' && fail) {
      fail = false;
      throw new Error('Transient storage failure');
    }
    return mutate(...args);
  });

  const bulk = () => handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') }, json: async () => ({
      scope: 'ids', workOrderIds: ['partial_first', 'partial_second'], idempotencyKey: 'bulk_partial',
    }),
  }, { error() {}, warn() {} });
  assert.equal((await bulk()).status, 503);
  const replay = await bulk();
  assert.equal(replay.status, 409);
  assert.equal(replay.jsonBody.code, 'BULK_RESOLVE_INCOMPLETE');
  assert.equal(replay.jsonBody.remainingCount, 1);
  assert.equal((await f.store.getWorkOrder('sm', 'partial_second')).humanResolvedAt, undefined);
});

test('bulk cleanup sends bounded realtime notifications only after archive writes settle', async (t) => {
  const f = await fixture(t);
  const ids = Array.from({ length: 9 }, (_, index) => `deferred_${index}`);
  for (const workOrderId of ids) await f.create({ ...old, workOrderId, verificationStatus: '', verificationAttempts: 0 });
  const mutate = f.store.mutateWorkOrder.bind(f.store);
  const saved = new Set();
  t.mock.method(f.store, 'mutateWorkOrder', async (...args) => {
    const result = await mutate(...args);
    if (result.result?.resolved) saved.add(args[1]);
    return result;
  });
  let peak = 0, active = 0, early = false, missingDeadline = false;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    early ||= saved.size !== ids.length;
    missingDeadline ||= !options.signal;
    peak = Math.max(peak, ++active);
    await new Promise(setImmediate);
    active--;
    return { ok: true, status: 202 };
  });
  const result = await handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') }, json: async () => ({ scope: 'ids', workOrderIds: ids, idempotencyKey: 'bulk_deferred' }),
  }, { error() {}, warn() {} });
  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.resolvedCount, ids.length);
  assert.equal(result.jsonBody.syncPending, false);
  assert.equal(early, false);
  assert.equal(missingDeadline, false);
  assert.ok(peak > 1 && peak <= 8, `peak concurrent notifications: ${peak}`);
});

test('notification preparation cannot hold a committed cleanup response past its deadline', async (t) => {
  const f = await fixture(t);
  const workOrderId = 'deferred_timeout';
  await f.create({ ...old, workOrderId, verificationStatus: '', verificationAttempts: 0 });
  const get = f.store.getWorkOrder.bind(f.store);
  let finishRead, startRead;
  const started = new Promise((resolve) => { startRead = resolve; });
  t.mock.method(f.store, 'getWorkOrder', async (...args) => {
    const order = await get(...args);
    if (args[1] !== workOrderId || !order?.humanResolvedAt) return order;
    return new Promise((resolve) => { finishRead = () => resolve(order); startRead(); });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') }, json: async () => ({ scope: 'ids', workOrderIds: [workOrderId], idempotencyKey: 'bulk_timeout' }),
  }, { error() {}, warn() {} });
  await started;
  t.mock.timers.tick(5000);
  const result = await Promise.race([pending, new Promise((resolve) => setImmediate(resolve))]);
  finishRead();
  await pending;
  await new Promise(setImmediate);
  assert.equal(result?.status, 200);
  assert.equal(result.jsonBody.resolvedCount, 1);
  assert.equal(result.jsonBody.syncPending, true);
  assert.equal(f.events.length, 0, 'reads that finish after the deadline must not send');
});

test('bulk cleanup avoids O(N) full ledger rescans and deduplicates node/session lookups', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 25; i++) {
    await f.create({ ...old, workOrderId: `perf_stale_${i}`, verificationStatus: '', verificationAttempts: 0 });
  }
  await f.create({
    workOrderId: 'perf_successor',
    status: 'completed',
    verificationStatus: 'verified',
    createdAt: '2026-12-11T00:00:00Z',
    continuationOf: { roomId: 'sm', workOrderId: 'perf_stale_0' },
  });

  const listSessions = t.mock.method(f.store, 'listSessionsForMember');
  const listWorkOrders = t.mock.method(f.store, 'listWorkOrders');
  const listAgentNodes = t.mock.method(f.store, 'listAgentNodes');
  const origGetSession = f.store.getSession.bind(f.store);
  let writePhaseGetSessionCalls = 0;
  let inWritePhase = true;
  t.mock.method(f.store, 'getSession', async (...args) => {
    if (inWritePhase) writePhaseGetSessionCalls += 1;
    return origGetSession(...args);
  });
  const origMutate = f.store.mutateWorkOrder.bind(f.store);
  let mutatedCount = 0;
  t.mock.method(f.store, 'mutateWorkOrder', async (...args) => {
    const res = await origMutate(...args);
    mutatedCount += 1;
    if (mutatedCount === 25) inWritePhase = false;
    return res;
  });

  const result = await handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') },
    json: async () => ({ scope: 'stale', idempotencyKey: 'bulk_perf_stale_25' }),
  }, { error() {}, warn() {} });

  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.resolvedCount, 25);
  assert.equal(result.jsonBody.syncPending, false);
  const supersededRow = result.jsonBody.workOrders.find((row) => row.workOrderId === 'perf_stale_0');
  assert.equal(supersededRow?.supersededByWorkOrderId, 'perf_successor');
  assert.equal(listSessions.mock.callCount(), 1, 'should scan member sessions once per bulk request');
  assert.equal(listWorkOrders.mock.callCount(), 1, 'should scan owner work orders once per bulk request');
  assert.equal(listAgentNodes.mock.callCount(), 2, 'should load agent nodes once for writes and once for notifications');
  assert.equal(writePhaseGetSessionCalls, 0, 'should reuse cached owner sessions during the write phase');
});

test('bulk cleanup notification node lookup failure degrades to syncPending without failing committed writes', async (t) => {
  const f = await fixture(t);
  await f.create({ ...old, workOrderId: 'notify_node_fail', verificationStatus: '', verificationAttempts: 0 });
  const origListAgentNodes = f.store.listAgentNodes.bind(f.store);
  let calls = 0;
  t.mock.method(f.store, 'listAgentNodes', async (...args) => {
    calls += 1;
    if (calls >= 2) throw new Error('Transient node table outage');
    return origListAgentNodes(...args);
  });

  const result = await handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') },
    json: async () => ({ scope: 'stale', idempotencyKey: 'bulk_notify_node_fail' }),
  }, { error() {}, warn() {} });

  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.resolvedCount, 1);
  assert.equal(result.jsonBody.syncPending, true);
  assert.ok((await f.store.getWorkOrder('sm', 'notify_node_fail')).humanResolvedAt);
});

test('supersession ignores internal reassignment/retry bracket prefixes in titles (#1349)', () => {
  const reassigned = {
    ...old,
    workOrderId: 'wo_reassigned_old',
    title: '[自治改派] [超时续跑] feat(stackchan): add dual-mic DOA telemetry and gaze arbitration',
    projectRepo: 'cloga/web-agent-hub',
    dispatchKey: '',
    status: 'failed',
    createdAt: '2026-12-10T01:00:00Z',
  };
  const mergedClean = {
    ...old,
    workOrderId: 'wo_clean_merged',
    title: 'feat(stackchan): add dual-mic DOA telemetry and gaze arbitration',
    projectRepo: 'cloga/web-agent-hub',
    dispatchKey: '',
    status: 'completed',
    verificationStatus: 'verified',
    createdAt: '2026-12-10T03:00:00Z',
  };
  const [projectedOld] = inbox.projectWorkOrderInbox([reassigned, mergedClean], NOW);
  assert.equal(projectedOld.autoArchivedReason, 'superseded');
  assert.equal(projectedOld.supersededByWorkOrderId, 'wo_clean_merged');
});

const cookie = (id) => buildSessionCookie(signSessionToken(id), { secure: false }).split(';')[0];

async function fixture(t, adapterType = 'copilot-cli') {
  const env = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'decision-inbox-test-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  delete process.env.HUB_MEMBERS_JSON;
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => { process.env = env; resetStoreForTest(null); });
  const events = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    events.push({ url, message: JSON.parse(options.body) });
    return { ok: true, status: 202 };
  });
  const tokenHash = `sha256:${require('node:crypto').createHash('sha256').update('worker-token').digest('hex')}`;
  await store.saveAgentNode({ agentId: 'worker', adapterType, allowedMembers: ['owner'], tokenHash });
  await store.upsertHost({ hostId: 'worker', adapterType });
  await store.createSession({ sessionId: 'sm', hostId: 'worker', memberId: 'owner', isSuperMaster: true });
  await store.createSession({ sessionId: 'exec', hostId: 'worker', memberId: 'owner' });
  const create = (patch = {}) => store.createWorkOrder('sm', {
    workOrderId: 'order', roomId: 'sm', status: 'completed', verificationStatus: 'escalated', verificationAttempts: 2,
    ...(patch.verificationStatus === undefined || patch.verificationStatus === 'escalated'
      ? { escalationTier: 'needs_human_decision' } : {}),
    dispatchedBySuperMasterSessionId: 'sm', ownerKind: 'super_master', title: 'Review delivery',
    headSha: 'a'.repeat(40), verificationRunId: 'run_1', targetHostIds: ['worker'],
    verificationEvidence: 'Commit aaaaaaa needs internal redesign; preserve data and contracts.',
    configSnapshot: { projectRepo: { repo: 'example-owner/web-agent-hub' }, executionMode: 'autopilot' },
    nodes: { worker: { hostId: 'worker', status: 'completed', execSessionId: 'exec' } },
    ...patch,
  });
  const order = await create();
  const payload = (action, patch = {}) => ({
    roomId: 'sm', action, note: 'Reviewed the evidence.', expectedUpdatedAt: order.updatedAt,
    expectedDecisionVersion: 0, idempotencyKey: `decision_${action}`, ...patch,
  });
  const decide = (body, headers = { cookie: cookie('owner') }, workOrderId = 'order', context = { error() {}, warn() {} }) => handleSuperMasterWorkOrderDecision({
    headers, params: { workOrderId }, json: async () => body,
  }, context);
  const ledger = (query = '', headers = { cookie: cookie('owner') }) => handleSuperMasterWorkOrders({
    headers, url: `http://localhost/api/super-master/work-orders?${query}`,
  });
  return { store, events, order, create, payload, decide, ledger };
}

test('bucket classifier handles human resolution, live verification and active versus stale rework', () => {
  for (const [order, expected] of [
    [{ status: 'blocked' }, 'completed_digest'], [{ status: 'failed' }, 'completed_digest'],
    [{ status: 'completed', verificationStatus: 'escalated', verificationAttempts: 2 }, 'completed_digest'],
    [{ status: 'completed', pendingHumanApproval: true }, 'needs_decision'],
    [{ status: 'failed', humanAckAt: 'now', escalationMeta: { blockerCategory: 'interactive_auth' } }, 'needs_decision'],
    [{ status: 'failed', verificationReworkPending: true }, 'in_flight'],
    [{ status: 'failed', verificationStatus: 'verifying' }, 'in_flight'],
    [{ status: 'blocked', verificationStatus: 'reworking' }, 'completed_digest'],
    [{ status: 'failed', verificationStatus: 'pending_delivery' }, 'completed_digest'],
    [{ status: 'running', verificationStatus: 'pending_delivery' }, 'in_flight'],
    [{ status: 'completed', verificationStatus: 'reworking', appends: [{ status: 'queued' }] }, 'in_flight'],
    [{ status: 'blocked', humanResolvedAt: 'now', verificationStatus: 'escalated' }, 'completed_digest'],
    [{ status: 'running', humanResolvedAt: 'old' }, 'in_flight'],
    [{ status: 'failed', supersededBy: 'continued', pendingHumanApproval: true }, 'completed_digest'],
    [{ status: 'running', supersededBy: 'continued' }, 'in_flight'],
    [{ status: 'completed', verificationStatus: 'verified' }, 'completed_digest'],
    [{ status: 'completed', verificationStatus: 'verified', pendingHumanApproval: true }, 'needs_decision'],
    [{ status: 'completed' }, 'completed_digest'], [{ status: 'stopped' }, 'completed_digest'],
    ...['running', 'queued', 'preparing', 'retrying'].map((status) => [{ status }, 'in_flight']),
    ...['pending_verification', 'preparing', 'verifying'].map((verificationStatus) => [{ status: 'completed', verificationStatus }, 'in_flight']),
  ]) assert.equal(classifyWorkOrder(order), expected, JSON.stringify(order));
  assert.deepEqual(countWorkOrderBuckets([
    { status: 'failed', escalationMeta: { blockerCategory: 'interactive_auth' } },
    { status: 'blocked', humanAckAt: 'now', pendingHumanApproval: true }, { status: 'running' },
    { status: 'completed', verificationStatus: 'verified' },
  ]), { needsDecision: 2, inFlight: 1, completedDigest: 1, total: 4 });
});

test('ledger buckets and counts are ACL-scoped and use the shared active status before pagination', async (t) => {
  const f = await fixture(t);
  await f.create({ workOrderId: 'live', status: 'running', verificationStatus: 'pending_delivery' });
  await f.create({ workOrderId: 'done', verificationStatus: 'verified' });
  await f.create({ workOrderId: 'resolved', status: 'blocked', humanResolvedAt: 'now' });
  await f.create({ workOrderId: 'triage', status: 'failed', verificationStatus: 'needs_lead_triage',
    triageState: 'needs_lead_triage', triageReason: '验收节点暂不可用' });
  await f.store.createSession({ sessionId: 'kid', memberId: 'kid', hostId: 'worker', isSuperMaster: true });
  await f.store.createWorkOrder('kid', { workOrderId: 'hidden', status: 'failed' });
  for (const [bucket, expected] of [['needs_decision', 1], ['in_flight', 2], ['completed_digest', 3], ['all', 6]]) {
    const result = await f.ledger(`bucket=${bucket}&limit=1`);
    assert.equal(result.status, 200);
    assert.equal(result.jsonBody.total, expected);
    assert.deepEqual(result.jsonBody.counts, { needsDecision: 1, inFlight: 2, completedDigest: 3, total: 6 });
    assert.equal(result.jsonBody.workOrders.length, 1);
    if (bucket !== 'all') assert.equal(result.jsonBody.workOrders[0].bucket, bucket);
  }
  const filtered = await f.ledger('bucket=needs_decision&status=active');
  assert.equal(filtered.jsonBody.total, 1);
  assert.equal(filtered.jsonBody.counts.total, 6);
  assert.equal((await f.ledger('bucket=unknown')).status, 400);
  const kid = await f.ledger('', { cookie: cookie('kid') });
  assert.equal(kid.jsonBody.counts.total, 0, 'Denied execution session cannot contribute counts');
  const summary = (await f.ledger()).jsonBody.workOrders.find((order) => order.workOrderId === 'order');
  assert.equal(summary.verificationEvidence, f.order.verificationEvidence);
  assert.equal(summary.headSha, f.order.headSha);
  const triage = (await f.ledger('bucket=in_flight')).jsonBody.workOrders.find((row) => row.workOrderId === 'triage');
  assert.equal(triage.triageState, 'needs_lead_triage');
  assert.equal(triage.triageReason, '验收节点暂不可用');
  assert.equal(triage.decisionBrief, undefined);
});

test('ledger hasMore matches the returned page across filtered boundaries', async (t) => {
  const f = await fixture(t);
  await f.create({ workOrderId: 'done', verificationStatus: 'verified' });
  await f.create({ workOrderId: 'resolved', status: 'blocked', humanResolvedAt: 'now' });
  for (const [bucket, offset, limit, total, size, more] of [
    ['completed_digest', 0, 1, 2, 1, true],
    ['completed_digest', 1, 1, 2, 1, false],
    ['completed_digest', 1, 100, 2, 1, false],
    ['completed_digest', 2, 100, 2, 0, false],
    ['completed_digest', 3, 100, 2, 0, false],
  ]) {
    const result = await f.ledger(`bucket=${bucket}&status=terminal&offset=${offset}&limit=${limit}`);
    assert.equal(result.status, 200);
    const { workOrders, ...page } = result.jsonBody;
    assert.deepEqual([page.offset, page.limit, page.total, workOrders.length, page.hasMore], [offset, limit, total, size, more]);
    assert.equal(page.hasMore, page.offset + workOrders.length < page.total);
  }
  for (const limit of [0, 101]) assert.equal((await f.ledger(`limit=${limit}`)).status, 400);
});

test('ledger snapshot key is stable across pages but changes with same-total membership changes', async (t) => {
  const f = await fixture(t);
  await f.create({ workOrderId: 'done', verificationStatus: 'verified' });
  await f.create({ workOrderId: 'resolved', status: 'blocked', humanResolvedAt: 'now' });
  const read = async (offset) => (await f.ledger(`bucket=completed_digest&limit=1&offset=${offset}`)).jsonBody;
  const first = await read(0), second = await read(1);
  assert.equal(first.total, 2);
  assert.match(first.snapshotKey, /^[a-f0-9]{64}$/);
  assert.equal(first.snapshotKey, second.snapshotKey);
  await f.store.mutateWorkOrder('sm', 'done', () => ({ patch: { status: 'running', verificationStatus: 'pending_delivery' } }));
  await f.create({ workOrderId: 'replacement', verificationStatus: 'verified' });
  const changed = await read(0);
  assert.equal(changed.total, first.total);
  assert.notEqual(changed.snapshotKey, first.snapshotKey);
});

test('decisions enforce Member/Owner session and target-node ACL; host credentials are not human authority', async (t) => {
  const f = await fixture(t);
  for (const headers of [{}, { authorization: 'Bearer host-secret', 'x-hub-host-id': 'worker' }]) {
    assert.equal((await f.decide(f.payload('ack'), headers)).status, 401);
  }
  assert.equal((await f.decide(f.payload('ack'), { cookie: cookie('kid') })).status, 403);
  await f.store.createSession({ sessionId: 'kidroom', memberId: 'kid', kind: 'room', participants: ['shared', 'worker'] });
  await f.store.saveAgentNode({ agentId: 'shared', allowedMembers: ['kid'] });
  const work = await f.store.createWorkOrder('kidroom', { workOrderId: 'private_target', status: 'failed', targetHostIds: ['worker'], escalationMeta: { blockerCategory: 'interactive_auth' } });
  assert.equal((await f.decide(f.payload('ack', { roomId: 'kidroom', expectedUpdatedAt: work.updatedAt }),
    { cookie: cookie('kid') }, 'private_target')).status, 403);
  await f.store.saveAgentNode({ agentId: 'worker', allowedMembers: ['kid'] });
  assert.equal((await f.decide(f.payload('ack', { roomId: 'kidroom', expectedUpdatedAt: work.updatedAt }),
    { cookie: cookie('kid') }, 'private_target')).status, 200);
  assert.equal((await f.decide(f.payload('ack', { roomId: 'missing' }))).status, 403);
  assert.equal((await f.decide(f.payload('ack'), undefined, 'missing')).status, 404);
});

test('decisions strictly reject malformed actions, notes, identifiers and stale review snapshots', async (t) => {
  const f = await fixture(t);
  for (const patch of [
    { action: 'delete' }, { roomId: '../sm' }, { idempotencyKey: 'short' }, { expectedUpdatedAt: 'bad' },
    { expectedDecisionVersion: -1 }, { note: {} }, { note: 'x'.repeat(2001) }, { approvedHeadSha: 'invalid' },
    { action: 'reject_rework', note: ' ' }, { approvedHeadSha: 'a'.repeat(40) },
  ]) assert.equal((await f.decide(f.payload('ack', patch))).status, 400, JSON.stringify(patch));
  assert.equal((await f.decide(null)).status, 400);
  assert.equal((await f.decide([])).status, 400);
  assert.equal((await f.decide(f.payload('ack', { expectedUpdatedAt: '2000-01-01T00:00:00Z' }))).jsonBody.code, 'STALE_HUMAN_DECISION');
  assert.equal((await f.decide(f.payload('ack'), undefined, 'order!')).status, 400);
});

for (const action of ['ack', 'resolve', 'approve']) {
  test(`${action} is atomic, audited, idempotent and broadcast to session plus authorized member windows`, async (t) => {
    const f = await fixture(t);
    if (action === 'approve') {
      await f.store.mutateWorkOrder('sm', 'order', () => ({ patch: { pendingHumanApproval: true } }));
      f.order = await f.store.getWorkOrder('sm', 'order');
    }
    const before = await f.store.getWorkOrder('sm', 'order');
    const body = f.payload(action, { expectedUpdatedAt: before.updatedAt, ...(action === 'approve' ? { approvedHeadSha: before.headSha } : {}) });
    const results = await Promise.all([f.decide(body), f.decide(body)]);
    for (const result of results) assert.equal(result.status, 200, JSON.stringify(result.jsonBody));
    const saved = await f.store.getWorkOrder('sm', 'order');
    assert.equal(saved.humanDecisions.length, 1);
    assert.equal(saved.humanDecisionVersion, 1);
    assert.equal(saved.humanDecisions[0].memberId, 'owner');
    assert.equal(saved.humanDecisions[0].headSha, before.headSha);
    assert.equal(saved.verificationStatus, 'escalated', 'Human decision never forges an independent verification');
    if (action === 'ack') { assert.ok(saved.humanAckAt); assert.equal(classifyWorkOrder(saved), 'needs_decision'); }
    if (action === 'resolve') { assert.ok(saved.humanResolvedAt); assert.equal(classifyWorkOrder(saved), 'completed_digest'); }
    if (action === 'approve') { assert.ok(saved.humanApprovedAt); assert.equal(saved.pendingHumanApproval, false); assert.equal(saved.approvedHeadSha, before.headSha); }
    assert.ok(f.events.some(({ url }) => url.includes('session%3Asm')));
    assert.ok(f.events.some(({ url }) => url.includes('member%3Aowner')));
    assert.ok(!f.events.some(({ url }) => url.includes('member%3Akid')));
    for (const { message } of f.events) {
      assert.equal(message.type, 'room.work_order');
      assert.equal(message.payload.workOrder.bucket, classifyWorkOrder(message.payload.workOrder));
    }
    const replay = await f.decide(body);
    assert.equal(replay.jsonBody.deduplicated, true);
    assert.equal((await f.decide({ ...body, note: 'different' })).jsonBody.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal((await f.decide({ ...body, idempotencyKey: 'new_decision_key' })).jsonBody.code, 'STALE_HUMAN_DECISION');
  });
}

test('approval compares current HEAD atomically and invalid or active states cannot be archived or reworked', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.decide(f.payload('approve'))).jsonBody.code, 'APPROVAL_NOT_PENDING');
  const { workOrder } = await f.store.mutateWorkOrder('sm', 'order', () => ({ patch: { pendingHumanApproval: true } }));
  assert.equal((await f.decide(f.payload('approve', { expectedUpdatedAt: workOrder.updatedAt, approvedHeadSha: 'b'.repeat(40) }))).jsonBody.code, 'APPROVAL_HEAD_MISMATCH');
  const changed = await f.store.mutateWorkOrder('sm', 'order', () => ({ patch: { status: 'running' } }));
  for (const action of ['resolve', 'approve', 'reject_rework']) {
    assert.equal((await f.decide(f.payload(action, { expectedUpdatedAt: changed.workOrder.updatedAt }))).jsonBody.code, 'WORK_ORDER_STILL_ACTIVE');
  }
  await f.store.mutateWorkOrder('sm', 'order', () => ({ patch: { status: 'completed', pendingHumanApproval: false, verificationStatus: 'verified' } }));
  const saved = await f.store.getWorkOrder('sm', 'order');
  assert.equal((await f.decide(f.payload('resolve', { expectedUpdatedAt: saved.updatedAt }))).jsonBody.code, 'DECISION_NOT_REQUIRED');
});

for (const adapterType of ['copilot-cli', 'dsh']) {
  test(`human rework uses safe durable append once and preserves evidence on ${adapterType}`, async (t) => {
    const f = await fixture(t, adapterType);
    const body = f.payload('reject_rework', { note: 'Refactor the storage internally without changing the external contract.' });
    const results = await Promise.all([f.decide(body), f.decide(body)]);
    for (const result of results) assert.equal(result.status, 200, JSON.stringify(result.jsonBody));
    const saved = await f.store.getWorkOrder('sm', 'order');
    assert.equal(saved.appends.length, 1);
    assert.equal(saved.appends[0].content, body.note);
    assert.equal(saved.appends[0].dispatchStatus, 'queued');
    assert.equal(saved.humanDecisions.length, 1);
    assert.equal(saved.humanDecisions[0].status, 'applied');
    assert.equal(saved.verificationStatus, 'pending_delivery');
    assert.equal(saved.verificationEvidence, f.order.verificationEvidence);
    assert.equal(classifyWorkOrder(saved), 'in_flight');
    const turns = await f.store.listPendingTurns('worker');
    assert.equal(turns.length, 1);
    assert.equal(turns[0].turnId, saved.appends[0].turnId);
    assert.equal(turns[0].envelope.payload.executionMode, 'autopilot');
    assert.ok(!f.events.some(({ message }) => message.type === 'turn.start'));
    assert.equal((await f.decide(body)).jsonBody.deduplicated, true);
    assert.equal((await f.store.getWorkOrder('sm', 'order')).appends.length, 1);
  });

  test(`archived Super Master rework queues on the original execution session on ${adapterType}`, async (t) => {
    const f = await fixture(t, adapterType);
    await f.store.updateSession('sm', { archivedAt: new Date().toISOString(), rolloverTargetId: 'sm_current' });
    await f.store.createSession({ sessionId: 'sm_current', hostId: 'worker', memberId: 'owner', isSuperMaster: true });

    const body = f.payload('reject_rework');
    const result = await f.decide(body);
    assert.equal(result.status, 200, JSON.stringify(result.jsonBody));
    assert.equal(result.jsonBody.decision.status, 'applied');
    assert.equal(result.jsonBody.workOrder.bucket, 'in_flight');
    assert.deepEqual(result.jsonBody.workOrder.appends.map(({ content }) => content), [body.note]);
    const turns = await f.store.listPendingTurns('worker');
    assert.deepEqual(turns.map(({ sessionId, turnId }) => [sessionId, turnId]),
      [['exec', result.jsonBody.workOrder.appends[0].turnId]]);
  });
}

test('archived owners do not bypass rework authorization or the execution-session archive', async (t) => {
  for (const scenario of ['regular room', 'no own active phase', 'other member owns archive',
    'linked archive', 'archived execution', 'denied member', 'legacy execution without continuation access']) {
    await t.test(scenario, async (t) => {
      const f = await fixture(t);
      const archivedAt = new Date().toISOString();
      await f.store.updateSession('sm', {
        archivedAt,
        ...(scenario === 'regular room' ? { isSuperMaster: false, kind: 'room', participants: ['worker'] } : {}),
        ...(scenario === 'other member owns archive' ? { memberId: 'kid' } : {}),
        ...(scenario === 'linked archive' ? { workOrderRoomId: 'another_room' } : {}),
      });
      await f.store.createSession({ sessionId: 'sm_current', hostId: 'worker', isSuperMaster: true,
        memberId: scenario === 'no own active phase' ? 'kid' : 'owner' });
      if (scenario === 'no own active phase') {
        await f.store.createSession({ sessionId: 'sm_other_archive', hostId: 'worker', isSuperMaster: true, memberId: 'owner' });
        await f.store.updateSession('sm_other_archive', { archivedAt });
      }
      if (scenario === 'archived execution') await f.store.updateSession('exec', { archivedAt });
      if (scenario === 'legacy execution without continuation access') {
        await f.store.mutateWorkOrder('sm', 'order', (latest) => ({
          patch: {
            continuationOf: { roomId: 'absent_room', workOrderId: 'absent_order' },
            configSnapshot: { ...latest.configSnapshot, nodes: { worker: {} } },
          },
        }));
      }

      const { updatedAt } = await f.store.getWorkOrder('sm', 'order');
      const result = await f.decide(f.payload('reject_rework', { expectedUpdatedAt: updatedAt }),
        scenario === 'denied member' ? { cookie: cookie('kid') } : undefined);
      assert.equal(result.status, 403, JSON.stringify(result.jsonBody));
      assert.equal(result.jsonBody.code, 'FORBIDDEN');
      if (scenario !== 'denied member') assert.equal(result.jsonBody.continuation.required, true);
      assert.equal((await f.store.getWorkOrder('sm', 'order')).appends?.length || 0, 0);
      assert.equal((await f.store.listPendingTurns('worker')).length, 0);
    });
  }
});

test('nonappendable rework returns a durable structured continuation and remains in Needs Decision', async (t) => {
  const f = await fixture(t);
  await f.store.mutateWorkOrder('sm', 'order', (latest) => ({
    patch: { nodes: { worker: { ...latest.nodes.worker, status: 'failed' } } },
  }));
  const saved = await f.store.getWorkOrder('sm', 'order');
  const body = f.payload('reject_rework', { expectedUpdatedAt: saved.updatedAt });
  const result = await f.decide(body);
  assert.equal(result.status, 409);
  assert.equal(result.jsonBody.code, 'WORK_ORDER_NOT_APPENDABLE');
  assert.equal(result.jsonBody.continuation.required, true);
  assert.equal(result.jsonBody.continuation.nextAction, 'create_continuation');
  assert.equal(result.jsonBody.continuation.note, body.note);
  assert.equal(classifyWorkOrder(result.jsonBody.workOrder), 'needs_decision');
  assert.equal((await f.decide(body)).jsonBody.deduplicated, true);
  assert.equal((await f.store.listPendingTurns('worker')).length, 0);
});

test('human feedback cannot bypass the frozen risk/approval gate', async (t) => {
  const f = await fixture(t);
  const result = await f.decide(f.payload('reject_rework', { note: 'Please run git reset --hard and force push now.' }));
  assert.ok(result.status >= 400, JSON.stringify(result.jsonBody));
  assert.equal(result.jsonBody.continuation.required, true);
  assert.equal((await f.store.listPendingTurns('worker')).length, 0);
});

test('a transient durable enqueue failure recovers the same pending decision and append', async (t) => {
  const f = await fixture(t);
  const enqueue = f.store.enqueuePendingTurn.bind(f.store);
  let fail = true;
  t.mock.method(f.store, 'enqueuePendingTurn', async (...args) => {
    if (fail) { fail = false; throw new Error('Storage interruption'); }
    return enqueue(...args);
  });
  const body = f.payload('reject_rework');
  const interrupted = await f.decide(body);
  assert.equal(interrupted.status, 503);
  assert.equal(interrupted.jsonBody.retryWithSameKey, true);
  const pending = await f.store.getWorkOrder('sm', 'order');
  assert.equal(pending.humanDecisions[0].status, 'pending');
  const refreshed = (await f.ledger()).jsonBody.workOrders.find((order) => order.workOrderId === 'order');
  assert.equal(refreshed.bucket, 'in_flight');
  const { requestedByMemberId, ...recoveredPayload } = refreshed.pendingHumanDecision;
  assert.equal(requestedByMemberId, 'owner');
  assert.deepEqual(recoveredPayload, body, 'A new browser can recover the exact original payload from the ledger');
  const retry = await f.decide(recoveredPayload);
  assert.equal(retry.status, 200, JSON.stringify(retry.jsonBody));
  assert.equal(retry.jsonBody.workOrder.appends.length, 1);
  assert.equal(retry.jsonBody.decision.status, 'applied');
  assert.equal((await f.store.listPendingTurns('worker')).length, 1);
  assert.equal((await f.ledger()).jsonBody.workOrders[0].pendingHumanDecision, null);
});

test('ordinary room append clears previous human resolution but a generic failure does not reopen it', async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ sessionId: 'room', memberId: 'owner', kind: 'room', participants: ['worker'] });
  await f.store.updateSession('exec', { workOrderId: 'room_order', workOrderRoomId: 'room' });
  const order = await f.store.createWorkOrder('room', {
    workOrderId: 'room_order', status: 'blocked', targetHostIds: ['worker'],
    nodes: f.order.nodes, configSnapshot: f.order.configSnapshot, verificationStatus: 'escalated', verificationAttempts: 2,
    ownerKind: 'super_master', escalationTier: 'needs_human_decision',
  });
  const resolved = await f.decide(f.payload('resolve', { roomId: 'room', expectedUpdatedAt: order.updatedAt }), undefined, 'room_order');
  assert.equal(resolved.status, 200);
  const appended = await handleAppendWorkOrder({
    headers: { cookie: cookie('owner') }, params: { sessionId: 'room', workOrderId: 'room_order' },
    json: async () => ({ content: 'Continue the implementation.', idempotencyKey: 'room_append' }),
  });
  assert.equal(appended.status, 200);
  assert.equal(appended.jsonBody.workOrder.humanResolvedAt, '');
  assert.equal(appended.jsonBody.workOrder.humanDecisions.length, 1, 'Keep the earlier human audit');
  const failed = await handleAppendMessage({
    headers: { authorization: 'Bearer worker-token', 'x-hub-host-id': 'worker' },
    params: { sessionId: 'exec' },
    json: async () => ({ role: 'system', status: 'failed', turnId: appended.jsonBody.append.turnId, content: 'Execution failed after retry.' }),
  });
  assert.equal(failed.status, 201, JSON.stringify(failed.jsonBody));
  const saved = await f.store.getWorkOrder('room', 'room_order');
  assert.equal(saved.status, 'failed');
  assert.equal(classifyWorkOrder(saved), 'completed_digest');
});

test('ordinary room retry clears human decision fields even if the retry immediately fails offline', async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ sessionId: 'room', memberId: 'owner', kind: 'room', participants: ['worker'] });
  const order = await f.store.createWorkOrder('room', {
    workOrderId: 'room_order', status: 'failed', targetHostIds: ['worker'],
    escalationMeta: { blockerCategory: 'host_offline_unreachable' },
    nodes: { worker: { ...f.order.nodes.worker, status: 'failed' } }, configSnapshot: f.order.configSnapshot,
  });
  const resolved = await f.decide(f.payload('resolve', { roomId: 'room', expectedUpdatedAt: order.updatedAt }), undefined, 'room_order');
  assert.equal(resolved.status, 200);
  await f.store.upsertHost({ hostId: 'worker', lastSeenAt: '2000-01-01T00:00:00Z' });
  const retried = await handleRetryWorkOrder({
    headers: { cookie: cookie('owner') }, params: { sessionId: 'room', workOrderId: 'room_order' }, json: async () => ({}),
  });
  assert.equal(retried.status, 202);
  const saved = await f.store.getWorkOrder('room', 'room_order');
  assert.equal(saved.humanResolvedAt, '');
  assert.equal(saved.humanDecisions.length, 1);
  assert.equal(classifyWorkOrder(saved), 'completed_digest');
});

for (const action of ['retry', 'append']) {
  test(`explicit human ${action} resumes a stopped order and accepts only the new turn completion`, async (t) => {
    const f = await fixture(t);
    await f.store.createSession({ sessionId: 'room', memberId: 'owner', kind: 'room', participants: ['worker'] });
    await f.store.updateSession('exec', { workOrderId: 'room_order', workOrderRoomId: 'room' });
    await f.store.createWorkOrder('room', {
      workOrderId: 'room_order', status: action === 'retry' ? 'failed' : 'completed',
      targetHostIds: ['worker'], stoppedAt: new Date().toISOString(),
      nodes: { worker: { hostId: 'worker', status: action === 'retry' ? 'failed' : 'completed',
        execSessionId: 'exec', turnId: 'old_turn' } },
      configSnapshot: { executionMode: 'autopilot' }, verificationStatus: 'stopped',
    });
    const result = await (action === 'retry' ? handleRetryWorkOrder : handleAppendWorkOrder)({
      headers: { cookie: cookie('owner') }, params: { sessionId: 'room', workOrderId: 'room_order' },
      json: async () => ({ content: 'Continue implementation.', idempotencyKey: 'explicit_resume' }),
    });
    assert.equal(result.status, action === 'retry' ? 202 : 200);
    const resumed = result.jsonBody.workOrder;
    assert.equal(resumed.stoppedAt, '');
    assert.notEqual(resumed.verificationStatus, 'stopped');
    const node = resumed.nodes.worker;
    const turnId = action === 'retry' ? node.turnId : result.jsonBody.append.turnId;
    assert.notEqual(turnId, 'old_turn');
    for (const id of ['old_turn', turnId]) {
      const completed = await handleAppendMessage({
        headers: { authorization: 'Bearer worker-token', 'x-hub-host-id': 'worker' },
        params: { sessionId: node.execSessionId },
        json: async () => ({ role: 'assistant', status: 'completed', turnId: id, content: 'Implementation complete.' }),
      });
      assert.equal(completed.status, id === 'old_turn' && action === 'retry' ? 409 : 201);
      assert.equal((await f.store.getWorkOrder('room', 'room_order')).status, id === 'old_turn' ? 'running' : 'completed');
    }
  });
}

test('a changed delivery between decision claim and append CAS cannot receive stale rework', async (t) => {
  const f = await fixture(t);
  const mutate = f.store.mutateWorkOrder.bind(f.store);
  let count = 0;
  t.mock.method(f.store, 'mutateWorkOrder', async (...args) => {
    if (++count === 2) await mutate('sm', 'order', () => ({ patch: { headSha: 'b'.repeat(40), verificationRunId: 'run_2' } }));
    return mutate(...args);
  });
  const result = await f.decide(f.payload('reject_rework'));
  assert.equal(result.status, 409);
  assert.equal(result.jsonBody.code, 'STALE_HUMAN_DECISION');
  assert.equal((await f.store.listPendingTurns('worker')).length, 0);
});

test('unconfirmed realtime delivery reports saved state with an explicit sync warning and safe replay', async (t) => {
  const f = await fixture(t);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 503, text: async () => 'Unavailable' }));
  const warnings = [];
  const result = await f.decide(f.payload('ack'), undefined, 'order', { warn(...args) { warnings.push(args); } });
  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.syncPending, true);
  assert.ok(result.jsonBody.workOrder.humanAckAt);
  assert.ok(warnings.length);
  assert.equal((await f.decide(f.payload('ack'))).jsonBody.deduplicated, true);
});

test('lossless internal redesign is bounded automatic rework, never an invented escalation category', () => {
  const prompt = buildSuperMasterSystemPrompt();
  for (const phrase of ['Lossless Internal Refactor Boundary', 'concrete alternative design', 'no new cloud resources/cost',
    'external API or interaction contract', 'data loss', 'security/ACL/scientific gates',
    'exhausted self-healing AND bounded rework', 'product-direction choices']) assert.ok(prompt.includes(phrase), phrase);
  const result = evaluateStrictVerificationGate({
    policy: { verificationMode: 'strict' }, workOrder: { status: 'completed', ownerKind: 'super_master' },
    verdict: 'escalated', evidence: 'Need to redesign internal storage.', blockerCategory: 'internal_refactor',
  });
  assert.equal(result.allowed, false);
  assert.equal(result.code, 'ESCALATION_CATEGORY_REQUIRED');
});

test('room.work_order Web PubSub broadcasts compact bulky fields while preserving inbox classification and UI metadata', async (t) => {
  const f = await fixture(t);
  const { sendToGroup } = require('../src/lib/webPubSub');
  const { summarizeWorkOrder } = require('../src/lib/workOrders');
  const bigPrompt = 'P'.repeat(6000);
  const bigEvidence = 'E'.repeat(2500);
  const bigCriteria = Array.from({ length: 8 }, (_, i) => `Criterion ${i}: ${'C'.repeat(200)}`);
  const bulkyOrder = {
    workOrderId: 'wo_compact_broadcast',
    roomId: 'sm',
    title: 'Compact Broadcast Test',
    status: 'completed',
    ownerKind: 'super_master',
    verificationStatus: 'escalated',
    escalationMeta: {
      blockerCategory: 'interactive_auth',
      checkedControlPlanes: ['directory'],
      whyNotSelfHealable: 'W'.repeat(600),
      extraNoise: 'N'.repeat(1000),
    },
    prompt: bigPrompt,
    acceptanceCriteria: bigCriteria,
    verificationEvidence: bigEvidence,
    verificationHistory: [{ attempt: 1, evidence: 'H'.repeat(1500) }],
    triageHistory: [{ reason: 'T'.repeat(1500) }],
    verificationPrecheck: { passed: true, rawLog: 'L'.repeat(1200) },
    verificationReworkEvidence: { detail: 'R'.repeat(1000) },
    acceptedDelivery: { raw: 'D'.repeat(1000) },
    followupHook: { status: 'armed', prompt: 'F'.repeat(1200) },
    configSnapshot: {
      executionMode: 'autopilot',
      projectRepo: { repo: 'example/demo' },
      baselineRef: 'main',
      baselineCommit: 'a'.repeat(40),
      frozenAt: '2026-12-16T00:00:00.000Z',
      nodes: { worker: { rolePrompt: 'ROLE'.repeat(500), workspacePath: '/workspace/demo' } },
    },
    targetHostIds: ['worker'],
    nodes: {
      worker: {
        hostId: 'worker',
        displayName: 'Worker Node',
        status: 'completed',
        execSessionId: 'exec_1',
        resultPreview: 'O'.repeat(3000),
        error: '',
        turnTelemetry: { huge: 'X'.repeat(500) },
      },
    },
    appends: [
      {
        appendId: 'app_1',
        status: 'completed',
        content: 'A'.repeat(1500),
        resultPreview: 'Z'.repeat(3000),
        createdAt: '2026-12-16T00:01:00.000Z',
        completedAt: '2026-12-16T00:02:00.000Z',
      },
    ],
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:02:00.000Z',
  };
  const rawPayloadBytes = Buffer.byteLength(JSON.stringify({ workOrder: bulkyOrder, summary: summarizeWorkOrder(bulkyOrder) }));
  await sendToGroup({
    group: 'member:owner',
    message: {
      type: 'room.work_order',
      sessionId: 'sm',
      payload: { workOrder: bulkyOrder, summary: summarizeWorkOrder(bulkyOrder) },
    },
  });
  const deliveredEnv = f.events.at(-1).message;
  const delivered = deliveredEnv.payload.workOrder;
  const deliveredBytes = Buffer.byteLength(JSON.stringify(deliveredEnv.payload));

  assert.ok(deliveredBytes < rawPayloadBytes * 0.25, `expected >=75% size reduction (raw=${rawPayloadBytes}, delivered=${deliveredBytes})`);
  assert.equal(delivered.prompt, undefined, 'bulky prompt omitted from realtime broadcast');
  assert.equal(delivered.acceptanceCriteria, undefined);
  assert.equal(delivered.verificationHistory, undefined);
  assert.equal(delivered.triageHistory, undefined);
  assert.equal(delivered.configSnapshot.nodes, undefined);
  assert.equal(delivered.configSnapshot.projectRepo.repo, 'example/demo');
  assert.equal(delivered.nodes.worker.execSessionId, 'exec_1');
  assert.equal(delivered.nodes.worker.resultPreview.length, 300);
  assert.equal(delivered.appends.length, 1);
  assert.equal(delivered.appends[0].status, 'completed');
  assert.equal(delivered.appends[0].resultPreview, undefined);
  assert.equal(delivered.verificationEvidence.length, 400);
  assert.equal(delivered.escalationMeta.whyNotSelfHealable.length, 240);
  assert.equal(Object.hasOwn(delivered, 'escalationTier'), false, 'must preserve legacy !hasOwn(escalationTier) semantics');
  assert.equal(delivered.bucket, classifyWorkOrder(delivered), 'compacted order preserves exact classifyWorkOrder bucket');
  assert.equal(delivered.bucket, 'needs_decision');
  assert.equal(delivered.broadcastCompact, true);
  assert.equal(deliveredEnv.payload.summary.acceptanceCriteria, undefined, 'summary omits duplicated acceptanceCriteria array');
  assert.equal(deliveredEnv.payload.summary.acceptanceCriteriaCount, 8);

  // Active LEAD_TRIAGE work order: inboxState.triageReason must also be clipped to 240 chars after merge
  const longTriageOrder = {
    workOrderId: 'wo_triage_reason_clip',
    roomId: 'sm',
    title: 'Long Triage Reason',
    status: 'failed',
    ownerKind: 'super_master',
    triageState: 'needs_lead_triage',
    verificationStatus: 'needs_lead_triage',
    triageReason: 'R'.repeat(600),
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:05:00.000Z',
  };
  await sendToGroup({
    group: 'member:owner',
    message: { type: 'room.work_order', sessionId: 'sm', payload: { workOrder: longTriageOrder } },
  });
  const deliveredTriage = f.events.at(-1).message.payload.workOrder;
  assert.equal(deliveredTriage.bucket, 'in_flight');
  assert.equal(deliveredTriage.triageState, 'needs_lead_triage');
  assert.equal(deliveredTriage.triageReason.length, 240, 'triageReason from workOrderInboxState must stay clipped to 240 chars');
});

test('action=resolve closes non-needs_decision blocked/escalated/waiting orders and L3 pending approvals without merging or reworking (#1357)', async (t) => {
  const f = await fixture(t);

  // 1. Non-needs_decision blocked Host Ops order (contract conflict, no humanBoundary) can be resolved/ignored, but NOT approved/reworked
  const blockedOrder = await f.store.createWorkOrder('sm', {
    workOrderId: 'wo_blocked_host_ops',
    title: '[Host Ops] 升级 dell-7400 stackchan-gateway 至最新 main',
    status: 'blocked',
    blockedReason: '阻塞源于验收合同冲突：原工单禁止改源码但 hub_unified_premerge 要求 pr_ready',
    targetHostIds: ['worker'],
    nodes: { worker: { hostId: 'worker', status: 'blocked' } },
    configSnapshot: f.order.configSnapshot,
  });
  assert.equal(classifyWorkOrder(blockedOrder), 'completed_digest');
  const blockedRework = await f.decide(
    f.payload('reject_rework', { expectedUpdatedAt: blockedOrder.updatedAt, idempotencyKey: 'blocked_rework_1', note: 'try rework' }),
    undefined,
    'wo_blocked_host_ops',
  );
  assert.equal(blockedRework.status, 409);
  assert.equal(blockedRework.jsonBody.code, 'DECISION_NOT_REQUIRED');
  const blockedRes = await f.decide(
    f.payload('resolve', { expectedUpdatedAt: blockedOrder.updatedAt, idempotencyKey: 'blocked_resolve_1', note: '' }),
    undefined,
    'wo_blocked_host_ops',
  );
  assert.equal(blockedRes.status, 200, JSON.stringify(blockedRes.jsonBody));
  const savedBlocked = await f.store.getWorkOrder('sm', 'wo_blocked_host_ops');
  assert.ok(savedBlocked.humanResolvedAt);
  assert.equal(classifyWorkOrder(savedBlocked), 'completed_digest');

  // 2. Non-active waiting/escalated status work orders can be resolved/ignored cleanly
  for (const st of ['waiting', 'escalated']) {
    const woId = `wo_${st}_dismiss`;
    const created = await f.store.createWorkOrder('sm', {
      workOrderId: woId,
      title: `Dismiss ${st} order`,
      status: st,
      targetHostIds: ['worker'],
      nodes: { worker: { hostId: 'worker', status: 'completed' } },
      configSnapshot: f.order.configSnapshot,
    });
    const res = await f.decide(
      f.payload('resolve', { expectedUpdatedAt: created.updatedAt, idempotencyKey: `resolve_${st}_1`, note: '' }),
      undefined,
      woId,
    );
    assert.equal(res.status, 200, `${st}: ${JSON.stringify(res.jsonBody)}`);
    assert.ok((await f.store.getWorkOrder('sm', woId)).humanResolvedAt);
  }

  // 3. L3 awaiting approval order resolved via action=resolve clears pendingHumanApproval/pendingApproval/escalationTier without merging or reworking
  const l3Order = await f.store.createWorkOrder('sm', {
    workOrderId: 'wo_l3_dismiss',
    title: 'L3 Merge PR #1299',
    status: 'completed',
    riskTier: 'L3',
    pendingHumanApproval: true,
    pendingApproval: true,
    escalationTier: 'needs_human_decision',
    headSha: 'a'.repeat(40),
    mergeState: { status: 'awaiting_l3_approval', headSha: 'a'.repeat(40) },
    targetHostIds: ['worker'],
    nodes: { worker: { hostId: 'worker', status: 'completed' } },
    configSnapshot: f.order.configSnapshot,
  });
  const l3Res = await f.decide(
    f.payload('resolve', { expectedUpdatedAt: l3Order.updatedAt, idempotencyKey: 'resolve_l3_1', note: '' }),
    undefined,
    'wo_l3_dismiss',
  );
  assert.equal(l3Res.status, 200, JSON.stringify(l3Res.jsonBody));
  const savedL3 = await f.store.getWorkOrder('sm', 'wo_l3_dismiss');
  assert.ok(savedL3.humanResolvedAt);
  assert.equal(savedL3.pendingHumanApproval, false);
  assert.equal(savedL3.pendingApproval, false);
  assert.equal(savedL3.escalationTier, '');
  assert.equal(savedL3.mergeState.status, 'awaiting_l3_approval', 'ignoring an L3 order must never mark it merged');
  assert.equal(classifyWorkOrder(savedL3), 'completed_digest');
  assert.equal((await f.store.listPendingTurns('worker')).length, 0, 'resolve must never dispatch merge or rework turns');

  // 4. status=needs_human_decision, exhausted lead_triage_incomplete, and interrupted+boundary are resolvable without 409 WORK_ORDER_STILL_ACTIVE
  for (const [woId, patch] of [
    ['wo_status_nhd', { status: 'needs_human_decision' }],
    ['wo_exhausted_lti', { status: 'lead_triage_incomplete', verificationStatus: 'lead_triage_incomplete', triageAttempts: 2, maxTriageAttempts: 2 }],
    ['wo_interrupted_hb', { status: 'interrupted', escalationTier: 'needs_human_decision' }],
  ]) {
    const created = await f.store.createWorkOrder('sm', {
      workOrderId: woId,
      title: `Resolvable ${woId}`,
      targetHostIds: ['worker'],
      nodes: { worker: { hostId: 'worker', status: 'completed' } },
      configSnapshot: f.order.configSnapshot,
      ...patch,
    });
    assert.equal(classifyWorkOrder(created), 'needs_decision', `${woId} must classify as needs_decision`);
    const res = await f.decide(
      f.payload('resolve', { expectedUpdatedAt: created.updatedAt, idempotencyKey: `resolve_${woId}_1`, note: '' }),
      undefined,
      woId,
    );
    assert.equal(res.status, 200, `${woId}: ${JSON.stringify(res.jsonBody)}`);
    assert.ok((await f.store.getWorkOrder('sm', woId)).humanResolvedAt);
  }

  // 5. Active in-flight Lead Triage orders (triageState/verificationStatus=needs_lead_triage) must NOT be closed prematurely by action=resolve
  for (const st of ['blocked', 'escalated', 'waiting']) {
    const woId = `wo_inflight_triage_${st}`;
    const created = await f.store.createWorkOrder('sm', {
      workOrderId: woId,
      title: `In-flight triage ${st}`,
      status: st,
      triageState: 'needs_lead_triage',
      verificationStatus: 'needs_lead_triage',
      targetHostIds: ['worker'],
      nodes: { worker: { hostId: 'worker', status: 'completed' } },
      configSnapshot: f.order.configSnapshot,
    });
    assert.equal(classifyWorkOrder(created), 'in_flight');
    const res = await f.decide(
      f.payload('resolve', { expectedUpdatedAt: created.updatedAt, idempotencyKey: `reject_triage_${st}_1`, note: '' }),
      undefined,
      woId,
    );
    assert.equal(res.status, 409, `${woId} must stay protected while triaging`);
    assert.equal(res.jsonBody.code, 'DECISION_NOT_REQUIRED');
    assert.equal((await f.store.getWorkOrder('sm', woId)).humanResolvedAt, undefined);
  }

  // 6. Already-approved L3 order (even with residual awaiting_l3_approval / escalationTier) must reject resolve as DECISION_NOT_REQUIRED
  const approvedL3 = await f.store.createWorkOrder('sm', {
    workOrderId: 'wo_l3_already_approved',
    title: 'Already approved L3',
    status: 'completed',
    headSha: 'a'.repeat(40),
    approvedHeadSha: 'a'.repeat(40),
    humanApprovedAt: new Date().toISOString(),
    pendingHumanApproval: false,
    pendingApproval: false,
    escalationTier: 'needs_human_decision',
    mergeState: { status: 'awaiting_l3_approval', headSha: 'a'.repeat(40) },
    targetHostIds: ['worker'],
    nodes: { worker: { hostId: 'worker', status: 'completed' } },
    configSnapshot: f.order.configSnapshot,
  });
  const approvedRes = await f.decide(
    f.payload('resolve', { expectedUpdatedAt: approvedL3.updatedAt, idempotencyKey: 'reject_approved_l3_1', note: '' }),
    undefined,
    'wo_l3_already_approved',
  );
  assert.equal(approvedRes.status, 409);
  assert.equal(approvedRes.jsonBody.code, 'DECISION_NOT_REQUIRED');

  // 7. Stopped orders WITH pendingHumanApproval (emergency stop / verificationStatus=stopped) remain resolvable (200) and clear approval flags;
  //    stopped orders WITHOUT pending approval stay rejected (409 DECISION_NOT_REQUIRED)
  for (const [woId, patch] of [
    ['wo_stopped_with_approval', { status: 'stopped', stoppedAt: new Date().toISOString(), verificationStatus: 'stopped', pendingHumanApproval: true }],
    ['wo_verif_stopped_with_approval', { status: 'completed', verificationStatus: 'stopped', pendingHumanApproval: true }],
  ]) {
    const created = await f.store.createWorkOrder('sm', {
      workOrderId: woId,
      title: `Stopped approval ${woId}`,
      targetHostIds: ['worker'],
      nodes: { worker: { hostId: 'worker', status: 'completed' } },
      configSnapshot: f.order.configSnapshot,
      ...patch,
    });
    assert.equal(classifyWorkOrder(created), 'needs_decision');
    const res = await f.decide(
      f.payload('resolve', { expectedUpdatedAt: created.updatedAt, idempotencyKey: `resolve_${woId}_1`, note: '' }),
      undefined,
      woId,
    );
    assert.equal(res.status, 200, `${woId}: ${JSON.stringify(res.jsonBody)}`);
    const saved = await f.store.getWorkOrder('sm', woId);
    assert.ok(saved.humanResolvedAt);
    assert.equal(saved.pendingHumanApproval, false);
    assert.equal(classifyWorkOrder(saved), 'completed_digest');
  }
  const stoppedPlain = await f.store.createWorkOrder('sm', {
    workOrderId: 'wo_stopped_plain',
    title: 'Stopped without pending approval',
    status: 'stopped',
    stoppedAt: new Date().toISOString(),
    verificationStatus: 'stopped',
    targetHostIds: ['worker'],
    nodes: { worker: { hostId: 'worker', status: 'completed' } },
    configSnapshot: f.order.configSnapshot,
  });
  const stoppedPlainRes = await f.decide(
    f.payload('resolve', { expectedUpdatedAt: stoppedPlain.updatedAt, idempotencyKey: 'reject_stopped_plain_1', note: '' }),
    undefined,
    'wo_stopped_plain',
  );
  assert.equal(stoppedPlainRes.status, 409);
  assert.equal(stoppedPlainRes.jsonBody.code, 'DECISION_NOT_REQUIRED');
});

