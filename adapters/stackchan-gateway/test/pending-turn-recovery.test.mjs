import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { request } from 'node:http';
import { PassThrough } from 'node:stream';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import { createGatewayAsrTurnHandler } from '../src/gatewayAsrTurn.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createListenModeController, createTurnTraceStore } from '../src/turnTrace.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { createPendingTurnRecovery } from '../src/pendingTurnRecovery.mjs';
import { openVolcengineTts3BidirectionalSession } from '../src/volcengineTts3Ws.mjs';
import { createStreamingSpeaker } from '../src/streamingSpeaker.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';

const original = 'SAMPLE_REQUEST';
const seed = { deviceId: 'unit', sessionId: 'session', turnId: 'turn', transcript: original,
  speakerName: 'profile-1', speakerMatched: true, abortReason: 'device_disconnected', gatesPassed: true };
const protocolClose = { closeCode: 1002, closeInitiator: 'local_close', closeReason: 'Client frames must be masked' };
const poweronClose = { closeCode: 1006, closeInitiator: 'remote_eof', closeReason: '' };
const pingClose = { closeCode: 1001, closeInitiator: 'local_ping_timeout', closeReason: 'Ping timeout' };

function assertAttribution(event, { closeCode, closeInitiator }) {
  assert.equal(event?.disconnectCode, closeCode);
  assert.equal(event.disconnectInitiator, closeInitiator);
  assert.ok(!Object.hasOwn(event, 'closeReason'));
  assert.ok(!Object.hasOwn(event, 'disconnect'));
}

test('configuration defaults, clamps and opt-out', () => {
  const config = (env) => loadConfigFromEnv(env).pendingTurnRecovery;
  assert.deepEqual(config({}), { enabled: true, ttlMs: 120_000, reconnectAutoResumeDelayMs: 3_000, stateFile: '' });
  assert.equal(config({ STACKCHAN_PENDING_TURN_TTL_MS: '1' }).ttlMs, 30_000);
  assert.equal(config({ STACKCHAN_PENDING_TURN_TTL_MS: '900000' }).ttlMs, 300_000);
  const opts = config({ STACKCHAN_PENDING_TURN_RECOVERY: 'off', STACKCHAN_PENDING_TURN_RECONNECT_DELAY_MS: '0' });
  assert.equal(opts.reconnectAutoResumeDelayMs, 0);
  assert.equal(createPendingTurnRecovery(opts).savePending(seed), null);
});

test('only eligible unfinished turns occupy the single slot; persistence omits delivered text and audio', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pending-turn-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'state.json');
  const store = createPendingTurnRecovery({ stateFile });
  for (const invalid of [{ gatesPassed: false }, { transcript: ' ' }, { abortReason: 'device_abort' },
    { completed: true }, { recoveryAttempts: 1 }, { replyText: 'DONE.', spokenChunks: ['DONE.'] }]) {
    assert.equal(store.savePending({ ...seed, ...invalid }), null);
  }
  store.savePending({ ...seed, transcript: 'REPLACED' });
  store.savePending({ ...seed, deviceId: 'other', transcript: 'password=PRIVATE_SAMPLE' });
  store.savePending({ ...seed, disconnect: { ...pingClose, closeReason: 'PRIVATE_CLOSE_REASON' },
    audio: 'AUDIO_BYTES', token: 'NOT_METADATA', replyText: 'A. **B.** C.', spokenChunks: ['A.', 'B.'] });
  store.close();
  const disk = readFileSync(stateFile, 'utf8');
  assert.doesNotMatch(disk, /AUDIO_BYTES|NOT_METADATA|REPLACED|PRIVATE_SAMPLE|PRIVATE_CLOSE_REASON|replyText|spokenChunks/);
  assertAttribution(JSON.parse(disk)[0], pingClose);
  if (process.platform !== 'win32') assert.equal(statSync(stateFile).mode & 0o777, 0o600);
  const restored = createPendingTurnRecovery({ stateFile });
  t.after(restored.close);
  const result = restored.resolveIncomingAgainstPending({ ...seed, transcript: '继续说' });
  assert.equal(result.action, 'replay_pending');
  assert.equal(result.pending.remainingReplyText, 'C.');
  assert.equal(result.pending.recoveryAttempts, 1);
  assertAttribution(result.trace, pingClose);
  assert.equal(restored.resolveIncomingAgainstPending(seed).action, 'none');
  assert.doesNotMatch(readFileSync(stateFile, 'utf8'), /SAMPLE_REQUEST/);
});

test('unknown close metadata and non-disconnect aborts cannot inject attribution into recovery or traces', (t) => {
  const store = createPendingTurnRecovery();
  t.after(store.close);
  const invalid = { closeCode: 99999, closeInitiator: 'UNTRUSTED_FIELD', closeReason: 'PRIVATE_CLOSE_REASON' };
  for (const input of [{ disconnect: invalid }, { abortReason: 'thinking_barge_in', disconnect: protocolClose }]) {
    const event = store.savePending({ ...seed, ...input });
    assert.equal(event.action, 'created');
    assert.equal(event.disconnectCode, undefined);
    assert.equal(event.disconnectInitiator, undefined);
  }
  const trace = createTurnTraceStore();
  trace.record({ pendingRecovery: { action: 'created', disconnectCode: invalid.closeCode,
    disconnectInitiator: invalid.closeInitiator, closeReason: invalid.closeReason } });
  assert.doesNotMatch(JSON.stringify(trace.getRecent()[0].pendingRecovery), /disconnect|UNTRUSTED_FIELD|PRIVATE_CLOSE_REASON/);
});

