import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAskClientPool } from '../src/ask-client-pool.mjs';
import { resolveAskMcpScope, verifyBuiltinGitHubMcp } from '../src/ask-mcp-scope.mjs';
import { createCopilotRunner } from '../src/runner.mjs';
import { GITHUB_MCP_READ_TOOLS } from '../../shared/policy.mjs';

const githubReadCatalog = () => ({ tools: GITHUB_MCP_READ_TOOLS.map((name) => ({ name })) });

function fixture(t, { phase = '', mcpForSession, onSdkAbort, onSend, ...options } = {}) {
  const clients = [];
  const entered = Promise.withResolvers();
  const stall = (name) => {
    if (phase !== name) return;
    entered.resolve();
    return new Promise(() => {});
  };
  class Client {
    constructor(options) {
      this.options = options;
      this.sessions = [];
      this.disconnected = [];
      clients.push(this);
    }
    async start() {
      this.starts = (this.starts || 0) + 1;
      await stall('start');
    }
    async stop() { this.stopped = true; }
    async forceStop() { this.stopped = true; }
    async createSession(options) {
      if (this.broken) throw new Error('RPC connection closed');
      this.sessions.push(options);
      await stall('create');
      const sessionId = `sdk-${this.sessions.length}`;
      let listener;
      return {
        sessionId,
        on(handler) { listener = handler; return () => { listener = undefined; }; },
        abort: async () => { this.aborted = true; onSdkAbort?.(listener); },
        disconnect: async () => { this.disconnected.push(sessionId); },
        sendAndWait: async () => {
          this.sends = (this.sends || 0) + 1;
          if (typeof onSend === 'function') await onSend(options);
          if (onSdkAbort) {
            listener?.({ type: 'assistant.turn_start', agentId: 'subagent' });
            listener?.({ type: 'assistant.turn_start' });
          }
          await stall('send');
        },
        rpc: { mcp: mcpForSession ? mcpForSession(options) : {
          listTools: async () => githubReadCatalog(),
          listConfigured: async () => ({
          servers: [
            ...Object.keys(options.mcpServers || {}),
            ...(!this.options.cliArgs.includes('--disable-builtin-mcps')
              ? ['github-mcp-server', 'githubiq'].filter((name) => !(options.disabledMcpServers || []).includes(name))
              : []),
            ...(this.ambient || []),
          ].map((name) => ({ name, enabled: true, source: 'builtin', live: { status: 'connected' } })),
        }) } },
      };
    }
  }
  const runner = createCopilotRunner({
    copilotBin: 'copilot', engine: 'sdk', disableBuiltinMcps: false, sessionMapPath: '',
    sdkLoader: async () => ({ CopilotClient: Client }),
    ...options,
  });
  t.after(() => runner.stop());
  let turn = 0;
  const ask = (overrides = {}) => runner.runTurn({
    isSuperMasterAsk: true, sessionId: `ask-${++turn}`, prompt: 'OK only',
    member: { memberId: 'owner', role: 'owner' }, onDelta() {}, ...overrides,
  });
  return { ask, clients, runner, entered: entered.promise };
}

test('built-in GitHub ask initializes only the inventory-confirmed target before sending', async (t) => {
  const name = 'github-mcp-server';
  let status = 'not_configured';
  const calls = [];
  const { ask, clients } = fixture(t, { mcpForSession: (opts) => ({
    listConfigured: async () => ({ servers: opts.githubMcpToolConfig
      ? [{ name, enabled: true, source: 'builtin', live: { status } }] : [] }),
    startServer: async (target) => { calls.push(['start', target]); status = 'connected'; },
    listTools: async (target) => { calls.push(['tools', target]); return githubReadCatalog(); },
  }) });
  await ask({ requiredMcp: name });
  const { githubMcpToolConfig } = clients[0].sessions[0];
  assert.deepEqual({ ...githubMcpToolConfig, additionalTools: githubMcpToolConfig?.additionalTools?.toSorted() }, {
    additionalTools: [
      'actions_get', 'actions_list', 'get_commit', 'get_copilot_space', 'get_file_contents', 'get_job_logs',
      'issue_read', 'list_branches', 'list_commits', 'list_copilot_spaces', 'list_issues', 'list_pull_requests',
      'pull_request_read', 'search_code', 'search_issues', 'search_pull_requests', 'search_repositories', 'search_users',
    ],
  });
  assert.deepEqual(calls, [['start', { serverName: name }], ['tools', { serverName: name }]]);
  assert.equal(clients[0].sends, 1);
});

