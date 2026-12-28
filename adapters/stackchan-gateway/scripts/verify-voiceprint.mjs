#!/usr/bin/env node
/**
 * Quantified local voiceprint verification & benchmark harness.
 *
 * Evaluates:
 *   1. Same-Speaker True Accept Rate (TAR, target >= 90%) across different utterances
 *   2. Cross-Speaker False Accept Rate (FAR, target <= 5%)
 *   3. Background noise / non-enrolled rejection under `enrolled_only` (target = 100%)
 *   4. Per-utterance extraction + matching latency (p50 / p95 / max in ms)
 *
 * Usage:
 *   node adapters/stackchan-gateway/scripts/verify-voiceprint.mjs
 *   node adapters/stackchan-gateway/scripts/verify-voiceprint.mjs --samples-dir /path/to/wavs
 *   (WAV naming in --samples-dir: <speaker>_1.wav, <speaker>_2.wav, ..., noise_1.wav)
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSpeakerProfileStore, DEFAULT_VOICEPRINT_MIN_SCORE } from '../src/speakerProfile.mjs';
import { createOnnxVoiceprintExtractor, DEFAULT_ONNX_MODEL_PATH } from '../src/onnxVoiceprint.mjs';

function synthVocalPcm16({ f0, formants, durationSec = 2.0, sampleRate = 16000, amp = 8000, noiseAmp = 0, seed = 1 }) {
  const n = Math.floor(durationSec * sampleRate);
  const buf = Buffer.alloc(n * 2);
  let rng = seed >>> 0;
  const nextRand = () => {
    rng = (1664525 * rng + 1013904223) >>> 0;
    return (rng / 0xffffffff) * 2 - 1;
  };
  for (let i = 0; i < n; i += 1) {
    const t = i / sampleRate;
    const env = 0.65 + 0.35 * Math.sin(2 * Math.PI * (2.5 + (seed % 3)) * t);
    let val = 0;
    for (let k = 1; k <= 6; k += 1) {
      const freq = f0 * k;
      let weight = 1 / k;
      for (const fm of formants) {
        const dist = (freq - fm) / 260;
        weight += 1.4 * Math.exp(-dist * dist);
      }
      val += weight * Math.sin(2 * Math.PI * freq * t + (seed * 0.37 * k));
    }
    const sample = Math.max(-32767, Math.min(32767, Math.round(env * (amp / 4.5) * val + noiseAmp * nextRand())));
    buf.writeInt16LE(sample, i * 2);
  }
  return buf;
}

function buildSyntheticDataset() {
  const speakers = [
    { name: 'speaker_male_low', f0: 125, formants: [450, 1150, 2400] },
    { name: 'speaker_female_high', f0: 260, formants: [780, 2200, 3200] },
    { name: 'speaker_mid', f0: 185, formants: [620, 1850, 2900] },
  ];
  const enroll = [];
  const sameTests = [];
  const noiseTests = [];
  speakers.forEach((sp, idx) => {
    enroll.push({ speaker: sp.name, pcm: synthVocalPcm16({ ...sp, seed: idx * 10 + 1 }) });
    sameTests.push({ speaker: sp.name, label: `${sp.name}_clean`, pcm: synthVocalPcm16({ ...sp, f0: sp.f0 * 1.03, seed: idx * 10 + 2 }) });
    sameTests.push({ speaker: sp.name, label: `${sp.name}_noisy`, pcm: synthVocalPcm16({ ...sp, f0: sp.f0 * 0.98, noiseAmp: 300, seed: idx * 10 + 3 }) });
  });
  // Unenrolled impostor + pure background noise
  noiseTests.push({ label: 'impostor_voice', pcm: synthVocalPcm16({ f0: 340, formants: [950, 2600, 3600], seed: 99 }) });
  noiseTests.push({ label: 'quiet_room_noise', pcm: synthVocalPcm16({ f0: 60, formants: [120], amp: 30, noiseAmp: 40, seed: 101 }) });
  return { enroll, sameTests, noiseTests };
}

function loadSamplesDir(dir) {
  const files = fs.readdirSync(dir).filter((f) => /\.wav$/i.test(f)).sort();
  const bySpeaker = new Map();
  const noiseTests = [];
  for (const file of files) {
    const pcm = fs.readFileSync(path.join(dir, file));
    const base = file.replace(/\.wav$/i, '');
    if (/^(?:noise|bg|impostor)/i.test(base)) {
      noiseTests.push({ label: base, pcm });
      continue;
    }
    const speaker = base.replace(/[_-]\d+$/, '');
    if (!bySpeaker.has(speaker)) bySpeaker.set(speaker, []);
    bySpeaker.get(speaker).push({ label: base, pcm });
  }
  const enroll = [];
  const sameTests = [];
  for (const [speaker, items] of bySpeaker.entries()) {
    if (items.length === 0) continue;
    enroll.push({ speaker, pcm: items[0].pcm });
    for (let i = 1; i < items.length; i += 1) {
      sameTests.push({ speaker, label: items[i].label, pcm: items[i].pcm });
    }
  }
  return { enroll, sameTests, noiseTests };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export async function runVoiceprintBenchmark({ samplesDir = '', modelPath = DEFAULT_ONNX_MODEL_PATH, requireOnnx = false } = {}) {
  const onnx = createOnnxVoiceprintExtractor({ modelPath });
  if (requireOnnx && !onnx.available) {
    throw new Error(`ONNX voiceprint extractor required but unavailable (reason: ${onnx.reason}, model: ${onnx.modelPath})`);
  }
  const minScore = onnx.available ? onnx.minScore : DEFAULT_VOICEPRINT_MIN_SCORE;
  const store = createSpeakerProfileStore({
    gatePolicy: 'enrolled_only',
    minScore,
    externalExtractor: onnx.available ? onnx.extract : null,
    backend: onnx.backend,
  });

  const dataset = samplesDir ? loadSamplesDir(samplesDir) : buildSyntheticDataset();
  for (const item of dataset.enroll) {
    const res = await store.enroll(item.speaker, item.pcm);
    if (!res.ok) throw new Error(`Enroll failed for ${item.speaker}: ${res.error}`);
  }

  const latencies = [];
  let sameCorrect = 0;
  const sameDetails = [];
  for (const item of dataset.sameTests) {
    const t0 = performance.now();
    const res = await store.identify(item.pcm);
    latencies.push(performance.now() - t0);
    const ok = res.matched && res.speakerName === item.speaker;
    if (ok) sameCorrect += 1;
    sameDetails.push({ label: item.label, expected: item.speaker, got: res.speakerName || '(none)', score: res.score, ok });
  }

  let falseAccepts = 0;
  let crossTrials = 0;
  const noiseDetails = [];
  for (const item of dataset.noiseTests) {
    const t0 = performance.now();
    const res = await store.identify(item.pcm);
    latencies.push(performance.now() - t0);
    crossTrials += 1;
    if (res.matched || !res.shouldDrop) falseAccepts += 1;
    noiseDetails.push({ label: item.label, matched: res.matched, got: res.speakerName || '(none)', score: res.score, dropped: res.shouldDrop });
  }

  latencies.sort((a, b) => a - b);
  const tar = dataset.sameTests.length ? sameCorrect / dataset.sameTests.length : 1;
  const far = crossTrials ? falseAccepts / crossTrials : 0;
  const p50Ms = Number(percentile(latencies, 50).toFixed(2));
  const p95Ms = Number(percentile(latencies, 95).toFixed(2));
  const passed = tar >= 0.9 && far <= 0.05;

  return {
    backend: onnx.backend,
    onnxAvailable: onnx.available,
    onnxReason: onnx.reason,
    minScore,
    enrolledSpeakers: dataset.enroll.length,
    sameTrials: dataset.sameTests.length,
    tar: Number((tar * 100).toFixed(1)),
    crossTrials,
    far: Number((far * 100).toFixed(1)),
    p50Ms,
    p95Ms,
    passed,
    sameDetails,
    noiseDetails,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const dirIdx = args.indexOf('--samples-dir');
  const samplesDir = dirIdx >= 0 ? args[dirIdx + 1] : '';
  const requireOnnx = args.includes('--require-onnx');
  const report = await runVoiceprintBenchmark({ samplesDir, requireOnnx });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.passed ? 0 : 1);
}
