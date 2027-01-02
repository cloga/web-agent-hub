import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { fingerprintRunawayArgs, fingerprintRunawayOutcome } from '../../shared/runawayGuard.mjs';

test('DSH file tools credit successful mutations, not failures or similar read tools', () => {
  for (const toolName of ['fs_write', 'fs_edit', 'write_to_file', 'patch_file', 'remove_file', 'save_file']) {
    assert.equal(fingerprintRunawayOutcome(true, 'ok', undefined, { toolName }).progressKind, 'file_change', toolName);
    assert.equal(fingerprintRunawayOutcome(false, null, 'failed', { toolName }).progressKind, undefined, toolName);
  }
  for (const toolName of ['fs_read', 'fs_edit_preview', 'read_patch_file']) {
    assert.equal(fingerprintRunawayOutcome(true, 'ok', undefined, { toolName }).progressKind, undefined, toolName);
  }
});

test('DSH commands credit passing tests only with successful verification evidence', () => {
  for (const toolName of ['shell_exec', 'run_shell', 'run_bash', 'command_exec', 'run_code']) {
    const check = (success, text) => fingerprintRunawayOutcome(success, [{ type: 'text', text }], undefined, { toolName });
    const pass = check(true, '12 passed, 0 failed');
    assert.equal(pass.progressKind, 'test_pass', toolName);
    assert.equal(pass.failureCount, 0, toolName);
    assert.equal(check(true, 'ok').progressKind, undefined, toolName);
    assert.equal(check(true, '12 passed, 1 failed').progressKind, undefined, toolName);
    assert.equal(check(false, '12 passed').progressKind, undefined, toolName);
  }
  assert.equal(fingerprintRunawayOutcome(true, '12 passed', undefined, { toolName: 'shell_exec_log' }).progressKind, undefined);
});