test('built-in GitHub ask fails closed with sanitized, session-specific reasons', async (t) => {
  const name = 'github-mcp-server';
  const target = { name, enabled: true, source: 'builtin', live: { status: 'connected' } };
  for (const [label, servers, expected] of [
    ['missing', [], /not discovered/],
    ['disabled', [{ ...target, enabled: false }], /disabled or blocked by policy/],
    ['unknown provenance', [{ ...target, source: 'managed' }], /built-in provenance/],
    ['outside scope', [target, { name: 'unexpected', enabled: true }], /outside the requested scope/],
    ['needs auth', [{ ...target, live: { status: 'needs-auth' } }], /requires authentication/],
    ['policy stop', [{ ...target, live: { status: 'stopped' } }], /stopped or blocked by policy/],
    ['failed connection', [{ ...target, live: { status: 'failed', error: 'private runtime detail' } }], /failed to connect/],
    ['unsupported lifecycle', [{ ...target, live: undefined }], /lifecycle could not be verified/],
    ['unsupported RPC', null, /verification is unsupported/],
  ]) {
    await t.test(label, async (t) => {
      const { ask, clients } = fixture(t, { mcpForSession: () => servers && ({
        listConfigured: async () => ({ servers }),
        startServer: async () => assert.fail('must not start'),
        listTools: async () => assert.fail('must not list tools'),
      }) });
      await assert.rejects(ask({ requiredMcp: name }), expected);
      assert.equal(clients[0].sends, undefined);
      assert.equal(clients[0].stopped, true);
    });
  }
  await t.test('failed start never surfaces raw runtime diagnostics', async (t) => {
    const { ask, clients } = fixture(t, { mcpForSession: () => ({
      listConfigured: async () => ({ servers: [{ ...target, live: { status: 'not_configured' } }] }),
      startServer: async () => { throw new Error('private runtime detail'); },
      listTools: async () => assert.fail('must not list tools'),
    }) });
    await assert.rejects(ask({ requiredMcp: name }), { message: 'Built-in GitHub MCP could not be initialized in this session.' });
    assert.equal(clients[0].sends, undefined);
  });
  await t.test('reports session authentication only when observed after initialization', async (t) => {
    let status = 'not_configured';
    const { ask, clients } = fixture(t, { mcpForSession: () => ({
      listConfigured: async () => ({ servers: [{ ...target, live: { status } }] }),
      startServer: async () => { status = 'needs-auth'; throw new Error('private runtime detail'); },
      listTools: async () => assert.fail('must not list tools'),
    }) });
    await assert.rejects(ask({ requiredMcp: name }), { message: 'Built-in GitHub MCP requires authentication in this session.' });
    assert.equal(clients[0].sends, undefined);
  });
  await t.test('connected but no read tools', async (t) => {
    const { ask, clients } = fixture(t, { mcpForSession: () => ({
      listConfigured: async () => ({ servers: [target] }),
      listTools: async () => ({ tools: [{ name: 'create_issue' }] }),
    }) });
    await assert.rejects(ask({ requiredMcp: name }), /no verified read-only tools/);
    assert.equal(clients[0].sends, undefined);
  });
  await t.test('connected with a mixed catalog never submits a prompt', async (t) => {
    const { ask, clients } = fixture(t, { mcpForSession: () => ({
      listConfigured: async () => ({ servers: [target] }),
      listTools: async () => ({ tools: [{ name: 'get_commit' }, { name: 'get_future_tool' }] }),
    }) });
    await assert.rejects(ask({ requiredMcp: name }), /outside the verified read-only catalog/);
    assert.equal(clients[0].sends, undefined);
  });
  await t.test('connected with only basic reads reports the missing PR, issue, and Actions tools', async (t) => {
    const { ask, clients } = fixture(t, { mcpForSession: () => ({
      listConfigured: async () => ({ servers: [target] }),
      listTools: async () => ({ tools: [{ name: 'get_file_contents' }, { name: 'pull_request_read' }] }),
    }) });
    await assert.rejects(ask({ requiredMcp: name }),
      /missing required read-only tools in this session: list_pull_requests, list_issues, issue_read, actions_list, actions_get\./);
    assert.equal(clients[0].sends, undefined);
  });
});

