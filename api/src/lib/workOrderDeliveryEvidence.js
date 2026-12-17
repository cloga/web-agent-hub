'use strict';

const { isDeepStrictEqual } = require('node:util');
const { normalizeRepo } = require('./githubAuth');
const { parseLiveE2e } = require('./liveE2e');
const { deliveryAppends } = require('./workOrders');

const PR_URL = /^https:\/\/github\.com\/([a-z\d][a-z\d-]*\/[\w.-]+)\/pull\/([1-9]\d*)\/?(?:[?#]\S*)?$/i;
const WORK_ORDER_BLOCKED_RE = /\[WORK_ORDER_BLOCKED\]/i;
const MAX_JSON_FENCES = 16;
const MAX_JSON_FENCE_CHARS = 64 * 1024;
const MAX_PR_CLOSE_NUMBERS = 20;
const MAX_PR_CLOSE_CRITERION_CHARS = 512;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string' ? value.trim() : '';
const normalized = (value) => text(value).toLowerCase();
const sha = (value) => typeof value === 'string' && value.length === 40 && /^[a-f\d]+$/i.test(value)
  ? value.toLowerCase() : '';
const hasValue = (value) => value != null && value !== '';
const hasDeliveryState = (value, state) => isObject(value) && (value.state === state || value.status === state);

function dispatchDeliveryContract(acceptanceCriteria) {
  const markers = acceptanceCriteria.filter((criterion) => /^deliveryContract\s*:/i.test(criterion));
  if (!markers.length) return null;
  if (markers.length === 1) {
    const spec = markers[0].slice(markers[0].indexOf(':') + 1).trim();
    const issue = /^issue_created (.+)$/.exec(spec);
    if (issue) return { state: 'issue_created', title: issue[1].trim() };
    const pr = /^pr_merged #([1-9]\d*) ([a-f\d]{40})$/i.exec(spec);
    if (pr && Number.isSafeInteger(Number(pr[1]))) return { state: 'pr_merged', prNumber: Number(pr[1]), headSha: sha(pr[2]) };
    const closed = markers[0].length <= MAX_PR_CLOSE_CRITERION_CHARS && /^pr_closed\s+(.+)$/i.exec(spec);
    if (closed) {
      const tokens = closed[1].split(/\s*,\s*|\s+/);
      if (tokens.length <= MAX_PR_CLOSE_NUMBERS && tokens.every((token) => /^#[1-9]\d*$/.test(token))) {
        const prNumbers = tokens.map((token) => Number(token.slice(1)));
        if (prNumbers.every(Number.isSafeInteger)) return { state: 'pr_closed', prNumbers: [...new Set(prNumbers)].sort((a, b) => a - b) };
      }
    }
  }
  throw new Error('Supply one deliveryContract: issue_created <exact title>, pr_merged #<number> <full head SHA>, or pr_closed #<number> [...] (up to 20 space- or comma-separated PR numbers).');
}

function normalizeClosedPulls(value, contract, repo) {
  const expected = contract.prNumbers;
  if (!Array.isArray(expected) || !expected.length || expected.length > MAX_PR_CLOSE_NUMBERS) return null;
  const single = Object.hasOwn(value, 'prNumber') || Object.hasOwn(value, 'prUrl');
  const parallel = Object.hasOwn(value, 'prNumbers') || Object.hasOwn(value, 'prUrls');
  const pairs = Object.hasOwn(value, 'prs');
  if (Number(single) + Number(parallel) + Number(pairs) !== 1) return null;
  let prs;
  if (single) {
    prs = [value];
  } else if (pairs && Array.isArray(value.prs)) {
    prs = value.prs;
  } else if (parallel && Array.isArray(value.prNumbers) && Array.isArray(value.prUrls)
    && value.prNumbers.length === expected.length && value.prUrls.length === expected.length) {
    prs = value.prNumbers.map((prNumber, index) => ({ prNumber, prUrl: value.prUrls[index] }));
  }
  if (prs?.length !== expected.length) return null;
  const urls = new Map();
  for (const pr of prs) {
    if (!isObject(pr) || !Number.isSafeInteger(pr.prNumber) || pr.prNumber < 1 || urls.has(pr.prNumber)) return null;
    const url = `https://github.com/${repo}/pull/${pr.prNumber}`;
    if (normalized(pr.prUrl) !== url) return null;
    urls.set(pr.prNumber, url);
  }
  const prNumbers = [...urls.keys()].sort((a, b) => a - b);
  return isDeepStrictEqual(prNumbers, expected)
    ? { state: contract.state, repo, prNumbers, prUrls: prNumbers.map((number) => urls.get(number)) } : null;
}

function normalizeOperation(value, contract, repo) {
  if (!isObject(value) || Object.hasOwn(value, 'live_e2e') || !repo || !contract || value.state !== contract.state
    || (hasValue(value.status) && value.status !== contract.state)
    || (hasValue(value.repo) && normalizeRepo(value.repo) !== repo)) return null;
  if (contract.state === 'issue_created') {
    const { issueNumber } = value;
    if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) return null;
    const issueUrl = `https://github.com/${repo}/issues/${issueNumber}`;
    return normalized(value.issueUrl) === issueUrl
      ? { state: contract.state, repo, issueNumber, issueUrl } : null;
  }
  if (contract.state === 'pr_merged') {
    const { prNumber } = value;
    if (!Number.isSafeInteger(prNumber) || prNumber < 1 || prNumber !== contract.prNumber) return null;
    const headSha = sha(value.headSha);
    const mergeSha = sha(value.mergeSha);
    const prUrl = `https://github.com/${repo}/pull/${prNumber}`;
    return headSha && headSha === contract.headSha && mergeSha && normalized(value.prUrl) === prUrl
      ? { state: contract.state, repo, prNumber, prUrl, headSha, mergeSha } : null;
  }
  return contract.state === 'pr_closed' ? normalizeClosedPulls(value, contract, repo) : null;
}

function boundOperationCandidate(order, evidence) {
  const contract = order.configSnapshot?.deliveryContract;
  const repo = normalizeRepo(order.configSnapshot?.projectRepo?.repo);
  const candidate = normalizeOperation(evidence, contract, repo);
  const notBefore = order.configSnapshot?.deliveryContractAt || order.createdAt;
  if (!candidate || typeof notBefore !== 'string' || !Number.isFinite(Date.parse(notBefore))) return null;
  return { ...candidate, notBefore, ...(contract.title ? { title: contract.title } : {}) };
}

function boundWorkOrderPr(order) {
  const projectRepo = order.configSnapshot?.projectRepo || order.projectRepo;
  const boundRepo = normalizeRepo(projectRepo?.repo || projectRepo);
  const appends = deliveryAppends(order.appends);
  const append = appends.at(-1);
  const deliveryKey = `${Number(order.batchAttempt || 1)}:${appends.length}`;
  const accepted = order.acceptedDelivery;
  if (accepted?.deliveryKey && accepted.deliveryKey !== deliveryKey) return null;
  const currentPrecheck = order.verificationPrecheck;
  const acceptedPrecheck = accepted?.deliveryKey === deliveryKey ? accepted.precheck : null;
  const precheck = append
    ? (currentPrecheck?.deliveryKey === deliveryKey ? currentPrecheck : acceptedPrecheck)
    : currentPrecheck;
  const currentHead = append ? sha(precheck?.headSha) || sha(append.deliveryEvidence?.headSha) : sha(order.headSha);
  const reviewBase = precheck?.reviewBase;
  const legacyBinding = reviewBase && sha(precheck.headSha)
    ? { repo: reviewBase.repo, prNumber: reviewBase.prNumber, headSha: precheck.headSha } : null;
  const candidates = append
    ? [precheck?.prReady, legacyBinding, append.deliveryEvidence]
    : [precheck?.prReady, legacyBinding, accepted?.precheck?.prReady, order.mergeState, order.deliveryEvidence, order.releaseEvidence, order];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const url = PR_URL.exec(text(candidate.prUrl));
    const urlRepo = url && normalizeRepo(url[1]);
    const urlNumber = url && Number(url[2]);
    const repo = normalizeRepo(candidate.repo) || urlRepo || boundRepo;
    const prNumber = Number(candidate.prNumber ?? urlNumber);
    const headSha = sha(candidate.headSha) || currentHead;
    if (repo && (!boundRepo || repo === boundRepo) && (!currentHead || headSha === currentHead)
      && (!candidate.prUrl || (urlRepo === repo && urlNumber === prNumber))
      && Number.isSafeInteger(prNumber) && prNumber > 0) return { repo, prNumber, headSha };
  }
  return null;
}

function sameOperationBinding(candidate, observed) {
  return Boolean(candidate && observed && Object.keys(candidate).every((key) => isDeepStrictEqual(candidate[key], observed[key])));
}

function matchesExecutionReceipt(receipt, order, sessionId, turnId) {
  if (!order?.workOrderId || !sessionId || !turnId || receipt.turnId !== turnId) return false;
  const workOrderAppendId = order.appends?.find((append) => append?.turnId === turnId)?.appendId;
  const expected = { workOrderId: order.workOrderId, roomId: order.roomId, workOrderRoomId: order.roomId, workOrderAppendId, sessionId, turnId };
  return [receipt, receipt.deliveryBinding, receipt.backgroundWait?.deliveryBinding].every((binding) => binding == null
    || (isObject(binding) && Object.entries(expected).every(([key, value]) => !Object.hasOwn(binding, key) || binding[key] === value)));
}

function isLegacyAssistantCompletion(receipt) {
  // Older bridges POST assistant + durationMs on success and system + failed on failure.
  return receipt.role === 'assistant' && receipt.status == null && receipt.deliveryState == null
    && receipt.executionState == null && receipt.backgroundWait == null && !receipt.workOrderWait
    && Number.isInteger(receipt.durationMs) && receipt.durationMs >= 0 && receipt.durationMs <= 86400000
    && (receipt.timedOut == null || receipt.timedOut === false) && !hasValue(receipt.error) && !hasValue(receipt.executionError);
}

function isTerminalExecutionReceipt(receipt) {
  if ((receipt.role != null && !['assistant', 'system'].includes(receipt.role)) || receipt.workOrderWait
    || receipt.backgroundWait != null || (receipt.executionState != null && !isObject(receipt.executionState))) return false;
  const phases = [receipt.deliveryState, receipt.executionState?.phase].filter((value) => value != null);
  if (new Set(phases).size > 1 || phases.some((phase) => !['has_result', 'failed', 'timed_out', 'failed_or_timed_out'].includes(phase))) {
    return false;
  }
  if (['failed', 'timed_out', 'cancelled', 'stopped'].includes(receipt.status)
    || phases.some((phase) => phase !== 'has_result')) return true;
  return receipt.role !== 'system' && (isLegacyAssistantCompletion(receipt)
    || ((receipt.status === 'completed' || receipt.status === 'blocked' || (receipt.status == null && phases.includes('has_result')))
      && (receipt.timedOut == null || receipt.timedOut === false) && !hasValue(receipt.error) && !hasValue(receipt.executionError)));
}

function parseEvidenceJson(body) {
  let quoted = false;
  // Unicode line breaks are fence separators, but literal characters in JSON strings must survive.
  const json = body.replace(/\\[\s\S]|"|[\u2028\u2029]/g, (token) => {
    if (token === '"') quoted = !quoted;
    return !quoted && (token === '\u2028' || token === '\u2029') ? '\n' : token;
  });
  try {
    return JSON.parse(json);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}

function textEvidence(sources, state) {
  const evidence = [];
  let jsonFences = 0;
  for (const source of sources) {
    const trimmed = source.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      if (trimmed.length > MAX_JSON_FENCE_CHARS) return null;
      const parsed = parseEvidenceJson(trimmed);
      if (isObject(parsed)) {
        if (hasDeliveryState(parsed, state)) evidence.push(parsed);
        continue;
      }
    }
    let start = 0;
    let delimiter = '';
    let fenceLength = 0;
    let jsonStart = -1;
    let inString = false;
    let escaped = false;
    for (let i = 0; i <= source.length; i++) {
      const char = source[i];
      const physicalBreak = char === '\r' || char === '\n';
      if (jsonStart >= 0) {
        if (physicalBreak) {
          // Raw CR/LF cannot be part of a JSON string, even after a backslash.
          inString = escaped = false;
        } else if (escaped) {
          escaped = false;
        } else if (inString && char === '\\') {
          escaped = true;
        } else if (char === '"') {
          inString = !inString;
        }
        if (inString && char !== undefined) {
          if (i - jsonStart >= MAX_JSON_FENCE_CHARS) return null;
          continue;
        }
      }
      if (!physicalBreak && char !== '\u2028' && char !== '\u2029' && char !== undefined) continue;
      const lineStart = start;
      const lineEnd = i;
      if (char === '\r' && source[i + 1] === '\n') i++;
      start = char === undefined ? i : i + 1;
      let cursor = lineStart;
      while (cursor < lineEnd && cursor < lineStart + 3 && source[cursor] === ' ') cursor++;
      const marker = source[cursor];
      const markerStart = cursor;
      if (marker === '`' || marker === '~') {
        while (cursor < lineEnd && source[cursor] === marker) cursor++;
      }
      const length = cursor - markerStart;
      if (!delimiter && length >= 3) {
        delimiter = marker;
        fenceLength = length;
        const info = source.slice(cursor, lineEnd).trim();
        if (info.length === 4 && info.toLowerCase() === 'json') {
          if (++jsonFences > MAX_JSON_FENCES) return null;
          jsonStart = start;
        }
      } else if (delimiter && marker === delimiter && length >= fenceLength && !source.slice(cursor, lineEnd).trim()) {
        if (jsonStart >= 0) {
          if (lineStart - jsonStart > MAX_JSON_FENCE_CHARS) return null;
          const parsed = parseEvidenceJson(source.slice(jsonStart, lineStart));
          if (hasDeliveryState(parsed, state)) evidence.push(parsed);
        }
        delimiter = '';
        jsonStart = -1;
      } else if (jsonStart >= 0 && start - jsonStart > MAX_JSON_FENCE_CHARS) {
        return null;
      }
    }
  }
  return evidence;
}

