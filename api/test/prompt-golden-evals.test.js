'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  LOSSLESS_INTERNAL_REFACTOR_POLICY,
  SUPER_MASTER_REASONING_EFFORTS,
  buildSuperMasterSystemPrompt,
  buildSuperMasterAskPrompt,
  buildSuperMasterHandoverContext,
  classifySuperMasterTurnEffort,
  auditSuperMasterReplyForNonL3Prompt,
  createDefaultSuperMasterPolicy,
} = require('../src/lib/superMaster');
const { buildVerifierSystemPrompt } = require('../src/lib/superMasterVerifier');
const { buildWorkOrderPrompt, buildWorkOrderAppendPrompt } = require('../src/lib/workOrders');
const { buildGroupChatPrompt } = require('../src/lib/groupChat');
const { parseLeadTriageDecision } = require('../src/lib/leadTriage');
const werewolf = require('../src/lib/gameWerewolf');
const sandboxRpg = require('../src/lib/gameSandboxRpg');

test('Golden Eval [P0-Cache]: Super Master & Verifier system prompts preserve static prefix when memory changes', () => {
  const policy = createDefaultSuperMasterPolicy();
  const smA = buildSuperMasterSystemPrompt(policy, '[Super Master 长期记忆]\n- "A": "first memory"');
  const smB = buildSuperMasterSystemPrompt(policy, '[Super Master 长期记忆]\n- "B": "completely different updated memory entry"');
  const staticSm = buildSuperMasterSystemPrompt(policy, '');

  // Entire static prefix is 100% byte-identical regardless of dynamic memoryBlock
  assert.ok(smA.startsWith(staticSm), 'Super Master prompt must start with byte-identical static prefix');
  assert.ok(smB.startsWith(staticSm), 'Super Master prompt must preserve static prefix across memory changes');
  assert.ok(smA.includes('<inherited_memory priority="below_hub_rules">'));
  assert.ok(smA.indexOf('<inherited_memory') > smA.length * 0.85, 'Dynamic memory must appear at the very end');

  const verA = buildVerifierSystemPrompt(policy, 'Memory Alpha');
  const verB = buildVerifierSystemPrompt(policy, 'Memory Beta Updated');
  const staticVer = buildVerifierSystemPrompt(policy, '');
  assert.ok(verA.startsWith(staticVer), 'Verifier prompt must start with byte-identical static prefix');
  assert.ok(verB.startsWith(staticVer), 'Verifier prompt must preserve static prefix across memory changes');
});

test('Golden Eval [P0-Budget]: Super Master & Verifier system prompts stay within slim size ratchets with zero policy duplication', () => {
  const policy = createDefaultSuperMasterPolicy();
  const sm = buildSuperMasterSystemPrompt(policy, '');
  const ver = buildVerifierSystemPrompt(policy, '');

  // Previously 11,718 chars (Super Master) and ~13,500 chars (Verifier with duplicated LOSSLESS policy)
  assert.ok(sm.length <= 6800, `Expected slimmed SuperMasterSystemPrompt <= 6800 chars, got ${sm.length}`);
  assert.ok(ver.length <= 4200, `Expected dedicated VerifierSystemPrompt <= 4200 chars, got ${ver.length}`);
  assert.ok(LOSSLESS_INTERNAL_REFACTOR_POLICY.length <= 2100, `Expected concise LOSSLESS policy <= 2100 chars, got ${LOSSLESS_INTERNAL_REFACTOR_POLICY.length}`);

  // No Web-only HTTP routes leaked into AI system prompt
  assert.doesNotMatch(sm, /POST \/api\/super-master\/work-orders\/bulk-resolve/);
  assert.doesNotMatch(sm, /Legacy view=ledger\/compact=1/);

  // Verifier includes LOSSLESS_INTERNAL_REFACTOR_POLICY at most once (no double concatenation)
  const occurrences = ver.split('Lossless Internal Refactor Boundary').length - 1;
  assert.equal(occurrences, 1, `Expected LOSSLESS policy once in verifier prompt, found ${occurrences}`);
});

