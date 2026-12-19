import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { processCopilotJsonlEvent } from '../src/runner.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import {
  createDeliveryLifecycleTracker,
  validateDeliveryLifecycleEvent,
} from '../../shared/deliveryLifecycle.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

test('shared bridge preserves compaction outcomes independently of native context proof', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-native-compaction-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stats = { count: 2, preCompactionTokens: 120000, postCompactionTokens: 38000 };
  for (const [adapterType, eligible, verified, reported, rejects] of [
    ['copilot-cli', true, true, true],
    ['copilot-cli', false, true, false],
    ['copilot-cli', true, false, true],
    ['copilot-cli', true, false, true, true],
    ['dsh', true, false, false],
  ]) {
    const messages = [];
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example', hostId: 'host-a', hostToken: 'test-token', adapterType,
      workspacesMap: { owner: root },
      runner: { async runTurn() {
        if (rejects) throw Object.assign(new Error('SDK turn stopped.'), { nativeCompaction: { failedCount: 1 } });
        return { text: 'Reply', ...(adapterType === 'copilot-cli' ? {
          nativeContext: verified, nativeCompaction: verified ? stats : { failedCount: 1 },
        } : {}) };
      } },
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/messages')) messages.push(JSON.parse(init.body));
        return { ok: true, status: 201, json: async () => ({}) };
      },
      logger: { info() {}, warn() {}, error() {} },
    });
    bridge.publishToSession = () => {};
    await bridge._runTurn({
      type: 'turn.start', sessionId: 'sm', turnId: 't_compact',
      payload: { isSuperMaster: true, nativeContextEligible: eligible, prompt: 'Continue', reportFailureToHub: true,
        member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' } },
    });
    assert.equal(messages.length, 1);
    if (rejects) assert.equal(messages[0].status, 'failed');
    assert.equal(messages[0].nativeContext, eligible && verified || undefined);
    assert.deepEqual(messages[0].nativeCompaction, reported ? (verified ? stats : { failedCount: 1 }) : undefined);
  }
});

test('Copilot runner: native display-only subagent lifecycle events strictly fail closed and never emit in_flight wait', () => {
  const observed = [];
  const state = { fullText: '', lastTransitionText: '', streamedMsgIds: new Set(), observedModel: '', sawToolRound: false };
  const tracker = createDeliveryLifecycleTracker({
    binding: { workOrderId: 'wo_1', turnId: 't_1', repo: 'cloga/web-agent-hub', prNumber: 90, headSha: SHA_A },
    onPersistWait: (payload) => observed.push(payload),
  });

  processCopilotJsonlEvent(
    { type: 'subagent.started', data: { agentId: 'critic-1', agentDisplayName: 'Critic' } },
    state,
    { onDelta() {}, onReset() {}, onTool() {}, onDeliveryLifecycle: (ev) => tracker.observe(ev) },
  );

  assert.equal(observed.length, 0, 'Display-only Copilot subagent must NOT persist in_flight wait');
  assert.equal(tracker.hasAuthoritativeEvents(), false);
  assert.equal(tracker.getSnapshot().rejectedSources[0]?.reason, 'copilot_subagent_display_only');
  assert.equal(tracker.buildTerminalDeliveryFields().deliveryState, 'has_result');
});

