'use strict';

const { resolveCapabilityKeyFields } = require('./capabilityVault');
const { formatUtcDateKey, roundCostCny, sumUsageDayCostCny } = require('./capabilityUsage');

const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_RATE_LIMIT_KEYS = 2_000;
const DEFAULT_RATE_LIMIT_PER_MIN = 60;
const DEFAULT_RATE_LIMITS = Object.freeze({
  'speech.tts': 60,
  'speech.stt': 60,
  'speech.token': 30,
  'vision.analyze': 30,
});
const BUDGET_WARNING_RATIO = 0.8;
const BUDGET_SPEND_CACHE_TTL_MS = 10_000;

const rateLimitWindows = new Map();
let todaySpendCache = new WeakMap();

function parsePositiveBudgetCny(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n <= 0 || n > 1_000_000) return null;
  return roundCostCny(n);
}

function isHardBudgetEnforcementEnabled(env = process.env) {
  const raw = String(env?.HUB_CAPABILITY_BUDGET_ENFORCE || '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

function resolveRateLimitPerMinute({ capability = '', env = process.env, limitPerMinute } = {}) {
  if (limitPerMinute !== undefined && limitPerMinute !== null && limitPerMinute !== '') {
    const explicit = Number(limitPerMinute);
    if (Number.isFinite(explicit)) return Math.min(10_000, Math.max(0, Math.trunc(explicit)));
  }
  const envRaw = env?.HUB_CAPABILITY_RATE_LIMIT_PER_MIN;
  if (envRaw !== undefined && envRaw !== null && String(envRaw).trim() !== '') {
    const fromEnv = Number(String(envRaw).trim());
    if (Number.isFinite(fromEnv)) return Math.min(10_000, Math.max(0, Math.trunc(fromEnv)));
  }
  const cap = String(capability || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(DEFAULT_RATE_LIMITS, cap)
    ? DEFAULT_RATE_LIMITS[cap]
    : DEFAULT_RATE_LIMIT_PER_MIN;
}

function pruneRateLimitMap(cutoff, ts) {
  for (const [key, timestamps] of rateLimitWindows.entries()) {
    const active = timestamps.filter((entryTs) => entryTs > cutoff && entryTs <= ts);
    if (active.length === 0) rateLimitWindows.delete(key);
    else if (active.length !== timestamps.length) rateLimitWindows.set(key, active);
  }
  while (rateLimitWindows.size >= MAX_RATE_LIMIT_KEYS) {
    const oldestKey = rateLimitWindows.keys().next().value;
    if (oldestKey === undefined) break;
    rateLimitWindows.delete(oldestKey);
  }
}

function checkCapabilityRateLimit({
  consumer = 'system',
  capability = 'unknown',
  now = Date.now(),
  env = process.env,
  limitPerMinute,
} = {}) {
  const limit = resolveRateLimitPerMinute({ capability, env, limitPerMinute });
  if (limit <= 0) {
    return { allowed: true, limit: 0, remaining: 0, retryAfterSeconds: 0 };
  }
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const cutoff = ts - RATE_LIMIT_WINDOW_MS;
  const key = `${String(consumer || 'system').trim().slice(0, 80)}|${String(capability || 'unknown').trim().toLowerCase().slice(0, 64)}`;

  const prev = rateLimitWindows.get(key) || [];
  const active = prev.filter((entryTs) => entryTs > cutoff && entryTs <= ts);

  if (active.length >= limit) {
    rateLimitWindows.set(key, active);
    const retryAfterMs = Math.max(1_000, (active[0] + RATE_LIMIT_WINDOW_MS) - ts);
    return {
      allowed: false,
      limit,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1_000)),
    };
  }

  if (!rateLimitWindows.has(key) && rateLimitWindows.size >= MAX_RATE_LIMIT_KEYS) {
    pruneRateLimitMap(cutoff, ts);
  }
  active.push(ts);
  rateLimitWindows.set(key, active);
  return {
    allowed: true,
    limit,
    remaining: Math.max(0, limit - active.length),
    retryAfterSeconds: 0,
  };
}

async function resolveDailyBudgetCny(store, { env = process.env, now = Date.now(), dailyBudgetCny } = {}) {
  const fromOverride = parsePositiveBudgetCny(dailyBudgetCny);
  if (fromOverride !== null) return fromOverride;

  const fromEnv = parsePositiveBudgetCny(env?.HUB_CAPABILITY_DAILY_BUDGET_CNY);
  if (fromEnv !== null) return fromEnv;

  if (!store || typeof store.getCapabilityVault !== 'function') return null;
  try {
    const billingFields = await resolveCapabilityKeyFields(store, 'volcengine_billing', env, { now });
    return parsePositiveBudgetCny(billingFields?.dailyBudget);
  } catch {
    return null;
  }
}

async function readTodaySpentCny(store, dateUtc, now) {
  if (!store || typeof store.getCapabilityUsage !== 'function') return 0;
  const canCache = typeof store === 'object' && store !== null;
  const versionBefore = canCache ? store._capabilityUsageVersion : undefined;
  if (canCache) {
    const cached = todaySpendCache.get(store);
    if (
      cached
      && cached.dateUtc === dateUtc
      && cached.storeVersion === versionBefore
      && (now - cached.fetchedAt) >= 0
      && (now - cached.fetchedAt) < BUDGET_SPEND_CACHE_TTL_MS
    ) {
      return cached.spentCny;
    }
  }
  try {
    const row = await store.getCapabilityUsage(dateUtc);
    const spentCny = sumUsageDayCostCny(row?.value);
    if (canCache && store._capabilityUsageVersion === versionBefore) {
      todaySpendCache.set(store, {
        dateUtc,
        spentCny,
        fetchedAt: now,
        storeVersion: versionBefore,
      });
    }
    return spentCny;
  } catch {
    return 0;
  }
}

async function evaluateCapabilityBudget(
  store,
  { env = process.env, now = Date.now(), dailyBudgetCny } = {},
) {
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const dateUtc = formatUtcDateKey(ts);
  const enforceHard = isHardBudgetEnforcementEnabled(env);
  const [budgetCny, spentCny] = await Promise.all([
    resolveDailyBudgetCny(store, { env, now: ts, dailyBudgetCny }),
    readTodaySpentCny(store, dateUtc, ts),
  ]);

  if (budgetCny === null) {
    return {
      status: 'unconfigured',
      enforceHard,
      allowed: true,
      spentCny: roundCostCny(spentCny),
      budgetCny: null,
      ratio: null,
      dateUtc,
    };
  }

  const rawRatio = spentCny / budgetCny;
  const status = rawRatio >= 1
    ? 'exceeded'
    : (rawRatio >= BUDGET_WARNING_RATIO ? 'warning' : 'ok');
  return {
    status,
    enforceHard,
    allowed: !(enforceHard && status === 'exceeded'),
    spentCny: roundCostCny(spentCny),
    budgetCny,
    ratio: Number(rawRatio.toFixed(4)),
    dateUtc,
  };
}

function budgetStatusHeaderValue(budget) {
  const st = budget?.status;
  if (st === 'warning' || st === 'exceeded' || st === 'ok') return st;
  return 'ok';
}

function resetCapabilityGovernanceForTest() {
  rateLimitWindows.clear();
  todaySpendCache = new WeakMap();
}

module.exports = {
  RATE_LIMIT_WINDOW_MS,
  MAX_RATE_LIMIT_KEYS,
  DEFAULT_RATE_LIMIT_PER_MIN,
  DEFAULT_RATE_LIMITS,
  BUDGET_WARNING_RATIO,
  BUDGET_SPEND_CACHE_TTL_MS,
  isHardBudgetEnforcementEnabled,
  resolveRateLimitPerMinute,
  checkCapabilityRateLimit,
  evaluateCapabilityBudget,
  budgetStatusHeaderValue,
  resetCapabilityGovernanceForTest,
};
