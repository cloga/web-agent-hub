import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseJsonlRecords,
  analyzeTelemetryRecords,
  formatAnalysisMarkdown,
} from '../analyze-telemetry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, '..', 'analyze-telemetry.mjs');

const SAMPLE_TURNS = [
  {
    kind: 'turn',
    traceId: 'tr_1',
    turnId: 't_1',
    adapterType: 'copilot-sdk',
    storageMode: 'cloud',
    modelObserved: 'gpt-5',
    finishReason: 'failed',
    errorKind: 'timeout',
    latencyBreakdown: { ttftMs: 6200, toolWaitMs: 5000, totalMs: 8000 },
    tokenUsage: { inputTokens: 12000, cachedInputTokens: 1000, outputTokens: 300, contextPct: 86 },
    toolSummary: { calls: 4, failures: 2, failureKinds: { timeout: 2 }, loopDetections: 1, traceIncomplete: true },
    compactionCount: 1,
  },
  {
    kind: 'turn',
    traceId: 'tr_2',
    turnId: 't_2',
    adapterType: 'copilot-sdk',
    storageMode: 'cloud',
    modelObserved: 'gpt-5',
    finishReason: 'failed',
    errorKind: 'timeout',
    latencyBreakdown: { ttftMs: 1200, toolWaitMs: 1000, totalMs: 4000 },
    tokenUsage: { inputTokens: 6000, cachedInputTokens: 500, outputTokens: 150, contextPct: 45 },
    toolSummary: { calls: 2, failures: 1, failureKinds: { timeout: 1 }, loopDetections: 0, traceIncomplete: false },
    compactionCount: 0,
  },
  {
    kind: 'turn',
    traceId: 'tr_3',
    turnId: 't_3',
    adapterType: 'dsh',
    storageMode: 'relay',
    modelObserved: 'claude-sonnet',
    finishReason: 'completed',
    latencyBreakdown: { ttftMs: 400, toolWaitMs: 200, totalMs: 1500 },
    tokenUsage: { inputTokens: 2000, cachedInputTokens: 1000, outputTokens: 250, contextPct: 20 },
    toolSummary: { calls: 2, failures: 0, failureKinds: {}, loopDetections: 0, traceIncomplete: false },
    compactionCount: 0,
  },
];

const SAMPLE_EVENTS = [
  { kind: 'event', eventId: 'ev_1', type: 'turn.stop_clicked', traceId: 'tr_1', turnId: 't_1' },
  { kind: 'event', eventId: 'ev_2', type: 'approval.decided', traceId: 'tr_2', turnId: 't_2', meta: { decision: 'rejected', waitMs: 2100 } },
  { kind: 'event', eventId: 'ev_3', type: 'client.error', traceId: 'tr_2', turnId: 't_2' },
];

test('parseJsonlRecords separates turns and events and counts malformed lines', () => {
  const input = [
    JSON.stringify(SAMPLE_TURNS[0]),
    '',
    '{not-json',
    JSON.stringify(SAMPLE_EVENTS[0]),
  ].join('\n');
  const parsed = parseJsonlRecords(input);
  assert.equal(parsed.turns.length, 1);
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.skippedLines, 1);
});

test('analyzeTelemetryRecords detects failure clusters, high-friction slices, anomalies, and targets deterministically', () => {
  const a1 = analyzeTelemetryRecords({ turns: SAMPLE_TURNS, events: SAMPLE_EVENTS });
  const a2 = analyzeTelemetryRecords({ turns: SAMPLE_TURNS, events: SAMPLE_EVENTS });
  assert.deepEqual(a1, a2);

  assert.equal(a1.overallHealth.totalTurns, 3);
  assert.equal(a1.topFailureClusters.length, 1);
  assert.equal(a1.topFailureClusters[0].signature, 'copilot-sdk|gpt-5|failed|timeout');
  assert.equal(a1.topFailureClusters[0].count, 2);

  assert.equal(a1.highFrictionSlices.length, 1);
  assert.equal(a1.highFrictionSlices[0].slice, 'copilot-sdk|gpt-5');
  assert.equal(a1.highFrictionSlices[0].stopRate, 0.5);
  assert.equal(a1.highFrictionSlices[0].approvalRejectRate, 1);

  const anomalyKinds = a1.anomalies.map((a) => a.kind);
  assert.equal(anomalyKinds.includes('high_ttft'), true);
  assert.equal(anomalyKinds.includes('tool_wait_dominated'), true);
  assert.equal(anomalyKinds.includes('high_context_pressure'), true);
  assert.equal(anomalyKinds.includes('low_cache_hit_rate'), true);
  assert.equal(anomalyKinds.includes('tool_loop_detections'), true);
  assert.equal(anomalyKinds.includes('incomplete_traces'), true);
  assert.equal(a1.candidateTargets.length >= 3, true);

  const md = formatAnalysisMarkdown(a1);
  assert.match(md, /# Telemetry Analysis Report/);
  assert.match(md, /copilot-sdk\|gpt-5\|failed\|timeout/);
});

test('CLI outputs markdown and --json deterministically from a JSONL file', () => {
  const fixturePath = path.resolve(__dirname, '.tmp-analyze-telemetry-fixture.jsonl');
  const content = [...SAMPLE_TURNS, ...SAMPLE_EVENTS].map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(fixturePath, content, 'utf8');
  try {
    const mdOut = execFileSync(process.execPath, [SCRIPT_PATH, '--input', fixturePath], { encoding: 'utf8' });
    assert.match(mdOut, /## Top Failure Clusters/);
    assert.match(mdOut, /## Candidate Regression & Guardrail Targets/);

    const jsonOut = execFileSync(process.execPath, [SCRIPT_PATH, '--input', fixturePath, '--json'], { encoding: 'utf8' });
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.overallHealth.totalTurns, 3);
    assert.equal(parsed.skippedLines, 0);
    assert.equal(parsed.topFailureClusters[0].count, 2);
  } finally {
    fs.rmSync(fixturePath, { force: true });
  }
});
