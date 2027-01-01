const ALLOWED_CAPABILITIES = new Set(['speech.tts', 'speech.asr']);
const ALLOWED_PROVIDERS = new Set(['volcengine', 'azure']);
const DEFAULT_FEATURE_TAG = 'stackchan';
const OVERFLOW_TOKEN = '_overflow';
const MAX_MODEL_LEN = 64;
const MAX_FEATURE_TAG_LEN = 48;
const MAX_ACTIVE_SNAPSHOTS = 8;
const SECRET_OR_URL_RE = /[\s?&=]|:\/\//;
const SECRET_PREFIX_RE = /^(?:bearer|sk-|ak-|ghp_|xox[baprs]-)/i;

function normalizeCapability(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return ALLOWED_CAPABILITIES.has(clean) ? clean : '';
}

function normalizeProvider(raw) {
  const clean = String(raw || '').trim().toLowerCase().replace(/-ws$/, '');
  return ALLOWED_PROVIDERS.has(clean) ? clean : 'unknown';
}

function sanitizeModel(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const trimmed = String(raw).trim();
  if (!trimmed || SECRET_OR_URL_RE.test(trimmed) || SECRET_PREFIX_RE.test(trimmed)) return '';
  return trimmed.replace(/[^A-Za-z0-9._:-]+/g, '').slice(0, MAX_MODEL_LEN);
}

function sanitizeFeatureTag(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return DEFAULT_FEATURE_TAG;
  const trimmed = String(raw).trim().toLowerCase();
  if (!trimmed || SECRET_OR_URL_RE.test(trimmed) || SECRET_PREFIX_RE.test(trimmed)) return DEFAULT_FEATURE_TAG;
  const cleaned = trimmed
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_FEATURE_TAG_LEN);
  return cleaned || DEFAULT_FEATURE_TAG;
}

function toNonNegInt(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return 0;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.round(num)) : 0;
}

function makeBucketKey(capability, provider, model, featureTag) {
  return `${capability}|${provider}|${model}|${featureTag}`;
}

function makeEmptyBucket(capability, provider, model, featureTag) {
  return {
    capability,
    provider,
    model,
    featureTag,
    calls: 0,
    errors: 0,
    fallbacks: 0,
    units: 0,
    audioDurationMs: 0,
    totalLatencyMs: 0,
    maxLatencyMs: 0,
  };
}

function cloneBucket(b) {
  return {
    capability: b.capability,
    provider: b.provider,
    model: b.model,
    featureTag: b.featureTag,
    calls: b.calls,
    errors: b.errors,
    fallbacks: b.fallbacks,
    units: b.units,
    audioDurationMs: b.audioDurationMs,
    totalLatencyMs: b.totalLatencyMs,
    maxLatencyMs: b.maxLatencyMs,
  };
}

function isNonZeroBucket(b) {
  return b.calls > 0 || b.errors > 0 || b.fallbacks > 0 || b.units > 0 || b.audioDurationMs > 0 || b.totalLatencyMs > 0;
}

