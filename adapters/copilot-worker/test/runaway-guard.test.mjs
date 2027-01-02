import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
  SUBAGENT_ROLES,
  classifySubagentRole,
  createTurnRunawayGuard,
  fingerprintRunawayArgs,
  fingerprintRunawayOutcome,
  isCriticSubagentLabel,
  resolveRunawayBudgets,
} from '../../shared/runawayGuard.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { processCopilotJsonlEvent } from '../src/runner.mjs';

test('runawayGuard: resolves default budgets, env overrides, and 0-disables', () => {
  const defaults = resolveRunawayBudgets({ env: {} });
  assert.deepEqual(defaults, {
    toolCallWarn: 150,
    toolCallCap: 0,
    subagentStepWarn: 80,
    subagentStepCap: 0,
    criticSubagentStepWarn: 60,
    criticSubagentStepCap: 0,
    exploreSubagentStepWarn: 50,
    exploreSubagentStepCap: 0,
    implementationSubagentStepWarn: 120,
    implementationSubagentStepCap: 0,
    criticRoundWarn: 3,
    criticRoundCap: 0,
    progressLeaseWindow: 50,
    progressLeaseMaxZeroWindows: 3,
    convergenceWindowLimit: 3,
  });

  const custom = resolveRunawayBudgets({
    env: {
      HUB_TURN_TOOL_CALL_WARN: '0',
      HUB_TURN_TOOL_CALL_CAP: '12',
      HUB_CRITIC_SUBAGENT_STEP_WARN: '5',
      HUB_CRITIC_SUBAGENT_STEP_CAP: '10',
      HUB_EXPLORE_SUBAGENT_STEP_WARN: '35',
      HUB_EXPLORE_SUBAGENT_STEP_CAP: '70',
      HUB_IMPLEMENTATION_SUBAGENT_STEP_WARN: '140',
      HUB_IMPLEMENTATION_SUBAGENT_STEP_CAP: '200',
      HUB_SUBAGENT_STEP_WARN: '-4',
      HUB_SUBAGENT_STEP_CAP: 'not-a-number',
      HUB_CRITIC_ROUND_WARN: '2',
      HUB_CRITIC_ROUND_CAP: '4',
      HUB_PROGRESS_LEASE_WINDOW: '20',
      HUB_PROGRESS_LEASE_MAX_ZERO_WINDOWS: '4',
      HUB_CONVERGENCE_WINDOW_LIMIT: '0',
    },
  });
  assert.equal(custom.toolCallWarn, 0);
  assert.equal(custom.toolCallCap, 12);
  assert.equal(custom.criticSubagentStepWarn, 5);
  assert.equal(custom.criticSubagentStepCap, 10);
  assert.equal(custom.exploreSubagentStepWarn, 35);
  assert.equal(custom.exploreSubagentStepCap, 70);
  assert.equal(custom.implementationSubagentStepWarn, 140);
  assert.equal(custom.implementationSubagentStepCap, 200);
  assert.equal(custom.subagentStepWarn, 80);
  assert.equal(custom.subagentStepCap, 0);
  assert.equal(custom.criticRoundWarn, 2);
  assert.equal(custom.criticRoundCap, 4);
  assert.equal(custom.progressLeaseWindow, 20);
  assert.equal(custom.progressLeaseMaxZeroWindows, 4);
  assert.equal(custom.convergenceWindowLimit, 0);
});

test('runawayGuard: default budgets emit soft warnings without hard-capping productive long turns or subagents', () => {
  const warns = [];
  const breaches = [];
  const guard = createTurnRunawayGuard({
    env: {},
    onWarn: (a) => warns.push(a),
    onBreach: (b) => breaches.push(b),
  });

  for (let i = 1; i <= 350; i += 1) {
    const id = `root-${i}`;
    guard.observeRootToolStart('view', id, fingerprintRunawayArgs({ path: `src/file-${i}.mjs` }));
    guard.observeToolFinish({ callId: id, ...fingerprintRunawayOutcome(true, `content-${i}`) });
    if (i % 40 === 0) guard.observeProgress({ kind: 'file_change', hash: `h-${i}` });
  }
  for (let i = 1; i <= 220; i += 1) {
    const genId = `gen-${i}`;
    guard.observeSubagentEvent({
      type: 'step', subId: 'sub-gen', label: 'explore', steps: i, toolName: 'view',
      callId: genId, argsHash: fingerprintRunawayArgs({ path: `gen-${i}` }),
    });
    guard.observeSubagentEvent({
      type: 'tool_finish', subId: 'sub-gen', callId: genId,
      ...fingerprintRunawayOutcome(true, `gen-out-${i}`),
    });
    if (i % 40 === 0) guard.observeProgress({ kind: 'file_change', hash: `gh-${i}`, subId: 'sub-gen' });
  }
  for (let i = 1; i <= 180; i += 1) {
    const critId = `crit-${i}`;
    guard.observeSubagentEvent({
      type: 'step', subId: 'sub-crit', label: 'critic', steps: i, toolName: 'view',
      callId: critId, argsHash: fingerprintRunawayArgs({ path: `crit-${i}` }),
    });
    guard.observeSubagentEvent({
      type: 'tool_finish', subId: 'sub-crit', callId: critId,
      ...fingerprintRunawayOutcome(true, `crit-out-${i}`),
    });
    if (i % 40 === 0) guard.observeProgress({ kind: 'file_change', hash: `ch-${i}`, subId: 'sub-crit' });
  }

  assert.deepEqual(
    warns.map((w) => w.code),
    ['tool_call_progress_info', 'subagent_step_progress_info', 'critic_subagent_step_progress_info'],
  );
  assert.ok(warns.every((w) => w.severity === 'info' && w.stage === 'progress_info' && w.leaseRenewals > 0));
  assert.equal(guard.takePendingNudge(), undefined);
  assert.equal(guard.takePendingNudge('sub-gen'), undefined);
  assert.equal(guard.takePendingNudge('sub-crit'), undefined);
  assert.equal(breaches.length, 0);
  assert.equal(guard.isBreached(), false);
  assert.equal(guard.denyToolForWrapup('view', 'after-350'), undefined);
});

