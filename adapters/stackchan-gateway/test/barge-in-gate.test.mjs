import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createAudioFrontend } from '../src/audioFrontend.mjs';
import { createListenModeController } from '../src/turnTrace.mjs';
import { createPendingTurnRecovery } from '../src/pendingTurnRecovery.mjs';
import { createRoverVoiceControl } from '../src/roverVoiceControl.mjs';
import { classifyInterruption, createBargeInGate, createTurnCommandParser } from '../src/bargeInGate.mjs';

async function until(predicate, label) {
  for (let n = 0; n < 200; n++) {
    if (predicate()) return;
    await wait(10);
  }
  assert.fail(label);
}

async function dialog(t, { rollover = false } = {}) {
  const traces = [], prompts = [], stops = [], messages = [], sessions = [];
  const rollovers = [];
  const tail = Promise.withResolvers();
  const listenMode = createListenModeController();
  const audioFrontend = createAudioFrontend({ denoiseEnabled: false, sileroVadEnabled: false, highpassHz: 0 });
  const gateway = createStackChanGateway({
    host: '127.0.0.1', port: 0, defaultSessionId: 'test', captureCameraOnListen: false, lanPresenceProbe: false,
    sessionAliases: { stackchan: 'test' },
    thinkingCue: false, toolCue: false, downlinkPacing: false, voicePromptHint: false, logger: {},
    audioFrontend, listenMode, turnTrace: { record: (entry) => traces.push(entry) },
    vad: { windowFrames: 2, minSpeechFrames: 2, silenceDurationMs: 180, completeSilenceMs: 180 },
    streamingAsrManager: {
      isAvailable: () => true,
      startSession(_dev, { onPartial }) {
        const session = {
          onPartial, frames: [], pushChunk(chunk) { this.frames.push(chunk); },
          abort() { this.aborted = true; },
          async finish() { this.finished = true; return this.result; },
        };
        sessions.push(session);
        return session;
      },
    },
    speechProvider: {
      configured: true,
      synthesize: async (text) => text.includes('BETA') ? tail.promise : { audio: Buffer.from('ID3\x03test') },
    },
    hubClient: {
      sendTurn(_sid, { prompt }) { prompts.push(prompt); return { turnId: `t${prompts.length}` }; },
      rolloverSession: async (sid) => { rollovers.push(sid); return { ok: true, sessionId: 'next' }; },
      waitForTurnReply: async (_sid, id) => ({ status: 'completed', rolloverRecommendation: { recommended: rollover }, content: id === 't1'
        ? 'Synthetic segment ALPHA。Synthetic segment BETA。' : '[SILENT]' }),
      stopTurn: async (_sid, options) => stops.push(options),
    },
  });
  const { port } = await gateway.start();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const release = () => tail.resolve({ audio: Buffer.from('ID3\x03test') });
  t.after(async () => { release(); ws.close(); await gateway.stop(); });
  await once(ws, 'open');
  ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') messages.push(JSON.parse(data)); });
  const send = (msg) => ws.send(JSON.stringify(msg));
  send({ type: 'hello', version: 1, features: { stackchan_barge_in: true }, audio_params: { format: 'pcm', frame_duration: 60 } });
  send({ type: 'listen', state: 'start', mode: 'auto' });
  send({ type: 'listen', state: 'stop', text: 'PRIMARY_REQUEST' });
  await until(() => messages.some((m) => m.state === 'sentence_start'), 'first segment');
  const id = gateway.getStatus().connectedDevices[0].deviceId;
  const frames = (value) => { for (let i = 0; i < 6; i++) ws.send(Buffer.alloc(1920, value)); };
  async function onset(text, metrics = {}) {
    const count = sessions.length;
    frames(7);
    await until(() => sessions.length > count && sessions.at(-1).frames.length >= 6, 'onset preserved');
    const session = sessions.at(-1);
    session.result = { ok: true, text, metrics };
    return session;
  }
  return { traces, prompts, stops, messages, send, release, onset, rollovers, end: () => frames(0),
    mode: () => listenMode.getState(id).mode, interrupted: () => messages.some((m) => m.interrupt) };
}

