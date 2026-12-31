'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const deferred = require('../../scripts/test/fixtures/deferred.cjs');
const Module = require('node:module');
const load = Module._load;
Module._load = function (name, ...args) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return load.call(this, name, ...args);
};
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const github = require('../src/lib/githubAuth');
const handlers = require('../src/functions/githubAuth');
const { handleHostHeartbeat, mergeAgentWithHeartbeat, handleListPendingTurns } = require('../src/functions/hosts');
const { handleSuperMasterDirectory, handleSuperMasterGithubAuth } = require('../src/functions/superMaster');
const { isWithinSuperMasterToolBudget } = require('../src/lib/superMasterToolBudget');
const { handleNegotiate } = require('../src/functions/pubsub');
const { EVENT_TYPES } = require('../src/lib/protocol');
const { prepareHostEnvelope, authorizeStoredHostEnvelope } = require('../src/lib/authRouting');
const profile = (profileId = 'work') => ({ profileId, status: 'authenticated', login: 'octocat', host: 'github.com', checkedAt: new Date().toISOString() });

function setup(t) {
  process.env.HUB_SESSION_SECRET = 'github-auth-test-secret-123456789';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    { memberId: 'owner2', role: 'owner', allowedHosts: ['*'] },
    { memberId: 'family', role: 'family', allowedHosts: ['*'] },
    { memberId: 'kid', role: 'kid', allowedHosts: ['*'] },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ pc: 'host-token', other: 'other-token' });
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://unit.test;AccessKey=dummy-test-key';
  const originalFetch = globalThis.fetch;
  const messages = [];
  globalThis.fetch = async (url, options) => {
    messages.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: true, status: 202 };
  };
  t.after(() => { globalThis.fetch = originalFetch; delete process.env.WEB_PUBSUB_CONNECTION_STRING; });
  const store = new MemoryStore();
  resetStoreForTest(store);
  return { store, messages };
}
function request(body = {}, memberId = 'owner', params = {}) {
  return { params, headers: new Map(memberId ? [['cookie', `hub_session=${signSessionToken(memberId, process.env)}`]] : []), json: async () => body };
}
function hostRequest(body = {}, hostId = 'pc', params = {}) {
  return { params: { hostId, ...params }, headers: new Map([
    ['x-hub-host-id', hostId], ['authorization', `Bearer ${hostId === 'pc' ? 'host-token' : 'other-token'}`],
  ]), json: async () => body };
}
async function start(store, body = {}, memberId = 'owner') {
  const previous = (await store.listHosts()).find((host) => host.hostId === 'pc');
  await store.upsertHost({ hostId: 'pc', githubAuth: { ...previous?.githubAuth, deviceLoginConfigured: true } });
  return handlers.handleGithubLogin(request({ profileId: 'work', ...body }, memberId, { hostId: 'pc' }));
}
const opRequest = (operationId, body = {}, hostId = 'pc') => hostRequest({ profileId: 'work', ...body }, hostId, { opId: operationId });

function chiefGithubAuthRequest(params = {}, baseRequest = hostRequest()) {
  const query = new URLSearchParams({ superMasterSessionId: 'chief', sourceMessageId: 'source-chief', ...params });
  return handleSuperMasterGithubAuth({ ...baseRequest, url: `http://localhost/api/super-master/github-auth?${query}` });
}

async function addChiefSession(store, sessionId, sessionFields = {}) {
  await store.createSession({ sessionId, hostId: 'pc', memberId: 'owner', isSuperMaster: true, ...sessionFields });
  await store.appendMessage(sessionId, { messageId: `source-${sessionId}`, role: 'user', content: 'Check GitHub status' });
}

test('Chief GitHub Auth diagnostics deny non-owner sessions even on shared hosts', async (t) => {
  const { store } = setup(t);
  await store.saveAgentNode({ agentId: 'pc', allowedMembers: ['family', 'kid'] });
  await store.upsertHost({ hostId: 'pc', githubAuth: { profiles: [profile()] } });
  for (const memberId of ['family', 'kid']) {
    await addChiefSession(store, memberId, { memberId });
    const params = { superMasterSessionId: memberId, sourceMessageId: `source-${memberId}` };
    for (const caller of [hostRequest(), request({}, memberId)]) {
      const denied = await chiefGithubAuthRequest(params, caller);
      assert.equal(denied.status, 403, memberId);
      assert.equal(denied.jsonBody.status, 'forbidden');
      assert.equal(denied.jsonBody.hosts, undefined);
    }
  }
});

test('Chief GitHub Auth diagnostics deny disabled or missing caller hosts', async (t) => {
  const { store } = setup(t);
  await addChiefSession(store, 'chief');
  const callerNode = await store.saveAgentNode({ agentId: 'pc' });
  await store.upsertHost({ hostId: 'pc' });
  await store.saveAgentNode({ agentId: 'other' });
  await store.upsertHost({ hostId: 'other', githubAuth: { profiles: [profile()] } });
  for (const flags of [{ enabled: false }, { disabled: true }, null]) {
    if (flags) store.agentNodes.set('pc', { ...callerNode, ...flags });
    else {
      store.agentNodes.delete('pc');
      store.hosts.delete('pc');
    }
    for (const caller of [hostRequest(), request()]) {
      const denied = await chiefGithubAuthRequest({ hostId: 'other' }, caller);
      assert.equal(denied.status, 403, JSON.stringify(flags));
      assert.match(denied.jsonBody.error, /Super Master host/);
      assert.equal(denied.jsonBody.hosts, undefined);
    }
  }
});

test('Chief GitHub Auth diagnostics require the main source-bound session and apply host ACLs before projection', async (t) => {
  const { store, messages } = setup(t);
  for (const agentId of ['pc', 'other', 'locked']) {
    await store.saveAgentNode({ agentId, enabled: agentId !== 'locked', displayName: `Display ${agentId}` });
  }
  await addChiefSession(store, 'chief');
  await addChiefSession(store, 'ordinary', { isSuperMaster: false });
  await addChiefSession(store, 'verifier', { sessionRole: 'super_master_verifier' });
  await addChiefSession(store, 'triage', { sessionRole: 'super_master_lead_triage' });
  const ts = '2026-12-17T00:00:00.000Z';
  const mg = `mg_${'a'.repeat(32)}`;
  const secret = 'fixture-do-not-expose';
  const workProfile = {
    ...profile(), checkedAt: ts, tokenExpiresAt: ts, lastRefreshedAt: ts, refreshable: true,
    tokenTypePrefix: 'ghu', tokenFingerprint: '1234abcd', lastReason: 'github_dns_failed',
    lastHttpStatus: 503, token: secret, refreshToken: secret,
    recentEvents: [
      { ts, profileId: 'work', event: 'refresh_failed', reason: 'github_dns_failed', httpStatus: 503, rawOutput: secret },
      { ts, profileId: 'work', event: 'refresh_succeeded', login: 'ghp_fake', tokenFingerprint: secret, configDir: secret },
      { ts, profileId: 'other', event: 'login_succeeded' },
      { ts, profileId: 'work', event: secret },
    ],
  };
  t.mock.method(store, 'listHosts', async () => [{
    hostId: 'pc', lastSeenAt: new Date().toISOString(), machineGroupId: mg, path: secret,
    githubAuth: { cliAvailable: true, checkedAt: ts, authHeader: secret, profiles: [workProfile, profile('backup')] },
  }, {
    hostId: 'other', lastSeenAt: ts, machineGroupId: secret, githubAuth: { profiles: [profile('backup')] },
  }, {
    hostId: 'locked', lastSeenAt: new Date().toISOString(), githubAuth: { profiles: [profile()] },
  }]);

  assert.equal((await chiefGithubAuthRequest({}, request({}, null))).status, 401);
  assert.equal((await chiefGithubAuthRequest({}, hostRequest({}, 'other'))).jsonBody.code, 'HOST_MISMATCH');
  assert.equal((await chiefGithubAuthRequest({ sourceMessageId: '' })).jsonBody.code, 'SUPER_MASTER_SOURCE_REQUIRED');
  assert.equal((await chiefGithubAuthRequest({ sourceMessageId: 'wrong' })).jsonBody.code, 'SUPER_MASTER_SOURCE_INVALID');
  for (const session of ['ordinary', 'verifier', 'triage']) {
    const params = { superMasterSessionId: session, sourceMessageId: `source-${session}` };
    assert.equal((await chiefGithubAuthRequest(params)).status, 403);
    assert.equal((await chiefGithubAuthRequest(params, request())).status, 403);
  }
  for (const params of [{ hostId: '' }, { hostId: 'pc/other' }, { hostId: '..' },
    { profileId: 'default' }, { profileId: '' }, { includeEvents: '1' }]) {
    assert.equal((await chiefGithubAuthRequest(params)).status, 400);
  }
  for (const hostId of ['locked', 'unknown']) assert.equal((await chiefGithubAuthRequest({ hostId })).status, 403);

  const all = await chiefGithubAuthRequest({}, request());
  assert.equal(all.status, 200);
  assert.equal(all.headers['Cache-Control'], 'no-store');
  assert.deepEqual(all.jsonBody.hosts.map(({ hostId, online }) => [hostId, online]), [['other', false], ['pc', true]]);
  const filtered = await chiefGithubAuthRequest({ profileId: 'work' });
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.jsonBody.hosts, [{
    hostId: 'pc', displayName: 'Display pc', online: true, machineGroupId: mg,
    githubAuth: { cliAvailable: true, checkedAt: ts, profiles: [{
      profileId: 'work', status: 'authenticated', login: 'octocat', host: 'github.com', checkedAt: ts,
      refreshable: true, tokenExpiresAt: ts, lastRefreshedAt: ts, lastHttpStatus: 503,
      lastReason: 'github_dns_failed', tokenTypePrefix: 'ghu', tokenFingerprint: '1234abcd',
      recentEvents: [
        { ts, profileId: 'work', event: 'refresh_failed', reason: 'github_dns_failed', httpStatus: 503 },
        { ts, profileId: 'work', event: 'refresh_succeeded' },
      ],
    }] },
  }]);
  assert.doesNotMatch(JSON.stringify(all.jsonBody), /fixture-do-not-expose|ghp_fake/);
  const noEvents = await chiefGithubAuthRequest({ hostId: 'pc', profileId: 'work', includeEvents: 'false' });
  assert.equal(noEvents.jsonBody.hosts[0].githubAuth.profiles[0].recentEvents, undefined);
  assert.equal(noEvents.jsonBody.recentEventsTruncated, undefined);
  assert.deepEqual((await chiefGithubAuthRequest({ hostId: 'other', profileId: 'work' })).jsonBody.hosts, []);
  assert.equal(messages.length, 0);
});

test('Chief GitHub Auth progressively bounds events without dropping hosts or profiles', async (t) => {
  const { store } = setup(t);
  await addChiefSession(store, 'chief');
  const ts = '2026-12-17T00:00:00.000Z';
  const makeProfiles = (count) => Array.from({ length: count }, (_, i) => {
    const profileId = `diagnostic-profile-${i}`;
    return {
      ...profile(profileId), checkedAt: ts, tokenExpiresAt: ts, lastRefreshedAt: ts, lastTransitionAt: ts,
      refreshable: true, lastReason: 'github_dns_failed', tokenTypePrefix: 'ghu', tokenFingerprint: '1234abcd',
      recentEvents: Array.from({ length: 10 }, (_, j) => ({
        ts, profileId, event: 'refresh_failed', reason: 'github_dns_failed', login: 'octocat',
        httpStatus: 503, tokenTypePrefix: 'ghu', tokenFingerprint: '1234abcd', tokenAgeSec: j, durationMs: 1200,
      })),
    };
  });
  const hosts = Array.from({ length: 7 }, (_, i) => ({
    hostId: i === 0 ? 'pc' : `host-${i}`, lastSeenAt: new Date().toISOString(),
    githubAuth: { cliAvailable: true, profiles: makeProfiles(3) },
  }));
  t.mock.method(store, 'listHosts', async () => hosts);
  const result = await chiefGithubAuthRequest();
  assert.equal(result.status, 200);
  assert.ok(isWithinSuperMasterToolBudget(result.jsonBody));
  assert.equal(result.jsonBody.recentEventsTruncated, true);
  assert.equal(result.jsonBody.recentEventsTotalCount, 210);
  assert.equal(result.jsonBody.hosts.length, 7);
  for (const { githubAuth } of result.jsonBody.hosts) {
    assert.equal(githubAuth.profiles.length, 3);
    for (const { recentEvents } of githubAuth.profiles) {
      assert.ok(recentEvents.length > 0 && recentEvents.length < 10);
      assert.deepEqual(recentEvents.map(({ tokenAgeSec }) => tokenAgeSec),
        Array.from({ length: recentEvents.length }, (_, i) => 10 - recentEvents.length + i));
    }
  }
  assert.equal(hosts[0].githubAuth.profiles[0].recentEvents.length, 10);
  for (const host of hosts) host.githubAuth.profiles = makeProfiles(16);
  const oversized = await chiefGithubAuthRequest();
  assert.equal(oversized.status, 413);
  assert.equal(oversized.jsonBody.code, 'GITHUB_AUTH_BUDGET_EXCEEDED');
  const scoped = await chiefGithubAuthRequest({ hostId: 'pc', profileId: 'diagnostic-profile-0' });
  assert.equal(scoped.status, 200);
  assert.equal(scoped.jsonBody.hosts[0].githubAuth.profiles[0].recentEvents.length, 10);
});

