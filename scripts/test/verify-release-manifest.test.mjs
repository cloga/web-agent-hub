import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { buildCopilotWorkerRelease } from '../../adapters/copilot-worker/scripts/build-release.mjs';
import {
  MANIFEST_FORMATS,
  formatHumanReport,
  readRepoExpectedVersions,
  runCli,
  verifyReleaseManifests,
} from '../verify-release-manifest.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'verify-release-manifest.mjs');

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function makeTempDir(t, prefix = 'wah-release-verify-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeGzippedBundle(payloadObj) {
  const raw = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const bytes = zlib.gzipSync(raw, { level: 9 });
  return {
    bytes,
    sha256: sha256Hex(bytes),
    sizeBytes: bytes.length,
    uncompressedSha256: sha256Hex(raw),
    uncompressedSizeBytes: raw.length,
  };
}

function writeDshSyntheticStage(stageDir, { version, minShellVersion, upperHex = false, includeShell = true } = {}) {
  const dshDir = path.join(stageDir, 'dsh-plugin');
  fs.mkdirSync(dshDir, { recursive: true });
  const bundle = makeGzippedBundle({
    format: 'web-agent-hub-dsh-plugin-bundle-v1',
    version,
    minShellVersion,
    entry: 'adapters/dsh-plugin/src/runtime.mjs',
    files: { 'adapters/dsh-plugin/src/runtime.mjs': 'export const ok = true;\n' },
  });
  fs.writeFileSync(path.join(dshDir, 'bundle.bin'), bundle.bytes);

  const manifest = {
    format: MANIFEST_FORMATS['dsh-plugin'],
    version,
    minShellVersion,
    entry: 'adapters/dsh-plugin/src/runtime.mjs',
    sha256: upperHex ? bundle.sha256.toUpperCase() : bundle.sha256,
    uncompressedSha256: upperHex ? bundle.uncompressedSha256.toUpperCase() : bundle.uncompressedSha256,
    sizeBytes: bundle.sizeBytes,
    uncompressedSizeBytes: bundle.uncompressedSizeBytes,
    commit: 'abc123def456',
    bundlePath: '/releases/dsh-plugin/bundle.bin',
    builtAt: '2026-12-28T00:00:00.000Z',
  };

  let shellBytes = null;
  if (includeShell) {
    shellBytes = Buffer.from(`synthetic-dsh-shell-tarball-${version}`, 'utf8');
    const shellSha = sha256Hex(shellBytes);
    const tgzName = `dsh-web-agent-hub-${version}.tgz`;
    fs.writeFileSync(path.join(dshDir, tgzName), shellBytes);
    fs.writeFileSync(path.join(dshDir, 'dsh-web-agent-hub-latest.tgz'), shellBytes);
    manifest.shellTarballPath = `/releases/dsh-plugin/${tgzName}`;
    manifest.shellLatestTarballPath = '/releases/dsh-plugin/dsh-web-agent-hub-latest.tgz';
    manifest.shellTarballSha256 = upperHex ? shellSha.toUpperCase() : shellSha;
    manifest.shellTarballSizeBytes = shellBytes.length;
  }

  fs.writeFileSync(path.join(dshDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { manifest, bundleBytes: bundle.bytes, shellBytes };
}

function createRemoteFixture(repoExpected) {
  const copilotVer = repoExpected['copilot-worker'].packageVersion;
  const dshVer = repoExpected['dsh-plugin'].packageVersion;
  const dshMinShell = repoExpected['dsh-plugin'].minShellVersion;

  const copilotBundle = makeGzippedBundle({
    format: 'web-agent-hub-copilot-worker-bundle-v1',
    version: copilotVer,
    entry: 'adapters/copilot-worker/src/index.mjs',
    files: { 'adapters/copilot-worker/src/index.mjs': 'export const worker = true;\n' },
  });
  const dshBundle = makeGzippedBundle({
    format: 'web-agent-hub-dsh-plugin-bundle-v1',
    version: dshVer,
    minShellVersion: dshMinShell,
    entry: 'adapters/dsh-plugin/src/runtime.mjs',
    files: { 'adapters/dsh-plugin/src/runtime.mjs': 'export const dsh = true;\n' },
  });
  const shellBytes = Buffer.from(`remote-shell-tarball-${dshVer}`, 'utf8');
  const shellSha = sha256Hex(shellBytes);
  const tgzName = `dsh-web-agent-hub-${dshVer}.tgz`;

  const copilotManifest = {
    format: MANIFEST_FORMATS['copilot-worker'],
    version: copilotVer,
    entry: 'adapters/copilot-worker/src/index.mjs',
    supervisorEntry: 'adapters/copilot-worker/src/supervisor.mjs',
    sha256: copilotBundle.sha256,
    uncompressedSha256: copilotBundle.uncompressedSha256,
    sizeBytes: copilotBundle.sizeBytes,
    uncompressedSizeBytes: copilotBundle.uncompressedSizeBytes,
    bundlePath: '/releases/copilot-worker/bundle.bin',
    builtAt: '2026-12-28T00:00:00.000Z',
  };

  const dshManifest = {
    format: MANIFEST_FORMATS['dsh-plugin'],
    version: dshVer,
    minShellVersion: dshMinShell,
    entry: 'adapters/dsh-plugin/src/runtime.mjs',
    sha256: dshBundle.sha256,
    uncompressedSha256: dshBundle.uncompressedSha256,
    sizeBytes: dshBundle.sizeBytes,
    uncompressedSizeBytes: dshBundle.uncompressedSizeBytes,
    bundlePath: '/releases/dsh-plugin/bundle.bin',
    shellTarballPath: `/releases/dsh-plugin/${tgzName}`,
    shellLatestTarballPath: '/releases/dsh-plugin/dsh-web-agent-hub-latest.tgz',
    shellTarballSha256: shellSha,
    shellTarballSizeBytes: shellBytes.length,
    builtAt: '2026-12-28T00:00:00.000Z',
  };

  const origin = 'https://hub.example.test';
  const routes = new Map([
    [`${origin}/releases/copilot-worker/manifest.json`, () => new Response(JSON.stringify(copilotManifest), { status: 200 })],
    [`${origin}/releases/copilot-worker/bundle.bin`, () => new Response(copilotBundle.bytes, { status: 200 })],
    [`${origin}/releases/dsh-plugin/manifest.json`, () => new Response(JSON.stringify(dshManifest), { status: 200 })],
    [`${origin}/releases/dsh-plugin/bundle.bin`, () => new Response(dshBundle.bytes, { status: 200 })],
    [`${origin}/releases/dsh-plugin/${tgzName}`, () => new Response(shellBytes, { status: 200 })],
    [`${origin}/releases/dsh-plugin/dsh-web-agent-hub-latest.tgz`, () => new Response(shellBytes, { status: 200 })],
  ]);

  const fetchImpl = async (url, init) => {
    assert.equal(init?.redirect, 'manual');
    assert.ok(init?.signal instanceof AbortSignal);
    const handler = routes.get(url);
    return handler ? handler(url, init) : new Response('Not Found', { status: 404 });
  };

  return { origin, routes, fetchImpl, copilotManifest, dshManifest, copilotBundle, dshBundle, shellBytes, tgzName };
}

test('passes local-dir verification with real built copilot-worker release and synthetic valid dsh-plugin stage', async (t) => {
  const stageDir = makeTempDir(t);
  const expected = readRepoExpectedVersions(REPO_ROOT);

  // Build real copilot-worker release into <stageDir>/copilot-worker
  buildCopilotWorkerRelease({
    repoRoot: REPO_ROOT,
    outDir: path.join(stageDir, 'copilot-worker'),
    commit: 'deadbeef1234',
    builtAt: '2026-12-28T00:00:00.000Z',
  });

  // Synthetic valid dsh-plugin release (also exercises uppercase SHA-256 hex matching)
  writeDshSyntheticStage(stageDir, {
    version: expected['dsh-plugin'].packageVersion,
    minShellVersion: expected['dsh-plugin'].minShellVersion,
    upperHex: true,
    includeShell: true,
  });

  const report = await verifyReleaseManifests({
    localDir: stageDir,
    repoRoot: REPO_ROOT,
  });

  assert.equal(report.ok, true, formatHumanReport(report));
  assert.equal(report.mode, 'local');
  assert.equal(report.summary.adaptersTotal, 2);
  assert.equal(report.summary.adaptersPassed, 2);
  assert.equal(report.summary.adaptersFailed, 0);
  assert.equal(report.summary.artifactsTotal, 4);
  assert.equal(report.summary.artifactsPassed, 4);
  assert.equal(report.summary.errorsTotal, 0);

  const copilot = report.adapters.find((a) => a.adapter === 'copilot-worker');
  const dsh = report.adapters.find((a) => a.adapter === 'dsh-plugin');
  assert.equal(copilot.version.actual, expected['copilot-worker'].packageVersion);
  assert.equal(copilot.artifacts[0].uncompressed.ok, true);
  assert.equal(dsh.minShellVersion.actual, expected['dsh-plugin'].minShellVersion);
  assert.equal(dsh.artifacts.length, 3);
  assert.deepEqual(dsh.artifacts.map((a) => a.kind), ['bundle', 'shell-tarball', 'shell-latest-tarball']);

  // Also passes when dsh-plugin manifest references only the business bundle (no shell tarball fields)
  const bundleOnlyStage = makeTempDir(t, 'wah-dsh-bundle-only-');
  writeDshSyntheticStage(bundleOnlyStage, {
    version: expected['dsh-plugin'].packageVersion,
    minShellVersion: expected['dsh-plugin'].minShellVersion,
    includeShell: false,
  });
  const bundleOnlyReport = await verifyReleaseManifests({
    localDir: bundleOnlyStage,
    adapters: ['dsh-plugin'],
    repoRoot: REPO_ROOT,
  });
  assert.equal(bundleOnlyReport.ok, true, formatHumanReport(bundleOnlyReport));
  assert.equal(bundleOnlyReport.adapters[0].artifacts.length, 1);
  assert.equal(bundleOnlyReport.adapters[0].artifacts[0].kind, 'bundle');
});

test('passes mocked remote HTTP verification including valid HTTPS redirects and bundleUrl/url aliases', async () => {
  const expected = readRepoExpectedVersions(REPO_ROOT);
  const fx = createRemoteFixture(expected);

  // Follow a legitimate HTTPS 302 redirect on copilot bundle, and use bundleUrl alias.
  fx.copilotManifest.bundleUrl = `${fx.origin}/releases/copilot-worker/bundle-redirect.bin`;
  delete fx.copilotManifest.bundlePath;
  fx.routes.set(
    `${fx.origin}/releases/copilot-worker/manifest.json`,
    () => new Response(JSON.stringify(fx.copilotManifest), { status: 200 }),
  );
  fx.routes.set(
    `${fx.origin}/releases/copilot-worker/bundle-redirect.bin`,
    () => new Response(null, { status: 302, headers: { location: '/releases/copilot-worker/bundle.bin' } }),
  );

  const report = await verifyReleaseManifests({
    hubUrl: `${fx.origin}/`,
    repoRoot: REPO_ROOT,
    fetchImpl: fx.fetchImpl,
  });

  assert.equal(report.ok, true, formatHumanReport(report));
  assert.equal(report.mode, 'remote');
  assert.equal(report.target, fx.origin);
  assert.equal(report.summary.adaptersPassed, 2);
  assert.equal(report.summary.artifactsPassed, 4);
  const copilotBundleResult = report.adapters[0].artifacts[0];
  assert.equal(copilotBundleResult.field, 'bundleUrl');
  assert.equal(copilotBundleResult.resolvedTarget, `${fx.origin}/releases/copilot-worker/bundle.bin`);
});

test('fails closed on version mismatch against repo RECOMMENDED_ADAPTER_VERSIONS and repo drift', async (t) => {
  const expected = readRepoExpectedVersions(REPO_ROOT);
  const fx = createRemoteFixture(expected);

  // 1) Manifest version lags behind repo RECOMMENDED_ADAPTER_VERSIONS
  const staleManifest = { ...fx.copilotManifest, version: '0.1.0' };
  fx.routes.set(
    `${fx.origin}/releases/copilot-worker/manifest.json`,
    () => new Response(JSON.stringify(staleManifest), { status: 200 }),
  );
  const staleReport = await verifyReleaseManifests({
    hubUrl: fx.origin,
    adapters: ['copilot-worker'],
    repoRoot: REPO_ROOT,
    fetchImpl: fx.fetchImpl,
  });
  assert.equal(staleReport.ok, false);
  assert.match(staleReport.adapters[0].errors.join('\n'), /RECOMMENDED_ADAPTER_VERSIONS/);
  assert.match(staleReport.adapters[0].errors.join('\n'), /0\.1\.0/);

  // 2) Synthetic repo where package.json matches manifest but RECOMMENDED_ADAPTER_VERSIONS disagrees
  const fakeRepo = makeTempDir(t, 'wah-fake-repo-');
  const writeRepoFile = (rel, content) => {
    const full = path.join(fakeRepo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  };
  writeRepoFile('adapters/copilot-worker/package.json', JSON.stringify({ version: '1.2.3' }));
  writeRepoFile('adapters/dsh-plugin/package.json', JSON.stringify({ version: '2.3.4', dsh: { minShellVersion: '2.0.0' } }));
  writeRepoFile(
    'api/src/lib/hostUpdates.js',
    "const RECOMMENDED_ADAPTER_VERSIONS = Object.freeze({ dsh: '2.3.4', 'copilot-cli': '1.2.9' });\n",
  );
  const driftManifest = { ...fx.copilotManifest, version: '1.2.3' };
  fx.routes.set(
    `${fx.origin}/releases/copilot-worker/manifest.json`,
    () => new Response(JSON.stringify(driftManifest), { status: 200 }),
  );
  const driftReport = await verifyReleaseManifests({
    hubUrl: fx.origin,
    adapters: ['copilot-worker'],
    repoRoot: fakeRepo,
    fetchImpl: fx.fetchImpl,
  });
  assert.equal(driftReport.ok, false);
  assert.match(driftReport.adapters[0].errors.join('\n'), /Repo version drift/);

  // 3) Explicit --expect-copilot-version override and --skip-repo-version-check
  const overridePass = await verifyReleaseManifests({
    hubUrl: fx.origin,
    adapters: ['copilot-worker'],
    expectCopilotVersion: '1.2.3',
    repoRoot: fakeRepo,
    fetchImpl: fx.fetchImpl,
  });
  assert.equal(overridePass.ok, true);

  const skipPass = await verifyReleaseManifests({
    hubUrl: fx.origin,
    adapters: ['copilot-worker'],
    skipRepoVersionCheck: true,
    repoRoot: fakeRepo,
    fetchImpl: fx.fetchImpl,
  });
  assert.equal(skipPass.ok, true);

  // 4) dsh-plugin minShellVersion mismatch against repo adapters/dsh-plugin/package.json
  const badMinShellManifest = { ...fx.dshManifest, minShellVersion: '0.0.1' };
  fx.routes.set(
    `${fx.origin}/releases/dsh-plugin/manifest.json`,
    () => new Response(JSON.stringify(badMinShellManifest), { status: 200 }),
  );
  const minShellReport = await verifyReleaseManifests({
    hubUrl: fx.origin,
    adapters: ['dsh-plugin'],
    repoRoot: REPO_ROOT,
    fetchImpl: fx.fetchImpl,
  });
  assert.equal(minShellReport.ok, false);
  assert.match(minShellReport.adapters[0].errors.join('\n'), /minShellVersion mismatch/);
});

test('fails closed on HTTP 404/500, non-200 status, non-HTTPS redirects, and fetch errors', async () => {
  const expected = readRepoExpectedVersions(REPO_ROOT);

  // Artifact HTTP 404
  {
    const fx = createRemoteFixture(expected);
    fx.routes.set(`${fx.origin}/releases/copilot-worker/bundle.bin`, () => new Response('Missing', { status: 404 }));
    const report = await verifyReleaseManifests({
      hubUrl: fx.origin,
      adapters: ['copilot-worker'],
      repoRoot: REPO_ROOT,
      fetchImpl: fx.fetchImpl,
    });
    assert.equal(report.ok, false);
    assert.match(report.adapters[0].artifacts[0].errors[0], /Expected HTTP 200.*got HTTP 404/);
  }

  // Artifact HTTP 500
  {
    const fx = createRemoteFixture(expected);
    fx.routes.set(`${fx.origin}/releases/dsh-plugin/${fx.tgzName}`, () => new Response('Boom', { status: 500 }));
    const report = await verifyReleaseManifests({
      hubUrl: fx.origin,
      adapters: ['dsh-plugin'],
      repoRoot: REPO_ROOT,
      fetchImpl: fx.fetchImpl,
    });
    assert.equal(report.ok, false);
    const shellArtifact = report.adapters[0].artifacts.find((a) => a.field === 'shellTarballPath');
    assert.equal(shellArtifact.ok, false);
    assert.match(shellArtifact.errors[0], /Expected HTTP 200.*got HTTP 500/);
  }

  // Non-200 success code (204) rejected
  {
    const fx = createRemoteFixture(expected);
    fx.routes.set(`${fx.origin}/releases/copilot-worker/bundle.bin`, () => new Response(null, { status: 204 }));
    const report = await verifyReleaseManifests({
      hubUrl: fx.origin,
      adapters: ['copilot-worker'],
      repoRoot: REPO_ROOT,
      fetchImpl: fx.fetchImpl,
    });
    assert.equal(report.ok, false);
    assert.match(report.adapters[0].artifacts[0].errors[0], /Expected HTTP 200.*got HTTP 204/);
  }

  // Redirect to non-HTTPS URL rejected
  {
    const fx = createRemoteFixture(expected);
    fx.routes.set(
      `${fx.origin}/releases/copilot-worker/bundle.bin`,
      () => new Response(null, { status: 302, headers: { location: 'http://insecure.example.test/bundle.bin' } }),
    );
    const report = await verifyReleaseManifests({
      hubUrl: fx.origin,
      adapters: ['copilot-worker'],
      repoRoot: REPO_ROOT,
      fetchImpl: fx.fetchImpl,
    });
    assert.equal(report.ok, false);
    assert.match(report.adapters[0].artifacts[0].errors[0], /non-HTTPS/i);
  }

  // Non-HTTPS hubUrl rejected upfront
  await assert.rejects(
    verifyReleaseManifests({ hubUrl: 'http://hub.example.test', fetchImpl: async () => new Response() }),
    /must use https:\/\//,
  );

  // Request timeout enforced and reported cleanly (fail-closed)
  {
    const fx = createRemoteFixture(expected);
    fx.routes.set(`${fx.origin}/releases/copilot-worker/bundle.bin`, (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    }));
    const report = await verifyReleaseManifests({
      hubUrl: fx.origin,
      adapters: ['copilot-worker'],
      repoRoot: REPO_ROOT,
      timeoutMs: 25,
      fetchImpl: fx.fetchImpl,
    });
    assert.equal(report.ok, false);
    assert.match(report.adapters[0].artifacts[0].errors[0], /timed out after 25ms/);
  }
});

test('fails closed on byte-size mismatch, empty artifact, SHA-256 mismatch, and uncompressedSha256 mismatch', async () => {
  const expected = readRepoExpectedVersions(REPO_ROOT);

  // Byte-size mismatch (truncated bundle)
  {
    const fx = createRemoteFixture(expected);
    const truncated = fx.copilotBundle.bytes.subarray(0, fx.copilotBundle.bytes.length - 1);
    fx.routes.set(`${fx.origin}/releases/copilot-worker/bundle.bin`, () => new Response(truncated, { status: 200 }));
    const report = await verifyReleaseManifests({
      hubUrl: fx.origin,
      adapters: ['copilot-worker'],
      repoRoot: REPO_ROOT,
      fetchImpl: fx.fetchImpl,
    });
    assert.equal(report.ok, false);
    const errors = report.adapters[0].artifacts[0].errors.join('\n');
    assert.match(errors, /Size mismatch/);
    assert.match(errors, /SHA-256 mismatch/);
  }

  // Empty 0-byte artifact rejected
  {
    const fx = createRemoteFixture(expected);
    fx.routes.set(`${fx.origin}/releases/copilot-worker/bundle.bin`, () => new Response(Buffer.alloc(0), { status: 200 }));
    const report = await verifyReleaseManifests({
      hubUrl: fx.origin,
      adapters: ['copilot-worker'],
      repoRoot: REPO_ROOT,
      fetchImpl: fx.fetchImpl,
    });
    assert.equal(report.ok, false);
    assert.match(report.adapters[0].artifacts[0].errors.join('\n'), /empty \(0 bytes\)/);
  }

  // Exact byte-size match but SHA-256 mismatch (single flipped bit in shell latest tarball)
  {
    const fx = createRemoteFixture(expected);
    const tampered = Buffer.from(fx.shellBytes);
    tampered[0] ^= 0xff;
    fx.routes.set(
      `${fx.origin}/releases/dsh-plugin/dsh-web-agent-hub-latest.tgz`,
      () => new Response(tampered, { status: 200 }),
    );
    const report = await verifyReleaseManifests({
      hubUrl: fx.origin,
      adapters: ['dsh-plugin'],
      repoRoot: REPO_ROOT,
      fetchImpl: fx.fetchImpl,
    });
    assert.equal(report.ok, false);
    const latest = report.adapters[0].artifacts.find((a) => a.field === 'shellLatestTarballPath');
    assert.equal(latest.ok, false);
    assert.equal(latest.actualSizeBytes, latest.declaredSizeBytes);
    assert.match(latest.errors.join('\n'), /SHA-256 mismatch/);
    assert.doesNotMatch(latest.errors.join('\n'), /Size mismatch/);
  }

  // Outer bytes match sizeBytes/sha256, but declared uncompressedSha256 mismatches
  {
    const fx = createRemoteFixture(expected);
    const badUncompressed = { ...fx.copilotManifest, uncompressedSha256: '0'.repeat(64) };
    fx.routes.set(
      `${fx.origin}/releases/copilot-worker/manifest.json`,
      () => new Response(JSON.stringify(badUncompressed), { status: 200 }),
    );
    const report = await verifyReleaseManifests({
      hubUrl: fx.origin,
      adapters: ['copilot-worker'],
      repoRoot: REPO_ROOT,
      fetchImpl: fx.fetchImpl,
    });
    assert.equal(report.ok, false);
    assert.match(report.adapters[0].artifacts[0].errors.join('\n'), /Uncompressed SHA-256 mismatch/);
  }
});

test('fails closed on malformed JSON, missing required manifest fields, partial shell metadata, and path traversal', async (t) => {
  const expected = readRepoExpectedVersions(REPO_ROOT);

  // 1) Malformed JSON
  {
    const fx = createRemoteFixture(expected);
    fx.routes.set(`${fx.origin}/releases/copilot-worker/manifest.json`, () => new Response('{not-json', { status: 200 }));
    const report = await verifyReleaseManifests({
      hubUrl: fx.origin,
      adapters: ['copilot-worker'],
      repoRoot: REPO_ROOT,
      fetchImpl: fx.fetchImpl,
    });
    assert.equal(report.ok, false);
    assert.match(report.adapters[0].errors[0], /not valid JSON/);
  }

  // 2) JSON array root instead of object
  {
    const fx = createRemoteFixture(expected);
    fx.routes.set(`${fx.origin}/releases/copilot-worker/manifest.json`, () => new Response('[]', { status: 200 }));
    const report = await verifyReleaseManifests({
      hubUrl: fx.origin,
      adapters: ['copilot-worker'],
      repoRoot: REPO_ROOT,
      fetchImpl: fx.fetchImpl,
    });
    assert.equal(report.ok, false);
    assert.match(report.adapters[0].errors[0], /JSON object/);
  }

  // 3) Missing required fields (bundlePath, sizeBytes, sha256, minShellVersion)
  {
    const fx = createRemoteFixture(expected);
    fx.routes.set(
      `${fx.origin}/releases/dsh-plugin/manifest.json`,
      () => new Response(JSON.stringify({
        format: MANIFEST_FORMATS['dsh-plugin'],
        version: expected['dsh-plugin'].packageVersion,
      }), { status: 200 }),
    );
    const report = await verifyReleaseManifests({
      hubUrl: fx.origin,
      adapters: ['dsh-plugin'],
      repoRoot: REPO_ROOT,
      fetchImpl: fx.fetchImpl,
    });
    assert.equal(report.ok, false);
    const errs = report.adapters[0].errors.join('\n');
    assert.match(errs, /minShellVersion/);
    assert.match(errs, /Missing required bundle artifact reference/);
  }

  // 4) Partial shell metadata (shellTarballPath without shellTarballSha256/shellTarballSizeBytes)
  {
    const fx = createRemoteFixture(expected);
    const partial = { ...fx.dshManifest };
    delete partial.shellTarballSha256;
    delete partial.shellTarballSizeBytes;
    fx.routes.set(`${fx.origin}/releases/dsh-plugin/manifest.json`, () => new Response(JSON.stringify(partial), { status: 200 }));
    const report = await verifyReleaseManifests({
      hubUrl: fx.origin,
      adapters: ['dsh-plugin'],
      repoRoot: REPO_ROOT,
      fetchImpl: fx.fetchImpl,
    });
    assert.equal(report.ok, false);
    const shell = report.adapters[0].artifacts.find((a) => a.field === 'shellTarballPath');
    assert.equal(shell.ok, false);
    assert.match(shell.errors.join('\n'), /shellTarballSizeBytes/);
    assert.match(shell.errors.join('\n'), /shellTarballSha256/);
  }

  // 5) Path traversal rejected in local mode
  {
    const stageDir = makeTempDir(t, 'wah-traversal-');
    const copilotDir = path.join(stageDir, 'copilot-worker');
    fs.mkdirSync(copilotDir, { recursive: true });
    const secretFile = path.join(stageDir, '..', 'outside.bin');
    const payload = Buffer.from('not-allowed');
    fs.writeFileSync(path.join(copilotDir, 'manifest.json'), JSON.stringify({
      format: MANIFEST_FORMATS['copilot-worker'],
      version: expected['copilot-worker'].packageVersion,
      bundlePath: '../../outside.bin',
      sizeBytes: payload.length,
      sha256: sha256Hex(payload),
    }));
    assert.ok(secretFile);
    const report = await verifyReleaseManifests({
      localDir: stageDir,
      adapters: ['copilot-worker'],
      repoRoot: REPO_ROOT,
    });
    assert.equal(report.ok, false);
    assert.match(report.adapters[0].artifacts[0].errors[0], /traversal/i);
  }
});

test('CLI supports --json output, human output, HUB_URL env, and returns exact exit codes', async (t) => {
  const stageDir = makeTempDir(t, 'wah-cli-');
  const expected = readRepoExpectedVersions(REPO_ROOT);

  buildCopilotWorkerRelease({
    repoRoot: REPO_ROOT,
    outDir: path.join(stageDir, 'copilot-worker'),
    commit: '123456789abc',
    builtAt: '2026-12-28T00:00:00.000Z',
  });
  writeDshSyntheticStage(stageDir, {
    version: expected['dsh-plugin'].packageVersion,
    minShellVersion: expected['dsh-plugin'].minShellVersion,
    includeShell: true,
  });

  // Passing --json CLI invocation -> exit 0
  const passRun = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--local-dir', stageDir, '--json'],
    { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
  );
  assert.equal(passRun.status, 0, passRun.stderr);
  const passJson = JSON.parse(passRun.stdout);
  assert.equal(passJson.ok, true);
  assert.equal(passJson.mode, 'local');
  assert.equal(passJson.summary.adaptersPassed, 2);
  assert.equal(passJson.summary.artifactsPassed, 4);

  // Passing human-readable CLI invocation -> exit 0
  const humanRun = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--local-dir', stageDir],
    { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
  );
  assert.equal(humanRun.status, 0, humanRun.stderr);
  assert.match(humanRun.stdout, /Release Manifest Verification: PASS/);
  assert.match(humanRun.stdout, /\[PASS\] copilot-worker/);
  assert.match(humanRun.stdout, /\[PASS\] dsh-plugin/);

  // Tamper bundle.bin -> failing --json CLI invocation -> exit 1
  const bundleFile = path.join(stageDir, 'copilot-worker', 'bundle.bin');
  const orig = fs.readFileSync(bundleFile);
  orig[orig.length - 1] ^= 0xff;
  fs.writeFileSync(bundleFile, orig);

  const failRun = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--local-dir', stageDir, '--json'],
    { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
  );
  assert.equal(failRun.status, 1);
  const failJson = JSON.parse(failRun.stdout);
  assert.equal(failJson.ok, false);
  assert.equal(failJson.summary.adaptersFailed, 1);
  assert.ok(failJson.summary.errorsTotal >= 1);

  // In-process runCli with HUB_URL env + mock fetchImpl
  const fx = createRemoteFixture(expected);
  let out = '';
  let err = '';
  const code = await runCli(['--json'], {
    env: { HUB_URL: fx.origin },
    fetchImpl: fx.fetchImpl,
    stdout: { write: (chunk) => { out += chunk; } },
    stderr: { write: (chunk) => { err += chunk; } },
  });
  assert.equal(code, 0, err);
  const envJson = JSON.parse(out);
  assert.equal(envJson.ok, true);
  assert.equal(envJson.target, fx.origin);

  // Invalid CLI flags with --json still emit valid JSON and exit 1
  const badFlags = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--json'],
    { cwd: REPO_ROOT, env: { ...process.env, HUB_URL: '' }, encoding: 'utf8', windowsHide: true },
  );
  assert.equal(badFlags.status, 1);
  const badJson = JSON.parse(badFlags.stdout);
  assert.equal(badJson.ok, false);
  assert.match(badJson.error, /--hub.*--local-dir/);
});

test('verifies Ed25519 manifest.sig and monotonic seq across copilot-worker, dsh-plugin, and stackchan-gateway (#1293)', async (t) => {
  const { generateEd25519Keypair } = await import('../../adapters/shared/releaseSignature.mjs');
  const { buildDshPluginRelease } = await import('../../adapters/dsh-plugin/scripts/build-release.mjs');
  const { buildGatewayRelease } = await import('../../adapters/stackchan-gateway/scripts/build-release.mjs');
  const stageDir = makeTempDir(t, 'wah-signed-all-');
  const kp = generateEd25519Keypair();

  buildCopilotWorkerRelease({
    repoRoot: REPO_ROOT,
    outDir: path.join(stageDir, 'copilot-worker'),
    seq: 500,
    signingKeyPem: kp.privateKeyPem,
    requireSignature: true,
  });
  buildDshPluginRelease({
    repoRoot: REPO_ROOT,
    outDir: path.join(stageDir, 'dsh-plugin'),
    seq: 500,
    signingKeyPem: kp.privateKeyPem,
    requireSignature: true,
  });
  buildGatewayRelease({
    repoRoot: REPO_ROOT,
    outDir: path.join(stageDir, 'stackchan-gateway'),
    seq: 500,
    signingKeyPem: kp.privateKeyPem,
    requireSignature: true,
  });

  // Pass all 3 signed adapters with matching public key and minSeq=500
  const passReport = await verifyReleaseManifests({
    localDir: stageDir,
    adapters: ['copilot-worker', 'dsh-plugin', 'stackchan-gateway'],
    publicKeys: [kp.publicKeyBase64],
    requireSignature: true,
    minSeq: 500,
    repoRoot: REPO_ROOT,
  });
  assert.equal(passReport.ok, true, JSON.stringify(passReport.adapters, null, 2));
  for (const a of passReport.adapters) {
    assert.equal(a.signature.verified, true);
    assert.equal(a.seq.actual, 500);
  }

  // Fails closed on minSeq > manifest.seq
  const seqFail = await verifyReleaseManifests({
    localDir: stageDir,
    adapters: ['copilot-worker'],
    publicKeys: [kp.publicKeyBase64],
    minSeq: 501,
    repoRoot: REPO_ROOT,
  });
  assert.equal(seqFail.ok, false);
  assert.match(seqFail.adapters[0].errors[0], /rollback/i);

  // Fails closed on --require-signature without public key
  const unpinnedFail = await verifyReleaseManifests({
    localDir: stageDir,
    adapters: ['copilot-worker'],
    requireSignature: true,
    env: {},
    repoRoot: REPO_ROOT,
  });
  assert.equal(unpinnedFail.ok, false);
  assert.match(unpinnedFail.adapters[0].errors[0], /no trusted Ed25519 public key/i);

  // Fails closed when manifest.json is tampered after signing
  const mPath = path.join(stageDir, 'stackchan-gateway', 'manifest.json');
  fs.writeFileSync(mPath, fs.readFileSync(mPath, 'utf8').replace('"seq": 500', '"seq": 501'));
  const sigFail = await verifyReleaseManifests({
    localDir: stageDir,
    adapters: ['stackchan-gateway'],
    publicKeys: [kp.publicKeyBase64],
    requireSignature: true,
    repoRoot: REPO_ROOT,
  });
  assert.equal(sigFail.ok, false);
  assert.match(sigFail.adapters[0].errors[0], /signature-invalid/);
});
