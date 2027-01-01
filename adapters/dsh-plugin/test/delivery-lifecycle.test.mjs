import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { createDeliveryLifecycleTracker } from '../../shared/deliveryLifecycle.mjs';
import {
  SUPER_MASTER_HUB_ORCHESTRATION_TOOLS,
  isPermissionAllowedUnderLocalEditPolicy,
  isToolAllowedUnderLocalEditPolicy,
} from '../../shared/policy.mjs';

const SHA_A = 'a'.repeat(40);

test('Project Lead exposes only ledger-bound orchestration on both adapters', async () => {
  const phaseTools = new Set(['get_task_status', 'append_task', 'stop_task', 'manage_task_followup']);
  for (const adapterType of ['dsh', 'copilot-cli']) {
    const calls = [];
    const bridge = new WebAgentHubBridge({ hubUrl: 'https://hub.example', hostId: 'host', hostToken: 'fixture', adapterType, runner: {} });
    bridge._hubApiRequest = async (method, path, body) => {
      calls.push({ method, url: new URL(path, 'https://hub.example'), body });
      return { ok: true, httpStatus: 200, data: { ok: true, receiptScopeVerified: true } };
    };
    const tools = new Map(bridge.buildProjectCoordinatorToolSpecs({
      sessionId: 's_project', projectId: 'proj_one', sourceMessageId: 'm_owner',
    }).map((tool) => [tool.name, tool]));
    assert.deepEqual([...tools.keys()].sort(), [
      'append_task', 'ask_agents', 'dispatch_task', 'get_github_auth_status', 'get_project_directory',
      'get_task_status', 'list_repo_pull_requests', 'manage_task_followup', 'manage_watch_batch',
      'read_a2a_payload', 'read_session_reference', 'stop_task',
    ]);
    for (const tool of tools.values()) {
      assert.equal(isToolAllowedUnderLocalEditPolicy(tool.name, 'orchestrate_only'), true, tool.name);
      assert.equal(Object.hasOwn(tool.parameters.properties, 'roomId'), phaseTools.has(tool.name), tool.name);
      assert.ok(!Object.hasOwn(tool.parameters.properties, 'explicitApproval'));
    }
    assert.equal((await tools.get('dispatch_task').execute({ roomId: 'other', prompt: 'x' })).httpStatus, 403);
    assert.equal(calls.length, 0);
    const repo = 'dev.azure.com/acme/project/repo';
    await tools.get('get_project_directory').execute();
    await tools.get('dispatch_task').execute({ candidateHostIds: ['h1'], projectRepo: repo, prompt: 'Implement the change' });
    await tools.get('get_task_status').execute({ workOrderId: 'wo_one' });
    await tools.get('append_task').execute({ workOrderId: 'wo_one', content: 'Add a test' });
    await tools.get('stop_task').execute({ workOrderId: 'wo_one' });
    for (const action of ['register', 'get', 'cancel', 'dispose']) {
      await tools.get('manage_task_followup').execute({ action, workOrderId: 'wo_one', nextGoal: 'Confirm delivery' });
    }
    assert.equal(calls[0].url.pathname, '/api/projects/proj_one/directory');
    assert.deepEqual(calls[1].body.candidateHostIds, ['h1']);
    assert.equal(calls[1].body.projectRepo, repo);
    for (const { url, body } of calls) {
      assert.equal(body?.projectCoordinatorSessionId || url.searchParams.get('projectCoordinatorSessionId'), 's_project');
      assert.equal(body?.sourceMessageId || url.searchParams.get('sourceMessageId'), 'm_owner');
      assert.ok(!body?.superMasterSessionId && !url.searchParams.has('superMasterSessionId'));
    }
    assert.ok(calls.slice(1).every(({ url }) => url.pathname.startsWith('/api/sessions/s_project/work-orders')));
    const checks = [
      ['get_task_status', { roomId: 's_old', workOrderId: 'wo_one' }, '/api/sessions/s_old/work-orders/wo_one'],
      ['append_task', { roomId: 's_old', workOrderId: 'wo_one', content: 'Rework' }, '/api/sessions/s_old/work-orders/wo_one/append'],
      ['stop_task', { roomId: 's_old', workOrderId: 'wo_one' }, '/api/sessions/s_old/work-orders/wo_one/stop'],
      ...['register', 'get', 'cancel', 'dispose'].map((action) => [
        'manage_task_followup', { action, roomId: 's_old', workOrderId: 'wo_one', nextGoal: 'Confirm delivery' },
        '/api/sessions/s_old/work-orders/wo_one/followup',
      ]),
      ['list_repo_pull_requests', { repo: 'acme/platform' }, '/api/super-master/pull-requests'],
      ['get_github_auth_status', { hostId: 'h1' }, '/api/super-master/github-auth'],
      ['ask_agents', { targets: ['h1'], projectRepo: 'acme/platform', question: 'Check the release' }, '/api/super-master/ask-bounded'],
      ['ask_agents', { receiptRunId: 'smr_one' }, '/api/super-master/runs/smr_one'],
      ['read_session_reference', { listPhases: true }, '/api/sessions/s_project/peer-references'],
      ['manage_watch_batch', { action: 'list' }, '/api/sessions/s_project/watch-batches'],
      ['manage_watch_batch', { action: 'dispose', batchId: 'wb_one' }, '/api/sessions/s_project/watch-batches/wb_one'],
    ];
    for (const [name, args, path] of checks) {
      assert.equal((await tools.get(name).execute(args)).ok, true, name);
      const { url, body } = calls.at(-1);
      assert.equal(url.pathname, path);
      assert.equal(body?.projectCoordinatorSessionId || url.searchParams.get('projectCoordinatorSessionId'), 's_project');
      assert.equal(body?.sourceMessageId || url.searchParams.get('sourceMessageId'), 'm_owner');
      assert.ok(!body?.superMasterSessionId && !url.searchParams.has('superMasterSessionId'));
    }
    bridge._hubApiRequest = async () => ({ ok: false, httpStatus: 403, code: 'PROJECT_COORDINATOR_SCOPE_DENIED', error: 'Forbidden' });
    for (const [name, args] of checks) {
      const result = await tools.get(name).execute(args);
      assert.equal(result.httpStatus, 403, name);
      assert.equal(result.code, 'PROJECT_COORDINATOR_SCOPE_DENIED', name);
    }
    assert.equal((await tools.get('append_task').execute({
      roomId: 's_old', workOrderId: 'wo_one', content: 'Rework', explicitApproval: true,
    })).httpStatus, 403);
  }
});

