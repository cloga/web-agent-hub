'use strict';

const PR_URL = /^https:\/\/github\.com\/([a-z\d][a-z\d-]*\/[\w.-]+)\/pull\/([1-9]\d*)\/?(?:[?#]\S*)?$/i;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string' ? value.trim() : '';
const normalized = (value) => text(value).toLowerCase();
const sha = (value) => typeof value === 'string' && value.length === 40 && /^[a-f\d]+$/i.test(value)
  ? value.toLowerCase() : '';
const hasValue = (value) => value != null && value !== '';
const isPrReady = (value) => isObject(value) && (value.state === 'pr_ready' || value.status === 'pr_ready');

function* fencedEvidence(source) {
  let fence = null;
  let json = null;
  for (const line of source.split(/\r?\n/)) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence) {
      if (match) {
        fence = match[1];
        json = normalized(match[2]) === 'json' ? [] : null;
      }
    } else if (match && match[1][0] === fence[0] && match[1].length >= fence.length && !text(match[2])) {
      if (json) {
        let parsed;
        try {
          parsed = JSON.parse(json.join('\n'));
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
        if (isPrReady(parsed)) yield parsed;
      }
      fence = null;
      json = null;
    } else if (json) {
      json.push(line);
    }
  }
}

function normalizeEvidence(value, boundRepo) {
  if (!isPrReady(value) || (hasValue(value.state) && value.state !== 'pr_ready')
    || (hasValue(value.status) && value.status !== 'pr_ready')) return null;
  const { prNumber } = value;
  const headSha = sha(value.headSha);
  const url = PR_URL.exec(text(value.prUrl));
  if (!Number.isSafeInteger(prNumber) || prNumber < 1 || !headSha || !url || Number(url[2]) !== prNumber) return null;
  const repo = url[1].toLowerCase();
  if (['.', '..'].includes(repo.split('/')[1])
    || (hasValue(value.repo) && normalized(value.repo) !== repo) || (boundRepo && boundRepo !== repo)) return null;

  const runs = Array.isArray(value.checkRuns) ? value.checkRuns : Array.isArray(value.checks) ? value.checks : [];
  const riskTier = text(value.riskTier).toUpperCase();
  return {
    state: 'pr_ready', repo, prNumber, prUrl: `https://github.com/${url[1]}/pull/${prNumber}`, headSha,
    ...(['L1', 'L2', 'L3'].includes(riskTier) ? { riskTier } : {}),
    ...(value.requiresHumanApproval === true || riskTier === 'L3' ? { requiresHumanApproval: true } : {}),
    ...(text(value.ciStatus) ? { ciStatus: normalized(value.ciStatus) } : {}),
    ...(typeof value.tests?.passed === 'boolean' ? { tests: { passed: value.tests.passed } } : {}),
    requiredChecks: Array.isArray(value.requiredChecks) ? value.requiredChecks.map(text).filter(Boolean) : [],
    checkRuns: runs.filter(isObject).map((check) => ({
      name: text(check.name), headSha: sha(check.headSha || check.head_sha || check.commitSha),
      status: normalized(check.status), conclusion: normalized(check.conclusion),
    })),
  };
}

function requiredConclusions(evidence, required) {
  const conclusions = new Map();
  for (const check of evidence.checkRuns) {
    const key = check.name.toLowerCase();
    if (check.headSha !== evidence.headSha || !required.has(key) || check.status !== 'completed') continue;
    if (!conclusions.has(key)) conclusions.set(key, new Set());
    conclusions.get(key).add(check.conclusion);
  }
  return conclusions;
}

function extractWorkOrderDeliveryEvidence(receipt, order) {
  const phases = [receipt.deliveryState, receipt.executionState?.phase];
  // The shared bridge sends has_result on successful work-order turns without a status field.
  const completed = receipt.status === 'completed' || (receipt.status == null && phases.includes('has_result'));
  if (!completed || receipt.role === 'system' || receipt.timedOut === true
    || hasValue(receipt.error) || hasValue(receipt.executionError)
    || phases.some((phase) => hasValue(phase) && phase !== 'has_result')) return null;
  const sources = [receipt.result, receipt.content].filter((source) => typeof source === 'string');
  if (sources.some((source) => source.includes('[WORK_ORDER_BLOCKED]'))) return null;
  const boundRepo = normalized(order.configSnapshot?.projectRepo?.repo || order.projectRepo?.repo);
  const candidates = [
    ...(receipt.deliveryEvidence == null ? [] : [receipt.deliveryEvidence]),
    ...sources.flatMap((source) => [...fencedEvidence(source)]),
  ].map((value) => normalizeEvidence(value, boundRepo));
  const [first] = candidates;
  if (!first || candidates.some((next) => !next || next.repo !== first.repo
    || next.prNumber !== first.prNumber || next.headSha !== first.headSha)) return null;

  const required = new Map(candidates.flatMap((candidate) => candidate.requiredChecks.map((name) => [name.toLowerCase(), name])));
  const seen = new Map();
  for (const candidate of candidates) {
    for (const [name, conclusions] of requiredConclusions(candidate, required)) {
      const prior = seen.get(name);
      if (prior && (prior.size !== conclusions.size || [...prior].some((conclusion) => !conclusions.has(conclusion)))) return null;
      seen.set(name, conclusions);
    }
  }
  return {
    ...first, requiredChecks: [...required.values()],
    ...(candidates.some((candidate) => candidate.requiresHumanApproval) ? { requiresHumanApproval: true } : {}),
  };
}

module.exports = { extractWorkOrderDeliveryEvidence };
