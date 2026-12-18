'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { createGitHubIssueReader, PREMERGE_REQUIRED_CHECKS } = require('../src/lib/githubIssueEvidence');
const { handleSuperMasterPullRequests } = require('../src/functions/superMaster');

const repo = 'example/repo';
const privateToken = 'test-premerge-credential';
const updatedAt = '2026-12-15T00:00:00.000Z';
const sha = (n) => n.toString(16).padStart(40, 'a');
const pr = (n, headSha = sha(n)) => ({
  number: n, title: `PR ${n}`, state: 'open', draft: n === 1,
  user: { login: 'author', email: 'not-part-of-snapshot' }, html_url: `https://github.com/${repo}/pull/${n}`,
  head: { sha: headSha, ref: `branch-${n}` }, base: { ref: 'main', repo: { full_name: 'Example/Repo' } },
  updated_at: updatedAt, body: 'not-part-of-snapshot',
});

function setEnv(t, values) {
  const before = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('pre-merge PR 404 is ambiguous without repository-scoped cloud read credentials', async (t) => {
  const binding = { prNumber: 1, headSha: sha(1) };
  for (const [label, configuredRepo, token, usesToken, reason] of [
    ['unconfigured repository', 'different/repo, example/another', privateToken, false, /404.*cloud read credentials.*may be private/],
    ['configured repository without token', repo, '', false, /404.*cloud read credentials.*may be private/],
    ['configured repository with token', 'Example/Repo', privateToken, true, /^PR was not found in the bound repository\.$/],
    ['repository later in the allowlist', 'different/repo, Example/Repo', privateToken, true, /^PR was not found in the bound repository\.$/],
  ]) {
    await t.test(label, async (t) => {
      setEnv(t, { HUB_GITHUB_PREMERGE_READ_REPO: configuredRepo, HUB_GITHUB_PREMERGE_READ_TOKEN: token });
      const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(options.headers.Authorization, usesToken ? `Bearer ${token}` : undefined);
        if (new URL(url).pathname.endsWith('/actions/workflows/ci.yml/runs')) return new Response(null, { status: 503 });
        assert.equal(url, `https://api.github.com/repos/${repo}/pulls/1`);
        return new Response(null, { status: 404 });
      });
      const result = await createGitHubIssueReader(repo).verifyPremerge(binding);
      assert.equal(fetch.mock.calls.filter(({ arguments: [url] }) => url.endsWith('/pulls/1')).length, 1);
      assert.equal(result.status, 'blocked');
      assert.match(result.reason, reason);
    });
  }
});

test('pre-merge parallel reads still require the bound suite, unchanged head and live base tip', async (t) => {
  const headSha = sha(2);
  for (const [scenario, reason] of [
    ['valid'], ['missing suite', /No GitHub CI workflow run is bound/],
    ['wrong check head', /exact head SHA/], ['advanced head', /PR changed/], ['draft', /PR changed/],
    ['wrong base ref', /base branch tip could not be verified/],
  ]) await t.test(scenario, async () => {
    const calls = [];
    const initialPr = Promise.withResolvers();
    const reader = createGitHubIssueReader(repo, { fetchImpl: (input) => {
      const { pathname, searchParams } = new URL(input);
      calls.push(pathname);
      if (pathname.endsWith('/pulls/2')) {
        const pull = pr(2);
        pull.base.sha = sha(3);
        if (calls.length === 1) return initialPr.promise.then(() => Response.json(pull));
        if (scenario === 'advanced head') pull.head.sha = sha(4);
        if (scenario === 'draft') pull.draft = true;
        return Response.json(pull);
      }
      if (pathname.endsWith('/actions/workflows/ci.yml/runs')) {
        assert.equal(searchParams.get('head_sha'), headSha);
        return Response.json({ total_count: 1, workflow_runs: [{
          id: 8, check_suite_id: scenario === 'missing suite' ? null : 9, path: '.github/workflows/ci.yml',
          event: 'pull_request', head_sha: headSha, status: 'completed', conclusion: 'success',
          pull_requests: [{ number: 2, head: { sha: headSha } }],
        }] });
      }
      if (pathname.endsWith('/check-suites/9/check-runs')) return Response.json({
        total_count: PREMERGE_REQUIRED_CHECKS.length,
        check_runs: PREMERGE_REQUIRED_CHECKS.map((name) => ({
          name, head_sha: scenario === 'wrong check head' ? sha(4) : headSha,
          status: 'completed', conclusion: 'success', app: { id: 15368 },
        })),
      });
      assert.ok(pathname.endsWith('/git/ref/heads/main'), pathname);
      return Response.json({
        ref: scenario === 'wrong base ref' ? 'refs/heads/release' : 'refs/heads/main',
        object: { type: 'commit', sha: sha(5) },
      });
    } });
    const pending = reader.verifyPremerge({ prNumber: 2, headSha });
    const workflowStartedBeforePrResponse = calls.some((path) => path.endsWith('/actions/workflows/ci.yml/runs'));
    initialPr.resolve();
    const result = await pending;
    if (reason) {
      assert.equal(result.status, 'blocked');
      assert.match(result.reason, reason);
    } else {
      assert.equal(workflowStartedBeforePrResponse, true);
      assert.equal(result.status, 'passed');
      assert.equal(result.base.sha, sha(5), 'Use the live tip, not the cached PR base SHA');
    }
  });
});

