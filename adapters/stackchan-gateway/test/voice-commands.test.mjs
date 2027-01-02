import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getVoiceCommandCatalog,
  pickNextVoice,
  parseLayer1VoiceCommand,
  executeLayer1VoiceCommand,
} from '../src/voiceCommands.mjs';
import { createSessionRouter } from '../src/sessionRouter.mjs';
import { parseSpeechVoiceCommand } from '../src/speech.mjs';
import { parseStageVoiceControl } from '../src/stageHub.mjs';

test('Layer-1 standby matches anchored phrases after wake prefixes without taking other commands', () => {
  const standby = { matched: true, command: 'listen_mode', type: 'listen_mode', action: 'standby' };
  for (const phrase of ['进入待机', '回到待机', '待机模式', '切到待机', '待机', '先休息', '你先休息', '去休息', '休息吧', '保持安静', '先保持安静', 'standby', 'go to standby']) {
    assert.deepEqual(parseLayer1VoiceCommand(phrase), standby, phrase);
    assert.deepEqual(parseLayer1VoiceCommand(`你好小治，${phrase}哦，！`, { homeworkActive: true }), standby, phrase);
  }
  for (const phrase of ['退出待机', '结束待机', '取消待机', '唤醒']) {
    assert.deepEqual(parseLayer1VoiceCommand(`小智，${phrase}吧！`), { ...standby, action: 'active' });
    assert.equal(parseLayer1VoiceCommand(phrase).action, 'active');
  }
  for (const [phrase, command, action] of [
    ['休息一下', 'homework', 'break'], ['我要休息', 'homework', 'break'],
    ['休眠', 'power', 'sleep'], ['息屏', 'power', 'sleep'], ['彻底关机', 'power', 'power_off_request'],
    ['暂停', 'media', 'pause'], ['继续', 'media', 'resume'],
    ['闭嘴', 'listen_mode', 'quiet_lock'], ['先别插嘴', 'listen_mode', 'passive'], ['清空声纹', 'voiceprint', 'clear'],
  ]) {
    const parsed = parseLayer1VoiceCommand(`小智，${phrase}`, { homeworkActive: true });
    assert.deepEqual([parsed.command, parsed.action], [command, action], phrase);
  }
  for (const phrase of ['待机模式是什么', '我先去休息', '保持安静一会儿再聊', '这个功能叫 standby']) {
    assert.equal(parseLayer1VoiceCommand(phrase).matched, false, phrase);
  }
});

