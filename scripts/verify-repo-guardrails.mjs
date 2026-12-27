#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { loadHumanApprovalPolicy } from './agent-risk-tier.mjs';
import { verifyServerFrameDelivery } from './lib/server-frame-delivery.mjs';
import { verifyDocPathReferences } from './lib/doc-path-guardrails.mjs';
import {
  discoverAdapterPackages,
  verifyAdapterReleaseIncludes,
  verifyAdapterTestCoverage,
  verifyForbiddenHostTokenHeader,
  verifyPublishWorkflowGates,
} from './lib/adapter-guardrails.mjs';
import { readWebAssetReferences, stampWebAssetHashes } from './configure-swa-deployment.mjs';

export {
  discoverAdapterPackages,
  verifyAdapterReleaseIncludes,
  verifyAdapterTestCoverage,
  verifyDocPathReferences,
  verifyForbiddenHostTokenHeader,
  verifyPublishWorkflowGates,
};

// Transitional Phase 1 allowlist: sibling Phase 1 PR wires test:stackchan, test:camera,
// and publish-stackchan-gateway.yml pre-push gate. Remove once Phase 1 lands on main.
const PHASE1_PENDING_ADAPTERS = Object.freeze(['camera-device', 'stackchan-gateway']);
const PHASE1_PENDING_PUBLISH_WORKFLOWS = Object.freeze(['publish-stackchan-gateway.yml']);

const scriptPath = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(scriptPath), '..');
const ENTRY_POINTS = [
  'adapters/copilot-worker/src/index.mjs',
  'adapters/copilot-worker/src/supervisor.mjs',
];
const RELEASE_SCRIPT = 'adapters/copilot-worker/scripts/build-release.mjs';
const INCLUDE_SOURCE = 'adapters/copilot-worker/src/releaseBundle.mjs';
const DSH_PACKAGE_FILE = 'adapters/dsh-plugin/package.json';
const COPILOT_PACKAGE_FILE = 'adapters/copilot-worker/package.json';
const BRIDGE_FILE = 'adapters/shared/bridge.mjs';
const DSH_SHELL_FILE = 'adapters/dsh-plugin/src/index.mjs';
const DSH_RUNTIME_FILE = 'adapters/dsh-plugin/src/runtime.mjs';
const REQUIRED_WEB_ASSETS = ['styles.css', 'queue-manager.js', 'game-room.js', 'mcp-settings.js', 'azure-auth.js', 'github-auth.js', 'copilot-auth.js', 'decision-inbox.js', 'pr-metrics.css', 'pr-metrics.js', 'app.js', 'qr.js'];
export const PUBLIC_ROOT_COMMIT = '9e0a70a3f472e38c0f36276d7166b467cacdb1c6';
const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const STABLE_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const validSemver = (value) => typeof value === 'string' && SEMVER_RE.test(value)
  && !SEMVER_RE.exec(value)[4]?.split('.').some((part) => /^0\d+$/.test(part));

export function collectRuntimeModules(repoRoot = ROOT, entryPoints = ENTRY_POINTS) {
  // V8 parses static imports/re-exports without linking or executing adapter code.
  if (typeof vm.SourceTextModule !== 'function') {
    return JSON.parse(execFileSync(process.execPath, [
      '--experimental-vm-modules', '--no-warnings', scriptPath,
      '--scan-imports', repoRoot, JSON.stringify(entryPoints),
    ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));
  }
  const visited = new Set();
  function visit(file) {
    const relative = path.relative(repoRoot, file);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
      throw new Error(`Runtime import escapes the repository: ${file}`);
    }
    const name = relative.split(path.sep).join('/');
    if (visited.has(name)) return;
    visited.add(name);
    const source = fs.readFileSync(file, 'utf8');
    const module = new vm.SourceTextModule(source, { identifier: file });
    for (const specifier of module.dependencySpecifiers) {
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
      const dependency = fileURLToPath(new URL(specifier, pathToFileURL(file)));
      if (path.extname(dependency) === '.mjs') visit(dependency);
    }
  }
  for (const entry of entryPoints) visit(path.resolve(repoRoot, entry));
  return [...visited].sort();
}

