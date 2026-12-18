import { stripVTControlCharacters } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { parseAdoRepoParts } from './adoPr.mjs';
import { parseAdoPrUrl } from './gitRepo.mjs';
import {
  githubChildEnvironment,
  launchGitHubProcess,
  resolveGitHubProfile,
} from './githubAuth.mjs';

export const UNIFIED_PREMERGE_CONTRACT_VERSION = 3;
export const VERIFICATION_STRATEGIES = Object.freeze({
  LEGACY_DUAL: 'legacy_dual',
  HUB_UNIFIED_PREMERGE: 'hub_unified_premerge',
});

const FULL_SHA_RE = /^[a-f0-9]{40}$/i;
const REPO_SLUG_RE = /^[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*$/i;
const REQUEST_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const RISK_TIERS = new Set(['L1', 'L2', 'L3']);
const PASSING_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const PENDING_STATUSES = new Set(['QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING', 'REQUESTED', 'EXPECTED']);
const BLOCKED_MERGE_STATES = new Set(['DIRTY', 'BEHIND', 'BLOCKED', 'DRAFT']);
const ADO_LIVE_E2E_TRACKS = ['canary_observation', 'protocol_live', 'api_live', 'web_live'];

export function normalizeFullSha(value) {
  const raw = String(value || '').trim();
  return FULL_SHA_RE.test(raw) ? raw.toLowerCase() : '';
}

// A candidate belongs to one execution turn. Only the final receipt can publish it.
export function createPrReadyTool(binding) {
  const { repo, workOrderId, roomId, sessionId, turnId } = binding;
  const ado = parseAdoRepoParts(repo);
  const isAdo = Boolean(ado && ado.canonicalRepo === repo);
  if (!workOrderId || !roomId || !sessionId || !turnId || (!isAdo && !REPO_SLUG_RE.test(repo))) return null;
  let candidate;
  let closed = false;
  let conflict = false;
  const properties = {
    prNumber: { type: 'integer', minimum: 1 },
    headSha: { type: 'string', pattern: '^[0-9a-fA-F]{40}$' },
    riskTier: { type: 'string', enum: [...RISK_TIERS] },
    passedChecks: {
      type: 'array', minItems: 1, maxItems: 64,
      items: { type: 'string', minLength: 1, maxLength: 128 },
      description: 'Names of checks observed completed/success on this exact head, including all required checks.',
    },
    requiresHumanApproval: { type: 'boolean' },
    ...(isAdo ? {
      prUrl: { type: 'string', description: 'Optional browser PR URL in the bound Azure DevOps repository.' },
      live_e2e: { type: 'object', properties: { track: { type: 'string', enum: ADO_LIVE_E2E_TRACKS } },
        required: ['track'], additionalProperties: false },
    } : {}),
  };
  return {
    name: 'submit_pr_ready',
    turnBound: true,
    description: `Stage the final PR candidate for ${repo} after green CI. This does not approve or merge; the Hub independently verifies ${isAdo ? 'Azure DevOps' : 'GitHub'}.`,
    parameters: { type: 'object', properties, required: ['prNumber', 'headSha', 'riskTier', 'passedChecks'], additionalProperties: false },
    execute(args = {}) {
      if (closed) return { ok: false, code: 'TURN_INACTIVE', error: 'The delivery turn has ended.' };
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, code: 'INVALID_PR_READY', error: 'A PR candidate object is required.' };
      }
      const { prNumber, riskTier, passedChecks, requiresHumanApproval } = args;
      const headSha = typeof args.headSha === 'string' && normalizeFullSha(args.headSha);
      const validNumber = Number.isSafeInteger(prNumber) && prNumber > 0;
      const adoPr = isAdo && validNumber
        ? parseAdoPrUrl(Object.hasOwn(args, 'prUrl') ? args.prUrl : `${ado.webBaseUrl}/pullrequest/${prNumber}`) : null;
      const liveE2e = args.live_e2e;
      if (Object.keys(args).some((name) => !Object.hasOwn(properties, name))
        || !validNumber || !headSha || !RISK_TIERS.has(riskTier)
        || (isAdo && (!adoPr || adoPr.repo !== repo || adoPr.prNumber !== prNumber))
        || (Object.hasOwn(args, 'live_e2e') && (!liveE2e || typeof liveE2e !== 'object' || Array.isArray(liveE2e)
          || !Object.hasOwn(liveE2e, 'track')
          || Object.keys(liveE2e).length !== 1 || !ADO_LIVE_E2E_TRACKS.includes(liveE2e.track)))
        || (binding.prNumber && binding.prNumber !== prNumber) || (binding.headSha && binding.headSha !== headSha)
        || (requiresHumanApproval !== undefined && typeof requiresHumanApproval !== 'boolean')
        || !Array.isArray(passedChecks) || !passedChecks.length || passedChecks.length > 64
        || passedChecks.some((name) => typeof name !== 'string' || !name.trim() || name.length > 128)
        || new Set(passedChecks.map((name) => name.trim().toLowerCase())).size !== passedChecks.length) {
        return { ok: false, code: 'INVALID_PR_READY', error: 'Provide the bound PR number, full head SHA, risk tier and distinct successful check names.' };
      }
      const requiredChecks = passedChecks.map((name) => name.trim()).sort();
      const next = {
        state: 'pr_ready', repo, prNumber, prUrl: adoPr?.prUrl ?? `https://github.com/${repo}/pull/${prNumber}`, headSha, riskTier,
        ...(isAdo ? { provider: 'ado' } : {}),
        ...(liveE2e ? { live_e2e: { track: liveE2e.track } } : {}),
        ...(requiresHumanApproval || riskTier === 'L3' ? { requiresHumanApproval: true } : {}),
        requiredChecks,
        checkRuns: requiredChecks.map((name) => ({ name, headSha, status: 'completed', conclusion: 'success' })),
      };
      if (conflict || (candidate && JSON.stringify(candidate) !== JSON.stringify(next))) {
        conflict = true;
        return { ok: false, code: 'CONFLICTING_PR_READY', error: 'Conflicting PR candidates in one turn; cannot deliver.' };
      }
      candidate = next;
      return { ok: true, staged: true, prUrl: next.prUrl, headSha };
    },
    finish() {
      closed = true;
      if (conflict) throw new Error('Conflicting PR candidates in one turn.');
      return candidate;
    },
  };
}

