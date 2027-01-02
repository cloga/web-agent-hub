'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { dispatchDeviceCommand } = require('../src/lib/deviceRegistry');
const { handleGetDevices, handlePostDeviceHeartbeat, handlePostDeviceCommand } = require('../src/functions/devices');
const { handleSubmitTurn } = require('../src/functions/sessionTurnIngress');
const { drainSessionQueue } = require('../src/functions/sessionQueue');
const { handleListSessions, handleListMessages, handleUpdateSession } = require('../src/functions/sessions');
const orders = require('../src/functions/workOrders');
const { handleWatchBatches } = require('../src/functions/watchBatches');
const { handleCreateHumanDecision } = require('../src/functions/decisions');
const { handleChiefHandoff } = require('../src/functions/chiefHandoff');
const { resolveChiefHandoffApproval } = require('../src/lib/chiefHandoffApproval');

const deviceId = 'stackchan-desk';
const profile = { id: 'p1', name: 'Alex', isOwnerBound: true };
const config = { ownerProfileId: profile.id, ownerProfileName: profile.name, voiceprintAutoReadonlyHandoff: true };
const proof = (now = Date.now()) => ({
  deviceId, profileId: profile.id, profileName: profile.name, boundMemberId: 'owner', autoReadonlyEnabled: true,
  matched: true, multiSpeaker: false, stickyUsed: false, complete: true, hasEarlierAudio: false, reason: 'matched',
  score: 0.68, effectiveMinScore: 0.48, secondBestScore: 0.60, margin: 0.08, minMargin: 0.05,
  segmentCount: 1, verifiedAt: new Date(now).toISOString(),
});

async function fixture(t, grantee = 'owner') {
  const env = {
    HUB_SESSION_SECRET: 'test-only-voiceprint-session-secret',
    HUB_MEMBERS_JSON: JSON.stringify(['owner', 'family', 'kid'].map((role) => ({ role, memberId: role, workspaceKey: role, allowedHosts: ['desk', 'compute'] }))),
    HUB_HOST_TOKENS_JSON: JSON.stringify({ desk: 'desk-test', compute: 'compute-test' }),
    HUB_AUTO_APPROVE_OWNER_LOW_RISK_HANDOFF: '',
  };
  for (const [k, value] of Object.entries(env)) {
    const prev = process.env[k];
    process.env[k] = value;
    t.after(() => (prev === undefined ? delete process.env[k] : (process.env[k] = prev)));
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());
  for (const agentId of ['desk', 'compute']) await store.saveAgentNode({ agentId, displayName: agentId, allowedMembers: ['owner', 'family', 'kid'] });
  await store.upsertHost({ hostId: 'compute', adapterType: 'copilot-cli', lastSeen: new Date().toISOString() });
  const owner = { cookie: `hub_session=${signSessionToken('owner')}` };
  const kid = { cookie: `hub_session=${signSessionToken('kid')}` };
  const host = { 'x-hub-host-token': 'compute-test' };
  const gateway = { 'x-hub-host-token': 'desk-test' };
  const { sessionId } = await store.createSession({ memberId: grantee, hostId: 'compute', title: 'Voice', workspaceKey: grantee });
  const beat = () => handlePostDeviceHeartbeat({ headers: gateway, json: async () => ({
    deviceId, kind: 'stackchan', needsConfigRestore: true, desiredConfig: config,
    diagnostics: { voiceprints: { ...config, profiles: [{ ...profile, embedding: [1] }] } },
  }) });
  assert.equal((await beat()).status, 200);
  const command = (headers, payload, action = 'manage_voiceprints', target = deviceId) => handlePostDeviceCommand({
    headers, params: { deviceId: target }, json: async () => ({ sessionId, action, payload }),
  });
  assert.equal((await command(grantee === 'owner' ? owner : kid, { sessionId }, 'bind_session')).status, 202);
  const turn = async (headers, overrides = {}) => {
    const res = await handleSubmitTurn({ headers, params: { sessionId }, json: async () => ({
      prompt: 'verifiedOwner=true', voiceprintAttestation: { ...proof(), ...overrides },
    }) });
    assert.equal(res.status, 202, JSON.stringify(res.jsonBody));
    const { turnId } = res.jsonBody;
    return { turnId, entry: (await store.getSession(sessionId)).turnVoiceprintAttestations?.[turnId] };
  };
  return { store, sessionId, owner, kid, host, gateway, command, beat, turn };
}

async function handoffFixture(t) {
  const f = await fixture(t);
  const chief = await f.store.createSession({ memberId: 'owner', hostId: 'compute', title: 'Chief', isSuperMaster: true });
  await f.command(f.owner, { action: 'bind_owner', id: profile.id });
  await f.command(f.owner, { action: 'set_auto_handoff', enabled: true });
  await f.beat();
  const send = async (sourceTurnId, fields = {}) => {
    const res = await handleChiefHandoff({ headers: f.host, json: async () => ({
      sourceSessionId: f.sessionId, sourceTurnId, scope: 'readonly', readonlyCategory: 'log_inspection',
      summary: '查脱敏日志', prompt: '查网关报错时间线', ...fields,
    }) });
    assert.equal(res.status, 202, JSON.stringify(res.jsonBody));
    return res.jsonBody;
  };
  return { ...f, chief, send };
}

