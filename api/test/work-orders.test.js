'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// Allow running locally even when @azure/functions is not installed in api/node_modules
const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === '@azure/functions') {
    return { app: { http() {} } };
  }
  return origLoad.apply(this, arguments);
};

const { AzureStorageStore, MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { createFavoriteResolver } = require('../src/lib/sessionFavorites');
const { startIsolatedVerification } = require('../src/lib/superMasterVerifier');
const {
  computeDispatchKey,
  evaluateDispatchGate,
  findDuplicateWorkOrder,
  deriveWorkOrderStatus,
  compactWorkOrderForStatus,
  compactStoredWorkOrderForStatus,
  summarizeWorkOrder,
  buildWorkOrderPrompt,
  buildWorkOrderAppendPrompt,
  formatWorkOrderCompletionSummary,
} = require('../src/lib/workOrders');
const {
  handleAppendMessage,
  handleAppendWorkOrder,
  handleCreateSession,
  handleCreateWorkOrder,
  handleGetWorkOrder,
  handleListMessages,
  handleListRoomAgents,
  handleListWorkOrders,
  handleReadPeerReferences,
  handleRetryWorkOrder,
  handleStopSession,
  handleStopWorkOrder,
} = require('../src/functions/sessions');

test('Stage-1 verifies the bound PR and all five GitHub Actions checks independently of a terminal worker reply', async (t) => {
  const repo = 'cloga/web-agent-hub';
  const sha = '1'.repeat(40);
  const newerSha = '2'.repeat(40);
  const baseSha = '3'.repeat(40);
  const mergeBaseSha = '4'.repeat(40);
  const prUrl = `https://github.com/${repo}/pull/196`;
  const names = ['api-unit', 'adapters-guardrails', 'browser-ux-probes', 'browser-ux-auth', 'browser-ux-suites'];
  for (const [scenario, blocker] of [
    ['body only', /404 without Hub cloud read credentials/], ['unavailable', /PR data is unavailable/],
    ['draft', /not open and non-draft/], ['closed', /not open and non-draft/],
    ['wrong head', /head SHA does not match/], ['unrelated workflow', /workflow run is bound/],
    ['missing check', /browser-ux-suites/], ['wrong check SHA', /api-unit/],
    ['non-Actions check', /api-unit/], ['skipped check', /api-unit/], ['failed check', /api-unit/],
    ['head moved during lookup', /changed or became unavailable/], ['primary green'], ['append green'], ['append incremental'],
    ['retarget after review'], ['base retry unavailable'],
  ]) {
    await t.test(scenario, async (t) => {
      const store = new MemoryStore();
      const incremental = scenario === 'append incremental';
      const retarget = scenario === 'retarget after review';
      const baseRetry = scenario === 'base retry unavailable';
      const append = scenario === 'append green' || incremental || retarget;
      const readRepoKey = 'HUB_GITHUB_PREMERGE_READ_REPO';
      const readTokenKey = 'HUB_GITHUB_PREMERGE_READ_TOKEN';
      const priorEnv = { [readRepoKey]: process.env[readRepoKey], [readTokenKey]: process.env[readTokenKey] };
      process.env[readRepoKey] = append ? repo : 'other/project';
      process.env[readTokenKey] = 'fixture-read-only-token';
      t.after(() => {
        for (const [key, value] of Object.entries(priorEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      });
      const smSession = await store.createSession({ sessionId: 'owner-room', hostId: 'critic', memberId: 'owner' });
      await store.createSession({
        sessionId: 'execution', hostId: 'worker', memberId: 'owner', workOrderRoomId: smSession.sessionId, workOrderId: 'order',
      });
      await store.createWorkOrder(smSession.sessionId, {
        workOrderId: 'order', status: 'running', targetHostIds: ['worker'], verificationStrategy: 'hub_unified_premerge',
        configSnapshot: { projectRepo: { repo } },
        nodes: { worker: { status: append ? 'completed' : 'running', execSessionId: 'execution', turnId: 'primary' } },
        appends: append ? [{ appendId: 'app', status: 'running', turnId: 'append', execSessionId: 'execution', targetHostId: 'worker' }] : [],
        ...(incremental || retarget ? { verificationHistory: [{
          verdict: 'rejected', isolatedVerifier: true, reviewedSha: newerSha, evidence: '[P1] Add a regression test.',
          reviewedBase: { repo, prNumber: 196, ref: 'main', sha: baseSha, mergeBaseSha },
        }] } : {}),
        ...(baseRetry ? { verificationStatus: 'pending_verification', verificationAttempts: 1,
          verificationBaseRetry: { forceFull: false, notBefore: 0 } } : {}),
      });
      const reply = await handleAppendMessage({
        params: { sessionId: 'execution' },
        json: async () => ({
          role: 'assistant', durationMs: 42, turnId: append ? 'append' : 'primary',
          content: JSON.stringify({
            state: 'pr_ready', prNumber: 196, prUrl, headSha: sha, riskTier: 'L2',
            requiredChecks: ['api-unit'],
            checkRuns: [{ name: 'api-unit', headSha: sha, status: 'completed', conclusion: 'success' }],
          }),
        }),
      }, { store, authenticatedHost: { hostId: 'worker' } });
      assert.equal(reply.status, 201);
      let prReads = 0;
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(options.method, 'GET');
        assert.equal(options.redirect, 'manual');
        assert.equal(options.headers.Authorization, append ? 'Bearer fixture-read-only-token' : undefined);
        const path = String(url).slice(`https://api.github.com/repos/${repo}`.length);
        assert.ok(String(url).startsWith(`https://api.github.com/repos/${repo}/`));
        if (path === '/pulls/196') {
          prReads++;
          if (scenario === 'body only') return new Response(null, { status: 404 });
          if (scenario === 'unavailable' || baseRetry) return new Response(null, { status: 503 });
          return Response.json({
            number: 196, html_url: prUrl, state: scenario === 'closed' ? 'closed' : 'open', draft: scenario === 'draft',
            base: { ref: retarget ? 'release' : 'main', sha: baseSha, repo: { full_name: repo } },
            head: { sha: scenario === 'wrong head' || (scenario === 'head moved during lookup' && prReads === 2) ? newerSha : sha },
          });
        }
        if (incremental && path.startsWith(`/compare/${newerSha}...${sha}?per_page=`)) {
          return Response.json({ status: 'ahead', behind_by: 0, total_commits: 1,
            commits: [{ sha, parents: [{ sha: newerSha }] }] });
        }
        if (path === `/compare/${baseSha}...${sha}?per_page=1`) {
          return Response.json({ merge_base_commit: { sha: mergeBaseSha } });
        }
        if (path === `/git/ref/heads/${retarget ? 'release' : 'main'}`) {
          return Response.json({ ref: `refs/heads/${retarget ? 'release' : 'main'}`, object: { type: 'commit', sha: baseSha } });
        }
        if (path === `/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${sha}&per_page=100`) {
          return Response.json({ total_count: 1, workflow_runs: [{
            id: 11, check_suite_id: 12, path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success',
            event: 'pull_request', head_sha: sha,
            pull_requests: [{ number: scenario === 'unrelated workflow' ? 197 : 196, head: { sha } }],
          }] });
        }
        assert.equal(path, '/check-suites/12/check-runs?per_page=100&filter=latest');
        const checkRuns = names.map((name) => ({
          name, head_sha: sha, app: { id: 15368 }, status: 'completed', conclusion: 'success',
        }));
        if (scenario === 'missing check') checkRuns.pop();
        if (scenario === 'wrong check SHA') checkRuns[0].head_sha = newerSha;
        if (scenario === 'non-Actions check') checkRuns[0].app.id = 1;
        if (scenario === 'skipped check') checkRuns[0].conclusion = 'skipped';
        if (scenario === 'failed check') checkRuns[0].conclusion = 'failure';
        return Response.json({ total_count: checkRuns.length, check_runs: checkRuns });
      });
      const dispatched = [];
      const result = await startIsolatedVerification({
        store, smSession, roomId: smSession.sessionId, workOrder: await store.getWorkOrder(smSession.sessionId, 'order'),
        hosts: ['worker', 'critic'].map((hostId) => ({ hostId, adapterType: 'copilot-cli', online: true })),
        member: { memberId: 'owner', role: 'owner' }, policy: {},
        dispatch: async (_store, hostId) => { dispatched.push(hostId); return { sent: true }; },
        send: async () => ({ sent: true }),
      });
      if (baseRetry) {
        assert.equal(result.workOrder.verificationStatus, 'pending_verification');
        assert.equal(result.workOrder.verificationAttempts, 1);
        assert.equal(result.workOrder.verificationPrecheck, null);
        assert.ok(result.workOrder.verificationBaseRetry.notBefore > Date.now());
        assert.deepEqual(dispatched, []);
        return;
      }
      const precheck = result.workOrder.verificationPrecheck;
      assert.equal(precheck.passed, !blocker);
      if (blocker) {
        assert.match(precheck.shortCircuitReason, blocker);
        assert.equal(result.stage1ShortCircuited, true);
        assert.deepEqual(dispatched, []);
      } else {
        assert.equal(prReads, 2);
        assert.equal(precheck.githubVerification.headSha, sha);
        assert.deepEqual(precheck.githubVerification.checkRuns.map(({ name }) => name), names);
        assert.equal(result.workOrder.reviewMetrics.reviewScopeMode, incremental ? 'incremental' : 'full');
        if (retarget) assert.equal(result.workOrder.verificationScopeRequiresApproval, true);
        assert.deepEqual(dispatched, ['critic']);
      }
    });
  }
});

const promptBuilders = [
  ['dispatch', (workOrder) => buildWorkOrderPrompt({ workOrder })],
  ['append', (workOrder) => buildWorkOrderAppendPrompt({ workOrder, append: { content: 'Continue the task' } })],
];

for (const [kind, build] of promptBuilders) {
  for (const executionMode of ['hitl', 'autopilot']) {
    test(`workOrders ${kind} prompt: ${executionMode} permits isolated same-repository worktrees without expanding authority`, () => {
      const prompt = build({ configSnapshot: { executionMode } });
      assert.match(prompt, /明确允许在同一目标仓库的隔离 git worktree 中开发与验证/);
      assert.match(prompt, /git worktree add/);
      assert.match(prompt, /保持锁定主工作区文件与分支不变/);
      assert.match(prompt, /严禁跨项目切换到其他仓库、突破宿主机已有权限或修改全局 `\.gitconfig`/);
      assert.doesNotMatch(prompt, /不得切换工作目录/);
      if (kind === 'append') assert.match(prompt, /不得突破原工单授权/);
    });
  }

  test(`workOrders ${kind} prompt: implementation baseline complements task-specific acceptance criteria`, () => {
    const prompt = build({
      taskType: 'implementation',
      configSnapshot: { executionMode: 'autopilot' },
      acceptanceCriteria: ['Preserve the application-specific behavior'],
    });
    assert.match(prompt, /<delivery_baseline>/);
    assert.match(prompt, /基于最新 origin\/main 在同仓隔离 worktree 开发/);
    assert.match(prompt, /不改主工作区或全局 `\.gitconfig`/);
    assert.match(prompt, /git fetch origin && git rebase origin\/main/);
    assert.match(prompt, /npm run verify:fast/);
    assert.doesNotMatch(prompt, /node scripts\/verify-ci-local\.mjs/);
    assert.match(prompt, /可核验 commit\/PR、测试与部署证据/);
    assert.match(prompt, /核验云端 CI 与部署后清理临时 worktree 与分支/);
    if (kind === 'dispatch') assert.match(prompt, /1\. Preserve the application-specific behavior/);
  });

  for (const taskType of ['research', 'review']) {
    test(`workOrders ${kind} prompt: ${taskType} gets read-only evidence discipline`, () => {
      const prompt = build({ taskType, configSnapshot: { executionMode: 'autopilot' } });
      assert.match(prompt, /<delivery_baseline>\n只读交付/);
      assert.match(prompt, /严禁写源码或远端推送/);
      assert.match(prompt, /已核实事实、第三方报告与未知项/);
      assert.match(prompt, /文件路径或行号证据/);
      assert.match(prompt, /不得修改文件或执行写操作/);
      assert.doesNotMatch(prompt, /明确允许|git worktree add|实现交付|git fetch origin && git rebase/);
    });
  }

  test(`workOrders ${kind} prompt: readonly execution cannot gain write authority from implementation task type`, () => {
    const prompt = build({ taskType: 'implementation', configSnapshot: { executionMode: 'readonly' } });
    assert.match(prompt, /不得修改文件或执行写操作/);
    assert.match(prompt, /严禁写源码或远端推送/);
    assert.match(prompt, /严禁跨项目切换到其他仓库/);
    assert.match(prompt, /修改全局 `\.gitconfig`/);
    assert.doesNotMatch(prompt, /明确允许|git worktree add|实现交付/);
  });

  test(`workOrders ${kind} prompt: blocking requires human dependency or exhausted authorized recovery and structured evidence`, () => {
    const prompt = build({ configSnapshot: { executionMode: 'autopilot' } });
    assert.match(prompt, /先核查事实与根因并尝试本机授权范围内的自愈/);
    assert.match(prompt, /仅在真正需要人工介入/);
    for (const condition of ['OAuth/2FA 登录', '新 Secret/凭据', '显式 L3 人工审批', '目标机不可达', '本机可自愈路径已穷尽']) {
      assert.ok(prompt.includes(condition), condition);
    }
    assert.match(prompt, /回复首行标注 `\[WORK_ORDER_BLOCKED\]`/);
    assert.match(prompt, /① 已核查的事实与根因/);
    assert.match(prompt, /② 已尝试的自愈及为何无法在本机授权范围内解决/);
    assert.match(prompt, /③ 最小解除条件\/可选方案/);
    assert.match(prompt, /不得绕过权限或以“已完成”口吻结束/);
  });
}

test('workOrders prompt: legacy missing task type defaults to implementation unless execution is readonly', () => {
  assert.match(buildWorkOrderPrompt({ workOrder: {} }), /实现交付/);
  assert.match(buildWorkOrderPrompt({ workOrder: { configSnapshot: { executionMode: 'readonly' } } }), /只读交付/);
});

function makeReq({ headers = {}, body = {}, params = {}, query = {} } = {}) {
  return {
    headers,
    params,
    query,
    async json() {
      return body;
    },
  };
}

test('Issue ledger persists scoped links and keeps verification and delivery evidence independent', async (t) => {
  const { handleLedgerOrderIssue, handleLedgerIssueLookup } = require('../src/functions/superMaster');
  const env = { HUB_SESSION_SECRET: 'fixture-issue-ledger', HUB_MEMBERS_JSON: JSON.stringify([
    { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    { memberId: 'member-a', role: 'family', allowedHosts: ['node-a'] },
    { memberId: 'member-b', role: 'family', allowedHosts: ['node-a'] },
  ]) };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  const repo = 'fixture/project';
  const issue = `${repo}#98`;
  const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
  const orderRequest = (roomId, workOrderId, body, cookie = ownerCookie) => Object.assign(
    makeReq({ params: { roomId, workOrderId }, body, headers: { cookie } }),
    { method: body ? 'PUT' : 'GET' },
  );
  const lookup = (key, cookie = ownerCookie, prPage = 1) => handleLedgerIssueLookup({
    headers: { cookie }, url: `http://localhost/?issue=${encodeURIComponent(key)}&prPage=${prPage}`,
  });
  for (const [roomId, workOrderId, status, verificationStatus, slug] of [
    ['room_a', 'wo_a', 'completed', 'verified', repo],
    ['room_b', 'wo_b', 'blocked', '', repo],
    ['room_b', 'wo_legacy', 'completed', '', repo],
    ['room_c', 'wo_c', 'completed', '', 'fixture/other'],
  ]) {
    await store.createSession({ sessionId: roomId, memberId: roomId === 'room_a' ? 'member-a' : 'owner',
      kind: 'room', projectRepo: { repo: slug }, ...(roomId === 'room_a' ? { participants: ['node-a'] } : {}) });
    await store.createWorkOrder(roomId, {
      workOrderId, title: `Synthetic ${workOrderId}`, status, verificationStatus,
      ...(verificationStatus ? { verifiedAt: '2026-12-14T01:00:00Z' } : {}),
      ...(workOrderId === 'wo_legacy' ? {} : { configSnapshot: { projectRepo: { repo: slug },
        nodes: { 'node-a': { workspaceId: 'workspace-a' } } } }),
      ...(roomId === 'room_a' ? { targetHostIds: ['node-a'] } : {}),
      summary: 'P0, CI passed, merged, deployed',
    });
  }
  const sha = (n) => String(n).repeat(40);
  let privateIssue = false, failDeployments = false, emptyDeployments = false;
  const githubCalls = [];
  t.mock.method(globalThis, 'fetch', async (rawUrl, options) => {
    const url = new URL(rawUrl);
    githubCalls.push(url.pathname);
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'manual');
    const path = url.pathname.replace(`/repos/${repo}`, '');
    const json = (value) => Response.json(value);
    if (path === '/issues/98') return privateIssue ? new Response(null, { status: 404 }) : json({
      number: 98, state: 'closed', labels: [{ name: 'P1' }], html_url: `https://github.com/${repo}/issues/98`,
    });
    if (path === '/issues/11') return json({ number: 11, pull_request: {} });
    if (/^\/pulls\/1[1-5]$/.test(path)) {
      const number = Number(path.split('/').at(-1));
      const n = number - 10;
      return json({
        number, html_url: `https://github.com/${repo}/pull/${number}`, base: { repo: { full_name: repo } },
        head: { sha: sha(n) }, state: 'closed', merged: true, merge_commit_sha: sha(n + 2), merged_at: '2026-12-14T01:30:00Z',
      });
    }
    if (path.endsWith('/check-runs')) return json({ total_count: 1, check_runs: [{ status: 'completed', conclusion: 'success' }] });
    if (path === '/deployments') {
      if (failDeployments) return new Response(null, { status: 503 });
      if (emptyDeployments) return json([]);
      const commit = url.searchParams.get('sha');
      return json([{ id: commit === sha(3) ? 31 : 32, sha: commit, environment: 'production' }]);
    }
    if (/^\/deployments\/(31|32)\/statuses$/.test(path)) {
      return json([{ state: path.includes('31') ? 'pending' : 'success', created_at: '2026-12-14T02:00:00Z' }]);
    }
    throw new Error(`Unexpected GitHub path ${path}`);
  });
  const save = (roomId, workOrderId, input, prNumbers = []) => handleLedgerOrderIssue(
    orderRequest(roomId, workOrderId, { issue: input, prNumbers }),
  );
  assert.equal((await lookup(issue)).status, 404);
  assert.deepEqual(githubCalls, [], 'An inaccessible or absent link must not query GitHub');
  assert.equal((await handleLedgerOrderIssue(orderRequest('room_b', 'wo_legacy'))).jsonBody.link, null);
  assert.equal((await save('room_c', 'wo_c', issue)).status, 404);
  assert.equal((await save('room_a', 'wo_a', `${repo}#11`)).status, 404, 'PRs are not issues');
  const duplicates = await Promise.all(Array.from({ length: 4 }, () => save('room_a', 'wo_a', ' Fixture/Project#00098 ', [11])));
  assert.ok(duplicates.every((r) => r.status === 200 && r.jsonBody.link.issue.key === issue));
  assert.equal((await save('room_b', 'wo_b', issue, [12])).status, 200);
  const matches = (await lookup('FIXTURE/PROJECT#98')).jsonBody;
  assert.equal(matches.issue.state, 'closed');
  assert.equal(matches.issue.priority.status, 'P1');
  assert.equal(matches.workOrders.length, 2);
  const [accepted, blocked] = ['wo_a', 'wo_b'].map((id) => matches.workOrders.find((o) => o.workOrderId === id));
  assert.equal(accepted.acceptance.status, 'verified');
  assert.equal(blocked.execution.status, 'blocked');
  assert.equal(blocked.acceptance.status, 'unknown', 'Issue closure and free text do not prove acceptance');
  assert.deepEqual(matches.pullRequests.map((pr) => [pr.number, pr.ci.status, pr.merge.status, pr.deployments.records[0].status]), [
    [11, 'passed', 'merged', 'pending'], [12, 'passed', 'merged', 'success'],
  ]);
  const forward = await handleLedgerOrderIssue(orderRequest('room_b', 'wo_b'));
  assert.equal(forward.jsonBody.link.issue.key, issue);
  assert.deepEqual(forward.jsonBody.link.prNumbers, [12]);
  assert.equal(forward.jsonBody.workOrder.workOrderId, 'wo_b');
  assert.equal(forward.jsonBody.workOrder.execution.status, 'blocked');
  const readOnlySource = t.mock.method(store, 'mutateWorkOrder', async () => { throw new Error('Source lookup is read-only'); });
  assert.equal((await handleLedgerOrderIssue(orderRequest('room_b', 'wo_b'))).status, 200);
  assert.equal(readOnlySource.mock.callCount(), 0);
  readOnlySource.mock.restore();
  assert.equal((await save('room_b', 'wo_b', issue, [13, 14, 15])).status, 200);
  const nextPage = (await lookup(issue, ownerCookie, 2)).jsonBody;
  assert.deepEqual(nextPage.pullRequestPage, { page: 2, pages: 2, total: 5 });
  assert.deepEqual(nextPage.pullRequests.map((pr) => [pr.number, pr.merge.status]), [[15, 'merged']]);
  const cookieFor = (id) => buildSessionCookie(signSessionToken(id), { secure: false }).split(';')[0];
  assert.deepEqual((await lookup(issue, cookieFor('member-a'))).jsonBody.pullRequests.map((pr) => pr.number), [11]);
  const countBeforeDenied = githubCalls.length;
  assert.deepEqual(await lookup(issue, cookieFor('member-b')), await lookup(`${repo}#99`, cookieFor('member-b')));
  assert.equal(githubCalls.length, countBeforeDenied);
  await store.saveAgentNode({ agentId: 'node-a', allowedMembers: ['member-a'], hiddenWorkspaces: { 'member-a': ['workspace-a'] } });
  assert.equal((await lookup(issue, cookieFor('member-a'))).status, 404);
  assert.equal((await handleLedgerOrderIssue(orderRequest('room_a', 'wo_a', null, cookieFor('member-a')))).status, 404);
  await store.saveAgentNode({ agentId: 'node-a', allowedMembers: ['member-a'], hiddenWorkspaces: {} });
  assert.ok((await lookup(issue, cookieFor('member-a'))).jsonBody.workOrders.some((row) => row.workOrderId === 'wo_a'));
  emptyDeployments = true;
  assert.equal((await lookup(issue)).jsonBody.pullRequests[0].deployments.status, 'not_observed');
  failDeployments = true;
  assert.equal((await lookup(issue)).jsonBody.pullRequests[0].deployments.status, 'unknown');
  await store.updateSession('room_b', { projectRepo: { repo: 'fixture/other' } });
  assert.deepEqual((await lookup(issue)).jsonBody.workOrders.map((order) => order.workOrderId), ['wo_a']);
  assert.equal((await handleLedgerOrderIssue(orderRequest('room_b', 'wo_b'))).status, 404);
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'owner' }]);
  assert.equal((await lookup(issue, cookieFor('member-a'))).status, 401);
  privateIssue = true;
  assert.equal((await handleLedgerOrderIssue(orderRequest('room_a', 'wo_a'))).status, 404);
  assert.equal((await lookup(issue)).status, 404);
  const countBeforeSource = githubCalls.length;
  const sourceOnly = (roomId, workOrderId) => handleLedgerOrderIssue({
    ...orderRequest(roomId, workOrderId), url: 'http://localhost/?view=source',
  });
  const sourceSnapshot = await sourceOnly('room_a', 'wo_a');
  assert.equal(sourceSnapshot.status, 200);
  assert.equal(sourceSnapshot.jsonBody.workOrder.acceptance.status, 'verified');
  assert.equal(Object.hasOwn(sourceSnapshot.jsonBody, 'link'), false);
  assert.equal((await sourceOnly('room_b', 'wo_b')).status, 404, 'Source detail still checks the revoked repository');
  assert.equal(githubCalls.length, countBeforeSource, 'Source-only detail has no upstream dependency');
  privateIssue = false;
  t.mock.method(store, 'saveWorkOrderIssueLink', async () => { throw new Error('synthetic storage failure'); });
  const failed = await save('room_a', 'wo_a', issue, [12]);
  assert.equal(failed.status, 503);
  assert.deepEqual((await handleLedgerOrderIssue(orderRequest('room_a', 'wo_a'))).jsonBody.link.prNumbers, [11]);
});

