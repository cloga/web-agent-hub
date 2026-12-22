import test from 'node:test';
import assert from 'node:assert/strict';
import { createTurnTraceTracker, shouldEmitHostTurnTrace } from '../../shared/turnTrace.mjs';

test('createTurnTraceTracker emits received, idempotent first_delta with ttftMs, and idempotent finish', () => {
  const lines = [];
  let clock = 1000;
  const tracker = createTurnTraceTracker({
    turnId: 't_obs_1',
    sessionId: 's_obs_1',
    hostId: 'h_obs_1',
    adapterType: 'copilot-cli',
    version: '0.2.133',
    requestedModel: 'gpt-5',
    dispatchedAt: 850,
    startedAt: 1000,
    transport: 'pubsub',
    logger: (line) => lines.push(line),
    now: () => clock,
    forceEmit: true,
  });

  assert.equal(tracker.getTtftMs(), null);
  assert.equal(lines.length, 1);
  const received = JSON.parse(lines[0].slice('[turn-trace] '.length));
  assert.equal(received.phase, 'host.received');
  assert.equal(received.ingressToHostMs, 150);

  // Empty delta should not trigger first_delta
  clock = 1100;
  assert.equal(tracker.recordDelta(0), null);
  assert.equal(tracker.getTtftMs(), null);

  // First non-empty delta triggers host.first_delta once
  clock = 1320;
  const first = tracker.recordDelta(12);
  assert.equal(first.phase, 'host.first_delta');
  assert.equal(first.ttftMs, 320);
  assert.equal(tracker.getTtftMs(), 320);

  // Second delta does not emit another first_delta
  clock = 1500;
  assert.equal(tracker.recordDelta(25), null);
  assert.equal(lines.length, 2);

  // Finish emits once and ignores duplicate finish calls
  clock = 2200;
  const done = tracker.finish({
    status: 'completed',
    durationMs: 1200,
    persistMs: 45,
    outputLength: 37,
    effectiveModel: 'gpt-5',
    modelConfirmed: true,
    effortFallback: true,
    toolCalls: 2,
    toolFailures: 0,
  });
  assert.equal(done.phase, 'host.completed');
  assert.equal(done.ttftMs, 320);
  assert.equal(done.deltaCount, 3);
  assert.equal(done.deltaChars, 37);
  assert.equal(done.effortFallback, true);
  assert.equal(tracker.finish({ status: 'failed' }), null);
  assert.equal(lines.length, 3);
});

test('shouldEmitHostTurnTrace stays silent in test env unless explicitly enabled', () => {
  assert.equal(shouldEmitHostTurnTrace({ NODE_ENV: 'test' }), false);
  assert.equal(shouldEmitHostTurnTrace({ NODE_ENV: 'test', HUB_TURN_TRACE: '1' }), true);
  assert.equal(shouldEmitHostTurnTrace({ NODE_ENV: 'production' }), true);
});

test('createTurnTraceTracker preserves receiver binding for class-based loggers', () => {
  class ClassLogger {
    constructor() { this.lines = []; }
    info(line) { this.lines.push(line); }
  }
  const logger = new ClassLogger();
  const tracker = createTurnTraceTracker({ turnId: 't_cls', logger, forceEmit: true });
  tracker.finish({ status: 'completed', durationMs: 50 });
  assert.equal(logger.lines.length, 2);
});
