import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

function createFixtureWorkspace(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-ci-parallel-'));
  const home = path.join(cwd, 'home');
  const eventsDir = path.join(cwd, 'events');
  const spawnCleanupPids = new Set();

  t.after(() => {
    for (const pid of spawnCleanupPids) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  for (const dir of [
    'scripts/lib',
    'scripts/test',
    'api/test',
    'adapters/dsh-plugin/scripts',
    'adapters/dsh-plugin/test',
    'adapters/copilot-worker/test',
    'web',
    'home',
    'events',
  ]) {
    fs.mkdirSync(path.join(cwd, dir), { recursive: true });
  }
  for (const file of ['verify-ci-local.mjs', 'lib/local-ci-lock.mjs']) {
    fs.copyFileSync(new URL(`../${file}`, import.meta.url), path.join(cwd, 'scripts', file));
  }

  const baseEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    HUB_LOCAL_CI_NO_LOCK: '',
    HUB_LOCAL_CI_CONCURRENCY: '1',
    HUB_LOCAL_CI_FAST_CONCURRENCY: '1',
    HUB_LOCAL_CI_BROWSER_CONCURRENCY: '1',
    HUB_LOCAL_CI_SERIAL: '',
  };
  delete baseEnv.NODE_TEST_CONTEXT;

  return { cwd, home, eventsDir, baseEnv, trackPid: (pid) => { if (pid) spawnCleanupPids.add(pid); } };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      // An orphaned zombie has exited even if PID 1 has not reaped it yet.
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return !['Z', 'X'].includes(stat[stat.lastIndexOf(')') + 2]);
    }
    if (process.platform === 'darwin') {
      const state = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'state='], { encoding: 'utf8' });
      if (state.error) throw state.error;
      return state.status === 0 && !state.stdout.trimStart().startsWith('Z');
    }
    return true;
  } catch (error) {
    if (error.code === 'ESRCH' || error.code === 'ENOENT') return false;
    throw error;
  }
}

