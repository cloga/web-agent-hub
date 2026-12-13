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
  const fresh = { ...source, workOrderId: 'new', status: 'done', createdAt: '2026-12-11T00:00:00Z' };
  const project = (next) => inbox.projectWorkOrderInbox([source, next], NOW)[0];
  assert.equal(project(fresh).supersededByWorkOrderId, 'new');
  assert.equal(project({ ...fresh, projectRepo: 'other/repo' }).autoArchivedReason, 'stale');
  assert.equal(project({ ...fresh, createdAt: source.createdAt, updatedAt: new Date(NOW).toISOString() }).autoArchivedReason, 'stale');
  assert.equal(project({ ...fresh, projectRepo: '', continuationOf: { roomId: 'sm', workOrderId: 'old' },
    status: 'running', continuationDispatchPending: false }).autoArchivedReason, 'superseded');
  assert.equal(project({ ...fresh, title: '检查', dispatchKey: '', projectRepo: '' }).autoArchivedReason, 'stale');
  assert.equal(inbox.projectWorkOrderInbox([{ ...source, title: '修复', dispatchKey: '' }, { ...fresh, title: '修复', dispatchKey: '' }], NOW)[0].autoArchivedReason, 'stale');
  assert.equal(source.autoArchivedReason, undefined, 'Projection must not mutate execution records');
  const live = inbox.projectWorkOrderInbox([{ ...source, status: 'running', autoArchivedReason: 'superseded', supersededByWorkOrderId: 'stale_hint' }], NOW)[0];
  assert.equal(live.bucket, 'in_flight');
  assert.equal(live.supersededByWorkOrderId, undefined);
  assert.equal(inbox.projectWorkOrderInbox([{ ...old, createdAt: '', completedAt: '' }], NOW)[0].staleEligible, false, 'Unknown failure time is not proven stale');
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
        const successor = { ...source, workOrderId: 'new', status: 'running', continuationDispatchPending: false,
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
    const brief = inbox.buildDecisionBrief({ ...old, ...patch, error: 'wo_secret aaaaaaa RAW_VERIFIER_LOG', escalationEvidence: 'unsafe' });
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

test('stale cleanup archives visibly superseded circuit breakers, not live or protected orders', async (t) => {
  const f = await fixture(t);
  const cases = [
    ['lineage', { escalationMeta: { reworkFailed: true } }, 'lineage', true, true],
    ['similar', { escalationMeta: { blockerCategory: 'host_offline_unreachable' } }, 'similar', true, true],
    ['unmatched', {}, '', false, true],
    ['unmatched_history', { escalationMeta: { blockerCategory: 'self_heal_exhausted' } }, '', false, true],
    ['auth', { escalationMeta: { blockerCategory: 'interactive_auth' } }, 'lineage', false, true],
    ['credential', { escalationMeta: { blockerCategory: 'new_secret_or_credential' } }, 'lineage', false, true],
    ['l3', { escalationMeta: { blockerCategory: 'l3_human_approval' } }, 'lineage', false, true],
    ['approval', { pendingHumanApproval: true }, 'lineage', false, false],
    ['legacy_approval', { pendingApproval: true }, 'lineage', false, false],
    ['running', { status: 'running' }, 'lineage', false, false],
    ['running_node', { nodes: { worker: { status: 'running' } } }, 'lineage', false, false],
    ['pending_delivery', { status: 'completed', verificationStatus: 'pending_delivery' }, 'lineage', false, false],
    ['verifying', { verificationStatus: 'verifying' }, 'lineage', false, false],
    ['reworking', { verificationReworkPending: true }, 'lineage', false, false],
    ['legacy_rework', { status: 'blocked', verificationStatus: 'reworking' }, 'lineage', false, false],
    ['active_triage', { triageState: 'needs_lead_triage', triageReason: '验收节点暂不可用' }, 'lineage', false, false],
    ['append', { appends: [{ status: 'queued' }] }, 'lineage', false, false],
    ['decision', { humanDecisions: [{ status: 'pending' }] }, 'lineage', false, false],
  ];
  for (const [workOrderId, patch, successor] of cases) {
    const title = successor === 'similar' ? '修复移动端输入框溢出并保留队列按钮' : workOrderId;
    await f.create({ ...old, workOrderId, title, ...patch });
    if (successor) await f.create({
      workOrderId: `next_${workOrderId}`, title, status: 'done', verificationStatus: '',
      createdAt: '2026-12-11T00:00:00Z',
      ...(successor === 'lineage' ? { continuationOf: { roomId: 'sm', workOrderId } } : {}),
    });
  }
  const { workOrders } = (await f.ledger()).jsonBody;
  for (const [id, , , stale, selectable] of cases) {
    const row = workOrders.find((order) => order.workOrderId === id);
    assert.equal(row.staleEligible, stale, id);
    assert.equal(row.bulkArchiveEligible, selectable, id);
  }
  const archived = await handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') },
    json: async () => ({ scope: 'stale', idempotencyKey: 'superseded_old_orders' }),
  }, { warn() {}, error() {} });
  assert.equal(archived.status, 200);
  assert.equal(archived.jsonBody.resolvedCount, 2);
  for (const id of ['legacy_rework', 'pending_delivery']) {
    const rejected = await handleSuperMasterWorkOrdersBulkResolve({
      headers: { cookie: cookie('owner') },
      json: async () => ({ scope: 'ids', workOrderIds: [id], idempotencyKey: `archive_${id}` }),
    }, { warn() {}, error() {} });
    assert.equal(rejected.status, 409);
    assert.equal(rejected.jsonBody.code, 'WORK_ORDER_STILL_ACTIVE');
  }
  const approvalRejected = await handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') },
    json: async () => ({ scope: 'ids', workOrderIds: ['legacy_approval'], idempotencyKey: 'archive_legacy_approval' }),
  }, { warn() {}, error() {} });
  assert.equal(approvalRejected.status, 409);
  assert.equal(approvalRejected.jsonBody.code, 'APPROVAL_PENDING');
  for (const [id, patch, , stale] of cases) {
    const saved = await f.store.getWorkOrder('sm', id);
    assert.equal(Boolean(saved.humanResolvedAt), stale, id);
    assert.equal(saved.verificationStatus, patch.verificationStatus || 'escalated', id);
  }
  const decisions = (await f.ledger('bucket=needs_decision')).jsonBody.workOrders;
  for (const id of ['auth', 'credential', 'l3', 'approval']) {
    const row = decisions.find((order) => order.workOrderId === id);
    assert.ok(row, `${id} remains in Needs Decision even with a visible continuation`);
    assert.equal(row.autoArchivedReason, '');
    const realtime = inbox.workOrderInboxState({
      ...await f.store.getWorkOrder('sm', id), bucket: 'completed_digest',
      autoArchivedReason: 'superseded', supersededByWorkOrderId: `next_${id}`, staleEligible: true,
    });
    assert.equal(realtime.bucket, 'needs_decision', id);
    assert.equal(realtime.staleEligible, false, id);
    const action = id === 'approval' ? 'approve' : 'ack';
    const decision = await f.decide(f.payload(action, {
      expectedUpdatedAt: row.updatedAt,
      ...(action === 'approve' ? { approvedHeadSha: row.headSha } : {}),
    }), undefined, id);
    assert.equal(decision.status, 200, `${id}: ${JSON.stringify(decision.jsonBody)}`);
    assert.ok(decision.jsonBody.workOrder[action === 'approve' ? 'humanApprovedAt' : 'humanAckAt'], id);
  }
});

