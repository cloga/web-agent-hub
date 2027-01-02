import { pcm16ToFloat32 } from './onnxVoiceprint.mjs';
import { isOverAttenuated } from './asrAudioMetrics.mjs';

const EMPTY = Buffer.alloc(0);
const LOOKBACK_MS = 120;
const SPLICE_MS = 5;
const GTCRN_TAIL_MS = 16;
const DPDFNET_TAIL_MS = 120;
const MAX_BATCH_MS = 480;
const HARD_BUDGET_MS = 80;
const MAX_RTF = 0.5;

export function parseStreamingDenoiseEnabled(value, logger = console) {
  const flag = String(value ?? '').trim().toLowerCase();
  if (['false', 'off', '0'].includes(flag)) return false;
  if (!['', 'true', 'on', '1'].includes(flag)) {
    logger?.warn?.('[audio-frontend] invalid STACKCHAN_STREAMING_DENOISE; expected on/off, defaulting to on');
  }
  return true;
}

// Prewarm one independent native handle at startup. Concurrent turns can use
// the existing offline model without loading more native models mid-utterance.
export function createOnlineDenoiserPool(createInstance, logger) {
  let idle = createInstance();
  if (!(idle.sampleRate > 0) || !(idle.frameShiftInSamples > 0) ||
      !['run', 'flush', 'reset'].every((key) => typeof idle[key] === 'function')) {
    throw new Error('Unsupported OnlineSpeechDenoiser interface');
  }
  return () => {
    const instance = idle;
    if (!instance) return null;
    idle = null;
    return {
      instance,
      release() {
        try {
          instance.reset();
          idle = instance;
        } catch (err) {
          logger?.warn?.(`[audio-frontend] discarding online denoiser after reset failure: ${err?.message || err}`);
        }
      },
    };
  };
}

