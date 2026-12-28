'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const origLoad = Module._load;
Module._load = function (name, ...args) {
  return name === '@azure/functions' ? { app: { http() {} } } : origLoad.call(this, name, ...args);
};
const {
  MAX_STORED_PENDING_ASKS,
  MAX_SINGLE_ASK_JSON_CHARS,
  MAX_PENDING_ASKS_JSON_CHARS,
  normalizeApprovalAsk,
  normalizeQuestionAsk,
  normalizeDecisionAsk,
  registerSessionAsk,
  getActiveSessionAsk,
  respondToSessionAsk,
} = require('../src/lib/askContract');
const {
  handleListSessionAsks,
  handleRegisterSessionAsk,
  handleRespondSessionAsk,
} = require('../src/functions/ask');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { packSessionPayloadForTable } = require('../src/lib/tablePayload');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { EVENT_TYPES, hostGroup, sessionGroup } = require('../src/lib/protocol');
Module._load = origLoad;

const HOST_A_TOKEN = 'synthetic-ask-host-a-token';
const HOST_B_TOKEN = 'synthetic-ask-host-b-token';

async function setupFixture(t) {
  const prevEnv = {
    HUB_SESSION_SECRET: process.env.HUB_SESSION_SECRET,
    HUB_MEMBERS_JSON: process.env.HUB_MEMBERS_JSON,
    HUB_HOST_TOKENS_JSON: process.env.HUB_HOST_TOKENS_JSON,
  };
  process.env.HUB_SESSION_SECRET = 'synthetic-ask-contract-secret-012345';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner-1', displayName: 'Owner', role: 'owner', passcode: 'p1', allowedHosts: ['*'] },
    { memberId: 'member-a', displayName: 'Member A', role: 'family', passcode: 'p2', allowedHosts: ['host-a'] },
    { memberId: 'member-b', displayName: 'Member B', role: 'family', passcode: 'p3', allowedHosts: ['host-b'] },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'host-a': HOST_A_TOKEN,
    'host-b': HOST_B_TOKEN,
  });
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
  await store.saveAgentNode({ agentId: 'host-a', allowedMembers: ['owner-1', 'member-a'], displayName: 'Host A' });
  await store.saveAgentNode({ agentId: 'host-b', allowedMembers: ['owner-1', 'member-b'], displayName: 'Host B' });
  await store.upsertHost({ hostId: 'host-a', adapterType: 'copilot-cli', lastSeenAt: now });
  await store.upsertHost({ hostId: 'host-b', adapterType: 'dsh', lastSeenAt: now });

  const session = await store.createSession({
    sessionId: 's_ask_1',
    hostId: 'host-a',
    memberId: 'owner-1',
    title: 'Ask Guard Session',
  });
  return { store, session };
}

function makeMemberReq(memberId, params = {}, body = null) {
  const token = signSessionToken(memberId);
  const cookie = buildSessionCookie(token).split(';')[0];
  return {
    headers: { cookie },
    params,
    json: async () => body,
  };
}

function makeHostReq(hostToken, params = {}, body = null) {
  return {
    headers: hostToken ? { authorization: `Bearer ${hostToken}` } : {},
    params,
    json: async () => body,
  };
}

