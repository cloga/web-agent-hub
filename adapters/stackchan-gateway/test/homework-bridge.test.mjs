import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  HOMEWORK_STRICTNESS_LEVELS,
  HOMEWORK_SOCRATIC_PROMPT_HINT,
  parseVlmPostureVerdict,
  buildHomeworkParentSummary,
  createHomeworkController,
} from '../src/homeworkBridge.mjs';

const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeClock(initialMs = 1_700_000_000_000) {
  let t = initialMs;
  return {
    now: () => t,
    advance: (deltaMs) => { t += deltaMs; return t; },
    set: (nextMs) => { t = nextMs; return t; },
  };
}

describe('parseVlmPostureVerdict & buildHomeworkParentSummary', () => {
  it('parses plain JSON, fenced JSON, prose-wrapped JSON, objects, and natural CN/EN keywords', () => {
    assert.deepEqual(
      parseVlmPostureVerdict('{"status":"slouching","reason":"头离桌面太近"}'),
      { status: 'slouching', reason: '头离桌面太近' },
    );

    assert.deepEqual(
      parseVlmPostureVerdict('```json\n{"status":"distracted","reason":"在玩手机"}\n```'),
      { status: 'distracted', reason: '在玩手机' },
    );

    assert.deepEqual(
      parseVlmPostureVerdict('分析结论如下：{"status":"away","reason":"座位空着"} 以上。'),
      { status: 'away', reason: '座位空着' },
    );

    assert.deepEqual(
      parseVlmPostureVerdict({ status: 'focused', reason: 'upright' }),
      { status: 'focused', reason: 'upright' },
    );

    assert.equal(parseVlmPostureVerdict('孩子趴在桌子上低头写字').status, 'slouching');
    assert.equal(parseVlmPostureVerdict('画面里无人，孩子已经离座了').status, 'away');
    assert.equal(parseVlmPostureVerdict('孩子正在玩玩具，明显走神了').status, 'distracted');
    assert.equal(parseVlmPostureVerdict('孩子坐姿端正，正在专心写作业').status, 'focused');
    assert.equal(parseVlmPostureVerdict('孩子没有低头也没有走神，坐姿挺直专心写作业').status, 'focused');
    assert.equal(parseVlmPostureVerdict('Child is slouching over the desk').status, 'slouching');
    assert.equal(parseVlmPostureVerdict('Not slouching, sitting upright and studying').status, 'focused');
    assert.equal(parseVlmPostureVerdict('Desk is empty, nobody visible').status, 'away');
    assert.equal(parseVlmPostureVerdict('Child is away from the desk').status, 'away');
    assert.equal(parseVlmPostureVerdict('Student is distracted looking away').status, 'distracted');
    assert.equal(parseVlmPostureVerdict('Child is looking away from the book').status, 'distracted');

    assert.deepEqual(parseVlmPostureVerdict(''), { status: 'unknown', reason: '' });
    assert.deepEqual(parseVlmPostureVerdict(null), { status: 'unknown', reason: '' });
    assert.equal(parseVlmPostureVerdict('画面太模糊看不清楚').status, 'unknown');
    assert.equal(parseVlmPostureVerdict('{"status":"invalid_xyz","reason":"unclear"}').status, 'unknown');
  });

  it('formats a warm plain-text parent summary with NO images/URLs and deduplicated questions', () => {
    const questions = [
      '三乘以七怎么算呀？',
      '三乘以七怎么算呀？',
      '看这张图 https://example.com/photo.jpg data:image/jpeg;base64,AAAA1234',
      ...Array.from({ length: 12 }, (_, i) => `第${i + 1}道应用题怎么做？${'很长'.repeat(60)}`),
    ];
    const summary = buildHomeworkParentSummary({
      subject: '数学 https://evil.test/x.png',
      totalFocusMs: 50 * 60_000,
      completedPomodoros: 2,
      stars: 2,
      detectionMode: 'local_onnx',
      postureStats: { good: 18, total: 20 },
      reminderCounts: { slouching: 2, distracted: 1, away: 0 },
      questions,
    });

    assert.match(summary, /陪写作业小结（数学/);
    assert.match(summary, /50 分钟/);
    assert.match(summary, /2 轮/);
    assert.match(summary, /2 ⭐/);
    assert.match(summary, /本地 ONNX \+ 云端复核/);
    assert.match(summary, /坐姿良好率：90%/);
    assert.match(summary, /坐姿提醒 2 次/);
    assert.match(summary, /专注提醒 1 次/);
    assert.match(summary, /离座提醒 0 次/);
    assert.match(summary, /孩子提问记录（10 条）/);
    assert.doesNotMatch(summary, /https?:\/\//i);
    assert.doesNotMatch(summary, /data:image/i);

    const timerOnlySummary = buildHomeworkParentSummary({
      totalFocusMs: 25 * 60_000,
      completedPomodoros: 1,
      stars: 1,
      detectionMode: 'timer_only',
      reminderCounts: { slouching: 0, distracted: 0, away: 0 },
    });
    assert.match(timerOnlySummary, /纯番茄钟/);
    assert.doesNotMatch(timerOnlySummary, /坐姿良好率/);

    const vlmHistorySummary = buildHomeworkParentSummary({
      totalFocusMs: 15 * 60_000,
      completedPomodoros: 0,
      stars: 0,
      detectionMode: 'vlm_only',
      postureHistory: [{ status: 'focused' }, { status: 'slouching' }],
    });
    assert.match(vlmHistorySummary, /视觉定时守护/);
    assert.match(vlmHistorySummary, /坐姿良好率：50%/);
  });

  it('exports strictness levels and Socratic prompt hint constants', () => {
    assert.deepEqual(HOMEWORK_STRICTNESS_LEVELS, ['gentle', 'balanced', 'strict']);
    assert.equal(Object.isFrozen(HOMEWORK_STRICTNESS_LEVELS), true);
    assert.match(HOMEWORK_SOCRATIC_PROMPT_HINT, /不要直接给出最终答案/);
  });
});

describe('createHomeworkController Plan B ONNX-first calibration, tiered feedback & cooldown', () => {
  it('calibrates baseline, makes 0 VLM calls for normal frames, enforces Tier 1 silent amber -> Tier 2 short cue, and per-category cooldown', async () => {
    const clock = makeClock(10_000);
    const speeches = [];
    const leds = [];
    const stateEvents = [];
    let vlmCalls = 0;
    let nextLocalResult = {
      ok: true,
      status: 'focused',
      needsVlmVerify: false,
      metrics: { present: true, headY: 0.30, shoulderY: 0.52, headToShoulderDrop: 0.22, shoulderWidth: 0.34 },
    };
    const seenBaselines = [];

    const ctrl = createHomeworkController({
      speakItem: async (item) => { speeches.push(item); },
      setLed: (rgb) => { leds.push(rgb); },
      captureFrame: async () => FAKE_JPEG,
      postureDetector: {
        available: true,
        backend: 'onnxruntime-node',
        reason: 'ready',
        analyzeFrame: async (_jpeg, opts) => {
          seenBaselines.push(opts.baseline);
          return nextLocalResult;
        },
      },
      verifyWithVlm: async () => {
        vlmCalls += 1;
        return { status: 'distracted', reason: 'should not be called' };
      },
      onStateChange: (snap) => { stateEvents.push(snap); },
      calibrationDelayMs: 5,
      calibrationFrames: 2,
      localCheckIntervalMs: 60_000,
      vlmCheckIntervalMs: 50_000,
      slouchPreAlertVlmVerify: false,
      vlmAuditIntervalMs: 0,
      debounceCountLocal: 3,
      debounceCountVlm: 2,
      reminderCooldownMs: 4 * 60_000,
      tickIntervalMs: 60_000,
      now: clock.now,
    });

    try {
      const startRes = await ctrl.start({ focusMinutes: 120, breakMinutes: 0, strictness: 'invalid', subject: '语文' });
      assert.equal(startRes.ok, true);
      assert.equal(startRes.alreadyActive, false);
      assert.equal(ctrl.isActive(), true);

      // Duplicate start returns alreadyActive without resetting.
      const dupRes = await ctrl.start({ focusMinutes: 10 });
      assert.equal(dupRes.ok, true);
      assert.equal(dupRes.alreadyActive, true);

      const st = ctrl.getState();
      assert.equal(st.phase, 'focus');
      assert.equal(st.focusMinutes, 60); // clamped 5..60
      assert.equal(st.breakMinutes, 1);  // clamped 1..20
      assert.equal(st.strictness, 'balanced');
      assert.equal(st.detectionMode, 'local_onnx');
      assert.equal(st.postureBackend, 'onnxruntime-node');
      assert.equal(st.postureReason, 'ready');
      assert.equal(st.calibrated, true);
      assert.equal(st.bannerText, '专心写作业 ✨');
      assert.equal(st.bannerTone, 'good');

      // Calibrating LED -> Focus LED, opening prompt spoken once.
      assert.deepEqual(leds[0], { red: 0, green: 90, blue: 150 });
      assert.deepEqual(leds[1], { red: 0, green: 96, blue: 56 });
      assert.equal(speeches.length, 1);
      assert.match(speeches[0].text, /标定坐姿/);

      // Focused frames: 0 VLM calls, baseline passed into detector.
      speeches.length = 0;
      leds.length = 0;
      await ctrl.runMonitorSample();
      assert.equal(vlmCalls, 0);
      assert.equal(seenBaselines.at(-1)?.headY, 0.30);
      assert.equal(ctrl.getState().bannerText, '坐姿超棒 ✨');
      assert.equal(speeches.length, 0);

      // Sustained slouching: 1st & 2nd frames debounce; 3rd triggers Tier 1 SILENT amber LED only!
      nextLocalResult = { ok: true, status: 'slouching', needsVlmVerify: false, reason: 'head_drop' };
      const r1 = await ctrl.runMonitorSample();
      const r2 = await ctrl.runMonitorSample();
      assert.equal(r1.action, 'debouncing');
      assert.equal(r2.action, 'debouncing');
      assert.equal(speeches.length, 0);

      const r3 = await ctrl.runMonitorSample();
      assert.equal(r3.action, 'tier1_visual');
      assert.equal(vlmCalls, 0);
      assert.equal(speeches.length, 0, 'Tier 1 slouching MUST be silent visual amber only');
      assert.deepEqual(leds.at(-1), { red: 140, green: 85, blue: 0 });
      assert.equal(ctrl.getState().bannerText, '抬头挺胸哦');
      assert.equal(ctrl.getState().bannerTone, 'warn');
      assert.equal(ctrl.getState().reminderCounts.slouching, 0);

      // Continued slouching (frames 4, 5, 6): triggers Tier 2 ultra-short spoken reminder <= 10 chars!
      await ctrl.runMonitorSample();
      await ctrl.runMonitorSample();
      const r6 = await ctrl.runMonitorSample();
      assert.equal(r6.action, 'tier2_spoken');
      assert.equal(vlmCalls, 0);
      assert.equal(speeches.length, 1);
      assert.equal(speeches[0].text, '抬头挺胸哦。');
      assert.ok(speeches[0].text.length <= 10);
      assert.equal(ctrl.getState().reminderCounts.slouching, 1);

      // Within 4-minute cooldown: another 3 slouching frames must NOT speak again!
      clock.advance(60_000);
      await ctrl.runMonitorSample();
      await ctrl.runMonitorSample();
      const rCooldown = await ctrl.runMonitorSample();
      assert.equal(rCooldown.action, 'suppressed_cooldown');
      assert.equal(speeches.length, 1);
      assert.equal(ctrl.getState().reminderCounts.slouching, 1);

      // Per-category cooldown: 'away' is NOT blocked by 'slouching' cooldown!
      nextLocalResult = { ok: true, status: 'away', needsVlmVerify: false, reason: 'no_person' };
      await ctrl.runMonitorSample();
      await ctrl.runMonitorSample();
      const rAway = await ctrl.runMonitorSample();
      assert.equal(rAway.action, 'tier2_spoken');
      assert.equal(speeches.length, 2);
      assert.equal(speeches[1].text, '回来继续写啦。');
      assert.ok(speeches[1].text.length <= 10);
      assert.equal(ctrl.getState().reminderCounts.away, 1);
      assert.equal(vlmCalls, 0);

      // Focused frame resets amberWarnedForSlouch, then after 4 min cooldown slouching starts with Tier 1 again!
      nextLocalResult = { ok: true, status: 'focused', needsVlmVerify: false };
      await ctrl.runMonitorSample();
      assert.deepEqual(leds.at(-1), { red: 0, green: 96, blue: 56 });
      clock.advance(4 * 60_000);
      nextLocalResult = { ok: true, status: 'slouching', needsVlmVerify: false };
      await ctrl.runMonitorSample();
      await ctrl.runMonitorSample();
      const rTier1Again = await ctrl.runMonitorSample();
      assert.equal(rTier1Again.action, 'tier1_visual');
      assert.equal(speeches.length, 2);

      // Another 3 slouching frames after cooldown trigger Tier 2 again.
      await ctrl.runMonitorSample();
      await ctrl.runMonitorSample();
      const rTier2Again = await ctrl.runMonitorSample();
      assert.equal(rTier2Again.action, 'tier2_spoken');
      assert.equal(speeches.length, 3);
      assert.equal(ctrl.getState().reminderCounts.slouching, 2);

      // Rolling postureHistory is capped at 12.
      assert.equal(ctrl.getState().postureHistory.length, 12);

      // Recalibrate updates baseline while preserving remaining timer & state.
      clock.advance(5 * 60_000);
      const remBeforeRecal = ctrl.getState().remainingMs;
      nextLocalResult = {
        ok: true,
        status: 'focused',
        needsVlmVerify: false,
        metrics: { present: true, headY: 0.28, shoulderY: 0.50, headToShoulderDrop: 0.22, shoulderWidth: 0.35 },
      };
      const recalRes = await ctrl.recalibrate();
      assert.equal(recalRes.ok, true);
      assert.equal(recalRes.calibrated, true);
      assert.equal(recalRes.baseline.headY, 0.28);
      assert.equal(ctrl.getState().phase, 'focus');
      assert.equal(ctrl.getState().remainingMs, remBeforeRecal);
    } finally {
      ctrl.destroy();
    }
  });
});

describe('createHomeworkController Plan B selective VLM escalation', () => {
  it('escalates ONLY needsVlmVerify frames, respects VLM cooldown, and speaks short cue after VLM debounce', async () => {
    const clock = makeClock(50_000);
    const speeches = [];
    const vlmCalls = [];
    let nextLocal = { ok: true, status: 'focused', needsVlmVerify: false, metrics: { present: true, headY: 0.31, shoulderY: 0.51 } };
    let nextVlmReply = '{"status":"distracted","reason":"在玩笔"}';

    const ctrl = createHomeworkController({
      speakItem: async (item) => { speeches.push(item); },
      captureFrame: async () => FAKE_JPEG,
      postureDetector: {
        available: true,
        backend: 'onnxruntime-node',
        reason: 'ready',
        analyzeFrame: async () => nextLocal,
      },
      verifyWithVlm: async (_jpeg, ctx) => {
        vlmCalls.push(ctx);
        return nextVlmReply;
      },
      calibrationDelayMs: 0,
      calibrationFrames: 1,
      localCheckIntervalMs: 60_000,
      vlmCheckIntervalMs: 50_000,
      debounceCountLocal: 3,
      debounceCountVlm: 2,
      reminderCooldownMs: 4 * 60_000,
      tickIntervalMs: 60_000,
      now: clock.now,
    });

    try {
      await ctrl.start();
      speeches.length = 0;

      // Normal focused / slouching / away never touch VLM.
      await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 0);

      // 1st distracted_suspect escalates to VLM -> streak 1 (debouncing).
      nextLocal = { ok: true, status: 'distracted_suspect', needsVlmVerify: true, reason: 'wrists_near_face' };
      const esc1 = await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 1);
      assert.equal(vlmCalls[0].localHint, 'wrists_near_face');
      assert.match(vlmCalls[0].baselineNote, /headY=0\.31/);
      assert.equal(esc1.source, 'onnx+vlm');
      assert.equal(esc1.action, 'debouncing');
      assert.equal(speeches.length, 0);

      // Within 50s VLM cooldown -> throttled, does NOT call VLM and does NOT clear streak!
      clock.advance(10_000);
      const throttled = await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 1);
      assert.equal(throttled.vlmThrottled, true);
      assert.equal(speeches.length, 0);

      // After 50s cooldown -> 2nd escalation hits debounceCountVlm=2 -> speaks short cue!
      clock.advance(40_000);
      const esc2 = await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 2);
      assert.equal(esc2.action, 'tier2_spoken');
      assert.equal(speeches.length, 1);
      assert.equal(speeches[0].text, '专心写作业呀。');
      assert.ok(speeches[0].text.length <= 10);
      assert.equal(ctrl.getState().reminderCounts.distracted, 1);

      // VLM rejects false alarm as focused -> resets streak cleanly.
      clock.advance(50_000);
      nextVlmReply = '孩子其实在认真看书，坐姿端正。';
      const escFalseAlarm = await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 3);
      assert.equal(escFalseAlarm.status, 'focused');
      assert.equal(escFalseAlarm.action, 'focused');
      assert.equal(speeches.length, 1);
    } finally {
      ctrl.destroy();
    }
  });

  it('degrades to vlmInterval-throttled VLM checks on ONNX runtime inference_error (ok: false, needsVlmVerify: true) and requests fresh calibration frames', async () => {
    const clock = makeClock(200_000);
    const captureOpts = [];
    let vlmCalls = 0;

    const ctrl = createHomeworkController({
      captureFrame: async (opts = {}) => {
        captureOpts.push(opts);
        return FAKE_JPEG;
      },
      postureDetector: {
        available: true,
        backend: 'onnxruntime-movenet',
        reason: 'ok',
        async analyzeFrame() {
          return { ok: false, status: 'unknown', needsVlmVerify: true, confidence: 0, metrics: null, reason: 'inference_error' };
        },
      },
      verifyWithVlm: async () => {
        vlmCalls += 1;
        return '{"status":"slouching","reason":"head close to desk"}';
      },
      calibrationDelayMs: 0,
      calibrationFrames: 2,
      vlmCheckIntervalMs: 50_000,
      debounceCountVlm: 2,
      tickIntervalMs: 60_000,
      now: clock.now,
    });

    try {
      await ctrl.start();
      assert.equal(captureOpts.length, 2);
      assert.equal(captureOpts[0]?.fresh, true, 'calibration frame 1 must request fresh capture');
      assert.equal(captureOpts[1]?.fresh, true, 'calibration frame 2 must request fresh capture');

      const r1 = await ctrl.runMonitorSample();
      assert.equal(vlmCalls, 1, 'runtime ONNX inference_error with needsVlmVerify must fall back to VLM');
      assert.equal(r1.source, 'onnx+vlm');
      assert.equal(r1.status, 'slouching');
      assert.equal(captureOpts[2]?.fresh, undefined, 'regular monitor sample may use cached stream frame');

      // Throttled inside 50s VLM interval
      clock.advance(10_000);
      const rThrottled = await ctrl.runMonitorSample();
      assert.equal(vlmCalls, 1);
      assert.equal(rThrottled.vlmThrottled, true);

      // Recalibrate also demands fresh frames
      await ctrl.recalibrate();
      assert.equal(captureOpts.at(-1)?.fresh, true, 'recalibrate must request fresh capture');
    } finally {
      ctrl.destroy();
    }
  });
});

