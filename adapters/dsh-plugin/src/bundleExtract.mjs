import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  compareSemver,
  isSafeRelativeBundlePath,
  isValidSha256Hex,
  parseSemverTuple,
  resolveBundleUrl,
  stageBundleFiles,
  verifySha256,
} from '../../shared/updateManifest.mjs';

export { compareSemver, isSafeRelativeBundlePath, parseSemverTuple, resolveBundleUrl };
export const DSH_PLUGIN_MANIFEST_FORMAT = 'web-agent-hub-dsh-plugin-manifest-v1';
export const DSH_PLUGIN_BUNDLE_FORMAT = 'web-agent-hub-dsh-plugin-bundle-v1';

export function readBaselineBundle(logger) {
  try {
    const fingerprint = JSON.parse(fs.readFileSync(new URL('./baseline-bundle.json', import.meta.url), 'utf8'));
    if (!isValidSha256Hex(fingerprint?.sha256) || !isValidSha256Hex(fingerprint?.uncompressedSha256)) {
      throw new Error('Invalid baseline bundle fingerprint');
    }
    return fingerprint;
  } catch (error) {
    if (error.code !== 'ENOENT') logger.warn?.('[dsh-hot-updater] Cannot read baseline bundle fingerprint:', error.message);
    return null;
  }
}

export function verifyAndExtractDshBundle(gzBuffer, manifest, targetDir) {
  if (!Buffer.isBuffer(gzBuffer) || gzBuffer.length === 0) throw new Error('Empty bundle payload');
  if (!manifest || typeof manifest !== 'object') throw new Error('Invalid manifest');
  const expectedSha = String(manifest.sha256 || '').trim().toLowerCase();
  if (!isValidSha256Hex(expectedSha)) throw new Error('Manifest missing valid sha256');
  const compressedCheck = verifySha256(gzBuffer, expectedSha);
  if (!compressedCheck.ok) {
    throw new Error(`Bundle sha256 mismatch (expected ${expectedSha.slice(0, 12)}, got ${compressedCheck.actual.slice(0, 12)})`);
  }

  let jsonBuffer;
  try {
    jsonBuffer = zlib.gunzipSync(gzBuffer);
  } catch (err) {
    throw new Error(`Bundle gunzip failed: ${err && err.message ? err.message : err}`);
  }

  const expectedUncompressed = String(manifest.uncompressedSha256 || '').trim().toLowerCase();
  if (!isValidSha256Hex(expectedUncompressed)) throw new Error('Manifest missing valid uncompressedSha256');
  const uncompressedCheck = verifySha256(jsonBuffer, expectedUncompressed);
  if (!uncompressedCheck.ok) {
    throw new Error(
      `Bundle uncompressedSha256 mismatch (expected ${expectedUncompressed.slice(0, 12)}, got ${uncompressedCheck.actual.slice(0, 12)})`,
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
    stageBundleFiles(stageDir, bundle.files);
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
