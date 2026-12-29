import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';

import { createStackChanGateway } from '../src/gateway.mjs';
import { createAsrCircuitBreaker, createHubSpeechProvider } from '../src/speech.mjs';
import { createStreamingAsrManager } from '../src/streamingAsr.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';

function makeJsonResponse(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json', ...headers }),
    async text() { return text; },
    async json() { return typeof body === 'string' ? JSON.parse(body) : body; },
    async arrayBuffer() {
      const buf = Buffer.from(text, 'utf8');
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

function connectWsClient({ port, path = '/ws?deviceId=stackchan-test-01', headers = {} }) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    const emitter = new EventEmitter();
    const textMessages = [];
    let upgraded = false;
    let recvBuf = Buffer.alloc(0);
    let closed = false;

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
        } else if (opcode === 0x8) {
          closed = true;
          emitter.emit('ws_close');
        }
      }
    };

    socket.on('connect', () => {
      const extraHeaders = Object.entries(headers || {}).map(([k, v]) => `${k}: ${v}`);
      socket.write([
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        ...extraHeaders,
      ].join('\r\n') + '\r\n\r\n');
    });

    socket.on('close', () => {
      closed = true;
      emitter.emit('close');
    });

    socket.on('data', (chunk) => {
      recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
      if (!upgraded) {
        const idx = recvBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        upgraded = true;
        recvBuf = recvBuf.subarray(idx + 4);
        resolve({
          socket,
          textMessages,
          isClosed: () => closed || socket.destroyed,
          sendJson(obj) {
            socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), { masked: true }));
          },
          sendBinary(buf) {
            socket.write(encodeWsFrame(0x2, buf, { masked: true }));
          },
          waitForJson(predicate, timeoutMs = 3000) {
            const existing = textMessages.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                emitter.off('json', onMsg);
                rej(new Error('Timed out waiting for JSON message'));
              }, timeoutMs);
              const onMsg = (msg) => {
                if (predicate(msg)) {
                  clearTimeout(timer);
                  emitter.off('json', onMsg);
                  res(msg);
                }
              };
              emitter.on('json', onMsg);
            });
          },
          waitForClose(timeoutMs = 1500) {
            if (closed || socket.destroyed) return Promise.resolve();
            return new Promise((res, rej) => {
              const timer = setTimeout(() => rej(new Error('Timed out waiting for WS close')), timeoutMs);
              const done = () => { clearTimeout(timer); res(); };
              emitter.once('ws_close', done);
              emitter.once('close', done);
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

test('gateway.stop() closes HTTP keep-alive connections, device WS, active ASR session, and /stage/ws promptly', async () => {
  let asrAborted = 0;
  const fakeAsrManager = {
    isAvailable: () => true,
    resolveBackend: () => 'azure',
    startSession() {
      return {
        backend: 'azure',
        pushChunk() {},
        async flush() {},
        abort() { asrAborted += 1; },
        async finish() { return { ok: false, text: '', reason: 'aborted' }; },
      };
    },
  };

  const gw = createStackChanGateway({
    port: 0,
    lanPresenceProbe: false,
    downlinkPacing: false,
    streamingAsrManager: fakeAsrManager,
    speechProvider: { configured: true, getProvider: () => 'azure', getAsrProvider: () => 'azure', getTtsProvider: () => 'azure' },
    logger: { info() {}, warn() {}, error() {}, log() {} },
  });

  const addr = await gw.start();
  const keepAliveAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000 });
  let dev = null;
  let stageClient = null;
  try {
    // 1. Open an idle HTTP keep-alive connection (normally causes httpServer.close() to stall 5s)
    const statusCode = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: addr.port, path: '/health', agent: keepAliveAgent }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
    });
    assert.equal(statusCode, 200);

    // 2. Connect a device WS and start listening so an active asrSession exists
    dev = await connectWsClient({ port: addr.port, path: '/ws?deviceId=stop-test-dev' });
    dev.sendJson({ type: 'hello', version: 1, audio_params: { format: 'pcm', sample_rate: 16000, channels: 1 } });
    await dev.waitForJson((m) => m.type === 'hello');
    dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
    // Wait briefly for listen start to register
    await new Promise((r) => setTimeout(r, 30));

    // 3. Connect a /stage/ws client
    stageClient = await connectWsClient({ port: addr.port, path: '/stage/ws' });
    await stageClient.waitForJson((m) => m.type === 'stage.state');

    // 4. Call gateway.stop() and verify it completes well under 1000ms (never stalling 5s)
    const stopStart = Date.now();
    await gw.stop();
    const stopElapsedMs = Date.now() - stopStart;

    assert.ok(stopElapsedMs < 1000, `Expected gateway.stop() < 1000ms, took ${stopElapsedMs}ms`);
    assert.ok(asrAborted >= 1, 'Expected active device ASR session to be aborted on stop()');
    await Promise.all([dev.waitForClose(1000), stageClient.waitForClose(1000)]);
  } finally {
    keepAliveAgent.destroy();
    dev?.close();
    stageClient?.close();
  }
});