export function validateMergePrRequest(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, code: 'INVALID_MERGE_REQUEST', error: 'Merge request payload must be an object.' };
  }
  const requestId = String(payload.requestId || '').trim();
  if (!REQUEST_ID_RE.test(requestId)) {
    return { ok: false, code: 'INVALID_MERGE_REQUEST', error: 'Missing or invalid merge requestId.' };
  }
  const repo = String(payload.repo || '').trim();
  if (!REPO_SLUG_RE.test(repo)) {
    return { ok: false, code: 'INVALID_MERGE_REQUEST', error: 'Missing or invalid owner/repo slug.' };
  }
  const prNumber = Number(payload.prNumber);
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    return { ok: false, code: 'INVALID_MERGE_REQUEST', error: 'Missing or invalid prNumber.' };
  }
  const expectedHeadSha = normalizeFullSha(payload.expectedHeadSha || payload.headSha || '');
  if (!expectedHeadSha) {
    return { ok: false, code: 'INVALID_MERGE_REQUEST', error: 'expectedHeadSha must be a full 40-character commit SHA.' };
  }
  const { expectedBaseRef } = payload;
  const expectedBaseSha = normalizeFullSha(payload.expectedBaseSha);
  if ((expectedBaseRef !== undefined || payload.expectedBaseSha !== undefined || payload.allowTier1BranchSync === true)
    && (typeof expectedBaseRef !== 'string' || !expectedBaseRef || expectedBaseRef.length > 255 || !expectedBaseSha)) {
    return { ok: false, code: 'INVALID_MERGE_REQUEST', error: 'Expected PR base requires a ref and a full commit SHA.' };
  }
  const riskTier = String(payload.riskTier || '').trim().toUpperCase();
  if (!RISK_TIERS.has(riskTier)) {
    return { ok: false, code: 'INVALID_MERGE_REQUEST', error: 'riskTier must be L1, L2, or L3.' };
  }
  const approvedHeadSha = normalizeFullSha(payload.approvedHeadSha || '');
  if (riskTier === 'L3') {
    if (!approvedHeadSha) {
      return { ok: false, code: 'L3_APPROVAL_REQUIRED', error: 'L3 PR merge requires explicit approvedHeadSha.' };
    }
    if (approvedHeadSha !== expectedHeadSha) {
      return { ok: false, code: 'STALE_HEAD', error: 'L3 approvedHeadSha does not match expectedHeadSha.' };
    }
  }
  const requiredChecks = Array.isArray(payload.requiredChecks)
    ? payload.requiredChecks.map((name) => String(name || '').trim()).filter(Boolean)
    : [];
  return {
    ok: true,
    request: {
      requestId,
      roomId: String(payload.roomId || '').trim(),
      workOrderId: String(payload.workOrderId || '').trim(),
      repo,
      prNumber,
      prUrl: String(payload.prUrl || '').trim(),
      expectedHeadSha,
      expectedBaseRef,
      expectedBaseSha,
      riskTier,
      approvedHeadSha,
      allowTier1BranchSync: payload.allowTier1BranchSync === true && riskTier !== 'L3' && !approvedHeadSha,
      requiredChecks,
    },
  };
}

