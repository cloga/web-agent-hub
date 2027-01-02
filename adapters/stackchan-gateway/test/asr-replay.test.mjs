import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAsrTelemetryStore } from '../src/asrTelemetry.mjs';
import { createGatewayAsrTurnHandler } from '../src/gatewayAsrTurn.mjs';
import { createHubSpeechProvider } from '../src/speech.mjs';
import { createStreamingAsrManager } from '../src/streamingAsr.mjs';
import { createFakeVolcWebSocketClass, flushMicrotasks } from './fakeAsrSocket.mjs';

const pcm = Buffer.alloc(4490 * 32, 0x21);
const logger = { warn() {}, info() {}, error() {} };
function ready(ws) {
  ws.open();
  ws.receiveJson({ type: 'session.created' });
}
function appended(ws) {
  return Buffer.concat(ws.sent.filter((e) => e.type === 'input_audio_buffer.append').map((e) => Buffer.from(e.audio, 'base64')));
}
async function fixture({ audio = pcm, auto = false, failRest = false, stallRest = false, azure = undefined } = {}) {
  const { FakeWebSocket, instances } = createFakeVolcWebSocketClass();
  const rest = [], spoken = [], messages = [];
  const speech = createHubSpeechProvider({
    hubUrl: 'https://hub.example.test', hostToken: 'fixture', speechProvider: 'volcengine',
    fetchImpl: async (url, init) => {
      if (url.endsWith('/capabilities')) return Response.json({ providers: { azure: { configured: azure } } });
      if (url.endsWith('/token')) return Response.json({ provider: 'volcengine', token: 'fixture' });
      assert.ok(url.endsWith('/stt'));
      const body = JSON.parse(init.body);
      rest.push([body.provider, Buffer.from(body.audioBase64, 'base64').subarray(44)]);
      if (stallRest) return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
      if (failRest) throw new Error('private upstream detail');
      return Response.json({ provider: 'azure', text: 'private REST transcript' });
    },
  });
  const manager = createStreamingAsrManager({ speechProvider: speech, WebSocketImpl: FakeWebSocket, logger });
  const device = {
    id: 'fixture', mode: 'manual', listening: true, audioFormat: 'pcm', audioSampleRate: 16000,
    audioChunks: [audio], conn: { readyState: 'open', sendJson: (msg) => messages.push(msg) },
  };
  const session = device.asrSession = manager.startSession(device);
  await flushMicrotasks();
  ready(instances[0]);
  session.pushChunk(audio);
  await session.flush();
  // Exercise an already-selected Volcengine WS with no cached REST capabilities.
  if (auto) speech.setProvider('auto');
  if (azure !== undefined) await speech.getCapabilities();
  const run = (asrTelemetry) => createGatewayAsrTurnHandler({
    asrTelemetry, speechProvider: speech, getAsrProvider: speech.getAsrProvider,
    audioFrontend: { processUtterancePcm16: (input) => ({ pcm: input }) },
    stopDeviceVad() {}, releaseDialogFocus() {}, schedulePostTurn() {}, clearStaleWerewolfUi() {},
    hardwareCtrl: { setFeedbackState() {}, stopPulse() {} }, stage: { updateSubtitle() {} },
    getDevicePipelineMode: () => 'echo', sessionRouter: { getActiveSession: () => null },
    speakToDevice: async (_dev, text) => spoken.push(text),
    lastDiagnostics: {}, telemetry: { sttErrors: 0 }, logger,
  })(device, {});
  return { instances, rest, speech, session, run, spoken, messages };
}

async function diskStore(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'stackchan-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'asr.jsonl');
  const store = createAsrTelemetryStore({ logFile });
  async function read() {
    await store.flush();
    const text = await readFile(logFile, 'utf8');
    assert.doesNotMatch(text, /private|transcript content|lastPartial/);
    return text.trim().split('\n').map((line) => JSON.parse(line));
  }
  return { store, read, reload: () => createAsrTelemetryStore({ logFile }).getSummary() };
}