test('fast non-browser mode runs independent stages in parallel, buffers output in 1..6 order, and honors HUB_LOCAL_CI_SERIAL=1', (t) => {
  const { cwd, eventsDir, baseEnv } = createFixtureWorkspace(t);
  const eventsFile = path.join(eventsDir, 'timeline.jsonl');
  const stage1Ready = path.join(eventsDir, 'stage1.ready');
  const stage5Ready = path.join(eventsDir, 'stage5.ready');
  const stage6Ready = path.join(eventsDir, 'stage6.ready');

  // Parallel mode uses a deterministic barrier (wait for peer ready files when SERIAL != '1') so it never flakes under load.
  fs.writeFileSync(path.join(cwd, 'api/test/a.test.js'), `
    const fs = require('node:fs');
    const file = ${JSON.stringify(eventsFile)};
    fs.appendFileSync(file, JSON.stringify({ name: 'stage1', kind: 'start', at: Date.now() }) + '\\n');
    console.log('STAGE_MARKER:stage1');
    fs.writeFileSync(${JSON.stringify(stage1Ready)}, '1');
    if (process.env.HUB_LOCAL_CI_SERIAL !== '1') {
      const deadline = Date.now() + 10000;
      while ((!fs.existsSync(${JSON.stringify(stage5Ready)}) || !fs.existsSync(${JSON.stringify(stage6Ready)})) && Date.now() < deadline) {}
    }
    fs.appendFileSync(file, JSON.stringify({ name: 'stage1', kind: 'end', at: Date.now() }) + '\\n');
  `);
  fs.writeFileSync(path.join(cwd, 'scripts/verify-web-mobile.mjs'), `
    import fs from 'node:fs';
    const file = ${JSON.stringify(eventsFile)};
    fs.appendFileSync(file, JSON.stringify({ name: 'stage5', kind: 'start', at: Date.now() }) + '\\n');
    console.log('STAGE_MARKER:stage5');
    fs.writeFileSync(${JSON.stringify(stage5Ready)}, '1');
    if (process.env.HUB_LOCAL_CI_SERIAL !== '1') {
      const deadline = Date.now() + 10000;
      while (!fs.existsSync(${JSON.stringify(stage1Ready)}) && Date.now() < deadline) {}
    }
    fs.appendFileSync(file, JSON.stringify({ name: 'stage5', kind: 'end', at: Date.now() }) + '\\n');
  `);
  fs.writeFileSync(path.join(cwd, 'scripts/test/web-experience.test.mjs'), `
    import fs from 'node:fs';
    const file = ${JSON.stringify(eventsFile)};
    fs.appendFileSync(file, JSON.stringify({ name: 'stage6', kind: 'start', at: Date.now() }) + '\\n');
    console.log('STAGE_MARKER:stage6');
    fs.writeFileSync(${JSON.stringify(stage6Ready)}, '1');
    if (process.env.HUB_LOCAL_CI_SERIAL !== '1') {
      const deadline = Date.now() + 10000;
      while (!fs.existsSync(${JSON.stringify(stage1Ready)}) && Date.now() < deadline) {}
    }
    fs.appendFileSync(file, JSON.stringify({ name: 'stage6', kind: 'end', at: Date.now() }) + '\\n');
  `);
  fs.writeFileSync(path.join(cwd, 'scripts/verify-repo-guardrails.mjs'), "console.log('GUARDRAILS_OK');");

  // Parallel mode (default for isFastNonBrowser)
  const parallel = spawnSync(
    process.execPath,
    [path.join(cwd, 'scripts/verify-ci-local.mjs'), '--fast-stages=api,web,guardrails'],
    { cwd, env: { ...baseEnv, HUB_LOCAL_CI_NO_LOCK: '1' }, encoding: 'utf8' },
  );
  assert.equal(parallel.status, 0, parallel.stderr);
  assert.match(parallel.stdout, /=== \[1\/6\][\s\S]+STAGE_MARKER:stage1[\s\S]+=== \[5\/6\][\s\S]+STAGE_MARKER:stage5[\s\S]+=== \[6\/6\][\s\S]+STAGE_MARKER:stage6[\s\S]+GUARDRAILS_OK/);
  assert.match(parallel.stdout, /Stage timings:\n\[1\/6\][\s\S]+\[5\/6\][\s\S]+\[6\/6\]/);

  const parallelEvents = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const pSpan = (name) => ({
    start: parallelEvents.find((e) => e.name === name && e.kind === 'start').at,
    end: parallelEvents.find((e) => e.name === name && e.kind === 'end').at,
  });
  const s1 = pSpan('stage1');
  const s5 = pSpan('stage5');
  const s6 = pSpan('stage6');
  assert.ok(
    Math.max(s1.start, s5.start) <= Math.min(s1.end, s5.end) && Math.max(s1.start, s6.start) <= Math.min(s1.end, s6.end),
    `Expected parallel overlap across stages, got ${JSON.stringify({ s1, s5, s6 })}`,
  );

  // Serial fallback mode (HUB_LOCAL_CI_SERIAL=1)
  fs.rmSync(eventsFile, { force: true });
  fs.rmSync(stage1Ready, { force: true });
  fs.rmSync(stage5Ready, { force: true });
  fs.rmSync(stage6Ready, { force: true });
  const serial = spawnSync(
    process.execPath,
    [path.join(cwd, 'scripts/verify-ci-local.mjs'), '--fast-stages=api,web,guardrails'],
    { cwd, env: { ...baseEnv, HUB_LOCAL_CI_NO_LOCK: '1', HUB_LOCAL_CI_SERIAL: '1' }, encoding: 'utf8' },
  );
  assert.equal(serial.status, 0, serial.stderr);
  const serialEvents = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const serialSpan = (name) => ({
    start: serialEvents.find((e) => e.name === name && e.kind === 'start').at,
    end: serialEvents.find((e) => e.name === name && e.kind === 'end').at,
  });
  assert.ok(serialSpan('stage5').start >= serialSpan('stage1').end, 'Stage 5 must wait for Stage 1 in serial mode');
  assert.ok(serialSpan('stage6').start >= serialSpan('stage5').end, 'Stage 6 must wait for Stage 5 in serial mode');
});

