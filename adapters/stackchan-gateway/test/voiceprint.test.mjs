import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpeakerProfileStore } from '../src/speakerProfile.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createGatewayAsrTurnHandler } from '../src/gatewayAsrTurn.mjs';
import { createAsrTelemetryStore } from '../src/asrTelemetry.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';
import { createGatewayHttpHandler } from '../src/httpHelpers.mjs';

function makeStubExtractor(vecMap) {
  return async (buf) => {
    const tag = buf[buf.length - 1];
    const emb = vecMap[tag] || [1, 0, 0, 0];
    return { ok: true, embedding: emb, rms: 600, voicedFrames: 12 };
  };
}

test('speakerProfile supports gatePolicy "off" and setMinScore validation/clamping/persistence', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'stackchan-vp-diag-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const storePath = join(tmpDir, 'voiceprints.json');
  const extractor = makeStubExtractor({
    1: [1, 0, 0, 0],
    2: [0.6, 0.8, 0, 0], // cosine similarity with [1,0,0,0] is 0.60
  });

  const store = createSpeakerProfileStore({ storePath, externalExtractor: extractor, backend: 'stub' });
  const enrolled = await store.enroll('Owner', Buffer.from([1]));
  assert.equal(enrolled.ok, true);

  // setMinScore rejects invalid inputs
  assert.equal(store.setMinScore(NaN).ok, false);
  assert.equal(store.setMinScore(Infinity).ok, false);
  assert.equal(store.setMinScore('not-a-number').ok, false);
  assert.equal(store.setMinScore(null).ok, false);
  assert.equal(store.setMinScore(true).ok, false);

  assert.equal(store.setMinScore(0.1).ok, false);
  assert.equal(store.setMinScore(1.5).ok, false);
  assert.deepEqual(store.setMinScore(0.556), { ok: true, minScore: 0.556 });
  assert.equal(store.getInfo().minScore, 0.556);

  // Score 0.60 >= 0.556 -> matched
  const matched = await store.identify(Buffer.from([2]));
  assert.equal(matched.matched, true);
  assert.equal(matched.speakerName, 'Owner');
  assert.equal(matched.minScore, 0.556);
  assert.equal(matched.gatePolicy, 'tag');

  // Raise minScore above 0.60 -> unmatched
  assert.deepEqual(store.setMinScore(0.75), { ok: true, minScore: 0.75 });
  const unmatched = await store.identify(Buffer.from([2]));
  assert.equal(unmatched.matched, false);
  assert.equal(unmatched.minScore, 0.75);

  // Switch gatePolicy to 'off' -> identify returns gate_off without dropping
  assert.equal(store.setGatePolicy('off'), 'off');
  assert.equal(store.getInfo().gatePolicy, 'off');
  const offRes = await store.identify(Buffer.from([2]));
  assert.equal(offRes.matched, false);
  assert.equal(offRes.shouldDrop, false);
  assert.equal(offRes.reason, 'gate_off');
  assert.equal(offRes.gatePolicy, 'off');
  assert.equal(offRes.minScore, 0.75);
  assert.equal(offRes.profileCount, 1);

  // Reload from disk restores both gatePolicy and minScore
  const reloaded = createSpeakerProfileStore({ storePath, externalExtractor: extractor, backend: 'stub' });
  assert.equal(reloaded.getInfo().gatePolicy, 'off');
  assert.equal(reloaded.getInfo().minScore, 0.75);
  assert.equal(reloaded.getInfo().profileCount, 1);
});

test('multi-profile voiceprints reject a low, narrow lead without assigning a speaker', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stackchan-vp-margin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vec = (score, sign = 1) => [score, sign * Math.sqrt(1 - score ** 2)];
  const store = createSpeakerProfileStore({
    storePath: join(dir, 'voiceprints.json'), minScore: 0.48,
    externalExtractor: makeStubExtractor({ 1: vec(0.505), 2: vec(0.475, -1), 3: [1, 0] }),
  });
  assert.equal((await store.enroll('A', Buffer.from([1]))).ok, true);
  assert.equal((await store.enroll('B', Buffer.from([2]))).ok, true);
  const audio = Buffer.alloc(96_000, 3);
  const match = await store.identify(audio);
  assert.equal(match.reason, 'ambiguous_speaker');
  assert.equal(match.matched, false);
  assert.equal(match.speakerName, '');
  assert.equal(match.shouldDrop, false);
  assert.equal(match.secondBestScore, 0.475);
  assert.equal(match.margin, 0.03);
  assert.equal((await store.identify(audio, { minMargin: 0.02 })).speakerName, 'A');
});

