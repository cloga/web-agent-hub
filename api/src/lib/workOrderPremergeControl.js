'use strict';

const crypto = require('node:crypto');
const { authenticateHostRequestAsync, canMemberAccessAgentNode, canMemberAccessSession, findMemberById } = require('./auth');
const { getStore } = require('./store');
const { sendToUser, sendToGroup } = require('./webPubSub');
const { buildEnvelope, EVENT_TYPES, ROLES, sessionGroup } = require('./protocol');
const { verifiedDelivery } = require('./workOrderAppendLifecycle');
const { markFollowupWakePending } = require('./workOrderFollowup');
const {
  PREMERGE, REPO, keyOf, createGitHubReader, samePr, sameGitHubBinding, normalizePrProof, currentProof, verifyPullRequest,
  mergeAuthorization, githubConfirmedMerge, githubConfirmedMergeBase, premergeFallback, awaitingPremergeApproval, claimPremerge,
} = require('./workOrderPremerge');

const key = value => typeof value === 'string' && /^[\w-]{1,64}$/.test(value);
const respond = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });
const denied = () => respond(409, { error: 'The exact work-order delivery or merge authorization is no longer active.' });
const forbidden = () => respond(403, { error: 'Premerge host authorization required.' });
const mergeWindowMs = 10 * 60_000;

async function hostScope(store, order, hostId) {
  const [room, lead, host, nodes] = await Promise.all([
    store.getSession(order.roomId), store.getSession(order.dispatchedBySuperMasterSessionId),
    store.getHost(hostId), store.listAgentNodes(),
  ]);
  const nodeMap = new Map(nodes.map(node => [node.agentId, node]));
  const member = lead?.isSuperMaster ? findMemberById(lead.memberId) : null;
  return Boolean(member && room && host?.workOrderPremergeVersion === 2
    && order.targetHostIds?.length === 1 && order.targetHostIds[0] === hostId
    && canMemberAccessAgentNode(member, hostId, nodeMap.get(hostId))
    && canMemberAccessSession(member, room, nodeMap.get(room.hostId), nodeMap));
}

async function reportReady(store, hostId, { sessionId, turnId, proof }) {
  if (!key(sessionId) || !key(turnId)) return denied();
  const evidence = normalizePrProof(proof);
  if (!evidence) return respond(400, { error: 'Invalid structured pr_ready evidence.' });
  const session = await store.getSession(sessionId);
  if (!session?.workOrderId || !session.workOrderRoomId || session.hostId !== hostId || session.archivedAt) return forbidden();
  const now = new Date().toISOString();
  const result = await store.mutateWorkOrder(session.workOrderRoomId, session.workOrderId, async (order) => {
    if (order.verificationStrategy !== PREMERGE || order.configSnapshot?.projectRepo?.repo !== evidence.repo
      || order.stoppedAt || order.supersededBy || order.humanResolvedAt || order.status !== 'running'
      || !await hostScope(store, order, hostId)) return { abort: true };
    const node = order.nodes?.[hostId];
    const append = order.appends?.find(item => item.turnId === turnId && item.status === 'running');
    if (node?.execSessionId !== sessionId || (append
      ? append.turnId !== turnId || append.status !== 'running' || append.targetHostId !== hostId
      : node.turnId !== turnId || node.status !== 'running')) return { abort: true };
    const existing = order.premergeDelivery;
    if (existing?.turnId === turnId) return { abort: true, result: samePr(existing, evidence)
      && sameGitHubBinding(existing, evidence) && existing.riskTier === evidence.riskTier };
    return {
      patch: {
        premergeDelivery: { ...evidence, state: 'pr_ready', turnId, recordedAt: now,
          deliveryKey: keyOf(append ? { ...order, appends: order.appends.map(item => item === append
            ? { ...item, status: 'completed' } : item) } : order) },
        premergeFallbackReason: '', premergeMerge: null, premergeReview: null, premergeVerification: null, verificationAncestry: null,
      },
      result: true,
    };
  });
  return result.result === true ? respond(200, { state: 'pr_ready', ...evidence }) : denied();
}

