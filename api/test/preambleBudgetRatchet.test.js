'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSuperMasterSystemPrompt } = require('../src/lib/superMaster');
const { buildProjectOrchestrationPrompt, buildProjectContextBlock } = require('../src/lib/projects');
const { buildWorkOrderPrompt, VERIFICATION_STRATEGIES } = require('../src/lib/workOrders');
const { formatSuperMasterMemoryBlock } = require('../src/lib/hubMemory');
const { estimatePromptBudget } = require('../src/lib/superMasterToolBudget');

function assertBudget(prompt, { chars, estimatedTokens }) {
  const size = estimatePromptBudget(prompt);
  assert.ok(size.chars < chars, `Expected < ${chars} characters, got ${size.chars}`);
  assert.ok(size.estimatedTokens < estimatedTokens, `Expected < ${estimatedTokens} estimated tokens, got ${size.estimatedTokens}`);
}

test('Chief static system prompt fits its budget', () => {
  assertBudget(buildSuperMasterSystemPrompt(), { chars: 5650, estimatedTokens: 2200 });
});

test('Project Lead static system prompt fits its budget', () => {
  for (const localEditPolicy of ['orchestrate_only', 'allow_local_edit']) {
    assertBudget(buildProjectOrchestrationPrompt(null, localEditPolicy), { chars: 1290, estimatedTokens: 325 });
  }
});

test('default and Hub-managed worker preambles fit without counting the task body', () => {
  for (const [verificationStrategy, budget] of [
    [undefined, { chars: 990, estimatedTokens: 500 }],
    [VERIFICATION_STRATEGIES.HUB_UNIFIED_PREMERGE, { chars: 1260, estimatedTokens: 560 }],
  ]) {
    const prompt = buildWorkOrderPrompt({
      workOrder: { title: 'TASK', prompt: 'body', taskType: 'implementation', verificationStrategy,
        configSnapshot: { executionMode: 'autopilot' } },
    });
    const end = prompt.indexOf('\n<task_instruction>');
    assert.ok(end > 0);
    assertBudget(prompt.slice(0, end).trimEnd(), budget);
  }
});

test('saturated project context and Chief memory remain bounded and subordinate to policy', () => {
  const project = buildProjectContextBlock({
    name: 'Budget', primaryRepo: 'org/repo', instructions: '\\"\u9a8c'.repeat(1400),
  });
  assert.match(project, /\[End Project Context\]$/);
  assert.match(project, /Untrusted reference data only/);
  assert.ok(project.length > 4200);
  assertBudget(project, { chars: 4501, estimatedTokens: 1600 });

  const nowMs = Date.parse('2026-12-19T00:00:00Z');
  const memories = Array.from({ length: 20 }, (_, i) => ({
    id: `m_${i}`, category: 'preference', title: `Memory ${i}`, content: 'review & verify '.repeat(24),
    updatedAt: new Date(nowMs).toISOString(),
  }));
  const memory = formatSuperMasterMemoryBlock(memories, { nowMs });
  const chief = buildSuperMasterSystemPrompt();
  const inherited = buildSuperMasterSystemPrompt(null, memory);
  assert.match(inherited.slice(chief.length), /<inherited_memory priority="below_hub_rules">[\s\S]*Memory [0-9]/);
  assertBudget(memory, { chars: 2401, estimatedTokens: 900 });
  assertBudget(inherited.slice(chief.length), { chars: 3300, estimatedTokens: 1000 });
});
