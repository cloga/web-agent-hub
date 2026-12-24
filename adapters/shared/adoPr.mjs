import { resolveAzureProfile } from './azureAuth.mjs';
import { azureChildEnvironment, launchAzureProcess } from './azureProcess.mjs';
import { parseAdoGitRepo, validateGitRef } from './gitRepo.mjs';
import { http1Fetch } from './http1Fetch.mjs';

export const ADO_PR_LIFECYCLE_CONTRACT_VERSION = 1;
const RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';
const API_VERSION = '7.1';
const PREVIEW_VERSION = '7.1-preview.1';
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_COMMENT_LENGTH = 4000;
const MAX_COMMENTS_PER_THREAD = 40;
const UUID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const MERGE_STRATEGIES = new Set(['noFastForward', 'squash', 'rebase', 'rebaseMerge']);
const RESOLVED = new Set(['fixed', 'wontfix', 'closed', 'bydesign']);
const sha = (value) => typeof value === 'string' && /^[a-f\d]{40}$/i.test(value) && !/^0+$/.test(value) ? value.toLowerCase() : null;
const id = (value) => Number.isInteger(value) && value > 0 && value <= 2147483647;
const guid = (value) => typeof value === 'string' && UUID.test(value) && /[1-9a-f]/i.test(value);
const text = (value, limit = 256) => typeof value === 'string' ? value.slice(0, limit) : null;
const lower = (value) => text(value)?.toLowerCase() ?? null;

function failure(code, message, status) {
  return Object.assign(new Error(message), { code, ...(status === undefined ? {} : { status }) });
}

function badResponse(message) {
  return failure('ADO_INVALID_RESPONSE', message);
}

function checkSignal(signal) {
  if (signal.aborted) {
    throw signal.reason?.name === 'TimeoutError'
      ? failure('ADO_TIMEOUT', 'Azure DevOps operation timed out.')
      : failure('ABORTED', 'Azure DevOps operation was cancelled.');
  }
}

export function parseAdoRepoParts(repoOrUrl) {
  const parsed = parseAdoGitRepo(repoOrUrl);
  if (!parsed) return null;
  const [host, org, project, repo] = parsed.repo.split('/');
  const projectUrl = `https://${host}/${org}/${project}`;
  return { org, project: decodeURIComponent(project), repo: decodeURIComponent(repo), canonicalRepo: parsed.repo,
    apiBaseUrl: `${projectUrl}/_apis`, webBaseUrl: `${projectUrl}/_git/${repo}` };
}

async function getToken(profileId, signal, { launch = launchAzureProcess, homeDir, env = process.env }) {
  const { configDir } = resolveAzureProfile(profileId ?? 'default', { homeDir });
  checkSignal(signal);
  const childEnv = azureChildEnvironment(configDir, Object.fromEntries(
    Object.entries(env).filter(([key]) => key.toUpperCase() !== 'AZURE_LOGGING_ENABLE_LOG_FILE'),
  ));
  childEnv.AZURE_LOGGING_ENABLE_LOG_FILE = 'false';
  const proc = launch(['account', 'get-access-token', '--resource', RESOURCE, '--query', 'accessToken',
    '--output', 'tsv', '--only-show-errors'], {
    env: childEnv, timeoutMs: 8000,
  });
  const cancel = () => proc.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    const result = await proc.completion;
    checkSignal(signal);
    if (result.timedOut) throw failure('ADO_TIMEOUT', 'Azure CLI token acquisition timed out.');
    const token = result.code === 0 && result.stdout?.trim();
    if (!token || token.length > 16384 || !/^[a-z\d._~+/-]+=*$/i.test(token)) {
      throw failure('ADO_AUTH_FAILED', 'Azure CLI did not return an Azure DevOps token for the selected profile.');
    }
    return token;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function readJson(response) {
  if (!response.body) throw badResponse('Azure DevOps returned no JSON body.');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_JSON_BYTES) throw failure('ADO_RESPONSE_LIMIT', 'Azure DevOps response exceeds the read limit.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw badResponse('Azure DevOps returned invalid JSON.');
  }
}

