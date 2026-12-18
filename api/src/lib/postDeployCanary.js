'use strict';

const fs = require('node:fs');
const { join } = require('node:path');
const { SOURCE_REPO, PRODUCTION_ORIGIN, configuredOrigin, sha, version } = require('./postMergeDeployEvidence');
const { isReadOnlyWorkOrder, VERIFICATION_STRATEGIES } = require('./workOrders');
const { recordAnomaly } = require('./anomalyInbox');

const EXPECTED_STRATEGY = VERIFICATION_STRATEGIES.HUB_UNIFIED_PREMERGE;
const keyOf = (release) => `!post-deploy-canary:${release.sha}`;
const observedReleaseByStore = new WeakMap();
let releaseStamp;

function getProductionRelease(env = process.env) {
  if (configuredOrigin(env) !== PRODUCTION_ORIGIN) return null;
  if (releaseStamp !== undefined) return releaseStamp;
  try {
    const stamp = JSON.parse(fs.readFileSync(join(__dirname, '..', '..', 'production-release.json'), 'utf8'));
    if (sha(stamp?.sha) && version(stamp.versions?.dsh) && version(stamp.versions?.['copilot-cli'])) {
      return (releaseStamp = stamp);
    }
    console.warn('[post-deploy-canary] Invalid production API release stamp.');
  } catch (error) {
    if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code) && !(error instanceof SyntaxError)) throw error;
    console.warn('[post-deploy-canary] Production API release stamp unavailable:', error.code || error.name);
  }
  return (releaseStamp = null);
}

async function readPostDeployCanary(store, release = getProductionRelease()) {
  return release ? (await store.getProtocolProbe(keyOf(release), { readOnly: true }))?.value || null : null;
}

async function observePostDeployCanary({ store, order, targetHosts, release = getProductionRelease(), nowMs = Date.now() }) {
  const config = order.configSnapshot;
  const hostIds = order.targetHostIds;
  if (!release || !order.dispatchedBySuperMasterSessionId || order.automationMeta || order.continuationOf
    || !order.createdBy?.memberId || config?.projectRepo?.repo?.toLowerCase() !== SOURCE_REPO
    || config.deliveryContract || isReadOnlyWorkOrder(order, config.executionMode)
    || order.verificationFallbackReason === 'parallel_verification_disabled'
    || !hostIds?.length || hostIds.length !== targetHosts.length || observedReleaseByStore.get(store) === release.sha) return;
  const hosts = targetHosts.map((host) => ({
    hostId: host.hostId, adapterType: host.adapterType, version: version(host.version),
    expectedVersion: version(release.versions[host.adapterType]), strategy: host.strategy || null,
  }));
  if (new Set(hosts.map((host) => host.hostId)).size !== hostIds.length
    || hosts.some((host) => !hostIds.includes(host.hostId) || !host.expectedVersion)) return;
  const rowKey = keyOf(release);
  if (!await store.getProtocolProbe(rowKey)) {
    const actualStrategy = order.verificationStrategy || null;
    const status = actualStrategy === EXPECTED_STRATEGY
      && hosts.every((host) => host.version === host.expectedVersion && host.strategy === EXPECTED_STRATEGY)
      ? 'passed' : 'failed';
    // Conditional create makes the first durable handoff observation immutable across instances.
    if (!await store.saveProtocolProbe(rowKey, undefined, {
      status, releaseSha: release.sha, observedAt: new Date(nowMs).toISOString(),
      memberId: order.createdBy.memberId, roomId: order.roomId, workOrderId: order.workOrderId,
      expectedStrategy: EXPECTED_STRATEGY, actualStrategy, fallbackReason: order.verificationFallbackReason || null, hosts,
    })) return;
    if (status === 'failed') await recordAnomaly(store, {
      category: 'silent_degradation', severity: 'warning', source: 'post_deploy_canary',
      message: 'POST_DEPLOY_CANARY_MISMATCH', signalKey: release.sha, sample: { releaseSha: release.sha },
      memberId: order.createdBy.memberId, sessionId: order.roomId, workOrderId: order.workOrderId,
    });
  }
  observedReleaseByStore.set(store, release.sha);
}

module.exports = { observePostDeployCanary, readPostDeployCanary, getProductionRelease };
