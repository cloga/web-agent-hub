'use strict';

const { normalizeRepo } = require('./githubAuth');
const { deliveryAppends, deliveryKey } = require('./workOrderMergeState');

const GH_PR = /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9._-]+)\/pull\/([1-9]\d*)\/?$/i;
const ADO_SEGMENT = '(?:[\\w.-]|%20)+';
const ADO_PR = new RegExp(
  `^https://(?:dev\\.azure\\.com/${ADO_SEGMENT}|[a-z0-9-]+\\.visualstudio\\.com(?:/DefaultCollection)?)/${ADO_SEGMENT}/_git/${ADO_SEGMENT}/pullrequest/([1-9]\\d*)/?$`, 'i',
);
const RISK_TIERS = new Set(['L1', 'L2', 'L3']);
const REVIEW_VERDICTS = new Set(['verified', 'rejected', 'escalated', 'needs_lead_triage', 'lead_triage_incomplete', 'stopped']);
const FAILED_CHECKS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{7,40}$/i.test(value) ? value.toLowerCase() : '';
const LEDGER_EVIDENCE_VERSION = 3;

function redactLedgerText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/\b(?:Bearer|Basic)[ \t]+[^\s"',;<>]+/gi, '[redacted]')
    .replace(/(\b[\w.-]*(?:token|password|secret|api[_-]?key|authorization|cookie|credential|signature|accountkey|sig)["']?[ \t]*[:=][ \t]*)(?:"[^"\r\n]*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\s"',;<>}&]+)/gim, '$1[redacted]')
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]')
    .replace(/https?:\/\/[^\s"'<>`)\]]+/gi, (url) => {
      const base = url.split(/[?#]/, 1)[0];
      return /^https?:\/\/[^/]*@/i.test(base) ? '[redacted]' : base;
    });
}

function ledgerExcerpt(value, limit = 240) {
  return redactLedgerText(value)
    .replace(/\b(?:legacy_sm_verify_|sm_verify_|wo_)[\w-]+/gi, '')
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/`+/g, '').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function prIdentity(source) {
  const prUrl = typeof source.prUrl === 'string' && source.prUrl.length <= 512 ? source.prUrl : '';
  const github = GH_PR.exec(prUrl);
  const azure = ADO_PR.exec(prUrl);
  const repo = normalizeRepo(source.repo) || normalizeRepo(github?.[1]);
  const fromUrl = Number(github?.[2] || azure?.[1]) || undefined;
  const prNumber = source.prNumber == null ? fromUrl : source.prNumber;
  if ((prNumber != null && (!Number.isSafeInteger(prNumber) || prNumber < 1))
    || (source.prUrl && (!fromUrl || prNumber !== fromUrl || source.prUrlValid === false || redactLedgerText(prUrl) !== prUrl))
    || (repo && redactLedgerText(repo) !== repo)
    || (github && (repo !== normalizeRepo(github[1]) || !repo))
    || (azure && prUrl.split('/').some((part) => part === '.' || part === '..'))) return null;
  return { prNumber, prUrl: fromUrl ? prUrl : '', repo: azure ? '' : repo };
}

function checkCounts(runs, headSha) {
  if (!Array.isArray(runs)) return null;
  const checks = new Map();
  for (const run of runs) {
    if (typeof run?.name !== 'string' || !run.name.trim()) continue;
    const rawHead = run.headSha || run.head_sha || run.commitSha;
    if (rawHead && (!headSha || sha(rawHead) !== headSha)) continue;
    const status = typeof run.status === 'string' ? run.status.toLowerCase() : '';
    const conclusion = typeof run.conclusion === 'string' ? run.conclusion.toLowerCase() : '';
    if (['completed', 'queued', 'in_progress', 'requested', 'waiting', 'pending'].includes(status)) {
      checks.set(run.name.trim(), status === 'completed' ? conclusion : '');
    }
  }
  if (!checks.size) return null;
  const outcomes = [...checks.values()];
  return {
    checksPassed: outcomes.filter((result) => result === 'success').length,
    checksFailed: outcomes.filter((result) => FAILED_CHECKS.has(result)).length,
    checksTotal: outcomes.length,
  };
}

function deliverySummaryFor(order) {
  if (order.verificationStatus === 'pending_delivery' || order.verificationReworkPending === true) return null;
  const generation = deliveryKey(order);
  const isCurrent = (source) => source && (!source.deliveryKey || source.deliveryKey === generation);
  const append = deliveryAppends(order.appends).at(-1);
  const precheck = isCurrent(order.verificationPrecheck) ? order.verificationPrecheck : null;
  const accepted = isCurrent(order.acceptedDelivery) ? order.acceptedDelivery : null;
  const release = order.releaseStatus || order.releaseEvidence;
  const headSha = sha(order.headSha);
  const candidates = [
    precheck?.prReady && [precheck.prReady, precheck.githubVerification, precheck.headSha],
    isCurrent(order.mergeState) && [order.mergeState],
    accepted?.precheck?.prReady && [accepted.precheck.prReady, accepted.precheck.githubVerification, accepted.headSha],
    accepted && [accepted],
    append?.deliveryEvidence && [append.deliveryEvidence],
    !append && order.deliveryEvidence && [order.deliveryEvidence],
    !append && release?.merged && [release.merged],
    !append && release && [release],
    [order],
  ].filter(Boolean);
  const result = {};
  const currentHead = headSha || sha(precheck?.prReady?.headSha || precheck?.headSha || append?.deliveryEvidence?.headSha);
  if (currentHead) result.headSha = currentHead;
  for (const [source, checked, inheritedHead] of candidates) {
    const identity = prIdentity(source);
    if (!identity) continue;
    const candidateHead = sha(source.headSha || inheritedHead);
    if ((result.headSha && candidateHead && result.headSha !== candidateHead)
      || (result.prNumber && identity.prNumber && result.prNumber !== identity.prNumber)
      || (result.repo && identity.repo && result.repo !== identity.repo)
      || (result.prUrl && identity.prUrl && result.prUrl.replace(/\/$/, '').toLowerCase()
        !== identity.prUrl.replace(/\/$/, '').toLowerCase())) continue;
    for (const [key, value] of Object.entries({ ...identity, headSha: candidateHead })) {
      if (value && result[key] === undefined) result[key] = value;
    }
    if (result.riskTier === undefined && RISK_TIERS.has(source.riskTier)) result.riskTier = source.riskTier;
    if (result.requiresHumanApproval === undefined && typeof source.requiresHumanApproval === 'boolean') {
      result.requiresHumanApproval = source.requiresHumanApproval;
    }
    if (result.checksTotal === undefined && candidateHead) {
      const trusted = sha(checked?.headSha) === candidateHead
        && (!checked.prNumber || checked.prNumber === identity.prNumber)
        && (!checked.repo || normalizeRepo(checked.repo) === identity.repo) ? checked.checkRuns : null;
      Object.assign(result, checkCounts(trusted || source.checkRuns, candidateHead));
    }
  }
  if (result.prUrl && !GH_PR.test(result.prUrl)) delete result.repo;
  else if (result.headSha && !result.repo) {
    const repo = normalizeRepo(order.configSnapshot?.projectRepo?.repo);
    if (repo && redactLedgerText(repo) === repo) result.repo = repo;
  }
  return Object.keys(result).length ? result : null;
}

function latestReviewFor(order) {
  const entry = Array.isArray(order.verificationHistory) && order.verificationHistory.findLast(
    (item) => item && typeof item === 'object' && !Array.isArray(item),
  );
  if (!entry) return null;
  const verdict = entry.rawVerdict === 'rejected' ? 'rejected' : entry.verdict || entry.status;
  const at = entry.at || entry.createdAt;
  const findings = (Array.isArray(entry.blockingFindings) ? entry.blockingFindings : [])
    .filter((finding) => ['P0', 'P1'].includes(finding?.severity))
    .map(({ severity, category, message }) => ({
      severity, category: ledgerExcerpt(category, 48), message: ledgerExcerpt(message, 320),
    })).filter(({ message }) => message);
  const findingCounts = {};
  for (const severity of ['P0', 'P1', 'P2']) {
    const count = entry.findingCounts?.[severity] ?? entry.findingCounts?.[severity.toLowerCase()];
    if (Number.isSafeInteger(count) && count >= 0 && count <= 10000) findingCounts[severity] = count;
    else if (findings.length && severity !== 'P2') findingCounts[severity] = findings.filter((f) => f.severity === severity).length;
  }
  return {
    ...(REVIEW_VERDICTS.has(verdict) ? { verdict } : {}),
    ...(typeof at === 'string' && at.length <= 40 && Number.isFinite(Date.parse(at)) ? { at: new Date(at).toISOString() } : {}),
    ...(Object.keys(findingCounts).length ? { findingCounts } : {}),
    ...(typeof entry.awaitingL3Approval === 'boolean' ? { awaitingL3Approval: entry.awaitingL3Approval } : {}),
    blockingFindings: [...findings.filter((f) => f.severity === 'P0'), ...findings.filter((f) => f.severity === 'P1')].slice(0, 3),
  };
}

function detectedHighRiskActionsFor(order) {
  const actions = order.detectedHighRiskActions || order.configSnapshot?.detectedHighRiskActions;
  return Array.isArray(actions) ? actions.slice(0, 5).map((action) => ledgerExcerpt(action, 72)).filter(Boolean) : [];
}

function ledgerEvidenceFor(order) {
  if (order.inboxPrIdentityVersion === LEDGER_EVIDENCE_VERSION && order.ledgerEvidence) return order.ledgerEvidence;
  return {
    deliverySummary: deliverySummaryFor(order),
    latestReview: latestReviewFor(order),
    detectedHighRiskActions: detectedHighRiskActionsFor(order),
  };
}

module.exports = { LEDGER_EVIDENCE_VERSION, ledgerEvidenceFor, redactLedgerText, ledgerExcerpt };
