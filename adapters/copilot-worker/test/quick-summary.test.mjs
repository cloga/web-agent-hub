import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOrdinaryDirectChatTools } from '../../shared/bridge/chief-handoff.mjs';
import { buildDeviceDiagnosticsTool } from '../../shared/bridge/device-diagnostics.mjs';
import { buildScreenPushTools } from '../../shared/bridge/device-screen-push.mjs';
import { buildGlobalConnectorTools } from '../../shared/bridge/device-tools.mjs';
import { READONLY_CHIEF_TOOLS, isToolAllowedUnderLocalEditPolicy } from '../../shared/policy.mjs';

test('voice, direct and Chief use one fixed GET bound to the trusted session', async () => {
  const calls = [];
  const member = { memberId: 'm1', role: 'owner', quickSummaryEnabled: true };
  const context = { member, sessionId: 's1', turnId: 't1', executionMode: 'readonly' };
  const bridge = {
    activeTurns: new Map([['t1', context]]),
    async _hubApiRequest(...args) {
      calls.push(args);
      return { ok: true, data: { ok: true, sections: {} } };
    },
  };
  const name = 'get_quick_summary';
  for (const tools of [buildOrdinaryDirectChatTools(bridge, context),
    buildOrdinaryDirectChatTools(bridge, { ...context, isVoiceTurn: true }),
    buildGlobalConnectorTools(bridge, context)]) {
    const matches = tools.filter(t => t.name === name);
    assert.equal(matches.length, 1);
    const result = await matches[0].execute({ sessionId: 'untrusted', sections: ['voice_e2e', 'session_stats'] });
    assert.equal(result.ok, true);
    const [method, path] = calls.at(-1);
    assert.equal(method, 'GET');
    assert.equal(path, '/api/readonly/quick-summary?sessionId=s1&sections=voice_e2e%2Csession_stats');
  }
  assert.equal(calls.length, 3);
  assert.equal(READONLY_CHIEF_TOOLS.has(name), true);
  for (const policy of ['readonly', 'orchestrate_only']) {
    assert.equal(isToolAllowedUnderLocalEditPolicy(name, policy), true);
    assert.equal(isToolAllowedUnderLocalEditPolicy(name, policy, { kind: 'custom-tool' }), true);
    assert.equal(isToolAllowedUnderLocalEditPolicy(name, policy, { serverName: 'external' }), false);
  }
});

test('device_get_diagnostics and screen_push descriptions guard against voice query and failure loops', () => {
  const diagTool = buildDeviceDiagnosticsTool({
    bridge: {}, sessionId: 's1', signal: undefined, lookup: undefined, notify() {},
    dispatchDeviceCommand() {}, waitForDeviceCommandResult() {},
  });
  assert.equal(
    diagTool.description,
    'Fetch live uncached device gateway diagnostics only when get_quick_summary is insufficient. Pass explicit sections (avoid omitting on voice turns) and do not repeat back-to-back calls.',
  );

  const [screenPushTool] = buildScreenPushTools({}, {
    sessionId: 's1', turnId: 't1', member: { memberId: 'm1', role: 'owner', screenPushEnabled: true }, dispatch() {},
  });
  assert.match(screenPushTool.description, /失败时直接如实回报返回错误/);
  assert.match(screenPushTool.description, /不要串联 device_get_diagnostics 或 grep\/read/);
});
