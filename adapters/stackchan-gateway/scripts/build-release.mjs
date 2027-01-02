#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { nextMonotonicSeq, normalizeReleaseSeq, writeSignedReleaseManifest } from '../src/releaseSignature.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_GATEWAY_DIR = path.resolve(__dirname, '..');
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

export function discoverGatewayBundleFiles(gatewayDir = DEFAULT_GATEWAY_DIR) {
  const resolvedDir = path.resolve(gatewayDir);
  const discovered = [];
  if (fs.existsSync(path.join(resolvedDir, 'package.json'))) {
    discovered.push('package.json');
  }

  const srcRoot = path.join(resolvedDir, 'src');
  if (fs.existsSync(srcRoot)) {
    const walk = (absDir, relPrefix) => {
      const entries = fs.readdirSync(absDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (entry.name === 'test') continue;
          walk(path.join(absDir, entry.name), `${relPrefix}/${entry.name}`);
        } else if (entry.isFile()) {
          if (!entry.name.endsWith('.mjs') || entry.name.endsWith('.test.mjs')) continue;
          discovered.push(`${relPrefix}/${entry.name}`);
        }
      }
    };
    walk(srcRoot, 'src');
  }

  discovered.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return discovered;
}

export const GATEWAY_BUNDLE_FILES = Object.freeze(discoverGatewayBundleFiles(DEFAULT_GATEWAY_DIR));

function resolveGatewayDir(repoRoot = DEFAULT_REPO_ROOT) {
  const nested = path.join(repoRoot, 'adapters', 'stackchan-gateway');
  if (fs.existsSync(path.join(nested, 'package.json'))) return nested;
  if (fs.existsSync(path.join(repoRoot, 'package.json'))) return repoRoot;
  return DEFAULT_GATEWAY_DIR;
}

export function buildGatewayBundle(repoRoot = DEFAULT_REPO_ROOT) {
  const gatewayDir = resolveGatewayDir(repoRoot);
  const sortedFiles = discoverGatewayBundleFiles(gatewayDir);
  const files = {};

  for (const relPath of sortedFiles) {
    const absPath = relPath === 'src/reasoningFallback.mjs'
      ? path.resolve(gatewayDir, '../shared/reasoningFallback.mjs')
      : path.join(gatewayDir, relPath);
    const content = fs.readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n');
    files[relPath] = content;
  }

  const pkg = JSON.parse(files['package.json']);
  const version = String(pkg.version || '0.1.0').trim();
  const payload = {
    format: 'web-agent-hub-stackchan-gateway-bundle-v1',
    version,
    entry: 'src/index.mjs',
    files,
  };

  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const buffer = zlib.gzipSync(raw, { level: 9 });
  buffer[9] = 0x03; // Canonical RFC 1952 OS byte for cross-OS determinism.
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  return {
    version,
    sha256,
    bytes: buffer.length,
    buffer,
    fileCount: sortedFiles.length,
  };
}

function parseOutDir(argv) {
  const idx = argv.indexOf('--out');
  if (idx >= 0 && argv[idx + 1]) return path.resolve(argv[idx + 1]);
  return path.join(DEFAULT_GATEWAY_DIR, 'dist-release');
}

function resolveBuildSeq(seqOverride, outDir, env = process.env) {
  const explicit = seqOverride !== undefined && seqOverride !== ''
    ? Number(seqOverride)
    : (env?.RELEASE_MANIFEST_SEQ ? Number(env.RELEASE_MANIFEST_SEQ) : undefined);
  if (explicit !== undefined) {
    const parsed = normalizeReleaseSeq(explicit);
    if (!parsed) throw new Error(`Invalid release seq: ${JSON.stringify(seqOverride ?? env?.RELEASE_MANIFEST_SEQ)}`);
    return parsed;
  }
  let prevSeq = 0;
  try {
    const existing = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
    prevSeq = normalizeReleaseSeq(existing?.seq) || 0;
  } catch {}
  return nextMonotonicSeq(prevSeq);
}

export function buildGatewayRelease({
  repoRoot = DEFAULT_REPO_ROOT,
  outDir = path.join(DEFAULT_GATEWAY_DIR, 'dist-release'),
  seq: seqOverride,
  signingKeyPem = '',
  signingKeyFile = '',
  requireSignature = false,
  env = process.env,
} = {}) {
  const bundle = buildGatewayBundle(repoRoot);
  const seq = resolveBuildSeq(seqOverride, outDir, env);
  const manifest = {
    seq,
    version: bundle.version,
    sha256: bundle.sha256,
    bytes: bundle.bytes,
    bundleUrl: 'bundle.bin',
    generatedAt: new Date().toISOString(),
  };

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'bundle.bin'), bundle.buffer);
  writeSignedReleaseManifest({ outDir, manifest, signingKeyPem, signingKeyFile, requireSignature, env });
  return manifest;
}

function main(argv = process.argv.slice(2)) {
  const outDir = parseOutDir(argv);
  const seqIdx = argv.indexOf('--seq');
  const seq = seqIdx >= 0 && argv[seqIdx + 1] ? argv[seqIdx + 1] : undefined;
  const keyIdx = argv.indexOf('--signing-key-file');
  const signingKeyFile = keyIdx >= 0 && argv[keyIdx + 1] ? path.resolve(argv[keyIdx + 1]) : '';
  const requireSignature = argv.includes('--require-signature');
  const manifest = buildGatewayRelease({ outDir, seq, signingKeyFile, requireSignature });
  console.log(`[stackchan-gateway] built release v${manifest.version} (seq=${manifest.seq}, ${manifest.bytes} bytes, sha256=${manifest.sha256.slice(0, 12)}) -> ${outDir}`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main();
}
