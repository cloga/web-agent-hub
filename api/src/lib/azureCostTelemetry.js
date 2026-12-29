'use strict';

const COST_API_VERSION = '2023-11-01';
const MSI_API_VERSION = '2019-08-01';
const ARM_SCOPE = 'https://management.azure.com/.default';
const ARM_RESOURCE = 'https://management.azure.com/';
const CACHE_KEY = 'azure-cost-telemetry-v1';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 12_000;
const ALLOWED_DAYS = new Set([14, 30]);
const DEFAULT_DAYS = 14;
const MAX_TOP_SERVICES = 8;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RG_RE = /^[A-Za-z0-9._()\-]{1,90}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function trimStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function roundMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10000) / 10000;
}

function parseDailyBudget(raw) {
  const text = trimStr(raw);
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) && n > 0 && n <= 1_000_000 ? roundMoney(n) : null;
}

function getAzureCostConfig(env = process.env) {
  const rawSub = trimStr(env?.AZURE_COST_SUBSCRIPTION_ID);
  const subscriptionId = UUID_RE.test(rawSub) ? rawSub.toLowerCase() : '';
  const rawRg = trimStr(env?.AZURE_COST_RESOURCE_GROUP);
  const resourceGroup = RG_RE.test(rawRg) ? rawRg : '';
  const dailyBudget = parseDailyBudget(env?.AZURE_COST_DAILY_BUDGET);

  const rawTenant = trimStr(env?.AZURE_COST_TENANT_ID);
  const tenantId = UUID_RE.test(rawTenant) ? rawTenant.toLowerCase() : '';
  const clientId = trimStr(env?.AZURE_COST_CLIENT_ID);
  const clientSecret = trimStr(env?.AZURE_COST_CLIENT_SECRET);
  const identityEndpoint = trimStr(env?.IDENTITY_ENDPOINT);
  const identityHeader = trimStr(env?.IDENTITY_HEADER);

  let authMode = 'none';
  if (subscriptionId && tenantId && clientId && clientSecret) {
    authMode = 'service_principal';
  } else if (subscriptionId && identityEndpoint && identityHeader) {
    authMode = 'managed_identity';
  }

  return {
    configured: authMode !== 'none',
    authMode,
    subscriptionId,
    resourceGroup,
    scopeLabel: resourceGroup ? `rg/${resourceGroup}` : (subscriptionId ? `sub/${subscriptionId.slice(0, 8)}…` : ''),
    dailyBudget,
    tenantId,
    clientId,
    clientSecret,
    identityEndpoint,
    identityHeader,
  };
}

function formatUtcDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseUsageDate(raw) {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 20000101 && raw <= 21991231) {
    const s = String(raw);
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }
  const text = trimStr(String(raw || ''));
  if (/^\d{8}$/.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  return '';
}

async function acquireArmAccessToken(config, { fetchImpl = globalThis.fetch, signal } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch_unavailable');
  if (config.authMode === 'service_principal') {
    const url = `https://login.microsoftonline.com/${encodeURIComponent(config.tenantId)}/oauth2/v2.0/token`;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: config.clientId,
      client_secret: config.clientSecret,
      scope: ARM_SCOPE,
    });
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal,
    });
    if (!res.ok) {
      const err = new Error(`token_http_${res.status}`);
      err.code = 'TOKEN_ERROR';
      err.httpStatus = res.status;
      throw err;
    }
    const json = await res.json();
    const token = trimStr(json?.access_token);
    if (!token) {
      const err = new Error('token_missing');
      err.code = 'TOKEN_ERROR';
      throw err;
    }
    return token;
  }

  if (config.authMode === 'managed_identity') {
    const url = new URL(config.identityEndpoint);
    url.searchParams.set('api-version', MSI_API_VERSION);
    url.searchParams.set('resource', ARM_RESOURCE);
    if (config.clientId) url.searchParams.set('client_id', config.clientId);
    const res = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: { 'X-IDENTITY-HEADER': config.identityHeader },
      signal,
    });
    if (!res.ok) {
      const err = new Error(`msi_http_${res.status}`);
      err.code = 'TOKEN_ERROR';
      err.httpStatus = res.status;
      throw err;
    }
    const json = await res.json();
    const token = trimStr(json?.access_token);
    if (!token) {
      const err = new Error('msi_token_missing');
      err.code = 'TOKEN_ERROR';
      throw err;
    }
    return token;
  }

  const err = new Error('azure_cost_not_configured');
  err.code = 'NOT_CONFIGURED';
  throw err;
}