export function evaluatePrMergeReadiness(prData, {
  expectedHeadSha, expectedBaseRef, expectedBaseSha, liveBaseSha, requiredChecks = [], allowTier1BranchSync, riskTier, approvedHeadSha,
} = {}) {
  const targetSha = normalizeFullSha(expectedHeadSha);
  if (!targetSha) {
    return { ok: false, code: 'INVALID_MERGE_REQUEST', error: 'expectedHeadSha must be a full 40-character SHA.' };
  }
  if (!prData || typeof prData !== 'object') {
    return { ok: false, code: 'PR_STATE_UNAVAILABLE', error: 'GitHub PR metadata could not be read.' };
  }
  const state = String(prData.state || '').trim().toUpperCase();
  if (expectedBaseRef) {
    if (!prData.baseRefName) {
      return { ok: false, code: 'PR_STATE_UNAVAILABLE', error: 'GitHub did not report the PR base.' };
    }
    if (prData.baseRefName === expectedBaseRef && state === 'OPEN' && !liveBaseSha) {
      return { ok: false, code: 'PR_STATE_UNAVAILABLE', error: 'GitHub did not confirm the PR base branch tip.' };
    }
    if (prData.baseRefName !== expectedBaseRef || (state === 'OPEN' && liveBaseSha !== expectedBaseSha)) {
      return { ok: false, code: 'STALE_BASE', error: 'The PR base no longer matches the independent review.' };
    }
  }
  if (state === 'MERGED') {
    const mergeCommitSha = normalizeFullSha(prData.mergeCommit?.oid || prData.mergeCommitSha || '');
    const actualHeadSha = normalizeFullSha(prData.headRefOid || '');
    if (actualHeadSha === targetSha && mergeCommitSha) {
      return { ok: true, alreadyMerged: true, mergeCommitSha, prUrl: String(prData.url || '') };
    }
    return { ok: false, code: 'STALE_HEAD', error: 'PR is already merged with a different head SHA or unconfirmed merge commit.' };
  }
  if (state !== 'OPEN') {
    return { ok: false, code: 'PR_NOT_OPEN', error: `PR state is ${state || 'unknown'}, not OPEN.` };
  }
  if (prData.isDraft === true) {
    return { ok: false, code: 'PR_IS_DRAFT', error: 'Draft PRs cannot be merged.' };
  }
  const actualHeadSha = normalizeFullSha(prData.headRefOid || '');
  if (!actualHeadSha || actualHeadSha !== targetSha) {
    return {
      ok: false,
      code: 'STALE_HEAD',
      error: `PR headRefOid (${actualHeadSha || 'missing'}) does not match approved headSha (${targetSha}).`,
    };
  }
  const mergeStateStatus = String(prData.mergeStateStatus || '').trim().toUpperCase();
  if (mergeStateStatus === 'BEHIND' && allowTier1BranchSync === true && riskTier !== 'L3' && !approvedHeadSha
    && expectedBaseRef && expectedBaseSha && prData.isDraft === false) {
    return { ok: true, updateBranch: true };
  }
  if (BLOCKED_MERGE_STATES.has(mergeStateStatus)) {
    return {
      ok: false,
      code: 'POLICY_BLOCKED',
      error: `PR mergeStateStatus is ${mergeStateStatus}; refusing administrative bypass.`,
    };
  }
  const rollup = Array.isArray(prData.statusCheckRollup) ? prData.statusCheckRollup : [];
  if (rollup.length === 0) {
    return { ok: false, code: 'CI_MISSING', error: 'No PR CI status checks reported for approved headSha.' };
  }
  const passedNames = new Set();
  const pendingNames = [];
  const failedNames = [];
  for (const item of rollup) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || item.context || 'unknown').trim();
    const hasCheckRunStatus = Object.hasOwn(item, 'status') || Object.hasOwn(item, 'conclusion');
    if (hasCheckRunStatus) {
      const status = String(item.status || '').trim().toUpperCase();
      const conclusion = String(item.conclusion || '').trim().toUpperCase();
      if (PENDING_STATUSES.has(status)) {
        pendingNames.push(name);
      } else if (status === 'COMPLETED' && PASSING_CONCLUSIONS.has(conclusion)) {
        passedNames.add(name.toLowerCase());
      } else {
        failedNames.push(`${name}(${status || 'unknown'}/${conclusion || 'missing'})`);
      }
    } else {
      const ctxState = String(item.state || '').trim().toUpperCase();
      if (PENDING_STATUSES.has(ctxState)) {
        pendingNames.push(name);
      } else if (ctxState === 'SUCCESS') {
        passedNames.add(name.toLowerCase());
      } else {
        failedNames.push(`${name}(${ctxState || 'missing'})`);
      }
    }
  }
  if (failedNames.length > 0) {
    return {
      ok: false,
      code: 'CI_FAILED',
      error: `PR CI checks failed or lacked passing conclusion: ${failedNames.slice(0, 5).join(', ')}.`,
    };
  }
  if (pendingNames.length > 0) {
    return {
      ok: false,
      code: 'CI_PENDING',
      error: `PR CI checks are still in progress: ${pendingNames.slice(0, 5).join(', ')}.`,
    };
  }
  for (const reqName of requiredChecks) {
    if (!passedNames.has(String(reqName || '').trim().toLowerCase())) {
      return {
        ok: false,
        code: 'CI_REQUIRED_MISSING',
        error: `Required CI check ${reqName} has not passed for headSha ${targetSha.slice(0, 7)}.`,
      };
    }
  }
  return { ok: true, alreadyMerged: false, prUrl: String(prData.url || '') };
}

