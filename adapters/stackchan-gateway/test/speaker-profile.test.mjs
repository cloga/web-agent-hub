import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_VOICEPRINT_MIN_SCORE,
  DEFAULT_VOICEPRINT_MIN_RMS,
  cosineSimilarity,
  extractSpectralVoiceprint,
  createSpeakerProfileStore,
} from '../src/speakerProfile.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SAMPLE_RATE = 16000;

/**
 * Generate a synthetic voiced 16kHz mono signed 16-bit LE PCM signal with
 * harmonic series shaped by Gaussian formant peaks.
 */
function synthesizeVoicePcm({
  f0,
  formants,
  durationMs = 600,
  amplitude = 9000,
  phaseOffset = 0,
  sampleRate = SAMPLE_RATE,
}) {
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const buf = Buffer.alloc(numSamples * 2);
  const maxHarmonic = Math.floor((sampleRate * 0.44) / f0);

  const weights = [];
  let weightSum = 0;
  for (let h = 1; h <= maxHarmonic; h += 1) {
    const freq = f0 * h;
    let gain = 0.05 / h;
    for (const { center, bw, peak } of formants) {
      const diff = (freq - center) / bw;
      gain += peak * Math.exp(-0.5 * diff * diff);
    }
    weights.push({ freq, gain });
    weightSum += gain;
  }

  for (let i = 0; i < numSamples; i += 1) {
    const t = i / sampleRate;
    const envelope = 0.75 + 0.25 * Math.sin(2 * Math.PI * 4.5 * t + phaseOffset);
    let sample = 0;
    for (let k = 0; k < weights.length; k += 1) {
      const { freq, gain } = weights[k];
      sample += (gain / weightSum) * Math.sin(2 * Math.PI * freq * t + phaseOffset * (k + 1) * 0.37);
    }
    const clamped = Math.max(-32767, Math.min(32767, Math.round(sample * amplitude * envelope)));
    buf.writeInt16LE(clamped, i * 2);
  }
  return buf;
}

function wrapWav44(pcmBuffer, sampleRate = SAMPLE_RATE) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
}

const VOICE_A_FORMANTS = [
  { center: 480, bw: 110, peak: 1.4 },
  { center: 1350, bw: 160, peak: 1.0 },
  { center: 2450, bw: 200, peak: 0.6 },
];

const VOICE_B_FORMANTS = [
  { center: 950, bw: 140, peak: 1.3 },
  { center: 2650, bw: 220, peak: 1.2 },
  { center: 4300, bw: 300, peak: 0.9 },
];

function makeVoiceA(opts = {}) {
  return synthesizeVoicePcm({ f0: 140, formants: VOICE_A_FORMANTS, ...opts });
}

function makeVoiceB(opts = {}) {
  return synthesizeVoicePcm({ f0: 310, formants: VOICE_B_FORMANTS, ...opts });
}

test('cosineSimilarity handles normal, edge, and invalid vectors', () => {
  assert.equal(cosineSimilarity([1, 0, 0], [1, 0, 0]), 1);
  assert.equal(cosineSimilarity([1, 0, 0], [0, 1, 0]), 0);
  assert.equal(cosineSimilarity([1, 0, 0], [-1, 0, 0]), -1);
  assert.equal(cosineSimilarity([1, 2], [1, 2, 3]), 0);
  assert.equal(cosineSimilarity([], []), 0);
  assert.equal(cosineSimilarity([0, 0], [1, 2]), 0);
  assert.equal(cosineSimilarity(null, [1]), 0);
});

