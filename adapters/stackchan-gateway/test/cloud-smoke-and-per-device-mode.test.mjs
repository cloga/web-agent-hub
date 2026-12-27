import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createStackChanGateway } from '../src/gateway.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';
import { runCloudSmokeTest } from '../scripts/smoke-cloud.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SMOKE_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'smoke-cloud.mjs');

function makePcm16Tone(amplitude, sampleCount = 960) {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const val = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / 16000));
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return buf;
}

function connectWsClient({ port, path: wsPath = '/ws', token = '', deviceId = 'real-device', pipelineMode = '' }) {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({ deviceId });
    if (pipelineMode) params.set('pipelineMode', pipelineMode);
    const wsKey = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    const emitter = new EventEmitter();
    const textMessages = [];
    const binaryMessages = [];
    let upgraded = false;
    let closeInfo = null;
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
        } else if (opcode === 0x8) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
          closeInfo = { code, reason };
          emitter.emit('close', closeInfo);
          socket.end();
        }
      }
    };

    socket.on('connect', () => {
      const headers = [
        `GET ${wsPath}?${params.toString()} HTTP/1.1`,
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
          waitForJson(pred, timeoutMs = 4000) {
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
          waitForClose(timeoutMs = 3000) {
            if (closeInfo) return Promise.resolve(closeInfo);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                emitter.off('close', onClose);
                rej(new Error('Timed out waiting for WS close'));
              }, timeoutMs);
              const onClose = (info) => {
                clearTimeout(timer);
                emitter.off('close', onClose);
                res(info);
              };
              emitter.on('close', onClose);
            });
          },
          destroyAbruptly() {
            socket.destroy();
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

function createMockAudioCodec() {
  return {
    decodeOpusToPcm16: async (chunks) => {
      const hasSpeech = chunks.some((c) => c.length > 8);
      return hasSpeech ? makePcm16Tone(4500, 960 * chunks.length) : Buffer.alloc(960 * 2);
    },
    encodeAudioToOpus: async () => [
      Buffer.from([0xf8, 0x11, 0x22]),
      Buffer.from([0xf8, 0x33, 0x44]),
      Buffer.from([0xf8, 0x55, 0x66]),
    ],
  };
}

test('Per-device pipelineMode isolation keeps real device in agent mode while smoke devices run echo/stt_only and cleans up on disconnect', async (t) => {
  const hubTurns = [];
  const speechProvider = {
    configured: true,
    getProvider: () => 'mock-cloud',
    getVoice: () => 'zh-CN-XiaoxiaoNeural',
    async transcribe() {
      return { text: '云端烟雾测试' };
    },
    async synthesize(text) {
      return { audio: Buffer.from(`ID3\x03mock-tts:${text}`) };
    },
  };
  const hubClient = {
    async uploadAttachment() { return { id: 'att-1' }; },
    async sendTurn(sessionId, { prompt }) {
      hubTurns.push({ sessionId, prompt });
      return { turnId: `turn-${hubTurns.length}` };
    },
    async waitForTurnReply() {
      return { status: 'completed', content: '来自 Hub Agent 的真实回复' };
    },
    async stopTurn() { return { ok: true }; },
  };

  const gw = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-secret-token',
    controlToken: 'ctrl-secret-token',
    defaultSessionId: 's_live_prod',
    pipelineMode: 'agent',
    speechProvider,
    hubClient,
    audioCodec: createMockAudioCodec(),
    downlinkPacing: false,
    vad: { windowFrames: 2, minSpeechFrames: 2, silenceDurationMs: 120, inactivityTimeoutMs: 800 },
  });
  const addr = await gw.start();
  t.after(async () => { await gw.stop(); });
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // 1. Connect real physical StackChan (no override) + smoke device in per-device echo mode (authenticated via controlToken)
  const realDev = await connectWsClient({ port: addr.port, token: 'dev-secret-token', deviceId: 'stackchan-real-01' });
  t.after(() => realDev.close());
  realDev.sendJson({ type: 'hello', version: 1, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await realDev.waitForJson((m) => m.type === 'hello');

  const smokeEcho = await connectWsClient({
    port: addr.port,
    token: 'ctrl-secret-token',
    deviceId: 'smoke-echo-01',
    pipelineMode: 'echo',
  });
  t.after(() => smokeEcho.close());
  smokeEcho.sendJson({ type: 'hello', version: 1, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await smokeEcho.waitForJson((m) => m.type === 'hello');

  // Verify /health exposes secret-free per-device mode info while global pipelineMode stays 'agent'
  const health1 = await (await fetch(`${baseUrl}/health`)).json();
  assert.equal(health1.pipelineMode, 'agent');
  const realInfo = health1.connectedDevices.find((d) => d.deviceId === 'stackchan-real-01');
  const smokeInfo = health1.connectedDevices.find((d) => d.deviceId === 'smoke-echo-01');
  assert.equal(realInfo.pipelineMode, 'agent');
  assert.equal(realInfo.pipelineModeOverride, null);
  assert.equal(smokeInfo.pipelineMode, 'echo');
  assert.equal(smokeInfo.pipelineModeOverride, 'echo');
  assert.equal(JSON.stringify(health1).includes('dev-secret-token'), false);
  assert.equal(JSON.stringify(health1).includes('ctrl-secret-token'), false);

  // 2. Smoke device runs echo turn: gets STT + TTS downlink, zero Hub turns, Companion Stage untouched
  const stageBefore = gw.getStageState();
  smokeEcho.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  smokeEcho.sendBinary(Buffer.alloc(40, 0x78));
  smokeEcho.sendJson({ type: 'listen', state: 'stop' });
  const smokeStt = await smokeEcho.waitForJson((m) => m.type === 'stt');
  assert.equal(smokeStt.text, '云端烟雾测试');
  const smokeTtsStop = await smokeEcho.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(smokeTtsStop.state, 'stop');
  assert.equal(smokeEcho.binaryMessages.length, 3);
  assert.equal(hubTurns.length, 0);
  assert.deepEqual(gw.getStageState().subtitle, stageBefore.subtitle);

  // 3. Meanwhile real device runs normal agent turn -> routed to Hub Agent!
  realDev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  realDev.sendBinary(Buffer.alloc(40, 0x78));
  realDev.sendJson({ type: 'listen', state: 'stop' });
  await realDev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(hubTurns.length, 1);
  assert.equal(hubTurns[0].sessionId, 's_live_prod');
  assert.match(hubTurns[0].prompt, /\[StackChan 语音对话\]/);
  assert.ok(hubTurns[0].prompt.endsWith('云端烟雾测试'));

  // 4. Control API per-device override switches smoke device to stt_only without touching global mode
  const ctrlRes = await fetch(`${baseUrl}/control/mode`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ctrl-secret-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: 'smoke-echo-01', mode: 'stt_only' }),
  });
  assert.equal(ctrlRes.status, 200);
  const ctrlBody = await ctrlRes.json();
  assert.equal(ctrlBody.ok, true);
  assert.equal(ctrlBody.mode, 'stt_only');
  assert.equal(ctrlBody.globalPipelineMode, 'agent');
  assert.equal(gw.getPipelineMode(), 'agent');

  const prevBinCount = smokeEcho.binaryMessages.length;
  smokeEcho.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  smokeEcho.sendBinary(Buffer.alloc(40, 0x78));
  smokeEcho.sendJson({ type: 'listen', state: 'stop' });
  await smokeEcho.waitForJson((m) => m.type === 'llm' && m.emotion === 'neutral');
  assert.equal(smokeEcho.binaryMessages.length, prevBinCount);
  assert.equal(hubTurns.length, 1);

  // 5. Abrupt disconnect cleans up per-device override; reconnecting same deviceId inherits global 'agent'
  smokeEcho.destroyAbruptly();
  for (let i = 0; i < 40; i += 1) {
    const st = gw.getStatus();
    if (!st.connectedDevices.some((d) => d.deviceId === 'smoke-echo-01')) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(gw.getStatus().connectedDevices.some((d) => d.deviceId === 'smoke-echo-01'), false);
  assert.equal(gw.getPipelineMode(), 'agent');

  const reconnected = await connectWsClient({ port: addr.port, token: 'dev-secret-token', deviceId: 'smoke-echo-01' });
  t.after(() => reconnected.close());
  const reconnectedEntry = gw.getStatus().connectedDevices.find((d) => d.deviceId === 'smoke-echo-01');
  assert.equal(reconnectedEntry.pipelineMode, 'agent');
  assert.equal(reconnectedEntry.pipelineModeOverride, null);

  // 6. Invalid pipelineMode query param is rejected with 1008 and never registered
  const badDev = await connectWsClient({
    port: addr.port,
    token: 'dev-secret-token',
    deviceId: 'smoke-invalid',
    pipelineMode: 'bogus_mode',
  });
  const closeEv = await badDev.waitForClose();
  assert.equal(closeEv.code, 1008);
  assert.equal(gw.getStatus().connectedDevices.some((d) => d.deviceId === 'smoke-invalid'), false);
});

test('smoke-cloud.mjs runs end-to-end against local mock-speech gateway without mutating global mode or leaking tokens', async (t) => {
  const deviceToken = 'smoke-dev-tok-987654';
  const controlToken = 'smoke-ctrl-tok-123456';
  const otaToken = 'smoke-ota-tok-abcdef';
  const hubTurns = [];

  const speechProvider = {
    configured: true,
    getProvider: () => 'hub',
    getVoice: () => 'zh-CN-XiaoxiaoNeural',
    async transcribe(wav) {
      assert.ok(wav.length > 44);
      return { text: '你好烟雾测试' };
    },
    async synthesize(text) {
      return { audio: Buffer.from(`ID3\x03mock-echo:${text}`) };
    },
  };
  const hubClient = {
    async uploadAttachment() { return { id: 'att-1' }; },
    async sendTurn(sessionId, { prompt }) {
      hubTurns.push({ sessionId, prompt });
      return { turnId: 'turn-1' };
    },
    async waitForTurnReply() { return { status: 'completed', content: 'ok' }; },
    async stopTurn() { return { ok: true }; },
  };

  const gw = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken,
    controlToken,
    otaToken,
    defaultSessionId: 's_prod_main',
    pipelineMode: 'agent',
    speechProvider,
    hubClient,
    audioCodec: createMockAudioCodec(),
    downlinkPacing: false,
    vad: { windowFrames: 3, minSpeechFrames: 3, silenceDurationMs: 180, inactivityTimeoutMs: 1200 },
  });
  const addr = await gw.start();
  t.after(async () => { await gw.stop(); });
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // Keep a live real StackChan device connected throughout the smoke test
  const liveDevice = await connectWsClient({ port: addr.port, token: deviceToken, deviceId: 'stackchan-live-desk' });
  t.after(() => liveDevice.close());
  liveDevice.sendJson({ type: 'hello', version: 1, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await liveDevice.waitForJson((m) => m.type === 'hello');

  // A. Programmatic run in echo mode (verifies /health, /xiaozhi/ota/, STT + downlink Opus, VAD RMS, cleanup)
  const echoResult = await runCloudSmokeTest({
    url: baseUrl,
    mode: 'echo',
    speechFrames: 6,
    silenceFrames: 8,
    frameIntervalMs: 10,
    timeoutMs: 8000,
    env: {
      STACKCHAN_DEVICE_TOKEN: deviceToken,
      STACKCHAN_CONTROL_TOKEN: controlToken,
      STACKCHAN_OTA_TOKEN: otaToken,
    },
  });

  assert.equal(echoResult.ok, true);
  assert.equal(echoResult.checks.initialHealth.pipelineMode, 'agent');
  assert.equal(echoResult.checks.ota.ok, true);
  assert.equal(echoResult.checks.connectAndIsolate.globalPipelineMode, 'agent');
  assert.equal(echoResult.checks.connectAndIsolate.devicePipelineMode, 'echo');
  assert.equal(echoResult.checks.roundTrip.sttNonEmpty, true);
  assert.equal(echoResult.checks.roundTrip.downlinkPacketsReceived, 3);
  assert.equal(echoResult.checks.roundTrip.downlinkPacketsReported, 3);
  assert.ok(echoResult.checks.roundTrip.peakVadRms > 180);
  assert.ok(echoResult.checks.roundTrip.lastSttAt);
  assert.equal(echoResult.checks.disconnectCleanup.deviceRemoved, true);
  assert.equal(echoResult.checks.disconnectCleanup.globalPipelineMode, 'agent');
  assert.equal(hubTurns.length, 0);

  // Live device is still connected and untouched in agent mode
  const afterEchoHealth = gw.getStatus();
  assert.equal(afterEchoHealth.pipelineMode, 'agent');
  assert.equal(afterEchoHealth.connectedDevices.length, 1);
  assert.equal(afterEchoHealth.connectedDevices[0].deviceId, 'stackchan-live-desk');
  assert.equal(afterEchoHealth.connectedDevices[0].pipelineMode, 'agent');

  // Ensure no plaintext secret appears in result object
  const echoJson = JSON.stringify(echoResult);
  assert.equal(echoJson.includes(deviceToken), false);
  assert.equal(echoJson.includes(controlToken), false);
  assert.equal(echoJson.includes(otaToken), false);

  // B. CLI subprocess run in stt_only mode using controlToken only
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [
      SMOKE_SCRIPT,
      '--url', baseUrl,
      '--mode', 'stt_only',
      '--speech-frames', '6',
      '--silence-frames', '8',
      '--frame-interval-ms', '10',
      '--timeout-ms', '8000',
      '--json',
    ],
    {
      env: {
        ...process.env,
        STACKCHAN_DEVICE_TOKEN: '',
        STACKCHAN_CONTROL_TOKEN: controlToken,
        STACKCHAN_OTA_TOKEN: '',
      },
    },
  );
  assert.equal(stderr.trim(), '');
  assert.equal(stdout.includes(controlToken), false);
  const cliResult = JSON.parse(stdout);
  assert.equal(cliResult.ok, true);
  assert.equal(cliResult.smokeMode, 'stt_only');
  assert.equal(cliResult.checks.roundTrip.downlinkPacketsReceived, 0);
  assert.equal(cliResult.checks.disconnectCleanup.deviceRemoved, true);
  assert.equal(cliResult.checks.disconnectCleanup.globalPipelineMode, 'agent');

  // C. Failure path redacts secrets from stderr
  let failedErr = null;
  try {
    await execFileAsync(
      process.execPath,
      [SMOKE_SCRIPT, '--url', baseUrl, '--mode', 'echo', '--timeout-ms', '3000'],
      {
        env: {
          ...process.env,
          STACKCHAN_DEVICE_TOKEN: 'wrong-secret-token-xyz',
          STACKCHAN_CONTROL_TOKEN: '',
          STACKCHAN_OTA_TOKEN: '',
        },
      },
    );
  } catch (err) {
    failedErr = err;
  }
  assert.ok(failedErr, 'Expected smoke script to fail with wrong token');
  assert.equal(String(failedErr.stdout || '').includes('wrong-secret-token-xyz'), false);
  assert.equal(String(failedErr.stderr || '').includes('wrong-secret-token-xyz'), false);
});