async function saveOutcome(store, order, commandId, failure) {
  const command = order.premergeMerge;
  let confirmed = null;
  if (command?.id !== commandId) return order;
  if (command.status === 'claimed') {
    try {
      const read = createGitHubReader(REPO);
      const merged = githubConfirmedMerge(await read(`/pulls/${command.identity.prNumber}`), command.identity);
      if (merged) {
        const commit = await read(`/git/commits/${merged.mergeSha}`);
        if (githubConfirmedMergeBase(commit, merged.mergeSha, command.identity.baseSha)) confirmed = merged;
        else failure = 'merged_base_does_not_match_review';
      }
    } catch (error) {
      console.warn('[work-order-premerge] GitHub merge confirmation failed:', error.name);
    }
  }
  const result = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => {
    if (latest.premergeMerge?.id !== commandId || latest.premergeMerge.status !== command.status
      || latest.stoppedAt || latest.supersededBy || latest.verificationStatus !== 'premerge_reviewed'
      || !samePr(currentProof(latest, { allowStale: true }), command.identity)) return { abort: true };
    if (!confirmed) {
      return failure || Date.now() >= Date.parse(command.expiresAt)
        ? { patch: {
          ...premergeFallback(failure || 'merge_not_confirmed'),
          premergeMerge: { id: commandId, status: 'failed', reason: failure || 'merge_not_confirmed' },
        } }
        : { abort: true };
    }
    const { identity } = command;
    return { patch: {
      verificationStatus: 'verified', verifiedAt: confirmed.mergedAt,
      premergeMerge: { id: commandId, status: 'merged' },
      deliveryEvidence: {
        ...identity, state: 'merged', deliveryKey: keyOf(latest), ...confirmed, commitSha: confirmed.mergeSha, ciStatus: 'passed',
        review: latest.premergeReview,
        merged: { status: 'confirmed', prNumber: identity.prNumber, sha: confirmed.mergeSha, verifiedAt: confirmed.mergedAt },
      },
      acceptedDelivery: verifiedDelivery({ ...latest, verificationStatus: 'verified', verifiedAt: confirmed.mergedAt }),
    } };
  });
  if (result.workOrder?.verificationStatus !== order.verificationStatus) {
    if (result.workOrder?.verificationStatus === 'verified' && result.workOrder.followupHook) {
      await markFollowupWakePending(store, order.roomId, order.workOrderId);
    }
    await Promise.all([...new Set([order.roomId, order.dispatchedBySuperMasterSessionId])].filter(Boolean).map(sessionId => sendToGroup({
      group: sessionGroup(sessionId),
      message: buildEnvelope(EVENT_TYPES.ROOM_WORK_ORDER, { workOrder: result.workOrder }, { sessionId }),
    })));
  }
  return result.workOrder || order;
}

async function advancePremerge(store, order) {
  if (order.verificationStrategy !== PREMERGE || order.stoppedAt || order.supersededBy || order.humanResolvedAt) return order;
  if (awaitingPremergeApproval(order) && !samePr(currentProof(order), order.premergeReview)) {
    const result = await store.mutateWorkOrder(order.roomId, order.workOrderId, latest => (
      awaitingPremergeApproval(latest) && latest.verificationRunId === order.verificationRunId
        && !latest.stoppedAt && !latest.supersededBy && !latest.humanResolvedAt
        && !samePr(currentProof(latest), latest.premergeReview)
        ? { patch: premergeFallback('stale_premerge_approval_evidence') } : { abort: true }
    ));
    return result.workOrder || order;
  }
  if (order.verificationStatus !== 'premerge_reviewed') return order;
  const existing = order.premergeMerge;
  if (existing?.status === 'claimed') return saveOutcome(store, order, existing.id, '');
  const proof = currentProof(order, { allowStale: true });
  const ci = await verifyPullRequest(proof);
  if (ci.state === 'in_flight') return order;
  if (existing && Date.now() >= Date.parse(existing.expiresAt)) return saveOutcome(store, order, existing.id, '');
  const authorization = mergeAuthorization(order, ci);
  if (!authorization || !await hostScope(store, order, authorization.hostId)) {
    const result = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => (
      latest.verificationStatus === 'premerge_reviewed' && latest.verificationRunId === order.verificationRunId
        && latest.premergeMerge?.status !== 'claimed' && !latest.stoppedAt && !latest.supersededBy
        ? { patch: premergeFallback(ci.reason || 'missing_current_merge_authorization') } : { abort: true }
    ));
    return result.workOrder || order;
  }
  if (existing && Date.now() - Date.parse(existing.notifiedAt) < 30_000) return order;
  const result = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => {
    const current = mergeAuthorization(latest, ci);
    if (!current || latest.premergeMerge?.status === 'claimed'
      || latest.premergeMerge?.notifiedAt !== existing?.notifiedAt) return { abort: true };
    const command = {
      id: existing?.id || crypto.randomUUID(), status: 'ready', identity: current,
      expiresAt: existing?.expiresAt || new Date(Date.now() + mergeWindowMs).toISOString(),
      notifiedAt: new Date().toISOString(),
    };
    return { patch: { premergeMerge: command }, result: command };
  });
  if (result.result) {
    const sent = await sendToUser({
      userId: `host:${authorization.hostId}`,
      message: buildEnvelope('work_order.merge_pr', { roomId: order.roomId, workOrderId: order.workOrderId,
        commandId: result.result.id }, { hostId: authorization.hostId }),
    });
    if (sent?.sent !== true) console.warn('[work-order-premerge] Host notification deferred; durable command remains ready.');
  }
  return result.workOrder || order;
}

