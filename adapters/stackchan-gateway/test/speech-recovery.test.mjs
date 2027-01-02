import test from 'node:test';
import assert from 'node:assert/strict';
import { applyHighpassPcm16 } from '../src/audioFrontend.mjs';
import { createAsrTelemetryStore } from '../src/asrTelemetry.mjs';
import { createGatewayAsrTurnHandler } from '../src/gatewayAsrTurn.mjs';
import { createSpeakerProfileStore } from '../src/speakerProfile.mjs';
import { isEmptyStreamSilence } from '../src/speechErrors.mjs';

const pcm = Buffer.alloc(1500 * 32);
for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.round(800 * Math.sin(i / 10)) + 300, i);
const filtered = applyHighpassPcm16(pcm, { cutoffHz: 120 });
const metrics = { rawAudioDurationMs: 1500, rawRmsDb: -34, denoiseMode: 'online' };

async function turn({
  backend = 'volcengine', mode = 'auto', result = { ok: false, reason: 'empty', metrics },
  restText = '测试语音', configured = true, tripped = false, invalidOpus = false,
  speakerProfiles, denoised = true, inputPcm = pcm, neuralBytes = inputPcm.length,
} = {}) {
  const store = createAsrTelemetryStore();
  const rest = [], spoken = [], logs = [], successes = [];
  let neuralCalls = 0;
  const handle = createGatewayAsrTurnHandler({
    asrTelemetry: store, getAsrProvider: () => mode, speakerProfiles,
    speechProvider: {
      configured, getAsrCircuitState: () => ({ providers: { azure: { tripped } } }),
      recordAsrSuccess: (provider) => successes.push(provider),
      transcribe: async (wav, opts) => {
        rest.push({ wav, provider: opts.provider });
        return { text: restText, provider: 'azure' };
      },
    },
    audioCodec: { decodeOpusToPcm16: async () => Buffer.alloc(0) },
    audioFrontend: {
      preprocessChunkPcm16: (input, opts) => applyHighpassPcm16(input, { ...opts, cutoffHz: 120 }),
      processUtterancePcm16() {
        neuralCalls++;
        return { pcm: denoised ? Buffer.alloc(neuralBytes) : filtered, denoised };
      },
    },
    getDevicePipelineMode: () => speakerProfiles ? 'agent' : 'stt_only',
    stopDeviceVad() {}, releaseDialogFocus() {}, schedulePostTurn() {},
    hardwareCtrl: { setFeedbackState() {}, stopPulse() {} }, stage: { updateSubtitle() {} },
    werewolf: { isActive: () => false }, sessionRouter: { getActiveSession: () => null },
    speakToDevice: async (_, text) => spoken.push(text),
    logger: { info: (...args) => logs.push(args), warn: (...args) => logs.push(args) },
    lastDiagnostics: {}, telemetry: { sttErrors: 0 },
  });
  await handle({
    id: 'fixture', mode: 'manual', listening: true, conn: { readyState: 'open', sendJson() {} },
    audioFormat: invalidOpus ? 'opus' : 'pcm', audioSampleRate: 16000, audioChunks: [inputPcm],
    asrSession: { backend, finish: async () => result, abort() {} },
  }, {});
  return { rest, spoken, logs, successes, neuralCalls, summary: store.getSummary() };
}

test('enrollment retries only insufficient neural audio once, not rejected identities or high-pass input', async () => {
  for (const [error, denoised, retry, reply] of [
    ['insufficient_voiced_audio', true, '', /已记住/],
    ['insufficient_voiced_audio', true, 'speaker_mismatch', /不匹配/],
    ['insufficient_voiced_audio', true, 'insufficient_voiced_audio', /音量偏低/],
    ['insufficient_voiced_audio', false, null, /音量偏低/],
    ['mixed_speakers', true, null, /多人/],
    ['Unbind the owner before re-enrollment.', true, null, /解绑/],
  ]) {
    const attempts = [];
    const { spoken, logs, neuralCalls } = await turn({
      result: { ok: true, text: '录入声纹测试标记', metrics }, denoised,
      speakerProfiles: { async enroll(_name, wav) {
        attempts.push(wav);
        const reason = attempts.length === 1 ? error : retry;
        return reason ? { ok: false, error: reason, rms: 10 } : { ok: true };
      } },
    });
    assert.equal(attempts.length, retry === null ? 1 : 2);
    assert.equal(neuralCalls, 1);
    assert.match(spoken[0], reply);
    if (retry !== null) {
      assert.deepEqual(attempts[0].subarray(44), Buffer.alloc(pcm.length));
      assert.deepEqual(attempts[1].subarray(44), filtered);
      assert.match(JSON.stringify(logs), /insufficient_voiced_audio/);
      assert.doesNotMatch(JSON.stringify(logs), /测试标记/);
    }
  }
});

