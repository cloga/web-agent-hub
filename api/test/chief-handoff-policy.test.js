'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { handleChiefHandoff } = require('../src/functions/chiefHandoff');
const { formatHandoffPrompt } = require('../src/lib/chiefHandoffApproval');
const {
  PUBLIC_REPO_REDACTION_GUARDRAIL,
  isVoiceFrontDeskSession,
  classifyChiefHandoffSensitivity,
} = require('../src/lib/chiefHandoffPolicy');

test('classifyChiefHandoffSensitivity gates high-privacy voice readonly queries and allows non-private diagnostics (#1521)', () => {
  const voiceSession = { sessionId: 's_sc_1', title: 'StackChan', hostId: 'dell-7400' };
  const renamedVoiceSession = { sessionId: 's_sc_2', title: '客厅语音前台', phaseProfile: 'stackchan', hostId: 'dell-7400' };
  const webSession = { sessionId: 's_web_1', title: 'web-agent-hub', hostId: 'home-copilot' };
  const owner = { memberId: 'owner1', role: 'owner' };

  assert.equal(isVoiceFrontDeskSession(voiceSession), true);
  assert.equal(isVoiceFrontDeskSession(renamedVoiceSession), true, 'phaseProfile=stackchan must be recognized even with a custom title');
  assert.equal(isVoiceFrontDeskSession(webSession), false);

  const financialVoice = classifyChiefHandoffSensitivity({
    summary: '查一下 Trinity-Alpha 今天实盘持仓和盈亏',
    prompt: '查询个人实盘持仓与账户余额',
    sourceSession: voiceSession,
    scope: 'readonly',
    member: owner,
  });
  assert.equal(financialVoice.highPrivacy, true);
  assert.equal(financialVoice.voicePrivacyGateRequired, true);
  assert.ok(financialVoice.privacyReasons.includes('financial_or_trading'));

  const opsReadonlyVoice = classifyChiefHandoffSensitivity({
    summary: '排查网关断连原因',
    prompt: '只读核查 stackchan-gateway 近期日志与 CI 状态',
    sourceSession: voiceSession,
    scope: 'readonly',
    member: owner,
  });
  assert.equal(opsReadonlyVoice.highPrivacy, false);
  assert.equal(opsReadonlyVoice.voicePrivacyGateRequired, false);

  // Opt-in Owner low-risk auto-approval works ONLY for non-voice, non-private, non-high-risk code tasks
  const optInEnv = { HUB_AUTO_APPROVE_OWNER_LOW_RISK_HANDOFF: '1' };
  const lowRiskWeb = classifyChiefHandoffSensitivity({
    summary: '修复侧边栏收藏展开逻辑',
    prompt: '修改 web/favorites.js 并补充单测提 PR',
    sourceSession: webSession,
    scope: 'action',
    member: owner,
    env: optInEnv,
  });
  assert.equal(lowRiskWeb.autoApproveEligible, true);

  const hostOpsWeb = classifyChiefHandoffSensitivity({
    summary: '[Host Ops] 重启 dell-7400 服务',
    prompt: 'systemctl restart stackchan-gateway',
    sourceSession: webSession,
    scope: 'action',
    member: owner,
    env: optInEnv,
  });
  assert.equal(hostOpsWeb.highRisk, true);
  assert.equal(hostOpsWeb.autoApproveEligible, false, 'Host Ops must never auto-approve');

  const voiceAction = classifyChiefHandoffSensitivity({
    summary: '给机器人加一个爱心表情',
    prompt: '在固件中新增爱心表情',
    sourceSession: voiceSession,
    scope: 'action',
    member: owner,
    env: optInEnv,
  });
  assert.equal(voiceAction.autoApproveEligible, false, 'open-room voice action must not auto-approve without voiceprint Slice 2');
});

test('formatHandoffPrompt injects public-repo PII redaction guardrail for voice sessions only (#1521)', () => {
  const voicePrompt = formatHandoffPrompt({
    sourceSession: { sessionId: 's_sc', title: 'StackChan', hostId: 'dell-7400' },
    sourceTurnId: 't_1',
    summary: '新增表情',
    prompt: '新增一个开心表情',
    scope: 'action',
  });
  assert.ok(voicePrompt.includes(PUBLIC_REPO_REDACTION_GUARDRAIL));

  const webPrompt = formatHandoffPrompt({
    sourceSession: { sessionId: 's_web', title: 'web-agent-hub', hostId: 'home-copilot' },
    sourceTurnId: 't_2',
    summary: '修 Bug',
    prompt: '修复 CSS 溢出',
    scope: 'action',
  });
  assert.equal(webPrompt.includes(PUBLIC_REPO_REDACTION_GUARDRAIL), false);
});