test('Azure Issue ledger atomically indexes concurrent writes and keeps other Issue and repository keys separate', async () => {
  const entities = new Map();
  let transactionFailure = false, revokeAfterStaging = false, allowed = true, etag = 0, batches = 0;
  const statusError = (statusCode) => Object.assign(new Error(`Test storage response ${statusCode}`), { statusCode });
  const key = ({ partitionKey, rowKey }) => `${partitionKey}/${rowKey}`;
  const table = {
    async getEntity(partitionKey, rowKey) {
      const item = entities.get(key({ partitionKey, rowKey }));
      if (!item) throw statusError(404);
      return { ...item };
    },
    async createEntity(row) {
      if (entities.has(key(row))) throw statusError(409);
      entities.set(key(row), { ...row, etag: String(++etag) });
      if (revokeAfterStaging) allowed = false;
    },
    async submitTransaction(actions) {
      batches++;
      assert.deepEqual(actions.map(([action]) => action), ['update', 'create']);
      const [[, forward, mode, condition], [, index]] = actions;
      assert.equal(mode, 'Replace');
      assert.equal(forward.partitionKey, index.partitionKey);
      if (transactionFailure) throw statusError(500);
      if (entities.has(key(index))) throw statusError(409);
      if (entities.get(key(forward)).etag !== condition.etag) throw statusError(412);
      for (const row of [forward, index]) entities.set(key(row), { ...row, etag: String(++etag) });
    },
    async updateEntity(row, mode, condition) {
      assert.equal(mode, 'Replace');
      if (entities.get(key(row)).etag !== condition.etag) throw statusError(412);
      entities.set(key(row), { ...row, etag: String(++etag) });
    },
    async *listEntities({ queryOptions: { filter } }) {
      const match = /^PartitionKey eq '([^']+)' and RowKey ge '([^']+)' and RowKey lt '([^']+)'$/.exec(filter);
      assert.ok(match, 'Reverse lookup must use partition and row key range');
      for (const row of entities.values()) {
        if (row.partitionKey === match[1] && row.rowKey >= match[2] && row.rowKey < match[3]) yield row;
      }
    },
  };
  const open = () => Object.assign(Object.create(AzureStorageStore.prototype), { sessionsTable: table, _ensureInit: async () => {} });
  const record = (repo, number, prNumbers, workOrderId = 'synthetic-order') => ({
    issue: { repo, number, key: `${repo}#${number}` }, roomId: 'synthetic-room', workOrderId, sourceCreatedAt: 'synthetic-date', prNumbers,
  });
  const list = async (repo, number) => {
    const links = [];
    for await (const link of open().listWorkOrderIssueLinks({ repo, number })) links.push(link);
    return links;
  };
  const save = (input, authorize = async () => true) => open().saveWorkOrderIssueLink(input, authorize);
  const repo = 'fixture/project';
  const concurrent = await Promise.all([11, 12, 13, 13].map((n) => save(record(repo, 9, [n]))));
  assert.ok(concurrent.every((result) => result.link));
  assert.equal(entities.size, 2);
  assert.deepEqual((await open().getWorkOrderIssueLink(repo, 'synthetic-room', 'synthetic-order')).prNumbers, [11, 12, 13]);
  assert.deepEqual((await list(repo, 9)).map(({ prNumbers }) => prNumbers), [[11, 12, 13]]);
  assert.deepEqual(await save(record(repo, 8, [11])), { conflict: true });
  assert.deepEqual(await save(record(repo, 90, [], 'another-order'), async () => false), { denied: true });
  const afterConcurrent = batches;
  await save(record(repo, 9, [13]));
  assert.equal(batches, afterConcurrent);
  await save(record(repo, 90, [], 'another-order'));
  await save(record('fixture/other', 9, [31]));
  assert.equal((await list(repo, 9)).length, 1);
  assert.deepEqual((await list('fixture/other', 9))[0].prNumbers, [31]);
  revokeAfterStaging = true;
  assert.deepEqual(await save(record(repo, 20, [], 'revoked-order'), async () => allowed), { denied: true });
  assert.equal(await open().getWorkOrderIssueLink(repo, 'synthetic-room', 'revoked-order'), null);
  assert.deepEqual(await list(repo, 20), []);
  revokeAfterStaging = false;
  assert.ok((await save(record(repo, 21, [], 'revoked-order'))).link);
  assert.deepEqual(await list(repo, 20), []);
  assert.equal((await list(repo, 21)).length, 1);
  transactionFailure = true;
  await assert.rejects(save(record(repo, 10, [], 'failed-order')), { statusCode: 500 });
  assert.equal(await open().getWorkOrderIssueLink(repo, 'synthetic-room', 'failed-order'), null);
  assert.deepEqual(await list(repo, 10), []);
});