test('ambient speech and residual commands never stop a dialog or open the active window', async (t) => {
  const f = await dialog(t);
  const residual = String.fromCodePoint(0x505c, 0x6b62);
  const inputs = ['SYNTHETIC_BACKGROUND', residual, '...', ''];
  for (const [i, text] of inputs.entries()) {
    const session = await f.onset(text, { rawRmsDb: -42 });
    if (!text) session.result = { ok: false, reason: 'no_final_phrase' };
    session.onPartial(text);
    f.end();
    await until(() => f.traces.length > i || f.interrupted(), 'gate decision');
    assert.equal(f.interrupted(), false);
    assert.equal(f.traces[i].decision, 'barge_in_ignored');
    assert.equal(f.mode(), 'ambient');
  }
  assert.doesNotMatch(JSON.stringify(f.traces), /SYNTHETIC_BACKGROUND/);
  assert.equal(f.messages.some((m) => m.state === 'stop'), false);
  f.release();
  await until(() => f.traces.some((r) => r.decision === 'replied')
    && f.messages.some((m) => m.state === 'sentence_start' && m.text.includes('BETA')), 'uninterrupted reply');
  assert.deepEqual(f.prompts, ['PRIMARY_REQUEST']);
  assert.deepEqual(f.stops, []);
});

test('silent interruptions cannot roll the session out from under a queued answer', async (t) => {
  const f = await dialog(t, { rollover: true });
  f.send({ type: 'listen', state: 'start', mode: 'manual' });
  await until(f.interrupted, 'manual interruption');
  for (let i = 1; i <= 2; i++) {
    f.send({ type: 'listen', state: 'stop', text: `SYNTHETIC_BACKGROUND_${i}` });
    await until(() => f.traces.filter((r) => r.decision === 'silent').length === i, 'silent turn');
    assert.deepEqual(f.rollovers, []);
  }
  f.release();
  await until(() => f.traces.some((r) => r.decisionReason === 'pending_remainder'), 'original delivered');
  assert.equal(f.prompts.length, 3);
  assert.equal(f.messages.filter((m) => m.state === 'sentence_start' && m.text.includes('ALPHA')).length, 1);
});

test('an ASR result after natural completion is handed off once without an interrupt', async (t) => {
  const f = await dialog(t);
  const session = await f.onset('StackChan NEXT_REQUEST');
  const result = Promise.withResolvers();
  session.result = result.promise;
  f.end();
  await until(() => session.finished, 'waiting for final');
  f.release();
  await until(() => f.traces.some((r) => r.decision === 'replied'), 'natural completion');
  result.resolve({ ok: true, text: 'StackChan NEXT_REQUEST' });
  await until(() => f.traces.some((r) => r.decision === 'silent'), 'ordinary ASR handoff');
  assert.deepEqual(f.prompts, ['PRIMARY_REQUEST', 'StackChan NEXT_REQUEST']);
  assert.deepEqual(f.stops, []);
  assert.equal(f.interrupted(), false);
});

test('TTS echo matches normalized substrings and near copies, not independent speech or authorized controls', () => {
  const musicActive = () => false;
  const device = { id: 'test', replyPlayback: true, activePlaybackText: 'New, request ABCDEFG. Please continue. StackChan STOP MUTE 暂停 小车停下' };
  const roverControl = createRoverVoiceControl({ client: { enabled: true } });
  const context = { device, musicActive, parseCommand: createTurnCommandParser({ musicActive, roverControl }) };
  const classify = (transcript, partial = false) => classifyInterruption({ transcript }, { ...context, partial });
  assert.equal(classify('NEW REQUEST'), 'tts_echo');
  assert.equal(classify('new request ABCXEFG'), 'tts_echo');
  assert.equal(classify('PLEASE CONTINUE', true), 'tts_echo');
  assert.equal(classify('NEW QUESTION ABOUT WEATHER'), 'accept');
  for (const text of ['StackChan', 'STOP', 'MUTE', '暂停', '小车停下']) assert.equal(classify(text), 'accept', text);
  assert.equal(classifyInterruption({ transcript: 'MUTE', speakerMatch: { shouldDrop: true } }, context), 'speaker');
  device.activePlaybackText = 'abcdefghijklmn';
  assert.equal(classify('abcdefghijklmnopqrstu'), 'tts_echo'); // 13 of 20 bigrams.
  assert.equal(classify('abcdefghijklmXopqrstu'), 'ambient');
  device.activePlaybackText = '';
  assert.equal(classify('NEW REQUEST'), 'accept');
});

