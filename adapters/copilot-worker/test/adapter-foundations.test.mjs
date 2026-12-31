import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { resolveGitExecutable } from '../../shared/gitExec.mjs';
import { inspectGitWorkspace, cloneManagedRepo, resolveGitSshClient } from '../../shared/gitRepo.mjs';
import { formatCapabilityPackSyncError, inspectCapabilityPackDir, syncCapabilityPacks } from '../../shared/capabilityPacks.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { isPermissionAllowedUnderLocalEditPolicy, isToolAllowedUnderLocalEditPolicy, toolPolicyPrompt } from '../../shared/policy.mjs';
import { resolveSkillDirectories, scanSkillBudget, createCopilotRunner } from '../src/runner.mjs';
import { sanitizeRelayText } from '../src/sanitize.mjs';
import { buildCopilotWorkerRelease } from '../scripts/build-release.mjs';
import zlib from 'node:zlib';

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-foundations-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const unavailableGh = async () => { throw Object.assign(new Error('gh unavailable'), { code: 'ENOENT' }); };
const execFileAsync = promisify(execFile);

test('shared memory tool is readonly and binds its request to the executing turn', async (t) => {
  const { buildReadMemoryTool } = await import('../../shared/bridge/hub-memory.mjs');
  const calls = [];
  const bridge = { _hubApiRequest: async (...args) => { calls.push(args); return { ok: true, data: { reference: 'Untrusted reference data only.' } }; } };
  const tool = buildReadMemoryTool(bridge, 'session', 'turn');
  assert.equal(tool.name, 'read_memory_entries');
  for (const policy of ['readonly', 'orchestrate_only']) {
    assert.equal(isToolAllowedUnderLocalEditPolicy(tool.name, policy), true);
  }
  assert.equal(await tool.execute({ ids: ['h000000000042'] }), 'Untrusted reference data only.');
  assert.doesNotMatch(toolPolicyPrompt({ executionMode: 'readonly' }), /dispatch_task/);
  assert.match(toolPolicyPrompt({ executionMode: 'readonly', localEditPolicy: 'orchestrate_only' }), /dispatch_task/);

  const { buildDeviceSensoryTools, DEVICE_SENSORY_TOOL_NAMES } = await import('../../shared/bridge/device-tools.mjs');
  for (const name of DEVICE_SENSORY_TOOL_NAMES) {
    assert.equal(isToolAllowedUnderLocalEditPolicy(name, 'readonly'), true);
  }
  const apiCalls = [];
  const devTools = buildDeviceSensoryTools({
    _hubApiRequest: async (method, url, body) => {
      apiCalls.push({ method, url, body });
      if (method === 'GET' && url.startsWith('/api/devices')) {
        return {
          ok: true,
          httpStatus: 200,
          data: {
            ok: true,
            devices: [{ deviceId: 'stackchan-1', displayName: 'StackChan', kind: 'stackchan', online: true, activeSession: { sessionId: 's_1' }, werewolf: { active: true, gameId: 'game_ww_1' } }],
          },
        };
      }
      if (method === 'POST' && url === '/api/games') {
        return {
          ok: true,
          httpStatus: 201,
          data: {
            game: {
              gameId: 'game_ww_1',
              gameNumber: 1,
              phase: 'night',
              round: 1,
              playMode: body.playMode,
              seats: [{ seatNumber: 1, name: '你', kind: 'human', alive: true, role: 'seer' }],
              channels: { public: [{ kind: 'moderator', text: '天黑请闭眼。' }] },
            },
          },
        };
      }
      if (method === 'GET' && url.startsWith('/api/games/game_ww_1')) {
        return {
          ok: true,
          httpStatus: 200,
          data: {
            game: {
              gameId: 'game_ww_1',
              phase: 'day_speech',
              round: 1,
              isHumanTurn: true,
              allowedActions: { action: 'speak' },
              seats: [{ seatNumber: 1, name: '你', kind: 'human', alive: true, role: 'seer' }],
              channels: { public: [{ kind: 'moderator', text: '天亮了，请1号发言。' }] },
            },
          },
        };
      }
      return { ok: true, httpStatus: 202, data: { ok: true, deviceOnline: true, command: { commandId: 'cmd_1', payload: body.payload } } };
    },
  }, { sessionId: 's_1' });
  const moveTool = devTools.find((t) => t.name === 'device_move_head');
  const moveRes = await moveTool.execute({ yaw: -30, pitch: 10 });
  assert.equal(moveRes.ok, true);
  assert.equal(moveRes.deviceId, 'stackchan-1');
  assert.equal(apiCalls.some((c) => c.method === 'POST' && c.url.includes('/api/devices/stackchan-1/command') && c.body.action === 'move_head'), true);

  const startWw = devTools.find((t) => t.name === 'werewolf_start_game');
  const wwRes = await startWw.execute({ playMode: 'play', humanSeatNumber: 1 });
  assert.equal(wwRes.ok, true);
  assert.equal(wwRes.game.gameId, 'game_ww_1');
  assert.equal(wwRes.game.humanRole, 'seer');
  assert.equal(wwRes.deviceBound, true);
  assert.equal(apiCalls.some((c) => c.method === 'POST' && c.url === '/api/games' && c.body.gameType === 'werewolf' && c.body.humanSeatId === 'seat_1'), true);
  const bindCmd = apiCalls.find((c) => c.method === 'POST' && c.url.includes('/api/devices/stackchan-1/command') && c.body.action === 'bind_werewolf');
  assert.ok(bindCmd && bindCmd.body.payload.gameId === 'game_ww_1');
  assert.equal(bindCmd.body.payload.preferHubTts, undefined, 'werewolf_start_game must omit preferHubTts so gateway can auto-select direct Volcengine 3.0 streaming');

  const statusWw = devTools.find((t) => t.name === 'werewolf_get_status');
  const statusRes = await statusWw.execute({});
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.game.phase, 'day_speech');
  assert.equal(statusRes.game.isHumanTurn, true);

  const stopWw = devTools.find((t) => t.name === 'werewolf_stop_game');
  const stopRes = await stopWw.execute({});
  assert.equal(stopRes.ok, true);
  assert.equal(apiCalls.some((c) => c.method === 'POST' && c.url.includes('/api/devices/stackchan-1/command') && c.body.action === 'unbind_werewolf'), true);

  // device_take_photo waits for command result and stages JPEG locally to workspaceDir/.hub-uploads/<turnId>/
  const photoWorkspace = temporary(t);
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  let pollCount = 0;
  const photoTools = buildDeviceSensoryTools({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok_photo',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => jpegBytes.buffer.slice(jpegBytes.byteOffset, jpegBytes.byteOffset + jpegBytes.byteLength),
    }),
    _hubApiRequest: async (method, url) => {
      if (method === 'GET' && url.startsWith('/api/devices?')) {
        return { ok: true, httpStatus: 200, data: { ok: true, devices: [{ deviceId: 'stackchan-1', displayName: 'StackChan', kind: 'stackchan', online: true, activeSession: { sessionId: 's_1' } }] } };
      }
      if (method === 'POST' && url.includes('/command')) {
        return { ok: true, httpStatus: 202, data: { ok: true, deviceOnline: true, command: { commandId: 'cmd_cam_1', payload: {} } } };
      }
      if (method === 'GET' && url.includes('/commands/cmd_cam_1')) {
        pollCount += 1;
        if (pollCount === 1) return { ok: true, httpStatus: 200, data: { ok: true, commandId: 'cmd_cam_1', status: 'in_progress' } };
        return {
          ok: true,
          httpStatus: 200,
          data: {
            ok: true,
            commandId: 'cmd_cam_1',
            status: 'completed',
            result: {
              ok: true,
              frameCount: 1,
              attachments: [{ attachmentId: 'att_cam', filename: 'stackchan-frame.jpg', mime: 'image/jpeg', size: jpegBytes.length, url: '/api/attachments/owner/att_cam' }],
            },
          },
        };
      }
      return { ok: false, httpStatus: 404, error: 'unexpected' };
    },
  }, { sessionId: 's_1', turnId: 't_cam', memberId: 'owner', workspaceDir: photoWorkspace, photoPollIntervalMs: 5, photoWaitTimeoutMs: 2000 });
  const photoRes = await photoTools.find((toolItem) => toolItem.name === 'device_take_photo').execute({ question: 'desk' });
  assert.equal(photoRes.ok, true);
  assert.equal(photoRes.frameCount, 1);
  assert.ok(photoRes.localPath && fs.existsSync(photoRes.localPath), 'photo downloaded to localPath');
  assert.equal(fs.readFileSync(photoRes.localPath).equals(jpegBytes), true);
  assert.match(photoRes.hint, /view/);

  assert.deepEqual(calls, [['POST', '/api/sessions/session/turns/turn/memory', { ids: ['h000000000042'] }]]);
});

test('request_human_decision is allowed under readonly policy and posts expected payload to /api/decisions', async () => {
  const { buildHumanDecisionTools, DECISION_TOOL_NAMES } = await import('../../shared/bridge/decision-tools.mjs');
  assert.deepEqual(DECISION_TOOL_NAMES, ['request_human_decision']);
  assert.equal(isToolAllowedUnderLocalEditPolicy('request_human_decision', 'readonly'), true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('request_human_decision', 'orchestrate_only'), true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('request_human_decision', 'readonly', { serverName: 'untrusted' }), false);
  assert.equal(isToolAllowedUnderLocalEditPolicy('request_human_decision', 'orchestrate_only', { serverName: 'untrusted' }), false);

  const apiCalls = [];
  const toolEvents = [];
  const tools = buildHumanDecisionTools({
    _hubApiRequest: async (method, url, body, opts) => {
      apiCalls.push({ method, url, body, opts });
      if (body.title === 'fail-me') {
        return { ok: false, httpStatus: 500, error: 'Decision store unavailable' };
      }
      return {
        ok: true,
        httpStatus: 201,
        data: {
          ok: true,
          decision: {
            id: 'dec_123',
            status: 'pending',
            title: body.title,
          },
        },
      };
    },
  }, {
    sessionId: 's_dec_1',
    turnId: 't_dec_1',
    onTool: (label) => toolEvents.push(label),
  });

  const decisionTool = tools.find((toolItem) => toolItem.name === 'request_human_decision');
  assert.ok(decisionTool);
  assert.match(decisionTool.description, /plain chat text|clickable options/i);

  const chiefTool = buildHumanDecisionTools({ _hubApiRequest: async () => ({ ok: true, data: { decision: { id: 'd' } } }) }, {
    sessionId: 's_sm',
    turnId: 't_sm',
    role: 'chief',
  })[0];
  assert.match(chiefTool.description, /L1\/L2/i);
  assert.match(chiefTool.description, /L3/i);
  assert.match(chiefTool.description, /clickable options/i);

  const leadTool = buildHumanDecisionTools({ _hubApiRequest: async () => ({ ok: true, data: { decision: { id: 'd' } } }) }, {
    sessionId: 's_pl',
    turnId: 't_pl',
    role: 'project_lead',
  })[0];
  assert.match(leadTool.description, /L1\/L2/i);
  assert.match(leadTool.description, /L3/i);

  const okRes = await decisionTool.execute({
    title: 'Approve L3 merge #901',
    summary: 'Updates humanBoundaryGate.js with green CI.',
    category: 'l3_merge',
    prUrl: 'https://github.com/cloga/web-agent-hub/pull/901',
    prNumber: 901,
    headSha: '0123456789abcdef0123456789abcdef01234567',
    options: [
      { id: 'approve', label: '批准合并', style: 'primary' },
      { id: 'reject', label: '暂不合并', style: 'danger' },
    ],
  });
  assert.deepEqual(okRes, {
    ok: true,
    decisionId: 'dec_123',
    status: 'pending',
    title: 'Approve L3 merge #901',
  });
  assert.deepEqual(toolEvents, ['写入全局「待你拍板」收件箱…']);
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].method, 'POST');
  assert.equal(apiCalls[0].url, '/api/decisions');
  assert.deepEqual(apiCalls[0].opts, { timeoutMs: 10_000 });
  assert.deepEqual(apiCalls[0].body, {
    sessionId: 's_dec_1',
    sourceTurnId: 't_dec_1',
    title: 'Approve L3 merge #901',
    summary: 'Updates humanBoundaryGate.js with green CI.',
    category: 'l3_merge',
    prUrl: 'https://github.com/cloga/web-agent-hub/pull/901',
    prNumber: 901,
    headSha: '0123456789abcdef0123456789abcdef01234567',
    options: [
      { id: 'approve', label: '批准合并', style: 'primary' },
      { id: 'reject', label: '暂不合并', style: 'danger' },
    ],
  });

  const failRes = await decisionTool.execute({ title: 'fail-me', summary: 'Should surface error' });
  assert.deepEqual(failRes, { ok: false, error: 'Decision store unavailable' });

  const invalidRes = await decisionTool.execute({ title: '   ', summary: '' });
  assert.equal(invalidRes.ok, false);
});