function buildCostQueryUrl(config) {
  const scope = config.resourceGroup
    ? `/subscriptions/${encodeURIComponent(config.subscriptionId)}/resourceGroups/${encodeURIComponent(config.resourceGroup)}`
    : `/subscriptions/${encodeURIComponent(config.subscriptionId)}`;
  return `https://management.azure.com${scope}/providers/Microsoft.CostManagement/query?api-version=${COST_API_VERSION}`;
}

function parseCostQueryResponse(payload) {
  const columns = Array.isArray(payload?.properties?.columns) ? payload.properties.columns : [];
  const rows = Array.isArray(payload?.properties?.rows) ? payload.properties.rows : [];
  const findCol = (names) => columns.findIndex((c) => names.includes(String(c?.name || '').toLowerCase()));
  const costIdx = findCol(['cost', 'pretaxcost', 'costusd']);
  const dateIdx = findCol(['usagedate', 'date']);
  const serviceIdx = findCol(['servicename', 'service']);
  const currencyIdx = findCol(['currency']);
  if (costIdx < 0 || dateIdx < 0) return { rows: [], currency: 'USD' };

  let currency = 'USD';
  const parsed = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const date = parseUsageDate(row[dateIdx]);
    const cost = Number(row[costIdx]);
    if (!date || !Number.isFinite(cost)) continue;
    const service = serviceIdx >= 0 && trimStr(String(row[serviceIdx] || ''))
      ? trimStr(String(row[serviceIdx])).slice(0, 80)
      : 'Other';
    if (currencyIdx >= 0 && trimStr(String(row[currencyIdx] || ''))) {
      currency = trimStr(String(row[currencyIdx])).slice(0, 8).toUpperCase();
    }
    parsed.push({ date, cost: roundMoney(Math.max(0, cost)), service });
  }
  return { rows: parsed, currency };
}