test('runawayGuard: ignores lifecycle tools during counting and wrap-up, and breaches once after grace', () => {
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

  const wrapup = guard.observeRootToolStart('powershell');
  assert.equal(wrapup?.code, 'tool_call_cap_wrapup');
  assert.equal(wrapup?.severity, 'warning');
  assert.equal(guard.isBreached(), false);
  assert.match(guard.takePendingNudge(), /Return your final summary/);
  assert.equal(guard.takePendingNudge(), undefined);
  assert.equal(guard.denyToolForWrapup('task_complete'), undefined);
  assert.match(guard.denyToolForWrapup('view', 'denied-1'), /Stop calling/);
  // A fallback event for the same denied call must not spend a second allowance.
  guard.observeRootToolStart('view', 'denied-1');
  assert.match(guard.denyToolForWrapup('edit', 'denied-2'), /Stop calling/);
  assert.equal(guard.isBreached(), false);
  assert.match(guard.denyToolForWrapup('grep', 'denied-3'), /Stop calling/);
  assert.equal(breaches[0]?.code, 'tool_call_cap');
  assert.equal(breaches[0]?.severity, 'error');
  assert.equal(breaches.length, 1);
  assert.equal(guard.isBreached(), true);

  // Post-breach calls are no-ops.
  assert.equal(guard.observeRootToolStart('powershell'), null);
  assert.equal(breaches.length, 1);
});

function record(guard, id, { name = 'view', args, result = 'same content', error, subId, steps } = {}) {
  const argsHash = fingerprintRunawayArgs(args);
  const finish = { callId: id, ...fingerprintRunawayOutcome(!error, result, error) };
  if (subId) {
    guard.observeSubagentEvent({ type: 'step', subId, label: 'critic', steps, toolName: name, callId: id, argsHash });
    return guard.observeSubagentEvent({ type: 'tool_finish', subId, ...finish });
  }
  guard.observeRootToolStart(name, id, argsHash);
  return guard.observeToolFinish(finish);
}

test('runawayGuard: normalized action errors nudge at 3, wrap at 5, and abort only after continued attempts', () => {
  const nudges = [];
  const guard = createTurnRunawayGuard({ env: {}, onNudge: (alert) => nudges.push(alert) });
  for (let i = 1; i <= 5; i += 1) {
    const args = i % 2 ? { path: 'private/token', range: { from: 1 }, requestId: i }
      : JSON.stringify({ timestamp: i, range: { from: 1 }, path: 'private/token' });
    record(guard, `call-${i}`, { name: i % 2 ? 'VIEW' : ' view ', args, error: 'private diagnostic' });
    if (i === 3) {
      assert.match(guard.takePendingNudge(), /Try a different approach/);
      assert.equal(guard.takePendingNudge(), undefined);
    }
    if (i === 4) assert.equal(guard.takePendingNudge(), undefined);
    assert.equal(guard.isBreached(), false);
  }
  assert.deepEqual(nudges.map(({ code }) => code), ['doom_loop_action_error_nudge', 'doom_loop_action_error_wrapup']);
  assert.match(guard.takePendingNudge(), /structured verdict/);
  for (let i = 6; i <= 8; i += 1) guard.observeRootToolStart('view', `call-${i}`);
  assert.equal(guard.getBreach()?.code, 'doom_loop_action_error_abort');
  assert.doesNotMatch(JSON.stringify(guard.snapshot()), /private|call-|\b[0-9a-f]{64}\b/);
});

for (const period of [1, 2, 3, 4]) {
  test(`runawayGuard: period ${period} nudges at 3 observations/cycles and wraps at 4`, () => {
    const guard = createTurnRunawayGuard({ env: {} });
    const stem = period === 1 ? 'doom_loop_identical_observation' : 'doom_loop_periodic_cycle';
    for (let i = 0; i < period * 4; i += 1) {
      const step = i % period;
      const alert = record(guard, `call-${i}`, { args: { path: `file-${step}` }, result: `output-${step}` });
      if (i === period * 3 - 1) assert.equal(alert?.code, `${stem}_nudge`);
      else if (i === period * 4 - 1) assert.equal(alert?.code, `${stem}_wrapup`);
      else assert.equal(alert, null);
    }
    assert.equal(guard.isBreached(), false);
  });
}

test('runawayGuard: productive critic steps, distinct inputs and evolving diagnostics are not loops', () => {
  const guard = createTurnRunawayGuard({ env: {} });
  for (let i = 1; i <= 70; i += 1) {
    record(guard, `critic-${i}`, { subId: 'c1', steps: i, args: { path: `file-${i}` }, error: 'same diagnostic' });
    record(guard, `range-${i}`, { args: { path: 'same-file', start: i, end: i + 1 } });
  }
  for (let i = 1; i <= 6; i += 1) {
    record(guard, `query-${i}`, { name: 'grep', args: { query: `query-${i}` }, error: 'not found' });
    record(guard, `too-large-${i}`, { args: { path: `${'a'.repeat(40_000)}${i}` }, error: 'not found' });
  }
  for (let i = 1; i <= 6; i += 1) record(guard, `error-${i}`, { args: {}, error: `new diagnostic ${i}` });
  for (let i = 1; i <= 6; i += 1) record(guard, `progress-${i}`, { args: {}, result: `updated output ${i}` });
  assert.equal(guard.snapshot().stats.maxCriticSubagentSteps, 70);
  assert.deepEqual(guard.snapshot().alerts.map(({ code }) => code), ['critic_subagent_step_warn']);
  assert.equal(guard.isBreached(), false);
});

test('runawayGuard: root and subagent signatures are independent; missing inputs can use a specific error', () => {
  const guard = createTurnRunawayGuard({ env: {} });
  const sharedTool = { error: 'concrete failure' };
  for (let i = 1; i <= 2; i += 1) {
    record(guard, `id-${i}`, sharedTool);
    record(guard, `id-${i}`, { ...sharedTool, subId: 'c1', steps: i });
    record(guard, `id-${i}`, { ...sharedTool, subId: 'c2', steps: i });
  }
  assert.equal(guard.getLatestAlert(), null);
  assert.equal(record(guard, 'id-3', { ...sharedTool, subId: 'c1', steps: 3 })?.code, 'doom_loop_action_error_nudge');
  assert.equal(guard.takePendingNudge(), undefined);
  assert.match(guard.takePendingNudge('c1'), /same|同一错误/);
  assert.equal(guard.takePendingNudge('c2'), undefined);
});

test('runawayGuard: out-of-order results cannot exhaust the nudge in the same tool batch', () => {
  const guard = createTurnRunawayGuard({ env: {} });
  const argsHash = fingerprintRunawayArgs({ path: 'x' });
  const outcome = fingerprintRunawayOutcome(true, 'unchanged');
  for (const id of ['a', 'b', 'c', 'd']) guard.observeRootToolStart('view', id, argsHash);
  for (const id of ['d', 'b', 'c', 'a', 'a']) guard.observeToolFinish({ callId: id, ...outcome });
  assert.equal(guard.getLatestAlert()?.code, 'doom_loop_identical_observation_nudge');
  assert.match(guard.takePendingNudge(), /Try a different approach/);
  record(guard, 'e', { args: { path: 'x' }, result: 'unchanged' });
  assert.equal(guard.getLatestAlert()?.code, 'doom_loop_identical_observation_wrapup');
});

