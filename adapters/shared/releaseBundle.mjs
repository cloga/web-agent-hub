import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

export function readBundleSource(repoRoot, file) {
  return readFileSync(join(repoRoot, file), 'utf8').replace(/\r\n/g, '\n');
}

export function encodeReleaseBundle(payload) {
  const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const bytes = gzipSync(raw, { level: 9 });
  bytes[9] = 0x03; // Canonical RFC 1952 OS byte.
  return {
    bytes,
    sha256: sha256(bytes),
    uncompressedSha256: sha256(raw),
    sizeBytes: bytes.length,
    uncompressedSizeBytes: raw.length,
  };
}

export function matchesBaselineBundle(baseline, manifest) {
  return Boolean(baseline && (
    baseline.sha256 === manifest.sha256
    // Different zlib builds can encode the same canonical payload differently.
    || (baseline.uncompressedSha256 && baseline.uncompressedSha256 === manifest.uncompressedSha256)
  ));
}