async function withAdo({ repo, profileId, signal }, options, execute) {
  const parts = parseAdoRepoParts(repo);
  if (!parts) throw failure('INVALID_ADO_REPO', 'Expected a supported Azure DevOps Git repository.');
  const controller = new AbortController();
  const deadline = AbortSignal.timeout(30000);
  const operationSignal = AbortSignal.any(signal ? [controller.signal, deadline, signal] : [controller.signal, deadline]);
  const token = await getToken(profileId, operationSignal, options);
  const fetchImpl = options.fetch ?? http1Fetch;
  const request = async (path, { method = 'GET', body, query, version = API_VERSION, organization = false } = {}) => {
    checkSignal(operationSignal);
    const base = organization ? `https://dev.azure.com/${parts.org}/_apis` : parts.apiBaseUrl;
    const url = new URL(`${base}/${path}`);
    url.search = new URLSearchParams({ ...query, 'api-version': version });
    const headers = { Accept: 'application/json', Authorization: `Bearer ${token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      const response = await fetchImpl(url, {
        method, headers, signal: operationSignal, redirect: 'error',
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw failure('ADO_HTTP_ERROR', `Azure DevOps ${method} failed (HTTP ${response.status}).`, response.status);
      }
      return { data: await readJson(response), continuation: response.headers.get('x-ms-continuationtoken') };
    } catch (error) {
      checkSignal(operationSignal);
      if (['ADO_HTTP_ERROR', 'ADO_INVALID_RESPONSE', 'ADO_RESPONSE_LIMIT'].includes(error?.code)) throw error;
      throw failure('ADO_REQUEST_FAILED', `Azure DevOps ${method} request failed.`);
    }
  };
  try {
    return await execute(parts, request);
  } finally {
    controller.abort();
  }
}

const repositoriesPath = (parts) => `git/repositories/${encodeURIComponent(parts.repo)}`;
const pullsPath = (parts) => `${repositoriesPath(parts)}/pullrequests`;
const prPath = (parts, prNumber) => `${pullsPath(parts)}/${prNumber}`;

function requirePrNumber(prNumber) {
  if (!id(prNumber)) throw failure('INVALID_PR_NUMBER', 'Expected a positive Azure DevOps PR number.');
}

function branchRef(value) {
  try {
    return typeof value === 'string' && value.startsWith('refs/heads/') && value.length <= 256
      && validateGitRef(value) === value;
  } catch {
    return false;
  }
}

function list(data) {
  if (!Array.isArray(data?.value)) throw badResponse('Azure DevOps did not return a collection.');
  return data.value;
}

function prReceipt(parts, pr, expectedNumber) {
  if (!id(pr?.pullRequestId) || (expectedNumber !== undefined && pr.pullRequestId !== expectedNumber)
    || !['active', 'abandoned', 'completed'].includes(pr.status) || typeof pr.isDraft !== 'boolean'
    || !branchRef(pr.targetRefName)) throw badResponse('Azure DevOps returned an invalid PR identity or state.');
  return {
    provider: 'ado', repo: parts.canonicalRepo, prNumber: pr.pullRequestId,
    prUrl: `${parts.webBaseUrl}/pullrequest/${pr.pullRequestId}`, headSha: sha(pr.lastMergeSourceCommit?.commitId),
    targetRef: pr.targetRefName, status: pr.status, isDraft: pr.isDraft,
  };
}

function prMetadata(title, description) {
  if ((title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 400))
    || (description !== undefined && (typeof description !== 'string' || description.length > 4000))) {
    throw failure('INVALID_PR_METADATA', 'Expected a nonblank PR title (up to 400 characters) and a description up to 4000 characters.');
  }
  return { ...(title === undefined ? {} : { title }), ...(description === undefined ? {} : { description }) };
}

export async function createAdoPr(input, options = {}) {
  const { sourceRefName, targetRefName, title, description = '', isDraft = false } = input;
  if (!branchRef(sourceRefName) || !branchRef(targetRefName) || sourceRefName === targetRefName
    || title === undefined || typeof isDraft !== 'boolean') {
    throw failure('INVALID_PR_CREATE', 'Expected distinct full source and target branch refs, a title and a boolean draft flag.');
  }
  const metadata = prMetadata(title, description);
  return withAdo(input, options, async (parts, request) => {
    const { data: repository } = await request(repositoriesPath(parts));
    if (!guid(repository?.id)) throw badResponse('Azure DevOps did not identify the repository.');
    const path = `git/repositories/${repository.id}/pullrequests`;
    const findActive = async () => {
      const { data } = await request(path, { query: {
        'searchCriteria.sourceRefName': sourceRefName, 'searchCriteria.targetRefName': targetRefName,
        'searchCriteria.sourceRepositoryId': repository.id, 'searchCriteria.status': 'active', $top: 2,
      } });
      const matches = list(data);
      if (matches.length > 1 || matches.some((pr) => pr?.sourceRefName !== sourceRefName
        || pr.targetRefName !== targetRefName || pr.status !== 'active' || pr.forkSource)) {
        throw badResponse('Azure DevOps returned ambiguous active PRs for the branch pair.');
      }
      return matches[0];
    };
    let pr = await findActive();
    if (!pr) {
      try {
        ({ data: pr } = await request(path, { method: 'POST', body: { sourceRefName, targetRefName, ...metadata, isDraft } }));
      } catch (error) {
        if (error.code !== 'ADO_HTTP_ERROR' || error.status !== 409) throw error;
        // A concurrent create may have won; only adopt the exact active PR.
        pr = await findActive();
        if (!pr) throw error;
      }
    }
    return prReceipt(parts, pr);
  });
}

export async function updateAdoPr(input, options = {}) {
  const { prNumber, title, description } = input;
  requirePrNumber(prNumber);
  const body = prMetadata(title, description);
  if (!Object.keys(body).length) throw failure('INVALID_PR_METADATA', 'Expected a title or description to update.');
  return withAdo(input, options, async (parts, request) => {
    const { data } = await request(prPath(parts, prNumber), { method: 'PATCH', body });
    return prReceipt(parts, data, prNumber);
  });
}

function actionableComments(thread) {
  if (thread?.isDeleted === true) return [];
  if (!Array.isArray(thread?.comments)) throw badResponse('Azure DevOps did not return thread comments.');
  return thread.comments.filter((comment) => {
    if (!id(comment?.id)) throw badResponse('Azure DevOps returned an invalid comment ID.');
    return !comment.isDeleted && lower(comment.commentType) !== 'system';
  }).sort((a, b) => a.id - b.id);
}

function normalizeThreads(threads) {
  return threads.flatMap((thread) => {
    const comments = actionableComments(thread);
    if (!comments.length) return [];
    if (!id(thread.id)) throw badResponse('Azure DevOps returned an invalid thread ID.');
    const context = thread.threadContext;
    const right = id(context?.rightFileStart?.line);
    const lineStart = (right ? context.rightFileStart.line : context?.leftFileStart?.line) ?? null;
    const lineEnd = (right ? context?.rightFileEnd?.line : context?.leftFileEnd?.line) ?? lineStart;
    const retained = comments.length > MAX_COMMENTS_PER_THREAD
      ? [comments[0], ...comments.slice(1 - MAX_COMMENTS_PER_THREAD)] : comments;
    return [{
      threadId: thread.id, status: text(thread.status) ?? 'unknown', filePath: text(context?.filePath, 1024),
      lineStart, lineEnd, isHumanOrAgent: true, updatedAt: text(thread.lastUpdatedDate),
      comments: retained.map((comment) => ({
        id: comment.id, author: text(comment.author?.displayName), authorId: text(comment.author?.id),
        publishedDate: text(comment.publishedDate), content: text(comment.content, MAX_COMMENT_LENGTH),
        commentType: text(comment.commentType) ?? 'unknown',
      })),
    }];
  }).sort((a, b) => a.threadId - b.threadId);
}

async function readPolicies(request, projectId, prNumber) {
  const results = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data } = await request('policy/evaluations', { version: PREVIEW_VERSION, query: {
      artifactId: `vstfs:///CodeReview/CodeReviewId/${projectId}/${prNumber}`, $top: PAGE_SIZE, $skip: results.length,
    } });
    const policies = list(data);
    results.push(...policies);
    if (policies.length < PAGE_SIZE) return results.flatMap(({ evaluationId, configuration, status }) => {
      if (typeof configuration?.isBlocking !== 'boolean') throw badResponse('Azure DevOps returned a policy without its blocking state.');
      if (!configuration.isBlocking || configuration.isEnabled === false || configuration.isDeleted || lower(status) === 'notapplicable') return [];
      if (!id(configuration.id) || !guid(evaluationId) || !status) throw badResponse('Azure DevOps returned an invalid policy evaluation.');
      return [{ id: configuration.id, evaluationId, name: text(configuration.type?.displayName), status: text(status) }];
    }).sort((a, b) => a.id - b.id || a.evaluationId.localeCompare(b.evaluationId));
  }
  throw failure('ADO_PAGE_LIMIT', 'Azure DevOps policy results exceeded the read limit.');
}

