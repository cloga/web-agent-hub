import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { buildOrdinaryDirectChatTools } from '../../shared/bridge/chief-handoff.mjs';
import { buildBackgroundResearchTool } from '../../shared/bridge/voice-background-research.mjs';
import {
  READONLY_CHIEF_TOOLS,
  SUPER_MASTER_HUB_ORCHESTRATION_TOOLS,
  isToolAllowedUnderLocalEditPolicy,
} from '../../shared/policy.mjs';
import { createCopilotRunner } from '../src/runner.mjs';

test('start_background_research validates input, posts payload, and handles 202 / error responses', async () => {
  const calls = [];
  const toolNotices = [];
  const bridge = {
    async _hubApiRequest(method, reqPath, body, opts) {
      calls.push({ method, reqPath, body, opts });
      if (body.summary === 'fail-case') {
        return { ok: false, httpStatus: 429, data: { code: 'RATE_LIMITED', error: 'too many runs' } };
      }
      return {
        ok: true,
        httpStatus: 202,
        data: {
          ok: true,
          runId: 'vbr_abc123',
          targetHostId: body.targetHostId || 'h_current',
          model: body.model || 'claude-opus-4.6',
          reasoningEffort: body.reasoningEffort,
          deadlineAt: '2027-01-02T10:07:00.000Z',
        },
      };
    },
  };

  const missingSessionTool = buildBackgroundResearchTool(bridge, { sessionId: '' });
  const noSid = await missingSessionTool.execute({ summary: 's', question: 'q' });
  assert.equal(noSid.ok, false);
  assert.equal(noSid.code, 'SESSION_ID_REQUIRED');

  const tool = buildOrdinaryDirectChatTools(bridge, {
    sessionId: 's_voice_1',
    isVoiceTurn: true,
    onTool: (label) => toolNotices.push(label),
  }).find((item) => item.name === 'start_background_research');

  const emptySummary = await tool.execute({ summary: '   ', question: 'why did it fail?' });
  assert.equal(emptySummary.ok, false);
  assert.equal(emptySummary.code, 'INVALID_SUMMARY');

  const emptyQuestion = await tool.execute({ summary: 'check logs', question: '' });
  assert.equal(emptyQuestion.ok, false);
  assert.equal(emptyQuestion.code, 'INVALID_QUESTION');

  const okRes = await tool.execute({
    summary: 'Investigate gateway reconnect loop',
    question: 'Check recent stackchan-gateway logs and code for reconnect spikes.',
    reasoningEffort: 'xhigh',
    model: 'gpt-5.4',
    targetHostId: 'home-copilot',
    timeoutSeconds: 150,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.runId, 'vbr_abc123');
  assert.equal(okRes.targetHostId, 'home-copilot');
  assert.equal(okRes.model, 'gpt-5.4');
  assert.equal(okRes.reasoningEffort, 'xhigh');
  assert.equal(okRes.status, 'running');
  assert.equal(okRes.doNotRetry, true);
  assert.match(okRes.message, /查好后我会主动告诉你.*立即结束本轮/);
  assert.doesNotMatch(okRes.message, /Chief|turnId|vbr_abc123|追问|稍后再问/);
  assert.equal(toolNotices.length, 1);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].reqPath, '/api/sessions/s_voice_1/background-research');
  assert.deepEqual(calls[0].body, {
    summary: 'Investigate gateway reconnect loop',
    question: 'Check recent stackchan-gateway logs and code for reconnect spikes.',
    reasoningEffort: 'xhigh',
    model: 'gpt-5.4',
    targetHostId: 'home-copilot',
    timeoutSeconds: 150,
  });

  const errRes = await tool.execute({ summary: 'fail-case', question: 'trigger error' });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.httpStatus, 429);
  assert.equal(errRes.code, 'RATE_LIMITED');
  assert.doesNotMatch(errRes.message || '', /主动告诉你/);
  const web = await buildBackgroundResearchTool(bridge, { sessionId: 's_web' }).execute({ summary: 'Check', question: 'Status?' });
  assert.doesNotMatch(web.message, /主动告诉你/);

  assert.equal(READONLY_CHIEF_TOOLS.has('start_background_research'), true);
  assert.equal(SUPER_MASTER_HUB_ORCHESTRATION_TOOLS.has('start_background_research'), true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('start_background_research', 'readonly'), true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('start_background_research', 'readonly', { serverName: 'ext' }), false);
});

