'use strict';

const { createHash } = require('node:crypto');
const { canMemberAccessAgentNode, canMemberAccessSession, loadMembers } = require('./auth');
const { normalizeRepo } = require('./githubAuth');
const { listPublishedRepositoryLinks } = require('./workOrderIssueLinks');
const { appendTarget } = require('./workOrderAppendLifecycle');
const { TERMINAL_STATUSES, isInternalWorkOrder } = require('./workOrderInbox');
const { LEAD_TRIAGE_ROLE } = require('./leadTriage');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const { FOLLOWUP_MISSED_CHECK_MS, isOrderStoppedOrSuperseded } = require('./workOrderFollowup');
const { sanitizeId } = require('./protocol');
const { isSha } = require('./prGovernanceGitHub');

const OPEN_EXECUTION = new Set(['queued', 'running', 'retrying']);
const repoSlug = input => normalizeRepo(typeof input === 'string' ? input : input?.repo);
const sourceKey = ref => JSON.stringify([ref.roomId, ref.workOrderId]);
const ownerSurface = session => session && (session.kind === 'room'
  || (session.isSuperMaster && ![VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(session.sessionRole)));

function projectSession(member, session, nodes) {
  return member && ownerSurface(session) && !session.archivedAt
    && (member.role === 'owner' || member.memberId === session.memberId)
    && canMemberAccessSession(member, session, nodes.get(session.hostId), nodes)
    && (session.participants || []).every(id => {
      const config = session.participantConfigs?.[id];
      return allowedTarget(member, nodes, config?.hostId || id, config?.workspaceId);
    });
}

async function scopeFor(store, members = loadMembers()) {
  const [sessions, agents] = await Promise.all([store.listSessionsForMember('', true), store.listAgentNodes()]);
  const byMember = new Map(members.map(member => [member.memberId, member]));
  const nodes = new Map(agents.map(node => [node.agentId, node]));
  const repos = new Set();
  for (const session of sessions) {
    const member = byMember.get(session.memberId);
    const repo = repoSlug(session.projectRepo);
    if (repo && projectSession(member, session, nodes)) repos.add(repo);
  }
  return { repos, byMember, nodes, sessions: new Map(sessions.map(session => [session.sessionId, session])) };
}

function allowedTarget(member, nodes, hostId, workspaceId) {
  const node = nodes.get(hostId);
  return canMemberAccessAgentNode(member, hostId, node)
    && (member.role === 'owner' || !workspaceId || !node?.hiddenWorkspaces?.[member.memberId]?.includes(workspaceId));
}

async function liveExecution(store, order, hostId, sessionId, turnId, now) {
  if (!hostId || !sessionId || !turnId) return false;
  const child = await store.getSession(sessionId);
  if (!child || child.archivedAt || child.hostId !== hostId
    || child.workOrderId !== order.workOrderId || child.workOrderRoomId !== order.roomId) return null;
  const turn = child.queueActiveTurns?.[turnId];
  if (turn?.cancelRequestedAt) return null;
  const delivered = Date.parse(turn?.deliveredAt);
  if (turn?.hostId === hostId && delivered <= now && now - delivered <= 30 * 60000) return true;
  if (turn || await store.getPendingTurn(hostId, turnId)) return null;
  return false;
}

async function reviewHead(store, order, review, repo) {
  if (!review) return null;
  const { verificationRunId } = review;
  const { roomId, workOrderId } = order;
  const verifier = await store.getSession(verificationRunId);
  if (verifier?.sessionRole !== VERIFIER_ROLE || verifier.verificationRunId !== verificationRunId
    || verifier.targetWorkOrderId !== workOrderId || verifier.targetWorkOrderRoomId !== roomId) return null;
  const messageId = sanitizeId(`packet_${verificationRunId}`);
  const message = await store.getMessage(verificationRunId, messageId);
  const meta = message?.superMasterVerificationMeta;
  if (message?.messageId !== messageId || message.role !== 'system' || message.senderType !== 'system'
    || meta?.verificationRunId !== verificationRunId || meta.roomId !== roomId || meta.workOrderId !== workOrderId
    || !(Date.parse(message.createdAt) <= Date.parse(review.at))) return null;
  let packet;
  try { packet = JSON.parse(message.content); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    console.warn('[pr-governance] Invalid verification packet.');
    return null;
  }
  return packet?.roomId === roomId && packet.workOrderId === workOrderId && repoSlug(packet.projectRepo) === repo
    && isSha(packet.headSha) ? packet.headSha.toLowerCase() : null;
}

function disposedHook(order, now) {
  const hook = order?.followupHook;
  return hook?.status === 'disposed' && Date.parse(hook.disposition?.at) <= now ? hook : null;
}

function handoffRef(order, now) {
  const hook = disposedHook(order, now);
  const ref = hook?.successorWorkOrder;
  return hook?.disposition.status === 'dispatched_successor' && hook.followupId && ref?.roomId && ref.workOrderId
    && sourceKey(ref) !== sourceKey(order) ? ref : null;
}

async function orderEvidence(store, order, now, repo = repoSlug(order.configSnapshot?.projectRepo || order.projectRepo), handoff = false) {
  const terminal = TERMINAL_STATUSES.has(order.status);
  const hook = order.followupHook;
  const receiptAt = Date.parse(hook?.receivedAt);
  const acknowledged = hook?.status === 'received' && Boolean(hook.receivedMessageId)
    && receiptAt <= now && now - receiptAt < FOLLOWUP_MISSED_CHECK_MS;
  const disposition = disposedHook(order, now)?.disposition;
  const closedHandoff = handoff || (['completed', 'no_action'].includes(disposition?.status) && Boolean(disposition.evidence));
  const review = order.verificationHistory?.findLast(entry => entry.verificationRunId && entry.isolatedVerifier === true
    && Date.parse(entry.at) <= now);
  const sha = await reviewHead(store, order, review, repo);
  const evidence = { handoffMissing: terminal && !acknowledged && !closedHandoff, verdict: sha ? review.verdict : undefined, sha,
    approved: Boolean(sha && repo && review.verificationRunId === order.verificationRunId
      && order.headSha?.toLowerCase() === sha && order.approvedHeadSha?.toLowerCase() === sha && Date.parse(order.humanApprovedAt) <= now
      && !order.pendingHumanApproval && !order.pendingApproval && order.verificationStatus === 'verified'
      && review.verdict === 'verified') };
  const turns = [];
  for (const [hostId, node] of Object.entries(order.nodes || {})) {
    if (OPEN_EXECUTION.has(node?.status)) turns.push([hostId, node.execSessionId, node.turnId]);
  }
  for (const append of order.appends || []) {
    if (!OPEN_EXECUTION.has(append.status)) continue;
    const { hostId, sessionId } = appendTarget(order, append);
    turns.push([hostId, sessionId, append.turnId]);
  }
  const proofs = await Promise.all(turns.map(args => liveExecution(store, order, ...args, now)));
  if (proofs.includes(true)) return { ...evidence, state: 'active' };
  if (proofs.includes(null) || ['preparing', 'verifying', 'reworking'].includes(order.verificationStatus)
    || order.verificationReworkPending || order.continuationReservation
    || hook?.status === 'enqueued' || acknowledged) return { ...evidence, state: 'unknown' };
  const state = terminal ? 'lost'
    : OPEN_EXECUTION.has(order.status) ? 'unconfirmed' : 'unknown';
  return { ...evidence, state };
}

function allowedOrder(current, repo, ref, order) {
  if (!order || order.roomId !== ref.roomId || order.workOrderId !== ref.workOrderId || isInternalWorkOrder(order)
    || repoSlug(order.configSnapshot?.projectRepo || order.projectRepo) !== repo) return false;
  const session = current.sessions.get(ref.roomId);
  const member = current.byMember.get(session?.memberId);
  if (!projectSession(member, session, current.nodes)
    || ((session.kind === 'room' || session.projectRepo) && repoSlug(session.projectRepo) !== repo)) return false;
  const targets = new Set([order.targetHostId, ...(order.targetHostIds || []),
    ...(order.targets || []).map(target => target.hostId), ...Object.keys(order.nodes || {}),
    ...(order.appends || []).map(append => append.targetHostId)].filter(Boolean));
  return [...targets].every(id => allowedTarget(member, current.nodes, id,
    order.configSnapshot?.nodes?.[id]?.workspaceId || order.nodes?.[id]?.workspaceId));
}

async function repositoryEvidence(store, repo, pulls, now, scope = () => scopeFor(store),
  { authorizationOnly = false, openNumbers = new Set(pulls.map(pr => pr.number)), signal } = {}) {
  const rows = [];
  for await (const link of listPublishedRepositoryLinks(store, repo)) {
    signal?.throwIfAborted();
    const order = await store.getWorkOrder(link.roomId, link.workOrderId);
    const ref = handoffRef(order, now);
    const successor = ref && await store.getWorkOrder(ref.roomId, ref.workOrderId);
    rows.push({ link, order, ref, successor });
  }
  // Authorize the collected records against a scope sampled after the source reads.
  signal?.throwIfAborted();
  const current = await scope();
  if (!current.repos.has(repo)) return { reason: 'permission' };
  const byPull = new Map(pulls.map(pr => [pr.number, pr]));
  const groups = new Map();
  const linkedOrders = new Map();
  for (const { link, order, ref, successor } of rows) {
    signal?.throwIfAborted();
    const valid = link.issue.repo === repo && order?.createdAt === link.sourceCreatedAt && allowedOrder(current, repo, link, order);
    const reciprocal = successor?.followupOf;
    const handoff = Boolean(valid && ref && allowedOrder(current, repo, ref, successor) && !isOrderStoppedOrSuperseded(successor)
      && reciprocal?.followupId === order.followupHook.followupId && sourceKey(reciprocal) === sourceKey(order));
    const evidence = valid && !authorizationOnly && link.prNumbers.some(number => byPull.has(number))
      ? await orderEvidence(store, order, now, repo, handoff) : { state: valid ? 'linked' : 'unknown' };
    if (valid) linkedOrders.set(sourceKey(order), { order, numbers: link.prNumbers });
    for (const number of link.prNumbers) {
      if (!groups.has(number)) groups.set(number, []);
      groups.get(number).push({ ...evidence, order: valid ? order : null, issue: valid ? link.issue.number : null,
        ref: valid ? JSON.stringify([link.roomId, link.workOrderId, link.sourceCreatedAt, link.issue.key,
          handoff ? [ref.roomId, ref.workOrderId, successor.createdAt] : null]) : null });
    }
  }
  const byNumber = new Map();
  for (const [number, evidence] of groups) {
    const scored = evidence.map(entry => {
      if ((!authorizationOnly && entry.state !== 'lost') || !entry.order?.supersededAt || !entry.order.supersededBy) return entry;
      const successor = linkedOrders.get(sourceKey(entry.order.supersededBy));
      const replacements = successor?.numbers.filter(pr => pr !== number && openNumbers.has(pr));
      if (replacements?.length !== 1 || successor.numbers.includes(number)
        || !successor.order.continuationOf || sourceKey(successor.order.continuationOf) !== sourceKey(entry.order)) return entry;
      return { ...entry, state: authorizationOnly ? 'linked' : 'disposed',
        replacement: replacements[0], handoffMissing: false };
    });
    const state = ['unknown', 'active', 'unconfirmed', 'lost', 'disposed', 'linked']
      .find(state => scored.some(entry => entry.state === state));
    const replacements = new Set(scored.map(entry => entry.replacement).filter(Boolean));
    const key = evidence.every(entry => entry.ref) ? createHash('sha256')
      .update(JSON.stringify(evidence.map(entry => entry.ref).sort())).digest('hex') : null;
    byNumber.set(number, { state, key, handoffMissing: scored.some(entry => entry.handoffMissing),
      issues: [...new Set(scored.map(entry => entry.issue).filter(Number.isSafeInteger))],
      ...((state === 'disposed' || authorizationOnly) && replacements.size === 1 ? { replacement: [...replacements][0] } : {}),
      ...(evidence.some(entry => entry.sha === byPull.get(number)?.sha && entry.approved)
        ? { mergeEvidence: 'review_and_approval' } : {}),
      criticBlocked: evidence.some(entry => entry.sha === byPull.get(number)?.sha
        && ['rejected', 'escalated'].includes(entry.verdict)) });
  }
  return { byNumber };
}

module.exports = { scopeFor, repositoryEvidence, orderEvidence };
