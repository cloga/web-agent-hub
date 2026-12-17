import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeReleaseBundle, readBundleSource } from '../../shared/releaseBundle.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'web', 'releases', 'dsh-plugin');
const DEFAULT_MIN_SHELL_VERSION = '0.2.24';
export const ADO_GIT_SOURCE = 'api/src/lib/adoGit.cjs';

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

export function listDshSharedModules(sharedDir) {
  const listModules = (dir) => fs.readdirSync(dir).filter((file) => file.endsWith('.mjs')).sort();
  return [
    ...listModules(sharedDir),
    ...listModules(path.join(sharedDir, 'bridge')).map((file) => `bridge/${file}`),
  ];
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
  const sharedFiles = listDshSharedModules(sharedDir)
    .map((f) => `adapters/shared/${f}`);
  return [
    'adapters/dsh-plugin/package.json',
    'adapters/dsh-plugin/cordis.patch.yml',
    'adapters/dsh-plugin/scripts/build.mjs',
    ADO_GIT_SOURCE,
    ...mjsFiles,
    ...sharedFiles,
  ];
}

export function buildDshPluginBundle({ repoRoot = REPO_ROOT, minShellVersion = '' } = {}) {
  const files = Object.fromEntries(collectDshReleaseFiles(repoRoot).map((file) => [file, readBundleSource(repoRoot, file)]));
  const pkg = JSON.parse(files['adapters/dsh-plugin/package.json']);
  const entry = 'adapters/dsh-plugin/src/runtime.mjs';
  if (!Object.prototype.hasOwnProperty.call(files, entry)) {
    throw new Error(`Missing required DSH runtime entry: ${entry}`);
  }

  const metadata = {
    version: pkg.version,
    minShellVersion: minShellVersion || pkg.dsh?.minShellVersion || DEFAULT_MIN_SHELL_VERSION,
    entry,
  };
  return {
    ...metadata,
    ...encodeReleaseBundle({ format: 'web-agent-hub-dsh-plugin-bundle-v1', ...metadata, files }),
  };
}

export function buildDshPluginRelease({
  repoRoot = REPO_ROOT,
  outDir = DEFAULT_OUT_DIR,
  minShellVersion = '',
  shellTarballPath = '',
  commit = getGitCommit(repoRoot),
  builtAt = new Date().toISOString(),
} = {}) {
  const { bytes, ...bundle } = buildDshPluginBundle({ repoRoot, minShellVersion });
  fs.mkdirSync(outDir, { recursive: true });
  // Use opaque .bin extension so Azure SWA / CDNs do not serve it with
  // Content-Encoding: gzip/br and break client-side SHA-256 verification.
  const bundleFileName = 'bundle.bin';
  const manifestFileName = 'manifest.json';
  fs.writeFileSync(path.join(outDir, bundleFileName), bytes);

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
    ...bundle,
    commit,
    bundlePath: `/releases/dsh-plugin/${bundleFileName}`,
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