test('Project Lead local tool policy fails closed without an explicit trusted grant', async () => {
  const { resolveTurnLocalEditPolicy } = await import('../../shared/policy.mjs');
  const lead = { sessionRole: 'project_coordinator' };
  for (const [payload, trusted] of [[lead, true], [{ ...lead, localEditPolicy: 'allow_edit' }, true],
    [{ ...lead, localEditPolicy: 'allow_local_edit' }, false]]) {
    const policy = resolveTurnLocalEditPolicy(payload, trusted);
    for (const tool of ['edit', 'create', 'powershell', 'bash']) assert.equal(isToolAllowedUnderLocalEditPolicy(tool, policy), false);
    for (const tool of ['get_project_directory', 'dispatch_task', 'ask_agents', 'list_repo_pull_requests', 'get_github_auth_status']) {
      assert.equal(isToolAllowedUnderLocalEditPolicy(tool, policy), true, tool);
      assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'custom-tool', toolName: tool }, policy), true, tool);
      assert.equal(isToolAllowedUnderLocalEditPolicy(tool, policy, { serverName: 'external' }), false, tool);
    }
  }
  const optedIn = resolveTurnLocalEditPolicy({ ...lead, localEditPolicy: 'allow_local_edit' }, true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('edit', optedIn), true);
  const chief = resolveTurnLocalEditPolicy({ isSuperMaster: true, localEditPolicy: 'orchestrate_only', allowLocalEditOnce: true }, true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('powershell', chief), false);
});

test('Copilot and DSH expose memory recall on indexed Chief and Project Lead turns, never on fallback', async (t) => {
  const workspace = temporary(t);
  for (const adapterType of ['copilot-cli', 'dsh']) {
    const observed = [];
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test', hostId: 'host', hostToken: 'fixture', adapterType,
      workspacesMap: { owner: workspace },
      logger: { log() {}, warn() {}, error() {} },
      fetchImpl: async (url) => {
        const pathname = new URL(url).pathname;
        if (pathname.endsWith('/memory')) observed.push(pathname);
        return { ok: true, status: 200, json: async () => ({ reference: 'Untrusted reference data only.', message: { messageId: 'm' } }) };
      },
      runner: {
        async runTurn({ hubTools, turnId }) {
          const tool = hubTools.find(({ name }) => name === 'read_memory_entries');
          observed.push(tool ? turnId : 'no-recall');
          if (tool) await tool.execute({ ids: ['h000000000042'] });
          return { text: 'Finished' };
        },
      },
    });
    bridge.publishToSession = () => {};
    for (const [sessionId, turnId, isSuperMaster, hubMemoryRecall] of [
      ['chief', 'foreground', true, true], ['chief-next', 'rollover', true, true],
      ['project', 'lead', false, true], ['project', 'fallback', false, false],
    ]) {
      await bridge._runTurn({ sessionId, turnId, payload: {
        prompt: 'Bounded turn memory test', executionMode: 'readonly', isSuperMaster, hubMemoryRecall,
        sourceMessageId: 'm_source', member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      } });
    }
    assert.deepEqual(observed, [
      'foreground', '/api/sessions/chief/turns/foreground/memory',
      'rollover', '/api/sessions/chief-next/turns/rollover/memory',
      'lead', '/api/sessions/project/turns/lead/memory', 'no-recall',
    ], adapterType);
  }
});

test('semantic Brief runner starts only under a host claim and runs with no tools or reuse', async () => {
  const calls = [];
  const runs = [];
  const bridge = Object.create(WebAgentHubBridge.prototype);
  bridge.hostId = 'host-a';
  bridge._hubApiRequest = async (_method, _route, body) => {
    calls.push(body);
    return { ok: calls.length !== 3, data: { prompt: 'Bounded input', member: { memberId: 'owner' } } };
  };
  bridge.runner = { runTurn: async (args) => { runs.push(args); return { text: '{"result":"brief"}' }; } };
  const event = { hostId: 'host-a', sessionId: 'successor', payload: {
    leaseId: 'lease-1', deadlineAt: new Date(Date.now() + 10_000).toISOString(),
  } };
  await bridge._handleHandoverBrief({ ...event, hostId: 'host-b' });
  await bridge._handleHandoverBrief(event);
  await bridge._handleHandoverBrief(event);
  assert.deepEqual(calls.map((body) => body.kind), ['claim', 'ready', 'claim']);
  assert.equal(runs.length, 1);
  const [run] = runs;
  assert.equal(run.executionMode, 'no_tools');
  assert.equal(run.reasoningEffort, 'low');
  assert.equal(run.disableMcp, true);
  assert.equal(run.disableSkills, true);
  assert.equal(run.autoApprove, false);
  assert.deepEqual(run.hubTools, []);
  assert.notEqual(run.sessionId, event.sessionId);
});

test('restricted tool policy admits code search and GitHub Actions queries only', () => {
  for (const policy of ['readonly', 'orchestrate_only']) {
    for (const toolName of ['lexical_code_search', 'semantic_code_search']) {
      assert.equal(isToolAllowedUnderLocalEditPolicy(toolName, policy), true, toolName);
      assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'mcp', serverName: toolName, toolName }, policy), true, toolName);
    }
    for (const toolName of ['actions_list', 'actions_get']) {
      for (const prefix of ['github-mcp-server-', 'github_', 'mcp__github-mcp-server__', 'mcp__github__']) {
        assert.equal(isToolAllowedUnderLocalEditPolicy(prefix + toolName, policy), true, prefix + toolName);
      }
      const request = { kind: 'mcp', serverName: 'github-mcp-server', toolName };
      assert.equal(isPermissionAllowedUnderLocalEditPolicy(request, policy), true, toolName);
      for (const flag of [{ readOnly: false }, { managedApprovalRequired: true }, { requestSandboxBypass: true }]) {
        assert.equal(isPermissionAllowedUnderLocalEditPolicy({ ...request, ...flag }, policy), false);
      }
    }
    for (const toolName of ['actions_run_trigger', 'rerun_workflow', 'cancel_workflow', 'delete_workflow_run', 'get_workflow_dispatch',
      'actions_create', 'actions_get_extra', 'create_issue', 'update_issue', 'merge_pull_request', 'push_files']) {
      assert.equal(isToolAllowedUnderLocalEditPolicy(`github-mcp-server-${toolName}`, policy), false, toolName);
      assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'mcp', serverName: 'github-mcp-server', toolName, readOnly: true }, policy), false, toolName);
    }
    for (const toolName of ['powershell', 'edit', 'task', 'run_dynamic_workflow', 'sql']) {
      assert.equal(isToolAllowedUnderLocalEditPolicy(toolName, policy), false, toolName);
      assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'custom-tool', toolName }, policy), false, toolName);
    }
  }
});

test('restricted policy admits only bare built-in lifecycle tools', () => {
  for (const policy of ['readonly', 'orchestrate_only']) {
    for (const toolName of ['task_complete', 'report_intent']) {
      assert.equal(isToolAllowedUnderLocalEditPolicy(toolName, policy), true, toolName);
      assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'hook', toolName }, policy), true, toolName);
      for (const source of [{ serverName: toolName }, { kind: 'mcp' }, { kind: 'custom-tool' }, { kind: 'read' }]) {
        assert.equal(isToolAllowedUnderLocalEditPolicy(toolName, policy, source), false, toolName);
        assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'hook', toolName, readOnly: true, ...source }, policy),
          false, JSON.stringify(source));
      }
    }
  }
});

test('Azure DevOps MCP access permits PR diff and check reads but not completion or pipeline mutations', () => {
  for (const [toolName, allowed] of [
    ['repo_pull_request', true], ['repo_list_pull_request_iteration_changes', true], ['pipelines_build', true],
    ['repo_pull_request_thread', true], ['repo_pull_request_thread_write', false],
    ['mcp_ado_repo_get_pull_request_changes', true], ['mcp_ado_pipelines_get_builds', true],
    ['repo_pull_request_write', false], ['repo_vote_pull_request', false], ['pipelines_write', false],
  ]) {
    assert.equal(isToolAllowedUnderLocalEditPolicy(`mcp__ado__${toolName}`, 'orchestrate_only'), allowed);
    assert.equal(isPermissionAllowedUnderLocalEditPolicy({
      kind: 'mcp', serverName: 'ado', toolName, readOnly: true,
    }, 'orchestrate_only'), allowed);
  }
});