test('Golden Eval [P0-Conflict]: Work order delivery baseline aligns with AGENTS.md verify:fast without forcing verify-ci-local.mjs', () => {
  const implPrompt = buildWorkOrderPrompt({
    workOrder: {
      title: 'Fix API race',
      prompt: 'Fix lock timeout in sessions.js',
      taskType: 'implementation',
      configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: 'cloga/web-agent-hub' } },
      acceptanceCriteria: ['npm run verify:fast passes'],
    },
    nodeSnapshot: { workspacePath: 'C:\\repo\\web-agent-hub' },
  });
  assert.match(implPrompt, /npm run verify:fast/);
  assert.doesNotMatch(implPrompt, /node scripts\/verify-ci-local\.mjs/);
  assert.match(implPrompt, /最小清晰改动，不做无关顺手重构/);

  const refactorPrompt = buildWorkOrderPrompt({
    workOrder: {
      title: 'Consolidate helper',
      prompt: 'Deduplicate parser helpers',
      taskType: 'refactor',
      configSnapshot: { executionMode: 'autopilot' },
    },
  });
  assert.match(refactorPrompt, /合并重复逻辑并改善结构/);

  const appendPrompt = buildWorkOrderAppendPrompt({
    workOrder: { title: 'Fix API race', workOrderId: 'wo_1', configSnapshot: { executionMode: 'autopilot' } },
    append: { content: 'Add edge case test' },
    appendIndex: 1,
  });
  assert.match(appendPrompt, /<append_instruction>/);
  assert.match(appendPrompt, /遇阻换路/);
});

test('Golden Eval [P1-Guidance & XML]: GPT-6.3/Claude 5.2 positive guidance and XML data-first isolation', () => {
  const sm = buildSuperMasterSystemPrompt();
  // Positive guidance: independent judgment, ~60s progress updates, low-context reader reports, non-L3 autonomy
  assert.match(sm, /独立判断/);
  assert.match(sm, /60 秒/);
  assert.match(sm, /低上下文读者/);
  assert.equal(auditSuperMasterReplyForNonL3Prompt('已选最优最小改动方案并开始执行。').ok, true);
  assert.equal(auditSuperMasterReplyForNonL3Prompt('请选择方案 A 还是方案 B？').ok, false);

  // Ask prompt puts metadata/contract before final <query>
  const ask = buildSuperMasterAskPrompt({ question: '检查 CI 状态', purpose: '核验', projectRepo: 'cloga/web-agent-hub' });
  assert.ok(ask.includes('<readonly_contract>'));
  assert.ok(ask.indexOf('</readonly_contract>') < ask.indexOf('<query>'));
  assert.doesNotMatch(ask, /Lightweight query: answer directly/);

  // Handover context wraps untrusted history in XML
  const handover = buildSuperMasterHandoverContext({
    session: { sessionId: 'sm_1', runnerEpoch: 2 },
    targetHostId: 'h1',
    messages: [{ messageId: 'm1', role: 'user', content: '查一下进度' }],
    activeWorkOrders: [],
  });
  assert.match(handover, /<handover_context trust="untrusted_data"/);
  assert.match(handover, /<\/handover_context>$/);

  // Group Chat wraps timeline & receipts in XML and places current_instruction last
  const gc = buildGroupChatPrompt({
    roomTitle: '评审群',
    targetHost: { hostId: 'lead', displayName: '群主' },
    participantInfos: [{ hostId: 'lead', displayName: '群主' }, { hostId: 'w1', displayName: 'W1' }],
    recentMessages: [{ messageId: 'm1', seq: 1, role: 'user', senderName: 'Cloga', content: '讨论架构' }],
    currentPrompt: '汇总并拍板',
    leadHostId: 'lead',
    phase: 'lead_summary',
    batchReport: '- W1: 建议方案 A',
  });
  assert.ok(gc.includes('<room_timeline trust="untrusted_peer_data"'));
  assert.ok(gc.includes('<batch_receipts trust="untrusted_peer_data">'));
  assert.ok(gc.indexOf('</batch_receipts>') < gc.indexOf('<current_instruction phase="lead_summary">'));
  assert.match(gc, /按证据评估/);
});

