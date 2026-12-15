import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { resolveGitExecutable } from '../../shared/gitExec.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'web', 'releases', 'copilot-worker');

const INCLUDE_FILES = [
  'adapters/copilot-worker/package.json',
  'adapters/copilot-worker/src/index.mjs',
  'adapters/copilot-worker/src/mcp.mjs',
  'adapters/copilot-worker/src/models.mjs',
  'adapters/copilot-worker/src/runner.mjs',
  'adapters/copilot-worker/src/ask-client-pool.mjs',
  'adapters/copilot-worker/src/turn-client-pool.mjs',
  'adapters/copilot-worker/src/ask-mcp-scope.mjs',
  'adapters/copilot-worker/src/turnLease.mjs',
  'adapters/copilot-worker/src/sanitize.mjs',
  'adapters/copilot-worker/src/sdkLoader.mjs',
  'adapters/copilot-worker/src/copilotVersion.mjs',
  'adapters/copilot-worker/src/sessions.mjs',
  'adapters/copilot-worker/src/supervisor.mjs',
  'adapters/shared/abortable.mjs',
  'adapters/shared/attachments.mjs',
  'adapters/shared/azureAuth.mjs',
  'adapters/shared/azureProcess.mjs',
  'adapters/shared/bridge.mjs',
  'adapters/shared/capabilityPacks.mjs',
  'adapters/shared/deliveryLifecycle.mjs',
  'adapters/shared/deltaBatcher.mjs',
  'adapters/shared/gitRepo.mjs',
  'adapters/shared/gitExec.mjs',
  'adapters/shared/githubAuth.mjs',
  'adapters/shared/githubDeviceFlow.mjs',
  'adapters/shared/hostPreflight.mjs',
  'adapters/shared/hostTaskContext.mjs',
  'adapters/shared/interactive-wrap.mjs',
  'adapters/shared/skillMetadata.mjs',
  'adapters/shared/policy.mjs',
  'adapters/shared/premerge.mjs',
  'adapters/shared/sleepInhibitor.mjs',
  'adapters/shared/tool-trace.mjs',
  'adapters/shared/toolchains.mjs',
  'adapters/shared/winEnv.mjs',
];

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
  const pkgPath = path.join(repoRoot, 'adapters', 'copilot-worker', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const version = String(pkg.version || '0.0.0').trim();

  const files = {};
  for (const rel of INCLUDE_FILES) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing required release source file: ${rel}`);
    }
    files[rel] = fs.readFileSync(abs, 'utf8');
  }

  const builtAt = builtAtOverride !== undefined ? String(builtAtOverride) : new Date().toISOString();
  const commit = commitOverride !== undefined ? String(commitOverride) : getGitCommit(repoRoot);
  // Keep bundle.bin strictly content-deterministic: commit and builtAt stay in
  // manifest.json so API/web-only or repeated deploys do not churn bundle sha256
  // and trigger false supervisor by-turn drain restarts on hosts.
  const bundlePayload = {
    format: 'web-agent-hub-copilot-worker-bundle-v1',
    version,
    entry: 'adapters/copilot-worker/src/index.mjs',
    supervisorEntry: 'adapters/copilot-worker/src/supervisor.mjs',
    files,
  };

  const jsonBuffer = Buffer.from(JSON.stringify(bundlePayload), 'utf8');
  const uncompressedSha256 = crypto.createHash('sha256').update(jsonBuffer).digest('hex');
  const gzBuffer = zlib.gzipSync(jsonBuffer, { level: 9 });
  if (gzBuffer.length >= 10) gzBuffer[9] = 0x03; // Canonical RFC 1952 OS byte for cross-OS determinism
  const sha256 = crypto.createHash('sha256').update(gzBuffer).digest('hex');

  fs.mkdirSync(outDir, { recursive: true });
  // Use opaque .bin extension (application/octet-stream) instead of .json.gz so
  // Azure SWA / CDNs do not serve it as Content-Type: application/json with
  // Content-Encoding: br/gzip (which causes Node fetch/undici to transparently
  // decompress the payload and fail SHA-256 verification).
  const bundleFileName = 'bundle.bin';
  const manifestFileName = 'manifest.json';
  fs.writeFileSync(path.join(outDir, bundleFileName), gzBuffer);

  const manifest = {
    format: 'web-agent-hub-copilot-worker-manifest-v1',
    version,
    commit,
    sha256,
    uncompressedSha256,
    sizeBytes: gzBuffer.length,
    uncompressedSizeBytes: jsonBuffer.length,
    bundlePath: `/releases/copilot-worker/${bundleFileName}`,
    entry: bundlePayload.entry,
    supervisorEntry: bundlePayload.supervisorEntry,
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
