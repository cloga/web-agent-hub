'use strict';

const MAX_BUCKETS_PER_DAY = 200;
const CAS_MAX_RETRIES = 4;
const OVERFLOW_BUCKET_KEY = '_overflow';
const DEFAULT_QUERY_DAYS = 7;
const MAX_QUERY_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

const CAPABILITY_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const PROVIDER_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MODEL_SLUG_RE = /^[a-z0-9][a-z0-9._:/-]{0,119}$/i;
const FEATURE_TAG_RE = /^[a-z0-9][a-z0-9._:-]{0,47}$/i;
const CONSUMER_PREFIXED_RE = /^(member|host|gateway):([a-zA-Z0-9][a-zA-Z0-9._-]{0,47})$/;
const SECRET_PREFIX_RE = /^(?:sk-|ak-|eyJ|bearer[-_])/i;
const SAFE_BUCKET_KEY_RE = /^(?:_overflow|[a-z0-9][a-z0-9._|:/-]{3,280})$/i;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_STANDALONE_CONSUMERS = new Set(['system', 'game_tts']);

const DISALLOWED_USAGE_FIELDS = Object.freeze(new Set([
  'text',
  'prompt',
  'transcript',
  'audio',
  'audioBase64',
  'image',
  'imageBase64',
  'imageUrl',
  'dataUrl',
  'response',
  'content',
  'apiKey',
  'token',
  'secret',
  'password',
  'authorization',
  'cookie',
]));

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function formatUtcDateKey(now = Date.now()) {
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  return new Date(ts).toISOString().slice(0, 10);
}

function roundCostCny(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 1_000_000) / 1_000_000;
}

function clampNonNegativeInt(raw, max) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(max, Math.round(n));
}

function sanitizeCapabilitySlug(raw) {
  if (typeof raw !== 'string') return '';
  const clean = raw.trim().toLowerCase();
  if (!clean || RESERVED_KEYS.has(clean)) return '';
  return CAPABILITY_SLUG_RE.test(clean) ? clean : '';
}

function sanitizeProviderSlug(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const clean = raw.trim().toLowerCase();
  if (!clean || RESERVED_KEYS.has(clean)) return 'unknown';
  return PROVIDER_SLUG_RE.test(clean) ? clean : 'unknown';
}

function sanitizeModelId(raw) {
  if (typeof raw !== 'string') return '';
  const clean = raw.trim();
  if (!clean || RESERVED_KEYS.has(clean) || SECRET_PREFIX_RE.test(clean)) return '';
  if (clean === OVERFLOW_BUCKET_KEY) return OVERFLOW_BUCKET_KEY;
  return MODEL_SLUG_RE.test(clean) ? clean : '';
}

function sanitizeFeatureTag(raw) {
  if (typeof raw !== 'string') return 'general';
  const clean = raw.trim();
  if (!clean || RESERVED_KEYS.has(clean) || SECRET_PREFIX_RE.test(clean)) return 'general';
  if (clean === OVERFLOW_BUCKET_KEY) return OVERFLOW_BUCKET_KEY;
  return FEATURE_TAG_RE.test(clean) ? clean : 'general';
}

function sanitizeConsumer(raw, fallback = 'system') {
  const safeFallback = ALLOWED_STANDALONE_CONSUMERS.has(fallback) || CONSUMER_PREFIXED_RE.test(String(fallback || ''))
    ? String(fallback)
    : 'system';
  if (typeof raw !== 'string') return safeFallback;
  const clean = raw.trim();
  if (!clean || RESERVED_KEYS.has(clean)) return safeFallback;
  if (ALLOWED_STANDALONE_CONSUMERS.has(clean)) return clean;
  const match = CONSUMER_PREFIXED_RE.exec(clean);
  if (!match) return safeFallback;
  const id = match[2];
  if (SECRET_PREFIX_RE.test(id)) return safeFallback;
  return `${match[1].toLowerCase()}:${id}`;
}

