import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import test from 'node:test';

import {
  isWavBuffer,
  transcodeAudioToOpusPackets,
  transcodeOpusPacketsToPcm16,
} from '../src/audioCodec.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { decodeStackChanFrame } from '../src/protocol.mjs';
import { wrapPcm16AsWav } from '../src/speech.mjs';
import { computePcm16Rms, DEFAULT_SPEECH_RMS_THRESHOLD } from '../src/vad.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';

const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
const SAMPLE_RATE = 16000;
const FRAME_MS = 60;
const SAMPLES_PER_FRAME = (SAMPLE_RATE * FRAME_MS) / 1000; // 960 samples = 1920 bytes PCM16

function hasRealFfmpeg() {
  const res = spawnSync(FFMPEG_BIN, ['-version'], { encoding: 'utf8', windowsHide: true });
  return !res.error && res.status === 0;
}

const FFMPEG_AVAILABLE = hasRealFfmpeg();
const REQUIRE_FFMPEG = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';

function ensureFfmpegOrSkip(t) {
  if (FFMPEG_AVAILABLE) return true;
  if (REQUIRE_FFMPEG) {
    assert.fail(`ffmpeg (${FFMPEG_BIN}) must be installed in CI for xiaozhi-esp32 integration tests.`);
  }
  t.skip(`ffmpeg (${FFMPEG_BIN}) is not installed in local environment`);
  return false;
}

/** Deterministic low-level ambient noise (amplitude <= 30, RMS ~17 << 180 threshold). */
function makeAmbientNoisePcm16(frameCount) {
  const totalSamples = frameCount * SAMPLES_PER_FRAME;
  const buf = Buffer.alloc(totalSamples * 2);
  let seed = 0x12345678;
  for (let i = 0; i < totalSamples; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const sample = Math.round((((seed >>> 16) / 65535) * 2 - 1) * 30);
    buf.writeInt16LE(sample, i * 2);
  }
  return buf;
}

/** Deterministic voiced speech-band signal (220Hz + 440Hz + 880Hz, RMS ~3100 >> 180 threshold). */
function makeSpeechPcm16(frameCount, amplitude = 5500) {
  const totalSamples = frameCount * SAMPLES_PER_FRAME;
  const buf = Buffer.alloc(totalSamples * 2);
  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / SAMPLE_RATE;
    const env = 0.7 + 0.3 * Math.sin(2 * Math.PI * 5 * t);
    const val = amplitude * env * (
      0.5 * Math.sin(2 * Math.PI * 220 * t)
      + 0.35 * Math.sin(2 * Math.PI * 440 * t)
      + 0.15 * Math.sin(2 * Math.PI * 880 * t)
    );
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(val))), i * 2);
  }
  return buf;
}

function makeSilencePcm16(frameCount) {
  return Buffer.alloc(frameCount * SAMPLES_PER_FRAME * 2);
}

async function encodePcm16ToOpusFrames(pcm16) {
  const wav = wrapPcm16AsWav(pcm16, { sampleRate: SAMPLE_RATE, channels: 1, bitsPerSample: 16 });
  const packets = await transcodeAudioToOpusPackets(wav, {
    sampleRate: SAMPLE_RATE,
    channels: 1,
    frameDurationMs: FRAME_MS,
    ffmpegBin: FFMPEG_BIN,
  });
  assert.ok(packets.length > 0, 'real ffmpeg must emit Opus packets');
  return packets;
}

