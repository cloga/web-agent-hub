import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
  createTurnRunawayGuard,
  isCriticSubagentLabel,
  resolveRunawayBudgets,
} from '../../shared/runawayGuard.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { processCopilotJsonlEvent } from '../src/runner.mjs';

test('runawayGuard: resolves default budgets, env overrides, and 0-disables', () => {
  const defaults = resolveRunawayBudgets({ env: {} });
  assert.deepEqual(defaults, {
    toolCallWarn: 150,
    toolCallCap: 300,
    subagentStepWarn: 40,
    subagentStepCap: 80,
    criticSubagentStepWarn: 25,
    criticSubagentStepCap: 50,
    criticRoundWarn: 3,
    criticRoundCap: 0,
  });

  const custom = resolveRunawayBudgets({
    env: {
      HUB_TURN_TOOL_CALL_WARN: '0',
      HUB_TURN_TOOL_CALL_CAP: '12',
      HUB_CRITIC_SUBAGENT_STEP_WARN: '5',
      HUB_CRITIC_SUBAGENT_STEP_CAP: '10',
      HUB_SUBAGENT_STEP_WARN: '-4',
      HUB_SUBAGENT_STEP_CAP: 'not-a-number',
      HUB_CRITIC_ROUND_WARN: '2',
      HUB_CRITIC_ROUND_CAP: '4',
    },
  });
  assert.equal(custom.toolCallWarn, 0);
  assert.equal(custom.toolCallCap, 12);
  assert.equal(custom.criticSubagentStepWarn, 5);
  assert.equal(custom.criticSubagentStepCap, 10);
  assert.equal(custom.subagentStepWarn, 40);
  assert.equal(custom.subagentStepCap, 80);
  assert.equal(custom.criticRoundWarn, 2);
  assert.equal(custom.criticRoundCap, 4);
});

test('runawayGuard: ignores lifecycle tools, warns once, and breaches once at cap', () => {
  const warns = [];
  const breaches = [];
  const guard = createTurnRunawayGuard({
    toolCallWarn: 2,
    toolCallCap: 4,
    onWarn: (a) => warns.push(a),
    onBreach: (b) => breaches.push(b),
  });

  for (const name of ['report_intent', 'REPORT_INTENT', 'task_complete']) {
    assert.equal(guard.observeRootToolStart(name), null);
  }
  assert.equal(guard.snapshot().stats.rootToolCalls, 0);

  assert.equal(guard.observeRootToolStart('grep'), null);
  const w = guard.observeRootToolStart('view');
  assert.equal(w?.code, 'tool_call_warn');
  assert.equal(warns.length, 1);

  assert.equal(guard.observeRootToolStart('edit'), null);
  assert.equal(warns.length, 1);

  const b = guard.observeRootToolStart('powershell');
  assert.equal(b?.code, 'tool_call_cap');
  assert.equal(b?.severity, 'error');
  assert.equal(breaches.length, 1);
  assert.equal(guard.isBreached(), true);

  // Post-breach calls are no-ops.
  assert.equal(guard.observeRootToolStart('powershell'), null);
  assert.equal(breaches.length, 1);
});