test('a same-timestamp visible continuation can supersede incomplete lead triage without weakening the human gate', async (t) => {
  const f = await fixture(t);
  const automationMeta = { kind: 'lead_triage_continuation' };
  for (const [id, patch, successor] of [
    ['incomplete', { status: 'completed', verificationStatus: 'lead_triage_incomplete', escalationTier: '' }],
    ['product', { escalationMeta: { blockerCategory: 'product_or_safety_policy' } }],
    ['cost', { escalationMeta: { blockerCategory: 'cost_or_cloud_resource' } }],
    ['auth', { escalationMeta: { blockerCategory: 'interactive_auth' } }],
    ['pending', {}, { continuationDispatchPending: true }],
    ['automation_pending', {}, { automationMeta }],
    ['automation_complete', {}, { automationMeta, automationDispatchComplete: true }],
  ]) {
    await f.create({ ...old, workOrderId: id, ...patch });
    await f.create({ workOrderId: `next_${id}`, status: 'running', createdAt: old.createdAt,
      continuationOf: { roomId: 'sm', workOrderId: id }, continuationDispatchPending: false, ...successor });
  }
  const { workOrders } = (await f.ledger()).jsonBody;
  for (const id of ['incomplete', 'product', 'cost', 'auth', 'pending', 'automation_pending', 'automation_complete']) {
    const row = workOrders.find((order) => order.workOrderId === id);
    const isReplaced = ['incomplete', 'automation_complete'].includes(id);
    assert.equal(row.bucket, isReplaced ? 'completed_digest' : 'needs_decision', id);
    assert.equal(row.staleEligible, isReplaced, id);
    assert.equal(row.supersededByWorkOrderId, isReplaced ? `next_${id}` : '', id);
  }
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
    continuationDispatchPending: false,
    continuationOf: { roomId: 'sm', workOrderId: 'order' },
  });
  const ownerOrder = (await f.ledger()).jsonBody.workOrders.find((row) => row.workOrderId === 'order');
  assert.equal(ownerOrder.bucket, 'completed_digest');
  assert.equal(ownerOrder.autoArchivedReason, 'superseded');
  assert.equal(ownerOrder.supersededByWorkOrderId, 'successor');
  assert.equal(ownerOrder.staleEligible, true);
  const before = await f.store.getWorkOrder('sm', 'order');
  assert.equal((await f.decide(f.payload('resolve', { expectedUpdatedAt: before.updatedAt }))).jsonBody.code, 'DECISION_NOT_REQUIRED');
  assert.equal((await f.store.getWorkOrder('sm', 'order')).humanDecisionVersion, undefined);
  await f.store.createSession({ sessionId: 'member_source', memberId: 'kid', kind: 'room', participants: ['shared'] });
  await f.store.saveAgentNode({ agentId: 'shared', allowedMembers: ['kid'] });
  await f.store.createWorkOrder('member_source', { ...old, workOrderId: 'member_old', targetHostIds: ['shared'],
    verificationStatus: 'superseded', verificationAttempts: 2, escalationTier: 'needs_human_decision',
    supersededBy: { roomId: 'sm', workOrderId: 'hidden_successor' } });
  await f.create({ workOrderId: 'hidden_successor', status: 'running', continuationDispatchPending: false,
    continuationOf: { roomId: 'member_source', workOrderId: 'member_old' } });
  const visible = (await f.ledger('', { cookie: cookie('kid') })).jsonBody;
  assert.equal(visible.counts.total, 1);
  assert.equal(visible.workOrders[0].bucket, 'needs_decision');
  assert.equal(visible.workOrders[0].supersededByWorkOrderId, '');
  assert.equal(visible.workOrders[0].staleEligible, false);
});

