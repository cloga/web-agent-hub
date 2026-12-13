#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { loadHumanApprovalPolicy } from './agent-risk-tier.mjs';

const scriptPath = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(scriptPath), '..');
const ENTRY_POINTS = [
  'adapters/copilot-worker/src/index.mjs',
  'adapters/copilot-worker/src/supervisor.mjs',
];
const RELEASE_SCRIPT = 'adapters/copilot-worker/scripts/build-release.mjs';
const CACHE_ASSETS = ['styles.css', 'queue-manager.js', 'azure-auth.js', 'github-auth.js', 'decision-inbox.js', 'app.js', 'qr.js'];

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
    if (values.some((value) => typeof value !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(value))
      || new Set(values).size !== 1) {
      errors.push(`${group.adapter} version mismatch: ${group.packageFile}=${packageVersion}; ${group.runtimeFile}=${group.runtimeVersion}; ${hostsFile} RECOMMENDED_ADAPTER_VERSIONS[${group.adapter}]=${group.recommendedVersion}`);
    }
    versions[group.adapter] = packageVersion;
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return versions;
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

function gitResult(repoRoot, git, args) {
  const result = spawnSync(git, args, {
    cwd: repoRoot, encoding: 'utf8', windowsHide: true, timeout: 30000,
  });
  if (result.error && result.error.code !== 'ENOENT') throw result.error;
  return result;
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

export async function verifyRepoGuardrails({ repoRoot = ROOT, baseRef, log = console.log } = {}) {
  verifyHumanApprovalPolicy(repoRoot);
  log('[verify-repo-guardrails] OK: Opt-In approval policy and self-protected files.');
  const runtimeFiles = verifyReleaseIncludes(repoRoot);
  log(`[verify-repo-guardrails] OK: ${runtimeFiles.length} runtime .mjs files registered in INCLUDE_FILES.`);
  const versions = verifyAdapterVersions(repoRoot);
  log(`[verify-repo-guardrails] OK: adapter versions match (copilot-cli ${versions['copilot-cli']}, dsh ${versions.dsh}).`);
  const release = await verifyReleaseBuild(repoRoot);
  log(`[verify-repo-guardrails] OK: temporary release built (${release.sizeBytes} bytes) and cleaned.`);
  const cache = verifyCacheBusting({ repoRoot, baseRef });
  log(`[verify-repo-guardrails] OK: ${CACHE_ASSETS.join('/')} cache-busting; ${cache.mode === 'diff' ? `base ${cache.baseRef}, ${cache.checkedAssets.length} changed assets` : `static only (${cache.reason})`}.`);
  return { runtimeFiles, versions, release, cache };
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
