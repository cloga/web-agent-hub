'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

const origLoad = Module._load;
Module._load = function (name, ...args) {
  return name === '@azure/functions' ? { app: { http() {} } } : origLoad.call(this, name, ...args);
};
const {
  MAX_HANDOFF_LINKS,
  buildHandoffBrief,
  createSessionHandoff,
} = require('../src/lib/sessionHandoff');
const { handleSessionHandoff } = require('../src/functions/sessionHandoff');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
Module._load = origLoad;

async function setupFixture(t) {
  const prevEnv = {
    HUB_SESSION_SECRET: process.env.HUB_SESSION_SECRET,
    HUB_MEMBERS_JSON: process.env.HUB_MEMBERS_JSON,
  };
  process.env.HUB_SESSION_SECRET = 'synthetic-session-handoff-secret-0123';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner-1', displayName: 'Owner', role: 'owner', passcode: 'p1', allowedHosts: ['*'], workspaceKey: 'owner' },
    { memberId: 'member-limited', displayName: 'Member Limited', role: 'family', passcode: 'p2', allowedHosts: ['host-a'], workspaceKey: 'limited' },
  ]);
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));

  const now = new Date().toISOString();
  await store.saveAgentNode({
    agentId: 'host-a',
    allowedMembers: ['owner-1', 'member-limited'],
    displayName: 'Host A',
    adapterType: 'copilot-cli',
  });
  await store.saveAgentNode({
    agentId: 'host-b',
    allowedMembers: ['owner-1'],
    displayName: 'Host B',
    adapterType: 'dsh',
    hiddenWorkspaces: { 'member-limited': ['ws-secret'] },
  });
  await store.saveAgentNode({
    agentId: 'host-shared',
    allowedMembers: ['owner-1', 'member-limited'],
    displayName: 'Shared Host',
    adapterType: 'copilot-cli',
    hiddenWorkspaces: { 'member-limited': ['ws-secret'] },
  });
  await store.saveAgentNode({
    agentId: 'host-relay',
    allowedMembers: ['owner-1'],
    displayName: 'Relay Host',
    adapterType: 'copilot-cli',
    capabilities: { relayOnly: true, workspaceMode: 'cloud' },
  });
  await store.saveAgentNode({
    agentId: 'host-disabled',
    allowedMembers: ['owner-1', 'member-limited'],
    displayName: 'Disabled Host',
    enabled: false,
  });
  await store.upsertHost({
    hostId: 'host-a',
    adapterType: 'copilot-cli',
    lastSeenAt: now,
    workspaceTree: [{ workspaceId: 'ws-a', title: 'web-agent-hub', path: 'C:\\work\\web-agent-hub' }],
  });
  await store.upsertHost({
    hostId: 'host-b',
    adapterType: 'dsh',
    lastSeenAt: now,
    workspaceTree: [{ workspaceId: 'ws-b', title: 'web-agent-hub-linux', path: '/home/dev/web-agent-hub' }],
  });
  await store.upsertHost({
    hostId: 'host-shared',
    adapterType: 'copilot-cli',
    lastSeenAt: now,
    workspaceTree: [
      { workspaceId: 'ws-public', title: 'public-repo', path: '/home/dev/public' },
      { workspaceId: 'ws-secret', title: 'secret-repo', path: '/home/dev/secret' },
    ],
  });
  await store.upsertHost({
    hostId: 'host-relay',
    adapterType: 'copilot-cli',
    lastSeenAt: now,
    capabilities: { relayOnly: true, workspaceMode: 'cloud' },
  });

  const sourceSession = await store.createSession({
    sessionId: 's_src_1',
    hostId: 'host-a',
    memberId: 'owner-1',
    title: 'Investigate CI flake',
    workspaceId: 'ws-a',
    workspaceTitle: 'web-agent-hub',
    workspacePath: 'C:\\work\\web-agent-hub',
  });
  await store.appendMessage(sourceSession.sessionId, {
    role: 'user',
    content: 'Please inspect the failing build logs.',
  });
  await store.appendMessage(sourceSession.sessionId, {
    role: 'assistant',
    content: 'EARLY_MESSAGE_SHOULD_NOT_BE_COPIED_IN_FULL',
  });
  await store.appendMessage(sourceSession.sessionId, {
    role: 'assistant',
    content: 'FINAL_REPLY_START: Root cause identified in prPhaseTracker.js. FINAL_REPLY_END.',
  });

  return { store, sourceSession };
}

function makeMemberReq(memberId, sessionId, body) {
  const token = signSessionToken(memberId);
  const cookie = buildSessionCookie(token).split(';')[0];
  return {
    headers: { cookie },
    params: { sessionId },
    json: async () => body,
  };
}