async function defaultRunGh(args, { env, timeoutMs = 30000 } = {}) {
  const proc = launchGitHubProcess(args, { env, timeoutMs });
  return proc.completion;
}

async function readLiveBaseSha(req, runGh, env) {
  const ref = req.expectedBaseRef.split('/').map(encodeURIComponent).join('/');
  const result = await runGh(['api', `repos/${req.repo}/git/ref/heads/${ref}`], { env, timeoutMs: 3500 });
  if (result?.code !== 0) return '';
  try {
    const body = JSON.parse(stripVTControlCharacters(String(result.stdout || '')));
    return body?.ref === `refs/heads/${req.expectedBaseRef}` && body.object?.type === 'commit'
      ? normalizeFullSha(body.object.sha) : '';
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return '';
  }
}

async function updatePrBranch(req, runGh, viewArgs, env, wait) {
  const binding = { requestId: req.requestId, expectedHeadSha: req.expectedHeadSha, prNumber: req.prNumber };
  const failure = (code, error) => ({ ...binding, ok: false, merged: false, code, error });
  const updated = await runGh(['api', '--method', 'PUT', `repos/${req.repo}/pulls/${req.prNumber}/update-branch`,
    '-f', `expected_head_sha=${req.expectedHeadSha}`, '--include'], { env, timeoutMs: 30000 });
  const stdout = stripVTControlCharacters(String(updated?.stdout || ''));
  if (updated?.code !== 0 || !/^HTTP\/[\d.]+ (202|200)\b/.test(stdout)) {
    const error = stripVTControlCharacters(String(updated?.stderr || '')).trim();
    const stale = /(?:expected.+head|head.+(?:mismatch|does not match|modified))/i.test(error);
    const conflict = /\b422\b|conflict/i.test(`${stdout}\n${error}`);
    return failure(stale ? 'STALE_HEAD' : conflict ? 'BRANCH_UPDATE_CONFLICT' : 'BRANCH_UPDATE_FAILED',
      error.slice(0, 400) || 'GitHub did not accept the PR branch update.');
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await wait(1500);
    const poll = await runGh(viewArgs, { env, timeoutMs: 3500 });
    if (poll?.code !== 0) continue;
    let pr;
    try {
      pr = JSON.parse(stripVTControlCharacters(String(poll.stdout || '')));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      continue;
    }
    const headSha = normalizeFullSha(pr?.headRefOid);
    if (!headSha) continue;
    if (pr.state !== 'OPEN' || pr.isDraft !== false || pr.baseRefName !== req.expectedBaseRef) {
      return failure('BRANCH_UPDATE_UNCONFIRMED', 'PR scope or base changed while confirming the branch update.');
    }
    if (headSha !== req.expectedHeadSha) {
      if (await readLiveBaseSha(req, runGh, env) !== req.expectedBaseSha) {
        return failure('BRANCH_UPDATE_UNCONFIRMED', 'PR base branch tip changed or could not be confirmed after updating.');
      }
      return {
        ...binding, ok: true, merged: false, branchUpdated: true, code: 'BRANCH_UPDATED_CLEAN',
        previousHeadSha: req.expectedHeadSha, headSha, baseSha: req.expectedBaseSha,
      };
    }
  }
  return failure('BRANCH_UPDATE_UNCONFIRMED', 'GitHub did not expose a new PR head within the branch update poll budget.');
}

