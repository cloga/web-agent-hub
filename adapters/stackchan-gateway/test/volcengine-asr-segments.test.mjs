import assert from 'node:assert/strict';
import { on, once } from 'node:events';
import test from 'node:test';
import { createAsrTelemetryStore, recordGatewayAsrTurn } from '../src/asrTelemetry.mjs';
import { createCapabilityUsageTracker } from '../src/capabilityUsageTracker.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createHubSpeechProvider } from '../src/speech.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { createStreamingAsrManager } from '../src/streamingAsr.mjs';
import { normalizeVolcengineRealtimeConfig, startVolcengineRealtimeSession } from '../src/volcengineStreamingAsr.mjs';
import { createFakeVolcWebSocketClass, flushMicrotasks } from './fakeAsrSocket.mjs';

const device = { audioFormat: 'pcm', audioSampleRate: 16000 };
const pcm = (ms, value = 1) => Buffer.alloc(ms * 32, value);
const committed = (ws, item_id, previous_item_id) => ws.receiveJson({ type: 'input_audio_buffer.committed', item_id, previous_item_id });
const final = (ws, item_id, transcript) => ws.receiveJson({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript });
const partial = (ws, item_id, partial_transcript) => ws.receiveJson({ type: 'conversation.item.input_audio_transcription.partial', item_id, partial_transcript });
const edit = (ws, window_index, source_item_ids, text) => ws.receiveJson({
  type: 'conversation.transcript_edit.completed', window_id: `w${window_index}`, window_index, source_item_ids, text,
});
function ready(ws) {
  ws.open();
  ws.receiveJson({ type: 'session.created' });
  return ws;
}
function appended(ws) {
  return Buffer.concat(ws.sent.filter((e) => e.type === 'input_audio_buffer.append').map((e) => Buffer.from(e.audio, 'base64')));
}
async function setup(config = {}, speechProvider) {
  const { FakeWebSocket, instances } = createFakeVolcWebSocketClass();
  const partials = [], warnings = [];
  const options = { WebSocketImpl: FakeWebSocket, batchFrames: 1, logger: { warn: (msg) => warnings.push(msg) } };
  const onPartial = (text) => partials.push(text);
  const volcengineConfig = { apiKey: 'test', ...config };
  const manager = createStreamingAsrManager({ ...options, volcengineConfig, speechProvider });
  const session = speechProvider ? manager.startSession(device, { onPartial })
    : startVolcengineRealtimeSession({ ...options, device, config: volcengineConfig, onPartial });
  await flushMicrotasks();
  return { session, manager, instances, ws: instances[0], partials, warnings };
}

test('Volcengine env config clamps durations and survives manager -> session normalization', () => {
  const env = loadConfigFromEnv({
    STACKCHAN_VOLCENGINE_ASR_TURN_DETECTION: 'manual',
    STACKCHAN_VOLCENGINE_ASR_VAD_SILENCE_MS: '100',
    STACKCHAN_VOLCENGINE_ASR_MAX_SEGMENT_MS: '50000',
  }).volcengineAsr;
  const cfg = normalizeVolcengineRealtimeConfig(env);
  assert.deepEqual([cfg.turnDetection, cfg.vadSilenceMs, cfg.maxUncommittedMs], ['manual', 200, 45000]);
  const other = normalizeVolcengineRealtimeConfig({ turnDetection: 'invalid', vadSilenceMs: 4000, maxUncommittedMs: 0 });
  assert.deepEqual([other.turnDetection, other.vadSilenceMs, other.maxUncommittedMs], ['server_vad', 3000, 8000]);
  assert.equal(normalizeVolcengineRealtimeConfig().maxUncommittedMs, 22000);
  for (const input of [env, {}, { noiseSuppression: 'omit' }, { noiseSuppression: 'none', model: 'custom-legacy-asr-1.0' },
    { noiseSuppression: false }, { noiseSuppression: '1' }, { model: 'custom-legacy-asr-1.0' }]) {
    const once = normalizeVolcengineRealtimeConfig(input);
    assert.deepEqual(normalizeVolcengineRealtimeConfig(once), once);
  }
});

