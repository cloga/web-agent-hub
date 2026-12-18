'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === '@azure/functions') return { app: { http() {} } };
  return origLoad.apply(this, arguments);
};

const { getStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, sha256Hex, signSessionToken } = require('../src/lib/auth');
const { handleCreateWorkOrder } = require('../src/functions/sessions');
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

test('createWorkOrder resolves profileId across direct, candidate-routed, queued, override, invalid, and review-guardrail paths', async (t) => {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevOwner = process.env.HUB_OWNER_GITHUB_LOGIN;
  const prevHostTokens = process.env.HUB_HOST_TOKENS_JSON;
  process.env.HUB_SESSION_SECRET = 'test-secret-agent-profiles';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'cloga';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ host_cop: 'tok_cop_secret' });
  resetStoreForTest();
  t.after(() => {
    resetStoreForTest();
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevOwner === undefined) delete process.env.HUB_OWNER_GITHUB_LOGIN;
    else process.env.HUB_OWNER_GITHUB_LOGIN = prevOwner;
    if (prevHostTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON;
    else process.env.HUB_HOST_TOKENS_JSON = prevHostTokens;
  });

  const store = getStore();
  const nowIso = new Date().toISOString();
  await store.upsertHost({
    hostId: 'host_cop',
    adapterType: 'copilot-cli',
    displayName: 'Copilot Host',
    online: true,
    lastSeenAt: nowIso,
    models: ['gpt-5.4', 'claude-opus-4.6', 'gpt-5-mini'],
    capabilities: { readonly: true, github: true, unifiedPremerge: true, unifiedPremergeContractVersion: 1 },
    controlPlane: {
      sdkAvailable: true,
      readonlyCapable: true,
      canCreatePr: true,
      ghPrOwners: ['cloga'],
      unifiedPremerge: true,
      unifiedPremergeContractVersion: 1,
      toolchains: { node: '22.12', git: '2.47', gh: 'auth:cloga' },
      probes: { spawnPipe: { ok: true }, githubApi: { ok: true } },
    },
    workspaceTree: [{
      workspaceId: 'ws_repo',
      title: 'web-agent-hub',
      path: 'C:\\repo\\web-agent-hub',
      git: {
        repo: 'cloga/web-agent-hub',
        branch: 'main',
        commit: '1111222233334444',
        canGitPush: true,
        canCreatePr: true,
        pushHealth: 'ready',
      },
    }],
  });
  await store.saveAgentNode({
    agentId: 'host_cop',
    displayName: 'Copilot Host',
    adapterType: 'copilot-cli',
    allowedMembers: ['owner'],
    tokenHash: sha256Hex('tok_cop_secret'),
    status: 'active',
  });
  const sm = await store.createSession({
    sessionId: 's_sm_prof',
    hostId: 'host_cop',
    memberId: 'owner',
    title: 'Super Master',
    isSuperMaster: true,
  });
  const srcMsg = await store.appendMessage(sm.sessionId, {
    messageId: 'm_user_prof_1',
    role: 'user',
    senderType: 'member',
    senderId: 'owner',
    content: 'Dispatch tasks using arch-xhigh profile',
  });
  await store.saveSuperMasterPolicy('owner', normalizeSuperMasterPolicy({
    agentProfiles: [
      {
        id: 'arch-xhigh',
        name: 'Architecture Specialist',
        adapterType: 'copilot-cli',
        model: 'gpt-5.4',
        reasoningEffort: 'xhigh',
        executionMode: 'hitl',
        whenToUse: 'Architecture and backend design',
        enabled: true,
      },
      {
        id: 'disabled-prof',
        name: 'Disabled Profile',
        model: 'gpt-5-mini',
        enabled: false,
      },
    ],
  }));

  const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
  const postOrder = (body) => handleCreateWorkOrder({
    params: { sessionId: sm.sessionId },
    headers: { get: (k) => (k.toLowerCase() === 'cookie' ? ownerCookie : '') },
    async json() { return body; },
  });

  // 1. Invalid / disabled profileId fails closed with 400 INVALID_AGENT_PROFILE
  const badRes = await postOrder({
    targetHostId: 'host_cop',
    projectRepo: 'cloga/web-agent-hub',
    title: 'Bad profile',
    prompt: 'Do work',
    acceptanceCriteria: ['Criterion 1'],
    profileId: 'disabled-prof',
  });
  assert.equal(badRes.status, 400);
  assert.equal(badRes.jsonBody.code, 'INVALID_AGENT_PROFILE');

  // 2. Direct dispatch applies preset model, reasoningEffort, executionMode, and stamps configSnapshot
  const directRes = await postOrder({
    targetHostId: 'host_cop',
    projectRepo: 'cloga/web-agent-hub',
    title: 'Direct profile order',
    prompt: 'Implement backend feature',
    acceptanceCriteria: ['Pass unit tests'],
    profileId: 'arch-xhigh',
  });
  assert.equal(directRes.status, 201);
  assert.equal(directRes.jsonBody.workOrder.configSnapshot.profileId, 'arch-xhigh');
  assert.equal(directRes.jsonBody.workOrder.configSnapshot.profileName, 'Architecture Specialist');
  assert.equal(directRes.jsonBody.workOrder.configSnapshot.executionMode, 'hitl');
  assert.equal(directRes.jsonBody.workOrder.configSnapshot.reasoningEffort, 'xhigh');
  assert.equal(directRes.jsonBody.workOrder.configSnapshot.nodes.host_cop.model, 'gpt-5.4');

  // 3. Explicit overrides win over profile defaults, and taskType=review forces readonly
  const reviewRes = await postOrder({
    targetHostId: 'host_cop',
    projectRepo: 'cloga/web-agent-hub',
    title: 'Review with profile',
    prompt: 'Review PR #585',
    taskType: 'review',
    profileId: 'arch-xhigh',
    modelOverrides: { host_cop: 'claude-opus-4.6' },
    reasoningEffort: 'high',
  });
  assert.equal(reviewRes.status, 201);
  assert.equal(reviewRes.jsonBody.workOrder.configSnapshot.executionMode, 'readonly');
  assert.equal(reviewRes.jsonBody.workOrder.configSnapshot.nodes.host_cop.model, 'claude-opus-4.6');

  const postDelegatedOrder = (body) => handleCreateWorkOrder({
    params: { sessionId: sm.sessionId },
    headers: {
      get: (k) => {
        const lower = k.toLowerCase();
        if (lower === 'x-hub-host-id') return 'host_cop';
        if (lower === 'x-hub-host-token') return 'tok_cop_secret';
        return '';
      },
    },
    async json() {
      return {
        superMasterSessionId: sm.sessionId,
        sourceMessageId: srcMsg.messageId,
        ...body,
      };
    },
  });

  // 4. Candidate-routed dispatch applies profile model to the chosen candidate host
  const candRes = await postDelegatedOrder({
    candidateHostIds: ['host_cop'],
    projectRepo: 'cloga/web-agent-hub',
    title: 'Candidate routed order',
    prompt: 'Investigate candidate task',
    taskType: 'research',
    executionMode: 'readonly',
    profileId: 'arch-xhigh',
    independentTask: true,
  });
  assert.equal(candRes.status, 201, JSON.stringify(candRes.jsonBody));
  assert.equal(candRes.jsonBody.workOrder.configSnapshot.profileId, 'arch-xhigh');
  assert.equal(candRes.jsonBody.workOrder.configSnapshot.nodes.host_cop.model, 'gpt-5.4');

  // 5. Queued (dependsOn) dispatch preserves profileId, modelOverride, and reasoningEffort in queuedDispatchSpec + configSnapshot
  const queuedRes = await postDelegatedOrder({
    candidateHostIds: ['host_cop'],
    projectRepo: 'cloga/web-agent-hub',
    title: 'Queued dependent order',
    prompt: 'Run after direct order',
    taskType: 'research',
    executionMode: 'readonly',
    profileId: 'arch-xhigh',
    dependsOn: [directRes.jsonBody.workOrder.workOrderId],
    independentTask: true,
  });
  assert.equal(queuedRes.status, 201, JSON.stringify(queuedRes.jsonBody));
  assert.equal(queuedRes.jsonBody.workOrder.status, 'queued_blocked');
  assert.equal(queuedRes.jsonBody.workOrder.queuedDispatchSpec.profileId, 'arch-xhigh');
  assert.equal(queuedRes.jsonBody.workOrder.queuedDispatchSpec.modelOverride, 'gpt-5.4');
  assert.equal(queuedRes.jsonBody.workOrder.queuedDispatchSpec.reasoningEffort, 'xhigh');
  assert.equal(queuedRes.jsonBody.workOrder.configSnapshot.profileId, 'arch-xhigh');
  assert.equal(queuedRes.jsonBody.workOrder.configSnapshot.profileName, 'Architecture Specialist');
});
