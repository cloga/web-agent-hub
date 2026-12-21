'use strict';

const crypto = require('node:crypto');
const { canMemberAccessAgentNode, canMemberAccessSession, loadMembers } = require('./auth');
const { normalizeRepo, premergeReadTokenForRepo } = require('./githubAuth');
const { HOST_ONLINE_TTL_MS } = require('./hostCapacity');
const { hasLiveWork, hasPendingMergeReceipt, isInternalWorkOrder } = require('./workOrderInbox');
const { isOperationalWorkOrderOwner } = require('./workOrderOwnerSession');
const { LEAD_TRIAGE, LEAD_TRIAGE_ROLE } = require('./leadTriage');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const { createGitHubIssueReader } = require('./githubIssueEvidence');
const { roomSweepSignal } = require('./roomSweepDeadline');
const { sendToGroup } = require('./webPubSub');
const { runningMergeScope, reconcileRunningMergedOrder } = require('./workOrderMergeReconciliation');
const projectPatrol = require('./projectPatrolWake');
const { projectRepos } = require('./projects');
const throughputWake = require('./superMasterThroughputWake');
const { currentInconclusiveState, INCONCLUSIVE_STATUSES, workOrderGeneration } = require('./dueWorkOrderSweep');
const { hasHumanBoundary, HUMAN_TIER } = require('./humanBoundaryGate');
const {
  TICK_MS, reserveProbe, classifyWork, projectTriage, stampBlockedWork, triageResponsibility, triageBinding,
} = require('./prGovernanceTriage');

const PATROL_INTERVAL_MS = TICK_MS;
const PATROL_LEASE_MS = 4 * 60 * 1000;
const COOPERATIVE_PATROL_LEASE_MS = 30_000;
const READY_GATE_UNHANDLED_MS = 30 * 60 * 1000;
const DEFAULT_PER_PAGE = 100;
const DEFAULT_MAX_PAGES_PER_RUN = 50;
const DEFAULT_CHECK_PER_PAGE = 100;
const DEFAULT_MAX_CHECK_PAGES = 10;
const DEFAULT_REQUEST_TIMEOUT_MS = 8500;
const CAS_ATTEMPTS = 8;
const MAX_RUNNING_MERGE_READS = 4;
const MAX_PROJECT_STALLS_PER_REPO = 6;

const GITHUB_API_ORIGIN = 'https://api.github.com';
const GITHUB_WEB_ORIGIN = 'https://github.com';
const ALLOWED_GITHUB_HOSTS = new Set(['github.com', 'ssh.github.com']);
const PR_URL_RE = /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]*\/[a-z0-9._-]+)\/pull\/([1-9]\d*)\/?(?:[?#]\S*)?$/i;
const PENDING_CHECK_STATES = new Set(['queued', 'in_progress', 'pending', 'requested', 'waiting']);
const FAILED_CHECK_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure', 'action_required', 'cancelled']);

const READBACK_STATES = Object.freeze({
  COMPLETE: 'complete',
  UNREADABLE: 'unreadable',
  PERMISSION_DENIED: 'permission_denied',
});

const UNMANAGED_MILESTONES = Object.freeze([
  Object.freeze({ key: '2h', thresholdMs: 2 * 60 * 60 * 1000 }),
  Object.freeze({ key: '24h', thresholdMs: 24 * 60 * 60 * 1000 }),
  Object.freeze({ key: '48h', thresholdMs: 48 * 60 * 60 * 1000 }),
]);

const GOVERNANCE_POLICY = Object.freeze({
  zeroModelCalls: true,
  readOnlyGitHub: true,
  autoClaimUnlinked: false,
  autoWriteBackGitHub: false,
  autoCloseByAge: false,
  autoRedispatch: false,
  triageAdvisoryOnly: true,
  maxPrCountCap: null,
  patrolIntervalMinutes: 15,
  unmanagedMilestoneHours: Object.freeze([2, 24, 48]),
  readyGateUnhandledMinutes: 30,
});

const memoryTables = new WeakMap();

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function scopeHashOf(memberId) {
  return sha256Hex(`member:${String(memberId || '')}`).slice(0, 40);
}

function repoHashOf(repo, length = 40) {
  return sha256Hex(`repo:${String(repo || '').toLowerCase()}`).slice(0, length);
}

function prRowKey(prNumber) {
  return `pr_${String(prNumber).padStart(10, '0')}`;
}

function prPartitionKey(scopeHash, repo) {
  return `pr_gov_pr_${scopeHash}_${repoHashOf(repo, 24)}`;
}

function headPartitionKey(scopeHash, repo) {
  return `pr_gov_head_${scopeHash}_${repoHashOf(repo, 24)}`;
}

function headRowKey(pr) {
  return `${prRowKey(pr.prNumber)}_${pr.headSha}`;
}

function repoPartitionKey(scopeHash) {
  return `pr_gov_repo_${scopeHash}`;
}

function escapeOdata(value) {
  return String(value || '').replace(/'/g, "''");
}

function isFullSha(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
}

function isValidIso(value) {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
}

function matchesUrl(actual, expected) {
  return typeof actual === 'string' && actual.toLowerCase() === expected.toLowerCase();
}

function isCasConflict(error) {
  return error && (error.statusCode === 409 || error.statusCode === 412);
}

function createMemoryTableEmulator() {
  const rows = new Map();
  let version = 0;
  const makeError = (statusCode) => Object.assign(new Error(`MemoryGovernanceTable ${statusCode}`), { statusCode });
  const keyOf = (pk, rk) => `${pk}\u0000${rk}`;
  return {
    async getEntity(pk, rk) {
      const row = rows.get(keyOf(pk, rk));
      if (!row) throw makeError(404);
      return structuredClone(row);
    },
    async createEntity(entity) {
      const key = keyOf(entity.partitionKey, entity.rowKey);
      if (rows.has(key)) throw makeError(409);
      rows.set(key, { ...structuredClone(entity), etag: String(++version) });
    },
    async updateEntity(entity, _mode, { etag } = {}) {
      const key = keyOf(entity.partitionKey, entity.rowKey);
      const current = rows.get(key);
      if (!current) throw makeError(404);
      if (etag && current.etag !== etag) throw makeError(412);
      rows.set(key, { ...structuredClone(entity), etag: String(++version) });
    },
    async deleteEntity(pk, rk, opts) {
      const key = keyOf(pk, rk);
      const current = rows.get(key);
      if (!current) throw makeError(404);
      if (opts?.etag && current.etag !== opts.etag) throw makeError(412);
      rows.delete(key);
    },
    listEntities({ queryOptions } = {}) {
      const filter = String(queryOptions?.filter || '');
      const pkMatch = /PartitionKey eq '([^']+)'/.exec(filter);
      return (async function* () {
        const candidates = [...rows.values()].sort((a, b) =>
          (a.partitionKey < b.partitionKey ? -1 : a.partitionKey > b.partitionKey ? 1 : 0)
          || (a.rowKey < b.rowKey ? -1 : a.rowKey > b.rowKey ? 1 : 0));
        for (const row of candidates) {
          if (pkMatch && row.partitionKey !== pkMatch[1]) continue;
          yield structuredClone(row);
        }
      }());
    },
  };
}

async function openGovernanceTable(store, { readOnly = false } = {}) {
  if (store?.sessionsTable) {
    if (!readOnly && typeof store._ensureInit === 'function') await store._ensureInit();
    return store.sessionsTable;
  }
  let table = memoryTables.get(store);
  if (!table) {
    table = createMemoryTableEmulator();
    memoryTables.set(store, table);
  }
  return table;
}

async function readJsonEntity(table, partitionKey, rowKey) {
  try {
    const entity = await table.getEntity(partitionKey, rowKey);
    return { entity, value: entity?.payloadJson ? JSON.parse(entity.payloadJson) : null };
  } catch (error) {
    if (error?.statusCode === 404) return { entity: null, value: null };
    throw error;
  }
}

async function listJsonEntities(table, partitionKey) {
  const filter = `PartitionKey eq '${escapeOdata(partitionKey)}'`;
  const results = [];
  for await (const entity of table.listEntities({ queryOptions: { filter } })) {
    if (entity?.payloadJson) {
      results.push({ entity, value: JSON.parse(entity.payloadJson) });
    }
  }
  return results;
}

async function casMutateJsonEntity(table, partitionKey, rowKey, mutate) {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
    const { entity, value } = await readJsonEntity(table, partitionKey, rowKey);
    const decision = mutate(value ? structuredClone(value) : null);
    if (!decision || decision.abort) {
      return { written: false, value, result: decision?.result ?? null };
    }
    const nextValue = decision.value;
    const record = { partitionKey, rowKey, payloadJson: JSON.stringify(nextValue) };
    try {
      if (entity) {
        await table.updateEntity(record, 'Replace', { etag: entity.etag });
      } else {
        await table.createEntity(record);
      }
      return { written: true, value: nextValue, result: decision.result ?? null };
    } catch (error) {
      if (!isCasConflict(error)) throw error;
    }
  }
  throw new Error(`PR governance storage CAS contention on ${partitionKey}/${rowKey}.`);
}

async function deleteJsonEntity(table, partitionKey, rowKey, etag) {
  try {
    await table.deleteEntity(partitionKey, rowKey, etag ? { etag } : undefined);
    return true;
  } catch (error) {
    if (error?.statusCode === 404 || error?.statusCode === 412) return false;
    throw error;
  }
}

function registeredWorkspaceRepo(ws) {
  if (!ws?.workspaceId || typeof ws.path !== 'string' || !ws.path.trim()) return '';
  return ALLOWED_GITHUB_HOSTS.has(String(ws.git?.remoteHost || '').trim().toLowerCase())
    ? normalizeRepo(ws.git?.repo) : '';
}

function filterWorkspacesForMember(tree, member, node = null) {
  const list = Array.isArray(tree) ? tree : [];
  if (!member || member.role === 'owner') return list;
  const hiddenMap = (node && node.hiddenWorkspaces && typeof node.hiddenWorkspaces === 'object')
    ? node.hiddenWorkspaces : {};
  const hiddenList = Array.isArray(hiddenMap[member.memberId]) ? hiddenMap[member.memberId] : [];
  if (!hiddenList.length) return list;
  const hiddenSet = new Set(hiddenList.map(String));
  return list.filter((ws) => ws && !hiddenSet.has(String(ws.workspaceId)));
}

function canMemberAccessSessionRecord(member, session, nodeMap) {
  if (!member || !session) return false;
  if (session.memberId !== member.memberId && member.role !== 'owner') return false;
  return canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap);
}

function workOrderTargetIds(order) {
  return [...new Set([
    order.targetHostId, ...(order.targetHostIds || []),
    ...(order.targets || []).map((target) => target?.hostId),
    ...Object.keys(order.nodes || {}), ...Object.values(order.nodes || {}).map((node) => node?.hostId),
  ].filter(Boolean))];
}

function canAccessWorkOrder(member, order, nodeMap) {
  const ids = workOrderTargetIds(order);
  if (!ids.length) return true;
  return ids.every((id) => {
    const node = nodeMap.get(id) || null;
    if (!canMemberAccessAgentNode(member, id, node)) return false;
    if (member.role === 'owner') return true;
    const workspaceId = order.configSnapshot?.nodes?.[id]?.workspaceId || order.nodes?.[id]?.workspaceId;
    if (!workspaceId) return true;
    const hidden = Array.isArray(node?.hiddenWorkspaces?.[member.memberId])
      ? node.hiddenWorkspaces[member.memberId].map(String) : [];
    return !hidden.includes(String(workspaceId));
  });
}

