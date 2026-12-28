import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildVolcengineSessionCreateEvent,
  normalizeVolcengineRealtimeConfig,
  startVolcengineRealtimeSession,
} from '../src/volcengineStreamingAsr.mjs';
import {
  isPartialFlicker,
  createAsrTelemetryStore,
  recordGatewayAsrTurn,
} from '../src/asrTelemetry.mjs';
import { createStreamingAsrManager } from '../src/streamingAsr.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { buildGatewayBundle, GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

function createFakeVolcWebSocketClass() {
  const instances = [];
  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url, opts = {}) {
      this.url = url;
      this.opts = opts;
      this.readyState = 0;
      this.sent = [];
      this.closed = false;
      this._listeners = new Map();
      instances.push(this);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    emit(type, payload) {
      for (const fn of this._listeners.get(type) || []) fn(payload);
    }
    open() {
      this.readyState = FakeWebSocket.OPEN;
      this.emit('open', {});
    }
    receiveJson(obj) {
      this.emit('message', { data: JSON.stringify(obj) });
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = FakeWebSocket.CLOSED;
      this.emit('close', {});
    }
  }
  return { FakeWebSocket, instances };
}

async function flushMicrotasks() {
  await new Promise((r) => setImmediate(r));
}

test('buildVolcengineSessionCreateEvent omits mode for 2.0 and includes mode for 2.5-261225', () => {
  const cfg20 = normalizeVolcengineRealtimeConfig({
    model: 'seed-asr-realtime-2.0',
    delay: 'low',
    mode: 'smart',
    keywords: 'StackChan, 小鸡蛋, 梦梦',
  });
  const evt20 = buildVolcengineSessionCreateEvent({ sampleRate: 16000, config: cfg20 });
  assert.equal(evt20.type, 'session.create');
  assert.equal(evt20.session.audio.input.transcription.model, 'seed-asr-realtime-2.0');
  assert.equal(evt20.session.audio.input.transcription.delay, 'low');
  assert.deepEqual(evt20.session.audio.input.transcription.keywords, ['StackChan', '小鸡蛋', '梦梦']);
  assert.equal(evt20.session.audio.input.turn_detection, null);
  assert.equal('mode' in evt20.extension.request, false);
  assert.equal('noise_suppression' in evt20.extension.request, false, 'noise_suppression must be omitted by default');
  assert.equal(cfg20.noiseSuppression, null);
  assert.equal(evt20.extension.request.recognition_scenario, 'voice_assistant');

  const cfgNoiseOff = normalizeVolcengineRealtimeConfig({ noiseSuppression: false });
  assert.equal(cfgNoiseOff.noiseSuppression, 0);
  assert.equal(buildVolcengineSessionCreateEvent({ config: cfgNoiseOff }).extension.request.noise_suppression, 0);

  const cfgNoiseOn = normalizeVolcengineRealtimeConfig({ noiseSuppression: '1' });
  assert.equal(cfgNoiseOn.noiseSuppression, 1);
  assert.equal(buildVolcengineSessionCreateEvent({ config: cfgNoiseOn }).extension.request.noise_suppression, 1);

  const cfg25 = normalizeVolcengineRealtimeConfig({
    model: 'seed-asr-realtime-2.5-261225',
    delay: 'medium',
    mode: 'smart',
  });
  const evt25 = buildVolcengineSessionCreateEvent({ sampleRate: 16000, config: cfg25 });
  assert.equal(evt25.extension.request.mode, 'smart');
  assert.equal('noise_suppression' in evt25.extension.request, false);
});