async function queryAzureDailyCosts(config, { days = DEFAULT_DAYS, nowMs = Date.now(), fetchImpl = globalThis.fetch, signal } = {}) {
  const token = await acquireArmAccessToken(config, { fetchImpl, signal });
  const endDate = formatUtcDate(nowMs);
  const startDate = formatUtcDate(nowMs - (days - 1) * DAY_MS);
  const body = {
    type: 'ActualCost',
    timeframe: 'Custom',
    timePeriod: {
      from: `${startDate}T00:00:00+00:00`,
      to: `${endDate}T23:59:59+00:00`,
    },
    dataset: {
      granularity: 'Daily',
      aggregation: {
        totalCost: { name: 'Cost', function: 'Sum' },
      },
      grouping: [
        { type: 'Dimension', name: 'ServiceName' },
      ],
    },
  };
  const res = await fetchImpl(buildCostQueryUrl(config), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const err = new Error(`cost_api_http_${res.status}`);
    err.code = res.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM_ERROR';
    err.httpStatus = res.status;
    throw err;
  }
  const payload = await res.json();
  return parseCostQueryResponse(payload);
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function evaluateHealth({ completeDays, todayCost, dailyBudget }) {
  if (!completeDays.length && todayCost <= 0) {
    return { status: 'no_data', baselineDailyCost: 0, ratioToBaseline: null, reason: 'no_cost_samples' };
  }
  const latest = completeDays.length ? completeDays[completeDays.length - 1] : { date: '', cost: todayCost };
  const prior = completeDays.length > 1 ? completeDays.slice(0, -1).map((d) => d.cost) : [];
  const baseline = roundMoney(prior.length ? median(prior) : latest.cost);
  const latestCost = latest.cost;
  const effectiveCheckCost = Math.max(latestCost, todayCost);
  const ratio = baseline > 0 ? Math.round((latestCost / baseline) * 100) / 100 : null;

  if (dailyBudget !== null && effectiveCheckCost > dailyBudget) {
    return { status: 'spike', baselineDailyCost: baseline, ratioToBaseline: ratio, reason: 'over_daily_budget' };
  }
  if ((baseline > 0 && latestCost >= baseline * 2.5 && latestCost - baseline >= 1.0)
    || (prior.length >= 3 && baseline === 0 && latestCost >= 2.0)) {
    return { status: 'spike', baselineDailyCost: baseline, ratioToBaseline: ratio, reason: 'spike_vs_baseline' };
  }
  if (dailyBudget !== null && effectiveCheckCost >= dailyBudget * 0.8) {
    return { status: 'elevated', baselineDailyCost: baseline, ratioToBaseline: ratio, reason: 'near_daily_budget' };
  }
  if ((baseline > 0 && latestCost >= baseline * 1.5 && latestCost - baseline >= 0.5)
    || (prior.length >= 3 && baseline === 0 && latestCost >= 0.5)) {
    return { status: 'elevated', baselineDailyCost: baseline, ratioToBaseline: ratio, reason: 'elevated_vs_baseline' };
  }
  return { status: 'normal', baselineDailyCost: baseline, ratioToBaseline: ratio, reason: 'within_baseline' };
}

function summarizeDailyCostTrends(rawRows, {
  days = DEFAULT_DAYS,
  nowMs = Date.now(),
  dailyBudget = null,
  scopeLabel = '',
  currency = 'USD',
  timezoneOffsetHours = 0,
} = {}) {
  const tzOffsetMs = Number.isFinite(timezoneOffsetHours) ? timezoneOffsetHours * 60 * 60 * 1000 : 0;
  const formatDay = (ms) => formatUtcDate(ms + tzOffsetMs);
  const todayStr = formatDay(nowMs);
  const dateList = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    dateList.push(formatDay(nowMs - offset * DAY_MS));
  }
  const dayMap = new Map(dateList.map((date) => [date, { date, cost: 0, partial: date === todayStr }]));
  const serviceTotals = new Map();

  for (const row of Array.isArray(rawRows) ? rawRows : []) {
    const slot = dayMap.get(row.date);
    if (!slot) continue;
    const cost = Math.max(0, Number(row.cost) || 0);
    slot.cost = roundMoney(slot.cost + cost);
    const svc = row.service || 'Other';
    serviceTotals.set(svc, roundMoney((serviceTotals.get(svc) || 0) + cost));
  }

  const daily = dateList.map((d) => dayMap.get(d));
  const totalCost = roundMoney(daily.reduce((sum, d) => sum + d.cost, 0));
  const completeDays = daily.filter((d) => !d.partial);
  const avgDenom = completeDays.length || daily.length || 1;
  const completeTotal = completeDays.reduce((sum, d) => sum + d.cost, 0);
  const dailyAverage = roundMoney((completeDays.length ? completeTotal : totalCost) / avgDenom);
  const latestCompleteDay = completeDays.length ? completeDays[completeDays.length - 1] : null;
  const todayEntry = daily.find((d) => d.partial) || null;
  const todayCost = todayEntry ? todayEntry.cost : 0;
  const peakDay = daily.reduce((best, cur) => (!best || cur.cost > best.cost ? cur : best), null);
  const projectedMonthlyCost = roundMoney(dailyAverage * 30);

  const topServices = Array.from(serviceTotals.entries())
    .filter(([, cost]) => cost > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_TOP_SERVICES)
    .map(([service, cost]) => ({
      service,
      cost: roundMoney(cost),
      share: totalCost > 0 ? Math.round((cost / totalCost) * 10000) / 10000 : 0,
    }));

  const health = evaluateHealth({ completeDays, todayCost, dailyBudget });

  return {
    configured: true,
    days,
    currency,
    scopeLabel,
    generatedAt: new Date(nowMs).toISOString(),
    totals: {
      totalCost,
      dailyAverage,
      latestCompleteDay,
      todayCost,
      projectedMonthlyCost,
      peakDay,
      dailyBudget,
    },
    health,
    daily,
    topServices,
  };
}