test('a stored successor reference only closes a decision after visible dispatch completes', async (t) => {
  const f = await fixture(t);
  const source = await f.create({ ...old, workOrderId: 'persisted_source', verificationStatus: 'superseded',
    escalationMeta: { reworkFailed: true }, supersededBy: { roomId: 'sm', workOrderId: 'persisted_successor' } });
  await f.create({ workOrderId: 'persisted_successor', createdAt: old.createdAt, status: 'offline',
    continuationDispatchPending: false,
    nodes: { worker: { status: 'offline', execSessionId: 'exec', turnId: 'offline_turn' } } });
  const row = async () => (await f.ledger()).jsonBody.workOrders.find((order) => order.workOrderId === source.workOrderId);
  const pending = await row();
  assert.equal(pending.bucket, 'needs_decision');
  assert.equal(pending.supersededByWorkOrderId, '');
  assert.equal(pending.staleEligible, false);
  assert.equal(inbox.workOrderInboxState(source).bucket, 'needs_decision');
  await f.store.mutateWorkOrder('sm', 'persisted_successor', () => ({
    patch: { automationMeta: { kind: 'timeout_continuation' }, automationDispatchComplete: true },
  }));
  assert.equal((await row()).bucket, 'needs_decision');
  await f.store.mutateWorkOrder('sm', 'persisted_successor', () => ({
    patch: { automationMeta: null, automationDispatchComplete: false, status: 'running', continuationDispatchPending: true },
  }));
  assert.equal((await row()).bucket, 'needs_decision');
  await f.store.mutateWorkOrder('sm', 'persisted_successor', () => ({ patch: { continuationDispatchPending: false } }));
  const dispatched = await row();
  assert.equal(dispatched.bucket, 'completed_digest');
  assert.equal(dispatched.supersededByWorkOrderId, 'persisted_successor');
  assert.equal(dispatched.staleEligible, true);
  await f.store.mutateWorkOrder('sm', 'persisted_successor', () => ({ patch: {
    status: 'partial',
    nodes: { worker: { status: 'completed', execSessionId: 'exec', turnId: 'completed_turn', completedAt: old.createdAt } },
  } }));
  assert.equal((await row()).supersededByWorkOrderId, 'persisted_successor');
});

