'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { MemoryStore } = require('../src/lib/store');
const { signSessionToken, buildSessionCookie } = require('../src/lib/auth');
const { evaluateFactoryHealth } = require('../src/lib/factoryMetamonitor');
const { runFactoryMetamonitorTick } = require('../src/lib/factoryMetamonitorTick');
const { COOLDOWN_MS, readFleetHealth, persistFleetObservations, remediateFleetHost } = require('../src/lib/fleetHealth');

const NOW = Date.UTC(2026, 11, 18);
const MIN = 60_000;
const OWNER = { memberId: 'owner', role: 'owner' };
const ENV = { NODE_ENV: 'test', HUB_SESSION_SECRET: 'fleet-health-test-secret-0123456789',
  HUB_MEMBERS_JSON: JSON.stringify([OWNER, { memberId: 'reader', role: 'family' }]) };

function captureRoutes() {
  const routes = [];
  const load = Module._load;
  Module._load = function (name) {
    if (name === '@azure/functions') return { app: { http: (_name, route) => routes.push(route) } };
    return load.apply(this, arguments);
  };
  try {
    return { ...require('../src/functions/fleetHealth'), routes };
  } finally {
    Module._load = load;
  }
}

function fixture() {
  const store = new MemoryStore();
  store.listProjects = async () => [{ primaryRepo: 'org/repo', archived: false }];
  const heartbeat = (hostId, nowMs, patch = {}) => store.hosts.set(hostId, {
    hostId, adapterType: 'copilot-cli', lastSeenAt: new Date(nowMs).toISOString(), version: '0.1.0',
    activeTurnsCount: 0, activeTurnsReported: true, activeTurnIds: [], controlPlane: { autoUpdateEnabled: true }, ...patch,
  });
  const register = (hostId, patch = {}) => store.saveAgentNode({ agentId: hostId, adapterType: 'copilot-cli', ...patch });
  const read = (nowMs = NOW) => readFleetHealth({ store, owner: OWNER, nowMs });
  return { store, heartbeat, register, read };
}

test('one offline host never raises a Fleet P0 while healthy registered capacity remains', async () => {
  const { store, heartbeat, register } = fixture();
  await register('laptop');
  await register('worker');
  await heartbeat('laptop', NOW - 31 * MIN);
  await heartbeat('worker', NOW);
  const options = { store, members: [OWNER], nowMs: NOW, env: ENV };
  const pulse = await evaluateFactoryHealth(options);
  assert.equal(pulse.planes.fleetHealth.state, 'healthy');
  assert.equal(pulse.planes.fleetHealth.metrics.healthyOnlineHosts, 1);
  assert.ok(!pulse.alerts.some((alert) => alert.plane === 'fleetHealth'));

  await heartbeat('worker', NOW, { copilotAuthStatus: 'signed_out' });
  const failed = await evaluateFactoryHealth(options);
  assert.equal(failed.planes.fleetHealth.state, 'failed');
  assert.ok(failed.alerts.some((alert) => alert.plane === 'fleetHealth' && alert.severity === 'P0'));
  store.listHosts = async () => { throw new Error('test storage failure'); };
  assert.equal((await evaluateFactoryHealth(options)).planes.fleetHealth.state, 'unreadable');
});

test('soft warnings need consecutive tick samples; GETs are read-only and muting is exact', async () => {
  const { store, heartbeat, register, read } = fixture();
  await register('worker', { mutedDefects: ['git:push_warning:org/one'] });
  const telemetry = {
    workspaceTree: ['one', 'two'].map((name) => ({
      workspaceId: name, git: { repo: `org/${name}`, pushHealth: 'warning', pushHealthReason: 'github_etimedout' },
    })),
    controlPlane: { toolchains: { git: null, playwright: false }, probes: { spawnPipe: { ok: false } } },
  };
  await heartbeat('worker', NOW, telemetry);
  const first = await read();
  const key = 'probe:failed:spawnPipe';
  const defects = (report) => Object.fromEntries(report.hosts[0].defects.map((defect) => [defect.key, defect]));
  assert.equal(defects(first)[key].status, 'pending');
  await read();
  assert.equal(defects(await read())[key].status, 'pending');
  await persistFleetObservations({ store, report: first });
  await persistFleetObservations({ store, report: first });
  assert.equal(defects(await read())[key].status, 'pending');
  await heartbeat('worker', NOW + 5 * MIN, telemetry);
  await persistFleetObservations({ store, report: await read(NOW + 5 * MIN) });
  const confirmed = defects(await read(NOW + 5 * MIN));
  assert.equal(confirmed[key].status, 'open');
  assert.equal(confirmed['git:push_warning:org/one'].muted, true);
  assert.equal(confirmed['git:push_warning:org/two'].muted, false);
  assert.equal(confirmed['toolchain:missing:playwright'].severity, 'info');
  await heartbeat('worker', NOW + 6 * MIN);
  await persistFleetObservations({ store, report: await read(NOW + 6 * MIN) });
  await heartbeat('worker', NOW + 7 * MIN, telemetry);
  assert.equal(defects(await read(NOW + 7 * MIN))[key].status, 'pending');
});

