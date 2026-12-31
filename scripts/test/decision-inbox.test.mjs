import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const { buildDecisionBrief, normalizeReleaseStatus } = createRequire(import.meta.url)('../../api/src/lib/superMaster.js');
const source = fs.readFileSync(new URL('../../web/decision-inbox.js', import.meta.url), 'utf8');
const context = vm.createContext({});
vm.runInContext(source, context);

function makeInbox(options = {}) {
  class Element {
    children = [];
    dataset = {};
    events = {};
    attributes = {};
    classList = { add() {} };
    set textContent(value) { this.text = value; this.children = []; }
    get textContent() { return this.text || this.children.map((child) => child.textContent).join(''); }
    append(...children) { this.children.push(...children); }
    setAttribute(name, value) { this.attributes[name] = value; }
    querySelectorAll() { return []; }
    addEventListener(event, callback) { this.events[event] = callback; }
  }
  const browser = vm.createContext({
    document: { createElement: () => new Element(), activeElement: null },
    crypto: { randomUUID: () => 'test-uuid-157' },
  });
  vm.runInContext(source, browser);
  const list = new Element();
  return { list, inbox: new browser.DecisionInbox({ tabs: new Element(), list, ...options }), browser };
}

test('a project inbox retains individual actions but cannot invoke owner-wide bulk operations', async () => {
  const requests = [];
  const { inbox, list } = makeInbox({ allowBulk: false,
    api: async (path) => { requests.push(path); return { workOrder: {} }; },
    refresh: async () => {}, onUpdate: () => {}, confirm: () => true,
  });
  const order = { roomId: 'owner-ledger', workOrderId: 'decision', bucket: 'needs_decision',
    status: 'failed', decisionAbandonEligible: true };
  inbox.render([order]);
  assert.equal(inbox.canSelectDecision(order), false);
  assert.equal(list.children.find((card) => card.dataset.ledgerWoId === order.workOrderId)?.dataset.ledgerWoId, 'decision');
  await inbox.bulkResolve();
  await inbox.bulkResolve([order.workOrderId]);
  await inbox.decide(order, 'resolve');
  assert.deepEqual(requests, ['/api/super-master/work-orders/decision/decision']);
});

test('decision conflicts refresh the card without replaying the rejected request', async () => {
  for (const [code, remains] of [['STALE_HUMAN_DECISION', true], ['STALE_HUMAN_DECISION', false], ['DECISION_NOT_REQUIRED', false]]) {
    const order = { roomId: 'sm', workOrderId: 'original', status: 'blocked', bucket: 'needs_decision',
      updatedAt: '2026-12-17T00:00:00Z' };
    const latest = { ...order, updatedAt: '2026-12-17T00:01:00Z', humanDecisionVersion: 1,
      bucket: remains ? 'needs_decision' : 'completed_digest' };
    const requests = [];
    let refreshes = 0;
    const { inbox, list } = makeInbox({
      api: async (_path, options) => {
        requests.push(JSON.parse(options.body));
        if (requests.length === 1) throw Object.assign(new Error('Outdated decision'), { status: 409, data: { code } });
        return { workOrder: latest };
      },
      refresh: async () => {
        refreshes++;
        assert.equal(inbox.requests.size, 0);
        inbox.render([latest]);
      },
      onUpdate: () => {},
    });
    inbox.render([order]);
    await inbox.decide(order, 'resolve');
    assert.equal(refreshes, 1, code);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].expectedUpdatedAt, order.updatedAt);
    assert.equal(list.children.some((card) => card.dataset.ledgerWoId === order.workOrderId), remains);
    if (remains) {
      assert.match(list.textContent, /工单状态有变化.*重新确认/);
      await inbox.decide(inbox.orders[0], 'resolve');
      assert.equal(requests[1].expectedUpdatedAt, latest.updatedAt);
      assert.equal(requests[1].expectedDecisionVersion, latest.humanDecisionVersion);
    }
  }
});