describe('createHomeworkController Plan A VLM-only & timer_only fallbacks', () => {
  it('runs VLM-only monitoring when postureDetector is unavailable', async () => {
    const clock = makeClock(100_000);
    const speeches = [];
    let vlmCalls = 0;

    const ctrl = createHomeworkController({
      speakItem: async (item) => { speeches.push(item); },
      captureFrame: async () => FAKE_JPEG,
      postureDetector: { available: false, backend: 'vlm_only', reason: 'missing_model', analyzeFrame: null },
      verifyWithVlm: async () => {
        vlmCalls += 1;
        return '孩子已经离开座位，画面空着。';
      },
      calibrationDelayMs: 0,
      vlmCheckIntervalMs: 60_000,
      debounceCountVlm: 2,
      tickIntervalMs: 60_000,
      now: clock.now,
    });

    try {
      await ctrl.start();
      speeches.length = 0;
      const st = ctrl.getState();
      assert.equal(st.detectionMode, 'vlm_only');
      assert.equal(st.postureBackend, 'vlm_only');
      assert.equal(st.postureReason, 'missing_model');

      const r1 = await ctrl.runMonitorSample();
      const r2 = await ctrl.runMonitorSample();
      assert.equal(vlmCalls, 2);
      assert.equal(r1.source, 'vlm');
      assert.equal(r1.action, 'debouncing');
      assert.equal(r2.action, 'tier2_spoken');
      assert.equal(speeches.length, 1);
      assert.equal(speeches[0].text, '回来继续写啦。');
    } finally {
      ctrl.destroy();
    }
  });

  it('falls back cleanly to timer_only when neither detector nor VLM exists', async () => {
    const ctrl = createHomeworkController({
      calibrationDelayMs: 0,
      tickIntervalMs: 60_000,
    });
    try {
      await ctrl.start();
      assert.equal(ctrl.getState().detectionMode, 'timer_only');
      const res = await ctrl.runMonitorSample();
      assert.deepEqual(res, { skipped: true, reason: 'timer_only' });
    } finally {
      ctrl.destroy();
    }
  });
});

