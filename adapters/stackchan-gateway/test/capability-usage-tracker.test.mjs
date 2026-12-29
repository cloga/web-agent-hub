import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createCapabilityUsageTracker } from '../src/capabilityUsageTracker.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';
import { createHubSpeechProvider } from '../src/speech.mjs';
import { createStreamingAsrManager } from '../src/streamingAsr.mjs';
import { GATEWAY_BUNDLE_FILES, buildGatewayBundle } from '../scripts/build-release.mjs';

function makeJsonResponse(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: new Headers({ 'content-type': 'application/json', ...headers }),
    async text() { return text; },
    async json() { return typeof body === 'string' ? JSON.parse(body) : body; },
    async arrayBuffer() {
      const buf = Buffer.from(text, 'utf8');
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

function makeBinaryResponse(status, buffer, contentType = 'audio/ogg', headers = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: new Headers({ 'content-type': contentType, ...headers }),
    async text() { return buf.toString('utf8'); },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

class MockBidiWebSocket extends EventTarget {
  static instances = [];
  static OPEN = 1;
  static CLOSED = 3;
  constructor(url, opts = {}) {
    super();
    this.url = url;
    this.opts = opts;
    this.readyState = 0;
    this.sent = [];
    MockBidiWebSocket.instances.push(this);
  }
  send(data) { this.sent.push(data); }
  close(code = 1000, reason = '') {
    if (this.readyState === 3) return;
    this.readyState = 3;
    const ev = new Event('close');
    ev.code = code;
    ev.reason = reason;
    this.dispatchEvent(ev);
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  receiveText(text) {
    const ev = new Event('message');
    ev.data = text;
    this.dispatchEvent(ev);
  }
  receiveJson(obj) {
    this.receiveText(JSON.stringify(obj));
  }
}

async function flushMicrotasks() {
  await new Promise((r) => setImmediate(r));
}

describe('createCapabilityUsageTracker', () => {
  it('aggregates numeric counters per bucket and returns null when empty', () => {
    let now = 10_000;
    const tracker = createCapabilityUsageTracker({ nowImpl: () => now });
    assert.equal(tracker.peekDelta(), null);
    assert.equal(tracker.getSummary().calls, 0);

    assert.equal(tracker.record({
      capability: 'speech.tts',
      provider: 'volcengine',
      model: 'doubao-seed-tts-3.0',
      featureTag: 'stackchan',
      ok: true,
      units: 24,
      audioDurationMs: 1200,
      latencyMs: 310,
    }), true);
    assert.equal(tracker.record({
      capability: 'speech.tts',
      provider: 'volcengine',
      model: 'doubao-seed-tts-3.0',
      featureTag: 'stackchan',
      ok: false,
      fallback: true,
      units: 10,
      audioDurationMs: 0,
      latencyMs: 540,
    }), true);
    assert.equal(tracker.record({
      capability: 'speech.asr',
      provider: 'azure-ws',
      model: 'azure-ws-v1:zh-CN',
      ok: true,
      units: 32000,
      audioDurationMs: 1000,
      latencyMs: 220,
    }), true);

    const summary = tracker.getSummary();
    assert.equal(summary.pendingBuckets, 2);
    assert.equal(summary.calls, 3);
    assert.equal(summary.errors, 1);
    assert.equal(summary.fallbacks, 1);
    assert.equal(summary.maxLatencyMs, 540);

    const snap = tracker.peekDelta();
    assert.ok(snap?.id);
    assert.equal(snap.items.length, 2);
    assert.deepEqual(snap.items[0], {
      capability: 'speech.tts',
      provider: 'volcengine',
      model: 'doubao-seed-tts-3.0',
      featureTag: 'stackchan',
      calls: 2,
      errors: 1,
      fallbacks: 1,
      units: 34,
      audioDurationMs: 1200,
      totalLatencyMs: 850,
      maxLatencyMs: 540,
    });
    assert.deepEqual(snap.items[1], {
      capability: 'speech.asr',
      provider: 'azure',
      model: 'azure-ws-v1:zh-CN',
      featureTag: 'stackchan',
      calls: 1,
      errors: 0,
      fallbacks: 0,
      units: 32000,
      audioDurationMs: 1000,
      totalLatencyMs: 220,
      maxLatencyMs: 220,
    });
  });

  it('caps distinct buckets at maxBuckets and folds overflow into _overflow without dropping counts', () => {
    const tracker = createCapabilityUsageTracker({ maxBuckets: 3 });
    for (let i = 1; i <= 6; i += 1) {
      tracker.record({
        capability: 'speech.tts',
        provider: 'volcengine',
        model: `model-${i}`,
        units: i * 10,
        latencyMs: i * 100,
      });
    }

    const snap = tracker.peekDelta();
    assert.ok(snap);
    assert.equal(snap.items.length, 3);
    const totalCalls = snap.items.reduce((s, item) => s + item.calls, 0);
    const totalUnits = snap.items.reduce((s, item) => s + item.units, 0);
    assert.equal(totalCalls, 6);
    assert.equal(totalUnits, 210);

    const overflow = snap.items.find((item) => item.model === '_overflow');
    assert.ok(overflow, 'expected _overflow bucket');
    assert.equal(overflow.provider, 'unknown');
    assert.equal(overflow.featureTag, '_overflow');
    assert.equal(overflow.calls, 4);
    assert.equal(overflow.units, 180);

    assert.equal(tracker.ackDelta(snap), true);
    assert.equal(tracker.peekDelta(), null);
  });

  it('enforces privacy invariants: strips raw text/transcripts/secrets and bounds string lengths', () => {
    const tracker = createCapabilityUsageTracker();
    // Invalid capability is ignored completely
    assert.equal(tracker.record({ capability: 'secret.leak', provider: 'volcengine', units: 99 }), false);

    tracker.record({
      capability: 'speech.tts',
      provider: 'other-provider',
      model: 'Bearer sk-super-secret-token-12345',
      featureTag: 'https://evil.test?api_key=secret999',
      text: 'TOP_SECRET_USER_PROMPT',
      transcript: 'TOP_SECRET_TRANSCRIPT',
      audio: Buffer.from('RAW_AUDIO_BYTES'),
      apiKey: 'sk-live-secret-key',
      token: 'eyJhbGciOiJIUzI1NiJ9',
      units: 12,
      latencyMs: 95,
    });
    tracker.record({
      capability: 'speech.asr',
      provider: 'azure',
      model: `${'m'.repeat(90)}`,
      featureTag: `StackChan_${'t'.repeat(80)}`,
      units: 6400,
      latencyMs: 120,
    });

    const snap = tracker.peekDelta();
    const serialized = JSON.stringify(snap);
    assert.equal(serialized.includes('TOP_SECRET'), false);
    assert.equal(serialized.includes('RAW_AUDIO_BYTES'), false);
    assert.equal(serialized.includes('sk-live-secret'), false);
    assert.equal(serialized.includes('sk-super-secret'), false);
    assert.equal(serialized.includes('secret999'), false);
    assert.equal(serialized.includes('eyJhbGci'), false);

    const first = snap.items[0];
    assert.equal(first.provider, 'unknown');
    assert.equal(first.model, '');
    assert.equal(first.featureTag, 'stackchan');
    assert.deepEqual(Object.keys(first).sort(), [
      'audioDurationMs',
      'calls',
      'capability',
      'errors',
      'fallbacks',
      'featureTag',
      'maxLatencyMs',
      'model',
      'provider',
      'totalLatencyMs',
      'units',
    ]);

    const second = snap.items[1];
    assert.equal(second.model.length, 64);
    assert.equal(second.featureTag.length, 48);
  });

  it('preserves concurrent records during in-flight heartbeat and retains data on failed heartbeats', () => {
    const tracker = createCapabilityUsageTracker();
    tracker.record({ capability: 'speech.tts', provider: 'volcengine', model: 'doubao-seed-tts-3.0', units: 20, latencyMs: 500 });

    // Heartbeat #1 fails (not acked)
    const failedSnap = tracker.peekDelta();
    assert.equal(failedSnap.items[0].calls, 1);

    // Another call arrives before retry
    tracker.record({ capability: 'speech.tts', provider: 'volcengine', model: 'doubao-seed-tts-3.0', units: 30, latencyMs: 400 });

    // Heartbeat #2 peeks combined counts
    const snap2 = tracker.peekDelta();
    assert.equal(snap2.items[0].calls, 2);
    assert.equal(snap2.items[0].units, 50);
    assert.equal(snap2.items[0].totalLatencyMs, 900);
    assert.equal(snap2.items[0].maxLatencyMs, 500);

    // Concurrent record arrives WHILE Heartbeat #2 is in flight (smaller latency + new bucket)
    tracker.record({ capability: 'speech.tts', provider: 'volcengine', model: 'doubao-seed-tts-3.0', units: 7, latencyMs: 180 });
    tracker.record({ capability: 'speech.asr', provider: 'azure', model: 'azure-ws-v1:zh-CN', units: 3200, latencyMs: 150 });

    // Heartbeat #2 succeeds -> ackDelta drains ONLY snap2 counts
    assert.equal(tracker.ackDelta(snap2), true);
    // Re-acking same snapshot is idempotent no-op
    assert.equal(tracker.ackDelta(snap2), false);

    const nextSnap = tracker.peekDelta();
    assert.equal(nextSnap.items.length, 2);
    assert.deepEqual(nextSnap.items[0], {
      capability: 'speech.tts',
      provider: 'volcengine',
      model: 'doubao-seed-tts-3.0',
      featureTag: 'stackchan',
      calls: 1,
      errors: 0,
      fallbacks: 0,
      units: 7,
      audioDurationMs: 0,
      totalLatencyMs: 180,
      maxLatencyMs: 180,
    });
    assert.equal(nextSnap.items[1].capability, 'speech.asr');
    assert.equal(nextSnap.items[1].units, 3200);

    assert.equal(tracker.ackDelta(nextSnap), true);
    assert.equal(tracker.peekDelta(), null);
  });

  it('registers src/capabilityUsageTracker.mjs in GATEWAY_BUNDLE_FILES and builds cleanly', () => {
    assert.ok(GATEWAY_BUNDLE_FILES.includes('src/capabilityUsageTracker.mjs'));
    const bundle = buildGatewayBundle();
    assert.equal(bundle.fileCount, GATEWAY_BUNDLE_FILES.length);
  });
});

describe('createHubDeviceSync capabilityUsageDelta upload', () => {
  it('uploads capabilityUsageDelta, retains on 503/network failure, and preserves concurrent increments on 200', async () => {
    const tracker = createCapabilityUsageTracker();
    const postedBodies = [];
    let attempt = 0;

    const sync = createHubDeviceSync({
      hubUrl: 'https://hub.example.test',
      hostToken: 'tok-usage',
      deviceId: 'stackchan-usage-01',
      gateway: { getStatus: () => ({ connectedDevices: [] }) },
      usageTracker: tracker,
      logger: { warn() {} },
      fetchImpl: async (_url, init) => {
        attempt += 1;
        postedBodies.push(JSON.parse(init.body));
        if (attempt === 1) return makeJsonResponse(200, { ok: true, commands: [] }); // empty heartbeat
        if (attempt === 2) return makeJsonResponse(503, { error: 'service unavailable' }); // 503 -> retain
        if (attempt === 3) throw new Error('ECONNRESET'); // network error -> retain
        if (attempt === 4) {
          // Concurrent increment while HTTP 200 is in flight
          tracker.record({
            capability: 'speech.tts',
            provider: 'volcengine',
            model: 'doubao-seed-tts-3.0',
            units: 11,
            latencyMs: 140,
          });
          return makeJsonResponse(200, { ok: true, commands: [] });
        }
        return makeJsonResponse(200, { ok: true, commands: [] });
      },
    });

    // 1. Empty tracker -> heartbeat omits capabilityUsageDelta
    assert.equal((await sync.beat()).ok, true);
    assert.equal('capabilityUsageDelta' in postedBodies[0], false);

    // 2. Record event -> 503 does not ack
    tracker.record({ capability: 'speech.tts', provider: 'volcengine', model: 'doubao-seed-tts-3.0', units: 25, latencyMs: 300 });
    const res503 = await sync.beat();
    assert.equal(res503.ok, false);
    assert.equal(res503.status, 503);
    assert.equal(postedBodies[1].capabilityUsageDelta[0].calls, 1);
    assert.equal(tracker.getSummary().calls, 1);

    // 3. Network error does not ack
    const resErr = await sync.beat();
    assert.equal(resErr.ok, false);
    assert.equal(postedBodies[2].capabilityUsageDelta[0].units, 25);
    assert.equal(tracker.getSummary().calls, 1);

    // 4. Succeeds with HTTP 200 while concurrent increment arrives -> drains 25, keeps 11
    const res200 = await sync.beat();
    assert.equal(res200.ok, true);
    assert.equal(postedBodies[3].capabilityUsageDelta[0].units, 25);
    assert.equal(tracker.getSummary().calls, 1);
    assert.equal(tracker.getSummary().units, 11);

    // 5. Next heartbeat flushes the concurrent increment
    assert.equal((await sync.beat()).ok, true);
    assert.equal(postedBodies[4].capabilityUsageDelta[0].calls, 1);
    assert.equal(postedBodies[4].capabilityUsageDelta[0].units, 11);
    assert.equal(postedBodies[4].capabilityUsageDelta[0].maxLatencyMs, 140);

    // 6. Drained -> omits capabilityUsageDelta again
    assert.equal((await sync.beat()).ok, true);
    assert.equal('capabilityUsageDelta' in postedBodies[5], false);
  });

  it('supports explicit getCapabilityUsageDelta and ackCapabilityUsageDelta callbacks', async () => {
    const tracker = createCapabilityUsageTracker();
    tracker.record({ capability: 'speech.asr', provider: 'volcengine', model: 'seed-asr-realtime-2.0', units: 16000, audioDurationMs: 500, latencyMs: 210 });
    let ackCount = 0;
    const posted = [];
    const sync = createHubDeviceSync({
      hubUrl: 'https://hub.example.test',
      hostToken: 'tok-cb',
      deviceId: 'stackchan-cb-01',
      gateway: { getStatus: () => ({ connectedDevices: [] }) },
      getCapabilityUsageDelta: () => tracker.peekDelta(),
      ackCapabilityUsageDelta: (snap) => { ackCount += 1; tracker.ackDelta(snap); },
      fetchImpl: async (_url, init) => {
        posted.push(JSON.parse(init.body));
        return makeJsonResponse(200, { ok: true, commands: [] });
      },
    });
    assert.equal((await sync.beat()).ok, true);
    assert.equal(ackCount, 1);
    assert.equal(posted[0].capabilityUsageDelta[0].capability, 'speech.asr');
    assert.equal(tracker.peekDelta(), null);
  });
});

describe('Direct-edge speech tracking (zero double counting with Hub proxy)', () => {
  it('records direct TTS synthesize/stream/bidirectional calls and never double-counts Hub /api/speech/tts proxy calls', async () => {
    MockBidiWebSocket.instances = [];
    let now = 50_000;
    let hubTtsCalls = 0;

    const directProvider = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'tok-direct',
      speechProvider: 'volcengine',
      directSpeech: true,
      wsImpl: MockBidiWebSocket,
      nowImpl: () => now,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('/api/speech/token')) {
          return makeJsonResponse(200, {
            provider: 'volcengine',
            token: 'volc-api-key',
            defaultVoice: 'multi_female_tuanzi_v3_uranus_bigtts',
            tts3HttpEndpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech',
            tts3WsEndpoint: 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech',
            expiresInSeconds: 300,
          });
        }
        if (u.includes('voice.cn-beijing.volces.com')) {
          now += 85;
          const pcm = Buffer.alloc(3200, 0x11).toString('base64');
          return makeJsonResponse(200, `{"event":"audio","audio":"${pcm}"}\n{"event":"final","reason":"TTS_STREAM_FINAL_REASON_CLOSED"}\n`);
        }
        if (u.endsWith('/api/speech/tts')) {
          hubTtsCalls += 1;
          return makeBinaryResponse(200, Buffer.from('hub-audio'), 'audio/ogg', { 'x-speech-provider': 'volcengine' });
        }
        throw new Error(`Unexpected URL: ${u}`);
      },
    });

    // 1. Direct buffered synthesize
    await directProvider.synthesize('你好世界');
    assert.equal(hubTtsCalls, 0);

    // 2. Direct HTTP streaming synthesizeStream
    const streamRes = await directProvider.synthesizeStream('流式播报测试');
    const streamChunks = [];
    for await (const c of streamRes.chunks) streamChunks.push(c);
    assert.equal(streamChunks.length, 1);

    // 3. Direct Bidirectional WS TTS
    const bidi = await directProvider.openBidirectionalTtsStream();
    const ws = MockBidiWebSocket.instances[0];
    ws.open();
    ws.receiveJson({ event: 'ready' });
    bidi.sendText('第一句');
    bidi.sendText('第二句');
    bidi.finishInput();
    now += 120;
    ws.receiveJson({ event: 'audio', audio: Buffer.alloc(6400, 0x22).toString('base64') });
    ws.receiveJson({ event: 'final', reason: 'TTS_STREAM_FINAL_REASON_CLOSED' });
    const bidiChunks = [];
    for await (const c of bidi) bidiChunks.push(c);
    assert.equal(bidiChunks.length, 1);

    // 4. Pre-warmed bidirectional WS aborted with zero text sent must NOT record
    const unusedBidi = await directProvider.openBidirectionalTtsStream();
    unusedBidi.abort();

    const snap = directProvider.usageTracker.peekDelta();
    assert.ok(snap);
    assert.equal(snap.items.length, 1);
    assert.equal(snap.items[0].capability, 'speech.tts');
    assert.equal(snap.items[0].provider, 'volcengine');
    assert.equal(snap.items[0].model, 'doubao-seed-tts-3.0');
    assert.equal(snap.items[0].calls, 3);
    assert.equal(snap.items[0].errors, 0);
    assert.equal(snap.items[0].units, '你好世界'.length + '流式播报测试'.length + '第一句'.length + '第二句'.length);
    assert.equal(snap.items[0].audioDurationMs, 100 + 200);

    // 5. Fallback to Hub /api/speech/tts when token issuance returns 403 must NOT record on gateway
    let fallbackHubCalls = 0;
    const fallbackProvider = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'tok-unauth',
      speechProvider: 'volcengine',
      directSpeech: true,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('/api/speech/token')) {
          return makeJsonResponse(403, { code: 'SPEECH_TOKEN_HOST_NOT_AUTHORIZED', error: 'Host not authorized' });
        }
        if (u.endsWith('/api/speech/tts')) {
          fallbackHubCalls += 1;
          return makeBinaryResponse(200, Buffer.from('hub-fallback-audio'), 'audio/ogg', { 'x-speech-provider': 'volcengine' });
        }
        throw new Error(`Unexpected URL: ${u}`);
      },
    });
    const fbRes = await fallbackProvider.synthesize('回退到云端');
    assert.equal(fallbackHubCalls, 1);
    assert.equal(fbRes.audio.toString('utf8'), 'hub-fallback-audio');
    assert.equal(fallbackProvider.usageTracker.peekDelta(), null);

    // 5b. directSpeech: false (Hub proxy mode) must NOT record on gateway
    let proxyHubCalls = 0;
    const proxyProvider = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'tok-proxy',
      speechProvider: 'volcengine',
      directSpeech: false,
      fetchImpl: async (url) => {
        if (String(url).endsWith('/api/speech/tts')) {
          proxyHubCalls += 1;
          return makeBinaryResponse(200, Buffer.from('hub-proxy-audio'), 'audio/ogg', { 'x-speech-provider': 'volcengine' });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    const proxyRes = await proxyProvider.synthesize('云端代理模式');
    assert.equal(proxyHubCalls, 1);
    assert.equal(proxyRes.audio.toString('utf8'), 'hub-proxy-audio');
    assert.equal(proxyProvider.usageTracker.peekDelta(), null);

    // 6. Direct upstream 500 error (no fallback) DOES record error count
    const errProvider = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'tok-err',
      speechProvider: 'azure',
      directSpeech: true,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('/api/speech/token')) {
          return makeJsonResponse(200, { provider: 'azure', token: 'az-tok', region: 'eastus', expiresInSeconds: 300 });
        }
        return makeJsonResponse(500, 'upstream boom');
      },
    });
    await assert.rejects(() => errProvider.synthesize('失败测试'), /Azure direct TTS failed/);
    const errSnap = errProvider.usageTracker.peekDelta();
    assert.equal(errSnap.items.length, 1);
    assert.equal(errSnap.items[0].provider, 'azure');
    assert.equal(errSnap.items[0].calls, 1);
    assert.equal(errSnap.items[0].errors, 1);
    assert.equal(errSnap.items[0].units, '失败测试'.length);
  });

  it('records direct streaming ASR usage once per session on finish() even if finish() is called twice', async () => {
    MockBidiWebSocket.instances = [];
    const usageTracker = createCapabilityUsageTracker();
    const manager = createStreamingAsrManager({
      speechProvider: {
        configured: true,
        usageTracker,
        getAsrProvider: () => 'volcengine',
        issueToken: async () => ({
          token: 'volc-key',
          endpoint: 'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime',
          model: 'seed-asr-realtime-2.5-261225',
          expiresInSeconds: 300,
        }),
      },
      WebSocketImpl: MockBidiWebSocket,
      batchFrames: 1,
      logger: { warn() {} },
    });

    const session = manager.startSession({ audioFormat: 'pcm', audioSampleRate: 16000, audioChannels: 1 });
    await flushMicrotasks();
    const ws = MockBidiWebSocket.instances[0];
    ws.open();
    ws.receiveJson({ type: 'session.created' });
    session.pushChunk(Buffer.alloc(3200, 0x01));
    await session.flush();
    ws.receiveJson({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '你好小鸡蛋',
      usage: { audio_duration_ms: 120 },
    });
    ws.receiveJson({ type: 'session.closed' });

    const r1 = await session.finish({ timeoutMs: 500 });
    const r2 = await session.finish({ timeoutMs: 500 });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);

    const snap = usageTracker.peekDelta();
    assert.ok(snap);
    assert.equal(snap.items.length, 1);
    assert.equal(snap.items[0].capability, 'speech.asr');
    assert.equal(snap.items[0].provider, 'volcengine');
    assert.equal(snap.items[0].model, 'seed-asr-realtime-2.5-261225');
    assert.equal(snap.items[0].featureTag, 'stackchan');
    assert.equal(snap.items[0].calls, 1);
    assert.equal(snap.items[0].errors, 0);
    assert.equal(snap.items[0].units, 3200);
    assert.equal(snap.items[0].audioDurationMs, 120);
  });

  it('records direct Azure WS streaming ASR usage once per session with PCM duration fallback', async () => {
    MockBidiWebSocket.instances = [];
    const usageTracker = createCapabilityUsageTracker();
    const manager = createStreamingAsrManager({
      speechProvider: {
        configured: true,
        usageTracker,
        getAsrProvider: () => 'azure',
        issueToken: async () => ({ token: 'az-tok', region: 'eastus', expiresInSeconds: 300 }),
      },
      WebSocketImpl: MockBidiWebSocket,
      batchFrames: 1,
      language: 'zh-CN',
      logger: { warn() {} },
    });

    const session = manager.startSession({ audioFormat: 'pcm', audioSampleRate: 16000, audioChannels: 1 });
    await flushMicrotasks();
    const ws = MockBidiWebSocket.instances[0];
    ws.open();
    session.pushChunk(Buffer.alloc(32000, 0x02));
    await session.flush();
    ws.receiveText('Path:speech.phrase\r\nContent-Type:application/json\r\n\r\n{"RecognitionStatus":"Success","DisplayText":"测试语音"}');
    ws.receiveText('Path:turn.end\r\n\r\n{}');

    const [r1, r2] = await Promise.all([session.finish({ timeoutMs: 500 }), session.finish({ timeoutMs: 500 })]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);

    const snap = usageTracker.peekDelta();
    assert.ok(snap);
    assert.equal(snap.items.length, 1);
    assert.equal(snap.items[0].capability, 'speech.asr');
    assert.equal(snap.items[0].provider, 'azure');
    assert.equal(snap.items[0].model, 'azure-ws-v1:zh-CN');
    assert.equal(snap.items[0].calls, 1);
    assert.equal(snap.items[0].errors, 0);
    assert.equal(snap.items[0].units, 32000);
    assert.equal(snap.items[0].audioDurationMs, 1000);
  });

  it('keeps _overflow buckets isolated per capability so speech.asr PCM bytes never merge into speech.tts', () => {
    const tracker = createCapabilityUsageTracker({ maxBuckets: 3 });
    for (let i = 0; i < 4; i += 1) {
      tracker.record({ capability: 'speech.tts', provider: 'volcengine', model: `tts-m-${i}`, units: 10, latencyMs: 50 });
    }
    tracker.record({ capability: 'speech.asr', provider: 'volcengine', model: 'seed-asr-realtime-2.0', units: 320_000, audioDurationMs: 10_000, latencyMs: 120 });

    const snap = tracker.peekDelta();
    assert.ok(snap);
    assert.ok(snap.items.length <= 3);
    const ttsUnits = snap.items.filter((x) => x.capability === 'speech.tts').reduce((s, x) => s + x.units, 0);
    const asrItems = snap.items.filter((x) => x.capability === 'speech.asr');
    assert.equal(ttsUnits, 40, 'TTS units must remain 40 chars and never absorb ASR PCM bytes');
    assert.equal(asrItems.length, 1);
    assert.equal(asrItems[0].units, 320_000);
    assert.equal(asrItems[0].audioDurationMs, 10_000);
  });

  it('handles per-capability overflow safely under active in-flight snapshots and never exceeds maxBuckets per peekDelta', () => {
    // 1. Same-capability reclaim when full without active snapshots (2 TTS + 1 ASR + 1 TTS with maxBuckets: 3)
    const t1 = createCapabilityUsageTracker({ maxBuckets: 3 });
    t1.record({ capability: 'speech.tts', provider: 'volcengine', model: 'tts-0', units: 10, latencyMs: 40 });
    t1.record({ capability: 'speech.tts', provider: 'volcengine', model: 'tts-1', units: 20, latencyMs: 60 });
    t1.record({ capability: 'speech.asr', provider: 'volcengine', model: 'asr-0', units: 32_000, audioDurationMs: 1000, latencyMs: 80 });
    t1.record({ capability: 'speech.tts', provider: 'volcengine', model: 'tts-2', units: 30, latencyMs: 90 });

    const s1 = t1.peekDelta();
    assert.ok(s1);
    assert.equal(s1.items.length, 3, 'same-capability reclaim keeps total buckets <= maxBuckets');
    assert.equal(s1.items.filter((x) => x.capability === 'speech.tts').reduce((s, x) => s + x.units, 0), 60);
    assert.equal(s1.items.filter((x) => x.capability === 'speech.asr').reduce((s, x) => s + x.units, 0), 32_000);
    assert.equal(t1.ackDelta(s1), true);
    assert.equal(t1.peekDelta(), null);

    // 2. All buckets pinned by an active in-flight snapshot: new capability overflow does NOT throw,
    // peekDelta caps at maxBuckets, and subsequent heartbeat delivers the remaining excess bucket losslessly
    const t2 = createCapabilityUsageTracker({ maxBuckets: 3 });
    for (let i = 0; i < 4; i += 1) {
      t2.record({ capability: 'speech.tts', provider: 'volcengine', model: `tts-${i}`, units: 10, latencyMs: 50 });
    }
    const inflight = t2.peekDelta();
    assert.equal(inflight.items.length, 3);

    // Record speech.asr while all 3 TTS buckets are pinned in inflight snapshot
    assert.equal(
      t2.record({ capability: 'speech.asr', provider: 'volcengine', model: 'asr-live', units: 64_000, audioDurationMs: 2000, latencyMs: 110 }),
      true,
    );
    // Secondary peek while still capped at maxBuckets (never emits >3 items)
    const boundedPeek = t2.peekDelta();
    assert.ok(boundedPeek.items.length <= 3);

    assert.equal(t2.ackDelta(inflight), true);
    const nextSnap = t2.peekDelta();
    assert.ok(nextSnap);
    assert.equal(nextSnap.items.length, 1);
    assert.equal(nextSnap.items[0].capability, 'speech.asr');
    assert.equal(nextSnap.items[0].units, 64_000);
    assert.equal(nextSnap.items[0].audioDurationMs, 2000);
    assert.equal(t2.ackDelta(nextSnap), true);
    assert.equal(t2.peekDelta(), null);
  });

  it('populates audioDurationMs on direct Azure REST STT from Azure Duration ticks or PCM byte-rate fallback', async () => {
    const usageTracker = createCapabilityUsageTracker();
    const provider = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-tok',
      directSpeech: true,
      speechProvider: 'azure',
      usageTracker,
      fetchImpl: async (url) => {
        if (String(url).endsWith('/api/speech/token')) {
          return new Response(JSON.stringify({ provider: 'azure', token: 'az-tok', region: 'eastus', expiresInSeconds: 600 }), { status: 200 });
        }
        if (String(url).includes('eastus.stt.speech.microsoft.com')) {
          return new Response(JSON.stringify({ RecognitionStatus: 'Success', DisplayText: '你好', Duration: 100_000_000 }), { status: 200 });
        }
        throw new Error(`unexpected url: ${url}`);
      },
    });
    const res = await provider.transcribe(Buffer.alloc(320_044, 0x01), { diarization: false });
    assert.equal(res.text, '你好');
    const snap = usageTracker.peekDelta();
    assert.ok(snap);
    assert.equal(snap.items[0].capability, 'speech.asr');
    assert.equal(snap.items[0].provider, 'azure');
    assert.equal(snap.items[0].audioDurationMs, 10_000);
  });
});
