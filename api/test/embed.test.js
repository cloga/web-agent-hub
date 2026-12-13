'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseEmbedSites, loadEmbedSites, buildEmbedSitePayload } = require('../src/lib/embed');
const { handleGetEmbedConfig } = require('../src/functions/embed');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');

function makeReq({ headers = {}, url = 'https://hub.example.com/api/embed/config', query = null } = {}) {
  const map = new Map();
  for (const [k, v] of Object.entries(headers)) {
    map.set(k.toLowerCase(), String(v));
  }
  return {
    url,
    query,
    headers: {
      get: (name) => map.get(String(name).toLowerCase()) || null,
    },
  };
}

function makeGitHubPrincipalHeader(login) {
  return Buffer.from(JSON.stringify({
    identityProvider: 'github',
    userId: `gh-${login}`,
    userDetails: login,
    userRoles: ['anonymous', 'authenticated'],
  }), 'utf8').toString('base64');
}

test('parseEmbedSites: parses valid HUB_EMBED_SITES_JSON and normalizes repo & origins', () => {
  assert.deepEqual(parseEmbedSites(''), {});
  assert.deepEqual(loadEmbedSites({}), {});

  const sites = parseEmbedSites(JSON.stringify({
    'Portal': {
      allowedOrigins: ['https://app.example.com/', 'https://app.example.com/path', 'http://localhost:3000'],
      repo: 'example-org/Portal',
      defaultHostId: 'dev-copilot-01',
      title: 'Portal',
    },
  }));

  assert.ok(sites['portal']);
  assert.equal(sites['portal'].siteId, 'portal');
  assert.equal(sites['portal'].repo, 'example-org/portal');
  assert.equal(sites['portal'].repoDisplay, 'example-org/Portal');
  assert.deepEqual(sites['portal'].allowedOrigins, ['https://app.example.com', 'http://localhost:3000']);
  assert.equal(sites['portal'].defaultHostId, 'dev-copilot-01');
  assert.equal(sites['portal'].title, 'Portal');
});

test('parseEmbedSites: rejects malformed JSON, wildcard origins, and invalid repos', () => {
  assert.throws(() => parseEmbedSites('{bad json'), /not valid JSON/i);
  assert.throws(() => parseEmbedSites('[]'), /JSON object/i);
  assert.throws(() => parseEmbedSites(JSON.stringify({
    demo: { allowedOrigins: ['*'], repo: 'org/repo' },
  })), /allowedOrigins/i);
  assert.throws(() => parseEmbedSites(JSON.stringify({
    demo: { allowedOrigins: ['javascript:alert(1)'], repo: 'org/repo' },
  })), /allowedOrigins/i);
  assert.throws(() => parseEmbedSites(JSON.stringify({
    demo: { allowedOrigins: ['https://app.example.com'], repo: 'not-a-repo' },
  })), /invalid repo/i);
});

test('GET /api/embed/config: enforces Owner-only auth and rejects invalid/unknown siteId', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-embed-secret-key-1234567890';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  process.env.HUB_EMBED_SITES_JSON = JSON.stringify({
    'portal': {
      allowedOrigins: ['https://app.example.com'],
      repo: 'example-org/Portal',
      defaultHostId: 'dev-copilot-01',
      title: 'Portal',
    },
  });
  const store = new MemoryStore();
  resetStoreForTest(store);

  try {
    // 1. Unauthenticated -> 401
    const unauth = await handleGetEmbedConfig(makeReq({
      url: 'https://hub.example.com/api/embed/config?site=portal',
    }));
    assert.equal(unauth.status, 401);
    assert.equal(unauth.jsonBody.code, 'auth_required');

    // 2. Non-owner (family member) -> 403
    const familyCookie = buildSessionCookie(signSessionToken('wife'));
    const forbidden = await handleGetEmbedConfig(makeReq({
      headers: { cookie: familyCookie },
      url: 'https://hub.example.com/api/embed/config?site=portal',
    }));
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.jsonBody.code, 'owner_only');

    const ownerHeaders = { 'x-ms-client-principal': makeGitHubPrincipalHeader('alice') };

    // 3. Missing site -> 400
    const missingSite = await handleGetEmbedConfig(makeReq({
      headers: ownerHeaders,
      url: 'https://hub.example.com/api/embed/config',
    }));
    assert.equal(missingSite.status, 400);
    assert.equal(missingSite.jsonBody.code, 'invalid_site');

    // 4. Illegal chars in site -> 400
    const badSite = await handleGetEmbedConfig(makeReq({
      headers: ownerHeaders,
      url: 'https://hub.example.com/api/embed/config?site=../etc',
    }));
    assert.equal(badSite.status, 400);
    assert.equal(badSite.jsonBody.code, 'invalid_site');

    // 5. Unknown site -> 404
    const unknownSite = await handleGetEmbedConfig(makeReq({
      headers: ownerHeaders,
      url: 'https://hub.example.com/api/embed/config?site=other-app',
    }));
    assert.equal(unknownSite.status, 404);
    assert.equal(unknownSite.jsonBody.code, 'unknown_site');
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('embed project rooms require an exact repository binding, never a matching host alone', () => {
  const site = { siteId: 'alpha', repo: 'example-org/portal', allowedOrigins: ['https://app.example.test'] };
  const sessions = [
    { sessionId: 'project', kind: 'room', projectRepo: { repo: 'example-org/Portal' }, participants: ['host'] },
    { sessionId: 'legacy', kind: 'room', repoSpec: 'https://github.com/example-org/Portal.git' },
    { sessionId: 'other', kind: 'room', projectRepo: { repo: 'example-org/other' } },
    { sessionId: 'unbound', kind: 'room', hostId: 'host', workspaceId: 'alpha' },
  ];
  const payload = buildEmbedSitePayload({ site, sessions });
  assert.deepEqual(payload.sessions.map((session) => session.sessionId), ['project', 'legacy']);
  assert.equal(payload.sessions[0].kind, 'room');
  assert.deepEqual(payload.sessions[0].participants, ['host']);
  assert.equal(payload.sessions[0].projectRepo.repo, 'example-org/Portal');
});