test('Volcengine Realtime preserves structured error details on session.failed, resolveAuth failure, and abnormal WS close', async () => {
  // 1. session.failed preserves errorCode, error detail, and provider: 'volcengine'
  const { FakeWebSocket, instances } = createFakeVolcWebSocketClass();
  const s1 = startVolcengineRealtimeSession({
    device: { audioFormat: 'pcm', audioSampleRate: 16000 },
    config: { apiKey: 'volc-key', model: 'seed-asr-realtime-2.0' },
    WebSocketImpl: FakeWebSocket,
    logger: { warn() {} },
  });
  await flushMicrotasks();
  instances[0].open();
  instances[0].receiveJson({
    type: 'session.failed',
    error: { code: '45000030', message: 'resource not granted', status: 403 },
  });
  const res1 = await s1.finish({ timeoutMs: 500 });
  assert.equal(res1.ok, false);
  assert.equal(res1.provider, 'volcengine');
  assert.equal(res1.errorCode, '45000030');
  assert.equal(res1.upstreamStatus, 403);
  assert.match(res1.error, /resource not granted/);

  // 2. resolveAuth failure preserves Hub error status/upstreamStatus/code/hint
  const authErr = Object.assign(new Error('Hub Speech token failed (502) [SPEECH_UPSTREAM_ERROR]: invalid key'), {
    status: 502,
    upstreamStatus: 401,
    code: 'SPEECH_UPSTREAM_ERROR',
    hint: 'Check Volcengine key in Vault',
  });
  const s2 = startVolcengineRealtimeSession({
    device: { audioFormat: 'pcm', audioSampleRate: 16000 },
    config: { model: 'seed-asr-realtime-2.0' },
    resolveAuth: async () => { throw authErr; },
    WebSocketImpl: FakeWebSocket,
    logger: { warn() {} },
  });
  const res2 = await s2.finish({ timeoutMs: 500 });
  assert.equal(res2.ok, false);
  assert.equal(res2.provider, 'volcengine');
  assert.equal(res2.status, 502);
  assert.equal(res2.upstreamStatus, 401);
  assert.equal(res2.errorCode, 'SPEECH_UPSTREAM_ERROR');
  assert.equal(res2.hint, 'Check Volcengine key in Vault');
  assert.match(res2.error, /invalid key/);

  // 3. Unexpected close(code, reason) upgrades bare ws_error and preserves close detail
  const s3 = startVolcengineRealtimeSession({
    device: { audioFormat: 'pcm', audioSampleRate: 16000 },
    config: { apiKey: 'volc-key', model: 'seed-asr-realtime-2.0' },
    WebSocketImpl: FakeWebSocket,
    logger: { warn() {} },
  });
  await flushMicrotasks();
  instances[1].open();
  instances[1].emit('error', { message: 'ws_error' });
  instances[1].emit('close', { code: 1008, reason: 'invalid_value: noise_suppression rejected' });
  const res3 = await s3.finish({ timeoutMs: 500 });
  assert.equal(res3.ok, false);
  assert.equal(res3.provider, 'volcengine');
  assert.notEqual(res3.error, 'ws_error');
  assert.match(res3.error, /1008.*noise_suppression rejected/);
});

test('Volcengine Realtime 2.0 full streaming lifecycle collects connect/ttft/e2f/flicker telemetry', async () => {
  const { FakeWebSocket, instances } = createFakeVolcWebSocketClass();
  let clock = 1000;
  const partials = [];

  const session = startVolcengineRealtimeSession({
    device: { audioFormat: 'pcm', audioSampleRate: 16000, audioChannels: 1 },
    config: { apiKey: 'volc-test-key', model: 'seed-asr-realtime-2.0', delay: 'low' },
    WebSocketImpl: FakeWebSocket,
    batchFrames: 1,
    onPartial: (t) => partials.push(t),
    nowImpl: () => clock,
  });

  // Queue audio before handshake completes -> must buffer until session.created
  session.pushChunk(Buffer.alloc(3200));
  await flushMicrotasks();
  assert.equal(instances.length, 1);
  const ws = instances[0];
  assert.equal(ws.opts.headers['X-Api-Key'], 'volc-test-key');

  clock = 1080;
  ws.open();
  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0].type, 'session.create');

  clock = 1120;
  ws.receiveJson({ type: 'session.created', session: { id: 'sess-1' } });
  // Buffered audio should drain immediately after session.created
  assert.equal(ws.sent.length, 2);
  assert.equal(ws.sent[1].type, 'input_audio_buffer.append');

  clock = 1270;
  ws.receiveJson({ type: 'conversation.item.input_audio_transcription.partial', partial_transcript: '你好小智' });
  clock = 1350;
  // Revision (not prefix extension) counts as 1 flicker
  ws.receiveJson({ type: 'conversation.item.input_audio_transcription.partial', partial_transcript: '你好小鸡' });
  clock = 1420;
  ws.receiveJson({ type: 'conversation.item.input_audio_transcription.partial', partial_transcript: '你好小鸡蛋' });

  clock = 1500;
  const finishPromise = session.finish({ timeoutMs: 1000 });
  await flushMicrotasks();
  assert.equal(ws.sent[ws.sent.length - 1].type, 'session.close');

  clock = 1690;
  ws.receiveJson({
    type: 'conversation.item.input_audio_transcription.completed',
    transcript: '你好小鸡蛋！',
    usage: { type: 'duration', audio_duration_ms: 1400 },
  });
  ws.receiveJson({ type: 'session.closed' });

  const res = await finishPromise;
  assert.equal(res.ok, true);
  assert.equal(res.text, '你好小鸡蛋！');
  assert.equal(res.provider, 'volcengine-ws');
  assert.equal(res.model, 'seed-asr-realtime-2.0');
  assert.deepEqual(partials, ['你好小智', '你好小鸡', '你好小鸡蛋']);
  assert.equal(res.metrics.connectMs, 120);
  assert.equal(res.metrics.ttftMs, 150);
  assert.equal(res.metrics.e2fMs, 190);
  assert.equal(res.metrics.partialsCount, 3);
  assert.equal(res.metrics.partialFlickerCount, 1);
  assert.equal(res.metrics.audioDurationMs, 1400);
});