test('orchestrate_only allows get_project_directory and Project Lead background wakes expose only Project Lead tools', async () => {
  assert.equal(SUPER_MASTER_HUB_ORCHESTRATION_TOOLS.has('get_project_directory'), true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('get_project_directory', 'orchestrate_only'), true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('get_project_directory', 'orchestrate_only', { serverName: 'third-party' }), false);
  assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'custom-tool', toolName: 'get_project_directory' }, 'orchestrate_only'), true);
  assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'custom-tool', toolName: 'get_project_directory', serverName: 'third-party' }, 'orchestrate_only'), false);

  const seenHubTools = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-proj-bg-'));
  try {
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example', hostId: 'host', hostToken: 'fixture', adapterType: 'copilot-cli',
      workspacesBaseRoot: tmpDir,
      runner: {
        runTurn: async ({ hubTools, executionMode, localEditPolicy }) => {
          seenHubTools.push({ names: hubTools.map((tool) => tool.name).sort(), executionMode, localEditPolicy });
          return { text: 'done' };
        },
      },
    });
    bridge._persistMessageWithRetry = async () => ({ ok: true });
    bridge.publishToSession = () => {};
    const bgEnvelope = {
      type: 'turn.start', hostId: 'host', sessionId: 's_proj_1', turnId: 't_followup_bg_1',
      payload: {
        prompt: 'Follow-up wake', sessionRole: 'project_coordinator', turnProfile: 'project_coordinator_background',
        projectId: 'proj_one', sourceMessageId: 'm_followup_1', executionMode: 'readonly',
        localEditPolicy: 'orchestrate_only', autoApprove: false, queueManaged: true,
        workspacePath: tmpDir, member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      },
    };
    await bridge.handleEnvelope(bgEnvelope, { fromHub: true });
    assert.equal(seenHubTools.length, 1);
    assert.equal(seenHubTools[0].executionMode, 'readonly');
    assert.equal(seenHubTools[0].localEditPolicy, 'orchestrate_only');
    assert.ok(seenHubTools[0].names.includes('get_project_directory'));
    assert.ok(seenHubTools[0].names.includes('manage_task_followup'));
    assert.ok(seenHubTools[0].names.includes('request_human_decision'), 'Project Lead must mount request_human_decision');
    assert.ok(!seenHubTools[0].names.includes('get_global_directory'));
    assert.ok(!seenHubTools[0].names.includes('create_project'));

    // Spoofed non-Hub frame must NEVER receive Project Lead tools or request_human_decision!
    await bridge.handleEnvelope({ ...bgEnvelope, turnId: 't_followup_spoof' }, { fromHub: false });
    assert.equal(seenHubTools.length, 2);
    assert.deepEqual(seenHubTools[1].names, ['read_tool_output_slice']);

    // Scoped followup runner & verifier must NEVER receive request_human_decision
    await bridge.handleEnvelope({
      type: 'turn.start', hostId: 'host', sessionId: 's_sm_scoped', turnId: 't_sm_scoped_1',
      payload: {
        prompt: 'Scoped followup', isSuperMaster: true, scopedFollowupRunner: true,
        routedOwnerSessionId: 's_sm_owner', sourceMessageId: 'm_scoped', executionMode: 'readonly',
        localEditPolicy: 'orchestrate_only', workspacePath: tmpDir,
        member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      },
    }, { fromHub: true });
    assert.ok(!seenHubTools[2].names.includes('request_human_decision'));

    await bridge.handleEnvelope({
      type: 'turn.start', hostId: 'host', sessionId: 's_sm_verifier', turnId: 't_sm_verif_1',
      payload: {
        prompt: 'Verify order', isSuperMaster: true, sessionRole: 'super_master_verifier',
        sourceMessageId: 'm_verif', executionMode: 'readonly', localEditPolicy: 'orchestrate_only',
        workspacePath: tmpDir, member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      },
    }, { fromHub: true });
    assert.ok(!seenHubTools[3].names.includes('request_human_decision'));

    // Spoofed non-Hub Chief turn.start MUST NEVER mount request_human_decision!
    await bridge.handleEnvelope({
      type: 'turn.start', hostId: 'host', sessionId: 's_sm_spoof', turnId: 't_sm_spoof_1',
      payload: {
        prompt: 'Spoofed Chief frame', isSuperMaster: true, turnProfile: 'super_master_interactive',
        sourceMessageId: 'm_spoof', executionMode: 'readonly', localEditPolicy: 'orchestrate_only',
        workspacePath: tmpDir, member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      },
    }, { fromHub: false });
    assert.ok(!seenHubTools[4].names.includes('request_human_decision'), 'spoofed non-Hub Chief frame must never mount request_human_decision');

    // Trusted Hub background Chief wake DOES mount request_human_decision
    await bridge.handleEnvelope({
      type: 'turn.start', hostId: 'host', sessionId: 's_sm_bg_ok', turnId: 't_sm_bg_ok_1',
      payload: {
        prompt: 'Chief background wake', isSuperMaster: true, turnProfile: 'super_master_background',
        sourceMessageId: 'm_bg_ok', executionMode: 'readonly', localEditPolicy: 'orchestrate_only',
        workspacePath: tmpDir, member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      },
    }, { fromHub: true });
    assert.ok(seenHubTools[5].names.includes('request_human_decision'), 'trusted Hub background Chief wake must mount request_human_decision');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('both adapters isolate Project WatchBatch reports from tools and native conversation', async (t) => {
  for (const adapterType of ['dsh', 'copilot-cli']) {
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example', hostId: 'host', hostToken: 'fixture', adapterType, workspacesBaseRoot: os.tmpdir(),
      runner: { runTurn: async (ctx) => {
        assert.equal(ctx.watchBatchReport, true);
        assert.equal(ctx.executionMode, 'no_tools');
        assert.deepEqual(ctx.hubTools, []);
        assert.ok(!ctx.externalSessionId);
        return { text: 'report' };
      } },
    });
    bridge._persistMessageWithRetry = async () => ({ ok: true });
    bridge.publishToSession = () => {};
    const run = t.mock.method(bridge.runner, 'runTurn');
    await bridge.handleEnvelope({
      type: 'turn.start', hostId: 'host', sessionId: 's_proj', turnId: `t_followup_watch_${adapterType}`,
      payload: {
        sessionRole: 'project_coordinator', turnProfile: 'project_coordinator_background',
        projectId: 'proj_one', sourceMessageId: 'm_watch_1', watchBatchReport: true,
        executionMode: 'no_tools', localEditPolicy: 'orchestrate_only', dshSessionId: 'must-not-reuse',
        prompt: 'Summarize WatchBatch results', workspacePath: os.tmpdir(),
        member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      },
    }, { fromHub: true });
    assert.equal(run.mock.callCount(), 1);
    await run.mock.calls[0].result;
  }
});

