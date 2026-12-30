import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { CopilotWorkerSupervisor, EXIT_CODE_SUPERVISOR_RESTART, SupervisorTrampoline } from '../src/supervisor.mjs';

const localEntry = fileURLToPath(new URL('../src/supervisor.mjs', import.meta.url));
const defaultEntry = 'adapters/copilot-worker/src/supervisor.mjs';
const delegationContract = 'export const SUPERVISOR_DELEGATION_PROTOCOL_VERSION = 1;\n';

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-trampoline-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtimeDir = path.join(root, 'runtime');
  fs.mkdirSync(runtimeDir);
  const pointerPath = path.join(runtimeDir, 'current.json');
  const writePointer = (ptr) => fs.writeFileSync(pointerPath, JSON.stringify(ptr));
  const release = (name, entry = defaultEntry) => {
    const dir = path.join(root, name);
    const target = path.join(dir, entry);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, delegationContract);
    return dir;
  };
  let time = 0;
  const children = [];
  const calls = [];
  const exits = [];
  const timers = [];
  const warnings = [];
  const trampoline = new SupervisorTrampoline({
    runtimeDir, env: {}, now: () => time,
    spawnImpl: (...args) => {
      calls.push(args);
      const child = new EventEmitter();
      child.kill = (signal) => { child.lastSignal = signal; };
      children.push(child);
      return child;
    },
    exitImpl: (code) => exits.push(code),
    setTimeoutImpl: (fn, delay) => {
      const timer = { fn, delay };
      timers.push(timer);
      return timer;
    },
    clearTimeoutImpl: (timer) => { timer.cancelled = true; },
    logger: { warn: (message) => warnings.push(message) },
    ...options,
  });
  const tick = () => {
    const timer = timers.shift();
    assert.ok(timer, 'restart must be scheduled');
    time += timer.delay;
    if (!timer.cancelled) timer.fn();
    return timer.delay;
  };
  return {
    root, runtimeDir, pointerPath, writePointer, release, trampoline,
    children, calls, exits, timers, warnings, tick,
    advance: (ms) => { time += ms; },
    pointer: () => JSON.parse(fs.readFileSync(pointerPath, 'utf8')),
  };
}

test('routes default and custom supervisor entries and preserves host root/runtime env', (t) => {
  const f = fixture(t, { env: { COPILOT_WORKER_REPO_ROOT: 'host-root', UNRELATED: 'kept' } });
  const first = f.release('first');
  f.writePointer({ activeReleaseDir: first });
  f.trampoline.start();
  assert.equal(f.calls[0][0], process.execPath);
  assert.equal(f.calls[0][1][0], path.join(first, defaultEntry));
  assert.deepEqual(f.calls[0][2].stdio, ['inherit', 'inherit', 'inherit', 'ipc']);
  assert.equal(f.calls[0][2].env.COPILOT_WORKER_REPO_ROOT, 'host-root');
  assert.equal(f.calls[0][2].env.COPILOT_WORKER_RUNTIME_DIR, f.runtimeDir);
  assert.equal(f.calls[0][2].env.COPILOT_SUPERVISOR_DELEGATED, '1');
  assert.equal(f.calls[0][2].env.COPILOT_SUPERVISOR_TRAMPOLINE_VERSION, '1');
  assert.equal(f.calls[0][2].env.UNRELATED, 'kept');
  const second = f.release('second', 'custom.mjs');
  f.writePointer({ activeReleaseDir: second, supervisorEntry: 'custom.mjs' });
  f.children[0].emit('exit', EXIT_CODE_SUPERVISOR_RESTART, null);
  assert.equal(f.calls[1][1][0], path.join(second, 'custom.mjs'));
});

for (const entry of ['../escape.mjs', '/absolute.mjs', 'C:\\absolute.mjs', 'missing.mjs']) {
  test(`falls back locally for unsafe/missing entry ${entry}`, (t) => {
    const f = fixture(t);
    f.writePointer({ activeReleaseDir: f.release('release'), supervisorEntry: entry });
    f.trampoline.start();
    assert.equal(f.calls[0][1][0], localEntry);
    assert.equal(f.calls[0][2].env.COPILOT_WORKER_REPO_ROOT, path.resolve(path.dirname(localEntry), '..', '..', '..'));
  });
}

