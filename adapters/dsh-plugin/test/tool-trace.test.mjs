import assert from 'node:assert/strict';
import test from 'node:test';
import { ToolTrace } from '../../shared/tool-trace.mjs';
import { classifyToolFailure, summarizeToolExecutions } from '../../shared/tool-telemetry.mjs';

test('only real identities enter the trace; parallel settlements update their own rows', () => {
  const trace = new ToolTrace();
  trace.record();
  assert.equal(trace.snapshot().totalCount, 0);
  const start = (id, at) => trace.record({ id, phase: 'start', name: 'read', at });
  const finish = (id, at, success) => trace.record({ id, phase: 'finish', at, success });
  start('private-a', 100);
  start('private-a', 100); // replay from a second source
  finish('private-b', 170, false); // terminal event delivered before its start
  finish('private-a', 180, true);
  start('private-b', 120);
  finish('private-b', 170, false);
  start('private-a', 100);
  assert.equal(trace.snapshot().totalCount, 2);
  assert.deepEqual(trace.snapshot().tools.map(({ label, status, durationMs }) => ({ label, status, durationMs })), [
    { label: 'read', status: 'success', durationMs: 80 },
    { label: 'read', status: 'failed', durationMs: 50 },
  ]);
  assert.doesNotMatch(JSON.stringify(trace.snapshot()), /private-/);
  trace.record({ phase: 'start', name: 'read' });
  assert.equal(trace.snapshot().totalCount, 2);
  assert.equal(trace.snapshot().traceIncomplete, true);
});

test('evicted IDs remain counted once; a new turn starts from zero', () => {
  const trace = new ToolTrace();
  for (let i = 0; i < 100; i++) trace.record({ id: `${i}`, phase: 'start', name: 'read' });
  trace.record({ id: '0', phase: 'finish', success: false });
  trace.record({ id: '0', phase: 'start', name: 'read' });
  assert.equal(trace.snapshot().totalCount, 100);
  assert.equal(trace.snapshot().tools.length, 80);
  assert.equal(trace.snapshot().tools[0].ordinal, 21);
  assert.equal(new ToolTrace().snapshot().totalCount, 0);
});

test('timing is omitted without ordered timestamps and intent activity is not counted', () => {
  const trace = new ToolTrace();
  trace.record({ id: 'intent', phase: 'finish', at: 20, success: true });
  assert.equal(trace.snapshot().traceIncomplete, true);
  trace.record({ id: 'intent', phase: 'start', name: 'report_intent', at: 10 });
  assert.equal(trace.snapshot().traceIncomplete, false);
  trace.record({ id: 'untimed', name: 'read', phase: 'finish', success: undefined });
  trace.record({ id: 'skewed', phase: 'start', name: 'read', at: 200 });
  trace.record({ id: 'skewed', phase: 'finish', at: 100, success: false });
  assert.equal(trace.snapshot().totalCount, 2);
  assert.deepEqual(trace.snapshot().tools.map(({ status }) => status), ['finished', 'failed']);
  assert.ok(trace.snapshot().tools.every((row) => row.durationMs === undefined));
});
test('tool taxonomy uses structured status before prose and never returns error payloads', () => {
  const fixtures = [
    [{ statusCode: 404, message: 'Forbidden: PRIVATE' }, 'not_found'],
    [{ response: { status: 403 } }, 'auth_or_permission'],
    ['HTTP 504 gateway timeout', 'timeout'],
    [{ code: '429' }, 'rate_limit'],
    [{ message: 'schema mismatch' }, 'schema_or_validation'],
    [{ code: 'ENOTFOUND' }, 'network_or_upstream'],
    [{ args: { error: 'HTTP 404' }, message: 'opaque error 404 bytes' }, 'tool_error'],
    [new Error('ENOENT: private path'), 'not_found'],
  ];
  for (const [source, kind] of fixtures) assert.equal(classifyToolFailure(source), kind);
});

