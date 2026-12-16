'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { HOST_ONLINE_TTL_MS } = require('./hostCapacity');
const { mergedReleaseFields, projectLiveRelease } = require('./liveE2e');
const { readCanaryReport, writeLiveE2eReport } = require('./liveE2eReport');
const { recordAnomaly } = require('./anomalyInbox');
const { compareSemver } = require('./deliveryGoalGate');
const { hostBundleSha, bundleShaMatches } = require('./adapterReleaseDigest');
const { SOURCE_REPO, PRODUCTION_TARGET, POST_MERGE_DEPLOY_SOURCE: SOURCE, createPostMergeDeployReader, sha } = require('./postMergeDeployEvidence');

const BATCH_QUIET_MS = 120_000;
const BATCH_MAX_WAIT_MS = 300_000;
const BATCH_LIMIT = 24;
const RELEASE_STALL_MS = 15 * 60_000;
const key = (ref) => `${ref.roomId}:${ref.workOrderId}:${ref.mergeCommitSha}`;
const covers = (status) => status === 'identical' || status === 'ahead';
const refTime = (ref) => Date.parse(ref.mergedAt);
const orderOfRefs = (a, b) => refTime(a) - refTime(b) || a.prNumber - b.prNumber || key(a).localeCompare(key(b));

function mergeRef(order) {
  const merge = order?.mergeState;
  const receipt = order?.releaseStatus?.merged;
  const dod = order?.goalGate?.dod;
  if (!order || order.stoppedAt || order.supersededBy || order.verificationStatus === 'stopped'
    || (dod && (dod.profile === 'merge_only' || dod.deploymentTarget !== PRODUCTION_TARGET))
    || order.releaseStatus?.deployed?.status === 'not_applicable'
    || merge?.repo !== SOURCE_REPO || merge.status !== 'merged' || merge.reviewerVerified !== true
    || !sha(merge.mergeCommitSha) || !sha(merge.headSha) || merge.reviewedHeadSha !== merge.headSha
    || !Number.isSafeInteger(merge.prNumber) || merge.prNumber < 1 || !Number.isFinite(Date.parse(merge.mergedAt))
    || receipt?.status !== 'confirmed' || receipt.sha !== merge.mergeCommitSha || receipt.prNumber !== merge.prNumber) return null;
  return {
    roomId: order.roomId, workOrderId: order.workOrderId, prNumber: merge.prNumber,
    headSha: merge.headSha, mergeCommitSha: merge.mergeCommitSha, mergedAt: merge.mergedAt,
  };
}

function needsPostMergeReconciliation(order) {
  const ref = mergeRef(order);
  if (!ref) return false;
  const { deployed, hostUpdated } = order.releaseStatus;
  if (deployed?.mergeCommitSha === ref.mergeCommitSha && deployed.note === 'merge_not_on_production_main') return false;
  if (deployed?.status !== 'confirmed' || !hostFinal(hostUpdated, deployed)) return true;
  return needsRolloutEvidence(order, deployed) || Boolean(pendingLiveProbe(order));
}

function needsRolloutEvidence(order, deployed) {
  return declaredAdapters(order).some((adapter) => !rolloutBinding(order.releaseStatus, deployed)?.targets?.[adapter]);
}

function pendingLiveProbe(order) {
  if (order.goalGate?.dod?.notApplicableReasons?.deployment_probe) return null;
  const live = projectLiveRelease(order.releaseStatus);
  return live.probeTrack && live.probeTrack !== 'exempt' && !live.liveVerified ? live : null;
}

function releaseAlertCode(order, ref, nowMs) {
  const { deployed } = order.releaseStatus;
  const live = pendingLiveProbe(order);
  if (deployed?.status !== 'confirmed') {
    if (deployed?.status === 'failed') return 'DEPLOY_CONFIRMATION_FAILED';
    if (nowMs - refTime(ref) >= RELEASE_STALL_MS) return 'DEPLOY_CONFIRMATION_STALLED';
  } else if (live && live.stage !== 'live_failed') {
    const confirmedAt = Date.parse(deployed.verifiedAt || '') || refTime(ref);
    if (nowMs - confirmedAt >= RELEASE_STALL_MS) {
      return live.probeTrack === 'canary_observation' ? 'POST_DEPLOY_CANARY_STALLED' : 'LIVE_PROBE_STALLED';
    }
  }
  return null;
}