export function readReleaseIncludeFiles(repoRoot = ROOT) {
  const source = fs.readFileSync(path.join(repoRoot, INCLUDE_SOURCE), 'utf8');
  const literal = /\bconst\s+INCLUDE_FILES\s*=\s*\[([\s\S]*?)\]\s*;/.exec(source)?.[1];
  if (!literal) throw new Error(`${INCLUDE_SOURCE}: cannot find literal INCLUDE_FILES array`);
  const text = literal.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, '');
  const strings = /(['"])([^'"\r\n\\]+)\1/g;
  const files = [...text.matchAll(strings)].map((match) => match[2]);
  if (!files.length || text.replace(strings, '').replace(/[\s,]/g, '')) {
    throw new Error(`${INCLUDE_SOURCE}: INCLUDE_FILES must contain literal relative file paths`);
  }
  return files;
}

export function verifyReleaseIncludes(repoRoot = ROOT) {
  const runtimeFiles = collectRuntimeModules(repoRoot);
  const included = new Set(readReleaseIncludeFiles(repoRoot));
  const missing = runtimeFiles.filter((file) => !included.has(file));
  if (missing.length) {
    throw new Error(
      `${INCLUDE_SOURCE}: runtime files missing from INCLUDE_FILES:\n${missing.join('\n')}\n`
      + `Fix: add the missing relative path(s) to INCLUDE_FILES in ${INCLUDE_SOURCE}.`,
    );
  }
  return runtimeFiles;
}

function requiredMatch(source, pattern, location) {
  const value = pattern.exec(source)?.[1];
  if (!value) throw new Error(`${location}: cannot read version literal`);
  return value;
}

export function verifyAdapterVersions(repoRoot = ROOT) {
  const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');
  const hostsFile = 'api/src/lib/hostUpdates.js';
  const recommended = /RECOMMENDED_ADAPTER_VERSIONS\s*=\s*Object\.freeze\(\s*\{([\s\S]*?)\}\s*\)/.exec(read(hostsFile))?.[1];
  if (!recommended) throw new Error(`${hostsFile}: cannot read RECOMMENDED_ADAPTER_VERSIONS`);
  const workerFile = ENTRY_POINTS[0];
  const workerFunction = /function readWorkerPackageVersion\(\)\s*\{([\s\S]*?)\n\}/.exec(read(workerFile))?.[1] || '';
  const groups = [
    {
      adapter: 'copilot-cli',
      packageFile: COPILOT_PACKAGE_FILE,
      runtimeFile: workerFile,
      runtimeVersion: requiredMatch(workerFunction, /\breturn\s+['"]([^'"]+)['"]\s*;/, `${workerFile} fallback`),
      recommendedVersion: requiredMatch(recommended, /['"]copilot-cli['"]\s*:\s*['"]([^'"]+)['"]/, hostsFile),
    },
    {
      adapter: 'dsh',
      packageFile: DSH_PACKAGE_FILE,
      runtimeFile: BRIDGE_FILE,
      runtimeVersion: requiredMatch(read(BRIDGE_FILE), /\bversion\s*=\s*['"]([^'"]+)['"]/, `${BRIDGE_FILE} default`),
      recommendedVersion: requiredMatch(recommended, /\bdsh\s*:\s*['"]([^'"]+)['"]/, hostsFile),
    },
  ];
  const errors = [];
  const versions = {};
  for (const group of groups) {
    const packageVersion = JSON.parse(read(group.packageFile)).version;
    const values = [packageVersion, group.runtimeVersion, group.recommendedVersion];
    if (values.some((value) => !validSemver(value))
      || new Set(values).size !== 1) {
      errors.push(`${group.adapter} version mismatch: ${group.packageFile}=${packageVersion}; ${group.runtimeFile}=${group.runtimeVersion}; ${hostsFile} RECOMMENDED_ADAPTER_VERSIONS[${group.adapter}]=${group.recommendedVersion}`);
    }
    versions[group.adapter] = packageVersion;
  }
  if (errors.length) {
    throw new Error(
      `${errors.join('\n')}\n`
      + `Fix: align versions across package.json, runtime/shell/bridge constants (${ENTRY_POINTS[0]}, ${BRIDGE_FILE}, ${DSH_SHELL_FILE}, ${DSH_RUNTIME_FILE}), and ${hostsFile} (RECOMMENDED_ADAPTER_VERSIONS).`,
    );
  }
  for (const [file, pattern] of [
    [DSH_SHELL_FILE, /\bSHELL_VERSION\s*=\s*['"]([^'"]+)['"]/],
    [DSH_RUNTIME_FILE, /\bRUNTIME_VERSION\s*=\s*['"]([^'"]+)['"]/],
  ]) {
    const actual = requiredMatch(read(file), pattern, file);
    if (actual !== versions.dsh) {
      throw new Error(
        `${file}: DSH version ${actual} must match ${DSH_PACKAGE_FILE} ${versions.dsh}.\n`
        + `Fix: update the version constant in ${file} to '${versions.dsh}', then run npm run build:dsh && node adapters/dsh-plugin/scripts/verify-dsh-contract.mjs.`,
      );
    }
  }
  const dshPackage = JSON.parse(read(DSH_PACKAGE_FILE));
  const minimum = dshPackage.dsh?.minShellVersion;
  if (!STABLE_SEMVER_RE.test(versions.dsh) || !STABLE_SEMVER_RE.test(minimum) || compareSemver(minimum, versions.dsh) > 0) {
    throw new Error(`${DSH_PACKAGE_FILE}: DSH version and minShellVersion must be stable semver, with minShellVersion <= version.`);
  }
  return versions;
}

function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(String(a || '').trim());
  const mb = SEMVER_RE.exec(String(b || '').trim());
  if (!ma || !mb) throw new Error(`Invalid semver comparison: ${a} vs ${b}`);
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const preA = ma[4] || '';
  const preB = mb[4] || '';
  if (preA === preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;
  const partsA = preA.split('.');
  const partsB = preB.split('.');
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= partsA.length) return -1;
    if (i >= partsB.length) return 1;
    const pa = partsA[i];
    const pb = partsB[i];
    if (pa === pb) continue;
    const na = /^\d+$/.test(pa);
    const nb = /^\d+$/.test(pb);
    if (na && nb) return Number(pa) > Number(pb) ? 1 : -1;
    if (na !== nb) return na ? -1 : 1;
    return pa > pb ? 1 : -1;
  }
  return 0;
}

function resolveRequiredBaseline(repoRoot, baseRef, git) {
  if (/^0{40,64}$/.test(baseRef)) baseRef = '';
  if (!fs.existsSync(path.join(repoRoot, '.git'))) {
    throw new Error('Adapter version guard requires Git metadata and a comparable baseline commit.');
  }
  const head = gitResult(repoRoot, git, ['rev-parse', '--verify', 'HEAD']);
  if (head.error?.code === 'ENOENT') {
    throw new Error('Adapter version guard requires a readable Git executable.');
  }
  if (head.status !== 0) {
    throw new Error('Adapter version guard requires a comparable HEAD commit.');
  }
  let baseline = baseRef;
  if (!baseline) {
    const mergeBase = gitResult(repoRoot, git, ['merge-base', 'origin/main', 'HEAD']);
    baseline = mergeBase.status === 0 ? 'origin/main' : 'HEAD^';
  }
  const resolved = gitResult(repoRoot, git, ['rev-parse', '--verify', '--end-of-options', `${baseline}^{commit}`]);
  if (resolved.status !== 0) {
    throw new Error(`Adapter version baseline is not a valid commit: ${baseRef || baseline}`);
  }
  return resolved.stdout.trim();
}

export function verifyAdapterVersionFloor({
  repoRoot = ROOT,
  baseRef = process.env.REPO_GUARDRAILS_BASE || '',
  git = 'git',
} = {}) {
  const currentVersions = verifyAdapterVersions(repoRoot);
  const baseline = resolveRequiredBaseline(repoRoot, baseRef, git);

  const readPackage = (commit, file) => {
    const res = gitResult(repoRoot, git, ['show', `${commit}:${file}`]);
    if (res.status !== 0) throw new Error(`Adapter version baseline ${commit} is missing ${file}`);
    let parsed;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      throw new Error(`Adapter version baseline ${commit} has invalid JSON in ${file}`);
    }
    if (!validSemver(parsed?.version)) {
      throw new Error(`Adapter version baseline ${commit} has invalid version in ${file}: ${parsed?.version}`);
    }
    return parsed;
  };

  const parentsResult = gitResult(repoRoot, git, ['show', '-s', '--format=%P', 'HEAD']);
  if (parentsResult.status !== 0) throw new Error('Cannot read Git parents for the adapter version check.');
  const parents = parentsResult.stdout.trim().split(/\s+/);
  // PR CI can check out a merge commit; compare the source branch to the target.
  const source = parents.length === 2 && parents.includes(baseline)
    ? parents.find((parent) => parent !== baseline) : 'HEAD';
  const forkResult = gitResult(repoRoot, git, ['merge-base', '--all', baseline, source]);
  const fork = forkResult.stdout?.trim();
  if (forkResult.status !== 0 || !/^[a-f0-9]{40,64}$/.test(fork)) {
    throw new Error('Adapter version guard requires a unique merge base with the target.');
  }

  const baseDsh = readPackage(baseline, DSH_PACKAGE_FILE);
  const baseVersions = {
    'copilot-cli': readPackage(baseline, COPILOT_PACKAGE_FILE).version,
    dsh: baseDsh.version,
  };
  const minShellVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, DSH_PACKAGE_FILE), 'utf8')).dsh.minShellVersion;
  const errors = [];
  for (const adapter of ['copilot-cli', 'dsh']) {
    const cmp = compareSemver(currentVersions[adapter], baseVersions[adapter]);
    if (cmp < 0) {
      errors.push(`${adapter} version downgrade detected: baseline ${baseVersions[adapter]} -> current ${currentVersions[adapter]} (version must not decrease).`);
    }
    if (cmp === 0 && fork !== baseline) {
      const file = adapter === 'dsh' ? DSH_PACKAGE_FILE : COPILOT_PACKAGE_FILE;
      if (compareSemver(baseVersions[adapter], readPackage(fork, file).version) > 0
        && compareSemver(readPackage(source, file).version, baseVersions[adapter]) === 0) {
        errors.push(`${adapter} adapter version collision: the PR and target independently claimed ${baseVersions[adapter]}. Choose a newer version.`);
      }
    }
    if (adapter === 'dsh' && cmp === 0 && minShellVersion !== baseDsh.dsh?.minShellVersion) {
      errors.push('DSH minShellVersion changes require a new shell package version.');
    }
  }
  if (errors.length) {
    throw new Error(
      `${errors.join('\n')}\n`
      + 'Fix: rebase onto origin/main and either keep the baseline semver (digest-driven rollout) or advance to a strictly higher semver across all synced version files.',
    );
  }

  return { baseRef: baseline, baseVersions, currentVersions };
}