test('stale batch revalidates dispatch only for the current source candidates', async (t) => {
  const f = await fixture(t);
  for (const id of ['first', 'second', 'unrelated']) {
    if (id !== 'unrelated') await f.create({ ...old, workOrderId: `source_${id}` });
    await f.create({ workOrderId: `candidate_${id}`, status: 'running', verificationStatus: '',
      createdAt: '2026-12-11T00:00:00Z', continuationOf: { roomId: 'sm', workOrderId: `source_${id}` },
      nodes: { worker: { status: 'running', execSessionId: 'exec', turnId: `turn_${id}` } } });
    await f.store.enqueuePendingTurn('worker', `turn_${id}`, { sessionId: 'exec', type: 'turn.start' });
  }
  const pending = f.store.getPendingTurn.bind(f.store);
  const probed = [];
  t.mock.method(f.store, 'getPendingTurn', (host, turn) => {
    probed.push(turn);
    return pending(host, turn);
  });
  const result = await handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') },
    json: async () => ({ scope: 'stale', idempotencyKey: 'candidate_scoped_dispatch' }),
  }, { error() {}, warn() {} });
  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.resolvedCount, 2);
  assert.deepEqual(probed.sort(), ['turn_first', 'turn_first', 'turn_first', 'turn_second', 'turn_second', 'turn_second']);
});

test('explicit batches and their retries do not probe unrelated successor dispatches', async (t) => {
  const f = await fixture(t);
  await f.create({ ...old, workOrderId: 'old_source' });
  await f.create({ workOrderId: 'other_candidate', status: 'running', verificationStatus: '', createdAt: '2026-12-11T00:00:00Z',
    continuationOf: { roomId: 'sm', workOrderId: 'old_source' },
    nodes: { worker: { status: 'running', execSessionId: 'exec', turnId: 'other_turn' } } });
  const lookup = t.mock.method(f.store, 'getPendingTurn', () => { throw new Error('Unrelated outbox read'); });
  const archive = () => handleSuperMasterWorkOrdersBulkResolve({
    headers: { cookie: cookie('owner') },
    json: async () => ({ scope: 'ids', workOrderIds: ['order'], idempotencyKey: 'explicit_no_unrelated' }),
  }, { error() {}, warn() {} });
  assert.equal((await archive()).jsonBody.resolvedCount, 1);
  assert.equal((await archive()).jsonBody.alreadyResolvedCount, 1);
  assert.equal(lookup.mock.callCount(), 0);
});

