'use strict';

const { timingSafeEqual } = require('node:crypto');
const { authenticateMemberRequest, getHeader, sha256Hex } = require('./auth');
const { recordAnomaly, redact, LIVE_PROBE_FAILURE_CODE } = require('./anomalyInbox');
const { LIVE_E2E_TRACKS, projectConfirmedLiveRelease, normalizeDeployedCommit: normalizeSha } = require('./liveE2e');
const { readPostDeployCanary } = require('./postDeployCanary');
const { sanitizeId } = require('./protocol');

const PAGE_SIZE = 50;
const MAX_RESULTS = 25;
const OUTCOMES = ['live_verified', 'live_failed'];
const validId = (id) => typeof id === 'string' && !!id && sanitizeId(id) === id;
const validTrack = (track) => track !== 'exempt' && LIVE_E2E_TRACKS.includes(track);
const reply = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });

function isDeployProbeRequest(request, env) {
  const configured = env.DEPLOY_PROBE_TOKEN;
  const token = getHeader(request, 'x-hub-deploy-token') || /^Bearer (\S+)$/i.exec(getHeader(request, 'authorization'))?.[1];
  if (!configured?.trim() || !token) return false;
  return timingSafeEqual(Buffer.from(sha256Hex(token), 'hex'), Buffer.from(sha256Hex(configured), 'hex'));
}

function isLiveE2eAuthorized(request, env) {
  return isDeployProbeRequest(request, env) || authenticateMemberRequest(request, env)?.role === 'owner';
}

function normalizeCheckedAt(value) {
  if (typeof value !== 'string'
    || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)) return '';
  const ms = Date.parse(value);
  const date = value.slice(0, 10);
  const midnight = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(ms) || !Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) return '';
  return new Date(ms).toISOString();
}

function safeEvidence(value, credential) {
  if (typeof value !== 'string' || value.length > 1000) return '';
  const text = credential ? value.replaceAll(credential, '[redacted]') : value;
  return redact(text.replace(/\b(?:gh[pousr]_|github_pat_)[a-z0-9_]+/gi, '[redacted]')
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1')
    .replace(/[\u0000-\u001f\u007f]/g, ' '), 1000).trim();
}

function confirmedProbe(order) {
  const ledger = order?.releaseStatus;
  const deployedCommit = normalizeSha(ledger?.deployed?.sha);
  if (!deployedCommit || ledger.deployed.status !== 'confirmed'
    || (ledger.deployedCommit && normalizeSha(ledger.deployedCommit) !== deployedCommit)
    || !validTrack(ledger.probeTrack) || order.stoppedAt || order.supersededBy || order.verificationStatus === 'stopped') return null;
  return { ...projectConfirmedLiveRelease(ledger),
    // Preserve monotonicity even if a legacy verification's display evidence is incomplete.
    liveVerified: ledger.liveVerified === true && ledger.stage === 'live_verified'
      && normalizeSha(ledger.deployedCommit) === deployedCommit };
}

function protocolHostFor(order) {
  return [order?.targetHostId, ...(order?.targetHostIds || [])].find(validId) || '';
}

function pendingProtocolOrder(order, deployedCommit, hostId) {
  const release = confirmedProbe(order);
  return release?.probeTrack === 'protocol_live' && !release.liveVerified
    && release.deployedCommit === deployedCommit && protocolHostFor(order) === hostId;
}

async function pendingPage(store, deployedCommit, after, signal) {
  const orders = await store.listLiveE2eWorkOrderPage(after, PAGE_SIZE + 1, signal);
  signal?.throwIfAborted();
  if (orders.length > PAGE_SIZE + 1) throw new Error('Live E2E page exceeded the storage limit.');
  let previous = after;
  for (const order of orders) {
    if (!validId(order?.roomId) || !validId(order.workOrderId)) throw new Error('Invalid live E2E page work-order identity.');
    if (previous && (order.roomId < previous.roomId
      || (order.roomId === previous.roomId && order.workOrderId <= previous.workOrderId))) {
      throw new Error('Live E2E page is out of order.');
    }
    previous = order;
  }
  const page = orders.slice(0, PAGE_SIZE);
  const pending = page.flatMap((order) => {
    const release = confirmedProbe(order);
    if (release?.deployedCommit !== deployedCommit || release.liveVerified) return [];
    const { roomId, workOrderId, mergeState } = order;
    const { merged, deployed } = order.releaseStatus;
    return [{ roomId, workOrderId, prNumber: merged?.prNumber ?? mergeState?.prNumber ?? null,
      mergeCommitSha: normalizeSha(merged?.sha || deployed.mergeCommitSha || mergeState?.mergeCommitSha),
      deployedCommit, probeTrack: release.probeTrack, stage: release.stage,
      ...(release.probeTrack === 'protocol_live' ? { hostId: protocolHostFor(order) } : {}) }];
  });
  const last = page.at(-1);
  return { deployedCommit, pending, nextCursor: orders.length > PAGE_SIZE ? `${last.roomId}:${last.workOrderId}` : null };
}

