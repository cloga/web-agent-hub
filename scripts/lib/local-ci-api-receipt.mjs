import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { audited, quoteFixture, receiptTest } from './local-ci-api-audit.mjs';
import { apiGraphInputs } from './local-ci-api-loader.mjs';
import { acquireLocalCiLock } from './local-ci-lock.mjs';

export { receiptTest };
const testPath = `api/test/${receiptTest}`;
const ttlMs = 30 * 60 * 1000;
const hash = (data) => createHash('sha256').update(data).digest('hex');
const digest = (data) => hash(JSON.stringify(data));

const executor = ['scripts/verify-fast.mjs', 'scripts/verify-ci-local.mjs',
  'scripts/lib/local-ci-api-audit.mjs', 'scripts/lib/local-ci-api-loader.mjs', 'scripts/lib/local-ci-api-opaque.mjs',
  'scripts/lib/local-ci-api-receipt.mjs', 'scripts/lib/local-ci-lock.mjs', 'scripts/lib/vendor/acorn/acorn.mjs'];
const requiredManifests = ['package.json', 'api/package.json'];
const packageInputs = ['package-lock.json', 'api/package-lock.json',
  'api/test/package.json', 'api/src/package.json', 'api/src/lib/package.json', 'api/src/functions/package.json',
  'scripts/package.json', 'scripts/lib/package.json'];

export function isCi(env) {
  return Object.keys(env).some((name) => /^(CI|CONTINUOUS_INTEGRATION|GITHUB_ACTIONS|TF_BUILD|JENKINS_URL|TEAMCITY_VERSION)$/i.test(name));
}

const MAX_GIT_CONFIG_PARAMETERS = 32;

function isSafeGitConfigEntry(rawKey, rawValue) {
  if (typeof rawKey !== 'string' || typeof rawValue !== 'string') return false;
  if (/[\0-\x1f\x7f]/.test(rawKey) || /[\0-\x1f\x7f]/.test(rawValue)) return false;
  const key = rawKey.toLowerCase();
  const value = rawValue.toLowerCase();
  if (key === 'core.fsmonitor' && value === 'false') return true;
  if (key === 'safe.barerepository' && /^(explicit|all)$/.test(value)) return true;
  if (key === 'credential.interactive' && /^(false|never)$/.test(value)) return true;
  if (/^credential(?:\.[^=\r\n]+)?\.helper$/.test(key)) return true;
  return false;
}

function parseGitConfigParameters(raw) {
  if (typeof raw !== 'string') return null;
  const entries = [];
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && raw[i] === ' ') i++;
    if (i >= len) break;
    if (raw[i] !== "'") return null;
    i++;
    let token = '';
    let closed = false;
    while (i < len) {
      if (raw[i] === "'") {
        if (raw.slice(i, i + 4) === "'\\''") {
          token += "'";
          i += 4;
          continue;
        }
        i++;
        closed = true;
        break;
      }
      token += raw[i++];
    }
    if (!closed || (i < len && raw[i] !== ' ')) return null;
    const eq = token.indexOf('=');
    if (eq <= 0) return null;
    entries.push([token.slice(0, eq), token.slice(eq + 1)]);
    if (entries.length > MAX_GIT_CONFIG_PARAMETERS) return null;
  }
  return entries;
}

export function hasGitScopeOverride(env) {
  const vars = Object.fromEntries(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]));
  if (Object.keys(vars).some((name) =>
    /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|REPLACE_REF_BASE|GRAFT_FILE|SHALLOW_FILE|QUARANTINE_PATH|CONFIG_GLOBAL|CONFIG_SYSTEM)$/.test(name))) return true;
  if (vars.GIT_CONFIG_PARAMETERS !== undefined) {
    const parsed = parseGitConfigParameters(vars.GIT_CONFIG_PARAMETERS);
    if (!parsed || parsed.some(([key, value]) => !isSafeGitConfigEntry(key, value))) return true;
  }
  const count = vars.GIT_CONFIG_COUNT ?? '0';
  if (!/^(?:[0-9]|1[0-6])$/.test(count)) return true;
  for (let index = 0; index < Number(count); index++) {
    if (!isSafeGitConfigEntry(vars[`GIT_CONFIG_KEY_${index}`], vars[`GIT_CONFIG_VALUE_${index}`])) return true;
  }
  return false;
}

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function statId(stat) {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
}