test('DSH bridge: verify_task schema exposes severity, findings, in_progress, objectiveEvidence, eventId and delivery binding while keeping legacy calls clean', async () => {
  const calls = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'dsh-host',
    hostToken: 'tok',
    adapterType: 'dsh',
    runner: { runTurn: async () => ({ text: 'ok' }) },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    logger: { info() {}, warn() {}, error() {} },
  });

  const tools = bridge.buildSuperMasterToolSpecs({
    sessionId: 's_sm',
    sourceMessageId: 'm_1',
    onTool() {},
  });
  const verifyTool = tools.find((t) => t.name === 'verify_task');
  assert.ok(verifyTool);
  assert.ok(verifyTool.parameters.properties.verdict.enum.includes('in_progress'));
  assert.ok(verifyTool.parameters.properties.severity);
  assert.ok(verifyTool.parameters.properties.findings);
  assert.ok(verifyTool.parameters.properties.objectiveEvidence);
  assert.ok(verifyTool.parameters.properties.headSha);
  assert.ok(verifyTool.parameters.properties.prNumber);
  assert.ok(verifyTool.parameters.properties.expectedCursor);

  await verifyTool.execute({
    workOrderId: 'wo_73',
    verdict: 'in_progress',
    evidence: `CI running on ${SHA_A}`,
    eventId: 'ev-dsh-1',
    objectiveEvidence: { headSha: SHA_A, runId: 'ci-73' },
    expectedCursor: 0,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.verdict, 'in_progress');
  assert.equal(calls[0].body.eventId, 'ev-dsh-1');
  assert.equal(calls[0].body.objectiveEvidence.headSha, SHA_A);
  assert.equal(calls[0].body.expectedCursor, 0);
});