test('follow-ups require related text and consistent speakers; commands and new requests supersede', (t) => {
  const store = createPendingTurnRecovery();
  t.after(store.close);
  const resolve = (fields) => {
    store.savePending(seed);
    return store.resolveIncomingAgainstPending({ ...seed, ...fields });
  };
  assert.equal(resolve({ transcript: 'and SAMPLE_DETAIL' }).action, 'merge');
  assert.notEqual(resolve({ transcript: 'and SAMPLE_DETAIL', speakerName: 'profile-2' }).action, 'merge');
  assert.notEqual(resolve({ transcript: 'and SAMPLE_DETAIL', speakerMatched: false }).action, 'merge');
  assert.notEqual(resolve({ transcript: 'and SAMPLE_DETAIL', multiSpeaker: true }).action, 'merge');
  assert.equal(resolve({ transcript: 'UNRELATED_REQUEST' }).trace.reason, 'pending_superseded_new_topic');
  for (const command of ['quiet_lock', 'passive', 'stop_speaking', 'new_phase']) {
    assert.equal(resolve({ command }).trace.reason, 'pending_superseded_command');
  }
});

function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: options.now ?? 100_000 });
  const prompts = [], speech = [], messages = [], turnTrace = createTurnTraceStore();
  const listenMode = createListenModeController();
  const state = { sessionId: seed.sessionId, reply: null, gate: 'PASS', blocked: false };
  const sessionRouter = { getActiveSession: () => ({ sessionId: state.sessionId }), bindSession(id) { state.sessionId = id; } };
  const device = { id: seed.deviceId, mode: 'auto', audioFormat: 'pcm', audioChannels: 1, audioSampleRate: 16000,
    audioChunks: [], conn: { readyState: 'open', sendJson: (msg) => messages.push(msg) } };
  const recovery = createPendingTurnRecovery({ ...options, turnTrace, listenMode,
    getSessionId: () => state.sessionId, isBusy: () => state.blocked,
    onResume: (dev, attempt) => handle(dev, {}, attempt),
  });
  const handle = createGatewayAsrTurnHandler({
    sessionRouter, turnTrace, listenMode, pendingTurnRecovery: recovery, voicePromptHint: options.voicePromptHint ?? false,
    speechProvider: options.speechProvider, audioCodec: options.audioCodec,
    downlinkPacing: false, logger: {}, telemetry: { turns: 0 }, lastDiagnostics: {},
    hardwareCtrl: { setFeedbackState() {}, stopPulse() {}, getVolume: () => 50 },
    stage: { updateSubtitle() {} }, werewolf: { isActive: () => false },
    ambientGate: { evaluate: () => ({ action: state.gate, reason: 'synthetic_gate' }) },
    speakerProfiles: { identify: async () => state.match, getInfo: () => ({ profileCount: 1 }) },
    audioFrontend: { processUtterancePcm16: (pcm) => ({ pcm }) },
    getDevicePipelineMode: () => 'agent', getAsrProvider: () => 'azure',
    visionBuffer: { sampleFrames: () => [] }, clearStaleWerewolfUi() {}, releaseDialogFocus() {}, schedulePostTurn() {},
    stopVoiceTurn() {}, stopDeviceVad() {}, abortDeviceAsr() {}, resumeContinuationListening() {},
    resumeAutoListening(dev) { dev.listening = true; },
    startContinuationWatch(dev, opts) { return (dev.watch = { ...opts, active: true }); },
    stopContinuationWatch(dev) { dev.watch = null; },
    resolveTargetSession: () => state.resolve?.promise ?? Promise.resolve({ ok: true, sessionId: state.sessionId }),
    speakToDevice: async (_dev, text, opts) => {
      if (state.deliver) return state.deliver(text, opts);
      speech.push(text); await state.pauseSpeech?.promise;
    },
    hubClient: {
      sendTurn(_sid, { prompt, voiceprintAttestation }) {
        state.attestation = voiceprintAttestation;
        prompts.push(prompt);
        if (state.archived) throw Object.assign(new Error(), { code: 'DIRECT_PHASE_ARCHIVED', data: { nextSessionId: 'other' } });
        return { turnId: `turn-${prompts.length}` };
      },
      subscribeTurnDeltas(_sid, _tid, { onDelta, onTool }) { state.delta = onDelta; state.tool = onTool; },
      waitForTurnReply(_sid, _tid, { signal }) {
        if (state.timeout) return { status: 'timeout' };
        if (state.retryDelta) state.delta({ delta: state.retryDelta });
        if (state.reply) return { status: 'completed', content: state.reply };
        return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ status: 'aborted' }), { once: true }));
      },
    },
  });
  t.after(() => { device.activeTurnAbort?.abort(); recovery.close(); listenMode.clearDevice(device.id); });
  const say = (text, vadReason = 'silence') => handle(device, { text, vadReason });
  const asr = (text, match) => {
    state.match = match;
    device.listening = true;
    device.audioChunks = [Buffer.alloc(6400)];
    device.asrSession = { finish: async () => ({ ok: true, text }), abort() {} };
    return say('');
  };
  const disconnect = (context = poweronClose) => {
    device.conn.readyState = 'closed';
    device.activeTurnAbort.abort(Object.assign(new Error(), {
      code: 'device_disconnected', disconnect: context, disconnectCode: context.closeCode,
    }));
    recovery.onDisconnect(device);
    device.activeTurnAbort = null;
  };
  const reconnect = () => { device.conn.readyState = 'open'; recovery.onHello(device); };
  const interrupt = async () => {
    const turn = say(original);
    await settle();
    t.mock.timers.tick(7000);
    device.watch.onContinued([], false);
    await turn;
  };
  return { prompts, speech, messages, device, state, turnTrace, recovery, listenMode, say, asr, disconnect, reconnect, interrupt,
    tick: async (ms = 3000) => { t.mock.timers.tick(ms); await settle(); },
    events: () => turnTrace.getRecent().reverse().map((r) => r.pendingRecovery).filter(Boolean),
  };
}