test('compact workOrder follows real message cursors beyond the first 100 rows', async () => {
  const { store, order, originalAt } = await compactHistoryFixture();
  await store.appendMessage('s_original', { role: 'assistant', turnId: 't_original', content: 'Delivery A', createdAt: originalAt });
  for (let i = 0; i < 101; i++) {
    await store.appendMessage('s_original', { role: 'assistant', turnId: 't_append', content: 'Append reply', createdAt: order.appends[0].completedAt });
  }
  assert.equal((await compactStoredWorkOrderForStatus(store, order)).latestResultPreview, 'Delivery A');
});

test('compact workOrder ranks deliveries before the offline timestamp of a later append', async () => {
  const { store, order, originalAt } = await compactHistoryFixture();
  const node = order.nodes.a;
  delete order.nodes.b;
  Object.assign(node, { turnId: 't_interrupted', status: 'offline', error: 'Worker offline' });
  order.appends = [
    { turnId: 't_append', status: 'completed', completedAt: '2026-01-01T12:06:00Z', resultPreview: 'Latest append delivery' },
    { turnId: 't_interrupted', status: 'running', startedAt: '2026-01-01T12:06:30Z' },
  ];
  await store.appendMessage(node.execSessionId, {
    role: 'user', turnId: 't_original', content: buildWorkOrderPrompt({ workOrder: order }), createdAt: node.startedAt,
  });
  await store.appendMessage(node.execSessionId, {
    role: 'assistant', turnId: 't_original', content: node.resultPreview, createdAt: originalAt,
  });
  let historyRead = false;
  const listMessagePage = store.listMessagePage.bind(store);
  store.listMessagePage = (...args) => {
    historyRead = true;
    return listMessagePage(...args);
  };
  const compact = await compactStoredWorkOrderForStatus(store, order);
  assert.equal(compact.latestResultPreview, 'Latest append delivery');
  assert.equal(compact.latestError, 'Worker offline');
  assert.equal(historyRead, true);
  assert.equal(compactWorkOrderForStatus(order).latestResultPreview, 'Latest append delivery');
});

test('compact workOrder locates a truncated Azure preview by original turn ID or persisted dispatch and receipt', async () => {
  const { store, order, originalAt } = await compactHistoryFixture();
  const content = `Delivery A ${'detail '.repeat(250)}`;
  const storedPreview = `${content.slice(0, 120)}…`;
  order.nodes.a.resultPreview = storedPreview;
  await store.appendMessage('s_original', {
    role: 'user', turnId: 't_original', content: buildWorkOrderPrompt({ workOrder: order }), createdAt: order.nodes.a.startedAt,
  });
  await store.appendMessage('s_original', { role: 'assistant', turnId: 't_original', content, createdAt: originalAt });
  order.nodes.a.turnId = 't_append';
  assert.equal((await compactStoredWorkOrderForStatus(store, order)).latestResultPreview, storedPreview);
  await store.appendMessage('s_original', {
    role: 'assistant', turnId: 't_other', content: `${content.slice(0, 120)} different delivery`, createdAt: '2026-01-01T12:06:00Z',
  });
  order.nodes.b.completedAt = '2026-01-01T12:05:30Z';
  assert.equal((await compactStoredWorkOrderForStatus(store, order)).latestResultPreview, 'Delivery B');
  order.nodes.b.completedAt = '2026-01-01T12:04:00Z';
  order.nodes.a.turnId = 't_original';
  assert.equal((await compactStoredWorkOrderForStatus(store, order)).latestResultPreview, storedPreview);
});

test('compact workOrder tolerates deletion but propagates permission and storage errors', async () => {
  const { store, order } = await compactHistoryFixture();
  store.listMessagePage = async () => { throw new Error('Cannot read messages for a missing session.'); };
  await assert.rejects(compactStoredWorkOrderForStatus(store, order), /missing session/);
  const missingError = store.listMessagePage;
  store.listMessagePage = async () => {
    await store.deleteSession('s_original');
    return missingError();
  };
  assert.equal((await compactStoredWorkOrderForStatus(store, order)).latestResultPreview, 'Delivery B');
  assert.equal((await compactStoredWorkOrderForStatus(store, order)).latestResultPreview, 'Delivery B');
  await store.createSession({ sessionId: 's_original', memberId: 'owner' });
  for (const statusCode of [403, 404, 503]) {
    const error = Object.assign(new Error('Message storage failed'), { statusCode });
    store.listMessagePage = async () => { throw error; };
    await assert.rejects(compactStoredWorkOrderForStatus(store, order), (caught) => caught === error);
  }
  store.listMessagePage = async () => {
    await store.deleteSession('s_original');
    throw Object.assign(new Error('Message row disappeared'), { statusCode: 404 });
  };
  assert.equal((await compactStoredWorkOrderForStatus(store, order)).latestResultPreview, 'Delivery B');
});

test('compact workOrder survives deletion before Azure history indexing begins', async () => {
  const { order } = await compactHistoryFixture();
  let first = true;
  const store = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    getSession: async () => {
      if (!first) return null;
      first = false;
      return { sessionId: 's_original', messageSeq: 0 };
    },
    messagesTable: { async getEntity() { throw Object.assign(new Error('Missing'), { statusCode: 404 }); } },
  });
  assert.equal((await compactStoredWorkOrderForStatus(store, order)).latestResultPreview, 'Delivery B');
});

async function compactHistoryFixture() {
  const store = new MemoryStore();
  await store.createSession({ sessionId: 's_original', memberId: 'owner' });
  const startedAt = '2026-01-01T12:00:00Z';
  const originalAt = '2026-01-01T12:05:00Z';
  const completedAt = '2026-01-01T12:07:00Z';
  const order = {
    appends: [{ turnId: 't_append', status: 'failed', completedAt }],
    nodes: {
      a: { execSessionId: 's_original', turnId: 't_original', startedAt, completedAt, resultPreview: 'Delivery A' },
      b: { completedAt: '2026-01-01T12:04:00Z', resultPreview: 'Delivery B' },
    },
  };
  return { store, order, originalAt };
}