test('rework feedback sits by the actions and only a continuation error offers a draft handoff', async () => {
  const prompts = [];
  let continuation;
  let chatFailed = true;
  const { inbox, list } = makeInbox({
    api: async () => { throw Object.assign(new Error('Append unavailable'), { status: 403, data: { continuation } }); },
    chatRetry: async (order, prompt) => {
      if (chatFailed) throw new Error('未找到可用的 Super Master');
      prompts.push(prompt);
    },
  });
  const order = { roomId: 'sm_previous', workOrderId: 'order', targetSessionId: 'exec',
    bucket: 'needs_decision', status: 'failed' };
  const key = 'sm_previous:order';
  inbox.drafts.set(key, { note: '保留公开 API\n只重做存储层。', rework: true });
  inbox.render([order]);
  const inlineFeedback = () => {
    const { children } = list.children.find((card) => card.dataset.ledgerWoId === 'order');
    const actions = children.findIndex((node) => node.children.some((button) => button.dataset.decisionAction === 'reject_rework'));
    assert.equal(children[actions + 2].children[0]?.textContent, '打开执行会话');
    assert.equal(children[actions + 3].children[0]?.textContent, '查看详情');
    const banner = children[actions + 1];
    assert.equal(banner.children[0]?.attributes.role, 'alert');
    return banner;
  };
  await inbox.decide(order, 'reject_rework');
  assert.equal(inlineFeedback().children.length, 1);

  continuation = { required: true };
  await inbox.decide(order, 'reject_rework');
  assert.match(inlineFeedback().textContent, /意见已保留.*不会自动发送/);
  const handoff = () => inlineFeedback().children.find((child) => child.textContent === '发给 Super Master 新建续跑单');
  await handoff().events.click();
  assert.match(inlineFeedback().textContent, /打开聊天失败/);
  chatFailed = false;
  await handoff().events.click();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /continuationOf: sm_previous\/order\n返工意见：保留公开 API\n只重做存储层。/);
});

function openSection(parent, label) {
  const details = parent.children.find((child) => child.children[0]?.textContent === label);
  assert.ok(details, label);
  details.open = true;
  details.events.toggle();
  return details;
}

test('human brief fallback uses contextual complete sentences, never raw verifier logs', () => {
  const cases = [
    [{ status: 'failed', error: 'Timed out after 2400s wo_machine a'.repeat(12) }, 'timeout_retry', 'chat_retry'],
    [{ escalationMeta: { blockerCategory: 'interactive_auth' } }, 'auth_or_credential', 'recheck'],
    [{ pendingHumanApproval: true }, 'approval_or_choice', 'approve'],
    [{ verificationStatus: 'escalated', verificationAttempts: 2 }, 'circuit_breaker', 'reject_rework'],
    [{ escalationMeta: { blockerCategory: 'host_offline_unreachable' } }, 'host_offline', 'chat_retry'],
    [{ escalationMeta: { blockerCategory: 'self_heal_exhausted' } }, 'manual_review', 'reject_rework'],
    [{ status: 'failed', verificationStatus: 'escalated', verificationAttempts: 1,
      escalationMeta: { reworkFailed: true } }, 'timeout_retry', 'chat_retry'],
    [{ status: 'completed', verificationStatus: 'escalated', verificationAttempts: 2,
      escalationMeta: { reworkFailed: true } }, 'timeout_retry', 'chat_retry'],
    [{ status: 'failed', verificationStatus: 'escalated', verificationAttempts: 1,
      verificationAlertPending: true }, 'timeout_retry', 'chat_retry'],
  ];
  for (const [order, kind, action] of cases) {
    const brief = context.DecisionInboxBrief(order);
    assert.equal(brief.decisionKind, kind);
    assert.equal(brief.recommendedAction, action);
    const server = buildDecisionBrief(order);
    assert.equal(server.decisionKind, brief.decisionKind, 'backend/frontend classify the same decision');
    assert.equal(server.recommendedAction, brief.recommendedAction, 'backend/frontend recommend the same action');
    for (const field of ['badgeLabel', 'whatHappened', 'whyNeedYou', 'whatToDo']) {
      assert.equal(typeof brief[field], 'string');
      assert.ok(brief[field].length > 2);
      assert.doesNotMatch(brief[field], /wo_|[a-f0-9]{7,40}|attempt|工单终态与交付核查/i);
    }
  }
});

