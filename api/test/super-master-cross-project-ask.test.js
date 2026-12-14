'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const dispatchedEnvelopes = [];
let failAskDelivery = false;
let onAskDelivery;
const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === '@azure/functions') {
    return { app: { http() {}, timer() {}, hook: {} } };
  }
  const mod = origLoad.apply(this, arguments);
  if (request === '../lib/webPubSub' && mod && typeof mod === 'object') {
    return {
      ...mod,
      sendToGroup: async ({ group, message }) => {
        dispatchedEnvelopes.push({ group, message });
        if (failAskDelivery && message.type === 'super_master.ask') return { sent: false, error: 'Synthetic dispatch failure' };
        if (message.type === 'super_master.ask' && onAskDelivery) await onAskDelivery(message.payload);
        return { sent: true };
      },
    };
  }
  return mod;
};

process.env.HUB_SESSION_SECRET = process.env.HUB_SESSION_SECRET || 'test-secret-cross-project-ask';
process.env.HUB_STORAGE_MODE = 'memory';
process.env.HUB_MEMBERS_JSON = JSON.stringify([
  { memberId: 'owner', displayName: 'Owner', role: 'owner', pin: '1111', workspaceKey: 'owner' },
  { memberId: 'kid', displayName: 'Kid', role: 'family', pin: '2222', workspaceKey: 'kid' },
]);

const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { getStore, resetStoreForTest } = require('../src/lib/store');
const {
  validateSuperMasterAskPayload,
  buildSuperMasterAskPrompt,
  summarizeMcpHealth,
} = require('../src/lib/superMaster');
const { handleSuperMasterAsk, handleSuperMasterRunReply, handleSuperMasterRunScope } = require('../src/functions/superMaster');

function makeReq({ method = 'POST', url = 'http://localhost/api/super-master/ask', headers = {}, body = null } = {}) {
  const headerMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    method,
    url,
    headers: { get: (k) => headerMap.get(String(k || '').toLowerCase()) || null },
    async json() { return body; },
  };
}

function memberCookie(memberId) {
  return buildSessionCookie(signSessionToken(memberId), { secure: false }).split(';')[0];
}

test('validateSuperMasterAskPayload validates projectRepo and workspaceId and annotates prompt', () => {
  const validFull = validateSuperMasterAskPayload({
    targets: ['host-a'],
    question: 'Check latest commit',
    requiredMcp: 'github-mcp-server',
    projectRepo: 'https://github.com/private-org/secret-app.git',
    workspaceId: 'ws-secret-app',
  });
  assert.equal(validFull.ok, true);
  assert.equal(validFull.projectRepo, 'private-org/secret-app');
  assert.equal(validFull.workspaceId, 'ws-secret-app');

  const validPlain = validateSuperMasterAskPayload({
    targets: ['host-a'],
    question: 'Check README',
    projectRepo: 'secret-app',
  });
  assert.equal(validPlain.ok, true);
  assert.equal(validPlain.projectRepo, 'secret-app');
  assert.equal(validPlain.workspaceId, '');

  const prompt = buildSuperMasterAskPrompt(validFull);
  assert.match(prompt, /目标项目仓库：private-org\/secret-app/);
  assert.match(prompt, /要求核验的能力\/MCP：github-mcp-server/);

  const badTraversal = validateSuperMasterAskPayload({
    targets: ['host-a'],
    question: 'Check',
    projectRepo: '../escape/repo',
  });
  assert.equal(badTraversal.ok, false);
  assert.equal(badTraversal.code, 'INVALID_PROJECT_REPO');

  const badTooLong = validateSuperMasterAskPayload({
    targets: ['host-a'],
    question: 'Check',
    projectRepo: `${'a'.repeat(70)}/${'b'.repeat(70)}`,
  });
  assert.equal(badTooLong.ok, false);
  assert.equal(badTooLong.code, 'INVALID_PROJECT_REPO');

  const badWs = validateSuperMasterAskPayload({
    targets: ['host-a'],
    question: 'Check',
    workspaceId: 'x'.repeat(129),
  });
  assert.equal(badWs.ok, false);
  assert.equal(badWs.code, 'INVALID_WORKSPACE_ID');
});

