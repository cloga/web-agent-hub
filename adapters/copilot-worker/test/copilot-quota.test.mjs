import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createCopilotQuotaCollector } from '../src/copilotQuota.mjs';
import { createCopilotRunner } from '../src/runner.mjs';

const rpcResult = (remainingPercentage) => ({
  quotaSnapshots: { premium_interactions: { remainingPercentage, usedRequests: 10, token: 'discard' } },
});
const remaining = (collector) => collector.getSnapshot()?.quotaSnapshots.premium_interactions.remainingPercentage;

test('quota starts lazily and coalesces turns into one refresh per minute, in addition to the five-minute poll', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.UTC(2026, 11, 17) });
  let calls = 0;
  let finish;
  let stopped = 0;
  const collector = createCopilotQuotaCollector({
    createClient: () => ({
      async start() {},
      async stop() { stopped++; },
      rpc: { account: { getQuota(params) {
        assert.deepEqual(params, {});
        calls++;
        if (calls === 1) return new Promise((resolve) => { finish = resolve; });
        return rpcResult(100 - calls);
      } } },
    }),
  });
  assert.equal(collector.getSnapshot(), null);
  assert.equal(calls, 0);
  collector.start();
  await setImmediate();
  collector.afterTurn();
  collector.afterTurn();
  assert.equal(calls, 1);
  finish(rpcResult(90));
  await setImmediate();
  assert.deepEqual(collector.getSnapshot(), {
    fetchedAt: '2026-12-17T00:00:00.000Z',
    quotaSnapshots: { premium_interactions: { remainingPercentage: 90, usedRequests: 10 } },
  });
  t.mock.timers.tick(59_999);
  await setImmediate();
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(calls, 2);
  assert.equal(remaining(collector), 98);
  t.mock.timers.tick(240_000);
  await setImmediate();
  assert.equal(calls, 3);
  await collector.stop();
  t.mock.timers.tick(300_000);
  collector.afterTurn();
  await setImmediate();
  assert.equal(calls, 3);
  assert.equal(stopped, 3);
});

test('auth invalidation clears a pending account and timeout tears down its dedicated SDK client', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.UTC(2026, 11, 17) });
  const jobs = [];
  const warnings = [];
  const collector = createCopilotQuotaCollector({
    logger: { warn: (line) => warnings.push(line) },
    createClient: () => {
      const job = { aborted: false };
      jobs.push(job);
      return {
        async start() {},
        async forceStop() { job.aborted = true; },
        rpc: { account: { getQuota: () => new Promise((resolve) => { job.finish = resolve; }) } },
      };
    },
  });
  collector.start();
  await setImmediate();
  collector.invalidateAuth();
  assert.equal(collector.getSnapshot(), null);
  await setImmediate();
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].aborted, true);
  jobs[0].finish(rpcResult(90));
  await setImmediate();
  assert.equal(collector.getSnapshot(), null);
  t.mock.timers.tick(5_000);
  await setImmediate();
  assert.equal(jobs[1].aborted, true);
  assert.equal(warnings.length, 1);
  assert.equal(collector.getSnapshot(), null);
  await collector.stop();
});

test('auth failure cancels a debounced refresh left by an earlier turn', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
  let calls = 0;
  const collector = createCopilotQuotaCollector({
    createClient: () => ({
      async start() {},
      async stop() {},
      rpc: { account: { getQuota: async () => rpcResult(100 - ++calls) } },
    }),
  });
  t.after(() => collector.stop());
  collector.start();
  await setImmediate();
  t.mock.timers.tick(30_000);
  collector.afterTurn();
  collector.invalidateAuth(false);
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.equal(collector.getSnapshot(), null);
  assert.equal(calls, 1, 'no RPC at the cancelled post-turn deadline');
  t.mock.timers.tick(240_000);
  await setImmediate();
  assert.equal(calls, 2, 'the periodic refresh is still active');
});

