import test from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAsrAudioCapture } from '../src/asrAudioCapture.mjs';
import { createAsrTelemetryStore } from '../src/asrTelemetry.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { createTurnTraceStore } from '../src/turnTrace.mjs';
import { createStreamingAsrUplink } from '../src/streamingAsrUplink.mjs';

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'stackchan-asr-capture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('capture is off by default and control is gated by the bearer token', async (t) => {
  const base = await tempDir(t);
  const directory = join(base, 'capture');
  const capture = createAsrAudioCapture({ directory });
  assert.equal(capture.begin(), null);
  const token = 'fixture-control-token';
  const gateway = createStackChanGateway({
    host: '127.0.0.1', port: 0, controlToken: token, asrAudioCapture: capture,
    lanPresenceProbe: false, speechProvider: { configured: false },
  });
  const { port } = await gateway.start();
  t.after(() => gateway.stop());
  const url = `http://127.0.0.1:${port}/control/asr-capture`;
  const post = (body, headers = {}) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await post({ enabled: true })).status, 401);
  const headers = { Authorization: `Bearer ${token}` };
  assert.equal((await post({ enabled: 'true' }, headers)).status, 400);
  if (process.platform === 'win32') {
    assert.equal((await post({ enabled: true }, headers)).status, 400);
  }
  const status = await (await fetch(url, { headers })).json();
  assert.equal(status.enabled, false);
  assert.equal(Object.hasOwn(status, 'directory'), false);
  assert.doesNotMatch(JSON.stringify(gateway.getStatus()), /asrDebug|asrAudioCapture/);
  gateway.closeAsrAudioCapture();
  assert.equal((await post({ enabled: true }, headers)).status, 503);
  assert.deepEqual(await readdir(base), []);
});

test('opt-in writes a private 16 kHz pair off the turn path, expires, clips retention and purges', { skip: process.platform === 'win32' }, async (t) => {
  const directory = join(await tempDir(t), 'capture');
  const now = Date.now();
  let time = now;
  const capture = createAsrAudioCapture({ directory, maxEntries: 1, nowImpl: () => time });
  t.after(() => capture.close());
  assert.equal((await capture.control({ enabled: true, durationMinutes: 1 })).expiresAt, new Date(now + 60_000).toISOString());
  const record = (pcm) => {
    const turn = capture.begin();
    turn.append('raw', pcm, 8000, 1);
    turn.append('denoised', Buffer.alloc(pcm.length), 8000, 1);
    turn.partial('synthetic partial');
    return turn.finish({ deviceId: '../never-a-path', asrFinal: 'synthetic final', decision: 'empty_asr' });
  };
  const pcm = Buffer.alloc(1600, 1);
  const first = record(pcm);
  assert.equal(typeof first, 'string', 'no promise or filesystem wait in the turn path');
  await capture.flush();
  time += 1;
  const second = record(pcm);
  await capture.flush();
  assert.deepEqual(await readdir(directory), [second]);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  const raw = await readFile(join(directory, second, 'raw.wav'));
  assert.equal(raw.readUInt32LE(24), 16000);
  assert.equal(raw.readUInt32LE(40), 3200);
  assert.equal((await stat(join(directory, second, 'denoised.wav'))).mode & 0o777, 0o600);
  const meta = JSON.parse(await readFile(join(directory, second, 'meta.json'), 'utf8'));
  assert.equal(meta.captureId, second);
  assert.deepEqual(meta.asrPartials, ['synthetic partial']);
  const inFlight = capture.begin();
  time += 60_001;
  assert.equal(capture.begin(), null);
  assert.equal(inFlight.finish({}), null);
  await capture.control({ enabled: true });
  record(pcm); // Purge invalidates a queued write before it can create a capture.
  assert.equal((await capture.control({ action: 'purge' })).enabled, false);
  assert.deepEqual(await readdir(directory), []);
});