async function readBuilds(request, repositoryId, sourceRef, sourceSha) {
  if (!sourceSha) return [];
  const expectedRepo = repositoryId.toLowerCase();
  let continuationToken;
  const matches = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, continuation } = await request('build/builds', { query: {
      repositoryId, repositoryType: 'TfsGit', branchName: sourceRef, queryOrder: 'queueTimeDescending',
      $top: PAGE_SIZE, ...(continuationToken ? { continuationToken } : {}),
    } });
    for (const build of list(data)) {
      if (lower(build?.repository?.id) !== expectedRepo
        || (build.repository.type != null && lower(build.repository.type) !== 'tfsgit')
        || build.deleted || build.sourceBranch !== sourceRef || sha(build.sourceVersion) !== sourceSha) continue;
      if (!id(build.id) || !build.status) throw badResponse('Azure DevOps returned an invalid build.');
      matches.push({ id: build.id, definitionId: build.definition?.id ?? null,
        name: text(build.definition?.name), sourceRef, sourceSha, status: text(build.status), result: text(build.result) });
    }
    if (!continuation) return matches;
    if (continuation === continuationToken) throw badResponse('Azure DevOps repeated a build continuation token.');
    continuationToken = continuation;
  }
  throw failure('ADO_PAGE_LIMIT', 'Azure DevOps build results exceeded the read limit.');
}