test('buildHandoffBrief creates compact reference-based brief with start+end clipping and never copies full transcript', () => {
  const sourceSession = {
    sessionId: 's_clip_1',
    hostId: 'host-a',
    title: 'Long diagnostic session',
    workspaceTitle: 'web-agent-hub',
    workspacePath: '/srv/web-agent-hub',
  };
  const longReply = `HEAD_MARKER ${'middle content '.repeat(400)} TAIL_MARKER`;
  const messages = [
    { role: 'user', content: 'OLD_TRANSCRIPT_TURN_1' },
    { role: 'assistant', content: 'OLD_TRANSCRIPT_REPLY_1' },
    { role: 'assistant', content: longReply },
  ];

  const brief = buildHandoffBrief({
    sourceSession,
    recentMessages: messages,
    note: 'Continue fixing on Linux host',
    maxChars: 600,
  });

  assert.ok(brief.length <= 600, `brief length ${brief.length} should stay <= 600`);
  assert.match(brief, /s_clip_1/);
  assert.match(brief, /host-a/);
  assert.match(brief, /\/srv\/web-agent-hub/);
  assert.match(brief, /Continue fixing on Linux host/);
  assert.match(brief, /HEAD_MARKER/);
  assert.match(brief, /TAIL_MARKER/);
  assert.match(brief, /clipped \d+ chars/);
  assert.doesNotMatch(brief, /OLD_TRANSCRIPT_TURN_1/);
  assert.doesNotMatch(brief, /OLD_TRANSCRIPT_REPLY_1/);
});

test('createSessionHandoff creates bidirectional handoffFrom/handoffTo links, bounds links to 20, and enforces ACLs', async (t) => {
  const { store, sourceSession } = await setupFixture(t);
  const owner = { memberId: 'owner-1', role: 'owner', allowedHosts: ['*'], workspaceKey: 'owner' };
  const limited = { memberId: 'member-limited', role: 'family', allowedHosts: ['host-a'], workspaceKey: 'limited' };

  // Unauthorized target host -> 403 TARGET_HOST_FORBIDDEN
  const denied = await createSessionHandoff(store, {
    sourceSession,
    member: limited,
    targetHostId: 'host-b',
    note: 'Should fail ACL',
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 403);
  assert.equal(denied.code, 'TARGET_HOST_FORBIDDEN');

  // Non-existent target host -> 404 TARGET_HOST_NOT_FOUND
  const missingHost = await createSessionHandoff(store, {
    sourceSession,
    member: owner,
    targetHostId: 'host-ghost',
  });
  assert.equal(missingHost.ok, false);
  assert.equal(missingHost.status, 404);
  assert.equal(missingHost.code, 'TARGET_HOST_NOT_FOUND');

  // Disabled target host -> 403 TARGET_HOST_DISABLED
  const disabledHost = await createSessionHandoff(store, {
    sourceSession,
    member: owner,
    targetHostId: 'host-disabled',
  });
  assert.equal(disabledHost.ok, false);
  assert.equal(disabledHost.status, 403);
  assert.equal(disabledHost.code, 'TARGET_HOST_DISABLED');

  // Successful cross-host handoff by owner
  const created = await createSessionHandoff(store, {
    sourceSession,
    member: owner,
    targetHostId: 'host-b',
    targetWorkspacePath: '/home/dev/web-agent-hub',
    targetWorkspaceTitle: 'web-agent-hub-linux',
    targetModel: 'gpt-5.3-codex',
    note: 'Run Linux verification tests',
  });
  assert.equal(created.ok, true);
  assert.equal(created.status, 201);
  assert.equal(created.session.hostId, 'host-b');
  assert.equal(created.session.workspacePath, '/home/dev/web-agent-hub');
  assert.equal(created.session.workspaceTitle, 'web-agent-hub-linux');
  assert.equal(created.session.preferredModel, 'gpt-5.3-codex');
  assert.equal(created.session.handoffFrom.sessionId, sourceSession.sessionId);
  assert.equal(created.session.handoffFrom.hostId, 'host-a');
  assert.equal(created.session.handoffFrom.title, 'Investigate CI flake');
  assert.match(created.session.handoffBrief, /s_src_1/);
  assert.match(created.session.handoffBrief, /FINAL_REPLY_START/);
  assert.match(created.session.handoffBrief, /Run Linux verification tests/);
  assert.doesNotMatch(created.session.handoffBrief, /EARLY_MESSAGE_SHOULD_NOT_BE_COPIED_IN_FULL/);

  // Bidirectional handoffTo persisted on source session
  const updatedSource = await store.getSession(sourceSession.sessionId);
  assert.equal(updatedSource.handoffTo.length, 1);
  assert.equal(updatedSource.handoffTo[0].sessionId, created.session.sessionId);
  assert.equal(updatedSource.handoffTo[0].hostId, 'host-b');

  // Bounding handoffTo to MAX_HANDOFF_LINKS (20)
  for (let i = 0; i < MAX_HANDOFF_LINKS + 3; i += 1) {
    const latestSource = await store.getSession(sourceSession.sessionId);
    await createSessionHandoff(store, {
      sourceSession: latestSource,
      member: owner,
      targetHostId: 'host-b',
      title: `Handoff ${i}`,
    });
  }
  const finalSource = await store.getSession(sourceSession.sessionId);
  assert.equal(finalSource.handoffTo.length, MAX_HANDOFF_LINKS);
});

test('POST /api/sessions/{sessionId}/handoff enforces auth, ACLs, and returns provenance payload', async (t) => {
  const { sourceSession } = await setupFixture(t);

  const unauth = await handleSessionHandoff({
    headers: {},
    params: { sessionId: sourceSession.sessionId },
    json: async () => ({ targetHostId: 'host-b' }),
  });
  assert.equal(unauth.status, 401);

  const forbidden = await handleSessionHandoff(makeMemberReq('member-limited', sourceSession.sessionId, {
    targetHostId: 'host-b',
  }));
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.jsonBody.code, 'TARGET_HOST_FORBIDDEN');

  const ok = await handleSessionHandoff(makeMemberReq('owner-1', sourceSession.sessionId, {
    targetHostId: 'host-b',
    targetWorkspacePath: '/home/dev/web-agent-hub',
    targetModel: 'gpt-5.3-codex',
    note: 'Handing off from route test',
  }));
  assert.equal(ok.status, 201);
  assert.equal(ok.jsonBody.ok, true);
  assert.equal(ok.jsonBody.handoffFrom.sessionId, sourceSession.sessionId);
  assert.equal(ok.jsonBody.handoffTo.hostId, 'host-b');
  assert.match(ok.jsonBody.handoffBrief, /Handing off from route test/);
});

