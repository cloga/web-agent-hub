import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { synthesizeSpeech } from '../../../api/src/lib/speechBroker.js';
import { createStackChanGateway } from '../src/gateway.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { createMobileVoiceController } from '../src/mobileVoice.mjs';
import { createAzureSpeechProvider, createHubSpeechProvider } from '../src/speech.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';
import { createFakeVolcWebSocketClass, flushMicrotasks } from './fakeAsrSocket.mjs';

const mobileToken = randomUUID();
const controlToken = randomUUID();
const bearer = (value) => ({ Authorization: `Bearer ${value}` });
const pcm = { format: 'pcm16', sample_rate: 16000, channels: 1 };
const hello = { type: 'hello', clientId: 'android-ptt', audio_params: pcm, tts_format: 'pcm16' };
const start = { type: 'listen', state: 'start', mode: 'manual' };
const stop = { type: 'listen', state: 'stop' };
const abort = { type: 'abort' };
const audio = Buffer.from([16, 0, 32, 0]);

async function setup(t, options = {}) {
  const gateway = createStackChanGateway({
    port: 0, mobileToken, controlToken, defaultSessionId: 'bound-session',
    lanPresenceProbe: false, onnxVoiceprint: false, audioFrontendConfig: { highpassHz: 0, denoiseEnabled: false },
    logger: {}, hubClient: {}, speechProvider: {}, ...options,
  });
  const { address: host, port } = await gateway.start();
  const sockets = new Set();
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await gateway.stop();
  });

  function upgrade(headers = bearer(mobileToken), path = '/mobile/ws') {
    return new Promise((resolve, reject) => {
      const req = http.get({
        host, port, path, agent: false,
        headers: {
          Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': randomBytes(16).toString('base64'), ...headers,
        },
      });
      req.once('error', reject);
      req.once('response', (res) => { res.resume(); resolve({ status: res.statusCode }); });
      req.once('upgrade', (res, socket, head) => {
        sockets.add(socket);
        socket.setTimeout(5000, () => socket.destroy());
        const frames = readFrames(socket, head);
        resolve({
          status: res.statusCode, socket,
          send(value) {
            const binary = Buffer.isBuffer(value);
            socket.write(encodeWsFrame(binary ? 2 : 1, binary ? value : JSON.stringify(value), { masked: true }));
          },
          async next() {
            const frame = await frames.next();
            assert.equal(frame.done, false, 'unexpected end of socket');
            return frame.value;
          },
        });
      });
    });
  }
  async function connect(message = hello, headers) {
    const client = await upgrade(headers);
    assert.equal(client.status, 101);
    client.send(message);
    const greeting = await client.next();
    assert.equal(greeting.type, 'hello');
    assert.equal(greeting.protocol, 1);
    assert.ok(greeting.session_id);
    assert.deepEqual(greeting.audio_params, pcm);
    if (message.tts_format === 'pcm16') assert.deepEqual(greeting.tts, pcm);
    return client;
  }
  return { gateway, upgrade, connect };
}

async function* readFrames(socket, head) {
  let data = head;
  const input = socket[Symbol.asyncIterator]();
  async function need(size) {
    while (data.length < size) {
      const { done, value } = await input.next();
      assert.equal(done, false, 'missing WebSocket frame');
      data = Buffer.concat([data, value]);
    }
  }
  while (true) {
    await need(2);
    const opcode = data[0] & 15;
    const header = data[1] === 126 ? 4 : data[1] === 127 ? 10 : 2;
    await need(header);
    const size = header === 4 ? data.readUInt16BE(2) : header === 10 ? Number(data.readBigUInt64BE(2)) : data[1];
    await need(header + size);
    const body = data.subarray(header, header + size);
    data = data.subarray(header + size);
    if (opcode === 8) return yield { close: body.readUInt16BE(0) };
    if (opcode === 9) socket.write(encodeWsFrame(10, body, { masked: true }));
    else yield opcode === 1 ? JSON.parse(body) : body;
  }
}

async function listen(client) {
  client.send(start);
  assert.deepEqual(await client.next(), { type: 'state', state: 'listening' });
}

