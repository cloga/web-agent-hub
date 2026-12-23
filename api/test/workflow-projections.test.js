'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const load = Module._load;
const routes = new Map();
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http(routeName, route) { routes.set(routeName, route); } } };
  return load.apply(this, arguments);
};
const {
  handleListProjectWorkflows,
  handleUpsertProjectWorkflow,
  handleResumeProjectWorkflow,
} = require('../src/functions/projects');
const { handlePubsubCommand } = require('../src/functions/pubsub');
Module._load = load;

const { EVENT_TYPES } = require('../src/lib/protocol');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, sha256Hex, signSessionToken } = require('../src/lib/auth');
const { applyProjectInput } = require('../src/lib/projects');
const {
  WORKFLOW_STATUSES,
  WORKFLOW_PHASE_STATUSES,
  WORKFLOW_LIMIT_KEYS,
  suggestNextLimitValue,
  validateLimitsOverride,
  normalizeWorkflowProjection,
  workflowPartition,
  listProjectWorkflowRuns,
  getProjectWorkflowRun,
  upsertProjectWorkflowRun,
} = require('../src/lib/workflowProjections');

const PROJECT_ID = 'proj_wf-test';

function setupEnv(t) {
  const prev = {
    HUB_SESSION_SECRET: process.env.HUB_SESSION_SECRET,
    HUB_MEMBERS_JSON: process.env.HUB_MEMBERS_JSON,
    HUB_HOST_TOKENS_JSON: process.env.HUB_HOST_TOKENS_JSON,
    WEB_PUBSUB_CONNECTION_STRING: process.env.WEB_PUBSUB_CONNECTION_STRING,
  };
  const originalFetch = globalThis.fetch;
  process.env.HUB_SESSION_SECRET = 'workflow-test-secret-0123456789abcdef';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner', allowedHosts: ['*'], workspaceKey: 'owner' },
    { memberId: 'family', role: 'family', allowedHosts: ['pc-1'], workspaceKey: 'family' },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'pc-1': 'host-secret-1' });
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=dummy-test-key;Version=1.0;';

  const pubsubCalls = [];
  globalThis.fetch = async (url, options = {}) => {
    pubsubCalls.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: true, status: 202 };
  };

  t.after(() => {
    globalThis.fetch = originalFetch;
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const store = new MemoryStore();
  resetStoreForTest(store);
  return { store, pubsubCalls };
}

async function seedProject(store, ownerMemberId = 'owner', projectId = PROJECT_ID) {
  const project = applyProjectInput(
    { name: 'Workflow Project', slug: 'workflow-project', primaryRepo: 'acme/workflow' },
    { ownerMemberId, projectId, nowMs: Date.parse('2026-12-20T00:00:00Z') },
  );
  await store.saveProject(ownerMemberId, project, { expected: null });
  return project;
}

function memberRequest({ params = {}, body = undefined, memberId = 'owner' } = {}) {
  const headers = new Map();
  if (memberId) {
    const token = signSessionToken(memberId, process.env);
    headers.set('cookie', buildSessionCookie(token).split(';')[0]);
  }
  return {
    params,
    headers,
    json: async () => body,
  };
}

function hostRequest({ params = {}, body = undefined, hostId = 'pc-1', token = 'host-secret-1' } = {}) {
  const headers = new Map([
    ['x-hub-host-id', hostId],
    ['x-hub-host-token', token],
  ]);
  return {
    params,
    headers,
    json: async () => body,
  };
}

test('protocol exports workflow event types and routes are registered', () => {
  assert.equal(EVENT_TYPES.WORKFLOW_RUN_UPDATE, 'workflow.run.update');
  assert.equal(EVENT_TYPES.WORKFLOW_RESUME, 'workflow.resume');
  assert.equal(routes.get('projectWorkflows')?.route, 'projects/{projectId}/workflows');
  assert.equal(routes.get('projectWorkflowRun')?.route, 'projects/{projectId}/workflows/{runId}');
  assert.equal(routes.get('projectWorkflowResume')?.route, 'projects/{projectId}/workflows/{runId}/resume');
});

test('suggestNextLimitValue and validateLimitsOverride enforce types and bounds', () => {
  assert.deepEqual(WORKFLOW_STATUSES, ['running', 'limit_reached', 'resuming', 'completed', 'failed', 'cancelled']);
  assert.deepEqual(WORKFLOW_PHASE_STATUSES, ['pending', 'active', 'completed', 'paused', 'failed']);
  assert.deepEqual(WORKFLOW_LIMIT_KEYS, ['maxConcurrentSubagents', 'maxTotalSubagents', 'timeoutSeconds', 'maxAiCredits']);

  assert.equal(suggestNextLimitValue('maxConcurrentSubagents', 3), 6);
  assert.equal(suggestNextLimitValue('maxTotalSubagents', 10), 20);
  assert.equal(suggestNextLimitValue('timeoutSeconds', 300), 600);
  assert.equal(suggestNextLimitValue('maxAiCredits', 12.5), 25);
  assert.equal(suggestNextLimitValue('maxConcurrentSubagents', null), 4);
  assert.equal(suggestNextLimitValue('maxTotalSubagents', 0), 20);
  assert.equal(suggestNextLimitValue('timeoutSeconds', -5), 1800);
  assert.equal(suggestNextLimitValue('maxAiCredits', undefined), 20);
  assert.equal(suggestNextLimitValue('unknownKey', 5), null);

  assert.deepEqual(validateLimitsOverride({ maxConcurrentSubagents: 4, maxAiCredits: 15.5 }), {
    ok: true,
    limits: { maxConcurrentSubagents: 4, maxAiCredits: 15.5 },
  });
  for (const bad of [
    null,
    undefined,
    [],
    {},
    { unknown: 5 },
    { maxConcurrentSubagents: 0 },
    { maxConcurrentSubagents: -2 },
    { maxConcurrentSubagents: 1.5 },
    { maxTotalSubagents: '10' },
    { timeoutSeconds: 0 },
    { timeoutSeconds: -10 },
    { maxAiCredits: Number.NaN },
    { maxAiCredits: Number.POSITIVE_INFINITY },
  ]) {
    assert.equal(validateLimitsOverride(bad).ok, false, `expected invalid: ${JSON.stringify(bad)}`);
  }
});

test('normalizeWorkflowProjection handles phase transitions, limits merge, and limitReached lifecycle', () => {
  const initial = normalizeWorkflowProjection({
    runId: 'run_01',
    workflowName: 'release-audit',
    projectId: PROJECT_ID,
    sessionId: 'sess_1',
    hostId: 'pc-1',
    status: 'running',
    phases: [
      { title: 'Plan', status: 'completed' },
      { title: 'Verify', detail: 'Running checks', status: 'active' },
      { title: 'Publish', status: 'invalid-status' },
    ],
    limits: { maxTotalSubagents: 10, maxAiCredits: 5 },
    updatedAt: '2026-12-23T01:00:00.000Z',
  });
  assert.equal(initial.status, 'running');
  assert.equal(initial.currentPhaseIndex, 1);
  assert.equal(initial.currentPhase, 'Verify');
  assert.equal(initial.phases[2].status, 'pending');
  assert.deepEqual(initial.limits, { maxTotalSubagents: 10, maxAiCredits: 5 });

  const paused = normalizeWorkflowProjection({
    status: 'limit_reached',
    phases: [
      { title: 'Plan', status: 'completed' },
      { title: 'Verify', status: 'paused' },
      { title: 'Publish', status: 'pending' },
    ],
    limitReached: {
      limitKey: 'maxAiCredits',
      currentValue: 5,
      message: 'AI credit ceiling reached',
    },
    updatedAt: '2026-12-23T01:05:00.000Z',
  }, initial);
  assert.equal(paused.status, 'limit_reached');
  assert.equal(paused.limitReached.limitKey, 'maxAiCredits');
  assert.equal(paused.limitReached.suggestedValue, 10);
  assert.equal(paused.workflowName, 'release-audit');

  const resumed = normalizeWorkflowProjection({
    status: 'resuming',
    limits: { maxAiCredits: 10 },
    limitReached: null,
    resumedAt: '2026-12-23T01:06:00.000Z',
    resumedBy: 'owner',
    updatedAt: '2026-12-23T01:06:00.000Z',
  }, paused);
  assert.equal(resumed.status, 'resuming');
  assert.equal(resumed.limitReached, null);
  assert.deepEqual(resumed.limits, { maxTotalSubagents: 10, maxAiCredits: 10 });
  assert.equal(resumed.resumedBy, 'owner');
});

test('storage supports sorted listing (max 50) and Azure sessionsTable backend', async () => {
  const rows = new Map();
  const fakeStore = {
    _ensureInit: async () => {},
    sessionsTable: {
      async getEntity(pk, rk) {
        const hit = rows.get(`${pk}|${rk}`);
        if (!hit) throw Object.assign(new Error('not found'), { statusCode: 404 });
        return hit;
      },
      async upsertEntity(entity) {
        rows.set(`${entity.partitionKey}|${entity.rowKey}`, entity);
      },
      async *listEntities({ queryOptions }) {
        const match = /PartitionKey eq '([^']+)'/.exec(queryOptions.filter);
        const pk = match?.[1];
        for (const entity of rows.values()) {
          if (entity.partitionKey === pk) yield entity;
        }
      },
    },
  };

  const pk = workflowPartition('owner', PROJECT_ID);
  assert.equal(pk, `projectWorkflow:${Buffer.from('owner', 'utf8').toString('base64url')}:${PROJECT_ID}`);

  for (let i = 0; i < 55; i += 1) {
    const iso = new Date(Date.parse('2026-12-23T00:00:00Z') + i * 1000).toISOString();
    await upsertProjectWorkflowRun({
      ownerMemberId: 'owner',
      projectId: PROJECT_ID,
      runId: `run_${String(i).padStart(2, '0')}`,
      patch: { workflowName: 'batch', status: 'completed', updatedAt: iso },
      store: fakeStore,
    });
  }

  const listed = await listProjectWorkflowRuns({ ownerMemberId: 'owner', projectId: PROJECT_ID, store: fakeStore });
  assert.equal(listed.length, 50);
  assert.equal(listed[0].runId, 'run_54');
  assert.equal(listed[49].runId, 'run_05');

  const single = await getProjectWorkflowRun({ ownerMemberId: 'owner', projectId: PROJECT_ID, runId: 'run_10', store: fakeStore });
  assert.equal(single?.runId, 'run_10');
  const missing = await getProjectWorkflowRun({ ownerMemberId: 'owner', projectId: PROJECT_ID, runId: 'run_missing', store: fakeStore });
  assert.equal(missing, null);
});

