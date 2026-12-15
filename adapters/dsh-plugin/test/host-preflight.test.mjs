import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { applyGitHubHttpsReadiness } from '../../shared/gitRepo.mjs';
import { runTurnPreflight } from '../../shared/hostPreflight.mjs';

for (const adapterType of ['dsh', 'copilot-cli']) {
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
    await turn('write', { executionMode: 'autopilot', taskType: 'implementation' });
    assert.equal(calls.length, 0);
    assert.equal(bridge.hasActiveWork(), false);
    const error = events.find(({ type }) => type === 'turn.error').payload;
    assert.equal(error.code, 'INFRA_PREFLIGHT_FAILED');
    assert.equal(error.reason, 'spawn_eperm');
    assert.equal(error.zeroSideEffect, true);
    assert.equal(saved[0].failurePhase, 'pre_start');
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