async function reportReleaseStall(store, ref, code) {
  const room = await store.getSession(ref.roomId);
  if (!room?.memberId) return;
  await recordAnomaly(store, {
    category: 'silent_degradation', source: SOURCE, message: code, severity: 'warning',
    signalKey: `${code}:${ref.workOrderId}:${ref.mergeCommitSha}`,
    memberId: room.memberId, sessionId: ref.roomId, workOrderId: ref.workOrderId,
    sample: { mergeCommitSha: ref.mergeCommitSha },
  });
}

function declaredAdapters(order) {
  const dod = order.goalGate?.dod;
  return dod?.profile === 'host_rollout' ? (dod.hostRollout?.applicableAdapters || []) : [];
}

function hostFinal(host, deployed) {
  return host?.status === 'not_applicable' || (host?.status === 'confirmed'
    && (host.source !== SOURCE || host.deploymentSha === deployed?.sha));
}

function rolloutBinding(release, deployed) {
  return deployed?.status === 'confirmed' && release.adapterRollout?.source === SOURCE
    && release.adapterRollout.deployedCommitSha === deployed.sha ? release.adapterRollout : null;
}

function currentBatch(order, ref) {
  const batch = order.releaseStatus.deploymentBatch;
  return batch?.mergeCommitSha === ref.mergeCommitSha ? batch : null;
}

async function publishBatch(store, slot, signal) {
  const batch = slot.value;
  for (const ref of batch.members) {
    signal?.throwIfAborted();
    await store.mutateWorkOrder(ref.roomId, ref.workOrderId, (latest) => {
      signal?.throwIfAborted();
      if (!isDeepStrictEqual(mergeRef(latest), ref) || currentBatch(latest, ref)) return { abort: true };
      return { patch: { releaseStatus: { ...latest.releaseStatus, deploymentBatch: {
        batchId: batch.batchId, targetSha: batch.targetSha, mergeCommitSha: ref.mergeCommitSha,
        sealedAt: batch.sealedAt, channel: 'scheduled',
      } } } };
    });
  }
  signal?.throwIfAborted();
  await store.savePostMergeDeployBatch(slot.etag, { ...batch, status: 'published' });
}