test('normalizers produce one canonical Ask shape for approval, question, and decision prompts', () => {
  const nowMs = Date.parse('2026-12-28T00:00:00.000Z');

  const apr = normalizeApprovalAsk({
    approvalId: 'apr_shell_1',
    sessionId: 's_1',
    turnId: 't_1',
    toolName: 'run_shell',
    summary: 'Delete old artifacts',
    command: 'rm -rf ./build\n# verbatim',
    riskTier: 'L3',
    allowAlways: true,
  }, { nowMs });
  assert.equal(apr.id, 'apr_shell_1');
  assert.equal(apr.source, 'approval');
  assert.equal(apr.sessionId, 's_1');
  assert.equal(apr.turnId, 't_1');
  assert.equal(apr.code, 'rm -rf ./build\n# verbatim');
  assert.equal(apr.danger, true);
  assert.equal(apr.questions.length, 1);
  assert.deepEqual(apr.questions[0].options.map((o) => o.kind), ['allow_once', 'allow_always', 'deny']);
  assert.equal(apr.createdAt, '2026-12-28T00:00:00.000Z');
  assert.ok(Date.parse(apr.expiresAt) > nowMs);

  const q = normalizeQuestionAsk({
    questionId: 'q_deploy_1',
    sessionId: 's_1',
    turnId: 't_2',
    title: 'Deploy target',
    questions: [
      {
        id: 'env',
        header: 'Environment',
        question: 'Select target environment',
        multi: false,
        custom: false,
        options: [{ label: 'staging', description: 'Staging cluster' }, 'prod'],
      },
      {
        id: 'token',
        header: 'Passphrase',
        question: 'Provide signing passphrase',
        custom: true,
        secret: true,
        options: [],
      },
    ],
  }, { nowMs });
  assert.equal(q.id, 'q_deploy_1');
  assert.equal(q.source, 'question');
  assert.equal(q.code, '');
  assert.equal(q.danger, false);
  assert.equal(q.questions.length, 2);
  assert.equal(q.questions[0].options[0].kind, 'text');
  assert.equal(q.questions[0].options[1].label, 'prod');
  assert.equal(q.questions[1].secret, true);
  assert.equal(q.questions[1].custom, true);

  const dec = normalizeDecisionAsk({
    workOrderId: 'wo_997',
    roomId: 's_sm',
    title: 'Approve PR #997',
    pendingHumanApproval: true,
    diff: '+ export const GUARD = true;',
    decisionBrief: { badgeLabel: 'L3 Approval', whatHappened: 'PR touches protected file', whatToDo: 'Approve or request rework' },
  }, { nowMs });
  assert.equal(dec.id, 'dec_wo_997');
  assert.equal(dec.source, 'decision');
  assert.equal(dec.sessionId, 's_sm');
  assert.equal(dec.turnId, 'wo_997');
  assert.equal(dec.code, '+ export const GUARD = true;');
  assert.equal(dec.danger, true);
  assert.equal(dec.questions[0].options[0].kind, 'allow_once');
});

