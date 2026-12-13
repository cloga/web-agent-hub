const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildCollabRunSummary, normalizeSuperMasterAskResult, sanitizeAskTelemetry } = require('../src/lib/superMaster');

const target = { hostId: 'host', displayName: 'Agent' };
const payload = { permissionDenials: 4, deniedTools: ['search?query=private', '/private/file'], prompt: 'private' };

test('untrusted telemetry admits only bounded fields and identifiers', () => {
  for (const raw of [null, [], new Date(), Object.create({ permissionDenials: 4 })]) {
    assert.equal(sanitizeAskTelemetry(raw), null);
  }
  const knownTools = ['search', 'grep', 'glob', 'view', 'read', 'edit', 'edit_file', 'bash', 'shell'];
  const tools = ['search?query=private', 'search#dup', 'a'.repeat(65), '/private/file',
    'private_workspace_report', 'glpat-fixture', 'xoxb-fixture', ...knownTools.slice(1)];
  assert.deepEqual(sanitizeAskTelemetry({
    ...payload, deniedTools: tools, deniedKinds: ['hook#fragment', 'p'.repeat(33), 'unknown_custom_kind'], toolCalls: 100001,
    toolSuccesses: '10', toolFailures: -1, preToolUseDenials: 2.9, durationMs: 86400001,
  }), {
    durationMs: 86400000, toolCalls: 100000, toolSuccesses: 0, toolFailures: 0,
    permissionDenials: 4, preToolUseDenials: 2,
    deniedTools: knownTools.slice(0, 8), deniedKinds: ['hook'],
  });
});

test('normalization upgrades misleading success and keeps telemetry in both card projections', () => {
  for (const [toolSuccesses, status] of [[0, 'permission_blocked'], [1, 'degraded']]) {
    const telemetry = { ...payload, toolSuccesses };
    const receipt = normalizeSuperMasterAskResult({ status: 'ok', answer: 'answer', telemetry }, target);
    assert.equal(receipt.status, status);
    assert.equal(receipt.answer, 'answer');
    assert.match(receipt.error, /权限/);
    assert.deepEqual(receipt.telemetry, sanitizeAskTelemetry(telemetry));
    const summary = buildCollabRunSummary({ results: [{ ...receipt, telemetry }] });
    assert.equal(summary.okCount, 0);
    assert.equal(summary.unavailableCount, 1);
    assert.equal(summary.results[0].answer, 'answer');
    for (const rows of [summary.results, summary.unavailableSources]) {
      assert.equal(rows[0].status, status);
      assert.deepEqual(rows[0].telemetry, receipt.telemetry);
    }
    assert.equal(normalizeSuperMasterAskResult({ status, telemetry }, target).status, status);
  }
  assert.equal(normalizeSuperMasterAskResult({ status: 'ok', answer: 'answer' }, target).status, 'ok');
  assert.equal(normalizeSuperMasterAskResult({ status: 'timeout', telemetry: payload }, target).status, 'timeout');
});