async function discoverAuthorizedVisibleRepos(store, member, { nowMs = Date.now() } = {}) {
  const [heartbeats, agentNodes, rawSessions] = await Promise.all([
    store.listHosts(),
    typeof store.listAgentNodes === 'function' ? store.listAgentNodes() : [],
    store.listSessionsForMember(member.memberId, member.role === 'owner'),
  ]);
  const hbMap = new Map(heartbeats.map((h) => [h.hostId, h]));
  const nodeMap = new Map(agentNodes.map((n) => [n.agentId, n]));
  const onlineSince = nowMs - HOST_ONLINE_TTL_MS;
  const repoSet = new Set();

  // Derive authorized GitHub repos strictly from accessible, enabled hosts' non-hidden workspaces.
  // Never trust user-writable session.projectRepo strings for repository authorization.
  for (const hb of heartbeats) {
    const node = nodeMap.get(hb.hostId) || null;
    if (node?.enabled === false) continue;
    const eligible = Boolean(node) || (Date.parse(hb.lastSeenAt || '') >= onlineSince);
    if (!eligible || !canMemberAccessAgentNode(member, hb.hostId, node)) continue;
    for (const ws of filterWorkspacesForMember(hb.workspaceTree, member, node)) {
      const repo = registeredWorkspaceRepo(ws);
      if (repo) repoSet.add(repo);
    }
  }

  const accessibleSessions = rawSessions.filter((session) => (
    session
    && ![VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(session.sessionRole)
    && canMemberAccessSessionRecord(member, session, nodeMap)
  ));

  return {
    repos: [...repoSet].sort(),
    hbMap,
    nodeMap,
    accessibleSessions,
  };
}

function defaultResolveRepoToken(repo, env = process.env) {
  const target = normalizeRepo(repo);
  if (!target) return '';
  const premergeToken = premergeReadTokenForRepo(target, env);
  if (premergeToken) return premergeToken;
  const rawMap = String(env.HUB_GITHUB_PATROL_TOKENS_JSON || '').trim();
  if (rawMap) {
    try {
      const parsed = JSON.parse(rawMap);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (normalizeRepo(k) === target && typeof v === 'string' && v.trim()) {
            return v.trim();
          }
        }
      }
    } catch {
      return '';
    }
  }
  return '';
}

function extractPrRefsFromOrder(order, ownerSession) {
  const refs = new Map(); // `${repo}#${number}` -> { repo, prNumber }
  const orderRepo = normalizeRepo(
    order.configSnapshot?.projectRepo?.repo
    || (typeof order.projectRepo === 'string' ? order.projectRepo : order.projectRepo?.repo)
    || (typeof ownerSession?.projectRepo === 'string' ? ownerSession.projectRepo : ownerSession?.projectRepo?.repo)
    || '',
  );
  const addRef = (rawRepo, rawNumber, rawUrl = '', headSha, mergeStatus) => {
    let urlRepo = '';
    let urlNumber = 0;
    if (typeof rawUrl === 'string' && rawUrl.trim()) {
      const m = PR_URL_RE.exec(rawUrl.trim());
      if (!m) return;
      urlRepo = normalizeRepo(m[1]);
      urlNumber = Number(m[2]);
    }
    const repo = normalizeRepo(rawRepo) || urlRepo || orderRepo;
    const prNumber = Number(rawNumber) || urlNumber;
    if (!repo || !Number.isSafeInteger(prNumber) || prNumber < 1) return;
    if (orderRepo && repo !== orderRepo) return;
    if (urlRepo && urlRepo !== repo) return;
    if (urlNumber && urlNumber !== prNumber) return;
    const key = `${repo}#${prNumber}`;
    const ref = refs.get(key) || { repo, prNumber, headShas: new Set(), mergeStatusByHead: new Map() };
    if (isFullSha(headSha)) {
      ref.headShas.add(headSha.toLowerCase());
      if (mergeStatus) ref.mergeStatusByHead.set(headSha.toLowerCase(), mergeStatus);
    }
    refs.set(key, ref);
  };

  if (order.deliveryEvidence && typeof order.deliveryEvidence === 'object') {
    addRef(order.deliveryEvidence.repo, order.deliveryEvidence.prNumber, order.deliveryEvidence.prUrl, order.deliveryEvidence.headSha);
  }
  if (order.mergeState && typeof order.mergeState === 'object') {
    addRef(order.mergeState.repo, order.mergeState.prNumber, order.mergeState.prUrl, order.mergeState.headSha, order.mergeState.status);
  }
  if (order.verificationPrecheck?.prReady && typeof order.verificationPrecheck.prReady === 'object') {
    const prReady = order.verificationPrecheck.prReady;
    addRef(prReady.repo, prReady.prNumber, prReady.prUrl, prReady.headSha);
  }
  if (order.acceptedDelivery && typeof order.acceptedDelivery === 'object') {
    addRef(order.acceptedDelivery.repo, order.acceptedDelivery.prNumber, order.acceptedDelivery.prUrl, order.acceptedDelivery.headSha);
    if (order.acceptedDelivery.precheck?.prReady && typeof order.acceptedDelivery.precheck.prReady === 'object') {
      const acceptedReady = order.acceptedDelivery.precheck.prReady;
      addRef(acceptedReady.repo, acceptedReady.prNumber, acceptedReady.prUrl, acceptedReady.headSha);
    }
  }
  if (Array.isArray(order.appends)) {
    for (const append of order.appends) {
      if (!append || append.isolatedFailure || !append.deliveryEvidence || typeof append.deliveryEvidence !== 'object') continue;
      const evidence = append.deliveryEvidence;
      addRef(evidence.repo, evidence.prNumber, evidence.prUrl, evidence.headSha);
    }
  }
  if (order.releaseStatus?.merged && typeof order.releaseStatus.merged === 'object') {
    addRef(orderRepo, order.releaseStatus.merged.prNumber);
  }
  if (order.releaseEvidence && typeof order.releaseEvidence === 'object') {
    addRef(order.releaseEvidence.repo || orderRepo, order.releaseEvidence.prNumber, order.releaseEvidence.prUrl);
  }
  if (order.prNumber || order.prUrl) {
    addRef(orderRepo, order.prNumber, order.prUrl, order.headSha);
  }
  if (order.configSnapshot?.deliveryContract?.state === 'pr_merged') {
    addRef(orderRepo, order.configSnapshot.deliveryContract.prNumber);
  }
  return { orderRepo, refs: [...refs.values()] };
}

function isOrderActivelyManagingPr(order) {
  if (!order || order.stoppedAt || order.humanResolvedAt || order.supersededBy || order.verificationStatus === 'stopped') {
    return false;
  }
  if (hasLiveWork(order)) return true;
  if (order.triageState === LEAD_TRIAGE && order.verificationStatus !== 'verified') return true;
  return false;
}

function currentOrderHead(order) {
  const append = Array.isArray(order.appends) ? order.appends.filter((a) => a && !a.isolatedFailure
    && ['completed', 'blocked', 'failed'].includes(a.status) && a.deliveryEvidence).at(-1) : null;
  return order.headSha || append?.deliveryEvidence?.headSha || order.deliveryEvidence?.headSha
    || order.mergeState?.headSha || order.verificationPrecheck?.prReady?.headSha
    || order.acceptedDelivery?.precheck?.prReady?.headSha || '';
}

function orderBinding(order, ref) {
  const rawHead = currentOrderHead(order);
  const head = isFullSha(rawHead) ? rawHead.toLowerCase() : '';
  const closed = order.stoppedAt || order.supersededBy || order.humanResolvedAt
    || ['stopped', 'superseded', 'archived', 'cancelled'].includes(order.status);
  if (closed || !ref?.headShas?.has(head)) return null;
  return {
    headSha: head,
    version: sha256Hex(JSON.stringify([
      ref.repo, ref.prNumber, head, workOrderGeneration(order).key,
      order.status, order.verificationStatus, order.pendingHumanApproval, order.escalationTier,
      ref.mergeStatusByHead?.get(head), order.mergeState?.reconciliation, currentInconclusiveState(order),
    ])),
  };
}

