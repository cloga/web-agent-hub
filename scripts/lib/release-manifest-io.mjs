import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
export const DEFAULT_REPO_ROOT = path.resolve(path.dirname(__filename), '..', '..');

export const SUPPORTED_ADAPTERS = Object.freeze(['copilot-worker', 'dsh-plugin']);
export const ALL_SUPPORTED_ADAPTERS = Object.freeze(['copilot-worker', 'dsh-plugin', 'stackchan-gateway']);
export const MANIFEST_FORMATS = Object.freeze({
  'copilot-worker': 'web-agent-hub-copilot-worker-manifest-v1',
  'dsh-plugin': 'web-agent-hub-dsh-plugin-manifest-v1',
});

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function isValidSemver(value) {
  if (typeof value !== 'string') return false;
  const match = SEMVER_RE.exec(value);
  if (!match) return false;
  if (match[4] && match[4].split('.').some((part) => /^0\d+$/.test(part))) return false;
  return true;
}

export function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(String(a ?? ''));
  const mb = SEMVER_RE.exec(String(b ?? ''));
  if (!ma || !mb) throw new Error(`Invalid semver comparison: ${a} vs ${b}`);
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const preA = ma[4] || '';
  const preB = mb[4] || '';
  if (preA === preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;
  const partsA = preA.split('.');
  const partsB = preB.split('.');
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= partsA.length) return -1;
    if (i >= partsB.length) return 1;
    const pa = partsA[i];
    const pb = partsB[i];
    if (pa === pb) continue;
    const na = /^\d+$/.test(pa);
    const nb = /^\d+$/.test(pb);
    if (na && nb) return Number(pa) > Number(pb) ? 1 : -1;
    if (na !== nb) return na ? -1 : 1;
    return pa > pb ? 1 : -1;
  }
  return 0;
}

function parseRecommendedVersionsSource(source) {
  const block = /RECOMMENDED_ADAPTER_VERSIONS\s*=\s*Object\.freeze\(\s*\{([\s\S]*?)\}\s*\)/.exec(source)?.[1];
  if (!block) return null;
  const copilot = /['"]copilot-cli['"]\s*:\s*['"]([^'"]+)['"]/.exec(block)?.[1] ?? null;
  const dsh = /(?:['"]dsh['"]|\bdsh)\s*:\s*['"]([^'"]+)['"]/.exec(block)?.[1] ?? null;
  return { 'copilot-cli': copilot, dsh };
}

export function readRepoExpectedVersions(repoRoot = DEFAULT_REPO_ROOT, { adapters = SUPPORTED_ADAPTERS } = {}) {
  const requested = new Set(adapters);
  const copilotPkgRel = 'adapters/copilot-worker/package.json';
  const dshPkgRel = 'adapters/dsh-plugin/package.json';

  const candidateFiles = ['api/src/lib/hostUpdates.js', 'api/src/functions/hosts.js'];
  let recommended = null;
  let recommendedSource = '';
  for (const rel of candidateFiles) {
    const fullPath = path.join(repoRoot, rel);
    if (!fs.existsSync(fullPath)) continue;
    const parsed = parseRecommendedVersionsSource(fs.readFileSync(fullPath, 'utf8'));
    if (parsed) {
      recommended = parsed;
      recommendedSource = rel;
      break;
    }
  }
  if (!recommended) {
    throw new Error(
      `Cannot read RECOMMENDED_ADAPTER_VERSIONS from ${candidateFiles.join(' or ')} under ${repoRoot}`,
    );
  }

  const expected = {};
  if (requested.has('copilot-worker')) {
    const copilotPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, copilotPkgRel), 'utf8'));
    expected['copilot-worker'] = {
      packageVersion: copilotPkg?.version ?? null,
      recommendedVersion: recommended['copilot-cli'],
      packageFile: copilotPkgRel,
      recommendedFile: recommendedSource,
    };
  }
  if (requested.has('dsh-plugin')) {
    const dshPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, dshPkgRel), 'utf8'));
    expected['dsh-plugin'] = {
      packageVersion: dshPkg?.version ?? null,
      recommendedVersion: recommended.dsh,
      minShellVersion: dshPkg?.dsh?.minShellVersion ?? null,
      packageFile: dshPkgRel,
      recommendedFile: recommendedSource,
    };
  }
  if (requested.has('stackchan-gateway')) {
    const gwPkgRel = 'adapters/stackchan-gateway/package.json';
    const gwPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, gwPkgRel), 'utf8'));
    expected['stackchan-gateway'] = {
      packageVersion: gwPkg?.version ?? null,
      recommendedVersion: gwPkg?.version ?? null,
      packageFile: gwPkgRel,
      recommendedFile: gwPkgRel,
    };
  }
  return expected;
}

