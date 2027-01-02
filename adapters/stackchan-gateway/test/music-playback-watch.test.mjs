import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { sendDownlinkAudio } from '../src/audioCodec.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { createPlaybackBargeIn } from '../src/playbackBargeIn.mjs';
import { createAutoListenVad } from '../src/vad.mjs';
import { parseLayer1VoiceCommand } from '../src/voiceCommands.mjs';

test('short track requests are Layer-1 skips even without a wake word', () => {
  for (const text of ['换一首', '换一首歌。', '换首歌', '再换一首', '下一首']) {
    assert.deepEqual(parseLayer1VoiceCommand(text), { matched: true, type: 'media', command: 'media', action: 'skip' }, text);
  }
  assert.notEqual(parseLayer1VoiceCommand('再换一首诗给我听').action, 'skip');
});

function fixture(t, { decode, stopOnSpeech = true, music = true, getVolume, vad } = {}) {
  const telemetry = {}, lastDiagnostics = {}, turns = [];
  const device = { mode: 'realtime', voiceBargeIn: true, audioFormat: 'opus', audioFrameDurationMs: 60, _musicPlayToken: music };
  const playback = createPlaybackBargeIn({
    telemetry, lastDiagnostics, getVolume, vad,
    audioCodec: { decodeOpusToPcm16: decode || ((chunks) => Buffer.concat(chunks)) },
    audioFrontend: {
      preprocessChunkPcm16: (pcm) => pcm,
      createVadSession() {
        let elapsed = 0;
        return {
          reset() { elapsed = 0; },
          acceptPcm16(pcm) {
            elapsed += pcm.length / 32;
            // Simulate a detector that stops responding once its native history fills.
            return { isSpeech: elapsed < 65_000 && pcm.readInt16LE() > 0 };
          },
        };
      },
    },
    onSpeech(dev, chunks) {
      turns.push(chunks.map((c) => c.readInt16LE()));
      if (stopOnSpeech) playback.stop(dev);
    },
  });
  const push = (value, count) => {
    const frame = Buffer.alloc(1920).fill(Buffer.from([value & 255, value >> 8]));
    for (let i = 0; i < count; i++) playback.push(device, frame);
  };
  t.after(() => playback.stop(device));
  return { playback, device, telemetry, lastDiagnostics, turns, push };
}

test('volume 100 TTS rejects three neural-positive RMS 1318 echo windows but carries real speech immediately', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { playback, device, turns, push, lastDiagnostics } = fixture(t, { music: false, getVolume: () => 100 });
  playback.start(device);
  t.mock.timers.tick(500);
  push(590, 10); // Five rejected windows left the old floor at 491 and threshold at 880.
  push(1318, 6);
  await setImmediate();
  assert.equal(turns.length, 0, JSON.stringify(lastDiagnostics.lastBargeIn));
  push(1600, 6);
  await setImmediate();
  assert.deepEqual(turns, [[1318, 1318, ...Array(6).fill(1600)]]);
  assert.equal(lastDiagnostics.lastBargeIn.windowCount, 3);
});

test('high-volume TTS retains the learned echo margin across a syllable gap', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { playback, device, turns, push } = fixture(t, { music: false, getVolume: () => 100 });
  playback.start(device);
  t.mock.timers.tick(500);
  push(-1318, 20);
  await setImmediate();
  push(491, 2);
  push(1370, 6);
  await setImmediate();
  assert.equal(turns.length, 0);
  push(1500, 6);
  await setImmediate();
  assert.equal(turns.length, 1);
});

test('01:27 TTS: an RMS 394 final window breaks a neural candidate instead of dispatching eight frames', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { playback, device, telemetry, turns, push } = fixture(t, { music: false });
  playback.start(device);
  t.mock.timers.tick(500);
  push(-1444, 2);
  push(930, 2);
  push(2833, 2);
  push(394, 2);
  await setImmediate();
  assert.deepEqual(turns, []);
  assert.equal(telemetry.playbackRejectedWindowsByKind.tts.below_rms, 1);
  push(394, 8);
  await setImmediate();
  assert.equal(telemetry.playbackRejectedWindowsByKind.tts.below_rms, 5);
  assert.deepEqual(turns, []);
});

