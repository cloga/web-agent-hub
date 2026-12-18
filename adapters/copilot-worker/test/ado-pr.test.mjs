import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAdoPr, parseAdoRepoParts, readAdoPrSnapshot, replyAndResolveAdoThread, setAdoPrAutoComplete, updateAdoPr,
} from '../../shared/adoPr.mjs';

const repo = 'dev.azure.com/fabrikam/o365%20core/example';
const projectId = 'a7573007-bbb3-4341-b726-0c4148a07853';
const repositoryId = '3411ebc1-d5aa-464f-9615-0b527bc66719';
const identityId = 'd6245f20-2af8-44f4-9451-8107cb2767db';
const headSha = 'a'.repeat(40);
const targetSha = 'b'.repeat(40);
const mergeSha = 'c'.repeat(40);
const prNumber = 22;
const prUrl = 'https://dev.azure.com/fabrikam/o365%20core/_git/example/pullrequest/22';
const sourceRefName = 'refs/heads/topic';
const targetRefName = 'refs/heads/main';
const repository = { id: repositoryId, project: { id: projectId } };
const pr = {
  pullRequestId: prNumber, status: 'active', isDraft: false, mergeStatus: 'succeeded',
  sourceRefName, targetRefName, repository, lastMergeSourceCommit: { commitId: headSha.toUpperCase() },
  lastMergeTargetCommit: { commitId: targetSha }, lastMergeCommit: { commitId: mergeSha },
  reviewers: [{ id: identityId, displayName: 'Reviewer', vote: 10, uniqueName: 'not-projected@example.test' }],
};
const reviewComment = {
  id: 1, content: 'Please fix', commentType: 'text', publishedDate: '2026-12-18T00:00:00Z',
  author: { id: identityId, displayName: 'Reviewer', uniqueName: 'not-projected@example.test' },
};

function harness(respond) {
  const calls = [];
  const options = {
    launch(args, options) {
      assert.deepEqual(args, ['account', 'get-access-token', '--resource', '499b84ac-1321-427f-aa17-267ca6975798',
        '--query', 'accessToken', '--output', 'tsv', '--only-show-errors']);
      assert.match(options.env.AZURE_CONFIG_DIR, /[\\/]azure-profiles[\\/]team$/);
      assert.equal(options.env.AZURE_LOGGING_ENABLE_LOG_FILE, 'false');
      return { completion: Promise.resolve({ code: 0, stdout: 'test-token\n' }), cancel() {} };
    },
    fetch: async (url, init) => {
      assert.equal(url.origin, 'https://dev.azure.com');
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, 'Bearer test-token');
      assert(init.signal instanceof AbortSignal);
      const call = { path: url.pathname, query: url.searchParams, method: init.method, body: init.body && JSON.parse(init.body) };
      calls.push(call);
      const value = await respond(call);
      return value instanceof Response ? value : Response.json(value);
    },
  };
  return { calls, options };
}
const request = { repo, prNumber, profileId: 'team' };

test('parses canonical and clone addresses without double encoding a project', () => {
  assert.deepEqual(parseAdoRepoParts('https://fabrikam.visualstudio.com/DefaultCollection/o365%20core/_git/example.git'), {
    org: 'fabrikam', project: 'o365 core', repo: 'example', canonicalRepo: repo,
    apiBaseUrl: 'https://dev.azure.com/fabrikam/o365%20core/_apis',
    webBaseUrl: 'https://dev.azure.com/fabrikam/o365%20core/_git/example',
  });
  assert.equal(parseAdoRepoParts('https://dev.azure.com/fabrikam/o365%2Fcore/_git/example'), null);
});