test('summarizeMcpHealth allows built-in github-mcp-server only on readonly-ready copilot-cli nodes and fails closed otherwise', () => {
  const readyCopilot = {
    adapterType: 'copilot-cli',
    online: true,
    controlPlane: { sdkAvailable: true, readonlyCapable: true },
  };
  assert.deepEqual(
    summarizeMcpHealth([], 'github-mcp-server', readyCopilot),
    { ok: true, status: 'builtin', server: null },
  );

  // Explicit disabled / auth_required / error must still fail closed
  for (const status of ['disabled', 'auth_required', 'error']) {
    const res = summarizeMcpHealth(
      [{ serverId: 'github-mcp-server', displayName: 'GitHub MCP', status }],
      'github-mcp-server',
      readyCopilot,
    );
    assert.equal(res.ok, false);
    assert.equal(res.status, status);
  }

  // Non-copilot-cli (DSH) without configured entry fails closed
  const dshNode = {
    adapterType: 'dsh',
    online: true,
    controlPlane: { scopedTools: true, readonlyCapable: true },
  };
  const dshRes = summarizeMcpHealth([], 'github-mcp-server', dshNode);
  assert.equal(dshRes.ok, false);
  assert.equal(dshRes.status, 'not_configured');

  // copilot-cli without SDK / readonly fails closed
  const noSdkCopilot = {
    adapterType: 'copilot-cli',
    online: true,
    controlPlane: { sdkAvailable: false, readonlyCapable: false },
  };
  assert.equal(summarizeMcpHealth([], 'github-mcp-server', noSdkCopilot).ok, false);

  // Non-builtin MCP still requires explicit heartbeat entry
  assert.equal(summarizeMcpHealth([], 'workiq', readyCopilot).ok, false);
  // Missing node context remains fail-closed
  assert.equal(summarizeMcpHealth([], 'github-mcp-server').ok, false);
});

