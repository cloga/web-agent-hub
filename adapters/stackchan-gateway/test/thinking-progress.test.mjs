import assert from 'node:assert/strict';
import test from 'node:test';

import {
  summarizeThinkingToolLabel,
  formatThinkingHardwareText,
  formatThinkingStageText,
  createThinkingProgressTracker,
} from '../src/thinkingProgress.mjs';

test('summarizeThinkingToolLabel maps known tools and trims generic labels', () => {
  assert.equal(summarizeThinkingToolLabel({ name: 'smart_home_list', label: 'Listing devices' }), '查询智能家居');
  assert.equal(summarizeThinkingToolLabel({ name: 'tv_play_video', label: '播放电视《航拍中国》' }), '检索电视片源');
  assert.equal(summarizeThinkingToolLabel({ name: 'web_search', label: 'Searching web' }), '上网查询资料');
  assert.equal(summarizeThinkingToolLabel({ name: 'device_take_photo' }), '拍照观察中');
  assert.equal(summarizeThinkingToolLabel({ name: 'ask_host_readonly', label: '查询宿主机日志' }), '查询宿主机');
  assert.equal(summarizeThinkingToolLabel({ label: '正在执行：分析财务报表与异常明细数据。' }, { maxChars: 10 }), '分析财务报表与异常…');
  assert.equal(summarizeThinkingToolLabel({}), '正在思考');
});

test('formatThinkingHardwareText and formatThinkingStageText include step and elapsed seconds', () => {
  assert.equal(formatThinkingHardwareText({ stepLabel: '正在思考', elapsedSec: 0, stepCount: 0 }), '正在思考…');
  assert.equal(formatThinkingHardwareText({ stepLabel: '正在思考', elapsedSec: 5, stepCount: 0 }), '正在思考 · 5s');
  assert.equal(formatThinkingHardwareText({ stepLabel: '查询智能家居', elapsedSec: 12, stepCount: 3 }), '3步·查询智能家居 · 12s');
  assert.equal(formatThinkingStageText({ stepLabel: '查询智能家居', elapsedSec: 12, stepCount: 3 }), '第 3 步：查询智能家居 · 已用 12s');
});

test('createThinkingProgressTracker pushes initial, tool, and periodic elapsed updates and stops cleanly', async () => {
  let fakeNow = 10_000;
  const hardwareBubbles = [];
  const stageUpdates = [];
  let suppressHardware = false;

  const device = { id: 'sc-1', conn: { readyState: 'open' } };
  const hardwareCtrl = {
    showScreenBubble: (_dev, text) => { hardwareBubbles.push(text); return true; },
  };
  const stage = {
    updateSubtitle: (payload) => { stageUpdates.push(payload); },
  };

  const tracker = createThinkingProgressTracker({
    device,
    hardwareCtrl,
    stage,
    startedAt: fakeNow,
    intervalMs: 500,
    minPushGapMs: 800,
    shouldSuppressHardware: () => suppressHardware,
    now: () => fakeNow,
  });

  tracker.start();
  // Fast replies skip initial hardware bubble flicker; stage updates immediately.
  assert.deepEqual(hardwareBubbles, []);
  assert.equal(stageUpdates.at(-1)?.text, '正在思考…');

  // First real tool event pushes immediately to hardware screen and stage.
  fakeNow += 300;
  tracker.onToolEvent({ name: 'smart_home_list', label: 'Listing devices', phase: 'start', totalCount: 1 });
  assert.deepEqual(hardwareBubbles, ['查询智能家居']);
  assert.equal(stageUpdates.at(-1)?.text, '第 1 步：查询智能家居');

  // Within minPushGapMs, hardware bubble is throttled while stage updates immediately.
  fakeNow += 200;
  tracker.onToolEvent({ name: 'device_get_diagnostics', phase: 'start', totalCount: 2 });
  assert.equal(hardwareBubbles.length, 1);
  assert.equal(stageUpdates.at(-1)?.text, '第 2 步：读取设备诊断');

  // Past minPushGapMs and >= 1s elapsed, hardware bubble updates with elapsed seconds.
  fakeNow += 2000; // total elapsed = 2.5s -> 2s
  tracker.onToolEvent({ name: 'web_search', label: 'Searching', phase: 'start', totalCount: 3 });
  assert.equal(hardwareBubbles.at(-1), '3步·上网查询资料 · 2s');
  assert.equal(stageUpdates.at(-1)?.text, '第 3 步：上网查询资料 · 已用 2s');

  // When hardware is suppressed (e.g. thinkingCue audio active), only stage updates.
  suppressHardware = true;
  fakeNow += 3000;
  tracker.onToolEvent({ name: 'device_take_photo', phase: 'start', totalCount: 4 });
  assert.equal(hardwareBubbles.length, 2);
  assert.equal(stageUpdates.at(-1)?.text, '第 4 步：拍照观察中 · 已用 5s');

  // After stop(), no further updates are emitted.
  tracker.stop();
  suppressHardware = false;
  fakeNow += 4000;
  tracker.onToolEvent({ name: 'music_control', phase: 'start', totalCount: 5 });
  assert.equal(hardwareBubbles.length, 2);
  assert.equal(stageUpdates.length, 5);
  assert.equal(tracker.isStopped(), true);
});