test('verify_task declares and forwards both legacy and thread-reviewed ADO receipts', async (t) => {
  const { default: { validateAdoReview } } = await import('../../../api/src/lib/adoPremerge.js');
  const bridge = new WebAgentHubBridge({ hubUrl: 'https://hub.example', hostId: 'host', hostToken: 'test', runner: {} });
  const post = t.mock.method(bridge, '_hubApiRequest', async () => ({ ok: true, httpStatus: 200 }));
  const tool = bridge.buildSuperMasterToolSpecs({ sessionId: 's_sm' }).find(({ name }) => name === 'verify_task');
  const schema = tool.parameters.properties.adoReview;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties.threadsReviewed, { type: 'boolean' });
  assert.deepEqual(schema.properties.unresolvedThreadCount, { type: 'integer', minimum: 0 });

  const binding = {
    provider: 'ado', repo: 'dev.azure.com/fabrikam/project/example', prNumber: 22, headSha: SHA_A,
    prUrl: 'https://dev.azure.com/fabrikam/project/_git/example/pullrequest/22', requiredChecks: ['Build'],
  };
  const legacy = {
    ...binding, status: 'active', isDraft: false, targetRef: 'refs/heads/main',
    targetSha: 'b'.repeat(40), mergeBaseSha: 'c'.repeat(40), diffReviewed: true, requiredPoliciesReviewed: true,
    checkRuns: [{ name: 'Build', id: 21, sourceSha: SHA_A, status: 'completed', conclusion: 'success' }],
  };
  for (const adoReview of [legacy, { ...legacy, threadsReviewed: true, unresolvedThreadCount: 0 }]) {
    assert.deepEqual(schema.required.filter((key) => !Object.hasOwn(adoReview, key)), []);
    assert.deepEqual(Object.keys(adoReview).filter((key) => !Object.hasOwn(schema.properties, key)), []);
    await tool.execute({ workOrderId: 'wo_ado', verdict: 'approve', evidence: 'Verified exact ADO PR.', adoReview });
    const body = post.mock.calls.at(-1).arguments[2];
    assert.deepEqual(body.adoReview, adoReview);
    assert.deepEqual(validateAdoReview(binding, body.adoReview, 'main'), adoReview);
  }
});

