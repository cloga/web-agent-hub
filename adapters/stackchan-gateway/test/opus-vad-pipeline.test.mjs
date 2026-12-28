import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import test from 'node:test';

import {
  isWavBuffer,
  prepareUplinkWav,
  sendDownlinkAudio,
} from '../src/audioCodec.mjs';
import { createStackChanGateway, PIPELINE_MODES } from '../src/gateway.mjs';
import { decodeStackChanFrame, STACKCHAN_MSG } from '../src/protocol.mjs';
import { computePcm16Rms, computeSemanticSilenceMs, createAutoListenVad } from '../src/vad.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';

function makePcm16Tone(amplitude, sampleCount = 960) {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const val = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / 16000));
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return buf;
}

function connectWsClient({ port, path = '/ws', token = '', deviceId = 'xiaozhi-01' }) {
  return new Promise((resolve, reject) => {
    const qs = new URLSearchParams({ deviceId }).toString();
    const wsKey = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    const emitter = new EventEmitter();
    const textMessages = [];
    const binaryMessages = [];
    let upgraded = false;
    let recvBuf = Buffer.alloc(0);

    const parseFrames = () => {
      while (recvBuf.length >= 2) {
        const opcode = recvBuf[0] & 0x0f;
        let len = recvBuf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (recvBuf.length < 4) return;
          len = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (recvBuf.length < 10) return;
          len = Number(recvBuf.readBigUInt64BE(2));
          offset = 10;
        }
        if (recvBuf.length < offset + len) return;
        const payload = recvBuf.subarray(offset, offset + len);
        recvBuf = recvBuf.subarray(offset + len);
        if (opcode === 0x1) {
          const parsed = JSON.parse(payload.toString('utf8'));
          textMessages.push(parsed);
          emitter.emit('json', parsed);
        } else if (opcode === 0x2) {
          const copy = Buffer.from(payload);
          binaryMessages.push(copy);
          emitter.emit('binary', copy);
        }
      }
    };

    socket.on('connect', () => {
      const headers = [
        `GET ${path}?${qs} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
      ];
      if (token) headers.push(`Authorization: Bearer ${token}`);
      socket.write(`${headers.join('\r\n')}\r\n\r\n`);
    });

    socket.on('data', (chunk) => {
      recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
      if (!upgraded) {
        const idx = recvBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const headerText = recvBuf.subarray(0, idx).toString('utf8');
        if (!headerText.startsWith('HTTP/1.1 101')) {
          socket.destroy();
          return reject(new Error(`WS upgrade failed: ${headerText.split('\r\n')[0]}`));
        }
        upgraded = true;
        recvBuf = recvBuf.subarray(idx + 4);
        resolve({
          textMessages,
          binaryMessages,
          sendJson(obj) {
            socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), { masked: true }));
          },
          sendBinary(buf) {
            socket.write(encodeWsFrame(0x2, buf, { masked: true }));
          },
          waitForJson(pred, timeoutMs = 3000) {
            const hit = textMessages.find(pred);
            if (hit) return Promise.resolve(hit);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                emitter.off('json', onMsg);
                rej(new Error('Timed out waiting for JSON message'));
              }, timeoutMs);
              const onMsg = (m) => {
                if (pred(m)) {
                  clearTimeout(timer);
                  emitter.off('json', onMsg);
                  res(m);
                }
              };
              emitter.on('json', onMsg);
            });
          },
          close() {
            if (!socket.destroyed) {
              socket.write(encodeWsFrame(0x8, Buffer.alloc(0), { masked: true }));
              socket.end();
            }
          },
        });
        parseFrames();
      } else {
        parseFrames();
      }
    });
    socket.on('error', reject);
  });
}

test('sendDownlinkAudio paces Opus packets with prebuffer + 60ms intervals and supports abort', async () => {
  const packets = [
    Buffer.from([0xf8, 1, 1]),
    Buffer.from([0xf8, 2, 2]),
    Buffer.from([0xf8, 3, 3]),
    Buffer.from([0xf8, 4, 4]),
    Buffer.from([0xf8, 5, 5]),
  ];
  const sent = [];
  const sleeps = [];
  let fakeNow = 1000;
  const device = {
    audioFormat: 'opus',
    audioFrameDurationMs: 60,
    protocolVersion: 1,
    usesStackChanFrames: false,
    conn: { readyState: 'open', sendBinary: (b) => sent.push(Buffer.from(b)) },
  };
  const codec = { encodeAudioToOpus: async () => packets };

  const count = await sendDownlinkAudio(device, Buffer.from('ID3\x03mock-mp3'), {
    codec,
    prebufferFrames: 2,
    pacing: true,
    nowImpl: () => fakeNow,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    },
  });

  assert.equal(count, 5);
  assert.equal(sent.length, 5);
  assert.deepEqual(sent, packets);
  // First 2 frames sent immediately, then 3 paced 60ms intervals, then 240ms drain (2 * 60ms + 120ms tail margin)
  assert.deepEqual(sleeps, [60, 60, 60, 240]);

  // Mid-stream abort stops before sending remaining packets
  const ac = new AbortController();
  const abortedSent = [];
  const abortDevice = {
    ...device,
    conn: { readyState: 'open', sendBinary: (b) => abortedSent.push(Buffer.from(b)) },
  };
  let now2 = 0;
  const abortCount = await sendDownlinkAudio(abortDevice, Buffer.from('ID3\x03mock-mp3'), {
    codec,
    prebufferFrames: 2,
    pacing: true,
    signal: ac.signal,
    nowImpl: () => now2,
    sleepImpl: async (ms) => {
      now2 += ms;
      if (abortedSent.length >= 3) ac.abort();
    },
  });
  assert.equal(abortCount, 3);
  assert.equal(abortedSent.length, 3);
});

test('prepareUplinkWav decodes Opus frames to 16kHz mono PCM16 and wraps as valid RIFF/WAVE', async () => {
  const pcm = makePcm16Tone(4000, 1920);
  const codec = {
    decodeOpusToPcm16: async (chunks, opts) => {
      assert.equal(chunks.length, 2);
      assert.equal(opts.sampleRate, 16000);
      assert.equal(opts.channels, 1);
      return pcm;
    },
  };
  const { wav, pcmBytes, sampleRate, channels, contentType } = await prepareUplinkWav(
    [Buffer.from([0xf8, 0xaa, 0xbb]), Buffer.from([0xf8, 0xcc, 0xdd])],
    { audioFormat: 'opus', audioSampleRate: 16000, audioChannels: 1, audioFrameDurationMs: 60 },
    { codec },
  );

  assert.equal(isWavBuffer(wav), true);
  assert.equal(pcmBytes, pcm.length);
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(sampleRate, 16000);
  assert.equal(channels, 1);
  assert.equal(contentType, 'audio/wav; codecs=audio/pcm; samplerate=16000');
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), pcm.length);
});

test('createAutoListenVad detects speech->silence via PCM RMS, skips ffmpeg on DTX, and handles no_speech', async () => {
  const loudPcm = makePcm16Tone(5000, 960);
  const quietPcm = Buffer.alloc(960 * 2);
  assert.ok(computePcm16Rms(loudPcm) > 1000);
  assert.equal(computePcm16Rms(quietPcm), 0);

  // Case 1: Speech frames followed by DTX silence frames trigger 'silence' without calling decoder on DTX
  let decodeCalls = 0;
  const device = { audioFormat: 'opus', audioSampleRate: 16000, audioChannels: 1, audioFrameDurationMs: 60, audioChunks: [] };
  const speechFrame = Buffer.alloc(40, 0xaa);
  const dtxSilenceFrame = Buffer.from([0xf8, 0x00, 0x01]); // <= 8 bytes DTX fast-path
  const endReason = await new Promise((resolve) => {
    const vad = createAutoListenVad({
      device,
      audioCodec: {
        decodeOpusToPcm16: async () => {
          decodeCalls += 1;
          return loudPcm;
        },
      },
      windowFrames: 2,
      minSpeechFrames: 2,
      silenceDurationMs: 240,
      inactivityTimeoutMs: 2000,
      noSpeechTimeoutMs: 2000,
      onSpeechEnd: resolve,
    });
    vad.start();
    // Push 2 speech frames (1 window -> speechDetected = true)
    device.audioChunks.push(speechFrame, speechFrame);
    vad.onFrame();
    setTimeout(() => {
      // Push 4 DTX frames (240ms silence -> triggers end)
      device.audioChunks.push(dtxSilenceFrame, dtxSilenceFrame, dtxSilenceFrame, dtxSilenceFrame);
      vad.onFrame();
    }, 20);
  });
  assert.equal(endReason, 'silence');
  assert.equal(decodeCalls, 1, 'DTX silence window should bypass Opus decoder');

  // Case 2: No speech timeout triggers 'no_speech'
  const silentDevice = { audioFormat: 'opus', audioFrameDurationMs: 60, audioChunks: [] };
  const noSpeechReason = await new Promise((resolve) => {
    const vad = createAutoListenVad({
      device: silentDevice,
      noSpeechTimeoutMs: 500,
      inactivityTimeoutMs: 2000,
      onSpeechEnd: resolve,
    });
    vad.start();
  });
  assert.equal(noSpeechReason, 'no_speech');
});

test('low-latency defaults: sendDownlinkAudio prebuffer=5 frames and createAutoListenVad silenceDurationMs=900ms', async () => {
  // 1. Default prebufferFrames is 5 (300ms at 60ms/frame): first 5 burst, frames 6..7 pace at 60ms, drain=300+120=420ms
  const packets = Array.from({ length: 7 }, (_, i) => Buffer.from([0x18, i]));
  const sleeps = [];
  let fakeNow = 1000;
  const dlDevice = {
    audioFormat: 'opus',
    audioFrameDurationMs: 60,
    protocolVersion: 1,
    usesStackChanFrames: false,
    conn: { readyState: 'open', sendBinary: () => {} },
  };
  await sendDownlinkAudio(dlDevice, Buffer.alloc(0), {
    preparedPackets: packets,
    pacing: true,
    nowImpl: () => fakeNow,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    },
  });
  assert.deepEqual(sleeps, [60, 60, 420], 'default prebufferFrames should be 5 (300ms + 120ms tail drain)');

  // 2. Default VAD silenceDurationMs is 900ms: 14 DTX frames (840ms) stays active; +2 DTX frames (960ms >= 900ms) ends
  const loudPcm = makePcm16Tone(5000, 960);
  const vadDevice = { audioFormat: 'opus', audioSampleRate: 16000, audioChannels: 1, audioFrameDurationMs: 60, audioChunks: [] };
  const speechFrame = Buffer.alloc(40, 0xaa);
  const dtxFrame = Buffer.from([0xf8, 0x00, 0x01]);
  let endedReason = null;
  const vad = createAutoListenVad({
    device: vadDevice,
    audioCodec: { decodeOpusToPcm16: async () => loudPcm },
    windowFrames: 2,
    minSpeechFrames: 2,
    noSpeechTimeoutMs: 5000,
    onSpeechEnd: (reason) => { endedReason = reason; },
  });
  vad.start();
  vadDevice.audioChunks.push(speechFrame, speechFrame);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(vad.hasSpeech(), true);

  // 14 frames = 840ms < 900ms -> still active
  for (let i = 0; i < 14; i += 1) vadDevice.audioChunks.push(dtxFrame);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(endedReason, null, '840ms silence should not end before 900ms default');

  // +2 frames = 960ms >= 900ms -> triggers 'silence'
  vadDevice.audioChunks.push(dtxFrame, dtxFrame);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(endedReason, 'silence', '960ms silence should trigger 900ms default');
  vad.stop();
});

test('semantic endpointing extends silence on incomplete clauses and fast-cuts complete sentences', async () => {
  // Pure unit checks on real observed Chinese utterances
  assert.equal(computeSemanticSilenceMs('现在几点了？'), 650);
  assert.equal(computeSemanticSilenceMs('换成灿灿吧'), 650);
  assert.equal(computeSemanticSilenceMs('帮我查一下天气'), 900);
  assert.equal(computeSemanticSilenceMs(''), 900);
  assert.equal(computeSemanticSilenceMs('那明天 A 股的'), 1500);
  assert.equal(computeSemanticSilenceMs('你能看一下最近的数据吗？我觉得'), 1500);
  assert.equal(computeSemanticSilenceMs('我的意思是我觉得你现在想'), 1500);
  assert.equal(computeSemanticSilenceMs('但是那个我我'), 1500);
  assert.equal(computeSemanticSilenceMs('这个音色，'), 1500);

  // Live VAD integration: dangling clause waits until 1500ms, then user finishes sentence -> fast-cuts at 650ms
  const loudPcm = makePcm16Tone(5000, 960);
  const vadDevice = { audioFormat: 'opus', audioSampleRate: 16000, audioChannels: 1, audioFrameDurationMs: 60, audioChunks: [] };
  const speechFrame = Buffer.alloc(40, 0xaa);
  const dtxFrame = Buffer.from([0xf8, 0x00, 0x01]);
  let partialText = '你能看一下最近的数据吗？我觉得';
  let endedReason = null;

  const vad = createAutoListenVad({
    device: vadDevice,
    audioCodec: { decodeOpusToPcm16: async () => loudPcm },
    getPartialTranscript: () => partialText,
    windowFrames: 2,
    minSpeechFrames: 2,
    noSpeechTimeoutMs: 5000,
    inactivityTimeoutMs: 1200,
    onSpeechEnd: (reason) => { endedReason = reason; },
  });
  vad.start();

  // Speech starts
  vadDevice.audioChunks.push(speechFrame, speechFrame);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(vad.hasSpeech(), true);

  // 18 DTX frames = 1080ms (> 900ms base, < 1500ms incomplete) -> must NOT cut off dangling "我觉得"
  for (let i = 0; i < 18; i += 1) vadDevice.audioChunks.push(dtxFrame);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(endedReason, null, '1080ms pause on dangling clause "我觉得" must not prematurely end');

  // User resumes speaking and completes the sentence -> silence resets, then 12 frames (720ms >= 650ms) fast-cuts
  partialText = '你能看一下最近的数据吗？我觉得有点慢，对吗？';
  vadDevice.audioChunks.push(speechFrame, speechFrame);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));

  for (let i = 0; i < 10; i += 1) vadDevice.audioChunks.push(dtxFrame); // 600ms < 650ms
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(endedReason, null, '600ms silence should stay active before 650ms complete threshold');

  vadDevice.audioChunks.push(dtxFrame, dtxFrame); // 720ms >= 650ms
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(endedReason, 'silence', '720ms silence on complete question must fast-cut');
  vad.stop();
});

test('xiaozhi-esp32 /ws v1 end-to-end: raw Opus downlink, auto-mode VAD -> WAV STT, and staged echo/stt_only/agent modes', async (t) => {
  const loudPcm = makePcm16Tone(6000, 960);
  const quietPcm = Buffer.alloc(960 * 2);
  const sttCalls = [];
  const ttsCalls = [];
  const hubTurns = [];

  const audioCodec = {
    async decodeOpusToPcm16(chunks) {
      // Marker byte 0x11 = speech, 0x00 = silence
      const hasSpeech = chunks.some((c) => c[1] === 0x11);
      return hasSpeech ? loudPcm : quietPcm;
    },
    async encodeAudioToOpus() {
      return [Buffer.from([0xf8, 0x01, 0x02]), Buffer.from([0xf8, 0x03, 0x04])];
    },
  };

  const speechProvider = {
    provider: 'hub',
    configured: true,
    async transcribe(wavBuf, opts) {
      sttCalls.push({ wavBuf: Buffer.from(wavBuf), contentType: opts?.contentType || '' });
      return { text: '你好小智', confidence: 0.99 };
    },
    async synthesize(text) {
      ttsCalls.push(text);
      return { audio: Buffer.from('ID3\x03fake-mp3-audio-bytes'), contentType: 'audio/mpeg' };
    },
  };

  const hubClient = {
    async uploadAttachment() {
      return { id: 'att_1' };
    },
    async sendTurn(sessionId, payload) {
      hubTurns.push({ sessionId, ...payload });
      return { turnId: 'turn_1' };
    },
    async waitForTurnReply() {
      return { status: 'completed', content: 'Hub Agent 回复成功。' };
    },
    async stopTurn() {},
  };

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-tok',
    controlToken: 'ctrl-tok',
    defaultSessionId: 's_test_01',
    speechProvider,
    hubClient,
    audioCodec,
    downlinkPacing: false,
    vad: { windowFrames: 2, minSpeechFrames: 2, silenceDurationMs: 240, inactivityTimeoutMs: 1500, noSpeechTimeoutMs: 3000 },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // 1. Connect xiaozhi-esp32 v1 client on /ws
  const dev = await connectWsClient({ port: addr.port, path: '/ws', token: 'dev-tok', deviceId: 'm5-stackchan' });
  t.after(() => dev.close());

  dev.sendJson({
    type: 'hello',
    version: 1,
    transport: 'websocket',
    audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 },
  });
  const hello = await dev.waitForJson((m) => m.type === 'hello');
  assert.equal(hello.version, 1);
  assert.equal(hello.audio_params.format, 'opus');

  // 2. Stage 1: Independent TTS downlink test via POST /control/speak BEFORE any uplink binary arrives
  const speakRes = await fetch(`${baseUrl}/control/speak`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ctrl-tok', 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '下行语音测试' }),
  });
  assert.equal(speakRes.status, 200);
  const speakBody = await speakRes.json();
  assert.equal(speakBody.ok, true);
  assert.equal(speakBody.sentPackets, 2);
  assert.equal(dev.binaryMessages.length, 2);
  // Raw Opus packets with NO 5-byte StackChan envelope
  assert.deepEqual(dev.binaryMessages[0], Buffer.from([0xf8, 0x01, 0x02]));
  assert.deepEqual(dev.binaryMessages[1], Buffer.from([0xf8, 0x03, 0x04]));

  // 3. Stage 2: Switch to 'echo' mode (STT + TTS loopback, bypasses Hub Agent)
  const modeRes = await fetch(`${baseUrl}/control/mode`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ctrl-tok', 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'echo' }),
  });
  assert.equal(modeRes.status, 200);
  assert.deepEqual((await modeRes.json()).modes, PIPELINE_MODES);

  dev.textMessages.length = 0;
  dev.binaryMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  // No StackChan ON_CAMERA binary frame should be sent to xiaozhi v1
  assert.equal(dev.binaryMessages.length, 0);

  // Stream raw Opus speech frames followed by silence frames (no explicit listen:stop!)
  dev.sendBinary(Buffer.alloc(32, 0x11));
  dev.sendBinary(Buffer.alloc(32, 0x11));
  await new Promise((r) => setTimeout(r, 30));
  dev.sendBinary(Buffer.alloc(32, 0x00));
  dev.sendBinary(Buffer.alloc(32, 0x00));
  dev.sendBinary(Buffer.alloc(32, 0x00));
  dev.sendBinary(Buffer.alloc(32, 0x00));

  // Server-side VAD triggers handleListenStop -> WAV STT -> Echo TTS (no Hub turn!)
  await dev.waitForJson((m) => m.type === 'stt' && m.text === '你好小智');
  // A late duplicate listen:stop after VAD already ended listening must NOT abort the in-flight turn or clobber lastVadReason
  dev.sendJson({ type: 'listen', state: 'stop' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('听到你说：你好小智'));
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  assert.equal(sttCalls.length, 1);
  assert.equal(isWavBuffer(sttCalls[0].wavBuf), true, 'STT must receive a valid RIFF/WAVE buffer');
  assert.equal(sttCalls[0].contentType, 'audio/wav; codecs=audio/pcm; samplerate=16000');
  assert.equal(hubTurns.length, 0, 'echo mode must not invoke Hub Agent');
  assert.equal(gateway.getStatus().connectedDevices[0].listening, false);
  assert.equal(gateway.getStatus().connectedDevices[0].lastVadReason, 'silence');

  // 4. Stage 3: Switch to 'stt_only' mode (STT only, no TTS, no Hub Agent)
  assert.equal(gateway.setPipelineMode('stt_only').ok, true);
  const ttsBeforeSttOnly = ttsCalls.length;
  dev.textMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  dev.sendBinary(Buffer.alloc(32, 0x11));
  dev.sendJson({ type: 'listen', state: 'stop' });
  await dev.waitForJson((m) => m.type === 'stt' && m.text === '你好小智');
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'neutral');
  assert.equal(ttsCalls.length, ttsBeforeSttOnly, 'stt_only must not invoke TTS');
  assert.equal(hubTurns.length, 0, 'stt_only must not invoke Hub Agent');

  // 5. Stage 4: Switch to 'agent' mode (full Hub Agent turn routing)
  assert.equal(gateway.setPipelineMode('agent').ok, true);
  dev.textMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  dev.sendBinary(Buffer.alloc(32, 0x11));
  dev.sendJson({ type: 'listen', state: 'stop' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('Hub Agent 回复成功'));
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(hubTurns.length, 1);
  assert.match(hubTurns[0].prompt, /\[StackChan 语音对话\]/);
  assert.ok(hubTurns[0].prompt.endsWith('你好小智'));

  // 6. Verify /stackChan/ws preserves 5-byte StackChan binary framing
  const scDev = await connectWsClient({ port: addr.port, path: '/stackChan/ws', token: 'dev-tok', deviceId: 'stackchan-v2' });
  t.after(() => scDev.close());
  scDev.sendJson({
    type: 'hello',
    version: 2,
    transport: 'websocket',
    audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 },
  });
  await scDev.waitForJson((m) => m.type === 'hello');
  await gateway.speak({ text: '框架兼容测试', deviceId: 'stackchan-v2' });
  await scDev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(scDev.binaryMessages.length, 2);
  const decoded0 = decodeStackChanFrame(scDev.binaryMessages[0]);
  assert.ok(decoded0);
  assert.equal(decoded0.msgType, STACKCHAN_MSG.OPUS);
  assert.deepEqual(decoded0.payload, Buffer.from([0xf8, 0x01, 0x02]));
});

test('auto mode stays listening after no_speech timeout with bounded pre-roll and captures subsequent far-field speech', async (t) => {
  // Far-field tone: amplitude 300 -> RMS ~212 (above new 180 default, below old 450 default)
  const farFieldPcm = makePcm16Tone(300, 960);
  const quietPcm = makePcm16Tone(20, 960);
  const farFieldRms = computePcm16Rms(farFieldPcm);
  assert.ok(farFieldRms >= 180 && farFieldRms < 450, `expected far-field RMS in [180, 450), got ${farFieldRms}`);

  const sttCalls = [];
  const audioCodec = {
    async decodeOpusToPcm16(chunks) {
      const hasSpeech = chunks.some((c) => c[1] === 0x22);
      return hasSpeech ? farFieldPcm : quietPcm;
    },
    async encodeAudioToOpus() {
      return [Buffer.from([0xf8, 0x05, 0x06])];
    },
  };
  const speechProvider = {
    provider: 'hub',
    configured: true,
    async transcribe(wavBuf) {
      sttCalls.push(wavBuf.length);
      return { text: '远场语音唤醒成功', confidence: 0.95 };
    },
    async synthesize() {
      return { audio: Buffer.from('ID3\x03fake-mp3'), contentType: 'audio/mpeg' };
    },
  };

  // Unit check: keepListeningOnNoSpeech trims audioChunks to preRollFrames and keeps VAD active
  const idleDevice = { audioFormat: 'opus', audioFrameDurationMs: 60, audioChunks: [], audioBytes: 0 };
  let noSpeechCount = 0;
  let speechEndReason = '';
  const unitVad = createAutoListenVad({
    device: idleDevice,
    audioCodec,
    windowFrames: 2,
    minSpeechFrames: 2,
    preRollFrames: 4,
    silenceDurationMs: 180,
    noSpeechTimeoutMs: 500,
    inactivityTimeoutMs: 2000,
    keepListeningOnNoSpeech: true,
    onNoSpeech: () => { noSpeechCount += 1; },
    onSpeechEnd: (reason) => { speechEndReason = reason; },
  });
  t.after(() => unitVad.stop());
  unitVad.start();

  // Stream 12 silent frames (exceeds preRollFrames=4)
  for (let i = 0; i < 12; i += 1) {
    const pkt = Buffer.alloc(32, 0x00);
    idleDevice.audioChunks.push(pkt);
    idleDevice.audioBytes += pkt.length;
    unitVad.onFrame();
  }
  await new Promise((r) => setTimeout(r, 600));
  assert.ok(noSpeechCount >= 1, 'onNoSpeech should fire after noSpeechTimeoutMs');
  assert.equal(unitVad.isActive(), true, 'VAD must remain active after no_speech in keepListeningOnNoSpeech mode');
  assert.equal(speechEndReason, '', 'onSpeechEnd must not fire on no_speech');
  assert.ok(idleDevice.audioChunks.length <= 4, `pre-roll must be bounded to <= 4 frames, got ${idleDevice.audioChunks.length}`);
  assert.equal(idleDevice.audioBytes, idleDevice.audioChunks.length * 32, 'audioBytes must stay in sync after pre-roll trim');

  // Gateway integration check: auto mode survives no_speech timeout and captures far-field speech using default 180 RMS threshold
  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-tok',
    controlToken: 'ctrl-tok',
    pipelineMode: 'echo',
    speechProvider,
    audioCodec,
    downlinkPacing: false,
    vad: { windowFrames: 2, minSpeechFrames: 2, preRollFrames: 4, silenceDurationMs: 180, noSpeechTimeoutMs: 500, inactivityTimeoutMs: 2000 },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const dev = await connectWsClient({ port: addr.port, path: '/ws', token: 'dev-tok', deviceId: 'm5-auto-idle' });
  t.after(() => dev.close());

  dev.sendJson({
    type: 'hello',
    version: 1,
    transport: 'websocket',
    audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 },
  });
  await dev.waitForJson((m) => m.type === 'hello');

  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');

  // Send 10 idle frames and wait past noSpeechTimeoutMs (500ms)
  for (let i = 0; i < 10; i += 1) {
    dev.sendBinary(Buffer.alloc(32, 0x00));
  }
  await new Promise((r) => setTimeout(r, 650));

  const healthDuringIdle = await (await fetch(`${baseUrl}/health`)).json();
  assert.equal(healthDuringIdle.connectedDevices[0].listening, true, 'device must remain listening after no_speech in auto mode');
  assert.equal(healthDuringIdle.connectedDevices[0].lastVadReason, 'no_speech');
  assert.equal(typeof healthDuringIdle.lastDiagnostics.lastVadRms, 'number');

  // Now send far-field speech frames (no new listen:start!) followed by silence
  dev.sendBinary(Buffer.alloc(32, 0x22));
  dev.sendBinary(Buffer.alloc(32, 0x22));
  await new Promise((r) => setTimeout(r, 40));
  dev.sendBinary(Buffer.alloc(32, 0x00));
  dev.sendBinary(Buffer.alloc(32, 0x00));
  dev.sendBinary(Buffer.alloc(32, 0x00));
  dev.sendBinary(Buffer.alloc(32, 0x00));

  await dev.waitForJson((m) => m.type === 'stt' && m.text === '远场语音唤醒成功');
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(sttCalls.length, 1);

  const healthAfterSpeech = await (await fetch(`${baseUrl}/health`)).json();
  assert.ok(healthAfterSpeech.lastDiagnostics.peakVadRms >= 180, `peakVadRms should reflect far-field speech, got ${healthAfterSpeech.lastDiagnostics.peakVadRms}`);
  assert.equal(healthAfterSpeech.lastDiagnostics.lastVadReason, 'silence');
});

test('auto mode resumes listening on empty STT transcript while explicit listen:stop stops listening', async (t) => {
  const speechPcm = makePcm16Tone(500, 960);
  const quietPcm = Buffer.alloc(960 * 2);
  let transcribeCount = 0;

  const audioCodec = {
    async decodeOpusToPcm16(chunks) {
      return chunks.some((c) => c[1] === 0x33) ? speechPcm : quietPcm;
    },
    async encodeAudioToOpus() {
      return [Buffer.from([0xf8, 0x07, 0x08])];
    },
  };
  const speechProvider = {
    provider: 'hub',
    configured: true,
    async transcribe() {
      transcribeCount += 1;
      // First trigger: false-positive ambient noise -> empty STT
      if (transcribeCount === 1) return { text: '', confidence: 0 };
      // Second trigger: real speech
      return { text: '第二次正常识别', confidence: 0.99 };
    },
    async synthesize() {
      return { audio: Buffer.from('ID3\x03fake-mp3'), contentType: 'audio/mpeg' };
    },
  };

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-tok',
    pipelineMode: 'echo',
    speechProvider,
    audioCodec,
    downlinkPacing: false,
    vad: { windowFrames: 2, minSpeechFrames: 2, silenceDurationMs: 180, noSpeechTimeoutMs: 3000, inactivityTimeoutMs: 2000 },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const dev = await connectWsClient({ port: addr.port, path: '/ws', token: 'dev-tok', deviceId: 'm5-empty-stt' });
  t.after(() => dev.close());

  dev.sendJson({
    type: 'hello',
    version: 1,
    transport: 'websocket',
    audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 },
  });
  await dev.waitForJson((m) => m.type === 'hello');

  // 1. Start auto listening and trigger ambient-noise false positive -> empty STT
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  dev.textMessages.length = 0;

  dev.sendBinary(Buffer.alloc(32, 0x33));
  dev.sendBinary(Buffer.alloc(32, 0x33));
  await new Promise((r) => setTimeout(r, 30));
  dev.sendBinary(Buffer.alloc(32, 0x00));
  dev.sendBinary(Buffer.alloc(32, 0x00));
  dev.sendBinary(Buffer.alloc(32, 0x00));
  dev.sendBinary(Buffer.alloc(32, 0x00));

  await dev.waitForJson((m) => m.type === 'stt' && m.text === '');
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  assert.equal(gateway.getStatus().connectedDevices[0].listening, true, 'auto mode must resume listening after empty STT');

  // 2. Without sending a new listen:start, send real speech -> should transcribe and reply
  dev.textMessages.length = 0;
  dev.sendBinary(Buffer.alloc(32, 0x33));
  dev.sendBinary(Buffer.alloc(32, 0x33));
  await new Promise((r) => setTimeout(r, 30));
  dev.sendBinary(Buffer.alloc(32, 0x00));
  dev.sendBinary(Buffer.alloc(32, 0x00));
  dev.sendBinary(Buffer.alloc(32, 0x00));
  dev.sendBinary(Buffer.alloc(32, 0x00));

  await dev.waitForJson((m) => m.type === 'stt' && m.text === '第二次正常识别');
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(transcribeCount, 2);

  // 3. Explicit listen:stop in auto mode stops listening without resuming
  dev.textMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  dev.sendJson({ type: 'listen', state: 'stop' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'neutral');
  assert.equal(gateway.getStatus().connectedDevices[0].listening, false, 'explicit listen:stop must stop listening in auto mode');
});