async function collectBatch(store, orders, reader, nowMs, signal) {
  for (let retry = 0; retry < 4; retry += 1) {
    signal?.throwIfAborted();
    const slot = await store.getPostMergeDeployBatch();
    if (slot?.value.status === 'sealed') {
      await publishBatch(store, slot, signal);
      return;
    }
    const open = slot?.value.status === 'collecting' ? slot.value : null;
    const members = new Map((open?.members || []).map((ref) => [key(ref), ref]));
    const additions = orders.map(mergeRef).sort(orderOfRefs)
      .filter((ref) => refTime(ref) <= nowMs && !members.has(key(ref))).slice(0, BATCH_LIMIT - members.size);
    await Promise.all(additions.map(async (ref) => {
      const latest = await store.getWorkOrder(ref.roomId, ref.workOrderId);
      if (isDeepStrictEqual(mergeRef(latest), ref) && !currentBatch(latest, ref)
        && latest.releaseStatus.deployed?.status !== 'confirmed') members.set(key(ref), ref);
    }));
    if (!members.size) return;
    const added = members.size !== (open?.members.length || 0);
    const from = open?.openedAtMs ?? nowMs;
    const quietUntilMs = added ? Math.min(nowMs + BATCH_QUIET_MS, from + BATCH_MAX_WAIT_MS) : open.quietUntilMs;
    const refs = [...members.values()].sort(orderOfRefs);
    if (added) {
      signal?.throwIfAborted();
      if (await store.savePostMergeDeployBatch(slot?.etag, {
        status: 'collecting', openedAtMs: from, quietUntilMs, members: refs,
      })) return;
      continue;
    }
    if (nowMs < quietUntilMs) return;

    // Verify the target and membership before committing the only batch claim.
    const active = (await Promise.all(refs.map(async (ref) => {
      const latest = await store.getWorkOrder(ref.roomId, ref.workOrderId);
      return isDeepStrictEqual(mergeRef(latest), ref) && !currentBatch(latest, ref)
        && latest.releaseStatus.deployed?.status !== 'confirmed' ? ref : null;
    }))).filter(Boolean);
    const checks = await Promise.all(active.map((ref) => reader.merge(ref)));
    const candidates = active.filter((_, i) => checks[i].status === 'verified');
    const pending = active.filter((_, i) => checks[i].status === 'unknown');
    if (!candidates.length && pending.length === refs.length) return;
    let target = candidates.at(-1);
    if (target) {
      // GitHub timestamps have second precision. PR numbers are not merge order.
      const relations = await Promise.all(candidates.map((ref) => reader.compare(ref.mergeCommitSha, target.mergeCommitSha)));
      if (relations.includes(null) || relations.includes('diverged')) return;
      for (let i = 0; i < candidates.length; i += 1) {
        if (relations[i] !== 'behind') continue;
        const relative = await reader.compare(target.mergeCommitSha, candidates[i].mergeCommitSha);
        if (relative === 'ahead') target = candidates[i];
        else if (!['behind', 'identical'].includes(relative)) return;
      }
    }
    signal?.throwIfAborted();
    if (!target) {
      if (await store.savePostMergeDeployBatch(slot.etag, pending.length
        ? { ...open, members: pending } : { status: 'published' })) return;
      continue;
    }
    const batch = {
      status: 'sealed',
      batchId: `deploy-${createHash('sha256').update(JSON.stringify(candidates)).digest('hex').slice(0, 32)}`,
      targetSha: target.mergeCommitSha,
      workOrderIds: candidates.map((ref) => ref.workOrderId),
      members: candidates,
      sealedAt: new Date(nowMs).toISOString(),
    };
    if (await store.savePostMergeDeployBatch(slot.etag, batch)) {
      const saved = await store.getPostMergeDeployBatch();
      if (saved?.value.status === 'sealed' && saved.value.batchId === batch.batchId) {
        await publishBatch(store, saved, signal);
      }
      return;
    }
  }
  console.warn('[post-merge] Concurrent deploy batch update; retrying on the next sweep.');
}

async function deploymentStatus(reader, ref) {
  const live = await reader.liveDeployment();
  const relation = live ? await reader.compare(ref.mergeCommitSha, live.sha) : null;
  if (covers(relation)) {
    return { status: 'confirmed', source: SOURCE, mergeCommitSha: ref.mergeCommitSha,
      comparison: relation, ...live };
  }
  const run = await reader.deployRun();
  const failures = (run.failures || []).filter((attempt) => attempt.failedAt >= refTime(ref));
  const relations = await Promise.all(failures.map((attempt) => reader.compare(ref.mergeCommitSha, attempt.sha)));
  const failure = failures.find((_, i) => covers(relations[i]));
  if (failure) {
    return { status: 'failed', source: SOURCE, mergeCommitSha: ref.mergeCommitSha,
      sha: failure.sha, runUrl: failure.runUrl, failedAt: failure.failedAt, note: 'production_upload_failed' };
  }
  const note = run.status === 'in_progress' ? 'production_deployment_in_progress'
    : !live ? 'production_manifest_unavailable'
      : !relation ? 'deployment_ancestry_unavailable' : 'live_version_does_not_contain_merge';
  return {
    status: run.status === 'in_progress' || relation ? 'unconfirmed' : 'inconclusive',
    source: SOURCE, mergeCommitSha: ref.mergeCommitSha, ...(live ? { sha: live.sha } : {}), note,
  };
}