test('50s: late item links and out-of-order finals preserve the live tail without ending the turn', async () => {
  const { session, ws, instances, partials } = await setup();
  ready(ws);
  session.pushChunk(pcm(18000));
  await session.flush();
  committed(ws, 'a', null);
  final(ws, 'a', '开头。');
  session.pushChunk(pcm(16000));
  await session.flush();
  committed(ws, 'c', 'b');
  ws.receiveJson({ type: 'conversation.item.added', item: { id: 'b' }, previous_item_id: 'a' });
  final(ws, 'c', '2027');
  partial(ws, 'd', 'today');
  final(ws, 'b', '。Hello');
  final(ws, 'b', '。Hello');
  assert.equal(partials.at(-1), '开头。Hello 2027 today');
  session.pushChunk(pcm(16000));
  await session.flush();
  assert.equal(instances.length, 1);
  assert.equal(ws.sent.some((e) => e.type === 'session.close'), false);
  let finished = false;
  const result = session.finish().then((r) => { finished = true; return r; });
  await flushMicrotasks();
  final(ws, 'd', 'today.');
  await flushMicrotasks();
  assert.equal(finished, false);
  ws.receiveJson({ type: 'session.closed' });
  const res = await result;
  assert.equal(res.text, '开头。Hello 2027 today.');
  assert.equal(res.metrics.finalSegmentsCount, 4);
  assert.equal(res.metrics.turnDetectionMode, 'server_vad');
  assert.equal(res.metrics.vadSilenceMs, 800);
});

test('smart windows replace only source items, including late raw results and an uncovered tail', async () => {
  const { session, ws, partials } = await setup({ mode: 'smart' });
  ready(ws);
  for (const [id, prev] of [['a', null], ['b', 'a'], ['c', 'b'], ['d', 'c']]) committed(ws, id, prev);
  final(ws, 'b', '第二');
  final(ws, 'a', '第一');
  edit(ws, 1, ['c'], '更正。');
  edit(ws, 0, ['a', 'b'], '合并。');
  edit(ws, 0, ['a', 'b'], '合并。');
  final(ws, 'c', '旧稿');
  partial(ws, 'd', '尾');
  assert.equal(partials.at(-1), '合并。更正。尾');
  assert.equal(ws.sent.length, 1);
  final(ws, 'd', '尾句');
  ws.receiveJson({ type: 'session.closed' });
  const res = await session.finish();
  assert.equal(res.text, '合并。更正。尾句');
  assert.equal(res.metrics.stitchMode, 'smart');
});

test('60s nonstop rotates without waiting or splitting the uplink lifecycle; old finals settle in reverse', async () => {
  const { session, ws, instances, partials } = await setup();
  ready(ws);
  const input = Buffer.concat([pcm(22000), pcm(22000, 2), pcm(16000, 3)]);
  session.pushChunk(input);
  await session.flush();
  assert.equal(ws.sent.at(-1).type, 'session.close');
  const second = ready(instances[1]);
  const third = ready(instances[2]);
  assert.equal(second.sent.at(-1).type, 'session.close');
  assert.equal(third.sent.at(-1).type, 'input_audio_buffer.append');
  assert.deepEqual([ws, second, third].map((s) => appended(s).length / 32), [22000, 22000, 16000]);
  assert.deepEqual(Buffer.concat(instances.map(appended)), input);
  partial(third, 'a', '末');
  final(second, 'a', '中间');
  assert.equal(partials.at(-1), '中间末');
  const done = session.finish();
  await flushMicrotasks();
  final(third, 'a', '末段');
  third.receiveJson({ type: 'session.closed' });
  second.receiveJson({ type: 'session.closed' });
  await flushMicrotasks();
  assert.equal(ws.closed, false);
  final(ws, 'a', '开头');
  ws.receiveJson({ type: 'session.closed' });
  const res = await done;
  assert.equal(res.text, '开头中间末段');
  assert.equal(res.metrics.rotatedSessionsCount, 2);
  assert.equal(res.metrics.audioBytes, input.length);
  assert.equal(res.metrics.finalSegmentsCount, 3);
});

test('a rotated socket can finalize during continued speech beyond the foreground deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { session, ws, instances } = await setup();
  ready(ws);
  session.pushChunk(pcm(23000));
  await session.flush();
  const next = ready(instances[1]);
  t.mock.timers.tick(3200);
  assert.equal(ws.closed, false);
  final(ws, 'a', 'Hello.');
  ws.receiveJson({ type: 'session.closed' });
  session.pushChunk(pcm(9000));
  await session.flush();
  final(next, 'a', 'World!');
  const result = session.finish();
  await flushMicrotasks();
  next.receiveJson({ type: 'session.closed' });
  assert.equal((await result).text, 'Hello. World!');
});

