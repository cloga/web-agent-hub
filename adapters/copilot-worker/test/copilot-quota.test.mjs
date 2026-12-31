import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  assert.equal(jobs[1].aborted, false, 'keep the probe alive beyond the previous deadline');
  t.mock.timers.tick(20_000);
  await setImmediate();
  assert.equal(jobs[1].aborted, true);
  assert.deepEqual(warnings, ['[copilot-worker] Copilot account quota unavailable (account.getQuota): timed out after 25000ms.']);
  assert.equal(collector.getSnapshot(), null);
  await collector.stop();
});

test('slow quota succeeds and transient refresh failures keep the last snapshot until auth invalidation', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
  let calls = 0;
  let finish;
  const available = [];
  const warnings = [];
  const collector = createCopilotQuotaCollector({
    logger: { warn: (line) => warnings.push(line) },
    onAvailable: () => { available.push(remaining(collector)); },
    createClient: () => ({
      async start() {},
      async forceStop() {},
      rpc: { account: { async getQuota() {
        switch (++calls) {
          case 1:
          case 3: return new Promise((resolve) => { finish = resolve; });
          case 2: throw Object.assign(new Error('fetch failed: Bearer short credential=private'), { code: 'ECONNRESET' });
          default: return rpcResult(80);
        }
      } } },
    }),
  });
  t.after(() => collector.stop());
  collector.start();
  await setImmediate();
  t.mock.timers.tick(16_000);
  finish(rpcResult(90));
  await setImmediate();
  const last = collector.getSnapshot();
  assert.equal(remaining(collector), 90);
  assert.deepEqual(available, [90]);

  t.mock.timers.tick(300_000);
  await setImmediate();
  assert.equal(collector.getSnapshot(), last);
  t.mock.timers.tick(300_000);
  await setImmediate();
  t.mock.timers.tick(25_000);
  await setImmediate();
  assert.equal(collector.getSnapshot(), last);
  assert.deepEqual(warnings, [
    '[copilot-worker] Copilot account quota unavailable (account.getQuota): fetch failed, code ECONNRESET.',
    '[copilot-worker] Copilot account quota unavailable (account.getQuota): timed out after 25000ms.',
  ]);
  collector.invalidateAuth();
  assert.equal(collector.getSnapshot(), null);
  await setImmediate();
  assert.deepEqual(available, [90, 80]);
  assert.equal(remaining(collector), 80);

  t.mock.timers.tick(300_000);
  await setImmediate();
  assert.deepEqual(available, [90, 80], 'periodic successes do not request another heartbeat');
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
      engine: 'sdk', copilotBin: 'fake-copilot', configDir: path.join(os.tmpdir(), 'wah-quota-auth-fixture-empty'),
      sessionMapPath: '', sdkLoader: async () => sdk,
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

test('missing quota RPC, invalid response, and startup auth errors are diagnosed without exception details', async () => {
  let attempt = 0;
  const warnings = [];
  const collector = createCopilotQuotaCollector({
    logger: { warn: (line) => warnings.push(line) },
    createClient: () => {
      const current = ++attempt;
      return {
        async start() {
          if (current === 3) throw new Error('401 Unauthorized Bearer secret\npassword=short');
        },
        async stop() {},
        ...(current === 2 ? { rpc: { account: { async getQuota() { return { token: 'secret' }; } } } } : {}),
      };
    },
  });
  collector.start();
  await setImmediate();
  assert.equal(collector.getSnapshot(), null);
  collector.invalidateAuth();
  await setImmediate();
  assert.equal(collector.getSnapshot(), null);
  collector.invalidateAuth();
  await setImmediate();
  assert.equal(collector.getSnapshot(), null);
  assert.deepEqual(warnings, [
    '[copilot-worker] Copilot account quota unavailable (account.getQuota): RPC not supported by this SDK.',
    '[copilot-worker] Copilot account quota unavailable (snapshot): empty quota snapshot.',
    '[copilot-worker] Copilot account quota unavailable (start): Unauthorized, HTTP 401.',
  ]);
  await collector.stop();
});

test('opaque quota startup failures are bounded without retrying an attempted primary or hiding classified errors', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
  const warnings = [];
  const launches = [];
  let failure = new Error('Runtime startup failed with fixture-sensitive detail');
  const collector = createCopilotQuotaCollector({
    listAccounts: () => ['example'],
    getActiveAccount: () => 'example',
    logger: { warn: (line) => warnings.push(line) },
    createClient: (account) => ({
      async start() { launches.push(account); if (failure) throw failure; },
      async forceStop() {},
      rpc: { account: { getQuota: async () => rpcResult(80) } },
    }),
  });
  t.after(() => collector.stop());
  collector.start();
  await setImmediate();
  t.mock.timers.tick(300_000);
  await setImmediate();
  assert.deepEqual(launches, ['example', 'example'], 'one primary startup per cycle; no duplicate default probe');
  assert.equal(collector.getSnapshot(), null);
  assert.deepEqual(warnings, [
    '[copilot-worker] Copilot account quota unavailable (start): optional SDK probe could not start; this does not indicate sign-out.',
  ]);

  for (const [error, diagnosis] of [
    [new Error('401 Unauthorized Bearer fixture-secret'), 'Unauthorized, HTTP 401'],
    ...['EBUSY', 'EPERM'].map((code) => [Object.assign(new Error('fixture-private-path'), { code }), `code ${code}`]),
  ]) {
    failure = error;
    t.mock.timers.tick(300_000);
    await setImmediate();
    assert.equal(warnings.at(-1), `[copilot-worker] Copilot account quota unavailable (start): ${diagnosis}.`);
    assert.equal(launches.at(-1), 'example');
    assert.equal(collector.getSnapshot(), null);
  }
  assert.equal(warnings.length, 4);
  failure = null;
  collector.invalidateAuth();
  await setImmediate();
  assert.equal(remaining(collector), 80);

  const before = warnings.length;
  failure = new Error('Opaque startup failure again');
  t.mock.timers.tick(300_000);
  await setImmediate();
  assert.equal(remaining(collector), 80);
  assert.equal(warnings.length, before + 1, 'a new failure after recovery is diagnosable');
  assert.match(warnings.at(-1), /optional SDK probe could not start/);
});