test('snapshot keeps reopened and pending threads actionable, and excludes stale builds and system/deleted threads', async () => {
  const { calls, options } = harness(({ path, query }) => {
    if (path.endsWith('/threads')) return { value: [
      { id: 6, status: 'active', isDeleted: true, comments: [reviewComment] },
      { id: 5, comments: [{ ...reviewComment, commentType: 'system' }] },
      { id: 4, status: 'active', comments: [{ ...reviewComment, isDeleted: true }] },
      { id: 3, status: 'fixed', comments: [reviewComment] },
      { id: 2, status: 'pending', comments: [reviewComment] },
      { id: 1, status: 'active', comments: [{ ...reviewComment, content: 'x'.repeat(9000) }],
        lastUpdatedDate: '2026-12-18T01:00:00Z', threadContext: { filePath: '/file.js',
          rightFileStart: { line: 12 }, rightFileEnd: { line: 13 } } },
    ] };
    if (path.endsWith('/evaluations')) {
      assert.equal(query.get('api-version'), '7.1-preview.1');
      assert.equal(query.get('artifactId'), `vstfs:///CodeReview/CodeReviewId/${projectId}/${prNumber}`);
      return { value: [
        { evaluationId: identityId, status: 'running', configuration: { id: 2, isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } },
        { evaluationId: identityId, status: 'approved', configuration: { id: 3, isBlocking: false } },
      ] };
    }
    if (path.endsWith('/builds')) {
      const sourceBranch = query.get('branchName');
      assert.equal(query.get('repositoryId'), repositoryId);
      const build = { id: 12, status: 'completed', result: 'succeeded', sourceBranch,
        repository: { id: repositoryId, type: 'TfsGit' }, definition: { id: 3, name: 'Build' } };
      return sourceBranch === sourceRefName
        ? { value: [{ ...build, id: 11, sourceVersion: targetSha }] }
        : query.has('continuationToken')
          ? { value: [{ ...build, sourceVersion: mergeSha }] }
          : Response.json({ value: [] }, { headers: { 'x-ms-continuationtoken': 'next' } });
    }
    return pr;
  });
  const snapshot = await readAdoPrSnapshot(request, options);
  assert.deepEqual(
    [snapshot.provider, snapshot.prUrl, snapshot.headSha, snapshot.targetSha, snapshot.mergeSha,
      snapshot.requiredPolicies.map((p) => p.status), snapshot.builds.map((b) => b.id)],
    ['ado', prUrl, headSha, targetSha, mergeSha, ['running'], [12]],
  );
  assert.equal(snapshot.reviewers[0].vote, 10);
  assert.equal(Object.hasOwn(snapshot.reviewers[0], 'uniqueName'), false);
  assert.equal(snapshot.unresolvedThreadCount, 2);
  assert.deepEqual(snapshot.threads.map((thread) => [thread.threadId, thread.status]), [[1, 'active'], [2, 'pending'], [3, 'fixed']]);
  const { filePath, lineStart, lineEnd, isHumanOrAgent, comments } = snapshot.threads[0];
  assert.deepEqual([filePath, lineStart, lineEnd, isHumanOrAgent], ['/file.js', 12, 13, true]);
  assert.equal(comments[0].authorId, identityId);
  assert.equal(comments[0].content.length, 4000);
  const buildQueries = calls.filter(({ path }) => path.endsWith('/builds')).map(({ query }) => query);
  assert.equal(buildQueries.length, 3);
  assert(buildQueries.every((query) => query.get('repositoryType') === 'TfsGit'
    && query.get('queryOrder') === 'queueTimeDescending'));
});

test('snapshot rejects cross-repo and unbound build rows even when the ref and SHA match', async () => {
  const fork = { id: '43915cec-b3ec-46c9-a0af-967d0faa0792', project: { id: projectId } };
  const { calls, options } = harness(({ path, query }) => {
    if (path.endsWith('/threads') || path.endsWith('/evaluations')) return { value: [] };
    if (!path.endsWith('/builds')) return { ...pr, forkSource: { repository: fork } };
    const sourceBranch = query.get('branchName');
    const isSourceRef = sourceBranch === sourceRefName;
    const expectedRepo = isSourceRef ? fork.id : repositoryId;
    const otherRepo = isSourceRef ? repositoryId : fork.id;
    const build = { status: 'completed', result: 'succeeded', sourceBranch, sourceVersion: isSourceRef ? headSha : mergeSha };
    const n = isSourceRef ? 100 : 200;
    return { value: [
      { ...build, id: n + 5, repository: { id: expectedRepo, type: 'GitHub' } },
      { ...build, id: n + 4, repository: { id: otherRepo, type: 'TfsGit' } },
      { ...build, id: n + 3 },
      { ...build, id: n + 2, repository: { id: expectedRepo }, deleted: true },
      { ...build, id: n + 1, repository: { id: expectedRepo.toUpperCase(), type: 'TfsGit' } },
    ] };
  });
  const snapshot = await readAdoPrSnapshot(request, options);
  const buildQueries = calls.filter(({ path }) => path.endsWith('/builds')).map(({ query }) =>
    [query.get('branchName'), query.get('repositoryId')]);
  assert.deepEqual(buildQueries.sort(), [[sourceRefName, fork.id], [`refs/pull/${prNumber}/merge`, repositoryId]]);
  assert.deepEqual(snapshot.builds.map(({ id }) => id), [201, 101]);
});

test('creation reuses an active same-branch PR and metadata edits cannot include completion fields', async () => {
  let list = [];
  const { calls, options } = harness(({ path, query, method, body }) => {
    if (method === 'PATCH') {
      assert.deepEqual(body, { title: 'Updated' });
      return pr;
    }
    if (method === 'POST') {
      assert.deepEqual(body, { sourceRefName, targetRefName, title: 'Title', description: '', isDraft: true });
      list = [{ ...pr, isDraft: true }];
      return list[0];
    }
    if (path.endsWith('/pullrequests')) {
      assert.equal(query.get('searchCriteria.sourceRepositoryId'), repositoryId);
      assert.equal(query.get('searchCriteria.targetRefName'), targetRefName);
      return { value: list };
    }
    return repository;
  });
  const create = { repo, sourceRefName, targetRefName, title: 'Title', isDraft: true, profileId: 'team' };
  assert.deepEqual(await createAdoPr(create, options), {
    provider: 'ado', repo, prNumber, prUrl, headSha, targetRef: targetRefName, status: 'active', isDraft: true,
  });
  assert.equal((await createAdoPr(create, options)).prNumber, prNumber);
  assert.equal(calls.filter(({ method }) => method === 'POST').length, 1);
  await updateAdoPr({ ...request, title: 'Updated', status: 'completed' }, options);
});