test('mobile upgrade rejects missing, wrong, device, query and shadowed control credentials on loopback', async (t) => {
  const deviceToken = randomUUID();
  const { upgrade, connect } = await setup(t, { deviceToken });
  for (const headers of [{}, bearer(randomUUID()), bearer(deviceToken), bearer(controlToken), { 'X-Control-Token': controlToken }]) {
    assert.equal((await upgrade(headers)).status, 401);
  }
  assert.equal((await upgrade({}, `/mobile/ws?token=${mobileToken}`)).status, 401);
  assert.equal((await upgrade(bearer(mobileToken), `/mobile/ws?token=${mobileToken}`)).status, 401);
  await connect(hello, { 'X-Mobile-Token': mobileToken });
  await connect();
});

test('unconfigured mobile endpoint fails closed, with control fallback only when mobile token is blank', async (t) => {
  const disabled = await setup(t, { mobileToken: '', controlToken: '' });
  assert.equal((await disabled.upgrade({})).status, 401);
  assert.equal((await disabled.upgrade()).status, 401);
  const fallback = await setup(t, { mobileToken: ' ' });
  await fallback.connect(hello, bearer(controlToken));
  assert.equal((await fallback.upgrade()).status, 401);
  assert.equal(loadConfigFromEnv({ STACKCHAN_MOBILE_TOKEN: mobileToken }).mobileToken, mobileToken);
});

test('phone is never a device or hardware target, even with a matching robot ID', async (t) => {
  const { gateway, upgrade, connect } = await setup(t);
  const initial = gateway.getStatus();
  const phone = await connect();
  await listen(phone);
  const status = gateway.getStatus();
  assert.deepEqual(status.connectedDevices, []);
  assert.deepEqual(status.lastHardwareSeenAt, initial.lastHardwareSeenAt);
  assert.deepEqual(status.hardwareHealth, initial.hardwareHealth);
  assert.equal(gateway.getActivityState().listeningDevices, 0);
  assert.equal(gateway.getActivityState().busy, true);
  assert.equal((await gateway.showImage({ clear: true })).code, 'IMAGE_DEVICE_OFFLINE');
  assert.equal((await gateway.capturePhoto()).triggeredDeviceCapture, false);
  const robot = await upgrade(bearer(controlToken), '/ws?deviceId=robot');
  assert.equal(robot.status, 101);
  await connect({ ...hello, clientId: 'robot' });
  assert.deepEqual(gateway.getStatus().connectedDevices.map((d) => d.deviceId), ['robot']);
  assert.equal((await gateway.showImage({ clear: true })).code, 'FIRMWARE_SCREEN_IMAGE_UNSUPPORTED');
  phone.send(abort);
  assert.deepEqual(await phone.next(), { type: 'state', state: 'idle' });
  assert.equal(gateway.getActivityState().connectedDevices, 1);
});

