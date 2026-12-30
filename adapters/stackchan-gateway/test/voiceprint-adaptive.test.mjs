import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSpeakerProfileStore } from '../src/speakerProfile.mjs';
import {
  estimateAudioDurationMs,
  resolveEffectiveMinScore,
  STICKY_WINDOW_MS,
  AUTO_ADAPT_COOLDOWN_MS,
} from '../src/voiceprintAdaptive.mjs';

function makePcmBuffer(durationMs, tagByte, sampleRate = 16000) {
  const bytes = Math.max(2, Math.round((durationMs / 1000) * sampleRate) * 2);
  const buf = Buffer.alloc(bytes);
  buf[buf.length - 1] = tagByte;
  return buf;
}

function makeStubExtractor(vecMap, rms = 500) {
  return async (buf) => {
    const tag = buf[buf.length - 1];
    const emb = vecMap[tag] || [1, 0, 0, 0];
    return { ok: true, embedding: emb, rms, voicedFrames: 20 };
  };
}

test('resolveEffectiveMinScore relaxes short real-speech utterances while keeping tiny synthetic buffers unchanged', () => {
  assert.equal(estimateAudioDurationMs(makePcmBuffer(1000, 1)), 1000);
  assert.equal(resolveEffectiveMinScore(0.48, 0), 0.48);
  assert.equal(resolveEffectiveMinScore(0.48, 100), 0.48);
  assert.equal(resolveEffectiveMinScore(0.48, 1000), 0.40);
  assert.equal(resolveEffectiveMinScore(0.48, 2000), 0.44);
  assert.equal(resolveEffectiveMinScore(0.48, 3000), 0.48);
  assert.equal(resolveEffectiveMinScore(0.38, 1000), 0.35);
});

test('speakerProfile: short-utterance relaxation + 15s session sticky follow-up prevents false drops on short replies', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-sticky-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let clock = 1_000_000;
  const extractor = makeStubExtractor({
    1: [1, 0, 0, 0],
    2: [0.43, Math.sqrt(1 - 0.43 ** 2), 0, 0], // sim = 0.43 (< 0.48 long, >= 0.40 short)
    3: [0.34, Math.sqrt(1 - 0.34 ** 2), 0, 0], // sim = 0.34 (needs sticky window)
    4: [0.15, Math.sqrt(1 - 0.15 ** 2), 0, 0], // sim = 0.15 (stranger, blocked even in sticky)
  });

  const store = createSpeakerProfileStore({
    storePath: path.join(tmpDir, 'vp.json'),
    gatePolicy: 'enrolled_only',
    minScore: 0.48,
    externalExtractor: extractor,
    backend: 'sherpa-onnx',
    autoAdapt: false,
    now: () => clock,
  });

  await store.enroll('爸爸', makePcmBuffer(2500, 1));

  // Long utterance with 0.43 is rejected at 0.48
  const longLow = await store.identify(makePcmBuffer(3000, 2), { stickyKey: 'robot-1' });
  assert.equal(longLow.matched, false);
  assert.equal(longLow.shouldDrop, true);

  // Short 1.0s utterance with 0.43 passes via duration-aware relaxation (0.40) and arms sticky window
  const shortOk = await store.identify(makePcmBuffer(1000, 2), { stickyKey: 'robot-1' });
  assert.equal(shortOk.matched, true);
  assert.equal(shortOk.speakerName, '爸爸');
  assert.equal(shortOk.effectiveMinScore, 0.40);

  // 5s later, very short 800ms follow-up ("好的") with sim 0.34 passes via 15s sticky window
  clock += 5_000;
  const stickyOk = await store.identify(makePcmBuffer(800, 3), { stickyKey: 'robot-1' });
  assert.equal(stickyOk.matched, true);
  assert.equal(stickyOk.sticky, true);
  assert.equal(stickyOk.reason, 'sticky_followup');

  // Stranger (sim 0.15) is still blocked even inside sticky window
  const stranger = await store.identify(makePcmBuffer(800, 4), { stickyKey: 'robot-1' });
  assert.equal(stranger.matched, false);
  assert.equal(stranger.shouldDrop, true);

  // After 15s window expires, sim 0.34 is no longer accepted
  clock += STICKY_WINDOW_MS + 1000;
  const expired = await store.identify(makePcmBuffer(800, 3), { stickyKey: 'robot-1' });
  assert.equal(expired.matched, false);
});

test('speakerProfile: anchor-protected multi-prototype self-learning expands sub-centers and resists drift', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-adapt-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let clock = 2_000_000;
  const storePath = path.join(tmpDir, 'vp.json');
  const farFieldVec = [0.72, Math.sqrt(1 - 0.72 ** 2), 0, 0]; // sim with [1,0,0,0] = 0.72 (< 0.85 merge, >= 0.58 high-conf)
  const nearFarFieldVec = [0.68, 0.73, 0, 0]; // closer to farFieldVec than original anchor
  const driftVec = [0.30, 0.95, 0, 0]; // sim with anchor [1,0,0,0] is 0.30 (< 0.45 anchor guard)

  const extractor = makeStubExtractor({
    1: [1, 0, 0, 0],
    2: farFieldVec,
    3: nearFarFieldVec,
    4: driftVec,
  }, 450);

  const store = createSpeakerProfileStore({
    storePath,
    gatePolicy: 'tag',
    minScore: 0.48,
    externalExtractor: extractor,
    backend: 'sherpa-onnx',
    autoAdapt: true,
    now: () => clock,
  });

  await store.enroll('爸爸', makePcmBuffer(2500, 1));
  assert.equal(store.listProfiles()[0].prototypeCount, 1);

  // High-confidence 2.5s far-field utterance creates 2nd sub-center prototype
  const res1 = await store.identify(makePcmBuffer(2500, 2));
  assert.equal(res1.matched, true);
  assert.equal(res1.adapted, true);
  assert.equal(store.listProfiles()[0].prototypeCount, 2);
  assert.equal(store.listProfiles()[0].autoSamples, 1);

  // Matching against the new far-field prototype scores much higher than against anchor alone
  clock += AUTO_ADAPT_COOLDOWN_MS + 1000;
  const res2 = await store.identify(makePcmBuffer(2500, 3));
  assert.equal(res2.matched, true);
  assert.ok(res2.score > 0.95, `expected high Top-1 prototype score, got ${res2.score}`);
  assert.equal(res2.adapted, true);
  assert.equal(store.listProfiles()[0].autoSamples, 2);

  // Anti-drift anchor guard: utterance with anchor sim 0.30 (< 0.45) must NEVER auto-adapt
  clock += AUTO_ADAPT_COOLDOWN_MS + 1000;
  const resDrift = await store.identify(makePcmBuffer(2500, 4));
  assert.equal(resDrift.adapted, undefined);
  assert.equal(store.listProfiles()[0].autoSamples, 2);

  // Persisted multi-prototype state survives reload
  const reloaded = createSpeakerProfileStore({ storePath, externalExtractor: extractor, backend: 'sherpa-onnx' });
  assert.equal(reloaded.listProfiles()[0].prototypeCount, 2);
  assert.equal(reloaded.listProfiles()[0].autoSamples, 2);
});
