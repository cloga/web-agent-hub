import assert from 'node:assert/strict';
import test from 'node:test';
import { createHubToolRegistry } from '../src/hubToolRegistry.mjs';
import { buildDeviceSensoryTools } from '../../shared/bridge/device-tools.mjs';
import { formatHubToolError } from '../../shared/interactive-wrap.mjs';
import { isReadonlyDiagnosticTool, isRestrictedToolMode, isToolAllowedUnderLocalEditPolicy } from '../../shared/policy.mjs';

test('DSH readonly voice session receives a projected cost result and cannot run it in no_tools mode', async (t) => {
  const calls = [];
  const bridge = { async _hubApiRequest(method, path) {
    calls.push([method, path]);
    return { ok: true, data: {
      ok: true, provider: 'volcengine', days: 14, configured: true, currency: 'CNY',
      totals: { totalCost: 1 }, scopeLabel: 'omit-me', topServices: [], daily: [],
    } };
  } };
  const active = { executionMode: 'readonly', agent: {}, hubTools: buildDeviceSensoryTools(bridge, { sessionId: 'voice' }) };
  const registry = createHubToolRegistry({
    ctx: {}, activeByDshSession: new Map([['voice', active]]), isRestrictedToolMode, isReadonlyDiagnosticTool,
    isDshReadonlyTool: (name) => isToolAllowedUnderLocalEditPolicy(name, 'readonly'), formatHubToolError,
  });
  t.after(() => registry.disposeAll());
  let tool;
  registry.register({ register(spec) { if (spec.name === 'cloud_cost_get') tool = spec; return () => {}; } },
    'voice', active.hubTools, false);
  assert.ok(tool);
  const run = async () => JSON.parse(await tool.execute({ provider: 'volcengine' }, { agent: active.agent }));
  const result = await run();
  assert.equal(result.currency, 'CNY');
  assert.equal(result.totals.totalCost, 1);
  assert.equal(result.scopeLabel, undefined);
  active.executionMode = 'no_tools';
  assert.equal((await run()).code, 'READONLY_POLICY_DENIED');
  assert.deepEqual(calls, [['GET', '/api/cost-telemetry?sessionId=voice&provider=volcengine&days=14']]);
});
