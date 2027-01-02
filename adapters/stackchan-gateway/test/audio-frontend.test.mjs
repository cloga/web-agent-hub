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
  createAudioFrontendFromOptions,
} from '../src/audioFrontend.mjs';
import { computePcm16Rms, createAutoListenVad } from '../src/vad.mjs';
import { isOverAttenuated } from '../src/asrAudioMetrics.mjs';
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

test('attenuation guard protects near-field speech without tripping on ambient or short audio', () => {
  const pcm = (level, bytes = 1600) => Buffer.alloc(bytes, Buffer.from([level & 255, level >> 8]));
  for (const [input, output, expected] of [
    [400, 40, true], [399, 0, false], [400, 41, false], [600, 60, false],
    [1200, 79, true], [1200, 80, false], [2400, 150, true], [1200, 0, true],
  ]) assert.equal(isOverAttenuated(pcm(input), pcm(output)), expected, `${input} -> ${output}`);
  assert.equal(isOverAttenuated(pcm(1200, 1598), pcm(0, 1598)), false);
});

test('over-attenuated speech uses high-pass PCM for both utterance and streaming ASR', (t) => {
  const model = makeTempModelFile('gtcrn.onnx');
  t.after(model.cleanup);
  const frontend = createAudioFrontend({
    denoiseModelPath: model.file, sileroVadEnabled: false, logger: { warn() {} },
    loader: () => ({ OfflineSpeechDenoiser: class {
      sampleRate = 16000;
      run({ samples, sampleRate }) { return { samples: samples.map((s) => s / 12), sampleRate }; }
    } }),
  });
  const pcm = makeSinePcm16(400, 0.24, { amplitude: 800 });
  const expected = applyHighpassPcm16(pcm);
  const utterance = frontend.processUtterancePcm16(pcm);
  assert.deepEqual(utterance.pcm, expected);
  assert.equal(utterance.denoiseDegraded, 'over_attenuated');
  const stream = frontend.createStreamingDenoiseSession();
  assert.deepEqual(stream.process(pcm, { sampleRate: 16000 }), expected);
  assert.equal(stream.getMetrics().denoiseDegraded, 'over_attenuated');
  assert.equal(frontend.processUtterancePcm16(Buffer.alloc(pcm.length)).denoised, true);
});

