import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VOICE_TURN_PROMPT_PREFIX,
  buildVoiceTurnPrompt,
  splitCompletedStreamingSentences,
  isRealToolExecutionEvent,
  createStreamingSpeaker,
  runStreamingTurnReply,
} from '../src/streamingSpeaker.mjs';
import { createHubClient } from '../src/hubClient.mjs';

test('buildVoiceTurnPrompt prepends concise spoken-style hint and supports opt-out', () => {
  const hinted = buildVoiceTurnPrompt('今天天气怎么样');
  assert.match(hinted, /\[StackChan 语音对话\]/);
  assert.match(hinted, /今天天气怎么样$/);
  assert.equal(buildVoiceTurnPrompt('今天天气怎么样', { enabled: false }), '今天天气怎么样');
  assert.equal(buildVoiceTurnPrompt('   '), '');
});

test('buildVoiceTurnPrompt formats multi-speaker diarization and keeps single-speaker format unchanged', () => {
  const formatted = '[说话人1] 帮我查下明天的天气\n[说话人2] 晚上吃什么';
  const multi = buildVoiceTurnPrompt('帮我查下明天的天气 晚上吃什么', {
    enabled: true,
    speakerCount: 2,
    formattedText: formatted,
  });
  assert.match(multi, /\[StackChan 语音对话\]/);
  assert.match(multi, /检测到 2 位说话人/);
  assert.match(multi, /用户语音：\n\[说话人1\] 帮我查下明天的天气\n\[说话人2\] 晚上吃什么$/);

  const singleExact = buildVoiceTurnPrompt('今天天气怎么样');
  assert.equal(
    buildVoiceTurnPrompt('今天天气怎么样', { enabled: true, speakerCount: 1, formattedText: '[说话人1] 今天天气怎么样' }),
    singleExact,
  );
  assert.equal(
    buildVoiceTurnPrompt('今天天气怎么样', { enabled: true, speakerCount: 2, formattedText: '   ' }),
    singleExact,
  );
  assert.equal(
    buildVoiceTurnPrompt('帮我查下明天的天气 晚上吃什么', { enabled: false, speakerCount: 2, formattedText: formatted }),
    formatted,
  );
});

test('splitCompletedStreamingSentences splits only on confirmed boundaries and holds unclosed code blocks', () => {
  assert.deepEqual(splitCompletedStreamingSentences('正在查'), { readyRaw: '', remainder: '正在查' });
  assert.deepEqual(splitCompletedStreamingSentences('今天晴天。明天有'), {
    readyRaw: '今天晴天。',
    remainder: '明天有',
  });
  assert.deepEqual(splitCompletedStreamingSentences('Hello world. Next'), {
    readyRaw: 'Hello world.',
    remainder: ' Next',
  });
  assert.deepEqual(splitCompletedStreamingSentences('先看代码：\n```js\nconst a = 1;'), {
    readyRaw: '',
    remainder: '先看代码：\n```js\nconst a = 1;',
  });
  assert.deepEqual(splitCompletedStreamingSentences('先看代码：\n```js\nconst a = 1;\n```\n搞定了。'), {
    readyRaw: '先看代码：\n```js\nconst a = 1;\n```\n搞定了。',
    remainder: '',
  });
});

test('splitCompletedStreamingSentences earlySplit cuts first clause at >=12 chars and holds shorter/unclosed clauses', () => {
  // Too short (< 12 chars before comma) -> do not early split
  assert.deepEqual(splitCompletedStreamingSentences('好的没问题，继续说', { earlySplit: true }), {
    readyRaw: '',
    remainder: '好的没问题，继续说',
  });
  // >= 12 chars before Chinese comma / semicolon -> early split
  assert.deepEqual(
    splitCompletedStreamingSentences('我刚才帮你检查了一下全部服务，目前都正常', { earlySplit: true }),
    { readyRaw: '我刚才帮你检查了一下全部服务，', remainder: '目前都正常' },
  );
  assert.deepEqual(
    splitCompletedStreamingSentences('第一项检查已经全部通过了；第二项正在跑', { earlySplit: true }),
    { readyRaw: '第一项检查已经全部通过了；', remainder: '第二项正在跑' },
  );
  // English comma + space with >= 12 chars
  assert.deepEqual(
    splitCompletedStreamingSentences('All services are healthy, and latency dropped', { earlySplit: true }),
    { readyRaw: 'All services are healthy,', remainder: ' and latency dropped' },
  );
  // Default earlySplit=false does NOT cut at comma
  assert.deepEqual(
    splitCompletedStreamingSentences('我刚才帮你检查了一下全部服务，目前都正常'),
    { readyRaw: '', remainder: '我刚才帮你检查了一下全部服务，目前都正常' },
  );
  // Unclosed code fence still blocks earlySplit
  assert.deepEqual(
    splitCompletedStreamingSentences('我刚才帮你检查了一下代码，\n```js\nconst a = 1;', { earlySplit: true }),
    { readyRaw: '', remainder: '我刚才帮你检查了一下代码，\n```js\nconst a = 1;' },
  );
  // Trailing ASCII colon/semicolon without whitespace must NOT split mid-URL or mid-timestamp
  assert.deepEqual(
    splitCompletedStreamingSentences('请打开网页链接 https:', { earlySplit: true }),
    { readyRaw: '', remainder: '请打开网页链接 https:' },
  );
  assert.deepEqual(
    splitCompletedStreamingSentences('今天的会议安排在下午 12:', { earlySplit: true }),
    { readyRaw: '', remainder: '今天的会议安排在下午 12:' },
  );
  assert.deepEqual(
    splitCompletedStreamingSentences('Here is the summary: all checks passed', { earlySplit: true }),
    { readyRaw: 'Here is the summary:', remainder: ' all checks passed' },
  );
});

test('createStreamingSpeaker early-splits only the first clause and disables early-split once first chunk is queued', async () => {
  const synthCalls = [];
  const device = {
    id: 'dev-early',
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioFrameDurationMs: 60,
    mcpSupported: true,
    conn: { readyState: 'open', sendJson() {}, sendBinary() {} },
  };
  const speaker = createStreamingSpeaker({
    device,
    speechProvider: {
      configured: true,
      async synthesize(text) {
        synthCalls.push(text);
        return { audio: Buffer.from('OggS') };
      },
    },
    audioCodec: { async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; } },
    downlinkPacing: false,
  });

  // First clause >= 12 chars triggers immediate early-split on Chinese comma
  speaker.pushDelta({ delta: '我刚才帮你检查了一下全部服务，接下来还要看日志', textEpoch: 0, textEnd: 22 });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(synthCalls, ['我刚才帮你检查了一下全部服务，']);

  // Second clause with comma >= 12 chars must NOT early-split because first chunk is already queued/spoken
  speaker.pushDelta({ delta: '和监控指标是否都恢复正常，暂时不要结束', textEpoch: 0, textEnd: 40 });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(synthCalls, ['我刚才帮你检查了一下全部服务，']);

  const res = await speaker.finish('我刚才帮你检查了一下全部服务，接下来还要看日志和监控指标是否都恢复正常，暂时不要结束。');
  assert.equal(res.streamed, true);
  assert.deepEqual(synthCalls, [
    '我刚才帮你检查了一下全部服务，',
    '接下来还要看日志和监控指标是否都恢复正常，暂时不要结束。',
  ]);
});