test('Volcengine Realtime 2.5 smart mode prefers transcript_edit.completed over raw completed', async () => {
  const { FakeWebSocket, instances } = createFakeVolcWebSocketClass();
  const session = startVolcengineRealtimeSession({
    device: { audioFormat: 'pcm', audioSampleRate: 16000 },
    config: { apiKey: 'volc-key', model: 'seed-asr-realtime-2.5-261225', mode: 'smart', delay: 'medium' },
    WebSocketImpl: FakeWebSocket,
    batchFrames: 1,
  });
  await flushMicrotasks();
  const ws = instances[0];
  ws.open();
  ws.receiveJson({ type: 'session.created', session: { id: 'sess-25' } });
  const finishP = session.finish({ timeoutMs: 1000 });
  await flushMicrotasks();
  ws.receiveJson({ type: 'conversation.item.input_audio_transcription.completed', transcript: '嗯那个帮我查下天气' });
  ws.receiveJson({ type: 'conversation.transcript_edit.completed', text: '帮我查下天气。' });
  ws.receiveJson({ type: 'session.closed' });
  const res = await finishP;
  assert.equal(res.ok, true);
  assert.equal(res.text, '帮我查下天气。');
  assert.equal(res.metrics.mode, 'smart');
});

test('Volcengine Realtime emits cumulative onPartial across multi-segment long utterances before finish()', async () => {
  const { FakeWebSocket, instances } = createFakeVolcWebSocketClass();
  const partials = [];
  const session = startVolcengineRealtimeSession({
    device: { audioFormat: 'pcm', audioSampleRate: 16000 },
    config: { apiKey: 'volc-key', model: 'seed-asr-realtime-2.0', delay: 'medium' },
    WebSocketImpl: FakeWebSocket,
    batchFrames: 1,
    onPartial: (t) => partials.push(t),
  });
  await flushMicrotasks();
  const ws = instances[0];
  ws.open();
  ws.receiveJson({ type: 'session.created', session: { id: 'sess-multi' } });

  ws.receiveJson({ type: 'conversation.item.input_audio_transcription.partial', partial_transcript: '我昨天去医院了' });
  // Mid-utterance segment completes while user continues speaking (before finish()/closeSent)
  ws.receiveJson({ type: 'conversation.item.input_audio_transcription.completed', transcript: '我昨天去医院了。' });
  ws.receiveJson({ type: 'conversation.item.input_audio_transcription.partial', partial_transcript: '医生说要多休息' });

  assert.deepEqual(partials, [
    '我昨天去医院了',
    '我昨天去医院了。',
    '我昨天去医院了。医生说要多休息',
  ]);

  const finishP = session.finish({ timeoutMs: 1000 });
  await flushMicrotasks();
  ws.receiveJson({ type: 'conversation.item.input_audio_transcription.completed', transcript: '医生说要多休息。' });
  ws.receiveJson({ type: 'session.closed' });
  const res = await finishP;
  assert.equal(res.ok, true);
  assert.equal(res.text, '我昨天去医院了。医生说要多休息。');
  // Post-closeSent completed event does not emit extra onPartial noise
  assert.equal(partials.length, 3);
});

