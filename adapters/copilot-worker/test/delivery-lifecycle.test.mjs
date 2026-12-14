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
    workspacesBaseRoot: root,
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
