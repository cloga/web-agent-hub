'use strict';

const { normalizeGithubRepo } = require('./githubRepoAddress');
const { createGitHubIssueReader } = require('./githubIssueEvidence');
const { isHostOnline } = require('./hostCapacity');
const { PROJECT_COORDINATOR_ROLE } = require('./protocol');
const { classifyWorkOrder, isInternalWorkOrder, isStopped } = require('./workOrderInbox');
const { isRetiredWorkOrder, isCurrentMergedDelivery } = require('./humanBoundaryGate');
const { ledgerEvidenceFor, redactLedgerText } = require('./workOrderLedgerEvidence');

function redact(value) {
  if (typeof value !== 'string') return '';
  return redactLedgerText(value.replace(/\p{Cf}/gu, '').replace(/\p{Cc}/gu, ' '))
    .replace(/\b[\w.-]*(?:password|secret|token|api[_-]?key)["']?\s*[:=]\s*\[redacted\]/gi, '[redacted]')
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|eyJ)[\w.-]+/g, '[redacted]')
    // GitHub repository normalization lowercases the JWT prefix before this check.
    .replace(/\beyj[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]')
    .replace(/\b(?:(?:10|127)\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b|::1\b/g, '[redacted]')
    .replace(/[^\s@]+@[^\s@]+/g, '[redacted]')
    .replace(/\s+/g, ' ').trim();
}

const excerpt = (value, length) => Array.from(redact(value)).slice(0, length).join('');

function identity(order) {
  const delivery = order.deliverySummary || order.ledgerEvidence?.deliverySummary || ledgerEvidenceFor(order).deliverySummary;
  const project = order.configSnapshot?.projectRepo || order.projectRepo;
  const repo = normalizeGithubRepo(project?.repo || project || delivery?.repo || order.repo);
  const prNumber = delivery?.prNumber ?? order.mergeState?.prNumber ?? order.prNumber;
  return { repo, prNumber: Number.isSafeInteger(prNumber) && prNumber > 0 ? prNumber : null };
}

function orderItem({ order, id, status, repo, prNumber, updatedAt, title }, detail = false) {
  const blocker = status === 'blocked' && excerpt(order.escalationMeta?.whyNotSelfHealable || order.blocker
    || order.blockedReason || order.triageReason || order.dependencyState?.reason || order.error
    || order.nodes?.[order.targetHostId]?.error || order.escalationMeta?.blockerCategory, detail ? 240 : 72);
  return {
    id, status, title: Array.from(title).slice(0, detail ? 160 : 72).join(''), updatedAt,
    ...(repo && { repo }), ...(prNumber && { prNumber }), ...(blocker && { blocker }),
    ...(detail && {
      summary: excerpt(order.summary, 320),
      verificationStatus: excerpt(order.verificationStatus, 40),
    }),
  };
}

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

async function orderSummary({ sessions, member, store, nodes, canMemberSeeWorkOrder, query }, repos) {
  const rooms = [...(await sessions()).values()]
    .filter(s => s.kind === 'room' || s.isSuperMaster || s.sessionRole === PROJECT_COORDINATOR_ROLE)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const counts = { active: 0, pending: 0, blocked: 0, closed: 0 };
  const items = [];
  const exact = query.workOrderId;
  const scan = exact ? rooms : rooms.slice(0, 24);
  const maxOrders = query.detailRequested ? 200 : 100;
  const abortSignal = AbortSignal.timeout(4000);
  let truncated = rooms.length > scan.length;
  for (let i = 0; i < scan.length; i += 6) {
    // Legacy list projections omit queuedDispatchSpec and top-level workspace ACLs.
    const batch = scan.slice(i, i + 6);
    const lists = await Promise.all(batch.map(async s => {
      if (exact) {
        const order = await store.getWorkOrder(s.sessionId, exact, { readOnly: true, abortSignal });
        return order?.workOrderId === exact ? [order] : [];
      }
      return store.listWorkOrders(s.sessionId, maxOrders, { projection: member.role === 'owner' ? 'summary' : 'full', abortSignal });
    }));
    for (const [index, orders] of lists.entries()) {
      if (orders.length >= maxOrders) truncated = true;
      for (const order of orders) {
        const scoped = !order.hostId && (order.workspaceId || order.targetWorkspaceId)
          ? { ...order, hostId: order.targetHostId || batch[index].hostId } : order;
        if (isInternalWorkOrder(order) || !canMemberSeeWorkOrder(member, scoped, nodes)) continue;
        if (typeof order.workOrderId !== 'string' || !/^[\w.-]{1,80}$/.test(order.workOrderId)
          || redact(order.workOrderId) !== order.workOrderId) continue;
        const { repo, prNumber } = identity(order);
        if (query.detailRequested && repo && (redact(repo) !== repo || (member.role !== 'owner' && !repos.has(repo)))) continue;
        const status = bucket(order);
        counts[status]++;
        const at = Date.parse(order.updatedAt || order.createdAt);
        items.push({ order, id: order.workOrderId, status, at: at || 0, repo, prNumber,
          updatedAt: Number.isFinite(at) ? new Date(at).toISOString() : null });
      }
    }
  }
  items.sort((a, b) => b.at - a.at);
  const activity = new Map();
  for (const { repo, prNumber, at } of items) {
    if (!repo) continue;
    if (query.prNumber && query.prNumber === prNumber) activity.set(repo, Number.MAX_SAFE_INTEGER);
    else if (!activity.has(repo)) activity.set(repo, at);
  }
  const total = items.length;
  if (!query.workOrderStatus && !exact && !query.keyword && !query.includeDetails) {
    const top = ['blocked', 'pending', 'active'].flatMap(key => items.filter(i => i.status === key).slice(0, 2))
      .map(({ id, status }) => ({ id, status }));
    return { activity, workOrders: { total, counts, top, truncated: truncated || top.length < total - counts.closed } };
  }
  const matches = items.filter(item => {
    if (query.workOrderStatus && query.workOrderStatus !== 'all' && item.status !== query.workOrderStatus) return false;
    item.title = redact(item.order.title);
    return !query.keyword || [item.id, item.title, item.repo, item.prNumber ? `#${item.prNumber}` : '']
      .some(field => field?.toLowerCase().includes(query.keyword));
  });
  if (exact) {
    return { activity, workOrders: { detail: matches.length === 1 ? orderItem(matches[0], true) : null } };
  }
  const matched = matches.length;
  const workOrders = { total, counts, matched, items: matches.slice(0, query.limit).map(item => orderItem(item)),
    truncated: truncated || matched > query.limit };
  if (query.workOrderStatus === 'blocked' && matched) workOrders.oldestBlocked = matches.at(-1).updatedAt;
  return { activity, workOrders };
}

async function accessibleRepos({ hosts, member, allowedHost, nodes, now, filterWorkspaceTreeForMember }) {
  const repos = new Set();
  for (const h of await hosts()) {
    const node = nodes.get(h.hostId);
    if (!allowedHost(h.hostId) || (!node && !isHostOnline(h, now))) continue;
    for (const ws of filterWorkspaceTreeForMember(h.workspaceTree, member, node)) {
      if (!ws?.workspaceId || typeof ws.path !== 'string' || !ws.path.trim()
        || !['github.com', 'ssh.github.com'].includes(ws.git?.remoteHost)) continue;
      const repo = normalizeGithubRepo(ws.git.repo);
      if (repo && redact(repo) === repo) repos.add(repo);
    }
  }
  return repos;
}

async function pullRequests(repos, activity, query) {
  if (!repos.size) return { sectionStatus: 'unavailable' };
  const signal = AbortSignal.timeout(4000);
  const ranked = query.repo ? [query.repo] : [...repos].sort((a, b) =>
    (activity.get(b) ?? -1) - (activity.get(a) ?? -1) || a.localeCompare(b));
  const results = await Promise.all(ranked.slice(0, 2).map(async repo => {
    const snapshot = await createGitHubIssueReader(repo, { signal }).listPullRequests({
      state: query.prState, prNumber: query.prNumber, limit: 3, includeChecks: true,
    });
    if (!snapshot.ok) return { repo, status: snapshot.prNotFound ? 'not_found' : 'unavailable' };
    return {
      repo, status: 'ok', count: snapshot.prs.length, truncated: snapshot.truncated,
      items: snapshot.prs.map(({ number, headSha, ciStatus, ciSummary, title, state, isDraft, updatedAt }) => ({
        number, headSha, ciStatus, ciSummary,
        ...(query.detailRequested && { title: excerpt(title, 120), state, isDraft, updatedAt: new Date(updatedAt).toISOString() }),
      })),
    };
  }));
  // PR numbers are repository-local. Only a confirmed hit makes a sibling PR 404 immaterial.
  const snapshots = query.prNumber && !query.repo && results.some(s => s.count > 0)
    ? results.filter(s => s.status !== 'not_found') : results;
  return { pullRequests: snapshots, repoCount: ranked.length,
    ...(snapshots.some(s => s.status !== 'ok') && { sectionStatus: 'unavailable' }) };
}

async function workOrdersAndPrs(ctx) {
  const { query } = ctx;
  const [repoResult, sessionResult] = await Promise.allSettled([accessibleRepos(ctx), ctx.sessions()]);
  const repos = repoResult.value || new Set();
  const forbidden = query.repo && repoResult.status === 'fulfilled' && !repos.has(query.repo);
  if (query.detailRequested && forbidden) return { sectionStatus: 'forbidden' };
  const orders = sessionResult.status === 'fulfilled' ? await orderSummary(ctx, repos) : null;
  if (query.workOrderId && orders && !orders.workOrders.detail) return { workOrders: orders.workOrders };
  const prs = forbidden ? { sectionStatus: 'forbidden' } : await pullRequests(repos, orders?.activity || new Map(), query);
  return { ...prs, ...(orders ? { workOrders: orders.workOrders } : { sectionStatus: 'unavailable' }) };
}

module.exports = { workOrdersAndPrs };