for (const staleFrames of [false, true]) {
  test(`night standby drains farewell and restores voice on a fresh socket${staleFrames ? ' despite stale input' : ''}`, async (t) => {
    let asrStarts = 0;
    const gw = createStackChanGateway({
      port: 0,
      lanPresenceProbe: false,
      voiceprintStorePath: '',
      onnxVoiceprint: false,
      captureCameraOnListen: false,
      autoGaze: false,
      downlinkPacing: false,
      sleepDelayMs: 0,
      streamingAsrManager: {
        isAvailable: () => true,
        startSession() {
          asrStarts += 1;
          return {
            backend: 'azure',
            pushChunk() {},
            abort() {},
            async finish() { return { ok: true, text: '晚安', provider: 'azure' }; },
          };
        },
      },
      speechProvider: {
        configured: true,
        async synthesize() { return { audio: Buffer.from('fake audio'), contentType: 'audio/ogg' }; },
      },
      audioCodec: { async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; } },
      logger: { info() {}, warn() {}, error() {}, log() {} },
    });
    const { port } = await gw.start();
    t.after(() => gw.stop());
    const hello = { type: 'hello', version: 1, features: { mcp: true }, audio_params: { format: 'opus' } };
    const tool = (name) => (msg) => msg.type === 'mcp' && msg.payload?.params?.name === name;
    const led = (green, blue) => (msg) => tool('self.robot.set_led_color')(msg)
      && msg.payload.params.arguments.red === 0 && msg.payload.params.arguments.green === green && msg.payload.params.arguments.blue === blue;
    const tts = (state) => (msg) => msg.type === 'tts' && msg.state === state;
    const dev = await connectWsClient({ port, path: '/ws?deviceId=sleep-test' });
    t.after(() => dev.socket.destroy());
    dev.sendJson(hello);
    await dev.waitForJson((msg) => msg.type === 'hello');
    dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
    await dev.waitForJson(led(110, 168));
    dev.sendBinary(Buffer.from([0x18, 0x01]));
    dev.sendJson({ type: 'listen', state: 'stop' });

    const statusRequest = await dev.waitForJson(tool('self.get_device_status'));
    assert.equal(gw.getStatus().connectedDevices[0].listening, false);
    assert.ok(gw.getStatus().connectedDevices[0].downlinkPackets > 0, 'farewell audio must be sent before hardware sleep');
    if (staleFrames) {
      const overlap = await connectWsClient({ port, path: '/ws?deviceId=sleep-test' });
      t.after(() => overlap.socket.destroy());
      await overlap.waitForClose();
      dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
      dev.sendJson({ type: 'abort' });
      dev.sendJson({ type: 'listen', state: 'start', mode: 'realtime' });
      dev.sendBinary(Buffer.from([0x18, 0x01]));
      dev.sendJson({ type: 'listen', state: 'stop', text: '现在几点' });
    }
    dev.sendJson({
      type: 'mcp',
      payload: {
        jsonrpc: '2.0',
        id: statusRequest.payload.id,
        result: { content: [{ type: 'text', text: '{"screen":{"brightness":42}}' }] },
      },
    });
    await dev.waitForClose();
    assert.equal(asrStarts, 1, 'no input should start ASR while entering standby');
    assert.deepEqual(gw.getStatus().connectedDevices, []);

    const farewell = dev.textMessages.findIndex(tts('sentence_end'));
    assert.ok(farewell >= 0);
    const afterFarewell = dev.textMessages.slice(farewell + 1);
    assert.equal(afterFarewell.some(tts('stop')), false, 'ordinary tts:stop would restart the firmware microphone');
    assert.equal(afterFarewell.some(led(110, 168)), false);
    const ledOff = afterFarewell.findIndex(led(0, 0));
    const headReset = afterFarewell.findIndex(tool('self.robot.set_head_angles'));
    const screenOff = afterFarewell.findIndex(tool('self.screen.set_brightness'));
    assert.ok(ledOff >= 0 && headReset > ledOff && screenOff > headReset, 'turn off LED, reset head, and blank screen before WS close');
    assert.deepEqual(afterFarewell[headReset].payload.params.arguments, { yaw: 0, pitch: 0, speed: 150 });
    assert.equal(afterFarewell[screenOff].payload.params.arguments.brightness, 0);

    const wake = await connectWsClient({ port, path: '/ws?deviceId=sleep-test' });
    t.after(() => wake.socket.destroy());
    wake.sendJson(hello);
    const restored = await wake.waitForJson(tool('self.screen.set_brightness'));
    assert.equal(restored.payload.params.arguments.brightness, 42);
    await wake.waitForJson(led(0, 0));
    assert.equal(gw.getStatus().connectedDevices[0].listening, false, 'reconnect starts off, not listening');
    assert.equal(wake.textMessages.some(led(110, 168)), false);
    // Stock firmware can wake without emitting listen:detect.
    wake.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
    await wake.waitForJson(led(110, 168));
    assert.equal(asrStarts, 2);
    wake.sendJson({ type: 'listen', state: 'stop', text: '现在几点' });
    const reply = await wake.waitForJson(tts('sentence_start'));
    assert.match(reply.text, /现在是/);
    await wake.waitForJson(tts('stop'));
  });
}

