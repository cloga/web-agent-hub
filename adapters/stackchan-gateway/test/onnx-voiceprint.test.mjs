import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_ONNX_MIN_RMS,
  DEFAULT_ONNX_MIN_SCORE,
  pcm16ToFloat32,
  createOnnxVoiceprintExtractor,
} from '../src/onnxVoiceprint.mjs';
import { createSpeakerProfileStore, DEFAULT_VOICEPRINT_MIN_RMS } from '../src/speakerProfile.mjs';
import { createGatewayAudioRuntime } from '../src/gatewayAudioRuntime.mjs';
import { runVoiceprintBenchmark } from '../scripts/verify-voiceprint.mjs';

function makeTonePcm16(freqHz, durationSec = 0.5, sampleRate = 16000, amp = 9000) {
  const n = Math.floor(durationSec * sampleRate);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    const s = Math.round(amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
    buf.writeInt16LE(s, i * 2);
  }
  return buf;
}

test('pcm16ToFloat32 strips WAV header, normalizes samples to [-1, 1], and computes RMS', () => {
  const pcm = makeTonePcm16(440, 0.25, 16000, 16384);
  const wav = Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt '), Buffer.alloc(28), pcm]);
  const res = pcm16ToFloat32(wav);
  assert.equal(res.sampleCount, 4000);
  assert.ok(res.rms > 10000 && res.rms < 13000);
  assert.ok(Math.abs(res.samples[10]) <= 1);
});

test('createOnnxVoiceprintExtractor falls back cleanly when model or sherpa-onnx-node is missing', () => {
  const missing = createOnnxVoiceprintExtractor({ modelPath: path.join(os.tmpdir(), 'nonexistent-3dspeaker.onnx') });
  assert.equal(missing.available, false);
  assert.equal(missing.backend, 'spectral');
  assert.equal(missing.reason, 'model_not_found');

  const tmpModel = path.join(os.tmpdir(), `fake-model-${Date.now()}.onnx`);
  fs.writeFileSync(tmpModel, 'onnx');
  try {
    const noPkg = createOnnxVoiceprintExtractor({ modelPath: tmpModel, loader: () => null });
    assert.equal(noPkg.available, false);
    assert.equal(noPkg.reason, 'package_not_installed');
  } finally {
    fs.unlinkSync(tmpModel);
  }
});

test('createOnnxVoiceprintExtractor runs mock sherpa-onnx-node SpeakerEmbeddingExtractor and integrates with SpeakerProfileStore', async () => {
  const tmpModel = path.join(os.tmpdir(), `mock-3dspeaker-${Date.now()}.onnx`);
  fs.writeFileSync(tmpModel, 'mock-onnx');
  try {
    const fakeSherpa = {
      SpeakerEmbeddingExtractor: class {
        constructor(cfg) {
          this.cfg = cfg;
          this.dim = 4;
        }
        createStream() {
          return {
            samples: null,
            acceptWaveform({ samples }) { this.samples = samples; },
            inputFinished() {},
          };
        }
        compute(stream) {
          // Simple deterministic frequency-energy mock: low-freq vs high-freq speakers
          let diff = 0;
          for (let i = 1; i < stream.samples.length; i += 1) diff += Math.abs(stream.samples[i] - stream.samples[i - 1]);
          const avgDiff = diff / Math.max(1, stream.samples.length);
          return avgDiff < 0.05 ? new Float32Array([0.9, 0.2, 0.1, 0.05]) : new Float32Array([0.05, 0.1, 0.2, 0.9]);
        }
      },
    };

    const onnx = createOnnxVoiceprintExtractor({ modelPath: tmpModel, loader: () => fakeSherpa });
    assert.equal(onnx.available, true);
    assert.equal(onnx.backend, 'sherpa-onnx');
    assert.equal(onnx.minScore, DEFAULT_ONNX_MIN_SCORE);
    assert.equal(onnx.minRms, DEFAULT_ONNX_MIN_RMS);
    assert.equal(DEFAULT_ONNX_MIN_RMS, 80);

    const store = createSpeakerProfileStore({
      gatePolicy: 'enrolled_only',
      minScore: onnx.minScore,
      externalExtractor: onnx.extract,
      backend: onnx.backend,
    });
    assert.equal(store.getInfo().backend, 'sherpa-onnx');

    const alicePcm = makeTonePcm16(180, 0.4);
    const bobPcm = makeTonePcm16(1600, 0.4);
    await store.enroll('主人', alicePcm);

    const match = await store.identify(makeTonePcm16(200, 0.4));
    assert.equal(match.matched, true);
    assert.equal(match.speakerName, '主人');
    assert.equal(match.shouldDrop, false);

    const impostor = await store.identify(bobPcm);
    assert.equal(impostor.matched, false);
    assert.equal(impostor.shouldDrop, true);

    // Zero-norm or NaN embedding from ONNX must return ok:false and not corrupt enrollment
    const badSherpa = {
      SpeakerEmbeddingExtractor: class {
        constructor() { this.dim = 4; }
        createStream() { return { acceptWaveform() {}, inputFinished() {} }; }
        compute() { return new Float32Array([0, 0, 0, 0]); }
      },
    };
    const badOnnx = createOnnxVoiceprintExtractor({ modelPath: tmpModel, loader: () => badSherpa });
    const badRes = badOnnx.extract(alicePcm);
    assert.equal(badRes.ok, false);
    assert.equal(badRes.embedding, null);
  } finally {
    fs.unlinkSync(tmpModel);
  }
});