test('Golden Eval [P1-LeadTriage]: Native structured tool decisions and legacy text marker fallback', () => {
  // Native tool reassign works even when assistant also outputs prose
  assert.deepEqual(
    parseLeadTriageDecision({ action: 'reassign', reason: 'host unhealthy' }, '已提交改派请求。'),
    { kind: 'reassign' },
  );

  // Native tool unresolved validates evidence bounds identically to legacy JSON marker
  const validReason = '已核查目录与全部同仓在线节点，当前仅存节点均存在交互式 OAuth 登录阻塞，无法在无人工介入下自愈。';
  const structuredUnresolved = parseLeadTriageDecision({
    action: 'unresolved',
    attemptedHostIds: ['h1', 'h2'],
    checkedControlPlanes: ['directory', 'work-order-ledger'],
    whyNotSelfHealable: validReason,
  }, '排查完毕，已上报未恢复原因。');
  assert.equal(structuredUnresolved?.kind, 'unresolved');
  assert.deepEqual(structuredUnresolved?.investigation.checkedControlPlanes, ['directory', 'work-order-ledger']);

  // Short reason is rejected fail-closed
  assert.equal(
    parseLeadTriageDecision({ action: 'unresolved', attemptedHostIds: ['h1'], checkedControlPlanes: ['directory'], whyNotSelfHealable: 'too short' }, ''),
    null,
  );

  // Backward-compatible legacy text markers still work
  assert.deepEqual(parseLeadTriageDecision(null, '[LEAD_TRIAGE_REASSIGN]'), { kind: 'reassign' });
  const legacy = parseLeadTriageDecision(null, `[LEAD_TRIAGE_UNRESOLVED]\n${JSON.stringify({
    attemptedHostIds: ['h1'],
    checkedControlPlanes: ['source'],
    whyNotSelfHealable: validReason,
  })}`);
  assert.equal(legacy?.kind, 'unresolved');
});

test('Golden Eval [P2-Effort & Games]: Dynamic reasoningEffort classification and cache-friendly game prompts', () => {
  assert.ok(SUPER_MASTER_REASONING_EFFORTS.includes('max'));
  assert.equal(classifySuperMasterTurnEffort({ prompt: '查一下全局状态' }).effort, 'low');
  assert.equal(classifySuperMasterTurnEffort({ prompt: '在吗' }).effort, 'low');
  assert.equal(classifySuperMasterTurnEffort({ prompt: '帮我跟进一下明天的发布清单' }).effort, 'medium');
  assert.equal(classifySuperMasterTurnEffort({ prompt: '帮我拆单重构 Super Master 的验证和派单架构' }).effort, 'high');
  assert.equal(classifySuperMasterTurnEffort({ prompt: '看看这个', attachments: [{ id: 'a1' }] }).effort, 'high');
  assert.equal(classifySuperMasterTurnEffort({ prompt: 'ok', isVerification: true }).effort, 'high');

  // Werewolf puts static rules + <examples> into identical systemPrompt across seats/rounds
  const wwGame = werewolf.createWerewolfGame({
    gameId: 'g_eval_ww',
    memberId: 'owner',
    seats: Array.from({ length: 9 }, (_, i) => ({ seatNumber: i + 1, name: `P${i + 1}`, hostId: `h${i + 1}` })),
  });
  const ww1 = werewolf.buildAgentTurnPrompt(wwGame, 'seat_1');
  const ww2 = werewolf.buildAgentTurnPrompt(wwGame, 'seat_2');
  assert.equal(ww1.systemPrompt, ww2.systemPrompt, 'Werewolf systemPrompt must be byte-identical across seats for prompt caching');
  assert.ok(ww1.systemPrompt.includes('<examples>'));
  assert.ok(ww1.prompt.includes('<seat_view trust="untrusted_game_data">'));
  assert.ok(ww1.prompt.indexOf('</seat_view>') < ww1.prompt.indexOf('<turn_request>'));

  // Sandbox RPG puts static rules + <example> into identical systemPrompt across seats
  const rpgGame = sandboxRpg.createSandboxGame({
    memberId: 'owner',
    availableAgents: [
      { hostId: 'h1', online: true, adapterType: 'copilot-cli', models: ['gpt-6.3-astra'] },
      { hostId: 'h2', online: true, adapterType: 'dsh', models: ['deepseek'] },
    ],
    title: '古堡之夜',
    worldSetting: '暴风雨中的古堡',
    toneRules: '温馨悬疑',
    customSeats: [
      { name: '侦探', roleTitle: '侦探', personality: '冷静', hostId: 'h1' },
      { name: '管家', roleTitle: '管家', personality: '谨慎', hostId: 'h2' },
    ],
  });
  const rpg1 = sandboxRpg.buildAgentTurnPrompt(rpgGame, 'seat_1');
  const rpg2 = sandboxRpg.buildAgentTurnPrompt(rpgGame, 'seat_2');
  assert.equal(rpg1.systemPrompt, rpg2.systemPrompt, 'Sandbox RPG systemPrompt must be byte-identical across seats for prompt caching');
  assert.ok(rpg1.systemPrompt.includes('<example>'));
  assert.ok(rpg1.prompt.includes('<scene_data trust="untrusted_fictional_data">'));
  assert.ok(rpg1.prompt.indexOf('</scene_data>') < rpg1.prompt.indexOf('<turn_request>'));
});