function announcementProbe(t) {
  const device = { conn: { readyState: 'open' }, audioEpoch: 7, activeTurnAbort: null, replyPlayback: true,
    dialogPlayback: false, activePlaybackText: 'New request received.', audioFormat: 'pcm', audioFrameDurationMs: 60 };
  const detail = { kind: 'tts', dialog: false, rms: 1318, threshold: 880, echoFloorRms: 491, volume: 100,
    carriedFrames: 8, windowCount: 3 };
  const frames = Array.from({ length: 8 }, (_, i) => {
    const sample = Buffer.alloc(2);
    sample.writeInt16LE(i < 2 ? 590 : detail.rms);
    return Buffer.alloc(1920).fill(sample);
  });
  const traces = [], stops = [], turns = [];
  const final = Promise.withResolvers();
  const musicActive = () => false;
  const gate = createBargeInGate({
    audioFrontend: { createVadSession: () => null }, streamingAsr: { isAvailable: () => false },
    uplink: { getTurnCapture() {}, resumeAutoListening() { device.listening = true; } },
    turnTrace: { record: (r) => traces.push(r) }, onBargeInAbort: (_, opts) => stops.push(opts),
    onVadSpeechEnd: (_, reason, meta, { result }) => turns.push(result.transcript),
  });
  gate.configure({
    musicActive, parseCommand: createTurnCommandParser({ musicActive }),
    async recognize({ accept }) {
      const transcript = await final.promise;
      if (transcript === null) return { failed: true };
      const result = { transcript, sttResult: { partialsCount: 0 },
        speakerMatch: { matched: true, reason: 'matched', score: 0.496, minScore: 0.48 } };
      return accept(result) ? result : { aborted: true };
    },
  });
  assert.equal(gate.start(device, frames, { detail, onsetAt: 100 }), true);
  t.after(() => device.bargeInProbe?.cancel());
  device.bargeInProbe.end();
  return { device, traces, turns, stops, async settle(text) { final.resolve(text); await new Promise(setImmediate); } };
}

test('the eight-frame incident with a borderline speaker match cannot stop an announcement or create a turn', async (t) => {
  for (const text of ['', null]) {
    const f = announcementProbe(t);
    await f.settle(text);
    assert.deepEqual(f.stops, []);
    assert.deepEqual(f.turns, []);
    assert.equal(f.device.replyPlayback, true);
    assert.equal(f.device.bargeInProbe, null);
    assert.deepEqual(f.traces, [{ decision: 'barge_in_ignored', decisionReason: text === null ? 'asr_error' : 'empty_asr' }]);
  }
});

for (const [text, reason] of [['', 'empty_asr'], [null, 'asr_error'], ['NEW REQUEST', 'tts_echo'], ['BACKGROUND', 'ambient'], ['StackChan NEXT', 'accept']]) {
  test(`non-dialog ASR settling after natural completion: ${reason}`, async (t) => {
    const f = announcementProbe(t);
    f.device.replyPlayback = false;
    f.device.activePlaybackText = '';
    await f.settle(text);
    assert.deepEqual(f.stops, []);
    assert.deepEqual(f.turns, reason === 'accept' ? [text] : []);
    assert.deepEqual(f.traces, reason === 'accept' ? [] : [{ decision: 'barge_in_ignored', decisionReason: reason }]);
    assert.equal(f.device.bargeInProbe, null);
    assert.equal(f.device.listening, true);
  });
}