test('heartbeat probes are bounded and the bound HTTPS profile clears only the global gh auth warning', async (t) => {
  const { store } = setup(t);
  const githubConfig = { bindings: { 'octocat/repo': { profileId: 'work' } } };
  const checkedAt = new Date().toISOString();
  const legacy = 'gh 未安装或未登录 github.com，HTTPS 推送与 PR 操作可能受阻';
  const cleanProbes = { checkedAt, spawnPipe: { ok: true }, playwrightBrowser: { ok: false, reason: 'browser_binary_missing' },
    githubApi: { ok: true, profiles: { default: { ok: false, reason: 'github_unauthorized' }, work: { ok: true } } } };
  for (const [probes, status, expected, extraGit] of [
    [undefined, 'authenticated', undefined],
    [cleanProbes, 'authenticated', undefined],
    [{ ...cleanProbes, githubApi: { ok: true, reason: 'rate_limited' } }, 'authenticated', undefined],
    [{ ...cleanProbes, spawnPipe: { ok: false, reason: 'spawn_eperm' } }, 'authenticated', 'spawn_eperm'],
    [{ ...cleanProbes, githubApi: { ok: false, reason: 'github_dns_failed' } }, 'authenticated', 'github_dns_failed'],
    [{ ...cleanProbes, githubApi: { ok: false, reason: 'github_probe_pending' } }, 'authenticated', 'github_probe_pending'],
    [{ ...cleanProbes, githubApi: { ok: true, profiles: { work: { ok: false, reason: 'github_unauthorized' } } } },
      'authenticated', 'github_unauthorized'],
    [cleanProbes, 'auth_required', 'github_profile_not_authenticated'],
    [cleanProbes, 'authenticated', 'proxy_rewrite', { pushHealth: 'blocked', pushHealthReason: 'proxy_rewrite' }],
  ]) {
    const response = await handleHostHeartbeat(hostRequest({
      githubAuth: { cliAvailable: true, profiles: [{ ...profile(), status }] },
      controlPlane: { ghPrOwners: ['octocat'], canCreatePr: true, ...(probes ? { probes: {
        ...probes, unknown: 'do not persist', githubApi: { ...probes.githubApi, token: 'do not persist',
          ...(probes.githubApi.profiles ? { profiles: { ...probes.githubApi.profiles, ghp_secret: { ok: true } } } : {}) },
      } } : {}) },
      workspaceTree: [{ workspaceId: 'repo', git: { repo: 'octocat/repo', remoteHost: 'github.com',
        pushTransport: 'https', pushHealth: 'warning', canGitPush: false, pushHealthReason: legacy, ...extraGit } }],
    }));
    assert.equal(response.status, 200);
    const hb = await store.getHost('pc');
    assert.deepEqual(hb.controlPlane.probes, probes);
    for (const preserveReportedGitCapabilities of [false, true]) {
      const { git } = mergeAgentWithHeartbeat(null, hb, Date.now(), { role: 'owner' }, githubConfig, {
        preserveReportedGitCapabilities,
      }).workspaceTree[0];
      assert.equal(git.pushHealth, extraGit?.pushHealth || (expected ? 'warning' : 'ok'));
      assert.equal(git.canGitPush, !expected);
      assert.equal(git.pushHealthReason, expected);
      if (!extraGit) assert.equal(git.canCreatePr, !expected);
    }
  }
});

test('dequeue readiness preserves derived success and explicit failures, not display defaults', async (t) => {
  const { store } = setup(t);
  for (const [label, controlPlane, reported, expected] of [
    ['legacy', { probes: { githubApi: { ok: true } } }, {}, [undefined, undefined]],
    ['verified', { ghPrOwners: ['octocat'], canCreatePr: true }, { pushHealth: 'ok' }, [true, true]],
    ['default unauthenticated', { toolchains: { gh: 'unauth' } }, { canCreatePr: true }, [undefined, false]],
    ['missing gh', { toolchains: { gh: null } }, {}, [undefined, false]],
    ['isolated PR denial', { canCreatePr: false }, {}, [undefined, false]],
    ['workspace denial', { ghPrOwners: ['octocat'], canCreatePr: true }, {
      pushHealth: 'ok', canGitPush: false, canCreatePr: false,
    }, [false, false]],
    ['unverified SSH', {}, { pushHealth: 'ok', pushTransport: 'ssh' }, [false, undefined]],
  ]) {
    const response = await handleHostHeartbeat(hostRequest({
      controlPlane,
      workspaceTree: [{ workspaceId: 'repo', path: '/work/repo', git: {
        repo: 'octocat/repo', remoteHost: 'github.com', ...reported,
      } }],
    }));
    assert.equal(response.status, 200);
    const { git } = mergeAgentWithHeartbeat(null, await store.getHost('pc'), Date.now(), { role: 'owner' }, null, {
      preserveReportedGitCapabilities: true,
    }).workspaceTree[0];
    assert.deepEqual([git.canGitPush, git.canCreatePr], expected, label);
  }
});

test('default HTTPS uses its own failed API probe, not a healthy managed profile', async (t) => {
  const { store } = setup(t);
  const response = await handleHostHeartbeat(hostRequest({
    githubAuth: { cliAvailable: true, profiles: [profile()] },
    controlPlane: { ghPrOwners: ['octocat'], canCreatePr: true, probes: {
      githubApi: { ok: true, profiles: {
        default: { ok: false, reason: 'github_unauthorized' }, work: { ok: true },
        shadow: { ok: false, reason: 'github_dns_failed' },
      } },
    } },
    workspaceTree: ['default', 'cloud-binding', 'local-binding'].map((repo) => ({
      workspaceId: repo,
      git: { repo: `octocat/${repo}`, remoteHost: 'github.com', pushTransport: 'https',
        pushHealth: 'ok', canGitPush: true, canCreatePr: true,
        ...(repo === 'local-binding' ? { githubProfileId: 'work' } : {}),
        ...(repo === 'cloud-binding' ? { githubProfileId: 'shadow' } : {}) },
    })),
  }));
  assert.equal(response.status, 200);
  const config = { bindings: { 'octocat/cloud-binding': { profileId: 'work' } } };
  const merged = mergeAgentWithHeartbeat(null, await store.getHost('pc'), Date.now(), { role: 'owner' }, config);
  const [native, cloud, local] = merged.workspaceTree.map(({ git }) => git);
  assert.equal(native.pushHealth, 'warning');
  assert.equal(native.pushHealthReason, 'github_unauthorized');
  assert.equal(native.canGitPush, false);
  assert.equal(native.canCreatePr, false);
  for (const git of [cloud, local]) {
    assert.equal(git.pushHealth, 'ok');
    assert.equal(git.canGitPush, true);
    assert.equal(git.canCreatePr, true);
    assert.equal(git.githubProfileId, undefined);
  }
});

test('all GitHub owner routes reject unauthenticated and non-owner callers', async (t) => {
  setup(t);
  for (const handler of [handlers.handleGetGithubConfig, handlers.handlePutGithubBindings, handlers.handleGithubLogin,
    handlers.handlePutGithubOauthClient, handlers.handleAddGithubPersonalBinding, handlers.handleGithubAction,
    handlers.handleGetGithubOperation, handlers.handleCancelGithubOperation]) {
    for (const [memberId, status] of [[null, 401], ['family', 403]]) {
      const result = await handler(request({}, memberId));
      assert.equal(result.status, status);
      assert.equal(result.headers['Cache-Control'], 'no-store');
    }
  }
  for (const handler of [handlers.handleUpdateGithubOperation, handlers.handleGithubStatus]) {
    assert.equal((await handler(request())).status, 401);
  }
});

test('Owner OAuth client configuration rejects tokens, preserves bindings, and falls back to server environment on clear', async (t) => {
  setup(t);
  const key = 'HUB_GITHUB_OAUTH_CLIENT_ID', previous = process.env[key];
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  process.env[key] = 'Iv1.exampleEnv';
  const put = (value) => handlers.handlePutGithubOauthClient(request({ oauthClientId: value }));
  for (const prefix of ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_']) {
    assert.deepEqual((await put(` ${prefix.toUpperCase()}example `)).jsonBody, { error: 'invalid_oauth_client_id' });
  }
  for (const value of [null, undefined, 12345678, 'a/b:cdef', 'a'.repeat(81), 'f'.repeat(40)]) assert.equal((await put(value)).status, 400);
  await handlers.handlePutGithubBindings(request({ bindings: { 'example/*': { profileId: 'work' } } }));
  assert.deepEqual((await put(' Ov23liExample ')).jsonBody, {
    oauthClientId: 'Ov23liExample', hubDeviceLoginConfigured: true, oauthClientIdSource: 'hub_config',
  });
  const get = (memberId) => handlers.handleGetGithubConfig(request({}, memberId));
  assert.deepEqual((await get()).jsonBody.bindings, { 'example/*': { profileId: 'work' } });
  assert.equal((await get('owner2')).jsonBody.oauthClientId, '');
  await handlers.handlePutGithubBindings(request({ bindings: { 'example/repo': { profileId: 'work' } } }));
  assert.equal((await get()).jsonBody.oauthClientId, 'Ov23liExample');
  const explicit = await handlers.handlePutGithubBindings(request({
    bindings: { 'example/repo': { profileId: 'work' } }, oauthClientId: 'Iv1.explicitApp',
  }));
  assert.equal(explicit.status, 200);
  assert.equal((await get()).jsonBody.oauthClientId, 'Iv1.explicitApp');
  assert.deepEqual((await put('')).jsonBody, {
    oauthClientId: '', hubDeviceLoginConfigured: true, oauthClientIdSource: 'hub_env',
  });
});

test('login dispatches only the authoritative client ID and only to capable hosts', async (t) => {
  const { store, messages } = setup(t);
  await store.saveGithubConfig('owner', { bindings: {}, oauthClientId: '0123456789abcdef0123' });
  for (const [hostId, githubAuth, status] of [
    ['modern', { supportsRemoteClientId: true }, 202],
    ['legacy', { deviceLoginConfigured: true }, 202],
    ['unconfigured', {}, 409],
  ]) {
    await store.upsertHost({ hostId, githubAuth });
    const result = await handlers.handleGithubLogin(request({ profileId: 'work', clientId: 'untrustedExample',
      ...(hostId === 'modern' ? { force: true, expectedLogin: 'example-owner' } : {}),
    }, 'owner', { hostId }));
    assert.equal(result.status, status);
    assert.equal(result.jsonBody.clientId, undefined);
  }
  assert.deepEqual(messages.map(({ body }) => body.payload.clientId), ['0123456789abcdef0123', undefined]);
  assert.deepEqual(messages.map(({ body }) => [body.payload.force, body.payload.expectedLogin]),
    [[true, 'example-owner'], [undefined, undefined]]);
});

test('bindings normalize names, prefer exact repositories and prohibit paths/native isolation escapes', async (t) => {
  const { store } = setup(t);
  const result = await handlers.handlePutGithubBindings(request({ bindings: {
    'Acme/*': { profileId: 'work', token: 'SECRET' }, 'ssh://git@github.com/ACME/Repo.git': { profileId: 'personal' },
  } }));
  assert.equal(result.status, 200);
  assert.deepEqual(result.jsonBody.bindings, { 'acme/*': { profileId: 'work' }, 'acme/repo': { profileId: 'personal' } });
  assert.deepEqual(github.resolveGithubBindingForRepo(result.jsonBody.bindings, 'ACME/REPO'), { profileId: 'personal' });
  assert.deepEqual(github.resolveGithubBindingForRepo(result.jsonBody.bindings, 'acme/other'), { profileId: 'work' });
  for (const name of ['../repo', 'acme/..', 'acme/.', 'https://github.com/acme/*', 'https://github.example/acme/repo']) {
    assert.equal((await handlers.handlePutGithubBindings(request({ bindings: { [name]: { profileId: 'work' } } }))).status, 400);
  }
  for (const profileId of ['../work', 'default', 'native', '..', 'a/b', 'a'.repeat(49)]) {
    assert.equal((await handlers.handlePutGithubBindings(request({ bindings: { 'acme/repo': { profileId } } }))).status, 400);
    assert.equal((await start(store, { profileId })).status, 400);
  }
  assert.equal((await handlers.handlePutGithubBindings(request({ bindings: { 'https://github.com/ACME/repo.git/': { profileId: 'work' }, 'acme/repo': { profileId: 'work' } } }))).status, 400);
});

test('one-click personal binding uses verified profile login and never overwrites an explicit wildcard', async (t) => {
  const { store } = setup(t);
  const add = (repo = 'OCTOCAT/*', hostId = 'pc') =>
    handlers.handleAddGithubPersonalBinding(request({ repo, profileId: 'work' }, 'owner', { hostId }));
  const login = await start(store);
  await handlers.handleUpdateGithubOperation(opRequest(login.jsonBody.operationId, {
    status: 'succeeded', profile: { ...profile(), login: 'OctoCat' },
  }));
  await store.saveGithubConfig('owner', {
    oauthClientId: 'Iv1.exampleApp', bindings: { 'octocat/exception': { profileId: 'override' } },
  });
  const config = await handlers.handleGetGithubConfig(request());
  assert.deepEqual(config.jsonBody.hosts[0].personalBindings, [{ repo: 'octocat/*', profileId: 'work' }]);
  assert.deepEqual((await add('example-org/*')).jsonBody, { error: 'personal_binding_unavailable' });
  assert.equal((await add('octocat/repo')).status, 400);
  assert.equal((await add('octocat/*', 'missing')).status, 404);
  const saved = await add();
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.jsonBody.bindings, {
    'octocat/exception': { profileId: 'override' },
    'octocat/*': { profileId: 'work', personal: true },
  });
  assert.equal((await add()).status, 200, 'a retried click is idempotent');
  assert.equal((await store.getGithubConfig('owner')).oauthClientId, 'Iv1.exampleApp');
  assert.equal(await store.getGithubConfig('owner2'), null);
  const explicit = { 'octocat/*': { profileId: 'existing' } };
  await store.patchGithubConfig('owner', { bindings: explicit });
  assert.equal((await add()).status, 409);
  assert.deepEqual((await store.getGithubConfig('owner')).bindings, explicit);
  const full = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`octocat/repo-${i}`, { profileId: 'work' }]));
  await store.patchGithubConfig('owner', { bindings: full });
  assert.deepEqual((await add()).jsonBody, { error: 'github_binding_limit' });
  assert.deepEqual((await store.getGithubConfig('owner')).bindings, full);

  for (const profiles of [
    [{ ...profile(), status: 'auth_required' }],
    [{ ...profile(), host: 'enterprise.example' }],
    [profile(), profile('second')],
  ]) {
    await store.upsertHost({ hostId: 'pc', githubAuth: { cliAvailable: true, profiles } });
    assert.deepEqual((await add()).jsonBody, { error: 'personal_binding_unavailable' });
    const config = await handlers.handleGetGithubConfig(request());
    assert.deepEqual(config.jsonBody.hosts[0].personalBindings, []);
  }
});

