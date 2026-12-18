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
const { noteFromHint, parts } = scope.window.LiveStreamTimeline;

test('ordered parts keep both prose epochs, merge consecutive calls, and ignore legacy echoes', () => {
  let stream = { turnId: 'live', text: '', tools: [] };
  const delta = (textEpoch, delta, extra) => {
    stream = { ...stream, ...scope.mergeStreamTextWithProgress(stream, { textEpoch, delta, ...extra }) };
  };
  const tool = (ordinal, label) => {
    stream = { ...stream, ...scope.appendExecutionStep(stream, label, ordinal ? {
      traceRevision: ordinal, totalCount: ordinal, step: { ordinal, revision: ordinal, label, status: 'running' },
    } : {}) };
  };
  delta(0, 'First narration');
  const firstKey = parts(stream)[0].key;
  tool(0, 'First narration');
  delta(1, '');
  tool(0, 'First narration');
  tool(1, 'Read');
  tool(2, 'Search');
  delta(1, 'Second narration');
  delta(2, '', { archivedText: 'Second narration' });
  tool(3, 'Check');
  delta(2, 'Final answer');
  const sequence = parts(stream);
  assert.equal(sequence[0].key, firstKey);
  assert.deepEqual(Array.from(sequence, (part) => part.text || Array.from(part.rows, (entry) => entry.step?.label)),
    ['First narration', ['Read', 'Search'], 'Second narration', ['Check'], 'Final answer']);
  assert.equal(new Set(Array.from(sequence, (part) => part.key)).size, 5);
});

test('late steps and repeated resets update their original parts without losing observed text', () => {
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
  const sequence = parts(stream);
  assert.deepEqual(Array.from(sequence, (part) => part.text || part.rows[0].step.label),
    [first, 'read', second, 'check', 'Final answer', 'Final answer, updated']);
  assert.equal(sequence[1].rows[0].step.status, 'success');
});

test('non-stepped progress stays between the observed prose epochs at the same tool count', () => {
  let stream = { turnId: 'live', text: '', tools: [] };
  const delta = (textEpoch, text) => {
    stream = { ...stream, ...scope.mergeStreamTextWithProgress(stream, { textEpoch, delta: text }) };
  };
  const note = (label, metadata = {}) => {
    stream = { ...stream, ...scope.appendExecutionStep(stream, label, { traceRevision: 0, ...metadata }) };
  };
  const order = (value, options) => Array.from(parts(value, options), (part) => part.type === 'text' ? part.text
    : [part.active, ...Array.from(part.rows, (row) => row.note?.text || row.step?.label)]);
  note('Initial intent');
  delta(0, 'First prose');
  note('Continuing');
  assert.deepEqual(order(stream), [[false, 'Initial intent'], 'First prose', [true, 'Continuing']]);
  delta(1, '');
  note('Subagent started');
  delta(1, 'Second prose');
  note('Subagent started');
  note('Steering accepted', { steeredTurnId: 'steer', steerRevision: 1 });
  const expected = [[false, 'Initial intent'], 'First prose', [false, 'Continuing', 'Subagent started'],
    'Second prose', [true, 'Subagent started', 'Steering accepted']];
  assert.deepEqual(order(stream), expected);

  const next = { turnId: 'next', text: 'Final prose', tools: [],
    ...noteFromHint({ turnId: 'next' }, 'Next fragment intent', 0) };
  assert.deepEqual(order(scope.combineExecutionTraces([stream, next], next.turnId),
    { completed: true, finalText: next.text }), [
    ...expected.slice(0, -1), [false, 'Subagent started', 'Steering accepted', 'Next fragment intent'], 'Final prose',
  ]);
});

test('a multi-epoch reconnect preserves observed epochs and recovers only evidenced unseen prose', () => {
  let stream = { turnId: 'live', text: '', tools: [] };
  const update = (payload, snapshot) => {
    stream = { ...stream, ...scope.mergeStreamTextWithProgress(stream, payload, snapshot),
      ...(snapshot ? scope.restoreExecutionTrace(stream, payload) : {}) };
  };
  update({ delta: 'Partial' });
  const original = parts(stream)[0].key;
  update({ delta: '', textEpoch: 1 });
  update({ text: 'Current', archivedText: 'Buffered since reconnect', textEpoch: 4, traceRevision: 3, totalCount: 3,
    tools: Array.from({ length: 3 }, (_, i) => ({ ordinal: i + 1, revision: i + 1, label: `Tool ${i + 1}` })) }, true);
  update({ textEpoch: 4, archivedText: 'Buffered since reconnect', delta: '' });
  const sequence = parts(stream);
  assert.equal(sequence[0].key, original);
  assert.deepEqual(Array.from(sequence, (part) => part.text || part.total), ['Partial', 2, 'Buffered since reconnect', 1, 'Current']);
  assert.deepEqual(Array.from(sequence.filter((part) => part.type === 'text'), (part) => part.textEpoch), [0, 3, 4]);
});

