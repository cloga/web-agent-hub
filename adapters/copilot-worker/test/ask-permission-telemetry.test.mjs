import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createInteractiveWrap } from '../../shared/interactive-wrap.mjs';
import { createTurnRunawayGuard } from '../../shared/runawayGuard.mjs';
import { createCopilotRunner } from '../src/runner.mjs';

/**
 * Simulates the real Copilot SDK 1.0.124-3 permission pipeline:
 * 1. Invokes sessionOpts.hooks.onPreToolUse({ toolName, toolArgs })
 * 2. If 'deny' -> immediately rejected before onPermissionRequest
 * 3. If 'ask'  -> synthesizes PermissionRequestHook { kind: 'hook', toolName }
 *                 (stripping serverName and readOnly, matching SDK 1.0.124-3)
 * 4. Otherwise -> forwards the native PermissionRequest (read / url / mcp / write / ...)
 */
async function simulateSdkToolGate(sessionOpts, {
  toolName,
  nativeRequest,
  toolArgs = { secret: 'TOP_SECRET_VALUE', path: '/private/synthetic.txt?token=tok_synthetic_123' },
}) {
  const preResult = sessionOpts.hooks?.onPreToolUse
    ? await sessionOpts.hooks.onPreToolUse(
      { toolName, toolArgs, timestamp: new Date(), workingDirectory: '/workspace' },
      { sessionId: 'sdk-sim-1' },
    )
    : undefined;
  if (preResult?.permissionDecision === 'deny') {
    return { phase: 'pre_tool_use', allowed: false, preResult, permReq: null, permResult: null };
  }
  const permReq = preResult?.permissionDecision === 'ask'
    ? { kind: 'hook', toolName, hookMessage: preResult.permissionDecisionReason, toolArgs }
    : nativeRequest;
  const permResult = await sessionOpts.onPermissionRequest(permReq);
  return {
    phase: 'permission_request',
    allowed: permResult?.kind === 'approve-once',
    preResult,
    permReq,
    permResult,
  };
}

function createMockSdkHarness(t, {
  onSendAndWait,
  resumeFails = false,
  nativeAutopilot = false,
  ...runnerOptions
} = {}) {
  const clients = [];
  const warnLogs = [];
  const logger = {
    info() {},
    warn(...args) { warnLogs.push(args); },
    error() {},
  };

  class MockClient {
    constructor(options) {
      this.options = options;
      this.sessions = [];
      this.resumedSessions = [];
      clients.push(this);
    }
    async start() { this.started = true; }
    async stop() { this.stopped = true; }
    async forceStop() { this.stopped = true; }
    _makeSession(sessionId, options) {
      let handler = null;
      let mode = 'interactive';
      const emit = (ev) => { if (handler) handler(ev); };
      return {
        sessionId,
        on(fn) {
          handler = fn;
          return () => { handler = null; };
        },
        abort: async () => { this.aborted = true; },
        disconnect: async () => {},
        sendAndWait: async (payload) => {
          if (typeof onSendAndWait === 'function') {
            return await onSendAndWait({ sessionId, options, payload, emit });
          }
          emit({ type: 'assistant.message', data: { messageId: 'm1', content: 'OK' } });
          emit({ type: 'session.idle', data: {} });
        },
        rpc: {
          ...(nativeAutopilot ? {
            mode: {
              async get() { return mode; },
              async set({ mode: next }) { mode = next; return { modeApplied: true }; },
            },
            options: { async update() { return { success: true }; } },
          } : {}),
          mcp: {
            listTools: async () => ({ tools: (options.githubMcpToolConfig?.additionalTools || []).map((name) => ({ name })) }),
            listConfigured: async () => ({
              servers: [
                ...Object.keys(options.mcpServers || {}),
                ...(!this.options.cliArgs?.includes('--disable-builtin-mcps')
                  ? ['github-mcp-server', 'githubiq'].filter((name) => !(options.disabledMcpServers || []).includes(name))
                  : []),
              ].map((name) => ({ name, enabled: true, source: 'builtin', live: { status: 'connected' } })),
            }),
          },
        },
      };
    }
    async createSession(options) {
      this.sessions.push(options);
      return this._makeSession(`sdk-new-${this.sessions.length}`, options);
    }
    async resumeSession(existingSid, options) {
      this.resumedSessions.push({ existingSid, options });
      if (resumeFails) throw new Error('Session not found');
      return this._makeSession(existingSid, options);
    }
  }

  const runner = createCopilotRunner({
    copilotBin: 'copilot',
    engine: 'sdk',
    disableBuiltinMcps: false,
    sessionMapPath: '',
    logger,
    sdkLoader: async () => ({ CopilotClient: MockClient }),
    ...runnerOptions,
  });
  t.after(() => runner.stop());

  return { runner, clients, warnLogs };
}

