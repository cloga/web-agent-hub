import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  validateGitHubProfileId, resolveGitHubProfile, githubChildEnvironment, probeGitHubAuth,
  parseGitHubDeviceCode, resolveGitHubProfileForRepo, annotateGitHubPrompt, createGitHubAuthController,
  launchGitHubProcess, resolveGhExecutable,
} from '../../shared/githubAuth.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { createCopilotRunner } from '../src/runner.mjs';

const operationId = '11111111-2222-3333-4444-555555555555';
const summary = (login = 'example-owner') => JSON.stringify({ hosts: { 'github.com': login
  ? [{ active: true, state: 'success', login, oauth_token: 'PRIVATE_TOKEN', token: 'SECRET' }] : [] } });
function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-github-test-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  return homeDir;
}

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
  resolveGitHubProfile('example-owner', { homeDir, create: true });
  resolveGitHubProfile('alice_microsoft', { homeDir, create: true });
  let calls = 0;
  const execute = async (args, dir) => {
    calls++;
    assert.deepEqual(args, ['auth', 'status', '--active', '--hostname', 'github.com', '--json', 'hosts']);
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
  assert.equal(calls, 7);
});

test('probe reports no account, malformed output, unavailable CLI and network failures without secrets', async (t) => {
  const homeDir = fixture(t);
  const cases = [
    [async () => summary(''), 'auth_required', true],
    [async () => '{"hosts":{}}', 'auth_required', true],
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

test('device parser accepts only the canonical URL and a complete eight-character code across chunks', () => {
  assert.deepEqual(parseGitHubDeviceCode('\u001b[33m! First copy your one-time code: ABCD-1234\nOpen https://github.com/login/device\n'),
    { verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234' });
  for (const uri of ['https://evil.test/login/device', 'https://github.com.evil.test/login/device',
    'https://user:pass@github.com/login/device', 'https://github.com/login/device?token=SECRET',
    'https://github.com/login/device#secret', 'https://github.com:443/login/device', 'http://github.com/login/device']) {
    assert.equal(parseGitHubDeviceCode(`code: ABCD-1234\nOpen ${uri}\n`), null);
  }
  for (const code of ['ABCD-123', 'ABCD-12345 ', 'ABCD1234 ', 'ABCD-1234']) {
    assert.equal(parseGitHubDeviceCode(`https://github.com/login/device code: ${code}`), null);
  }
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
  const unknown = annotateGitHubPrompt('read', { profileId: 'work' }, { homeDir });
  assert.match(unknown, /expected login: verify before writes/);
  assert.doesNotMatch(unknown, /expected login: work/);
});

test('device login streams only safe progress, uses isolated file storage and cancels its own process', async (t) => {
  const homeDir = fixture(t), reports = [];
  let settings, args, finish, cancelled = false;
  const controller = createGitHubAuthController({
    homeDir, env: { GH_TOKEN: 'SECRET', GITHUB_TOKEN: 'PRIVATE' }, emit: async (state) => reports.push(state),
    launch(argv, options) {
      args = argv; settings = options;
      return { completion: new Promise((resolve) => { finish = resolve; }),
        cancel() { cancelled = true; finish({ code: null, cancelled: true }); } };
    },
  });
  t.after(() => controller.dispose());
  const running = controller.startDeviceCodeLogin({ operationId, profileId: 'example-owner' });
  await new Promise(setImmediate);
  assert.deepEqual(args, ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web', '--insecure-storage']);
  assert.equal(settings.captureStdout, false);
  assert.equal(settings.env.GH_TOKEN, undefined);
  assert.equal(settings.env.GITHUB_TOKEN, undefined);
  assert.equal(settings.env.GH_CONFIG_DIR, resolveGitHubProfile('example-owner', { homeDir }).configDir);
  settings.onData('First copy your one-time code: ABCD-12');
  settings.onData('34');
  settings.onData('\nOpen https://github.com/login/de');
  assert.equal(reports.at(-1).status, 'pending');
  settings.onData('vice\nBearer SECRET');
  await new Promise(setImmediate);
  assert.equal(reports.at(-1).status, 'awaiting_device_login');
  assert.equal(reports.at(-1).userCode, 'ABCD-1234');
  assert.ok(Date.parse(reports.at(-1).expiresAt) > Date.now());
  await assert.rejects(controller.startDeviceCodeLogin({ operationId: 'other', profileId: 'work' }), /busy/);
  assert.equal(controller.cancel({ operationId }), true);
  await running;
  assert.equal(cancelled, true);
  assert.equal(reports.at(-1).status, 'cancelled');
  assert.doesNotMatch(JSON.stringify(reports), /SECRET|PRIVATE|Bearer|stdout|token/);
  await assert.rejects(controller.startDeviceCodeLogin({ operationId, profileId: 'example-owner' }), /replayed/);
});

test('default login/logout, traversal and non-GitHub login targets are rejected without spawning', async (t) => {
  const controller = createGitHubAuthController({ homeDir: fixture(t), launch() { assert.fail('must not spawn'); } });
  t.after(() => controller.dispose());
  for (const profileId of ['default', '../escape', '..\\escape']) {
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
  assert.equal(fs.readFileSync(path.join(native, 'hosts.yml'), 'utf8'), 'GLOBAL_UNTOUCHED');
  assert.ok(calls.every(({ args }) => args[1] !== 'logout'));
});

test('successful login verifies the new account and reports a sanitized profile', async (t) => {
  const reports = [];
  const controller = createGitHubAuthController({
    homeDir: fixture(t), execute: async () => summary(), emit: async (state) => reports.push(state),
    launch: () => ({ completion: Promise.resolve({ code: 0 }), cancel() {} }),
  });
  t.after(() => controller.dispose());
  await controller.startDeviceCodeLogin({ operationId, profileId: 'example-owner' });
  assert.equal(reports.at(-1).status, 'succeeded');
  assert.equal(reports.at(-1).profile.login, 'example-owner');
  assert.doesNotMatch(JSON.stringify(reports), /SECRET|PRIVATE|token/);
});

for (const [result, status] of [
  [{ code: null, timedOut: true, cancelled: true }, 'timeout'],
  [{ code: 1, stdout: 'Bearer SECRET' }, 'login_failed'],
  [{ code: null, error: 'GITHUB_CLI_UNAVAILABLE' }, 'cli_unavailable'],
  [{ code: null, terminationUnconfirmed: true }, 'login_failed'],
]) {
  test(`login reports ${status} with bounded, secret-free terminal output`, async (t) => {
    const reports = [];
    const controller = createGitHubAuthController({ homeDir: fixture(t), emit: async (state) => reports.push(state),
      launch: () => ({ completion: Promise.resolve(result), cancel() {} }) });
    t.after(() => controller.dispose());
    await controller.startDeviceCodeLogin({ operationId, profileId: 'example-owner' });
    assert.equal(reports.at(-1).status, status);
    assert.doesNotMatch(JSON.stringify(reports), /SECRET|Bearer|stdout/);
    if (result.terminationUnconfirmed) {
      await assert.rejects(controller.startDeviceCodeLogin({ operationId: 'retry', profileId: 'example-owner' }), /busy|unconfirmed/);
    }
  });
}

test('cancellation before start prevents any login process and delivery failures fail closed', async (t) => {
  const reports = [];
  const controller = createGitHubAuthController({ homeDir: fixture(t), emit: async (state) => reports.push(state),
    launch() { assert.fail('pre-cancelled login must not spawn'); } });
  t.after(() => controller.dispose());
  controller.cancel({ operationId });
  await controller.startDeviceCodeLogin({ operationId, profileId: 'example-owner' });
  assert.equal(reports.at(-1).status, 'cancelled');
  const failed = createGitHubAuthController({ homeDir: fixture(t), emit() { throw new Error('SECRET'); },
    launch() { assert.fail('unreported login must not spawn'); } });
  t.after(() => failed.dispose());
  await assert.rejects(failed.startDeviceCodeLogin({ operationId, profileId: 'example-owner' }), /delivery failed/);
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
      assert.match(turn.prompt, /expected login: example-owner/);
    }
    const notifications = posts.filter(({ url }) => url.endsWith('/status'));
    assert.equal(notifications.length, 1);
    assert.deepEqual(notifications[0].body, { sessionId: 'session', turnId: 'first', hostId: 'host1', profileId: 'example-owner',
      repo: 'example-owner/web-agent-hub', status: 'auth_required',
      login: 'example-owner',
      message: 'GitHub profile authentication is required. Read-only conversation can continue.' });
    assert.equal(warnings.length, 0, 'Part 2 status endpoint 404 is a silent downgrade');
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
  // Translate simulated Windows paths at the fixture filesystem boundary.
  const nativePath = (file) => path.normalize(file.replaceAll('\\', '/'));
  const fsImpl = {
    statSync: (file) => fs.statSync(nativePath(file)),
    accessSync: (file, mode) => fs.accessSync(nativePath(file), mode),
    readdirSync: (dir, options) => fs.readdirSync(nativePath(dir), options),
  };
  const resolveWindowsGh = (env) => resolveGhExecutable({ platform: 'win32', env, fsImpl });
  const progFiles = path.join(root, 'Program Files');
  const ghStandard = path.join(progFiles, 'GitHub CLI', 'gh.exe');
  fs.mkdirSync(path.dirname(ghStandard), { recursive: true });
  fs.writeFileSync(ghStandard, 'stub');
  const foundStandard = resolveWindowsGh({ PATH: '', ProgramFiles: progFiles });
  assert.equal(foundStandard.command, path.win32.normalize(ghStandard));

  const localAppData = path.join(root, 'LocalAppData');
  const olderBundled = path.join(localAppData, 'copilot-desktop-gh-2.60.0', 'gh.exe');
  const newerBundled = path.join(localAppData, 'copilot-desktop-gh-2.89.0', 'gh.exe');
  for (const p of [olderBundled, newerBundled]) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'stub');
  }
  const foundBundled = resolveWindowsGh({ PATH: '', LOCALAPPDATA: localAppData });
  assert.equal(foundBundled.command, path.win32.normalize(newerBundled));

  const fallback = resolveWindowsGh({
    PATH: '', ProgramFiles: path.join(root, 'empty'), LOCALAPPDATA: path.join(root, 'empty-local'),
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