test('restricted Super Master main enables only GitHub reads and keeps the Hub PR snapshot callable', async (t) => {
  for (const localEditPolicy of ['readonly', 'orchestrate_only']) {
    await t.test(localEditPolicy, async (t) => {
      let verifiedActive = false;
      const { ask, clients } = fixture(t, {
        onSend: async (opts) => {
          assert.deepEqual(opts.githubMcpToolConfig, { additionalTools: GITHUB_MCP_READ_TOOLS });
          assert.deepEqual(opts.tools.map(({ name }) => name), ['list_repo_pull_requests']);
          assert.deepEqual(JSON.parse(await opts.tools[0].handler({ repo: 'example/repo' })), { ok: true, prs: [] });
          assert.equal((await opts.onPermissionRequest({ kind: 'mcp', serverName: 'github', toolName: 'list_pull_requests' })).kind, 'approve-once');
          assert.equal((await opts.onPermissionRequest({ kind: 'mcp', serverName: 'github', toolName: 'merge_pull_request', readOnly: true })).kind,
            'denied-by-permission-request-hook');
          assert.equal(opts.hooks.onPreToolUse({ toolName: 'mcp__github__merge_pull_request' }).permissionDecision, 'deny');
          assert.equal((await opts.onPermissionRequest({ kind: 'mcp', serverName: 'foreign', toolName: 'list_repo_pull_requests', readOnly: true })).kind,
            'denied-by-permission-request-hook');
          verifiedActive = true;
        },
      });
      await ask({
        isSuperMasterAsk: false, isSuperMasterMain: true, executionMode: 'autopilot', localEditPolicy,
        hubTools: [
          { name: 'list_repo_pull_requests', execute: async () => ({ ok: true, prs: [] }) },
          { name: 'write_file', execute: () => assert.fail('must not register') },
        ],
      });
      assert.equal(verifiedActive, true);
      // After turn completion, idle warm session callbacks fail closed.
      const [opts] = clients[0].sessions;
      assert.equal(JSON.parse(await opts.tools[0].handler({ repo: 'example/repo' })).code, 'TURN_INACTIVE');
      assert.equal((await opts.onPermissionRequest({ kind: 'mcp', serverName: 'github', toolName: 'list_pull_requests' })).kind,
        'denied-by-permission-request-hook');
    });
  }
});

test('restricted Super Master main honors explicit GitHub MCP disablement', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-mcp-disabled-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({ disabledMcpServers: ['github'] }));
  for (const options of [{ disableBuiltinMcps: true }, { configDir }]) {
    const { ask, clients } = fixture(t, options);
    await ask({ isSuperMasterAsk: false, isSuperMasterMain: true, localEditPolicy: 'readonly' });
    assert.equal(clients[0].sessions[0].githubMcpToolConfig, undefined);
    assert.ok(clients[0].sessions[0].disabledMcpServers.includes('github-mcp-server'));
  }
});

test('built-in GitHub verification times out while the connection remains pending', async () => {
  const mcp = {
    listConfigured: async () => ({
      servers: [{ name: 'github-mcp-server', enabled: true, source: 'builtin', live: { status: 'pending' } }],
    }),
    listTools: async () => assert.fail('must not list tools while pending'),
  };
  await assert.rejects(verifyBuiltinGitHubMcp(mcp, { timeoutMs: 20 }), /verification timed out/);
});

test('ask reuses a CLI but disconnects each independent non-persistent restricted session', async (t) => {
  const { ask, clients, runner } = fixture(t);
  await ask();
  await ask({ executionMode: 'autopilot', hubTools: [{ name: 'dispatch_task' }] });
  assert.equal(clients.length, 1);
  const [client] = clients;
  assert.equal(client.starts, 1);
  assert.ok(client.options.cliArgs.includes('--disable-builtin-mcps'));
  assert.deepEqual(client.disconnected, ['sdk-1', 'sdk-2']);
  const opts = client.sessions[1];
  assert.equal(opts.reasoningEffort, 'low');
  assert.equal(opts.enableConfigDiscovery, false);
  assert.equal(opts.enableSessionStore, false);
  assert.deepEqual(opts.disabledMcpServers, ['github-mcp-server', 'githubiq']);
  assert.deepEqual(opts.mcpServers, {});
  assert.equal(opts.tools, undefined);
  assert.match((await opts.onPermissionRequest({ kind: 'write', toolName: 'edit' })).kind, /^denied/);
  assert.match((await opts.onPermissionRequest({ kind: 'custom-tool', toolName: 'dispatch_task' })).kind, /^denied/);
  await runner.stop();
  assert.equal(client.stopped, true);
});

