import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { buildReadHostActionResultTool, buildRunHostActionTool } from '../../shared/bridge/host-action.mjs';
import { buildOrdinaryDirectChatTools } from '../../shared/bridge/chief-handoff.mjs';
import { classifyL3ToolApproval } from '../../shared/l3ToolRisk.mjs';
import { isToolAllowedUnderLocalEditPolicy } from '../../shared/policy.mjs';

test('run_host_action policy classification & ordinary direct chat tool exposure (#1234)', () => {
  assert.equal(classifyL3ToolApproval({ toolName: 'run_host_action', summary: 'Run ops on dell-7400' }).isL3, true);
  assert.equal(classifyL3ToolApproval({ toolName: 'run_host_action' }).category, 'host_action');
  assert.equal(isToolAllowedUnderLocalEditPolicy('run_host_action', 'readonly', { kind: 'custom-tool' }), false);
  assert.equal(isToolAllowedUnderLocalEditPolicy('read_host_action_result', 'readonly', { kind: 'custom-tool' }), true);

  const fakeBridge = { _hubApiRequest: async () => ({ ok: true, data: {} }) };
  const tools = buildOrdinaryDirectChatTools(fakeBridge, { sessionId: 's_1', turnId: 't_1', executionMode: 'autopilot' });
  const names = tools.map((t) => t.name);
  assert.ok(names.includes('run_host_action'));
  assert.ok(names.includes('read_host_action_result'));
  assert.ok(names.includes('ask_host_readonly'));
  assert.ok(names.includes('handoff_to_chief'));
});

test('run_host_action blocks readonly mode, returns inline completion, handles rejection, and detaches on timeout (#1234)', async () => {
  // 1. Readonly session blocked before touching Hub
  let called = 0;
  const roTool = buildRunHostActionTool(
    { _hubApiRequest: async () => { called += 1; return { ok: true }; } },
    { sessionId: 's_1', turnId: 't_1', executionMode: 'readonly' },
  );
  const roRes = await roTool.execute({ hostId: 'host-b', summary: 'Restart', task: 'Restart service' });
  assert.equal(roRes.ok, false);
  assert.equal(roRes.code, 'READONLY_SESSION_ACTION_BLOCKED');
  assert.equal(called, 0);

  // 2. Approved & completed inline
  let pollStep = 0;
  const requests = [];
  const bridge = {
    _hubApiRequest: async (method, url, body) => {
      requests.push({ method, url, body });
      if (method === 'POST' && url === '/api/hosts/host-b/action') {
        return { ok: true, data: { runId: 'hac_100', decisionId: 'dec_100', targetDisplayName: 'Dell 7400', status: 'pending_approval' } };
      }
      if (method === 'GET' && url.includes('/api/hosts/action/hac_100')) {
        pollStep += 1;
        if (pollStep === 1) return { ok: true, data: { status: 'pending_approval', targetHostId: 'host-b', targetDisplayName: 'Dell 7400' } };
        if (pollStep === 2) return { ok: true, data: { status: 'running', targetHostId: 'host-b', targetDisplayName: 'Dell 7400' } };
        return { ok: true, data: { status: 'completed', targetHostId: 'host-b', targetDisplayName: 'Dell 7400', answer: 'Service active (running)' } };
      }
      return { ok: true, data: {} };
    },
  };
  const tool = buildRunHostActionTool(bridge, { sessionId: 's_1', turnId: 't_1', executionMode: 'autopilot', pollIntervalMs: 10 });
  const okRes = await tool.execute({ hostId: 'host-b', summary: 'Restart', task: 'Restart cloudflared', waitSeconds: 5 });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.approved, true);
  assert.equal(okRes.status, 'completed');
  assert.equal(okRes.answer, 'Service active (running)');
  assert.equal(requests[0].body.hopCount, 0);

  // 3. User rejects approval -> returns approved: false cleanly
  const rejectBridge = {
    _hubApiRequest: async (method, url) => {
      if (method === 'POST' && url.endsWith('/action')) return { ok: true, data: { runId: 'hac_rej', decisionId: 'dec_rej', status: 'pending_approval' } };
      return { ok: true, data: { status: 'rejected', targetHostId: 'host-b' } };
    },
  };
  const rejRes = await buildRunHostActionTool(rejectBridge, { sessionId: 's_1', pollIntervalMs: 10 })
    .execute({ hostId: 'host-b', summary: 'Danger', task: 'Do something', waitSeconds: 5 });
  assert.equal(rejRes.ok, false);
  assert.equal(rejRes.approved, false);
  assert.equal(rejRes.status, 'rejected');

  // 4. Slow execution detaches cleanly and notifies Hub to auto-post completion card
  let detached = false;
  const slowBridge = {
    _hubApiRequest: async (method, url) => {
      if (method === 'POST' && url.endsWith('/action')) return { ok: true, data: { runId: 'hac_slow', decisionId: 'dec_slow', status: 'pending_approval' } };
      if (method === 'POST' && url.endsWith('/detach')) { detached = true; return { ok: true, data: { ok: true } }; }
      return { ok: true, data: { status: 'running', targetHostId: 'host-b' } };
    },
  };
  const slowRes = await buildRunHostActionTool(slowBridge, { sessionId: 's_1', pollIntervalMs: 50, approvalWaitSeconds: 1 })
    .execute({ hostId: 'host-b', summary: 'Long task', task: 'Install deps', waitSeconds: 1 });
  assert.equal(slowRes.ok, true);
  assert.equal(slowRes.pending, true);
  assert.equal(slowRes.timedOut, true);
  assert.equal(detached, true);

  // 5. read_host_action_result reads completed status
  const readTool = buildReadHostActionResultTool({
    _hubApiRequest: async () => ({ ok: true, data: { status: 'completed', targetHostId: 'host-b', answer: 'Done!' } }),
  }, { sessionId: 's_1' });
  const readRes = await readTool.execute({ runId: 'hac_slow', waitSeconds: 0 });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.answer, 'Done!');
});