test('live PCM, read-only routing, partial, ordered early speech, final tail and no capture or diagnostic audio', async (t) => {
  const sent = [], inputs = [], captures = [], logs = [];
  const reply = Promise.withResolvers();
  let options, peer, subscriptionClosed = false;
  const { gateway, connect } = await setup(t, {
    logger: { warn: (...args) => logs.push(args), info: (...args) => logs.push(args) },
    asrAudioCapture: {
      beginForChunks: () => captures.push('begin'), forTurn: () => captures.push('turn'),
      noteChunk: () => captures.push('chunk'), close() {}, flush() {},
    },
    audioDiagSampler: { enabled: true, enqueueCapture: () => captures.push('diag') },
    streamingAsrManager: {
      isAvailable: () => true,
      startSession(device, opts) {
        peer = device;
        options = opts;
        return {
          pushChunk(chunk) { inputs.push(chunk); opts.onPartial('partial'); },
          async finish() { return { ok: true, text: '  transcript  ', speakerCount: 2 }; },
          abort() {},
        };
      },
    },
    hubClient: {
      async sendTurn(id, payload) { sent.push({ id, payload }); return { turnId: 'turn-1' }; },
      async subscribeTurnDeltas(id, turnId, { onDelta }) {
        onDelta({ delta: 'First!' });
        return { close() { subscriptionClosed = true; } };
      },
      waitForTurnReply: () => reply.promise,
    },
    speechProvider: {
      async synthesizeStream() {
        return { sampleRate: 24000, channels: 1, chunks: (async function* () { yield audio; yield audio; })() };
      },
    },
  });
  gateway.bindCompute({ hostId: 'compute', model: 'bound-model', reasoningEffort: 'low', speedPreset: 'balanced' });
  gateway.bindSession('bound-session');
  const client = await connect({ ...hello, session_id: 'ignored' });
  await listen(client);
  client.send(audio);
  assert.deepEqual(await client.next(), { type: 'stt_partial', text: 'partial' });
  assert.equal(options.capture, null);
  assert.equal(peer.audioFormat, 'pcm16');
  assert.equal(peer.audioSampleRate, 16000);
  assert.equal(peer.audioChannels, 1);
  assert.deepEqual(inputs, [audio]);
  client.send(stop);
  assert.deepEqual(await client.next(), { type: 'stt_final', text: 'transcript' });
  assert.deepEqual(inputs[0], Buffer.alloc(audio.length));
  assert.deepEqual(await client.next(), { type: 'reply_delta', delta: 'First!' });
  assert.equal(sent.length, 1);
  const [{ id, payload }] = sent;
  assert.equal(id, 'bound-session');
  assert.equal(payload.executionMode, 'readonly');
  assert.equal(payload.model, 'bound-model');
  assert.equal(payload.reasoningEffort, 'low');
  assert.equal(payload.rawUserUtterance, 'transcript');
  assert.equal(payload.adaptiveEscalation.unsafeAudio, true);
  assert.match(payload.prompt, /handoff_to_chief/);
  assert.match(payload.prompt, /transcript$/);
  assert.doesNotMatch(payload.prompt, /\[SILENT\]/);
  assert.equal(payload.voiceprintAttestation, undefined);
  for (const sentence of ['First!', 'Final.']) {
    assert.deepEqual(await client.next(), { type: 'tts_start', format: 'pcm16', sample_rate: 24000, channels: 1, sentence });
    assert.deepEqual(await client.next(), audio);
    assert.deepEqual(await client.next(), audio);
    assert.deepEqual(await client.next(), { type: 'tts_end', sentence });
    if (sentence === 'First!') {
      reply.resolve({ status: 'completed', content: 'First! Final.' });
      assert.deepEqual(await client.next(), { type: 'reply_delta', delta: ' Final.' });
    }
  }
  const { latencyMs, ...done } = await client.next();
  assert.ok(Number.isFinite(latencyMs) && latencyMs >= 0);
  assert.deepEqual(done, { type: 'turn_done', ok: true, turnId: 'turn-1', transcript: 'transcript', replyText: 'First! Final.' });
  assert.equal(subscriptionClosed, true);
  assert.equal(gateway.getActivityState().busy, false);
  assert.deepEqual(captures, []);
  assert.doesNotMatch(JSON.stringify(logs), /partial|transcript|First!|Buffer/);
});

test('real streaming manager sends raw PCM to Volcengine without decoding and falls back to Azure WAV', async (t) => {
  const { FakeWebSocket, instances } = createFakeVolcWebSocketClass();
  const calls = [];
  let decodes = 0;
  const { connect } = await setup(t, {
    audioCodec: { decodeOpusToPcm16() { decodes++; } },
    streamingAsrWebSocketImpl: FakeWebSocket,
    volcengineAsr: { apiKey: randomUUID() },
    speechProvider: {
      configured: true, getAsrProvider: () => 'auto', resolveAsrProvider: () => 'azure',
      async transcribe(wav, opts) { calls.push({ wav: Buffer.from(wav), opts }); return { text: '  ' }; },
    },
  });
  const client = await connect();
  await listen(client);
  const [ws] = instances;
  ws.open();
  ws.receiveJson({ type: 'session.created' });
  const chunk = Buffer.alloc(1920, 3);
  for (let i = 0; i < 12; i++) client.send(chunk);
  client.send(stop);
  await t.waitFor(() => assert.ok(ws.sent.some((ev) => ev.type === 'session.close')), { interval: 5 });
  const frames = ws.sent.filter((ev) => ev.type === 'input_audio_buffer.append');
  const expected = Buffer.alloc(12 * 1920, 3);
  assert.ok(Buffer.concat(frames.map((ev) => Buffer.from(ev.audio, 'base64'))).equals(expected));
  ws.fail();
  await t.waitFor(() => assert.equal(instances.length, 2), { interval: 5 });
  instances[1].fail();
  assert.deepEqual(await client.next(), { type: 'stt_final', text: '' });
  assert.deepEqual(await client.next(), { type: 'turn_done', ok: true, empty: true });
  assert.equal(decodes, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.provider, 'azure');
  assert.deepEqual(calls[0].wav.subarray(44), expected);
});

