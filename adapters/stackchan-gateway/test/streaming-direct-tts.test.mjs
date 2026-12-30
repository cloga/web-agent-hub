import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  DEFAULT_LEAD_IN_SILENCE_MS,
  DEFAULT_TTS_START_AUDIO_DELAY_MS,
  buildLeadInSilencePcm16,
  createDownlinkPacer,
  waitForTtsStartSettle,
} from '../src/audioCodec.mjs';
import { createDirectSpeechClient } from '../src/directSpeech.mjs';
import { createHubSpeechProvider } from '../src/speech.mjs';
import {
  createOggOpusStreamExtractor,
  createStreamingPcm16ToOpusEncoder,
  streamDirectTtsToDevice,
} from '../src/streamingTtsPipe.mjs';
import { createStreamingSpeaker } from '../src/streamingSpeaker.mjs';
import { speakToDevice } from '../src/deviceSpeaker.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

function buildOggPage(segments, { continued = false, serial = 1, pageSeq = 0 } = {}) {
  const lace = [];
  const payloads = [];
  for (const seg of segments) {
    const buf = Buffer.isBuffer(seg) ? seg : Buffer.from(seg);
    payloads.push(buf);
    let remaining = buf.length;
    while (remaining >= 255) {
      lace.push(255);
      remaining -= 255;
    }
    lace.push(remaining);
  }
  const header = Buffer.alloc(27 + lace.length);
  header.write('OggS', 0, 'ascii');
  header[4] = 0; // version
  header[5] = continued ? 1 : 0;
  header.writeUInt32LE(serial, 14);
  header.writeUInt32LE(pageSeq, 18);
  header[26] = lace.length;
  for (let i = 0; i < lace.length; i += 1) header[27 + i] = lace[i];
  return Buffer.concat([header, ...payloads]);
}

function makeOpenDevice(overrides = {}) {
  const jsonFrames = [];
  const binaryFrames = [];
  return {
    id: 'stackchan-stream-test',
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

function makePassThroughEncoder({ onWrite, onAbort, failOnStart = null } = {}) {
  const queue = [];
  let closed = false;
  let aborted = false;
  let waiter = null;
  let terminalErr = null;
  const wake = () => {
    if (waiter) {
      const fn = waiter;
      waiter = null;
      fn();
    }
  };
  if (failOnStart) {
    terminalErr = failOnStart;
    closed = true;
  }
  return {
    async writePcm(chunk) {
      if (aborted || closed) return;
      onWrite?.(chunk);
      // Emit one fake 60ms Opus frame immediately for each PCM chunk written
      queue.push(Buffer.concat([Buffer.from([0x78]), Buffer.from(chunk).subarray(0, 12)]));
      wake();
    },
    endInput() {
      closed = true;
      wake();
    },
    abort() {
      aborted = true;
      closed = true;
      onAbort?.();
      wake();
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        while (queue.length > 0) {
          if (aborted) return;
          yield queue.shift();
        }
        if (closed) {
          if (terminalErr && !aborted) throw terminalErr;
          return;
        }
        await new Promise((resolve) => { waiter = resolve; });
      }
    },
  };
}

test('createOggOpusStreamExtractor parses split OggS chunks, skips OpusHead/OpusTags, and handles >255B laced packets', () => {
  const extractor = createOggOpusStreamExtractor();
  const opusHead = Buffer.concat([Buffer.from('OpusHead', 'ascii'), Buffer.alloc(11)]);
  const opusTags = Buffer.concat([Buffer.from('OpusTags', 'ascii'), Buffer.alloc(8)]);
  const pkt1 = Buffer.from([0x78, 0x01, 0x02, 0x03, 0x04]);
  const pkt2 = Buffer.alloc(310, 0xab); // >255 bytes exercises 255+55 segment lacing

  const fullStream = Buffer.concat([
    buildOggPage([opusHead], { pageSeq: 0 }),
    buildOggPage([opusTags], { pageSeq: 1 }),
    buildOggPage([pkt1], { pageSeq: 2 }),
    buildOggPage([pkt2], { pageSeq: 3 }),
  ]);

  const extracted = [];
  // Feed in tiny 13-byte slices to stress split headers and body boundaries
  for (let i = 0; i < fullStream.length; i += 13) {
    extracted.push(...extractor.push(fullStream.subarray(i, i + 13)));
  }

  assert.equal(extracted.length, 2);
  assert.deepEqual(extracted[0], pkt1);
  assert.deepEqual(extracted[1], pkt2);
});

test('synthesizeVolcengineDirectStream yields PCM chunks incrementally before HTTP body completes and supports 401 refresh', async () => {
  let tokenCalls = 0;
  let volcCalls = 0;
  let secondChunkRelease;
  const secondChunkGate = new Promise((resolve) => { secondChunkRelease = resolve; });
  let capturedBody = null;
  let capturedHeaders = null;

  let capturedUrl = '';
  const fetchImpl = async (url, opts) => {
    if (String(url).includes('/api/speech/token')) {
      tokenCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          provider: 'volcengine',
          token: `key-${tokenCalls}`,
          defaultVoice: 'multi_female_tuanzi_v3_uranus_bigtts',
          expiresInSeconds: 300,
        }),
      };
    }
    volcCalls += 1;
    capturedUrl = String(url);
    capturedHeaders = opts.headers;
    capturedBody = JSON.parse(opts.body);
    if (volcCalls === 1) {
      return { ok: false, status: 401, statusText: 'Unauthorized', text: async () => 'expired' };
    }
    const enc = new TextEncoder();
    const pcm1 = Buffer.alloc(640, 0x11).toString('base64');
    const pcm2 = Buffer.alloc(640, 0x22).toString('base64');
    const body = new ReadableStream({
      async start(controller) {
        // Send first chunk split mid-JSON across two network reads
        const line1 = `data: {"event":"audio","audio":"${pcm1}"}\n`;
        controller.enqueue(enc.encode(line1.slice(0, 18)));
        controller.enqueue(enc.encode(line1.slice(18)));
        await secondChunkGate;
        controller.enqueue(enc.encode(`{"event":"audio","audio":"${pcm2}"}\n{"event":"final","reason":"TTS_STREAM_FINAL_REASON_CLOSED"}\n`));
        controller.close();
      },
    });
    return { ok: true, status: 200, body };
  };

  const client = createDirectSpeechClient({
    issueToken: async ({ provider }) => {
      assert.equal(provider, 'volcengine');
      tokenCalls += 1;
      return {
        provider: 'volcengine',
        token: `key-${tokenCalls}`,
        tts3HttpEndpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech',
        tts3WsEndpoint: 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech',
        defaultVoice: 'multi_female_tuanzi_v3_uranus_bigtts',
        expiresInSeconds: 300,
      };
    },
    fetchImpl,
  });

  // Legacy 2.0 voice ID auto-maps cleanly to default 3.0 voice on 3.0 HTTP streaming
  const stream = await client.synthesizeVolcengineDirectStream({
    text: '你好小机器人',
    voice: 'zh_female_vv_uranus_bigtts',
    rate: '+20%',
    sampleRate: 16000,
  });

  assert.equal(tokenCalls, 2);
  assert.equal(volcCalls, 2);
  assert.equal(capturedUrl, 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming');
  assert.equal(capturedHeaders['X-Api-Key'], 'key-2');
  assert.equal(capturedHeaders['X-Api-Resource-Id'], undefined);
  assert.equal(capturedBody.model_id, 'doubao-seed-tts-3.0');
  assert.equal(capturedBody.output_format.format, 'pcm');
  assert.equal(capturedBody.output_format.sample_rate, 16000);
  assert.equal(capturedBody.voice_settings.speed, 1.2);

  const iter = stream.chunks[Symbol.asyncIterator]();
  const first = await iter.next();
  assert.equal(first.done, false);
  assert.equal(first.value.length, 640);
  assert.equal(first.value[0], 0x11);

  // First chunk arrived BEFORE secondChunkRelease unblocked the HTTP stream!
  secondChunkRelease();
  const second = await iter.next();
  assert.equal(second.done, false);
  assert.equal(second.value.length, 640);
  assert.equal(second.value[0], 0x22);

  const done = await iter.next();
  assert.equal(done.done, true);
});