test('execution history reports only the bound worker and append status, without offering execution sessions as favorites', async (t) => {
  for (const [name, value] of Object.entries({ HUB_SESSION_SECRET: 'fixture-execution-history', HUB_OWNER_GITHUB_LOGIN: 'example-owner' })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  const memberId = 'owner';
  const hostId = 'worker';
  const { sessionId: roomId } = await store.createSession({ memberId, hostId, isSuperMaster: true });
  const workOrderId = 'order';
  const execution = await store.createSession({ memberId, hostId, workOrderId, workOrderRoomId: roomId });
  const direct = await store.createSession({ memberId, hostId, title: '[派单] not an execution', sourceSessionId: roomId });
  const room = await store.createSession({ memberId, kind: 'room' });
  const headers = { cookie: buildSessionCookie(signSessionToken(memberId), { secure: false }).split(';')[0] };
  const history = (sessionId) => handleListMessages({ headers, params: { sessionId }, url: 'http://localhost/?limit=60' });
  await store.appendMessage(execution.sessionId, { role: 'user', content: 'Dispatch instruction' });
  await store.appendMessage(execution.sessionId, { role: 'assistant', content: 'Worker result' });
  await store.createWorkOrder(roomId, {
    workOrderId, status: 'running', targetHostIds: [hostId, 'other'],
    nodes: { [hostId]: { execSessionId: execution.sessionId, status: 'running' }, other: { status: 'running' } },
    appends: [],
  });
  const first = await history(execution.sessionId);
  assert.equal(first.status, 200);
  assert.equal(first.jsonBody.workOrderExecutionState, 'active');
  assert.deepEqual(first.jsonBody.messages.map((message) => message.content), ['Dispatch instruction', 'Worker result']);
  const updateExecution = (edit) => store.mutateWorkOrder(roomId, workOrderId, (order) => ({ patch: edit(order) }));
  await updateExecution((order) => ({
    ...order, nodes: { ...order.nodes, [hostId]: { ...order.nodes[hostId], status: 'completed' } },
  }));
  assert.equal((await history(execution.sessionId)).jsonBody.workOrderExecutionState, 'ended', 'another worker is still running');
  await updateExecution((order) => ({
    ...order, appends: [{ status: 'queued', targetHostId: hostId, execSessionId: execution.sessionId }],
  }));
  assert.equal((await history(execution.sessionId)).jsonBody.workOrderExecutionState, 'active');
  await updateExecution((order) => ({ ...order, status: 'stopped' }));
  assert.equal((await history(execution.sessionId)).jsonBody.workOrderExecutionState, 'ended');
  for (const id of [direct.sessionId, room.sessionId, roomId]) {
    assert.equal((await history(id)).jsonBody.workOrderExecutionState, undefined);
  }
  const resolveFavorite = createFavoriteResolver({ role: 'owner', memberId }, [direct, execution], {
    hostMap: new Map([[hostId, { hostId }]]), nodeMap: new Map(),
  });
  assert.equal(resolveFavorite({ key: JSON.stringify([execution.sessionId]) }), null);
  assert.equal(resolveFavorite({ key: JSON.stringify([direct.sessionId]) }).sessionId, direct.sessionId);
});

test('workOrders status views filter before limiting and keep ledger text out of compact responses', async (t) => {
  const env = { HUB_SESSION_SECRET: 'fixture-work-order-status', HUB_OWNER_GITHUB_LOGIN: 'example-owner' };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  const { sessionId: roomId } = await store.createSession({ kind: 'room', memberId: 'owner' });
  const headers = { cookie: buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0] };
  const large = 'Long ledger body. '.repeat(4000);
  const newest = new Date(Date.now() - 86400000).toISOString();
  const recent = new Date(Date.now() - 60000).toISOString();
  await store.createSession({ sessionId: 's_legacy', memberId: 'owner', hostId: 'worker', sourceSessionId: roomId });
  await store.createSession({ sessionId: 's_old_exec', memberId: 'owner', hostId: 'worker', sourceSessionId: roomId,
    workOrderId: 'wo_old_linked', workOrderRoomId: roomId });
  await store.createWorkOrder(roomId, {
    workOrderId: 'wo_old_linked', roomId, status: 'completed', createdAt: newest,
    nodes: { worker: { status: 'completed', execSessionId: 's_old_exec' } },
  });
  const { sessionId: previewSession } = await store.createSession({ memberId: 'owner', hostId: 'worker' });
  const originalDeliveryTime = new Date(Date.parse(recent) - 1000).toISOString();
  await store.appendMessage(previewSession, {
    role: 'user', turnId: 't_original', content: buildWorkOrderPrompt({ workOrder: {} }), createdAt: newest,
  });
  await store.appendMessage(previewSession, {
    role: 'assistant', turnId: 't_original', content: 'Latest actual delivery', createdAt: originalDeliveryTime,
  });
  await store.createWorkOrder(roomId, {
    workOrderId: 'wo_pending', roomId, status: 'completed', verificationStatus: 'verifying',
    createdAt: newest, title: 'Pending verification', prompt: large, acceptanceCriteria: [large],
    verificationHistory: [{ evidence: large }], configSnapshot: { executionMode: 'autopilot', instruction: large },
    continuationOf: { roomId, workOrderId: 'wo_previous', context: large },
    pivotRoot: { roomId, workOrderId: 'wo_root', context: large },
    appends: [{ status: 'completed', completedAt: recent, content: large, resultPreview: large, error: large }],
    nodes: { worker: { hostId: 'worker', status: 'completed', completedAt: newest, resultPreview: 'Older result', error: `Older error: ${large}` } },
  });
  for (const [workOrderId, status, extra] of [
    ['wo_append', 'failed', { appends: [{ status: 'queued' }] }],
    ['wo_resolved', 'completed', { verificationStatus: 'verifying', humanResolvedAt: newest }],
    ['wo_stopped', 'stopped', { verificationStatus: 'reworking' }],
    ['wo_running', 'running', {}],
    ['wo_rework_pending', 'completed', { verificationStatus: 'rejected', verificationReworkPending: true }],
    ...['partial', 'blocked', 'offline', 'timed_out'].map((status) => [`wo_${status}`, status, {}]),
    ['wo_preview', 'partial', {
      appends: [{ status: 'failed', completedAt: recent, error: 'Append failed' }],
      nodes: {
        first: { status: 'failed', startedAt: newest, completedAt: recent, resultPreview: 'Old delivery' },
        second: { status: 'completed', completedAt: new Date(Date.parse(recent) - 1000).toISOString(), resultPreview: 'New delivery' },
      },
    }],
    ['wo_preview_history', 'partial', {
      appends: [{ status: 'failed', completedAt: recent, error: 'Append failed' }],
      nodes: {
        first: { status: 'failed', startedAt: newest, completedAt: recent, execSessionId: previewSession, resultPreview: 'Latest actual delivery' },
        second: { status: 'completed', completedAt: new Date(Date.parse(recent) - 2000).toISOString(), resultPreview: 'Earlier delivery' },
      },
    }],
  ]) {
    await store.createWorkOrder(roomId, { workOrderId, roomId, status, createdAt: newest, ...extra });
  }
  for (let i = 0; i < 50; i++) {
    await store.createWorkOrder(roomId, { workOrderId: `wo_done_${i}`, roomId, status: 'completed', createdAt: recent });
  }
  const request = (query = '', workOrderId) => ({
    ...makeReq({ headers, params: { sessionId: roomId, workOrderId } }),
    url: `http://localhost/work-orders?${query}`,
  });
  const list = async (query) => {
    const response = await handleListWorkOrders(request(query));
    assert.equal(response.status, 200);
    return response.jsonBody;
  };
  const active = await list('compact=1&status=active');
  assert.equal(active.totalCount, 4);
  assert.equal(active.compact, true);
  assert.equal(active.truncated, false);
  assert.deepEqual(active.workOrders.map((wo) => wo.workOrderId).sort(), ['wo_append', 'wo_pending', 'wo_rework_pending', 'wo_running']);
  const pending = active.workOrders.find((wo) => wo.workOrderId === 'wo_pending');
  assert.equal(pending.executionMode, 'autopilot');
  assert.equal(pending.summary, undefined);
  assert.equal(pending.acceptanceCriteriaCount, 1);
  assert.equal(pending.appendCount, 1);
  assert.equal(pending.latestAppendStatus, 'completed');
  assert.deepEqual(pending.continuationOf, { roomId, workOrderId: 'wo_previous' });
  assert.deepEqual(pending.pivotRoot, { roomId, workOrderId: 'wo_root' });
  assert.equal(pending.latestResultPreview, large.trim().slice(0, 120));
  assert.equal(pending.latestError, large.trim().slice(0, 80));
  assert.equal(pending.nodes.worker.error, undefined);
  assert.equal('resultPreview' in pending.nodes.worker, false);
  assert.ok(JSON.stringify(pending).length < 2000);

  const terminal = await list('compact=true&status=terminal&limit=1');
  assert.equal(terminal.totalCount, 60);
  assert.equal(terminal.truncated, true);
  assert.deepEqual(terminal.workOrders.map((wo) => wo.workOrderId), ['legacy_s_legacy']);
  assert.equal('configSnapshot' in terminal.workOrders[0], false);
  const preview = await handleGetWorkOrder(request('compact=1', 'wo_preview'));
  assert.equal(preview.jsonBody.workOrder.latestResultPreview, 'New delivery');
  assert.equal(preview.jsonBody.workOrder.latestError, 'Append failed');
  const recoveredPreview = await handleGetWorkOrder(request('compact=1', 'wo_preview_history'));
  assert.equal(recoveredPreview.jsonBody.workOrder.latestResultPreview, 'Latest actual delivery');
  assert.equal((await list('compact=1')).workOrders.length, 12);
  const fullList = await list();
  assert.equal(fullList.workOrders.length, 52);
  assert.ok(fullList.workOrders.some((wo) => wo.workOrderId === 'legacy_s_legacy' && wo.recoveredFromSession));
  assert.ok(fullList.workOrders.some((wo) => wo.workOrderId === 'wo_old_linked' && wo.recoveredFromSession));
  assert.equal((await list('limit=50')).workOrders.length, 50);
  assert.equal(fullList.compact, false);
  assert.equal(fullList.totalCount, 64);
  assert.equal((await list('status=active')).workOrders.find((wo) => wo.workOrderId === 'wo_pending').prompt, large);
  for (const [workOrderId, createdAt] of [['wo_queue_old', newest], ['wo_queue_new', recent]]) {
    await store.createWorkOrder(roomId, { workOrderId, roomId, status: 'queued_blocked', createdAt });
  }
  const queued = await list('status=queued_blocked&compact=1');
  assert.equal(queued.totalCount, 2);
  assert.equal(queued.truncated, false);
  assert.deepEqual(queued.workOrders.map(({ workOrderId, status }) => [workOrderId, status]), [
    ['wo_queue_new', 'queued_blocked'], ['wo_queue_old', 'queued_blocked'],
  ]);
  const limited = await list('status=queued_blocked&limit=1');
  assert.equal(limited.truncated, true);
  assert.equal(limited.totalCount, 2);
  assert.deepEqual(limited.workOrders.map(({ workOrderId }) => workOrderId), ['wo_queue_new']);
  for (const [query, code] of [
    ['status=', 'INVALID_STATUS_FILTER'], ['status=running', 'INVALID_STATUS_FILTER'],
    ...['', '0', '-1', '51', '1.5', '1e1'].map((value) => [`limit=${value}`, 'INVALID_LIMIT']),
  ]) {
    const response = await handleListWorkOrders(request(query));
    assert.equal(response.status, 400, query);
    assert.equal(response.jsonBody.code, code, query);
  }
  const full = await handleGetWorkOrder(request('', 'wo_pending'));
  const compact = await handleGetWorkOrder(request('compact=1', 'wo_pending'));
  assert.equal(full.jsonBody.workOrder.prompt, large);
  assert.deepEqual(full.jsonBody.summary.acceptanceCriteria, [large]);
  assert.deepEqual(compact.jsonBody.summary, compact.jsonBody.workOrder.summary);
  assert.equal(compact.jsonBody.summary.acceptanceCriteriaCount, 1);
  assert.equal(compact.jsonBody.workOrder.latestResultPreview, large.slice(0, 240));
  assert.equal(compact.jsonBody.workOrder.nodes.worker.error, `Older error: ${large}`.slice(0, 240));
});

