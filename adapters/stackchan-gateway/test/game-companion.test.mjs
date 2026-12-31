import assert from 'node:assert/strict';
import test from 'node:test';
import { createGameCompanion } from '../src/gameCompanion.mjs';
import { notePhotoPosePlaybackStop, prepareQueuedPhotoPosePlayback } from '../src/photoPose.mjs';
import { executeLayer1VoiceCommand, parseLayer1VoiceCommand, VOICE_COMMAND_CATALOG } from '../src/voiceCommands.mjs';

const BADGE = 'game_companion_idle';
const WOLF = 'game_wolf_clap';
const MOCK = 'game_sunglasses_mock';
const native = [BADGE, WOLF, MOCK];
const frame = (value) => ({ jpeg: Buffer.alloc(128, value) });
const result = (verdict, confidence = 'high') => ({ ok: true, parsedJson: { verdict, confidence, reason: '不播报模型原因' } });

test('short, explicit game companion voice commands do not catch ordinary conversation', () => {
  assert.ok(VOICE_COMMAND_CATALOG.layer1.some(({ id }) => id === 'game_companion'));
  for (const text of ['我们来玩游戏', '我们来打游戏', '一起玩游戏', '陪我玩游戏', '陪我看游戏',
    '开吐槽模式', '开启吐槽模式', '打开吐槽模式', '开启陪玩', '游戏陪玩', '陪玩模式']) {
    assert.deepEqual(parseLayer1VoiceCommand(`小智，${text}！`),
      { matched: true, command: 'game_companion', action: 'start' }, text);
  }
  for (const text of ['退出游戏陪玩', '退出陪玩', '关闭陪玩', '停止陪玩', '结束陪玩',
    '关闭吐槽模式', '退出吐槽模式', '别看我玩了']) {
    assert.equal(parseLayer1VoiceCommand(text).action, 'stop', text);
  }
  for (const text of ['不玩了', '结束吧', '关掉吧']) {
    assert.equal(parseLayer1VoiceCommand(text, { gameCompanionActive: true }).command, 'game_companion', text);
    assert.notEqual(parseLayer1VoiceCommand(text, { gameCompanionActive: true, werewolfActive: true }).command,
      'game_companion', text);
    assert.notEqual(parseLayer1VoiceCommand(text).command, 'game_companion', text);
  }
  for (const text of ['我要知道怎么一起玩游戏', '我们来打游戏还是看电视', '今天别开吐槽模式吧']) {
    assert.notEqual(parseLayer1VoiceCommand(text).command, 'game_companion', text);
  }
});

function fixture(t, { capabilities = native, frames = [frame(20), frame(200), frame(20)],
  analyze = () => result('cool'), capture, indicate, ...options } = {}) {
  const events = [];
  const device = { id: 'device', supportedEmotions: capabilities, conn: {
    readyState: 'open', sendJson: (msg) => events.push([msg.type === 'llm' ? 'emotion' : 'message', msg.emotion ?? msg.text]),
  } };
  const speakToDevice = async (target, line, opts) => {
    if (opts.shouldStart && !opts.shouldStart()) return { skipped: true };
    events.push(['speak', line]);
    if (opts.preserveEmotion) {
      const onStart = prepareQueuedPhotoPosePlayback(target, opts.signal);
      target.audioEpoch = (target.audioEpoch ?? 0) + 1;
      onStart?.(target.audioEpoch);
      notePhotoPosePlaybackStop(target, opts.signal);
    }
    return { sentPackets: 1 };
  };
  const companion = createGameCompanion({
    isBusy: (target) => Boolean(target.activity), speakToDevice,
    hardwareCtrl: { showScreenBubble: (_target, text) => { events.push(['bubble', text]); return true; } },
    camera: {
      check: () => null,
      acquire: () => {
        events.push(['acquire']);
        let released = false;
        return { ok: true, capture: capture ?? (() => frames.shift() ?? frame(20)), release: () => {
          if (!released) events.push(['release']);
          released = true;
        } };
      },
    },
    analyzeVision: (request) => { events.push(['vision', request]); return analyze(request); },
    indicate: (_target, enabled, signal) => { events.push(['indicator', enabled]); return indicate?.(enabled, signal) ?? true; },
    logger: { warn() {} }, ...options,
  });
  t.after(() => companion.destroy());
  const count = (type) => events.filter(([key]) => key === type).length;
  const emotions = () => events.filter(([type]) => type === 'emotion').map(([, emotion]) => emotion);
  return { companion, device, events, count, emotions, command: (text) => executeLayer1VoiceCommand(
    parseLayer1VoiceCommand(text, { gameCompanionActive: companion.isActive(device) }), { device, speakToDevice, gameCompanion: companion },
  ) };
}

function clock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  return async (ms) => { t.mock.timers.tick(ms); await new Promise(setImmediate); };
}

