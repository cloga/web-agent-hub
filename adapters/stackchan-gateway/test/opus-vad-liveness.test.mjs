import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import net from 'node:net';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createTurnTraceStore } from '../src/turnTrace.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';

async function connectDevice(t, port, onPing) {
  const socket = net.connect(port, '127.0.0.1');
  t.after(() => socket.destroy());
  const messages = [];
  const send = (opcode, payload = Buffer.alloc(0)) => socket.write(encodeWsFrame(opcode, payload, { masked: true }));
  const sendJson = (msg) => send(1, Buffer.from(JSON.stringify(msg)));
  let audioFrames = 0, upgraded = false, buffer = Buffer.alloc(0);
  socket.on('data', (data) => {
    buffer = Buffer.concat([buffer, data]);
    if (!upgraded) {
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      assert.match(buffer.subarray(0, end).toString(), /^HTTP\/1\.1 101 /);
      buffer = buffer.subarray(end + 4);
      upgraded = true;
    }
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 15;
      let size = buffer[1] & 127, offset = 2;
      if (size === 126) {
        if (buffer.length < 4) return;
        size = buffer.readUInt16BE(2);
        offset = 4;
      }
      if (buffer.length < offset + size) return;
      const payload = buffer.subarray(offset, offset + size);
      buffer = buffer.subarray(offset + size);
      if (opcode === 1) messages.push(JSON.parse(payload.toString()));
      if (opcode === 2) audioFrames += 1;
      if (opcode === 9) onPing(() => send(10, payload));
    }
  });
  await once(socket, 'connect');
  const key = crypto.randomBytes(16).toString('base64');
  socket.write(`GET /ws?deviceId=liveness-test HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  await waitFor(() => upgraded, 'WebSocket upgrade');
  return { messages, send, sendJson, audioFrames: () => audioFrames, disconnect: () => socket.end() };
}

async function waitFor(predicate, label) {
  const deadline = performance.now() + 6_000;
  while (!predicate() && performance.now() < deadline) await delay(15);
  assert.ok(predicate(), `Timed out waiting for ${label}`);
}

for (const phase of ['probe', 'dispatch', 'reply']) {
  test(`disconnect during ${phase} is attributed once, cancels only the dispatched turn and reconnects silently`, async (t) => {
    const turnTrace = createTurnTraceStore(), stops = [];
    const pcm = Buffer.alloc(1920);
    for (let i = 0; i < 960; i++) pcm.writeInt16LE(Math.round(4000 * Math.sin(i * 2 * Math.PI * 440 / 16000)), i * 2);
    const dispatched = Promise.withResolvers();
    let pending = '', spoken = 0;
    const gateway = createStackChanGateway({
      port: 0, defaultSessionId: 's_liveness', wsPingIntervalMs: 0, lanPresenceProbe: false,
      thinkingCue: false, captureCameraOnListen: false, logger: {}, turnTrace,
      inactivityProbeTimeoutMs: 100, inactivityProbeAttempts: 1,
      audioFrontendConfig: { sileroVadEnabled: false, denoiseEnabled: false },
      audioCodec: { async decodeOpusToPcm16() { return pcm; } },
      vad: { windowFrames: 2, minSpeechFrames: 2, silenceDurationMs: 2000, inactivityTimeoutMs: 1400 },
      speechProvider: {
        configured: true, transcribe: async () => ({ text: '你看一下。' }),
        synthesize: async () => { spoken++; return { audio: Buffer.alloc(0) }; },
      },
      hubClient: {
        sendTurn() { pending = 'dispatch'; return phase === 'dispatch' ? dispatched.promise : { turnId: 't1' }; },
        waitForTurnReply(_sid, _tid, { signal }) {
          pending = 'reply';
          return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ status: 'aborted' }), { once: true }));
        },
        async stopTurn(sid, opts) { stops.push({ sid, ...opts }); },
      },
    });
    const { port } = await gateway.start();
    t.after(() => gateway.stop());
    const hello = { type: 'hello', version: 1, audio_params: { format: 'opus', frame_duration: 60 } };
    const device = await connectDevice(t, port, () => {});
    device.sendJson(hello);
    await waitFor(() => device.messages.some((m) => m.type === 'hello'), 'hello');
    device.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
    await waitFor(() => gateway.getStatus().connectedDevices[0]?.listening, 'start');
    if (phase === 'probe') {
      for (let i = 0; i < 3; i++) device.send(2, Buffer.alloc(32, 0x66));
    } else {
      device.sendJson({ type: 'listen', state: 'stop', text: '你看一下。' });
      await waitFor(() => pending === phase, phase);
      device.disconnect();
    }
    await waitFor(() => gateway.getStatus().telemetry.disconnects === 1, 'device disconnect');
    assert.equal(gateway.getStageState().hardware.connectionState, 'reconnecting');
    dispatched.resolve({ turnId: 't1' });
    await waitFor(() => turnTrace.getSummary().total > 0, 'disconnect trace');
    const [trace] = turnTrace.getRecent();
    assert.equal(trace.decision, 'aborted');
    assert.equal(trace.decisionReason, 'device_disconnected');
    assert.equal(trace.disconnectCode, phase === 'probe' ? 1001 : 1006);
    assert.equal(trace.deviceMode, 'auto');
    assert.equal(trace.voiceBargeIn, false);
    assert.deepEqual(stops, phase === 'probe' ? [] : [{ sid: 's_liveness', turnId: 't1', reason: 'device_disconnected' }]);
    const next = await connectDevice(t, port, () => {});
    next.sendJson(hello);
    await waitFor(() => next.messages.some((m) => m.type === 'hello'), 'reconnect');
    assert.equal(gateway.getStageState().hardware.connectionState, 'online');
    assert.equal(turnTrace.getSummary().total, 1);
    assert.equal(spoken, 0);
  });
}

test('five Opus turns survive 1.5–2s uplink stalls and probe packet loss on one WebSocket', { timeout: 45_000 }, async (t) => {
  const pcm = Buffer.alloc(1920);
  for (let i = 0; i < 960; i += 1) pcm.writeInt16LE(Math.round(4000 * Math.sin(i * 2 * Math.PI * 440 / 16000)), i * 2);
  let sttCalls = 0, turns = 0, ttsCalls = 0, pings = 0;
  const sttAtRetries = [], warnings = [];
  const gateway = createStackChanGateway({
    port: 0,
    defaultSessionId: 's_liveness',
    wsPingIntervalMs: 0,
    lanPresenceProbe: false,
    downlinkPacing: false,
    captureCameraOnListen: false,
    vad: { windowFrames: 2, minSpeechFrames: 2, silenceDurationMs: 2000, noSpeechTimeoutMs: 5000 },
    logger: { info() {}, log() {}, warn(msg) { warnings.push(msg); }, error(msg) { warnings.push(msg); } },
    audioCodec: {
      async decodeOpusToPcm16() { return pcm; },
      async encodeAudioToOpus() { return [Buffer.from([0xf8, 0x21, 0x22])]; },
    },
    speechProvider: {
      provider: 'hub',
      configured: true,
      async transcribe() { return { text: `请介绍先进芯片制造商 ${++sttCalls}`, confidence: 0.96 }; },
      async synthesize() {
        ttsCalls += 1;
        return { audio: Buffer.from('ID3\x03fake-mp3'), contentType: 'audio/mpeg' };
      },
    },
    hubClient: {
      async sendTurn() { return { turnId: `turn_${++turns}` }; },
      async waitForTurnReply() { return { status: 'completed', content: '全球先进的芯片制造商主要有台积电。' }; },
    },
  });
  const { port } = await gateway.start();
  t.after(() => gateway.stop());
  const device = await connectDevice(t, port, (pong) => {
    if (++pings % 2 === 0) {
      sttAtRetries.push(sttCalls);
      pong();
    }
  });
  device.sendJson({ type: 'hello', version: 1, transport: 'websocket', audio_params: {
    format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60,
  } });
  await waitFor(() => device.messages.some((m) => m.type === 'hello'), 'device hello');

  for (const [i, stallMs] of [1600, 1800, 1950, 1700, 1800].entries()) {
    const from = device.messages.length;
    device.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
    await waitFor(() => device.messages.slice(from).some((m) => m.type === 'llm' && m.emotion === 'curious'), 'listen start');
    const speech = () => { for (let n = 0; n < 3; n += 1) device.send(2, Buffer.alloc(32, 0x66)); };
    speech();
    await delay(stallMs);
    assert.equal(sttCalls, i, 'a brief uplink stall must not end the utterance');
    speech();
    if (i === 0) {
      await delay(1600);
      device.send(10); // Recent PONG proves the link without extending the audio inactivity timer.
    }
    await waitFor(() => device.messages.slice(from).some((m) => m.type === 'tts' && m.state === 'stop'), `turn ${i + 1} TTS stop`);
    assert.equal(pings, i * 2, i === 0 ? 'fresh RX must skip probing' : 'each stale link must survive the second PING');
    assert.equal(device.audioFrames(), i + 1);
    assert.equal(gateway.getStatus().connectedDevices.length, 1);
  }
  assert.deepEqual(sttAtRetries, [2, 3, 4, 5], 'STT must run while the retry is pending');
  assert.deepEqual([sttCalls, turns, ttsCalls, gateway.getStatus().telemetry.disconnects], [5, 5, 5, 0]);
  assert.ok(!warnings.some((msg) => msg.includes('Aborting inactivity turn')));
});
