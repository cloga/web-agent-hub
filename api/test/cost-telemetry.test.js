'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};

const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { MemoryStore } = require('../src/lib/store');
const {
  getAzureCostConfig,
  parseCostQueryResponse,
  summarizeDailyCostTrends,
  loadAzureCostTelemetry,
} = require('../src/lib/azureCostTelemetry');
const {
  listCoveredMonths,
  signVolcengineRequest,
  getVolcengineCostConfig,
  parseBillDetailResponse,
  parseCostAnalysisResponse,
  loadVolcengineCostTelemetry,
} = require('../src/lib/volcengineCostTelemetry');
const { upsertCapabilityKey } = require('../src/lib/capabilityVault');
const { handleCostTelemetry } = require('../src/functions/costTelemetry');

const SUB_ID = '11111111-2222-3333-4444-555555555555';
const TENANT_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const NOW_MS = Date.parse('2026-12-23T08:00:00Z');

function baseEnv(extra = {}) {
  return {
    HUB_SESSION_SECRET: 'cost-telemetry-fixture-secret',
    HUB_MEMBERS_JSON: JSON.stringify([
      { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      { memberId: 'reader', role: 'member', allowedHosts: ['a'] },
    ]),
    ...extra,
  };
}

function makeReq(query = '', memberId = '', env = baseEnv()) {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  process.env.HUB_SESSION_SECRET = env.HUB_SESSION_SECRET;
  try {
    return {
      url: `http://localhost/api/cost-telemetry${query}`,
      headers: memberId ? { cookie: buildSessionCookie(signSessionToken(memberId)).split(';')[0] } : {},
    };
  } finally {
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
  }
}

test('getAzureCostConfig distinguishes service principal, managed identity, and unconfigured modes', () => {
  assert.equal(getAzureCostConfig({}).configured, false);
  const sp = getAzureCostConfig({
    AZURE_COST_SUBSCRIPTION_ID: SUB_ID,
    AZURE_COST_TENANT_ID: TENANT_ID,
    AZURE_COST_CLIENT_ID: 'app-id',
    AZURE_COST_CLIENT_SECRET: 'secret-val',
    AZURE_COST_RESOURCE_GROUP: 'rg-web-agent-hub',
    AZURE_COST_DAILY_BUDGET: '2.5',
  });
  assert.equal(sp.configured, true);
  assert.equal(sp.authMode, 'service_principal');
  assert.equal(sp.scopeLabel, 'rg/rg-web-agent-hub');
  assert.equal(sp.dailyBudget, 2.5);

  const msi = getAzureCostConfig({
    AZURE_COST_SUBSCRIPTION_ID: SUB_ID,
    IDENTITY_ENDPOINT: 'http://127.0.0.1:41234/msi/token',
    IDENTITY_HEADER: 'msi-header',
  });
  assert.equal(msi.configured, true);
  assert.equal(msi.authMode, 'managed_identity');
});

test('parseCostQueryResponse and summarizeDailyCostTrends zero-fill dates, compute topServices, and detect spikes', () => {
  const parsed = parseCostQueryResponse({
    properties: {
      columns: [
        { name: 'Cost' },
        { name: 'UsageDate' },
        { name: 'ServiceName' },
        { name: 'Currency' },
      ],
      rows: [
        [0.4, 20261218, 'Storage', 'USD'],
        [0.6, 20261219, 'Azure Functions', 'USD'],
        [0.5, 20261220, 'Storage', 'USD'],
        [0.5, 20261221, 'Web PubSub', 'USD'],
        [3.2, 20261222, 'Azure Functions', 'USD'],
        [0.3, 20261222, 'Storage', 'USD'],
        [0.2, 20261223, 'Storage', 'USD'],
      ],
    },
  });
  assert.equal(parsed.currency, 'USD');
  assert.equal(parsed.rows.length, 7);

  const report = summarizeDailyCostTrends(parsed.rows, {
    days: 14,
    nowMs: NOW_MS,
    dailyBudget: 3.0,
    scopeLabel: 'rg/web-agent-hub',
    currency: parsed.currency,
  });
  assert.equal(report.daily.length, 14);
  assert.equal(report.daily[0].date, '2026-12-10');
  assert.equal(report.daily[13].date, '2026-12-23');
  assert.equal(report.daily[13].partial, true);
  assert.equal(report.totals.latestCompleteDay.date, '2026-12-22');
  assert.equal(report.totals.latestCompleteDay.cost, 3.5);
  assert.equal(report.totals.todayCost, 0.2);
  assert.equal(report.topServices[0].service, 'Azure Functions');
  assert.equal(report.topServices[0].cost, 3.8);
  assert.equal(report.health.status, 'spike');
  assert.equal(report.health.reason, 'over_daily_budget');

  const normalReport = summarizeDailyCostTrends([
    { date: '2026-12-19', cost: 0.4, service: 'Storage' },
    { date: '2026-12-20', cost: 0.45, service: 'Storage' },
    { date: '2026-12-21', cost: 0.42, service: 'Storage' },
    { date: '2026-12-22', cost: 0.48, service: 'Storage' },
  ], { days: 14, nowMs: NOW_MS, dailyBudget: 5.0 });
  assert.equal(normalReport.health.status, 'normal');
});

test('loadAzureCostTelemetry caches results, enforces refresh cooldown, and falls back to stale cache on 429', async () => {
  const store = new MemoryStore();
  const env = baseEnv({
    AZURE_COST_SUBSCRIPTION_ID: SUB_ID,
    AZURE_COST_TENANT_ID: TENANT_ID,
    AZURE_COST_CLIENT_ID: 'client-id',
    AZURE_COST_CLIENT_SECRET: 'client-secret',
  });
  let costCalls = 0;
  let failCost = false;
  const fakeFetch = async (url) => {
    if (String(url).includes('oauth2/v2.0/token')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'fake-arm-token' }) };
    }
    costCalls += 1;
    if (failCost) return { ok: false, status: 429, json: async () => ({}) };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        properties: {
          columns: [{ name: 'Cost' }, { name: 'UsageDate' }, { name: 'ServiceName' }, { name: 'Currency' }],
          rows: [[1.25, 20261222, 'Azure Functions', 'USD']],
        },
      }),
    };
  };

  const first = await loadAzureCostTelemetry({ store, env, days: 14, nowMs: NOW_MS, fetchImpl: fakeFetch });
  assert.equal(first.configured, true);
  assert.equal(first.cached, false);
  assert.equal(costCalls, 1);

  const second = await loadAzureCostTelemetry({ store, env, days: 14, nowMs: NOW_MS + 10_000, fetchImpl: fakeFetch });
  assert.equal(second.cached, true);
  assert.equal(costCalls, 1);

  const cooldown = await loadAzureCostTelemetry({
    store, env, days: 14, forceRefresh: true, nowMs: NOW_MS + 10_000, fetchImpl: fakeFetch,
  });
  assert.equal(cooldown.cooldownActive, true);
  assert.equal(costCalls, 1);

  failCost = true;
  const stale = await loadAzureCostTelemetry({
    store, env, days: 14, forceRefresh: true, nowMs: NOW_MS + 120_000, fetchImpl: fakeFetch,
  });
  assert.equal(stale.stale, true);
  assert.equal(stale.refreshError, 'RATE_LIMITED');
  assert.equal(stale.totals.totalCost, 1.25);
  assert.equal(costCalls, 2);
});

