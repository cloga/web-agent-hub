import assert from 'node:assert/strict';
import test from 'node:test';
import { createCordisRunner } from '../src/runtime.mjs';
import { extractDshUsage } from '../../shared/bridge/telemetry.mjs';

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