test('quota warning state follows the logical account across default fallback, casing and roster changes', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
  let accounts = ['secondary'];
  const launches = [];
  const warnings = [];
  const collector = createCopilotQuotaCollector({
    listAccounts: () => accounts,
    getActiveAccount: () => 'Primary',
    logger: { warn: (line) => warnings.push(line) },
    createClient: (account) => ({
      async start() {
        launches.push(account);
        throw new Error('Opaque SDK startup failure');
      },
      async forceStop() {},
    }),
  });
  t.after(() => collector.stop());
  collector.start();
  await setImmediate();
  assert.deepEqual(launches, ['secondary', ''], 'default probe is needed when primary is not listed');
  assert.deepEqual(warnings.map((line) => line.split(' unavailable')[0]), [
    '[copilot-worker] Copilot quota for @secondary', '[copilot-worker] Copilot account quota',
  ]);
  assert.ok(warnings.every((line) => line.includes('optional SDK probe could not start')));

  accounts = ['PRIMARY'];
  t.mock.timers.tick(300_000);
  await setImmediate();
  assert.deepEqual(launches.splice(0), ['secondary', '', 'PRIMARY']);
  assert.equal(warnings.length, 2, 'named primary shares the default probe warning state despite casing');

  accounts = ['primary', 'SECONDARY'];
  t.mock.timers.tick(300_000);
  await setImmediate();
  assert.deepEqual(launches, ['primary', 'SECONDARY']);
  assert.equal(warnings.length, 3, 'a removed account does not keep stale warning state when it returns');
  assert.match(warnings.at(-1), /@SECONDARY.*optional SDK probe could not start/);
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

test('multi-account quota collector fetches per-account byAccount snapshots without duplicating active account', async () => {
  const calls = [];
  const collector = createCopilotQuotaCollector({
    logger: { warn() {} },
    listAccounts: () => ['cloga', 'lochen_microsoft'],
    getActiveAccount: () => 'cloga',
    createClient: (account) => {
      calls.push(account);
      const pct = account === 'lochen_microsoft' ? 49.7 : 24;
      return {
        async start() {},
        async forceStop() {},
        rpc: { account: { getQuota: async () => rpcResult(pct) } },
      };
    },
  });
  collector.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const snap = collector.getSnapshot();
  assert.deepEqual(calls, ['cloga', 'lochen_microsoft']);
  assert.equal(snap.quotaSnapshots.premium_interactions.remainingPercentage, 24);
  assert.equal(snap.account, 'cloga');
  assert.equal(snap.byAccount.cloga.quotaSnapshots.premium_interactions.remainingPercentage, 24);
  assert.equal(snap.byAccount.lochen_microsoft.quotaSnapshots.premium_interactions.remainingPercentage, 49.7);
  await collector.stop();
});

test('multi-account quota retains cached per-account snapshots across transient failures, prunes removed accounts, and isolates per-account timeouts (#1340)', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.UTC(2026, 11, 30, 12, 0, 0) });
  let accounts = ['cloga', 'lochen_microsoft'];
  let cycle = 0;
  const warnings = [];
  const collector = createCopilotQuotaCollector({
    logger: { warn: (line) => warnings.push(line) },
    listAccounts: () => accounts,
    getActiveAccount: () => 'cloga',
    createClient: (account) => {
      if (account === 'cloga') cycle += 1;
      if (cycle === 2 && account === 'lochen_microsoft') {
        throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      }
      return {
        async start() {},
        async forceStop() {},
        rpc: { account: { getQuota: async () => {
          if (cycle === 3 && account === 'cloga') return new Promise(() => {}); // stall only primary
          if (account === 'lochen_microsoft') return rpcResult(cycle === 1 ? 17.7 : 16.5);
          return rpcResult(cycle === 1 ? 4 : 3.5);
        } } },
      };
    },
  });
  t.after(() => collector.stop());

  // Cycle 1: both accounts succeed
  collector.start();
  await setImmediate();
  const c1 = collector.getSnapshot();
  assert.equal(c1.account, 'cloga');
  assert.equal(c1.byAccount.cloga.quotaSnapshots.premium_interactions.remainingPercentage, 4);
  assert.equal(c1.byAccount.lochen_microsoft.quotaSnapshots.premium_interactions.remainingPercentage, 17.7);
  const lochenFirstFetchedAt = c1.byAccount.lochen_microsoft.fetchedAt;

  // Cycle 2: lochen_microsoft hits EBUSY -> cached 17.7% snapshot is preserved (with original fetchedAt) while cloga updates to 3.5%
  t.mock.timers.tick(300_000);
  await setImmediate();
  const c2 = collector.getSnapshot();
  assert.equal(c2.account, 'cloga');
  assert.equal(c2.quotaSnapshots.premium_interactions.remainingPercentage, 3.5);
  assert.equal(c2.byAccount.cloga.quotaSnapshots.premium_interactions.remainingPercentage, 3.5);
  assert.equal(c2.byAccount.lochen_microsoft.quotaSnapshots.premium_interactions.remainingPercentage, 17.7);
  assert.equal(c2.byAccount.lochen_microsoft.fetchedAt, lochenFirstFetchedAt);
  assert.ok(warnings.some((w) => w.includes('@lochen_microsoft') && w.includes('code EBUSY')));

  // Cycle 3: cloga stalls for 25s -> only cloga times out, lochen_microsoft still succeeds with fresh 16.5%, cloga retains cached 3.5%
  t.mock.timers.tick(300_000);
  await setImmediate();
  t.mock.timers.tick(25_000);
  await setImmediate();
  const c3 = collector.getSnapshot();
  assert.equal(c3.account, 'cloga');
  assert.equal(c3.quotaSnapshots.premium_interactions.remainingPercentage, 3.5);
  assert.equal(c3.byAccount.cloga.quotaSnapshots.premium_interactions.remainingPercentage, 3.5);
  assert.equal(c3.byAccount.lochen_microsoft.quotaSnapshots.premium_interactions.remainingPercentage, 16.5);

  // Cycle 4: removing lochen_microsoft from logged-in accounts prunes its cached snapshot
  accounts = ['cloga'];
  t.mock.timers.tick(275_000);
  await setImmediate();
  const c4 = collector.getSnapshot();
  assert.deepEqual(Object.keys(c4.byAccount), ['cloga']);
});