test('work-order summaries preserve lifecycle status without nodes and still aggregate execution', () => {
  const queued = { nodes: {}, targetHostIds: ['worker'] };
  assert.deepEqual(['queued_blocked', 'blocked', 'cancelled', 'stopped'].map((status) =>
    summarizeWorkOrder({ ...queued, status }).status), ['queued_blocked', 'blocked', 'cancelled', 'stopped']);
  assert.equal(summarizeWorkOrder(queued).status, 'failed');
  const executing = { status: 'completed', nodes: { worker: { status: 'completed' } } };
  assert.equal(summarizeWorkOrder({ ...executing, appends: [{ status: 'running' }] }).status, 'running');
});

test('workOrders pure helpers: derives aggregate status and builds frozen snapshot prompt', () => {
  assert.equal(deriveWorkOrderStatus({ a: { status: 'running' }, b: { status: 'completed' } }), 'running');
  assert.equal(deriveWorkOrderStatus({ a: { status: 'completed' }, b: { status: 'completed' } }), 'completed');
  assert.equal(deriveWorkOrderStatus({ a: { status: 'completed' }, b: { status: 'failed' } }), 'partial');
  assert.equal(deriveWorkOrderStatus({ a: { status: 'timed_out' }, b: { status: 'timed_out' } }), 'timed_out');
  assert.equal(deriveWorkOrderStatus({ a: { status: 'offline' } }), 'offline');
  assert.equal(deriveWorkOrderStatus({ a: { status: 'failed' }, b: { status: 'offline' } }), 'failed');

  const prompt = buildWorkOrderPrompt({
    workOrder: {
      workOrderId: 'wo_1',
      title: '落地派单工作台',
      prompt: '实现前后端闭环',
      sourceSnippet: '全员一致赞成',
      configSnapshot: {
        executionMode: 'readonly',
        projectRepo: { repo: 'example-owner/web-agent-hub', ref: 'main' },
        baselineRef: 'main',
        baselineCommit: 'abcdef1234567890',
      },
    },
    nodeSnapshot: {
      workspacePath: 'C:\\repo\\web-agent-hub',
      rolePrompt: '前端架构师',
    },
    roomTitle: '架构讨论群',
  });
  assert.match(prompt, /只读分析/);
  assert.match(prompt, /example-owner\/web-agent-hub/);
  assert.match(prompt, /abcdef123456/);
  assert.match(prompt, /锁定工作区/);
  assert.match(prompt, /前端架构师/);

  const summary = formatWorkOrderCompletionSummary({
    title: '落地派单工作台',
    status: 'partial',
    targetHostIds: ['node-a', 'node-b'],
    nodes: {
      'node-a': { displayName: '节点A', status: 'completed', resultPreview: '已完成并通过测试' },
      'node-b': { displayName: '节点B', status: 'failed', error: '本地仓库不匹配' },
    },
  });
  assert.match(summary, /部分完成/);
  assert.match(summary, /节点A/);
  assert.match(summary, /节点B/);
  assert.match(summary, /本地仓库不匹配/);
});

