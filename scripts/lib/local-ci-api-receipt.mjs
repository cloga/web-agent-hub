import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { acquireLocalCiLock } from './local-ci-lock.mjs';

export const receiptTest = 'work-order-quotes.test.js';
const testPath = `api/test/${receiptTest}`;
const ttlMs = 30 * 60 * 1000;
const hash = (data) => createHash('sha256').update(data).digest('hex');
const digest = (data) => hash(JSON.stringify(data));

// This suite uses Node built-ins, two local modules and two fixed snippets read
// as text from sessions.js. A behavior change in any of them needs a new audit.
const audited = new Map([
  [testPath, '4b3a0279915660d160c803811e49bdbdb546e180074c95eaa9313a3ac50340a6'],
  ['api/src/lib/anomalyInbox.js', '7de82ab71677a41e4e82c853ce0152686b860b845701511900f3603b7e86e398'],
  ['api/src/lib/protocol.js', 'd71e539713e76f2be621aea7b4c3d8847f0f2cf8c4c64065787d0464e7dbab3e'],
  ['api/src/functions/sessions.js', 'c81330dd3179869e7d1242c3897d2c84331012ffd0611a808afc80e47ef9e1f7'],
]);
const executor = ['scripts/verify-fast.mjs', 'scripts/verify-ci-local.mjs',
  'scripts/lib/local-ci-api-receipt.mjs', 'scripts/lib/local-ci-lock.mjs'];
const packageInputs = ['package.json', 'package-lock.json', 'api/package.json', 'api/package-lock.json',
  'api/test/package.json', 'api/src/package.json', 'api/src/lib/package.json', 'api/src/functions/package.json',
  'scripts/package.json', 'scripts/lib/package.json'];

export function isCi(env) {
  return Object.keys(env).some((name) => /^(CI|CONTINUOUS_INTEGRATION|GITHUB_ACTIONS|TF_BUILD|JENKINS_URL|TEAMCITY_VERSION)$/i.test(name));
}

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function statId(stat) {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
}

function fileInput(file, optional) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat && optional) return [null, null];
  if (!stat?.isFile() || !samePath(fs.realpathSync(file), file)) throw new Error('an input is missing or linked');
  const bytes = fs.readFileSync(file);
  if (statId(stat) !== statId(fs.lstatSync(file, { bigint: true }))) throw new Error('an input changed while reading');
  return [bytes, statId(stat)];
}

function privateEntry(file, directory) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) ||
      !samePath(fs.realpathSync(file), file) ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
    throw new Error('untrusted receipt storage');
  }
  return stat;
}

