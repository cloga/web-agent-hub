import assert from 'node:assert/strict';
import test from 'node:test';
import { createCordisRunner } from '../src/runtime.mjs';
import { createInteractiveWrap } from '../../shared/interactive-wrap.mjs';
import {
  isUnsupportedReasoningEffortError,
  nextFallbackReasoningEffort,
} from '../../shared/reasoningFallback.mjs';

function createMockDshEnv({ initialSelection = { provider: 'volcengine', model: 'doubao-pro' }, onSelect, onFollowup } = {}) {
  const listeners = new Map();
  const warnings = [];
  const selectCalls = [];
  let currentSelection = { ...initialSelection };
  let turnDone = Promise.resolve();
  const session = { id: `dsh-rf-${Math.random().toString(36).slice(2, 8)}` };

  const emit = (eventName, ...args) => {
    for (const fn of listeners.get(eventName) || []) fn(...args);
  };

  const agent = {
    session,
    model: {
      current: () => ({ ...currentSelection }),
      select(next) {
        selectCalls.push({ ...next });
        if (onSelect) onSelect(next, selectCalls.length);
        currentSelection = { ...next };
      },
    },
    followup(message) {
      if (onFollowup) {
        turnDone = Promise.resolve(onFollowup({ message, currentSelection: { ...currentSelection }, emit, session, agent }));
      } else {
        turnDone = Promise.resolve().then(() => {
          emit('session/event', session, { type: 'turn/start', data: { turn: 1 } });
          emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'ok' } } });
          emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
        });
      }
    },
    whenIdle() {
      return turnDone;
    },
  };

  const ctx = {
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name)?.delete(fn);
    },
    agents: {
      get: () => agent,
    },
  };

  return { ctx, agent, session, warnings, selectCalls, getCurrentSelection: () => currentSelection };
}

test('shared reasoningFallback detects third-party unsupported reasoningEffort errors and ignores unrelated/auth errors', () => {
  assert.equal(isUnsupportedReasoningEffortError(new Error("Unsupported parameter: 'reasoning_effort' is not supported with this model.")), true);
  assert.equal(isUnsupportedReasoningEffortError(new Error('Invalid parameter: reasoning_effort')), true);
  assert.equal(isUnsupportedReasoningEffortError(new Error('Model does not support reasoningEffort')), true);
  assert.equal(isUnsupportedReasoningEffortError(new Error('Unknown parameter: reasoning_effort')), true);
  assert.equal(isUnsupportedReasoningEffortError(new Error('429 Rate limit exceeded')), false);
  assert.equal(isUnsupportedReasoningEffortError(new Error('401 Unauthorized: invalid reasoning_effort token'), (m) => /401/.test(m)), false);

  assert.equal(nextFallbackReasoningEffort('max'), 'xhigh');
  assert.equal(nextFallbackReasoningEffort('xhigh'), 'high');
  assert.equal(nextFallbackReasoningEffort('high'), '');
  assert.equal(nextFallbackReasoningEffort('medium'), '');
  assert.equal(nextFallbackReasoningEffort('low'), '');
  assert.equal(nextFallbackReasoningEffort('none'), 'low');
});

test('DSH open and select configure the minimum once; unknown models retry none then low then default', async () => {
  const { selectDshModelWithEffortFallback, openDshAgentWithEffortFallback } = await import('../src/dshReasoningFallback.mjs');
  for (const model of ['gemini-4-neon', 'unknown-model']) {
    const selection = Object.freeze({ provider: 'github-copilot', model, reasoningEffort: 'none' });
    const calls = [];
    const select = ({ reasoningEffort }) => {
      calls.push(reasoningEffort);
      if (model === 'unknown-model' && reasoningEffort) throw new Error('Unsupported reasoning effort');
    };
    const mapped = model === 'gemini-4-neon';
    const expected = { effectiveReasoningEffort: mapped ? 'low' : '', effortFallback: !mapped };
    const attempts = mapped ? ['low'] : ['none', 'low', undefined];
    assert.deepEqual(selectDshModelWithEffortFallback({ agent: { model: { select } }, selection }), expected);
    assert.deepEqual(calls, attempts);
    calls.length = 0;
    assert.deepEqual(await openDshAgentWithEffortFallback({
      effectiveSelection: selection, commonOptions: { agentOptions: selection },
      runOpen: ({ agentOptions }) => select(agentOptions),
    }), { ...expected, handle: undefined });
    assert.deepEqual(calls, attempts);
  }
});