for (const outcome of ['replay', 'REST', 'failure']) {
  test(`00:58:46 server_vad zero-partial timeout: ${outcome} is recorded once`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2027-01-01T00:58:41.837Z') });
    const { store, read } = await diskStore(t);
    const { instances, run, rest, speech, spoken, messages } = await fixture({
      auto: outcome !== 'replay', failRest: outcome === 'failure',
    });
    assert.equal(speech.getCachedCapabilities(), null);
    t.mock.timers.tick(2435);
    const done = run(store);
    await flushMicrotasks();
    t.mock.timers.tick(2500);
    await flushMicrotasks();
    assert.equal(new Date().toISOString(), '2027-01-01T00:58:46.772Z');
    assert.equal(instances.length, 2);
    assert.equal(instances[0].closed, true);
    assert.equal(rest.length, 0);
    const retry = instances[1];
    ready(retry);
    assert.deepEqual(appended(retry), pcm);
    if (outcome === 'replay') {
      retry.receiveJson({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'private WS transcript' });
      retry.receiveJson({ type: 'session.closed' });
    } else {
      retry.fail('private upstream detail');
    }
    await done;
    assert.equal(instances.length, 2);
    assert.deepEqual(rest, outcome === 'replay' ? [] : [['azure', pcm]]);
    assert.equal(spoken.length, 1);
    assert.equal(messages.filter((msg) => msg.type === 'stt').length, outcome === 'failure' ? 0 : 1);
    const rows = await read();
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.deepEqual([row.audioDurationMs, row.partialsCount, row.turnDetectionMode, row.stitchMode], [4490, 0, 'server_vad', 'arrival']);
    assert.deepEqual([row.retryCount, row.retryReason, row.retrySucceeded], [1, 'timeout', outcome === 'replay']);
    assert.equal(row.ok, outcome !== 'failure');
    assert.equal(row.fallbackUsed, outcome !== 'replay');
    if (row.fallbackUsed) assert.equal(row.fallbackReason, 'ws_error');
    assert.equal(speech.getAsrCircuitState().providers.volcengine.consecutiveFailures, outcome === 'replay' ? 0 : 1);
    const usage = speech.usageTracker.peekDelta().items.find((item) => item.provider === 'volcengine');
    assert.deepEqual([usage.calls, usage.errors, usage.audioDurationMs], [2, outcome === 'replay' ? 1 : 2, 8980]);
  });
}

test('one 3500ms replay deadline includes a stalled handshake, and signal abort closes it immediately', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const abort of [true, false]) {
    const { session, instances, rest } = await fixture();
    const ac = new AbortController();
    instances[0].emit('close', 1006, 'lost');
    const result = session.finish({ signal: ac.signal });
    await flushMicrotasks();
    assert.equal(instances.length, 2);
    if (abort) ac.abort();
    else {
      t.mock.timers.tick(3499);
      assert.equal(instances[1].closed, false);
      t.mock.timers.tick(1);
    }
    const res = await result;
    assert.equal(res.ok, false);
    assert.equal(res.metrics.retryReason, 'ws_closed');
    assert.equal(res.metrics.retrySucceeded, false);
    if (abort) assert.equal(res.reason, 'aborted');
    assert.equal(instances[1].closed, true);
    assert.equal(await session.finish(), res);
    assert.equal(instances.length, 2);
    assert.deepEqual(rest, []);
  }
});

test('confirmed Azure can recover fixed Volcengine after replay with one WAV across multiple gaps', async () => {
  const { session, instances, rest } = await fixture({ azure: true });
  for (const [item_id, audio_end_ms] of [['a', 1500], ['b', 4000]]) {
    instances[0].receiveJson({ type: 'input_audio_buffer.speech_stopped', item_id, audio_end_ms });
  }
  instances[0].fail();
  const pending = session.finish();
  await flushMicrotasks();
  instances[1].fail();
  const res = await pending;
  assert.deepEqual([res.ok, res.provider, res.metrics.fallbackUsed, res.metrics.retryCount], [true, 'azure', true, 1]);
  assert.deepEqual(rest, [['azure', pcm]]);
});