test('unavailable ASR uses mono WAV and final-only replies reach Android as text and MP3', async (t) => {
  let wav, sent, streamAttempts = 0;
  const formats = [];
  const { connect } = await setup(t, {
    streamingAsr: false,
    speechProvider: {
      async transcribe(input) { wav = Buffer.from(input); return { text: 'input', backgroundNoise: true }; },
      async synthesizeStream() { streamAttempts++; return null; },
      async synthesize(text, opts) { formats.push(opts.outputFormat); return { audio, contentType: 'audio/mpeg' }; },
    },
    hubClient: {
      async sendTurn(id, payload) { sent = payload; return { turnId: 'turn' }; },
      waitForTurnReply: async () => ({ status: 'completed', content: 'Result.' }),
    },
  });
  for (const tts_format of ['mp3', 'pcm16']) {
    const client = await connect({ ...hello, tts_format });
    await listen(client);
    client.send(audio);
    client.send(stop);
    assert.deepEqual(await client.next(), { type: 'stt_final', text: 'input' });
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt16LE(22), 1);
    assert.deepEqual(wav.subarray(44), audio);
    assert.deepEqual(await client.next(), { type: 'reply_delta', delta: 'Result.' });
    assert.equal(sent.adaptiveEscalation.unsafeAudio, true);
    assert.deepEqual(await client.next(), {
      type: 'tts_start', format: 'mp3', mime: 'audio/mpeg', sample_rate: 24000, channels: 1, sentence: 'Result.',
    });
    assert.deepEqual(await client.next(), audio);
    assert.deepEqual(await client.next(), { type: 'tts_end', sentence: 'Result.' });
    assert.equal((await client.next()).ok, true);
  }
  assert.equal(streamAttempts, 1);
  assert.deepEqual(formats, ['mp3', 'mp3']);
});