test('runVoiceprintBenchmark achieves >=90% TAR and <=5% FAR on built-in multi-speaker dataset', async () => {
  const report = await runVoiceprintBenchmark({ modelPath: path.join(os.tmpdir(), 'absent-model.onnx') });
  assert.equal(report.passed, true);
  assert.ok(report.tar >= 90, `Expected TAR >= 90%, got ${report.tar}%`);
  assert.ok(report.far <= 5, `Expected FAR <= 5%, got ${report.far}%`);
});

test('gatewayAudioRuntime and speakerProfile reject empty or non-positive minRms overrides and preserve ONNX/spectral defaults and minMargin', async () => {
  const noopLogger = { info() {}, warn() {}, error() {} };
  const baseDeps = { devices: new Map(), stage: {}, sessionRouter: {}, speechProvider: {}, hubClient: {}, logger: noopLogger };
  const tmpModel = path.join(os.tmpdir(), `mock-runtime-3dspeaker-${Date.now()}.onnx`);
  fs.writeFileSync(tmpModel, 'mock-onnx');
  const fakeSherpa = {
    SpeakerEmbeddingExtractor: class {
      constructor() { this.dim = 4; }
      createStream() { return { samples: null, acceptWaveform({ samples }) { this.samples = samples; }, inputFinished() {} }; }
      compute() { return new Float32Array([1, 0, 0, 0]); }
    },
  };
  const baseEnv = { STACKCHAN_ONNX_DENOISE: 'false', STACKCHAN_SILERO_VAD: 'false' };
  const sample = makeTonePcm16(220, 0.5, 16000, 4000);
  try {
    const onnxDefault = createGatewayAudioRuntime({
      ...baseDeps,
      options: { voiceprintModelPath: tmpModel, voiceprintLoader: () => fakeSherpa },
      env: { ...baseEnv },
    });
    assert.equal(onnxDefault.speakerProfiles.getInfo().backend, 'sherpa-onnx');
    assert.equal(onnxDefault.speakerProfiles.getInfo().minRms, DEFAULT_ONNX_MIN_RMS);

    for (const bad of ['', '   ', '0', '-10', 'abc']) {
      const rt = createGatewayAudioRuntime({
        ...baseDeps,
        options: { voiceprintModelPath: tmpModel, voiceprintLoader: () => fakeSherpa },
        env: { ...baseEnv, STACKCHAN_VOICEPRINT_MIN_RMS: bad },
      });
      assert.equal(rt.speakerProfiles.getInfo().minRms, DEFAULT_ONNX_MIN_RMS, `ONNX fallback for ${JSON.stringify(bad)}`);
    }

    for (const bad of ['', '   ', '0', '-10', 'abc']) {
      const rt = createGatewayAudioRuntime({
        ...baseDeps,
        env: { ...baseEnv, STACKCHAN_ONNX_VOICEPRINT: 'false', STACKCHAN_VOICEPRINT_MIN_RMS: bad },
      });
      assert.equal(rt.speakerProfiles.getInfo().minRms, DEFAULT_VOICEPRINT_MIN_RMS, `spectral fallback for ${JSON.stringify(bad)}`);
    }

    const custom = createGatewayAudioRuntime({
      ...baseDeps,
      options: { voiceprintModelPath: tmpModel, voiceprintLoader: () => fakeSherpa },
      env: { ...baseEnv, STACKCHAN_VOICEPRINT_MIN_RMS: '95' },
    });
    assert.equal(custom.speakerProfiles.getInfo().minRms, 95);

    for (const [raw, expected] of [
      ['', 0.05], ['   ', 0.05], ['-0.1', 0.05], ['3', 0.05], ['abc', 0.05], ['0', 0], ['0.12', 0.12],
    ]) {
      const rt = createGatewayAudioRuntime({
        ...baseDeps,
        options: { voiceprintModelPath: tmpModel, voiceprintLoader: () => fakeSherpa },
        env: { ...baseEnv, STACKCHAN_VOICEPRINT_MIN_MARGIN: raw },
      });
      assert.equal((await rt.speakerProfiles.enroll('Owner', sample)).ok, true);
      const id = await rt.speakerProfiles.identify(sample);
      assert.equal(id.evidence.minMargin, expected, `minMargin for ${JSON.stringify(raw)}`);
    }

    for (const bad of ['', '  ', 0, -5, NaN]) {
      assert.equal(createSpeakerProfileStore({ minRms: bad }).getInfo().minRms, DEFAULT_VOICEPRINT_MIN_RMS);
    }

    // Lowered STACKCHAN_VOICEPRINT_MIN_RMS overrides must reach both ONNX and spectral extractors
    const onnxLow = createGatewayAudioRuntime({
      ...baseDeps,
      options: { voiceprintModelPath: tmpModel, voiceprintLoader: () => fakeSherpa },
      env: { ...baseEnv, STACKCHAN_VOICEPRINT_MIN_RMS: '50' },
    });
    assert.equal((await onnxLow.speakerProfiles.enroll('Owner', sample)).ok, true);
    const quietOnnx = await onnxLow.speakerProfiles.identify(makeTonePcm16(220, 0.5, 16000, 90)); // RMS ~64
    assert.equal(quietOnnx.matched, true);
    assert.equal(quietOnnx.reason, 'matched');
    const tooQuietOnnx = await onnxLow.speakerProfiles.identify(makeTonePcm16(220, 0.5, 16000, 50)); // RMS ~35
    assert.equal(tooQuietOnnx.matched, false);
    assert.equal(tooQuietOnnx.reason, 'low_rms');

    const spectralLow = createGatewayAudioRuntime({
      ...baseDeps,
      env: { ...baseEnv, STACKCHAN_ONNX_VOICEPRINT: 'false', STACKCHAN_VOICEPRINT_MIN_RMS: '80' },
    });
    assert.equal((await spectralLow.speakerProfiles.enroll('Owner', sample)).ok, true);
    const quietSpectral = await spectralLow.speakerProfiles.identify(makeTonePcm16(220, 0.5, 16000, 140)); // RMS ~99
    assert.equal(quietSpectral.matched, true);
    assert.equal(quietSpectral.reason, 'matched');
    const tooQuietSpectral = await spectralLow.speakerProfiles.identify(makeTonePcm16(220, 0.5, 16000, 80)); // RMS ~57
    assert.equal(tooQuietSpectral.matched, false);
    assert.equal(tooQuietSpectral.reason, 'low_rms');
  } finally {
    fs.unlinkSync(tmpModel);
  }
});
