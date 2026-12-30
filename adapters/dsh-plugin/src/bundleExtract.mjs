import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const DSH_PLUGIN_MANIFEST_FORMAT = 'web-agent-hub-dsh-plugin-manifest-v1';
export const DSH_PLUGIN_BUNDLE_FORMAT = 'web-agent-hub-dsh-plugin-bundle-v1';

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

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function readBaselineBundle(logger) {
  try {
    const fingerprint = JSON.parse(fs.readFileSync(new URL('./baseline-bundle.json', import.meta.url), 'utf8'));
    if (!/^[a-f0-9]{64}$/.test(fingerprint?.sha256) || !/^[a-f0-9]{64}$/.test(fingerprint.uncompressedSha256)) {
      throw new Error('Invalid baseline bundle fingerprint');
    }
    return fingerprint;
  } catch (error) {
    if (error.code !== 'ENOENT') logger.warn?.('[dsh-hot-updater] Cannot read baseline bundle fingerprint:', error.message);
    return null;
  }
}

export function isSafeRelativeBundlePath(relPath) {
  const normalized = String(relPath || '').replace(/\\/g, '/').trim();
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false;
  const parts = normalized.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return false;
  return true;
}

export function resolveBundleUrl(manifestUrl, bundlePath) {
  const raw = String(bundlePath || '').trim();
  if (!raw) throw new Error('Manifest missing bundlePath');
  if (/^https?:\/\//i.test(raw)) return raw;
  return new URL(raw, manifestUrl).toString();
}

export function verifyAndExtractDshBundle(gzBuffer, manifest, targetDir) {
  if (!Buffer.isBuffer(gzBuffer) || gzBuffer.length === 0) throw new Error('Empty bundle payload');
  if (!manifest || typeof manifest !== 'object') throw new Error('Invalid manifest');
  const expectedSha = String(manifest.sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) throw new Error('Manifest missing valid sha256');
  const actualSha = sha256Hex(gzBuffer);
  if (actualSha !== expectedSha) {
    throw new Error(`Bundle sha256 mismatch (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`);
  }

  let jsonBuffer;
  try {
    jsonBuffer = zlib.gunzipSync(gzBuffer);
  } catch (err) {
    throw new Error(`Bundle gunzip failed: ${err && err.message ? err.message : err}`);
  }

  const expectedUncompressed = String(manifest.uncompressedSha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedUncompressed)) throw new Error('Manifest missing valid uncompressedSha256');
  const actualUncompressed = sha256Hex(jsonBuffer);
  if (actualUncompressed !== expectedUncompressed) {
    throw new Error(
      `Bundle uncompressedSha256 mismatch (expected ${expectedUncompressed.slice(0, 12)}, got ${actualUncompressed.slice(0, 12)})`,
    );
  }

  let bundle;
  try {
    bundle = JSON.parse(jsonBuffer.toString('utf8'));
  } catch (err) {
    throw new Error(`Bundle JSON parse failed: ${err && err.message ? err.message : err}`);
  }

  if (!bundle || bundle.format !== DSH_PLUGIN_BUNDLE_FORMAT) throw new Error(`Unexpected bundle format: ${bundle && bundle.format}`);
  const version = String(bundle.version || '').trim();
  if (!version || version !== String(manifest.version || '').trim()) {
    throw new Error(`Bundle version mismatch (manifest=${manifest.version}, bundle=${version})`);
  }
  const entryRel = String(bundle.entry || manifest.entry || '').trim();
  if (!isSafeRelativeBundlePath(entryRel)) throw new Error(`Unsafe bundle entry path: ${entryRel}`);
  if (!bundle.files || typeof bundle.files !== 'object' || !Object.prototype.hasOwnProperty.call(bundle.files, entryRel)) {
    throw new Error(`Bundle missing entry file: ${entryRel}`);
  }

  const resolvedTarget = path.resolve(targetDir);
  if (fs.existsSync(path.join(resolvedTarget, entryRel))) {
    return {
      releaseDir: resolvedTarget,
      entryRel,
      entryPath: path.join(resolvedTarget, entryRel),
      version,
      sha256: expectedSha,
      commit: String(bundle.commit || manifest.commit || '').trim(),
      minShellVersion: String(manifest.minShellVersion || bundle.minShellVersion || '').trim(),
    };
  }

  const parentDir = path.dirname(resolvedTarget);
  fs.mkdirSync(parentDir, { recursive: true });
  const stageDir = path.join(parentDir, `.stage-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);

  try {
    fs.mkdirSync(stageDir, { recursive: true });
    for (const [rel, content] of Object.entries(bundle.files)) {
      if (!isSafeRelativeBundlePath(rel)) throw new Error(`Unsafe path in bundle: ${rel}`);
      if (typeof content !== 'string') throw new Error(`Non-string file content in bundle: ${rel}`);
      const dest = path.resolve(stageDir, rel);
      const relCheck = path.relative(stageDir, dest);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) throw new Error(`Path escape in bundle: ${rel}`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content, 'utf8');
    }
    if (fs.existsSync(resolvedTarget)) fs.rmSync(resolvedTarget, { recursive: true, force: true });
    fs.renameSync(stageDir, resolvedTarget);
  } catch (err) {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    throw err;
  }

  return {
    releaseDir: resolvedTarget,
    entryRel,
    entryPath: path.join(resolvedTarget, entryRel),
    version,
    sha256: expectedSha,
    commit: String(bundle.commit || manifest.commit || '').trim(),
    minShellVersion: String(manifest.minShellVersion || bundle.minShellVersion || '').trim(),
  };
}
