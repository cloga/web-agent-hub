import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

test('ask_agents tool schema exposes projectRepo/workspaceId and forwards them in askAgents', async () => {
  const requests = [];
  const bridge = Object.assign(Object.create(WebAgentHubBridge.prototype), {
    hostId: 'sm-host',
    _hubApiRequest: async (method, url, body) => {
      requests.push({ method, url, body });
      return { ok: true, httpStatus: 200, data: { ok: true, pending: false, runId: 'r1', run: { runId: 'r1', status: 'completed', results: [] } } };
    },
  });

  const specs = bridge.buildSuperMasterToolSpecs({ sessionId: 'sm-1', sourceMessageId: 'msg-1' });
  const askSpec = specs.find((s) => s.name === 'ask_agents');
  assert.ok(askSpec);
  assert.ok(askSpec.parameters.properties.projectRepo);
  assert.ok(askSpec.parameters.properties.workspaceId);
  assert.match(askSpec.parameters.properties.requiredMcp.description, /github-mcp-server/);

  await askSpec.execute({
    targets: ['node-a'],
    question: 'Check latest PR',
    requiredMcp: 'github-mcp-server',
    projectRepo: 'private-org/secret-app',
    workspaceId: 'ws-secret',
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.projectRepo, 'private-org/secret-app');
  assert.equal(requests[0].body.workspaceId, 'ws-secret');
  assert.equal(requests[0].body.requiredMcp, 'github-mcp-server');

  // Omitting projectRepo/workspaceId preserves legacy body shape
  await askSpec.execute({ targets: ['node-a'], question: 'Ping' });
  assert.equal(Object.hasOwn(requests[1].body, 'projectRepo'), false);
  assert.equal(Object.hasOwn(requests[1].body, 'workspaceId'), false);
});

test('commitment tools bind trusted turn context and do not fabricate a receipt on failure', async () => {
  const calls = [];
  const bridge = Object.assign(Object.create(WebAgentHubBridge.prototype), {
    _hubApiRequest: async (...args) => {
      calls.push(args);
      return args[0] === 'POST'
        ? { ok: false, code: 'COMMITMENTS_UNAVAILABLE', error: 'Write failed' }
        : { ok: true, data: { items: [], next: '' } };
    },
  });
  const context = { sessionId: 'session-b', sourceMessageId: 'message-b' };
  const tools = bridge.buildSuperMasterToolSpecs(context);
  const propose = tools.find(({ name }) => name === 'propose_commitment');
  const result = await propose.execute({ superMasterSessionId: 'other', sourceMessageId: 'other', itemKey: 'first' });
  assert.deepEqual(result, { ok: false, code: 'COMMITMENTS_UNAVAILABLE', error: 'Write failed' });
  assert.equal(calls[0][2].superMasterSessionId, 'session-b');
  assert.equal(calls[0][2].sourceMessageId, 'message-b');
  await tools.find(({ name }) => name === 'list_commitments').execute();
  assert.match(calls[1][1], /superMasterSessionId=session-b&sourceMessageId=message-b/);
  for (const options of [{ ...context, commitments: false }, { sessionId: 'session-b' }]) {
    assert.ok(bridge.buildSuperMasterToolSpecs(options).every(({ name }) => !name.includes('commitment')));
  }
});

test('_handleSuperMasterAsk resolves registered workspace, forwards workspaceId to _githubContextForTurn, and fails closed on invalid paths or ACL', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ask-ws-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ownerDefaultDir = path.join(root, 'workspaces', 'owner');
  const repoDir = path.join(root, 'repos', 'private-org', 'secret-app');
  const unauthDir = path.join(root, 'repos', 'other-org', 'unlisted');
  const sensitiveDir = path.join(root, 'home', '.ssh');
  fs.mkdirSync(ownerDefaultDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(unauthDir, { recursive: true });
  fs.mkdirSync(sensitiveDir, { recursive: true });

  const ghCalls = [];
  const runCalls = [];
  const replies = [];
  const bridge = Object.assign(Object.create(WebAgentHubBridge.prototype), {
    hostId: 'node-a',
    displayName: 'Node A',
    workspacesBaseRoot: path.join(root, 'workspaces'),
    workspacesMap: {},
    logger: { warn() {} },
    getWorkspaceTree: async () => [
      {
        workspaceId: 'ws-secret',
        title: 'secret-app',
        path: repoDir,
        git: { repo: 'private-org/secret-app' },
      },
    ],
    _githubContextForTurn: async (payload, workspaceDir, sessionOrWorkspaceId, turnId) => {
      ghCalls.push({ payload, workspaceDir, sessionOrWorkspaceId, turnId });
      return { profileId: 'private-org', configDir: path.join(root, 'gh-private') };
    },
    _hubApiRequest: async (_method, _url, body) => {
      replies.push(body);
      return { ok: true, httpStatus: 200, data: { ok: true } };
    },
    runner: {
      runTurn: async (opts) => {
        runCalls.push(opts);
        return { text: 'readonly answer' };
      },
    },
  });

  // 1. Valid match by projectRepo + workspaceId
  await bridge._handleSuperMasterAsk({
    payload: {
      runId: 'run-ok',
      question: 'Inspect config',
      projectRepo: 'private-org/secret-app',
      workspaceId: 'ws-secret',
      workspacePath: repoDir,
      requiredMcp: 'github-mcp-server',
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      timeoutMs: 10000,
    },
  });
  assert.equal(runCalls.length, 1);
  assert.equal(fs.realpathSync(runCalls[0].workspaceDir), fs.realpathSync(repoDir));
  assert.equal(runCalls[0].githubConfigDir, path.join(root, 'gh-private'));
  assert.equal(ghCalls.length, 1);
  assert.equal(ghCalls[0].sessionOrWorkspaceId, 'ws-secret');
  assert.equal(replies.at(-1).status, 'ok');

  // 2. Unmatched workspaceId fails closed with status: 'failed' (no fallback to owner workspace)
  await bridge._handleSuperMasterAsk({
    payload: {
      runId: 'run-missing-ws',
      question: 'Inspect missing',
      workspaceId: 'ws-nonexistent',
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      timeoutMs: 10000,
    },
  });
  assert.equal(runCalls.length, 1);
  assert.equal(replies.at(-1).status, 'failed');
  assert.match(replies.at(-1).error, /已拦截静默回退/);

  // 3. Sensitive directory (.ssh) fails closed even for owner
  await bridge._handleSuperMasterAsk({
    payload: {
      runId: 'run-sensitive',
      question: 'Inspect ssh',
      workspacePath: sensitiveDir,
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      timeoutMs: 10000,
    },
  });
  assert.equal(runCalls.length, 1);
  assert.equal(replies.at(-1).status, 'failed');
  assert.match(replies.at(-1).error, /安全策略拦截/);

  // 4. Non-owner accessing unlisted workspacePath fails closed
  await bridge._handleSuperMasterAsk({
    payload: {
      runId: 'run-acl',
      question: 'Inspect unlisted',
      workspacePath: unauthDir,
      member: { memberId: 'kid', role: 'family', workspaceKey: 'kid' },
      timeoutMs: 10000,
    },
  });
  assert.equal(runCalls.length, 1);
  assert.equal(replies.at(-1).status, 'failed');
  assert.match(replies.at(-1).error, /非管理员仅可使用已授权的工作区目录/);

  // 5. Mismatched workspacePath for registered workspaceId fails closed
  await bridge._handleSuperMasterAsk({
    payload: {
      runId: 'run-mismatch-path',
      question: 'Inspect spoofed path',
      workspaceId: 'ws-secret',
      workspacePath: unauthDir,
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      timeoutMs: 10000,
    },
  });
  assert.equal(runCalls.length, 1);
  assert.equal(replies.at(-1).status, 'failed');
  assert.match(replies.at(-1).error, /不一致/);
});