test('runawayGuard: time spent completing the verdict does not abort; renewed activity after grace does', () => {
  let time = 0;
  const guard = createTurnRunawayGuard({ env: {}, toolCallCap: 1, now: () => time });
  guard.observeRootToolStart('view', 'a');
  time += 60_000;
  assert.equal(guard.denyToolForWrapup('report_intent'), undefined);
  assert.equal(guard.denyToolForWrapup('task_complete'), undefined);
  assert.equal(guard.isBreached(), false);
  guard.observeRootToolStart('grep', 'b');
  assert.equal(guard.isBreached(), true);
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

  // Critic step 2 warns, step 4 asks for a clean finish.
  const stepWarn = guard.observeSubagentEvent({ type: 'step', subId: 'c3', label: 'critic-final', steps: 2 });
  assert.equal(stepWarn?.code, 'critic_subagent_step_warn');
  const stepBreach = guard.observeSubagentEvent({ type: 'step', subId: 'c3', label: 'critic-final', steps: 4 });
  assert.equal(stepBreach?.code, 'critic_subagent_step_cap_wrapup');
  assert.equal(breaches.length, 0);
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
    const data = { toolCallId: `step-${i}`, toolName: 'powershell', arguments: { command: `private probe ${i}` } };
    emit({ type: 'tool.execution_start', agentId: 'sub-1', data });
    emit({ type: 'tool.execution_start', agentId: 'sub-1', data });
    emit({ type: 'tool.execution_complete', agentId: 'sub-1',
      data: { toolCallId: data.toolCallId, success: true, result: { content: 'private result' } } });
  }
  emit({ type: 'subagent.completed', data: { agentId: 'sub-1', agentDisplayName: 'critic-final' } });

  assert.equal(subEvents[0].type, 'started');
  assert.equal(subEvents[0].label, 'critic-final');
  const stepEvents = subEvents.filter((e) => e.type === 'step');
  assert.deepEqual(stepEvents.map((e) => e.steps), [1, 2, 3, 4, 5]);
  const finishes = subEvents.filter((e) => e.type === 'tool_finish');
  assert.deepEqual(finishes.map((e) => e.callId), stepEvents.map((e) => e.callId));
  assert.equal(new Set(stepEvents.map((e) => e.argsHash)).size, 5);
  assert.equal(new Set(finishes.map((e) => e.outcomeHash)).size, 1);
  assert.ok(finishes.every((e) => e.subId === 'sub-1' && e.outcomeKind === 'success' && e.outcomeHash));
  assert.doesNotMatch(JSON.stringify(subEvents), /private/);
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

          // Step 3 gives the model a grace window before continued work trips the breaker.
          onSubagentEvent({ type: 'step', subId: 'sub-critic', label: 'critic-final', steps: 3 });
          assert.equal(signal.aborted, false);
          for (let steps = 4; steps <= 6; steps += 1) {
            onSubagentEvent({ type: 'step', subId: 'sub-critic', label: 'critic-final', steps });
          }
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
        isRoom: true,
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

test('WebAgentHubBridge: uses root fingerprints and persists loop wrap-up without failing the final response', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-runaway-warn-'));
  try {
    const persisted = [];
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test',
      hostId: 'host-cop',
      hostToken: 'secret-token',
      adapterType: 'copilot-cli',
      workspacesBaseRoot: tmpDir,
      runawayBudgets: { toolCallWarn: 0, toolCallCap: 0 },
      fetchImpl: async (url, init) => {
        if (String(url).includes('/messages')) {
          persisted.push(JSON.parse(init.body));
        }
        return { ok: true, status: 201, text: async () => JSON.stringify({ message: { messageId: 'm-ok' } }) };
      },
      runner: {
        async runTurn({ onTool }) {
          for (let i = 1; i <= 4; i += 1) {
            const id = `c${i}`;
            onTool('Reading a file', { id, phase: 'start', name: 'view',
              runaway: { argsHash: fingerprintRunawayArgs({ path: 'private-path' }) } });
            onTool('Read complete', { id, phase: 'finish', name: 'view', success: true,
              runaway: fingerprintRunawayOutcome(true, 'private file data') });
          }
          return { text: 'Completed cleanly during wrap-up.' };
        },
      },
    });
    bridge.publishToSession = () => {};

    await bridge._runTurn({
      sessionId: 's-warn-ok',
      turnId: 't-warn-ok',
      payload: {
        isRoom: true,
        prompt: 'Check status',
        reportFailureToHub: true,
        executionMode: 'readonly',
      },
    });

    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].status, 'completed');
    assert.equal(persisted[0].turnTelemetry?.runaway?.breach, null);
    assert.equal(persisted[0].turnTelemetry?.runaway?.latestAlert?.code, 'doom_loop_identical_observation_wrapup');
    assert.equal(persisted[0].turnTelemetry?.runaway?.stats?.rootToolCalls, 4);
    assert.doesNotMatch(JSON.stringify(persisted), /private|\b[0-9a-f]{64}\b/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runawayGuard: progress lease renews on objective progress and emits soft-brake checkpoint after zero-progress windows', () => {
  const alerts = [];
  const guard = createTurnRunawayGuard({
    env: {},
    toolCallWarn: 0,
    toolCallCap: 0,
    progressLeaseWindow: 4,
    progressLeaseMaxZeroWindows: 3,
    onWarn: (a) => alerts.push(a),
  });

  // Productive multi-step task: 3 reads + 1 distinct edit repeated 5 times (20 calls > 4 * 3) must keep renewing lease.
  for (let round = 1; round <= 5; round += 1) {
    for (let step = 1; step <= 3; step += 1) {
      const id = `r-${round}-${step}`;
      guard.observeRootToolStart('view', id, fingerprintRunawayArgs({ path: `src/f-${round}-${step}.mjs` }));
      guard.observeToolFinish({
        callId: id,
        toolName: 'view',
        ...fingerprintRunawayOutcome(true, `content-${round}-${step}`, undefined, { toolName: 'view' }),
      });
    }
    const editId = `e-${round}`;
    guard.observeRootToolStart('edit', editId, fingerprintRunawayArgs({ path: `src/f-${round}.mjs`, change: round }));
    guard.observeToolFinish({
      callId: editId,
      toolName: 'edit',
      ...fingerprintRunawayOutcome(true, `updated-${round}`, undefined, { toolName: 'edit' }),
    });
  }
  assert.equal(alerts.length, 0);
  assert.equal(guard.snapshot().stats.leaseRenewals, 5);
  assert.equal(guard.isBreached(), false);

  // Now stall for 3 consecutive windows (12 zero-progress reads).
  for (let i = 1; i <= 12; i += 1) {
    const id = `stall-${i}`;
    guard.observeRootToolStart('view', id, fingerprintRunawayArgs({ path: `stall-${i}.mjs` }));
    guard.observeToolFinish({
      callId: id,
      toolName: 'view',
      ...fingerprintRunawayOutcome(true, `stall-content-${i}`, undefined, { toolName: 'view' }),
    });
  }
  assert.deepEqual(alerts.map((a) => a.code), ['progress_lease_nudge', 'progress_lease_wrapup']);
  const checkpointAlert = alerts[1];
  assert.equal(checkpointAlert.stage, 'wrapup');
  assert.equal(checkpointAlert.checkpoint?.reason, 'progress_lease');
  assert.equal(checkpointAlert.checkpoint?.action, 'commit_incremental_and_report_blocker');
  assert.match(guard.takePendingNudge(), /Soft-brake checkpoint reached/);
  assert.equal(guard.isBreached(), false);

  // Continued work past wrap-up grace hard-trips with progress_lease_abort.
  for (let i = 1; i <= 3; i += 1) {
    assert.match(guard.denyToolForWrapup('grep', `post-${i}`), /Soft-brake checkpoint reached/);
  }
  assert.equal(guard.isBreached(), true);
  assert.equal(guard.getBreach()?.code, 'progress_lease_abort');
  assert.equal(guard.snapshot().stats.checkpointsEmitted, 1);
  assert.doesNotMatch(JSON.stringify(guard.snapshot()), /\b[0-9a-f]{64}\b/);
});