test('below-threshold voiceprints keep their sticky follow-up rules instead of becoming ambiguous', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stackchan-vp-sticky-margin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let time = 20_000;
  const store = createSpeakerProfileStore({
    storePath: join(dir, 'voiceprints.json'), minScore: 0.48, now: () => time, autoAdapt: false,
    externalExtractor: makeStubExtractor({
      1: [1, 0, 0], 2: [0, 1, 0], 3: [0.38, 0.34, Math.sqrt(1 - 0.38 ** 2 - 0.34 ** 2)],
      4: [0.38, 0.36, Math.sqrt(1 - 0.38 ** 2 - 0.36 ** 2)],
    }),
  });
  assert.equal((await store.enroll('A', Buffer.from([1]))).ok, true);
  assert.equal((await store.enroll('B', Buffer.from([2]))).ok, true);
  const stickyKey = 'same-device';
  const short = Buffer.alloc(32_000, 3);
  assert.equal((await store.identify(short)).reason, 'below_threshold');
  assert.equal((await store.identify(Buffer.alloc(96_000, 1), { stickyKey })).speakerName, 'A');
  const tight = await store.identify(Buffer.alloc(32_000, 4), { stickyKey });
  assert.equal(tight.reason, 'below_threshold');
  assert.equal(tight.matched, false);
  const followup = await store.identify(short, { stickyKey });
  assert.equal(followup.reason, 'sticky_followup');
  assert.equal(followup.margin, 0.04);
  assert.equal(followup.speakerName, 'A');
  time += 15_001;
  assert.equal((await store.identify(short, { stickyKey })).reason, 'below_threshold');
});

