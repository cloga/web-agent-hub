import assert from 'node:assert/strict';
import test from 'node:test';
import { ToolTrace } from '../../shared/tool-trace.mjs';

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