test('default finish budget accepts a late 20s final; explicit deadlines still bound the whole drain', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { session, ws } = await setup({}, { configured: false });
  ready(ws);
  session.pushChunk(pcm(20000));
  const done = session.finish();
  await flushMicrotasks();
  t.mock.timers.tick(3200);
  assert.equal(ws.closed, false);
  final(ws, 'a', '慢定稿');
  ws.receiveJson({ type: 'session.closed' });
  assert.equal((await done).text, '慢定稿');
  const next = await setup();
  ready(next.ws);
  next.session.pushChunk(pcm(20000));
  const bounded = next.session.finish({ timeoutMs: 100 });
  await flushMicrotasks();
  t.mock.timers.tick(100);
  assert.equal((await bounded).reason, 'timeout');
});

test('fixed Volcengine with confirmed Azure gets one segment recovery before partial promotion, abort cancels it', async () => {
  const calls = [];
  const failures = [];
  const provider = {
    configured: true, getAsrProvider: () => 'volcengine',
    getCachedCapabilities: () => ({ providers: { azure: { configured: true } } }),
    recordAsrFailure: (name) => failures.push(name),
    usageTracker: createCapabilityUsageTracker(),
    transcribe: async (wav) => {
      calls.push(wav.subarray(44));
      if (wav.length === 32044) return new Promise(() => {});
      return { text: '定稿' };
    },
  };
  const { session, ws } = await setup({}, provider);
  ready(ws);
  session.pushChunk(pcm(900));
  await session.flush();
  partial(ws, 'a', '临时');
  ws.receiveJson({ type: 'input_audio_buffer.speech_stopped', item_id: 'a', audio_end_ms: 800 });
  const result = await session.finish({ timeoutMs: 20 });
  assert.equal(result.text, '定稿');
  assert.equal(result.provider, 'azure');
  assert.equal(result.metrics.provider, 'azure');
  assert.equal(result.metrics.usedStreaming, false);
  assert.equal(result.metrics.finalSegmentsCount, 0);
  assert.deepEqual(failures, ['volcengine']);
  const [attempt] = provider.usageTracker.peekDelta().items;
  assert.deepEqual([attempt.provider, attempt.errors, attempt.fallbacks], ['volcengine', 1, 1]);
  assert.equal(result.metrics.partialSafetyNetUsed, false);
  assert.deepEqual(calls, [pcm(800)]);
  const next = await setup({}, provider);
  ready(next.ws);
  next.session.pushChunk(pcm(1000));
  await next.session.flush();
  next.ws.fail();
  const pending = next.session.finish();
  await flushMicrotasks();
  next.instances[1].fail();
  await flushMicrotasks();
  assert.equal(calls.length, 2);
  next.session.abort();
  assert.equal((await pending).reason, 'aborted');
  assert.deepEqual(failures, ['volcengine']);
});

test('server_vad rejection replays queued PCM once into manual commits, caches per model and resets on invalidation', async () => {
  const { session, ws, instances, manager } = await setup({ maxUncommittedMs: 8000 }, { configured: false });
  session.pushChunk(pcm(16100));
  const done = session.finish();
  await flushMicrotasks();
  ws.open();
  ws.receiveJson({ type: 'session.failed', error: { param: 'session.audio.input.turn_detection', code: 'invalid_value' } });
  assert.equal(instances.length, 2);
  const retry = ready(instances[1]);
  assert.equal(retry.sent[0].session.audio.input.turn_detection, null);
  assert.deepEqual(appended(retry), pcm(16100));
  assert.deepEqual(retry.sent.map((e) => e.type.split('.').at(-1)), ['create', 'append', 'commit', 'append', 'commit', 'append', 'close']);
  final(retry, 'a', '第一');
  final(retry, 'b', '第二');
  final(retry, 'c', '尾音');
  retry.receiveJson({ type: 'session.closed' });
  assert.equal((await done).metrics.turnDetectionMode, 'manual');
  for (const expected of [null, 'server_vad']) {
    const next = manager.startSession(device);
    await flushMicrotasks();
    const socket = ready(instances.at(-1));
    assert.equal(socket.sent[0].session.audio.input.turn_detection?.type ?? null, expected);
    next.abort();
    manager.invalidateToken('volcengine');
  }
});