test('DSH retries an unsupported none at low before clearing, only while output is untouched', async () => {
  const { runDshTurnWithEffortFallback } = await import('../src/dshReasoningFallback.mjs');
  const calls = [];
  let selection = { provider: 'test', model: 'custom', reasoningEffort: 'none' };
  const agent = { model: { current: () => selection, select: next => { selection = next; } } };
  const outcome = await runDshTurnWithEffortFallback({ agent, initialEffort: 'none', runOnce: async () => {
    calls.push(selection.reasoningEffort);
    if (selection.reasoningEffort) throw new Error('Unsupported reasoning effort');
    return 'ok';
  } });
  assert.deepEqual(calls, ['none', 'low', undefined]);
  assert.deepEqual(outcome, { result: 'ok', effectiveReasoningEffort: '', effortFallback: true });
});

test('DSH runner auto-clears reasoningEffort when model.select rejects unsupported reasoningEffort', async () => {
  const env = createMockDshEnv({
    onSelect(next) {
      if (next.reasoningEffort) {
        throw new Error("Unsupported parameter: 'reasoning_effort' is not supported for this model");
      }
    },
  });
  const runner = createCordisRunner(env.ctx);
  const res = await runner.runTurn({
    sessionId: 'hub-rf-select-1',
    turnId: 'turn-rf-select-1',
    externalSessionId: env.session.id,
    model: 'volcengine/doubao-pro',
    reasoningEffort: 'high',
    prompt: 'hello',
    executionMode: 'hitl',
    member: { role: 'owner' },
    workspaceDir: process.cwd(),
    signal: new AbortController().signal,
    onDelta() {},
    onTool() {},
  });

  assert.equal(env.selectCalls.length, 2);
  assert.deepEqual(env.selectCalls[0], { provider: 'volcengine', model: 'doubao-pro', reasoningEffort: 'high' });
  assert.deepEqual(env.selectCalls[1], { provider: 'volcengine', model: 'doubao-pro' });
  assert.equal(res.effectiveReasoningEffort, '');
  assert.equal(res.telemetry.requestedEffort, 'high');
  assert.equal(res.telemetry.configuredEffort, undefined);
  assert.equal(res.telemetry.effortFallback, true);
  assert.ok(env.warnings.some((w) => w.includes('model.select rejected reasoningEffort=high')));
});

test('DSH runner downgrades xhigh -> high on model.select when model supports high', async () => {
  const env = createMockDshEnv({
    onSelect(next) {
      if (next.reasoningEffort === 'xhigh') {
        throw new Error("Reasoning effort 'xhigh' is not supported for this model");
      }
    },
  });
  const runner = createCordisRunner(env.ctx);
  const res = await runner.runTurn({
    sessionId: 'hub-rf-select-2',
    turnId: 'turn-rf-select-2',
    externalSessionId: env.session.id,
    model: 'volcengine/doubao-pro',
    reasoningEffort: 'xhigh',
    prompt: 'hello',
    executionMode: 'hitl',
    member: { role: 'owner' },
    workspaceDir: process.cwd(),
    signal: new AbortController().signal,
    onDelta() {},
    onTool() {},
  });

  assert.equal(env.selectCalls.length, 2);
  assert.equal(env.selectCalls[1].reasoningEffort, 'high');
  assert.equal(res.effectiveReasoningEffort, 'high');
  assert.equal(res.telemetry.configuredEffort, 'high');
  assert.equal(res.telemetry.effortFallback, true);
});

