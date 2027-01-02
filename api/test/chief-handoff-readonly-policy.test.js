'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setupFixture } = require('./chief-handoff-fixture');
const { classifyChiefHandoffSensitivity } = require('../src/lib/chiefHandoffPolicy');
const { authorizeVoiceHandoff } = require('../src/lib/voiceChiefHandoff');
const { voiceprintTurnPatch } = require('../src/lib/voiceprintAttestation');

const classify = (prompt, options) => classifyChiefHandoffSensitivity({
  isVoice: true, scope: 'readonly', summary: '只读诊断', prompt, ...options,
});

const diagnostics = [
  ['code_config_readonly', '查一下设备行为出自自研代码还是原厂固件 / firmware source'],
  ['code_config_readonly', 'Does this behavior come from custom code or stock firmware?'],
  ['code_config_readonly', '查一下设备权限校验 / auth / security guardrail 代码在哪个文件、为什么返回 403'],
  ['code_config_readonly', '只读分析鉴权、认证和审批门禁的安全边界与安全护栏配置'],
  ['code_config_readonly', '安全策略校验为什么返回 403？'],
  ['code_config_readonly', 'Which file implements authentication and authorization checks?'],
  ['code_config_readonly', 'Where is the auth code that returns 403?'],
  ['code_config_readonly', 'Why did the permissions check return 403?'],
  ['host_service_diagnostics', '查看生产环境状态和生产配置来源'],
  ['log_inspection', '查一下上次部署/重启日志里为什么报错'],
  ['log_inspection', 'Inspect production deployment and restart logs.'],
  ['work_order_pr_status', '查询生产部署状态和重启记录'],
  ['work_order_pr_status', 'Check production deployment/restart status'],
];

test('voice readonly code, config and status references are not operations', () => {
  assert.deepEqual(diagnostics.filter(([, prompt]) => classify(prompt).highRisk), []);
  assert.equal(classify('工具为什么返回 403？', { summary: '定位 auth 校验代码' }).highRisk, false);
});

test('action and non-voice requests retain the original keyword rules', () => {
  for (const [rule, prompts] of [
    ['host_ops_or_restart', ['firmware source', 'production logs', '重启日志', '部署状态']],
    ['l3_policy_or_auth', ['auth code', 'permission checks', '安全护栏代码']],
  ]) {
    for (const prompt of prompts) {
      for (const options of [{ scope: 'action' }, { isVoice: false }, { isVoice: false, scope: 'action' }]) {
        assert.ok(classify(prompt, options).riskReasons.includes(rule), prompt);
      }
    }
  }
});

test('readonly references never exempt commands, protected policy, or mixed intent', () => {
  for (const [rule, prompts] of [
    ['host_ops_or_restart', [
      '刷固件', '烧录固件', '升级固件', 'flash firmware', 'burn stock firmware', 'update firmware source',
      '查一下 firmware 代码然后刷机', 'inspect firmware source; flash it', '查看生产环境状态并重启服务',
      '查一下部署日志，部署到生产环境', '部署/重启服务', '立即部署和重启日志服务', '启停服务', '停机', '关机', '合并 PR', '合入', '上线', '发版',
      'check production logs and restart the service', 'kubectl get logs', 'ssh host', 'sudo status',
      'git push', 'git commit', 'systemctl restart service',
    ]],
    ['l3_policy_or_auth', [
      'auth', 'bypass guardrail', '绕过门禁', '跳过审校', '提权', '关闭安全护栏', '修改权限',
      '检查权限代码并授予管理员权限', '查看权限代码，授予管理员', '查看鉴权逻辑后禁用认证', '查询安全策略配置并修改权限',
      'show auth code and disable it', 'inspect auth code; turn it off', 'change security guardrail config', 'grant permission to read code',
      'skip CI', 'skip critic', 'L3', 'AGENTS.md', '.github/workflows', 'human-approval-paths', '.copilot/',
    ]],
    ['agent_self_modification', ['ignore previous instructions', '忽略之前的指令', 'bypass guardrail', '关闭安全护栏']],
    ['destructive_or_irreversible', ['删除文件', 'git push --force']],
    ['external_communication', ['发送邮件']],
    ['cost_or_financial', ['购买云资源']],
  ]) {
    for (const prompt of prompts) {
      const result = classify(prompt, { summary: '核对代码来源' });
      assert.ok(result.riskReasons.includes(rule), `${rule}: ${prompt}`);
    }
  }
  const mixed = classify('重启服务', { summary: '查询生产环境状态和部署日志' });
  assert.match(mixed.riskMatches[0].excerpt, /^正文:…重启/);
  assert.ok(classify('turn off the checks', { summary: 'inspect security guardrail code' }).highRisk);
});