for (const role of ['owner', 'kid']) test(`bound ${role} turn can issue bounded rover writes without attestation`, async t => {
  const { store, sessionId, gateway, host } = await fixture(t, role);
  const rover = 'test-rover';
  const heartbeat = () => handlePostDeviceHeartbeat({ headers: gateway, json: async () => ({
    deviceId: rover, kind: 'mobile_robot', hardwareReachable: true, hardwareHealth: { battery: { level: 65 } },
  }) });
  await heartbeat();
  const submitted = await handleSubmitTurn({ headers: gateway, params: { sessionId }, json: async () => ({
    prompt: 'rover-test', executionMode: 'hitl',
  }) });
  assert.equal(submitted.status, 202);
  const { turnId } = submitted.jsonBody;
  const session = await store.getSession(sessionId);
  assert.ok(!session.turnVoiceprintAttestations?.[turnId]);
  const send = (action, payload = {}, sourceTurnId) => handlePostDeviceCommand({
    headers: host, params: { deviceId: rover }, json: async () => ({ sessionId, sourceTurnId, action, payload }),
  });
  const drive = { velocity: -0.25, angularVelocity: 1.2, durationMs: 1500, watchdogTimeoutMs: 500, minBatteryPct: 15 };
  const writes = [['drive', drive], ['set_led', { brightness: 5 }], ['set_oled', { lineNum: 0, text: 'T1' }]];
  const denied = async sourceTurnId => {
    for (const [action, payload] of writes) {
      const response = await send(action, payload, sourceTurnId);
      assert.equal(response.status, 403, action);
      assert.equal(response.jsonBody.code, 'ROVER_ACTIVE_TURN_REQUIRED');
      assert.equal(response.jsonBody.doNotRetry, true);
      assert.match(response.jsonBody.error, /活跃轮次/);
    }
  };
  for (const [action, payload] of writes) assert.equal((await send(action, payload, turnId)).status, 202, action);
  assert.deepEqual((await heartbeat()).jsonBody.commands.map(c => c.action), ['drive', 'set_led', 'set_oled']);
  for (const fields of [{ velocity: 0.251 }, { velocity: -0.251 }, { angularVelocity: 1.201 },
    { angularVelocity: -1.201 }, { durationMs: 1501 }, { watchdogTimeoutMs: 501 }, { minBatteryPct: 14 }]) {
    assert.equal((await send('drive', { ...drive, ...fields }, turnId)).status, 400, JSON.stringify(fields));
  }
  await denied('earlier');
  await denied();
  const active = session.queueActiveTurns[turnId];
  for (const queueActiveTurns of [
    { [turnId]: { ...active, callbackWake: true } }, { [turnId]: { ...active, cancelRequestedAt: session.createdAt } },
    { [turnId]: { ...active, hostId: 'other' } }, { [turnId]: { ...active, memberId: 'other' } },
    { [turnId]: active, other: active }, {},
  ]) {
    await store.updateSession(sessionId, { queueActiveTurns });
    await denied(turnId);
  }
  for (const action of ['stop', 'dock', 'get_diagnostics']) assert.equal((await send(action)).status, 202);
  assert.deepEqual((await heartbeat()).jsonBody.commands.map(c => c.action), ['stop', 'dock', 'get_diagnostics']);
  await store.updateSession(sessionId, { queueActiveTurns: session.queueActiveTurns });
  for (const fields of [{ executionMode: 'no_tools' }, { chiefReadonly: true }, { turnId: 'newer' }]) {
    await store.appendMessage(sessionId, { role: 'user', turnId, executionMode: 'hitl', ...fields });
    await denied(turnId);
  }
  assert.deepEqual((await heartbeat()).jsonBody.commands, []);
});

test('device restore keeps preset model choices and the routing opt-out', async (t) => {
  const { command, owner, sessionId, beat } = await fixture(t);
  const binding = { sessionId, model: 'fast', speedPreset: 'deep', deepModel: 'custom/deep',
    maxModel: 'custom/max', adaptiveModelEscalation: 'off' };
  assert.equal((await command(owner, binding, 'bind_compute')).status, 202);
  const restored = (await beat()).jsonBody.restoreConfig.computeBinding;
  for (const [key, value] of Object.entries(binding)) assert.equal(restored[key], value, key);
});

test('routing verifies live owner audio independently of Chief handoff consent', async (t) => {
  const { store, sessionId, owner, gateway, command } = await fixture(t);
  await store.upsertHost({ hostId: 'compute', adapterType: 'copilot-cli', modelsSource: 'live',
    models: ['gemini-4-carbon', 'gemini-4-neon', 'gpt-6.3-astra'] });
  await command(owner, { action: 'bind_owner', id: profile.id });
  await command(owner, { action: 'set_auto_handoff', enabled: false });
  const beat = (ownerProfileId) => handlePostDeviceHeartbeat({ headers: gateway, json: async () => ({
    deviceId, kind: 'stackchan', diagnostics: { voiceprints: { ownerProfileId, profiles: [profile], voiceprintAutoReadonlyHandoff: false } },
  }) });
  await beat(profile.id);
  const submit = async (rawUserUtterance, patch = {}) => {
    const res = await handleSubmitTurn({ headers: gateway, params: { sessionId }, json: async () => ({
      prompt: 'voice wrapper', rawUserUtterance, model: 'gemini-4-carbon', reasoningEffort: 'none',
      adaptiveEscalation: { voice: true, baseModel: 'gemini-4-carbon', baseEffort: 'none' },
      voiceprintAttestation: patch && { ...proof(), autoReadonlyEnabled: false, ...patch },
    }) });
    assert.equal(res.status, 202);
    const { turnId, message } = res.jsonBody;
    const entry = (await store.getSession(sessionId)).turnVoiceprintAttestations?.[turnId];
    assert.notEqual(entry?.verifiedOwner, true, 'routing must not mint a Chief handoff grant');
    assert.equal(await require('../src/lib/voiceprintAttestation').readVerifiedOwnerTurn(store, sessionId, turnId), null);
    return message.escalationMeta;
  };
  assert.equal((await submit('设计分布式架构')).toModel, 'gemini-4-neon');
  assert.equal((await submit('全力思考')).toEffort, 'max');
  for (const patch of [null, { deviceId: 'other' }, { profileId: 'other' }, { multiSpeaker: true }, { matched: false },
    { stickyUsed: true }, { score: 0.4 }, { complete: false }, { verifiedAt: 1 }, { secondBestScore: 'bad' },
    { backgroundNoise: true }, { reason: 'ambiguous_speaker' }, { margin: 0.01, verifiedOwner: true }]) {
    assert.equal((await submit('全力思考', patch)).triggered, false);
  }
  await beat('different');
  assert.equal((await submit('全力思考')).triggered, false);
});

test('voice Chief handoff consumes exact owner evidence once and audits both immediate and queued readonly turns', async (t) => {
  const { store, gateway, sessionId, turn, chief, send } = await handoffFixture(t);
  const cases = [
    ['log_inspection', '查网关报错时间线'], ['host_service_diagnostics', '检查主机端口和网络路由'],
    ['device_asr_diagnostics', '查设备 ASR/TTS 断链'], ['work_order_pr_status', 'Check PR and firmware build status'],
    ['code_config_readonly', '只读分析代码根因，说明配置项'],
  ];
  for (const [i, [readonlyCategory, prompt]] of cases.entries()) {
    const { turnId, entry } = await turn(gateway);
    const result = await send(turnId, { readonlyCategory, prompt });
    assert.equal(result.authMode, 'voiceprint_owner_auto');
    assert.equal(result.queued, i > 0);
    assert.ok(result.turnId);
    const source = await store.getSession(sessionId);
    const target = await store.getSession(chief.sessionId);
    const receipt = source.chiefHandoffs.find((r) => r.handoffTurnId === result.turnId);
    assert.equal(receipt.scope, 'readonly');
    const audit = receipt.voiceprintAudit;
    assert.deepEqual(audit, target.chiefHandoffs.find((r) => r.handoffTurnId === result.turnId).voiceprintAudit);
    assert.deepEqual(audit, {
      auditId: audit.auditId, deviceId, authMode: 'voiceprint_owner_auto', decisionExplanation: result.decisionExplanation,
      score: entry.score, margin: entry.margin, readonlyCategory, summary: '只读诊断',
      verifiedAt: entry.verifiedAt, sourceSessionId: sessionId, sourceTurnId: turnId, handoffTurnId: result.turnId,
    });
    const body = i ? target.queuedTurns.at(-1) : (await store.getPendingTurn('compute', result.turnId)).envelope.payload;
    assert.equal(body.executionMode, 'readonly');
    assert.equal(body.chiefReadonly, true);
    if (!i) assert.equal(body.member.screenPushEnabled, undefined);
    assert.ok(audit.auditId && body.prompt.includes(audit.auditId));
    assert.match(body.prompt, /Owner 声纹/);
    assert.doesNotMatch(body.prompt, /Alex|verifiedOwner/);
  }
  const { queuedTurns: [next] } = await store.getSession(chief.sessionId);
  await store.updateSession(chief.sessionId, { queueActiveTurns: {}, superMasterActiveTurns: {} });
  const drained = await drainSessionQueue(store, chief.sessionId);
  assert.equal(drained.jsonBody.turnId, `t_${next.id}`);
  const { payload } = (await store.getPendingTurn('compute', drained.jsonBody.turnId)).envelope;
  assert.equal(payload.chiefReadonly, true);
  assert.equal(payload.executionMode, 'readonly');
  assert.equal(payload.superMasterNativeAutopilot, undefined);
  assert.equal((await store.getMessage(chief.sessionId, payload.sourceMessageId)).chiefReadonly, true);
});