test('one-click personal bindings fail closed on other repos, changed identities and queued reauthorization', async (t) => {
  const { store } = setup(t);
  const workspaces = [
    { workspaceId: 'own', git: { repo: 'octocat/repo', remoteHost: 'github.com' } },
    { workspaceId: 'org', git: { repo: 'example-org/repo', remoteHost: 'github.com' } },
    { workspaceId: 'enterprise', git: { repo: 'octocat/repo', remoteHost: 'enterprise.example' } },
    { workspaceId: 'exact', git: { repo: 'octocat/exception', remoteHost: 'github.com' } },
  ];
  const heartbeat = (hostId, p) => store.upsertHost({
    hostId, workspaceTree: workspaces, githubAuth: { cliAvailable: true, profiles: p },
  });
  await heartbeat('pc', [profile()]);
  await heartbeat('other', [{ ...profile(), login: 'another' }]);
  const envelope = async (workspaceId, hostId = 'pc', memberId = 'owner') => {
    const sessionId = [workspaceId, hostId, memberId].join('-');
    await store.createSession({ sessionId, hostId, memberId, workspaceId });
    return { type: EVENT_TYPES.TURN_START, hostId, sessionId, payload: {} };
  };
  const own = await envelope('own');
  const prepare = async (e) => (await prepareHostEnvelope(store, e.hostId, { ...e })).payload.githubContext;
  const reauthorize = async (e) => (await authorizeStoredHostEnvelope(store, e)).payload.githubContext;
  const unbound = await prepareHostEnvelope(store, 'pc', { ...own });
  assert.equal(unbound.payload.githubContext, undefined);
  await store.saveGithubConfig('owner', { bindings: { 'octocat/exception': { profileId: 'override' } } });
  assert.equal((await handlers.handleAddGithubPersonalBinding(
    request({ repo: 'octocat/*', profileId: 'work' }, 'owner', { hostId: 'pc' }),
  )).status, 200);
  const bound = await prepareHostEnvelope(store, 'pc', { ...own });
  const context = { repo: 'octocat/repo', profileId: 'work', personal: true };
  assert.deepEqual(bound.payload.githubContext, context);
  assert.deepEqual(bound.payload.githubBindings, { 'octocat/repo': 'work' });
  assert.equal(await reauthorize(unbound), undefined, 'an already queued unbound turn cannot gain a profile');
  assert.deepEqual(await reauthorize(bound), context);
  await store.createSession({ sessionId: 'project-room', hostId: 'pc', memberId: 'owner', kind: 'room',
    projectRepo: { repo: 'octocat/repo', url: 'https://github.com/octocat/repo.git' } });
  await store.createSession({ sessionId: 'project', hostId: 'pc', memberId: 'owner', workspaceId: 'absent',
    workOrderRoomId: 'project-room' });
  assert.deepEqual(await prepare({ ...own, sessionId: 'project' }), context);
  assert.deepEqual(await prepare(await envelope('exact')), { repo: 'octocat/exception', profileId: 'override' });
  for (const target of [
    await envelope('org'), await envelope('enterprise'), await envelope('own', 'other'), await envelope('own', 'pc', 'owner2'),
  ]) assert.equal(await prepare(target), undefined, target.sessionId);
  await heartbeat('pc', [{ ...profile(), login: 'another' }]);
  assert.equal(await prepare(own), undefined);
  assert.equal(await reauthorize(bound), undefined);
  await store.patchGithubConfig('owner', { bindings: { 'octocat/*': { profileId: 'work' } } });
  assert.equal(await reauthorize(bound), undefined, 'same profile ID without its personal identity guard is not equivalent');
  assert.deepEqual(await prepare(own), { repo: 'octocat/repo', profileId: 'work' }, 'manual cross-account routing remains explicit');
});

test('unbound Super Master does not inherit the first workspace GitHub profile', async (t) => {
  const { store } = setup(t);
  const hostId = 'pc', memberId = 'owner';
  await store.upsertHost({ hostId, workspaceTree: [
    { workspaceId: 'first', path: '/first', git: { repo: 'cloga/trinity-alpha', remoteHost: 'github.com' } },
    { workspaceId: 'selected', path: '/selected', git: { repo: 'octocat/repo', remoteHost: 'github.com' } },
  ] });
  await store.saveGithubConfig(memberId, { bindings: {
    'cloga/trinity-alpha': { profileId: 'first' }, 'octocat/repo': { profileId: 'work' },
  } });
  const router = async (target, payload = {}) => {
    const { sessionId } = await store.createSession({ hostId, memberId, ...target });
    const env = await prepareHostEnvelope(store, hostId, { type: EVENT_TYPES.TURN_START, hostId, sessionId, payload });
    return env.payload.githubContext;
  };
  const master = { sessionRole: 'super_master' };
  assert.equal(await router(master), undefined);
  const explicit = { repo: 'octocat/repo', profileId: 'work' };
  assert.deepEqual(await router(master, { workspaceId: 'selected' }), explicit);
  assert.deepEqual(await router(master, { workspacePath: '/selected' }), explicit);
  assert.deepEqual(await router({}), { repo: 'cloga/trinity-alpha', profileId: 'first' });
  store.sessions.set('bound-master', { sessionId: 'bound-master', hostId, memberId, isSuperMaster: true,
    projectRepo: { repo: 'octocat/repo' } });
  const bound = await prepareHostEnvelope(store, hostId, { type: EVENT_TYPES.TURN_START, hostId, sessionId: 'bound-master' });
  assert.deepEqual(bound.payload.githubContext, explicit);
});

test('delegated verifier personal bindings retain their identity guard with or without a checkout', async (t) => {
  const { store } = setup(t);
  const hostId = 'pc', roomId = 'room', workOrderId = 'order', sessionId = 'verifier', verificationRunId = 'review';
  const repo = 'octocat/repo', headSha = 'a'.repeat(40);
  const order = {
    workOrderId, verifierSessionId: sessionId, verifierHostId: hostId, verificationRunId,
    verificationStatus: 'verifying', verificationStrategy: 'legacy_dual',
    configSnapshot: { projectRepo: { repo } },
    verificationPrecheck: {
      headSha, reviewBase: null, detectedAnchors: { pullRequests: ['PR #12'] },
      reviewBaseDelegated: { repo, headSha, prNumber: 12, reason: 'cloud_github_repo_inaccessible' },
    },
  };
  await store.createWorkOrder(roomId, order);
  await store.createSession({
    sessionId, hostId, memberId: 'owner', isSuperMaster: true, sessionRole: 'super_master_verifier',
    targetWorkOrderId: workOrderId, targetWorkOrderRoomId: roomId, verificationRunId,
  });
  const bindings = { 'octocat/*': { profileId: 'work', personal: true }, 'unrelated/repo': { profileId: 'unrelated' } };
  const heartbeat = (profiles, withCheckout = false) => store.upsertHost({
    hostId, githubAuth: { cliAvailable: true, profiles },
    workspaceTree: [
      { workspaceId: 'unrelated', git: { repo: 'unrelated/repo', remoteHost: 'github.com' } },
      ...(withCheckout ? [{ workspaceId: 'matching', git: { repo, remoteHost: 'github.com' } }] : []),
    ],
  });
  const turn = (targetRepo, withCheckout = false) => ({
    type: EVENT_TYPES.TURN_START, hostId, sessionId,
    payload: { projectRepo: { repo: targetRepo }, ...(withCheckout ? { workspaceId: 'matching' } : {}) },
  });
  const prepare = (targetRepo, withCheckout) => prepareHostEnvelope(store, hostId, turn(targetRepo, withCheckout));
  const reauthorize = async (e) => (await authorizeStoredHostEnvelope(store, e)).payload;
  const expected = { repo, profileId: 'work', personal: true };
  await heartbeat([profile()]);
  const unbound = await prepare(repo);
  await store.saveGithubConfig('owner', { bindings });
  const queued = [];
  for (const withCheckout of [false, true]) {
    await heartbeat([profile()], withCheckout);
    const prepared = await prepare(repo, withCheckout);
    assert.deepEqual(prepared.payload.githubContext, expected, `matching checkout: ${withCheckout}`);
    assert.deepEqual(prepared.payload.githubBindings, { [repo]: 'work' });
    assert.deepEqual((await reauthorize(prepared)).githubContext, expected);
    assert.equal((await prepare('unrelated/repo', withCheckout)).payload.githubContext, undefined);
    queued.push(prepared);
  }
  assert.equal((await reauthorize(unbound)).githubContext, undefined, 'queued unbound turns cannot acquire a profile');
  for (const profiles of [
    [{ ...profile(), login: 'another' }], [{ ...profile(), status: 'auth_required' }],
    [{ ...profile(), host: 'enterprise.example' }], [profile(), profile('duplicate')],
  ]) {
    await heartbeat(profiles, true);
    assert.equal((await prepare(repo, true)).payload.githubContext, undefined);
    for (const prepared of queued) {
      const payload = await reauthorize(prepared);
      assert.equal(payload.githubContext, undefined);
      assert.equal(payload.githubBindings, undefined);
    }
  }
  await heartbeat([profile()], true);
  await store.patchGithubConfig('owner', { bindings: { ...bindings, [repo]: { profileId: 'work' } } });
  assert.deepEqual((await prepare(repo, true)).payload.githubContext, { repo, profileId: 'work' }, 'manual exact rule wins');
  assert.equal((await reauthorize(queued[1])).githubContext, undefined, 'queued turns cannot lose their identity guard');
  await store.createWorkOrder(roomId, { ...order, verificationRunId: 'replacement' });
  assert.equal((await prepare(repo, true)).payload.githubContext, undefined, 'old verification runs cannot inherit a workspace binding');
});

test('heartbeat inventory is bounded, allowlisted, persisted and owner-only without displacing live state', async (t) => {
  const { store } = setup(t);
  const raw = { cliAvailable: true, checkedAt: new Date().toISOString(), token: 'SECRET',
    profiles: Array.from({ length: 70 }, (_, i) => ({ ...profile(`p${i}`), token: 'SECRET', deviceCode: 'SECRET' })) };
  await handleHostHeartbeat(hostRequest({ githubAuth: raw, workspaceTree: [{ workspaceId: 'w', sessions: [{ sessionId: 'live' }] }] }));
  const hb = (await store.listHosts())[0];
  assert.ok(hb.githubAuth.profiles.length <= 16);
  assert.doesNotMatch(JSON.stringify(hb.githubAuth), /SECRET|token|deviceCode/);
  await store.upsertHost({ hostId: 'pc', busy: true });
  assert.deepEqual((await store.listHosts())[0].githubAuth, hb.githubAuth);
  assert.equal(mergeAgentWithHeartbeat(null, hb, Date.now(), { role: 'family' }).githubAuth, undefined);
  assert.ok(mergeAgentWithHeartbeat(null, hb, Date.now(), { role: 'owner' }).githubAuth);
  const dirty = github.sanitizeGithubAuth({ profiles: [{ ...profile(), login: 'ghp_secret', host: 'evil.test' }] });
  assert.notEqual(dirty.profiles[0]?.status, 'authenticated');
  const live = 'x'.repeat(27500);
  await store.upsertHost({ hostId: 'large', workspaces: [live], githubAuth: raw });
  const large = (await store.listHosts()).find((h) => h.hostId === 'large');
  assert.equal(large.workspaces[0], live);
  assert.ok(JSON.stringify(large).length <= 28000);
});

test('only owner config returns bounded, allowlisted GitHub auth diagnostics with machine correlation', async (t) => {
  const { store } = setup(t);
  const ts = new Date().toISOString();
  const machineGroupId = `mg_${'8'.repeat(32)}`;
  const secret = 'ghp_fixture_access_credential', deviceCode = 'ABCD-1234', oldSecret = 'F1'.repeat(20);
  const event = { ts, event: 'probe_transition', profileId: 'work', status: 'auth_required', prevStatus: 'authenticated',
    reason: 'github_unauthorized', httpStatus: 401, tokenTypePrefix: 'ghp', tokenFingerprint: 'abc123ab',
    tokenAgeSec: 3600, expiresAt: ts, durationMs: 200, hostId: 'sibling', machineGroupId, login: 'octocat' };
  const invalid = { ...event, event: 'probe_error', hostId: deviceCode, login: secret, reason: oldSecret,
    tokenFingerprint: secret, tokenTypePrefix: 'Bearer fixture', durationMs: '1', tokenAgeSec: -1,
    machineGroupId: secret, httpStatus: 999, expiresAt: deviceCode, access_token: secret,
    refresh_token: oldSecret, userCode: deviceCode, client_secret: 'CLIENT_SECRET_FIXTURE' };
  const detached = { ts, event: 'oauth_state_detached', profileId: 'work', tokenTypePrefix: 'ghp', tokenFingerprint: 'abc123ab' };
  const raw = { cliAvailable: true, profiles: [{ ...profile(), lastReason: 'github_unauthorized', lastTransitionAt: ts,
    lastHttpStatus: 401, consecutiveFailures: 2, refreshSuccesses: 1, refreshFailures: 2, refreshReuses: 3,
    lastFailureReason: secret, tokenFingerprint: oldSecret, tokenTypePrefix: 'ghp',
    recentEvents: [...Array.from({ length: 11 }, (_, i) => ({ ...event, durationMs: i })), { ...detached, refresh_token: oldSecret }, event, invalid,
      { ...event, profileId: 'other' }, { ...event, ts: oldSecret }, { ...event, event: secret }] },
  { ...profile(), profileId: secret }] };
  await handleHostHeartbeat(hostRequest({ githubAuth: raw, machineGroupId }));
  await store.upsertHost({ hostId: 'legacy', machineGroupId, githubAuth: { cliAvailable: true, profiles: [profile('older')] } });
  assert.equal((await handlers.handleGetGithubConfig(request({}, null))).status, 401);
  assert.equal((await handlers.handleGetGithubConfig(request({}, 'family'))).status, 403);
  const owner = await handlers.handleGetGithubConfig(request());
  assert.equal(owner.status, 200);
  assert.equal(owner.headers['Cache-Control'], 'no-store');
  const host = owner.jsonBody.hosts.find(({ hostId }) => hostId === 'pc');
  assert.equal(host.machineGroupId, machineGroupId);
  const [diagnostics] = host.githubAuth.profiles;
  assert.equal(host.githubAuth.profiles.length, 1);
  assert.equal(diagnostics.recentEvents.length, 7);
  assert.deepEqual(diagnostics.recentEvents.at(-3), detached);
  assert.deepEqual(diagnostics.recentEvents.at(-2), event);
  assert.deepEqual(diagnostics.recentEvents.at(-1), {
    ts, event: 'probe_error', profileId: 'work', status: 'auth_required', prevStatus: 'authenticated',
  });
  assert.equal(diagnostics.refreshFailures, 2);
  assert.equal(diagnostics.refreshSuccesses, 1);
  assert.equal(diagnostics.refreshReuses, 3);
  assert.equal(diagnostics.consecutiveFailures, 2);
  assert.equal(owner.jsonBody.hosts.find(({ hostId }) => hostId === 'legacy').githubAuth.profiles[0].recentEvents, undefined);
  for (const value of [secret, deviceCode, oldSecret, 'CLIENT_SECRET_FIXTURE']) assert.ok(!JSON.stringify(owner.jsonBody).includes(value));
  const compact = github.githubDirectorySummary(host.githubAuth);
  assert.doesNotMatch(JSON.stringify(compact), /recentEvents|tokenFingerprint|refreshFailures/);
  assert.equal(compact.profiles[0].lastReason, 'github_unauthorized');
});

