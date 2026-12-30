#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';
import {
  ALL_SUPPORTED_ADAPTERS,
  DEFAULT_REPO_ROOT,
  MANIFEST_FORMATS,
  SUPPORTED_ADAPTERS,
  compareSemver,
  fetchRemoteBytes,
  isValidSemver,
  normalizeHubBaseUrl,
  readLocalBytes,
  readRepoExpectedVersions,
  resolveLocalArtifactPath,
  resolveRemoteArtifactUrl,
  verifyManifestSeqAndSig,
} from './lib/release-manifest-io.mjs';
import {
  normalizeReleaseSeq,
  resolveSignatureUrl,
  resolveTrustedPublicKeys,
  verifyManifestSignature,
} from '../adapters/shared/releaseSignature.mjs';

export {
  MANIFEST_FORMATS,
  SUPPORTED_ADAPTERS,
  compareSemver,
  isValidSemver,
  readRepoExpectedVersions,
};

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 5;
const MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const HEX_SHA256_RE = /^[a-f0-9]{64}$/i;

const BUNDLE_REF_FIELDS = Object.freeze(['bundlePath', 'bundleUrl', 'url']);
const SHELL_REF_SPECS = Object.freeze([
  { field: 'shellTarballPath', kind: 'shell-tarball' },
  { field: 'shellTarballUrl', kind: 'shell-tarball' },
  { field: 'shellLatestTarballPath', kind: 'shell-latest-tarball' },
  { field: 'shellLatestTarballUrl', kind: 'shell-latest-tarball' },
]);

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function isPositiveSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