test('synthesizeVolcengineDirectStream surfaces Volcengine JSON error code and cancels stream on abort', async () => {
  const fetchErr = async (url) => {
    if (String(url).includes('/api/speech/token')) {
      return { ok: true, status: 200, json: async () => ({ provider: 'volcengine', token: 'k', expiresInSeconds: 300 }) };
    }
    const enc = new TextEncoder();
    return {
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode('{"event":"error","error":{"code":"45000030","message":"resource not granted"}}\n'));
          controller.close();
        },
      }),
    };
  };

  const issueVolcToken = async () => ({
    provider: 'volcengine',
    token: 'k',
    tts3HttpEndpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech',
    tts3WsEndpoint: 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech',
    expiresInSeconds: 300,
  });

  const client = createDirectSpeechClient({ issueToken: issueVolcToken, fetchImpl: fetchErr });
  const stream = await client.synthesizeVolcengineDirectStream({ text: '测试报错' });
  await assert.rejects(async () => {
    for await (const _chunk of stream.chunks) { /* drain */ }
  }, (err) => err.provider === 'volcengine' && err.code === '45000030' && /resource not granted/.test(err.message));

  let cancelled = false;
  const abortCtrl = new AbortController();
  const fetchAbort = async () => {
    const enc = new TextEncoder();
    const pcm = Buffer.alloc(320, 0x33).toString('base64');
    return {
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode(`{"event":"audio","audio":"${pcm}"}\n`));
        },
        cancel() {
          cancelled = true;
        },
      }),
    };
  };
  const client2 = createDirectSpeechClient({ issueToken: issueVolcToken, fetchImpl: fetchAbort });
  const stream2 = await client2.synthesizeVolcengineDirectStream({ text: '测试打断', signal: abortCtrl.signal });
  const chunks = [];
  for await (const c of stream2.chunks) {
    chunks.push(c);
    abortCtrl.abort(new Error('barge-in'));
  }
  assert.equal(chunks.length, 1);
  assert.equal(cancelled, true);
});

test('createHubSpeechProvider.synthesizeStream returns null for Azure provider and streams for Volcengine', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('/api/speech/token')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          provider: 'volcengine',
          token: 'vk',
          tts3HttpEndpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech',
          tts3WsEndpoint: 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech',
          expiresInSeconds: 300,
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => `{"event":"audio","audio":"${Buffer.alloc(320, 0x05).toString('base64')}"}\n`,
    };
  };
  const disabledProvider = createHubSpeechProvider({
    hubUrl: 'https://hub.example',
    hostToken: 'tok',
    speechProvider: 'volcengine',
    directSpeech: false,
    fetchImpl,
  });
  assert.equal(await disabledProvider.synthesizeStream('你好'), null);

  const azureProvider = createHubSpeechProvider({
    hubUrl: 'https://hub.example',
    hostToken: 'tok',
    speechProvider: 'azure',
    directSpeech: true,
    fetchImpl,
  });
  assert.equal(await azureProvider.synthesizeStream('hello'), null);

  const volcProvider = createHubSpeechProvider({
    hubUrl: 'https://hub.example',
    hostToken: 'tok',
    speechProvider: 'volcengine',
    directSpeech: true,
    fetchImpl,
  });
  const res = await volcProvider.synthesizeStream('你好');
  assert.ok(res && res.stream === true && res.provider === 'volcengine');
  const bufs = [];
  for await (const b of res.chunks) bufs.push(b);
  assert.equal(bufs.length, 1);
  assert.equal(bufs[0].length, 320);
});

