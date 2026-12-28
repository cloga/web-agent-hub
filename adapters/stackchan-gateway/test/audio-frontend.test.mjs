import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyHighpassPcm16,
  createHighpassState,
  float32ToPcm16,
  createOnnxSpeechDenoiser,
  createOnnxSileroVad,
  createAudioFrontend,
} from '../src/audioFrontend.mjs';
import { computePcm16Rms, createAutoListenVad } from '../src/vad.mjs';
import { prepareUplinkWav } from '../src/audioCodec.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { buildGatewayBundle, GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

function makeSinePcm16(freqHz, durationSec, { sampleRate = 16000, amplitude = 12000 } = {}) {
  const n = Math.floor(sampleRate * durationSec);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    const val = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude);
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

function makeTempModelFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-af-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, 'dummy-onnx');
  return { dir, file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('applyHighpassPcm16 strongly attenuates 30Hz rumble while preserving 1kHz speech band', () => {
  const low30 = makeSinePcm16(30, 0.5, { amplitude: 10000 });
  const mid1k = makeSinePcm16(1000, 0.5, { amplitude: 10000 });

  const filteredLow = applyHighpassPcm16(low30, { sampleRate: 16000, cutoffHz: 80 });
  const filteredMid = applyHighpassPcm16(mid1k, { sampleRate: 16000, cutoffHz: 80 });

  // Measure steady-state tail (skip initial 50ms transient).
  const offset = 1600;
  const lowInRms = computePcm16Rms(low30.subarray(offset));
  const lowOutRms = computePcm16Rms(filteredLow.subarray(offset));
  const midInRms = computePcm16Rms(mid1k.subarray(offset));
  const midOutRms = computePcm16Rms(filteredMid.subarray(offset));

  const lowAttenDb = 20 * Math.log10(lowInRms / Math.max(1, lowOutRms));
  const midLossDb = 20 * Math.log10(midInRms / Math.max(1, midOutRms));

  assert.ok(lowAttenDb >= 14, `expected >= 14dB attenuation at 30Hz, got ${lowAttenDb.toFixed(2)}dB`);
  assert.ok(Math.abs(midLossDb) <= 0.5, `expected <= 0.5dB loss at 1kHz, got ${midLossDb.toFixed(2)}dB`);
});

test('applyHighpassPcm16 with continuous state matches whole-buffer filtering', () => {
  const sig = makeSinePcm16(400, 0.2, { amplitude: 8000 });
  const whole = applyHighpassPcm16(sig, { sampleRate: 16000, cutoffHz: 80 });

  const state = createHighpassState();
  const part1 = applyHighpassPcm16(sig.subarray(0, 1600), { sampleRate: 16000, cutoffHz: 80, state });
  const part2 = applyHighpassPcm16(sig.subarray(1600), { sampleRate: 16000, cutoffHz: 80, state });
  const stitched = Buffer.concat([part1, part2]);

  assert.deepEqual(stitched, whole);
});

test('createOnnxSpeechDenoiser supports GTCRN and DPDFNet and falls back cleanly when absent', () => {
  const missing = createOnnxSpeechDenoiser({
    modelPath: path.join(os.tmpdir(), 'definitely-missing-gtcrn.onnx'),
  });
  assert.equal(missing.available, false);
  assert.equal(missing.reason, 'model_not_found');

  const tmpDpdf = makeTempModelFile('dpdfnet2.onnx');
  try {
    let capturedConfig = null;
    const mockLoader = () => ({
      OfflineSpeechDenoiser: class {
        constructor(cfg) {
          capturedConfig = cfg;
        }
        run({ samples, sampleRate }) {
          const out = new Float32Array(samples.length);
          for (let i = 0; i < samples.length; i += 1) out[i] = samples[i] * 0.5;
          return { samples: out, sampleRate };
        }
      },
    });

    const denoiser = createOnnxSpeechDenoiser({
      modelPath: tmpDpdf.file,
      attenuationLimitDb: 12,
      loader: mockLoader,
    });
    assert.equal(denoiser.available, true);
    assert.equal(denoiser.backend, 'sherpa-onnx-dpdfnet');
    assert.equal(capturedConfig.model.dpdfnet.attenuationLimitDb, 12);

    const pcm = makeSinePcm16(1000, 0.1, { amplitude: 10000 });
    const res = denoiser.denoise(pcm, { sampleRate: 16000 });
    assert.equal(res.ok, true);
    assert.equal(res.pcm.length, pcm.length);
    const ratio = computePcm16Rms(res.pcm) / computePcm16Rms(pcm);
    assert.ok(ratio > 0.45 && ratio < 0.55, `expected ~0.5x amplitude, got ${ratio}`);
  } finally {
    tmpDpdf.cleanup();
  }
});

test('createOnnxSileroVad chunks arbitrary PCM lengths into 512-sample frames with remainder buffering', () => {
  const tmpVad = makeTempModelFile('silero_vad.onnx');
  try {
    const fedLengths = [];
    let speechFlag = false;
    const mockLoader = () => ({
      Vad: class {
        acceptWaveform(chunk) {
          fedLengths.push(chunk.length);
        }
        isDetected() { return speechFlag; }
        isEmpty() { return true; }
        reset() { speechFlag = false; }
      },
    });

    const silero = createOnnxSileroVad({
      modelPath: tmpVad.file,
      windowSize: 512,
      loader: mockLoader,
    });
    assert.equal(silero.available, true);
    assert.equal(silero.backend, 'silero-onnx');

    const session = silero.createSession();
    // 300 samples -> buffered, 0 frames fed yet
    const r1 = session.acceptPcm16(float32ToPcm16(new Float32Array(300)));
    assert.equal(r1.framesFed, 0);
    assert.equal(r1.isSpeech, false);

    // +300 samples = 600 -> 1 frame of 512 fed, 88 remainder
    speechFlag = true;
    const r2 = session.acceptPcm16(float32ToPcm16(new Float32Array(300)));
    assert.equal(r2.framesFed, 1);
    assert.equal(r2.isSpeech, true);
    assert.deepEqual(fedLengths, [512]);

    session.reset();
    assert.equal(speechFlag, false);
  } finally {
    tmpVad.cleanup();
  }
});

test('createAutoListenVad with Silero speechDetector rejects high-RMS non-speech noise and triggers on speech', async () => {
  const events = [];
  const methods = [];
  let neuralSpeech = false;

  const speechDetector = {
    backend: 'silero-onnx',
    acceptPcm16() {
      return { isSpeech: neuralSpeech, detected: neuralSpeech, hasSegment: false, framesFed: 1 };
    },
    reset() {},
  };

  const device = {
    audioFormat: 'pcm',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    audioChunks: [],
    audioBytes: 0,
  };

  const vad = createAutoListenVad({
    device,
    speechDetector,
    windowFrames: 2,
    minSpeechFrames: 2,
    silenceDurationMs: 120,
    inactivityTimeoutMs: 5000,
    noSpeechTimeoutMs: 5000,
    onWindowMetrics: ({ method }) => methods.push(method),
    onSpeechEnd: (reason) => events.push(reason),
  });

  vad.start();

  // Loud non-speech noise (RMS >> 180) should NOT trigger when Silero says false.
  const loudNoise = makeSinePcm16(200, 0.06, { amplitude: 8000 });
  device.audioChunks.push(loudNoise, loudNoise);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(vad.hasSpeech(), false);
  assert.equal(events.length, 0);
  assert.ok(methods.includes('silero-onnx'));

  // Now neural VAD detects speech -> then silence -> triggers silence end.
  neuralSpeech = true;
  device.audioChunks.push(loudNoise, loudNoise);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(vad.hasSpeech(), true);

  neuralSpeech = false;
  device.audioChunks.push(loudNoise, loudNoise);
  vad.onFrame();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, ['silence']);
  vad.stop();
});