for (const elapsed of [30_000, 60_001]) {
  test(`SDK turn auth failure at +${elapsed}ms does not schedule or call the quota RPC`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
    let quotaCalls = 0;
    const sdk = {
      CopilotClient: class {
        rpc = { account: { getQuota: async () => rpcResult(100 - ++quotaCalls) } };
        async start() {}
        async stop() {}
        async createSession() {
          return {
            sessionId: 'quota-auth-fixture',
            on() { return () => {}; },
            async sendAndWait() { throw new Error('This session is not signed in.'); },
          };
        }
      },
    };
    const runner = createCopilotRunner({
      engine: 'sdk', copilotBin: 'fake-copilot', sessionMapPath: '', sdkLoader: async () => sdk,
      logger: { log() {}, warn() {}, error() {} },
    });
    t.after(() => runner.stop());
    runner.startQuotaPolling(sdk);
    await setImmediate();
    assert.equal(runner.getCopilotQuota()?.quotaSnapshots.premium_interactions.remainingPercentage, 99);
    t.mock.timers.tick(elapsed);
    await assert.rejects(runner.runTurn({
      prompt: 'fixture', sessionId: 'quota-auth', turnId: 'turn', member: { role: 'owner' },
    }), { authRequired: { kind: 'copilot' } });
    await setImmediate();
    assert.equal(runner.getCopilotQuota(), null);
    assert.equal(quotaCalls, 1, 'no immediate account RPC');
    t.mock.timers.tick(60_000);
    await setImmediate();
    assert.equal(quotaCalls, 1, 'no delayed account RPC');
    await runner.invalidateAuthCache();
    await setImmediate();
    assert.equal(quotaCalls, 2, 'successful sign-in refreshes the account');
  });
}

test('missing quota RPC and auth errors are unavailable without leaking exception details', async () => {
  let attempt = 0;
  const warnings = [];
  const collector = createCopilotQuotaCollector({
    logger: { warn: (line) => warnings.push(line) },
    createClient: () => ({
      async start() {},
      async stop() {},
      ...(++attempt === 1 ? {} : { rpc: { account: { async getQuota() { throw new Error('401 Bearer secret'); } } } }),
    }),
  });
  collector.start();
  await setImmediate();
  assert.equal(collector.getSnapshot(), null);
  collector.invalidateAuth();
  await setImmediate();
  assert.equal(collector.getSnapshot(), null);
  assert.ok(warnings.every((line) => !line.includes('secret')));
  await collector.stop();
});

test('a stalled quota cleanup cannot block worker shutdown or start another quota client', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
  let created = 0;
  let stopping = 0;
  let releaseCleanup;
  const cleanup = new Promise((resolve) => { releaseCleanup = resolve; });
  t.after(releaseCleanup);
  const warnings = [];
  const collector = createCopilotQuotaCollector({
    logger: { warn: (line) => warnings.push(line) },
    createClient: () => {
      created++;
      return {
        async start() {},
        async forceStop() { stopping++; await cleanup; },
        rpc: { account: { getQuota: async () => rpcResult(90) } },
      };
    },
  });
  collector.start();
  await setImmediate();
  assert.equal(stopping, 1, 'the dedicated SDK client is being disposed');
  collector.invalidateAuth();
  collector.afterTurn();
  t.mock.timers.tick(300_000);
  assert.equal(created, 1, 'keep the retiring client single-flight');
  let stopped = false;
  const shutdown = collector.stop().then(() => { stopped = true; });
  t.mock.timers.tick(5_000);
  await setImmediate();
  assert.equal(stopped, true, 'cleanup must not block worker stop/drain indefinitely');
  assert.equal(warnings.length, 1);
  assert.equal(collector.getSnapshot(), null);
  releaseCleanup();
  await shutdown;
  await setImmediate();
  assert.equal(created, 1, 'no auth retry after stop');
});