/**
 * Transparent conservative cost estimates for governance accounting only
 * (distinct from exact cloud billing telemetry):
 * - Volcengine Realtime ASR: ¥1.0 / hour = audioDurationMs / 3_600_000 * 1.0
 * - Azure STT / ASR: ~¥7.2 / hour = audioDurationMs / 3_600_000 * 7.2
 * - TTS (Volcengine / Azure): ~¥0.00012 / char (¥1.2 / 10k chars)
 * - Vision Analyze (OpenAI-compatible VLM): ~¥0.002 / call
 * - Token issuance: ¥0 (actual usage metered on speech calls / gateway deltas)
 */
function estimateCapabilityCostCny({ capability = '', provider = '', units = 0, audioDurationMs = 0, calls = 1 } = {}) {
  const cap = String(capability || '').trim().toLowerCase();
  const prov = String(provider || '').trim().toLowerCase();
  const safeUnits = Number.isFinite(Number(units)) && Number(units) > 0 ? Number(units) : 0;
  const safeDurationMs = Number.isFinite(Number(audioDurationMs)) && Number(audioDurationMs) > 0 ? Number(audioDurationMs) : 0;
  const safeCalls = Number.isFinite(Number(calls)) && Number(calls) > 0 ? Math.trunc(Number(calls)) : 0;

  let cost = 0;
  if (cap === 'speech.tts' || cap.startsWith('speech.tts.')) {
    cost = safeUnits * 0.00012;
  } else if (cap === 'speech.stt' || cap === 'speech.asr' || cap === 'speech.asr.realtime' || cap.startsWith('speech.asr.')) {
    // 16kHz 16-bit mono PCM byte rate is 32 bytes/ms when audioDurationMs is omitted.
    const effectiveMs = safeDurationMs > 0
      ? safeDurationMs
      : (safeUnits > 0 ? safeUnits / 32 : 0);
    const ratePerHourCny = prov === 'volcengine' ? 1.0 : 7.2;
    cost = (effectiveMs / 3_600_000) * ratePerHourCny;
  } else if (cap === 'vision.analyze' || cap.startsWith('vision.')) {
    cost = safeCalls * 0.002;
  }
  return roundCostCny(cost);
}

function buildBucketKey({ capability, provider, model = '', featureTag = 'general', consumer = 'system' }) {
  const key = `${capability}|${provider}|${model || '-'}|${featureTag}|${consumer}`;
  if (!SAFE_BUCKET_KEY_RE.test(key) || RESERVED_KEYS.has(key)) return OVERFLOW_BUCKET_KEY;
  return key;
}

function sanitizeUsageEvent(raw, { now = Date.now(), defaultConsumer = 'system', trustEstimatedCost = true } = {}) {
  if (!isPlainObject(raw)) return null;
  const capability = sanitizeCapabilitySlug(raw.capability);
  if (!capability) return null;

  const provider = sanitizeProviderSlug(raw.provider);
  const model = sanitizeModelId(raw.model);
  const featureTag = sanitizeFeatureTag(raw.featureTag);
  const consumer = sanitizeConsumer(raw.consumer, defaultConsumer);

  const calls = raw.calls !== undefined ? clampNonNegativeInt(raw.calls, 100_000) : 1;
  const errors = raw.errors !== undefined
    ? clampNonNegativeInt(raw.errors, 100_000)
    : (raw.ok === false || raw.error === true ? 1 : 0);
  const fallbacks = raw.fallbacks !== undefined
    ? clampNonNegativeInt(raw.fallbacks, 100_000)
    : (raw.fallbackUsed === true || raw.fallback === true ? 1 : 0);
  const units = clampNonNegativeInt(raw.units, 1_000_000_000);
  const audioDurationMs = clampNonNegativeInt(raw.audioDurationMs, 86_400_000);

  if (calls === 0 && errors === 0 && fallbacks === 0 && units === 0 && audioDurationMs === 0) {
    return null;
  }

  const singleLatencyMs = clampNonNegativeInt(raw.latencyMs, 3_600_000);
  const totalLatencyMs = raw.totalLatencyMs !== undefined
    ? clampNonNegativeInt(raw.totalLatencyMs, 1_000_000_000)
    : singleLatencyMs;
  const maxLatencyMs = raw.maxLatencyMs !== undefined
    ? Math.max(singleLatencyMs, clampNonNegativeInt(raw.maxLatencyMs, 3_600_000))
    : singleLatencyMs;

  const rawExplicitCost = trustEstimatedCost && raw.estimatedCostCny !== undefined && raw.estimatedCostCny !== null
    ? Number(raw.estimatedCostCny)
    : NaN;
  const estimatedCostCny = Number.isFinite(rawExplicitCost) && rawExplicitCost >= 0
    ? roundCostCny(Math.min(100_000, rawExplicitCost))
    : estimateCapabilityCostCny({ capability, provider, units, audioDurationMs, calls });

  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  return {
    capability,
    provider,
    model,
    featureTag,
    consumer,
    calls,
    errors,
    fallbacks,
    units,
    audioDurationMs,
    estimatedCostCny,
    totalLatencyMs,
    maxLatencyMs,
    updatedAt: new Date(ts).toISOString(),
  };
}