export async function runWithApiReceipt({ root, env, context, command, signal, log, run }) {
  const report = (message) => log(`[verify-fast] API receipt: ${message}`);
  const execute = async () => {
    await run();
    log('[verify-fast] API test files: ran=1 reused=0');
  };
  if (isCi(env) || Object.entries(env).some(([name, value]) => value &&
      /^(NODE_OPTIONS|NODE_PATH|NODE_ICU_DATA|NODE_V8_COVERAGE|NODE_COMPILE_CACHE|NODE_TEST_CONTEXT|GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_NO_REPLACE_OBJECTS)$/i.test(name))) {
    report('disabled by runtime or Git environment; executing.');
    return execute();
  }
  const git = (...args) => {
    const result = spawnSync('git', ['--no-replace-objects', '--no-optional-locks',
      '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], {
      cwd: root, env, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    });
    if (result.status !== 0) throw new Error(`cannot inspect Git ${args[0]}`);
    return result.stdout.trim();
  };
  let directory, scope, lock;
  try {
    const [top, gitDir] = git('rev-parse', '--show-toplevel', '--absolute-git-dir').split(/\r?\n/).map((value) => path.normalize(value));
    if (!gitDir || !samePath(root, top) || !samePath(fs.realpathSync(gitDir), gitDir) ||
        gitDir.startsWith('\\\\')) throw new Error('Git worktree scope is not local and canonical');
    const metadata = fs.statSync(gitDir, { bigint: true });
    if (process.getuid && (metadata.uid !== BigInt(process.getuid()) || (metadata.mode & 0o022n) !== 0n)) {
      throw new Error('Git worktree metadata is shared');
    }
    scope = [root, gitDir, String(metadata.dev), String(metadata.ino), os.hostname(), os.userInfo().username];
    directory = path.join(gitDir, 'wah-api-fast');
    try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (!privateEntry(directory, true)) throw new Error('receipt directory is missing');
    const lockDir = path.join(directory, 'lease');
    try { fs.mkdirSync(lockDir, { mode: 0o700 }); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (!privateEntry(lockDir, true)) throw new Error('receipt lease directory is missing');
    const slot = path.join(lockDir, 'slot-0');
    const slotStat = fs.lstatSync(slot, { throwIfNoEntry: false });
    if (slotStat && !slotStat.isDirectory()) throw new Error('receipt lease slot is not a directory');
    lock = await acquireLocalCiLock({ lockDir, env: {}, args: [], cwd: root, signal, log });
  } catch (error) {
    signal.throwIfAborted();
    report(`scope unavailable (${error.code ?? error.message}); executing.`);
    return execute();
  }

  const snapshot = () => {
    const [head, baseline, extra] = git('rev-parse', 'HEAD^{commit}', `${context.baselineRef}^{commit}`).split(/\r?\n/);
    if (extra !== undefined || head !== context.head || baseline !== context.baseline ||
        git('merge-base', '--all', context.baseline, context.head) !== context.mergeBase ||
        git('status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none') ||
        git('ls-files', '-v', '-z').split('\0').some((entry) => entry && !entry.startsWith('H '))) {
      throw new Error('dirty or changed Git inputs');
    }
    const content = [];
    const identities = [];
    for (const [file, expected] of [...audited, ...executor.map((file) => [file]), ...packageInputs.map((file) => [file])]) {
      const [bytes, identity] = fileInput(path.join(root, file), packageInputs.includes(file));
      if (expected && hash(bytes.toString('utf8').replaceAll('\r\n', '\n')) !== expected) {
        throw new Error('test dependency is outside the reproducibility audit');
      }
      content.push([file, bytes && hash(bytes)]);
      identities.push(identity);
    }
    const require = createRequire(path.join(root, testPath));
    for (const file of [...audited.keys()].slice(1)) {
      const specifier = path.posix.relative('api/test', file).slice(0, -3);
      if (!samePath(require.resolve(specifier), path.join(root, file))) throw new Error('test resolution changed');
    }
    const relevantEnv = Object.entries(env)
      .filter(([name]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TZ|LANG|LANGUAGE|LC_\w+|UV_THREADPOOL_SIZE)$/i.test(name))
      .sort(([a], [b]) => a.localeCompare(b));
    const binary = fs.realpathSync(process.execPath);
    const runtime = [binary, statId(fs.statSync(binary, { bigint: true })), process.versions, process.platform, process.arch, os.release()];
    const key = digest([scope, context.head, context.mergeBase, context.baseline, context.args, command, content, runtime, relevantEnv]);
    return { key, identities };
  };
  const receipt = path.join(directory, 'receipt');
  const temporary = path.join(directory, 'receipt.tmp');
  const unlink = (file) => {
    try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  };
  try {
    let before;
    try {
      if (!context.force) before = snapshot();
      const stat = privateEntry(receipt, false);
      if (before && stat && stat.size <= 160) {
        const [created, key, integrity, extra] = fs.readFileSync(receipt, 'utf8').split(' ');
        const age = Date.now() - Number(created);
        if (extra === undefined && /^\d{13}$/.test(created) && age >= 0 && age <= ttlMs &&
            key === before.key && integrity === digest([created, key])) {
          signal.throwIfAborted();
          log('[verify-fast] API test files: ran=0 reused=1 (local success receipt)');
          return;
        }
        report('record expired, invalid, or for different inputs; executing.');
      }
    } catch (error) {
      signal.throwIfAborted();
      report(`${error.code ?? error.message}; executing.`);
      before = undefined;
    }
    try {
      unlink(receipt);
      unlink(temporary);
    } catch (error) {
      report(`could not clear receipt (${error.code ?? error.message}); executing without publication.`);
      before = undefined;
    }
    if (context.force) report('forced rerun; executing.');
    await execute();
    if (!before || signal.aborted) return;
    try {
      const after = snapshot();
      if (digest(after) !== digest(before)) throw new Error('inputs changed during execution');
      const created = String(Date.now());
      fs.writeFileSync(temporary, `${created} ${before.key} ${digest([created, before.key])}`, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, receipt);
    } catch (error) {
      report(`not saved (${error.code ?? error.message}).`);
    }
  } finally {
    lock.release();
  }
}
