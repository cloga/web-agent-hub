'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AzureStorageStore, MemoryStore } = require('../src/lib/store');
const { createGitHubIssueReader } = require('../src/lib/githubIssueEvidence');
const { runIssueOmissionPatrol } = require('../src/lib/issueOmissionPatrol');
const { summarizeAnomalies } = require('../src/lib/anomalyInbox');
const { buildReflection } = require('../src/lib/autonomousPatrol');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { PROJECT_COORDINATOR_ROLE, ROUTED_FOLLOWUP_ROLE } = require('../src/lib/protocol');
const { indexedTable } = require('./helpers/indexed-table');

const repo = 'example/hub';
const now = Date.now();
const at = new Date(now - 60000).toISOString();
const sha = 'a'.repeat(40);
const api = `https://api.github.com/repos/${repo}`;
const web = `https://github.com/${repo}`;
const ref = (number) => ({ number, repo, key: `${repo}#${number}` });
const issue = (number, state = 'open', labels = ['P0']) => ({
  number, state, labels: labels.map((name) => ({ name })), html_url: `${web}/issues/${number}`,
});

function patrolStore(kind) {
  return kind === 'memory' ? new MemoryStore() : Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    _ledgerRevision: 0,
    hostsTable: indexedTable().table,
    sessionsTable: indexedTable({ emptyPage: true, serverPageSize: 1 }).table,
  });
}

function fixture(kind) {
  const store = patrolStore(kind);
  const orders = new Map();
  store.getSession = async (roomId) => ({ sessionId: roomId, kind: 'room', projectRepo: { repo } });
  store.getWorkOrder = async (_roomId, id) => orders.get(id) || null;
  const link = async (number, id, order = {}, prNumbers = []) => {
    const roomId = 'room';
    orders.set(id, { roomId, workOrderId: id, projectRepo: { repo }, createdAt: at, status: 'completed', ...order });
    await store.saveWorkOrderIssueLink({
      issue: ref(number), roomId, workOrderId: id, sourceCreatedAt: at, linkedAt: at, prNumbers,
    }, async () => true);
  };
  return { store, link };
}

function github({ tracked = [], linked = {}, prStates = {}, production = {}, failLabel, nextLabel } = {}) {
  return createGitHubIssueReader(repo, {
    fetchImpl: async (target, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(options.headers.Authorization, undefined);
      assert.ok(target.startsWith(api));
      const { pathname, searchParams } = new URL(target);
      const path = pathname.slice(new URL(api).pathname.length);
      const json = (body, options) => Response.json(body, options);
      if (path === '/issues') {
        assert.equal(searchParams.get('state'), 'open');
        const label = searchParams.get('labels');
        if (label === failLabel) return json({}, { status: 403 });
        if (label === nextLabel && searchParams.get('page') === '1') {
          return json([], { headers: { link: `<${target.replace('page=1', 'page=2')}>; rel="next"` } });
        }
        return json(tracked.filter((item) => item.labels.some(({ name }) => name.toLowerCase() === label.toLowerCase())));
      }
      if (path.startsWith('/issues/')) {
        const number = Number(path.split('/').at(-1));
        return linked[number] ? json(linked[number]) : json({}, { status: 404 });
      }
      if (path.startsWith('/pulls/')) {
        const number = Number(path.split('/').at(-1));
        return json({
          number, state: 'closed', html_url: `${web}/pull/${number}`, base: { repo: { full_name: repo } },
          head: { sha }, merged: true, merge_commit_sha: sha, merged_at: at, ...prStates[number],
        });
      }
      if (path.endsWith('/check-runs')) {
        return json({ total_count: 1, check_runs: [{ status: 'completed', conclusion: 'success' }] });
      }
      if (path === '/deployments') {
        assert.equal(searchParams.get('sha'), sha);
        if (production.deployments === 'unknown') return json({}, { status: 429 });
        return json(production.deployments || []);
      }
      if (path.startsWith('/deployments/') && path.endsWith('/statuses')) {
        return json([{ state: 'success', created_at: at, id: 20 }]);
      }
      assert.fail(`Unexpected GitHub request: ${path}`);
    },
  });
}

const kinds = ({ findings }) => findings.map((item) => [item.kind, item.issue, item.prNumber]);

const project = {
  projectId: 'proj_lead', ownerMemberId: 'owner', slug: 'lead', primaryRepo: 'example/primary', additionalRepos: [repo],
};

