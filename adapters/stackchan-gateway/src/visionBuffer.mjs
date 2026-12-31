/**
 * Lightweight zero-dependency JPEG ring buffer with retention pruning,
 * uniform keyframe sampling, and L1-fingerprint visual change detection.
 */

const FINGERPRINT_BUCKETS = 64;
const SAMPLES_PER_BUCKET = 8;

export function computeFingerprint(buf) {
  const vec = new Float32Array(FINGERPRINT_BUCKETS);
  const len = buf.length;
  if (len === 0) {
    return vec;
  }

  for (let b = 0; b < FINGERPRINT_BUCKETS; b += 1) {
    const start = Math.floor((b * len) / FINGERPRINT_BUCKETS);
    const end = Math.max(start + 1, Math.floor(((b + 1) * len) / FINGERPRINT_BUCKETS));
    const span = end - start;
    const count = Math.min(span, SAMPLES_PER_BUCKET);
    let sum = 0;
    for (let s = 0; s < count; s += 1) {
      const idx = start + Math.floor(((s + 0.5) * span) / count);
      sum += buf[idx];
    }
    vec[b] = sum / (count * 255);
  }
  return vec;
}

export function computeL1Distance(a, b) {
  let diff = 0;
  for (let i = 0; i < FINGERPRINT_BUCKETS; i += 1) {
    diff += Math.abs(a[i] - b[i]);
  }
  return diff / FINGERPRINT_BUCKETS;
}

function toPublicFrame(entry) {
  return {
    ts: entry.ts,
    data: entry.data,
    size: entry.size,
    changeScore: entry.changeScore,
    meta: entry.meta,
  };
}

export function createVisionRingBuffer({
  maxAgeMs = 30_000,
  maxFrames = 60,
  maxTotalBytes = 4 * 1024 * 1024,
  changeThreshold = 0.18,
  onChange = null,
  now = () => Date.now(),
} = {}) {
  const frames = [];
  const waiters = new Set();
  let totalBytes = 0;

  const prune = (currentTs = now()) => {
    const minTs = currentTs - maxAgeMs;
    while (frames.length > 0 && frames[0].ts < minTs) {
      totalBytes -= frames.shift().size;
    }
    while (frames.length > maxFrames || totalBytes > maxTotalBytes) {
      totalBytes -= frames.shift().size;
    }
  };

  const push = (jpegBuffer, meta = {}) => {
    if (!Buffer.isBuffer(jpegBuffer) || jpegBuffer.length === 0) {
      return {
        stored: false,
        reason: 'invalid_buffer',
        count: frames.length,
      };
    }

    if (jpegBuffer.length > maxTotalBytes) {
      return {
        stored: false,
        reason: 'frame_too_large',
        size: jpegBuffer.length,
        count: frames.length,
      };
    }

    const ts = now();
    prune(ts);

    const prevEntry = frames.length > 0 ? frames[frames.length - 1] : null;
    const data = Buffer.from(jpegBuffer);
    const fingerprint = computeFingerprint(data);
    const changeScore = prevEntry
      ? computeL1Distance(prevEntry.fingerprint, fingerprint)
      : 0;

    const entry = {
      ts,
      data,
      size: data.length,
      changeScore,
      meta: meta && typeof meta === 'object' ? { ...meta } : {},
      fingerprint,
    };

    frames.push(entry);
    totalBytes += entry.size;
    prune(ts);
    for (const notify of waiters) {
      try { notify(); } catch { /* ignore */ }
    }

    if (typeof onChange === 'function' && prevEntry && changeScore >= changeThreshold) {
      try {
        onChange({
          prevFrame: toPublicFrame(prevEntry),
          currentFrame: toPublicFrame(entry),
          changeScore,
        });
      } catch {
        // Never allow observer errors to break frame ingestion.
      }
    }

    return {
      stored: true,
      ts: entry.ts,
      size: entry.size,
      changeScore: entry.changeScore,
      count: frames.length,
    };
  };

  const sampleFrames = ({ seconds = 15, maxFrames: limit = 4, deviceId = '' } = {}) => {
    const currentTs = now();
    prune(currentTs);

    if (limit <= 0 || frames.length === 0) {
      return [];
    }

    const cutoff = currentTs - seconds * 1000;
    const eligible = frames.filter((f) => f.ts >= cutoff && f.ts <= currentTs
      && (!deviceId || f.meta.deviceId === deviceId));
    if (eligible.length === 0) {
      return [];
    }

    if (eligible.length <= limit) {
      return eligible.map(toPublicFrame);
    }

    if (limit === 1) {
      return [toPublicFrame(eligible[eligible.length - 1])];
    }

    const sampled = [];
    const lastIdx = eligible.length - 1;
    for (let i = 0; i < limit; i += 1) {
      const idx = Math.round((i * lastIdx) / (limit - 1));
      sampled.push(toPublicFrame(eligible[idx]));
    }
    return sampled;
  };

  const latest = () => {
    prune(now());
    return frames.length > 0 ? toPublicFrame(frames[frames.length - 1]) : null;
  };

  const stats = () => {
    prune(now());
    return {
      count: frames.length,
      totalBytes,
      oldestTs: frames.length > 0 ? frames[0].ts : null,
      newestTs: frames.length > 0 ? frames[frames.length - 1].ts : null,
    };
  };

  const waiterCancels = new Set();

  const cancelWaiters = (targetDeviceId = '') => {
    const cleanTarget = String(targetDeviceId || '').trim();
    for (const entry of Array.from(waiterCancels)) {
      if (!cleanTarget || !entry.deviceId || entry.deviceId === cleanTarget) {
        entry.cancel();
      }
    }
  };

  const clear = () => {
    frames.length = 0;
    totalBytes = 0;
  };

  const pushTransient = (data, { deviceId, key }) => {
    if (!Buffer.isBuffer(data) || !data.length || data.length > maxTotalBytes) return;
    const frame = { ts: now(), data, size: data.length, meta: { deviceId } };
    for (const notify of waiters) notify(frame, key);
  };

  const waitForFrame = (sinceTs, { seconds = 15, maxFrames: limit = 4, timeoutMs = 12_000, deviceId = '', signal = null, transientKey = '' } = {}) => {
    const check = () => transientKey ? [] : sampleFrames({ seconds, maxFrames: limit, deviceId }).filter((f) => f.ts >= sinceTs);
    if (signal?.aborted) return Promise.resolve([]);
    const immediate = check();
    if (immediate.length > 0) return Promise.resolve(immediate);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = (found) => {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        waiters.delete(onPush);
        waiterCancels.delete(cancelEntry);
        signal?.removeEventListener?.('abort', onAbort);
        resolve(found);
      };
      const onPush = (transient, key) => {
        if (transient || transientKey) {
          if (transient && key === transientKey && deviceId === transient.meta.deviceId && transient.ts >= sinceTs) done([transient]);
          return;
        }
        const fresh = check();
        if (fresh.length > 0) done(fresh);
      };
      const onAbort = () => done([]);
      const cancelEntry = { deviceId: String(deviceId || '').trim(), cancel: onAbort };
      waiters.add(onPush);
      waiterCancels.add(cancelEntry);
      signal?.addEventListener?.('abort', onAbort, { once: true });
      timer = setTimeout(() => done(check()), Math.max(200, Number(timeoutMs) || 12_000));
    });
  };

  return {
    push,
    pushTransient,
    sampleFrames,
    waitForFrame,
    cancelWaiters,
    latest,
    stats,
    clear,
  };
}
