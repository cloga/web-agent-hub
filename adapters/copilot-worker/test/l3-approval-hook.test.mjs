import assert from 'node:assert/strict';
import test from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { classifyL3ToolApproval } from '../../shared/l3ToolRisk.mjs';
import { buildOrdinaryDirectChatTools } from '../../shared/bridge/chief-handoff.mjs';
import { roverFixture } from '../../shared/test/roverParity.mjs';

function createTestBridge(apiHandler) {
  const published = [];
  const bridge = Object.create(WebAgentHubBridge.prototype);
  bridge.hostId = 'host-test-l3';
  bridge.activeTurns = new Map();
  bridge.pendingApprovals = new Map();
  bridge._touchTurnActivity = () => {};
  bridge._checkDrainComplete = () => {};
  bridge.publishToSession = (sessionId, type, turnId, payload) => {
    published.push({ sessionId, type, turnId, payload });
  };
  bridge._hubApiRequest = apiHandler;
  return { bridge, published };
}

test('physical motion reaches Web approval and Decision Inbox before dispatch in both owner modes', async () => {
  for (const executionMode of ['hitl', 'autopilot']) {
    const fixture = roverFixture({ executionMode });
    const decisions = [];
    const { bridge, published } = createTestBridge(async (method, path, body) => {
      if (path !== '/api/decisions') return fixture.bridge._hubApiRequest(method, path, body);
      decisions.push(body);
      return { ok: true, data: { ok: true } };
    });
    const drive = buildOrdinaryDirectChatTools(bridge, fixture.context).find(t => t.name === 'rover_drive');
    const pending = drive.execute({ velocity: 0.2 });
    await new Promise(setImmediate);
    const request = published[0];
    bridge.pendingApprovals.get(request?.payload.approvalId)?.resolve('rejected');
    assert.equal(request.type, 'turn.approval_request');
    assert.match(request.payload.summary, /0\.2 m\/s.*0 rad\/s.*500 ms/);
    assert.equal(decisions[0].summary, request.payload.summary);
    assert.equal((await pending).ok, false);
    assert.equal(fixture.posts.length, 0);
  }
});

test('classifyL3ToolApproval detects L3 high-risk actions accurately', () => {
  const prMerge = classifyL3ToolApproval({
    toolName: 'powershell',
    summary: 'Merge PR #1102',
    permissionRequest: { fullCommandText: 'gh pr merge 1102 --squash' },
  });
  assert.equal(prMerge.isL3, true);
  assert.equal(prMerge.category, 'l3_merge');

  const forcePush = classifyL3ToolApproval({
    toolName: 'powershell',
    summary: 'Force push branch',
    permissionRequest: { command: 'git push --force origin feature' },
  });
  assert.equal(forcePush.isL3, true);
  assert.equal(forcePush.category, 'host_action');

  const forcePushShort = classifyL3ToolApproval({
    toolName: 'bash',
    permissionRequest: { command: 'git push -f origin main' },
  });
  assert.equal(forcePushShort.isL3, true);
  assert.equal(forcePushShort.category, 'host_action');

  const hardReset = classifyL3ToolApproval({
    toolName: 'bash',
    permissionRequest: { command: 'git reset --hard HEAD~3' },
  });
  assert.equal(hardReset.isL3, true);
  assert.equal(hardReset.category, 'host_action');

  const destructiveShell = classifyL3ToolApproval({
    toolName: 'bash',
    permissionRequest: { command: 'kubectl delete deployment web' },
  });
  assert.equal(destructiveShell.isL3, true);
  assert.equal(destructiveShell.category, 'host_action');

  const agentsEdit = classifyL3ToolApproval({
    toolName: 'edit',
    summary: 'Update api/src/lib/superMaster.js',
    permissionRequest: { path: 'api/src/lib/superMaster.js' },
  });
  assert.equal(agentsEdit.isL3, true);
  assert.equal(agentsEdit.category, 'host_action');

  const policyEdit = classifyL3ToolApproval({
    toolName: 'edit',
    permissionRequest: { filePath: 'config/human-approval-paths.json' },
  });
  assert.equal(policyEdit.isL3, true);
  assert.equal(policyEdit.category, 'host_action');

  const chiefAction = classifyL3ToolApproval({
    toolName: 'handoff_to_chief',
    summary: 'Deploy across fleet',
    permissionRequest: { scope: 'action' },
  });
  assert.equal(chiefAction.isL3, true);
  assert.equal(chiefAction.category, 'host_action');
});