test('handleSuperMasterAsk routes projectRepo/workspaceId, allows built-in github-mcp-server, and fails closed on mismatch or hidden ACL', async () => {
  dispatchedEnvelopes.length = 0;
  resetStoreForTest();
  const store = getStore();
  const nowIso = new Date().toISOString();

  await store.saveAgentNode({
    agentId: 'host-copilot-match',
    displayName: 'Copilot Match',
    adapterType: 'copilot-cli',
    allowedMembers: ['*'],
    hiddenWorkspaces: { kid: ['ws-secret'] },
  });

  await store.upsertHost({
    hostId: 'host-copilot-match',
    displayName: 'Copilot Match',
    adapterType: 'copilot-cli',
    lastSeenAt: nowIso,
    controlPlane: { sdkAvailable: true, readonlyCapable: true },
    mcpServers: [],
    workspaceTree: [
      {
        workspaceId: 'ws-secret',
        title: 'secret-app',
        path: '/repos/private-org/secret-app',
        git: { repo: 'private-org/secret-app' },
      },
    ],
  });

  await store.saveAgentNode({
    agentId: 'host-copilot-nomatch',
    displayName: 'Copilot NoMatch',
    adapterType: 'copilot-cli',
    allowedMembers: ['*'],
  });
  await store.upsertHost({
    hostId: 'host-copilot-nomatch',
    displayName: 'Copilot NoMatch',
    adapterType: 'copilot-cli',
    lastSeenAt: nowIso,
    controlPlane: { sdkAvailable: true, readonlyCapable: true },
    mcpServers: [],
    workspaceTree: [
      {
        workspaceId: 'ws-other',
        title: 'other-repo',
        path: '/repos/other-org/other-repo',
        git: { repo: 'other-org/other-repo' },
      },
    ],
  });

  await store.saveAgentNode({
    agentId: 'host-copilot-ambig',
    displayName: 'Copilot Ambiguous',
    adapterType: 'copilot-cli',
    allowedMembers: ['*'],
  });
  await store.upsertHost({
    hostId: 'host-copilot-ambig',
    displayName: 'Copilot Ambiguous',
    adapterType: 'copilot-cli',
    lastSeenAt: nowIso,
    askWorkspaceScope: 1,
    controlPlane: { sdkAvailable: true, readonlyCapable: true },
    mcpServers: [],
    workspaceTree: [
      {
        workspaceId: 'ws-a',
        title: 'secret-app-a',
        path: '/repos/private-org/secret-app-a',
        git: { repo: 'private-org/secret-app' },
      },
      {
        workspaceId: 'ws-b',
        title: 'secret-app-b',
        path: '/repos/private-org/secret-app-b',
        git: { repo: 'private-org/secret-app' },
      },
    ],
  });

  await store.saveAgentNode({
    agentId: 'host-dsh-nobuiltin',
    displayName: 'DSH Node',
    adapterType: 'dsh',
    allowedMembers: ['*'],
  });
  await store.upsertHost({
    hostId: 'host-dsh-nobuiltin',
    displayName: 'DSH Node',
    adapterType: 'dsh',
    lastSeenAt: nowIso,
    controlPlane: { scopedTools: true, readonlyCapable: true },
    mcpServers: [],
    workspaceTree: [
      {
        workspaceId: 'ws-dsh-secret',
        title: 'secret-app',
        path: '/repos/private-org/secret-app',
        git: { repo: 'private-org/secret-app' },
      },
    ],
  });

  const ownerSm = await store.createSession({
    memberId: 'owner',
    hostId: 'host-copilot-match',
    title: 'Super Master',
    isSuperMaster: true,
  });
  const ownerSrc = await store.appendMessage(ownerSm.sessionId, {
    role: 'user',
    senderType: 'member',
    content: 'Inspect private-org/secret-app',
  });
  const ownerCookie = memberCookie('owner');

  // Async ask: host-copilot-match succeeds dispatch (pending), host-copilot-nomatch & host-copilot-ambig fail closed, host-dsh-nobuiltin is mcp_unavailable
  const res = await handleSuperMasterAsk(makeReq({
    headers: { cookie: ownerCookie },
    body: {
      superMasterSessionId: ownerSm.sessionId,
      sourceMessageId: ownerSrc.messageId,
      targets: ['host-copilot-match', 'host-copilot-nomatch', 'host-copilot-ambig', 'host-dsh-nobuiltin'],
      question: 'List recent PRs and inspect config',
      requiredMcp: 'github-mcp-server',
      projectRepo: 'private-org/secret-app',
      async: true,
      overallTimeoutMs: 10000,
    },
  }), { log() {}, warn() {}, error() {} });

  assert.equal(res.status, 200);
  const byHost = new Map(res.jsonBody.run.results.map((r) => [r.hostId, r]));
  assert.equal(byHost.get('host-copilot-match').status, 'pending');
  assert.equal(byHost.get('host-copilot-nomatch').status, 'failed');
  assert.match(byHost.get('host-copilot-nomatch').error, /未找到匹配项目仓库/);
  assert.equal(byHost.get('host-copilot-ambig').status, 'failed');
  assert.match(byHost.get('host-copilot-ambig').error, /存在多个匹配项目仓库/);
  assert.equal(byHost.get('host-dsh-nobuiltin').status, 'mcp_unavailable');

  // Verify exact dispatched SUPER_MASTER_ASK envelope payload
  assert.equal(dispatchedEnvelopes.length, 1);
  assert.equal(dispatchedEnvelopes[0].message.payload.workspaceId, 'ws-secret');
  assert.equal(dispatchedEnvelopes[0].message.payload.workspacePath, '/repos/private-org/secret-app');
  assert.equal(dispatchedEnvelopes[0].message.payload.projectRepo, 'private-org/secret-app');
  assert.equal(dispatchedEnvelopes[0].message.payload.requiredMcp, 'github-mcp-server');

  // Disambiguate host-copilot-ambig with explicit workspaceId
  dispatchedEnvelopes.length = 0;
  const disambigRes = await handleSuperMasterAsk(makeReq({
    headers: { cookie: ownerCookie },
    body: {
      superMasterSessionId: ownerSm.sessionId,
      sourceMessageId: ownerSrc.messageId,
      targets: ['host-copilot-ambig'],
      question: 'Inspect workspace B',
      projectRepo: 'private-org/secret-app',
      workspaceId: 'ws-b',
      async: true,
      overallTimeoutMs: 10000,
    },
  }), { log() {}, warn() {}, error() {} });
  assert.equal(disambigRes.status, 200);
  assert.equal(disambigRes.jsonBody.run.results[0].status, 'pending');
  assert.equal(dispatchedEnvelopes.length, 1);
  assert.equal(dispatchedEnvelopes[0].message.payload.workspaceScopes[0].workspaceId, 'ws-b');
  assert.deepEqual(dispatchedEnvelopes[0].message.payload.workspaceScopes[0].paths, ['.']);
  assert.equal(dispatchedEnvelopes[0].message.payload.workspacePath, undefined);

  // Non-owner ACL: kid has ws-secret in hiddenWorkspaces -> fail closed
  dispatchedEnvelopes.length = 0;
  const kidSm = await store.createSession({
    memberId: 'kid',
    hostId: 'host-copilot-match',
    title: 'Kid Super Master',
    isSuperMaster: true,
  });
  const kidSrc = await store.appendMessage(kidSm.sessionId, {
    role: 'user',
    senderType: 'member',
    content: 'Inspect hidden workspace',
  });
  const kidCookie = memberCookie('kid');
  const aclRes = await handleSuperMasterAsk(makeReq({
    headers: { cookie: kidCookie },
    body: {
      superMasterSessionId: kidSm.sessionId,
      sourceMessageId: kidSrc.messageId,
      targets: ['host-copilot-match'],
      question: 'Inspect hidden repo',
      projectRepo: 'private-org/secret-app',
      workspaceId: 'ws-secret',
      async: true,
      overallTimeoutMs: 10000,
    },
  }), { log() {}, warn() {}, error() {} });
  assert.equal(aclRes.status, 200);
  assert.equal(aclRes.jsonBody.run.results[0].status, 'failed');
  assert.match(aclRes.jsonBody.run.results[0].error, /未找到|无权访问/);
  assert.equal(dispatchedEnvelopes.filter((e) => e.message.type === 'super_master.ask').length, 0);
});

