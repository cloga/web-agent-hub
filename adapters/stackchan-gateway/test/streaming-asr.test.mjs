import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildAzureWsTextMessage,
  buildAzureWsBinaryAudioFrame,
  parseAzureWsTextMessage,
  buildStreamingWavHeader,
  createStreamingAsrManager,
} from '../src/streamingAsr.mjs';
import { createHubSpeechProvider } from '../src/speech.mjs';
import { createSpeechTokenManager } from '../src/speechTokenManager.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';
import { createFakeWebSocketClass, createFakeVolcWebSocketClass, flushMicrotasks } from './fakeAsrSocket.mjs';

function parseBinaryFrame(buf) {
  assert.ok(Buffer.isBuffer(buf), 'expected binary frame Buffer');
  const headerLen = buf.readUInt16BE(0);
  const headerText = buf.subarray(2, 2 + headerLen).toString('ascii');
  const payload = buf.subarray(2 + headerLen);
  return { headerLen, headerText, payload };
}

it('recovers only unfinalized PCM with Azure REST when a Volcengine tail times out', async () => {
  const { FakeWebSocket, instances } = createFakeVolcWebSocketClass();
  const calls = [];
  const manager = createStreamingAsrManager({
    WebSocketImpl: FakeWebSocket,
    volcengineConfig: { apiKey: 'test' },
    speechProvider: {
      configured: true,
      getAsrProvider: () => 'auto',
      resolveAsrProvider: () => 'azure',
      transcribe: async (wav, opts) => {
        calls.push({ wav, opts });
        return { text: 'tail' };
      },
    },
  });
  const session = manager.startSession({ audioFormat: 'pcm', audioSampleRate: 16000 });
  await flushMicrotasks();
  const [ws] = instances;
  ws.open();
  ws.receiveJson({ type: 'session.created' });
  const tail = Buffer.alloc(32000, 2);
  session.pushChunk(Buffer.alloc(64000, 1));
  session.pushChunk(tail);
  await session.flush();
  ws.receiveJson({ type: 'input_audio_buffer.speech_stopped', item_id: 'a', audio_end_ms: 2000 });
  ws.receiveJson({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'a', transcript: 'hello' });
  ws.receiveJson({ type: 'conversation.item.input_audio_transcription.partial', item_id: 'b', partial_transcript: 'not final' });
  const result = await session.finish({ timeoutMs: 20 });
  assert.equal(result.text, 'hello tail');
  assert.equal(result.provider, 'volcengine-ws');
  assert.equal(result.metrics.finalSegmentsCount, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.provider, 'azure');
  assert.deepEqual(calls[0].wav.subarray(44), tail);
  assert.equal(result.metrics.reason, 'timeout');
  assert.equal(result.metrics.fallbackUsed, true);
  assert.equal(result.metrics.partialSafetyNetUsed, false);
});

