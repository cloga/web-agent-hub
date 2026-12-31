import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  isWavBuffer,
  prepareUplinkWav,
  sendDownlinkAudio,
} from '../src/audioCodec.mjs';
import { createStackChanGateway, PIPELINE_MODES } from '../src/gateway.mjs';
import { createAsrAudioCapture } from '../src/asrAudioCapture.mjs';
import { createUplinkListenController } from '../src/continuationWatch.mjs';
import { createPlaybackBargeIn } from '../src/playbackBargeIn.mjs';
import { decodeStackChanFrame, STACKCHAN_MSG } from '../src/protocol.mjs';
import {
  computePcm16Rms,
  computeSemanticSilenceMs,
  createAutoListenVad,
  DEFAULT_MAX_UTTERANCE_MS,
  joinContinuationTranscript,
} from '../src/vad.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';

function makePcm16Tone(amplitude, sampleCount = 960) {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const val = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / 16000));
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return buf;
}

function connectWsClient({ port, path = '/ws', token = '', deviceId = 'xiaozhi-01', replyPing = false }) {
  return new Promise((resolve, reject) => {
    const qs = new URLSearchParams({ deviceId }).toString();
    const wsKey = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    const emitter = new EventEmitter();
    const textMessages = [];
    const binaryMessages = [];
    const pingPayloads = [];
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
        } else if (opcode === 0x9) {
          const copy = Buffer.from(payload);
          pingPayloads.push(copy);
          if (replyPing && !socket.destroyed && socket.writable) {
            socket.write(encodeWsFrame(0xa, copy, { masked: true }));
          }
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
          pingPayloads,
          sendJson(obj) {
            socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), { masked: true }));
          },
          sendBinary(buf) {
            socket.write(encodeWsFrame(0x2, buf, { masked: true }));
          },
          waitForJson(pred, timeoutMs = 10_000) {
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
    // Keep Node 22's test event loop ref'd while waiting on VAD's intentionally unref'd background timer.
    const keepAlive = setTimeout(() => {}, 2500);
    const vad = createAutoListenVad({
      device: silentDevice,
      noSpeechTimeoutMs: 500,
      inactivityTimeoutMs: 2000,
      onSpeechEnd: (reason) => {
        clearTimeout(keepAlive);
        resolve(reason);
      },
    });
    vad.start();
  });
  assert.equal(noSpeechReason, 'no_speech');
});

test('low-latency defaults: sendDownlinkAudio prebuffer=5 frames and createAutoListenVad silenceDurationMs=1100ms / maxUtteranceMs=60s', async () => {
  assert.equal(DEFAULT_MAX_UTTERANCE_MS, 60_000);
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

  // 2. Default VAD silenceDurationMs is 1100ms: 18 DTX frames (1080ms) stays active; +2 DTX frames (1200ms >= 1100ms) ends
  const loudPcm = makePcm16Tone(5000, 960);
  const vadDevice = { audioFormat: 'opus', audioSampleRate: 16000, audioChannels: 1, audioFrameDurationMs: 60, audioChunks: [] };
  const speechFrame = Buffer.alloc(40, 0xaa);
  const dtxFrame = Buffer.from([0xf8, 0x00, 0x01]);
  let endedReason = null;
  let endedMeta = null;
  const vad = createAutoListenVad({
    device: vadDevice,
    audioCodec: { decodeOpusToPcm16: async () => loudPcm },
    windowFrames: 2,
    minSpeechFrames: 2,
    noSpeechTimeoutMs: 5000,
    onSpeechEnd: (reason, meta) => { endedReason = reason; endedMeta = meta; },
  });
  vad.start();
  vadDevice.audioChunks.push(speechFrame, speechFrame);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(vad.hasSpeech(), true);

  // 18 frames = 1080ms < 1100ms -> still active
  for (let i = 0; i < 18; i += 1) vadDevice.audioChunks.push(dtxFrame);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(endedReason, null, '1080ms silence should not end before 1100ms default');

  // +2 frames = 1200ms >= 1100ms -> triggers 'silence'
  vadDevice.audioChunks.push(dtxFrame, dtxFrame);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(endedReason, 'silence', '1200ms silence should trigger 1100ms default');
  assert.equal(endedMeta?.silenceThresholdMs, 1100);
  vad.stop();
});

test('semantic endpointing protects long utterances, Chinese mid-sentence pauses, ASR partial lag, and fast-cuts short complete turns', async () => {
  // Short self-contained queries & acknowledgments fast-cut at 700ms
  assert.equal(computeSemanticSilenceMs('现在几点了？'), 700);
  assert.equal(computeSemanticSilenceMs('换成灿灿吧'), 700);
  assert.equal(computeSemanticSilenceMs('好的'), 700);
  assert.equal(computeSemanticSilenceMs('谢谢'), 700);
  // Short neutral queries use 1100ms base
  assert.equal(computeSemanticSilenceMs('帮我查一下天气'), 1100);
  assert.equal(computeSemanticSilenceMs('音量调到五十'), 1100);
  assert.equal(computeSemanticSilenceMs(''), 1100);
  // Real production cut-off regressions: dangling numerals, aspect '了', truncated '的+1字', fillers, stutters -> 2100ms
  assert.equal(computeSemanticSilenceMs('小明在一个袋子里摸了十'), 2100);
  assert.equal(computeSemanticSilenceMs('小明在一个袋子里摸了'), 2100);
  assert.equal(computeSemanticSilenceMs('你再给我。'), 2100);
  assert.equal(computeSemanticSilenceMs('你再给我。', { speechDurationMs: 3500 }), 2500);
  assert.equal(computeSemanticSilenceMs('帮我查一下。'), 2100);
  assert.equal(computeSemanticSilenceMs('好。'), 700);
  assert.equal(computeSemanticSilenceMs('不是，我的意思你你可能太长对话的频'), 2100);
  assert.equal(computeSemanticSilenceMs('嗯，怎么说呢'), 2100);
  assert.equal(computeSemanticSilenceMs('其实吧'), 2100);
  assert.equal(computeSemanticSilenceMs('就是啊'), 2100);
  assert.equal(computeSemanticSilenceMs('那明天 A 股的'), 2100);
  assert.equal(computeSemanticSilenceMs('我的意思是我觉得你现在想'), 2100);
  assert.equal(computeSemanticSilenceMs('但是那个我我'), 2100);
  assert.equal(computeSemanticSilenceMs('这个音色，'), 2100);
  // Multi-sentence / long turns: declarative period waits 1550ms (no 700ms fast-cut!), closing question hands off at 1100ms, dangling long clause waits 2500ms
  assert.equal(computeSemanticSilenceMs('我昨天去医院检查了一下，大夫说情况不太好。'), 1550);
  assert.equal(computeSemanticSilenceMs('你能看一下最近的数据吗？我觉得有点慢，对吗？'), 1100);
  assert.equal(computeSemanticSilenceMs('你能看一下最近的数据吗？我觉得'), 2500);
  assert.equal(computeSemanticSilenceMs('不是，我的意思你你可能太长对话的频', { speechDurationMs: 4240 }), 2500);
  assert.equal(computeSemanticSilenceMs('', { speechDurationMs: 3600 }), 1550);
  assert.equal(computeSemanticSilenceMs('补充一下背景。', { continuationMode: true }), 1550);

  // joinContinuationTranscript stitches CJK directly and spaces ASCII words
  assert.equal(
    joinContinuationTranscript('不是，我的意思你你可能太长对话的频', '率太高了，我还没说完'),
    '不是，我的意思你你可能太长对话的频率太高了，我还没说完',
  );
  assert.equal(joinContinuationTranscript('小明在一个袋子里摸了十', '个红球和五个白球'), '小明在一个袋子里摸了十个红球和五个白球');
  assert.equal(joinContinuationTranscript('tell me', 'more about it'), 'tell me more about it');

  // Live VAD integration: dangling long clause waits past 2040ms, then explicit closing question hands off cleanly at 1100ms,
  // and fresh ASR partial updates hold off premature silence cutoff during partialGraceMs.
  const loudPcm = makePcm16Tone(5000, 960);
  const vadDevice = { audioFormat: 'opus', audioSampleRate: 16000, audioChannels: 1, audioFrameDurationMs: 60, audioChunks: [] };
  const speechFrame = Buffer.alloc(40, 0xaa);
  const dtxFrame = Buffer.from([0xf8, 0x00, 0x01]);
  let partialText = '你能看一下最近的数据吗？我觉得';
  let fakeNow = 10_000;
  let partialUpdatedAt = 9_000;
  let endedReason = null;

  const vad = createAutoListenVad({
    device: vadDevice,
    audioCodec: { decodeOpusToPcm16: async () => loudPcm },
    getPartialTranscript: () => partialText,
    getPartialUpdatedAt: () => partialUpdatedAt,
    nowImpl: () => fakeNow,
    windowFrames: 2,
    minSpeechFrames: 2,
    noSpeechTimeoutMs: 5000,
    inactivityTimeoutMs: 3000,
    onSpeechEnd: (reason) => { endedReason = reason; },
  });
  vad.start();

  // Speech starts
  vadDevice.audioChunks.push(speechFrame, speechFrame);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(vad.hasSpeech(), true);

  // 34 DTX frames = 2040ms (< 2500ms long incomplete threshold) -> must NOT cut off dangling "我觉得"
  for (let i = 0; i < 34; i += 1) vadDevice.audioChunks.push(dtxFrame);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(endedReason, null, '2040ms pause on long dangling clause "我觉得" must not prematurely end');

  // User resumes speaking and finishes with a closing question -> threshold drops to 1100ms
  partialText = '你能看一下最近的数据吗？我觉得有点慢，对吗？';
  partialUpdatedAt = 9_950; // just updated 50ms ago (< 350ms partialGraceMs)
  vadDevice.audioChunks.push(speechFrame, speechFrame);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));

  // 20 DTX frames = 1200ms (>= 1100ms), but partial just updated 50ms ago -> partialGraceMs holds off cutoff!
  for (let i = 0; i < 20; i += 1) vadDevice.audioChunks.push(dtxFrame);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(endedReason, null, 'fresh ASR partial within 350ms grace window must hold off premature silence end');

  // Advance clock past partialGraceMs (400ms since last partial) + 2 more DTX frames -> ends cleanly
  fakeNow = 10_400;
  vadDevice.audioChunks.push(dtxFrame, dtxFrame);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(endedReason, 'silence', 'settled closing question should end cleanly after 1100ms');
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

