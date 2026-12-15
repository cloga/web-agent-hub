import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { applyGitHubHttpsReadiness } from '../../shared/gitRepo.mjs';
import { probeGitHubApi, probeSpawnPipe, runTurnPreflight } from '../../shared/hostPreflight.mjs';

const timeoutError = () => Object.assign(new Error('private diagnostic'), { code: 'ETIMEDOUT' });

function boundTurn(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wah-cold-preflight-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDir = path.join(root, '.web-agent-hub', 'gh-profiles', 'work');
  fs.mkdirSync(configDir, { recursive: true });
  const githubTaskContext = { profileId: 'work', repo: 'example-owner/project' };
  return { input: { taskType: 'implementation', workspaceDir: root, githubTaskContext, githubProfileOptions: { homeDir: root } },
    expected: { ok: true, githubTaskContext: { ...githubTaskContext, configDir } },
    env: { WEB_AGENT_HUB_GIT_BIN: process.execPath } }; // All subprocess calls use a stub.
}

test('standalone pipe and API probes allow bounded cold starts', () => {
  let pipeTimeout, apiTimeout;
  const pipe = probeSpawnPipe({ execFileSyncImpl(_file, _args, options) {
    pipeTimeout = options.timeout;
    if (pipeTimeout < 2500) throw timeoutError();
    return 'ok';
  } });
  const api = probeGitHubApi({ ghBinary: 'fixture-gh', env: {}, execFileSyncImpl(_file, _args, options) {
    apiTimeout = options.timeout;
    if (apiTimeout < 4500) throw timeoutError();
    return 'HTTP/2.0 200 OK';
  } });
  assert.deepEqual(pipe, { ok: true });
  assert.deepEqual(api, { ok: true });
  assert.ok(pipeTimeout <= 5000 && apiTimeout <= 5000);
});

test('bound turn shares one five-second deadline across cold pipe, git and gh', async (t) => {
  const { input, expected, env } = boundTurn(t);
  let clock = 0;
  t.mock.method(Date, 'now', () => clock);
  const timeouts = [];
  const result = await runTurnPreflight(input, { env, execFileSyncImpl(_file, _args, { timeout }) {
    const index = timeouts.push(timeout) - 1;
    const cost = [2500, 1000, 1000][index];
    if (timeout < cost) throw timeoutError();
    clock += cost;
    return ['ok', 'git version 2.47.0', 'gh version 2.62.0'][index];
  } });
  assert.deepEqual(result, expected);
  assert.equal(timeouts.length, 3);
  for (const [index, limit] of [5000, 2500, 1500].entries()) assert.ok(timeouts[index] <= limit);
});

test('bound turn reports missing gh only for a missing executable, never for a timeout or denied launch', async (t) => {
  const { input, env } = boundTurn(t);
  for (const [code, reason] of [['ENOENT', 'gh_unavailable'], ['ETIMEDOUT', 'github_etimedout'],
    ['EPERM', 'github_eperm'], ['EACCES', 'github_eacces'], ['UNKNOWN', 'github_api_failed']]) {
    const result = await runTurnPreflight(input, { env, execFileSyncImpl(_file, args, options) {
      if (args[0] === '-e') return 'ok';
      if (!options.env.GH_CONFIG_DIR) return 'git version 2.47.0';
      throw Object.assign(new Error('private diagnostic'), { code, stderr: 'private path or credentials' });
    } });
    assert.deepEqual(result, { ok: false, reason });
  }
});

