import test from 'node:test';
import assert from 'node:assert/strict';
import {
  POWER_OFF_CONFIRM_TTL_MS,
  SMART_SPEAKER_CATALOG_ENTRIES,
  stripWakeWordPrefix,
  parseChineseNumber,
  parseDurationSeconds,
  formatLocalTimeReply,
  parseSmartSpeakerCommand,
  executeSmartSpeakerCommand,
} from '../src/smartSpeakerCommands.mjs';

test('exports catalog entries and power-off confirmation TTL', () => {
  assert.equal(POWER_OFF_CONFIRM_TTL_MS, 20_000);
  const ids = SMART_SPEAKER_CATALOG_ENTRIES.map((e) => e.id);
  assert.deepEqual(ids, ['power', 'reminder', 'screen', 'local_time', 'device_battery', 'repeat_last']);
  assert.ok(Object.isFrozen(SMART_SPEAKER_CATALOG_ENTRIES));
  for (const entry of SMART_SPEAKER_CATALOG_ENTRIES) {
    assert.ok(Object.isFrozen(entry));
    assert.ok(entry.title.length > 0);
    assert.ok(entry.examples.length >= 2);
  }
});

test('stripWakeWordPrefix strips Chinese/English wake words and polite fillers safely', () => {
  assert.equal(stripWakeWordPrefix('小智，你换一个音色'), '换一个音色');
  assert.equal(stripWakeWordPrefix('你好小智，晚安！'), '晚安');
  assert.equal(stripWakeWordPrefix('小智 亮一点'), '亮一点');
  assert.equal(stripWakeWordPrefix('小智，5分钟后提醒我关火'), '5分钟后提醒我关火');
  assert.equal(
    stripWakeWordPrefix('小智，你把自己音量大一点声，音量怎么这么小？'),
    '把自己音量大一点声，音量怎么这么小',
  );
  assert.ok(stripWakeWordPrefix('小智，你把自己音量大一点声，音量怎么这么小？').length > 16);

  // Direct Chinese without separator (>= 2 chars remaining)
  assert.equal(stripWakeWordPrefix('小智晚安'), '晚安');
  assert.equal(stripWakeWordPrefix('嘿小智亮一点'), '亮一点');
  assert.equal(stripWakeWordPrefix('小智小智，再说一遍'), '再说一遍');
  assert.equal(stripWakeWordPrefix('嗨小智，请你深色模式'), '深色模式');
  assert.equal(stripWakeWordPrefix('小智，帮我查一下电量'), '查一下电量');
  assert.equal(stripWakeWordPrefix('小智，你给我闭嘴'), '闭嘴');
  assert.equal(stripWakeWordPrefix('Hello StackChan, reboot!'), 'reboot');
  assert.equal(stripWakeWordPrefix('hey stackchan power off'), 'power off');
  assert.equal(stripWakeWordPrefix('StackChan: 晚安'), '晚安');

  // Negative & safety cases: never strip to empty or mangle bare wake word / greetings
  assert.equal(stripWakeWordPrefix('你好小智'), '你好小智');
  assert.equal(stripWakeWordPrefix('小智'), '小智');
  assert.equal(stripWakeWordPrefix('小智啊'), '小智啊');
  assert.equal(stripWakeWordPrefix('小智，你好'), '你好');
  assert.equal(stripWakeWordPrefix('小智，帮我'), '帮我');
  assert.equal(stripWakeWordPrefix('换个音色'), '换个音色');
  assert.equal(stripWakeWordPrefix('   '), '');
  assert.equal(stripWakeWordPrefix(null), '');
});