test('only missing manual commit gets REST recovery, even with a finalized later item', async () => {
  const calls = [];
  const { session, ws } = await setup({ turnDetection: 'manual', maxUncommittedMs: 8000 }, {
    configured: true, provider: 'azure',
    transcribe: async (wav) => { calls.push(wav.subarray(44)); return { text: 'two' }; },
  });
  ready(ws);
  session.pushChunk(Buffer.concat([pcm(8000), pcm(8000, 2), pcm(900, 3)]));
  await session.flush();
  committed(ws, 'a', null);
  committed(ws, 'b', 'a');
  committed(ws, 'c', 'b');
  final(ws, 'a', 'one');
  final(ws, 'c', 'three');
  ws.fail();
  const res = await session.finish();
  assert.equal(res.text, 'one two three');
  assert.equal(res.metrics.finalSegmentsCount, 2);
  assert.deepEqual(calls, [pcm(8000, 2)]);
});

test('failed old socket retains finals and recovers only the uncovered slice before the new session', async () => {
  const calls = [];
  const { session, ws, instances } = await setup({ maxUncommittedMs: 8000 }, {
    configured: true, getAsrProvider: () => 'auto',
    transcribe: async (wav) => { calls.push(wav.subarray(44)); return { text: '补全' }; },
  });
  ready(ws);
  session.pushChunk(pcm(1000));
  await session.flush();
  final(ws, 'a', '开头');
  session.pushChunk(Buffer.concat([pcm(8000, 2), pcm(500, 3)]));
  await session.flush();
  const next = ready(instances[1]);
  ws.fail();
  final(next, 'a', '尾段');
  next.receiveJson({ type: 'session.closed' });
  const result = await session.finish();
  assert.equal(result.text, '开头补全尾段');
  assert.equal(result.metrics.finalSegmentsCount, 2);
  assert.deepEqual(calls, [pcm(8000, 2)]);
});

test('failed Azure tail never discards finalized text or promotes a partial over a final', async () => {
  let calls = 0;
  const { session, ws } = await setup({}, {
    configured: true, getAsrProvider: () => 'auto',
    transcribe: async () => { calls++; throw new Error('offline'); },
  });
  ready(ws);
  session.pushChunk(pcm(12000));
  await session.flush();
  final(ws, 'a', '已定稿');
  session.pushChunk(pcm(600));
  await session.flush();
  partial(ws, 'b', '猜测');
  const result = await session.finish({ timeoutMs: 20 });
  assert.equal(calls, 1);
  assert.equal(result.text, '已定稿');
  assert.equal(result.metrics.reason, 'timeout');
  assert.equal(result.metrics.partialSafetyNetUsed, false);
});

test('only a timeout without finals or Azure can use lastPartial; abort before open stays silent', async () => {
  const { session, ws } = await setup();
  ready(ws);
  session.pushChunk(pcm(1500));
  await session.flush();
  partial(ws, 'a', '最后假设');
  const result = await session.finish({ timeoutMs: 20 });
  assert.equal(result.text, '最后假设');
  assert.equal(result.metrics.partialSafetyNetUsed, true);
  assert.equal(result.metrics.reason, 'timeout');
  assert.equal(result.metrics.finalSegmentsCount, 0);
  assert.ok(result.metrics.tailWaitMs > 0);
  const other = await setup();
  other.session.abort();
  other.ws.fail('Connection was closed before it was established.');
  assert.deepEqual(other.warnings, []);
});