test('respondToSessionAsk atomically consumes active ask, publishes Web PubSub envelopes, and returns 409 on stale/duplicate/superseded/expired asks', async (t) => {
  const { store, session } = await setupFixture(t);
  const nowMs = Date.parse('2026-12-28T01:00:00.000Z');
  const published = [];
  const mockPublish = async ({ group, message }) => {
    published.push({ group, message });
    return { sent: true };
  };

  // Register first approval ask
  const reg1 = await registerSessionAsk(store, session.sessionId, {
    source: 'approval',
    id: 'apr_first',
    turnId: 't_10',
    title: 'Run migration',
    command: 'npm run migrate',
    danger: true,
  }, { nowMs });
  assert.equal(reg1.ok, true);
  assert.equal(reg1.status, 201);

  // Register second ask -> supersedes apr_first
  const reg2 = await registerSessionAsk(store, session.sessionId, {
    source: 'approval',
    id: 'apr_second',
    turnId: 't_11',
    title: 'Push tag',
    command: 'git push --tags',
  }, { nowMs: nowMs + 1000 });
  assert.equal(reg2.ok, true);

  const active = await getActiveSessionAsk(store, session.sessionId, { nowMs: nowMs + 2000 });
  assert.equal(active?.id, 'apr_second');

  // Stale askId (apr_first) -> 409 ASK_SUPERSEDED pointing to currentAskId = apr_second
  const staleRes = await respondToSessionAsk(
    store,
    session.sessionId,
    'apr_first',
    { decision: 'allow_once' },
    { actorMemberId: 'owner-1', nowMs: nowMs + 2000, sendToGroup: mockPublish },
  );
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.status, 409);
  assert.equal(staleRes.code, 'ASK_SUPERSEDED');
  assert.equal(staleRes.currentAskId, 'apr_second');
  assert.equal(published.length, 0);

  // Invalid answer -> 400 INVALID_ASK_ANSWER without consuming apr_second
  const invalidRes = await respondToSessionAsk(
    store,
    session.sessionId,
    'apr_second',
    { decision: 'allow_always' }, // not offered in options!
    { actorMemberId: 'owner-1', nowMs: nowMs + 2000, sendToGroup: mockPublish },
  );
  assert.equal(invalidRes.ok, false);
  assert.equal(invalidRes.status, 400);
  assert.equal(invalidRes.code, 'INVALID_ASK_ANSWER');
  assert.equal((await getActiveSessionAsk(store, session.sessionId, { nowMs: nowMs + 2000 }))?.id, 'apr_second');

  // Valid response -> 200, publishes turn.approval_decision to hostGroup & sessionGroup
  const okRes = await respondToSessionAsk(
    store,
    session.sessionId,
    'apr_second',
    { decision: 'allow_once' },
    { actorMemberId: 'owner-1', nowMs: nowMs + 3000, sendToGroup: mockPublish },
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 200);
  assert.equal(okRes.ask.answeredBy, 'owner-1');
  assert.ok(okRes.ask.answeredAt);
  assert.equal(okRes.envelopeType, EVENT_TYPES.TURN_APPROVAL_DECISION);
  assert.equal(published.length, 2);
  assert.equal(published[0].group, hostGroup('host-a'));
  assert.equal(published[0].message.type, EVENT_TYPES.TURN_APPROVAL_DECISION);
  assert.equal(published[0].message.payload.approvalId, 'apr_second');
  assert.equal(published[0].message.payload.decision, 'allowed-once');
  assert.equal(published[1].group, sessionGroup(session.sessionId));

  // Duplicate response to already-answered askId -> 409 ASK_SUPERSEDED
  const dupRes = await respondToSessionAsk(
    store,
    session.sessionId,
    'apr_second',
    { decision: 'allow_once' },
    { actorMemberId: 'owner-1', nowMs: nowMs + 4000, sendToGroup: mockPublish },
  );
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.status, 409);
  assert.equal(dupRes.code, 'ASK_SUPERSEDED');
  assert.equal(dupRes.currentAskId, null);

  // Unknown askId -> 409 ASK_SUPERSEDED
  const missingRes = await respondToSessionAsk(
    store,
    session.sessionId,
    'apr_does_not_exist',
    { decision: 'deny' },
    { actorMemberId: 'owner-1', nowMs: nowMs + 5000, sendToGroup: mockPublish },
  );
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.status, 409);
  assert.equal(missingRes.code, 'ASK_SUPERSEDED');

  // Expired ask -> 409 ASK_SUPERSEDED
  await registerSessionAsk(store, session.sessionId, {
    source: 'question',
    id: 'q_expiring',
    turnId: 't_12',
    ttlMs: 1000,
    questions: [{ id: 'confirm', question: 'Proceed?', options: ['Yes', 'No'] }],
  }, { nowMs });
  const expiredRes = await respondToSessionAsk(
    store,
    session.sessionId,
    'q_expiring',
    { answers: [{ id: 'confirm', selected: ['Yes'] }] },
    { actorMemberId: 'owner-1', nowMs: nowMs + 2000, sendToGroup: mockPublish },
  );
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.status, 409);
  assert.equal(expiredRes.code, 'ASK_SUPERSEDED');
});

