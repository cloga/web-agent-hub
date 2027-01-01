import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGlobalConnectorTools } from '../../shared/bridge/device-tools.mjs';
import { isPermissionAllowedUnderLocalEditPolicy } from '../../shared/policy.mjs';
import { createCopilotRunner } from '../src/runner.mjs';

const name = 'cloud_cost_get';
const day = { date: '2026-12-31', cost: 1, partial: false };
const extra = { privateField: 'omit-me' };
const report = {
  ok: true, provider: 'azure', configured: true, days: 14, currency: 'USD',
  generatedAt: '2027-01-01T00:00:00.000Z', cached: true, stale: true, refreshError: 'RATE_LIMITED',
  scopeLabel: 'omit-me', ...extra,
  totals: {
    totalCost: 1, dailyAverage: 1, todayCost: 0, latestCompleteDay: { ...day, ...extra },
    projectedMonthlyCost: 30, peakDay: { ...day, ...extra }, dailyBudget: null, ...extra,
  },
  health: { status: 'normal', reason: 'within_baseline', baselineDailyCost: 1, ratioToBaseline: 1, ...extra },
  topServices: Array.from({ length: 6 }, (_, i) => ({ service: `svc-${i}`, cost: 1, share: 1 / 6, ...extra })),
  daily: Array.from({ length: 15 }, (_, i) => ({ ...day, date: `2026-12-${17 + i}`, ...extra })),
};

function fixture(response) {
  const calls = [];
  const progress = [];
  const bridge = { async _hubApiRequest(...args) { calls.push(args); return response; } };
  const tool = buildGlobalConnectorTools(bridge, { sessionId: 's_owner', onTool: (text) => progress.push(text) })
    .find((item) => item.name === name);
  assert.ok(tool);
  return { calls, progress, tool };
}

test('shared cost tool binds the session, projects nested fields and keeps independent provider states', async () => {
  const { calls, progress, tool } = fixture({ ok: true, data: {
    ok: true, provider: 'all', days: 14, providers: {
      azure: report, volcengine: { ok: true, configured: false, days: 14, vaultKeyId: 'volcengine_billing',
        setupGuide: { requiredEnvVars: ['VOLCENGINE_COST_ACCESS_KEY_ID', 'omit-me'], ...extra } },
    },
  } });
  const result = await tool.execute();
  assert.deepEqual(calls, [['GET', '/api/cost-telemetry?sessionId=s_owner&provider=all&days=14', null, { timeoutMs: 15_000 }]]);
  assert.equal(progress.length, 1);
  assert.equal(result.ok, true);
  const { azure, volcengine } = result.providers;
  assert.equal(azure.ok, true);
  assert.equal(azure.configured, true);
  assert.equal(azure.currency, 'USD');
  assert.equal(azure.days, 14);
  assert.equal(azure.totals.dailyBudget, null);
  assert.deepEqual(azure.totals.peakDay, day);
  assert.deepEqual(azure.totals.latestCompleteDay, day);
  assert.equal(azure.totals.todayCost, 0);
  assert.equal(azure.topServices.length, 5);
  assert.equal(azure.topServices[0].service, 'svc-0');
  assert.equal(azure.daily.length, 14);
  assert.deepEqual(azure.daily.at(-1), day);
  assert.equal(azure.health.reason, 'within_baseline');
  assert.equal(azure.generatedAt, report.generatedAt);
  assert.equal(azure.cached, true);
  assert.equal(azure.stale, true);
  assert.equal(azure.refreshError, 'RATE_LIMITED');
  assert.equal(azure.cooldownActive, false);
  assert.equal(volcengine.configured, false);
  assert.equal(volcengine.code, 'NOT_CONFIGURED');
  assert.equal(volcengine.vaultKeyId, 'volcengine_billing');
  assert.ok(volcengine.requiredEnvVars.includes('VOLCENGINE_COST_ACCESS_KEY_ID'));
  assert.doesNotMatch(JSON.stringify(result), /omit-me|privateField|scopeLabel/);
});

test('cost tool normalizes canonical string days to the same query and result as integers', async () => {
  for (const days of [14, 30]) {
    for (const input of [days, String(days)]) {
      const { tool, calls } = fixture({ ok: true, data: { ...report, days } });
      const result = await tool.execute({ provider: 'azure', days: input });
      assert.equal(result.ok, true, `days: ${JSON.stringify(input)}`);
      assert.equal(result.days, days);
      assert.deepEqual(calls, [['GET', `/api/cost-telemetry?sessionId=s_owner&provider=azure&days=${days}`, null, { timeoutMs: 15_000 }]]);
    }
  }
});

