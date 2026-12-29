import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate as nextTick, setTimeout as delay } from 'node:timers/promises';
import {
  validateGitHubProfileId, resolveGitHubProfile, githubChildEnvironment, probeGitHubAuth,
  parseGitHubDeviceCode, hasPossibleGitHubRepoBinding, resolveGitHubProfileForRepo, annotateGitHubPrompt, createGitHubAuthController,
  launchGitHubProcess, resolveGhExecutable,
} from '../../shared/githubAuth.mjs';
import { authorizeGitHubDevice, refreshGitHubAccessToken } from '../../shared/githubDeviceFlow.mjs';
import { githubTokenMetadata } from '../../shared/githubAuthEvents.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { clearToolchainsCache, getCachedHostToolchains } from '../../shared/toolchains.mjs';
import { createCopilotRunner } from '../src/runner.mjs';

const operationId = '11111111-2222-3333-4444-555555555555';
const summary = (login = 'example-owner') => JSON.stringify({ hosts: { 'github.com': login
  ? [{ active: true, state: 'success', login, oauth_token: 'PRIVATE_TOKEN', token: 'SECRET' }] : [] } });
const appEnv = { HUB_GITHUB_OAUTH_CLIENT_ID: 'fixture_app' };
const deviceCode = { device_code: '1'.repeat(40), verification_uri: 'https://github.com/login/device',
  user_code: 'ABCD-1234', expires_in: 900, interval: 5 };
const response = (body) => ({ ok: true, json: async () => body });
const fixtureToken = 'TEST_CREDENTIAL_MATERIAL_12345';
const refreshToken = 'TEST_ORIGINAL_REFRESH_MATERIAL';
const rotatedRefreshToken = 'TEST_ROTATED_REFRESH_MATERIAL';
const rotatedToken = 'TEST_ROTATED_ACCESS_MATERIAL';
const rotatedResult = {
  access_token: rotatedToken, token_type: 'bearer', refresh_token: rotatedRefreshToken,
  expires_in: 28800, refresh_token_expires_in: 15897600,
};
const unauthorized = (state = 'error') => JSON.stringify({ hosts: { 'github.com': [
  { login: 'example-owner', active: true, state, error: 'HTTP 401: Bad credentials' },
] } });
const eventFile = (dir) => path.join(dir, 'auth-events.jsonl');
const readEvents = (dir) => fs.readFileSync(eventFile(dir), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const fingerprint = (token) => createHash('sha256').update(token).digest('hex').slice(0, 8);
const fixtureHostYaml = (token) => `github.com:\n  user: example-owner\n  oauth_token: ${token}\n`;

function fixtureDeviceFetch(result = { access_token: fixtureToken, token_type: 'bearer' }, clientId = appEnv.HUB_GITHUB_OAUTH_CLIENT_ID) {
  return async (url, init) => {
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    if (url === 'https://github.com/login/device/code') {
      assert.equal(init.body.get('client_id'), clientId);
      assert.equal(init.body.get('scope'), 'repo workflow');
      return response(deviceCode);
    }
    if (url === 'https://github.com/login/oauth/access_token') {
      assert.equal(init.body.get('client_id'), clientId);
      assert.equal(init.body.get('device_code'), deviceCode.device_code);
      return response(result);
    }
    assert.equal(url, 'https://api.github.com/user');
    assert.equal(init.headers.Authorization, `Bearer ${fixtureToken}`);
    return response({ login: 'example-owner' });
  };
}
function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-github-test-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  return homeDir;
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) await delay(25);
  assert.ok(predicate(), message);
}

async function oauthFixture(t, { expiresIn = 28800, refreshTokenExpiresIn = 15897600 } = {}) {
  const homeDir = fixture(t), reports = [], profileId = 'example-owner';
  const controller = createGitHubAuthController({
    homeDir, env: {}, emit: (state) => reports.push(state), execute: async () => summary(),
    deviceFetch: fixtureDeviceFetch({
      access_token: fixtureToken, token_type: 'bearer', refresh_token: refreshToken,
      expires_in: 28800, refresh_token_expires_in: refreshTokenExpiresIn,
    }),
    deviceWait: async () => {},
    refreshFetch: async () => assert.fail('fixture login must not refresh'),
  });
  try {
    await controller.startDeviceCodeLogin({ operationId, profileId, clientId: ' fixture_app ' });
    assert.equal(reports.at(-1).status, 'succeeded');
  } finally { controller.dispose(); }
  const { configDir } = resolveGitHubProfile(profileId, { homeDir, env: {} });
  const stateFile = path.join(configDir, 'oauth-state.json');
  const hostsFile = path.join(configDir, 'hosts.yml');
  const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const readToken = () => JSON.parse(fs.readFileSync(hostsFile, 'utf8'))['github.com'].oauth_token;
  if (expiresIn !== 28800) {
    fs.writeFileSync(stateFile, JSON.stringify({
      ...readState(), accessTokenExpiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    }));
  }
  return { homeDir, configDir, profileId, stateFile, hostsFile, readState, readToken,
    probe: { homeDir, env: {}, profileIds: [profileId], explicitOnly: true, force: true, cache: {} } };
}

test('Device Flow preserves optional refresh metadata and remains compatible with non-expiring tokens', async () => {
  const login = async (result) => authorizeGitHubDevice({
    clientId: ' fixture_app ', signal: new AbortController().signal, expiresAt: Date.now() + 10000,
    onCode() {}, wait: async () => {}, fetchImpl: fixtureDeviceFetch(result),
  });
  const credentials = { login: 'example-owner', token: fixtureToken, clientId: 'fixture_app' };
  assert.deepEqual(await login(), credentials);
  assert.deepEqual(await login({ ...rotatedResult, access_token: fixtureToken }), {
    ...credentials, refreshToken: rotatedRefreshToken, expiresIn: 28800, refreshTokenExpiresIn: 15897600,
  });
});

test('OAuth exchange rotates credentials, only falls back when omitted, and never exposes response or transport secrets', async () => {
  const refresh = (fetchImpl, signal) => refreshGitHubAccessToken({ clientId: ' fixture_app ', refreshToken, fetchImpl, signal });
  assert.deepEqual(await refresh(async (url, init) => {
    assert.equal(url, 'https://github.com/login/oauth/access_token');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Accept, 'application/json');
    assert.deepEqual(Object.fromEntries(init.body), { grant_type: 'refresh_token', client_id: 'fixture_app', refresh_token: refreshToken });
    assert.equal(init.redirect, 'error');
    return response(rotatedResult);
  }), { token: rotatedToken, refreshToken: rotatedRefreshToken, expiresIn: 28800, refreshTokenExpiresIn: 15897600 });
  assert.deepEqual(await refresh(async () => response({ access_token: rotatedToken, token_type: 'bearer' })),
    { token: rotatedToken, refreshToken });
  for (const [status, code, permanent] of [
    [200, 'bad_refresh_token', true], [401, 'invalid_grant', true], [403, 'access_denied', true],
    [400, 'incorrect_client_credentials', true], [400, 'expired_token', true],
    [429, 'github_refresh_unavailable', false], [503, 'github_refresh_unavailable', false],
  ]) {
    await assert.rejects(refresh(async () => ({
      ok: status === 200, status, json: async () => ({ error: permanent ? code : 'bad_refresh_token', error_description: refreshToken }),
    })), (error) => error.code === code && error.permanent === permanent && !error.message.includes(refreshToken));
  }
  await assert.rejects(refresh(async () => response({ ...rotatedResult, refresh_token: '' })), { code: 'github_refresh_unavailable' });
  await assert.rejects(refresh(async () => { throw new Error(refreshToken); }),
    (error) => !error.permanent && !error.message.includes(refreshToken));
  await assert.rejects(refresh(async () => { throw new DOMException(refreshToken, 'TimeoutError'); }), { code: 'GITHUB_TIMEOUT' });
  const controller = new AbortController();
  await assert.rejects(refresh(async (_url, { signal }) => {
    controller.abort(new Error(refreshToken));
    signal.throwIfAborted();
  }, controller.signal), (error) => error.code === 'cancelled' && !error.message.includes(refreshToken));
});

test('a remote-only client ID enables proactive refresh and public-only heartbeat attribution', async (t) => {
  const fx = await oauthFixture(t, { expiresIn: 1800 });
  assert.equal(fx.readState().clientId, 'fixture_app');
  assert.equal(fx.readState().refreshToken, refreshToken);
  assert.ok(Date.parse(fx.readState().refreshTokenExpiresAt) > Date.parse(fx.readState().accessTokenExpiresAt));
  if (process.platform !== 'win32') assert.equal(fs.statSync(fx.stateFile).mode & 0o777, 0o600);
  const calls = [], payloads = [], logs = [];
  const bridge = new WebAgentHubBridge({
    hostId: 'test-host', hubUrl: 'https://hub.example', hostToken: 'test-token', adapterType: 'dsh',
    logger: { warn: (...args) => logs.push(args), log() {}, info() {} },
    githubAuthOptions: {
      homeDir: fx.homeDir, env: {}, async execute(_args, dir) {
        if (dir !== fx.configDir) return summary('');
        calls.push('status');
        assert.equal(fx.readToken(), rotatedToken);
        return summary();
      },
      async refreshFetch(_url, init) {
        calls.push('refresh');
        assert.equal(init.body.get('client_id'), 'fixture_app');
        return response(rotatedResult);
      },
    },
    fetchImpl: async (url, init) => {
      if (url.endsWith('/heartbeat')) payloads.push(JSON.parse(init.body));
      return { ok: true };
    },
  });
  t.after(() => bridge.stop());
  const snapshot = await bridge.githubAuth.probe({ profileIds: [fx.profileId], explicitOnly: true, force: true });
  assert.deepEqual(calls, ['refresh', 'status']);
  const [profile] = snapshot.profiles;
  const state = fx.readState();
  assert.equal(state.refreshToken, rotatedRefreshToken);
  assert.equal(profile.status, 'authenticated');
  assert.equal(profile.refreshable, true);
  assert.equal(profile.tokenExpiresAt, state.accessTokenExpiresAt);
  assert.equal(profile.lastRefreshedAt, state.refreshedAt);
  await bridge.sendHeartbeat();
  assert.deepEqual(payloads.at(-1).githubAuth.profiles, [profile]);
  assert.equal(profile.oauthClientId, 'fixture_app');
  assert.equal(profile.recentEvents.find(({ event }) => event === 'login_succeeded').oauthClientId, 'fixture_app');
  assert.doesNotMatch(JSON.stringify({ payloads, logs }), /TEST_.*_MATERIAL/);
});

test('explicit refresh and non-force login reuse OAuth after gh 401 or refresh_expired instead of prompting', async (t) => {
  for (const action of ['refresh', 'login']) {
    const fx = await oauthFixture(t);
    const reports = [];
    let exchanges = 0, probes = 0;
    const controller = createGitHubAuthController({
      homeDir: fx.homeDir, env: {}, emit: (state) => reports.push(state),
      execute: async () => {
        probes++;
        return fx.readToken() === rotatedToken ? summary() : unauthorized(action === 'refresh' ? 'refresh_expired' : 'error');
      },
      refreshFetch: async () => { exchanges++; return response(rotatedResult); },
      deviceFetch: async () => assert.fail('Device Flow must not start'),
    });
    try {
      const request = { operationId: `reactive-${action}`, profileId: fx.profileId, expectedLogin: fx.profileId };
      if (action === 'refresh') await controller.action({ ...request, action });
      else await controller.startDeviceCodeLogin(request);
      assert.equal(exchanges, 1);
      assert.ok(probes >= 2);
      assert.equal(reports.at(-1).status, 'succeeded');
      assert.equal(reports.at(-1).profile.status, 'authenticated');
      assert.equal(reports.at(-1).profile.lastRefreshedAt, fx.readState().refreshedAt);
      assert.equal(reports.at(-1).profile.oauthClientId, 'fixture_app');
      assert.doesNotMatch(JSON.stringify(reports), /TEST_.*_MATERIAL/);
    } finally { controller.dispose(); }
  }
});

test('a sibling probe needs a targeted server frame and never rotates the shared token', async (t) => {
  const fx = await oauthFixture(t, { expiresIn: 1800 });
  const calls = [], payloads = [];
  const bridge = new WebAgentHubBridge({
    hostId: 'sibling', hubUrl: 'https://hub.example', hostToken: 'test-token', adapterType: 'copilot-cli',
    githubAuthOptions: { homeDir: fx.homeDir, env: {},
      execute: async (args) => { calls.push(args); return summary(); },
      refreshFetch: async () => assert.fail('sibling probe cannot rotate credentials') },
    fetchImpl: async (url, init) => {
      if (url.endsWith('/heartbeat')) payloads.push(JSON.parse(init.body));
      return { ok: true };
    },
  });
  t.after(() => bridge.stop());
  const request = { type: 'github.auth_probe', hostId: 'sibling', payload: {
    hostId: 'sibling', profileId: fx.profileId, expiresAt: new Date(Date.now() + 30000).toISOString(),
  } };
  await bridge.handleEnvelope(request, { fromHub: true });
  await bridge.handleEnvelope({ ...request, hostId: 'not-sibling' }, { fromHub: true, serverFrame: true });
  assert.equal(calls.length, 0);
  const before = [fx.readState(), fx.readToken()];
  await bridge.handleEnvelope(request, { fromHub: true, serverFrame: true });
  await bridge.sendHeartbeat();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('--no-refresh'));
  assert.deepEqual([fx.readState(), fx.readToken()], before);
  assert.equal(payloads.at(-1).githubAuth.profiles[0].oauthClientId, 'fixture_app');
});