async function adapterRollout(reader, order, ref, targets, deployed) {
  if (!targets || deployed?.status !== 'confirmed') return null;
  const previous = rolloutBinding(order.releaseStatus, deployed)?.targets || {};
  const adapters = [...new Set([...Object.keys(targets || {}), ...declaredAdapters(order)])];
  if (!adapters.length) return null;
  const evidence = await Promise.all(adapters.map(async (adapter) => {
    const target = previous[adapter] || await reader.rolloutTarget(adapter, deployed);
    if (!target) return [adapter, null];
    if (Object.hasOwn(targets || {}, adapter)) {
      const minimum = targets[adapter]?.version;
      const comparison = compareSemver(target.version, minimum);
      if (comparison === null || comparison < 0 || !covers(await reader.compare(ref.mergeCommitSha, target.commitSha))) return [adapter, null];
    }
    return [adapter, target];
  }));
  return { source: SOURCE, deployedCommitSha: deployed.sha, targets: Object.fromEntries(evidence.filter(([, target]) => target)) };
}

function hostStatus(order, mergedTargets, rollout, hosts, nodes, nowMs, mergedAt) {
  if (!mergedTargets) return { status: 'unconfirmed', note: 'adapter_scope_unavailable' };
  const adapters = [...new Set([...Object.keys(mergedTargets), ...declaredAdapters(order)])];
  if (!adapters.length) return { status: 'not_applicable', note: 'no_adapter_changes' };
  const heartbeats = new Map(hosts.map((host) => [host.hostId, host]));
  const directory = new Map(nodes.map((node) => [node.agentId, node]));
  const targetHostIds = order.goalGate?.dod?.hostRollout?.targetHostIds || {};
  const observations = [];
  const targets = {};
  let unknownScope = false;
  for (const adapter of adapters) {
    const target = rollout?.targets[adapter];
    const targetVersion = targets[adapter] = target?.version || mergedTargets[adapter]?.version || '';
    const advanced = compareSemver(target?.version, mergedTargets[adapter]?.previousVersion) > 0;
    const explicit = targetHostIds[adapter];
    const eligible = (id) => directory.get(id)?.enabled !== false;
    const fresh = (host) => {
      const lastSeen = Date.parse(host?.lastSeenAt);
      return host?.status !== 'offline' && lastSeen <= nowMs && lastSeen > nowMs - HOST_ONLINE_TTL_MS;
    };
    const ids = new Set(explicit?.length ? explicit : [
      ...hosts.filter((host) => host.adapterType === adapter && eligible(host.hostId) && fresh(host)).map((host) => host.hostId),
      ...nodes.filter((node) => node.adapterType === adapter && eligible(node.agentId)).map((node) => node.agentId),
      ...(order.releaseStatus.hostUpdated?.hosts || [])
        .filter((host) => host.adapter === adapter && eligible(host.hostId)).map((host) => host.hostId),
    ]);
    if (!ids.size || !target) unknownScope = true;
    for (const hostId of [...ids].sort()) {
      const host = heartbeats.get(hostId);
      const online = eligible(hostId) && host?.adapterType === adapter && fresh(host) && Date.parse(host.lastSeenAt) >= mergedAt;
      const actual = online ? host.version || '' : '';
      const comparison = compareSemver(actual, targetVersion);
      const digest = hostBundleSha(host);
      observations.push({ hostId, adapter, targetVersion, version: actual, status: !online ? 'offline_or_stale'
        : !target ? 'target_bundle_unavailable' : comparison === null ? 'version_unavailable' : comparison < 0 ? 'version_mismatch'
          : digest ? (bundleShaMatches(target.sha256, digest) ? 'confirmed' : 'bundle_mismatch')
            : advanced ? 'confirmed' : 'bundle_unavailable' });
    }
  }
  const exact = observations.filter((item) => item.status === 'confirmed').length;
  const confirmed = !unknownScope && exact > 0 && exact === observations.length;
  return { status: confirmed ? 'confirmed' : exact ? 'partial' : 'unconfirmed', targets, hosts: observations,
    ...(confirmed ? {} : { note: unknownScope ? 'adapter_targets_unconfirmed' : 'hosts_not_converged' }) };
}