test('DSH bridge: enforces shared root tool-call warning and circuit breaker even when runner resolves after abort', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-runaway-dsh-'));
  try {
    const published = [];
    const persisted = [];
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test',
      hostId: 'host-dsh',
      hostToken: 'secret-token',
      adapterType: 'dsh',
      workspacesBaseRoot: tmpDir,
      runawayBudgets: {
        toolCallWarn: 2,
        toolCallCap: 3,
      },
      fetchImpl: async (url, init) => {
        if (String(url).includes('/messages')) {
          persisted.push(JSON.parse(init.body));
        }
        return { ok: true, status: 201, text: async () => JSON.stringify({ message: { messageId: 'm-dsh' } }) };
      },
      runner: {
        async runTurn({ onTool, onDelta, signal }) {
          onDelta('DSH partial output');
          onTool('tool 1', { id: 'd1', phase: 'start', name: 'view' });
          onTool('tool 2', { id: 'd2', phase: 'start', name: 'grep' });
          onTool('tool 3', { id: 'd3', phase: 'start', name: 'powershell' });
          assert.equal(signal.aborted, false, 'cap requests a final response before aborting');
          for (let i = 4; i <= 6; i += 1) {
            onTool(`tool ${i}`, { id: `d${i}`, phase: 'start', name: 'grep' });
          }
          assert.equal(signal.aborted, true);
          // Simulate DSH Cordis agent.cancel() resolving with partial result instead of throwing.
          return { text: 'DSH partial output', externalSessionId: 'dsh-ext-42' };
        },
      },
    });
    bridge.publishToSession = (sessionId, type, turnId, payload) => {
      published.push({ sessionId, type, turnId, payload });
    };

    await bridge._runTurn({
      sessionId: 's-dsh-runaway',
      turnId: 't-dsh-runaway',
      payload: {
        isRoom: true,
        prompt: 'Inspect repo',
        reportFailureToHub: true,
        executionMode: 'readonly',
      },
    });

    assert.ok(published.some((e) => e.type === 'turn.tool' && e.payload?.runawayAlert?.code === 'tool_call_warn'));
    assert.ok(published.some((e) => e.payload?.runawayAlert?.code === 'tool_call_cap_wrapup'));
    const errEvent = published.find((e) => e.type === 'turn.error');
    assert.equal(errEvent?.payload?.runawayAlert?.code, 'tool_call_cap');
    assert.equal(errEvent?.payload?.externalSessionId, 'dsh-ext-42');
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].status, 'failed');
    assert.equal(persisted[0].externalSessionId, 'dsh-ext-42');
    assert.match(persisted[0].content, /DSH partial output/);
    assert.match(persisted[0].content, /运行预算熔断/);
    assert.equal(persisted[0].turnTelemetry?.runaway?.breach?.code, 'tool_call_cap');
    assert.equal(persisted[0].turnTelemetry?.runaway?.stats?.rootToolCalls, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DSH bridge: emits soft-brake checkpoint on non-converging rework and completes cleanly when agent wraps up', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-runaway-dsh-conv-'));
  try {
    const published = [];
    const persisted = [];
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test',
      hostId: 'host-dsh',
      hostToken: 'secret-token',
      adapterType: 'dsh',
      workspacesBaseRoot: tmpDir,
      runawayBudgets: {
        toolCallWarn: 0,
        toolCallCap: 0,
        progressLeaseWindow: 0,
        convergenceWindowLimit: 3,
      },
      fetchImpl: async (url, init) => {
        if (String(url).includes('/messages')) {
          persisted.push(JSON.parse(init.body));
        }
        return { ok: true, status: 201, text: async () => JSON.stringify({ message: { messageId: 'm-dsh-conv' } }) };
      },
      runner: {
        async runTurn({ onTool, runawayGuard }) {
          for (let i = 1; i <= 3; i += 1) {
            const id = `dsh-test-${i}`;
            const argsHash = fingerprintRunawayArgs({ command: `npm test #${i}` });
            onTool('Running tests', { id, phase: 'start', name: 'powershell', runaway: { argsHash } });
            onTool('Tests failed', {
              id,
              phase: 'finish',
              name: 'powershell',
              success: false,
              runaway: fingerprintRunawayOutcome(
                false,
                'AssertionError: boom\n2 failed',
                'AssertionError: boom\n2 failed',
                { toolName: 'powershell' },
              ),
            });
          }
          const checkpointNotice = runawayGuard.takePendingNudge();
          assert.match(checkpointNotice || '', /Soft-brake checkpoint reached/);
          return { text: 'Committed incremental work and reported blocker.', externalSessionId: 'dsh-ext-99' };
        },
      },
    });
    bridge.publishToSession = (sessionId, type, turnId, payload) => {
      published.push({ sessionId, type, turnId, payload });
    };

    await bridge._runTurn({
      sessionId: 's-dsh-conv',
      turnId: 't-dsh-conv',
      payload: {
        isRoom: true,
        prompt: 'Fix flaky tests',
        reportFailureToHub: true,
        executionMode: 'readonly',
      },
    });

    assert.ok(published.some((e) => e.payload?.runawayAlert?.code === 'non_converging_rework_nudge'));
    const cpEvent = published.find((e) => e.payload?.runawayAlert?.code === 'non_converging_rework_wrapup');
    assert.equal(cpEvent?.payload?.runawayAlert?.checkpoint?.reason, 'non_converging_rework');
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].status, 'completed');
    assert.equal(persisted[0].turnTelemetry?.runaway?.breach, null);
    assert.equal(persisted[0].turnTelemetry?.runaway?.stats?.checkpointsEmitted, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DSH bridge: auto-renews root tool budget when objective progress occurs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-runaway-dsh-renew-'));
  try {
    const published = [];
    const persisted = [];
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test',
      hostId: 'host-dsh',
      hostToken: 'secret-token',
      adapterType: 'dsh',
      workspacesBaseRoot: tmpDir,
      runawayBudgets: {
        toolCallWarn: 0,
        toolCallCap: 4,
        progressLeaseWindow: 0,
        convergenceWindowLimit: 0,
      },
      fetchImpl: async (url, init) => {
        if (String(url).includes('/messages')) persisted.push(JSON.parse(init.body));
        return { ok: true, status: 201, text: async () => JSON.stringify({ message: { messageId: 'm-dsh-renew' } }) };
      },
      runner: {
        async runTurn({ onTool, runawayGuard }) {
          for (let i = 1; i <= 5; i += 1) {
            const id = `edit-${i}`;
            const toolName = i === 2 ? 'edit' : 'view';
            const argsHash = fingerprintRunawayArgs({ path: `src/file-${i}.mjs` });
            onTool(`Tool ${i}`, { id, phase: 'start', name: toolName, runaway: { argsHash } });
            onTool(`Done ${i}`, {
              id,
              phase: 'finish',
              name: toolName,
              success: true,
              runaway: fingerprintRunawayOutcome(true, `ok-${i}`, undefined, { toolName }),
            });
          }
          assert.equal(runawayGuard.denyToolForWrapup('view', 'probe'), undefined);
          return { text: 'Completed within renewed budget.', externalSessionId: 'dsh-ext-100' };
        },
      },
    });
    bridge.publishToSession = (sessionId, type, turnId, payload) => {
      published.push({ sessionId, type, turnId, payload });
    };

    await bridge._runTurn({
      sessionId: 's-dsh-renew',
      turnId: 't-dsh-renew',
      payload: { isRoom: true, prompt: 'Implement feature', reportFailureToHub: true, executionMode: 'readonly' },
    });

    assert.ok(published.some((e) => e.payload?.runawayAlert?.code === 'tool_call_budget_renewed'));
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].status, 'completed');
    assert.equal(persisted[0].turnTelemetry?.runaway?.breach, null);
    assert.equal(persisted[0].turnTelemetry?.runaway?.stats?.budgetRenewals, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DSH bridge: persists unconditional root stepStats on healthy turns with no runaway alerts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-dsh-stepstats-'));
  try {
    const persisted = [];
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test',
      hostId: 'host-dsh',
      hostToken: 'secret-token',
      adapterType: 'dsh',
      workspacesBaseRoot: tmpDir,
      fetchImpl: async (url, init) => {
        if (String(url).includes('/messages')) persisted.push(JSON.parse(init.body));
        return { ok: true, status: 201, text: async () => JSON.stringify({ message: { messageId: 'm-dsh-stats' } }) };
      },
      runner: {
        async runTurn({ onTool }) {
          onTool('View file', { id: 'd1', phase: 'start', name: 'view' });
          onTool('View done', { id: 'd1', phase: 'finish', name: 'view', success: true });
          onTool('Grep repo', { id: 'd2', phase: 'start', name: 'grep' });
          onTool('Grep done', { id: 'd2', phase: 'finish', name: 'grep', success: true });
          return { text: 'Inspected files.', externalSessionId: 'dsh-ext-101' };
        },
      },
    });
    bridge.publishToSession = () => {};

    await bridge._runTurn({
      sessionId: 's-dsh-stats',
      turnId: 't-dsh-stats',
      payload: { prompt: 'Inspect repo', reportFailureToHub: true, executionMode: 'readonly' },
    });

    assert.equal(persisted.length, 1);
    const tel = persisted[0].turnTelemetry;
    assert.equal(tel?.runaway, undefined);
    assert.equal(tel?.stepStats?.rootToolCalls, 2);
    assert.equal(tel?.stepStats?.subagentCount, 0);
    assert.equal(tel?.stepStats?.totalSubagentSteps, 0);
    assert.equal(tel?.subagentToolBreakdown, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