test('GET /workflows enforces auth/ownership and returns project runs', async (t) => {
  const { store } = setupEnv(t);
  await seedProject(store);
  await upsertProjectWorkflowRun({
    ownerMemberId: 'owner',
    projectId: PROJECT_ID,
    runId: 'run_a',
    patch: { workflowName: 'alpha', status: 'running', updatedAt: '2026-12-23T02:00:00.000Z' },
    store,
  });

  assert.equal((await handleListProjectWorkflows(memberRequest({ params: { projectId: PROJECT_ID }, memberId: null }))).status, 401);
  assert.equal((await handleListProjectWorkflows(memberRequest({ params: { projectId: PROJECT_ID }, memberId: 'family' }))).status, 403);
  assert.equal((await handleListProjectWorkflows(memberRequest({ params: { projectId: 'proj_unknown' } }))).status, 404);

  const res = await handleListProjectWorkflows(memberRequest({ params: { projectId: PROJECT_ID } }));
  assert.equal(res.status, 200);
  assert.equal(res.jsonBody.ok, true);
  assert.equal(res.jsonBody.projectId, PROJECT_ID);
  assert.equal(res.jsonBody.runs.length, 1);
  assert.equal(res.jsonBody.runs[0].runId, 'run_a');
});

test('POST /workflows/{runId} accepts host auth, validates host ownership, and broadcasts workflow.run.update', async (t) => {
  const { store, pubsubCalls } = setupEnv(t);
  await seedProject(store);

  const upsertRes = await handleUpsertProjectWorkflow(hostRequest({
    params: { projectId: PROJECT_ID, runId: 'run_live' },
    body: {
      workflowName: 'deploy-check',
      sessionId: 'sess_42',
      hostId: 'spoofed-host',
      status: 'limit_reached',
      phases: [{ title: 'Audit', status: 'paused' }],
      limits: { maxTotalSubagents: 8, maxAiCredits: 10 },
      limitReached: { limitKey: 'maxTotalSubagents', currentValue: 8, message: 'Reached subagent limit' },
    },
  }));
  assert.equal(upsertRes.status, 200);
  assert.equal(upsertRes.jsonBody.ok, true);
  assert.equal(upsertRes.jsonBody.run.hostId, 'pc-1');
  assert.equal(upsertRes.jsonBody.run.limitReached.suggestedValue, 16);

  const urls = pubsubCalls.map((c) => c.url);
  assert.ok(urls.some((u) => u.includes('/groups/session%3Asess_42/:send')));
  assert.ok(urls.some((u) => u.includes('/groups/member%3Aowner/:send')));
  assert.ok(urls.some((u) => u.includes('/users/user%3Aowner/:send')));
  for (const call of pubsubCalls) {
    assert.equal(call.body.type, 'workflow.run.update');
    assert.equal(call.body.payload.run.runId, 'run_live');
  }

  await store.saveAgentNode({
    agentId: 'other-host',
    tokenHash: `sha256:${sha256Hex('other-secret')}`,
    allowedMembers: ['family'],
    enabled: true,
  });
  const forbiddenRes = await handleUpsertProjectWorkflow(hostRequest({
    params: { projectId: PROJECT_ID, runId: 'run_live' },
    hostId: 'other-host',
    token: 'other-secret',
    body: { status: 'running' },
  }));
  assert.equal(forbiddenRes.status, 403);

  await store.saveAgentNode({
    agentId: 'disabled-host',
    tokenHash: `sha256:${sha256Hex('disabled-secret')}`,
    allowedMembers: ['owner'],
    enabled: false,
  });
  const disabledRes = await handleUpsertProjectWorkflow(hostRequest({
    params: { projectId: PROJECT_ID, runId: 'run_live' },
    hostId: 'disabled-host',
    token: 'disabled-secret',
    body: { status: 'running' },
  }));
  assert.equal(disabledRes.status, 403);
});

