'use strict';

const { createHash } = require('node:crypto');
const { normalizeRepo } = require('./githubAuth');
const { hasHumanBoundary } = require('./humanBoundaryGate');

const COLUMNS = Object.freeze(['blocked', 'in_progress', 'important_completed']);
const PAGE_SIZE = 12;
const MAX_BYTES = 48 * 1024;
const COMPLETED_WINDOW = 7 * 24 * 60 * 60 * 1000;
const ACTIVE = new Set(['queued', 'queued_blocked', 'running', 'retrying', 'preparing', 'reworking', 'verifying']);
const VERIFY = new Set(['pending_verification', 'preparing', 'verifying']);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const clock = (value) => (typeof value === 'string' && Date.parse(value)) || 0;
const iso = (time) => new Date(time).toISOString();
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value) ? value.toLowerCase() : '';
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const orderKey = (order) => JSON.stringify([order.roomId, order.workOrderId]);
const issueLinkKey = (repo, order) => JSON.stringify([repo, order.roomId, order.workOrderId]);
const prNumber = (value) => {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};
const prHref = (repo, number) => `https://github.com/${repo}/pull/${number}`;
const PR_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)\/?(?:[?#]\S*)?$/i;
const scopeRepo = (value) => normalizeRepo(typeof value === 'string' ? value.trim() : value?.repo);
const changedAt = (order) => clock(order.lastProgressAt) || clock(order.updatedAt) || clock(order.createdAt);

function prRef(value, repo) {
  if (!value) return 0;
  const number = prNumber(value.prNumber);
  const url = PR_URL.exec(typeof value.prUrl === 'string' ? value.prUrl.trim() : '');
  if ((value.repo != null && scopeRepo(value.repo) !== repo) || (value.prUrl && scopeRepo(url?.[1]) !== repo)
    || (value.prNumber != null && !number) || (url && number && number !== prNumber(url[2]))) return -1;
  return number || prNumber(url?.[2]);
}

function identify(order, sessionRepo, linksByOrder) {
  const bound = order.boundRepo || sessionRepo;
  const repos = new Set(order.refs.flatMap((ref) => {
    const repo = scopeRepo(ref.repo) || scopeRepo(PR_URL.exec(ref.prUrl || '')?.[1]);
    return repo ? [repo] : [];
  }));
  const repo = scopeRepo(bound) || (!bound && repos.size === 1 ? repos.values().next().value : '');
  const link = linksByOrder.get(issueLinkKey(repo, order));
  const validLink = repo && link?.issue?.repo === repo && link.sourceCreatedAt === order.createdAt ? link : null;
  const issue = prNumber(validLink?.issue.number) || (repo && (!order.issue.repo || scopeRepo(order.issue.repo) === repo)
    ? prNumber(order.issue.number || order.issueNumber) : 0);
  const refs = repo ? order.refs.map((ref) => prRef(ref, repo)) : [];
  const prs = [...new Set([...refs.filter((number) => number > 0), ...(validLink?.prNumbers || []).map(prNumber).filter(Boolean)])]
    .sort((a, b) => a - b);
  const ambiguous = refs.includes(-1) || prs.length > 1 || repos.size > 1;
  const key = orderKey(order);
  const namespace = repo || order.roomId;
  const goal = order.goal.id ? JSON.stringify([repo ? 'repo' : 'room', namespace, 'goal', order.goal.id]) : '';
  const issueKey = issue ? JSON.stringify(['repo', repo, 'issue', issue]) : '';
  const number = !ambiguous && prs.length === 1 ? prs[0] : 0;
  return { order, key, repo, issue, issueKey, goal, prs, ambiguous, number, prKey: number ? JSON.stringify(['repo', repo, 'pr', number]) : '' };
}

// Lower-priority anchors can join a single explicit target, never bridge two.
function targetGroups(items) {
  const byId = new Map(items.map((item) => [item.key, item]));
  const goalsByIssue = new Map();
  const goalsByPr = new Map();
  function alias(index, key, target) {
    if (!key || !target) return;
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(target);
  }
  function unique(index, key) {
    const targets = index.get(key);
    return targets?.size === 1 ? targets.values().next().value : '';
  }
  for (const { issueKey, goal } of items) alias(goalsByIssue, issueKey, goal);
  for (const item of items) {
    item.explicitTarget = item.goal || unique(goalsByIssue, item.issueKey) || item.issueKey;
    alias(goalsByPr, item.prKey, item.explicitTarget);
  }
  for (const item of items) {
    item.anchor = item.explicitTarget || unique(goalsByPr, item.prKey) || item.prKey;
    item.edges = [];
  }
  for (const item of items) {
    for (const ref of [item.order.pivotRoot, item.order.continuationOf]) {
      if (!ref.workOrderId) continue;
      const other = byId.get(orderKey({ roomId: ref.roomId || item.order.roomId, workOrderId: ref.workOrderId }));
      if (!other || item === other || item.repo !== other.repo
        || (!item.repo && (item.order.roomId !== other.order.roomId || item.ambiguous || other.ambiguous))) continue;
      item.edges.push(other);
      other.edges.push(item);
    }
  }

  const groups = new Map();
  const add = (key, items) => {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(...items);
  };
  const visited = new Set();
  for (const item of items) {
    if (item.anchor) {
      add(item.anchor, [item]);
      continue;
    }
    if (visited.has(item)) continue;
    const related = [item];
    const anchors = new Set();
    visited.add(item);
    for (const entry of related) {
      for (const other of entry.edges) {
        if (other.anchor) anchors.add(other.anchor);
        else if (!visited.has(other)) {
          related.push(other);
          visited.add(other);
        }
      }
    }
    const [anchor] = anchors;
    const ambiguous = related.some(({ ambiguous }) => ambiguous);
    const canonical = related.reduce((a, b) => a.key < b.key ? a : b);
    const lineage = JSON.stringify([canonical.repo, related.length > 1 ? 'lineage' : 'order', canonical.key]);
    add(!ambiguous && anchors.size === 1 ? anchor : lineage, related);
  }
  return groups;
}

function ciHref(value, repo, number, head) {
  const prefix = `https://github.com/${repo}/`;
  if (typeof value !== 'string' || !value.startsWith(prefix) || value.length > 256) return '';
  const suffix = value.slice(prefix.length);
  return (/^actions\/runs\/[1-9]\d*(?:\/job\/[1-9]\d*)?$/.test(suffix)
    || suffix === `pull/${number}/checks` || (head && suffix === `commit/${head}/checks`)) ? value : '';
}

function prObservation(entry) {
  const { order, repo, number } = entry;
  if (!number) return {};
  const refs = order.refs.filter((ref) => prRef(ref, repo) === number);
  const heads = new Set(refs.map((ref) => sha(ref.headSha)).filter(Boolean));
  const head = sha(order.headSha) || (heads.size === 1 ? heads.values().next().value : '');
  const ci = order.ci;
  const exactCi = head && sha(ci.headSha) === head && prRef(ci, repo) === number;
  const runId = prNumber(ci.runId);
  const ciUrl = (exactCi && (ciHref(ci.runUrl || ci.ciUrl, repo, number, head)
    || (runId && `https://github.com/${repo}/actions/runs/${runId}`)))
    || ciHref(order.deliveryCiUrl, repo, number, head);
  return {
    ciUrl,
    ciAt: exactCi ? clock(ci.checkedAt) || clock(ci.evaluatedAt) : 0,
    head,
    passingCi: Boolean(exactCi && ci.status === 'passed'),
    requiredFailure: Boolean(exactCi && ci.requiredFailure),
    open: (exactCi || refs.some((ref) => ref.isDraft !== true
      && (ref.state === 'open' || ref.state === 'pr_ready' || ref.status === 'open')))
      && !refs.some((ref) => ref.state === 'closed' || ref.status === 'closed'),
  };
}

function receipts({ order, repo, number }, now) {
  const { merge, merged, deployed, operation } = order;
  if (!number || completionNoise(order)) return {};
  const mergeMatch = merge.status === 'merged' && (!prRef(merge, repo) || prRef(merge, repo) === number);
  const releaseMatch = merged.status === 'confirmed' && (!prRef(merged, repo) || prRef(merged, repo) === number);
  const operationMatch = operation.status === 'passed' && operation.state === 'pr_merged'
    && prRef(operation, repo) === number;
  const commit = (mergeMatch && sha(merge.mergeCommitSha)) || (releaseMatch && sha(merged.sha))
    || (operationMatch && sha(operation.mergeSha));
  const mergedAt = (mergeMatch && clock(merge.mergedAt)) || (releaseMatch && clock(merged.mergedAt || merged.verifiedAt))
    || (operationMatch && clock(operation.mergedAt));
  if (!commit || !mergedAt || mergedAt > now || (releaseMatch && sha(merged.sha) && sha(merged.sha) !== commit)) return {};
  const branch = (mergeMatch && merge.expectedBaseRef) || (releaseMatch && merged.baseRef) || (operationMatch && operation.baseRef);
  const deployedCommit = sha(deployed.sha) || sha(order.deployedCommit);
  const batched = deployed.source === 'post_merge_production' && sha(deployed.mergeCommitSha) === commit
    && ['identical', 'ahead'].includes(deployed.comparison);
  const deployAt = clock(deployed.deployedAt || deployed.verifiedAt || order.deployCheckedAt);
  const deployConfirmed = (deployed.status === 'confirmed' || (!deployed.status
    && ['deployed', 'live_verified', 'live_failed'].includes(order.deployStage)))
    && deployedCommit && (deployedCommit === commit || batched)
    && (!deployed.mergeCommitSha || sha(deployed.mergeCommitSha) === commit)
    && deployAt >= mergedAt && deployAt <= now;
  const deploying = deployed.note === 'production_deployment_in_progress' && sha(deployed.mergeCommitSha) === commit;
  return { mergedAt, main: branch === 'main' || (!branch && batched && deployConfirmed),
    deploying, ...(deployConfirmed ? { deployAt, deployedCommit } : {}) };
}

const closed = (order) => order.stoppedAt || order.cancelledAt || order.revokedAt || order.superseded
  || order.supersededAt || order.archivedAt || order.humanResolvedAt
  || ['stopped', 'cancelled', 'canceled', 'archived', 'superseded'].includes(order.status);
const completionNoise = (order) => ['review', 'reroute', 'cancel'].includes(order.taskType);

function blocker({ order, number }, observation, receipt, now) {
  if (closed(order)) return null;
  const { merge } = order;
  const currentMerge = number && merge.status === 'failed'
    && (!merge.verificationRunId || merge.verificationRunId === order.verificationRunId)
    && (!order.headSha || sha(merge.headSha) === sha(order.headSha));
  const result = (code, nextAction, time, owner = false) => ({
    code, nextAction, at: iso(time || changedAt(order) || now),
    responsibility: owner || !order.assignee ? 'needsOwner' : 'hasAssignee',
    ...(owner || !order.assignee ? {} : { assignee: order.assignee }),
    source: { roomId: order.roomId, workOrderId: order.workOrderId },
  });
  if (order.pendingHumanApproval || order.pendingApproval || (hasHumanBoundary(order) && order.verificationStatus !== 'verified')) {
    return result('human_approval', 'obtain_required_approval', 0, true);
  }
  if (!receipt.mergedAt && (observation.requiredFailure || (currentMerge && merge.code === 'CI_FAILED'))) {
    return result('required_ci_failure', 'rerun_required_ci_on_current_head', observation.ciAt || clock(merge.failedAt));
  }
  if (!receipt.mergedAt && currentMerge && (merge.code === 'MERGE_CONFLICT'
    || (merge.code === 'POLICY_BLOCKED' && merge.conflict))) {
    return result('merge_conflict', 'resolve_conflict_and_recheck_pr', clock(merge.failedAt));
  }
  if (order.breaker && order.verificationStatus !== 'verified') {
    return result('critic_breaker', 'review_rejections_and_reset_delivery_plan');
  }
  const deadline = order.verificationStatus === 'verifying' ? clock(order.verificationDeadlineAt) : 0;
  const mergeDeadline = Number.isFinite(merge.deadlineAt) ? merge.deadlineAt : clock(merge.deadlineAt);
  if ((order.slaDeadline && order.slaDeadline <= now && clock(order.lastProgressAt) < order.slaDeadline
      && (ACTIVE.has(order.status) || order.activeStep || VERIFY.has(order.verificationStatus)))
    || (deadline && deadline <= now && clock(order.verificationLastProgressAt) < deadline)
    || (!receipt.mergedAt && mergeDeadline && mergeDeadline <= now && clock(merge.exhaustedAt))) {
    return result('sla_stall', 'restore_progress_and_verify_current_step', deadline || order.slaDeadline || clock(merge.exhaustedAt));
  }
  return null;
}

const BLOCKER_RANK = ['human_approval', 'required_ci_failure', 'merge_conflict', 'critic_breaker', 'sla_stall'];

function classifyTarget(groupKey, entries, now) {
  entries.sort((a, b) => changedAt(b.order) - changedAt(a.order) || compare(a.key, b.key));
  const [{ repo, order: latest }] = entries;
  const representative = entries.find(({ goal, order }) => goal === groupKey && order.goal.title)?.order
    || entries.find(({ order }) => !completionNoise(order))?.order || latest;
  const observations = entries.map((entry) => {
    const observation = prObservation(entry);
    const receipt = receipts(entry, now);
    return { ...entry, observation, receipt, blocker: blocker(entry, observation, receipt, now) };
  });
  const resolvedPrs = new Map();
  const passedHeads = new Map();
  for (const { number, observation, receipt } of observations) {
    if (receipt.mergedAt) resolvedPrs.set(number, Math.max(resolvedPrs.get(number) || 0, receipt.mergedAt));
    if (observation.passingCi) {
      const key = `${number}:${observation.head}`;
      passedHeads.set(key, Math.max(passedHeads.get(key) || 0, observation.ciAt));
    }
  }
  const blockers = observations.flatMap(({ number, blocker, observation }) => {
    if (!blocker) return [];
    if (['required_ci_failure', 'merge_conflict'].includes(blocker.code) && resolvedPrs.get(number) >= clock(blocker.at)) return [];
    if (blocker.code === 'required_ci_failure' && passedHeads.get(`${number}:${observation.head}`) > clock(blocker.at)) return [];
    return [blocker];
  })
    .sort((a, b) => BLOCKER_RANK.indexOf(a.code) - BLOCKER_RANK.indexOf(b.code) || compare(b.at, a.at));
  const prMap = new Map();
  for (const { prs, number, ambiguous, observation, receipt } of observations) {
    for (const n of prs) {
      if (!prMap.has(n)) prMap.set(n, { number: n, url: prHref(repo, n), receipt: {} });
    }
    if (!number || ambiguous) continue;
    const pr = prMap.get(number);
    if (!pr.ciUrl && observation.ciUrl) pr.ciUrl = observation.ciUrl;
    if (receipt.mergedAt && (!pr.receipt.mergedAt || (receipt.deployAt || 0) > (pr.receipt.deployAt || 0)
      || (!pr.receipt.deployAt && receipt.mergedAt > pr.receipt.mergedAt))) pr.receipt = receipt;
  }
  const prs = [...prMap.values()].sort((a, b) => a.number - b.number);
  const conclusionGoal = entries.some(({ order }) => order.goal.outcome === 'conclusion');
  const mergeGoal = entries.some(({ order }) => order.goal.outcome === 'merge' || order.profile === 'merge_only');
  const deployGoal = entries.some(({ order }) => ['cloud_deploy', 'host_rollout'].includes(order.profile) || order.goal.outcome === 'deploy')
    || (!mergeGoal && !conclusionGoal && entries.some(({ order }) => order.userVisibleProductionChange || order.deploymentBatch
      || (order.deployed.status && order.deployed.status !== 'not_applicable')));
  const important = entries.some(({ order }) => order.important || ['P0', 'P1'].includes(order.priority.toUpperCase()));
  const allMerged = prs.length && prs.every(({ receipt }) => receipt.mergedAt);
  const allMain = allMerged && prs.every(({ receipt }) => receipt.main);
  const allDeployed = allMerged && prs.every(({ receipt }) => receipt.deployAt);
  const conclusionAt = observations.reduce((at, { order }) => {
    if (completionNoise(order) || order.verificationStatus !== 'verified' || closed(order) && !order.archivedAt) return at;
    const time = order.conclusion.status === 'verified' ? clock(order.conclusion.verifiedAt)
      : (order.goal.outcome === 'conclusion' || order.taskType === 'research') ? clock(order.verifiedAt) : 0;
    return time <= now ? Math.max(at, time) : at;
  }, 0);
  const open = observations.some(({ order, observation }) => !closed(order) && observation.open);
  const live = entries.filter(({ order }) => !closed(order) && (ACTIVE.has(order.status) || order.activeStep
    || VERIFY.has(order.verificationStatus) || order.verificationReworkPending
    || ['merging', 'inconclusive', 'waiting_sync_ci', 'sync_ready'].includes(order.merge.status)));
  const rework = entries.some(({ order }) => !closed(order) && order.verificationStatus === 'rejected');
  const running = live.find(({ order }) => order.status === 'running' || order.status === 'retrying' || order.runningStep
    || order.verificationStatus === 'verifying');
  let column = 'in_progress', stage, state, evidenceAt = 0, nextAction;
  if (blockers.length) {
    column = 'blocked';
    stage = 'blocked_decision';
    state = blockers[0].responsibility;
    nextAction = blockers[0].nextAction;
  } else if ((conclusionGoal || !prs.length) && conclusionAt) {
    stage = 'concluded';
    evidenceAt = conclusionAt;
  } else if (allDeployed && !conclusionGoal) {
    stage = 'deployed';
    evidenceAt = Math.max(...prs.map(({ receipt }) => receipt.deployAt));
  } else if (allMerged) {
    stage = prs.some(({ receipt }) => receipt.deploying) ? 'merged_deploying' : 'merged_pending_deploy';
    if (allMain && !deployGoal && !conclusionGoal) evidenceAt = Math.max(...prs.map(({ receipt }) => receipt.mergedAt));
    nextAction = deployGoal ? 'verify_deployment' : conclusionGoal ? 'verify_conclusion' : 'confirm_main_delivery';
  } else if (running) {
    const { order } = running;
    stage = order.verificationStatus === 'verifying' || order.taskType === 'review' ? 'reviewing'
      : order.taskType === 'fix' || order.verificationReworkPending ? 'fixing' : 'developing';
    state = 'running';
  } else if (rework) {
    stage = 'rework_required';
    nextAction = 'address_review_findings';
  } else if (open) {
    stage = 'pr_waiting_review';
    nextAction = 'review_pr';
  } else if (live.length || (deployGoal && prs.some(({ receipt }) => receipt.mergedAt))) {
    stage = 'developing';
    state = live.some(({ order }) => ACTIVE.has(order.status)) ? 'queued' : 'pending_verification';
  } else {
    return null;
  }
  if (evidenceAt) {
    if (!important || evidenceAt < now - COMPLETED_WINDOW) return null;
    column = 'important_completed';
    nextAction = undefined;
  } else if (allMerged && column !== 'blocked' && !deployGoal && !conclusionGoal && !live.length) {
    return null;
  }
  const issue = entries.find((entry) => entry.issue)?.issue;
  return {
    id: digest(groupKey),
    column, stage,
    ...(state ? { state } : {}),
    ...(repo ? { repo } : {}),
    ...(issue ? { issueNumber: issue } : {}),
    title: representative.goal.title || representative.title || representative.workOrderId,
    ...(latest.preview ? { summary: latest.preview } : {}),
    updatedAt: iso(changedAt(latest) || now),
    ...(evidenceAt ? { evidenceAt: iso(evidenceAt) } : {}),
    ...(nextAction ? { nextAction } : {}),
    ...(prs.length ? { pullRequestCount: prs.length, pullRequests: prs.slice(0, 3).map(({ number, url, ciUrl, receipt }) =>
      ({ number, url, ...(ciUrl ? { ciUrl } : {}),
        ...(receipt.deployAt ? { deployedCommit: receipt.deployedCommit } : {}) })) } : {}),
    ...(blockers.length ? { blocker: blockers[0], blockerCount: blockers.length } : {}),
    workOrderCount: entries.length,
    latestWorkOrder: { roomId: latest.roomId, workOrderId: latest.workOrderId },
  };
}

function aggregateDeliveryTargets(records, linksByOrder, now) {
  const items = records.map(({ order, sessionRepo }) => identify(order, sessionRepo, linksByOrder));
  const columns = Object.fromEntries(COLUMNS.map((column) => [column, []]));
  for (const [key, group] of targetGroups(items)) {
    const card = classifyTarget(key, group, now);
    if (card) columns[card.column].push(card);
  }
  for (const [column, cards] of Object.entries(columns)) {
    const date = column === 'important_completed' ? 'evidenceAt' : 'updatedAt';
    cards.sort((a, b) => compare(b[date], a[date]) || compare(a.id, b.id));
  }
  return columns;
}

function parseCursor(value) {
  const match = /^v1\.(blocked|in_progress|important_completed)\.([1-9]\d{0,14})\.([0-9a-f]{64})$/.exec(value || '');
  return match && { column: match[1], offset: Number(match[2]), snapshot: match[3] };
}

function serializeDeliveryBoard(columns, { member, now, cursor }) {
  const counts = Object.fromEntries(COLUMNS.map((column) => [column, columns[column].length]));
  const snapshot = digest([member.memberId, member.role, COLUMNS.map((column) => columns[column].map(({ id }) => id))]);
  if (cursor && (cursor.snapshot !== snapshot || cursor.offset >= counts[cursor.column])) return null;
  const selected = cursor ? [cursor.column] : COLUMNS;
  const offset = cursor?.offset || 0;
  const response = {
    generatedAt: iso(now), counts,
    columns: Object.fromEntries(selected.map((column) => [column, {
      cards: columns[column].slice(offset, offset + PAGE_SIZE).map((card) => ({ ...card })),
      nextCursor: null,
    }])),
  };
  function encode() {
    for (const column of selected) {
      const page = response.columns[column];
      const next = offset + page.cards.length;
      page.nextCursor = next < counts[column] ? `v1.${column}.${next}.${snapshot}` : null;
    }
    return JSON.stringify(response);
  }
  let body = encode();
  for (const cap of [128, 0]) {
    if (Buffer.byteLength(body) <= MAX_BYTES) return body;
    for (const { cards } of Object.values(response.columns)) {
      for (const card of cards) {
        if (!cap) delete card.summary;
        else if (card.summary?.length > cap) card.summary = `${card.summary.slice(0, cap).replace(/[\uD800-\uDBFF]$/u, '')}...`;
      }
    }
    body = encode();
  }
  while (Buffer.byteLength(body) > MAX_BYTES) {
    const page = Object.values(response.columns).reduce((a, b) => a.cards.length >= b.cards.length ? a : b);
    if (page.cards.length <= 1) throw new Error('Delivery board cannot fit one card per column.');
    page.cards.pop();
    body = encode();
  }
  return body;
}

module.exports = { COLUMNS, issueLinkKey, scopeRepo, aggregateDeliveryTargets, parseCursor, serializeDeliveryBoard };