function sanitizeStoredBucket(raw) {
  if (!isPlainObject(raw)) return null;
  const capability = sanitizeCapabilitySlug(raw.capability);
  if (!capability) return null;
  return {
    capability,
    provider: sanitizeProviderSlug(raw.provider),
    model: sanitizeModelId(raw.model),
    featureTag: sanitizeFeatureTag(raw.featureTag),
    consumer: sanitizeConsumer(raw.consumer, 'system'),
    calls: clampNonNegativeInt(raw.calls, 100_000_000),
    errors: clampNonNegativeInt(raw.errors, 100_000_000),
    fallbacks: clampNonNegativeInt(raw.fallbacks, 100_000_000),
    units: clampNonNegativeInt(raw.units, 100_000_000_000),
    audioDurationMs: clampNonNegativeInt(raw.audioDurationMs, 100_000_000_000),
    estimatedCostCny: roundCostCny(raw.estimatedCostCny),
    totalLatencyMs: clampNonNegativeInt(raw.totalLatencyMs, 100_000_000_000),
    maxLatencyMs: clampNonNegativeInt(raw.maxLatencyMs, 3_600_000),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt.slice(0, 40) : '',
  };
}

function mergeIntoBucket(existing, event, isOverflow) {
  if (!existing) {
    return isOverflow
      ? {
          capability: 'overflow',
          provider: 'mixed',
          model: '',
          featureTag: 'overflow',
          consumer: 'system',
          calls: event.calls,
          errors: event.errors,
          fallbacks: event.fallbacks,
          units: event.units,
          audioDurationMs: event.audioDurationMs,
          estimatedCostCny: roundCostCny(event.estimatedCostCny),
          totalLatencyMs: event.totalLatencyMs,
          maxLatencyMs: event.maxLatencyMs,
          updatedAt: event.updatedAt,
        }
      : { ...event };
  }
  return {
    ...existing,
    calls: existing.calls + event.calls,
    errors: existing.errors + event.errors,
    fallbacks: existing.fallbacks + event.fallbacks,
    units: existing.units + event.units,
    audioDurationMs: existing.audioDurationMs + event.audioDurationMs,
    estimatedCostCny: roundCostCny(existing.estimatedCostCny + event.estimatedCostCny),
    totalLatencyMs: existing.totalLatencyMs + event.totalLatencyMs,
    maxLatencyMs: Math.max(existing.maxLatencyMs, event.maxLatencyMs),
    updatedAt: event.updatedAt,
  };
}

