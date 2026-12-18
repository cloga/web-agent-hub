'use strict';

const { buildEnvelope, hostGroup } = require('./protocol');
const { sendToGroup } = require('./webPubSub');
const { getProductionRelease } = require('./postDeployCanary');
const { normalizeBundleSha, hostBundleSha, bundleShaMatches } = require('./adapterReleaseDigest');
const { compareSemver } = require('./deliveryGoalGate');

const RECOMMENDED_ADAPTER_VERSIONS = Object.freeze({
  dsh: '0.2.120',
  'copilot-cli': '0.2.127',
});

function recommendedAdapterRelease(adapterType, env) {
  if (!Object.hasOwn(RECOMMENDED_ADAPTER_VERSIONS, adapterType)) return { version: '', sha: '' };
  const stamp = getProductionRelease(env);
  return {
    version: stamp?.versions[adapterType] || RECOMMENDED_ADAPTER_VERSIONS[adapterType],
    sha: normalizeBundleSha(stamp?.adapterDigests?.[adapterType]),
  };
}

function isHostUpdateAvailable(adapterType, hb, release = recommendedAdapterRelease(adapterType)) {
  if (!release.version || !hb?.lastSeenAt) return false;
  const current = String(hb.version || '').trim();
  const digest = hostBundleSha(hb);
  return !current || compareSemver(current, release.version) < 0
    || Boolean(release.sha && digest && !bundleShaMatches(release.sha, digest));
}

function dispatchHostUpdate({ hostId, requestedBy, force, signal }) {
  const message = buildEnvelope('host.update', { requestedBy, force }, { hostId });
  return sendToGroup({ group: hostGroup(hostId), message, signal });
}

module.exports = { RECOMMENDED_ADAPTER_VERSIONS, recommendedAdapterRelease, isHostUpdateAvailable, dispatchHostUpdate };