test('replacement playback invalidates the old ASR without taking the new microphone', async (t) => {
  const f = announcementProbe(t);
  f.device.audioEpoch++;
  await f.settle('STOP');
  assert.deepEqual(f.stops, []);
  assert.deepEqual(f.turns, []);
  assert.equal(f.device.bargeInProbe, null);
  assert.ok(!f.device.listening);
});

test('a timed-out announcement probe cannot preempt on late evidence', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = announcementProbe(t);
  t.mock.timers.tick(10_000);
  await f.settle('STOP');
  assert.deepEqual(f.traces, [{ decision: 'barge_in_ignored', decisionReason: 'asr_timeout' }]);
  assert.deepEqual(f.stops, []);
  assert.deepEqual(f.turns, []);
  assert.equal(f.device.bargeInProbe, null);
  assert.equal(f.device.replyPlayback, true);
});

test('speaker and ambient vetoes precede preemption and provisional fragments cannot authorize a command', () => {
  const musicActive = () => false;
  const context = { device: {}, musicActive, parseCommand: createTurnCommandParser({ musicActive }) };
  const speakerProfiles = { identify() {}, getInfo: () => ({ profileCount: 1, gatePolicy: 'tag' }) };
  const stop = { transcript: 'STOP' };
  assert.notEqual(classifyInterruption(stop, { ...context, partial: true, speakerProfiles }), 'accept');
  assert.equal(classifyInterruption({ transcript: '待机' }, { ...context, partial: true }), 'short_command');
  assert.notEqual(classifyInterruption({ ...stop, speakerMatch: { sticky: true } }, { ...context, speakerProfiles }), 'accept');
  assert.notEqual(classifyInterruption({ transcript: 'StackChan', speakerMatch: { shouldDrop: true } }, context), 'accept');
  const request = { transcript: 'NEW REQUEST' };
  for (const action of ['DROP', 'DEFER']) {
    assert.notEqual(classifyInterruption(request, { ...context, ambientGate: { evaluate: () => ({ action }) } }), 'accept');
  }
  assert.equal(classifyInterruption(request, context), 'accept');
  assert.equal(classifyInterruption({ transcript: 'PLEASE CONTINUE' }, { ...context, partial: true }), 'accept');
});

for (const [text, partial, decision] of [
  ['StackChan SYNTHETIC_QUERY', true, 'silent'], ['STOP', true, 'layer1_cmd'], ['MUTE', false, 'layer1_cmd'],
]) {
  test(`verified ${text} interrupts on ${partial ? 'partial' : 'final'} with one ASR session`, async (t) => {
    const f = await dialog(t);
    const session = await f.onset(text);
    assert.equal(f.stops.length, 0);
    if (partial) {
      session.onPartial(text);
      await until(f.interrupted, 'preempt before silence');
      assert.ok(!session.finished && !session.aborted);
    }
    f.end();
    await until(() => f.interrupted() && f.traces.some((r) => r.decision === decision), 'command or wake handled');
    assert.equal(f.traces.find((r) => r.turnId === 't1').decisionReason, 'voice_barge_in');
    assert.equal(session.finished, true);
    assert.deepEqual(f.stops, [{ turnId: 't1', reason: 'voice_barge_in' }]);
    assert.deepEqual(f.prompts, decision === 'silent' ? ['PRIMARY_REQUEST', text] : ['PRIMARY_REQUEST']);
  });
}

for (const reason of ['device_abort', 'listen_start']) {
  test(`${reason} is immediate, distinct from voice, and cancels late recognition`, async (t) => {
    const f = await dialog(t);
    const session = await f.onset('BACKGROUND');
    f.send(reason === 'device_abort' ? { type: 'abort' } : { type: 'listen', state: 'start', mode: 'manual' });
    await until(f.interrupted, 'manual stop');
    f.release();
    session.onPartial('STOP');
    await until(() => f.traces.length > 0, 'abort trace');
    assert.equal(f.traces[0].decisionReason, reason);
    assert.equal(Boolean(f.traces[0].pendingRecovery), reason === 'listen_start');
    assert.ok(session.aborted);
    assert.equal(f.stops.length, 1);
  });
}