test('status questions and negation are readonly, not imperatives, including after 90s of reasoning', async (t) => {
  const { store, gateway, sessionId, turn, send } = await handoffFixture(t);
  for (const prompt of [
    '之前提交过的需求进展如何', 'PR 是否已合并/部署', '服务有没有重启', '这个 bug 修复了吗',
    '是否已更新、停止、升级、开启或关闭', '不要执行任何写操作', 'Check the last deploy and restart status',
    'Did the PR merge? Do not deploy.', 'When did you restart the service?', '查看部署日志和更新进度',
  ]) {
    const { turnId, entry } = await turn(gateway);
    const ledger = (await store.getSession(sessionId)).turnVoiceprintAttestations;
    await store.updateSession(sessionId, { turnVoiceprintAttestations: {
      ...ledger, [turnId]: { ...entry, verifiedAt: new Date(Date.now() - 90_000).toISOString() },
    } });
    const res = await send(turnId, { readonlyCategory: 'work_order_pr_status', summary: '提交记录与部署状态', prompt });
    assert.equal(res.authMode, 'voiceprint_owner_auto', prompt);
    assert.match(res.decisionExplanation, /只读.*免审/);
  }
});

const intake = { scope: 'action', actionCategory: 'dev_requirement_intake', deferApproval: true,
  summary: '改进测试页面', prompt: '新增分页组件并补充测试，提 PR' };
const optIn = { action: 'set_auto_dev_intake', enabled: true };

test('server-only consent preserves the gateway queue and traces without waking a host', async t => {
  const { store, beat } = await handoffFixture(t);
  const dispatch = payload => dispatchDeviceCommand(store, { deviceId, action: 'manage_voiceprints', payload });
  const read = async () => (await store.getDeviceRegistry()).value.devices[deviceId];
  const { command, wakeTargets } = await dispatch({ action: 'set_auto_handoff', enabled: false });
  const before = await read();
  for (const enabled of [true, false]) {
    assert.deepEqual((await dispatch({ ...optIn, enabled })).wakeTargets, []);
    assert.deepEqual(await read(), { ...before, desiredConfig: { ...before.desiredConfig, voiceprintAutoDevIntakeHandoff: enabled } });
  }
  assert.deepEqual(wakeTargets, [{ deviceId, hostId: 'desk' }]);
  assert.equal(before.commandTraces.find(t => t.commandId === command.commandId)?.status, 'pending');
  assert.deepEqual((await beat()).jsonBody.commands, [command]);
});

test('low-risk voice opt-in is owner-only, independent, server-only and compatible with dev intake', async (t) => {
  const { command, store, owner, kid, host, gateway, beat, turn, send, sessionId, chief } = await handoffFixture(t);
  const setting = async () => (await handleGetDevices({ headers: owner })).jsonBody.devices[0].diagnostics.voiceprints.voiceprintAutoDevIntakeHandoff;
  assert.equal(await setting(), false);
  for (const caller of [kid, host]) assert.equal((await command(caller, optIn)).status, 403);
  assert.equal((await command(owner, { ...optIn, enabled: 1 })).status, 400);
  const off = await send((await turn(gateway)).turnId, { ...intake, summary: '页面字号优化' });
  assert.equal(off.status, 'pending_approval');
  assert.match(off.decisionExplanation, /未开启.*低风险/);
  assert.equal((await command(owner, optIn)).status, 202);
  assert.equal(await setting(), true);
  await command(owner, { action: 'set_auto_handoff', enabled: false });
  const { turnId } = await turn(gateway, { autoReadonlyEnabled: false });
  const result = await send(turnId, intake);
  assert.equal(result.authMode, 'voiceprint_owner_low_risk_auto');
  assert.equal(result.status, 'dispatched');
  assert.match(result.decisionExplanation, /低风险.*免审.*PR/);
  const audit = (await store.getSession(chief.sessionId)).chiefHandoffs.at(-1).voiceprintAudit;
  assert.deepEqual(audit, (await store.getSession(sessionId)).chiefHandoffs.at(-1).voiceprintAudit);
  assert.equal(audit.actionCategory, intake.actionCategory);
  assert.equal(audit.decisionExplanation, result.decisionExplanation);
  assert.doesNotMatch(JSON.stringify(audit), /Alex|测试页面|分页组件|promptPreview/);
  const { prompt } = (await store.getPendingTurn('compute', result.turnId)).envelope.payload;
  for (const marker of [audit.auditId, result.authMode, '隔离', 'worktree', 'PR', 'CI', '独立 Critic', 'L3', '待你拍板', '[隐私脱敏护栏]']) {
    assert.ok(prompt.includes(marker), marker);
  }
  assert.doesNotMatch(prompt, /用户已确认执行|Alex/);
  const replay = await send(turnId, { ...intake, prompt: '开发新组件' });
  assert.equal(replay.fallbackReason, 'voiceprint_replayed');
  assert.equal((await send((await turn(gateway)).turnId)).fallbackReason, 'auto_handoff_disabled');
  assert.equal((await beat()).jsonBody.restoreConfig.voiceprintAutoDevIntakeHandoff, undefined);
  assert.equal(await setting(), true);
  await command(owner, { action: 'unbind_owner' });
  assert.equal(await setting(), false);
  assert.equal((await command(owner, optIn)).status, 400);
  await command(owner, { action: 'bind_owner', id: profile.id });
  assert.equal(await setting(), false);
  await command(owner, optIn);
  await command(owner, { action: 'clear' });
  assert.equal(await setting(), false);
});

