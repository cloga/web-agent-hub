#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { loadHumanApprovalPolicy } from './agent-risk-tier.mjs';
import { verifyHotspotSize } from './lib/hotspot-size.mjs';

const scriptPath = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(scriptPath), '..');
const ENTRY_POINTS = [
  'adapters/copilot-worker/src/index.mjs',
  'adapters/copilot-worker/src/supervisor.mjs',
];
const RELEASE_SCRIPT = 'adapters/copilot-worker/scripts/build-release.mjs';
const DSH_PACKAGE_FILE = 'adapters/dsh-plugin/package.json';
const COPILOT_PACKAGE_FILE = 'adapters/copilot-worker/package.json';
const BRIDGE_FILE = 'adapters/shared/bridge.mjs';
const DSH_PATCH_FILE = 'adapters/dsh-plugin/cordis.patch.yml';
const CACHE_ASSETS = ['styles.css', 'queue-manager.js', 'azure-auth.js', 'github-auth.js', 'decision-inbox.js', 'markdown-table.js', 'app.js', 'qr.js'];
export const PUBLIC_ROOT_COMMIT = '9e0a70a3f472e38c0f36276d7166b467cacdb1c6';
const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+([\w.-]+))?$/;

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
  const source = fs.readFileSync(path.join(repoRoot, RELEASE_SCRIPT), 'utf8');
  const literal = /\bconst\s+INCLUDE_FILES\s*=\s*\[([\s\S]*?)\]\s*;/.exec(source)?.[1];
  if (!literal) throw new Error(`${RELEASE_SCRIPT}: cannot find literal INCLUDE_FILES array`);
  const text = literal.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, '');
  const strings = /(['"])([^'"\r\n\\]+)\1/g;
  const files = [...text.matchAll(strings)].map((match) => match[2]);
  if (!files.length || text.replace(strings, '').replace(/[\s,]/g, '')) {
    throw new Error(`${RELEASE_SCRIPT}: INCLUDE_FILES must contain literal relative file paths`);
  }
  return files;
}

export function verifyReleaseIncludes(repoRoot = ROOT) {
  const runtimeFiles = collectRuntimeModules(repoRoot);
  const included = new Set(readReleaseIncludeFiles(repoRoot));
  const missing = runtimeFiles.filter((file) => !included.has(file));
  if (missing.length) {
    throw new Error(`${RELEASE_SCRIPT}: runtime files missing from INCLUDE_FILES:\n${missing.join('\n')}`);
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
  const hostsFile = 'api/src/functions/hosts.js';
  const recommended = /RECOMMENDED_ADAPTER_VERSIONS\s*=\s*Object\.freeze\(\s*\{([\s\S]*?)\}\s*\)/.exec(read(hostsFile))?.[1];
  if (!recommended) throw new Error(`${hostsFile}: cannot read RECOMMENDED_ADAPTER_VERSIONS`);
  const workerFile = ENTRY_POINTS[0];
  const bridgeFile = 'adapters/shared/bridge.mjs';
  const workerFunction = /function readWorkerPackageVersion\(\)\s*\{([\s\S]*?)\n\}/.exec(read(workerFile))?.[1] || '';
  const groups = [
    {
      adapter: 'copilot-cli',
      packageFile: 'adapters/copilot-worker/package.json',
      runtimeFile: workerFile,
      runtimeVersion: requiredMatch(workerFunction, /\breturn\s+['"]([^'"]+)['"]\s*;/, `${workerFile} fallback`),
      recommendedVersion: requiredMatch(recommended, /['"]copilot-cli['"]\s*:\s*['"]([^'"]+)['"]/, hostsFile),
    },
    {
      adapter: 'dsh',
      packageFile: 'adapters/dsh-plugin/package.json',
      runtimeFile: bridgeFile,
      runtimeVersion: requiredMatch(read(bridgeFile), /\bversion\s*=\s*['"]([^'"]+)['"]/, `${bridgeFile} default`),
      recommendedVersion: requiredMatch(recommended, /\bdsh\s*:\s*['"]([^'"]+)['"]/, hostsFile),
    },
  ];
  const errors = [];
  const versions = {};
  for (const group of groups) {
    const packageVersion = JSON.parse(read(group.packageFile)).version;
    const values = [packageVersion, group.runtimeVersion, group.recommendedVersion];
    if (values.some((value) => typeof value !== 'string' || !SEMVER_RE.test(value))
      || new Set(values).size !== 1) {
      errors.push(`${group.adapter} version mismatch: ${group.packageFile}=${packageVersion}; ${group.runtimeFile}=${group.runtimeVersion}; ${hostsFile} RECOMMENDED_ADAPTER_VERSIONS[${group.adapter}]=${group.recommendedVersion}`);
    }
    versions[group.adapter] = packageVersion;
  }
  if (errors.length) throw new Error(errors.join('\n'));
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

function canonicalJsonWithoutVersion(raw) {
  const sortKeys = (value) => {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys(value[k])]));
    }
    return value;
  };
  const parsed = JSON.parse(raw);
  delete parsed.version;
  return JSON.stringify(sortKeys(parsed));
}

function normalizeLineEndings(text) {
  return String(text || '').replace(/\r\n/g, '\n');
}

function isVersionMetadataOnlyChange(file, baselineText, currentText) {
  if (baselineText === null || currentText === null) return false;
  if (file === COPILOT_PACKAGE_FILE || file === DSH_PACKAGE_FILE) {
    try {
      return canonicalJsonWithoutVersion(baselineText) === canonicalJsonWithoutVersion(currentText);
    } catch {
      return false;
    }
  }
  if (file === BRIDGE_FILE) {
    const mask = (src) => normalizeLineEndings(src).replace(/\bversion\s*=\s*['"][^'"]+['"]/, "version = '__VERSION__'");
    return mask(baselineText) === mask(currentText);
  }
  if (file === ENTRY_POINTS[0]) {
    const mask = (src) => normalizeLineEndings(src).replace(
      /(function readWorkerPackageVersion\(\)\s*\{[\s\S]*?\breturn\s+)(['"][^'"]+['"])(\s*;[\s\S]*?\n\})/,
      "$1'__VERSION__'$3",
    );
    return mask(baselineText) === mask(currentText);
  }
  if (file === 'adapters/dsh-plugin/src/index.mjs') {
    const mask = (src) => normalizeLineEndings(src).replace(/\bSHELL_VERSION\s*=\s*['"][^'"]+['"]/, "SHELL_VERSION = '__VERSION__'");
    return mask(baselineText) === mask(currentText);
  }
  if (file === 'adapters/dsh-plugin/src/runtime.mjs') {
    const mask = (src) => normalizeLineEndings(src).replace(/\bRUNTIME_VERSION\s*=\s*['"][^'"]+['"]/, "RUNTIME_VERSION = '__VERSION__'");
    return mask(baselineText) === mask(currentText);
  }
  return false;
}

function collectDshPackagingFiles(repoRoot) {
  const files = new Set([DSH_PACKAGE_FILE, DSH_PATCH_FILE]);
  for (const relDir of ['adapters/dsh-plugin/src', 'adapters/shared']) {
    const absDir = path.join(repoRoot, relDir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir)) {
      if (entry.endsWith('.mjs')) files.add(`${relDir}/${entry}`);
    }
  }
  return files;
}

function resolveRequiredBaseline(repoRoot, baseRef, git) {
  if (/^0{40,64}$/.test(baseRef)) baseRef = '';
  if (!fs.existsSync(path.join(repoRoot, '.git'))) {
    throw new Error('Adapter version bump gate requires Git metadata and a comparable baseline commit.');
  }
  const head = gitResult(repoRoot, git, ['rev-parse', '--verify', 'HEAD']);
  if (head.error?.code === 'ENOENT') {
    throw new Error('Adapter version bump gate requires a readable Git executable.');
  }
  if (head.status !== 0) {
    throw new Error('Adapter version bump gate requires a comparable HEAD commit.');
  }
  let baseline = baseRef;
  if (!baseline) {
    const mergeBase = gitResult(repoRoot, git, ['merge-base', 'origin/main', 'HEAD']);
    baseline = mergeBase.status === 0 ? mergeBase.stdout.trim() : 'HEAD^';
  }
  const resolved = gitResult(repoRoot, git, ['rev-parse', '--verify', '--end-of-options', `${baseline}^{commit}`]);
  if (resolved.status !== 0) {
    throw new Error(`Adapter version bump baseline is not a valid commit: ${baseRef || baseline}`);
  }
  return resolved.stdout.trim();
}

export function verifyAdapterVersionBumps({
  repoRoot = ROOT,
  baseRef = process.env.REPO_GUARDRAILS_BASE || '',
  git = 'git',
} = {}) {
  const currentVersions = verifyAdapterVersions(repoRoot);
  const baseline = resolveRequiredBaseline(repoRoot, baseRef, git);

  const readBaselineFile = (file) => {
    const res = gitResult(repoRoot, git, ['show', `${baseline}:${file}`]);
    return res.status === 0 ? res.stdout : null;
  };
  const readBaselineVersion = (file, adapter) => {
    const raw = readBaselineFile(file);
    if (raw === null) {
      throw new Error(`Adapter version bump baseline ${baseline} is missing ${file} for ${adapter}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Adapter version bump baseline ${baseline} has invalid JSON in ${file}`);
    }
    if (typeof parsed?.version !== 'string' || !SEMVER_RE.test(parsed.version)) {
      throw new Error(`Adapter version bump baseline ${baseline} has invalid version in ${file}: ${parsed?.version}`);
    }
    return parsed.version;
  };

  const baseVersions = {
    'copilot-cli': readBaselineVersion(COPILOT_PACKAGE_FILE, 'copilot-cli'),
    dsh: readBaselineVersion(DSH_PACKAGE_FILE, 'dsh'),
  };

  const diff = gitResult(repoRoot, git, ['diff', '--name-only', baseline, '--', 'adapters/']);
  if (diff.status !== 0) {
    throw new Error(`Adapter version bump git diff failed: ${diff.stderr.trim()}`);
  }
  const untracked = gitResult(repoRoot, git, ['ls-files', '--others', '--exclude-standard', '--', 'adapters/']);
  if (untracked.status !== 0) {
    throw new Error(`Adapter version bump git ls-files failed: ${untracked.stderr.trim()}`);
  }
  const changedFiles = [...new Set([
    ...diff.stdout.split(/\r?\n/),
    ...untracked.stdout.split(/\r?\n/),
  ].map((line) => line.trim().replaceAll('\\', '/')).filter(Boolean))].sort();

  const copilotInputs = new Set([
    ...readReleaseIncludeFiles(repoRoot),
    ...collectRuntimeModules(repoRoot),
  ]);
  const dshInputs = collectDshPackagingFiles(repoRoot);

  const triggers = { 'copilot-cli': [], dsh: [] };
  for (const file of changedFiles) {
    const isSharedMjs = file.startsWith('adapters/shared/') && file.endsWith('.mjs');
    const affectsCopilot = copilotInputs.has(file)
      || (file.startsWith('adapters/copilot-worker/src/') && file.endsWith('.mjs'))
      || isSharedMjs;
    const affectsDsh = dshInputs.has(file)
      || (file.startsWith('adapters/dsh-plugin/src/') && file.endsWith('.mjs'))
      || file === DSH_PATCH_FILE
      || isSharedMjs;
    if (!affectsCopilot && !affectsDsh) continue;

    const absPath = path.join(repoRoot, file);
    const currentText = fs.existsSync(absPath) ? fs.readFileSync(absPath, 'utf8') : null;
    const baselineText = readBaselineFile(file);
    if (isVersionMetadataOnlyChange(file, baselineText, currentText)) continue;

    if (affectsCopilot) triggers['copilot-cli'].push(file);
    if (affectsDsh) triggers.dsh.push(file);
  }

  const errors = [];
  for (const adapter of ['copilot-cli', 'dsh']) {
    const cmp = compareSemver(currentVersions[adapter], baseVersions[adapter]);
    if (cmp < 0) {
      errors.push(`${adapter} version downgrade detected: baseline ${baseVersions[adapter]} -> current ${currentVersions[adapter]} (version must not decrease).`);
    } else if (triggers[adapter].length > 0 && cmp <= 0) {
      errors.push(`${adapter} version bump required (baseline ${baseVersions[adapter]} -> current ${currentVersions[adapter]}) for packaging input changes: ${triggers[adapter].join(', ')}`);
    }
  }
  if (errors.length) throw new Error(errors.join('\n'));

  const requiredAdapters = ['copilot-cli', 'dsh'].filter((adapter) => triggers[adapter].length > 0);
  return { baseRef: baseline, baseVersions, currentVersions, requiredAdapters, triggers };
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
    return manifest;
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

function cacheVersions(html, strict) {
  const versions = {};
  for (const asset of CACHE_ASSETS) {
    const attribute = asset.endsWith('.css') ? 'href' : 'src';
    const escaped = asset.replaceAll('.', '\\.');
    const matches = [...html.matchAll(new RegExp(`\\b${attribute}\\s*=\\s*(["'])/${escaped}\\?v=([a-zA-Z0-9._-]+)\\1`, 'g'))];
    if (strict && matches.length !== 1) {
      throw new Error(`web/index.html: /${asset} must have exactly one valid cache-busting ?v=... reference`);
    }
    versions[asset] = matches[0]?.[2] || '';
  }
  return versions;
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

export function verifyCacheBusting({
  repoRoot = ROOT,
  baseRef = process.env.REPO_GUARDRAILS_BASE || '',
  git = 'git',
} = {}) {
  if (/^0{40,64}$/.test(baseRef)) baseRef = '';
  const versions = cacheVersions(fs.readFileSync(path.join(repoRoot, 'web', 'index.html'), 'utf8'), true);
  const staticOnly = (reason) => ({ mode: 'static', reason, checkedAssets: [] });
  if (!fs.existsSync(path.join(repoRoot, '.git'))) return staticOnly('no Git metadata');
  const head = gitResult(repoRoot, git, ['rev-parse', '--verify', 'HEAD']);
  if (head.error?.code === 'ENOENT') return staticOnly('Git executable unavailable');
  if (head.status !== 0) return staticOnly('no comparable HEAD commit');

  let baseline = baseRef;
  if (!baseline) {
    const mergeBase = gitResult(repoRoot, git, ['merge-base', 'origin/main', 'HEAD']);
    baseline = mergeBase.status === 0 ? mergeBase.stdout.trim() : 'HEAD^';
  }
  const resolved = gitResult(repoRoot, git, ['rev-parse', '--verify', '--end-of-options', `${baseline}^{commit}`]);
  if (resolved.status !== 0) {
    if (baseRef) throw new Error(`Cache-busting baseline is not a commit: ${baseRef}`);
    return staticOnly('no comparable base commit');
  }
  baseline = resolved.stdout.trim();
  const changed = gitResult(repoRoot, git, ['diff', '--name-only', baseline, '--', ...CACHE_ASSETS.map((asset) => `web/${asset}`)]);
  if (changed.status !== 0) throw new Error(`Cache-busting git diff failed: ${changed.stderr.trim()}`);
  const checkedAssets = changed.stdout.trim().split(/\r?\n/).filter(Boolean);
  if (checkedAssets.length) {
    const previousHtml = gitResult(repoRoot, git, ['show', `${baseline}:web/index.html`]);
    if (previousHtml.status !== 0) throw new Error(`Cannot read baseline web/index.html: ${previousHtml.stderr.trim()}`);
    const previous = cacheVersions(previousHtml.stdout, false);
    const missing = checkedAssets.filter((file) => versions[path.basename(file)] === previous[path.basename(file)]);
    if (missing.length) {
      throw new Error(`web/index.html: update each changed asset's ?v= parameter relative to ${baseline}:\n${missing.join('\n')}`);
    }
  }
  return { mode: 'diff', baseRef: baseline, checkedAssets };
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

export async function verifyRepoGuardrails({ repoRoot = ROOT, baseRef, expectedRoot, log = console.log } = {}) {
  const publicRoot = verifyPublicRootCommit({ repoRoot, expectedRoot });
  log(`[verify-repo-guardrails] OK: public root commit ${publicRoot.mode === 'verified' ? publicRoot.expectedRoot : `not verified (${publicRoot.mode}: ${publicRoot.reason})`}.`);
  verifyHumanApprovalPolicy(repoRoot);
  log('[verify-repo-guardrails] OK: Opt-In approval policy and self-protected files.');
  const runtimeFiles = verifyReleaseIncludes(repoRoot);
  log(`[verify-repo-guardrails] OK: ${runtimeFiles.length} runtime .mjs files registered in INCLUDE_FILES.`);
  const versions = verifyAdapterVersions(repoRoot);
  log(`[verify-repo-guardrails] OK: adapter versions match (copilot-cli ${versions['copilot-cli']}, dsh ${versions.dsh}).`);
  const versionBumps = verifyAdapterVersionBumps({ repoRoot, baseRef });
  log(`[verify-repo-guardrails] OK: adapter version bumps verified against ${versionBumps.baseRef.slice(0, 12)} (required: ${versionBumps.requiredAdapters.join(', ') || 'none'}).`);
  const release = await verifyReleaseBuild(repoRoot);
  log(`[verify-repo-guardrails] OK: temporary release built (${release.sizeBytes} bytes) and cleaned.`);
  const cache = verifyCacheBusting({ repoRoot, baseRef });
  log(`[verify-repo-guardrails] OK: ${CACHE_ASSETS.join('/')} cache-busting; ${cache.mode === 'diff' ? `base ${cache.baseRef}, ${cache.checkedAssets.length} changed assets` : `static only (${cache.reason})`}.`);
  if (cache.mode !== 'diff' && cache.reason !== 'no Git metadata') {
    throw new Error(`Cannot verify hotspot size: ${cache.reason}. Use a complete checkout with a comparable base commit.`);
  }
  const hotspots = cache.mode === 'diff' ? verifyHotspotSize({ repoRoot, base: cache.baseRef }) : [];
  log(`[verify-repo-guardrails] ${cache.mode === 'diff'
    ? `OK: ${hotspots.length} hotspot sizes at or below ${cache.baseRef}.`
    : 'Hotspot size check skipped (source archive has no Git metadata).'}`);
  return { runtimeFiles, versions, versionBumps, release, cache, publicRoot, hotspots };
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
