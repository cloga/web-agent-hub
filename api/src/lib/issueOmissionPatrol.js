'use strict';

const { ISSUE_PATROL_CATEGORY } = require('./anomalyInbox');
const { createGitHubIssueReader, ISSUE_PATROL_LABELS, MAX_EVIDENCE_PRS, parseIssueRef } = require('./githubIssueEvidence');
const { normalizeRepo } = require('./githubAuth');
const { hasLiveWork, isInternalWorkOrder, TERMINAL_STATUSES } = require('./workOrderInbox');
const { LEAD_TRIAGE } = require('./leadTriage');
const { POST_MERGE_DEPLOY_SOURCE, SOURCE_REPO } = require('./postMergeDeployEvidence');
const { isProjectCoordinator, matchesProjectPhase, projectOwnsOrder } = require('./projects');
const { MAX_PATROL_LINKS } = require('./workOrderIssueLinks');
const { isOperationalWorkOrderOwner } = require('./workOrderOwnerSession');

const DEFAULT_REPO = 'cloga/web-agent-hub';
const MESSAGES = {
  issue_scan_unknown: 'GitHub priority issue page is unreadable',
  linked_scan_unknown: 'Ledger issue index is unreadable',
  issue_unknown: 'Linked GitHub issue state or labels are unreadable',
  priority_unknown: 'GitHub issue has conflicting priority labels',
  orders_unknown: 'Linked work-order evidence is incomplete or unreadable',
  prs_unknown: 'Linked pull request evidence is incomplete or unreadable',
  no_active_order: 'Open tracked GitHub issue has no active work order',
  duplicate_active_orders: 'GitHub issue has multiple active work orders',
  blocked_without_owner: 'Linked work is blocked without an active handler',
  merged_without_deploy: 'Merged pull request has no verified production deployment evidence',
  deployment_unknown: 'Merged pull request deployment evidence is unreadable',
  closed_without_delivery: 'Closed linked GitHub issue lacks verifiable delivery evidence',
  closed_delivery_unknown: 'Closed linked GitHub issue delivery evidence is inconclusive',
};
const unknown = (kind) => kind.endsWith('_unknown');
const date = (value) => typeof value === 'string' ? Date.parse(value) : NaN;
const repoOf = (value) => normalizeRepo(typeof value === 'string' ? value : value?.repo);
const retired = (order) => order.stoppedAt || order.supersededBy || order.humanResolvedAt
  || ['stopped', 'cancelled', 'canceled'].includes(order.status);
const active = (order) => !retired(order) && hasLiveWork(order);
const accepted = (order) => !retired(order) && order.verificationStatus === 'verified'
  && !order.pendingHumanApproval && !order.pendingApproval && Number.isFinite(date(order.verifiedAt));
const orderStatusKnown = (order) => active(order) || retired(order) || TERMINAL_STATUSES.has(order.status)
  || order.verificationStatus === 'escalated';

async function readLinkedOrder(store, issue, link, readOptions) {
  const [session, order] = await Promise.all([
    store.getSession(link.roomId, readOptions), store.getWorkOrder(link.roomId, link.workOrderId, readOptions),
  ]);
  if (!isOperationalWorkOrderOwner(session) || session.sessionId !== link.roomId
    || !order || order.roomId !== link.roomId || order.workOrderId !== link.workOrderId
    || isInternalWorkOrder(order) || repoOf(order.configSnapshot?.projectRepo || order.projectRepo) !== issue.repo
    || (order.createdAt || '') !== link.sourceCreatedAt || link.issue.key !== issue.key || !orderStatusKnown(order)) return null;

  if (isProjectCoordinator(session)) {
    const project = await store.getProject(session.memberId, session.projectId, readOptions);
    if (!project || !matchesProjectPhase(project, session) || !projectOwnsOrder(project, order, session.sessionId)) return null;
  } else if ((session.kind === 'room' || session.projectRepo) && repoOf(session.projectRepo) !== issue.repo) {
    return null;
  }
  return { order, prNumbers: link.prNumbers };
}