for (const executionMode of ['hitl', 'readonly']) {
  test(`SDK ${executionMode}: delivers runaway notices and permits a final verdict during wrap-up`, async (t) => {
    const controller = new AbortController();
    const guard = createTurnRunawayGuard({ env: {}, now: () => 0 });
    const interactiveWrap = executionMode === 'readonly'
      ? createInteractiveWrap({ turnId: 'foreground', signal: controller.signal, onRequest() {} }) : undefined;
    if (interactiveWrap) t.mock.timers.enable({ apis: ['setTimeout'] });
    const repeats = interactiveWrap ? 5 : 4;
    const { runner } = createMockSdkHarness(t, {
      idleTimeoutMs: 0,
      softWrapUpMs: 0,
      async onSendAndWait({ options, emit }) {
        const { hooks } = options;
        for (let i = 1; i <= repeats; i += 1) {
          const toolName = 'view';
          const toolCallId = `search-${i}`;
          const toolArgs = { path: 'example.c' };
          emit({ type: 'tool.execution_start', data: { toolCallId, toolName, arguments: toolArgs } });
          if (interactiveWrap && i === 3) t.mock.timers.tick(150_000);
          const data = interactiveWrap
            ? { success: false, toolCallId, error: { code: 'ENOENT', message: 'not found' } }
            : { success: true, toolCallId, result: { content: 'unchanged' } };
          if (i % 2 === 0) emit({ type: 'tool.execution_complete', data });
          const feedback = interactiveWrap
            ? hooks.onPostToolUseFailure({ toolCallId, toolName, toolArgs, error: 'not found' })
            : hooks.onPostToolUse({ toolCallId, toolName, toolArgs, toolResult: { textResultForLlm: 'unchanged' } });
          if (i % 2 !== 0) emit({ type: 'tool.execution_complete', data });
          if (i === 3) {
            assert.match(feedback?.additionalContext, /Try a different approach/);
            if (interactiveWrap) assert.match(feedback.additionalContext, /150 seconds/);
          } else if (i === repeats) assert.match(feedback?.additionalContext, /structured verdict/);
          else assert.equal(feedback, undefined);
        }
        assert.equal(hooks.onPostToolUse({ toolName: 'report_intent' }), undefined);
        if (interactiveWrap) {
          assert.match(hooks.onPreToolUse({ toolName: 'task_complete', kind: 'mcp' }).permissionDecisionReason, /Read-only/);
        }
        for (const [toolName, toolCallId] of [['grep', 'denied-1'], ['view', 'denied-2']]) {
          assert.match(hooks.onPreToolUse({ toolName, toolCallId }).permissionDecisionReason, /Return your final summary/);
        }
        assert.notEqual(hooks.onPreToolUse({ toolName: 'task_complete' })?.permissionDecision, 'deny');
        emit({ type: 'assistant.message', data: { messageId: 'final', content: 'VERDICT: PASS' } });
        emit({ type: 'session.idle', data: {} });
      },
    });
    const result = await runner.runTurn({
      sessionId: `runaway-${executionMode}`,
      executionMode, signal: controller.signal, interactiveWrap, runawayGuard: guard,
      prompt: 'Review the code', member: { memberId: 'owner', role: 'owner' },
      onDelta() {},
      onTool(_label, event) {
        if (event?.phase === 'start') guard.observeRootToolStart(event.name, event.id, event.runaway?.argsHash);
        else if (event?.phase === 'finish') guard.observeToolFinish({ callId: event.id, ...event.runaway });
      },
    });
    assert.equal(result.text, 'VERDICT: PASS');
    assert.equal(guard.isBreached(), false);
  });
}

test('isAsk real SDK pipeline preserves native read/url/mcp kinds and approves scoped WorkIQ read-only tools', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ask-perm-mcp-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(configDir, 'mcp-config.json'), JSON.stringify({
    mcpServers: {
      WorkIQ: { type: 'http', url: 'https://workiq.invalid/mcp', tools: ['*'] },
    },
  }));

  const gateResults = [];
  const { runner } = createMockSdkHarness(t, {
    configDir,
    onSendAndWait: async ({ options, emit }) => {
      const checks = [
        { toolName: 'view', nativeRequest: { kind: 'read', intention: 'Read README', path: 'README.md' } },
        { toolName: 'glob', nativeRequest: { kind: 'read', intention: 'List files', path: '.' } },
        { toolName: 'grep', nativeRequest: { kind: 'read', intention: 'Search code', path: 'src' } },
        { toolName: 'web_fetch', nativeRequest: { kind: 'url', intention: 'Fetch docs', url: 'https://example.invalid/doc' } },
        { toolName: 'workiq-list_meetings', nativeRequest: { kind: 'mcp', serverName: 'WorkIQ', toolName: 'list_meetings', toolTitle: 'List meetings', readOnly: true } },
        { toolName: 'workiq-retrieve', nativeRequest: { kind: 'mcp', serverName: 'WorkIQ', toolName: 'retrieve', toolTitle: 'Retrieve', readOnly: true } },
        { toolName: 'workiq-ask', nativeRequest: { kind: 'mcp', serverName: 'WorkIQ', toolName: 'ask', toolTitle: 'Ask WorkIQ', readOnly: true } },
      ];
      for (const check of checks) {
        gateResults.push({ toolName: check.toolName, ...(await simulateSdkToolGate(options, check)) });
      }
      emit({ type: 'assistant.message', data: { messageId: 'm1', content: 'All read-only tools succeeded.' } });
      emit({ type: 'session.idle', data: {} });
    },
  });

  const res = await runner.runTurn({
    isSuperMasterAsk: true,
    sessionId: 'ask-perm-1',
    turnId: 'turn-1',
    requiredMcp: 'WorkIQ',
    prompt: 'Check meetings and README',
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
  });

  assert.equal(res.text, 'All read-only tools succeeded.');
  for (const r of gateResults) {
    assert.equal(r.preResult, undefined, `onPreToolUse must return undefined for ${r.toolName} to avoid kind=hook downgrade`);
    assert.notEqual(r.permReq.kind, 'hook', `${r.toolName} must keep native permission kind`);
    assert.equal(r.allowed, true, `${r.toolName} should be approved`);
  }
  assert.equal(res.telemetry.permissionDenials, 0);
  assert.equal(res.telemetry.preToolUseDenials, 0);
});

