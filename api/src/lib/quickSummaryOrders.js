'use strict';

const { normalizeGithubRepo } = require('./githubRepoAddress');
const { createGitHubIssueReader } = require('./githubIssueEvidence');
const { isHostOnline } = require('./hostCapacity');
const { PROJECT_COORDINATOR_ROLE } = require('./protocol');
const { classifyWorkOrder, isInternalWorkOrder, isStopped } = require('./workOrderInbox');
const { isRetiredWorkOrder, isCurrentMergedDelivery } = require('./humanBoundaryGate');

function bucket(order) {
  if (order.closed === true || order.closedAt || order.humanResolvedAt || isStopped(order)
    || isRetiredWorkOrder(order)) return 'closed';
  const state = classifyWorkOrder(order);
  // A bare blocked status also lands in the completed digest; distinguish it from a settled delivery.
  if (state === 'completed_digest' && (order.verificationStatus === 'verified' || isCurrentMergedDelivery(order))) return 'closed';
  if (['blocked', 'queued_blocked', 'escalated'].includes(order.status)) return 'blocked';
  if (['queued', 'waiting', 'pending'].includes(order.status)) return 'pending';
  return state === 'needs_decision' ? 'pending' : state === 'in_flight' ? 'active' : 'closed';
}

async function orderSummary({ sessions, member, store, nodes, canMemberSeeWorkOrder }) {
  const rooms = [...(await sessions()).values()]
    .filter(s => s.kind === 'room' || s.isSuperMaster || s.sessionRole === PROJECT_COORDINATOR_ROLE)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const counts = { active: 0, pending: 0, blocked: 0, closed: 0 };
  const items = [];
  let truncated = rooms.length > 24;
  for (let i = 0; i < Math.min(rooms.length, 24); i += 6) {
    // Legacy list projections omit queuedDispatchSpec and top-level workspace ACLs.
    const lists = await Promise.all(rooms.slice(i, i + 6).map(s =>
      store.listWorkOrders(s.sessionId, 100, { projection: member.role === 'owner' ? 'summary' : 'full' })));
    for (const orders of lists) {
      if (orders.length >= 100) truncated = true;
      for (const order of orders) {
        if (isInternalWorkOrder(order) || !canMemberSeeWorkOrder(member, order, nodes)) continue;
        const status = bucket(order);
        counts[status]++;
        if (status !== 'closed') items.push({ id: order.workOrderId, status, at: Date.parse(order.updatedAt || order.createdAt) || 0 });
      }
    }
  }
  items.sort((a, b) => b.at - a.at);
  const top = ['blocked', 'pending', 'active'].flatMap(key => items.filter(i => i.status === key).slice(0, 2))
    .map(({ id, status }) => ({ id, status }));
  return { total: items.length + counts.closed, counts, top, truncated: truncated || top.length < items.length };
}

async function pullRequests({ hosts, member, query, allowedHost, nodes, now, filterWorkspaceTreeForMember }) {
  const repos = new Set();
  for (const h of await hosts()) {
    const node = nodes.get(h.hostId);
    if (!allowedHost(h.hostId) || (!node && !isHostOnline(h, now))) continue;
    for (const ws of filterWorkspaceTreeForMember(h.workspaceTree, member, node)) {
      if (!ws?.workspaceId || typeof ws.path !== 'string' || !ws.path.trim()
        || !['github.com', 'ssh.github.com'].includes(ws.git?.remoteHost)) continue;
      const repo = normalizeGithubRepo(ws.git.repo);
      if (repo && (!query.repo || query.repo === repo)) repos.add(repo);
    }
  }
  if (!repos.size) return { sectionStatus: query.repo ? 'forbidden' : 'unavailable' };
  const signal = AbortSignal.timeout(4000);
  const snapshots = await Promise.all([...repos].sort().slice(0, 2).map(async repo => {
    const snapshot = await createGitHubIssueReader(repo, { signal }).listPullRequests({ state: 'open', limit: 3, includeChecks: true });
    if (!snapshot.ok) return { repo, status: 'unavailable' };
    return {
      repo, status: 'ok', count: snapshot.prs.length, truncated: snapshot.truncated,
      items: snapshot.prs.map(({ number, headSha, ciStatus, ciSummary }) => ({ number, headSha, ciStatus, ciSummary })),
    };
  }));
  return { pullRequests: snapshots, repoCount: repos.size,
    ...(snapshots.some(s => s.status !== 'ok') && { sectionStatus: 'unavailable' }) };
}

async function workOrdersAndPrs(ctx) {
  const [orders, prs] = await Promise.allSettled([orderSummary(ctx), pullRequests(ctx)]);
  return {
    ...prs.value,
    ...(orders.status === 'fulfilled' && { workOrders: orders.value }),
    ...((orders.status === 'rejected' || prs.status === 'rejected') && { sectionStatus: 'unavailable' }),
  };
}

module.exports = { workOrdersAndPrs };
