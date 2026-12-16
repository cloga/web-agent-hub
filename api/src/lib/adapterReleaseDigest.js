'use strict';

function normalizeBundleSha(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return /^(?:[a-f0-9]{12}|[a-f0-9]{64})$/.test(value) ? value : '';
}

function hostBundleSha(host) {
  // Git-mode supervisors report a checkout commit, not a bundle digest.
  return host?.updateStatus?.mode === 'git' ? '' : normalizeBundleSha(host?.updateStatus?.currentSha);
}

function bundleShaMatches(expected, actual) {
  const length = Math.min(expected.length, actual.length);
  return length > 0 && expected.slice(0, length) === actual.slice(0, length);
}

module.exports = { normalizeBundleSha, hostBundleSha, bundleShaMatches };