test('volcengine streaming error (invalid_value) is preserved in lastDiagnostics & asrTelemetry without REST /api/speech/stt fallback', async () => {
  let restSttCalls = 0;
  let nextFinishResult = {
    ok: false,
    text: '',
    provider: 'volcengine',
    code: 'invalid_value',
    errorCode: 'invalid_value',
    reason: 'noise_suppression is not enabled for this appid',
    error: 'noise_suppression is not enabled for this appid',
  };

  const fakeAsrManager = {
    isAvailable: () => true,
    resolveBackend: () => 'volcengine',
    startSession() {
      return {
        backend: 'volcengine',
        pushChunk() {},
        async flush() {},
        abort() {},
        async finish() { return nextFinishResult; },
      };
    },
  };

  const speechProvider = {
    configured: true,
    getProvider: () => 'volcengine',
    getAsrProvider: () => 'volcengine',
    getTtsProvider: () => 'azure',
    async transcribe() {
      restSttCalls += 1;
      const err = new Error('Hub Speech STT failed (400) [UNSUPPORTED_OPERATION]: Volcengine REST STT unsupported');
      err.status = 400;
      err.code = 'UNSUPPORTED_OPERATION';
      err.provider = 'volcengine';
      throw err;
    },
    async synthesize() {
      return { audio: Buffer.from('FAKE_AUDIO'), contentType: 'audio/ogg' };
    },
  };

  const gw = createStackChanGateway({
    port: 0,
    lanPresenceProbe: false,
    downlinkPacing: false,
    speechProvider,
    streamingAsrManager: fakeAsrManager,
    audioCodec: {
      async decodeOpusToPcm16(chunks) { return Buffer.concat(chunks); },
      async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; },
    },
    logger: { info() {}, warn() {}, error() {}, log() {} },
  });

  const addr = await gw.start();
  const dev = await connectWsClient({ port: addr.port, path: '/ws?deviceId=volc-err-01' });
  try {
    dev.sendJson({ type: 'hello', version: 1, audio_params: { format: 'pcm', sample_rate: 16000, channels: 1 } });
    await dev.waitForJson((m) => m.type === 'hello');

    dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
    dev.sendBinary(Buffer.alloc(3200, 0x22));
    dev.sendJson({ type: 'listen', state: 'stop' });

    const spoken = await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start');
    await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

    assert.equal(restSttCalls, 0, 'Must NOT call REST transcribe for Volcengine streaming error');
    assert.match(spoken.text, /invalid_value/);

    const diag = gw.getDiagnostics();
    assert.equal(diag.lastDiagnostics.lastSttError.code, 'invalid_value');
    assert.match(diag.lastDiagnostics.lastError, /invalid_value/);
    assert.doesNotMatch(diag.lastDiagnostics.lastError, /UNSUPPORTED_OPERATION/);
    assert.equal(diag.asrTelemetry.recent.length, 1);
    assert.equal(diag.asrTelemetry.recent[0].ok, false);
    assert.match(diag.asrTelemetry.recent[0].reason || '', /noise_suppression/);
  } finally {
    dev.close();
    await gw.stop();
  }
});