function buildUnconfiguredReport(days) {
  return {
    configured: false,
    days,
    currency: 'USD',
    setupGuide: {
      rbacRole: 'Cost Management Reader',
      requiredEnvVars: [
        'AZURE_COST_SUBSCRIPTION_ID',
        'AZURE_COST_TENANT_ID',
        'AZURE_COST_CLIENT_ID',
        'AZURE_COST_CLIENT_SECRET',
      ],
      optionalEnvVars: [
        'AZURE_COST_RESOURCE_GROUP',
        'AZURE_COST_DAILY_BUDGET',
      ],
      managedIdentityNote: 'On BYO Azure Functions with Managed Identity, only AZURE_COST_SUBSCRIPTION_ID is required.',
    },
  };
}

async function readCachedBucket(store, days) {
  if (!store || typeof store.getProtocolProbe !== 'function') return { slot: null, entry: null };
  const slot = await store.getProtocolProbe(CACHE_KEY).catch(() => null);
  const buckets = slot?.value && typeof slot.value === 'object' ? slot.value.buckets : null;
  const entry = buckets && typeof buckets === 'object' ? buckets[String(days)] || null : null;
  return { slot, entry };
}

async function writeCachedBucket(store, days, report, nowMs) {
  if (!store || typeof store.saveProtocolProbe !== 'function') return;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const slot = await store.getProtocolProbe(CACHE_KEY).catch(() => null);
    const prevBuckets = slot?.value?.buckets && typeof slot.value.buckets === 'object'
      ? { ...slot.value.buckets }
      : {};
    prevBuckets[String(days)] = { report, fetchedAtMs: nowMs };
    const nextValue = { version: 1, updatedAt: new Date(nowMs).toISOString(), buckets: prevBuckets };
    const ok = await store.saveProtocolProbe(CACHE_KEY, slot?.etag, nextValue).catch(() => false);
    if (ok) return;
  }
}

async function loadAzureCostTelemetry({
  store = null,
  env = process.env,
  days = DEFAULT_DAYS,
  forceRefresh = false,
  nowMs = Date.now(),
  fetchImpl = globalThis.fetch,
} = {}) {
  const safeDays = ALLOWED_DAYS.has(days) ? days : DEFAULT_DAYS;
  const config = getAzureCostConfig(env);
  const { entry: cached } = await readCachedBucket(store, safeDays);

  if (!config.configured) {
    if (cached?.report) {
      return { ...cached.report, cached: true, stale: true, authMode: 'cached_only' };
    }
    return buildUnconfiguredReport(safeDays);
  }

  const cacheAgeMs = cached?.fetchedAtMs ? Math.max(0, nowMs - cached.fetchedAtMs) : Infinity;
  const canUseCache = Boolean(cached?.report) && (
    (!forceRefresh && cacheAgeMs < CACHE_TTL_MS)
    || (forceRefresh && cacheAgeMs < REFRESH_COOLDOWN_MS)
  );
  if (canUseCache) {
    return {
      ...cached.report,
      cached: true,
      stale: false,
      authMode: config.authMode,
      cooldownActive: forceRefresh && cacheAgeMs < REFRESH_COOLDOWN_MS,
    };
  }

  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    const { rows, currency } = await queryAzureDailyCosts(config, {
      days: safeDays, nowMs, fetchImpl, signal,
    });
    const report = summarizeDailyCostTrends(rows, {
      days: safeDays,
      nowMs,
      dailyBudget: config.dailyBudget,
      scopeLabel: config.scopeLabel,
      currency,
    });
    await writeCachedBucket(store, safeDays, report, nowMs);
    return { ...report, cached: false, stale: false, authMode: config.authMode };
  } catch (error) {
    const errCode = error?.code || 'UPSTREAM_ERROR';
    if (cached?.report) {
      return {
        ...cached.report,
        cached: true,
        stale: true,
        authMode: config.authMode,
        refreshError: errCode,
      };
    }
    throw error;
  }
}

module.exports = {
  ALLOWED_DAYS,
  CACHE_KEY,
  CACHE_TTL_MS,
  DEFAULT_DAYS,
  REFRESH_COOLDOWN_MS,
  parseDailyBudget,
  roundMoney,
  getAzureCostConfig,
  acquireArmAccessToken,
  buildCostQueryUrl,
  parseCostQueryResponse,
  queryAzureDailyCosts,
  summarizeDailyCostTrends,
  loadAzureCostTelemetry,
};