function updateStage(previous, observed, nowMs) {
  const { verifiedAt, ...old } = previous || {};
  if (isDeepStrictEqual(old, observed)) return previous;
  return { ...observed, verifiedAt: new Date(nowMs).toISOString() };
}

async function reconcileCanary(store, order, ref, nowMs, signal) {
  if (order.releaseStatus?.deployed?.status !== 'confirmed'
    || pendingLiveProbe(order)?.probeTrack !== 'canary_observation') return;
  const report = await readCanaryReport(store, order);
  if (report) await writeLiveE2eReport(store, report, { signal, canary: true });
  else if (releaseAlertCode(order, ref, nowMs) === 'POST_DEPLOY_CANARY_STALLED') {
    await reportReleaseStall(store, ref, 'POST_DEPLOY_CANARY_STALLED');
  }
}

async function reconcileOrder(store, order, reader, getDirectory, nowMs, signal) {
  order = await store.getWorkOrder(order.roomId, order.workOrderId);
  if (!needsPostMergeReconciliation(order)) return;
  const ref = mergeRef(order);
  if (refTime(ref) > nowMs) return;
  const release = order.releaseStatus;
  if (release.deployed?.status === 'confirmed') await reconcileCanary(store, order, ref, nowMs, signal);
  if (release.deployed?.status === 'confirmed' && hostFinal(release.hostUpdated, release.deployed)
    && !needsRolloutEvidence(order, release.deployed)) return;
  const merge = await reader.merge(ref);
  let deployed;
  let hostUpdated;
  let rollout;
  if (merge.status === 'verified') {
    const [deployment, mergedTargets] = await Promise.all([
      release.deployed?.status === 'confirmed' ? null : deploymentStatus(reader, ref),
      release.hostUpdated?.status === 'not_applicable' && !declaredAdapters(order).length ? null : reader.hostTargets(ref, merge),
    ]);
    deployed = deployment;
    const effective = release.deployed?.status === 'confirmed' ? release.deployed : currentBatch(order, ref) ? deployed : null;
    rollout = await adapterRollout(reader, order, ref, mergedTargets, effective);
    if (!hostFinal(release.hostUpdated, effective)) {
      const adapters = [...new Set([...Object.keys(mergedTargets || {}), ...declaredAdapters(order)])];
      const directory = mergedTargets && adapters.length ? await getDirectory() : { hosts: [], nodes: [], sampledAt: nowMs };
      hostUpdated = {
        ...hostStatus(order, mergedTargets, rollout, directory.hosts, directory.nodes, directory.sampledAt, refTime(ref)),
        source: SOURCE, ...(effective?.status === 'confirmed' ? { deploymentSha: effective.sha } : {}),
        sampledAt: directory.sampledAt,
      };
    }
  } else {
    deployed = { status: 'inconclusive', source: SOURCE, mergeCommitSha: ref.mergeCommitSha,
      note: merge.status === 'outside_main' ? 'merge_not_on_production_main' : 'github_merge_evidence_unavailable' };
  }
  signal?.throwIfAborted();
  const { workOrder } = await store.mutateWorkOrder(ref.roomId, ref.workOrderId, (latest) => {
    signal?.throwIfAborted();
    if (!isDeepStrictEqual(mergeRef(latest), ref) || !isDeepStrictEqual(latest.goalGate?.dod?.hostRollout, order.goalGate?.dod?.hostRollout)) {
      return { abort: true };
    }
    const current = latest.releaseStatus;
    const next = { ...current };
    if (!isDeepStrictEqual(current.deployed, release.deployed)) return { abort: true };
    if (deployed && (deployed.status !== 'confirmed' || currentBatch(latest, ref)) && current.deployed?.status !== 'confirmed'
      && (current.deployed?.status !== 'failed' || current.deployed.mergeCommitSha !== ref.mergeCommitSha
        || deployed.status === 'confirmed' || (deployed.status === 'failed' && deployed.failedAt >= (current.deployed.failedAt ?? -Infinity)))
      && !(Date.parse(current.deployed?.verifiedAt) > nowMs)) {
      next.deployed = updateStage(current.deployed, deployed, nowMs);
      if (deployed.status === 'confirmed') {
        Object.assign(next, mergedReleaseFields(current.probeTrack), { stage: 'deployed', deployedCommit: deployed.sha });
      }
    }
    if (rollout && rollout.deployedCommitSha === next.deployed?.sha) next.adapterRollout = {
      ...rollout, targets: { ...rolloutBinding(current, next.deployed)?.targets, ...rollout.targets },
    };
    if (hostUpdated && !hostFinal(current.hostUpdated, next.deployed)
      && isDeepStrictEqual(current.hostUpdated, release.hostUpdated)
      && !(Date.parse(current.hostUpdated?.verifiedAt) > hostUpdated.sampledAt)) {
      const { sampledAt, ...observation } = hostUpdated;
      next.hostUpdated = updateStage(current.hostUpdated, observation, sampledAt);
    }
    return isDeepStrictEqual(current, next) ? { abort: true } : { patch: { releaseStatus: next } };
  });
  if (release.deployed?.status !== 'failed' && workOrder?.releaseStatus?.deployed?.status === 'failed'
    && isDeepStrictEqual(mergeRef(workOrder), ref)) {
    await reportReleaseStall(store, ref, 'DEPLOY_CONFIRMATION_FAILED');
  }
  if (release.deployed?.status !== 'confirmed' && workOrder?.releaseStatus?.deployed?.status === 'confirmed'
    && isDeepStrictEqual(mergeRef(workOrder), ref)) await reconcileCanary(store, workOrder, ref, nowMs, signal);
}