async function handlePremergeHost(request) {
  const store = getStore();
  const auth = await authenticateHostRequestAsync(request, store);
  if (!auth) return respond(401, { error: 'Unauthorized' });
  let body;
  try { body = await request.json(); } catch { return respond(400, { error: 'Expected JSON.' }); }
  if (body?.action === 'pr_ready') return reportReady(store, auth.hostId, body);
  if (!['read', 'claim', 'result'].includes(body?.action) || !key(body.roomId)
    || !key(body.workOrderId) || !key(body.commandId)) return denied();
  const order = await store.getWorkOrder(body.roomId, body.workOrderId);
  const command = order?.premergeMerge;
  const commandMatches = (latest) => latest?.verificationStatus === 'premerge_reviewed'
    && !latest.stoppedAt && !latest.supersededBy && !latest.humanResolvedAt
    && latest.premergeMerge?.id === body.commandId && command.identity.hostId === auth.hostId
    && samePr(currentProof(latest), command.identity);
  if (!command || !commandMatches(order) || !await hostScope(store, order, auth.hostId)) return forbidden();
  if (body.action === 'result') {
    if (!key(body.attemptId) || (command.status === 'claimed' && command.attemptId !== body.attemptId)) return denied();
    const reason = body.failed === true ? 'host_merge_preflight_or_execution_failed' : '';
    const next = await saveOutcome(store, order, command.id, reason);
    return respond(200, { status: next.premergeMerge?.status || 'not_confirmed' });
  }
  if (!key(body.attemptId)) return denied();
  if (command.status !== 'ready' || Date.now() >= Date.parse(command.expiresAt)
    || !mergeAuthorization(order, command.identity)) return denied();
  if (body.action === 'read') {
    const workspacePath = order.nodes?.[auth.hostId]?.workspacePath;
    return workspacePath ? respond(200, { identity: command.identity, workspacePath }) : denied();
  }
  const ci = await verifyPullRequest(currentProof(order));
  if (ci.state === 'in_flight') return respond(202, { state: 'in_flight' });
  const result = await store.mutateWorkOrder(order.roomId, order.workOrderId, async (latest) => {
    if (!commandMatches(latest) || !await hostScope(store, latest, auth.hostId)) return { abort: true };
    const claimed = claimPremerge(latest, command, ci, body.attemptId);
    if (!claimed) return { abort: true };
    if (command.identity.riskTier === 'L3') {
      const ownerApproval = latest.humanDecisions?.some(decision => decision.action === 'approve' && decision.status === 'applied'
        && decision.headSha === command.identity.headSha && decision.verificationRunId === command.identity.reviewRunId
        && findMemberById(decision.memberId)?.role === ROLES.OWNER);
      if (!ownerApproval) return { abort: true };
    }
    return { patch: { premergeMerge: claimed }, result: true };
  });
  return result.result === true ? respond(200, { claimed: true }) : denied();
}

module.exports = { advancePremerge, handlePremergeHost };