test('createAsrCircuitBreaker and createHubSpeechProvider auto mode trip after 3 failures, fail over, and reset on cooldown or setProvider', async () => {
  let clock = 1_000_000;
  const breaker = createAsrCircuitBreaker({
    failureThreshold: 3,
    cooldownMs: 10 * 60_000,
    nowImpl: () => clock,
  });

  // 2 failures do not trip
  assert.equal(breaker.recordFailure('volcengine', 'err1').tripped, false);
  assert.equal(breaker.recordFailure('volcengine', 'err2').tripped, false);
  assert.equal(breaker.selectProvider({ configuredProvider: 'auto', preferredProvider: 'volcengine' }), 'volcengine');

  // Success resets consecutive count
  breaker.recordSuccess('volcengine');
  assert.equal(breaker.getState().providers.volcengine.consecutiveFailures, 0);

  // 3 consecutive failures trip volcengine and fail over to azure in auto mode
  breaker.recordFailure('volcengine', 'err1');
  breaker.recordFailure('volcengine', 'err2');
  const third = breaker.recordFailure('volcengine', 'invalid_value: noise_suppression');
  assert.equal(third.tripped, true);
  assert.equal(breaker.selectProvider({ configuredProvider: 'auto', preferredProvider: 'volcengine' }), 'azure');

  // Explicit user selection is NEVER overridden
  assert.equal(breaker.selectProvider({ configuredProvider: 'volcengine', preferredProvider: 'volcengine' }), 'volcengine');
  assert.equal(breaker.selectProvider({ configuredProvider: 'azure', preferredProvider: 'azure' }), 'azure');

  // Cooldown expiry resets circuit automatically
  clock += 10 * 60_000;
  assert.equal(breaker.isTripped('volcengine'), false);
  assert.equal(breaker.selectProvider({ configuredProvider: 'auto', preferredProvider: 'volcengine' }), 'volcengine');

  // Hub speech provider integration: capabilities, transcribe, issueToken, streamingAsr, setProvider reset
  const fetchCalls = [];
  const hubSpeech = createHubSpeechProvider({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-tok',
    speechProvider: 'auto',
    asrCircuitFailureThreshold: 3,
    asrCircuitCooldownMs: 600_000,
    nowImpl: () => clock,
    fetchImpl: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : null;
      fetchCalls.push({ url, body });
      if (url.endsWith('/api/speech/capabilities')) {
        return makeJsonResponse(200, {
          defaultProvider: 'volcengine',
          providers: {
            volcengine: { configured: true, capabilities: { realtimeAsr: true } },
            azure: { configured: true, capabilities: { realtimeAsr: true } },
          },
        });
      }
      if (url.endsWith('/api/speech/token')) {
        return makeJsonResponse(200, { token: 'tok', region: 'eastasia', provider: body.provider, expiresInSeconds: 540 });
      }
      if (url.endsWith('/api/speech/stt')) {
        return makeJsonResponse(200, { text: '你好', provider: body.provider });
      }
      return makeJsonResponse(404, { error: 'Not found' });
    },
  });

  const capsBefore = await hubSpeech.getCapabilities();
  assert.equal(capsBefore.defaultProvider, 'volcengine');

  // Even before volcengine is tripped, REST transcribe() in auto mode must never send provider:'volcengine'
  await hubSpeech.transcribe(Buffer.from('WAV_DATA'));
  assert.equal(fetchCalls.at(-1).body.provider, 'azure');

  class DummyWs {}
  const asrMgr = createStreamingAsrManager({
    speechProvider: hubSpeech,
    WebSocketImpl: DummyWs,
    nowImpl: () => clock,
  });
  assert.equal(asrMgr.resolveBackend(), 'volcengine');

  // 3 consecutive Volcengine failures trip circuit
  hubSpeech.recordAsrFailure('volcengine', new Error('ws closed 1'));
  hubSpeech.recordAsrFailure('volcengine', new Error('ws closed 2'));
  hubSpeech.recordAsrFailure('volcengine', new Error('ws closed 3'));

  assert.equal(hubSpeech.getAsrCircuitState().providers.volcengine.tripped, true);
  assert.equal(hubSpeech.getCachedCapabilities().defaultProvider, 'azure');
  assert.equal(asrMgr.resolveBackend(), 'azure', 'streamingAsr should automatically fail over to azure in auto mode');

  // transcribe() and issueToken({ provider: 'auto' }) pass explicit 'azure' hint when volcengine is tripped
  await hubSpeech.transcribe(Buffer.from('WAV_DATA'));
  assert.equal(fetchCalls.at(-1).body.provider, 'azure');
  await hubSpeech.issueToken({ provider: 'auto' });
  assert.equal(fetchCalls.at(-1).body.provider, 'azure');

  // Manual setProvider resets circuit-breaker state
  hubSpeech.setProvider('auto');
  assert.equal(hubSpeech.getAsrCircuitState().providers.volcengine.tripped, false);
  assert.equal(hubSpeech.getAsrCircuitState().providers.volcengine.consecutiveFailures, 0);
  assert.equal(hubSpeech.getCachedCapabilities().defaultProvider, 'volcengine');
  assert.equal(asrMgr.resolveBackend(), 'volcengine');
});

