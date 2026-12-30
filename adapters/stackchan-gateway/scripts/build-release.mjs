#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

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
    const absPath = path.join(gatewayDir, relPath);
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

function main(argv = process.argv.slice(2)) {
  const outDir = parseOutDir(argv);
  const bundle = buildGatewayBundle(DEFAULT_REPO_ROOT);
  const manifest = {
    version: bundle.version,
    sha256: bundle.sha256,
    bytes: bundle.bytes,
    bundleUrl: 'bundle.bin',
    generatedAt: new Date().toISOString(),
  };

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'bundle.bin'), bundle.buffer);
  fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`[stackchan-gateway] built release v${bundle.version} (${bundle.bytes} bytes, sha256=${bundle.sha256.slice(0, 12)}) -> ${outDir}`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main();
}