for (const context of [protocolClose, poweronClose]) {
  test(`${context.closeCode} after ASR completion resumes once on a quiet same-session hello`, async (t) => {
    const f = fixture(t);
    f.state.resolve = Promise.withResolvers();
    const turn = f.asr(original, { matched: true, speakerName: 'profile-1' });
    await settle();
    f.disconnect(context);
    assert.equal(f.events()[0].action, 'created');
    assert.equal(f.turnTrace.getRecent()[0].sessionId, seed.sessionId);
    f.reconnect(); // Must capture synchronously, not when the old promise settles.
    f.state.resolve.resolve({ ok: true, sessionId: seed.sessionId });
    await turn;
    f.state.reply = 'RESULT';
    await f.tick(2999);
    assert.deepEqual(f.speech, []);
    await f.tick(1);
    assert.deepEqual(f.prompts, [original]);
    assert.deepEqual(f.speech, ['RESULT']);
    assert.deepEqual(f.events().map((e) => e.action), ['created', 'resumed_reconnect']);
    assert.equal(f.events()[1].ageMs, 3000);
    f.events().forEach((event) => assertAttribution(event, context));
  });

  test(`${context.closeCode} streaming abort excludes delivered sentences without a second Hub request`, async (t) => {
    const f = fixture(t);
    const turn = f.say(original);
    await settle();
    f.state.delta({ delta: 'FIRST SENTENCE. NEXT.' });
    await settle();
    assert.deepEqual(f.messages.filter((m) => m.state === 'sentence_end').map((m) => m.text), ['FIRST SENTENCE.']);
    f.disconnect(context);
    await turn;
    f.reconnect();
    await f.tick();
    assert.deepEqual(f.speech, ['NEXT.']);
    assert.deepEqual(f.prompts, [original]);
    assert.deepEqual(f.events().map((e) => e.action), ['created', 'resumed_reconnect']);
    assert.equal(f.events()[0].hadPartialReply, true);
    f.events().forEach((event) => assertAttribution(event, context));
  });
}

for (const [kind, cue] of [
  ['repeat', '你刚才说什么'], ['continue', '继续说'], ['media', '接着说'], ['unanswered', '刚才怎么没回'],
  ['reference', '刚才那个'], ['unfinished', '还没说完'],
]) {
  test(`addressed ${kind} cue wins over alias and new-topic handling`, async (t) => {
    const f = fixture(t);
    f.device.lastAssistantReply = 'OLD.';
    f.recovery.savePending({ ...seed, replyText: 'FIRST. SECOND.', spokenChunks: ['FIRST.'] });
    f.state.reply = 'UNEXPECTED';
    f.reconnect();
    await f.asr(`小智，${cue}？`, { matched: true, speakerName: seed.speakerName });
    await f.tick();
    assert.deepEqual(f.speech, ['SECOND.']);
    assert.deepEqual(f.prompts, []);
    assert.equal(f.events()[0].action, 'resumed_recall');
  });
}

test('wake aliases normalize only in address position; commands and unrelated text remain authoritative', (t) => {
  const store = createPendingTurnRecovery();
  t.after(store.close);
  const decide = (transcript, command) => {
    store.savePending(seed);
    return store.resolveIncomingAgainstPending({ ...seed, transcript, command }).action;
  };
  for (const prefix of ['嗨小智，', '小志', '小智小智：请你', '语音助手，', 'Hey StackChan, ', 'Stack Chan: ']) {
    assert.equal(decide(`${prefix}继续说`), 'replay_pending');
  }
  assert.equal(decide('SAMPLE 小智，继续说'), 'discard');
  assert.equal(decide('小智，继续说 SAMPLE'), 'discard');
  assert.equal(decide('小智，继续说', 'quiet_lock'), 'discard');
});

