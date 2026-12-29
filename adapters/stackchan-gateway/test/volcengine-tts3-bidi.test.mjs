import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isVolcengineTts3Voice,
  openVolcengineTts3BidirectionalSession,
  parseTrustedVolcengineTts3WsBase,
} from '../src/volcengineTts3Ws.mjs';
import { createDirectSpeechClient } from '../src/directSpeech.mjs';
import { createHubSpeechProvider } from '../src/speech.mjs';
import { createStreamingSpeaker } from '../src/streamingSpeaker.mjs';
import { pickNextVoice } from '../src/voiceCommands.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

class MockWebSocket extends EventTarget {
  static instances = [];
  constructor(url, opts = {}) {
    super();
    this.url = url;
    this.opts = opts;
    this.readyState = 0; // CONNECTING
    this.sent = [];
    this.closeArgs = null;
    MockWebSocket.instances.push(this);
  }
  send(data) {
    this.sent.push(JSON.parse(String(data)));
  }
  close(code = 1000, reason = '') {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closeArgs = { code, reason };
    const ev = new Event('close');
    ev.code = code;
    ev.reason = reason;
    this.dispatchEvent(ev);
  }
  emitOpen() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  emitJson(obj) {
    const ev = new Event('message');
    ev.data = JSON.stringify(obj);
    this.dispatchEvent(ev);
  }
  emitError(message) {
    const ev = new Event('error');
    ev.message = message;
    this.dispatchEvent(ev);
  }
}

function makeOpenDevice(overrides = {}) {
  const jsonFrames = [];
  const binaryFrames = [];
  return {
    id: 'stackchan-tts3-test',
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    protocolVersion: 2,
    usesStackChanFrames: true,
    mcpSupported: true,
    audioEpoch: 0,
    downlinkPackets: 0,
    conn: {
      readyState: 'open',
      sendJson: (msg) => jsonFrames.push(msg),
      sendBinary: (buf) => binaryFrames.push(Buffer.from(buf)),
    },
    jsonFrames,
    binaryFrames,
    ...overrides,
  };
}

function makeMockEncoder({ failOnStart = null, onCreated, onWrite, onAbort } = {}) {
  onCreated?.();
  const queue = [];
  let closed = Boolean(failOnStart);
  let aborted = false;
  let waiter = null;
  const wake = () => { if (waiter) { const fn = waiter; waiter = null; fn(); } };
  return {
    async writePcm(chunk) {
      if (aborted || closed) return;
      onWrite?.(chunk);
      queue.push(Buffer.concat([Buffer.from([0x78]), Buffer.from(chunk).subarray(0, 10)]));
      wake();
    },
    endInput() { closed = true; wake(); },
    abort() { aborted = true; closed = true; onAbort?.(); wake(); },
    async *[Symbol.asyncIterator]() {
      while (true) {
        while (queue.length > 0) {
          if (aborted) return;
          yield queue.shift();
        }
        if (closed) {
          if (failOnStart && !aborted) throw failOnStart;
          return;
        }
        await new Promise((r) => { waiter = r; });
      }
    },
  };
}

test('isVolcengineTts3Voice and parseTrustedVolcengineTts3WsBase enforce 3.0 routing and SSRF allowlist', () => {
  assert.equal(isVolcengineTts3Voice('multi_female_tuanzi_v3_uranus_bigtts'), true);
  assert.equal(isVolcengineTts3Voice('multi_male_taocheng_v3_uranus_bigtts'), true);
  assert.equal(isVolcengineTts3Voice('zh_female_vv_uranus_bigtts'), false); // 2.0 voice
  assert.equal(isVolcengineTts3Voice('zh_female_cancan_mars_bigtts'), false); // 1.0 voice

  assert.equal(
    parseTrustedVolcengineTts3WsBase('wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/'),
    'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech',
  );
  assert.equal(parseTrustedVolcengineTts3WsBase('wss://evil.example.com/api/v3/text-to-speech'), '');
  assert.equal(parseTrustedVolcengineTts3WsBase('ws://voice.cn-beijing.volces.com/api/v3/text-to-speech'), '');
});

test('openVolcengineTts3BidirectionalSession queues pre-ready text, streams PCM chunks, and handles final CLOSED', async () => {
  MockWebSocket.instances = [];
  const session = openVolcengineTts3BidirectionalSession({
    apiKey: 'secret-key',
    voice: 'multi_female_tuanzi_v3_uranus_bigtts',
    sampleRate: 16000,
    speed: 1.15,
    wsImpl: MockWebSocket,
  });

  const ws = MockWebSocket.instances[0];
  assert.equal(
    ws.url,
    'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming-input',
  );
  assert.equal(ws.opts.headers['X-Api-Key'], 'secret-key');
  assert.ok(ws.opts.headers['X-Request-Id']);

  // Enqueue text + close BEFORE ready arrives (pre-warm race!)
  assert.equal(session.sendText('第一句，'), true);
  assert.equal(session.sendText('第二句。'), true);
  assert.equal(session.finishInput(), true);
  assert.equal(ws.sent.length, 0);

  ws.emitOpen();
  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0].event, 'init');
  assert.equal(ws.sent[0].model_id, 'doubao-seed-tts-3.0');
  assert.deepEqual(ws.sent[0].output_format, { format: 'pcm', sample_rate: 16000 });
  assert.equal(ws.sent[0].voice_settings.speed, 1.15);
  assert.equal(ws.sent[0].enable_inline_tag, false);

  ws.emitJson({ event: 'ready', session_id: session.sessionId });
  await session.readyPromise;

  // All 3 queued outbound frames flushed in exact FIFO order right after ready!
  assert.deepEqual(ws.sent.slice(1), [
    { event: 'text', content: '第一句，' },
    { event: 'text', content: '第二句。' },
    { event: 'close' },
  ]);

  const pcm1 = Buffer.alloc(640, 0x11);
  const pcm2 = Buffer.alloc(640, 0x22);
  queueMicrotask(() => {
    ws.emitJson({ event: 'audio', audio: pcm1.toString('base64') });
    ws.emitJson({ event: 'audio', audio: pcm2.toString('base64') });
    ws.emitJson({ event: 'final', is_final: true, reason: 'TTS_STREAM_FINAL_REASON_CLOSED' });
  });

  const got = [];
  for await (const chunk of session) got.push(chunk);
  assert.equal(got.length, 2);
  assert.deepEqual(got[0], pcm1);
  assert.deepEqual(got[1], pcm2);
});