test('parseChineseNumber and parseDurationSeconds handle Arabic, Chinese, compound, and out-of-range inputs', () => {
  assert.equal(parseChineseNumber(0), 0);
  assert.equal(parseChineseNumber('0'), 0);
  assert.equal(parseChineseNumber('30%'), 30);
  assert.equal(parseChineseNumber('100％'), 100);
  assert.equal(parseChineseNumber('零'), 0);
  assert.equal(parseChineseNumber('〇'), 0);
  assert.equal(parseChineseNumber('两'), 2);
  assert.equal(parseChineseNumber('十'), 10);
  assert.equal(parseChineseNumber('十五'), 15);
  assert.equal(parseChineseNumber('二十五'), 25);
  assert.equal(parseChineseNumber('一百'), 100);
  assert.equal(parseChineseNumber('一半'), 50);
  assert.equal(parseChineseNumber('满'), 100);
  assert.equal(parseChineseNumber('101'), null);
  assert.equal(parseChineseNumber('-5'), null);
  assert.equal(parseChineseNumber('abc'), null);

  assert.equal(parseDurationSeconds('半分钟'), 30);
  assert.equal(parseDurationSeconds('半小时'), 1800);
  assert.equal(parseDurationSeconds('半个小时'), 1800);
  assert.equal(parseDurationSeconds('一刻钟'), 900);
  assert.equal(parseDurationSeconds('30秒'), 30);
  assert.equal(parseDurationSeconds('90秒'), 90);
  assert.equal(parseDurationSeconds('五秒钟'), 5);
  assert.equal(parseDurationSeconds('五分钟'), 300);
  assert.equal(parseDurationSeconds('十分钟'), 600);
  assert.equal(parseDurationSeconds('十五分钟'), 900);
  assert.equal(parseDurationSeconds('二十五分钟'), 1500);
  assert.equal(parseDurationSeconds('两小时'), 7200);
  assert.equal(parseDurationSeconds('一小时三十分钟'), 5400);
  assert.equal(parseDurationSeconds('1小时20分'), 4800);
  assert.equal(parseDurationSeconds('1分30秒'), 90);
  assert.equal(parseDurationSeconds('一分半'), 90);
  assert.equal(parseDurationSeconds('一个半小时'), 5400);
  assert.equal(parseDurationSeconds('24小时'), 86400);

  // Invalid / out-of-range
  assert.equal(parseDurationSeconds('0秒'), null);
  assert.equal(parseDurationSeconds('0分钟'), null);
  assert.equal(parseDurationSeconds('25小时'), null);
  assert.equal(parseDurationSeconds('86401秒'), null);
  assert.equal(parseDurationSeconds('5分钟5分钟'), null);
  assert.equal(parseDurationSeconds('明天'), null);
  assert.equal(parseDurationSeconds('5'), null);
  assert.equal(parseDurationSeconds(''), null);
});

test('formatLocalTimeReply formats deterministic time, date, both, and falls back on invalid timezone', () => {
  const morning = new Date('2026-12-29T01:30:00Z'); // 09:30 Asia/Shanghai (Tuesday)
  assert.equal(formatLocalTimeReply('time', { now: morning, timeZone: 'Asia/Shanghai' }), '现在是上午 9 点 30 分。');
  assert.equal(formatLocalTimeReply('date', { now: morning, timeZone: 'Asia/Shanghai' }), '今天是 2026 年 12 月 29 日，星期二。');
  assert.equal(
    formatLocalTimeReply('both', { now: morning, timeZone: 'Asia/Shanghai' }),
    '今天是 2026 年 12 月 29 日，星期二，现在是上午 9 点 30 分。',
  );

  const afternoon = new Date('2026-12-29T07:05:00Z'); // 15:05 Asia/Shanghai
  assert.equal(formatLocalTimeReply('time', { now: afternoon, timeZone: 'Asia/Shanghai' }), '现在是下午 3 点 05 分。');

  const evening = new Date('2026-12-29T12:08:00Z'); // 20:08 Asia/Shanghai
  assert.equal(formatLocalTimeReply('time', { now: evening, timeZone: 'Asia/Shanghai' }), '现在是晚上 8 点 08 分。');

  // Invalid timezone safely falls back to Asia/Shanghai
  assert.equal(formatLocalTimeReply('time', { now: morning, timeZone: 'Invalid/Timezone_XYZ' }), '现在是上午 9 点 30 分。');
});

test('standby matches whole utterances with optional particles, not conversation or homework breaks', () => {
  for (const text of ['你休息', '你休息吧', '去休息', '去休息吧', '先休息', '先休息吧', '你先休息呀', '休眠', '退下', '小智，你休息。', '小智你去休息吧']) {
    assert.deepEqual(parseSmartSpeakerCommand(stripWakeWordPrefix(text)), {
      matched: true, command: 'power', type: 'power', action: 'sleep', screenOff: false,
    }, text);
  }
  for (const text of ['休息一下', '小智，休息一下', '你休息吗', '我先去休息', '你休息吧，我还有个问题', '我们聊一聊为什么工作累了需要休息']) {
    assert.equal(parseSmartSpeakerCommand(stripWakeWordPrefix(text)).matched, false, text);
  }
});