test('runawayGuard: monotonic convergence detects non-converging rework loops and rewards decreasing failures', () => {
  const alerts = [];
  const guard = createTurnRunawayGuard({
    env: {},
    toolCallWarn: 0,
    toolCallCap: 0,
    progressLeaseWindow: 0,
    convergenceWindowLimit: 3,
    onWarn: (a) => alerts.push(a),
  });

  const runTest = (id, output, success = false) => {
    guard.observeRootToolStart('powershell', id, fingerprintRunawayArgs({ command: `npm test -- ${id}` }));
    return guard.observeToolFinish({
      callId: id,
      toolName: 'powershell',
      ...fingerprintRunawayOutcome(success, output, success ? undefined : output, { toolName: 'powershell' }),
    });
  };

  // Decreasing failures (5 -> 3 -> 1) are converging and renew lease without warning.
  const largePrefix = `${'x'.repeat(35_000)}\n`;
  assert.equal(runTest('t1', `${largePrefix}AssertionError: secret expected 1\nℹ fail 5`), null);
  assert.equal(runTest('t2', `${largePrefix}AssertionError: secret expected 1\nℹ fail 3`), null);
  assert.equal(runTest('t3', `${largePrefix}AssertionError: secret expected 1\nℹ fail 1`), null);
  assert.equal(alerts.length, 0);
  assert.equal(guard.snapshot().stats.leaseRenewals, 2);

  // Passing run resets convergence cleanly.
  assert.equal(runTest('t4', 'ℹ pass 12\nℹ fail 0', true), null);
  assert.equal(guard.snapshot().stats.leaseRenewals, 3);

  // Non-converging rework: edit + same failure fingerprint with non-decreasing failure count (2 -> 2 -> 3).
  for (let i = 1; i <= 3; i += 1) {
    const editId = `rework-edit-${i}`;
    guard.observeRootToolStart('edit', editId, fingerprintRunawayArgs({ path: 'src/a.mjs', attempt: i }));
    guard.observeToolFinish({
      callId: editId,
      toolName: 'edit',
      ...fingerprintRunawayOutcome(true, `edited-${i}`, undefined, { toolName: 'edit' }),
    });
    const failCount = i === 3 ? 3 : 2;
    runTest(`rework-test-${i}`, `2026-12-21T12:00:0${i}Z 12${i}ms\nTypeError: private cannot read x\n${failCount} failed`);
  }

  assert.deepEqual(alerts.map((a) => a.code), ['non_converging_rework_nudge', 'non_converging_rework_wrapup']);
  assert.equal(alerts[1].checkpoint?.reason, 'non_converging_rework');
  assert.match(guard.takePendingNudge(), /Soft-brake checkpoint reached/);
  assert.equal(guard.isBreached(), false);

  for (let i = 1; i <= 3; i += 1) {
    guard.observeRootToolStart('edit', `after-cp-${i}`);
  }
  assert.equal(guard.isBreached(), true);
  assert.equal(guard.getBreach()?.code, 'non_converging_rework_abort');
  assert.doesNotMatch(JSON.stringify(guard.snapshot()), /secret|private|\b[0-9a-f]{64}\b/);
});

test('runawayGuard: readonly reads with test-pass text do not renew lease or reset convergence; multi-suite fail counts aggregate', () => {
  const alerts = [];
  const guard = createTurnRunawayGuard({
    env: {},
    toolCallWarn: 0,
    toolCallCap: 0,
    progressLeaseWindow: 3,
    progressLeaseMaxZeroWindows: 2,
    convergenceWindowLimit: 3,
    onWarn: (a) => alerts.push(a),
  });

  // Multi-suite output: earlier passing suite ("ℹ fail 0") before later failing suite ("ℹ fail 5 -> 3 -> 1") must converge.
  const runMultiSuite = (id, text, success = false) => {
    guard.observeRootToolStart('powershell', id, fingerprintRunawayArgs({ command: `verify ${id}` }));
    guard.observeToolFinish({
      callId: id,
      toolName: 'powershell',
      ...fingerprintRunawayOutcome(success, text, success ? undefined : text, { toolName: 'powershell' }),
    });
  };
  runMultiSuite('m1', 'ℹ pass 10\nℹ fail 0\nAssertionError: broken\nℹ fail 5');
  runMultiSuite('m2', 'ℹ pass 10\nℹ fail 0\nAssertionError: broken\nℹ fail 3');
  runMultiSuite('m3', 'ℹ pass 10\nℹ fail 0\nAssertionError: broken\nℹ fail 1');
  assert.equal(alerts.length, 0);
  assert.equal(guard.snapshot().stats.leaseRenewals, 2);

  // Wrapper exiting 0 with positive failure count must NOT emit test_pass or failureCount: 0.
  const falseGreen = fingerprintRunawayOutcome(true, 'ℹ pass 18\nℹ fail 2', undefined, { toolName: 'powershell' });
  assert.equal(falseGreen.progressKind, undefined);
  assert.equal(falseGreen.failureCount, undefined);

  // Read-only view/grep returning "0 failed / 12 passed" must neither renew lease nor reset active convergence streak.
  const viewResult = fingerprintRunawayOutcome(true, '0 failed, 12 passed, 0 errors', undefined, { toolName: 'view' });
  assert.equal(viewResult.progressKind, undefined);
  assert.equal(viewResult.failureCount, undefined);

  // Interleave failing test -> view ("0 failed") -> same failing test -> view -> same failing test => must trip convergence!
  for (let i = 1; i <= 3; i += 1) {
    runMultiSuite(`loop-${i}`, 'ℹ pass 10\nℹ fail 0\nTypeError: stuck\n2 failed');
    if (i < 3) {
      const vid = `view-${i}`;
      guard.observeRootToolStart('view', vid, fingerprintRunawayArgs({ path: `test-${i}.mjs` }));
      guard.observeToolFinish({
        callId: vid,
        toolName: 'view',
        ...fingerprintRunawayOutcome(true, '0 failed, all tests passed', undefined, { toolName: 'view' }),
      });
    }
  }
  assert.ok(alerts.some((a) => a.code === 'non_converging_rework_nudge'));
  assert.ok(alerts.some((a) => a.code === 'non_converging_rework_wrapup'));
});