test('refresh preserves both files on transient failure, invalidates a rejected token once, and logout clears both files', async (t) => {
  const fx = await oauthFixture(t);
  const before = [fx.readState(), fx.readToken()];
  const execute = async () => unauthorized();
  const transient = await probeGitHubAuth({ ...fx.probe, execute,
    refreshFetch: async () => ({ ok: false, status: 503 }) });
  assert.equal(transient.profiles[0].status, 'error');
  assert.equal(transient.profiles[0].refreshable, true);
  assert.equal(transient.profiles[0].lastFailureReason, 'github_refresh_unavailable');
  assert.equal(transient.profiles[0].lastHttpStatus, 503);
  assert.equal(transient.profiles[0].refreshFailures, 1);
  assert.equal(transient.profiles[0].recentEvents.find(({ reason }) => reason === 'github_unauthorized').httpStatus, 401);
  assert.deepEqual([fx.readState(), fx.readToken()], before);
  const transientReports = [];
  const transientLogin = createGitHubAuthController({
    homeDir: fx.homeDir, env: {}, execute, emit: (record) => transientReports.push(record),
    refreshFetch: async () => ({ ok: false, status: 429 }),
    deviceFetch: async () => assert.fail('transient refresh must not start Device Flow'),
  });
  try {
    await transientLogin.startDeviceCodeLogin({ profileId: fx.profileId, operationId: 'transient-login', clientId: 'fixture_app' });
    assert.deepEqual(transientReports.map(({ status }) => status), ['pending', 'login_failed']);
    assert.equal(transientReports.at(-1).profile.refreshable, true);
    assert.deepEqual([fx.readState(), fx.readToken()], before);
  } finally { transientLogin.dispose(); }
  let exchanges = 0;
  let reauthorized = false;
  const reports = [];
  const deviceFetch = fixtureDeviceFetch({
    access_token: fixtureToken, token_type: 'bearer', refresh_token: rotatedRefreshToken, expires_in: 28800,
  });
  const controller = createGitHubAuthController({
    homeDir: fx.homeDir, env: {}, execute: async () => reauthorized ? summary() : unauthorized(), emit: (record) => reports.push(record),
    refreshFetch: async () => { exchanges++; return response({ error: 'bad_refresh_token', error_description: refreshToken }); },
    deviceFetch: async (url, init) => {
      if (url === 'https://api.github.com/user') reauthorized = true;
      return deviceFetch(url, init);
    },
    deviceWait: async () => {},
  });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await controller.probe({ force: true, profileIds: [fx.profileId], explicitOnly: true });
      assert.equal(result.profiles[0].status, 'auth_required');
      assert.equal(result.profiles[0].refreshable, false);
    }
    assert.equal(exchanges, 1);
    assert.equal(fx.readState().refreshToken, null);
    assert.equal(fx.readToken(), fixtureToken);
    await controller.startDeviceCodeLogin({ profileId: fx.profileId, operationId: 'reauthorize', clientId: 'fixture_app' });
    assert.ok(reports.some(({ status }) => status === 'awaiting_device_login'));
    assert.equal(reports.at(-1).status, 'succeeded');
    assert.equal(exchanges, 1);
    assert.equal(fx.readState().refreshToken, rotatedRefreshToken);
    await controller.action({ profileId: fx.profileId, operationId: 'logout', action: 'logout' });
    assert.equal(reports.at(-1).status, 'succeeded');
    assert.equal(fs.existsSync(fx.stateFile) || fs.existsSync(fx.hostsFile), false);
    assert.equal(fs.existsSync(path.join(fx.configDir, 'oauth-refresh.lock')), false);
  } finally { controller.dispose(); }
});

test('an interrupted hosts replacement saves the newest refresh token and recovers on the next probe', async (t) => {
  const fx = await oauthFixture(t, { expiresIn: 1800 });
  const interrupted = await probeGitHubAuth({ ...fx.probe,
    fsImpl: { ...fs, renameSync(from, to) {
      if (to === fx.hostsFile) throw Object.assign(new Error('simulated interrupted write'), { code: 'EPERM' });
      fs.renameSync(from, to);
    } },
    refreshFetch: async () => response(rotatedResult),
  });
  assert.equal(interrupted.profiles[0].status, 'error');
  assert.equal(fx.readState().refreshToken, rotatedRefreshToken);
  assert.equal(fx.readToken(), fixtureToken);
  fs.writeFileSync(fx.hostsFile, fixtureHostYaml(fixtureToken));
  let exchanges = 0;
  const recovered = await probeGitHubAuth({ ...fx.probe, execute: async () => summary(), refreshFetch: async (_url, init) => {
    exchanges++;
    assert.equal(init.body.get('refresh_token'), rotatedRefreshToken);
    return response({ ...rotatedResult, access_token: 'TEST_NEXT_ACCESS_TOKEN', refresh_token: 'TEST_NEXT_REFRESH_TOKEN' });
  } });
  assert.equal(recovered.profiles[0].status, 'authenticated');
  assert.equal(exchanges, 1);
  assert.equal(fx.readToken(), 'TEST_NEXT_ACCESS_TOKEN');
});

test('gh layouts retain active token metadata and both OAuth refresh triggers', async (t) => {
  const otherToken = 'ghp_fixture_inactive_credential';
  const rewrites = {
    'two spaces': fixtureHostYaml(fixtureToken),
    'four spaces': fixtureHostYaml(fixtureToken).replace(/^  /gm, '    '),
    'active user map': [
      'example.org:', '  user: example-owner', `  oauth_token: ${otherToken}`, 'github.com:',
      '  users:', '    inactive-user:', `      oauth_token: ${otherToken}`, '    Example-Owner:',
      `      oauth_token: '${fixtureToken}'`, '  user: Example-Owner # active account', '',
    ].join('\r\n'),
  };
  for (const [layout, yaml] of Object.entries(rewrites)) {
    for (const proactive of [true, false]) {
      await t.test(`${layout}, ${proactive ? 'proactive' : '401'}`, async (t) => {
        const fx = await oauthFixture(t, { expiresIn: proactive ? 1790 : 3600 });
        const original = fx.readState();
        const tokenDigest = createHash('sha256').update(`example-owner\0${fixtureToken}`).digest('hex');
        const markers = () => {
          const { tokenTypePrefix, tokenFingerprint, expiresAt } = githubTokenMetadata(fs, fx.configDir, original);
          return { tokenTypePrefix, tokenFingerprint, expiresAt };
        };
        const expected = { tokenTypePrefix: 'other', tokenFingerprint: fingerprint(fixtureToken),
          expiresAt: original.accessTokenExpiresAt };
        assert.deepEqual(markers(), expected);
        fs.writeFileSync(fx.hostsFile, yaml);
        assert.deepEqual(markers(), expected);
        const calls = [];
        const { profiles: [profile] } = await probeGitHubAuth({ ...fx.probe,
          execute: async () => {
            calls.push('status');
            return fs.readFileSync(fx.hostsFile, 'utf8') === yaml ? unauthorized() : summary();
          },
          refreshFetch: async () => { calls.push('refresh'); return response(rotatedResult); },
        });
        assert.deepEqual(calls, proactive ? ['refresh', 'status'] : ['status', 'refresh', 'status']);
        assert.equal(profile.status, 'authenticated');
        assert.equal(profile.refreshable, true);
        assert.equal(profile.tokenFingerprint, fingerprint(rotatedToken));
        assert.equal(profile.tokenExpiresAt, fx.readState().accessTokenExpiresAt);
        assert.equal(original.tokenDigest, tokenDigest);
        assert.equal(fx.readState().previousTokenDigest, tokenDigest);
        assert.equal(fx.readState().tokenDigest, createHash('sha256').update(`example-owner\0${rotatedToken}`).digest('hex'));
        const events = readEvents(fx.configDir);
        if (!proactive) assert.equal(events.find(({ httpStatus }) => httpStatus === 401)?.expiresAt, original.accessTokenExpiresAt);
        assert.ok(!events.some(({ event }) => event === 'oauth_state_detached'));
      });
    }
  }
});

test('detached OAuth state cannot replace a manual credential, borrow another account, or leak secrets', async (t) => {
  const replacement = 'ghp_fixture_manual_replacement';
  const otherHost = `example.org:\n  oauth_token: ${fixtureToken}\n  user: example-owner\n`;
  const cases = [
    ['replaced host token with stale nested token', fixtureHostYaml(replacement)
      + `  users:\n    example-owner:\n      oauth_token: ${fixtureToken}\n`],
    ['replaced active token', fixtureHostYaml(replacement), fingerprint(replacement)],
    ['different active login with the same token', fixtureHostYaml(fixtureToken).replace('example-owner', 'another-owner'),
      fingerprint(fixtureToken), 'another-owner'],
    ['only inactive account has token', `github.com:\n  user: example-owner\n  users:\n    inactive:\n      oauth_token: ${fixtureToken}\n`],
    ['only another host has token', otherHost],
    ['missing hosts file', null],
    ['ambiguous YAML', fixtureHostYaml(replacement) + `  oauth_token: ${fixtureToken}\n`],
    ['ambiguous JSON', `{"github.com":{"user":"example-owner","oauth_token":"${replacement}","oauth_token":"${fixtureToken}"}}`],
  ];
  for (const [name, hosts, expectedFingerprint, activeLogin = 'example-owner'] of cases) {
    await t.test(name, async (t) => {
      const fx = await oauthFixture(t, { expiresIn: 100 });
      if (hosts === null) fs.unlinkSync(fx.hostsFile);
      else fs.writeFileSync(fx.hostsFile, hosts);
      const before = fs.readFileSync(fx.stateFile, 'utf8');
      let refreshes = 0;
      const probe = () => probeGitHubAuth({ ...fx.probe, execute: async () => unauthorized().replace('example-owner', activeLogin),
        refreshFetch: async () => { refreshes++; return response(rotatedResult); } });
      const { profiles: [profile] } = await probe();
      await probe();
      assert.equal(refreshes, 0);
      assert.equal(profile.refreshable, undefined);
      assert.equal(profile.tokenExpiresAt, undefined);
      assert.equal(profile.tokenFingerprint, expectedFingerprint);
      assert.equal(fs.readFileSync(fx.stateFile, 'utf8'), before);
      assert.equal(hosts === null ? fs.existsSync(fx.hostsFile) : fs.readFileSync(fx.hostsFile, 'utf8'), hosts ?? false);
      const log = fs.readFileSync(eventFile(fx.configDir), 'utf8');
      const detached = readEvents(fx.configDir).filter(({ event }) => event === 'oauth_state_detached');
      assert.equal(detached.length, 1);
      assert.equal(detached[0].tokenFingerprint, expectedFingerprint);
      if (expectedFingerprint === fingerprint(replacement)) assert.equal(detached[0].tokenTypePrefix, 'ghp');
      assert.equal(detached[0].expiresAt, undefined);
      for (const secret of [fixtureToken, replacement, refreshToken, rotatedRefreshToken, deviceCode.device_code]) {
        assert.ok(!log.includes(secret));
      }
    });
  }
});

test('a legacy state can resume refresh after a rewrite of the original managed JSON', async (t) => {
  const fx = await oauthFixture(t, { expiresIn: 100 });
  const { tokenDigest: _current, previousTokenDigest: _previous, ...legacy } = fx.readState();
  fs.writeFileSync(fx.stateFile, JSON.stringify(legacy));
  fs.writeFileSync(fx.hostsFile, fixtureHostYaml(fixtureToken));
  const { profiles: [profile] } = await probeGitHubAuth({ ...fx.probe, execute: async () => summary(),
    refreshFetch: async () => response(rotatedResult) });
  assert.equal(profile.tokenFingerprint, fingerprint(rotatedToken));
  assert.equal(fx.readToken(), rotatedToken);
});

test('an OAuth exchange cannot overwrite a manual replacement made while it is in flight', async (t) => {
  const fx = await oauthFixture(t, { expiresIn: 100 });
  const replacement = 'ghp_fixture_manual_replacement';
  const before = fs.readFileSync(fx.stateFile, 'utf8');
  const { profiles: [profile] } = await probeGitHubAuth({ ...fx.probe, execute: async () => summary(),
    refreshFetch: async () => {
      fs.writeFileSync(fx.hostsFile, fixtureHostYaml(replacement));
      return response(rotatedResult);
    } });
  assert.equal(profile.refreshable, undefined);
  assert.equal(profile.tokenFingerprint, fingerprint(replacement));
  assert.equal(fs.readFileSync(fx.stateFile, 'utf8'), before);
  assert.equal(fs.readFileSync(fx.hostsFile, 'utf8'), fixtureHostYaml(replacement));
  assert.ok(readEvents(fx.configDir).some(({ event }) => event === 'oauth_state_detached'));
});

test('arbitrates a stale lock and concurrent 401 refreshes across three OS processes', { timeout: 15000 }, async (t) => {
  const fx = await oauthFixture(t);
  const stale = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve, reject) => { stale.once('exit', resolve); stale.once('error', reject); });
  const lock = path.join(fx.configDir, 'oauth-refresh.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, '00000000-0000-0000-0000-000000000000.lock'),
    JSON.stringify({ pid: stale.pid, createdAt: Date.now() - 600000 }));
  const code = `
    import fs from 'node:fs';
    import { once } from 'node:events';
    import { setTimeout as delay } from 'node:timers/promises';
    import { probeGitHubAuth } from ${JSON.stringify(import.meta.resolve('../../shared/githubAuth.mjs'))};
    const result = await probeGitHubAuth({ ...${JSON.stringify(fx.probe)},
      async execute() {
        if (!fs.readFileSync(${JSON.stringify(fx.hostsFile)}, 'utf8').includes(${JSON.stringify(rotatedToken)})) {
          process.send('observed');
          await once(process, 'message');
          return ${JSON.stringify(unauthorized())};
        }
        return ${JSON.stringify(summary())};
      },
      async refreshFetch() {
        process.send('exchanged');
        await delay(150);
        return {ok:true, json:async () => (${JSON.stringify(rotatedResult)})};
      },
    });
    process.send(result.profiles[0].status);
    process.disconnect();
  `;
  const messages = [];
  const errors = [];
  const children = Array.from({ length: 3 }, () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    child.on('message', (message) => messages.push(message));
    child.stderr.on('data', (data) => errors.push(data.toString()));
    const exited = new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    return { child, exited };
  });
  await waitFor(() => messages.filter((item) => item === 'observed').length === 3 || errors.length, 'all workers saw the old credential');
  assert.deepEqual(errors, []);
  for (const { child } of children) child.send('resume');
  assert.deepEqual(await Promise.all(children.map(({ exited }) => exited)), [0, 0, 0]);
  assert.equal(messages.filter((item) => item === 'exchanged').length, 1);
  assert.equal(messages.filter((item) => item === 'authenticated').length, 3, JSON.stringify(messages));
  assert.equal(fx.readState().refreshToken, rotatedRefreshToken);
  const events = readEvents(fx.configDir);
  assert.equal(events.filter(({ event }) => event === 'refresh_succeeded').length, 1);
  assert.equal(events.filter(({ event }) => event === 'refresh_skipped_reused').length, 2);
  assert.equal(events.find(({ event }) => event === 'refresh_skipped_reused').tokenFingerprint,
    createHash('sha256').update(rotatedToken).digest('hex').slice(0, 8));
  assert.equal(fs.existsSync(lock), false);
});

test('OAuth state and lock files reject links, and a native profile alias is never refreshed', async (t) => {
  const fx = await oauthFixture(t, { expiresIn: 600 });
  const before = fs.readFileSync(eventFile(fx.configDir), 'utf8');
  const native = await probeGitHubAuth({ ...fx.probe, env: { GH_CONFIG_DIR: fx.configDir },
    execute: async () => unauthorized(), refreshFetch: async () => assert.fail('native profile must not refresh') });
  assert.equal(native.profiles[0].status, 'auth_required');
  assert.equal(fs.readFileSync(eventFile(fx.configDir), 'utf8'), before);
  const hardlink = path.join(fx.homeDir, 'oauth-hardlink');
  fs.linkSync(fx.stateFile, hardlink);
  assert.throws(() => resolveGitHubProfile(fx.profileId, { homeDir: fx.homeDir }), /Unsafe/);
  fs.unlinkSync(hardlink);
  const lock = path.join(fx.configDir, 'oauth-refresh.lock');
  fs.symlinkSync(fx.homeDir, lock, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => resolveGitHubProfile(fx.profileId, { homeDir: fx.homeDir }), /Unsafe/);
  fs.unlinkSync(lock);
  fs.mkdirSync(lock);
  fs.linkSync(fx.stateFile, path.join(lock, '00000000-0000-0000-0000-000000000000.lock'));
  assert.throws(() => resolveGitHubProfile(fx.profileId, { homeDir: fx.homeDir }), /Unsafe/);
});