test('gateway auto mode falls back to REST azure when configured, trips volcengine after 3 failures, and exposes asrCircuit in getStatus()', async () => {
  let clock = 2_000_000;
  const sttProvidersCalled = [];
  const hubSpeech = createHubSpeechProvider({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-tok',
    speechProvider: 'auto',
    asrCircuitFailureThreshold: 3,
    asrCircuitCooldownMs: 600_000,
    nowImpl: () => clock,
    fetchImpl: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : null;
      if (url.endsWith('/api/speech/capabilities')) {
        return makeJsonResponse(200, {
          defaultProvider: 'volcengine',
          providers: {
            volcengine: { configured: true, capabilities: { realtimeAsr: true } },
            azure: { configured: true, capabilities: { realtimeAsr: true } },
          },
        });
      }
      if (url.endsWith('/api/speech/stt')) {
        sttProvidersCalled.push(body.provider);
        return makeJsonResponse(200, { text: `azure-fallback-${sttProvidersCalled.length}`, provider: 'azure' });
      }
      return makeJsonResponse(404, { error: 'Not found' });
    },
  });

  await hubSpeech.getCapabilities();

  const startedBackends = [];
  const fakeAsrManager = {
    isAvailable: () => true,
    resolveBackend: () => hubSpeech.getCachedCapabilities()?.defaultProvider || 'azure',
    startSession() {
      const backend = fakeAsrManager.resolveBackend();
      startedBackends.push(backend);
      return {
        backend,
        pushChunk() {},
        async flush() {},
        abort() {},
        async finish() {
          if (backend === 'volcengine') {
            return {
              ok: false,
              text: '',
              provider: 'volcengine',
              code: 'invalid_value',
              error: 'noise_suppression is not enabled',
              reason: 'noise_suppression is not enabled',
            };
          }
          return { ok: true, text: 'azure-streaming-ok', provider: 'azure-ws' };
        },
      };
    },
  };

  const gw = createStackChanGateway({
    port: 0,
    pipelineMode: 'stt_only',
    lanPresenceProbe: false,
    downlinkPacing: false,
    speechProvider: hubSpeech,
    streamingAsrManager: fakeAsrManager,
    audioCodec: {
      async decodeOpusToPcm16(chunks) { return Buffer.concat(chunks); },
      async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; },
    },
    logger: { info() {}, warn() {}, error() {}, log() {} },
  });

  const addr = await gw.start();
  const dev = await connectWsClient({ port: addr.port, path: '/ws?deviceId=auto-cb-01' });
  try {
    dev.sendJson({ type: 'hello', version: 1, audio_params: { format: 'pcm', sample_rate: 16000, channels: 1 } });
    await dev.waitForJson((m) => m.type === 'hello');

    // Turns 1..3: volcengine streaming fails -> falls back to explicit azure REST -> trips volcengine on turn 3
    for (let i = 1; i <= 3; i += 1) {
      dev.textMessages.length = 0;
      dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
      dev.sendBinary(Buffer.alloc(3200, 0x22));
      dev.sendJson({ type: 'listen', state: 'stop' });
      const sttMsg = await dev.waitForJson((m) => m.type === 'stt');
      assert.equal(sttMsg.text, `azure-fallback-${i}`);
    }

    assert.deepEqual(sttProvidersCalled, ['azure', 'azure', 'azure']);
    const statusTripped = gw.getStatus();
    assert.equal(statusTripped.asrCircuit.providers.volcengine.tripped, true);
    assert.equal(statusTripped.asrCircuit.providers.volcengine.consecutiveFailures, 3);
    assert.equal(statusTripped.asrCircuit.providers.azure.tripped, false);

    // Turn 4: circuit breaker routes streaming directly to azure without touching volcengine or REST
    dev.textMessages.length = 0;
    dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
    dev.sendBinary(Buffer.alloc(3200, 0x22));
    dev.sendJson({ type: 'listen', state: 'stop' });
    const sttMsg4 = await dev.waitForJson((m) => m.type === 'stt');
    assert.equal(sttMsg4.text, 'azure-streaming-ok');
    assert.deepEqual(startedBackends, ['volcengine', 'volcengine', 'volcengine', 'azure']);
    assert.equal(sttProvidersCalled.length, 3, 'No REST fallback needed once streaming failed over to azure');

    // Manual setSpeechProvider resets circuit breaker
    gw.setSpeechProvider('auto');
    assert.equal(gw.getStatus().asrCircuit.providers.volcengine.tripped, false);
  } finally {
    dev.close();
    await gw.stop();
  }
});

