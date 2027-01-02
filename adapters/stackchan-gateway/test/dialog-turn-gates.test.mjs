import assert from 'node:assert/strict';
import test from 'node:test';
import { createAmbientGate } from '../src/ambientGate.mjs';
import { createGatewayAsrTurnHandler } from '../src/gatewayAsrTurn.mjs';
import { createRoverVoiceControl } from '../src/roverVoiceControl.mjs';
import { markBargeInCapture } from '../src/playbackBargeIn.mjs';
import { evaluatePreemptingCommandGate } from '../src/preemptingCommandGate.mjs';
import { createListenModeController, isExplicitWakeOrDirectCall } from '../src/turnTrace.mjs';

const clean = { matched: true, reason: 'matched', profileId: 'p1' };
const rejected = { matched: false, reason: 'below_threshold' };
const mixed = { matched: false, reason: 'mixed_speakers', shouldDrop: false };
const aliases = ['小智', '小志', '小治', '小知', '小致', '小芝', '晓智'];

function fixture({ profileCount = 1, gatePolicy = 'tag', ownerProfileId = '', alive = true, roverControl } = {}) {
  const listenMode = createListenModeController();
  const traces = [], prompts = [], effects = [];
  const device = {
    id: 'd1', mode: 'auto', voiceBargeIn: true, audioFormat: 'pcm', audioFrameDurationMs: 60,
    conn: { readyState: 'open', sendJson() {}, probeAlive: async () => alive },
  };
  let match;
  const handler = createGatewayAsrTurnHandler({
    roverControl, listenMode, ambientGate: createAmbientGate(), turnTrace: { record: (entry) => traces.push(entry) },
    getDevicePipelineMode: () => 'agent', getAsrProvider: () => 'azure', voicePromptHint: false,
    stopDeviceVad() {}, abortDeviceAsr() {}, releaseDialogFocus() {}, schedulePostTurn() {},
    resumeAutoListening(dev) { dev.listening = true; },
    hardwareCtrl: { setFeedbackState() {}, getVolume: () => 50, stopPulse() {} },
    audioFrontend: { processUtterancePcm16: (pcm) => ({ pcm }) },
    speakerProfiles: {
      getInfo: () => ({ profileCount, gatePolicy, ownerProfileId }), identify: async () => match,
      clear: () => effects.push('clear'), setGatePolicy: () => effects.push('gate'),
    },
    audioFocus: { pauseContent: () => effects.push('pause') },
    visionWatch: { control: ({ action }) => { effects.push(`vision:${action}`); return { ok: true }; } },
    werewolf: { isActive: () => false }, clearStaleWerewolfUi() {}, visionBuffer: { sampleFrames: () => [] },
    stage: { updateSubtitle() {} }, sessionRouter: { getActiveSession: () => ({ sessionId: 's1' }) },
    resolveTargetSession: async () => ({ ok: true, sessionId: 's1' }),
    hubClient: {
      sendTurn(_sid, { prompt }) { prompts.push(prompt); return { turnId: `t${prompts.length}` }; },
      waitForTurnReply: async () => ({ status: 'completed', content: '[SILENT]' }),
    },
    speakToDevice: async () => { effects.push('tts'); }, lastDiagnostics: {}, telemetry: { turns: 0 }, logger: {},
  });
  async function capture(text, { speaker = clean, metrics = {}, bargeIn, vadReason = 'silence', speakerCount = 1 } = {}) {
    match = speaker;
    device.listening = true;
    device.audioChunks = [Buffer.alloc(1920, 5)];
    if (bargeIn) markBargeInCapture(device.audioChunks, bargeIn);
    device.asrSession = {
      backend: 'azure', abort() {},
      finish: async () => text ? { ok: true, text, metrics, speakerCount } : { ok: false, reason: 'no_final_phrase' },
    };
    const count = traces.length;
    await handler(device, { vadReason });
    return traces[count];
  }
  return { device, listenMode, capture, prompts, effects };
}

test('rover commands stay Layer-1: follow-up stop beats media and can stop even with a dropped voiceprint', async () => {
  const calls = [];
  const roverControl = createRoverVoiceControl({ client: { enabled: true,
    command: async (action, payload) => { calls.push({ action, payload }); return { ok: true, data: {} }; },
  } });
  const { capture, prompts } = fixture({ gatePolicy: 'enrolled_only', roverControl });
  const speaker = { ...rejected, shouldDrop: true };
  assert.equal((await capture('小车前进', { speaker })).decision, 'layer1_gate_dropped');
  assert.equal((await capture('小智，小车快一点')).decisionReason, 'rover');
  assert.equal((await capture('前进')).decisionReason, 'rover');
  assert.equal((await capture('停一下', { speaker })).decisionReason, 'rover');
  assert.deepEqual(calls.map(c => c.action), ['drive', 'stop']);
  assert.equal(calls[0].payload.velocity, 0.25);
  assert.deepEqual(prompts, []);
});