test('parseLayer1VoiceCommand matches all 6 short Layer-1 commands and avoids false-triggering long Layer-2 sentences', () => {
  const sessionRouter = createSessionRouter({ defaultSessionId: 's_default', aliases: { chief: 's_chief' } });
  const deps = { sessionRouter, parseSpeechVoiceCommand, parseStageVoiceControl };

  assert.deepEqual(parseLayer1VoiceCommand('闭嘴！', deps), { matched: true, command: 'listen_mode', type: 'listen_mode', action: 'quiet_lock' });
  assert.deepEqual(parseLayer1VoiceCommand('停一下', deps), { matched: true, command: 'media', type: 'media', action: 'pause' });
  assert.deepEqual(parseLayer1VoiceCommand('暂停', deps), { matched: true, command: 'media', type: 'media', action: 'pause' });
  assert.deepEqual(parseLayer1VoiceCommand('暂停播放', deps), { matched: true, command: 'media', type: 'media', action: 'pause' });
  assert.deepEqual(parseLayer1VoiceCommand('继续', deps), { matched: true, command: 'media', type: 'media', action: 'resume' });
  assert.deepEqual(parseLayer1VoiceCommand('继续播放', deps), { matched: true, command: 'media', type: 'media', action: 'resume' });
  assert.deepEqual(parseLayer1VoiceCommand('跳过', deps), { matched: true, command: 'media', type: 'media', action: 'skip' });
  assert.deepEqual(parseLayer1VoiceCommand('下一位', deps), { matched: true, command: 'media', type: 'media', action: 'skip' });
  assert.deepEqual(parseLayer1VoiceCommand('下一首', deps), { matched: true, command: 'media', type: 'media', action: 'skip' });
  assert.equal(parseLayer1VoiceCommand('别说了', deps).command, 'stop_speaking');
  assert.equal(parseLayer1VoiceCommand('新开对话', deps).command, 'new_phase');
  assert.equal(parseLayer1VoiceCommand('开启新阶段', deps).command, 'new_phase');
  assert.equal(parseLayer1VoiceCommand('换个音色', deps).preference, 'next');
  assert.equal(parseLayer1VoiceCommand('换男声', deps).preference, 'male');
  assert.equal(parseLayer1VoiceCommand('换女声', deps).preference, 'female');
  assert.equal(parseLayer1VoiceCommand('玩狼人杀', deps).action, 'start');
  assert.equal(parseLayer1VoiceCommand('退出狼人杀', deps).action, 'stop');
  assert.equal(parseLayer1VoiceCommand('切换语音到火山', deps).provider, 'volcengine');
  assert.equal(parseLayer1VoiceCommand('切到总管', deps).target, 'chief');
  assert.equal(parseLayer1VoiceCommand('暂停视频', deps).command, 'stage_control');
  assert.deepEqual(parseLayer1VoiceCommand('大声点', deps), { matched: true, command: 'set_volume', delta: 15 });
  assert.deepEqual(parseLayer1VoiceCommand('大声一点儿', deps), { matched: true, command: 'set_volume', delta: 15 });
  assert.deepEqual(parseLayer1VoiceCommand('大声点儿', deps), { matched: true, command: 'set_volume', delta: 15 });
  assert.deepEqual(parseLayer1VoiceCommand('大声一点吧', deps), { matched: true, command: 'set_volume', delta: 15 });
  assert.deepEqual(parseLayer1VoiceCommand('音量调高', deps), { matched: true, command: 'set_volume', delta: 15 });
  assert.deepEqual(parseLayer1VoiceCommand('把音量调高一点儿', deps), { matched: true, command: 'set_volume', delta: 15 });
  assert.deepEqual(parseLayer1VoiceCommand('声音调高点', deps), { matched: true, command: 'set_volume', delta: 15 });
  assert.deepEqual(parseLayer1VoiceCommand('音量调小', deps), { matched: true, command: 'set_volume', delta: -15 });
  assert.deepEqual(parseLayer1VoiceCommand('音量调低', deps), { matched: true, command: 'set_volume', delta: -15 });
  assert.deepEqual(parseLayer1VoiceCommand('把声音调低一点儿', deps), { matched: true, command: 'set_volume', delta: -15 });
  assert.deepEqual(parseLayer1VoiceCommand('声音调轻点儿', deps), { matched: true, command: 'set_volume', delta: -15 });
  assert.deepEqual(parseLayer1VoiceCommand('小声点儿', deps), { matched: true, command: 'set_volume', delta: -15 });
  assert.deepEqual(parseLayer1VoiceCommand('轻一点儿', deps), { matched: true, command: 'set_volume', delta: -15 });
  assert.deepEqual(parseLayer1VoiceCommand('音量调到50', deps), { matched: true, command: 'set_volume', volume: 50 });
  assert.deepEqual(parseLayer1VoiceCommand('声音调到八十', deps), { matched: true, command: 'set_volume', volume: 80 });
  assert.deepEqual(parseLayer1VoiceCommand('静音', deps), { matched: true, command: 'set_volume', volume: 0 });
  assert.deepEqual(parseLayer1VoiceCommand('看我呀', deps), { matched: true, command: 'gaze', type: 'gaze', action: 'track' });
  assert.deepEqual(parseLayer1VoiceCommand('抬头一点', deps), { matched: true, command: 'gaze', type: 'gaze', action: 'pitch_up' });
  assert.deepEqual(parseLayer1VoiceCommand('低头吧', deps), { matched: true, command: 'gaze', type: 'gaze', action: 'pitch_down' });
  assert.deepEqual(parseLayer1VoiceCommand('回正', deps), { matched: true, command: 'gaze', type: 'gaze', action: 'reset' });

  // Long natural Layer-2 sentences must NOT be swallowed by Layer-1 regexes (including stage keywords)
  assert.equal(parseLayer1VoiceCommand('帮我换个更聪明的模型然后总结今天的工作日志', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('我觉得这个话题聊得差不多了我们一会儿再换个话题讨论一下项目进度', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('你能不能帮我看看我桌子上放着的是什么东西', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('帮我写一个前端播放器组件，支持暂停播放和继续播放', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('声音放大器是什么', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('声音降低怎么办', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('音量加减键在哪', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('声音调高会不会破音', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('音量大儿', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('声音小啊', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('音量小呀', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('声音大啊', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('音量大呀', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('小智，你把自己音量大一点声，音量怎么这么小？', deps).matched, false);

  const catalog = getVoiceCommandCatalog();
  assert.ok(catalog.layer1.some(({ id, examples }) => id === 'vision_watch' && examples.includes('停止观察')));
  assert.ok(catalog.layer1.some((c) => c.id === 'media'));
  assert.ok(catalog.layer1.some((c) => c.id === 'listen_mode'));
  assert.ok(catalog.layer1.some((c) => c.id === 'homework'));
  assert.equal(catalog.layer1.some((c) => c.id === 'speed_preset'), false);
  assert.ok(catalog.layer1.some((c) => c.id === 'voiceprint'));
  assert.ok(catalog.layer1.some((c) => c.id === 'voice_help'));
  assert.ok(catalog.layer1.some((c) => c.id === 'power'));
  assert.ok(catalog.layer1.some((c) => c.id === 'reminder'));
  assert.ok(catalog.layer1.some((c) => c.id === 'screen'));
  assert.ok(catalog.layer1.some((c) => c.id === 'local_time'));
  assert.ok(catalog.layer1.some((c) => c.id === 'device_battery'));
  assert.ok(catalog.layer1.some((c) => c.id === 'repeat_last'));
  assert.ok(catalog.layer2.length >= 1);

  // Wake-word prefix stripping integrates cleanly with existing Layer-1 commands
  assert.equal(parseLayer1VoiceCommand('小智，你换一个音色', deps).command, 'switch_voice');
  assert.equal(parseLayer1VoiceCommand('你好小智，晚安！', deps).action, 'sleep');
  assert.equal(parseLayer1VoiceCommand('你好小智，晚安！', deps).screenOff, true);
  assert.equal(parseLayer1VoiceCommand('小智，帮我把声音调大一点', deps).command, 'set_volume');
});

test('executeLayer1VoiceCommand routes media pause/resume/skip commands to audioFocus', async () => {
  const spoken = [];
  const calls = [];
  const device = { conn: { sendJson() {} } };
  const speakStub = async (_d, text) => { spoken.push(text); };

  const activeFocus = {
    pauseContent: () => { calls.push('pause'); return { ok: true, owner: 'werewolf' }; },
    resumeContent: () => { calls.push('resume'); return { ok: true, owner: 'werewolf', focus: 'background' }; },
    skipContent: () => { calls.push('skip'); return { ok: true, owner: 'werewolf' }; },
  };
  assert.equal(await executeLayer1VoiceCommand({ type: 'media', action: 'pause' }, { device, audioFocus: activeFocus, speakToDevice: speakStub }), true);
  assert.equal(await executeLayer1VoiceCommand({ type: 'media', action: 'resume' }, { device, audioFocus: activeFocus, speakToDevice: speakStub }), true);
  assert.equal(await executeLayer1VoiceCommand({ type: 'media', action: 'skip' }, { device, audioFocus: activeFocus, speakToDevice: speakStub }), true);
  assert.deepEqual(calls, ['pause', 'resume', 'skip']);
  assert.deepEqual(spoken, ['好的，已暂停。', '好的，继续播放。', '好的，跳过当前内容。']);

  spoken.length = 0;
  const emptyFocus = {
    pauseContent: () => ({ ok: false, reason: 'no_content' }),
    resumeContent: () => ({ ok: false, reason: 'no_content' }),
    skipContent: () => ({ ok: false, reason: 'no_content' }),
  };
  assert.equal(await executeLayer1VoiceCommand({ type: 'media', action: 'pause' }, { device, audioFocus: emptyFocus, speakToDevice: speakStub }), true);
  assert.equal(await executeLayer1VoiceCommand({ type: 'media', action: 'resume' }, { device, audioFocus: emptyFocus, speakToDevice: speakStub }), true);
  assert.equal(await executeLayer1VoiceCommand({ type: 'media', action: 'skip' }, { device, audioFocus: emptyFocus, speakToDevice: speakStub }), true);
  assert.equal(spoken[0], '当前没有正在播放的内容。');
  assert.match(spoken[1], /没有可继续/);
  assert.match(spoken[2], /没有可跳过/);
});

test('quieting an audible StackChan stops above zero; explicit mute can set zero', async () => {
  let volume = 8;
  const writes = [];
  const deps = {
    device: { conn: { sendJson() {} } },
    getVolume: () => volume,
    setVolume: (next) => { writes.push(next); volume = next; return { ok: true, volume }; },
    speakToDevice: async () => {},
    buildEmotionMessage: (emotion) => ({ emotion }),
  };
  for (const text of ['小声点', '小声点', '静音', '小声点', '大声点']) {
    await executeLayer1VoiceCommand(parseLayer1VoiceCommand(text), deps);
  }
  assert.deepEqual(writes, [1, 0, 15]);
  assert.equal(parseLayer1VoiceCommand('音量调到最小').volume, 1);
});

test('pickNextVoice rotates voices by gender/next and executeLayer1VoiceCommand handles new_phase rollover and switch_voice', async () => {
  const firstMale = pickNextVoice('azure', '', 'male');
  assert.equal(firstMale.provider, 'azure');
  const secondMale = pickNextVoice('azure', firstMale.voice, 'male');
  assert.notEqual(secondMale.voice, firstMale.voice);

  const volcFemale = pickNextVoice('volcengine', '', 'female');
  assert.equal(volcFemale.provider, 'volcengine');
  assert.match(volcFemale.voice, /female.*_v3_uranus_/);
  // Every Volcengine voice in the voice-command rotation pool must be a 3.0 voice
  let cursor = '';
  for (let i = 0; i < 8; i += 1) {
    const picked = pickNextVoice('volcengine', cursor, 'next');
    assert.match(picked.voice, /_v3_uranus_/i, `expected 3.0 voice in rotation pool, got ${picked.voice}`);
    cursor = picked.voice;
  }

  const sessionRouter = createSessionRouter({ defaultSessionId: 's_phase_1' });
  const spoken = [];
  const rolledCalls = [];
  const voiceUpdates = [];
  const device = { conn: { sendJson() {} } };

  await executeLayer1VoiceCommand({ command: 'new_phase' }, {
    device,
    sessionRouter,
    hubClient: {
      async rolloverSession(sid, opts) {
        rolledCalls.push({ sid, opts });
        return { sessionId: 's_phase_2' };
      },
    },
    speakToDevice: async (_d, text) => { spoken.push(text); },
    buildEmotionMessage: (e) => ({ type: 'emotion', emotion: e }),
  });

  assert.deepEqual(rolledCalls, [{ sid: 's_phase_1', opts: { reason: 'voice_new_phase' } }]);
  assert.equal(sessionRouter.getActiveSession().sessionId, 's_phase_2');
  assert.match(spoken[0], /新阶段/);

  await executeLayer1VoiceCommand({ command: 'switch_voice', preference: 'male' }, {
    device,
    sessionRouter,
    getSpeechProvider: () => 'volcengine',
    getSpeechVoice: () => '',
    setSpeechProvider: (provider, opts) => {
      voiceUpdates.push({ provider, voice: opts?.voice });
      return { ok: true };
    },
    speakToDevice: async (_d, text) => { spoken.push(text); },
    buildEmotionMessage: (e) => ({ type: 'emotion', emotion: e }),
  });

  assert.equal(voiceUpdates.length, 1);

  // werewolf_control start passes through to Agent (returns false) when no game is active, and speaks when active
  const wwSpoken = [];
  const passThrough = await executeLayer1VoiceCommand(
    { command: 'werewolf_control', action: 'start' },
    { device, werewolf: { isActive: () => false }, speakToDevice: async (_d, text) => { wwSpoken.push(text); } },
  );
  assert.equal(passThrough, false);
  const alreadyActive = await executeLayer1VoiceCommand(
    { command: 'werewolf_control', action: 'start' },
    { device, werewolf: { isActive: () => true }, speakToDevice: async (_d, text) => { wwSpoken.push(text); } },
  );
  assert.equal(alreadyActive, true);
  assert.match(wwSpoken[0], /已经在狼人杀对局中/);
  assert.equal(voiceUpdates[0].provider, 'volcengine');
  assert.match(voiceUpdates[0].voice, /male/);
  assert.match(spoken[1], /已切换音色为/);

  let vol = 70;
  await executeLayer1VoiceCommand({ command: 'set_volume', delta: 15 }, {
    device,
    getVolume: () => vol,
    setVolume: (v) => { vol = v; return { ok: true, volume: vol }; },
    speakToDevice: async (_d, text) => { spoken.push(text); },
    buildEmotionMessage: (e) => ({ type: 'emotion', emotion: e }),
  });
  assert.equal(vol, 85);
  assert.match(spoken[2], /85%/);

  await executeLayer1VoiceCommand({ command: 'set_volume', volume: 0 }, {
    device,
    getVolume: () => vol,
    setVolume: (v) => { vol = v; return { ok: true, volume: vol }; },
    speakToDevice: async (_d, text) => { spoken.push(text); },
    buildEmotionMessage: (e) => ({ type: 'emotion', emotion: e }),
    setIdle: () => { spoken.push('__idle__'); },
  });
  assert.equal(vol, 0);
  assert.equal(spoken[3], '__idle__');
});

test('createVolumeController syncs MCP self.audio_speaker.set_volume and sendDownlinkAudio avoids double attenuation', async () => {
  const { createVolumeController } = await import('../src/deviceSpeaker.mjs');
  const { sendDownlinkAudio } = await import('../src/audioCodec.mjs');

  const mcpSent = [];
  const mcpDev = { mcpSupported: true, audioFormat: 'opus', conn: { readyState: 'open', sendJson: (m) => mcpSent.push(m), sendBinary() {} } };
  const nonMcpDev = { mcpSupported: false, audioFormat: 'opus', conn: { readyState: 'open', sendJson() {}, sendBinary() {} } };
  const devices = new Map([['a', mcpDev], ['b', nonMcpDev]]);

  const ctrl = createVolumeController({ initialVolume: 65, devices });
  assert.equal(ctrl.getVolume(), 65);
  assert.equal(createVolumeController({ initialVolume: '' }).getVolume(), 70);
  assert.equal(createVolumeController({ initialVolume: null }).getVolume(), 70);
  const res = ctrl.setVolume(40);
  assert.deepEqual(res, { ok: true, volume: 40, syncedDevices: 1 });
  assert.equal(mcpSent.length, 1);
  assert.equal(mcpSent[0].type, 'mcp');
  assert.equal(mcpSent[0].payload.params.name, 'self.audio_speaker.set_volume');
  assert.deepEqual(mcpSent[0].payload.params.arguments, { volume: 40 });

  const encodeCalls = [];
  const codec = { encodeAudioToOpus: async (_buf, opts) => { encodeCalls.push(opts); return [Buffer.from([0xf8, 0x01])]; } };
  await sendDownlinkAudio(mcpDev, Buffer.from('ID3\x03mp3'), { codec, volume: 40, pacing: false });
  await sendDownlinkAudio(nonMcpDev, Buffer.from('ID3\x03mp3'), { codec, volume: 40, pacing: false });
  assert.equal(encodeCalls[0].volume, undefined);
  assert.equal(encodeCalls[1].volume, 40);
});

test('maybeAutoRolloverAfterTurn auto-rolls only StackChan-managed sessions using Hub canonical recommendation', async () => {
  const { maybeAutoRolloverAfterTurn } = await import('../src/voiceCommands.mjs');
  const { createHubClient } = await import('../src/hubClient.mjs');

  // hubClient.waitForTurnReply surfaces rolloverRecommendation from GET /messages
  const hubClient = createHubClient({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        messages: [{ role: 'assistant', turnId: 't_1', status: 'completed', content: 'done' }],
        rolloverRecommendation: { recommended: true, reason: 'slow_ttft' },
      }),
    }),
  });
  const reply = await hubClient.waitForTurnReply('s_auto_1', 't_1', { pollIntervalMs: 10, timeoutMs: 1000 });
  assert.equal(reply.status, 'completed');
  assert.equal(reply.rolloverRecommendation?.recommended, true);
  assert.equal(reply.rolloverRecommendation?.reason, 'slow_ttft');

  // StackChan-owned session (alias='stackchan') rolls over automatically
  const router = createSessionRouter();
  router.bindSession('s_auto_1', { alias: 'stackchan', reason: 'compute_auto' });
  const rolloverCalls = [];
  const fakeHub = {
    async rolloverSession(sid, opts) {
      rolloverCalls.push({ sid, opts });
      return { sessionId: 's_auto_2' };
    },
  };
  const r1 = await maybeAutoRolloverAfterTurn({
    sessionId: 's_auto_1',
    rolloverRecommendation: reply.rolloverRecommendation,
    sessionRouter: router,
    hubClient: fakeHub,
  });
  assert.equal(r1.rolled, true);
  assert.equal(r1.sessionId, 's_auto_2');
  assert.equal(router.getActiveSession().sessionId, 's_auto_2');
  assert.deepEqual(rolloverCalls, [{ sid: 's_auto_1', opts: { reason: 'auto_slow_ttft' } }]);

  // Manually pinned project session (alias !== 'stackchan' and not computeBinding.sessionId) is NOT auto-rolled
  router.bindSession('s_project_pinned', { reason: 'manual' });
  const r2 = await maybeAutoRolloverAfterTurn({
    sessionId: 's_project_pinned',
    rolloverRecommendation: { recommended: true, reason: 'journal_size' },
    sessionRouter: router,
    hubClient: fakeHub,
  });
  assert.equal(r2.rolled, false);
  assert.equal(r2.reason, 'not_auto_session');
  assert.equal(rolloverCalls.length, 1);

  // Compute-bound session via bindCompute (aliases: {} like persisted stackchan-session.json) IS auto-rolled,
  // syncs computeBinding.sessionId, and retries once on transient DIRECT_SESSION_BUSY
  const cbRouter = createSessionRouter();
  cbRouter.bindCompute({ hostId: 'home-dell-7400-dsh', sessionId: 's_cb_1', model: 'deepseek-official/deepseek-flash' });
  assert.equal(cbRouter.getActiveSession().alias, '');
  assert.equal(cbRouter.getActiveSession().computeBindingSessionId, 's_cb_1');
  let busyAttempts = 0;
  const retryHub = {
    async rolloverSession(sid, opts) {
      busyAttempts += 1;
      if (busyAttempts === 1) {
        const err = new Error('busy');
        err.code = 'DIRECT_SESSION_BUSY';
        throw err;
      }
      rolloverCalls.push({ sid, opts });
      return { sessionId: 's_cb_2' };
    },
  };
  const r3 = await maybeAutoRolloverAfterTurn({
    sessionId: 's_cb_1',
    rolloverRecommendation: { recommended: true, reason: 'message_count' },
    sessionRouter: cbRouter,
    hubClient: retryHub,
    busyRetryDelayMs: 5,
  });
  assert.equal(r3.rolled, true);
  assert.equal(r3.sessionId, 's_cb_2');
  assert.equal(busyAttempts, 2);
  assert.equal(cbRouter.getActiveSession().sessionId, 's_cb_2');
  assert.equal(cbRouter.getActiveSession().alias, 'stackchan');
  assert.equal(cbRouter.getActiveSession().computeBindingSessionId, 's_cb_2');

  // Finding 3 regression: if active session changes while rolloverSession is in flight,
  // late completion MUST NOT overwrite/hijack the user's newly selected session.
  const switchRouter = createSessionRouter();
  switchRouter.bindCompute({ hostId: 'home-dell-7400-dsh', sessionId: 's_orig_1' });
  let resolveInFlight;
  const slowRolloverHub = {
    rolloverSession: () => new Promise((resolve) => { resolveInFlight = () => resolve({ sessionId: 's_orig_2' }); }),
  };
  const pendingRollover = maybeAutoRolloverAfterTurn({
    sessionId: 's_orig_1',
    rolloverRecommendation: { recommended: true, reason: 'message_count' },
    sessionRouter: switchRouter,
    hubClient: slowRolloverHub,
  });
  await new Promise((r) => setTimeout(r, 10));
  switchRouter.bindSession('s_user_switched', { reason: 'manual' });
  resolveInFlight();
  const r4 = await pendingRollover;
  assert.equal(r4.rolled, false);
  assert.equal(r4.reason, 'session_changed');
  assert.equal(switchRouter.getActiveSession().sessionId, 's_user_switched');

  // Pre-aborted or mid-retry-aborted signal cancels cleanly without mutating sessionRouter or waiting full retry delay
  const abortedCtrl = new AbortController();
  abortedCtrl.abort(new Error('barge-in'));
  let abortHubCalls = 0;
  const r5 = await maybeAutoRolloverAfterTurn({
    sessionId: 's_cb_2',
    rolloverRecommendation: { recommended: true, reason: 'message_count' },
    sessionRouter: cbRouter,
    hubClient: { rolloverSession: async () => { abortHubCalls += 1; return { sessionId: 's_never' }; } },
    signal: abortedCtrl.signal,
  });
  assert.equal(r5.rolled, false);
  assert.equal(r5.reason, 'aborted');
  assert.equal(abortHubCalls, 0);

  const midAbortCtrl = new AbortController();
  const startedAt = Date.now();
  const midRetryPromise = maybeAutoRolloverAfterTurn({
    sessionId: 's_cb_2',
    rolloverRecommendation: { recommended: true, reason: 'message_count' },
    sessionRouter: cbRouter,
    hubClient: {
      rolloverSession: async () => {
        const err = new Error('busy');
        err.code = 'DIRECT_SESSION_BUSY';
        throw err;
      },
    },
    signal: midAbortCtrl.signal,
    busyRetryDelayMs: 5000,
  });
  await new Promise((r) => setTimeout(r, 20));
  midAbortCtrl.abort(new Error('user spoke'));
  const r6 = await midRetryPromise;
  assert.equal(r6.rolled, false);
  assert.equal(r6.reason, 'aborted');
  assert.ok(Date.now() - startedAt < 1000, 'mid-retry abort must wake immediately instead of sleeping 5000ms');
});

test('createHardwareController sends MCP initialize vision capability, head angles, LED, and take_photo', async () => {
  const { createHardwareController } = await import('../src/deviceSpeaker.mjs');
  const sent = [];
  const dev = { id: 'sc-1', mcpSupported: true, conn: { readyState: 'open', sendJson: (m) => sent.push(m), sendBinary() {} } };
  const ctrl = createHardwareController({
    devices: new Map([['sc-1', dev]]),
    visionUrl: 'https://gw.example.test/vision/explain',
    visionToken: 'vis-tok',
  });

  assert.equal(ctrl.initMcp(dev), true);
  assert.equal(sent[0].payload.method, 'initialize');
  assert.deepEqual(sent[0].payload.params.capabilities.vision, {
    url: 'https://gw.example.test/vision/explain',
    token: 'vis-tok',
  });

  const headRes = ctrl.moveHead({ yaw: -30, pitch: 20, speed: 200 });
  assert.equal(headRes.ok, true);
  assert.equal(sent[1].payload.params.name, 'self.robot.set_head_angles');
  assert.deepEqual(sent[1].payload.params.arguments, { yaw: -30, pitch: 20, speed: 200 });

  const ledRes = ctrl.setLed({ red: 0, green: 120, blue: 168 });
  assert.equal(ledRes.ok, true);
  assert.equal(sent[2].payload.params.name, 'self.robot.set_led_color');
  assert.deepEqual(sent[2].payload.params.arguments, { red: 0, green: 120, blue: 168 });

  assert.equal(ctrl.requestMcpPhoto(dev, 'What is on the desk?'), true);
  assert.equal(sent[3].payload.params.name, 'self.camera.take_photo');
  assert.deepEqual(sent[3].payload.params.arguments, { question: 'What is on the desk?' });
});

test('coalesceSpokenSentences merges short fragments and speakToDevice pipelines next-sentence TTS + Opus prefetch', async () => {
  const { coalesceSpokenSentences } = await import('../src/spokenFilter.mjs');
  const { speakToDevice } = await import('../src/deviceSpeaker.mjs');

  const merged = coalesceSpokenSentences(['你好！', '今天天气不错。', '下午适合出去散步。', '记得带件薄外套，晚上风有点大，温度会降到十五度左右。']);
  assert.equal(merged.length, 2);
  assert.equal(merged[0], '你好！今天天气不错。下午适合出去散步。');

  const events = [];
  let synthCount = 0;
  const device = {
    audioFormat: 'opus',
    audioFrameDurationMs: 10,
    usesStackChanFrames: false,
    conn: {
      readyState: 'open',
      sendJson: (m) => events.push(`${m.type}:${m.state || m.emotion}`),
      sendBinary: () => events.push('pkt'),
    },
  };
  const speechProvider = {
    configured: true,
    async synthesize(sentence) {
      const idx = ++synthCount;
      events.push(`synth:${idx}:${sentence.slice(0, 4)}`);
      return { audio: Buffer.from(`ID3\x03fake-${idx}`) };
    },
  };
  const audioCodec = {
    async encodeAudioToOpus() {
      events.push('encode');
      return Array.from({ length: 7 }, (_, i) => Buffer.from([0xf8, i]));
    },
  };

  const lastDiagnostics = {};

  const res = await speakToDevice(
    device,
    '这是第一段足够长的话，用来测试第一句正在流式发送的过程中是否提前预合成下一句。这是第二段同样足够长的话，用来确认流水线已经把它的语音提前准备好了。',
    { speechProvider, audioCodec, downlinkPacing: true, downlinkPrebufferFrames: 5, volume: 0, lastDiagnostics },
  );
  assert.equal(res.spokenSentences, 2);
  assert.equal(res.sentPackets, 14);
  assert.equal(res.ttsMuted, true);
  assert.equal(lastDiagnostics.lastTtsMuted, true);
  // Sentence 2 synthesis must start BEFORE sentence 1 finishes (pipelined overlap)
  const synth2Idx = events.findIndex((e) => e.startsWith('synth:2:'));
  const firstEndIdx = events.indexOf('tts:sentence_end');
  assert.ok(synth2Idx > 0 && synth2Idx < firstEndIdx, `expected synth:2 (${synth2Idx}) before first sentence_end (${firstEndIdx})`);
});

test('createHardwareController drives listening/thinking pulse/speaking/idle LED & expression states cleanly', async () => {
  const { createHardwareController, speakToDevice } = await import('../src/deviceSpeaker.mjs');
  const sent = [];
  const dev = { id: 'sc-led', mcpSupported: true, listening: false, conn: { readyState: 'open', sendJson: (m) => sent.push(m), sendBinary() {} } };
  const ctrl = createHardwareController({ devices: new Map([['sc-led', dev]]), thinkingPulseMs: 160 });

  // Listening: sky blue + curious
  ctrl.setFeedbackState(dev, 'listening');
  assert.equal(sent[0].type, 'llm');
  assert.equal(sent[0].emotion, 'curious');
  assert.deepEqual(sent[1].payload.params.arguments, { red: 0, green: 110, blue: 168 });

  // Thinking: amber <-> violet high-contrast pulse + firmware-native doubtful
  sent.length = 0;
  ctrl.setFeedbackState(dev, 'thinking');
  assert.equal(sent[0].emotion, 'doubtful');
  assert.deepEqual(sent[1].payload.params.arguments, { red: 168, green: 96, blue: 0 });
  await new Promise((r) => setTimeout(r, 210));
  const ledCalls = sent.filter((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.robot.set_led_color');
  assert.ok(ledCalls.length >= 2, 'thinking pulse emits alternating LED frames');
  assert.deepEqual(ledCalls[1].payload.params.arguments, { red: 90, green: 32, blue: 168 });

  // Speaking: bright emerald green + happy
  sent.length = 0;
  ctrl.setFeedbackState(dev, 'speaking');
  assert.equal(sent[0].emotion, 'happy');
  assert.deepEqual(sent[1].payload.params.arguments, { red: 0, green: 155, blue: 56 });

  // Standby / idle: LED off + neutral (never 'sleepy', which latches firmware is_sleeping_)
  sent.length = 0;
  ctrl.setFeedbackState(dev, 'idle');
  assert.equal(sent[0].emotion, 'neutral');
  assert.deepEqual(sent[1].payload.params.arguments, { red: 0, green: 0, blue: 0 });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(sent.length, 2, 'idle cancels thinking pulse timer with no further LED calls');

  // Post-TTS transition restores listening (sky blue + curious) when device.listening is still true
  sent.length = 0;
  dev.listening = true;
  await speakToDevice(dev, '测试播报', { emotion: 'neutral', hardwareCtrl: ctrl });
  const emotions = sent.filter((m) => m.type === 'llm').map((m) => m.emotion);
  assert.deepEqual(emotions, ['happy', 'curious']);
  const postLed = sent.filter((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.robot.set_led_color').map((m) => m.payload.params.arguments);
  assert.deepEqual(postLed[postLed.length - 1], { red: 0, green: 110, blue: 168 });
});

test('dispatchTurnWithPhaseFollow guards aborted signals against late activeTurnId clobber and phase-follow retry', async () => {
  const { dispatchTurnWithPhaseFollow } = await import('../src/voiceCommands.mjs');
  const device = { activeTurnSessionId: '', activeTurnId: '' };
  let resolveSlowSend;
  const ctrl1 = new AbortController();
  const p1 = dispatchTurnWithPhaseFollow({
    sessionId: 's_1',
    turnOpts: { prompt: 'turn 1' },
    hubClient: {
      sendTurn: () => new Promise((resolve) => { resolveSlowSend = () => resolve({ turnId: 't_stale_1' }); }),
    },
    sessionRouter: { bindSession() {} },
    device,
    signal: ctrl1.signal,
  });
  await new Promise((r) => setTimeout(r, 10));
  // Turn 1 aborts and Turn 2 takes ownership before Turn 1's sendTurn resolves
  ctrl1.abort(new Error('User continued speaking'));
  device.activeTurnId = 't_fresh_2';
  resolveSlowSend();
  const res1 = await p1;
  assert.equal(res1.turnId, 't_stale_1');
  assert.equal(device.activeTurnId, 't_fresh_2', 'aborted Turn 1 must never clobber Turn 2 activeTurnId');

  // Aborted signal must also prevent DIRECT_PHASE_ARCHIVED retry from mutating session binding or device state
  let bindCalls = 0;
  let sendCalls = 0;
  const ctrl2 = new AbortController();
  let rejectArchived;
  const p2 = dispatchTurnWithPhaseFollow({
    sessionId: 's_old',
    turnOpts: { prompt: 'archived' },
    hubClient: {
      sendTurn: () => {
        sendCalls += 1;
        return new Promise((_res, rej) => {
          rejectArchived = () => {
            const err = new Error('archived');
            err.code = 'DIRECT_PHASE_ARCHIVED';
            err.data = { nextSessionId: 's_next' };
            rej(err);
          };
        });
      },
    },
    sessionRouter: { bindSession() { bindCalls += 1; } },
    device,
    signal: ctrl2.signal,
  });
  await new Promise((r) => setTimeout(r, 10));
  ctrl2.abort(new Error('aborted'));
  rejectArchived();
  await assert.rejects(() => p2, /archived/);
  assert.equal(bindCalls, 0, 'aborted dispatch must not rebind session on DIRECT_PHASE_ARCHIVED');
  assert.equal(sendCalls, 1, 'aborted dispatch must not retry sendTurn on DIRECT_PHASE_ARCHIVED');
});

test('speakToDevice delays first sentence_start after tts.start, applies subtitlePrefix, and paces preAudio subtitles', async () => {
  const { speakToDevice } = await import('../src/deviceSpeaker.mjs');
  const events = [];
  const dev = {
    id: 'sc-sub',
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 25,
    usesStackChanFrames: false,
    conn: {
      readyState: 'open',
      sendJson: (m) => events.push({ t: Date.now(), msg: m }),
      sendBinary() {},
    },
  };
  const audioCodec = {
    encodeAudioToOpus: async () => Array.from({ length: 12 }, (_, i) => Buffer.from([0xf8, i])),
  };

  // Pre-audio multi-sentence speech: waits ttsStartSubtitleDelayMs, prefixes chunks, paces across 300ms audio, and ends with neutral (never sleepy)
  await speakToDevice(dev, '第一句发言。第二句补充说明。第三句总结。', {
    audio: Buffer.from('ID3\x03fake-mp3'),
    audioCodec,
    downlinkPacing: true,
    downlinkPrebufferFrames: 4,
    ttsStartSubtitleDelayMs: 40,
    subtitlePrefix: '[3号] ',
  });

  const startEvt = events.find((e) => e.msg.type === 'tts' && e.msg.state === 'start');
  const sentenceStarts = events.filter((e) => e.msg.type === 'tts' && e.msg.state === 'sentence_start');
  assert.ok(startEvt && sentenceStarts.length >= 2, `expected paced sentence_start updates, got ${sentenceStarts.length}`);
  assert.ok(sentenceStarts[0].t - startEvt.t >= 30, `expected delay after tts.start, got ${sentenceStarts[0].t - startEvt.t}ms`);
  assert.equal(sentenceStarts[0].msg.text, '[3号] 第一句发言。');
  assert.ok(sentenceStarts.every((e) => e.msg.text.startsWith('[3号] ')));
  assert.ok(!events.some((e) => e.msg.type === 'llm' && e.msg.emotion === 'sleepy'), 'must never emit sleepy emotion');
  const lastEmotion = events.filter((e) => e.msg.type === 'llm').pop();
  assert.equal(lastEmotion?.msg?.emotion, 'neutral');

  // Abort clears pending subtitle timers cleanly
  events.length = 0;
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 70);
  await speakToDevice(dev, '第一句。第二句。第三句。', {
    audio: Buffer.from('ID3\x03fake-mp3'),
    audioCodec,
    downlinkPacing: true,
    downlinkPrebufferFrames: 4,
    ttsStartSubtitleDelayMs: 20,
    subtitlePrefix: '[复盘] ',
    signal: ac.signal,
  });
  const countAtAbort = events.length;
  await new Promise((r) => setTimeout(r, 260));
  assert.equal(events.length, countAtAbort, 'aborted speakToDevice must not emit leaked subtitle timers');
});

test('executeLayer1VoiceCommand handles gaze commands and hardwareCtrl syncs gaze posture & manual targets', async () => {
  const { createHardwareController, speakToDevice } = await import('../src/deviceSpeaker.mjs');
  const { createSpeakerGazeController } = await import('../src/speakerGaze.mjs');

  const gazeCalls = [];
  const spoken = [];
  const fakeDevice = { id: 'sc-gaze', mcpSupported: true, conn: { readyState: 'open', sendJson() {}, sendBinary() {} } };
  const fakeGaze = {
    async trackSpeakerVisually(dev, opts) { gazeCalls.push(['track', dev.id, opts]); return { ok: true, found: true }; },
    nudgeTarget(id, delta) { gazeCalls.push(['nudge', id, delta]); return { yaw: 0, pitch: 30 }; },
    resetTarget(id) { gazeCalls.push(['reset', id]); return { yaw: 0, pitch: 22 }; },
    applyStatePosture(dev, state, opts) { gazeCalls.push(['posture', dev.id, state, opts]); return true; },
  };
  const speakStub = async (_d, text) => { spoken.push(text); };

  assert.equal(await executeLayer1VoiceCommand({ type: 'gaze', action: 'track' }, { device: fakeDevice, speakerGaze: fakeGaze, speakToDevice: speakStub }), true);
  assert.equal(await executeLayer1VoiceCommand({ type: 'gaze', action: 'pitch_up' }, { device: fakeDevice, speakerGaze: fakeGaze, speakToDevice: speakStub }), true);
  assert.equal(await executeLayer1VoiceCommand({ type: 'gaze', action: 'pitch_down' }, { device: fakeDevice, speakerGaze: fakeGaze, speakToDevice: speakStub }), true);
  assert.equal(await executeLayer1VoiceCommand({ type: 'gaze', action: 'reset' }, { device: fakeDevice, speakerGaze: fakeGaze, speakToDevice: speakStub }), true);
  assert.deepEqual(gazeCalls, [
    ['track', 'sc-gaze', { force: true }],
    ['nudge', 'sc-gaze', { deltaPitch: 8 }],
    ['nudge', 'sc-gaze', { deltaPitch: -8 }],
    ['reset', 'sc-gaze'],
  ]);
  assert.match(spoken[0], /看到你啦/);
  assert.match(spoken[1], /抬头/);
  assert.match(spoken[2], /低头/);
  assert.match(spoken[3], /回正/);

  // Real hardwareCtrl + speakerGaze wiring: manual moveHead updates target, fromGaze does not, speakToDevice pan uses MCP
  const sentJson = [];
  const sentBin = [];
  const mcpDev = { id: 'sc-mcp', mcpSupported: true, usesStackChanFrames: true, conn: { readyState: 'open', sendJson: (m) => sentJson.push(m), sendBinary: (b) => sentBin.push(b) } };
  const ctrl = createHardwareController({ devices: new Map([['sc-mcp', mcpDev]]) });
  const gaze = createSpeakerGazeController({ moveHead: (args) => ctrl.moveHead({ ...args, fromGaze: true }) });
  ctrl.setGazeController(gaze);

  ctrl.moveHead({ yaw: -18, pitch: 28, deviceId: 'sc-mcp' });
  assert.deepEqual({ yaw: gaze.getTarget('sc-mcp').yaw, pitch: gaze.getTarget('sc-mcp').pitch }, { yaw: -18, pitch: 28 });

  sentJson.length = 0;
  sentBin.length = 0;
  await speakToDevice(mcpDev, '二号发言', { pan: 35, hardwareCtrl: ctrl });
  const headCalls = sentJson
    .filter((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.robot.set_head_angles')
    .map((m) => m.payload.params.arguments);
  assert.ok(headCalls.some((a) => a.yaw === 35 && a.pitch === 28), 'speakToDevice pan on MCP device must route via set_head_angles with target pitch');
  assert.equal(sentBin.length, 0, 'MCP device must not receive binary CONTROL_MOTION frames for pan');
});

test('parseLayer1VoiceCommand and executeLayer1VoiceCommand handle voiceprint commands and buildVoiceTurnPrompt formats speakerName', async () => {
  const { buildVoiceTurnPrompt, VOICE_TURN_PROMPT_PREFIX } = await import('../src/streamingSpeaker.mjs');

  assert.deepEqual(parseLayer1VoiceCommand('记住我的声音，我是主人'), {
    matched: true, command: 'voiceprint', type: 'voiceprint', action: 'enroll', name: '主人',
  });
  assert.deepEqual(parseLayer1VoiceCommand('录入声纹叫我小明。'), {
    matched: true, command: 'voiceprint', type: 'voiceprint', action: 'enroll', name: '小明',
  });
  assert.deepEqual(parseLayer1VoiceCommand('开启声纹过滤'), {
    matched: true, command: 'voiceprint', type: 'voiceprint', action: 'gate', policy: 'enrolled_only',
  });
  assert.deepEqual(parseLayer1VoiceCommand('关闭声纹过滤'), {
    matched: true, command: 'voiceprint', type: 'voiceprint', action: 'gate', policy: 'tag',
  });
  assert.deepEqual(parseLayer1VoiceCommand('清空声纹'), {
    matched: true, command: 'voiceprint', type: 'voiceprint', action: 'clear',
  });
  assert.equal(parseLayer1VoiceCommand('帮我介绍一下声纹识别的原理').matched, false);

  const calls = [];
  const spoken = [];
  const device = { conn: { sendJson() {} } };
  const speakStub = async (_d, text) => { spoken.push(text); };
  const fakeStore = {
    async enroll(name, wav) {
      calls.push(['enroll', name, wav?.length || 0]);
      if (!wav || wav.length < 10) return { ok: false, reason: 'too_short' };
      return { ok: true, profile: { name } };
    },
    setGatePolicy(policy) { calls.push(['gate', policy]); return { ok: true, gatePolicy: policy }; },
    clearProfiles() { calls.push(['clear']); return { ok: true }; },
  };

  assert.equal(await executeLayer1VoiceCommand(
    { type: 'voiceprint', action: 'enroll', name: '主人' },
    { device, speakerProfiles: fakeStore, lastUplinkWav: Buffer.alloc(64), speakToDevice: speakStub },
  ), true);
  assert.equal(await executeLayer1VoiceCommand(
    { type: 'voiceprint', action: 'enroll', name: '主人' },
    { device, speakerProfiles: fakeStore, lastUplinkWav: Buffer.alloc(4), speakToDevice: speakStub },
  ), true);
  assert.equal(await executeLayer1VoiceCommand(
    { type: 'voiceprint', action: 'gate', policy: 'enrolled_only' },
    { device, speakerProfiles: fakeStore, speakToDevice: speakStub },
  ), true);
  assert.equal(await executeLayer1VoiceCommand(
    { type: 'voiceprint', action: 'clear' },
    { device, speakerProfiles: fakeStore, speakToDevice: speakStub },
  ), true);

  assert.deepEqual(calls, [
    ['enroll', '主人', 64],
    ['enroll', '主人', 4],
    ['gate', 'enrolled_only'],
    ['clear'],
  ]);
  assert.equal(spoken[0], '已记住主人的声音啦。');
  assert.match(spoken[1], /太短/);
  assert.match(spoken[2], /开启声纹过滤/);
  assert.equal(spoken[3], '已清空本地声纹库。');

  assert.equal(
    buildVoiceTurnPrompt('你好', { speakerName: '' }),
    `${VOICE_TURN_PROMPT_PREFIX}\n\n用户语音：你好`,
  );
  assert.equal(
    buildVoiceTurnPrompt('今天天气怎么样', { speakerName: '主人' }),
    `${VOICE_TURN_PROMPT_PREFIX}\n\n用户语音（说话人：主人）：今天天气怎么样`,
  );
  const multi = buildVoiceTurnPrompt('你好', { speakerCount: 2, formattedText: '[说话人1] 你好\n[说话人2] 嗯', speakerName: '主人' });
  assert.match(multi, /\(主说话人：主人\)/);
  assert.match(multi, /\[说话人1\] 你好/);
  assert.match(VOICE_TURN_PROMPT_PREFIX, /记住我的声音/);
});

test('parseLayer1VoiceCommand and executeLayer1VoiceCommand handle voice_help commands cleanly', async () => {
  assert.deepEqual(parseLayer1VoiceCommand('你会哪些口令？'), {
    matched: true, command: 'voice_help', type: 'voice_help', topic: 'all',
  });
  assert.deepEqual(parseLayer1VoiceCommand('语音帮助'), {
    matched: true, command: 'voice_help', type: 'voice_help', topic: 'all',
  });
  assert.deepEqual(parseLayer1VoiceCommand('怎么录声纹？'), {
    matched: true, command: 'voice_help', type: 'voice_help', topic: 'voiceprint',
  });
  assert.equal(parseLayer1VoiceCommand('帮我写一个语音帮助页面的前端代码').matched, false);

  const spoken = [];
  const speakStub = async (_d, text) => { spoken.push(text); };
  assert.equal(await executeLayer1VoiceCommand({ type: 'voice_help', topic: 'voiceprint' }, { device: {}, speakToDevice: speakStub }), true);
  assert.equal(await executeLayer1VoiceCommand({ type: 'voice_help', topic: 'all' }, { device: {}, speakToDevice: speakStub }), true);
  assert.match(spoken[0], /记住我的声音/);
  assert.match(spoken[0], /开启声纹过滤/);
  assert.match(spoken[1], /玩狼人杀/);
  assert.match(spoken[1], /进入待机.*保持收音.*退出待机.*设备休眠/);
});

test('gateway end-to-end: night screen-off sleep restores brightness on Device-Id reconnect, 2-step power_off confirmation, reminders/battery/time/repeat, and bundle registration', async (t) => {
  const crypto = await import('node:crypto');
  const net = await import('node:net');
  const { EventEmitter } = await import('node:events');
  const { createStackChanGateway } = await import('../src/gateway.mjs');
  const { encodeWsFrame } = await import('../src/wsServer.mjs');
  const { GATEWAY_BUNDLE_FILES } = await import('../scripts/build-release.mjs');

  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/deviceMcpClient.mjs'));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/smartSpeakerCommands.mjs'));

  function connectMcpDevice({ port, deviceIdHeader, tools = [], initialBrightness = 75, battery = { level: 68, charging: true }, autoListenOnTtsStop = false }) {
    return new Promise((resolve, reject) => {
      const wsKey = crypto.randomBytes(16).toString('base64');
      const socket = net.connect(port, '127.0.0.1');
      const emitter = new EventEmitter();
      const textMessages = [];
      const mcpCalls = [];
      const reminders = [];
      let brightness = initialBrightness;
      let upgraded = false;
      let recvBuf = Buffer.alloc(0);
      let closedByServer = false;

      const sendJson = (obj) => {
        if (!socket.destroyed && socket.writable) {
          socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), { masked: true }));
        }
      };

      const handleInboundJson = (msg) => {
        textMessages.push(msg);
        emitter.emit('json', msg);
        if (autoListenOnTtsStop && msg.type === 'tts' && msg.state === 'stop') {
          // Real xiaozhi-esp32 auto-mode immediately re-enters listening after tts:stop
          sendJson({ type: 'listen', state: 'start', mode: 'auto' });
        }
        if (msg.type === 'mcp' && msg.payload?.method) {
          const { id, method, params } = msg.payload;
          if (method === 'initialize') {
            sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'StackChan', version: '1.6.2.12' }, capabilities: { tools: {} } } } });
          } else if (method === 'tools/list') {
            sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id, result: { tools: tools.map((name) => ({ name })) } } });
          } else if (method === 'tools/call') {
            const name = params?.name;
            const args = params?.arguments || {};
            mcpCalls.push({ name, args });
            if (name === 'self.get_device_status') {
              sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ screen: { brightness, theme: 'light' }, battery }) }] } } });
            } else if (name === 'self.screen.set_brightness') {
              brightness = args.brightness;
              sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'true' }] } } });
            } else if (name === 'self.screen.set_theme') {
              sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'true' }] } } });
            } else if (name === 'self.robot.create_reminder') {
              const r = { id: reminders.length + 1, duration_ms: args.duration_seconds * 1000, message: args.message, repeat: Boolean(args.repeat) };
              reminders.push(r);
              sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(r.id) }] } } });
            } else if (name === 'self.robot.get_reminders') {
              sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(reminders) }] } } });
            } else if (name === 'self.robot.stop_reminder') {
              const idx = reminders.findIndex((r) => r.id === args.id);
              if (idx >= 0) reminders.splice(idx, 1);
              sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'true' }] } } });
            } else if (name === 'self.system.power_off') {
              sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'true' }] } } });
            } else {
              sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'true' }] } } });
            }
          }
        }
      };

      const parseFrames = () => {
        while (recvBuf.length >= 2) {
          const opcode = recvBuf[0] & 0x0f;
          let len = recvBuf[1] & 0x7f;
          let offset = 2;
          if (len === 126) { if (recvBuf.length < 4) return; len = recvBuf.readUInt16BE(2); offset = 4; }
          else if (len === 127) { if (recvBuf.length < 10) return; len = Number(recvBuf.readBigUInt64BE(2)); offset = 10; }
          if (recvBuf.length < offset + len) return;
          const payload = recvBuf.subarray(offset, offset + len);
          recvBuf = recvBuf.subarray(offset + len);
          if (opcode === 0x1) handleInboundJson(JSON.parse(payload.toString('utf8')));
          else if (opcode === 0x8) { closedByServer = true; emitter.emit('ws_close'); }
          else if (opcode === 0x9) socket.write(encodeWsFrame(0xa, payload, { masked: true }));
        }
      };

      socket.on('connect', () => {
        socket.write([
          'GET /ws HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${wsKey}`,
          'Sec-WebSocket-Version: 13',
          'Authorization: Bearer dev-tok',
          `Device-Id: ${deviceIdHeader}`,
          '', '',
        ].join('\r\n'));
      });
      socket.on('data', (chunk) => {
        recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
        if (!upgraded) {
          const idx = recvBuf.indexOf('\r\n\r\n');
          if (idx === -1) return;
          upgraded = true;
          recvBuf = recvBuf.subarray(idx + 4);
          resolve({
            textMessages, mcpCalls, reminders,
            getBrightness: () => brightness,
            isClosedByServer: () => closedByServer,
            sendJson,
            waitForJson(pred, timeoutMs = 10_000) {
              const hit = textMessages.find(pred);
              if (hit) return Promise.resolve(hit);
              return new Promise((res, rej) => {
                const timer = setTimeout(() => { emitter.off('json', onMsg); rej(new Error('Timed out waiting for JSON')); }, timeoutMs);
                const onMsg = (m) => { if (pred(m)) { clearTimeout(timer); emitter.off('json', onMsg); res(m); } };
                emitter.on('json', onMsg);
              });
            },
            waitForClose(timeoutMs = 10_000) {
              if (closedByServer) return Promise.resolve();
              return new Promise((res, rej) => {
                const timer = setTimeout(() => rej(new Error('Timed out waiting for close')), timeoutMs);
                emitter.once('ws_close', () => { clearTimeout(timer); res(); });
              });
            },
            close() { if (!socket.destroyed) socket.destroy(); },
          });
        }
        parseFrames();
      });
      socket.on('error', reject);
    });
  }

  let hubTurns = 0;
  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-tok',
    defaultSessionId: 's_smart',
    lanPresenceProbe: false,
    downlinkPacing: false,
    sleepDelayMs: 10,
    timezone: 'Asia/Shanghai',
    speechProvider: {
      configured: true,
      async synthesize() { return { audio: Buffer.from('ID3\x03fake'), contentType: 'audio/mpeg' }; },
    },
    audioCodec: { encodeAudioToOpus: async () => [Buffer.from([0xf8, 0x01])] },
    hubClient: {
      async sendTurn() { hubTurns += 1; return { turnId: `t_${hubTurns}` }; },
      async waitForTurnReply() { return { status: 'completed', content: '太阳光中的蓝光更容易发生瑞利散射。' }; },
      async stopTurn() {},
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const mac = 'aa:bb:cc:dd:ee:01';
  const baseTools = ['self.get_device_status', 'self.screen.set_brightness', 'self.screen.set_theme', 'self.robot.create_reminder', 'self.robot.get_reminders', 'self.robot.stop_reminder'];

  // 1. Connect via real xiaozhi Device-Id header (older firmware without self.system.power_off)
  const dev1 = await connectMcpDevice({ port: addr.port, deviceIdHeader: mac, tools: baseTools, initialBrightness: 75 });
  t.after(() => dev1.close());
  dev1.sendJson({ type: 'hello', version: 2, transport: 'websocket', features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await dev1.waitForJson((m) => m.type === 'hello');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(gateway.getStatus().connectedDevices[0].deviceId, mac, 'gateway must identify xiaozhi devices via Device-Id header');

  // 2. Agent turn -> caches lastAssistantReply -> 再说一遍 replays without calling Hub again!
  dev1.sendJson({ type: 'listen', state: 'stop', text: '天空为什么是蓝色的' });
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('瑞利散射'));
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(hubTurns, 1);

  dev1.textMessages.length = 0;
  dev1.sendJson({ type: 'listen', state: 'stop', text: '小智，再说一遍' });
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('瑞利散射'));
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(hubTurns, 1, 'repeat_last must replay cached reply without calling Hub');

  // 3. Local time + battery + reminder create/list/stop_all (all 0 Hub turns!)
  dev1.textMessages.length = 0;
  dev1.sendJson({ type: 'listen', state: 'stop', text: '现在几点了' });
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && /现在是/.test(m.text));
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  dev1.textMessages.length = 0;
  dev1.sendJson({ type: 'listen', state: 'stop', text: '还剩多少电' });
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('68%') && m.text.includes('充电'));
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  dev1.textMessages.length = 0;
  dev1.sendJson({ type: 'listen', state: 'stop', text: '5分钟后提醒我关火' });
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('5 分钟') && m.text.includes('关火'));
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(dev1.reminders.length, 1);

  dev1.textMessages.length = 0;
  dev1.sendJson({ type: 'listen', state: 'stop', text: '有哪些提醒' });
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('关火') && m.text.includes('5 分钟'));
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  dev1.textMessages.length = 0;
  dev1.sendJson({ type: 'listen', state: 'stop', text: '取消提醒' });
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('已取消全部 1 个提醒'));
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(dev1.reminders.length, 0);

  // 4. Older firmware without self.system.power_off -> polite guidance, zero power_off calls
  dev1.textMessages.length = 0;
  dev1.sendJson({ type: 'listen', state: 'stop', text: '彻底关机' });
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('当前固件还不支持彻底关机'));
  await dev1.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(dev1.mcpCalls.some((c) => c.name === 'self.system.power_off'), false);

  // 5. Night screen-off sleep (晚安) in real auto-mode (emits listen:start on tts:stop!) -> never emits 'sleepy', LED stays (0,0,0), brightness=0, WS closed cleanly!
  const devAuto = await connectMcpDevice({ port: addr.port, deviceIdHeader: mac, tools: baseTools, initialBrightness: 75, autoListenOnTtsStop: true });
  t.after(() => devAuto.close());
  devAuto.sendJson({ type: 'hello', version: 2, transport: 'websocket', features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await devAuto.waitForJson((m) => m.type === 'hello');
  devAuto.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await devAuto.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  devAuto.textMessages.length = 0;
  devAuto.mcpCalls.length = 0;
  devAuto.sendJson({ type: 'listen', state: 'stop', text: '你好小智，晚安' });
  await devAuto.waitForClose();
  assert.equal(devAuto.isClosedByServer(), true, 'auto-mode night sleep must close WS despite firmware listen:start after tts:stop');
  assert.equal(devAuto.getBrightness(), 0, 'night sleep must turn screen brightness to 0');
  assert.equal(devAuto.textMessages.some((m) => m.type === 'llm' && m.emotion === 'sleepy'), false, 'night sleep must NEVER emit sleepy emotion');
  const lastLedNight = devAuto.mcpCalls.filter((c) => c.name === 'self.robot.set_led_color').at(-1);
  assert.deepEqual(lastLedNight?.args, { red: 0, green: 0, blue: 0 }, 'LED must remain off (0,0,0) and not be overwritten blue by auto listen:start');
  assert.ok(devAuto.mcpCalls.some((c) => c.name === 'self.robot.set_head_angles' && c.args.yaw === 0 && c.args.pitch === 0));

  // 5b. Light sleep (退下) in real auto-mode also closes WS cleanly without leaving LED blue
  const devLight = await connectMcpDevice({ port: addr.port, deviceIdHeader: 'aa:bb:cc:dd:ee:02', tools: baseTools, initialBrightness: 60, autoListenOnTtsStop: true });
  t.after(() => devLight.close());
  devLight.sendJson({ type: 'hello', version: 2, transport: 'websocket', features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await devLight.waitForJson((m) => m.type === 'hello');
  devLight.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await devLight.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  devLight.mcpCalls.length = 0;
  devLight.sendJson({ type: 'listen', state: 'stop', text: '退下' });
  await devLight.waitForClose();
  assert.equal(devLight.isClosedByServer(), true, 'auto-mode light sleep must close WS cleanly');
  assert.equal(devLight.getBrightness(), 60, 'light sleep must not alter brightness');
  assert.deepEqual(devLight.mcpCalls.filter((c) => c.name === 'self.robot.set_led_color').at(-1)?.args, { red: 0, green: 0, blue: 0 });

  // 6. Reconnect with SAME Device-Id (now patched firmware exposing self.system.power_off + autoListenOnTtsStop) -> brightness auto-restored to 75!
  const dev2 = await connectMcpDevice({ port: addr.port, deviceIdHeader: mac, tools: [...baseTools, 'self.system.power_off'], initialBrightness: 0, autoListenOnTtsStop: true });
  t.after(() => dev2.close());
  dev2.sendJson({ type: 'hello', version: 2, transport: 'websocket', features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await dev2.waitForJson((m) => m.type === 'hello');
  const restoreDeadline = Date.now() + 1000;
  while (dev2.getBrightness() !== 75 && Date.now() < restoreDeadline) await new Promise((r) => setTimeout(r, 15));
  assert.equal(dev2.getBrightness(), 75, 'reconnecting after night sleep must auto-restore saved brightness');

  // 7. 2-step verbal confirmation for self.system.power_off in auto-mode (cancel then confirm without auto listen:start clobbering LED)
  dev2.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await dev2.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  dev2.textMessages.length = 0;
  dev2.sendJson({ type: 'listen', state: 'stop', text: '彻底关机' });
  await dev2.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('确定要彻底关机吗'));
  await dev2.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(dev2.mcpCalls.some((c) => c.name === 'self.system.power_off'), false);

  dev2.textMessages.length = 0;
  dev2.sendJson({ type: 'listen', state: 'stop', text: '算了' });
  await dev2.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('已取消关机'));
  await dev2.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(dev2.mcpCalls.some((c) => c.name === 'self.system.power_off'), false);

  dev2.textMessages.length = 0;
  dev2.sendJson({ type: 'listen', state: 'stop', text: '彻底关机' });
  await dev2.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('确定要彻底关机吗'));
  await dev2.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  dev2.textMessages.length = 0;
  dev2.mcpCalls.length = 0;
  dev2.sendJson({ type: 'listen', state: 'stop', text: '确定' });
  await dev2.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('正在关机'));
  const poDeadline = Date.now() + 1000;
  while (!dev2.mcpCalls.some((c) => c.name === 'self.system.power_off') && Date.now() < poDeadline) await new Promise((r) => setTimeout(r, 15));
  const poCall = dev2.mcpCalls.find((c) => c.name === 'self.system.power_off');
  assert.ok(poCall, 'confirmed power_off must invoke self.system.power_off');
  assert.equal(poCall.args.delay_ms, 800);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(dev2.mcpCalls.filter((c) => c.name === 'self.robot.set_led_color').at(-1)?.args, { red: 0, green: 0, blue: 0 }, 'confirmed power_off LED must stay off and not be overwritten by auto listen:start');
  assert.equal(hubTurns, 1, 'none of the Layer-1 smart speaker commands may hit Hub Agent');

  // 8. Explicit abort barge-in during farewell TTS cancels night sleep cleanly (does NOT close WS or black out screen, clears powerTransitionUntil)
  const devAbort = await connectMcpDevice({ port: addr.port, deviceIdHeader: 'aa:bb:cc:dd:ee:03', tools: baseTools, initialBrightness: 80, autoListenOnTtsStop: true });
  t.after(() => devAbort.close());
  devAbort.sendJson({ type: 'hello', version: 2, transport: 'websocket', features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await devAbort.waitForJson((m) => m.type === 'hello');
  devAbort.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await devAbort.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  devAbort.textMessages.length = 0;
  devAbort.mcpCalls.length = 0;
  devAbort.sendJson({ type: 'listen', state: 'stop', text: '晚安' });
  await devAbort.waitForJson((m) => m.type === 'tts' && m.state === 'start');
  devAbort.sendJson({ type: 'abort', reason: 'wake_word_detected' });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(devAbort.isClosedByServer(), false, 'explicit abort during farewell must cancel sleep and keep WS open');
  assert.equal(devAbort.getBrightness(), 80, 'explicit abort during farewell must NOT dim screen to 0');
});
