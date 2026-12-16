import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveGitExecutable } from '../../shared/gitExec.mjs';
import { buildCopilotWorkerBundle } from '../src/releaseBundle.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'web', 'releases', 'copilot-worker');

function getGitCommit(repoRoot) {
  try {
    return String(execFileSync(resolveGitExecutable(), ['rev-parse', '--short=12', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }) || '').trim();
  } catch {
    return '';
  }
}

export function buildCopilotWorkerRelease({
  repoRoot = REPO_ROOT,
  outDir = DEFAULT_OUT_DIR,
  commit: commitOverride,
  builtAt: builtAtOverride,
} = {}) {
  const { bytes, ...bundle } = buildCopilotWorkerBundle(repoRoot);
  const builtAt = builtAtOverride !== undefined ? String(builtAtOverride) : new Date().toISOString();
  const commit = commitOverride !== undefined ? String(commitOverride) : getGitCommit(repoRoot);
  // Keep bundle.bin strictly content-deterministic: commit and builtAt stay in
  // manifest.json so API/web-only or repeated deploys do not churn bundle sha256
  // and trigger false supervisor by-turn drain restarts on hosts.
  fs.mkdirSync(outDir, { recursive: true });
  // Use opaque .bin extension (application/octet-stream) instead of .json.gz so
  // Azure SWA / CDNs do not serve it as Content-Type: application/json with
  // Content-Encoding: br/gzip (which causes Node fetch/undici to transparently
  // decompress the payload and fail SHA-256 verification).
  const bundleFileName = 'bundle.bin';
  const manifestFileName = 'manifest.json';
  fs.writeFileSync(path.join(outDir, bundleFileName), bytes);

  const manifest = {
    format: 'web-agent-hub-copilot-worker-manifest-v1',
    ...bundle,
    commit,
    bundlePath: `/releases/copilot-worker/${bundleFileName}`,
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
  const manifest = buildCopilotWorkerRelease({ outDir });
  console.log(
    `[build-release] built copilot-worker v${manifest.version} (${manifest.sizeBytes} bytes, sha256=${manifest.sha256.slice(0, 12)}) -> ${outDir}`,
  );
}