test('automatic embed fallback enforces execution health before capacity and preserves an explicit default', () => {
  const site = { siteId: 'demo', repo: 'example-org/demo', defaultHostId: 'absent' };
  const workspaceTree = [{ workspaceId: 'demo', path: 'C:\\demo', git: { repo: 'example-org/demo' }, sessions: [] }];
  const mergedHosts = [
    { hostId: 'bad', online: true, activeTurnsCount: 0, health: 'failed', workspaceTree },
    { hostId: 'small', online: true, activeTurnsCount: 1, maxRecommendedConcurrency: 4, workspaceTree },
    { hostId: 'large', online: true, activeTurnsCount: 2, maxRecommendedConcurrency: 16, workspaceTree },
  ];
  assert.equal(buildEmbedSitePayload({ site, mergedHosts }).site.defaultHostId, 'small');
  assert.equal(buildEmbedSitePayload({ site: { ...site, defaultHostId: 'small' }, mergedHosts }).site.defaultHostId, 'small');
  assert.equal(buildEmbedSitePayload({ site: { ...site, defaultHostId: 'bad' }, mergedHosts }).site.defaultHostId, 'bad');
  const unavailable = buildEmbedSitePayload({ site, mergedHosts: mergedHosts.slice(0, 1) });
  assert.equal(unavailable.site.defaultHostId, '');
  assert.equal(unavailable.emptyReasonCode, 'no_healthy_hosts');
  for (const engine of ['acp', 'cli']) {
    const fallback = buildEmbedSitePayload({ site, mergedHosts: [{
      hostId: engine, online: true, engine, sdkAvailable: false,
      controlPlane: { sdkAvailable: false, sdkStatus: 'missing' }, workspaceTree,
    }] });
    assert.equal(fallback.site.defaultHostId, engine);
    assert.equal(fallback.emptyReasonCode, '');
  }
});