test('streamingSpeaker streams Sentence #1 Opus packet BEFORE HTTP stream completes, then plays prefetched Sentence #2', async () => {
  const device = makeOpenDevice();
  let releaseSecondChunk;
  const secondChunkGate = new Promise((resolve) => { releaseSecondChunk = resolve; });
  let streamCalls = 0;
  let bufferedCalls = 0;

  const speechProvider = {
    configured: true,
    provider: 'hub',
    getTtsProvider: () => 'volcengine',
    async synthesizeStream(text) {
      streamCalls += 1;
      assert.match(text, /第一句/);
      return {
        provider: 'volcengine',
        stream: true,
        sampleRate: 16000,
        chunks: (async function* () {
          yield Buffer.alloc(640, 0x10);
          await secondChunkGate;
          yield Buffer.alloc(640, 0x20);
        })(),
      };
    },
    async synthesize(text) {
      bufferedCalls += 1;
      assert.match(text, /第二句/);
      return { audio: Buffer.from('FAKE_AUDIO'), contentType: 'audio/ogg' };
    },
  };

  const audioCodec = {
    createPcmStreamEncoder: () => makePassThroughEncoder(),
    encodeAudioToOpus: async () => [Buffer.from([0x78, 0x99, 0x88])],
  };

  const speaker = createStreamingSpeaker({
    device,
    speechProvider,
    audioCodec,
    downlinkPacing: false,
    logger: { info() {}, warn() {}, debug() {} },
  });

  speaker.pushDelta({ delta: '第一句话已经足够长可以立刻开始流式合成了。' });

  // Wait until the VERY FIRST Opus packet is emitted while Sentence #1 HTTP stream is STILL open!
  const deadline = Date.now() + 2000;
  while (device.binaryFrames.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(device.binaryFrames.length, 1, 'First Opus packet must be sent before upstream stream finishes');
  assert.equal(streamCalls, 1);

  // Push Sentence #2 while Sentence #1 is still streaming, then release chunk #2
  speaker.pushDelta({ delta: '第二句话走后台预取并行编码保证无缝衔接。' });
  releaseSecondChunk();
  const result = await speaker.finish('第一句话已经足够长可以立刻开始流式合成了。第二句话走后台预取并行编码保证无缝衔接。');

  assert.equal(result.streamed, true);
  assert.equal(result.spokenSentences, 2);
  assert.equal(result.sentPackets, 3); // 2 streamed chunks for sentence #1 + 1 packet for sentence #2
  assert.equal(typeof result.ttsFirstMs, 'number');
  assert.equal(streamCalls, 1);
  assert.equal(bufferedCalls, 1);

  const ttsStates = device.jsonFrames.filter((m) => m.type === 'tts').map((m) => m.state);
  assert.deepEqual(ttsStates, ['start', 'sentence_start', 'sentence_end', 'sentence_start', 'sentence_end', 'stop']);
});

test('streamingSpeaker and deviceSpeaker seamlessly fall back to buffered synthesize() when ffmpeg ENOENT happens pre-packet', async () => {
  const enoent = Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' });

  const runFallbackCheck = async (mode) => {
    const device = makeOpenDevice();
    let streamCalls = 0;
    let bufferedCalls = 0;
    const speechProvider = {
      configured: true,
      provider: 'hub',
      getTtsProvider: () => 'volcengine',
      async synthesizeStream() {
        streamCalls += 1;
        return {
          provider: 'volcengine',
          stream: true,
          sampleRate: 16000,
          chunks: (async function* () {
            yield Buffer.alloc(640, 0x01);
          })(),
        };
      },
      async synthesize() {
        bufferedCalls += 1;
        return { audio: Buffer.from('FALLBACK_AUDIO'), contentType: 'audio/ogg' };
      },
    };
    const audioCodec = {
      createPcmStreamEncoder: () => makePassThroughEncoder({ failOnStart: enoent }),
      encodeAudioToOpus: async () => [Buffer.from([0x78, 0xaa, 0xbb])],
    };

    if (mode === 'streaming') {
      const speaker = createStreamingSpeaker({
        device,
        speechProvider,
        audioCodec,
        downlinkPacing: false,
        logger: { info() {}, warn() {}, debug() {} },
      });
      speaker.pushDelta({ delta: '这是一句测试降级到缓冲合成的长句子。' });
      const res = await speaker.finish('这是一句测试降级到缓冲合成的长句子。');
      assert.equal(res.sentPackets, 1);
      assert.equal(res.ttsErrors, 0);
    } else {
      const res = await speakToDevice(device, '这是一句测试降级到缓冲合成的句子。', {
        speechProvider,
        audioCodec,
        downlinkPacing: false,
        ttsStartSubtitleDelayMs: 0,
        logger: { info() {}, warn() {}, debug() {} },
      });
      assert.equal(res.sentPackets, 1);
      assert.equal(res.ttsErrors, 0);
    }
    assert.equal(streamCalls, 1);
    assert.equal(bufferedCalls, 1);
    assert.equal(device.binaryFrames.length, 1);
  };

  await runFallbackCheck('streaming');
  await runFallbackCheck('deviceSpeaker');
});

test('streamDirectTtsToDevice aborts immediately on stale audioEpoch and notifies encoder.abort()', async () => {
  const device = makeOpenDevice({ audioEpoch: 5 });
  let encoderAborted = false;
  let releaseChunk2;
  const gate = new Promise((r) => { releaseChunk2 = r; });

  const speechProvider = {
    configured: true,
    async synthesizeStream() {
      return {
        provider: 'volcengine',
        stream: true,
        sampleRate: 16000,
        chunks: (async function* () {
          yield Buffer.alloc(640, 0x01);
          await gate;
          yield Buffer.alloc(640, 0x02);
        })(),
      };
    },
  };
  const audioCodec = {
    createPcmStreamEncoder: () => makePassThroughEncoder({ onAbort: () => { encoderAborted = true; } }),
  };

  const resultPromise = streamDirectTtsToDevice({
    device,
    text: '打断测试',
    speechProvider,
    audioCodec,
    expectedAudioEpoch: () => 5,
    pacing: false,
    onFirstPacket: () => {
      // Simulate newer turn / barge-in advancing device.audioEpoch immediately after first packet
      device.audioEpoch = 6;
      releaseChunk2();
    },
    logger: { info() {}, warn() {}, debug() {} },
  });

  const res = await resultPromise;
  assert.equal(res.handled, true);
  assert.equal(res.sentPackets, 1, 'Must stop emitting packets once audioEpoch advances');
  assert.equal(encoderAborted, true);
});

test('createStreamingPcm16ToOpusEncoder handles mock spawn ffmpeg flags and SIGKILL on abort', async () => {
  let spawnedCmd = null;
  let spawnedArgs = null;
  let killedSignal = null;
  const fakeChild = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill(sig) {
      killedSignal = sig;
      this.emit('close', null, sig);
    },
  });

  const ctrl = new AbortController();
  const encoder = createStreamingPcm16ToOpusEncoder({
    sampleRate: 24000,
    inputSampleRate: 16000,
    channels: 2,
    inputChannels: 1,
    frameDurationMs: 60,
    volume: 50,
    ffmpegPath: '/usr/bin/ffmpeg',
    signal: ctrl.signal,
    spawnImpl: (cmd, args) => {
      spawnedCmd = cmd;
      spawnedArgs = args;
      return fakeChild;
    },
  });

  assert.equal(spawnedCmd, '/usr/bin/ffmpeg');
  const inputIdx = spawnedArgs.indexOf('-i');
  assert.ok(inputIdx > 0, 'Expected -i flag');
  const preInput = spawnedArgs.slice(0, inputIdx);
  const postInput = spawnedArgs.slice(inputIdx + 2);
  assert.equal(preInput[preInput.indexOf('-ar') + 1], '16000', 'Input PCM sample rate must precede -i');
  assert.equal(preInput[preInput.indexOf('-ac') + 1], '1', 'Input PCM channels (mono) must precede -i');
  assert.equal(postInput[postInput.indexOf('-ar') + 1], '24000', 'Output Opus sample rate must follow -i');
  assert.equal(postInput[postInput.indexOf('-ac') + 1], '2', 'Output Opus device channels must follow -i');
  assert.ok(spawnedArgs.includes('-flush_packets'));
  assert.ok(spawnedArgs.includes('-page_duration'));
  assert.ok(spawnedArgs.includes('60000'));
  assert.ok(spawnedArgs.includes('volume=0.5'));

  const opusPkt = Buffer.from([0x78, 0x01, 0x02, 0x03]);
  fakeChild.stdout.write(buildOggPage([opusPkt], { pageSeq: 2 }));

  const iter = encoder[Symbol.asyncIterator]();
  const got = await iter.next();
  assert.equal(got.done, false);
  assert.deepEqual(got.value, opusPkt);

  ctrl.abort();
  assert.equal(killedSignal, 'SIGKILL');
  const end = await iter.next();
  assert.equal(end.done, true);
});