test('processCopilotJsonlEvent: preserves subagent toolName when tool.execution_complete omits it', () => {
  const state = { fullText: '', streamedMsgIds: new Set(), errors: [] };
  const subEvents = [];
  const emit = (ev) => processCopilotJsonlEvent(ev, state, {
    onDelta: () => {},
    onTool: () => {},
    onSubagentEvent: (event) => subEvents.push(event),
  });
  emit({ type: 'subagent.started', data: { agentId: 'sub-edit', agentDisplayName: 'worker' } });
  emit({ type: 'tool.execution_start', agentId: 'sub-edit', data: { toolCallId: 'e1', toolName: 'edit', arguments: { path: 'a.mjs' } } });
  emit({ type: 'tool.execution_complete', agentId: 'sub-edit', data: { toolCallId: 'e1', success: true, result: { content: 'ok' } } });
  const finish = subEvents.find((e) => e.type === 'tool_finish');
  assert.equal(finish?.toolName, 'edit');
  assert.equal(finish?.progressKind, 'file_change');
});

test('runawayGuard: isolates subagent wrapup and containment without aborting main session or sibling subagents', () => {
  const warns = [];
  const breaches = [];
  const guard = createTurnRunawayGuard({
    env: {},
    toolCallWarn: 0,
    toolCallCap: 50,
    subagentStepWarn: 2,
    subagentStepCap: 3,
    onWarn: (a) => warns.push(a),
    onBreach: (b) => breaches.push(b),
  });

  guard.observeSubagentEvent({ type: 'started', subId: 'sub-a', label: 'pr2-stage-archive-tabs' });
  guard.observeSubagentEvent({ type: 'started', subId: 'sub-b', label: 'pr3-ui-polish' });
  for (let s = 1; s <= 3; s += 1) {
    guard.observeSubagentEvent({ type: 'step', subId: 'sub-a', label: 'pr2-stage-archive-tabs', steps: s, toolName: 'view', callId: `a-${s}` });
  }
  const wrapAlert = warns.find((a) => a.code === 'subagent_step_cap_wrapup');
  assert.ok(wrapAlert, 'sub-a enters wrapup');
  assert.deepEqual(wrapAlert.checkpoint?.requiredFields, ['completed_work', 'branch_or_files', 'concrete_blocker', 'next_step']);

  // Nudge is routed only to sub-a, with structured Checkpoint handoff instructions.
  assert.equal(guard.takePendingNudge(), undefined);
  assert.equal(guard.takePendingNudge('sub-b'), undefined);
  const subANudge = guard.takePendingNudge('sub-a');
  assert.match(subANudge || '', /Checkpoint handoff/);
  assert.match(subANudge || '', /branch\/worktree\/PR/);
  assert.equal(guard.takePendingNudge('sub-a'), undefined);

  // Repeated hook denials on sub-a contain ONLY sub-a and never breach the main turn.
  for (let i = 1; i <= 5; i += 1) {
    const denial = guard.denyToolForWrapup('powershell', `deny-a-${i}`, 'sub-a');
    assert.match(denial || '', /Checkpoint handoff/);
  }
  assert.equal(guard.isBreached(), false);
  assert.equal(breaches.length, 0);
  assert.equal(guard.snapshot().stats.containedSubagents, 1);
  assert.ok(warns.some((a) => a.code === 'subagent_step_cap_contained' && a.stage === 'contained'));

  // Main session and sibling subagent sub-b remain completely unaffected.
  assert.equal(guard.denyToolForWrapup('edit', 'root-edit-1'), undefined);
  assert.equal(guard.observeRootToolStart('edit', 'root-edit-1'), null);
  assert.equal(guard.denyToolForWrapup('edit', 'b-edit-1', 'sub-b'), undefined);
  assert.equal(guard.observeSubagentEvent({ type: 'step', subId: 'sub-b', label: 'pr3-ui-polish', steps: 1, toolName: 'edit', callId: 'b-edit-1' }), null);
});

test('runawayGuard: auto-renews step cap on objective progress up to maxBudgetRenewals, then wraps up cleanly', () => {
  const warns = [];
  const guard = createTurnRunawayGuard({
    env: {},
    toolCallWarn: 0,
    toolCallCap: 0,
    subagentStepWarn: 0,
    subagentStepCap: 4,
    maxBudgetRenewals: 2,
    onWarn: (a) => warns.push(a),
  });

  guard.observeSubagentEvent({ type: 'started', subId: 'sub-coder', label: 'coder' });
  const doStep = (step, toolName, progress = false) => {
    const id = `s-${step}`;
    const argsHash = fingerprintRunawayArgs({ path: `src/f-${step}.mjs` });
    const startAlert = guard.observeSubagentEvent({ type: 'step', subId: 'sub-coder', label: 'coder', steps: step, toolName, callId: id, argsHash });
    guard.observeSubagentEvent({
      type: 'tool_finish',
      subId: 'sub-coder',
      callId: id,
      toolName,
      ...fingerprintRunawayOutcome(true, progress ? `updated-${step}` : `read-${step}`, undefined, { toolName }),
    });
    return startAlert;
  };

  // Steps 1..3 include an edit -> step 4 auto-renews cap from 4 -> 6.
  assert.equal(doStep(1, 'view'), null);
  assert.equal(doStep(2, 'edit', true), null);
  assert.equal(doStep(3, 'view'), null);
  const renew1 = doStep(4, 'view');
  assert.equal(renew1?.code, 'subagent_step_budget_renewed');
  assert.equal(renew1?.limit, 6);
  assert.equal(guard.denyToolForWrapup('view', 'probe-1', 'sub-coder'), undefined);

  // Step 5 edits again -> step 6 auto-renews cap from 6 -> 8 (max renewals reached).
  assert.equal(doStep(5, 'edit', true), null);
  const renew2 = doStep(6, 'view');
  assert.equal(renew2?.code, 'subagent_step_budget_renewed');
  assert.equal(renew2?.limit, 8);

  // Even with another edit at step 7, step 8 hits hard ceiling and enters wrapup.
  assert.equal(doStep(7, 'edit', true), null);
  const capWrap = doStep(8, 'view');
  assert.equal(capWrap?.code, 'subagent_step_cap_wrapup');
  assert.equal(capWrap?.limit, 8);
  assert.equal(guard.snapshot().stats.budgetRenewals, 2);
  assert.equal(guard.isBreached(), false);

  // HUB_MAX_BUDGET_RENEWALS=0 via env disables auto-renewal even when objective progress occurred.
  const disabledGuard = createTurnRunawayGuard({
    env: { HUB_MAX_BUDGET_RENEWALS: '0' },
    toolCallWarn: 0,
    toolCallCap: 4,
    progressLeaseWindow: 0,
    convergenceWindowLimit: 0,
  });
  disabledGuard.observeRootToolStart('edit', 'e1', fingerprintRunawayArgs({ path: 'a.mjs' }));
  disabledGuard.observeToolFinish({
    callId: 'e1',
    toolName: 'edit',
    ...fingerprintRunawayOutcome(true, 'updated', undefined, { toolName: 'edit' }),
  });
  disabledGuard.observeRootToolStart('view', 'v2');
  disabledGuard.observeRootToolStart('view', 'v3');
  const noRenewWrap = disabledGuard.observeRootToolStart('view', 'v4');
  assert.equal(noRenewWrap?.code, 'tool_call_cap_wrapup');
  assert.equal(disabledGuard.snapshot().stats.budgetRenewals, 0);
});

