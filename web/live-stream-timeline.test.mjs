import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const timeline = readFileSync(new URL('./live-stream-timeline.js', import.meta.url), 'utf8');
const start = source.indexOf('  const EXECUTION_TRACE_LIMIT');
const end = source.indexOf('  function startFrontendVersionChecks', start);
const scope = { window: {} };
runInNewContext(`${timeline}\n${source.slice(start, end)}`, scope);
const { archive, entries, noteFromHint } = scope.window.LiveStreamTimeline;

test('live text epochs and tool calls interleave without replayed narration or final answer copies', () => {
  let stream = { text: '', tools: [] };
  const delta = (payload) => { stream = { ...stream, ...scope.mergeStreamTextWithProgress(stream, payload) }; };
  const tool = (payload) => { stream = { ...stream, ...scope.appendExecutionStep(stream, payload.label, payload) }; };
  const step = (ordinal, revision, status, label) => ({ ordinal, revision, status, label });
  const first = 'Checking `#334` and **related changes**';
  const second = 'Verifying ' + 'the next file '.repeat(30) + '`tests`';
  delta({ delta: first, textEpoch: 0 });
  tool({ label: first });
  delta({ delta: '', textEpoch: 1 });
  tool({ label: first });
  tool({ label: 'Read', traceRevision: 1, totalCount: 1, step: step(1, 1, 'running', 'read') });
  delta({ delta: second, textEpoch: 1 });
  tool({ label: second.slice(0, 400) });
  delta({ delta: '', textEpoch: 2, archivedText: second });
  tool({ label: 'Check', traceRevision: 2, totalCount: 2, step: step(2, 2, 'running', 'check') });
  tool({ label: 'Read done', traceRevision: 3, totalCount: 2, step: step(1, 3, 'success', 'read') });
  delta({ delta: '', textEpoch: 2, archivedText: second });
  delta({ delta: 'Late event', textEpoch: 1 });
  delta({ delta: 'Final answer', textEpoch: 2 });
  delta({ delta: '', textEpoch: 3, archivedText: null });
  delta({ delta: 'Final answer, updated', textEpoch: 3 });
  assert.equal(stream.text, 'Final answer, updated');
  assert.deepEqual(Array.from(entries(stream, 2).rows, (row) => row.note?.text || row.step.label),
    [first, 'read', second, 'check']);
  assert.equal(entries(stream, 2).rows[1].step.status, 'success');
});

test('authoritative reset recovers buffered prose and enriches a racing snapshot in place', () => {
  const stream = { text: 'Partial', textEpoch: 1 };
  const patch = archive(stream, {}, 2, 0);
  const complete = { textEpoch: 2, archivedText: 'Partial `#334`' };
  const notes = archive({ ...patch, textEpoch: 2 }, complete, 2, 1).timelineNotes;
  assert.deepEqual(Array.from(notes, ({ id, after, text }) => [id, after, text]), [[1, 0, 'Partial `#334`']]);
  assert.equal(archive({ text: '', textEpoch: 1 }, complete, 2, 0).timelineNotes[0].text, 'Partial `#334`');
});

test('host startup and queue hints are live status, not completed narration', () => {
  let stream = { tools: [] };
  for (const payload of [
    { label: '宿主机已收到，正在准备执行…', traceRevision: 0 },
    { label: '正在启动 Copilot CLI…', traceRevision: 0 },
    { label: 'Copilot 引擎启动重试中…', traceRevision: 0 },
    { label: '原会话已失效，正在创建新 Copilot 会话…', traceRevision: 0 },
    { label: '排队中（等待宿主机空余执行名额）…', queued: true, traceRevision: 0 },
    { label: '已排队（当前队列 1 条），将在本轮结束后自动执行…', traceRevision: 0 },
  ]) {
    stream = { ...stream, ...scope.appendExecutionStep(stream, payload.label, payload) };
    assert.equal(entries(stream, 0).rows.length, 0, payload.label);
  }
});

test('distinct notes with the same prefix survive until the visible bounded window is exhausted', () => {
  let stream = {};
  for (let index = 0; index < 106; index++) {
    stream = { ...stream, ...noteFromHint(stream, `This progress prefix stays the same: ${index}`, 0) };
  }
  const window = entries(stream, 0);
  assert.equal(window.rows.length, 100);
  assert.equal(window.omitted, true);
  assert.match(window.rows[0].note.text, /: 6$/);
  assert.match(window.rows.at(-1).note.text, /: 105$/);
});

test('persisted legacy executionTrace sits alongside turns without any trace data', () => {
  const traced = { role: 'assistant', turnId: 'legacy', content: 'Done', executionTrace: ['Read', 'Checked'] };
  const plain = { role: 'assistant', turnId: 'plain', content: 'Done without tools' };
  const ordered = scope.attachCompletedExecutionTraces([traced, plain], []);
  const trace = ordered.find((item) => item._completedExecutionTrace)?._completedExecutionTrace;
  assert.deepEqual(Array.from(trace.tools, (step) => step.label), ['Read', 'Checked']);
  assert.equal(ordered.at(-1), plain);
  assert.equal(ordered.length, 3);
});