test('onPreToolUse fails closed on dangerous tools and Hub orchestration tools in isAsk without false positives', async (t) => {
  const { runner, clients } = createMockSdkHarness(t);
  await runner.runTurn({
    isSuperMasterAsk: true,
    sessionId: 'ask-pre-deny',
    turnId: 'turn-pre',
    prompt: 'OK',
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
  });
  const opts = clients[0].sessions[0];

  const mustDenyInPreToolUse = [
    'dispatch_task',
    'ask_agents',
    'get_global_directory',
    'list_repo_pull_requests',
    'get_github_auth_status',
    'list_projects',
    'create_project',
    'PowerShell',
    'bash',
    'shell',
    'cmd',
    'exec',
    'execute',
    'terminal',
    'pwsh',
    'write_file',
    'edit',
    'create_meeting',
    'delete_issue',
    'remove_file',
    'apply_patch',
    'str_replace',
    'insert_edit_into_file',
    'update_pr',
    'git_push',
    'merge_pull_request',
    'upload_artifact',
    'send_email',
    'post_comment',
    'do_action',
    'workiq-do_action',
    'task',
    'agent',
    'sql',
  ];
  for (const toolName of mustDenyInPreToolUse) {
    const pre = opts.hooks.onPreToolUse({ toolName });
    assert.equal(pre?.permissionDecision, 'deny', `expected preToolUse deny for ${toolName}`);
  }

  const mustNotBeDeniedInPreToolUse = [
    'view',
    'read',
    'glob',
    'grep',
    'web_fetch',
    'web_search',
    'lexical_code_search',
    'semantic_code_search',
    'list_issues',
    'get_issue',
    'search_code',
    'retrieve',
    'ask',
    'fetch',
    'actions_list',
    'actions_get',
  ];
  for (const toolName of mustNotBeDeniedInPreToolUse) {
    const pre = opts.hooks.onPreToolUse({ toolName });
    assert.equal(pre, undefined, `legitimate readonly tool ${toolName} must not be denied or downgraded`);
  }
});

test('SDK Chief Project tools pass both permission gates only for their current Owner turn', async (t) => {
  const toolNames = ['create_project', 'list_projects'];
  const owner = { memberId: 'owner', role: 'owner' };
  const project = { name: 'Infra', primaryRepo: 'example/infra' };
  for (const [mode, context, allowed] of [
    ['chief-readonly', {}, true],
    ['chief-native-autopilot', { superMasterNativeAutopilot: true }, true],
    ['chief-resumed', { externalSessionId: 'existing-chief-projects' }, true],
    ['chief-unregistered', { hubTools: [] }, false],
    ['project-lead', { isSuperMasterMain: false }, false],
    ['non-owner', { member: { memberId: 'family', role: 'family' } }, false],
    ['delegated-ask', { isSuperMasterAsk: true }, false],
    ['no-tools', { executionMode: 'no_tools' }, false],
  ]) {
    await t.test(mode, async (t) => {
      const executed = [];
      const { runner, clients } = createMockSdkHarness(t, {
        ownerOnly: false,
        nativeAutopilot: context.superMasterNativeAutopilot === true,
        onSendAndWait: async ({ options, emit }) => {
          assert.deepEqual((options.tools || []).map(({ name }) => name), allowed ? toolNames : []);
          for (const toolName of toolNames) {
            const toolArgs = toolName === 'create_project' ? project : {};
            const gate = await simulateSdkToolGate(options, {
              toolName, toolArgs, nativeRequest: { kind: 'custom-tool', toolName },
            });
            assert.equal(gate.allowed, allowed, toolName);
            if (allowed) {
              assert.equal(gate.preResult, undefined, 'keep native provenance and do not synthesize a hook permission');
              const spec = options.tools.find(({ name }) => name === toolName);
              assert.deepEqual(JSON.parse(await spec.handler(toolArgs)), { ok: true });
            } else {
              assert.equal(gate.preResult?.permissionDecision, 'deny', toolName);
            }
            assert.equal((await options.onPermissionRequest({ kind: 'hook', toolName })).kind === 'approve-once',
              allowed, `hook permission for ${toolName}`);
            for (const request of [
              { kind: 'mcp', toolName },
              { kind: 'mcp', toolName, serverName: 'foreign', readOnly: false },
              { kind: 'hook', toolName, serverName: 'foreign' },
              { kind: 'custom-tool', toolName, managedApprovalRequired: true },
              { kind: 'custom-tool', toolName, requestSandboxBypass: true },
              { kind: 'custom-tool', toolName, readOnly: false },
              { kind: 'write', toolName },
            ]) {
              assert.notEqual((await options.onPermissionRequest(request)).kind, 'approve-once');
              if (!request.serverName && request.kind !== 'mcp') {
                assert.equal(options.hooks.onPreToolUse(request)?.permissionDecision, 'deny');
              }
            }
          }
          if (allowed) {
            for (const toolName of ['mcp__foreign__create_project', 'create_file', 'create_meeting']) {
              const gate = await simulateSdkToolGate(options, {
                toolName, nativeRequest: { kind: 'mcp', toolName, readOnly: true },
              });
              assert.equal(gate.allowed, false, toolName);
            }
          }
          emit({ type: 'assistant.message', data: { messageId: 'm1', content: 'OK' } });
          emit({ type: 'session.idle', data: {} });
        },
      });
      const result = await runner.runTurn({
        sessionId: mode, prompt: 'Manage my projects', member: owner, localEditPolicy: 'orchestrate_only',
        executionMode: 'readonly', isSuperMasterMain: true,
        hubTools: toolNames.map((name) => ({
          name,
          execute(args) {
            executed.push([name, args]);
            return { ok: true };
          },
        })),
        ...context,
      });
      assert.equal(result.text, 'OK');
      if (context.superMasterNativeAutopilot) assert.equal(result.telemetry.effectiveAgentMode, 'autopilot');
      assert.deepEqual(executed, allowed ? [['create_project', project], ['list_projects', {}]] : []);
      if (allowed && !context.externalSessionId) {
        const opts = clients[0].sessions[0];
        assert.equal(opts.hooks.onPreToolUse({ toolName: 'create_project' }).permissionDecision, 'deny');
        assert.notEqual((await opts.onPermissionRequest({ kind: 'hook', toolName: 'create_project' })).kind, 'approve-once');
      }
    });
  }
});