test('handleCostTelemetry enforces owner auth, validates days, and returns unconfigured setup guide cleanly', async () => {
  const store = new MemoryStore();
  const env = baseEnv();

  const unauth = await handleCostTelemetry(makeReq('?days=14', '', env), { store, env, nowMs: NOW_MS });
  assert.equal(unauth.status, 401);

  const member = await handleCostTelemetry(makeReq('?days=14', 'reader', env), { store, env, nowMs: NOW_MS });
  assert.equal(member.status, 403);

  const badDays = await handleCostTelemetry(makeReq('?days=99', 'owner', env), { store, env, nowMs: NOW_MS });
  assert.equal(badDays.status, 400);

  const ok = await handleCostTelemetry(makeReq('?days=14', 'owner', env), { store, env, nowMs: NOW_MS });
  assert.equal(ok.status, 200);
  assert.equal(ok.jsonBody.ok, true);
  assert.equal(ok.jsonBody.configured, false);
  assert.equal(ok.jsonBody.setupGuide.rbacRole, 'Cost Management Reader');

  const badProvider = await handleCostTelemetry(makeReq('?days=14&provider=gcp', 'owner', env), { store, env, nowMs: NOW_MS });
  assert.equal(badProvider.status, 400);
  assert.equal(badProvider.jsonBody.code, 'INVALID_PROVIDER');

  const volcUnconf = await handleCostTelemetry(makeReq('?days=14&provider=volcengine', 'owner', env), { store, env, nowMs: NOW_MS });
  assert.equal(volcUnconf.status, 200);
  assert.equal(volcUnconf.jsonBody.ok, true);
  assert.equal(volcUnconf.jsonBody.provider, 'volcengine');
  assert.equal(volcUnconf.jsonBody.configured, false);
  assert.equal(volcUnconf.jsonBody.vaultKeyId, 'volcengine_billing');
});

