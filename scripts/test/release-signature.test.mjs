import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PINNED_RELEASE_PUBLIC_KEYS,
  evaluateReleaseSeq,
  fetchSignedManifest,
  generateEd25519Keypair,
  nextMonotonicSeq,
  parseEd25519PublicKey,
  resolveSignatureUrl,
  resolveTrustedPublicKeys,
  scheduleDelayedReleasePrune,
  signManifestBytes,
  verifyManifestSignature,
} from '../../adapters/shared/releaseSignature.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const KEY_CLI = path.join(REPO_ROOT, 'scripts', 'release-signing-key.mjs');

function makeTempDir(t, prefix = 'wah-rel-sig-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Ed25519 key parsing, signing, verification, tamper rejection, and multi-key rotation', () => {
  assert.ok(Array.isArray(PINNED_RELEASE_PUBLIC_KEYS));
  const kp1 = generateEd25519Keypair();
  const kp2 = generateEd25519Keypair();
  const parsedRaw = parseEd25519PublicKey(kp1.publicKeyBase64);
  const parsedPem = parseEd25519PublicKey(kp1.publicKeyPem);
  assert.equal(parsedRaw.base64, kp1.publicKeyBase64);
  assert.equal(parsedPem.base64, kp1.publicKeyBase64);
  assert.equal(parsedRaw.keyId, kp1.keyId);
  assert.throws(() => parseEd25519PublicKey('not-a-valid-key'), /Ed25519/i);

  const manifestBytes = Buffer.from(JSON.stringify({ version: '0.2.154', seq: 1001, sha256: 'a'.repeat(64) }), 'utf8');
  const signed1 = signManifestBytes(manifestBytes, kp1.privateKeyPem);
  const signed2 = signManifestBytes(manifestBytes, kp2.privateKeyPem);

  // Unpinned returns explicit unpinned status (no silent claim of verified)
  const unpinned = verifyManifestSignature(manifestBytes, '', []);
  assert.equal(unpinned.ok, true);
  assert.equal(unpinned.verified, false);
  assert.equal(unpinned.status, 'unpinned');

  // Single trusted key verifies valid signature and rejects missing / tampered / wrong key
  const keys1 = resolveTrustedPublicKeys({ pinnedKeys: [kp1.publicKeyBase64], env: {} });
  const ok1 = verifyManifestSignature(manifestBytes, signed1.sigText, keys1);
  assert.equal(ok1.ok, true);
  assert.equal(ok1.verified, true);
  assert.equal(ok1.status, 'verified');
  assert.equal(ok1.keyId, kp1.keyId);

  // Raw 64-byte base64 signature compatibility
  const okRaw = verifyManifestSignature(manifestBytes, signed1.sigBase64, keys1);
  assert.equal(okRaw.ok, true);
  assert.equal(okRaw.verified, true);

  assert.equal(verifyManifestSignature(manifestBytes, '', keys1).reason, 'signature-missing');
  const tampered = Buffer.from(manifestBytes.toString('utf8').replace('1001', '1002'), 'utf8');
  assert.equal(verifyManifestSignature(tampered, signed1.sigText, keys1).reason, 'signature-invalid');
  assert.equal(verifyManifestSignature(manifestBytes, signed2.sigText, keys1).reason, 'unknown-key');

  // Key rotation: pinning both kp1 and kp2 accepts manifests signed by either
  const keysRotated = resolveTrustedPublicKeys({
    pinnedKeys: [kp1.publicKeyBase64],
    extraKeys: [kp2.publicKeyBase64],
    env: {},
  });
  assert.equal(verifyManifestSignature(manifestBytes, signed1.sigText, keysRotated).ok, true);
  assert.equal(verifyManifestSignature(manifestBytes, signed2.sigText, keysRotated).ok, true);
});