test('each invitation acknowledges first, then shows the badge and only captures after opt-in', async (t) => {
  const tick = clock(t);
  const s = fixture(t);
  await tick(6000);
  assert.deepEqual(s.events, []);
  for (const phrase of ['我们来玩游戏', '我们来打游戏', '一起玩游戏']) {
    const offset = s.events.length;
    assert.equal(await s.command(phrase), true);
    assert.deepEqual(s.events.slice(offset), [['speak', '好的！'], ['emotion', BADGE], ['indicator', true]]);
    const previous = s.count('acquire');
    await tick(5999);
    assert.equal(s.count('acquire'), previous);
    await tick(1);
    assert.equal(s.count('acquire'), previous + 1);
    assert.deepEqual(s.events.slice(-2), [['acquire'], ['release']]);
    assert.equal(await s.command('退出陪玩'), true);
    assert.deepEqual(s.events.slice(-3, -1), [['emotion', 'neutral'], ['indicator', false]]);
    assert.equal(s.companion.isActive(), false);
    await tick(6000);
    assert.equal(s.count('acquire'), previous + 1);
  }
});

test('qualifying verdicts use the exact probability boundary and resume the badge at 4.5 seconds', async (t) => {
  const tick = clock(t);
  for (const [verdict, confidence, value, expected] of [
    ['cool', 'high', 0.99, WOLF], ['cool', 'medium', 0.99, WOLF],
    ['fail', 'high', 0.499999, MOCK], ['fail', 'medium', 0.5, null],
    ['fail', 'high', 0.999999, null], ['neutral', 'high', 0, null], ['cool', 'low', 0, null],
    ['fail', 'low', 0, null], ['fail', undefined, 0, null],
  ]) {
    let rolls = 0;
    const s = fixture(t, { rng: () => { rolls += 1; return value; },
      analyze: () => ({ ok: true, parsedJson: { verdict, confidence } }) });
    await s.command('一起玩游戏');
    await tick(6000);
    await tick(6000);
    assert.equal(s.count('vision'), 1);
    assert.equal(rolls, verdict === 'fail' && ['high', 'medium'].includes(confidence) ? 1 : 0);
    const [, request] = s.events.find(([type]) => type === 'vision');
    assert.equal(request.featureTag, 'game_companion');
    assert.equal(request.responseFormat, 'json');
    assert.equal(request.maxTokens, 120);
    assert.equal(request.timeoutMs, 10_000);
    await tick(200);
    assert.equal(s.emotions().at(-1), expected ?? BADGE, `${verdict}/${confidence}/${value}`);
    assert.equal(s.count('speak'), expected ? 2 : 1);
    if (expected) {
      await tick(4499);
      assert.equal(s.emotions().at(-1), expected);
      await tick(1);
      assert.equal(s.emotions().at(-1), BADGE);
      assert.ok(!s.emotions().includes('neutral'));
    }
    s.companion.destroy();
  }
});

test('stationary frames cost zero vision calls and a seeded rng alone determines the fail sequence', async (t) => {
  const tick = clock(t);
  const still = fixture(t, { frames: [frame(20), frame(20), frame(21), frame(20)] });
  await still.command('一起玩游戏');
  for (let i = 0; i < 4; i++) await tick(6000);
  assert.equal(still.count('acquire'), 4);
  assert.equal(still.count('vision'), 0);
  still.companion.destroy();

  let seed = 17;
  const rng = () => ((seed = (seed * 37 + 17) % 256) / 256);
  for (const expected of [BADGE, MOCK, MOCK, MOCK]) {
    const s = fixture(t, { rng, analyze: () => result('fail') });
    await s.command('一起玩游戏');
    await tick(6000);
    await tick(6000);
    await tick(200);
    assert.equal(s.emotions().at(-1), expected);
    s.companion.destroy();
  }
});

test('busy devices skip sampling, a turn during vision suppresses speech, and cooldown prevents repeats', async (t) => {
  const tick = clock(t);
  const inFlight = Promise.withResolvers();
  let calls = 0;
  const s = fixture(t, { frames: [frame(20), frame(200), frame(20), frame(200)],
    analyze: () => (++calls === 1 ? inFlight.promise : result('cool')) });
  await s.command('我们来玩游戏');
  for (const activity of ['dialog', 'dictation', 'playback', 'music']) {
    s.device.activity = activity;
    await tick(6000);
  }
  assert.equal(s.count('acquire'), 0);
  s.device.activity = null;
  await tick(6000);
  await tick(6000);
  assert.equal(calls, 1);
  s.device.activity = 'dialog';
  inFlight.resolve(result('cool'));
  await tick(0);
  assert.equal(s.count('speak'), 1);
  s.device.activity = null;
  await tick(6000);
  await tick(200);
  assert.equal(s.emotions().at(-1), WOLF);
  await tick(4500);
  const previous = s.count('acquire');
  await tick(1300);
  await tick(6000);
  await tick(6000);
  assert.equal(s.count('acquire'), previous);
  await tick(6000);
  assert.equal(s.count('acquire'), previous + 1);
});

