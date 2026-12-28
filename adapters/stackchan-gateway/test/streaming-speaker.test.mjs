import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVoiceTurnPrompt,
  splitCompletedStreamingSentences,
  createStreamingSpeaker,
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
  assert.deepEqual(sleeps, [60, 60, 360], 'single drain runs once at end of full reply');
  assert.equal(sent.length, 8);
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