test('createStreamingSpeaker jump-starts TTS on first sentence before finish() and appends missing final tail', async () => {
  const sentJson = [];
  const synthCalls = [];
  const feedbackStates = [];
  const device = {
    id: 'dev-1',
    usesStackChanFrames: true,
    conn: {
      readyState: 'open',
      sendJson: (msg) => sentJson.push(msg),
      sendBinary: () => {},
    },
  };
  const speechProvider = {
    configured: true,
    async synthesize(sentence) {
      synthCalls.push(sentence);
      return { audio: Buffer.from('mock-audio') };
    },
  };
  const audioCodec = {
    async encodeToOpusPackets() {
      return [Buffer.from([0xf8, 0x01, 0x02])];
    },
  };
  const hardwareCtrl = {
    setFeedbackState: (_dev, state) => feedbackStates.push(state),
  };

  const speaker = createStreamingSpeaker({
    device,
    emotion: 'happy',
    speechProvider,
    audioCodec,
    downlinkPacing: false,
    hardwareCtrl,
  });

  speaker.pushDelta({ delta: '第一句已经好了。第二句正', textEpoch: 0, textEnd: 12 });
  // Wait briefly for the streaming worker to synthesize and emit sentence 1 before finish()
  await new Promise((r) => setTimeout(r, 25));

  assert.deepEqual(synthCalls, ['第一句已经好了。']);
  assert.ok(sentJson.some((m) => m.type === 'tts' && m.state === 'start'));
  assert.ok(sentJson.some((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text === '第一句已经好了。'));
  assert.ok(!sentJson.some((m) => m.type === 'tts' && m.state === 'stop'));
  assert.deepEqual(feedbackStates, ['speaking']);

  let fallbackCalled = false;
  // Simulate finalContent containing the tail whose last WS delta was dropped
  const res = await speaker.finish('第一句已经好了。第二句正在收尾。', {
    fallbackSpeak: async () => { fallbackCalled = true; },
  });
  assert.equal(fallbackCalled, false);
  assert.equal(res.streamed, true);
  assert.equal(res.spokenSentences, 2);
  assert.deepEqual(synthCalls, ['第一句已经好了。', '第二句正在收尾。']);
  assert.equal(sentJson.filter((m) => m.type === 'tts' && m.state === 'start').length, 1);
  assert.equal(sentJson.filter((m) => m.type === 'tts' && m.state === 'stop').length, 1);
  assert.deepEqual(feedbackStates, ['speaking', 'idle']);
});

test('runStreamingTurnReply returns accurate E2E stage metrics for both streaming and post-tool fallback turns', async () => {
  const { runStreamingTurnReply } = await import('../src/streamingSpeaker.mjs');
  const makeDevice = (id) => ({
    id,
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioFrameDurationMs: 60,
    conn: { readyState: 'open', sendJson() {}, sendBinary() {} },
  });

  // Case 1: Streaming reply
  const dispatchAt1 = Date.now() - 25;
  const hubStream = {
    async subscribeTurnDeltas(_sid, _tid, { onDelta }) {
      setTimeout(() => onDelta({ delta: '你好，今天是晴天。', textEpoch: 0, textEnd: 9 }), 10);
      return { close() {} };
    },
    async waitForTurnReply() {
      await new Promise((r) => setTimeout(r, 35));
      return {
        status: 'completed',
        content: '你好，今天是晴天。',
        message: { turnTelemetry: { effectiveModel: 'gpt-5-mini', toolCalls: 0 } },
      };
    },
  };
  const streamOut = await runStreamingTurnReply({
    hubClient: hubStream,
    sessionId: 's_1',
    turnId: 't_stream',
    device: makeDevice('dev-m1'),
    stage: { updateSubtitle() {} },
    sessionRouter: { getActiveSession: () => null },
    speakToDevice: async () => ({ spokenSentences: 1, sentPackets: 1, ttsFirstMs: 5, ttsTotalMs: 10, firstAudioAt: Date.now() }),
    speechProvider: {
      configured: true,
      async synthesize() {
        await new Promise((r) => setTimeout(r, 12));
        return { audio: Buffer.from('a') };
      },
    },
    audioCodec: { async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; } },
    downlinkPacing: false,
    agentDispatchAt: dispatchAt1,
    volume: 0,
  });
  assert.equal(streamOut.completed, true);
  assert.equal(streamOut.metrics.streamed, true);
  assert.ok(streamOut.metrics.sentPackets > 0);
  assert.equal(streamOut.metrics.ttsMuted, true);
  assert.equal(streamOut.metrics.model, 'gpt-5-mini');
  assert.equal(streamOut.metrics.toolCalls, 0);
  assert.ok(typeof streamOut.metrics.agentTtftMs === 'number' && streamOut.metrics.agentTtftMs >= 20);
  assert.ok(typeof streamOut.metrics.agentTotalMs === 'number' && streamOut.metrics.agentTotalMs >= streamOut.metrics.agentTtftMs);
  assert.ok(typeof streamOut.metrics.ttsFirstMs === 'number' && streamOut.metrics.ttsFirstMs >= 8);
  assert.ok(typeof streamOut.metrics.firstAudioAt === 'number' && streamOut.metrics.firstAudioAt >= dispatchAt1);
  assert.equal(streamOut.metrics.preTtsWaitMs, streamOut.metrics.firstAudioAt - dispatchAt1);
  assert.equal(streamOut.metrics.fallbackSynthWaitMs, null);
  assert.equal(streamOut.metrics.ttsSentenceFirstMaxMs, streamOut.metrics.sentenceFirstWaitMs[0]);

  // Case 2: Tool turn suppresses streaming and captures fallbackSpeak metrics
  const dispatchAt2 = Date.now() - 15;
  const fallbackAudioAt = Date.now() + 30;
  const hubTool = {
    async subscribeTurnDeltas(_sid, _tid, { onTool }) {
      setTimeout(() => onTool({ phase: 'start', name: 'search', totalCount: 1 }), 5);
      return { close() {} };
    },
    async waitForTurnReply() {
      await new Promise((r) => setTimeout(r, 20));
      return {
        status: 'completed',
        content: '已经查好了，一切正常。',
        message: { turnTelemetry: { effectiveModel: 'claude-sonnet', toolCalls: 2, ttftMs: 140 } },
      };
    },
  };
  const toolOut = await runStreamingTurnReply({
    hubClient: hubTool,
    sessionId: 's_1',
    turnId: 't_tool',
    device: makeDevice('dev-m2'),
    stage: { updateSubtitle() {} },
    sessionRouter: { getActiveSession: () => null },
    speakToDevice: async () => ({ spokenSentences: 1, sentPackets: 3, ttsFirstMs: 88, ttsTotalMs: 210, firstAudioAt: fallbackAudioAt }),
    speechProvider: { configured: true, async synthesize() { return { audio: Buffer.from('a') }; } },
    downlinkPacing: false,
    agentDispatchAt: dispatchAt2,
  });
  assert.equal(toolOut.completed, true);
  assert.equal(toolOut.metrics.streamed, false);
  assert.equal(toolOut.metrics.model, 'claude-sonnet');
  assert.equal(toolOut.metrics.toolCalls, 2);
  assert.equal(toolOut.metrics.agentTtftMs, 140);
  assert.equal(toolOut.metrics.ttsFirstMs, 88);
  assert.equal(toolOut.metrics.firstAudioAt, fallbackAudioAt);
  assert.equal(toolOut.metrics.preTtsWaitMs, fallbackAudioAt - dispatchAt2);
  assert.ok(toolOut.metrics.fallbackSynthWaitMs >= 0);
  assert.equal(toolOut.metrics.streamSuppressedByTool, true);
  assert.equal(toolOut.metrics.streamSuppressReason, 'tool');
  assert.equal(toolOut.metrics.streamSuppressCount, 1);
  assert.equal(toolOut.metrics.streamToolSuppressCount, 1);

  // Case 3: Real Hub persisted message schema (effectiveModel, toolCallCount, reasoningMeta) + null/''/boolean non-coercion
  const hubRealSchema = {
    async subscribeTurnDeltas(_sid, _tid, { onTool }) {
      setTimeout(() => {
        onTool({ ordinal: 3, revision: 4, phase: 'start', name: 'web_search', totalCount: 3 });
        const finish = { ordinal: 3, revision: 5, phase: 'finish', name: 'web_search', status: 'failed', durationMs: 42, totalCount: 3 };
        onTool(finish);
        onTool(finish);
      }, 5);
      return { close() {} };
    },
    async waitForTurnReply() {
      await new Promise((r) => setTimeout(r, 15));
      return {
        status: 'completed',
        content: '这是真实 Hub 消息结构。',
        message: {
          effectiveModel: 'gpt-5.4-mini',
          toolCallCount: null,
          reasoningMeta: {
            configuredModel: 'fallback-model',
            responseEvidence: { model: 'evidence-model' },
            toolCalls: '',
            ttftMs: 215,
          },
          turnTelemetry: { toolCalls: false, ttftMs: null },
        },
      };
    },
  };
  const realOut = await runStreamingTurnReply({
    hubClient: hubRealSchema,
    sessionId: 's_1',
    turnId: 't_real',
    device: makeDevice('dev-m3'),
    stage: { updateSubtitle() {} },
    sessionRouter: { getActiveSession: () => null },
    speakToDevice: async () => ({ spokenSentences: 1, sentPackets: 2, ttsFirstMs: 50, ttsTotalMs: 120, firstAudioAt: Date.now() }),
    speechProvider: { configured: true, async synthesize() { return { audio: Buffer.from('a') }; } },
    downlinkPacing: false,
  });
  assert.equal(realOut.metrics.model, 'gpt-5.4-mini');
  assert.equal(realOut.metrics.toolCalls, 3);
  assert.equal(realOut.metrics.toolWaitMs, 42);
  assert.deepEqual(realOut.metrics.toolBreakdown, [{ tool: 'web_search', calls: 1, failures: 1, totalMs: 42, maxMs: 42 }]);
  assert.equal(realOut.metrics.agentTtftMs, 215);
});