test('a REST ASR turn writes the same processed PCM sent for transcription and links its local trace', {
  skip: process.platform === 'win32', timeout: 5000,
}, async (t) => {
  const dir = await tempDir(t);
  const directory = join(dir, 'capture');
  const capture = createAsrAudioCapture({ directory });
  const logFile = join(dir, 'turns.jsonl');
  const turnTrace = createTurnTraceStore({ logFile });
  let uploaded;
  const token = 'fixture-control-token';
  const gateway = createStackChanGateway({
    host: '127.0.0.1', port: 0, controlToken: token, deviceToken: token,
    asrAudioCapture: capture, turnTrace, streamingAsr: false, captureCameraOnListen: false,
    lanPresenceProbe: false, speechProvider: { configured: true, transcribe: async (wav) => { uploaded = wav; return { text: '' }; } },
  });
  const { port } = await gateway.start();
  t.after(() => gateway.stop());
  const response = await fetch(`http://127.0.0.1:${port}/control/asr-capture`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(response.status, 200);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?deviceId=test-asr&token=${token}`);
  t.after(() => ws.close());
  await once(ws, 'open');
  const hello = once(ws, 'message');
  ws.send(JSON.stringify({ type: 'hello', version: 1, audio_params: { format: 'pcm', sample_rate: 16000, channels: 1 } }));
  assert.equal(JSON.parse((await hello)[0].data).type, 'hello');
  const stt = new Promise((resolve) => ws.addEventListener('message', ({ data }) => {
    if (JSON.parse(data).type === 'stt') resolve();
  }));
  const pcm = Buffer.alloc(96_000, 1);
  ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
  ws.send(pcm);
  ws.send(JSON.stringify({ type: 'listen', state: 'stop' }));
  await stt;
  await Promise.all([capture.flush(), turnTrace.flush()]);
  const [id] = await readdir(directory);
  assert.deepEqual((await readFile(join(directory, id, 'raw.wav'))).subarray(44), pcm);
  assert.deepEqual(await readFile(join(directory, id, 'denoised.wav')), uploaded);
  const trace = JSON.parse(await readFile(logFile, 'utf8'));
  const meta = JSON.parse(await readFile(join(directory, id, 'meta.json'), 'utf8'));
  assert.equal(trace.audio.captureId, id);
  assert.equal(trace.audio.suspectedTruncation, true);
  assert.equal(trace.audio.durationMs, 3000);
  assert.equal(meta.decision, 'empty_asr');
  assert.equal(meta.rawRmsDb, trace.audio.rawRmsDb);
});

test('streaming capture observes real PCM on both sides of denoise, including the deferred neural tail', async () => {
  const observed = { raw: [], denoised: [] };
  const input = Buffer.alloc(1920, 1);
  const output = Buffer.alloc(1900, 2);
  const tail = Buffer.alloc(20, 3);
  const stream = createStreamingAsrUplink({
    device: { audioFormat: 'opus', audioSampleRate: 16_000, audioChannels: 1 },
    audioCodec: { decodeOpusToPcm16: async () => input },
    capture: { append: (kind, pcm, rate, channels) => observed[kind].push({ pcm, rate, channels }) },
    createStreamingDenoiseSession: () => ({ process: () => output, finish: () => tail, getMetrics: () => ({ denoiseMode: 'online' }) }),
  });
  assert.deepEqual(await stream.decode([Buffer.from([1])]), output);
  assert.deepEqual(stream.finish(), tail);
  assert.deepEqual(observed, {
    raw: [{ pcm: input, rate: 16000, channels: 1 }],
    denoised: [output, tail].map((pcm) => ({ pcm, rate: 16000, channels: 1 })),
  });
  assert.equal(stream.getMetrics().rawAudioDurationMs, 60);
  assert.ok(stream.getMetrics().denoiseAttenuationDb < 0);
});

test('ASR telemetry defaults to private bounded persistence and excludes free-form errors from disk', async (t) => {
  assert.equal(loadConfigFromEnv({}).asrTelemetryFile, join(homedir(), '.web-agent-hub', 'stackchan-asr-telemetry.jsonl'));
  for (const flag of ['off', 'none', 'false']) {
    assert.equal(loadConfigFromEnv({ STACKCHAN_ASR_TELEMETRY_FILE: flag }).asrTelemetryFile, '');
  }
  const logFile = join(await tempDir(t), 'asr.jsonl');
  const store = createAsrTelemetryStore({ logFile, maxLogBytes: 2400 });
  for (let i = 1; i < 16; ++i) {
    store.record({ provider: 'azure', ok: false, reason: 'free-form sensitive error', audioDurationMs: i });
  }
  await store.flush();
  const data = await readFile(logFile, 'utf8');
  const rows = data.trim().split('\n').map(JSON.parse);
  assert.equal(rows.at(-1).audioDurationMs, 15);
  assert.ok(rows.length < 15 && Buffer.byteLength(data) <= 2400);
  assert.doesNotMatch(data, /free-form sensitive error/);
  if (process.platform !== 'win32') assert.equal((await stat(logFile)).mode & 0o777, 0o600);
});