for (const [provider, route] of [
  ['azure', 'cold'], ['volcengine', 'cold'],
  ['azure', 'circuit'], ['volcengine', 'circuit'],
  ['azure', 'direct'], ['volcengine', 'direct'],
  ['azure', 'token-unavailable'], ['volcengine', 'token-unavailable'],
]) {
  test(`MP3 reaches the ${provider} wire format via ${route} speech routing`, async (t) => {
    const formats = [], broker = [];
    const azure = provider === 'azure';
    const env = { HUB_SPEECH_DEFAULT_PROVIDER: provider, HUB_AZURE_SPEECH_KEY: randomUUID(), HUB_VOLCENGINE_API_KEY: randomUUID() };
    async function upstream(url, init) {
      if (init.headers['X-Microsoft-OutputFormat']) {
        formats.push(init.headers['X-Microsoft-OutputFormat']);
        return new Response(audio);
      }
      const { format, sample_rate } = JSON.parse(init.body).output_format;
      formats.push(`${format}:${sample_rate}`);
      return Response.json({ event: 'audio', audio: audio.toString('base64') });
    }
    const speechProvider = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test', hostToken: randomUUID(), asrCircuitFailureThreshold: 1,
      directSpeech: route === 'direct' || route === 'token-unavailable', logger: {},
      async fetchImpl(url, init) {
        if (url.endsWith('/capabilities')) return Response.json(route === 'cold' ? {} : {
          defaultProvider: provider, providers: { azure: { configured: true }, volcengine: { configured: true } },
        });
        if (url.endsWith('/token')) {
          if (route === 'token-unavailable') return Response.json({ code: 'SPEECH_NOT_CONFIGURED' }, { status: 503 });
          return Response.json({ provider, region: 'eastus', token: randomUUID() });
        }
        if (!url.endsWith('/api/speech/tts')) return upstream(url, init);
        const response = await synthesizeSpeech(JSON.parse(init.body), { env, fetchImpl: upstream });
        broker.push(response.ok ? response.provider : response.code);
        return response.ok
          ? new Response(response.audio, { headers: { 'content-type': response.contentType } })
          : Response.json(response, { status: response.status });
      },
    });
    await speechProvider.getCapabilities();
    if (route === 'circuit') {
      speechProvider.recordAsrFailure(provider, new Error('unavailable'));
      assert.notEqual(speechProvider.getCachedCapabilities().defaultProvider, provider);
    }
    const { connect } = await setup(t, {
      speechProvider,
      streamingAsrManager: {
        isAvailable: () => true,
        startSession: () => ({ pushChunk() {}, finish: async () => ({ ok: true, text: 'input' }) }),
      },
      hubClient: {
        sendTurn: async () => ({ turnId: 'turn' }),
        waitForTurnReply: async () => ({ status: 'completed', content: 'Result.' }),
      },
    });
    const client = await connect({ ...hello, tts_format: route === 'direct' ? 'mp3' : 'pcm16' });
    await listen(client);
    client.send(audio);
    client.send(stop);
    assert.equal((await client.next()).type, 'stt_final');
    assert.equal((await client.next()).type, 'reply_delta');
    const speech = await client.next();
    assert.deepEqual(broker, route === 'direct' ? [] : [provider]);
    assert.deepEqual(formats, [azure ? 'audio-24khz-48kbitrate-mono-mp3' : 'mp3:24000']);
    assert.deepEqual(speech, {
      type: 'tts_start', format: 'mp3', mime: 'audio/mpeg', sample_rate: 24000, channels: 1, sentence: 'Result.',
    });
    assert.deepEqual(await client.next(), audio);
    assert.equal((await client.next()).type, 'tts_end');
    assert.equal((await client.next()).type, 'turn_done');
  });
}