test('streamingSpeaker mid-stream notifyTool immediately aborts active streaming HTTP/encoder and defers to fallbackSpeak', async () => {
  const device = makeOpenDevice();
  let streamAborted = false;
  let encoderAborted = false;
  let fallbackCalledWith = null;

  const speechProvider = {
    configured: true,
    provider: 'hub',
    getTtsProvider: () => 'volcengine',
    async synthesizeStream(_text, { signal }) {
      signal?.addEventListener('abort', () => { streamAborted = true; });
      return {
        provider: 'volcengine',
        stream: true,
        sampleRate: 16000,
        chunks: (async function* () {
          yield Buffer.alloc(640, 0x09);
          await new Promise((resolve) => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener('abort', resolve, { once: true });
          });
        })(),
      };
    },
    async synthesize() {
      return { audio: Buffer.from('FINAL_AUDIO'), contentType: 'audio/ogg' };
    },
  };
  const audioCodec = {
    createPcmStreamEncoder: () => makePassThroughEncoder({ onAbort: () => { encoderAborted = true; } }),
    encodeAudioToOpus: async () => [Buffer.from([0x78, 0x01])],
  };

  const speaker = createStreamingSpeaker({
    device,
    speechProvider,
    audioCodec,
    downlinkPacing: false,
    logger: { info() {}, warn() {}, debug() {} },
  });

  speaker.pushDelta({ delta: '我先帮你查一下当前系统的状态再告诉你。' });
  const deadline = Date.now() + 2000;
  while (device.binaryFrames.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(device.binaryFrames.length, 1);

  speaker.notifyTool({ phase: 'start', name: 'device_get_diagnostics', activeCount: 1, totalCount: 1 });
  const res = await speaker.finish('最终结论：系统全部正常。', {
    fallbackSpeak: async (text) => {
      fallbackCalledWith = text;
      return { spokenSentences: 1, sentPackets: 1 };
    },
  });

  assert.equal(streamAborted, true);
  assert.equal(encoderAborted, true);
  assert.equal(fallbackCalledWith, '最终结论：系统全部正常。');
  assert.equal(res.streamed, false);
  const ttsStates = device.jsonFrames.filter((m) => m.type === 'tts').map((m) => m.state);
  assert.ok(ttsStates.includes('stop'));
  assert.ok(!ttsStates.includes('sentence_end'), 'Suppressed sentence must not emit sentence_end');
});

test('synthesizeVolcengineDirectStream rejects with ETIMEDOUT on pre-chunk and mid-stream inactivity stalls', async () => {
  const issueVolcToken = async () => ({
    provider: 'volcengine',
    token: 'k',
    tts3HttpEndpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech',
    tts3WsEndpoint: 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech',
    expiresInSeconds: 300,
  });

  // Case 1: Pre-first-chunk stall on ReadableStream
  const fetchPreStall = async () => ({
    ok: true,
    status: 200,
    body: new ReadableStream({ start() { /* never enqueues */ } }),
  });
  const clientPre = createDirectSpeechClient({ issueToken: issueVolcToken, fetchImpl: fetchPreStall, timeoutMs: 40 });
  const streamPre = await clientPre.synthesizeVolcengineDirectStream({ text: '首块超时' });
  await assert.rejects(async () => {
    for await (const _c of streamPre.chunks) { /* drain */ }
  }, (err) => err.provider === 'volcengine' && err.code === 'ETIMEDOUT');

  // Case 2: Mid-stream stall after emitting chunk 1
  const enc = new TextEncoder();
  const pcm1 = Buffer.alloc(320, 0x44).toString('base64');
  const fetchMidStall = async () => ({
    ok: true,
    status: 200,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode(`{"event":"audio","audio":"${pcm1}"}\n`));
        // Never sends chunk 2 or closes
      },
    }),
  });
  const clientMid = createDirectSpeechClient({ issueToken: issueVolcToken, fetchImpl: fetchMidStall, timeoutMs: 40 });
  const streamMid = await clientMid.synthesizeVolcengineDirectStream({ text: '中途超时' });
  const received = [];
  await assert.rejects(async () => {
    for await (const c of streamMid.chunks) received.push(c);
  }, (err) => err.provider === 'volcengine' && err.code === 'ETIMEDOUT');
  assert.equal(received.length, 1);
});