test('Volcengine HMAC-SHA256 signing, CostData parsing, vault-first config, and daily trend caching', async () => {
  const signed = signVolcengineRequest({
    accessKeyId: 'AKLT1234567890',
    secretAccessKey: 'test-secret-key',
    query: { Version: '2022-01-01', Action: 'ListCostAnalysisOpenApi' },
    body: '{"TimeGranularity":1}',
    nowMs: NOW_MS,
  });
  assert.equal(signed.url, 'https://billing.volcengineapi.com/?Action=ListCostAnalysisOpenApi&Version=2022-01-01');
  assert.equal(signed.headers['X-Date'], '20261223T080000Z');
  assert.match(signed.headers.Authorization, /^HMAC-SHA256 Credential=AKLT1234567890\/20261223\/cn-north-1\/billing\/request, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature=[0-9a-f]{64}$/);

  const parsed = parseCostAnalysisResponse({
    ResponseMetadata: { RequestId: 'req-1' },
    Result: {
      Currency: '',
      Total: 2,
      CostData: [
        {
          ClassifyDimension: 3,
          ClassifyItem: '总费用',
          Costs: [
            { TimeStr: '2026-12-22', Amount: '18.500000' },
            { TimeStr: '2026-12-23', Amount: '3.200000' },
          ],
        },
        {
          ClassifyDimension: 3,
          ClassifyItem: '豆包语音',
          Costs: [
            { TimeStr: '2026-12-22', Amount: '12.500000' },
            { TimeStr: '2026-12-23', Amount: '3.200000' },
          ],
        },
        {
          ClassifyDimension: 3,
          ClassifyItem: '火山方舟',
          Costs: [
            { TimeStr: '2026-12-22', Amount: '6.000000' },
          ],
        },
      ],
    },
  });
  assert.equal(parsed.currency, 'CNY');
  assert.equal(parsed.productRows.length, 3);
  assert.equal(parsed.summaryRows.length, 2);

  assert.throws(
    () => parseCostAnalysisResponse({
      ResponseMetadata: { Error: { Code: 'InvalidAuthorization', Message: 'bad sig' } },
    }, 403),
    (err) => err.code === 'AUTH_ERROR' && err.upstreamCode === 'InvalidAuthorization',
  );

  const cfgVault = getVolcengineCostConfig({
    env: { VOLCENGINE_COST_ACCESS_KEY_ID: 'AK_ENV', VOLCENGINE_COST_SECRET_ACCESS_KEY: 'SK_ENV' },
    vaultFields: { accessKeyId: 'AKLT_VAULT_1', secretAccessKey: 'SK_VAULT', dailyBudget: '25' },
  });
  assert.equal(cfgVault.authMode, 'vault');
  assert.equal(cfgVault.dailyBudget, 25);
  assert.equal(cfgVault.scopeLabel, 'ak/AKLT_V…');

  assert.deepEqual(listCoveredMonths('2026-11-24', '2026-12-23'), ['2026-11', '2026-12']);
  assert.deepEqual(listCoveredMonths('2026-12-10', '2026-12-23'), ['2026-12']);

  const billParsed = parseBillDetailResponse({
    ResponseMetadata: { RequestId: 'req-bd' },
    Result: {
      Total: 2,
      List: [
        { ExpenseDate: '2026-12-22', ProductZh: '豆包语音', PayableAmount: '0.00', DiscountBillAmount: '12.50', OriginalBillAmount: '15.00', Currency: 'CNY' },
        { ExpenseDate: '2026-12-23', ProductZh: '火山方舟', PayableAmount: '0.00', DiscountBillAmount: '3.20', OriginalBillAmount: '3.20', Currency: 'CNY' },
      ],
    },
  });
  assert.equal(billParsed.currency, 'CNY');
  assert.equal(billParsed.entries.length, 2);
  assert.equal(billParsed.entries[0].discount, 12.5);

  const store = new MemoryStore();
  const env = baseEnv();
  let billingCalls = 0;
  let failBilling = false;
  let billDetailEmpty = false;
  const fakeFetch = async (url, init) => {
    billingCalls += 1;
    assert.equal(init.method, 'POST');
    if (failBilling) {
      return {
        ok: false,
        status: 429,
        async json() { return { ResponseMetadata: { Error: { Code: 'FrequentRequest', Message: 'slow down' } } }; },
      };
    }
    if (String(url).includes('Action=ListBillDetail')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ResponseMetadata: { RequestId: 'req-bd-ok' },
            Result: billDetailEmpty ? { Total: 0, List: [] } : {
              Total: 3,
              List: [
                { ExpenseDate: '2026-12-22', ProductZh: '豆包语音', PayableAmount: '0.00', DiscountBillAmount: '12.50', OriginalBillAmount: '15.00', Currency: 'CNY' },
                { ExpenseDate: '2026-12-22', ProductZh: '火山方舟', PayableAmount: '0.00', DiscountBillAmount: '6.00', OriginalBillAmount: '6.00', Currency: 'CNY' },
                { ExpenseDate: '2026-12-23', ProductZh: '豆包语音', PayableAmount: '0.00', DiscountBillAmount: '3.20', OriginalBillAmount: '3.20', Currency: 'CNY' },
              ],
            },
          };
        },
      };
    }
    assert.match(String(url), /^https:\/\/billing\.volcengineapi\.com\/\?Action=ListCostAnalysisOpenApi&Version=2022-01-01$/);
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ResponseMetadata: { RequestId: 'req-ok' },
          Result: {
            Currency: 'CNY',
            Total: 2,
            CostData: [
              { ClassifyDimension: 3, ClassifyItem: '总费用', Costs: [{ TimeStr: '2026-12-22', Amount: '18.5' }, { TimeStr: '2026-12-23', Amount: '3.2' }] },
              { ClassifyDimension: 3, ClassifyItem: '豆包语音', Costs: [{ TimeStr: '2026-12-22', Amount: '12.5' }, { TimeStr: '2026-12-23', Amount: '3.2' }] },
              { ClassifyDimension: 3, ClassifyItem: '火山方舟', Costs: [{ TimeStr: '2026-12-22', Amount: '6.0' }] },
            ],
          },
        };
      },
    };
  };

  const saved = await upsertCapabilityKey(store, {
    keyId: 'volcengine_billing',
    fields: { accessKeyId: 'AKLT_VAULT_1', secretAccessKey: 'SK_VAULT_SECRET', dailyBudget: '20' },
    updatedBy: 'owner',
    env,
    now: NOW_MS,
    fetchImpl: fakeFetch,
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.key.verified?.capabilities?.billingApi, true);
  assert.equal(billingCalls, 1);

  const live = await handleCostTelemetry(makeReq('?days=14&provider=volcengine', 'owner', env), {
    store, env, nowMs: NOW_MS, fetchImpl: fakeFetch,
  });
  assert.equal(live.status, 200);
  assert.equal(live.jsonBody.provider, 'volcengine');
  assert.equal(live.jsonBody.timezone, 'UTC+8');
  assert.equal(live.jsonBody.currency, 'CNY');
  assert.equal(live.jsonBody.amountBasis, 'discount');
  assert.equal(live.jsonBody.sourceApi, 'ListBillDetail');
  assert.equal(live.jsonBody.authMode, 'vault');
  assert.equal(live.jsonBody.daily.length, 14);
  assert.equal(live.jsonBody.daily[13].date, '2026-12-23');
  assert.equal(live.jsonBody.daily[13].partial, true);
  assert.equal(live.jsonBody.totals.totalCost, 21.7);
  assert.equal(live.jsonBody.topServices[0].service, '豆包语音');
  assert.equal(live.jsonBody.topServices[0].cost, 15.7);
  assert.equal(billingCalls, 2);

  // Fallback to ListCostAnalysisOpenApi when ListBillDetail returns empty
  billDetailEmpty = true;
  const fallback = await loadVolcengineCostTelemetry({
    store, env, days: 30, nowMs: NOW_MS, fetchImpl: fakeFetch,
  });
  assert.equal(fallback.sourceApi, 'ListCostAnalysisOpenApi');
  assert.equal(fallback.totals.totalCost, 21.7);
  billDetailEmpty = false;

  const callsBeforeCache = billingCalls;
  const cached = await loadVolcengineCostTelemetry({
    store, env, days: 14, nowMs: NOW_MS + 10_000, fetchImpl: fakeFetch,
  });
  assert.equal(cached.cached, true);
  assert.equal(billingCalls, callsBeforeCache);

  failBilling = true;
  const stale = await loadVolcengineCostTelemetry({
    store, env, days: 14, forceRefresh: true, nowMs: NOW_MS + 120_000, fetchImpl: fakeFetch,
  });
  assert.equal(stale.stale, true);
  assert.equal(stale.refreshError, 'RATE_LIMITED');
  assert.equal(stale.totals.totalCost, 21.7);
});