test('auto: three real Volcengine failures yield one gateway REST call each, then Azure streaming', { timeout: 12000 }, async (t) => {
  const calls = [], backends = [];
  const { FakeWebSocket } = createFakeVolcWebSocketClass();
  class ProviderSocket extends FakeWebSocket {
    constructor(url, opts) {
      super(url, opts);
      this.azure = url.includes('stt.speech.microsoft.com');
      backends.push(this.azure ? 'azure' : 'volcengine');
      queueMicrotask(() => this.open());
    }
    send(frame) {
      if (this.azure) {
        if (Buffer.isBuffer(frame) && frame.length === frame.readUInt16BE(0) + 2) {
          this.receiveText('Path:speech.phrase\r\n\r\n{"RecognitionStatus":"Success","DisplayText":"Azure streaming"}');
          this.receiveText('Path:turn.end\r\n\r\n{}');
        }
        return;
      }
      const { type } = JSON.parse(frame);
      if (type === 'session.create') {
        if (backends.length === 1) this.receiveJson({ type: 'session.failed', error: { code: 'invalid_value', message: 'rejected' } });
        else this.receiveJson({ type: 'session.created' });
      } else if (type === 'session.close') {
        if ([2, 3, 5].includes(backends.length)) this.fail('connection lost');
        else partial(this, 'a', 'not final');
      }
    }
  }
  const speech = createHubSpeechProvider({
    hubUrl: 'https://hub.example.test', hostToken: 'fixture', speechProvider: 'auto',
    fetchImpl: async (url, init) => {
      if (url.endsWith('/capabilities')) return Response.json({
        defaultProvider: 'volcengine',
        providers: { volcengine: { configured: true, realtimeAsr: true }, azure: { configured: true, realtimeAsr: true } },
      });
      const body = JSON.parse(init.body);
      if (url.endsWith('/token')) return Response.json({ provider: body.provider, token: 'fixture', region: 'eastus' });
      assert.ok(url.endsWith('/stt'));
      calls.push(body.provider);
      return Response.json({ provider: 'azure', text: `Azure fallback ${calls.length}` });
    },
  });
  await speech.getCapabilities();
  const logger = { log() {}, info() {}, warn() {}, error() {} };
  const manager = createStreamingAsrManager({ speechProvider: speech, WebSocketImpl: ProviderSocket, finishTimeoutMs: 100, logger });
  const gateway = createStackChanGateway({
    port: 0, host: '127.0.0.1', pipelineMode: 'stt_only', speechProvider: speech, streamingAsrManager: manager,
    lanPresenceProbe: false, continuationCapture: false, downlinkPacing: false, captureCameraOnListen: false,
    onnxVoiceprint: false, voiceprintStorePath: '', asrTelemetryFile: '', e2eTelemetryFile: '', turnTraceFile: '', logger,
  });
  const { port } = await gateway.start();
  const client = new WebSocket(`ws://127.0.0.1:${port}/ws?deviceId=asr-circuit-test`);
  t.after(async () => { client.close(); await gateway.stop(); });
  await once(client, 'open');
  const messages = on(client, 'message', { signal: t.signal });
  async function receive(type) {
    for (;;) {
      const { value: [evt] } = await messages.next();
      if (typeof evt.data !== 'string') continue;
      const msg = JSON.parse(evt.data);
      if (msg.type === type) return msg;
    }
  }
  client.send(JSON.stringify({ type: 'hello', version: 1, audio_params: { format: 'pcm', sample_rate: 16000, channels: 1 } }));
  await receive('hello');
  for (let turn = 1; turn <= 4; turn++) {
    client.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
    client.send(pcm(500, 0x22));
    client.send(JSON.stringify({ type: 'listen', state: 'stop' }));
    const msg = await receive('stt');
    assert.equal(msg.text, turn === 4 ? 'Azure streaming' : `Azure fallback ${turn}`);
    const status = gateway.getStatus();
    assert.equal(status.asrCircuit.providers.volcengine.consecutiveFailures, Math.min(turn, 3));
    assert.equal(status.asrCircuit.providers.volcengine.tripped, turn >= 3);
    if (turn < 4) {
      const record = status.asrTelemetry.lastAsr;
      assert.equal(record.provider, 'azure');
      assert.equal(record.fallbackUsed, true);
      assert.equal(record.usedStreaming, false);
      assert.equal(record.partialSafetyNetUsed, false);
      assert.equal(record.finalSegmentsCount, 0);
      assert.equal(record.retryCount, turn === 1 ? 0 : 1);
    }
  }
  assert.deepEqual(calls, ['azure', 'azure', 'azure']);
  assert.deepEqual(backends, [...Array(5).fill('volcengine'), 'azure']);
  const usage = speech.usageTracker.peekDelta().items.find((row) => row.provider === 'volcengine');
  assert.deepEqual([usage.calls, usage.errors, usage.units, usage.audioDurationMs], [5, 5, 64000, 2000]);
});