test('locally expired refresh credentials are not sent to GitHub', async (t) => {
  const fx = await oauthFixture(t, { expiresIn: -1 });
  fs.writeFileSync(fx.stateFile, JSON.stringify({
    ...fx.readState(), refreshTokenExpiresAt: new Date(Date.now() - 1000).toISOString(),
  }));
  const snapshot = await probeGitHubAuth({ ...fx.probe, execute: async () => unauthorized(),
    refreshFetch: async () => assert.fail('expired refresh token must not be sent') });
  assert.equal(snapshot.profiles[0].status, 'auth_required');
  assert.equal(snapshot.profiles[0].refreshable, false);
  assert.equal(snapshot.profiles[0].lastReason, 'github_refresh_expired');
});

test('probe diagnostics deduplicate across caches, attribute 401 to the token and rotate the log atomically', async (t) => {
  const homeDir = fixture(t), profileId = 'example-owner';
  const { configDir } = resolveGitHubProfile(profileId, { homeDir, create: true, env: {} });
  const accessToken = 'ghp_fixture_access_credential', deviceSecret = 'ABCD-1234';
  fs.writeFileSync(path.join(configDir, 'hosts.yml'), `github.com:\n    user: example-owner\n    oauth_token: ${accessToken}\n`);
  const machineGroupId = `mg_${'a'.repeat(32)}`;
  const probe = (execute, fsImpl = fs, logger = console) => probeGitHubAuth({ homeDir, env: {}, profileIds: [profileId],
    explicitOnly: true, force: true, cache: {}, fsImpl, logger, hostId: 'host-a', getMachineGroupId: () => machineGroupId, execute });
  await Promise.all([probe(async () => summary()), probe(async () => summary())]);
  const [first] = readEvents(configDir);
  assert.equal(readEvents(configDir).length, 1);
  assert.equal(first.hostId, 'host-a');
  assert.equal(first.machineGroupId, machineGroupId);
  assert.equal(first.tokenTypePrefix, 'ghp');
  assert.equal(first.tokenFingerprint, createHash('sha256').update(accessToken).digest('hex').slice(0, 8));
  const denied = () => `{"hosts":{"github.com":[{"login":"example-owner","active":true,"state":"error",
    "error":"HTTP 401: Bad credentials ${accessToken} ${refreshToken} ${deviceSecret}"}]}}`;
  const failed = (await probe(denied)).profiles[0];
  assert.equal(failed.lastHttpStatus, 401);
  assert.equal(failed.tokenFingerprint, first.tokenFingerprint);
  assert.equal(failed.consecutiveFailures, 1);
  assert.equal(failed.recentEvents.at(-1).prevStatus, 'authenticated');
  await probe(denied);
  assert.equal(readEvents(configDir).length, 2);
  const failingDisk = { ...fs, renameSync(source, destination) {
    if (destination === eventFile(configDir)) throw new Error(deviceSecret);
    return fs.renameSync(source, destination);
  } };
  const alerts = [];
  const before = fs.readFileSync(eventFile(configDir), 'utf8');
  assert.equal((await probe(async () => summary(), failingDisk, { warn: (msg) => alerts.push(msg) })).profiles[0].status, 'authenticated');
  assert.equal(fs.readFileSync(eventFile(configDir), 'utf8'), before);
  assert.equal(alerts.length, 1);
  assert.ok(fs.readdirSync(configDir).every((name) => !name.endsWith('.tmp')));
  const timeout = () => { throw Object.assign(new Error(`${accessToken} ${refreshToken} ${deviceSecret}`), { code: 'GITHUB_TIMEOUT' }); };
  const unhealthy = (await probe(timeout)).profiles[0];
  assert.equal(unhealthy.recentEvents.at(-1).event, 'probe_error');
  assert.equal(unhealthy.lastReason, 'github_etimedout');
  for (let i = 0; i < 104; i++) await probe(i % 2 ? denied : async () => summary());
  const data = fs.readFileSync(eventFile(configDir), 'utf8');
  assert.equal(readEvents(configDir).length, 100);
  assert.ok(Buffer.byteLength(data) <= 64 * 1024);
  if (process.platform !== 'win32') assert.equal(fs.statSync(eventFile(configDir)).mode & 0o777, 0o600);
  const healthy = (await probe(async () => summary())).profiles[0];
  assert.equal(healthy.recentEvents.length, 10);
  assert.equal(healthy.consecutiveFailures, 0);
  for (const secret of [accessToken, refreshToken, deviceSecret]) {
    assert.ok(!JSON.stringify([data, before, failed, unhealthy, healthy, alerts]).includes(secret));
  }
});

test('auth event log rejects hardlinks, symlinks and directories; default stays read-only', async (t) => {
  const homeDir = fixture(t);
  const outside = path.join(homeDir, 'untouched');
  fs.mkdirSync(outside);
  const credential = path.join(outside, 'credential');
  fs.writeFileSync(credential, fixtureToken);
  const { configDir } = resolveGitHubProfile('work', { homeDir, create: true });
  const log = eventFile(configDir);
  fs.linkSync(credential, log);
  assert.throws(() => resolveGitHubProfile('work', { homeDir }), /Unsafe GitHub profile file/);
  fs.unlinkSync(log);
  fs.symlinkSync(outside, log, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => resolveGitHubProfile('work', { homeDir }), /Unsafe GitHub profile file/);
  fs.unlinkSync(log);
  fs.mkdirSync(log);
  assert.throws(() => resolveGitHubProfile('work', { homeDir }), /Unsafe GitHub profile file/);
  const { profiles } = await probeGitHubAuth({ homeDir, env: { GH_CONFIG_DIR: outside }, profileIds: ['default'], explicitOnly: true,
    force: true, execute: async () => summary() });
  assert.equal(profiles[0].status, 'authenticated');
  assert.equal(fs.readFileSync(credential, 'utf8'), fixtureToken);
  assert.equal(fs.existsSync(eventFile(outside)), false);
});

