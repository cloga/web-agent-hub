import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runReadonlyHostDiagnostic } from '../../shared/readonlyDiagnostics.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { buildAskHostReadonlyTool } from '../../shared/bridge/host-readonly-ask.mjs';

test('jsonl_query computes exact P50/P75/P90/P95 percentiles, time-window filter, groupBy, and redacted tail', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-jsonl-diag-'));
  const hubDir = path.join(tmpHome, '.web-agent-hub');
  fs.mkdirSync(hubDir, { recursive: true });
  const filePath = path.join(hubDir, 'stackchan-e2e-telemetry.jsonl');
  const rows = [
    { ts: '2026-12-30T21:00:00.000Z', decision: 'replied', toolCalls: 0, agentTtftMs: 2000, note: 'Bearer secret_tok_1234567890' },
    { ts: '2026-12-30T22:01:00.000Z', decision: 'replied', toolCalls: 2, agentTtftMs: 10000 },
    { ts: '2026-12-30T22:05:00.000Z', decision: 'replied', toolCalls: 3, agentTtftMs: 20000 },
    { ts: '2026-12-30T22:10:00.000Z', decision: 'replied', toolCalls: 4, agentTtftMs: 30000 },
    { ts: '2026-12-30T22:15:00.000Z', decision: 'empty_asr', toolCalls: 1, agentTtftMs: 40000 },
    { ts: '2026-12-30T22:20:00.000Z', decision: 'agent_incomplete', toolCalls: 5, agentTtftMs: 120000 },
  ];
  fs.writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  try {
    const res = await runReadonlyHostDiagnostic({
      action: 'jsonl_query',
      target: '~/.web-agent-hub/stackchan-e2e-telemetry.jsonl',
      since: '2026-12-30T22:00:00.000Z',
      filterField: 'toolCalls',
      filterGt: 0,
      groupBy: 'decision',
      metricFields: ['agentTtftMs'],
      tail: 2,
    }, { homeDir: tmpHome });

    assert.equal(res.ok, true);
    assert.equal(res.totalParsed, 6);
    assert.equal(res.matched, 5);
    assert.deepEqual(res.groups, { replied: 3, empty_asr: 1, agent_incomplete: 1 });
    assert.equal(res.metrics.agentTtftMs.count, 5);
    assert.equal(res.metrics.agentTtftMs.min, 10000);
    assert.equal(res.metrics.agentTtftMs.p50, 30000);
    assert.equal(res.metrics.agentTtftMs.p90, 120000);
    assert.equal(res.metrics.agentTtftMs.max, 120000);
    assert.equal(res.rows.length, 2);

    // Verify redaction on full scan tail
    const allRes = await runReadonlyHostDiagnostic({
      action: 'jsonl_query',
      target: '~/.web-agent-hub/stackchan-e2e-telemetry.jsonl',
      tail: 10,
    }, { homeDir: tmpHome });
    assert.equal(allRes.rows[0].note.includes('secret_tok_1234567890'), false);
    assert.ok(allRes.rows[0].note.includes('[REDACTED]'));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('file_tail filters and redacts diagnostic logs while blocking sensitive/env files', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-tail-diag-'));
  const hubDir = path.join(tmpHome, '.web-agent-hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(path.join(hubDir, 'gateway.log'), [
    '22:01 info startup ok',
    '22:02 warn timeout token=super_secret_value_12345',
    '22:03 info heartbeat',
    '22:04 error timeout again',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(hubDir, 'stackchan-gateway.env'), 'SECRET=abc\n', 'utf8');
  fs.writeFileSync(path.join(hubDir, 'stackchan-voiceprints.json'), '{}', 'utf8');
  try {
    const res = await runReadonlyHostDiagnostic({
      action: 'file_tail',
      target: '~/.web-agent-hub/gateway.log',
      filter: 'timeout',
      lines: 10,
    }, { homeDir: tmpHome });
    assert.equal(res.ok, true);
    assert.equal(res.lineCount, 2);
    assert.equal(res.lines[0].includes('super_secret_value_12345'), false);
    assert.ok(res.lines[0].includes('[REDACTED]'));

    const blockedEnv = await runReadonlyHostDiagnostic({
      action: 'file_tail',
      target: '~/.web-agent-hub/stackchan-gateway.env',
    }, { homeDir: tmpHome });
    assert.equal(blockedEnv.ok, false);
    assert.equal(blockedEnv.code, 'SENSITIVE_FILE_BLOCKED');

    const blockedVp = await runReadonlyHostDiagnostic({
      action: 'file_tail',
      target: '~/.web-agent-hub/stackchan-voiceprints.json',
    }, { homeDir: tmpHome });
    assert.equal(blockedVp.ok, false);
    assert.equal(blockedVp.code, 'SENSITIVE_FILE_BLOCKED');

    const blockedGroupBy = await runReadonlyHostDiagnostic({
      action: 'jsonl_query',
      target: '~/.web-agent-hub/gateway.jsonl',
      groupBy: 'authorization',
    }, { homeDir: tmpHome });
    assert.equal(blockedGroupBy.ok, false);
    assert.equal(blockedGroupBy.code, 'SENSITIVE_FIELD_BLOCKED');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('super-master zero-LLM fast path executes payload.diagnostic directly without calling runner.runTurn', async () => {
  let runTurnCalls = 0;
  let postedBody = null;
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'home-dell-7400-copilot',
    hostToken: 'tok',
    adapterType: 'copilot-cli',
    runner: {
      runTurn: async () => {
        runTurnCalls += 1;
        return { text: 'should not run' };
      },
    },
  });
  bridge._hubApiRequest = async (method, urlPath, body) => {
    if (method === 'POST' && urlPath.includes('/reply')) postedBody = body;
    return { ok: true, httpStatus: 200, data: { ok: true } };
  };

  await bridge._handleSuperMasterAsk({
    sessionId: 's_src',
    hostId: 'home-dell-7400-copilot',
    payload: {
      runId: 'hrq_zero_llm_1',
      purpose: 'direct_readonly_ask',
      allowReadonlyDiagnostics: true,
      executionMode: 'readonly',
      allowWrite: false,
      question: '[direct_diagnostic:host_resources]',
      diagnostic: { action: 'host_resources' },
      deadlineAt: new Date(Date.now() + 30_000).toISOString(),
    },
  });

  assert.equal(runTurnCalls, 0, 'zero-LLM diagnostic must completely skip runner.runTurn');
  assert.ok(postedBody);
  assert.equal(postedBody.status, 'ok');
  assert.equal(postedBody.zeroLlm, true);
  const parsed = JSON.parse(postedBody.answer);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.action, 'host_resources');
  assert.ok(typeof parsed.hostname === 'string' && parsed.hostname.length > 0);
});

test('ask_host_readonly forwards diagnostic payload and fast-polls within first 5s', async () => {
  let postPayload = null;
  let pollCount = 0;
  const tool = buildAskHostReadonlyTool({
    _hubApiRequest: async (method, urlPath, body) => {
      if (method === 'POST' && urlPath.includes('/readonly-ask')) {
        postPayload = body;
        return { ok: true, httpStatus: 202, data: { ok: true, runId: 'hrq_fast_1', status: 'running' } };
      }
      if (method === 'GET' && urlPath.includes('/readonly-ask/hrq_fast_1')) {
        pollCount += 1;
        return {
          ok: true,
          httpStatus: 200,
          data: pollCount >= 2
            ? { ok: true, runId: 'hrq_fast_1', status: 'completed', answer: '{"ok":true,"action":"host_resources"}' }
            : { ok: true, runId: 'hrq_fast_1', status: 'running' },
        };
      }
      return { ok: false, httpStatus: 404 };
    },
  }, { sessionId: 's_caller', pollIntervalMs: 1000 });

  const t0 = Date.now();
  const res = await tool.execute({
    hostId: 'home-dell-7400-copilot',
    diagnostic: { action: 'host_resources' },
  });
  const elapsed = Date.now() - t0;

  assert.equal(res.ok, true);
  assert.deepEqual(postPayload.diagnostic, { action: 'host_resources' });
  assert.equal(postPayload.question, '[direct_diagnostic:host_resources]');
  assert.ok(elapsed < 700, `expected fast poll < 700ms, got ${elapsed}ms`);
});