test('focused inbox follows the backend bucket and never labels archived escalations as needing a decision', () => {
  const { list, inbox } = makeInbox();
  const base = { roomId: 'sm', workOrderId: 'failure', status: 'failed',
    verificationStatus: 'escalated', verificationAttempts: 1, escalationMeta: { reworkFailed: true } };
  for (const [patch, bucket, label] of [
    [{ bucket: 'needs_decision' }, 'needs_decision', '执行中断'],
    [{ bucket: 'completed_digest' }, 'completed_digest', '已归档'],
    [{ bucket: 'completed_digest', autoArchivedReason: 'superseded' }, 'completed_digest', '已由新任务接替'],
    [{ bucket: 'completed_digest', humanResolvedAt: 'resolved' }, 'completed_digest', '人工归档'],
    [{ bucket: 'in_flight', status: 'running' }, 'in_flight', '执行中'],
    [{ bucket: 'in_flight', triageState: 'needs_lead_triage' }, 'in_flight', '自治排障中'],
    [{ bucket: 'needs_decision', triageState: 'needs_lead_triage' }, 'in_flight', '自治排障中'],
  ]) {
    inbox.render([{ ...base, ...patch }], { focusWorkOrderId: base.workOrderId });
    assert.equal(inbox.selected, bucket);
    const card = list.children.find((child) => child.dataset.ledgerWoId === base.workOrderId);
    assert.ok(card);
    assert.match(card.children[0].children[1].textContent, new RegExp(label));
    const details = openSection(card, '查看详情');
    if (bucket !== 'needs_decision') assert.doesNotMatch(details.textContent, /为何需你拍板|需要拍板|需你介入/);
    else assert.match(details.textContent, /自动返工.*无法启动/);
  }
});

test('explicit stop and ordinary follow-up are not execution failure or rework', () => {
  const { list, inbox } = makeInbox();
  for (const [status, verificationStatus, bucket, expected, unrelated] of [
    ['failed', 'stopped', 'completed_digest', /验收已停止/, /执行失败/],
    ['running', 'pending_delivery', 'in_flight', /等待新的交付/, /返工/],
  ]) {
    const order = { roomId: 'sm', workOrderId: verificationStatus, status, verificationStatus, bucket };
    inbox.render([order], { focusWorkOrderId: order.workOrderId });
    const details = openSection(list.children[0], '查看详情');
    assert.match(details.textContent, expected);
    assert.doesNotMatch(details.textContent, unrelated);
  }
});

test('a later dispatch failure is not part of an older verifier round', () => {
  const { list, inbox } = makeInbox();
  const at = '2026-12-14T03:00:00Z';
  const review = '本轮说明还没有给出。';
  const failure = '后来无法启动返工。';
  inbox.render([{
    roomId: 'sm', workOrderId: 'rework-dispatch', status: 'failed', bucket: 'in_flight', triageState: 'needs_lead_triage',
    verificationStatus: 'needs_lead_triage', verifiedAt: at, verificationRunId: 'example-run',
    verificationEvidence: `${review}\n${failure}`,
    verificationHistory: [{ verdict: 'rejected', evidence: review, at, verificationRunId: 'example-run' }],
  }]);
  const acceptance = openSection(list.children[0], '查看详情');
  const rounds = acceptance.children.find((child) => child.className === 'inbox-review');
  assert.match(acceptance.children.find((child) => child.className === 'inbox-retained').textContent, new RegExp(failure));
  assert.doesNotMatch(rounds.textContent, new RegExp(failure));
});

test('retained evidence on a new delivery is not presented as the current round', () => {
  const { list, inbox } = makeInbox();
  const evidence = '上一版通过。';
  inbox.render([{
    roomId: 'sm', workOrderId: 'new-delivery', status: 'running', bucket: 'in_flight',
    verificationStatus: 'pending_delivery', verificationEvidence: evidence,
  }]);
  const acceptance = openSection(list.children[0], '查看详情');
  const retained = acceptance.children.find((child) => child.className === 'inbox-retained');
  assert.match(retained.textContent, /未确认.*属于哪一轮/);
  assert.match(retained.textContent, new RegExp(evidence));
  const raw = openSection(acceptance, '原始完整记录（含复制）');
  assert.match(raw.textContent, /留存验收说明上一版通过/);
  assert.doesNotMatch(raw.textContent, /当前验收说明/);
});

test('every backend decision brief is accepted intact by the browser projection', () => {
  for (const order of [
    { status: 'failed', error: 'Timed out after 2400s', targetDisplayName: '家里的 Copilot' },
    ...['interactive_auth', 'new_secret_or_credential', 'l3_human_approval',
      'host_offline_unreachable', 'self_heal_exhausted'].map((blockerCategory) => ({ escalationMeta: { blockerCategory } })),
    { status: 'completed', verificationStatus: 'escalated', verificationAttempts: 2 },
    { status: 'completed', pendingHumanApproval: true },
    { status: 'failed', verificationStatus: 'escalated', verificationAttempts: 1, escalationMeta: { reworkFailed: true } },
  ]) {
    const decisionBrief = buildDecisionBrief(order);
    const received = context.DecisionInboxBrief({ ...order, decisionBrief });
    assert.deepEqual(JSON.parse(JSON.stringify(received)), decisionBrief);
  }
});