test('adapters parallelizes Stage 4 with Stage 2->3 while keeping Stage 3 strictly after Stage 2', (t) => {
  const { cwd, eventsDir, baseEnv } = createFixtureWorkspace(t);
  const builtMarker = path.join(eventsDir, 'dsh-built.txt');
  const stage4StartFile = path.join(eventsDir, 'stage4-started.txt');

  // Stage 2 waits deterministically for Stage 4 to record its start before finishing the build.
  fs.writeFileSync(path.join(cwd, 'adapters/dsh-plugin/scripts/build.mjs'), `
    import fs from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    console.log('STAGE2_BUILD');
    for (let i = 0; i < 400 && !fs.existsSync(${JSON.stringify(stage4StartFile)}); i += 1) await delay(25);
    fs.writeFileSync(${JSON.stringify(builtMarker)}, 'ready');
  `);
  fs.writeFileSync(path.join(cwd, 'adapters/dsh-plugin/scripts/verify-dsh-contract.mjs'), `
    import fs from 'node:fs';
    if (!fs.existsSync(${JSON.stringify(builtMarker)})) process.exit(41);
    console.log('STAGE2_CONTRACT');
  `);
  fs.writeFileSync(path.join(cwd, 'adapters/dsh-plugin/test/unit.test.mjs'), `
    import fs from 'node:fs';
    if (!fs.existsSync(${JSON.stringify(builtMarker)})) process.exit(42);
    console.log('STAGE3_UNIT');
  `);
  fs.writeFileSync(path.join(cwd, 'adapters/copilot-worker/test/unit.test.mjs'), `
    import fs from 'node:fs';
    fs.writeFileSync(${JSON.stringify(stage4StartFile)}, String(fs.existsSync(${JSON.stringify(builtMarker)})));
    console.log('STAGE4_WORKER');
  `);

  const res = spawnSync(
    process.execPath,
    [path.join(cwd, 'scripts/verify-ci-local.mjs'), '--fast-stages=adapters'],
    { cwd, env: { ...baseEnv, HUB_LOCAL_CI_NO_LOCK: '1' }, encoding: 'utf8' },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /STAGE2_BUILD[\s\S]+STAGE2_CONTRACT[\s\S]+STAGE3_UNIT[\s\S]+STAGE4_WORKER/);
  assert.equal(fs.readFileSync(stage4StartFile, 'utf8'), 'false', 'Stage 4 should start concurrently before Stage 2 finishes');
});