test('a same-repository match needs durable queue evidence, not just a planned running node', async (t) => {
  const f = await fixture(t);
  const dispatchKey = 'same_work';
  await f.create({ ...old, workOrderId: 'heuristic_source', dispatchKey });
  await f.create({ workOrderId: 'heuristic_successor', status: 'queued', verificationStatus: '',
    createdAt: '2026-12-11T00:00:00Z', dispatchKey,
    nodes: { worker: { status: 'running', execSessionId: 'exec', turnId: 'planned_turn' } } });
  const row = async () => (await f.ledger()).jsonBody.workOrders.find((order) => order.workOrderId === 'heuristic_source');
  await f.store.mutateSession('exec', () => ({ patch: {
    queueActiveTurns: { planned_turn: { hostId: 'worker', createdAt: old.createdAt } },
  } }));
  assert.equal((await row()).bucket, 'needs_decision');
  await f.store.enqueuePendingTurn('worker', 'planned_turn', { sessionId: 'exec', type: 'turn.start' });
  const queued = await row();
  assert.equal(queued.supersededByWorkOrderId, 'heuristic_successor');
  assert.equal(queued.staleEligible, true);
  await f.store.mutateSession('exec', (session) => ({ patch: {
    queueActiveTurns: { planned_turn: { ...session.queueActiveTurns.planned_turn, deliveredAt: old.createdAt } },
  } }));
  await f.store.ackPendingTurn('worker', 'planned_turn');
  assert.equal((await row()).supersededByWorkOrderId, 'heuristic_successor');
  await f.store.mutateSession('exec', () => ({ patch: { queueActiveTurns: {} } }));
  await f.store.mutateWorkOrder('sm', 'heuristic_successor', () => ({ patch: {
    status: 'partial',
    nodes: { worker: { status: 'completed', execSessionId: 'exec', turnId: 'planned_turn', completedAt: old.createdAt } },
  } }));
  assert.equal((await row()).supersededByWorkOrderId, 'heuristic_successor');
});