test('automatic multi-repository dispatch sends isolated prompts and rejects revoked replies', async (t) => {
  const previous = process.env.HUB_HOST_TOKENS_JSON;
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'host-a': 'synthetic-ask-token' });
  t.after(() => {
    if (previous === undefined) delete process.env.HUB_HOST_TOKENS_JSON;
    else process.env.HUB_HOST_TOKENS_JSON = previous;
  });
  dispatchedEnvelopes.length = 0;
  resetStoreForTest();
  const store = getStore();
  const node = { agentId: 'host-a', adapterType: 'dsh', allowedMembers: ['*'], hiddenWorkspaces: { kid: ['hidden'] } };
  await store.saveAgentNode(node);
  await store.upsertHost({
    hostId: 'host-a', adapterType: 'dsh', askWorkspaceScope: 1, controlPlane: { scopedTools: true, readonlyCapable: true },
    workspaceTree: ['first', 'second', 'hidden'].map((repo) => ({
      workspaceId: repo, path: `/synthetic/${repo}`, git: { repo: `org/${repo}` },
    })),
  });
  const session = await store.createSession({ memberId: 'kid', hostId: 'host-a', isSuperMaster: true });
  const source = await store.appendMessage(session.sessionId, { role: 'user', senderType: 'member', content: 'Compare.' });
  const query = (repo) => ({ projectRepo: `org/${repo}`, question: `Read ${repo} evidence only`, paths: ['src'] });
  const ask = (workspaceQueries, async = true) => handleSuperMasterAsk(makeReq({
    headers: { cookie: memberCookie('kid') },
    body: {
      superMasterSessionId: session.sessionId, sourceMessageId: source.messageId,
      question: 'Compare.', workspaceQueries, async, overallTimeoutMs: 20000,
    },
  }), { log() {}, warn() {}, error() {} });
  assert.equal((await ask([query('first'), query('hidden')])).jsonBody.code, 'ASK_WORKSPACE_UNAVAILABLE');
  assert.equal(dispatchedEnvelopes.length, 0);
  failAskDelivery = true;
  try {
    const failed = await ask([query('first')], false);
    assert.equal(failed.status, 200);
    assert.equal(failed.jsonBody.ok, false);
    assert.equal(failed.jsonBody.run.results[0].status, 'failed');
  } finally {
    failAskDelivery = false;
    dispatchedEnvelopes.length = 0;
  }
  const dispatched = await ask([query('first'), query('second')]);
  assert.equal(dispatched.status, 200);
  assert.equal(dispatched.jsonBody.pending, true);
  const [delivery] = dispatchedEnvelopes;
  const scopes = delivery.message.payload.workspaceScopes;
  assert.deepEqual(scopes.map((s) => s.workspaceId), ['first', 'second']);
  assert.doesNotMatch(scopes[0].prompt, /second/);
  assert.doesNotMatch(scopes[1].prompt, /first/);
  assert.doesNotMatch(JSON.stringify(delivery), /\/synthetic\/|org\/hidden/);

  const hostRequest = (body) => ({
    ...makeReq({ headers: { authorization: 'Bearer synthetic-ask-token', 'x-hub-host-id': 'host-a' }, body }),
    params: { runId: dispatched.jsonBody.runId },
  });
  assert.equal((await handleSuperMasterRunScope(hostRequest())).status, 200);
  const successful = await ask([query('second')]);
  const successRequest = { ...hostRequest({ status: 'ok', answer: 'synthetic approved evidence' }), params: { runId: successful.jsonBody.runId } };
  assert.equal((await handleSuperMasterRunReply(successRequest)).jsonBody.status, 'ok');
  const storedCard = await store.getMessage(session.sessionId, `smrun_${successful.jsonBody.runId}`);
  assert.equal(storedCard.superMasterRun.results[0].answer, '');
  assert.deepEqual(storedCard.superMasterRun.results[0].sources, []);
  assert.doesNotMatch(JSON.stringify(dispatchedEnvelopes), /synthetic approved evidence/);

  const unsuccessful = await ask([query('second')]);
  const failureRequest = {
    ...hostRequest({ status: 'failed', answer: 'synthetic partial answer', sources: ['synthetic source'], error: 'synthetic sensitive error' }),
    params: { runId: unsuccessful.jsonBody.runId },
  };
  assert.equal((await handleSuperMasterRunReply(failureRequest)).jsonBody.status, 'failed');
  const failedRun = await store.getSuperMasterRun(unsuccessful.jsonBody.runId);
  assert.equal(failedRun.results[0].answer, '');
  assert.deepEqual(failedRun.results[0].sources, []);
  assert.doesNotMatch(JSON.stringify(dispatchedEnvelopes), /synthetic partial answer|synthetic sensitive error/);
  const mutate = store.mutateSuperMasterRun.bind(store);
  let revoked = false;
  t.mock.method(store, 'mutateSuperMasterRun', (runId, mutator, options) => mutate(runId, async (current) => {
    const next = await mutator(current);
    if (!revoked && next?.results.some((r) => r.status === 'pending' && r.pendingReply?.promote)) {
      revoked = true;
      await store.saveAgentNode({ ...node, hiddenWorkspaces: { kid: ['first', 'hidden'] } });
    }
    return next;
  }, options));
  const reply = await handleSuperMasterRunReply(hostRequest({ status: 'ok', answer: 'synthetic private answer' }));
  assert.equal(revoked, true);
  assert.equal(reply.jsonBody.status, 'failed');
  assert.equal((await handleSuperMasterRunScope(hostRequest())).status, 403);
  const run = await store.getSuperMasterRun(dispatched.jsonBody.runId);
  assert.equal(run.results[0].status, 'failed');
  assert.equal(run.results[0].answer, '');
  assert.doesNotMatch(JSON.stringify(dispatchedEnvelopes), /synthetic private answer/);
  t.mock.restoreAll();

  let replied = false;
  t.mock.method(store, 'mutateSuperMasterRun', (runId, mutator, options) => {
    if (!replied) return mutate(runId, mutator, options);
    return store.saveAgentNode({ ...node, hiddenWorkspaces: { kid: ['second', 'hidden'] } })
      .then(() => { throw new Error('Synthetic finalization write failure'); });
  });
  onAskDelivery = async ({ runId }) => {
    const request = {
      ...hostRequest({ status: 'ok', answer: 'synthetic synchronous evidence' }),
      params: { runId },
    };
    assert.equal((await handleSuperMasterRunReply(request)).jsonBody.status, 'ok');
    replied = true;
  };
  try {
    const failedPersistence = await ask([query('second')], false);
    assert.equal(failedPersistence.status, 503);
    assert.equal(failedPersistence.jsonBody.code, 'RUN_PERSIST_FAILED');
    assert.equal(failedPersistence.jsonBody.run.results[0].answer, '');
    assert.doesNotMatch(JSON.stringify(failedPersistence), /synthetic synchronous evidence/);
  } finally {
    onAskDelivery = undefined;
  }
});