test('explicit git mode ignores release pointer', (t) => {
  const f = fixture(t, { env: { COPILOT_WORKER_UPDATE_MODE: 'git' } });
  f.writePointer({ activeReleaseDir: f.release('release') });
  f.trampoline.start();
  assert.equal(f.calls[0][1][0], localEntry);
});

test('legacy supervisor without the delegation contract is skipped without executing its module', (t) => {
  const f = fixture(t);
  const legacy = f.release('v0.2.53');
  fs.writeFileSync(path.join(legacy, defaultEntry), `
    // Historical supervisors do not implement COPILOT_SUPERVISOR_DELEGATED,
    // COPILOT_WORKER_REPO_ROOT, or supervisor.shutdown.
    throw new Error('must not execute the legacy supervisor');
  `);
  f.writePointer({ activeReleaseDir: legacy, version: '0.2.53' });
  f.trampoline.start();
  assert.equal(f.calls[0][1][0], localEntry);
  assert.equal(f.calls[0][2].cwd, path.resolve(path.dirname(localEntry), '..', '..', '..'));
  assert.ok(f.warnings.some((message) => message.includes('delegation')));
});

test('rollback skips a previous supervisor that cannot honor the delegation protocol', (t) => {
  const f = fixture(t);
  const broken = f.release('broken');
  const previous = f.release('legacy');
  fs.writeFileSync(path.join(previous, defaultEntry), '// old supervisor without delegation');
  fs.writeFileSync(path.join(previous, 'worker.mjs'), '');
  f.writePointer({ activeReleaseDir: broken, previousReleaseDir: previous, previousEntry: 'worker.mjs' });
  f.trampoline.start();
  for (let i = 0; i < 3; i++) {
    f.children.at(-1).emit('exit', 1, null);
    f.tick();
  }
  assert.equal(f.calls.at(-1)[1][0], localEntry);
  assert.equal(f.pointer().failedSupervisorReleaseDir, broken);
});

test('trampoline rollback and worker writers share one exclusive interprocess pointer lock', (t) => {
  const f = fixture(t);
  const broken = f.release('broken');
  const previous = f.release('previous');
  fs.writeFileSync(path.join(previous, 'worker.mjs'), '');
  f.writePointer({ activeReleaseDir: broken, previousReleaseDir: previous, previousEntry: 'worker.mjs' });
  const newer = { activeReleaseDir: f.release('newer'), version: 'newer' };
  const contender = `
    import { CopilotWorkerSupervisor } from ${JSON.stringify(pathToFileURL(localEntry).href)};
    const supervisor = new CopilotWorkerSupervisor({runtimeDir: ${JSON.stringify(f.runtimeDir)},env:{}});
    try { supervisor._writeRuntimePointer(${JSON.stringify(newer)}); process.exitCode = 2; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  `;
  const rename = fs.renameSync;
  let lockedAtRename = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.pointerPath) {
      lockedAtRename = fs.existsSync(`${f.pointerPath}.lock`);
      const competing = spawnSync(process.execPath, ['--input-type=module', '-e', contender], {
        env: { ...process.env, NODE_ENV: 'test' }, encoding: 'utf8', timeout: 10000,
      });
      assert.equal(competing.status, 0, competing.stderr || 'competing writer overwrote the rollback');
    }
    return rename(from, to);
  });
  f.trampoline._rollback(broken);
  assert.equal(lockedAtRename, true);
  assert.equal(f.pointer().activeReleaseDir, previous);
  assert.equal(fs.existsSync(`${f.pointerPath}.lock`), false);
  t.mock.restoreAll();
  const competing = spawnSync(process.execPath, ['--input-type=module', '-e', contender], {
    env: { ...process.env, NODE_ENV: 'test' }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(competing.status, 2, competing.stderr);
  assert.deepEqual(f.pointer(), newer);
});

test('rollback rereads the pointer only after acquiring the write lock', (t) => {
  const f = fixture(t);
  const broken = f.release('broken');
  const newer = { activeReleaseDir: f.release('newer'), version: 'newer' };
  f.writePointer({ activeReleaseDir: broken });
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (file === `${f.pointerPath}.lock` && flags === 'wx') f.writePointer(newer);
    return open(file, flags, ...args);
  });
  f.trampoline._rollback(broken);
  assert.deepEqual(f.pointer(), newer);
  assert.equal(fs.existsSync(`${f.pointerPath}.lock`), false);
});

