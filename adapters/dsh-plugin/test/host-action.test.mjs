import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';
import { startRuntime } from '../src/runtime.mjs';
import { evaluateDshHostActionApproval } from '../src/dshPolicy.mjs';

test('DSH runtime supports isHostAction ephemeral turns with workspace-write, zero hubTools, L3 approval rejection, and non-blocking questions (#1234)', async () => {
  const listeners = new Map();
  let disposedCount = 0;
  let approvalResultSafe = null;
  let approvalResultL3 = null;
  let questionError = null;
  let registeredToolsInAgent = [];
  let createdPermission = null;

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
      return () => {
        const arr = listeners.get(event) || [];
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      };
    },
    agents: {
      async create(opts) {
        const toolsSvc = {
          register(spec) {
            registeredToolsInAgent.push(spec.name);
            return () => {};
          },
        };
        let idlePromise = Promise.resolve();
        const agent = {
          id: opts.sessionId,
          sessionId: opts.sessionId,
          session: {
            id: opts.sessionId,
            async append(entry) {
              if (entry.type === 'sandbox/policy') createdPermission = { ...(createdPermission || {}), sandbox: entry.data.mode };
              if (entry.type === 'approval/policy') createdPermission = { ...(createdPermission || {}), approval: entry.data.policy };
            },
          },
          ctx: { tools: toolsSvc, session: null },
          tools: toolsSvc,
          whenIdle() { return idlePromise; },
          send() {
            idlePromise = (async () => {
              const approvalHandlers = listeners.get('approval/request') || [];
              approvalResultSafe = await approvalHandlers[0]({
                agent,
                toolName: 'bash',
                command: 'systemctl --user restart cloudflared',
                reason: 'Restart service',
              });
              approvalResultL3 = await approvalHandlers[0]({
                agent,
                toolName: 'bash',
                command: 'gh pr merge 999',
                reason: 'Merge PR',
              });
              const qHandlers = listeners.get('user-questions/request') || [];
              try {
                await qHandlers[0]({ agent, questions: [{ id: 'q1', question: 'Confirm?' }] });
              } catch (err) {
                questionError = err;
              }
              for (const fn of (listeners.get('agent/assistant-stream') || [])) {
                fn({ agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'DSH remote action done' } } });
              }
              for (const fn of (listeners.get('session/event') || [])) {
                fn(agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
              }
            })();
            return idlePromise;
          },
        };
        agent.ctx.session = agent.session;
        if (typeof opts.setup === 'function') await opts.setup(agent.ctx);
        return {
          agent,
          async dispose() { disposedCount += 1; },
        };
      },
    },
  };

  const rt = startRuntime(ctx, {
    hubUrl: 'https://hub.example',
    hostId: 'dsh-target',
    hostToken: 'tok-dsh',
    workspacesBaseRoot: os.tmpdir(),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    WebSocketImpl: class FakeWs {
      addEventListener() {}
      close() {}
    },
  });

  try {
    const runner = rt.runner;
    assert.ok(runner);
    let streamedText = '';
    const res = await runner.runTurn({
      sessionId: 'hact_hac_1_abc_dsh-target',
      hubSessionId: 'hact_hac_1_abc_dsh-target',
      turnId: 'hact_hac_1_abc',
      prompt: 'Restart service',
      executionMode: 'hitl',
      isHostAction: true,
      hubTools: [{ name: 'run_host_action', description: 'should be stripped', execute: async () => ({}) }],
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      workspaceDir: os.tmpdir(),
      signal: new AbortController().signal,
      onDelta(chunk) { streamedText += String(chunk || ''); },
      onTool() {},
    });
    assert.equal(res.text || streamedText, 'DSH remote action done');
    assert.deepEqual(registeredToolsInAgent, [], 'DSH host action must strip all hubTools to enforce 1-hop');
    assert.equal(res.telemetry?.effectiveSandboxMode, 'workspace-write');
    assert.equal(approvalResultSafe, 'allowed-once');
    assert.equal(approvalResultL3, 'rejected');
    assert.ok(questionError instanceof Error, 'DSH host action must reject interactive questions non-blockingly');
    assert.equal(disposedCount, 1, 'DSH ephemeral AgentHandle must be disposed after host action');
  } finally {
    await rt.stop();
  }
});

test('DSH isHostAction aborts stalled whenIdle promptly on timeout/shutdown and blocks kid/MCP merge L3 (#1234 Critic Round 1)', async () => {
  // 1. Direct policy assertions for kid / deny_unsafe and MCP merge_pull_request
  assert.equal(evaluateDshHostActionApproval({
    toolName: 'bash',
    summary: 'ls',
    permissionRequest: { command: 'ls' },
    member: { memberId: 'kiddo', role: 'kid', approvalPolicy: 'deny_unsafe' },
  }), 'rejected');
  assert.equal(evaluateDshHostActionApproval({
    toolName: 'github-mcp-server-merge_pull_request',
    summary: 'Merge PR #123',
    permissionRequest: { toolName: 'github-mcp-server-merge_pull_request' },
    member: { memberId: 'owner', role: 'owner' },
  }), 'rejected');

  // 2. Stalled agent.whenIdle() aborts promptly when signal fires instead of hanging indefinitely
  let disposedCount = 0;
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on() { return () => {}; },
    agents: {
      async create(opts) {
        const agent = {
          id: opts.sessionId,
          sessionId: opts.sessionId,
          session: { id: opts.sessionId, async append() {} },
          ctx: { tools: { register: () => () => {} }, session: null },
          tools: { register: () => () => {} },
          send() {},
          whenIdle() { return new Promise(() => {}); }, // intentionally never resolves
        };
        agent.ctx.session = agent.session;
        return { agent, async dispose() { disposedCount += 1; } };
      },
    },
  };

  const rt = startRuntime(ctx, {
    hubUrl: 'https://hub.example',
    hostId: 'dsh-stall',
    hostToken: 'tok-dsh',
    workspacesBaseRoot: os.tmpdir(),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    WebSocketImpl: class FakeWs { addEventListener() {} close() {} },
  });

  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('Host action timed out')), 40);
    const started = Date.now();
    await assert.rejects(
      () => rt.runner.runTurn({
        sessionId: 'hact_stall_1',
        hubSessionId: 'hact_stall_1',
        turnId: 'hact_stall_1',
        prompt: 'Stall',
        executionMode: 'hitl',
        isHostAction: true,
        member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
        workspaceDir: os.tmpdir(),
        signal: ac.signal,
        onDelta() {},
        onTool() {},
      }),
      /timed out|aborted|cancelled/i,
    );
    assert.ok(Date.now() - started < 4000, 'stalled DSH host action must abort promptly');
    assert.equal(disposedCount, 1, 'stalled DSH ephemeral AgentHandle must still be disposed');
  } finally {
    await rt.stop();
  }
});