test('createOnnxSileroVad pools native Vad instances across release() and avoids silence double-counting', () => {
  const tmpVad = makeTempModelFile('silero_vad.onnx');
  try {
    let ctorCount = 0;
    let speechFlag = false;
    let queueLen = 0;
    const mockLoader = () => ({
      Vad: class {
        constructor() { ctorCount += 1; }
        acceptWaveform() {}
        isDetected() { return speechFlag; }
        isEmpty() { return queueLen <= 0; }
        front() { return { samples: new Float32Array(512) }; }
        pop() { queueLen -= 1; }
        reset() { speechFlag = false; queueLen = 0; }
      },
    });

    const silero = createOnnxSileroVad({ modelPath: tmpVad.file, windowSize: 512, loader: mockLoader });
    assert.equal(ctorCount, 1);

    const s1 = silero.createSession();
    // Trailing silence window drains completed segment (queueLen=1) while isDetected() is false.
    speechFlag = false;
    queueLen = 1;
    const res = s1.acceptPcm16(float32ToPcm16(new Float32Array(512)));
    assert.equal(res.hasSegment, true);
    assert.equal(res.isSpeech, false);

    // Releasing s1 returns the native Vad to the pool; s2 reuses it without invoking constructor again.
    s1.release();
    s1.release(); // idempotent
    const s2 = silero.createSession();
    assert.equal(ctorCount, 1);
    s2.release();
  } finally {
    tmpVad.cleanup();
  }
});