test('an authoritative reset fills buffered text without moving its known ordinal boundary', () => {
  let stream = { text: 'Partial', textEpoch: 1, textAfter: 0 };
  stream = { ...stream, ...scope.mergeStreamTextWithProgress(stream, { textEpoch: 2, delta: '' }) };
  const complete = { textEpoch: 2, archivedText: 'Partial `#334`' };
  const enriched = scope.mergeStreamTextWithProgress({ ...stream, totalCount: 1 }, complete);
  assert.deepEqual(Array.from(enriched.textParts, ({ textEpoch, after, text }) => [textEpoch, after, text]),
    [[1, 0, 'Partial `#334`']]);
  assert.equal(scope.mergeStreamTextWithProgress({ text: '', textEpoch: 1 }, complete).textParts[0].text, 'Partial `#334`');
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
    assert.equal(parts(stream).length, 0, payload.label);
  }
});

test('queue metadata stays out of an existing text and tool timeline through completion', () => {
  const queueReason = '排队中（等待宿主机空余执行名额）…';
  const stream = {
    turnId: 'live', queued: true, queuedReason: queueReason, textEpoch: 1, text: 'Result', textAfter: 1,
    textParts: [{ textEpoch: 0, text: 'Checking', after: 0 }],
    totalCount: 1, tools: [{ ordinal: 1, label: 'Read', status: 'success' }],
  };
  const queued = parts(stream);
  const completed = parts({ ...stream, queued: false, queuedReason: '' }, { completed: true });
  const summarize = (items) => Array.from(items, (part) => part.text || part.rows[0].step.label);
  assert.deepEqual(summarize(queued), ['Checking', 'Read', 'Result']);
  assert.deepEqual(summarize(completed), summarize(queued));
  assert.deepEqual(Array.from(completed, (part) => part.key), Array.from(queued, (part) => part.key));
});

test('runaway alert events update only the banner, even before the stream observes the alert', () => {
  const { patchAlert } = scope.window.LiveStreamTimeline;
  const progress = 'Examining the next file';
  let stream = { tools: [], tool: progress };
  for (const [code, label, severity = 'warning'] of [
    ['doom_loop_action_error_nudge', '重复工具循环提醒：同一错误'],
    ['doom_loop_identical_observation_wrapup', '重复工具循环：请输出结论'],
    ['tool_call_cap_wrapup', '运行预算上限：请输出结论'],
    ['doom_loop_periodic_cycle_abort', '重复工具循环熔断：已中止本轮', 'error'],
    ['doom_loop_periodic_cycle_nudge', '重复工具循环提醒：迟到的提醒'],
    ['future_alert', 'A new diagnostic label '.repeat(10).trim()],
  ]) {
    const runawayAlert = { code, label, severity };
    const payload = { label: label.slice(0, 160), runawayAlert, traceRevision: 0 };
    // Both 1:1 handlers calculate the banner and timeline patches from the old stream.
    stream = { ...stream, ...patchAlert(stream, payload),
      ...scope.appendExecutionStep(stream, payload.label, payload) };
    assert.equal(parts(stream, { hint: stream.tool }).length, 0, code);
    assert.equal(stream.tool, progress, code);
    assert.equal(scope.snapshotToolHint(stream, { tool: payload.label, runawayAlert }), progress, code);
    if (severity === 'error') assert.equal(stream.runawayAlert.label, label);
  }
  assert.equal(stream.runawayAlert.code, 'doom_loop_periodic_cycle_abort');
});

test('a genuine progress hint or trace step is not dropped just because an alert is attached', () => {
  const runawayAlert = { code: 'tool_call_cap_wrapup', label: '运行预算上限：请收尾' };
  let stream = { tools: [] };
  const progress = 'Checking the verified result';
  stream = { ...stream, ...scope.appendExecutionStep(stream, progress, { runawayAlert }) };
  stream = { ...stream, ...scope.appendExecutionStep(stream, runawayAlert.label, {
    runawayAlert, traceRevision: 1, totalCount: 1,
    step: { ordinal: 1, revision: 1, status: 'running', label: 'Read file' },
  }) };
  assert.deepEqual(Array.from(parts(stream)[0].rows, (row) => row.note?.text || row.step.label),
    [progress, 'Read file']);
});

test('distinct notes with the same prefix survive until the visible bounded window is exhausted', () => {
  let stream = {};
  for (let index = 0; index < 106; index++) {
    stream = { ...stream, ...noteFromHint(stream, `This progress prefix stays the same: ${index}`, 0) };
  }
  const [window] = parts(stream);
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
  assert.deepEqual(Array.from(parts(trace, { completed: true, finalText: traced.content }), (part) => part.type),
    ['tool_group', 'text']);
  assert.deepEqual(Array.from(parts({}, { completed: true, finalText: plain.content }), (part) => part.type), ['text']);
  assert.equal(ordered.at(-1), plain);
  assert.equal(ordered.length, 3);
});