test('auto mode aborts idle streaming ASR on no_speech and wakes fresh ASR with bounded pre-roll replay on real speech', async (t) => {
  const speechPcm = makePcm16Tone(500, 960);
  const quietPcm = Buffer.alloc(960 * 2);
  const sessions = [];

  const streamingAsrManager = {
    isAvailable: () => true,
    startSession(_device, { onPartial } = {}) {
      const rec = { chunks: [], aborted: false, finished: false };
      sessions.push(rec);
      return {
        backend: 'volcengine',
        pushChunk(c) { rec.chunks.push(c); },
        abort() { rec.aborted = true; },
        async finish() {
          rec.finished = true;
          onPartial?.('空闲重启后正常识别');
          return { ok: true, text: '空闲重启后正常识别', provider: 'volcengine-ws', usedStreaming: true };
        },
      };
    },
  };

  const audioCodec = {
    async decodeOpusToPcm16(chunks) {
      return chunks.some((c) => c[1] === 0x44) ? speechPcm : quietPcm;
    },
    async encodeAudioToOpus() {
      return [Buffer.from([0xf8, 0x09, 0x0a])];
    },
  };
  const speechProvider = {
    provider: 'hub',
    configured: true,
    getAsrProvider: () => 'volcengine',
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
    streamingAsrManager,
    downlinkPacing: false,
    vad: { windowFrames: 2, minSpeechFrames: 2, preRollFrames: 3, silenceDurationMs: 180, noSpeechTimeoutMs: 500, inactivityTimeoutMs: 2000 },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const dev = await connectWsClient({ port: addr.port, path: '/ws', token: 'dev-tok', deviceId: 'm5-idle-asr-reset' });
  t.after(() => dev.close());

  dev.sendJson({ type: 'hello', version: 1, transport: 'websocket', audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await dev.waitForJson((m) => m.type === 'hello');

  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  assert.equal(sessions.length, 1, 'initial ASR session starts on listen:start');

  // Stream idle frames past noSpeechTimeoutMs (500ms) -> idle ASR session MUST abort
  for (let i = 0; i < 8; i += 1) dev.sendBinary(Buffer.alloc(32, 0x00));
  await new Promise((r) => setTimeout(r, 620));
  assert.equal(sessions[0].aborted, true, 'idle ASR session must be aborted on no_speech to prevent stale buffer accumulation');

  // More silent frames during idle must NOT start a new ASR session
  dev.sendBinary(Buffer.alloc(32, 0x00));
  dev.sendBinary(Buffer.alloc(32, 0x00));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sessions.length, 1);

  // Real speech arrives -> fresh ASR session starts onSpeechStart, replays bounded pre-roll + speech frames, and transcribes cleanly
  dev.sendBinary(Buffer.alloc(32, 0x44));
  dev.sendBinary(Buffer.alloc(32, 0x44));
  await new Promise((r) => setTimeout(r, 40));
  for (let i = 0; i < 5; i += 1) dev.sendBinary(Buffer.alloc(32, 0x00));

  await dev.waitForJson((m) => m.type === 'stt' && m.text === '空闲重启后正常识别');
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(sessions.length, 2, 'fresh ASR session must wake when speech resumes');
  assert.equal(sessions[1].finished, true);
  assert.ok(sessions[1].chunks.length >= 2 && sessions[1].chunks.length <= 12, `replayed pre-roll + speech should be bounded, got ${sessions[1].chunks.length}`);
});

test('pre-TTS continuation capture rescues mid-thought pauses during LLM thinking, merges transcript, and recovers prefix on false-positive noise', async (t) => {
  const speechPcm = makePcm16Tone(4000, 960);
  const quietPcm = Buffer.alloc(960 * 2);
  const sentTurns = [];
  const stoppedSessions = [];
  const transcribeTexts = [
    '不是，我的意思你你可能太长对话的频',
    '率太高了，我还没说完',
    '小明在一个袋子里摸了十个球',
    '', // false-positive noise on continuation -> must recover saved prefix!
  ];
  let sttIdx = 0;
  let turn1Started = Promise.withResolvers();
  let turn3Started = Promise.withResolvers();

  const audioCodec = {
    async decodeOpusToPcm16(chunks) {
      return chunks.some((c) => c[1] === 0x55) ? speechPcm : quietPcm;
    },
    async encodeAudioToOpus() {
      return [Buffer.from([0xf8, 0x11, 0x12])];
    },
  };
  const speechProvider = {
    provider: 'hub',
    configured: true,
    async transcribe() {
      const text = transcribeTexts[sttIdx] ?? '';
      sttIdx += 1;
      return { text, confidence: text ? 0.96 : 0 };
    },
    async synthesize() {
      return { audio: Buffer.from('ID3\x03fake-mp3'), contentType: 'audio/mpeg' };
    },
  };
  const hubClient = {
    async sendTurn(sessionId, opts) {
      sentTurns.push({ sessionId, prompt: opts.prompt });
      if (sentTurns.length === 1) turn1Started.resolve();
      if (sentTurns.length === 3) turn3Started.resolve();
      return { turnId: `t_cont_${sentTurns.length}` };
    },
    async waitForTurnReply(_sessionId, turnId, { signal } = {}) {
      // Premature turns (#1 and #3) think slowly so user continuation arrives before tts:start
      const delayMs = (turnId === 't_cont_1' || turnId === 't_cont_3') ? 1500 : 20;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        signal?.addEventListener?.('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
      });
      return { status: 'completed', content: turnId === 't_cont_2' ? '收到，完整句子我听明白了。' : '好的，十个球我记住了。' };
    },
    async stopTurn(sessionId, opts) {
      stoppedSessions.push({ sessionId, opts });
    },
  };

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-tok',
    defaultSessionId: 's_cont_test',
    pipelineMode: 'agent',
    speechProvider,
    hubClient,
    audioCodec,
    streamingAsr: false,
    lanPresenceProbe: false,
    downlinkPacing: false,
    vad: { windowFrames: 2, minSpeechFrames: 2, silenceDurationMs: 180, noSpeechTimeoutMs: 5000, inactivityTimeoutMs: 3000 },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const dev = await connectWsClient({ port: addr.port, path: '/ws', token: 'dev-tok', deviceId: 'm5-continuation' });
  t.after(() => dev.close());

  dev.sendJson({ type: 'hello', version: 1, transport: 'websocket', audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await dev.waitForJson((m) => m.type === 'hello');

  // Case 1: User speaks Part 1 -> VAD cuts -> LLM #1 starts thinking -> user resumes Part 2 BEFORE tts:start!
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');

  // Part 1 speech + silence
  dev.sendBinary(Buffer.alloc(32, 0x55));
  dev.sendBinary(Buffer.alloc(32, 0x55));
  await new Promise((r) => setTimeout(r, 25));
  for (let i = 0; i < 4; i += 1) dev.sendBinary(Buffer.alloc(32, 0x00));

  await turn1Started.promise;
  // Premature TTS must NOT have started yet
  assert.equal(dev.textMessages.some((m) => m.type === 'tts' && m.state === 'start'), false);

  const waitForContinuations = async (expected, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && (gateway.getStatus().telemetry.continuations || 0) < expected) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok((gateway.getStatus().telemetry.continuations || 0) >= expected, `expected >=${expected} continuations`);
  };

  // User continues speaking Part 2 (4 speech frames >= minSpeechFrames=3 in continuationWatch)
  for (let i = 0; i < 4; i += 1) dev.sendBinary(Buffer.alloc(32, 0x55));
  await waitForContinuations(1);
  // Now user finishes Part 2 with silence (>= longUtterance threshold ~254ms -> 6 frames = 360ms)
  for (let i = 0; i < 8; i += 1) dev.sendBinary(Buffer.alloc(32, 0x00));

  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && String(m.text || '').includes('完整句子我听明白了'));
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  assert.equal(sentTurns.length, 2, 'premature turn #1 should be superseded by merged turn #2');
  assert.ok(sentTurns[1].prompt.includes('不是，我的意思你你可能太长对话的频率太高了，我还没说完'), `merged prompt mismatch: ${sentTurns[1].prompt}`);
  assert.ok(
    stoppedSessions.some((s) => s.sessionId === 's_cont_test' && s.opts?.reason === 'continuation_merge' && s.opts?.turnId === 't_cont_1'),
    `premature LLM turn must be cancelled via stopTurn with reason=continuation_merge and turnId=t_cont_1, got ${JSON.stringify(stoppedSessions)}`,
  );
  assert.equal(
    stoppedSessions.some((s) => !s.opts?.turnId),
    false,
    `continuation_merge must never send an unscoped session-wide stopTurn without turnId, got ${JSON.stringify(stoppedSessions)}`,
  );
  assert.equal(gateway.getStatus().telemetry.continuations, 1);
  assert.ok(gateway.getStatus().lastDiagnostics.lastContinuationAt);

  // Case 2: False-positive continuation sound whose STT is empty MUST recover saved prefix instead of dropping it
  dev.textMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  dev.sendBinary(Buffer.alloc(32, 0x55));
  dev.sendBinary(Buffer.alloc(32, 0x55));
  await new Promise((r) => setTimeout(r, 25));
  for (let i = 0; i < 4; i += 1) dev.sendBinary(Buffer.alloc(32, 0x00));

  await turn3Started.promise;
  // False-positive sound triggers continuation watch, followed by silence -> STT returns ''
  for (let i = 0; i < 4; i += 1) dev.sendBinary(Buffer.alloc(32, 0x55));
  await waitForContinuations(2);
  for (let i = 0; i < 8; i += 1) dev.sendBinary(Buffer.alloc(32, 0x00));

  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && String(m.text || '').includes('十个球我记住了'));
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(sentTurns.length, 4);
  assert.ok(sentTurns[3].prompt.includes('小明在一个袋子里摸了十个球'), 'saved prefix must never be dropped on empty continuation STT');
});