async function runPostMergeDeployCoordinator({ store, orders, nowMs = Date.now(), clock = Date.now, signal, reader, hosts, nodes }) {
  reader ||= createPostMergeDeployReader({ signal, nowMs });
  if (!reader.enabled) return;
  orders = orders.filter(needsPostMergeReconciliation);
  if (!orders.length) return;
  // Report the unresolved ledger state before an external probe can consume the sweep budget.
  const overdue = orders.filter((order) => {
    const code = releaseAlertCode(order, mergeRef(order), nowMs);
    return code && code !== 'POST_DEPLOY_CANARY_STALLED';
  });
  for (let i = 0; i < overdue.length; i += 6) {
    signal?.throwIfAborted();
    await Promise.all(overdue.slice(i, i + 6).map(async (order) => {
      const ref = mergeRef(order);
      const latest = await store.getWorkOrder(ref.roomId, ref.workOrderId);
      if (!isDeepStrictEqual(mergeRef(latest), ref)) return;
      const code = releaseAlertCode(latest, ref, nowMs);
      if (code && code !== 'POST_DEPLOY_CANARY_STALLED') await reportReleaseStall(store, ref, code);
    }));
  }
  const waiting = orders.filter((order) => {
    const ref = mergeRef(order);
    return order.releaseStatus.deployed?.status !== 'confirmed' && !currentBatch(order, ref);
  });
  await collectBatch(store, waiting, reader, nowMs, signal);
  let directory;
  const getDirectory = () => directory ||= Promise.all([hosts || store.listHosts(), nodes || store.listAgentNodes()])
    .then(([hosts, nodes]) => ({ hosts, nodes, sampledAt: Math.max(nowMs, clock()) }));
  // Use small groups so the sweep's deadline bounds fanout on large ledgers.
  for (let i = 0; i < orders.length; i += 6) {
    signal?.throwIfAborted();
    await Promise.all(orders.slice(i, i + 6).map((order) => reconcileOrder(store, order, reader, getDirectory, nowMs, signal)));
  }
}

module.exports = { SOURCE, BATCH_QUIET_MS, needsPostMergeReconciliation, runPostMergeDeployCoordinator };