async function mapWithBoundedConcurrency(items, concurrency, mapper) {
  if (!items.length) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const out = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      out[idx] = await mapper(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return out;
}

async function buildLedgerPrIndex(store, member, accessibleSessions, nodeMap, targetRepos, nowMs) {
  const targetRepoSet = new Set(targetRepos);
  const index = new Map(); // `${repo}#${prNumber}` -> array of work order records
  const unreadableRepos = new Set();
  const ownerSessions = accessibleSessions.filter(isOperationalWorkOrderOwner);
  const listsByOwner = await Promise.all(ownerSessions.map(async (ownerSession) => ({
    ownerSession,
    list: await store.listWorkOrders(ownerSession.sessionId, 200, { includeAll: true, projection: 'full' }),
  })));

  const seenOrders = new Set();
  const candidates = [];
  const runningMerges = new Map();
  if (!targetRepoSet.size) return { index, unreadableRepos, runningMerges };
  for (const { ownerSession, list } of listsByOwner) {
    for (const order of list) {
      const orderKey = `${ownerSession.sessionId}/${order?.workOrderId}`;
      if (!order?.workOrderId || seenOrders.has(orderKey) || isInternalWorkOrder(order)) continue;
      if (!canAccessWorkOrder(member, order, nodeMap)) continue;
      seenOrders.add(orderKey);
      if (member.role === 'owner') {
        const scope = runningMergeScope(order, nowMs);
        if (scope && targetRepoSet.has(scope.repo)) {
          const bucket = runningMerges.get(scope.repo) || [];
          bucket.push(order);
          runningMerges.set(scope.repo, bucket);
        }
      }
      const { orderRepo, refs } = extractPrRefsFromOrder(order, ownerSession);
      candidates.push({ ownerSession, order, orderRepo, refs });
    }
  }

  const issueLinkCandidates = typeof store.getWorkOrderIssueLink === 'function'
    ? candidates.filter(({ orderRepo }) => Boolean(orderRepo && targetRepoSet.has(orderRepo)))
    : [];
  const issueLinkResults = await mapWithBoundedConcurrency(
    issueLinkCandidates,
    8,
    async ({ ownerSession, order, orderRepo }) => {
      const link = await store.getWorkOrderIssueLink(orderRepo, ownerSession.sessionId, order.workOrderId).catch(() => {
        unreadableRepos.add(orderRepo);
        return null;
      });
      return { key: `${ownerSession.sessionId}/${order.workOrderId}`, link };
    },
  );
  const issueLinksByOrder = new Map(issueLinkResults.map((entry) => [entry.key, entry.link]));

  for (const { ownerSession, order, orderRepo, refs } of candidates) {
    const refMap = new Map(refs.map((r) => [`${r.repo}#${r.prNumber}`, r]));
    const link = issueLinksByOrder.get(`${ownerSession.sessionId}/${order.workOrderId}`);
    if (link && normalizeRepo(link.issue?.repo) === orderRepo
      && (order.createdAt || '') === (link.sourceCreatedAt || '')
      && Array.isArray(link.prNumbers)) {
      for (const prNumber of link.prNumbers) {
        if (Number.isSafeInteger(prNumber) && prNumber >= 1) {
          const key = `${orderRepo}#${prNumber}`;
          if (!refMap.has(key)) refMap.set(key, { repo: orderRepo, prNumber });
        }
      }
    }

    for (const { repo, prNumber, headShas, mergeStatusByHead } of refMap.values()) {
      if (!targetRepoSet.has(repo)) continue;
      const key = `${repo}#${prNumber}`;
      const bucket = index.get(key) || [];
      const headSha = currentOrderHead(order);
      const binding = orderBinding(order, { repo, prNumber, headShas, mergeStatusByHead });
      const attributedHeadSha = binding?.headSha;
      const exactMergeStatus = attributedHeadSha && mergeStatusByHead?.get(attributedHeadSha);
      const inc = attributedHeadSha && currentInconclusiveState(order);
      const probe = inc && [INCONCLUSIVE_STATUSES.INCONCLUSIVE, INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED].includes(inc.status)
        ? {
          source: 'work_order_sweep', status: inc.status, attempts: inc.attempts, maxAttempts: inc.maxAttempts,
          deadlineAt: inc.deadlineAt, nextCheckAt: inc.nextCheckAt || null,
        } : null;
      bucket.push({
        roomId: ownerSession.sessionId,
        workOrderId: order.workOrderId,
        status: order.status || 'queued',
        verificationStatus: order.verificationStatus || '',
        verificationStrategy: order.verificationStrategy || '',
        mergeStatus: order.mergeState?.status || '',
        headSha,
        attributedHeadSha,
        binding,
        blocked: ['blocked', 'failed'].includes(order.status) || exactMergeStatus === 'blocked',
        humanBoundary: exactMergeStatus === 'awaiting_l3_approval'
          || (attributedHeadSha && (order.pendingHumanApproval === true || order.escalationTier === HUMAN_TIER)
            && hasHumanBoundary(order)),
        probe: probe || (exactMergeStatus === 'inconclusive' && hasPendingMergeReceipt(order) ? {
          source: 'merge_reconciliation',
          status: order.mergeState.reconciliation?.exhaustedAt ? 'exhausted_unconfirmed' : 'inconclusive',
          attempts: order.mergeState.reconciliation?.attempts || 0,
          nextCheckAt: order.mergeState.reconciliation?.nextCheckAt || null,
          deadlineAt: order.mergeState.reconciliation?.deadlineAt || null,
        } : null),
        isLive: isOrderActivelyManagingPr(order),
        updatedAt: order.updatedAt || order.createdAt || '',
      });
      index.set(key, bucket);
    }
  }
  return { index, unreadableRepos, runningMerges };
}

function parseNextLinkUrl(linkHeader, expectedOrigin, expectedPathname, expectedSuffix, boundRepoId = null) {
  if (typeof linkHeader !== 'string' || !linkHeader.trim()) {
    return { hasNext: false, nextUrl: null, invalidLink: false, observedRepoId: boundRepoId };
  }
  const segments = linkHeader.split(',');
  for (const segment of segments) {
    const match = /<([^>]+)>/.exec(segment);
    if (!match) continue;
    if (!/;\s*rel\s*=\s*"?next"?(?:\s*;|\s*$)/i.test(segment)) continue;
    try {
      const parsed = new URL(match[1]);
      if (parsed.origin !== expectedOrigin || parsed.username || parsed.password) {
        return { hasNext: true, nextUrl: null, invalidLink: true, observedRepoId: boundRepoId };
      }
      const lowerPath = parsed.pathname.toLowerCase();
      if (lowerPath === expectedPathname.toLowerCase()) {
        return { hasNext: true, nextUrl: parsed.href, invalidLink: false, observedRepoId: boundRepoId };
      }
      // GitHub REST API commonly emits /repositories/<numericRepoId>/<suffix> for rel="next".
      const numericMatch = /^\/repositories\/([1-9]\d*)(\/.*)$/i.exec(parsed.pathname);
      if (numericMatch && expectedSuffix && numericMatch[2].toLowerCase() === expectedSuffix.toLowerCase()) {
        const repoId = numericMatch[1];
        if (boundRepoId != null && String(boundRepoId) !== repoId) {
          return { hasNext: true, nextUrl: null, invalidLink: true, observedRepoId: boundRepoId };
        }
        return { hasNext: true, nextUrl: parsed.href, invalidLink: false, observedRepoId: repoId };
      }
      return { hasNext: true, nextUrl: null, invalidLink: true, observedRepoId: boundRepoId };
    } catch {
      return { hasNext: true, nextUrl: null, invalidLink: true, observedRepoId: boundRepoId };
    }
  }
  return { hasNext: false, nextUrl: null, invalidLink: false, observedRepoId: boundRepoId };
}

async function classifyGithubHttpError(response) {
  const status = response.status;
  if (status >= 300 && status < 400) {
    return { readbackState: READBACK_STATES.UNREADABLE, reason: 'redirect_blocked', httpStatus: status };
  }
  if (status === 429) {
    return { readbackState: READBACK_STATES.UNREADABLE, reason: 'rate_limited', httpStatus: status };
  }
  if (status === 401) {
    return { readbackState: READBACK_STATES.PERMISSION_DENIED, reason: 'http_401_unauthorized', httpStatus: status };
  }
  if (status === 404) {
    return { readbackState: READBACK_STATES.PERMISSION_DENIED, reason: 'private_or_not_found', httpStatus: status };
  }
  if (status === 403) {
    const remaining = response.headers?.get('x-ratelimit-remaining');
    const retryAfter = response.headers?.get('retry-after');
    if (remaining === '0' || Boolean(retryAfter)) {
      return { readbackState: READBACK_STATES.UNREADABLE, reason: 'rate_limited', httpStatus: status };
    }
    let bodyMessage = '';
    try {
      const parsed = await response.json();
      bodyMessage = typeof parsed?.message === 'string' ? parsed.message : '';
    } catch (error) {
      if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        return { readbackState: READBACK_STATES.UNREADABLE, reason: 'timeout', httpStatus: status };
      }
      bodyMessage = '';
    }
    if (/rate\s*limit|secondary rate|abuse/i.test(bodyMessage)) {
      return { readbackState: READBACK_STATES.UNREADABLE, reason: 'rate_limited', httpStatus: status };
    }
    return { readbackState: READBACK_STATES.PERMISSION_DENIED, reason: 'http_403_forbidden', httpStatus: status };
  }
  return {
    readbackState: READBACK_STATES.UNREADABLE,
    reason: status >= 500 ? 'http_5xx' : `http_${status}`,
    httpStatus: status,
  };
}

async function fetchGithubJsonPage(url, {
  fetchImpl = globalThis.fetch,
  token = '',
  signal,
  expectedPathname,
  expectedSuffix = '',
  boundRepoId = null,
}) {
  const sweepSignal = roomSweepSignal(signal);
  sweepSignal?.throwIfAborted();
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: sweepSignal,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
  } catch (error) {
    roomSweepSignal()?.throwIfAborted();
    if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      return { ok: false, readbackState: READBACK_STATES.UNREADABLE, reason: 'timeout', httpStatus: null };
    }
    if (error instanceof TypeError) {
      return { ok: false, readbackState: READBACK_STATES.UNREADABLE, reason: 'network_error', httpStatus: null };
    }
    throw error;
  }

  if (!response || typeof response.status !== 'number') {
    return { ok: false, readbackState: READBACK_STATES.UNREADABLE, reason: 'invalid_response', httpStatus: null };
  }
  if (!response.ok) {
    const classified = await classifyGithubHttpError(response);
    return { ok: false, ...classified };
  }

  let value;
  try {
    value = await response.json();
  } catch (error) {
    roomSweepSignal()?.throwIfAborted();
    if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      return { ok: false, readbackState: READBACK_STATES.UNREADABLE, reason: 'timeout', httpStatus: response.status };
    }
    if (error instanceof SyntaxError || error instanceof TypeError) {
      return { ok: false, readbackState: READBACK_STATES.UNREADABLE, reason: 'invalid_json', httpStatus: response.status };
    }
    throw error;
  }

  const link = parseNextLinkUrl(
    response.headers?.get('link') || '',
    GITHUB_API_ORIGIN,
    expectedPathname,
    expectedSuffix,
    boundRepoId,
  );
  if (link.invalidLink) {
    return { ok: false, readbackState: READBACK_STATES.UNREADABLE, reason: 'invalid_pagination_link', httpStatus: response.status };
  }
  return {
    ok: true,
    value,
    hasNext: link.hasNext,
    nextUrl: link.nextUrl,
    observedRepoId: link.observedRepoId,
    httpStatus: response.status,
  };
}

async function fetchHeadCheckRuns(repo, headSha, {
  fetchImpl = globalThis.fetch,
  token = '',
  checkPerPage = DEFAULT_CHECK_PER_PAGE,
  maxCheckPages = DEFAULT_MAX_CHECK_PAGES,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  boundRepoId = null,
} = {}) {
  const expectedSuffix = `/commits/${headSha}/check-runs`;
  const expectedPathname = `/repos/${repo}${expectedSuffix}`;
  const visited = new Set();
  const runsByKey = new Map();
  let totalCount = null;
  let activeRepoId = boundRepoId;
  let nextUrl = `${GITHUB_API_ORIGIN}${expectedPathname}?per_page=${checkPerPage}&filter=latest&page=1`;
  let pages = 0;

  while (nextUrl) {
    if (visited.has(nextUrl)) {
      return { readbackState: READBACK_STATES.UNREADABLE, reason: 'check_runs_pagination_cycle', ciStatus: 'unknown', ciSummary: null };
    }
    if (pages >= maxCheckPages) {
      return { readbackState: READBACK_STATES.UNREADABLE, reason: 'incomplete_checks', ciStatus: 'unknown', ciSummary: null };
    }
    visited.add(nextUrl);
    pages += 1;
    const page = await fetchGithubJsonPage(nextUrl, {
      fetchImpl,
      token,
      signal: AbortSignal.timeout(requestTimeoutMs),
      expectedPathname,
      expectedSuffix,
      boundRepoId: activeRepoId,
    });
    if (!page.ok) {
      return {
        readbackState: page.readbackState,
        reason: page.readbackState === READBACK_STATES.PERMISSION_DENIED ? page.reason : `check_runs_${page.reason}`,
        ciStatus: 'unknown',
        ciSummary: null,
      };
    }
    if (page.observedRepoId != null) activeRepoId = page.observedRepoId;
    const runs = page.value?.check_runs;
    const pageTotal = page.value?.total_count;
    if (!Array.isArray(runs) || !Number.isSafeInteger(pageTotal) || pageTotal < runs.length
      || runs.some((run) => !run || String(run.head_sha || '').toLowerCase() !== headSha.toLowerCase() || typeof run.status !== 'string')) {
      return { readbackState: READBACK_STATES.UNREADABLE, reason: 'invalid_check_runs_payload', ciStatus: 'unknown', ciSummary: null };
    }
    if (totalCount === null) totalCount = pageTotal;
    else if (pageTotal !== totalCount) totalCount = Math.max(totalCount, pageTotal);
    for (let i = 0; i < runs.length; i += 1) {
      const run = runs[i];
      const key = run.id != null ? `id:${run.id}` : `idx:${pages}:${i}:${run.name || ''}`;
      runsByKey.set(key, run);
    }
    nextUrl = page.hasNext ? page.nextUrl : null;
  }

  const collected = [...runsByKey.values()];
  if (totalCount === null || collected.length < totalCount) {
    return {
      readbackState: READBACK_STATES.UNREADABLE,
      reason: 'incomplete_checks',
      ciStatus: 'unknown',
      ciSummary: {
        total: totalCount ?? collected.length,
        passed: 0,
        pending: 0,
        failed: 0,
        unknown: collected.length,
        truncated: true,
      },
    };
  }

  const effectiveTotal = Math.max(totalCount, collected.length);
  const ciSummary = { total: effectiveTotal, passed: 0, pending: 0, failed: 0, unknown: 0, truncated: false };
  for (const run of collected) {
    const status = String(run.status || '').toLowerCase();
    const conclusion = run.conclusion == null ? '' : String(run.conclusion).toLowerCase();
    if (FAILED_CHECK_CONCLUSIONS.has(conclusion)) ciSummary.failed += 1;
    else if (PENDING_CHECK_STATES.has(status)) ciSummary.pending += 1;
    else if (status === 'completed' && conclusion === 'success') ciSummary.passed += 1;
    else ciSummary.unknown += 1;
  }

  const ciStatus = effectiveTotal === 0 ? 'none'
    : ciSummary.failed > 0 ? 'failed'
      : ciSummary.pending > 0 ? 'pending'
        : ciSummary.passed === collected.length && ciSummary.unknown === 0 ? 'passed' : 'unknown';

  return { readbackState: READBACK_STATES.COMPLETE, reason: null, ciStatus, ciSummary };
}

