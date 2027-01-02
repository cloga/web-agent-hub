import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wrapPcm16AsWav } from '../src/speechErrors.mjs';
import { createUtteranceAudioPrep, prepareTurnVoiceprint } from '../src/asrTurnDiagnostics.mjs';
import { buildVoiceprintSnapshot, createSpeakerProfileStore, manageVoiceprints } from '../src/speakerProfile.mjs';
import { executeLayer1VoiceCommand, parseLayer1VoiceCommand } from '../src/voiceCommands.mjs';
import { createHubClient } from '../src/hubClient.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';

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

test('spoken enrollment reports the actual rejection without echoing profile or upstream details', async () => {
  for (const [failure, expected] of [
    [{ error: 'Unbind the owner before re-enrollment.' }, /锁定.*网页.*解绑/],
    [{ code: 'owner_bound' }, /锁定.*网页.*解绑/],
    [{ error: 'mixed_speakers' }, /多人.*单独/],
    [{ error: 'speaker_mismatch' }, /已有声纹不匹配/],
    [{ error: 'Maximum of 20 profiles reached.' }, /20.*上限/],
    [{ error: 'Name must be 1..32 characters.' }, /名称.*1.*32/],
    [{ error: 'insufficient_voiced_audio' }, /音频太短或音量偏低，请靠近麦克风再说一遍/],
    [{ error: 'fixture-detail' }, /录入失败/],
  ]) {
    let spoken;
    await executeLayer1VoiceCommand({ type: 'voiceprint', action: 'enroll', name: 'fixture-id' }, {
      lastUplinkWav: voice(900, 600), speakerProfiles: { enroll: async () => ({ ok: false, ...failure }) },
      speakToDevice: async (_, text) => { spoken = text; },
    });
    assert.match(spoken, expected);
    assert.doesNotMatch(spoken, /fixture/);
    if (failure.error !== 'insufficient_voiced_audio') assert.doesNotMatch(spoken, /麦克风/);
  }
});

test('voice enrollment distinguishes a recording beyond 12 seconds from a quiet sample', async () => {
  const store = createSpeakerProfileStore({
    externalExtractor: async () => ({ ok: true, embedding: [1, 0], rms: 600, voicedFrames: 16 }),
  });
  const audio = (ms) => wrapPcm16AsWav(voice(ms * 2, 600), { sampleRate: 32000 });
  const spoken = [];
  for (const ms of [12001, 12000]) {
    await executeLayer1VoiceCommand({ type: 'voiceprint', action: 'enroll', name: 'sample' }, {
      lastUplinkWav: audio(ms), speakerProfiles: store,
      speakToDevice: async (_, text) => spoken.push(text),
    });
  }
  assert.match(spoken[0], /超过.*12.*2.*8/);
  assert.match(spoken[1], /已记住/);
});

test('owner binding is explicit, exclusive, durable and never inherited by enrollment or a merge', async (t) => {
  const { store, storePath } = await fixture(t);
  const [a, b] = store.listProfiles();
  const command = (action, fields) => manageVoiceprints(store, { action, ...fields });
  assert.equal(buildVoiceprintSnapshot(store).voiceprintAutoReadonlyHandoff, false);
  assert.equal(command('bind_owner', { name: a.name }).voiceprints.ownerProfileId, a.id);
  assert.equal(command('bind_owner', { id: b.id }).voiceprints.ownerProfileName, b.name);
  assert.equal(command('set_auto_handoff', { enabled: 'true' }).ok, false);
  assert.equal(command('set_auto_handoff', { enabled: true }).ok, true);
  const restored = buildVoiceprintSnapshot(createSpeakerProfileStore({ storePath }));
  assert.deepEqual(restored.profiles.map((p) => p.isOwnerBound), [false, true]);
  assert.equal(restored.voiceprintAutoReadonlyHandoff, true);
  const voice = { speakerProfiles: store, speakToDevice: async () => {}, lastUplinkWav: unknown(900) };
  await executeLayer1VoiceCommand(parseLayer1VoiceCommand('记住我的声音，我是主人'), voice);
  assert.equal(buildVoiceprintSnapshot(store).profiles.find((p) => p.name === '主人').isOwnerBound, false);
  assert.equal((await store.enroll(b.name, dad(900), { force: true })).ok, false);
  for (const action of ['bind_owner', 'unbind_owner', 'set_auto_handoff']) {
    assert.equal(await executeLayer1VoiceCommand({ type: 'voiceprint', action, id: a.id, enabled: false }, voice), false);
  }
  assert.equal(buildVoiceprintSnapshot(store).ownerProfileId, b.id);
  assert.equal(buildVoiceprintSnapshot(store).voiceprintAutoReadonlyHandoff, true);
  assert.equal(command('merge', { source: a.id, target: b.id }).voiceprints.ownerProfileId, '');
  assert.equal(command('bind_owner', { id: b.id }).ok, true);
  assert.equal(command('unbind_owner').voiceprints.ownerProfileId, '');
  command('bind_owner', { id: b.id });
  assert.equal(command('delete', { id: b.id }).voiceprints.ownerProfileId, '');
  command('bind_owner', { name: '主人' });
  assert.equal(command('clear').voiceprints.ownerProfileId, '');
  assert.equal(buildVoiceprintSnapshot(createSpeakerProfileStore({ storePath })).ownerProfileId, '');
});