test('auto ASR falls back once across providers, never replays cancellation or permanent same-provider errors', async (t) => {
  const rest = [], failures = [], successes = [];
  let attempt;
  const { connect } = await setup(t, {
    speechProvider: {
      configured: true, getAsrProvider: () => attempt.mode ?? 'auto',
      resolveAsrProvider: () => 'azure',
      getAsrCircuitState: () => ({ providers: { azure: { tripped: attempt.tripped } } }),
      getCachedCapabilities: () => ({ providers: { azure: { configured: !attempt.disabled } } }),
      recordAsrFailure(provider, error) { failures.push([provider, error.message]); },
      recordAsrSuccess(provider) { successes.push(provider); },
      async transcribe(wav, opts) {
        rest.push([opts.provider, Buffer.from(wav.subarray(44))]);
        if (attempt.restFailure) throw Object.assign(new Error('private-rest-detail'), attempt.restFailure);
        return { provider: 'azure', text: '' };
      },
    },
    streamingAsrManager: {
      isAvailable: () => true,
      startSession() {
        const { backend = 'volcengine', fault, stage } = attempt;
        function reject() { throw Object.assign(new Error('private-stream-detail'), { provider: backend, ...fault }); }
        if (stage === 'start') reject();
        return {
          backend, abort() {},
          pushChunk() { if (stage === 'push') reject(); },
          async finish() {
            if (stage === 'finish') reject();
            return { ok: false, provider: `${backend}-ws`, ...fault };
          },
        };
      },
    },
  });
  const client = await connect();
  async function run(input, expectRest, expectError = !expectRest) {
    attempt = input;
    rest.length = failures.length = successes.length = 0;
    await listen(client);
    client.send(audio);
    client.send(stop);
    const result = await client.next();
    assert.deepEqual(rest, expectRest ? [['azure', audio]] : [], JSON.stringify(input));
    if (expectError) assert.equal(result.type, 'error');
    else {
      assert.deepEqual(result, { type: 'stt_final', text: '' });
      assert.deepEqual(await client.next(), { type: 'turn_done', ok: true, empty: true });
    }
    assert.doesNotMatch(JSON.stringify([failures, result]), /private-/);
  }
  for (const fault of [
    { status: 400 }, { status: 401 }, { upstreamStatus: 403 }, { status: 503 },
    { code: 'SPEECH_NOT_CONFIGURED' }, { errorCode: 'SPEECH_CAPABILITY_UNAVAILABLE' }, { code: 'WS_4401' },
  ]) {
    await run({ fault }, true);
    assert.deepEqual(failures.map(([provider]) => provider), ['volcengine']);
    assert.deepEqual(successes, ['azure']);
    await run({ fault, backend: 'azure' }, false);
  }
  const fault = { status: 403 };
  for (const stage of ['start', 'push', 'finish']) {
    await run({ fault, stage }, true);
    await run({ fault, stage, backend: 'azure' }, false);
  }
  await run({ fault, restFailure: { status: 502 } }, true, true);
  assert.deepEqual(failures.map(([provider]) => provider), ['volcengine', 'azure']);
  await run({ fault, mode: 'volcengine' }, false);
  await run({ fault, disabled: true }, false);
  await run({ fault, tripped: true }, false);
  await run({ fault: { metrics: { fallbackUsed: true } } }, false);
  await run({ fault: { reason: 'aborted' } }, false);
  await run({ fault: { name: 'AbortError' }, stage: 'finish' }, false);
  await run({ fault: { code: 'ABORT_ERR' } }, false);
  assert.deepEqual(failures, []);
  await run({ fault: { reason: 'empty_transcript' } }, false, false);
  await run({ fault: { reason: 'no_final_phrase', text: 'discard' } }, false, false);
  const voicedEmpty = { ok: true, text: '', metrics: { rawAudioDurationMs: 1500, rawRmsDb: -28 } };
  await run({ fault: voicedEmpty }, true);
  assert.deepEqual(successes, []);
  await run({ fault: voicedEmpty, tripped: true }, false, false);
  await run({ fault: { status: 502 }, backend: 'azure' }, true);
  assert.deepEqual(failures, []);
  assert.deepEqual(successes, ['azure']);
  await run({ fault: { status: 502 }, mode: 'azure', backend: 'azure' }, true);
  assert.deepEqual(failures, []);
  assert.deepEqual(successes, ['azure']);
  await run({ fault: { status: 502 }, backend: 'azure', restFailure: { code: 'ABORT_ERR' } }, true, true);
  assert.deepEqual(failures, []);
  assert.deepEqual(successes, []);
});

test('disconnect and abort stop only the exact turn, including a late dispatch and active TTS', async (t) => {
  const first = Promise.withResolvers(), dispatch = Promise.withResolvers(), release = Promise.withResolvers();
  const stops = [];
  let count = 0, ttsSignal, waitSignal, asrAborts = 0;
  const { gateway, connect } = await setup(t, {
    streamingAsrManager: {
      isAvailable: () => true,
      startSession: () => ({
        pushChunk() {}, abort() { asrAborts++; }, finish: async () => ({ ok: true, text: 'input' }),
      }),
    },
    hubClient: {
      async sendTurn() {
        if (++count === 1) { dispatch.resolve(); return first.promise; }
        return { turnId: `turn-${count}` };
      },
      async stopTurn(id, opts) { stops.push({ id, ...opts }); },
      async subscribeTurnDeltas(id, turnId, { onDelta }) { onDelta({ delta: 'Output!' }); },
      async waitForTurnReply(id, turnId, { signal }) {
        waitSignal = signal;
        await release.promise;
        return { status: 'completed', content: 'Output!' };
      },
    },
    speechProvider: {
      async synthesizeStream(text, { signal }) {
        ttsSignal = signal;
        return { sampleRate: 16000, chunks: (async function* () { yield audio; await release.promise; yield audio; })() };
      },
    },
  });
  const client = await connect();
  await listen(client);
  client.send(audio);
  client.send(abort);
  assert.deepEqual(await client.next(), { type: 'state', state: 'idle' });
  assert.equal(asrAborts, 1);
  for (let i = 1; i <= 3; i++) {
    await listen(client);
    client.send(audio);
    client.send(stop);
    assert.equal((await client.next()).type, 'stt_final');
    if (i === 1) await dispatch.promise;
    else {
      assert.equal((await client.next()).type, 'reply_delta');
      assert.equal((await client.next()).type, 'tts_start');
      assert.deepEqual(await client.next(), audio);
    }
    if (i === 3) client.socket.destroy();
    else {
      client.send(abort);
      assert.deepEqual(await client.next(), { type: 'state', state: 'idle' });
    }
    if (i === 1) first.resolve({ turnId: 'turn-1' });
    await t.waitFor(() => assert.equal(stops.length, i), { interval: 5 });
    assert.deepEqual(stops.at(-1), { id: 'bound-session', turnId: `turn-${i}`, reason: 'voice_barge_in' });
    if (i !== 1) assert.ok(ttsSignal.aborted && waitSignal.aborted);
    assert.equal(gateway.getActivityState().busy, false);
  }
  release.resolve();
  await flushMicrotasks();
  assert.equal(stops.length, 3);
});