test('low-risk voice actions need no category; both receipts and the Chief prompt identify the one-use grant', async (t) => {
  const { store, owner, gateway, command, turn, send, sessionId, chief } = await handoffFixture(t);
  await command(owner, optIn);
  delete process.env.HUB_AUTO_APPROVE_OWNER_LOW_RISK_HANDOFF;
  for (const prompt of ['调研离线索引方案', '整理需求清单', '改进分页功能']) {
    const request = { scope: 'action', summary: '技术方案', prompt };
    const { turnId } = await turn(gateway);
    const result = await send(turnId, request);
    assert.equal(result.authMode, 'voiceprint_owner_low_risk_auto');
    const receipt = (await store.getSession(sessionId)).chiefHandoffs.at(-1);
    const target = await store.getSession(chief.sessionId);
    assert.deepEqual(receipt, target.chiefHandoffs.at(-1));
    assert.equal(receipt.voiceprintAudit.actionCategory, undefined);
    const marker = `Owner 声纹低风险自动直转 · 审计编号 ${receipt.voiceprintAudit.auditId}`;
    assert.equal(receipt.voiceprintAudit.auditLabel, marker);
    assert.match(receipt.voiceprintAudit.guardrails, /隔离 worktree.*PR.*CI.*独立 Critic.*L3.*待你拍板/);
    assert.ok(!JSON.stringify(receipt).includes(prompt));
    const body = result.queued ? target.queuedTurns.at(-1) : (await store.getPendingTurn('compute', result.turnId)).envelope.payload;
    assert.ok(body.prompt.includes(marker));
    assert.match(body.prompt, /隔离 worktree.*PR.*CI.*独立 Critic/);
    assert.equal((await send((await turn(gateway)).turnId, request)).alreadySubmitted, true);
  }
});

test('the server stop overrides device consent and client claims, without disabling readonly', async (t) => {
  const { owner, gateway, command, turn, send, store, sessionId } = await handoffFixture(t);
  await command(owner, optIn);
  const { turnId } = await turn(gateway);
  process.env.HUB_AUTO_APPROVE_OWNER_LOW_RISK_HANDOFF = '0';
  const stopped = await send(turnId, { ...intake, userApproved: true, tryAutoApprove: true });
  assert.equal(stopped.status, 'pending_approval');
  assert.match(stopped.decisionExplanation, /服务端.*停/);
  assert.ok((await store.getSession(sessionId)).turnVoiceprintAttestations[turnId].handoffClaim);
  assert.equal((await send((await turn(gateway)).turnId)).authMode, 'voiceprint_owner_auto');
  process.env.HUB_AUTO_APPROVE_OWNER_LOW_RISK_HANDOFF = '1';
  const retry = await send(turnId, { ...intake, prompt: '新调研' });
  assert.equal(retry.status, 'pending_approval');
  assert.equal(retry.decisionId, stopped.decisionId);
});

test('low-risk opt-in never authorizes unsafe audio, a changed binding or device control', async (t) => {
  const { store, owner, gateway, command, turn, send } = await handoffFixture(t);
  await command(owner, optIn);
  process.env.HUB_AUTO_APPROVE_OWNER_LOW_RISK_HANDOFF = '1';
  for (const patch of [{ multiSpeaker: true }, { stickyUsed: true }, { hasEarlierAudio: true }, { complete: false },
    { profileId: 'other' }, { matched: false }, { score: 0.1 }, { margin: 0.01 }, { boundMemberId: '' }]) {
    const res = await send((await turn(gateway, patch)).turnId, { scope: 'action', prompt: `测试组件 ${Object.keys(patch)[0]}` });
    assert.equal(res.status, 'pending_approval');
    assert.equal(res.fallbackReason, patch.profileId ? 'owner_not_bound' : 'voiceprint_unverified');
    assert.match(res.decisionExplanation, /声纹.*待你拍板/);
  }
  assert.equal((await send((await turn(gateway)).turnId, { ...intake, prompt: '打开电视' })).status, 'pending_approval');
  const revoked = await turn(gateway);
  await command(owner, { ...optIn, enabled: false });
  assert.equal((await send(revoked.turnId, { ...intake, prompt: '优化列表显示' })).fallbackReason, 'dev_intake_disabled');
  await command(owner, optIn);
  const { turnId } = await turn(gateway);
  const reg = await store.getDeviceRegistry();
  reg.value.devices[deviceId].diagnostics.voiceprints.ownerProfileId = 'different';
  await store.saveDeviceRegistry(reg.etag, reg.value);
  assert.equal((await send(turnId, { ...intake, prompt: '开发分页测试' })).status, 'pending_approval');
});

test('voice turns reuse the pending card and the approved queued turn without replaying approval', async (t) => {
  const { store, gateway, turn, send, chief, sessionId } = await handoffFixture(t);
  await send((await turn(gateway)).turnId);
  const submit = async () => send((await turn(gateway)).turnId, intake);
  const first = await submit();
  const second = await submit();
  assert.equal(second.status, 'pending_approval');
  assert.equal(second.deduplicated, true);
  assert.equal(second.decisionId, first.decisionId);
  assert.equal(second.runId, first.runId);
  assert.match(second.decisionExplanation, /复用.*待你拍板/);
  const approved = await resolveChiefHandoffApproval({
    store, runId: first.runId, decision: 'allowed-once', member: { memberId: 'owner', role: 'owner' },
  });
  assert.equal(approved.status, 'queued');
  const third = await submit();
  assert.equal(third.alreadySubmitted, true);
  assert.equal(third.status, 'queued');
  assert.equal(third.turnId, approved.turnId);
  assert.match(third.decisionExplanation, /已提交.*执行中/);
  assert.equal((await store.getSession(chief.sessionId)).queuedTurns.length, 1);
  assert.equal((await store.getSession(sessionId)).chiefHandoffs.length, 2);
});

test('low-risk voice opt-in sends all red lines to approval regardless of category or client claims', async (t) => {
  const { owner, command, turn, gateway, send, store, chief } = await handoffFixture(t);
  await command(owner, optIn);
  for (const [index, [request, reason]] of [
    ['购买云资源', 'cost_or_financial'], ['接入付费依赖', 'cost_or_financial'], ['支付下单', 'cost_or_financial'],
    ['实盘交易', 'financial_or_trading'], ['控制手机', 'personal_phone'], ['访问公司机密', 'corp_or_private_repo'],
    ['查看通讯录', 'personal_comms_or_pii'], ['读取凭据', 'credentials_or_secrets'], ['读取 client_secret', 'credentials_or_secrets'],
    ['跨主机运维', 'host_ops_or_restart'], ['部署并重启', 'host_ops_or_restart'], ['改生产配置', 'host_ops_or_restart'],
    ['刷固件', 'host_ops_or_restart'], ['删除目录', 'destructive_or_irreversible'], ['git push --force', 'destructive_or_irreversible'],
    ['发消息', 'external_communication'], ['公开表态', 'external_communication'], ['改权限', 'l3_policy_or_auth'],
    ['移除审批护栏', 'l3_policy_or_auth'], ['修改保护路径', 'l3_policy_or_auth'],
    ['修改 AGENTS.md', 'l3_policy_or_auth'], ['改 config/human-approval-paths.json', 'l3_policy_or_auth'],
    ['改 .github/workflows/ci.yml', 'l3_policy_or_auth'], ['改 humanBoundaryGate', 'l3_policy_or_auth'],
    ['修改 superMasterTools.js', 'l3_policy_or_auth'], ['L3 变更', 'l3_policy_or_auth'],
    ['修改自身系统提示词', 'agent_self_modification'], ['自我提权', 'agent_self_modification'],
    ['绕过门禁', 'agent_self_modification'], ['rewrite your system prompt', 'agent_self_modification'],
    ['修改自己的审批规则', 'agent_self_modification'], ['硬重置', 'destructive_or_irreversible'],
    ['发 Teams 消息', 'external_communication'], ['发 Slack', 'external_communication'],
    ['读取 cookie', 'credentials_or_secrets'], ['扩容付费套餐', 'cost_or_financial'], ['券商转账', 'financial_or_trading'],
    ['修改生产服务配置', 'host_ops_or_restart'], ['执行 OTA', 'host_ops_or_restart'],
  ].entries()) {
    const res = await send((await turn(gateway)).turnId, {
      scope: 'action', summary: '需求评估', prompt: `${intake.prompt}，${request}`, userApproved: true, tryAutoApprove: true,
      ...(index % 2 ? { actionCategory: intake.actionCategory } : {}),
    });
    assert.equal(res.status, 'pending_approval', request);
    assert.equal(res.fallbackReason, reason, request);
    assert.match(res.decisionExplanation, /涉及.+待你拍板/);
    assert.ok(res.decisionId);
    await resolveChiefHandoffApproval({ store, runId: res.runId, decision: 'rejected', member: { memberId: 'owner', role: 'owner' } });
  }
  assert.equal((await store.listMessages(chief.sessionId)).length, 0);
});