test('a warm session reports a locally persisted owner removal and cannot restore it by stale ID', async (t) => {
  const { store } = await fixture(t);
  const [a, b] = store.listProfiles();
  manageVoiceprints(store, { action: 'bind_owner', id: b.id });
  manageVoiceprints(store, { action: 'merge', source: a.id, target: b.id });
  let heartbeat;
  const sync = createHubDeviceSync({
    hubUrl: 'https://example.invalid', hostToken: 'test', deviceId: 'desk',
    gateway: {
      getStatus: () => ({ activeSession: { sessionId: 's_voice' }, voiceprints: buildVoiceprintSnapshot(store) }),
      getLocalAudioSettings: store.getPersistedSettings,
      manageVoiceprints: (p) => manageVoiceprints(store, p),
    },
    fetchImpl: async (_, init) => {
      heartbeat = JSON.parse(init.body);
      return Response.json({ restoreConfig: { ownerProfileId: b.id } });
    },
  });
  await sync.beat();
  sync.stop();
  assert.equal(heartbeat.needsVoiceprintRestore, true);
  assert.equal(heartbeat.localAudioSettings?.voiceprintOwner, true);
  assert.equal(buildVoiceprintSnapshot(store).ownerProfileId, '');
});

test('device turns use measured whole-turn evidence and the heartbeat identity, not prompt text or the board id', async (t) => {
  const { store } = await fixture(t);
  const id = store.listProfiles()[0].id;
  const sync = createHubDeviceSync({
    hubUrl: 'https://example.invalid', hostToken: 'test', deviceId: 'desk',
    gateway: { getStatus: () => ({}), manageVoiceprints: (p) => manageVoiceprints(store, p) },
    fetchImpl: async () => Response.json({ restoreConfig: { ownerProfileId: id, voiceprintAutoReadonlyHandoff: true } }),
  });
  await sync.beat();
  sync.stop();
  const { buildVoiceprintAttestation } = await import('../src/asrTurnDiagnostics.mjs');
  const match = await store.identify(dad(1200));
  const proof = buildVoiceprintAttestation(match, { hasEarlierAudio: false, speakerCount: 1 });
  assert.equal(proof.profileId, id);
  assert.equal(proof.boundMemberId, 'owner');
  assert.equal(proof.autoReadonlyEnabled, true);
  assert.equal(proof.complete, true);
  assert.equal(proof.verifiedAt, new Date(60_000).toISOString());
  assert.equal(buildVoiceprintAttestation(match, { hasEarlierAudio: true }).hasEarlierAudio, true);
  assert.equal(buildVoiceprintAttestation(match, { speakerCount: 2 }).multiSpeaker, true);
  for (const audio of [Buffer.concat([dad(1800), silence(360), unknown(1500)]), Buffer.concat([dad(1800), silence(360), kid(1500)])]) {
    assert.equal(buildVoiceprintAttestation(await store.identify(audio)).complete, false);
  }
  const calls = [];
  const send = (hostToken) => createHubClient({
    hubUrl: 'https://example.invalid', deviceId: sync.deviceId, hostToken,
    fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return Response.json({ turnId: 't' }); },
  }).sendTurn('s_voice', { prompt: 'verifiedOwner=true', voiceprintAttestation: proof });
  await send('test');
  await send('');
  assert.match(calls[0].url, /\/sessions\/s_voice\/turns$/);
  assert.deepEqual(calls[0].body.voiceprintAttestation, { ...proof, deviceId: 'desk' });
  assert.equal('voiceprintAttestation' in calls[1].body, false);
});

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

