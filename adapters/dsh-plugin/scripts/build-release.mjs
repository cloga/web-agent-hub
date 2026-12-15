import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'web', 'releases', 'dsh-plugin');
const DEFAULT_MIN_SHELL_VERSION = '0.2.24';

function getGitCommit(repoRoot) {
  try {
    return String(execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }) || '').trim();
  } catch {
    return '';
  }
}

function collectDshReleaseFiles(repoRoot) {
  const srcDir = path.join(repoRoot, 'adapters', 'dsh-plugin', 'src');
  if (!fs.existsSync(srcDir)) {
    throw new Error(`Missing DSH plugin src directory: ${srcDir}`);
  }
  const sharedDir = path.join(repoRoot, 'adapters', 'shared');
  if (!fs.existsSync(sharedDir)) {
    throw new Error(`Missing shared adapter directory: ${sharedDir}`);
  }
  const mjsFiles = fs.readdirSync(srcDir)
    .filter((f) => f.endsWith('.mjs'))
    .sort()
    .map((f) => `adapters/dsh-plugin/src/${f}`);
  const sharedFiles = fs.readdirSync(sharedDir)
    .filter((f) => f.endsWith('.mjs'))
    .sort()
    .map((f) => `adapters/shared/${f}`);
  return ['adapters/dsh-plugin/package.json', ...mjsFiles, ...sharedFiles];
}

export function buildDshPluginRelease({
  repoRoot = REPO_ROOT,
  outDir = DEFAULT_OUT_DIR,
  minShellVersion = '',
  shellTarballPath = '',
  commit: commitOverride,
  builtAt: builtAtOverride,
} = {}) {
  const pkgPath = path.join(repoRoot, 'adapters', 'dsh-plugin', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const version = String(pkg.version || '0.0.0').trim();
  const effectiveMinShell = String(
    minShellVersion || (pkg.dsh && pkg.dsh.minShellVersion) || DEFAULT_MIN_SHELL_VERSION,
  ).trim();

  const includeFiles = collectDshReleaseFiles(repoRoot);
  const files = {};
  for (const rel of includeFiles) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing required release source file: ${rel}`);
    }
    files[rel] = fs.readFileSync(abs, 'utf8');
  }

  const entry = 'adapters/dsh-plugin/src/runtime.mjs';
  if (!Object.prototype.hasOwnProperty.call(files, entry)) {
    throw new Error(`Missing required DSH runtime entry: ${entry}`);
  }

  const builtAt = builtAtOverride !== undefined ? String(builtAtOverride) : new Date().toISOString();
  const commit = commitOverride !== undefined ? String(commitOverride) : getGitCommit(repoRoot);
  // Keep bundle.bin strictly content-deterministic: commit and builtAt stay in
  // manifest.json so unchanged DSH sources always produce the same bundle sha256.
  const bundlePayload = {
    format: 'web-agent-hub-dsh-plugin-bundle-v1',
    version,
    minShellVersion: effectiveMinShell,
    entry,
    files,
  };

  const jsonBuffer = Buffer.from(JSON.stringify(bundlePayload), 'utf8');
  const uncompressedSha256 = crypto.createHash('sha256').update(jsonBuffer).digest('hex');
  const gzBuffer = zlib.gzipSync(jsonBuffer, { level: 9 });
  if (gzBuffer.length >= 10) gzBuffer[9] = 0x03; // Canonical RFC 1952 OS byte for cross-OS determinism
  const sha256 = crypto.createHash('sha256').update(gzBuffer).digest('hex');

  fs.mkdirSync(outDir, { recursive: true });
  // Use opaque .bin extension so Azure SWA / CDNs do not serve it with
  // Content-Encoding: gzip/br and break client-side SHA-256 verification.
  const bundleFileName = 'bundle.bin';
  const manifestFileName = 'manifest.json';
  fs.writeFileSync(path.join(outDir, bundleFileName), gzBuffer);

  let shellMeta = {};
  if (shellTarballPath && fs.existsSync(shellTarballPath)) {
    const tgzName = path.basename(shellTarballPath);
    const tgzBuf = fs.readFileSync(shellTarballPath);
    const tgzSha = crypto.createHash('sha256').update(tgzBuf).digest('hex');
    const destTgz = path.join(outDir, tgzName);
    if (path.resolve(shellTarballPath) !== path.resolve(destTgz)) {
      fs.writeFileSync(destTgz, tgzBuf);
    }
    fs.writeFileSync(path.join(outDir, 'dsh-web-agent-hub-latest.tgz'), tgzBuf);
    shellMeta = {
      shellTarballPath: `/releases/dsh-plugin/${tgzName}`,
      shellLatestTarballPath: '/releases/dsh-plugin/dsh-web-agent-hub-latest.tgz',
      shellTarballSha256: tgzSha,
      shellTarballSizeBytes: tgzBuf.length,
    };
  }

  const manifest = {
    format: 'web-agent-hub-dsh-plugin-manifest-v1',
    version,
    minShellVersion: effectiveMinShell,
    commit,
    sha256,
    uncompressedSha256,
    sizeBytes: gzBuffer.length,
    uncompressedSizeBytes: jsonBuffer.length,
    bundlePath: `/releases/dsh-plugin/${bundleFileName}`,
    entry,
    ...shellMeta,
    builtAt,
  };
  fs.writeFileSync(path.join(outDir, manifestFileName), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  let outDir = DEFAULT_OUT_DIR;
  const outIdx = process.argv.indexOf('--out');
  if (outIdx >= 0 && process.argv[outIdx + 1]) {
    outDir = path.resolve(process.cwd(), process.argv[outIdx + 1]);
  }
  let minShellVersion = '';
  const minIdx = process.argv.indexOf('--min-shell-version');
  if (minIdx >= 0 && process.argv[minIdx + 1]) {
    minShellVersion = process.argv[minIdx + 1];
  }
  let shellTarballPath = '';
  const tgzIdx = process.argv.indexOf('--shell-tarball');
  if (tgzIdx >= 0 && process.argv[tgzIdx + 1]) {
    shellTarballPath = path.resolve(process.cwd(), process.argv[tgzIdx + 1]);
  }
  const manifest = buildDshPluginRelease({ outDir, minShellVersion, shellTarballPath });
  console.log(
    `[build-release] built dsh-plugin v${manifest.version} (minShell>=${manifest.minShellVersion}, ${manifest.sizeBytes} bytes, sha256=${manifest.sha256.slice(0, 12)}) -> ${outDir}`,
  );
}