function gitOutput(root, env, ...args) {
  const result = spawnSync('git', ['--no-replace-objects', '--no-optional-locks',
    '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], {
    cwd: root, env, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`cannot inspect Git ${args[0]}`);
  return result.stdout;
}

export function apiGitStatus(root, env) {
  return gitOutput(root, env, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=none');
}

export function assertApiGitStable(root, env) {
  const markers = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer'];
  const paths = gitOutput(root, env, 'rev-parse', '--path-format=absolute',
    ...markers.flatMap((marker) => ['--git-path', marker])).trimEnd().split(/\r?\n/);
  if (paths.length !== markers.length || paths.some((file) => !path.isAbsolute(file))) {
    throw new Error('cannot identify Git operation state');
  }
  const inProgress = paths.findIndex((file) => fs.lstatSync(file, { throwIfNoEntry: false }));
  if (inProgress !== -1) throw new Error(`Git operation in progress (${markers[inProgress]})`);
  const index = gitOutput(root, env, 'ls-files', '-v', '-z');
  if ((index && !index.endsWith('\0')) || index.split('\0').some((entry) => entry && !entry.startsWith('H '))) {
    throw new Error('Git index contains hidden or unreadable inputs');
  }
}

export const apiPlanStamp = hash;

export function readApiPlanInputs(root, inputs) {
  const entries = new Map();
  const hashes = [];
  const identities = [];
  for (const file of inputs) {
    const [bytes, identity] = fileInput(path.join(root, file), false, file);
    const sha256 = hash(bytes);
    entries.set(file, { bytes, sha256, identity });
    hashes.push([file, sha256]);
    identities.push(identity);
  }
  return { entries, inputsDigest: digest(hashes), identities };
}

export function apiPlanSnapshot(root, env, context, { duringExecution = false } = {}) {
  const errorMessage = duringExecution
    ? 'API inputs changed during execution; rerun verification.'
    : 'API verification plan is stale; rerun verification.';
  if (context.graph) assertApiGitStable(root, env);
  const revisions = gitOutput(root, env, 'rev-parse', 'HEAD^{commit}', `${context.baselineRef}^{commit}`).trim();
  const status = apiGitStatus(root, env);
  if (revisions.replaceAll('\r', '') !== `${context.head}\n${context.baseline}` || hash(status) !== context.stamp ||
      gitOutput(root, env, 'merge-base', '--all', context.baseline, context.head).trim() !== context.mergeBase) {
    throw new Error(errorMessage);
  }
  const { inputsDigest, identities } = readApiPlanInputs(root, context.graph ? apiGraphInputs(root) : context.inputs);
  if (inputsDigest !== context.inputsDigest) throw new Error(errorMessage);
  return digest([inputsDigest, identities]);
}

function fileInput(file, optional, label = 'an input') {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat && optional) return [null, null];
  if (!stat?.isFile() || !samePath(fs.realpathSync(file), file)) throw new Error(`${label} is missing or linked`);
  const bytes = fs.readFileSync(file);
  if (statId(stat) !== statId(fs.lstatSync(file, { bigint: true }))) throw new Error(`${label} changed while reading`);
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

function requirePrivateWindowsAcl(paths, env) {
  if (process.platform !== 'win32') return;
  const command = `
    $ErrorActionPreference = 'Stop'
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trusted = @($user, 'S-1-5-18', 'S-1-5-32-544')
    $sid = [Security.Principal.SecurityIdentifier]
    $read = [Security.AccessControl.FileSystemRights]::ReadAndExecute -bor [Security.AccessControl.FileSystemRights]::Synchronize
    foreach ($item in (ConvertFrom-Json $env:WAH_API_ACL_PATHS)) {
      if ([IO.Directory]::Exists($item)) { $acl = [IO.Directory]::GetAccessControl($item) }
      else { $acl = [IO.File]::GetAccessControl($item) }
      $rules = $acl.GetAccessRules($true, $true, $sid)
      if ($acl.GetOwner($sid).Value -notin $trusted -or $rules.Count -eq 0) { exit 1 }
      foreach ($rule in $rules) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted -and
            ($rule.FileSystemRights -band (-bnot $read))) { exit 1 }
      }
    }`;
  const windows = process.env.SystemRoot;
  if (!windows || !path.isAbsolute(windows)) throw new Error('Windows system directory is unavailable');
  const result = spawnSync(path.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', command], {
      env: { ...env, WAH_API_ACL_PATHS: JSON.stringify(paths) }, windowsHide: true, timeout: 15000,
    });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Windows receipt storage ACL is not verified');
}

export async function runWithApiReceipt({ root, env, context, command, signal, log, run }) {
  const report = (message) => log(`[verify-fast] API receipt: ${message}`);
  const execute = async () => {
    await run();
    log('[verify-fast] API test files: ran=1 reused=0');
  };
  if (isCi(env) || hasGitScopeOverride(env) || Object.entries(env).some(([name, value]) => value &&
      /^(NODE_OPTIONS|NODE_ICU_DATA|NODE_V8_COVERAGE|NODE_COMPILE_CACHE|NODE_TEST_CONTEXT)$/i.test(name))) {
    report('disabled by runtime or Git environment; executing.');
    return execute();
  }
  const git = (...args) => gitOutput(root, env, ...args).trim();
  let directory, scope, lock, receipt, temporary;
  try {
    const [top, gitDir, commonDir] = git('rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir')
      .split(/\r?\n/).map((value) => path.normalize(value));
    if (!gitDir || !commonDir || !samePath(root, top) || !samePath(fs.realpathSync(gitDir), gitDir) ||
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
    receipt = path.join(directory, 'receipt');
    temporary = path.join(directory, 'receipt.tmp');
    const existing = [receipt, temporary].filter((file) => privateEntry(file, false));
    requirePrivateWindowsAcl([...new Set([root, path.dirname(commonDir), commonDir, path.dirname(gitDir),
      gitDir, directory, lockDir, ...existing])], env);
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
    for (const [file, expected] of [...audited, ...[quoteFixture, ...executor, ...requiredManifests, ...packageInputs].map((file) => [file])]) {
      const [bytes, identity] = fileInput(path.join(root, file), packageInputs.includes(file));
      if (expected && hash(bytes.toString('utf8').replaceAll('\r\n', '\n')) !== expected) {
        throw new Error('test dependency is outside the reproducibility audit');
      }
      content.push([file, bytes && hash(bytes)]);
      identities.push(identity);
    }
    const require = createRequire(path.join(root, testPath));
    for (const file of [...audited.keys()].slice(1).concat(quoteFixture)) {
      const relative = path.posix.relative('api/test', file);
      const specifier = file.endsWith('.json') ? `./${relative}` : relative.slice(0, -3);
      if (!samePath(require.resolve(specifier), path.join(root, file))) throw new Error('test resolution changed');
    }
    const relevantEnv = Object.entries(env)
      .filter(([name]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TZ|LANG|LANGUAGE|LC_\w+|NODE_PATH|UV_THREADPOOL_SIZE)$/i.test(name))
      .sort(([a], [b]) => a.localeCompare(b));
    const binary = fs.realpathSync(process.execPath);
    const runtime = [binary, statId(fs.statSync(binary, { bigint: true })), process.versions, process.platform, process.arch, os.release()];
    const key = digest([scope, context.head, context.mergeBase, context.baseline, context.args, command, content, runtime, relevantEnv]);
    return { key, identities };
  };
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
    let after;
    try {
      after = snapshot();
    } catch (error) {
      throw new Error(`API inputs could not be verified after execution: ${error.message}`, { cause: error });
    }
    if (digest(after) !== digest(before)) throw new Error('API inputs changed during execution; rerun verification.');
    try {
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