test('parseSmartSpeakerCommand parses all 6 groups, preserves 休息一下 compatibility, and guards long sentences', () => {
  // Power: sleep (night screen-off vs light standby)
  assert.deepEqual(parseSmartSpeakerCommand('晚安'), { matched: true, command: 'power', type: 'power', action: 'sleep', screenOff: true });
  assert.deepEqual(parseSmartSpeakerCommand('息屏'), { matched: true, command: 'power', type: 'power', action: 'sleep', screenOff: true });
  assert.deepEqual(parseSmartSpeakerCommand('关屏休眠'), { matched: true, command: 'power', type: 'power', action: 'sleep', screenOff: true });
  assert.deepEqual(parseSmartSpeakerCommand('退下'), { matched: true, command: 'power', type: 'power', action: 'sleep', screenOff: false });
  assert.deepEqual(parseSmartSpeakerCommand('休眠'), { matched: true, command: 'power', type: 'power', action: 'sleep', screenOff: false });
  assert.deepEqual(parseSmartSpeakerCommand('拜拜啦'), { matched: true, command: 'power', type: 'power', action: 'sleep', screenOff: false });
  assert.deepEqual(parseSmartSpeakerCommand('休息吧'), { matched: true, command: 'power', type: 'power', action: 'sleep', screenOff: false });

  // CRITICAL compatibility: 休息一下 must NOT match sleep regardless of homeworkActive
  assert.equal(parseSmartSpeakerCommand('休息一下', { homeworkActive: false }).matched, false);
  assert.equal(parseSmartSpeakerCommand('休息一下', { homeworkActive: true }).matched, false);

  // Power: reboot & power_off_request
  assert.deepEqual(parseSmartSpeakerCommand('重启机器人'), { matched: true, command: 'power', type: 'power', action: 'reboot' });
  assert.deepEqual(parseSmartSpeakerCommand('重新启动一下小智'), { matched: true, command: 'power', type: 'power', action: 'reboot' });
  assert.deepEqual(parseSmartSpeakerCommand('reboot'), { matched: true, command: 'power', type: 'power', action: 'reboot' });
  assert.equal(parseSmartSpeakerCommand('重启').matched, false);
  assert.equal(parseSmartSpeakerCommand('重启电脑').matched, false);

  assert.deepEqual(parseSmartSpeakerCommand('彻底关机'), { matched: true, command: 'power', type: 'power', action: 'power_off_request' });
  assert.deepEqual(parseSmartSpeakerCommand('把机器人关机'), { matched: true, command: 'power', type: 'power', action: 'power_off_request' });
  assert.deepEqual(parseSmartSpeakerCommand('power off'), { matched: true, command: 'power', type: 'power', action: 'power_off_request' });
  assert.equal(parseSmartSpeakerCommand('电脑关机键在哪里').matched, false);
  assert.equal(parseSmartSpeakerCommand('关机').matched, false);

  // Pending 2-step power-off confirmation
  assert.equal(parseSmartSpeakerCommand('确定', { pendingPowerOffActive: false }).matched, false);
  assert.equal(parseSmartSpeakerCommand('取消', { pendingPowerOffActive: false }).matched, false);
  assert.deepEqual(parseSmartSpeakerCommand('确定', { pendingPowerOffActive: true }), { matched: true, command: 'power', type: 'power', action: 'power_off_confirm' });
  assert.deepEqual(parseSmartSpeakerCommand('是的', { pendingPowerOffActive: true }), { matched: true, command: 'power', type: 'power', action: 'power_off_confirm' });
  assert.deepEqual(parseSmartSpeakerCommand('yes', { pendingPowerOffActive: true }), { matched: true, command: 'power', type: 'power', action: 'power_off_confirm' });
  assert.deepEqual(parseSmartSpeakerCommand('取消', { pendingPowerOffActive: true }), { matched: true, command: 'power', type: 'power', action: 'power_off_cancel' });
  assert.deepEqual(parseSmartSpeakerCommand('别关了', { pendingPowerOffActive: true }), { matched: true, command: 'power', type: 'power', action: 'power_off_cancel' });
  assert.equal(parseSmartSpeakerCommand('明天北京天气怎么样', { pendingPowerOffActive: true }).matched, false);

  // Screen brightness & theme
  assert.deepEqual(parseSmartSpeakerCommand('亮一点'), { matched: true, command: 'screen', type: 'screen', action: 'brightness', delta: 20 });
  assert.deepEqual(parseSmartSpeakerCommand('屏幕亮度调高些'), { matched: true, command: 'screen', type: 'screen', action: 'brightness', delta: 20 });
  assert.deepEqual(parseSmartSpeakerCommand('暗一点'), { matched: true, command: 'screen', type: 'screen', action: 'brightness', delta: -20 });
  assert.deepEqual(parseSmartSpeakerCommand('亮度调低一点'), { matched: true, command: 'screen', type: 'screen', action: 'brightness', delta: -20 });
  assert.deepEqual(parseSmartSpeakerCommand('最亮'), { matched: true, command: 'screen', type: 'screen', action: 'brightness', brightness: 100 });
  assert.deepEqual(parseSmartSpeakerCommand('亮度最高'), { matched: true, command: 'screen', type: 'screen', action: 'brightness', brightness: 100 });
  assert.deepEqual(parseSmartSpeakerCommand('最暗'), { matched: true, command: 'screen', type: 'screen', action: 'brightness', brightness: 10 });
  assert.deepEqual(parseSmartSpeakerCommand('亮度最小'), { matched: true, command: 'screen', type: 'screen', action: 'brightness', brightness: 10 });
  assert.deepEqual(parseSmartSpeakerCommand('亮度调到30'), { matched: true, command: 'screen', type: 'screen', action: 'brightness', brightness: 30 });
  assert.deepEqual(parseSmartSpeakerCommand('屏幕亮度设为0'), { matched: true, command: 'screen', type: 'screen', action: 'brightness', brightness: 0 });
  assert.deepEqual(parseSmartSpeakerCommand('亮度调到五十'), { matched: true, command: 'screen', type: 'screen', action: 'brightness', brightness: 50 });
  assert.deepEqual(parseSmartSpeakerCommand('深色模式'), { matched: true, command: 'screen', type: 'screen', action: 'theme', theme: 'dark' });
  assert.deepEqual(parseSmartSpeakerCommand('切换到夜间主题'), { matched: true, command: 'screen', type: 'screen', action: 'theme', theme: 'dark' });
  assert.deepEqual(parseSmartSpeakerCommand('浅色模式'), { matched: true, command: 'screen', type: 'screen', action: 'theme', theme: 'light' });
  assert.deepEqual(parseSmartSpeakerCommand('打开白天模式'), { matched: true, command: 'screen', type: 'screen', action: 'theme', theme: 'light' });

  // Local time / date
  assert.deepEqual(parseSmartSpeakerCommand('现在几点了'), { matched: true, command: 'local_time', type: 'local_time', scope: 'time' });
  assert.deepEqual(parseSmartSpeakerCommand('今天几号星期几'), { matched: true, command: 'local_time', type: 'local_time', scope: 'date' });
  assert.deepEqual(parseSmartSpeakerCommand('日期和时间'), { matched: true, command: 'local_time', type: 'local_time', scope: 'both' });

  // Battery & repeat_last
  assert.deepEqual(parseSmartSpeakerCommand('还剩多少电'), { matched: true, command: 'device_battery', type: 'device_battery' });
  assert.deepEqual(parseSmartSpeakerCommand('在充电吗'), { matched: true, command: 'device_battery', type: 'device_battery' });
  assert.deepEqual(parseSmartSpeakerCommand('再说一遍'), { matched: true, command: 'repeat_last', type: 'repeat_last' });
  assert.deepEqual(parseSmartSpeakerCommand('刚才没听清'), { matched: true, command: 'repeat_last', type: 'repeat_last' });

  // Reminders: create / list / stop / stop_all
  assert.deepEqual(parseSmartSpeakerCommand('5分钟后提醒我关火'), {
    matched: true, command: 'reminder', type: 'reminder', action: 'create', durationSeconds: 300, message: '关火',
  });
  assert.deepEqual(parseSmartSpeakerCommand('半小时后叫我喝水'), {
    matched: true, command: 'reminder', type: 'reminder', action: 'create', durationSeconds: 1800, message: '喝水',
  });
  assert.deepEqual(parseSmartSpeakerCommand('30秒后提醒我'), {
    matched: true, command: 'reminder', type: 'reminder', action: 'create', durationSeconds: 30, message: '时间到了',
  });
  assert.deepEqual(parseSmartSpeakerCommand('定个10分钟倒计时'), {
    matched: true, command: 'reminder', type: 'reminder', action: 'create', durationSeconds: 600, message: '时间到了',
  });
  assert.deepEqual(parseSmartSpeakerCommand('设一个5分钟的闹钟提醒我收衣服'), {
    matched: true, command: 'reminder', type: 'reminder', action: 'create', durationSeconds: 300, message: '收衣服',
  });
  assert.deepEqual(parseSmartSpeakerCommand('倒计时3分钟'), {
    matched: true, command: 'reminder', type: 'reminder', action: 'create', durationSeconds: 180, message: '时间到了',
  });
  assert.deepEqual(parseSmartSpeakerCommand('有哪些提醒'), {
    matched: true, command: 'reminder', type: 'reminder', action: 'list',
  });
  assert.deepEqual(parseSmartSpeakerCommand('取消2号提醒'), {
    matched: true, command: 'reminder', type: 'reminder', action: 'stop', id: 2,
  });
  assert.deepEqual(parseSmartSpeakerCommand('取消提醒'), {
    matched: true, command: 'reminder', type: 'reminder', action: 'stop_all',
  });

  // Negative long / out-of-range sentences
  assert.equal(parseSmartSpeakerCommand('25小时后提醒我关火').matched, false);
  assert.equal(parseSmartSpeakerCommand('帮我解释一下为什么屏幕亮度在强光下会看不清').matched, false);
  assert.equal(parseSmartSpeakerCommand('帮我写一个倒计时组件并且支持深色模式和浅色模式切换').matched, false);
  assert.equal(parseSmartSpeakerCommand('吃完晚饭后提醒我出去散步').matched, false);
});