test('respondToSessionAsk validates question options/custom/multi, masks secrets at rest, and bounds pendingAsks', async (t) => {
  const { store, session } = await setupFixture(t);
  const nowMs = Date.parse('2026-12-28T02:00:00.000Z');
  const published = [];
  const mockPublish = async (item) => { published.push(item); return { sent: true }; };

  // Register > MAX_STORED_PENDING_ASKS to prove bounding
  for (let i = 0; i < MAX_STORED_PENDING_ASKS + 5; i += 1) {
    await registerSessionAsk(store, session.sessionId, {
      source: 'approval',
      id: `apr_seq_${i}`,
      title: `Step ${i}`,
    }, { nowMs: nowMs + i * 10 });
  }
  const boundedSession = await store.getSession(session.sessionId);
  assert.equal(boundedSession.pendingAsks.length, MAX_STORED_PENDING_ASKS);

  await registerSessionAsk(store, session.sessionId, {
    source: 'question',
    id: 'q_multi_1',
    turnId: 't_20',
    questions: [
      { id: 'env', question: 'Env?', multi: false, custom: false, options: ['staging', 'prod'] },
      { id: 'pin', question: 'Secret PIN?', multi: false, custom: true, secret: true, options: [] },
    ],
  }, { nowMs: nowMs + 1000 });

  // Multi selection on single-choice question -> 400
  const multiErr = await respondToSessionAsk(store, session.sessionId, 'q_multi_1', {
    answers: [
      { id: 'env', selected: ['staging', 'prod'] },
      { id: 'pin', selected: [], custom: 'synthetic-pin-42' },
    ],
  }, { actorMemberId: 'owner-1', nowMs: nowMs + 1100, sendToGroup: mockPublish });
  assert.equal(multiErr.status, 400);
  assert.equal(multiErr.code, 'INVALID_ASK_ANSWER');

  // Custom text on custom=false question -> 400
  const customErr = await respondToSessionAsk(store, session.sessionId, 'q_multi_1', {
    answers: [
      { id: 'env', selected: [], custom: 'canary' },
      { id: 'pin', selected: [], custom: 'synthetic-pin-42' },
    ],
  }, { actorMemberId: 'owner-1', nowMs: nowMs + 1100, sendToGroup: mockPublish });
  assert.equal(customErr.status, 400);
  assert.equal(customErr.code, 'INVALID_ASK_ANSWER');

  // Unknown option -> 400
  const optErr = await respondToSessionAsk(store, session.sessionId, 'q_multi_1', {
    answers: [
      { id: 'env', selected: ['dev'] },
      { id: 'pin', selected: [], custom: 'synthetic-pin-42' },
    ],
  }, { actorMemberId: 'owner-1', nowMs: nowMs + 1100, sendToGroup: mockPublish });
  assert.equal(optErr.status, 400);
  assert.equal(optErr.code, 'INVALID_ASK_ANSWER');

  // Concurrent double-submit race -> exactly one 200 and one 409
  const validBody = {
    answers: [
      { id: 'env', selected: ['staging'] },
      { id: 'pin', selected: [], custom: 'synthetic-pin-42' },
    ],
  };
  const [r1, r2] = await Promise.all([
    respondToSessionAsk(store, session.sessionId, 'q_multi_1', validBody, { actorMemberId: 'owner-1', nowMs: nowMs + 1200, sendToGroup: mockPublish }),
    respondToSessionAsk(store, session.sessionId, 'q_multi_1', validBody, { actorMemberId: 'owner-1', nowMs: nowMs + 1200, sendToGroup: mockPublish }),
  ]);
  const statuses = [r1.status, r2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);

  // P0-2: hostGroup receives real secret, while sessionGroup receives '[redacted]' and NEVER plaintext secret
  const hostEvent = published.find((entry) => entry.group === hostGroup('host-a'));
  const sessionEvent = published.find((entry) => entry.group === sessionGroup(session.sessionId));
  assert.ok(hostEvent && sessionEvent);
  assert.equal(hostEvent.message.type, EVENT_TYPES.TURN_QUESTION_ANSWER);
  assert.equal(hostEvent.message.payload.answers[1].custom, 'synthetic-pin-42');
  assert.equal(sessionEvent.message.type, EVENT_TYPES.TURN_QUESTION_ANSWER);
  assert.equal(sessionEvent.message.payload.answers[1].custom, '[redacted]');
  assert.doesNotMatch(JSON.stringify(sessionEvent.message), /synthetic-pin-42/);

  // P1-2: persisted closed tombstone strips bulky fields and answer/secret completely
  const saved = (await store.getSession(session.sessionId)).pendingAsks.find((a) => a.id === 'q_multi_1');
  assert.equal(saved.status, 'answered');
  assert.equal(saved.answer, undefined);
  assert.equal(saved.questions, undefined);
  assert.equal(saved.code, undefined);
  assert.doesNotMatch(JSON.stringify(saved), /synthetic-pin-42/);
});

