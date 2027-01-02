import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createAsrTelemetryStore, recordGatewayAsrTurn } from '../src/asrTelemetry.mjs';
import {
  computePcm16RmsDb,
  shouldCaptureAudioDiag,
  createAudioDiagSampler,
  buildEnrichedTurnTraceFields,
} from '../src/audioDiagSampler.mjs';
import { normalizeTurnTraceRecord } from '../src/turnTrace.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';

function makeSinePcm16({ amplitude = 0.25, samples = 3200 } = {}) {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / 16000) * amplitude * 32767);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return buf;
}

test('loadConfigFromEnv enables default stackchan-asr-telemetry.jsonl and stackchan-audio-diag with opt-out', () => {
  const defCfg = loadConfigFromEnv({});
  assert.ok(defCfg.asrTelemetryFile.endsWith(path.join('.web-agent-hub', 'stackchan-asr-telemetry.jsonl')));
  assert.ok(defCfg.audioDiagDir.endsWith(path.join('.web-agent-hub', 'stackchan-audio-diag')));
  assert.equal(defCfg.audioDiagMode, 'anomalies');

  const offCfg = loadConfigFromEnv({ STACKCHAN_ASR_TELEMETRY_FILE: 'off', STACKCHAN_AUDIO_DIAG_DIR: 'false' });
  assert.equal(offCfg.asrTelemetryFile, '');
  assert.equal(offCfg.audioDiagDir, '');
});