test('bad audio, duplicate starts, empty and failed recognition are recoverable without leaking errors', async (t) => {
  let calls = 0;
  const { connect } = await setup(t, {
    streamingAsr: false,
    speechProvider: { async transcribe() { calls++; throw new Error('private-provider-detail'); } },
  });
  const client = await connect();
  client.send(audio);
  assert.equal((await client.next()).type, 'error');
  await listen(client);
  client.send(start);
  assert.equal((await client.next()).type, 'error');
  client.send(Buffer.alloc(3));
  assert.equal((await client.next()).type, 'error');
  await listen(client);
  client.send(stop);
  assert.deepEqual(await client.next(), { type: 'stt_final', text: '' });
  assert.deepEqual(await client.next(), { type: 'turn_done', ok: true, empty: true });
  assert.equal(calls, 0);
  await listen(client);
  client.send(audio);
  client.send(stop);
  const error = await client.next();
  assert.ok(error.type === 'error' && error.code && error.message);
  assert.doesNotMatch(JSON.stringify(error), /private-provider-detail/);
  await listen(client);
});

test('abort during recognition clears only that recording and ignores late results after restart', async (t) => {
  const result = Promise.withResolvers(), finishing = Promise.withResolvers();
  const sessions = [];
  let dispatched = 0;
  const { connect, gateway } = await setup(t, {
    hubClient: { sendTurn() { dispatched++; } },
    streamingAsrManager: {
      isAvailable: () => true,
      startSession(device, { onPartial }) {
        const session = {
          onPartial, pushChunk(chunk) { this.chunk = chunk; },
          abort() { this.aborted = true; },
          finish({ signal }) { finishing.resolve(signal); return result.promise; },
        };
        sessions.push(session);
        return session;
      },
    },
  });
  const first = await connect(), second = await connect();
  await listen(first);
  await listen(second);
  first.send(audio);
  first.send(stop);
  const signal = await finishing.promise;
  first.send(abort);
  assert.deepEqual(await first.next(), { type: 'state', state: 'idle' });
  assert.ok(signal.aborted && sessions[0].aborted);
  assert.deepEqual(sessions[0].chunk, Buffer.alloc(audio.length));
  assert.ok(!sessions[1].aborted && gateway.getActivityState().busy);
  await listen(first);
  sessions[0].onPartial('obsolete');
  result.resolve({ ok: true, text: 'obsolete' });
  await flushMicrotasks();
  sessions[1].onPartial('second');
  sessions[2].onPartial('current');
  assert.deepEqual(await first.next(), { type: 'stt_partial', text: 'current' });
  assert.deepEqual(await second.next(), { type: 'stt_partial', text: 'second' });
  assert.equal(dispatched, 0);
});