test('Fleet opens real SSH and GitHub auth failures immediately but debounces inconclusive readiness', async () => {
  const { heartbeat, register, read } = fixture();
  await register('worker');
  const reasons = [
    'ssh_auth_failed', 'ssh_owner_mismatch', 'ssh_target_unverified', 'ssh_identity_unverified',
    'github_unauthorized', 'github_forbidden', 'github_profile_not_authenticated',
    'gh 当前登录账号 (other) 与仓库所有者 (org) 不一致，派写单前需确认推送权限',
    'github_etimedout', 'github_dns_failed', 'spawn_eacces', 'github_probe_pending',
  ];
  await heartbeat('worker', NOW, {
    workspaceTree: reasons.map((reason, i) => ({ git: {
      repo: `org/repo-${i}`, pushHealth: 'warning', pushHealthReason: reason,
      ...(i >= 8 ? { githubProfileReady: false } : {}),
    } })),
    controlPlane: { toolchains: { gh: 'unauth' }, probes: { githubApi: { ok: false, reason: 'github_etimedout',
      profiles: { default: { ok: false, reason: 'github_etimedout' } } } } },
  });
  const report = await read();
  const defects = new Map(report.hosts[0].defects.map((defect) => [defect.key, defect]));
  for (const [i, reason] of reasons.entries()) {
    const human = i < 8;
    const push = defects.get(`git:push_warning:org/repo-${i}`);
    const auth = defects.get(`auth:github_unauthorized:org/repo-${i}`);
    assert.equal(push.remediationClass, human ? 'l3_human_required' : 'l2_cho_diagnose', reason);
    assert.equal(push.status, human ? 'open' : 'pending', reason);
    assert.equal(auth?.status, human ? 'open' : undefined, reason);
    if (human) assert.equal(auth.remediationClass, 'l3_human_required', reason);
  }
  assert.equal(defects.has('auth:github_unauthorized:default'), false);
  assert.equal(report.state, 'healthy');

  await heartbeat('worker', NOW, {
    workspaceTree: [{ git: { repo: 'org/ssh-ready', pushHealth: 'ok', pushTransport: 'ssh',
      sshIdentityVerified: true, githubProfileReady: false, pushHealthReason: 'ssh_push_only_no_gh_pr' } }],
    controlPlane: { probes: { githubApi: { ok: false, reason: 'github_unauthorized' } } },
  });
  const keys = (await read()).hosts[0].defects.map(({ key }) => key);
  assert.ok(keys.includes('auth:github_unauthorized:default'));
  assert.ok(!keys.includes('git:push_warning:org/ssh-ready'), 'GitHub CLI auth is not proof of SSH push failure');
});

test('manual/automatic remediation share fail-closed guards and one atomic persistent cooldown', async () => {
  const { store, heartbeat, register, read } = fixture();
  await register('worker');
  const calls = [];
  const send = async (message) => { calls.push(message); return { sent: true }; };
  const update = (nowMs = NOW, bypassCooldown = false) => remediateFleetHost({
    store, hostId: 'worker', owner: OWNER, nowMs, bypassCooldown, dispatch: send,
  });
  for (const patch of [
    { activeTurnsCount: null }, { activeTurnsCount: undefined }, { busy: true },
    { activeTurnsReported: false }, { activeTurnsReported: undefined }, { activeTurnIds: null },
    { activeTurnIds: undefined }, { activeTurnIds: {} }, { status: 'offline' }, { fleetUpdateVeto: true },
    { controlPlane: { autoUpdateCapable: false, autoUpdateEnabled: true } },
    { controlPlane: { autoUpdateCapable: true, autoUpdateEnabled: false } },
    { controlPlane: { autoUpdateCapable: true, canDispatchSelfHeal: false } },
  ]) {
    await heartbeat('worker', NOW, patch);
    assert.equal((await update(NOW, true)).dispatched, false);
  }
  await heartbeat('worker', NOW);
  const results = await Promise.all([update(), update()]);
  assert.equal(results.filter((item) => item.dispatched).length, 1);
  assert.equal(calls.length, 1);
  assert.equal((await read()).hosts[0].cooldowns[0].expiresAt, new Date(NOW + COOLDOWN_MS).toISOString());
  await heartbeat('worker', NOW + COOLDOWN_MS - 1);
  assert.equal((await update(NOW + COOLDOWN_MS - 1)).dispatched, false);
  await heartbeat('worker', NOW + COOLDOWN_MS);
  assert.equal((await update(NOW + COOLDOWN_MS)).dispatched, true);
  assert.equal((await update(NOW + COOLDOWN_MS, true)).dispatched, true);
  await register('worker', { mutedDefects: ['version:update_available'] });
  assert.equal((await update(NOW + COOLDOWN_MS, true)).dispatched, false);
  assert.equal(calls.length, 3);
});