export async function readAdoPrSnapshot(input, options = {}) {
  const { prNumber } = input;
  requirePrNumber(prNumber);
  return withAdo(input, options, async (parts, request) => {
    const path = prPath(parts, prNumber);
    const { data: pr } = await request(path);
    const receipt = prReceipt(parts, pr, prNumber);
    const { id: repositoryId, project } = pr.repository ?? {};
    const sourceRepositoryId = pr.forkSource ? pr.forkSource.repository?.id : repositoryId;
    if (!guid(repositoryId) || !guid(sourceRepositoryId) || !guid(project?.id) || !branchRef(pr.sourceRefName)) {
      throw badResponse('Azure DevOps did not identify the PR source branch, project and repository.');
    }
    const mergeSha = sha(pr.lastMergeCommit?.commitId);
    const [threadResult, requiredPolicies, prBuilds, branchBuilds] = await Promise.all([
      request(`${path}/threads`), readPolicies(request, project.id, prNumber),
      readBuilds(request, repositoryId, `refs/pull/${prNumber}/merge`, mergeSha),
      readBuilds(request, sourceRepositoryId, pr.sourceRefName, receipt.headSha),
    ]);
    const threads = normalizeThreads(list(threadResult.data));
    return {
      ...receipt, mergeStatus: text(pr.mergeStatus), targetSha: sha(pr.lastMergeTargetCommit?.commitId), mergeSha,
      autoCompleteSet: guid(pr.autoCompleteSetBy?.id),
      reviewers: (pr.reviewers ?? []).map((r) => ({ id: text(r.id), displayName: text(r.displayName),
        vote: Number.isInteger(r.vote) ? r.vote : null, isRequired: r.isRequired === true })),
      requiredPolicies, builds: [...prBuilds, ...branchBuilds].sort((a, b) => b.id - a.id),
      threads, unresolvedThreadCount: threads.filter((thread) => !RESOLVED.has(lower(thread.status))).length,
      fetchedAt: new Date().toISOString(),
    };
  });
}

