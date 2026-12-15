import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireLocalCiLock } from '../lib/local-ci-lock.mjs';

const fixture = fileURLToPath(new URL('./fixtures/local-ci-lock-worker.mjs', import.meta.url));

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-ci-lock-test-'));
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close');
        child.kill();
        await closed;
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const start = (env = {}, args = [], lockDir = dir) => {
    const child = fork(fixture, [lockDir, ...args], {
      env: {
        ...process.env, HOME: dir, USERPROFILE: dir, TEST_CI_POOL: '',
        HUB_LOCAL_CI_NO_LOCK: '', HUB_LOCAL_CI_CONCURRENCY: '1',
        HUB_LOCAL_CI_FAST_CONCURRENCY: '', HUB_LOCAL_CI_BROWSER_CONCURRENCY: '', ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(child);
    const messages = [];
    let stderr = '';
    child.stderr.on('data', (data) => { stderr += data; });
    child.on('message', (message) => messages.push(message));
    child.waitFor = async (type) => {
      for (let i = 0; i < 500; i += 1) {
        const found = messages.find((message) => message.type === type);
        if (found) return found;
        assert.equal(child.exitCode, null, stderr || 'Worker exited before expected event');
        await sleep(10);
      }
      assert.fail(`Timed out waiting for ${type}: ${stderr}`);
    };
    child.messages = messages;
    child.finish = async (message = 'release') => {
      const closed = once(child, 'close');
      child.send(message);
      const [code] = await closed;
      assert.equal(code, 0, stderr);
    };
    return child;
  };
  return { dir, start };
}

test('CI semaphore excludes another process/worktree, queues quietly, and releases on exit', async (t) => {
  const { dir, start } = setup(t);
  const first = start();
  await first.waitFor('acquired');
  const slot = path.join(dir, 'slot-0');
  const metadata = JSON.parse(fs.readFileSync(path.join(slot, fs.readdirSync(slot)[0]), 'utf8'));
  assert.equal(metadata.pid, first.pid);
  assert.ok(metadata.cwd);
  assert.ok(Number.isFinite(Date.parse(metadata.startedAt)));
  const second = start();
  await second.waitFor('log');
  await sleep(80);
  assert.ok(!second.messages.some((message) => message.type === 'acquired'));
  assert.equal(second.messages.filter((message) => /Waiting/.test(message.text)).length, 1);
  await first.finish('exit');
  await second.waitFor('acquired');
  await second.finish();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('CI semaphore supports multiple slots without allowing a third concurrent owner', async (t) => {
  const { dir, start } = setup(t);
  const env = { HUB_LOCAL_CI_CONCURRENCY: '2' };
  const first = start(env);
  const second = start(env);
  await Promise.all([first.waitFor('acquired'), second.waitFor('acquired')]);
  assert.equal(fs.readdirSync(dir).length, 2);
  const third = start(env);
  await third.waitFor('log');
  await sleep(80);
  assert.ok(!third.messages.some((message) => message.type === 'acquired'));
  await first.finish();
  await third.waitFor('acquired');
  await Promise.all([second.finish(), third.finish()]);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('default fast pool allows two owners and queues a third independently of the browser pool', async (t) => {
  const { dir, start } = setup(t);
  const locks = path.join(dir, '.web-agent-hub', 'locks');
  const legacyDir = path.join(locks, 'verify-ci-local.lock');
  const fastDir = path.join(locks, 'verify-ci-local-fast.lock');
  const fastEnv = { TEST_CI_POOL: 'fast', HUB_LOCAL_CI_CONCURRENCY: '' };
  const browserEnv = { TEST_CI_POOL: 'browser', HUB_LOCAL_CI_CONCURRENCY: '' };
  const browser = start(browserEnv, [], '');
  await browser.waitFor('acquired');
  const first = start(fastEnv, [], '');
  const second = start(fastEnv, [], '');
  await Promise.all([first.waitFor('acquired'), second.waitFor('acquired')]);
  assert.equal(fs.readdirSync(fastDir).length, 2);
  assert.equal(fs.readdirSync(legacyDir).length, 1);
  const third = start(fastEnv, [], '');
  const legacy = start({}, [], '');
  const [fastWait, legacyWait] = await Promise.all([third.waitFor('log'), legacy.waitFor('log')]);
  assert.match(fastWait.text, /\[fast\].*Waiting/);
  assert.match(legacyWait.text, /Waiting/);
  await first.finish();
  await third.waitFor('acquired');
  assert.ok(!legacy.messages.some((message) => message.type === 'acquired'));
  await browser.finish();
  await legacy.waitFor('acquired');
  await Promise.all([legacy.finish(), second.finish(), third.finish()]);
  assert.deepEqual(fs.readdirSync(fastDir), []);
  assert.deepEqual(fs.readdirSync(legacyDir), []);
});

test('named CI pools prefer their own setting, fall back on blanks, and respect explicit directories', async (t) => {
  const { dir } = setup(t);
  for (const [pool, key, fallback] of [
    ['fast', 'HUB_LOCAL_CI_FAST_CONCURRENCY', 2],
    ['browser', 'HUB_LOCAL_CI_BROWSER_CONCURRENCY', 1],
  ]) {
    for (const [specific, shared, expected] of [['3', '4', 3], [' \t', '4', 4], ['', ' ', fallback]]) {
      const logs = [];
      const lock = await acquireLocalCiLock({
        pool, lockDir: dir, args: [], env: { [key]: specific, HUB_LOCAL_CI_CONCURRENCY: shared },
        log: (text) => logs.push(text),
      });
      try {
        assert.deepEqual(fs.readdirSync(dir), ['slot-0']);
        assert.match(logs[0], new RegExp(`\\[${pool}\\].*Acquired CI slot 1/${expected} `));
      } finally {
        lock.release();
      }
    }
    for (const invalid of ['0', 'abc', '33', '1.5']) {
      await assert.rejects(acquireLocalCiLock({
        pool, lockDir: dir, args: [], env: { [key]: invalid, HUB_LOCAL_CI_CONCURRENCY: '2' },
      }), new RegExp(`${key}.*1[.][.]32`));
    }
    await assert.rejects(acquireLocalCiLock({
      pool, lockDir: dir, args: [], env: { [key]: '', HUB_LOCAL_CI_CONCURRENCY: '0' },
    }), /HUB_LOCAL_CI_CONCURRENCY.*1\.\.32/);
  }
  await assert.rejects(acquireLocalCiLock({
    pool: 'typo', lockDir: dir, args: ['--no-lock'], env: {},
  }), /pool/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('CI semaphore reclaims dead PIDs, malformed stale metadata, and incomplete stale slots', async (t) => {
  const { dir } = setup(t);
  const dead = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.equal(dead.status, 0);
  for (const mode of ['dead', 'malformed', 'incomplete', 'expired-live-pid']) {
    const slot = path.join(dir, 'slot-0');
    fs.mkdirSync(slot);
    const file = path.join(slot, 'owner-old.json');
    if (mode !== 'incomplete') {
      fs.writeFileSync(file, mode === 'malformed' ? '{'
        : JSON.stringify({ pid: mode === 'dead' ? dead.pid : process.pid, cwd: dir, startedAt: '2000-01-01' }));
      if (mode !== 'dead') fs.utimesSync(file, new Date(0), new Date(0));
    } else {
      fs.utimesSync(slot, new Date(0), new Date(0));
    }
    const logs = [];
    const lock = await acquireLocalCiLock({ lockDir: dir, env: {}, args: [], pollMs: 1, log: (text) => logs.push(text) });
    assert.ok(logs.some((text) => /Reclaimed/.test(text)), mode);
    lock.release();
    lock.release();
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});

test('CI semaphore renews long-running leases instead of evicting active owners', async (t) => {
  const { start } = setup(t);
  const first = start({ TEST_STALE_MS: '900' });
  await first.waitFor('acquired');
  await sleep(1200);
  const second = start({ TEST_STALE_MS: '900' });
  await second.waitFor('log');
  await sleep(150);
  assert.ok(!second.messages.some((message) => message.type === 'acquired'));
  await first.finish();
  await second.waitFor('acquired');
  await second.finish();
});

test('Windows waiters retry a delete-pending slot mkdir without hiding persistent access errors', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const { dir } = setup(t);
  const options = { pool: 'fast', lockDir: dir, args: [], env: {}, pollMs: 1, log() {} };
  const slot = path.join(dir, 'slot-0');
  const mkdirSync = fs.mkdirSync;
  for (const [code, failures] of [['EPERM', 1], ['EACCES', Infinity]]) {
    const error = Object.assign(new Error('slot mkdir denied'), { code, syscall: 'mkdir' });
    let attempts = 0;
    const pending = t.mock.method(fs, 'mkdirSync', (file, ...args) => {
      if (file === slot && ++attempts <= failures) throw error;
      return mkdirSync(file, ...args);
    });
    try {
      if (failures === 1) {
        const owner = await acquireLocalCiLock(options);
        owner.release();
        assert.equal(attempts, 2);
      } else {
        await assert.rejects(async () => (await acquireLocalCiLock(options)).release(), (actual) => actual === error);
        assert.equal(attempts, 4);
      }
      assert.deepEqual(fs.readdirSync(dir), []);
    } finally {
      pending.mock.restore();
    }
  }
});

test('Windows waiters retry a delete-pending owner read', { skip: process.platform !== 'win32' }, async (t) => {
  const { dir } = setup(t);
  const options = { pool: 'browser', lockDir: dir, args: [], env: {}, pollMs: 1, log() {} };
  const owner = await acquireLocalCiLock(options);
  t.after(() => owner.release());
  const readFileSync = fs.readFileSync;
  const pending = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (path.dirname(file) !== path.join(dir, 'slot-0')) return readFileSync(file, ...args);
    owner.release();
    throw Object.assign(new Error('delete pending'), { code: 'EPERM', syscall: 'open' });
  });
  const successor = await acquireLocalCiLock(options);
  successor.release();
  assert.equal(pending.mock.callCount(), 1);
});

test('Windows fast pool rejects a persistently unreadable first slot before using the second', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const { dir } = setup(t);
  const options = { pool: 'fast', lockDir: dir, args: [], env: {}, pollMs: 1, log() {} };
  const owner = await acquireLocalCiLock(options);
  t.after(() => owner.release());
  for (const code of ['EPERM', 'EACCES']) {
    const error = Object.assign(new Error('owner unreadable'), { code, syscall: 'open' });
    const readFileSync = fs.readFileSync;
    const pending = t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (path.dirname(file) === path.join(dir, 'slot-0')) throw error;
      return readFileSync(file, ...args);
    });
    try {
      await assert.rejects(async () => {
        const unexpected = await acquireLocalCiLock(options);
        unexpected.release();
      }, (actual) => actual === error);
      assert.equal(pending.mock.callCount(), 4);
      assert.deepEqual(fs.readdirSync(dir), ['slot-0']);
    } finally {
      pending.mock.restore();
    }
  }
});

test('CI semaphore bypass works through --no-lock and environment without creating slots', async (t) => {
  const { dir, start } = setup(t);
  const owner = start();
  await owner.waitFor('acquired');
  for (const [env, args] of [[{}, ['--no-lock']], [{ HUB_LOCAL_CI_NO_LOCK: '1' }, []]]) {
    const bypass = start(env, args);
    await bypass.waitFor('acquired');
    assert.equal(fs.readdirSync(dir).length, 1);
    await bypass.finish();
  }
  await owner.finish();
  await assert.rejects(acquireLocalCiLock({ lockDir: dir, env: { HUB_LOCAL_CI_CONCURRENCY: '0' }, args: [] }), /1\.\.32/);
});

test('CI semaphore wait is abortable and releases a stale predecessor without deleting its successor', async (t) => {
  const { dir } = setup(t);
  const owner = await acquireLocalCiLock({ lockDir: dir, env: {}, args: [], log() {} });
  const controller = new AbortController();
  const waiting = acquireLocalCiLock({ lockDir: dir, env: {}, args: [], signal: controller.signal, log() {} });
  controller.abort();
  await assert.rejects(waiting, /abort/i);
  const slot = path.join(dir, 'slot-0');
  const old = path.join(slot, fs.readdirSync(slot)[0]);
  fs.utimesSync(old, new Date(0), new Date(0));
  const successor = await acquireLocalCiLock({ lockDir: dir, env: {}, args: [], pollMs: 1, log() {} });
  owner.release();
  assert.equal(fs.readdirSync(slot).length, 1);
  successor.release();
});

test('fast runners sharing a checkout serialize DSH builds even with the pool bypassed', async (t) => {
  const { dir } = setup(t);
  const scripts = path.join(dir, 'scripts');
  const pluginScripts = path.join(dir, 'adapters', 'dsh-plugin', 'scripts');
  fs.mkdirSync(path.join(scripts, 'lib'), { recursive: true });
  fs.mkdirSync(pluginScripts, { recursive: true });
  fs.copyFileSync(new URL('../verify-ci-local.mjs', import.meta.url), path.join(scripts, 'verify-ci-local.mjs'));
  fs.copyFileSync(new URL('../lib/local-ci-lock.mjs', import.meta.url), path.join(scripts, 'lib', 'local-ci-lock.mjs'));
  fs.writeFileSync(path.join(pluginScripts, 'build.mjs'), "import fs from 'node:fs'; fs.mkdirSync('building');");
  fs.writeFileSync(path.join(pluginScripts, 'verify-dsh-contract.mjs'), `
    import fs from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    console.log('CONTRACT_STARTED');
    while (!fs.existsSync('release-contract')) await sleep(20);
    fs.rmdirSync('building');
  `);
  for (const adapter of ['dsh-plugin', 'copilot-worker']) {
    const tests = path.join(dir, 'adapters', adapter, 'test');
    fs.mkdirSync(tests, { recursive: true });
    fs.writeFileSync(path.join(tests, 'fixture.test.mjs'), '');
  }
  const env = {
    ...process.env, HOME: dir, USERPROFILE: dir, HUB_LOCAL_CI_NO_LOCK: '',
    HUB_LOCAL_CI_CONCURRENCY: '', HUB_LOCAL_CI_FAST_CONCURRENCY: '2',
  };
  delete env.NODE_TEST_CONTEXT;
  const release = path.join(dir, 'release-contract');
  const start = (...args) => {
    const child = spawn(process.execPath, [path.join(scripts, 'verify-ci-local.mjs'), '--fast-stages=adapters', ...args], {
      env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    return {
      closed,
      output: () => output,
      async waitFor(pattern) {
        for (let i = 0; !pattern.test(output); i += 1) {
          assert.ok(i < 1000 && child.exitCode === null, output);
          await sleep(10);
        }
      },
    };
  };
  const first = start();
  let second;
  try {
    await first.waitFor(/CONTRACT_STARTED/);
    second = start('--no-lock');
    await second.waitFor(/semaphore bypassed.*Waiting for a CI slot/s);
  } finally {
    fs.writeFileSync(release, '');
    await Promise.all([first, second].filter(Boolean).map(async (runner) => {
      const [code] = await runner.closed;
      assert.equal(code, 0, runner.output());
    }));
  }
});

test('real CI runner releases on stage failure and stops stage descendants before releasing on signals', async (t) => {
  const { dir } = setup(t);
  const root = path.join(dir, 'worktree');
  const scripts = path.join(root, 'scripts');
  const tests = path.join(root, 'api', 'test');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(scripts, 'lib'), { recursive: true });
  fs.mkdirSync(tests, { recursive: true });
  fs.mkdirSync(home);
  fs.copyFileSync(new URL('../verify-ci-local.mjs', import.meta.url), path.join(scripts, 'verify-ci-local.mjs'));
  fs.copyFileSync(new URL('../lib/local-ci-lock.mjs', import.meta.url), path.join(scripts, 'lib', 'local-ci-lock.mjs'));
  const stageFile = path.join(tests, 'stage.test.js');
  const lockDir = path.join(home, '.web-agent-hub', 'locks', 'verify-ci-local.lock');
  for (const mode of ['failure', 'SIGINT', 'SIGTERM']) {
    fs.writeFileSync(stageFile, mode === 'failure' ? 'throw new Error("expected stage failure");'
      : 'console.log("STAGE_OWNER_PID=" + process.pid); setInterval(() => {}, 1000);');
    const runnerEnv = {
      ...process.env, HOME: home, USERPROFILE: home, HUB_LOCAL_CI_NO_LOCK: '',
      HUB_LOCAL_CI_CONCURRENCY: '1', HUB_LOCAL_CI_BROWSER_CONCURRENCY: '1',
    };
    delete runnerEnv.NODE_TEST_CONTEXT;
    const child = fork(new URL('./fixtures/local-ci-runner-worker.mjs', import.meta.url), [
      pathToFileURL(path.join(scripts, 'verify-ci-local.mjs')).href,
    ], {
      env: runnerEnv,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const closed = once(child, 'close');
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    if (mode !== 'failure') {
      for (let i = 0; !output.includes('STAGE_OWNER_PID='); i += 1) {
        assert.ok(i < 1000 && child.exitCode === null, output);
        await sleep(10);
      }
      child.send(mode);
    }
    const [code] = await closed;
    assert.equal(code, mode === 'failure' ? 1 : mode === 'SIGINT' ? 130 : 143, output);
    assert.deepEqual(fs.readdirSync(lockDir), [], output);
    const stagePid = Number(output.match(/STAGE_OWNER_PID=(\d+)/)?.[1]);
    if (stagePid) assert.throws(() => process.kill(stagePid, 0), { code: 'ESRCH' }, 'Stage descendants must stop before CI releases its slot');
  }
});