test('cold-start failure on active account labels top-level snapshot with the actual succeeding account, never activeAcct (#1340)', async () => {
  const collector = createCopilotQuotaCollector({
    logger: { warn() {} },
    listAccounts: () => ['cloga', 'lochen_microsoft'],
    getActiveAccount: () => 'cloga',
    createClient: (account) => ({
      async start() {
        if (account === 'cloga') throw Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' });
      },
      async forceStop() {},
      rpc: { account: { getQuota: async () => rpcResult(17.7) } },
    }),
  });
  collector.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const snap = collector.getSnapshot();
  assert.equal(snap.account, 'lochen_microsoft', 'must NOT misattribute lochen_microsoft quota to cloga');
  assert.equal(snap.quotaSnapshots.premium_interactions.remainingPercentage, 17.7);
  assert.deepEqual(Object.keys(snap.byAccount), ['lochen_microsoft']);
  await collector.stop();
});

test('runner.getCopilotQuota preserves snapshot.account instead of overwriting with lastObservedCliAccount (#1340)', async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-runner-quota-acct-'));
  const altLogin = `quota-test-alt-${process.pid}`;
  const altProfileDir = path.join(os.homedir(), '.web-agent-hub', 'copilot-accounts', altLogin);
  t.after(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(altProfileDir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(baseDir, 'config.json'), JSON.stringify({
    lastLoggedInUser: { host: 'https://github.com', login: 'primary-acct' },
    loggedInUsers: [
      { host: 'https://github.com', login: 'primary-acct' },
      { host: 'https://github.com', login: altLogin },
    ],
  }), 'utf8');
  const sdk = {
    CopilotClient: class {
      constructor(opts) { this.env = opts?.env || {}; }
      async start() {
        // Default active account uses baseDir; isolated altLogin uses a separate profile dir
        if (this.env.COPILOT_HOME === baseDir) throw Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' });
      }
      async forceStop() {}
      rpc = { account: { getQuota: async () => rpcResult(17.7) } };
    },
  };
  const runner = createCopilotRunner({
    engine: 'sdk', copilotBin: 'fake-copilot', configDir: baseDir,
    sessionMapPath: '', sdkLoader: async () => sdk,
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => runner.stop());
  runner.startQuotaPolling(sdk);
  await new Promise((resolve) => setTimeout(resolve, 40));
  const snap = runner.getCopilotQuota();
  assert.equal(snap?.account, altLogin);
  assert.equal(snap?.quotaSnapshots.premium_interactions.remainingPercentage, 17.7);
});

test('quota collector captures live SDK listModels on primary account even when getQuota is unavailable and clears on invalidateAuth (#1461)', async () => {
  let availableCalls = 0;
  const collector = createCopilotQuotaCollector({
    logger: { warn() {} },
    onAvailable: () => { availableCalls += 1; },
    createClient: () => ({
      async start() {},
      async forceStop() {},
      async listModels() {
        return [
          { id: 'gpt-6.3-astra', policy: { state: 'enabled' } },
          { id: 'disabled-model', policy: { state: 'disabled' } },
          { id: 'gemini-4-neon' },
        ];
      },
      rpc: {},
    }),
  });
  collector.start();
  await new Promise((resolve) => setTimeout(resolve, 25));
  const modelsSnap = collector.getModelsSnapshot();
  assert.equal(modelsSnap?.modelsSource, 'live');
  assert.deepEqual(modelsSnap?.models, ['gpt-6.3-astra', 'gemini-4-neon']);
  assert.equal(availableCalls, 1);

  collector.invalidateAuth(false);
  assert.equal(collector.getModelsSnapshot(), null);
  await collector.stop();
});