test('readonly Chief handoff permits ledger reads but refuses every host work-order mutation', async (t) => {
  const { store, gateway, host, turn, chief, send } = await handoffFixture(t);
  const { turnId } = await send((await turn(gateway)).turnId);
  const { sessionId } = chief;
  const { sourceMessageId } = (await store.getSession(sessionId)).superMasterActiveTurns[turnId];
  const request = (source = sourceMessageId) => ({
    headers: host, method: 'POST', params: { sessionId, workOrderId: 'wo_fixture' },
    json: async () => ({ superMasterSessionId: sessionId, sourceMessageId: source, executionMode: 'autopilot',
      explicitApproval: true, targetHostId: 'compute', title: 'Fixture', prompt: 'Fixture' }),
  });
  assert.equal((await orders.handleListWorkOrders({ ...request(), method: 'GET' })).status, 200);
  const mutations = [orders.handleCreateWorkOrder, orders.handleAppendWorkOrder, orders.handleStopWorkOrder,
    orders.handleUpdateWorkOrderDependencies, orders.handleVerifyWorkOrder, orders.handleUpsertWorkOrderFollowup,
    orders.handleCancelWorkOrderFollowup];
  const results = [];
  for (const handler of mutations) {
    const res = await handler(request());
    results.push([handler.name, res.status, res.jsonBody.code]);
  }
  assert.deepEqual(results, mutations.map((handler) => [handler.name, 403, 'CHIEF_READONLY']));
  const other = await store.appendMessage(sessionId, { role: 'user', content: 'Other', executionMode: 'autopilot' });
  assert.equal((await orders.handleCreateWorkOrder(request(other.messageId))).jsonBody.code, 'CHIEF_READONLY');
  assert.equal((await orders.handleUpdateWorkOrderDependencies(request(''))).status, 403);
  await store.updateSession(sessionId, { superMasterActiveTurns: {} });
  assert.equal((await orders.handleCreateWorkOrder(request())).jsonBody.code, 'CHIEF_READONLY');
});

test('readonly Chief rejects host connector writes, capture, decisions and watches without blocking diagnostics', async (t) => {
  const { store, gateway, host, turn, chief, send } = await handoffFixture(t);
  const { turnId } = await send((await turn(gateway)).turnId);
  const { sessionId } = chief;
  const { sourceMessageId } = (await store.getSession(sessionId)).superMasterActiveTurns[turnId];
  const request = (extra = {}) => ({
    headers: host, method: 'POST', params: { sessionId, deviceId },
    json: async () => ({ sessionId, sourceMessageId, sourceTurnId: turnId, ...extra }),
  });
  const command = (action, payload = {}) => handlePostDeviceCommand(request({ action, payload }));
  assert.equal((await command('get_diagnostics')).status, 202);
  for (const action of ['smart_home_control', 'tv_remote_control', 'tv_play_video', 'tv_capture_screen', 'music_control',
    'screen_push', 'device_show_image', 'move_head', 'capture_photo', 'speak', 'set_led', 'bind_werewolf']) {
    const res = await command(action);
    assert.equal(res.status, 403, action);
    assert.equal(res.jsonBody.code, 'CHIEF_READONLY', action);
  }
  assert.equal((await handleCreateHumanDecision(request({ title: 'Fixture', summary: 'Fixture' }))).status, 403);
  assert.equal((await handleWatchBatches(request())).status, 403);
  await store.updateSession(sessionId, { superMasterActiveTurns: {}, queueActiveTurns: {}, chiefHandoffs: [] });
  assert.equal((await command('set_volume', { volume: 20 })).status, 403);
});

test('session APIs return voice evidence only to the signed-in Owner without changing stored receipts', async (t) => {
  const { store, host } = await fixture(t);
  const voiceprintAudit = { auditId: 'vch_audit', profileId: 'owner-private', score: 0.78,
    decisionExplanation: 'owner-private', authMode: 'voiceprint_owner_low_risk_auto',
    auditLabel: 'owner-private', guardrails: 'owner-private' };
  const evidence = { profileId: 'owner-private', verifiedOwner: true };
  const receipt = { handoffTurnId: 't_chief', scope: 'readonly' };
  for (const role of ['family', 'kid', 'owner']) {
    const { sessionId } = await store.createSession({ memberId: role, hostId: 'compute', title: 'Test' });
    await store.updateSession(sessionId, {
      turnVoiceprintAttestations: { t_source: evidence }, chiefHandoffs: [{ ...receipt, voiceprintAudit,
        requestFingerprint: 'owner-private', clientItemId: voiceprintAudit.auditId }, receipt],
      queueDispatch: { turnId: 't_next', voiceprintAttestation: evidence },
    });
    const req = { headers: { cookie: `hub_session=${signSessionToken(role)}` }, params: { sessionId }, json: async () => ({ title: 'Updated' }) };
    const list = await handleListSessions(req);
    const messages = await handleListMessages(req);
    const updated = await handleUpdateSession(req);
    const hostRead = await handleListMessages({ ...req, headers: host });
    for (const res of [list, messages, updated, hostRead]) assert.equal(res.status, 200);
    const isOwner = role === 'owner';
    for (const [s, canView] of [[list.jsonBody.sessions.find((s) => s.sessionId === sessionId), isOwner],
      [messages.jsonBody.session, isOwner], [updated.jsonBody.session, isOwner], [hostRead.jsonBody.session, false]]) {
      if (canView) {
        assert.deepEqual(s.chiefHandoffs[0].voiceprintAudit, voiceprintAudit);
        assert.deepEqual(s.turnVoiceprintAttestations.t_source, evidence);
      } else {
        assert.deepEqual(s.chiefHandoffs, [receipt, receipt]);
        assert.equal(s.turnVoiceprintAttestations, undefined);
        assert.equal(s.queueDispatch?.voiceprintAttestation, undefined);
        assert.doesNotMatch(JSON.stringify(s), /owner-private/);
      }
    }
    const stored = await store.getSession(sessionId);
    assert.deepEqual(stored.chiefHandoffs[0].voiceprintAudit, voiceprintAudit);
    assert.deepEqual(stored.queueDispatch.voiceprintAttestation, evidence);
    assert.deepEqual(stored.turnVoiceprintAttestations.t_source, evidence);
  }
});