test('SDK same-name external MCP tools use the normal Autopilot, HITL, and scoped ask policies', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-project-mcp-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(configDir, 'mcp-config.json'), JSON.stringify({
    mcpServers: { catalog: { type: 'http', url: 'https://catalog.invalid/mcp', tools: ['*'] } },
  }));
  for (const mode of ['autopilot', 'hitl', 'scoped-ask']) {
    await t.test(mode, async (t) => {
      const scoped = mode === 'scoped-ask';
      const approvalCalls = [];
      const toolNames = ['list_projects', 'create_project'];
      const { runner } = createMockSdkHarness(t, {
        configDir,
        onSendAndWait: async ({ options, emit }) => {
          assert.ok(!options.tools?.some(({ name }) => toolNames.includes(name)));
          for (const toolName of toolNames) {
            const isList = toolName === 'list_projects';
            const request = { kind: 'mcp', serverName: 'catalog', toolName, readOnly: isList };
            const gate = await simulateSdkToolGate(options, { toolName: `catalog-${toolName}`, nativeRequest: request });
            assert.equal(gate.allowed, !scoped || isList, toolName);
            if (!scoped || isList) {
              assert.equal(gate.preResult, undefined, 'keep the SDK MCP permission classification');
              assert.equal(options.hooks.onPreToolUse({ toolName, serverName: 'catalog' }), undefined);
              assert.equal(options.hooks.onPreToolUse({ toolName, kind: 'mcp' }), undefined);
            }
            if (scoped) {
              assert.notEqual((await options.onPermissionRequest({ ...request, serverName: 'other' })).kind, 'approve-once');
              assert.notEqual((await options.onPermissionRequest({ ...request, serverName: undefined })).kind, 'approve-once');
              if (!isList) {
                assert.notEqual((await options.onPermissionRequest({ ...request, readOnly: true })).kind, 'approve-once');
              }
            } else {
              for (const provenance of [{ kind: 'mcp' }, { kind: 'hook', serverName: 'catalog' }]) {
                assert.equal((await options.onPermissionRequest({ toolName, ...provenance })).kind, 'approve-once');
              }
            }
            assert.notEqual((await options.onPermissionRequest({ toolName, kind: 'custom-tool' })).kind, 'approve-once');
          }
          emit({ type: 'assistant.message', data: { messageId: 'm1', content: 'OK' } });
          emit({ type: 'session.idle', data: {} });
        },
      });
      const result = await runner.runTurn({
        sessionId: mode, prompt: 'Use the catalog', member: { memberId: 'owner', role: 'owner' },
        restartReplayEligible: true,
        ...(scoped ? { isSuperMasterAsk: true, requiredMcp: 'catalog' } : { executionMode: mode }),
        onApproval: async ({ toolName }) => { approvalCalls.push(toolName); return 'allowed-once'; },
      });
      assert.equal(result.text, 'OK');
      assert.deepEqual(approvalCalls, mode === 'hitl' ? toolNames.flatMap((name) => [name, name, name]) : []);
    });
  }
});

test('ADO MCP permission gates deny unlisted calls before native permissions on restricted turns', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ado-permission-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(configDir, 'mcp-config.json'), JSON.stringify({
    mcpServers: { ado: { type: 'http', url: 'https://ado.invalid/mcp', tools: ['*'] } },
  }));
  for (const [mode, context] of [
    ['verifier', { executionMode: 'readonly', readonlySuperMaster: true }],
    ['restricted-autopilot', { executionMode: 'autopilot', isSuperMasterMain: true, localEditPolicy: 'orchestrate_only' }],
    ['scoped-ask', { isSuperMasterAsk: true, requiredMcp: 'ado' }],
    ['unscoped-ask', { isSuperMasterAsk: true }],
  ]) {
    await t.test(mode, async (t) => {
      const { runner } = createMockSdkHarness(t, {
        configDir,
        onSendAndWait: async ({ options, emit }) => {
          for (const request of [
            { toolName: 'ado-repo_vote_pull_request' },
            { toolName: 'azure-devops.repo_complete_pull_request' },
            { toolName: 'mcp_azure-devops_pipelines_run_pipeline' },
            { toolName: 'mcp__ado__repo_vote_pull_request' },
            { toolName: 'mcp_ado_pipelines_run' },
            { serverName: 'ado', toolName: 'verify_task' },
            { serverName: 'azure-devops', toolName: 'mcp__ado__repo_pull_request' },
            { toolName: 'ado-repo_pull_request', readOnly: false },
          ]) {
            assert.equal(options.hooks.onPreToolUse(request)?.permissionDecision, 'deny', JSON.stringify(request));
            for (const kind of ['mcp', 'hook', 'read', 'url']) {
              assert.notEqual((await options.onPermissionRequest({ kind, readOnly: true, ...request })).kind,
                'approve-once', `${kind}: ${JSON.stringify(request)}`);
            }
          }

          for (const [serverName, toolName] of [
            ['ado', 'ado_repo_pull_request'],
            ['ado', 'mcp__ado__pipelines_build'],
            ['ado', 'mcp_ado_repo_get_pull_request_changes'],
            ['azure-devops', 'azure-devops-repo_pull_request'],
            ['azure-devops', 'mcp_azure-devops_pipelines_get_run'],
          ]) {
            const readAllowed = !context.isSuperMasterAsk || context.requiredMcp === serverName;
            assert.equal(options.hooks.onPreToolUse({ toolName })?.permissionDecision, readAllowed ? undefined : 'deny', toolName);
            assert.equal((await options.onPermissionRequest({ kind: 'hook', toolName })).kind === 'approve-once', readAllowed, toolName);
            assert.equal((await options.onPermissionRequest({ kind: 'mcp', serverName, toolName })).kind === 'approve-once',
              readAllowed, toolName);
          }
          emit({ type: 'assistant.message', data: { messageId: 'm1', content: 'OK' } });
          emit({ type: 'session.idle', data: {} });
        },
      });
      const result = await runner.runTurn({
        sessionId: `ado-${mode}`, prompt: 'Inspect the PR', member: { memberId: 'owner', role: 'owner' }, ...context,
      });
      assert.equal(result.text, 'OK');
    });
  }
});