test('GitHub profiles isolate directories and block traversal, Windows aliases and linked credentials', (t) => {
  const homeDir = fixture(t);
  for (const id of ['example-owner', 'alice_microsoft', 'Team-1.2', '_team', 'a'.repeat(48)]) assert.equal(validateGitHubProfileId(id), true);
  for (const id of ['', '.', '..', '../example-owner', '..\\example-owner', 'a/b', 'a\\b', 'a:stream', 'CON', 'NUL.yml', 'a.', 'a'.repeat(49)]) {
    assert.equal(validateGitHubProfileId(id), false, id);
    assert.throws(() => resolveGitHubProfile(id, { homeDir, create: true }));
  }
  const a = resolveGitHubProfile('example-owner', { homeDir, create: true });
  const b = resolveGitHubProfile('alice_microsoft', { homeDir, create: true });
  assert.equal(a.configDir, path.join(homeDir, '.web-agent-hub', 'gh-profiles', 'example-owner'));
  assert.notEqual(a.configDir, b.configDir);
  const outside = path.join(homeDir, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(path.dirname(a.configDir), 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => resolveGitHubProfile('linked', { homeDir }), /Unsafe/);
  const credential = path.join(outside, 'secret');
  fs.writeFileSync(credential, 'UNTOUCHED');
  fs.linkSync(credential, path.join(a.configDir, 'hosts.yml'));
  assert.throws(() => resolveGitHubProfile('example-owner', { homeDir }), /Unsafe/);
  assert.equal(fs.readFileSync(credential, 'utf8'), 'UNTOUCHED');
  const native = resolveGitHubProfile('default', { homeDir, env: { GH_CONFIG_DIR: outside } });
  assert.equal(native.configDir, outside);
  assert.throws(() => resolveGitHubProfile('default', { homeDir, create: true }), /read-only/);
});

test('GitHub child environment removes case-insensitive conflicting credentials without mutating its parent', () => {
  const env = { Gh_Token: 'SECRET', GITHUB_TOKEN: 'PRIVATE', GH_ENTERPRISE_TOKEN: 'PRIVATE', GITHUB_ENTERPRISE_TOKEN: 'PRIVATE',
    Gh_Config_Dir: 'global', GH_HOST: 'other.example', Path: 'unchanged', AZURE_CONFIG_DIR: 'azure' };
  const child = githubChildEnvironment('isolated', env);
  assert.deepEqual(child, { Path: 'unchanged', AZURE_CONFIG_DIR: 'azure', GH_CONFIG_DIR: 'isolated',
    GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' });
  assert.equal(env.Gh_Token, 'SECRET');
  assert.equal(env.Gh_Config_Dir, 'global');
});

test('case-only profile aliases cannot route or log out another profile on Windows', async (t) => {
  const homeDir = fixture(t);
  const { configDir } = resolveGitHubProfile('Work', { homeDir, create: true });
  fs.writeFileSync(path.join(configDir, 'hosts.yml'), 'ORIGINAL_CREDENTIAL');
  assert.throws(() => resolveGitHubProfile('work', { homeDir, create: true }), /Unsafe/);
  assert.throws(() => resolveGitHubProfile('WORK', { homeDir }), /Unsafe/);
  const controller = createGitHubAuthController({ homeDir, launch() { assert.fail('must not spawn'); } });
  t.after(() => controller.dispose());
  await assert.rejects(controller.action({ operationId, profileId: 'work', action: 'logout' }), /Unsafe/);
  assert.equal(fs.readFileSync(path.join(configDir, 'hosts.yml'), 'utf8'), 'ORIGINAL_CREDENTIAL');
  const snapshot = await probeGitHubAuth({ homeDir, execute: async () => summary(), cache: {} });
  assert.equal(snapshot.profiles.filter((profile) => profile.profileId.toLowerCase() === 'work').length, 1);
  assert.equal(snapshot.profiles.find((profile) => profile.profileId === 'Work').status, 'authenticated');
});

test('probe discovers isolated profiles, coalesces, caches and only publishes allowlisted account data', async (t) => {
  const homeDir = fixture(t), cache = {};
  for (const id of ['example-owner', 'alice_microsoft']) {
    const { configDir } = resolveGitHubProfile(id, { homeDir, create: true });
    fs.writeFileSync(path.join(configDir, 'hosts.yml'), 'fixture');
  }
  let calls = 0;
  const execute = async (args, dir) => {
    calls++;
    assert.deepEqual(args, ['auth', 'status', '--no-refresh', '--active', '--hostname', 'github.com', '--json', 'hosts']);
    return summary(dir.endsWith('alice_microsoft') ? 'alice_microsoft' : 'example-owner');
  };
  const [a, b] = await Promise.all([probeGitHubAuth({ homeDir, cache, execute }), probeGitHubAuth({ homeDir, cache, execute })]);
  assert.deepEqual(a, b);
  assert.equal(calls, 3);
  assert.equal(a.profiles.length, 3);
  assert.ok(a.profiles.every((item) => item.status === 'authenticated' && item.host === 'github.com' && item.checkedAt));
  assert.doesNotMatch(JSON.stringify(a), /SECRET|PRIVATE|oauth|token|configDir/);
  await probeGitHubAuth({ homeDir, cache, execute });
  assert.equal(calls, 3);
  await probeGitHubAuth({ homeDir, cache, execute, profileIds: ['new-profile'] });
  assert.equal(calls, 6);
});

test('probe reports no account, malformed output, unavailable CLI and network failures without secrets', async (t) => {
  const homeDir = fixture(t);
  const cases = [
    [async () => summary(''), 'auth_required', true],
    [async () => '{"hosts":{}}', 'auth_required', true],
    [async () => '{"hosts":{"github.com":[{"active":true,"login":"","state":"error","error":"HTTP 401: Bad credentials"}]}}', 'auth_required', true],
    [async () => '{"hosts":{"github.com":[{"active":true,"login":"alice","state":"timeout","error":"SECRET"}]}}', 'error', true],
    [async () => '{"hosts":{"github.com":[{"active":true,"login":"alice","state":"error","error":"connection reset SECRET"}]}}', 'error', true],
    [async () => '{"hosts":[]}', 'error', true],
    [async () => '{"hosts":{"github.com":[{}]}}', 'error', true],
    [async () => '{"hosts":{"other.example":{}}}', 'error', true],
    [async () => '{"hosts":{"github.com":[{"active":false,"login":"","state":"success"}]}}', 'error', true],
    [async () => '{"hosts":{"github.com":[{"active":true,"login":"","state":"error","error":["HTTP 401"]}]}}', 'error', true],
    [async () => summary('ghp_secret'), 'error', true],
    [async () => 'SECRET malformed json', 'error', true],
    [async () => { throw Object.assign(new Error('SECRET'), { code: 'GITHUB_CLI_UNAVAILABLE' }); }, 'error', false],
    [async () => { throw Object.assign(new Error('SECRET'), { code: 'GITHUB_TIMEOUT' }); }, 'error', true],
  ];
  for (const [execute, status, cliAvailable] of cases) {
    const snapshot = await probeGitHubAuth({ homeDir, execute, cache: {}, force: true });
    assert.equal(snapshot.profiles[0].status, status);
    assert.equal(snapshot.cliAvailable, cliAvailable);
    assert.doesNotMatch(JSON.stringify(snapshot), /SECRET|ghp_secret|malformed/);
  }
  await assert.rejects(probeGitHubAuth({ homeDir, profileIds: ['../escape'] }), /Invalid/);
});

test('empty named profile is signed out even when gh cannot summarize it', async (t) => {
  const homeDir = fixture(t);
  resolveGitHubProfile('empty', { homeDir, create: true });
  const { configDir } = resolveGitHubProfile('blank', { homeDir, create: true });
  fs.writeFileSync(path.join(configDir, 'hosts.yml'), '');
  const snapshot = await probeGitHubAuth({ homeDir, cache: {}, async execute(_args, dir) {
    if (['empty', 'blank'].includes(path.basename(dir))) throw new Error('gh failed to summarize an empty profile');
    return summary('');
  } });
  for (const id of ['empty', 'blank']) {
    assert.equal(snapshot.profiles.find((item) => item.profileId === id).status, 'auth_required');
  }
});

test('legacy CLI diagnostics recognize standard pasted device code formats without accepting alternate URLs', () => {
  for (const text of ['\x1b[33m! First copy your one-time code: ABCD-1234,\x1b[0m',
    '! One-time code (ABCD-1234) copied to clipboard', 'Device code:ABCD-1234']) {
    assert.deepEqual(parseGitHubDeviceCode(`${text}\nOpen (https://github.com/login/device).`),
      { verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234' });
  }
  for (const uri of ['https://github.com.evil.test/login/device', 'https://github.com/login/device?next=bad',
    'https://user@github.com/login/device', 'http://github.com/login/device']) {
    assert.equal(parseGitHubDeviceCode(`code: ABCD-1234\nOpen ${uri}\n`), null);
  }
  assert.equal(parseGitHubDeviceCode('code: ABCD-12345\nOpen https://github.com/login/device'), null);
});

test('repository routing prefers exact bindings and uses only existing owner-named profile directories as defaults', (t) => {
  const bindings = { 'example-owner/*': 'personal', 'example-owner/web-agent-hub': 'work' };
  const homeDir = fixture(t);
  resolveGitHubProfile('example-owner', { homeDir, create: true });
  assert.equal(resolveGitHubProfileForRepo('git@github.com:example-owner/web-agent-hub.git', bindings), 'work');
  assert.equal(resolveGitHubProfileForRepo('https://github.com/EXAMPLE-OWNER/another.git', bindings), 'personal');
  assert.equal(resolveGitHubProfileForRepo('example-team/test'), null);
  assert.equal(resolveGitHubProfileForRepo('example-owner/test', {}, { homeDir }), 'example-owner');
  assert.equal(resolveGitHubProfileForRepo('example-team/test', {}, { homeDir }), null);
  const env = { HUB_GITHUB_REPO_PROFILES_JSON: '{"example-team/*":"team-reader","example-team/private":"private-reader"}' };
  assert.equal(resolveGitHubProfileForRepo('example-team/private', {}, { homeDir, env }), 'private-reader');
  assert.equal(resolveGitHubProfileForRepo('example-team/test', {}, { homeDir, env }), 'team-reader');
  assert.equal(resolveGitHubProfileForRepo('example-team/private', { 'example-team/*': 'assigned' }, { homeDir, env }), 'assigned');
  assert.throws(() => resolveGitHubProfileForRepo('example-team/test', {}, {
    homeDir, env: { HUB_GITHUB_REPO_PROFILES_JSON: '{"example-team/*":"../escape"}' },
  }), /HUB_GITHUB_REPO_PROFILES_JSON/);
  assert.equal(resolveGitHubProfileForRepo('unknown/test'), null);
  assert.equal(resolveGitHubProfileForRepo('https://github.enterprise/example-owner/test'), null);
  assert.equal(resolveGitHubProfileForRepo('gitlab.com/team/project'), null);
  assert.equal(resolveGitHubProfileForRepo('unknown/test', [{ repo: 'unknown/*', profileId: 'team' }]), 'team');
  assert.equal(resolveGitHubProfileForRepo('example-owner/web-agent-hub', {
    'example-owner/*': { profileId: 'personal' }, 'example-owner/web-agent-hub': { profileId: 'work' },
  }), 'work');
  assert.throws(() => resolveGitHubProfileForRepo('example-owner/test', { 'example-owner/*': '../escape' }), /Invalid/);
});

test('prompt annotation scopes commands, expected identity and secret redaction without creating profiles', (t) => {
  const homeDir = fixture(t);
  const prompt = annotateGitHubPrompt('read issue', { profileId: 'example-owner', login: 'example-owner', token: 'SECRET' }, { homeDir });
  assert.match(prompt, /expected login: example-owner/);
  assert.ok(prompt.includes(JSON.stringify(path.join(homeDir, '.web-agent-hub', 'gh-profiles', 'example-owner'))));
  assert.match(prompt, /remove GH_TOKEN, GITHUB_TOKEN/);
  assert.doesNotMatch(prompt, /SECRET/);
  assert.equal(fs.existsSync(path.join(homeDir, '.web-agent-hub')), false);
  assert.equal(annotateGitHubPrompt('unchanged', null), 'unchanged');
  assert.match(annotateGitHubPrompt('read', { profileId: 'default' }, { homeDir }), /read-only/);
  assert.equal(annotateGitHubPrompt('read', { profileId: 'default' }, { homeDir, directChat: true }), 'read');
  assert.equal(annotateGitHubPrompt('read', { profileId: 'example-owner', login: 'example-owner' }, { homeDir, directChat: true, environmentScoped: true }), 'read');
  assert.match(annotateGitHubPrompt('read', { profileId: 'example-owner', login: 'example-owner' }, { homeDir, directChat: true, environmentScoped: false }), /on EACH gh/);
  assert.match(annotateGitHubPrompt('read', { profileId: 'default' }, { homeDir, directChat: true, readOnly: true }), /scoped GitHub MCP/);
  assert.throws(() => annotateGitHubPrompt('read', { profileId: '../escape' }, { homeDir, directChat: true, environmentScoped: true }));
  assert.equal(hasPossibleGitHubRepoBinding({}, { homeDir, env: {} }), false);
  assert.equal(hasPossibleGitHubRepoBinding({ 'example-owner/*': 'work' }, { homeDir, env: {} }), true);
  assert.equal(hasPossibleGitHubRepoBinding({}, { homeDir, env: { HUB_GITHUB_REPO_PROFILES_JSON: '{"a/*":"work"}' } }), true);
  const unknown = annotateGitHubPrompt('read', { profileId: 'work' }, { homeDir });
  assert.match(unknown, /expected login: verify before writes/);
  assert.doesNotMatch(unknown, /expected login: work/);
});

test('device login publishes only safe progress and cancels polling without invoking gh login', async (t) => {
  const homeDir = fixture(t), reports = [];
  let polling;
  const started = new Promise((resolve) => { polling = resolve; });
  const controller = createGitHubAuthController({
    homeDir, env: appEnv, emit: async (state) => reports.push(state),
    deviceFetch: fixtureDeviceFetch(),
    deviceWait(ms, _value, { signal }) {
      assert.equal(ms, 5000);
      polling();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
    launch() { assert.fail('must not launch gh login'); },
  });
  t.after(() => controller.dispose());
  const running = controller.startDeviceCodeLogin({ operationId, profileId: 'example-owner' });
  await started;
  assert.equal(reports.at(-1).status, 'awaiting_device_login');
  assert.equal(reports.at(-1).userCode, 'ABCD-1234');
  assert.ok(Date.parse(reports.at(-1).expiresAt) > Date.now());
  await assert.rejects(controller.startDeviceCodeLogin({ operationId: 'other', profileId: 'work' }), /busy/);
  assert.equal(controller.cancel({ operationId }), true);
  await running;
  assert.equal(reports.at(-1).status, 'cancelled');
  assert.equal(fs.existsSync(path.join(resolveGitHubProfile('example-owner', { homeDir }).configDir, 'hosts.yml')), false);
  assert.ok(!JSON.stringify(reports).includes(deviceCode.device_code));
  await assert.rejects(controller.startDeviceCodeLogin({ operationId, profileId: 'example-owner' }), /replayed/);
});

test('default login/logout, traversal and non-GitHub login targets are rejected without spawning', async (t) => {
  const homeDir = fixture(t);
  const { configDir } = resolveGitHubProfile('aliased', { homeDir, create: true });
  const controller = createGitHubAuthController({ homeDir, env: { ...appEnv, GH_CONFIG_DIR: configDir },
    deviceFetch() { assert.fail('must not request a code'); }, launch() { assert.fail('must not spawn'); } });
  t.after(() => controller.dispose());
  for (const profileId of ['default', 'aliased', '../escape', '..\\escape']) {
    await assert.rejects(controller.startDeviceCodeLogin({ operationId, profileId }));
    await assert.rejects(controller.action({ operationId, profileId, action: 'logout' }));
  }
  await assert.rejects(controller.startDeviceCodeLogin({ operationId, profileId: 'example-owner', hostname: 'evil.test' }));
  await assert.rejects(controller.action({ operationId, profileId: 'example-owner', action: 'switch' }));
});

test('refresh and logout only change isolated files, never global credentials or the OS keyring', async (t) => {
  const homeDir = fixture(t), reports = [], calls = [];
  const native = path.join(homeDir, 'native');
  fs.mkdirSync(native);
  fs.writeFileSync(path.join(native, 'hosts.yml'), 'GLOBAL_UNTOUCHED');
  const { configDir } = resolveGitHubProfile('example-owner', { homeDir, create: true });
  fs.writeFileSync(path.join(configDir, 'hosts.yml'), 'ISOLATED_CREDENTIAL');
  const controller = createGitHubAuthController({
    homeDir, env: { GH_CONFIG_DIR: native }, emit: async (state) => reports.push(state),
    execute: async (args, dir) => {
      calls.push({ args, dir });
      assert.equal(args[1], 'status');
      return summary(fs.existsSync(path.join(dir, 'hosts.yml')) ? 'example-owner' : '');
    },
  });
  t.after(() => controller.dispose());
  await controller.action({ operationId, profileId: 'example-owner', action: 'refresh' });
  assert.equal(reports.at(-1).profile.status, 'authenticated');
  await controller.action({ operationId: 'logout', profileId: 'example-owner', action: 'logout' });
  assert.equal(reports.at(-1).status, 'succeeded');
  assert.equal(reports.at(-1).profile.status, 'auth_required');
  assert.equal(fs.existsSync(path.join(configDir, 'hosts.yml')), false);
  assert.ok(reports.at(-1).profile.recentEvents.some(({ event, status }) => event === 'logout' && status === 'auth_required'));
  assert.equal(fs.readFileSync(path.join(native, 'hosts.yml'), 'utf8'), 'GLOBAL_UNTOUCHED');
  assert.ok(calls.every(({ args }) => args[1] !== 'logout'));
});

test('successful device login isolates its file and survives failed status delivery', async (t) => {
  const reports = [], warnings = [], waits = [];
  const homeDir = fixture(t);
  const native = path.join(homeDir, 'native');
  fs.mkdirSync(native);
  fs.writeFileSync(path.join(native, 'hosts.yml'), 'NATIVE_UNTOUCHED');
  const fetchDevice = fixtureDeviceFetch();
  let polls = 0;
  const controller = createGitHubAuthController({
    homeDir, env: { ...appEnv, GH_CONFIG_DIR: native },
    async execute(args, dir) {
      assert.equal(args[1], 'status');
      assert.notEqual(dir, native, 'remote login must not probe native credentials');
      const hosts = JSON.parse(fs.readFileSync(path.join(dir, 'hosts.yml'), 'utf8'));
      assert.equal(hosts['github.com'].users['example-owner'].oauth_token, fixtureToken);
      return summary();
    },
    emit: async (state) => {
      reports.push(state);
      if (state.status !== 'succeeded') throw new Error('DO_NOT_LOG');
    },
    deviceFetch(url, init) {
      if (url.endsWith('/access_token') && polls++ < 2) {
        return response(polls === 1 ? { error: 'slow_down', interval: 10 } : { error: 'authorization_pending' });
      }
      return fetchDevice(url, init);
    },
    deviceWait: async (ms) => waits.push(ms),
    launch() { assert.fail('must not spawn a mutating gh command'); },
    logger: { warn: (msg) => warnings.push(msg) },
  });
  t.after(() => controller.dispose());
  await controller.startDeviceCodeLogin({ operationId, profileId: 'example-owner' });
  assert.deepEqual(reports.map(({ status }) => status), ['pending', 'awaiting_device_login', 'succeeded']);
  assert.equal(reports.at(-1).profile.login, 'example-owner');
  const { configDir } = resolveGitHubProfile('example-owner', { homeDir });
  const authEvents = readEvents(configDir);
  assert.deepEqual(authEvents.map(({ event }) => event), ['login_started', 'login_succeeded', 'probe_transition']);
  assert.ok(!JSON.stringify(authEvents).includes(deviceCode.user_code));
  assert.equal(controller.getCached().deviceLoginConfigured, true);
  assert.deepEqual(waits, [5000, 10000, 10000]);
  assert.equal(warnings.length, 2);
  assert.equal(fs.readFileSync(path.join(native, 'hosts.yml'), 'utf8'), 'NATIVE_UNTOUCHED');
  assert.doesNotMatch(JSON.stringify([reports, warnings]), /SECRET|PRIVATE|"(?:token|oauth_token|access_token|refresh_token)"|TEST_CREDENTIAL|DO_NOT_LOG/);
});

for (const [result, status] of [
  [{ error: 'expired_token' }, 'timeout'],
  [{ error: 'access_denied' }, 'cancelled'],
  [{ error: 'SECRET' }, 'login_failed'],
]) {
  test(`login reports ${status} with bounded, secret-free terminal output`, async (t) => {
    const reports = [], homeDir = fixture(t);
    const controller = createGitHubAuthController({ homeDir, env: appEnv, emit: async (state) => reports.push(state),
      deviceFetch: fixtureDeviceFetch(result), deviceWait: async () => {} });
    t.after(() => controller.dispose());
    await controller.startDeviceCodeLogin({ operationId, profileId: 'example-owner' });
    assert.equal(reports.at(-1).status, status);
    const { configDir } = resolveGitHubProfile('example-owner', { homeDir });
    const events = readEvents(configDir);
    assert.equal(events.find(({ event }) => event === 'login_failed').reason, status === 'timeout' ? 'github_etimedout' : status);
    assert.doesNotMatch(JSON.stringify(events), /SECRET|ABCD-1234/);
    assert.doesNotMatch(JSON.stringify(reports), /SECRET|Bearer|stdout/);
  });
}

test('pre-cancellation and missing device client configuration start no authorization', async (t) => {
  const reports = [];
  const controller = createGitHubAuthController({ homeDir: fixture(t), emit: async (state) => reports.push(state),
    launch() { assert.fail('pre-cancelled login must not spawn'); } });
  t.after(() => controller.dispose());
  controller.cancel({ operationId });
  await controller.startDeviceCodeLogin({ operationId, profileId: 'example-owner' });
  assert.equal(reports.at(-1).status, 'cancelled');
  const failed = createGitHubAuthController({ homeDir: fixture(t), env: {}, emit: (state) => reports.push(state),
    deviceFetch() { assert.fail('unconfigured login must not fetch'); },
    launch() { assert.fail('unconfigured login must not spawn'); } });
  t.after(() => failed.dispose());
  await failed.startDeviceCodeLogin({ operationId, profileId: 'example-owner' });
  assert.equal(reports.at(-1).status, 'device_login_unconfigured');
});

test('authoritative remote Client ID works without a host Client ID; invalid overrides never fall back', async (t) => {
  const reports = [], clientId = 'Iv1.exampleApp';
  const noLocal = createGitHubAuthController({
    homeDir: fixture(t), env: {}, execute: async () => summary(),
    deviceFetch: fixtureDeviceFetch(undefined, clientId), deviceWait: async () => {},
    emit: (state) => reports.push(state),
  });
  const local = createGitHubAuthController({
    homeDir: fixture(t), env: appEnv, emit: (state) => reports.push(state),
    deviceFetch() { assert.fail('invalid overrides must not reach GitHub'); },
  });
  t.after(() => { noLocal.dispose(); local.dispose(); });
  assert.equal(noLocal.getCached().supportsRemoteClientId, true);
  assert.equal(noLocal.getCached().deviceLoginConfigured, false);
  await noLocal.startDeviceCodeLogin({ operationId, profileId: 'work', clientId: ` ${clientId} ` });
  assert.equal(reports.at(-1).status, 'succeeded');
  for (const [index, value] of [null, '', 'GhP_example', 'gho_example', 'ghu_example', 'ghs_example', 'ghr_example', 'GitHub_PAT_example'].entries()) {
    await local.startDeviceCodeLogin({ operationId: `invalid-${index}`, profileId: 'work', clientId: value });
    assert.equal(reports.at(-1).status, 'device_login_unconfigured');
  }
});

test('OAuth setup failures are reported from either endpoint on non-success HTTP responses', async (t) => {
  const reports = [];
  for (const [endpoint, error] of [['/device/code', 'device_flow_disabled'], ['/oauth/access_token', 'incorrect_client_credentials']]) {
    let requests = 0;
    const device = fixtureDeviceFetch({});
    const controller = createGitHubAuthController({ homeDir: fixture(t), env: appEnv,
      emit: async (state) => reports.push(state), deviceWait: async () => {},
      deviceFetch: async (url, init) => {
        requests++;
        return url.endsWith(endpoint) ? Response.json({ error }, { status: 422 }) : device(url, init);
      } });
    t.after(() => controller.dispose());
    await controller.startDeviceCodeLogin({ operationId, profileId: 'example-owner' });
    assert.equal(requests, endpoint === '/device/code' ? 1 : 2);
    assert.equal(reports.at(-1).status, 'device_login_unconfigured');
  }
});

test('bridge retries transient device-code delivery in order and does not retry permanent rejections', async (t) => {
  const updates = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example', hostId: 'host', hostToken: 'fixture',
    getToolchains: () => null,
    githubAuthOptions: {
      homeDir: fixture(t), env: appEnv, deviceFetch: fixtureDeviceFetch(), deviceWait: async () => {},
      execute: async () => summary(),
    },
    azureAuthController: { getCached: () => ({}), dispose() {} },
    logger: { warn() {}, info() {}, log() {} },
    async fetchImpl(url, init) {
      if (!url.includes('/operations/')) return { ok: true };
      const { status } = JSON.parse(init.body);
      updates.push(status);
      if (status === 'pending') return { ok: false, status: 400 };
      if (status === 'awaiting_device_login' && updates.length === 2) throw new Error('network');
      if (status === 'awaiting_device_login' && updates.length === 3) return { ok: false, status: 503 };
      return { ok: true };
    },
  });

  t.after(() => bridge.stop());
  await bridge.githubAuth.startDeviceCodeLogin({ operationId, profileId: 'example-owner' });
  assert.deepEqual(updates, ['pending', 'awaiting_device_login', 'awaiting_device_login', 'awaiting_device_login', 'succeeded']);
});

test('heartbeat preserves a known login on auth probe timeout without enabling GitHub writes', async (t) => {
  const profileId = 'release';
  const profile = { profileId, login: 'example-owner', status: 'authenticated', host: 'github.com' };
  const payloads = [];
  let timedOut = true;
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example', hostId: 'host', hostToken: 'fixture',
    githubBindings: { 'example-owner/*': profileId },
    githubAuthController: { getCached: () => ({ cliAvailable: true, profiles: [profile] }), dispose() {} },
    azureAuthController: { getCached: () => ({}), dispose() {} },
    getToolchains() {
      const failure = { ok: false, reason: timedOut ? 'github_etimedout' : 'github_auth_required' };
      return { ghPrOwners: [], ghActiveProfiles: timedOut ? {} : { [profileId]: null },
        probes: { githubApi: { ...failure, profiles: { [profileId]: failure } } } };
    },
    getWorkspaceTree: () => [{ workspaceId: 'repo', git: { repo: 'example-owner/project', remoteHost: 'github.com',
      pushTransport: 'https', canGitPush: true } }],
    fetchImpl: async (url, init) => {
      if (url.endsWith('/heartbeat')) payloads.push(JSON.parse(init.body));
      return { ok: true };
    },
  });
  t.after(() => bridge.stop());
  await bridge.sendHeartbeat();
  const heartbeat = payloads.at(-1);
  assert.deepEqual(heartbeat.githubAuth.profiles, [profile]);
  assert.equal(heartbeat.githubAuth.probeTimedOut, true);
  const { git } = heartbeat.workspaceTree[0];
  assert.equal(git.canGitPush, false);
  assert.equal(git.canCreatePr, false);
  assert.equal(git.pushHealthReason, 'github_etimedout');

  timedOut = false;
  await bridge.sendHeartbeat();
  assert.equal(payloads.at(-1).githubAuth.probeTimedOut, undefined);
  assert.deepEqual(payloads.at(-1).githubAuth.profiles, [{ profileId, status: 'auth_required', host: 'github.com' }]);
});

test('turn notifications distinguish per-profile timeouts and retry inconclusive auth sooner', async (t) => {
  const homeDir = fixture(t), profileId = 'example-owner', repo = `${profileId}/project`;
  const { configDir } = resolveGitHubProfile(profileId, { homeDir, create: true });
  fs.writeFileSync(path.join(configDir, 'hosts.yml'), 'fixture');
  let now = Date.now(), mode = 'timeout', attempts = 0;
  t.mock.method(Date, 'now', () => now);
  const posts = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example', hostId: 'host', hostToken: 'fixture',
    githubAuthOptions: { homeDir, async execute(_args, dir) {
      if (dir !== configDir || mode === 'timeout') throw Object.assign(new Error('slow probe'), { code: 'ETIMEDOUT' });
      if (mode === 'error') throw new Error('inconclusive probe');
      return summary(mode === 'signed-in' ? profileId : '');
    } },
    getToolchains: () => null,
    azureAuthController: { getCached: () => ({}), dispose() {} },
    fetchImpl: async (url, init) => {
      if (url.endsWith('/status')) posts.push(JSON.parse(init.body));
      return { ok: true };
    },
  });
  t.after(() => bridge.stop());
  const notify = async () => {
    await bridge._githubContextForTurn({ projectRepo: repo }, undefined, 'session', `turn-${++attempts}`);
    await nextTick();
  };
  await notify();
  assert.equal(posts.at(-1)?.status, 'error');
  assert.equal(posts.at(-1).probeTimedOut, true);
  mode = 'error';
  await notify();
  assert.equal(posts.length, 1, 'cached timeout is not sent again');
  now += 31000;
  await notify();
  assert.equal(posts.length, 2, 'changed error detail is not deduped');
  assert.equal(posts.at(-1).status, 'error');
  assert.equal(posts.at(-1).probeTimedOut, undefined, 'a default-profile timeout must not be attributed to this profile');
  mode = 'signed-in';
  now += 31000;
  await notify();
  assert.equal(posts.at(-1).status, 'authenticated');
  assert.equal(posts.at(-1).probeTimedOut, undefined);
  mode = 'signed-out';
  now += 31000;
  await notify();
  assert.equal(posts.at(-1).status, 'auth_required');
  assert.equal(posts.at(-1).probeTimedOut, undefined);
});