async function verifyArtifact({
  spec,
  adapter,
  mode,
  manifestTarget,
  localDir,
  realLocalDir,
  fetchImpl,
  timeoutMs,
  maxRedirects,
}) {
  const result = {
    kind: spec.kind,
    field: spec.field,
    declaredPath: spec.declaredPath,
    resolvedTarget: null,
    ok: false,
    declaredSizeBytes: spec.declaredSizeBytes,
    actualSizeBytes: null,
    declaredSha256: typeof spec.declaredSha256 === 'string' ? spec.declaredSha256.toLowerCase() : spec.declaredSha256,
    actualSha256: null,
    errors: [],
  };

  let sizeValid = true;
  if (!isPositiveSafeInt(spec.declaredSizeBytes)) {
    sizeValid = false;
    result.errors.push(
      `Invalid or missing ${spec.sizeField}: expected positive integer, got ${JSON.stringify(spec.declaredSizeBytes)}`,
    );
  }

  let shaValid = true;
  if (typeof spec.declaredSha256 !== 'string' || !HEX_SHA256_RE.test(spec.declaredSha256)) {
    shaValid = false;
    result.errors.push(
      `Invalid or missing ${spec.shaField}: expected 64-char hex SHA-256, got ${JSON.stringify(spec.declaredSha256)}`,
    );
  }

  let target;
  try {
    target = mode === 'remote'
      ? resolveRemoteArtifactUrl(manifestTarget, spec.declaredPath)
      : resolveLocalArtifactPath(localDir, realLocalDir, adapter, spec.declaredPath);
    result.resolvedTarget = target;
  } catch (error) {
    result.errors.push(error.message);
    return result;
  }

  let bytes;
  try {
    if (mode === 'remote') {
      const fetched = await fetchRemoteBytes(target, { fetchImpl, timeoutMs, maxRedirects });
      bytes = fetched.bytes;
      result.resolvedTarget = fetched.finalUrl;
    } else {
      bytes = readLocalBytes(target, realLocalDir);
    }
  } catch (error) {
    result.errors.push(error.message);
    return result;
  }

  result.actualSizeBytes = bytes.length;
  result.actualSha256 = sha256Hex(bytes);

  if (bytes.length === 0) {
    result.errors.push(`Artifact is empty (0 bytes): ${target}`);
  } else if (sizeValid && bytes.length !== spec.declaredSizeBytes) {
    result.errors.push(`Size mismatch: declared ${spec.declaredSizeBytes} bytes, actual ${bytes.length} bytes`);
  }

  if (shaValid && result.actualSha256 !== spec.declaredSha256.toLowerCase()) {
    result.errors.push(
      `SHA-256 mismatch: declared ${spec.declaredSha256.toLowerCase()}, actual ${result.actualSha256}`,
    );
  }

  if (spec.checkUncompressed && (spec.declaredUncompressedSizeBytes !== undefined || spec.declaredUncompressedSha256 !== undefined)) {
    const uncompressed = {
      declaredSizeBytes: spec.declaredUncompressedSizeBytes ?? null,
      actualSizeBytes: null,
      declaredSha256: typeof spec.declaredUncompressedSha256 === 'string'
        ? spec.declaredUncompressedSha256.toLowerCase()
        : (spec.declaredUncompressedSha256 ?? null),
      actualSha256: null,
      ok: false,
    };
    let uncSizeValid = true;
    if (spec.declaredUncompressedSizeBytes !== undefined && !isPositiveSafeInt(spec.declaredUncompressedSizeBytes)) {
      uncSizeValid = false;
      result.errors.push(
        `Invalid uncompressedSizeBytes: expected positive integer, got ${JSON.stringify(spec.declaredUncompressedSizeBytes)}`,
      );
    }
    let uncShaValid = true;
    if (
      spec.declaredUncompressedSha256 !== undefined
      && (typeof spec.declaredUncompressedSha256 !== 'string' || !HEX_SHA256_RE.test(spec.declaredUncompressedSha256))
    ) {
      uncShaValid = false;
      result.errors.push(
        `Invalid uncompressedSha256: expected 64-char hex SHA-256, got ${JSON.stringify(spec.declaredUncompressedSha256)}`,
      );
    }
    try {
      const raw = zlib.gunzipSync(bytes, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
      uncompressed.actualSizeBytes = raw.length;
      uncompressed.actualSha256 = sha256Hex(raw);
      let uncOk = uncSizeValid && uncShaValid;
      if (spec.declaredUncompressedSizeBytes !== undefined && uncSizeValid && raw.length !== spec.declaredUncompressedSizeBytes) {
        uncOk = false;
        result.errors.push(
          `Uncompressed size mismatch: declared ${spec.declaredUncompressedSizeBytes} bytes, actual ${raw.length} bytes`,
        );
      }
      if (
        spec.declaredUncompressedSha256 !== undefined
        && uncShaValid
        && uncompressed.actualSha256 !== spec.declaredUncompressedSha256.toLowerCase()
      ) {
        uncOk = false;
        result.errors.push(
          `Uncompressed SHA-256 mismatch: declared ${spec.declaredUncompressedSha256.toLowerCase()}, actual ${uncompressed.actualSha256}`,
        );
      }
      uncompressed.ok = uncOk;
    } catch (error) {
      result.errors.push(`Failed to gunzip bundle for uncompressed verification: ${error?.message || String(error)}`);
    }
    result.uncompressed = uncompressed;
  }

  result.ok = result.errors.length === 0;
  return result;
}

async function verifySingleAdapter({
  adapter,
  mode,
  hubBaseUrl,
  localDir,
  realLocalDir,
  expectedVersionOverride,
  expectedMinShellOverride,
  repoVersionCheck,
  repoExpectedEntry,
  trustedKeys = [],
  requireSignature = false,
  minSeq = 0,
  fetchImpl,
  timeoutMs,
  maxRedirects,
}) {
  const manifestTarget = mode === 'remote'
    ? `${hubBaseUrl}/releases/${adapter}/manifest.json`
    : path.join(localDir, adapter, 'manifest.json');

  const result = {
    adapter,
    ok: false,
    manifestTarget,
    format: null,
    version: {
      actual: null,
      expected: expectedVersionOverride || (repoVersionCheck ? repoExpectedEntry?.packageVersion ?? null : null),
      source: expectedVersionOverride ? 'cli' : (repoVersionCheck ? 'repo' : 'none'),
      ok: false,
    },
    artifacts: [],
    errors: [],
  };

  let manifestBytes;
  try {
    if (mode === 'remote') {
      const fetched = await fetchRemoteBytes(manifestTarget, { fetchImpl, timeoutMs, maxRedirects });
      manifestBytes = fetched.bytes;
      result.manifestTarget = fetched.finalUrl;
    } else {
      manifestBytes = readLocalBytes(manifestTarget, realLocalDir);
    }
  } catch (error) {
    result.errors.push(`Manifest load failed: ${error.message}`);
    return result;
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch (error) {
    result.errors.push(`Manifest is not valid JSON: ${error.message}`);
    return result;
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    result.errors.push('Manifest root must be a JSON object.');
    return result;
  }

  const expectedFormat = MANIFEST_FORMATS[adapter];
  result.format = typeof manifest.format === 'string' ? manifest.format : null;
  if (expectedFormat && manifest.format !== expectedFormat) {
    result.errors.push(
      `Invalid manifest format: expected ${expectedFormat}, got ${JSON.stringify(manifest.format)}`,
    );
  }

  const metaCheck = await verifyManifestSeqAndSig({
    adapter, mode, manifest, manifestBytes, manifestTarget: result.manifestTarget, localDir, realLocalDir,
    trustedKeys, requireSignature, minSeq, fetchImpl, timeoutMs, maxRedirects,
    normalizeReleaseSeq, resolveSignatureUrl, verifyManifestSignature,
  });
  result.seq = metaCheck.seq;
  result.signature = metaCheck.signature;
  result.errors.push(...metaCheck.errors);

  // Version verification
  const actualVersion = manifest.version;
  result.version.actual = typeof actualVersion === 'string' ? actualVersion : null;
  const actualVersionValid = isValidSemver(actualVersion);
  if (!actualVersionValid) {
    result.errors.push(`Invalid or missing manifest version: ${JSON.stringify(actualVersion)}`);
  } else if (expectedVersionOverride) {
    if (!isValidSemver(expectedVersionOverride)) {
      result.errors.push(`Invalid expected version override: ${JSON.stringify(expectedVersionOverride)}`);
    } else if (actualVersion !== expectedVersionOverride) {
      result.errors.push(`Version mismatch: expected ${expectedVersionOverride} (override), got ${actualVersion}`);
    } else {
      result.version.ok = true;
    }
  } else if (repoVersionCheck) {
    const pkgVer = repoExpectedEntry?.packageVersion;
    const recVer = repoExpectedEntry?.recommendedVersion;
    let versionOk = true;
    if (!isValidSemver(pkgVer)) {
      versionOk = false;
      result.errors.push(`Invalid repo package.json version (${repoExpectedEntry?.packageFile}): ${JSON.stringify(pkgVer)}`);
    }
    if (!isValidSemver(recVer)) {
      versionOk = false;
      result.errors.push(
        `Invalid repo RECOMMENDED_ADAPTER_VERSIONS (${repoExpectedEntry?.recommendedFile}): ${JSON.stringify(recVer)}`,
      );
    }
    if (isValidSemver(pkgVer) && isValidSemver(recVer) && pkgVer !== recVer) {
      versionOk = false;
      result.errors.push(
        `Repo version drift: ${repoExpectedEntry.packageFile}=${pkgVer} vs ${repoExpectedEntry.recommendedFile} RECOMMENDED_ADAPTER_VERSIONS=${recVer}`,
      );
    }
    if (isValidSemver(pkgVer) && actualVersion !== pkgVer) {
      versionOk = false;
      result.errors.push(
        `Version mismatch against ${repoExpectedEntry.packageFile}: expected ${pkgVer}, got ${actualVersion}`,
      );
    }
    if (isValidSemver(recVer) && actualVersion !== recVer) {
      versionOk = false;
      result.errors.push(
        `Version mismatch against ${repoExpectedEntry.recommendedFile} RECOMMENDED_ADAPTER_VERSIONS: expected ${recVer}, got ${actualVersion}`,
      );
    }
    result.version.expected = pkgVer === recVer ? pkgVer : `${pkgVer} / ${recVer}`;
    result.version.ok = versionOk;
  } else {
    result.version.ok = true;
  }

  // minShellVersion verification
  const hasMinShell = Object.hasOwn(manifest, 'minShellVersion') && manifest.minShellVersion !== undefined;
  if (hasMinShell || adapter === 'dsh-plugin') {
    const minShellCheck = {
      actual: typeof manifest.minShellVersion === 'string' ? manifest.minShellVersion : null,
      expected: expectedMinShellOverride || (adapter === 'dsh-plugin' && repoVersionCheck ? repoExpectedEntry?.minShellVersion ?? null : null),
      source: expectedMinShellOverride ? 'cli' : (adapter === 'dsh-plugin' && repoVersionCheck ? 'repo' : 'none'),
      ok: false,
    };
    if (!hasMinShell) {
      result.errors.push('Missing required manifest field: minShellVersion');
    } else if (!isValidSemver(manifest.minShellVersion)) {
      result.errors.push(`Invalid minShellVersion: ${JSON.stringify(manifest.minShellVersion)}`);
    } else {
      let minOk = true;
      if (actualVersionValid && compareSemver(manifest.minShellVersion, actualVersion) > 0) {
        minOk = false;
        result.errors.push(
          `Invalid minShellVersion: ${manifest.minShellVersion} exceeds manifest version ${actualVersion}`,
        );
      }
      if (expectedMinShellOverride) {
        if (!isValidSemver(expectedMinShellOverride)) {
          minOk = false;
          result.errors.push(`Invalid expected minShellVersion override: ${JSON.stringify(expectedMinShellOverride)}`);
        } else if (manifest.minShellVersion !== expectedMinShellOverride) {
          minOk = false;
          result.errors.push(
            `minShellVersion mismatch: expected ${expectedMinShellOverride} (override), got ${manifest.minShellVersion}`,
          );
        }
      } else if (adapter === 'dsh-plugin' && repoVersionCheck) {
        const repoMin = repoExpectedEntry?.minShellVersion;
        if (!isValidSemver(repoMin)) {
          minOk = false;
          result.errors.push(`Invalid repo dsh.minShellVersion (${repoExpectedEntry?.packageFile}): ${JSON.stringify(repoMin)}`);
        } else if (manifest.minShellVersion !== repoMin) {
          minOk = false;
          result.errors.push(
            `minShellVersion mismatch against ${repoExpectedEntry.packageFile}: expected ${repoMin}, got ${manifest.minShellVersion}`,
          );
        }
      }
      minShellCheck.ok = minOk;
    }
    result.minShellVersion = minShellCheck;
  }

  // Collect all declared artifact references
  const artifactSpecs = [];
  const declaredBundleFields = BUNDLE_REF_FIELDS.filter(
    (field) => Object.hasOwn(manifest, field) && manifest[field] !== undefined,
  );
  if (declaredBundleFields.length === 0) {
    result.errors.push(`Missing required bundle artifact reference (${BUNDLE_REF_FIELDS.join('/')})`);
  } else {
    for (const field of declaredBundleFields) {
      const usesBytesField = adapter === 'stackchan-gateway' && manifest.sizeBytes === undefined && manifest.bytes !== undefined;
      artifactSpecs.push({
        kind: 'bundle',
        field,
        declaredPath: manifest[field],
        declaredSizeBytes: usesBytesField ? manifest.bytes : manifest.sizeBytes,
        declaredSha256: manifest.sha256,
        sizeField: usesBytesField ? 'bytes' : 'sizeBytes',
        shaField: 'sha256',
        checkUncompressed: true,
        declaredUncompressedSizeBytes: Object.hasOwn(manifest, 'uncompressedSizeBytes') ? manifest.uncompressedSizeBytes : undefined,
        declaredUncompressedSha256: Object.hasOwn(manifest, 'uncompressedSha256') ? manifest.uncompressedSha256 : undefined,
      });
    }
  }

  const declaredShellSpecs = SHELL_REF_SPECS.filter(
    ({ field }) => Object.hasOwn(manifest, field) && manifest[field] !== undefined,
  );
  const hasShellMeta = (Object.hasOwn(manifest, 'shellTarballSizeBytes') && manifest.shellTarballSizeBytes !== undefined)
    || (Object.hasOwn(manifest, 'shellTarballSha256') && manifest.shellTarballSha256 !== undefined);
  if (declaredShellSpecs.length > 0 || hasShellMeta) {
    if (declaredShellSpecs.length === 0) {
      result.errors.push('Shell tarball checksum/size declared without shellTarballPath or shellLatestTarballPath');
    } else {
      for (const { field, kind } of declaredShellSpecs) {
        artifactSpecs.push({
          kind,
          field,
          declaredPath: manifest[field],
          declaredSizeBytes: manifest.shellTarballSizeBytes,
          declaredSha256: manifest.shellTarballSha256,
          sizeField: 'shellTarballSizeBytes',
          shaField: 'shellTarballSha256',
          checkUncompressed: false,
        });
      }
    }
  }

  for (const spec of artifactSpecs) {
    const artifactResult = await verifyArtifact({
      spec,
      adapter,
      mode,
      manifestTarget: result.manifestTarget,
      localDir,
      realLocalDir,
      fetchImpl,
      timeoutMs,
      maxRedirects,
    });
    result.artifacts.push(artifactResult);
  }

  result.ok = result.errors.length === 0
    && result.artifacts.length > 0
    && result.artifacts.every((artifact) => artifact.ok);
  return result;
}

export async function verifyReleaseManifests({
  hubUrl = '',
  localDir = '',
  adapters = SUPPORTED_ADAPTERS,
  expectCopilotVersion = '',
  expectDshVersion = '',
  expectDshMinShellVersion = '',
  skipRepoVersionCheck = false,
  publicKeys = null,
  requireSignature = false,
  minSeq = 0,
  env = process.env,
  repoRoot = DEFAULT_REPO_ROOT,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
} = {}) {
  const hasHub = Boolean(String(hubUrl || '').trim());
  const hasLocal = Boolean(String(localDir || '').trim());
  if (hasHub && hasLocal) {
    throw new Error('Specify either hubUrl (--hub) or localDir (--local-dir), not both.');
  }
  if (!hasHub && !hasLocal) {
    throw new Error('Either --hub <https://...> (or HUB_URL) or --local-dir <dir> is required.');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`timeoutMs must be a positive integer (got ${timeoutMs}).`);
  }
  if (!Number.isSafeInteger(maxRedirects) || maxRedirects < 0) {
    throw new Error(`maxRedirects must be a non-negative integer (got ${maxRedirects}).`);
  }
  if (!Number.isSafeInteger(minSeq) || minSeq < 0) {
    throw new Error(`minSeq must be a non-negative integer (got ${minSeq}).`);
  }
  const trustedKeys = resolveTrustedPublicKeys({ extraKeys: publicKeys, env });

  const adapterList = [];
  const seenAdapters = new Set();
  for (const raw of adapters) {
    const name = String(raw || '').trim();
    if (!name) continue;
    if (!ALL_SUPPORTED_ADAPTERS.includes(name)) {
      throw new Error(`Unsupported adapter "${name}". Expected one of: ${ALL_SUPPORTED_ADAPTERS.join(', ')}.`);
    }
    if (!seenAdapters.has(name)) {
      seenAdapters.add(name);
      adapterList.push(name);
    }
  }
  if (adapterList.length === 0) {
    throw new Error(`At least one adapter must be specified (${ALL_SUPPORTED_ADAPTERS.join(', ')}).`);
  }

  const mode = hasLocal ? 'local' : 'remote';
  let hubBaseUrl = '';
  let resolvedLocalDir = '';
  let realLocalDir = '';

  if (mode === 'remote') {
    if (typeof fetchImpl !== 'function') {
      throw new Error('Remote verification requires a fetch implementation.');
    }
    hubBaseUrl = normalizeHubBaseUrl(hubUrl);
  } else {
    resolvedLocalDir = path.resolve(localDir);
    if (!fs.existsSync(resolvedLocalDir) || !fs.statSync(resolvedLocalDir).isDirectory()) {
      throw new Error(`Local release directory does not exist or is not a directory: ${resolvedLocalDir}`);
    }
    realLocalDir = fs.realpathSync(resolvedLocalDir);
  }

  const repoVersionCheck = !skipRepoVersionCheck;
  const repoCheckAdapters = repoVersionCheck
    ? adapterList.filter((adapter) => {
      if (adapter === 'copilot-worker') return !expectCopilotVersion;
      if (adapter === 'dsh-plugin') return !expectDshVersion || !expectDshMinShellVersion;
      return true;
    })
    : [];
  const repoExpected = repoCheckAdapters.length > 0
    ? readRepoExpectedVersions(repoRoot, { adapters: repoCheckAdapters })
    : null;

  const adapterResults = [];
  for (const adapter of adapterList) {
    const expectedVersionOverride = adapter === 'copilot-worker'
      ? String(expectCopilotVersion || '').trim()
      : (adapter === 'dsh-plugin' ? String(expectDshVersion || '').trim() : '');
    const expectedMinShellOverride = adapter === 'dsh-plugin'
      ? String(expectDshMinShellVersion || '').trim()
      : '';
    const entry = await verifySingleAdapter({
      adapter,
      mode,
      hubBaseUrl,
      localDir: resolvedLocalDir,
      realLocalDir,
      expectedVersionOverride,
      expectedMinShellOverride,
      repoVersionCheck,
      repoExpectedEntry: repoExpected?.[adapter] ?? null,
      trustedKeys,
      requireSignature: Boolean(requireSignature),
      minSeq,
      fetchImpl,
      timeoutMs,
      maxRedirects,
    });
    adapterResults.push(entry);
  }

  const artifactsAll = adapterResults.flatMap((entry) => entry.artifacts);
  const errorsTotal = adapterResults.reduce(
    (sum, entry) => sum + entry.errors.length + entry.artifacts.reduce((aSum, a) => aSum + a.errors.length, 0),
    0,
  );
  const summary = {
    adaptersTotal: adapterResults.length,
    adaptersPassed: adapterResults.filter((entry) => entry.ok).length,
    adaptersFailed: adapterResults.filter((entry) => !entry.ok).length,
    artifactsTotal: artifactsAll.length,
    artifactsPassed: artifactsAll.filter((artifact) => artifact.ok).length,
    artifactsFailed: artifactsAll.filter((artifact) => !artifact.ok).length,
    errorsTotal,
  };

  return {
    ok: summary.adaptersFailed === 0 && summary.errorsTotal === 0,
    mode,
    target: mode === 'remote' ? hubBaseUrl : resolvedLocalDir,
    checkedAt: new Date().toISOString(),
    repoVersionCheck,
    summary,
    adapters: adapterResults,
  };
}

export function formatHumanReport(report) {
  const lines = [];
  lines.push(
    `Release Manifest Verification: ${report.ok ? 'PASS' : 'FAIL'} (mode=${report.mode}, target=${report.target})`,
  );
  for (const entry of report.adapters) {
    const tag = entry.ok ? 'PASS' : 'FAIL';
    const verText = entry.version.actual ? `v${entry.version.actual}` : 'v<unknown>';
    const meta = [];
    if (entry.version.expected) meta.push(`expected ${entry.version.expected} [${entry.version.source}]`);
    if (entry.minShellVersion) {
      meta.push(`minShellVersion=${entry.minShellVersion.actual ?? '<missing>'}`);
    }
    const suffix = meta.length ? ` (${meta.join(', ')})` : '';
    lines.push(`[${tag}] ${entry.adapter} ${verText}${suffix}`);
    for (const err of entry.errors) {
      lines.push(`  * ${err}`);
    }
    for (const artifact of entry.artifacts) {
      const aTag = artifact.ok ? 'PASS' : 'FAIL';
      const detail = artifact.ok
        ? ` (${artifact.actualSizeBytes} bytes, sha256=${String(artifact.actualSha256 || '').slice(0, 12)})`
        : '';
      lines.push(`  - [${aTag}] ${artifact.kind} (${artifact.field}): ${artifact.declaredPath}${detail}`);
      for (const err of artifact.errors) {
        lines.push(`      * ${err}`);
      }
    }
  }
  const { summary } = report;
  lines.push(
    `Summary: ${summary.adaptersPassed}/${summary.adaptersTotal} adapters passed, `
    + `${summary.artifactsPassed}/${summary.artifactsTotal} artifacts passed, `
    + `${summary.errorsTotal} error(s).`,
  );
  return `${lines.join('\n')}\n`;
}

export function parseCliArgs(argv, env = process.env) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      hub: { type: 'string' },
      'local-dir': { type: 'string' },
      adapters: { type: 'string' },
      'expect-copilot-version': { type: 'string' },
      'expect-dsh-version': { type: 'string' },
      'expect-dsh-min-shell-version': { type: 'string' },
      'skip-repo-version-check': { type: 'boolean', default: false },
      'public-key': { type: 'string', multiple: true },
      'require-signature': { type: 'boolean', default: false },
      'min-seq': { type: 'string' },
      'repo-root': { type: 'string' },
      'timeout-ms': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (positionals.length > 0) {
    throw new Error(`Unexpected positional arguments: ${positionals.join(' ')}`);
  }

  const cliHub = values.hub !== undefined ? String(values.hub).trim() : '';
  const cliLocalDir = values['local-dir'] !== undefined ? String(values['local-dir']).trim() : '';
  if (values.hub !== undefined && !cliHub) {
    throw new Error('--hub requires a non-empty HTTPS URL.');
  }
  if (values['local-dir'] !== undefined && !cliLocalDir) {
    throw new Error('--local-dir requires a non-empty directory path.');
  }
  if (cliHub && cliLocalDir) {
    throw new Error('Cannot pass both --hub and --local-dir.');
  }
  const hubUrl = cliLocalDir ? '' : (cliHub || String(env.HUB_URL || '').trim());

  const adapters = values.adapters !== undefined
    ? String(values.adapters).split(',').map((part) => part.trim()).filter(Boolean)
    : [...SUPPORTED_ADAPTERS];

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (values['timeout-ms'] !== undefined) {
    const parsed = Number(values['timeout-ms']);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error(`--timeout-ms must be a positive integer (got ${values['timeout-ms']}).`);
    }
    timeoutMs = parsed;
  }

  let minSeq = 0;
  if (values['min-seq'] !== undefined) {
    const parsedSeq = Number(values['min-seq']);
    if (!Number.isSafeInteger(parsedSeq) || parsedSeq < 0) {
      throw new Error(`--min-seq must be a non-negative integer (got ${values['min-seq']}).`);
    }
    minSeq = parsedSeq;
  }

  return {
    help: Boolean(values.help),
    json: Boolean(values.json),
    options: {
      hubUrl,
      localDir: cliLocalDir,
      adapters,
      expectCopilotVersion: values['expect-copilot-version'] || '',
      expectDshVersion: values['expect-dsh-version'] || '',
      expectDshMinShellVersion: values['expect-dsh-min-shell-version'] || '',
      skipRepoVersionCheck: Boolean(values['skip-repo-version-check']),
      publicKeys: values['public-key'] || null,
      requireSignature: Boolean(values['require-signature']),
      minSeq,
      env,
      repoRoot: values['repo-root'] ? path.resolve(values['repo-root']) : DEFAULT_REPO_ROOT,
      timeoutMs,
    },
  };
}