test('runawayGuard: classifies subagent roles, enforces role-specific warn thresholds, and preserves completed role stats', () => {
  assert.deepEqual(SUBAGENT_ROLES, ['critic', 'explore', 'implementation', 'general']);
  assert.equal(classifySubagentRole('critic-final'), 'critic');
  assert.equal(classifySubagentRole('rubber-duck'), 'critic');
  assert.equal(classifySubagentRole('security-review'), 'critic');
  assert.equal(classifySubagentRole('explore-repo'), 'explore');
  assert.equal(classifySubagentRole('audit-logs'), 'explore');
  assert.equal(classifySubagentRole('research-api'), 'explore');
  assert.equal(classifySubagentRole('my-task', 'general-purpose'), 'implementation');
  assert.equal(classifySubagentRole('impl-telemetry'), 'implementation');
  assert.equal(classifySubagentRole('refactor-bridge'), 'implementation');
  assert.equal(classifySubagentRole('pr762-fix'), 'implementation');
  assert.equal(classifySubagentRole('critic-label', 'explore'), 'explore');
  assert.equal(classifySubagentRole('worker-1'), 'general');
  assert.equal(classifySubagentRole('subagent'), 'general');

  const warns = [];
  const guard = createTurnRunawayGuard({
    env: {},
    progressLeaseWindow: 0,
    convergenceWindowLimit: 0,
    onWarn: (a) => warns.push(a),
  });

  const runSteps = (subId, label, agentType, count) => {
    guard.observeSubagentEvent({ type: 'started', subId, label, agentType });
    let last = null;
    for (let s = 1; s <= count; s += 1) {
      const a = guard.observeSubagentEvent({
        type: 'step', subId, label, agentType, steps: s, toolName: 'view',
        callId: `${subId}-${s}`, argsHash: fingerprintRunawayArgs({ p: `${subId}-${s}` }),
      });
      if (a) last = a;
    }
    return last;
  };

  // explore warns at 50
  assert.equal(runSteps('s-exp', 'explore-code', 'explore', 49), null);
  const expWarn = guard.observeSubagentEvent({
    type: 'step', subId: 's-exp', label: 'explore-code', agentType: 'explore', steps: 50,
    toolName: 'view', callId: 's-exp-50', argsHash: fingerprintRunawayArgs({ p: 's-exp-50' }),
  });
  assert.equal(expWarn?.code, 'subagent_step_warn');
  assert.equal(expWarn?.limit, 50);
  assert.equal(expWarn?.subagentRole, 'explore');
  guard.observeSubagentEvent({ type: 'completed', subId: 's-exp', label: 'explore-code' });

  // critic warns at 60
  const critWarn = runSteps('s-crit', 'rubber-duck', '', 60);
  assert.equal(critWarn?.code, 'critic_subagent_step_warn');
  assert.equal(critWarn?.limit, 60);
  assert.equal(critWarn?.subagentRole, 'critic');
  guard.observeSubagentEvent({ type: 'completed', subId: 's-crit', label: 'rubber-duck' });

  // general warns at 80
  const genWarn = runSteps('s-gen', 'worker-1', '', 80);
  assert.equal(genWarn?.code, 'subagent_step_warn');
  assert.equal(genWarn?.limit, 80);
  assert.equal(genWarn?.subagentRole, 'general');

  // implementation does not warn at 119, warns at 120
  assert.equal(runSteps('s-impl', 'my-task', 'general-purpose', 119), null);
  const implWarn = guard.observeSubagentEvent({
    type: 'step', subId: 's-impl', label: 'my-task', agentType: 'general-purpose', steps: 120,
    toolName: 'view', callId: 's-impl-120', argsHash: fingerprintRunawayArgs({ p: 's-impl-120' }),
  });
  assert.equal(implWarn?.code, 'subagent_step_warn');
  assert.equal(implWarn?.limit, 120);
  assert.equal(implWarn?.subagentRole, 'implementation');
  guard.observeSubagentEvent({ type: 'completed', subId: 's-impl', label: 'my-task' });

  const stats = guard.snapshot().stats;
  assert.equal(stats.subagentCount, 4);
  assert.equal(stats.totalSubagentSteps, 50 + 60 + 80 + 120);
  assert.deepEqual(stats.subagentStepsByRole, {
    critic: 60,
    explore: 50,
    implementation: 120,
    general: 80,
  });
  assert.deepEqual(stats.subagentCountByRole, {
    critic: 1,
    explore: 1,
    implementation: 1,
    general: 1,
  });
});