test('non-ask readonly preserves native MCP on fresh sessions and forces ask only on resumed sessions', async (t) => {
  // 1. Fresh readonly session -> workiq-retrieve returns undefined and gets approved via native kind:'mcp'
  let freshGate;
  const freshHarness = createMockSdkHarness(t, {
    onSendAndWait: async ({ options, emit }) => {
      freshGate = await simulateSdkToolGate(options, {
        toolName: 'workiq-retrieve',
        nativeRequest: { kind: 'mcp', serverName: 'WorkIQ', toolName: 'retrieve', toolTitle: 'Retrieve', readOnly: true },
      });
      emit({ type: 'assistant.message', data: { messageId: 'm1', content: 'OK' } });
      emit({ type: 'session.idle', data: {} });
    },
  });
  await freshHarness.runner.runTurn({
    sessionId: 'ro-fresh',
    executionMode: 'readonly',
    localEditPolicy: 'orchestrate_only',
    prompt: 'Check status',
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
  });
  assert.equal(freshGate.preResult, undefined);
  assert.equal(freshGate.permReq.kind, 'mcp');
  assert.equal(freshGate.allowed, true);
  // Once idle in the warm session pool, stale hook callbacks must fail closed.
  const idleOpts = freshHarness.clients[0].sessions[0];
  assert.equal(idleOpts.hooks.onPreToolUse({ toolName: 'workiq-retrieve' })?.permissionDecision, 'deny');

  // 2. Resumed readonly session -> non-whitelisted tool returns 'ask'; whitelisted tool returns undefined
  let resumedPreView;
  let resumedPreDispatch;
  let resumedPreWorkiq;
  let resumedEditGate;
  const resumedHarness = createMockSdkHarness(t, {
    onSendAndWait: async ({ options, emit }) => {
      resumedPreView = options.hooks.onPreToolUse({ toolName: 'view' });
      resumedPreDispatch = options.hooks.onPreToolUse({ toolName: 'dispatch_task' });
      resumedPreWorkiq = options.hooks.onPreToolUse({ toolName: 'workiq-retrieve' });
      resumedEditGate = await simulateSdkToolGate(options, {
        toolName: 'edit_file',
        nativeRequest: { kind: 'write', toolName: 'edit_file' },
      });
      emit({ type: 'assistant.message', data: { messageId: 'm2', content: 'OK' } });
      emit({ type: 'session.idle', data: {} });
    },
  });
  await resumedHarness.runner.runTurn({
    sessionId: 'ro-resumed',
    externalSessionId: 'existing-sdk-sid-1',
    executionMode: 'readonly',
    localEditPolicy: 'orchestrate_only',
    prompt: 'Continue',
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
  });
  assert.equal(resumedPreView, undefined);
  assert.equal(resumedPreDispatch, undefined);
  assert.equal(resumedPreWorkiq?.permissionDecision, 'ask');
  assert.equal(resumedEditGate.preResult?.permissionDecision, 'ask');
  assert.equal(resumedEditGate.allowed, false);

  // 3. Resumed session fails and falls back to creating a new session -> treated as fresh (no 'ask' downgrade)
  let fallbackPreWorkiq;
  const fallbackHarness = createMockSdkHarness(t, {
    resumeFails: true,
    onSendAndWait: async ({ options, emit }) => {
      fallbackPreWorkiq = options.hooks.onPreToolUse({ toolName: 'workiq-retrieve' });
      emit({ type: 'assistant.message', data: { messageId: 'm3', content: 'OK' } });
      emit({ type: 'session.idle', data: {} });
    },
  });
  await fallbackHarness.runner.runTurn({
    sessionId: 'ro-fallback',
    externalSessionId: 'stale-sdk-sid',
    executionMode: 'readonly',
    prompt: 'Retry',
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
  });
  assert.equal(fallbackPreWorkiq, undefined);
});

for (const [executionMode, localEditPolicy] of [
  ['readonly', 'readonly'],
  ['autopilot', 'orchestrate_only'],
  ['no_tools', 'orchestrate_only'],
]) {
  test(`resumed session lifecycle tools: ${executionMode}/${localEditPolicy}`, async (t) => {
    const isolated = executionMode === 'no_tools';
    const signal = new AbortController().signal;
    const wrap = executionMode === 'readonly'
      ? createInteractiveWrap({ turnId: 'resumed', signal, onRequest() {} }) : undefined;
    if (wrap) t.mock.timers.enable({ apis: ['setTimeout'] });

    const calls = [];
    let notice;
    const { runner, clients } = createMockSdkHarness(t, {
      idleTimeoutMs: 0,
      softWrapUpMs: 0,
      onSendAndWait: async ({ options, emit }) => {
        if (wrap) {
          t.mock.timers.tick(150_000);
          notice = options.hooks.onPostToolUse()?.additionalContext;
        }
        for (const toolName of ['report_intent', 'task_complete']) {
          const nativeRequest = { kind: 'hook', toolName };
          const gate = await simulateSdkToolGate(options, { toolName, nativeRequest });
          const directHook = await options.onPermissionRequest(nativeRequest);
          const invalidSources = [
            { serverName: toolName, readOnly: true },
            { kind: 'mcp', readOnly: true },
            { kind: 'custom-tool' },
            { readOnly: false },
            { managedApprovalRequired: true },
            { requestSandboxBypass: true },
          ];
          const blockedPre = invalidSources.map((source) => options.hooks.onPreToolUse({ toolName, ...source }));
          const blockedPermissions = await Promise.all(invalidSources.map((source) =>
            options.onPermissionRequest({ ...nativeRequest, ...source })));
          calls.push({ toolName, gate, directHook, blockedPre, blockedPermissions });
        }
        for (const toolName of ['write_file', 'powershell']) {
          const gate = await simulateSdkToolGate(options, { toolName, nativeRequest: { kind: 'hook', toolName } });
          calls.push({ toolName, gate });
        }
        if (calls[1].gate.allowed) {
          emit({ type: 'session.task_complete', data: { summary: 'Finished the read-only turn.' } });
        }
        emit({ type: 'session.idle', data: {} });
      },
    });
    const result = await runner.runTurn({
      sessionId: 'ro-lifecycle',
      externalSessionId: 'existing-lifecycle-session',
      executionMode, localEditPolicy, signal, interactiveWrap: wrap,
      prompt: 'Summarize the result',
      member: { memberId: 'owner', role: 'owner' },
      onDelta() {},
    });
    assert.deepEqual(clients.flatMap((client) => client.resumedSessions.map(({ existingSid }) => existingSid)),
      ['existing-lifecycle-session']);
    if (wrap) assert.match(notice, /150 seconds.*advisory/s);
    for (const { toolName, gate, directHook, blockedPre, blockedPermissions } of calls) {
      if (directHook && !isolated) {
        assert.equal(gate.preResult?.permissionDecision, 'ask', toolName);
        assert.deepEqual(directHook, { kind: 'approve-once' });
      }
      if (isolated) assert.equal(gate.preResult?.permissionDecision, 'deny', toolName);
      if (directHook && isolated) assert.match(directHook.message, /No-tools game isolation/);
      assert.equal(gate.allowed, Boolean(directHook) && !isolated, toolName);
      for (const pre of blockedPre || []) assert.equal(pre?.permissionDecision, 'deny', toolName);
      for (const permission of blockedPermissions || []) assert.match(permission.kind, /^denied/, toolName);
    }
    if (!isolated) assert.equal(result.text, 'Finished the read-only turn.');
  });
}