test('createOnnxSileroVad defaults maxSpeechDuration to 60s and tracks sub-frame trailingSilenceMs without 300ms over-counting', async () => {
  const tmpVad = makeTempModelFile('silero_vad.onnx');
  try {
    let capturedConfig = null;
    let capturedBufSec = null;
    let callIdx = 0;
    // Simulate a 9-subframe (288ms) window: first 6 sub-frames are speech, last 3 (96ms) are trailing silence.
    const framePattern = [true, true, true, true, true, true, false, false, false];
    const mockLoader = () => ({
      Vad: class {
        constructor(cfg, bufSec) {
          capturedConfig = cfg;
          capturedBufSec = bufSec;
        }
        acceptWaveform() { callIdx += 1; }
        isDetected() {
          const idx = callIdx - 1;
          return idx < framePattern.length ? framePattern[idx] : false;
        }
        isEmpty() { return true; }
        reset() { callIdx = 0; }
      },
    });

    const silero = createOnnxSileroVad({ modelPath: tmpVad.file, windowSize: 512, loader: mockLoader });
    assert.equal(capturedConfig.sileroVad.maxSpeechDuration, 60);
    assert.equal(capturedBufSec, 65);

    const session = silero.createSession();
    const res = session.acceptPcm16(float32ToPcm16(new Float32Array(512 * 9)));
    assert.equal(res.framesFed, 9);
    assert.equal(res.isSpeech, false);
    assert.equal(res.anySpeech, true);
    assert.equal(res.speechSubFrames, 6);
    assert.equal(res.trailingSilenceFrames, 3);
    assert.equal(res.trailingSilenceMs, 96);

    // Verify createAutoListenVad uses exact trailingSilenceMs (96ms) instead of inflating to full 300ms window
    const events = [];
    let windowCall = 0;
    const subFrameDetector = {
      backend: 'silero-onnx',
      acceptPcm16() {
        windowCall += 1;
        if (windowCall === 1) {
          return { isSpeech: true, anySpeech: true, trailingSilenceMs: 0, framesFed: 9 };
        }
        if (windowCall === 2) {
          // Speech stopped 96ms before end of 300ms window -> silence should be 96ms, NOT 300ms
          return { isSpeech: false, anySpeech: true, trailingSilenceMs: 96, framesFed: 9 };
        }
        return { isSpeech: false, anySpeech: false, trailingSilenceMs: 288, framesFed: 9 };
      },
      reset() {},
    };
    const dev = {
      audioFormat: 'pcm',
      audioSampleRate: 16000,
      audioChannels: 1,
      audioFrameDurationMs: 60,
      audioChunks: [],
      audioBytes: 0,
    };
    const vad = createAutoListenVad({
      device: dev,
      speechDetector: subFrameDetector,
      windowFrames: 5,
      minSpeechFrames: 2,
      silenceDurationMs: 900,
      inactivityTimeoutMs: 5000,
      noSpeechTimeoutMs: 5000,
      onSpeechEnd: (reason) => events.push(reason),
    });
    vad.start();
    const framePcm = makeSinePcm16(440, 0.06, { amplitude: 2000 });
    // Window 1: active speech
    for (let i = 0; i < 5; i += 1) dev.audioChunks.push(framePcm);
    vad.onFrame();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(vad.hasSpeech(), true);
    // Window 2: speech trails off with 96ms silence
    for (let i = 0; i < 5; i += 1) dev.audioChunks.push(framePcm);
    vad.onFrame();
    await new Promise((r) => setTimeout(r, 15));
    // Window 3 (+300ms -> 396ms) & Window 4 (+300ms -> 696ms < 900ms): MUST NOT prematurely cut!
    for (let w = 0; w < 2; w += 1) {
      for (let i = 0; i < 5; i += 1) dev.audioChunks.push(framePcm);
      vad.onFrame();
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(events, [], '696ms real silence must NOT prematurely trigger 900ms threshold');
    // Window 5 (+300ms -> 996ms >= 900ms): now triggers cleanly
    for (let i = 0; i < 5; i += 1) dev.audioChunks.push(framePcm);
    vad.onFrame();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(events, ['silence']);
    vad.stop();
    session.release();
  } finally {
    tmpVad.cleanup();
  }
});

test('createOnnxSpeechDenoiser falls back to input PCM on output sampleRate mismatch', () => {
  const tmpModel = makeTempModelFile('dpdfnet48k.onnx');
  try {
    const mockLoader = () => ({
      OfflineSpeechDenoiser: class {
        run({ samples }) {
          return { samples, sampleRate: 48000 };
        }
      },
    });
    const denoiser = createOnnxSpeechDenoiser({ modelPath: tmpModel.file, loader: mockLoader });
    const pcm = makeSinePcm16(1000, 0.05, { amplitude: 8000 });
    const res = denoiser.denoise(pcm, { sampleRate: 16000 });
    assert.equal(res.ok, false);
    assert.deepEqual(res.pcm, pcm);
  } finally {
    tmpModel.cleanup();
  }
});

test('prepareUplinkWav applies preprocessPcm16 before wrapping WAV and gateway exposes audioFrontend status', async () => {
  const frontend = createAudioFrontend({
    highpassHz: 80,
    denoiseEnabled: false,
    sileroVadEnabled: false,
  });
  assert.equal(frontend.getStatus().highpassHz, 80);
  assert.equal(frontend.getStatus().denoiseBackend, 'highpass');
  assert.equal(frontend.getStatus().vadBackend, 'rms');

  const rumble = makeSinePcm16(30, 0.25, { amplitude: 10000 });
  const { wav } = await prepareUplinkWav([rumble], { audioFormat: 'pcm', audioSampleRate: 16000 }, {
    preprocessPcm16: (pcm, opts) => frontend.processUtterancePcm16(pcm, opts).pcm,
  });
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.ok(computePcm16Rms(wav.subarray(44 + 1600)) < computePcm16Rms(rumble.subarray(1600)) * 0.3);

  const gw = createStackChanGateway({ audioFrontend: frontend, lanPresenceProbe: false });
  const status = gw.getStatus();
  assert.equal(status.audioFrontend.highpassHz, 80);
  assert.equal(status.audioFrontend.vadBackend, 'rms');

  const cfg = loadConfigFromEnv({
    STACKCHAN_AUDIO_HIGHPASS_HZ: '100',
    STACKCHAN_ONNX_DENOISE: 'false',
    STACKCHAN_SILERO_VAD_THRESHOLD: '0.6',
  });
  assert.equal(cfg.audioFrontendConfig.highpassHz, 100);
  assert.equal(cfg.audioFrontendConfig.denoiseEnabled, false);
  assert.equal(cfg.audioFrontendConfig.sileroVadThreshold, 0.6);

  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/audioFrontend.mjs'));
  const bundle = buildGatewayBundle();
  assert.ok(bundle.sha256.length === 64);
});