async function fetchRepoOpenPullRequests(rawRepo, {
  fetchImpl = globalThis.fetch,
  token = '',
  perPage = DEFAULT_PER_PAGE,
  maxPagesPerRun = DEFAULT_MAX_PAGES_PER_RUN,
  checkPerPage = DEFAULT_CHECK_PER_PAGE,
  maxCheckPages = DEFAULT_MAX_CHECK_PAGES,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  includeChecks = true,
} = {}) {
  const repo = normalizeRepo(rawRepo);
  if (!repo) throw new TypeError('Expected a valid GitHub owner/repo.');
  const safePerPage = Math.max(1, Math.min(100, Math.floor(Number(perPage) || DEFAULT_PER_PAGE)));
  const safeMaxPages = Math.max(1, Math.floor(Number(maxPagesPerRun) || DEFAULT_MAX_PAGES_PER_RUN));
  const expectedSuffix = '/pulls';
  const expectedPathname = `/repos/${repo}${expectedSuffix}`;
  const webPrefix = `${GITHUB_WEB_ORIGIN}/${repo}`;

  const visited = new Set();
  const prsByNumber = new Map();
  let pagesFetched = 0;
  let boundRepoId = null;
  let nextUrl = `${GITHUB_API_ORIGIN}${expectedPathname}?state=open&sort=created&direction=asc&per_page=${safePerPage}&page=1`;

  while (nextUrl) {
    if (visited.has(nextUrl)) {
      return {
        repo,
        readbackState: READBACK_STATES.UNREADABLE,
        reason: 'pagination_cycle',
        httpStatus: null,
        pagesFetched,
        truncated: true,
        pageCheckpoint: { repo, nextPage: pagesFetched + 1, nextUrl },
        prs: [],
        error: 'GitHub PR pagination returned a cyclic next link.',
      };
    }
    if (pagesFetched >= safeMaxPages) {
      return {
        repo,
        readbackState: READBACK_STATES.UNREADABLE,
        reason: 'truncated',
        httpStatus: 200,
        pagesFetched,
        truncated: true,
        pageCheckpoint: { repo, nextPage: pagesFetched + 1, nextUrl },
        prs: [],
        error: 'GitHub PR pagination exceeded the per-run page budget before reaching the final page.',
      };
    }
    visited.add(nextUrl);
    const page = await fetchGithubJsonPage(nextUrl, {
      fetchImpl,
      token,
      signal: AbortSignal.timeout(requestTimeoutMs),
      expectedPathname,
      expectedSuffix,
      boundRepoId,
    });
    if (!page.ok) {
      return {
        repo,
        readbackState: page.readbackState,
        reason: page.reason,
        httpStatus: page.httpStatus,
        pagesFetched,
        truncated: pagesFetched > 0,
        pageCheckpoint: pagesFetched > 0 ? { repo, nextPage: pagesFetched + 1, nextUrl } : null,
        prs: [],
        error: page.readbackState === READBACK_STATES.PERMISSION_DENIED
          ? 'GitHub repository pull requests are inaccessible with current read permissions.'
          : 'GitHub pull request readback failed or could not be completed.',
      };
    }
    if (!Array.isArray(page.value)) {
      return {
        repo,
        readbackState: READBACK_STATES.UNREADABLE,
        reason: 'invalid_pr_payload',
        httpStatus: page.httpStatus,
        pagesFetched,
        truncated: pagesFetched > 0,
        pageCheckpoint: null,
        prs: [],
        error: 'GitHub returned a non-array pull request page.',
      };
    }
    pagesFetched += 1;
    for (const item of page.value) {
      const number = item?.number;
      const expectedUrl = `${webPrefix}/pull/${number}`;
      const itemRepoId = item?.base?.repo?.id;
      const validRepoId = itemRepoId === undefined || (Number.isSafeInteger(itemRepoId) && itemRepoId > 0);
      if (validRepoId && itemRepoId !== undefined) {
        if (boundRepoId != null && String(boundRepoId) !== String(itemRepoId)) {
          return {
            repo,
            readbackState: READBACK_STATES.UNREADABLE,
            reason: 'invalid_pr_payload',
            httpStatus: page.httpStatus,
            pagesFetched,
            truncated: true,
            pageCheckpoint: null,
            prs: [],
            error: 'GitHub returned inconsistent repository IDs across pull request pages.',
          };
        }
        boundRepoId = String(itemRepoId);
      }
      if (!validRepoId
        || !Number.isSafeInteger(number) || number < 1
        || !matchesUrl(item.html_url, expectedUrl)
        || normalizeRepo(item.base?.repo?.full_name) !== repo
        || item.state !== 'open'
        || typeof item.draft !== 'boolean'
        || typeof item.title !== 'string'
        || !isFullSha(item.head?.sha)
        || typeof item.head?.ref !== 'string'
        || typeof item.base?.ref !== 'string'
        || !isValidIso(item.updated_at)
        || (item.created_at !== undefined && !isValidIso(item.created_at))) {
        return {
          repo,
          readbackState: READBACK_STATES.UNREADABLE,
          reason: 'invalid_pr_payload',
          httpStatus: page.httpStatus,
          pagesFetched,
          truncated: true,
          pageCheckpoint: null,
          prs: [],
          error: 'GitHub returned an invalid pull request record.',
        };
      }
      prsByNumber.set(number, {
        repo,
        prNumber: number,
        url: expectedUrl,
        title: item.title.slice(0, 240),
        author: typeof item.user?.login === 'string' ? item.user.login.slice(0, 80) : null,
        isDraft: item.draft,
        headRef: item.head.ref.slice(0, 160),
        baseRef: item.base.ref.slice(0, 160),
        baseSha: isFullSha(item.base.sha) ? item.base.sha.toLowerCase() : null,
        headSha: item.head.sha.toLowerCase(),
        prCreatedAt: item.created_at ? new Date(item.created_at).toISOString() : new Date(item.updated_at).toISOString(),
        prUpdatedAt: new Date(item.updated_at).toISOString(),
        mergeable: typeof item.mergeable === 'boolean' ? item.mergeable : null,
        mergeableState: typeof item.mergeable_state === 'string' ? item.mergeable_state.toLowerCase() : null,
        checkReadback: null,
      });
    }
    if (page.observedRepoId != null) {
      if (boundRepoId != null && String(boundRepoId) !== String(page.observedRepoId)) {
        return {
          repo,
          readbackState: READBACK_STATES.UNREADABLE,
          reason: 'invalid_pagination_link',
          httpStatus: page.httpStatus,
          pagesFetched,
          truncated: true,
          pageCheckpoint: null,
          prs: [],
          error: 'GitHub pagination link repository ID did not match the pull request repository.',
        };
      }
      boundRepoId = String(page.observedRepoId);
    }
    nextUrl = page.hasNext ? page.nextUrl : null;
  }

  const prs = [...prsByNumber.values()].sort((a, b) => a.prNumber - b.prNumber);
  if (includeChecks && prs.length > 0) {
    const uniqueShas = [...new Set(prs.map((pr) => pr.headSha))];
    const checksBySha = new Map();
    await mapWithBoundedConcurrency(uniqueShas, 6, async (headSha) => {
      checksBySha.set(headSha, await fetchHeadCheckRuns(repo, headSha, {
        fetchImpl,
        token,
        checkPerPage,
        maxCheckPages,
        requestTimeoutMs,
        boundRepoId,
      }));
    });
    for (const pr of prs) {
      pr.checkReadback = checksBySha.get(pr.headSha);
    }
  }

  return {
    repo,
    readbackState: READBACK_STATES.COMPLETE,
    reason: null,
    httpStatus: 200,
    pagesFetched,
    truncated: false,
    pageCheckpoint: null,
    prs,
    error: null,
  };
}

function classifyPrObservationState(checkReadback) {
  if (!checkReadback) return { observationState: 'unreadable', pauseReason: 'missing_checks' };
  if (checkReadback.readbackState === READBACK_STATES.COMPLETE) {
    if (checkReadback.ciStatus === 'unknown') {
      return { observationState: 'incomplete_checks', pauseReason: 'unknown_check_conclusions' };
    }
    return { observationState: 'complete', pauseReason: null };
  }
  if (checkReadback.readbackState === READBACK_STATES.PERMISSION_DENIED) {
    return { observationState: 'permission_denied', pauseReason: checkReadback.reason || 'permission_denied' };
  }
  if (checkReadback.reason === 'incomplete_checks' || checkReadback.reason === 'check_runs_pagination_cycle') {
    return { observationState: 'incomplete_checks', pauseReason: checkReadback.reason };
  }
  return { observationState: 'unreadable', pauseReason: checkReadback.reason || 'check_runs_unreadable' };
}

function isReadyGateSatisfied(pr, checkReadback, linkedOrders) {
  if (pr.isDraft) return false;
  if (!checkReadback || checkReadback.readbackState !== READBACK_STATES.COMPLETE) return false;
  if (checkReadback.ciStatus !== 'passed') return false;
  if (pr.mergeable !== true || ['dirty', 'blocked', 'unknown'].includes(pr.mergeableState)) return false;
  const blockedUnified = linkedOrders.some((order) => (
    order.verificationStrategy === 'hub_unified_premerge'
    && (!order.headSha || order.headSha.toLowerCase() === pr.headSha)
    && (order.verificationStatus === 'rejected' || order.verificationStatus === 'failed' || order.mergeStatus === 'blocked')
  ));
  return !blockedUnified;
}

function computePausedPrRecord(prev, repoReadbackState, pauseReason, nowIso) {
  return {
    ...prev,
    lastObservedAt: nowIso,
    observationState: repoReadbackState,
    timingPaused: true,
    pauseReason: pauseReason || repoReadbackState,
    // Pause both timers: clear lastTickAt so the entire unknown interval adds 0ms upon recovery.
    unmanagedLastTickAt: null,
    readyGateLastTickAt: null,
  };
}

function evaluatePrRecord(prev, pr, linkedOrders, observation, nowMs) {
  const nowIso = new Date(nowMs).toISOString();
  const ledgerState = linkedOrders.length > 0 ? 'linked' : 'unlinked';
  const activelyManaged = linkedOrders.some((order) => order.isLive);
  const { observationState, pauseReason } = observation;
  const compactLinked = linkedOrders.map((o) => ({
    roomId: o.roomId,
    workOrderId: o.workOrderId,
    status: o.status,
    ...(o.verificationStatus ? { verificationStatus: o.verificationStatus } : {}),
    ...(o.mergeStatus ? { mergeStatus: o.mergeStatus } : {}),
    ...(o.binding?.headSha === pr.headSha ? { binding: o.binding.version } : {}),
    isLive: o.isLive,
    updatedAt: o.updatedAt,
  }));

  const base = {
    repo: pr.repo,
    prNumber: pr.prNumber,
    url: pr.url,
    title: pr.title,
    author: pr.author,
    isDraft: pr.isDraft,
    headRef: pr.headRef,
    baseRef: pr.baseRef,
    headSha: pr.headSha,
    prCreatedAt: pr.prCreatedAt,
    prUpdatedAt: pr.prUpdatedAt,
    firstObservedAt: prev?.firstObservedAt || nowIso,
    lastObservedAt: nowIso,
    lastCompleteObservedAt: observationState === 'complete' ? nowIso : (prev?.lastCompleteObservedAt || null),
    observationState,
    timingPaused: observationState !== 'complete',
    pauseReason,
    ledgerState,
    governanceStatus: observationState !== 'complete'
      ? (ledgerState === 'unlinked' ? 'pending_review' : 'unknown')
      : (activelyManaged ? 'managed' : (ledgerState === 'unlinked' ? 'pending_review' : 'unmanaged')),
    linkedWorkOrders: compactLinked,
    ciStatus: pr.checkReadback?.ciStatus || 'unknown',
    ciSummary: pr.checkReadback?.ciSummary || null,
  };

  const priorReadyAlertsBySha = prev?.emittedReadyAlertsBySha && typeof prev.emittedReadyAlertsBySha === 'object'
    ? { ...prev.emittedReadyAlertsBySha }
    : (prev?.emittedReadyAlert?.headSha ? { [prev.emittedReadyAlert.headSha]: prev.emittedReadyAlert } : {});

  if (observationState !== 'complete') {
    const sameHead = !prev?.readyGateHeadSha || prev.readyGateHeadSha === pr.headSha;
    return {
      record: {
        ...base,
        gateSatisfied: false,
        unmanagedStreakId: prev?.unmanagedStreakId || 1,
        unmanagedEvidenceMs: prev?.unmanagedEvidenceMs || 0,
        unmanagedAnchorAt: prev?.unmanagedAnchorAt || null,
        unmanagedLastTickAt: null,
        emittedMilestones: prev?.emittedMilestones ? { ...prev.emittedMilestones } : {},
        readyGateEvidenceMs: sameHead ? (prev?.readyGateEvidenceMs || 0) : 0,
        readyGateAnchorAt: sameHead ? (prev?.readyGateAnchorAt || null) : null,
        readyGateLastTickAt: null,
        readyGateHeadSha: pr.headSha,
        emittedReadyAlert: sameHead ? (prev?.emittedReadyAlert || null) : null,
        emittedReadyAlertsBySha: priorReadyAlertsBySha,
      },
      newAlerts: [],
    };
  }
  return evaluateCompletePrRecord(prev, pr, linkedOrders, nowMs, base, priorReadyAlertsBySha);
}