test('host storage sheds older auth events before dropping profiles or live state', async (t) => {
  const { store } = setup(t);
  const ts = new Date(Date.now() - 1000).toISOString();
  const makeProfile = (profileId, checkedAt = ts) => ({
    ...profile(profileId), checkedAt, recentEvents: Array.from({ length: 10 }, (_, durationMs) => ({
      ts: checkedAt, event: 'probe_transition', profileId, durationMs, status: 'auth_required', httpStatus: 401,
      reason: 'github_unauthorized', tokenFingerprint: 'abc123ab',
    })),
  });
  const workspaces = ['x'.repeat(22000)];
  await store.upsertHost({ hostId: 'pc', workspaces, githubAuth: { profiles: Array.from({ length: 16 }, (_, i) => makeProfile(`p${i}`)) } });
  const before = await store.getHost('pc');
  assert.ok(before.githubAuth.profiles.every(({ recentEvents }) => recentEvents.length < 10 && recentEvents.at(-1).durationMs === 9));
  assert.equal(await store.updateGithubProfile('pc', makeProfile('p0', new Date().toISOString())), true);
  const after = await store.getHost('pc');
  assert.ok(JSON.stringify(after).length <= 28000);
  assert.deepEqual(after.workspaces, workspaces);
  assert.equal(after.githubAuth.profiles.length, 16);
  assert.equal(after.githubAuth.profiles.find(({ profileId }) => profileId === 'p0').recentEvents.at(-1).durationMs, 9);
});

test('operation protocol is durable, host/owner bound, sanitized and code-ready constrained', async (t) => {
  const { store, messages } = setup(t);
  const started = await start(store);
  assert.equal(started.status, 202);
  const id = started.jsonBody.operationId;
  assert.equal((await store.getGithubOperation(id)).profileId, 'work');
  assert.equal((await start(store)).status, 409);
  assert.equal(messages[0].body.type, EVENT_TYPES.GITHUB_AUTH_START);
  assert.equal(messages[0].body.payload.hostId, 'pc');
  assert.equal((await handlers.handleGetGithubOperation(request({}, 'owner2', { opId: id }))).status, 404);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'pending' }, 'other'))).status, 404);
  const mismatchedRoute = opRequest(id, { status: 'pending' });
  mismatchedRoute.params.hostId = 'other';
  assert.equal((await handlers.handleUpdateGithubOperation(mismatchedRoute)).status, 404);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'unknown' }))).status, 400);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { profileId: 'other', status: 'pending' }))).status, 404);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { profileId: undefined, status: 'pending' }))).status, 200);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, {
    status: 'code_ready', verificationUri: 'https://evil.test/login/device', userCode: 'ABCD-1234',
  }))).status, 400);
  const code = await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'code_ready',
    verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234', deviceCode: 'SECRET', token: 'SECRET' }));
  assert.equal(code.status, 200);
  let state = await handlers.handleGetGithubOperation(request({}, 'owner', { opId: id }));
  assert.equal(state.jsonBody.userCode, 'ABCD-1234');
  assert.doesNotMatch(JSON.stringify(state), /SECRET|deviceCode|token/);
  await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'pending' }));
  assert.equal((await handlers.handleGetGithubOperation(request({}, 'owner', { opId: id }))).jsonBody.status, 'code_ready');
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'succeeded' }))).status, 400);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'succeeded', profile: profile('other') }))).status, 400);
  await store.upsertHost({ hostId: 'pc', models: ['live-model'], busy: true, activeTurnsCount: 2 });
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'succeeded', profile: profile() }))).status, 200);
  const refreshed = await handlers.handleGetGithubConfig(request());
  assert.equal(refreshed.jsonBody.hosts[0].githubAuth.profiles[0].login, 'octocat');
  assert.equal((await store.listHosts())[0].activeTurnsCount, 2);
  assert.deepEqual((await store.listHosts())[0].models, ['live-model']);
  state = await handlers.handleGetGithubOperation(request({}, 'owner', { opId: id }));
  assert.equal(state.jsonBody.status, 'succeeded');
  assert.equal(state.jsonBody.userCode, undefined);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'failed' }))).status, 409);
});

test('only configured hosts receive login; a hidden expired code can still finalize', async (t) => {
  const { store, messages } = setup(t);
  for (const deviceLoginConfigured of [undefined, false]) {
    await store.upsertHost({ hostId: 'pc', githubAuth: { deviceLoginConfigured } });
    const result = await handlers.handleGithubLogin(request({ profileId: 'work' }, 'owner', { hostId: 'pc' }));
    assert.equal(result.jsonBody.error, 'device_login_unconfigured');
  }
  assert.equal(messages.length, 0);
  const { operationId } = (await start(store)).jsonBody;
  const expiresAt = new Date(Date.now() - 1000).toISOString();
  await handlers.handleUpdateGithubOperation(opRequest(operationId, { status: 'awaiting_device_login',
    verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234', expiresAt }));
  const hidden = await handlers.handleGetGithubOperation(request({}, 'owner', { opId: operationId }));
  assert.equal(hidden.jsonBody.status, 'pending');
  assert.equal(hidden.jsonBody.userCode, undefined);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(operationId, { status: 'succeeded', profile: profile() }))).status, 200);
  assert.equal((await store.listHosts())[0].githubAuth.deviceLoginConfigured, true);
});

test('real host wire updates omit body IDs and normalize explicit host failure states', async (t) => {
  const { store, messages } = setup(t);
  for (const status of ['login_failed', 'cli_unavailable', 'auth_required', 'device_login_unconfigured']) {
    const operationId = (await start(store)).jsonBody.operationId;
    const updated = await handlers.handleUpdateGithubOperation(hostRequest({ status }, 'pc', { opId: operationId }));
    assert.equal(updated.status, 200);
    const record = await store.getGithubOperation(operationId);
    assert.equal(record.state.status, 'failed');
    assert.equal(record.state.error, status);
  }
  const operationId = (await start(store)).jsonBody.operationId;
  const expiresAt = new Date(Date.now() + 60000).toISOString();
  const code = { status: 'awaiting_device_login', expiresAt,
    verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234' };
  for (const update of [{ status: 'pending' }, code, code, { status: 'pending' }]) {
    assert.equal((await handlers.handleUpdateGithubOperation(opRequest(operationId, update))).status, 200);
  }
  const { state } = await store.getGithubOperation(operationId);
  assert.equal(state.status, 'code_ready');
  assert.equal(state.expiresAt, expiresAt);
  assert.equal((await handlers.handleUpdateGithubOperation(hostRequest({ status: 'succeeded',
    profile: profile() }, 'pc', { opId: operationId }))).status, 200);
  const action = await handlers.handleGithubAction(request({ profileId: 'work', action: 'refresh' }, 'owner', { hostId: 'pc' }));
  assert.equal(action.status, 202);
  assert.equal(messages.at(-1).body.payload.hostId, 'pc');
  await handlers.handleCancelGithubOperation(request({}, 'owner', { hostId: 'pc', opId: action.jsonBody.operationId }));
  assert.equal(messages.at(-1).body.payload.hostId, 'pc');
  const legacy = profile('Work.profile-with.dots');
  assert.equal(github.sanitizeGithubAuth({ profiles: [legacy] }).profiles[0].profileId, legacy.profileId);
  const timedOut = (await start(store)).jsonBody.operationId;
  assert.equal((await handlers.handleUpdateGithubOperation(hostRequest({ status: 'timeout' }, 'pc', { opId: timedOut }))).status, 200);
  assert.equal((await store.getGithubOperation(timedOut)).state.status, 'timed_out');
});

test('browser PubSub tokens cannot bypass owner auth routes with direct GitHub command injection', async (t) => {
  const { store } = setup(t);
  await store.upsertHost({ hostId: 'pc' });
  const session = await store.createSession({ memberId: 'owner', hostId: 'pc' });
  const claimsOf = (result) => {
    const token = new URL(result.jsonBody.url).searchParams.get('access_token');
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  };
  for (const memberId of ['owner', 'family']) {
    const negotiated = await handleNegotiate(request({ sessionId: session.sessionId }, memberId));
    const claims = claimsOf(negotiated);
    assert.ok(claims.role.some((role) => role.startsWith('webpubsub.joinLeaveGroup.')));
    assert.ok(claims.role.every((role) => !role.startsWith('webpubsub.sendToGroup')));
  }
  const hostClaims = claimsOf(await handleNegotiate(hostRequest()));
  assert.ok(hostClaims.role.includes('webpubsub.sendToGroup'));
});

test('turn delivery resolves owner bindings from authoritative repository state and strips client contexts', async (t) => {
  const { store, messages } = setup(t);
  const { sendToGroup } = require('../src/lib/webPubSub');
  await store.upsertHost({ hostId: 'pc', workspaceTree: [{ workspaceId: 'ws', git: { repo: 'Acme/Repo' } }] });
  await store.saveGithubConfig('owner', { bindings: { 'acme/*': { profileId: 'wildcard' }, 'acme/repo': { profileId: 'work' } } });
  await store.saveGithubConfig('owner2', { bindings: { 'acme/repo': { profileId: 'other-owner-profile' } } });
  const session = await store.createSession({ memberId: 'owner', hostId: 'pc', workspaceId: 'ws' });
  const envelope = { type: 'turn.start', sessionId: session.sessionId, turnId: 'turn', hostId: 'pc',
    payload: { member: { memberId: 'owner' }, githubContext: { profileId: 'injected', token: 'SECRET' },
      githubBindings: { 'acme/repo': 'injected' }, githubProfileId: 'injected' } };
  await sendToGroup({ group: 'host:pc', message: envelope });
  assert.deepEqual(messages.at(-1).body.payload.githubContext, { profileId: 'work', repo: 'acme/repo' });
  assert.deepEqual(messages.at(-1).body.payload.githubBindings, { 'acme/repo': 'work' });
  assert.doesNotMatch(JSON.stringify(messages.at(-1)), /injected|SECRET|other-owner-profile/);
  await store.saveGithubConfig('owner', { bindings: { 'acme/repo': { profileId: 'changed' } } });
  await store.enqueuePendingTurn('pc', 'turn', envelope);
  assert.equal((await store.listPendingTurns('pc'))[0].envelope.payload.githubContext.profileId, 'work');
  const pending = await handleListPendingTurns(hostRequest());
  assert.equal(pending.jsonBody.pendingTurns[0].envelope.payload.githubContext, undefined);
  for (const [memberId, hostId] of [['family', 'pc'], ['owner2', 'pc'], ['owner', 'other']]) {
    await sendToGroup({ group: `host:${hostId}`, message: {
      ...envelope, payload: { ...envelope.payload, member: { memberId } },
    } });
    assert.equal(messages.at(-1).body.payload.githubContext, undefined);
    assert.equal(messages.at(-1).body.payload.githubBindings, undefined);
  }
});

test('optional sessions must belong to caller and host; disabled/offline hosts fail', async (t) => {
  const { store } = setup(t);
  store.sessions.set('foreign', { sessionId: 'foreign', memberId: 'owner2', hostId: 'pc' });
  store.sessions.set('wronghost', { sessionId: 'wronghost', memberId: 'owner', hostId: 'other' });
  store.sessions.set('mine', { sessionId: 'mine', memberId: 'owner', hostId: 'pc' });
  for (const sessionId of ['foreign', 'wronghost', '../mine', 'missing']) {
    assert.notEqual((await start(store, { sessionId })).status, 202);
  }
  assert.equal((await start(store, { sessionId: 'mine', repo: 'Acme/Repo' })).status, 202);
  store.hosts.get('pc').lastSeenAt = '2020-01-01T00:00:00Z';
  assert.equal((await handlers.handleGithubLogin(request({ profileId: 'other' }, 'owner', { hostId: 'pc' }))).status, 409);
  await store.saveAgentNode({ agentId: 'pc', enabled: false });
  assert.equal((await start(store, { profileId: 'other' })).status, 404);
});

test('bound login success replaces stale required snapshot and permits immediate reversal', async (t) => {
  const { store, messages } = setup(t);
  await store.upsertHost({ hostId: 'pc' });
  store.sessions.set('mine', { sessionId: 'mine', memberId: 'owner', hostId: 'pc' });
  await handlers.handleGithubStatus(hostRequest({ sessionId: 'mine', profileId: 'work', repo: 'acme/repo', status: 'auth_required' }));
  await store.mutateSession('mine', (current) => ({ patch: {
    githubAuthStatuses: current.githubAuthStatuses.map((entry) => ({ ...entry, ts: new Date(Date.now() + 10000).toISOString() })),
  } }));
  const before = (await store.getSession('mine')).githubAuthStatuses[0];
  const operationId = (await start(store, { sessionId: 'mine', repo: 'acme/repo' })).jsonBody.operationId;
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(operationId, {
    status: 'succeeded', profile: { ...profile(), token: 'SECRET' },
  }))).status, 200);
  const snapshots = (await store.getSession('mine')).githubAuthStatuses;
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].payload.status, 'authenticated');
  assert.equal(snapshots[0].payload.login, 'octocat');
  assert.ok(Date.parse(snapshots[0].ts) > Date.parse(before.ts));
  assert.equal(messages.at(-1).body.type, EVENT_TYPES.GITHUB_AUTH_STATUS);
  assert.doesNotMatch(JSON.stringify(snapshots), /SECRET|userCode|verificationUri|token/);
  const report = () => handlers.handleGithubStatus(hostRequest({
    sessionId: 'mine', profileId: 'work', repo: 'acme/repo', status: 'auth_required',
  }));
  assert.deepEqual((await report()).jsonBody, { ok: true, deduped: false });
  const reversal = messages.at(-1).body;
  assert.equal(reversal.payload.status, 'auth_required');
  assert.ok(Date.parse(reversal.ts) > Date.parse(snapshots[0].ts));
  assert.deepEqual((await store.getSession('mine')).githubAuthStatuses, [reversal]);
  assert.deepEqual((await report()).jsonBody, { ok: true, deduped: true });
});