test('gatewayAsrTurn records lastSpeaker and bounded recentFiltered for voiceprint_drop and noise_filter', async () => {
  const recentFiltered = [];
  const traces = [];
  const warnings = [];
  const spoken = [];
  const recordFiltered = (entry) => {
    recentFiltered.unshift(entry);
    if (recentFiltered.length > 15) recentFiltered.length = 15;
  };
  const lastDiagnostics = {
    lastSttText: '', lastSttAt: null, lastSttBytes: 0, lastVadMethod: '', lastDenoiseMs: null,
    lastNoiseDroppedText: '', lastNoiseDroppedAt: null, lastSpeaker: null,
    lastSttError: null, lastTtsError: null, lastTurnError: null, lastError: '',
  };
  const telemetry = { turns: 0, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, noiseFiltered: 0, continuations: 0, lastTurn: null };

  let nextIdentify = null;
  let nextTranscript = '';
  let identifiedAudio;
  let identifiedOptions;
  const speakerProfiles = {
    getInfo: () => ({ backend: 'stub', minScore: 0.78, gatePolicy: 'enrolled_only', profileCount: 1 }),
    getGatePolicy: () => 'enrolled_only',
    identify: async (audio, options) => {
      identifiedAudio = audio;
      identifiedOptions = options;
      return nextIdentify;
    },
  };
  const speechProvider = {
    configured: true,
    transcribe: async () => ({ text: nextTranscript, provider: 'azure' }),
    recordAsrSuccess: () => {},
  };

  const handleListenStop = createGatewayAsrTurnHandler({
    captureCameraOnListen: false,
    maxKeyframesPerTurn: 1,
    voicePromptHint: false,
    downlinkPacing: false,
    downlinkPrebufferFrames: 1,
    supportsStackChanFrames: () => false,
    stopDeviceVad: () => {},
    abortDeviceAsr: () => {},
    releaseDialogFocus: () => {},
    resumeAutoListening: (device) => { device.listening = true; },
    schedulePostTurn: () => {},
    getDevicePipelineMode: () => 'agent',
    getSpeechProvider: () => 'azure',
    getAsrProvider: () => 'azure',
    getSpeechVoice: () => '',
    setSpeechProvider: () => ({ ok: true }),
    getSpeedPreset: () => '',
    setSpeedPreset: () => ({ ok: true }),
    getVolume: () => 60,
    setVolume: () => ({ ok: true }),
    speechProvider,
    audioCodec: null,
    audioFrontend: { processUtterancePcm16: (pcm) => ({ pcm, latencyMs: 1 }) },
    asrTelemetry: createAsrTelemetryStore(),
    turnTrace: { record: (trace) => traces.push(trace) },
    speakerProfiles,
    speakerGaze: {},
    hardwareCtrl: { setFeedbackState: () => {}, stopPulse: () => {}, getVolume: () => 60 },
    stage: { updateSubtitle: () => {} },
    sessionRouter: { getActiveSession: () => null, parseVoiceCommand: () => ({ matched: false }), listAliases: () => ({}) },
    hubClient: {},
    werewolf: { isActive: () => false },
    unbindWerewolf: () => {},
    clearWerewolfUi: () => {},
    clearStaleWerewolfUi: () => {},
    audioFocus: {},
    visionBuffer: { sampleFrames: () => [] },
    resolveTargetSession: async () => ({ ok: false, error: 'no_session' }),
    speakToDevice: async (_device, text) => {
      spoken.push(text);
      return { spokenSentences: 0, sentPackets: 0, ttsErrors: 0 };
    },
    recordFiltered,
    lastDiagnostics,
    telemetry,
    logger: { info() {}, warn: (line) => warnings.push(line) },
  });

  const makeDevice = () => ({
    id: 'dev-1',
    mode: 'manual',
    listening: true,
    audioFormat: 'pcm',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    audioChunks: [Buffer.alloc(3200, 1)],
    audioBytes: 3200,
    asrSession: null,
    conn: { readyState: 'open', sendJson() {}, sendBinary() {} },
  });

  // 1. Voiceprint drop records lastSpeaker + recentFiltered (voiceprint_drop)
  nextTranscript = '今天天气怎么样';
  nextIdentify = {
    enrolledCount: 1, matched: false, speakerName: '', score: 0.4126,
    minScore: 0.78, rms: 500, shouldDrop: true, reason: 'below_threshold', gatePolicy: 'enrolled_only',
  };
  await handleListenStop(makeDevice(), { type: 'listen', state: 'stop' });

  assert.equal(lastDiagnostics.lastSpeaker.matched, false);
  assert.equal(lastDiagnostics.lastSpeaker.shouldDrop, true);
  assert.equal(lastDiagnostics.lastSpeaker.score, 0.413);
  assert.equal(lastDiagnostics.lastSpeaker.minScore, 0.78);
  assert.equal(lastDiagnostics.lastSpeaker.gatePolicy, 'enrolled_only');
  assert.equal(recentFiltered.length, 1);
  assert.equal(recentFiltered[0].kind, 'voiceprint_drop');
  assert.equal(recentFiltered[0].reason, 'below_threshold');
  assert.equal(recentFiltered[0].transcriptPreview, '今天天气怎么样');

  // 2. Background noise filter records recentFiltered (noise_filter)
  nextTranscript = 'a.';
  nextIdentify = {
    enrolledCount: 1, matched: true, speakerName: 'Owner', score: 0.912,
    minScore: 0.78, rms: 500, shouldDrop: false, reason: 'matched', gatePolicy: 'enrolled_only',
  };
  await handleListenStop(makeDevice(), { type: 'listen', state: 'stop' });

  assert.equal(lastDiagnostics.lastSpeaker.matched, true);
  assert.equal(lastDiagnostics.lastSpeaker.name, 'Owner');
  assert.equal(lastDiagnostics.lastSpeaker.score, 0.912);
  assert.equal(recentFiltered.length, 2);
  assert.equal(recentFiltered[0].kind, 'noise_filter');
  assert.equal(recentFiltered[0].reason, 'background_noise');
  assert.equal(recentFiltered[0].transcriptPreview, 'a.');

  const utterances = [{ startMs: 200, endMs: 2700, text: 'not in diagnostics' }, { startMs: 8700, endMs: 11_700, text: 'neither is this' }];
  const multiSegments = [
    { startMs: 200, endMs: 2700, durationMs: 2500, matched: true, speakerName: 'Owner', score: 0.64, reason: 'matched', text: utterances[0].text },
    { startMs: 8700, endMs: 11_700, durationMs: 3000, matched: true, speakerName: 'Guest', score: 0.59, reason: 'matched' },
  ];
  nextIdentify = {
    matched: true, multiSpeaker: true, score: 0.59, minScore: 0.48, effectiveMinScore: 0.44, reason: 'multi_speaker',
    speakers: multiSegments.map((s) => ({ name: s.speakerName, score: s.score, startMs: s.startMs, endMs: s.endMs, durationMs: s.durationMs, segmentsCount: 1 })),
    segments: multiSegments,
  };
  const longDevice = makeDevice();
  longDevice.audioChunks = [Buffer.alloc(13_000 * 32, 1)];
  longDevice.asrSession = { backend: 'azure', finish: async () => ({ ok: true, text: '请继续对话', utterances }) };
  await handleListenStop(longDevice, { vadReason: 'silence' });
  assert.equal(identifiedAudio.length, 13_000 * 32 + 44);
  assert.equal(identifiedOptions.truncated, false);
  assert.deepEqual(identifiedOptions.utterances, utterances);
  assert.equal(lastDiagnostics.lastSpeaker.multiSpeaker, true);
  assert.equal(lastDiagnostics.lastSpeaker.reason, 'multi_speaker');
  assert.deepEqual(lastDiagnostics.lastSpeaker.speakers.map((s) => s.name), ['Owner', 'Guest']);
  assert.deepEqual(lastDiagnostics.lastSpeaker.segments.map((s) => s.startMs), [200, 8700]);
  assert.doesNotMatch(JSON.stringify(lastDiagnostics.recentSpeakers), /not in diagnostics|请继续对话/);

  nextTranscript = '重启自己';
  const rebootDevice = makeDevice();
  await handleListenStop(rebootDevice, { vadReason: 'silence' });
  assert.match(spoken.at(-1), /只有已登记的家人才能语音重启/);
  assert.ok(!rebootDevice.pendingReboot);

  for (const [ms, text, suspected] of [[3500, '你再给我。', true], [1999, '', false], [2000, '', true], [2500, '开门然后关灯', false]]) {
    nextTranscript = text;
    nextIdentify = { matched: false, shouldDrop: true, reason: 'ambiguous_speaker', secondBestScore: 0.475, margin: 0.03 };
    const device = makeDevice();
    device.audioChunks = [Buffer.alloc(ms * 32, 1)];
    await handleListenStop(device, { vadReason: 'silence' });
    const trace = traces.at(-1);
    assert.equal(trace.audio.durationMs, ms);
    assert.equal(Boolean(trace.audio.suspectedTruncation), suspected);
    assert.equal(trace.audio.vadReason, 'silence');
    if (text) assert.equal(trace.speaker.margin, 0.03);
  }
  for (let i = 0; i < 4; i++) await handleListenStop(makeDevice(), { vadReason: 'silence' });
  assert.equal(lastDiagnostics.recentSpeakers.length, 8);
  assert.equal(lastDiagnostics.recentSpeakers[0], lastDiagnostics.lastSpeaker);
  assert.equal(telemetry.suspectedTruncations, 2);
  assert.equal(warnings.filter((line) => line.includes('suspected_truncation')).length, 2);
  assert.ok(warnings.every((line) => !line.includes('你再给我')));

  for (const [phrase, pending] of [['确认重启', null], ['别重启', { expiresAt: Date.now() - 1 }]]) {
    nextTranscript = phrase;
    nextIdentify = { matched: false, shouldDrop: true, reason: 'below_threshold', gatePolicy: 'enrolled_only' };
    const device = { ...makeDevice(), mode: 'auto', pendingReboot: pending };
    await handleListenStop(device, { type: 'listen', state: 'stop', vadReason: 'silence' });
    assert.equal(recentFiltered[0].kind, 'voiceprint_drop');
    assert.equal(recentFiltered[0].transcriptPreview, phrase);
    assert.equal(device.pendingReboot, null);
    assert.equal(device.listening, true);
  }

  // 3. Ring buffer stays capped at 15 entries
  for (let i = 0; i < 20; i += 1) {
    nextTranscript = `陌生人说话第${i}次`;
    nextIdentify = {
      enrolledCount: 1, matched: false, speakerName: '', score: 0.3,
      minScore: 0.78, rms: 500, shouldDrop: true, reason: 'below_threshold', gatePolicy: 'enrolled_only',
    };
    await handleListenStop(makeDevice(), { type: 'listen', state: 'stop' });
  }
  assert.equal(recentFiltered.length, 15);
  assert.equal(recentFiltered[0].transcriptPreview, '陌生人说话第19次');
});