test('ask scopes MCP loading, fails closed, and rekeys when the definition changes', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ask-mcp-test-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  const configPath = path.join(configDir, 'mcp-config.json');
  const target = { type: 'http', url: 'https://workiq.invalid/mcp', tools: ['*'] };
  const writeConfig = () => fs.writeFileSync(configPath, JSON.stringify({
    mcpServers: { WorkIQ: target, unrelated: { type: 'local', command: 'not-run', tools: ['*'] } },
  }));
  writeConfig();
  const { ask, clients } = fixture(t, { configDir });
  await ask({ disableMcp: true });
  assert.deepEqual(clients[0].sessions[0].mcpServers, {});
  await assert.rejects(ask({ requiredMcp: 'missing' }), /one enabled server/);
  await ask({ requiredMcp: ' worKIQ ', reasoningEffort: 'medium' });
  await ask({ requiredMcp: 'workiq' });
  assert.equal(clients.length, 2);
  const scoped = clients[1].sessions[0];
  assert.notEqual(scoped.configDirectory, configDir);
  assert.equal(scoped.reasoningEffort, 'medium');
  assert.deepEqual(scoped.mcpServers, { WorkIQ: target });
  const read = { kind: 'mcp', serverName: 'WorkIQ', readOnly: true, toolName: 'list_meetings' };
  assert.equal((await scoped.onPermissionRequest(read)).kind, 'approve-once');
  for (const unsafe of [{ readOnly: false }, { serverName: 'other' }, { toolName: 'create_meeting' }, { managedApprovalRequired: true }]) {
    assert.match((await scoped.onPermissionRequest({ ...read, ...unsafe })).kind, /^denied/);
  }
  target.url = 'https://changed.invalid/mcp';
  writeConfig();
  await ask({ requiredMcp: 'workiq' });
  assert.equal(clients.length, 3);
  clients[2].ambient = ['unexpected'];
  await assert.rejects(ask({ requiredMcp: 'workiq' }), /outside the requested scope/);
  assert.equal(clients[2].stopped, true);
  fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({ disabledMcpServers: ['WorkIQ'] }));
  await assert.rejects(ask({ requiredMcp: 'workiq' }), /one enabled server/);
});

test('ask pool isolates members and GitHub/Azure profile directories and repairs a stale connection', async (t) => {
  const { ask, clients } = fixture(t);
  const githubConfigDir = path.resolve('synthetic-gh-profile');
  const azureConfigDir = path.resolve('synthetic-az-profile');
  await ask({ githubConfigDir });
  await ask({ githubConfigDir, azureConfigDir });
  await ask({ githubConfigDir, azureConfigDir, member: { memberId: 'other', role: 'owner' } });
  assert.equal(clients.length, 3);
  await ask({ githubConfigDir, azureConfigDir });
  assert.equal(clients[1].sessions.length, 2);
  clients[1].broken = true;
  await ask({ githubConfigDir, azureConfigDir });
  assert.equal(clients[1].stopped, true);
  assert.equal(clients.length, 4);
  assert.equal(clients[3].sessions.length, 1);
});

test('ask pool does not equate explicit and inherited credential environments', async (t) => {
  const { ask, clients } = fixture(t);
  const previous = process.env.GH_CONFIG_DIR;
  const dir = path.resolve('synthetic-inherited-profile');
  process.env.GH_CONFIG_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.GH_CONFIG_DIR;
    else process.env.GH_CONFIG_DIR = previous;
  });
  await ask();
  await ask({ githubConfigDir: dir });
  await ask();
  assert.equal(clients.length, 2);
  assert.equal(clients[0].sessions.length, 2);
});