test('extractSpectralVoiceprint distinguishes voices, is volume-invariant, strips WAV header, and rejects silence', () => {
  const voiceA1 = makeVoiceA({ durationMs: 650, amplitude: 9000, phaseOffset: 0 });
  const voiceA2 = makeVoiceA({ f0: 144, durationMs: 700, amplitude: 4500, phaseOffset: 1.7 });
  const voiceB1 = makeVoiceB({ durationMs: 650, amplitude: 9000, phaseOffset: 0.4 });

  const t0 = performance.now();
  const resA1 = extractSpectralVoiceprint(voiceA1);
  const elapsedMs = performance.now() - t0;
  const resA2 = extractSpectralVoiceprint(voiceA2);
  const resB1 = extractSpectralVoiceprint(voiceB1);
  const resA1Wav = extractSpectralVoiceprint(wrapWav44(voiceA1));

  assert.equal(resA1.ok, true);
  assert.equal(resA1.embedding.length, 32);
  assert.ok(resA1.rms >= DEFAULT_VOICEPRINT_MIN_RMS);
  assert.ok(resA1.voicedFrames >= 4);
  assert.ok(elapsedMs < 500, `expected fast extraction, took ${elapsedMs.toFixed(2)}ms`);

  const sameVoiceSim = cosineSimilarity(resA1.embedding, resA2.embedding);
  const diffVoiceSim = cosineSimilarity(resA1.embedding, resB1.embedding);
  const wavSim = cosineSimilarity(resA1.embedding, resA1Wav.embedding);

  assert.ok(sameVoiceSim > 0.92, `expected same-voice similarity > 0.92, got ${sameVoiceSim.toFixed(4)}`);
  assert.ok(diffVoiceSim < DEFAULT_VOICEPRINT_MIN_SCORE, `expected diff-voice similarity < ${DEFAULT_VOICEPRINT_MIN_SCORE}, got ${diffVoiceSim.toFixed(4)}`);
  assert.ok(sameVoiceSim - diffVoiceSim > 0.25, `expected clear separation, same=${sameVoiceSim.toFixed(3)} diff=${diffVoiceSim.toFixed(3)}`);
  assert.ok(wavSim > 0.999, `expected WAV header stripping to match raw PCM, got ${wavSim}`);

  const silence = Buffer.alloc(SAMPLE_RATE * 2); // 1s pure silence
  const resSilence = extractSpectralVoiceprint(silence);
  assert.equal(resSilence.ok, false);
  assert.equal(resSilence.embedding, null);
  assert.equal(resSilence.voicedFrames, 0);
  assert.equal(resSilence.rms, 0);

  const tooShort = makeVoiceA({ durationMs: 30 });
  const resShort = extractSpectralVoiceprint(tooShort);
  assert.equal(resShort.ok, false);
  assert.equal(resShort.embedding, null);
});

test('createSpeakerProfileStore enroll, identify, low-RMS, and enrolled_only gatePolicy', async () => {
  const store = createSpeakerProfileStore({ gatePolicy: 'enrolled_only' });
  const voiceA1 = makeVoiceA({ phaseOffset: 0 });
  const voiceA2 = makeVoiceA({ f0: 143, phaseOffset: 1.2 });
  const voiceB1 = makeVoiceB({ phaseOffset: 0.3 });
  const quietVoiceA = makeVoiceA({ amplitude: 60 }); // below DEFAULT_VOICEPRINT_MIN_RMS

  // No profiles enrolled -> never drop even in enrolled_only mode
  const emptyId = await store.identify(voiceB1);
  assert.deepEqual(emptyId, {
    enrolledCount: 0,
    matched: false,
    speakerName: '',
    score: 0,
    rms: 0,
    shouldDrop: false,
    reason: 'no_profiles',
  });

  // Name validation
  assert.equal((await store.enroll('   ', voiceA1)).ok, false);
  assert.equal((await store.enroll('a'.repeat(33), voiceA1)).ok, false);
  assert.equal((await store.enroll('Alice', Buffer.alloc(16000))).ok, false);

  // Enroll Alice and update running average case-insensitively
  const e1 = await store.enroll('Alice', voiceA1);
  assert.equal(e1.ok, true);
  assert.equal(e1.profile.name, 'Alice');
  assert.equal(e1.profile.samples, 1);
  assert.equal('embedding' in e1.profile, false);

  const e2 = await store.enroll('alice', voiceA2);
  assert.equal(e2.ok, true);
  assert.equal(e2.profile.samples, 2);
  assert.equal(store.listProfiles().length, 1);
  assert.equal('embedding' in store.listProfiles()[0], false);

  // Match Alice
  const matchA = await store.identify(makeVoiceA({ f0: 142, phaseOffset: 2.1 }));
  assert.equal(matchA.enrolledCount, 1);
  assert.equal(matchA.matched, true);
  assert.equal(matchA.speakerName, 'alice');
  assert.ok(matchA.score >= DEFAULT_VOICEPRINT_MIN_SCORE);
  assert.equal(matchA.shouldDrop, false);
  assert.equal(matchA.reason, 'matched');

  // Unrecognized Voice B dropped under enrolled_only
  const mismatchB = await store.identify(voiceB1);
  assert.equal(mismatchB.matched, false);
  assert.equal(mismatchB.speakerName, '');
  assert.equal(mismatchB.shouldDrop, true);
  assert.equal(mismatchB.reason, 'below_threshold');

  // Low-RMS audio dropped under enrolled_only with low_rms reason
  const lowRmsRes = await store.identify(quietVoiceA);
  assert.equal(lowRmsRes.matched, false);
  assert.equal(lowRmsRes.shouldDrop, true);
  assert.equal(lowRmsRes.reason, 'low_rms');
  assert.ok(lowRmsRes.rms < DEFAULT_VOICEPRINT_MIN_RMS);

  // Switch to tag policy -> unrecognized voice is NOT dropped
  assert.equal(store.getGatePolicy(), 'enrolled_only');
  store.setGatePolicy('tag');
  assert.equal(store.getGatePolicy(), 'tag');
  assert.throws(() => store.setGatePolicy('invalid_policy'));

  const tagB = await store.identify(voiceB1);
  assert.equal(tagB.matched, false);
  assert.equal(tagB.shouldDrop, false);
  assert.equal(tagB.reason, 'below_threshold');
});

