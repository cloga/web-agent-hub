import assert from 'node:assert/strict';
import test from 'node:test';
import { createCordisRunner } from '../src/runtime.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { extractDshUsage, extractSessionUsage } from '../../shared/bridge/telemetry.mjs';

test('extractDshUsage normalizes optional DSH usage and returns null when omitted', () => {
  assert.equal(extractDshUsage({ type: 'turn/end', data: { reason: { kind: 'completed' } } }), null);
  assert.deepEqual(
    extractDshUsage({
      type: 'turn/end',
      data: {
        usage: {
          inputTokens: 4000,
          cachedInputTokens: 1500,
          outputTokens: 600,
          reasoningTokens: 200,
          contextLimit: 100000,
        },
      },
    }),
    {
      inputTokens: 4000,
      cachedInputTokens: 1500,
      outputTokens: 600,
      reasoningTokens: 200,
      contextLimit: 100000,
      contextPct: 4,
    },
  );
});

test('DSH runner tracks loopDetections, approvalCount/approvalRejects/approvalWaitMs, and optional usage', async () => {
  const listeners = new Map();
  const emit = (eventName, ...args) => {
    for (const fn of listeners.get(eventName) || []) fn(...args);
  };
  const emitAsync = async (eventName, ...args) => {
    for (const fn of listeners.get(eventName) || []) await fn(...args);
  };
  const session = { id: 'dsh-telemetry-sess' };
  let turnDone = Promise.resolve();
  const agent = {
    session,
    model: { current: () => ({ provider: 'copilot', model: 'gpt-5' }) },
    followup() {
      turnDone = (async () => {
        emit('session/event', session, { type: 'turn/start', data: { turn: 1 } });
        // Three identical tool+arg calls trigger loopDetections.
        emit('session/event', session, { type: 'tool/call', time: 100, data: { turn: 1, callId: 'c1', name: 'read_file', arguments: { path: 'a.txt' } } });
        emit('session/event', session, { type: 'tool/call', time: 200, data: { turn: 1, callId: 'c2', name: 'read_file', arguments: { path: 'a.txt' } } });
        emit('session/event', session, { type: 'tool/call', time: 300, data: { turn: 1, callId: 'c3', name: 'read_file', arguments: { path: 'a.txt' } } });
        const active = runner.getActiveTurn(session.id);
        active.recordApproval('allowed-once', 42);
        active.recordApproval('rejected', 18);
        emit('session/event', session, {
          type: 'turn/end',
          data: {
            turn: 1,
            reason: { kind: 'completed' },
            usage: { inputTokens: 2000, cachedInputTokens: 500, outputTokens: 250, contextLimit: 50000 },
          },
        });
      })();
    },
    whenIdle() {
      return turnDone;
    },
  };

  const ctx = {
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name)?.delete(fn);
    },
    agents: {
      get: () => agent,
      open: async () => agent,
    },
  };

  const runner = createCordisRunner(ctx);
  let approvalCall = 0;
  const controller = new AbortController();
  const res = await runner.runTurn({
    sessionId: 'hub-telemetry-1',
    turnId: 'turn-dsh-1',
    externalSessionId: session.id,
    prompt: 'test dsh telemetry',
    executionMode: 'hitl',
    member: { role: 'owner' },
    workspaceDir: process.cwd(),
    signal: controller.signal,
    onDelta() {},
    onTool() {},
    async onApproval() {
      approvalCall += 1;
      await new Promise((r) => setTimeout(r, 15));
      return approvalCall === 1 ? 'allowed-once' : 'rejected';
    },
  });

  assert.equal(res.telemetry.loopDetections, 2);
  assert.equal(res.telemetry.approvalCount, 2);
  assert.equal(res.telemetry.approvalRejects, 1);
  assert.equal(res.telemetry.approvalWaitMs, 60);
  assert.deepEqual(res.telemetry.tokenUsage, {
    inputTokens: 2000,
    cachedInputTokens: 500,
    outputTokens: 250,
    contextLimit: 50000,
    contextPct: 4,
  });
});

test('extractSessionUsage normalizes DSH telemetry.tokenUsage and Copilot copilotUsage shapes', () => {
  assert.equal(extractSessionUsage(null), null);
  assert.equal(extractSessionUsage({}), null);
  assert.deepEqual(
    extractSessionUsage({ inputTokens: 2000, outputTokens: 250, contextLimit: 50000, cachedInputTokens: 500 }),
    { currentTokens: 2000, tokenLimit: 50000, inputTokens: 2000, outputTokens: 250 },
  );
  assert.deepEqual(
    extractSessionUsage({ inputTokens: 2000, outputTokens: 250 }),
    { inputTokens: 2000, outputTokens: 250 },
  );
  assert.deepEqual(
    extractSessionUsage({ currentTokens: 25, tokenLimit: 100, inputTokens: 12, outputTokens: 0 }),
    { currentTokens: 25, tokenLimit: 100, inputTokens: 12, outputTokens: 0 },
  );
});