for (const music of [false, true]) {
  const kind = music ? 'music' : 'tts';
  const fastFrames = music ? 4 : 6;
  test(`${kind}: startup, live volume and edge confirmation preserve sustained moderate speech`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 });
    let volume = 70;
    const { playback, device, telemetry, lastDiagnostics, turns, push } = fixture(t, { music, getVolume: () => volume });
    playback.start(device);
    const edge = music ? 650 : 820;
    if (!music) {
      t.mock.timers.tick(800); // Synthesis can outlast the guard measured from tts:start.
      device.conn = { readyState: 'open', sendBinary() {} };
      await sendDownlinkAudio(device, Buffer.from([1]));
    }
    push(edge, 4);
    await setImmediate();
    assert.equal(telemetry.playbackRejectedWindowsByKind[kind].startup_guard, 2);
    t.mock.timers.tick(240);
    volume = 100;
    push(edge, 2);
    await setImmediate();
    assert.equal(telemetry.playbackRejectedWindowsByKind[kind].below_rms, 1);
    volume = 50;
    push(edge, fastFrames);
    await setImmediate();
    assert.equal(turns.length, 0);
    push(edge, 2);
    await setImmediate();
    assert.equal(turns.length, 1);
    assert.equal(lastDiagnostics.lastBargeIn.windowCount, fastFrames / 2 + 1);
    assert.equal(lastDiagnostics.lastBargeIn.volume, 50);
    assert.equal(lastDiagnostics.lastBargeIn.kind, kind);
  });

  test(`${kind}: sustained bleed raises a bounded floor without delaying a clear interruption`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 });
    const { playback, device, telemetry, lastDiagnostics, turns, push } = fixture(t, { music, getVolume: () => 100 });
    playback.start(device);
    t.mock.timers.tick(500);
    push(-3000, 20);
    await setImmediate();
    const bleed = music ? 800 : 1380; // Above the absolute floor, below the learned echo margin.
    push(bleed, 8);
    await setImmediate();
    assert.equal(turns.length, 0);
    assert.equal(telemetry.playbackRejectedWindowsByKind[kind].below_echo_margin, 4);
    push(music ? 984 : 1600, fastFrames);
    await setImmediate();
    assert.equal(turns.length, 1);
    const event = lastDiagnostics.lastBargeIn;
    assert.equal(event.windowCount, fastFrames / 2);
    assert.equal(event.carriedFrames, music ? 10 : 8);
    assert.ok(event.echoFloorRms > 0 && event.threshold > bleed);
    assert.equal(telemetry.bargeInRmsBucketsByKind[kind][music ? '600to1199' : '1200plus'], 1);
  });
}

test('playback-specific CLI floors are bounded independently and never weaken a stricter VAD', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { vad } = loadConfigFromEnv({ STACKCHAN_PLAYBACK_TTS_RMS: '1', STACKCHAN_PLAYBACK_MUSIC_RMS: '99999' });
  for (const [music, options, expected] of [[false, vad, 450], [true, vad, 1600],
    [false, { ...vad, speechRmsThreshold: 500 }, 1000], [true, { playbackMusicRms: NaN }, 580]]) {
    const { playback, device, lastDiagnostics, turns, push } = fixture(t, { music, vad: options });
    playback.start(device);
    t.mock.timers.tick(500);
    push(2000, 6);
    await setImmediate();
    assert.equal(turns.length, 1);
    assert.equal(lastDiagnostics.lastBargeIn.threshold, expected);
  }
});