test('cost tool keeps the integer schema and rejects non-canonical days, extra keys and session overrides', async () => {
  const { tool, calls } = fixture();
  assert.equal(tool.parameters.additionalProperties, false);
  const { provider, days, refresh } = tool.parameters.properties;
  assert.deepEqual(provider.enum, ['all', 'azure', 'volcengine']);
  assert.deepEqual(days, { type: 'integer', enum: [14, 30], default: 14 });
  assert.deepEqual([provider.default, refresh.default], ['all', false]);
  const invalidDays = ['7', '014', ' 14', '14.0', '', 7, 14.5, true, null];
  for (const args of [null, [], 'azure', { provider: 'other' }, { refresh: 1 }, { unexpected: true }, { sessionId: 'other' },
    ...invalidDays.map((value) => ({ days: value }))]) {
    assert.equal((await tool.execute(args)).code, 'INVALID_COST_PARAMS', JSON.stringify(args));
  }
  assert.equal(calls.length, 0);
});

test('cost errors are actionable without echoing transport or provider messages', async () => {
  for (const code of ['FORBIDDEN', 'RATE_LIMITED', 'AUTH_ERROR', 'COST_TELEMETRY_UNAVAILABLE']) {
    const failure = { ok: false, error: 'omit-me', code };
    const single = await fixture({ ok: false, data: failure }).tool.execute({ provider: 'azure' });
    const all = await fixture({ ok: true, data: { ok: true, provider: 'all', days: 14, providers: {
      azure: failure, volcengine: { ...report, provider: 'volcengine', currency: 'CNY' },
    } } }).tool.execute();
    for (const error of [single, all.providers.azure]) {
      assert.equal(error.ok, false);
      assert.equal(error.code, code);
      assert.ok(error.hint);
      assert.doesNotMatch(JSON.stringify(error), /omit-me/);
    }
    assert.equal(all.providers.volcengine.currency, 'CNY');
  }
  for (const response of [{ ok: false, code: 'omit-me' }, { ok: true, data: { ok: true } }]) {
    const result = await fixture(response).tool.execute({ provider: 'azure' });
    assert.equal(result.code, 'COST_TELEMETRY_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(result), /omit-me/);
  }
});

test('Copilot readonly SDK registers a session-bound cost handler, not an external MCP tool', async (t) => {
  const { tool, calls } = fixture({ ok: true, data: { ...report, days: 30, cooldownActive: true, stale: false } });
  for (const policy of ['readonly', 'orchestrate_only']) {
    const request = { kind: 'custom-tool', toolName: name, registeredHubTool: true };
    assert.equal(isPermissionAllowedUnderLocalEditPolicy(request, policy), true);
    assert.equal(isPermissionAllowedUnderLocalEditPolicy({ ...request, serverName: 'external' }, policy), false);
  }
  let result;
  class Client {
    async start() {}
    async stop() {}
    async createSession(options) {
      let emit;
      return {
        sessionId: 'sdk',
        on(fn) { emit = fn; return () => {}; },
        async disconnect() {},
        async sendAndWait() {
          const spec = options.tools.find((item) => item.name === name);
          assert.notEqual(options.hooks.onPreToolUse({ toolName: name })?.permissionDecision, 'deny');
          result = JSON.parse(await spec.handler({ provider: 'azure', days: 30, refresh: true }));
          emit({ type: 'assistant.message', data: { content: 'done' } });
          emit({ type: 'session.idle', data: {} });
        },
      };
    }
  }
  const runner = createCopilotRunner({
    engine: 'sdk', copilotBin: 'copilot', sessionMapPath: '', sdkLoader: async () => ({ CopilotClient: Client }),
  });
  t.after(() => runner.stop());
  await runner.runTurn({
    sessionId: 's_owner', prompt: 'Billing', executionMode: 'readonly', hubTools: [tool],
    member: { memberId: 'owner', role: 'owner' }, signal: new AbortController().signal, onDelta() {},
  });
  assert.equal(result.totals.totalCost, 1);
  assert.equal(result.cooldownActive, true);
  assert.equal(result.days, 30);
  assert.equal(calls[0][1], '/api/cost-telemetry?sessionId=s_owner&provider=azure&days=30&refresh=1');
});