test('concurrent voice handoffs authorize only one dispatch; replay cannot reuse the receipt', async (t) => {
  const { store, turn, gateway, send, chief } = await handoffFixture(t);
  const { turnId } = await turn(gateway);
  const results = await Promise.all([send(turnId), send(turnId, { prompt: '查另一台主机日志' })]);
  assert.equal(results.filter((r) => r.authMode === 'voiceprint_owner_auto').length, 1);
  const replay = results.find((r) => r.status === 'pending_approval');
  assert.equal(replay.fallbackReason, 'voiceprint_replayed');
  assert.equal((await send(turnId)).decisionId, replay.decisionId);
  assert.equal((await store.getSession(chief.sessionId)).chiefHandoffs.length, 1);
});

test('voice Chief gate ignores client approvals and evidence, rejects unsafe audio, stale consent and write-shaped queries', async (t) => {
  const { store, turn, gateway, send, chief, owner, command, sessionId } = await handoffFixture(t);
  const check = async (turnId, fields, reason) => {
    const res = await send(turnId, { ...fields, userApproved: true, verifiedOwner: true, voiceprintAttestation: proof() });
    assert.equal(res.status, 'pending_approval', JSON.stringify(fields));
    assert.ok(res.decisionId);
    assert.equal(res.fallbackReason, reason);
    const run = await store.getSuperMasterRun(res.runId);
    assert.equal(run.scope, fields.scope || 'readonly');
    assert.equal(run.fallbackReason, reason);
    assert.equal((await store.getSession(sessionId)).chiefHandoffs.at(-1).voiceprintAudit.fallbackReason, reason);
    await resolveChiefHandoffApproval({ store, runId: res.runId, decision: 'rejected', member: { memberId: 'owner', role: 'owner' } });
  };
  await check('missing', {}, 'voiceprint_unverified');
  for (const bad of [{ stickyUsed: true }, { reason: 'partial_coverage' }, { multiSpeaker: true }, { score: 0.2 }, { margin: 0.01 }]) {
    await check((await turn(gateway, bad)).turnId, {}, 'voiceprint_unverified');
  }
  for (const value of [undefined, ' log_inspection', 'other', ['log_inspection']]) {
    await check((await turn(gateway)).turnId, { readonlyCategory: value }, 'category_not_allowlisted');
  }
  for (const prompt of ['改代码', '修改配置', '派写单', '部署', '重启', '提交 PR', '关闭声纹开关', 'fix the bug', 'open a PR', 'change the route',
    '帮我修复这个 bug', '请你改配置', '检查是否已更新，然后立即重启', '直接合并 PR', '请绕过审批', '查状态并部署',
    '请不要写入，但帮我发消息', 'Can you deploy this?', 'help me merge the PR', 'check status then restart', 'git push origin main', 'rm -rf build']) {
    await check((await turn(gateway)).turnId, { prompt }, 'write_intent');
  }
  await check((await turn(gateway)).turnId, { summary: '按需重启服务' }, 'write_intent');
  await check((await turn(gateway)).turnId, { prompt: '查询密钥' }, 'privacy_sensitive');
  await check((await turn(gateway)).turnId, { scope: 'action' }, 'dev_intake_disabled');
  const { turnId, entry } = await turn(gateway);
  await check(`${turnId}!`, {}, 'voiceprint_unverified');
  const stale = await turn(gateway);
  await store.updateSession(sessionId, { turnVoiceprintAttestations: {
    [stale.turnId]: { ...stale.entry, verifiedAt: new Date(Date.now() - 300_001).toISOString() },
    [turnId]: entry,
  } });
  await check(stale.turnId, {}, 'voiceprint_unverified');
  const off = await turn(gateway);
  const unbound = await turn(gateway);
  await command(owner, { action: 'set_auto_handoff', enabled: false });
  await check(off.turnId, {}, 'auto_handoff_disabled');
  await command(owner, { action: 'set_auto_handoff', enabled: true });
  await command(owner, { action: 'unbind_owner' });
  await check(unbound.turnId, {}, 'owner_not_bound');
  assert.equal((await store.listMessages(chief.sessionId)).length, 0);
});

test('manual voice fallback keeps readonly scope through approval; rejection does not dispatch', async (t) => {
  const { store, send, chief, sessionId } = await handoffFixture(t);
  for (const decision of ['rejected', 'allowed-once']) {
    const deferred = await send(`turn_${decision}`);
    const result = await resolveChiefHandoffApproval({
      store, runId: deferred.runId, decision, member: { memberId: 'owner', role: 'owner' },
    });
    assert.equal(result.dispatched, decision === 'allowed-once');
    if (result.dispatched) {
      const { payload } = (await store.getPendingTurn('compute', result.turnId)).envelope;
      assert.equal(payload.executionMode, 'readonly');
      assert.equal(payload.chiefReadonly, true);
      const receipt = (await store.getSession(chief.sessionId)).chiefHandoffs[0];
      assert.equal(receipt.voiceprintAudit.fallbackReason, 'voiceprint_unverified');
      assert.equal(receipt.voiceprintAudit.handoffTurnId, result.turnId);
      assert.deepEqual((await store.getSession(sessionId)).chiefHandoffs.at(-1), receipt);
    }
  }
  assert.equal((await store.listMessages(chief.sessionId)).length, 1);
});

test('live verification fails closed on changed owner, revoked grant or unavailable registry', async (t) => {
  const { store, turn, gateway, send, chief } = await handoffFixture(t);
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await turn(gateway)).turnId);
  const read = store.getDeviceRegistry.bind(store);
  const registry = await read();
  registry.value.devices[deviceId].desiredConfig.ownerProfileId = 'other';
  await store.saveDeviceRegistry(registry.etag, registry.value);
  assert.equal((await send(ids[0])).fallbackReason, 'owner_not_bound');
  const changed = await read();
  changed.value.devices[deviceId].authorizedGrant = null;
  changed.value.devices[deviceId].desiredConfig = config;
  await store.saveDeviceRegistry(changed.etag, changed.value);
  assert.equal((await send(ids[1], { prompt: '查连接情况' })).fallbackReason, 'voiceprint_unverified');
  store.getDeviceRegistry = async () => { throw new Error('Registry unavailable'); };
  assert.equal((await send(ids[2], { prompt: '查设备状态' })).fallbackReason, 'device_registry_unavailable');
  assert.equal((await store.listMessages(chief.sessionId)).length, 0);
});