export async function verifyReleaseBuild(repoRoot = ROOT) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-guardrails-release-'));
  try {
    const { buildCopilotWorkerRelease } = await import(pathToFileURL(path.join(repoRoot, RELEASE_SCRIPT)));
    const manifest = buildCopilotWorkerRelease({ repoRoot, outDir });
    if (!(manifest.sizeBytes > 0) || !fs.existsSync(path.join(outDir, 'bundle.bin'))
      || !fs.existsSync(path.join(outDir, 'manifest.json'))) {
      throw new Error(`${RELEASE_SCRIPT}: release build did not produce a nonempty bundle and manifest`);
    }
    const bytes = fs.readFileSync(path.join(outDir, 'bundle.bin'));
    if (bytes.length !== manifest.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== manifest.sha256) {
      throw new Error(`${RELEASE_SCRIPT}: bundle.bin does not match its manifest size and sha256`);
    }
    return manifest;
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

function gitResult(repoRoot, git, args, env = process.env) {
  const result = spawnSync(git, args, {
    cwd: repoRoot, env, encoding: 'utf8', windowsHide: true, timeout: 30000,
  });
  if (result.error && result.error.code !== 'ENOENT') throw result.error;
  return result;
}

export function verifyPublicRootCommit({ repoRoot = ROOT, expectedRoot = PUBLIC_ROOT_COMMIT, git = 'git' } = {}) {
  if (typeof expectedRoot !== 'string' || !/^[0-9a-f]{40,64}$/i.test(expectedRoot)) {
    throw new Error('Public root expectedRoot must be a 40-64 character hexadecimal SHA');
  }
  expectedRoot = expectedRoot.toLowerCase();
  const staticOnly = (reason) => ({ mode: 'static', reason, roots: [] });
  const workTree = path.resolve(repoRoot);
  const gitDir = path.join(workTree, '.git');
  if (!fs.lstatSync(gitDir, { throwIfNoEntry: false })) return staticOnly('no Git metadata');
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|SHALLOW_FILE|GRAFT_FILE|NAMESPACE)$/i.test(key)) delete env[key];
  }
  const runGit = (...args) => gitResult(workTree, git, [
    '--no-replace-objects', '--git-dir=.git', `--work-tree=${workTree}`, ...args,
  ], env);

  const shallow = runGit('rev-parse', '--is-shallow-repository');
  if (shallow.error?.code === 'ENOENT') return staticOnly('Git executable unavailable');
  if (shallow.status !== 0) throw new Error(`Public root git rev-parse --is-shallow-repository failed: ${shallow.stderr.trim()}`);
  const shallowState = shallow.stdout.trim();
  if (shallowState !== 'true' && shallowState !== 'false') {
    throw new Error(`Public root git rev-parse --is-shallow-repository returned an invalid state: ${JSON.stringify(shallowState)}`);
  }
  const top = runGit('rev-parse', '--show-toplevel');
  if (top.error?.code === 'ENOENT') return staticOnly('Git executable unavailable');
  if (top.status !== 0) throw new Error(`Public root git rev-parse --show-toplevel failed: ${top.stderr.trim()}`);
  const topLevel = top.stdout.replace(/\r?\n$/, '');
  if (!path.isAbsolute(topLevel) || path.relative(fs.realpathSync(workTree), fs.realpathSync(topLevel)) !== '') {
    throw new Error(`Public root Git worktree mismatch: expected ${workTree}, found ${topLevel}`);
  }

  const resolvedDir = runGit('rev-parse', '--absolute-git-dir');
  const commonDir = runGit('rev-parse', '--git-common-dir');
  if ([resolvedDir, commonDir].some((result) => result.error?.code === 'ENOENT')) {
    return staticOnly('Git executable unavailable');
  }
  const dirs = [resolvedDir, commonDir].map((result) => {
    const dir = result.stdout.replace(/\r?\n$/, '');
    if (result.status !== 0 || !dir) {
      throw new Error(`Public root cannot resolve the Git metadata directory: ${result.stderr.trim()}`);
    }
    return path.resolve(workTree, dir);
  });
  for (const dir of new Set(dirs)) {
    if (fs.lstatSync(path.join(dir, 'info', 'grafts'), { throwIfNoEntry: false })) {
      throw new Error('Public root cannot verify history with Git info/grafts present');
    }
  }

  const headPath = path.join(dirs[0], 'HEAD');
  if (!fs.lstatSync(headPath).isFile()) {
    throw new Error('Public root HEAD commit is unreadable: HEAD must be a regular file');
  }
  const rawHead = fs.readFileSync(headPath, 'utf8').replace(/\r?\n$/, '');
  const refFormat = runGit('rev-parse', '--show-ref-format');
  if (refFormat.error?.code === 'ENOENT') return staticOnly('Git executable unavailable');
  const reportedFormat = refFormat.stdout.replace(/\r?\n$/, '');
  // Older Git echoes unknown rev-parse flags and only supports the files backend.
  const backend = reportedFormat === '--show-ref-format' ? 'files' : reportedFormat;
  if (refFormat.status !== 0 || (backend !== 'files' && backend !== 'reftable')) {
    throw new Error('Public root HEAD commit is unreadable: cannot determine Git reference backend');
  }

  let name;
  let detachedHead;
  if (backend === 'reftable') {
    // The on-disk HEAD is a placeholder; inspect the first hop stored in the table.
    if (rawHead !== 'ref: refs/heads/.invalid') {
      throw new Error('Public root HEAD commit is unreadable: invalid reftable HEAD placeholder');
    }
    const firstHop = runGit('symbolic-ref', '--quiet', '--no-recurse', 'HEAD');
    if (firstHop.error?.code === 'ENOENT') return staticOnly('Git executable unavailable');
    if (firstHop.status === 0) {
      name = firstHop.stdout.replace(/\r?\n$/, '');
      if (!name) throw new Error('Public root HEAD commit is unreadable: empty reftable HEAD reference');
    } else if (firstHop.status === 1) {
      const oid = runGit('rev-parse', '--verify', '--quiet', 'HEAD');
      if (oid.error?.code === 'ENOENT') return staticOnly('Git executable unavailable');
      if (oid.status === 0) detachedHead = oid.stdout.replace(/\r?\n$/, '');
    } else {
      throw new Error(`Public root HEAD commit is unreadable: cannot read reftable HEAD: ${firstHop.stderr.trim()}`);
    }
  } else {
    name = /^ref: ([^\r\n]+)$/.exec(rawHead)?.[1];
    detachedHead = rawHead;
  }
  if (name) {
    if (!name.startsWith('refs/heads/')) {
      throw new Error(`Public root HEAD commit is unreadable: symbolic HEAD does not name a local branch (${name})`);
    }
    const format = runGit('check-ref-format', name);
    if (format.error?.code === 'ENOENT') return staticOnly('Git executable unavailable');
    if (format.status !== 0) throw new Error(`Public root HEAD commit is unreadable: invalid branch ref (${name})`);
    const branch = runGit('symbolic-ref', '--quiet', 'HEAD');
    if (branch.error?.code === 'ENOENT') return staticOnly('Git executable unavailable');
    if (branch.status !== 0 || branch.stdout.replace(/\r?\n$/, '') !== name) {
      throw new Error(`Public root HEAD commit is unreadable: unexpected symbolic ref chain for ${name}`);
    }
    if (backend === 'files') {
      const looseRefPath = path.join(dirs[1], name);
      const looseRef = fs.lstatSync(looseRefPath, { throwIfNoEntry: false });
      if (looseRef && (!looseRef.isFile()
        || !GIT_OBJECT_ID.test(fs.readFileSync(looseRefPath, 'utf8').replace(/\r?\n$/, '')))) {
        throw new Error(`Public root HEAD commit is unreadable: malformed loose branch ref (${name})`);
      }
    }
  } else if (!detachedHead || !GIT_OBJECT_ID.test(detachedHead)) {
    throw new Error('Public root HEAD commit is unreadable: no valid detached HEAD SHA');
  }

  const head = runGit('rev-parse', '--verify', '--quiet', 'HEAD^{commit}');
  if (head.error?.code === 'ENOENT') return staticOnly('Git executable unavailable');
  if (head.status !== 0 && head.status !== 1) {
    throw new Error(`Public root git rev-parse HEAD^{commit} failed: ${head.stderr.trim()}`);
  }
  if (!name && (head.status !== 0 || head.stdout.replace(/\r?\n$/, '') !== detachedHead.toLowerCase())) {
    throw new Error('Public root HEAD commit is unreadable: detached HEAD does not identify a commit');
  }
  if (name && head.status === 1) {
    const ref = runGit('show-ref', '--verify', '--quiet', '--', name);
    if (ref.error?.code === 'ENOENT') return staticOnly('Git executable unavailable');
    if (ref.status === 1 && !ref.stderr) {
      const refs = runGit('for-each-ref', '--count=1', '--format=%(refname)');
      if (refs.error?.code === 'ENOENT') return staticOnly('Git executable unavailable');
      if (refs.status === 0 && !refs.stdout && !refs.stderr) {
        // A deleted last branch can leave commits that no reference points to.
        const objects = runGit('cat-file', '--batch-all-objects', '--batch-check=%(objecttype)');
        if (objects.error?.code === 'ENOENT') return staticOnly('Git executable unavailable');
        if (objects.status === 0 && !objects.stderr && !/^commit\r?$/m.test(objects.stdout)) {
          return staticOnly('no comparable HEAD commit');
        }
      }
      throw new Error(`Public root HEAD commit is unreadable: missing ${name} in a repository that is not empty`);
    }
    throw new Error(`Public root HEAD commit is unreadable for ${name}${ref.stderr.trim() ? `: ${ref.stderr.trim()}` : ''}`);
  }
  if (name) {
    const type = runGit('cat-file', '-t', name);
    if (type.error?.code === 'ENOENT') return staticOnly('Git executable unavailable');
    if (type.status !== 0 || type.stdout.trim() !== 'commit') {
      throw new Error(`Public root HEAD commit is unreadable: ${name} does not identify a commit`);
    }
  }
  if (shallowState === 'true') {
    return { mode: 'shallow', reason: 'shallow repository cannot verify full root history', roots: [] };
  }

  const history = runGit('-c', 'core.commitGraph=false', 'rev-list', '--max-parents=0', 'HEAD');
  if (history.error?.code === 'ENOENT') return staticOnly('Git executable unavailable');
  if (history.status !== 0) throw new Error(`Public root git rev-list failed: ${history.stderr.trim()}`);
  const roots = history.stdout.trim().split(/\r?\n/).filter(Boolean);
  if (roots.length !== 1 || roots[0] !== expectedRoot) {
    throw new Error(`Public root mismatch: expected exactly one root (${expectedRoot}), found ${roots.length}: ${roots.join(', ') || '(none)'}`);
  }
  return { mode: 'verified', expectedRoot, roots };
}