test('tool telemetry keeps exact classified failures despite a bounded per-tool breakdown', () => {
  const trace = new ToolTrace();
  trace.record({ id: 'miss', name: 'grep', phase: 'start', at: 9, args: 'PRIVATE' });
  const done = { id: 'miss', phase: 'finish', success: false, at: 300, errorKind: 'not_found', error: 'PRIVATE' };
  assert.equal(trace.record(done).errorKind, 'not_found');
  assert.equal(trace.record(done), undefined);
  trace.record({ id: 'intent-ok', name: 'report_intent', phase: 'start', at: 0 });
  trace.record({ id: 'intent-ok', phase: 'finish', success: true, at: 10 });
  trace.record({ id: 'intent-fail', phase: 'finish', success: false, errorKind: 'timeout', at: 10 });
  trace.record({ id: 'intent-fail', name: 'report_intent', phase: 'start', at: 0 });
  assert.deepEqual(trace.telemetry(), {
    toolFailures: 2, actionableToolFailures: 1, failureKinds: { not_found: 1, timeout: 1 },
    toolBreakdownTruncated: false,
    toolBreakdown: [
      { tool: 'grep', calls: 1, failures: { not_found: 1 }, latency: { buckets: [0, 0, 0, 1], totalMs: 291, maxMs: 291 } },
      { tool: 'report_intent', calls: 1, failures: { timeout: 1 }, latency: { buckets: [1], totalMs: 10, maxMs: 10 } },
    ],
  });
  const overBudget = summarizeToolExecutions(Array.from({ length: 32 }, (_, i) => ({
    name: i === 0 ? 'ghp_PRIVATE' : `test_${'a'.repeat(55)}${i}`, status: 'failed',
    errorKind: 'PRIVATE', start: 5, end: 86400005,
  })));
  assert.ok(overBudget.toolBreakdown.length < 16);
  assert.ok(Buffer.byteLength(JSON.stringify(overBudget.toolBreakdown)) <= 2048);
  assert.equal(overBudget.failureKinds.tool_error, 32);
  assert.equal(overBudget.toolBreakdownTruncated, true);
  assert.doesNotMatch(JSON.stringify(overBudget), /PRIVATE/);
});

test('long signed call IDs (>256 chars) settle accurately without marking trace incomplete', () => {
  const trace = new ToolTrace();
  const sharedPrefix = `call_signed_${'A'.repeat(300)}|`;
  const idA = `${sharedPrefix}${'1'.repeat(150)}`;
  const idB = `${sharedPrefix}${'2'.repeat(150)}`;
  assert.ok(idA.length > 450 && idB.length > 450);

  const stepAStart = trace.record({ id: idA, phase: 'start', name: 'create_goal', at: 1000 });
  const stepAFinish = trace.record({ id: idA, phase: 'finish', at: 1050, success: true });
  const stepBStart = trace.record({ id: idB, phase: 'start', name: 'pwsh', at: 1100 });
  const stepBFinish = trace.record({ id: idB, phase: 'finish', at: 1220, success: false });

  assert.equal(stepAStart?.ordinal, 1);
  assert.equal(stepAFinish?.status, 'success');
  assert.equal(stepBStart?.ordinal, 2);
  assert.equal(stepBFinish?.status, 'failed');

  const snap = trace.snapshot();
  assert.equal(snap.traceIncomplete, false);
  assert.equal(snap.totalCount, 2);
  assert.deepEqual(
    snap.tools.map(({ ordinal, label, status, durationMs }) => ({ ordinal, label, status, durationMs })),
    [
      { ordinal: 1, label: 'create_goal', status: 'success', durationMs: 50 },
      { ordinal: 2, label: 'pwsh', status: 'failed', durationMs: 120 },
    ],
  );
  assert.doesNotMatch(JSON.stringify(snap), /call_signed_/);

  // Pathologically oversized IDs (>65536 chars) are still rejected safely.
  trace.record({ id: 'x'.repeat(70000), phase: 'start', name: 'read', at: 1300 });
  assert.equal(trace.snapshot().totalCount, 2);
  assert.equal(trace.snapshot().traceIncomplete, true);
});