async function fetchPrMergeability(pr, options) {
  const expectedPathname = `/repos/${pr.repo}/pulls/${pr.prNumber}`;
  const page = await fetchGithubJsonPage(`${GITHUB_API_ORIGIN}${expectedPathname}`, {
    ...options,
    expectedPathname,
    signal: AbortSignal.timeout(options.requestTimeoutMs),
  });
  if (!page.ok) return { observationState: page.readbackState, pauseReason: page.reason };
  const item = page.value;
  if (page.hasNext || item?.number !== pr.prNumber || !matchesUrl(item.html_url, pr.url)
    || item.state !== 'open' || normalizeRepo(item.base?.repo?.full_name) !== pr.repo
    || item.base?.ref !== pr.baseRef || (pr.baseSha && String(item.base?.sha || '').toLowerCase() !== pr.baseSha)
    || String(item.head?.sha || '').toLowerCase() !== pr.headSha || item.draft !== pr.isDraft) {
    return { observationState: 'unreadable', pauseReason: 'pr_detail_mismatch' };
  }
  const mergeableState = typeof item.mergeable_state === 'string' ? item.mergeable_state.toLowerCase() : null;
  if ((typeof item.mergeable !== 'boolean' || mergeableState === 'unknown') && mergeableState !== 'dirty') {
    return { observationState: 'unreadable', pauseReason: 'mergeability_unknown' };
  }
  pr.mergeable = item.mergeable;
  pr.mergeableState = mergeableState;
  return { observationState: 'complete', pauseReason: null };
}

async function reservePrProbe(table, headPart, pr, nowMs, kind) {
  return casMutateJsonEntity(table, headPart, headRowKey(pr), (prior) => {
    const previous = prior?.probes?.[kind];
    const probe = reserveProbe(previous, nowMs);
    if (!probe) return { abort: true };
    return {
      value: { ...prior, probes: { ...prior?.probes, [kind]: { ...probe, kind } } },
      result: probe.attempts > (previous?.attempts || 0),
    };
  });
}

async function clearPrProbe(table, headPart, pr, kind) {
  await casMutateJsonEntity(table, headPart, headRowKey(pr), (prior) => {
    if (!prior?.probes?.[kind]) return { abort: true };
    const probes = { ...prior.probes };
    delete probes[kind];
    return { value: { ...prior, probes } };
  });
}

function attachPrProbe(block, probe) {
  return {
    ...block,
    probe,
    nextAction: probe?.status === 'exhausted_unconfirmed' ? 'inspect_unconfirmed_evidence' : block.nextAction,
  };
}

async function observePr(table, headPart, pr, linkedOrders, prev, nowMs, options) {
  let observation = classifyPrObservationState(pr.checkReadback);
  let reservation;
  const ci = pr.checkReadback?.ciStatus;
  const needsMergeability = ci === 'passed'
    && pr.mergeableState !== 'dirty' && (pr.mergeable === null || pr.mergeableState === 'unknown');
  if (observation.observationState === 'complete' && needsMergeability) {
    reservation = await reservePrProbe(table, headPart, pr, nowMs, 'mergeability');
    observation = reservation.result
      ? await fetchPrMergeability(pr, options)
      : { observationState: 'unreadable', pauseReason: 'mergeability_unknown' };
    if (!await options.ownsLease()) return null;
  }
  const waitingForMergeability = reservation && observation.observationState !== 'complete';
  const priorKind = prev?.headSha === pr.headSha ? prev.blockedWork?.probe?.kind : null;
  if (!waitingForMergeability && (reservation || (priorKind === 'mergeability'
    && (pr.mergeableState === 'dirty' || (typeof pr.mergeable === 'boolean' && pr.mergeableState !== 'unknown'))))) {
    await clearPrProbe(table, headPart, pr, 'mergeability');
  }
  let block = classifyWork(pr, linkedOrders, observation.pauseReason);
  if (block?.category === 'work_order_evidence') {
    observation = { observationState: 'unreadable', pauseReason: 'work_order_evidence' };
  }
  if (block?.nextAction === 'read_pr_evidence') {
    const kind = waitingForMergeability ? 'mergeability' : 'evidence';
    const saved = waitingForMergeability ? reservation : await reservePrProbe(table, headPart, pr, nowMs, kind);
    block = attachPrProbe(block, saved.value?.probes?.[kind]);
  }
  if (priorKind === 'evidence' && (block?.state !== 'inconclusive' || (waitingForMergeability && ci === 'passed'))) {
    await clearPrProbe(table, headPart, pr, 'evidence');
  }
  return { observation, block };
}

function triageMilestones(record, prev) {
  if (record.timingPaused) return prev?.headSha === record.headSha ? (prev.triageMilestones || []) : [];
  if (record.governanceStatus === 'managed') return [];
  const eligible = prev?.headSha === record.headSha
    ? UNMANAGED_MILESTONES.filter(({ key, thresholdMs }) => (
      record.unmanagedEvidenceMs >= thresholdMs && (prev.unmanagedLastTickAt || prev.triageMilestones?.includes(key))
    )).map(({ key }) => key)
    : [];
  if (record.gateSatisfied && record.readyGateEvidenceMs >= READY_GATE_UNHANDLED_MS) eligible.unshift('ready_gate_30m');
  return eligible;
}

async function persistTriage(table, headPart, pr, nowMs) {
  if (pr.timingPaused || !pr.triageMilestones.length) return 0;
  const { result } = await casMutateJsonEntity(table, headPart, headRowKey(pr), (prior) => {
    const items = { ...prior?.items };
    let count = 0;
    for (const milestone of pr.triageMilestones) {
      if (items[milestone]) continue;
      count += 1;
      items[milestone] = {
        action: {
          id: `pr_triage:${pr.repo}#${pr.prNumber}:${pr.headSha}:${milestone}`,
          repo: pr.repo,
          prNumber: pr.prNumber,
          headSha: pr.headSha,
          milestone,
          createdAt: new Date(nowMs).toISOString(),
        },
        wakeOwner: pr.ledgerState === 'linked' ? triageResponsibility(pr) : null,
        wakeBinding: triageBinding(pr),
        wakeUntil: pr.ledgerState === 'linked' ? new Date(nowMs + PATROL_INTERVAL_MS).toISOString() : null,
      };
    }
    return count ? { value: { ...prior, items }, result: count } : { abort: true };
  });
  return result || 0;
}

function evaluateCompletePrRecord(prev, pr, linkedOrders, nowMs, base, priorReadyAlertsBySha) {
  const { lastObservedAt: nowIso, ledgerState } = base;
  const newAlerts = [];

  if (base.governanceStatus === 'managed') {
    const hasPriorUnmanagedHistory = Boolean(
      prev && (
        prev.governanceStatus !== 'managed'
        || Number(prev.unmanagedEvidenceMs) > 0
        || Object.keys(prev.emittedMilestones || {}).length > 0
        || Object.keys(priorReadyAlertsBySha).length > 0
        || prev.emittedReadyAlert
      ),
    );
    const nextStreakId = hasPriorUnmanagedHistory
      ? (Number(prev.unmanagedStreakId) || 1) + 1
      : (Number(prev?.unmanagedStreakId) || 1);
    return {
      record: {
        ...base,
        gateSatisfied: isReadyGateSatisfied(pr, pr.checkReadback, linkedOrders),
        unmanagedStreakId: nextStreakId,
        unmanagedEvidenceMs: 0,
        unmanagedAnchorAt: null,
        unmanagedLastTickAt: null,
        emittedMilestones: {},
        readyGateEvidenceMs: 0,
        readyGateAnchorAt: null,
        readyGateLastTickAt: null,
        readyGateHeadSha: pr.headSha,
        emittedReadyAlert: null,
        emittedReadyAlertsBySha: {},
      },
      newAlerts,
    };
  }

  // Unmanaged (either unlinked/pending_review or linked with no live work order).
  const streakId = Number(prev?.unmanagedStreakId) || 1;
  const prevUnmanagedTickMs = prev?.unmanagedLastTickAt ? Date.parse(prev.unmanagedLastTickAt) : NaN;
  const unmanagedDelta = Number.isFinite(prevUnmanagedTickMs) ? Math.max(0, nowMs - prevUnmanagedTickMs) : 0;
  const unmanagedEvidenceMs = (Number(prev?.unmanagedEvidenceMs) || 0) + unmanagedDelta;
  const unmanagedAnchorAt = prev?.unmanagedAnchorAt || nowIso;
  const nextUnmanagedLastTickAt = Number.isFinite(prevUnmanagedTickMs) && prevUnmanagedTickMs > nowMs
    ? prev.unmanagedLastTickAt : nowIso;
  const emittedMilestones = prev?.emittedMilestones ? { ...prev.emittedMilestones } : {};

  for (const milestone of UNMANAGED_MILESTONES) {
    if (unmanagedEvidenceMs >= milestone.thresholdMs && !emittedMilestones[milestone.key]) {
      const dedupeKey = `pr_gov:${pr.repo}#${pr.prNumber}:streak:${streakId}:milestone:${milestone.key}`;
      const alert = {
        alertType: 'unmanaged_milestone',
        milestone: milestone.key,
        thresholdMs: milestone.thresholdMs,
        repo: pr.repo,
        prNumber: pr.prNumber,
        url: pr.url,
        title: pr.title,
        isDraft: pr.isDraft,
        headSha: pr.headSha,
        ledgerState,
        governanceStatus: base.governanceStatus,
        evidencedMs: unmanagedEvidenceMs,
        emittedAt: nowIso,
        streakId,
        dedupeKey,
        recommendedAction: ledgerState === 'unlinked' ? 'pending_manual_review' : 'followup_owner_handoff',
      };
      emittedMilestones[milestone.key] = alert;
      newAlerts.push(alert);
    }
  }

  // Ready + gate-satisfied unhandled 30-minute timer (strictly bound to headSha).
  const gateSatisfied = isReadyGateSatisfied(pr, pr.checkReadback, linkedOrders);
  const emittedReadyAlertsBySha = { ...priorReadyAlertsBySha };
  let readyGateEvidenceMs = 0;
  let readyGateAnchorAt = null;
  let readyGateLastTickAt = null;
  let readyGateHeadSha = pr.headSha;
  let emittedReadyAlert = null;

  if (gateSatisfied) {
    const sameHead = prev?.readyGateHeadSha === pr.headSha;
    const prevReadyTickMs = sameHead && prev?.readyGateLastTickAt ? Date.parse(prev.readyGateLastTickAt) : NaN;
    const readyDelta = Number.isFinite(prevReadyTickMs) ? Math.max(0, nowMs - prevReadyTickMs) : 0;
    readyGateEvidenceMs = (sameHead ? (Number(prev?.readyGateEvidenceMs) || 0) : 0) + readyDelta;
    readyGateAnchorAt = (sameHead && prev?.readyGateAnchorAt) ? prev.readyGateAnchorAt : nowIso;
    readyGateLastTickAt = Number.isFinite(prevReadyTickMs) && prevReadyTickMs > nowMs
      ? prev.readyGateLastTickAt : nowIso;
    const previouslyEmitted = emittedReadyAlertsBySha[pr.headSha] || null;
    emittedReadyAlert = sameHead && prev?.emittedReadyAlert?.headSha === pr.headSha
      ? prev.emittedReadyAlert : null;

    if (readyGateEvidenceMs >= READY_GATE_UNHANDLED_MS && !emittedReadyAlert) {
      if (previouslyEmitted) {
        // Already emitted for this (streakId, headSha): restore active state without re-emitting a duplicate alert.
        emittedReadyAlert = previouslyEmitted;
      } else {
        const dedupeKey = `pr_gov:${pr.repo}#${pr.prNumber}:streak:${streakId}:ready30m:${pr.headSha}`;
        emittedReadyAlert = {
          alertType: 'ready_gate_30m',
          thresholdMs: READY_GATE_UNHANDLED_MS,
          repo: pr.repo,
          prNumber: pr.prNumber,
          url: pr.url,
          title: pr.title,
          isDraft: false,
          headSha: pr.headSha,
          ledgerState,
          governanceStatus: base.governanceStatus,
          evidencedMs: readyGateEvidenceMs,
          emittedAt: nowIso,
          streakId,
          dedupeKey,
          recommendedAction: ledgerState === 'unlinked' ? 'pending_manual_review' : 'ready_pr_needs_disposition',
        };
        emittedReadyAlertsBySha[pr.headSha] = emittedReadyAlert;
        const shaKeys = Object.keys(emittedReadyAlertsBySha);
        if (shaKeys.length > 8) {
          for (const staleSha of shaKeys.slice(0, shaKeys.length - 8)) {
            delete emittedReadyAlertsBySha[staleSha];
          }
        }
        newAlerts.push(emittedReadyAlert);
      }
    }
  }

  return {
    record: {
      ...base,
      gateSatisfied,
      unmanagedStreakId: streakId,
      unmanagedEvidenceMs,
      unmanagedAnchorAt,
      unmanagedLastTickAt: nextUnmanagedLastTickAt,
      emittedMilestones,
      readyGateEvidenceMs,
      readyGateAnchorAt,
      readyGateLastTickAt,
      readyGateHeadSha,
      emittedReadyAlert,
      emittedReadyAlertsBySha,
    },
    newAlerts,
  };
}