export function verifyCacheBusting({ repoRoot = ROOT } = {}) {
  const web = path.join(repoRoot, 'web');
  const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
  const references = readWebAssetReferences(html);
  for (const { asset, url } of references) {
    if (url.searchParams.has('v')) {
      throw new Error(
        `web/index.html: /${asset} has a manual ?v= parameter; SWA deployment adds it automatically\n`
        + `Fix: remove ?v=... from /${asset} in web/index.html; scripts/configure-swa-deployment.mjs stamps SHA-256 hashes at deploy time.`,
      );
    }
  }
  for (const asset of REQUIRED_WEB_ASSETS) {
    if (references.filter((ref) => ref.asset === asset).length !== 1) {
      throw new Error(`web/index.html: expected exactly one local reference to /${asset}`);
    }
  }

  const bytes = new Map();
  const stamped = stampWebAssetHashes(html, (asset) => {
    const source = fs.readFileSync(path.join(web, asset));
    bytes.set(asset, source);
    return source;
  });
  if (stampWebAssetHashes(stamped, (asset) => bytes.get(asset)) !== stamped) {
    throw new Error('web/index.html: deployment asset stamping must be idempotent');
  }
  const changedAsset = references[0].asset;
  const changedBytes = Buffer.concat([bytes.get(changedAsset), Buffer.from([0])]);
  const changed = stampWebAssetHashes(html, (asset) => asset === changedAsset ? changedBytes : bytes.get(asset));
  const before = readWebAssetReferences(stamped);
  const after = readWebAssetReferences(changed);
  if (before.length !== references.length || after.length !== references.length) {
    throw new Error('web/index.html: deployment stamping changed the local asset reference count');
  }
  for (const [index, { asset }] of references.entries()) {
    const baseVersion = before[index].url.searchParams.getAll('v');
    const newVersion = after[index].url.searchParams.getAll('v');
    if (before[index].asset !== asset || after[index].asset !== asset
      || [baseVersion, newVersion].some((versions) => versions.length !== 1 || !/^[0-9a-f]{12}$/.test(versions[0]))
      || (baseVersion[0] !== newVersion[0]) !== (asset === changedAsset)) {
      throw new Error(`web/index.html: /${asset} must have a deterministic 12-hex deployment hash based on its own bytes`);
    }
  }

  return { checkedAssets: [...bytes.keys()] };
}