test('synthesizeVolcengineDirectStream honors abort during getCredential, aborts Symbol.asyncIterator bodies, and cancels reader on early break', async () => {
  // Case 1: Abort during await getCredential() must prevent fetchImpl from running
  let fetchCalled = false;
  const ctrlCred = new AbortController();
  const clientCred = createDirectSpeechClient({
    issueToken: async () => {
      ctrlCred.abort(new Error('aborted during token fetch'));
      return {
        provider: 'volcengine',
        token: 'k',
        tts3HttpEndpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech',
        tts3WsEndpoint: 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech',
        expiresInSeconds: 300,
      };
    },
    fetchImpl: async () => {
      fetchCalled = true;
      throw new Error('should not call fetchImpl');
    },
  });
  await assert.rejects(
    () => clientCred.synthesizeVolcengineDirectStream({ text: '取消', signal: ctrlCred.signal }),
    /aborted during token fetch/,
  );
  assert.equal(fetchCalled, false);

  // Case 2a: Mid-read abort on a Symbol.asyncIterator body while activeIter.next() is actively stalled
  const ctrlIter = new AbortController();
  let iterDestroyed = false;
  let reachedStallAbort = false;
  let onStallEntered;
  const stallEntered = new Promise((resolve) => { onStallEntered = resolve; });
  const enc = new TextEncoder();
  const pcm = Buffer.alloc(320, 0x55).toString('base64');
  const asyncIterAbortBody = {
    destroy() { iterDestroyed = true; },
    async *[Symbol.asyncIterator]() {
      yield enc.encode(`{"event":"audio","audio":"${pcm}"}\n`);
      reachedStallAbort = true;
      onStallEntered();
      await new Promise(() => {}); // permanently pending read
    },
  };
  const issueVolcToken = async () => ({
    provider: 'volcengine',
    token: 'k',
    tts3HttpEndpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech',
    tts3WsEndpoint: 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech',
    expiresInSeconds: 300,
  });
  const clientIter = createDirectSpeechClient({
    issueToken: issueVolcToken,
    fetchImpl: async () => ({ ok: true, status: 200, body: asyncIterAbortBody }),
  });
  const streamIter = await clientIter.synthesizeVolcengineDirectStream({ text: '异步迭代器取消', signal: ctrlIter.signal });
  const got = [];
  const abortTrigger = stallEntered.then(() => ctrlIter.abort(new Error('cancel mid-read')));
  for await (const c of streamIter.chunks) {
    got.push(c);
  }
  await abortTrigger;
  assert.equal(reachedStallAbort, true, 'Must enter stalled next() before aborting');
  assert.equal(got.length, 1);
  assert.equal(iterDestroyed, true);

  // Case 2b: Mid-read inactivity timeout on a Symbol.asyncIterator body rejects promptly with ETIMEDOUT
  let iterTimeoutDestroyed = false;
  let reachedStallTimeout = false;
  const asyncIterTimeoutBody = {
    destroy() { iterTimeoutDestroyed = true; },
    async *[Symbol.asyncIterator]() {
      yield enc.encode(`{"event":"audio","audio":"${pcm}"}\n`);
      reachedStallTimeout = true;
      await new Promise(() => {}); // permanently pending read
    },
  };
  const clientIterTimeout = createDirectSpeechClient({
    issueToken: issueVolcToken,
    fetchImpl: async () => ({ ok: true, status: 200, body: asyncIterTimeoutBody }),
    timeoutMs: 40,
  });
  const streamIterTimeout = await clientIterTimeout.synthesizeVolcengineDirectStream({ text: '异步迭代器超时' });
  const gotTimeout = [];
  await assert.rejects(async () => {
    for await (const c of streamIterTimeout.chunks) gotTimeout.push(c);
  }, (err) => err.provider === 'volcengine' && err.code === 'ETIMEDOUT');
  assert.equal(reachedStallTimeout, true);
  assert.equal(gotTimeout.length, 1);
  assert.equal(iterTimeoutDestroyed, true);

  // Case 3: Early consumer break without aborting signal still cancels the ReadableStream reader
  let earlyCancelled = false;
  const clientEarly = createDirectSpeechClient({
    issueToken: async () => ({
      provider: 'volcengine',
      token: 'k',
      tts3HttpEndpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech',
      tts3WsEndpoint: 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech',
      expiresInSeconds: 300,
    }),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode(`{"event":"audio","audio":"${pcm}"}\n{"event":"audio","audio":"${pcm}"}\n`));
        },
        cancel() { earlyCancelled = true; },
      }),
    }),
  });
  const streamEarly = await clientEarly.synthesizeVolcengineDirectStream({ text: '提前退出' });
  for await (const _c of streamEarly.chunks) {
    break;
  }
  assert.equal(earlyCancelled, true);
});

test('createStreamingPcm16ToOpusEncoder surfaces Ogg extractor overflow errors instead of swallowing them', async () => {
  let killed = false;
  const fakeChild = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {
      killed = true;
      this.emit('close', null, 'SIGKILL');
    },
  });
  const encoder = createStreamingPcm16ToOpusEncoder({
    spawnImpl: () => fakeChild,
  });
  // Emit a single >2MB non-OggS chunk to overflow MAX_OGG_BUFFER_BYTES
  fakeChild.stdout.write(Buffer.alloc(2 * 1024 * 1024 + 16, 0x41));
  await assert.rejects(async () => {
    for await (const _pkt of encoder) { /* drain */ }
  }, /Streaming Ogg\/Opus buffer exceeded/);
  assert.equal(killed, true);
});

test('build-release.mjs includes src/streamingTtsPipe.mjs and src/downlinkBuffer.mjs in GATEWAY_BUNDLE_FILES', () => {
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/streamingTtsPipe.mjs'));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/downlinkBuffer.mjs'));
});