test('runStreamingTurnReply cleanly aborts in-flight streaming worker on waitForTurnReply error', async () => {
  const sentJson = [];
  const device = {
    id: 'dev-err',
    conn: { readyState: 'open', sendJson: (m) => sentJson.push(m), sendBinary: () => {} },
  };
  let deltaCb = null;
  let subClosed = false;
  const hubClient = {
    async subscribeTurnDeltas(_sid, _tid, { onDelta }) {
      deltaCb = onDelta;
      return { close() { subClosed = true; } };
    },
    async waitForTurnReply() {
      deltaCb({ delta: '已开始播报第一句。', textEpoch: 0, textEnd: 9 });
      await new Promise((r) => setTimeout(r, 20));
      throw new Error('HTTP 502');
    },
  };
  const { runStreamingTurnReply } = await import('../src/streamingSpeaker.mjs');
  await assert.rejects(
    () => runStreamingTurnReply({
      hubClient,
      sessionId: 's_1',
      turnId: 't_1',
      device,
      stage: { updateSubtitle() {} },
      sessionRouter: { getActiveSession: () => null },
      speakToDevice: async () => {},
      speechProvider: { configured: true, async synthesize() { return { audio: Buffer.from('a') }; } },
      audioCodec: { async encodeToOpusPackets() { return [Buffer.from([0xf8, 0x01])]; } },
      downlinkPacing: false,
    }),
    /HTTP 502/,
  );
  assert.equal(subClosed, true);
  assert.equal(sentJson.filter((m) => m.type === 'tts' && m.state === 'start').length, 1);
  assert.equal(sentJson.filter((m) => m.type === 'tts' && m.state === 'stop').length, 1);
});

test('runStreamingTurnReply stops partial playback when the delta subscription itself rejects', async () => {
  const states = [];
  let sawPacket;
  const firstPacket = new Promise((resolve) => { sawPacket = resolve; });
  const failure = new Error('Subscription failed after delivering a delta');
  const device = {
    usesStackChanFrames: false,
    conn: { readyState: 'open', sendJson: (message) => { if (message.type === 'tts') states.push(message.state); }, sendBinary: sawPacket },
  };
  const result = runStreamingTurnReply({
    device, sessionId: 's_1', turnId: 't_subscription_error', downlinkPacing: false,
    hubClient: {
      async subscribeTurnDeltas(_sid, _tid, { onDelta }) {
        onDelta({ delta: '订阅报错之前已经开始播报。' });
        await firstPacket;
        throw failure;
      },
      async waitForTurnReply() { assert.fail('wait must not run after subscription failure'); },
    },
    speechProvider: { configured: true, async synthesize() { return { audio: Buffer.from([1]) }; } },
  });
  await assert.rejects(result, (err) => err === failure);
  assert.equal(states.filter((state) => state === 'stop').length, 1);
  assert.equal(device.activeStreamSpeaker, null);
});

test('createStreamingSpeaker keeps sentence 1 instant and coalesces short follow-up fragments', async () => {
  const synthCalls = [];
  const device = {
    id: 'dev-coal',
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioFrameDurationMs: 60,
    mcpSupported: true,
    conn: { readyState: 'open', sendJson() {}, sendBinary() {} },
  };
  const speaker = createStreamingSpeaker({
    device,
    speechProvider: {
      configured: true,
      async synthesize(text) {
        synthCalls.push(text);
        return { audio: Buffer.from('ID3\x03mp3') };
      },
    },
    audioCodec: { async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; } },
    downlinkPacing: false,
  });

  // Sentence 1 fires immediately
  speaker.pushDelta({ delta: '好的。', textEpoch: 0, textEnd: 3 });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(synthCalls, ['好的。']);

  // Short follow-up fragments are buffered and coalesced instead of triggering separate TTS calls
  speaker.pushDelta({ delta: '明白了。第一点。', textEpoch: 0, textEnd: 11 });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(synthCalls, ['好的。']);

  const res = await speaker.finish('好的。明白了。第一点。马上开始处理。');
  assert.equal(res.streamed, true);
  assert.deepEqual(synthCalls, ['好的。', '明白了。 第一点。 马上开始处理。']);
});

test('createDownlinkPacer eliminates inter-sentence drain gaps and prepareDownlinkPackets fast-paths matching Ogg/Opus', async () => {
  const {
    createDownlinkPacer,
    sendDownlinkAudio,
    prepareDownlinkPackets,
    parseOpusPacketDurationMs,
    packOpusPacketsToOgg,
  } = await import('../src/audioCodec.mjs');

  // RFC 6716 TOC duration parsing: 0x18 = SILK NB 60ms (config=3, code=0), 0x08 = SILK NB 20ms (config=1, code=0)
  assert.equal(parseOpusPacketDurationMs(Buffer.from([0x18, 0xaa])), 60);
  assert.equal(parseOpusPacketDurationMs(Buffer.from([0x08, 0xaa])), 20);
  assert.equal(parseOpusPacketDurationMs(Buffer.from([0x09, 0xaa])), 40);

  // Zero-ffmpeg Ogg/Opus fast-path when frame duration matches (60ms) and no software volume scaling is needed
  const ogg60 = packOpusPacketsToOgg([Buffer.from([0x18, 0x01, 0x02]), Buffer.from([0x18, 0x03, 0x04])], { sampleRate: 16000, frameDurationMs: 60 });
  const ogg20 = packOpusPacketsToOgg([Buffer.from([0x08, 0x01, 0x02]), Buffer.from([0x08, 0x03, 0x04])], { sampleRate: 16000, frameDurationMs: 20 });
  let ffmpegCalls = 0;
  const fakeCodec = {
    async encodeAudioToOpus() {
      ffmpegCalls += 1;
      return [Buffer.from([0x18, 0x99])];
    },
  };
  const mcpDevice = { audioFormat: 'opus', audioSampleRate: 16000, audioFrameDurationMs: 60, mcpSupported: true };
  const fastPkts = await prepareDownlinkPackets(mcpDevice, ogg60, { codec: fakeCodec, volume: 60 });
  assert.equal(ffmpegCalls, 0, 'matching 60ms Ogg/Opus must bypass ffmpeg');
  assert.equal(fastPkts.length, 2);

  // Mismatched 20ms Ogg/Opus or non-MCP software volume falls back to ffmpeg
  await prepareDownlinkPackets(mcpDevice, ogg20, { codec: fakeCodec, volume: 100 });
  assert.equal(ffmpegCalls, 1, 'mismatched 20ms Ogg/Opus must fall back to ffmpeg');
  await prepareDownlinkPackets({ ...mcpDevice, mcpSupported: false }, ogg60, { codec: fakeCodec, volume: 50 });
  assert.equal(ffmpegCalls, 2, 'software volume scaling must fall back to ffmpeg');

  // Shared DownlinkPacer: two 4-frame sentences share one 6-frame prebuffer without a 360ms inter-sentence drain
  let fakeNow = 1000;
  const sleeps = [];
  const fakeSleep = async (ms) => { sleeps.push(ms); fakeNow += ms; };
  const pacer = createDownlinkPacer({ frameDurationMs: 60, prebufferFrames: 6, pacing: true, sleepImpl: fakeSleep, nowImpl: () => fakeNow });
  const sent = [];
  const dev = { audioFormat: 'opus', audioFrameDurationMs: 60, protocolVersion: 1, usesStackChanFrames: false, conn: { readyState: 'open', sendBinary: (b) => sent.push(b) } };
  const fourPkts = Array.from({ length: 4 }, (_, i) => Buffer.from([0x18, i]));
  await sendDownlinkAudio(dev, Buffer.alloc(0), { preparedPackets: fourPkts, pacer, drain: false });
  assert.deepEqual(sleeps, [], 'sentence 1 (4 < 6 prebuffer) sends with zero sleep and zero drain');
  await sendDownlinkAudio(dev, Buffer.alloc(0), { preparedPackets: fourPkts, pacer, drain: false });
  // Frames 5..6 burst, frames 7..8 pace at +60ms each; no 360ms drain yet
  assert.deepEqual(sleeps, [60, 60]);
  await pacer.drain();
  assert.deepEqual(sleeps, [60, 60, 480], 'single drain runs once at end of full reply (360ms + 120ms tail margin)');
  assert.equal(sent.length, 8);

  // Underrun recovery: after an inter-sentence stall (> prebuffer window), pacer refills the prebuffer burst instead of streaming at 0-frame cushion
  let stallNow = 5000;
  const stallSleeps = [];
  const stallPacer = createDownlinkPacer({
    frameDurationMs: 60,
    prebufferFrames: 3,
    pacing: true,
    sleepImpl: async (ms) => { stallSleeps.push(ms); stallNow += ms; },
    nowImpl: () => stallNow,
  });
  // Sentence 1: 4 frames -> first 3 burst, 4th paces 60ms
  await sendDownlinkAudio(dev, Buffer.alloc(0), { preparedPackets: fourPkts, pacer: stallPacer, drain: false });
  assert.deepEqual(stallSleeps, [60]);
  // Simulate 500ms TTS stall between sentences (> 3 * 60 = 180ms)
  stallNow += 500;
  stallSleeps.length = 0;
  // Sentence 2: 4 frames -> first 3 burst immediately to refill ESP32 jitter buffer, 4th paces 60ms
  await sendDownlinkAudio(dev, Buffer.alloc(0), { preparedPackets: fourPkts, pacer: stallPacer, drain: false });
  assert.deepEqual(stallSleeps, [60], 'after underrun stall, pacer must refill prebufferFrames before resuming 60ms pacing');
  await stallPacer.drain();
  assert.deepEqual(stallSleeps, [60, 300], 'drain should wait 3*60ms + 120ms tail margin');

  // Short-sentence underrun (< prebufferFrames): 1-frame sentence 1 -> 400ms stall -> 5-frame & 10-frame sentence 2
  let shortNow = 0;
  const shortSleeps = [];
  const shortPacer = createDownlinkPacer({
    frameDurationMs: 60,
    prebufferFrames: 5,
    pacing: true,
    sleepImpl: async (ms) => { shortSleeps.push(ms); shortNow += ms; },
    nowImpl: () => shortNow,
  });
  await sendDownlinkAudio(dev, Buffer.alloc(0), { preparedPackets: [Buffer.from([0x18, 0])], pacer: shortPacer, drain: false });
  shortNow += 400; // > 1 * 60ms -> buffer drained
  const fivePkts = Array.from({ length: 5 }, (_, i) => Buffer.from([0x18, i]));
  await sendDownlinkAudio(dev, Buffer.alloc(0), { preparedPackets: fivePkts, pacer: shortPacer, drain: false });
  assert.deepEqual(shortSleeps, [], '5-frame refill after short-sentence stall bursts cleanly');
  await shortPacer.drain();
  assert.deepEqual(shortSleeps, [420], 'drain after 5-frame refill must wait full 5*60 + 120ms without truncation');

  // Also ensure 10-frame sentence 2 after short-sentence stall bursts exactly 5 frames (no double-burst)
  let shortNow2 = 0;
  const shortSleeps2 = [];
  const shortPacer2 = createDownlinkPacer({
    frameDurationMs: 60,
    prebufferFrames: 5,
    pacing: true,
    sleepImpl: async (ms) => { shortSleeps2.push(ms); shortNow2 += ms; },
    nowImpl: () => shortNow2,
  });
  await sendDownlinkAudio(dev, Buffer.alloc(0), { preparedPackets: [Buffer.from([0x18, 0])], pacer: shortPacer2, drain: false });
  shortNow2 += 400;
  const tenPkts = Array.from({ length: 10 }, (_, i) => Buffer.from([0x18, i]));
  await sendDownlinkAudio(dev, Buffer.alloc(0), { preparedPackets: tenPkts, pacer: shortPacer2, drain: false });
  assert.deepEqual(shortSleeps2, [60, 60, 60, 60, 60], '10-frame sentence after short-sentence stall bursts 5 frames then paces 5 intervals');
});