test('Copilot runner + bridge: authoritative delivery-bound Critic/CI lifecycle emits start/result/failure and fails closed on head drift or unverified scope', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-copilot-lifecycle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const postedMessages = [];
  const binding = {
    workOrderId: 'wo_90',
    turnId: 't_90',
    repo: 'cloga/web-agent-hub',
    prNumber: 90,
    headSha: SHA_A,
  };

  // Unverified Critic scope fails closed
  const badCritic = validateDeliveryLifecycleEvent({
    kind: 'critic',
    ref: 'critic-run-1',
    status: 'in_progress',
    source: { adapter: 'copilot-cli', channel: 'critic_hook', authoritative: true, deliveryBound: true, readOnlyScopeVerified: false },
    binding,
  }, binding);
  assert.equal(badCritic.accepted, false);
  assert.equal(badCritic.fallback, 'fail_closed');
  assert.equal(badCritic.reason, 'critic_scope_or_sha_unverified');

  // Head SHA drift fails closed
  const driftedCi = validateDeliveryLifecycleEvent({
    kind: 'ci',
    ref: 'ci-run-1',
    status: 'in_progress',
    source: { adapter: 'copilot-cli', channel: 'ci_hook', authoritative: true, deliveryBound: true, authoritativeCiSource: true },
    binding: { ...binding, headSha: SHA_B },
  }, binding);
  assert.equal(driftedCi.accepted, false);
  assert.equal(driftedCi.reason, 'head_sha_mismatch');

  // Authoritative delivery-bound start -> result via WebAgentHubBridge
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'copilot-host',
    hostToken: 'tok',
    adapterType: 'copilot-cli',
    workspacesMap: { owner: root },
    runTurnPreflightImpl: async () => ({ ok: true, githubTaskContext: null }),
    runner: {
      runTurn: async ({ onDeliveryLifecycle }) => {
        const startRes = onDeliveryLifecycle({
          kind: 'critic',
          ref: 'critic-run-90',
          status: 'in_progress',
          eventId: 'ev-critic-start',
          source: { adapter: 'copilot-cli', channel: 'critic_hook', authoritative: true, deliveryBound: true, readOnlyScopeVerified: true },
          binding,
        });
        assert.equal(startRes.accepted, true);
        const doneRes = onDeliveryLifecycle({
          kind: 'critic',
          ref: 'critic-run-90',
          status: 'completed',
          eventId: 'ev-critic-done',
          source: { adapter: 'copilot-cli', channel: 'critic_hook', authoritative: true, deliveryBound: true, readOnlyScopeVerified: true },
          binding,
        });
        assert.equal(doneRes.accepted, true);
        return { text: `Verified commit ${SHA_A}; tests passed.` };
      },
    },
    fetchImpl: async (url, init) => {
      if (String(url).includes('/messages')) {
        postedMessages.push(JSON.parse(init.body));
      }
      return { ok: true, status: 201, json: async () => ({ ok: true }) };
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  bridge.publishToSession = () => {};

  await bridge._runTurn({
    v: '1.0',
    type: 'turn.start',
    sessionId: 's_exec',
    turnId: 't_90',
    hostId: 'copilot-host',
    payload: {
      prompt: 'Run delivery.',
      workOrderId: 'wo_90',
      workOrderRoomId: 's_room',
      repo: 'cloga/web-agent-hub',
      prNumber: 90,
      headSha: SHA_A,
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    },
  });
  await new Promise((r) => setTimeout(r, 30));

  const waitMsg = postedMessages.find((m) => m.deliveryState === 'in_flight');
  assert.ok(waitMsg, 'Authoritative start must persist in_flight wait message');
  assert.equal(waitMsg.backgroundWait.kind, 'critic');
  assert.equal(waitMsg.deliveryBinding.headSha, SHA_A);

  const finalMsg = postedMessages.find((m) => m.deliveryState === 'has_result');
  assert.ok(finalMsg, 'Terminal completion must persist has_result with verifiedLifecycleResults');
  assert.equal(finalMsg.verifiedLifecycleResults.length, 1);
  assert.equal(finalMsg.deliveryBinding.prNumber, 90);
});

test('bridge persists failures with the same binding before and after runner setup', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-terminal-receipt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const receipts = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'worker',
    hostToken: 'fixture',
    workspacesBaseRoot: root,
    runner: { runTurn: async () => { throw Object.assign(new Error('Runner timed out'), { timedOut: true }); } },
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/messages')) receipts.push(JSON.parse(init.body));
      return { ok: true, status: 201, json: async () => ({}) };
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  bridge.publishToSession = () => {};
  const member = { memberId: 'owner', role: 'owner', workspaceKey: 'owner' };
  await bridge._runTurn({
    sessionId: 'work', turnId: 'append', payload: {
      member, prompt: 'Complete the work.', reportFailureToHub: true, requireWorkspacePath: true,
      workOrderId: 'wo', workOrderRoomId: 'room', workOrderAppendId: 'a', projectRepo: { repo: 'cloga/web-agent-hub' },
    },
  });
  await bridge._runTurn({
    sessionId: 'chat', turnId: 'request',
    payload: { member, prompt: 'Answer the question.', reportFailureToHub: true },
  });
  assert.deepEqual(receipts.map(({ role, status, deliveryState, deliveryBinding }) => ({
    role, status, deliveryState, deliveryBinding,
  })), [
    { role: 'system', status: 'failed', deliveryState: 'failed_or_timed_out', deliveryBinding: {
      workOrderId: 'wo', workOrderAppendId: 'a', roomId: 'room', sessionId: 'work', turnId: 'append', repo: 'cloga/web-agent-hub',
    } },
    { role: 'system', status: 'failed', deliveryState: 'timed_out', deliveryBinding: { sessionId: 'chat', turnId: 'request' } },
  ]);
});