test('first-syllable guard: buildLeadInSilencePcm16, waitForTtsStartSettle, tts:start frame ordering, settle gap, and S1-only lead-in silence', async () => {
  // 1. PCM16 lead-in silence byte math
  assert.equal(DEFAULT_TTS_START_AUDIO_DELAY_MS, 120);
  assert.equal(DEFAULT_LEAD_IN_SILENCE_MS, 100);
  const mono100 = buildLeadInSilencePcm16(16000, 1, 100);
  assert.equal(mono100.length, 3200);
  assert.equal(mono100.every((b) => b === 0), true);
  assert.equal(buildLeadInSilencePcm16(24000, 2, 100).length, 9600);
  assert.equal(buildLeadInSilencePcm16(16000, 1, 0).length, 0);

  // 2. waitForTtsStartSettle deducts already-elapsed time and wakes immediately on abort
  const slept = [];
  const fakeSleep = (ms) => { slept.push(ms); return Promise.resolve(); };
  await waitForTtsStartSettle(Date.now() - 200, 120, null, fakeSleep);
  assert.deepEqual(slept, [], 'already-settled tts:start must not sleep');
  const ac = new AbortController();
  const tAbort0 = Date.now();
  const sleepPromise = waitForTtsStartSettle(Date.now(), 5000, ac.signal);
  setTimeout(() => ac.abort(new Error('cancel')), 15);
  await sleepPromise;
  assert.ok(Date.now() - tAbort0 < 2500, 'waitForTtsStartSettle must wake promptly on abort');

  // 3. streamDirectTtsToDevice prepends 100ms zero PCM16 on chunk #1 only when pacing=true; streamingSpeaker only applies it on Sentence #1
  const writtenChunksByCall = [];
  let currentWrites = null;
  const events = [];
  const device = {
    id: 'dev-first-syllable',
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
    setFeedbackState(_dev, state) { events.push({ kind: 'feedback', at: Date.now(), state }); },
  };
  const speechProvider = {
    configured: true,
    provider: 'hub',
    getTtsProvider: () => 'volcengine',
    async synthesizeStream() {
      return {
        provider: 'volcengine',
        stream: true,
        sampleRate: 16000,
        channels: 1,
        chunks: (async function* () {
          yield Buffer.alloc(640, 0x3a);
          yield Buffer.alloc(640, 0x4b);
        })(),
      };
    },
    async synthesize() {
      throw new Error('should not fall back to buffered synthesize');
    },
  };
  const audioCodec = {
    createPcmStreamEncoder() {
      currentWrites = [];
      writtenChunksByCall.push(currentWrites);
      const writesRef = currentWrites;
      const out = [];
      let ended = false;
      let wake = null;
      return {
        async writePcm(buf) {
          writesRef.push(Buffer.from(buf));
          out.push(Buffer.from([0x78, 0x01]));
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
  speaker.pushDelta({ delta: '第一句开头的每个字都不能被吞掉。' });
  const res = await speaker.finish('第一句开头的每个字都不能被吞掉。');
  assert.equal(res.streamed, true);
  assert.equal(writtenChunksByCall.length, 1);
  // Sentence 1 chunk #1: 3200B zero lead-in + 640B payload (0x3a); chunk #2: 640B untouched (0x4b)
  assert.equal(writtenChunksByCall[0][0].length, 3200 + 640);
  assert.equal(writtenChunksByCall[0][0].subarray(0, 3200).every((b) => b === 0), true);
  assert.equal(writtenChunksByCall[0][0][3200], 0x3a);
  assert.equal(writtenChunksByCall[0][1].length, 640);
  assert.equal(writtenChunksByCall[0][1][0], 0x4b);

  // Direct streamDirectTtsToDevice with leadInSilenceMs=0 prepends zero bytes
  const zeroWrites = [];
  await streamDirectTtsToDevice({
    device: makeOpenDevice({ protocolVersion: 1, usesStackChanFrames: false }),
    text: '零前导测试',
    speechProvider,
    audioCodec: {
      createPcmStreamEncoder() {
        const out = [];
        let ended = false;
        let wake = null;
        return {
          async writePcm(buf) { zeroWrites.push(Buffer.from(buf)); out.push(Buffer.from([0x78, 0x02])); if (wake) { const r = wake; wake = null; r(); } },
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
    },
    pacing: false,
    logger: { info() {}, warn() {}, debug() {} },
  });
  assert.equal(zeroWrites[0].length, 640);
  assert.equal(zeroWrites[0][0], 0x3a);

  // Frame ordering: tts:start MUST precede emotion, setFeedbackState, sentence_start, and first binary audio
  const ttsStartIdx = events.findIndex((e) => e.kind === 'json' && e.msg.type === 'tts' && e.msg.state === 'start');
  const emotionIdx = events.findIndex((e) => e.kind === 'json' && e.msg.type === 'llm' && e.msg.emotion === 'happy');
  const feedbackIdx = events.findIndex((e) => e.kind === 'feedback' && e.state === 'speaking');
  const sentStartIdx = events.findIndex((e) => e.kind === 'json' && e.msg.type === 'tts' && e.msg.state === 'sentence_start');
  const firstBinIdx = events.findIndex((e) => e.kind === 'bin');
  assert.ok(ttsStartIdx >= 0 && ttsStartIdx < emotionIdx, 'tts:start must precede llm:emotion');
  assert.ok(emotionIdx < feedbackIdx, 'llm:emotion must precede setFeedbackState');
  assert.ok(feedbackIdx < sentStartIdx, 'setFeedbackState must precede sentence_start');
  assert.ok(sentStartIdx < firstBinIdx, 'sentence_start must precede Opus packet #1');
  const settleGapMs = events[firstBinIdx].at - events[ttsStartIdx].at;
  assert.ok(settleGapMs >= 55, `expected settle gap >= 55ms before packet #1 (configured 70ms), got ${settleGapMs}ms`);

  // 4. Buffered streamingSpeaker path also enforces tts:start ordering + settle gap before Packet #1
  const bufEvents = [];
  const devBuf = {
    id: 'dev-buf-settle',
    audioFormat: 'opus',
    protocolVersion: 1,
    usesStackChanFrames: false,
    conn: {
      readyState: 'open',
      sendJson(msg) { bufEvents.push({ kind: 'json', at: Date.now(), msg }); },
      sendBinary(buf) { bufEvents.push({ kind: 'bin', at: Date.now(), len: buf.length }); },
    },
  };
  const bufSpeaker = createStreamingSpeaker({
    device: devBuf,
    speechProvider: {
      configured: true,
      async synthesize() { return { audio: Buffer.from('BUF'), contentType: 'audio/ogg' }; },
    },
    audioCodec: { encodeAudioToOpus: async () => [Buffer.from([0x78, 0x09])] },
    downlinkPacing: true,
    ttsStartAudioDelayMs: 70,
    hardwareCtrl: { setFeedbackState(_d, state) { bufEvents.push({ kind: 'feedback', at: Date.now(), state }); } },
    logger: { info() {}, warn() {}, debug() {} },
  });
  bufSpeaker.pushDelta({ delta: '缓冲降级路径也需要保证首字不吞字。' });
  await bufSpeaker.finish('缓冲降级路径也需要保证首字不吞字。');
  const bStart = bufEvents.findIndex((e) => e.kind === 'json' && e.msg.type === 'tts' && e.msg.state === 'start');
  const bEmo = bufEvents.findIndex((e) => e.kind === 'json' && e.msg.type === 'llm');
  const bBin = bufEvents.findIndex((e) => e.kind === 'bin');
  assert.ok(bStart >= 0 && bStart < bEmo && bEmo < bBin);
  assert.ok(bufEvents[bBin].at - bufEvents[bStart].at >= 55, 'buffered streamingSpeaker path must enforce settle gap');

  // 4b. Buffered path wakes promptly on notifyTool during ttsStartAudioDelayMs settle sleep (zero blind audio)
  const bufSuppressEvents = [];
  const devBufSup = {
    id: 'dev-buf-sup',
    audioFormat: 'opus',
    protocolVersion: 1,
    usesStackChanFrames: false,
    conn: {
      readyState: 'open',
      sendJson(msg) { bufSuppressEvents.push({ kind: 'json', at: Date.now(), msg }); },
      sendBinary(buf) { bufSuppressEvents.push({ kind: 'bin', at: Date.now(), len: buf.length }); },
    },
  };
  const bufSupSpeaker = createStreamingSpeaker({
    device: devBufSup,
    speechProvider: {
      configured: true,
      async synthesize() { return { audio: Buffer.from('BUF'), contentType: 'audio/ogg' }; },
    },
    audioCodec: { encodeAudioToOpus: async () => [Buffer.from([0x78, 0x09])] },
    downlinkPacing: true,
    ttsStartAudioDelayMs: 400,
    logger: { info() {}, warn() {}, debug() {} },
  });
  bufSupSpeaker.pushDelta({ delta: '工具执行前缓冲路径正在等待起音缓冲间隙。' });
  const waitBufStart = Date.now() + 1000;
  while (!bufSuppressEvents.some((e) => e.kind === 'json' && e.msg.type === 'tts' && e.msg.state === 'start') && Date.now() < waitBufStart) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const tSup0 = Date.now();
  bufSupSpeaker.notifyTool({ phase: 'start', name: 'powershell', activeCount: 1, totalCount: 1 });
  let fallbackRan = false;
  await bufSupSpeaker.finish('工具完成后最终结论。', {
    fallbackSpeak: async () => { fallbackRan = true; return { spokenSentences: 1, sentPackets: 1 }; },
  });
  const supElapsed = Date.now() - tSup0;
  assert.equal(fallbackRan, true);
  assert.equal(bufSuppressEvents.filter((e) => e.kind === 'bin').length, 0, 'suppressed buffered turn must emit 0 audio packets');
  assert.ok(supElapsed < 200, `buffered settle wait must wake promptly on notifyTool (<200ms vs 400ms delay), got ${supElapsed}ms`);

  // 5. speakToDevice also sends tts:start BEFORE llm:emotion and setFeedbackState
  const dev2Events = [];
  const dev2 = {
    id: 'dev-speak-order',
    audioFormat: 'opus',
    protocolVersion: 1,
    usesStackChanFrames: false,
    conn: { readyState: 'open', sendJson(msg) { dev2Events.push({ kind: 'json', msg }); }, sendBinary() {} },
  };
  await speakToDevice(dev2, '单句播报顺序测试。', {
    speechProvider: { configured: false },
    downlinkPacing: false,
    ttsStartSubtitleDelayMs: 0,
    hardwareCtrl: { setFeedbackState(_d, state) { dev2Events.push({ kind: 'feedback', state }); } },
    logger: { info() {}, warn() {}, debug() {} },
  });
  const d2Start = dev2Events.findIndex((e) => e.kind === 'json' && e.msg.type === 'tts' && e.msg.state === 'start');
  const d2Emo = dev2Events.findIndex((e) => e.kind === 'json' && e.msg.type === 'llm');
  const d2Fb = dev2Events.findIndex((e) => e.kind === 'feedback' && e.state === 'speaking');
  assert.ok(d2Start >= 0 && d2Start < d2Emo && d2Emo < d2Fb, 'speakToDevice must emit tts:start -> llm:emotion -> setFeedbackState');
});

test('streamDirectTtsToDevice accumulates true initial prebuffer burst, refills after underrun, flushes short EOF immediately, and tracks pacer stats', async () => {
  // Case A: Initial prebuffer accumulates 4 frames before sending Packet #1 so the first 4 packets burst back-to-back
  const sendTimes = [];
  const devBurst = {
    id: 'dev-prebuf-burst',
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 40,
    protocolVersion: 1,
    usesStackChanFrames: false,
    mcpSupported: true,
    audioEpoch: 0,
    conn: {
      readyState: 'open',
      sendJson() {},
      sendBinary(buf) { sendTimes.push({ at: Date.now(), tag: buf[1] }); },
    },
  };
  const pacerA = createDownlinkPacer({ frameDurationMs: 40, prebufferFrames: 4, pacing: true });
  const resA = await streamDirectTtsToDevice({
    device: devBurst,
    text: '预缓冲测试句子。',
    pacer: pacerA,
    pacing: true,
    prebufferFrames: 4,
    prebufferMaxWaitMs: 300,
    leadInSilenceMs: 0,
    speechProvider: {
      configured: true,
      async synthesizeStream() {
        return {
          provider: 'volcengine',
          stream: true,
          sampleRate: 16000,
          chunks: (async function* () {
            for (let i = 1; i <= 5; i += 1) {
              yield Buffer.from([0x78, i]);
              if (i < 5) await new Promise((r) => setTimeout(r, 30));
            }
          })(),
        };
      },
    },
    audioCodec: { createPcmStreamEncoder: () => makePassThroughEncoder() },
    logger: { info() {}, warn() {}, debug() {} },
  });
  assert.equal(resA.handled, true);
  assert.equal(resA.sentPackets, 5);
  assert.equal(sendTimes.length, 5);
  // First 4 packets must burst back-to-back (<25ms span) instead of dribbling 1-by-1 across 90ms of upstream delays!
  const burstSpanMs = sendTimes[3].at - sendTimes[0].at;
  assert.ok(burstSpanMs < 25, `initial 4-frame prebuffer must burst together (<25ms), got ${burstSpanMs}ms`);

  // Case B: Short 2-frame sentence flushes immediately on EOF without waiting for prebufferMaxWaitMs (500ms)
  const devShort = makeOpenDevice();
  const tShort0 = Date.now();
  const resShort = await streamDirectTtsToDevice({
    device: devShort,
    text: '好的。',
    pacing: true,
    prebufferFrames: 5,
    prebufferMaxWaitMs: 500,
    leadInSilenceMs: 0,
    speechProvider: {
      configured: true,
      async synthesizeStream() {
        return {
          provider: 'volcengine',
          stream: true,
          sampleRate: 16000,
          chunks: (async function* () {
            yield Buffer.from([0x78, 0x01]);
            yield Buffer.from([0x78, 0x02]);
          })(),
        };
      },
    },
    audioCodec: { createPcmStreamEncoder: () => makePassThroughEncoder() },
    logger: { info() {}, warn() {}, debug() {} },
  });
  const shortElapsed = Date.now() - tShort0;
  assert.equal(resShort.sentPackets, 2);
  assert.ok(shortElapsed < 200, `short EOF sentence must flush without waiting prebufferMaxWaitMs=500ms, got ${shortElapsed}ms`);

  // Case C: Mid-stream upstream stall triggers underrun -> pacer records underrun & maxGapMs, and refills >=3 frames in a burst
  const stallTimes = [];
  const devStall = {
    id: 'dev-prebuf-stall',
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 30,
    protocolVersion: 1,
    usesStackChanFrames: false,
    mcpSupported: true,
    audioEpoch: 0,
    conn: {
      readyState: 'open',
      sendJson() {},
      sendBinary(buf) { stallTimes.push({ at: Date.now(), tag: buf[1] }); },
    },
  };
  const pacerC = createDownlinkPacer({ frameDurationMs: 30, prebufferFrames: 4, pacing: true });
  const resC = await streamDirectTtsToDevice({
    device: devStall,
    text: '卡顿补库测试。',
    pacer: pacerC,
    pacing: true,
    prebufferFrames: 4,
    prebufferMaxWaitMs: 250,
    refillMaxWaitMs: 250,
    leadInSilenceMs: 0,
    speechProvider: {
      configured: true,
      async synthesizeStream() {
        return {
          provider: 'volcengine',
          stream: true,
          sampleRate: 16000,
          chunks: (async function* () {
            // Initial 4-frame burst (120ms audio)
            for (let i = 1; i <= 4; i += 1) yield Buffer.from([0x78, i]);
            // Upstream stall of 220ms (> 120ms device playback buffer -> real underrun!)
            await new Promise((r) => setTimeout(r, 220));
            // Then 4 more frames arrive 25ms apart -> refill must hold & burst them together
            for (let i = 5; i <= 8; i += 1) {
              yield Buffer.from([0x78, i]);
              if (i < 8) await new Promise((r) => setTimeout(r, 25));
            }
          })(),
        };
      },
    },
    audioCodec: { createPcmStreamEncoder: () => makePassThroughEncoder() },
    logger: { info() {}, warn() {}, debug() {} },
  });
  assert.equal(resC.sentPackets, 8);
  const refillSpanMs = stallTimes[6].at - stallTimes[4].at;
  assert.ok(refillSpanMs < 25, `post-underrun refill must burst frames 5..7 together (<25ms), got ${refillSpanMs}ms`);
  const statsC = pacerC.getStats();
  assert.ok(statsC.underruns >= 1, `expected pacer.getStats().underruns >= 1, got ${statsC.underruns}`);
  assert.ok(statsC.maxGapMs >= 180, `expected pacer.getStats().maxGapMs >= 180, got ${statsC.maxGapMs}`);

  // Case D: Abort during prebuffer wait wakes promptly (<100ms) and sends 0 packets
  const abortCtrl = new AbortController();
  const devAbort = makeOpenDevice();
  const tAbort0 = Date.now();
  setTimeout(() => abortCtrl.abort(new Error('barge-in')), 40);
  const resAbort = await streamDirectTtsToDevice({
    device: devAbort,
    text: '打断取消测试。',
    pacing: true,
    prebufferFrames: 5,
    prebufferMaxWaitMs: 600,
    leadInSilenceMs: 0,
    signal: abortCtrl.signal,
    speechProvider: {
      configured: true,
      async synthesizeStream(_text, { signal }) {
        return {
          provider: 'volcengine',
          stream: true,
          sampleRate: 16000,
          chunks: (async function* () {
            yield Buffer.from([0x78, 0x01]);
            await new Promise((resolve) => {
              const t = setTimeout(resolve, 1000);
              signal?.addEventListener?.('abort', () => { clearTimeout(t); resolve(); }, { once: true });
            });
          })(),
        };
      },
    },
    audioCodec: { createPcmStreamEncoder: () => makePassThroughEncoder() },
    logger: { info() {}, warn() {}, debug() {} },
  });
  const abortElapsed = Date.now() - tAbort0;
  assert.equal(resAbort.sentPackets, 0);
  assert.ok(abortElapsed < 150, `abort during prebuffer must wake immediately (<150ms), got ${abortElapsed}ms`);
});