test('counts and rendered projection exclude internal and all recovered sessions', () => {
  const orders = [
    { workOrderId: 'legacy_sm_verify_hidden', bucket: 'needs_decision' },
    { workOrderId: 'sm_verify_hidden', bucket: 'needs_decision' },
    { workOrderId: 'recovered_check', recoveredFromSession: true, title: '[验收] Internal', bucket: 'needs_decision' },
    { workOrderId: 'real', recoveredFromSession: true, title: 'User delivery', bucket: 'needs_decision' },
    { workOrderId: 'resolved', humanResolvedAt: 'now', bucket: 'needs_decision', status: 'failed' },
    { workOrderId: 'superseded', autoArchivedReason: 'superseded', supersededByWorkOrderId: 'new', bucket: 'needs_decision', status: 'failed' },
    { workOrderId: 'new', bucket: 'in_flight', status: 'running' },
    { workOrderId: 'triage', bucket: 'needs_decision', status: 'failed', triageState: 'needs_lead_triage' },
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(context.DecisionInboxCounts(orders))), {
    needsDecision: 0, inFlight: 2, completedDigest: 2, total: 4,
  });
});

test('untrusted or incomplete server briefs fall back to safe human text', () => {
  for (const decisionBrief of [
    { decisionKind: 'timeout_retry', whatHappened: 'wo_1234 failed' },
    { decisionKind: 'unknown', badgeLabel: '???' },
  ]) {
    const brief = context.DecisionInboxBrief({ status: 'failed', decisionBrief });
    assert.equal(brief.decisionKind, 'timeout_retry');
    assert.doesNotMatch(brief.whatHappened, /wo_/);
  }
});

test('release status distinguishes merged, deployed, and hostUpdated without inferring from CI or verification pass', () => {
  const ciOnlyOrder = {
    workOrderId: 'wo_ci_only',
    status: 'completed',
    verificationStatus: 'verified',
    ciPassed: true,
    summary: 'CI passed and PR opened.',
  };
  const normalized = normalizeReleaseStatus(ciOnlyOrder);
  assert.equal(normalized.merged.status, 'unconfirmed');
  assert.equal(normalized.deployed.status, 'unconfirmed');
  assert.equal(normalized.hostUpdated.status, 'unconfirmed');

  const stages = context.DecisionInboxReleaseStages({ ...ciOnlyOrder, releaseStatus: normalized });
  assert.deepEqual(
    JSON.parse(JSON.stringify(stages.map((s) => [s.key, s.status, s.label]))),
    [
      ['merged', 'unconfirmed', '合并：未确认'],
      ['deployed', 'unconfirmed', '部署：未确认'],
      ['hostUpdated', 'unconfirmed', '宿主更新：未确认'],
    ],
  );
});

