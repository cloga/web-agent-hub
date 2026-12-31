import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { wrapPcm16AsWav } from './speechErrors.mjs';

export const DEFAULT_AUDIO_DIAG_MAX_SAMPLES = 20;
export const DEFAULT_AUDIO_DIAG_MAX_BYTES = 40 * 1024 * 1024;
export const DEFAULT_AUDIO_DIAG_MODE = 'anomalies';

/**
 * Compute RMS in dBFS for 16-bit signed little-endian PCM audio.
 */
export function computePcm16RmsDb(pcmBuffer) {
  if (!Buffer.isBuffer(pcmBuffer) || pcmBuffer.length < 2) return null;
  const samples = Math.floor(pcmBuffer.length / 2);
  if (samples <= 0) return null;
  let sumSq = 0;
  for (let i = 0; i < samples * 2; i += 2) {
    const s = pcmBuffer.readInt16LE(i) / 32768;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / samples);
  if (!Number.isFinite(rms) || rms <= 0) return -96;
  return Math.round(20 * Math.log10(Math.min(1, rms)) * 10) / 10;
}

export function shouldCaptureAudioDiag({ decision = '', durationMs = 0, transcript = '', mode = DEFAULT_AUDIO_DIAG_MODE } = {}) {
  const normMode = String(mode || DEFAULT_AUDIO_DIAG_MODE).trim().toLowerCase();
  if (normMode === 'off' || normMode === 'none' || normMode === 'false' || normMode === '0') return false;
  if (normMode === 'all') return true;
  const d = String(decision || '').trim().toLowerCase();
  if (d === 'empty_asr' || d === 'noise_filtered' || d === 'stt_error') return true;
  // Capture suspiciously short transcripts on >= 2s utterances (e.g. 3.5s audio -> 5 chars).
  if (Number(durationMs) >= 2000 && String(transcript || '').trim().length <= 12) return true;
  return false;
}

/**
 * Bounded 0600 ring-buffer sampler saving pre-denoise and post-denoise WAV pairs
 * for offline verification of empty_asr / short-transcript anomalies.
 * All disk writes run fire-and-forget on a serialized async queue (zero voice-path latency).
 */