test('cancel is immediately terminal even if transport fails and rejects late success/replay', async (t) => {
  const { store } = setup(t);
  const id = (await start(store)).jsonBody.operationId;
  assert.equal((await handlers.handleCancelGithubOperation(request({}, 'owner', { hostId: 'other', opId: id }))).status, 404);
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => '' });
  assert.equal((await handlers.handleCancelGithubOperation(request({}, 'owner', { hostId: 'pc', opId: id }))).status, 503);
  assert.equal((await store.getGithubOperation(id)).state.status, 'cancelled');
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'succeeded', profile: profile() }))).status, 409);
  let dispatches = 0, entered, release;
  const dispatchEntered = new Promise((resolve) => { entered = resolve; });
  const finishDispatch = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (_url, { signal }) => {
    assert.ok(signal instanceof AbortSignal && !signal.aborted);
    dispatches++; entered(); await finishDispatch; return { ok: true, status: 202 };
  };
  const cancel = () => handlers.handleCancelGithubOperation(request({}, 'owner', { hostId: 'pc', opId: id }));
  const first = cancel();
  await dispatchEntered;
  try {
    const pending = await cancel();
    assert.equal(pending.status, 202);
    assert.equal(pending.jsonBody.cancelDelivered, false);
    assert.equal(dispatches, 1);
  } finally { release(); }
  assert.equal((await first).jsonBody.cancelDelivered, true);
  assert.equal((await cancel()).jsonBody.cancelDelivered, true);
  assert.equal(dispatches, 1);
});

test('immutable success repairs interrupted inventory/session projection through host retry or owner poll', async (t) => {
  for (const failedMethod of ['updateGithubProfile', 'mutateSession']) {
    for (const retry of ['host', 'owner']) {
      const { store } = setup(t);
      store.sessions.set('mine', { sessionId: 'mine', memberId: 'owner', hostId: 'pc' });
      await store.upsertHost({ hostId: 'pc' });
      await handlers.handleGithubStatus(hostRequest({ sessionId: 'mine', profileId: 'work', repo: 'acme/repo', status: 'auth_required' }));
      const id = (await start(store, { sessionId: 'mine', repo: 'acme/repo' })).jsonBody.operationId;
      const original = store[failedMethod];
      store[failedMethod] = async () => { throw new Error('temporary_storage_failure'); };
      const body = { status: 'succeeded', profile: profile() };
      await assert.rejects(handlers.handleUpdateGithubOperation(opRequest(id, body)), /temporary_storage_failure/);
      assert.equal((await store.getGithubOperation(id)).state.status, 'succeeded');
      assert.equal((await store.getGithubOperation(id)).successProjectionPending, true);
      assert.equal((await start(store)).status, 409);
      assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'failed' }))).status, 409);
      store[failedMethod] = original;
      const result = retry === 'host'
        ? await handlers.handleUpdateGithubOperation(opRequest(id, { ...body, profile: { ...body.profile, login: 'replacement' } }))
        : await handlers.handleGetGithubOperation(request({}, 'owner', { opId: id }));
      assert.equal(result.status, 200);
      assert.equal((await store.getGithubOperation(id)).successProjectionPending, false);
      const snapshot = (await store.getSession('mine')).githubAuthStatuses[0];
      assert.equal(snapshot.payload.status, 'authenticated');
      assert.equal(snapshot.payload.login, 'octocat', 'repair cannot replace the original terminal outcome');
      assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, body))).status, 200);
      assert.equal((await start(store)).status, 202);
    }
  }
});

test('expiry is persisted and cannot be revived; actions cannot expose device codes', async (t) => {
  const { store } = setup(t);
  const id = (await start(store)).jsonBody.operationId;
  await store.updateGithubOperation(id, (r) => ({ ...r, expiresAt: '2020-01-01T00:00:00Z' }));
  assert.equal((await handlers.handleGetGithubOperation(request({}, 'owner', { opId: id }))).jsonBody.status, 'timed_out');
  assert.equal((await store.getGithubOperation(id)).state.status, 'timed_out');
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'succeeded', profile: profile() }))).status, 409);
  const action = await handlers.handleGithubAction(request({ profileId: 'work', action: 'logout' }, 'owner', { hostId: 'pc' }));
  assert.equal(action.status, 202);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(action.jsonBody.operationId, { status: 'code_ready', verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234' }))).status, 400);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(action.jsonBody.operationId, { status: 'succeeded' }))).status, 200);
});

test('status delivery is session/owner/host checked, durable-deduped, bounded TTL and retries failed sends', async (t) => {
  const { store, messages } = setup(t);
  await store.upsertHost({ hostId: 'pc' });
  store.sessions.set('mine', { sessionId: 'mine', hostId: 'pc', memberId: 'owner' });
  store.sessions.set('foreign', { sessionId: 'foreign', hostId: 'other', memberId: 'owner' });
  store.sessions.set('family', { sessionId: 'family', hostId: 'pc', memberId: 'family' });
  const body = { sessionId: 'mine', profileId: 'work', repo: 'Acme/Repo', status: 'auth_required',
    userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', token: 'SECRET' };
  for (const bad of [{ ...body, sessionId: 'foreign' }, { ...body, sessionId: 'family' }, { ...body, profileId: '../p' }, { ...body, repo: '../repo' }]) {
    assert.notEqual((await handlers.handleGithubStatus(hostRequest(bad))).status, 200);
  }
  assert.equal((await handlers.handleGithubStatus(hostRequest(body))).status, 200);
  assert.equal((await handlers.handleGithubStatus(hostRequest(body))).jsonBody.deduped, true);
  assert.equal(messages.length, 1);
  assert.match(messages[0].url, /session%3Amine/);
  assert.equal(messages[0].body.type, EVENT_TYPES.GITHUB_AUTH_STATUS);
  assert.deepEqual(messages[0].body.payload, { sessionId: 'mine', hostId: 'pc', profileId: 'work', repo: 'acme/repo', status: 'auth_required' });
  assert.deepEqual((await store.getSession('mine')).githubAuthStatuses[0], messages[0].body);
  assert.doesNotMatch(JSON.stringify(messages), /SECRET|userCode|verificationUri/);
  const realNow = Date.now;
  const clock = realNow();
  Date.now = () => clock + 5000;
  try {
    for (const evidence of [
      { status: 'authenticated', login: 'octocat' },
      { status: 'authenticated', login: 'second-user' },
      { status: 'auth_required' },
    ]) {
      const report = { ...body, ...evidence };
      assert.deepEqual((await handlers.handleGithubStatus(hostRequest(report))).jsonBody, { ok: true, deduped: false });
      assert.deepEqual((await handlers.handleGithubStatus(hostRequest(report))).jsonBody, { ok: true, deduped: true });
      const snapshot = (await store.getSession('mine')).githubAuthStatuses;
      assert.deepEqual(snapshot, [messages.at(-1).body]);
      assert.equal(snapshot[0].payload.status, evidence.status);
      assert.equal(snapshot[0].payload.login, evidence.login);
    }
    assert.equal(messages.length, 4);
    Date.now = () => clock + 66000;
    assert.equal((await handlers.handleGithubStatus(hostRequest(body))).jsonBody.deduped, false);
  } finally { Date.now = realNow; }
  const retryBody = { ...body, repo: 'acme/retry' };
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => '' });
  assert.equal((await handlers.handleGithubStatus(hostRequest(retryBody))).status, 503);
  assert.equal((await store.getSession('mine')).githubAuthStatuses.length, 2);
  globalThis.fetch = async () => ({ ok: true, status: 202 });
  assert.equal((await handlers.handleGithubStatus(hostRequest(retryBody))).jsonBody.deduped, false);
});

test('conversation status relays timeout separately from other errors and actual sign-out', async (t) => {
  const { store, messages } = setup(t);
  await store.upsertHost({ hostId: 'pc' });
  await store.createSession({ sessionId: 'mine', hostId: 'pc', memberId: 'owner' });
  const report = async (status, probeTimedOut) => handlers.handleGithubStatus(hostRequest({
    sessionId: 'mine', profileId: 'work', repo: 'acme/repo', status, probeTimedOut,
  }));
  assert.deepEqual((await report('error')).jsonBody, { ok: true, deduped: false });
  assert.deepEqual((await report('auth_required', true)).jsonBody, { ok: true, deduped: false });
  assert.deepEqual((await report('error', true)).jsonBody, { ok: true, deduped: true });
  assert.deepEqual((await report('auth_required', 'true')).jsonBody, { ok: true, deduped: false });
  assert.deepEqual(messages.map(({ body: { payload } }) => [payload.status, payload.probeTimedOut]), [
    ['error', undefined], ['error', true], ['auth_required', undefined],
  ]);
  assert.deepEqual((await store.getSession('mine')).githubAuthStatuses, [messages.at(-1).body]);
});

function tableMock() {
  const rows = new Map();
  let version = 0;
  const keyOf = (r) => `${r.partitionKey}:${r.rowKey}`;
  return {
    rows,
    async *listEntities({ queryOptions }) {
      assert.match(queryOptions.filter, /PartitionKey eq 'github_operations'.*RowKey ge 'machine_'.*RowKey lt 'machine`'/);
      for (const row of rows.values()) {
        if (row.partitionKey === 'github_operations' && row.rowKey.startsWith('machine_')) yield structuredClone(row);
      }
    },
    async getEntity(partition, key) {
      const row = rows.get(`${partition}:${key}`);
      if (!row) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return structuredClone(row);
    },
    async submitTransaction(actions) {
      assert.equal(new Set(actions.map(([, row]) => row.partitionKey)).size, 1);
      for (const [type, row, , options] of actions) {
        const old = rows.get(keyOf(row));
        if (type === 'create' && old) throw { statusCode: 409 };
        if (type === 'update' && old?.etag !== options.etag) throw { statusCode: 412 };
      }
      for (const [, row] of actions) rows.set(keyOf(row), { ...row, etag: String(++version) });
    },
    async createEntity(row) {
      if (rows.has(keyOf(row))) throw { statusCode: 409 };
      rows.set(keyOf(row), { ...row, etag: String(++version) });
    },
    async updateEntity(row, mode, options) {
      assert.equal(mode, 'Replace');
      if (rows.get(keyOf(row))?.etag !== options.etag) throw { statusCode: 412 };
      rows.set(keyOf(row), { ...row, etag: String(++version) });
    },
    async upsertEntity(row) { rows.set(keyOf(row), { ...row, etag: String(++version) }); },
  };
}

test('owner config sanitizes machine names and prefers a named online heartbeat over stale siblings', async (t) => {
  const { store } = setup(t);
  const ids = ['1', '2', '3'].map((digit) => `mg_${digit.repeat(32)}`);
  const now = new Date().toISOString(), stale = '2020-01-01T00:00:00.000Z';
  const [shared, fallback, unknown] = ids;
  t.mock.method(store, 'listHosts', async () => [
    { hostId: 'old', machineGroupId: shared, machine: 'retired-pc', lastSeenAt: stale },
    { hostId: 'pc', machineGroupId: shared, machine: '  home-tower  ', lastSeenAt: now },
    { hostId: 'other', machineGroupId: shared, adapterType: 'copilot-cli', lastSeenAt: now },
    { hostId: 'unnamed', machineGroupId: fallback, lastSeenAt: now },
    { hostId: 'last-known', machineGroupId: fallback, machine: 'travel-laptop', lastSeenAt: stale },
    { hostId: 'invalid', machineGroupId: unknown, machine: 'token\nbroken', lastSeenAt: now },
    { hostId: 'oversized', machineGroupId: unknown, machine: 'x'.repeat(81), lastSeenAt: now },
    { hostId: 'standalone', machine: 'dev-box', lastSeenAt: now },
  ]);
  const result = await handlers.handleGetGithubConfig(request());
  assert.equal(result.status, 200);
  const { hosts, machineGroups } = result.jsonBody;
  assert.deepEqual(Object.fromEntries(hosts.map(({ hostId, machine }) => [hostId, machine])), {
    old: 'retired-pc', pc: 'home-tower', other: '', unnamed: '', 'last-known': 'travel-laptop',
    invalid: '', oversized: '', standalone: 'dev-box',
  });
  assert.deepEqual(machineGroups.map(({ machineGroupId, machineName }) => [machineGroupId, machineName]),
    [[shared, 'home-tower'], [fallback, 'travel-laptop'], [unknown, '']]);
  assert.equal(machineGroups[0].representativeHostId, 'other');
});

test('owner config groups sibling profiles, ranks representatives and counts distinct OAuth machines without secrets', async (t) => {
  const { store } = setup(t);
  const clientId = 'Iv1.exampleApp', secondClientId = 'Iv1.secondApp', secret = 'ghp_SENSITIVE_TEST_VALUE';
  const machineGroupId = `mg_${'1'.repeat(32)}`;
  await store.saveGithubConfig('owner', { bindings: {}, oauthClientId: clientId });
  const prior = new Date(Date.now() - 65000).toISOString();
  const loginEvent = { event: 'login_succeeded', profileId: 'work', ts: prior, oauthClientId: clientId, token: secret };
  const host = (hostId, props, profiles) => store.upsertHost({ hostId, ...props, githubAuth: {
    cliAvailable: true, deviceLoginConfigured: true, deviceLoginClientId: secret, profiles,
  } });
  const known = (oauthClientId = clientId) => ({ ...profile(), oauthClientId, accessToken: secret,
    recentEvents: [loginEvent, { ...loginEvent, oauthClientId: secret }] });
  await host('pc', { machineGroupId, adapterType: 'dsh', version: '0.2.9' }, [known()]);
  await host('other', { machineGroupId, adapterType: 'copilot-cli', version: '0.2.10' }, [known()]);
  await host('copilot-newer-but-busy', { machineGroupId, adapterType: 'copilot-cli', version: '0.2.99', busy: true },
    [{ ...profile(), status: 'auth_required' }]);
  await host('copilot-older', { machineGroupId, adapterType: 'copilot-cli', version: '0.2.9' }, [known()]);
  for (let i = 0; i < 6; i++) await host(`legacy-${i}`, {}, [known()]);
  await host('local-app', {}, [known(secondClientId)]);
  await host('unattributed', {}, [known(secret)]);
  const config = async () => (await handlers.handleGetGithubConfig(request())).jsonBody;
  const before = await config();
  assert.equal(before.hosts.length, 12);
  assert.deepEqual(before.machineGroups.map((group) => [group.machineGroupId, group.hosts.length, group.representativeHostId,
    group.loginHostId, group.profiles[0].status]), [[machineGroupId, 4, 'other', 'other', 'partial_mismatch']]);
  const summary = (data, id) => data.oauthSlotSummary.clients.find((client) => client.clientId === id);
  assert.deepEqual([summary(before, clientId).machineCount, summary(before, clientId).atRisk], [7, false]);
  assert.equal(summary(before, secondClientId).machineCount, 1);
  assert.equal(before.oauthSlotSummary.unknownMachineCount, 1);
  assert.doesNotMatch(JSON.stringify(before), /SENSITIVE_TEST_VALUE|accessToken/);
  await host('legacy-6', {}, [known()]);
  const after = summary(await config(), clientId);
  assert.deepEqual([after.machineCount, after.atRisk, after.lastLoginCompletedAt], [8, true, prior]);
  assert.equal(new Set(after.recentLogins.map((source) => source.machineGroupId || source.hostId)).size, 2);
  assert.equal(github.githubDirectorySummary({ deviceLoginConfigured: true, deviceLoginClientId: clientId,
    profiles: [known()] }).deviceLoginClientId, undefined);
});