export function createCapabilityUsageTracker({ maxBuckets = 24, nowImpl = Date.now } = {}) {
  const bucketLimit = Math.max(1, Math.min(256, Math.floor(Number(maxBuckets) || 24)));
  const buckets = new Map();
  const activeSnapshots = new Map();
  let nextSnapshotId = 0;

  function isKeyPinnedBySnapshot(targetKey) {
    for (const snap of activeSnapshots.values()) {
      if (snap.pinnedKeys.has(targetKey)) return true;
    }
    return false;
  }

  function mergeBucketInto(targetKey, target, source) {
    target.calls += source.calls;
    target.errors += source.errors;
    target.fallbacks += source.fallbacks;
    target.units += source.units;
    target.audioDurationMs += source.audioDurationMs;
    target.totalLatencyMs += source.totalLatencyMs;
    if (source.maxLatencyMs > target.maxLatencyMs) target.maxLatencyMs = source.maxLatencyMs;
    for (const snap of activeSnapshots.values()) {
      const prev = snap.postMaxByKey.get(targetKey) || 0;
      if (source.maxLatencyMs > prev) snap.postMaxByKey.set(targetKey, source.maxLatencyMs);
    }
  }

  function resolveTargetBucket(capability, provider, model, featureTag) {
    const key = makeBucketKey(capability, provider, model, featureTag);
    const existing = buckets.get(key);
    if (existing) return { key, bucket: existing };

    const overflowKey = makeBucketKey(capability, 'unknown', OVERFLOW_TOKEN, OVERFLOW_TOKEN);
    const capOverflow = buckets.get(overflowKey);
    const normalCapacity = capOverflow ? bucketLimit : Math.max(0, bucketLimit - 1);
    if (buckets.size < normalCapacity) {
      const created = makeEmptyBucket(capability, provider, model, featureTag);
      buckets.set(key, created);
      return { key, bucket: created };
    }

    if (capOverflow) return { key: overflowKey, bucket: capOverflow };
    if (buckets.size < bucketLimit) {
      const created = makeEmptyBucket(capability, 'unknown', OVERFLOW_TOKEN, OVERFLOW_TOKEN);
      buckets.set(overflowKey, created);
      return { key: overflowKey, bucket: created };
    }

    // 1. Prefer reclaiming an unpinned non-overflow bucket of the SAME capability into its new overflow bucket.
    for (const [candidateKey, candidate] of buckets) {
      if (candidate.model === OVERFLOW_TOKEN || candidate.capability !== capability) continue;
      if (isKeyPinnedBySnapshot(candidateKey)) continue;
      const created = makeEmptyBucket(capability, 'unknown', OVERFLOW_TOKEN, OVERFLOW_TOKEN);
      mergeBucketInto(overflowKey, created, candidate);
      buckets.delete(candidateKey);
      buckets.set(overflowKey, created);
      return { key: overflowKey, bucket: created };
    }

    // 2. Otherwise reclaim an unpinned non-overflow peer bucket into its own same-capability overflow.
    for (const [candidateKey, candidate] of buckets) {
      if (candidate.model === OVERFLOW_TOKEN || candidate.capability === capability) continue;
      if (isKeyPinnedBySnapshot(candidateKey)) continue;
      const peerOverflowKey = makeBucketKey(candidate.capability, 'unknown', OVERFLOW_TOKEN, OVERFLOW_TOKEN);
      const peerOverflow = buckets.get(peerOverflowKey);
      if (peerOverflow) {
        mergeBucketInto(peerOverflowKey, peerOverflow, candidate);
        buckets.delete(candidateKey);
        const created = makeEmptyBucket(capability, 'unknown', OVERFLOW_TOKEN, OVERFLOW_TOKEN);
        buckets.set(overflowKey, created);
        return { key: overflowKey, bucket: created };
      }
    }

    // 3. All slots pinned by in-flight snapshots: allocate this capability's own overflow bucket
    // without cross-contaminating units/pricing; peekDelta() caps each heartbeat to bucketLimit.
    const created = makeEmptyBucket(capability, 'unknown', OVERFLOW_TOKEN, OVERFLOW_TOKEN);
    buckets.set(overflowKey, created);
    return { key: overflowKey, bucket: created };
  }

  function record({
    capability = '',
    provider = 'unknown',
    model = '',
    featureTag = DEFAULT_FEATURE_TAG,
    ok = true,
    fallback = false,
    units = 0,
    audioDurationMs = 0,
    latencyMs = 0,
  } = {}) {
    const cap = normalizeCapability(capability);
    if (!cap) return false;
    const prov = normalizeProvider(provider);
    const mod = sanitizeModel(model);
    const tag = sanitizeFeatureTag(featureTag);
    const safeLatency = toNonNegInt(latencyMs);

    const { key, bucket } = resolveTargetBucket(cap, prov, mod, tag);
    bucket.calls += 1;
    if (ok === false) bucket.errors += 1;
    if (fallback === true) bucket.fallbacks += 1;
    bucket.units += toNonNegInt(units);
    bucket.audioDurationMs += toNonNegInt(audioDurationMs);
    bucket.totalLatencyMs += safeLatency;
    if (safeLatency > bucket.maxLatencyMs) bucket.maxLatencyMs = safeLatency;

    for (const snap of activeSnapshots.values()) {
      const prev = snap.postMaxByKey.get(key) || 0;
      if (safeLatency > prev) snap.postMaxByKey.set(key, safeLatency);
    }
    return true;
  }

  function peekDelta() {
    const items = [];
    const entries = [];
    for (const [key, b] of buckets) {
      if (!isNonZeroBucket(b)) continue;
      if (items.length >= bucketLimit) break;
      const cloned = cloneBucket(b);
      items.push(cloned);
      entries.push({ key, counts: cloned });
    }
    if (items.length === 0) return null;

    const id = `delta_${++nextSnapshotId}_${nowImpl()}`;
    if (activeSnapshots.size >= MAX_ACTIVE_SNAPSHOTS) {
      const oldestId = activeSnapshots.keys().next().value;
      if (oldestId !== undefined) activeSnapshots.delete(oldestId);
    }
    activeSnapshots.set(id, {
      entries,
      pinnedKeys: new Set(entries.map((entry) => entry.key)),
      postMaxByKey: new Map(),
    });
    return { id, items };
  }

  function ackDelta(snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || !snapshot.id) return false;
    const snap = activeSnapshots.get(snapshot.id);
    if (!snap) return false;
    activeSnapshots.delete(snapshot.id);

    for (const { key, counts } of snap.entries) {
      const bucket = buckets.get(key);
      if (!bucket) continue;
      bucket.calls = Math.max(0, bucket.calls - counts.calls);
      bucket.errors = Math.max(0, bucket.errors - counts.errors);
      bucket.fallbacks = Math.max(0, bucket.fallbacks - counts.fallbacks);
      bucket.units = Math.max(0, bucket.units - counts.units);
      bucket.audioDurationMs = Math.max(0, bucket.audioDurationMs - counts.audioDurationMs);
      bucket.totalLatencyMs = Math.max(0, bucket.totalLatencyMs - counts.totalLatencyMs);
      if (!isNonZeroBucket(bucket)) {
        buckets.delete(key);
      } else {
        bucket.maxLatencyMs = snap.postMaxByKey.get(key) || 0;
      }
    }
    return true;
  }

  function getSummary() {
    let calls = 0;
    let errors = 0;
    let fallbacks = 0;
    let units = 0;
    let audioDurationMs = 0;
    let totalLatencyMs = 0;
    let maxLatencyMs = 0;
    const list = [];
    for (const b of buckets.values()) {
      if (!isNonZeroBucket(b)) continue;
      calls += b.calls;
      errors += b.errors;
      fallbacks += b.fallbacks;
      units += b.units;
      audioDurationMs += b.audioDurationMs;
      totalLatencyMs += b.totalLatencyMs;
      if (b.maxLatencyMs > maxLatencyMs) maxLatencyMs = b.maxLatencyMs;
      list.push(cloneBucket(b));
    }
    return {
      pendingBuckets: list.length,
      calls,
      errors,
      fallbacks,
      units,
      audioDurationMs,
      totalLatencyMs,
      maxLatencyMs,
      buckets: list,
    };
  }

  return { record, peekDelta, ackDelta, getSummary };
}