test('executeSmartSpeakerCommand handles power sleep (light & night), reboot, and 2-step power-off flows', async () => {
  const makeCtx = (deviceOverrides = {}, hwOverrides = {}) => {
    const spoken = [];
    const closed = [];
    const resumed = [];
    const calls = [];
    const device = {
      id: 'sc-1',
      mcpSupported: true,
      mode: 'auto',
      conn: {
        readyState: 'open',
        sendJson: (msg) => calls.push(['json', msg]),
        close: (code, reason) => closed.push({ code, reason }),
      },
      ...deviceOverrides,
    };
    const hardwareCtrl = {
      sleepDevice: async (_d, opts) => { calls.push(['sleep', opts]); },
      rebootDevice: async () => { calls.push(['reboot']); },
      deviceHasMcpTool: (_d, tool) => tool === 'self.system.power_off',
      powerOffDevice: async (_d, opts) => { calls.push(['powerOff', opts]); return { ok: true }; },
      ...hwOverrides,
    };
    return {
      spoken,
      closed,
      resumed,
      calls,
      device,
      ctx: {
        device,
        hardwareCtrl,
        speakToDevice: async (_d, text, opts) => { spoken.push({ text, emotion: opts?.emotion }); },
        resumeAutoListening: (d) => { resumed.push(d.id); },
        now: () => new Date('2026-12-29T04:00:00Z'),
        sleepDelayMs: 0,
      },
    };
  };

  // Light sleep
  const s1 = makeCtx();
  const r1 = await executeSmartSpeakerCommand({ command: 'power', action: 'sleep', screenOff: false }, s1.ctx);
  assert.deepEqual(r1, { handled: true, closedDevice: true });
  assert.equal(s1.spoken[0].text, '好哒，我先休息啦，有事叫我。');
  assert.deepEqual(s1.calls, [['sleep', { screenOff: false }], ['json', { type: 'goodbye', reason: 'sleep' }]]);
  assert.deepEqual(s1.closed, [{ code: 1000, reason: 'sleep' }]);

  // Night screen-off sleep (must NOT emit 'sleepy' emotion, which latches stock firmware is_sleeping_)
  const s2 = makeCtx();
  const r2 = await executeSmartSpeakerCommand({ command: 'power', action: 'sleep', screenOff: true }, s2.ctx);
  assert.deepEqual(r2, { handled: true, closedDevice: true });
  assert.equal(s2.spoken[0].text, '晚安，我先息屏休息啦，有事随时叫我。');
  assert.equal(s2.spoken[0].emotion, 'neutral');
  assert.notEqual(s2.spoken[0].emotion, 'sleepy');
  assert.deepEqual(s2.calls, [['sleep', { screenOff: true }], ['json', { type: 'goodbye', reason: 'night_sleep' }]]);
  assert.deepEqual(s2.closed, [{ code: 1000, reason: 'night_sleep' }]);

  // Reboot supported vs unsupported
  const s3 = makeCtx();
  assert.deepEqual(await executeSmartSpeakerCommand({ command: 'power', action: 'reboot' }, s3.ctx), { handled: true, closedDevice: true });
  assert.deepEqual(s3.calls, [['reboot']]);
  assert.match(s3.spoken[0].text, /马上重启/);

  const s3u = makeCtx({ mcpSupported: false });
  assert.equal(await executeSmartSpeakerCommand({ command: 'power', action: 'reboot' }, s3u.ctx), true);
  assert.equal(s3u.calls.length, 0);
  assert.match(s3u.spoken[0].text, /暂不支持远程重启/);

  // Power-off request unsupported (firmware lacks tool)
  const s4u = makeCtx({}, { deviceHasMcpTool: () => false });
  assert.equal(await executeSmartSpeakerCommand({ command: 'power', action: 'power_off_request' }, s4u.ctx), true);
  assert.equal(s4u.device.pendingPowerOff, undefined);
  assert.equal(s4u.resumed.length, 0);
  assert.match(s4u.spoken[0].text, /还不支持彻底关机/);

  // Power-off request supported -> sets TTL + resumes auto listening
  const s4 = makeCtx();
  assert.equal(await executeSmartSpeakerCommand({ command: 'power', action: 'power_off_request' }, s4.ctx), true);
  assert.equal(s4.device.pendingPowerOff.expiresAt, new Date('2026-12-29T04:00:00Z').getTime() + POWER_OFF_CONFIRM_TTL_MS);
  assert.deepEqual(s4.resumed, ['sc-1']);
  assert.match(s4.spoken[0].text, /确定要彻底关机吗/);

  // Power-off cancel clears pendingPowerOff
  assert.equal(await executeSmartSpeakerCommand({ command: 'power', action: 'power_off_cancel' }, s4.ctx), true);
  assert.equal(s4.device.pendingPowerOff, null);
  assert.equal(s4.spoken[1].text, '好的，已取消关机。');

  // Power-off confirm executes hardware powerOffDevice
  s4.device.pendingPowerOff = { expiresAt: Date.now() + 10_000 };
  const rConf = await executeSmartSpeakerCommand({ command: 'power', action: 'power_off_confirm' }, s4.ctx);
  assert.deepEqual(rConf, { handled: true, closedDevice: true });
  assert.equal(s4.device.pendingPowerOff, null);
  assert.deepEqual(s4.calls, [['powerOff', { delayMs: 800 }]]);

  // Power-off confirm failure reports fallback message
  const s4f = makeCtx({}, { powerOffDevice: async () => ({ ok: false, unsupported: true }) });
  assert.equal(await executeSmartSpeakerCommand({ command: 'power', action: 'power_off_confirm' }, s4f.ctx), true);
  assert.match(s4f.spoken[1].text, /还不支持彻底关机/);
});

