import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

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
