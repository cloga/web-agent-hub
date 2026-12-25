import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const timeline = readFileSync(new URL('./live-stream-timeline.js', import.meta.url), 'utf8');
const executionTrace = readFileSync(new URL('./execution-trace.js', import.meta.url), 'utf8');
const start = source.indexOf('  function executionTraceTitle(');
const end = source.indexOf('  function startFrontendVersionChecks', start);
const scope = { window: {} };
runInNewContext(`${timeline}\n${executionTrace}\nObject.assign(globalThis, window.HubExecutionTrace);\n${source.slice(start, end)}`, scope);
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

test('info-severity progress alert renders with .is-info class and deduplicates echo hints', () => {
  const { patchAlert, update } = scope.window.LiveStreamTimeline;
  const progress = 'Running integration tests';
  const infoAlert = {
    code: 'step_progress_info',
    severity: 'info',
    label: '运行进度提示：已执行 20 步，仍在持续推进中',
  };
  let stream = { tools: [], tool: progress };
  const payload = { label: infoAlert.label, runawayAlert: infoAlert, traceRevision: 0 };
  stream = {
    ...stream,
    ...patchAlert(stream, payload),
    ...scope.appendExecutionStep(stream, payload.label, payload),
  };
  assert.equal(stream.runawayAlert.severity, 'info');
  assert.equal(stream.runawayAlert.label, infoAlert.label);
  assert.equal(parts(stream, { hint: stream.tool }).length, 0);
  assert.equal(stream.tool, progress);
  assert.equal(scope.snapshotToolHint(stream, { tool: infoAlert.label, runawayAlert: infoAlert }), progress);
  // Standalone 运行进度提示： hint without runawayAlert is also filtered out as a runaway hint.
  assert.equal(parts({ tools: [] }, { hint: '运行进度提示：已执行 15 步' }).length, 0);

  // Verify updateAlert sets .is-info, warning base class, and .is-error via update().
  let bannerNode = null;
  const prevDocument = scope.document;
  scope.document = {
    createElement(tag) {
      const attrs = {};
      return {
        tagName: tag.toUpperCase(),
        className: '',
        dataset: {},
        textContent: '',
        setAttribute(k, v) { attrs[k] = v; },
        getAttribute(k) { return attrs[k]; },
        remove() { if (bannerNode === this) bannerNode = null; },
      };
    },
  };
  try {
    const timelineEl = {
      firstElementChild: null,
      querySelectorAll() { return []; },
      querySelector(sel) { return sel === ':scope > [data-live-runaway-alert]' ? bannerNode : null; },
      appendChild(node) { bannerNode = node; return node; },
    };
    update(timelineEl, stream, {});
    assert.ok(bannerNode);
    assert.equal(bannerNode.className, 'live-runaway-alert is-info');
    assert.equal(bannerNode.dataset.severity, 'info');
    assert.equal(bannerNode.textContent, infoAlert.label);

    update(timelineEl, { ...stream, runawayAlert: { code: 'tool_call_cap_wrapup', severity: 'warning', label: '运行预算告警：请收尾' } }, {});
    assert.equal(bannerNode.className, 'live-runaway-alert');
    assert.equal(bannerNode.dataset.severity, 'warning');

    update(timelineEl, { ...stream, runawayAlert: { code: 'tool_call_cap_abort', severity: 'error', label: '运行预算熔断：已中止' } }, {});
    assert.equal(bannerNode.className, 'live-runaway-alert is-error');
    assert.equal(bannerNode.dataset.severity, 'error');
  } finally {
    scope.document = prevDocument;
  }
});