test('POST /workflows/{runId}/resume validates limits, handles 404, persists, and dispatches workflow.resume to host', async (t) => {
  const { store, pubsubCalls } = setupEnv(t);
  await seedProject(store);
  await upsertProjectWorkflowRun({
    ownerMemberId: 'owner',
    projectId: PROJECT_ID,
    runId: 'run_paused',
    patch: {
      workflowName: 'nightly-eval',
      sessionId: 'sess_99',
      hostId: 'pc-1',
      status: 'limit_reached',
      limits: { maxConcurrentSubagents: 2, maxAiCredits: 10 },
      limitReached: { limitKey: 'maxAiCredits', currentValue: 10, message: 'Out of credits' },
    },
    store,
  });

  const missingRes = await handleResumeProjectWorkflow(memberRequest({
    params: { projectId: PROJECT_ID, runId: 'run_nope' },
    body: { limits: { maxAiCredits: 20 } },
  }));
  assert.equal(missingRes.status, 404);

  const badLimitsRes = await handleResumeProjectWorkflow(memberRequest({
    params: { projectId: PROJECT_ID, runId: 'run_paused' },
    body: { limits: { maxAiCredits: -5 } },
  }));
  assert.equal(badLimitsRes.status, 400);

  const badIntRes = await handleResumeProjectWorkflow(memberRequest({
    params: { projectId: PROJECT_ID, runId: 'run_paused' },
    body: { limits: { maxConcurrentSubagents: 2.5 } },
  }));
  assert.equal(badIntRes.status, 400);

  const okRes = await handleResumeProjectWorkflow(memberRequest({
    params: { projectId: PROJECT_ID, runId: 'run_paused' },
    body: { limits: { maxAiCredits: 25 } },
  }));
  assert.equal(okRes.status, 200);
  assert.equal(okRes.jsonBody.ok, true);
  assert.equal(okRes.jsonBody.dispatched, true);
  assert.equal(okRes.jsonBody.run.status, 'resuming');
  assert.equal(okRes.jsonBody.run.limitReached, null);
  assert.equal(okRes.jsonBody.run.resumedBy, 'owner');
  assert.ok(okRes.jsonBody.run.resumedAt);
  assert.deepEqual(okRes.jsonBody.run.limits, { maxConcurrentSubagents: 2, maxAiCredits: 25 });

  const hostDispatch = pubsubCalls.find((c) => c.url.includes('/groups/host%3Apc-1/:send'));
  assert.ok(hostDispatch, 'expected sendToGroup to host:pc-1');
  assert.equal(hostDispatch.body.type, 'workflow.resume');
  assert.deepEqual(hostDispatch.body.payload, {
    runId: 'run_paused',
    projectId: PROJECT_ID,
    sessionId: 'sess_99',
    limits: { maxConcurrentSubagents: 2, maxAiCredits: 25 },
    approvedBy: 'owner',
  });

  const updateBroadcast = pubsubCalls.find((c) => c.body.type === 'workflow.run.update');
  assert.ok(updateBroadcast, 'expected workflow.run.update broadcast');
  assert.equal(updateBroadcast.body.payload.run.status, 'resuming');
});