test('openVolcengineTts3BidirectionalSession surfaces auth errors, ETIMEDOUT, and sends interrupt on abort', async () => {
  // 1. Authorization error invokes onAuthError and rejects iteration
  MockWebSocket.instances = [];
  let authInvalidated = false;
  const sErr = openVolcengineTts3BidirectionalSession({
    apiKey: 'bad-key',
    voice: 'multi_female_tuanzi_v3_uranus_bigtts',
    wsImpl: MockWebSocket,
    onAuthError: () => { authInvalidated = true; },
  });
  const wsErr = MockWebSocket.instances[0];
  wsErr.emitOpen();
  wsErr.emitJson({
    event: 'error',
    error: { type: 'authorization_error', code: 'forbidden', message: 'invalid api key' },
  });
  await assert.rejects(async () => {
    for await (const _c of sErr) { /* drain */ }
  }, (err) => err.provider === 'volcengine' && err.code === 'forbidden' && err.upstreamStatus === 401);
  assert.equal(authInvalidated, true);

  // 2. Active inactivity timeout rejects with ETIMEDOUT (while pre-warm idle does NOT trip short inactivity timeout)
  MockWebSocket.instances = [];
  const sTimeout = openVolcengineTts3BidirectionalSession({
    apiKey: 'k',
    voice: 'multi_female_tuanzi_v3_uranus_bigtts',
    wsImpl: MockWebSocket,
    inactivityTimeoutMs: 45,
    prewarmIdleTimeoutMs: 5000,
  });
  const wsTo = MockWebSocket.instances[0];
  wsTo.emitOpen();
  wsTo.emitJson({ event: 'ready' });
  await sTimeout.readyPromise;
  // Idle 70ms (> inactivityTimeoutMs!) BEFORE sending text -> must STAY ALIVE!
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(sTimeout.isClosed(), false, 'Pre-warm idle must not trip active inactivityTimeoutMs');
  // Now send text and stall -> must reject with ETIMEDOUT!
  sTimeout.sendText('超时测试');
  await assert.rejects(async () => {
    for await (const _c of sTimeout) { /* drain */ }
  }, (err) => err.provider === 'volcengine' && err.code === 'ETIMEDOUT');

  // 3. External signal abort sends {"event":"interrupt"} and ends cleanly with zero hang
  MockWebSocket.instances = [];
  const ctrl = new AbortController();
  const sAbort = openVolcengineTts3BidirectionalSession({
    apiKey: 'k',
    voice: 'multi_female_tuanzi_v3_uranus_bigtts',
    signal: ctrl.signal,
    wsImpl: MockWebSocket,
  });
  const wsAb = MockWebSocket.instances[0];
  wsAb.emitOpen();
  wsAb.emitJson({ event: 'ready' });
  await sAbort.readyPromise;
  sAbort.sendText('打断测试');
  wsAb.emitJson({ event: 'audio', audio: Buffer.alloc(320, 0x33).toString('base64') });
  const received = [];
  for await (const chunk of sAbort) {
    received.push(chunk);
    ctrl.abort(new Error('barge-in'));
  }
  assert.equal(received.length, 1);
  assert.ok(wsAb.sent.some((m) => m.event === 'interrupt'));
});