test('owner config groups hosts and active profiles without Map.groupBy on Node 20', async (t) => {
  const { store } = setup(t);
  const machineGroupId = `mg_${'6'.repeat(32)}`;
  for (const hostId of ['pc', 'other', 'legacy']) {
    await store.upsertHost({ hostId, ...(hostId === 'legacy' ? {} : { machineGroupId }),
      githubAuth: { cliAvailable: true, deviceLoginConfigured: true, profiles: [profile()] } });
  }
  const started = await handlers.handleGithubLogin(request({ profileId: 'work' }, 'owner', { machineGroupId }));
  assert.equal(started.status, 202);

  const descriptor = Object.getOwnPropertyDescriptor(Map, 'groupBy');
  try {
    Object.defineProperty(Map, 'groupBy', { configurable: true, value: undefined });
    const config = await handlers.handleGetGithubConfig(request());
    assert.equal(config.status, 200);
    assert.deepEqual(config.jsonBody.machineGroups.map((group) => ({
      machineGroupId: group.machineGroupId,
      members: group.hosts.map(({ hostId }) => hostId).sort(),
      profiles: group.profiles,
    })), [{ machineGroupId, members: ['other', 'pc'], profiles: [{ profileId: 'work', status: 'refreshing' }] }]);
  } finally {
    if (descriptor) Object.defineProperty(Map, 'groupBy', descriptor);
    else delete Map.groupBy;
  }
});

test('machine/profile mutex fences cross-instance operations and probes only online siblings after a host result', async (t) => {
  const { store: memory, messages } = setup(t);
  const machineGroupId = `mg_${'2'.repeat(32)}`, otherGroupId = `mg_${'3'.repeat(32)}`;
  const heartbeat = (hostId, more = {}) => memory.upsertHost({ hostId, machineGroupId, adapterType: 'dsh',
    githubAuth: { cliAvailable: true, deviceLoginConfigured: true, profiles: [{ ...profile(), status: 'auth_required' }] }, ...more });
  await heartbeat('pc');
  await heartbeat('other', { adapterType: 'copilot-cli' });
  await heartbeat('sibling');
  await heartbeat('separate', { machineGroupId: otherGroupId });
  const hosts = () => memory.listHosts();
  const sessionsTable = tableMock();
  const stores = [0, 1].map(() => Object.assign(Object.create(AzureStorageStore.prototype), {
    sessionsTable, _ensureInit: async () => {},
    listHosts: async () => [...await hosts(), { hostId: 'offline', machineGroupId, lastSeenAt: '2020-01-01T00:00:00Z' }],
    listAgentNodes: async () => [], getAgentNode: async () => null,
    updateGithubProfile: (...args) => memory.updateGithubProfile(...args),
  }));
  const machine = { machineGroupId }, member = { hostId: 'pc' };
  const launch = (target) => handlers.handleGithubLogin(request({ profileId: 'work' }, 'owner', target));
  resetStoreForTest(stores[0]);
  const first = launch(member);
  resetStoreForTest(stores[1]);
  const second = launch(machine);
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map((result) => result.status).sort(), [202, 409]);
  const id = results.find((result) => result.status === 202).jsonBody.operationId;
  assert.deepEqual(results.find((result) => result.status === 409).jsonBody.activeOperation.operationId, id);
  assert.deepEqual(messages.map(({ body }) => [body.type, body.hostId]), [['github.auth_start', 'other']]);
  await heartbeat('other', { adapterType: 'copilot-cli', busy: true });
  for (const action of ['refresh', 'logout']) {
    const r = await handlers.handleGithubAction(request({ profileId: 'work', action }, 'owner', member));
    assert.equal(r.jsonBody.activeOperation.representativeHostId, 'other');
  }
  const config = await handlers.handleGetGithubConfig(request());
  assert.equal(config.jsonBody.machineGroups[0].profiles[0].status, 'refreshing');
  const success = () => handlers.handleUpdateGithubOperation(opRequest(id, { status: 'succeeded', profile: profile() }, 'other'));
  assert.deepEqual((await Promise.all([success(), success()])).map((r) => r.status), [200, 200]);
  assert.deepEqual(messages.slice(1).map(({ body }) => [body.type, body.hostId]).sort(), [
    ['github.auth_probe', 'pc'], ['github.auth_probe', 'sibling'],
  ]);
  for (const { body, url } of messages.slice(1)) {
    assert.ok(new URL(url).pathname.endsWith(`/users/${encodeURIComponent(`host:${body.hostId}`)}/:send`));
  }
  assert.equal((await memory.getHost('pc')).githubAuth.profiles[0].status, 'auth_required');
  const logout = await handlers.handleGithubAction(request({ profileId: 'work', action: 'logout' }, 'owner', machine));
  assert.equal(logout.status, 202);
  assert.equal(logout.jsonBody.representativeHostId, 'pc');
  const logoutId = logout.jsonBody.operationId;
  assert.equal((await handlers.handleCancelGithubOperation(request({}, 'owner', { ...member, opId: logoutId }))).status, 202);
  assert.equal((await launch(machine)).status, 409, 'cancel delivery is not host completion');
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(logoutId, { status: 'cancelled' }))).status, 200);
  assert.equal((await launch(machine)).status, 202);
});

test('uncertain machine dispatch stays recoverable for login, refresh and logout without releasing the slot early', async (t) => {
  const { store, messages } = setup(t);
  const machineGroupId = `mg_${'5'.repeat(32)}`;
  const machine = { machineGroupId }, member = { hostId: 'other' };
  for (const hostId of ['pc', 'other']) await store.upsertHost({ hostId, machineGroupId,
    adapterType: hostId === 'pc' ? 'copilot-cli' : 'dsh', githubAuth: { deviceLoginConfigured: true, cliAvailable: true } });
  const send = globalThis.fetch;
  for (const action of ['login', 'refresh', 'logout']) {
    const launch = (target) => (action === 'login' ? handlers.handleGithubLogin : handlers.handleGithubAction)(
      request({ profileId: 'work', action }, 'owner', target));
    globalThis.fetch = async () => {
      if (action === 'refresh') return { ok: false, status: 503, text: async () => '' };
      throw new Error('transport disconnected before a response');
    };
    const uncertain = await launch(member);
    globalThis.fetch = send;
    assert.equal(uncertain.status, 503);
    assert.equal(uncertain.jsonBody.error, 'dispatch_failed');
    const { operationId: opId, expiresAt } = uncertain.jsonBody;
    assert.deepEqual(uncertain.jsonBody.activeOperation, { operationId: opId, action, status: 'pending', expiresAt,
      representativeHostId: 'pc' });
    const duplicate = await launch(machine);
    assert.equal(duplicate.status, 409);
    assert.deepEqual(duplicate.jsonBody.activeOperation, uncertain.jsonBody.activeOperation);
    if (action === 'login') {
      const lateCode = await handlers.handleUpdateGithubOperation(opRequest(opId, {
        status: 'code_ready', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device',
      }));
      assert.equal(lateCode.status, 200);
      assert.equal((await handlers.handleGetGithubOperation(request({}, 'owner', { opId }))).jsonBody.status, 'code_ready');
    }
    const cancel = (target) => handlers.handleCancelGithubOperation(request({}, 'owner', { ...target, opId }));
    globalThis.fetch = async () => { throw new Error('cancel transport disconnected'); };
    assert.equal((await cancel(machine)).status, 503);
    globalThis.fetch = send;
    const retried = await cancel(member);
    assert.equal(retried.status, 202);
    assert.equal(retried.jsonBody.awaitingHostCompletion, true);
    assert.deepEqual([messages.at(-1).body.type, messages.at(-1).body.hostId], ['github.auth_cancel', 'pc']);
    assert.equal((await launch(machine)).status, 409, 'must wait for the representative to stop, not just for delivery');
    assert.equal((await handlers.handleUpdateGithubOperation(opRequest(opId, { status: 'cancelled' }))).status, 200);
  }
  globalThis.fetch = async () => ({ ok: false, status: 403, text: async () => '' });
  const rejected = await handlers.handleGithubLogin(request({ profileId: 'work' }, 'owner', machine));
  assert.equal(rejected.status, 503);
  assert.equal(rejected.jsonBody.activeOperation, undefined, 'a definitive rejection must not leave the slot occupied');
  globalThis.fetch = send;
  assert.equal((await handlers.handleGithubLogin(request({ profileId: 'work' }, 'owner', machine))).status, 202);
});

test('a session-bound legacy caller keeps its host identity when a sibling handles login', async (t) => {
  const { store, messages } = setup(t);
  const machineGroupId = `mg_${'4'.repeat(32)}`;
  for (const [hostId, adapterType] of [['pc', 'dsh'], ['other', 'copilot-cli']]) {
    await store.upsertHost({ hostId, adapterType, machineGroupId, githubAuth: { deviceLoginConfigured: true, cliAvailable: true } });
  }
  await store.createSession({ sessionId: 'mine', hostId: 'pc', memberId: 'owner' });
  const started = await handlers.handleGithubLogin(request({ sessionId: 'mine', profileId: 'work', repo: 'octocat/repo' },
    'owner', { hostId: 'pc' }));
  const opId = started.jsonBody.operationId;
  assert.equal(started.jsonBody.representativeHostId, 'other');
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(opId, { status: 'succeeded', profile: profile() }, 'pc'))).status, 404);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(opId, { status: 'succeeded', profile: profile() }, 'other'))).status, 200);
  const polled = await handlers.handleGetGithubOperation(request({}, 'owner', { opId }));
  assert.deepEqual([polled.jsonBody.hostId, polled.jsonBody.representativeHostId, polled.jsonBody.status], ['pc', 'other', 'succeeded']);
  const [snapshot] = (await store.getSession('mine')).githubAuthStatuses;
  assert.deepEqual([snapshot.hostId, snapshot.payload.status], ['pc', 'authenticated']);
  assert.ok(messages.some(({ body }) => body.type === 'github.auth_probe' && body.hostId === 'pc'));
  assert.equal((await store.getHost('pc')).githubAuth.profiles.length, 0, 'only a sibling probe can update sibling inventory');
});

function projectionStores(memory) {
  const sessionsTable = tableMock(), hostsTable = tableMock();
  const azure = () => Object.assign(Object.create(AzureStorageStore.prototype), {
    sessionsTable, hostsTable, _ensureInit: async () => {},
    getAgentNode: async () => null, async listHosts() { return [await this.getHost('pc')].filter(Boolean); },
  });
  return [['memory', memory, memory], ['azure', azure(), azure()]];
}

test('a delayed success projector cannot reclaim a lease after newer auth_required', { timeout: 5000 }, async (t) => {
  const { store: memory, messages } = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const [sessionId, store, peer] of projectionStores(memory)) {
    resetStoreForTest(store);
    await store.createSession({ sessionId, hostId: 'pc', memberId: 'owner' });
    const target = { sessionId, profileId: 'work', repo: 'acme/repo' };
    const report = () => handlers.handleGithubStatus(hostRequest({ ...target, status: 'auth_required' }));
    const id = (await start(store, target)).jsonBody.operationId;
    assert.equal((await report()).status, 200);
    const reached = deferred(), release = deferred();
    const claim = store.claimGithubStatus;
    store.claimGithubStatus = async function (payload, options) {
      if (payload.status === 'authenticated') {
        store.claimGithubStatus = claim;
        reached.resolve();
        await release.promise;
      }
      return claim.call(this, payload, options);
    };
    const update = () => handlers.handleUpdateGithubOperation(opRequest(id, { status: 'succeeded', profile: profile() }));
    const delayed = update();
    try {
      await Promise.race([reached.promise, delayed.then(() => assert.fail('projection did not reach the lease claim'))]);
      resetStoreForTest(peer);
      const poll = await handlers.handleGetGithubOperation(request({}, 'owner', { opId: id }));
      assert.equal(poll.jsonBody.status, 'succeeded');
      assert.equal((await peer.getSession(sessionId)).githubAuthStatuses[0].payload.status, 'authenticated');
      assert.deepEqual((await report()).jsonBody, { ok: true, deduped: false });
      const loss = messages.at(-1).body, sent = messages.length;
      release.resolve();
      assert.equal((await delayed).status, 200);
      assert.deepEqual((await peer.getSession(sessionId)).githubAuthStatuses, [loss]);
      assert.equal(messages.length, sent, `${sessionId}: stale success must not broadcast`);
      assert.deepEqual((await report()).jsonBody, { ok: true, deduped: true });

      const next = (await start(peer, target)).jsonBody.operationId;
      assert.equal((await handlers.handleUpdateGithubOperation(opRequest(next,
        { status: 'succeeded', profile: profile() }))).status, 200);
      assert.equal((await peer.getSession(sessionId)).githubAuthStatuses[0].payload.status, 'authenticated');
    } finally {
      release.resolve();
      await delayed;
      store.claimGithubStatus = claim;
    }
  }
});