describe('streamingAsr framing helpers', () => {
  it('buildAzureWsTextMessage formats CRLF headers and body', () => {
    const text = buildAzureWsTextMessage(
      { Path: 'speech.config', 'X-RequestId': 'req1', Ignored: undefined },
      '{"ok":true}',
    );
    assert.equal(text, 'Path:speech.config\r\nX-RequestId:req1\r\n\r\n{"ok":true}');

    const empty = buildAzureWsTextMessage({ Path: 'turn.start' });
    assert.equal(empty, 'Path:turn.start\r\n\r\n');
  });

  it('buildAzureWsBinaryAudioFrame encodes uint16BE header length, ASCII headers, and payload/EOF', () => {
    const pcm = Buffer.from([1, 2, 3, 4]);
    const frame = buildAzureWsBinaryAudioFrame('abc123', pcm);
    const parsed = parseBinaryFrame(frame);
    assert.match(parsed.headerText, /^Path:audio\r\nX-RequestId:abc123\r\nX-Timestamp:[^\r\n]+\r\nContent-Type:audio\/wav\r\n$/);
    assert.deepEqual(parsed.payload, pcm);

    const eof = buildAzureWsBinaryAudioFrame('abc123', Buffer.alloc(0));
    const parsedEof = parseBinaryFrame(eof);
    assert.equal(parsedEof.payload.length, 0);
  });

  it('parseAzureWsTextMessage parses CRLF/LF headers, lowercases keys, and safely parses JSON', () => {
    const crlf = parseAzureWsTextMessage(
      'Path:speech.hypothesis\r\nX-RequestId: R1\r\nContent-Type: application/json\r\n\r\n{"Text":"你好"}',
    );
    assert.equal(crlf.path, 'speech.hypothesis');
    assert.equal(crlf.headers['x-requestid'], 'R1');
    assert.deepEqual(crlf.body, { Text: '你好' });
    assert.equal(crlf.rawBody, '{"Text":"你好"}');

    const lf = parseAzureWsTextMessage('Path:turn.end\nX-RequestId:R2\n\n{}');
    assert.equal(lf.path, 'turn.end');
    assert.deepEqual(lf.body, {});

    const badJson = parseAzureWsTextMessage('Path:custom\r\n\r\nnot-json');
    assert.equal(badJson.path, 'custom');
    assert.equal(badJson.body, null);
    assert.equal(badJson.rawBody, 'not-json');
  });

  it('buildStreamingWavHeader returns a 44-byte RIFF/WAVE header with dataSize=0 and chunkSize=36', () => {
    const hdr = buildStreamingWavHeader({ sampleRate: 16000, channels: 1, bitsPerSample: 16 });
    assert.equal(hdr.length, 44);
    assert.equal(hdr.toString('ascii', 0, 4), 'RIFF');
    assert.equal(hdr.readUInt32LE(4), 36);
    assert.equal(hdr.toString('ascii', 8, 12), 'WAVE');
    assert.equal(hdr.toString('ascii', 12, 16), 'fmt ');
    assert.equal(hdr.readUInt16LE(20), 1);
    assert.equal(hdr.readUInt16LE(22), 1);
    assert.equal(hdr.readUInt32LE(24), 16000);
    assert.equal(hdr.readUInt32LE(28), 32000);
    assert.equal(hdr.readUInt16LE(32), 2);
    assert.equal(hdr.readUInt16LE(34), 16);
    assert.equal(hdr.toString('ascii', 36, 40), 'data');
    assert.equal(hdr.readUInt32LE(40), 0);
  });
});