test('DSH runner does not swallow unrelated model.select failures', async () => {
  const env = createMockDshEnv({
    onSelect() {
      throw new Error('Model not found: volcengine/unknown');
    },
  });
  const runner = createCordisRunner(env.ctx);
  await assert.rejects(
    () => runner.runTurn({
      sessionId: 'hub-rf-select-3',
      turnId: 'turn-rf-select-3',
      externalSessionId: env.session.id,
      model: 'volcengine/unknown',
      reasoningEffort: 'high',
      prompt: 'hello',
      executionMode: 'hitl',
      member: { role: 'owner' },
      workspaceDir: process.cwd(),
      signal: new AbortController().signal,
      onDelta() {},
      onTool() {},
    }),
    /切换模型 volcengine\/unknown 失败/,
  );
  assert.equal(env.selectCalls.length, 1);
});

test('DSH runner retries turn once without reasoningEffort on mid-turn turn/end unsupported error before output', async () => {
  let attempts = 0;
  const deltas = [];
  const env = createMockDshEnv({
    onFollowup({ currentSelection, emit, session, agent }) {
      attempts += 1;
      emit('session/event', session, { type: 'turn/start', data: { turn: attempts } });
      if (currentSelection.reasoningEffort) {
        emit('session/event', session, {
          type: 'turn/end',
          data: {
            turn: attempts,
            reason: {
              kind: 'error',
              error: { message: "Unsupported parameter: 'reasoning_effort' is not supported with this model." },
            },
          },
        });
        return;
      }
      emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'fallback reply' } } });
      emit('session/event', session, { type: 'turn/end', data: { turn: attempts, reason: { kind: 'completed' } } });
    },
  });
  const runner = createCordisRunner(env.ctx);
  const res = await runner.runTurn({
    sessionId: 'hub-rf-mid-1',
    turnId: 'turn-rf-mid-1',
    externalSessionId: env.session.id,
    model: 'volcengine/doubao-pro',
    reasoningEffort: 'high',
    prompt: 'hello',
    executionMode: 'hitl',
    member: { role: 'owner' },
    workspaceDir: process.cwd(),
    signal: new AbortController().signal,
    onDelta(text) { deltas.push(text); },
    onTool() {},
  });

  assert.equal(attempts, 2);
  assert.deepEqual(deltas, ['fallback reply']);
  assert.equal(env.getCurrentSelection().reasoningEffort, undefined);
  assert.equal(res.effectiveReasoningEffort, '');
  assert.equal(res.telemetry.requestedEffort, 'high');
  assert.equal(res.telemetry.configuredEffort, undefined);
  assert.equal(res.telemetry.effortFallback, true);
  assert.ok(env.warnings.some((w) => w.includes('cleared reasoningEffort and retrying turn once cleanly')));
});

test('DSH runner retries turn once on agent/error unsupported reasoningEffort and stops after single retry', async () => {
  let attempts = 0;
  const env = createMockDshEnv({
    onFollowup({ emit, session, agent }) {
      attempts += 1;
      emit('session/event', session, { type: 'turn/start', data: { turn: attempts } });
      emit('agent/error', { agent, turn: attempts, error: new Error('Invalid parameter: reasoning_effort') });
    },
  });
  const runner = createCordisRunner(env.ctx);
  await assert.rejects(
    () => runner.runTurn({
      sessionId: 'hub-rf-mid-1b',
      turnId: 'turn-rf-mid-1b',
      externalSessionId: env.session.id,
      model: 'volcengine/doubao-pro',
      reasoningEffort: 'medium',
      prompt: 'hello',
      executionMode: 'hitl',
      member: { role: 'owner' },
      workspaceDir: process.cwd(),
      signal: new AbortController().signal,
      onDelta() {},
      onTool() {},
    }),
    /Invalid parameter: reasoning_effort/,
  );
  assert.equal(attempts, 2);
});