test('pointer contention defers rollback without stealing the lock or respawning the broken supervisor', async (t) => {
  const f = fixture(t);
  const broken = f.release('broken');
  f.writePointer({ activeReleaseDir: broken, version: 'broken' });
  const lockPath = `${f.pointerPath}.lock`;
  fs.writeFileSync(lockPath, 'other-owner');
  f.trampoline.start();
  for (let i = 0; i < 3; i++) {
    f.children.at(-1).emit('exit', 1, null);
    f.tick();
  }
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'other-owner');
  assert.deepEqual(f.pointer(), { activeReleaseDir: broken, version: 'broken' });
  assert.equal(f.calls.at(-1)[1][0], localEntry);
  assert.ok(f.warnings.some((message) => message.includes('rollback')));
  const delegatedEnv = f.calls.at(-1)[2].env;
  assert.equal(delegatedEnv.COPILOT_SUPERVISOR_FAILED_RELEASE_DIR, broken);
  const exits = [];
  for (let i = 0; i < 2; i++) {
    const supervisor = new CopilotWorkerSupervisor({
      runtimeDir: f.runtimeDir, env: delegatedEnv, updateMode: 'http',
      exitImpl: (code) => exits.push(code),
    });
    supervisor._detectSupervisorUpgrade();
    assert.equal(supervisor.pendingSupervisorUpgrade, null);
    await supervisor._tryPerformSupervisorUpgrade();
    await supervisor.stop();
  }
  assert.deepEqual(exits, [], 'fallback supervisors must not hand back to the same rejected release');
  fs.unlinkSync(lockPath);
  const newer = f.release('newer');
  f.writePointer({ activeReleaseDir: newer, version: 'newer' });
  const supervisor = new CopilotWorkerSupervisor({
    runtimeDir: f.runtimeDir, env: delegatedEnv, updateMode: 'http',
    exitImpl: (code) => exits.push(code), logger: { info() {} },
  });
  t.after(() => supervisor.stop());
  supervisor._detectSupervisorUpgrade();
  assert.equal(supervisor.pendingSupervisorUpgrade.targetPath, path.join(newer, defaultEntry));
  await supervisor._tryPerformSupervisorUpgrade();
  assert.deepEqual(exits, [75], 'a different compatible release must still upgrade');
});

test('pointer transaction releases lock and removes temporary file when atomic publication fails', (t) => {
  const f = fixture(t);
  const supervisor = new CopilotWorkerSupervisor({ runtimeDir: f.runtimeDir, env: {} });
  const original = { version: 'original' };
  f.writePointer(original);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.pointerPath) throw new Error('publication failed');
    return rename(from, to);
  });
  assert.throws(() => supervisor._writeRuntimePointer({ version: 'next' }), /publication failed/);
  assert.deepEqual(f.pointer(), original);
  assert.deepEqual(fs.readdirSync(f.runtimeDir), ['current.json']);
});

test('constructor derives runtime directory from the environment and honors persisted failure markers', (t) => {
  const f = fixture(t);
  const failed = f.release('failed');
  f.writePointer({ activeReleaseDir: failed, failedSupervisorReleaseDir: failed });
  let spawnOptions;
  const trampoline = new SupervisorTrampoline({
    env: { COPILOT_WORKER_RUNTIME_DIR: f.runtimeDir },
    spawnImpl: (_node, args, options) => {
      assert.equal(args[0], localEntry);
      spawnOptions = options;
      return new EventEmitter();
    },
  });
  trampoline.start();
  assert.equal(spawnOptions.env.COPILOT_WORKER_RUNTIME_DIR, f.runtimeDir);
});

test('fifth restart request in sixty seconds warns and waits at least ten seconds', (t) => {
  const f = fixture(t);
  f.trampoline.start();
  for (let i = 0; i < 5; i++) f.children.at(-1).emit('exit', 75, null);
  assert.equal(f.calls.length, 5);
  assert.ok(f.timers[0].delay >= 10000);
  assert.ok(f.warnings.some((message) => /restart|storm/i.test(message)));
  f.tick();
  assert.equal(f.calls.length, 6);
});