export async function replyAndResolveAdoThread(input, options = {}) {
  const { prNumber, threadId, content, status = 'fixed' } = input;
  requirePrNumber(prNumber);
  const commitSha = sha(input.commitSha);
  const contentText = typeof content === 'string' ? content.trim() : '';
  const reply = `${contentText}\n\nFix commit: ${commitSha}`;
  if (!id(threadId) || !contentText || !commitSha || status !== 'fixed' || reply.length > MAX_COMMENT_LENGTH) {
    throw failure('INVALID_THREAD_RESOLUTION', 'Expected a thread ID, bounded comment, full fix commit SHA and fixed status.');
  }
  return withAdo(input, options, async (parts, request) => {
    const path = `${prPath(parts, prNumber)}/threads/${threadId}`;
    const { data: thread } = await request(path);
    const [parent] = actionableComments(thread);
    if (thread.id !== threadId || !parent) throw failure('THREAD_NOT_ACTIONABLE', 'Azure DevOps thread has no actionable comment.');
    const { data: comment } = await request(`${path}/comments`, {
      method: 'POST', body: { parentCommentId: parent.id, commentType: 1, content: reply },
    });
    if (!id(comment?.id)) throw badResponse('Azure DevOps did not confirm the reply; the thread was not resolved.');
    const { data: resolved } = await request(path, { method: 'PATCH', body: { status } });
    if (resolved?.id !== threadId || resolved.status !== status) throw badResponse('Azure DevOps did not confirm the thread status.');
    return { threadId, commentId: comment.id, status, commitSha };
  });
}

function checkAutoCompletePr(pr, prNumber, expected) {
  if (pr?.pullRequestId !== prNumber) throw badResponse('Azure DevOps returned a different PR.');
  if (sha(pr.lastMergeSourceCommit?.commitId) !== expected) throw failure('HEAD_MISMATCH', 'The PR source SHA does not match the reviewed SHA.');
  if (pr.status !== 'active') throw failure('PR_NOT_ACTIVE', 'The PR is not active.');
  if (pr.isDraft !== false) throw failure('PR_IS_DRAFT', 'The PR is a draft or its draft state is unknown.');
  if (pr.mergeStatus === 'conflicts') throw failure('PR_HAS_CONFLICTS', 'The PR has merge conflicts.');
  if (pr.mergeStatus !== 'succeeded') throw failure('PR_MERGE_NOT_READY', 'Azure DevOps has not computed a successful PR merge.');
}

export async function setAdoPrAutoComplete(input, options = {}) {
  const { prNumber, completionOptions = {} } = input;
  requirePrNumber(prNumber);
  const expected = sha(input.expectedHeadSha);
  if (!expected) throw failure('HEAD_MISMATCH', 'Expected the full reviewed PR source SHA.');
  const { mergeStrategy = 'squash', deleteSourceBranch = false, transitionWorkItems = false } = completionOptions ?? {};
  if (!MERGE_STRATEGIES.has(mergeStrategy) || typeof deleteSourceBranch !== 'boolean' || typeof transitionWorkItems !== 'boolean') {
    throw failure('INVALID_COMPLETION_OPTIONS', 'Expected a supported merge strategy and boolean completion options.');
  }
  return withAdo(input, options, async (parts, request) => {
    const path = prPath(parts, prNumber);
    checkAutoCompletePr((await request(path)).data, prNumber, expected);
    const { data: connection } = await request('connectionData', { organization: true, version: PREVIEW_VERSION });
    const authenticated = connection?.authenticatedUser?.id;
    const authorized = connection?.authorizedUser?.id;
    const identity = authenticated ?? authorized;
    if (!guid(identity) || (authenticated && authorized && lower(authenticated) !== lower(authorized))) {
      throw failure('ADO_IDENTITY_UNAVAILABLE', 'Azure DevOps did not confirm one authenticated identity.');
    }
    // This recheck is not a server-side compare-and-set. Do not treat arming Auto-Complete as a SHA-pinned merge.
    checkAutoCompletePr((await request(path)).data, prNumber, expected);
    const { data: pr } = await request(path, { method: 'PATCH', body: {
      autoCompleteSetBy: { id: identity },
      completionOptions: { mergeStrategy, deleteSourceBranch, transitionWorkItems, bypassPolicy: false },
    } });
    const receipt = prReceipt(parts, pr, prNumber);
    if (receipt.headSha !== expected) throw failure('HEAD_MISMATCH', 'PR SHA changed while arming Auto-Complete; inspect ADO before retrying.');
    if (lower(pr.autoCompleteSetBy?.id) !== lower(identity)) {
      throw failure('ADO_AUTOCOMPLETE_UNCONFIRMED', 'Azure DevOps did not confirm Auto-Complete for this identity.');
    }
    return { ...receipt, autoCompleteSet: true };
  });
}