test('createStreamingSpeaker falls back cleanly to finalContent when opening prefix was missed', async () => {
  const synthCalls = [];
  const device = {
    id: 'dev-2',
    conn: { readyState: 'open', sendJson: () => {}, sendBinary: () => {} },
  };
  const speaker = createStreamingSpeaker({
    device,
    speechProvider: {
      configured: true,
      async synthesize(sentence) { synthCalls.push(sentence); return { audio: Buffer.from('a') }; },
    },
    downlinkPacing: false,
  });

  // textEnd (20) > delta.length (4) means we joined mid-stream and missed the prefix
  speaker.pushDelta({ delta: '半截句。', textEpoch: 0, textEnd: 20 });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(synthCalls.length, 0);

  let fallbackText = '';
  const res = await speaker.finish('完整的一句话。', {
    fallbackSpeak: async (txt) => {
      fallbackText = txt;
      return { spokenSentences: 1, sentPackets: 2 };
    },
  });
  assert.equal(res.streamed, false);
  assert.equal(fallbackText, '完整的一句话。');
});

test('hubClient.subscribeTurnDeltas negotiates Web PubSub, joins session group, and filters turn.delta by turnId', async () => {
  const sentFrames = [];
  const listeners = new Map();
  let closed = false;

  class MockWebSocket {
    constructor(url, protocol) {
      this.url = url;
      this.protocol = protocol;
      this.readyState = 1;
      queueMicrotask(() => {
        for (const fn of listeners.get('open') || []) fn();
      });
    }
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    }
    send(data) {
      sentFrames.push(JSON.parse(data));
    }
    close() {
      closed = true;
      this.readyState = 3;
    }
  }

  const client = createHubClient({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-tok',
    WebSocketImpl: MockWebSocket,
    fetchImpl: async (url) => {
      assert.equal(url, 'https://hub.example.test/api/pubsub/negotiate');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          mode: 'webpubsub',
          protocol: 'json.webpubsub.azure.v1',
          url: 'wss://wps.example.test/client/hubs/hub',
        }),
      };
    },
  });

  const received = [];
  const sub = await client.subscribeTurnDeltas('s_123', 't_abc', {
    onDelta: (ev) => received.push(ev),
  });
  await new Promise((r) => setTimeout(r, 10));

  assert.deepEqual(sentFrames, [{ type: 'joinGroup', group: 'session:s_123', ackId: 1 }]);

  const emitMessage = (obj) => {
    for (const fn of listeners.get('message') || []) {
      fn({ data: JSON.stringify(obj) });
    }
  };
  emitMessage({
    type: 'message',
    data: { type: 'turn.delta', sessionId: 's_123', turnId: 't_other', payload: { delta: 'ignore', textEpoch: 0, textEnd: 6 } },
  });
  emitMessage({
    type: 'message',
    data: { type: 'turn.delta', sessionId: 's_123', turnId: 't_abc', payload: { delta: '你好。', textEpoch: 0, textEnd: 3 } },
  });

  assert.deepEqual(received, [{ delta: '你好。', textEpoch: 0, textEnd: 3 }]);
  assert.equal(sub.isConnected(), true);
  sub.close();
  assert.equal(closed, true);
  assert.equal(sub.isConnected(), false);
});

test('waitForTurnReply wakes immediately on Web PubSub terminal event while keeping low-frequency safety poll', async () => {
  const listeners = new Map();
  class MockWebSocket {
    constructor() {
      this.readyState = 1;
      queueMicrotask(() => {
        for (const fn of listeners.get('open') || []) fn();
      });
    }
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    }
    send() {}
    close() { this.readyState = 3; }
  }

  let messagePolls = 0;
  let ready = false;
  const client = createHubClient({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-tok',
    WebSocketImpl: MockWebSocket,
    fetchImpl: async (url) => {
      if (url.endsWith('/api/pubsub/negotiate')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ mode: 'webpubsub', url: 'wss://wps.example.test/hub' }),
        };
      }
      messagePolls += 1;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          messages: ready ? [{ role: 'assistant', turnId: 't_wake', status: 'completed', content: '秒回结果。' }] : [],
        }),
      };
    },
  });

  const hints = [];
  const sub = await client.subscribeTurnDeltas('s_wake', 't_wake', {
    onDelta: () => {},
    onTerminalHint: (h) => hints.push(h),
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sub.isConnected(), true);

  const startedAt = Date.now();
  const waitPromise = client.waitForTurnReply('s_wake', 't_wake', {
    wakeSource: sub,
    connectedPollIntervalMs: 5000,
    pollIntervalMs: 250,
    timeoutMs: 6000,
  });

  // Wait 60ms — should only have done 1 initial poll (NOT 250ms polling)
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(messagePolls, 1);

  // Emit canonical Hub turn.done + session.message -> should wake immediately (<1000ms, far below 5000ms connectedPollIntervalMs)
  ready = true;
  for (const fn of listeners.get('message') || []) {
    fn({
      data: JSON.stringify({
        type: 'message',
        data: {
          type: 'turn.done',
          sessionId: 's_wake',
          turnId: 't_wake',
          payload: {},
        },
      }),
    });
    fn({
      data: JSON.stringify({
        type: 'message',
        data: {
          type: 'session.message',
          sessionId: 's_wake',
          turnId: 't_wake',
          payload: { message: { role: 'assistant', turnId: 't_wake', content: '秒回结果。' } },
        },
      }),
    });
  }

  const reply = await waitPromise;
  const elapsed = Date.now() - startedAt;
  assert.equal(reply.status, 'completed');
  assert.equal(reply.content, '秒回结果。');
  assert.equal(messagePolls, 2);
  assert.deepEqual(hints.map((h) => h.type), ['turn.done', 'session.message']);
  assert.ok(elapsed < 1000, `expected event-driven wake < 1000ms, got ${elapsed}ms`);
  sub.close();
});

