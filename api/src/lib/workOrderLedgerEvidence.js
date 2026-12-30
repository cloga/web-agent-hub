'use strict';

const { normalizeRepo } = require('./githubAuth');
const { deliveryAppends, deliveryKey } = require('./workOrderMergeState');
const { gitProvider, parseAdoPrUrl, workOrderGitProvider } = require('./workOrderGitProvider');

const GH_PR = /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9._-]+)\/pull\/([1-9]\d*)\/?$/i;
const RISK_TIERS = new Set(['L1', 'L2', 'L3']);
const REVIEW_VERDICTS = new Set(['verified', 'rejected', 'escalated', 'needs_lead_triage', 'lead_triage_incomplete', 'stopped']);
const FAILED_CHECKS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{7,40}$/i.test(value) ? value.toLowerCase() : '';
const LEDGER_EVIDENCE_VERSION = 5;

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

const PROMPT_WRAPPER_TAGS = 'work_order_context|permission_boundary|delivery_baseline|execution_guidance|acceptance_criteria|prior_evidence|frozen_role|continuation_instructions|untrusted_triage_packet|triage_instructions';
const PROMPT_WRAPPER_BLOCK_RE = new RegExp(`^[ \\t]*<(${PROMPT_WRAPPER_TAGS})\\b[^>]*>(?:[ \\t]*\\r?\\n[\\s\\S]*?^[ \\t]*|[^\\r\\n]*)<\\/\\1>[ \\t]*(?:\\r?\\n|$)`, 'gim');
const PROMPT_WRAPPER_UNCLOSED_RE = new RegExp(`^[ \\t]*<(${PROMPT_WRAPPER_TAGS})\\b[^>]*>(?:[ \\t]*\\r?\\n|[ \\t]+|$)[\\s\\S]*$`, 'im');
const WRAPPER_TAG_LINE_RE = /^[ \t]*<\/?(?:task_instruction|original_task|append_instruction)\b[^>]*>[ \t]*$/gim;
const TASK_INSTRUCTION_RE = /^[ \t]*<task_instruction\b[^>]*>(?:[ \t]*\r?\n([\s\S]*?)(?:^[ \t]*<\/task_instruction>[ \t]*(?:\r?\n|$)|(?![\s\S]))|([^\r\n]*)<\/task_instruction>[ \t]*(?:\r?\n|$))/im;
const ORIGINAL_TASK_RE = /^[ \t]*<original_task\b[^>]*>(?:[ \t]*\r?\n([\s\S]*?)(?:^[ \t]*<\/original_task>[ \t]*(?:\r?\n|$)|(?![\s\S]))|([^\r\n]*)<\/original_task>[ \t]*(?:\r?\n|$))/im;
const OPS_BOILERPLATE_LEADIN_RE = /^本工单为[^。\n]{0,120}(?:（[^）\n]{0,360}严禁[^）\n]{0,360}）|\([^)\n]{0,360}严禁[^)\n]{0,360}\))[。！？；;\s]*/;
const PEM_PRIVATE_KEY_RE = /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g;
const SENSITIVE_KEY_LEADIN_RE = /(?:\b[\w.-]*(?:token|password|secret|api[_-]?key|authorization|cookie|credential|signature|accountkey|sig)["']?\s*[:=]|(?:\b(?:Bearer|Basic)))\s*$/i;

function normalizeCompareText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\s*_`~#>\[\]()（）【】「」：:，,。.!！?？-]+/g, '')
    .trim();
}

function clipReadableText(text, maxLen = 200) {
  const limit = Number.isFinite(Number(maxLen)) && Number(maxLen) > 1 ? Math.floor(Number(maxLen)) : 200;
  const s = String(text || '').trim();
  if (s.length <= limit) return s;
  const slice = s.slice(0, limit - 1);
  const sentenceEnd = slice.search(/[。！？.!?](?=[^。！？.!?]*$)/);
  if (sentenceEnd >= Math.floor(limit * 0.55)) {
    return slice.slice(0, sentenceEnd + 1).trim();
  }
  const boundary = slice.search(/[\s,，；;、](?=[^\s,，；;、]*$)/);
  const clipped = boundary >= Math.floor(limit * 0.7) ? slice.slice(0, boundary) : slice;
  return `${clipped.replace(/[\s,，:：;；—-]+$/, '')}…`;
}

function unwrapInlineMarkdown(line) {
  let out = String(line || '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^>+\s*/, '')
    .replace(/^(?:[-*+•]|\d+[.)])\s+/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  for (let pass = 0; pass < 2; pass += 1) {
    const next = out
      .replace(/(`+)([^`\n]+)\1/g, '$2')
      .replace(/\*\*((?:(?!\*\*)[^\n])+)\*\*/g, '$1')
      .replace(/(^|[\s(["'])__((?:(?!__)[^\n])+)__(?=$|[\s),.;:!?="'])/g, '$1$2')
      .replace(/~~((?:(?!~~)[^\n])+)~~/g, '$1')
      .replace(/(^|[\s(["'])\*([^*\n]+)\*(?=$|[\s),.;:!?="'])/g, '$1$2')
      .replace(/(^|[\s(["'])_([^\s_\n](?:[^\n]*?[^\s_\n])??)_(?=$|[\s),.;:!?="'])/g, '$1$2');
    if (next === out) break;
    out = next;
  }
  return out;
}

function cleanReadableSummaryText(raw, { skipTitle = '', maxLen = 200 } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const safe = raw
    .replace(/\r\n?/g, '\n')
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(PROMPT_WRAPPER_BLOCK_RE, '\n')
    .replace(PROMPT_WRAPPER_UNCLOSED_RE, '')
    .replace(WRAPPER_TAG_LINE_RE, '')
    .replace(PEM_PRIVATE_KEY_RE, '[redacted]')
    .replace(/^\[WORK_ORDER_BLOCKED\]\s*/gim, '')
    .replace(/\b(?:legacy_sm_verify_|sm_verify_|wo_)[\w-]+/gi, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ');
  const normalizedTitle = normalizeCompareText(skipTitle);
  const lines = [];
  for (const rawLine of safe.split('\n')) {
    let line = rawLine.trim();
    if (!line || /^[-*_]{3,}$/.test(line)) continue;
    const isHeading = /^#{1,6}\s+/.test(line);
    line = redactLedgerText(unwrapInlineMarkdown(line)).replace(/\s+/g, ' ').trim();
    if (!line) continue;
    const isSensitiveLead = SENSITIVE_KEY_LEADIN_RE.test(line);
    if (!isSensitiveLead && normalizedTitle && normalizeCompareText(line) === normalizedTitle) continue;
    lines.push({ line, isLeadIn: !isSensitiveLead && (isHeading || (/[:：]$/.test(line) && line.length <= 48)) });
  }
  const substantive = lines.filter((item) => !item.isLeadIn).map((item) => item.line);
  const chosen = substantive.length > 0 ? substantive : lines.map((item) => item.line);
  if (chosen.length === 0) return '';
  let joined = redactLedgerText(chosen.join(' ')).replace(/\s+/g, ' ').trim();
  const strippedLead = joined.replace(OPS_BOILERPLATE_LEADIN_RE, '').trim();
  if (strippedLead) joined = strippedLead;
  return clipReadableText(joined, maxLen);
}

function extractWorkOrderPromptPreview(rawPrompt, skipTitle = '', maxLen = 220) {
  if (typeof rawPrompt !== 'string' || !rawPrompt.trim()) return '';
  const taskMatch = TASK_INSTRUCTION_RE.exec(rawPrompt);
  const outerBody = taskMatch ? (taskMatch[1] ?? taskMatch[2] ?? '') : rawPrompt;
  const origMatch = ORIGINAL_TASK_RE.exec(outerBody);
  const body = origMatch
    ? (origMatch[1] ?? origMatch[2] ?? '')
    : outerBody
      .replace(PROMPT_WRAPPER_BLOCK_RE, '\n')
      .replace(PROMPT_WRAPPER_UNCLOSED_RE, '\n')
      .replace(/^\s*\[Super Master[^\]]*\]\s*/gim, '');
  return cleanReadableSummaryText(body, { skipTitle, maxLen });
}

function prIdentity(source) {
  const prUrl = typeof source.prUrl === 'string' && source.prUrl.length <= 512 ? source.prUrl : '';
  const github = GH_PR.exec(prUrl);
  const azure = parseAdoPrUrl(prUrl);
  const urlRepo = azure?.repo || normalizeRepo(github?.[1]);
  const repo = gitProvider(source.repo).repo || urlRepo;
  const fromUrl = azure?.prNumber || Number(github?.[2]) || undefined;
  const prNumber = source.prNumber == null ? fromUrl : source.prNumber;
  if ((prNumber != null && (!Number.isSafeInteger(prNumber) || prNumber < 1))
    || (source.prUrl && (!fromUrl || prNumber !== fromUrl || source.prUrlValid === false || redactLedgerText(prUrl) !== prUrl))
    || (repo && redactLedgerText(repo) !== repo)
    || (prUrl && (!urlRepo || repo !== urlRepo))) return null;
  return { prNumber, prUrl: fromUrl ? prUrl : '', repo };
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

function observedRuns(checked, identity, headSha) {
  if (sha(checked?.headSha) !== headSha
    || (checked.prNumber && checked.prNumber !== identity.prNumber)
    || (checked.repo && gitProvider(checked.repo).repo !== identity.repo)) return null;
  if (checked.provider !== 'ado') return checked.checkRuns;
  if (!Array.isArray(checked.checkRuns) || checked.repo !== identity.repo || checked.prNumber !== identity.prNumber) return null;
  return checked.checkRuns.filter((run) => {
    const sourceSha = sha(run?.sourceSha);
    return sourceSha && (sourceSha === headSha
      || (sourceSha === sha(checked.mergeSha) && run.sourceRef === `refs/pull/${identity.prNumber}/merge`));
  });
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
  const fromPrecheck = (value, inheritedHead) => value?.prReady
    && [value.prReady, value.adoVerification || value.githubVerification, value.headSha || inheritedHead];
  const candidates = [
    fromPrecheck(precheck),
    isCurrent(order.mergeState) && [order.mergeState],
    fromPrecheck(accepted?.precheck, accepted?.headSha),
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
      Object.assign(result, checkCounts(observedRuns(checked, identity, candidateHead) || source.checkRuns, candidateHead));
    }
  }
  if (result.headSha && !result.repo) {
    const { repo } = workOrderGitProvider(order);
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

module.exports = {
  LEDGER_EVIDENCE_VERSION,
  ledgerEvidenceFor,
  redactLedgerText,
  ledgerExcerpt,
  cleanReadableSummaryText,
  extractWorkOrderPromptPreview,
};