function usageText() {
  return [
    'Usage: node scripts/verify-release-manifest.mjs [options]',
    '',
    'Independently verify adapter release manifests and artifact integrity (fail-closed).',
    '',
    'Modes (choose one):',
    '  --hub <https://...>                 Verify remote deployed hub (defaults to HUB_URL env)',
    '  --local-dir <dir>                   Verify staged release directory (e.g. web/releases)',
    '',
    'Options:',
    '  --adapters <list>                   Comma-separated adapters (default: copilot-worker,dsh-plugin)',
    '  --expect-copilot-version <semver>   Expected copilot-worker version override',
    '  --expect-dsh-version <semver>       Expected dsh-plugin version override',
    '  --expect-dsh-min-shell-version <v>  Expected dsh-plugin minShellVersion override',
    '  --skip-repo-version-check           Skip checking versions against repo package.json & RECOMMENDED_ADAPTER_VERSIONS',
    '  --repo-root <dir>                   Override repository root for repo version lookup',
    '  --timeout-ms <ms>                   HTTP timeout per request in milliseconds (default: 30000)',
    '  --json                              Emit machine-readable JSON output',
    '  -h, --help                          Show this help message',
    '',
  ].join('\n');
}

export async function runCli(
  argv = process.argv.slice(2),
  { env = process.env, stdout = process.stdout, stderr = process.stderr, fetchImpl = globalThis.fetch } = {},
) {
  const wantsJson = argv.includes('--json');
  let parsed;
  try {
    parsed = parseCliArgs(argv, env);
  } catch (error) {
    if (wantsJson) {
      stdout.write(`${JSON.stringify({ ok: false, error: error.message }, null, 2)}\n`);
    } else {
      stderr.write(`[verify-release-manifest] ${error.message}\n`);
    }
    return 1;
  }

  if (parsed.help) {
    stdout.write(usageText());
    return 0;
  }

  try {
    const report = await verifyReleaseManifests({ ...parsed.options, fetchImpl });
    if (parsed.json) {
      stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      stdout.write(formatHumanReport(report));
    }
    return report.ok ? 0 : 1;
  } catch (error) {
    if (parsed.json) {
      stdout.write(`${JSON.stringify({ ok: false, error: error.message }, null, 2)}\n`);
    } else {
      stderr.write(`[verify-release-manifest] ${error.message}\n`);
    }
    return 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  process.exitCode = await runCli(process.argv.slice(2));
}
