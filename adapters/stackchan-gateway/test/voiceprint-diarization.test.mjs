import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wrapPcm16AsWav } from '../src/speechErrors.mjs';
import { createSpeakerProfileStore } from '../src/speakerProfile.mjs';

const samplesPerMs = 16;
const voice = (ms, amplitude) => {
  const pcm = Buffer.alloc(ms * samplesPerMs * 2);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(i % 4 ? -amplitude : amplitude, i);
  return pcm;
};
const dad = (ms) => voice(ms, 600);
const kid = (ms) => voice(ms, 1200);
const overlap = (ms) => voice(ms, 1800);
const unknown = (ms) => voice(ms, 2400);
const weakDad = (ms) => voice(ms, 3000);
const silence = (ms) => voice(ms, 0);

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'stackchan-diarization-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = join(dir, 'voiceprints.json');
  const calls = [];
  const store = createSpeakerProfileStore({
    storePath, minScore: 0.48, gatePolicy: 'enrolled_only', backend: 'sherpa-onnx', now: () => 60_000,
    externalExtractor: async (audio, { sampleRate }) => {
      calls.push(audio);
      assert.equal(sampleRate, 16_000);
      const pcm = audio.toString('ascii', 0, 4) === 'RIFF' ? audio.subarray(44) : audio;
      const votes = [0, 0, 0, 0, 0];
      for (let i = 0; i < pcm.length; i += 2) {
        const value = Math.abs(pcm.readInt16LE(i));
        if (value) votes[value / 600 - 1]++;
      }
      const [a, b, both, other, weak] = votes;
      const embedding = other > a + b ? [0, 0, 1]
        : weak ? [0.35, 0, Math.sqrt(1 - 0.35 ** 2)]
          : [a + both, b + both, 0];
      return { ok: votes.some(Boolean), embedding, rms: 600, voicedFrames: 16 };
    },
  });
  assert.equal((await store.enroll('Dad', dad(700))).ok, true);
  assert.equal((await store.enroll('Kid', kid(700))).ok, true);
  calls.length = 0;
  return { store, storePath, calls };
}

test('a short single-speaker WAV is extracted exactly once without copying or trimming', async (t) => {
  const { store, calls } = await fixture(t);
  const input = wrapPcm16AsWav(Buffer.concat([silence(180), dad(900), silence(60)]));
  const result = await store.identify(input);
  assert.equal(result.multiSpeaker, false);
  assert.equal(result.speakerName, 'Dad');
  assert.deepEqual(result.segments.map(({ speakerName }) => speakerName), ['Dad']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0], input);
});

for (const pause of [360, 0]) {
  test(`separates an unequal handoff with ${pause}ms of silence without learning either voice`, async (t) => {
    const { store, storePath, calls } = await fixture(t);
    const before = readFileSync(storePath, 'utf8');
    const result = await store.identify(Buffer.concat([dad(3300), silence(pause), kid(1600)]), { stickyKey: 'room' });
    assert.equal(result.reason, 'multi_speaker');
    assert.equal(result.multiSpeaker, true);
    assert.equal(result.matched, true);
    assert.equal(result.shouldDrop, false);
    assert.equal(result.speakerName, '');
    assert.deepEqual(result.speakers.map(({ name }) => name), ['Dad', 'Kid']);
    assert.ok(result.speakers[1].startMs > 2700);
    assert.equal(result.speakers[1].endMs, 4900 + pause);
    assert.ok(calls.length <= 8);
    assert.equal(readFileSync(storePath, 'utf8'), before);
    assert.equal((await store.identify(weakDad(840), { stickyKey: 'room' })).matched, false);
  });
}

test('bounded windows retain the last speaker of a long continuous turn', async (t) => {
  const { store, calls } = await fixture(t);
  const result = await store.identify(Buffer.concat([dad(10_400), kid(1600)]));
  assert.deepEqual(result.speakers.map(({ name }) => name), ['Dad', 'Kid']);
  assert.equal(result.segments.at(-1).endMs, 12_000);
  assert.ok(calls.length <= 8);
  for (let i = 1; i < result.segments.length; i++) {
    assert.ok(result.segments[i].startMs >= result.segments[i - 1].endMs);
  }
});

test('uses valid ASR sentence boundaries without keeping sentence text in voiceprint diagnostics', async (t) => {
  const { store } = await fixture(t);
  const result = await store.identify(Buffer.concat([dad(960), kid(960)]), {
    utterances: [
      { startMs: 0, endMs: 960, text: 'not diagnostic data' },
      { startMs: 960, endMs: 1920, text: 'also private' },
    ],
  });
  assert.deepEqual(result.segments.map(({ startMs, endMs, speakerName }) => [startMs, endMs, speakerName]), [
    [0, 960, 'Dad'], [960, 1920, 'Kid'],
  ]);
  assert.doesNotMatch(JSON.stringify(result), /private|not diagnostic data/);
});

test('never labels a strong, tied mixture or an unassigned dissimilar voice as a single speaker', async (t) => {
  const { store } = await fixture(t);
  const tied = await store.identify(overlap(3000));
  assert.equal(tied.matched, false);
  assert.equal(tied.shouldDrop, true);
  assert.match(tied.reason, /^(mixed_speakers|ambiguous_speaker)$/);
  assert.equal(tied.speakerName, '');

  const partial = await store.identify(Buffer.concat([dad(1800), silence(360), unknown(1500)]));
  assert.equal(partial.matched, false);
  assert.equal(partial.shouldDrop, false);
  assert.equal(partial.reason, 'mixed_speakers');
  assert.equal(partial.speakerName, '');
});

test('enrollment rejects overlap, dissimilar subsegments and a wrong speaker without changing persisted profiles', async (t) => {
  const { store, storePath, calls } = await fixture(t);
  const before = readFileSync(storePath, 'utf8');
  const profiles = store.listProfiles();
  for (const [name, audio, reason] of [
    ['Dad', overlap(2100), 'mixed_speakers'],
    ['Dad', Buffer.concat([dad(1800), silence(360), kid(1500)]), 'mixed_speakers'],
    ['New', Buffer.concat([dad(1800), silence(360), unknown(1500)]), 'mixed_speakers'],
    ['Dad', kid(700), 'speaker_mismatch'],
    ['Dad', unknown(700), 'speaker_mismatch'],
  ]) {
    calls.length = 0;
    const result = await store.enroll(name, audio);
    assert.equal(result.ok, false);
    assert.equal(result.error, reason);
    assert.ok(result.message);
    assert.ok(calls.length <= 8);
    assert.equal(readFileSync(storePath, 'utf8'), before);
    assert.deepEqual(store.listProfiles(), profiles);
  }
});