test('workOrders API: single-assignee enforcement, frozen snapshot, fail-closed workspace check, completion summary, retry, host-offline liveness fallback, and legacy multi-node compatibility', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-work-orders-secret-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'node-ok': 'tok-ok',
    'node-mismatch': 'tok-mis',
    'node-off': 'tok-off',
  });
  process.env.HUB_WORK_ORDER_OFFLINE_GRACE_MS = '60000';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;

  const store = new MemoryStore();
  await store.upsertHost({
    hostId: 'node-ok',
    displayName: '家里 DSH 助手',
    adapterType: 'dsh',
    machine: 'HOME-PC',
    models: ['gpt-5.4'],
    workspaceTree: [
      {
        workspaceId: 'ws_ok',
        title: 'web-agent-hub',
        path: 'C:\\Users\\example-owner\\web-agent-hub',
        git: {
          repo: 'example-owner/web-agent-hub',
          branch: 'main',
          commit: '1111222233334444',
          dirty: false,
        },
      },
    ],
  });
  await store.upsertHost({
    hostId: 'node-mismatch',
    displayName: '妈妈电脑-copilot',
    adapterType: 'copilot-cli',
    machine: 'MOM-PC',
    models: ['claude-sonnet-4'],
    workspaceTree: [
      {
        workspaceId: 'ws_other',
        title: 'other-repo',
        path: 'C:\\Users\\mom\\other-repo',
        git: {
          repo: 'example-owner/other-repo',
          branch: 'main',
          commit: '9999888877776666',
          dirty: false,
        },
      },
    ],
  });
  // node-off is intentionally offline
  store.hosts.set('node-off', {
    hostId: 'node-off',
    displayName: '离线节点',
    adapterType: 'copilot-cli',
    machine: 'OFF-PC',
    lastSeenAt: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
    workspaceTree: [
      {
        workspaceId: 'ws_off',
        title: 'web-agent-hub',
        path: 'D:\\work\\web-agent-hub',
        git: {
          repo: 'example-owner/web-agent-hub',
          branch: 'main',
          commit: '1111222233334444',
          dirty: false,
        },
      },
    ],
  });

  await store.saveAgentNode({ agentId: 'node-ok', displayName: '家里 DSH 助手', adapterType: 'dsh', allowedMembers: ['owner', 'kid'], tokenHash: 'h1' });
  await store.saveAgentNode({ agentId: 'node-mismatch', displayName: '妈妈电脑-copilot', adapterType: 'copilot-cli', allowedMembers: ['owner', 'kid'], tokenHash: 'h2' });
  await store.saveAgentNode({ agentId: 'node-off', displayName: '离线节点', adapterType: 'copilot-cli', allowedMembers: ['owner', 'kid'], tokenHash: 'h3' });
  resetStoreForTest(store);

  const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
  const kidCookie = buildSessionCookie(signSessionToken('kid'), { secure: false }).split(';')[0];

  try {
    // 1. Create a project discussion room bound to example-owner/web-agent-hub
    const roomRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: {
          kind: 'room',
          title: '项目方案群',
          participants: ['node-ok', 'node-mismatch', 'node-off'],
          leadHostId: 'node-ok',
          projectRepo: { repo: 'example-owner/web-agent-hub', ref: 'main' },
          participantConfigs: {
            'node-ok': { model: 'gpt-5.4', rolePrompt: '主力实现' },
            'node-mismatch': { model: 'claude-sonnet-4', rolePrompt: '辅助验证' },
          },
        },
      }),
    );
    assert.equal(roomRes.status, 201);
    const roomId = roomRes.jsonBody.session.sessionId;

    // 2a. Reject multiple targetHostIds with 400
    const multiTargetRes = await handleCreateWorkOrder(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: roomId },
        body: {
          title: '多人派单应被拦截',
          prompt: '尝试同时派给多个人',
          targetHostIds: ['node-ok', 'node-mismatch'],
          executionMode: 'hitl',
        },
      }),
    );
    assert.equal(multiTargetRes.status, 400);
    assert.match(multiTargetRes.jsonBody.error, /仅支持指定 1 位执行人/);

    // 2b. Create a single-target WorkOrder via targetHostId (ready node)
    const createRes = await handleCreateWorkOrder(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: roomId },
        body: {
          title: '实现派单标签页',
          prompt: '按全员共识实现派单工作台并验证',
          targetHostId: 'node-ok',
          executionMode: 'hitl',
          sourceMessageId: 'msg_src_1',
          sourceTurnId: 'turn_src_1',
          sourceSnippet: '全员一致赞成给群聊绑定派单标签页',
        },
      }),
    );
    assert.equal(createRes.status, 201);
    const wo = createRes.jsonBody.workOrder;
    assert.ok(wo.workOrderId);
    assert.equal(wo.status, 'running');
    assert.deepEqual(wo.targetHostIds, ['node-ok']);
    assert.equal(wo.sourceMessageId, 'msg_src_1');
    assert.equal(wo.configSnapshot.executionMode, 'hitl');
    assert.equal(wo.configSnapshot.projectRepo.repo, 'example-owner/web-agent-hub');
    assert.equal(wo.configSnapshot.baselineCommit, '1111222233334444');
    assert.equal(wo.configSnapshot.nodes['node-ok'].workspacePath, 'C:\\Users\\example-owner\\web-agent-hub');
    assert.equal(wo.configSnapshot.nodes['node-ok'].model, 'gpt-5.4');
    assert.equal(wo.nodes['node-ok'].status, 'running');
    assert.ok(wo.nodes['node-ok'].execSessionId);

    // Fail-closed workspace check on mismatched node -> explicit blocking NO_MATCHING_WORKSPACE
    const mismatchRes = await handleCreateWorkOrder(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: roomId },
        body: {
          title: '仓库不匹配校验',
          prompt: '检查仓库校验',
          targetHostId: 'node-mismatch',
          executionMode: 'hitl',
        },
      }),
    );
    assert.equal(mismatchRes.status, 409);
    assert.equal(mismatchRes.jsonBody.code, 'NO_MATCHING_WORKSPACE');
    assert.match(mismatchRes.jsonBody.error, /未初始化项目仓库|工作目录/);

    // Offline node on projectRepo room -> explicit blocking TARGET_HOST_OFFLINE
    const offlineBlockedRes = await handleCreateWorkOrder(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: roomId },
        body: {
          title: '离线节点派单',
          prompt: '离线节点任务',
          targetHostIds: ['node-off'],
          executionMode: 'hitl',
        },
      }),
    );
    assert.equal(offlineBlockedRes.status, 409);
    assert.equal(offlineBlockedRes.jsonBody.code, 'TARGET_HOST_OFFLINE');

    // Seed an existing offline workOrder to verify retry and liveness fallback behavior
    const offlineWo = await store.createWorkOrder(roomId, {
      workOrderId: 'wo_seeded_offline',
      roomId,
      title: '离线节点派单',
      prompt: '离线节点任务',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: 'offline',
      configSnapshot: {
        executionMode: 'hitl',
        projectRepo: { repo: 'example-owner/web-agent-hub', ref: 'main' },
        nodes: {
          'node-off': {
            hostId: 'node-off',
            displayName: '离线节点',
            adapterType: 'copilot-cli',
            workspaceId: 'ws_off',
            workspacePath: 'D:\\work\\web-agent-hub',
          },
        },
      },
      targetHostIds: ['node-off'],
      nodes: {
        'node-off': {
          hostId: 'node-off',
          displayName: '离线节点',
          adapterType: 'copilot-cli',
          status: 'offline',
          attempt: 1,
          error: '节点当前离线',
        },
      },
      appends: [],
      batchAttempt: 1,
      summaryAttempt: 1,
    });

    // Single clickable status card posted into room discussion stream for wo
    const roomMsgs1 = await handleListMessages(
      makeReq({ headers: { cookie: ownerCookie }, params: { sessionId: roomId } }),
    );
    const woCards = roomMsgs1.jsonBody.messages.filter(
      (m) => m.role === 'system' && m.dispatchMeta && m.dispatchMeta.workOrderId === wo.workOrderId,
    );
    assert.equal(woCards.length, 1);
    assert.equal(woCards[0].dispatchMeta.kind, 'work_order');

    // 3. Backing execution session finishes its turn -> node-ok becomes completed & summary flows back to room
    const execSessionId = wo.nodes['node-ok'].execSessionId;
    const appendRes = await handleAppendMessage(
      makeReq({
        headers: {
          'x-hub-host-token': 'tok-ok',
          'x-hub-host-id': 'node-ok',
        },
        params: { sessionId: execSessionId },
        body: {
          role: 'assistant',
          turnId: wo.nodes['node-ok'].turnId,
          durationMs: 42,
          content: '已完成前后端改造，npm run test:ci 全部通过。',
          effectiveModel: 'gpt-5.4',
        },
      }),
    );
    assert.equal(appendRes.status, 201);

    const listAfterDone = await handleListWorkOrders(
      makeReq({ headers: { cookie: ownerCookie }, params: { sessionId: roomId } }),
    );
    assert.equal(listAfterDone.status, 200);
    const woAfterDone = listAfterDone.jsonBody.workOrders.find((w) => w.workOrderId === wo.workOrderId);
    assert.equal(woAfterDone.status, 'completed');
    assert.equal(woAfterDone.nodes['node-ok'].status, 'completed');
    assert.match(woAfterDone.nodes['node-ok'].resultPreview, /全部通过/);

    // Completion summary message flowed back to the room discussion stream
    const roomMsgs2 = await handleListMessages(
      makeReq({ headers: { cookie: ownerCookie }, params: { sessionId: roomId } }),
    );
    const summaryMsgs = roomMsgs2.jsonBody.messages.filter(
      (m) => m.role === 'system' && m.dispatchMeta && m.dispatchMeta.kind === 'work_order_summary' && m.dispatchMeta.workOrderId === wo.workOrderId,
    );
    assert.equal(summaryMsgs.length, 1);
    assert.match(summaryMsgs[0].content, /全部完成/);

    // 4. Bring node-off online with matching workspace, then retry offlineWo
    await store.upsertHost({
      hostId: 'node-off',
      displayName: '离线节点',
      adapterType: 'copilot-cli',
      machine: 'OFF-PC',
      models: ['gpt-5.4'],
      workspaceTree: [
        {
          workspaceId: 'ws_off',
          title: 'web-agent-hub',
          path: 'D:\\work\\web-agent-hub',
          git: {
            repo: 'example-owner/web-agent-hub',
            branch: 'main',
            commit: '1111222233334444',
            dirty: false,
          },
        },
      ],
    });

    const retryRes = await handleRetryWorkOrder(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: roomId, workOrderId: offlineWo.workOrderId },
        body: { hostIds: ['node-off'] },
      }),
    );
    assert.equal(retryRes.status, 202);
    assert.deepEqual(retryRes.jsonBody.retriedHostIds, ['node-off']);
    const woAfterRetry = retryRes.jsonBody.workOrder;
    assert.equal(woAfterRetry.status, 'running');
    assert.equal(woAfterRetry.nodes['node-off'].status, 'running');
    assert.equal(woAfterRetry.nodes['node-off'].attempt, 2);

    // 5a. Long-running task on an online host MUST NEVER be timed out (even if started long ago or has a legacy deadlineAt)
    assert.equal(woAfterRetry.nodes['node-off'].deadlineAt, '');
    await store.mutateWorkOrder(roomId, offlineWo.workOrderId, (curr) => ({
      patch: {
        nodes: {
          ...curr.nodes,
          'node-off': {
            ...curr.nodes['node-off'],
            startedAt: new Date(Date.now() - 125 * 60 * 1000).toISOString(),
            deadlineAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
          },
        },
      },
    }));
    await store.upsertHost({
      hostId: 'node-off',
      activeTurnIds: [woAfterRetry.nodes['node-off'].turnId],
      turnActivity: [{ turnId: woAfterRetry.nodes['node-off'].turnId, lastActivityAt: Date.now() - 1000 }],
    });
    const listWhileOnline = await handleListWorkOrders(
      makeReq({ headers: { cookie: ownerCookie }, params: { sessionId: roomId } }),
    );
    const woWhileOnline = listWhileOnline.jsonBody.workOrders.find((w) => w.workOrderId === offlineWo.workOrderId);
    assert.equal(woWhileOnline.nodes['node-off'].status, 'running');
    assert.equal(woWhileOnline.status, 'running');

    // 5b. Host goes offline beyond grace period -> reconciled to offline (never timed_out)
    const offHost = store.hosts.get('node-off');
    store.hosts.set('node-off', {
      ...offHost,
      lastSeenAt: new Date(Date.now() - 2 * 60 * 1000).toISOString(),
    });
    const listAfterOffline = await handleListWorkOrders(
      makeReq({ headers: { cookie: ownerCookie }, params: { sessionId: roomId } }),
    );
    const woOffline = listAfterOffline.jsonBody.workOrders.find((w) => w.workOrderId === offlineWo.workOrderId);
    assert.equal(woOffline.nodes['node-off'].status, 'offline');
    assert.match(woOffline.nodes['node-off'].error, /宿主机离线/);
    assert.equal(woOffline.status, 'offline');
    const disconnected = woOffline.nodes['node-off'];
    assert.equal((await store.getSession(disconnected.execSessionId)).queueActiveTurns?.[disconnected.turnId], undefined);
    assert.equal(await store.getPendingTurn('node-off', disconnected.turnId), null);

    // 5c. If the host recovers and submits the same turnId result later, node self-heals to completed
    const lateReplyRes = await handleAppendMessage(
      makeReq({
        headers: {
          'x-hub-host-token': 'tok-off',
          'x-hub-host-id': 'node-off',
        },
        params: { sessionId: woAfterRetry.nodes['node-off'].execSessionId },
        body: {
          role: 'assistant',
          turnId: woAfterRetry.nodes['node-off'].turnId,
          durationMs: 42,
          content: '状态：完成\n恢复上线后回传最终结果。\n证据：测试全部通过',
          effectiveModel: 'gpt-5.4',
        },
      }),
    );
    assert.equal(lateReplyRes.status, 201);
    const listAfterHeal = await handleListWorkOrders(
      makeReq({ headers: { cookie: ownerCookie }, params: { sessionId: roomId } }),
    );
    const woHealed = listAfterHeal.jsonBody.workOrders.find((w) => w.workOrderId === offlineWo.workOrderId);
    assert.equal(woHealed.nodes['node-off'].status, 'completed');
    assert.match(woHealed.nodes['node-off'].resultPreview, /恢复上线后回传最终结果/);

    // 6. Legacy multi-node work order remains readable and supports partial retry preserving completed nodes
    await store.upsertHost({
      hostId: 'node-off',
      displayName: '离线节点',
      adapterType: 'copilot-cli',
      machine: 'OFF-PC',
      models: ['gpt-5.4'],
      workspaceTree: [
        {
          workspaceId: 'ws_off',
          title: 'web-agent-hub',
          path: 'D:\\work\\web-agent-hub',
          git: { repo: 'example-owner/web-agent-hub', branch: 'main', commit: '1111222233334444', dirty: false },
        },
      ],
    });
    const legacyWo = await store.createWorkOrder(roomId, {
      workOrderId: 'wo_legacy_multi_1',
      roomId,
      title: '历史多节点旧工单',
      prompt: '历史遗留多节点任务',
      status: 'partial',
      createdAt: new Date(Date.now() - 60000).toISOString(),
      updatedAt: new Date(Date.now() - 60000).toISOString(),
      targetHostIds: ['node-ok', 'node-off'],
      configSnapshot: {
        executionMode: 'hitl',
        projectRepo: { repo: 'example-owner/web-agent-hub', ref: 'main' },
        nodes: {
          'node-ok': { hostId: 'node-ok', displayName: '家里 DSH 助手', adapterType: 'dsh', model: 'gpt-5.4', workspaceId: 'ws_ok', workspacePath: 'C:\\Users\\example-owner\\web-agent-hub' },
          'node-off': { hostId: 'node-off', displayName: '离线节点', adapterType: 'copilot-cli', model: 'gpt-5.4', workspaceId: 'ws_off', workspacePath: 'D:\\work\\web-agent-hub' },
        },
      },
      nodes: {
        'node-ok': { hostId: 'node-ok', displayName: '家里 DSH 助手', status: 'completed', attempt: 1, resultPreview: '已完成' },
        'node-off': { hostId: 'node-off', displayName: '离线节点', status: 'failed', attempt: 1, error: '临时失败' },
      },
      batchAttempt: 1,
      summaryAttempt: 1,
    });
    const listWithLegacy = await handleListWorkOrders(
      makeReq({ headers: { cookie: ownerCookie }, params: { sessionId: roomId } }),
    );
    assert.ok(listWithLegacy.jsonBody.workOrders.some((w) => w.workOrderId === legacyWo.workOrderId && w.targetHostIds.length === 2));

    const legacyRetryRes = await handleRetryWorkOrder(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: roomId, workOrderId: legacyWo.workOrderId },
        body: { hostIds: ['node-ok', 'node-off'] }, // completed node-ok MUST be preserved!
      }),
    );
    assert.equal(legacyRetryRes.status, 202);
    assert.deepEqual(legacyRetryRes.jsonBody.retriedHostIds, ['node-off']);
    assert.equal(legacyRetryRes.jsonBody.workOrder.nodes['node-ok'].status, 'completed');
    assert.equal(legacyRetryRes.jsonBody.workOrder.nodes['node-ok'].attempt, 1);
    assert.equal(legacyRetryRes.jsonBody.workOrder.nodes['node-off'].status, 'running');
    assert.equal(legacyRetryRes.jsonBody.workOrder.nodes['node-off'].attempt, 2);

    // 7. Kid role cannot escalate to autopilot (clamped to hitl)
    const kidWoRes = await handleCreateWorkOrder(
      makeReq({
        headers: { cookie: kidCookie },
        params: { sessionId: roomId },
        body: {
          title: 'Kid 权限边界测试',
          prompt: '检查代码结构',
          targetHostId: 'node-ok',
          executionMode: 'autopilot',
        },
      }),
    );
    assert.equal(kidWoRes.status, 201);
    assert.equal(kidWoRes.jsonBody.workOrder.configSnapshot.executionMode, 'hitl');
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('workOrders API: supports per-target modelOverrides and defaults executionMode to autopilot', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-work-orders-model-override-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'node-ok': 'tok-ok' });
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;

  const store = new MemoryStore();
  await store.upsertHost({
    hostId: 'node-ok',
    displayName: 'Node OK',
    adapterType: 'copilot-cli',
    machine: 'PC-A',
    models: ['gpt-5.4', 'gemini-4-neon'],
    workspaceTree: [
      {
        workspaceId: 'ws-hub',
        title: 'example-owner/web-agent-hub',
        path: 'C:\\repo\\web-agent-hub',
        git: { repo: 'example-owner/web-agent-hub', branch: 'main', commit: 'abcdef1234567890', dirty: false },
      },
    ],
  });
  await store.saveAgentNode({ agentId: 'node-ok', displayName: 'Node OK', adapterType: 'copilot-cli', allowedMembers: ['owner'], tokenHash: 'h1' });
  resetStoreForTest(store);
  const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];

  try {
    const roomRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: {
          kind: 'room',
          title: '模型覆盖派单测试群',
          participants: ['node-ok'],
          participantConfigs: { 'node-ok': { model: 'gpt-5.4' } },
          projectRepo: { repo: 'example-owner/web-agent-hub', ref: 'main' },
        },
      }),
    );
    assert.equal(roomRes.status, 201);
    const roomId = roomRes.jsonBody.session.sessionId;

    const overrideWoRes = await handleCreateWorkOrder(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: roomId },
        body: {
          title: '指定模型派单测试',
          prompt: '使用指定模型完成验证',
          targetHostIds: ['node-ok'],
          modelOverrides: { 'node-ok': 'gemini-4-neon' },
        },
      }),
    );
    assert.equal(overrideWoRes.status, 201);
    assert.equal(overrideWoRes.jsonBody.workOrder.configSnapshot.executionMode, 'autopilot');
    assert.equal(overrideWoRes.jsonBody.workOrder.configSnapshot.nodes['node-ok'].model, 'gemini-4-neon');
    assert.equal(overrideWoRes.jsonBody.workOrder.nodes['node-ok'].model, 'gemini-4-neon');

    // Duplicate submission with identical payload deduplicates to existing workOrder (200)
    const dupRes = await handleCreateWorkOrder(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: roomId },
        body: {
          title: '指定模型派单测试',
          prompt: '使用指定模型完成验证',
          targetHostIds: ['node-ok'],
          modelOverrides: { 'node-ok': 'gemini-4-neon' },
        },
      }),
    );
    assert.equal(dupRes.status, 200);
    assert.equal(dupRes.jsonBody.deduplicated, true);
    assert.equal(dupRes.jsonBody.workOrder.workOrderId, overrideWoRes.jsonBody.workOrder.workOrderId);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('workOrders dispatch gate and idempotency helpers: stopped room, lead-only, high-risk, and dedup', () => {
  const stoppedGate = evaluateDispatchGate({
    session: { activeHopChain: { stopped: true } },
    prompt: '继续实现',
  });
  assert.equal(stoppedGate.allowed, false);
  assert.equal(stoppedGate.status, 409);
  assert.equal(stoppedGate.code, 'ROOM_STOPPED');

  const leadOnlyGate = evaluateDispatchGate({
    session: { leadHostId: 'lead-1' },
    dispatchSource: 'lead_auto',
    requestedByHostId: 'worker-2',
    prompt: '自动派单',
  });
  assert.equal(leadOnlyGate.allowed, false);
  assert.equal(leadOnlyGate.status, 403);
  assert.equal(leadOnlyGate.code, 'LEAD_ONLY_DISPATCH');

  const highRiskBlocked = evaluateDispatchGate({
    session: {},
    dispatchSource: 'lead_auto',
    prompt: '执行 git push --force 覆盖远端分支',
    explicitApproval: false,
  });
  assert.equal(highRiskBlocked.allowed, false);
  assert.equal(highRiskBlocked.code, 'HIGH_RISK_APPROVAL_REQUIRED');
  assert.ok(highRiskBlocked.detectedHighRiskActions.includes('force_push'));

  const highRiskApproved = evaluateDispatchGate({
    session: {},
    dispatchSource: 'lead_auto',
    prompt: '执行 git push --force 覆盖远端分支',
    explicitApproval: true,
  });
  assert.equal(highRiskApproved.allowed, true);

  const keyInfo = computeDispatchKey({
    roomId: 'room_1',
    title: '任务',
    prompt: '落地实现',
    targetHostIds: ['b', 'a'],
    executionMode: 'autopilot',
    taskType: 'implementation',
  });
  const keyInfoReordered = computeDispatchKey({
    roomId: 'room_1',
    title: '任务',
    prompt: '落地实现',
    targetHostIds: ['a', 'b'],
    executionMode: 'autopilot',
    taskType: 'implementation',
  });
  assert.equal(keyInfo.key, keyInfoReordered.key);
  assert.equal(keyInfo.explicit, false);

  const now = Date.now();
  const recentWo = { workOrderId: 'wo_1', dispatchKey: keyInfo.key, status: 'completed', createdAt: new Date(now - 5000).toISOString() };
  const oldWo = { workOrderId: 'wo_2', dispatchKey: keyInfo.key, status: 'completed', createdAt: new Date(now - 120000).toISOString() };
  assert.equal(findDuplicateWorkOrder([recentWo], keyInfo, now).workOrderId, 'wo_1');
  assert.equal(findDuplicateWorkOrder([oldWo], keyInfo, now), null);
});