async function projectIssueFixture(kind) {
  const store = patrolStore(kind);
  await store.saveProject(project.ownerMemberId, project);
  const session = (sessionId) => store.createSession({ sessionId, hostId: 'h1', sessionRole: PROJECT_COORDINATOR_ROLE,
    memberId: project.ownerMemberId, projectId: project.projectId, projectRepo: { repo: project.primaryRepo } });
  const link = async (roomId, workOrderId, prNumbers = []) => {
    await store.createWorkOrder(roomId, { workOrderId, createdAt: at, status: 'running',
      projectId: project.projectId, createdBy: { memberId: project.ownerMemberId }, configSnapshot: { projectRepo: { repo } } });
    await store.saveWorkOrderIssueLink({
      issue: ref(11), roomId, workOrderId, sourceCreatedAt: at, linkedAt: at, prNumbers,
    }, async () => true);
  };
  const reader = github({ tracked: [issue(11)], linked: { 11: issue(11) } });
  return { store, session, link, scan: (signal) => runIssueOmissionPatrol({ store, repo, reader, now, signal }) };
}

for (const kind of ['memory', 'azure']) {
  test(`${kind}: Patch B links additional repos through a read-only, abortable Project lookup`, async (t) => {
    const { store, session, link, scan } = await projectIssueFixture(kind);
    const lead = await session('lead');
    await link(lead.sessionId, 'project-active');
    const signal = new AbortController().signal;
    if (kind === 'azure') {
      t.mock.method(store, '_ensureInit', () => assert.fail('Read-only preview must not initialize storage'));
      t.mock.method(store.sessionsTable, 'getEntity');
    }
    const result = await scan(signal);
    if (kind === 'azure') {
      assert.equal(store._ensureInit.mock.callCount(), 0);
      const read = store.sessionsTable.getEntity.mock.calls.filter(({ arguments: args }) => args[1] === project.projectId);
      assert.equal(read.length, 1);
      assert.equal(read[0].arguments[2]?.abortSignal, signal);
    }
    assert.deepEqual(kinds(result), []);
    assert.equal(result.issues[0].orders[0].active, true);
    for (const patch of [{ hidden: true }, { sessionRole: ROUTED_FOLLOWUP_ROLE, isSuperMaster: true }, { memberId: 'other' }]) {
      store.getSession = async () => ({ ...lead, ...patch });
      const excluded = await scan(signal);
      assert.deepEqual(kinds(excluded), [['orders_unknown', ref(11).key, undefined]]);
      assert.deepEqual(excluded.issues[0].orders, []);
    }
  });

  test(`${kind}: Patch B keeps later order and PR evidence after any unreadable link`, async (t) => {
    const { store, session, link, scan } = await projectIssueFixture(kind);
    await session('suspect');
    await session('lead');
    await link('suspect', 'bad', [99]);
    await link('lead', 'later1', [21]);
    await link('lead', 'later2');
    const linkedIds = [];
    for await (const { workOrderId } of store.listWorkOrderIssueLinks(ref(11), { strict: true })) linkedIds.push(workOrderId);
    assert.deepEqual(linkedIds, ['bad', 'later1', 'later2']);
    const unreadable = () => { throw new Error('Fixture storage unavailable'); };
    for (const [label, method, predicate, transform] of [
      ['missing project ID', 'getSession', (id) => id === 'suspect', (s) => ({ ...s, projectId: undefined })],
      ['malformed project ID', 'getSession', (id) => id === 'suspect', (s) => ({ ...s, projectId: 'bad' })],
      ['invalid member ID', 'getSession', (id) => id === 'suspect', (s) => ({ ...s, memberId: '' })],
      ['unreadable session', 'getSession', (id) => id === 'suspect', unreadable],
      ['unreadable order', 'getWorkOrder', (id) => id === 'suspect', unreadable],
      ['unreadable Project', 'getProject', () => true, unreadable],
    ]) {
      await t.test(label, async (sub) => {
        const get = store[method].bind(store);
        let failedLink = false;
        sub.mock.method(store, method, async (...args) => {
          if (failedLink || !predicate(args[0])) return get(...args);
          failedLink = true;
          return transform(await get(...args));
        });
        const result = await scan();
        assert.deepEqual(kinds(result), [
          ['duplicate_active_orders', ref(11).key, undefined],
          ['merged_without_deploy', ref(11).key, 21],
          ['orders_unknown', ref(11).key, undefined],
        ]);
      });
    }
  });

  test(`${kind}: Project reads reject an aborted signal without touching Azure`, async (t) => {
    const { store } = await projectIssueFixture(kind);
    if (kind === 'azure') {
      t.mock.method(store, '_ensureInit', () => assert.fail('Aborted read must not initialize storage'));
      t.mock.method(store.sessionsTable, 'getEntity', () => assert.fail('Aborted read must not fetch a row'));
      t.mock.method(store.sessionsTable, 'listEntities', () => assert.fail('Aborted read must not scan rows'));
    }
    const reason = new Error('Project read cancelled');
    const options = { readOnly: true, abortSignal: AbortSignal.abort(reason) };
    await assert.rejects(store.getProject(project.ownerMemberId, project.projectId, options), (error) => error === reason);
    await assert.rejects(store.listProjects(project.ownerMemberId, options), (error) => error === reason);
  });

  test(`${kind}: reports omissions and retries do not duplicate or conflate inbox items`, async () => {
    const { store, link } = fixture(kind);
    await link(11, 'blocked', { status: 'blocked' }, [21]);
    const reader = github({
      tracked: [issue(10), issue(12), issue(14, 'open', ['delivery-tracked']), { ...issue(13), pull_request: {} }],
      linked: { 11: issue(11, 'closed') },
    });
    const preview = await runIssueOmissionPatrol({ store, repo, reader, now });
    assert.deepEqual(kinds(preview), [
      ['no_active_order', ref(10).key, undefined],
      ['blocked_without_owner', ref(11).key, undefined],
      ['closed_without_delivery', ref(11).key, undefined],
      ['merged_without_deploy', ref(11).key, 21],
      ['no_active_order', ref(12).key, undefined],
      ['no_active_order', ref(14).key, undefined],
    ]);
    assert.equal(preview.modelCalls, 0);
    assert.deepEqual(await store.listAnomalies(), []);

    const concurrent = await Promise.all([1, 2].map(() => runIssueOmissionPatrol({ store, repo, reader, persist: true, now })));
    assert.equal(concurrent.filter((result) => result.checkpointSaved).length, 1);
    await runIssueOmissionPatrol({ store, repo, reader, persist: true, now });
    const summary = summarizeAnomalies(await store.listAnomalies(), { now });
    assert.equal(summary.items.length, preview.findings.length);
    assert.ok(summary.items.every((item) => item.occurrences === 1));
    assert.deepEqual(buildReflection([], { items: summary.items.map((item) => ({ ...item, recurring: true })) }, { now }).platformFixCandidates, []);
  });

  test(`${kind}: distinguishes unreadable evidence, paginates both lanes, and observes reopening`, async () => {
    const { store, link } = fixture(kind);
    await link(20, 'a', {}, [21]);
    await link(20, 'b', { status: 'running' }, [21]);
    await link(30, 'c', { verificationStatus: 'verified', verifiedAt: at }, [31]);
    const input = {
      linked: { 20: issue(20, 'closed'), 30: issue(30, 'closed') },
      tracked: [issue(40)], nextLabel: 'p0', failLabel: 'delivery-tracked',
      production: { deployments: 'unknown' },
    };
    const first = await runIssueOmissionPatrol({ store, repo, reader: github(input), persist: true, now });
    assert.equal(first.status, 'unknown');
    assert.equal(first.coverage.linkedIssue, ref(20).key);
    assert.deepEqual(kinds(first).filter(([, key]) => key === ref(20).key), [
      ['closed_without_delivery', ref(20).key, undefined],
      ['deployment_unknown', ref(20).key, 21],
    ]);
    input.linked[30] = issue(30, 'open', ['P1']);
    const next = await runIssueOmissionPatrol({ store, repo, reader: github(input), persist: true, now });
    assert.equal(next.coverage.linkedIssue, ref(30).key);
    assert.ok(kinds(next).some(([type, key]) => type === 'no_active_order' && key === ref(40).key));
    assert.ok(!kinds(next).some(([type, key]) => type === 'closed_without_delivery' && key === ref(30).key));
  });

  test(`${kind}: acceptance and exact production deployment are separate and bound to the same order`, async () => {
    const { store, link } = fixture(kind);
    await link(50, 'verified', { verificationStatus: 'verified', verifiedAt: at }, [51]);
    await link(50, 'not-verified', { status: 'running' }, [52]);
    const observe = (environment, prStates) => runIssueOmissionPatrol({
      store, repo, now,
      reader: github({ linked: { 50: issue(50, 'closed') }, prStates,
        production: { deployments: [{ sha, environment, id: 99 }] } }),
    });
    assert.deepEqual(kinds(await observe('staging')), [
      ['closed_without_delivery', ref(50).key, undefined],
      ['merged_without_deploy', ref(50).key, 51],
      ['merged_without_deploy', ref(50).key, 52],
    ]);
    assert.deepEqual(kinds(await observe('production')), []);
    assert.deepEqual(kinds(await observe('production', { 51: { merged: false } })), [
      ['closed_without_delivery', ref(50).key, undefined],
    ]);
  });

  test(`${kind}: detects duplicate active work and does not infer a gap past the link budget`, async () => {
    const { store, link } = fixture(kind);
    await link(40, 'a', { status: 'running' });
    await link(40, 'b', { status: 'queued' });
    const reader = github({ linked: { 40: issue(40), 50: issue(50, 'closed') } });
    for (let i = 0; i < 9; i++) await link(50, `extra${i}`);
    const first = await runIssueOmissionPatrol({ store, repo, reader, persist: true, now });
    assert.deepEqual(kinds(first), [['duplicate_active_orders', ref(40).key, undefined]]);
    const next = await runIssueOmissionPatrol({ store, repo, reader, now });
    assert.deepEqual(kinds(next), [
      ['closed_delivery_unknown', ref(50).key, undefined], ['orders_unknown', ref(50).key, undefined],
    ]);
  });

  test(`${kind}: an unreadable linked issue does not hide independently confirmed PR evidence`, async () => {
    const { store, link } = fixture(kind);
    await link(70, 'accepted', { verificationStatus: 'verified', verifiedAt: at }, [71]);
    const result = await runIssueOmissionPatrol({ store, repo, reader: github(), now });
    assert.equal(result.issues[0].issue.state, 'unknown');
    assert.deepEqual(kinds(result), [
      ['issue_unknown', ref(70).key, undefined], ['merged_without_deploy', ref(70).key, 71],
    ]);
  });
}