test('monotonic seq anti-rollback blocks downgrades, replays, and seq stripping while allowing higher-seq hotfixes', () => {
  assert.equal(nextMonotonicSeq(0, 1700000000000), 1700000000000);
  assert.equal(nextMonotonicSeq(1700000000000, 1700000000000), 1700000000001);
  assert.equal(nextMonotonicSeq(9999999999999, 1700000000000), 10000000000000);

  // Legacy transition: acceptedSeq=0 allows initial manifest with or without seq
  assert.equal(evaluateReleaseSeq({ remoteSeq: undefined, remoteSha: 'a'.repeat(64), acceptedSeq: 0, activeSha: '' }).ok, true);
  assert.equal(evaluateReleaseSeq({ remoteSeq: 100, remoteSha: 'a'.repeat(64), acceptedSeq: 0, activeSha: '' }).ok, true);

  // Invalid seq always fails closed
  assert.equal(evaluateReleaseSeq({ remoteSeq: -5, remoteSha: 'a'.repeat(64), acceptedSeq: 0, activeSha: '' }).reason, 'invalid-seq');
  assert.equal(evaluateReleaseSeq({ remoteSeq: '100', remoteSha: 'a'.repeat(64), acceptedSeq: 0, activeSha: '' }).reason, 'invalid-seq');
  assert.equal(evaluateReleaseSeq({ remoteSeq: 1.5, remoteSha: 'a'.repeat(64), acceptedSeq: 0, activeSha: '' }).reason, 'invalid-seq');

  // Once acceptedSeq=100 is established:
  // 1. Stripping seq -> rollback-detected
  assert.equal(
    evaluateReleaseSeq({ remoteSeq: undefined, remoteSha: 'b'.repeat(64), acceptedSeq: 100, activeSha: 'a'.repeat(64) }).reason,
    'rollback-detected',
  );
  // 2. Equal or lower seq with a different sha256 -> rollback-detected
  assert.equal(
    evaluateReleaseSeq({ remoteSeq: 100, remoteSha: 'b'.repeat(64), acceptedSeq: 100, activeSha: 'a'.repeat(64) }).reason,
    'rollback-detected',
  );
  assert.equal(
    evaluateReleaseSeq({ remoteSeq: 99, remoteSha: 'b'.repeat(64), acceptedSeq: 100, activeSha: 'a'.repeat(64) }).reason,
    'rollback-detected',
  );
  // 3. Same sha256 with equal or higher seq -> allowed (up-to-date)
  const sameRes = evaluateReleaseSeq({ remoteSeq: 100, remoteSha: 'a'.repeat(64), acceptedSeq: 100, activeSha: 'a'.repeat(64) });
  assert.equal(sameRes.ok, true);
  assert.equal(sameRes.sameSha, true);
  // 4. Same sha256 with regressed seq -> rollback-detected
  assert.equal(
    evaluateReleaseSeq({ remoteSeq: 99, remoteSha: 'a'.repeat(64), acceptedSeq: 100, activeSha: 'a'.repeat(64) }).reason,
    'rollback-detected',
  );
  // 5. Higher seq with new sha256 -> allowed
  const upgrade = evaluateReleaseSeq({ remoteSeq: 101, remoteSha: 'b'.repeat(64), acceptedSeq: 100, activeSha: 'a'.repeat(64) });
  assert.equal(upgrade.ok, true);
  assert.equal(upgrade.seq, 101);
});

test('fetchSignedManifest supports ETag/304 conditional polling and fail-closed Ed25519 verification', async () => {
  assert.equal(
    resolveSignatureUrl('https://hub.example.test/releases/copilot-worker/manifest.json?_t=123'),
    'https://hub.example.test/releases/copilot-worker/manifest.sig',
  );
  const kp = generateEd25519Keypair();
  const keys = resolveTrustedPublicKeys({ pinnedKeys: [kp.publicKeyBase64], env: {} });
  const manifestObj = { version: '0.2.154', seq: 500, sha256: 'c'.repeat(64), bundlePath: '/releases/copilot-worker/bundle.bin' };
  const manifestRaw = Buffer.from(`${JSON.stringify(manifestObj, null, 2)}\n`, 'utf8');
  const signed = signManifestBytes(manifestRaw, kp.privateKeyPem);

  const seenHeaders = [];
  const seenUrls = [];
  const fetchImpl = async (url, init = {}) => {
    seenUrls.push(String(url));
    seenHeaders.push(init.headers || {});
    if (String(url).endsWith('/manifest.json')) {
      if (init.headers?.['If-None-Match'] === '"etag-v1"') {
        return { ok: false, status: 304, headers: { get: (k) => (k.toLowerCase() === 'etag' ? '"etag-v1"' : null) } };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'etag' ? '"etag-v1"' : null) },
        arrayBuffer: async () => manifestRaw,
      };
    }
    if (String(url).endsWith('/manifest.sig')) {
      return { ok: true, status: 200, text: async () => signed.sigText };
    }
    return { ok: false, status: 404 };
  };

  // Initial 200 fetch verifies signature & captures ETag
  const first = await fetchSignedManifest({
    fetchImpl,
    manifestUrl: 'https://hub.example.test/releases/copilot-worker/manifest.json',
    trustedKeys: keys,
  });
  assert.equal(first.ok, true);
  assert.equal(first.notModified, false);
  assert.equal(first.etag, '"etag-v1"');
  assert.equal(first.signature.verified, true);
  assert.equal(first.manifest.seq, 500);

  // Second fetch sends If-None-Match and short-circuits on 304 without fetching manifest.sig
  const second = await fetchSignedManifest({
    fetchImpl,
    manifestUrl: 'https://hub.example.test/releases/copilot-worker/manifest.json',
    etag: first.etag,
    trustedKeys: keys,
  });
  assert.equal(second.ok, true);
  assert.equal(second.notModified, true);
  assert.equal(seenHeaders.at(-1)['If-None-Match'], '"etag-v1"');
  assert.equal(seenUrls.filter((u) => u.endsWith('/manifest.sig')).length, 1);

  // Missing manifest.sig fails closed when keys are pinned and sets explicit status='signature-missing'
  const missingSig = await fetchSignedManifest({
    fetchImpl: async (url) => (String(url).endsWith('/manifest.json')
      ? { ok: true, status: 200, arrayBuffer: async () => manifestRaw }
      : { ok: false, status: 404 }),
    manifestUrl: 'https://hub.example.test/releases/copilot-worker/manifest.json',
    trustedKeys: keys,
  });
  assert.equal(missingSig.ok, false);
  assert.equal(missingSig.reason, 'signature-missing');
  assert.equal(missingSig.status, 'signature-missing');

  // Non-2xx manifest fetch exposes httpStatus without colliding with signatureStatus field
  const httpErr = await fetchSignedManifest({
    fetchImpl: async () => ({ ok: false, status: 503 }),
    manifestUrl: 'https://hub.example.test/releases/copilot-worker/manifest.json',
    trustedKeys: keys,
  });
  assert.equal(httpErr.ok, false);
  assert.equal(httpErr.reason, 'manifest-fetch-failed');
  assert.equal(httpErr.httpStatus, 503);
  assert.equal(httpErr.status, undefined);
});