async function claimPatrolCursor(table, scopeHash, memberId, { nowMs, respectSchedule, repoFilter, leaseMs }) {
  const runId = crypto.randomUUID();
  const leaseToken = crypto.randomUUID();
  const nowIso = new Date(nowMs).toISOString();
  const leaseUntil = new Date(nowMs + leaseMs).toISOString();

  const { written, value, result } = await casMutateJsonEntity(table, 'pr_gov_cursor', scopeHash, (current) => {
    const cursor = current || {
      version: 1,
      memberId,
      intervalMs: PATROL_INTERVAL_MS,
      leaseToken: null,
      leaseUntil: null,
      lastRunId: null,
      lastRunStartedAt: null,
      lastRunCompletedAt: null,
      nextDueAt: null,
      repoCursor: null,
      inProgressRunId: null,
      completedReposInRun: [],
      pageCheckpoint: null,
      runCount: 0,
      zeroModelCalls: true,
      lastSummary: null,
    };

    const leaseExpiresMs = cursor.leaseUntil ? Date.parse(cursor.leaseUntil) : NaN;
    if (cursor.leaseToken && Number.isFinite(leaseExpiresMs) && leaseExpiresMs > nowMs) {
      return { abort: true, result: { skipped: true, reason: 'lease_active', nextDueAt: cursor.leaseUntil, cursor } };
    }

    const interruptedRun = Boolean(cursor.inProgressRunId);
    const interruptedFresh = interruptedRun
      && isValidIso(cursor.lastRunStartedAt)
      && (nowMs - Date.parse(cursor.lastRunStartedAt)) < PATROL_INTERVAL_MS;

    if (!interruptedRun && respectSchedule && cursor.nextDueAt && nowMs < Date.parse(cursor.nextDueAt)) {
      return { abort: true, result: { skipped: true, reason: 'not_due', nextDueAt: cursor.nextDueAt, cursor } };
    }

    const resuming = !repoFilter && interruptedFresh;
    const activeRunId = resuming ? cursor.inProgressRunId : runId;
    const completedReposInRun = resuming && Array.isArray(cursor.completedReposInRun)
      ? [...cursor.completedReposInRun] : [];

    const next = {
      ...cursor,
      memberId,
      intervalMs: PATROL_INTERVAL_MS,
      leaseToken,
      leaseUntil,
      inProgressRunId: repoFilter ? (cursor.inProgressRunId || null) : activeRunId,
      completedReposInRun: repoFilter ? (cursor.completedReposInRun || []) : completedReposInRun,
      lastRunStartedAt: repoFilter ? (cursor.lastRunStartedAt || nowIso) : (resuming ? cursor.lastRunStartedAt : nowIso),
      zeroModelCalls: true,
    };
    return {
      value: next,
      result: { skipped: false, runId: activeRunId, leaseToken, resuming, completedReposInRun },
    };
  });

  if (!written) return result;
  return { ...result, cursor: value };
}

function isLeaseValid(cursor, leaseToken, currentLeaseNowMs) {
  if (!cursor || cursor.leaseToken !== leaseToken) return false;
  const leaseExpiresMs = cursor.leaseUntil ? Date.parse(cursor.leaseUntil) : NaN;
  return Number.isFinite(leaseExpiresMs) && leaseExpiresMs > currentLeaseNowMs;
}

async function hasActivePatrolLease(table, scopeHash, leaseToken, currentLeaseNowMs) {
  const { value } = await readJsonEntity(table, 'pr_gov_cursor', scopeHash);
  return isLeaseValid(value, leaseToken, currentLeaseNowMs);
}

async function renewPatrolLease(table, scopeHash, leaseToken, currentLeaseNowMs, leaseMs) {
  const leaseUntil = new Date(currentLeaseNowMs + leaseMs).toISOString();
  const { written } = await casMutateJsonEntity(table, 'pr_gov_cursor', scopeHash, (cursor) => {
    if (!isLeaseValid(cursor, leaseToken, currentLeaseNowMs)) return { abort: true };
    return { value: { ...cursor, leaseUntil } };
  });
  return { written };
}

async function checkpointRepoCompletion(table, scopeHash, leaseToken, repo, pageCheckpoint, currentLeaseNowMs, { repoFilter, leaseMs }) {
  const leaseUntil = new Date(currentLeaseNowMs + leaseMs).toISOString();
  const { written } = await casMutateJsonEntity(table, 'pr_gov_cursor', scopeHash, (cursor) => {
    if (!isLeaseValid(cursor, leaseToken, currentLeaseNowMs)) return { abort: true };
    if (repoFilter) {
      return { value: { ...cursor, leaseUntil } };
    }
    const completed = new Set(Array.isArray(cursor.completedReposInRun) ? cursor.completedReposInRun : []);
    completed.add(repo);
    return {
      value: {
        ...cursor,
        leaseUntil,
        repoCursor: repo,
        completedReposInRun: [...completed].sort(),
        pageCheckpoint: pageCheckpoint || cursor.pageCheckpoint || null,
      },
    };
  });
  return { written };
}

async function finishPatrolCursor(table, scopeHash, leaseToken, { runId, nowMs, currentLeaseNowMs, repoFilter, summary, pageCheckpoint }) {
  const nowIso = new Date(nowMs).toISOString();
  const nextDueAt = new Date(nowMs + PATROL_INTERVAL_MS).toISOString();
  const { written, value } = await casMutateJsonEntity(table, 'pr_gov_cursor', scopeHash, (cursor) => {
    if (!isLeaseValid(cursor, leaseToken, currentLeaseNowMs)) return { abort: true };
    if (repoFilter) {
      const nextPageCheckpoint = pageCheckpoint
        ? pageCheckpoint
        : (cursor.pageCheckpoint?.repo === repoFilter ? null : (cursor.pageCheckpoint || null));
      return {
        value: {
          ...cursor,
          leaseToken: null,
          leaseUntil: null,
          lastRunId: runId,
          lastRunCompletedAt: nowIso,
          pageCheckpoint: nextPageCheckpoint,
          runCount: (Number(cursor.runCount) || 0) + 1,
          zeroModelCalls: true,
        },
      };
    }
    return {
      value: {
        ...cursor,
        leaseToken: null,
        leaseUntil: null,
        inProgressRunId: null,
        completedReposInRun: [],
        lastRunId: runId,
        lastRunCompletedAt: nowIso,
        nextDueAt,
        pageCheckpoint: pageCheckpoint || null,
        runCount: (Number(cursor.runCount) || 0) + 1,
        zeroModelCalls: true,
        lastSummary: summary,
      },
    };
  });
  return { written, value };
}

function buildPublicCursor(cursor, nowMs, visibleRepos = []) {
  if (!cursor) {
    return {
      lastRunId: null,
      lastRunStartedAt: null,
      lastRunCompletedAt: null,
      nextDueAt: null,
      repoCursor: null,
      runCount: 0,
      leaseActive: false,
      interrupted: false,
      pageCheckpoint: null,
    };
  }
  const visibleSet = new Set(visibleRepos);
  const leaseExpiresMs = cursor.leaseUntil ? Date.parse(cursor.leaseUntil) : NaN;
  const leaseActive = Boolean(cursor.leaseToken && Number.isFinite(leaseExpiresMs) && leaseExpiresMs > nowMs);
  const repoCursor = cursor.repoCursor && visibleSet.has(cursor.repoCursor) ? cursor.repoCursor : null;
  const pageCheckpoint = cursor.pageCheckpoint && visibleSet.has(cursor.pageCheckpoint.repo)
    ? cursor.pageCheckpoint : null;
  return {
    lastRunId: cursor.lastRunId || null,
    lastRunStartedAt: cursor.lastRunStartedAt || null,
    lastRunCompletedAt: cursor.lastRunCompletedAt || null,
    nextDueAt: cursor.nextDueAt || null,
    repoCursor,
    runCount: Number(cursor.runCount) || 0,
    leaseActive,
    interrupted: Boolean(cursor.inProgressRunId),
    pageCheckpoint,
  };
}

