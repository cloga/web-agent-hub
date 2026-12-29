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

test('parseLayer1VoiceCommand matches all 6 short Layer-1 commands and avoids false-triggering long Layer-2 sentences', () => {
  const sessionRouter = createSessionRouter({ defaultSessionId: 's_default', aliases: { chief: 's_chief' } });
  const deps = { sessionRouter, parseSpeechVoiceCommand, parseStageVoiceControl };

  assert.deepEqual(parseLayer1VoiceCommand('闭嘴！', deps), { matched: true, command: 'media', type: 'media', action: 'pause' });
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
  assert.equal(catalog.layer1.length, 13);
  assert.ok(catalog.layer1.some((c) => c.id === 'media'));
  assert.ok(catalog.layer1.some((c) => c.id === 'homework'));
  assert.ok(catalog.layer1.some((c) => c.id === 'speed_preset'));
  assert.ok(catalog.layer1.some((c) => c.id === 'voiceprint'));
  assert.ok(catalog.layer1.some((c) => c.id === 'voice_help'));
  assert.ok(catalog.layer2.length >= 1);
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

  // Manually pinned project session (alias !== 'stackchan') is NOT auto-rolled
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

  const res = await speakToDevice(
    device,
    '这是第一段足够长的话，用来测试第一句正在流式发送的过程中是否提前预合成下一句。这是第二段同样足够长的话，用来确认流水线已经把它的语音提前准备好了。',
    { speechProvider, audioCodec, downlinkPacing: true, downlinkPrebufferFrames: 5 },
  );
  assert.equal(res.spokenSentences, 2);
  assert.equal(res.sentPackets, 14);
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
});