function normalizeEvidence(value, boundRepo, contract) {
  const outcomes = {
    ...(text(value?.ciStatus) ? { ciStatus: normalized(value.ciStatus) } : {}),
    ...(typeof value?.tests?.passed === 'boolean' ? { tests: { passed: value.tests.passed } } : {}),
  };
  if (contract) {
    const operation = normalizeOperation(value, contract, boundRepo);
    return operation && { ...operation, ...outcomes, requiredChecks: [], checkRuns: [] };
  }
  if (!hasDeliveryState(value, 'pr_ready') || (hasValue(value.state) && value.state !== 'pr_ready')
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
  const declaration = parseLiveE2e(value);
  if (declaration === null) return null;
  return {
    state: 'pr_ready', repo, prNumber, prUrl: `https://github.com/${url[1]}/pull/${prNumber}`, headSha,
    ...(declaration ? { live_e2e: declaration } : {}),
    ...(['L1', 'L2', 'L3'].includes(riskTier) ? { riskTier } : {}),
    ...(value.requiresHumanApproval === true || riskTier === 'L3' ? { requiresHumanApproval: true } : {}),
    ...outcomes,
    requiredChecks: Array.isArray(value.requiredChecks) ? value.requiredChecks.map(text).filter(Boolean) : [],
    checkRuns: runs.filter(isObject).map((check) => ({
      name: text(check.name), headSha: sha(check.headSha || check.head_sha || check.commitSha),
      status: normalized(check.status), conclusion: normalized(check.conclusion),
    })),
  };
}

function extractWorkOrderDeliveryEvidence(receipt, order, { sessionId, turnId }) {
  const phases = [receipt.deliveryState, receipt.executionState?.phase];
  const completed = receipt.status === 'completed' || (receipt.status == null && phases.includes('has_result'));
  const legacyCompletion = isLegacyAssistantCompletion(receipt);
  if (!matchesExecutionReceipt(receipt, order, sessionId, turnId) || receipt.role !== 'assistant' || !isTerminalExecutionReceipt(receipt)
    || (!completed && !legacyCompletion) || (receipt.timedOut != null && receipt.timedOut !== false)
    || hasValue(receipt.error) || hasValue(receipt.executionError)
    || hasValue(receipt.backgroundWait) || receipt.workOrderWait === true
    || phases.some((phase) => hasValue(phase) && phase !== 'has_result')) return null;
  const boundRepo = normalized(order.configSnapshot?.projectRepo?.repo || order.projectRepo?.repo);
  const binding = receipt.deliveryBinding;
  const sources = [receipt.result, receipt.content].filter((source) => typeof source === 'string');
  if (sources.some((source) => WORK_ORDER_BLOCKED_RE.test(source))) return null;
  const contract = order.configSnapshot?.deliveryContract;
  const fromText = textEvidence(sources, contract?.state || 'pr_ready');
  const raw = [
    ...(receipt.deliveryEvidence == null ? [] : [receipt.deliveryEvidence]),
    ...(fromText || []),
  ];
  // An opted-in receipt must never disappear into the legacy text-only
  // fallback. The failure marker contains no usable PR or acceptance evidence.
  const invalid = raw.some(value => isObject(value) && Object.hasOwn(value, 'live_e2e'))
    ? { deliveryEvidenceError: 'invalid_live_e2e' } : null;
  if (!fromText || (legacyCompletion && (!boundRepo || !fromText.length))) return invalid;
  return combineEvidence(raw.map(value => normalizeEvidence(value, boundRepo, contract)), binding) || invalid;
}

function combineEvidence(candidates, binding) {
  const [first] = candidates;
  if (!first || (hasValue(binding?.repo) && normalized(binding.repo) !== first.repo)
    || (hasValue(binding?.prNumber) && binding.prNumber !== first.prNumber)
    || (hasValue(binding?.prNumbers) && !isDeepStrictEqual(binding.prNumbers, first.prNumbers))
    || (hasValue(binding?.prUrls) && !isDeepStrictEqual(binding.prUrls, first.prUrls))
    || (hasValue(binding?.headSha) && sha(binding.headSha) !== first.headSha)
    || candidates.some((next) => !next || next.repo !== first.repo || next.state !== first.state
      || next.prNumber !== first.prNumber || next.headSha !== first.headSha || next.issueNumber !== first.issueNumber
      || next.mergeSha !== first.mergeSha || !isDeepStrictEqual(next.prNumbers, first.prNumbers)
      || !isDeepStrictEqual(next.prUrls, first.prUrls))) return null;

  const required = new Map(candidates.flatMap((candidate) => candidate.requiredChecks.map((name) => [name.toLowerCase(), name])));
  const checkRuns = new Map();
  let ciStatus;
  let testsPassed;
  let riskTier;
  let liveE2e;
  for (const candidate of candidates) {
    if (liveE2e && candidate.live_e2e && liveE2e.track !== candidate.live_e2e.track) return null;
    liveE2e ??= candidate.live_e2e;
    const passed = candidate.tests?.passed;
    if ((ciStatus !== undefined && candidate.ciStatus !== undefined && candidate.ciStatus !== ciStatus)
      || (testsPassed !== undefined && passed !== undefined && passed !== testsPassed)
      || (riskTier !== undefined && candidate.riskTier !== undefined && candidate.riskTier !== riskTier)) return null;
    ciStatus ??= candidate.ciStatus;
    testsPassed ??= passed;
    riskTier ??= candidate.riskTier;
    for (const check of candidate.checkRuns) {
      const name = check.name.toLowerCase();
      if (check.headSha !== first.headSha || !required.has(name)) continue;
      const prior = checkRuns.get(name);
      if (prior?.status === 'completed' && check.status === 'completed' && prior.conclusion !== check.conclusion) return null;
      if (!prior || (prior.status !== 'completed' && check.status === 'completed')) checkRuns.set(name, check);
    }
  }
  return {
    ...first, requiredChecks: [...required.values()], checkRuns: [...checkRuns.values()],
    ...(liveE2e ? { live_e2e: liveE2e } : {}),
    ...(ciStatus !== undefined ? { ciStatus } : {}),
    ...(testsPassed !== undefined ? { tests: { passed: testsPassed } } : {}),
    ...(riskTier !== undefined ? { riskTier } : {}),
    ...(candidates.some((candidate) => candidate.requiresHumanApproval) ? { requiresHumanApproval: true } : {}),
  };
}

module.exports = {
  boundWorkOrderPr,
  extractWorkOrderDeliveryEvidence, matchesExecutionReceipt, isTerminalExecutionReceipt, WORK_ORDER_BLOCKED_RE,
  dispatchDeliveryContract, boundOperationCandidate, sameOperationBinding,
};