test('waitForTurnReply re-polls immediately on in-flight hint and falls back to fast polling on WS disconnect', async () => {
  const listeners = new Map();
  class MockWebSocket {
    constructor() {
      this.readyState = 1;
      queueMicrotask(() => {
        for (const fn of listeners.get('open') || []) fn();
      });
    }
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    }
    send() {}
    close() { this.readyState = 3; }
  }

  // Case A: turn.done arrives WHILE first /messages HTTP fetch is in-flight -> immediate re-poll without sleeping 5000ms
  let pollsA = 0;
  const clientA = createHubClient({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-tok',
    WebSocketImpl: MockWebSocket,
    fetchImpl: async (url) => {
      if (url.endsWith('/api/pubsub/negotiate')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ mode: 'webpubsub', url: 'wss://wps.example.test/hub' }) };
      }
      pollsA += 1;
      if (pollsA === 1) {
        // Emit turn.done while poll #1 is in-flight
        for (const fn of listeners.get('message') || []) {
          fn({ data: JSON.stringify({ type: 'message', data: { type: 'turn.done', sessionId: 's_a', turnId: 't_a', payload: {} } }) });
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ messages: [] }) };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ messages: [{ role: 'assistant', turnId: 't_a', status: 'completed', content: 'in-flight ok' }] }),
      };
    },
  });
  const subA = await clientA.subscribeTurnDeltas('s_a', 't_a', { onDelta: () => {} });
  await new Promise((r) => setTimeout(r, 15));
  const t0 = Date.now();
  const resA = await clientA.waitForTurnReply('s_a', 't_a', { wakeSource: subA, connectedPollIntervalMs: 5000, pollIntervalMs: 50, timeoutMs: 3000 });
  assert.equal(resA.status, 'completed');
  assert.equal(pollsA, 2);
  assert.ok(Date.now() - t0 < 500, 'in-flight terminal hint must trigger immediate re-poll');
  subA.close();

  // Case B: WS disconnects mid-turn -> wakes sleep and falls back to fast pollIntervalMs
  listeners.clear();
  let pollsB = 0;
  const clientB = createHubClient({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-tok',
    WebSocketImpl: MockWebSocket,
    fetchImpl: async (url) => {
      if (url.endsWith('/api/pubsub/negotiate')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ mode: 'webpubsub', url: 'wss://wps.example.test/hub' }) };
      }
      pollsB += 1;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          messages: pollsB >= 3 ? [{ role: 'assistant', turnId: 't_b', status: 'completed', content: 'fallback ok' }] : [],
        }),
      };
    },
  });
  const subB = await clientB.subscribeTurnDeltas('s_b', 't_b', { onDelta: () => {} });
  await new Promise((r) => setTimeout(r, 15));
  const t1 = Date.now();
  const waitB = clientB.waitForTurnReply('s_b', 't_b', { wakeSource: subB, connectedPollIntervalMs: 5000, pollIntervalMs: 30, timeoutMs: 3000 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(pollsB, 1);
  for (const fn of listeners.get('close') || []) fn();
  const resB = await waitB;
  assert.equal(resB.status, 'completed');
  assert.equal(subB.isConnected(), false);
  assert.ok(Date.now() - t1 < 1000, 'WS disconnect must wake and fall back to fast polling');
});

test('isRealToolExecutionEvent distinguishes real tool calls from passive thinking/status hints', () => {
  // Passive thinking/lifecycle hints must NOT suppress instant chat streaming
  assert.equal(isRealToolExecutionEvent({ label: '正在思考…', totalCount: 0, activeCount: 0 }), false);
  assert.equal(isRealToolExecutionEvent({ label: '正在深度思考…', totalCount: 0, activeCount: 0 }), false);
  assert.equal(isRealToolExecutionEvent({ label: '正在加载会话上下文…', totalCount: 0, activeCount: 0 }), false);
  assert.equal(isRealToolExecutionEvent(null), false);

  // Real tool executions MUST suppress mid-turn streaming
  assert.equal(isRealToolExecutionEvent({ label: '正在调用 powershell…', totalCount: 1, activeCount: 1, phase: 'start', name: 'powershell' }), true);
  assert.equal(isRealToolExecutionEvent({ label: '工具执行完成，正在分析结果…', totalCount: 3, activeCount: 0, phase: 'finish' }), true);
  assert.equal(isRealToolExecutionEvent({ label: '正在调用 view…', totalCount: 0, activeCount: 0 }), true);
  assert.equal(isRealToolExecutionEvent({ label: '子代理 explore（第 1 步）：正在调用 grep：audioFocus', totalCount: 0, activeCount: 0 }), true);
  assert.match(VOICE_TURN_PROMPT_PREFIX, /静默执行工具|最终口语结论/);
});

test('multi-tool turn suppresses intermediate commentary (turn.tool & textEpoch reset) and speaks ONLY final reply', async () => {
  const streamedSynthCalls = [];
  const fallbackTexts = [];
  const sentJson = [];
  const feedbackStates = [];
  const device = {
    id: 'dev-tools',
    conn: { readyState: 'open', sendJson: (m) => sentJson.push(m), sendBinary() {} },
  };
  const speaker = createStreamingSpeaker({
    device,
    speechProvider: {
      configured: true,
      async synthesize(text) {
        streamedSynthCalls.push(text);
        return { audio: Buffer.from('a') };
      },
    },
    audioCodec: { async encodeToOpusPackets() { return [Buffer.from([0xf8, 0x01])]; } },
    downlinkPacing: false,
    hardwareCtrl: { setFeedbackState: (_d, s) => feedbackStates.push(s) },
  });

  // Passive thinking hint alone must NOT suppress pure-chat turns (tested separately below),
  // but once real tools run, all intermediate progress updates across epochs must stay silent.
  speaker.notifyTool({ label: '正在深度思考…', totalCount: 0, activeCount: 0 });
  speaker.notifyTool({ label: '正在调用 powershell…', totalCount: 33, activeCount: 1, phase: 'start', name: 'powershell' });
  speaker.pushDelta({
    delta: "Next I'll read the start of the gateway supervisor source to check how its gateway dir and defaults are configured.",
    textEpoch: 0,
    textEnd: 115,
  });
  speaker.pushDelta({
    delta: '',
    textEpoch: 1,
    textEnd: 0,
    archivedText: "Next I'll read the start of the gateway supervisor source to check how its gateway dir and defaults are configured.",
  });
  speaker.notifyTool({ label: '正在调用 grep…', totalCount: 43, activeCount: 1, phase: 'start', name: 'grep' });
  speaker.pushDelta({
    delta: "I'll search the gateway runtime for the audioFocus implementation to identify how channels compete.",
    textEpoch: 1,
    textEnd: 99,
  });
  speaker.pushDelta({ delta: '', textEpoch: 2, textEnd: 0, archivedText: "I'll search the gateway runtime..." });
  speaker.pushDelta({ delta: '不是卡住了，狼人杀刚才被对话通道暂停了。', textEpoch: 2, textEnd: 19 });
  await new Promise((r) => setTimeout(r, 30));

  // Zero intermediate commentary may be synthesized or sent to TTS during tool execution
  assert.deepEqual(streamedSynthCalls, []);
  assert.equal(sentJson.length, 0);

  const finalReply = '不是卡住了，狼人杀刚才被对话通道暂停了。等这句回完会自动继续。';
  const res = await speaker.finish(finalReply, {
    fallbackSpeak: async (txt) => {
      fallbackTexts.push(txt);
      return { spokenSentences: 2, sentPackets: 4 };
    },
  });
  assert.equal(res.streamed, false);
  assert.deepEqual(streamedSynthCalls, []);
  assert.deepEqual(fallbackTexts, [finalReply]);

  // Pure chat turn receiving only passive thinking hint still streams immediately with zero delay
  const chatSynth = [];
  const chatSpeaker = createStreamingSpeaker({
    device,
    speechProvider: { configured: true, async synthesize(text) { chatSynth.push(text); return { audio: Buffer.from('a') }; } },
    audioCodec: { async encodeToOpusPackets() { return [Buffer.from([0xf8, 0x01])]; } },
    downlinkPacing: false,
  });
  chatSpeaker.notifyTool({ label: '正在深度思考…', totalCount: 0, activeCount: 0 });
  chatSpeaker.pushDelta({ delta: '今天北京天气晴朗，适合出门散步。', textEpoch: 0, textEnd: 16 });
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(chatSynth, ['今天北京天气晴朗，适合出门散步。']);
  const chatRes = await chatSpeaker.finish('今天北京天气晴朗，适合出门散步。');
  assert.equal(chatRes.streamed, true);
});