test('marked streaming text is stripped before diffing and only a complete unspoken sentence resumes', async (t) => {
  const f = fixture(t);
  const turn = f.say(original);
  await settle();
  f.state.delta({ delta: '[STUM' });
  f.state.delta({ delta: 'PED] **FIRST.** NEXT. UNFIN' });
  await settle();
  f.disconnect();
  await turn;
  f.reconnect();
  await f.tick();
  assert.deepEqual(f.prompts, [original]);
  assert.deepEqual(f.speech, ['NEXT.']);
});

for (const kind of ['fragment', 'no-tail', 'epoch', 'archive', 'tool']) {
  test(`unfinished stream (${kind}) retries once without speaking a stale prefix or clipped fragment`, async (t) => {
    const f = fixture(t);
    const turn = f.say(original);
    await settle();
    f.state.delta({ delta: kind === 'fragment' ? 'FIRST. UNFIN' : kind === 'no-tail' ? 'FIRST. ' : 'FIRST. STALE. ' });
    await settle();
    if (kind === 'epoch') f.state.delta({ textEpoch: 1, delta: 'DRAFT.' });
    if (kind === 'archive') f.state.delta({ archivedText: 'FIRST.' });
    if (kind === 'tool') f.state.tool({ phase: 'start', name: 'synthetic' });
    f.disconnect();
    await turn;
    f.state.retryDelta = 'FIRST. ';
    f.state.reply = 'FIRST. FINAL.';
    f.reconnect();
    await f.tick();
    f.reconnect();
    await f.tick();
    assert.deepEqual(f.prompts, [original, original]);
    assert.deepEqual(f.messages.filter((m) => m.state === 'sentence_start').map((m) => m.text), ['FIRST.']);
    assert.deepEqual(f.speech, ['FINAL.']);
  });
}

test('unfinished retry survives restart without persisting drafts or spoken sentences', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pending-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'state.json');
  const store = createPendingTurnRecovery({ stateFile });
  store.savePending({ ...seed, replyReady: false, replyText: '[STUMPED] FIRST. UNFIN', spokenChunks: ['FIRST.'] });
  store.close();
  assert.doesNotMatch(readFileSync(stateFile, 'utf8'), /STUMPED|FIRST|UNFIN/);
  const f = fixture(t, { stateFile, now: Date.now() });
  f.state.reply = 'First! FINAL.';
  f.reconnect();
  await f.tick();
  assert.deepEqual(f.prompts, [original]);
  assert.deepEqual(f.speech, ['FINAL.']);
});

test('a direct-stream lead-in packet alone cannot count as delivered speech', async () => {
  const frames = new PassThrough({ objectMode: true });
  const agentTrace = { spoken: '', spokenChunks: [] };
  const speaker = createStreamingSpeaker({
    agentTrace, downlinkPacing: false, leadInSilenceMs: 100,
    device: { audioFormat: 'opus', audioFrameDurationMs: 60, conn: { readyState: 'open', sendJson() {}, sendBinary() {} } },
    speechProvider: { configured: true, synthesize: assert.fail, synthesizeStream: async () => ({
      format: 'pcm', sampleRate: 16000, channels: 1, chunks: [Buffer.alloc(3840, 1)],
    }) },
    audioCodec: { createPcmStreamEncoder: () => ({
      writePcm() {}, endInput() {}, abort() { frames.end(); }, [Symbol.asyncIterator]: () => frames[Symbol.asyncIterator](),
    }) }, logger: {},
  });
  try {
    speaker.pushDelta({ delta: 'FIRST. ' });
    frames.write(Buffer.from([1]));
    await settle();
    assert.deepEqual(agentTrace.spokenChunks, []);
    frames.write(Buffer.from([2]));
    await settle();
    assert.deepEqual(agentTrace.spokenChunks, ['FIRST.']);
  } finally {
    frames.end();
    await speaker.abort();
  }
});

