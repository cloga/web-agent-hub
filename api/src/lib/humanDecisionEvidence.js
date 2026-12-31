'use strict';

const { hasConfirmedMerge } = require('./workOrderInbox');
const { cleanReadableSummaryText, ledgerEvidenceFor } = require('./workOrderLedgerEvidence');

function cleanText(raw, maxLen = 400) {
  return typeof raw === 'string'
    ? raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen)
    : '';
}

function workOrderRepoKey(wo, parentSession = null) {
  const raw = typeof wo?.projectRepo === 'string'
    ? wo.projectRepo
    : (wo?.projectRepo?.repo || wo?.configSnapshot?.projectRepo?.repo || wo?.configSnapshot?.projectRepo || parentSession?.projectRepo || '');
  return cleanText(raw, 120).toLowerCase();
}

function resolveConfirmedMergedPrMeta(wo, fallbackPrMeta = null) {
  const { deliverySummary } = ledgerEvidenceFor(wo);
  const sources = [
    deliverySummary,
    wo?.mergeState,
    wo?.releaseStatus?.merged,
    fallbackPrMeta,
  ].filter((s) => s && typeof s === 'object');
  let prNumber = null;
  for (const s of sources) {
    const n = Number(s.prNumber);
    if (Number.isSafeInteger(n) && n > 0) { prNumber = n; break; }
  }
  if (!prNumber) return null;
  let prUrl = '';
  for (const s of sources) {
    const sNum = Number(s.prNumber);
    if (Number.isSafeInteger(sNum) && sNum > 0 && sNum !== prNumber) continue;
    const rawUrl = cleanText(s.prUrl || '', 300);
    if (rawUrl && /^https:\/\/[^\s]+$/i.test(rawUrl)) { prUrl = rawUrl; break; }
  }
  return { prNumber, ...(prUrl ? { prUrl } : {}) };
}

function extractIssueNumbers(wo, excludePrNumber = null) {
  const nums = new Set();
  const { deliverySummary } = ledgerEvidenceFor(wo);
  const appendPrs = Array.isArray(wo?.appends)
    ? wo.appends.filter((a) => a && !a.isolatedFailure).map((a) => a?.deliveryEvidence?.prNumber)
    : [];
  const skipPr = new Set([
    excludePrNumber,
    wo?.prNumber,
    wo?.mergeState?.prNumber,
    wo?.releaseStatus?.merged?.prNumber,
    wo?.deliveryEvidence?.prNumber,
    wo?.verificationPrecheck?.prReady?.prNumber,
    deliverySummary?.prNumber,
    ...appendPrs,
  ].map(Number).filter((n) => Number.isSafeInteger(n) && n > 0));
  for (const raw of [wo?.issueNumber, wo?.sourceIssueNumber]) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0 && !skipPr.has(n)) nums.add(n);
  }
  const title = String(wo?.title || '');
  const re = /(?:\b(?:PR|pull\s+request)\s*)?#([1-9]\d{1,6})\b/gi;
  let m;
  while ((m = re.exec(title)) !== null) {
    if (/^(?:pr|pull)/i.test(m[0])) continue;
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && n > 0 && !skipPr.has(n)) nums.add(n);
  }
  const secondaryText = [
    wo?.blockedReason,
    wo?.failureReason,
    wo?.promptPreview,
    typeof wo?.prompt === 'string' ? wo.prompt.slice(0, 800) : '',
  ].filter((s) => typeof s === 'string' && s.trim()).join('\n');
  if (secondaryText) {
    const explicitIssueRe = /\b(?:Tracking\s+Issue|Issue|Fixes|Closes|Refs?)\s*#([1-9]\d{1,6})(?:\s*\/\s*#([1-9]\d{1,6}))?/gi;
    while ((m = explicitIssueRe.exec(secondaryText)) !== null) {
      for (const rawNum of [m[1], m[2]]) {
        const n = Number(rawNum);
        if (Number.isSafeInteger(n) && n > 0 && !skipPr.has(n)) nums.add(n);
      }
    }
  }
  return [...nums];
}

function buildMergedIssueIndex(projectedOrders = [], extractPrMetaFn = null) {
  const index = new Map();
  for (const wo of projectedOrders) {
    if (!wo || !hasConfirmedMerge(wo)) continue;
    const repo = workOrderRepoKey(wo);
    if (!repo) continue;
    const fallbackPr = typeof extractPrMetaFn === 'function' ? extractPrMetaFn(wo) : null;
    const mergedPr = resolveConfirmedMergedPrMeta(wo, fallbackPr);
    if (!mergedPr?.prNumber) continue;
    const atMs = Date.parse(wo.updatedAt || wo.completedAt || wo.createdAt || '') || 0;
    for (const issueNumber of extractIssueNumbers(wo, mergedPr.prNumber)) {
      const key = `${repo}#${issueNumber}`;
      const existing = index.get(key);
      if (!existing || atMs >= existing.atMs) {
        index.set(key, {
          issueNumber,
          prNumber: mergedPr.prNumber,
          ...(mergedPr.prUrl ? { prUrl: mergedPr.prUrl } : {}),
          workOrderId: cleanText(wo.workOrderId || wo.id || '', 80),
          atMs,
        });
      }
    }
  }
  return index;
}

function resolveRelatedMergedPr(wo, woId, repoKey, prNumber, mergedByIssue) {
  if (!repoKey || !mergedByIssue || mergedByIssue.size === 0) return null;
  for (const issueNumber of extractIssueNumbers(wo, prNumber)) {
    const hit = mergedByIssue.get(`${repoKey}#${issueNumber}`);
    if (hit && hit.workOrderId && hit.workOrderId !== woId) {
      return {
        issueNumber: hit.issueNumber,
        prNumber: hit.prNumber,
        ...(hit.prUrl ? { prUrl: hit.prUrl } : {}),
        workOrderId: hit.workOrderId,
      };
    }
  }
  return null;
}

function buildWorkOrderEvidenceLines(wo, orderedNodes = [], decisionBrief = null) {
  const lines = [];
  const seen = new Set();
  const pushLine = (raw) => {
    if (lines.length >= 4) return;
    const cleaned = cleanReadableSummaryText(raw, { maxLen: 220 });
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    lines.push(cleaned);
  };
  const { latestReview } = ledgerEvidenceFor(wo);
  for (const f of (Array.isArray(latestReview?.blockingFindings) ? latestReview.blockingFindings : [])) {
    if (f?.message) pushLine(`[${f.severity || 'P1'}] ${f.message}`);
  }
  for (const node of orderedNodes) {
    if (node?.error) pushLine(`${node.hostId ? `节点 ${node.hostId}：` : ''}${node.error}`);
  }
  for (const extra of [wo?.verificationEvidence, wo?.blockedReason, wo?.failureReason]) {
    if (typeof extra === 'string' && extra.trim()) pushLine(extra);
  }
  if (lines.length === 1 && decisionBrief?.whyNeedYou && lines[0].toLowerCase() === String(decisionBrief.whyNeedYou).trim().toLowerCase()) {
    return [];
  }
  return lines;
}

module.exports = {
  buildMergedIssueIndex,
  buildWorkOrderEvidenceLines,
  extractIssueNumbers,
  resolveConfirmedMergedPrMeta,
  resolveRelatedMergedPr,
};