test('textEpoch reset discards un-enqueued prior text instead of flushing it, and pre-tool TTS stops cleanly before final reply', async () => {
  // Case A: missed turn.tool, only textEpoch increment arrives -> must discard prior partial text (NOT flush!)
  const synthA = [];
  const fallbackA = [];
  const devA = { id: 'dev-epoch', conn: { readyState: 'open', sendJson() {}, sendBinary() {} } };
  const speakerA = createStreamingSpeaker({
    device: devA,
    speechProvider: { configured: true, async synthesize(t) { synthA.push(t); return { audio: Buffer.from('a') }; } },
    audioCodec: { async encodeToOpusPackets() { return [Buffer.from([0xf8, 0x01])]; } },
    downlinkPacing: false,
  });
  speakerA.pushDelta({ delta: '我先查一下', textEpoch: 0, textEnd: 5 });
  speakerA.pushDelta({ delta: '', textEpoch: 1, textEnd: 0, archivedText: '我先查一下' });
  speakerA.pushDelta({ delta: '中间分析一句。', textEpoch: 1, textEnd: 7 });
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(synthA, []);
  await speakerA.finish('最终结论已确认。', { fallbackSpeak: async (t) => { fallbackA.push(t); } });
  assert.deepEqual(fallbackA, ['最终结论已确认。']);

  // Case B: pre-tool sentence already started TTS before 1st tool call -> stops TTS, restores thinking, then speaks final reply
  const sentB = [];
  const feedbackB = [];
  const fallbackB = [];
  const devB = { id: 'dev-pretool', conn: { readyState: 'open', sendJson: (m) => sentB.push(m), sendBinary() {} } };
  const speakerB = createStreamingSpeaker({
    device: devB,
    speechProvider: { configured: true, async synthesize() { return { audio: Buffer.from('a') }; } },
    audioCodec: { async encodeToOpusPackets() { return [Buffer.from([0xf8, 0x01])]; } },
    downlinkPacing: false,
    hardwareCtrl: { setFeedbackState: (_d, s) => feedbackB.push(s) },
  });
  speakerB.pushDelta({ delta: '好的我先查一下。', textEpoch: 0, textEnd: 8 });
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(sentB.some((m) => m.type === 'tts' && m.state === 'start'));

  speakerB.notifyTool({ label: '正在调用 powershell…', totalCount: 1, activeCount: 1, phase: 'start', name: 'powershell' });
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(sentB.some((m) => m.type === 'tts' && m.state === 'stop'));
  assert.equal(feedbackB.at(-1), 'thinking');

  speakerB.pushDelta({ delta: '不应该播报的中间步骤。', textEpoch: 1, textEnd: 11 });
  const resB = await speakerB.finish('查完了，一切正常。', {
    fallbackSpeak: async (t) => { fallbackB.push(t); return { spokenSentences: 1, sentPackets: 1 }; },
  });
  assert.equal(resB.streamed, false);
  assert.deepEqual(fallbackB, ['查完了，一切正常。']);
});

test('hubClient.subscribeTurnDeltas forwards turn.tool and archivedText filtered by turnId, integrated with runStreamingTurnReply', async () => {
  const listeners = new Map();
  class MockWebSocket {
    constructor() {
      this.readyState = 1;
      queueMicrotask(() => { for (const fn of listeners.get('open') || []) fn(); });
    }
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    }
    send() {}
    close() { this.readyState = 3; }
  }

  const emit = (data) => { for (const fn of listeners.get('message') || []) fn({ data: JSON.stringify({ type: 'message', data }) }); };

  // 1. Direct subscribeTurnDeltas contract: turnId filtering, normalized onTool payload, archivedText forwarding, and onTool-only subscription
  const directClient = createHubClient({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-tok',
    WebSocketImpl: MockWebSocket,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ mode: 'webpubsub', url: 'wss://wps.example.test/hub' }) }),
  });
  const gotDeltas = [];
  const gotTools = [];
  const subBoth = await directClient.subscribeTurnDeltas('s_sub', 't_target', {
    onDelta: (ev) => gotDeltas.push(ev),
    onTool: (ev) => gotTools.push(ev),
  });
  await new Promise((r) => setTimeout(r, 15));
  emit({ type: 'turn.tool', sessionId: 's_sub', turnId: 't_other', payload: { label: '正在调用 grep…', totalCount: 1, activeCount: 1, step: { phase: 'start', name: 'grep' } } });
  emit({ type: 'turn.tool', sessionId: 's_sub', turnId: 't_target', payload: { label: '正在调用 powershell…', totalCount: 2, activeCount: 1, step: { phase: 'start', name: 'powershell' } } });
  emit({ type: 'turn.delta', sessionId: 's_sub', turnId: 't_target', payload: { delta: '', textEpoch: 1, textEnd: 0, archivedText: '中间说明' } });
  emit({ type: 'turn.delta', sessionId: 's_sub', turnId: 't_target', payload: { delta: '最终一句。', textEpoch: 1, textEnd: 5 } });
  assert.deepEqual(gotTools, [{ label: '正在调用 powershell…', totalCount: 2, activeCount: 1, phase: 'start', name: 'powershell' }]);
  emit({ type: 'turn.tool', sessionId: 's_sub', turnId: 't_target', payload: {
    totalCount: 2, step: { status: 'success', ordinal: 2, revision: 3, label: 'list_devices', durationMs: 47, args: 'private' },
  } });
  assert.deepEqual(gotTools.at(-1), { label: '', totalCount: 2, activeCount: 0, phase: 'finish', name: 'list_devices',
    ordinal: 2, revision: 3, status: 'success', durationMs: 47 });
  assert.deepEqual(gotDeltas, [
    { delta: '', textEpoch: 1, textEnd: 0, archivedText: '中间说明' },
    { delta: '最终一句。', textEpoch: 1, textEnd: 5 },
  ]);
  subBoth.close();

  listeners.clear();
  const toolOnlyEvents = [];
  const subToolOnly = await directClient.subscribeTurnDeltas('s_sub', 't_only', {
    onTool: (ev) => toolOnlyEvents.push(ev),
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(subToolOnly.isConnected(), true);
  emit({ type: 'turn.tool', sessionId: 's_sub', turnId: 't_only', payload: { label: '正在调用 view…', totalCount: 1, activeCount: 0, phase: 'finish', name: 'view' } });
  assert.deepEqual(toolOnlyEvents, [{ label: '正在调用 view…', totalCount: 1, activeCount: 0, phase: 'finish', name: 'view' }]);
  subToolOnly.close();

  // 2. runStreamingTurnReply: foreign turnId turn.tool must NOT suppress streaming on active turn
  listeners.clear();
  let doneForeign = false;
  const foreignClient = createHubClient({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-tok',
    WebSocketImpl: MockWebSocket,
    fetchImpl: async (url) => {
      if (url.endsWith('/api/pubsub/negotiate')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ mode: 'webpubsub', url: 'wss://wps.example.test/hub' }) };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          messages: doneForeign ? [{ role: 'assistant', turnId: 't_chat', status: 'completed', content: '今天天气很好。' }] : [],
        }),
      };
    },
  });
  const foreignStreamed = [];
  const foreignFallback = [];
  const devForeign = { id: 'dev-foreign', conn: { readyState: 'open', sendJson() {}, sendBinary() {} } };
  const foreignPromise = runStreamingTurnReply({
    hubClient: foreignClient,
    sessionId: 's_chat',
    turnId: 't_chat',
    device: devForeign,
    stage: { updateSubtitle() {} },
    sessionRouter: { getActiveSession: () => null },
    speakToDevice: async (_dev, text) => { foreignFallback.push(text); },
    speechProvider: { configured: true, async synthesize(t) { foreignStreamed.push(t); return { audio: Buffer.from('a') }; } },
    audioCodec: { async encodeToOpusPackets() { return [Buffer.from([0xf8, 0x01])]; } },
    downlinkPacing: false,
  });
  await new Promise((r) => setTimeout(r, 30));
  emit({ type: 'turn.tool', sessionId: 's_chat', turnId: 't_other', payload: { label: '正在调用 powershell…', totalCount: 5, activeCount: 1, step: { phase: 'start', name: 'powershell' } } });
  emit({ type: 'turn.delta', sessionId: 's_chat', turnId: 't_chat', payload: { delta: '今天天气很好。', textEpoch: 0, textEnd: 7 } });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(foreignStreamed, ['今天天气很好。']);
  doneForeign = true;
  emit({ type: 'turn.done', sessionId: 's_chat', turnId: 't_chat', payload: {} });
  const foreignOut = await foreignPromise;
  assert.equal(foreignOut.completed, true);
  assert.deepEqual(foreignFallback, []);

  // 3. runStreamingTurnReply: matching turn.tool suppresses splittable epoch-0 delta WITHOUT any textEpoch bump
  listeners.clear();
  let doneTool = false;
  const toolClient = createHubClient({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-tok',
    WebSocketImpl: MockWebSocket,
    fetchImpl: async (url) => {
      if (url.endsWith('/api/pubsub/negotiate')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ mode: 'webpubsub', url: 'wss://wps.example.test/hub' }) };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          messages: doneTool ? [{ role: 'assistant', turnId: 't_tool', status: 'completed', content: '最终结论只有这一句。' }] : [],
        }),
      };
    },
  });
  const toolStreamed = [];
  const toolFallback = [];
  const devTool = { id: 'dev-int', conn: { readyState: 'open', sendJson() {}, sendBinary() {} } };
  const toolPromise = runStreamingTurnReply({
    hubClient: toolClient,
    sessionId: 's_tool',
    turnId: 't_tool',
    device: devTool,
    stage: { updateSubtitle() {} },
    sessionRouter: { getActiveSession: () => null },
    speakToDevice: async (_dev, text) => { toolFallback.push(text); },
    speechProvider: { configured: true, async synthesize(t) { toolStreamed.push(t); return { audio: Buffer.from('a') }; } },
    audioCodec: { async encodeToOpusPackets() { return [Buffer.from([0xf8, 0x01])]; } },
    downlinkPacing: false,
  });
  await new Promise((r) => setTimeout(r, 30));
  emit({ type: 'turn.tool', sessionId: 's_tool', turnId: 't_tool', payload: { label: '正在调用 powershell…', totalCount: 1, activeCount: 1, step: { phase: 'start', name: 'powershell' } } });
  // Splittable Chinese sentence at textEpoch: 0 (no epoch bump!) would immediately stream if onTool wiring were absent
  emit({ type: 'turn.delta', sessionId: 's_tool', turnId: 't_tool', payload: { delta: '中间过程绝对不该被播报出来。', textEpoch: 0, textEnd: 14 } });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(toolStreamed, []);

  doneTool = true;
  emit({ type: 'turn.done', sessionId: 's_tool', turnId: 't_tool', payload: {} });
  const toolOut = await toolPromise;
  assert.equal(toolOut.completed, true);
  assert.deepEqual(toolStreamed, []);
  assert.deepEqual(toolFallback, ['最终结论只有这一句。']);
});