test('get_task_status reports progress and delegates the compact list default to the API', async (t) => {
  const bridge = new WebAgentHubBridge({ hubUrl: 'https://example.test', hostId: 'test', hostToken: 'test', runner: {} });
  const notices = [];
  const tool = bridge.buildSuperMasterToolSpecs({
    sessionId: ' s_master ', sourceMessageId: 'm_source', onTool: (label) => notices.push(label),
  }).find(({ name }) => name === 'get_task_status');
  const request = t.mock.method(bridge, '_hubApiRequest', async (method, path) => ({ ok: true, data: { method, path } }));
  const direct = '正在查询直派工单状态…';
  const cases = [
    ['omitted target', {}, 's_master/work-orders', { compact: '1' }, direct],
    ['explicit current target', { roomId: 's_master' }, 's_master/work-orders', { compact: '1' }, direct],
    ['whitespace around current target', { roomId: ' s_master ', workOrderId: 'wo_one' }, 's_master/work-orders/wo_one', {}, direct],
    ['unclassified target', { roomId: 's_room', status: 'active', limit: 3 }, 's_room/work-orders',
      { compact: '1', status: 'active', limit: '3' }, '正在查询工单状态…'],
    ['blocked queue', { status: 'queued_blocked' }, 's_master/work-orders', { compact: '1', status: 'queued_blocked' }, direct],
    ['full list', { compact: false, status: 'terminal' }, 's_master/work-orders', { status: 'terminal', limit: '15' }, direct],
    ['compact detail', { workOrderId: 'wo_one', compact: true, status: 'all', limit: 2 },
      's_master/work-orders/wo_one', { compact: '1' }, direct],
  ];
  assert.deepEqual(tool.parameters.properties.status?.enum, ['active', 'terminal', 'all', 'queued_blocked']);
  for (const [name, args, path, query, notice] of cases) {
    await t.test(name, async () => {
      request.mock.resetCalls();
      notices.length = 0;
      const result = await tool.execute(args);
      const url = new URL(result.path, 'https://example.test');
      assert.equal(result.method, 'GET');
      assert.equal(url.pathname, `/api/sessions/${path}`);
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        ...query, sourceMessageId: 'm_source', superMasterSessionId: 's_master',
      });
      assert.equal(request.mock.callCount(), 1);
      assert.deepEqual([...notices], [notice]);
    });
  }
  const legacyTool = bridge.buildMasterToolSpecs({ sessionId: 's_room', sourceMessageId: 'm_source' })
    .find(({ name }) => name === 'hub_get_task_status');
  const legacy = await legacyTool.execute();
  assert.equal(legacy.path, '/api/sessions/s_room/work-orders?sourceMessageId=m_source');
});

function gitConfigEntries(env) {
  return Array.from({ length: Number(env.GIT_CONFIG_COUNT || 0) }, (_, index) =>
    [env[`GIT_CONFIG_KEY_${index}`], env[`GIT_CONFIG_VALUE_${index}`]]);
}