function parseReport(body, env) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const entries = Object.hasOwn(body, 'results') ? body.results : [body];
  if (!Array.isArray(entries) || !entries.length || entries.length > MAX_RESULTS) return null;
  const ids = new Set();
  const reports = [];
  for (const entry of entries) {
    const { roomId, workOrderId, probeTrack, outcome, probeRunId } = entry || {};
    const deployedCommit = normalizeSha(entry?.deployedCommit);
    const checkedAt = normalizeCheckedAt(entry?.checkedAt);
    const probeEvidence = safeEvidence(entry?.probeEvidence, env.DEPLOY_PROBE_TOKEN);
    if (!validId(roomId) || !validId(workOrderId) || !deployedCommit || !validTrack(probeTrack)
      || !OUTCOMES.includes(outcome) || !checkedAt || !probeEvidence
      || (probeRunId !== undefined && !validId(probeRunId))) return null;
    const id = `${roomId}:${workOrderId}`;
    if (ids.has(id)) return null;
    ids.add(id);
    reports.push({ roomId, workOrderId, deployedCommit, probeTrack, outcome, checkedAt, probeEvidence, probeRunId });
  }
  return reports;
}

async function readCanaryReport(store, order) {
  const release = confirmedProbe(order);
  if (release?.probeTrack !== 'canary_observation' || release.liveVerified) return null;
  const canary = await readPostDeployCanary(store, { sha: release.deployedCommit });
  if (canary?.releaseSha !== release.deployedCommit || !['passed', 'failed'].includes(canary.status)
    || !validId(canary.workOrderId) || !normalizeCheckedAt(canary.observedAt)) return null;
  const strategy = (value) => ['hub_unified_premerge', 'legacy_dual'].includes(value) ? value : 'unconfirmed';
  return {
    roomId: order.roomId, workOrderId: order.workOrderId, deployedCommit: release.deployedCommit, probeTrack: release.probeTrack,
    outcome: canary.status === 'passed' ? 'live_verified' : 'live_failed', checkedAt: normalizeCheckedAt(canary.observedAt),
    probeEvidence: `Canary release ${canary.releaseSha}; observed work order ${canary.workOrderId}; expected ${strategy(canary.expectedStrategy)}, actual ${strategy(canary.actualStrategy)}.`,
  };
}

async function writeLiveE2eReport(store, report, { signal, canary = false } = {}) {
  const { roomId, workOrderId, deployedCommit, probeTrack, outcome, checkedAt, probeEvidence } = report;
  const mutation = await store.mutateWorkOrder(roomId, workOrderId, async (order) => {
    signal?.throwIfAborted();
    const release = confirmedProbe(order);
    if (!release || release.deployedCommit !== deployedCommit || release.probeTrack !== probeTrack) {
      return { abort: true, result: { status: 409, code: 'DEPLOYMENT_OR_TRACK_MISMATCH' } };
    }
    if (release.liveVerified || (release.stage === 'live_failed' && (outcome === 'live_failed'
      || Date.parse(checkedAt) < Date.parse(release.checkedAt)))) {
      return { abort: true, result: { status: 200, stage: release.liveVerified ? 'live_verified' : release.stage, updated: false } };
    }
    if (probeTrack === 'canary_observation' && !canary) {
      return { abort: true, result: { status: 409, code: 'CANARY_OBSERVATION_REQUIRED' } };
    }
    if (probeTrack === 'protocol_live' && outcome === 'live_verified') {
      const hostId = protocolHostFor(order);
      const receipt = hostId && report.probeRunId && (await store.getProtocolProbe(hostId))?.value;
      const deployedAt = Date.parse(order.releaseStatus.deployed.verifiedAt);
      if (!receipt || receipt.runId !== report.probeRunId || receipt.hostId !== hostId
        || receipt.track !== probeTrack || receipt.dryRun !== true || receipt.targetDeploymentCommit !== deployedCommit
        || receipt.status !== 'passed' || !normalizeCheckedAt(receipt.receivedAt)
        || Date.parse(receipt.receivedAt) < deployedAt
        || Date.parse(receipt.receivedAt) > Date.parse(checkedAt)) {
        return { abort: true, result: { status: 409, code: 'PROTOCOL_RECEIPT_UNCONFIRMED' } };
      }
      signal?.throwIfAborted();
    }
    const releaseStatus = { ...order.releaseStatus, stage: outcome, deployedCommit, probeTrack, checkedAt, probeEvidence,
      liveVerified: outcome === 'live_verified' };
    return { patch: { releaseStatus }, result: { status: 200, stage: outcome, updated: true } };
  });
  const result = mutation.result || { status: 404, code: 'WORK_ORDER_NOT_FOUND' };
  if (result.stage === 'live_failed') {
    const room = await store.getSession(roomId);
    await recordAnomaly(store, {
      category: 'silent_degradation', source: 'live_e2e', severity: 'error', message: LIVE_PROBE_FAILURE_CODE,
      signalKey: `${workOrderId}:${deployedCommit}`, memberId: room?.memberId || mutation.workOrder?.createdBy?.memberId,
      sessionId: roomId, workOrderId, sample: { deployedCommit, probeTrack, checkedAt: mutation.workOrder.releaseStatus.checkedAt },
    });
  }
  return { roomId, workOrderId, ...result };
}

module.exports = {
  isDeployProbeRequest, isLiveE2eAuthorized, normalizeSha, validId, reply,
  pendingPage, pendingProtocolOrder, parseReport, readCanaryReport, writeLiveE2eReport,
};