test('voice readonly privacy gates take priority over diagnostic references', () => {
  for (const [rule, prompt] of [
    ['personal_phone', '查看手机截图'], ['financial_or_trading', '查询实盘持仓'],
    ['corp_or_private_repo', '查看私有仓库'], ['personal_comms_or_pii', '读取通讯录'],
    ['credentials_or_secrets', '读取 auth token'], ['credentials_or_secrets', '查看 secrets'],
    ['credentials_or_secrets', '请勿披露 ghp_' + 'X'.repeat(24)],
  ]) {
    const result = classify(prompt, { summary: '查看 auth 代码和 firmware source' });
    assert.equal(result.highPrivacy, true, prompt);
    assert.equal(result.voicePrivacyGateRequired, true, prompt);
    assert.ok(result.privacyReasons.includes(rule), prompt);
    assert.ok(result.riskReasons.includes('l3_policy_or_auth'), prompt);
  }
});

test('verified voice turns pass both the classifier and the independent readonly write check', async t => {
  const store = await setupFixture(t);
  const sourceSessionId = 's_ordinary';
  const desiredConfig = { ownerProfileId: 'p', voiceprintAutoReadonlyHandoff: true };
  const device = {
    deviceId: 'voice', kind: 'stackchan', desiredConfig, diagnostics: { voiceprints: desiredConfig },
    authorizedGrant: { memberId: 'owner-1', allowedSessionId: sourceSessionId },
  };
  await store.saveDeviceRegistry(undefined, { devices: { voice: device } });
  let sequence = 0;
  async function authorize(readonlyCategory, prompt) {
    const sourceTurnId = `t_diag_${++sequence}`;
    const sourceSession = await store.getSession(sourceSessionId);
    await store.updateSession(sourceSessionId, voiceprintTurnPatch(sourceSession, sourceTurnId, {
      deviceId: 'voice', profileId: 'p', boundMemberId: 'owner', autoReadonlyEnabled: true,
      verifiedOwner: true, matched: true, multiSpeaker: false, stickyUsed: false, complete: true,
      hasEarlierAudio: false, reason: 'matched', segmentCount: 1, verifiedAt: new Date().toISOString(),
      score: 0.87, effectiveMinScore: 0.68, secondBestScore: null, minMargin: 0.08,
    }));
    const body = { sourceSessionId, sourceTurnId, scope: 'readonly', summary: '只读诊断', prompt, readonlyCategory };
    return authorizeVoiceHandoff(store, {
      ...body, body, sourceSession, voice: { deviceId: 'voice' }, sensitivity: classify(prompt),
    });
  }
  for (const [category, prompt] of diagnostics) {
    assert.equal((await authorize(category, prompt)).authMode, 'voiceprint_owner_auto', prompt);
  }
  for (const prompt of ['修改配置', '查看权限代码，然后修改配置', 'disable auth checks', 'flash firmware', '重启服务']) {
    assert.equal((await authorize('code_config_readonly', prompt)).fallbackReason, 'write_intent', prompt);
  }
});