export function normalizeHubBaseUrl(rawHub) {
  const trimmed = String(rawHub ?? '').trim();
  if (!trimmed) throw new Error('Hub URL must be a non-empty HTTPS URL.');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid hub URL: ${trimmed}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Hub URL must use https:// (got ${parsed.protocol}): ${trimmed}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Hub URL must not embed credentials.');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Hub URL must not contain query parameters or fragments.');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

export function resolveRemoteArtifactUrl(manifestUrl, declaredPath) {
  if (typeof declaredPath !== 'string' || !declaredPath.trim()) {
    throw new Error('Artifact reference must be a non-empty string.');
  }
  const trimmed = declaredPath.trim();
  if (/[\0\r\n\\]/.test(trimmed)) {
    throw new Error(`Artifact reference contains disallowed characters: ${JSON.stringify(declaredPath)}`);
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/^https:\/\//i.test(trimmed)) {
    throw new Error(`Artifact URL must use https:// (got ${trimmed})`);
  }
  let resolved;
  try {
    resolved = new URL(trimmed, manifestUrl);
  } catch {
    throw new Error(`Invalid artifact URL reference: ${trimmed}`);
  }
  if (resolved.protocol !== 'https:') {
    throw new Error(`Resolved artifact URL must use https:// (got ${resolved.toString()})`);
  }
  if (resolved.username || resolved.password) {
    throw new Error(`Artifact URL must not embed credentials: ${resolved.toString()}`);
  }
  return resolved.toString();
}

export function resolveLocalArtifactPath(localDir, realLocalDir, adapter, declaredPath) {
  if (typeof declaredPath !== 'string' || !declaredPath.trim()) {
    throw new Error('Artifact reference must be a non-empty string.');
  }
  const trimmed = declaredPath.trim();
  if (/[\0\r\n\\]/.test(trimmed)) {
    throw new Error(`Artifact path contains disallowed characters: ${JSON.stringify(declaredPath)}`);
  }

  let candidate = trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    if (!/^https:\/\//i.test(candidate)) {
      throw new Error(`Artifact reference scheme not allowed in local mode: ${trimmed}`);
    }
    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new Error(`Invalid artifact URL reference: ${trimmed}`);
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error(`Artifact URL reference contains disallowed components: ${trimmed}`);
    }
    if (/%2e|%2f|%5c/i.test(parsed.pathname)) {
      throw new Error(`Artifact path contains disallowed encoded traversal characters: ${trimmed}`);
    }
    candidate = parsed.pathname;
  } else if (/[?#]/.test(candidate)) {
    throw new Error(`Local artifact path must not contain query or fragment: ${trimmed}`);
  }

  if (candidate.split('/').some((segment) => segment === '..')) {
    throw new Error(`Artifact path traversal is not allowed: ${trimmed}`);
  }

  let resolved;
  if (candidate.startsWith('/releases/')) {
    resolved = path.resolve(localDir, candidate.slice('/releases/'.length));
  } else if (candidate.startsWith('/')) {
    resolved = path.resolve(localDir, candidate.slice(1));
  } else if (candidate.startsWith(`${adapter}/`)) {
    resolved = path.resolve(localDir, candidate);
  } else {
    resolved = path.resolve(localDir, adapter, candidate);
  }

  const rel = path.relative(localDir, resolved);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Artifact path escapes local directory: ${trimmed}`);
  }

  if (fs.existsSync(resolved)) {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`Artifact path is not a regular file: ${resolved}`);
    }
    const realTarget = fs.realpathSync(resolved);
    const realRel = path.relative(realLocalDir, realTarget);
    if (!realRel || realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
      throw new Error(`Artifact symlink escapes local directory: ${trimmed}`);
    }
  }

  return resolved;
}

export async function fetchRemoteBytes(url, { fetchImpl, timeoutMs, maxRedirects }) {
  let currentUrl = url;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const timeoutError = new Error(`timed out after ${timeoutMs}ms`);
      timeoutError.name = 'TimeoutError';
      controller.abort(timeoutError);
    }, timeoutMs);
    let response;
    try {
      try {
        response = await fetchImpl(currentUrl, {
          method: 'GET',
          cache: 'no-store',
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (error) {
        const detail = (error?.name === 'TimeoutError' || controller.signal.reason?.name === 'TimeoutError')
          ? `timed out after ${timeoutMs}ms`
          : (error?.message || String(error));
        throw new Error(`Failed to fetch ${currentUrl}: ${detail}`);
      }

      if (!response || typeof response.status !== 'number') {
        throw new Error(`Invalid HTTP response object while fetching ${currentUrl}`);
      }

      if (response.url) {
        let reported;
        try {
          reported = new URL(response.url, currentUrl);
        } catch {
          response.body?.cancel?.().catch(() => {});
          throw new Error(`Invalid response URL reported for ${currentUrl}: ${response.url}`);
        }
        if (reported.protocol !== 'https:') {
          response.body?.cancel?.().catch(() => {});
          throw new Error(`Refused redirect to non-HTTPS URL: ${reported.toString()}`);
        }
        if (reported.username || reported.password) {
          response.body?.cancel?.().catch(() => {});
          throw new Error(`Refused redirect with embedded credentials: ${reported.toString()}`);
        }
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        response.body?.cancel?.().catch(() => {});
        const location = typeof response.headers?.get === 'function'
          ? response.headers.get('location')
          : (response.headers?.location || response.headers?.Location || '');
        if (!location) {
          throw new Error(`HTTP ${response.status} redirect missing Location header for ${currentUrl}`);
        }
        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new Error(`HTTP ${response.status} redirect has invalid Location header: ${location}`);
        }
        if (nextUrl.protocol !== 'https:') {
          throw new Error(`Refused redirect to non-HTTPS URL: ${nextUrl.toString()}`);
        }
        if (nextUrl.username || nextUrl.password) {
          throw new Error(`Refused redirect with embedded credentials: ${nextUrl.toString()}`);
        }
        if (hop >= maxRedirects) {
          throw new Error(`Too many redirects (> ${maxRedirects}) while fetching ${url}`);
        }
        currentUrl = nextUrl.toString();
        continue;
      }

      if (response.status !== 200) {
        response.body?.cancel?.().catch(() => {});
        throw new Error(`Expected HTTP 200 for ${currentUrl}, got HTTP ${response.status}`);
      }

      let arrayBuffer;
      try {
        arrayBuffer = await response.arrayBuffer();
      } catch (error) {
        const detail = (error?.name === 'TimeoutError' || controller.signal.reason?.name === 'TimeoutError')
          ? `timed out after ${timeoutMs}ms`
          : (error?.message || String(error));
        throw new Error(`Failed to read response body for ${currentUrl}: ${detail}`);
      }
      return {
        bytes: Buffer.from(arrayBuffer),
        finalUrl: currentUrl,
        status: response.status,
      };
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`Too many redirects (> ${maxRedirects}) while fetching ${url}`);
}

export function readLocalBytes(filePath, realLocalDir) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`Expected a regular file: ${filePath}`);
  }
  const realTarget = fs.realpathSync(filePath);
  const rel = path.relative(realLocalDir, realTarget);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Path escapes local directory: ${filePath}`);
  }
  return fs.readFileSync(filePath);
}