test('WebAgentHubBridge forwards sessionUsage on turn.done for DSH (without copilotUsage) and preserves both for copilot-cli', async (t) => {
  const runCase = async ({ adapterType, runnerResult, relayOnly = false }) => {
    const events = [];
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test',
      hostId: `${adapterType}-usage-host`,
      hostToken: 'fixture-token',
      displayName: `${adapterType} Host`,
      adapterType,
      relayOnly,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, messageId: 'm-1' }) }),
      runner: {
        async runTurn(ctx) {
          ctx.onDelta?.('hello');
          return { text: 'hello', ...runnerResult };
        },
      },
    });
    t.after(() => bridge.stop());
    bridge.publishToSession = (sessionId, type, turnId, payload) => {
      events.push({ sessionId, type, turnId, payload });
      return true;
    };
    await bridge.handleEnvelope({
      v: '1.0',
      type: 'turn.start',
      sessionId: `sess-${adapterType}`,
      turnId: `turn-${adapterType}`,
      hostId: `${adapterType}-usage-host`,
      payload: {
        prompt: 'test usage forwarding',
        workspacePath: process.cwd(),
        relayOnly,
        member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      },
    });
    return events.find((e) => e.type === 'turn.done')?.payload;
  };

  const dshDone = await runCase({
    adapterType: 'dsh',
    runnerResult: { telemetry: { tokenUsage: { inputTokens: 4000, outputTokens: 600, contextLimit: 100000 } } },
  });
  assert.deepEqual(dshDone.sessionUsage, { currentTokens: 4000, tokenLimit: 100000, inputTokens: 4000, outputTokens: 600 });
  assert.equal('copilotUsage' in dshDone, false, 'DSH turn.done must not emit copilotUsage');

  const dshRelayDone = await runCase({
    adapterType: 'dsh',
    relayOnly: true,
    runnerResult: { telemetry: { tokenUsage: { inputTokens: 1200, outputTokens: 300, contextLimit: 64000 } } },
  });
  assert.deepEqual(dshRelayDone.sessionUsage, { currentTokens: 1200, tokenLimit: 64000, inputTokens: 1200, outputTokens: 300 });
  assert.equal('copilotUsage' in dshRelayDone, false);

  const dshNoUsageDone = await runCase({
    adapterType: 'dsh',
    runnerResult: { telemetry: {} },
  });
  assert.equal('sessionUsage' in dshNoUsageDone, false);

  const copilotDone = await runCase({
    adapterType: 'copilot-cli',
    runnerResult: { copilotUsage: { currentTokens: 25, tokenLimit: 100, inputTokens: 12, outputTokens: 0 } },
  });
  assert.deepEqual(copilotDone.sessionUsage, { currentTokens: 25, tokenLimit: 100, inputTokens: 12, outputTokens: 0 });
  assert.deepEqual(copilotDone.copilotUsage, { currentTokens: 25, tokenLimit: 100, inputTokens: 12, outputTokens: 0 });
});

test('DSH runner & bridge lock ttftMs on first tool call or reasoning delta instead of waiting for post-tool text', async () => {
  const listeners = new Map();
  const emit = (eventName, ...args) => {
    for (const fn of listeners.get(eventName) || []) fn(...args);
  };
  const session = { id: 'dsh-ttft-sess' };
  let turnDone = Promise.resolve();
  const agent = {
    session,
    model: { current: () => ({ provider: 'github-copilot', model: 'gemini-4-neon' }) },
    followup() {
      turnDone = (async () => {
        emit('session/event', session, { type: 'turn/start', data: { turn: 1 } });
        emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'thinking' } } });
        emit('session/event', session, { type: 'tool/call', time: 10, data: { turn: 1, callId: 'c-slow', name: 'slow_poll', arguments: {} } });
        await new Promise((r) => setTimeout(r, 120));
        emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'done after tool' } } });
        emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
      })();
    },
    whenIdle() { return turnDone; },
  };
  const ctx = {
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name)?.delete(fn);
    },
    agents: { get: () => agent, open: async () => agent },
  };
  const runner = createCordisRunner(ctx);
  const res = await runner.runTurn({
    sessionId: 'hub-ttft-1',
    turnId: 'turn-ttft-1',
    externalSessionId: session.id,
    prompt: 'check slow tool',
    onDelta: () => {},
    onTool: () => {},
    signal: new AbortController().signal,
  });
  assert.equal(typeof res.telemetry.ttftMs, 'number');
  assert.ok(res.telemetry.ttftMs < 90, `expected ttftMs locked before 120ms tool wait, got ${res.telemetry.ttftMs}ms`);
});

test('DSH runner captures stream usage chunks and enriches missing contextLimit from llm model metadata', async () => {
  const { collectAvailableModels } = await import('../src/runtime.mjs');
  const listeners = new Map();
  const emit = (eventName, ...args) => {
    for (const fn of listeners.get(eventName) || []) fn(...args);
  };
  const session = { id: 'dsh-usage-stream-sess' };
  let turnDone = Promise.resolve();
  const agent = {
    session,
    model: { current: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) },
    followup() {
      turnDone = (async () => {
        emit('session/event', session, { type: 'turn/start', data: { turn: 1 } });
        emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'hi' } } });
        emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'usage', usage: { prompt_tokens: 78000, completion_tokens: 120 } } } });
        emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
      })();
    },
    whenIdle() { return turnDone; },
  };
  const ctx = {
    llm: {
      listProviders: () => ['deepseek-official'],
      listModels: async () => [{ id: 'deepseek-flash', contextWindow: 128000 }],
    },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name)?.delete(fn);
    },
    agents: { get: () => agent, open: async () => agent },
  };
  const modelContextLimits = new Map();
  await collectAvailableModels(ctx, { contextLimits: modelContextLimits });
  assert.equal(modelContextLimits.get('deepseek-official/deepseek-flash'), 128000);

  const runner = createCordisRunner(ctx, { modelContextLimits });
  const res = await runner.runTurn({
    sessionId: 'hub-usage-stream-1',
    turnId: 'turn-usage-stream-1',
    externalSessionId: session.id,
    prompt: 'hello',
    onDelta: () => {},
    onTool: () => {},
    signal: new AbortController().signal,
  });
  assert.deepEqual(res.telemetry.tokenUsage, {
    inputTokens: 78000,
    outputTokens: 120,
    contextLimit: 128000,
    contextPct: 60.9,
  });
});