test('gateway manageVoiceprints, getDiagnostics, and hubDeviceSync manage_voiceprints + heartbeat diagnostics', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'stackchan-vp-sync-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const storePath = join(tmpDir, 'vp.json');
  const seedStore = createSpeakerProfileStore({
    storePath,
    externalExtractor: makeStubExtractor({ 1: [1, 0, 0, 0], 2: [0, 1, 0, 0] }),
    backend: 'stub',
  });
  await seedStore.enroll('Alice', Buffer.from([1]));
  await seedStore.enroll('Bob', Buffer.from([2]));

  const mockCircuit = { volcengine: { open: false, failures: 0 }, azure: { open: false, failures: 0 } };
  const gw = createStackChanGateway({
    lanPresenceProbe: false,
    onnxVoiceprint: false,
    voiceprintStorePath: storePath,
    speechProvider: {
      configured: true,
      getProvider: () => 'auto',
      getAsrProvider: () => 'auto',
      getTtsProvider: () => 'volcengine',
      getVoice: () => '',
      getAsrCircuitStatus: () => mockCircuit,
    },
  });

  // getDiagnostics exposes voiceprints, recentFiltered, asrCircuit
  const diag = gw.getDiagnostics({ logLimit: 5, asrLimit: 5 });
  assert.equal(diag.ok, true);
  assert.equal(diag.voiceprints.profileCount, 2);
  assert.equal(diag.voiceprints.profiles[0].name, 'Alice');
  assert.equal(diag.voiceprints.profiles[0].sampleCount, 1);
  assert.deepEqual(diag.recentFiltered, []);
  assert.deepEqual(diag.asrCircuit, mockCircuit);

  // manageVoiceprints via hubDeviceSync executeCommand
  const postedBodies = [];
  let beatCount = 0;
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-vp',
    deviceId: 'stackchan-vp-test',
    gateway: gw,
    fetchImpl: async (_url, init) => {
      beatCount += 1;
      postedBodies.push(JSON.parse(init.body));
      if (beatCount === 1) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ok: true,
              commands: [
                { commandId: 'cmd_vp_list', action: 'manage_voiceprints', payload: { action: 'list' } },
                { commandId: 'cmd_vp_policy', action: 'manage_voiceprints', payload: { action: 'set_policy', gatePolicy: 'off' } },
                { commandId: 'cmd_vp_score', action: 'manage_voiceprints', payload: { action: 'set_min_score', minScore: 0.65 } },
                { commandId: 'cmd_vp_del', action: 'manage_voiceprints', payload: { action: 'delete', name: 'Alice' } },
                { commandId: 'cmd_vp_clear', action: 'manage_voiceprints', payload: { action: 'clear' } },
              ],
            };
          },
        };
      }
      return { ok: true, status: 200, async json() { return { ok: true, commands: [] }; } };
    },
  });

  await sync.beat();
  await new Promise((r) => setTimeout(r, 30));

  assert.ok(postedBodies.length >= 2);
  // First heartbeat includes voiceprints, asrCircuit, recentFiltered in diagnostics
  assert.equal(postedBodies[0].diagnostics.voiceprints.profileCount, 2);
  assert.deepEqual(postedBodies[0].diagnostics.asrCircuit, mockCircuit);
  assert.deepEqual(postedBodies[0].diagnostics.recentFiltered, []);

  // Followup heartbeat carries command results for all 5 manage_voiceprints actions
  const cmdResults = postedBodies[1].commandResults;
  assert.equal(cmdResults.length, 5);
  assert.equal(cmdResults[0].commandId, 'cmd_vp_list');
  assert.equal(cmdResults[0].ok, true);
  assert.equal(cmdResults[0].voiceprints.profileCount, 2);

  assert.equal(cmdResults[1].commandId, 'cmd_vp_policy');
  assert.equal(cmdResults[1].ok, true);
  assert.equal(cmdResults[1].voiceprints.gatePolicy, 'off');

  assert.equal(cmdResults[2].commandId, 'cmd_vp_score');
  assert.equal(cmdResults[2].ok, true);
  assert.equal(cmdResults[2].voiceprints.minScore, 0.65);

  assert.equal(cmdResults[3].commandId, 'cmd_vp_del');
  assert.equal(cmdResults[3].ok, true);
  assert.equal(cmdResults[3].voiceprints.profileCount, 1);
  assert.equal(cmdResults[3].voiceprints.profiles[0].name, 'Bob');

  assert.equal(cmdResults[4].commandId, 'cmd_vp_clear');
  assert.equal(cmdResults[4].ok, true);
  assert.equal(cmdResults[4].voiceprints.profileCount, 0);
});