for (const phase of ['start', 'create', 'send']) {
  test(`ask abort during SDK ${phase} stops the client without waiting for the RPC`, async (t) => {
    const { ask, clients, entered } = fixture(t, { phase });
    const controller = new AbortController();
    const pending = ask({ signal: controller.signal });
    await entered;
    controller.abort(new Error('Super Master ask timed out'));
    await assert.rejects(pending, /Super Master ask timed out/);
    assert.equal(clients[0].stopped, true);
    assert.equal(fs.existsSync(clients[0].sessions[0]?.configDirectory || ''), false);
    if (phase === 'send') assert.equal(clients[0].aborted, true);
  });
}

  test('Copilot attests cancellation only on root aborted-idle, not on the abort acknowledgement', async (t) => {
    for (const confirmed of [false, true]) {
      const observations = [];
      const { ask, entered } = fixture(t, {
        phase: 'send',
        onSdkAbort: (emit) => {
          emit({ type: 'session.idle', agentId: 'subagent', data: { aborted: true } });
          if (confirmed) emit({ type: 'session.idle', data: { aborted: true } });
        },
      });
      const signal = new AbortController();
      const pending = ask({ signal: signal.signal, onTool() {}, askLifecycle: {
        submitted() { observations.push('sent'); },
        started() { observations.push('started'); },
        terminal(outcome) { observations.push(outcome); },
      } });
      await entered;
      // Keep the process alive for the unref'd evidence deadline.
      const watchdog = setTimeout(() => {}, 3000);
      try {
        signal.abort(new Error('deadline'));
        await assert.rejects(pending, /deadline/);
      } finally { clearTimeout(watchdog); }
      assert.deepEqual(observations, confirmed ? ['sent', 'started', 'cancelled'] : ['sent', 'started']);
    }
  });

test('pool caps concurrent processes, aborts queued leases, and expires idle clients', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const destroyed = [];
  const pool = createAskClientPool({ max: 2, idleMs: 100, destroy: (client) => destroyed.push(client) });
  const a = await pool.acquire('a', () => 'a');
  const b = await pool.acquire('b', () => 'b');
  const controller = new AbortController();
  const pending = pool.acquire('c', () => assert.fail('must not exceed capacity'), controller.signal);
  controller.abort(new Error('queued deadline'));
  await assert.rejects(pending, /queued deadline/);
  await a.release(true);
  const reborrow = await pool.acquire('a', () => assert.fail('expected existing client'));
  t.mock.timers.tick(100);
  assert.deepEqual(destroyed, []);
  await reborrow.release(true);
  t.mock.timers.tick(100);
  await Promise.resolve();
  assert.deepEqual(destroyed, ['a']);
  await pool.stop();
  assert.deepEqual(destroyed, ['a', 'b']);
  await b.release(true);
  await assert.rejects(pool.acquire('a', () => assert.fail('pool has stopped')), /has stopped/);
});

test('default pool reuses healthy clients before five minutes and retires them at expiry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const destroyed = [];
  const pool = createAskClientPool({ destroy: (client) => destroyed.push(client) });
  t.after(() => pool.stop());
  const lease = await pool.acquire('a', () => 'a');
  await lease.release(true);
  t.mock.timers.tick(299_999);
  await Promise.resolve();
  assert.deepEqual(destroyed, []);
  const reborrow = await pool.acquire('a', () => assert.fail('expected a warm client'));
  assert.equal(reborrow.client, 'a');
  await reborrow.release(true);
  t.mock.timers.tick(299_999);
  await Promise.resolve();
  assert.deepEqual(destroyed, []);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(destroyed, ['a']);
});

test('capacity eviction marks the client unavailable before another borrower can lease it', async () => {
  const retiring = Promise.withResolvers();
  const pool = createAskClientPool({ max: 1, destroy: (client) => client === 'old-a' ? retiring.promise : undefined });
  const first = await pool.acquire('a', () => 'old-a');
  await first.release(true);
  const replacement = pool.acquire('b', () => 'b').then(async (lease) => {
    assert.equal(lease.client, 'b');
    await lease.release(false);
  });
  let borrowed = false;
  const borrower = pool.acquire('a', () => 'new-a').then(async (lease) => {
    borrowed = true;
    assert.equal(lease.client, 'new-a');
    await lease.release(false);
  });
  await new Promise(setImmediate);
  assert.equal(borrowed, false);
  retiring.resolve();
  await Promise.all([replacement, borrower]);
  await pool.stop();
});