test('Phase 1 Master orchestration API: list_agents, delegated dispatch/append/stop/status, hard-gates, idempotency, and peer-references', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-phase1-master-orchestration-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'lead-host': 'tok-lead',
    'slave-ok': 'tok-slave-ok',
    'slave-nomatch': 'tok-slave-nomatch',
    'outsider-host': 'tok-outsider',
  });
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;

  const store = new MemoryStore();
  await store.upsertHost({
    hostId: 'lead-host',
    displayName: '主控 Master',
    adapterType: 'dsh',
    machine: 'LEAD-PC',
    models: ['gpt-5.4'],
    workspaceTree: [],
  });
  await store.upsertHost({
    hostId: 'slave-ok',
    displayName: '执行节点 OK',
    adapterType: 'copilot-cli',
    machine: 'SLAVE-OK-PC',
    models: ['gpt-5.4'],
    workspaceTree: [
      {
        workspaceId: 'ws-hub',
        title: 'web-agent-hub',
        path: 'C:\\repo\\web-agent-hub',
        git: { repo: 'example-owner/web-agent-hub', branch: 'main', commit: '882f30c111111111', dirty: false },
      },
    ],
  });
  await store.upsertHost({
    hostId: 'slave-nomatch',
    displayName: '无仓库节点',
    adapterType: 'dsh',
    machine: 'SLAVE-NO-PC',
    models: ['gpt-5.4'],
    workspaceTree: [
      {
        workspaceId: 'ws-other',
        title: 'other-repo',
        path: 'C:\\repo\\other-repo',
        git: { repo: 'example-owner/other-repo', branch: 'main', commit: '2222222222222222', dirty: false },
      },
    ],
  });
  await store.upsertHost({
    hostId: 'outsider-host',
    displayName: '群外节点',
    adapterType: 'copilot-cli',
    machine: 'OUT-PC',
    models: ['gpt-5.4'],
    workspaceTree: [
      {
        workspaceId: 'ws-out',
        title: 'web-agent-hub',
        path: 'C:\\repo\\web-agent-hub',
        git: { repo: 'example-owner/web-agent-hub', branch: 'main', commit: '882f30c111111111', dirty: false },
      },
    ],
  });

  await store.saveAgentNode({ agentId: 'lead-host', displayName: '主控 Master', adapterType: 'dsh', allowedMembers: ['owner'], tokenHash: 'h1' });
  await store.saveAgentNode({ agentId: 'slave-ok', displayName: '执行节点 OK', adapterType: 'copilot-cli', allowedMembers: ['owner'], tokenHash: 'h2' });
  await store.saveAgentNode({ agentId: 'slave-nomatch', displayName: '无仓库节点', adapterType: 'dsh', allowedMembers: ['owner'], tokenHash: 'h3' });
  await store.saveAgentNode({ agentId: 'outsider-host', displayName: '群外节点', adapterType: 'copilot-cli', allowedMembers: ['owner'], tokenHash: 'h4' });
  resetStoreForTest(store);

  const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
  const leadHeaders = { 'x-hub-host-token': 'tok-lead', 'x-hub-host-id': 'lead-host' };
  const slaveHeaders = { 'x-hub-host-token': 'tok-slave-ok', 'x-hub-host-id': 'slave-ok' };

  try {
    // 1. Create room with projectRepo + lead-host + slave-ok + slave-nomatch
    const roomRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: {
          kind: 'room',
          title: 'Phase1 群聊',
          leadHostId: 'lead-host',
          participants: ['lead-host', 'slave-ok', 'slave-nomatch'],
          projectRepo: { repo: 'example-owner/web-agent-hub', ref: 'main' },
        },
      }),
    );
    assert.equal(roomRes.status, 201);
    const roomId = roomRes.jsonBody.session.sessionId;

    // Seed a human message and an assistant message in the room
    const humanMsg = await store.appendMessage(roomId, {
      role: 'user',
      content: '派给 SlaveOK 落地 Phase 1',
      senderType: 'member',
      senderId: 'owner',
      senderName: 'Owner',
    });
    const agentMsg = await store.appendMessage(roomId, {
      role: 'assistant',
      content: 'Slave 之间的对话',
      senderType: 'agent',
      senderId: 'slave-ok',
    });

    // 2. list_agents via Master delegation
    const agentsRes = await handleListRoomAgents(
      makeReq({
        headers: leadHeaders,
        params: { sessionId: roomId },
        query: { sourceMessageId: humanMsg.messageId },
      }),
    );
    assert.equal(agentsRes.status, 200);
    assert.equal(agentsRes.jsonBody.agents.length, 3);
    const okAgent = agentsRes.jsonBody.agents.find((a) => a.hostId === 'slave-ok');
    const noMatchAgent = agentsRes.jsonBody.agents.find((a) => a.hostId === 'slave-nomatch');
    assert.equal(okAgent.workspaceMatched, true);
    assert.equal(okAgent.online, true);
    assert.equal(noMatchAgent.workspaceMatched, false);

    // 3. Hard-gate rejections:
    // 3a. Non-lead host trying to delegate -> 403 LEAD_ONLY_DELEGATION
    const nonLeadRes = await handleCreateWorkOrder(
      makeReq({
        headers: slaveHeaders,
        params: { sessionId: roomId },
        body: {
          title: '越权派单',
          prompt: '非群主尝试派单',
          targetHostId: 'slave-ok',
          sourceMessageId: humanMsg.messageId,
        },
      }),
    );
    assert.equal(nonLeadRes.status, 403);
    assert.equal(nonLeadRes.jsonBody.code, 'LEAD_ONLY_DELEGATION');

    // 3b. Forged non-human sourceMessageId (assistant message) -> 403 HUMAN_SOURCE_MESSAGE_REQUIRED
    const forgedSourceRes = await handleCreateWorkOrder(
      makeReq({
        headers: leadHeaders,
        params: { sessionId: roomId },
        body: {
          title: '伪造来源',
          prompt: '冒充人类派单',
          targetHostId: 'slave-ok',
          sourceMessageId: agentMsg.messageId,
        },
      }),
    );
    assert.equal(forgedSourceRes.status, 403);
    assert.equal(forgedSourceRes.jsonBody.code, 'HUMAN_SOURCE_MESSAGE_REQUIRED');

    // 3c. Cross-room target host -> 403 SCOPE_VIOLATION
    const crossRoomRes = await handleCreateWorkOrder(
      makeReq({
        headers: leadHeaders,
        params: { sessionId: roomId },
        body: {
          title: '跨群派单',
          prompt: '派给群外节点',
          targetHostId: 'outsider-host',
          sourceMessageId: humanMsg.messageId,
        },
      }),
    );
    assert.equal(crossRoomRes.status, 403);
    assert.equal(crossRoomRes.jsonBody.code, 'SCOPE_VIOLATION');

    // 3d. Workspace mismatch -> 409 NO_MATCHING_WORKSPACE
    const noMatchDispatch = await handleCreateWorkOrder(
      makeReq({
        headers: leadHeaders,
        params: { sessionId: roomId },
        body: {
          title: '无目录节点',
          prompt: '硬派给没有代码的机器',
          targetHostId: 'slave-nomatch',
          sourceMessageId: humanMsg.messageId,
        },
      }),
    );
    assert.equal(noMatchDispatch.status, 409);
    assert.equal(noMatchDispatch.jsonBody.code, 'NO_MATCHING_WORKSPACE');

    // 4. Master delegated dispatch to slave-ok (hitl mode)
    const createRes = await handleCreateWorkOrder(
      makeReq({
        headers: leadHeaders,
        params: { sessionId: roomId },
        body: {
          title: 'Phase 1 实现',
          prompt: '先完成基础实现',
          targetHostId: 'slave-ok',
          executionMode: 'hitl',
          sourceMessageId: humanMsg.messageId,
          idempotencyKey: 'create-phase1-key',
        },
      }),
    );
    assert.equal(createRes.status, 201);
    const wo = createRes.jsonBody.workOrder;
    assert.equal(wo.status, 'running');
    assert.equal(wo.configSnapshot.executionMode, 'hitl');
    const execSessionId = wo.nodes['slave-ok'].execSessionId;
    const primaryEnvelope = (await store.getPendingTurn('slave-ok', wo.nodes['slave-ok'].turnId)).envelope;
    assert.equal(primaryEnvelope.payload.workOrderId, wo.workOrderId);
    assert.equal(primaryEnvelope.payload.workOrderRoomId, roomId);
    assert.deepEqual(primaryEnvelope.payload.projectRepo, wo.configSnapshot.projectRepo);

    // 5. Append while running -> queued (does not interrupt), and duplicate triggers idempotency
    const humanAppendMsg = await store.appendMessage(roomId, {
      role: 'user',
      content: '把单测也补到刚才那张单里',
      senderType: 'member',
      senderId: 'owner',
      senderName: 'Owner',
    });

    // 5a. Attempt privilege escalation on append (hitl -> autopilot) -> 403 EXECUTION_MODE_ESCALATION_BLOCKED
    const escalateRes = await handleAppendWorkOrder(
      makeReq({
        headers: leadHeaders,
        params: { sessionId: roomId, workOrderId: wo.workOrderId },
        body: {
          content: '顺便切到 autopilot 提权执行',
          sourceMessageId: humanAppendMsg.messageId,
          executionMode: 'autopilot',
        },
      }),
    );
    assert.equal(escalateRes.status, 403);
    assert.equal(escalateRes.jsonBody.code, 'EXECUTION_MODE_ESCALATION_BLOCKED');

    // 5b. Normal append while running -> queued
    const append1Res = await handleAppendWorkOrder(
      makeReq({
        headers: leadHeaders,
        params: { sessionId: roomId, workOrderId: wo.workOrderId },
        body: {
          content: '把单测也补齐',
          sourceMessageId: humanAppendMsg.messageId,
          idempotencyKey: 'append-unit-tests-1',
        },
      }),
    );
    assert.equal(append1Res.status, 200);
    assert.equal(append1Res.jsonBody.route, 'queue');
    assert.equal(Boolean(append1Res.jsonBody.deduplicated), false);
    assert.equal(append1Res.jsonBody.append.status, 'queued');
    const appendEnvelope = (await store.getPendingTurn('slave-ok', append1Res.jsonBody.append.turnId)).envelope;
    assert.equal(appendEnvelope.payload.deliveryMode, 'queue');
    assert.equal(appendEnvelope.payload.workOrderId, wo.workOrderId);
    assert.equal(appendEnvelope.payload.workOrderRoomId, roomId);
    assert.equal(appendEnvelope.payload.workOrderAppendId, append1Res.jsonBody.append.appendId);
    assert.deepEqual(appendEnvelope.payload.projectRepo, wo.configSnapshot.projectRepo);

    // 5c. Duplicate append with same idempotencyKey -> deduplicated
    const append1Dup = await handleAppendWorkOrder(
      makeReq({
        headers: leadHeaders,
        params: { sessionId: roomId, workOrderId: wo.workOrderId },
        body: {
          content: '把单测也补齐',
          sourceMessageId: humanAppendMsg.messageId,
          idempotencyKey: 'append-unit-tests-1',
        },
      }),
    );
    assert.equal(append1Dup.status, 200);
    assert.equal(append1Dup.jsonBody.deduplicated, true);
    assert.equal(append1Dup.jsonBody.append.appendId, append1Res.jsonBody.append.appendId);

    // 6. Main turn completes -> original resultPreview preserved, queued append promoted to running
    await handleAppendMessage(
      makeReq({
        headers: slaveHeaders,
        params: { sessionId: execSessionId },
        body: {
          role: 'assistant',
          turnId: wo.nodes['slave-ok'].turnId,
          durationMs: 42,
          content: '初始需求已完成。',
        },
      }),
    );
    const statusMid = await handleGetWorkOrder(
      makeReq({
        headers: leadHeaders,
        params: { sessionId: roomId, workOrderId: wo.workOrderId },
        query: { sourceMessageId: humanAppendMsg.messageId },
      }),
    );
    assert.equal(statusMid.status, 200);
    assert.equal(statusMid.jsonBody.workOrder.status, 'running');
    assert.equal(statusMid.jsonBody.workOrder.nodes['slave-ok'].resultPreview, '初始需求已完成。');
    assert.equal(statusMid.jsonBody.workOrder.appends[0].status, 'running');

    // 7. Queued append finishes -> original resultPreview still preserved, append completed & summary posted
    await handleAppendMessage(
      makeReq({
        headers: slaveHeaders,
        params: { sessionId: execSessionId },
        body: {
          role: 'assistant',
          turnId: append1Res.jsonBody.append.turnId,
          durationMs: 42,
          content: '已补齐全部单元测试。',
        },
      }),
    );
    const statusAfterAppend1 = await handleGetWorkOrder(
      makeReq({
        headers: leadHeaders,
        params: { sessionId: roomId, workOrderId: wo.workOrderId },
        query: { sourceMessageId: humanAppendMsg.messageId },
      }),
    );
    assert.equal(statusAfterAppend1.status, 200);
    assert.equal(statusAfterAppend1.jsonBody.workOrder.status, 'completed');
    assert.equal(statusAfterAppend1.jsonBody.workOrder.nodes['slave-ok'].resultPreview, '初始需求已完成。');
    assert.equal(statusAfterAppend1.jsonBody.workOrder.appends[0].status, 'completed');
    assert.match(statusAfterAppend1.jsonBody.workOrder.appends[0].resultPreview, /已补齐全部单元测试/);

    // 8. Append after completed -> route: 'resume' on same execSessionId
    const humanResumeMsg = await store.appendMessage(roomId, {
      role: 'user',
      content: '再补一下文档说明',
      senderType: 'member',
      senderId: 'owner',
      senderName: 'Owner',
    });
    const append2Res = await handleAppendWorkOrder(
      makeReq({
        headers: leadHeaders,
        params: { sessionId: roomId, workOrderId: wo.workOrderId },
        body: {
          content: '再补一下文档说明',
          sourceMessageId: humanResumeMsg.messageId,
        },
      }),
    );
    assert.equal(append2Res.status, 200);
    assert.equal(append2Res.jsonBody.route, 'resume');
    assert.equal(append2Res.jsonBody.append.status, 'running');
    assert.equal(append2Res.jsonBody.workOrder.nodes['slave-ok'].execSessionId, execSessionId);

    // 9. Immediate stop via stop_task (never queued)
    const stopRes = await handleStopWorkOrder(
      makeReq({
        headers: leadHeaders,
        params: { sessionId: roomId, workOrderId: wo.workOrderId },
        body: { sourceMessageId: humanResumeMsg.messageId },
      }),
    );
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.jsonBody.stopped, true);
    assert.equal(stopRes.jsonBody.immediate, true);
    assert.equal(stopRes.jsonBody.workOrder.appends[1].status, 'failed');

    // 10. Stopped room blocks further Master append
    await handleStopSession(
      makeReq({ headers: { cookie: ownerCookie }, params: { sessionId: roomId } }),
    );
    const stoppedAppendRes = await handleAppendWorkOrder(
      makeReq({
        headers: leadHeaders,
        params: { sessionId: roomId, workOrderId: wo.workOrderId },
        body: { content: '群停止后尝试追加', sourceMessageId: humanResumeMsg.messageId },
      }),
    );
    assert.equal(stoppedAppendRes.status, 409);
    assert.equal(stoppedAppendRes.jsonBody.code, 'ROOM_STOPPED');

    // 11. peer-references directory + paginated read
    const peerListRes = await handleReadPeerReferences(
      makeReq({
        headers: leadHeaders,
        params: { sessionId: roomId },
        query: { sourceMessageId: humanMsg.messageId },
      }),
    );
    assert.equal(peerListRes.status, 200);
    assert.ok(peerListRes.jsonBody.references.some((r) => r.sessionId === execSessionId));

    const peerReadRes = await handleReadPeerReferences(
      makeReq({
        headers: leadHeaders,
        params: { sessionId: roomId },
        query: { sourceMessageId: humanMsg.messageId, refSessionId: execSessionId, limit: '2', offset: '0' },
      }),
    );
    assert.equal(peerReadRes.status, 200);
    assert.equal(peerReadRes.jsonBody.mode, 'messages_index');
    assert.equal(peerReadRes.jsonBody.refSessionId, execSessionId);
    assert.ok(peerReadRes.jsonBody.messages.length >= 1);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('workOrderPrompt: includes Windows git -h guardrail to prevent browser help popups', () => {
  const { buildWorkOrderPrompt } = require('../src/lib/workOrders');
  const implPrompt = buildWorkOrderPrompt({
    workOrder: {
      title: '测试派单',
      prompt: '检查 git 参数',
      configSnapshot: { executionMode: 'autopilot', taskType: 'implementation' },
    },
    nodeSnapshot: {},
    roomTitle: '测试群',
  });
  assert.match(implPrompt, /git <子命令> -h/);
  assert.match(implPrompt, /--help/);

  const roPrompt = buildWorkOrderPrompt({
    workOrder: {
      title: '只读排查',
      prompt: '核查状态',
      configSnapshot: { executionMode: 'readonly', taskType: 'readonly' },
    },
    nodeSnapshot: {},
    roomTitle: '测试群',
  });
  assert.match(roPrompt, /git <子命令> -h/);
});