async function readPrGovernanceSnapshot({
  store,
  member,
  nowMs = Date.now(),
  repoFilter = '',
  openPrAgesOnly = false,
  scope,
} = {}) {
  if (!member?.memberId) throw new Error('Authenticated member is required.');
  const { repos: authorizedRepos, accessibleSessions, nodeMap } = scope
    || await discoverAuthorizedVisibleRepos(store, member, { nowMs });
  const normalizedFilter = repoFilter ? normalizeRepo(repoFilter) : '';
  if (repoFilter && !normalizedFilter) {
    throw Object.assign(new Error('Expected a valid GitHub owner/repo.'), { status: 400, code: 'INVALID_REPO' });
  }
  if (normalizedFilter && !authorizedRepos.includes(normalizedFilter)) {
    throw Object.assign(new Error('This repository is not registered in an accessible GitHub workspace.'), { status: 403, code: 'FORBIDDEN' });
  }

  const targetRepos = normalizedFilter ? [normalizedFilter] : authorizedRepos;
  const scopeHash = scopeHashOf(member.memberId);
  const table = await openGovernanceTable(store);

  const [{ value: cursor }, storedRepoRows] = await Promise.all([
    openPrAgesOnly ? {} : readJsonEntity(table, 'pr_gov_cursor', scopeHash),
    listJsonEntities(table, repoPartitionKey(scopeHash)),
  ]);
  const storedReposByName = new Map(storedRepoRows.map(({ value }) => [value.repo, value]));

  const repos = [];
  const pullRequests = [];
  for (const repo of targetRepos) {
    const repoState = storedReposByName.get(repo) || {
      repo,
      readbackState: 'unpatrolled',
      reason: null,
      httpStatus: null,
      lastCheckedAt: null,
      lastCompleteAt: null,
      openPrCount: 0,
      pagesFetched: 0,
      truncated: false,
      pageCheckpoint: null,
      incompleteCheckPrCount: 0,
      error: null,
    };
    repos.push(repoState);
    const prRows = await listJsonEntities(table, prPartitionKey(scopeHash, repo));
    for (const { value } of prRows) {
      if (value?.repo !== repo) continue;
      if (openPrAgesOnly) {
        const { prNumber, prCreatedAt, lastObservedAt } = value;
        pullRequests.push({ repo, prNumber, prCreatedAt, lastObservedAt });
      } else {
        pullRequests.push(value);
      }
    }
  }

  // The aggregate does not need linked-order hydration, triage, or the cursor.
  if (openPrAgesOnly) return { repos, pullRequests };

  pullRequests.sort((a, b) => a.repo.localeCompare(b.repo) || a.prNumber - b.prNumber);

  const sessionById = new Map(accessibleSessions.map((session) => [session.sessionId, session]));
  const accessByOrder = new Map();
  function readAccessibleStoredOrder(link) {
    if (!isOperationalWorkOrderOwner(sessionById.get(link.roomId))) return null;
    const key = `${link.roomId}/${link.workOrderId}`;
    if (!accessByOrder.has(key)) {
      accessByOrder.set(key, store.getWorkOrder(link.roomId, link.workOrderId).then((order) => (
        order && canAccessWorkOrder(member, order, nodeMap) ? order : null
      )));
    }
    return accessByOrder.get(key);
  }
  const triageActions = (await mapWithBoundedConcurrency(pullRequests, 8, async (pr) => {
    const links = pr.linkedWorkOrders || [];
    pr.linkedWorkOrders = [];
    let stale = false;
    for (const link of links) {
      const order = await readAccessibleStoredOrder(link);
      if (!order) continue;
      if (link.binding) {
        const { refs } = extractPrRefsFromOrder(order, sessionById.get(link.roomId));
        const ref = refs.find(({ repo, prNumber }) => repo === pr.repo && prNumber === pr.prNumber);
        const current = orderBinding(order, ref);
        stale ||= current?.headSha !== pr.headSha || current.version !== link.binding;
      }
      pr.linkedWorkOrders.push(link);
    }
    let actions = [];
    if (stale || pr.linkedWorkOrders.length !== links.length) {
      pr.blockedWork = null;
    } else if (pr.triageMilestones?.length) {
      const { value } = await readJsonEntity(table, headPartitionKey(scopeHash, pr.repo), headRowKey(pr));
      const items = Object.fromEntries(pr.triageMilestones.filter((key) => value?.items?.[key])
        .map((key) => [key, value.items[key]]));
      actions = projectTriage(pr, items, nowMs);
    }
    for (const link of pr.linkedWorkOrders) delete link.binding;
    return actions;
  })).flat();
  const blockedWork = pullRequests.filter((pr) => pr.blockedWork).map((pr) => ({
    repo: pr.repo, prNumber: pr.prNumber, headSha: pr.headSha, ...pr.blockedWork,
  }));
  const wakeSignals = triageActions.flatMap((action) => action.wakeSignal ? [action.wakeSignal] : []);
  const pendingReview = pullRequests.filter((p) => p.ledgerState === 'unlinked');
  const readyUnhandled = pullRequests
    .filter((p) => Boolean(p.emittedReadyAlert))
    .map((p) => ({
      ...p.emittedReadyAlert,
      timingPaused: p.timingPaused,
      observationState: p.observationState,
      readyGateEvidenceMs: p.readyGateEvidenceMs,
    }));
  const paused = pullRequests.filter((p) => p.timingPaused);

  const milestoneAlerts = [];
  const milestoneAlertCounts = { '2h': 0, '24h': 0, '48h': 0 };
  for (const pr of pullRequests) {
    for (const milestone of UNMANAGED_MILESTONES) {
      const entry = pr.emittedMilestones?.[milestone.key];
      if (entry) {
        milestoneAlerts.push(entry);
        milestoneAlertCounts[milestone.key] += 1;
      }
    }
  }

  const summary = {
    authorizedRepoCount: targetRepos.length,
    completeRepos: repos.filter((r) => r.readbackState === READBACK_STATES.COMPLETE).length,
    unreadableRepos: repos.filter((r) => r.readbackState === READBACK_STATES.UNREADABLE).length,
    permissionDeniedRepos: repos.filter((r) => r.readbackState === READBACK_STATES.PERMISSION_DENIED).length,
    unpatrolledRepos: repos.filter((r) => r.readbackState === 'unpatrolled').length,
    openPrCount: pullRequests.length,
    draftPrCount: pullRequests.filter((p) => p.isDraft).length,
    linkedCount: pullRequests.filter((p) => p.ledgerState === 'linked').length,
    unlinkedCount: pendingReview.length,
    pendingReviewCount: pendingReview.length,
    managedCount: pullRequests.filter((p) => p.governanceStatus === 'managed').length,
    unmanagedCount: pullRequests.filter((p) => p.governanceStatus === 'unmanaged' || p.governanceStatus === 'pending_review').length,
    pausedCount: paused.length,
    readyUnhandledCount: readyUnhandled.length,
    milestoneAlertCounts,
    triageCount: triageActions.length,
    blockedWorkCount: blockedWork.filter((entry) => entry.state !== 'in_progress').length,
    wakeSignalCount: wakeSignals.length,
  };

  return {
    ok: true,
    memberId: member.memberId,
    generatedAt: new Date(nowMs).toISOString(),
    policy: GOVERNANCE_POLICY,
    cursor: buildPublicCursor(cursor, nowMs, targetRepos),
    summary,
    repos,
    pullRequests,
    pendingReview,
    readyUnhandled,
    milestoneAlerts,
    paused,
    triageActions,
    blockedWork,
    wakeSignals,
  };
}