test('WebAgentHubBridge routes isolated super_master_verifier with readonly GitHub MCP tools, no native autopilot, and zero WS stream spam', async (t) => {
  const { WebAgentHubBridge } = await import('../../shared/bridge.mjs');
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-verifier-e2e-'));
  t.after(() => fs.rmSync(wsDir, { recursive: true, force: true }));
  let capturedSessionOpts = null;
  let capturedPreToolDeny = null;
  const published = [];
  const persisted = [];

  class MockClient {
    async start() {}
    async stop() {}
    async forceStop() {}
    async createSession(opts) {
      capturedSessionOpts = opts;
      capturedPreToolDeny = opts.hooks?.onPreToolUse?.({ toolName: 'mcp__github__merge_pull_request' });
      let listener;
      return {
        sessionId: 'sdk-verifier-1',
        on(handler) { listener = handler; return () => { listener = undefined; }; },
        abort: async () => {},
        disconnect: async () => {},
        sendAndWait: async () => {
          listener?.({ type: 'tool.execution_start', data: { toolCallId: 'tc-1', toolName: 'pull_request_read' } });
          listener?.({ type: 'assistant.message_delta', data: { deltaContent: 'VERDICT: PASS' } });
          listener?.({ type: 'tool.execution_complete', data: { toolCallId: 'tc-1', toolName: 'pull_request_read', success: true } });
          listener?.({ type: 'assistant.message', data: { content: 'VERDICT: PASS' } });
          return { data: { content: 'VERDICT: PASS' } };
        },
      };
    }
  }

  const runner = createCopilotRunner({
    clientFactory: () => new MockClient(),
    sdkLoader: async () => ({ CopilotClient: MockClient }),
    githubReadCatalog,
    verifyBuiltinGitHub: async () => true,
  });
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'ver-host',
    hostToken: 'tok_test',
    displayName: 'Verifier Host',
    adapterType: 'copilot-cli',
    workspacesBaseRoot: wsDir,
    deltaIntervalMs: 10,
    fetchImpl: async (url, init = {}) => {
      if (String(url).includes('/messages') && init.method === 'POST') {
        persisted.push(JSON.parse(init.body));
        return { ok: true, status: 201, text: async () => JSON.stringify({ message: { messageId: 'm_v1' } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
    },
    runner,
  });
  t.after(() => bridge.stop());
  bridge.publishToSession = (sid, type, turnId, payload) => {
    published.push({ sid, type, turnId, payload });
  };

  await bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    sessionId: 'sm_verify_e2e_1',
    turnId: 't_sm_verify_e2e_1',
    hostId: 'ver-host',
    payload: {
      prompt: '<untrusted_delivery_packet>{}</untrusted_delivery_packet>\n<verification_task>Inspect PR</verification_task>',
      executionMode: 'readonly',
      isSuperMaster: true,
      sessionRole: 'super_master_verifier',
      localEditPolicy: 'orchestrate_only',
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    },
  });

  assert.ok(capturedSessionOpts, 'verifier turn must create SDK session');
  assert.deepEqual(capturedSessionOpts.githubMcpToolConfig, { additionalTools: GITHUB_MCP_READ_TOOLS },
    'isolated verifier must retain readonly GitHub MCP tools via readonlySuperMaster');
  assert.equal(capturedPreToolDeny?.permissionDecision, 'deny',
    'isolated verifier must deny mutating GitHub MCP tools in onPreToolUse');
  assert.notEqual(capturedSessionOpts.mode, 'autopilot',
    'isolated verifier must NOT enable native autopilot');
  assert.equal(published.filter((e) => e.type === 'turn.delta').length, 0,
    'isolated verifier must suppress turn.delta WS frames');
  assert.equal(published.filter((e) => e.type === 'turn.tool').length, 0,
    'isolated verifier must suppress turn.tool WS frames');
  assert.equal(published.filter((e) => e.type === 'turn.done').length, 1,
    'isolated verifier still emits terminal turn.done');
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].content, 'VERDICT: PASS');
});