describe('createHomeworkController Pomodoro cycle, pause/resume, and transitions', () => {
  it('preserves remainingMs across pause/resume, awards stars on focus end, and transitions break -> focus', async () => {
    const clock = makeClock(1_000_000);
    const speeches = [];
    const leds = [];

    const ctrl = createHomeworkController({
      speakItem: async (item) => { speeches.push(item); },
      setLed: (rgb) => { leds.push(rgb); },
      calibrationDelayMs: 0,
      tickIntervalMs: 12,
      now: clock.now,
    });

    try {
      await ctrl.start({ focusMinutes: 5, breakMinutes: 5 });
      speeches.length = 0;
      leds.length = 0;

      // Focus for 2 minutes, then pause.
      clock.advance(2 * 60_000);
      const pauseRes = ctrl.pause();
      assert.equal(pauseRes.ok, true);
      assert.equal(ctrl.getState().phase, 'paused');
      assert.equal(ctrl.getState().remainingMs, 3 * 60_000);
      assert.equal(ctrl.getState().totalFocusMs, 2 * 60_000);

      // Idle time while paused does not burn timer or inflate totalFocusMs.
      clock.advance(10 * 60_000);
      assert.equal(ctrl.getState().remainingMs, 3 * 60_000);
      assert.equal(ctrl.getState().totalFocusMs, 2 * 60_000);

      // Resume restores phaseEndsAt accurately.
      const resumeRes = ctrl.resume();
      assert.equal(resumeRes.ok, true);
      assert.equal(ctrl.getState().phase, 'focus');
      assert.equal(ctrl.getState().remainingMs, 3 * 60_000);

      // Finish remaining 3 minutes -> Pomodoro completes!
      clock.advance(3 * 60_000);
      await waitMs(35);

      const afterFocus = ctrl.getState();
      assert.equal(afterFocus.phase, 'break');
      assert.equal(afterFocus.postureStatus, 'break');
      assert.equal(afterFocus.stars, 1);
      assert.equal(afterFocus.completedPomodoros, 1);
      assert.equal(afterFocus.totalFocusMs, 5 * 60_000);
      assert.equal(afterFocus.bannerTone, 'celebrate');
      assert.match(afterFocus.bannerText, /小红花/);
      assert.deepEqual(leds.at(-1), { red: 0, green: 160, blue: 64 });
      assert.equal(speeches.length, 1);
      assert.equal(speeches[0].emotion, 'happy');
      assert.match(speeches[0].text, /休息五分钟/);

      // Break countdown finishes -> transitions into next focus round!
      clock.advance(5 * 60_000);
      await waitMs(35);

      const nextFocus = ctrl.getState();
      assert.equal(nextFocus.phase, 'focus');
      assert.equal(nextFocus.stars, 1);
      assert.equal(nextFocus.completedPomodoros, 1);
      assert.equal(speeches.length, 2);
      assert.match(speeches[1].text, /继续下一轮/);

      // Manual break & manual next focus.
      assert.equal(ctrl.startBreak({ speakAnnouncement: false }).state.phase, 'break');
      assert.equal(ctrl.startNextFocus({ speakAnnouncement: false }).state.phase, 'focus');
    } finally {
      ctrl.destroy();
    }
  });
});