test('P0-1: local host handoff enforces workspaceTree whitelist, canonicalizes matched path, and blocks hidden/mismatched workspace bypasses', async (t) => {
  const { store, sourceSession } = await setupFixture(t);
  const limited = { memberId: 'member-limited', role: 'family', allowedHosts: ['host-a', 'host-shared'], workspaceKey: 'limited' };
  const owner = { memberId: 'owner-1', role: 'owner', allowedHosts: ['*'], workspaceKey: 'owner' };

  // Arbitrary raw path outside workspaceTree -> 400 INVALID_TARGET_WORKSPACE
  const arbitraryPath = await createSessionHandoff(store, {
    sourceSession,
    member: owner,
    targetHostId: 'host-shared',
    targetWorkspacePath: '/etc/shadow',
  });
  assert.equal(arbitraryPath.ok, false);
  assert.equal(arbitraryPath.status, 400);
  assert.equal(arbitraryPath.code, 'INVALID_TARGET_WORKSPACE');

  // Hidden workspace path with trailing slash -> 403 TARGET_WORKSPACE_FORBIDDEN
  const hiddenTrailingSlash = await createSessionHandoff(store, {
    sourceSession,
    member: limited,
    targetHostId: 'host-shared',
    targetWorkspacePath: '/home/dev/secret/',
  });
  assert.equal(hiddenTrailingSlash.ok, false);
  assert.equal(hiddenTrailingSlash.status, 403);
  assert.equal(hiddenTrailingSlash.code, 'TARGET_WORKSPACE_FORBIDDEN');

  // Mismatched workspaceId (public) + hidden workspacePath -> 400 INVALID_TARGET_WORKSPACE
  const mismatchHidden = await createSessionHandoff(store, {
    sourceSession,
    member: limited,
    targetHostId: 'host-shared',
    targetWorkspaceId: 'ws-public',
    targetWorkspacePath: '/home/dev/secret',
  });
  assert.equal(mismatchHidden.ok, false);
  assert.equal(mismatchHidden.status, 400);
  assert.equal(mismatchHidden.code, 'INVALID_TARGET_WORKSPACE');

  // Mismatched workspaceId (public) + arbitrary workspacePath -> 400 INVALID_TARGET_WORKSPACE
  const mismatchArbitrary = await createSessionHandoff(store, {
    sourceSession,
    member: limited,
    targetHostId: 'host-shared',
    targetWorkspaceId: 'ws-public',
    targetWorkspacePath: '/etc/shadow',
  });
  assert.equal(mismatchArbitrary.ok, false);
  assert.equal(mismatchArbitrary.status, 400);
  assert.equal(mismatchArbitrary.code, 'INVALID_TARGET_WORKSPACE');

  // __ungrouped__ rejected on local host -> 400 INVALID_TARGET_WORKSPACE
  const ungrouped = await createSessionHandoff(store, {
    sourceSession,
    member: owner,
    targetHostId: 'host-shared',
    targetWorkspaceId: '__ungrouped__',
  });
  assert.equal(ungrouped.ok, false);
  assert.equal(ungrouped.status, 400);
  assert.equal(ungrouped.code, 'INVALID_TARGET_WORKSPACE');

  // Permitted path with trailing slash resolves strictly to canonical matchedWs.path
  const validTrailing = await createSessionHandoff(store, {
    sourceSession,
    member: limited,
    targetHostId: 'host-shared',
    targetWorkspacePath: '/home/dev/public/',
  });
  assert.equal(validTrailing.ok, true);
  assert.equal(validTrailing.session.workspaceId, 'ws-public');
  assert.equal(validTrailing.session.workspacePath, '/home/dev/public');
  assert.equal(validTrailing.session.workspaceTitle, 'public-repo');
});