test('auto delegates zero-final rollover failure once, without hiding the WS failure behind a partial', async () => {
  const rest = [];
  const { session, ws, instances } = await setup({ maxUncommittedMs: 8000 }, {
    configured: true, getProvider: () => 'auto', resolveAsrProvider: () => 'azure',
    transcribe: async () => { rest.push('azure'); return { text: 'unexpected' }; },
  });
  ready(ws);
  session.pushChunk(pcm(9000));
  await session.flush();
  ws.fail();
  partial(ready(instances[1]), 'a', '待定');
  const result = await session.finish({ timeoutMs: 20 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'timeout');
  assert.equal(result.metrics.partialSafetyNetUsed, false);
  assert.equal(result.metrics.finalSegmentsCount, 0);
  assert.deepEqual(rest, []);
});

test('an explicit Volcengine turn recovered entirely by direct Azure charges only the actual WS and REST attempts', async () => {
  const speech = createHubSpeechProvider({
    hubUrl: 'https://hub.example.test', hostToken: 'fixture', speechProvider: 'volcengine',
    directSpeech: true, diarization: false,
    fetchImpl: async (url, init) => {
      if (url.endsWith('/capabilities')) return Response.json({ providers: { azure: { configured: true } } });
      if (url.endsWith('/token')) {
        const { provider } = JSON.parse(init.body);
        return Response.json({ provider, token: 'fixture', region: 'eastus', endpoint: 'wss://invalid.example.test' });
      }
      assert.ok(url.startsWith('https://eastus.stt.speech.microsoft.com/speech/recognition/'));
      assert.deepEqual(init.body.subarray(44), pcm(500));
      return Response.json({ RecognitionStatus: 'Success', DisplayText: '恢复' });
    },
  });
  await speech.getCapabilities();
  const { session, instances } = await setup({}, speech);
  session.pushChunk(pcm(500));
  const res = await session.finish();
  await session.finish();
  assert.equal(instances.length, 0);
  assert.equal(res.text, '恢复');
  assert.equal(speech.getAsrCircuitState().providers.volcengine.consecutiveFailures, 1);
  const store = createAsrTelemetryStore();
  recordGatewayAsrTurn(store, { streamRes: res, sttResult: res, transcript: res.text });
  const [row] = store.getRecent();
  assert.deepEqual([row.provider, row.usedStreaming, row.fallbackUsed, row.finalSegmentsCount], ['azure', false, true, 0]);
  assert.equal(row.errorCode, 'UNTRUSTED_ENDPOINT');
  const usage = speech.usageTracker.peekDelta().items;
  assert.deepEqual(usage.map((r) => [r.provider, r.calls, r.errors, r.units, r.audioDurationMs]), [
    ['azure', 1, 0, 16044, 500], ['volcengine', 1, 1, 0, 0],
  ]);
});

test('a broken REST capability lookup cannot discard finalized words', async () => {
  const { session, ws } = await setup({}, {
    configured: true, getAsrProvider: () => 'auto',
    resolveAsrProvider() { throw new Error('capabilities unavailable'); },
    transcribe: async () => assert.fail('no resolved Azure capability'),
  });
  ready(ws);
  session.pushChunk(pcm(1000));
  await session.flush();
  final(ws, 'a', '已定稿');
  session.pushChunk(pcm(500));
  await session.flush();
  ws.fail();
  const result = await session.finish();
  assert.equal(result.text, '已定稿');
  assert.equal(result.metrics.finalSegmentsCount, 1);
  assert.equal(result.metrics.fallbackUsed, false);
});

test('a timeout-only safety net is usable but is not a successful Volcengine final or usage sample', async () => {
  const failures = [];
  const usageTracker = createCapabilityUsageTracker();
  const { session, ws } = await setup({}, {
    configured: true, getAsrProvider: () => 'auto', resolveAsrProvider: () => '',
    recordAsrFailure: (name) => failures.push(name), usageTracker,
    transcribe: async () => assert.fail('no Azure available'),
  });
  ready(ws);
  session.pushChunk(pcm(500));
  await session.flush();
  partial(ws, 'a', '待定');
  const result = await session.finish({ timeoutMs: 20 });
  assert.equal(result.text, '待定');
  assert.equal(result.metrics.partialSafetyNetUsed, true);
  assert.equal(result.metrics.finalSegmentsCount, 0);
  assert.notEqual(result.provider.replace(/-ws$/, ''), 'volcengine');
  assert.deepEqual(failures, ['volcengine']);
  assert.equal(usageTracker.peekDelta().items[0].errors, 1);
});
