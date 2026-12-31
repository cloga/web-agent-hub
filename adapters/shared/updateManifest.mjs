import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export function parseSemverTuple(raw) {
  const m = String(raw || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareSemver(a, b) {
  const ta = parseSemverTuple(a);
  const tb = parseSemverTuple(b);
  if (!ta || !tb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (ta[i] !== tb[i]) return ta[i] - tb[i];
  }
  return 0;
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function isValidSha256Hex(value) {
  return SHA256_HEX_RE.test(String(value || '').trim().toLowerCase());
}

export function verifySha256(buf, expectedSha) {
  const expected = String(expectedSha || '').trim().toLowerCase();
  const actual = sha256Hex(buf);
  return { ok: isValidSha256Hex(expected) && actual === expected, expected, actual };
}

export function normalizeShaSet(list) {
  return new Set(
    Array.isArray(list)
      ? list.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)
      : [],
  );
}

export function resolveReleaseManifestUrl({ manifestUrl = '', hubUrl = '', releaseName = '' } = {}) {
  const explicit = String(manifestUrl || '').trim();
  if (explicit) return explicit;
  const base = String(hubUrl || '').trim().replace(/\/+$/, '');
  const name = String(releaseName || '').trim().replace(/^\/+|\/+$/g, '');
  if (!base || !name) return '';
  return `${base}/releases/${name}/manifest.json`;
}

export function resolveBundleUrl(manifestUrl, manifestOrPath) {
  const raw = typeof manifestOrPath === 'string'
    ? manifestOrPath.trim()
    : String((manifestOrPath && (manifestOrPath.bundleUrl || manifestOrPath.bundlePath)) || '').trim();
  if (!raw) {
    throw new Error(typeof manifestOrPath === 'string'
      ? 'Manifest missing bundlePath'
      : 'Release manifest missing bundleUrl/bundlePath');
  }
  if (/^https?:\/\//i.test(raw)) return raw;
  return new URL(raw, manifestUrl).toString();
}

export function isSafeRelativeBundlePath(relPath) {
  if (!relPath || typeof relPath !== 'string') return false;
  if (relPath.includes('\0')) return false;
  const normalized = relPath.replace(/\\/g, '/').trim();
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false;
  const parts = normalized.split('/');
  return parts.every((p) => p !== '' && p !== '.' && p !== '..');
}

export function stageBundleFiles(stageDir, files) {
  fs.mkdirSync(stageDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    if (!isSafeRelativeBundlePath(rel)) throw new Error(`Unsafe path in bundle: ${rel}`);
    if (typeof content !== 'string') throw new Error(`Non-string file content in bundle: ${rel}`);
    const dest = path.resolve(stageDir, rel);
    const relCheck = path.relative(stageDir, dest);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) throw new Error(`Path escape in bundle: ${rel}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, 'utf8');
  }
}
