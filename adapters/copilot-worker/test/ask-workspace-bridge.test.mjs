import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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

  await t.test('multi-repository scoped ask isolates sessions and suppresses partial answers after revocation', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-scoped-ask-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const workspaceTree = Array.from({ length: 8 }, (_unused, i) => `repo-${i}-${'x'.repeat(96)}`).map((name) => {
      const workspace = path.join(root, name);
      fs.mkdirSync(workspace);
      fs.writeFileSync(path.join(workspace, 'data.txt'), name);
      return { workspaceId: name, path: workspace };
    });
    const calls = [];
    const replies = [];
    let allowedRequests = 8;
    const bridge = Object.assign(Object.create(WebAgentHubBridge.prototype), {
      getWorkspaceTree: async () => workspaceTree,
      githubPromptOptions: { env: {} },
      logger: { warn() {} },
      _hubApiRequest: async (method, _url, body) => {
        if (method === 'GET') return { ok: allowedRequests-- > 0, data: { ok: true } };
        replies.push(body);
        return { ok: true };
      },
      runner: {
        supportsAskReadScope: true,
        runTurn: async (ctx) => {
          calls.push(ctx);
          assert.equal(ctx.disableMcp, true);
          assert.equal(ctx.autoApprove, false);
          const evidence = await ctx.askReadTools.find(({ name }) => name === 'ask_read_file').execute({ path: 'data.txt' });
          assert.equal(evidence.text, ctx.prompt);
          return { text: `${evidence.text}: ${'x'.repeat(300)}` };
        },
      },
    });
    const payload = {
      runId: 'scoped-run', deadlineAt: new Date(Date.now() + 20000).toISOString(),
      allowWrite: false, member: { memberId: 'owner', role: 'owner' },
      workspaceScopes: workspaceTree.map(({ workspaceId, path: workspace }) => {
        const catalogId = workspaceId.slice(0, 80);
        return {
          workspaceId: catalogId, paths: ['data.txt'], prompt: workspaceId,
          fingerprint: crypto.createHash('sha256').update(JSON.stringify([catalogId, workspace, ''])).digest('hex'),
        };
      }),
    };
    await bridge._handleSuperMasterAsk({ payload });
    assert.equal(replies.at(-1).status, 'ok');
    assert.equal(new Set(calls.map(({ sessionId }) => sessionId)).size, 8);
    assert.deepEqual(calls.map(({ workspaceDir }) => workspaceDir), workspaceTree.map((ws) => ws.path));
    assert.ok(replies.at(-1).answer.length <= 1200);
    assert.deepEqual(replies.at(-1).answer.split('\n\n').map((line) => line.split(':')[0]), workspaceTree.map((ws) => ws.workspaceId.slice(0, 80)));
    allowedRequests = 1;
    await bridge._handleSuperMasterAsk({ payload });
    assert.equal(calls.length, 9);
    assert.equal(replies.at(-1).status, 'failed');
    assert.equal(replies.at(-1).answer, '');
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
