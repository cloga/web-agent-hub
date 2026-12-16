'use strict';

const { canMemberAccessAgentNode, canMemberAccessSession } = require('./auth');
const { isHostOnline, isHostExecutionHealthy, normalizeHostCapacity, HOST_ONLINE_TTL_MS } = require('./hostCapacity');
const { canMemberAccessSessionRecord, canAccessWorkOrder, workOrderTargetIds } = require('./workOrderVisibility');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const { LEAD_TRIAGE_ROLE } = require('./leadTriage');
const { classifyWorkOrder, inboxRepo, pullRequestKey, isInternalWorkOrder } = require('./workOrderInbox');
const { sanitizeId } = require('./protocol');

const MAX_BYTES = 48 * 1024;
const DAY_MS = 86_400_000;
const ACTIVE = new Set(['running', 'preparing', 'retrying', 'reworking']);
const QUEUED = new Set(['queued', 'queued_blocked']);
const COMPLETE = new Set(['done', 'completed', 'verified']);
const CONFLICTS = new Set(['conflict_paths', 'conflict_scope']);
const DETAILS = [['activeWork', 'activeOverflowCount', 8], ['queuedWork', 'queuedOverflowCount', 8],
  ['recentCompleted', 'recentOverflowCount', 3]];
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const id = (value) => typeof value === 'string' && value.length > 0 && value === sanitizeId(value);
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const iso = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString() : null;