describe('createHomeworkController AudioFocus, Socratic hint, questions, cancellation & stop summary', () => {
  it('handles AudioFocus pause/resume, Socratic prompt hint, question dedupe/cap, and plain-text parent summary on stop', async () => {
    const clock = makeClock(2_000_000);
    const speeches = [];
    const leds = [];
    const postedSummaries = [];
    const stageUpdates = [];
    let abortedSpeech = false;

    const ctrl = createHomeworkController({
      speakItem: async ({ text, emotion, signal }) => {
        speeches.push({ text, emotion });
        if (text === '抬头挺胸哦。') {
          await new Promise((resolve) => {
            if (signal?.aborted) { abortedSpeech = true; resolve(); return; }
            signal?.addEventListener('abort', () => { abortedSpeech = true; resolve(); }, { once: true });
          });
        }
      },
      setLed: (rgb) => { leds.push(rgb); },
      captureFrame: async () => FAKE_JPEG,
      postureDetector: {
        available: true,
        backend: 'onnxruntime-node',
        analyzeFrame: async () => ({ ok: true, status: 'slouching', needsVlmVerify: false, metrics: { present: true, headY: 0.3, shoulderY: 0.5 } }),
      },
      postParentSummary: async (summary, snap) => { postedSummaries.push({ summary, snap }); },
      onStateChange: (snap) => { stageUpdates.push(snap); },
      calibrationDelayMs: 0,
      calibrationFrames: 1,
      localCheckIntervalMs: 60_000,
      debounceCountLocal: 1,
      reminderCooldownMs: 0,
      tickIntervalMs: 60_000,
      now: clock.now,
    });

    try {
      // Idle behavior.
      assert.equal(ctrl.getPromptHint(), '');
      assert.equal(ctrl.recordQuestion('还没开始的问题'), false);

      await ctrl.start({ focusMinutes: 25, subject: '英语' });
      assert.equal(ctrl.getPromptHint(), HOMEWORK_SOCRATIC_PROMPT_HINT);

      // Question recording: trims, truncates >120 chars, dedupes case-insensitively, caps at 20.
      assert.equal(ctrl.recordQuestion('   '), false);
      assert.equal(ctrl.recordQuestion('Apple怎么拼写？'), true);
      assert.equal(ctrl.recordQuestion('apple怎么拼写？'), false);
      const longQ = 'A'.repeat(160);
      assert.equal(ctrl.recordQuestion(longQ), true);
      for (let i = 0; i < 25; i += 1) ctrl.recordQuestion(`问题编号 ${i + 1}`);
      assert.equal(ctrl.getState().questionsCount, 20);

      // Trigger Tier 1 then Tier 2 in-flight speech, then preempt via setFocusPaused(true)!
      await ctrl.runMonitorSample(); // Tier 1 silent amber
      const tier2Promise = ctrl.runMonitorSample(); // Tier 2 speech blocks on abort signal
      await waitMs(5);
      ctrl.setFocusPaused(true);
      await tier2Promise;
      assert.equal(abortedSpeech, true);
      assert.equal(ctrl.isActive(), true, 'Homework must stay quietly active during DIALOG focus pause');

      // Monitor sample skips while focusPaused.
      const pausedSample = await ctrl.runMonitorSample();
      assert.deepEqual(pausedSample, { skipped: true, reason: 'focus_paused' });

      // Resume audio focus and stop session.
      ctrl.setFocusPaused(false);
      clock.advance(10 * 60_000);
      const stopRes = await ctrl.stop();
      assert.equal(stopRes.ok, true);
      assert.equal(ctrl.isActive(), false);
      assert.equal(ctrl.getPromptHint(), '');
      assert.equal(ctrl.getState().phase, 'idle');
      assert.equal(ctrl.getState().lastSummary, stopRes.summary);
      assert.deepEqual(leds.at(-1), { red: 0, green: 0, blue: 0 });
      assert.equal(stageUpdates.at(-1), null);
      assert.equal(postedSummaries.length, 1);
      assert.match(postedSummaries[0].summary, /陪写作业小结（英语）/);
      assert.match(postedSummaries[0].summary, /10 分钟/);
      assert.match(postedSummaries[0].summary, /Apple怎么拼写？/);
      assert.ok(postedSummaries[0].snap.questions[1].length <= 120);
      assert.doesNotMatch(postedSummaries[0].summary, /https?:\/\/|data:image/i);
      assert.match(speeches.at(-1).text, /爸爸妈妈/);

      // Second stop is idempotent and does not re-post summary.
      const secondStop = await ctrl.stop();
      assert.equal(secondStop.alreadyIdle, true);
      assert.equal(postedSummaries.length, 1);
    } finally {
      ctrl.destroy();
    }
  });

  it('aborts mid-calibration stop() cleanly without entering focus or leaking timers, and catches postParentSummary errors', async () => {
    const leds = [];
    const stageUpdates = [];
    const warnings = [];
    let speechAborted = false;

    const ctrl = createHomeworkController({
      speakItem: async ({ signal }) => {
        await new Promise((resolve) => {
          if (signal?.aborted) { speechAborted = true; resolve(); return; }
          signal?.addEventListener('abort', () => { speechAborted = true; resolve(); }, { once: true });
        });
      },
      setLed: (rgb) => { leds.push(rgb); },
      postParentSummary: async () => { throw new Error('network down'); },
      onStateChange: (snap) => { stageUpdates.push(snap); },
      calibrationDelayMs: 5000,
      tickIntervalMs: 15,
      logger: { warn: (...args) => warnings.push(args.join(' ')) },
    });

    const startPromise = ctrl.start({ focusMinutes: 25 });
    await waitMs(10);
    assert.equal(ctrl.getState().phase, 'calibrating');

    const stopRes = await ctrl.stop({ postSummary: true, speakGoodbye: false });
    const startRes = await startPromise;

    assert.equal(stopRes.ok, true);
    assert.equal(startRes.ok, false);
    assert.equal(startRes.aborted, true);
    assert.equal(speechAborted, true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /network down/);
    assert.equal(ctrl.isActive(), false);
    assert.equal(ctrl.getState().phase, 'idle');
    assert.deepEqual(leds.at(-1), { red: 0, green: 0, blue: 0 });
    assert.equal(stageUpdates.at(-1), null);

    // Wait briefly to confirm no stray calibration continuation or timer flips state back to focus.
    await waitMs(40);
    assert.equal(ctrl.getState().phase, 'idle');
  });

  it('respects getFocusSignal() abort and keeps Pomodoro progression silent while focusPaused', async () => {
    const clock = makeClock(3_000_000);
    const speeches = [];
    const focusCtrl = new AbortController();
    focusCtrl.abort();

    const ctrl = createHomeworkController({
      speakItem: async (item) => { speeches.push(item); },
      getFocusSignal: () => focusCtrl.signal,
      calibrationDelayMs: 0,
      tickIntervalMs: 12,
      now: clock.now,
    });

    try {
      await ctrl.start({ focusMinutes: 5, breakMinutes: 5 });
      assert.equal(speeches.length, 0, 'Pre-aborted focus signal must suppress speech');

      ctrl.setFocusPaused(true);
      clock.advance(5 * 60_000);
      await waitMs(35);
      assert.equal(ctrl.getState().phase, 'break');
      assert.equal(ctrl.getState().stars, 1);
      assert.equal(speeches.length, 0, 'Pomodoro transition while focusPaused must not interrupt child');
    } finally {
      ctrl.destroy();
    }
  });
});