test('three short release crashes roll back supervisor and worker metadata', (t) => {
  const f = fixture(t);
  const broken = f.release('broken');
  const previous = f.release('previous', 'old-supervisor.mjs');
  fs.writeFileSync(path.join(previous, 'worker.mjs'), '');
  f.writePointer({
    activeReleaseDir: broken, entry: 'bad-worker.mjs', version: '2', sha256: 'bad',
    seq: 200, acceptedSeq: 200,
    previousReleaseDir: previous, previousSupervisorEntry: 'old-supervisor.mjs',
    previousEntry: 'worker.mjs', previousVersion: '1', previousSha256: 'good',
    previousSeq: 100, previousAcceptedSeq: 100,
  });
  f.trampoline.start();
  for (let i = 0; i < 3; i++) {
    f.children.at(-1).emit('exit', i === 1 ? null : 1, i === 1 ? 'SIGSEGV' : null);
    f.tick();
  }
  assert.equal(f.calls.at(-1)[1][0], path.join(previous, 'old-supervisor.mjs'));
  const pointer = f.pointer();
  assert.equal(pointer.activeReleaseDir, previous);
  assert.equal(pointer.supervisorEntry, 'old-supervisor.mjs');
  assert.equal(pointer.entry, 'worker.mjs');
  assert.equal(pointer.version, '1');
  assert.equal(pointer.sha256, 'good');
  assert.equal(pointer.acceptedSeq, 100);
  assert.deepEqual(pointer.failedShas, ['bad']);
  assert.equal(pointer.failedSupervisorReleaseDir, broken);
});

test('unusable previous release persists failed marker and stays local across launches', (t) => {
  const f = fixture(t);
  const broken = f.release('broken');
  f.writePointer({ activeReleaseDir: broken, previousReleaseDir: f.release('previous'), previousEntry: 'missing-worker.mjs' });
  f.trampoline.start();
  for (let i = 0; i < 3; i++) {
    f.children.at(-1).emit('exit', 2, null);
    f.tick();
  }
  assert.equal(f.pointer().failedSupervisorReleaseDir, broken);
  assert.equal(f.calls.at(-1)[1][0], localEntry);
  f.children.at(-1).emit('exit', 75, null);
  assert.equal(f.calls.at(-1)[1][0], localEntry);
});

test('a long-lived child resets consecutive short crash tracking', (t) => {
  const f = fixture(t);
  const release = f.release('release');
  f.writePointer({ activeReleaseDir: release });
  f.trampoline.start();
  for (let i = 0; i < 2; i++) {
    f.children.at(-1).emit('exit', 1, null);
    f.tick();
  }
  f.advance(15001);
  f.children.at(-1).emit('exit', 1, null);
  f.tick();
  f.children.at(-1).emit('exit', 1, null);
  f.tick();
  assert.equal(f.pointer().failedSupervisorReleaseDir, undefined);
  assert.equal(f.calls.at(-1)[1][0], path.join(release, defaultEntry));
});

test('rollback does not overwrite a newer active release', (t) => {
  const f = fixture(t);
  const broken = f.release('broken');
  f.writePointer({ activeReleaseDir: broken });
  f.trampoline.start();
  for (let i = 0; i < 2; i++) {
    f.children.at(-1).emit('exit', 1, null);
    f.tick();
  }
  const newer = f.release('newer');
  f.writePointer({ activeReleaseDir: newer, version: 'newer' });
  f.children.at(-1).emit('exit', 1, null);
  f.tick();
  assert.deepEqual(f.pointer(), { activeReleaseDir: newer, version: 'newer' });
  assert.equal(f.calls.at(-1)[1][0], path.join(newer, defaultEntry));
});

test('spawn errors and duplicate exits schedule only one bounded restart', (t) => {
  const f = fixture(t);
  f.trampoline.start();
  f.children[0].emit('error', new Error('spawn failed'));
  f.children[0].emit('exit', 1, null);
  assert.equal(f.timers.length, 1);
  assert.ok(f.timers[0].delay > 0);
  f.tick();
  f.children[1].emit('error', new Error('spawn failed again'));
  assert.ok(f.timers[0].delay >= f.trampoline.restartBaseDelayMs);
});

