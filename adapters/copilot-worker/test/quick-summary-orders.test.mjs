import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOrdinaryDirectChatTools } from '../../shared/bridge/chief-handoff.mjs';
import { buildGlobalConnectorTools } from '../../shared/bridge/device-tools.mjs';

test('shared direct, voice and Chief tools forward only validated filters and the runtime turn in one GET', async () => {
  const context = { sessionId: 's1', turnId: 't1', executionMode: 'readonly',
    member: { memberId: 'm1', role: 'owner', quickSummaryEnabled: true } };
  const denied = { sectionStatus: 'forbidden', code: 'VOICEPRINT_REQUIRED' };
  const calls = [];
  const bridge = {
    activeTurns: new Map([['t1', context]]),
    async _hubApiRequest(...args) {
      calls.push(args);
      return { ok: true, data: { ok: true, sections: { work_orders_prs: denied } } };
    },
  };
  for (const tools of [buildOrdinaryDirectChatTools(bridge, context),
    buildOrdinaryDirectChatTools(bridge, { ...context, isVoiceTurn: true }), buildGlobalConnectorTools(bridge, context)]) {
    const [tool] = tools.filter(t => t.name === 'get_quick_summary');
    const filters = { workOrderStatus: 'blocked', workOrderId: 'wo.1', query: 'task & #42', limit: 20,
      repo: 'fixture/visible', prNumber: 42, prState: 'all', includeDetails: true };
    const properties = tool.parameters.properties;
    assert.ok(Object.keys(filters).every(k => Object.hasOwn(properties, k)));
    assert.equal(properties.sourceTurnId, undefined);
    const result = await tool.execute({ sections: ['work_orders_prs'], ...filters, sessionId: 'other', sourceTurnId: 'fake' });
    assert.deepEqual(result.sections.work_orders_prs, denied);
    const [method, path, body] = calls.at(-1);
    assert.equal(method, 'GET');
    assert.equal(body, null);
    const url = new URL(path, 'https://hub.invalid');
    assert.equal(url.pathname, '/api/readonly/quick-summary');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      ...filters, sections: 'work_orders_prs', limit: '20', prNumber: '42', includeDetails: '1',
      sessionId: 's1', sourceTurnId: 't1',
    });
  }
  assert.equal(calls.length, 3);
});