test('capture metadata alone cannot promote short ASR replies; a verified wake still can', async () => {
  const { capture, prompts, listenMode, device } = fixture();
  const confirmations = [0x8981, 0x597d, 0x5bf9, 0x884c].map((n) => String.fromCodePoint(n));
  confirmations.push(String.fromCodePoint(0x53ef, 0x4ee5));
  const requests = [...confirmations, 'STATUS_QUERY?'];
  for (const text of requests) {
    listenMode.enterActive(device.id);
    const trace = await capture(text, { bargeIn: { kind: 'tts' } });
    assert.equal(trace.listenState, 'active');
    assert.equal(trace.agent.dispatched, true);
  }
  for (const bargeIn of [{ kind: 'tts', dialog: true }, { kind: 'music' }, { kind: 'tts', dialog: false }, undefined]) {
    const trace = await capture(confirmations[0], { bargeIn });
    assert.equal(trace.listenState, 'ambient');
    assert.equal(trace.decision, 'ambient_drop');
  }
  assert.deepEqual(prompts, requests);
});

test('tag mode blocks unverified preemption before effects or dispatch, including during TTS', async () => {
  const { device, listenMode, capture, effects, prompts } = fixture({ ownerProfileId: 'p1' });
  listenMode.enterActive(device.id);
  for (const [text, speaker, reason] of [
    ['安静', rejected, 'unclean_voiceprint:below_threshold'], ['旁听模式', mixed, 'unclean_voiceprint:mixed_speakers'],
    ['停止', { ...clean, sticky: true }, 'sticky_speaker'], ['休眠', { ...clean, multiSpeaker: true }, 'multi_speaker'],
    ['power off', { ...clean, profileId: 'p2' }, 'owner_mismatch'], ['清空声纹', { ...clean, profileId: '' }, 'owner_mismatch'],
    ['小智，进入待机', { ...clean, profileId: 'p2' }, 'owner_mismatch'],
    ['关闭声纹过滤', null, 'unclean_voiceprint:missing_match'],
  ]) {
    const trace = await capture(text, { speaker, bargeIn: { kind: 'tts' } });
    assert.equal(trace.decision, 'layer1_gate_dropped');
    assert.equal(trace.decisionReason, reason);
    assert.equal(listenMode.getState(device.id).mode, 'active');
    assert.equal(device.listening, true);
  }
  assert.equal((await capture('停止', { speakerCount: 2 })).decisionReason, 'multi_speaker');
  assert.deepEqual(effects, []);
  assert.deepEqual(prompts, []);
  const stop = await capture('停止', { bargeIn: { kind: 'tts' }, speaker: { ...clean, profileId: '', evidence: { profileId: 'p1' } } });
  assert.equal(stop.decisionReason, 'stop_speaking');
  assert.deepEqual(effects, ['pause']);
  assert.equal((await capture('安静')).decisionReason, 'quiet_lock');
  assert.equal(listenMode.getState(device.id).quietUntilWake, true);
});

test('residual energy guard is independent of enrollment and excludes longer commands', async () => {
  for (const options of [{ profileCount: 0 }, { gatePolicy: 'off' }, {}]) {
    const { capture, device, listenMode, effects, prompts } = fixture(options);
    for (const metrics of [{ rawRmsDb: -34 }, { denoisedRmsDb: -36 }, { denoiseAttenuationDb: 8, denoisedRmsDb: -33 }]) {
      for (const text of ['安静。', '停止', '待机']) {
        assert.equal((await capture(text, { metrics })).decisionReason, 'short_command_residual_noise');
      }
    }
    assert.equal(listenMode.getState(device.id).mode, 'ambient');
    assert.deepEqual(effects, []);
    assert.deepEqual(prompts, []);
    assert.equal((await capture('停止播报', { metrics: { rawRmsDb: -40 } })).decisionReason, 'stop_speaking');
  }
});

test('power confirmations require a clean match; privacy stops and enrollment remain exempt', async () => {
  const speakerProfiles = { getInfo: () => ({ profileCount: 1, gatePolicy: 'tag' }) };
  for (const [type, action, protectedCommand] of [
    ['power', 'power_off_confirm', true], ['power', 'power_off_cancel', true], ['voiceprint', 'enroll', false],
    ['vision_watch', 'pause', false], ['vision_watch', 'stop', false], ['game_companion', 'stop', false],
  ]) {
    const result = evaluatePreemptingCommandGate({ matched: true, command: type, type, action }, { speakerProfiles, speakerMatch: rejected });
    assert.equal(Boolean(result), protectedCommand);
  }
  const { capture, effects } = fixture({ gatePolicy: 'enrolled_only' });
  const speaker = { ...rejected, shouldDrop: true };
  assert.equal((await capture('停止观察', { speaker })).decisionReason, 'vision_watch');
  assert.equal((await capture('停止', { speaker })).decision, 'layer1_gate_dropped');
  assert.deepEqual(effects, ['vision:stop']);
});

test('explicit ASR wake aliases exit passive locks even on a silent response; shouldDrop still wins', async () => {
  const { device, listenMode, capture, prompts } = fixture({ ownerProfileId: 'p1' });
  for (const alias of aliases) {
    for (const speaker of [clean, mixed]) {
      if (speaker === clean) listenMode.enterPassive(device.id);
      else listenMode.enterQuietLock(device.id);
      const trace = await capture(alias, { speaker });
      assert.equal(trace.agent.dispatched, true);
      assert.equal(listenMode.getState(device.id).mode, 'active');
    }
  }
  assert.equal(isExplicitWakeOrDirectCall('小知识'), false);
  listenMode.enterQuietLock(device.id);
  assert.equal((await capture(aliases[0], { speaker: { ...rejected, shouldDrop: true } })).decision, 'voiceprint_dropped');
  assert.equal(listenMode.getState(device.id).quietUntilWake, true);
  assert.equal(prompts.length, 2 * aliases.length);
});