test('_handleSuperMasterAsk handles vbr_ voice_background_research with full readonly tools, skills, MCP, and 180s budget', async (t) => {
  const runTurnCalls = [];
  const postedReplies = [];
  const bridge = new WebAgentHubBridge({
    workspacesMap: { owner: process.cwd() },
    hubUrl: 'https://hub.example',
    hostId: 'h_local',
    hostToken: 'tok_local',
    fetchImpl: async (url, init) => {
      postedReplies.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{"ok":true}' };
    },
    runner: {
      async runTurn(opts) {
        runTurnCalls.push(opts);
        return { text: 'root cause found', telemetry: { durationMs: 420 } };
      },
    },
  });
  t.after(() => bridge.stop());

  const deadlineAt = new Date(Date.now() + 170_000).toISOString();
  await bridge._handleSuperMasterAsk({
    v: '1.0',
    type: 'super_master.ask',
    hostId: 'h_local',
    payload: {
      runId: 'vbr_deep_001',
      purpose: 'voice_background_research',
      boundedAsk: true,
      allowReadonlyDiagnostics: true,
      allowWrite: false,
      timeoutMs: 170_000,
      deadlineAt,
      superMasterSessionId: 's_voice_origin',
      model: 'claude-opus-4.6',
      reasoningEffort: 'high',
      prompt: 'Trace why reconnect spiked.',
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    },
  });

  assert.equal(runTurnCalls.length, 1);
  const call = runTurnCalls[0];
  assert.equal(call.isSuperMasterAsk, true);
  assert.equal(call.isBackgroundResearch, true);
  assert.equal(call.executionMode, 'readonly');
  assert.equal(call.autoApprove, false);
  assert.equal(call.disableSkills, false);
  assert.equal(call.disableMcp, false);
  assert.equal(call.model, 'claude-opus-4.6');
  assert.equal(call.reasoningEffort, 'high');
  const toolNames = (call.hubTools || []).map((spec) => spec.name);
  assert.ok(toolNames.includes('inspect_host_readonly'));
  assert.ok(toolNames.includes('git_readonly'));
  assert.ok(toolNames.includes('get_quick_summary'));
  assert.ok(postedReplies.some((r) => String(r.url).includes('/api/super-master/runs/vbr_deep_001/reply') && r.body?.status === 'ok'));
});

test('Copilot runner honors isBackgroundResearch=true by enabling skills & MCP while enforcing readonly policy', async (t) => {
  const skillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbr-skill-'));
  t.after(() => fs.rmSync(skillDir, { recursive: true, force: true }));

  const clients = [];
  let preToolDecisions = {};
  let permDecisions = {};
  class FakeClient {
    constructor(options) {
      this.options = options;
      this.sessions = [];
      clients.push(this);
    }
    async start() {}
    async stop() {}
    async forceStop() {}
    async createSession(options) {
      this.sessions.push(options);
      const onPreToolUse = options.hooks?.onPreToolUse;
      const onPermissionRequest = options.onPermissionRequest;
      return {
        sessionId: 'sdk-vbr-1',
        on() { return () => {}; },
        abort: async () => {},
        disconnect: async () => {},
        sendAndWait: async () => {
          preToolDecisions = {
            powershell: await onPreToolUse?.({ toolName: 'powershell', kind: 'hook' }),
            edit: await onPreToolUse?.({ toolName: 'edit', kind: 'hook' }),
            quickSummary: await onPreToolUse?.({ toolName: 'get_quick_summary', kind: 'custom-tool' }),
            diag: await onPreToolUse?.({ toolName: 'inspect_host_readonly', kind: 'custom-tool' }),
            dispatch: await onPreToolUse?.({ toolName: 'dispatch_task', kind: 'custom-tool' }),
          };
          permDecisions = {
            powershell: await onPermissionRequest?.({ kind: 'shell', toolName: 'powershell' }),
            githubRead: await onPermissionRequest?.({ kind: 'mcp', serverName: 'github-mcp-server', toolName: 'get_file_contents' }),
            quickSummary: await onPermissionRequest?.({ kind: 'custom-tool', toolName: 'get_quick_summary' }),
          };
        },
        rpc: { mcp: { listTools: async () => ({ tools: [] }), listConfigured: async () => ({ servers: [] }) } },
      };
    }
  }

  const runner = createCopilotRunner({
    copilotBin: 'copilot',
    engine: 'sdk',
    disableBuiltinMcps: false,
    sessionMapPath: '',
    skillDirectories: [skillDir],
    sdkLoader: async () => ({ CopilotClient: FakeClient }),
  });
  t.after(() => runner.stop());

  await runner.runTurn({
    isSuperMasterAsk: true,
    isBackgroundResearch: true,
    disableSkills: false,
    disableMcp: false,
    allowReadonlyDiagnostics: true,
    executionMode: 'readonly',
    autoApprove: false,
    sessionId: 'ask-vbr-1',
    prompt: 'Investigate',
    member: { memberId: 'owner', role: 'owner' },
    hubTools: [
      { name: 'inspect_host_readonly', description: 'diag', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true }) },
      { name: 'get_quick_summary', description: 'summary', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true }) },
      { name: 'dispatch_task', description: 'dispatch', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true }) },
    ],
    onDelta() {},
  });

  assert.equal(clients.length, 1);
  assert.equal(clients[0].options.cliArgs.includes('--disable-builtin-mcps'), false);
  const sessionOpts = clients[0].sessions[0];
  assert.deepEqual(sessionOpts.skillDirectories, [skillDir]);
  const registeredToolNames = (sessionOpts.tools || []).map((spec) => spec.name).sort();
  assert.deepEqual(registeredToolNames, ['get_quick_summary', 'inspect_host_readonly']);

  assert.equal(preToolDecisions.powershell?.permissionDecision, 'deny');
  assert.equal(preToolDecisions.edit?.permissionDecision, 'deny');
  assert.equal(preToolDecisions.dispatch?.permissionDecision, 'deny');
  assert.equal(preToolDecisions.quickSummary, undefined);
  assert.equal(preToolDecisions.diag, undefined);

  assert.equal(permDecisions.powershell?.kind, 'denied-by-permission-request-hook');
  assert.equal(permDecisions.githubRead?.kind, 'approve-once');
  assert.equal(permDecisions.quickSummary?.kind, 'approve-once');
});