for (const timing of ['prequeued', 'late', 'second-started']) {
  test(`bidi disconnect (${timing}) uses sent audio, not text queued or PCM buffered upstream`, async (t) => {
    let ws;
    class SyntheticSocket extends EventTarget {
      constructor() { super(); ws = this; }
      sent = [];
      readyState = 1;
      send(data) { this.sent.push(JSON.parse(data).event); }
      close() { this.readyState = 3; }
      receive(message) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
    }
    const frames = new PassThrough({ objectMode: true });
    const f = fixture(t, {
      speechProvider: {
        configured: true, synthesize: assert.fail,
        openBidirectionalTtsStream: ({ signal }) => openVolcengineTts3BidirectionalSession({
          signal, apiKey: 'sample', voice: 'unit', wsImpl: SyntheticSocket,
        }),
      },
      audioCodec: { createPcmStreamEncoder: () => ({
        writePcm() {}, endInput() { frames.end(); }, abort() { frames.end(); },
        [Symbol.asyncIterator]: () => frames[Symbol.asyncIterator](),
      }) },
    });
    let packets = 0;
    f.device.audioFormat = 'opus';
    f.device.conn.sendBinary = () => { packets++; };
    const turn = f.say(original);
    await settle();
    ws.dispatchEvent(new Event('open'));
    ws.receive({ event: 'ready' });
    const send = (word) => f.state.delta({ delta: `${word}. ` });
    send('FIRST');
    if (timing !== 'late') send('SECOND');
    await settle();
    const audio = () => ws.receive({ event: 'audio', audio: Buffer.alloc(3840, 1).toString('base64') });
    const flushed = () => ws.receive({ event: 'final', reason: 'TTS_STREAM_FINAL_REASON_FLUSHED' });
    audio();
    frames.write(Buffer.from([1]));
    await settle();
    if (timing === 'late') send('SECOND');
    send('THIRD');
    flushed();
    audio();
    flushed();
    audio();
    await settle();
    assert.equal(packets, 1);
    frames.write(Buffer.from([2])); // 120 ms, exactly the first sentence boundary.
    if (timing === 'second-started') frames.write(Buffer.from([3]));
    await settle();
    f.disconnect();
    await turn;
    f.reconnect();
    await f.tick();
    assert.deepEqual(f.prompts, [original]);
    assert.deepEqual(f.speech, [timing === 'second-started' ? 'THIRD.' : 'SECOND. THIRD.']);
    assert.equal(ws.sent.filter((event) => event === 'flush').length, 3);
  });
}

test('a repeat-last alias recalls only the pending remainder, not the older completed reply', async (t) => {
  const f = fixture(t);
  f.device.lastAssistantReply = 'OLDER.';
  f.recovery.savePending({ ...seed, replyText: 'FIRST. SECOND.', spokenChunks: ['FIRST.'] });
  f.reconnect();
  await f.asr('你刚才说什么', { matched: true, speakerName: seed.speakerName });
  await f.tick();
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.speech, ['SECOND.']);
  assert.equal(f.events()[0].action, 'resumed_recall');
});

test('replayed text cannot borrow a current voiceprint or claim a fresh speaker identification', async (t) => {
  const f = fixture(t, { voicePromptHint: true });
  f.recovery.savePending(seed);
  f.state.reply = 'RESULT';
  await f.asr('继续说', { matched: true, speakerName: seed.speakerName, evidence: { profileId: 'profile-1' }, segments: [] });
  assert.match(f.prompts[0], /SAMPLE_REQUEST/);
  assert.doesNotMatch(f.prompts[0], /profile-1/);
  assert.equal(f.state.attestation, null);
});

test('disconnect while announcing a timeout cannot re-dispatch an already settled request', async (t) => {
  const f = fixture(t);
  f.state.timeout = true;
  f.state.pauseSpeech = Promise.withResolvers();
  const turn = f.say(original);
  await settle();
  assert.equal(f.speech.length, 1);
  f.disconnect();
  f.state.pauseSpeech.resolve();
  await turn;
  f.reconnect();
  await f.tick();
  assert.deepEqual(f.prompts, [original]);
  assert.deepEqual(f.events(), []);
});

const hello = { type: 'hello', version: 1, audio_params: { format: 'pcm' } };
const listen = (text) => ({ type: 'listen', state: 'stop', text });

async function connectRaw(t, { address, port }) {
  const req = request({ host: address, port, path: '/ws?deviceId=unit', headers: {
    Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': Buffer.alloc(16).toString('base64'),
  } });
  t.after(() => req.destroy());
  const upgraded = once(req, 'upgrade');
  req.end();
  const [, socket, head] = await upgraded;
  t.after(() => socket.destroy());
  const delivered = Promise.withResolvers();
  let buffer = head;
  // Fixtures emit short, unmasked server frames. Observe actual playback, not synthesis prefetch.
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const len = buffer[1] & 127;
      if (len === 126 && buffer.length < 4) return;
      assert.ok(len < 127);
      const offset = len === 126 ? 4 : 2;
      const end = offset + (len === 126 ? buffer.readUInt16BE(2) : len);
      if (buffer.length < end) return;
      if ((buffer[0] & 15) === 1) {
        const msg = JSON.parse(buffer.toString('utf8', offset, end));
        if (msg.state === 'sentence_end') delivered.resolve(msg.text);
      }
      buffer = buffer.subarray(end);
    }
  });
  const send = (msg) => socket.write(encodeWsFrame(1, Buffer.from(JSON.stringify(msg)), { masked: true }));
  const disconnect = async ({ closeCode }) => {
    const closed = once(socket, 'close');
    if (closeCode === 1002) socket.write(encodeWsFrame(1, Buffer.from('SYNTHETIC_FRAME')));
    else if (closeCode === 1006) socket.end(); // Power-on reset: TCP EOF without a WS Close frame.
    else {
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(closeCode);
      socket.write(encodeWsFrame(8, payload, { masked: true }));
    }
    await closed;
  };
  send(hello);
  return { disconnect, send, delivered: delivered.promise };
}