test('realtime transport preserves contextual supersession but never suppresses a new active execution', async (t) => {
  const f = await fixture(t);
  const { sendToGroup } = require('../src/lib/webPubSub');
  const source = { ...f.order, createdAt: '2026-01-01T00:00:00Z' };
  const [projected] = inbox.projectWorkOrderInbox([source, {
    ...source, workOrderId: 'continued', status: 'running', createdAt: '2026-01-02T00:00:00Z', continuationDispatchPending: false,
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
  const scan = t.mock.method(f.store, 'listSessionsForMember', async () => { throw new Error('Ledger scan unavailable'); });
  const nodes = t.mock.method(f.store, 'listAgentNodes', async () => { throw new Error('Node lookup unavailable'); });
  const replay = await bulk(empty);
  assert.equal(replay.status, 200);
  assert.equal(replay.jsonBody.resolvedCount, 0);
  assert.equal(replay.jsonBody.remainingCount, 0);
  assert.equal((await f.store.getWorkOrder('sm', 'later_stale')).humanResolvedAt, undefined);
  assert.equal((await bulk({ ...empty, note: 'different request' })).jsonBody.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(scan.mock.callCount(), 0);
  assert.equal(nodes.mock.callCount(), 0);
  scan.mock.restore();
  nodes.mock.restore();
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
    continuationDispatchPending: false, continuationOf: { roomId: 'shared_source', workOrderId: 'shared_failure' } });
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
  const scan = t.mock.method(f.store, 'listSessionsForMember', async () => { throw new Error('Ledger scan unavailable'); });
  const replay = await bulk('bulk_batch_first');
  assert.equal(replay.status, 200);
  assert.equal(replay.jsonBody.resolvedCount, 0);
  assert.equal(replay.jsonBody.alreadyResolvedCount, 100);
  assert.equal(replay.jsonBody.remainingCount, 1);
  assert.equal(scan.mock.callCount(), 0);
  scan.mock.restore();
  const second = await bulk('bulk_batch_second');
  assert.equal(second.jsonBody.resolvedCount, 1);
  assert.equal(second.jsonBody.remainingCount, 0);
});

test('a partial explicit bulk request safely retries its reserved IDs after a storage failure', async (t) => {
  for (const changed of [false, true]) {
    await t.test(changed ? 'rejects changed unfinished work' : 'resumes unchanged unfinished work', async (sub) => {
      const f = await fixture(sub);
      for (const workOrderId of ['partial_first', 'partial_second']) {
        await f.create({ ...old, workOrderId, verificationStatus: '', verificationAttempts: 0 });
      }
      const mutate = f.store.mutateWorkOrder.bind(f.store);
      let fail = true;
      sub.mock.method(f.store, 'mutateWorkOrder', async (...args) => {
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
      const first = await f.store.getWorkOrder('sm', 'partial_first');
      if (changed) {
        await mutate('sm', 'partial_second', () => ({ patch: { headSha: 'b'.repeat(40) } }));
      }
      const replay = await bulk();
      assert.equal(replay.status, changed ? 409 : 200);
      if (changed) assert.equal(replay.jsonBody.code, 'STALE_HUMAN_DECISION');
      assert.equal(replay.jsonBody.resolvedCount, changed ? 0 : 1);
      assert.equal(replay.jsonBody.alreadyResolvedCount, 1);
      assert.equal(Boolean((await f.store.getWorkOrder('sm', 'partial_second')).humanResolvedAt), !changed);
      assert.deepEqual((await f.store.getWorkOrder('sm', 'partial_first')).humanDecisions, first.humanDecisions);
    });
  }
});

test('a partial stale retry revalidates the reserved row and successor without scanning the ledger', async (t) => {
  for (const basis of ['age', 'successor', 'revoked successor']) {
    await t.test(basis, async (sub) => {
      const f = await fixture(sub);
      await f.create({ ...old, workOrderId: 'stale_first', createdAt: '2026-01-02T00:00:00Z',
        completedAt: '2026-01-02T00:00:00Z', verificationStatus: '', verificationAttempts: 0 });
      await f.create({ ...old, workOrderId: 'stale_second', createdAt: '2026-01-01T00:00:00Z',
        completedAt: '2026-01-01T00:00:00Z', verificationStatus: basis === 'age' ? '' : 'escalated', verificationAttempts: 2 });
      if (basis !== 'age') {
        await f.create({ workOrderId: 'stale_successor', createdAt: '2026-01-03T00:00:00Z',
          status: 'completed', verificationStatus: 'verified', continuationOf: { roomId: 'sm', workOrderId: 'stale_second' } });
      }
      const mutate = f.store.mutateWorkOrder.bind(f.store);
      let fail = true;
      sub.mock.method(f.store, 'mutateWorkOrder', async (...args) => {
        if (args[1] === 'stale_second' && fail) {
          fail = false;
          throw new Error('Transient storage failure');
        }
        return mutate(...args);
      });
      const bulk = () => handleSuperMasterWorkOrdersBulkResolve({
        headers: { cookie: cookie('owner') }, json: async () => ({ scope: 'stale', idempotencyKey: 'stale_partial' }),
      }, { error() {}, warn() {} });
      const initial = await bulk();
      assert.equal(initial.status, 503);
      assert.equal(initial.jsonBody.resolvedCount, 1);
      if (basis === 'revoked successor') {
        await mutate('sm', 'stale_successor', () => ({ patch: { continuationDispatchPending: true } }));
      }
      const scan = sub.mock.method(f.store, 'listSessionsForMember', async () => { throw new Error('Ledger scan unavailable'); });
      const replay = await bulk();
      assert.equal(replay.status, basis === 'revoked successor' ? 409 : 200);
      assert.equal(replay.jsonBody.alreadyResolvedCount, 1);
      assert.equal(replay.jsonBody.resolvedCount, basis === 'revoked successor' ? 0 : 1);
      assert.equal(scan.mock.callCount(), 0);
    });
  }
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
    [{ status: 'failed', supersededBy: 'continued', pendingHumanApproval: true }, 'needs_decision'],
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

test('ledger buckets and counts are ACL-scoped, pre-filter and pre-pagination with legacy status intersection', async (t) => {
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
  assert.equal(filtered.jsonBody.total, 0);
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
    assert.equal((await f.store.listPendingTurns('worker')).length, 1);
    const turns = f.events.filter(({ message }) => message.type === 'turn.start');
    assert.ok(turns.length >= 1);
    assert.equal(new Set(turns.map(({ message }) => message.turnId)).size, 1);
    assert.equal(turns[0].message.payload.executionMode, 'autopilot');
    assert.equal((await f.decide(body)).jsonBody.deduplicated, true);
    assert.equal((await f.store.getWorkOrder('sm', 'order')).appends.length, 1);
  });
}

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
        json: async () => ({ role: 'assistant', status: 'done', turnId: id, content: 'Implementation complete.' }),
      });
      assert.equal(completed.status, 201);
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