test('classifyL3ToolApproval avoids false positives on ordinary and read-only operations', () => {
  const cases = [
    { toolName: 'powershell', summary: 'Check git status', permissionRequest: { command: 'git status' } },
    { toolName: 'powershell', summary: 'Diff AGENTS.md', permissionRequest: { command: 'git diff AGENTS.md' } },
    { toolName: 'powershell', summary: 'Search merge calls', permissionRequest: { command: 'rg "gh pr merge" adapters/' } },
    { toolName: 'bash', summary: 'Inspect git log', permissionRequest: { command: 'git log --grep="git reset --hard"' } },
    { toolName: 'powershell', summary: 'Run tests', permissionRequest: { command: 'npm test' } },
    { toolName: 'bash', summary: 'Run unit tests', permissionRequest: { command: 'node --test adapters/copilot-worker/test/l3-approval-hook.test.mjs' } },
    { toolName: 'view', summary: 'Read AGENTS.md', permissionRequest: { path: 'AGENTS.md' } },
    { toolName: 'grep', summary: 'Search gh pr merge', permissionRequest: { pattern: 'gh pr merge' } },
    { toolName: 'glob', summary: 'Find files', permissionRequest: { pattern: '**/*.mjs' } },
    {
      toolName: 'edit',
      summary: 'Update docs/notes.md',
      permissionRequest: {
        path: 'docs/notes.md',
        old_str: 'Old docs',
        new_str: 'See AGENTS.md before running gh pr merge or git push --force',
        content: 'AGENTS.md',
      },
    },
    { toolName: 'handoff_to_chief', summary: 'Read fleet status', permissionRequest: { scope: 'readonly' } },
    {},
    undefined,
  ];
  for (const input of cases) {
    const result = classifyL3ToolApproval(input);
    assert.equal(result.isL3, false, `Expected non-L3 for ${JSON.stringify(input)}`);
  }
});

test('requestWebApproval enforces L3 prompt in autopilot, dual-writes /api/decisions, and sync-closes on Chat reply', async () => {
  const apiCalls = [];
  const { bridge, published } = createTestBridge(async (method, url, body) => {
    apiCalls.push({ method, url, body });
    if (url === '/api/decisions') {
      return { ok: true, httpStatus: 201, data: { ok: true, decision: { decisionId: 'dec_l3_001' } } };
    }
    return { ok: true, httpStatus: 200, data: { ok: true } };
  });

  // Ordinary non-L3 tool stays auto-allowed in autopilot
  const autoAllowed = await bridge.requestWebApproval({
    sessionId: 's_1',
    turnId: 't_1',
    toolName: 'powershell',
    summary: 'git status',
    permissionRequest: { command: 'git status' },
    executionMode: 'autopilot',
  });
  assert.equal(autoAllowed, 'allowed-once');
  assert.equal(published.length, 0);
  assert.equal(apiCalls.length, 0);

  // L3 tool forces prompt even in autopilot and dual-writes to Decision Inbox
  const pendingPromise = bridge.requestWebApproval({
    sessionId: 's_1',
    turnId: 't_2',
    toolName: 'powershell',
    title: '合并 PR #1102',
    summary: 'gh pr merge 1102 --squash',
    permissionRequest: { fullCommandText: 'gh pr merge 1102 --squash' },
    executionMode: 'autopilot',
    timeoutMs: 5000,
  });

  // Let microtask for POST /api/decisions resolve
  await new Promise((r) => setImmediate(r));

  assert.equal(published.length, 1);
  assert.equal(published[0].type, 'turn.approval_request');
  const { approvalId } = published[0].payload;
  assert.match(approvalId, /^apr_/);

  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].method, 'POST');
  assert.equal(apiCalls[0].url, '/api/decisions');
  assert.equal(apiCalls[0].body.approvalId, approvalId);
  assert.equal(apiCalls[0].body.hostId, 'host-test-l3');
  assert.equal(apiCalls[0].body.category, 'l3_merge');
  assert.equal(apiCalls[0].body.sessionId, 's_1');
  assert.equal(apiCalls[0].body.sourceTurnId, 't_2');

  // Answer from Chat (fromInbox omitted / false) -> should sync-close via /api/decisions/:id/resolve
  await bridge.handleEnvelope({
    type: 'turn.approval_decision',
    sessionId: 's_1',
    turnId: 't_2',
    payload: { approvalId, decision: 'allowed-once', fromInbox: false },
  });

  const outcome = await pendingPromise;
  assert.equal(outcome, 'allowed-once');
  await new Promise((r) => setImmediate(r));

  assert.equal(apiCalls.length, 2);
  assert.equal(apiCalls[1].method, 'POST');
  assert.equal(apiCalls[1].url, '/api/decisions/dec_l3_001/resolve');
  assert.equal(apiCalls[1].body.action, 'resolve');
  assert.equal(apiCalls[1].body.optionId, 'allowed-once');
  assert.equal(apiCalls[1].body.sessionId, 's_1');
});