test('DSH runner does not retry on unrelated mid-turn errors', async () => {
  let attempts = 0;
  const env = createMockDshEnv({
    onFollowup({ emit, session }) {
      attempts += 1;
      emit('session/event', session, { type: 'turn/start', data: { turn: attempts } });
      emit('session/event', session, {
        type: 'turn/end',
        data: { turn: attempts, reason: { kind: 'error', error: { message: '429 Rate limit exceeded' } } },
      });
    },
  });
  const runner = createCordisRunner(env.ctx);
  await assert.rejects(
    () => runner.runTurn({
      sessionId: 'hub-rf-mid-2',
      turnId: 'turn-rf-mid-2',
      externalSessionId: env.session.id,
      model: 'volcengine/doubao-pro',
      reasoningEffort: 'high',
      prompt: 'hello',
      executionMode: 'hitl',
      member: { role: 'owner' },
      workspaceDir: process.cwd(),
      signal: new AbortController().signal,
      onDelta() {},
      onTool() {},
    }),
    /429 Rate limit exceeded/,
  );
  assert.equal(attempts, 1);
});

test('DSH runner never retries reasoningEffort fallback after partial assistant output or tool calls', async () => {
  // Case 1: partial text already streamed
  let partialAttempts = 0;
  const env1 = createMockDshEnv({
    onFollowup({ emit, session, agent }) {
      partialAttempts += 1;
      emit('session/event', session, { type: 'turn/start', data: { turn: 1 } });
      emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'already started' } } });
      emit('session/event', session, {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'error', error: { message: 'Unsupported parameter: reasoning_effort' } } },
      });
    },
  });
  const runner1 = createCordisRunner(env1.ctx);
  await assert.rejects(
    () => runner1.runTurn({
      sessionId: 'hub-rf-mid-3',
      turnId: 'turn-rf-mid-3',
      externalSessionId: env1.session.id,
      model: 'volcengine/doubao-pro',
      reasoningEffort: 'high',
      prompt: 'hello',
      executionMode: 'hitl',
      member: { role: 'owner' },
      workspaceDir: process.cwd(),
      signal: new AbortController().signal,
      onDelta() {},
      onTool() {},
    }),
    /Unsupported parameter: reasoning_effort/,
  );
  assert.equal(partialAttempts, 1);

  // Case 2: tool call already executed
  let toolAttempts = 0;
  const env2 = createMockDshEnv({
    onFollowup({ emit, session }) {
      toolAttempts += 1;
      emit('session/event', session, { type: 'turn/start', data: { turn: 1 } });
      emit('session/event', session, { type: 'tool/call', time: 100, data: { turn: 1, callId: 'c1', name: 'read_file', arguments: {} } });
      emit('session/event', session, {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'error', error: { message: 'Unsupported parameter: reasoning_effort' } } },
      });
    },
  });
  const runner2 = createCordisRunner(env2.ctx);
  await assert.rejects(
    () => runner2.runTurn({
      sessionId: 'hub-rf-mid-4',
      turnId: 'turn-rf-mid-4',
      externalSessionId: env2.session.id,
      model: 'volcengine/doubao-pro',
      reasoningEffort: 'high',
      prompt: 'hello',
      executionMode: 'hitl',
      member: { role: 'owner' },
      workspaceDir: process.cwd(),
      signal: new AbortController().signal,
      onDelta() {},
      onTool() {},
    }),
    /Unsupported parameter: reasoning_effort/,
  );
  assert.equal(toolAttempts, 1);
});