async function readOrders(store, issue, signal) {
  const orders = [];
  let complete = true;
  let count = 0;
  const readOptions = { readOnly: true, abortSignal: signal };
  try {
    signal.throwIfAborted();
    for await (const link of store.listWorkOrderIssueLinks(issue, { signal, strict: true })) {
      if (++count > MAX_PATROL_LINKS) return { orders, complete: false };
      signal.throwIfAborted();
      let evidence;
      try {
        evidence = await readLinkedOrder(store, issue, link, readOptions);
      } catch {
        // A bad ledger record cannot invalidate independent links, but cancellation ends the scan.
        complete = false;
        signal.throwIfAborted();
        continue;
      }
      signal.throwIfAborted();
      if (evidence) orders.push(evidence);
      else complete = false;
    }
  } catch {
    complete = false;
  }
  return { orders, complete };
}

function productionEvidence(issue, pr, orders, now) {
  const { merge, deployments } = pr;
  const mergedAt = date(merge.observedAt);
  if (merge.status !== 'merged' || mergedAt > now) return 'unknown';
  const observed = (item) => date(item) >= mergedAt && date(item) <= now;
  const latestProduction = deployments.status === 'recorded' && deployments.records
    .filter((row) => row.sha === merge.sha && row.environment.trim().toLowerCase() === 'production')
    .sort((a, b) => date(b.observedAt) - date(a.observedAt) || b.id - a.id)[0];
  const githubProduction = latestProduction?.status === 'success' && observed(latestProduction.observedAt);
  // The Hub's own verified production receipt also covers its separately published SWA artifact.
  const ledgerProduction = issue.repo === SOURCE_REPO && orders.some(({ order, prNumbers }) => {
    const receipt = order.releaseStatus?.deployed;
    return prNumbers.includes(pr.number) && receipt?.source === POST_MERGE_DEPLOY_SOURCE
      && receipt.status === 'confirmed' && receipt.mergeCommitSha === merge.sha
      && observed(receipt.verifiedAt) && /^[a-f0-9]{40}$/.test(receipt.sha || '')
      && (receipt.comparison === 'identical' ? receipt.sha === merge.sha
        : receipt.comparison === 'ahead' && receipt.sha !== merge.sha);
  });
  if (githubProduction || ledgerProduction) return 'verified';
  return deployments.status === 'unknown' ? 'unknown' : 'missing';
}

async function inspectIssue({ store, reader, issue, linked, now, signal, add }) {
  const report = { issue, orders: [], pullRequests: [] };
  if (issue.ambiguousPriority) add('priority_unknown', issue);
  const { orders, complete } = await readOrders(store, issue, signal);
  const running = orders.filter(({ order }) => active(order));
  report.orders = orders.map(({ order, prNumbers }) => ({
    status: order.status, active: active(order), accepted: accepted(order), prNumbers,
  }));
  if (!complete) add('orders_unknown', issue);
  if (complete && issue.state === 'open' && issue.tracked && running.length === 0) add('no_active_order', issue);
  if (!linked) return report;
  if (running.length > 1) add('duplicate_active_orders', issue);
  if (complete && !running.length && orders.some(({ order }) => order.status === 'blocked'
    && !retired(order) && !order.pendingHumanApproval && !order.pendingApproval
    && !(order.triageState === LEAD_TRIAGE && order.triageWakeSessionId) && !order.inconclusiveState?.ownerSessionId)) {
    add('blocked_without_owner', issue);
  }
  const numbers = [...new Set(orders.flatMap(({ prNumbers }) => prNumbers))].sort((a, b) => a - b);
  const truncated = numbers.length > MAX_EVIDENCE_PRS;
  const evidence = new Map(await Promise.all(numbers.slice(0, MAX_EVIDENCE_PRS).map(async (number) => {
    const pr = await reader.pullRequestEvidence(number);
    const status = pr.merge.status === 'not_merged' ? 'not_merged' : productionEvidence(issue, pr, orders, now);
    if (pr.merge.status === 'merged' && status !== 'verified') {
      add(status === 'unknown' ? 'deployment_unknown' : 'merged_without_deploy', issue, number);
    }
    return [number, { ...pr, production: status }];
  })));
  report.pullRequests = [...evidence.values()];
  if (truncated || report.pullRequests.some((pr) => pr.merge.status === 'unknown' || pr.ci.status === 'unknown')) {
    add('prs_unknown', issue);
  }
  if (issue.state === 'closed') {
    const acceptedPrs = orders.filter(({ order }) => accepted(order)).flatMap(({ prNumbers }) => prNumbers);
    if (!acceptedPrs.some((number) => evidence.get(number)?.production === 'verified')) {
      const incomplete = !complete || acceptedPrs.some((number) => !evidence.has(number) || evidence.get(number).production === 'unknown');
      add(incomplete ? 'closed_delivery_unknown' : 'closed_without_delivery', issue);
    }
  }
  return report;
}