test('success projection settles only a permanently superseded lease after claim', { timeout: 5000 }, async (t) => {
  const { store: memory, messages } = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const [label, store, peer] of projectionStores(memory)) {
    for (const phase of ['snapshot', 'inventory', 'expired']) {
      resetStoreForTest(store);
      const sessionId = `${label}-${phase}`;
      const target = { sessionId, profileId: 'work', repo: 'acme/repo' };
      await store.createSession({ sessionId, hostId: 'pc', memberId: 'owner' });
      await store.upsertHost({ hostId: 'pc', githubAuth: {
        deviceLoginConfigured: true, profiles: [{ ...profile(), status: 'auth_required', login: '' }],
      } });
      const started = await start(store, target);
      assert.equal(started.status, 202);
      const opId = started.jsonBody.operationId;
      const reached = deferred(), release = deferred();
      const mutate = store.mutateSession, updateProfile = store.updateGithubProfile;
      const pause = async () => { reached.resolve(); await release.promise; };
      if (phase === 'inventory') {
        store.updateGithubProfile = async function (...args) {
          await pause();
          return updateProfile.apply(this, args);
        };
      } else {
        store.mutateSession = function (id, mutator, options) {
          store.mutateSession = mutate;
          return mutate.call(this, id, async (current) => {
            const outcome = await mutator(current);
            await pause();
            return outcome;
          }, options);
        };
      }
      const delayed = handlers.handleUpdateGithubOperation(opRequest(opId, { status: 'succeeded', profile: profile() }));
      try {
        await Promise.race([reached.promise, delayed.then(() => assert.fail('projection did not reach the post-claim pause'))]);
        resetStoreForTest(peer);
        if (phase === 'expired') {
          t.mock.timers.tick(10001);
        } else {
          const reversal = await handlers.handleGithubStatus(hostRequest({ ...target, status: 'auth_required' }));
          assert.deepEqual(reversal.jsonBody, { ok: true, deduped: false });
        }
        const sent = messages.length;
        release.resolve();
        assert.equal((await delayed).status, 200);
        const record = await peer.getGithubOperation(opId);
        assert.equal(record.state.status, 'succeeded');
        assert.equal(record.successProjectionPending, phase === 'expired', `${sessionId}: projection pending`);
        assert.equal((await peer.getHost('pc')).githubAuth.profiles[0].status, 'auth_required', `${sessionId}: host inventory`);
        assert.equal(messages.length, sent, `${sessionId}: no stale success broadcast`);
        if (phase === 'expired') {
          const poll = await handlers.handleGetGithubOperation(request({}, 'owner', { opId }));
          assert.equal(poll.jsonBody.status, 'succeeded');
          assert.equal((await peer.getSession(sessionId)).githubAuthStatuses[0].payload.status, 'authenticated');
          assert.equal((await peer.getGithubOperation(opId)).successProjectionPending, false);
        } else {
          assert.deepEqual((await peer.getSession(sessionId)).githubAuthStatuses, [messages.at(-1).body]);
          const replacement = await start(peer, target);
          assert.equal(replacement.status, 202, 'replacement login needs no old-operation retry to unlock');
          await handlers.handleCancelGithubOperation(request({}, 'owner', { hostId: 'pc', opId: replacement.jsonBody.operationId }));
        }
      } finally {
        release.resolve();
        await delayed;
        store.mutateSession = mutate;
        store.updateGithubProfile = updateProfile;
      }
    }
  }
});

test('superseded reports cannot commit a snapshot, broadcast, or release the replacement lease', { timeout: 5000 }, async (t) => {
  const { store: memory, messages } = setup(t);
  await memory.upsertHost({ hostId: 'pc' });
  const table = tableMock();
  const azure = () => Object.assign(Object.create(AzureStorageStore.prototype), {
    sessionsTable: table, _ensureInit: async () => {},
    getAgentNode: async () => null, listHosts: () => memory.listHosts(),
  });
  for (const [label, store, replacement] of [['memory', memory, memory], ['Azure', azure(), azure()]]) {
    for (const phase of ['before commit', 'before broadcast']) {
      const sessionId = `${label}-${phase.replace(' ', '-')}`;
      await store.createSession({ sessionId, hostId: 'pc', memberId: 'owner' });
      const mutate = store.mutateSession;
      const oldReady = deferred(), resumeOld = deferred();
      let pause = true;
      store.mutateSession = async function (id, mutator, options) {
        const result = await mutate.call(this, id, async (current) => {
          const outcome = await mutator(current);
          if (phase === 'before commit' && pause && outcome.patch?.githubAuthStatuses?.at(-1)?.payload.status === 'auth_required') {
            pause = false;
            oldReady.resolve();
            await resumeOld.promise;
          }
          return outcome;
        }, options);
        if (phase === 'before broadcast' && pause && result.session?.githubAuthStatuses?.at(-1)?.payload.status === 'auth_required') {
          pause = false;
          oldReady.resolve();
          await resumeOld.promise;
        }
        return result;
      };
      const report = (status) => handlers.handleGithubStatus(hostRequest({
        sessionId, profileId: 'work', repo: 'acme/repo', status, login: 'octocat',
      }));
      resetStoreForTest(store);
      const old = report('auth_required');
      try {
        await oldReady.promise;
        resetStoreForTest(replacement);
        const count = messages.length;
        assert.deepEqual((await report('authenticated')).jsonBody, { ok: true, deduped: false });
        resumeOld.resolve();
        await old;
        const sent = messages.slice(count).map(({ body }) => body);
        assert.deepEqual(sent.map((entry) => entry.payload.status), ['authenticated'], `${label} ${phase}`);
        assert.deepEqual((await store.getSession(sessionId)).githubAuthStatuses, sent);
        assert.deepEqual((await report('authenticated')).jsonBody, { ok: true, deduped: true });
      } finally {
        resumeOld.resolve();
        await old;
        store.mutateSession = mutate;
      }
    }
  }
});

test('Azure config patches preserve both fields when two tabs write concurrently', async () => {
  const sessionsTable = tableMock();
  const [first, second] = [0, 1].map(() =>
    Object.assign(Object.create(AzureStorageStore.prototype), { sessionsTable, _ensureInit: async () => {} }));
  const bindings = { 'example/*': { profileId: 'work' } };
  const oauthClientId = 'Iv1.exampleApp';
  await Promise.all([first.patchGithubConfig('owner', { bindings }), second.patchGithubConfig('owner', { oauthClientId })]);
  assert.deepEqual(await first.getGithubConfig('owner'), { bindings, oauthClientId });
  await Promise.all([first.patchGithubConfig('owner', { oauthClientId: '' }), second.patchGithubConfig('owner', { bindings: {} })]);
  assert.deepEqual(await second.getGithubConfig('owner'), { bindings: {} });
});

test('one-click personal binding preserves a concurrently added explicit wildcard after an ETag conflict', async (t) => {
  const { store: memory } = setup(t);
  await memory.upsertHost({ hostId: 'pc', githubAuth: { cliAvailable: true, profiles: [profile()] } });
  const sessionsTable = tableMock();
  const azure = Object.assign(Object.create(AzureStorageStore.prototype), {
    sessionsTable, _ensureInit: async () => {}, getAgentNode: async () => null, listHosts: () => memory.listHosts(),
  });
  resetStoreForTest(azure);
  const explicit = { bindings: { 'octocat/*': { profileId: 'manual' } }, oauthClientId: 'Iv1.exampleApp' };
  const create = sessionsTable.createEntity;
  sessionsTable.createEntity = async (entity) => {
    sessionsTable.createEntity = create;
    await azure.saveGithubConfig('owner', explicit);
    return create(entity);
  };
  const add = () => handlers.handleAddGithubPersonalBinding(
    request({ repo: 'octocat/*', profileId: 'work' }, 'owner', { hostId: 'pc' }),
  );
  assert.equal((await add()).status, 409);
  assert.deepEqual(await azure.getGithubConfig('owner'), explicit);
  await azure.patchGithubConfig('owner', { bindings: {} });
  assert.equal((await add()).status, 200);
  assert.deepEqual((await azure.getGithubConfig('owner')).bindings, { 'octocat/*': { profileId: 'work', personal: true } });
  const row = await sessionsTable.getEntity('github_config', 'owner');
  assert.deepEqual(github.sanitizeGithubConfig(JSON.parse(row.payloadJson)).bindings, {},
    'a legacy reader that ignores the separate guarded map sees no wildcard');
});

test('Azure ignores an invalid stored Client ID and can replace it without losing bindings', async () => {
  const sessionsTable = tableMock();
  const store = Object.assign(Object.create(AzureStorageStore.prototype), { sessionsTable, _ensureInit: async () => {} });
  const bindings = { 'example/*': { profileId: 'work' } };
  await sessionsTable.createEntity({
    partitionKey: 'github_config', rowKey: 'owner', payloadJson: JSON.stringify({ bindings, oauthClientId: 'invalid/id' }),
  });
  assert.deepEqual(await store.getGithubConfig('owner'), { bindings });
  const oauthClientId = 'Iv1.exampleApp';
  assert.deepEqual(await store.patchGithubConfig('owner', { oauthClientId }), { bindings, oauthClientId });
});

test('Azure storage operations and status dedup use ETags across instances, not process maps', async (t) => {
  setup(t);
  const table = tableMock();
  const stores = [0, 1].map(() => Object.assign(Object.create(AzureStorageStore.prototype), { sessionsTable: table, _ensureInit: async () => {} }));
  const record = { hostId: 'pc', profileId: 'work', action: 'login', memberId: 'owner',
    expiresAt: new Date(Date.now() + 60000).toISOString(), state: { status: 'pending' } };
  const created = await Promise.all(stores.map((s, i) => s.createGithubOperation({ ...record, operationId: `00000000-0000-0000-0000-00000000000${i}` })));
  assert.equal(created.filter(Boolean).length, 1);
  const id = created.find(Boolean).operationId;
  const updated = await Promise.all(stores.map((s) => s.updateGithubOperation(id, (r) => {
    if (r.state.status !== 'pending') return null;
    return { ...r, state: { status: 'cancelled' } };
  })));
  assert.equal(updated.filter(Boolean).length, 1);
  const required = { hostId: 'pc', sessionId: 'mine', profileId: 'work', repo: 'acme/repo', status: 'auth_required' };
  const authenticated = { ...required, status: 'authenticated', login: 'octocat' };
  const claims = await Promise.all(stores.map((s) => s.claimGithubStatus(required)));
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(await stores[0].finishGithubStatus(claims.find(Boolean), true), true);
  assert.equal(await stores[1].claimGithubStatus(required), null);
  const recovery = await stores[1].claimGithubStatus(authenticated);
  assert.ok(recovery);
  assert.equal(await stores[0].finishGithubStatus(recovery, true), true);
  assert.equal(await stores[1].claimGithubStatus(authenticated), null);
  const reversal = await stores[0].claimGithubStatus(required);
  assert.ok(reversal);
  assert.equal(await stores[1].finishGithubStatus(recovery, false), false);
  assert.equal(await stores[1].claimGithubStatus(required), null);
  await stores[0].finishGithubStatus(reversal, false);
  assert.ok(await stores[1].claimGithubStatus(required));
  await stores[0].saveGithubConfig('owner', { bindings: { 'acme/*': { profileId: 'work' } } });
  assert.deepEqual(await stores[1].getGithubConfig('owner'), { bindings: { 'acme/*': { profileId: 'work' } } });
  const replacement = { ...record, operationId: '10000000-0000-0000-0000-000000000001' };
  assert.ok(await stores[1].createGithubOperation(replacement));
  assert.equal((await stores[0].getGithubOperation(id)).state.status, 'cancelled');
  table.getEntity = async () => { throw { statusCode: 503 }; };
  await assert.rejects(stores[0].getGithubOperation(id), (e) => e.statusCode === 503);
  await assert.rejects(stores[0].claimGithubStatus(required), (e) => e.statusCode === 503);
  await assert.rejects(stores[0].getGithubConfig('owner'), (e) => e.statusCode === 503);
});

test('Azure rejects a snapshot if the lease changes after its ETag was read', async (t) => {
  const { store: memory, messages } = setup(t);
  await memory.upsertHost({ hostId: 'pc' });
  const sessionsTable = tableMock();
  const [store, peer] = [0, 1].map(() => Object.assign(Object.create(AzureStorageStore.prototype), {
    sessionsTable, _ensureInit: async () => {},
    getAgentNode: async () => null, listHosts: () => memory.listHosts(),
  }));
  resetStoreForTest(store);
  await store.createSession({ sessionId: 'mine', hostId: 'pc', memberId: 'owner' });
  const required = { hostId: 'pc', sessionId: 'mine', profileId: 'work', repo: 'acme/repo', status: 'auth_required' };
  const authenticated = { ...required, status: 'authenticated', login: 'octocat' };
  let replacement;
  const commit = sessionsTable.submitTransaction;
  sessionsTable.submitTransaction = async (actions) => {
    if (!replacement) replacement = await peer.claimGithubStatus(authenticated);
    return commit(actions);
  };
  assert.deepEqual((await handlers.handleGithubStatus(hostRequest(required))).jsonBody, { ok: true, deduped: true });
  assert.ok(replacement);
  assert.equal((await store.getSession('mine')).githubAuthStatuses, undefined);
  assert.deepEqual(messages, []);
  assert.equal(await peer.claimGithubStatus(authenticated), null);
});