test('pubsub command allowlists workflow.resume with validated limits', async (t) => {
  const { store, pubsubCalls } = setupEnv(t);
  await store.upsertHost({ hostId: 'pc-1' });
  store.sessions.set('sess_cmd', { sessionId: 'sess_cmd', memberId: 'owner', hostId: 'pc-1' });

  const badCmd = await handlePubsubCommand({
    url: 'https://hub.example/api/pubsub/command',
    headers: new Map([['cookie', `hub_session=${signSessionToken('owner', process.env)}`]]),
    json: async () => ({
      hostId: 'pc-1',
      sessionId: 'sess_cmd',
      type: 'workflow.resume',
      payload: { runId: 'run_1', limits: { maxAiCredits: 0 } },
    }),
  });
  assert.equal(badCmd.status, 400);

  const okCmd = await handlePubsubCommand({
    url: 'https://hub.example/api/pubsub/command',
    headers: new Map([['cookie', `hub_session=${signSessionToken('owner', process.env)}`]]),
    json: async () => ({
      hostId: 'pc-1',
      sessionId: 'sess_cmd',
      type: 'workflow.resume',
      payload: { runId: 'run_1', projectId: PROJECT_ID, limits: { maxAiCredits: 30 } },
    }),
  });
  assert.equal(okCmd.status, 202);
  assert.equal(pubsubCalls.at(-1).body.type, 'workflow.resume');
  assert.deepEqual(pubsubCalls.at(-1).body.payload, {
    runId: 'run_1',
    projectId: PROJECT_ID,
    limits: { maxAiCredits: 30 },
    approvedBy: 'owner',
  });
});