function label(value, limit, fallback) {
  if (typeof value !== 'string') return fallback;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  // Titles and display labels are user-facing, but never echo likely credentials or local paths.
  if (/(?:\b[A-Z]:[\\/]|\\\\|(?:^|[\s('"`])\/[^\s/]+\/|~[\\/]|https?:\/\/|[\w.+-]+@[\w.-]+\.|(?:bearer\s+|(?:token|secret|password|api[_-]?key)\s*[:=])|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]+|-----BEGIN)/i.test(text)) {
    return fallback;
  }
  return text.slice(0, limit) || fallback;
}

function projectLoad(hb, now, online) {
  const load = hb.load;
  const sampledAt = iso(load?.sampledAt);
  const age = sampledAt ? now - Date.parse(sampledAt) : Infinity;
  const pct = (n) => typeof n === 'number' && n >= 0 && n <= 100 ? Math.round(n) : null;
  const valid = online && age >= 0 && age < HOST_ONLINE_TTL_MS;
  const cpuPct = valid ? pct(load?.cpuPct) : null;
  const memPct = valid ? pct(load?.memPct) : null;
  const group = load?.machineGroupId ?? hb.machineGroupId;
  const machineGroupId = typeof group === 'string'
    && /^(?:group_)?[a-f0-9]{16,64}$|^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(group) ? group : null;
  return { cpuPct, memPct, fresh: cpuPct !== null || memPct !== null, sampledAt, machineGroupId };
}

function projectHost(hostId, node, hb, member, now, isUpdateAvailable) {
  const lastSeenAt = iso(hb.lastSeenAt);
  const reachable = lastSeenAt && Date.parse(lastSeenAt) <= now && isHostOnline(hb, now);
  const adapterType = [hb.adapterType, node?.adapterType].find((type) => type === 'copilot-cli' || type === 'dsh') || 'unknown';
  const healthy = isHostExecutionHealthy(hb, { requireSdk: adapterType === 'copilot-cli' });
  const online = Boolean(reachable && healthy);
  const capacity = normalizeHostCapacity(hb);
  const hidden = member.role !== 'owner' ? (node?.hiddenWorkspaces?.[member.memberId] || []) : [];
  const pushReports = Array.isArray(hb.workspaceTree)
    ? hb.workspaceTree.flatMap((ws) => ws && !hidden.includes(ws.workspaceId) ? [ws.git?.pushHealth] : [])
    : [];
  const pushHealthSummary = online ? ['blocked', 'warning', 'ok'].find((status) => pushReports.includes(status)) || 'unknown' : 'unknown';
  const version = /^v?\d{1,8}\.\d{1,8}\.\d{1,8}(?:-[a-z\d.-]{1,16})?$/i.test(hb.version || '') ? hb.version : null;
  return {
    hostId, displayName: label(node?.displayName, 64, hostId), adapterType, online, lastSeenAt,
    health: online ? 'ok' : reachable ? 'degraded' : 'unknown',
    version, updateAvailable: isUpdateAvailable(adapterType, hb), pushHealthSummary,
    busy: Boolean(online && capacity.busy), activeTurnsCount: online ? capacity.activeTurnsCount : null,
    queuedTurnsCount: online && hb.queuedTurnsCount != null ? capacity.queuedTurnsCount ?? null : null,
    load: projectLoad(hb, now, online), otherActiveTurnsCount: 0,
    activeWork: [], activeOverflowCount: 0, queuedWork: [], queuedOverflowCount: 0,
    recentCompleted: [], recentOverflowCount: 0,
  };
}

function projectTask(order, owner) {
  const repo = inboxRepo(order) || inboxRepo(owner);
  const prKey = pullRequestKey(inboxRepo(order) ? order : { ...order, projectRepo: repo });
  const prNumber = prKey ? Number(prKey.split('#').at(-1)) : null;
  return {
    workOrderId: order.workOrderId, roomId: owner.sessionId, title: label(order.title, 132, '未命名工单'),
    repo: repo && repo.length <= 120 ? repo : null, prNumber,
    prUrl: prNumber && repo.length <= 120 ? `https://github.com/${repo}/pull/${prNumber}` : null,
  };
}

function assignOrder(order, owner, hosts, sessions, counts, now) {
  if (order.stoppedAt || order.supersededBy || order.revokedAt || order.humanResolvedAt) return;
  let task;
  const details = () => task ||= projectTask(order, owner);
  let running = false;
  let queued = false;
  const run = (host, role, stageLabel, startedAt, sessionId) => {
    const session = sessions.get(sessionId);
    host.activeWork.push({
      ...details(), role, stageLabel, currentRunStartedAt: iso(startedAt), createdAt: iso(order.createdAt),
      ...(session && session.hostId === host.hostId ? { execSessionId: sessionId } : {}),
    });
  };
  const recent = (host, completedAt, outcome) => {
    const timestamp = Date.parse(completedAt);
    if (timestamp <= now && now - timestamp < DAY_MS) host.recentCompleted.push({ ...details(), completedAt, outcome });
  };
  const verifier = hosts.get(order.verifierHostId);
  if (verifier && order.verificationStatus === 'verifying') {
    counts.verifyingCount++;
    run(verifier, 'verifier', '独立审校中', order.verificationStartedAt || order.verificationDispatchedAt, order.verifierSessionId);
  }
  const verified = order.verificationStatus === 'verified';
  if (verified && verifier) recent(verifier, iso(order.verifiedAt), 'verified');
  for (const hostId of workOrderTargetIds(order)) {
    const host = hosts.get(hostId);
    if (!host) continue;
    const node = order.nodes?.[hostId];
    const append = (order.appends || []).findLast((item) => item.targetHostId === hostId && ACTIVE.has(item.status));
    const target = order.targets?.find((item) => item.hostId === hostId);
    const runStatus = append?.status || node?.status
      || (target?.status && target.status !== 'pending' ? target.status : order.status);
    if (ACTIVE.has(runStatus)) {
      running = true;
      const rework = ['retrying', 'reworking'].includes(runStatus) || order.verificationReworkPending || append?.rework === true;
      run(host, 'executor', rework ? '自动返工中' : runStatus === 'preparing' ? '准备中' : '开发中',
        append ? append.startedAt : node?.startedAt || (runStatus === 'running' ? order.startedAt : null),
        append?.execSessionId || node?.execSessionId || target?.sessionId || order.execSessionId);
    } else if (QUEUED.has(order.status)) {
      queued = true;
      const blockers = order.dependencyState?.blockers;
      const conflict = Array.isArray(blockers) && blockers.some((blocker) => CONFLICTS.has(blocker?.kind));
      host.queuedWork.push({ ...details(), createdAt: iso(order.createdAt), waitReason: conflict ? '等待路径冲突解除'
        : order.status === 'queued_blocked' ? '等待前置工单' : '等待调度' });
    } else if ((verified || COMPLETE.has(node?.status || order.status)) && host !== (verified ? verifier : null)) {
      const completedAt = (verified && order.verifiedAt) || node?.completedAt || node?.finishedAt || order.completedAt || order.finishedAt;
      recent(host, iso(completedAt), verified ? 'verified' : 'completed');
    }
  }
  counts.runningWorkOrdersCount += Number(running);
  counts.queuedWorkOrdersCount += Number(queued);
  counts.needsDecisionCount += Number(classifyWorkOrder(order) === 'needs_decision');
}

function fitDashboard(generatedAt, summary, visible) {
  const snapshot = { ok: true, generatedAt, summary, agents: [], agentsOverflowCount: visible.length };
  const cardBudget = MAX_BYTES - (visible.some((agent) => agent.activeWork.length) ? 8 * 1024 : 0);
  let used = bytes(snapshot);
  for (const agent of visible) {
    const compact = { ...agent };
    for (const [field, overflow] of DETAILS) {
      compact[field] = [];
      compact[overflow] = agent[field].length;
    }
    const cost = bytes(compact) + 1;
    if (used + cost > cardBudget) break;
    snapshot.agents.push(compact);
    snapshot.agentsOverflowCount--;
    used += cost;
  }
  // Reserve card space, then distribute detail at each priority round-robin.
  for (const [field, overflow, limit] of DETAILS) {
    for (let i = 0; i < limit; i++) {
      for (let j = 0; j < snapshot.agents.length; j++) {
        const item = visible[j][field][i];
        const card = snapshot.agents[j];
        if (!item || card[overflow] !== visible[j][field].length - i) continue;
        const cost = bytes(item) + 1;
        if (used + cost > MAX_BYTES) continue;
        card[field].push(item);
        card[overflow]--;
        used += cost;
      }
    }
  }
  return snapshot;
}

async function buildAgentDashboard(store, member, now, isUpdateAvailable) {
  const [nodeList, heartbeatList, sessionList] = await Promise.all([
    store.listAgentNodes(), store.listHosts(), store.listSessionsForMember(member.memberId, member.role === 'owner'),
  ]);
  const nodes = new Map(nodeList.map((node) => [node.agentId, node]));
  const heartbeats = new Map(heartbeatList.map((hb) => [hb.hostId, hb]));
  const hosts = new Map();
  for (const hostId of new Set([...nodes.keys(), ...heartbeats.keys()])) {
    if (!hostId || !id(hostId) || !canMemberAccessAgentNode(member, hostId, nodes.get(hostId))) continue;
    hosts.set(hostId, projectHost(hostId, nodes.get(hostId), heartbeats.get(hostId) || {}, member, now, isUpdateAvailable));
  }
  const sessions = new Map(sessionList.filter((session) => id(session.sessionId)
    && canMemberAccessSessionRecord(member, session, nodes)
    && canMemberAccessSession(member, session, nodes.get(session.hostId), nodes)).map((session) => [session.sessionId, session]));
  const owners = [...sessions.values()].filter((session) => (session.kind === 'room' || session.isSuperMaster)
    && ![VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(session.sessionRole));
  const counts = { runningWorkOrdersCount: 0, verifyingCount: 0, queuedWorkOrdersCount: 0, needsDecisionCount: 0 };
  for (let start = 0; start < owners.length; start += 8) {
    await Promise.all(owners.slice(start, start + 8).map(async (owner) => {
      const orders = await store.listWorkOrders(owner.sessionId, 200, { includeAll: true, projection: 'summary', allowBlobRead: false });
      for (const order of orders) {
        if (order.roomId !== owner.sessionId || !order.workOrderId || !id(order.workOrderId) || isInternalWorkOrder(order)
          || !canAccessWorkOrder(member, order, nodes)) continue;
        assignOrder(order, owner, hosts, sessions, counts, now);
      }
    }));
  }
  const sorted = [...hosts.values()];
  const tie = (a, b) => compareText(a.roomId, b.roomId) || compareText(a.workOrderId, b.workOrderId) || compareText(a.role, b.role);
  for (const host of sorted) {
    host.busy ||= host.online && host.activeWork.length > 0;
    host.otherActiveTurnsCount = Math.max(0, (host.activeTurnsCount ?? 0) - host.activeWork.length);
    host.activeWork.sort((a, b) => compareText(b.currentRunStartedAt || '', a.currentRunStartedAt || '') || tie(a, b));
    host.queuedWork.sort((a, b) => compareText(a.createdAt || '', b.createdAt || '') || tie(a, b));
    host.recentCompleted.sort((a, b) => compareText(b.completedAt, a.completedAt) || tie(a, b));
  }
  const rank = (host) => host.online ? (host.busy ? 0 : 1) : 2;
  sorted.sort((a, b) => rank(a) - rank(b) || compareText(a.hostId, b.hostId));
  const onlineCount = sorted.filter((agent) => agent.online).length;
  const workingCount = sorted.filter((agent) => agent.online && agent.busy).length;
  const summary = { totalAgents: sorted.length, onlineCount, workingCount, idleCount: onlineCount - workingCount,
    offlineCount: sorted.length - onlineCount, ...counts };
  return fitDashboard(new Date(now).toISOString(), summary, sorted);
}

module.exports = { buildAgentDashboard };
