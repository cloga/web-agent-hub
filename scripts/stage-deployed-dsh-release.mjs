import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDshPluginBundle } from '../adapters/dsh-plugin/scripts/build-release.mjs';
import {
  nextMonotonicSeq,
  normalizeReleaseSeq,
  readSigningPrivateKey,
  resolveTrustedPublicKeys,
  verifyManifestSignature,
  writeSignedReleaseManifest,
} from '../adapters/shared/releaseSignature.mjs';

const directory = '/releases/dsh-plugin/';
const versionPattern = /^\d+\.\d+\.\d+$/;
const digestPattern = /^[a-f0-9]{64}$/;

function newerVersion(candidate, existing) {
  const current = existing.split('.').map(Number);
  for (const [index, next] of candidate.split('.').map(Number).entries()) {
    if (next !== current[index]) return next > current[index];
  }
  return false;
}

export async function stageDeployedDshRelease({
  origin, version, minShellVersion, sha256, commit, outDir, fetchImpl = fetch, maxAttempts = 3, retryDelayMs = 1500,
  signingKeyPem = '', signingKeyFile = '', requireSignature = false, trustedPublicKeys = null, env = process.env,
}) {
  if (!versionPattern.test(version) || !versionPattern.test(minShellVersion) || !digestPattern.test(sha256)) {
    throw new Error('Invalid local DSH bundle identity.');
  }
  if (commit !== undefined && !/^[a-f0-9]{40}$/.test(commit)) throw new Error('Invalid local DSH commit.');
  const site = new URL(origin);
  if (site.protocol !== 'https:' || ![site.origin, `${site.origin}/`].includes(origin)) {
    throw new Error('DSH release staging requires the deployment HTTPS origin.');
  }
  const attempts = Number.isInteger(maxAttempts) && maxAttempts >= 1 ? maxAttempts : 1;

  const download = async (file) => {
    const url = `${site.origin}${directory}${file}`;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let response;
      try {
        response = await fetchImpl(url, {
          cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30000),
        });
      } catch (error) {
        if (attempt >= attempts) throw error;
        if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
        continue;
      }
      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        if (retryable && attempt < attempts) {
          if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
          continue;
        }
        throw new Error(`Cannot read deployed DSH ${file} (HTTP ${response.status}).`);
      }
      try {
        return Buffer.from(await response.arrayBuffer());
      } catch (error) {
        if (attempt >= attempts) throw error;
        if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
      }
    }
    throw new Error(`Cannot read deployed DSH ${file}.`);
  };
  const manifestBytes = await download('manifest.json');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (manifest?.format !== 'web-agent-hub-dsh-plugin-manifest-v1' || !versionPattern.test(manifest.version)
    || !versionPattern.test(manifest.minShellVersion) || !digestPattern.test(manifest.sha256)) {
    throw new Error('Invalid deployed DSH manifest.');
  }
  const existingSeq = normalizeReleaseSeq(manifest.seq);
  if (existingSeq === null) throw new Error('Invalid deployed DSH manifest seq.');
  const trustedKeys = resolveTrustedPublicKeys({ extraKeys: trustedPublicKeys, env });
  let liveSigBytes = null;
  if (trustedKeys.length > 0) {
    liveSigBytes = await download('manifest.sig');
    const sigCheck = verifyManifestSignature(manifestBytes, liveSigBytes.toString('utf8'), trustedKeys);
    if (!sigCheck.ok) throw new Error(`Deployed DSH manifest signature invalid: ${sigCheck.error || sigCheck.reason}`);
  } else {
    try {
      liveSigBytes = await download('manifest.sig');
    } catch {
      liveSigBytes = null;
    }
  }
  if (newerVersion(version, manifest.version)) return false;
  if (manifest.version !== version) throw new Error('Refusing to publish an older DSH package version.');
  if (manifest.minShellVersion !== minShellVersion || manifest.sha256 !== sha256) return false;

  const tgz = `dsh-web-agent-hub-${version}.tgz`;
  const latest = 'dsh-web-agent-hub-latest.tgz';
  const bundle = 'bundle.bin';
  if (manifest.bundlePath !== `${directory}${bundle}`
    || manifest.shellTarballPath !== `${directory}${tgz}`
    || manifest.shellLatestTarballPath !== `${directory}${latest}`) {
    throw new Error('Deployed DSH manifest does not identify the expected same-origin assets.');
  }
  const verified = async (file, size, sha) => {
    const bytes = await download(file);
    if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== sha) {
      throw new Error(`Deployed DSH ${file} does not match its manifest.`);
    }
    return bytes;
  };
  const [bundleBytes, shellBytes, latestBytes] = await Promise.all([
    verified(bundle, manifest.sizeBytes, manifest.sha256),
    verified(tgz, manifest.shellTarballSizeBytes, manifest.shellTarballSha256),
    verified(latest, manifest.shellTarballSizeBytes, manifest.shellTarballSha256),
  ]);
  await mkdir(outDir, { recursive: true });
  const pem = readSigningPrivateKey({ signingKeyPem, signingKeyFile, env });
  const requireFlag = Boolean(requireSignature || /^(?:1|true|yes)$/i.test(String(env?.RELEASE_REQUIRE_SIGNATURE || '').trim()));
  if (requireFlag && !pem && !(liveSigBytes && (!commit || commit === manifest.commit))) {
    throw new Error('DSH release staging requires an Ed25519 signing key to sign the updated manifest.');
  }
  await Promise.all([
    writeFile(join(outDir, bundle), bundleBytes),
    writeFile(join(outDir, tgz), shellBytes),
    writeFile(join(outDir, latest), latestBytes),
  ]);
  if (pem) {
    const nextManifest = {
      ...manifest,
      seq: nextMonotonicSeq(existingSeq),
      ...(commit ? { commit } : {}),
    };
    writeSignedReleaseManifest({ outDir, manifest: nextManifest, signingKeyPem: pem, requireSignature: requireFlag, env });
  } else if (commit && commit !== manifest.commit) {
    const nextManifest = {
      ...manifest,
      ...(existingSeq > 0 ? { seq: nextMonotonicSeq(existingSeq) } : {}),
      commit,
    };
    await writeFile(join(outDir, 'manifest.json'), `${JSON.stringify(nextManifest, null, 2)}\n`);
    await rm(join(outDir, 'manifest.sig'), { force: true }).catch(() => {});
  } else {
    await writeFile(join(outDir, 'manifest.json'), manifestBytes);
    if (liveSigBytes) await writeFile(join(outDir, 'manifest.sig'), liveSigBytes);
    else await rm(join(outDir, 'manifest.sig'), { force: true }).catch(() => {});
  }
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  const { version, minShellVersion, sha256 } = buildDshPluginBundle({ repoRoot });
  const commit = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  const reused = await stageDeployedDshRelease({
    origin: process.env.HUB_DEPLOY_URL, version, minShellVersion, sha256, commit,
    outDir: fileURLToPath(new URL(`../web${directory}`, import.meta.url)),
  });
  await writeFile(process.env.GITHUB_OUTPUT, `reused=${reused}\n`, { flag: 'a' });
  console.log(reused ? `Preserved deployed DSH assets for v${version}.` : `Staging a new DSH release for v${version}.`);
}
