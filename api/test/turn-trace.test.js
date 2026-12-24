'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildTurnTraceRecord,
  emitTurnTrace,
  emitPersistedTurnTrace,
  extractTurnTelemetrySummary,
  shouldEmitTurnTrace,
} = require('../src/lib/turnTrace');

test('buildTurnTraceRecord emits metadata-only turn-trace.v1 records without prompt/reply leakage', () => {
  const rec = buildTurnTraceRecord('persisted', {
    turnId: 't_123',
    sessionId: 's_abc',
    hostId: 'h_dev',
    status: 'completed',
    durationMs: 2450.4,
    requestedModel: 'gpt-5',
    effectiveModel: 'gpt-5',
    modelConfirmed: true,
    prompt: 'SUPER SECRET PROMPT',
    content: 'SUPER SECRET REPLY',
    turnTelemetry: {
      ttftMs: 412.6,
      persistMs: 38,
      queueWaitMs: 120,
      effortFallback: true,
      toolCalls: 4,
      toolFailures: 1,
    },
  }, new Date('2026-12-22T10:00:00.000Z'));

  assert.equal(rec.schema, 'turn-trace.v1');
  assert.equal(rec.source, 'api');
  assert.equal(rec.phase, 'persisted');
  assert.equal(rec.turnId, 't_123');
  assert.equal(rec.durationMs, 2450);
  assert.equal(rec.ttftMs, 413);
  assert.equal(rec.persistMs, 38);
  assert.equal(rec.queueWaitMs, 120);
  assert.equal(rec.effortFallback, true);
  assert.equal(rec.toolCalls, 4);
  assert.equal(rec.toolFailures, 1);
  assert.equal(rec.prompt, undefined);
  assert.equal(rec.content, undefined);
});

test('shouldEmitTurnTrace suppresses output under test env unless HUB_TURN_TRACE=1', () => {
  assert.equal(shouldEmitTurnTrace({ NODE_ENV: 'test' }), false);
  assert.equal(shouldEmitTurnTrace({ NODE_ENV: 'test', HUB_TURN_TRACE: '1' }), true);
  assert.equal(shouldEmitTurnTrace({ NODE_ENV: 'production', HUB_TURN_TRACE: '0' }), false);
  assert.equal(shouldEmitTurnTrace({ NODE_ENV: 'production' }), true);
});

test('emitTurnTrace and emitPersistedTurnTrace format single-line JSON logs', () => {
  const lines = [];
  emitTurnTrace('dispatched', { turnId: 't_1', sessionId: 's_1', hostId: 'h_1', transport: 'pubsub' }, {
    logger: (line) => lines.push(line),
    forceEmit: true,
  });
  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith('[turn-trace] '));
  const parsed = JSON.parse(lines[0].slice('[turn-trace] '.length));
  assert.equal(parsed.phase, 'dispatched');
  assert.equal(parsed.transport, 'pubsub');

  emitPersistedTurnTrace({
    body: { turnId: 't_2', status: 'failed', timedOut: true, turnTelemetry: { ttftMs: 500 } },
    entry: { status: 'failed' },
    sessionId: 's_1',
    hostId: 'h_1',
    durationMs: 9000,
    failurePhase: 'mid_turn',
    logger: (line) => lines.push(line),
    env: { HUB_TURN_TRACE: '1' },
  });
  assert.equal(lines.length, 2);
  const failed = JSON.parse(lines[1].slice('[turn-trace] '.length));
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.timedOut, true);
  assert.equal(failed.ttftMs, 500);
  assert.deepEqual(extractTurnTelemetrySummary(null), {});
});

test('extractTurnTelemetrySummary includes stepStats fields and falls back to runaway.stats (#762)', () => {
  const fromStepStats = extractTurnTelemetrySummary({
    toolCalls: 8,
    stepStats: {
      subagentCount: 2,
      totalSubagentSteps: 29,
      maxSubagentSteps: 17,
      leaseRenewals: 3,
      nonConvergingStreaks: 1,
      checkpointsEmitted: 2,
    },
  });
  assert.deepEqual(fromStepStats, {
    toolCalls: 8,
    subagentCount: 2,
    totalSubagentSteps: 29,
    maxSubagentSteps: 17,
    leaseRenewals: 3,
    nonConvergingStreaks: 1,
  });

  const fromRunaway = buildTurnTraceRecord('persisted', {
    turnId: 't_runaway',
    turnTelemetry: {
      runaway: {
        stats: {
          subagentCount: 1,
          totalSubagentSteps: 14,
          maxSubagentSteps: 14,
          leaseRenewals: 2,
          nonConvergingStreaks: 0,
        },
      },
    },
  });
  assert.equal(fromRunaway.subagentCount, 1);
  assert.equal(fromRunaway.totalSubagentSteps, 14);
  assert.equal(fromRunaway.maxSubagentSteps, 14);
  assert.equal(fromRunaway.leaseRenewals, 2);
  assert.equal(fromRunaway.nonConvergingStreaks, 0);
});