export async function verifyManifestSeqAndSig({
  adapter, mode, manifest, manifestBytes, manifestTarget, localDir, realLocalDir,
  trustedKeys = [], requireSignature = false, minSeq = 0, fetchImpl, timeoutMs, maxRedirects,
  normalizeReleaseSeq, resolveSignatureUrl, verifyManifestSignature,
}) {
  const errors = [];
  const parsedSeq = normalizeReleaseSeq(manifest.seq);
  const seq = { actual: parsedSeq || null, minExpected: minSeq > 0 ? minSeq : null, ok: true };
  if (parsedSeq === null) {
    seq.ok = false;
    errors.push(`Invalid manifest seq: expected positive safe integer, got ${JSON.stringify(manifest.seq)}`);
  } else if (minSeq > 0 && (!parsedSeq || parsedSeq < minSeq)) {
    seq.ok = false;
    errors.push(`Manifest seq rollback/missing: expected >= ${minSeq}, got ${JSON.stringify(manifest.seq)}`);
  }
  let signature = { ok: true, verified: false, status: 'unpinned', keyId: '' };
  if (requireSignature && trustedKeys.length === 0) {
    signature = { ok: false, verified: false, status: 'unpinned', keyId: '' };
    errors.push('Signature verification required (--require-signature) but no trusted Ed25519 public key was provided.');
  } else if (trustedKeys.length > 0) {
    const sigTarget = mode === 'remote' ? resolveSignatureUrl(manifestTarget) : path.join(localDir, adapter, 'manifest.sig');
    try {
      const sigBytes = mode === 'remote'
        ? (await fetchRemoteBytes(sigTarget, { fetchImpl, timeoutMs, maxRedirects })).bytes
        : readLocalBytes(sigTarget, realLocalDir);
      const sigRes = verifyManifestSignature(manifestBytes, sigBytes.toString('utf8'), trustedKeys);
      signature = { ok: sigRes.ok, verified: sigRes.verified, status: sigRes.status, keyId: sigRes.keyId || '' };
      if (!sigRes.ok) errors.push(`Manifest signature verification failed (${sigRes.reason}): ${sigRes.error}`);
    } catch (error) {
      signature = { ok: false, verified: false, status: 'signature-missing', keyId: '' };
      errors.push(`Manifest signature load failed (${sigTarget}): ${error.message}`);
    }
  }
  return { seq, signature, errors };
}
