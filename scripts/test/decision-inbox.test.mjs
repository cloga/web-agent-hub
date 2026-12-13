import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const { buildDecisionBrief } = createRequire(import.meta.url)('../../api/src/lib/superMaster.js');
const source = fs.readFileSync(new URL('../../web/decision-inbox.js', import.meta.url), 'utf8');
const context = vm.createContext({});
vm.runInContext(source, context);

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
  class Element {
    children = [];
    dataset = {};
    classList = { add() {} };
    set textContent(value) { this.text = value; this.children = []; }
    get textContent() { return this.text || this.children.map((child) => child.textContent).join(''); }
    append(...children) { this.children.push(...children); }
    setAttribute() {}
    addEventListener() {}
  }
  const browser = vm.createContext({ document: { createElement: () => new Element(), activeElement: null } });
  vm.runInContext(source, browser);
  const tabs = new Element(), list = new Element();
  const inbox = new browser.DecisionInbox({ tabs, list });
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
    if (bucket !== 'needs_decision') assert.doesNotMatch(card.textContent, /为何需你拍板|需要拍板|需你介入/);
    else assert.match(card.textContent, /自动返工.*无法启动/);
  }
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
