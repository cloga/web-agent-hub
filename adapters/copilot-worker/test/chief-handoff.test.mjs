import assert from 'node:assert/strict';
import test from 'node:test';
import { buildHandoffToChiefTool } from '../../shared/bridge/chief-handoff.mjs';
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