test('pre-TTS continuation capture during in-flight STT merges raw audio into a single Hub turn', async (t) => {
  const speechPcm = makePcm16Tone(4000, 960);
  const quietPcm = Buffer.alloc(960 * 2);
  const sentTurns = [];
  const wavSizes = [];
  let firstSttEntered = Promise.withResolvers();
  let releaseFirstStt = Promise.withResolvers();
  let sttCalls = 0;

  const audioCodec = {
    async decodeOpusToPcm16(chunks) {
      return chunks.some((c) => c[1] === 0x66) ? speechPcm : quietPcm;
    },
    async encodeAudioToOpus() {
      return [Buffer.from([0xf8, 0x21, 0x22])];
    },
  };
  const speechProvider = {
    provider: 'hub',
    configured: true,
    async transcribe(wavBuf) {
      sttCalls += 1;
      wavSizes.push(wavBuf.length);
      if (sttCalls === 1) {
        firstSttEntered.resolve();
        await releaseFirstStt.promise;
        return { text: '被中止的半句', confidence: 0.9 };
      }
      return { text: '一整段完整合并后的长语音', confidence: 0.98 };
    },
    async synthesize() {
      return { audio: Buffer.from('ID3\x03fake-mp3'), contentType: 'audio/mpeg' };
    },
  };
  const hubClient = {
    async sendTurn(sessionId, opts) {
      sentTurns.push({ sessionId, prompt: opts.prompt });
      return { turnId: `t_raw_${sentTurns.length}` };
    },
    async waitForTurnReply() {
      return { status: 'completed', content: '一次到位，没抢话。' };
    },
    async stopTurn() {},
  };

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-tok',
    defaultSessionId: 's_raw_merge',
    pipelineMode: 'agent',
    speechProvider,
    hubClient,
    audioCodec,
    streamingAsr: false,
    lanPresenceProbe: false,
    downlinkPacing: false,
    vad: { windowFrames: 2, minSpeechFrames: 2, silenceDurationMs: 180, noSpeechTimeoutMs: 5000, inactivityTimeoutMs: 3000 },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const dev = await connectWsClient({ port: addr.port, path: '/ws', token: 'dev-tok', deviceId: 'm5-raw-merge' });
  t.after(() => dev.close());

  dev.sendJson({ type: 'hello', version: 1, transport: 'websocket', audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await dev.waitForJson((m) => m.type === 'hello');

  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');

  // Part 1 triggers VAD -> enters slow STT #1
  dev.sendBinary(Buffer.alloc(32, 0x66));
  dev.sendBinary(Buffer.alloc(32, 0x66));
  await new Promise((r) => setTimeout(r, 25));
  for (let i = 0; i < 4; i += 1) dev.sendBinary(Buffer.alloc(32, 0x00));
  await firstSttEntered.promise;

  // User resumes speaking WHILE STT #1 is still in flight
  for (let i = 0; i < 4; i += 1) dev.sendBinary(Buffer.alloc(32, 0x66));
  const contDeadline = Date.now() + 3000;
  while (Date.now() < contDeadline && (gateway.getStatus().telemetry.continuations || 0) < 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok((gateway.getStatus().telemetry.continuations || 0) >= 1, 'expected continuation watch to trigger while STT #1 is in flight');
  releaseFirstStt.resolve();
  for (let i = 0; i < 8; i += 1) dev.sendBinary(Buffer.alloc(32, 0x00));

  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && String(m.text || '').includes('一次到位'));
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  assert.equal(sentTurns.length, 1, 'Hub must receive ONLY ONE turn when user continues before STT completes');
  assert.ok(sentTurns[0].prompt.includes('一整段完整合并后的长语音'));
  assert.ok(wavSizes.length === 2 && wavSizes[1] >= wavSizes[0], 'second STT must include merged raw audio from Part 1 + Part 2');
});

test('continuation regression guards: initialSpeechDetected preserves raw prefix & prevents prefix stranding, >500-frame duration budget, watch ownership, and idle Volcengine stop', async (t) => {
  // 1. initialSpeechDetected + initialCheckedIndex preserves diluted rawPrefixChunks (never calls trimPreRoll)
  //    and triggers silence end on subsequent silence even without re-detecting speech on carriedChunks.
  const quietPcm = Buffer.alloc(960 * 2);
  const loudPcm = makePcm16Tone(4000, 960);
  const rawPrefixChunks = Array.from({ length: 55 }, () => Buffer.alloc(32, 0x01)); // 20 speech + 35 silence frames
  const carriedChunks = Array.from({ length: 6 }, () => Buffer.alloc(32, 0x02));
  const contDevice = {
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    audioChunks: [...rawPrefixChunks, ...carriedChunks],
    audioBytes: 61 * 32,
  };
  let endedReason = null;
  let noSpeechFired = 0;
  const contVad = createAutoListenVad({
    device: contDevice,
    audioCodec: { decodeOpusToPcm16: async () => quietPcm },
    windowFrames: 2,
    minSpeechFrames: 2,
    silenceDurationMs: 180,
    continuationMode: true,
    initialSpeechDetected: true,
    initialCheckedIndex: contDevice.audioChunks.length,
    initialSpeechDurationMs: 3660,
    keepListeningOnNoSpeech: true,
    noSpeechTimeoutMs: 500,
    inactivityTimeoutMs: 2000,
    onNoSpeech: () => { noSpeechFired += 1; },
    onSpeechEnd: (reason) => { endedReason = reason; },
  });
  contVad.start();
  assert.equal(contVad.hasSpeech(), true);
  // Push only silent frames -> rawPrefixChunks must remain intact and VAD must end via 'silence' (never strand!)
  for (let i = 0; i < 6; i += 1) contDevice.audioChunks.push(Buffer.from([0xf8, 0x00, 0x01]));
  contVad.onFrame();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(endedReason, 'silence', 'continued VAD must end on subsequent silence without stranding savedPrefix');
  assert.equal(noSpeechFired, 0);
  assert.equal(contDevice.audioChunks.length, 67, 'historical rawPrefixChunks + carriedChunks must never be spliced by trimPreRoll');
  contVad.stop();

  // Explicit keepListeningOnNoSpeech: false is honored even when onNoSpeech is supplied
  const stopOnNoSpeechDevice = { audioFormat: 'opus', audioSampleRate: 16000, audioChannels: 1, audioFrameDurationMs: 60, audioChunks: [] };
  let explicitNoSpeechEnd = null;
  const nonKeepAliveVad = createAutoListenVad({
    device: stopOnNoSpeechDevice,
    audioCodec: { decodeOpusToPcm16: async () => quietPcm },
    keepListeningOnNoSpeech: false,
    noSpeechTimeoutMs: 500,
    inactivityTimeoutMs: 2000,
    onNoSpeech: () => {},
    onSpeechEnd: (r) => { explicitNoSpeechEnd = r; },
  });
  nonKeepAliveVad.start();
  await new Promise((r) => setTimeout(r, 560));
  assert.equal(explicitNoSpeechEnd, 'no_speech');
  nonKeepAliveVad.stop();

  // 2. Duration/byte budget allows >500 frames within 60s maxUtteranceMs (e.g., 700 x 60ms = 42s)
  //    and protects against silent rawPrefix drop when over 60s budget; watch ownership prevents stale stop.
  const uplinkCtrl = createUplinkListenController({
    audioCodec: { decodeOpusToPcm16: async () => loudPcm },
    audioFrontend: { createVadSession: () => null, preprocessChunkPcm16: (p) => p },
    streamingAsr: { isAvailable: () => false },
    vad: { windowFrames: 2, minSpeechFrames: 2, silenceDurationMs: 180, maxUtteranceMs: 60_000 },
    maxAudioBytesPerUtterance: 4 * 1024 * 1024,
    captureCameraOnListen: false,
    supportsStackChanFrames: () => false,
    getHardwareCtrl: () => ({ setFeedbackState() {} }),
    stage: { updateSubtitle() {} },
    sessionRouter: { getActiveSession: () => null },
    lastDiagnostics: { peakVadRms: null },
    onVadSpeechEnd: () => {},
  });
  const devMock = {
    id: 'm5-budget',
    mode: 'auto',
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    audioChunks: [],
    audioBytes: 0,
    conn: { readyState: 'open', sendJson() {}, sendBinary() {} },
  };
  const chunks700 = Array.from({ length: 700 }, () => Buffer.alloc(32, 0x05));
  const smallCarried = Array.from({ length: 4 }, () => Buffer.alloc(32, 0x06));
  const planWithin60s = uplinkCtrl.computePreSttMergePlan(devMock, { rawPrefixChunks: chunks700, carriedChunks: smallCarried });
  assert.equal(planWithin60s.withinRawBudget, true, '704 x 60ms (42.24s) must stay within 60s raw merge budget');
  assert.equal(planWithin60s.canProceed, true);

  const chunksOver60s = Array.from({ length: 1050 }, () => Buffer.alloc(32, 0x05)); // 63s > 60s
  const planOverNoFallback = uplinkCtrl.computePreSttMergePlan(devMock, { rawPrefixChunks: chunksOver60s, carriedChunks: smallCarried });
  assert.equal(planOverNoFallback.withinRawBudget, false);
  assert.equal(planOverNoFallback.canProceed, false, 'must refuse aborting/dropping >60s raw prefix when no partial fallback exists');

  const planOverWithFallback = uplinkCtrl.computePreSttMergePlan(devMock, {
    rawPrefixChunks: chunksOver60s,
    carriedChunks: smallCarried,
    fallbackPrefixText: '前面已经识别出的完整长句',
  });
  assert.equal(planOverWithFallback.withinRawBudget, false);
  assert.equal(planOverWithFallback.canProceed, true, 'may proceed via partial fallback when over raw budget');

  // Chained continuation over budget: resumeContinuationListening must prefer fallbackPrefixText over stale prefixText
  const resumedOverWithFallback = uplinkCtrl.resumeContinuationListening(devMock, {
    rawPrefixChunks: chunksOver60s,
    carriedChunks: smallCarried,
    prefixText: '第一段',
    fallbackPrefixText: '第一段第二段六十秒的话',
    priorAudioMs: 63_000,
  });
  assert.equal(resumedOverWithFallback, true);
  assert.equal(devMock.continuationPrefix, '第一段第二段六十秒的话', 'over-budget fallback must preserve full segment partial over stale savedPrefix');
  assert.equal(devMock.audioChunks.length, smallCarried.length);
  uplinkCtrl.stopDeviceVad(devMock);
  uplinkCtrl.resetContinuationState(devMock);

  // Chained continuation over budget with NO new segment partial (only stale savedPrefix): must refuse abort/drop
  const refusedOverNoSegPartial = uplinkCtrl.resumeContinuationListening(devMock, {
    rawPrefixChunks: chunksOver60s,
    carriedChunks: smallCarried,
    prefixText: '第一段',
    fallbackPrefixText: '',
    priorAudioMs: 63_000,
  });
  assert.equal(refusedOverNoSegPartial, false, 'must refuse over-budget pre-STT continuation when current segment has no new partial');

  // End-to-end chained continuation over budget via gatewayAsrTurn: when Segment 2 exceeds maxUtteranceMs
  // and has no new streaming partial beyond savedPrefix, in-flight STT #2 must NOT be aborted or dropped.
  const chainedTurns = [];
  let seg2SttEntered = Promise.withResolvers();
  let releaseSeg2Stt = Promise.withResolvers();
  let seg1TurnStarted = Promise.withResolvers();
  let chainSttCall = 0;
  const chainGateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-chain',
    defaultSessionId: 's_chain_budget',
    pipelineMode: 'agent',
    speechProvider: {
      provider: 'hub',
      configured: true,
      async transcribe() {
        chainSttCall += 1;
        if (chainSttCall === 1) return { text: '第一段内容', confidence: 0.96 };
        seg2SttEntered.resolve();
        await releaseSeg2Stt.promise;
        return { text: '第二段超预算完整音频', confidence: 0.97 };
      },
      async synthesize() {
        return { audio: Buffer.from('ID3\x03fake-mp3'), contentType: 'audio/mpeg' };
      },
    },
    hubClient: {
      async sendTurn(sessionId, opts) {
        chainedTurns.push({ sessionId, prompt: opts.prompt });
        if (chainedTurns.length === 1) seg1TurnStarted.resolve();
        return { turnId: `t_chain_${chainedTurns.length}` };
      },
      async waitForTurnReply(_sessionId, turnId, { signal } = {}) {
        const delayMs = turnId === 't_chain_1' ? 1500 : 20;
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, delayMs);
          signal?.addEventListener?.('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
        });
        return { status: 'completed', content: '完整收到两段内容。' };
      },
      async stopTurn() {},
    },
    audioCodec: {
      decodeOpusToPcm16: async (chunks) => (chunks.some((c) => c[1] === 0x88) ? loudPcm : quietPcm),
      encodeAudioToOpus: async () => [Buffer.from([0xf8, 0x41, 0x42])],
    },
    streamingAsr: false,
    lanPresenceProbe: false,
    downlinkPacing: false,
    // Set 1000ms maxUtteranceMs so Segment 2 (20 frames x 60ms = 1200ms) cleanly exceeds raw merge budget
    vad: { windowFrames: 2, minSpeechFrames: 2, silenceDurationMs: 180, maxUtteranceMs: 1000, noSpeechTimeoutMs: 5000, inactivityTimeoutMs: 3000 },
  });
  const chainAddr = await chainGateway.start();
  t.after(() => chainGateway.stop());
  const chainDev = await connectWsClient({ port: chainAddr.port, path: '/ws', token: 'dev-chain', deviceId: 'm5-chain-budget' });
  t.after(() => chainDev.close());
  chainDev.sendJson({ type: 'hello', version: 1, transport: 'websocket', audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await chainDev.waitForJson((m) => m.type === 'hello');
  chainDev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await chainDev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');

  // Segment 1 -> Turn #1 starts thinking -> user continues (sets savedPrefix='第一段内容', lastPartialTranscript='第一段内容')
  chainDev.sendBinary(Buffer.alloc(32, 0x88));
  chainDev.sendBinary(Buffer.alloc(32, 0x88));
  await new Promise((r) => setTimeout(r, 25));
  for (let i = 0; i < 4; i += 1) chainDev.sendBinary(Buffer.alloc(32, 0x00));
  await seg1TurnStarted.promise;

  // Trigger continuation #1 -> enters listening for Segment 2
  for (let i = 0; i < 4; i += 1) chainDev.sendBinary(Buffer.alloc(32, 0x88));
  const chainContDeadline = Date.now() + 3000;
  while (Date.now() < chainContDeadline && (chainGateway.getStatus().telemetry.continuations || 0) < 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok((chainGateway.getStatus().telemetry.continuations || 0) >= 1, 'expected continuation #1 to trigger');
  // Send 14 speech frames + 6 silence frames (total 24 frames x 60ms = 1440ms > 1000ms maxUtteranceMs) -> enters slow STT #2
  for (let i = 0; i < 14; i += 1) chainDev.sendBinary(Buffer.alloc(32, 0x88));
  await new Promise((r) => setTimeout(r, 25));
  for (let i = 0; i < 8; i += 1) chainDev.sendBinary(Buffer.alloc(32, 0x00));
  await seg2SttEntered.promise;

  // While STT #2 is in flight (with rawChunks > maxUtteranceMs and NO new streaming partial beyond savedPrefix),
  // send more speech frames -> onContinued MUST skip aborting STT #2 so Segment 2 audio is NOT dropped!
  for (let i = 0; i < 4; i += 1) chainDev.sendBinary(Buffer.alloc(32, 0x88));
  await new Promise((r) => setTimeout(r, 40));
  releaseSeg2Stt.resolve();

  await chainDev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && String(m.text || '').includes('完整收到两段内容'));
  await chainDev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(chainedTurns.length, 2);
  assert.ok(chainedTurns[1].prompt.includes('第一段内容第二段超预算完整音频'), `Segment 2 must not be dropped when over budget without partial: ${chainedTurns[1].prompt}`);

  // Watch ownership: Turn #1 stale watch handle must NOT stop Turn #2 active watch
  const watch1 = uplinkCtrl.startContinuationWatch(devMock, { onContinued: () => {} });
  const watch2 = uplinkCtrl.startContinuationWatch(devMock, { onContinued: () => {} });
  assert.ok(watch1 && watch2 && watch1 !== watch2);
  assert.equal(devMock.continuationWatch, watch2);
  uplinkCtrl.stopContinuationWatch(devMock, watch1);
  assert.equal(devMock.continuationWatch, watch2, 'stale watch1 stop must NOT disarm newer watch2');
  assert.equal(watch2.active, true);
  uplinkCtrl.stopContinuationWatch(devMock, watch2);
  assert.equal(devMock.continuationWatch, null);

  // 3. Idle Volcengine auto-mode: no_speech defers ASR -> explicit listen:stop while idle causes ZERO STREAMING_ASR_UNAVAILABLE errors,
  //    and short pre-window speech frames followed by listen:stop cleanly wake a deferred Volcengine session.
  const volcSessions = [];
  const streamingAsrManager = {
    isAvailable: () => true,
    startSession() {
      const rec = { chunks: [], aborted: false, finished: false };
      volcSessions.push(rec);
      return {
        backend: 'volcengine',
        pushChunk(c) { rec.chunks.push(c); },
        abort() { rec.aborted = true; },
        async finish() {
          rec.finished = true;
          return { ok: true, text: '延迟唤醒短句成功', provider: 'volcengine-ws', usedStreaming: true };
        },
      };
    },
  };
  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-tok',
    pipelineMode: 'echo',
    speechProvider: {
      provider: 'hub',
      configured: true,
      getAsrProvider: () => 'volcengine',
      async synthesize() {
        return { audio: Buffer.from('ID3\x03fake-mp3'), contentType: 'audio/mpeg' };
      },
    },
    audioCodec: {
      decodeOpusToPcm16: async (chunks) => (chunks.some((c) => c[1] === 0x77) ? loudPcm : quietPcm),
      encodeAudioToOpus: async () => [Buffer.from([0xf8, 0x31, 0x32])],
    },
    streamingAsrManager,
    lanPresenceProbe: false,
    downlinkPacing: false,
    vad: { windowFrames: 5, minSpeechFrames: 2, preRollFrames: 4, silenceDurationMs: 180, noSpeechTimeoutMs: 500, inactivityTimeoutMs: 3000 },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const dev = await connectWsClient({ port: addr.port, path: '/ws', token: 'dev-tok', deviceId: 'm5-idle-volc' });
  t.after(() => dev.close());
  dev.sendJson({ type: 'hello', version: 1, transport: 'websocket', audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await dev.waitForJson((m) => m.type === 'hello');

  // Sub-case A: idle no_speech -> explicit listen:stop with 0 new frames -> ZERO sttErrors!
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  for (let i = 0; i < 6; i += 1) dev.sendBinary(Buffer.alloc(32, 0x00));
  await new Promise((r) => setTimeout(r, 620));
  assert.equal(volcSessions[0].aborted, true);

  dev.sendJson({ type: 'listen', state: 'stop' });
  await dev.waitForJson((m) => m.type === 'stt' && m.text === '');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(gateway.getStatus().telemetry.sttErrors, 0, 'idle listen:stop after no_speech must NOT trigger STREAMING_ASR_UNAVAILABLE');
  assert.equal(gateway.getStatus().lastDiagnostics.lastError, '');

  // Sub-case B: idle no_speech -> 3 frames (< windowFrames=5) + explicit listen:stop -> wakes deferred Volcengine ASR cleanly!
  dev.textMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  for (let i = 0; i < 6; i += 1) dev.sendBinary(Buffer.alloc(32, 0x00));
  await new Promise((r) => setTimeout(r, 620));
  const sessionsBeforeWake = volcSessions.length;
  for (let i = 0; i < 3; i += 1) dev.sendBinary(Buffer.alloc(32, 0x77));
  await new Promise((r) => setTimeout(r, 30));
  dev.sendJson({ type: 'listen', state: 'stop' });
  await dev.waitForJson((m) => m.type === 'stt' && m.text === '延迟唤醒短句成功');
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(volcSessions.length, sessionsBeforeWake + 1, 'deferred Volcengine session must wake for pre-window frames on listen:stop');
  assert.equal(gateway.getStatus().telemetry.sttErrors, 0);
});

test('inactivity VAD runs parallel WS probeAlive: aborts dead half-open turns cleanly and completes live PONG turns', async (t) => {
  const speechPcm = makePcm16Tone(4000, 960);
  const quietPcm = Buffer.alloc(960 * 2);
  let failStt = false;
  const hubTurns = [];
  const ttsCalls = [];
  const probeWarnings = [];

  const audioCodec = {
    async decodeOpusToPcm16(chunks) {
      return chunks.some((c) => c[1] === 0x66) ? speechPcm : quietPcm;
    },
    async encodeAudioToOpus() {
      return [Buffer.from([0xf8, 0x21, 0x22])];
    },
  };
  const speechProvider = {
    provider: 'hub',
    configured: true,
    async transcribe() {
      if (failStt) throw new Error('simulated transient stt error');
      return { text: '先进芯片制造商', confidence: 0.96 };
    },
    async synthesize(text) {
      ttsCalls.push(text);
      return { audio: Buffer.from('ID3\x03fake-mp3'), contentType: 'audio/mpeg' };
    },
  };
  const hubClient = {
    async sendTurn(sessionId, payload) {
      hubTurns.push({ sessionId, ...payload });
      return { turnId: `turn_${hubTurns.length}` };
    },
    async waitForTurnReply() {
      return { status: 'completed', content: '全球先进的芯片制造商主要有台积电。' };
    },
    async stopTurn() {},
  };

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-tok',
    defaultSessionId: 's_liveness',
    pipelineMode: 'agent',
    speechProvider,
    hubClient,
    audioCodec,
    lanPresenceProbe: false,
    downlinkPacing: false,
    inactivityProbeTimeoutMs: 400,
    logger: { info() {}, log() {}, warn(msg) { probeWarnings.push(msg); } },
    vad: { windowFrames: 2, minSpeechFrames: 2, silenceDurationMs: 2000, noSpeechTimeoutMs: 5000, inactivityTimeoutMs: 1300 },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  // Case A: Dead half-open socket (replyPing: false) -> inactivity probe times out -> 0 Hub turns, 0 TTS, socket closed
  const deadDev = await connectWsClient({ port: addr.port, path: '/ws', token: 'dev-tok', deviceId: 'm5-dead-1', replyPing: false });
  t.after(() => deadDev.close());
  deadDev.sendJson({ type: 'hello', version: 1, transport: 'websocket', audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await deadDev.waitForJson((m) => m.type === 'hello');
  deadDev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await deadDev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  deadDev.sendBinary(Buffer.alloc(32, 0x66));
  deadDev.sendBinary(Buffer.alloc(32, 0x66));

  const deadDeadline = Date.now() + 5000;
  while (gateway.getStatus().connectedDevices.length > 0 && Date.now() < deadDeadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(gateway.getStatus().connectedDevices.length, 0, 'dead half-open socket must be closed by liveness probe');
  assert.equal(deadDev.pingPayloads.length, 3, 'the dead link must exhaust all three attempts');
  assert.equal(gateway.getDiagnostics().hardwareHealth.lastDisconnect.reason, 'Liveness probe timeout');
  assert.equal(hubTurns.length, 0, 'dead socket must NOT dispatch Hub turn');
  assert.equal(ttsCalls.length, 0, 'dead socket must NOT blind-synthesize TTS');
  assert.equal(gateway.getStatus().telemetry.sttErrors, 0);
  assert.match(probeWarnings.find((msg) => msg.includes('Aborting inactivity turn')) ?? '',
    /lastRxAgeMs=\d+ lastPongAgeMs=- probeTimeoutMs=400 probeAttempts=3/);

  // Case B: Dead half-open socket when STT throws -> must still await probe and skip error TTS / sttErrors
  failStt = true;
  const deadSttErrDev = await connectWsClient({ port: addr.port, path: '/ws', token: 'dev-tok', deviceId: 'm5-dead-2', replyPing: false });
  t.after(() => deadSttErrDev.close());
  deadSttErrDev.sendJson({ type: 'hello', version: 1, transport: 'websocket', audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await deadSttErrDev.waitForJson((m) => m.type === 'hello');
  deadSttErrDev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await deadSttErrDev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  deadSttErrDev.sendBinary(Buffer.alloc(32, 0x66));
  deadSttErrDev.sendBinary(Buffer.alloc(32, 0x66));

  const dead2Deadline = Date.now() + 5000;
  while (gateway.getStatus().connectedDevices.length > 0 && Date.now() < dead2Deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(gateway.getStatus().connectedDevices.length, 0);
  assert.equal(ttsCalls.length, 0, 'must NOT blind-speak STT error message into dead socket');
  assert.equal(gateway.getStatus().telemetry.sttErrors, 0, 'dead socket disconnect must not inflate sttErrors');
  failStt = false;

  // Case C: Live socket (replyPing: true) -> inactivity probe receives PONG -> Hub turn + TTS succeed normally
  const liveDev = await connectWsClient({ port: addr.port, path: '/ws', token: 'dev-tok', deviceId: 'm5-live', replyPing: true });
  t.after(() => liveDev.close());
  liveDev.sendJson({ type: 'hello', version: 1, transport: 'websocket', audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await liveDev.waitForJson((m) => m.type === 'hello');
  liveDev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await liveDev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  liveDev.sendBinary(Buffer.alloc(32, 0x66));
  liveDev.sendBinary(Buffer.alloc(32, 0x66));

  await liveDev.waitForJson((m) => m.type === 'stt' && m.text === '先进芯片制造商');
  await liveDev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('台积电'));
  await liveDev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.ok(liveDev.pingPayloads.length >= 1, 'live inactivity turn must still run probeAlive PING');
  assert.equal(hubTurns.length, 1);
  assert.equal(ttsCalls.length, 1);
  assert.equal(gateway.getStatus().connectedDevices.length, 1);
});

test('playback without negotiated device AEC ignores open-speaker uplink but honors an explicit stop', () => {
  const commands = [];
  const telemetry = {}, lastDiagnostics = {}, warnings = [];
  const detector = createPlaybackBargeIn({
    telemetry, lastDiagnostics, logger: { warn: (line) => warnings.push(line) },
    audioFrontend: { createVadSession() { assert.fail('Unverified playback must not initialize a speech detector'); } },
    onSpeech() { assert.fail('Unverified playback must not trigger a voice interruption'); },
  });
  const device = { mode: 'realtime', conn: { readyState: 'open', sendJson: (message) => commands.push(message) } };
  detector.start(device);
  assert.equal(detector.push(device, makePcm16Tone(2000)), true);
  assert.equal(detector.push(device, makePcm16Tone(2000)), true);
  assert.equal(telemetry.playbackSuppressedFrames, 2);
  assert.equal(telemetry.playbackSuppressedEvents, 1);
  assert.equal(lastDiagnostics.lastPlaybackSuppressedReason, 'device_aec_unavailable');
  assert.ok(lastDiagnostics.lastPlaybackSuppressedAt);
  assert.equal(warnings.length, 1);
  detector.interrupt(device, null);
  assert.deepEqual(commands, [{ type: 'tts', state: 'stop' }]);
});

test('realtime VAD reacquires dialog focus after a reply without a new listen:start', async (t) => {
  const quiet = Buffer.alloc(1920);
  const speech = makePcm16Tone(2200);
  const game = {
    gameId: 'ww_realtime_focus', phase: 'day_discuss', round: 1, revision: 1,
    isHumanTurn: false, seats: [], speeches: [], channels: { public: [] },
  };
  const gateway = createStackChanGateway({
    host: '127.0.0.1', port: 0, defaultSessionId: 's_realtime_focus',
    lanPresenceProbe: false, streamingAsr: false, captureCameraOnListen: false,
    downlinkPacing: false, thinkingCue: false, toolCue: false, voicePromptHint: false,
    vad: { windowFrames: 2, minSpeechFrames: 2, silenceDurationMs: 180, completeSilenceMs: 180, inactivityTimeoutMs: 2500 },
    audioCodec: {
      async decodeOpusToPcm16(chunks) {
        return Buffer.concat(chunks.map((chunk) => chunk[0] === 0x55 ? speech : quiet));
      },
      async encodeAudioToOpus() { return [Buffer.from([0xf8, 0x77])]; },
    },
    speechProvider: {
      configured: true,
      async transcribe() { return { text: '这是下一句提问', confidence: 1 }; },
      async synthesize() { return { audio: Buffer.from('ID3\x03reply') }; },
    },
    hubClient: {
      async sendTurn(_sessionId, { prompt }) { return { turnId: prompt }; },
      async waitForTurnReply(_sessionId, turnId) { return { status: 'completed', content: `回答：${turnId}` }; },
    },
    werewolfClient: { async getGame() { return game; } },
    werewolfPollIntervalMs: 60_000,
  });
  const { port } = await gateway.start();
  t.after(() => gateway.stop());
  const ws = await connectWsClient({ port });
  t.after(() => ws.close());
  ws.sendJson({ type: 'hello', version: 1, audio_params: { format: 'opus', frame_duration: 60 } });
  await ws.waitForJson((msg) => msg.type === 'hello');
  assert.equal((await gateway.bindWerewolf(game.gameId, { autoStep: false, seedExisting: true })).ok, true);
  ws.sendJson({ type: 'listen', state: 'start', mode: 'realtime' });
  ws.sendJson({ type: 'listen', state: 'stop', text: '第一句提问' });
  await ws.waitForJson((msg) => msg.type === 'tts' && msg.state === 'stop' && !gateway.getWerewolfState().focusPaused);
  assert.equal(gateway.getStatus().connectedDevices[0].listening, true);

  const waitForVad = async (predicate) => {
    const deadline = Date.now() + 1000;
    while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(predicate(), 'expected VAD window to be evaluated');
  };
  for (let i = 0; i < 2; i++) ws.sendBinary(Buffer.alloc(32, 0x11));
  await waitForVad(() => gateway.getStatus().lastDiagnostics.lastVadRms === 0);
  assert.equal(gateway.getWerewolfState().focusPaused, false, 'quiet open uplink must leave content in foreground');
  for (let i = 0; i < 2; i++) ws.sendBinary(Buffer.alloc(32, 0x55));
  await waitForVad(() => gateway.getStatus().lastDiagnostics.lastVadRms > 1000);
  assert.equal(gateway.getWerewolfState().focusPaused, true, 'qualified speech must preempt content before endpointing');

  for (let i = 0; i < 6; i++) ws.sendBinary(Buffer.alloc(32, 0x11));
  await ws.waitForJson((msg) => msg.type === 'stt' && msg.text === '这是下一句提问');
  await ws.waitForJson((msg) => msg.type === 'tts' && msg.state === 'sentence_start' && msg.text.includes('这是下一句提问'));
  await ws.waitForJson((msg) => msg.type === 'tts' && msg.state === 'stop' && !gateway.getWerewolfState().focusPaused);
  assert.equal(gateway.getStatus().connectedDevices[0].listening, true, 'content and passive realtime capture can resume after dialog');
});

test('realtime WebSocket barge-in: reject weak or brief playback bleed, flush old frames, and replay a separate utterance', async (t) => {
    const turns = [];
    const stops = [];
    const oldReply = Promise.withResolvers();
    const firstSubscription = Promise.withResolvers();
    const nextTurn = Promise.withResolvers();
    const diagnosticTrace = Promise.withResolvers();
    const directory = process.platform === 'win32' ? null : await mkdtemp(join(tmpdir(), 'stackchan-playback-capture-'));
    if (directory) t.after(() => rm(directory, { recursive: true, force: true }));
    const capture = directory && createAsrAudioCapture({ directory: join(directory, 'audio') });
    let transcribed = null;
    const quiet = makePcm16Tone(100);
    const beforeOptIn = makePcm16Tone(85);
    const human = makePcm16Tone(2200);
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const gateway = createStackChanGateway({
      port: 0, defaultSessionId: 's_duplex', captureCameraOnListen: false, streamingAsr: false,
      controlToken: 'capture-test', asrAudioCapture: capture,
      turnTrace: { record: (entry) => { if (entry.turnId === 't_duplex_2') diagnosticTrace.resolve(entry); } },
      lanPresenceProbe: false, voicePromptHint: false, toolCue: false, thinkingCue: false, downlinkPrebufferFrames: 1,
      vad: { windowFrames: 2, minSpeechFrames: 2, silenceDurationMs: 180, completeSilenceMs: 180, inactivityTimeoutMs: 800 },
      speechProvider: {
        configured: true,
        async synthesize() { return { audio: Buffer.from('ID3\x03reply') }; },
        async transcribe(wav) { transcribed = wav; return { text: '这是新的一句话', confidence: 1 }; },
      },
      audioCodec: {
        async encodeAudioToOpus() { return Array.from({ length: 55 }, () => Buffer.from([0xf8, 0x77])); },
        async decodeOpusToPcm16(chunks) {
          if (chunks.some((chunk) => chunk[0] === 0x22)) throw new Error('corrupted Opus');
          return Buffer.concat(chunks.map((chunk) => chunk[0] === 0x55 ? human : chunk[0] === 0x12 ? beforeOptIn : quiet));
        },
      },
      hubClient: {
        async sendTurn(sessionId, { prompt }) {
          const turn = { sessionId, prompt, turnId: `t_duplex_${turns.length + 1}` };
          turns.push(turn);
          if (turns.length === 2) nextTurn.resolve(turn);
          return turn;
        },
        async subscribeTurnDeltas(_sid, turnId, { onDelta }) {
          if (turnId === 't_duplex_1') firstSubscription.resolve(onDelta);
          return { close() {} };
        },
        async waitForTurnReply(_sid, turnId) {
          if (turnId === 't_duplex_1') return oldReply.promise; // Deliberately ignore cancellation to exercise stale completion.
          return { status: 'completed', content: '[SILENT]' };
        },
        async stopTurn(sessionId, options) {
          stops.push({ sessionId, ...options });
          throw new Error('test cancellation transport failure');
        },
      },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    });
    const { port } = await gateway.start();
    t.after(async () => { oldReply.resolve({ status: 'completed', content: '' }); await gateway.stop(); });
    const ws = await connectWsClient({ port });
    t.after(() => ws.close());
    ws.sendJson({
      type: 'hello', version: 1, features: { stackchan_barge_in: true },
      audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 },
    });
    await ws.waitForJson((msg) => msg.type === 'hello');
    ws.sendJson({ type: 'listen', state: 'start', mode: 'realtime' });
    ws.sendJson({ type: 'listen', state: 'stop', text: '请播报上一条' });
    const delta = await firstSubscription.promise;
    delta({ delta: '这是助手先前正在流式播报的一句足够长的话。' });
    await ws.waitForJson((msg) => msg.type === 'tts' && msg.state === 'sentence_start');

    ws.sendJson({ type: 'listen', state: 'start', mode: 'realtime' });
    for (const tag of [0x22, 0x11, 0x55, 0x11]) {
      const count = tag === 0x55 ? 2 : 6;
      for (let i = 0; i < count; i++) ws.sendBinary(Buffer.alloc(32, tag));
      await wait(40);
    }
    assert.equal(stops.length, 0, 'decode failure, residual echo, and a short spike cannot interrupt playback');
    assert.equal(ws.textMessages.some((msg) => msg.interrupt), false);
    if (capture) {
      ws.sendBinary(Buffer.alloc(32, 0x12));
      ws.sendBinary(Buffer.alloc(32, 0x12));
      await wait(40);
      const response = await fetch(`http://127.0.0.1:${port}/control/asr-capture`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer capture-test' },
        body: JSON.stringify({ enabled: true }),
      });
      assert.equal(response.status, 200);
    }

    const onset = Date.now();
    const interrupted = ws.waitForJson((msg) => msg.type === 'tts' && msg.state === 'stop' && msg.interrupt, 1000);
    for (let i = 0; i < 6; i++) {
      ws.sendBinary(Buffer.alloc(32, 0x55));
      if (i < 5) await wait(60);
    }
    await interrupted;
    assert.ok(Date.now() - onset < 1000);
    assert.ok(ws.binaryMessages.length > 0, 'old audio was playing before interruption');
    const oldFrames = ws.binaryMessages.length;
    oldReply.resolve({ status: 'completed', content: '过期回复不应播出。' });
    delta({ delta: '迟到流式内容也不应播出。' });
    ws.sendJson({ type: 'listen', state: 'start', mode: 'realtime' }); // A firmware acknowledgement must not reset pre-roll.
    await wait(80);
    assert.equal(ws.binaryMessages.length, oldFrames, 'the interrupted playback must send no more audio');
    for (let i = 0; i < 6; i++) ws.sendBinary(Buffer.alloc(32, 0x11));
    const turn = await Promise.race([nextTurn.promise, wait(1500).then(() => null)]);
    assert.deepEqual(turn, { sessionId: 's_duplex', turnId: 't_duplex_2', prompt: '这是新的一句话' });
    assert.ok(transcribed?.length >= 6 * human.length, 'ASR must receive the speech captured before playback stopped');
    assert.deepEqual(stops, [{ sessionId: 's_duplex', reason: 'voice_barge_in', turnId: 't_duplex_1' }]);
    const stats = gateway.getStatus().telemetry;
    assert.equal(stats.bargeIns, 1);
    assert.ok(stats.lastBargeInStopMs > 0 && stats.lastBargeInStopMs < 1000);
    assert.equal(stats.stopTurnFailureRate, 1);
    assert.equal(ws.textMessages.some((msg) => String(msg.text || '').includes('过期回复')), false);
    if (capture) {
      const trace = await Promise.race([diagnosticTrace.promise, wait(2000).then(() => null)]);
      assert.ok(trace, 'the interrupting turn must finish');
      assert.ok(trace.audio?.captureId, 'live opt-in during TTS must capture the interrupting turn');
      await capture.flush();
      const folder = join(directory, 'audio');
      assert.deepEqual(await readdir(folder), [trace.audio.captureId]);
      const pcm = (await readFile(join(folder, trace.audio.captureId, 'raw.wav'))).subarray(44);
      assert.ok(pcm.includes(human));
      assert.equal(pcm.includes(beforeOptIn), false);
    }
});

test('thinking-phase continuation gates distant audio and distinguishes firmware reassertion from cue suppression', async (t) => {
  const { DEFAULT_AUTO_LISTEN_SUPPRESS_MS } = await import('../src/thinkingCue.mjs');
  const { loadConfigFromEnv } = await import('../src/index.mjs');
  assert.equal(DEFAULT_AUTO_LISTEN_SUPPRESS_MS, 120);
  const envCfg = loadConfigFromEnv({
    STACKCHAN_CONTINUATION_RMS_THRESHOLD: '310',
    STACKCHAN_CONTINUATION_MIN_SPEECH_FRAMES: '8',
    STACKCHAN_CONTINUATION_IGNORE_FRAMES: '4',
  });
  assert.equal(envCfg.vad.continuationRmsThreshold, 310);
  assert.equal(envCfg.vad.continuationMinSpeechFrames, 8);
  assert.equal(envCfg.vad.continuationIgnoreFrames, 4);

  // 1. Dual Silero + RMS gate and sustained speech without discarding the onset.
  const quietTvPcm = makePcm16Tone(120, 960);   // RMS ~85 < 270 (distant TV speech)
  const closeVoicePcm = makePcm16Tone(2000, 960); // RMS ~1414 >= 270 (close speaker)
  const mockAudioFrontend = {
    preprocessChunkPcm16: (pcm) => pcm,
    createVadSession: () => ({
      backend: 'silero-onnx',
      acceptPcm16: () => ({ isSpeech: true, anySpeech: true, trailingSilenceMs: 0 }),
      reset() {},
      release() {},
    }),
  };
  const audioCodec = {
    async decodeOpusToPcm16(chunks) {
      return chunks.some((c) => c[0] === 0xaa) ? closeVoicePcm : quietTvPcm;
    },
    async encodeAudioToOpus() { return [Buffer.from([0xf8, 0x01, 0x02])]; },
  };
  const uplink = createUplinkListenController({
    audioCodec,
    audioFrontend: mockAudioFrontend,
    streamingAsr: { isAvailable: () => false },
    vad: null,
    continuationCaptureEnabled: true,
    supportsStackChanFrames: () => false,
    getHardwareCtrl: () => ({ setFeedbackState() {} }),
    stage: { updateSubtitle() {} },
    sessionRouter: { getActiveSession: () => ({ sessionId: 's_1' }) },
    lastDiagnostics: {},
    logger: { info() {}, warn() {} },
  });

  const dev = {
    id: 'm5-anti-interrupt',
    mode: 'auto',
    listening: false,
    conn: { readyState: 'open' },
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    audioChunks: [],
    audioBytes: 0,
    continuationCount: 0,
  };
  const continuedEvents = [];
  uplink.startContinuationWatch(dev, { onContinued: (carried) => continuedEvents.push(carried) });

  // Case A: Distant TV voices (Silero=true, RMS ~85 < 270) for 15 frames MUST NEVER trigger continuation!
  for (let i = 0; i < 15; i += 1) uplink.pushUplinkAudio(dev, Buffer.alloc(32, 0x11));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(continuedEvents.length, 0, 'distant TV speech below RMS floor must not trigger continuation even when Silero returns true');

  // Two short loud windows alone are not enough.
  uplink.startContinuationWatch(dev, { onContinued: (carried) => continuedEvents.push(carried) });
  for (let i = 0; i < 6; i += 1) uplink.pushUplinkAudio(dev, Buffer.alloc(32, 0xaa));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(continuedEvents.length, 0, 'six high-energy frames do not meet the sustained speech floor');

  // Case C: 3 more sustained close-voice frames (total 9 evaluated >= 7 -> 540ms continuous speech) DOES trigger cleanly and carries all 9 speech frames!
  for (let i = 0; i < 3; i += 1) uplink.pushUplinkAudio(dev, Buffer.alloc(32, 0xaa));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(continuedEvents.length, 1, 'sustained close-range speech (>= 540ms) must trigger continuation');
  assert.equal(continuedEvents[0].length, 9, 'preRollFrames must preserve all 9 carried speech frames without clipping');

  // 2. Post-VAD listen:start reasserts the open uplink; only actual cue audio can arm cue-tail suppression.
  const quietPcm = Buffer.alloc(960 * 2);
  let stopTurnCalls = 0;
  let releaseTurn = Promise.withResolvers();
  let turnStarted = Promise.withResolvers();
  const gw = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-tok',
    defaultSessionId: 's_postvad',
    pipelineMode: 'agent',
    speechProvider: {
      provider: 'hub',
      configured: true,
      async transcribe() { return { text: '今天天气怎么样', confidence: 0.96 }; },
      async synthesize() { return { audio: Buffer.from('ID3\x03fake-mp3'), contentType: 'audio/mpeg' }; },
    },
    hubClient: {
      async sendTurn() { turnStarted.resolve(); return { turnId: 't_postvad_1' }; },
      async waitForTurnReply(_sid, _tid, { signal } = {}) {
        await new Promise((resolve, reject) => {
          releaseTurn.promise.then(resolve);
          signal?.addEventListener?.('abort', () => reject(new Error('aborted')), { once: true });
        });
        return { status: 'completed', content: '今天晴天二十度。' };
      },
      async stopTurn() { stopTurnCalls += 1; },
    },
    audioCodec: {
      async decodeOpusToPcm16(chunks) { return chunks.some((c) => c[1] === 0x55) ? closeVoicePcm : quietPcm; },
      async encodeAudioToOpus() { return [Buffer.from([0xf8, 0x05, 0x06])]; },
    },
    streamingAsr: false,
    lanPresenceProbe: false,
    downlinkPacing: false,
    vad: { windowFrames: 2, minSpeechFrames: 2, silenceDurationMs: 180, noSpeechTimeoutMs: 5000, inactivityTimeoutMs: 3000 },
  });
  const addr = await gw.start();
  t.after(() => gw.stop());

  const ws = await connectWsClient({ port: addr.port, path: '/ws', token: 'dev-tok', deviceId: 'm5-postvad' });
  t.after(() => ws.close());
  ws.sendJson({ type: 'hello', version: 1, transport: 'websocket', audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await ws.waitForJson((m) => m.type === 'hello');
  ws.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await ws.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');
  ws.sendBinary(Buffer.alloc(32, 0x55));
  ws.sendBinary(Buffer.alloc(32, 0x55));
  await new Promise((r) => setTimeout(r, 25));
  for (let i = 0; i < 4; i += 1) ws.sendBinary(Buffer.alloc(32, 0x00));
  await turnStarted.promise;

  // Immediate firmware auto listen:start bounce-back right after server-side VAD cut -> ignored, turn stays alive!
  ws.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(stopTurnCalls, 0, 'post-VAD auto listen:start bounce-back must NOT abort live turn');
  assert.equal(gw.getStatus().telemetry.postCueSuppressed, 0);

  // Explicit abort still cancels immediately
  ws.sendJson({ type: 'abort', reason: 'wake_word_detected' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(stopTurnCalls, 1, 'explicit abort must still cancel turn immediately');
});