test('requestWebApproval skips redundant resolve when answered from Inbox (fromInbox: true)', async () => {
  const apiCalls = [];
  const { bridge, published } = createTestBridge(async (method, url, body) => {
    apiCalls.push({ method, url, body });
    if (url === '/api/decisions') {
      return { ok: true, httpStatus: 201, data: { ok: true, decision: { decisionId: 'dec_inbox_002' } } };
    }
    return { ok: true, httpStatus: 200, data: { ok: true } };
  });

  const pendingPromise = bridge.requestWebApproval({
    sessionId: 's_2',
    turnId: 't_3',
    toolName: 'edit',
    summary: 'Edit AGENTS.md',
    permissionRequest: { path: 'AGENTS.md' },
    executionMode: 'autopilot',
    timeoutMs: 5000,
  });

  await new Promise((r) => setImmediate(r));
  const { approvalId } = published[0].payload;
  assert.equal(apiCalls.length, 1);

  await bridge.handleEnvelope({
    type: 'turn.approval_decision',
    sessionId: 's_2',
    turnId: 't_3',
    payload: { approvalId, decision: 'rejected', fromInbox: true },
  });

  const outcome = await pendingPromise;
  assert.equal(outcome, 'rejected');
  await new Promise((r) => setImmediate(r));

  // Only the initial POST /api/decisions call; no redundant /resolve call
  assert.equal(apiCalls.length, 1);
});

test('requestWebApproval dismisses decision when aborted before user responds', async () => {
  const apiCalls = [];
  const { bridge } = createTestBridge(async (method, url, body) => {
    apiCalls.push({ method, url, body });
    if (url === '/api/decisions') {
      return { ok: true, httpStatus: 201, data: { ok: true, decision: { decisionId: 'dec_cancel_003' } } };
    }
    return { ok: true, httpStatus: 200, data: { ok: true } };
  });

  const ac = new AbortController();
  const pendingPromise = bridge.requestWebApproval({
    sessionId: 's_3',
    turnId: 't_4',
    toolName: 'bash',
    summary: 'git push --force origin main',
    permissionRequest: { command: 'git push --force origin main' },
    executionMode: 'autopilot',
    signal: ac.signal,
    timeoutMs: 5000,
  });

  await new Promise((r) => setImmediate(r));
  ac.abort();

  const outcome = await pendingPromise;
  assert.equal(outcome, 'cancelled');
  await new Promise((r) => setImmediate(r));

  assert.equal(apiCalls.length, 2);
  assert.equal(apiCalls[1].url, '/api/decisions/dec_cancel_003/resolve');
  assert.equal(apiCalls[1].body.action, 'dismiss');
});

test('requestWebApproval truncates title (>120) and summary (>500) before posting to /api/decisions', async () => {
  const apiCalls = [];
  const { bridge, published } = createTestBridge(async (method, url, body) => {
    apiCalls.push({ method, url, body });
    return { ok: true, httpStatus: 201, data: { ok: true, decision: { decisionId: 'dec_trunc_004' } } };
  });

  const longTitle = `T_${'x'.repeat(160)}`;
  const longSummary = `gh pr merge 1102 ${'y'.repeat(600)}`;
  const pendingPromise = bridge.requestWebApproval({
    sessionId: 's_4',
    turnId: 't_5',
    toolName: 'powershell',
    title: longTitle,
    summary: longSummary,
    permissionRequest: { command: 'gh pr merge 1102 --squash' },
    executionMode: 'autopilot',
    timeoutMs: 5000,
  });

  await new Promise((r) => setImmediate(r));
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].url, '/api/decisions');
  assert.equal(apiCalls[0].body.title.length, 120);
  assert.equal(apiCalls[0].body.summary.length, 500);

  const { approvalId } = published[0].payload;
  await bridge.handleEnvelope({
    type: 'turn.approval_decision',
    sessionId: 's_4',
    turnId: 't_5',
    payload: { approvalId, decision: 'allowed-once', fromInbox: true },
  });
  assert.equal(await pendingPromise, 'allowed-once');
});