test('bridge reuses the primary receipt key after ambiguous POSTs and does not complete a background wait', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-primary-receipt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const receipts = [];
  const events = [];
  let executed = 0;
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'worker',
    hostToken: 'fixture',
    workspacesBaseRoot: root,
    runTurnPreflightImpl: async () => ({ ok: true, githubTaskContext: null }),
    runner: { runTurn: async ({ turnId, hubTools }) => {
      executed += 1;
      await hubTools.find(({ name }) => name === 'submit_pr_ready').execute({
        prNumber: 42, headSha: SHA_A, riskTier: 'L2', passedChecks: ['api-unit'],
      });
      return turnId === 'waiting' ? {
        text: 'Waiting for CI.',
        deliveryLifecycle: {
          kind: 'ci', ref: 'ci-run', status: 'in_progress',
          source: { authoritative: true, deliveryBound: true, authoritativeCiSource: true },
          binding: { workOrderId: 'wo', turnId, headSha: SHA_A },
        },
      } : { text: 'Delivered.' };
    } },
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/messages')) {
        const receipt = JSON.parse(init.body);
        receipts.push(receipt);
        if (receipt.deliveryState === 'has_result') throw new Error('Connection lost after POST');
      }
      return { ok: true, status: 201, json: async () => ({}) };
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  const persist = bridge._persistMessageWithRetry.bind(bridge);
  t.mock.method(bridge, '_persistMessageWithRetry', (sessionId, body, options) =>
    persist(sessionId, body, { ...options, baseDelayMs: 0 }));
  bridge.publishToSession = (_sessionId, type, turnId, payload) => events.push({ type, turnId, payload });
  const start = (turnId) => ({
    type: 'turn.start', sessionId: 'work', turnId, hostId: 'worker', payload: {
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      prompt: 'Complete the work.', reportFailureToHub: true, workOrderId: 'wo', workOrderRoomId: 'room',
      verificationStrategy: 'hub_unified_premerge', projectRepo: { repo: 'sample/repo' },
    },
  });
  await bridge._runTurn(start('primary'));
  assert.deepEqual(receipts.map((receipt) => receipt.deliveryState),
    ['has_result', 'has_result', 'has_result', 'has_result', 'has_result', 'failed_or_timed_out']);
  assert.match(receipts[0].messageId, /^m_wm_[a-f0-9]{40}$/);
  assert.ok(receipts.every((receipt) => receipt.messageId === receipts[0].messageId));
  assert.ok(receipts.slice(0, -1).every((receipt) => receipt.deliveryEvidence?.headSha === SHA_A));
  assert.equal(receipts.at(-1).deliveryEvidence, undefined);

  await bridge._runTurn(start('waiting'));
  const waits = receipts.filter((receipt) => receipt.turnId === 'waiting');
  assert.ok(waits.length && waits.every((receipt) => receipt.deliveryState === 'in_flight' && !receipt.messageId && !receipt.status));
  assert.ok(waits.every((receipt) => !receipt.deliveryEvidence));
  assert.ok(!events.some((event) => event.turnId === 'waiting' && event.type === 'turn.done'));
  assert.ok(events.some((event) => event.turnId === 'waiting' && event.type === 'turn.state' && event.payload.active === false));

  const delayed = start('stopped');
  await bridge.handleEnvelope({ ...delayed, type: 'turn.cancel', payload: { reason: 'work_order_stop' } }, { fromHub: true });
  await bridge.handleEnvelope(delayed, { fromHub: true });
  assert.equal(executed, 2, 'A start arriving after its stop signal must not execute');
});