test('failing parallel lane preserves original exit code and terminates sibling grandchildren before releasing lock', async (t) => {
  const { cwd, home, eventsDir, baseEnv, trackPid } = createFixtureWorkspace(t);
  const gcPidFile = path.join(eventsDir, 'sibling-gc.pid');
  const pipePidFile = path.join(eventsDir, 'stdio-holder.pid');
  const lockDir = path.join(home, '.web-agent-hub', 'locks', 'verify-ci-local-fast.lock');

  // On Linux the sibling ignores SIGTERM, so cleanup must escalate before releasing the lock.
  fs.writeFileSync(path.join(cwd, 'api/test/slow.test.js'), `
    const { spawn } = require('node:child_process');
    const childScript = ${JSON.stringify(`
      if (process.platform === 'linux') process.on('SIGTERM', () => {});
      require('node:fs').writeFileSync(${JSON.stringify(gcPidFile)}, String(process.pid));
      setInterval(() => {}, 1000);
    `)};
    const gc = spawn(process.execPath, ['-e', childScript], { stdio: 'ignore', detached: true });
    gc.unref();
    setInterval(() => {}, 1000);
  `);
  fs.writeFileSync(path.join(cwd, 'scripts/verify-web-mobile.mjs'), `
    import fs from 'node:fs';
    import { spawn } from 'node:child_process';
    import { setTimeout as delay } from 'node:timers/promises';
    for (let i = 0; i < 200 && !fs.existsSync(${JSON.stringify(gcPidFile)}); i += 1) await delay(25);
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit', detached: true });
    fs.writeFileSync(${JSON.stringify(pipePidFile)}, String(holder.pid));
    holder.unref();
    process.exit(23);
  `);
  fs.writeFileSync(path.join(cwd, 'scripts/test/web-experience.test.mjs'), "setInterval(() => {}, 1000);");

  const res = spawnSync(
    process.execPath,
    [path.join(cwd, 'scripts/verify-ci-local.mjs'), '--fast-stages=api,web'],
    { cwd, env: baseEnv, encoding: 'utf8', timeout: 30000 },
  );
  const gcPid = Number(fs.existsSync(gcPidFile) ? fs.readFileSync(gcPidFile, 'utf8').trim() : '0');
  const pipePid = Number(fs.existsSync(pipePidFile) ? fs.readFileSync(pipePidFile, 'utf8').trim() : '0');
  trackPid(gcPid);
  trackPid(pipePid);
  assert.equal(res.status, 23, `Expected original exit code 23, got ${res.status}\n${res.stdout}\n${res.stderr}`);
  assert.ok(gcPid > 0, 'Grandchild PID must have been recorded');
  assert.equal(isPidAlive(gcPid), false, `Sibling grandchild PID ${gcPid} must be dead before runner exits`);
  assert.ok(pipePid > 0, 'Stdio holder PID must have been recorded');
  assert.equal(isPidAlive(pipePid), false, 'A child holding the failed launcher’s pipes must be terminated');
  assert.deepEqual(fs.existsSync(lockDir) ? fs.readdirSync(lockDir) : [], [], 'Fast lock must be released after cleanup');
});