test('runawayGuard: downgrades step warn to progress_info during active progress and escalates to warn if later stalled', () => {
  const alerts = [];
  const nudges = [];
  const guard = createTurnRunawayGuard({
    env: {},
    toolCallWarn: 4,
    toolCallCap: 0,
    progressLeaseWindow: 3,
    progressLeaseMaxZeroWindows: 4,
    onWarn: (a) => alerts.push(a),
    onNudge: (a) => nudges.push(a),
  });

  // Produce objective progress before reaching warn threshold 4.
  guard.observeRootToolStart('edit', 'e1', fingerprintRunawayArgs({ path: 'a.mjs' }));
  guard.observeToolFinish({
    callId: 'e1', toolName: 'edit',
    ...fingerprintRunawayOutcome(true, 'updated', undefined, { toolName: 'edit' }),
  });
  for (let i = 2; i <= 4; i += 1) {
    guard.observeRootToolStart('view', `v${i}`, fingerprintRunawayArgs({ path: `f-${i}.mjs` }));
    guard.observeToolFinish({
      callId: `v${i}`, toolName: 'view',
      ...fingerprintRunawayOutcome(true, `out-${i}`, undefined, { toolName: 'view' }),
    });
  }

  // At step 4, emits progress_info (no nudge injected).
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].code, 'tool_call_progress_info');
  assert.equal(alerts[0].severity, 'info');
  assert.equal(alerts[0].stage, 'progress_info');
  assert.equal(alerts[0].leaseRenewals, 1);
  assert.equal(nudges.length, 0);
  assert.equal(guard.takePendingNudge(), undefined);

  // Subsequent stalled calls close a zero-progress window, then real tool_call_warn fires once with nudge.
  for (let i = 5; i <= 8; i += 1) {
    guard.observeRootToolStart('view', `v${i}`, fingerprintRunawayArgs({ path: `f-${i}.mjs` }));
    guard.observeToolFinish({
      callId: `v${i}`, toolName: 'view',
      ...fingerprintRunawayOutcome(true, `out-${i}`, undefined, { toolName: 'view' }),
    });
  }
  const realWarn = alerts.find((a) => a.code === 'tool_call_warn');
  assert.ok(realWarn, 'real tool_call_warn fires once progress stalls');
  assert.equal(realWarn.severity, 'warning');
  assert.equal(realWarn.stage, 'nudge');
  assert.equal(nudges.filter((a) => a.code === 'tool_call_warn').length, 1);
  assert.match(guard.takePendingNudge() || '', /Avoid unnecessary tool calls/);
});

test('WebAgentHubBridge + processCopilotJsonlEvent: persists unconditional stepStats and subagentToolBreakdown on healthy turns', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-step-telemetry-'));
  try {
    const persisted = [];
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test',
      hostId: 'host-cop',
      hostToken: 'secret-token',
      adapterType: 'copilot-cli',
      workspacesBaseRoot: tmpDir,
      fetchImpl: async (url, init) => {
        if (String(url).includes('/messages')) persisted.push(JSON.parse(init.body));
        return { ok: true, status: 201, text: async () => JSON.stringify({ message: { messageId: 'm-stats' } }) };
      },
      runner: {
        async runTurn({ onTool, onSubagentEvent }) {
          onTool('Reading root file', { id: 'r1', phase: 'start', name: 'view' });
          onTool('Read root file', { id: 'r1', phase: 'finish', name: 'view', success: true });
          const state = { fullText: '', streamedMsgIds: new Set(), errors: [] };
          const emit = (ev) => processCopilotJsonlEvent(ev, state, {
            onDelta: () => {},
            onTool: () => {},
            onSubagentEvent,
          });
          emit({ type: 'subagent.started', data: { agentId: 'sub-impl', agentName: 'general-purpose', agentDisplayName: 'adapter-worker' } });
          emit({ type: 'tool.execution_start', agentId: 'sub-impl', data: { toolCallId: 'sc1', toolName: 'view', arguments: { path: 'a.mjs' } } });
          emit({ type: 'tool.execution_complete', agentId: 'sub-impl', data: { toolCallId: 'sc1', success: true, result: { content: 'ok' } } });
          emit({ type: 'tool.execution_start', agentId: 'sub-impl', data: { toolCallId: 'sc2', toolName: 'powershell', arguments: { command: 'npm test' } } });
          emit({ type: 'tool.execution_complete', agentId: 'sub-impl', data: { toolCallId: 'sc2', success: false, error: { message: 'command failed' } } });
          emit({ type: 'subagent.completed', data: { agentId: 'sub-impl', agentName: 'general-purpose', agentDisplayName: 'adapter-worker' } });
          return { text: 'All done.' };
        },
      },
    });
    bridge.publishToSession = () => {};

    await bridge._runTurn({
      sessionId: 's-step-stats',
      turnId: 't-step-stats',
      payload: { prompt: 'Check telemetry', reportFailureToHub: true, executionMode: 'readonly' },
    });

    assert.equal(persisted.length, 1);
    const tel = persisted[0].turnTelemetry;
    assert.equal(tel?.runaway, undefined, 'healthy turn does not emit runaway anomaly');
    assert.equal(tel?.stepStats?.rootToolCalls, 1);
    assert.equal(tel?.stepStats?.subagentCount, 1);
    assert.equal(tel?.stepStats?.totalSubagentSteps, 2);
    assert.equal(tel?.stepStats?.maxSubagentSteps, 2);
    assert.deepEqual(tel?.stepStats?.subagentStepsByRole, { implementation: 2 });
    assert.ok(Array.isArray(tel?.subagentToolBreakdown));
    const viewRow = tel.subagentToolBreakdown.find((r) => r.tool === 'view');
    const psRow = tel.subagentToolBreakdown.find((r) => r.tool === 'powershell');
    assert.equal(viewRow?.calls, 1);
    assert.equal(viewRow?.failures, undefined);
    assert.equal(psRow?.calls, 1);
    assert.ok(psRow?.failures && Object.values(psRow.failures).reduce((a, b) => a + b, 0) === 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runawayGuard: readonly & orchestration progress lease renews on distinct targets without bypassing loop or write-mode guards', () => {
  // 1. Productive readonly exploration of distinct files renews lease up to maxReadonlyLeaseRenewals without false nudge.
  const readonlyAlerts = [];
  const readonlyGuard = createTurnRunawayGuard({
    env: {},
    executionMode: 'readonly',
    toolCallWarn: 0,
    toolCallCap: 0,
    progressLeaseWindow: 4,
    progressLeaseMaxZeroWindows: 3,
    maxReadonlyLeaseRenewals: 2,
    onWarn: (a) => readonlyAlerts.push(a),
  });
  for (let i = 1; i <= 12; i += 1) {
    const id = `ro-${i}`;
    readonlyGuard.observeRootToolStart('view', id, fingerprintRunawayArgs({ path: `src/distinct-${i}.mjs` }));
    readonlyGuard.observeToolFinish({
      callId: id,
      toolName: 'view',
      ...fingerprintRunawayOutcome(true, `content-${i}`, undefined, { toolName: 'view' }),
    });
  }
  assert.equal(readonlyAlerts.length, 0);
  assert.equal(readonlyGuard.snapshot().stats.leaseRenewals, 2);

  // 2. Revisiting already-seen files (period 5 > loop detector period 4) does NOT renew lease and triggers soft-brake.
  const revisitAlerts = [];
  const revisitGuard = createTurnRunawayGuard({
    env: {},
    executionMode: 'readonly',
    toolCallWarn: 0,
    toolCallCap: 0,
    progressLeaseWindow: 5,
    progressLeaseMaxZeroWindows: 2,
    maxReadonlyLeaseRenewals: 4,
    onWarn: (a) => revisitAlerts.push(a),
  });
  // First 5 distinct reads renew once.
  for (let i = 1; i <= 5; i += 1) {
    const id = `first-${i}`;
    revisitGuard.observeRootToolStart('view', id, fingerprintRunawayArgs({ path: `src/seen-${i}.mjs` }));
    revisitGuard.observeToolFinish({
      callId: id,
      toolName: 'view',
      ...fingerprintRunawayOutcome(true, `data-${i}`, undefined, { toolName: 'view' }),
    });
  }
  assert.equal(revisitGuard.snapshot().stats.leaseRenewals, 1);
  // Repeating the same 5 files for 2 windows must NOT renew lease and must fire nudge + wrapup.
  for (let round = 1; round <= 2; round += 1) {
    for (let i = 1; i <= 5; i += 1) {
      const id = `rep-${round}-${i}`;
      revisitGuard.observeRootToolStart('view', id, fingerprintRunawayArgs({ path: `src/seen-${i}.mjs` }));
      revisitGuard.observeToolFinish({
        callId: id,
        toolName: 'view',
        ...fingerprintRunawayOutcome(true, `data-${i}`, undefined, { toolName: 'view' }),
      });
    }
  }
  assert.deepEqual(revisitAlerts.map((a) => a.code), ['progress_lease_nudge', 'progress_lease_wrapup']);

  // 3. Repeated identical calls in readonly mode still trip the loop detector immediately.
  const loopGuard = createTurnRunawayGuard({ env: {}, executionMode: 'ask', toolCallWarn: 0, toolCallCap: 0 });
  const sameArgs = fingerprintRunawayArgs({ path: 'same.mjs' });
  const sameOut = fingerprintRunawayOutcome(true, 'same', undefined, { toolName: 'view' });
  for (let i = 1; i <= 4; i += 1) {
    loopGuard.observeRootToolStart('view', `dup-${i}`, sameArgs);
    loopGuard.observeToolFinish({ callId: `dup-${i}`, toolName: 'view', ...sameOut });
  }
  assert.equal(loopGuard.getLatestAlert()?.code, 'doom_loop_identical_observation_wrapup');

  // 4. Orchestration queries on distinct targets renew lease even in default/autopilot mode.
  const orchAlerts = [];
  const orchGuard = createTurnRunawayGuard({
    env: {},
    executionMode: 'autopilot',
    toolCallWarn: 0,
    toolCallCap: 0,
    progressLeaseWindow: 4,
    progressLeaseMaxZeroWindows: 2,
    maxReadonlyLeaseRenewals: 2,
    onWarn: (a) => orchAlerts.push(a),
  });
  for (let i = 1; i <= 8; i += 1) {
    const id = `orch-${i}`;
    orchGuard.observeRootToolStart('ask_host_readonly', id, fingerprintRunawayArgs({ hostId: `host-${i}` }));
    orchGuard.observeToolFinish({
      callId: id,
      toolName: 'ask_host_readonly',
      ...fingerprintRunawayOutcome(true, `ok-${i}`, undefined, { toolName: 'ask_host_readonly' }),
    });
  }
  assert.equal(orchAlerts.length, 0);
  assert.equal(orchGuard.snapshot().stats.leaseRenewals, 2);
});

