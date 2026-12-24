import assert from 'node:assert/strict';
import test from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { buildHandoffToChiefTool, buildReadSessionReferenceTool } from '../../shared/bridge/chief-handoff.mjs';
import { isToolAllowedUnderLocalEditPolicy } from '../../shared/policy.mjs';

test('handoff_to_chief is allowed as a registered hub tool under readonly policy without external MCP spoofing', () => {
  assert.equal(isToolAllowedUnderLocalEditPolicy('handoff_to_chief', 'readonly', { kind: 'custom-tool' }), true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('handoff_to_chief', 'readonly', { serverName: 'untrusted' }), false);
});

test('handoff_to_chief forwards readonly queries directly without approval prompt', async () => {
  const apiCalls = [];
  let approvalCalls = 0;
  const bridge = {
    async requestWebApproval() { approvalCalls += 1; return 'allowed-once'; },
    async _hubApiRequest(method, url, body) {
      apiCalls.push({ method, url, body });
      return { ok: true, httpStatus: 202, data: { chiefSessionId: 's_chief', turnId: 't_c1', queued: false } };
    },
  };
  const tool = buildHandoffToChiefTool(bridge, {
    sessionId: 's_1', turnId: 't_1', executionMode: 'readonly',
  });
  const res = await tool.execute({
    summary: 'Check fleet status',
    prompt: 'Which hosts are online?',
    scope: 'readonly',
  });
  assert.equal(res.ok, true);
  assert.equal(approvalCalls, 0);
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].url, '/api/super-master/handoff');
  assert.equal(apiCalls[0].body.scope, 'readonly');
  assert.equal(apiCalls[0].body.userApproved, false);
});

test('handoff_to_chief forces explicit user approval for action scope even in autopilot mode and blocks action in readonly sessions', async () => {
  const apiCalls = [];
  const approvalArgs = [];
  const bridge = {
    async requestWebApproval(args) {
      approvalArgs.push(args);
      return args.summary.includes('reject-me') ? 'rejected' : 'allowed-once';
    },
    async _hubApiRequest(method, url, body) {
      apiCalls.push({ method, url, body });
      return { ok: true, httpStatus: 202, data: { chiefSessionId: 's_chief', turnId: 't_c2', queued: true } };
    },
  };

  const readonlyTool = buildHandoffToChiefTool(bridge, { sessionId: 's_1', turnId: 't_1', executionMode: 'readonly' });
  const blocked = await readonlyTool.execute({ summary: 'Sync', prompt: 'Write files', scope: 'action' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'READONLY_SESSION_ACTION_BLOCKED');
  assert.equal(approvalArgs.length, 0);

  const autopilotTool = buildHandoffToChiefTool(bridge, { sessionId: 's_1', turnId: 't_2', executionMode: 'autopilot' });
  const rejected = await autopilotTool.execute({ summary: 'reject-me', prompt: 'Do risky op', scope: 'action' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.approved, false);
  assert.equal(approvalArgs[0].forcePrompt, true);
  assert.equal(apiCalls.length, 0);

  const approved = await autopilotTool.execute({ summary: 'Sync PR #62', prompt: 'Sync practices', scope: 'action' });
  assert.equal(approved.ok, true);
  assert.equal(approved.queued, true);
  assert.equal(approvalArgs[1].forcePrompt, true);
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].body.userApproved, true);
});

test('read_session_reference is allowlisted under readonly policy and delegates to bridge.readSessionReference', async () => {
  assert.equal(isToolAllowedUnderLocalEditPolicy('read_session_reference', 'readonly', { kind: 'custom-tool' }), true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('read_session_reference', 'readonly', { serverName: 'untrusted' }), false);

  const calls = [];
  const toolEvents = [];
  const bridge = {
    async readSessionReference(opts) {
      calls.push(opts);
      return { ok: true, mode: 'messages_index', refSessionId: opts.refSessionId, messages: [] };
    },
  };
  const tool = buildReadSessionReferenceTool(bridge, {
    sessionId: 's_current',
    onTool: (label) => toolEvents.push(label),
  });
  assert.equal(tool.name, 'read_session_reference');

  const dirRes = await tool.execute({});
  assert.equal(dirRes.ok, true);
  assert.deepEqual(calls[0], {
    sessionId: 's_current',
    refSessionId: '',
    messageId: '',
    offset: 0,
    limit: '',
  });
  assert.ok(toolEvents[0].includes('目录'));

  const msgRes = await tool.execute({ refSessionId: 's_other', messageId: 'm_1', offset: 1024, limit: 4096 });
  assert.equal(msgRes.ok, true);
  assert.deepEqual(calls[1], {
    sessionId: 's_current',
    refSessionId: 's_other',
    messageId: 'm_1',
    offset: 1024,
    limit: 4096,
  });
  assert.ok(toolEvents[1].includes('s_other'));
});

test('WebAgentHubBridge exposes read_session_reference to trusted interactive ordinary direct chats (including Pure Relay) but not no_tools', async (t) => {
  const capturedTools = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'h_local',
    hostToken: 'tok_local',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{"ok":true}' }),
    runner: {
      async runTurn(opts) {
        capturedTools.push((opts.hubTools || []).map((t) => t.name));
        return { text: 'ok', nativeSessionId: 'ns_1' };
      },
    },
  });
  t.after(() => bridge.stop());

  const dispatchTurn = async (sessionId, turnId, payload) => {
    await bridge.handleEnvelope({
      v: '1.0',
      type: 'turn.start',
      hostId: 'h_local',
      sessionId,
      turnId,
      payload: {
        foregroundInteractive: true,
        workspacePath: process.cwd(),
        member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
        ...payload,
      },
    }, { fromHub: true });
  };

  // Normal interactive direct chat: gets get_host_telemetry, handoff_to_chief, and read_session_reference
  await dispatchTurn('s_direct_1', 't_direct_1', { prompt: 'Take over s_old', executionMode: 'autopilot' });
  assert.deepEqual(capturedTools[0].sort(), ['get_host_telemetry', 'handoff_to_chief', 'read_session_reference']);

  // Pure Relay interactive direct chat: gets get_host_telemetry and read_session_reference (no handoff_to_chief)
  await dispatchTurn('s_relay_1', 't_relay_1', { prompt: 'Take over s_old', executionMode: 'autopilot', relayOnly: true });
  assert.deepEqual(capturedTools[1].sort(), ['get_host_telemetry', 'read_session_reference']);

  // no_tools mode: neither hub tool is exposed
  await dispatchTurn('s_notools_1', 't_notools_1', { prompt: 'Just answer', executionMode: 'no_tools' });
  assert.deepEqual(capturedTools[2], []);
});
