import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import { createGatewayAsrTurnHandler } from '../src/gatewayAsrTurn.mjs';
import { createListenModeController, createTurnTraceStore } from '../src/turnTrace.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { createPendingTurnRecovery } from '../src/pendingTurnRecovery.mjs';

const original = 'SAMPLE_REQUEST';
const seed = { deviceId: 'unit', sessionId: 'session', turnId: 'turn', transcript: original,
  speakerName: 'profile-1', speakerMatched: true, abortReason: 'device_disconnected', gatesPassed: true };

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
  for (const invalid of [{ gatesPassed: false }, { transcript: ' ' }, { abortReason: 'voice_barge_in' },
    { completed: true }, { recoveryAttempts: 1 }, { replyText: 'DONE.', spokenChunks: ['DONE.'] }]) {
    assert.equal(store.savePending({ ...seed, ...invalid }), null);
  }
  store.savePending({ ...seed, transcript: 'REPLACED' });
  store.savePending({ ...seed, audio: 'AUDIO_BYTES', token: 'NOT_METADATA', replyText: 'A. **B.** C.', spokenChunks: ['A.', 'B.'] });
  store.close();
  const disk = readFileSync(stateFile, 'utf8');
  assert.doesNotMatch(disk, /AUDIO_BYTES|NOT_METADATA|REPLACED|replyText|spokenChunks/);
  if (process.platform !== 'win32') assert.equal(statSync(stateFile).mode & 0o777, 0o600);
  const restored = createPendingTurnRecovery({ stateFile });
  t.after(restored.close);
  const result = restored.resolveIncomingAgainstPending({ ...seed, transcript: '继续说' });
  assert.equal(result.action, 'replay_pending');
  assert.equal(result.pending.remainingReplyText, 'C.');
  assert.equal(result.pending.recoveryAttempts, 1);
  assert.equal(restored.resolveIncomingAgainstPending(seed).action, 'none');
  assert.doesNotMatch(readFileSync(stateFile, 'utf8'), /SAMPLE_REQUEST/);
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
  assert.equal(resolve({ transcript: 'UNRELATED_REQUEST' }).trace.reason, 'pending_superseded_new_topic');
  for (const command of ['quiet_lock', 'passive', 'stop_speaking', 'new_phase']) {
    assert.equal(resolve({ command }).trace.reason, 'pending_superseded_command');
  }
});

function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const prompts = [], speech = [], messages = [], turnTrace = createTurnTraceStore();
  const listenMode = createListenModeController();
  const state = { sessionId: seed.sessionId, reply: null, gate: 'PASS', blocked: false };
  const sessionRouter = { getActiveSession: () => ({ sessionId: state.sessionId }) };
  const device = { id: seed.deviceId, mode: 'auto', audioFormat: 'pcm', audioChannels: 1, audioSampleRate: 16000,
    audioChunks: [], conn: { readyState: 'open', sendJson: (msg) => messages.push(msg) } };
  const recovery = createPendingTurnRecovery({ ...options, turnTrace, listenMode,
    getSessionId: () => state.sessionId, isBusy: () => state.blocked,
    onResume: (dev, attempt) => handle(dev, {}, attempt),
  });
  const handle = createGatewayAsrTurnHandler({
    sessionRouter, turnTrace, listenMode, pendingTurnRecovery: recovery, voicePromptHint: false,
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
    speakToDevice: async (_dev, text) => { speech.push(text); },
    hubClient: {
      sendTurn(_sid, { prompt }) { prompts.push(prompt); return { turnId: `turn-${prompts.length}` }; },
      subscribeTurnDeltas(_sid, _tid, { onDelta }) { state.delta = onDelta; },
      waitForTurnReply(_sid, _tid, { signal }) {
        if (state.reply) return { status: 'completed', content: state.reply };
        return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ status: 'aborted' }), { once: true }));
      },
    },
  });
  t.after(() => { device.activeTurnAbort?.abort(); recovery.close(); listenMode.clearDevice(device.id); });
  const say = (text) => handle(device, { text, vadReason: 'silence' });
  const asr = (text, match) => {
    state.match = match;
    device.listening = true;
    device.audioChunks = [Buffer.alloc(6400)];
    device.asrSession = { finish: async () => ({ ok: true, text }), abort() {} };
    return say('');
  };
  const disconnect = () => {
    device.conn.readyState = 'closed';
    device.activeTurnAbort.abort(Object.assign(new Error(), { code: 'device_disconnected', disconnectCode: 1006 }));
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

for (const phase of ['pre-dispatch', 'wait']) {
  test(`disconnect during ${phase} resumes once on a quiet same-session hello`, async (t) => {
    const f = fixture(t);
    if (phase === 'pre-dispatch') f.state.resolve = Promise.withResolvers();
    const turn = f.asr(original, { matched: true, speakerName: 'profile-1' });
    await settle();
    f.disconnect();
    f.reconnect(); // Must capture synchronously, not when the old promise settles.
    f.state.resolve?.resolve({ ok: true, sessionId: seed.sessionId });
    await turn;
    f.state.reply = 'RESULT';
    await f.tick(2999);
    assert.deepEqual(f.speech, []);
    await f.tick(1);
    assert.deepEqual(f.prompts, phase === 'wait' ? [original, original] : [original]);
    assert.deepEqual(f.speech, ['RESULT']);
    assert.deepEqual(f.events().map((e) => e.action), ['created', 'resumed_reconnect']);
    assert.equal(f.events()[1].ageMs, 3000);
  });
}

test('streaming abort excludes delivered sentences and does not issue a second Hub request', async (t) => {
  const f = fixture(t);
  const turn = f.say(original);
  await settle();
  f.state.delta({ delta: 'FIRST SENTENCE. NEXT.' });
  await settle();
  assert.deepEqual(f.messages.filter((m) => m.state === 'sentence_end').map((m) => m.text), ['FIRST SENTENCE.']);
  f.disconnect();
  await turn;
  f.reconnect();
  await f.tick();
  assert.deepEqual(f.speech, ['NEXT.']);
  assert.deepEqual(f.prompts, [original]);
  assert.deepEqual(f.events()[0], { action: 'created', reason: 'device_disconnected', ageMs: 0, hadPartialReply: true });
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

for (const [text, action, expected] of [['继续说', 'resumed_recall', original], ['接着说', 'resumed_recall', original],
  ['and SAMPLE_DETAIL', 'merged', `${original} and SAMPLE_DETAIL`], ['UNRELATED_REQUEST', 'discarded', 'UNRELATED_REQUEST'],
  ['start new phase', 'discarded', null]]) {
  test(`accepted input before the reconnect timer: ${action} / ${text}`, async (t) => {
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
