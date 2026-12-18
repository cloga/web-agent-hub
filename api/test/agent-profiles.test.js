'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_AGENT_PROFILES,
  normalizeAgentProfiles,
  normalizeSuperMasterPolicy,
  validateSuperMasterPolicyInput,
  resolveAgentProfile,
  buildSuperMasterSystemPrompt,
} = require('../src/lib/superMaster');

test('normalizeAgentProfiles normalizes, deduplicates, and caps agent profiles', () => {
  const profiles = normalizeAgentProfiles([
    {
      name: 'UI Craft',
      adapterType: 'copilot-cli',
      model: 'claude-sonnet-4.6',
      reasoningEffort: 'HIGH',
      executionMode: 'autopilot',
      whenToUse: 'Frontend CSS, mobile layout and accessibility changes',
    },
    {
      id: 'ui-craft',
      name: 'Duplicate ID ignored',
      model: 'gpt-5',
    },
    {
      id: 'readonly-reviewer',
      name: 'Independent Reviewer',
      adapterType: 'dsh',
      executionMode: 'readonly',
      enabled: false,
    },
  ]);

  assert.equal(profiles.length, 2);
  assert.deepEqual(profiles[0], {
    id: 'ui-craft',
    name: 'UI Craft',
    adapterType: 'copilot-cli',
    model: 'claude-sonnet-4.6',
    reasoningEffort: 'high',
    executionMode: 'autopilot',
    whenToUse: 'Frontend CSS, mobile layout and accessibility changes',
    enabled: true,
  });
  assert.equal(profiles[1].id, 'readonly-reviewer');
  assert.equal(profiles[1].enabled, false);
});

test('validateSuperMasterPolicyInput validates agentProfiles and rejects invalid entries', () => {
  const okRes = validateSuperMasterPolicyInput({
    agentProfiles: [
      {
        id: 'backend-architect',
        name: 'Backend Architect',
        adapterType: 'copilot-cli',
        model: 'gpt-5.4',
        reasoningEffort: 'xhigh',
        executionMode: 'autopilot',
        whenToUse: 'Complex API, storage and concurrency changes',
      },
    ],
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.policy.agentProfiles.length, 1);
  assert.equal(okRes.policy.agentProfiles[0].id, 'backend-architect');

  const badAdapter = validateSuperMasterPolicyInput({
    agentProfiles: [{ name: 'Bad', adapterType: 'unknown-runtime' }],
  });
  assert.equal(badAdapter.ok, false);
  assert.equal(badAdapter.code, 'INVALID_AGENT_PROFILE_ADAPTER');

  const dup = validateSuperMasterPolicyInput({
    agentProfiles: [
      { id: 'fast', name: 'Fast 1' },
      { id: 'fast', name: 'Fast 2' },
    ],
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'DUPLICATE_AGENT_PROFILE_ID');

  const tooMany = validateSuperMasterPolicyInput({
    agentProfiles: Array.from({ length: MAX_AGENT_PROFILES + 1 }, (_, i) => ({ name: `Profile ${i}` })),
  });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.code, 'TOO_MANY_AGENT_PROFILES');
});

test('resolveAgentProfile returns enabled profile only and buildSuperMasterSystemPrompt injects profiles', () => {
  const policy = normalizeSuperMasterPolicy({
    agentProfiles: [
      {
        id: 'reviewer',
        name: 'Readonly Reviewer',
        adapterType: 'copilot-cli',
        model: 'claude-opus-4.6',
        reasoningEffort: 'high',
        executionMode: 'readonly',
        whenToUse: 'PR audit and security review without edits',
        enabled: true,
      },
      {
        id: 'disabled-one',
        name: 'Disabled',
        enabled: false,
      },
    ],
  });

  const found = resolveAgentProfile(policy, 'REVIEWER');
  assert.equal(found?.id, 'reviewer');
  assert.equal(found?.executionMode, 'readonly');
  assert.equal(resolveAgentProfile(policy, 'disabled-one'), null);
  assert.equal(resolveAgentProfile(policy, 'nonexistent'), null);

  const prompt = buildSuperMasterSystemPrompt(policy);
  assert.match(prompt, /Agent Profiles/);
  assert.match(prompt, /`reviewer`/);
  assert.match(prompt, /PR audit and security review without edits/);
  assert.doesNotMatch(prompt, /disabled-one/);
});
