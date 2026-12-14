import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const { buildDecisionBrief, normalizeReleaseStatus } = createRequire(import.meta.url)('../../api/src/lib/superMaster.js');
const source = fs.readFileSync(new URL('../../web/decision-inbox.js', import.meta.url), 'utf8');
const context = vm.createContext({});
vm.runInContext(source, context);

function makeInbox() {
  class Element {
    children = [];
    dataset = {};
    events = {};
    classList = { add() {} };
    set textContent(value) { this.text = value; this.children = []; }
    get textContent() { return this.text || this.children.map((child) => child.textContent).join(''); }
    append(...children) { this.children.push(...children); }
    setAttribute() {}
    querySelectorAll() { return []; }
    addEventListener(event, callback) { this.events[event] = callback; }
  }
  const browser = vm.createContext({ document: { createElement: () => new Element(), activeElement: null } });
  vm.runInContext(source, browser);
  const list = new Element();
  return { list, inbox: new browser.DecisionInbox({ tabs: new Element(), list }) };
}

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
    const details = openSection(card, '查看验收详情');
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
    const details = openSection(list.children[0], '查看验收详情');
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
  const acceptance = openSection(list.children[0], '查看验收详情');
  const rounds = acceptance.children.find((child) => child.children[0]?.textContent === '验收经过');
  assert.match(openSection(rounds, '阅读本单留存说明').textContent, new RegExp(failure));
  assert.doesNotMatch(openSection(rounds, '阅读最近一轮说明').textContent, new RegExp(failure));
});

test('retained evidence on a new delivery is not presented as the current round', () => {
  const { list, inbox } = makeInbox();
  const evidence = '上一版通过。';
  inbox.render([{
    roomId: 'sm', workOrderId: 'new-delivery', status: 'running', bucket: 'in_flight',
    verificationStatus: 'pending_delivery', verificationEvidence: evidence,
  }]);
  const acceptance = openSection(list.children[0], '查看验收详情');
  const rounds = acceptance.children.find((child) => child.children[0]?.textContent === '验收经过');
  assert.match(rounds.textContent, /未确认.*属于哪一轮/);
  assert.match(openSection(rounds, '阅读本单留存说明').textContent, new RegExp(evidence));
  const raw = openSection(acceptance, '查看验收原文');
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
  const details = openSection(card, '查看验收详情');
  assert.match(details.textContent, /合并：已合并部署：已部署宿主更新：未确认/);
  assert.doesNotMatch(details.textContent, /abc1234|0\.2\.73/);
  const sourceDetails = openSection(details, '查看验收原文');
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