test('gateway treats error-free Volcengine no_final_phrase as quiet silence (no sttErrors, no circuit trip, no spoken error) while real timeouts still fail', async () => {
  let mode = 'no_final';
  let circuitFailures = 0;
  let circuitSuccesses = 0;
  const fakeAsrManager = {
    isAvailable: () => true,
    resolveBackend: () => 'volcengine',
    startSession() {
      return {
        backend: 'volcengine',
        pushChunk() {},
        async flush() {},
        abort() {},
        async finish() {
          if (mode === 'no_final') {
            return {
              ok: false,
              text: '',
              provider: 'volcengine-ws',
              model: 'seed-asr-realtime-2.5-261225',
              partialsCount: 2,
              usedStreaming: true,
              reason: 'no_final_phrase',
              lastPartial: '嗯',
              metrics: {
                provider: 'volcengine-ws',
                model: 'seed-asr-realtime-2.5-261225',
                usedStreaming: true,
                fallbackUsed: false,
                ok: false,
                reason: 'no_final_phrase',
                partialsCount: 2,
                textChars: 0,
              },
            };
          }
          return {
            ok: false,
            text: '',
            provider: 'volcengine',
            model: 'seed-asr-realtime-2.5-261225',
            partialsCount: 1,
            usedStreaming: true,
            reason: 'timeout',
            error: 'timeout',
            metrics: {
              provider: 'volcengine-ws',
              model: 'seed-asr-realtime-2.5-261225',
              usedStreaming: true,
              fallbackUsed: false,
              ok: false,
              reason: 'timeout',
              partialsCount: 1,
              textChars: 0,
            },
          };
        },
      };
    },
  };

  const speechProvider = {
    configured: true,
    provider: 'hub',
    getAsrProvider: () => 'volcengine',
    getTtsProvider: () => 'volcengine',
    getLastAsrProvider: () => 'volcengine',
    getLastTtsProvider: () => 'volcengine',
    recordAsrFailure: () => { circuitFailures += 1; },
    recordAsrSuccess: () => { circuitSuccesses += 1; },
    async synthesize() {
      return { audio: Buffer.from('FAKE_AUDIO'), contentType: 'audio/ogg' };
    },
  };

  const gw = createStackChanGateway({
    port: 0,
    deviceToken: 'test-dev-tok',
    lanPresenceProbe: false,
    downlinkPacing: false,
    speechProvider,
    streamingAsrManager: fakeAsrManager,
    audioCodec: {
      async decodeOpusToPcm16(chunks) { return Buffer.concat(chunks); },
      async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; },
    },
    logger: { info() {}, warn() {}, error() {}, log() {} },
  });

  const addr = await gw.start();
  const dev = await connectWsClient({
    port: addr.port,
    path: '/ws?deviceId=volc-nofinal-01',
    headers: { Authorization: 'Bearer test-dev-tok' },
  });
  try {
    dev.sendJson({ type: 'hello', version: 1, audio_params: { format: 'pcm', sample_rate: 16000, channels: 1 } });
    await dev.waitForJson((m) => m.type === 'hello');

    // Verify connectedDevices exposes transportRoute ('lan' for direct loopback/LAN WS, 'tunnel' for proxied WS)
    assert.equal(gw.getStatus().connectedDevices[0].transportRoute, 'lan');
    const devTunnel = await connectWsClient({
      port: addr.port,
      path: '/ws?deviceId=volc-tunnel-01',
      headers: {
        Authorization: 'Bearer test-dev-tok',
        'x-forwarded-for': '203.0.113.10',
        'cf-connecting-ip': '203.0.113.10',
      },
    });
    try {
      devTunnel.sendJson({ type: 'hello', version: 1, audio_params: { format: 'pcm', sample_rate: 16000, channels: 1 } });
      await devTunnel.waitForJson((m) => m.type === 'hello');
      const tunnelEntry = gw.getStatus().connectedDevices.find((d) => d.deviceId === 'volc-tunnel-01');
      assert.equal(tunnelEntry?.transportRoute, 'tunnel');
    } finally {
      devTunnel.close();
      await new Promise((r) => setTimeout(r, 20));
    }

    // 1. Error-free no_final_phrase -> quiet silence drop, zero sttErrors, zero circuit failures, zero TTS error speech
    dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
    dev.sendBinary(Buffer.alloc(3200, 0x22));
    dev.sendJson({ type: 'listen', state: 'stop' });

    const emptyStt = await dev.waitForJson((m) => m.type === 'stt');
    assert.equal(emptyStt.text, '');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(dev.textMessages.some((m) => m.type === 'tts'), false, 'no_final_phrase must not trigger spoken error TTS');

    const diag1 = gw.getDiagnostics();
    assert.equal(diag1.telemetry.sttErrors, 0);
    assert.equal(circuitFailures, 0);
    assert.ok(circuitSuccesses >= 1);
    assert.equal(diag1.lastDiagnostics.lastSttError, null);
    assert.equal(diag1.lastDiagnostics.lastError, '');
    assert.equal(diag1.asrTelemetry.summary.failed, 0);
    assert.equal(diag1.asrTelemetry.summary.emptyCount, 1);
    assert.equal(diag1.recentFiltered.length, 1);
    assert.equal(diag1.recentFiltered[0].kind, 'noise_filter');
    assert.equal(diag1.recentFiltered[0].reason, 'no_final_phrase');
    assert.equal(diag1.recentFiltered[0].transcriptPreview, '嗯');

    // 2. Real timeout error MUST still fail, increment sttErrors + circuitFailures, and speak error
    mode = 'timeout';
    dev.textMessages.length = 0;
    dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
    dev.sendBinary(Buffer.alloc(3200, 0x33));
    dev.sendJson({ type: 'listen', state: 'stop' });

    const spokenErr = await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start');
    await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
    assert.match(spokenErr.text, /超时/);
    const diag2 = gw.getDiagnostics();
    assert.equal(diag2.telemetry.sttErrors, 1);
    assert.equal(circuitFailures, 1);
  } finally {
    dev.close();
    await gw.stop();
  }
});