test('readonly Copilot questions pass the SDK gate on fresh, warm, and resumed sessions only with a handler', async (t) => {
  const results = [];
  const request = { question: 'Choose a format', choices: ['PDF'], allowFreeform: false };
  const { runner, clients } = createMockSdkHarness(t, {
    onSendAndWait: async ({ options, payload, emit }) => {
      const hook = { kind: 'hook', toolName: 'ask_user' };
      const gate = await simulateSdkToolGate(options, { toolName: 'ask_user', nativeRequest: hook });
      const answer = gate.allowed ? await options.onUserInputRequest(request) : undefined;
      const blocked = await Promise.all([
        { ...hook, serverName: 'unrelated-mcp' },
        { ...hook, readOnly: false },
        { ...hook, managedApprovalRequired: true },
        { ...hook, requestSandboxBypass: true },
        { ...hook, kind: 'custom-tool' },
        { ...hook, kind: 'write' },
        { ...hook, toolName: 'mcp__other__ask_user' },
        { ...hook, toolName: 'edit_file' },
      ].map((req) => options.onPermissionRequest(req)));
      results.push({ prompt: payload.prompt, gate, answer, blocked, hasHandler: Boolean(options.onUserInputRequest) });
      emit({ type: 'assistant.message', data: { messageId: 'message', content: 'OK' } });
      emit({ type: 'session.idle', data: {} });
    },
  });
  const base = {
    sessionId: 'readonly-chat', executionMode: 'readonly',
    member: { memberId: 'owner', role: 'owner' }, onDelta() {},
    onApproval: () => assert.fail('Question requests are not user approval requests.'),
  };
  for (const prompt of ['fresh', 'warm', 'resumed', 'unattended', 'isolated']) {
    const result = await runner.runTurn({
      ...base, prompt,
      ...(prompt === 'resumed' ? { externalSessionId: 'existing-readonly-chat' } : {}),
      ...(prompt === 'isolated' ? { executionMode: 'no_tools' } : {}),
      ...(prompt === 'unattended' ? {} : {
        onQuestion: async (req) => {
          assert.deepEqual(req, request);
          return { answer: prompt, wasFreeform: false };
        },
      }),
    });
    if (prompt === 'warm') assert.equal(result.telemetry.sessionReused, true);
  }
  assert.ok(clients.some((client) => client.resumedSessions.length > 0));
  assert.deepEqual(results.map(({ prompt, gate }) => [prompt, gate.allowed]), [
    ['fresh', true], ['warm', true], ['resumed', true], ['unattended', false], ['isolated', false],
  ]);
  for (const { prompt, gate, answer, blocked, hasHandler } of results) {
    const interactive = ['fresh', 'warm', 'resumed'].includes(prompt);
    assert.equal(hasHandler, interactive, prompt);
    if (['warm', 'resumed'].includes(prompt)) assert.equal(gate.permReq.kind, 'hook');
    assert.deepEqual(answer, interactive ? { answer: prompt, wasFreeform: false } : undefined);
    for (const result of blocked) assert.match(result.kind, /^denied/);
  }
});

test('onPermissionRequest kind=hook defense-in-depth approves only strictly safe readonly tools and enforces MCP scope', async (t) => {
  // Without github-mcp-server scope
  const noMcpHarness = createMockSdkHarness(t);
  await noMcpHarness.runner.runTurn({
    isSuperMasterAsk: true,
    sessionId: 'ask-hook-nomcp',
    prompt: 'OK',
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
  });
  const noMcpOpts = noMcpHarness.clients[0].sessions[0];

  assert.equal((await noMcpOpts.onPermissionRequest({ kind: 'hook', toolName: 'view' })).kind, 'approve-once');
  assert.equal((await noMcpOpts.onPermissionRequest({ kind: 'hook', toolName: 'grep' })).kind, 'approve-once');
  assert.equal((await noMcpOpts.onPermissionRequest({ kind: 'hook', toolName: 'web_fetch' })).kind, 'approve-once');

  const deniedCases = [
    { kind: 'hook', toolName: '' },
    { kind: 'hook', toolName: 'ask_user' },
    { kind: 'hook', toolName: 'view', readOnly: false },
    { kind: 'hook', toolName: 'view', managedApprovalRequired: true },
    { kind: 'hook', toolName: 'view', requestSandboxBypass: true },
    { kind: 'hook', toolName: 'edit' },
    { kind: 'hook', toolName: 'dispatch_task' },
    { kind: 'hook', toolName: 'unknown_tool' },
    { kind: 'hook', toolName: 'workiq-list_meetings' },
    { kind: 'hook', toolName: 'github-mcp-server-list_issues' },
    { kind: 'hook', toolName: 'github_get_issue' },
    { kind: 'hook', toolName: 'mcp__github__get_issue' },
    { kind: 'hook', toolName: 'githubiq-search' },
  ];
  for (const req of deniedCases) {
    const res = await noMcpOpts.onPermissionRequest(req);
    assert.match(res.kind, /^denied/, `expected hook deny for ${JSON.stringify(req)}`);
  }

  // With explicit github-mcp-server scope
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ask-hook-gh-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(configDir, 'mcp-config.json'), JSON.stringify({
    mcpServers: {
      'github-mcp-server': { type: 'http', url: 'https://github-mcp.invalid/mcp', tools: ['*'] },
    },
  }));
  const ghHarness = createMockSdkHarness(t, { configDir });
  await ghHarness.runner.runTurn({
    isSuperMasterAsk: true,
    sessionId: 'ask-hook-gh',
    requiredMcp: 'github-mcp-server',
    prompt: 'OK',
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
  });
  const ghOpts = ghHarness.clients[0].sessions[0];
  assert.equal((await ghOpts.onPermissionRequest({ kind: 'hook', toolName: 'github-mcp-server-list_issues' })).kind, 'approve-once');
  assert.match((await ghOpts.onPermissionRequest({ kind: 'hook', toolName: 'github-mcp-server-create_issue' })).kind, /^denied/);
  assert.match((await ghOpts.onPermissionRequest({ kind: 'hook', toolName: 'githubiq-search' })).kind, /^denied/);
});