function verifySwaDeploymentWiring(repoRoot) {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'deploy-swa.yml'), 'utf8');
  const preflight = workflow.search(/^[ \t]*run: node scripts\/configure-swa-deployment\.mjs[ \t]*\r?$/m);
  const upload = workflow.search(/^[ \t]*npx --yes @azure\/static-web-apps-cli deploy \.\/web\s/m);
  if (preflight < 0 || upload <= preflight) {
    throw new Error('deploy-swa.yml: run the default configure-swa-deployment.mjs preflight before uploading ./web');
  }
}

export function verifyHumanApprovalPolicy(repoRoot = ROOT) {
  const policy = loadHumanApprovalPolicy(repoRoot);
  for (const file of policy.groups.approval_policy_self.exact_paths) {
    const target = path.join(repoRoot, file);
    if (!fs.existsSync(target) || !fs.lstatSync(target).isFile()) {
      throw new Error(`Missing regular self-protected file: ${file}`);
    }
  }
  return policy;
}

export function verifySourceFileLineRatchet(repoRoot = ROOT) {
  const cfgPath = path.join(repoRoot, 'config', 'file-size-ratchet.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const maxDefault = Number(cfg.maxDefaultLines) || 800;
  const ratchet = cfg.ratchet && typeof cfg.ratchet === 'object' ? cfg.ratchet : {};
  const roots = ['api/src', 'adapters', 'web', 'scripts'];
  const violations = [];
  let checked = 0;
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (['node_modules', 'dist', 'test', 'vendor', '.release-build'].includes(ent.name)) continue;
        if (path.relative(repoRoot, full).replace(/\\/g, '/') === 'adapters/dsh-plugin/lib') continue;
        walk(full);
      } else if (/\.(?:js|mjs|css)$/.test(ent.name) && !/\.(?:test|spec)\.(?:js|mjs)$/.test(ent.name)) {
        checked += 1;
        const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
        const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/).length;
        const ceiling = Object.hasOwn(ratchet, rel) ? Number(ratchet[rel]) : maxDefault;
        if (lines > ceiling) {
          violations.push(`${rel}: ${lines} lines > ceiling ${ceiling}`);
        }
      }
    }
  }
  for (const r of roots) walk(path.join(repoRoot, r));
  if (violations.length > 0) {
    throw new Error(
      `Source file line-count ratchet exceeded:\n  - ${violations.join('\n  - ')}\n`
      + 'Fix: extract cohesive helpers into a new module (e.g. api/src/lib/, adapters/shared/, or scripts/lib/) instead of raising config/file-size-ratchet.json.',
    );
  }
  return { checked, maxDefault, grandfathered: Object.keys(ratchet).length };
}