test('shared audioEpoch guard prevents stale streamingSpeaker and speakToDevice from emitting late tts:stop over a newer stream', async () => {
  const { speakToDevice } = await import('../src/deviceSpeaker.mjs');
  const sentJson = [];
  const device = {
    id: 'dev-epoch-guard',
    audioEpoch: 0,
    activeStreamSpeaker: null,
    conn: { readyState: 'open', sendJson: (m) => sentJson.push(m), sendBinary() {} },
  };

  let releaseOldSynth = null;
  const oldSpeaker = createStreamingSpeaker({
    device,
    speechProvider: {
      configured: true,
      async synthesize(text) {
        if (text.includes('第二句')) {
          await new Promise((r) => { releaseOldSynth = r; });
        }
        return { audio: Buffer.from('a') };
      },
    },
    audioCodec: { async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; } },
    downlinkPacing: false,
  });

  // Start old speaker and let sentence 1 claim epoch 1 and send tts:start
  oldSpeaker.pushDelta({ delta: '第一句。第二句很长需要等待。', textEpoch: 0, textEnd: 14 });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(device.audioEpoch, 1);
  assert.equal(device.activeStreamSpeaker, oldSpeaker);
  assert.equal(sentJson.filter((m) => m.type === 'tts' && m.state === 'start').length, 1);

  // Simulate abortDeviceTurn bumping audioEpoch and sending synchronous tts:stop before a new speaker starts
  device.audioEpoch += 1;
  sentJson.push({ type: 'tts', state: 'stop', _syntheticAbort: true });

  // New speaker starts and claims epoch 3
  const newSpeaker = createStreamingSpeaker({
    device,
    speechProvider: { configured: true, async synthesize() { return { audio: Buffer.from('b') }; } },
    audioCodec: { async encodeAudioToOpus() { return [Buffer.from([0x18, 0x02])]; } },
    downlinkPacing: false,
  });
  newSpeaker.pushDelta({ delta: '这是全新的回复。', textEpoch: 0, textEnd: 8 });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(device.audioEpoch, 3);
  assert.equal(device.activeStreamSpeaker, newSpeaker);

  // Now old speaker finally unblocks and aborts: it MUST NOT emit a late tts:stop that would clip newSpeaker
  const stopsBeforeOldAbort = sentJson.filter((m) => m.type === 'tts' && m.state === 'stop').length;
  releaseOldSynth?.();
  await oldSpeaker.abort();
  const stopsAfterOldAbort = sentJson.filter((m) => m.type === 'tts' && m.state === 'stop').length;
  assert.equal(stopsAfterOldAbort, stopsBeforeOldAbort, 'stale streamingSpeaker must not emit a late tts:stop');

  await newSpeaker.finish('这是全新的回复。');
  assert.equal(sentJson.filter((m) => m.type === 'tts' && m.state === 'stop').length, stopsBeforeOldAbort + 1);

  // Verify speakToDevice also suppresses late tts:stop when preempted by a newer audioEpoch
  let releaseDirectSynth = null;
  const directSentCountBefore = sentJson.filter((m) => m.type === 'tts' && m.state === 'stop').length;
  const directPromise = speakToDevice(device, '直接播报内容。', {
    speechProvider: {
      configured: true,
      async synthesize() {
        await new Promise((r) => { releaseDirectSynth = r; });
        return { audio: Buffer.from('c') };
      },
    },
    audioCodec: { async encodeAudioToOpus() { return [Buffer.from([0x18, 0x03])]; } },
    downlinkPacing: false,
    ttsStartSubtitleDelayMs: 0,
  });
  await new Promise((r) => setTimeout(r, 15));
  device.audioEpoch += 1;
  releaseDirectSynth?.();
  await directPromise;
  assert.equal(
    sentJson.filter((m) => m.type === 'tts' && m.state === 'stop').length,
    directSentCountBefore,
    'preempted speakToDevice must not emit a late tts:stop',
  );

  // Verify paced mid-stream preemption stops Opus packet emission immediately on hasPreAudio without signal
  const pacedBin = [];
  const pacedJson = [];
  const pacedDev = {
    id: 'dev-paced-epoch',
    audioFormat: 'opus',
    audioFrameDurationMs: 20,
    audioEpoch: 0,
    protocolVersion: 1,
    usesStackChanFrames: false,
    conn: {
      readyState: 'open',
      sendJson: (m) => pacedJson.push(m),
      sendBinary: (b) => {
        pacedBin.push(b);
        if (pacedBin.length === 2) pacedDev.audioEpoch += 1;
      },
    },
  };
  const tenPackets = Array.from({ length: 10 }, (_, i) => Buffer.from([0x08, i]));
  const pacedRes = await speakToDevice(pacedDev, '第一段。第二段。第三段。', {
    audio: Buffer.from('ID3\x03mp3-preaudio'),
    audioCodec: { async encodeAudioToOpus() { return tenPackets; } },
    downlinkPacing: true,
    downlinkPrebufferFrames: 1,
    ttsStartSubtitleDelayMs: 0,
  });
  assert.equal(pacedRes.sentPackets, 2, 'sendDownlinkAudio must stop sending packets as soon as device.audioEpoch advances');
  assert.equal(pacedBin.length, 2);
  assert.equal(
    pacedJson.filter((m) => m.type === 'tts' && m.state === 'stop').length,
    0,
    'preempted hasPreAudio speakToDevice must not emit a late tts:stop',
  );
});