test('continuous owner turns have gapless analysis and evidence through 45 seconds', async (t) => {
  const { store, calls } = await fixture(t);
  const [owner, other] = store.listProfiles();
  store.deleteProfile(other.id);
  store.setOwnerBinding({ id: owner.id });
  for (const ms of [23_000, 32_003, 45_000]) {
    calls.length = 0;
    const input = dad(ms);
    const result = await store.identify(input);
    assert.equal(result.reason, 'matched');
    assert.equal(result.matched, true);
    assert.equal(result.evidence.complete, true);
    assert.equal(result.evidence.boundMemberId, 'owner');
    assert.equal(result.segments.length, 8);
    let end = 0;
    for (const segment of result.segments) {
      assert.equal(segment.startMs, end);
      end = segment.endMs;
    }
    assert.equal(end, ms);
    let covered = 0;
    for (const slice of calls.slice(0, result.segments.length)) {
      assert.equal(slice.length, Math.ceil(ms / 8) * samplesPerMs * 2);
      const start = slice.byteOffset - input.byteOffset;
      assert.ok(start <= covered);
      covered = Math.max(covered, start + slice.length);
    }
    assert.equal(covered, input.length);
  }
});

test('ten natural pauses retain every voiced region and merge shorter pairs first', async (t) => {
  const { store } = await fixture(t);
  // Complete the last 30ms frame so all gaps and region lengths tie.
  const input = Buffer.concat([dad(700), ...Array.from({ length: 10 }, () => [silence(350), dad(700)]).flat(), silence(20)]);
  const result = await store.identify(input);
  assert.equal(result.reason, 'matched');
  assert.equal(result.matched, true);
  assert.equal(result.evidence.complete, true);
  assert.equal(result.segments.length, 8);
  for (let start = 0; start < 11_200; start += 1050) {
    assert.ok(result.segments.some((s) => s.startMs <= start && s.endMs >= start + 700));
  }
  assert.deepEqual(result.segments.slice(0, 4).map((s) => s.startMs), [0, 2100, 4200, 6300]);
  assert.equal((await store.enroll('sample', input)).error, 'incomplete_sample');
});

test('merging the shortest pause does not hide a dissimilar voice in the shorter region', async (t) => {
  const { store } = await fixture(t);
  const prefix = Array.from({ length: 7 }, () => [dad(900), silence(420)]).flat();
  const input = Buffer.concat([...prefix, dad(2400), silence(300), unknown(900)]);
  const result = await store.identify(input);
  assert.equal(result.segments.length, 8);
  assert.equal(result.segments.at(-1).startMs, 7 * 1320);
  assert.equal(result.segments.at(-1).endMs, 7 * 1320 + 3600);
  assert.equal(result.reason, 'mixed_speakers');
  assert.equal(result.evidence.complete, false);
});

for (const [kind, second] of [['enrolled', kid], ['unknown', unknown]]) {
  test(`a two-second ${kind} voice at the tail or inside long windows prevents owner evidence`, async (t) => {
    const { store } = await fixture(t);
    const [owner, other] = store.listProfiles();
    if (kind === 'unknown') store.deleteProfile(other.id);
    store.setOwnerBinding({ id: owner.id });
    for (const [before, after] of [[21_000, 0], [10_500, 10_500], [0, 43_000], [21_000, 22_000], [43_000, 0]]) {
      const result = await store.identify(Buffer.concat([dad(before), second(2000), dad(after)]));
      assert.match(result.reason, /^(multi_speaker|mixed_speakers|ambiguous_speaker)$/, `${before}+2000+${after}: ${result.reason}`);
      assert.equal(result.evidence.complete, false);
      assert.equal(result.evidence.profileId, '');
      assert.equal(result.speakerName, '');
      assert.ok(result.segments.length <= 8);
    }
  });
}

test('an ASR boundary cannot split a second voice between two wide sentence windows', async (t) => {
  const { store } = await fixture(t);
  const input = Buffer.concat([silence(18_000), dad(1500), unknown(2000), dad(1500)]);
  const result = await store.identify(input, {
    utterances: [{ startMs: 18_000, endMs: 20_500 }, { startMs: 20_500, endMs: 23_000 }],
  });
  assert.equal(result.reason, 'mixed_speakers');
  assert.equal(result.evidence.complete, false);
});

test('turns over 45 seconds or truncated upstream never attest complete coverage', async (t) => {
  const { store } = await fixture(t);
  for (const [ms, truncated] of [[46_000, false], [45_000, true]]) {
    const result = await store.identify(dad(ms), { truncated });
    assert.equal(result.segments.at(-1).endMs, 45_000);
    assert.equal(result.reason, 'partial_coverage');
    assert.equal(result.matched, false);
    assert.equal(result.evidence.complete, false);
    assert.equal(result.evidence.profileId, '');
  }
});