test('stop releases a pending camera lease synchronously; disconnect aborts VLM and drops late results', async (t) => {
  const tick = clock(t);
  const capture = Promise.withResolvers();
  let captureSignal;
  const stopping = fixture(t, { capture: ({ signal }) => { captureSignal = signal; return capture.promise; } });
  await stopping.command('一起玩游戏');
  await tick(6000);
  assert.equal(stopping.count('release'), 0);
  assert.equal(stopping.companion.stop(stopping.device), true);
  assert.equal(captureSignal.aborted, true);
  assert.equal(stopping.count('release'), 1);
  assert.equal(stopping.emotions().at(-1), 'neutral');
  capture.resolve(frame(20));
  await tick(6000);
  assert.equal(stopping.count('acquire'), 1);
  assert.equal(stopping.count('vision'), 0);

  const vision = Promise.withResolvers();
  const disconnected = fixture(t, { analyze: () => vision.promise });
  await disconnected.command('一起玩游戏');
  await tick(6000);
  await tick(6000);
  const [, request] = disconnected.events.find(([type]) => type === 'vision');
  assert.equal(disconnected.count('release'), 2, 'never retain a lease while waiting for vision');
  disconnected.device.conn.readyState = 'closed';
  disconnected.companion.disconnect(disconnected.device);
  assert.equal(request.signal.aborted, true);
  assert.equal(disconnected.companion.isActive(), false);
  assert.deepEqual(disconnected.events.at(-1), ['indicator', false]);
  vision.resolve(result('cool'));
  await tick(20_000);
  assert.equal(disconnected.count('speak'), 1);
  assert.equal(disconnected.count('acquire'), 2);
});

test('indicator failure, existing vision owners, and the session caps prevent further camera use', async (t) => {
  const tick = clock(t);
  for (const blocker of ['视觉观察', '陪写作业']) {
    const s = fixture(t, { blockingMode: () => blocker });
    await s.command('开启陪玩');
    assert.deepEqual(s.events, [['speak', `请先退出${blocker}，再开启陪玩。`]]);
  }
  const failed = fixture(t, { indicate: (enabled) => !enabled });
  await failed.command('开启陪玩');
  await tick(6000);
  assert.equal(failed.companion.isActive(), false);
  assert.equal(failed.count('acquire'), 0);
  assert.equal(failed.emotions().at(-1), 'neutral');

  const capped = fixture(t, { frames: Array.from({ length: 50 }, (_, i) => frame(i % 2 ? 200 : 20)),
    analyze: () => result('neutral'), maxVlmCalls: 100, durationSec: 1800 });
  await capped.command('开启陪玩');
  for (let i = 0; i < 50; i++) await tick(6000);
  assert.equal(capped.count('vision'), 40);
  assert.equal(capped.count('acquire'), 41);
  await tick(899_999);
  assert.equal(capped.companion.isActive(), true);
  await tick(1);
  assert.equal(capped.companion.isActive(), false);
  assert.deepEqual(capped.events.slice(-2), [['emotion', 'neutral'], ['indicator', false]]);
});

test('stopping during startup cancels the indicator handshake and a late acknowledgement cannot arm the camera', async (t) => {
  const tick = clock(t);
  const indicator = Promise.withResolvers();
  let activationSignal;
  const s = fixture(t, { indicate: (enabled, signal) => {
    if (!enabled) return true;
    activationSignal = signal;
    return indicator.promise;
  } });
  const starting = s.companion.start(s.device);
  await tick(0);
  assert.equal(s.companion.isActive(), true);
  assert.equal(s.companion.stop(s.device), true);
  assert.equal(activationSignal.aborted, true);
  indicator.resolve(true);
  assert.deepEqual(await starting, { ok: false, aborted: true });
  await tick(6000);
  assert.equal(s.count('acquire'), 0);
  assert.equal(s.emotions().at(-1), 'neutral');
});

test('old firmware gets native happy and a bubble instead of unknown animations', async (t) => {
  const tick = clock(t);
  const s = fixture(t, { capabilities: null });
  await s.command('我们来打游戏');
  assert.deepEqual(s.events.slice(0, 4), [['speak', '好的！'], ['emotion', 'happy'], ['bubble', '🎮 陪玩中'], ['indicator', true]]);
  await tick(6000);
  await tick(6000);
  await tick(200);
  assert.ok(s.events.some(([type, text]) => type === 'bubble' && text.startsWith('小粉狼鼓掌')));
  await tick(4500);
  assert.deepEqual(s.events.slice(-2), [['emotion', 'happy'], ['bubble', '🎮 陪玩中']]);
  await s.command('关闭吐槽模式');
  assert.deepEqual(s.events.slice(-4, -1), [['emotion', 'neutral'], ['message', ' '], ['indicator', false]]);
  assert.ok(s.emotions().every((emotion) => ['happy', 'neutral'].includes(emotion)));
});