export async function trackDirectSpeechCall(
  usageTracker,
  { capability = 'speech.tts', provider = 'unknown', model = '', featureTag = DEFAULT_FEATURE_TAG, units = 0, audioDurationMs = 0, isFallbackError = null, nowImpl = Date.now } = {},
  fn,
) {
  const startedAt = nowImpl();
  const resolveDuration = (result) => {
    if (typeof audioDurationMs === 'function') return toNonNegInt(audioDurationMs(result));
    return toNonNegInt(audioDurationMs);
  };
  try {
    const result = await fn();
    usageTracker?.record?.({ capability, provider, model, featureTag, ok: true, units, audioDurationMs: resolveDuration(result), latencyMs: Math.max(0, nowImpl() - startedAt) });
    return result;
  } catch (err) {
    if (typeof isFallbackError !== 'function' || !isFallbackError(err)) {
      usageTracker?.record?.({ capability, provider, model, featureTag, ok: false, units, audioDurationMs: resolveDuration(null), latencyMs: Math.max(0, nowImpl() - startedAt) });
    }
    throw err;
  }
}

export function wrapDirectTtsStream(
  usageTracker,
  streamRes,
  { provider = 'volcengine', model = 'doubao-seed-tts-3.0', featureTag = DEFAULT_FEATURE_TAG, units = 0, startedAt = null, nowImpl = Date.now } = {},
) {
  if (!streamRes || !streamRes.chunks || !usageTracker || typeof usageTracker.record !== 'function') return streamRes;
  const openAt = startedAt ?? nowImpl();
  const bytesPerSec = Math.max(1, (Number(streamRes.sampleRate) || 16000) * (Number(streamRes.channels) || 1) * 2);
  let emittedBytes = 0;
  let recorded = false;
  const recordOnce = (ok) => {
    if (recorded) return;
    recorded = true;
    usageTracker.record({
      capability: 'speech.tts',
      provider: streamRes.provider || provider,
      model,
      featureTag,
      ok,
      units,
      audioDurationMs: emittedBytes > 0 ? Math.round((emittedBytes / bytesPerSec) * 1000) : 0,
      latencyMs: Math.max(0, nowImpl() - openAt),
    });
  };
  async function* trackedChunks() {
    let caught = null;
    try {
      for await (const chunk of streamRes.chunks) {
        if (chunk?.length) emittedBytes += chunk.length;
        yield chunk;
      }
    } catch (err) {
      caught = err;
      throw err;
    } finally {
      recordOnce(!caught);
    }
  }
  return { ...streamRes, chunks: trackedChunks() };
}