test('PR snapshot bounds pagination and head checks, deduplicates SHAs, and projects only snapshot fields', async (t) => {
  setEnv(t, {
    HUB_GITHUB_PREMERGE_READ_REPO: 'Example/Repo', HUB_GITHUB_PREMERGE_READ_TOKEN: privateToken,
  });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    calls.push(url);
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Authorization, `Bearer ${privateToken}`);
    assert.ok(options.signal instanceof AbortSignal);
    if (url.pathname === `/repos/${repo}/pulls`) {
      assert.equal(url.search, '?state=all&sort=updated&direction=desc&per_page=30');
      return Response.json(Array.from({ length: 30 }, (_, i) => pr(i + 1, i === 4 ? sha(1) : sha(i + 1))), {
        headers: { Link: '<https://github.example.invalid/next>; rel="next"' },
      });
    }
    const head_sha = url.pathname.split('/')[5];
    assert.equal(url.search, '?per_page=30&filter=latest');
    const runs = head_sha === sha(2) ? [{ status: 'queued' }]
      : head_sha === sha(3) ? [{ status: 'completed', conclusion: 'failure' }]
        : [{ status: 'completed', conclusion: 'success' }];
    return Response.json({
      total_count: head_sha === sha(4) ? 2 : runs.length,
      check_runs: runs.map((run) => ({ ...run, head_sha })),
    });
  });

  const snapshot = await createGitHubIssueReader(repo).listPullRequests({ state: 'all', limit: 500 });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.repo, repo);
  assert.equal(snapshot.truncated, true);
  assert.ok(Number.isFinite(Date.parse(snapshot.fetchedAt)));
  assert.equal(snapshot.prs.length, 30);
  assert.equal(calls.length, 15, 'one PR page and 14 unique SHAs among the first 15 PRs');
  assert.deepEqual(snapshot.prs[0], {
    number: 1, title: 'PR 1', state: 'open', isDraft: true, author: 'author',
    headRef: 'branch-1', baseRef: 'main', headSha: sha(1), updatedAt, url: `https://github.com/${repo}/pull/1`,
    ciStatus: 'passed', ciSummary: { total: 1, passed: 1, pending: 0, failed: 0, unknown: 0, truncated: false },
  });
  assert.deepEqual(snapshot.prs.slice(1, 5).map((item) => item.ciStatus), ['pending', 'failed', 'unknown', 'passed']);
  assert.equal(snapshot.prs[3].ciSummary.truncated, true);
  assert.equal(snapshot.prs[15].ciStatus, 'unknown');
  assert.equal(snapshot.prs[15].ciSummary, null);
});

test('PR snapshot distinguishes an empty list and unavailable GitHub data without leaking access details', async (t) => {
  setEnv(t, { HUB_GITHUB_PREMERGE_READ_REPO: 'different/repo', HUB_GITHUB_PREMERGE_READ_TOKEN: privateToken });
  const secretBody = { message: privateToken };
  for (const [status, headers, expected, message] of [
    [403, {}, 'auth_required', /host with GitHub read access/],
    [403, { 'x-ratelimit-remaining': '0' }, 'unavailable', /rate limited/],
    [429, {}, 'unavailable', /rate limited/],
    [404, {}, 'not_found', /not found or private/],
    [302, { Location: 'https://other.invalid/private' }, 'unavailable', /unavailable/],
  ]) {
    await t.test(`HTTP ${status} maps to ${expected}`, async (t) => {
      const fetch = t.mock.method(globalThis, 'fetch', async (_url, options) => {
        assert.equal(options.headers.Authorization, undefined);
        return Response.json(secretBody, { status, headers });
      });
      const result = await createGitHubIssueReader(repo).listPullRequests();
      assert.equal(fetch.mock.callCount(), 1);
      assert.equal(result.ok, false);
      assert.equal(result.status, expected);
      assert.match(result.error, message);
      assert.equal(Object.hasOwn(result, 'prs'), false);
      assert.doesNotMatch(JSON.stringify(result), /test-premerge-credential/);
    });
  }
  await t.test('a timed-out check request does not masquerade as an empty list or a green PR', async (t) => {
    t.mock.method(globalThis, 'fetch', async (url) => {
      if (url.includes('/pulls?')) return Response.json([pr(1)]);
      throw new DOMException(privateToken, 'TimeoutError');
    });
    const result = await createGitHubIssueReader(repo).listPullRequests();
    assert.equal(result.ok, false);
    assert.equal(result.status, 'unavailable');
    assert.match(result.error, /check runs/);
    assert.equal(Object.hasOwn(result, 'prs'), false);
    assert.doesNotMatch(JSON.stringify(result), /test-premerge-credential/);
  });
  await t.test('an actual empty GitHub page succeeds', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => Response.json([]));
    const result = await createGitHubIssueReader(repo).listPullRequests();
    assert.equal(result.ok, true);
    assert.deepEqual(result.prs, []);
    assert.equal(result.truncated, false);
  });
});

