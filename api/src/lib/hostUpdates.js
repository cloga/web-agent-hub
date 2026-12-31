'use strict';

const { buildEnvelope, hostGroup } = require('./protocol');
const { sendToGroup } = require('./webPubSub');
const { getProductionRelease } = require('./postDeployCanary');
const { normalizeBundleSha, hostBundleSha, bundleShaMatches } = require('./adapterReleaseDigest');
const { compareSemver } = require('./deliveryGoalGate');

const RECOMMENDED_ADAPTER_VERSIONS = Object.freeze({
  dsh: '0.2.146',
  'copilot-cli': '0.2.157',
});

function recommendedAdapterRelease(adapterType, env) {
  if (!Object.hasOwn(RECOMMENDED_ADAPTER_VERSIONS, adapterType)) return { version: '', sha: '' };
  const stamp = getProductionRelease(env);
  return {
    version: stamp?.versions[adapterType] || RECOMMENDED_ADAPTER_VERSIONS[adapterType],
    sha: normalizeBundleSha(stamp?.adapterDigests?.[adapterType]),
  };
}

function getHostUpdateReason(adapterType, hb, release = recommendedAdapterRelease(adapterType)) {
  if (!release.version || !hb?.lastSeenAt) return null;
  const current = String(hb.version || '').trim();
  if (!current) return 'version_missing';
  const cmp = compareSemver(current, release.version);
  if (cmp < 0) return 'version_outdated';
  if (cmp > 0) return null;
  const digest = hostBundleSha(hb);
  if (release.sha && digest && !bundleShaMatches(release.sha, digest)) {
    return 'bundle_digest_mismatch';
  }
  return null;
}

function isHostUpdateAvailable(adapterType, hb, release = recommendedAdapterRelease(adapterType)) {
  return Boolean(getHostUpdateReason(adapterType, hb, release));
}

function dispatchHostUpdate({ hostId, requestedBy, force, signal }) {
  const message = buildEnvelope('host.update', { requestedBy, force }, { hostId });
  return sendToGroup({ group: hostGroup(hostId), message, signal });
}

module.exports = {
  RECOMMENDED_ADAPTER_VERSIONS,
  recommendedAdapterRelease,
  getHostUpdateReason,
  isHostUpdateAvailable,
  dispatchHostUpdate,
};