export function createAudioDiagSampler({
  dir = '',
  mode = DEFAULT_AUDIO_DIAG_MODE,
  maxSamples = DEFAULT_AUDIO_DIAG_MAX_SAMPLES,
  maxBytes = DEFAULT_AUDIO_DIAG_MAX_BYTES,
  logger = console,
  nowImpl = Date.now,
} = {}) {
  const resolvedDir = String(dir || '').trim();
  const normMode = String(mode || DEFAULT_AUDIO_DIAG_MODE).trim().toLowerCase() || DEFAULT_AUDIO_DIAG_MODE;
  const enabled = Boolean(resolvedDir && !['0', 'false', 'off', 'none', 'no'].includes(normMode));
  const sampleCap = Math.max(2, Math.min(200, Math.floor(Number(maxSamples) || DEFAULT_AUDIO_DIAG_MAX_SAMPLES)));
  const byteCap = Math.max(1024 * 1024, Math.min(200 * 1024 * 1024, Math.floor(Number(maxBytes) || DEFAULT_AUDIO_DIAG_MAX_BYTES)));

  let dirReady = false;
  let warnLogged = false;
  let writeQueue = Promise.resolve();
  let capturedCount = 0;

  async function enforceRingBudget() {
    const names = await fs.promises.readdir(resolvedDir);
    const groups = new Map();
    let totalBytes = 0;
    for (const name of names) {
      const m = /^(\d{13}-[0-9a-f]{6})-(pre|post|meta)\.(wav|json)$/.exec(name);
      if (!m) continue;
      const key = m[1];
      const abs = path.join(resolvedDir, name);
      let stat;
      try { stat = await fs.promises.stat(abs); } catch { continue; }
      if (!stat.isFile()) continue;
      totalBytes += stat.size;
      let g = groups.get(key);
      if (!g) {
        g = { key, files: [], bytes: 0 };
        groups.set(key, g);
      }
      g.files.push(abs);
      g.bytes += stat.size;
    }
    const ordered = [...groups.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    while (ordered.length > sampleCap || totalBytes > byteCap) {
      const oldest = ordered.shift();
      if (!oldest) break;
      totalBytes -= oldest.bytes;
      for (const file of oldest.files) {
        try { await fs.promises.unlink(file); } catch { /* ignore */ }
      }
    }
  }

  function enqueueCapture({
    decision = '',
    reason = '',
    durationMs = 0,
    transcript = '',
    prePcm = null,
    postPcm = null,
    preparePcm = null,
    sampleRate = 16000,
    channels = 1,
    meta = null,
    force = false,
  } = {}) {
    if (!enabled) return null;
    if (!force && !shouldCaptureAudioDiag({ decision, durationMs, transcript, mode: normMode })) return null;
    const hasPre = Buffer.isBuffer(prePcm) && prePcm.length > 0;
    const hasPost = Buffer.isBuffer(postPcm) && postPcm.length > 0;
    const hasLazy = typeof preparePcm === 'function';
    if (!hasPre && !hasPost && !hasLazy) return null;

    const id = `${String(nowImpl()).padStart(13, '0')}-${crypto.randomBytes(3).toString('hex')}`;
    const preName = (hasPre || hasLazy) ? `${id}-pre.wav` : '';
    const postName = (hasPost || hasLazy) ? `${id}-post.wav` : '';
    const preCopy = hasPre ? Buffer.from(prePcm) : null;
    const postCopy = hasPost ? Buffer.from(postPcm) : null;
    const sr = Math.max(8000, Math.min(48000, Math.floor(Number(sampleRate) || 16000)));
    const ch = Math.max(1, Math.min(2, Math.floor(Number(channels) || 1)));

    writeQueue = writeQueue.then(async () => {
      let finalPre = preCopy;
      let finalPost = postCopy;
      let extraMeta = null;
      if (!finalPre && !finalPost && hasLazy) {
        const prepared = await preparePcm().catch(() => null);
        if (prepared?.prePcm?.length) finalPre = Buffer.from(prepared.prePcm);
        if (prepared?.postPcm?.length) finalPost = Buffer.from(prepared.postPcm);
        if (prepared?.meta && typeof prepared.meta === 'object') extraMeta = prepared.meta;
      }
      if (!finalPre && !finalPost) return;
      if (!dirReady) {
        await fs.promises.mkdir(resolvedDir, { recursive: true, mode: 0o700 });
        dirReady = true;
      }
      const actualPreName = finalPre ? preName : '';
      const actualPostName = finalPost ? postName : '';
      if (finalPre) {
        const prePath = path.join(resolvedDir, actualPreName);
        await fs.promises.writeFile(prePath, wrapPcm16AsWav(finalPre, { sampleRate: sr, channels: ch }), { mode: 0o600 });
      }
      if (finalPost) {
        const postPath = path.join(resolvedDir, actualPostName);
        await fs.promises.writeFile(postPath, wrapPcm16AsWav(finalPost, { sampleRate: sr, channels: ch }), { mode: 0o600 });
      }
      const metaPath = path.join(resolvedDir, `${id}-meta.json`);
      const preRmsDb = finalPre ? computePcm16RmsDb(finalPre) : null;
      const postRmsDb = finalPost ? computePcm16RmsDb(finalPost) : null;
      const metaPayload = {
        id,
        ts: new Date(nowImpl()).toISOString(),
        decision: String(decision || ''),
        reason: String(reason || ''),
        durationMs: Number(durationMs) || 0,
        transcript: String(transcript || '').slice(0, 200),
        sampleRate: sr,
        channels: ch,
        preWav: actualPreName,
        postWav: actualPostName,
        ...(preRmsDb !== null ? { preDenoiseRmsDb: preRmsDb } : {}),
        ...(postRmsDb !== null ? { postDenoiseRmsDb: postRmsDb } : {}),
        ...(meta && typeof meta === 'object' ? meta : {}),
        ...(extraMeta || {}),
      };
      await fs.promises.writeFile(metaPath, `${JSON.stringify(metaPayload)}\n`, { encoding: 'utf8', mode: 0o600 });
      capturedCount += 1;
      await enforceRingBudget();
    }).catch((err) => {
      if (!warnLogged) {
        warnLogged = true;
        logger?.warn?.(`[audio-diag] failed to persist audio sample (${resolvedDir}): ${err?.message || err}`);
      }
    });

    return { id, preWav: preName, postWav: postName };
  }

  return {
    enabled,
    dir: resolvedDir,
    mode: normMode,
    enqueueCapture,
    flush: () => writeQueue,
    getStatus: () => ({ enabled, dir: resolvedDir || null, mode: normMode, maxSamples: sampleCap, maxBytes: byteCap, capturedCount }),
  };
}

export function buildEnrichedTurnTraceFields({
  asrTurnSummary = null,
  lastDiagnostics = null,
  wavLen = 0,
  sttMs = 0,
  peakRmsDb = null,
  transcript = '',
  savedPrefix = '',
  diagAudio = null,
  audioStats = null,
} = {}) {
  const durationMs = asrTurnSummary?.audioDurationMs ?? (wavLen > 0 ? Math.round((wavLen / 32000) * 1000) : null);
  const preRms = audioStats?.preDenoiseRmsDb ?? asrTurnSummary?.preDenoiseRmsDb ?? null;
  const postRms = audioStats?.postDenoiseRmsDb ?? asrTurnSummary?.postDenoiseRmsDb ?? null;
  return {
    audio: {
      durationMs,
      vadMethod: lastDiagnostics?.lastVadMethod || '',
      peakRmsDb,
      ...(preRms !== null ? { preDenoiseRmsDb: preRms } : {}),
      ...(postRms !== null ? { postDenoiseRmsDb: postRms } : {}),
      ...(asrTurnSummary?.denoiseMs !== undefined ? { denoiseMs: asrTurnSummary.denoiseMs } : {}),
      ...(asrTurnSummary?.denoiseApplied !== undefined ? { denoiseApplied: asrTurnSummary.denoiseApplied } : {}),
      ...(asrTurnSummary?.denoiseBackend ? { denoiseBackend: asrTurnSummary.denoiseBackend } : {}),
      ...(asrTurnSummary?.denoiseMode ? { denoiseMode: asrTurnSummary.denoiseMode } : {}),
      ...(asrTurnSummary?.denoiseDegraded ? { denoiseDegraded: asrTurnSummary.denoiseDegraded } : {}),
      ...(diagAudio ? { diagAudio } : {}),
    },
    asr: {
      transcript,
      mergedPrefix: savedPrefix,
      reason: asrTurnSummary?.reason || '',
      ...(asrTurnSummary?.asrProvider ? { provider: asrTurnSummary.asrProvider } : {}),
      ...(asrTurnSummary?.asrModel ? { model: asrTurnSummary.asrModel } : {}),
      ...(asrTurnSummary?.sttMs !== undefined ? { sttMs: asrTurnSummary.sttMs } : (sttMs > 0 ? { sttMs } : {})),
      ...(asrTurnSummary?.asrUsedStreaming !== undefined ? { usedStreaming: asrTurnSummary.asrUsedStreaming } : {}),
      ...(asrTurnSummary?.asrFallback !== undefined ? { fallbackUsed: asrTurnSummary.asrFallback } : {}),
      ...(asrTurnSummary?.partialsCount !== undefined ? { partialsCount: asrTurnSummary.partialsCount } : {}),
      ...(asrTurnSummary?.lastPartial ? { lastPartial: asrTurnSummary.lastPartial } : {}),
    },
  };
}
