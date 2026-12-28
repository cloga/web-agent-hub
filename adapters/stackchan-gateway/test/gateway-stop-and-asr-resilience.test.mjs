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

function connectWsClient({ port, path = '/ws?deviceId=stackchan-test-01' }) {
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
      socket.write([
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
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