test('createSpeakerProfileStore persists atomically to JSON, reloads, deletes, and clears', async (t) => {
  const tmpDir = join(__dirname, `.tmp-speaker-profile-${process.pid}-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true });
  t.after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const storePath = join(tmpDir, 'profiles.json');
  const voiceA = makeVoiceA();
  const voiceB = makeVoiceB();

  const store1 = createSpeakerProfileStore({ storePath, gatePolicy: 'tag' });
  const enrolledA = await store1.enroll('Alice', voiceA);
  const enrolledB = await store1.enroll('Bob', voiceB);
  store1.setGatePolicy('enrolled_only');
  assert.equal(enrolledA.ok, true);
  assert.equal(enrolledB.ok, true);
  assert.equal(existsSync(storePath), true);
  assert.equal(existsSync(`${storePath}.tmp`), false);

  // Reload from disk in a fresh store instance (should restore persisted enrolled_only policy)
  const store2 = createSpeakerProfileStore({ storePath });
  assert.equal(store2.listProfiles().length, 2);
  assert.equal(store2.getGatePolicy(), 'enrolled_only');

  const idA = await store2.identify(makeVoiceA({ phaseOffset: 0.9 }));
  const idB = await store2.identify(makeVoiceB({ phaseOffset: 1.5 }));
  assert.equal(idA.matched, true);
  assert.equal(idA.speakerName, 'Alice');
  assert.equal(idB.matched, true);
  assert.equal(idB.speakerName, 'Bob');

  // Delete by name (case-insensitive) and by id
  const delMissing = store2.deleteProfile('NonExistent');
  assert.deepEqual(delMissing, { ok: true, removed: false });

  const delAlice = store2.deleteProfile('ALICE');
  assert.deepEqual(delAlice, { ok: true, removed: true });
  assert.equal(store2.listProfiles().length, 1);

  const delBob = store2.deleteProfile(enrolledB.profile.id);
  assert.deepEqual(delBob, { ok: true, removed: true });
  assert.equal(store2.listProfiles().length, 0);

  // Re-enroll and test clearProfiles + persistence
  await store2.enroll('Alice', voiceA);
  await store2.enroll('Bob', voiceB);
  const cleared = store2.clearProfiles();
  assert.deepEqual(cleared, { ok: true, count: 2 });
  assert.equal(store2.listProfiles().length, 0);

  const store3 = createSpeakerProfileStore({ storePath });
  assert.equal(store3.listProfiles().length, 0);
});

test('createSpeakerProfileStore renames a profile without re-enrolling and persists the new name', async (t) => {
  const tmpDir = join(__dirname, `.tmp-speaker-rename-${process.pid}-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true });
  t.after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const storePath = join(tmpDir, 'profiles.json');
  const store = createSpeakerProfileStore({ storePath, gatePolicy: 'enrolled_only' });
  const enrolledA = await store.enroll('爪咪', makeVoiceA());
  const enrolledB = await store.enroll('爸爸', makeVoiceB());
  assert.equal(enrolledA.ok, true);
  assert.equal(enrolledB.ok, true);
  const originalId = enrolledA.profile.id;

  const renamed = store.renameProfile('爪咪', '转咪');
  assert.equal(renamed.ok, true);
  assert.equal(renamed.profile.name, '转咪');
  assert.equal(renamed.profile.id, originalId);
  assert.equal(renamed.previousName, '爪咪');

  // The embedding must stay intact, so the same voice still identifies as the renamed profile.
  const matched = await store.identify(makeVoiceA({ phaseOffset: 0.9 }));
  assert.equal(matched.matched, true);
  assert.equal(matched.speakerName, '转咪');

  // Rename by id as well as by name.
  const renamedById = store.renameProfile(enrolledB.profile.id, '爸爸（新）');
  assert.equal(renamedById.ok, true);
  assert.equal(renamedById.profile.name, '爸爸（新）');

  // Invalid targets, duplicate names, and invalid names are rejected.
  assert.equal(store.renameProfile('不存在', '小智').ok, false);
  assert.equal(store.renameProfile('转咪', '爸爸（新）').ok, false);
  assert.equal(store.renameProfile('转咪', '').ok, false);
  assert.equal(store.renameProfile('转咪', 'a'.repeat(33)).ok, false);

  const reloaded = createSpeakerProfileStore({ storePath });
  assert.equal(reloaded.listProfiles().find((p) => p.id === originalId)?.name, '转咪');
});