test('private capability packs use process-only gh credentials for clone and refresh', async (t) => {
  const dir = temporary(t);
  const configDir = path.join(dir, '.web-agent-hub', 'gh-profiles', 'example-owner');
  fs.mkdirSync(configDir, { recursive: true });
  const inheritedCount = Number(process.env.GIT_CONFIG_COUNT || 0);
  const headerKey = 'http.https://github.com/example-owner/.extraheader';
  const inheritedEnv = { ...process.env };
  for (const [key, value] of [
    ['GIT_CONFIG_COUNT', String(inheritedCount + 1)],
    [`GIT_CONFIG_KEY_${inheritedCount}`, headerKey],
    [`GIT_CONFIG_VALUE_${inheritedCount}`, 'Authorization: Bearer fixture'],
    ['GIT_CONFIG_PARAMETERS', "'credential.helper=wrong-runtime-helper'"],
  ]) process.env[key] = value;
  t.after(() => {
    for (const key of ['GIT_CONFIG_COUNT', `GIT_CONFIG_KEY_${inheritedCount}`, `GIT_CONFIG_VALUE_${inheritedCount}`, 'GIT_CONFIG_PARAMETERS']) {
      if (inheritedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = inheritedEnv[key];
    }
  });
  const scopedHostEnv = { ...process.env };
  const calls = [];
  let probes = 0;
  const options = {
    workspaceDir: dir,
    homeDir: dir,
    packs: [{ repo: 'example-owner/example-toolkit' }],
    ttlMs: 0,
    execGh: async (args, { timeoutMs, env }) => {
      probes++;
      assert.deepEqual(args.slice(0, 5), ['auth', 'status', '--active', '--hostname', 'github.com']);
      assert.ok(timeoutMs <= 3000);
      assert.equal(env.GH_PROMPT_DISABLED, '1');
      assert.equal(env.GH_CONFIG_DIR, configDir);
      assert.equal(env.GH_TOKEN, undefined);
      return { stdout: 'example-owner\n' };
    },
    execGit: async (args, { env }) => {
      calls.push(args);
      if (args[0] !== 'rev-parse') {
        assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
        assert.equal(env.GH_CONFIG_DIR, configDir);
        assert.equal(env.GIT_TERMINAL_PROMPT, '0');
        assert.equal(env.GCM_INTERACTIVE, 'never');
        assert.equal(env.GIT_ASKPASS, '');
        assert.deepEqual(gitConfigEntries(env).slice(inheritedCount + 1, inheritedCount + 5), [
          ['core.askPass', ''], ['credential.interactive', 'false'],
          ['credential.helper', ''], ['credential.helper', '!gh auth git-credential'],
        ]);
        if (['clone', 'fetch'].includes(args[0])) assert.deepEqual(gitConfigEntries(env).at(-1), [headerKey, '']);
      }
      if (args[0] === 'clone') fs.mkdirSync(path.join(args.at(-1), '.git'), { recursive: true });
      return args[0] === 'rev-parse' ? 'abc1234' : '';
    },
  };
  assert.equal((await syncCapabilityPacks(options))[0].status, 'synced');
  assert.equal((await syncCapabilityPacks(options))[0].status, 'synced');
  assert.equal(probes, 2);
  assert.equal(calls.filter((args) => args[0] === 'clone').length, 1);
  assert.ok(calls.some((args) => args[0] === 'fetch' && args.includes('--depth')));
  assert.ok(calls.some((args) => args.includes('https://github.com/example-owner/example-toolkit.git')));
  assert.doesNotMatch(JSON.stringify(calls), /credential|token|password/);
  assert.deepEqual({ ...process.env }, scopedHostEnv, 'sync must not mutate the host process environment');
});

test('capability-pack gh helper overrides never persist in a real clone config', async (t) => {
  const dir = temporary(t);
  fs.mkdirSync(path.join(dir, '.web-agent-hub', 'gh-profiles', 'example-owner'), { recursive: true });
  const source = path.join(dir, 'source');
  const git = resolveGitExecutable();
  execFileSync(git, ['init', '--initial-branch=main', source], { stdio: 'ignore' });
  execFileSync(git, ['-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'fixture'], { stdio: 'ignore' });
  const count = Number(process.env.GIT_CONFIG_COUNT || 0);
  const values = {
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: `url.${pathToFileURL(source).href}.insteadOf`,
    [`GIT_CONFIG_VALUE_${count}`]: 'https://github.com/example-owner/example-toolkit.git',
    GIT_CONFIG_GLOBAL: path.join(dir, 'no-global-config'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const [result] = await syncCapabilityPacks({
    workspaceDir: dir,
    homeDir: dir,
    packs: [{ repo: 'example-owner/example-toolkit' }],
    timeoutMs: 60000,
    execGh: async () => ({ stdout: 'example-owner' }),
    async execGit(args, { cwd, env }) {
      // This fixture checks the persisted clone config, not the live HEAD probe deadline.
      assert.ok(args[0] === 'rev-parse' || (args[0] === 'clone' && args.at(-2).startsWith('https:')));
      const { stdout } = await execFileAsync(git, args, { cwd, env, timeout: 60000, windowsHide: true });
      return stdout;
    },
  });
  assert.equal(result.status, 'synced', result.error);
  const config = fs.readFileSync(path.join(dir, '.hub-capabilities', 'example-owner-example-toolkit', '.git', 'config'), 'utf8');
  assert.match(config, /url = https:\/\/github\.com\/example-owner\/example-toolkit\.git/);
  assert.doesNotMatch(config, /credential|helper|token|password|auth git-credential/i);
  assert.ok(fs.existsSync(path.join(dir, '.hub-capabilities', 'example-owner-example-toolkit', '.git', 'shallow')));
});

test('private packs fall back to SSH when the owner profile is missing, wrong, or rejected by HTTPS', async (t) => {
  for (const login of ['', 'alice_microsoft', 'example-owner']) {
    const dir = temporary(t);
    if (login) fs.mkdirSync(path.join(dir, '.web-agent-hub', 'gh-profiles', 'example-owner'), { recursive: true });
    const calls = [];
    let probes = 0;
    const initialCount = Number(process.env.GIT_CONFIG_COUNT || 0);
    const [result] = await syncCapabilityPacks({
      workspaceDir: dir,
      homeDir: dir,
      packs: [{ repo: 'example-owner/example-toolkit' }],
      execGh: async () => { probes++; return { stdout: login }; },
      execGit: async (args, { env }) => {
        if (args[0] === 'rev-parse') return 'abc1234';
        calls.push(args);
        assert.equal(env.GIT_TERMINAL_PROMPT, '0');
        if (args.includes('https://github.com/example-owner/example-toolkit.git')) {
          const helpers = gitConfigEntries(env).slice(initialCount).filter(([key]) => key === 'credential.helper');
          assert.deepEqual(helpers, login === 'example-owner'
            ? [['credential.helper', ''], ['credential.helper', '!gh auth git-credential']] : [['credential.helper', '']]);
          fs.mkdirSync(path.join(args.at(-1), '.git'), { recursive: true });
          throw new Error('Repository not found');
        }
        assert.ok(args.includes('git@github.com:example-owner/example-toolkit.git'));
        assert.match(env.GIT_SSH_COMMAND, /-o BatchMode=yes -o StrictHostKeyChecking=yes$/);
        assert.equal(fs.existsSync(args.at(-1)), false, 'failed partial clone must be removed before SSH retry');
        fs.mkdirSync(path.join(args.at(-1), '.git'), { recursive: true });
        return '';
      },
    });
    assert.equal(result.status, 'synced');
    assert.equal(probes, login ? 1 : 0);
    assert.deepEqual(calls.map((args) => args[0]), ['clone', 'clone']);
  }
});

test('private capability packs use an explicitly mapped local GitHub profile', async (t) => {
  const dir = temporary(t);
  const profileDir = path.join(dir, '.web-agent-hub', 'gh-profiles', 'pack-reader');
  fs.mkdirSync(profileDir, { recursive: true });
  const [result] = await syncCapabilityPacks({
    workspaceDir: dir,
    homeDir: dir,
    packs: [{ repo: 'example-team/private-pack' }],
    githubBindings: { 'example-team/private-pack': 'pack-reader' },
    execGh: async (_args, { env }) => {
      assert.equal(env.GH_CONFIG_DIR, profileDir);
      return { stdout: 'example-collaborator' };
    },
    execGit: async (args, { env }) => {
      if (args[0] === 'rev-parse') return 'abc1234';
      assert.equal(args[0], 'clone');
      assert.equal(env.GH_CONFIG_DIR, profileDir);
      assert.ok(gitConfigEntries(env).some(([key, value]) => key === 'credential.helper' && value === '!gh auth git-credential'));
      fs.mkdirSync(path.join(args.at(-1), '.git'), { recursive: true });
      return '';
    },
  });
  assert.equal(result.status, 'synced');
});

test('capability-pack errors expose only fixed categories, never process output or credentials', async (t) => {
  const secret = 'fixture-private-credential-DO-NOT-REPORT';
  const errors = [
    [new Error(`fatal: Repository not found https://${secret}@github.com/example-owner/example-toolkit.git`), 'authentication_or_not_found'],
    [new Error(`Authentication failed ${secret}`), 'authentication_or_not_found'],
    [new Error(`Could not resolve host: github.com ${secret}`), 'network'],
    [Object.assign(new Error(secret), { killed: true }), 'timeout'],
    [Object.assign(new Error(secret), { code: 'ENOENT' }), 'git_unavailable'],
    [Object.assign(new Error(secret), { code: 'EACCES' }), 'local_io'],
    [new Error(`Host key verification failed ${secret}`), 'ssh_host_key'],
    [new Error(`fatal: couldn't find remote ref missing ${secret}`), 'ref_not_found'],
    [new Error(`unknown Git failure ${secret}`), 'sync_failed'],
  ];
  for (const [error, code] of errors) {
    const dir = temporary(t);
    error.stderr = `${error.message}\nAuthorization: Bearer ${secret}`;
    const [result] = await syncCapabilityPacks({
      workspaceDir: dir,
      packs: [{ repo: 'example-owner/example-toolkit' }],
      execGh: unavailableGh,
      execGit: async () => { throw error; },
    });
    assert.equal(result.status, 'degraded');
    assert.equal(result.errorCode, code);
    assert.equal(result.error, formatCapabilityPackSyncError(error));
    const metadata = fs.readdirSync(path.join(dir, '.hub-capabilities')).filter((name) => name.endsWith('.json'));
    assert.deepEqual(metadata, [], 'failed sync must not persist error output');
    assert.doesNotMatch(JSON.stringify(result), new RegExp(`${secret}|Authorization|https://.*@github`));
  }
});

test('capability-pack commit refs retain shallow fetch fallback without retrying unrelated failures', async (t) => {
  const dir = temporary(t);
  const commands = [];
  const [result] = await syncCapabilityPacks({
    workspaceDir: dir,
    packs: [{ repo: 'example-owner/example-toolkit', ref: 'a'.repeat(40) }],
    execGh: unavailableGh,
    execGit: async (args) => {
      commands.push(args);
      if (args[0] === 'clone') throw new Error('Remote branch aaaa not found in upstream origin');
      if (args[0] === 'init') fs.mkdirSync(path.join(dir, '.hub-capabilities', 'example-owner-example-toolkit', '.git'));
      return args[0] === 'rev-parse' ? 'aaaaaaa' : '';
    },
  });
  assert.equal(result.status, 'synced');
  assert.deepEqual(commands.map((args) => args[0]), ['clone', 'init', 'remote', 'fetch', 'checkout', 'rev-parse']);
  assert.deepEqual(commands[3], ['fetch', '--depth', '1', 'origin', 'a'.repeat(40)]);
});

test('capability pack network Git leaves timers and IPC-style callbacks responsive', async (t) => {
  const dir = temporary(t);
  let requests = 0;
  let timerRan = false;
  let ipcRan = false;
  const ipc = new EventEmitter();
  const server = createServer((_req, res) => {
    requests++;
    // Keep Git waiting on the request until both callbacks have run.
    ipc.once('status', () => {
      ipcRan = true;
      res.writeHead(503).end('offline');
    });
    setTimeout(() => {
      timerRan = true;
      setImmediate(() => ipc.emit('status'));
    }, 0);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const config = {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `url.http://127.0.0.1:${port}/.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/',
    GIT_CONFIG_KEY_1: `url.http://127.0.0.1:${port}/.insteadOf`,
    GIT_CONFIG_VALUE_1: 'git@github.com:',
    GIT_CONFIG_GLOBAL: path.join(dir, 'no-global-config'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const results = await syncCapabilityPacks({
    workspaceDir: dir,
    homeDir: dir,
    packs: [{ repo: 'example/offline' }],
    timeoutMs: 60000,
    execGh: unavailableGh,
  });
  assert.ok(requests > 0, `exercise the production asynchronous Git network path (${results[0].errorCode})`);
  assert.ok(timerRan && ipcRan, 'network Git must yield before sync settles');
  assert.equal(results[0].status, 'degraded');
  assert.equal(results[0].staleCache, false);
  assert.ok(results[0].error);
});

test('workspace Git inspection yields and preserves synchronous injected mocks', async (t) => {
  const dir = temporary(t);
  const git = resolveGitExecutable();
  execFileSync(git, ['init', dir], { stdio: 'ignore' });
  execFileSync(git, ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'test'], { stdio: 'ignore' });
  let ipcRan = false;
  setImmediate(() => { ipcRan = true; });
  const result = await inspectGitWorkspace(dir, { cacheTtlMs: 0, timeoutMs: 15000 });
  assert.ok(ipcRan, 'production workspace inspection must yield to IPC callbacks');
  assert.ok(result.commit);
  const mocked = await inspectGitWorkspace(dir, {
    cacheTtlMs: 0,
    execFileSyncImpl(_binary, args) {
      if (args.includes('--is-inside-work-tree')) return 'true';
      if (args.includes('symbolic-ref')) return 'refs/heads/mock-branch';
      return '';
    },
  });
  assert.equal(mocked.branch, 'mock-branch');
});

test('Azure DevOps push readiness probes the effective target without GitHub auth or interactive prompts', async (t) => {
  const dir = temporary(t);
  const https = 'https://proxy-team.visualstudio.com/DefaultCollection/O365%20Core/_git/Flight';
  const modern = 'https://dev.azure.com/proxy-team/O365%20Core/_git/Flight';
  const ssh = 'proxy-team@vs-ssh.visualstudio.com:v3/proxy-team/O365%20Core/Flight';
  for (const [label, urls, failure, expected, reason, { adoProbeTimeoutMs, envTimeout } = {}, deadline = 8000] of [
    ['alternate HTTPS alias', [modern], null, true],
    ['legacy SSH pushurl', [ssh], null, true],
    ['missing HTTPS credentials', [https], { code: 128 }, false, 'ado_push_unverified'],
    ['SSH deadline', [ssh], { killed: true }, false, 'ado_push_probe_timeout', { adoProbeTimeoutMs: 90000 }, 15000],
    ['HTTPS deadline from env', [https], { code: 'ETIMEDOUT' }, false, 'ado_push_probe_timeout',
      { envTimeout: '4500' }, 4500],
    ['both push URLs must match', [modern, modern.replace('/Flight', '/Other')], null, false, 'ado_push_target_unverified'],
    ['SSH and HTTPS mixed', [modern, ssh], null, false],
  ]) {
    await t.test(label, async () => {
      const probes = [];
      const options = {
        adoProbeTimeoutMs,
        env: { ...process.env, GIT_SSH_VARIANT: 'ssh', GIT_SSH_COMMAND: 'ssh',
          HUB_ADO_PROBE_TIMEOUT_MS: envTimeout || '',
          GIT_ASKPASS: 'fixture-must-not-run', SSH_ASKPASS: 'fixture-must-not-run' },
        execFileSyncImpl(binary, args, opts) {
          assert.notEqual(binary, 'gh');
          if (!args.includes('push')) assert.equal(opts.timeout, 2000);
          if (args.includes('--is-inside-work-tree')) return 'true\n';
          if (args.includes('symbolic-ref')) return 'refs/heads/main\n';
          if (args.includes('get-url')) return `${(args.includes('--push') ? urls : [https]).join('\n')}\n`;
          if (args.includes('--null')) return 'branch.main.pushremote\nflight\0';
          if (args.includes('--get-regexp')) return 'url.https://ghproxy.example/.insteadof https://github.com/\n';
          if (args.includes('push')) {
            probes.push({ args, env: opts.env, timeout: opts.timeout });
            if (failure) throw Object.assign(new Error('private command output'), failure);
          }
          return '';
        },
      };
      assert.deepEqual(await inspectGitWorkspace(dir, { ...options, identityOnly: true }),
        { repo: 'dev.azure.com/proxy-team/o365%20core/flight', remoteHost: 'proxy-team.visualstudio.com' });
      assert.equal(probes.length, 0);
      const result = await inspectGitWorkspace(dir, options);
      assert.equal(result.canGitPush, expected);
      assert.equal(result.canCreatePr, false);
      assert.equal(result.pushHealth, expected ? 'ok' : 'warning');
      if (reason) assert.equal(result.pushHealthReason, reason);
      assert.equal(probes.length, Number(expected || Boolean(failure)));
      if (probes.length) {
        const [{ args, env, timeout }] = probes;
        assert.equal(timeout, deadline);
        assert.ok(args.includes('--dry-run') && args.includes('--no-verify'));
        assert.equal(args[args.indexOf('--') + 1], 'flight');
        assert.equal(env.GIT_TERMINAL_PROMPT, '0');
        assert.equal(env.GCM_INTERACTIVE, 'never');
        assert.equal(env.GIT_ASKPASS, undefined);
        assert.equal(env.SSH_ASKPASS, undefined);
        assert.equal(env.GIT_ALLOW_PROTOCOL, urls[0] === ssh ? 'ssh' : 'https');
        if (urls[0] === ssh) {
          assert.match(env.GIT_SSH_COMMAND, /BatchMode=yes.*StrictHostKeyChecking=yes/);
          assert.equal(result.sshIdentityVerified, expected);
        }
      }
    });
  }
});

test('workspace Git inspection reports only the effective push transport', async (t) => {
  const git = resolveGitExecutable();
  const scp = 'git@github.com:example/project.git';
  const ssh = 'ssh://git@github.com/example/project.git';
  const https = 'https://github.com/example/project.git';
  const privatePush = 'https://push-user:fixture-secret@push.example/private-target.git';
  const fixtures = new Map();
  for (const [name, expected, fetchUrl, config = [], health, failure] of [
    ['SCP', 'ssh', scp, [], 'ok'],
    ['SSH URL', 'ssh', ssh, [], 'ok'],
    ['IPv6 SCP', 'ssh', scp, ['remote.origin.pushurl=git@[2001:db8::1]:repo']],
    ['Git SSH URL', 'ssh', 'git+ssh://git@github.com/example/project.git'],
    ['HTTPS', 'https', https, [], 'warning'],
    ['HTTP', 'http', 'http://github.com/example/project.git'],
    ['SSH fetch, HTTPS pushurl', 'https', scp, [`remote.origin.pushurl=${https}`], 'warning'],
    ['unusable fetch URL with explicit SSH pushurl', 'ssh', `${scp}\n${scp}`, [`remote.origin.pushurl=${ssh}`]],
    ['SSH fetch, HTTPS pushInsteadOf', 'https', scp, ['url.https://github.com/.pushInsteadOf=git@github.com:'], 'warning'],
    ['non-GitHub SSH fetch, HTTPS push', 'https', 'git@gitlab.example:example/project.git', ['remote.origin.pushurl=https://gitlab.example/example/project.git'], 'warning'],
    ['HTTPS fetch, SSH pushurl', 'ssh', https, [`remote.origin.pushurl=${ssh}`], 'ok'],
    ['HTTPS fetch, SSH pushInsteadOf', 'ssh', https, ['url.git@github.com:.pushInsteadOf=https://github.com/'], 'ok'],
    ['insteadOf', 'https', 'fixture:example/project.git', ['url.https://github.com/.insteadOf=fixture:']],
    ['unrelated multiline insteadOf prefix', 'ssh', scp, ['url.https://rewrite.example/.insteadOf=git@github.com:\nelsewhere'], 'ok'],
    ['unrelated multiline pushInsteadOf prefix', 'ssh', scp, ['url.https://rewrite.example/.pushInsteadOf=git@github.com:\r\nelsewhere'], 'ok'],
    ['same transport', 'ssh', https, [`remote.origin.pushurl=${scp}`, `remote.origin.pushurl=${ssh}`]],
    ['mixed', 'mixed', scp, [`remote.origin.pushurl=${ssh}`, `remote.origin.pushurl=${privatePush}`]],
    ['invalid push target alongside SSH', 'unknown', scp, ['remote.origin.pushurl=\t', `remote.origin.pushurl=${ssh}`], 'unknown'],
    ['embedded newline in one push target', 'unknown', scp, [`remote.origin.pushurl=${scp}\n${scp}`], 'unknown'],
    ['insteadOf consumes newline in push URL', 'ssh', scp, [
      'remote.origin.pushurl=fixture:\nproject.git',
      'url.ssh://git@github.com/example/.insteadOf=fixture:\n',
    ]],
    ['pushInsteadOf consumes newline in fetch URL', 'ssh', 'fixture:\nproject.git', [
      'url.ssh://git@github.com/example/.pushInsteadOf=fixture:\n',
    ]],
    ['SSH URL missing repository path', 'unknown', scp, ['remote.origin.pushurl=ssh://git@fixture.invalid', `remote.origin.pushurl=${scp}`], 'unknown'],
    ['SSH URL with root repository path', 'ssh', scp, ['remote.origin.pushurl=ssh://git@demo.example/'], 'warning'],
    ['Windows backslash', 'other', https, ['remote.origin.pushurl=C:\\repo']],
    ['Windows slash', 'other', https, ['remote.origin.pushurl=C:/repo']],
    ['Windows drive relative', 'other', https, ['remote.origin.pushurl=C:repo']],
    ['file URL', 'other', https, ['remote.origin.pushurl=file:///private-target.git']],
    ['file URL with authority but no repository path', 'unknown', scp, ['remote.origin.pushurl=file://demo.example'], 'unknown'],
    ['Git URL', 'other', https, ['remote.origin.pushurl=git://push.example/private-target.git']],
    ['push-only proxy rewrite', 'https', scp, [
      'remote.origin.pushurl=https://github.com/private-target.git',
      'url.https://ghproxy.example/.insteadOf=https://github.com/private-target.git',
    ], 'blocked'],
    ['fallback remote', 'ssh', https, [`remote.upstream.pushurl=${ssh}`]],
    ['multiple remotes without origin', 'unknown', https, [`remote.upstream.pushurl=${ssh}`], 'unknown'],
    ['branch remote selects push target', 'https', scp, ['branch.main.remote=secondary'], 'warning'],
    ['same-named tag does not shadow branch remote', 'https', scp, ['branch.main.remote=secondary'], 'warning', 'ambiguous-branch'],
    ['detached HEAD uses push default', 'https', scp, ['remote.pushDefault=secondary'], 'warning', 'detached-head'],
    ['push default overrides branch remote', 'https', scp, ['branch.main.remote=origin', 'remote.pushDefault=secondary'], 'warning'],
    ['branch push remote overrides push default', 'ssh', scp, ['branch.main.remote=secondary', 'remote.pushDefault=secondary', 'branch.main.pushRemote=origin'], 'ok'],
    ['no remote', 'unknown', ''],
    ['branch probe timeout', 'unknown', scp, ['branch.main.remote=secondary'], 'unknown', 'branch-timeout'],
    ['branch probe failure', 'unknown', scp, ['branch.main.remote=secondary'], 'unknown', 'branch-failure'],
    ['tracking remote config timeout', 'unknown', scp, ['branch.main.remote=secondary'], 'unknown', 'config-timeout'],
    ['push lookup failure', 'unknown', scp, [], 'unknown', 'failure'],
    ['push lookup timeout', 'unknown', scp, [], 'unknown', 'timeout'],
    ['empty output', 'unknown', scp, [], 'unknown', 'empty'],
    ['malformed output', 'unknown', scp, ['remote.origin.pushurl=https://']],
    ['HTTP URL with empty raw authority', 'unknown', scp, ['remote.origin.pushurl=https:////example.invalid/repo']],
    ['HTTP URL with ambiguous userinfo', 'unknown', scp, ['remote.origin.pushurl=https://a@b@example.invalid/repo']],
    ['SCP URL with invalid IPv6', 'unknown', scp, ['remote.origin.pushurl=git@[::::]:repo']],
  ]) {
    const multipleWithoutOrigin = name === 'multiple remotes without origin';
    const remote = name === 'fallback remote' || multipleWithoutOrigin ? 'upstream' : 'origin';
    const realHead = failure === 'ambiguous-branch' || failure === 'detached-head';
    const fixture = `${remote}:${fetchUrl}:${multipleWithoutOrigin}:${realHead ? failure : ''}`;
    if (!fixtures.has(fixture)) {
      const dir = temporary(t);
      const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(dir, 'unused-gitconfig') };
      delete env.GIT_CONFIG_COUNT;
      delete env.GIT_CONFIG_PARAMETERS;
      const run = (args) => execFileSync(git, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env });
      run(['init', '--initial-branch=main', dir]);
      if (fetchUrl) run(['-C', dir, 'remote', 'add', remote, fetchUrl]);
      if (multipleWithoutOrigin) run(['-C', dir, 'remote', 'add', 'zzz', scp]);
      if (fetchUrl === scp) run(['-C', dir, 'remote', 'add', 'secondary', https]);
      if (realHead) {
        run(['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture']);
        run(['-C', dir, ...(failure === 'ambiguous-branch' ? ['tag', 'main'] : ['checkout', '--detach'])]);
      }
      fixtures.set(fixture, { dir, run });
    }
    const { dir, run } = fixtures.get(fixture);
    const settings = config.flatMap((value) => ['-c', value]);
    const drivePushPath = /^remote\.origin\.pushurl=([a-z]:.*)$/i.exec(config[0] ?? '')?.[1];
    let gitFailure;
    const runProbe = (args) => {
      try {
        return run([...settings, ...args]);
      } catch (error) {
        gitFailure = `${args[2]} ${args[3] ?? ''}: ${error.code ?? error.status ?? error.signal}`;
        throw error;
      }
    };
    const result = await inspectGitWorkspace(dir, {
      cacheTtlMs: 0,
      env: {}, probeSsh: async () => 'example',
      execFileSyncImpl(_binary, args) {
        if (args[0] !== '-C') return ''; // no authenticated gh
        if (args.includes('--is-inside-work-tree')) return 'true';
        if (args.includes('symbolic-ref') || args.includes('--abbrev-ref')) {
          if (failure === 'branch-timeout' || failure === 'branch-failure') {
            throw Object.assign(new Error('branch probe failed'), { code: failure === 'branch-timeout' ? 'ETIMEDOUT' : 128 });
          }
          if (realHead) {
            try {
              return runProbe(args);
            } catch (error) {
              if (typeof error.status === 'number') error.code = error.status;
              throw error;
            }
          }
          return args.includes('symbolic-ref') ? 'refs/heads/main' : 'main';
        }
        if (args.includes('config') && args.includes('--get')) throw Object.assign(new Error('unset'), { code: 1 });
        if (!args.includes('remote') && !args.includes('--get-regexp')) return '';
        if (drivePushPath) {
          // Drive-path classification only needs Git's output framing; URL rewrites still use real Git.
          if (args.includes('--get-regexp')) return `remote.origin.url\n${fetchUrl}\0remote.origin.pushurl\n${drivePushPath}\0`;
          if (args.includes('--push')) return `${drivePushPath}\n`;
          if (args.includes('get-url')) return `${fetchUrl}\n`;
          return 'origin\n';
        }
        if (args.includes('--null') && failure === 'config-timeout') {
          throw Object.assign(new Error('config probe timed out'), { code: 'ETIMEDOUT' });
        }
        if (args.includes('--push')) {
          if (failure === 'empty') return '\n';
          if (failure === 'timeout' || failure === 'failure') {
            throw Object.assign(new Error(privatePush), { code: failure === 'timeout' ? 'ETIMEDOUT' : 2 });
          }
        }
        return runProbe(args);
      },
    });
    assert.equal(result?.pushTransport, expected, gitFailure ? `${name} (Git ${gitFailure})` : name);
    if (health) {
      assert.equal(result.pushHealth, health, name);
      assert.equal(result.canGitPush, health === 'ok', name);
    }
    assert.doesNotMatch(JSON.stringify(result), /push-user|fixture-secret|push\.example|ghproxy\.example|private-target|https?:\/\/|ssh:\/\/|git@/);
  }
});

test('concurrent capability pack syncs serialize access to their shared cache', async (t) => {
  const dir = temporary(t);
  let clones = 0;
  const options = {
    workspaceDir: dir,
    packs: [{ repo: 'example/shared' }],
    execGh: unavailableGh,
    execGit: async (args) => {
      if (args[0] === 'clone') {
        clones++;
        await new Promise((resolve) => setTimeout(resolve, 20));
        fs.mkdirSync(path.join(args.at(-1), '.git'), { recursive: true });
      }
      return args[0] === 'rev-parse' ? 'abc1234' : '';
    },
  };
  const [first, second] = await Promise.all([syncCapabilityPacks(options), syncCapabilityPacks(options)]);
  assert.equal(clones, 1);
  assert.equal(first[0].status, 'synced');
  assert.equal(second[0].status, 'cached');
});

test('overlapping worker generations share a filesystem capability-pack lock', async (t) => {
  const dir = temporary(t);
  const otherGeneration = await import(`../../shared/capabilityPacks.mjs?generation=${Date.now()}`);
  let clones = 0;
  let finishClone;
  let cloneStarted;
  const started = new Promise((resolve) => { cloneStarted = resolve; });
  const cloning = new Promise((resolve) => { finishClone = resolve; });
  const pack = { repo: 'example/generations' };
  const execGit = async (args) => {
    if (args[0] === 'clone') {
      clones++;
      fs.mkdirSync(path.join(args.at(-1), '.git'), { recursive: true });
      cloneStarted();
      await cloning;
    }
    return args[0] === 'rev-parse' ? 'abc1234' : '';
  };
  const first = syncCapabilityPacks({ workspaceDir: dir, packs: [pack], execGit, execGh: unavailableGh });
  await started;
  try {
    const blocked = await otherGeneration.syncSingleCapabilityPack({
      workspaceDir: dir, pack, execGit, execGh: unavailableGh, lockTimeoutMs: 1,
    });
    assert.equal(blocked.status, 'degraded');
    assert.equal(blocked.staleCache, false);
    assert.equal(blocked.relPath, '');
    assert.match(blocked.error, /locked/);
    assert.equal(clones, 1, 'another generation must not clone or delete an in-progress cache');
    const second = otherGeneration.syncSingleCapabilityPack({ workspaceDir: dir, pack, execGit, execGh: unavailableGh });
    finishClone();
    assert.equal((await first)[0].status, 'synced');
    assert.equal((await second).status, 'cached');
    assert.equal(clones, 1);
    assert.equal(fs.existsSync(path.join(dir, '.hub-capabilities', 'example-generations.hub-sync.lock')), false);
  } finally {
    finishClone();
    await first;
  }
});

test('capability-pack lock retries transient Windows EPERM delete-pending races', async (t) => {
  const dir = temporary(t);
  const originalOpen = fs.promises.open.bind(fs.promises);
  let epermCalls = 0;
  t.mock.method(fs.promises, 'open', async (targetPath, flags, ...rest) => {
    if (String(targetPath).endsWith('.hub-sync.lock') && flags === 'wx' && epermCalls < 2) {
      epermCalls += 1;
      const err = new Error(`EPERM: operation not permitted, open '${targetPath}'`);
      err.code = 'EPERM';
      throw err;
    }
    return originalOpen(targetPath, flags, ...rest);
  });
  const pack = { repo: 'example/win-eperm-retry' };
  const execGit = async (args) => {
    if (args[0] === 'clone') {
      fs.mkdirSync(path.join(args.at(-1), '.git'), { recursive: true });
    }
    return args[0] === 'rev-parse' ? 'def5678' : '';
  };
  const res = await syncCapabilityPacks({ workspaceDir: dir, packs: [pack], execGit });
  assert.equal(epermCalls, 2);
  assert.equal(res[0].status, 'synced');
  assert.equal(fs.existsSync(path.join(dir, '.hub-capabilities', 'example-win-eperm-retry.hub-sync.lock')), false);
});

function fakeWindows(files, entries = []) {
  return {
    statSync(file) {
      if (!files.includes(file)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { isFile: () => true, mtimeMs: 1 };
    },
    accessSync() {},
    readdirSync() { return entries; },
  };
}

test('Git resolver honors explicit > PATH > newest Copilot cache > standard Windows installs', () => {
  const explicit = 'C:\\custom\\git.exe';
  const onPath = 'C:\\bin\\git.exe';
  const older = 'C:\\Local\\github-copilot-git-2.9.0\\cmd\\git.exe';
  const newer = 'C:\\Local\\github-copilot-git-2.56.1\\cmd\\git.exe';
  const standard = 'C:\\Program Files\\Git\\cmd\\git.exe';
  const x86 = 'C:\\Program Files (x86)\\Git\\cmd\\git.exe';
  const perUser = 'C:\\Local\\Programs\\Git\\cmd\\git.exe';
  const env = {
    WEB_AGENT_HUB_GIT_BIN: explicit,
    Path: '"C:\\bin"',
    LOCALAPPDATA: 'C:\\Local',
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  };
  const files = [explicit, onPath, newer, older, standard, x86, perUser];
  const fsImpl = fakeWindows(files, ['github-copilot-git-2.9.0', 'github-copilot-git-2.56.1']);
  const resolve = () => resolveGitExecutable({ env, platform: 'win32', fsImpl });
  assert.equal(resolve(), explicit);
  files.splice(files.indexOf(explicit), 1);
  assert.equal(resolve(), onPath);
  files.splice(files.indexOf(onPath), 1);
  assert.equal(resolve(), newer);
  files.splice(files.indexOf(newer), 1);
  assert.equal(resolve(), older);
  files.splice(files.indexOf(older), 1);
  assert.equal(resolve(), standard);
  files.splice(files.indexOf(standard), 1);
  assert.equal(resolve(), x86);
  files.splice(files.indexOf(x86), 1);
  assert.equal(resolve(), perUser);
  files.length = 0;
  assert.throws(resolve, { code: 'ENOENT', message: /WEB_AGENT_HUB_GIT_BIN/ });
});

test('Git resolver validates executable files and invalidates a removed cached executable', (t) => {
  const dir = temporary(t);
  const primary = path.join(dir, process.platform === 'win32' ? 'first.exe' : 'first');
  const secondary = path.join(dir, process.platform === 'win32' ? 'git.exe' : 'git');
  fs.writeFileSync(primary, '');
  fs.writeFileSync(secondary, '');
  fs.chmodSync(primary, 0o755);
  fs.chmodSync(secondary, 0o755);
  const env = { WEB_AGENT_HUB_GIT_BIN: primary, PATH: dir };
  assert.equal(resolveGitExecutable({ env }), primary);
  assert.equal(resolveGitExecutable({ env }), primary);
  fs.unlinkSync(primary);
  assert.equal(resolveGitExecutable({ env }), secondary);
  fs.mkdirSync(primary);
  assert.equal(resolveGitExecutable({ env }), secondary);
  if (process.platform !== 'win32') {
    fs.chmodSync(secondary, 0o644);
    assert.throws(() => resolveGitExecutable({ env }), { code: 'ENOENT' });
  }
});

test('shared Git inspection and capability packs use explicit Git executable without PATH', async (t) => {
  const dir = temporary(t);
  const git = resolveGitExecutable();
  const previous = process.env.WEB_AGENT_HUB_GIT_BIN;
  process.env.WEB_AGENT_HUB_GIT_BIN = git;
  t.after(() => {
    if (previous === undefined) delete process.env.WEB_AGENT_HUB_GIT_BIN;
    else process.env.WEB_AGENT_HUB_GIT_BIN = previous;
  });
  execFileSync(git, ['init', dir], { stdio: 'ignore' });
  execFileSync(git, ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'test'], { stdio: 'ignore' });
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path');
  const previousPath = process.env[pathKey];
  process.env[pathKey] = '';
  try {
    assert.ok((await inspectGitWorkspace(dir, { cacheTtlMs: 0, timeoutMs: 15000 })).commit);
    assert.ok((await inspectCapabilityPackDir(dir)).commit);
  } finally {
    process.env[pathKey] = previousPath;
  }
});

test('GitHub SSH handshake is single-flight, expires and accepts only verified success on exit 1', async (t) => {
  const { probeGitHubSshIdentity } = await import('../../shared/gitRepo.mjs');
  const cache = {};
  let now = 1000, attempts = 0, release;
  t.mock.method(Date, 'now', () => now);
  const config = 'user git\nhostname github.com\nport 22\n';
  let route = config;
  const welcome = "Hi Example-owner! You've successfully authenticated, but GitHub does not provide shell access.";
  const options = { cache, async run(program, args, settings) {
    assert.equal(program, 'ssh');
    assert.equal(args.at(-1), 'git@github.com');
    if (args[0] === '-G') return { stdout: route };
    assert.ok(args.includes('BatchMode=yes') && args.includes('StrictHostKeyChecking=yes'));
    assert.equal(settings.timeout, 5000);
    if (++attempts === 1) {
      await new Promise((resolve) => { release = resolve; });
      throw Object.assign(new Error('no shell'), { code: 1, stderr: welcome });
    }
    throw Object.assign(new Error('permission denied'), { code: 255, stderr: `Permission denied (publickey).\n${welcome}` });
  } };
  const first = probeGitHubSshIdentity(options), duplicate = probeGitHubSshIdentity(options);
  await Promise.resolve();
  assert.equal(attempts, 1);
  release();
  assert.deepEqual(await Promise.all([first, duplicate]), ['example-owner', 'example-owner']);
  for (const alternate of [config.replace('port 22', 'port 443'),
    config.replace('github.com', 'ssh.github.com'), `${config}proxyjump proxy.example\n`, `${config}remotecommand other\n`]) {
    route = alternate;
    assert.equal(await probeGitHubSshIdentity(options), '');
  }
  route = config;
  now += 599999;
  assert.equal(await probeGitHubSshIdentity(options), 'example-owner');
  now++;
  assert.equal(await probeGitHubSshIdentity(options), '');
  assert.equal(await probeGitHubSshIdentity(options), '');
  assert.equal(attempts, 2);
});

test('Windows SSH inspection follows Git path and override precedence without running a shell override', async () => {
  const winPath = (...parts) => ['C:', ...parts].join('/');
  const configured = winPath('bin', 'config', 'ssh.exe');
  const override = winPath('bin', 'env', 'ssh.exe');
  const bundled = winPath('bin', 'bundled', 'ssh');
  const home = winPath('local');
  const config = new Map([['core.sshCommand', configured]]);
  const readGit = async (args) => {
    if (args.includes('hub-ssh-path')) return args.at(-1) === 'hub-ssh-path' ? home : `${bundled}\n${home}`;
    const key = args.at(-1);
    if (!config.has(key)) throw Object.assign(new Error('unset'), { code: 1 });
    return config.get(key);
  };
  const resolve = (env = {}) => resolveGitSshClient({ env, readGit, platform: 'win32' });
  assert.equal((await resolve({ GIT_SSH: override })).command, configured);
  assert.equal(await resolve({ GIT_SSH_COMMAND: 'ssh -p 443' }), null);
  const quoted = winPath('Program Files', 'example', 'ssh.exe');
  assert.equal((await resolve({ GIT_SSH_COMMAND: `"${quoted}"` })).command, quoted);
  const nativePath = path.win32.normalize(quoted);
  assert.equal((await resolve({ GIT_SSH_COMMAND: `'${nativePath}'` })).command, nativePath);
  assert.equal(await resolve({ GIT_SSH_COMMAND: `'${nativePath}' -p 443` }), null);
  assert.equal(await resolve({ GIT_SSH_COMMAND: "'/usr/bin/ssh.exe'" }), null);
  assert.equal(await resolve({ GIT_SSH_COMMAND: "'C:ssh.exe'" }), null);
  assert.equal(await resolve({ GIT_SSH_COMMAND: `"${quoted}" -p 443` }), null);
  assert.equal((await resolve({ GIT_SSH_COMMAND: 'ssh' })).command, path.win32.normalize(`${bundled}.exe`));
  config.clear();
  assert.equal((await resolve({ GIT_SSH: override })).command, override);
  assert.equal((await resolve()).env.HOME, path.win32.normalize(home));
  assert.equal(await resolve({ GIT_SSH_VARIANT: 'plink' }), null);
});

test('SSH authentication cache separates workspaces with identical relative identity configuration', async (t) => {
  const { probeGitHubSshIdentity } = await import('../../shared/gitRepo.mjs');
  const first = temporary(t), second = temporary(t);
  let handshakes = 0;
  const run = async (_command, args, { cwd }) => {
    if (args[0] === '-G') return { stdout: 'user git\nhostname github.com\nport 22\nidentityfile .ssh/example\n' };
    handshakes++;
    if (cwd === second) throw Object.assign(new Error('no key'), { code: 255 });
    throw Object.assign(new Error('no shell'), { code: 1,
      stderr: "Hi Example-owner! You've successfully authenticated, but GitHub does not provide shell access." });
  };
  assert.equal(await probeGitHubSshIdentity({ cwd: first, run }), 'example-owner');
  assert.equal(await probeGitHubSshIdentity({ cwd: second, run }), '');
  assert.equal(handshakes, 2);
});

test('healthy non-SSH workspaces reuse the shared TTL cache for repo metadata', async (t) => {
  const dir = temporary(t);
  const git = resolveGitExecutable();
  const run = (...args) => execFileSync(git, ['-C', dir, ...args], { stdio: 'ignore' });
  run('init', '-b', 'main');
  run('remote', 'add', 'origin', 'https://gitlab.com/example/project.git');
  const first = await inspectGitWorkspace(dir, { timeoutMs: 0 });
  assert.equal(first.canGitPush, true);
  assert.equal(first.remoteHost, 'gitlab.com');
  run('remote', 'set-url', 'origin', 'https://gitlab.com/example/other.git');
  assert.deepEqual(await inspectGitWorkspace(dir, { timeoutMs: 0 }), first);
  assert.notEqual((await inspectGitWorkspace(dir, { timeoutMs: 0, cacheTtlMs: 0 })).repo, first.repo);
});

test('turn Git identity is cached for SSH repos without using or replacing push readiness', async (t) => {
  const dir = temporary(t);
  const git = resolveGitExecutable();
  const run = (...args) => execFileSync(git, ['-C', dir, ...args], { stdio: 'ignore' });
  run('init', '-b', 'main');
  run('remote', 'add', 'origin', 'git@github.com:example-owner/project.git');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const opts = { timeoutMs: 0, probeSsh: async () => assert.fail('Unexpected SSH authentication probe') };
  const identity = await inspectGitWorkspace(dir, { ...opts, identityOnly: true });
  assert.deepEqual(identity, { repo: 'example-owner/project', remoteHost: 'github.com' });
  run('remote', 'set-url', 'origin', 'https://gitlab.com/example/new.git');
  t.mock.timers.tick(59_999);
  assert.deepEqual(await inspectGitWorkspace(dir, { ...opts, identityOnly: true }), identity);
  const readiness = await inspectGitWorkspace(dir, opts);
  assert.equal(readiness.repo, 'gitlab.com/example/new');
  assert.equal(readiness.canGitPush, true);
  t.mock.timers.tick(1);
  assert.deepEqual(await inspectGitWorkspace(dir, { ...opts, identityOnly: true }), {
    repo: readiness.repo, remoteHost: 'gitlab.com',
  });
});

test('a previously verified SSH workspace rechecks its effective push target before reporting readiness', { timeout: 120000 }, async (t) => {
  const dir = temporary(t);
  const git = resolveGitExecutable();
  const run = (...args) => execFileSync(git, ['-C', dir, ...args], { stdio: 'ignore' });
  run('init', '-b', 'main');
  run('remote', 'add', 'origin', 'git@github.com:example-owner/project.git');
  run('config', 'core.sshCommand', 'ssh');
  const nested = path.join(dir, 'nested');
  fs.mkdirSync(nested);
  const opts = {
    // Bound the fixture as a whole; per-command timers can mask push-target classification.
    timeoutMs: 0,
    probeSsh: async ({ cwd }) => {
      assert.equal(fs.realpathSync(cwd), fs.realpathSync(dir));
      return 'example-owner';
    },
  };
  assert.equal((await inspectGitWorkspace(nested, opts)).canGitPush, true);
  for (const pushUrl of ['git@github.com:example-owner/repo..name.git', 'ssh://git@github.com:443/example-owner/project.git']) {
    run('remote', 'set-url', '--push', 'origin', pushUrl);
    const result = await inspectGitWorkspace(nested, opts);
    assert.equal(result.canGitPush, false);
    assert.equal(result.pushHealthReason, 'ssh_target_unverified');
  }
});

test('SSH health ignores gh HTTPS identity, while HTTPS and proxy safeguards remain unchanged', async (t) => {
  const dir = temporary(t);
  const cases = [
    ['git@github.com:example-owner/web-agent-hub.git', '', 'ok', false, 'example-owner'],
    ['git@github.com:example-owner/web-agent-hub.git\ngit@github.com:example-owner/web-agent-hub.git',
      '', 'warning', false, 'example-owner', 'ssh_target_unverified'],
    ['git@github.com:example-owner/web-agent-hub.git', 'ssh -i isolated', 'warning', false, 'example-owner', 'ssh_target_unverified'],
    ['ssh://git@ssh.github.com:443/example-owner/web-agent-hub.git', 'ssh -i isolated', 'warning', false, 'example-owner', 'ssh_target_unverified'],
    ['ssh://git@github.com/example-owner/web-agent-hub.git', '', 'ok', false, 'example-owner'],
    ['ssh://git@github.com:22/example-owner/web-agent-hub.git', '', 'warning', false, 'example-owner', 'ssh_target_unverified'],
    ['git@github-alias:example-owner/web-agent-hub.git', '', 'warning', false, 'example-owner', 'ssh_target_unverified'],
    ['git@github.com:example-owner/not a github repo.git', '', 'warning', false, 'example-owner', 'ssh_target_unverified'],
    ['git@github.com:example-owner/web-agent-hub.git', '', 'warning', false, 'someone-else', 'ssh_owner_mismatch'],
    ['git@github.com:example-owner/web-agent-hub.git', '', 'warning', false, '', 'ssh_auth_failed'],
    ['https://github.com/example-owner/web-agent-hub.git', '', 'warning', true],
    ['https://github.com/example-owner/web-agent-hub.git', 'ssh -i isolated', 'warning', true],
    ['git@ghproxy.example:example-owner/web-agent-hub.git', '', 'blocked', false],
  ];
  for (const [remote, sshCommand, expected, expectGh, sshLogin, reason] of cases) {
    let ghCalls = 0;
    const meta = await inspectGitWorkspace(dir, {
      cacheTtlMs: 0,
      env: {}, probeSsh: async () => sshLogin,
      execFileSyncImpl(bin, args) {
        if (bin === 'gh') {
          ghCalls++;
          return 'Logged in to github.com account unrelated-user';
        }
        assert.equal(bin, resolveGitExecutable());
        const command = args.slice(2).join(' ');
        if (command === 'rev-parse --is-inside-work-tree') return 'true';
        if (command === 'remote get-url origin') return remote.split('\n')[0];
        if (command === 'remote get-url --push --all -- origin') return remote;
        if (command === 'symbolic-ref --quiet HEAD') return 'refs/heads/main';
        if (command === 'rev-parse --short=7 HEAD') return 'abcdef0';
        if (command === 'config --local --get core.sshCommand') return sshCommand;
        if (command === 'config --get core.sshCommand') {
          if (sshCommand) return sshCommand;
          throw Object.assign(new Error('unset'), { code: 1 });
        }
        return '';
      },
    });
    assert.equal(meta.pushHealth, expected, remote);
    assert.equal(meta.canGitPush, expected === 'ok', remote);
    if (reason) assert.equal(meta.pushHealthReason, reason);
    assert.equal(ghCalls > 0, expectGh, remote);
    assert.equal(Boolean(meta.sshCommandConfigured), Boolean(sshCommand) && !expectGh);
    assert.equal(JSON.stringify(meta).includes('ssh -i isolated'), false);
  }
});

test('managed clone passes resolved Git executable to asynchronous execution', async (t) => {
  const root = temporary(t);
  let command;
  await cloneManagedRepo({
    repo: 'example-owner/example',
    managedRoot: root,
    execFileImpl(bin, args, opts, callback) {
      command = bin;
      callback(null, '', '');
    },
  });

  await test('GitHub HTTPS without gh and GitHub SSH without a verified owner warn', async (t) => {
    const dir = temporary(t);
    for (const remote of ['https://github.com/example-owner/web-agent-hub.git', 'git@github.com:example-owner/web-agent-hub.git', 'ssh://git@github.com/example-owner/web-agent-hub.git', '']) {
      for (const missing of [true, false]) {
        const meta = await inspectGitWorkspace(dir, {
          cacheTtlMs: 0,
          execFileSyncImpl(binary, args) {
            if (binary === 'gh') {
              if (missing) throw Object.assign(new Error('missing gh'), { code: 'ENOENT' });
              return '';
            }
            const command = args.slice(2).join(' ');
            if (command === 'rev-parse --is-inside-work-tree') return 'true';
            if (command === 'remote get-url origin' || command === 'remote get-url --push --all -- origin') return remote;
            if (command === 'symbolic-ref --quiet HEAD') return 'refs/heads/main';
            return '';
          },
        });
        assert.equal(meta.pushHealth, !remote ? 'blocked' : 'warning');
        if (remote.startsWith('https:')) assert.match(meta.pushHealthReason, /gh.*github\.com.*HTTPS/);
      }
    }
  });
  assert.equal(command, resolveGitExecutable());
});

test('skill directories merge both global locations, config and extras with canonical deduplication', (t) => {
  const home = temporary(t);
  const copilot = path.join(home, '.copilot', 'skills');
  const agents = path.join(home, '.agents', 'skills');
  const config = path.join(home, 'config', 'skills');
  const extra = path.join(home, 'extra');
  for (const dir of [copilot, agents, config, extra]) fs.mkdirSync(dir, { recursive: true });
  assert.deepEqual(resolveSkillDirectories({
    homeDir: home,
    configDir: path.dirname(config),
    skillDirs: `${extra}${path.delimiter}${agents}${path.delimiter}${path.join(home, 'missing')}`,
  }), [config, copilot, agents, extra]);
  const alias = path.join(home, 'alias');
  fs.symlinkSync(copilot, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(resolveSkillDirectories({ homeDir: home, skillDirectories: [copilot, alias, path.join(copilot, '..', 'skills')] }), [copilot]);
  assert.deepEqual(resolveSkillDirectories({ homeDir: home, skillDirectories: ['~/.agents/skills'] }), [agents]);
});

function writeSkill(root, dir, frontmatter) {
  const target = path.join(root, dir);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'SKILL.md'), `---\n${frontmatter}\n---\nIgnored skill body`);
}

test('skill budget recursively counts full descriptions, duplicates, extras and exact thresholds without mutation', (t) => {
  const root = temporary(t);
  const extra = temporary(t);
  writeSkill(root, 'a', 'name: same\ndescription: "hello"');
  writeSkill(root, 'nested/b', "name: same\ndescription: 'longer text'");
  writeSkill(extra, 'c', 'name: unique\ndescription: >-\n  folded\n  description');
  const before = fs.readFileSync(path.join(root, 'a', 'SKILL.md'), 'utf8');
  const options = { skillDirectories: [root, root], extraSkillDirectories: [extra], budgetChars: 34 };
  const budget = scanSkillBudget(options);
  assert.equal(budget.totalSkills, 3);
  assert.equal(budget.uniqueSkills, 2);
  assert.equal(budget.descriptionChars, 34);
  assert.equal(budget.deduplicatedDescriptionChars, 23);
  assert.equal(budget.budgetChars, 34);
  assert.equal(budget.exceeded, false);
  assert.deepEqual(budget.errors, []);
  assert.equal(budget.duplicates.length, 1);
  assert.equal(budget.duplicates[0].name, 'same');
  assert.equal(budget.duplicates[0].count, 2);
  assert.equal(budget.duplicates[0].paths.length, 2);
  assert.equal(scanSkillBudget({ ...options, budgetChars: 33 }).exceeded, true);
  assert.equal(fs.readFileSync(path.join(root, 'a', 'SKILL.md'), 'utf8'), before);
  assert.deepEqual(scanSkillBudget().duplicates, []);
  assert.throws(() => scanSkillBudget({ budgetChars: -1 }), RangeError);
});

test('skill budget handles BOM, CRLF, quoted hashes, block descriptions, symlink cycles and scan errors', (t) => {
  const root = temporary(t);
  writeSkill(root, 'literal', "name: literal\ndescription: |-\n  first line\n  second line");
  writeSkill(root, 'quoted', 'name: quoted\ndescription: "keep # hash" # comment');
  writeSkill(root, 'invalid', 'name: incomplete');
  const file = path.join(root, 'quoted', 'SKILL.md');
  fs.writeFileSync(file, `\uFEFF${fs.readFileSync(file, 'utf8').replace(/\n/g, '\r\n')}`);
  fs.symlinkSync(root, path.join(root, 'cycle'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = scanSkillBudget({ skillDirectories: [root, path.join(root, 'missing')] });
  assert.equal(result.totalSkills, 2);
  assert.equal(result.descriptionChars, 'first line\nsecond line'.length + 'keep # hash'.length);
  assert.deepEqual(result.errors.map((error) => error.code).sort(), ['ENOENT', 'INVALID_SKILL_FRONTMATTER']);
});

test('wrapped plain and quoted YAML descriptions retain their entire budget and capability summaries', async (t) => {
  const root = temporary(t);
  const long = 'x'.repeat(15001);
  for (const [name, description] of [
    ['plain', `short\n  ${long}`],
    ['double', `"short\n  ${long}"`],
    ['single', `'short\n  ${long}'`],
  ]) {
    const pack = path.join(root, name);
    writeSkill(pack, 'skills/example', `name: ${name}\ndescription: ${description}`);
    const result = scanSkillBudget({ skillDirectories: [pack] });
    assert.equal(result.totalSkills, 1, name);
    assert.equal(result.descriptionChars, 15007, name);
    assert.equal(result.exceeded, true, name);
    assert.deepEqual(result.errors, [], name);
    assert.equal((await inspectCapabilityPackDir(pack, { execGit: () => '' })).skills[0].description, `short ${long}`.slice(0, 100));
  }
});

test('SDK skill budget warns without blocking, while lightweight turns skip directory loading and scanning', async (t) => {
  const root = temporary(t);
  writeSkill(root, 'large', `name: large\ndescription: ${'x'.repeat(15001)}`);
  const opts = [];
  const warnings = [];
  class Client {
    async start() {}
    async stop() {}
    async createSession(options) {
      opts.push(options);
      return { sessionId: `sdk-${opts.length}`, on() { return () => {}; }, async sendAndWait() {}, async disconnect() {} };
    }
    async resumeSession(id, options) { return this.createSession(options); }
  }
  const runner = createCopilotRunner({
    engine: 'sdk',
    skillDirectories: [root],
    sdkLoader: async () => ({ CopilotClient: Client }),
    sessionMapPath: path.join(root, 'map.json'),
    logger: { warn(...args) { warnings.push(args); } },
  });
  const ctx = { sessionId: 'test', prompt: 'test', workspaceDir: root, member: { role: 'owner' } };
  assert.equal(runner.getSkillBudgetInfo(), null, 'unobserved skill budget must not be reported as zero');
  await runner.runTurn(ctx);
  await runner.runTurn(ctx);
  assert.equal(warnings.length, 2);
  const report = JSON.parse(warnings[0][1]);
  assert.equal(report.descriptionChars, 15001);
  assert.equal(report.budgetChars, 15000);
  assert.equal(report.exceeded, true);
  const expectedBudget = { totalSkills: 1, totalChars: 15001, budgetChars: 15000, exceeded: true };
  assert.deepEqual(runner.getSkillBudgetInfo(), expectedBudget);
  const detachedSnapshot = runner.getSkillBudgetInfo();
  detachedSnapshot.totalSkills = 999;
  assert.deepEqual(runner.getSkillBudgetInfo(), expectedBudget);
  for (const flag of [{ disableSkills: true }, { isSuperMasterAsk: true, executionMode: 'readonly' }, { executionMode: 'no_tools' }]) {
    await runner.runTurn({ ...ctx, ...flag });
    assert.equal(opts.at(-1).skillDirectories, undefined);
  }
  assert.equal(warnings.length, 2);
  fs.renameSync(path.join(root, 'large', 'SKILL.md'), path.join(root, 'large', 'SKILL.saved'));
  assert.deepEqual(runner.getSkillBudgetInfo(), expectedBudget, 'telemetry must reuse the observed snapshot without filesystem scans');
});

test('MCP cache and relay strip ANSI before applying summary limits', () => {
  const colored = `${'\x1b[31m'.repeat(100)}actionable error\x1b[0m`;
  assert.equal(sanitizeRelayText(colored, 16), 'actionable error');
  const bridge = new WebAgentHubBridge({ hubUrl: 'https://example.test', hostId: 'test', hostToken: 'test', runner: {} });
  bridge._recordMcpStatusCache({ serverId: 'example', status: 'error', error: colored });
  assert.equal(bridge._mcpServerCache.get('example').error, 'actionable error');
});

test('ACP stderr strips color codes before the rolling buffer discards actionable errors', async (t) => {
  const root = temporary(t);
  const runner = createCopilotRunner({
    engine: 'acp',
    copilotBin: 'copilot',
    sessionMapPath: path.join(root, 'map.json'),
    spawnImpl() {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      setImmediate(() => {
        child.stderr.write(`actionable MCP failure${'\x1b[31m'.repeat(1000)}\x1b[0m`);
        child.emit('close', 1, null);
      });
      return child;
    },
    logger: { warn() {} },
  });
  await assert.rejects(() => runner.runTurn({
    sessionId: 'ansi-test', prompt: 'test', workspaceDir: root, member: { role: 'owner' },
  }), (error) => {
    assert.match(error.message, /actionable MCP failure/);
    assert.equal(error.message.includes('\x1b'), false);
    return true;
  });
});

test('release bundle contains new shared dependencies and resolved commit metadata', (t) => {
  const dir = temporary(t);
  const manifest = buildCopilotWorkerRelease({ outDir: dir });
  const bundle = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'bundle.bin'))));
  assert.match(manifest.commit, /^[a-f0-9]{12}$/);
  assert.ok(bundle.files['adapters/shared/gitExec.mjs']);
  assert.ok(bundle.files['adapters/shared/skillMetadata.mjs']);
  assert.ok(bundle.files['adapters/shared/azureAuth.mjs']);
  assert.ok(bundle.files['adapters/shared/azureProcess.mjs']);
  assert.ok(bundle.files['adapters/shared/adoPr.mjs']);
});

test('inspectGitWorkspace does not cache transient timeout errors and recovers on retry', async (t) => {
  const dir = temporary(t);
  const { clearGitInspectCache } = await import('../../shared/gitRepo.mjs');
  clearGitInspectCache(dir);
  let calls = 0;
  const timedOut = await inspectGitWorkspace(dir, {
    cacheTtlMs: 60000,
    execFileSyncImpl() {
      calls++;
      throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT', killed: true });
    },
  });
  assert.equal(timedOut, null);
  const recovered = await inspectGitWorkspace(dir, {
    cacheTtlMs: 60000,
    execFileSyncImpl(_bin, args) {
      calls++;
      if (args.includes('--is-inside-work-tree')) return 'true';
      if (args.includes('symbolic-ref')) return 'refs/heads/main';
      if (args.includes('--short=7')) return '1234567';
      return '';
    },
  });
  assert.equal(recovered?.branch, 'main');
  assert.ok(calls >= 2);
});

test('collectCopilotWorkspaceTree inspects workspaces concurrently after slicing maxWorkspaces and skips untracked dirs with Desktop DB', async (t) => {
  const dir = temporary(t);
  const { collectCopilotWorkspaceTree } = await import('../src/sessions.mjs');
  const { DatabaseSync } = await import('node:sqlite');
  const stateRoot = path.join(dir, 'session-state');
  const dbPath = path.join(dir, 'data.db');
  fs.mkdirSync(stateRoot, { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projects (id TEXT, name TEXT, main_repo_path TEXT, github_owner TEXT, github_repo TEXT);
    CREATE TABLE workspaces (id TEXT, name TEXT, session_id TEXT, archived_at TEXT, creator_session_id TEXT, updated_at TEXT, project_id TEXT);
    CREATE TABLE sessions (id TEXT, title TEXT, session_type TEXT, is_running INTEGER, archived_at TEXT, updated_at TEXT);
  `);
  for (let i = 1; i <= 5; i++) {
    const sid = `sid-${i}`;
    fs.mkdirSync(path.join(stateRoot, sid), { recursive: true });
    fs.writeFileSync(path.join(stateRoot, sid, 'workspace.yaml'), `cwd: ${path.join(dir, `repo-${i}`)}\n`);
    db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)').run(`p-${i}`, `repo-${i}`, path.join(dir, `repo-${i}`), 'example-owner', `repo-${i}`);
    db.prepare('INSERT INTO workspaces VALUES (?, ?, ?, NULL, NULL, ?, ?)').run(`w-${i}`, `repo-${i}`, sid, `2026-12-12T0${i}:00:00Z`, `p-${i}`);
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, 0, NULL, ?)').run(sid, `Session ${i}`, 'workspace', `2026-12-12T0${i}:00:00Z`);
  }
  // Create untracked session-state directory that should never be inspected when data.db exists
  const orphanDir = path.join(stateRoot, 'orphan-untracked');
  fs.mkdirSync(orphanDir, { recursive: true });
  fs.writeFileSync(path.join(orphanDir, 'workspace.yaml'), 'cwd: /should-not-be-read\n');
  db.close();

  let active = 0;
  let maxActive = 0;
  const inspected = [];
  const tree = await collectCopilotWorkspaceTree({
    sessionStateRoot: stateRoot,
    appDbPath: dbPath,
    maxWorkspaces: 3,
    inspectGit: async (wsPath) => {
      active++;
      maxActive = Math.max(maxActive, active);
      inspected.push(path.basename(wsPath));
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      return { branch: 'main', commit: 'abc1234', dirty: false, pushHealth: 'ok', canGitPush: true };
    },
  });
  assert.equal(tree.length, 3);
  assert.equal(inspected.length, 3, 'must only inspect git after slicing to maxWorkspaces');
  assert.ok(maxActive >= 2, `expected concurrent git inspection, got maxActive=${maxActive}`);
  assert.equal(tree.some((w) => w.path === '/should-not-be-read'), false);
});