test('runawayGuard: deduplicates repeated root tool start frames with the same callId (ACP pending -> in_progress)', async () => {
  const guard = createTurnRunawayGuard({ toolCallWarn: 2, toolCallCap: 3 });
  assert.equal(guard.observeRootToolStart('powershell', 'exec-1'), null);
  assert.equal(guard.observeRootToolStart('powershell', 'exec-1'), null);
  assert.equal(guard.observeRootToolStart('powershell', 'exec-1'), null);
  assert.equal(guard.snapshot().stats.rootToolCalls, 1);
  assert.equal(guard.isBreached(), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-runaway-acp-dedup-'));
  try {
    const persisted = [];
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test',
      hostId: 'host-acp',
      hostToken: 'secret-token',
      adapterType: 'copilot-cli',
      workspacesBaseRoot: tmpDir,
      runawayBudgets: { toolCallWarn: 2, toolCallCap: 3 },
      fetchImpl: async (url, init) => {
        if (String(url).includes('/messages')) persisted.push(JSON.parse(init.body));
        return { ok: true, status: 201, text: async () => JSON.stringify({ message: { messageId: 'm-acp' } }) };
      },
      runner: {
        async runTurn({ onTool }) {
          for (let i = 0; i < 5; i += 1) {
            onTool(`Running exec-1 update ${i}`, { id: 'exec-1', phase: 'start', name: 'powershell' });
          }
          onTool('Completed exec-1', { id: 'exec-1', phase: 'finish', name: 'powershell', success: true });
          return { text: 'Single long tool completed cleanly.' };
        },
      },
    });
    bridge.publishToSession = () => {};
    await bridge._runTurn({
      sessionId: 's-acp-dedup',
      turnId: 't-acp-dedup',
      payload: { prompt: 'Run long check', reportFailureToHub: true, executionMode: 'readonly' },
    });
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].status, 'completed');
    assert.equal(persisted[0].turnTelemetry?.runaway, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runawayGuard: applies stricter budgets to critic subagents and tracks repeated critic rounds', () => {
  assert.equal(isCriticSubagentLabel('critic-final'), true);
  assert.equal(isCriticSubagentLabel('code-review'), true);
  assert.equal(isCriticSubagentLabel('security-review'), true);
  assert.equal(isCriticSubagentLabel('explore'), false);

  const warns = [];
  const breaches = [];
  const guard = createTurnRunawayGuard({
    criticSubagentStepWarn: 2,
    criticSubagentStepCap: 4,
    subagentStepWarn: 5,
    subagentStepCap: 8,
    criticRoundWarn: 2,
    criticRoundCap: 0,
    onWarn: (a) => warns.push(a),
    onBreach: (b) => breaches.push(b),
  });

  // General subagent does not warn at step 2
  assert.equal(guard.observeSubagentEvent({ type: 'started', subId: 'g1', label: 'explore' }), null);
  assert.equal(guard.observeSubagentEvent({ type: 'step', subId: 'g1', label: 'explore', steps: 2 }), null);
  assert.equal(warns.length, 0);

  // Critic rounds 1..2 allowed, round 3 warns (> 2)
  assert.equal(guard.observeSubagentEvent({ type: 'started', subId: 'c1', label: 'critic-1' }), null);
  assert.equal(guard.observeSubagentEvent({ type: 'started', subId: 'c2', label: 'critic-2' }), null);
  const roundWarn = guard.observeSubagentEvent({ type: 'started', subId: 'c3', label: 'critic-final' });
  assert.equal(roundWarn?.code, 'critic_round_warn');
  assert.equal(roundWarn?.count, 3);

  // Critic step 2 warns, step 4 breaches
  const stepWarn = guard.observeSubagentEvent({ type: 'step', subId: 'c3', label: 'critic-final', steps: 2 });
  assert.equal(stepWarn?.code, 'critic_subagent_step_warn');
  const stepBreach = guard.observeSubagentEvent({ type: 'step', subId: 'c3', label: 'critic-final', steps: 4 });
  assert.equal(stepBreach?.code, 'critic_subagent_step_cap');
  assert.equal(breaches.length, 1);
  assert.equal(guard.snapshot().stats.criticRounds, 3);
  assert.equal(guard.snapshot().stats.maxCriticSubagentSteps, 4);
});

test('processCopilotJsonlEvent: reports every non-lifecycle subagent step unthrottled to onSubagentEvent', () => {
  const state = { fullText: '', streamedMsgIds: new Set(), errors: [] };
  const tools = [];
  const subEvents = [];
  const emit = (ev) => processCopilotJsonlEvent(ev, state, {
    onDelta: () => {},
    onTool: (label) => tools.push(label),
    onSubagentEvent: (event) => subEvents.push(event),
  });

  emit({ type: 'subagent.started', data: { agentId: 'sub-1', agentDisplayName: 'critic-final' } });
  // Lifecycle tool inside subagent must not increment step count
  emit({ type: 'tool.execution_start', agentId: 'sub-1', data: { toolName: 'report_intent' } });
  // Five rapid tool starts inside the 1.5s UI throttle window must ALL fire onSubagentEvent
  for (let i = 1; i <= 5; i += 1) {
    emit({ type: 'tool.execution_start', agentId: 'sub-1', data: { toolName: 'powershell', arguments: { command: `probe ${i}` } } });
  }
  emit({ type: 'subagent.completed', data: { agentId: 'sub-1', agentDisplayName: 'critic-final' } });

  assert.equal(subEvents[0].type, 'started');
  assert.equal(subEvents[0].label, 'critic-final');
  const stepEvents = subEvents.filter((e) => e.type === 'step');
  assert.deepEqual(stepEvents.map((e) => e.steps), [1, 2, 3, 4, 5]);
  assert.equal(subEvents.at(-1).type, 'completed');
  assert.equal(subEvents.at(-1).steps, 5);
  // UI hints remain throttled despite 5 rapid steps
  assert.ok(tools.length <= 3, `Expected throttled UI hints, got ${tools.length}`);
});