export function verifyScheduledPatrolGuards(repoRoot = ROOT) {
  const functionsDir = path.join(repoRoot, 'api', 'src', 'functions');
  if (!fs.existsSync(functionsDir)) return { timersChecked: 0, filesChecked: 0 };
  const violations = [];
  let timersChecked = 0;
  let filesChecked = 0;
  for (const ent of fs.readdirSync(functionsDir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith('.js')) continue;
    filesChecked += 1;
    const rel = `api/src/functions/${ent.name}`;
    const source = fs.readFileSync(path.join(functionsDir, ent.name), 'utf8');
    const timerMatches = [...source.matchAll(/\bapp\.timer\s*\(\s*(['"`])([^'"`]+)\1/g)];
    for (let i = 0; i < timerMatches.length; i += 1) {
      const match = timerMatches[i];
      const nextMatch = timerMatches[i + 1];
      timersChecked += 1;
      const timerName = match[2];
      const end = Math.min(match.index + 600, nextMatch ? nextMatch.index : source.length);
      const windowSlice = source.slice(match.index, end);
      if (!/\bisScheduledPatrolsEnabled\s*\(/.test(windowSlice)) {
        violations.push(`${rel}: timer "${timerName}" must gate background patrol work with isScheduledPatrolsEnabled()`);
      }
    }
    if (ent.name === 'hosts.js' && /\bstartHeartbeatPatrol\s*\(/.test(source)) {
      const sweepIdx = source.indexOf('async function runHeartbeatOrchestrationSweeps');
      const sweepSlice = sweepIdx >= 0 ? source.slice(sweepIdx, sweepIdx + 2500) : '';
      if (!/\bisScheduledPatrolsEnabled\s*\(/.test(sweepSlice)) {
        violations.push(`${rel}: runHeartbeatOrchestrationSweeps must gate heartbeat patrols with isScheduledPatrolsEnabled()`);
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `Scheduled patrol guardrail failed (background patrols must be opt-in only):\n  - ${violations.join('\n  - ')}\n`
      + 'Fix: return early unless isScheduledPatrolsEnabled() is true before running background patrol work.',
    );
  }
  return { timersChecked, filesChecked };
}

export async function verifyRepoGuardrails({ repoRoot = ROOT, baseRef, expectedRoot, log = console.log } = {}) {
  const publicRoot = verifyPublicRootCommit({ repoRoot, expectedRoot });
  log(`[verify-repo-guardrails] OK: public root commit ${publicRoot.mode === 'verified' ? publicRoot.expectedRoot : `not verified (${publicRoot.mode}: ${publicRoot.reason})`}.`);
  verifyHumanApprovalPolicy(repoRoot);
  log('[verify-repo-guardrails] OK: Opt-In approval policy and self-protected files.');
  const patrols = verifyScheduledPatrolGuards(repoRoot);
  log(`[verify-repo-guardrails] OK: scheduled patrol opt-in guard (${patrols.timersChecked} timers across ${patrols.filesChecked} function files).`);
  const ratchet = verifySourceFileLineRatchet(repoRoot);
  log(`[verify-repo-guardrails] OK: source file line ratchet (${ratchet.checked} files checked; default cap ${ratchet.maxDefault}, ${ratchet.grandfathered} grandfathered).`);
  const docs = verifyDocPathReferences(repoRoot);
  log(`[verify-repo-guardrails] OK: doc path references (${docs.checkedPaths} paths across ${docs.checkedDocs} docs).`);
  const frames = verifyServerFrameDelivery(repoRoot);
  log(`[verify-repo-guardrails] OK: server-frame routing (${frames.files} API files; ${frames.types.join(', ')}).`);
  const adapterCoverage = verifyAdapterTestCoverage(repoRoot, { pendingAdapters: PHASE1_PENDING_ADAPTERS });
  log(`[verify-repo-guardrails] OK: adapter CI & test coverage (${adapterCoverage.adapters.length} adapters discovered${adapterCoverage.pending.length ? `; ${adapterCoverage.pending.length} pending Phase 1 wiring` : ''}).`);
  const publishGates = verifyPublishWorkflowGates(repoRoot, { pendingWorkflows: PHASE1_PENDING_PUBLISH_WORKFLOWS });
  log(`[verify-repo-guardrails] OK: container publish workflow pre-push gates (${publishGates.gated.length}/${publishGates.checked.length} push workflows checked${publishGates.pending.length ? `; ${publishGates.pending.length} pending Phase 1 gate` : ''}).`);
  const hostTokenHeader = verifyForbiddenHostTokenHeader(repoRoot);
  log(`[verify-repo-guardrails] OK: canonical Hub auth header check (${hostTokenHeader.checkedFiles} adapter source files clean of X-Host-Token).`);
  const adapterReleaseIncludes = verifyAdapterReleaseIncludes(repoRoot);
  log(`[verify-repo-guardrails] OK: adapter release bundle parity (${adapterReleaseIncludes.checkedAdapters.length} explicit release builder(s) verified).`);
  const runtimeFiles = verifyReleaseIncludes(repoRoot);
  log(`[verify-repo-guardrails] OK: ${runtimeFiles.length} runtime .mjs files registered in INCLUDE_FILES.`);
  const versions = verifyAdapterVersions(repoRoot);
  log(`[verify-repo-guardrails] OK: adapter versions match (copilot-cli ${versions['copilot-cli']}, dsh ${versions.dsh}).`);
  const versionFloor = verifyAdapterVersionFloor({ repoRoot, baseRef });
  log(`[verify-repo-guardrails] OK: adapter version floor verified against ${versionFloor.baseRef.slice(0, 12)}.`);
  const release = await verifyReleaseBuild(repoRoot);
  log(`[verify-repo-guardrails] OK: temporary release built (${release.sizeBytes} bytes) and cleaned.`);
  verifySwaDeploymentWiring(repoRoot);
  const cache = verifyCacheBusting({ repoRoot });
  log(`[verify-repo-guardrails] OK: deploy-time cache hashes for ${cache.checkedAssets.length} local assets.`);
  return { runtimeFiles, versions, versionFloor, release, cache, publicRoot };
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  try {
    if (process.argv[2] === '--scan-imports') {
      console.log(JSON.stringify(collectRuntimeModules(process.argv[3], JSON.parse(process.argv[4]))));
    } else {
      await verifyRepoGuardrails();
    }
  } catch (error) {
    console.error(`[verify-repo-guardrails] FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