test('scheduleDelayedReleasePrune retains active, previous, and draining dirs and prunes stale dirs after grace delay', async (t) => {
  const dir = makeTempDir(t, 'wah-prune-');
  const mk = (name, mtimeSec) => {
    const full = path.join(dir, name);
    fs.mkdirSync(full, { recursive: true });
    fs.writeFileSync(path.join(full, 'marker.txt'), name, 'utf8');
    const dt = new Date(mtimeSec * 1000);
    fs.utimesSync(full, dt, dt);
    return full;
  };
  const d1 = mk('v1', 1000);
  const d2 = mk('v2-draining', 2000);
  const d3 = mk('v3-prev', 3000);
  const d4 = mk('v4-active', 4000);

  const handle = scheduleDelayedReleasePrune({
    releasesDir: dir,
    keepDirs: [d2, d3, d4],
    delayMs: 30,
    maxKeep: 2,
  });
  assert.equal(fs.existsSync(d1), true, 'must wait for grace delay before pruning');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(fs.existsSync(d1), false, 'stale release outside keepDirs should be pruned after delay');
  assert.equal(fs.existsSync(d2), true, 'draining release must be preserved');
  assert.equal(fs.existsSync(d3), true, 'previous release must be preserved');
  assert.equal(fs.existsSync(d4), true, 'active release must be preserved');
  handle.cancel();
});

test('scripts/release-signing-key.mjs generates keypair, signs manifest.json, and verifies/rejects tampered files', (t) => {
  const dir = makeTempDir(t, 'wah-keycli-');
  const keyOut = path.join(dir, 'release-signing.ed25519.pem');
  const gen = spawnSync(process.execPath, [KEY_CLI, '--generate', '--out', keyOut, '--json'], { encoding: 'utf8' });
  assert.equal(gen.status, 0, gen.stderr);
  const genOut = JSON.parse(gen.stdout);
  assert.ok(fs.existsSync(keyOut));
  assert.match(genOut.keyId, /^[a-f0-9]{16}$/);
  assert.equal(parseEd25519PublicKey(genOut.publicKeyBase64).keyId, genOut.keyId);

  const manifestPath = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify({ version: '0.2.154', seq: 42, sha256: 'd'.repeat(64) }, null, 2)}\n`);
  const sign = spawnSync(process.execPath, [KEY_CLI, '--sign', manifestPath, '--key-file', keyOut, '--json'], { encoding: 'utf8' });
  assert.equal(sign.status, 0, sign.stderr);
  assert.ok(fs.existsSync(path.join(dir, 'manifest.sig')));

  const verOk = spawnSync(process.execPath, [KEY_CLI, '--verify', manifestPath, '--public-key', genOut.publicKeyBase64, '--json'], { encoding: 'utf8' });
  assert.equal(verOk.status, 0, verOk.stderr);
  assert.equal(JSON.parse(verOk.stdout).verified, true);

  fs.writeFileSync(manifestPath, `${JSON.stringify({ version: '0.2.154', seq: 43, sha256: 'd'.repeat(64) }, null, 2)}\n`);
  const verBad = spawnSync(process.execPath, [KEY_CLI, '--verify', manifestPath, '--public-key', genOut.publicKeyBase64, '--json'], { encoding: 'utf8' });
  assert.equal(verBad.status, 1);
  assert.equal(JSON.parse(verBad.stdout).reason, 'signature-invalid');
});

test('stackchan-gateway standalone releaseSignature.mjs stays byte-identical to adapters/shared/releaseSignature.mjs', () => {
  const shared = fs.readFileSync(path.join(REPO_ROOT, 'adapters', 'shared', 'releaseSignature.mjs'), 'utf8');
  const gateway = fs.readFileSync(path.join(REPO_ROOT, 'adapters', 'stackchan-gateway', 'src', 'releaseSignature.mjs'), 'utf8');
  assert.equal(gateway, shared);
});