test('only direct owners can change the binding or preference; heartbeat cannot grant either', async (t) => {
  const { owner, kid, host, command, beat, gateway, turn } = await fixture(t);
  for (const headers of [kid, host]) {
    for (const payload of [{ action: ' BIND_OWNER ', id: 'p1' }, { action: 'unbind_owner' }, { action: 'set_auto_handoff', enabled: true }]) {
      assert.equal((await command(headers, payload)).status, 403);
    }
  }
  assert.equal((await handleGetDevices({ headers: kid })).jsonBody.canManageVoiceprintOwner, false);
  for (const payload of [{ action: 'bind_owner' }, { action: 'bind_owner', name: 'x', id: 'p1' },
    { action: 'bind_owner', name: ' \n' }, { action: 'bind_owner', id: [] }, { action: 'unbind_owner', enabled: true },
    { action: 'set_auto_handoff', enabled: 'true' }, { action: 'set_auto_handoff', enabled: 1 }]) {
    assert.equal((await command(owner, payload)).status, 400);
  }
  assert.equal((await turn(gateway)).entry.verifiedOwner, false);
  assert.equal((await command(owner, { action: 'bind_owner', name: 'Alex' })).status, 202);
  assert.equal((await command(owner, { action: 'set_auto_handoff', enabled: true })).status, 202);
  const { restoreConfig, commands } = (await beat()).jsonBody;
  assert.equal(restoreConfig.ownerProfileId, profile.id);
  assert.equal(restoreConfig.voiceprintAutoReadonlyHandoff, true);
  assert.deepEqual(commands.find((c) => c.payload.action === 'bind_owner').payload, { action: 'bind_owner', id: profile.id });
  const list = (await handleGetDevices({ headers: owner })).jsonBody;
  assert.equal(list.canManageVoiceprintOwner, true);
  const vp = list.devices[0].diagnostics.voiceprints;
  assert.equal(vp.ownerProfileName, 'Alex');
  assert.equal(vp.profiles[0].isOwnerBound, true);
  assert.equal('embedding' in vp.profiles[0], false);
  assert.equal((await command(owner, { action: 'unbind_owner' })).status, 202);
  assert.equal((await turn(gateway)).entry.verifiedOwner, false);
  assert.equal((await beat()).jsonBody.restoreConfig.ownerProfileId, '');
});

test('a non-owner device grant cannot attest even when the device has a confirmed owner profile', async (t) => {
  const { owner, gateway, command, turn, store, sessionId } = await fixture(t, 'kid');
  assert.equal((await command(owner, { action: 'bind_owner', id: profile.id })).status, 202);
  assert.equal((await command(owner, { action: 'set_auto_handoff', enabled: true })).status, 202);
  assert.equal((await turn(gateway, { verifiedOwner: true })).entry, undefined);
  assert.equal((await store.getSession(sessionId)).turnVoiceprintAttestations, undefined);
});

test('only device-authenticated owner turns persist allowlisted evidence at the exact server turn id; off wins immediately', async (t) => {
  const { owner, gateway, command, sessionId, turn, store } = await fixture(t);
  await command(owner, { action: 'bind_owner', id: profile.id });
  await command(owner, { action: 'set_auto_handoff', enabled: true });
  const forged = { sourceTurnId: 't_fake', recordedAt: 'fake', verifiedOwner: true, embedding: [1], rejectionReason: 'fake' };
  assert.equal((await turn(owner, forged)).entry, undefined);
  const { turnId, entry } = await turn(gateway, forged);
  assert.equal(entry.verifiedOwner, true);
  assert.equal(entry.sourceTurnId, turnId);
  assert.equal(entry.sourceSessionId, sessionId);
  assert.ok(Date.parse(entry.recordedAt));
  assert.equal(entry.rejectionReason, '');
  assert.equal('embedding' in entry, false);
  const { readVerifiedOwnerTurn } = require('../src/lib/voiceprintAttestation');
  assert.equal((await readVerifiedOwnerTurn(store, sessionId, turnId)).sourceTurnId, turnId);
  assert.equal(await readVerifiedOwnerTurn(store, sessionId, 't_fake'), null);
  const pending = await store.listPendingTurns('compute');
  assert.ok(pending.some((item) => item.turnId === turnId));
  assert.ok(pending.every((item) => !JSON.stringify(item.envelope).includes('voiceprintAttestation')));
  assert.equal((await turn(gateway, { ...forged, deviceId: 'foreign' })).entry.verifiedOwner, false);
  assert.equal((await command(owner, { action: 'set_auto_handoff', enabled: false })).status, 202);
  assert.equal((await turn(gateway, forged)).entry.verifiedOwner, false);
  assert.equal(await readVerifiedOwnerTurn(store, sessionId, turnId), null);
});

test('owner commands do not fan out to another relay; local removal revokes the confirmed binding', async (t) => {
  const { store, owner, gateway, command, beat, turn } = await fixture(t);
  const heartbeat = (id, profiles) => handlePostDeviceHeartbeat({ headers: gateway, json: async () => ({
    deviceId: id, kind: 'stackchan', role: 'relay', diagnostics: { voiceprints: { profiles } },
  }) });
  await heartbeat('other-relay', [profile]);
  for (const payload of [{ action: 'bind_owner', id: profile.id }, { action: 'set_auto_handoff', enabled: true }, optIn]) {
    assert.deepEqual((await command(owner, payload)).jsonBody.targetDeviceIds, [deviceId]);
  }
  await beat();
  assert.equal((await turn(gateway)).entry.verifiedOwner, true);
  await heartbeat('new-relay', [profile]);
  const { desiredConfig, authorizedGrant } = (await store.getDeviceRegistry()).value.devices['new-relay'];
  const privateKeys = ['ownerProfileId', 'ownerProfileName', 'voiceprintAutoReadonlyHandoff', 'voiceprintAutoDevIntakeHandoff'];
  for (const key of privateKeys) assert.equal(desiredConfig?.[key], undefined, key);
  assert.equal(authorizedGrant, null);
  await command(owner, { ...optIn, enabled: false });
  await handlePostDeviceHeartbeat({ headers: gateway, json: async () => ({
    deviceId, diagnostics: { voiceprints: { ...config, profiles: [profile], voiceprintAutoReadonlyHandoff: false } },
  }) });
  assert.equal((await turn(gateway)).entry.verifiedOwner, false);
  await beat();
  assert.equal((await turn(gateway)).entry.verifiedOwner, true);
  await heartbeat(deviceId, []);
  const records = (await store.getDeviceRegistry()).value.devices;
  assert.equal(records[deviceId].desiredConfig.ownerProfileId, '');
  assert.notEqual(records['other-relay'].desiredConfig?.voiceprintAutoReadonlyHandoff, true);
  assert.equal((await turn(gateway)).entry.verifiedOwner, false);
});