test('createSpeakerProfileStore supports externalExtractor and enforces 20-profile cap', async () => {
  let calls = 0;
  const store = createSpeakerProfileStore({
    externalExtractor: async (buf) => {
      calls += 1;
      const idx = buf[0] % 4;
      const emb = [0, 0, 0, 0];
      emb[idx] = 1;
      return { ok: true, embedding: emb, rms: 500, voicedFrames: 10 };
    },
  });

  for (let i = 0; i < 20; i += 1) {
    const res = await store.enroll(`User${i}`, Buffer.from([i]));
    assert.equal(res.ok, true);
  }
  const overCap = await store.enroll('User20', Buffer.from([1]));
  assert.equal(overCap.ok, false);
  assert.equal(store.listProfiles().length, 20);
  assert.equal(calls, 21);
});

test('loadConfigFromEnv defaults voiceprintStorePath to ~/.web-agent-hub/stackchan-voiceprints.json and supports opt-out (#1212)', () => {
  const defCfg = loadConfigFromEnv({});
  assert.ok(defCfg.voiceprintStorePath.endsWith('stackchan-voiceprints.json'), `expected default store path, got ${defCfg.voiceprintStorePath}`);
  assert.equal(loadConfigFromEnv({ STACKCHAN_VOICEPRINT_PATH: '/tmp/custom-vp.json' }).voiceprintStorePath, '/tmp/custom-vp.json');
  for (const off of ['0', 'false', 'off', 'none', 'no', ' OFF ']) {
    assert.equal(loadConfigFromEnv({ STACKCHAN_VOICEPRINT_PATH: off }).voiceprintStorePath, '');
  }
});