test('directSpeech & speechProvider route all Volcengine voices to 3.0 HTTP/WS endpoints and map legacy 1.0/2.0 voices to default 3.0', async () => {
  MockWebSocket.instances = [];
  const requests = [];
  const fetchImpl = async (url, opts) => {
    requests.push({ url: String(url), body: opts?.body ? JSON.parse(opts.body) : null, headers: opts?.headers || {} });
    if (String(url).includes('/api/speech/token')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          provider: 'volcengine',
          token: 'volc-key',
          tts3WsEndpoint: 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech',
          tts3HttpEndpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech',
          defaultVoice: 'zh_female_cancan_mars_bigtts',
          expiresInSeconds: 600,
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => `{"event":"ready"}\n{"event":"audio","audio":"${Buffer.alloc(320, 0x07).toString('base64')}"}\n{"event":"final","reason":"TTS_STREAM_FINAL_REASON_CLOSED"}\n`,
    };
  };

  const provider = createHubSpeechProvider({
    hubUrl: 'https://hub.example',
    hostToken: 'ht',
    speechProvider: 'volcengine',
    ttsVoice: 'multi_female_tuanzi_v3_uranus_bigtts',
    directSpeech: true,
    fetchImpl,
    wsImpl: MockWebSocket,
  });

  // 1. Custom non-Beijing region endpoints from /api/speech/token are preserved end-to-end (no silent cn-beijing fallback)
  MockWebSocket.instances = [];
  const customRequests = [];
  const customProvider = createHubSpeechProvider({
    hubUrl: 'https://hub.example',
    hostToken: 'ht',
    speechProvider: 'volcengine',
    ttsVoice: 'multi_female_tuanzi_v3_uranus_bigtts',
    directSpeech: true,
    fetchImpl: async (url) => {
      customRequests.push(String(url));
      if (String(url).includes('/api/speech/token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            provider: 'volcengine',
            token: 'volc-key',
            tts3WsEndpoint: 'wss://voice.cn-shanghai.volces.com/api/v3/text-to-speech',
            tts3HttpEndpoint: 'https://voice.cn-shanghai.volces.com/api/v3/text-to-speech',
            expiresInSeconds: 600,
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => `{"event":"audio","audio":"${Buffer.alloc(320, 0x09).toString('base64')}"}\n`,
      };
    },
    wsImpl: MockWebSocket,
  });
  const tokOut = await customProvider.issueToken({ provider: 'volcengine' });
  assert.equal(tokOut.tts3WsEndpoint, 'wss://voice.cn-shanghai.volces.com/api/v3/text-to-speech');
  assert.equal(tokOut.tts3HttpEndpoint, 'https://voice.cn-shanghai.volces.com/api/v3/text-to-speech');
  const shBidi = await customProvider.openBidirectionalTtsStream({ voice: 'multi_female_tuanzi_v3_uranus_bigtts' });
  assert.equal(
    MockWebSocket.instances[0].url,
    'wss://voice.cn-shanghai.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming-input',
  );
  shBidi.abort();
  const shHttp = await customProvider.synthesizeStream('上海节点', { voice: 'multi_female_tuanzi_v3_uranus_bigtts' });
  for await (const _b of shHttp.chunks) { /* drain */ }
  assert.ok(customRequests.includes('https://voice.cn-shanghai.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming'));

  // 2. Bidirectional 3.0 WS opens for 3.0 voices AND auto-maps persisted legacy 1.0/2.0 voices to default 3.0 voice
  MockWebSocket.instances = [];
  const bidi = await provider.openBidirectionalTtsStream({ voice: 'multi_female_tuanzi_v3_uranus_bigtts' });
  assert.ok(bidi && bidi.bidirectional === true);
  assert.equal(
    MockWebSocket.instances[0].url,
    'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming-input',
  );
  bidi.abort();

  const legacyBidi1 = await provider.openBidirectionalTtsStream({ voice: 'zh_female_cancan_mars_bigtts' });
  assert.ok(legacyBidi1 && legacyBidi1.bidirectional === true);
  assert.equal(
    MockWebSocket.instances[1].url,
    'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming-input',
  );
  legacyBidi1.abort();

  const legacyBidi2 = await provider.openBidirectionalTtsStream({ voice: 'zh_female_vv_uranus_bigtts' });
  assert.ok(legacyBidi2 && legacyBidi2.bidirectional === true);
  assert.equal(
    MockWebSocket.instances[2].url,
    'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming-input',
  );
  legacyBidi2.abort();

  // Azure voice must still return null for Volcengine bidirectional stream
  assert.equal(await provider.openBidirectionalTtsStream({ voice: 'zh-CN-XiaoxiaoNeural', provider: 'auto' }), null);

  // 3. Single-shot synthesizeStream routes both 3.0 and legacy 1.0 voices to voice.cn-beijing.volces.com 3.0 HTTP streaming
  const s3 = await provider.synthesizeStream('你好三点零', { voice: 'multi_female_tuanzi_v3_uranus_bigtts' });
  const c3 = [];
  for await (const b of s3.chunks) c3.push(b);
  assert.equal(c3.length, 1);
  assert.equal(c3[0][0], 0x07);
  const req3 = requests.find((r) => r.url.includes('voice.cn-beijing.volces.com'));
  assert.ok(req3 && req3.url.endsWith('/multi_female_tuanzi_v3_uranus_bigtts/streaming'));
  assert.equal(req3.body.model_id, 'doubao-seed-tts-3.0');

  const s1 = await provider.synthesizeStream('你好一点零', { voice: 'zh_female_cancan_mars_bigtts' });
  const c1 = [];
  for await (const b of s1.chunks) c1.push(b);
  assert.equal(c1.length, 1);
  assert.equal(c1[0][0], 0x07);
  assert.equal(requests.some((r) => r.url.includes('openspeech.bytedance.com/api/v3/tts/unidirectional')), false);

  // 4. auto + empty voice with Hub defaultProvider=azure must NOT claim canOpenBidirectionalTtsStream even if volcengine.defaultVoice is 3.0
  const autoAzureProvider = createHubSpeechProvider({
    hubUrl: 'https://hub.example',
    hostToken: 'ht',
    speechProvider: 'auto',
    ttsVoice: '',
    directSpeech: true,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        defaultProvider: 'azure',
        providers: {
          azure: { configured: true, defaultVoice: 'zh-CN-XiaoxiaoNeural' },
          volcengine: { configured: true, defaultVoice: 'multi_female_tuanzi_v3_uranus_bigtts' },
        },
      }),
    }),
    wsImpl: MockWebSocket,
  });
  await autoAzureProvider.getCapabilities();
  assert.equal(autoAzureProvider.canOpenBidirectionalTtsStream(), false);
  assert.equal(await autoAzureProvider.openBidirectionalTtsStream(), null);
});