async function recordCapabilityUsageBatch(
  store,
  events,
  { now = Date.now(), defaultConsumer = 'system', trustEstimatedCost = true } = {},
) {
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const dateUtc = formatUtcDateKey(ts);
  const list = Array.isArray(events) ? events : [];
  const sanitized = [];
  for (const item of list) {
    const clean = sanitizeUsageEvent(item, { now: ts, defaultConsumer, trustEstimatedCost });
    if (clean) sanitized.push(clean);
  }
  if (sanitized.length === 0) return { ok: true, recorded: 0, dateUtc };
  if (!store || typeof store.getCapabilityUsage !== 'function' || typeof store.saveCapabilityUsage !== 'function') {
    return { ok: false, recorded: 0, dateUtc, error: 'Capability usage store unavailable.' };
  }

  for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
    const current = await store.getCapabilityUsage(dateUtc);
    const rawBuckets = isPlainObject(current?.value?.buckets) ? current.value.buckets : {};
    const buckets = Object.create(null);
    for (const [k, v] of Object.entries(rawBuckets)) {
      if (!SAFE_BUCKET_KEY_RE.test(k) || RESERVED_KEYS.has(k)) continue;
      const cleanBucket = sanitizeStoredBucket(v);
      if (cleanBucket) buckets[k] = cleanBucket;
    }

    for (const ev of sanitized) {
      const key = buildBucketKey(ev);
      const hasKey = Object.prototype.hasOwnProperty.call(buckets, key);
      const count = Object.keys(buckets).length;
      const hasOverflow = Object.prototype.hasOwnProperty.call(buckets, OVERFLOW_BUCKET_KEY);
      const normalLimit = hasOverflow ? MAX_BUCKETS_PER_DAY : MAX_BUCKETS_PER_DAY - 1;
      const targetKey = hasKey ? key : (count >= normalLimit ? OVERFLOW_BUCKET_KEY : key);
      const isOverflow = targetKey === OVERFLOW_BUCKET_KEY;
      buckets[targetKey] = mergeIntoBucket(buckets[targetKey], ev, isOverflow);
    }

    const nextDoc = {
      dateUtc,
      updatedAt: new Date(ts).toISOString(),
      buckets: { ...buckets },
    };
    if (await store.saveCapabilityUsage(dateUtc, current?.etag, nextDoc)) {
      if (typeof store === 'object' && store !== null) {
        store._capabilityUsageVersion = (store._capabilityUsageVersion || 0) + 1;
      }
      return { ok: true, recorded: sanitized.length, dateUtc };
    }
  }
  return { ok: false, conflict: true, recorded: 0, dateUtc };
}

async function recordCapabilityUsage(store, event, options = {}) {
  return recordCapabilityUsageBatch(store, event ? [event] : [], options);
}

async function recordCapabilityUsageSafe(store, eventOrEvents, options = {}) {
  try {
    return Array.isArray(eventOrEvents)
      ? await recordCapabilityUsageBatch(store, eventOrEvents, options)
      : await recordCapabilityUsage(store, eventOrEvents, options);
  } catch {
    return { ok: false, recorded: 0 };
  }
}

function createEmptyAgg() {
  return {
    calls: 0,
    errors: 0,
    fallbacks: 0,
    units: 0,
    audioDurationMs: 0,
    estimatedCostCny: 0,
    totalLatencyMs: 0,
    maxLatencyMs: 0,
  };
}

function addBucketToAgg(agg, bucket) {
  agg.calls += bucket.calls;
  agg.errors += bucket.errors;
  agg.fallbacks += bucket.fallbacks;
  agg.units += bucket.units;
  agg.audioDurationMs += bucket.audioDurationMs;
  agg.estimatedCostCny = roundCostCny(agg.estimatedCostCny + bucket.estimatedCostCny);
  agg.totalLatencyMs += bucket.totalLatencyMs;
  agg.maxLatencyMs = Math.max(agg.maxLatencyMs, bucket.maxLatencyMs);
}

function finalizeAgg(agg) {
  return {
    calls: agg.calls,
    errors: agg.errors,
    fallbacks: agg.fallbacks,
    units: agg.units,
    audioDurationMs: agg.audioDurationMs,
    estimatedCostCny: roundCostCny(agg.estimatedCostCny),
    avgLatencyMs: agg.calls > 0 ? Math.round(agg.totalLatencyMs / agg.calls) : 0,
    maxLatencyMs: agg.maxLatencyMs,
  };
}