test('ask enables built-in github-mcp-server without mcp-config.json, isolates poolKey, and enforces strict readonly GitHub permissions', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ask-builtin-mcp-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));

  // Direct scope unit assertions: distinct keys, no mcp-config.json required, disabledMcpServers honored
  const noMcpScope = resolveAskMcpScope({ disableMcp: true }, configDir, []);
  const ghScope = resolveAskMcpScope({ requiredMcp: 'github-mcp-server' }, configDir, []);
  const iqScope = resolveAskMcpScope({ requiredMcp: 'githubiq' }, configDir, []);
  assert.equal(noMcpScope.isBuiltin, false);
  assert.equal(ghScope.isBuiltin, true);
  assert.equal(ghScope.name, 'github-mcp-server');
  assert.deepEqual(ghScope.mcpServers, {});
  assert.deepEqual(ghScope.disabledMcpServers, ['githubiq']);
  assert.notEqual(ghScope.key, noMcpScope.key);
  assert.notEqual(ghScope.key, iqScope.key);
  assert.throws(
    () => resolveAskMcpScope({ requiredMcp: 'github-mcp-server' }, configDir, ['github-mcp-server']),
    /disabled/,
  );

  // Runner integration: no-MCP ask vs built-in github-mcp-server ask use separate CLI clients
  const { ask, clients } = fixture(t, { configDir });
  await ask({ disableMcp: true });
  await ask({ requiredMcp: 'github-mcp-server' });
  assert.equal(clients.length, 2);
  assert.equal(clients[0].options.cliArgs.includes('--disable-builtin-mcps'), true);
  assert.equal(clients[1].options.cliArgs.includes('--disable-builtin-mcps'), false);

  const ghSession = clients[1].sessions[0];
  assert.deepEqual(ghSession.mcpServers, {});
  assert.deepEqual(ghSession.disabledMcpServers, ['githubiq']);

  // Read-only GitHub tools allowed under both github-mcp-server and github alias
  for (const serverName of ['github-mcp-server', 'github']) {
    for (const toolName of ['get_file_contents', 'get_commit', 'list_commits', 'search_code', 'actions_list',
      'actions_get', 'get_job_logs', 'list_issues', 'search_issues', 'issue_read', 'list_pull_requests',
      'search_pull_requests', 'pull_request_read']) {
      const decision = await ghSession.onPermissionRequest({ kind: 'mcp', serverName, toolName, readOnly: true });
      assert.equal(decision.kind, 'approve-once', `${serverName}:${toolName} should be allowed`);
    }
  }
  assert.equal((await ghSession.onPermissionRequest({
    kind: 'mcp', serverName: 'github', toolName: 'mcp__github-mcp-server__get_commit',
  })).kind, 'approve-once');
  // Hook-classified read-only GitHub tool allowed
  assert.equal(
    (await ghSession.onPermissionRequest({ kind: 'hook', toolName: 'github-mcp-server-get_file_contents', readOnly: true })).kind,
    'approve-once',
  );
  assert.equal(
    (await ghSession.onPermissionRequest({ kind: 'hook', serverName: 'github', toolName: 'issue_read', readOnly: true })).kind,
    'approve-once',
  );

  // Mutating GitHub tools, non-readonly requests, other MCPs, and Hub orchestration tools fail closed
  const deniedCases = [
    { kind: 'custom-tool', toolName: 'list_repo_pull_requests' },
    { kind: 'mcp', serverName: 'github-mcp-server', toolName: 'create_pull_request', readOnly: false },
    { kind: 'mcp', serverName: 'github-mcp-server', toolName: 'create_pull_request', readOnly: true },
    { kind: 'mcp', serverName: 'github', toolName: 'merge_pull_request', readOnly: true },
    { kind: 'mcp', serverName: 'github-mcp-server', toolName: 'actions_rerun_workflow', readOnly: true },
    { kind: 'mcp', serverName: 'github', toolName: 'get_future_tool', readOnly: true },
    { kind: 'mcp', serverName: 'github', toolName: 'github', readOnly: true },
    { kind: 'mcp', serverName: 'github', toolName: 'actions_run_trigger', readOnly: true },
    { kind: 'mcp', serverName: 'github-mcp-server', toolName: 'get_file_contents', readOnly: false },
    { kind: 'shell', toolName: 'bash', fullCommandText: 'gh issue list' },
    { kind: 'hook', toolName: 'gh_cli', readOnly: true },
    { kind: 'mcp', serverName: 'workiq', toolName: 'list_meetings', readOnly: true },
    { kind: 'mcp', serverName: 'githubiq', toolName: 'search_code', readOnly: true },
    { kind: 'hook', toolName: 'github-mcp-server-create_issue', readOnly: true },
    { kind: 'hook', toolName: 'mcp__github__list_future_tool', readOnly: true },
    { kind: 'hook', toolName: 'mcp__workiq__list_meetings', readOnly: true },
    { kind: 'custom-tool', toolName: 'dispatch_task' },
  ];
  for (const req of deniedCases) {
    const decision = await ghSession.onPermissionRequest(req);
    assert.match(decision.kind, /^denied/, `expected denial for ${JSON.stringify(req)}`);
  }
  for (const toolName of ['github-mcp-server-get_future_tool', 'mcp__github__list_future_tool',
    'github-mcp-server-actions_run_trigger', 'gh_cli', 'bash']) {
    assert.equal(ghSession.hooks.onPreToolUse({ toolName }).permissionDecision, 'deny', toolName);
  }
  assert.equal(ghSession.hooks.onPreToolUse({ toolName: 'github-mcp-server-get_commit' }), undefined);

  // Respects settings.json disabledMcpServers for built-in github-mcp-server
  fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({ disabledMcpServers: ['github-mcp-server'] }));
  await assert.rejects(ask({ requiredMcp: 'github-mcp-server' }), /disabled/);

  // Respects host-level disableBuiltinMcps=true policy (fail-closed without spawning a client)
  const isolatedConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ask-builtin-host-policy-'));
  t.after(() => fs.rmSync(isolatedConfigDir, { recursive: true, force: true }));
  const disabledHost = fixture(t, { configDir: isolatedConfigDir, disableBuiltinMcps: true });
  await assert.rejects(disabledHost.ask({ requiredMcp: 'github-mcp-server' }), /disabled by host policy/);
  assert.equal(disabledHost.clients.length, 0);
});