export function createStreamingDenoiseSession({
  enabled, denoiser, filter, fallbackBackend, toPcm16, now = () => performance.now(), logger,
}) {
  let lease = null;
  let closed = false;
  let inputRate = null;
  let lookback = EMPTY;
  let pending = EMPTY;
  let previousEnd = null;
  let slowBatches = 0;
  const metrics = {
    denoiseMs: 0, denoiseChunks: 0, denoiseApplied: false, denoiseBackend: fallbackBackend,
    denoiseMode: fallbackBackend, denoiseDegraded: '',
  };
  const canDenoise = enabled && (denoiser.available || denoiser.acquireOnline);
  const releaseModel = () => {
    lease?.release();
    lease = null;
  };
  const release = () => {
    closed = true;
    releaseModel();
    lookback = pending = EMPTY;
  };
  const degrade = (reason, pcm, err) => {
    metrics.denoiseDegraded = reason;
    logger?.warn?.(`[audio-frontend] streaming denoise fell back to ${fallbackBackend}: ${reason}${err ? ` (${err.message || err})` : ''}`);
    const output = pending.length ? Buffer.concat([pending, pcm]) : pcm;
    releaseModel();
    lookback = pending = EMPTY;
    return output;
  };
  const bypass = (pcm) => {
    if (closed) return EMPTY;
    return canDenoise && !metrics.denoiseDegraded ? degrade('not_pcm16', pcm) : pcm;
  };
  const spend = (startedAt) => {
    const elapsed = now() - startedAt;
    metrics.denoiseMs += elapsed;
    return elapsed;
  };
  const applied = (pcm, mode) => {
    if (pcm.length) {
      metrics.denoiseApplied = true;
      metrics.denoiseBackend = denoiser.backend;
      metrics.denoiseMode = mode;
    }
    return pcm;
  };
  const process = (pcm, { sampleRate, channels = 1 }) => {
    if (closed) return EMPTY;
    if (pcm.length % 2) return bypass(pcm);
    const filtered = filter(pcm, sampleRate);
    if (!filtered.length || !canDenoise || metrics.denoiseDegraded) return filtered;
    if (channels !== 1) return degrade('not_mono', filtered);
    if (inputRate === null) {
      inputRate = sampleRate;
      lease = denoiser.acquireOnline?.() ?? null;
    }
    const modelRate = lease?.instance.sampleRate ?? denoiser.sampleRate;
    if (sampleRate !== inputRate || (modelRate && modelRate !== sampleRate)) {
      return degrade('sample_rate_mismatch', filtered);
    }
    if (!lease && !denoiser.available) return degrade('online_pool_busy', filtered);
    const audioMs = filtered.length * 500 / sampleRate;
    if (audioMs > MAX_BATCH_MS) return degrade('oversized_batch', filtered);

    const startedAt = now();
    metrics.denoiseChunks += 1;
    let output;
    let nextPending = EMPTY;
    let reason = '';
    let fault;
    try {
      if (lease) {
        const offered = pending.length ? Buffer.concat([pending, filtered]) : filtered;
        const res = lease.instance.run({ samples: pcm16ToFloat32(filtered).samples, sampleRate, enableExternalBuffer: true });
        const bytes = res?.samples?.length * 2;
        const outstanding = offered.length - bytes;
        // Sherpa uses sampleRate=0 with an empty array while filling the first hop.
        if (res?.sampleRate !== sampleRate && !(bytes === 0 && res.sampleRate === 0)) reason = 'sample_rate_mismatch';
        else if (!Number.isFinite(bytes) || outstanding < 0 || outstanding >= lease.instance.frameShiftInSamples * 4) reason = 'invalid_output_length';
        else {
          output = toPcm16(res.samples);
          if (isOverAttenuated(offered.subarray(0, bytes), output)) reason = 'over_attenuated';
          else nextPending = Buffer.from(offered.subarray(bytes));
        }
      } else {
        const input = lookback.length ? Buffer.concat([lookback, filtered]) : filtered;
        // Offline ISTFT rounds down to a whole hop. DPDFNet additionally
        // shifts its waveform and zero-fills the end. Crop the padded tail.
        const tailMs = denoiser.modelType === 'dpdfnet' ? DPDFNET_TAIL_MS : GTCRN_TAIL_MS;
        const padded = Buffer.concat([input, Buffer.alloc(2 * Math.ceil(sampleRate * tailMs / 1000))]);
        const res = denoiser.denoise(padded, { sampleRate });
        if (!res.ok) reason = res.reason || 'inference_failed';
        else if (res.pcm.length < input.length || res.pcm.length > padded.length) reason = 'invalid_output_length';
        else {
          output = res.pcm.subarray(lookback.length, input.length);
          if (isOverAttenuated(filtered, output)) reason = 'over_attenuated';
          if (lookback.length) {
            // Both values describe the same sample, immediately before this
            // batch. Fade out their difference instead of replaying history.
            const delta = previousEnd - res.pcm.readInt16LE(lookback.length - 2);
            const span = Math.min(output.length / 2, Math.round(sampleRate * SPLICE_MS / 1000));
            for (let i = 0; delta && i < span; i += 1) {
              const value = output.readInt16LE(i * 2) + Math.round(delta * (1 - i / span));
              output.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i * 2);
            }
          }
          previousEnd = output.readInt16LE(output.length - 2);
          lookback = Buffer.from(input.subarray(-2 * Math.round(sampleRate * LOOKBACK_MS / 1000)));
        }
      }
    } catch (err) {
      reason = 'inference_failed';
      fault = err;
    }
    const elapsed = spend(startedAt);
    if (reason) return degrade(reason, filtered, fault);
    slowBatches = elapsed > audioMs * MAX_RTF ? slowBatches + 1 : 0;
    if (elapsed >= HARD_BUDGET_MS || slowBatches >= 2) return degrade('realtime_budget', filtered);
    pending = nextPending;
    return applied(output, lease ? 'online' : 'offline-overlap');
  };
  const finish = () => {
    try {
      if (closed || !lease || !pending.length) return EMPTY;
      const startedAt = now();
      let output;
      let reason = '';
      let fault;
      try {
        const res = lease.instance.flush();
        if (res?.sampleRate !== inputRate) reason = 'sample_rate_mismatch';
        else if (res?.samples?.length * 2 !== pending.length) reason = 'invalid_output_length';
        else output = toPcm16(res.samples);
      } catch (err) {
        reason = 'inference_failed';
        fault = err;
      }
      const elapsed = spend(startedAt);
      if (reason) return degrade(reason, EMPTY, fault);
      if (elapsed >= HARD_BUDGET_MS) return degrade('realtime_budget', EMPTY);
      if (isOverAttenuated(pending, output)) return degrade('over_attenuated', EMPTY);
      return applied(output, 'online');
    } finally {
      release();
    }
  };
  return {
    process, finish, release, bypass, getMetrics: () => ({ ...metrics }),
    get neuralActive() { return Boolean(canDenoise && !metrics.denoiseDegraded); },
  };
}