describe('createStreamingAsrManager', () => {
  it('reports availability accurately and returns null when unavailable', () => {
    const { FakeWebSocket } = createFakeWebSocketClass();
    const disabled = createStreamingAsrManager({
      speechProvider: { issueToken: async () => ({ token: 't', region: 'eastus' }) },
      WebSocketImpl: FakeWebSocket,
      enabled: false,
    });
    assert.equal(disabled.isAvailable(), false);
    assert.equal(disabled.startSession({}), null);

    const noTokenFn = createStreamingAsrManager({
      speechProvider: {},
      WebSocketImpl: FakeWebSocket,
      enabled: true,
    });
    assert.equal(noTokenFn.isAvailable(), false);
    assert.equal(noTokenFn.startSession({}), null);

    const noWs = createStreamingAsrManager({
      speechProvider: { issueToken: async () => ({ token: 't', region: 'eastus' }) },
      WebSocketImpl: null,
      enabled: true,
    });
    assert.equal(noWs.isAvailable(), false);

    const volcOnly = createStreamingAsrManager({
      speechProvider: {
        issueToken: async () => ({ token: 'volc-tok', endpoint: 'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime' }),
        getAsrProvider: () => 'volcengine',
      },
      WebSocketImpl: FakeWebSocket,
      enabled: true,
    });
    assert.equal(volcOnly.isAvailable(), true);
    assert.equal(volcOnly.resolveBackend(), 'volcengine');

    const volcUnconfigured = createStreamingAsrManager({
      speechProvider: {
        getAsrProvider: () => 'volcengine',
      },
      WebSocketImpl: FakeWebSocket,
      enabled: true,
    });
    assert.equal(volcUnconfigured.isAvailable(), false);
    assert.equal(volcUnconfigured.startSession({}), null);
  });

  it('caches STS token across sessions, streams handshake + WAV + PCM + EOF, emits partials, and resolves on turn.end', async () => {
    const { FakeWebSocket, instances } = createFakeWebSocketClass();
    let nowMs = 1_000_000;
    let tokenCalls = 0;
    const decodeCalls = [];
    const partials = [];

    const manager = createStreamingAsrManager({
      speechProvider: {
        async issueToken(opts) {
          tokenCalls += 1;
          assert.equal(opts.provider, 'azure');
          return { token: `tok-${tokenCalls}`, region: 'eastasia', expiresInSeconds: 600 };
        },
      },
      audioCodec: {
        async decodeOpusToPcm16(chunks) {
          decodeCalls.push(chunks.length);
          return Buffer.concat(chunks.map((c) => Buffer.concat([c, c])));
        },
      },
      WebSocketImpl: FakeWebSocket,
      language: 'zh-CN',
      batchFrames: 2,
      nowImpl: () => nowMs,
      logger: { warn() {} },
    });

    assert.equal(manager.isAvailable(), true);
    const device = { audioFormat: 'opus', audioSampleRate: 16000, audioChannels: 1, audioFrameDurationMs: 60 };

    // Session 1: startSession returns synchronously before WS opens.
    const s1 = manager.startSession(device, { onPartial: (t) => partials.push(t) });
    assert.ok(s1 && typeof s1.pushChunk === 'function');

    // Push 3 chunks before WS opens -> first 2 decoded as batch, 3rd flushed on finish().
    s1.pushChunk(Buffer.from([0x11, 0x12]));
    s1.pushChunk(Buffer.from([0x21, 0x22]));
    s1.pushChunk(Buffer.from([0x31, 0x32]));

    await flushMicrotasks();
    assert.equal(tokenCalls, 1);
    assert.equal(instances.length, 1);

    const ws1 = instances[0];
    assert.match(ws1.url, /^wss:\/\/eastasia\.stt\.speech\.microsoft\.com\/speech\/recognition\/conversation\/cognitiveservices\/v1\?/);
    assert.match(ws1.url, /language=zh-CN/);
    assert.match(ws1.url, /format=detailed/);
    assert.match(ws1.url, /Authorization=Bearer%20tok-1/);
    assert.match(ws1.url, new RegExp(`X-ConnectionId=${s1.connectionId}`));

    ws1.open();
    await flushMicrotasks();

    // Verify handshake order: speech.config -> speech.context -> 44-byte WAV header -> decoded PCM batch 1
    assert.equal(ws1.sent.length, 4);
    assert.equal(parseAzureWsTextMessage(ws1.sent[0]).path, 'speech.config');
    assert.equal(parseAzureWsTextMessage(ws1.sent[1]).path, 'speech.context');
    const wavFrame = parseBinaryFrame(ws1.sent[2]);
    assert.equal(wavFrame.payload.length, 44);
    assert.equal(wavFrame.payload.toString('ascii', 0, 4), 'RIFF');
    const batch1Frame = parseBinaryFrame(ws1.sent[3]);
    assert.deepEqual(batch1Frame.payload, Buffer.from([0x11, 0x12, 0x11, 0x12, 0x21, 0x22, 0x21, 0x22]));

    // Incoming hypothesis + finalized phrase + turn.end
    ws1.receiveText(buildAzureWsTextMessage({ Path: 'speech.hypothesis' }, JSON.stringify({ Text: '今天天' })));
    ws1.receiveText(buildAzureWsTextMessage({ Path: 'speech.hypothesis' }, JSON.stringify({ Text: '今天天气' })));
    assert.deepEqual(partials, ['今天天', '今天天气']);

    const finishPromise = s1.finish({ timeoutMs: 1000 });
    await flushMicrotasks();

    // Remaining 3rd chunk + empty EOF frame should have been sent.
    assert.equal(ws1.sent.length, 6);
    assert.deepEqual(parseBinaryFrame(ws1.sent[4]).payload, Buffer.from([0x31, 0x32, 0x31, 0x32]));
    assert.equal(parseBinaryFrame(ws1.sent[5]).payload.length, 0);
    assert.deepEqual(decodeCalls, [2, 1]);

    ws1.receiveText(buildAzureWsTextMessage(
      { Path: 'speech.phrase' },
      JSON.stringify({ RecognitionStatus: 'Success', DisplayText: '今天天气怎么样？' }),
    ));
    ws1.receiveText(buildAzureWsTextMessage({ Path: 'turn.end' }, '{}'));

    const res1 = await finishPromise;
    assert.equal(res1.ok, true);
    assert.equal(res1.text, '今天天气怎么样？');
    assert.equal(res1.provider, 'azure-ws');
    assert.equal(res1.partialsCount, 2);
    assert.equal(res1.usedStreaming, true);
    assert.equal(res1.metrics.provider, 'azure-ws');
    assert.equal(res1.metrics.textChars, '今天天气怎么样？'.length);
    assert.equal(ws1.closed, true);

    // Session 2 within cache window reuses tok-1 without calling issueToken again.
    nowMs += 300_000;
    const s2 = manager.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    assert.equal(tokenCalls, 1);
    assert.equal(instances.length, 2);
    const ws2 = instances[1];
    assert.match(ws2.url, /Authorization=Bearer%20tok-1/);
    ws2.open();
    ws2.receiveText(buildAzureWsTextMessage(
      { Path: 'speech.phrase' },
      JSON.stringify({ RecognitionStatus: 'Success', NBest: [{ Display: '第二句测试' }] }),
    ));
    ws2.receiveText(buildAzureWsTextMessage({ Path: 'turn.end' }, '{}'));
    const res2 = await s2.finish({ timeoutMs: 500 });
    assert.equal(res2.ok, true);
    assert.equal(res2.text, '第二句测试');

    // Session 3 inside 60s refresh margin refreshes token -> tok-2.
    nowMs += 250_000; // total elapsed 550s >= 600s - 60s
    const s3 = manager.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    assert.equal(tokenCalls, 2);
    assert.match(instances[2].url, /Authorization=Bearer%20tok-2/);
    s3.abort();
  });

  it('gracefully returns ok:false on token failure without unhandled rejections', async () => {
    const { FakeWebSocket } = createFakeWebSocketClass();
    const manager = createStreamingAsrManager({
      speechProvider: {
        async issueToken() {
          throw new Error('token endpoint 500');
        },
      },
      WebSocketImpl: FakeWebSocket,
      logger: { warn() {} },
    });

    const session = manager.startSession({ audioFormat: 'pcm' });
    session.pushChunk(Buffer.from([1, 2, 3, 4]));
    const res = await session.finish({ timeoutMs: 300 });
    assert.equal(res.ok, false);
    assert.equal(res.text, '');
    assert.equal(res.usedStreaming, true);
    assert.match(res.reason, /token endpoint 500/);
  });

  it('gracefully returns ok:false on WS error, timeout, hypothesis-only close, and abort', async () => {
    const { FakeWebSocket, instances } = createFakeWebSocketClass();
    const manager = createStreamingAsrManager({
      speechProvider: {
        async issueToken() {
          return { token: 'tok', region: 'eastus', expiresInSeconds: 600 };
        },
      },
      WebSocketImpl: FakeWebSocket,
      logger: { warn() {} },
    });

    // 1. WS error
    const sErr = manager.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    instances[0].fail('network reset');
    const errRes = await sErr.finish({ timeoutMs: 300 });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.text, '');
    assert.equal(errRes.reason, 'network reset');

    // 2. Timeout when turn.end never arrives
    const sTimeout = manager.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    instances[1].open();
    const timeoutRes = await sTimeout.finish({ timeoutMs: 30 });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.text, '');
    assert.equal(timeoutRes.reason, 'timeout');
    assert.equal(instances[1].closed, true);

    // 3. Hypothesis-only close (no finalized speech.phrase) -> ok:false so HTTP fallback runs
    const sPartialOnly = manager.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    instances[2].open();
    instances[2].receiveText(buildAzureWsTextMessage({ Path: 'speech.hypothesis' }, JSON.stringify({ Text: '半截话' })));
    instances[2].close();
    const partialRes = await sPartialOnly.finish({ timeoutMs: 300 });
    assert.equal(partialRes.ok, false);
    assert.equal(partialRes.text, '');
    assert.equal(partialRes.partialsCount, 1);

    // 4. abort() and external AbortSignal both resolve pending finish() immediately and clear timer
    const sAbort = manager.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    instances[3].open();
    const pendingFinish = sAbort.finish({ timeoutMs: 5000 });
    await flushMicrotasks();
    sAbort.abort();
    const abortRes = await pendingFinish;
    assert.equal(abortRes.ok, false);
    assert.equal(abortRes.text, '');
    assert.equal(abortRes.reason, 'aborted');
    assert.equal(instances[3].closed, true);

    const sSigAbort = manager.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    instances[4].open();
    const sigCtrl = new AbortController();
    const pendingSigFinish = sSigAbort.finish({ timeoutMs: 10_000, signal: sigCtrl.signal });
    await flushMicrotasks();
    sigCtrl.abort();
    const sigAbortRes = await pendingSigFinish;
    assert.equal(sigAbortRes.ok, false);
    assert.equal(sigAbortRes.reason, 'aborted');
    assert.equal(instances[4].closed, true);
  });

  it('prefers Hub Vault over stray local Volcengine config, honors cached realtimeAsr capabilities, invalidates token cache on 401/403, and preserves structured token errors', async () => {
    const { FakeWebSocket, instances } = createFakeWebSocketClass();
    let volcTokenCalls = 0;
    let azureTokenCalls = 0;

    // 1. Vault-first: explicit volcengine calls Hub issueToken even when local volcengineConfig.apiKey is set
    const hubVolcMgr = createStreamingAsrManager({
      speechProvider: {
        configured: true,
        getAsrProvider: () => 'volcengine',
        async issueToken({ provider }) {
          assert.equal(provider, 'volcengine');
          volcTokenCalls += 1;
          return { token: `hub-volc-tok-${volcTokenCalls}`, expiresInSeconds: 600 };
        },
      },
      volcengineConfig: { apiKey: 'stale-local-key' },
      WebSocketImpl: FakeWebSocket,
      logger: { warn() {} },
    });
    assert.equal(hubVolcMgr.resolveBackend(), 'volcengine');
    const vs1 = hubVolcMgr.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    assert.equal(volcTokenCalls, 1);
    // Simulate WS 401 auth failure -> must invalidate cached volcengine token immediately
    instances[0].emit('error', { message: 'Unexpected server response: 401' });
    const vr1 = await vs1.finish({ timeoutMs: 200 });
    assert.equal(vr1.ok, false);
    assert.equal(vr1.provider, 'volcengine');
    assert.equal(vr1.upstreamStatus, 401);

    const vs2 = hubVolcMgr.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    assert.equal(volcTokenCalls, 2, 'volcengine token cache must be invalidated after 401');
    vs2.abort();

    // 2. Auto mode picks first provider with capabilities.realtimeAsr === true from cached capabilities
    const capsMgr = createStreamingAsrManager({
      speechProvider: {
        configured: true,
        getAsrProvider: () => 'auto',
        issueToken: async () => ({ token: 'tok', region: 'eastus' }),
        getCachedCapabilities: () => ({
          defaultProvider: 'azure',
          providers: {
            azure: { configured: false, capabilities: { realtimeAsr: false } },
            volcengine: { configured: true, capabilities: { realtimeAsr: true } },
          },
        }),
      },
      WebSocketImpl: FakeWebSocket,
      logger: { warn() {} },
    });
    assert.equal(capsMgr.resolveBackend(), 'volcengine');

    // 3. Azure token cache invalidates on 401 WS error AND preserves structured token error fields
    let failNextAzureToken = false;
    const azureMgr = createStreamingAsrManager({
      speechProvider: {
        configured: true,
        getAsrProvider: () => 'azure',
        async issueToken() {
          azureTokenCalls += 1;
          if (failNextAzureToken) {
            throw Object.assign(new Error('Hub Speech token failed (502) [SPEECH_UPSTREAM_ERROR]: Azure 401'), {
              status: 502,
              upstreamStatus: 401,
              code: 'SPEECH_UPSTREAM_ERROR',
              provider: 'azure',
              hint: 'Check Azure Speech key',
            });
          }
          return { token: `az-tok-${azureTokenCalls}`, region: 'eastasia', expiresInSeconds: 600 };
        },
      },
      WebSocketImpl: FakeWebSocket,
      logger: { warn() {} },
    });
    const as1 = azureMgr.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    assert.equal(azureTokenCalls, 1);
    instances[instances.length - 1].fail('Unexpected server response: 401');
    const ar1 = await as1.finish({ timeoutMs: 200 });
    assert.equal(ar1.ok, false);
    assert.equal(ar1.provider, 'azure');
    assert.equal(ar1.upstreamStatus, 401);

    failNextAzureToken = true;
    const as2 = azureMgr.startSession({ audioFormat: 'pcm' });
    const ar2 = await as2.finish({ timeoutMs: 200 });
    assert.equal(azureTokenCalls, 2, 'azure token cache must be invalidated after 401');
    assert.equal(ar2.ok, false);
    assert.equal(ar2.status, 502);
    assert.equal(ar2.upstreamStatus, 401);
    assert.equal(ar2.code, 'SPEECH_UPSTREAM_ERROR');
    assert.equal(ar2.provider, 'azure');
    assert.equal(ar2.hint, 'Check Azure Speech key');
  });

  it('uses stale-while-revalidate capabilities after 30s TTL expiry in auto mode without regressing Volcengine-only routing to Azure', async () => {
    const { FakeWebSocket } = createFakeWebSocketClass();
    let clock = 1_000_000;
    let capsCalls = 0;
    let failCaps = false;
    let nextCaps = {
      ok: true,
      defaultProvider: 'volcengine',
      providers: {
        azure: { configured: false, capabilities: { realtimeAsr: false, tts: false } },
        volcengine: { configured: true, capabilities: { realtimeAsr: true, tts: true } },
      },
    };

    const hubSpeech = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-tok-1',
      speechProvider: 'auto',
      nowImpl: () => clock,
      logger: { warn() {} },
      fetchImpl: async (url) => {
        if (url.endsWith('/api/speech/capabilities')) {
          capsCalls += 1;
          if (failCaps) {
            return {
              ok: false,
              status: 503,
              async text() { return JSON.stringify({ ok: false, code: 'VAULT_READ_FAILED', error: 'transient 503' }); },
            };
          }
          return {
            ok: true,
            status: 200,
            async json() { return nextCaps; },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() { return { token: 'volc-tok', endpoint: 'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime', provider: 'volcengine' }; },
        };
      },
    });

    const mgr = createStreamingAsrManager({
      speechProvider: hubSpeech,
      WebSocketImpl: FakeWebSocket,
      nowImpl: () => clock,
      logger: { warn() {} },
    });

    // Initial warmup populates 30s capabilities cache
    await hubSpeech.getCapabilities();
    assert.equal(capsCalls, 1);
    assert.equal(hubSpeech.isCapabilitiesCacheFresh(), true);
    assert.equal(mgr.resolveBackend(), 'volcengine');
    assert.equal(capsCalls, 1);

    // Advance past 30s TTL: cache is stale, yet resolveBackend() MUST synchronously stay 'volcengine'
    // AND kick off a background capabilities refresh.
    clock += 35_000;
    assert.equal(hubSpeech.isCapabilitiesCacheFresh(), false);
    assert.equal(hubSpeech.getCachedCapabilities(), null);
    assert.ok(hubSpeech.getCachedCapabilities({ allowStale: true }));

    assert.equal(mgr.resolveBackend(), 'volcengine', 'expired capabilities cache must NOT regress Volcengine-only auto routing to Azure');
    assert.equal(capsCalls, 2, 'expired capabilities cache must trigger background refresh');

    await flushMicrotasks();
    assert.equal(hubSpeech.isCapabilitiesCacheFresh(), true);
    assert.equal(mgr.resolveBackend(), 'volcengine');
    assert.equal(capsCalls, 2, 'freshly refreshed cache must not re-fetch immediately');

    // Even if a subsequent background refresh fails transiently after another >30s idle, stale snapshot stays intact
    clock += 35_000;
    failCaps = true;
    assert.equal(mgr.resolveBackend(), 'volcengine');
    assert.equal(capsCalls, 3);
    await flushMicrotasks();
    assert.equal(mgr.resolveBackend(), 'volcengine');
  });

  it('shares ONE /api/speech/token call across directSpeech and streamingAsr for volcengine and azure (concurrent coalescing & sequential cache)', async () => {
    assert.ok(GATEWAY_BUNDLE_FILES.includes('src/speechTokenManager.mjs'));
    const { FakeWebSocket, instances } = createFakeWebSocketClass();
    const tokenCounts = { volcengine: 0, azure: 0 };
    const deferred = {};
    const volcGate = new Promise((r) => { deferred.volcengine = r; });
    const azureGate = new Promise((r) => { deferred.azure = r; });
    const okJson = (body) => ({ ok: true, status: 200, json: async () => body });

    const hubSpeech = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-shared-tok',
      speechProvider: 'volcengine',
      directSpeech: true,
      fetchImpl: async (url, init) => {
        const sUrl = String(url);
        if (sUrl.endsWith('/api/speech/token')) {
          const { provider } = JSON.parse(init.body);
          tokenCounts[provider] += 1;
          if (provider === 'volcengine') {
            await volcGate;
            return okJson({
              provider: 'volcengine', token: `volc-shared-${tokenCounts.volcengine}`,
              endpoint: 'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime',
              tts3HttpEndpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech',
              tts3WsEndpoint: 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech',
              defaultVoice: 'multi_female_tuanzi_v3_uranus_bigtts', model: 'seed-asr-realtime-2.0', expiresInSeconds: 600,
            });
          }
          await azureGate;
          return okJson({
            provider: 'azure', token: `az-shared-${tokenCounts.azure}`, region: 'eastasia',
            defaultVoice: 'zh-CN-XiaoxiaoNeural', defaultLanguage: 'zh-CN', expiresInSeconds: 600,
          });
        }
        if (sUrl.includes('voice.cn-beijing.volces.com')) {
          assert.equal(init.headers['X-Api-Key'], 'volc-shared-1');
          return { ok: true, status: 200, text: async () => `{"event":"audio","audio":"${Buffer.from('VOLC_OGG').toString('base64')}"}\n` };
        }
        if (sUrl.includes('.tts.speech.microsoft.com')) {
          assert.equal(init.headers.Authorization, 'Bearer az-shared-1');
          const buf = Buffer.from('AZURE_OGG');
          return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
        }
        if (sUrl.includes('.stt.speech.microsoft.com')) {
          assert.equal(init.headers.Authorization, 'Bearer az-shared-1');
          return okJson({ DisplayText: '微软直连', NBest: [{ Display: '微软直连', Confidence: 0.95 }] });
        }
        throw new Error(`Unexpected fetch url: ${sUrl}`);
      },
    });

    assert.equal(typeof hubSpeech.tokenManager?.getToken, 'function');
    const asrMgr = createStreamingAsrManager({ speechProvider: hubSpeech, WebSocketImpl: FakeWebSocket, logger: { warn() {} } });

    // 1. Concurrent Volcengine directSpeech TTS + streamingAsr WS coalesce into 1 /api/speech/token call
    const volcTtsP = hubSpeech.synthesize('并发火山');
    const volcAsr1 = asrMgr.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    assert.equal(tokenCounts.volcengine, 1, 'concurrent volcengine TTS + ASR must share ONE in-flight token fetch');
    deferred.volcengine();
    assert.equal((await volcTtsP).direct, true);
    await flushMicrotasks();
    assert.equal(instances[0].opts.headers['X-Api-Key'], 'volc-shared-1');
    volcAsr1.abort();

    // Sequential follow-ups reuse cached volcengine credential with 0 extra token fetches
    await hubSpeech.synthesize('顺序火山');
    const volcAsr2 = asrMgr.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    assert.equal(tokenCounts.volcengine, 1);
    assert.equal(instances[1].opts.headers['X-Api-Key'], 'volc-shared-1');
    volcAsr2.abort();

    // 2. Concurrent Azure directSpeech TTS + streamingAsr WS coalesce into 1 /api/speech/token call
    hubSpeech.setProvider('azure', { voice: 'zh-CN-XiaoxiaoNeural' });
    const azTtsP = hubSpeech.synthesize('并发微软');
    const azAsr1 = asrMgr.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    assert.equal(tokenCounts.azure, 1, 'concurrent azure TTS + ASR must share ONE in-flight token fetch');
    deferred.azure();
    assert.equal((await azTtsP).direct, true);
    await flushMicrotasks();
    assert.match(instances[2].url, /Authorization=Bearer%20az-shared-1/);
    azAsr1.abort();

    // Sequential Azure direct STT + ASR reuse cached token with 0 extra token fetches
    assert.equal((await hubSpeech.transcribe(Buffer.from('RIFFwav'), { diarization: false })).direct, true);
    const azAsr2 = asrMgr.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    assert.equal(tokenCounts.azure, 1);
    assert.match(instances[3].url, /Authorization=Bearer%20az-shared-1/);
    azAsr2.abort();
  });

  it('propagates cross-consumer auth invalidation and blocks superseded in-flight fetches from repopulating cache', async () => {
    const { FakeWebSocket, instances } = createFakeWebSocketClass();
    const tokenSeq = { volcengine: 0, azure: 0 };
    const seenTtsKeys = [];
    let azureTtsFailCount = 0;

    const hubSpeech = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-inval-tok',
      speechProvider: 'volcengine',
      directSpeech: true,
      fetchImpl: async (url, init) => {
        const sUrl = String(url);
        if (sUrl.endsWith('/api/speech/token')) {
          const { provider } = JSON.parse(init.body);
          tokenSeq[provider] += 1;
          return {
            ok: true,
            status: 200,
            json: async () => (provider === 'volcengine'
              ? {
                provider: 'volcengine', token: `volc-tok-${tokenSeq.volcengine}`,
                tts3HttpEndpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech',
                tts3WsEndpoint: 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech',
                defaultVoice: 'multi_female_tuanzi_v3_uranus_bigtts', expiresInSeconds: 600,
              }
              : {
                provider: 'azure', token: `az-tok-${tokenSeq.azure}`, region: 'eastasia',
                defaultVoice: 'zh-CN-XiaoxiaoNeural', expiresInSeconds: 600,
              }),
          };
        }
        if (sUrl.includes('voice.cn-beijing.volces.com')) {
          seenTtsKeys.push(init.headers['X-Api-Key']);
          return { ok: true, status: 200, text: async () => `{"event":"audio","audio":"${Buffer.from('V_OGG').toString('base64')}"}\n` };
        }
        if (sUrl.includes('.tts.speech.microsoft.com')) {
          if (azureTtsFailCount > 0) {
            azureTtsFailCount -= 1;
            return { ok: false, status: 401, statusText: 'Unauthorized', text: async () => 'expired' };
          }
          const buf = Buffer.from('A_OGG');
          return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
        }
        throw new Error(`Unexpected url: ${sUrl}`);
      },
    });
    const asrMgr = createStreamingAsrManager({ speechProvider: hubSpeech, WebSocketImpl: FakeWebSocket, logger: { warn() {} } });

    // A. streamingAsr WS 401 invalidates shared cache -> directSpeech fetches fresh volc-tok-2
    await hubSpeech.synthesize('首句');
    assert.deepEqual(seenTtsKeys, ['volc-tok-1']);
    const vs = asrMgr.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    instances[0].emit('error', { message: 'Unexpected server response: 401' });
    await vs.finish({ timeoutMs: 100 });
    assert.equal(hubSpeech.tokenManager.peek('volcengine'), null);

    await hubSpeech.synthesize('刷新后');
    assert.deepEqual(seenTtsKeys, ['volc-tok-1', 'volc-tok-2']);
    assert.equal(tokenSeq.volcengine, 2);

    // B. directSpeech 401 invalidates & refreshes shared Azure token -> streamingAsr uses refreshed az-tok-2; double-401 leaves cache cleared so streamingAsr fetches az-tok-4
    hubSpeech.setProvider('azure', { voice: 'zh-CN-XiaoxiaoNeural' });
    const as1 = asrMgr.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    assert.match(instances[1].url, /Authorization=Bearer%20az-tok-1/);
    as1.abort();

    azureTtsFailCount = 1;
    await hubSpeech.synthesize('触发刷新');
    assert.equal(tokenSeq.azure, 2);
    assert.equal(hubSpeech.tokenManager.peek('azure')?.token, 'az-tok-2');

    const as2 = asrMgr.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    assert.match(instances[2].url, /Authorization=Bearer%20az-tok-2/);
    assert.equal(tokenSeq.azure, 2);
    as2.abort();

    azureTtsFailCount = 2;
    await assert.rejects(() => hubSpeech.synthesize('双401清空'), /401/);
    assert.equal(hubSpeech.tokenManager.peek('azure'), null);
    const as3 = asrMgr.startSession({ audioFormat: 'pcm' });
    await flushMicrotasks();
    assert.equal(tokenSeq.azure, 4);
    assert.match(instances[3].url, /Authorization=Bearer%20az-tok-4/);
    as3.abort();

    // C. Superseded in-flight fetch never repopulates cache after invalidate() or forceRefresh
    const resolvers = [];
    const tm = createSpeechTokenManager({
      issueToken: ({ provider }) => new Promise((resolve) => { resolvers.push({ provider, resolve }); }),
    });

    const p1 = tm.getToken('volcengine');
    tm.invalidate('volcengine-ws');
    const p2 = tm.getToken('volcengine');
    assert.equal(resolvers.length, 2);
    resolvers[1].resolve({ provider: 'volcengine', token: 'fresh-v2', expiresInSeconds: 600 });
    assert.equal((await p2).token, 'fresh-v2');
    resolvers[0].resolve({ provider: 'volcengine', token: 'stale-v1', expiresInSeconds: 600 });
    await p1;
    assert.equal(tm.peek('volcengine')?.token, 'fresh-v2');

    // forceRefresh: true starts a new request rather than awaiting an existing in-flight promise
    tm.invalidate('azure');
    const azP1 = tm.getToken('azure');
    const azP2 = tm.getToken('azure', { forceRefresh: true });
    assert.equal(resolvers.length, 4);
    resolvers[3].resolve({ provider: 'azure', token: 'az-fresh', region: 'eastasia', expiresInSeconds: 600 });
    assert.equal((await azP2).token, 'az-fresh');
    resolvers[2].resolve({ provider: 'azure', token: 'az-stale', region: 'eastasia', expiresInSeconds: 600 });
    await azP1;
    assert.equal(tm.peek('azure')?.token, 'az-fresh');

    // Empty invalidate() clears all providers and blocks active in-flight repopulation
    const allP = tm.getToken('volcengine', { forceRefresh: true });
    tm.invalidate();
    resolvers[4].resolve({ provider: 'volcengine', token: 'ghost-v3', expiresInSeconds: 600 });
    await allP;
    assert.equal(tm.peek('volcengine'), null);
    assert.equal(tm.peek('azure'), null);
  });
});
