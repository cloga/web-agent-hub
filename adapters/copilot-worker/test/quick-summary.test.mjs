import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOrdinaryDirectChatTools } from '../../shared/bridge/chief-handoff.mjs';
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

test('one tool avoids the gateway heavy-tools branch at the 45s deadline', async () => {
  const { waitForVoiceTurnReply } = await import('../../stackchan-gateway/src/streamingTurnWait.mjs');
  async function replay(names) {
    const { reply } = await waitForVoiceTurnReply({
      voiceBgHandoffMs: 45000, agentDispatchAt: Date.now() - 45001, speaker: { notifyTool() {} },
      hubClient: {
        async subscribeTurnDeltas(_, __, { onTool }) {
          names.forEach((name, i) => onTool({ name, phase: 'finish', totalCount: i + 1, activeCount: 0 }));
        },
        async waitForTurnReply() { return { status: 'completed' }; },
      },
    });
    return reply.status;
  }
  assert.equal(await replay(['list_devices', 'device_get_diagnostics', 'get_host_telemetry']), 'background_handoff');
  assert.equal(await replay(['get_quick_summary']), 'completed');
});