test('gateway manageVoiceprints rename keeps the enrolled voice identity and persists', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'stackchan-vp-rename-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const storePath = join(tmpDir, 'vp.json');
  const seedStore = createSpeakerProfileStore({
    storePath,
    externalExtractor: makeStubExtractor({ 1: [1, 0, 0, 0], 2: [0, 1, 0, 0] }),
    backend: 'stub',
  });
  const enrolled = await seedStore.enroll('爪咪', Buffer.from([1]));
  await seedStore.enroll('爸爸', Buffer.from([2]));

  const gw = createStackChanGateway({
    lanPresenceProbe: false,
    onnxVoiceprint: false,
    voiceprintStorePath: storePath,
    speechProvider: {
      configured: true,
      getProvider: () => 'auto',
      getAsrProvider: () => 'auto',
      getTtsProvider: () => 'volcengine',
      getVoice: () => '',
      getAsrCircuitStatus: () => ({ volcengine: { open: false, failures: 0 }, azure: { open: false, failures: 0 } }),
    },
  });

  const renamed = gw.manageVoiceprints({ action: 'rename', name: '爪咪', newName: '转咪' });
  assert.equal(renamed.ok, true);
  assert.equal(renamed.voiceprints.profileCount, 2);
  const renamedProfile = renamed.voiceprints.profiles.find((p) => p.name === '转咪');
  assert.ok(renamedProfile);
  assert.equal(renamedProfile.id, enrolled.profile.id);

  // Duplicate target and unknown source fail without changing the store.
  assert.equal(gw.manageVoiceprints({ action: 'rename', name: '转咪', newName: '爸爸' }).ok, false);
  assert.equal(gw.manageVoiceprints({ action: 'rename', name: '不存在', newName: '小智' }).ok, false);
  assert.equal(gw.manageVoiceprints({ action: 'rename', name: '转咪', newName: '' }).ok, false);
  assert.equal(gw.getDiagnostics({ logLimit: 1, asrLimit: 1 }).voiceprints.profiles.some((p) => p.name === '转咪'), true);

  // A fresh gateway reloads the renamed profile from the same store.
  const reloaded = createStackChanGateway({
    lanPresenceProbe: false,
    onnxVoiceprint: false,
    voiceprintStorePath: storePath,
    speechProvider: {
      configured: true,
      getProvider: () => 'auto',
      getAsrProvider: () => 'auto',
      getTtsProvider: () => 'volcengine',
      getVoice: () => '',
      getAsrCircuitStatus: () => ({ volcengine: { open: false, failures: 0 }, azure: { open: false, failures: 0 } }),
    },
  });
  assert.equal(reloaded.getDiagnostics({ logLimit: 1, asrLimit: 1 }).voiceprints.profiles.some((p) => p.name === '转咪'), true);
});