async function connectDevice(t, { address, port }) {
  const ws = new WebSocket(`ws://${address}:${port}/ws?deviceId=unit`);
  t.after(() => ws.close());
  const spoken = [], delivered = Promise.withResolvers();
  ws.addEventListener('message', ({ data }) => {
    if (typeof data !== 'string') return;
    const msg = JSON.parse(data);
    if (msg.state === 'sentence_start') spoken.push(msg.text);
    if (msg.state === 'sentence_end') delivered.resolve();
  });
  await once(ws, 'open');
  const send = (msg) => ws.send(JSON.stringify(msg));
  send(hello);
  return { send, spoken, delivered: delivered.promise };
}

for (const [context, action] of [[protocolClose, 'resumed_reconnect'], [protocolClose, 'resumed_recall'], [poweronClose, 'resumed_reconnect']]) {
  test(`${context.closeCode} WebSocket disconnect during agent wait: ${action}`, { timeout: 8000 }, async (t) => {
    const waiting = Promise.withResolvers(), prompts = [], warnings = [], turnTrace = createTurnTraceStore();
    const response = 'SYNTHETIC RESULT.';
    const gateway = createStackChanGateway({
      port: 0, defaultSessionId: seed.sessionId, captureCameraOnListen: false, lanPresenceProbe: false,
      voicePromptHint: false, turnTrace, thinkingCue: false, downlinkPacing: false, logger: { warn: (line) => warnings.push(line) },
      pendingTurnRecovery: { reconnectAutoResumeDelayMs: action === 'resumed_recall' ? 0 : 20 },
      speechProvider: { configured: true, synthesize: async () => ({ audio: Buffer.from('ID3-test') }) },
      hubClient: {
        sendTurn(_sid, { prompt }) { prompts.push(prompt); return { turnId: `turn-${prompts.length}` }; },
        async waitForTurnReply(_sid, turnId, { signal }) {
          if (turnId !== 'turn-1') return { status: 'completed', content: response };
          const aborted = once(signal, 'abort');
          waiting.resolve();
          await aborted;
          return { status: 'aborted' };
        },
        stopTurn: async () => ({}),
      },
    });
    const endpoint = await gateway.start();
    t.after(() => gateway.stop());
    const before = await connectRaw(t, endpoint);
    before.send(listen(original));
    await waiting.promise;
    await before.disconnect(context);
    const creation = turnTrace.getRecent()[0];
    assert.equal(creation.pendingRecovery?.action, 'created');
    assertAttribution(creation.pendingRecovery, context);
    assert.equal(creation.disconnectCode, context.closeCode);
    assert.ok(warnings.some((line) => line.includes(`code=${context.closeCode} reason=${context.closeReason || '-'} initiator=${context.closeInitiator}`)));
    const after = await connectDevice(t, endpoint);
    if (action === 'resumed_recall') after.send(listen('continue speaking'));
    await after.delivered;
    assert.deepEqual(after.spoken, [response]);
    assert.deepEqual(prompts, [original, original]);
    const resumed = turnTrace.getRecent().filter((record) => record.pendingRecovery?.action === action);
    assert.equal(resumed.length, 1);
    assertAttribution(resumed[0].pendingRecovery, context);
  });
}

async function checkMidTtsRecovery(t, context) {
  const first = 'Synthetic response segment alpha.';
  const last = 'Synthetic response segment beta.';
  const stalled = Promise.withResolvers(), secondStarted = Promise.withResolvers();
  const prompts = [], synthesis = [], turnTrace = createTurnTraceStore();
  const gateway = createStackChanGateway({
    port: 0, defaultSessionId: seed.sessionId, captureCameraOnListen: false, lanPresenceProbe: false,
    voicePromptHint: false, turnTrace, thinkingCue: false, downlinkPacing: false, logger: {},
    pendingTurnRecovery: { reconnectAutoResumeDelayMs: 20 },
    speechProvider: { configured: true, async synthesize(text) {
      synthesis.push(text);
      if (text === last && synthesis.length === 2) {
        secondStarted.resolve();
        return stalled.promise;
      }
      return { audio: Buffer.from('ID3-test') };
    } },
    hubClient: {
      sendTurn(_sid, { prompt }) { prompts.push(prompt); return { turnId: 'original' }; },
      waitForTurnReply: async () => ({ status: 'completed', content: `${first} ${last}` }),
      stopTurn: async () => ({}),
    },
  });
  const endpoint = await gateway.start();
  t.after(async () => { stalled.resolve({}); await gateway.stop(); });
  const before = await connectRaw(t, endpoint);
  before.send(listen(original));
  await secondStarted.promise;
  assert.equal(await before.delivered, first);
  await before.disconnect(context);
  assert.equal(turnTrace.getRecent()[0].pendingRecovery?.hadPartialReply, true);
  assertAttribution(turnTrace.getRecent()[0].pendingRecovery, context);
  const after = await connectDevice(t, endpoint);
  await after.delivered;
  assert.deepEqual(after.spoken, [last]);
  assert.deepEqual(prompts, [original]);
  assert.deepEqual(synthesis, [first, last, last]);
  const recovery = turnTrace.getRecent().find((record) => record.pendingRecovery?.action === 'resumed_reconnect');
  assertAttribution(recovery?.pendingRecovery, context);
}