test('cli_upgrade_required status, sanitized cliVersion and gh_upgrade_required probe round-trip and clear on success', async (t) => {
  const { store } = setup(t);
  const sanitized = github.sanitizeGithubAuth({
    cliAvailable: true,
    cliUpgradeRequired: true,
    cliVersion: '2.71.2',
    checkedAt: '2026-12-15T12:00:00.000Z',
    profiles: [{ profileId: 'work', status: 'error', host: 'github.com', checkedAt: '2026-12-15T12:00:00.000Z' }],
  });
  assert.equal(sanitized.cliUpgradeRequired, true);
  assert.equal(sanitized.cliVersion, '2.71.2');
  const invalidVer = github.sanitizeGithubAuth({
    cliAvailable: true,
    cliUpgradeRequired: true,
    cliVersion: '2.71.2; rm -rf /',
    checkedAt: '2026-12-15T12:00:00.000Z',
    profiles: [],
  });
  assert.equal(invalidVer.cliUpgradeRequired, true);
  assert.equal(invalidVer.cliVersion, undefined);
  const healthyVer = github.sanitizeGithubAuth({
    cliAvailable: true,
    cliVersion: '2.103.3',
    checkedAt: '2026-12-15T12:00:00.000Z',
    profiles: [],
  });
  assert.equal(healthyVer.cliUpgradeRequired, undefined);
  assert.equal(healthyVer.cliVersion, undefined);

  const hbRes = await handleHostHeartbeat(hostRequest({
    githubAuth: {
      cliAvailable: true, cliUpgradeRequired: true, cliVersion: '2.71.2',
      deviceLoginConfigured: true, checkedAt: '2026-12-15T12:00:00.000Z',
      profiles: [{ profileId: 'work', status: 'error', host: 'github.com', checkedAt: '2026-12-15T12:00:00.000Z' }],
    },
    controlPlane: { probes: { githubApi: { ok: false, reason: 'gh_upgrade_required' } } },
  }));
  assert.equal(hbRes.status, 200);
  const hb = await store.getHost('pc');
  assert.equal(hb.githubAuth.cliUpgradeRequired, true);
  assert.equal(hb.githubAuth.cliVersion, '2.71.2');
  assert.deepEqual(hb.controlPlane.probes.githubApi, { ok: false, reason: 'gh_upgrade_required' });

  const opId = (await start(store)).jsonBody.operationId;
  const upd = await handlers.handleUpdateGithubOperation(opRequest(opId, { status: 'cli_upgrade_required' }));
  assert.equal(upd.status, 200);
  const polled = await handlers.handleGetGithubOperation(request({}, 'owner', { opId }));
  assert.equal(polled.jsonBody.status, 'failed');
  assert.equal(polled.jsonBody.error, 'cli_upgrade_required');

  // Logout (status: auth_required) must preserve cliUpgradeRequired/cliVersion until gh is actually upgraded
  const logoutOp = (await handlers.handleGithubAction(request({ profileId: 'work', action: 'logout' }, 'owner', { hostId: 'pc' }))).jsonBody.operationId;
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(logoutOp, {
    status: 'succeeded', profile: { profileId: 'work', status: 'auth_required', login: '', host: 'github.com', checkedAt: '2026-12-15T12:02:00.000Z' },
  }))).status, 200);
  const afterLogout = await store.getHost('pc');
  assert.equal(afterLogout.githubAuth.cliUpgradeRequired, true);
  assert.equal(afterLogout.githubAuth.cliVersion, '2.71.2');

  // Once gh is upgraded and a subsequent operation succeeds, stale upgrade metadata clears
  const op2 = (await start(store)).jsonBody.operationId;
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(op2, {
    status: 'succeeded', profile: { ...profile(), checkedAt: '2026-12-15T12:05:00.000Z' },
  }))).status, 200);
  const after = await store.getHost('pc');
  assert.equal(after.githubAuth.cliUpgradeRequired, undefined);
  assert.equal(after.githubAuth.cliVersion, undefined);

  // probeTimedOut allowlists cleanly and clears when an authenticated profile projects
  const hbTimedOut = await handleHostHeartbeat(hostRequest({
    githubAuth: {
      cliAvailable: true, probeTimedOut: true, deviceLoginConfigured: true,
      checkedAt: '2026-12-15T12:10:00.000Z',
      profiles: [{ profileId: 'work', status: 'error', host: 'github.com', checkedAt: '2026-12-15T12:10:00.000Z' }],
    },
  }));
  assert.equal(hbTimedOut.status, 200);
  assert.equal((await store.getHost('pc')).githubAuth.probeTimedOut, true);
  const op3 = (await start(store)).jsonBody.operationId;
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(op3, {
    status: 'succeeded', profile: { ...profile(), checkedAt: '2026-12-15T12:12:00.000Z' },
  }))).status, 200);
  assert.equal((await store.getHost('pc')).githubAuth.probeTimedOut, undefined);
});

test('Azure heartbeat round-trips sanitized GitHub metadata and preserves it when omitted', async (t) => {
  setup(t);
  const table = tableMock();
  const store = Object.assign(Object.create(AzureStorageStore.prototype), { hostsTable: table, _ensureInit: async () => {} });
  const saved = await store.upsertHost({ hostId: 'pc', githubAuth: { cliAvailable: true, profiles: [{ ...profile(), token: 'SECRET' }] } });
  assert.doesNotMatch(JSON.stringify(saved), /SECRET|token/);
  const next = await store.upsertHost({ hostId: 'pc' });
  assert.deepEqual(next.githubAuth, saved.githubAuth);
  table.getEntity = async () => { throw { statusCode: 503 }; };
  await assert.rejects(store.upsertHost({ hostId: 'pc' }), (e) => e.statusCode === 503);
});

test('OAuth lifecycle fields survive host heartbeat and owner API without credentials', async (t) => {
  const { store } = setup(t);
  const lastRefreshedAt = '2026-12-17T00:00:00.000Z';
  const tokenExpiresAt = '2026-12-17T08:00:00.000Z';
  const legacy = profile('legacy');
  await handleHostHeartbeat(hostRequest({ githubAuth: { cliAvailable: true, profiles: [
    { ...profile(), refreshable: true, lastRefreshedAt, tokenExpiresAt,
      access_token: 'SECRET', refresh_token: 'SECRET', refreshToken: 'SECRET', clientId: 'PRIVATE' },
    { ...legacy, refreshable: 'SECRET', tokenExpiresAt: 'SECRET', lastRefreshedAt: {} },
  ] } }));
  const [host] = await store.listHosts();
  const view = mergeAgentWithHeartbeat(null, host, Date.now(), { role: 'owner' }).githubAuth;
  assert.equal(view.profiles[0].refreshable, true);
  assert.equal(view.profiles[0].lastRefreshedAt, lastRefreshedAt);
  assert.equal(view.profiles[0].tokenExpiresAt, tokenExpiresAt);
  assert.deepEqual(view.profiles[1], github.sanitizeGithubAuth({ profiles: [legacy] }).profiles[0]);
  assert.doesNotMatch(JSON.stringify(view), /SECRET|PRIVATE|access_token|refresh_token|refreshToken|clientId/);
});

test('success patches inventory using ETags without resetting heartbeat/liveness and ignores older profile state', async (t) => {
  setup(t);
  const table = tableMock();
  const store = Object.assign(Object.create(AzureStorageStore.prototype), { hostsTable: table, _ensureInit: async () => {} });
  const time = new Date(Date.now() - 10000).toISOString();
  const host = { hostId: 'pc', models: ['model'], activeTurnsCount: 3, busy: true,
    lastSeenAt: time, githubAuth: { cliAvailable: true, checkedAt: time, profiles: [{ ...profile(), checkedAt: time }] } };
  await table.upsertEntity({ partitionKey: 'host', rowKey: 'pc', payloadJson: JSON.stringify(host), lastSeenAt: time });
  const originalUpdate = table.updateEntity;
  let concurrent = true;
  table.updateEntity = async (...args) => {
    if (concurrent) {
      concurrent = false;
      const current = await table.getEntity('host', 'pc');
      const next = JSON.parse(current.payloadJson);
      next.activeTurnsCount = 4;
      next.models = ['new-model'];
      await table.upsertEntity({ ...current, payloadJson: JSON.stringify(next) });
    }
    return originalUpdate(...args);
  };
  assert.equal(await store.updateGithubProfile('pc', profile()), true);
  let next = JSON.parse((await table.getEntity('host', 'pc')).payloadJson);
  assert.equal(next.activeTurnsCount, 4);
  assert.deepEqual(next.models, ['new-model']);
  assert.equal(next.lastSeenAt, time);
  assert.equal(await store.updateGithubProfile('pc', { ...profile(), status: 'auth_required', checkedAt: time }), false);
  assert.equal(await store.updateGithubProfile('pc', { ...profile(), status: 'auth_required', checkedAt: null }), false);
  next = JSON.parse((await table.getEntity('host', 'pc')).payloadJson);
  assert.equal(next.githubAuth.profiles[0].status, 'authenticated');
});

test('directory inventory remains owner-only and yields to live ledgers under the UTF-8 budget', async (t) => {
  const { store } = setup(t);
  for (let i = 0; i < 20; i++) {
    await store.saveAgentNode({ agentId: `pc-${i}`, allowedMembers: ['*'] });
    const profiles = Array.from({ length: 16 }, (_, j) => {
      const current = profile(`p${j}`);
      return { ...current, lastReason: 'github_unauthorized', lastTransitionAt: current.checkedAt, consecutiveFailures: 1,
        recentEvents: Array.from({ length: 10 }, () => ({
          ts: current.checkedAt, event: 'probe_transition', reason: 'github_unauthorized', profileId: current.profileId, httpStatus: 401,
        })) };
    });
    await store.upsertHost({ hostId: `pc-${i}`, githubAuth: { cliAvailable: true, profiles } });
  }
  const room = await store.createSession({ memberId: 'owner', hostId: 'pc-0', kind: 'room', participants: ['pc-0'] });
  await store.createWorkOrder(room.sessionId, { workOrderId: 'active', status: 'running', title: 'Active',
    ownerKind: 'super_master', nodes: {}, configSnapshot: {} });
  const ownerDirectory = await handleSuperMasterDirectory(request());
  assert.equal(ownerDirectory.status, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(ownerDirectory.jsonBody)) <= 16 * 1024);
  assert.doesNotMatch(JSON.stringify(ownerDirectory.jsonBody), /recentEvents/);
  assert.ok(ownerDirectory.jsonBody.activeWorkOrders.some((w) => w.workOrderId === 'active'));
  const familyDirectory = await handleSuperMasterDirectory(request({}, 'family'));
  assert.ok(familyDirectory.jsonBody.agents.every((a) => !Object.hasOwn(a, 'githubAuth')));
});

test('dispatch failures are durable and do not relay transport secrets; revoked owners cannot update/status', async (t) => {
  const { store } = setup(t);
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => 'Bearer SECRET' });
  const failed = await start(store);
  assert.equal(failed.status, 503);
  const state = await store.getGithubOperation(failed.jsonBody.operationId);
  assert.equal(state.state.status, 'failed');
  assert.doesNotMatch(JSON.stringify(state), /SECRET|Bearer/);
  globalThis.fetch = async () => ({ ok: true, status: 202 });
  const id = (await start(store)).jsonBody.operationId;
  store.sessions.set('mine', { sessionId: 'mine', hostId: 'pc', memberId: 'owner' });
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'family', allowedHosts: ['*'] }]);
  assert.equal((await handlers.handleUpdateGithubOperation(opRequest(id, { status: 'succeeded', profile: profile() }))).status, 404);
  assert.equal((await handlers.handleGithubStatus(hostRequest({ sessionId: 'mine', profileId: 'work', repo: 'acme/repo', status: 'auth_required' }))).status, 404);
});

test('409 profile_busy returns safe retry metadata for same owner only and allows retry after expiry (MemoryStore + AzureStorageStore)', async (t) => {
  const { store: memStore } = setup(t);
  const azureTable = tableMock();
  const hostsTable = tableMock();
  const azureStore = Object.assign(Object.create(AzureStorageStore.prototype), {
    sessionsTable: azureTable,
    hostsTable,
    _ensureInit: async () => {},
    getAgentNode: async () => null,
    listHosts: async () => [{
      hostId: 'pc',
      lastSeenAt: new Date().toISOString(),
      githubAuth: { deviceLoginConfigured: true },
    }],
    getGithubConfig: async () => ({ bindings: {} }),
  });

  for (const [label, store] of [['MemoryStore', memStore], ['AzureStorageStore', azureStore]]) {
    resetStoreForTest(store);
    if (label === 'MemoryStore') {
      await store.upsertHost({ hostId: 'pc', githubAuth: { deviceLoginConfigured: true } });
    }
    const started = await handlers.handleGithubLogin(request({ profileId: 'work' }, 'owner', { hostId: 'pc' }));
    assert.equal(started.status, 202, `${label}: initial start`);
    const opId = started.jsonBody.operationId;
    const expiresAt = started.jsonBody.expiresAt;

    // Transition active operation to code_ready with userCode to ensure 409 never leaks device codes or memberId.
    const codeRes = await handlers.handleUpdateGithubOperation(opRequest(opId, {
      status: 'code_ready',
      verificationUri: 'https://github.com/login/device',
      userCode: 'WXYZ-9876',
      deviceCode: 'SECRET_CODE',
    }));
    assert.equal(codeRes.status, 200, `${label}: code_ready update`);

    // Same owner gets 409 with expiresAt, retryAfterSec, Retry-After header, and safe activeOperation.
    const busySame = await handlers.handleGithubLogin(request({ profileId: 'work' }, 'owner', { hostId: 'pc' }));
    assert.equal(busySame.status, 409, `${label}: same owner conflict`);
    assert.equal(busySame.jsonBody.error, 'profile_busy');
    assert.equal(busySame.jsonBody.expiresAt, expiresAt);
    assert.ok(Number.isInteger(busySame.jsonBody.retryAfterSec) && busySame.jsonBody.retryAfterSec >= 1);
    assert.equal(busySame.headers['Retry-After'], String(busySame.jsonBody.retryAfterSec));
    assert.deepEqual(busySame.jsonBody.activeOperation, {
      operationId: opId,
      action: 'login',
      status: 'code_ready',
      expiresAt,
    });
    assert.doesNotMatch(JSON.stringify(busySame.jsonBody), /WXYZ-9876|SECRET_CODE|memberId/);

    // Different owner gets minimal 409 without leaking any activeOperation or timing metadata.
    const busyOther = await handlers.handleGithubLogin(request({ profileId: 'work' }, 'owner2', { hostId: 'pc' }));
    assert.equal(busyOther.status, 409, `${label}: cross-owner conflict`);
    assert.deepEqual(busyOther.jsonBody, { error: 'profile_busy' });
    assert.equal(busyOther.headers['Retry-After'], undefined);

    // Once the lock expires, getActiveGithubOperation returns null and a new operation succeeds.
    await store.updateGithubOperation(opId, (current) => ({
      ...current,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    }));
    assert.equal(await store.getActiveGithubOperation('pc', 'work'), null, `${label}: expired lock is inactive`);
    const restarted = await handlers.handleGithubLogin(request({ profileId: 'work' }, 'owner', { hostId: 'pc' }));
    assert.equal(restarted.status, 202, `${label}: restart after expiry`);
    assert.notEqual(restarted.jsonBody.operationId, opId);
  }
});
