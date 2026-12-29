'use strict';

const crypto = require('node:crypto');
const {
  ALLOWED_DAYS,
  CACHE_TTL_MS,
  DEFAULT_DAYS,
  REFRESH_COOLDOWN_MS,
  parseDailyBudget,
  roundMoney,
  summarizeDailyCostTrends,
} = require('./azureCostTelemetry');

const VOLCENGINE_BILLING_HOST = 'billing.volcengineapi.com';
const VOLCENGINE_BILLING_REGION = 'cn-north-1';
const VOLCENGINE_BILLING_SERVICE = 'billing';
const VOLCENGINE_BILLING_ACTION = 'ListCostAnalysisOpenApi';
const VOLCENGINE_BILLING_VERSION = '2022-01-01';
const CACHE_KEY = 'volcengine-cost-telemetry-v1';
const REQUEST_TIMEOUT_MS = 12_000;
const PAGE_LIMIT = 100;
const MAX_PAGES = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const CST_OFFSET_HOURS = 8;
const CST_OFFSET_MS = CST_OFFSET_HOURS * 60 * 60 * 1000;
const SUMMARY_LABELS = new Set(['总费用', 'total', 'total cost']);

function trimStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeRfc3986(str) {
  return encodeURIComponent(String(str)).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function formatVolcengineDate(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function formatCstDate(ms) {
  return new Date(ms + CST_OFFSET_MS).toISOString().slice(0, 10);
}

function parseVolcDate(raw) {
  const text = trimStr(String(raw || ''));
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  if (/^\d{8}$/.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  return '';
}

function signVolcengineRequest({
  accessKeyId,
  secretAccessKey,
  method = 'POST',
  host = VOLCENGINE_BILLING_HOST,
  path = '/',
  query = {},
  body = '',
  service = VOLCENGINE_BILLING_SERVICE,
  region = VOLCENGINE_BILLING_REGION,
  contentType = 'application/json',
  nowMs = Date.now(),
}) {
  const upperMethod = String(method || 'POST').toUpperCase();
  const xDate = formatVolcengineDate(nowMs);
  const shortDate = xDate.slice(0, 8);
  const payload = typeof body === 'string' ? body : JSON.stringify(body || {});
  const bodyHash = sha256Hex(payload);

  const canonicalQuery = Object.entries(query || {})
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const headerPairs = [
    ['content-type', contentType],
    ['host', host],
    ['x-content-sha256', bodyHash],
    ['x-date', xDate],
  ];
  const canonicalHeaders = `${headerPairs.map(([k, v]) => `${k}:${v}`).join('\n')}\n`;
  const signedHeaders = headerPairs.map(([k]) => k).join(';');
  const canonicalRequest = [
    upperMethod,
    path,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    bodyHash,
  ].join('\n');

  const credentialScope = `${shortDate}/${region}/${service}/request`;
  const stringToSign = [
    'HMAC-SHA256',
    xDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(secretAccessKey, shortDate);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization = `HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const url = `https://${host}${path}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
  const headers = {
    'Content-Type': contentType,
    Host: host,
    'X-Date': xDate,
    'X-Content-Sha256': bodyHash,
    Authorization: authorization,
  };
  return { url, headers, payload };
}

function getVolcengineCostConfig({ env = process.env, vaultFields = null } = {}) {
  const vaultAk = trimStr(vaultFields?.accessKeyId);
  const vaultSk = trimStr(vaultFields?.secretAccessKey);
  if (vaultAk && vaultSk) {
    const dailyBudget = parseDailyBudget(vaultFields?.dailyBudget) ?? parseDailyBudget(env?.VOLCENGINE_COST_DAILY_BUDGET);
    return {
      configured: true,
      authMode: 'vault',
      accessKeyId: vaultAk,
      secretAccessKey: vaultSk,
      dailyBudget,
      scopeLabel: `ak/${vaultAk.slice(0, 6)}…`,
    };
  }

  const envAk = trimStr(env?.VOLCENGINE_COST_ACCESS_KEY_ID);
  const envSk = trimStr(env?.VOLCENGINE_COST_SECRET_ACCESS_KEY);
  if (envAk && envSk) {
    return {
      configured: true,
      authMode: 'env',
      accessKeyId: envAk,
      secretAccessKey: envSk,
      dailyBudget: parseDailyBudget(env?.VOLCENGINE_COST_DAILY_BUDGET),
      scopeLabel: `ak/${envAk.slice(0, 6)}…`,
    };
  }

  return {
    configured: false,
    authMode: 'none',
    accessKeyId: '',
    secretAccessKey: '',
    dailyBudget: parseDailyBudget(env?.VOLCENGINE_COST_DAILY_BUDGET),
    scopeLabel: '',
  };
}

function mapVolcengineErrorCode(rawCode, httpStatus) {
  const code = trimStr(rawCode);
  if (httpStatus === 429 || code === 'FrequentRequest' || /throttl|rate|limit/i.test(code)) return 'RATE_LIMITED';
  if (httpStatus === 401 || httpStatus === 403 || /InvalidAuthorization|SignatureDoesNotMatch|InvalidAccessKey|AccessDenied|RequestReject|Unauthorized/i.test(code)) {
    return 'AUTH_ERROR';
  }
  return 'UPSTREAM_ERROR';
}

function parseCostAnalysisResponse(payload, httpStatus = 200) {
  const metaErr = payload?.ResponseMetadata?.Error;
  if (metaErr && typeof metaErr === 'object') {
    const upstreamCode = trimStr(metaErr.Code) || 'UPSTREAM_ERROR';
    const upstreamMsg = trimStr(metaErr.Message) || `Volcengine billing error (${upstreamCode})`;
    const err = new Error(upstreamMsg);
    err.code = mapVolcengineErrorCode(upstreamCode, httpStatus);
    err.upstreamCode = upstreamCode;
    err.httpStatus = httpStatus;
    throw err;
  }

  const result = payload?.Result && typeof payload.Result === 'object' ? payload.Result : payload;
  const rawCurrency = trimStr(result?.Currency).slice(0, 8).toUpperCase();
  const currency = rawCurrency || 'CNY';
  const items = Array.isArray(result?.CostData) ? result.CostData : [];
  const productRows = [];
  const summaryRows = [];

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const label = trimStr(item.ClassifyItem).slice(0, 80) || '其他产品';
    const isSummary = SUMMARY_LABELS.has(label.toLowerCase());
    const costs = Array.isArray(item.Costs) ? item.Costs : [];
    for (const point of costs) {
      if (!point || typeof point !== 'object') continue;
      const date = parseVolcDate(point.TimeStr);
      const amount = Number(point.Amount);
      if (!date || !Number.isFinite(amount)) continue;
      const row = { date, cost: roundMoney(Math.max(0, amount)), service: label };
      if (isSummary) summaryRows.push(row);
      else productRows.push(row);
    }
  }

  return {
    productRows,
    summaryRows,
    currency,
    total: Number.isFinite(Number(result?.Total)) ? Number(result.Total) : items.length,
  };
}

async function callCostAnalysisPage(config, {
  beginDate,
  endDate,
  limit = PAGE_LIMIT,
  offset = 0,
  nowMs = Date.now(),
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch_unavailable');
  const bodyObj = {
    BeginTimeStr: beginDate,
    EndTimeStr: endDate,
    TimeGranularity: 1,
    ClassifyDimension: 3,
    CostType: 2,
    Limit: limit,
    Offset: offset,
  };
  const { url, headers, payload } = signVolcengineRequest({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    method: 'POST',
    host: VOLCENGINE_BILLING_HOST,
    path: '/',
    query: { Action: VOLCENGINE_BILLING_ACTION, Version: VOLCENGINE_BILLING_VERSION },
    body: JSON.stringify(bodyObj),
    service: VOLCENGINE_BILLING_SERVICE,
    region: VOLCENGINE_BILLING_REGION,
    nowMs,
  });

  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: payload,
    signal,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (!res.ok) {
    if (json?.ResponseMetadata?.Error) {
      parseCostAnalysisResponse(json, res.status);
    }
    const err = new Error(`volcengine_cost_api_http_${res.status}`);
    err.code = mapVolcengineErrorCode('', res.status);
    err.httpStatus = res.status;
    throw err;
  }
  return parseCostAnalysisResponse(json, res.status);
}

async function queryVolcengineDailyCosts(config, {
  days = DEFAULT_DAYS,
  nowMs = Date.now(),
  fetchImpl = globalThis.fetch,
  signal,
  limit = PAGE_LIMIT,
  maxPages = MAX_PAGES,
} = {}) {
  const endDate = formatCstDate(nowMs);
  const startDate = formatCstDate(nowMs - (Math.max(1, days) - 1) * DAY_MS);
  const allProductRows = [];
  let summaryRows = [];
  let currency = 'CNY';

  for (let page = 0; page < maxPages; page += 1) {
    const offset = page * limit;
    const parsed = await callCostAnalysisPage(config, {
      beginDate: startDate,
      endDate,
      limit,
      offset,
      nowMs,
      fetchImpl,
      signal,
    });
    if (parsed.currency) currency = parsed.currency;
    if (page === 0 && parsed.summaryRows.length) summaryRows = parsed.summaryRows;
    allProductRows.push(...parsed.productRows);
    if (offset + limit >= parsed.total || parsed.productRows.length === 0) break;
  }

  return {
    rows: allProductRows.length > 0 ? allProductRows : summaryRows,
    currency,
  };
}

function buildUnconfiguredReport(days) {
  return {
    provider: 'volcengine',
    timezone: 'UTC+8',
    configured: false,
    days,
    currency: 'CNY',
    vaultKeyId: 'volcengine_billing',
    setupGuide: {
      vaultLabel: '火山引擎费用 (Billing OpenAPI)',
      iamPolicy: 'BillingReadOnlyAccess',
      requiredEnvVars: [
        'VOLCENGINE_COST_ACCESS_KEY_ID',
        'VOLCENGINE_COST_SECRET_ACCESS_KEY',
      ],
      optionalEnvVars: [
        'VOLCENGINE_COST_DAILY_BUDGET',
      ],
    },
  };
}

async function readCachedBucket(store, days) {
  if (!store || typeof store.getProtocolProbe !== 'function') return { entry: null };
  const slot = await store.getProtocolProbe(CACHE_KEY).catch(() => null);
  const buckets = slot?.value && typeof slot.value === 'object' ? slot.value.buckets : null;
  const entry = buckets && typeof buckets === 'object' ? buckets[String(days)] || null : null;
  return { entry };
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

async function loadVolcengineCostTelemetry({
  store = null,
  env = process.env,
  vaultFields = null,
  days = DEFAULT_DAYS,
  forceRefresh = false,
  nowMs = Date.now(),
  fetchImpl = globalThis.fetch,
} = {}) {
  const safeDays = ALLOWED_DAYS.has(days) ? days : DEFAULT_DAYS;
  let resolvedVaultFields = vaultFields;
  if (!resolvedVaultFields && store && typeof store.getCapabilityVault === 'function') {
    const { resolveCapabilityKeyFields } = require('./capabilityVault');
    resolvedVaultFields = await resolveCapabilityKeyFields(store, 'volcengine_billing', env).catch(() => null);
  }

  const config = getVolcengineCostConfig({ env, vaultFields: resolvedVaultFields });
  const { entry: cached } = await readCachedBucket(store, safeDays);

  if (!config.configured) {
    if (cached?.report) {
      return {
        provider: 'volcengine',
        timezone: 'UTC+8',
        ...cached.report,
        cached: true,
        stale: true,
        authMode: 'cached_only',
      };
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
      provider: 'volcengine',
      timezone: 'UTC+8',
      ...cached.report,
      cached: true,
      stale: false,
      authMode: config.authMode,
      cooldownActive: forceRefresh && cacheAgeMs < REFRESH_COOLDOWN_MS,
    };
  }

  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    const { rows, currency } = await queryVolcengineDailyCosts(config, {
      days: safeDays,
      nowMs,
      fetchImpl,
      signal,
    });
    const report = {
      provider: 'volcengine',
      timezone: 'UTC+8',
      ...summarizeDailyCostTrends(rows, {
        days: safeDays,
        nowMs,
        dailyBudget: config.dailyBudget,
        scopeLabel: config.scopeLabel,
        currency,
        timezoneOffsetHours: CST_OFFSET_HOURS,
      }),
    };
    await writeCachedBucket(store, safeDays, report, nowMs);
    return { ...report, cached: false, stale: false, authMode: config.authMode };
  } catch (error) {
    const errCode = error?.code || 'UPSTREAM_ERROR';
    if (cached?.report) {
      return {
        provider: 'volcengine',
        timezone: 'UTC+8',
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
  CACHE_KEY,
  VOLCENGINE_BILLING_ACTION,
  VOLCENGINE_BILLING_HOST,
  VOLCENGINE_BILLING_REGION,
  VOLCENGINE_BILLING_SERVICE,
  VOLCENGINE_BILLING_VERSION,
  formatCstDate,
  signVolcengineRequest,
  getVolcengineCostConfig,
  parseCostAnalysisResponse,
  queryVolcengineDailyCosts,
  loadVolcengineCostTelemetry,
};