test('P1-1: room ask from non-primary participant host routes response exclusively to that host', async (t) => {
  const { store } = await setupFixture(t);
  const room = await store.createSession({
    sessionId: 's_room_1',
    hostId: 'host-a',
    memberId: 'owner-1',
    kind: 'room',
    participants: ['host-a', 'host-b'],
    title: 'Multi-Host Room',
  });

  // Host B registers ask (even trying to spoof body.hostId = 'host-a' -> forced to host-b!)
  const regHostB = await handleRegisterSessionAsk(makeHostReq(HOST_B_TOKEN, { sessionId: room.sessionId }, {
    source: 'approval',
    id: 'apr_b',
    hostId: 'host-a',
    turnId: 't_room_b',
    title: 'Run command on Host B',
    command: 'ls -la',
  }));
  assert.equal(regHostB.status, 201);
  assert.equal(regHostB.jsonBody.ask.hostId, 'host-b');

  const published = [];
  const resp = await respondToSessionAsk(
    store,
    room.sessionId,
    'apr_b',
    { decision: 'allow_once' },
    {
      actorMemberId: 'owner-1',
      sendToGroup: async (item) => { published.push(item); return { sent: true }; },
    },
  );
  assert.equal(resp.ok, true);
  const hostMsgs = published.filter((p) => p.group.startsWith('host:'));
  assert.equal(hostMsgs.length, 1);
  assert.equal(hostMsgs[0].group, hostGroup('host-b'));
  assert.equal(hostMsgs[0].message.hostId, 'host-b');

  // Member registering room ask may target room participant host-b, but NOT non-room host-c
  const memberHostB = await handleRegisterSessionAsk(makeMemberReq('owner-1', { sessionId: room.sessionId }, {
    source: 'approval',
    id: 'apr_member_b',
    hostId: 'host-b',
    title: 'Confirm on B',
  }));
  assert.equal(memberHostB.status, 201);
  assert.equal(memberHostB.jsonBody.ask.hostId, 'host-b');

  const memberNonRoom = await handleRegisterSessionAsk(makeMemberReq('owner-1', { sessionId: room.sessionId }, {
    source: 'approval',
    id: 'apr_member_c',
    hostId: 'host-c',
    title: 'Confirm on C',
  }));
  assert.equal(memberNonRoom.status, 403);
});