test('issue-160: Super Master direct work orders use Super Master headers and source session while room orders keep group wording', async () => {
  const {
    buildWorkOrderPrompt,
    buildWorkOrderAppendPrompt,
    isWorkOrderDispatchMessage,
    compactStoredWorkOrderForStatus,
  } = require('../src/lib/workOrders');
  const { MemoryStore } = require('../src/lib/store');

  const smOrder = {
    workOrderId: 'wo_sm_160',
    ownerKind: 'super_master',
    title: '修复直派文案',
    prompt: '检查直派工单头',
    configSnapshot: { executionMode: 'autopilot', taskType: 'implementation' },
  };
  const smInitial = buildWorkOrderPrompt({ workOrder: smOrder, nodeSnapshot: {}, roomTitle: 'Super Master' });
  assert.ok(smInitial.startsWith('[Super Master 直派执行指令]\n'));
  assert.match(smInitial, /来源会话：Super Master/);
  assert.doesNotMatch(smInitial, /群聊|来源群聊/);

  const smDefault = buildWorkOrderPrompt({ workOrder: smOrder, nodeSnapshot: {}, roomTitle: '' });
  assert.match(smDefault, /来源会话：Super Master/);
  assert.doesNotMatch(smDefault, /来源群聊/);

  const smAppend = buildWorkOrderAppendPrompt({
    workOrder: smOrder,
    append: { content: '补充回归测试' },
    appendIndex: 2,
    nodeSnapshot: {},
    roomTitle: 'Super Master',
  });
  assert.ok(smAppend.startsWith('[Super Master 工单追加指令 #2]\n'));
  assert.match(smAppend, /来源会话：Super Master/);
  assert.doesNotMatch(smAppend, /群聊|来源群聊/);

  const roomOrder = {
    workOrderId: 'wo_room_160',
    ownerKind: 'room',
    title: '群聊派单',
    prompt: '检查群聊工单头',
    configSnapshot: { executionMode: 'hitl', taskType: 'implementation' },
  };
  const roomInitial = buildWorkOrderPrompt({ workOrder: roomOrder, nodeSnapshot: {}, roomTitle: '研发群' });
  assert.ok(roomInitial.startsWith('[群聊派单执行指令]\n'));
  assert.match(roomInitial, /来源群聊：研发群/);

  const roomAppend = buildWorkOrderAppendPrompt({
    workOrder: roomOrder,
    append: { content: '继续排查' },
    appendIndex: 1,
    nodeSnapshot: {},
    roomTitle: '研发群',
  });
  assert.ok(roomAppend.startsWith('[群聊工单追加指令 #1]\n'));
  assert.match(roomAppend, /来源群聊：研发群/);

  // Both new Super Master and legacy room dispatch prefixes match
  assert.equal(isWorkOrderDispatchMessage(smInitial), true);
  assert.equal(isWorkOrderDispatchMessage(roomInitial), true);
  assert.equal(isWorkOrderDispatchMessage(smAppend), false);
  assert.equal(isWorkOrderDispatchMessage('ordinary user message'), false);

  // History replay correlation accepts [Super Master 直派执行指令] when an append replaced node.turnId
  const store = new MemoryStore();
  const execSession = await store.createSession({
    memberId: 'owner', hostId: 'h1', title: 'Exec SM',
  });
  await store.appendMessage(execSession.sessionId, {
    turnId: 'turn_orig',
    role: 'user',
    content: smInitial,
    createdAt: '2026-12-15T10:00:00.000Z',
  });
  await store.appendMessage(execSession.sessionId, {
    turnId: 'turn_orig',
    role: 'assistant',
    status: 'completed',
    content: '首单已完成',
    createdAt: '2026-12-15T10:05:00.000Z',
  });
  const compacted = await compactStoredWorkOrderForStatus(store, {
    workOrderId: 'wo_sm_160',
    ownerKind: 'super_master',
    status: 'completed',
    nodes: {
      h1: {
        hostId: 'h1',
        status: 'completed',
        execSessionId: execSession.sessionId,
        turnId: 'turn_append_1',
        startedAt: '2026-12-15T10:00:00.000Z',
        completedAt: '2026-12-15T10:06:00.000Z',
        resultPreview: '首单已完成',
      },
    },
    appends: [{
      appendId: 'ap_1',
      turnId: 'turn_append_1',
      status: 'completed',
      content: '补充',
      createdAt: '2026-12-15T10:04:00.000Z',
      completedAt: '2026-12-15T10:06:00.000Z',
    }],
  });
  assert.equal(compacted.latestResultPreview, '首单已完成');
});