describe('createHomeworkController slouch pre-alert VLM verification & periodic VLM desk audit (#1240)', () => {
  it('keeps Tier 1 slouching visual zero-VLM, verifies via VLM before Tier 2 speech, cancels false alarms, confirms real slouching, and degrades cleanly on VLM failure', async () => {
    const clock = makeClock(1_000_000);
    const speeches = [];
    const leds = [];
    const vlmCalls = [];
    let nextLocal = { ok: true, status: 'slouching', needsVlmVerify: false, reason: 'head_drop_below_baseline' };
    let vlmBehavior = async (ctx) => {
      vlmCalls.push(ctx);
      return '{"status":"focused","reason":"正常低头写字"}';
    };

    const ctrl = createHomeworkController({
      speakItem: async (item) => { speeches.push(item); },
      setLed: (rgb) => { leds.push(rgb); },
      captureFrame: async () => FAKE_JPEG,
      postureDetector: {
        available: true,
        backend: 'onnxruntime-movenet',
        modelVariant: 'thunder',
        inputSize: 256,
        reason: 'ok',
        analyzeFrame: async () => nextLocal,
      },
      verifyWithVlm: async (_jpeg, ctx) => vlmBehavior(ctx),
      calibrationDelayMs: 0,
      calibrationFrames: 0,
      localCheckIntervalMs: 60_000,
      vlmCheckIntervalMs: 50_000,
      vlmAuditIntervalMs: 4 * 60_000,
      debounceCountLocal: 3,
      debounceCountVlm: 2,
      reminderCooldownMs: 4 * 60_000,
      tickIntervalMs: 60_000,
      now: clock.now,
      logger: { warn() {} },
    });

    try {
      await ctrl.start({ speakPrompt: false });
      assert.equal(ctrl.getState().postureModelVariant, 'thunder');
      assert.equal(ctrl.getState().postureInputSize, 256);

      // Frames 1-3: Tier 1 visual amber ONLY -> 0 VLM calls, 0 speech
      await ctrl.runMonitorSample();
      await ctrl.runMonitorSample();
      const tier1 = await ctrl.runMonitorSample();
      assert.equal(tier1.action, 'tier1_visual');
      assert.equal(vlmCalls.length, 0);
      assert.equal(speeches.length, 0);

      // Frames 4-5: debouncing toward Tier 2 -> still 0 VLM calls
      await ctrl.runMonitorSample();
      await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 0);

      // Frame 6: VLM pre-alert check rejects false positive ("正常低头写字") -> restores focused, 0 speech!
      const rejected = await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 1);
      assert.match(vlmCalls[0].localHint, /slouching_pre_alert/);
      assert.equal(rejected.status, 'focused');
      assert.equal(rejected.source, 'onnx+vlm');
      assert.equal(rejected.action, 'focused');
      assert.equal(speeches.length, 0);
      assert.equal(ctrl.getState().reminderCounts.slouching, 0);
      assert.deepEqual(leds.at(-1), { red: 0, green: 96, blue: 56 });

      // Next slouch cycle inside VLM 50s throttle window defers speaking without resetting streak, then confirms after 50s
      vlmBehavior = async (ctx) => {
        vlmCalls.push(ctx);
        return '{"status":"slouching","reason":"明显趴在桌上"}';
      };
      // Frames 1-3 -> Tier 1 amber again (since false alarm reset amberWarnedForSlouch)
      await ctrl.runMonitorSample();
      await ctrl.runMonitorSample();
      assert.equal((await ctrl.runMonitorSample()).action, 'tier1_visual');
      // Frames 4-5 -> debouncing
      await ctrl.runMonitorSample();
      await ctrl.runMonitorSample();
      // Frame 6 inside 50s VLM cooldown -> throttled, does NOT speak unverified!
      clock.advance(10_000);
      const deferred = await ctrl.runMonitorSample();
      assert.equal(deferred.vlmThrottled, true);
      assert.equal(deferred.action, 'debouncing');
      assert.equal(vlmCalls.length, 1);
      assert.equal(speeches.length, 0);

      // After 50s VLM cooldown -> immediately verifies on next frame and speaks Tier 2!
      clock.advance(40_000);
      const confirmed = await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 2);
      assert.equal(confirmed.source, 'onnx+vlm');
      assert.equal(confirmed.vlmConfirmedSlouch, true);
      assert.equal(confirmed.action, 'tier2_spoken');
      assert.equal(speeches.length, 1);
      assert.equal(speeches[0].text, '抬头挺胸哦。');
      assert.equal(ctrl.getState().reminderCounts.slouching, 1);

      // Inside 4-minute slouching reminder cooldown -> skips VLM pre-alert completely (no wasted tokens!)
      clock.advance(60_000);
      await ctrl.runMonitorSample();
      await ctrl.runMonitorSample();
      const inCooldown = await ctrl.runMonitorSample();
      assert.equal(inCooldown.action, 'suppressed_cooldown');
      assert.equal(vlmCalls.length, 2, 'must not waste VLM calls while reminder cooldown suppresses speech');

      // After 4-minute reminder cooldown: if VLM throws / is unavailable, gracefully falls back to ONNX Tier 2 speech
      clock.advance(4 * 60_000);
      vlmBehavior = async (ctx) => {
        vlmCalls.push(ctx);
        throw new Error('vision backend 503');
      };
      await ctrl.runMonitorSample();
      await ctrl.runMonitorSample();
      const degraded = await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 3);
      assert.equal(degraded.action, 'tier2_spoken');
      assert.equal(speeches.length, 2);
      assert.equal(ctrl.getState().reminderCounts.slouching, 2);

      // Slouch pre-alert reclassifies to 'distracted' (head-down playing phone): subsequent ONNX slouching holds pending confirmation and speaks distracted after +50s
      clock.advance(4 * 60_000);
      vlmBehavior = async (ctx) => {
        vlmCalls.push(ctx);
        return '{"status":"distracted","reason":"低头偷玩手机"}';
      };
      await ctrl.runMonitorSample();
      await ctrl.runMonitorSample();
      const reclass1 = await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 4);
      assert.equal(reclass1.status, 'distracted');
      assert.equal(reclass1.action, 'debouncing');

      clock.advance(10_000);
      const holdDuringSlouch = await ctrl.runMonitorSample();
      assert.equal(holdDuringSlouch.vlmThrottled, true);
      assert.equal(holdDuringSlouch.action, 'debouncing');
      assert.equal(vlmCalls.length, 4);

      clock.advance(40_000);
      const reclass2 = await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 5);
      assert.equal(reclass2.status, 'distracted');
      assert.equal(reclass2.action, 'tier2_spoken');
      assert.equal(speeches.at(-1).text, '专心写作业呀。');
      assert.equal(ctrl.getState().reminderCounts.distracted, 1);
    } finally {
      ctrl.destroy();
    }
  });

  it('runs low-frequency periodic VLM desk audit on focused frames, preserves 2-frame confirmation across intermediate ONNX focused ticks, and recovers cleanly on false alarm', async () => {
    const clock = makeClock(2_000_000);
    const speeches = [];
    const vlmCalls = [];
    let nextVlmReply = '{"status":"focused","reason":"认真写作业"}';

    const ctrl = createHomeworkController({
      speakItem: async (item) => { speeches.push(item); },
      captureFrame: async () => FAKE_JPEG,
      postureDetector: {
        available: true,
        backend: 'onnxruntime-movenet',
        modelVariant: 'thunder',
        inputSize: 256,
        reason: 'ok',
        analyzeFrame: async () => ({ ok: true, status: 'focused', needsVlmVerify: false, reason: 'upright_or_writing' }),
      },
      verifyWithVlm: async (_jpeg, ctx) => {
        vlmCalls.push(ctx);
        return nextVlmReply;
      },
      calibrationDelayMs: 0,
      calibrationFrames: 0,
      localCheckIntervalMs: 8_000,
      vlmCheckIntervalMs: 50_000,
      vlmAuditIntervalMs: 4 * 60_000,
      debounceCountLocal: 3,
      debounceCountVlm: 2,
      reminderCooldownMs: 4 * 60_000,
      tickIntervalMs: 60_000,
      now: clock.now,
    });

    try {
      await ctrl.start({ speakPrompt: false });

      // At t=0 and t=3m59s: ONNX focused stays 0-VLM
      await ctrl.runMonitorSample();
      clock.advance(4 * 60_000 - 1_000);
      await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 0);

      // At t=4m00s: periodic VLM desk audit fires -> sees focused
      clock.advance(1_000);
      const auditOk = await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 1);
      assert.match(vlmCalls[0].localHint, /periodic_focus_audit/);
      assert.equal(auditOk.vlmAudit, true);
      assert.equal(auditOk.source, 'onnx+vlm');
      assert.equal(auditOk.status, 'focused');
      assert.equal(speeches.length, 0);

      // 4 minutes later: child is head-down playing with phone (ONNX still reports focused!)
      clock.advance(4 * 60_000);
      nextVlmReply = '{"status":"distracted","reason":"低头玩手机"}';
      const auditHit1 = await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 2);
      assert.equal(auditHit1.vlmAudit, true);
      assert.equal(auditHit1.status, 'distracted');
      assert.equal(auditHit1.action, 'debouncing');
      assert.equal(speeches.length, 0);

      // 8s & 16s later: intermediate ONNX focused ticks inside 50s VLM cooldown MUST NOT erase the pending VLM streak!
      clock.advance(8_000);
      const mid1 = await ctrl.runMonitorSample();
      assert.equal(mid1.vlmThrottled, true);
      assert.equal(mid1.action, 'debouncing');
      clock.advance(8_000);
      const mid2 = await ctrl.runMonitorSample();
      assert.equal(mid2.vlmThrottled, true);
      assert.equal(vlmCalls.length, 2);

      // At +50s from auditHit1: follow-up VLM confirmation runs even though ONNX still reports focused -> speaks!
      clock.advance(34_000);
      const auditHit2 = await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 3);
      assert.match(vlmCalls[2].localHint, /periodic_audit_confirm:distracted/);
      assert.equal(auditHit2.status, 'distracted');
      assert.equal(auditHit2.action, 'tier2_spoken');
      assert.equal(speeches.length, 1);
      assert.equal(speeches[0].text, '专心写作业呀。');
      assert.equal(ctrl.getState().reminderCounts.distracted, 1);

      // Pause/resume preserves elapsed audit window (3m elapsed before pause + 1m after resume = 4m triggers audit)
      clock.advance(3 * 60_000);
      ctrl.pause();
      ctrl.resume();
      clock.advance(60_000);
      nextVlmReply = '{"status":"distracted","reason":"抬头看平板"}';
      const pauseHit1 = await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 4);
      assert.equal(pauseHit1.action, 'debouncing');

      // Child puts tablet away before +50s follow-up -> VLM confirms focused -> resets cleanly with zero speech!
      clock.advance(50_000);
      nextVlmReply = '{"status":"focused","reason":"继续写题"}';
      const recovered = await ctrl.runMonitorSample();
      assert.equal(vlmCalls.length, 5);
      assert.equal(recovered.status, 'focused');
      assert.equal(recovered.action, 'focused');
      assert.equal(speeches.length, 1);

      // Periodic VLM audit detecting 'slouching' preserves Tier-1 amber across intermediate ONNX focused ticks and escalates to Tier-2 speech
      clock.advance(4 * 60_000);
      nextVlmReply = '{"status":"slouching","reason":"趴在书桌上"}';
      assert.equal((await ctrl.runMonitorSample()).action, 'debouncing'); // audit #1 (streak 1/2)
      clock.advance(50_000);
      const auditTier1 = await ctrl.runMonitorSample(); // audit #2 -> tier1_visual
      assert.equal(auditTier1.action, 'tier1_visual');
      assert.equal(ctrl.getState().bannerTone, 'warn');

      // 8s later ONNX still says focused -> MUST stay held (amber NOT wiped!)
      clock.advance(8_000);
      const heldAmber = await ctrl.runMonitorSample();
      assert.equal(heldAmber.vlmThrottled, true);
      assert.equal(ctrl.getState().bannerTone, 'warn');

      // +50s confirm #3 (debouncing 1/2) and +50s confirm #4 -> Tier-2 spoken slouching!
      clock.advance(42_000);
      assert.equal((await ctrl.runMonitorSample()).action, 'debouncing');
      clock.advance(50_000);
      const auditTier2 = await ctrl.runMonitorSample();
      assert.equal(auditTier2.action, 'tier2_spoken');
      assert.equal(speeches.at(-1).text, '抬头挺胸哦。');
      assert.equal(ctrl.getState().reminderCounts.slouching, 1);
    } finally {
      ctrl.destroy();
    }
  });

  it('preserves pending away confirmation across ONNX slouching ticks and enforces pre-alert VLM verification when debounceCountLocal=1 after intervening away', async () => {
    const clock = makeClock(3_000_000);
    const speeches = [];
    let vlmCalls = 0;
    let nextLocal = { ok: true, status: 'slouching', needsVlmVerify: false, reason: 'head_drop' };
    let nextVlm = '{"status":"away","reason":"椅子上只有外套"}';

    // Case A: slouch pre-alert reclassifies to 'away' while ONNX keeps seeing empty chair/coat as 'slouching'
    const ctrlA = createHomeworkController({
      speakItem: async (item) => { speeches.push(item); },
      captureFrame: async () => FAKE_JPEG,
      postureDetector: { available: true, backend: 'onnxruntime-movenet', modelVariant: 'thunder', inputSize: 256, reason: 'ok', analyzeFrame: async () => nextLocal },
      verifyWithVlm: async () => { vlmCalls += 1; return nextVlm; },
      calibrationDelayMs: 0, calibrationFrames: 0,
      localCheckIntervalMs: 8_000, vlmCheckIntervalMs: 50_000, vlmAuditIntervalMs: 4 * 60_000,
      debounceCountLocal: 3, debounceCountVlm: 2, reminderCooldownMs: 4 * 60_000, tickIntervalMs: 60_000,
      now: clock.now,
    });
    try {
      await ctrlA.start({ speakPrompt: false });
      await ctrlA.runMonitorSample(); await ctrlA.runMonitorSample();
      assert.equal((await ctrlA.runMonitorSample()).action, 'tier1_visual');
      await ctrlA.runMonitorSample(); await ctrlA.runMonitorSample();
      const away1 = await ctrlA.runMonitorSample();
      assert.equal(vlmCalls, 1);
      assert.equal(away1.status, 'away');
      assert.equal(away1.action, 'debouncing');

      clock.advance(8_000);
      const held = await ctrlA.runMonitorSample();
      assert.equal(held.vlmThrottled, true);
      assert.equal(vlmCalls, 1);

      clock.advance(42_000);
      const away2 = await ctrlA.runMonitorSample();
      assert.equal(vlmCalls, 2);
      assert.equal(away2.status, 'away');
      assert.equal(away2.action, 'tier2_spoken');
      assert.equal(speeches.at(-1).text, '回来继续写啦。');
      assert.equal(ctrlA.getState().reminderCounts.away, 1);
    } finally {
      ctrlA.destroy();
    }

    // Case B: debounceCountLocal=1 with intervening 'away' MUST still invoke pre-alert VLM before speaking Tier-2 slouching
    let vlmCallsB = 0;
    const speechesB = [];
    let localB = { ok: true, status: 'slouching', needsVlmVerify: false, reason: 'head_drop' };
    const ctrlB = createHomeworkController({
      speakItem: async (item) => { speechesB.push(item); },
      captureFrame: async () => FAKE_JPEG,
      postureDetector: { available: true, backend: 'onnxruntime-movenet', modelVariant: 'thunder', inputSize: 256, reason: 'ok', analyzeFrame: async () => localB },
      verifyWithVlm: async () => { vlmCallsB += 1; return '{"status":"focused","reason":"正常写字"}'; },
      calibrationDelayMs: 0, calibrationFrames: 0,
      localCheckIntervalMs: 8_000, vlmCheckIntervalMs: 50_000, vlmAuditIntervalMs: 4 * 60_000,
      debounceCountLocal: 1, debounceCountVlm: 2, reminderCooldownMs: 4 * 60_000, tickIntervalMs: 60_000,
      now: clock.now,
    });
    try {
      await ctrlB.start({ speakPrompt: false });
      assert.equal((await ctrlB.runMonitorSample()).action, 'tier1_visual');
      localB = { ok: true, status: 'away', needsVlmVerify: false, reason: 'no_person' };
      assert.equal((await ctrlB.runMonitorSample()).action, 'tier2_spoken');
      assert.equal(speechesB.length, 1);

      localB = { ok: true, status: 'slouching', needsVlmVerify: false, reason: 'head_drop' };
      const checked = await ctrlB.runMonitorSample();
      assert.equal(vlmCallsB, 1, 'must invoke pre-alert VLM even after intervening away when debounceCountLocal=1');
      assert.equal(checked.status, 'focused');
      assert.equal(checked.action, 'focused');
      assert.equal(speechesB.length, 1, 'false alarm slouching must NOT speak');
    } finally {
      ctrlB.destroy();
    }
  });
});

