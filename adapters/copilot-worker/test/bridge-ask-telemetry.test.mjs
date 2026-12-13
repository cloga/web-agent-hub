import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

const telemetry = {
  durationMs: 90000000, toolCalls: 200000, toolFailures: -1,
  permissionDenials: 4, preToolUseDenials: 2.8,
  deniedTools: ['search?arg=private', 'search#fragment', '/private/tool', 'private_workspace_report', 'xoxb-fixture', {}],
  deniedKinds: ['hook', 'private_kind'], prompt: 'private prompt', toolArgs: { path: '/private/data' },
};

function setup(t, runTurn, adapterType = 'copilot-cli') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-bridge-telemetry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const replies = [];
  const events = [];
  const warnings = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://example.test', hostId: 'host', hostToken: 'test',
    runner: { runTurn }, adapterType, workspacesBaseRoot: dir,
    logger: { warn: (...args) => warnings.push(args) },
  });
  bridge._githubContextForTurn = async () => null;
  bridge._hubApiRequest = async (_method, _url, body) => replies.push(body);
  bridge._persistMessageWithRetry = async () => {};
  bridge.publishToSession = (_sessionId, type, _turnId, body) => events.push({ type, body });
  return { bridge, dir, replies, events, warnings };
}

for (const [toolSuccesses, status] of [[0, 'permission_blocked'], [1, 'degraded']]) {
  test(`ask reports ${status} with the answer and only bounded telemetry`, async (t) => {
    const { bridge, replies } = setup(t, async () => ({ text: 'answer', telemetry: { ...telemetry, toolSuccesses } }));
    await bridge._handleSuperMasterAsk({ payload: { runId: 'run', prompt: 'answer' } });
    assert.equal(replies[0].status, status);
    assert.equal(replies[0].answer, 'answer');
    assert.match(replies[0].error, /权限/);
    assert.deepEqual(replies[0].telemetry, {
      durationMs: 86400000, toolCalls: 100000, toolSuccesses, toolFailures: 0,
      permissionDenials: 4, preToolUseDenials: 2, deniedTools: ['search'], deniedKinds: ['hook'],
    });
  });
}

test('ordinary completion warns before turn.done, and failed turns carry safe telemetry', async (t) => {
  const err = Object.assign(new Error('failure'), { telemetry });
  let fails = false;
  const { bridge, dir, replies, events, warnings } = setup(t, async () => {
    if (fails) throw err;
    return { text: 'answer', telemetry };
  });
  const run = (turnId) => bridge._runTurn({
    sessionId: 'session', turnId, payload: { prompt: 'answer', workspacePath: dir, member: { role: 'owner' } },
  });
  await run('success');
  const warning = events.findIndex(({ body }) => JSON.stringify(body).includes('本轮有 4 次工具调用被权限策略拦截'));
  const done = events.findIndex(({ type }) => type === 'turn.done');
  assert.ok(warning >= 0 && warning < done);
  assert.equal(events[done].body.telemetry.permissionDenials, 4);
  assert.doesNotMatch(JSON.stringify(warnings), /private/);
  assert.match(JSON.stringify(warnings), /权限/);
  fails = true;
  await run('failed');
  await bridge._handleSuperMasterAsk({ payload: { runId: 'run', prompt: 'answer' } });
  const failed = events.findIndex(({ type }) => type === 'turn.error');
  assert.ok(events.slice(done + 1, failed).some(({ body }) =>
    JSON.stringify(body).includes('本轮有 4 次工具调用被权限策略拦截')));
  assert.equal(warnings.filter((args) => JSON.stringify(args).includes('权限策略拦截')).length, 2);
  assert.deepEqual(events[failed].body.telemetry, events[done].body.telemetry);
  assert.deepEqual(replies[0].telemetry, events[done].body.telemetry);
  assert.equal(replies[0].status, 'error');
});

test('assistant persistence failure retains the runner permission warning and telemetry', async (t) => {
  const { bridge, dir, events, warnings } = setup(t, async () => ({ text: 'answer', telemetry }));
  const receipts = [];
  bridge._persistMessageWithRetry = async (_sessionId, message) => {
    if (message.role === 'assistant') throw new Error('assistant message write failed');
    receipts.push(message);
  };
  await bridge._runTurn({
    sessionId: 'session', turnId: 'persist-failure',
    payload: { prompt: 'answer', workspacePath: dir, member: { role: 'owner' }, reportFailureToHub: true },
  });
  const warning = events.findIndex(({ body }) => JSON.stringify(body).includes('本轮有 4 次工具调用被权限策略拦截'));
  const failed = events.findIndex(({ type }) => type === 'turn.error');
  assert.ok(warning >= 0 && warning < failed);
  assert.match(JSON.stringify(warnings), /权限策略拦截/);
  assert.equal(events.some(({ type }) => type === 'turn.done'), false);
  assert.match(events[failed].body.message, /^assistant message write failed\n本轮有 4 次工具调用被权限策略拦截/);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].error, events[failed].body.message);
  assert.deepEqual(events[failed].body.telemetry, {
    durationMs: 86400000, toolCalls: 100000, toolSuccesses: 0, toolFailures: 0,
    permissionDenials: 4, preToolUseDenials: 2, deniedTools: ['search'], deniedKinds: ['hook'],
  });
});

test('an adapter without telemetry keeps its normal reply', async (t) => {
  const { bridge, replies } = setup(t, async () => ({ text: 'answer' }), 'dsh');
  await bridge._handleSuperMasterAsk({ payload: { runId: 'run', prompt: 'answer' } });
  assert.equal(replies[0].status, 'ok');
  assert.equal(Object.hasOwn(replies[0], 'telemetry'), false);
});