test('createSpeakerProfileStore preserves persisted gatePolicy and minScore across restart even when env default gatePolicy is provided (#1212)', async (t) => {
  const tmpDir = join(__dirname, `.tmp-speaker-profile-persist-${process.pid}-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true });
  t.after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });
  const storePath = join(tmpDir, 'stackchan-voiceprints.json');
  const s1 = createSpeakerProfileStore({ storePath, gatePolicy: 'tag', minScore: 0.65 });
  await s1.enroll('Owner', makeVoiceA());
  s1.setGatePolicy('enrolled_only');
  s1.setMinScore(0.76);

  // Restart with an explicit env default ('tag' / 0.65) — persisted user choice must win
  const s2 = createSpeakerProfileStore({ storePath, gatePolicy: 'tag', minScore: 0.65 });
  assert.equal(s2.getGatePolicy(), 'enrolled_only');
  assert.equal(s2.getInfo().minScore, 0.76);
  assert.equal(s2.listProfiles().length, 1);
  assert.equal(s2.listProfiles()[0].name, 'Owner');
});

test('createSpeakerProfileStore mergeProfiles computes sample-weighted L2 embedding, sums samples, retains target id, and persists atomically', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wah-vp-merge-math-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const storePath = join(tmpDir, 'profiles.json');
  const vecMap = {
    1: [1, 0, 0, 0],
    2: [0, 1, 0, 0],
    3: [0.95, 0.31, 0, 0],
  };
  const externalExtractor = async (buf) => ({
    ok: true,
    embedding: vecMap[buf[0]] || [1, 0, 0, 0],
    rms: 600,
    voicedFrames: 10,
  });

  const store = createSpeakerProfileStore({ storePath, gatePolicy: 'enrolled_only', externalExtractor, backend: 'stub' });
  // Target "转咪的爸爸" with 3 samples along [1, 0, 0, 0]
  const t1 = await store.enroll('转咪的爸爸', Buffer.from([1]));
  await store.enroll('转咪的爸爸', Buffer.from([1]));
  const t3 = await store.enroll('转咪的爸爸', Buffer.from([1]));
  // Duplicate ASR profile "转迷的爸爸" with 1 sample along [0, 1, 0, 0]
  const s1 = await store.enroll('转迷的爸爸', Buffer.from([2]));
  assert.equal(t3.profile.samples, 3);
  assert.equal(s1.profile.samples, 1);
  const targetId = t1.profile.id;
  const sourceId = s1.profile.id;
  const beforeUpdatedAt = t3.profile.updatedAt;

  await new Promise((r) => setTimeout(r, 10));

  const merged = store.mergeProfiles('转迷的爸爸', '转咪的爸爸');
  assert.equal(merged.ok, true);
  assert.equal(merged.merged, true);
  assert.equal(merged.profile.id, targetId);
  assert.equal(merged.profile.name, '转咪的爸爸');
  assert.equal(merged.profile.samples, 4);
  assert.equal(merged.removedId, sourceId);
  assert.equal('embedding' in merged.profile, false);
  assert.notEqual(merged.profile.updatedAt, beforeUpdatedAt);
  assert.equal(store.listProfiles().length, 1);
  assert.equal(existsSync(`${storePath}.tmp`), false);

  // Verify exact persisted sample-weighted L2-normalized embedding: normalize([3, 1, 0, 0])
  const persisted = JSON.parse(readFileSync(storePath, 'utf8'));
  assert.equal(persisted.profiles.length, 1);
  const saved = persisted.profiles[0];
  assert.equal(saved.id, targetId);
  assert.equal(saved.name, '转咪的爸爸');
  assert.equal(saved.samples, 4);
  const expected0 = 3 / Math.sqrt(10);
  const expected1 = 1 / Math.sqrt(10);
  assert.ok(Math.abs(saved.embedding[0] - expected0) < 1e-9, `expected e[0]≈${expected0}, got ${saved.embedding[0]}`);
  assert.ok(Math.abs(saved.embedding[1] - expected1) < 1e-9, `expected e[1]≈${expected1}, got ${saved.embedding[1]}`);
  assert.equal(saved.embedding[2], 0);
  assert.equal(saved.embedding[3], 0);
  const norm = Math.sqrt(saved.embedding.reduce((acc, v) => acc + v * v, 0));
  assert.ok(Math.abs(norm - 1) < 1e-9, `expected L2 unit norm, got ${norm}`);

  // Cold reload restores exact merged profile and speaker identity
  const reloaded = createSpeakerProfileStore({ storePath, externalExtractor, backend: 'stub' });
  assert.equal(reloaded.listProfiles().length, 1);
  assert.equal(reloaded.listProfiles()[0].id, targetId);
  assert.equal(reloaded.listProfiles()[0].samples, 4);
  const idRes = await reloaded.identify(Buffer.from([1]));
  assert.equal(idRes.matched, true);
  assert.equal(idRes.speakerName, '转咪的爸爸');
  assert.ok(Math.abs(idRes.score - Number(expected0.toFixed(3))) <= 0.002);
  const idBlend = await reloaded.identify(Buffer.from([3]));
  assert.equal(idBlend.matched, true);
  assert.equal(idBlend.speakerName, '转咪的爸爸');
  assert.ok(idBlend.score > 0.99);
});

test('createSpeakerProfileStore mergeProfiles preserves spectral identity, supports id merge, merge+newName, and rename-when-target-absent', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wah-vp-merge-spectral-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const storePath = join(tmpDir, 'profiles.json');
  const store = createSpeakerProfileStore({ storePath, gatePolicy: 'enrolled_only' });
  const a1 = await store.enroll('转咪的爸爸', makeVoiceA({ phaseOffset: 0 }));
  await store.enroll('转咪的爸爸', makeVoiceA({ f0: 141, phaseOffset: 0.5 }));
  const aDup = await store.enroll('转迷的爸爸', makeVoiceA({ f0: 143, phaseOffset: 1.4 }));
  const mom = await store.enroll('妈妈', makeVoiceB({ phaseOffset: 0.3 }));
  assert.equal(a1.ok, true);
  assert.equal(aDup.ok, true);
  assert.equal(mom.ok, true);

  // Merge by id with explicit newName
  const merged = store.mergeProfiles(aDup.profile.id, a1.profile.id, { newName: '爸爸' });
  assert.equal(merged.ok, true);
  assert.equal(merged.merged, true);
  assert.equal(merged.profile.id, a1.profile.id);
  assert.equal(merged.profile.name, '爸爸');
  assert.equal(merged.profile.samples, 3);
  assert.equal(store.listProfiles().length, 2);

  // Merged voice still identifies accurately without degrading other speakers
  const matchDad = await store.identify(makeVoiceA({ f0: 142, phaseOffset: 2.2 }));
  assert.equal(matchDad.matched, true);
  assert.equal(matchDad.speakerName, '爸爸');
  assert.ok(matchDad.score >= DEFAULT_VOICEPRINT_MIN_SCORE);

  const matchMom = await store.identify(makeVoiceB({ phaseOffset: 1.1 }));
  assert.equal(matchMom.matched, true);
  assert.equal(matchMom.speakerName, '妈妈');

  // Merge onto a brand new non-existent target name renames cleanly and preserves id/samples
  const renamedViaMerge = store.mergeProfiles('爸爸', '转咪爸爸');
  assert.equal(renamedViaMerge.ok, true);
  assert.equal(renamedViaMerge.merged, false);
  assert.equal(renamedViaMerge.renamed, true);
  assert.equal(renamedViaMerge.profile.id, a1.profile.id);
  assert.equal(renamedViaMerge.profile.name, '转咪爸爸');
  assert.equal(renamedViaMerge.profile.samples, 3);
  assert.equal(renamedViaMerge.previousName, '爸爸');

  const reloaded = createSpeakerProfileStore({ storePath });
  const dadReloaded = reloaded.listProfiles().find((p) => p.id === a1.profile.id);
  assert.ok(dadReloaded);
  assert.equal(dadReloaded.name, '转咪爸爸');
  assert.equal(dadReloaded.samples, 3);
});

test('createSpeakerProfileStore mergeProfiles rejects invalid inputs and incompatible embeddings with zero state mutation', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wah-vp-merge-invalid-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const storePath = join(tmpDir, 'profiles.json');
  const initialJson = JSON.stringify({
    version: 1,
    gatePolicy: 'tag',
    minScore: 0.78,
    profiles: [
      { id: 'id-alpha', name: 'Alpha', embedding: [1, 0, 0, 0], samples: 2, updatedAt: '2026-12-29T00:00:00.000Z' },
      { id: 'id-beta', name: 'Beta', embedding: [0, 1, 0, 0], samples: 1, updatedAt: '2026-12-29T00:00:00.000Z' },
      { id: 'id-dim8', name: 'DimEight', embedding: [1, 0, 0, 0, 0, 0, 0, 0], samples: 1, updatedAt: '2026-12-29T00:00:00.000Z' },
      { id: 'id-zero', name: 'ZeroVec', embedding: [0, 0, 0, 0], samples: 1, updatedAt: '2026-12-29T00:00:00.000Z' },
      { id: 'id-unit', name: 'UnitPos', embedding: [1, 0, 0, 0], samples: 1, updatedAt: '2026-12-29T00:00:00.000Z' },
      { id: 'id-opp', name: 'UnitNeg', embedding: [-1, 0, 0, 0], samples: 1, updatedAt: '2026-12-29T00:00:00.000Z' },
    ],
  }, null, 2);
  writeFileSync(storePath, initialJson, 'utf8');

  const store = createSpeakerProfileStore({ storePath });
  const snapshotProfiles = structuredClone(store.listProfiles());
  const snapshotDisk = readFileSync(storePath, 'utf8');

  const invalidCalls = [
    // Missing / non-string identifiers
    () => store.mergeProfiles(),
    () => store.mergeProfiles('Alpha'),
    () => store.mergeProfiles(undefined, 'Beta'),
    () => store.mergeProfiles('Alpha', undefined),
    () => store.mergeProfiles(null, 'Beta'),
    () => store.mergeProfiles('Alpha', null),
    () => store.mergeProfiles(123, 'Beta'),
    () => store.mergeProfiles('Alpha', 456),
    () => store.mergeProfiles(['Alpha'], 'Beta'),
    () => store.mergeProfiles('Alpha', { name: 'Beta' }),
    // Blank or illegal whitespace / control chars
    () => store.mergeProfiles('', 'Beta'),
    () => store.mergeProfiles('   ', 'Beta'),
    () => store.mergeProfiles('Alpha', ''),
    () => store.mergeProfiles('Alpha', '   '),
    () => store.mergeProfiles('Alpha\n', 'Beta'),
    () => store.mergeProfiles('Alpha', 'Beta\t'),
    () => store.mergeProfiles('Alpha', 'New\nName'),
    // Self-merge (exact name, normalized case/whitespace, id-to-id, id-to-name, name-to-id)
    () => store.mergeProfiles('Alpha', 'Alpha'),
    () => store.mergeProfiles('Alpha', '  alpha  '),
    () => store.mergeProfiles('id-alpha', 'id-alpha'),
    () => store.mergeProfiles('id-alpha', 'Alpha'),
    () => store.mergeProfiles('ALPHA', 'id-alpha'),
    // Unknown source
    () => store.mergeProfiles('Missing', 'Beta'),
    () => store.mergeProfiles('Missing', 'FreshName'),
    // New name too long or invalid options
    () => store.mergeProfiles('Alpha', 'a'.repeat(33)),
    () => store.mergeProfiles('Alpha', 'Beta', { newName: 'a'.repeat(33) }),
    () => store.mergeProfiles('Alpha', 'Beta', { newName: '   ' }),
    () => store.mergeProfiles('Alpha', 'Beta', { newName: 'Bad\nName' }),
    () => store.mergeProfiles('Alpha', 'Beta', { newName: 42 }),
    () => store.mergeProfiles('Alpha', 'Beta', 123),
    () => store.mergeProfiles('Alpha', 'Beta', null),
    // Third-profile name collision on newName
    () => store.mergeProfiles('Alpha', 'Beta', { newName: 'DimEight' }),
    // Explicit newName when target does not exist
    () => store.mergeProfiles('Alpha', 'NoSuchTarget', { newName: 'ValidName' }),
    // Incompatible embedding dimensions (4 vs 8)
    () => store.mergeProfiles('Alpha', 'DimEight'),
    // Corrupted zero-norm embedding
    () => store.mergeProfiles('Alpha', 'ZeroVec'),
    () => store.mergeProfiles('ZeroVec', 'Alpha'),
    () => store.mergeProfiles('ZeroVec', 'RenamedZero'),
    // Equal-weight opposite vectors cancelling to zero norm
    () => store.mergeProfiles('UnitNeg', 'UnitPos'),
  ];

  for (const [idx, call] of invalidCalls.entries()) {
    const res = call();
    assert.equal(res.ok, false, `expected invalid call #${idx} to fail, got ${JSON.stringify(res)}`);
    assert.equal(typeof res.error, 'string');
    assert.ok(res.error.length > 0);
  }

  // Zero memory and zero disk state pollution
  assert.deepEqual(store.listProfiles(), snapshotProfiles);
  assert.equal(readFileSync(storePath, 'utf8'), snapshotDisk);
});