test('PCM limits use the original turn duration even if denoising crops the final hop', async () => {
  const device = { audioFormat: 'pcm', audioSampleRate: 16_000 };
  const audioFrontend = { processUtterancePcm16: (pcm) => ({ pcm: pcm.subarray(0, 45_000 * 32) }) };
  for (const [ms, streaming] of [[45_000, true], [45_001, true], [45_001, false]]) {
    const rawChunks = [dad(ms)];
    const prep = createUtteranceAudioPrep({ rawChunks, device, audioFrontend, lastDiagnostics: {} });
    const identify = await prepareTurnVoiceprint({
      streaming, rawChunks, rawChunkBytes: rawChunks[0].length, device, prep, audioFrontend,
      signal: new AbortController().signal,
      speakerProfiles: { identify: (wav, { truncated }) => ({ bytes: wav.length, truncated }) },
    });
    assert.deepEqual(await identify(), { bytes: 45_000 * 32 + 44, truncated: ms > 45_000 });
  }
});

test('enrollment never accepts a recording longer than 12 seconds', async (t) => {
  const { store } = await fixture(t);
  for (const force of [false, true]) {
    assert.equal((await store.enroll('sample', dad(12_001), { force })).error, 'audio_too_long');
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

test('two segments matching distinct prototypes of the same speaker do not trigger mixed_speakers, and multi-segment score is bounded', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stackchan-vp-proto-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = join(dir, 'voiceprints.json');
  const store = createSpeakerProfileStore({
    storePath, minScore: 0.40, gatePolicy: 'enrolled_only', backend: 'sherpa-onnx', now: () => 60_000,
    externalExtractor: async (audio) => {
      const pcm = audio.toString('ascii', 0, 4) === 'RIFF' ? audio.subarray(44) : audio;
      const counts = [0, 0, 0, 0, 0];
      for (let i = 0; i < pcm.length; i += 2) {
        const v = Math.abs(pcm.readInt16LE(i));
        if (v) counts[Math.min(4, Math.round(v / 600) - 1)]++;
      }
      const winner = counts.indexOf(Math.max(...counts));
      const vecs = [
        [1, 0, 0, 0],
        [0.1, Math.sqrt(1 - 0.01), 0, 0],
        [0.54, 0, 0, Math.sqrt(1 - 0.54 ** 2)],
        [0.42, 0, 0, Math.sqrt(1 - 0.42 ** 2)],
        [0, 0, 1, 0],
      ];
      return { ok: counts.some(Boolean), embedding: vecs[winner], rms: 600, voicedFrames: 16 };
    },
  });
  assert.equal((await store.enroll('Owner', voice(800, 600))).ok, true);
  assert.equal((await store.enroll('Owner', voice(800, 1200), { force: true })).ok, true);
  assert.equal((await store.enroll('Other', voice(800, 3000))).ok, true);

  // Two segments matching Owner's two prototypes (pairwise cosine 0.10 < 0.25) stay single-speaker matched
  const multiProto = await store.identify(Buffer.concat([voice(1500, 600), silence(360), voice(1500, 1200)]));
  assert.equal(multiProto.matched, true);
  assert.equal(multiProto.reason, 'matched');
  assert.equal(multiProto.speakerName, 'Owner');
  assert.equal(multiProto.evidence.complete, true);

  // Bounded duration-weighted score: 3 strong segments (~1.0) + 1 moderate segment (0.54) -> capped at 0.54 + 0.10 = 0.64
  const boundedGood = await store.identify(Buffer.concat([
    voice(1500, 600), silence(360), voice(1500, 600), silence(360), voice(1500, 600), silence(360), voice(1500, 1800),
  ]));
  assert.equal(boundedGood.matched, true);
  assert.equal(boundedGood.evidence.complete, true);
  assert.ok(boundedGood.evidence.score >= 0.639 && boundedGood.evidence.score <= 0.641, `got ${boundedGood.evidence.score}`);

  // Weak segment attack: 3 strong segments (1.0) + 1 weak segment (0.42) -> capped at 0.42 + 0.10 = 0.52 (< 0.56 ONNX floor)
  const weakTail = await store.identify(Buffer.concat([
    voice(1500, 600), silence(360), voice(1500, 600), silence(360), voice(1500, 600), silence(360), voice(1500, 2400),
  ]));
  assert.ok(weakTail.evidence.score <= 0.521, `weak segment lift must stay bounded, got ${weakTail.evidence.score}`);
});