test('DSH adapter: generic tool_activity fails closed and authoritative failure lifecycle persists failed_or_timed_out', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-dsh-lifecycle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const postedMessages = [];
  const binding = {
    workOrderId: 'wo_dsh_1',
    turnId: 't_dsh_1',
    repo: 'cloga/web-agent-hub',
    prNumber: 90,
    headSha: SHA_A,
  };

  // Generic DSH tool_activity fails closed
  const tracker = createDeliveryLifecycleTracker({ binding });
  const rejected = tracker.observe({
    kind: 'background_job',
    ref: 'call-1',
    status: 'in_progress',
    source: {
      adapter: 'dsh',
      channel: 'tool_activity',
      authoritative: false,
      deliveryBound: false,
      unsupportedReason: 'dsh_tool_activity_not_delivery_bound',
    },
  });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.fallback, 'fail_closed');
  assert.equal(rejected.reason, 'dsh_tool_activity_not_delivery_bound');

  // Authoritative failure lifecycle on DSH bridge propagates failed_or_timed_out
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'dsh-host',
    hostToken: 'tok',
    adapterType: 'dsh',
    workspacesMap: { owner: root },
    runTurnPreflightImpl: async () => ({ ok: true, githubTaskContext: null }),
    runner: {
      runTurn: async ({ onDeliveryLifecycle }) => {
        onDeliveryLifecycle({
          kind: 'ci',
          ref: 'ci-dsh-90',
          status: 'in_progress',
          eventId: 'ev-dsh-ci-start',
          source: { adapter: 'dsh', channel: 'ci_hook', authoritative: true, deliveryBound: true, authoritativeCiSource: true },
          binding,
        });
        onDeliveryLifecycle({
          kind: 'ci',
          ref: 'ci-dsh-90',
          status: 'failed',
          eventId: 'ev-dsh-ci-fail',
          error: 'Cloud CI check failed on headSha',
          source: { adapter: 'dsh', channel: 'ci_hook', authoritative: true, deliveryBound: true, authoritativeCiSource: true },
          binding,
        });
        return { text: 'CI finished with failure.' };
      },
    },
    fetchImpl: async (url, init) => {
      if (String(url).includes('/messages')) {
        postedMessages.push(JSON.parse(init.body));
      }
      return { ok: true, status: 201, json: async () => ({ ok: true }) };
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  bridge.publishToSession = () => {};

  await bridge._runTurn({
    v: '1.0',
    type: 'turn.start',
    sessionId: 's_dsh_exec',
    turnId: 't_dsh_1',
    hostId: 'dsh-host',
    payload: {
      prompt: 'Execute delivery.',
      workOrderId: 'wo_dsh_1',
      workOrderRoomId: 's_room',
      repo: 'cloga/web-agent-hub',
      prNumber: 90,
      headSha: SHA_A,
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    },
  });
  await new Promise((r) => setTimeout(r, 30));

  const waitMsg = postedMessages.find((m) => m.deliveryState === 'in_flight');
  assert.ok(waitMsg);
  const failMsg = postedMessages.find((m) => m.deliveryState === 'failed_or_timed_out');
  assert.ok(failMsg, 'Authoritative failure lifecycle must persist failed_or_timed_out');
  assert.match(failMsg.error, /Cloud CI check failed/);
});