test('orphaned grandchild whose launcher already exited is still terminated before lock release on failure and signals', async (t) => {
  const { cwd, home, eventsDir, baseEnv, trackPid } = createFixtureWorkspace(t);
  const lockDir = path.join(home, '.web-agent-hub', 'locks', 'verify-ci-local-fast.lock');

  // Case A: launcher spawns a grandchild holding a temp file in workerTestHome, then launcher exits immediately with code 17.
  const orphanPidFile = path.join(eventsDir, 'orphan-fail.pid');
  const tempHomeRecord = path.join(eventsDir, 'worker-home.txt');
  fs.writeFileSync(path.join(cwd, 'adapters/dsh-plugin/scripts/build.mjs'), '');
  fs.writeFileSync(path.join(cwd, 'adapters/dsh-plugin/scripts/verify-dsh-contract.mjs'), '');
  fs.writeFileSync(path.join(cwd, 'adapters/dsh-plugin/test/ok.test.mjs'), '');
  fs.writeFileSync(path.join(cwd, 'adapters/copilot-worker/test/orphan.test.mjs'), `
    import { spawn } from 'node:child_process';
    import fs from 'node:fs';
    import path from 'node:path';
    const homeDir = process.env.USERPROFILE || process.env.HOME;
    fs.writeFileSync(${JSON.stringify(tempHomeRecord)}, homeDir);
    const heldFile = path.join(homeDir, 'held-by-grandchild.txt');
    const gcScript = \`
      const fs = require('node:fs');
      const fd = fs.openSync(\${JSON.stringify(heldFile)}, 'w');
      setInterval(() => { try { fs.writeSync(fd, '.'); } catch {} }, 200);
    \`;
    const gc = spawn(process.execPath, ['-e', gcScript], { stdio: 'ignore', detached: true });
    fs.writeFileSync(${JSON.stringify(orphanPidFile)}, String(gc.pid));
    gc.unref();
    process.exit(17);
  `);

  const failRes = spawnSync(
    process.execPath,
    [path.join(cwd, 'scripts/verify-ci-local.mjs'), '--fast-stages=adapters'],
    { cwd, env: baseEnv, encoding: 'utf8', timeout: 30000 },
  );
  const orphanPid = Number(fs.existsSync(orphanPidFile) ? fs.readFileSync(orphanPidFile, 'utf8').trim() : '0');
  trackPid(orphanPid);
  const workerHome = fs.existsSync(tempHomeRecord) ? fs.readFileSync(tempHomeRecord, 'utf8').trim() : '';
  assert.notEqual(failRes.status, 0, `Expected non-zero exit status, got ${failRes.status}\n${failRes.stderr}`);
  assert.ok(orphanPid > 0, 'Orphan grandchild PID must be recorded');
  assert.equal(isPidAlive(orphanPid), false, `Orphan grandchild ${orphanPid} must be terminated even after its parent exited`);
  assert.deepEqual(fs.existsSync(lockDir) ? fs.readdirSync(lockDir) : [], [], 'Lock must be released cleanly');
  if (workerHome) {
    assert.equal(fs.existsSync(workerHome), false, 'Temp workerTestHome must be removed after grandchild exits');
  }

  // Case B: multi-lane SIGINT and SIGTERM where Lane 1 launcher exits after spawning a grandchild and Lane 2 keeps spawning/running.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const gc1File = path.join(eventsDir, `sig-${signal}-gc1.pid`);
    const gc2File = path.join(eventsDir, `sig-${signal}-gc2.pid`);
    fs.rmSync(gc1File, { force: true });
    fs.rmSync(gc2File, { force: true });

    fs.writeFileSync(path.join(cwd, 'api/test/lane1.test.js'), `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', detached: true });
      fs.writeFileSync(${JSON.stringify(gc1File)}, String(gc.pid));
      gc.unref();
      // Parent exits immediately while grandchild remains alive!
      process.exit(0);
    `);
    fs.writeFileSync(path.join(cwd, 'scripts/verify-web-mobile.mjs'), `
      import { spawn } from 'node:child_process';
      import { fileURLToPath } from 'node:url';
      spawn(process.execPath, [
        fileURLToPath(new URL('./verify-ci-local.mjs', import.meta.url)), '--fast-stages=repo-contract',
      ], { stdio: 'inherit', env: { ...process.env, HUB_LOCAL_CI_NO_LOCK: '1' } });
    `);
    fs.writeFileSync(path.join(cwd, 'scripts/verify-repo-guardrails.mjs'), `
      import { spawn } from 'node:child_process';
      import fs from 'node:fs';
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', detached: true });
      fs.writeFileSync(${JSON.stringify(gc2File)}, String(gc.pid));
      gc.unref();
      process.exit(0);
    `);
    fs.writeFileSync(path.join(cwd, 'scripts/test/web-experience.test.mjs'), 'setInterval(() => {}, 1000);');

    const child = fork(
      new URL('./fixtures/local-ci-runner-worker.mjs', import.meta.url),
      [pathToFileURL(path.join(cwd, 'scripts/verify-ci-local.mjs')).href, '--fast-stages=api,web'],
      { env: baseEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    );
    const closed = once(child, 'close');
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });

    for (let i = 0; i < 400 && (!fs.existsSync(gc1File) || !fs.existsSync(gc2File)); i += 1) {
      assert.equal(child.exitCode, null, output);
      await sleep(25);
    }
    const gc1 = Number(fs.readFileSync(gc1File, 'utf8').trim());
    const gc2 = Number(fs.readFileSync(gc2File, 'utf8').trim());
    trackPid(gc1);
    trackPid(gc2);
    assert.ok(gc1 > 0 && gc2 > 0, `Expected both grandchild PIDs, got gc1=${gc1}, gc2=${gc2}`);

    if (process.platform === 'win32') child.send(signal);
    else child.kill(signal);
    const [code] = await closed;
    assert.equal(code, signal === 'SIGINT' ? 130 : 143, output);
    assert.equal(isPidAlive(gc1), false, `${signal}: orphaned Lane 1 grandchild ${gc1} must be dead before exit`);
    assert.equal(isPidAlive(gc2), false, `${signal}: Lane 2 grandchild ${gc2} must be dead before exit`);
    assert.deepEqual(fs.existsSync(lockDir) ? fs.readdirSync(lockDir) : [], [], `${signal}: lock must be empty after exit`);
  }
});

