import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createCopilotQuotaCollector } from '../src/copilotQuota.mjs';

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