function connectXiaozhiSimulator({ port, path = '/ws', token = '', deviceId = 'xiaozhi-sim-01' }) {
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
          async sendOpusFrames(frames, intervalMs = 15) {
            for (const frame of frames) {
              this.sendBinary(frame);
              if (intervalMs > 0) await new Promise((r) => setTimeout(r, intervalMs));
            }
          },
          waitForJson(pred, timeoutMs = 5000) {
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

async function waitForCondition(predicate, { timeoutMs = 5000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

test('real-ffmpeg xiaozhi simulator: ambient noise, speech+silence round-trip, long silence recovery, empty-STT, barge-in abort, and /health secret hygiene', async (t) => {
  if (!ensureFfmpegOrSkip(t)) return;

  // Synthesize deterministic real 60ms Opus fixtures via real ffmpeg
  const ambientFrames = await encodePcm16ToOpusFrames(makeAmbientNoisePcm16(18));
  const speechFrames = await encodePcm16ToOpusFrames(makeSpeechPcm16(10));
  const silenceFrames = await encodePcm16ToOpusFrames(makeSilencePcm16(18));
  const ttsReplyWav = wrapPcm16AsWav(makeSpeechPcm16(8, 4500), {
    sampleRate: SAMPLE_RATE,
    channels: 1,
    bitsPerSample: 16,
  });

  // Canary secrets that must NEVER leak into /health
  const CANARY_SECRETS = {
    deviceToken: 'SECRET_CANARY_DEVICE_TOKEN_9182',
    controlToken: 'SECRET_CANARY_CONTROL_TOKEN_9183',
    otaToken: 'SECRET_CANARY_OTA_TOKEN_9184',
    hostToken: 'SECRET_CANARY_HOST_TOKEN_9185',
    authHeader: 'Bearer SECRET_CANARY_AUTH_HEADER_9186',
    cookie: 'hub_session=SECRET_CANARY_COOKIE_9187',
  };

  const sttCalls = [];
  const hubTurns = [];
  const stopTurnCalls = [];
  let nextTranscripts = ['你好小智', '长静音后的语音', '   ', '空转写后恢复成功', '触发打断测试'];
  let slowTurnRelease = null;

  const speechProvider = {
    provider: 'hub',
    configured: true,
    async transcribe(wavBuf, opts) {
      const copy = Buffer.from(wavBuf);
      sttCalls.push({ wavBuf: copy, contentType: opts?.contentType || '' });
      const text = nextTranscripts.length > 0 ? nextTranscripts.shift() : '默认回复';
      return { text, confidence: 0.98 };
    },
    async synthesize() {
      return { audio: ttsReplyWav, contentType: 'audio/wav' };
    },
  };

  const hubClient = {
    async uploadAttachment() {
      return { id: 'att_sim_1' };
    },
    async sendTurn(sessionId, payload) {
      hubTurns.push({ sessionId, prompt: payload.prompt });
      return { turnId: `turn_${hubTurns.length}` };
    },
    async waitForTurnReply(sessionId, turnId, { signal } = {}) {
      const current = hubTurns.at(-1);
      if (current?.prompt === '触发打断测试') {
        await new Promise((resolve) => {
          slowTurnRelease = resolve;
          if (signal?.aborted) return resolve();
          signal?.addEventListener('abort', resolve, { once: true });
        });
        return { status: 'aborted', content: '' };
      }
      return { status: 'completed', content: `收到：${current?.prompt || ''}` };
    },
    async stopTurn(sessionId) {
      stopTurnCalls.push(sessionId);
      slowTurnRelease?.();
      return { ok: true };
    },
  };

  // Real gateway with NO mocked audioCodec — exercises real ffmpeg for VAD, uplink WAV, and downlink Opus
  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    ...CANARY_SECRETS,
    defaultSessionId: 's_sim_01',
    speechProvider,
    hubClient,
    downlinkPacing: false,
    vad: {
      windowFrames: 3,
      minSpeechFrames: 3,
      preRollFrames: 4,
      silenceDurationMs: 300,
      noSpeechTimeoutMs: 500,
      inactivityTimeoutMs: 2500,
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const dev = await connectXiaozhiSimulator({
    port: addr.port,
    path: '/ws',
    token: CANARY_SECRETS.deviceToken,
    deviceId: 'xiaozhi-real-ffmpeg',
  });
  t.after(() => dev.close());

  dev.sendJson({
    type: 'hello',
    version: 1,
    transport: 'websocket',
    audio_params: { format: 'opus', sample_rate: SAMPLE_RATE, channels: 1, frame_duration: FRAME_MS },
  });
  const hello = await dev.waitForJson((m) => m.type === 'hello');
  assert.equal(hello.version, 1);

  // --- Golden Case 1: Ambient low-level noise must NOT false-trigger STT ---
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'listening');

  await dev.sendOpusFrames(ambientFrames.slice(0, 12), 15);
  await waitForCondition(
    () => gateway.getStatus().connectedDevices[0]?.lastVadReason === 'no_speech',
    { timeoutMs: 3000, label: 'no_speech after ambient noise' },
  );

  assert.equal(sttCalls.length, 0, 'ambient low-level noise must NOT false-trigger STT');
  const healthAfterAmbient = await (await fetch(`${baseUrl}/health`)).json();
  assert.equal(healthAfterAmbient.connectedDevices[0].listening, true, 'auto mode must remain listening after ambient noise');
  assert.equal(healthAfterAmbient.connectedDevices[0].lastVadReason, 'no_speech');
  assert.ok(
    typeof healthAfterAmbient.lastDiagnostics.lastVadRms === 'number'
      && healthAfterAmbient.lastDiagnostics.lastVadRms < DEFAULT_SPEECH_RMS_THRESHOLD,
    `expected ambient RMS < ${DEFAULT_SPEECH_RMS_THRESHOLD}, got ${healthAfterAmbient.lastDiagnostics.lastVadRms}`,
  );

  // --- Golden Case 2: Normal speech + trailing silence (real ffmpeg Opus->WAV + raw 60ms Opus downlink) ---
  dev.textMessages.length = 0;
  dev.binaryMessages.length = 0;
  await dev.sendOpusFrames(speechFrames, 20);
  await new Promise((r) => setTimeout(r, 80));
  await dev.sendOpusFrames(silenceFrames, 20);

  await dev.waitForJson((m) => m.type === 'stt' && m.text === '你好小智');
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('收到：你好小智'));
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  assert.equal(sttCalls.length, 1);
  assert.equal(isWavBuffer(sttCalls[0].wavBuf), true, 'real ffmpeg uplink must produce valid RIFF/WAVE');
  assert.equal(sttCalls[0].wavBuf.readUInt32LE(24), SAMPLE_RATE);
  assert.equal(sttCalls[0].wavBuf.readUInt16LE(22), 1);
  const uplinkPcm = sttCalls[0].wavBuf.subarray(44);
  // Preserves leading audio (pre-roll + speech frames) with audible speech energy
  assert.ok(uplinkPcm.length >= 6 * SAMPLES_PER_FRAME * 2, `expected leading audio preserved, got ${uplinkPcm.length} PCM bytes`);
  assert.ok(computePcm16Rms(uplinkPcm) >= DEFAULT_SPEECH_RMS_THRESHOLD, 'decoded uplink PCM must contain audible speech');

  // Downlink raw 60ms Opus packets without 5-byte StackChan header
  assert.ok(dev.binaryMessages.length >= 4, `expected >= 4 raw Opus downlink packets, got ${dev.binaryMessages.length}`);
  assert.equal(decodeStackChanFrame(dev.binaryMessages[0]), null, 'xiaozhi v1 downlink must NOT use 5-byte StackChan frame envelope');
  const decodedDownlinkPcm = await transcodeOpusPacketsToPcm16(dev.binaryMessages, {
    sampleRate: SAMPLE_RATE,
    channels: 1,
    frameDurationMs: FRAME_MS,
    ffmpegBin: FFMPEG_BIN,
  });
  assert.ok(decodedDownlinkPcm.length > 0 && computePcm16Rms(decodedDownlinkPcm) > 100, 'downlink raw Opus packets must decode cleanly to audible PCM16');
  assert.equal(gateway.getStatus().connectedDevices[0].lastVadReason, 'silence');

  // --- Golden Case 3a: Long silence (> noSpeechTimeoutMs) followed by speech in mode: "auto" ---
  dev.textMessages.length = 0;
  dev.binaryMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'listening');

  // Send 18 ambient frames (> preRollFrames=4) and wait past noSpeechTimeoutMs
  await dev.sendOpusFrames(ambientFrames, 10);
  await waitForCondition(
    () => gateway.getStatus().connectedDevices[0]?.lastVadReason === 'no_speech',
    { timeoutMs: 3000, label: 'no_speech after long silence' },
  );

  const healthAfterLongSilence = await (await fetch(`${baseUrl}/health`)).json();
  assert.equal(healthAfterLongSilence.connectedDevices[0].listening, true, 'must NOT lock listening:false after long silence');
  assert.equal(healthAfterLongSilence.connectedDevices[0].lastVadReason, 'no_speech');

  // Now speak after long silence
  await dev.sendOpusFrames(speechFrames, 20);
  await new Promise((r) => setTimeout(r, 80));
  await dev.sendOpusFrames(silenceFrames, 20);
  await dev.waitForJson((m) => m.type === 'stt' && m.text === '长静音后的语音');
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  // Bounded pre-roll proof: 18 ambient frames were sent, but preRollFrames=4 trimmed old silence before speech
  const maxBoundedPcmBytes = (4 + speechFrames.length + silenceFrames.length + 3) * SAMPLES_PER_FRAME * 2;
  const secondWavPcmBytes = sttCalls[1].wavBuf.length - 44;
  assert.ok(
    secondWavPcmBytes <= maxBoundedPcmBytes,
    `pre-roll must stay bounded (got ${secondWavPcmBytes} bytes, limit ${maxBoundedPcmBytes})`,
  );

  // --- Golden Case 3b: Empty-STT recovery in mode: "auto" ---
  const hubTurnsBeforeEmpty = hubTurns.length;
  dev.textMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'listening');

  await dev.sendOpusFrames(speechFrames, 20);
  await new Promise((r) => setTimeout(r, 80));
  await dev.sendOpusFrames(silenceFrames, 20);
  // Wait deterministically for empty STT to complete and auto-listen to resume
  await waitForCondition(
    () => sttCalls.length >= 3 && gateway.getStatus().connectedDevices[0]?.listening === true,
    { timeoutMs: 5000, label: 'empty-STT recovery to resume auto listening' },
  );
  assert.equal(sttCalls.length, 3, 'empty STT should have been invoked');
  assert.equal(hubTurns.length, hubTurnsBeforeEmpty, 'empty STT must NOT dispatch a Hub turn');
  assert.equal(gateway.getStatus().connectedDevices[0].listening, true, 'empty STT must resume listening in auto mode');

  // Follow-up utterance succeeds without re-sending listen:start
  await dev.sendOpusFrames(speechFrames, 20);
  await new Promise((r) => setTimeout(r, 80));
  await dev.sendOpusFrames(silenceFrames, 20);
  await dev.waitForJson((m) => m.type === 'stt' && m.text === '空转写后恢复成功');
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  // --- Golden Case 3c: Barge-in abort ---
  dev.textMessages.length = 0;
  dev.binaryMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'listening');

  await dev.sendOpusFrames(speechFrames, 20);
  await new Promise((r) => setTimeout(r, 80));
  await dev.sendOpusFrames(silenceFrames, 20);
  await dev.waitForJson((m) => m.type === 'stt' && m.text === '触发打断测试');

  // Trigger barge-in abort while Hub turn is in-flight
  dev.sendJson({ type: 'abort', reason: 'wake_word_detected' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.ok(stopTurnCalls.includes('s_sim_01'), 'barge-in abort must call hubClient.stopTurn');
  assert.equal(dev.binaryMessages.length, 0, 'aborted turn must not stream stale TTS packets');

  // --- /health diagnostics & zero secret leakage ---
  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const healthText = await healthRes.text();
  const health = JSON.parse(healthText);
  assert.equal(health.ok, true);
  assert.equal(health.lastDiagnostics.lastSttText, '触发打断测试');
  assert.ok(health.lastDiagnostics.lastSttBytes > 44);
  assert.ok(health.lastDiagnostics.lastTtsPackets >= 4);
  assert.ok(typeof health.lastDiagnostics.peakVadRms === 'number' && health.lastDiagnostics.peakVadRms >= DEFAULT_SPEECH_RMS_THRESHOLD);

  for (const [name, secret] of Object.entries(CANARY_SECRETS)) {
    const rawSecret = secret.replace(/^Bearer\s+/, '').replace(/^hub_session=/, '');
    assert.equal(healthText.includes(rawSecret), false, `/health must never leak ${name}`);
  }
});