test('P1-2: pendingAsks compacts tombstones within 48KB table budget, rejects oversized ask, and guards >64KB HTTP bodies', async (t) => {
  const { store, session } = await setupFixture(t);
  const nowMs = Date.parse('2026-12-28T03:00:00.000Z');
  const bigCode = 'x'.repeat(15000);

  // Register 20 large asks (each ~15KB code) -> tombstones compacted so total stays <= 48KB and packs into Table Storage
  for (let i = 0; i < MAX_STORED_PENDING_ASKS; i += 1) {
    const res = await registerSessionAsk(store, session.sessionId, {
      source: 'approval',
      id: `apr_big_${i}`,
      title: `Large prompt ${i}`,
      detail: 'd'.repeat(1500),
      code: bigCode,
    }, { nowMs: nowMs + i * 10 });
    assert.equal(res.ok, true);
  }
  const latestSession = await store.getSession(session.sessionId);
  const serializedAsks = JSON.stringify(latestSession.pendingAsks);
  assert.ok(serializedAsks.length <= MAX_PENDING_ASKS_JSON_CHARS,
    `pendingAsks serialized length ${serializedAsks.length} must stay <= ${MAX_PENDING_ASKS_JSON_CHARS}`);
  assert.doesNotThrow(() => packSessionPayloadForTable(latestSession));
  // Superseded tombstones have bulky fields stripped
  const oldTombstone = latestSession.pendingAsks.find((a) => a.id === 'apr_big_0');
  assert.equal(oldTombstone.status, 'superseded');
  assert.equal(oldTombstone.code, undefined);
  assert.equal(oldTombstone.questions, undefined);

  // Oversized single ask (> 24KB) rejected cleanly with 400 INVALID_ASK
  const hugeQuestions = Array.from({ length: 20 }, (_, i) => ({
    id: `q_${i}`,
    header: `Header ${i}`,
    question: 'Q'.repeat(1200),
    options: Array.from({ length: 10 }, (__, j) => ({ label: `opt_${i}_${j}`, description: 'D'.repeat(200) })),
  }));
  const oversized = await registerSessionAsk(store, session.sessionId, {
    source: 'question',
    id: 'q_too_big',
    questions: hugeQuestions,
  }, { nowMs: nowMs + 1000 });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.status, 400);
  assert.equal(oversized.code, 'INVALID_ASK');
  assert.ok(MAX_SINGLE_ASK_JSON_CHARS === 24000);

  // >64KB HTTP request body rejected with 413 PAYLOAD_TOO_LARGE
  const hugeHttpRes = await handleRegisterSessionAsk(makeHostReq(HOST_A_TOKEN, { sessionId: session.sessionId }, {
    source: 'approval',
    id: 'apr_http_huge',
    title: 'Too large',
    detail: 'z'.repeat(70 * 1024),
  }));
  assert.equal(hugeHttpRes.status, 413);
  assert.equal(hugeHttpRes.jsonBody.code, 'PAYLOAD_TOO_LARGE');
});

test('HTTP ask routes enforce member/host ACLs and return 409 on superseded ask', async (t) => {
  const { session } = await setupFixture(t);

  // Unauthenticated -> 401
  const noAuth = await handleListSessionAsks({ headers: {}, params: { sessionId: session.sessionId } });
  assert.equal(noAuth.status, 401);

  // Wrong host attempting to register ask -> 403
  const wrongHost = await handleRegisterSessionAsk(makeHostReq(HOST_B_TOKEN, { sessionId: session.sessionId }, {
    source: 'approval',
    id: 'apr_spoof',
    title: 'Spoofed',
  }));
  assert.equal(wrongHost.status, 403);

  // Owning host registers ask -> 201
  const created = await handleRegisterSessionAsk(makeHostReq(HOST_A_TOKEN, { sessionId: session.sessionId }, {
    source: 'approval',
    id: 'apr_route_1',
    turnId: 't_route',
    title: 'Run tests',
    command: 'npm test',
  }));
  assert.equal(created.status, 201);
  assert.equal(created.jsonBody.activeAskId, 'apr_route_1');

  // Unauthorized member (member-b has access only to host-b) -> 403 on GET and POST respond
  const forbiddenList = await handleListSessionAsks(makeMemberReq('member-b', { sessionId: session.sessionId }));
  assert.equal(forbiddenList.status, 403);

  const forbiddenRespond = await handleRespondSessionAsk(makeMemberReq('member-b', {
    sessionId: session.sessionId,
    askId: 'apr_route_1',
  }, { decision: 'allow_once' }));
  assert.equal(forbiddenRespond.status, 403);

  // Authorized member-a reads active ask -> 200
  const listRes = await handleListSessionAsks(makeMemberReq('member-a', { sessionId: session.sessionId }));
  assert.equal(listRes.status, 200);
  assert.equal(listRes.jsonBody.activeAsk.id, 'apr_route_1');

  // Authorized member-a responds -> 200, second click -> 409 ASK_SUPERSEDED
  const firstResp = await handleRespondSessionAsk(makeMemberReq('member-a', {
    sessionId: session.sessionId,
    askId: 'apr_route_1',
  }, { decision: 'allow_once' }));
  assert.equal(firstResp.status, 200);
  assert.equal(firstResp.jsonBody.ok, true);

  const secondResp = await handleRespondSessionAsk(makeMemberReq('member-a', {
    sessionId: session.sessionId,
    askId: 'apr_route_1',
  }, { decision: 'allow_once' }));
  assert.equal(secondResp.status, 409);
  assert.equal(secondResp.jsonBody.code, 'ASK_SUPERSEDED');
});