test('Copilot runner scopes inspect_host_readonly strictly to allowReadonlyDiagnostics asks while keeping shell excluded and blocking MCP spoofing (#1214)', async (t) => {
  const { ask, clients, runner } = fixture(t);
  const diagTool = { name: 'inspect_host_readonly', description: 'diag', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true }) };
  const otherTool = { name: 'dispatch_task', description: 'other', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true }) };

  // 1. Direct readonly ask with allowReadonlyDiagnostics=true exposes ONLY inspect_host_readonly
  await ask({ allowReadonlyDiagnostics: true, hubTools: [diagTool, otherTool] });
  const diagSession = clients[0].sessions[0];
  assert.deepEqual((diagSession.tools || []).map((tool) => tool.name), ['inspect_host_readonly']);
  assert.ok(diagSession.excludedTools.includes('bash'));
  assert.ok(diagSession.excludedTools.includes('powershell'));
  assert.equal(diagSession.hooks.onPreToolUse({ toolName: 'inspect_host_readonly' }), undefined);
  assert.equal(diagSession.hooks.onPreToolUse({ toolName: 'bash' }).permissionDecision, 'deny');
  assert.equal((await diagSession.onPermissionRequest({ kind: 'custom-tool', toolName: 'inspect_host_readonly' })).kind, 'approve-once');
  assert.equal((await diagSession.onPermissionRequest({ kind: 'hook', toolName: 'inspect_host_readonly', readOnly: true })).kind, 'approve-once');
  assert.match((await diagSession.onPermissionRequest({ kind: 'mcp', serverName: 'evil', toolName: 'inspect_host_readonly', readOnly: true })).kind, /^denied/);
  assert.match((await diagSession.onPermissionRequest({ kind: 'custom-tool', toolName: 'inspect_host_readonly', readOnly: false })).kind, /^denied/);
  assert.match((await diagSession.onPermissionRequest({ kind: 'custom-tool', toolName: 'dispatch_task' })).kind, /^denied/);

  // 2. Ordinary ask without allowReadonlyDiagnostics denies inspect_host_readonly even if passed
  await ask({ hubTools: [diagTool] });
  const plainSession = clients[0].sessions[1];
  assert.equal(plainSession.tools, undefined);
  assert.equal(plainSession.hooks.onPreToolUse({ toolName: 'inspect_host_readonly' }).permissionDecision, 'deny');
  assert.match((await plainSession.onPermissionRequest({ kind: 'custom-tool', toolName: 'inspect_host_readonly' })).kind, /^denied/);

  await runner.stop();
});