test('createStreamingAsrManager routes volcengine vs azure cleanly and records telemetry store + JSONL', async () => {
  const { FakeWebSocket } = createFakeVolcWebSocketClass();
  // Hub Vault takes priority over stray local Volcengine key when Hub speech is active in auto mode
  const mgr = createStreamingAsrManager({
    speechProvider: {
      getAsrProvider: () => 'auto',
      issueToken: async () => ({ token: 'az-tok', region: 'eastus' }),
    },
    volcengineConfig: { apiKey: 'local-volc-key', model: 'seed-asr-realtime-2.0' },
    WebSocketImpl: FakeWebSocket,
  });
  assert.equal(mgr.isAvailable(), true);
  assert.equal(mgr.resolveBackend(), 'azure');

  // Local Volcengine key is used only when Hub is absent
  const localOnlyMgr = createStreamingAsrManager({
    speechProvider: { configured: false },
    volcengineConfig: { apiKey: 'local-volc-key', model: 'seed-asr-realtime-2.0' },
    WebSocketImpl: FakeWebSocket,
  });
  assert.equal(localOnlyMgr.resolveBackend(), 'volcengine');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-tel-'));
  const logFile = path.join(tmpDir, 'asr.jsonl');
  try {
    assert.equal(isPartialFlicker('你好', '你好世界'), false);
    assert.equal(isPartialFlicker('你好世界', '你好小智'), true);

    const store = createAsrTelemetryStore({ maxEntries: 50, logFile });
    recordGatewayAsrTurn(store, {
      streamRes: {
        ok: true,
        text: '测试一',
        provider: 'volcengine-ws',
        model: 'seed-asr-realtime-2.0',
        metrics: {
          provider: 'volcengine-ws', model: 'seed-asr-realtime-2.0', delayProfile: 'low',
          usedStreaming: true, ok: true, connectMs: 90, ttftMs: 140, e2fMs: 180, totalMs: 900,
          audioBytes: 32000, audioDurationMs: 1000, partialsCount: 4, partialFlickerCount: 1,
        },
      },
      sttResult: { provider: 'volcengine-ws', model: 'seed-asr-realtime-2.0', text: '测试一' },
      usedFallback: false,
      sttMs: 185,
      wavLen: 32044,
      transcript: '测试一',
      vadMethod: 'silero-onnx',
      denoiseMs: 12,
    });
    recordGatewayAsrTurn(store, {
      streamRes: { ok: false, reason: 'timeout', provider: 'azure-ws', partialsCount: 2 },
      sttResult: { provider: 'azure', text: '回退结果' },
      usedFallback: true,
      sttMs: 850,
      wavLen: 64044,
      transcript: '回退结果',
      vadMethod: 'rms',
      denoiseMs: 0,
    });

    const summary = store.getSummary();
    assert.equal(summary.total, 2);
    assert.equal(summary.ok, 2);
    assert.equal(summary.fallbacks, 1);
    const volcStats = summary.byProvider['volcengine-ws:seed-asr-realtime-2.0'];
    assert.equal(volcStats.e2fMs.p50, 180);
    assert.equal(volcStats.ttftMs.p50, 140);
    assert.equal(volcStats.avgFlickerRate, 0.25);

    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).vadMethod, 'silero-onnx');

    const gw = createStackChanGateway({ asrTelemetry: store, lanPresenceProbe: false });
    assert.equal(gw.getStatus().asrTelemetry.total, 2);

    const envCfg = loadConfigFromEnv({
      STACKCHAN_VOLCENGINE_ASR_API_KEY: 'k1',
      STACKCHAN_VOLCENGINE_ASR_MODEL: 'seed-asr-realtime-2.5-261225',
      STACKCHAN_VOLCENGINE_ASR_DELAY: 'low',
      STACKCHAN_ASR_TELEMETRY_FILE: logFile,
    });
    assert.equal(envCfg.volcengineAsr.apiKey, 'k1');
    assert.equal(envCfg.volcengineAsr.model, 'seed-asr-realtime-2.5-261225');
    assert.equal(envCfg.asrTelemetryFile, logFile);

    assert.ok(GATEWAY_BUNDLE_FILES.includes('src/asrTelemetry.mjs'));
    assert.ok(GATEWAY_BUNDLE_FILES.includes('src/volcengineStreamingAsr.mjs'));
    assert.equal(buildGatewayBundle().sha256.length, 64);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