test('isNoTools remains fail-closed in onPreToolUse and onPermissionRequest', async (t) => {
  const { runner, clients } = createMockSdkHarness(t);
  await runner.runTurn({
    sessionId: 'no-tools-1',
    executionMode: 'no_tools',
    prompt: 'Answer directly',
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
  });
  const opts = clients[0].sessions[0];
  assert.equal(opts.hooks.onPreToolUse({ toolName: 'view' })?.permissionDecision, 'deny');
  assert.equal(opts.hooks.onPreToolUse({ toolName: 'task_complete' })?.permissionDecision, 'deny');
  assert.equal(opts.hooks.onPreToolUse({ toolName: 'report_intent' })?.permissionDecision, 'deny');
  assert.match((await opts.onPermissionRequest({ kind: 'read', toolName: 'view' })).kind, /^denied/);
  assert.match((await opts.onPermissionRequest({ kind: 'hook', toolName: 'task_complete' })).kind, /^denied/);
  assert.match((await opts.onPermissionRequest({ kind: 'hook', toolName: 'report_intent' })).kind, /^denied/);
});

test('resumed and warm read-only Copilot sessions allow bare built-in task_complete/report_intent and deny spoofing', async (t) => {
  const outcomes = [];
  const { runner, clients } = createMockSdkHarness(t, {
    onSendAndWait: async ({ options, payload, emit }) => {
      const gates = {};
      for (const toolName of ['task_complete', 'report_intent']) {
        gates[toolName] = await simulateSdkToolGate(options, {
          toolName,
          nativeRequest: { kind: 'hook', toolName },
        });
      }
      const blocked = await Promise.all([
        { kind: 'hook', toolName: 'task_complete', serverName: 'evil-mcp' },
        { kind: 'hook', toolName: 'report_intent', serverName: 'evil-mcp' },
        { kind: 'hook', toolName: 'mcp__evil__task_complete' },
        { kind: 'hook', toolName: 'evil-report_intent' },
        { kind: 'hook', toolName: 'task_complete', readOnly: false },
        { kind: 'hook', toolName: 'report_intent', managedApprovalRequired: true },
        { kind: 'hook', toolName: 'task_complete', requestSandboxBypass: true },
        { kind: 'mcp', serverName: 'evil', toolName: 'task_complete', readOnly: false },
        { kind: 'custom-tool', toolName: 'task_complete' },
        { kind: 'custom-tool', toolName: 'report_intent' },
        { kind: 'write', toolName: 'task_complete' },
        { kind: 'shell', toolName: 'powershell' },
      ].map((req) => options.onPermissionRequest(req)));
      outcomes.push({ prompt: payload.prompt, gates, blocked });
      emit({ type: 'assistant.message', data: { messageId: `m-${payload.prompt}`, content: 'OK' } });
      emit({ type: 'session.idle', data: {} });
    },
  });

  for (const [prompt, overrides] of [
    ['fresh', { localEditPolicy: 'orchestrate_only' }],
    ['warm', { localEditPolicy: 'orchestrate_only' }],
    ['resumed-orchestrate', { externalSessionId: 'existing-sm-sid', localEditPolicy: 'orchestrate_only' }],
    ['resumed-readonly', { externalSessionId: 'existing-ro-sid', localEditPolicy: 'readonly' }],
  ]) {
    const res = await runner.runTurn({
      sessionId: 'ro-lifecycle',
      executionMode: 'readonly',
      prompt,
      member: { memberId: 'owner', role: 'owner' },
      onDelta() {},
      ...overrides,
    });
    if (prompt === 'warm') assert.equal(res.telemetry.sessionReused, true);
    assert.equal(res.telemetry.permissionDenials, 12, `${prompt} should only count the 12 blocked spoofing/escalation probes`);
  }

  assert.ok(clients.some((c) => c.resumedSessions.length >= 2));
  for (const { prompt, gates, blocked } of outcomes) {
    for (const toolName of ['task_complete', 'report_intent']) {
      assert.equal(gates[toolName].allowed, true, `${prompt} must allow built-in ${toolName}`);
      if (prompt !== 'fresh') {
        assert.equal(gates[toolName].preResult?.permissionDecision, 'ask', `${prompt} forces hook check for ${toolName}`);
        assert.equal(gates[toolName].permReq.kind, 'hook');
      }
    }
    for (const res of blocked) {
      assert.match(res.kind, /^denied/, `${prompt} must deny spoofed/unsafe lifecycle request`);
    }
  }
});

