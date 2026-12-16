import assert from 'node:assert/strict';
import test from 'node:test';
import { createCordisRunner } from '../src/runtime.mjs';
import { createPrReadyTool } from '../../shared/premerge.mjs';

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function createLlmBoundary() {
  const adapter = {};
  const llm = {
    forAdapter(request, target) {
      assert.equal(this, llm);
      assert.equal(target, adapter);
      return Object.freeze({ ...request, projected: true });
    },
    send(request) {
      return this.forAdapter(request.toolHistory ? {
        ...request,
        tools: [...request.tools, ...request.toolHistory.additions],
      } : request, adapter);
    },
  };
  const ctx = { get: (name) => name === 'llm' ? llm : undefined, on: () => () => {} };
  return { ctx, llm };
}

test('DSH sanitizes Copilot tool schemas after projection without changing original declarations', async (t) => {
  const { ctx, llm } = createLlmBoundary();
  const runner = createCordisRunner(ctx);
  t.after(() => runner.dispose());
  const cleanArray = { type: 'array', minItems: 1, items: { type: 'string', enum: ['a', 'b'] } };
  const rawArray = {
    ...cleanArray, uniqueItems: true, contains: { const: 'a' }, minContains: 1, unevaluatedItems: false,
  };
  const object = (child) => ({
    type: 'object',
    required: ['uniqueItems', 'payload'],
    additionalProperties: false,
    properties: {
      uniqueItems: { type: 'boolean' },
      payload: {
        anyOf: [
          { type: 'array', items: { oneOf: [child, { type: 'null' }] } },
          { allOf: [{ $ref: '#/$defs/entries' }, child] },
        ],
      },
    },
    $defs: { entries: child },
    default: { uniqueItems: true, payload: ['a'] },
  });
  const mcp = {
    name: 'mcp__test__search', description: 'Search', deferLoading: true,
    parameters: { ...object(rawArray), propertyNames: { minLength: 1 }, unevaluatedProperties: false },
  };
  const unchanged = { name: 'read', description: 'Read', parameters: { type: 'object', additionalProperties: false } };
  const request = freeze({ provider: 'github-copilot', tools: [mcp, unchanged], messages: [] });
  const original = JSON.stringify(request);
  const outbound = llm.send(request);
  assert.equal(outbound.projected, true);
  assert.deepEqual(outbound.tools[0], { ...mcp, parameters: object(cleanArray) });
  assert.equal(outbound.tools[1], unchanged);
  assert.equal(JSON.stringify(request), original);
  assert.equal(llm.send({ ...request, provider: 'deepseek' }).tools, request.tools);
});

test('DSH keeps sanitation installed during runtime overlap and restores the boundary after both stop', async () => {
  const { ctx, llm } = createLlmBoundary();
  const original = llm.forAdapter;
  const old = createCordisRunner(ctx);
  const next = createCordisRunner(ctx);
  const request = freeze({
    provider: 'github-copilot',
    tools: [],
    toolHistory: {
      additions: [{ name: 'historical', parameters: { type: 'object', properties: { entries: { uniqueItems: true } } } }],
    },
  });
  try {
    await old.dispose();
    assert.deepEqual(llm.send(request).tools[0].parameters.properties.entries, {});
  } finally {
    await next.dispose();
  }
  assert.equal(llm.forAdapter, original);
  assert.equal(llm.send(request).tools[0], request.toolHistory.additions[0]);
});

test('submit_pr_ready keeps its required fields and rejects duplicate check names at execution', () => {
  const tool = createPrReadyTool({ repo: 'cloga/web-agent-hub', workOrderId: 'wo', roomId: 'r', sessionId: 's', turnId: 't' });
  assert.deepEqual(tool.parameters.required, ['prNumber', 'headSha', 'riskTier', 'passedChecks']);
  assert.deepEqual(tool.parameters.properties.riskTier.enum, ['L1', 'L2', 'L3']);
  assert.equal(Object.hasOwn(tool.parameters.properties.passedChecks, 'uniqueItems'), false);
  const candidate = { prNumber: 1, headSha: 'a'.repeat(40), riskTier: 'L2' };
  assert.equal(tool.execute({ ...candidate, passedChecks: ['CI', ' ci '] }).code, 'INVALID_PR_READY');
  assert.equal(tool.execute({ ...candidate, passedChecks: ['CI'] }).ok, true);
});

test('submit_pr_ready requires and preserves a reason for an explicit approval claim', () => {
  const tool = createPrReadyTool({ repo: 'cloga/web-agent-hub', workOrderId: 'wo', roomId: 'r', sessionId: 's', turnId: 't' });
  const candidate = { prNumber: 1, headSha: 'a'.repeat(40), riskTier: 'L2', passedChecks: ['CI'], requiresHumanApproval: true };
  assert.equal(tool.execute(candidate).code, 'INVALID_PR_READY');
  assert.equal(tool.execute({ ...candidate, approvalReason: ' \t ' }).code, 'INVALID_PR_READY');
  const approvalReason = `${'🚦'.repeat(487)} Complete 2FA`;
  assert.equal(tool.execute({ ...candidate, approvalReason: `${approvalReason}!` }).code, 'INVALID_PR_READY');
  assert.equal(tool.execute({ ...candidate, approvalReason }).ok, true);
  assert.equal(tool.finish().approvalReason, approvalReason);
});