test('failed Hub or speech turns produce one safe error and allow a new recording', async (t) => {
  let count = 0, outputFormat;
  const { connect } = await setup(t, {
    streamingAsr: false,
    speechProvider: {
      ...createAzureSpeechProvider({ key: randomUUID(), region: 'eastus', async fetchImpl(url, init) {
        outputFormat = init.headers['X-Microsoft-OutputFormat'];
        throw new Error('private-provider-detail');
      } }),
      transcribe: async () => ({ text: 'input' }),
    },
    hubClient: {
      sendTurn: async () => ({ turnId: `turn-${++count}` }),
      waitForTurnReply: async () => count === 1 ? { status: 'timeout' } : { status: 'completed', content: 'Result.' },
    },
  });
  const client = await connect();
  for (const code of ['reply_failed', 'tts_failed']) {
    await listen(client);
    client.send(audio);
    client.send(stop);
    assert.equal((await client.next()).type, 'stt_final');
    if (code === 'tts_failed') assert.equal((await client.next()).type, 'reply_delta');
    const error = await client.next();
    assert.equal(error.type, 'error');
    assert.equal(error.code, code);
    assert.doesNotMatch(JSON.stringify(error), /private-provider-detail/);
  }
  assert.equal(outputFormat, 'audio-24khz-48kbitrate-mono-mp3');
  await listen(client);
});

test('rolling drain admits no new turn, finishes the active one and closes all mobile sockets', async (t) => {
  const reply = Promise.withResolvers();
  const { gateway, connect } = await setup(t, {
    streamingAsr: false,
    speechProvider: { transcribe: async () => ({ text: 'input' }), synthesize: async () => ({ audio, contentType: 'audio/mpeg' }) },
    hubClient: { sendTurn: async () => ({ turnId: 'drain' }), waitForTurnReply: () => reply.promise },
  });
  const client = await connect(), idle = await connect();
  await listen(client);
  const shutdown = gateway.stop({ reason: 'rolling_drain', drainTimeoutMs: 4000 });
  idle.send(start);
  assert.equal((await idle.next()).type, 'error');
  client.send(audio);
  client.send(stop);
  assert.equal((await client.next()).type, 'stt_final');
  assert.equal(gateway.getActivityState().busy, true);
  reply.resolve({ status: 'completed', content: 'Result.' });
  for (const type of ['reply_delta', 'tts_start', 'binary', 'tts_end', 'turn_done']) {
    const frame = await client.next();
    assert.equal(Buffer.isBuffer(frame) ? 'binary' : frame.type, type);
  }
  assert.deepEqual(await client.next(), { close: 1001 });
  assert.deepEqual(await idle.next(), { close: 1001 });
  await shutdown;
  assert.equal(gateway.getActivityState().busy, false);
});

test('controller bounds concurrent clients, PCM bytes and elapsed listening time independently', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const messages = [], pushed = [];
  let aborted = 0;
  const controller = createMobileVoiceController({
    streamingAsr: {
      isAvailable: () => true,
      startSession: () => ({ pushChunk: (data) => pushed.push(data.length), abort() { aborted++; } }),
    },
  });
  function open() {
    const conn = Object.assign(new EventEmitter(), {
      id: randomUUID(), sendJson: (msg) => messages.push(msg),
      close(code) { this.closed = code; this.emit('close'); },
      send(msg) { this.emit('text', JSON.stringify(msg)); },
    });
    controller.handleWsConnection(conn);
    return conn;
  }
  const clients = Array.from({ length: 8 }, open);
  assert.ok(open().closed);
  const [client] = clients;
  client.send(start);
  assert.equal(messages.at(-1).type, 'error');
  client.send({ ...hello, audio_params: { ...pcm, sample_rate: 48000 } });
  assert.equal(messages.at(-1).type, 'error');
  client.send(hello);
  client.send(start);
  client.emit('binary', Buffer.alloc(60 * 32000));
  assert.ok(controller.hasActiveTurn());
  client.emit('binary', audio);
  assert.deepEqual(pushed, [60 * 32000]);
  assert.equal(messages.at(-1).type, 'error');
  assert.equal(controller.hasActiveTurn(), false);
  client.send(start);
  t.mock.timers.tick(60000);
  assert.equal(controller.hasActiveTurn(), false);
  assert.equal(aborted, 2);
  client.close(1000);
  const replacement = open();
  assert.equal(replacement.closed, undefined);
  replacement.send(hello);
  replacement.send(start);
  controller.closeAll();
  assert.equal(aborted, 3);
  assert.equal(controller.hasActiveTurn(), false);
  assert.ok(clients.every((conn) => conn.closed) && replacement.closed);
});