test('profile login, refresh, switch and logout replace cached API evidence and publish fresh readiness', async (t) => {
  const homeDir = fixture(t);
  const workers = [];
  class ProbeWorker extends EventEmitter {
    constructor() { super(); workers.push(this); }
    terminate() { this.terminated = true; }
    unref() {}
  }
  const payloads = [];
  let login = 'example-owner';
  const profileId = 'release';
  const git = { repo: 'example-owner/project', remoteHost: 'github.com', pushTransport: 'https',
    pushHealth: 'warning', canGitPush: false, pushHealthReason: 'gh 未安装或未登录 github.com，HTTPS 推送与 PR 操作可能受阻' };
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example', hostId: 'host', hostToken: 'fixture',
    getToolchains: (logger, options) => getCachedHostToolchains(logger, { ...options, WorkerImpl: ProbeWorker }),
    githubBindings: { 'example-owner/*': profileId },
    githubAuthOptions: {
      homeDir, env: appEnv, deviceFetch: fixtureDeviceFetch(), deviceWait: async () => {},
      execute: async (_args, configDir) => summary(configDir === resolveGitHubProfile(profileId, { homeDir }).configDir ? login : ''),
    },
    getWorkspaceTree: () => [{ workspaceId: 'repo', git }],
    azureAuthController: { getCached: () => ({}), dispose() {} },
    logger: { warn() {}, info() {} },
    fetchImpl: async (url, init) => {
      if (url.endsWith('/heartbeat')) payloads.push(JSON.parse(init.body));
      return { ok: true };
    },
  });
  t.after(() => { bridge.stop(); clearToolchainsCache(); });
  const readiness = (identity, api) => ({
    gh: identity ? `auth:${identity}` : 'unauth', ghPrOwners: identity ? [identity] : [],
    ghActiveProfiles: { [profileId]: identity || null }, githubCheckedAt: Date.now(),
    probes: { spawnPipe: { ok: true }, githubApi: { ...api, profiles: { [profileId]: api } } },
  });
  const latestGit = () => payloads.at(-1).workspaceTree[0].git;
  const assertUnavailable = (reason) => {
    assert.equal(latestGit().canGitPush, false);
    assert.equal(latestGit().canCreatePr, false);
    assert.equal(latestGit().pushHealthReason, reason);
  };
  const assertHealthy = () => {
    assert.equal(latestGit().canGitPush, true);
    assert.equal(latestGit().canCreatePr, true);
    assert.equal(latestGit().pushHealth, 'ok');
  };

  await bridge.sendHeartbeat();
  assert.equal(workers.length, 1);
  workers[0].emit('message', readiness(login, { ok: false, reason: 'github_unauthorized' }));
  await bridge.sendHeartbeat();
  assertUnavailable('github_unauthorized');

  await bridge.githubAuth.startDeviceCodeLogin({ operationId, profileId });
  assert.equal(workers.length, 2, 'login must start a fresh probe before TTL');
  assert.equal(workers[0].terminated, true);
  workers[0].emit('message', readiness(login, { ok: true }));
  await nextTick();
  assertUnavailable('github_probe_pending');
  workers[1].emit('message', readiness(login, { ok: true }));
  workers[1].emit('exit', 0);
  await nextTick();
  assertHealthy();

  await bridge.githubAuth.probe({ force: true });
  assert.equal(workers.length, 2, 'unchanged auth evidence does not invalidate API results');
  await bridge.githubAuth.action({ operationId: 'refresh', profileId, action: 'refresh' });
  assert.equal(workers.length, 3, 'explicit refresh rechecks API even when the login did not change');
  workers[2].emit('message', readiness(login, { ok: false, reason: 'github_dns_failed' }));
  workers[2].emit('exit', 0);
  await nextTick();
  assertUnavailable('github_dns_failed');

  login = 'other-owner';
  await bridge.githubAuth.probe({ force: true });
  assert.equal(workers.length, 4, 'observed account switch invalidates the old probe');
  workers[3].emit('message', readiness(login, { ok: true }));
  workers[3].emit('exit', 0);
  await nextTick();
  assertUnavailable('github_profile_not_authenticated');

  await bridge.githubAuth.action({ operationId: 'logout', profileId, action: 'logout' });
  assert.equal(workers.length, 5);
  await nextTick();
  assertUnavailable('github_probe_pending');
  workers[4].emit('message', readiness(null, { ok: false, reason: 'github_auth_required' }));
  workers[4].emit('exit', 0);
  await nextTick();
  assertUnavailable('github_auth_required');

  // A sibling updates the same file without any heartbeat or management call on this host.
  login = 'example-owner';
  const hostsFile = path.join(resolveGitHubProfile(profileId, { homeDir }).configDir, 'hosts.yml');
  fs.writeFileSync(hostsFile, 'sibling fixture');
  await waitFor(() => workers.length === 6 && latestGit()?.pushHealthReason === 'github_probe_pending',
    'file update should trigger readiness and heartbeat immediately');
  assert.equal(payloads.at(-1).githubAuth.profiles.find((item) => item.profileId === profileId).status, 'authenticated');
  workers[5].emit('message', readiness(login, { ok: false, reason: 'github_unauthorized' }));
  workers[5].emit('exit', 0);
  await waitFor(() => latestGit()?.pushHealthReason === 'github_unauthorized', 'probe result should reach Hub');
  fs.writeFileSync(hostsFile, 'replacement credential for the same login');
  await waitFor(() => workers.length === 7, 'a credential change for the same login must invalidate API evidence');
  workers[6].emit('message', readiness(login, { ok: true }));
  workers[6].emit('exit', 0);
  await waitFor(() => latestGit()?.canGitPush, 'toolchain completion should trigger a second heartbeat');
  assertHealthy();
});

test('bridge retains healthy readiness during normal revalidation and publishes failures and recovery', async (t) => {
  const workers = [], payloads = [];
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  class ProbeWorker extends EventEmitter {
    constructor() { super(); workers.push(this); }
    terminate() { this.terminated = true; }
    unref() {}
  }
  const profile = { profileId: 'default', login: 'example-owner', status: 'authenticated',
    checkedAt: new Date(now).toISOString() };
  let auth = { cliAvailable: true, checkedAt: profile.checkedAt, profiles: [profile] };
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example', hostId: 'host', hostToken: 'fixture',
    getToolchains: (logger, options) => getCachedHostToolchains(logger, { ...options, WorkerImpl: ProbeWorker }),
    githubAuthOptions: { homeDir: fixture(t), env: {} },
    githubAuthController: { getCached: () => auth, dispose() {} },
    azureAuthController: { getCached: () => ({}), dispose() {} },
    getWorkspaceTree: () => [{ workspaceId: 'repo', git: { repo: 'example-owner/project', remoteHost: 'github.com',
      pushTransport: 'https', pushHealth: 'ok', canGitPush: true } }],
    logger: { warn() {}, info() {}, error() {} },
    fetchImpl: async (url, init) => {
      if (url.endsWith('/heartbeat')) payloads.push(JSON.parse(init.body));
      return { ok: true };
    },
  });
  t.after(() => { bridge.stop(); clearToolchainsCache(); });

  const assertHealthy = () => {
    const { controlPlane, workspaceTree: [{ git }] } = payloads.at(-1);
    assert.equal(controlPlane.probes.githubApi.ok, true);
    assert.equal(git.canGitPush, true);
    assert.equal(git.canCreatePr, true);
    assert.equal(git.pushHealth, 'ok');
  };
  const publishHealthy = async (worker) => {
    worker.emit('message', { gh: 'auth:example-owner', ghPrOwners: ['example-owner'],
      ghActiveProfiles: { default: 'example-owner' }, githubCheckedAt: now,
      probes: { spawnPipe: { ok: true }, githubApi: { ok: true } } });
    worker.emit('exit', 0);
    await nextTick();
    assertHealthy();
  };
  const assertUnavailable = (reason) => {
    const { controlPlane, workspaceTree: [{ git }] } = payloads.at(-1);
    assert.deepEqual(controlPlane.probes.githubApi, { ok: false, reason });
    assert.equal(controlPlane.canCreatePr, false);
    assert.equal(git?.canGitPush ?? false, false);
    assert.equal(git?.canCreatePr ?? false, false);
  };

  await bridge.sendHeartbeat();
  await publishHealthy(workers[0]);
  now += 600000;
  await bridge.sendHeartbeat();
  assert.equal(workers.length, 2);
  assertHealthy();
  now += 5000;
  auth = { ...auth, checkedAt: new Date(now).toISOString() };
  await bridge.sendHeartbeat();
  assertHealthy();
  assert.equal(workers.length, 2, 'new timestamps alone do not change the auth signature');

  let finishCollection;
  bridge.getModels = () => new Promise((resolve) => { finishCollection = resolve; });
  const inFlight = bridge.sendHeartbeat();
  await nextTick();
  bridge.getModels = null;
  workers[1].emit('error', new Error('probe failed'));
  const beforeFailure = payloads.length;
  finishCollection([]);
  await inFlight;
  await nextTick();
  assertUnavailable('github_api_failed');
  assert.ok(payloads.slice(beforeFailure).every(({ controlPlane }) => !controlPlane.probes.githubApi.ok),
    'a heartbeat already collecting data cannot publish healthy evidence after the worker fails');

  now += 30000;
  await bridge.sendHeartbeat();
  assert.equal(workers.length, 3);
  await publishHealthy(workers[2]);
  now += 600000;
  await bridge.sendHeartbeat();
  assertHealthy();
  assert.equal(workers.length, 4);
  now += 1;
  auth = { ...auth, checkedAt: new Date(now).toISOString(),
    profiles: [profile, { profileId: 'secondary', status: 'authenticated', login: 'another-owner' }] };
  await bridge.sendHeartbeat();
  assertUnavailable('github_probe_pending');
  assert.equal(workers.length, 5);
  assert.equal(workers[3].terminated, true);
  workers[3].emit('message', { probes: { githubApi: { ok: true } } });
  await nextTick();
  assertUnavailable('github_probe_pending');
  await publishHealthy(workers[4]);
});