test('warning and error alerts are not downgraded by a subsequent info alert', () => {
  const { patchAlert, mergeAlerts } = scope.window.LiveStreamTimeline;
  const info = { code: 'step_progress_info', severity: 'info', label: '运行进度提示：已执行 25 步' };
  const warning = { code: 'tool_call_cap_wrapup', severity: 'warning', label: '运行预算告警：请收尾' };
  const error = { code: 'tool_call_cap_abort', severity: 'error', label: '运行预算熔断：已中止' };

  // info -> warning upgrades, warning -> info does NOT downgrade
  let stream = { ...patchAlert({}, { runawayAlert: info }) };
  assert.equal(stream.runawayAlert.severity, 'info');
  stream = { ...stream, ...patchAlert(stream, { runawayAlert: warning }) };
  assert.equal(stream.runawayAlert.severity, 'warning');
  assert.equal(patchAlert(stream, { runawayAlert: info }).runawayAlert, undefined);
  assert.equal(stream.runawayAlert.severity, 'warning');

  // warning -> error upgrades, error -> warning / info do NOT downgrade
  stream = { ...stream, ...patchAlert(stream, { runawayAlert: error }) };
  assert.equal(stream.runawayAlert.severity, 'error');
  assert.equal(patchAlert(stream, { runawayAlert: warning }).runawayAlert, undefined);
  assert.equal(patchAlert(stream, { runawayAlert: info }).runawayAlert, undefined);
  assert.equal(stream.runawayAlert.severity, 'error');

  // mergeAlerts enforces the same precedence (error > warning > info)
  assert.equal(mergeAlerts([{ runawayAlert: warning }, { runawayAlert: info }]).runawayAlert.severity, 'warning');
  assert.equal(mergeAlerts([{ runawayAlert: error }, { runawayAlert: info }]).runawayAlert.severity, 'error');
  assert.equal(mergeAlerts([{ runawayAlert: info }, { runawayAlert: warning }]).runawayAlert.severity, 'warning');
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

test('mid-turn steer splits pre-steer prose and tool groups before the steer and post-steer after', () => {
  const { segments, splitCompletedTimelines, placeLiveSteerSegments } = scope.window.LiveStreamTimeline;
  let stream = { turnId: 'root', text: '', tools: [], steeredTurnIds: [] };
  const delta = (textEpoch, text, extra) => {
    stream = { ...stream, ...scope.mergeStreamTextWithProgress(stream, { textEpoch, delta: text, ...extra }) };
  };
  const tool = (ordinal, label) => {
    stream = { ...stream, ...scope.appendExecutionStep(stream, label, {
      traceRevision: ordinal, totalCount: ordinal, step: { ordinal, revision: ordinal, label, status: 'success' },
    }) };
  };
  const steer = (steeredTurnId) => {
    stream = { ...stream, steeredTurnIds: [...stream.steeredTurnIds, steeredTurnId],
      ...scope.appendExecutionStep(stream, '⚡ 已插队注入新指令，正在转向当前任务…', { steeredTurnId, steerRevision: stream.steeredTurnIds.length + 1 }) };
  };
  delta(0, 'Initial plan');
  tool(1, 'Inspect job');
  tool(2, 'Check UI');
  delta(1, 'Found two issues');
  delta(2, '', { archivedText: 'Found two issues' });
  tool(3, 'Query tenant');
  steer('steer-1');
  delta(2, 'Searching Teams now');
  tool(4, 'Search Teams');
  delta(3, 'Found sample TSV');

  const summarize = (list) => Array.from(list, (part) => part.type === 'text' ? part.text : [part.active, part.total]);
  const split = segments(stream, [{ turnId: 'steer-1', at: 0 }]);
  assert.equal(split.before.length, 1);
  assert.equal(split.before[0].turnId, 'steer-1');
  assert.deepEqual(summarize(split.before[0].parts), ['Initial plan', [false, 2], 'Found two issues', [false, 1]]);
  assert.deepEqual(summarize(split.tail), ['Searching Teams now', [false, 1], 'Found sample TSV']);

  // Live placement puts pre-steer segment immediately before the steered user message.
  const u1 = { role: 'user', messageId: 'm1', turnId: 'root', content: 'Run FSR job' };
  const u2 = { role: 'user', messageId: 'm2', turnId: 'steer-1', content: 'Search Xin Teams' };
  const before = new Map();
  const covered = new Set();
  const prompts = new Map([[u1.turnId, u1], [u2.turnId, u2]]);
  const placed = placeLiveSteerSegments(stream, [u1, u2], prompts, before, covered, {
    getMessageTimestampMs: () => 0, coveredAssistantProgress: () => [],
  });
  assert.equal(placed.length, 1);
  assert.equal(before.get(u2)?.[0]?._steerSegmentAnchor?.beforeTurnId, 'steer-1');

  // Completed trace keeps pre-steer segment before u2 and trims final reply to post-steer tail.
  const finalMsg = { role: 'assistant', messageId: 'm3', turnId: 'root', content: 'Found sample TSV', steeredTurnIds: ['steer-1'] };
  const done = splitCompletedTimelines([u1, u2, finalMsg], new Map([[finalMsg, stream]]), () => 0);
  assert.deepEqual(Array.from(done.orderedMessages, (item) => item._steerSegmentAnchor?.beforeTurnId || item.messageId),
    ['m1', 'steer-1', 'm2', 'm3']);
  assert.deepEqual(summarize(done.overrides.get(finalMsg)), ['Searching Teams now', [false, 1], 'Found sample TSV']);
});

test('multiple steers, early empty steer, combineTraces, and timestamp fallback all split cleanly', () => {
  const { segments, recordSteerPoint } = scope.window.LiveStreamTimeline;
  const summarize = (list) => Array.from(list, (part) => part.type === 'text' ? part.text : part.total);

  // Early steer before any output emits no empty pre-steer segment.
  let early = { turnId: 't0', text: '', tools: [] };
  early = { ...early, ...recordSteerPoint(early, 's0', 0, { authoritative: true }), text: 'After early steer' };
  const earlySplit = segments(early, [{ turnId: 's0', at: 0 }]);
  assert.equal(earlySplit.before.length, 0);
  assert.deepEqual(summarize(earlySplit.tail), ['After early steer']);

  // Multiple steers in one turn split into 3 chronological segments.
  const multi = {
    turnId: 't1', totalCount: 3, textEpoch: 2, text: 'Third', textAfter: 3,
    textParts: [{ textEpoch: 0, text: 'First', after: 0 }, { textEpoch: 1, text: 'Second', after: 1 }],
    tools: [1, 2, 3].map((ordinal) => ({ ordinal, revision: ordinal, label: `Tool ${ordinal}`, status: 'success' })),
    steerPoints: [
      { turnId: 's1', after: 1, afterEpoch: 0, authoritative: true },
      { turnId: 's2', after: 2, afterEpoch: 1, authoritative: true },
    ],
  };
  const multiSplit = segments(multi, [{ turnId: 's1' }, { turnId: 's2' }]);
  assert.deepEqual(Array.from(multiSplit.before, (seg) => [seg.turnId, summarize(seg.parts)]), [
    ['s1', ['First', 1]],
    ['s2', ['Second', 1]],
  ]);
  assert.deepEqual(summarize(multiSplit.tail), [1, 'Third']);

  // combineTraces preserves and offsets steerPoints.
  const combined = scope.combineExecutionTraces([
    { turnId: 'frag', totalCount: 2, tools: [{ ordinal: 1, label: 'A' }, { ordinal: 2, label: 'B' }] },
    multi,
  ], 't1');
  assert.deepEqual(Array.from(combined.steerPoints, (pt) => [pt.turnId, pt.after]), [['s1', 3], ['s2', 4]]);

  // Timestamp fallback splits tools when steerPoints were not observed live (e.g. reconnect).
  const reconnect = {
    turnId: 't2', totalCount: 2, text: 'Done', textAfter: 2,
    tools: [
      { ordinal: 1, label: 'Before', at: 1000, status: 'success' },
      { ordinal: 2, label: 'After', at: 3000, status: 'success' },
    ],
  };
  const fallbackSplit = segments(reconnect, [{ turnId: 's-late', at: 2000 }]);
  assert.equal(fallbackSplit.before.length, 1);
  assert.deepEqual(summarize(fallbackSplit.before[0].parts), [1]);
  assert.deepEqual(summarize(fallbackSplit.tail), [1, 'Done']);

  // Completed split never moves finalKey into pre-steer segment even when textEpoch did not bump.
  const sameEpoch = {
    turnId: 't3', totalCount: 1, textEpoch: 0, text: 'Pre-steer draft', textAfter: 0,
    tools: [{ ordinal: 1, label: 'Work', status: 'success' }],
    steeredTurnIds: ['s3'],
    steerPoints: [{ turnId: 's3', after: 1, afterEpoch: 0, authoritative: true }],
  };
  const u1 = { role: 'user', messageId: 'm1', turnId: 't3', content: 'Start' };
  const u2 = { role: 'user', messageId: 'm2', turnId: 's3', content: 'Steer' };
  const finalMsg = { role: 'assistant', messageId: 'm3', turnId: 't3', content: 'Final post-steer answer', steeredTurnIds: ['s3'] };
  const doneSame = scope.window.LiveStreamTimeline.splitCompletedTimelines([u1, u2, finalMsg], new Map([[finalMsg, sameEpoch]]), () => 0);
  assert.deepEqual(summarize(doneSame.overrides.get(finalMsg)), ['Final post-steer answer']);

  // steerSplitKey detects running->success transition and provisional->authoritative upgrade.
  const { steerSplitKey } = scope.window.LiveStreamTimeline;
  const prompts = [{ turnId: 's4', at: 0 }];
  const runningStream = {
    turnId: 't4', totalCount: 2,
    tools: [{ ordinal: 1, label: 'A', status: 'success' }, { ordinal: 2, label: 'B', status: 'running' }],
    steerPoints: [{ turnId: 's4', after: 2, authoritative: false }],
  };
  const finishedStream = {
    ...runningStream,
    tools: [{ ordinal: 1, label: 'A', status: 'success' }, { ordinal: 2, label: 'B', status: 'success' }],
  };
  const authStream = {
    ...finishedStream,
    steerPoints: [{ turnId: 's4', after: 2, authoritative: true }],
  };
  assert.notEqual(steerSplitKey(runningStream, prompts), steerSplitKey(finishedStream, prompts));
  assert.notEqual(steerSplitKey(finishedStream, prompts), steerSplitKey(authStream, prompts));
});

test('subagent progress notes coalesce in place and trace title clarifies segment vs cumulative counts', () => {
  let stream = {
    turnId: 'sub1',
    traceRevision: 40,
    totalCount: 40,
    textEpoch: 1,
    textParts: [{ textEpoch: 0, text: 'Earlier prose', after: 39 }],
    tools: [{ ordinal: 40, revision: 40, label: 'read_agent', status: 'running' }],
  };
  stream = { ...stream, ...noteFromHint(stream, '子代理启动：hub-core-api-bridge-sync', 40) };
  stream = { ...stream, ...noteFromHint(stream, '子代理 hub-core-api-bridge-sync（第 261 步）：正在调用 powershell：test A', 40) };
  stream = { ...stream, ...noteFromHint(stream, '子代理 explore（第 12 步）：正在调用 grep', 40) };
  stream = { ...stream, ...noteFromHint(stream, '子代理 hub-core-api-bridge-sync（第 263 步）：正在调用 powershell：test B', 40) };
  stream = { ...stream, ...noteFromHint(stream, '子代理 explore（第 15 步）：正在调用 view', 40) };

  // In-place coalescing keeps 1 start row + 1 latest progress row per subagent.
  assert.deepEqual(
    Array.from(stream.timelineNotes, (n) => n.text),
    [
      '子代理启动：hub-core-api-bridge-sync',
      '子代理 hub-core-api-bridge-sync（第 263 步）：正在调用 powershell：test B',
      '子代理 explore（第 15 步）：正在调用 view',
    ],
  );

  // parts() also coalesces replayed/persisted notes and computes subagent step totals + segment offset.
  const replayed = {
    ...stream,
    timelineNotes: [
      { id: 1, text: '子代理 hub-core-api-bridge-sync（第 261 步）：正在调用 powershell：test A', after: 40, afterEpoch: 0 },
      { id: 2, text: '子代理 hub-core-api-bridge-sync（第 263 步）：正在调用 powershell：test B', after: 40, afterEpoch: 0 },
      { id: 3, text: '子代理完成：hub-core-api-bridge-sync（共 265 步）', after: 40, afterEpoch: 0 },
    ],
  };
  const timelineParts = parts(replayed);
  const tailGroup = timelineParts.at(-1);
  assert.equal(tailGroup.type, 'tool_group');
  assert.equal(tailGroup.from, 39);
  assert.equal(tailGroup.total, 1);
  assert.equal(tailGroup.subagentCount, 1);
  assert.equal(tailGroup.subagentSteps, 265);
  assert.deepEqual(
    Array.from(tailGroup.rows, (r) => (r.ordinal ? `tool:${r.ordinal}` : `${r.subagent?.kind}:${r.note.text}`)),
    [
      'tool:40',
      'progress:子代理 hub-core-api-bridge-sync（第 263 步）：正在调用 powershell：test B',
      'completed:子代理完成：hub-core-api-bridge-sync（共 265 步）',
    ],
  );

  // Header label distinguishes single cumulative trace from multi-segment main call count + subagent steps.
  assert.equal(scope.executionTraceTitle(stream, 5), '执行轨迹（累计 5 次）');
  assert.equal(
    scope.executionTraceTitle(stream, 1, { segmented: true, subagentCount: 1, subagentSteps: 263 }),
    '执行轨迹（本段 1 次主调用 · 子代理 263 步）',
  );
  assert.equal(
    scope.executionTraceTitle(stream, 2, { segmented: true, subagentCount: 2, subagentSteps: 278 }),
    '执行轨迹（本段 2 次主调用 · 2 个子代理共 278 步）',
  );
  assert.equal(
    scope.executionTraceTitle({ traceRevision: undefined }, 1, { segmented: true, subagentCount: 1, subagentSteps: 10 }),
    '执行轨迹（调用总数未知）',
  );
});

test('isTaskCompleteFinishPayload detects successful task_complete finish events and ignores failures/other tools', () => {
  const { isTaskCompleteFinishPayload } = scope.window.LiveStreamTimeline;
  assert.equal(isTaskCompleteFinishPayload({ phase: 'finish', name: 'task_complete', success: true }), true);
  assert.equal(isTaskCompleteFinishPayload({ step: { name: 'task_complete', status: 'success' } }), true);
  assert.equal(isTaskCompleteFinishPayload({ label: 'task_complete 完成，正在收尾…' }), true);
  assert.equal(isTaskCompleteFinishPayload({ phase: 'start', name: 'task_complete' }), false);
  assert.equal(isTaskCompleteFinishPayload({ phase: 'finish', name: 'task_complete', success: false }), false);
  assert.equal(isTaskCompleteFinishPayload({ step: { name: 'task_complete', status: 'failed' } }), false);
  assert.equal(isTaskCompleteFinishPayload({ phase: 'finish', name: 'powershell', success: true }), false);
});

test('shouldClearStreamOnReconcile matches steeredTurnIds and clears idle stale/post-task_complete direct streams safely', () => {
  const { shouldClearStreamOnReconcile } = scope.window.LiveStreamTimeline;
  const isTerminal = (m) => Boolean(m?.turnId && m.role === 'assistant');
  const directSession = { sessionId: 's1', kind: 'direct', isSuperMaster: false };
  const now = 1_700_000_100_000;

  // 1) Terminal message matching a steeredTurnId clears the stream.
  assert.deepEqual({ ...shouldClearStreamOnReconcile({
    stream: { turnId: 't_root', steeredTurnIds: ['t_steer_1'] },
    streamingTurnId: 't_root',
    incoming: [{ turnId: 't_steer_1', role: 'assistant' }],
    isTurnTerminalMessage: isTerminal,
    hostSessionActive: true,
    session: directSession,
    now,
  }) }, { clear: true, reason: 'terminal_message' });

  // 2) Online idle host after task_complete finish (>= 5s) clears stale bubble even if turn.done was missed.
  assert.deepEqual({ ...shouldClearStreamOnReconcile({
    stream: {
      turnId: 't_1',
      tool: 'task_complete 完成，正在收尾…',
      tools: [{ name: 'task_complete', status: 'success' }],
      lastProgressAt: now - 5500,
    },
    streamingTurnId: 't_1',
    incoming: [],
    isTurnTerminalMessage: isTerminal,
    hostSessionActive: false,
    hostOnline: true,
    isRelaySession: false,
    session: directSession,
    now,
  }) }, { clear: true, reason: 'idle_after_task_complete' });

  // 3) Online idle host after >= 30s silence without running tools clears stale bubble.
  assert.deepEqual({ ...shouldClearStreamOnReconcile({
    stream: { turnId: 't_2', tools: [{ name: 'grep', status: 'success' }], lastProgressAt: now - 31_000 },
    streamingTurnId: 't_2',
    incoming: [],
    isTurnTerminalMessage: isTerminal,
    hostSessionActive: false,
    hostOnline: true,
    session: directSession,
    now,
  }) }, { clear: true, reason: 'idle_stale_stream' });

  // 4) Safety guards: never clear awaiting, queued, offline, active-host, running-tool, relay, or Super Master streams.
  const baseStale = {
    stream: { turnId: 't_3', tools: [{ name: 'task_complete', status: 'success' }], lastProgressAt: now - 40_000 },
    streamingTurnId: 't_3',
    incoming: [],
    isTurnTerminalMessage: isTerminal,
    hostSessionActive: false,
    hostOnline: true,
    isRelaySession: false,
    session: directSession,
    now,
  };
  assert.equal(shouldClearStreamOnReconcile({ ...baseStale, stream: { ...baseStale.stream, awaiting: true } }).clear, false);
  assert.equal(shouldClearStreamOnReconcile({ ...baseStale, stream: { ...baseStale.stream, queued: true } }).clear, false);
  assert.equal(shouldClearStreamOnReconcile({ ...baseStale, hostOnline: false }).clear, false);
  assert.equal(shouldClearStreamOnReconcile({ ...baseStale, hostSessionActive: true }).clear, false);
  assert.equal(shouldClearStreamOnReconcile({ ...baseStale, isRelaySession: true }).clear, false);
  assert.equal(shouldClearStreamOnReconcile({ ...baseStale, session: { ...directSession, isSuperMaster: true } }).clear, false);
  assert.equal(shouldClearStreamOnReconcile({
    ...baseStale,
    stream: { ...baseStale.stream, tools: [{ name: 'powershell', status: 'running' }] },
  }).clear, false);

  // 5) Real API idle response omits hostSessionActive; loadMessages normalizes via data.session ? Boolean(data.hostSessionActive) : undefined.
  const idleApiData = { session: directSession, messages: [] };
  assert.deepEqual({ ...shouldClearStreamOnReconcile({
    ...baseStale,
    hostSessionActive: idleApiData.session ? Boolean(idleApiData.hostSessionActive) : undefined,
  }) }, { clear: true, reason: 'idle_after_task_complete' });
  assert.equal(shouldClearStreamOnReconcile({ ...baseStale, hostSessionActive: undefined }).clear, false);
});