test('DSH runner preserves active interactiveWrap across mid-turn reasoningEffort retry and stops it after final settlement', async () => {
  let attempts = 0;
  let activeGuard = null;
  let attempt1GuardDecision = 'UNCHECKED';
  let attempt1WrapToolResult = '';
  const controller = new AbortController();
  const interactiveWrap = createInteractiveWrap({
    turnId: 'turn-rf-wrap-1',
    sessionId: 'hub-rf-wrap-1',
    signal: controller.signal,
  });

  const env = createMockDshEnv({
    onFollowup({ message, currentSelection, emit, session, agent }) {
      attempts += 1;
      const turn = attempts;
      emit('session/event', session, { type: 'turn/start', data: { turn } });
      emit('session/event', session, { type: 'user/message', data: { turn, id: message.id } });
      if (currentSelection.reasoningEffort) {
        emit('session/event', session, {
          type: 'turn/end',
          data: {
            turn,
            reason: {
              kind: 'error',
              error: { message: "Unsupported parameter: 'reasoning_effort' is not supported with this model." },
            },
          },
        });
        return;
      }
      attempt1GuardDecision = activeGuard ? activeGuard({ agent, name: 'read_file', arguments: { path: 'a.txt' } }) : 'NO_GUARD';
      const wrappedTool = interactiveWrap.wrapTool({ name: 'read_file', execute: async () => 'tool-ok' });
      return Promise.resolve(wrappedTool.execute({ path: 'a.txt' })).then((out) => {
        attempt1WrapToolResult = out;
        emit('agent/assistant-stream', { agent, frame: { type: 'start', turn, attemptId: 'att-2' } });
        emit('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: 'att-2', chunk: { type: 'text-delta', text: 'wrap retry ok' } } });
        emit('agent/assistant-stream', { agent, frame: { type: 'end', attemptId: 'att-2' } });
        emit('session/event', session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
      });
    },
  });
  env.agent.inbox = { remove: () => true };
  env.agent.cancel = () => {};
  env.agent.tools = {
    guard(fn) {
      activeGuard = fn;
      return () => { if (activeGuard === fn) activeGuard = null; };
    },
  };

  const runner = createCordisRunner(env.ctx);
  const res = await runner.runTurn({
    sessionId: 'hub-rf-wrap-1',
    turnId: 'turn-rf-wrap-1',
    externalSessionId: env.session.id,
    model: 'volcengine/doubao-pro',
    reasoningEffort: 'high',
    prompt: 'hello',
    executionMode: 'hitl',
    member: { role: 'owner' },
    workspaceDir: process.cwd(),
    signal: controller.signal,
    interactiveWrap,
    onDelta() {},
    onTool() {},
  });

  assert.equal(attempts, 2);
  assert.equal(attempt1GuardDecision, undefined);
  assert.equal(attempt1WrapToolResult, 'tool-ok');
  assert.equal(res.effectiveReasoningEffort, '');
  assert.equal(res.telemetry.effortFallback, true);
  // After runTurn settles, interactiveWrap must be stopped.
  assert.match(String(interactiveWrap.denyTool('read_file', false, {})), /no longer active/i);
});

test('DSH runner does not dispose askHandle or lock askLifecycle to failed before mid-turn reasoningEffort retry on isSuperMasterAsk', async () => {
  const listeners = new Map();
  const warnings = [];
  const terminals = [];
  let disposedCount = 0;
  let attempts = 0;
  let disposedSeenOnAttempt1 = -1;
  let terminalsSeenOnAttempt1 = null;
  let currentSelection = { provider: 'volcengine', model: 'doubao-pro', reasoningEffort: 'high' };
  let turnDone = Promise.resolve();
  const session = { id: 'dsh-ask-rf-1' };

  const emit = (eventName, ...args) => {
    for (const fn of listeners.get(eventName) || []) fn(...args);
  };

  const agent = {
    session,
    model: {
      current: () => ({ ...currentSelection }),
      select(next) { currentSelection = { ...next }; },
    },
    tools: {
      presentAs: () => () => {},
      schemas: () => [{ name: 'view' }],
      restrict: () => () => {},
      guard: () => () => {},
    },
    followup() {
      attempts += 1;
      const turn = attempts;
      if (attempts === 2) {
        disposedSeenOnAttempt1 = disposedCount;
        terminalsSeenOnAttempt1 = [...terminals];
      }
      turnDone = Promise.resolve().then(() => {
        emit('session/event', session, { type: 'turn/start', data: { turn } });
        if (currentSelection.reasoningEffort) {
          emit('session/event', session, {
            type: 'turn/end',
            data: {
              turn,
              reason: {
                kind: 'error',
                error: { message: "Unsupported parameter: 'reasoning_effort' is not supported with this model." },
              },
            },
          });
          return;
        }
        emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'ask fallback ok' } } });
        emit('session/event', session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
      });
    },
    whenIdle() {
      return turnDone;
    },
  };

  const ctx = {
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name)?.delete(fn);
    },
    agents: {
      create: async () => ({
        agent,
        async dispose() { disposedCount += 1; },
      }),
    },
  };

  const runner = createCordisRunner(ctx);
  const deltas = [];
  const res = await runner.runTurn({
    sessionId: 'hub-ask-rf-1',
    turnId: 'turn-ask-rf-1',
    isSuperMasterAsk: true,
    model: 'volcengine/doubao-pro',
    reasoningEffort: 'high',
    prompt: 'check status',
    member: { role: 'owner' },
    workspaceDir: process.cwd(),
    signal: new AbortController().signal,
    askLifecycle: {
      submitted() {},
      started() {},
      terminal(outcome) { terminals.push(outcome); },
    },
    onDelta(text) { deltas.push(text); },
    onTool() {},
  });

  assert.equal(attempts, 2);
  assert.equal(disposedSeenOnAttempt1, 0);
  assert.deepEqual(terminalsSeenOnAttempt1, []);
  assert.equal(disposedCount, 1);
  assert.deepEqual(terminals, ['completed']);
  assert.deepEqual(deltas, ['ask fallback ok']);
  assert.equal(res.effectiveReasoningEffort, '');
  assert.equal(res.telemetry.effortFallback, true);
  assert.ok(warnings.some((w) => w.includes('cleared reasoningEffort and retrying turn once cleanly')));
});