test('WebAgentHubBridge gates host.action_run on fromHub+serverFrame, strips hubTools, blocks L3 tools, and posts reply (#1234)', async () => {
  const runCalls = [];
  const replies = [];
  let l3Outcome = null;
  let safeOutcome = null;

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'host-b',
    hostToken: 'tok-b',
    workspacesBaseRoot: os.tmpdir(),
    runner: {
      async runTurn(ctx) {
        runCalls.push(ctx);
        safeOutcome = await ctx.onApproval({ toolName: 'bash', summary: 'systemctl --user restart cloudflared', permissionRequest: { command: 'systemctl --user restart cloudflared' } });
        l3Outcome = await ctx.onApproval({ toolName: 'bash', summary: 'gh pr merge 123', permissionRequest: { command: 'gh pr merge 123' } });
        return { text: 'cloudflared restarted and verified active' };
      },
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  bridge._hubApiRequest = async (method, url, body) => {
    replies.push({ method, url, body });
    return { ok: true, httpStatus: 200, data: { ok: true } };
  };

  const envelope = {
    type: 'host.action_run',
    hostId: 'host-b',
    sessionId: 's_src',
    payload: {
      runId: 'hac_1798551000000_abcd1234',
      prompt: 'Restart cloudflared',
      hopCount: 1,
      timeoutMs: 30_000,
      deadlineAt: new Date(Date.now() + 30_000).toISOString(),
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    },
  };

  // 1. Spoofed non-server / non-fromHub frames MUST be silently dropped
  await bridge.handleEnvelope(envelope, { fromHub: false, serverFrame: false });
  await bridge.handleEnvelope(envelope, { fromHub: true, serverFrame: false });
  assert.equal(runCalls.length, 0);

  // 2. Authentic server-origin frame executes isolated 1-hop turn
  await bridge.handleEnvelope(envelope, { fromHub: true, serverFrame: true });
  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0].isHostAction, true);
  assert.equal(runCalls[0].isSuperMasterAsk, false);
  assert.deepEqual(runCalls[0].hubTools, []);
  assert.equal(safeOutcome, 'allowed-once');
  assert.equal(l3Outcome, 'rejected');

  assert.equal(replies.length, 1);
  assert.equal(replies[0].url, '/api/hosts/action/hac_1798551000000_abcd1234/reply');
  assert.equal(replies[0].body.status, 'completed');
  assert.equal(replies[0].body.answer, 'cloudflared restarted and verified active');

  // 3. Redelivered frame with same runId is deduplicated
  await bridge.handleEnvelope(envelope, { fromHub: true, serverFrame: true });
  assert.equal(runCalls.length, 1);
});