test('gateway manageVoiceprints merge and hubDeviceSync execute merge, sum samples, and persist', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wah-vp-gw-merge-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const storePath = join(tmpDir, 'vp.json');
  const seedStore = createSpeakerProfileStore({
    storePath,
    externalExtractor: makeStubExtractor({ 1: [1, 0, 0, 0], 2: [0, 1, 0, 0], 3: [0, 0, 1, 0] }),
    backend: 'stub',
  });
  const target = await seedStore.enroll('转咪的爸爸', Buffer.from([1]));
  await seedStore.enroll('转咪的爸爸', Buffer.from([1]));
  await seedStore.enroll('转咪的爸爸', Buffer.from([1]));
  await seedStore.enroll('转迷的爸爸', Buffer.from([2]));
  await seedStore.enroll('转咪的爸', Buffer.from([3]));

  const makeSpeechStub = () => ({
    configured: true,
    getProvider: () => 'auto',
    getAsrProvider: () => 'auto',
    getTtsProvider: () => 'volcengine',
    getVoice: () => '',
    getAsrCircuitStatus: () => ({ volcengine: { open: false, failures: 0 }, azure: { open: false, failures: 0 } }),
  });

  const gw = createStackChanGateway({
    lanPresenceProbe: false,
    onnxVoiceprint: false,
    voiceprintStorePath: storePath,
    speechProvider: makeSpeechStub(),
  });

  // Invalid merge attempts fail cleanly without mutating profiles
  assert.equal(gw.manageVoiceprints({ action: 'merge', source: '转咪的爸爸', target: '转咪的爸爸' }).ok, false);
  assert.equal(gw.manageVoiceprints({ action: 'merge', source: '不存在', target: '转咪的爸爸' }).ok, false);
  assert.equal(gw.manageVoiceprints({ action: 'merge', source: 123, target: '转咪的爸爸' }).ok, false);
  assert.equal(gw.getDiagnostics({ logLimit: 1, asrLimit: 1 }).voiceprints.profileCount, 3);

  // Direct gateway manageVoiceprints merge
  const merged = gw.manageVoiceprints({ action: 'merge', source: '转迷的爸爸', target: '转咪的爸爸' });
  assert.equal(merged.ok, true);
  assert.equal(merged.merged, true);
  assert.equal(merged.voiceprints.profileCount, 2);
  const dad = merged.voiceprints.profiles.find((p) => p.name === '转咪的爸爸');
  assert.ok(dad);
  assert.equal(dad.id, target.profile.id);
  assert.equal(dad.sampleCount, 4);

  // Merge second duplicate via hubDeviceSync command dispatch
  const postedBodies = [];
  let beatCount = 0;
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-vp-merge',
    deviceId: 'stackchan-vp-merge',
    gateway: gw,
    fetchImpl: async (_url, init) => {
      beatCount += 1;
      postedBodies.push(JSON.parse(init.body));
      if (beatCount === 1) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ok: true,
              commands: [
                { commandId: 'cmd_vp_merge', action: 'manage_voiceprints', payload: { action: 'merge', source: '转咪的爸', target: '转咪的爸爸' } },
              ],
            };
          },
        };
      }
      return { ok: true, status: 200, async json() { return { ok: true, commands: [] }; } };
    },
  });
  await sync.beat();
  await new Promise((r) => setTimeout(r, 30));

  assert.ok(postedBodies.length >= 2);
  const cmdRes = postedBodies[1].commandResults.find((c) => c.commandId === 'cmd_vp_merge');
  assert.ok(cmdRes);
  assert.equal(cmdRes.ok, true);
  assert.equal(cmdRes.voiceprints.profileCount, 1);
  assert.equal(cmdRes.voiceprints.profiles[0].id, target.profile.id);
  assert.equal(cmdRes.voiceprints.profiles[0].sampleCount, 5);

  // Cold reload confirms persisted merged state
  const reloaded = createStackChanGateway({
    lanPresenceProbe: false,
    onnxVoiceprint: false,
    voiceprintStorePath: storePath,
    speechProvider: makeSpeechStub(),
  });
  const diag = reloaded.getDiagnostics({ logLimit: 1, asrLimit: 1 });
  assert.equal(diag.voiceprints.profileCount, 1);
  assert.equal(diag.voiceprints.profiles[0].id, target.profile.id);
  assert.equal(diag.voiceprints.profiles[0].name, '转咪的爸爸');
  assert.equal(diag.voiceprints.profiles[0].sampleCount, 5);
});