test('PR snapshot checks the source session, host and workspace ACL before contacting GitHub', async (t) => {
  setEnv(t, {
    HUB_SESSION_SECRET: 'super-master-snapshot-test-secret',
    HUB_HOST_TOKENS_JSON: JSON.stringify({ shared: 'host-token', restricted: 'different-host-token' }),
    HUB_MEMBERS_JSON: JSON.stringify([
      { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      { memberId: 'family', role: 'family', allowedHosts: ['*'] },
    ]),
  });
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  const workspace = (workspaceId, repo, remoteHost = 'github.com') => ({
    workspaceId, path: path.resolve('workspaces', workspaceId), git: { repo, remoteHost },
  });
  await store.saveAgentNode({ agentId: 'shared', allowedMembers: ['family'], hiddenWorkspaces: { family: ['hidden'] } });
  await store.upsertHost({ hostId: 'shared', workspaceTree: [
    workspace('visible', repo, 'ssh.github.com'), workspace('hidden', 'example/hidden'),
    workspace('non-github', 'example/mirror', 'gitlab.com'),
    { workspaceId: 'example/title-only', title: 'example/title-only', path: path.resolve('workspaces', 'title-only') },
  ] });
  await store.saveAgentNode({ agentId: 'restricted', allowedMembers: ['owner'] });
  await store.upsertHost({ hostId: 'restricted', workspaceTree: [workspace('restricted', 'example/restricted')] });
  for (const [sessionId, memberId, isSuperMaster] of [
    ['super-family', 'family', true], ['super-owner', 'owner', true], ['ordinary', 'family', false],
  ]) {
    await store.createSession({ sessionId, hostId: 'shared', memberId, isSuperMaster });
    await store.appendMessage(sessionId, { messageId: `source-${sessionId}`, role: 'user', content: 'List PRs' });
  }
  const call = (overrides = {}, headers = { authorization: 'Bearer host-token', 'x-hub-host-id': 'shared' }) => {
    const params = new URLSearchParams({
      repo, superMasterSessionId: 'super-family', sourceMessageId: 'source-super-family',
      limit: '1', includeChecks: 'false', ...overrides,
    });
    return handleSuperMasterPullRequests({ url: `http://localhost/api/super-master/pull-requests?${params}`, headers });
  };
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, `https://api.github.com/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=1`);
    return Response.json([pr(1)]);
  });
  assert.equal((await call({}, {})).status, 401);
  assert.equal((await call({}, { authorization: 'Bearer different-host-token', 'x-hub-host-id': 'restricted' })).jsonBody.code, 'HOST_MISMATCH');
  assert.equal((await call({ sourceMessageId: 'made-up' })).jsonBody.code, 'SUPER_MASTER_SOURCE_INVALID');
  assert.equal((await call({ superMasterSessionId: 'ordinary' })).jsonBody.code, 'NOT_SUPER_MASTER_SESSION');
  const cookie = `hub_session=${signSessionToken('family')}`;
  assert.equal((await call({ superMasterSessionId: 'super-owner' }, { cookie })).status, 403);
  for (const forbidden of ['example/hidden', 'example/restricted', 'example/not-registered', 'example/mirror', 'example/title-only']) {
    const denied = await call({ repo: forbidden, memberId: 'owner' });
    assert.equal(denied.status, 403);
    assert.equal(denied.jsonBody.status, 'forbidden');
  }
  assert.equal((await call({ repo: 'https://other.invalid/repository' })).status, 400);
  assert.equal(fetch.mock.callCount(), 0);

  const result = await call({ repo: 'Example/Repo' });
  assert.equal(result.status, 200);
  assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.equal(result.jsonBody.prs[0].ciStatus, 'unknown');
  assert.equal(result.jsonBody.prs[0].ciSummary, null);
  await store.upsertHost({ hostId: 'restricted', workspaceTree: [workspace('alternate', repo)] });
  await store.saveAgentNode({ agentId: 'shared', enabled: false });
  const ownerCaller = { cookie: `hub_session=${signSessionToken('owner')}` };
  const ownerScope = { superMasterSessionId: 'super-owner', sourceMessageId: 'source-super-owner' };
  const denied = await call(ownerScope, ownerCaller);
  assert.equal(denied.status, 403);
  assert.match(denied.jsonBody.error, /Super Master host/);
  await store.saveAgentNode({ agentId: 'shared', enabled: true });
  await store.saveAgentNode({ agentId: 'restricted', enabled: false });
  await store.upsertHost({ hostId: 'shared', workspaceTree: [] });
  assert.equal((await call(ownerScope, ownerCaller)).status, 403, 'disabled workspace host cannot authorize a PR read');
  assert.equal(fetch.mock.callCount(), 1);
});