test('a Fleet cooldown without a conditional storage token fails closed even with owner bypass', async () => {
  const { store, heartbeat, register, read } = fixture();
  await register('worker');
  await heartbeat('worker', NOW);
  const load = store.getProtocolProbe.bind(store);
  store.getProtocolProbe = async (key) => key.startsWith('!fleet-health:')
    ? { etag: '*', value: { cooldown: { expiresAtMs: NOW + COOLDOWN_MS } } } : load(key);
  const report = await read();
  assert.equal(report.state, 'unreadable');
  await assert.rejects(remediateFleetHost({
    store, hostId: 'worker', owner: OWNER, nowMs: NOW, bypassCooldown: true,
    dispatch: () => assert.fail('Must not dispatch without a conditional storage token'),
  }), /requires a storage ETag/);
});

test('the scheduled tick dispatches at most one update after persistence and retains cooldown after an ambiguous send', async () => {
  const { store, heartbeat, register, read } = fixture();
  for (const id of ['worker-a', 'worker-b']) {
    await register(id, { adapterType: id === 'worker-a' ? 'dsh' : 'copilot-cli' });
    await heartbeat(id, NOW);
  }
  const dispatched = [];
  const tick = (nowMs) => runFactoryMetamonitorTick({ store, env: ENV, nowMs, dispatchFleetUpdate: async (request) => {
    assert.ok((await store.getProtocolProbe('!factory-metamonitor:state')).value.lastCheckedAt);
    dispatched.push(request.hostId);
    return { sent: request.hostId !== 'worker-a' };
  } });
  const first = await tick(NOW);
  assert.equal(first.fleetRemediation.receipt.reason, 'transport_unavailable');
  assert.equal(first.modelCalls, 0);
  assert.deepEqual(dispatched, ['worker-a']);
  const later = NOW + 5 * MIN;
  await heartbeat('worker-a', later);
  await heartbeat('worker-b', later);
  assert.equal((await tick(later)).fleetRemediation.dispatched, 1);
  assert.deepEqual(dispatched, ['worker-a', 'worker-b']);
  assert.equal((await read(later)).hosts.filter((host) => host.cooldowns.length).length, 2);
});

test('all fleet routes require owner auth, reject unknown input, and round-trip exact repo mute keys', async () => {
  const { handleFleetHealth, handleFleetRemediate, handleFleetMutedDefects, routes } = captureRoutes();
  assert.deepEqual(routes.map(({ methods, route }) => [methods[0], route]), [
    ['GET', 'fleet/health'], ['POST', 'fleet/hosts/{hostId}/remediate'], ['PATCH', 'fleet/hosts/{hostId}/muted-defects'],
  ]);
  const { store, register } = fixture();
  await register('worker');
  const invoke = (handler, memberId, body, hostId = 'worker') => handler({
    headers: new Headers(memberId ? { cookie: buildSessionCookie(signSessionToken(memberId, ENV)).split(';')[0],
      'content-type': 'application/json' } : {}),
    params: { hostId }, json: async () => body,
  }, null, { env: ENV, store, nowMs: NOW });
  for (const handler of [handleFleetHealth, handleFleetRemediate, handleFleetMutedDefects]) {
    assert.equal((await invoke(handler, null)).status, 401);
    assert.equal((await invoke(handler, 'reader')).status, 403);
  }
  assert.equal((await invoke(handleFleetRemediate, 'owner', { action: 'update', bypassCooldown: 'true' })).status, 400);
  assert.equal((await invoke(handleFleetRemediate, 'owner', { action: 'sign-out' })).status, 400);
  assert.equal((await invoke(handleFleetMutedDefects, 'owner', { key: 'random_label', muted: true })).status, 400);
  const key = 'git:push_warning:org/repo';
  assert.equal((await invoke(handleFleetMutedDefects, 'owner', { key, muted: true })).status, 200);
  assert.deepEqual((await store.getAgentNode('worker')).mutedDefects, [key]);
  assert.equal((await invoke(handleFleetHealth, 'owner')).jsonBody.modelCalls, 0);
  assert.equal((await invoke(handleFleetMutedDefects, 'owner', { key, muted: false })).status, 200);
  assert.deepEqual((await store.getAgentNode('worker')).mutedDefects, []);
});