test('patrol HTTP preview is owner-only and runs no publishing or checkpoint writes', async () => {
  const Module = require('node:module');
  const load = Module._load;
  let handleIssueOmissionPatrol;
  try {
    Module._load = function stubAzure(request, ...args) {
      return request === '@azure/functions' ? { app: { http() {}, timer() {} } } : load.call(this, request, ...args);
    };
    ({ handleIssueOmissionPatrol } = require('../src/functions/issueOmissionPatrol'));
  } finally {
    Module._load = load;
  }
  const env = {
    ISSUE_PATROL_REPO: repo, HUB_SESSION_SECRET: 'issue-patrol-fixture',
    HUB_MEMBERS_JSON: JSON.stringify([{ memberId: 'owner', role: 'owner' }, { memberId: 'member', role: 'family' }]),
  };
  const request = (method, member) => ({
    method, headers: new Headers(member ? { cookie: buildSessionCookie(signSessionToken(member, env)).split(';')[0] } : {}),
  });
  const { store } = fixture('memory');
  const options = { store, env, now, reader: github({ tracked: [issue(90)] }) };
  assert.equal((await handleIssueOmissionPatrol(request('POST'), {}, options)).status, 401);
  assert.equal((await handleIssueOmissionPatrol(request('POST', 'member'), {}, options)).status, 403);
  const preview = await handleIssueOmissionPatrol(request('GET', 'owner'), {}, options);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers['Cache-Control'], 'no-store');
  assert.equal(preview.jsonBody.readOnly, true);
  assert.equal((await store.getIssuePatrolCheckpoint(repo)).cursor, null);
  assert.deepEqual(await store.listAnomalies(), []);
  const run = await handleIssueOmissionPatrol(request('POST', 'owner'), {}, options);
  assert.equal(run.status, 200);
  assert.equal(run.jsonBody.githubWrites, 0);
  assert.equal(run.jsonBody.checkpointSaved, true);
  assert.equal((await store.listAnomalies()).length, 1);
});