test('GitHub process uses shell-free launch and confirms cancellation of the owned Windows tree', async () => {
  const children = [];
  const proc = launchGitHubProcess(['auth', 'login'], {
    platform: 'win32', env: {}, executable: { command: 'fake-gh' },
    spawnImpl(command, args, options) {
      const child = new EventEmitter();
      child.pid = 1234; child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      children.push({ command, args, options, child });
      return child;
    },
  });
  assert.equal(children[0].options.shell, false);
  proc.cancel();
  assert.deepEqual(children[1].args, ['/PID', '1234', '/T', '/F']);
  children[0].child.emit('close', 1);
  children[1].child.emit('close', 0);
  const result = await proc.completion;
  assert.equal(result.cancelled, true);
  assert.equal(result.terminationUnconfirmed, false);
});

for (const adapterType of ['copilot-cli', 'dsh']) {
  test(`${adapterType} bridge routes management events, encoded updates and heartbeat snapshots`, async (t) => {
    const homeDir = fixture(t), posts = [], calls = [];
    const bridge = new WebAgentHubBridge({
      adapterType, hubUrl: 'https://hub.example', hostId: 'host with space', hostToken: 'token',
      getToolchains: () => null,
      githubAuthOptions: { homeDir, execute: async () => summary('') },
      fetchImpl: async (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return { ok: true }; },
      azureAuthController: { getCached: () => ({}), dispose() {} },
    });
    t.after(() => bridge.stop());
    await bridge.handleEnvelope({ type: 'github.auth_action',
      payload: { operationId, hostId: 'host with space', profileId: 'example-owner', action: 'refresh' } });
    const updates = posts.filter(({ url }) => url.includes('/operations/'));
    assert.equal(updates.at(-1).body.status, 'succeeded');
    assert.ok(updates[0].url.includes('/hosts/host%20with%20space/operations/'));
    await bridge.sendHeartbeat();
    assert.equal(posts.at(-1).body.githubAuth.profiles.find((item) => item.profileId === 'example-owner').status, 'auth_required');
    await assert.rejects(bridge.handleEnvelope({ type: 'github.auth_start', payload: { hostId: 'other' } }), /mismatch/);
    const fake = { getCached: () => ({ profiles: [] }), dispose() {},
      startDeviceCodeLogin: (request) => calls.push(['start', request]),
      cancel: (request) => calls.push(['cancel', request]), action: (request) => calls.push(['action', request]) };
    bridge.githubAuth.dispose(); bridge.githubAuth = fake;
    for (const type of ['github.auth_start', 'github.auth_cancel', 'github.auth_action']) {
      await bridge.handleEnvelope({ type, payload: { hostId: bridge.hostId, operationId, profileId: 'example-owner' } });
    }
    assert.deepEqual(calls.map(([action]) => action), ['start', 'cancel', 'action']);
  });

  test(`${adapterType} turns route repository profiles and post one nonblocking in-conversation login notification`, async (t) => {
    const homeDir = fixture(t), turns = [], posts = [], warnings = [];
    resolveGitHubProfile('example-owner', { homeDir, create: true });
    let release;
    const snapshot = { profiles: [{ profileId: 'example-owner', status: 'auth_required', host: 'github.com', login: 'example-owner' }] };
    const bridge = new WebAgentHubBridge({
      adapterType, hubUrl: 'https://hub.example', hostId: 'host1', hostToken: 'token',
      workspacesMap: { owner: homeDir }, githubAuthOptions: { homeDir },
      githubAuthController: { getCached: () => snapshot, probe: () => new Promise((resolve) => { release = () => resolve(snapshot); }), dispose() {} },
      azureAuthController: { getCached: () => ({}), dispose() {} },
      logger: { warn: (...args) => warnings.push(args) },
      runner: { async runTurn(context) { turns.push(context); return { text: '' }; } },
      fetchImpl: async (url, init) => { posts.push({ url, body: init?.body && JSON.parse(init.body) }); return { ok: true, status: 404 }; },
    });
    t.after(() => bridge.stop());
    bridge.publishToSession = () => {};
    for (const suffix of ['first', 'second']) {
      await bridge.handleEnvelope({ type: 'turn.start', sessionId: 'session', turnId: suffix,
        payload: { prompt: 'read only', projectRepo: 'example-owner/web-agent-hub',
          member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' } } });
      assert.equal(turns.length, suffix === 'first' ? 1 : 2);
      release();
      await new Promise(setImmediate);
    }
    for (const turn of turns) {
      assert.equal(turn.githubConfigDir, path.join(homeDir, '.web-agent-hub', 'gh-profiles', 'example-owner'));
      if (adapterType === 'copilot-cli') {
        assert.equal(turn.prompt, 'read only');
      } else {
        assert.match(turn.prompt, /expected login: example-owner/);
      }
    }
    const notifications = posts.filter(({ url }) => url.endsWith('/status'));
    assert.equal(notifications.length, 1);
    assert.deepEqual(notifications[0].body, { sessionId: 'session', turnId: 'first', hostId: 'host1', profileId: 'example-owner',
      repo: 'example-owner/web-agent-hub', status: 'auth_required',
      login: 'example-owner',
      message: 'GitHub profile authentication is required. Read-only conversation can continue.' });
    assert.equal(warnings.length, 0, 'Part 2 status endpoint 404 is a silent downgrade');
  });

  test(`${adapterType} bridge reports auth_required again after successful bound login`, async (t) => {
    const homeDir = fixture(t), profileId = 'example-owner', repo = `${profileId}/web-agent-hub`;
    resolveGitHubProfile(profileId, { homeDir, create: true });
    const reports = [];
    let login = '';
    const bridge = new WebAgentHubBridge({
      adapterType, hubUrl: 'https://hub.example', hostId: 'host1', hostToken: 'fixture',
      getToolchains: () => null,
      githubAuthOptions: { homeDir, env: appEnv, execute: async () => summary(login),
        deviceFetch: fixtureDeviceFetch(), deviceWait: async () => {} },
      azureAuthController: { getCached: () => ({}), dispose() {} },
      fetchImpl: async (url, init) => {
        if (url.endsWith('/status') || url.endsWith('/update')) reports.push(JSON.parse(init.body).status);
        return { ok: true };
      },
    });
    t.after(() => bridge.stop());
    const notify = async () => {
      await bridge.githubAuth.probe({ profileIds: [profileId], force: true });
      await bridge._githubContextForTurn({ projectRepo: repo }, homeDir, 'session', 'turn');
      await new Promise(setImmediate);
    };
    await notify();
    assert.deepEqual(reports, ['auth_required']);
    login = profileId;
    await bridge.handleEnvelope({ type: 'github.auth_start',
      payload: { operationId, hostId: bridge.hostId, sessionId: 'session', repo, profileId } });
    assert.equal(reports.at(-1), 'succeeded');
    login = '';
    await notify();
    assert.deepEqual(reports, ['auth_required', 'pending', 'awaiting_device_login', 'succeeded', 'auth_required']);
  });

  test('non-GitHub workspace canonical names leave ordinary conversation unchanged', async (t) => {
    const homeDir = fixture(t);
    const bridge = new WebAgentHubBridge({
      githubAuthOptions: { homeDir },
      inspectGitWorkspaceImpl: async () => ({ repo: 'gitlab.com/team/project', remoteHost: 'gitlab.com' }),
    });
    t.after(() => bridge.stop());
    assert.equal(await bridge._githubContextForTurn({}, homeDir, 'session', 'turn'), null);
  });

  test(`${adapterType} honors Part 2 cloud repository context without local Git metadata`, async (t) => {
    const homeDir = fixture(t);
    resolveGitHubProfile('example-owner', { homeDir, create: true });
    const bridge = new WebAgentHubBridge({
      adapterType, githubAuthOptions: { homeDir },
      githubAuthController: { getCached: () => ({ profiles: [] }), dispose() {} },
      inspectGitWorkspaceImpl() { assert.fail('Cloud-routed turns must not inspect a different local repository.'); },
    });
    t.after(() => bridge.stop());
    const context = await bridge._githubContextForTurn({
      githubContext: { repo: 'unknown/project', profileId: 'work' },
      githubBindings: { 'unknown/project': 'work' },
      projectRepo: 'example-owner/other',
    }, homeDir, '', '');
    assert.equal(context.profileId, 'work');
    assert.equal(context.configDir, path.join(homeDir, '.web-agent-hub', 'gh-profiles', 'work'));
    const project = await bridge._githubContextForTurn({ projectRepo: { repo: 'example-owner/web-agent-hub' } }, homeDir, '', '');
    assert.equal(project.profileId, 'example-owner');
  });

  for (const timing of ['inspection', 'steer']) {
    test(`steering starts immediately when its active turn ends during ${timing}`, async (t) => {
      const homeDir = fixture(t);
      let release, reached, started = 0;
      const waiting = new Promise((resolve) => { reached = resolve; });
      const bridge = new WebAgentHubBridge({
        githubAuthOptions: { homeDir },
        githubBindings: { 'example-owner/*': 'work' },
        inspectGitWorkspaceImpl: async () => {
          if (timing === 'inspection') { reached(); await new Promise((resolve) => { release = resolve; }); }
          return null;
        },
        runner: { async steer() { reached(); await new Promise((resolve) => { release = resolve; }); return false; } },
      });
      t.after(() => bridge.stop());
      bridge.publishToSession = () => {};
      bridge._runTurn = async () => { started++; };
      bridge.activeSessionTurns.set('session', { turnId: 'old', workspaceDir: homeDir, cancel() {} });
      const handling = bridge.handleEnvelope({ type: 'turn.start', sessionId: 'session', turnId: 'new',
        payload: { prompt: 'steer', deliveryMode: 'steer' } });
      await waiting;
      bridge.activeSessionTurns.delete('session');
      release();
      await handling;
      await new Promise(setImmediate);
      assert.equal(started, 1);
      assert.equal(bridge.sessionQueues.has('session'), false);
    });

    test(`steer recovery continues after a reserved turn fails early validation during ${timing}`, async (t) => {
      const homeDir = fixture(t), events = [], started = [];
      let release, reached, reachedRunner;
      const waiting = new Promise((resolve) => { reached = resolve; });
      const runnerStarted = new Promise((resolve) => { reachedRunner = resolve; });
      let inspections = 0;
      const bridge = new WebAgentHubBridge({
        githubAuthOptions: { homeDir }, workspacesMap: { owner: homeDir },
        githubBindings: { 'example-owner/*': 'work' },
        inspectGitWorkspaceImpl: async () => {
          if (timing === 'inspection' && !inspections++) { reached(); await new Promise((resolve) => { release = resolve; }); }
          return null;
        },
        fetchImpl: async () => ({ ok: true }),
        runner: {
          async steer() { reached(); await new Promise((resolve) => { release = resolve; }); return false; },
          async runTurn(context) { started.push(context.turnId); reachedRunner(); return { text: '' }; },
        },
      });
      t.after(() => bridge.stop());
      bridge.publishToSession = (_sid, type, turnId) => events.push({ type, turnId });
      bridge.activeSessionTurns.set('session', { turnId: 'old', workspaceDir: homeDir });
      const handling = bridge.handleEnvelope({ type: 'turn.start', sessionId: 'session', turnId: 'steer-new',
        payload: { prompt: 'steer', deliveryMode: 'steer', member: { memberId: 'owner', role: 'owner' } } });
      await waiting;
      bridge.activeSessionTurns.delete('session');
      bridge.sessionQueues.set('session', [{ sessionId: 'session', turnId: 'invalid-reserved',
        payload: { requireWorkspacePath: true } }]);
      bridge._drainSessionQueue('session');
      release();
      await handling;
      await runnerStarted;
      assert.deepEqual(started, ['steer-new']);
      assert.ok(events.some((event) => event.turnId === 'invalid-reserved' && event.type === 'turn.error'));
      assert.equal(bridge.sessionQueues.has('session'), false);
    });
  }
}

test('resolveGhExecutable finds Windows gh.exe in standard install locations even when PATH is empty', (t) => {
  const root = fixture(t);
  const win = path.win32;
  const fixtureRoot = 'C:\\repo';
  const nativePath = (file) => path.join(root, ...win.relative(fixtureRoot, file).split('\\'));
  const fsImpl = {
    statSync: (file) => fs.statSync(nativePath(file)),
    accessSync: (file, mode) => fs.accessSync(nativePath(file), mode),
    readdirSync: (dir, options) => fs.readdirSync(nativePath(dir), options),
  };
  const resolveWindowsGh = (env) => resolveGhExecutable({ platform: 'win32', env, fsImpl });
  const progFiles = win.join(fixtureRoot, 'Program Files');
  const ghStandard = win.join(progFiles, 'GitHub CLI', 'gh.exe');
  fs.mkdirSync(path.dirname(nativePath(ghStandard)), { recursive: true });
  fs.writeFileSync(nativePath(ghStandard), 'stub');
  const foundStandard = resolveWindowsGh({ PATH: '', ProgramFiles: progFiles });
  assert.equal(foundStandard.command, path.win32.normalize(ghStandard));

  const localAppData = win.join(fixtureRoot, 'LocalAppData');
  const olderBundled = win.join(localAppData, 'copilot-desktop-gh-2.60.0', 'gh.exe');
  const newerBundled = win.join(localAppData, 'copilot-desktop-gh-2.89.0', 'gh.exe');
  for (const p of [olderBundled, newerBundled]) {
    fs.mkdirSync(path.dirname(nativePath(p)), { recursive: true });
    fs.writeFileSync(nativePath(p), 'stub');
  }
  const foundBundled = resolveWindowsGh({ PATH: '', LOCALAPPDATA: localAppData });
  assert.equal(foundBundled.command, path.win32.normalize(newerBundled));

  const fallback = resolveWindowsGh({
    PATH: '', ProgramFiles: win.join(fixtureRoot, 'empty'), LOCALAPPDATA: win.join(fixtureRoot, 'empty-local'),
  });
  assert.equal(fallback.command, 'gh.exe');
});

for (const timing of ['inspection', 'steer']) {
  test(`steer recovery respects a queue drain already reserved during ${timing}`, async (t) => {
    const homeDir = fixture(t), started = [];
    let release, reached, finish, reachedSteer;
    const waiting = new Promise((resolve) => { reached = resolve; });
    const steerStarted = new Promise((resolve) => { reachedSteer = resolve; });
    const bridge = new WebAgentHubBridge({
      githubAuthOptions: { homeDir },
      inspectGitWorkspaceImpl: async () => {
        if (timing === 'inspection') { reached(); await new Promise((resolve) => { release = resolve; }); }
        return null;
      },
      runner: { async steer() { reached(); await new Promise((resolve) => { release = resolve; }); return false; } },
    });
    t.after(() => bridge.stop());
    bridge.publishToSession = () => {};
    bridge._runTurn = async (env) => {
      started.push(env.turnId);
      bridge._preparingTurns.delete(env.turnId);
      bridge.activeSessionTurns.set('session', { turnId: env.turnId });
      if (env.turnId === 'steer-new') reachedSteer();
      await new Promise((resolve) => { finish = resolve; });
      bridge.activeSessionTurns.delete('session');
      bridge._drainSessionQueue('session');
    };
    bridge.activeSessionTurns.set('session', { turnId: 'old', workspaceDir: homeDir });
    const handling = bridge.handleEnvelope({ type: 'turn.start', sessionId: 'session', turnId: 'steer-new',
      payload: { prompt: 'steer', deliveryMode: 'steer' } });
    await waiting;
    bridge.activeSessionTurns.delete('session');
    bridge.sessionQueues.set('session', [{ sessionId: 'session', turnId: 'already-queued' }]);
    bridge._drainSessionQueue('session');
    release();
    await handling;
    await new Promise(setImmediate);
    assert.deepEqual(started, ['already-queued']);
    assert.equal(bridge.sessionQueues.get('session')[0].turnId, 'steer-new');
    finish();
    await steerStarted;
    assert.deepEqual(started, ['already-queued', 'steer-new']);
    finish();
  });
}

test('workspace detection, binding overrides and GitHub profile changes prevent unsafe live steering', async (t) => {
  const homeDir = fixture(t);
  let steered = false, cancelled = false;
  const snapshot = { profiles: [{ profileId: 'work', status: 'authenticated', login: 'alice' }] };
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example', hostId: 'host1', hostToken: 'token',
    githubAuthOptions: { homeDir }, githubBindings: { 'example-owner/*': 'work' },
    githubAuthController: { getCached: () => snapshot, probe: async () => snapshot, dispose() {} },
    inspectGitWorkspaceImpl: async () => ({ repo: 'example-owner/web-agent-hub' }),
    runner: { async steer() { steered = true; return true; } },
    fetchImpl: async () => ({ ok: true }),
  });
  t.after(() => bridge.stop());
  const context = await bridge._githubContextForTurn({}, homeDir, '', '');
  assert.equal(context.profileId, 'work');
  assert.equal(context.login, 'alice');
  bridge.publishToSession = () => {};
  bridge.activeSessionTurns.set('session', { turnId: 'active', workspaceDir: homeDir, githubProfileId: 'example-owner',
    cancel() { cancelled = true; } });
  await bridge.handleEnvelope({ type: 'turn.start', sessionId: 'session', turnId: 'next',
    payload: { prompt: 'switch account', deliveryMode: 'steer' } });
  assert.equal(steered, false);
  assert.equal(cancelled, true);
  assert.equal(bridge.sessionQueues.get('session')?.length, 1);
});

test('outdated gh CLI unsupported-flag failures report cli_upgrade_required with sanitized version and clear after upgrade', async (t) => {
  const homeDir = fixture(t), reports = [];
  const { configDir } = resolveGitHubProfile('example-owner', { homeDir, create: true });
  fs.writeFileSync(path.join(configDir, 'hosts.yml'), 'fixture');
  let upgraded = false;
  let transientTimeout = false;
  let deviceFetchCalls = 0;
  const fakeLaunch = (args, opts) => {
    if (args[0] === '--version') {
      return {
        cancel() {},
        completion: Promise.resolve({ code: 0, stdout: 'gh version 2.71.2 (2025-04-24)\nhttps://github.com/cli/cli/releases/tag/v2.71.2\n', error: '' }),
      };
    }
    if (transientTimeout) {
      return {
        cancel() {},
        completion: Promise.resolve({ code: null, stdout: '', error: '', timedOut: true }),
      };
    }
    if (!upgraded) {
      opts.onData?.('Error: unknown flag: --no-refresh\nSECRET_DIAGNOSTIC');
      return {
        cancel() {},
        completion: Promise.resolve({ code: 1, stdout: '', error: '' }),
      };
    }
    return {
      cancel() {},
      completion: Promise.resolve({ code: 0, stdout: summary('example-owner'), error: '' }),
    };
  };

  const controller = createGitHubAuthController({
    homeDir,
    env: appEnv,
    launch: fakeLaunch,
    deviceFetch: async (...args) => { deviceFetchCalls++; return fixtureDeviceFetch()(...args); },
    deviceWait: async () => {},
    emit: async (state) => reports.push(state),
  });
  t.after(() => controller.dispose());

  // Background probe identifies outdated gh without losing cliAvailable
  const snap = await controller.probe({ force: true });
  assert.equal(snap.cliAvailable, true);
  assert.equal(snap.cliUpgradeRequired, true);
  assert.equal(snap.cliVersion, '2.71.2');
  assert.equal(snap.profiles.find((p) => p.profileId === 'example-owner').status, 'error');
  assert.doesNotMatch(JSON.stringify(snap), /SECRET_DIAGNOSTIC/);

  // Login fast-fails with cli_upgrade_required before running device flow when cached snapshot is outdated
  await controller.startDeviceCodeLogin({ operationId: 'op-outdated-login', profileId: 'example-owner' });
  assert.equal(deviceFetchCalls, 0);
  assert.equal(reports.at(-1).status, 'cli_upgrade_required');

  // Refresh also reports cli_upgrade_required
  await controller.action({ operationId: 'op-outdated-refresh', profileId: 'example-owner', action: 'refresh' });
  assert.equal(reports.at(-1).status, 'cli_upgrade_required');

  // Refresh on an unauthenticated named profile without hosts.yml still probes gh and keeps cliUpgradeRequired
  resolveGitHubProfile('empty-profile', { homeDir, create: true });
  await controller.action({ operationId: 'op-empty-refresh', profileId: 'empty-profile', action: 'refresh' });
  assert.equal(reports.at(-1).status, 'cli_upgrade_required');
  assert.equal(controller.getCached().cliUpgradeRequired, true);
  assert.equal(controller.getCached().cliVersion, '2.71.2');

  // Transient timeout on default compatibility probe during unauthenticated refresh preserves cliUpgradeRequired and reports timeout
  transientTimeout = true;
  await controller.action({ operationId: 'op-empty-timeout-refresh', profileId: 'empty-profile', action: 'refresh' });
  assert.equal(reports.at(-1).status, 'timeout');
  assert.equal(controller.getCached().cliUpgradeRequired, true);
  assert.equal(controller.getCached().cliVersion, '2.71.2');
  assert.equal(controller.getCached().probeTimedOut, true);
  transientTimeout = false;

  // Once gh is upgraded on the host, refresh on an unauthenticated profile verifies gh and clears cliUpgradeRequired
  upgraded = true;
  await controller.action({ operationId: 'op-empty-upgraded-refresh', profileId: 'empty-profile', action: 'refresh' });
  assert.equal(reports.at(-1).status, 'succeeded');
  assert.equal(reports.at(-1).profile.status, 'auth_required');
  assert.equal(controller.getCached().cliUpgradeRequired, undefined);
  assert.equal(controller.getCached().cliVersion, undefined);

  // Refresh on the credentialed profile also succeeds cleanly
  await controller.action({ operationId: 'op-upgraded-refresh', profileId: 'example-owner', action: 'refresh' });
  assert.equal(reports.at(-1).status, 'succeeded');
  assert.equal(reports.at(-1).profile.status, 'authenticated');
  assert.equal(controller.getCached().cliUpgradeRequired, undefined);
  assert.equal(controller.getCached().cliVersion, undefined);
});

test('Windows taskkill exit 128 requires child close (stdio EOF) and stays fail-closed when descendants hold pipes open', async () => {
  for (const [label, closeTiming, killErrCode, killerExit, expectUnconfirmed] of [
    ['child closed before taskkill 128', 'before', null, 128, false],
    ['child closes right after taskkill 128 with ESRCH', 'after', 'ESRCH', 128, false],
    ['PID still alive on taskkill 128', 'never', null, 128, true],
    ['taskkill access denied exit 1', 'before', 'ESRCH', 1, true],
  ]) {
    const children = [];
    const proc = launchGitHubProcess(['auth', 'status'], {
      platform: 'win32',
      executable: { command: 'fake-gh.exe', prefix: [] },
      env: { SystemRoot: 'fake-win' },
      killImpl() {
        if (killErrCode) throw Object.assign(new Error(killErrCode), { code: killErrCode });
      },
      spawnImpl(command, args) {
        const child = Object.assign(new EventEmitter(), {
          pid: children.length === 0 ? 4321 : 4322,
          stdout: new PassThrough(),
          stderr: new PassThrough(),
        });
        children.push({ command, args, child });
        return child;
      },
    });
    proc.cancel();
    if (closeTiming === 'before') children[0].child.emit('close', 0);
    children[1].child.emit('close', killerExit);
    if (closeTiming === 'after') children[0].child.emit('close', 0);
    const result = await proc.completion;
    assert.equal(result.terminationUnconfirmed, expectUnconfirmed, label);
    assert.equal(result.error, expectUnconfirmed ? 'GITHUB_TERMINATION_UNCONFIRMED' : '', label);
  }

  // When taskkill exits 128 and root PID is ESRCH, if child never closes (e.g., grandchild holds stdio open), completion must NOT confirm early.
  const children = [];
  const held = launchGitHubProcess(['auth', 'status'], {
    platform: 'win32',
    executable: { command: 'fake-gh.exe', prefix: [] },
    env: { SystemRoot: 'fake-win' },
    killImpl() { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); },
    spawnImpl(command, args) {
      const child = Object.assign(new EventEmitter(), {
        pid: children.length === 0 ? 4321 : 4322,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      children.push({ command, args, child });
      return child;
    },
  });
  let settledEarly = false;
  held.completion.then(() => { settledEarly = true; });
  held.cancel();
  children[1].child.emit('close', 128);
  await nextTick();
  assert.equal(settledEarly, false, 'must wait for child close when pipes remain open');
  children[0].child.emit('close', 0);
  const done = await held.completion;
  assert.equal(done.terminationUnconfirmed, false);
});

test('background probe failure preserves cached profiles with probeTimedOut and refresh/device timeouts report timeout', async (t) => {
  const homeDir = fixture(t), reports = [], warnings = [];
  const { configDir } = resolveGitHubProfile('example-owner', { homeDir, create: true });
  fs.writeFileSync(path.join(configDir, 'hosts.yml'), 'fixture');
  let mode = 'ok';
  const controller = createGitHubAuthController({
    homeDir,
    env: appEnv,
    ttlMs: 120000,
    logger: { warn: (msg) => warnings.push(msg) },
    emit: async (state) => reports.push(state),
    deviceWait: async () => {},
    deviceFetch: async (url, init) => {
      if (url.endsWith('/access_token') && mode === 'poll_timeout_once') {
        mode = 'ok';
        throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      }
      if (url.endsWith('/device/code') && mode === 'device_timeout') {
        throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      }
      return fixtureDeviceFetch()(url, init);
    },
    execute: async () => {
      if (mode === 'unconfirmed') throw Object.assign(new Error('unconfirmed'), { terminationUnconfirmed: true });
      if (mode === 'gh_timeout') throw Object.assign(new Error('timeout'), { code: 'GITHUB_TIMEOUT' });
      return summary('example-owner');
    },
  });
  t.after(() => controller.dispose());

  // Seed healthy cache
  const initial = await controller.probe({ force: true });
  assert.equal(initial.cliAvailable, true);
  assert.equal(initial.profiles.find((p) => p.profileId === 'example-owner').status, 'authenticated');

  // Background probe failure preserves cliAvailable and existing profiles while flagging probeTimedOut
  mode = 'unconfirmed';
  const realNow = Date.now;
  Date.now = () => realNow() + 130000;
  try {
    controller.getCached();
    await nextTick();
    await nextTick();
  } finally {
    Date.now = realNow;
  }
  const degraded = controller.getCached();
  assert.equal(degraded.cliAvailable, true);
  assert.equal(degraded.probeTimedOut, true);
  assert.equal(degraded.profiles.find((p) => p.profileId === 'example-owner').status, 'authenticated');
  assert.equal(warnings.length, 1);

  // Refresh hitting GITHUB_TIMEOUT reports timeout instead of login_failed
  mode = 'gh_timeout';
  await controller.action({ operationId: 'op-refresh-timeout', profileId: 'example-owner', action: 'refresh' });
  assert.equal(reports.at(-1).status, 'timeout');
  assert.equal(controller.getCached().probeTimedOut, true);

  // Logout on another profile preserves probeTimedOut while timed-out profiles remain in cache
  resolveGitHubProfile('other-profile', { homeDir, create: true });
  await controller.action({ operationId: 'op-logout-keeps-timeout', profileId: 'other-profile', action: 'logout' });
  assert.equal(reports.at(-1).status, 'succeeded');
  assert.equal(controller.getCached().probeTimedOut, true);

  // Device flow recovers from a single transient poll TimeoutError and clears probeTimedOut on success
  mode = 'poll_timeout_once';
  await controller.startDeviceCodeLogin({ operationId: 'op-poll-retry', profileId: 'example-owner' });
  assert.equal(reports.at(-1).status, 'succeeded');
  assert.equal(controller.getCached().probeTimedOut, undefined);

  // Initial /device/code TimeoutError reports timeout instead of login_failed
  mode = 'device_timeout';
  await controller.startDeviceCodeLogin({ operationId: 'op-device-timeout', profileId: 'example-owner', force: true });
  assert.equal(reports.at(-1).status, 'timeout');

  // Disposing while a background probe is in flight does not mutate cache, warn, or fire onProfileChanged
  let profileChanges = 0;
  let releaseProbe;
  const warningsAfterDispose = [];
  const disposable = createGitHubAuthController({
    homeDir,
    env: appEnv,
    logger: { warn: (msg) => warningsAfterDispose.push(msg) },
    onProfileChanged: () => { profileChanges++; },
    execute: () => new Promise((resolve) => { releaseProbe = () => resolve(summary('example-owner')); }),
  });
  disposable.getCached();
  await nextTick();
  disposable.dispose();
  releaseProbe?.();
  await nextTick();
  await nextTick();
  assert.equal(warningsAfterDispose.length, 0);
  assert.equal(profileChanges, 0);
  assert.equal(disposable.getCached().probeTimedOut, undefined);
});

for (const engine of ['sdk', 'acp', 'cli']) {
  for (const tokenName of ['GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN']) {
    test(`GitHub-bound ${engine} preserves ${tokenName} engine authentication in a child-scoped environment`, async (t) => {
      const homeDir = fixture(t), before = process.env.GH_CONFIG_DIR;
      const tokenNames = ['GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN'];
      const parentTokens = Object.fromEntries(tokenNames.map((name) => [name, process.env[name]]));
      for (const name of tokenNames) delete process.env[name];
      process.env[tokenName] = 'PARENT_TOKEN';
      if (tokenName === 'COPILOT_GITHUB_TOKEN') process.env.GH_TOKEN = 'OTHER_TOKEN';
      t.after(() => {
        for (const name of tokenNames) {
          if (parentTokens[name] === undefined) delete process.env[name]; else process.env[name] = parentTokens[name];
        }
      });
      let captured, stopped = false;
      class Client {
        constructor(options) { captured = options; }
        async start() { throw new Error('expected child failure'); }
        async stop() { stopped = true; }
      }
      const runner = createCopilotRunner({
        engine, sessionMapPath: '', copilotBin: 'fake-copilot',
        sdkLoader: async () => ({ CopilotClient: Client }),
        spawnImpl(_binary, _args, options) {
          captured = options;
          const child = new EventEmitter();
          child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
          child.kill = () => true;
          setImmediate(() => child.emit('error', new Error('expected child failure')));
          return child;
        },
      });
      await assert.rejects(runner.runTurn({
        sessionId: `github-${engine}`, prompt: 'read', githubConfigDir: homeDir, azureConfigDir: 'azure-profile',
        workspaceDir: homeDir, member: { role: 'owner' }, onDelta() {}, onTool() {},
      }), /expected child failure/);
      assert.equal(captured.env.GH_CONFIG_DIR, homeDir);
      assert.equal(captured.env.GH_TOKEN, undefined);
      assert.equal(captured.env.GITHUB_TOKEN, undefined);
      assert.equal(captured.env.COPILOT_GITHUB_TOKEN, 'PARENT_TOKEN');
      assert.equal(captured.env.AZURE_CONFIG_DIR, 'azure-profile');
      if (engine === 'sdk') {
        assert.equal(captured.connection.kind, 'stdio');
        assert.equal(stopped, true);
      }
      assert.equal(process.env.GH_CONFIG_DIR, before);
      assert.equal(process.env[tokenName], 'PARENT_TOKEN');
    });
  }
}

test('issue-387: probeGitHubAuth classifies Go timeout errors inside state=error and auto-invalidates cache when sibling host updates hosts.yml', async (t) => {
  const homeDir = fixture(t);
  const { configDir } = resolveGitHubProfile('cloga', { homeDir, create: true });
  const hostsFile = path.join(configDir, 'hosts.yml');
  const cache = {};
  let now = 2_000_000;
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  let state = 'signed_out';
  const execute = async (_args, dir) => {
    calls += 1;
    if (dir !== configDir) return summary('');
    if (state === 'go_timeout') {
      return '{"hosts":{"github.com":[{"active":true,"login":"cloga","state":"error","error":"Get \\"https://api.github.com/\\": context deadline exceeded"}]}}';
    }
    return state === 'authenticated' ? summary('cloga') : summary('');
  };

  // 1. Initial probe before sibling host logs in -> auth_required (hosts.yml missing)
  const initial = await probeGitHubAuth({ homeDir, cache, execute, profileIds: ['cloga'], explicitOnly: true });
  assert.equal(initial.profiles[0].status, 'auth_required');
  assert.equal(calls, 0, 'missing hosts.yml skips spawning gh');

  // 2. Sibling host on same machine signs in and writes hosts.yml within TTL -> immediate re-probe!
  state = 'authenticated';
  now += 5000;
  fs.writeFileSync(hostsFile, '{"github.com":{"user":"cloga","oauth_token":"gho_sibling"}}');
  const synced = await probeGitHubAuth({ homeDir, cache, execute, profileIds: ['cloga'], explicitOnly: true });
  assert.equal(synced.profiles[0].status, 'authenticated');
  assert.equal(synced.profiles[0].login, 'cloga');
  assert.equal(calls, 1);

  // 3. Unchanged hosts.yml within TTL hits cache without re-spawning gh
  now += 5000;
  const cached = await probeGitHubAuth({ homeDir, cache, execute, profileIds: ['cloga'], explicitOnly: true });
  assert.equal(cached.profiles[0].status, 'authenticated');
  assert.equal(calls, 1);

  // 4. Go-level timeout error inside state="error" sets probeTimedOut: true
  state = 'go_timeout';
  now += 125_000;
  const timedOut = await probeGitHubAuth({ homeDir, cache, execute, profileIds: ['cloga'], explicitOnly: true });
  assert.equal(timedOut.profiles[0].status, 'error');
  assert.equal(timedOut.profiles[0].probeTimedOut, true);
  assert.equal(timedOut.probeTimedOut, true);
});

test('a sibling watches new profile directories, atomic credential writes and removal without polling', async (t) => {
  const homeDir = fixture(t), native = path.join(homeDir, 'native', 'gh');
  const changes = [];
  const options = {
    homeDir, env: { ...appEnv, GH_CONFIG_DIR: native },
    execute: async (_args, dir) => {
      try { return summary(JSON.parse(fs.readFileSync(path.join(dir, 'hosts.yml'), 'utf8'))['github.com'].user); }
      catch (error) { if (error.code === 'ENOENT') return summary(''); throw error; }
    },
  };
  const sibling = createGitHubAuthController({
    ...options, onProfileChanged: () => changes.push(sibling.getCached().profiles),
  });
  const writer = createGitHubAuthController({ ...options, deviceWait: async () => {}, deviceFetch: fixtureDeviceFetch() });
  t.after(() => { sibling.dispose(); writer.dispose(); });
  await sibling.probe();
  await writer.startDeviceCodeLogin({ operationId, profileId: 'new-team' });
  await waitFor(() => changes.at(-1)?.some((p) => p.profileId === 'new-team' && p.login === 'example-owner'),
    'sibling should discover a profile created after its watchers started');

  const { configDir } = resolveGitHubProfile('new-team', options);
  fs.writeFileSync(path.join(configDir, 'replacement.tmp'), JSON.stringify({ 'github.com': { user: 'other-owner' } }));
  fs.renameSync(path.join(configDir, 'replacement.tmp'), path.join(configDir, 'hosts.yml'));
  await waitFor(() => changes.at(-1)?.some((p) => p.profileId === 'new-team' && p.login === 'other-owner'),
    'sibling should watch atomic replacement inside the newly discovered directory');

  await writer.action({ operationId: 'logout', profileId: 'new-team', action: 'logout' });
  await waitFor(() => changes.at(-1)?.some((p) => p.profileId === 'new-team' && p.status === 'auth_required'),
    'sibling should detect deletion');

  fs.mkdirSync(native, { recursive: true });
  fs.writeFileSync(path.join(native, 'hosts.yml'), JSON.stringify({ 'github.com': { user: 'native-owner' } }));
  await waitFor(() => changes.at(-1)?.some((p) => p.profileId === 'default' && p.login === 'native-owner'),
    'sibling should watch the native CLI config even when initially missing');
});

test('native hosts.yml invalidates a warm cache when directory watching is unavailable', async (t) => {
  const homeDir = fixture(t), hostsFile = path.join(homeDir, 'hosts.yml');
  const warnings = [], changes = [];
  const controller = createGitHubAuthController({
    homeDir, env: { GH_CONFIG_DIR: homeDir },
    fsImpl: { ...fs, watch() { throw Object.assign(new Error('unsupported'), { code: 'ENOSYS' }); } },
    logger: { warn: (warning) => warnings.push(warning) },
    execute: async () => summary(fs.existsSync(hostsFile) ? 'native-owner' : ''),
    onProfileChanged: () => changes.push(controller.getCached().profiles[0]),
  });
  t.after(() => controller.dispose());
  assert.equal((await controller.probe()).profiles[0].status, 'auth_required');
  fs.writeFileSync(hostsFile, 'native fixture');
  assert.equal(controller.getCached().profiles[0].status, 'auth_required');
  await waitFor(() => changes.at(-1)?.login === 'native-owner', 'file signature should invalidate the unexpired native cache');
  assert.equal(warnings.length, 1);
});

test('active GitHub operations defer watched probes and disposal closes watchers and cancels debounce', async (t) => {
  const homeDir = fixture(t), watchers = new Map(), changes = [];
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const { configDir } = resolveGitHubProfile('watch-team', { homeDir, create: true });
  const hostsFile = path.join(configDir, 'hosts.yml');
  let probes = 0;
  const controller = createGitHubAuthController({
    homeDir, env: { GH_CONFIG_DIR: homeDir },
    fsImpl: { ...fs, watch(dir, options, changed) {
      const watcher = new EventEmitter();
      assert.equal(options.persistent, false);
      watcher.close = () => watchers.delete(dir);
      watchers.set(dir, { changed, watcher });
      return watcher;
    } },
    execute: async (_args, dir) => { probes++; return summary(dir === configDir && fs.existsSync(hostsFile) ? 'example-owner' : ''); },
    onProfileChanged: () => changes.push(controller.getCached().profiles),
    emit: ({ status }) => status === 'pending' ? pending : undefined,
  });
  t.after(() => controller.dispose());
  await controller.probe();
  const refreshing = controller.action({ operationId, profileId: 'default', action: 'refresh' });
  fs.writeFileSync(hostsFile, 'fixture');
  watchers.get(configDir).changed('rename', 'hosts.yml');
  await delay(400);
  assert.equal(probes, 1, 'watch must not spawn gh during an active operation');
  release();
  await refreshing;
  await waitFor(() => changes.at(-1)?.some((p) => p.profileId === 'watch-team' && p.status === 'authenticated'),
    'watch should replay the deferred probe after the operation');
  const before = probes;
  watchers.get(configDir).changed('change', 'hosts.yml');
  controller.dispose();
  assert.equal(watchers.size, 0);
  await delay(400);
  assert.equal(probes, before, 'dispose must cancel a queued watcher probe');
});

test('login freshly reuses a matching sibling credential, but not a different account or explicit reauthorization', async (t) => {
  const homeDir = fixture(t), reports = [];
  const profileId = 'team', { configDir } = resolveGitHubProfile(profileId, { homeDir, create: true });
  const hostsFile = path.join(configDir, 'hosts.yml');
  let codes = 0, changes = 0;
  const controller = createGitHubAuthController({
    homeDir, env: appEnv, emit: (state) => reports.push(state), onProfileChanged: () => { changes++; },
    deviceWait: async () => {},
    deviceFetch: (url, init) => {
      if (url.endsWith('/device/code')) codes++;
      return fixtureDeviceFetch()(url, init);
    },
    execute: async (_args, dir) => {
      if (dir !== configDir) return summary('');
      const file = fs.readFileSync(hostsFile, 'utf8');
      return summary(file === 'sibling' ? 'sibling-owner' : 'example-owner');
    },
  });
  t.after(() => controller.dispose());
  assert.equal((await controller.probe()).profiles.find((p) => p.profileId === profileId).status, 'auth_required');
  fs.writeFileSync(hostsFile, 'sibling');
  await controller.startDeviceCodeLogin({ operationId, profileId, expectedLogin: 'Sibling-Owner' });
  assert.deepEqual(reports.map((report) => report.status), ['pending', 'succeeded']);
  assert.equal(reports.at(-1).profile.login, 'sibling-owner');
  assert.equal(controller.getCached().profiles.find((p) => p.profileId === profileId).login, 'sibling-owner');
  assert.equal(codes, 0);
  assert.equal(changes, 1);
  assert.equal(fs.readFileSync(hostsFile, 'utf8'), 'sibling');

  await controller.startDeviceCodeLogin({ operationId: 'different-account', profileId, expectedLogin: 'example-owner' });
  assert.equal(codes, 1, 'valid credentials for a different login must not satisfy the request');
  assert.equal(reports.at(-1).profile.login, 'example-owner');
  await controller.startDeviceCodeLogin({ operationId: 'forced', profileId, force: true });
  assert.equal(codes, 2, 'explicit reauthorization must still start Device Flow');
  assert.equal(reports.at(-1).status, 'succeeded');
});

test('issue-387: heartbeat preserves authenticated profile across non-timeout network errors and does not wipe ghActiveProfiles on status=error', async (t) => {
  const profileId = 'cloga';
  const checkedAt = new Date(Date.now() + 5000).toISOString();
  let authProfile = { profileId, login: 'cloga', status: 'authenticated', host: 'github.com', checkedAt };
  let readinessProbe = { ok: false, reason: 'github_dns_failed' };
  let readinessActive = { [profileId]: null };
  const payloads = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example', hostId: 'host', hostToken: 'fixture',
    githubBindings: { 'cloga/*': profileId },
    githubAuthController: { getCached: () => ({ cliAvailable: true, checkedAt, profiles: [authProfile] }), dispose() {} },
    azureAuthController: { getCached: () => ({}), dispose() {} },
    getToolchains: () => ({
      gh: 'auth:cloga',
      ghPrOwners: ['cloga'],
      ghActiveProfiles: readinessActive,
      githubCheckedAt: Date.now() - 10_000,
      probes: { githubApi: { ...readinessProbe, profiles: { [profileId]: readinessProbe } } },
    }),
    getWorkspaceTree: () => [{ workspaceId: 'repo', git: { repo: 'cloga/web-agent-hub', remoteHost: 'github.com', pushTransport: 'https', canGitPush: true } }],
    fetchImpl: async (url, init) => {
      if (url.endsWith('/heartbeat')) payloads.push(JSON.parse(init.body));
      return { ok: true };
    },
  });
  t.after(() => bridge.stop());

  // 1. Non-timeout DNS/TLS/proxy error in readiness must NOT downgrade confirmed authenticated profile to auth_required
  await bridge.sendHeartbeat();
  assert.equal(payloads.at(-1).githubAuth.profiles[0].status, 'authenticated');
  assert.equal(payloads.at(-1).githubAuth.profiles[0].login, 'cloga');

  // 2. Transient status='error' in newer githubAuth snapshot must NOT wipe ghActiveProfiles/toolchains.gh to 'unauth'
  authProfile = { profileId, status: 'error', host: 'github.com', checkedAt };
  readinessActive = { [profileId]: 'cloga' };
  readinessProbe = { ok: true };
  await bridge.sendHeartbeat();
  assert.equal(payloads.at(-1).controlPlane.toolchains.gh, 'auth:cloga');
  assert.deepEqual(payloads.at(-1).controlPlane.ghPrOwners, ['cloga']);
});