test('release status renders verified evidence per stage and leaves missing stages unconfirmed in ledger cards', () => {
  const { list, inbox } = makeInbox();

  const partialOrder = {
    roomId: 'sm',
    workOrderId: 'wo_release_partial',
    title: 'Dual adapter release',
    status: 'completed',
    verificationStatus: 'verified',
    bucket: 'completed_digest',
    releaseEvidence: {
      merged: { status: 'confirmed', prNumber: 39, sha: 'abc123456789' },
      deployed: { status: 'confirmed', version: '0.2.73', commit: 'abc123456789' },
    },
  };
  const releaseStatus = normalizeReleaseStatus(partialOrder);
  assert.equal(releaseStatus.merged.status, 'confirmed');
  assert.equal(releaseStatus.deployed.status, 'confirmed');
  assert.equal(releaseStatus.hostUpdated.status, 'unconfirmed');

  inbox.render([{ ...partialOrder, releaseStatus }], { focusWorkOrderId: partialOrder.workOrderId });
  const card = list.children.find((child) => child.dataset.ledgerWoId === partialOrder.workOrderId);
  assert.ok(card);
  const details = openSection(card, '查看详情');
  assert.match(details.textContent, /合并：已合并部署：已部署宿主更新：未确认/);
  assert.doesNotMatch(details.textContent, /abc1234|0\.2\.73/);
  const sourceDetails = openSection(details, '原始完整记录（含复制）');
  assert.match(sourceDetails.textContent, /"prNumber": 39/);
  assert.match(sourceDetails.textContent, /"version": "0\.2\.73"/);
  assert.match(sourceDetails.textContent, /"sha": "abc123456789"/);

  const cloudOnly = normalizeReleaseStatus({
    releaseEvidence: { hostUpdated: { status: 'not_applicable' } },
  });
  assert.equal(cloudOnly.hostUpdated.status, 'not_applicable');
  const cloudStages = context.DecisionInboxReleaseStages({ status: 'completed', releaseStatus: cloudOnly });
  assert.equal(cloudStages[2].label, '宿主更新：无需更新');
});
test('in-flight elapsed labels separate since-created age from active execution time', () => {
  const { inbox } = makeInbox();
  const nowMs = Date.parse('2026-12-15T06:00:00Z');
  const threeHoursAgo = new Date(nowMs - 180 * 60_000).toISOString();
  const fiveMinsAgo = new Date(nowMs - 5 * 60_000).toISOString();

  // Long-waiting pending_delivery card must NOT show active run time
  const pendingDelivery = inbox.elapsed({
    bucket: 'in_flight', status: 'completed', verificationStatus: 'pending_delivery',
    createdAt: threeHoursAgo, startedAt: threeHoursAgo, updatedAt: fiveMinsAgo,
  }, nowMs);
  assert.match(pendingDelivery, /建单至今 180 分钟/);
  assert.doesNotMatch(pendingDelivery, /本轮执行耗时/);

  // Queued card must NOT show active run time
  const queued = inbox.elapsed({
    bucket: 'in_flight', status: 'queued',
    createdAt: threeHoursAgo, startedAt: threeHoursAgo, updatedAt: fiveMinsAgo,
  }, nowMs);
  assert.match(queued, /建单至今 180 分钟/);
  assert.doesNotMatch(queued, /本轮执行耗时/);

  // Old card that just started executing 5 minutes ago shows BOTH clearly separated
  const running = inbox.elapsed({
    bucket: 'in_flight', status: 'running',
    createdAt: threeHoursAgo, currentRunStartedAt: fiveMinsAgo, updatedAt: fiveMinsAgo,
  }, nowMs);
  assert.match(running, /建单至今 180 分钟/);
  assert.match(running, /本轮执行耗时 5 分钟/);
});

test('bulk cleanup shows candidate count, batch limit, and exclusion reasons before and after confirm', async () => {
  const confirmPrompts = [];
  const { list, browser } = makeInbox();
  const inbox = new browser.DecisionInbox({
    tabs: new (list.constructor)(),
    list,
    confirm: (msg) => { confirmPrompts.push(msg); return true; },
    api: async () => ({
      workOrders: [],
      resolvedCount: 100,
      alreadyResolvedCount: 2,
      remainingCount: 25,
      batchLimit: 100,
      excludedSummary: {
        total: 4, needsDecision: 2, inFlight: 1, escalatedProtected: 1, alreadyArchived: 0, otherCompleted: 1,
      },
    }),
    refresh: async () => {},
  });
  const orders = [
    ...Array.from({ length: 125 }, (_, i) => ({
      roomId: 'sm', workOrderId: `stale_${i}`, status: 'failed',
      bucket: 'completed_digest', autoArchivedReason: 'stale', staleEligible: true,
    })),
    { roomId: 'sm', workOrderId: 'dec_1', status: 'failed', bucket: 'needs_decision', staleEligible: false },
    { roomId: 'sm', workOrderId: 'dec_2', status: 'completed', bucket: 'needs_decision', verificationStatus: 'escalated', verificationAttempts: 2, staleEligible: false },
    { roomId: 'sm', workOrderId: 'run_1', status: 'running', bucket: 'in_flight', staleEligible: false },
    { roomId: 'sm', workOrderId: 'ok_1', status: 'completed', bucket: 'completed_digest', verificationStatus: 'verified', staleEligible: false },
  ];
  inbox.render(orders);
  assert.equal(list.children.some((child) => child.className === 'inbox-cleanup'), false,
    'Stale-only cleanup does not appear on the decision tab');
  inbox.selected = 'completed_digest';
  inbox.render(orders);
  const cleanupBar = list.children.find((child) => child.className === 'inbox-cleanup');
  assert.ok(cleanupBar, 'eligible history exposes cleanup in the digest');
  assert.match(cleanupBar.textContent, /可清理 125 条/);
  assert.match(cleanupBar.textContent, /不处理待拍板项/);

  await inbox.bulkResolve();
  assert.equal(confirmPrompts.length, 1);
  assert.match(confirmPrompts[0], /可清理候选：125 条/);
  assert.match(confirmPrompts[0], /单批上限 100 条/);
  assert.match(confirmPrompts[0], /本批预计处理 100 条/);
  assert.match(confirmPrompts[0], /未纳入 4 条/);
  assert.match(confirmPrompts[0], /待人工拍板 2/);
  assert.match(confirmPrompts[0], /活跃任务 1/);

  assert.match(inbox.bulkMessage, /已关闭 100 条历史项/);
  assert.match(inbox.bulkMessage, /另有 2 条此前已归档/);
  assert.match(inbox.bulkMessage, /剩余可清理 25 条/);
  assert.match(inbox.bulkMessage, /未纳入 4 条/);
  assert.match(inbox.bulkMessage, /待人工拍板 2/);
});

