import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

test('answer receipt telemetry separates the POST outcome from model execution on both adapters', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cases = [
    [200, { ok: true }, 'http_acknowledged'],
    [200, {}, 'confirmation_unknown'],
    [409, { code: 'ASK_TIMEOUT' }, 'deadline_rejected'],
    [409, { code: 'ASK_ATTEMPT_CONFLICT' }, 'conflict'],
    [409, null, 'confirmation_unknown'],
    [409, 'body_timeout', 'request_timeout'],
    [502, null, 'http_failure'],
    [0, null, 'confirmation_unknown'],
    [-1, null, 'request_timeout'],
  ];
  for (const adapterType of ['dsh', 'copilot-cli']) {
    for (const [status, data, expected] of cases) {
      const requests = [];
      const logs = [];
      let executions = 0;
      const bridge = Object.assign(Object.create(WebAgentHubBridge.prototype), {
        adapterType, hostId: 'source', hubUrl: 'https://example.test', httpTimeoutMs: 100,
        workspacesMap: {}, workspacesBaseRoot: os.tmpdir(),
        _seenBoundedAsks: new Map(),
        _authHeaders: () => ({}),
        _githubContextForTurn: async () => null,
        logger: { info: (...args) => logs.push(args), warn: (...args) => logs.push(args) },
        runner: { runTurn: async () => {
          executions++;
          const telemetry = { ttftMs: 15, durationMs: 20, deniedTools: ['private/tool'], customMs: 1 };
          if (status === 502) throw Object.assign(new Error('private runner error'), { telemetry });
          return { text: 'Synthetic private answer', telemetry };
        } },
        fetchImpl: async (_url, options) => {
          const body = JSON.parse(options.body);
          requests.push(body);
          if (body.kind === 'answer.receipt') return { ok: true, status: 200, json: async () => ({ ok: true }) };
          if (status === 0) throw new Error('private network error');
          if (status === -1) return new Promise((_, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
          });
          return { ok: status === 200, status, json: async () => {
            if (data === 'body_timeout') return new Promise((_, reject) => {
              options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
            });
            if (!data) throw new Error('private invalid response');
            return data;
          } };
        },
      });
      const env = { hostId: 'source', payload: {
        runId: 'synthetic', question: 'Status?', boundedAsk: true, answerReceiptTelemetry: true,
        deadlineAt: new Date(Date.now() + 60000).toISOString(),
      } };
      const pending = bridge._handleSuperMasterAsk(env);
      if (status === -1 || data === 'body_timeout') {
        await new Promise(setImmediate);
        t.mock.timers.tick(100);
      }
      await pending;
      await bridge._handleSuperMasterAsk(env);
      assert.equal(executions, 1);
      assert.equal(requests.length, 2);
      assert.equal(requests[0].status, status === 502 ? 'error' : 'ok');
      assert.equal(requests[0].telemetry, undefined);
      const [, { kind, observation }] = requests;
      assert.equal(kind, 'answer.receipt');
      assert.equal(observation.result, expected);
      assert.equal(observation.runnerDurationMs, 20);
      assert.equal(observation.runnerTtftMs, 15);
      assert.ok(Number.isInteger(observation.postMs));
      assert.doesNotMatch(JSON.stringify([requests[1], logs]), /private|customMs|deniedTools|synthetic/i);
    }
  }
});

test('negotiated source runs require a durable claim and report only attested outcomes across delivery loss', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-attempt-ws-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pathHash = createHash('sha256').update(dir).digest('hex');
  const runtimeId = randomUUID();
  const claimId = randomUUID();
  let claims = new Set();
  const messages = [];
  let executed = 0;
  let outcome = 'failed';
  let loseProof = true;
  const bridge = Object.assign(Object.create(WebAgentHubBridge.prototype), {
    hostId: 'target', askRuntimeId: runtimeId, logger: { warn() {} },
    getWorkspaceTree: () => [{ workspaceId: 'ws', path: dir, git: { repo: 'sample/example' } }],
    _githubContextForTurn: async () => null,
    _hubApiRequest: async (_method, _url, body) => {
      messages.push(body);
      if (body.kind === 'attempt.claim') {
        if (claims.has(body.attempt.id)) return { ok: false, httpStatus: 409 };
        claims.add(body.attempt.id);
        return { ok: true, data: { ok: true, claimId } };
      }
      if (body.kind === 'attempt.terminal' && loseProof) {
        loseProof = false;
        return { ok: false, httpStatus: 0 };
      }
      return { ok: true };
    },
    runner: {
      askAttemptEvidence: true,
      runTurn: async ({ askLifecycle }) => {
        executed++;
        askLifecycle.submitted();
        askLifecycle.started();
        askLifecycle.started();
        if (outcome) askLifecycle.terminal(outcome);
        throw new Error('Untrusted diagnostic text');
      },
    },
  });
  const env = {
    hostId: 'target', payload: {
      runId: 'run', question: 'Synthetic question', projectRepo: 'sample/example', boundedAsk: true,
      workspaceId: 'ws', workspacePath: dir, requiredMcp: '', timeoutMs: 2000,
      attempt: { hostId: 'target', runtimeId, pathHash, id: randomUUID(), workspaceId: 'ws',
        repo: 'sample/example', toolScope: 'adapter-readonly-v1', requiredMcp: '' },
    },
  };
  await Promise.all([bridge._handleSuperMasterAsk(env), bridge._handleSuperMasterAsk(env)]);
  assert.equal(executed, 1);
  const starts = messages.filter((m) => m.kind === 'attempt.started');
  assert.equal(starts.length, 1);
  assert.deepEqual(Object.keys(starts[0]).sort(), ['attempt', 'kind']);
  assert.equal(starts[0].attempt.claimId, claimId);
  const proofs = messages.filter((m) => m.kind === 'attempt.terminal');
  assert.equal(proofs.length, 2, 'retry evidence transport, not execution');
  assert.deepEqual(proofs[0], proofs[1]);
  assert.equal(proofs[0].attempt.claimId, claimId);
  const { attempt: _attempt, ...dispatched } = env.payload;
  assert.equal(proofs[0].attempt.dispatchHash, createHash('sha256').update(JSON.stringify(dispatched)).digest('hex'));
  assert.equal(proofs[0].outcome, 'failed');
  assert.doesNotMatch(JSON.stringify(proofs[0]), /Synthetic question|Untrusted diagnostic/);
  assert.equal(messages.find((m) => m.status === 'error')?.attempt.claimId, claimId);

  messages.length = 0;
  outcome = '';
  const next = { ...env, payload: { ...env.payload, attempt: { ...env.payload.attempt, id: randomUUID() } } };
  await bridge._handleSuperMasterAsk(next);
  assert.equal(executed, 2);
  assert.equal(messages.filter((m) => m.kind === 'attempt.terminal').length, 0,
    'a thrown error after submission does not attest that execution stopped');
  messages.length = 0;
  bridge.askRuntimeId = randomUUID();
  await bridge._handleSuperMasterAsk(next);
  assert.equal(messages.length, 0, 'a replacement runtime never claims the old runtime’s envelope');
  assert.equal(executed, 2);
});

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
  assert.match(runCalls[0].prompt, /use.*GitHub MCP/i);
  assert.doesNotMatch(runCalls[0].prompt, /GH_CONFIG_DIR|gh api user|credential-helper/);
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