test('a cropped neural tail cannot hide an overlong enrollment recording', async () => {
  const speakerProfiles = createSpeakerProfileStore({
    externalExtractor: async () => ({ ok: true, embedding: [1, 0], rms: 600, voicedFrames: 16 }),
  });
  const { spoken } = await turn({
    result: { ok: true, text: '录入声纹测试标记', metrics }, speakerProfiles,
    inputPcm: Buffer.alloc(12001 * 32, 4), neuralBytes: 12000 * 32,
  });
  assert.match(spoken[0], /超过.*12/);
  assert.equal(speakerProfiles.getInfo().profileCount, 0);
});

test('empty voiced streams use one configured high-pass REST request, preserving stream evidence', async () => {
  for (const [backend, mode, reason, evidence] of [
    ['volcengine', 'auto', 'empty', metrics],
    ['azure', 'azure', 'no_final_phrase', { ...metrics, rawAudioDurationMs: 30000 }],
    ['volcengine', 'auto', 'empty_transcript', { ...metrics, rawAudioDurationMs: 400, denoiseDegraded: 'over_attenuated' }],
  ]) {
    const result = { ok: reason === 'empty_transcript', text: ' ', reason, metrics: evidence };
    assert.equal(isEmptyStreamSilence(result), false);
    const { rest, neuralCalls, summary, successes } = await turn({ backend, mode, result });
    assert.equal(rest.length, 1);
    assert.equal(rest[0].provider, 'azure');
    assert.deepEqual(rest[0].wav.subarray(44), filtered);
    assert.equal(neuralCalls, 0);
    assert.deepEqual(successes, ['azure']);
    assert.equal(summary.lastAsr.streamingDenoise.rawRmsDb, evidence.rawRmsDb);
    assert.equal(summary.lastAsr.fallbackReason, reason);
    assert.deepEqual([summary.ok, summary.fallbacks, summary.emptyCount, summary.suspectedEmptyCount], [1, 1, 0, 1]);
  }
});

test('unrecovered voiced empties are not successes; unavailable, duplicate or undecodable fallback is skipped', async () => {
  for (const options of [
    { restText: '' }, { tripped: true }, { configured: false }, { mode: 'volcengine' }, { invalidOpus: true },
    { result: { ok: false, reason: 'empty', metrics: { ...metrics, fallbackUsed: true } } },
  ]) {
    const { rest, summary, successes } = await turn(options);
    assert.equal(rest.length, options.restText === '' ? 1 : 0);
    assert.deepEqual(successes, []);
    assert.deepEqual([summary.failed, summary.emptyCount, summary.suspectedEmptyCount], [1, 0, 1]);
  }
});

test('a cached voiceprint WAV does not replace recovery PCM or change identification input', async () => {
  let identified;
  const { rest, neuralCalls, summary } = await turn({
    speakerProfiles: { identify: async (wav) => { identified = wav; return null; } },
    restText: '',
  });
  assert.equal(neuralCalls, 1);
  assert.deepEqual(identified.subarray(44), Buffer.alloc(pcm.length));
  assert.deepEqual(rest[0].wav.subarray(44), filtered);
  assert.equal(summary.failed, 1);
});

test('short or quiet empty streams stay silent and do not use REST', async () => {
  for (const evidence of [{ ...metrics, rawAudioDurationMs: 1499 }, { ...metrics, rawRmsDb: -65 }, { audioDurationMs: 3000 }]) {
    const result = { ok: false, reason: 'no_final_phrase', metrics: evidence };
    assert.equal(isEmptyStreamSilence(result), true);
    const { rest, summary, spoken } = await turn({ result });
    assert.deepEqual([rest.length, spoken.length, summary.emptyCount, summary.failed], [0, 0, 1, 0]);
  }
});