test('synchronous spawn failures also use bounded restart backoff', (t) => {
  const f = fixture(t, { spawnImpl: () => { throw new Error('spawn throws'); } });
  f.trampoline.start();
  assert.equal(f.timers.length, 1);
  assert.ok(f.tick() > 0);
  assert.equal(f.timers.length, 1);
});

test('stop forwards signal, awaits child exit, and never restarts', async (t) => {
  const f = fixture(t);
  f.trampoline.start();
  let stopped = false;
  const pending = f.trampoline.stop('SIGINT').then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(f.children[0].lastSignal, 'SIGINT');
  assert.equal(stopped, false);
  assert.deepEqual(f.exits, []);
  f.children[0].emit('exit', 75, null);
  await pending;
  assert.equal(stopped, true);
  assert.deepEqual(f.exits, [0]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.timers.length, 0);
});

test('stop cancels pending restart and clean exit terminates the outer process', async (t) => {
  const f = fixture(t);
  f.trampoline.start();
  f.children[0].emit('exit', 1, null);
  await f.trampoline.stop();
  f.tick();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.exits, [0]);
  const clean = fixture(t);
  clean.trampoline.start();
  clean.children[0].emit('exit', 0, null);
  assert.deepEqual(clean.exits, [0]);
  assert.equal(clean.timers.length, 0);
  await clean.trampoline.stop();
  assert.deepEqual(clean.exits, [0]);
});

test('local crash backoff remains positive and bounded through repeated failures', (t) => {
  const f = fixture(t);
  f.trampoline.start();
  for (let i = 0; i < 12; i++) {
    f.children.at(-1).emit('exit', 1, null);
    const delay = f.tick();
    assert.ok(delay > 0 && delay <= 30000);
  }
  assert.equal(f.calls.length, 13);
});

test('connected child receives graceful shutdown IPC before outer exit', async (t) => {
  const f = fixture(t);
  f.trampoline.start();
  const messages = [];
  f.children[0].connected = true;
  f.children[0].send = (message) => messages.push(message);
  const pending = f.trampoline.stop('SIGTERM');
  assert.deepEqual(messages, [{ type: 'supervisor.shutdown', signal: 'SIGTERM' }]);
  assert.equal(f.children[0].lastSignal, undefined);
  assert.deepEqual(f.exits, []);
  f.children[0].emit('exit', 0, null);
  await pending;
  assert.deepEqual(f.exits, [0]);
});

test('real delegated children keep a stable outer PID across exit75 pointer switching', { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  const first = f.release('first', 'supervisor.mjs');
  const second = f.release('second', 'supervisor.mjs');
  const log = path.join(f.root, 'pids.jsonl');
  fs.writeFileSync(path.join(first, 'supervisor.mjs'), delegationContract + `
    import fs from 'node:fs';
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({parent:process.ppid, pid:process.pid})+'\\n');
    fs.writeFileSync(${JSON.stringify(f.pointerPath)}, JSON.stringify({activeReleaseDir:${JSON.stringify(second)},supervisorEntry:'supervisor.mjs'}));
    process.exit(75);
  `);
  fs.writeFileSync(path.join(second, 'supervisor.mjs'), delegationContract + `
    import fs from 'node:fs';
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({parent:process.ppid, pid:process.pid})+'\\n');
  `);
  f.writePointer({ activeReleaseDir: first, supervisorEntry: 'supervisor.mjs' });
  const source = `import { SupervisorTrampoline } from ${JSON.stringify(pathToFileURL(localEntry).href)};
    new SupervisorTrampoline({runtimeDir:${JSON.stringify(f.runtimeDir)},env:{...process.env,COPILOT_WORKER_UPDATE_MODE:'http'}}).start();`;
  const outer = spawn(process.execPath, ['--input-type=module', '-e', source], {
    env: { ...process.env, NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (outer.exitCode === null) outer.kill(); });
  let stderr = '';
  outer.stderr.on('data', (data) => { stderr += data; });
  const code = await new Promise((resolve, reject) => {
    outer.once('error', reject);
    outer.once('exit', resolve);
  });
  assert.equal(code, 0, stderr);
  const pids = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(pids.length, 2);
  assert.equal(pids[0].parent, outer.pid);
  assert.equal(pids[1].parent, outer.pid);
  assert.notEqual(pids[0].pid, pids[1].pid);
});
