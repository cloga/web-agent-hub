import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { applyGitHubHttpsReadiness } from '../../shared/gitRepo.mjs';
import { runTurnPreflight } from '../../shared/hostPreflight.mjs';

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType}: newer GitHub auth revokes stale CLI absence without claiming API success`, async (t) => {
    let readiness = { gh: null, ghPrOwners: [], githubCheckedAt: 1000,
      probes: { spawnPipe: { ok: true }, githubApi: { ok: false, reason: 'gh_unavailable' } } };
    let authCheckedAt = new Date(900).toISOString();
    let profile = { profileId: 'default', status: 'auth_required', checkedAt: authCheckedAt };
    const heartbeats = [];
    const bridge = new WebAgentHubBridge({
      adapterType, hubUrl: 'https://hub.example', hostToken: 'fixture',
      getToolchains: () => readiness,
      githubAuthController: { getCached: () => ({ cliAvailable: true, checkedAt: authCheckedAt,
        profiles: [profile] }), dispose() {} },
      azureAuthController: { getCached: () => ({}), dispose() {} },
      fetchImpl: async (_url, init) => { heartbeats.push(JSON.parse(init.body)); return { ok: true }; },
      logger: { info() {}, warn() {}, error() {} },
    });
    t.after(() => bridge.stop());
    await bridge.sendHeartbeat();
    assert.equal(heartbeats.at(-1).controlPlane.probes.githubApi.reason, 'gh_unavailable', 'older auth evidence cannot supersede the probe');

    authCheckedAt = new Date(1500).toISOString();
    profile = { ...profile, checkedAt: authCheckedAt };
    await bridge.sendHeartbeat();
    assert.equal(heartbeats.at(-1).controlPlane.toolchains.gh, 'unauth');
    assert.deepEqual(heartbeats.at(-1).controlPlane.probes.githubApi, { ok: false, reason: 'github_probe_pending' });
    assert.equal(heartbeats.at(-1).controlPlane.canCreatePr, false);

    authCheckedAt = new Date(2000).toISOString();
    profile = { ...profile, login: 'example-owner', status: 'authenticated', checkedAt: authCheckedAt };
    await bridge.sendHeartbeat();
    const { controlPlane } = heartbeats.at(-1);
    assert.equal(controlPlane.toolchains.gh, 'auth:example-owner');
    assert.deepEqual(controlPlane.probes.githubApi, { ok: false, reason: 'github_probe_pending' });
    assert.equal(controlPlane.canCreatePr, false);
    assert.equal(readiness.probes.githubApi.reason, 'gh_unavailable', 'do not mutate the cached snapshot');

    readiness = { ...readiness, gh: 'auth:example-owner', ghPrOwners: ['example-owner'], githubCheckedAt: 3000,
      probes: { ...readiness.probes, githubApi: { ok: true } } };
    await bridge.sendHeartbeat();
    assert.equal(heartbeats.at(-1).controlPlane.probes.githubApi.ok, true);
    assert.equal(heartbeats.at(-1).controlPlane.canCreatePr, true);
  });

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
