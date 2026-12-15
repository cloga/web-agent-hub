'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { getPresetToolkits, normalizeToolkits } = require('../src/lib/groupChat');
const { authenticateMemberRequest, loadMembers, loadHostTokens, signSessionToken } = require('../src/lib/auth');
const { getStore, resetStoreForTest, MemoryStore } = require('../src/lib/store');
const { deriveWebAuthnContext } = require('../src/lib/webauthn');
const { handleToolkitCatalog } = require('../src/functions/auth');
const { handleHealth } = require('../src/functions/health');
const { handleAdminListAgents, handleAdminRotateAgentToken } = require('../src/functions/hosts');

test('public health reports presence and repo count without disclosing credentials or repo names', async () => {
  const previous = process.env;
  const token = 'sample-private-read-token';
  process.env = {
    NODE_ENV: 'test',
    HUB_GITHUB_PREMERGE_READ_REPO: ' Example/First, example/SECOND, example/first, invalid ',
    HUB_GITHUB_PREMERGE_READ_TOKEN: token,
  };
  try {
    const { jsonBody } = await handleHealth();
    assert.deepEqual(jsonBody.hubControlPlane, {
      premergeRepoConfigured: true, githubReadTokenConfigured: true, configuredPremergeRepoCount: 2,
    });
    assert.doesNotMatch(JSON.stringify(jsonBody), /sample-private-read-token|example\/first|example\/second/i);
    process.env.HUB_GITHUB_PREMERGE_READ_REPO = 'invalid,  ';
    process.env.HUB_GITHUB_PREMERGE_READ_TOKEN = '  ';
    assert.deepEqual((await handleHealth()).jsonBody.hubControlPlane, {
      premergeRepoConfigured: false, githubReadTokenConfigured: false, configuredPremergeRepoCount: 0,
    });
  } finally {
    process.env = previous;
  }
});

test('toolkits are opt-in and invalid configuration fails explicitly', () => {
  assert.deepEqual(getPresetToolkits({}), []);
  for (const raw of [
    '{', '{}', '[{}]',
    '[{"id":"kit","repo":"example-org/kit","ref":"release.lock"}]',
    '[{"id":"kit","repo":"example-org/kit","name":[]}]',
    '[{"id":"kit","repo":"example-org/kit","readOnly":"true"}]',
  ]) {
    assert.throws(() => getPresetToolkits({ HUB_PRESET_TOOLKITS_JSON: raw }), /HUB_PRESET_TOOLKITS_JSON/);
  }
});

test('invalid catalog disables preset lookup but not existing or manual toolkits', () => {
  const env = { HUB_PRESET_TOOLKITS_JSON: '[invalid' };
  const saved = {
    id: 'replica', name: 'Replica', repo: 'git.example.test/org/kit',
    url: 'https://git.example.test/org/kit.git', ref: 'stable', readOnly: true,
  };
  assert.deepEqual(normalizeToolkits([saved, 'example-org/other'], env)[0], saved);
  assert.equal(normalizeToolkits([saved, 'example-org/other'], env)[1].repo, 'example-org/other');
  assert.throws(() => normalizeToolkits(['replica'], env), /HUB_PRESET_TOOLKITS_JSON/);
});

test('preset repo shorthand preserves the catalog transport and ref while an explicit URL overrides it', () => {
  const preset = { id: 'catalog-kit', repo: 'org/kit', url: 'git@github.com:org/kit.git', ref: 'stable' };
  const env = { HUB_PRESET_TOOLKITS_JSON: JSON.stringify([preset]) };
  assert.deepEqual(normalizeToolkits(['Org/Kit'], env), normalizeToolkits([preset.id], env));
  const [selected] = normalizeToolkits(['Org/Kit'], env);
  assert.equal(selected.url, preset.url);
  assert.equal(selected.ref, preset.ref);
  const [custom] = normalizeToolkits(['https://github.com/org/kit.git'], env);
  assert.equal(custom.url, 'https://github.com/org/kit.git');
  assert.equal(custom.ref, undefined);
});

test('dev credentials are rejected in Azure and production', () => {
  for (const deployed of [
    { NODE_ENV: 'production' },
    { AZURE_FUNCTIONS_ENVIRONMENT: 'Production' },
    { WEBSITE_INSTANCE_ID: 'instance' },
    { WEBSITE_SITE_NAME: 'site' },
  ]) {
    const env = { ...deployed, HUB_ALLOW_DEV_DEFAULTS: '1' };
    for (const useConfig of [loadMembers, loadHostTokens, (e) => signSessionToken('owner', e)]) {
      assert.throws(() => useConfig(env), /HUB_ALLOW_DEV_DEFAULTS/);
    }
  }
});

test('production cannot use cached development memory storage', () => {
  resetStoreForTest();
  try {
    assert.ok(getStore({ NODE_ENV: 'test' }) instanceof MemoryStore);
    assert.throws(() => getStore({ NODE_ENV: 'production' }), /HUB_STORAGE_CONNECTION_STRING/);
  } finally {
    resetStoreForTest();
  }
});

test('production WebAuthn uses configured origin rather than request headers', () => {
  const request = { headers: { 'x-ms-original-url': 'https://other.example.test/api/auth', host: 'backend.example.test' } };
  const env = { NODE_ENV: 'production', HUB_PUBLIC_URL: 'https://hub.example.test' };
  const result = deriveWebAuthnContext(request, env);
  assert.equal(result.origin, 'https://hub.example.test');
  assert.equal(result.rpId, 'hub.example.test');
  assert.throws(() => deriveWebAuthnContext(request, { NODE_ENV: 'production' }), /HUB_PUBLIC_URL/);
  assert.throws(() => deriveWebAuthnContext(request, { ...env, HUB_WEBAUTHN_RP_ID: 'other.example.test' }), /RP_ID/);
});