async function runIssueOmissionPatrol({
  store, repo = DEFAULT_REPO, reader, persist = false, now = Date.now(), signal = AbortSignal.timeout(12000),
} = {}) {
  repo = normalizeRepo(repo);
  if (!repo) throw new TypeError('Expected a GitHub owner/repo for Issue patrol.');
  reader ||= createGitHubIssueReader(repo, { signal });
  const checkpoint = await store.getIssuePatrolCheckpoint(repo, signal);
  const cursor = checkpoint.cursor || { linkedAfter: null, labels: {} };
  const next = { linkedAfter: cursor.linkedAfter, labels: { ...cursor.labels } };
  const findings = new Map();
  const add = (kind, issue, prNumber, label) => {
    const key = JSON.stringify([kind, issue?.key || repo, prNumber, label]);
    findings.set(key, { kind, ...(issue && { issue: issue.key, issueUrl: issue.url }),
      ...(prNumber && { prNumber }), ...(label && { label }), message: MESSAGES[kind] });
  };
  const scans = await Promise.all(ISSUE_PATROL_LABELS.map(async (label) => {
    const page = cursor.labels[label] ?? 1;
    return [label, await reader.listPatrolIssues(label, page)];
  }));
  const candidates = new Map();
  for (const [label, result] of scans) {
    if (!result) add('issue_scan_unknown', null, null, label);
    else {
      next.labels[label] = result.nextPage;
      for (const issue of result.issues) candidates.set(issue.number, issue);
    }
  }
  let linkedNumber = null;
  try {
    linkedNumber = await store.nextIssuePatrolIssue(repo, cursor.linkedAfter, signal);
    next.linkedAfter = linkedNumber;
  } catch {
    add('linked_scan_unknown');
  }
  if (linkedNumber !== null) {
    const issue = await reader.readPatrolIssue(linkedNumber);
    if (issue) candidates.set(linkedNumber, issue);
    else {
      const url = `https://github.com/${repo}/issues/${linkedNumber}`;
      const unconfirmed = { ...parseIssueRef(`${repo}#${linkedNumber}`), url, state: 'unknown',
        priority: { status: 'unknown', source: 'github_issue_labels', url } };
      candidates.set(linkedNumber, unconfirmed);
      add('issue_unknown', unconfirmed);
    }
  }
  const issues = [];
  for (const issue of [...candidates.values()].sort((a, b) => a.number - b.number)) {
    issues.push(await inspectIssue({ store, reader, issue, linked: issue.number === linkedNumber, signal, now, add }));
  }
  const ordered = [...findings.entries()].sort(([, a], [, b]) =>
    (a.issue ? Number(a.issue.split('#')[1]) : 0) - (b.issue ? Number(b.issue.split('#')[1]) : 0)
    || a.kind.localeCompare(b.kind) || (a.prNumber || 0) - (b.prNumber || 0));
  if (persist) {
    for (const [key, finding] of ordered) {
      const signalKey = finding.prNumber ? JSON.stringify([finding.kind, repo, finding.prNumber]) : key;
      const subject = finding.prNumber ? `${repo} PR #${finding.prNumber}` : finding.issue || repo;
      await store.recordAnomaly({
        category: ISSUE_PATROL_CATEGORY, severity: 'warning', source: 'github_issue_patrol', signalKey,
        message: `${finding.message}: ${subject}`, sample: finding,
      }, now);
    }
  }
  const checkpointSaved = persist ? await store.saveIssuePatrolCheckpoint(repo, checkpoint.version, next) : false;
  return {
    repo, status: ordered.some(([, item]) => unknown(item.kind)) ? 'unknown' : 'observed',
    checkedAt: new Date(now).toISOString(), readOnly: !persist, modelCalls: 0, githubWrites: 0,
    checkpointSaved, issues, findings: ordered.map(([, item]) => item),
    coverage: { linkedIssue: linkedNumber === null ? null : `${repo}#${linkedNumber}`, nextCursor: next },
  };
}

module.exports = { DEFAULT_REPO, runIssueOmissionPatrol };