test('gateway treats error-free Azure streaming no_final_phrase as quiet silence without REST fallback', async () => {
  let restSttCalls = 0;
  const fakeAsrManager = {
    isAvailable: () => true,
    resolveBackend: () => 'azure',
    startSession() {
      return {
        backend: 'azure',
        pushChunk() {},
        async flush() {},
        abort() {},
        async finish() {
          return {
            ok: false,
            text: '',
            provider: 'azure-ws',
            model: 'azure-ws-v1:zh-CN',
            partialsCount: 1,
            usedStreaming: true,
            reason: 'no_final_phrase',
            lastPartial: '咳',
            metrics: {
              provider: 'azure-ws',
              model: 'azure-ws-v1:zh-CN',
              usedStreaming: true,
              fallbackUsed: false,
              ok: false,
              reason: 'no_final_phrase',
              partialsCount: 1,
              textChars: 0,
            },
          };
        },
      };
    },
  };
  const speechProvider = {
    configured: true,
    provider: 'hub',
    getAsrProvider: () => 'azure',
    getTtsProvider: () => 'azure',
    getLastAsrProvider: () => 'azure',
    getLastTtsProvider: () => 'azure',
    async transcribe() {
      restSttCalls += 1;
      return { text: '', provider: 'azure' };
    },
    async synthesize() {
      return { audio: Buffer.from('FAKE_AUDIO'), contentType: 'audio/ogg' };
    },
  };
  const gw = createStackChanGateway({
    port: 0,
    lanPresenceProbe: false,
    downlinkPacing: false,
    speechProvider,
    streamingAsrManager: fakeAsrManager,
    audioCodec: {
      async decodeOpusToPcm16(chunks) { return Buffer.concat(chunks); },
      async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; },
    },
    logger: { info() {}, warn() {}, error() {}, log() {} },
  });
  const addr = await gw.start();
  const dev = await connectWsClient({ port: addr.port, path: '/ws?deviceId=azure-nofinal-01' });
  try {
    dev.sendJson({ type: 'hello', version: 1, audio_params: { format: 'pcm', sample_rate: 16000, channels: 1 } });
    await dev.waitForJson((m) => m.type === 'hello');
    dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
    dev.sendBinary(Buffer.alloc(3200, 0x22));
    dev.sendJson({ type: 'listen', state: 'stop' });

    const emptyStt = await dev.waitForJson((m) => m.type === 'stt');
    assert.equal(emptyStt.text, '');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(restSttCalls, 0, 'Azure clean no_final_phrase must not trigger REST fallback');
    assert.equal(dev.textMessages.some((m) => m.type === 'tts'), false);

    const diag = gw.getDiagnostics();
    assert.equal(diag.telemetry.sttErrors, 0);
    assert.equal(diag.asrTelemetry.summary.failed, 0);
    assert.equal(diag.asrTelemetry.summary.emptyCount, 1);
    assert.equal(diag.recentFiltered.length, 1);
    assert.equal(diag.recentFiltered[0].kind, 'noise_filter');
    assert.equal(diag.recentFiltered[0].reason, 'no_final_phrase');
    assert.equal(diag.recentFiltered[0].transcriptPreview, '咳');
  } finally {
    dev.close();
    await gw.stop();
  }
});