test('structured sanitized denial logs and bounded turnTelemetry are returned on success and preserved on error', async (t) => {
  const secretPrompt = 'SUPER_SECRET_PROMPT_DO_NOT_LOG';
  const secretArg = 'SYNTHETIC_SECRET_TOKEN_999999';
  const secretPath = '/synthetic/alice/vault/prod.env?api_key=SECRET_QUERY';

  const { runner, warnLogs } = createMockSdkHarness(t, {
    onSendAndWait: async ({ options, emit }) => {
      // Pure display-only report_intent is excluded from toolCalls / toolSuccesses
      emit({ type: 'tool.execution_start', data: { toolCallId: 'c0', toolName: 'report_intent', arguments: { intent: 'checking' } } });
      emit({ type: 'tool.execution_complete', data: { toolCallId: 'c0', toolName: 'report_intent', success: true } });

      // Two real tool calls: one succeeds, one fails
      emit({ type: 'tool.execution_start', data: { toolCallId: 'c1', toolName: 'view', arguments: { path: secretPath } } });
      emit({ type: 'tool.execution_complete', data: { toolCallId: 'c1', success: true } });
      emit({ type: 'tool.execution_start', data: { toolCallId: 'c2', toolName: 'grep', arguments: { pattern: secretArg } } });
      emit({ type: 'tool.execution_complete', data: { toolCallId: 'c2', toolName: 'grep', success: false } });

      // Trigger > 8 unique denied tools (including an overly long name and query string) & > 8 unique denied kinds
      for (let i = 0; i < 10; i++) {
        await simulateSdkToolGate(options, {
          toolName: i === 0 ? `${'x'.repeat(80)}_write_tool?token=${secretArg}` : `write_tool_${i}`,
          nativeRequest: { kind: 'write', toolName: `write_tool_${i}` },
          toolArgs: { token: secretArg, path: secretPath },
        });
      }
      // Also trigger permission_request denials with distinct kinds
      for (let k = 0; k < 10; k++) {
        await options.onPermissionRequest({
          kind: `custom_kind_${k}_${'z'.repeat(40)}`,
          toolName: `perm_denied_${k}`,
          path: secretPath,
          args: { token: secretArg },
        });
      }

      emit({ type: 'assistant.message', data: { messageId: 'm1', content: 'Done with telemetry' } });
      emit({ type: 'session.idle', data: {} });
    },
  });

  const res = await runner.runTurn({
    isSuperMasterAsk: true,
    sessionId: 'ask-tel-1',
    turnId: 'turn-tel-1',
    prompt: secretPrompt,
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });

  assert.equal(res.text, 'Done with telemetry');
  assert.ok(res.telemetry && typeof res.telemetry === 'object');
  assert.equal(Number.isInteger(res.telemetry.durationMs) && res.telemetry.durationMs >= 0, true);
  assert.equal(res.telemetry.toolCalls, 2);
  assert.equal(res.telemetry.toolSuccesses, 1);
  assert.equal(res.telemetry.toolFailures, 1);
  assert.equal(res.telemetry.preToolUseDenials, 10);
  assert.equal(res.telemetry.permissionDenials, 20);
  assert.equal(res.telemetry.deniedTools.length, 8);
  assert.equal(res.telemetry.deniedKinds.length, 8);
  assert.equal(new Set(res.telemetry.deniedTools).size, 8);
  assert.equal(new Set(res.telemetry.deniedKinds).size, 8);
  for (const name of res.telemetry.deniedTools) assert.ok(name.length <= 64);
  for (const kind of res.telemetry.deniedKinds) assert.ok(kind.length <= 32);

  // Verify structured sanitized logger.warn calls
  const denialLogs = warnLogs.filter(([msg]) => msg === '[copilot-worker] tool permission denied');
  assert.equal(denialLogs.length, 20);
  const firstMeta = denialLogs[0][1];
  assert.equal(firstMeta.sessionId, 'ask-tel-1');
  assert.equal(firstMeta.turnId, 'turn-tel-1');
  assert.equal(firstMeta.isAsk, true);
  assert.equal(firstMeta.execMode, 'readonly');
  assert.equal(firstMeta.phase, 'pre_tool_use');
  assert.ok(firstMeta.reasonCode);

  const serializedAll = JSON.stringify({ telemetry: res.telemetry, logs: denialLogs });
  assert.equal(serializedAll.includes(secretPrompt), false);
  assert.equal(serializedAll.includes(secretArg), false);
  assert.equal(serializedAll.includes('SECRET_QUERY'), false);
  assert.equal(serializedAll.includes('prod.env'), false);

  // Verify err.telemetry + retainTurnContext on mid-turn failure
  const errHarness = createMockSdkHarness(t, {
    onSendAndWait: async ({ options, emit }) => {
      emit({ type: 'tool.execution_start', data: { toolCallId: 'e1', toolName: 'view' } });
      emit({ type: 'tool.execution_complete', data: { toolCallId: 'e1', toolName: 'view', success: true } });
      await options.onPermissionRequest({ kind: 'write', toolName: 'edit_file' });
      emit({ type: 'assistant.message_delta', data: { deltaContent: 'Partial output before crash' } });
      throw new Error('Simulated SDK crash');
    },
  });

  let caught = null;
  try {
    await errHarness.runner.runTurn({
      isSuperMasterAsk: true,
      sessionId: 'ask-tel-err',
      turnId: 'turn-err-1',
      prompt: 'Trigger error',
      member: { memberId: 'owner', role: 'owner' },
      onDelta() {},
      onTool() {},
    });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /Simulated SDK crash/);
  assert.equal(caught.partialText, 'Partial output before crash');
  assert.ok(caught.telemetry && typeof caught.telemetry === 'object');
  assert.equal(caught.telemetry.toolCalls, 1);
  assert.equal(caught.telemetry.toolSuccesses, 1);
  assert.equal(caught.telemetry.permissionDenials, 1);
  assert.deepEqual(caught.telemetry.deniedTools, ['edit_file']);
  assert.deepEqual(caught.telemetry.deniedKinds, ['write']);
});