test('executeSmartSpeakerCommand handles screen brightness/theme, local_time, battery, reminders, and repeat_last', async () => {
  const spoken = [];
  const hwCalls = [];
  let batteryStatus = { level: 85, charging: true };
  let screenBrightness = 25;
  let reminders = [{ id: 1, message: '关火', remainingSeconds: 180 }, { id: 2, message: '喝水' }];

  const device = {
    id: 'sc-2',
    mcpSupported: true,
    lastAssistantReply: '',
    conn: { readyState: 'open' },
  };
  const hardwareCtrl = {
    getDeviceStatus: async () => ({ ok: true, status: { screen: { brightness: screenBrightness }, battery: batteryStatus } }),
    getRememberedBrightness: () => 80,
    setScreenBrightness: async (_d, val) => { hwCalls.push(['brightness', val]); screenBrightness = val; return { ok: true, brightness: val }; },
    setScreenTheme: async (_d, theme) => { hwCalls.push(['theme', theme]); return { ok: true, theme }; },
    createReminder: async (_d, args) => { hwCalls.push(['createReminder', args]); return { ok: true, id: 3 }; },
    getReminders: async () => ({ ok: true, reminders }),
    stopReminder: async (_d, id) => { hwCalls.push(['stopReminder', id]); return { ok: true }; },
  };
  const ctx = {
    device,
    hardwareCtrl,
    speakToDevice: async (_d, text) => { spoken.push(text); },
    timezone: 'Asia/Shanghai',
    now: () => new Date('2026-12-29T01:30:00Z'),
  };

  // Unhandled command returns false
  assert.equal(await executeSmartSpeakerCommand({ command: 'set_volume', volume: 50 }, ctx), false);

  // Relative dimmer clamps to >= 10 (25 - 20 = 5 -> clamped to 10)
  assert.equal(await executeSmartSpeakerCommand({ command: 'screen', action: 'brightness', delta: -20 }, ctx), true);
  assert.equal(screenBrightness, 10);
  assert.equal(spoken.at(-1), '屏幕亮度已调到 10%。');

  // Explicit 0 still sets 0
  assert.equal(await executeSmartSpeakerCommand({ command: 'screen', action: 'brightness', brightness: 0 }, ctx), true);
  assert.equal(screenBrightness, 0);
  assert.equal(spoken.at(-1), '屏幕亮度已调到 0%。');

  // Theme dark & light
  assert.equal(await executeSmartSpeakerCommand({ command: 'screen', action: 'theme', theme: 'dark' }, ctx), true);
  assert.equal(spoken.at(-1), '已切换到深色模式。');
  assert.equal(await executeSmartSpeakerCommand({ command: 'screen', action: 'theme', theme: 'light' }, ctx), true);
  assert.equal(spoken.at(-1), '已切换到浅色模式。');

  // Local time
  assert.equal(await executeSmartSpeakerCommand({ command: 'local_time', scope: 'date' }, ctx), true);
  assert.equal(spoken.at(-1), '今天是 2026 年 12 月 29 日，星期二。');

  // Battery charging vs low non-charging
  assert.equal(await executeSmartSpeakerCommand({ command: 'device_battery' }, ctx), true);
  assert.equal(spoken.at(-1), '当前电量 85%，正在充电中。');

  batteryStatus = { level: 15, charging: false };
  assert.equal(await executeSmartSpeakerCommand({ command: 'device_battery' }, ctx), true);
  assert.equal(spoken.at(-1), '当前电量 15%。电量偏低，记得充电哦。');

  // Reminders: create, list, stop, stop_all, empty list
  assert.equal(await executeSmartSpeakerCommand({ command: 'reminder', action: 'create', durationSeconds: 4800, message: '关火' }, ctx), true);
  assert.equal(spoken.at(-1), '好的，已设好 1 小时 20 分钟 后的提醒：关火。');
  assert.deepEqual(hwCalls.at(-1), ['createReminder', { durationSeconds: 4800, message: '关火', repeat: false }]);

  assert.equal(await executeSmartSpeakerCommand({ command: 'reminder', action: 'list' }, ctx), true);
  assert.match(spoken.at(-1), /当前有 2 个提醒：1号关火（剩 3 分钟），2号喝水。/);

  assert.equal(await executeSmartSpeakerCommand({ command: 'reminder', action: 'stop', id: 2 }, ctx), true);
  assert.equal(spoken.at(-1), '好的，已取消该提醒。');
  assert.deepEqual(hwCalls.at(-1), ['stopReminder', 2]);

  assert.equal(await executeSmartSpeakerCommand({ command: 'reminder', action: 'stop_all' }, ctx), true);
  assert.equal(spoken.at(-1), '好的，已取消全部 2 个提醒。');

  reminders = [];
  assert.equal(await executeSmartSpeakerCommand({ command: 'reminder', action: 'list' }, ctx), true);
  assert.equal(spoken.at(-1), '当前没有进行中的提醒。');
  assert.equal(await executeSmartSpeakerCommand({ command: 'reminder', action: 'stop_all' }, ctx), true);
  assert.equal(spoken.at(-1), '当前没有可取消的提醒。');

  // repeat_last: empty & cached
  assert.equal(await executeSmartSpeakerCommand({ command: 'repeat_last' }, ctx), true);
  assert.equal(spoken.at(-1), '刚才还没有回复内容可以复述哦。');

  device.lastAssistantReply = '今天北京晴，气温 3 到 12 度。';
  assert.equal(await executeSmartSpeakerCommand({ command: 'repeat_last' }, ctx), true);
  assert.equal(spoken.at(-1), '今天北京晴，气温 3 到 12 度。');
});