test('handleChiefHandoff diverts high-privacy voice readonly queries to Decision Inbox and honors opt-in Owner low-risk auto-approve (#1521)', async (t) => {
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  const prevTokens = process.env.HUB_HOST_TOKENS_JSON;
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevAuto = process.env.HUB_AUTO_APPROVE_OWNER_LOW_RISK_HANDOFF;
  process.env.HUB_SESSION_SECRET = 'handoff-policy-test-secret-0123456789';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner1', displayName: 'Owner', role: 'owner', passcode: 'pass' },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'host-a': 'tok-a' });
  process.env.HUB_AUTO_APPROVE_OWNER_LOW_RISK_HANDOFF = '1';

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => {
    resetStoreForTest(null);
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON; else process.env.HUB_MEMBERS_JSON = prevMembers;
    if (prevTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON; else process.env.HUB_HOST_TOKENS_JSON = prevTokens;
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET; else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevAuto === undefined) delete process.env.HUB_AUTO_APPROVE_OWNER_LOW_RISK_HANDOFF; else process.env.HUB_AUTO_APPROVE_OWNER_LOW_RISK_HANDOFF = prevAuto;
  });

  await store.upsertHost({ hostId: 'host-a', displayName: 'Host A', adapterType: 'copilot-cli', online: true, lastSeenAt: new Date().toISOString() });
  const chief = await store.createSession({ memberId: 'owner1', hostId: 'host-a', title: 'Chief', isSuperMaster: true });
  const sc = await store.createSession({ memberId: 'owner1', hostId: 'host-a', title: 'StackChan' });
  const web = await store.createSession({ memberId: 'owner1', hostId: 'host-a', title: 'web-agent-hub' });

  // 1. High-privacy voice readonly query -> diverted to Decision Inbox (never executed immediately)
  const privRes = await handleChiefHandoff({
    headers: { 'x-hub-host-token': 'tok-a' },
    json: async () => ({
      sourceSessionId: sc.sessionId,
      sourceTurnId: 't_priv_1',
      summary: '查 Trinity-Alpha 实盘持仓',
      prompt: '查一下今天 Trinity-Alpha 实盘账户持仓和盈亏',
      scope: 'readonly',
    }),
  });
  assert.equal(privRes.status, 202);
  assert.equal(privRes.jsonBody.pendingApproval, true);
  assert.equal(privRes.jsonBody.privacyGated, true);
  assert.equal(privRes.jsonBody.scope, 'readonly');
  assert.equal((await store.listMessages(chief.sessionId, 20)).length, 0, 'privacy-gated voice query must not dispatch to Chief before approval');

  // 2. Low-risk web Owner action with opt-in flag -> auto-approved straight to Chief
  const autoRes = await handleChiefHandoff({
    headers: { 'x-hub-host-token': 'tok-a' },
    json: async () => ({
      sourceSessionId: web.sessionId,
      sourceTurnId: 't_web_1',
      summary: '修复收藏夹排序',
      prompt: '更新 web/favorites.js 并补充单测提 PR',
      scope: 'action',
      userApproved: false,
    }),
  });
  assert.equal(autoRes.status, 202);
  assert.equal(autoRes.jsonBody.autoApproved, true);
  assert.equal((await store.listMessages(chief.sessionId, 20)).length, 1);

  // 3. High-risk web Owner action (Host Ops / restart) -> still requires explicit approval (403)
  const highRiskRes = await handleChiefHandoff({
    headers: { 'x-hub-host-token': 'tok-a' },
    json: async () => ({
      sourceSessionId: web.sessionId,
      sourceTurnId: 't_web_2',
      summary: '[Host Ops] 重启宿主机服务',
      prompt: 'systemctl restart stackchan-gateway',
      scope: 'action',
      userApproved: false,
    }),
  });
  assert.equal(highRiskRes.status, 403);
  assert.equal(highRiskRes.jsonBody.code, 'HANDOFF_APPROVAL_REQUIRED');

  // 4. Custom-titled StackChan device-bound session (phaseProfile: stackchan) must also trigger voice privacy gate
  const renamedSc = await store.createSession({ memberId: 'owner1', hostId: 'host-a', title: '书房语音', phaseProfile: 'stackchan' });
  const privRenamed = await handleChiefHandoff({
    headers: { 'x-hub-host-token': 'tok-a' },
    json: async () => ({
      sourceSessionId: renamedSc.sessionId,
      sourceTurnId: 't_priv_2',
      summary: '查询实盘账户余额',
      prompt: '查一下 Trinity-Alpha 实盘持仓',
      scope: 'readonly',
    }),
  });
  assert.equal(privRenamed.status, 202);
  assert.equal(privRenamed.jsonBody.pendingApproval, true);
  assert.equal(privRenamed.jsonBody.privacyGated, true);
  assert.equal(privRenamed.jsonBody.scope, 'readonly');
});