test('P1-4: relayOnly target host omits handoffBrief from cloud storage while returning it transiently in HTTP response', async (t) => {
  const { store, sourceSession } = await setupFixture(t);

  const res = await handleSessionHandoff(makeMemberReq('owner-1', sourceSession.sessionId, {
    targetHostId: 'host-relay',
    note: 'SENSITIVE_RELAY_ONLY_NOTE',
  }));
  assert.equal(res.status, 201);
  assert.equal(res.jsonBody.ok, true);
  assert.match(res.jsonBody.handoffBrief, /SENSITIVE_RELAY_ONLY_NOTE/);
  assert.match(res.jsonBody.handoffBrief, /FINAL_REPLY_START/);

  const storedTarget = await store.getSession(res.jsonBody.session.sessionId);
  assert.equal(storedTarget.relayOnly, true);
  assert.equal(storedTarget.handoffFrom.sessionId, sourceSession.sessionId);
  assert.equal(storedTarget.handoffBrief, undefined);
  assert.doesNotMatch(JSON.stringify(storedTarget), /SENSITIVE_RELAY_ONLY_NOTE|FINAL_REPLY_START/);
});

test('web/chief-handoff.js preserves existing exports and provides buildHandoffBannerModel + executeCrossHostHandoff', async () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../../web/chief-handoff.js'), 'utf8');
  const win = {};
  vm.runInContext(src, vm.createContext({ window: win }));

  const {
    canForwardMessageToChief,
    buildChiefHandoffDraft,
    forwardMessageToChief,
    buildHandoffBannerModel,
    executeCrossHostHandoff,
  } = win.HubChiefHandoff;

  assert.equal(typeof canForwardMessageToChief, 'function');
  assert.equal(typeof buildChiefHandoffDraft, 'function');
  assert.equal(typeof forwardMessageToChief, 'function');
  assert.equal(typeof buildHandoffBannerModel, 'function');
  assert.equal(typeof executeCrossHostHandoff, 'function');

  assert.deepEqual(
    JSON.parse(JSON.stringify(buildHandoffBannerModel(null))),
    { continuedFrom: null, continuedIn: [] },
  );

  const model = buildHandoffBannerModel({
    sessionId: 's_mid',
    handoffFrom: {
      sessionId: 's_origin',
      title: 'Fix auth bug',
      hostId: 'host-a',
      workspaceTitle: 'hub',
      at: '2026-12-28T00:00:00Z',
    },
    handoffTo: [
      {
        sessionId: 's_next',
        title: 'Run Linux tests',
        hostId: 'host-b',
        workspaceTitle: 'hub-linux',
        at: '2026-12-28T01:00:00Z',
      },
    ],
  });
  assert.equal(model.continuedFrom.label, 'Continued from Fix auth bug');
  assert.equal(model.continuedFrom.sessionId, 's_origin');
  assert.equal(model.continuedIn.length, 1);
  assert.equal(model.continuedIn[0].label, 'Continued in Run Linux tests · host-b');
  assert.equal(model.continuedIn[0].sessionId, 's_next');

  const calls = [];
  const res = await executeCrossHostHandoff({
    api: async (url, opts) => {
      calls.push({ url, opts });
      return { ok: true, session: { sessionId: 's_new' } };
    },
    sourceSessionId: 's_mid',
    targetHostId: 'host-b',
    targetWorkspacePath: '/home/dev/hub',
    targetModel: 'gpt-5.3-codex',
    note: 'Please continue',
  });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/sessions/s_mid/handoff');
  assert.equal(calls[0].opts.method, 'POST');
  const parsedBody = JSON.parse(calls[0].opts.body);
  assert.equal(parsedBody.targetHostId, 'host-b');
  assert.equal(parsedBody.targetWorkspacePath, '/home/dev/hub');
  assert.equal(parsedBody.targetModel, 'gpt-5.3-codex');
  assert.equal(parsedBody.note, 'Please continue');
});