test('runawayGuard: voice allows short local lookups, then nudges at 6/8/16 without blocking; direct is unaffected', () => {
  const voiceAlerts = [];
  const voiceGuard = createTurnRunawayGuard({
    advisory: 'voice',
    env: {},
    onWarn: (a) => voiceAlerts.push(a),
  });
  const codeTools = ['grep', 'glob', 'read', 'view', 'rg', 'find', 'list_dir', 'search', 'read_file', 'list'];
  assert.equal(voiceGuard.budgets.toolCallCap, 0);
  for (let i = 1; i <= 17; i += 1) {
    const id = `v-${i}`;
    const name = codeTools[(i - 1) % codeTools.length];
    assert.equal(voiceGuard.denyToolForWrapup(name, id), undefined);
    voiceGuard.observeRootToolStart(name, id, fingerprintRunawayArgs({ step: i }));
    voiceGuard.observeToolFinish({ callId: id, outcomeKind: 'success', outcomeHash: `out-${i}` });
    const notice = voiceGuard.takePendingNudge();
    if ([6, 8, 16].includes(i)) {
      assert.match(notice, /本机.*并行独立只读.*直答/);
      assert.match(notice, /本机.*深查.*start_background_research/);
      assert.match(notice, /仅跨机.*Chief 台账.*handoff_to_chief\(scope="readonly", waitForReply=false\)/);
      if (i === 6) assert.match(notice, /get_quick_summary/);
    } else assert.equal(notice, undefined);
  }
  assert.deepEqual(
    voiceAlerts.map(({ code, count, limit, severity }) => ({ code, count, limit, severity })),
    [
      { code: 'voice_code_search_nudge', count: 6, limit: 6, severity: 'info' },
      { code: 'tool_call_warn', count: 8, limit: 8, severity: 'info' },
      { code: 'voice_tool_call_urgent_nudge', count: 16, limit: 16, severity: 'warning' },
    ],
  );
  assert.equal(voiceGuard.isBreached(), false);

  // Non-code-search tools in voice advisory do NOT trigger voice_code_search_nudge.
  const nonCodeAlerts = [];
  const nonCodeGuard = createTurnRunawayGuard({
    advisory: 'voice',
    env: {},
    onWarn: (a) => nonCodeAlerts.push(a),
  });
  const nonCodeTools = ['get_quick_summary', 'list_devices', 'get_host_telemetry', 'device_get_diagnostics'];
  for (let i = 1; i <= 7; i += 1) {
    const id = `nc-${i}`;
    const name = nonCodeTools[(i - 1) % nonCodeTools.length];
    nonCodeGuard.observeRootToolStart(name, id, fingerprintRunawayArgs({ step: i }));
    nonCodeGuard.observeToolFinish({ callId: id, outcomeKind: 'success', outcomeHash: `nc-${i}` });
  }
  assert.equal(nonCodeAlerts.length, 0);
  assert.equal(nonCodeGuard.takePendingNudge(), undefined);

  // Direct advisory remains unaffected: warns at 25 and never emits voice_code_search_nudge.
  const directAlerts = [];
  const directGuard = createTurnRunawayGuard({
    advisory: 'direct',
    env: {},
    onWarn: (a) => directAlerts.push(a),
  });
  for (let i = 1; i <= 30; i += 1) {
    const id = `d-${i}`;
    directGuard.observeRootToolStart('grep', id, fingerprintRunawayArgs({ step: i }));
    directGuard.observeToolFinish({ callId: id, outcomeKind: 'success', outcomeHash: `d-${i}` });
  }
  assert.deepEqual(
    directAlerts.map(({ code, count, limit }) => ({ code, count, limit })),
    [{ code: 'tool_call_warn', count: 25, limit: 25 }],
  );
  assert.equal(directGuard.isBreached(), false);
});