test('HTTP POST /control/voiceprints supports action merge and rejects invalid merge requests', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wah-vp-http-merge-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const storePath = join(tmpDir, 'vp.json');
  const speakerProfiles = createSpeakerProfileStore({
    storePath,
    externalExtractor: makeStubExtractor({ 1: [1, 0, 0, 0], 2: [0, 1, 0, 0] }),
    backend: 'stub',
  });
  const target = await speakerProfiles.enroll('转咪的爸爸', Buffer.from([1]));
  await speakerProfiles.enroll('转咪的爸爸', Buffer.from([1]));
  await speakerProfiles.enroll('转迷的爸爸', Buffer.from([2]));

  const handler = createGatewayHttpHandler({
    speakerProfiles,
    checkControlAuth: () => true,
    getStatus: () => ({ ok: true }),
    getDiagnostics: () => ({ ok: true }),
    sessionRouter: { listAliases: () => ({}) },
    stage: { getState: () => ({}), getStageToken: () => '' },
    werewolf: { getState: () => ({}) },
    devices: new Map(),
    logger: { info() {}, warn() {} },
  });

  async function postVoiceprints(bodyObj) {
    const req = new EventEmitter();
    req.method = 'POST';
    req.url = '/control/voiceprints';
    req.headers = { host: '127.0.0.1:18790', 'content-type': 'application/json' };
    req.socket = { remoteAddress: '127.0.0.1' };
    const payload = Buffer.from(JSON.stringify(bodyObj));
    let statusCode = 0;
    let raw = '';
    const res = {
      writeHead(code) { statusCode = code; },
      end(chunk = '') { raw += String(chunk); },
    };
    const done = handler(req, res);
    queueMicrotask(() => {
      req.emit('data', payload);
      req.emit('end');
    });
    await done;
    return { statusCode, json: JSON.parse(raw) };
  }

  // Merge duplicate into existing target -> 200
  const okMerge = await postVoiceprints({ action: 'merge', source: '转迷的爸爸', target: '转咪的爸爸' });
  assert.equal(okMerge.statusCode, 200);
  assert.equal(okMerge.json.ok, true);
  assert.equal(okMerge.json.merged, true);
  assert.equal(okMerge.json.profiles.length, 1);
  assert.equal(okMerge.json.profiles[0].id, target.profile.id);
  assert.equal(okMerge.json.profiles[0].samples, 3);

  // Self-merge and missing source -> 400 with zero state change
  const selfMerge = await postVoiceprints({ action: 'merge', source: '转咪的爸爸', target: '转咪的爸爸' });
  assert.equal(selfMerge.statusCode, 400);
  assert.equal(selfMerge.json.ok, false);
  assert.equal(selfMerge.json.profiles.length, 1);

  const missingSrc = await postVoiceprints({ action: 'merge', source: '不存在', target: '转咪的爸爸' });
  assert.equal(missingSrc.statusCode, 400);
  assert.equal(missingSrc.json.ok, false);

  // Merge to new non-existent target name -> 200 rename-via-merge
  const renameMerge = await postVoiceprints({ action: 'merge', name: '转咪的爸爸', newName: '爸爸' });
  assert.equal(renameMerge.statusCode, 200);
  assert.equal(renameMerge.json.ok, true);
  assert.equal(renameMerge.json.renamed, true);
  assert.equal(renameMerge.json.profiles[0].id, target.profile.id);
  assert.equal(renameMerge.json.profiles[0].name, '爸爸');
  assert.equal(renameMerge.json.profiles[0].samples, 3);
});