test('executeSmartSpeakerCommand guards abort, missing MCP support, mcpTools Set, and status fallback', async () => {
  const spoken = [];
  const closed = [];
  const sleepCalls = [];
  const ac = new AbortController();
  ac.abort();

  // Aborted sleep skips sleepDevice and WS close
  const devAbort = { id: 'sc-ab', mcpSupported: true, conn: { readyState: 'open', close: () => closed.push(1) } };
  await executeSmartSpeakerCommand({ command: 'power', action: 'sleep', screenOff: true }, {
    device: devAbort,
    signal: ac.signal,
    hardwareCtrl: { sleepDevice: async () => sleepCalls.push(1) },
    speakToDevice: async (_d, t) => spoken.push(t),
    sleepDelayMs: 0,
  });
  assert.equal(sleepCalls.length, 0);
  assert.equal(closed.length, 0);

  // power_off_request checks device.mcpTools Set when deviceHasMcpTool is absent
  const devOldFw = { id: 'sc-old', mcpSupported: true, mcpTools: new Set(['self.reboot']), mode: 'auto', conn: { readyState: 'open' } };
  await executeSmartSpeakerCommand({ command: 'power', action: 'power_off_request' }, {
    device: devOldFw,
    hardwareCtrl: {},
    speakToDevice: async (_d, t) => spoken.push(t),
  });
  assert.match(spoken.at(-1), /还不支持彻底关机/);

  // Relative brightness falls back to getRememberedBrightness when getDeviceStatus throws
  const brightSet = [];
  const devFallback = { id: 'sc-fb', mcpSupported: true, conn: { readyState: 'open' } };
  await executeSmartSpeakerCommand({ command: 'screen', action: 'brightness', delta: 20 }, {
    device: devFallback,
    hardwareCtrl: {
      getDeviceStatus: async () => { throw new Error('timeout'); },
      getRememberedBrightness: () => 75,
      setScreenBrightness: async (_d, v) => { brightSet.push(v); return { ok: true, brightness: v }; },
    },
    speakToDevice: async (_d, t) => spoken.push(t),
  });
  assert.deepEqual(brightSet, [95]);
  assert.equal(spoken.at(-1), '屏幕亮度已调到 95%。');

  // Battery failure + non-MCP fallbacks
  await executeSmartSpeakerCommand({ command: 'device_battery' }, {
    device: devFallback,
    hardwareCtrl: { getDeviceStatus: async () => ({ ok: false }) },
    speakToDevice: async (_d, t) => spoken.push(t),
  });
  assert.equal(spoken.at(-1), '暂时没查到电量信息，请稍后再试。');

  const nonMcp = { id: 'sc-no', mcpSupported: false, conn: { readyState: 'open' } };
  const nonMcpCtx = { device: nonMcp, hardwareCtrl: {}, speakToDevice: async (_d, t) => spoken.push(t) };
  await executeSmartSpeakerCommand({ command: 'screen', action: 'brightness', brightness: 50 }, nonMcpCtx);
  assert.match(spoken.at(-1), /暂不支持调节屏幕亮度/);
  await executeSmartSpeakerCommand({ command: 'screen', action: 'theme', theme: 'dark' }, nonMcpCtx);
  assert.match(spoken.at(-1), /暂不支持切换屏幕主题/);
  await executeSmartSpeakerCommand({ command: 'device_battery' }, nonMcpCtx);
  assert.match(spoken.at(-1), /暂不支持查询电量/);
  await executeSmartSpeakerCommand({ command: 'reminder', action: 'list' }, nonMcpCtx);
  assert.match(spoken.at(-1), /暂不支持本地提醒/);

  // Abort mid-async MCP calls must prevent post-abort side effects (pendingPowerOff, setScreenBrightness, stopReminder loop)
  const acPow = new AbortController();
  const devAbPow = { id: 'sc-ab-pow', mcpSupported: true, mode: 'auto', conn: { readyState: 'open' } };
  await executeSmartSpeakerCommand({ command: 'power', action: 'power_off_request' }, {
    device: devAbPow,
    signal: acPow.signal,
    hardwareCtrl: {
      discoverMcpTools: async (_d, opts) => { assert.equal(opts.signal, acPow.signal); acPow.abort(); return ['self.system.power_off']; },
      deviceHasMcpTool: () => true,
    },
    speakToDevice: async (_d, t) => spoken.push(t),
  });
  assert.equal(devAbPow.pendingPowerOff, undefined, 'aborted power_off_request must not arm pendingPowerOff');

  const acBr = new AbortController();
  const abBrightCalls = [];
  await executeSmartSpeakerCommand({ command: 'screen', action: 'brightness', delta: 20 }, {
    device: { id: 'sc-ab-br', mcpSupported: true, conn: { readyState: 'open' } },
    signal: acBr.signal,
    hardwareCtrl: {
      getDeviceStatus: async (_d, opts) => { assert.equal(opts.signal, acBr.signal); acBr.abort(); return { ok: true, status: { screen: { brightness: 50 } } }; },
      setScreenBrightness: (_d, v) => { abBrightCalls.push(v); return { ok: true, brightness: v }; },
    },
    speakToDevice: async (_d, t) => spoken.push(t),
  });
  assert.deepEqual(abBrightCalls, [], 'aborted brightness query must not call setScreenBrightness');

  const acRem = new AbortController();
  const stoppedIds = [];
  await executeSmartSpeakerCommand({ command: 'reminder', action: 'stop_all' }, {
    device: { id: 'sc-ab-rem', mcpSupported: true, conn: { readyState: 'open' } },
    signal: acRem.signal,
    hardwareCtrl: {
      getReminders: async () => ({ ok: true, reminders: [{ id: 1, message: 'a' }, { id: 2, message: 'b' }] }),
      stopReminder: async (_d, id) => { stoppedIds.push(id); acRem.abort(); return { ok: true }; },
    },
    speakToDevice: async (_d, t) => spoken.push(t),
  });
  assert.deepEqual(stoppedIds, [1], 'aborted stop_all loop must stop issuing further stopReminder calls');

  // Partial stop_all failure reports accurate stopped/failed counts
  const partialSpoken = [];
  await executeSmartSpeakerCommand({ command: 'reminder', action: 'stop_all' }, {
    device: { id: 'sc-partial-rem', mcpSupported: true, conn: { readyState: 'open' } },
    hardwareCtrl: {
      getReminders: async () => ({ ok: true, reminders: [{ id: 1, message: 'a' }, { id: 2, message: 'b' }] }),
      stopReminder: async (_d, id) => (id === 1 ? { ok: true } : { ok: false }),
    },
    speakToDevice: async (_d, t) => partialSpoken.push(t),
  });
  assert.equal(partialSpoken[0], '已取消 1 个提醒，另有 1 个取消失败。');

  const standbySteps = [];
  const devWin = { id: 'sc-win', mcpSupported: true, mode: 'auto', conn: {
    readyState: 'open',
    sendJson(msg) { standbySteps.push(['goodbye', msg.reason]); },
    close() { standbySteps.push(['close', devWin.sleepTransition?.closing]); },
  } };
  await executeSmartSpeakerCommand({ command: 'power', action: 'sleep', screenOff: true }, {
    device: devWin,
    sleepDelayMs: 0,
    speakToDevice: async () => { standbySteps.push(['farewell', devWin.sleepTransition?.closing]); },
    hardwareCtrl: { sleepDevice: async () => { standbySteps.push(['standby', devWin.sleepTransition?.closing]); } },
  });
  assert.deepEqual(standbySteps, [['farewell', false], ['standby', true], ['goodbye', 'night_sleep'], ['close', true]]);
  assert.equal(devWin.sleepTransition, null);

  const acBarge = new AbortController();
  const devAbSleep = { id: 'sc-ab-sleep', mcpSupported: true, mode: 'auto', conn: { readyState: 'open', close() { throw new Error('must not close on abort'); } } };
  let sleepCalledAfterAbort = false;
  await executeSmartSpeakerCommand({ command: 'power', action: 'sleep', screenOff: true }, {
    device: devAbSleep,
    signal: acBarge.signal,
    sleepDelayMs: 0,
    speakToDevice: async () => { acBarge.abort(new Error('disconnect')); },
    hardwareCtrl: { sleepDevice: async () => { sleepCalledAfterAbort = true; return { ok: true }; } },
  });
  assert.equal(sleepCalledAfterAbort, false, 'aborted farewell TTS must skip sleepDevice');
  assert.equal(devAbSleep.sleepTransition, null, 'aborted sleep must clear the standby transition');
});