test('reply is posted to the original comment with the fix SHA before marking the thread fixed', async () => {
  const { calls, options } = harness(({ method, body }) => {
    if (method === 'GET') return { id: 7, comments: [reviewComment] };
    if (method === 'POST') {
      assert.deepEqual(body, { parentCommentId: 1, commentType: 1, content: `Fixed.\n\nFix commit: ${headSha}` });
      return { id: 2 };
    }
    assert.deepEqual(body, { status: 'fixed' });
    return { id: 7, status: 'fixed' };
  });
  const reply = { ...request, threadId: 7, content: 'Fixed.', commitSha: headSha };
  await assert.rejects(replyAndResolveAdoThread({ ...reply, status: 'closed' }, options), { code: 'INVALID_THREAD_RESOLUTION' });
  await assert.rejects(replyAndResolveAdoThread({ ...reply, content: ' ' }, options), { code: 'INVALID_THREAD_RESOLUTION' });
  assert.deepEqual(calls, []);
  await replyAndResolveAdoThread(reply, options);
  assert.deepEqual(calls.map(({ method }) => method), ['GET', 'POST', 'PATCH']);
  const failed = harness(({ method }) => method === 'POST'
    ? new Response('denied', { status: 403 }) : { id: 7, comments: [reviewComment] });
  await assert.rejects(replyAndResolveAdoThread(reply, failed.options), { code: 'ADO_HTTP_ERROR' });
  assert.deepEqual(failed.calls.map(({ method }) => method), ['GET', 'POST']);
});

test('Auto-Complete fails closed before mutation and never accepts policy-bypass fields', async () => {
  for (const [changes, code] of [
    [{ lastMergeSourceCommit: { commitId: mergeSha } }, 'HEAD_MISMATCH'],
    [{ status: 'completed' }, 'PR_NOT_ACTIVE'],
    [{ isDraft: true }, 'PR_IS_DRAFT'],
    [{ mergeStatus: 'conflicts' }, 'PR_HAS_CONFLICTS'],
    [{ mergeStatus: 'queued' }, 'PR_MERGE_NOT_READY'],
  ]) {
    const { calls, options } = harness(() => ({ ...pr, ...changes }));
    await assert.rejects(setAdoPrAutoComplete({ ...request, expectedHeadSha: headSha }, options), { code });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'GET');
  }
  let changed = false;
  const race = harness(({ path }) => {
    if (path.endsWith('/connectionData')) {
      changed = true;
      return { authenticatedUser: { id: identityId } };
    }
    return changed ? { ...pr, lastMergeSourceCommit: { commitId: mergeSha } } : pr;
  });
  await assert.rejects(setAdoPrAutoComplete({ ...request, expectedHeadSha: headSha }, race.options), { code: 'HEAD_MISMATCH' });
  assert(race.calls.every(({ method }) => method === 'GET'));

  const { calls, options } = harness(({ path, method, body }) => {
    if (path.endsWith('/connectionData')) return { authorizedUser: { id: identityId } };
    if (method === 'PATCH') {
      assert.deepEqual(body, {
        autoCompleteSetBy: { id: identityId },
        completionOptions: { mergeStrategy: 'squash', deleteSourceBranch: false, transitionWorkItems: true, bypassPolicy: false },
      });
      return { ...pr, autoCompleteSetBy: body.autoCompleteSetBy };
    }
    return pr;
  });
  await setAdoPrAutoComplete({ ...request, expectedHeadSha: headSha.toUpperCase(), completionOptions: {
    bypassPolicy: true, bypassReason: 'ignored', transitionWorkItems: true, autoCompleteIgnoreConfigIds: [1],
  } }, options);
  assert.equal(calls.at(-1).method, 'PATCH');
});

test('abort and invalid provider responses do not leak credentials or look like an empty snapshot', async () => {
  const { calls, options } = harness(({ path }) => path.endsWith('/threads')
    ? new Response('untrusted response including test-token', { status: 403 }) : pr);
  await assert.rejects(readAdoPrSnapshot({ ...request, signal: AbortSignal.abort() }, options), { code: 'ABORTED' });
  assert.equal(calls.length, 0);
  await assert.rejects(readAdoPrSnapshot(request, options), (err) =>
    err.code === 'ADO_HTTP_ERROR' && err.status === 403 && !err.message.includes('test-token'));
});