export async function executeHostPrMerge(payload, options = {}) {
  const validated = validateMergePrRequest(payload);
  if (!validated.ok) {
    return {
      ok: false,
      merged: false,
      requestId: String(payload?.requestId || ''),
      headSha: normalizeFullSha(payload?.expectedHeadSha || payload?.headSha || ''),
      code: validated.code,
      error: validated.error,
    };
  }
  const req = validated.request;
  const runGh = typeof options.runGh === 'function' ? options.runGh : defaultRunGh;
  let childEnv = options.env || process.env;
  if (options.profileId) {
    try {
      const profile = resolveGitHubProfile(options.profileId, {
        homeDir: options.homeDir,
        fsImpl: options.fsImpl,
        env: childEnv,
      });
      childEnv = githubChildEnvironment(profile.configDir, childEnv);
    } catch (err) {
      return {
        ok: false,
        merged: false,
        requestId: req.requestId,
        expectedHeadSha: req.expectedHeadSha,
        headSha: req.expectedHeadSha,
        code: 'GITHUB_PROFILE_ERROR',
        error: err?.message || 'Unable to resolve host GitHub profile.',
      };
    }
  }

  const viewArgs = [
    'pr', 'view', String(req.prNumber),
    '--repo', req.repo,
    '--json', 'number,url,state,isDraft,headRefOid,mergeStateStatus,statusCheckRollup,mergeCommit,baseRefName',
  ];
  const preView = await runGh(viewArgs, { env: childEnv, timeoutMs: options.timeoutMs || 30000 });
  if (!preView || preView.code !== 0) {
    return {
      ok: false,
      merged: false,
      requestId: req.requestId,
      expectedHeadSha: req.expectedHeadSha,
      headSha: req.expectedHeadSha,
      code: 'GH_VIEW_FAILED',
      error: stripVTControlCharacters(String(preView?.stderr || preView?.error || 'gh pr view failed')).trim().slice(0, 400),
    };
  }
  let prData;
  try {
    prData = JSON.parse(stripVTControlCharacters(String(preView.stdout || '')));
  } catch {
    return {
      ok: false,
      merged: false,
      requestId: req.requestId,
      expectedHeadSha: req.expectedHeadSha,
      headSha: req.expectedHeadSha,
      code: 'PR_STATE_UNAVAILABLE',
      error: 'Unable to parse gh pr view JSON output.',
    };
  }
  const liveBaseSha = req.expectedBaseRef && prData?.state === 'OPEN' && prData.baseRefName === req.expectedBaseRef
    ? await readLiveBaseSha(req, runGh, childEnv) : '';
  const readiness = evaluatePrMergeReadiness(prData, { ...req, liveBaseSha });
  if (!readiness.ok) {
    return {
      ok: false,
      merged: false,
      requestId: req.requestId,
      expectedHeadSha: req.expectedHeadSha,
      headSha: normalizeFullSha(prData.headRefOid || '') || req.expectedHeadSha,
      code: readiness.code,
      error: readiness.error,
    };
  }
  if (readiness.updateBranch) {
    return updatePrBranch(req, runGh, viewArgs, childEnv, options.waitForBranchUpdate || delay);
  }
  if (readiness.alreadyMerged) {
    return {
      ok: true,
      merged: true,
      alreadyMerged: true,
      requestId: req.requestId,
      expectedHeadSha: req.expectedHeadSha,
      headSha: req.expectedHeadSha,
      prNumber: req.prNumber,
      prUrl: readiness.prUrl || req.prUrl,
      mergeCommitSha: readiness.mergeCommitSha,
      verifiedAt: new Date().toISOString(),
    };
  }

  // Zero-LLM deterministic squash merge bound to exact head commit; never pass --admin.
  const mergeArgs = [
    'pr', 'merge', String(req.prNumber),
    '--repo', req.repo,
    '--squash',
    '--match-head-commit', req.expectedHeadSha,
  ];
  const mergeRes = await runGh(mergeArgs, { env: childEnv, timeoutMs: options.timeoutMs || 45000 });
  if (!mergeRes || mergeRes.code !== 0) {
    const errText = stripVTControlCharacters(String(mergeRes?.stderr || mergeRes?.stdout || mergeRes?.error || 'gh pr merge failed')).trim();
    const isStale = /head branch was modified|match-head-commit|expected head|head commit/i.test(errText);
    return {
      ok: false,
      merged: false,
      requestId: req.requestId,
      expectedHeadSha: req.expectedHeadSha,
      headSha: req.expectedHeadSha,
      code: isStale ? 'STALE_HEAD' : 'MERGE_FAILED',
      error: errText.slice(0, 400),
    };
  }

  // Independently confirm merge state and merge commit SHA from GitHub before reporting success.
  const confirmArgs = [
    'pr', 'view', String(req.prNumber),
    '--repo', req.repo,
    '--json', 'state,mergeCommit,headRefOid,url,baseRefName',
  ];
  const confirmView = await runGh(confirmArgs, { env: childEnv, timeoutMs: options.timeoutMs || 30000 });
  if (!confirmView || confirmView.code !== 0) {
    return {
      ok: false,
      merged: false,
      requestId: req.requestId,
      expectedHeadSha: req.expectedHeadSha,
      headSha: req.expectedHeadSha,
      code: 'MERGE_UNCONFIRMED',
      error: 'gh pr merge exited 0 but GitHub confirmation query failed.',
    };
  }
  let confirmData;
  try {
    confirmData = JSON.parse(stripVTControlCharacters(String(confirmView.stdout || '')));
  } catch {
    return {
      ok: false,
      merged: false,
      requestId: req.requestId,
      expectedHeadSha: req.expectedHeadSha,
      headSha: req.expectedHeadSha,
      code: 'MERGE_UNCONFIRMED',
      error: 'Unable to parse GitHub merge confirmation JSON.',
    };
  }
  const confirmedState = String(confirmData?.state || '').trim().toUpperCase();
  const mergeCommitSha = normalizeFullSha(confirmData?.mergeCommit?.oid || '');
  if (confirmedState !== 'MERGED' || !mergeCommitSha || normalizeFullSha(confirmData?.headRefOid) !== req.expectedHeadSha
    || (req.expectedBaseRef && confirmData.baseRefName !== req.expectedBaseRef)) {
    return {
      ok: false,
      merged: false,
      requestId: req.requestId,
      expectedHeadSha: req.expectedHeadSha,
      headSha: normalizeFullSha(confirmData?.headRefOid || '') || req.expectedHeadSha,
      code: 'MERGE_UNCONFIRMED',
      error: 'GitHub did not confirm a merge of the expected PR head into the expected target.',
    };
  }
  return {
    ok: true,
    merged: true,
    requestId: req.requestId,
    expectedHeadSha: req.expectedHeadSha,
    headSha: req.expectedHeadSha,
    prNumber: req.prNumber,
    prUrl: String(confirmData.url || readiness.prUrl || req.prUrl),
    mergeCommitSha,
    verifiedAt: new Date().toISOString(),
  };
}