test('Round 2 Issue 2: relayOnly session or host/node rejects ask persistence with 403 RELAY_ONLY_NO_CLOUD_STORAGE', async (t) => {
  const { store } = await setupFixture(t);
  const now = new Date().toISOString();

  // Case 1: session-level relayOnly === true (tested via both direct registerSessionAsk and HTTP route)
  const relaySession = await store.createSession({
    sessionId: 's_relay_sess',
    hostId: 'host-a',
    memberId: 'owner-1',
    relayOnly: true,
    title: 'Relay Session',
  });
  const directBlocked = await registerSessionAsk(store, relaySession.sessionId, {
    source: 'approval',
    id: 'apr_relay_direct',
    title: 'Should not persist',
    command: 'cat /secret',
  });
  assert.equal(directBlocked.ok, false);
  assert.equal(directBlocked.status, 403);
  assert.equal(directBlocked.code, 'RELAY_ONLY_NO_CLOUD_STORAGE');

  const routeSessBlocked = await handleRegisterSessionAsk(makeMemberReq('owner-1', { sessionId: relaySession.sessionId }, {
    source: 'approval',
    id: 'apr_relay_route_sess',
    title: 'Should not persist',
    command: 'cat /secret',
  }));
  assert.equal(routeSessBlocked.status, 403);
  assert.equal(routeSessBlocked.jsonBody.code, 'RELAY_ONLY_NO_CLOUD_STORAGE');
  assert.equal((await store.getSession(relaySession.sessionId)).pendingAsks, undefined);

  // Case 2: non-relay session record on a host/node whose monotonic capability is relayOnly === true
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'host-a': HOST_A_TOKEN,
    'host-b': HOST_B_TOKEN,
    'host-relay': 'synthetic-relay-host-token',
  });
  await store.saveAgentNode({
    agentId: 'host-relay',
    allowedMembers: ['owner-1'],
    displayName: 'Relay Host',
    capabilities: { relayOnly: true },
  });
  await store.upsertHost({
    hostId: 'host-relay',
    adapterType: 'copilot-cli',
    lastSeenAt: now,
    capabilities: { relayOnly: true },
  });
  const hostRelaySession = await store.createSession({
    sessionId: 's_relay_host',
    hostId: 'host-relay',
    memberId: 'owner-1',
    title: 'Session on Relay Host',
  });

  // Member-auth attempt -> 403 RELAY_ONLY_NO_CLOUD_STORAGE
  const memberHostBlocked = await handleRegisterSessionAsk(makeMemberReq('owner-1', { sessionId: hostRelaySession.sessionId }, {
    source: 'approval',
    id: 'apr_relay_member',
    title: 'No cloud persistence',
    command: 'git diff',
  }));
  assert.equal(memberHostBlocked.status, 403);
  assert.equal(memberHostBlocked.jsonBody.code, 'RELAY_ONLY_NO_CLOUD_STORAGE');

  // Host-auth attempt -> 403 RELAY_ONLY_NO_CLOUD_STORAGE
  const hostAuthBlocked = await handleRegisterSessionAsk(makeHostReq('synthetic-relay-host-token', { sessionId: hostRelaySession.sessionId }, {
    source: 'approval',
    id: 'apr_relay_host_auth',
    title: 'No cloud persistence',
    command: 'git diff',
  }));
  assert.equal(hostAuthBlocked.status, 403);
  assert.equal(hostAuthBlocked.jsonBody.code, 'RELAY_ONLY_NO_CLOUD_STORAGE');
  assert.equal((await store.getSession(hostRelaySession.sessionId)).pendingAsks, undefined);
});
