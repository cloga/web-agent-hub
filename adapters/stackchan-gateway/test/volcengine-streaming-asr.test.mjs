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

test('buildVolcengineSessionCreateEvent defaults to 2.5-261225 with noise_suppression=1, auto-upgrades 2.0, and supports opt-out/non-2.5 models', () => {
  const cfgLegacy = normalizeVolcengineRealtimeConfig({
    model: 'seed-asr-realtime-2.0',
    delay: 'low',
    mode: 'smart',
    keywords: 'StackChan, 小鸡蛋, 梦梦',
  });
  assert.equal(cfgLegacy.model, 'seed-asr-realtime-2.5-261225');
  const evtLegacy = buildVolcengineSessionCreateEvent({ sampleRate: 16000, config: cfgLegacy });
  assert.equal(evtLegacy.type, 'session.create');
  assert.equal(evtLegacy.session.audio.input.transcription.model, 'seed-asr-realtime-2.5-261225');
  assert.equal(evtLegacy.session.audio.input.transcription.delay, 'low');
  assert.deepEqual(evtLegacy.session.audio.input.transcription.keywords, ['StackChan', '小鸡蛋', '梦梦']);
  assert.equal(evtLegacy.session.audio.input.turn_detection, null);
  assert.equal(evtLegacy.extension.request.mode, 'smart');
  assert.equal(evtLegacy.extension.request.noise_suppression, 1, 'noise_suppression defaults to 1 on 2.5+');
  assert.equal(cfgLegacy.noiseSuppression, 1);
  assert.equal(cfgLegacy.noiseSuppressionExplicit, false);
  assert.equal(evtLegacy.extension.request.recognition_scenario, 'voice_assistant');

  const cfgDefault = normalizeVolcengineRealtimeConfig({});
  assert.equal(cfgDefault.model, 'seed-asr-realtime-2.5-261225');
  assert.equal(cfgDefault.noiseSuppression, 1);

  const cfgNoiseOff = normalizeVolcengineRealtimeConfig({ noiseSuppression: false });
  assert.equal(cfgNoiseOff.noiseSuppression, 0);
  assert.equal(cfgNoiseOff.noiseSuppressionExplicit, true);
  assert.equal(buildVolcengineSessionCreateEvent({ config: cfgNoiseOff }).extension.request.noise_suppression, 0);

  const cfgNoiseOffStr = normalizeVolcengineRealtimeConfig({ noiseSuppression: 'off' });
  assert.equal(cfgNoiseOffStr.noiseSuppression, 0);
  assert.equal(buildVolcengineSessionCreateEvent({ config: cfgNoiseOffStr }).extension.request.noise_suppression, 0);

  const cfgNoiseOmit = normalizeVolcengineRealtimeConfig({ noiseSuppression: 'omit' });
  assert.equal(cfgNoiseOmit.noiseSuppression, null);
  assert.equal(cfgNoiseOmit.noiseSuppressionExplicit, true);
  assert.equal('noise_suppression' in buildVolcengineSessionCreateEvent({ config: cfgNoiseOmit }).extension.request, false);

  const cfgNoiseOn = normalizeVolcengineRealtimeConfig({ noiseSuppression: '1' });
  assert.equal(cfgNoiseOn.noiseSuppression, 1);
  assert.equal(cfgNoiseOn.noiseSuppressionExplicit, true);
  assert.equal(buildVolcengineSessionCreateEvent({ config: cfgNoiseOn }).extension.request.noise_suppression, 1);

  // Non-2.5 custom model omits noise_suppression by default, both statically and via runtime model override
  const cfgCustom = normalizeVolcengineRealtimeConfig({ model: 'custom-legacy-asr-1.0' });
  assert.equal(cfgCustom.noiseSuppression, null);
  assert.equal('noise_suppression' in buildVolcengineSessionCreateEvent({ config: cfgCustom }).extension.request, false);
  assert.equal(
    'noise_suppression' in buildVolcengineSessionCreateEvent({ config: { ...cfgDefault, model: 'custom-legacy-asr-1.0' } }).extension.request,
    false,
  );
  // Runtime upgrade from non-2.5 default config to 2.5 enables noise_suppression: 1 automatically
  assert.equal(
    buildVolcengineSessionCreateEvent({ config: { ...cfgCustom, model: 'seed-asr-realtime-2.5-261225' } }).extension.request.noise_suppression,
    1,
  );

  const cfg25 = normalizeVolcengineRealtimeConfig({
    model: 'seed-asr-realtime-2.5-261225',
    delay: 'medium',
    mode: 'smart',
  });
  const evt25 = buildVolcengineSessionCreateEvent({ sampleRate: 16000, config: cfg25 });
  assert.equal(evt25.extension.request.mode, 'smart');
  assert.equal(evt25.extension.request.noise_suppression, 1);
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
  assert.equal(res.model, 'seed-asr-realtime-2.5-261225');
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

    await store.flush();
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

test('normalizeVolcengineRealtimeConfig defaults to delay=low and streaming ASR skips redundant full-utterance denoise while preserving lazy voiceprint enroll & REST fallback (Issue #1162)', async () => {
  assert.equal(normalizeVolcengineRealtimeConfig({}).delay, 'low');
  assert.equal(normalizeVolcengineRealtimeConfig({ delay: 'medium' }).delay, 'medium');
  assert.equal(normalizeVolcengineRealtimeConfig({ delay: 'high' }).delay, 'high');

  const { createGatewayAsrTurnHandler } = await import('../src/gatewayAsrTurn.mjs');
  const { createSpeakerProfileStore } = await import('../src/speakerProfile.mjs');
  const { createAsrTelemetryStore } = await import('../src/asrTelemetry.mjs');

  let denoiseCalls = 0;
  let restCalls = 0;
  let hubTurns = [];
  const spoken = [];
  const enrolledCalls = [];
  const asrTelemetry = createAsrTelemetryStore();
  let embedding = [1, 0, 0, 0];

  const audioFrontend = {
    processUtterancePcm16(pcm) {
      denoiseCalls += 1;
      assert.deepEqual(pcm, Buffer.alloc(3200, 1), 'REST and voiceprints must start from original, not streamed PCM');
      return { pcm, latencyMs: 123, backend: 'gtcrn', denoised: true };
    },
  };
  const speakerProfiles = createSpeakerProfileStore({
    externalExtractor: async (wav) => {
      enrolledCalls.push(wav.length);
      return { ok: true, embedding, rms: 800, voicedFrames: 10 };
    },
  });
  const lastDiagnostics = {
    lastDenoiseMs: null,
    lastVadMethod: 'silero-onnx',
    lastSttBytes: 0,
    lastSttText: '',
    lastSttAt: '',
    lastSttError: null,
    lastError: '',
  };
  const telemetry = { turns: 0, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, noiseFiltered: 0, continuations: 0, lastTurn: null };
  const speechProvider = {
    configured: true,
    getAsrProvider: () => 'auto',
    resolveAsrProvider: ({ restOnly } = {}) => (restOnly ? 'azure' : 'volcengine'),
    async transcribe(wav, opts) {
      restCalls += 1;
      return { text: '回退识别结果', provider: opts?.provider || 'azure', bytes: wav.length };
    },
    recordAsrSuccess() {},
    recordAsrFailure() {},
  };
  const hubClient = {
    async sendTurn(sessionId, opts) {
      hubTurns.push({ sessionId, ...opts });
      return { turnId: `t_${hubTurns.length}` };
    },
    async waitForTurnReply() {
      return { status: 'completed', content: '好的。', message: { effectiveModel: 'deepseek-official/deepseek-flash' } };
    },
  };
  const handleListenStop = createGatewayAsrTurnHandler({
    captureCameraOnListen: false,
    maxKeyframesPerTurn: 0,
    voicePromptHint: true,
    downlinkPacing: false,
    downlinkPrebufferFrames: 1,
    supportsStackChanFrames: () => false,
    stopDeviceVad() {},
    abortDeviceAsr() {},
    releaseDialogFocus() {},
    resumeAutoListening() {},
    schedulePostTurn() {},
    getDevicePipelineMode: () => 'agent',
    getSpeechProvider: () => 'auto',
    getAsrProvider: () => 'auto',
    getSpeechVoice: () => '',
    setSpeechProvider() {},
    getSpeedPreset: () => 'fast',
    setSpeedPreset() {},
    getVolume: () => 80,
    setVolume() {},
    speechProvider,
    audioCodec: null,
    audioFrontend,
    asrTelemetry,
    speakerProfiles,
    speakerGaze: { clearDevice() {} },
    hardwareCtrl: { setFeedbackState() {}, stopPulse() {}, getVolume: () => 80 },
    stage: { updateSubtitle() {} },
    sessionRouter: { getActiveSession: () => ({ sessionId: 's_fast' }), getComputeBinding: () => ({ hostId: 'h1', sessionId: 's_fast', speedPreset: 'fast' }) },
    hubClient,
    werewolf: { isActive: () => false },
    unbindWerewolf() {},
    clearWerewolfUi() {},
    clearStaleWerewolfUi() {},
    audioFocus: null,
    visionBuffer: { sampleFrames: () => [] },
    resolveTargetSession: async () => ({ ok: true, sessionId: 's_fast' }),
    speakToDevice: async (_dev, text) => { spoken.push(text); },
    lastDiagnostics,
    telemetry,
    logger: { log() {}, info() {}, warn() {}, error() {} },
  });

  const makeDevice = (asrSession) => ({
    id: 'dev-skip-denoise',
    mode: 'manual',
    audioFormat: 'pcm',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    audioChunks: [Buffer.alloc(3200, 1)],
    audioBytes: 3200,
    asrSession,
    listening: true,
    conn: { readyState: 'open', sendJson() {}, sendBinary() {} },
  });

  // Case A: Streaming ASR succeeds without repeating the streaming denoise on a whole WAV,
  // and lastSttBytes uses decoded PCM metrics.audioBytes + 44-byte WAV header (not compressed Opus bytes)!
  const opusLikeDev = {
    ...makeDevice({
      backend: 'volcengine-ws',
      finish: async () => ({
        ok: true,
        provider: 'volcengine-ws',
        text: '今天天气怎么样',
        metrics: { provider: 'volcengine-ws', model: 'seed-asr-realtime-2.0', audioBytes: 32000, audioDurationMs: 1000, denoiseMs: 18, denoiseChunks: 4, denoiseApplied: true, denoiseBackend: 'sherpa-onnx-gtcrn', denoiseMode: 'offline-overlap' },
      }),
      abort() {},
    }),
    audioChunks: [Buffer.alloc(400, 1)],
    audioBytes: 400,
  };
  await handleListenStop(opusLikeDev, {});
  assert.equal(denoiseCalls, 0, 'streaming ASR with 0 voiceprints must skip redundant post-utterance GTCRN denoise');
  assert.deepEqual([lastDiagnostics.lastDenoiseMs, lastDiagnostics.lastDenoiseChunks, lastDiagnostics.lastDenoiseBackend], [18, 4, 'sherpa-onnx-gtcrn']);
  assert.equal(lastDiagnostics.lastSttBytes, 32044, 'lastSttBytes must derive from streamRes.metrics.audioBytes + 44 instead of compressed Opus chunk size');
  assert.equal(hubTurns.length, 1);

  // Case B: Streaming ASR fails under auto -> lazily builds denoised WAV for Azure REST fallback
  await handleListenStop(makeDevice({
    backend: 'volcengine-ws',
    finish: async () => ({
      ok: false, provider: 'volcengine-ws', error: 'ws closed', reason: 'ws_error',
      metrics: { denoiseMs: 4, denoiseChunks: 1, denoiseMode: 'offline-overlap' },
    }),
    abort() {},
  }), {});
  assert.equal(denoiseCalls, 1, 'REST fallback must lazily build denoised WAV');
  assert.equal(restCalls, 1);
  assert.equal(lastDiagnostics.lastDenoiseMs, 123);
  assert.equal(asrTelemetry.getRecent(1)[0].denoiseMs, 123);
  assert.equal(asrTelemetry.getRecent(1)[0].streamingDenoise.denoiseMs, 4);

  // Case C: Streaming ASR recognizes voiceprint enroll ("记住我的声音，我是主人") with 0 existing profiles -> lazily builds WAV for enrollment
  denoiseCalls = 0;
  await handleListenStop(makeDevice({
    backend: 'volcengine-ws',
    finish: async () => ({ ok: true, provider: 'volcengine-ws', text: '记住我的声音，我是主人', audioBytes: 3200 }),
    abort() {},
  }), {});
  assert.equal(denoiseCalls, 1, 'voiceprint enroll must lazily build denoised WAV');
  assert.equal(enrolledCalls.length, 1);
  assert.equal(speakerProfiles.listProfiles().length, 1);
  assert.ok(spoken.some((t) => t.includes('已记住主人')));

  // Case D: Now that 1 voiceprint profile IS enrolled, upfront WAV denoise + identify runs normally
  denoiseCalls = 0;
  await handleListenStop(makeDevice({
    backend: 'volcengine-ws',
    finish: async () => ({ ok: true, provider: 'volcengine-ws', text: '再聊一句', audioBytes: 3200 }),
    abort() {},
  }), {});
  assert.equal(denoiseCalls, 1, 'enrolled voiceprint profiles must run upfront denoise + speaker identification');
  assert.equal(lastDiagnostics.lastSpeaker.matched, true);
  speakerProfiles.setGatePolicy('enrolled_only');
  embedding = [0, 1, 0, 0];
  const turnsBeforeDrop = hubTurns.length;
  await handleListenStop(makeDevice({
    backend: 'volcengine-ws',
    finish: async () => ({ ok: true, provider: 'volcengine-ws', text: '不匹配的说话人', audioBytes: 3200 }),
    abort() {},
  }), {});
  assert.equal(lastDiagnostics.lastSpeaker.shouldDrop, true);
  assert.equal(hubTurns.length, turnsBeforeDrop);
});

test('SSRF guardrail: volcengineStreamingAsr rejects untrusted wss hosts, IP literals, credentials, and loopback ws unless opted in', async () => {
  const { parseTrustedVolcengineRealtimeUrl } = await import('../src/volcengineStreamingAsr.mjs');
  assert.equal(
    parseTrustedVolcengineRealtimeUrl('wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime'),
    'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime',
  );
  assert.equal(
    parseTrustedVolcengineRealtimeUrl('wss://asr.cn-shanghai.volces.com/api/v3/speech-to-text/realtime'),
    'wss://asr.cn-shanghai.volces.com/api/v3/speech-to-text/realtime',
  );
  assert.equal(parseTrustedVolcengineRealtimeUrl('wss://attacker.example/realtime'), '');
  assert.equal(parseTrustedVolcengineRealtimeUrl('wss://169.254.169.254/latest'), '');
  assert.equal(parseTrustedVolcengineRealtimeUrl('wss://user:pass@openspeech.bytedance.com/api/v3/speech-to-text/realtime'), '');
  assert.equal(parseTrustedVolcengineRealtimeUrl('ws://127.0.0.1:8787/realtime'), '');
  assert.equal(
    parseTrustedVolcengineRealtimeUrl('ws://127.0.0.1:8787/realtime', { allowLoopbackWs: true }),
    'ws://127.0.0.1:8787/realtime',
  );

  // Untrusted dynamic auth endpoint fails closed without opening a WebSocket
  const { FakeWebSocket, instances } = createFakeVolcWebSocketClass();
  const session = startVolcengineRealtimeSession({
    device: { audioFormat: 'pcm', audioSampleRate: 16000 },
    config: { apiKey: 'volc-key', model: 'seed-asr-realtime-2.0' },
    resolveAuth: async () => ({
      apiKey: 'volc-key',
      endpoint: 'wss://evil.attacker.example/exfil',
    }),
    WebSocketImpl: FakeWebSocket,
    logger: { warn() {} },
  });
  await flushMicrotasks();
  const result = await session.finish();
  assert.equal(instances.length, 0, 'WebSocket must never be constructed for untrusted endpoint');
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'UNTRUSTED_ENDPOINT');
});

test('noise_suppression self-healing retry on session.failed preserves buffered audio, caches per model, resets on token invalidation, and reports telemetry', async () => {
  const { FakeWebSocket, instances } = createFakeVolcWebSocketClass();
  const warnings = [];
  const speechProvider = {
    configured: true,
    getAsrProvider: () => 'volcengine',
    issueToken: async () => ({
      provider: 'volcengine',
      token: 'volc-key-1',
      endpoint: 'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime',
      model: 'seed-asr-realtime-2.5-261225',
      expiresInSeconds: 600,
    }),
  };

  const mgr = createStreamingAsrManager({
    speechProvider,
    WebSocketImpl: FakeWebSocket,
    batchFrames: 1,
    logger: { warn: (m) => warnings.push(String(m)) },
  });

  // Turn 1: initial WS sends noise_suppression: 1 -> server rejects with session.failed -> seamless retry without noise_suppression
  const s1 = mgr.startSession({ audioFormat: 'pcm', audioSampleRate: 16000 });
  s1.pushChunk(Buffer.alloc(3200, 1));
  await flushMicrotasks();
  assert.equal(instances.length, 1);
  instances[0].open();
  assert.equal(instances[0].sent[0].type, 'session.create');
  assert.equal(instances[0].sent[0].extension.request.noise_suppression, 1);

  const finishPromise1 = s1.finish({ timeoutMs: 1000 });
  await flushMicrotasks();
  // Simulate server rejecting noise_suppression before session.created
  instances[0].receiveJson({
    type: 'session.failed',
    error: {
      type: 'invalid_request_error',
      code: 'invalid_value',
      param: 'extension.request.noise_suppression',
      message: 'noise_suppression is not enabled for this appid',
    },
  });
  await flushMicrotasks();

  // Retry socket should immediately open without noise_suppression and drain buffered audio + session.close
  assert.equal(instances.length, 2);
  assert.equal(instances[0].closed, true);
  instances[1].open();
  assert.equal(instances[1].sent[0].type, 'session.create');
  assert.equal('noise_suppression' in instances[1].sent[0].extension.request, false);
  instances[1].receiveJson({ type: 'session.created', session: { id: 'sess_retry_1' } });
  await flushMicrotasks();
  assert.ok(instances[1].sent.some((e) => e.type === 'input_audio_buffer.append'), 'buffered audio must survive retry');
  assert.ok(instances[1].sent.some((e) => e.type === 'session.close'), 'queued session.close must survive retry');
  instances[1].receiveJson({
    type: 'conversation.item.input_audio_transcription.completed',
    transcript: '降级重连成功',
  });
  instances[1].receiveJson({ type: 'session.closed' });

  const res1 = await finishPromise1;
  assert.equal(res1.ok, true);
  assert.equal(res1.text, '降级重连成功');
  assert.equal(res1.metrics.noiseSuppression, undefined);
  assert.equal(res1.metrics.errorCode, undefined);
  assert.ok(warnings.some((w) => w.includes('retrying without noise_suppression')));

  // Turn 2: model is cached as unsupported -> directly omits noise_suppression on first socket (zero wasted handshake)
  const s2 = mgr.startSession({ audioFormat: 'pcm', audioSampleRate: 16000 });
  s2.pushChunk(Buffer.alloc(3200, 2));
  await flushMicrotasks();
  assert.equal(instances.length, 3);
  instances[2].open();
  assert.equal('noise_suppression' in instances[2].sent[0].extension.request, false);
  instances[2].receiveJson({ type: 'session.created', session: { id: 'sess_cached_2' } });
  instances[2].receiveJson({
    type: 'conversation.item.input_audio_transcription.completed',
    transcript: '缓存生效',
  });
  instances[2].receiveJson({ type: 'session.closed' });
  const res2 = await s2.finish({ timeoutMs: 1000 });
  assert.equal(res2.ok, true);
  assert.equal(res2.text, '缓存生效');

  // Turn 3: after token invalidation (e.g. key rotation), manager re-enables noise_suppression: 1 and telemetry records it
  mgr.invalidateToken('volcengine');
  const s3 = mgr.startSession({ audioFormat: 'pcm', audioSampleRate: 16000 });
  s3.pushChunk(Buffer.alloc(3200, 3));
  await flushMicrotasks();
  assert.equal(instances.length, 4);
  instances[3].open();
  assert.equal(instances[3].sent[0].extension.request.noise_suppression, 1);
  instances[3].receiveJson({ type: 'session.created', session: { id: 'sess_ok_3' } });
  instances[3].receiveJson({
    type: 'conversation.item.input_audio_transcription.completed',
    transcript: '主说话人降噪已开启',
  });
  instances[3].receiveJson({ type: 'session.closed' });
  const res3 = await s3.finish({ timeoutMs: 1000 });
  assert.equal(res3.ok, true);
  assert.equal(res3.metrics.noiseSuppression, 1);

  const store = createAsrTelemetryStore({ maxEntries: 10 });
  recordGatewayAsrTurn(store, { streamRes: res3, transcript: res3.text, sttMs: 120, wavLen: 3244 });
  assert.equal(store.getRecent(1)[0].noiseSuppression, 1);

  // 4. normalizeVolcengineRealtimeConfig is strictly idempotent across double-normalization (manager -> session)
  for (const input of [
    {},
    { noiseSuppression: 'omit' },
    { noiseSuppression: 'none', model: 'custom-legacy-asr-1.0' },
    { noiseSuppression: false },
    { noiseSuppression: '1' },
    { model: 'custom-legacy-asr-1.0' },
  ]) {
    const once = normalizeVolcengineRealtimeConfig(input);
    const twice = normalizeVolcengineRealtimeConfig(once);
    assert.deepEqual(twice, once, `normalizeVolcengineRealtimeConfig must be idempotent for ${JSON.stringify(input)}`);
  }

  // 5. End-to-end manager -> session preserves explicit 'omit' AND omits noise_suppression on non-2.5 runtime auth.model
  const { FakeWebSocket: OmitWs, instances: omitInstances } = createFakeVolcWebSocketClass();
  const mgrOmit = createStreamingAsrManager({
    speechProvider,
    volcengineConfig: { noiseSuppression: 'omit' },
    WebSocketImpl: OmitWs,
  });
  const sOmit = mgrOmit.startSession({ audioFormat: 'pcm', audioSampleRate: 16000 });
  await flushMicrotasks();
  omitInstances[0].open();
  assert.equal('noise_suppression' in omitInstances[0].sent[0].extension.request, false, 'explicit omit must survive manager->session double normalization');
  sOmit.abort();

  const { FakeWebSocket: Non25Ws, instances: non25Instances } = createFakeVolcWebSocketClass();
  const mgrNon25 = createStreamingAsrManager({
    speechProvider: {
      configured: true,
      getAsrProvider: () => 'volcengine',
      issueToken: async () => ({
        provider: 'volcengine',
        token: 'volc-key-legacy',
        endpoint: 'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime',
        model: 'custom-legacy-asr-1.0',
        expiresInSeconds: 600,
      }),
    },
    volcengineConfig: {},
    WebSocketImpl: Non25Ws,
  });
  const sNon25 = mgrNon25.startSession({ audioFormat: 'pcm', audioSampleRate: 16000 });
  await flushMicrotasks();
  non25Instances[0].open();
  assert.equal('noise_suppression' in non25Instances[0].sent[0].extension.request, false, 'default config must omit noise_suppression when runtime auth.model is non-2.5');
  const sigCtrl = new AbortController();
  const pendingVolcFinish = sNon25.finish({ timeoutMs: 10_000, signal: sigCtrl.signal });
  await flushMicrotasks();
  sigCtrl.abort();
  const volcAbortRes = await pendingVolcFinish;
  assert.equal(volcAbortRes.ok, false);
  assert.equal(volcAbortRes.reason, 'aborted');
  assert.equal(non25Instances[0].closed, true);
});

test('volcengineStreamingAsr clears lastPartial on empty completed and preserves lastPartial on clean no_final_phrase', async () => {
  const { FakeWebSocket, instances } = createFakeVolcWebSocketClass();

  // Case 1: partial followed by explicit empty completed -> reason 'empty' (no stale lastPartial)
  const s1 = startVolcengineRealtimeSession({
    device: { audioFormat: 'pcm', audioSampleRate: 16000 },
    config: { apiKey: 'test-key', model: 'seed-asr-realtime-2.5-261225' },
    WebSocketImpl: FakeWebSocket,
  });
  s1.pushChunk(Buffer.alloc(3200, 1));
  await flushMicrotasks();
  instances[0].open();
  instances[0].receiveJson({ type: 'session.created', session: { id: 'sess_empty_comp' } });
  instances[0].receiveJson({ type: 'conversation.item.input_audio_transcription.partial', partial_transcript: '咳' });
  instances[0].receiveJson({ type: 'conversation.item.input_audio_transcription.completed', transcript: '' });
  instances[0].receiveJson({ type: 'session.closed' });
  const r1 = await s1.finish({ timeoutMs: 1000 });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'empty');

  // Case 2: partial followed by clean session.closed without completed -> reason 'no_final_phrase' with lastPartial preview and zero error metadata
  const s2 = startVolcengineRealtimeSession({
    device: { audioFormat: 'pcm', audioSampleRate: 16000 },
    config: { apiKey: 'test-key', model: 'seed-asr-realtime-2.5-261225' },
    WebSocketImpl: FakeWebSocket,
  });
  s2.pushChunk(Buffer.alloc(3200, 2));
  await flushMicrotasks();
  instances[1].open();
  instances[1].receiveJson({ type: 'session.created', session: { id: 'sess_no_final' } });
  instances[1].receiveJson({ type: 'conversation.item.input_audio_transcription.partial', partial_transcript: '呃嗯' });
  instances[1].receiveJson({ type: 'session.closed' });
  const r2 = await s2.finish({ timeoutMs: 1000 });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'no_final_phrase');
  assert.equal(r2.lastPartial, '呃嗯');
  assert.equal(r2.error, undefined);

  // Case 3: recordGatewayAsrTurn counts clean no_final_phrase as emptyCount (not failed)
  const store = createAsrTelemetryStore({ maxEntries: 10 });
  recordGatewayAsrTurn(store, { streamRes: r2, sttResult: { text: '', provider: 'volcengine-ws' }, transcript: '', sttMs: 180, wavLen: 3244 });
  const sum = store.getSummary();
  assert.equal(sum.failed, 0, 'error-free no_final_phrase must not inflate ASR failure count');
  assert.equal(sum.emptyCount, 1, 'error-free no_final_phrase must be counted under emptyCount');
  assert.equal(store.getRecent(1)[0].reason, 'no_final_phrase');
});