test('streamingSpeaker pre-warms 3.0 bidirectional WS on creation, lazily spawns encoder on text, and streams multi-sentence reply over 1 WS', async () => {
  MockWebSocket.instances = [];
  const device = makeOpenDevice();
  let openCalls = 0;
  let encoderCreations = 0;
  let synthFallbackCalls = 0;

  const speechProvider = {
    configured: true,
    provider: 'hub',
    getTtsProvider: () => 'volcengine',
    getVoice: () => 'multi_female_tuanzi_v3_uranus_bigtts',
    async openBidirectionalTtsStream({ signal }) {
      openCalls += 1;
      return openVolcengineTts3BidirectionalSession({
        apiKey: 'k',
        voice: 'multi_female_tuanzi_v3_uranus_bigtts',
        signal,
        wsImpl: MockWebSocket,
      });
    },
    async synthesize() {
      synthFallbackCalls += 1;
      return { audio: Buffer.from('FALLBACK'), contentType: 'audio/ogg' };
    },
  };
  const audioCodec = {
    createPcmStreamEncoder: () => makeMockEncoder({ onCreated: () => { encoderCreations += 1; } }),
    encodeAudioToOpus: async () => [Buffer.from([0x78, 0x99])],
  };

  const speaker = createStreamingSpeaker({
    device,
    speechProvider,
    audioCodec,
    downlinkPacing: false,
    logger: { info() {}, warn() {}, debug() {} },
  });

  // Pre-warm starts immediately BEFORE any pushDelta, while ffmpeg encoder is NOT spawned yet!
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(openCalls, 1, '3.0 WS must pre-warm while LLM thinks');
  assert.equal(encoderCreations, 0, 'ffmpeg must not spawn until first text arrives');
  const ws = MockWebSocket.instances[0];
  ws.emitOpen();
  ws.emitJson({ event: 'ready' });
  await new Promise((r) => setTimeout(r, 10));

  // Push sentence 1 -> encoder spawns lazily, text goes straight onto pre-warmed WS
  speaker.pushDelta({ delta: '第一句话直接走预热好的三点零双向流。' });
  const deadline1 = Date.now() + 2000;
  while ((ws.sent.filter((m) => m.event === 'text').length === 0 || encoderCreations === 0) && Date.now() < deadline1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(encoderCreations, 1);

  // Server emits first audio chunk BEFORE sentence 2 or finish() arrives!
  ws.emitJson({ event: 'audio', audio: Buffer.alloc(640, 0x11).toString('base64') });
  const deadlinePkt = Date.now() + 2000;
  while (device.binaryFrames.length === 0 && Date.now() < deadlinePkt) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(device.binaryFrames.length, 1);

  // Push sentence 2 onto the EXACT SAME WebSocket + encoder!
  speaker.pushDelta({ delta: '第二句话继续复用同一条双向连接无需重新建连。' });
  ws.emitJson({ event: 'audio', audio: Buffer.alloc(640, 0x22).toString('base64') });

  const finishPromise = speaker.finish('第一句话直接走预热好的三点零双向流。第二句话继续复用同一条双向连接无需重新建连。');
  const deadlineClose = Date.now() + 2000;
  while (!ws.sent.some((m) => m.event === 'close') && Date.now() < deadlineClose) {
    await new Promise((r) => setTimeout(r, 5));
  }
  ws.emitJson({ event: 'final', is_final: true, reason: 'TTS_STREAM_FINAL_REASON_CLOSED' });

  const res = await finishPromise;
  assert.equal(res.streamed, true);
  assert.equal(res.sentPackets, 2);
  assert.equal(res.spokenSentences, 2);
  assert.equal(typeof res.ttsFirstMs, 'number');
  assert.equal(openCalls, 1);
  assert.equal(encoderCreations, 1);
  assert.equal(synthFallbackCalls, 0);

  const ttsStates = device.jsonFrames.filter((m) => m.type === 'tts').map((m) => m.state);
  assert.deepEqual(ttsStates, ['start', 'sentence_start', 'sentence_end', 'sentence_start', 'sentence_end', 'stop']);
});

test('streamingSpeaker interrupts pre-warmed 3.0 WS on notifyTool and falls back in order on pre-packet ENOENT', async () => {
  // Case 1: notifyTool interrupts pre-warmed WS cleanly with zero encoder spawn
  MockWebSocket.instances = [];
  const devTool = makeOpenDevice();
  let encCount = 0;
  const spTool = {
    configured: true,
    getTtsProvider: () => 'volcengine',
    getVoice: () => 'multi_female_tuanzi_v3_uranus_bigtts',
    async openBidirectionalTtsStream({ signal }) {
      return openVolcengineTts3BidirectionalSession({ apiKey: 'k', voice: 'multi_female_tuanzi_v3_uranus_bigtts', signal, wsImpl: MockWebSocket });
    },
    async synthesize() { return { audio: Buffer.from('A'), contentType: 'audio/ogg' }; },
  };
  const speakerTool = createStreamingSpeaker({
    device: devTool,
    speechProvider: spTool,
    audioCodec: { createPcmStreamEncoder: () => makeMockEncoder({ onCreated: () => { encCount += 1; } }) },
    downlinkPacing: false,
    logger: { info() {}, warn() {}, debug() {} },
  });
  await new Promise((r) => setTimeout(r, 10));
  const wsTool = MockWebSocket.instances[0];
  wsTool.emitOpen();
  wsTool.emitJson({ event: 'ready' });
  speakerTool.notifyTool({ phase: 'start', name: 'device_get_diagnostics', activeCount: 1, totalCount: 1 });
  let fallbackText = '';
  const resTool = await speakerTool.finish('工具查询完成，全部正常。', {
    fallbackSpeak: async (txt) => { fallbackText = txt; return { spokenSentences: 1, sentPackets: 1 }; },
  });
  assert.equal(encCount, 0, 'Tool turn must never spawn unused ffmpeg');
  assert.ok(wsTool.sent.some((m) => m.event === 'interrupt'));
  assert.equal(fallbackText, '工具查询完成，全部正常。');
  assert.equal(resTool.streamed, false);

  // Case 2: ENOENT pre-packet falls back IMMEDIATELY before finish() and preserves exact sentence order
  MockWebSocket.instances = [];
  const devFb = makeOpenDevice();
  const enoent = Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' });
  const synthOrder = [];
  const spFb = {
    configured: true,
    getTtsProvider: () => 'volcengine',
    getVoice: () => 'multi_female_tuanzi_v3_uranus_bigtts',
    async openBidirectionalTtsStream({ signal }) {
      return openVolcengineTts3BidirectionalSession({ apiKey: 'k', voice: 'multi_female_tuanzi_v3_uranus_bigtts', signal, wsImpl: MockWebSocket });
    },
    async synthesize(text) {
      synthOrder.push(text);
      return { audio: Buffer.from('FB'), contentType: 'audio/ogg' };
    },
  };
  const speakerFb = createStreamingSpeaker({
    device: devFb,
    speechProvider: spFb,
    audioCodec: {
      createPcmStreamEncoder: () => makeMockEncoder({ failOnStart: enoent }),
      encodeAudioToOpus: async () => [Buffer.from([0x78, 0xaa])],
    },
    downlinkPacing: false,
    logger: { info() {}, warn() {}, debug() {} },
  });
  await new Promise((r) => setTimeout(r, 10));
  const wsFb = MockWebSocket.instances[0];
  wsFb.emitOpen();
  wsFb.emitJson({ event: 'ready' });
  speakerFb.pushDelta({ delta: '第一句顺序回退测试需要足够长。' });
  // Must trigger fallback synthesis of S1 IMMEDIATELY before finish() or S2 arrives!
  const deadlineFb = Date.now() + 500;
  while (synthOrder.length === 0 && Date.now() < deadlineFb) await new Promise((r) => setTimeout(r, 5));
  assert.equal(synthOrder.length, 1, 'Pre-audio ENOENT must start fallback synthesis of S1 before finish()');
  speakerFb.pushDelta({ delta: '第二句顺序回退测试紧随其后。' });
  const resFb = await speakerFb.finish('第一句顺序回退测试需要足够长。第二句顺序回退测试紧随其后。');
  assert.equal(resFb.sentPackets, 2);
  assert.equal(resFb.ttsErrors, 0);
  assert.equal(synthOrder.length, 2);
  assert.match(synthOrder[0], /第一句/);
  assert.match(synthOrder[1], /第二句/);
});

test('streamingSpeaker mid-turn bidi fallback prevents duplicate audio, preserves subtitle order, avoids spurious ttsErrors, and falls back immediately on pre-audio WS close or null open', async () => {
  // Case A: Pre-audio WS close (1000 idle timeout) falls back cleanly instead of producing silence
  MockWebSocket.instances = [];
  const devClose = makeOpenDevice();
  let beforeSpeechCount = 0;
  const closeSynths = [];
  const spClose = {
    configured: true,
    getTtsProvider: () => 'volcengine',
    getVoice: () => 'multi_female_tuanzi_v3_uranus_bigtts',
    async openBidirectionalTtsStream({ signal }) {
      return openVolcengineTts3BidirectionalSession({ apiKey: 'k', voice: 'multi_female_tuanzi_v3_uranus_bigtts', signal, wsImpl: MockWebSocket });
    },
    async synthesize(text) {
      closeSynths.push(text);
      return { audio: Buffer.from('OK'), contentType: 'audio/ogg' };
    },
  };
  const speakerClose = createStreamingSpeaker({
    device: devClose,
    speechProvider: spClose,
    audioCodec: { createPcmStreamEncoder: () => makeMockEncoder(), encodeAudioToOpus: async () => [Buffer.from([0x78, 0x01])] },
    downlinkPacing: false,
    onBeforeFirstSpeech: async () => { beforeSpeechCount += 1; },
    logger: { info() {}, warn() {}, debug() {} },
  });
  await new Promise((r) => setTimeout(r, 10));
  const wsClose = MockWebSocket.instances[0];
  wsClose.emitOpen();
  wsClose.emitJson({ event: 'ready' });
  speakerClose.pushDelta({ delta: '这是一句在预热连接断开后必须自动降级播报的句子。' });
  await new Promise((r) => setTimeout(r, 10));
  wsClose.close(1000, 'idle timeout');
  const resClose = await speakerClose.finish('这是一句在预热连接断开后必须自动降级播报的句子。');
  assert.equal(resClose.sentPackets, 1);
  assert.equal(resClose.ttsErrors, 0);
  assert.equal(closeSynths.length, 1);
  assert.equal(beforeSpeechCount, 1);

  // Case B: WS drops AFTER S1 started speaking -> S1 sentence_end closes BEFORE S2 sentence_start!
  MockWebSocket.instances = [];
  const devOrder = makeOpenDevice();
  const spOrder = {
    configured: true,
    getTtsProvider: () => 'volcengine',
    getVoice: () => 'multi_female_tuanzi_v3_uranus_bigtts',
    async openBidirectionalTtsStream({ signal }) {
      return openVolcengineTts3BidirectionalSession({ apiKey: 'k', voice: 'multi_female_tuanzi_v3_uranus_bigtts', signal, wsImpl: MockWebSocket });
    },
    async synthesize() { return { audio: Buffer.from('S2'), contentType: 'audio/ogg' }; },
  };
  const speakerOrder = createStreamingSpeaker({
    device: devOrder,
    speechProvider: spOrder,
    audioCodec: { createPcmStreamEncoder: () => makeMockEncoder(), encodeAudioToOpus: async () => [Buffer.from([0x78, 0x02])] },
    downlinkPacing: false,
    logger: { info() {}, warn() {}, debug() {} },
  });
  await new Promise((r) => setTimeout(r, 10));
  const wsOrder = MockWebSocket.instances[0];
  wsOrder.emitOpen();
  wsOrder.emitJson({ event: 'ready' });
  const s1 = '第一句话已经开始播放音频随后连接意外断开。';
  const s2 = '第二句话足够长会在断开后走回退队列并且字幕必须严格顺序闭合。';
  speakerOrder.pushDelta({ delta: s1 });
  await new Promise((r) => setTimeout(r, 15));
  wsOrder.emitJson({ event: 'audio', audio: Buffer.alloc(640, 0x11).toString('base64') });
  while (devOrder.binaryFrames.length === 0) await new Promise((r) => setTimeout(r, 5));
  wsOrder.emitError('network reset');
  await new Promise((r) => setTimeout(r, 10));
  speakerOrder.pushDelta({ delta: s2 });
  const resOrder = await speakerOrder.finish(s1 + s2);
  assert.equal(resOrder.ttsErrors, 0);
  const wire = devOrder.jsonFrames.filter((m) => m.type === 'tts').map((m) => `${m.state}${m.text ? `:${m.text.slice(0, 3)}` : ''}`);
  assert.deepEqual(wire, ['start', 'sentence_start:第一句', 'sentence_end:第一句', 'sentence_start:第二句', 'sentence_end:第二句', 'stop']);

  // Case C: Pre-audio WS_ERROR on S1 + S2 fallback causes ZERO duplicate packets and ZERO spurious ttsErrors/lastError
  MockWebSocket.instances = [];
  const devClean = makeOpenDevice();
  const diag = { lastError: '', lastTtsError: null };
  const spClean = {
    configured: true,
    getTtsProvider: () => 'volcengine',
    getVoice: () => 'multi_female_tuanzi_v3_uranus_bigtts',
    async openBidirectionalTtsStream({ signal }) {
      return openVolcengineTts3BidirectionalSession({ apiKey: 'k', voice: 'multi_female_tuanzi_v3_uranus_bigtts', signal, wsImpl: MockWebSocket });
    },
    async synthesize() { return { audio: Buffer.from('FB'), contentType: 'audio/ogg' }; },
  };
  const speakerClean = createStreamingSpeaker({
    device: devClean,
    speechProvider: spClean,
    audioCodec: { createPcmStreamEncoder: () => makeMockEncoder(), encodeAudioToOpus: async () => [Buffer.from([0x78, 0x03])] },
    downlinkPacing: false,
    lastDiagnostics: diag,
    logger: { info() {}, warn() {}, debug() {} },
  });
  await new Promise((r) => setTimeout(r, 10));
  const wsClean = MockWebSocket.instances[0];
  wsClean.emitOpen();
  wsClean.emitJson({ event: 'ready' });
  speakerClean.pushDelta({ delta: '第一句话发送后在首包之前遇到连接错误。' });
  await new Promise((r) => setTimeout(r, 10));
  wsClean.emitError('socket hang up');
  await new Promise((r) => setTimeout(r, 15));
  speakerClean.pushDelta({ delta: '第二句话正常到达并走回退队列不产生任何误报。' });
  const resClean = await speakerClean.finish('第一句话发送后在首包之前遇到连接错误。第二句话正常到达并走回退队列不产生任何误报。');
  assert.equal(resClean.sentPackets, 2);
  assert.equal(resClean.ttsErrors, 0);
  assert.equal(diag.lastTtsError, null);
  assert.equal(diag.lastError, '');

  // Case D: Empty voice + openBidirectionalTtsStream returning null triggers immediate synthesis of S1 BEFORE finish()
  const devImm = makeOpenDevice();
  let synthStartedBeforeFinish = false;
  const spImm = {
    configured: true,
    getTtsProvider: () => 'auto',
    getVoice: () => '',
    async openBidirectionalTtsStream() {
      await new Promise((r) => setTimeout(r, 20));
      return null;
    },
    async synthesize() {
      synthStartedBeforeFinish = true;
      return { audio: Buffer.from('IMM'), contentType: 'audio/ogg' };
    },
  };
  const speakerImm = createStreamingSpeaker({
    device: devImm,
    speechProvider: spImm,
    audioCodec: { createPcmStreamEncoder: () => makeMockEncoder(), encodeAudioToOpus: async () => [Buffer.from([0x78, 0x04])] },
    downlinkPacing: false,
    logger: { info() {}, warn() {}, debug() {} },
  });
  speakerImm.pushDelta({ delta: '空音色默认配置下首句必须立刻开始合成不能干等到结束。' });
  const deadlineImm = Date.now() + 500;
  while (!synthStartedBeforeFinish && Date.now() < deadlineImm) await new Promise((r) => setTimeout(r, 10));
  assert.equal(synthStartedBeforeFinish, true, 'S1 must start synthesizing before finish() when open returns null');
  const resImm = await speakerImm.finish('空音色默认配置下首句必须立刻开始合成不能干等到结束。');
  assert.equal(resImm.sentPackets, 1);
  assert.equal(resImm.ttsErrors, 0);
});

test('voiceCommands and build-release include Volcengine 3.0 voices and volcengineTts3Ws.mjs', () => {
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/volcengineTts3Ws.mjs'));
  const firstFemale = pickNextVoice('volcengine', '', 'female');
  assert.equal(firstFemale.voice, 'multi_female_tuanzi_v3_uranus_bigtts');
  const firstMale = pickNextVoice('volcengine', '', 'male');
  assert.equal(firstMale.voice, 'multi_male_taocheng_v3_uranus_bigtts');
});

test('streamingSpeaker + 3.0 bidi prepends 100ms lead-in silence on first PCM chunk only, emits tts:start first, and enforces settle gap before packet #1', async () => {
  MockWebSocket.instances = [];
  const events = [];
  const pcmWrites = [];
  const device = {
    id: 'stackchan-bidi-first-syllable',
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    protocolVersion: 1,
    usesStackChanFrames: false,
    mcpSupported: true,
    audioEpoch: 0,
    conn: {
      readyState: 'open',
      sendJson(msg) { events.push({ kind: 'json', at: Date.now(), msg }); },
      sendBinary(buf) { events.push({ kind: 'bin', at: Date.now(), len: buf.length }); },
    },
  };
  const hardwareCtrl = {
    setFeedbackState(_d, state) { events.push({ kind: 'feedback', at: Date.now(), state }); },
  };
  const speechProvider = {
    configured: true,
    provider: 'hub',
    getTtsProvider: () => 'volcengine',
    getVoice: () => 'multi_female_tuanzi_v3_uranus_bigtts',
    async openBidirectionalTtsStream({ signal }) {
      return openVolcengineTts3BidirectionalSession({
        apiKey: 'k',
        voice: 'multi_female_tuanzi_v3_uranus_bigtts',
        signal,
        wsImpl: MockWebSocket,
      });
    },
    async synthesize() {
      throw new Error('should not fall back to buffered synthesize');
    },
  };
  const audioCodec = {
    createPcmStreamEncoder() {
      const out = [];
      let ended = false;
      let wake = null;
      return {
        async writePcm(buf) {
          pcmWrites.push(Buffer.from(buf));
          out.push(Buffer.from([0x78, 0x05]));
          if (wake) { const r = wake; wake = null; r(); }
        },
        endInput() { ended = true; if (wake) { const r = wake; wake = null; r(); } },
        abort() { ended = true; if (wake) { const r = wake; wake = null; r(); } },
        async *[Symbol.asyncIterator]() {
          while (true) {
            if (out.length > 0) yield out.shift();
            else if (ended) return;
            else await new Promise((r) => { wake = r; });
          }
        },
      };
    },
  };

  const speaker = createStreamingSpeaker({
    device,
    speechProvider,
    audioCodec,
    downlinkPacing: true,
    ttsStartAudioDelayMs: 70,
    leadInSilenceMs: 100,
    hardwareCtrl,
    logger: { info() {}, warn() {}, debug() {} },
  });

  await new Promise((r) => setTimeout(r, 15));
  const ws = MockWebSocket.instances[0];
  ws.emitOpen();
  ws.emitJson({ event: 'ready' });
  await new Promise((r) => setTimeout(r, 10));

  speaker.pushDelta({ delta: '你好，双向流首字防吞字测试开始了。' });
  const deadlineText = Date.now() + 2000;
  while (ws.sent.filter((m) => m.event === 'text').length === 0 && Date.now() < deadlineText) {
    await new Promise((r) => setTimeout(r, 5));
  }

  ws.emitJson({ event: 'audio', audio: Buffer.alloc(640, 0x2a).toString('base64') });
  ws.emitJson({ event: 'audio', audio: Buffer.alloc(640, 0x3b).toString('base64') });

  const finishPromise = speaker.finish('你好，双向流首字防吞字测试开始了。');
  const deadlineClose = Date.now() + 2000;
  while (!ws.sent.some((m) => m.event === 'close') && Date.now() < deadlineClose) {
    await new Promise((r) => setTimeout(r, 5));
  }
  ws.emitJson({ event: 'final', is_final: true, reason: 'TTS_STREAM_FINAL_REASON_CLOSED' });

  const res = await finishPromise;
  assert.equal(res.streamed, true);
  assert.equal(res.sentPackets, 2);
  assert.equal(pcmWrites.length, 2);
  assert.equal(pcmWrites[0].length, 3200 + 640);
  assert.equal(pcmWrites[0].subarray(0, 3200).every((b) => b === 0), true);
  assert.equal(pcmWrites[0][3200], 0x2a);
  assert.equal(pcmWrites[1].length, 640);
  assert.equal(pcmWrites[1][0], 0x3b);

  const ttsStartIdx = events.findIndex((e) => e.kind === 'json' && e.msg.type === 'tts' && e.msg.state === 'start');
  const emotionIdx = events.findIndex((e) => e.kind === 'json' && e.msg.type === 'llm' && e.msg.emotion === 'happy');
  const feedbackIdx = events.findIndex((e) => e.kind === 'feedback' && e.state === 'speaking');
  const sentStartIdx = events.findIndex((e) => e.kind === 'json' && e.msg.type === 'tts' && e.msg.state === 'sentence_start');
  const firstBinIdx = events.findIndex((e) => e.kind === 'bin');
  assert.ok(ttsStartIdx >= 0 && ttsStartIdx < emotionIdx, 'bidi: tts:start must precede llm:emotion');
  assert.ok(emotionIdx < feedbackIdx, 'bidi: llm:emotion must precede setFeedbackState');
  assert.ok(feedbackIdx < sentStartIdx, 'bidi: setFeedbackState must precede sentence_start');
  assert.ok(sentStartIdx < firstBinIdx, 'bidi: sentence_start must precede Opus packet #1');
  const settleGapMs = events[firstBinIdx].at - events[ttsStartIdx].at;
  assert.ok(settleGapMs >= 55, `bidi: expected settle gap >= 55ms before packet #1 (configured 70ms), got ${settleGapMs}ms`);
});

test('streamingSpeaker + 3.0 bidi wakes settle sleep promptly on notifyTool and preserves S1 packets on post-start handoff during settle window', async () => {
  // Case A: notifyTool during 400ms bidi settle wait wakes immediately (<200ms) and sends 0 pre-tool audio packets
  MockWebSocket.instances = [];
  const devTool = makeOpenDevice({ protocolVersion: 1, usesStackChanFrames: false });
  const spTool = {
    configured: true,
    provider: 'hub',
    getTtsProvider: () => 'volcengine',
    getVoice: () => 'multi_female_tuanzi_v3_uranus_bigtts',
    async openBidirectionalTtsStream({ signal }) {
      return openVolcengineTts3BidirectionalSession({ apiKey: 'k', voice: 'multi_female_tuanzi_v3_uranus_bigtts', signal, wsImpl: MockWebSocket });
    },
    async synthesize() { return { audio: Buffer.from('FB'), contentType: 'audio/ogg' }; },
  };
  const speakerTool = createStreamingSpeaker({
    device: devTool,
    speechProvider: spTool,
    audioCodec: { createPcmStreamEncoder: () => makeMockEncoder(), encodeAudioToOpus: async () => [Buffer.from([0x78, 0x09])] },
    downlinkPacing: true,
    ttsStartAudioDelayMs: 400,
    logger: { info() {}, warn() {}, debug() {} },
  });
  await new Promise((r) => setTimeout(r, 15));
  const wsTool = MockWebSocket.instances[0];
  wsTool.emitOpen();
  wsTool.emitJson({ event: 'ready' });
  await new Promise((r) => setTimeout(r, 10));

  speakerTool.pushDelta({ delta: '工具触发前第一句话进入双向流起音缓冲。' });
  const dlText = Date.now() + 1000;
  while (wsTool.sent.filter((m) => m.event === 'text').length === 0 && Date.now() < dlText) await new Promise((r) => setTimeout(r, 5));
  wsTool.emitJson({ event: 'audio', audio: Buffer.alloc(640, 0x11).toString('base64') });
  const dlStart = Date.now() + 1000;
  while (!devTool.jsonFrames.some((m) => m.type === 'tts' && m.state === 'start') && Date.now() < dlStart) await new Promise((r) => setTimeout(r, 5));

  const tTool0 = Date.now();
  speakerTool.notifyTool({ phase: 'start', name: 'grep', activeCount: 1, totalCount: 1 });
  let fallbackUsed = false;
  await speakerTool.finish('工具查询后最终回答。', {
    fallbackSpeak: async () => { fallbackUsed = true; return { spokenSentences: 1, sentPackets: 1 }; },
  });
  const toolWakeMs = Date.now() - tTool0;
  assert.equal(fallbackUsed, true);
  assert.equal(devTool.binaryFrames.length, 0, 'suppressed bidi turn must emit 0 pre-tool audio packets');
  assert.ok(toolWakeMs < 200, `bidi settle wait must wake promptly on notifyTool (<200ms vs 400ms delay), got ${toolWakeMs}ms`);

  // Case B: Post-start bidi WS close + S2 arrival during ttsStartAudioDelayMs settle window MUST play all S1 packets before S2
  MockWebSocket.instances = [];
  const devHandoff = makeOpenDevice({ protocolVersion: 1, usesStackChanFrames: false });
  const spHandoff = {
    configured: true,
    provider: 'hub',
    getTtsProvider: () => 'volcengine',
    getVoice: () => 'multi_female_tuanzi_v3_uranus_bigtts',
    async openBidirectionalTtsStream({ signal }) {
      return openVolcengineTts3BidirectionalSession({ apiKey: 'k', voice: 'multi_female_tuanzi_v3_uranus_bigtts', signal, wsImpl: MockWebSocket });
    },
    async synthesize() { return { audio: Buffer.from('S2_FALLBACK'), contentType: 'audio/ogg' }; },
  };
  const speakerHandoff = createStreamingSpeaker({
    device: devHandoff,
    speechProvider: spHandoff,
    audioCodec: {
      createPcmStreamEncoder: () => makeMockEncoder(),
      encodeAudioToOpus: async () => [Buffer.from([0x78, 0xee])],
    },
    downlinkPacing: true,
    ttsStartAudioDelayMs: 120,
    logger: { info() {}, warn() {}, debug() {} },
  });
  await new Promise((r) => setTimeout(r, 15));
  const wsH = MockWebSocket.instances[0];
  wsH.emitOpen();
  wsH.emitJson({ event: 'ready' });
  await new Promise((r) => setTimeout(r, 10));

  const s1 = '第一句话的两个音频包必须在交接窗口内完整播放出来。';
  const s2 = '第二句话在连接断开后走缓冲回退队列接续播放。';
  speakerHandoff.pushDelta({ delta: s1 });
  const dlHText = Date.now() + 1000;
  while (wsH.sent.filter((m) => m.event === 'text').length === 0 && Date.now() < dlHText) await new Promise((r) => setTimeout(r, 5));

  // Emit 2 S1 audio chunks then immediately drop the 3.0 WS so bidi becomes unavailable during S1's 120ms settle window
  wsH.emitJson({ event: 'audio', audio: Buffer.alloc(640, 0xaa).toString('base64') });
  wsH.emitJson({ event: 'audio', audio: Buffer.alloc(640, 0xbb).toString('base64') });
  const dlHStart = Date.now() + 1000;
  while (!devHandoff.jsonFrames.some((m) => m.type === 'tts' && m.state === 'start') && Date.now() < dlHStart) await new Promise((r) => setTimeout(r, 5));
  wsH.emitJson({ event: 'final', is_final: true, reason: 'TTS_STREAM_FINAL_REASON_CLOSED' });
  wsH.close(1000, 'post-s1 close');
  await new Promise((r) => setTimeout(r, 15));

  // Push S2 while S1 is STILL inside its 120ms waitForTtsStartSettle sleep -> triggers schedulePostStartBidiDrain()!
  speakerHandoff.pushDelta({ delta: s2 });
  const resH = await speakerHandoff.finish(s1 + s2);
  assert.equal(resH.streamed, true);
  assert.equal(resH.ttsErrors, 0);
  assert.equal(resH.spokenSentences, 2);
  // All 2 S1 packets from bidi + 1 S2 packet from buffered fallback = 3 total packets (0 dropped S1 packets!)
  assert.equal(resH.sentPackets, 3, `expected 2 S1 packets + 1 S2 packet = 3, got ${resH.sentPackets}`);
  assert.equal(devHandoff.binaryFrames.length, 3);
  assert.equal(devHandoff.binaryFrames[0][0], 0x78, 'packet #1 must be S1 bidi Opus');
  assert.equal(devHandoff.binaryFrames[1][0], 0x78, 'packet #2 must be S1 bidi Opus');
  assert.equal(devHandoff.binaryFrames[2].toString('utf8'), 'S2_FALLBACK', 'S2 fallback packet must arrive AFTER both S1 bidi packets');
  const wireH = devHandoff.jsonFrames.filter((m) => m.type === 'tts').map((m) => `${m.state}${m.text ? `:${m.text.slice(0, 3)}` : ''}`);
  assert.deepEqual(wireH, ['start', 'sentence_start:第一句', 'sentence_end:第一句', 'sentence_start:第二句', 'sentence_end:第二句', 'stop']);
});

test('streamingSpeaker + 3.0 bidi pushes short sentence #2+ immediately without 24-char coalesce holdback and surfaces ttsUnderruns/ttsMaxGapMs', async () => {
  MockWebSocket.instances = [];
  const device = makeOpenDevice({ protocolVersion: 1, usesStackChanFrames: false });
  const speechProvider = {
    configured: true,
    provider: 'hub',
    getTtsProvider: () => 'volcengine',
    getVoice: () => 'multi_female_tuanzi_v3_uranus_bigtts',
    async openBidirectionalTtsStream({ signal }) {
      return openVolcengineTts3BidirectionalSession({
        apiKey: 'k',
        voice: 'multi_female_tuanzi_v3_uranus_bigtts',
        signal,
        wsImpl: MockWebSocket,
      });
    },
    async synthesize() { throw new Error('unexpected fallback'); },
  };
  const speaker = createStreamingSpeaker({
    device,
    speechProvider,
    audioCodec: { createPcmStreamEncoder: () => makeMockEncoder(), encodeAudioToOpus: async () => [Buffer.from([0x78, 0x01])] },
    downlinkPacing: false,
    logger: { info() {}, warn() {}, debug() {} },
  });

  await new Promise((r) => setTimeout(r, 15));
  const ws = MockWebSocket.instances[0];
  ws.emitOpen();
  ws.emitJson({ event: 'ready' });
  await new Promise((r) => setTimeout(r, 10));

  speaker.pushDelta({ delta: '第一句话说完。' });
  speaker.pushDelta({ delta: '短句二。' }); // Only 4 chars (< 24-char STREAMING_COALESCE_MIN_CHARS)

  const deadline = Date.now() + 1000;
  while (ws.sent.filter((m) => m.event === 'text').length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const sentTexts = ws.sent.filter((m) => m.event === 'text').map((m) => m.content);
  assert.deepEqual(sentTexts, ['第一句话说完。', '短句二。'], 'bidi 3.0 WS must push short sentence #2 immediately without 24-char holdback');

  ws.emitJson({ event: 'audio', audio: Buffer.alloc(640, 0x11).toString('base64') });
  const finishP = speaker.finish('第一句话说完。短句二。');
  const dlClose = Date.now() + 1000;
  while (!ws.sent.some((m) => m.event === 'close') && Date.now() < dlClose) await new Promise((r) => setTimeout(r, 5));
  ws.emitJson({ event: 'final', is_final: true, reason: 'TTS_STREAM_FINAL_REASON_CLOSED' });
  const res = await finishP;
  assert.equal(res.ttsUnderruns, 0);
  assert.equal(typeof res.ttsMaxGapMs, 'number');
});