test('repeated long music playback rejects bleed, rotates while idle and carries the short command onset', async (t) => {
  const { playback, device, telemetry, lastDiagnostics, turns, push } = fixture(t);
  for (let turn = 0; turn < 3; turn++) {
    playback.start(device);
    for (let i = 0; i < 200; i++) {
      push(-950, 10); // 120 seconds of energetic non-speech
      await setImmediate();
    }
    push(100, 6); // faint neural positive
    push(1100, 2); // one loud window
    push(-900, 6);
    await setImmediate();
    assert.equal(turns.length, turn);
    push(1300, 4);
    await setImmediate();
    assert.equal(turns.length, turn + 1);
    assert.deepEqual(turns.at(-1).slice(-10), [...Array(6).fill(-900), ...Array(4).fill(1300)]);
  }
  assert.ok(telemetry.playbackVadRotations >= 6);
  assert.ok(telemetry.playbackRejectedWindows.below_rms > 0);
  assert.ok(telemetry.playbackRejectedWindows.not_speech > 0);
  assert.equal(lastDiagnostics.lastBargeInRms, 1300);
});

test('backlogged decode preserves recent onset, ignores stale results and never double-dispatches', async (t) => {
  const stalled = Promise.withResolvers();
  let first = true;
  const { playback, device, telemetry, turns, push } = fixture(t, {
    decode(chunks) {
      if (!first) return Buffer.concat(chunks);
      first = false;
      return stalled.promise;
    },
  });
  playback.start(device);
  push(-850, 22);
  push(1200, 4);
  await setImmediate();
  stalled.resolve(Buffer.alloc(3840, 12));
  await setImmediate();
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].slice(-4), [1200, 1200, 1200, 1200]);
  assert.equal(telemetry.playbackBacklogRebuilds, 1);
});

for (const [scenario, leading, trailing] of [['moderate lag', 6, 8], ['rebuilt tail', 16, 6], ['speech at replay boundary', 10, 12]]) {
  test(`${scenario}: unchecked frames cannot evict onset or the first positive window`, async (t) => {
    const { playback, device, telemetry, turns, push } = fixture(t);
    playback.start(device);
    push(-850, leading);
    push(1100, 2);
    push(1200, 2);
    push(-700, trailing);
    await setImmediate();
    assert.equal(telemetry.playbackBacklogRebuilds || 0, leading === 6 ? 0 : 1);
    const context = leading === 10 ? [] : Array(6).fill(-850);
    assert.deepEqual(turns, [[...context, 1100, 1100, 1200, 1200, ...Array(trailing).fill(-700)]]);
  });
}

test('even zero idle pre-roll retains an unconfirmed candidate across a no-speech timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const device = { audioChunks: [], audioBytes: 0 };
  let first;
  const vad = createAutoListenVad({
    device, windowFrames: 1, minSpeechFrames: 2, preRollFrames: 0, keepListeningOnNoSpeech: true,
    noSpeechTimeoutMs: 500, onSpeechStart: ({ firstSpeechChunk }) => { first = firstSpeechChunk; },
  });
  t.after(() => vad.stop());
  vad.start();
  for (const value of [0, 5, 6]) {
    const chunk = Buffer.alloc(32, value);
    device.audioChunks.push(chunk);
    device.audioBytes += chunk.length;
    vad.onFrame();
    await setImmediate();
    if (value === 5) t.mock.timers.tick(500);
  }
  assert.equal(device.audioChunks[0], first);
  assert.equal(device.audioBytes, 64);
});

test('checked pre-roll does not count as decode backlog and a candidate survives the rotation boundary', async (t) => {
  const { playback, device, telemetry, turns, push } = fixture(t);
  playback.start(device);
  for (let i = 0; i < 37; i++) {
    push(-850, 20);
    await setImmediate();
  }
  assert.equal(telemetry.playbackBacklogRebuilds || 0, 0);
  push(-850, 8);
  push(1250, 2); // first positive window ends exactly at 45s
  await setImmediate();
  assert.equal(telemetry.playbackVadRotations || 0, 0);
  push(1250, 2);
  await setImmediate();
  assert.equal(turns.length, 1);
});

test('unexpected playback VAD end releases the watch immediately and the next frame rearms it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { playback, device, turns, push, lastDiagnostics } = fixture(t, { stopOnSpeech: false });
  playback.start(device);
  push(1250, 6);
  await setImmediate();
  t.mock.timers.tick(2300);
  assert.equal(device.playbackWatch, null);
  assert.equal(lastDiagnostics.lastPlaybackResetReason, 'inactivity');
  push(1250, 6);
  await setImmediate();
  assert.equal(turns.length, 2);
});