test('GET /api/embed/config: filters online hosts and single-agent sessions strictly by site.repo without fallback', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-embed-secret-key-1234567890';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  process.env.HUB_EMBED_SITES_JSON = JSON.stringify({
    'portal': {
      allowedOrigins: ['https://app.example.com'],
      repo: 'example-org/Portal',
      defaultHostId: 'dev-copilot-01',
      title: 'Portal',
    },
  });
  const store = new MemoryStore();
  resetStoreForTest(store);

  try {
    const ownerHeaders = { 'x-ms-client-principal': makeGitHubPrincipalHeader('alice') };
    const nowIso = new Date().toISOString();
    const staleIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();

    // Case A: No online hosts at all -> empty agents with no_online_hosts
    const emptyRes1 = await handleGetEmbedConfig(makeReq({
      headers: ownerHeaders,
      url: 'https://hub.example.com/api/embed/config?site=portal',
    }));
    assert.equal(emptyRes1.status, 200);
    assert.deepEqual(emptyRes1.jsonBody.agents, []);
    assert.equal(emptyRes1.jsonBody.emptyReasonCode, 'no_online_hosts');

    // Case B: Online host exists, but only has a DIFFERENT repo -> must NOT fall back
    await store.upsertHost({
      hostId: 'other-host',
      displayName: 'Other Host',
      adapterType: 'copilot-cli',
      lastSeenAt: nowIso,
      workspaceTree: [
        {
          workspaceId: 'ws-hub',
          title: 'web-agent-hub',
          path: 'C:\\code\\web-agent-hub',
          git: { repo: 'example-org/web-agent-hub', branch: 'main', dirty: false },
          sessions: [],
        },
      ],
    });
    const emptyRes2 = await handleGetEmbedConfig(makeReq({
      headers: ownerHeaders,
      url: 'https://hub.example.com/api/embed/config?site=portal',
    }));
    assert.equal(emptyRes2.status, 200);
    assert.deepEqual(emptyRes2.jsonBody.agents, []);
    assert.equal(emptyRes2.jsonBody.emptyReasonCode, 'no_matching_workspace');

    // Case C: Add matching online hosts (defaultHostId + secondary) and an offline matching host
    await store.upsertHost({
      hostId: 'work-dsh',
      displayName: 'A Work DSH',
      adapterType: 'dsh',
      machine: 'WORK-PC',
      lastSeenAt: nowIso,
      workspaceTree: [
        {
          workspaceId: 'ws-trinity-work',
          title: 'Portal',
          path: 'D:\\repos\\Portal',
          git: { repo: 'example-org/portal', branch: 'dev', dirty: true },
          sessions: [],
        },
      ],
    });
    await store.upsertHost({
      hostId: 'dev-copilot-01',
      displayName: 'Z Home Copilot',
      adapterType: 'copilot-cli',
      machine: 'HOME-PC',
      lastSeenAt: nowIso,
      workspaceTree: [
        {
          workspaceId: 'ws-other',
          title: 'Other',
          path: 'C:\\code\\other',
          git: { repo: 'example-org/other', branch: 'main', dirty: false },
          sessions: [],
        },
        {
          workspaceId: 'ws-trinity-home',
          title: 'Portal',
          path: 'C:\\code\\Portal',
          git: { repo: 'example-org/portal', branch: 'main', dirty: false },
          sessions: [
            { sessionId: 'local-busy-1', title: 'Desktop Run', busy: true, source: 'desktop' },
          ],
        },
      ],
    });
    await store.upsertHost({
      hostId: 'offline-copilot',
      displayName: 'Offline Copilot',
      adapterType: 'copilot-cli',
      lastSeenAt: staleIso,
      workspaceTree: [
        {
          workspaceId: 'ws-trinity-off',
          title: 'Portal',
          path: 'C:\\code\\Portal',
          git: { repo: 'example-org/portal', branch: 'main', dirty: false },
          sessions: [],
        },
      ],
    });
    // Force stale timestamp in MemoryStore since upsertHost sets lastSeenAt = now
    store.hosts.get('offline-copilot').lastSeenAt = staleIso;

    // Create sessions: matching normal, matching busy, other repo, room, super master
    const matchingSess = await store.createSession({
      memberId: 'owner',
      hostId: 'dev-copilot-01',
      title: 'Fix chart layout',
      agentType: 'copilot',
      workspaceKey: 'owner',
      workspaceId: 'ws-trinity-home',
      workspaceTitle: 'Portal',
      workspacePath: 'C:\\code\\Portal',
      dshSessionId: 'local-busy-1',
    });
    await store.createSession({
      memberId: 'owner',
      hostId: 'other-host',
      title: 'Unrelated hub task',
      agentType: 'copilot',
      workspaceKey: 'owner',
      workspaceId: 'ws-hub',
      workspaceTitle: 'web-agent-hub',
      workspacePath: 'C:\\code\\web-agent-hub',
    });
    await store.createSession({
      memberId: 'owner',
      hostId: 'dev-copilot-01',
      kind: 'room',
      participants: ['dev-copilot-01', 'work-dsh'],
      title: 'Group Chat Room',
      agentType: 'room',
      workspaceKey: 'owner',
      workspaceId: 'ws-trinity-home',
    });
    const projectRoom = await store.createSession({
      memberId: 'owner',
      kind: 'room',
      participants: ['dev-copilot-01', 'work-dsh'],
      title: 'Trinity project',
      projectRepo: { repo: 'example-org/portal' },
    });
    await store.createSession({
      memberId: 'owner',
      hostId: 'dev-copilot-01',
      isSuperMaster: true,
      sessionRole: 'super_master',
      title: 'Super Master',
      agentType: 'copilot',
      workspaceKey: 'owner',
      workspaceId: 'ws-trinity-home',
    });

    const okRes = await handleGetEmbedConfig(makeReq({
      headers: ownerHeaders,
      url: 'https://hub.example.com/api/embed/config?site=portal',
    }));
    assert.equal(okRes.status, 200);
    assert.equal(okRes.jsonBody.emptyReasonCode, '');
    assert.equal(okRes.jsonBody.site.defaultHostId, 'dev-copilot-01');

    // Only the 2 online matching hosts are returned; defaultHostId is first
    assert.deepEqual(
      okRes.jsonBody.agents.map((a) => a.hostId),
      ['dev-copilot-01', 'work-dsh'],
    );
    assert.equal(okRes.jsonBody.agents[0].workspaceId, 'ws-trinity-home');
    assert.equal(okRes.jsonBody.agents[0].workspacePath, 'C:\\code\\Portal');
    assert.equal(okRes.jsonBody.agents[1].workspaceId, 'ws-trinity-work');

    // Only the bound project room and single-agent session, never unbound rooms or Super Master.
    assert.equal(okRes.jsonBody.sessions.length, 2);
    const single = okRes.jsonBody.sessions.find((session) => session.sessionId === matchingSess.sessionId);
    assert.equal(single.busy, true);
    assert.equal(single.hostOnline, true);
    const room = okRes.jsonBody.sessions.find((session) => session.sessionId === projectRoom.sessionId);
    assert.equal(room.kind, 'room');
    assert.equal(room.busy, false);
    assert.equal(room.activeTurnCount, 0);
    assert.deepEqual(room.participants, ['dev-copilot-01', 'work-dsh']);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});