test('DSH runner keeps restricted ask tool guards active when disposeAsk rejects', async () => {
  const listeners = new Map();
  let guardReleased = false;
  let restrictReleased = false;
  let presentAsReleased = false;
  const session = { id: 'dsh-ask-dispose-fail-1' };
  let turnDone = Promise.resolve();
  const emit = (eventName, ...args) => {
    for (const fn of listeners.get(eventName) || []) fn(...args);
  };
  const agent = {
    session,
    model: { current: () => ({ provider: 'volcengine', model: 'doubao-pro' }) },
    tools: {
      presentAs: () => () => { presentAsReleased = true; },
      schemas: () => [{ name: 'view' }],
      restrict: () => () => { restrictReleased = true; },
      guard: () => () => { guardReleased = true; },
    },
    followup() {
      turnDone = Promise.resolve().then(() => {
        emit('session/event', session, { type: 'turn/start', data: { turn: 1 } });
        emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
      });
    },
    whenIdle: () => turnDone,
  };
  const runner = createCordisRunner({
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name)?.delete(fn);
    },
    agents: {
      create: async () => ({
        agent,
        async dispose() { throw new Error('dispose failed'); },
      }),
    },
  });
  await runner.runTurn({
    sessionId: 'hub-ask-dispose-fail-1',
    turnId: 'turn-ask-dispose-fail-1',
    isSuperMasterAsk: true,
    prompt: 'check',
    member: { role: 'owner' },
    workspaceDir: process.cwd(),
    signal: new AbortController().signal,
    onDelta() {},
    onTool() {},
  });
  assert.equal(guardReleased, false);
  assert.equal(restrictReleased, false);
  assert.equal(presentAsReleased, false);
});