test('no replay on abort, clean silence, invalid PCM, oversized turns, auth/parameter errors or open circuit', async () => {
  for (const cause of ['abort', 'empty', 'no_final_phrase', 'silent', 'odd', 'long', 'tripped', 400, 401, 403, 45000030, 4403]) {
    const audio = cause === 'long' ? Buffer.alloc(25001 * 32, 1) : cause === 'silent' ? Buffer.alloc(3200) : cause === 'odd' ? Buffer.alloc(31, 1) : pcm;
    const { session, instances, speech, rest } = await fixture({ audio });
    const ws = instances[0];
    if (cause === 'tripped') for (let i = 0; i < 3; i++) speech.recordAsrFailure('volcengine', new Error('timeout'));
    if (cause === 'abort') session.abort();
    else if (cause === 'empty' || cause === 'no_final_phrase') {
      if (cause === 'no_final_phrase') ws.receiveJson({ type: 'conversation.item.input_audio_transcription.partial', transcript: 'private' });
      ws.receiveJson({ type: 'session.closed' });
    } else if (cause === 4403) ws.emit('close', cause, 'forbidden');
    else if (typeof cause === 'number') ws.emit('error', { code: cause, message: 'ws_error' });
    else ws.fail();
    const count = instances.length;
    const res = await session.finish({ timeoutMs: 10 });
    assert.equal(res.metrics.retryCount, 0, String(cause));
    assert.equal(instances.length, count, String(cause));
    assert.deepEqual(rest, []);
  }
});

test('voiced zero-final recovery observes the provider deadline and never retries REST', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { instances, run, rest } = await fixture({ auto: true, stallRest: true });
  const store = createAsrTelemetryStore();
  instances[0].receiveJson({ type: 'session.closed' });
  const done = run(store);
  await flushMicrotasks();
  assert.equal(rest.length, 1);
  t.mock.timers.tick(15000);
  await done;
  assert.equal(rest.length, 1);
  const summary = store.getSummary();
  assert.deepEqual([summary.fallbacks, summary.failed, summary.suspectedEmptyCount], [1, 1, 1]);
});

test('auto REST treats unknown Azure as available, but not disabled or tripped Azure', async () => {
  for (const azure of [undefined, false, true]) {
    const { speech, run, instances, rest } = await fixture({ auto: true, azure });
    assert.equal(speech.resolveAsrProvider({ restOnly: true }), azure === false ? '' : 'azure');
    if (azure !== false) for (let i = 0; i < 3; i++) speech.recordAsrFailure('azure', new Error('timeout'));
    assert.equal(speech.resolveAsrProvider({ restOnly: true }), '');
    instances[0].fail();
    const done = run(createAsrTelemetryStore());
    await flushMicrotasks();
    instances[1].fail();
    await done;
    assert.deepEqual(rest, []);
  }
});

test('only safe attempt enums persist; summary counts attempted fallback even when it fails', async (t) => {
  const { store, read, reload } = await diskStore(t);
  store.record({ ok: true, retryCount: 1, retrySucceeded: true, retryReason: 'timeout' });
  store.record({ ok: false, retryCount: 1, retryReason: 'private', fallbackUsed: true, fallbackReason: 'private', lastPartial: 'private' });
  store.record({ ok: true, fallbackUsed: true, fallbackReason: 'ws_closed' });
  store.record({ ok: true });
  const rows = await read();
  assert.equal(rows[2].fallbackReason, 'ws_closed');
  const summary = reload();
  assert.equal(summary.failureRate, 0.25);
  assert.deepEqual([summary.retries, summary.retrySuccesses, summary.retrySuccessRate, summary.fallbacks], [2, 1, 0.5, 2]);
});
