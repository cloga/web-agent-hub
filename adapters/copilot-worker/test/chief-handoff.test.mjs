import assert from 'node:assert/strict';
import test from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { buildHandoffToChiefTool, buildOrdinaryDirectChatTools, buildReadChiefHandoffResultTool, buildReadSessionReferenceTool } from '../../shared/bridge/chief-handoff.mjs';
import { isToolAllowedUnderLocalEditPolicy } from '../../shared/policy.mjs';

test('handoff_to_chief and read_chief_handoff_result are allowed as registered hub tools under readonly policy without external MCP spoofing', () => {
  assert.equal(isToolAllowedUnderLocalEditPolicy('handoff_to_chief', 'readonly', { kind: 'custom-tool' }), true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('handoff_to_chief', 'readonly', { serverName: 'untrusted' }), false);
  assert.equal(isToolAllowedUnderLocalEditPolicy('read_chief_handoff_result', 'readonly', { kind: 'custom-tool' }), true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('read_chief_handoff_result', 'readonly', { serverName: 'untrusted' }), false);
  const desc = buildHandoffToChiefTool({}, { sessionId: 's_1', turnId: 't_1' }).description;
  assert.match(desc, /device_get_diagnostics/);
  assert.match(desc, /get_host_telemetry/);
  assert.match(desc, /ask_host_readonly/);
  const voice = buildHandoffToChiefTool({}, { isVoiceTurn: true }).description;
  assert.match(voice, /summary.*prompt.*现象、目标、约束与预期结果/);
  assert.match(voice, /不.*指定实现路径/);
  assert.match(voice, /不.*重复.*隐私脱敏护栏/);
});