test('room-noise pre-roll and short flush tails do not falsely trip over_attenuated', (t) => {
  const model = makeTempModelFile('gtcrn.onnx');
  t.after(model.cleanup);
  let chunkIndex = 0;
  const frontend = createAudioFrontend({
    denoiseModelPath: model.file, sileroVadEnabled: false, logger: { warn() {} },
    loader: () => ({ OfflineSpeechDenoiser: class {
      sampleRate = 16000;
      run({ samples, sampleRate }) {
        chunkIndex += 1;
        // Chunk 1 simulates GTCRN suppressing stationary room-noise pre-roll to near-zero;
        // Chunk 2 simulates normal speech denoising (preserving speech energy).
        if (chunkIndex === 1) return { samples: new Float32Array(samples.length), sampleRate };
        return { samples: samples.map((s) => s * 0.8), sampleRate };
      }
    } }),
  });
  // Amplitude 400 -> RMS ≈ 283 (-41.3 dBFS): typical room-noise pre-roll suppressed by GTCRN.
  const roomNoisePreRoll = makeSinePcm16(300, 0.24, { amplitude: 400 });
  const speechChunk = makeSinePcm16(500, 0.24, { amplitude: 4000 });
  const stream = frontend.createStreamingDenoiseSession();
  stream.process(roomNoisePreRoll, { sampleRate: 16000 });
  assert.equal(stream.getMetrics().denoiseDegraded, '', 'suppressing room-noise pre-roll must not degrade GTCRN');
  stream.process(speechChunk, { sampleRate: 16000 });
  assert.equal(stream.getMetrics().denoiseApplied, true);
  assert.equal(stream.getMetrics().denoiseDegraded, '');
  // Short (<50ms) flush tail at speech amplitude must also not falsely trip over_attenuated.
  const tinyTail = makeSinePcm16(400, 0.016, { amplitude: 8000 });
  assert.equal(frontend.processUtterancePcm16(tinyTail).denoiseDegraded || '', '');
  stream.release();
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

test('streaming denoise defaults on and discards denoised lookback without shifting the current batch', (t) => {
  const model = makeTempModelFile('gtcrn.onnx');
  t.after(model.cleanup);
  const inputs = [];
  const frontend = createAudioFrontend({
    denoiseModelPath: model.file,
    sileroVadEnabled: false,
    loader: () => ({
      OfflineSpeechDenoiser: class {
        sampleRate = 16000;
        run({ samples, sampleRate }) {
          inputs.push(samples.slice());
          const wholeHops = samples.length - samples.length % 256;
          return { samples: samples.subarray(0, wholeHops).map((sample) => sample * 0.5), sampleRate };
        }
      },
    }),
  });
  const source = makeSinePcm16(437, 0.48);
  const filtered = applyHighpassPcm16(source);
  const session = frontend.createStreamingDenoiseSession();
  const first = session.process(source.subarray(0, 7680), { sampleRate: 16000 });
  const second = session.process(source.subarray(7680), { sampleRate: 16000 });
  assert.deepEqual(float32ToPcm16(inputs[0].subarray(0, 3840)), filtered.subarray(0, 7680));
  assert.deepEqual(float32ToPcm16(inputs[1].subarray(0, 5760)), filtered.subarray(7680 - 3840));
  const expected = Buffer.from(filtered);
  for (let i = 0; i < expected.length; i += 2) expected.writeInt16LE(Math.round(expected.readInt16LE(i) / 2), i);
  assert.deepEqual(Buffer.concat([first, second, session.finish()]), expected);
  const { denoiseMs, ...metrics } = session.getMetrics();
  assert.deepEqual(metrics, {
    denoiseChunks: 2, denoiseApplied: true, denoiseBackend: 'sherpa-onnx-gtcrn',
    denoiseMode: 'offline-overlap', denoiseDegraded: '',
  });
  assert.ok(denoiseMs > 0);
  assert.equal(frontend.getStatus().streamingDenoiseEnabled, true);
  assert.equal(frontend.getStatus().streamingDenoiseMode, 'offline-overlap');
});

  test('streaming denoise softens a changing offline splice without replaying any samples', (t) => {
    const model = makeTempModelFile('gtcrn.onnx');
    t.after(model.cleanup);
    const session = createAudioFrontend({
      denoiseModelPath: model.file, highpassHz: 0, sileroVadEnabled: false,
      loader: () => ({
        OfflineSpeechDenoiser: class {
          run({ samples, sampleRate }) {
            const correction = samples.length > 4096 ? 0.125 : 0;
            return { samples: samples.map((sample) => sample + correction), sampleRate };
          }
        },
      }),
    }).createStreamingDenoiseSession();
    const samples = makeSinePcm16(400, 0.24);
    const first = session.process(samples, { sampleRate: 16000 });
    const second = session.process(samples, { sampleRate: 16000 });
    assert.equal(second.length, samples.length);
    assert.equal(second.readInt16LE(0), samples.readInt16LE(0), 'first sample should match the prior offset');
    assert.equal(second.readInt16LE(160), first.readInt16LE(160) + 4096, 'settles to the new offset in 5ms');
    session.release();
  });

  test('streaming-only opt-out preserves high-pass state and whole-utterance denoise', (t) => {
    const model = makeTempModelFile('gtcrn.onnx');
    t.after(model.cleanup);
    let calls = 0;
    const frontend = createAudioFrontend({
      denoiseModelPath: model.file, sileroVadEnabled: false, streamingDenoiseEnabled: false,
      loader: () => ({
        OfflineSpeechDenoiser: class {
          run({ samples, sampleRate }) {
            calls += 1;
            return { samples, sampleRate };
          }
        },
        OnlineSpeechDenoiser: class { constructor() { assert.fail('disabled streaming must not initialize a native handle'); } },
      }),
    });
    const session = frontend.createStreamingDenoiseSession();
    const input = makeSinePcm16(70, 0.48);
    const chunks = [input.subarray(0, 7680), input.subarray(7680)];
    assert.deepEqual(Buffer.concat(chunks.map((pcm) => session.process(pcm, { sampleRate: 16000 }))), applyHighpassPcm16(input));
    assert.equal(session.getMetrics().denoiseChunks, 0);
    assert.equal(frontend.getStatus().streamingDenoiseMode, 'highpass');
    assert.equal(calls, 0);
    assert.equal(frontend.processUtterancePcm16(input).denoised, true);
    assert.equal(calls, 1);
    for (const flag of ['true', 'on', '1', 'false', 'Off', '0']) {
      const env = { STACKCHAN_STREAMING_DENOISE: flag };
      const cfg = loadConfigFromEnv(env);
      const expected = ['true', 'on', '1'].includes(flag);
      assert.equal(createAudioFrontendFromOptions({}, env).getStatus().streamingDenoiseEnabled, expected);
      assert.equal(createAudioFrontendFromOptions({ audioFrontendConfig: cfg.audioFrontendConfig }, {}).getStatus().streamingDenoiseEnabled, expected);
    }
  });

  test('streaming denoise degrades without losing PCM on sustained or hard overrun, exceptions and rate mismatch', (t) => {
    const model = makeTempModelFile('gtcrn.onnx');
    t.after(model.cleanup);
    const cases = [
      { cost: 61, rate: 16000, reason: 'realtime_budget', failureBatch: 1, attempted: 2 },
      { cost: 80, rate: 16000, reason: 'realtime_budget', failureBatch: 0, attempted: 1 },
      { cost: 7, rate: 16000, reason: 'inference_failed', failureBatch: 0, attempted: 1, throws: true },
      { cost: 7, rate: 16000, reason: 'sample_rate_mismatch', failureBatch: 0, attempted: 1, outputRate: 8000 },
      { cost: 7, rate: 8000, reason: 'sample_rate_mismatch', failureBatch: 0, attempted: 0 },
      { cost: 7, rate: 16000, reason: 'invalid_output_length', failureBatch: 0, attempted: 1, truncated: true },
    ];
    for (const { cost, rate, reason, failureBatch, attempted, throws, outputRate, truncated } of cases) {
      let clock = 0;
      let calls = 0;
      const warnings = [];
      const frontend = createAudioFrontend({
        denoiseModelPath: model.file, sileroVadEnabled: false, denoiseNow: () => clock,
        logger: { warn: (message) => warnings.push(message) },
        loader: () => ({
          OfflineSpeechDenoiser: class {
            sampleRate = 16000;
            run({ samples, sampleRate }) {
              clock += cost;
              calls += 1;
              if (throws) throw new Error('mock inference fault');
              return { samples: truncated ? samples.subarray(0, 100) : samples.map((sample) => sample / 2), sampleRate: outputRate ?? sampleRate };
            }
          },
        }),
      });
      const pcm = makeSinePcm16(425, 0.12, { sampleRate: rate });
      const expected = applyHighpassPcm16(Buffer.concat([pcm, pcm, pcm]), { sampleRate: rate });
      const session = frontend.createStreamingDenoiseSession();
      for (let i = 0; i < 3; i += 1) {
        const out = session.process(pcm, { sampleRate: rate });
        if (i >= failureBatch) assert.deepEqual(out, expected.subarray(pcm.length * i, pcm.length * (i + 1)), reason);
      }
      const metrics = session.getMetrics();
      assert.equal(metrics.denoiseDegraded, reason);
      assert.equal(metrics.denoiseMs, cost * attempted);
      assert.equal(metrics.denoiseChunks, attempted);
      assert.equal(calls, attempted);
      assert.equal(metrics.denoiseApplied, failureBatch === 1);
      assert.ok(warnings.some((message) => message.includes(reason)));
      session.release();
    }
  });

  test('online buffering returns exactly the withheld samples on failure and resets for the next turn', (t) => {
    const model = makeTempModelFile('gtcrn.onnx');
    t.after(model.cleanup);
    let resets = 0;
    let constructions = 0;
    const frontend = createAudioFrontend({
      denoiseModelPath: model.file, sileroVadEnabled: false, highpassHz: 0, logger: { warn() {} },
      loader: () => ({
        OnlineSpeechDenoiser: class {
          sampleRate = 16000;
          frameShiftInSamples = 256;
          buffered = false;
          constructor() { constructions += 1; }
          run() {
            if (this.buffered) throw new Error('native fault after a buffered chunk');
            this.buffered = true;
            return { samples: new Float32Array(0), sampleRate: 0 };
          }
          flush() { return { samples: new Float32Array(100), sampleRate: 16000 }; }
          reset() { this.buffered = false; resets += 1; }
        },
      }),
    });
    const input = makeSinePcm16(401, 100 / 16000);
    const session = frontend.createStreamingDenoiseSession();
    assert.equal(session.process(input, { sampleRate: 16000 }).length, 0);
    assert.deepEqual(session.process(input, { sampleRate: 16000 }), Buffer.concat([input, input]));
    assert.equal(session.getMetrics().denoiseDegraded, 'inference_failed');
    assert.equal(session.finish().length, 0);
    assert.equal(resets, 1);
    const next = frontend.createStreamingDenoiseSession();
    assert.equal(next.process(input, { sampleRate: 16000 }).length, 0);
    assert.equal(next.finish().length, input.length);
    assert.equal(resets, 2);
    const aborted = frontend.createStreamingDenoiseSession();
    aborted.process(input, { sampleRate: 16000 });
    aborted.release();
    aborted.release();
    assert.equal(aborted.finish().length, 0);
    assert.equal(resets, 3);
    assert.equal(constructions, 1, 'abort, failure and finish must return the same isolated handle');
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
    for (const [limit, expected] of [[6, 6], [100, 20], [0, 12]]) {
      createOnnxSpeechDenoiser({ modelPath: tmpDpdf.file, attenuationLimitDb: limit, loader: mockLoader });
      assert.equal(capturedConfig.model.dpdfnet.attenuationLimitDb, expected);
    }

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