test('GitHub owner principal requires an opted-in gateway and authenticated identity', () => {
  const env = { NODE_ENV: 'production', HUB_OWNER_GITHUB_LOGIN: 'alice' };
  const principal = {
    identityProvider: 'github', userDetails: 'Alice', userId: 'account-1', userRoles: ['authenticated'],
  };
  const request = (value) => ({
    headers: { 'x-ms-client-principal': Buffer.from(JSON.stringify(value)).toString('base64') },
  });
  assert.equal(authenticateMemberRequest(request(principal), env), null);
  const trusted = { ...env, HUB_TRUST_SWA_PRINCIPAL: '1' };
  assert.equal(authenticateMemberRequest(request(principal), trusted).role, 'owner');
  assert.equal(authenticateMemberRequest(request({ ...principal, userRoles: ['anonymous'] }), trusted), null);
  assert.equal(authenticateMemberRequest(request({ ...principal, userId: '' }), trusted), null);
});

test('toolkit catalog requires authentication and exposes configuration errors without echoing input', async () => {
  const previous = process.env;
  process.env = {
    NODE_ENV: 'test',
    HUB_SESSION_SECRET: 'session-signing-secret-for-tests',
    HUB_MEMBERS_JSON: '[{"memberId":"alice"}]',
  };
  try {
    const errors = [];
    const context = { error: (message) => errors.push(message) };
    const request = { headers: { cookie: `hub_session=${signSessionToken('alice')}` } };
    assert.equal((await handleToolkitCatalog({}, context)).status, 401);
    assert.deepEqual((await handleToolkitCatalog(request, context)).jsonBody.toolkits, []);
    process.env.HUB_PRESET_TOOLKITS_JSON = '[{"id":"engineering","repo":"example-org/engineering","ref":"stable"}]';
    const { jsonBody } = await handleToolkitCatalog(request, context);
    assert.equal(jsonBody.toolkits[0].ref, 'stable');
    process.env.HUB_PRESET_TOOLKITS_JSON = 'invalid secret-looking input';
    const result = await handleToolkitCatalog(request, context);
    assert.equal(result.status, 503);
    assert.match(errors[0], /HUB_PRESET_TOOLKITS_JSON/);
    assert.doesNotMatch(JSON.stringify({ result, errors }), /secret-looking/);
  } finally {
    process.env = previous;
  }
});

test('production health is unsuccessful without durable storage or with dev defaults', async () => {
  const previous = process.env;
  process.env = {
    NODE_ENV: 'production',
    HUB_PUBLIC_URL: 'https://hub.example.test',
    WEB_PUBSUB_CONNECTION_STRING: 'configured',
    HUB_SESSION_SECRET: 'session-signing-secret-for-tests',
  };
  try {
    const missing = await handleHealth();
    assert.equal(missing.status, 503);
    assert.equal(missing.jsonBody.ok, false);
    assert.equal(missing.jsonBody.storageConfigured, false);
    process.env.HUB_STORAGE_CONNECTION_STRING = 'configured';
    assert.equal((await handleHealth()).status, 200);
    process.env.HUB_ALLOW_DEV_DEFAULTS = '1';
    assert.equal((await handleHealth()).status, 503);
  } finally {
    process.env = previous;
  }
});

test('invalid onboarding configuration leaves the prior host token intact', async () => {
  const previous = process.env;
  process.env = {
    NODE_ENV: 'test',
    HUB_SESSION_SECRET: 'session-signing-secret-for-tests',
    HUB_MEMBERS_JSON: '[{"memberId":"alice","role":"owner"}]',
    HUB_REPO_SLUG: 'not a slug',
  };
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    await store.saveAgentNode({ agentId: 'host-1', tokenHash: 'old-hash' });
    const request = { params: { agentId: 'host-1' }, headers: { cookie: `hub_session=${signSessionToken('alice')}` } };
    await assert.rejects(() => handleAdminRotateAgentToken(request), /HUB_REPO_SLUG/);
    assert.equal((await store.getAgentNode('host-1')).tokenHash, 'old-hash');
  } finally {
    resetStoreForTest();
    process.env = previous;
  }
});

test('admin agent list only exposes configured HTTPS onboarding documentation', async () => {
  const previous = process.env;
  process.env = {
    NODE_ENV: 'test',
    HUB_SESSION_SECRET: 'session-signing-secret-for-tests',
    HUB_MEMBERS_JSON: '[{"memberId":"alice","role":"owner"}]',
  };
  resetStoreForTest(new MemoryStore());
  try {
    const request = { headers: { cookie: `hub_session=${signSessionToken('alice')}` } };
    assert.equal((await handleAdminListAgents({})).status, 401);
    assert.equal((await handleAdminListAgents(request)).jsonBody.onboardingDocUrl, '');
    process.env.HUB_REPO_SLUG = 'org/engine';
    assert.equal((await handleAdminListAgents(request)).jsonBody.onboardingDocUrl,
      'https://github.com/org/engine/blob/main/docs/agent-onboarding.md');
    process.env.HUB_ONBOARDING_DOC_URL = 'https://docs.example.test/install';
    assert.equal((await handleAdminListAgents(request)).jsonBody.onboardingDocUrl, process.env.HUB_ONBOARDING_DOC_URL);
    process.env.HUB_ONBOARDING_DOC_URL = 'javascript:void(0)';
    await assert.rejects(() => handleAdminListAgents(request), /HUB_ONBOARDING_DOC_URL/);
  } finally {
    resetStoreForTest();
    process.env = previous;
  }
});
