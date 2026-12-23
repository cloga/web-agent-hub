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
});