test('WebAgentHubBridge: warns without faking activity, replays alert on turn.state, and circuit-breaks spinning critic subagent', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-runaway-cop-'));
  try {
    const published = [];
    const persisted = [];
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test',
      hostId: 'host-cop',
      hostToken: 'secret-token',
      adapterType: 'copilot-cli',
      workspacesBaseRoot: tmpDir,
      runawayBudgets: {
        criticSubagentStepWarn: 2,
        criticSubagentStepCap: 3,
      },
      fetchImpl: async (url, init) => {
        if (String(url).includes('/messages')) {
          persisted.push(JSON.parse(init.body));
        }
        return { ok: true, status: 201, text: async () => JSON.stringify({ message: { messageId: 'm1' } }) };
      },
      runner: {
        async runTurn({ onDelta, onSubagentEvent, signal }) {
          onDelta('Partial analysis before runaway.');
          onSubagentEvent({ type: 'started', subId: 'sub-critic', label: 'critic-final' });
          onSubagentEvent({ type: 'step', subId: 'sub-critic', label: 'critic-final', steps: 1 });

          // Freeze lastActivityAt in the past to verify warning emits with recordActivity: false.
          const running = bridge.activeSessionTurns.get('s-runaway');
          const frozenAt = Date.now() - 120000;
          running.lastActivityAt = frozenAt;
          bridge.activeTurns.get('t-runaway').lastActivityAt = frozenAt;

          onSubagentEvent({ type: 'step', subId: 'sub-critic', label: 'critic-final', steps: 2 });
          assert.equal(running.lastActivityAt, frozenAt, 'warning must not refresh lastActivityAt');

          // Reconnect snapshot must include active runawayAlert.
          bridge._publishActiveTurnStates('s-runaway');

          // Step 3 trips the circuit breaker.
          onSubagentEvent({ type: 'step', subId: 'sub-critic', label: 'critic-final', steps: 3 });
          assert.equal(signal.aborted, true);
          assert.equal(signal.reason?.code, 'TURN_RUNAWAY_BREACH');
          const err = signal.reason;
          err.partialText = 'Partial analysis before runaway.';
          err.externalSessionId = 'ext-sid-123';
          throw err;
        },
      },
    });
    bridge.publishToSession = (sessionId, type, turnId, payload) => {
      published.push({ sessionId, type, turnId, payload });
    };

    await bridge._runTurn({
      sessionId: 's-runaway',
      turnId: 't-runaway',
      payload: {
        prompt: 'Review PR #1170',
        reportFailureToHub: true,
        executionMode: 'readonly',
      },
    });

    const warnTool = published.find((e) => e.type === 'turn.tool' && e.payload?.runawayAlert?.code === 'critic_subagent_step_warn');
    assert.ok(warnTool, 'warning turn.tool emitted');
    const stateSnap = published.find((e) => e.type === 'turn.state' && e.payload?.runawayAlert?.code === 'critic_subagent_step_warn');
    assert.ok(stateSnap, 'reconnect turn.state preserves runawayAlert');
    const errEvent = published.find((e) => e.type === 'turn.error');
    assert.equal(errEvent?.payload?.runawayAlert?.code, 'critic_subagent_step_cap');
    assert.equal(errEvent?.payload?.timedOut, false);
    assert.equal(errEvent?.payload?.externalSessionId, 'ext-sid-123');
    assert.equal(errEvent?.payload?.turnTelemetry?.runaway?.breach?.code, 'critic_subagent_step_cap');

    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].status, 'failed');
    assert.equal(persisted[0].externalSessionId, 'ext-sid-123');
    assert.match(persisted[0].content, /Partial analysis before runaway\./);
    assert.match(persisted[0].content, /运行预算熔断/);
    assert.equal(persisted[0].turnTelemetry?.runaway?.breach?.code, 'critic_subagent_step_cap');
    assert.equal(persisted[0].turnTelemetry?.runaway?.stats?.maxCriticSubagentSteps, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WebAgentHubBridge: attaches runaway warning telemetry even when turn finishes below circuit-breaker cap', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-runaway-warn-'));
  try {
    const persisted = [];
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test',
      hostId: 'host-cop',
      hostToken: 'secret-token',
      adapterType: 'copilot-cli',
      workspacesBaseRoot: tmpDir,
      runawayBudgets: {
        toolCallWarn: 2,
        toolCallCap: 5,
      },
      fetchImpl: async (url, init) => {
        if (String(url).includes('/messages')) {
          persisted.push(JSON.parse(init.body));
        }
        return { ok: true, status: 201, text: async () => JSON.stringify({ message: { messageId: 'm-ok' } }) };
      },
      runner: {
        async runTurn({ onTool }) {
          onTool('Reading file 1', { id: 'c1', phase: 'start', name: 'view' });
          onTool('Reading file 2', { id: 'c2', phase: 'start', name: 'grep' });
          return { text: 'Completed cleanly after warning.' };
        },
      },
    });
    bridge.publishToSession = () => {};

    await bridge._runTurn({
      sessionId: 's-warn-ok',
      turnId: 't-warn-ok',
      payload: {
        prompt: 'Check status',
        reportFailureToHub: true,
        executionMode: 'readonly',
      },
    });

    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].status, 'completed');
    assert.equal(persisted[0].turnTelemetry?.runaway?.breach, null);
    assert.equal(persisted[0].turnTelemetry?.runaway?.latestAlert?.code, 'tool_call_warn');
    assert.equal(persisted[0].turnTelemetry?.runaway?.stats?.rootToolCalls, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