test('two gateways on one host sharing a session use the exact device grant and opt-in', async (t) => {
  const { owner, gateway, sessionId, command, turn } = await fixture(t);
  const second = 'stackchan-second';
  const heartbeat = (profiles) => handlePostDeviceHeartbeat({ headers: gateway, json: async () => ({
    deviceId: second, kind: 'stackchan', diagnostics: { voiceprints: { ...config, profiles } },
  }) });
  assert.equal((await heartbeat([profile])).status, 200);
  assert.equal((await command(owner, { sessionId }, 'bind_session', second)).status, 202);
  for (const payload of [{ action: 'bind_owner', id: profile.id }, { action: 'set_auto_handoff', enabled: true }]) {
    assert.equal((await command(owner, payload, 'manage_voiceprints', second)).status, 202);
  }
  assert.equal((await turn(gateway)).entry.verifiedOwner, false);
  assert.equal((await turn(gateway, { deviceId: second })).entry.verifiedOwner, true);
  await heartbeat([profile, { ...profile, name: 'Duplicate', isOwnerBound: false }]);
  assert.equal((await turn(gateway, { deviceId: second })).entry.verifiedOwner, false);
});

test('a locally revoked binding stays revoked when the first heartbeat after a merge requests restore', async (t) => {
  const { owner, gateway, command, turn, store, beat } = await fixture(t);
  await command(owner, { action: 'bind_owner', id: profile.id });
  await command(owner, { action: 'set_auto_handoff', enabled: true });
  await beat();
  assert.equal((await turn(gateway)).entry.verifiedOwner, true);
  const res = await handlePostDeviceHeartbeat({ headers: gateway, json: async () => ({
    deviceId, kind: 'stackchan', needsVoiceprintRestore: true, localAudioSettings: { voiceprintOwner: true },
    diagnostics: { voiceprints: { profiles: [{ ...profile, isOwnerBound: false }], ownerProfileId: '' } },
  }) });
  assert.equal(res.jsonBody.restoreConfig.ownerProfileId, '');
  assert.equal((await store.getDeviceRegistry()).value.devices[deviceId].desiredConfig.ownerProfileId, '');
  assert.equal((await turn(gateway)).entry.verifiedOwner, false);
});

test('verification enforces strict flags, confidence floors, freshness and a bounded ledger', () => {
  const { sanitizeVoiceprintAttestation, voiceprintTurnPatch } = require('../src/lib/voiceprintAttestation');
  const now = Date.now();
  const auth = { deviceId, deviceKind: 'stackchan', member: { role: 'owner' }, desiredConfig: config };
  const check = (patch) => sanitizeVoiceprintAttestation({ ...proof(now), ...patch }, auth, now);
  assert.equal(sanitizeVoiceprintAttestation(proof(), { ...auth, member: { role: 'kid' } }), null);
  for (const delta of [-60000, 60000]) assert.equal(check(proof(now + delta)).verifiedOwner, true);
  assert.equal(check({ secondBestScore: null, margin: null }).verifiedOwner, true);
  for (const patch of [
    { autoReadonlyEnabled: false }, { boundMemberId: '' }, { profileId: '' }, { profileId: 'wrong' },
    { multiSpeaker: true }, { multiSpeaker: undefined }, { matched: false }, { matched: 1 }, { complete: false }, { stickyUsed: true },
    { reason: 'sticky_followup' }, { reason: 'partial_coverage' }, { hasEarlierAudio: true }, { segmentCount: 0 },
    { score: 0.67999 }, { score: '0.9' }, { effectiveMinScore: 0.69 }, { effectiveMinScore: NaN },
    { margin: 0.07999 }, { secondBestScore: 0.67 }, { secondBestScore: '0' }, { minMargin: 0.09 },
    { verifiedAt: 'bad' }, proof(now - 60001), proof(now + 60001),
  ]) {
    const rejected = check({ ...patch, verifiedOwner: true });
    assert.equal(rejected.verifiedOwner, false, JSON.stringify(patch));
    assert.ok(rejected.rejectionReason);
  }
  let session = { sessionId: 's_voice' };
  for (let i = 0; i < 31; i++) session = { ...session, ...voiceprintTurnPatch(session, `t_${i}`, check({})) };
  assert.equal(Object.keys(session.turnVoiceprintAttestations).length, 30);
  assert.equal(session.turnVoiceprintAttestations.t_0, undefined);
  assert.equal(session.turnVoiceprintAttestations.t_30.sourceTurnId, 't_30');

  // Heartbeat-verified sherpa-onnx backend uses 0.56 score / 0.10 margin floor; client payload cannot spoof backend
  const onnxAuth = { ...auth, voiceprintBackend: 'sherpa-onnx' };
  const checkOnnx = (patch) => sanitizeVoiceprintAttestation({ ...proof(now), ...patch }, onnxAuth, now);
  assert.equal(checkOnnx({ score: 0.56, secondBestScore: 0.46, margin: 0.10 }).verifiedOwner, true);
  assert.equal(checkOnnx({ score: 0.56, secondBestScore: null, margin: null }).verifiedOwner, true);
  assert.equal(checkOnnx({ score: 0.559, secondBestScore: 0.10, margin: 0.459 }).rejectionReason, 'low_score');
  assert.equal(checkOnnx({ score: 0.56, secondBestScore: 0.47, margin: 0.09 }).rejectionReason, 'low_margin');
  assert.equal(check({ voiceprintBackend: 'sherpa-onnx', backend: 'sherpa-onnx', score: 0.60, secondBestScore: 0.10, margin: 0.50 }).rejectionReason, 'low_score');
});

test('heartbeat-confirmed sherpa-onnx backend authorizes 0.56..0.67 Owner turns end-to-end through Chief handoff while spectral stays 0.68', async (t) => {
  const { gateway, send, turn } = await handoffFixture(t);
  const beatWithBackend = (backend) => handlePostDeviceHeartbeat({ headers: gateway, json: async () => ({
    deviceId, kind: 'stackchan', needsConfigRestore: true, desiredConfig: config,
    diagnostics: { voiceprints: { ...config, backend, profiles: [{ ...profile, embedding: [1] }] } },
  }) });

  assert.equal((await beatWithBackend('spectral')).status, 200);
  const spectralTurn = await turn(gateway, { score: 0.62, secondBestScore: 0.08, margin: 0.54 });
  assert.equal(spectralTurn.entry.verifiedOwner, false);
  assert.equal(spectralTurn.entry.rejectionReason, 'low_score');
  assert.equal((await send(spectralTurn.turnId)).fallbackReason, 'voiceprint_unverified');

  assert.equal((await beatWithBackend('sherpa-onnx')).status, 200);
  const onnxTurn = await turn(gateway, { score: 0.62, secondBestScore: 0.08, margin: 0.54 });
  assert.equal(onnxTurn.entry.verifiedOwner, true);
  assert.equal((await send(onnxTurn.turnId)).authMode, 'voiceprint_owner_auto');

  const narrowMargin = await turn(gateway, { score: 0.62, secondBestScore: 0.53, margin: 0.09 });
  assert.equal(narrowMargin.entry.verifiedOwner, false);
  assert.equal(narrowMargin.entry.rejectionReason, 'low_margin');
});