async function runPrGovernancePatrol({
  store,
  member,
  nowMs = Date.now(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  resolveToken,
  repoFilter = '',
  respectSchedule = true,
  perPage = DEFAULT_PER_PAGE,
  maxPagesPerRun = DEFAULT_MAX_PAGES_PER_RUN,
  checkPerPage = DEFAULT_CHECK_PER_PAGE,
  maxCheckPages = DEFAULT_MAX_CHECK_PAGES,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  wallClock = Date.now,
  scheduledTick = false,
} = {}) {
  if (!member?.memberId) throw new Error('Authenticated member is required.');
  if (!Number.isFinite(nowMs)) throw new Error('nowMs must be finite.');
  const startWallMs = wallClock();
  const leaseNowMs = () => nowMs + Math.max(0, wallClock() - startWallMs);
  const leaseMs = roomSweepSignal() ? COOPERATIVE_PATROL_LEASE_MS : PATROL_LEASE_MS;

  const normalizedFilter = repoFilter ? normalizeRepo(repoFilter) : '';
  if (repoFilter && !normalizedFilter) {
    throw Object.assign(new Error('Expected a valid GitHub owner/repo.'), { status: 400, code: 'INVALID_REPO' });
  }

  const { repos: authorizedRepos, nodeMap, accessibleSessions } = await discoverAuthorizedVisibleRepos(store, member, { nowMs });
  if (scheduledTick && !authorizedRepos.length) return null;
  if (normalizedFilter && !authorizedRepos.includes(normalizedFilter)) {
    throw Object.assign(new Error('This repository is not registered in an accessible GitHub workspace.'), { status: 403, code: 'FORBIDDEN' });
  }

  const targetRepos = normalizedFilter ? [normalizedFilter] : authorizedRepos;
  const scopeHash = scopeHashOf(member.memberId);
  const table = await openGovernanceTable(store);

  const claim = await claimPatrolCursor(table, scopeHash, member.memberId, {
    nowMs,
    respectSchedule,
    repoFilter: normalizedFilter,
    leaseMs,
  });

  if (claim.skipped) {
    if (scheduledTick) return { ...claim, runId: null };
    const snapshot = await readPrGovernanceSnapshot({ store, member, nowMs, repoFilter: normalizedFilter });
    return {
      ok: true,
      skipped: true,
      reason: claim.reason,
      nextDueAt: claim.nextDueAt || snapshot.cursor.nextDueAt,
      runId: null,
      memberId: member.memberId,
      newAlerts: [],
      newTriageActionCount: 0,
      snapshot,
    };
  }

  const tokenResolver = typeof resolveToken === 'function'
    ? resolveToken
    : (repo) => defaultResolveRepoToken(repo, env);
  const completedInRun = new Set(claim.completedReposInRun || []);
  const reposToProcess = targetRepos.filter((repo) => !completedInRun.has(repo));
  const { index: ledgerIndex, unreadableRepos, runningMerges } = await buildLedgerPrIndex(
    store, member, accessibleSessions, nodeMap, reposToProcess, nowMs,
  );

  const nowIso = new Date(nowMs).toISOString();
  const newAlerts = [];
  const mergeStalls = [];
  let newTriageActionCount = 0;
  let leaseLost = false;

  for (const repo of reposToProcess) {
    roomSweepSignal()?.throwIfAborted();
    if (!await hasActivePatrolLease(table, scopeHash, claim.leaseToken, leaseNowMs())) {
      leaseLost = true;
      break;
    }

    const token = String(tokenResolver(repo) || '');
    const result = unreadableRepos.has(repo) ? {
      readbackState: READBACK_STATES.UNREADABLE,
      reason: 'ledger_unreadable',
      httpStatus: null,
      pagesFetched: 0,
      truncated: false,
      error: 'Could not verify work-order PR associations.',
    } : await fetchRepoOpenPullRequests(repo, {
      fetchImpl,
      token,
      perPage,
      maxPagesPerRun,
      checkPerPage,
      maxCheckPages,
      requestTimeoutMs,
      includeChecks: true,
    });

    // Atomically verify non-expired lease ownership and extend leaseUntil before any PR/repo writes or deletes.
    const renewed = await renewPatrolLease(table, scopeHash, claim.leaseToken, leaseNowMs(), leaseMs);
    if (!renewed.written) {
      leaseLost = true;
      break;
    }

    const prPart = prPartitionKey(scopeHash, repo);
    const headPart = headPartitionKey(scopeHash, repo);
    const ownsLease = () => hasActivePatrolLease(table, scopeHash, claim.leaseToken, leaseNowMs());
    const existingRows = await listJsonEntities(table, prPart);
    const existingByNumber = new Map(existingRows.map(({ entity, value }) => [value.prNumber, { entity, value }]));
    let incompleteCheckPrCount = 0;
    const repoStalls = [];

    if (result.readbackState === READBACK_STATES.COMPLETE) {
      const seenNumbers = new Set(result.prs.map(({ prNumber }) => prNumber));
      const closedCandidates = runningMerges.get(repo) || [];
      closedCandidates.sort((a, b) => a.roomId.localeCompare(b.roomId) || a.workOrderId.localeCompare(b.workOrderId));
      if (closedCandidates.length) {
        const offset = (Math.floor(nowMs / PATROL_INTERVAL_MS) * MAX_RUNNING_MERGE_READS) % closedCandidates.length;
        const batch = closedCandidates.slice(offset).concat(closedCandidates.slice(0, offset)).slice(0, MAX_RUNNING_MERGE_READS);
        const stalls = await mapWithBoundedConcurrency(batch, MAX_RUNNING_MERGE_READS, async (order) => {
          if (!await ownsLease()) return null;
          const reader = createGitHubIssueReader(repo, {
            token, fetchImpl, signal: roomSweepSignal(AbortSignal.timeout(Math.min(requestTimeoutMs, 1500))),
          });
          return reconcileRunningMergedOrder({
            store, order, reader, nowMs, ownsLease, send: sendToGroup, openNumbers: seenNumbers,
            readIssueLink: typeof store.getWorkOrderIssueLink === 'function',
          }).catch((error) => {
            roomSweepSignal()?.throwIfAborted();
            console.warn('[pr-governance-patrol] Deferred running merge reconciliation.', error.name);
            return null;
          });
        });
        const found = stalls.filter(Boolean);
        mergeStalls.push(...found);
        repoStalls.push(...found);
      }
      const evaluatedPrs = await mapWithBoundedConcurrency(result.prs, 6, async (pr) => {
        const prev = existingByNumber.get(pr.prNumber)?.value;
        if (Date.parse(prev?.lastObservedAt) > nowMs) return null;
        if (!await ownsLease()) {
          leaseLost = true;
          return null;
        }
        const linkedOrders = ledgerIndex.get(`${repo}#${pr.prNumber}`) || [];
        const observed = await observePr(table, headPart, pr, linkedOrders, prev, nowMs, {
          fetchImpl, token, requestTimeoutMs, ownsLease,
        });
        if (!observed || !await ownsLease()) {
          leaseLost = true;
          return null;
        }
        const saved = await casMutateJsonEntity(table, prPart, prRowKey(pr.prNumber), (latestPrev) => {
          if (Date.parse(latestPrev?.lastObservedAt) > nowMs) return { abort: true };
          const evaluated = evaluatePrRecord(latestPrev, pr, linkedOrders, observed.observation, nowMs);
          evaluated.record.blockedWork = stampBlockedWork(
            observed.block, latestPrev?.headSha === pr.headSha ? latestPrev.blockedWork : null, nowMs,
          );
          evaluated.record.triageMilestones = triageMilestones(evaluated.record, latestPrev);
          return { value: evaluated.record, result: evaluated.newAlerts };
        });
        if (!saved.written) return null;
        const actions = await persistTriage(table, headPart, saved.value, nowMs);
        return { paused: saved.value.timingPaused, alerts: saved.result, actions, stall: stalledPrFinding(saved.value, nowMs) };
      });
      for (const entry of evaluatedPrs.filter(Boolean)) {
        if (entry.paused) incompleteCheckPrCount += 1;
        newAlerts.push(...entry.alerts);
        newTriageActionCount += entry.actions;
        if (entry.stall) repoStalls.push(entry.stall);
      }
      if (leaseLost) break;

      // Remove PRs that are confirmed closed/merged on a COMPLETE open-PR listing.
      for (const [prNumber, { entity }] of existingByNumber.entries()) {
        if (!seenNumbers.has(prNumber)) {
          await deleteJsonEntity(table, prPart, prRowKey(prNumber), entity.etag);
        }
      }
    } else {
      // Unreadable or permission_denied: preserve every tracked PR and PAUSE timing!
      for (const [prNumber, { value: prev }] of existingByNumber.entries()) {
        if (Date.parse(prev.lastObservedAt) > nowMs) continue;
        if (!await hasActivePatrolLease(table, scopeHash, claim.leaseToken, leaseNowMs())) {
          leaseLost = true;
          break;
        }
        const probe = await reservePrProbe(table, headPart, prev, nowMs, 'evidence');
        await casMutateJsonEntity(table, prPart, prRowKey(prNumber), (latestPrev) => {
          if (!latestPrev || latestPrev.headSha !== prev.headSha || Date.parse(latestPrev.lastObservedAt) > nowMs) {
            return { abort: true };
          }
          const value = computePausedPrRecord(latestPrev, result.readbackState, result.reason, nowIso);
          value.blockedWork = stampBlockedWork(
            attachPrProbe(classifyWork(value, [], result.reason), probe.value?.probes?.evidence), latestPrev.blockedWork, nowMs,
          );
          return { value };
        });
      }
      if (leaseLost) break;
    }

    await casMutateJsonEntity(table, repoPartitionKey(scopeHash), repoHashOf(repo), (prevRepo) => ({
      value: {
        repo,
        readbackState: result.readbackState,
        reason: result.reason,
        httpStatus: result.httpStatus,
        lastCheckedAt: nowIso,
        lastCompleteAt: result.readbackState === READBACK_STATES.COMPLETE ? nowIso : (prevRepo?.lastCompleteAt || null),
        openPrCount: result.readbackState === READBACK_STATES.COMPLETE ? result.prs.length : existingByNumber.size,
        pagesFetched: result.pagesFetched,
        truncated: result.truncated,
        pageCheckpoint: result.pageCheckpoint || null,
        incompleteCheckPrCount,
        error: result.error,
        projectStalls: repoStalls.map((item) => projectPatrol.prPatrolFinding(item, repo)).filter(Boolean)
          .sort((a, b) => a.prNumber - b.prNumber).slice(0, MAX_PROJECT_STALLS_PER_REPO),
      },
    }));

    const checkpoint = await checkpointRepoCompletion(
      table,
      scopeHash,
      claim.leaseToken,
      repo,
      result.pageCheckpoint,
      leaseNowMs(),
      { repoFilter: normalizedFilter, leaseMs },
    );
    if (!checkpoint.written) {
      leaseLost = true;
      break;
    }
  }

  const preFinishSnapshot = await readPrGovernanceSnapshot({ store, member, nowMs, repoFilter: normalizedFilter });
  if (leaseLost) {
    return {
      ok: false,
      skipped: true,
      reason: 'lease_lost',
      runId: claim.runId,
      memberId: member.memberId,
      newAlerts,
      newTriageActionCount,
      snapshot: preFinishSnapshot,
    };
  }

  const activePageCheckpoint = preFinishSnapshot.repos.find((r) => r.pageCheckpoint)?.pageCheckpoint || null;
  const finish = await finishPatrolCursor(table, scopeHash, claim.leaseToken, {
    runId: claim.runId,
    nowMs,
    currentLeaseNowMs: leaseNowMs(),
    repoFilter: normalizedFilter,
    summary: { ...preFinishSnapshot.summary, newAlertCount: newAlerts.length, newTriageActionCount },
    pageCheckpoint: activePageCheckpoint,
  });

  if (!finish.written) {
    return {
      ok: false,
      skipped: true,
      reason: 'lease_lost',
      runId: claim.runId,
      memberId: member.memberId,
      newAlerts,
      newTriageActionCount,
      snapshot: preFinishSnapshot,
    };
  }

  const finishedCursor = finish.value;
  const snapshot = {
    ...preFinishSnapshot,
    cursor: buildPublicCursor(finishedCursor, nowMs, targetRepos),
  };

  return {
    ok: true,
    skipped: false,
    reason: null,
    runId: claim.runId,
    memberId: member.memberId,
    startedAt: finishedCursor?.lastRunStartedAt || nowIso,
    completedAt: finishedCursor?.lastRunCompletedAt || nowIso,
    nextDueAt: finishedCursor?.nextDueAt || null,
    newAlerts,
    newTriageActionCount,
    snapshot,
    mergeStalls,
  };
}

function stalledPrFinding(pr, observedAt) {
  if (pr.timingPaused || pr.isDraft || pr.observationState !== READBACK_STATES.COMPLETE
    || Date.parse(pr.lastObservedAt) !== observedAt || pr.blockedWork?.state === 'human_decision') return null;
  const block = pr.blockedWork;
  const persistedBlock = (block?.state === 'needs_rework' || block?.probe?.status === 'exhausted_unconfirmed')
    && observedAt - Date.parse(block.firstObservedAt) >= READY_GATE_UNHANDLED_MS;
  if (!pr.emittedReadyAlert && !persistedBlock
    && (block?.state === 'in_progress' || !pr.emittedMilestones?.['2h'])) return null;
  return { kind: 'stalled_pr', repo: pr.repo, prNumber: pr.prNumber };
}

async function readProjectPrStalls(store, memberId, repos, nowMs) {
  const githubRepos = [...new Set(repos.map(normalizeRepo).filter(Boolean))].sort();
  if (!githubRepos.length) return [];
  const table = await openGovernanceTable(store, { readOnly: true });
  const scopeHash = scopeHashOf(memberId);
  return (await mapWithBoundedConcurrency(githubRepos, 6, async (repo) => {
    const { value } = await readJsonEntity(table, repoPartitionKey(scopeHash), repoHashOf(repo));
    const observedAt = Date.parse(value?.lastCheckedAt);
    if (value?.repo !== repo || value.readbackState !== READBACK_STATES.COMPLETE
      || !(observedAt <= nowMs && nowMs - observedAt <= 2 * PATROL_INTERVAL_MS)) return [];
    // Older patrol rows have the same observations in their PR entities.
    const items = value.projectStalls ?? (await listJsonEntities(table, prPartitionKey(scopeHash, repo)))
      .map(({ value: pr }) => stalledPrFinding(pr, observedAt)).filter(Boolean);
    return items.map((item) => projectPatrol.prPatrolFinding(item, repo)).filter(Boolean)
      .sort((a, b) => a.prNumber - b.prNumber).slice(0, MAX_PROJECT_STALLS_PER_REPO);
  })).flat();
}

async function routePrStallWakes({ store, member, nowMs, findings, env }) {
  if (!findings.length) return [];
  const projects = (await store.listProjects(member.memberId)).filter((project) => !project.archived);
  const ownedRepos = new Set();
  const wakes = [];
  for (const project of projects) {
    const repos = projectRepos(project);
    const owned = findings.filter(({ repo }) => repos.includes(normalizeRepo(repo)));
    if (!owned.length) continue;
    for (const { repo } of owned) ownedRepos.add(repo);
    wakes.push(await projectPatrol.wakeProjectLeadOnPatrol({
      store, member, project, nowMs, source: 'pr_governance', findings: owned, env,
    }));
  }
  const unowned = findings.filter(({ repo }) => !ownedRepos.has(repo));
  if (unowned.length) await throughputWake.wakeSuperMasterOnStall({
    store, member, nowMs, source: 'pr_governance', findings: unowned, env,
  });
  return wakes;
}

async function runPrGovernancePatrolTick({
  store,
  env = process.env,
  nowMs = Date.now(),
  fetchImpl = globalThis.fetch,
  resolveToken,
  members = loadMembers(env),
  context = null,
  perPage = DEFAULT_PER_PAGE,
  maxPagesPerRun = DEFAULT_MAX_PAGES_PER_RUN,
} = {}) {
  const results = [];
  const errors = [];
  let runsExecuted = 0;
  let runsSkipped = 0;
  const owner = members.filter((member) => member.role === 'owner');

  for (const member of members) {
    roomSweepSignal()?.throwIfAborted();
    try {
      const result = await runPrGovernancePatrol({
        store,
        member,
        nowMs,
        env,
        fetchImpl,
        resolveToken,
        respectSchedule: true,
        perPage,
        maxPagesPerRun,
        scheduledTick: true,
      });
      if (!result) continue;
      if (result.skipped) runsSkipped += 1;
      else runsExecuted += 1;
      results.push({
        memberId: member.memberId,
        skipped: result.skipped,
        reason: result.reason,
        nextDueAt: result.nextDueAt,
        runId: result.runId,
        newAlertCount: result.newAlerts?.length || 0,
        newTriageActionCount: result.newTriageActionCount || 0,
        summary: result.snapshot?.summary,
      });
      if (!result.skipped && owner.length === 1 && owner[0] === member) {
        results.at(-1).projectWakes = await routePrStallWakes({
          store, member, nowMs, env,
          findings: [...result.mergeStalls, ...result.snapshot.pullRequests.map((pr) => stalledPrFinding(pr, nowMs)).filter(Boolean)],
        });
      }
    } catch (error) {
      roomSweepSignal()?.throwIfAborted();
      errors.push({ memberId: member.memberId, error: String(error?.message || 'Patrol failed').slice(0, 200) });
      (context?.error || console.error)('PR governance patrol tick failed for member', member.memberId, error?.message || error);
    }
  }

  return {
    ok: errors.length === 0,
    membersChecked: members.length,
    runsExecuted,
    runsSkipped,
    errors,
    results,
    ...(!errors.length && results.length && results.every((entry) => Date.parse(entry.nextDueAt) > nowMs)
      ? { nextAtMs: Math.min(...results.map((entry) => Date.parse(entry.nextDueAt))) } : {}),
  };
}

module.exports = {
  PATROL_INTERVAL_MS,
  PATROL_LEASE_MS,
  READY_GATE_UNHANDLED_MS,
  UNMANAGED_MILESTONES,
  READBACK_STATES,
  GOVERNANCE_POLICY,
  discoverAuthorizedVisibleRepos,
  registeredWorkspaceRepo,
  filterWorkspacesForMember,
  fetchRepoOpenPullRequests,
  readPrGovernanceSnapshot,
  readProjectPrStalls,
  runPrGovernancePatrol,
  runPrGovernancePatrolTick,
};