for (const context of [protocolClose, poweronClose, { closeCode: 1000, closeInitiator: 'remote_close_frame' }]) {
  test(`${context.closeCode} ${context.closeInitiator} mid-TTS resumes only the unspoken chunk while old synthesis is stalled`,
    { timeout: 8000 }, (t) => checkMidTtsRecovery(t, context));
}

test('a failed inactivity probe preserves only gate-approved ASR, never a rejected speaker', async (t) => {
  const f = fixture(t);
  const probe = Promise.withResolvers();
  f.device.conn.probeAlive = () => probe.promise;
  const turn = f.say(original, 'inactivity');
  await settle();
  f.disconnect(pingClose);
  probe.resolve(false);
  await turn;
  assert.deepEqual(f.prompts, []);
  assert.equal(f.events()[0].action, 'created');
  assertAttribution(f.events()[0], pingClose);
  f.reconnect();
  f.state.reply = 'RESULT';
  await f.asr('SECONDARY', { shouldDrop: true });
  await f.tick();
  assert.deepEqual(f.prompts, []);
  await f.say('继续说');
  assert.deepEqual(f.prompts, [original]);
  assertAttribution(f.events().at(-1), pingClose);
});

for (const context of [protocolClose, poweronClose]) {
  for (const guard of ['passive', 'quiet_lock', 'vad', 'ambient_drop', 'voiceprint_dropped', 'expired', 'session']) {
    test(`${context.closeCode} reconnect respects ${guard}`, async (t) => {
      const f = fixture(t);
      const originalTurn = f.say(original);
      await settle();
      f.disconnect(context);
      await originalTurn;
      if (guard === 'expired') await f.tick(120_001);
      f.reconnect();
      if (guard === 'session') f.state.sessionId = 'other';
      if (guard === 'passive') f.listenMode.enterPassive(seed.deviceId);
      if (guard === 'quiet_lock') f.listenMode.enterQuietLock(seed.deviceId);
      if (guard === 'vad') Object.assign(f.device, { listening: true, vad: { hasSpeech: () => true } });
      if (guard === 'ambient_drop' || guard === 'voiceprint_dropped') {
        f.state.gate = 'DROP';
        await f.asr('SYNTHETIC BYSTANDER', { matched: false, shouldDrop: guard === 'voiceprint_dropped' });
        assert.equal(f.turnTrace.getRecent()[0].decision, guard);
      }
      await f.tick();
      assert.deepEqual(f.prompts, [original]);
      assert.deepEqual(f.speech, []);
      const expired = guard === 'expired' || guard === 'session';
      assert.deepEqual(f.events().map((e) => e.action), expired ? ['created', 'expired'] : ['created']);
      if (expired) assert.equal(f.events()[1].reason, guard === 'expired' ? 'pending_expired_ttl' : 'pending_session_changed');
      f.events().forEach((event) => assertAttribution(event, context));
    });
  }

  test(`${context.closeCode} during reconnect retry cannot create another pending turn`, async (t) => {
    const f = fixture(t);
    const originalTurn = f.say(original);
    await settle();
    f.disconnect(context);
    await originalTurn;
    f.reconnect();
    await f.tick();
    f.disconnect(context);
    await settle();
    f.reconnect();
    await f.tick();
    assert.deepEqual(f.prompts, [original, original]);
    assert.equal(f.events().filter((event) => event.action === 'created').length, 1);
  });
}

test('1006 power-on reconnect merges a matched speaker follow-up instead of auto-resuming', async (t) => {
  const f = fixture(t);
  const match = { matched: true, speakerName: seed.speakerName };
  const originalTurn = f.asr(original, match);
  await settle();
  f.disconnect(poweronClose);
  await originalTurn;
  f.reconnect();
  f.state.reply = 'RESULT';
  const followUp = 'and SAMPLE_DETAIL';
  await f.asr(followUp, match);
  await f.tick();
  assert.deepEqual(f.prompts, [original, `${original} ${followUp}`]);
  assert.deepEqual(f.speech, ['RESULT']);
  assert.deepEqual(f.events().map((e) => e.action), ['created', 'merged']);
  f.events().forEach((event) => assertAttribution(event, poweronClose));
});

test('no recovery crosses a phase rollover or reuses a stale timer', async (t) => {
  const f = fixture(t);
  f.recovery.savePending({ ...seed, abortReason: 'remote_eof' });
  f.reconnect();
  f.recovery.savePending({ ...seed, abortReason: 'local_ping_timeout', transcript: 'FRESH' });
  await f.tick();
  assert.deepEqual(f.prompts, []);
  f.state.archived = true;
  f.reconnect();
  await f.tick();
  assert.deepEqual(f.prompts, ['FRESH']);
  assert.deepEqual(f.speech, []);
  assert.equal(f.state.sessionId, seed.sessionId);
  assert.equal(f.events().at(-1).reason, 'pending_session_changed');
  f.reconnect();
  await f.tick();
  assert.deepEqual(f.prompts, ['FRESH']);
});

test('a quiet command takes precedence over a pending thinking turn', async (t) => {
  const f = fixture(t);
  await f.interrupt();
  await f.asr('旁听模式', { matched: true, speakerName: seed.speakerName, reason: 'matched' });
  await f.tick();
  assert.equal(f.listenMode.getState(seed.deviceId).mode, 'passive');
  assert.equal(f.events().at(-1).reason, 'pending_superseded_command');
  assert.deepEqual(f.prompts, [original]);
});