export function wrapBidirectionalTtsSession(
  usageTracker,
  session,
  { provider = 'volcengine', model = 'doubao-seed-tts-3.0', featureTag = DEFAULT_FEATURE_TAG, startedAt = null, nowImpl = Date.now } = {},
) {
  if (!session || !usageTracker || typeof usageTracker.record !== 'function') return session;
  const openAt = startedAt ?? nowImpl();
  const bytesPerSec = Math.max(1, (Number(session.sampleRate) || 16000) * (Number(session.channels) || 1) * 2);
  let sentChars = 0;
  let emittedBytes = 0;
  let firstSendAt = null;
  let recorded = false;
  const recordOnce = (ok, force = false) => {
    if (recorded) return;
    if (!force && sentChars <= 0 && ok) return;
    recorded = true;
    usageTracker.record({
      capability: 'speech.tts',
      provider: session.provider || provider,
      model,
      featureTag,
      ok,
      units: sentChars,
      audioDurationMs: emittedBytes > 0 ? Math.round((emittedBytes / bytesPerSec) * 1000) : 0,
      latencyMs: Math.max(0, nowImpl() - (firstSendAt ?? openAt)),
    });
  };
  async function* trackedChunks() {
    let caught = null;
    try {
      for await (const chunk of session.chunks) {
        if (chunk?.length) emittedBytes += chunk.length;
        yield chunk;
      }
    } catch (err) {
      caught = err;
      throw err;
    } finally {
      recordOnce(!caught, Boolean(caught));
    }
  }
  const streamIter = trackedChunks();
  return {
    ...session,
    sendText(text) {
      const ok = session.sendText(text);
      if (ok) {
        const len = String(text || '').trim().length;
        if (len > 0) {
          if (firstSendAt === null) firstSendAt = nowImpl();
          sentChars += len;
        }
      }
      return ok;
    },
    interrupt() {
      const res = session.interrupt();
      recordOnce(true);
      return res;
    },
    abort() {
      const res = session.abort();
      recordOnce(true);
      return res;
    },
    chunks: streamIter,
    [Symbol.asyncIterator]: () => streamIter,
  };
}

export function wrapStreamingAsrSession(
  usageTracker,
  session,
  { provider = '', sampleRate = 16000, channels = 1, featureTag = DEFAULT_FEATURE_TAG, nowImpl = Date.now } = {},
) {
  if (!session || typeof session.finish !== 'function' || !usageTracker || typeof usageTracker.record !== 'function') {
    return session;
  }
  const startedAt = nowImpl();
  const bytesPerSec = Math.max(1, (Number(sampleRate) || 16000) * (Number(channels) || 1) * 2);
  let recorded = false;
  const origFinish = session.finish;
  return {
    ...session,
    async finish(opts) {
      try {
        const res = await origFinish(opts);
        if (!recorded) {
          recorded = true;
          // REST has separate accounting. Count both WS attempts, but only one fallback.
          const attempts = [res?.streamingUsage ?? res];
          if (res?.retryUsage) attempts.push(res.retryUsage);
          for (const attempt of attempts) {
            const metrics = attempt?.metrics ?? attempt ?? {};
            const audioBytes = toNonNegInt(metrics.audioBytes ?? attempt?.audioBytes);
            const reportedDur = Number(metrics.audioDurationMs);
            const audioDurationMs = Number.isFinite(reportedDur) && reportedDur > 0
              ? Math.round(reportedDur)
              : (audioBytes > 0 ? Math.round((audioBytes / bytesPerSec) * 1000) : 0);
            const reportedLatency = Number(metrics.totalMs);
            const latencyMs = Number.isFinite(reportedLatency) && reportedLatency >= 0
              ? Math.round(reportedLatency)
              : Math.max(0, nowImpl() - startedAt);
            usageTracker.record({
              capability: 'speech.asr',
              provider: attempt?.provider || metrics.provider || session.backend || provider,
              model: attempt?.model || metrics.model || '',
              featureTag,
              ok: Boolean(attempt?.ok),
              fallback: attempt === attempts.at(-1) && Boolean(res?.metrics?.fallbackUsed || res?.fallbackUsed),
              units: audioBytes,
              audioDurationMs,
              latencyMs,
            });
          }
        }
        return res;
      } catch (err) {
        if (!recorded) {
          recorded = true;
          usageTracker.record({
            capability: 'speech.asr',
            provider: err?.provider || session.backend || provider,
            model: '',
            featureTag,
            ok: false,
            fallback: false,
            units: 0,
            audioDurationMs: 0,
            latencyMs: Math.max(0, nowImpl() - startedAt),
          });
        }
        throw err;
      }
    },
  };
}