function recovery(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const resumed = [];
  const device = { id: 'test', conn: { readyState: 'open' } };
  const seed = { deviceId: device.id, sessionId: 'test', gatesPassed: true, transcript: 'PRIMARY_REQUEST' };
  const store = createPendingTurnRecovery({ ttlMs: 30_000, getSessionId: () => seed.sessionId,
    onResume: (_, attempt) => resumed.push(attempt.pending) });
  t.after(store.close);
  const drop = (decision) => {
    const slot = store.beginIncoming(device);
    store.resolveIncomingAgainstPending({ ...seed, transcript: 'BACKGROUND', awaitAgent: true });
    store.finishIncoming(device, slot, decision);
  };
  return { store, seed, device, resumed, drop };
}

test('background acceptance retires provisional barge-in replies and their pending timers', (t) => {
  const { store, seed, device, resumed, drop } = recovery(t);
  for (const abortReason of ['listen_start', 'thinking_barge_in', 'voice_barge_in']) {
    store.savePending({ ...seed, device, abortReason });
    drop('backgrounded');
    t.mock.timers.tick(1000);
    assert.deepEqual(resumed, []);
    assert.equal(store.beginIncoming(device), null);
  }
});

test('an interrupted provisional turn cannot evict a queued original; explicit abort cancels its timer', (t) => {
  const { store, seed, device, resumed } = recovery(t);
  store.savePending({ ...seed, device, abortReason: 'listen_start' });
  const provisional = store.beginIncoming(device);
  store.savePending({ ...seed, device, provisional, abortReason: 'thinking_barge_in', transcript: 'BACKGROUND', replyReady: false });
  t.mock.timers.tick(500);
  assert.deepEqual(resumed.map((p) => p.transcript), [seed.transcript]);
  store.savePending({ ...seed, device, abortReason: 'voice_barge_in' });
  store.onAbort(device);
  t.mock.timers.tick(5000);
  assert.equal(resumed.length, 1);
});

test('repeated tail interruptions have a finite budget and never extend the first TTL', (t) => {
  const { store, seed, device, resumed } = recovery(t);
  const save = () => store.savePending({ ...seed, device, abortReason: 'voice_barge_in',
    previous: resumed.at(-1), replyText: 'UNHEARD.' });
  for (let i = 0; i < 12; i++) { save(); t.mock.timers.tick(500); }
  assert.equal(resumed.length, 8);
  assert.ok(resumed.every((p) => p.expiresAtMs === 130_000));
  resumed.length = 0;
  device.replyPlayback = true;
  save();
  t.mock.timers.tick(30_001);
  device.replyPlayback = false;
  t.mock.timers.tick(5000);
  assert.deepEqual(resumed, []);
});

for (const abortReason of ['voice_barge_in', 'listen_start', 'thinking_barge_in']) {
  test(`${abortReason} survives provisional turns and busy timers without replacing the original`, (t) => {
    const { store, seed, device, resumed, drop } = recovery(t);
    store.savePending({ ...seed, abortReason, replyText: 'A. B. C.', spokenChunks: ['A.'] });
    for (const decision of ['silent', 'ambient_drop', 'empty_asr', 'noise_filtered', 'voiceprint_dropped',
      'silent', 'passive_skip', 'layer1_gate_dropped', 'ambient_defer']) {
      drop(decision);
      t.mock.timers.tick(400);
    }
    device.activeTurnAbort = new AbortController();
    t.mock.timers.tick(1000);
    device.activeTurnAbort = null;
    device.listening = true;
    device.vad = { hasSpeech: () => true };
    t.mock.timers.tick(1500);
    assert.equal(resumed.length, 0);
    device.listening = false;
    t.mock.timers.tick(5000);
    assert.equal(resumed.length, 1);
    assert.equal(resumed[0].transcript, seed.transcript);
    assert.equal(resumed[0].remainingReplyText, 'B. C.');
  });
}