test('createAsrTelemetryStore persists JSONL and reloads entries across restarts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-asr-tel-'));
  const logFile = path.join(tmpDir, 'stackchan-asr-telemetry.jsonl');
  try {
    const store1 = createAsrTelemetryStore({ logFile });
    const summary = recordGatewayAsrTurn(store1, {
      streamRes: {
        ok: true,
        text: '',
        reason: 'empty_transcript',
        lastPartial: '你再给我',
        partialsCount: 2,
        metrics: { provider: 'volcengine-ws', model: 'seed-asr', totalMs: 712, audioDurationMs: 3584, denoiseMs: 210, denoiseApplied: true, denoiseBackend: 'sherpa-onnx-gtcrn', denoiseMode: 'online', denoiseDegraded: '' },
      },
      sttResult: { text: '', provider: 'volcengine-ws' },
      sttMs: 712,
      wavLen: 114732,
      transcript: '',
      vadMethod: 'silero-onnx',
      preDenoiseRmsDb: -18.4,
      postDenoiseRmsDb: -21.2,
    });
    assert.equal(summary.reason, 'asr_error');
    assert.equal(summary.lastPartial, '你再给我');
    assert.equal(summary.preDenoiseRmsDb, -18.4);
    assert.equal(summary.postDenoiseRmsDb, -21.2);
    assert.equal(summary.partialsCount, 2);

    await store1.flush();

    // Simulate gateway restart: new store instance reloads persisted JSONL (without leaking transcript text to disk).
    const store2 = createAsrTelemetryStore({ logFile });
    const s2 = store2.getSummary();
    assert.equal(s2.total, 1);
    assert.equal(s2.emptyCount, 0);
    assert.equal(s2.suspectedEmptyCount, 1);
    assert.equal(s2.failed, 1);
    assert.equal(s2.lastAsr.lastPartial, undefined);
    assert.equal(s2.lastAsr.preDenoiseRmsDb, -18.4);
    assert.equal(s2.lastAsr.postDenoiseRmsDb, -21.2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('segment diagnostics survive gateway and bounded JSONL reload without transcripts or untrusted labels', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-asr-segments-'));
  const logFile = path.join(dir, 'asr.jsonl');
  try {
    const store = createAsrTelemetryStore({ logFile, maxLogBytes: 1600 });
    const fields = {
      turnDetectionMode: 'server_vad', vadSilenceMs: 800, finalSegmentsCount: 3, rotatedSessionsCount: 1,
      tailWaitMs: 2350, stitchMode: 'smart', partialSafetyNetUsed: false,
    };
    const summary = recordGatewayAsrTurn(store, {
      streamRes: { metrics: { ...fields, provider: 'volcengine-ws', fallbackUsed: true, reason: 'timeout' } },
      transcript: 'private', sttMs: 3000,
    });
    store.record({ turnDetectionMode: 'private', stitchMode: 'private', lastPartial: 'private' });
    await store.flush();
    const disk = fs.readFileSync(logFile, 'utf8');
    assert.doesNotMatch(disk, /private/);
    assert.ok(Buffer.byteLength(disk) <= 1600);
    const record = createAsrTelemetryStore({ logFile }).getRecent()[1];
    for (const [key, value] of Object.entries(fields)) {
      assert.equal(summary[key], value, key);
      assert.equal(record[key], value, key);
    }
    assert.equal(record.fallbackUsed, true);
    assert.equal(record.reason, 'timeout');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createAudioDiagSampler saves pre/post WAV pairs for anomalies and evicts oldest beyond ring cap', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-audio-diag-'));
  try {
    let fakeNow = 1_700_000_000_000;
    const sampler = createAudioDiagSampler({ dir: tmpDir, mode: 'anomalies', maxSamples: 2, nowImpl: () => (fakeNow += 10) });
    const prePcm = makeSinePcm16({ amplitude: 0.4 });
    const postPcm = makeSinePcm16({ amplitude: 0.2 });

    assert.ok(computePcm16RmsDb(prePcm) > computePcm16RmsDb(postPcm));
    assert.equal(shouldCaptureAudioDiag({ decision: 'empty_asr', durationMs: 1200, transcript: '' }), true);
    assert.equal(shouldCaptureAudioDiag({ decision: 'replied', durationMs: 3584, transcript: '你再给我。' }), true);
    assert.equal(shouldCaptureAudioDiag({ decision: 'replied', durationMs: 3584, transcript: '今天北京天气怎么样，明天会不会下雨呢？' }), false);

    // Normal long reply should not be captured in anomalies mode.
    assert.equal(sampler.enqueueCapture({ decision: 'replied', durationMs: 3500, transcript: '这是一段完整且正常的语音转写内容。', prePcm, postPcm }), null);

    // Capture 3 anomalies -> ring cap of 2 evicts the oldest sample pair.
    const r1 = sampler.enqueueCapture({ decision: 'empty_asr', reason: 'empty_transcript', durationMs: 2400, transcript: '', prePcm, postPcm });
    const r2 = sampler.enqueueCapture({ decision: 'noise_filtered', reason: 'background_noise', durationMs: 1800, transcript: '嗯', prePcm, postPcm });
    const r3 = sampler.enqueueCapture({ decision: 'replied', reason: 'ok', durationMs: 3584, transcript: '你再给我。', prePcm, postPcm });
    await sampler.flush();

    assert.ok(r1 && r2 && r3);
    const files = fs.readdirSync(tmpDir);
    assert.equal(files.includes(r1.preWav), false);
    assert.equal(files.includes(r2.preWav), true);
    assert.equal(files.includes(r2.postWav), true);
    assert.equal(files.includes(r3.preWav), true);
    assert.equal(files.includes(r3.postWav), true);

    // Also verify lazy preparePcm path (off-hot-path async decode) persists pre/post WAV + RMS metadata.
    const r4 = sampler.enqueueCapture({
      decision: 'empty_asr',
      reason: 'empty_transcript',
      durationMs: 2500,
      transcript: '',
      preparePcm: async () => ({ prePcm, postPcm }),
    });
    await sampler.flush();
    assert.ok(r4);
    const meta4 = JSON.parse(fs.readFileSync(path.join(tmpDir, `${r4.id}-meta.json`), 'utf8'));
    assert.equal(meta4.preWav, r4.preWav);
    assert.equal(meta4.postWav, r4.postWav);
    assert.ok(typeof meta4.preDenoiseRmsDb === 'number' && typeof meta4.postDenoiseRmsDb === 'number');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('normalizeTurnTraceRecord preserves enriched denoise, RMS, ASR partials, and diagAudio fields on empty_asr', () => {
  const fields = buildEnrichedTurnTraceFields({
    asrTurnSummary: {
      asrProvider: 'volcengine-ws',
      asrModel: 'seed-asr-realtime-2.5',
      asrUsedStreaming: true,
      asrFallback: false,
      reason: 'empty_transcript',
      audioDurationMs: 2385,
      sttMs: 740,
      partialsCount: 1,
      lastPartial: '为什么米家',
      denoiseMs: 245.5,
      denoiseApplied: true,
      denoiseBackend: 'sherpa-onnx-gtcrn',
      denoiseMode: 'online',
      denoiseDegraded: 'realtime_budget',
    },
    lastDiagnostics: { lastVadMethod: 'silero-onnx' },
    wavLen: 76364,
    sttMs: 740,
    peakRmsDb: -12.1,
    transcript: '',
    savedPrefix: '',
    diagAudio: { id: '1700000000010-abc123', preWav: '1700000000010-abc123-pre.wav', postWav: '1700000000010-abc123-post.wav' },
    audioStats: { preDenoiseRmsDb: -16.2, postDenoiseRmsDb: -24.8 },
  });
  const rec = normalizeTurnTraceRecord({
    deviceId: 'sc-1',
    listenState: 'active',
    ...fields,
    decision: 'empty_asr',
    decisionReason: 'empty_transcript',
  });
  assert.equal(rec.audio.preDenoiseRmsDb, -16.2);
  assert.equal(rec.audio.postDenoiseRmsDb, -24.8);
  assert.equal(rec.audio.denoiseMs, 245.5);
  assert.equal(rec.audio.denoiseApplied, true);
  assert.equal(rec.audio.denoiseDegraded, 'realtime_budget');
  assert.equal(rec.audio.diagAudio.preWav, '1700000000010-abc123-pre.wav');
  assert.equal(rec.asr.provider, 'volcengine-ws');
  assert.equal(rec.asr.sttMs, 740);
  assert.equal(rec.asr.partialsCount, 1);
  assert.equal(rec.asr.lastPartial, '为什么米家');
});
