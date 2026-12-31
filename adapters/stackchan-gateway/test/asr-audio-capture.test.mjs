import test from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, rmdir, stat, symlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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

test('an owned 0775 parent allows authenticated enable and purge without widening capture access', { skip: process.platform === 'win32' }, async (t) => {
  const base = await tempDir(t);
  const parent = join(base, 'hub');
  await mkdir(parent);
  await chmod(parent, 0o775);
  const directory = join(parent, 'capture');
  const capture = createAsrAudioCapture({ directory, logger: { warn() {} } });
  const gateway = createStackChanGateway({
    host: '127.0.0.1', port: 0, controlToken: 'fixture', asrAudioCapture: capture,
    lanPresenceProbe: false, speechProvider: { configured: false },
  });
  const { port } = await gateway.start();
  t.after(() => gateway.stop());
  const post = (body) => fetch(`http://127.0.0.1:${port}/control/asr-capture`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fixture' }, body: JSON.stringify(body),
  });
  assert.equal((await post({ enabled: true })).status, 200);
  assert.equal((await stat(parent)).mode & 0o7777, 0o1775);
  const turn = capture.begin();
  turn.append('raw', Buffer.alloc(32), 16000, 1);
  turn.append('denoised', Buffer.alloc(32), 16000, 1);
  const id = turn.finish({});
  await capture.flush();
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(directory, id, 'raw.wav'))).mode & 0o777, 0o600);
  assert.equal((await post({ action: 'purge' })).status, 200);
  assert.deepEqual(await readdir(directory), []);
  await chmod(parent, 0o777);
  assert.equal((await post({ enabled: true })).status, 500);
  await chmod(parent, 0o775);
  await rmdir(directory);
  await symlink(base, directory, 'dir');
  assert.equal((await post({ enabled: true })).status, 500);
  assert.equal((await post({ action: 'purge' })).status, 500);
  assert.deepEqual(await readdir(base), ['hub']);
});

test('extending live capture preserves the grant, while off, expiry and purge revoke it', { skip: process.platform === 'win32' }, async (t) => {
  const directory = join(await tempDir(t), 'capture');
  let time = Date.now();
  const capture = createAsrAudioCapture({ directory, nowImpl: () => time });
  t.after(() => capture.close());
  const startTurn = () => {
    const turn = capture.begin();
    turn.append('raw', Buffer.alloc(32), 16000, 1);
    turn.append('denoised', Buffer.alloc(32), 16000, 1);
    return turn;
  };
  await capture.control({ enabled: true, durationMinutes: 1 });
  const live = startTurn();
  time += 30_000;
  await capture.control({ enabled: true, durationMinutes: 2 });
  time += 31_000;
  const id = live.finish({});
  assert.equal(typeof id, 'string');
  await capture.flush();
  assert.deepEqual(await readdir(directory), [id]);
  const revoked = startTurn();
  await capture.control({ enabled: false });
  await capture.control({ enabled: true, durationMinutes: 1 });
  assert.equal(revoked.finish({}), null);
  const expired = startTurn();
  time += 60_001;
  await capture.control({ enabled: true });
  assert.equal(expired.finish({}), null, 'renewing after expiry must not revive the old grant');
  const purged = startTurn();
  await capture.control({ action: 'purge' });
  await capture.control({ enabled: true });
  assert.equal(purged.finish({}), null);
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

for (const mode of ['auto', 'realtime', 'streaming']) {
  test(`live capture records the next ${mode} turn without backfilling pre-opt-in frames`, {
    skip: process.platform === 'win32', timeout: 8000,
  }, async (t) => {
    const directory = join(await tempDir(t), 'capture');
    const capture = createAsrAudioCapture({ directory });
    const before = Buffer.alloc(1920, 0x01);
    const after = Buffer.alloc(1920);
    for (let i = 0; i < 960; ++i) after.writeInt16LE(i % 16 < 8 ? 3400 : -3400, i * 2);
    const streaming = mode === 'streaming';
    const streamed = [];
    let uploaded;
    const gateway = createStackChanGateway({
      host: '127.0.0.1', port: 0, controlToken: 'fixture', asrAudioCapture: capture,
      lanPresenceProbe: false, streamingAsr: false, captureCameraOnListen: false,
      vad: { windowFrames: 1, minSpeechFrames: 1, noSpeechTimeoutMs: streaming ? 4000 : 180, inactivityTimeoutMs: 2500 },
      ...(streaming ? { streamingAsrManager: {
        isAvailable: () => true,
        startSession: () => ({
          backend: 'azure', pushChunk: (chunk) => streamed.push(chunk), abort() {},
          finish: async () => ({ ok: true, text: '', provider: 'azure-ws' }),
        }),
      } } : {}),
      speechProvider: {
        configured: true,
        transcribe: async (wav) => { uploaded = wav; return { text: '' }; },
      },
    });
    const { port } = await gateway.start();
    t.after(() => gateway.stop());
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?deviceId=live`);
    t.after(() => ws.close());
    await once(ws, 'open');
    const onMessage = (predicate) => new Promise((resolve) => {
      const handle = ({ data }) => {
        if (typeof data !== 'string' || !predicate(JSON.parse(data))) return;
        ws.removeEventListener('message', handle);
        resolve();
      };
      ws.addEventListener('message', handle);
    });
    const send = (msg) => ws.send(JSON.stringify(msg));
    const hello = onMessage((msg) => msg.type === 'hello');
    send({ type: 'hello', version: 1, audio_params: { format: 'pcm', sample_rate: 16000, channels: 1, frame_duration: 60 } });
    await hello;
    const listening = onMessage((msg) => msg.type === 'llm' && msg.emotion === 'curious');
    send({ type: 'listen', state: 'start', mode: mode === 'auto' ? 'auto' : 'realtime' });
    await listening;
    ws.send(before);
    if (!streaming) {
      while (gateway.getStatus().connectedDevices[0]?.lastVadReason !== 'no_speech') await delay(15, undefined, { signal: t.signal });
    } else {
      await delay(60);
    }
    const response = await fetch(`http://127.0.0.1:${port}/control/asr-capture`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fixture' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(response.status, 200);
    const stt = onMessage((msg) => msg.type === 'stt');
    for (let i = 0; i < 8; ++i) { ws.send(after); await delay(30); }
    send({ type: 'listen', state: 'stop' });
    await stt;
    await capture.flush();
    if (streaming) assert.deepEqual(streamed[0], before, 'live capture must not change the existing ASR stream');
    else assert.ok(uploaded?.length > 44, 'ASR must still receive the input');
    const entries = await readdir(directory);
    assert.equal(entries.length, 1);
    const raw = (await readFile(join(directory, entries[0], 'raw.wav'))).subarray(44);
    assert.ok(raw.length >= after.length);
    assert.equal(raw.includes(before), false);
    assert.deepEqual(raw.subarray(0, after.length), after);
    const meta = JSON.parse(await readFile(join(directory, entries[0], 'meta.json'), 'utf8'));
    assert.equal(meta.audioSource, 'post_opt_in_replay');
    assert.equal(meta.asrFinal, '');
    assert.deepEqual(meta.asrPartials, []);
  });
}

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