test('thinking recovery waits for quiet and never auto-resumes after a direct new request', async (t) => {
  const f = fixture(t);
  await f.interrupt();
  await f.say('');
  f.device.vad = { hasSpeech: () => true };
  await f.tick();
  assert.deepEqual(f.prompts, [original]);
  f.device.vad = null;
  f.state.reply = '[SILENT]';
  await f.say('NEW REQUEST');
  await f.tick();
  assert.deepEqual(f.prompts, [original, 'NEW REQUEST']);
  assert.equal(f.events().at(-1).reason, 'pending_superseded_new_topic');
});

test('a retry interrupted during delivery retains only its unheard tail', async (t) => {
  const f = fixture(t);
  await f.interrupt(); await f.say('');
  f.state.reply = 'PART_A. PART_B. PART_C.';
  f.state.deliver = (text, { agentTrace }) => {
    f.speech.push(text.split(' ')[0]);
    if (!text.includes(' ')) return;
    agentTrace.spokenChunks.push(f.speech.at(-1));
    f.device.activeTurnAbort.abort(Object.assign(new Error(), { code: 'listen_start' }));
  };
  for (let i = 0; i < 3; i++) { await f.tick(); if (i < 2) await f.say(''); }
  assert.deepEqual(f.speech, ['PART_A.', 'PART_B.', 'PART_C.']);
  assert.deepEqual(f.prompts, [original, original]);
});
for (const decision of ['empty_asr', 'noise_filtered', 'voiceprint_dropped', 'ambient_drop', 'silent']) {
  test(`irrelevant thinking interruption (${decision}) restores the original once`, async (t) => {
    const f = fixture(t);
    await f.interrupt();
    if (decision === 'ambient_drop') f.state.gate = 'DROP';
    if (decision === 'silent') f.state.reply = '[SILENT]';
    if (decision === 'voiceprint_dropped') await f.asr('BACKGROUND', { shouldDrop: true });
    else if (decision === 'noise_filtered') await f.asr('...');
    else await f.say(decision === 'empty_asr' ? '' : 'BACKGROUND');
    assert.equal(f.turnTrace.getRecent()[0].decision, decision);
    f.state.reply = null;
    await f.tick();
    assert.deepEqual(f.prompts, decision === 'silent' ? [original, 'BACKGROUND', original] : [original, original]);
    assert.deepEqual(f.speech, []);
    f.device.watch.onContinued([], false);
    await settle();
    await f.say('');
    await f.tick();
    assert.equal(f.prompts.filter((p) => p === original).length, 2);
    assert.deepEqual(f.events().map((e) => e.action), ['created', 'resumed_barge_in']);
  });
}

for (const guard of ['expired', 'session', 'passive', 'quiet_lock', 'vad', 'playback', 'busy', 'disconnected', 'disabled']) {
  test(`a scheduled resume cannot bypass ${guard}`, async (t) => {
    const f = fixture(t, { reconnectAutoResumeDelayMs: guard === 'disabled' ? 0 : 3000 });
    f.recovery.savePending(seed);
    if (guard === 'expired') await f.tick(120_001);
    f.reconnect();
    if (guard === 'session') f.state.sessionId = 'other';
    if (guard === 'passive') f.listenMode.enterPassive(seed.deviceId);
    if (guard === 'quiet_lock') f.listenMode.enterQuietLock(seed.deviceId);
    if (guard === 'vad') Object.assign(f.device, { listening: true, vad: { hasSpeech: () => true } });
    if (guard === 'playback') f.device.replyPlayback = true;
    if (guard === 'busy') f.state.blocked = true;
    if (guard === 'disconnected') f.device.conn.readyState = 'closed';
    await f.tick();
    assert.deepEqual(f.prompts, []);
    assert.deepEqual(f.speech, []);
    if (guard === 'expired' || guard === 'session') {
      assert.equal(f.events()[0].action, 'expired');
      assert.equal(f.events()[0].reason, guard === 'expired' ? 'pending_expired_ttl' : 'pending_session_changed');
    }
  });
}

for (const [kind, text, action, expected] of [
  ['recall', '继续说', 'resumed_recall', original], ['media alias', '接着说', 'resumed_recall', original],
  ['follow-up', 'and SAMPLE_DETAIL', 'merged', `${original} and SAMPLE_DETAIL`],
  ['new topic', 'UNRELATED_REQUEST', 'discarded', 'UNRELATED_REQUEST'], ['command', 'start new phase', 'discarded', null],
]) {
  test(`accepted ${kind} before the reconnect timer: ${action}`, async (t) => {
    const f = fixture(t);
    f.recovery.savePending(seed);
    f.reconnect();
    f.state.reply = 'RESULT';
    await f.asr(text, { matched: true, speakerName: seed.speakerName });
    await f.tick();
    assert.deepEqual(f.prompts, expected ? [expected] : []);
    assert.equal(f.events()[0].action, action);
  });
}