test('hubClient persistentPubSub reuses single WebSocket across turns, rotates near expiry, handles member scope, and cleans up on close (Issue #1162)', async () => {
  const wsInstances = [];
  class MockWebSocket {
    constructor(url, protocol) {
      this.url = url;
      this.protocol = protocol;
      this.readyState = 1;
      this.sent = [];
      this.closed = false;
      this._listeners = new Map();
      wsInstances.push(this);
      queueMicrotask(() => {
        if (!this.closed) this.emit('open', {});
      });
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    emit(type, payload) {
      for (const fn of this._listeners.get(type) || []) fn(payload);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      this.emit('close', {});
    }
  }

  let nowMs = Date.parse('2026-12-29T02:00:00.000Z');
  let negotiateCalls = 0;
  const hostClient = createHubClient({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-tok',
    persistentPubSub: true,
    nowImpl: () => nowMs,
    WebSocketImpl: MockWebSocket,
    fetchImpl: async (url) => {
      assert.equal(url, 'https://hub.example.test/api/pubsub/negotiate');
      negotiateCalls += 1;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          mode: 'webpubsub',
          protocol: 'json.webpubsub.azure.v1',
          url: `wss://wps.example.test/hub?n=${negotiateCalls}`,
          expiresAt: new Date(nowMs + 60 * 60 * 1000).toISOString(),
        }),
      };
    },
  });

  // 1. Prewarm + Turn 1 + Turn 2 on same session reuse 1 negotiate and 1 WS
  const warmed = await hostClient.prewarmPubSub('s_1');
  assert.equal(warmed, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(negotiateCalls, 1);
  assert.equal(wsInstances.length, 1);
  assert.deepEqual(wsInstances[0].sent, [{ type: 'joinGroup', group: 'session:s_1', ackId: 1 }]);

  const deltas1 = [];
  const sub1 = await hostClient.subscribeTurnDeltas('s_1', 't_1', { onDelta: (d) => deltas1.push(d.delta) });
  assert.equal(sub1.isConnected(), true);
  wsInstances[0].emit('message', {
    data: JSON.stringify({
      type: 'message',
      data: { type: 'turn.delta', sessionId: 's_1', turnId: 't_1', payload: { delta: '第一轮。' } },
    }),
  });
  assert.deepEqual(deltas1, ['第一轮。']);
  sub1.close();
  assert.equal(sub1.isConnected(), false);
  assert.equal(wsInstances[0].closed, false, 'sub.close() must keep persistent WS warm for next turn');

  const deltas2 = [];
  const sub2 = await hostClient.subscribeTurnDeltas('s_1', 't_2', { onDelta: (d) => deltas2.push(d.delta) });
  assert.equal(negotiateCalls, 1);
  assert.equal(wsInstances.length, 1);
  assert.equal(wsInstances[0].sent.length, 1, 'already joined session:s_1 must not re-send joinGroup');
  wsInstances[0].emit('message', {
    data: JSON.stringify({
      type: 'message',
      data: { type: 'turn.delta', sessionId: 's_1', turnId: 't_2', payload: { delta: '第二轮。' } },
    }),
  });
  assert.deepEqual(deltas2, ['第二轮。']);
  sub2.close();

  // 2. Switching to s_2 under hostToken wildcard sends joinGroup on SAME open WS (0 extra negotiate)
  const deltasS2 = [];
  const subS2 = await hostClient.subscribeTurnDeltas('s_2', 't_3', { onDelta: (d) => deltasS2.push(d.delta) });
  assert.equal(negotiateCalls, 1);
  assert.equal(wsInstances.length, 1);
  assert.deepEqual(wsInstances[0].sent[1], { type: 'joinGroup', group: 'session:s_2', ackId: 2 });
  wsInstances[0].emit('message', {
    data: JSON.stringify({
      type: 'message',
      data: { type: 'turn.delta', sessionId: 's_2', turnId: 't_3', payload: { delta: '新会话。' } },
    }),
  });
  assert.deepEqual(deltasS2, ['新会话。']);

  // 3. Fatal ack error (Forbidden) disconnects active subscriber and triggers wake
  let disconnectWakes = 0;
  subS2.onWake((reason) => { if (reason === 'disconnected') disconnectWakes += 1; });
  wsInstances[0].emit('message', { data: JSON.stringify({ type: 'ack', ackId: 2, success: false, error: { name: 'Forbidden' } }) });
  assert.equal(subS2.isConnected(), false);
  assert.equal(wsInstances[0].closed, true);
  assert.equal(disconnectWakes, 1);

  // 4. Next turn reconnects cleanly; advancing clock past refresh margin rotates when idle
  const subAfterDrop = await hostClient.subscribeTurnDeltas('s_2', 't_4', { onDelta: () => {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(negotiateCalls, 2);
  assert.equal(wsInstances.length, 2);
  assert.equal(subAfterDrop.isConnected(), true);
  subAfterDrop.close();

  nowMs += 56 * 60 * 1000;
  const subRefreshed = await hostClient.subscribeTurnDeltas('s_2', 't_5', { onDelta: () => {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(negotiateCalls, 3, 'token nearing expiry must proactively refresh when idle');
  assert.equal(wsInstances[1].closed, true);
  assert.equal(wsInstances.length, 3);
  subRefreshed.close();
  hostClient.close();
  assert.equal(wsInstances[2].closed, true, 'hubClient.close() must tear down persistent WS');

  // 5. Member-auth client (no hostToken wildcard) uses one-shot WS when switching session with an active sub
  const memberWsStart = wsInstances.length;
  let memberNegotiates = 0;
  const memberClient = createHubClient({
    hubUrl: 'https://hub.example.test',
    cookie: 'wah_session=abc',
    persistentPubSub: true,
    nowImpl: () => nowMs,
    WebSocketImpl: MockWebSocket,
    fetchImpl: async () => {
      memberNegotiates += 1;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          mode: 'webpubsub',
          url: `wss://wps.example.test/member?n=${memberNegotiates}`,
          expiresAt: new Date(nowMs + 60 * 60 * 1000).toISOString(),
        }),
      };
    },
  });
  const mSub1 = await memberClient.subscribeTurnDeltas('s_m1', 't_m1', { onDelta: () => {} });
  await new Promise((r) => setTimeout(r, 10));
  const mSub2 = await memberClient.subscribeTurnDeltas('s_m2', 't_m2', { onDelta: () => {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(memberNegotiates, 2);
  assert.equal(mSub1.isConnected(), true, 'opening a second session on member auth must not break active mSub1');
  assert.equal(mSub2.isConnected(), true);
  mSub2.close();
  assert.equal(wsInstances[memberWsStart + 1].closed, true, 'one-shot fallback closes on sub.close()');
  mSub1.close();
  memberClient.close();
  assert.equal(wsInstances[memberWsStart].closed, true);

  // 6. Aborting Turn 1's signal mid-negotiate must NOT start a concurrent negotiate or leak an open WS
  const abortWsStart = wsInstances.length;
  let abortNegotiates = 0;
  let releaseNegotiate = null;
  const abortClient = createHubClient({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-tok',
    persistentPubSub: true,
    nowImpl: () => nowMs,
    WebSocketImpl: MockWebSocket,
    fetchImpl: async () => {
      abortNegotiates += 1;
      await new Promise((r) => { releaseNegotiate = r; });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          mode: 'webpubsub',
          hostGroup: 'host:h1',
          url: `wss://wps.example.test/abort?n=${abortNegotiates}`,
          expiresAt: new Date(nowMs + 60 * 60 * 1000).toISOString(),
        }),
      };
    },
  });
  const ac1 = new AbortController();
  const subAbortedPromise = abortClient.subscribeTurnDeltas('s_ab', 't_ab1', { onDelta: () => {}, signal: ac1.signal });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(abortNegotiates, 1);
  ac1.abort();
  const subAborted = await subAbortedPromise;
  assert.equal(subAborted.isConnected(), false);

  // Turn 2 starts while Turn 1's negotiate is STILL in-flight -> joins the same single in-flight connect
  const subSecondPromise = abortClient.subscribeTurnDeltas('s_ab', 't_ab2', { onDelta: () => {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(abortNegotiates, 1, 'Turn 2 must await Turn 1 in-flight negotiate instead of starting a duplicate');
  releaseNegotiate();
  const subSecond = await subSecondPromise;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(abortNegotiates, 1);
  assert.equal(wsInstances.length - abortWsStart, 1, 'only 1 WebSocket may be created');
  assert.equal(subSecond.isConnected(), true);
  subSecond.close();
  abortClient.close();
  assert.deepEqual(wsInstances.slice(abortWsStart).map((w) => w.closed), [true], 'hubClient.close() must leave zero leaked open WebSockets');
});