function finalizeBreakdownMap(map) {
  const entries = Array.from(map.entries())
    .map(([key, agg]) => [key, finalizeAgg(agg)])
    .sort((a, b) => (
      (b[1].estimatedCostCny - a[1].estimatedCostCny)
      || (b[1].calls - a[1].calls)
      || a[0].localeCompare(b[0])
    ));
  return Object.fromEntries(entries);
}

function sumUsageDayCostCny(dayValue) {
  if (!isPlainObject(dayValue) || !isPlainObject(dayValue.buckets)) return 0;
  let total = 0;
  for (const bucket of Object.values(dayValue.buckets)) {
    if (isPlainObject(bucket)) total += Number(bucket.estimatedCostCny || 0);
  }
  return roundCostCny(total);
}

function clampQueryDays(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_QUERY_DAYS;
  return Math.min(MAX_QUERY_DAYS, Math.max(1, Math.trunc(n)));
}

async function queryCapabilityUsage(store, { days = DEFAULT_QUERY_DAYS, now = Date.now() } = {}) {
  const clampedDays = clampQueryDays(days);
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const dateKeys = [];
  for (let i = clampedDays - 1; i >= 0; i -= 1) {
    dateKeys.push(formatUtcDateKey(ts - i * DAY_MS));
  }

  const rows = store && typeof store.getCapabilityUsage === 'function'
    ? await Promise.all(dateKeys.map((d) => store.getCapabilityUsage(d).catch(() => null)))
    : dateKeys.map(() => null);

  const totals = createEmptyAgg();
  const byCapability = new Map();
  const byProvider = new Map();
  const byFeatureTag = new Map();
  const byConsumer = new Map();
  const daily = [];

  const bump = (map, key, bucket) => {
    let entry = map.get(key);
    if (!entry) {
      entry = createEmptyAgg();
      map.set(key, entry);
    }
    addBucketToAgg(entry, bucket);
  };

  for (let i = 0; i < dateKeys.length; i += 1) {
    const dateUtc = dateKeys[i];
    const dayAgg = createEmptyAgg();
    const rawBuckets = isPlainObject(rows[i]?.value?.buckets) ? rows[i].value.buckets : {};
    for (const rawBucket of Object.values(rawBuckets)) {
      const bucket = sanitizeStoredBucket(rawBucket);
      if (!bucket) continue;
      addBucketToAgg(totals, bucket);
      addBucketToAgg(dayAgg, bucket);
      bump(byCapability, bucket.capability, bucket);
      bump(byProvider, bucket.provider, bucket);
      bump(byFeatureTag, bucket.featureTag, bucket);
      bump(byConsumer, bucket.consumer, bucket);
    }
    daily.push({ dateUtc, ...finalizeAgg(dayAgg) });
  }

  return {
    ok: true,
    days: clampedDays,
    accountingMode: 'estimated_governance',
    totals: finalizeAgg(totals),
    byCapability: finalizeBreakdownMap(byCapability),
    byProvider: finalizeBreakdownMap(byProvider),
    byFeatureTag: finalizeBreakdownMap(byFeatureTag),
    byConsumer: finalizeBreakdownMap(byConsumer),
    daily,
  };
}

module.exports = {
  MAX_BUCKETS_PER_DAY,
  CAS_MAX_RETRIES,
  OVERFLOW_BUCKET_KEY,
  DEFAULT_QUERY_DAYS,
  MAX_QUERY_DAYS,
  DISALLOWED_USAGE_FIELDS,
  formatUtcDateKey,
  roundCostCny,
  sanitizeConsumer,
  sanitizeUsageEvent,
  estimateCapabilityCostCny,
  buildBucketKey,
  recordCapabilityUsage,
  recordCapabilityUsageBatch,
  recordCapabilityUsageSafe,
  sumUsageDayCostCny,
  clampQueryDays,
  queryCapabilityUsage,
};