test('needs_lead_triage card renders concise status summary even when verificationEvidence is empty', () => {
  const { list, inbox } = makeInbox();
  inbox.render([{
    roomId: 'sm', workOrderId: 'triage_empty', title: '自治排障卡片空态测试',
    status: 'failed', bucket: 'in_flight', triageState: 'needs_lead_triage',
    verificationEvidence: '', triageReason: '',
    createdAt: '2026-12-15T05:00:00Z', updatedAt: '2026-12-15T05:10:00Z',
  }], { focusWorkOrderId: 'triage_empty' });
  const card = list.children.find((child) => child.dataset.ledgerWoId === 'triage_empty');
  assert.ok(card);
  const summary = card.children.find((child) => String(child.className || '').includes('inbox-triage-summary'));
  assert.ok(summary, 'empty needs_lead_triage card should render concise fallback summary');
  assert.match(summary.textContent, /系统正在后台自动排查异常原因/);
  const emptyNav = card.children.find((child) => child.className === 'sm-ledger-item-actions' && child.children.length === 0);
  assert.equal(emptyNav, undefined, 'empty navigation container should not be appended');
});

test('DecisionInbox surfaces localized mergeDispatch feedback on L3 approve without raw stale_review_base codes (#1419)', async () => {
  const fullSha = 'a'.repeat(40);
  const order = {
    roomId: 'sm',
    workOrderId: 'wo_l3_inbox',
    title: 'L3 PR #1376',
    status: 'completed',
    bucket: 'needs_decision',
    pendingHumanApproval: true,
    headSha: fullSha,
    updatedAt: '2026-12-31T01:00:00Z',
    humanDecisionVersion: 0,
    deliverySummary: { prNumber: 1376 },
  };
  let nextApiResult = {
    workOrder: { ...order, verificationStatus: 'verifying' },
    mergeDispatch: { dispatched: false, reason: 'stale_review_base', reverificationTriggered: true, verificationStatus: 'verifying' },
  };
  const { inbox, list, browser } = makeInbox({
    api: async () => nextApiResult,
    refresh: async () => {},
    onUpdate: () => {},
  });
  // Load shared HumanDecisionsFilters formatter as web/index.html does in browser runtime
  const filterSource = fs.readFileSync(new URL('../../web/human-decisions-filters.js', import.meta.url), 'utf8');
  vm.runInContext(filterSource, browser);
  inbox.render([order]);
  await inbox.decide(order, 'approve');
  assert.match(list.textContent, /目标分支已有新提交.*独立审校/);
  assert.equal(/stale_review_base/.test(list.textContent), false);
  assert.equal(inbox.messages.get('sm:wo_l3_inbox')?.error, false);

  nextApiResult = {
    workOrder: { ...order, verificationStatus: 'merged_externally' },
    mergeDispatch: { dispatched: false, reason: 'already_merged', reconciledExternalMerge: true },
  };
  await inbox.decide(order, 'approve');
  assert.match(list.textContent, /已在 GitHub 合并.*无需重复合并/);
  assert.equal(inbox.messages.get('sm:wo_l3_inbox')?.error, false);

  // Standalone fallback without HumanDecisionsFilters also never leaks raw reason codes
  delete browser.HumanDecisionsFilters;
  nextApiResult = {
    workOrder: { ...order, verificationStatus: 'pending_verification' },
    mergeDispatch: { dispatched: false, reason: 'stale_review_base' },
  };
  await inbox.decide(order, 'approve');
  assert.equal(/stale_review_base/.test(list.textContent), false);
  assert.equal(inbox.messages.get('sm:wo_l3_inbox')?.error, false);
});

