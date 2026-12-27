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

  assert.equal(parseLayer1VoiceCommand('闭嘴！', deps).command, 'stop_speaking');
  assert.equal(parseLayer1VoiceCommand('停一下', deps).command, 'stop_speaking');
  assert.equal(parseLayer1VoiceCommand('新开对话', deps).command, 'new_phase');
  assert.equal(parseLayer1VoiceCommand('开启新阶段', deps).command, 'new_phase');
  assert.equal(parseLayer1VoiceCommand('换个音色', deps).preference, 'next');
  assert.equal(parseLayer1VoiceCommand('换男声', deps).preference, 'male');
  assert.equal(parseLayer1VoiceCommand('换女声', deps).preference, 'female');
  assert.equal(parseLayer1VoiceCommand('玩狼人杀', deps).action, 'start');
  assert.equal(parseLayer1VoiceCommand('退出狼人杀', deps).action, 'stop');
  assert.equal(parseLayer1VoiceCommand('切换语音到火山', deps).provider, 'volcengine');
  assert.equal(parseLayer1VoiceCommand('切到总管', deps).target, 'chief');
  assert.equal(parseLayer1VoiceCommand('暂停播放', deps).command, 'stage_control');
  assert.deepEqual(parseLayer1VoiceCommand('大声点', deps), { matched: true, command: 'set_volume', delta: 15 });
  assert.deepEqual(parseLayer1VoiceCommand('音量调小', deps), { matched: true, command: 'set_volume', delta: -15 });
  assert.deepEqual(parseLayer1VoiceCommand('音量调到50', deps), { matched: true, command: 'set_volume', volume: 50 });
  assert.deepEqual(parseLayer1VoiceCommand('声音调到八十', deps), { matched: true, command: 'set_volume', volume: 80 });
  assert.deepEqual(parseLayer1VoiceCommand('静音', deps), { matched: true, command: 'set_volume', volume: 0 });

  // Long natural Layer-2 sentences must NOT be swallowed by Layer-1 regexes (including stage keywords)
  assert.equal(parseLayer1VoiceCommand('帮我换个更聪明的模型然后总结今天的工作日志', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('我觉得这个话题聊得差不多了我们一会儿再换个话题讨论一下项目进度', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('你能不能帮我看看我桌子上放着的是什么东西', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('帮我写一个前端播放器组件，支持暂停播放和继续播放', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('声音放大器是什么', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('声音降低怎么办', deps).matched, false);
  assert.equal(parseLayer1VoiceCommand('音量加减键在哪', deps).matched, false);

  const catalog = getVoiceCommandCatalog();
  assert.equal(catalog.layer1.length, 7);
  assert.ok(catalog.layer2.length >= 1);
});

test('pickNextVoice rotates voices by gender/next and executeLayer1VoiceCommand handles new_phase rollover and switch_voice', async () => {
  const firstMale = pickNextVoice('azure', '', 'male');
  assert.equal(firstMale.provider, 'azure');
  const secondMale = pickNextVoice('azure', firstMale.voice, 'male');
  assert.notEqual(secondMale.voice, firstMale.voice);

  const volcFemale = pickNextVoice('volcengine', '', 'female');
  assert.equal(volcFemale.provider, 'volcengine');
  assert.match(volcFemale.voice, /female/);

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
  });
  assert.equal(vol, 0);
  assert.equal(spoken.length, 3);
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