test('Stage 4 parallel copilot + stackchan failure settles sibling, terminates grandchildren, cleans temp homes, and never throws TypeError (#1260)', (t) => {
  const { cwd, home, eventsDir, baseEnv, trackPid } = createFixtureWorkspace(t);
  fs.mkdirSync(path.join(cwd, 'adapters/stackchan-gateway/test'), { recursive: true });
  const lockDir = path.join(home, '.web-agent-hub', 'locks', 'verify-ci-local-fast.lock');
  const dshReadyFile = path.join(eventsDir, 'stage3-dsh.ready');
  const gcPidFile = path.join(eventsDir, 'stage4-sibling-gc.pid');
  const homesFile = path.join(eventsDir, 'stage4-homes.jsonl');

  fs.writeFileSync(path.join(cwd, 'adapters/dsh-plugin/scripts/build.mjs'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(cwd, 'adapters/dsh-plugin/scripts/verify-dsh-contract.mjs'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(cwd, 'adapters/dsh-plugin/test/dsh.test.mjs'), `
    import fs from 'node:fs';
    fs.appendFileSync(${JSON.stringify(homesFile)}, JSON.stringify(process.env.HOME) + '\\n');
    fs.writeFileSync(${JSON.stringify(dshReadyFile)}, 'ok');
    process.exit(0);
  `);
  fs.writeFileSync(path.join(cwd, 'adapters/copilot-worker/test/fail.test.mjs'), `
    import fs from 'node:fs';
    fs.appendFileSync(${JSON.stringify(homesFile)}, JSON.stringify(process.env.HOME) + '\\n');
    const deadline = Date.now() + 10_000;
    const tick = () => {
      if ((fs.existsSync(${JSON.stringify(dshReadyFile)}) && fs.existsSync(${JSON.stringify(gcPidFile)})) || Date.now() >= deadline) {
        setTimeout(() => process.exit(23), 30);
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  `);
  fs.writeFileSync(path.join(cwd, 'adapters/stackchan-gateway/test/chatty.test.mjs'), `
    import { spawn } from 'node:child_process';
    import fs from 'node:fs';
    fs.appendFileSync(${JSON.stringify(homesFile)}, JSON.stringify(process.env.HOME) + '\\n');
    const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', detached: true });
    gc.unref();
    console.log('chatty-stackchan-ready');
    fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
    setInterval(() => console.log('chatty-stackchan-tick'), 15);
  `);

  const res = spawnSync(
    process.execPath,
    [path.join(cwd, 'scripts/verify-ci-local.mjs'), '--fast-stages=adapters'],
    { cwd, env: baseEnv, encoding: 'utf8', timeout: 30000 },
  );
  const gcPid = Number(fs.existsSync(gcPidFile) ? fs.readFileSync(gcPidFile, 'utf8').trim() : '0');
  trackPid(gcPid);
  assert.notEqual(res.status, 0, `Expected non-zero exit, got ${res.status}`);
  assert.doesNotMatch(res.stderr || '', /TypeError|Cannot read properties of null/, `Must not crash with null coordinator TypeError:\n${res.stderr}`);
  assert.ok(gcPid > 0, 'Sibling stackchan grandchild PID must be recorded');
  assert.equal(isPidAlive(gcPid), false, `Sibling stackchan grandchild ${gcPid} must be terminated before exit`);
  assert.equal(fs.existsSync(lockDir), true, `Expected real fast lock dir to exist: ${lockDir}`);
  assert.deepEqual(fs.readdirSync(lockDir), [], 'Fast lock dir must have zero remaining slot entries');
  const recordedHomes = fs.existsSync(homesFile)
    ? fs.readFileSync(homesFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
    : [];
  assert.equal(recordedHomes.length, 3, `Expected 3 isolated temp homes, got ${recordedHomes.length}`);
  for (const dir of recordedHomes) {
    assert.equal(fs.existsSync(dir), false, `Temp home must be cleaned up: ${dir}`);
  }
});