test('API launch failures and GitHub network errors retain distinct, safe reasons', () => {
  for (const [error, reason] of [[{ code: 'ENOENT' }, 'github_enoent'], [{ code: 'ETIMEDOUT' }, 'github_etimedout'],
    [{ stderr: 'dial tcp: i/o timeout' }, 'github_etimedout'], [{ stderr: 'dial tcp: lookup api.github.com: no such host' }, 'github_dns_failed']]) {
    const result = probeGitHubApi({ ghBinary: 'fixture-gh', env: {}, execFileSyncImpl() {
      throw Object.assign(new Error('private diagnostic'), { ...error, stderr: `${error.stderr || ''}\nprivate credentials` });
    } });
    assert.deepEqual(result, { ok: false, reason });
  }
});

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType}: a GitHub context with no bindings still requires that profile locally`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-context-preflight-'));
    const events = [];
    let starts = 0;
    const bridge = new WebAgentHubBridge({
      adapterType, workspacesMap: { owner: root }, githubAuthOptions: { homeDir: root, env: {} },
      runTurnPreflightImpl(input) {
        return runTurnPreflight(input, { execFileSyncImpl(_file, args) {
          return args[0] === '-e' ? 'ok' : 'git version 2.47.0';
        } });
      },
      runner: { async runTurn() { starts++; return { text: 'Unexpected' }; } },
      fetchImpl: async () => ({ ok: true }),
      logger: { info() {}, warn() {}, error() {} },
    });
    t.after(() => { bridge.stop(); fs.rmdirSync(root); });
    bridge.publishToSession = (_sid, type, _tid, payload) => { if (type === 'turn.error') events.push(payload); };
    await bridge._runTurn({ sessionId: 'hub', turnId: 'write', payload: {
      prompt: 'Task', executionMode: 'autopilot', taskType: 'implementation',
      member: { role: 'owner', memberId: 'owner' },
      githubContext: { repo: 'example-owner/project', profileId: 'missing-profile' },
    } });
    assert.equal(starts, 0);
    assert.equal(events[0]?.reason, 'github_profile_unavailable');
  });

  test(`${adapterType}: a first write order provisions the default member workspace, not a missing project path`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-default-workspace-'));
    const memberWorkspace = path.join(root, 'owner');
    const projectWorkspace = path.join(root, 'missing-project');
    const runnerWorkspaces = [], errors = [];
    const bridge = new WebAgentHubBridge({
      adapterType, workspacesBaseRoot: root,
      runTurnPreflightImpl(input) {
        return runTurnPreflight(input, { execFileSyncImpl(_file, args) {
          if (args[0] === '-e') return 'ok';
          assert.deepEqual(args, ['--version']);
          return 'git version 2.47.0';
        } });
      },
      runner: { async runTurn({ workspaceDir }) { runnerWorkspaces.push(workspaceDir); return { text: 'Done' }; } },
      fetchImpl: async () => ({ ok: true }),
      logger: { info() {}, warn() {}, error() {} },
    });
    t.after(() => { bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
    bridge.publishToSession = (_sid, type, _tid, payload) => { if (type === 'turn.error') errors.push(payload); };
    const turn = (turnId, overrides) => bridge._runTurn({ sessionId: 'hub', turnId, payload: {
      prompt: 'Task', executionMode: 'autopilot', taskType: 'implementation',
      member: { role: 'owner', memberId: 'owner' }, ...overrides,
    } });

    assert.equal(fs.existsSync(memberWorkspace), false);
    await turn('implicit');
    assert.deepEqual(errors, []);
    assert.deepEqual(runnerWorkspaces, [memberWorkspace]);
    assert.ok(fs.statSync(memberWorkspace).isDirectory());

    await turn('explicit', { workspacePath: projectWorkspace, requireWorkspacePath: true });
    assert.equal(errors.length, 1);
    assert.equal(errors[0].reason, 'workspace_missing');
    assert.equal(fs.existsSync(projectWorkspace), false);
    assert.deepEqual(runnerWorkspaces, [memberWorkspace]);
  });

  test(`${adapterType}: a write preflight pipe failure returns before the runner; readonly and Ask still run`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-bridge-preflight-'));
    const events = [], saved = [], calls = [];
    let preflightCalls = 0;
    const bridge = new WebAgentHubBridge({
      adapterType, workspacesMap: { owner: root, family: root },
      runTurnPreflightImpl(input) {
        preflightCalls++;
        return runTurnPreflight(input, { execFileSyncImpl() {
          throw Object.assign(new Error('private credentials'), { code: 'EPERM' });
        } });
      },
      runner: { async runTurn(ctx) { calls.push(ctx); return { text: 'Read completed' }; } },
      fetchImpl: async (_url, req) => { saved.push(JSON.parse(req.body)); return { ok: true, json: async () => ({}) }; },
      logger: { info() {}, warn() {}, error() {} },
    });
    t.after(() => { bridge.stop(); fs.rmdirSync(root); });
    bridge.publishToSession = (_sid, type, _tid, payload) => events.push({ type, payload });
    const turn = (turnId, overrides) => bridge._runTurn({ sessionId: 'hub', turnId, payload: {
      prompt: 'Task', reportFailureToHub: true, ...overrides,
    } });
    await turn('write', { executionMode: 'autopilot', taskType: 'implementation',
      workOrderId: 'order', workOrderRoomId: 'room', workOrderAppendId: 'append' });
    assert.equal(calls.length, 0);
    assert.equal(bridge.hasActiveWork(), false);
    const error = events.find(({ type }) => type === 'turn.error').payload;
    assert.equal(error.code, 'INFRA_PREFLIGHT_FAILED');
    assert.equal(error.reason, 'spawn_eperm');
    assert.equal(error.zeroSideEffect, true);
    assert.equal(saved[0].failurePhase, 'pre_start');
    assert.deepEqual(saved[0].deliveryBinding,
      { workOrderId: 'order', workOrderAppendId: 'append', roomId: 'room', sessionId: 'hub', turnId: 'write' });
    assert.match(saved[0].error, /^\[WORK_ORDER_BLOCKED\] \[INFRA_PREFLIGHT_FAILED\] spawn_eperm:/);
    assert.doesNotMatch(JSON.stringify([saved, events]), /private credentials/);
    await turn('readonly', { executionMode: 'readonly', taskType: 'implementation' });
    await turn('review', { executionMode: 'autopilot', taskType: 'review' });
    await turn('no-tools', { executionMode: 'no_tools' });
    await bridge._handleSuperMasterAsk({ payload: { runId: 'ask', prompt: 'Question' } });
    assert.equal(preflightCalls, 1);
    assert.equal(calls.length, 4);
    assert.equal(calls[0].executionMode, 'readonly');
    assert.equal(calls[2].executionMode, 'no_tools');
    assert.equal(calls[3].isSuperMasterAsk, true);
  });
}

test('only the legacy HTTPS auth warning can be cleared by a healthy managed profile', () => {
  const base = { remoteHost: 'github.com', pushTransport: 'https', pushHealth: 'warning', canGitPush: false,
    pushHealthReason: 'gh 未安装或未登录 github.com，HTTPS 推送与 PR 操作可能受阻' };
  const ready = { profileId: 'work', profileReady: true };
  for (const [overrides, probes, expected] of [
    [{}, undefined, 'ok'],
    [{}, { githubApi: { ok: true, reason: 'rate_limited' } }, 'ok'],
    [{ pushHealth: 'blocked', pushHealthReason: 'proxy_rewrite' }, undefined, 'blocked'],
    [{ pushHealthReason: 'owner_mismatch' }, undefined, 'warning'],
    [{}, { spawnPipe: { ok: false, reason: 'spawn_eperm' } }, 'warning'],
    [{}, { githubApi: { ok: true, profiles: { work: { ok: false, reason: 'github_unauthorized' } } } }, 'warning'],
  ]) {
    const git = { ...base, ...overrides };
    applyGitHubHttpsReadiness(git, { ...ready, probes });
    assert.equal(git.pushHealth, expected);
    assert.equal(git.canGitPush, expected === 'ok');
  }
});

test('default HTTPS Git push cannot inherit API health from another profile', () => {
  const probes = { githubApi: { ok: true, profiles: {
    default: { ok: false, reason: 'github_unauthorized' }, release: { ok: true },
  } } };
  for (const profileId of [undefined, 'default', 'release']) {
    const git = { remoteHost: 'github.com', pushTransport: 'https', pushHealth: 'ok', canGitPush: true, canCreatePr: true };
    applyGitHubHttpsReadiness(git, { profileId, probes });
    const healthy = profileId === 'release';
    assert.equal(git.pushHealth, healthy ? 'ok' : 'warning');
    assert.equal(git.canGitPush, healthy);
    assert.equal(git.canCreatePr, healthy);
    assert.equal(git.pushHealthReason, healthy ? undefined : 'github_unauthorized');
  }
});