test('handoff_to_chief forwards readonly queries directly without approval prompt and polls for Chief reply by default', async () => {
  const apiCalls = [];
  let approvalCalls = 0;
  let pollCount = 0;
  const bridge = {
    async requestWebApproval() { approvalCalls += 1; return 'allowed-once'; },
    async _hubApiRequest(method, url, body) {
      apiCalls.push({ method, url, body });
      if (method === 'POST') {
        return { ok: true, httpStatus: 202, data: { chiefSessionId: 's_chief', turnId: 't_c1', queued: false } };
      }
      pollCount += 1;
      if (pollCount === 1) {
        return { ok: true, httpStatus: 200, data: { status: 'running', turnId: 't_c1', chiefSessionId: 's_chief', reply: null } };
      }
      return {
        ok: true,
        httpStatus: 200,
        data: { status: 'completed', turnId: 't_c1', chiefSessionId: 's_chief', reply: 'All hosts healthy.', messageId: 'm_c1' },
      };
    },
  };
  const tool = buildHandoffToChiefTool(bridge, {
    sessionId: 's_1', turnId: 't_1', executionMode: 'readonly', pollIntervalMs: 10,
  });
  const res = await tool.execute({
    summary: 'Check fleet status',
    prompt: 'Which hosts are online?',
    scope: 'readonly',
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'completed');
  assert.equal(res.reply, 'All hosts healthy.');
  assert.equal(res.timedOut, false);
  assert.equal(approvalCalls, 0);
  assert.equal(apiCalls[0].method, 'POST');
  assert.equal(apiCalls[0].url, '/api/super-master/handoff');
  assert.equal(apiCalls[0].body.scope, 'readonly');
  assert.equal(apiCalls[0].body.userApproved, false);
  assert.equal(pollCount, 2);
  assert.equal(apiCalls[1].method, 'GET');
  assert.equal(apiCalls[1].url, '/api/super-master/handoff/t_c1?sourceSessionId=s_1');

  // waitForReply: false skips polling and returns immediately
  const beforeLen = apiCalls.length;
  const noWait = await tool.execute({
    summary: 'Fire and forget readonly',
    prompt: 'Check later',
    scope: 'readonly',
    waitForReply: false,
  });
  assert.equal(noWait.ok, true);
  assert.equal(noWait.turnId, 't_c1');
  assert.match(noWait.message, /Chief/);
  assert.equal(apiCalls.length, beforeLen + 1);
});

test('handoff_to_chief returns timedOut=true on slow readonly turn and read_chief_handoff_result retrieves it later', async () => {
  let replyReady = false;
  const bridge = {
    async _hubApiRequest(method) {
      if (method === 'POST') {
        return { ok: true, httpStatus: 202, data: { chiefSessionId: 's_chief', turnId: 't_slow', queued: true } };
      }
      if (!replyReady) {
        return { ok: true, httpStatus: 200, data: { status: 'queued', turnId: 't_slow', chiefSessionId: 's_chief', reply: null } };
      }
      return { ok: true, httpStatus: 200, data: { status: 'completed', turnId: 't_slow', chiefSessionId: 's_chief', reply: 'Finished later.' } };
    },
  };
  const handoffTool = buildHandoffToChiefTool(bridge, {
    sessionId: 's_1', turnId: 't_1', executionMode: 'autopilot', pollIntervalMs: 10,
  });
  const timedOutRes = await handoffTool.execute({
    summary: 'Slow check',
    prompt: 'Deep fleet scan',
    scope: 'readonly',
    timeoutSeconds: 0.02,
  });
  assert.equal(timedOutRes.ok, true);
  assert.equal(timedOutRes.timedOut, true);
  assert.equal(timedOutRes.status, 'queued');
  assert.equal(timedOutRes.turnId, 't_slow');

  replyReady = true;
  const readTool = buildReadChiefHandoffResultTool(bridge, { sessionId: 's_1', pollIntervalMs: 10 });
  const followUp = await readTool.execute({ turnId: 't_slow' });
  assert.equal(followUp.ok, true);
  assert.equal(followUp.status, 'completed');
  assert.equal(followUp.reply, 'Finished later.');

  // In-flight abort during GET readback must report aborted: true, not HTTP 500 HANDOFF_READBACK_FAILED
  const ac = new AbortController();
  const abortBridge = {
    async _hubApiRequest(_method, _url, _body, opts) {
      ac.abort();
      return { ok: false, httpStatus: 0, error: opts?.signal?.aborted ? 'Aborted' : 'Network error' };
    },
  };
  const abortedReadTool = buildReadChiefHandoffResultTool(abortBridge, { sessionId: 's_1', signal: ac.signal, pollIntervalMs: 10 });
  const abortedRes = await abortedReadTool.execute({ turnId: 't_slow' });
  assert.equal(abortedRes.ok, false);
  assert.equal(abortedRes.aborted, true);
  assert.equal(abortedRes.code, undefined);
});

test('handoff_to_chief submits zero-blocking Decision Inbox approval in readonly mode (and when deferApproval=true) while forcing synchronous approval in autopilot mode', async () => {
  const apiCalls = [];
  const approvalArgs = [];
  const bridge = {
    async requestWebApproval(args) {
      approvalArgs.push(args);
      return args.summary.includes('reject-me') ? 'rejected' : 'allowed-once';
    },
    async _hubApiRequest(method, url, body) {
      apiCalls.push({ method, url, body });
      if (body?.deferApproval === true) {
        return {
          ok: true,
          httpStatus: 202,
          data: {
            pending: true,
            pendingApproval: true,
            status: 'pending_approval',
            runId: 'chh_readonly_1',
            approvalId: 'apr_chh_readonly_1',
            decisionId: 'dec_readonly_1',
            chiefSessionId: 's_chief',
          },
        };
      }
      return { ok: true, httpStatus: 202, data: { chiefSessionId: 's_chief', turnId: 't_c2', queued: true } };
    },
  };

  // Readonly session submits zero-blocking approval to Decision Inbox without calling requestWebApproval
  const readonlyTool = buildHandoffToChiefTool(bridge, { sessionId: 's_1', turnId: 't_1', executionMode: 'readonly' });
  const deferred = await readonlyTool.execute({ summary: 'Sync', prompt: 'Write files', scope: 'action' });
  assert.equal(deferred.ok, true);
  assert.equal(deferred.approved, false);
  assert.equal(deferred.pendingApproval, true);
  assert.equal(deferred.status, 'pending_approval');
  assert.equal(deferred.decisionId, 'dec_readonly_1');
  assert.equal(approvalArgs.length, 0);
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].body.userApproved, false);
  assert.equal(apiCalls[0].body.deferApproval, true);

  // no_tools mode remains strictly fail-closed
  const noTools = buildHandoffToChiefTool(bridge, { sessionId: 's_1', turnId: 't_nt', executionMode: 'no_tools' });
  const blockedNoTools = await noTools.execute({ summary: 'Sync', prompt: 'Write files', scope: 'action' });
  assert.equal(blockedNoTools.ok, false);
  assert.equal(blockedNoTools.code, 'NO_TOOLS_BLOCKED');

  // Explicit deferApproval: true also works non-blockingly in hitl/autopilot mode
  const hitlTool = buildHandoffToChiefTool(bridge, { sessionId: 's_1', turnId: 't_hitl', executionMode: 'hitl' });
  const hitlDeferred = await hitlTool.execute({ summary: 'Async handoff', prompt: 'Delegate to Chief', scope: 'action', deferApproval: true });
  assert.equal(hitlDeferred.ok, true);
  assert.equal(hitlDeferred.pendingApproval, true);
  assert.equal(approvalArgs.length, 0);
  assert.equal(apiCalls.length, 2);

  // Default autopilot/hitl action handoff still forces explicit synchronous approval
  const autopilotTool = buildHandoffToChiefTool(bridge, { sessionId: 's_1', turnId: 't_2', executionMode: 'autopilot' });
  const rejected = await autopilotTool.execute({ summary: 'reject-me', prompt: 'Do risky op', scope: 'action' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.approved, false);
  assert.equal(approvalArgs[0].forcePrompt, true);
  assert.equal(apiCalls.length, 2);

  const approved = await autopilotTool.execute({ summary: 'Sync PR #62', prompt: 'Sync practices', scope: 'action' });
  assert.equal(approved.ok, true);
  assert.equal(approved.queued, true);
  assert.equal(approvalArgs[1].forcePrompt, true);
  assert.equal(apiCalls.length, 3);
  assert.equal(apiCalls[2].body.userApproved, true);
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
    workspacesMap: { family: process.cwd(), kid: process.cwd() },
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

  // Normal interactive direct chat: gets sensory device tools + request_human_decision + get_host_telemetry, handoff_to_chief, read_chief_handoff_result, and read_session_reference
  await dispatchTurn('s_direct_1', 't_direct_1', { prompt: 'Take over s_old', executionMode: 'autopilot' });
  assert.deepEqual(capturedTools[0].sort(), [
    'ask_host_readonly',
    'cloud_cost_get',
    'device_command',
    'device_get_diagnostics',
    'device_move_head',
    'device_set_led',
    'device_set_volume',
    'device_show_image',
    'device_take_photo',
    'get_host_telemetry',
    'get_quick_summary',
    'git_readonly',
    'handoff_to_chief',
    'list_devices',
    'music_control',
    'read_a2a_payload',
    'read_chief_handoff_result',
    'read_host_action_result',
    'read_session_reference',
    'read_tool_output_slice',
    'request_human_decision',
    'request_model_escalation',
    'run_host_action',
    'screen_push',
    'smart_home_control',
    'smart_home_list',
    'start_background_research',
    'tv_capture_screen',
    'tv_play_video',
    'tv_remote_control',
    'weather_get',
    'werewolf_get_status',
    'werewolf_start_game',
    'werewolf_stop_game',
  ]);

  // Pure Relay interactive direct chat: gets get_host_telemetry, read_a2a_payload, and read_session_reference (no handoff_to_chief)
  await dispatchTurn('s_relay_1', 't_relay_1', { prompt: 'Take over s_old', executionMode: 'autopilot', relayOnly: true });
  assert.deepEqual(capturedTools[1].sort(), ['get_host_telemetry', 'get_quick_summary', 'read_a2a_payload', 'read_session_reference', 'read_tool_output_slice']);

  // no_tools mode: neither hub tool is exposed
  await dispatchTurn('s_notools_1', 't_notools_1', { prompt: 'Just answer', executionMode: 'no_tools' });
  assert.deepEqual(capturedTools[2], []);
  await dispatchTurn('s_voice', 't_voice', { prompt: 'Status', phaseProfile: 'stackchan', executionMode: 'autopilot' });
  assert.ok(capturedTools.at(-1).includes('device_command'));
  assert.ok(capturedTools.at(-1).includes('request_model_escalation'));

  for (const role of ['owner', 'family', 'kid']) {
    const previous = capturedTools.length;
    await dispatchTurn(`s_${role}`, `t_${role}`, {
      prompt: 'Telemetry', executionMode: 'readonly', member: { memberId: role, role, workspaceKey: role },
    });
    assert.equal(capturedTools.length, previous + 1);
    assert.equal(capturedTools.at(-1).includes('cloud_cost_get'), role === 'owner');
    assert.equal(capturedTools.at(-1).includes('request_model_escalation'), role === 'owner');
  }

  const chief = {
    prompt: 'Preview', isSuperMaster: true, turnProfile: 'super_master_interactive',
    executionMode: 'readonly', localEditPolicy: 'orchestrate_only', sourceMessageId: 'source',
  };
  await dispatchTurn('chief', 'legacy', chief);
  const legacy = capturedTools.at(-1);
  assert.ok(!legacy.includes('device_command') && !legacy.includes('list_devices'));
  assert.ok(legacy.includes('device_show_image') && !legacy.includes('screen_push'));
  await dispatchTurn('chief', 'interactive', { ...chief,
    member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner', quickSummaryEnabled: true, screenPushEnabled: true, deviceCommandMode: 'readonly' } });
  assert.deepEqual(capturedTools.at(-1).sort(),
    [...legacy, 'screen_push', 'list_devices', 'device_command', 'request_model_escalation', 'get_quick_summary'].sort());

  await dispatchTurn('chief', 'handoff', { ...chief, chiefReadonly: true,
    member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner', quickSummaryEnabled: true, screenPushEnabled: true, deviceCommandMode: 'readonly' } });
  const readonly = capturedTools.at(-1);
  assert.ok(readonly.includes('get_quick_summary'));
  assert.ok(readonly.includes('get_task_status') && readonly.includes('ask_agents') && readonly.includes('get_host_telemetry'));
  assert.deepEqual(readonly.filter((name) => ![
    'get_global_directory', 'list_repo_pull_requests', 'get_github_auth_status', 'list_projects', 'ask_agents',
    'get_task_status', 'read_session_reference', 'get_host_telemetry', 'get_quick_summary', 'read_memory_entries', 'read_a2a_payload', 'read_tool_output_slice',
  ].includes(name)), []);
});

test('handoff_to_chief(scope=readonly) reports pendingApproval/privacyGated cleanly instead of approved=true (#1521)', async () => {
  const bridge = {
    _hubApiRequest: async (method, path) => {
      assert.equal(method, 'POST');
      assert.equal(path, '/api/super-master/handoff');
      return {
        ok: true,
        httpStatus: 202,
        data: {
          ok: true,
          pending: true,
          pendingApproval: true,
          privacyGated: true,
          status: 'pending_approval',
          runId: 'chh_priv_1',
          decisionId: 'dec_priv_1',
          approvalId: 'apr_chh_priv_1',
          chiefSessionId: 's_chief',
          turnId: null,
          scope: 'readonly',
        },
      };
    },
  };
  const handoff = buildHandoffToChiefTool(bridge, { sessionId: 's_sc_1', turnId: 't_1', executionMode: 'readonly' });
  const out = await handoff.execute({
    summary: '查实盘持仓',
    prompt: '查 Trinity-Alpha 实盘账户持仓',
    scope: 'readonly',
  });
  assert.equal(out.ok, true);
  assert.equal(out.approved, false, 'privacy-gated readonly handoff must NOT report approved=true');
  assert.equal(out.pendingApproval, true);
  assert.equal(out.privacyGated, true);
  assert.equal(out.decisionId, 'dec_priv_1');
  assert.match(out.message, /隐私|待你拍板/);
});

test('Owner auto-approval attempts never retry on ambiguous failure, unrelated 403 or user rejection', async () => {
  for (const [httpStatus, code, expectedPrompts] of [
    [0, 'TIMEOUT', 0], [503, 'HANDOFF_APPROVAL_REQUIRED', 0], [403, 'SOURCE_SESSION_FORBIDDEN', 0],
    [403, 'HANDOFF_APPROVAL_REQUIRED', 1],
  ]) {
    let prompts = 0;
    const posts = [];
    const tool = buildHandoffToChiefTool({
      async requestWebApproval() { prompts++; return 'rejected'; },
      async _hubApiRequest(method, path, body) {
        posts.push(body);
        return { ok: false, httpStatus, data: { code, decisionExplanation: '请确认' } };
      },
    }, { member: { role: 'owner' }, sessionId: 's', turnId: 't' });
    const result = await tool.execute({ summary: '评估', prompt: '比较方案' });
    assert.equal(result.approved, false);
    assert.equal(prompts, expectedPrompts);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].tryAutoApprove, true);
    assert.equal(posts[0].userApproved, false);
  }
});

test('voice actions forward optional dev intake and explain direct, reused and running decisions without polling', async () => {
  const actionCategory = 'dev_requirement_intake';
  for (const data of [
    { status: 'dispatched', turnId: 't_auto', authMode: 'voiceprint_owner_low_risk_auto', decisionExplanation: '低风险免审，仍走 PR' },
    { status: 'pending_approval', decisionId: 'dec_pending', deduplicated: true, decisionExplanation: '已有审批，请在待你拍板确认' },
    { status: 'queued', turnId: 't_prev', deduplicated: true, alreadySubmitted: true, decisionExplanation: '已提交，执行中' },
  ]) {
    const tool = buildHandoffToChiefTool({
      async _hubApiRequest(method, path, body) {
        assert.equal(method, 'POST');
        assert.equal(body.actionCategory, data.authMode ? undefined : actionCategory);
        assert.equal(body.tryAutoApprove, undefined);
        assert.equal(body.userApproved, false);
        return { ok: true, data };
      },
    }, { sessionId: 's_voice', turnId: 't_source', member: { role: 'owner' }, isVoiceTurn: true, executionMode: 'readonly' });
    assert.deepEqual(tool.parameters.properties.actionCategory.enum, [actionCategory]);
    const result = await tool.execute({ scope: 'action', actionCategory: data.authMode ? undefined : actionCategory, summary: '分页', prompt: '新增分页' });
    assert.equal(result.approved, data.status !== 'pending_approval');
    for (const key of ['authMode', 'decisionExplanation', 'deduplicated', 'alreadySubmitted']) assert.equal(result[key], data[key]);
    assert.doesNotMatch(result.message, /主动告诉你|Chief|turnId|PR/);
    if (result.pendingApproval) assert.match(result.message, /网页端确认/);
    else if (result.alreadySubmitted) assert.match(result.message, /已提交/);
    else assert.match(result.message, /已通过.*验证/);
    assert.equal(result.doNotPollInSameTurn, true);
  }
});

test('categorized voice requests wait only for a confirmed auto handoff; pending approval never polls', async () => {
  const methods = [];
  const tool = buildHandoffToChiefTool({
    async _hubApiRequest(method, path, body) {
      methods.push(method);
      if (method === 'GET') return { ok: true, data: { status: 'completed', reply: '在线' } };
      assert.equal(body.readonlyCategory, 'host_service_diagnostics');
      return { ok: true, data: methods.length === 1
        ? { status: 'pending_approval', decisionId: 'dec_1', fallbackReason: 'voiceprint_unverified' }
        : { authMode: 'voiceprint_owner_auto', turnId: 't_auto', decisionExplanation: '只读免审直通' } };
    },
  }, { sessionId: 's_voice', turnId: 't_source', isVoiceTurn: true, executionMode: 'readonly' });
  assert.deepEqual(tool.parameters.properties.readonlyCategory.enum, [
    'log_inspection', 'host_service_diagnostics', 'device_asr_diagnostics', 'work_order_pr_status', 'code_config_readonly',
  ]);
  const args = { summary: '查主机', prompt: '查主机在线态', scope: 'readonly', readonlyCategory: 'host_service_diagnostics' };
  const pending = await tool.execute(args);
  assert.equal(pending.approved, false);
  assert.equal(pending.decisionId, 'dec_1');
  assert.equal(pending.fallbackReason, 'voiceprint_unverified');
  assert.match(pending.message, /需要你在网页端确认一下/);
  assert.doesNotMatch(pending.message, /主动告诉你|Chief|turnId/);
  assert.equal(pending.doNotPollInSameTurn, true);
  assert.deepEqual(methods, ['POST']);
  const direct = await tool.execute(args);
  assert.equal(direct.reply, '在线');
  assert.equal(direct.decisionExplanation, '只读免审直通');
  assert.doesNotMatch(direct.message, /主动告诉你|Chief|turnId/);
  assert.deepEqual(methods, ['POST', 'POST', 'GET']);
});

test('voice readonly timeouts promise a callback, but private approvals and actions do not', async () => {
  const input = { summary: '跨机状态', prompt: '查询节点', scope: 'readonly', readonlyCategory: 'host_service_diagnostics' };
  const run = (data, args = input) => buildHandoffToChiefTool({
    async _hubApiRequest(method) {
      return { ok: true, data: method === 'POST' ? data : { status: 'running', scope: 'readonly' } };
    },
  }, { sessionId: 's_voice', turnId: 't_source', isVoiceTurn: true, pollIntervalMs: 10 }).execute({ ...args, timeoutSeconds: 0.01 });
  const slow = await run({ authMode: 'voiceprint_owner_auto', turnId: 't_slow', decisionExplanation: 'Chief 已接收' });
  assert.equal(slow.timedOut, true);
  assert.equal(slow.turnId, 't_slow');
  assert.match(slow.message, /查好后我会主动告诉你.*立即结束本轮/);
  assert.doesNotMatch(slow.message, /Chief|turnId|t_slow|追问|稍后再问/);
  const privateResult = await run({ pendingApproval: true, privacyGated: true, decisionExplanation: 'Chief 隐私审批' });
  assert.equal(privateResult.approved, false);
  assert.equal(privateResult.privacyGated, true);
  assert.match(privateResult.message, /网页端确认.*不公放/);
  assert.doesNotMatch(privateResult.message, /主动告诉你|Chief/);
  const privateReuse = await run({ alreadySubmitted: true, status: 'queued', turnId: 't_private', privacyGated: true });
  assert.match(privateReuse.message, /网页端查看.*不公放/);
  assert.doesNotMatch(privateReuse.message, /主动告诉你|Chief|t_private/);
  const action = await run({ status: 'pending_approval' }, { ...input, scope: 'action' });
  assert.equal(action.pendingApproval, true);
  assert.match(action.message, /网页端确认/);
  assert.doesNotMatch(action.message, /主动告诉你|Chief/);
});

test('uncategorized voice turns force handoff_to_chief(scope=readonly) fire-and-forget and clamp same-turn read_chief_handoff_result polling to zero wait (#1541)', async () => {
  const apiCalls = [];
  const bridge = {
    async _hubApiRequest(method, url, body) {
      apiCalls.push({ method, url, body });
      if (method === 'POST') {
        return { ok: true, httpStatus: 202, data: { chiefSessionId: 's_chief', turnId: 't_voice_bg_1', queued: true } };
      }
      return { ok: true, httpStatus: 200, data: { status: 'queued', scope: 'readonly', turnId: 't_voice_bg_1', chiefSessionId: 's_chief', reply: null } };
    },
  };

  // 1. Voice turn: handoff_to_chief(scope=readonly) returns immediately without GET polling even if waitForReply=true
  const voiceTools = buildOrdinaryDirectChatTools(bridge, {
    sessionId: 's_sc_voice',
    turnId: 't_v1',
    executionMode: 'readonly',
    isVoiceTurn: true,
  });
  const voiceHandoff = voiceTools.find((t) => t.name === 'handoff_to_chief');
  const voiceRead = voiceTools.find((t) => t.name === 'read_chief_handoff_result');

  const hRes = await voiceHandoff.execute({
    summary: '查跨机日志',
    prompt: '帮我查所有节点状态',
    scope: 'readonly',
    waitForReply: true,
    timeoutSeconds: 90,
  });
  assert.equal(hRes.ok, true);
  assert.equal(hRes.turnId, 't_voice_bg_1');
  assert.equal(hRes.waitForReply, false);
  assert.equal(hRes.asyncCallback, true);
  assert.match(hRes.message, /查好后我会主动告诉你.*立即结束本轮/);
  assert.doesNotMatch(hRes.message, /Chief|turnId|t_voice_bg_1|追问|稍后再问/);
  assert.equal(hRes.doNotPollInSameTurn, true);
  assert.equal(apiCalls[0].body.asyncCallback, true, 'voice readonly handoff must request Hub asyncCallback');
  assert.equal(apiCalls.filter((c) => c.method === 'GET').length, 0, 'voice readonly handoff must not synchronously poll');

  // 2. Calling read_chief_handoff_result(waitSeconds=60) in the same turn is clamped to 0s (single GET, instant return)
  const t0 = Date.now();
  const rRes = await voiceRead.execute({ turnId: 't_voice_bg_1', waitSeconds: 60 });
  const elapsedMs = Date.now() - t0;
  assert.equal(rRes.ok, true);
  assert.equal(rRes.status, 'queued');
  assert.equal(rRes.waitClampedToZero, true);
  assert.equal(rRes.message, hRes.message);
  assert.equal(rRes.doNotPollInSameTurn, true);
  assert.equal(apiCalls.filter((c) => c.method === 'GET').length, 1);
  assert.ok(elapsedMs < 1500, `same-turn read_chief_handoff_result must not block (took ${elapsedMs}ms)`);

  // 3. Non-voice turn: same-turn read_chief_handoff_result after handoff_to_chief(waitForReply=false) is also clamped to 0s
  apiCalls.length = 0;
  const webTools = buildOrdinaryDirectChatTools(bridge, {
    sessionId: 's_web_1',
    turnId: 't_w1',
    executionMode: 'autopilot',
    isVoiceTurn: false,
  });
  const webHandoff = webTools.find((t) => t.name === 'handoff_to_chief');
  const webRead = webTools.find((t) => t.name === 'read_chief_handoff_result');
  await webHandoff.execute({ summary: 'Async check', prompt: 'Check fleet', scope: 'readonly', waitForReply: false });
  const t1 = Date.now();
  const webReadRes = await webRead.execute({ turnId: 't_voice_bg_1', waitSeconds: 60 });
  assert.equal(webReadRes.waitClampedToZero, true);
  assert.equal(webReadRes.doNotPollInSameTurn, true);
  assert.equal(apiCalls.filter((c) => c.method === 'GET').length, 1);
  assert.ok(Date.now() - t1 < 1500);
});

