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

const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const {
  computeDispatchKey,
  evaluateDispatchGate,
  findDuplicateWorkOrder,
  deriveWorkOrderStatus,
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
    assert.match(prompt, /\[通用交付基线\]/);
    assert.match(prompt, /基于最新 origin\/main 在同仓隔离 worktree 开发/);
    assert.match(prompt, /不改主工作区或全局 `\.gitconfig`/);
    assert.match(prompt, /git fetch origin && git rebase origin\/main/);
    assert.match(prompt, /node scripts\/verify-ci-local\.mjs/);
    assert.match(prompt, /可核验 commit\/PR、测试与部署证据/);
    assert.match(prompt, /核验云端 CI 与部署后清理临时 worktree 与分支/);
    if (kind === 'dispatch') assert.match(prompt, /1\. Preserve the application-specific behavior/);
  });

  for (const taskType of ['research', 'review']) {
    test(`workOrders ${kind} prompt: ${taskType} gets read-only evidence discipline`, () => {
      const prompt = build({ taskType, configSnapshot: { executionMode: 'autopilot' } });
      assert.match(prompt, /\[通用交付基线\]\n只读交付/);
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
            startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
            deadlineAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
          },
        },
      },
    }));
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

