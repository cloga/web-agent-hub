'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { ROUTED_FOLLOWUP_ROLE } = require('../src/lib/protocol');
const {
  buildSuperMasterHandoverContext: handover, buildSuperMasterRolloverSummary,
  unfinishedSuperMasterMessages, selectSuperMasterHost,
  advanceHostWatermark, buildCompactCheckpoint, contextPressure,
} = require('../src/lib/superMaster');
const {
  handleCreateSession, handleSubmitTurn, submitTurnForMember, handleAppendMessage, handleSuperMasterRollover, handleSuperMasterCompact,
  handleSuperMasterReset, handleListMessages, handleStopSession,
  handleReadPeerReferences,
  handleUpsertWorkOrderFollowup, handleCancelWorkOrderFollowup,
  dispatchTurnStartReliably, triggerSuperMasterWorkOrderVerification, reconcileAllExpiredRoomBatches, flushFollowupBatches,
} = require('../src/functions/sessions');
const {
  compactSuperMaster, loadSuperMasterActiveWorkOrders, recordSuperMasterDelivery, sanitizeCarriedQueueTurns, withSuperMasterLease,
} = require('../src/lib/superMasterSessions');
const { handleSessionQueue, recoverHostQueues, filterQueuePendingTurns, submitInteractiveSessionTurn } = require('../src/functions/sessionQueue');
const { handleAckPendingTurn, handleListPendingTurns } = require('../src/functions/hosts');
const { wakeSuperMasterOnStall } = require('../src/lib/superMasterThroughputWake');
const {
  registerWorkOrderFollowup, cancelWorkOrderFollowup, wakeWorkOrderFollowup, reconcileWorkOrderFollowup, disposeWorkOrderFollowup,
  resolveFollowupOwnerSession, retireStaleWakeTurns, FOLLOWUP_LEASE_MS, FOLLOWUP_MISSED_CHECK_MS,
} = require('../src/lib/workOrderFollowup');
const { flushCoalescedFollowupBatches, detectAndRedeliverMissedFollowups } = require('../src/lib/workOrderFollowupBatch');

const req = (body = {}, headers = {}, params = {}) => ({ headers, params, json: async () => body });
const msg = (messageId, role, content, turnId = messageId) => ({ messageId, role, content, turnId });

async function fixture(t) {
  const env = { ...process.env };
  const fetch = globalThis.fetch;
  process.env.HUB_SESSION_SECRET = 'handover-test-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
  const store = new MemoryStore();
  resetStoreForTest(store);
  const sent = [];
  globalThis.fetch = async (url, options) => {
    sent.push({ url, ...JSON.parse(options.body) });
    return { ok: true, status: 202 };
  };
  t.after(() => { process.env = env; globalThis.fetch = fetch; resetStoreForTest(null); });
  const tokenHash = `sha256:${crypto.createHash('sha256').update('host-token').digest('hex')}`;
  for (const hostId of ['a', 'b', 'c']) {
    await store.saveAgentNode({ agentId: hostId, adapterType: 'copilot-cli', allowedMembers: ['owner'], tokenHash });
    await store.upsertHost({ hostId, displayName: `Host ${hostId}`, adapterType: 'copilot-cli',
      controlPlane: { sdkAvailable: true, readonlyCapable: true } });
  }
  const session = await store.createSession({
    sessionId: 'sm', memberId: 'owner', hostId: 'a', isSuperMaster: true, preferredModel: 'test-model',
  });
  const headers = { cookie: buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0] };
  const submit = (prompt = 'Next instruction', sessionId = 'sm') => handleSubmitTurn(req({ prompt }, headers, { sessionId }));
  // Seed the in-flight native-steer shape from before interactive steers used the durable queue.
  const legacySteer = async (prompt) => submitTurnForMember(store, await store.getSession('sm'),
    { memberId: 'owner', role: 'owner' }, { prompt, deliveryMode: 'steer' }, { queueIngress: true });
  const switchHost = (hostId) => handleCreateSession(req({ isSuperMaster: true, hostId }, headers));
  const reply = (turnId, hostId = 'a', content = 'Reply', sessionId = 'sm', extra = {}) => handleAppendMessage(req({
    turnId, content, ...extra,
  }, { authorization: 'Bearer host-token', 'x-hub-host-id': hostId }, { sessionId }));
  const compact = (sessionId = 'sm') => handleSuperMasterCompact(req({ sessionId }, headers));
  const rollover = (sessionId = 'sm') => handleSuperMasterRollover(req({ sessionId }, headers));
  return { store, sent, session, headers, submit, legacySteer, switchHost, reply, compact, rollover };
}

test('handover deterministically fills cold and returning-host blind spots without repeated same-host context', () => {
  const messages = [msg('u1', 'user', 'Known on A', 't1'), msg('a1', 'assistant', 'A answer', 't1'),
    msg('noise', 'system', 'NOISE'), msg('u2', 'user', 'New on B', 't2'), msg('a2', 'assistant', 'B answer', 't2')];
  const session = { sessionId: 'sm', runnerEpoch: 1,
    hostWatermarks: { a: { epoch: 1, lastDeliveredMsgId: 'a1' } }, lastSuperMasterHostId: 'b' };
  const returned = handover({ session, targetHostId: 'a', messages, activeWorkOrders: [{ roomId: 'room', workOrderId: 'wo', status: 'running' }] });
  assert.match(returned, /New on B/);
  assert.match(returned, /B answer/);
  assert.match(returned, /Incremental context/);
  assert.doesNotMatch(returned, /Known on A/);
  assert.match(handover({ session: { sessionId: 'legacy' }, targetHostId: 'new', messages }), /Known on A/);
  assert.equal(handover({ session: { ...session, lastSuperMasterHostId: 'a',
    hostWatermarks: { a: { epoch: 1, lastDeliveredMsgId: 'a2' } } }, targetHostId: 'a', messages }), '');
});

test('handover keeps unanswered and failed/steered instructions explicit and obeys character AND UTF-8 limits', () => {
  const messages = Array.from({ length: 60 }, (_, i) => msg(`u${i}`, 'user', `instruction-${i} ${'中😀'.repeat(1000)}`));
  messages.push(msg('failed', 'assistant', 'Failure', 'u59'));
  messages.at(-1).status = 'failed';
  messages.push({ ...msg('done', 'assistant', 'Done', 'u0'), steeredTurnIds: ['u1'] });
  const pending = unfinishedSuperMasterMessages(messages);
  assert.ok(pending.some((m) => m.messageId === 'u59'));
  assert.ok(!pending.some((m) => ['u0', 'u1'].includes(m.messageId)));
  for (const maxChars of [0, 1, 200, 4000, 6000, 100000]) {
    const text = handover({ session: {}, targetHostId: 'b', messages, maxChars });
    assert.ok(text.length <= Math.min(maxChars, 24 * 1024));
    assert.ok(Buffer.byteLength(text) <= Math.min(maxChars, 24 * 1024));
    assert.ok(!/[\uD800-\uDBFF]$/.test(text));
  }
  const text = handover({ session: {}, targetHostId: 'b', messages });
  assert.match(text, /未完成\/待接力指令/);
  assert.match(text, /instruction-59/);
});

test('switch removes only old-session pending turns, cancels and preserves the unanswered instruction on the next host', async (t) => {
  const { store, sent, submit, switchHost, reply } = await fixture(t);
  const first = await submit('Do all of them');
  await store.enqueuePendingTurn('a', 'unrelated', { sessionId: 'other', turnId: 'unrelated', type: 'turn.start', payload: {} });
  const switched = await switchHost('b');
  assert.equal(switched.status, 200);
  assert.deepEqual((await store.listPendingTurns('a')).map((p) => p.turnId), ['unrelated']);
  assert.ok(sent.some((event) => event.type === 'turn.cancel' && event.turnId === first.jsonBody.turnId));
  assert.equal((await reply(first.jsonBody.turnId, 'a', 'Late')).status, 403);
  await submit('Continue after switching');
  const prompt = sent.filter((event) => event.type === 'turn.start').at(-1).payload.prompt;
  assert.match(prompt, /\[Super Master Handover Context\]/);
  assert.match(prompt, /未完成\/待接力指令[\s\S]*user .*Do all of them/);
  assert.equal((await store.getSession('sm')).hostWatermarks.b.lastDeliveredMsgId,
    (await store.listMessages('sm')).filter((m) => m.role === 'user').at(-1).messageId);
});

test('A -> B -> A rotates runner epochs in place, warm-starts and fences retired A replies', async (t) => {
  const { sent, submit, reply, switchHost, store } = await fixture(t);
  const first = await submit('Known first phase');
  await reply(first.jsonBody.turnId, 'a', 'Known first answer');
  const switched = await switchHost('b');
  assert.equal(switched.jsonBody.session.sessionId, 'sm');
  assert.equal(switched.jsonBody.session.runnerEpoch, 2);
  assert.deepEqual(switched.jsonBody.session.activeRunner, { hostId: 'b', runnerEpoch: 2 });
  const second = await submit('Blind B instruction');
  await reply(second.jsonBody.turnId, 'b', 'Blind B answer');
  const returned = await switchHost('a');
  assert.equal(returned.jsonBody.session.runnerEpoch, 3);
  assert.equal((await reply(first.jsonBody.turnId, 'a', 'Obsolete A reply')).status, 409);
  const third = await submit('Back on A');
  const back = sent.filter((e) => e.type === 'turn.start').at(-1).payload.prompt;
  assert.match(back, /Blind B instruction/);
  assert.match(back, /Blind B answer/);
  assert.match(back, /mode="warm_start" transition_kind="cross_host_handover" reason="host_switch"/);
  assert.match(back, /Warm-start context · Cross-host handover/);
  assert.match(back, /Known first phase/);
  assert.equal(sent.filter((e) => e.type === 'turn.start').at(-1).payload.participantId, 'sm_epoch_3');
  await reply(third.jsonBody.turnId, 'a', 'Returned answer');
  await submit('Stay on A');
  assert.doesNotMatch(sent.filter((e) => e.type === 'turn.start').at(-1).payload.prompt, /Handover Context/);
  assert.ok((await store.getSession('sm')).hostWatermarks.b);
});

test('host selection excludes offline, unhealthy, SDK/readonly-ineligible and DSH candidates and prefers low load', () => {
  const base = { online: true, adapterType: 'copilot-cli' };
  const hosts = [
    { ...base, hostId: 'offline', online: false }, { ...base, hostId: 'bad', health: 'unhealthy' },
    { ...base, hostId: 'readonly', controlPlane: { readonlyCapable: false } },
    { ...base, hostId: 'sdk', controlPlane: { sdkStatus: 'missing' } },
    { ...base, hostId: 'dsh', adapterType: 'dsh', capabilities: { scopedTools: true } },
    { ...base, hostId: 'busy', activeTurnsCount: 2 }, { ...base, hostId: 'idle' },
  ];
  assert.equal(selectSuperMasterHost(hosts).hostId, 'idle');
  assert.equal(selectSuperMasterHost(hosts, ['idle']).hostId, 'busy');
  assert.equal(selectSuperMasterHost(hosts.slice(0, 5)), null);
});

test('Super Master creation and failover rank eligible hosts by normalized capacity', () => {
  const base = { online: true, adapterType: 'copilot-cli' };
  const hosts = [
    { ...base, hostId: 'four', activeTurnsCount: 4, maxRecommendedConcurrency: 1 },
    { ...base, hostId: 'available', activeTurnsCount: 1, maxRecommendedConcurrency: 4 },
    { ...base, hostId: 'larger', activeTurnsCount: 2, maxRecommendedConcurrency: 16 },
    { ...base, hostId: 'legacy-busy', busy: true },
    { ...base, hostId: 'no-sdk', sdkAvailable: false },
  ];
  assert.equal(selectSuperMasterHost(hosts).hostId, 'available');
  assert.equal(selectSuperMasterHost(hosts, ['available']).hostId, 'legacy-busy');
  assert.equal(selectSuperMasterHost(hosts, ['available', 'legacy-busy']).hostId, 'larger');
  assert.equal(selectSuperMasterHost([...hosts, { ...base, hostId: 'idle' }]).hostId, 'idle');
});

test('all short unanswered instructions survive handover and bounded excerpts require full-history retrieval', () => {
  const messages = Array.from({ length: 20 }, (_, i) => msg(`u${i}`, 'user', `Instruction ${i}`));
  const text = handover({ session: { sessionId: 'sm' }, targetHostId: 'b', messages });
  for (const message of messages) assert.ok(text.includes(message.content));
  assert.match(text, /Before resuming, retrieve full unanswered instructions/);
  assert.match(text, /\/api\/sessions\/sm\/messages/);
  const summary = buildSuperMasterRolloverSummary({ session: { sessionId: 'sm' }, messages, activeWorkOrders: [] });
  for (const message of messages) assert.ok(summary.includes(message.content));
});

for (const early of [true, false]) {
  test(`reset injects the semantic Brief once when ${early ? 'already ready' : 'ready later'}`, async (t) => {
    const { store, headers, sent, submit, reply } = await fixture(t);
    await store.appendMessage('sm', msg('oldUser', 'user', 'Raw transcript only.', 'oldTurn'));
    await store.appendMessage('sm', msg('oldAnswer', 'assistant', 'Raw decision only.', 'oldTurn'));
    const result = await handleSuperMasterReset(req({ sessionId: 'sm' }, headers));
    assert.equal(result.status, 201);
    assert.equal(result.jsonBody.session.handoverBrief.status, 'pending');
    const { sessionId } = result.jsonBody;
    const ready = async () => {
      const { handoverBrief } = await store.getSession(sessionId);
      await store.updateSession(sessionId, { handoverBrief: { ...handoverBrief, status: 'ready', text: '当前主线：Semantic objective' } });
    };
    if (early) await ready();
    for (let index = 0; index < 3; index += 1) {
      if (index === 1 && !early) await ready();
      const turn = await submit(`New instruction ${index}`, sessionId);
      assert.equal(turn.status, 202);
      const { prompt } = sent.find((event) => event.type === 'turn.start' && event.turnId === turn.jsonBody.turnId).payload;
      assert.equal(prompt.includes('Raw decision only.'), index === 0 && !early);
      assert.equal(prompt.includes('Semantic objective'), index === (early ? 0 : 1));
      if (index === (early ? 0 : 1)) {
        assert.equal((await store.getSession(sessionId)).handoverBrief.deliveredTurnId, turn.jsonBody.turnId);
      }
      await reply(turn.jsonBody.turnId, 'a', `Next reply ${index}`, sessionId);
    }
  });
}

test('previous-phase tool pages original UTF-8 text and rejects sibling, foreign and unbound reads', async (t) => {
  const { store, headers, submit } = await fixture(t);
  const text = '旧指令 😀 。'.repeat(300);
  await store.appendMessage('sm', msg('longOld', 'user', text));
  for (let i = 0; i < 13; i += 1) await store.appendMessage('sm', msg(`recent${i}`, 'assistant', `reply ${i}`));
  await store.createSession({ sessionId: 'unrelated', memberId: 'owner', hostId: 'a', isSuperMaster: true });
  await store.createSession({ sessionId: 'room', memberId: 'owner', hostId: 'a', kind: 'room', participants: ['a'] });
  const { jsonBody: { sessionId } } = await handleSuperMasterReset(req({ sessionId: 'sm' }, headers));
  const get = (query, actor = headers, source = sessionId) => handleReadPeerReferences({
    params: { sessionId: source }, query, headers: actor,
  });
  assert.equal((await get({ refSessionId: 'unrelated' })).status, 403);
  assert.equal((await get({ refSessionId: 'sm' }, headers, 'room')).status, 403);
  const list = await get({ refSessionId: 'sm' });
  assert.equal(list.status, 200);
  assert.equal(list.jsonBody.messages.length, 12);
  const oldest = await get({ refSessionId: 'sm', before: list.jsonBody.nextBeforeCursor });
  assert.equal(oldest.jsonBody.messages[0].messageId, 'longOld');
  let assembled = '';
  let offset = 0;
  do {
    const page = await get({ refSessionId: 'sm', messageId: 'longOld', offset, limit: '257' });
    assert.equal(page.status, 200);
    assembled += page.jsonBody.content;
    offset = page.jsonBody.hasMore ? page.jsonBody.nextOffset : 0;
  } while (offset);
  assert.equal(assembled, text);

  const host = { authorization: 'Bearer host-token', 'x-hub-host-id': 'a' };
  const { jsonBody: { message } } = await submit('Look up my previous phase', sessionId);
  const query = { superMasterSessionId: sessionId, sourceMessageId: message.messageId, refSessionId: 'sm' };
  assert.equal((await get({ ...query, sourceMessageId: 'forged' }, host)).status, 403);
  assert.equal((await get(query, { ...host, 'x-hub-host-id': 'b' })).status, 403);
  assert.equal((await get(query, host)).status, 200);
  await store.updateSession('sm', { memberId: 'someone-else' });
  assert.equal((await get(query, host)).status, 403);
  assert.equal((await get(query)).status, 403);
});

test('Super Master reads same-owner direct message links without falling back to Group ACLs', async (t) => {
  const { store, headers, submit } = await fixture(t);
  for (const [sessionId, memberId, kind] of [
    ['direct', 'owner', 'direct'], ['foreign', 'other', 'direct'], ['group', 'owner', 'room'],
  ]) {
    await store.createSession({ sessionId, memberId, kind, hostId: 'b', participants: ['a', 'b'] });
    await store.appendMessage(sessionId, msg('linked', 'assistant', `Reply from ${sessionId}`));
  }
  await store.appendMessage('direct', { ...msg('hidden', 'assistant', 'Internal'), hidden: true });
  const { jsonBody: { message } } = await submit('Read this: /?session=direct&msg=linked');
  const host = { authorization: 'Bearer host-token', 'x-hub-host-id': 'a' };
  const scope = { superMasterSessionId: 'sm', sourceMessageId: message.messageId };
  const get = (query, actor = host, sessionId = 'sm') => handleReadPeerReferences({
    params: { sessionId }, query: { ...scope, ...query }, headers: actor,
  });
  const { WebAgentHubBridge } = await import('../../adapters/shared/bridge.mjs');
  const bridge = Object.assign(Object.create(WebAgentHubBridge.prototype), {
    _hubApiRequest: async (method, path) => {
      assert.equal(method, 'GET');
      const url = new URL(path, 'https://hub.example.test');
      const { status, jsonBody } = await handleReadPeerReferences({
        params: { sessionId: url.pathname.split('/').at(-2) }, query: url.searchParams, headers: host,
      });
      return { ok: status < 400, httpStatus: status, data: jsonBody };
    },
  });
  const tool = bridge.buildSuperMasterToolSpecs({ sessionId: 'sm', sourceMessageId: message.messageId })
    .find((spec) => spec.name === 'read_session_reference');
  const page = await tool.execute({ refSessionId: 'direct', messageId: 'linked' });
  assert.equal(page.httpStatus, 200);
  assert.equal(page.mode, 'message_page');
  assert.equal(page.content, 'Reply from direct');
  const list = await get({ refSessionId: 'direct' }, headers);
  assert.equal(list.status, 200);
  assert.equal(list.headers['Cache-Control'], 'no-store');
  assert.equal(list.jsonBody.mode, 'messages_index');
  assert.deepEqual(list.jsonBody.messages.map((item) => item.messageId), ['linked']);
  for (const actor of [host, headers]) {
    assert.equal((await get({ refSessionId: 'foreign', messageId: 'linked' }, actor)).status, 403);
    assert.equal((await get({ refSessionId: 'direct', messageId: 'linked' }, actor, 'group')).status, 403);
  }
  assert.equal((await get({ refSessionId: 'direct', sourceMessageId: 'forged' })).status, 403);
  assert.equal((await get({ refSessionId: 'direct', messageId: 'hidden' })).status, 404);
});

test('phase directory orders all accessible archives and does not expose excluded sessions or links', async (t) => {
  const { store, headers } = await fixture(t);
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'owner' }, { memberId: 'family', role: 'family' }]);
  await store.saveAgentNode({ ...(await store.getAgentNode('a')), allowedMembers: ['owner', 'family'] });
  const memberHeaders = { cookie: buildSessionCookie(signSessionToken('family'), { secure: false }).split(';')[0] };
  await store.updateSession('sm', { memberId: 'family', createdAt: '2026-12-17T00:00:00Z', previousSessionId: 'newer' });
  const excluded = {
    foreign: { memberId: 'owner' },
    verifier: { sessionRole: 'super_master_verifier' },
    hidden: { hidden: true },
    workOrder: { workOrderId: 'task' },
    routed: { sessionRole: ROUTED_FOLLOWUP_ROLE },
    room: { kind: 'room' },
    revoked: { hostId: 'b' },
    sibling: { archivedAt: '' },
    direct: { isSuperMaster: false },
  };
  for (const [sessionId, patch] of Object.entries({
    detached: { nextSessionId: 'foreign' },
    older: { previousSessionId: 'hidden', nextSessionId: 'newer', archivedAt: '2026-12-13T00:00:00Z' },
    newer: { previousSessionId: 'older', nextSessionId: 'sm', archivedAt: '2026-12-16T00:00:00Z' },
    ...excluded,
  })) {
    await store.createSession({ sessionId, memberId: 'family', hostId: 'a', isSuperMaster: true });
    await store.updateSession(sessionId, { createdAt: '2026-12-11T00:00:00Z', archivedAt: '2026-12-12T00:00:00Z', ...patch });
    await store.appendMessage(sessionId, msg('note', 'user', 'Unique phase keyword'));
  }
  await store.updateSession('detached', { title: 'Updated old archive' });
  const get = (query, actor = memberHeaders, sessionId = 'sm') => handleReadPeerReferences({
    params: { sessionId }, headers: actor, query,
  });
  const directory = await get({ listPhases: '1' });
  assert.equal(directory.status, 200);
  assert.equal(directory.headers['Cache-Control'], 'no-store');
  const { mode, currentSessionId, phases } = directory.jsonBody;
  assert.equal(mode, 'phases_index');
  assert.equal(currentSessionId, 'sm');
  assert.deepEqual(phases.map((p) => [p.sessionId, p.previousSessionId, p.nextSessionId, p.isCurrent]), [
    ['sm', 'newer', null, true], ['newer', 'older', 'sm', false], ['older', null, 'newer', false], ['detached', null, null, false],
  ]);
  assert.equal(phases[3].title, 'Updated old archive');
  assert.equal(phases[3].messageCount, 1);
  assert.ok(phases[3].createdAt && phases[3].archivedAt && phases[3].updatedAt);
  assert.equal((await get({ listPhases: '1' }, headers)).status, 403, 'owner role cannot read another member’s phases');
  assert.equal((await get({ listPhases: '1' }, {})).status, 401);
  const search = await get({ query: 'unique keyword' });
  assert.deepEqual(search.jsonBody.matches.map((m) => m.refSessionId), ['newer', 'older', 'detached']);
  for (const id of Object.keys(excluded)) {
    assert.equal((await get({ query: 'keyword', refSessionId: id })).status, 403, id);
    if (id !== 'sibling') assert.equal((await get({ listPhases: '1' }, memberHeaders, id)).status, 403, id);
  }
  assert.equal((await get({ refSessionId: 'older' })).jsonBody.messages[0].messageId, 'note');
  assert.equal((await get({ refSessionId: 'detached', messageId: 'note' })).jsonBody.content, 'Unique phase keyword');
  const archivedDirectory = await get({ listPhases: '1' }, memberHeaders, 'older');
  assert.deepEqual(archivedDirectory.jsonBody.phases.map((p) => p.sessionId), ['newer', 'older', 'detached']);
});

for (const transition of ['manual', 'reset']) {
  test(`real ${transition} rollover ranks the active phase first in the directory and capped search`, async (t) => {
    const { store, headers, rollover } = await fixture(t);
    const previousId = 'a-phase';
    await store.createSession({ sessionId: previousId, memberId: 'owner', hostId: 'a', isSuperMaster: true });
    await store.appendMessage(previousId, msg('old-hit', 'assistant', 'Shared keyword from the archive'));
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const archiveDelay = transition === 'manual' ? 0 : 25;
    const createSession = store.createSession.bind(store);
    t.mock.method(store, 'createSession', async (options) => {
      const session = await createSession(options);
      if (options.previousSessionId === previousId) t.mock.timers.tick(archiveDelay);
      return session;
    });
    const result = await (transition === 'manual' ? rollover(previousId)
      : handleSuperMasterReset(req({ sessionId: previousId }, headers)));
    assert.equal(result.status, 201);
    const { session, previousSession } = result.jsonBody;
    assert.equal(Date.parse(previousSession.archivedAt) - Date.parse(session.createdAt), archiveDelay);
    await store.appendMessage(session.sessionId, msg('new-hit', 'assistant', 'Shared keyword from the active phase'));

    const get = (query) => handleReadPeerReferences({ params: { sessionId: session.sessionId }, headers, query });
    const directory = await get({ listPhases: '1' });
    const limited = await get({ query: 'shared keyword', limit: '1' });
    assert.deepEqual({
      phases: directory.jsonBody.phases.map(({ sessionId, isCurrent }) => [sessionId, isCurrent]),
      hits: limited.jsonBody.matches.map(({ messageId, isCurrentPhase }) => [messageId, isCurrentPhase]),
      truncated: limited.jsonBody.truncated,
    }, {
      phases: [[session.sessionId, true], [previousId, false]],
      hits: [['new-hit', true]],
      truncated: true,
    });
  });
}

test('existing shared tool searches multilingual phases and uses exact hit IDs to retrieve originals', async (t) => {
  const { store, submit } = await fixture(t);
  await store.createSession({ sessionId: 'archive', memberId: 'owner', hostId: 'b', isSuperMaster: true });
  await store.updateSession('archive', { archivedAt: '2026-12-12T00:00:00Z' });
  await store.appendMessage('sm', msg('current', 'user', '发布: ROLLBACK'));
  const full = `${'😀旧'.repeat(160)}发布 RollBack rollback ${'后文'.repeat(150)}`;
  await store.appendMessage('archive', msg('long', 'assistant', full));
  await store.appendMessage('archive', msg('only-one-term', 'assistant', '发布'));
  await store.appendMessage('archive', { ...msg('hidden-hit', 'assistant', '发布 rollback'), hidden: true });
  const { jsonBody: { message } } = await submit('Find the phase decision');
  const host = { authorization: 'Bearer host-token', 'x-hub-host-id': 'a' };
  const { WebAgentHubBridge } = await import('../../adapters/shared/bridge.mjs');
  const bridge = Object.assign(Object.create(WebAgentHubBridge.prototype), {
    _hubApiRequest: async (method, path) => {
      assert.equal(method, 'GET');
      const { status, jsonBody, headers } = await handleReadPeerReferences({
        params: { sessionId: 'sm' }, url: `https://hub.example.test${path}`, headers: host,
      });
      if (status === 200) assert.equal(headers['Cache-Control'], 'no-store');
      return { ok: status < 400, httpStatus: status, data: jsonBody };
    },
  });
  const tool = bridge.buildSuperMasterToolSpecs({ sessionId: 'sm', sourceMessageId: message.messageId })
    .find((spec) => spec.name === 'read_session_reference');
  const directory = await tool.execute({ listPhases: true });
  assert.deepEqual(directory.phases.map((p) => p.sessionId), ['sm', 'archive']);
  const query = '发布 \t ROLLBACK';
  const search = await tool.execute({ query });
  assert.equal(search.mode, 'search_results');
  assert.equal(search.searchedPhaseCount, 2);
  assert.equal(search.scannedMessageCount, 5);
  assert.equal(search.truncated, false);
  assert.deepEqual(search.matches.map((hit) => [hit.refSessionId, hit.messageId, hit.isCurrentPhase, hit.matchCount]),
    [['sm', 'current', true, 2], ['archive', 'long', false, 3]]);
  const [current, archive] = search.matches;
  assert.match(archive.snippet, /^….*发布 RollBack rollback .*…$/u);
  assert.ok(Buffer.byteLength(archive.snippet) <= 320);
  assert.ok(archive.snippet.isWellFormed());
  assert.equal(archive.phaseArchivedAt, '2026-12-12T00:00:00Z');
  for (const [filter, expected] of [
    [{ role: 'assistant' }, ['long']],
    [{ includeCurrent: false }, ['long']],
    [{ refSessionId: 'archive' }, ['long']],
    [{ refSessionId: 'sm', role: 'assistant' }, []],
  ]) {
    const result = await tool.execute({ query, ...filter });
    assert.deepEqual(result.matches.map((hit) => hit.messageId), expected);
    if (filter.refSessionId || filter.includeCurrent === false) assert.equal(result.searchedPhaseCount, 1);
  }
  assert.equal((await tool.execute({ refSessionId: current.refSessionId, messageId: current.messageId })).content, '发布: ROLLBACK');
  assert.equal((await tool.execute({ refSessionId: archive.refSessionId, messageId: archive.messageId })).content, full);
  for (const invalid of [{ query: '' }, { query: ' \t ' }, { query: '字'.repeat(201) }, { query, role: 'tool' },
    { query, includeCurrent: 'maybe' }, { query, limit: 0 }]) {
    assert.equal((await tool.execute(invalid)).httpStatus, 400);
  }
  await store.updateSession('sm', { runnerEpoch: 2 });
  assert.equal((await tool.execute({ query })).httpStatus, 403, 'stale host turn cannot search history');
});

test('phase search reports phase, per-phase, total-message, result and payload caps', async (t) => {
  const { store, headers } = await fixture(t);
  for (let i = 0; i < 13; i++) {
    const id = `phase-${i}`;
    await store.createSession({ sessionId: id, memberId: 'owner', hostId: 'a', isSuperMaster: true });
    await store.updateSession(id, { archivedAt: new Date(Date.UTC(2026, 11, 14 - i)).toISOString() });
  }
  const search = async (filters) => {
    const res = await handleReadPeerReferences({ params: { sessionId: 'sm' }, headers, query: { query: 'needle', ...filters } });
    assert.equal(res.status, 200);
    return res.jsonBody;
  };
  const phaseLimited = await search({});
  assert.equal(phaseLimited.searchedPhaseCount, 12);
  assert.equal(phaseLimited.truncated, true);
  for (const sessionId of ['sm', 'phase-0', 'phase-1']) {
    for (let i = 0; i < 221; i++) {
      await store.appendMessage(sessionId, msg(`note-${i}`, 'user', 'needle'));
    }
  }
  const query = 'missing';
  const all = await search({ query });
  assert.equal(all.searchedPhaseCount, 3);
  assert.equal(all.scannedMessageCount, 600);
  assert.equal(all.truncated, true);
  const onePhase = await search({ query, refSessionId: 'phase-0' });
  assert.equal(onePhase.scannedMessageCount, 220);
  assert.equal(onePhase.truncated, true);
  const defaultLimit = await search({ refSessionId: 'sm' });
  assert.equal(defaultLimit.matches.length, 12);
  assert.equal(defaultLimit.truncated, true);
  const hitLimit = await search({ refSessionId: 'sm', limit: 50 });
  assert.equal(hitLimit.matches.length, 25);
  assert.equal(hitLimit.truncated, true);
  for (let i = 0; i < 25; i++) {
    await store.appendMessage('phase-12', msg(`low-${i}`, 'user', `needle${'\0'.repeat(340)}`));
  }
  const payload = await search({ refSessionId: 'phase-12', limit: 25 });
  assert.ok(payload.matches.length > 0 && payload.matches.length < 25);
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= 16 * 1024);
  assert.equal(payload.truncated, true);
});

test('coordinator hard caps trigger automatic phase rollover at 180K context or 60 API calls even with nativeContext', async (t) => {
  const { coordinatorContextSwitchReason } = require('../src/lib/coordinatorContext');
  const { rolloverCoordinatorAfterTurn } = require('../src/lib/coordinatorPhase');
  const { store } = await fixture(t);
  const sdkHost = { hostId: 'a', adapterType: 'copilot-cli', controlPlane: { sdkAvailable: true } };
  await store.upsertHost({ ...sdkHost, status: 'online', capabilities: ['super_master'] });
  await store.updateSession('sm', { nativeContextSessionId: 'sdk-ctx-1' });

  // Below both hard caps with nativeContext active -> stays on current phase.
  await store.appendMessage('sm', {
    messageId: 'm_cap_1', turnId: 't_cap_1', role: 'assistant', content: 'ok', hidden: true,
    reasoningMeta: { apiCalls: 59, peakContextTokens: 179_999 },
  });
  let current = await store.getSession('sm');
  assert.equal(current.sessionApiCalls, 59);
  assert.equal(current.contextPeakTokens, 179_999);
  assert.equal(coordinatorContextSwitchReason(current, [], sdkHost), '');

  // Hitting 60 API calls (including hidden background wakes) forces api_call_hard_cap rollover.
  await store.appendMessage('sm', {
    messageId: 'm_cap_2', turnId: 't_cap_2', role: 'assistant', content: 'ok', hidden: true,
    reasoningMeta: { apiCalls: 1, peakContextTokens: 120_000 },
  });
  current = await store.getSession('sm');
  assert.equal(coordinatorContextSwitchReason(current, [], sdkHost), 'api_call_hard_cap');
  const phase1 = await rolloverCoordinatorAfterTurn(store, current);
  assert.equal(phase1?.automatic, true);
  assert.equal(phase1?.reason, 'api_call_hard_cap');
  const next1 = await store.getSession(phase1.sessionId);
  assert.equal(next1.sessionApiCalls || 0, 0);
  assert.equal(next1.contextPeakTokens || 0, 0);

  // Hitting 180K peakContextTokens forces context_hard_cap rollover even with 1 API call.
  await store.updateSession(next1.sessionId, { nativeContextSessionId: 'sdk-ctx-2' });
  await store.appendMessage(next1.sessionId, {
    messageId: 'm_cap_3', turnId: 't_cap_3', role: 'assistant', content: 'large',
    reasoningMeta: { apiCalls: 1, peakContextTokens: 180_000 },
  });
  const current2 = await store.getSession(next1.sessionId);
  assert.equal(coordinatorContextSwitchReason(current2, [], sdkHost), 'context_hard_cap');
  const phase2 = await rolloverCoordinatorAfterTurn(store, current2);
  assert.equal(phase2?.automatic, true);
  assert.equal(phase2?.reason, 'context_hard_cap');
});

test('failed/breached coordinator turns persist apiCalls and peakContextTokens and trigger hard-cap rollover', async (t) => {
  const { store, submit, reply } = await fixture(t);
  await store.updateSession('sm', { nativeContextSessionId: '' });
  const failedTurn = await submit('Run long task');
  const failRes = await reply(failedTurn.jsonBody.turnId, 'a', 'aborted by cap', 'sm', {
    role: 'system', status: 'failed',
    turnTelemetry: { apiCalls: 60, peakContextTokens: 185_000 },
  });
  assert.equal(failRes.status, 201);
  assert.equal(failRes.jsonBody.message.reasoningMeta?.apiCalls, 60);
  assert.equal(failRes.jsonBody.message.reasoningMeta?.peakContextTokens, 185_000);
  assert.equal(failRes.jsonBody.phaseChange?.reason, 'context_hard_cap');
});

test('completion retries on a migrated host return the committed message without duplicates', async (t) => {
  const { store, submit, switchHost, reply } = await fixture(t);
  await switchHost('b');
  const turn = await submit('Complete exactly once');
  const first = await reply(turn.jsonBody.turnId, 'b', 'Committed result');
  const retry = await reply(turn.jsonBody.turnId, 'b', 'Committed result');
  assert.equal(first.status, 201);
  assert.equal(retry.status, 201);
  assert.equal(first.jsonBody.message.messageId, retry.jsonBody.message.messageId);
  assert.equal((await store.listMessages('sm')).filter((m) => m.content === 'Committed result').length, 1);
});

test('fresh idle heartbeat reconciles absorbed steering failures without discarding instructions', async (t) => {
  const { submit, legacySteer, reply, store, compact } = await fixture(t);
  const original = await submit('Original instruction');
  const steer = await legacySteer('Steering instruction');
  await reply(original.jsonBody.turnId, 'a', 'Runtime failed', 'sm', { role: 'system', status: 'failed' });
  assert.ok((await store.getSession('sm')).superMasterActiveTurns[steer.jsonBody.turnId]);
  assert.equal((await compact()).status, 409);
  await store.ackPendingTurn('a', steer.jsonBody.turnId);
  store.hosts.get('a').lastSeenAt = new Date(Date.now() + 1000).toISOString();
  store.hosts.get('a').workspaceTree = [{ sessions: [{ sessionId: 'sm', busy: false }] }];
  store.hosts.get('a').busy = true;
  store.hosts.get('a').activeTurnsCount = 1;
  assert.equal((await compact()).status, 409);
  store.hosts.get('a').busy = false;
  store.hosts.get('a').activeTurnsCount = 0;
  const now = Date.now();
  await recoverHostQueues(store, 'a', { activeSessionIds: [], activeTurnIds: [], now, orphanIdleConfirmMs: 1 });
  assert.equal((await compact()).status, 409);
  await recoverHostQueues(store, 'a', { activeSessionIds: [], activeTurnIds: [], now: now + 2, orphanIdleConfirmMs: 1 });
  const next = await compact();
  assert.equal(next.status, 201);
  assert.match(JSON.stringify(next.jsonBody.session.compactCheckpoint), /Original instruction/);
  assert.match(JSON.stringify(next.jsonBody.session.compactCheckpoint), /Steering instruction/);
});

test('fallback-steer completion remains accepted after its original turn fails on a migrated host', async (t) => {
  const { submit, legacySteer, reply, store, switchHost } = await fixture(t);
  await switchHost('b');
  const original = await submit('Original');
  const steer = await legacySteer('Fallback steer');
  await reply(original.jsonBody.turnId, 'b', 'Cancelled for fallback', 'sm', { role: 'system', status: 'failed' });
  assert.ok((await store.getSession('sm')).superMasterActiveTurns[steer.jsonBody.turnId]);
  assert.equal((await reply(steer.jsonBody.turnId, 'b', 'Fallback completed')).status, 201);
});

test('archived sends do not expose a successor owned by another member', async (t) => {
  const { store, submit } = await fixture(t);
  const next = await store.createSession({ sessionId: 'legacy-next', memberId: 'owner', hostId: 'a', isSuperMaster: true });
  await store.updateSession('sm', { archivedAt: new Date().toISOString(), nextSessionId: next.sessionId });
  await store.updateSession(next.sessionId, { memberId: 'another' });
  const result = await submit('Must not cross successor ownership');
  assert.equal(result.status, 403);
  assert.equal(result.jsonBody.nextSessionId, undefined);
  assert.equal((await store.listMessages(next.sessionId)).length, 0);
  assert.equal((await store.listPendingTurns('a')).length, 0);
});

test('archived sends recheck revoked successor host access for the same member', async (t) => {
  const { store } = await fixture(t);
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'member1', role: 'family', allowedHosts: ['a'], workspaceKey: 'member1' },
  ]);
  await store.saveAgentNode({ agentId: 'a', adapterType: 'copilot-cli', allowedMembers: ['member1'] });
  await store.saveAgentNode({ agentId: 'b', adapterType: 'copilot-cli', allowedMembers: ['other'] });
  await store.createSession({ sessionId: 'old', memberId: 'member1', hostId: 'a', isSuperMaster: true });
  await store.createSession({ sessionId: 'next', memberId: 'member1', hostId: 'b', isSuperMaster: true, previousSessionId: 'old' });
  await store.updateSession('old', { archivedAt: new Date().toISOString(), nextSessionId: 'next', rolloverTargetId: 'next' });
  const headers = { cookie: buildSessionCookie(signSessionToken('member1'), { secure: false }).split(';')[0] };
  for (const sessionId of ['old', 'next']) {
    const result = await handleSubmitTurn(req({ prompt: 'Access denied' }, headers, { sessionId }));
    assert.equal(result.status, 403);
  }
  assert.equal((await store.listPendingTurns('b')).length, 0);
});

test('offline Super Master transparently fails over with history, a persisted Chinese notice and durable delivery', async (t) => {
  const { store, submit, sent } = await fixture(t);
  await store.appendMessage('sm', msg('old', 'user', 'Unfinished before offline'));
  store.hosts.get('a').lastSeenAt = '2000-01-01T00:00:00Z';
  store.hosts.get('b').activeTurnsCount = 3;
  const result = await submit();
  assert.equal(result.status, 202);
  assert.equal(result.jsonBody.session.hostId, 'c');
  assert.match(result.jsonBody.systemMessages[0].content, /自动切换至 Host c/);
  const turn = sent.find((e) => e.type === 'turn.start');
  assert.equal(turn.hostId, 'c');
  assert.match(turn.payload.prompt, /Unfinished before offline/);
  assert.equal((await store.listPendingTurns('a')).length, 0);
  assert.equal((await store.listPendingTurns('c')).length, 1);
});

test('all-hosts-offline retains the instruction and exposes an honest recovery notice', async (t) => {
  const { store, submit } = await fixture(t);
  for (const host of store.hosts.values()) host.lastSeenAt = '2000-01-01T00:00:00Z';
  const result = await submit('Never lose this');
  assert.equal(result.status, 202);
  assert.equal(result.jsonBody.session.hostId, 'a');
  assert.match(result.jsonBody.systemMessages[0].content, /暂无健康在线/);
  assert.ok((await store.listMessages('sm')).some((m) => m.content === 'Never lose this'));
  assert.equal((await store.listPendingTurns('a')).length, 1);
});

function failRealtimeOnA(store) {
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const event = JSON.parse(options.body);
    if (event.type !== 'turn.start' || event.hostId !== 'a') return fetch(url, options);
    await store.upsertHost({ hostId: 'a', status: 'unreachable' });
    return { ok: false, status: 503, text: async () => 'Unavailable' };
  };
}

test('realtime failure fails over only when current health also becomes unreachable, not on shared PubSub fallback', async (t) => {
  const { store, submit, reply } = await fixture(t);
  failRealtimeOnA(store);
  const moved = await submit('Dispatch during host failure');
  assert.equal(moved.jsonBody.session.hostId, 'b');
  assert.equal(moved.jsonBody.realtimeDispatched, true);
  assert.equal((await store.listPendingTurns('a')).length, 0);
  assert.equal((await store.listMessages('sm')).filter((m) => m.role === 'user').length, 1);
  const retry = await filterQueuePendingTurns(store, await store.listPendingTurns('b'));
  assert.deepEqual(retry.map((row) => row.turnId), [moved.jsonBody.turnId]);
  assert.match(retry[0].envelope.payload.prompt, /mode="warm_start" transition_kind="cross_host_handover" reason="dispatch_failover"/);
  assert.equal(retry[0].envelope.payload.prompt.split('Dispatch during host failure').length, 2);
  assert.equal((await reply(moved.jsonBody.turnId, 'b')).status, 201);
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const stayed = await submit('Storage fallback');
  assert.equal(stayed.jsonBody.session.hostId, 'b');
  assert.equal(stayed.jsonBody.realtimeDispatched, false);
});

test('terminal backup denial retires the undelivered registration without starting the command', async (t) => {
  const { store, submit, sent, compact } = await fixture(t);
  failRealtimeOnA(store);
  const backup = await store.getAgentNode('b');
  const remove = store.deletePendingTurnsForSession.bind(store);
  t.mock.method(store, 'deletePendingTurnsForSession', async (...args) => {
    await store.saveAgentNode({ ...backup, enabled: false });
    return remove(...args);
  }, { times: 1 });
  const result = await submit('No delivery after revocation');
  const { turnId } = result.jsonBody;
  assert.equal(result.status, 202);
  assert.equal(result.jsonBody.realtimeDispatched, false);
  const denied = await store.getSession('sm');
  assert.equal(denied.hostId, 'b');
  assert.match(denied.queueError, /not permitted|not authorized|no longer authorized/);
  assert.equal(denied.queueActiveTurns?.[turnId], undefined);
  assert.equal(denied.superMasterActiveTurns?.[turnId], undefined);
  await store.saveAgentNode({ ...backup, enabled: true });
  await recoverHostQueues(store, 'b', { idle: true });
  assert.deepEqual(sent.filter((e) => e.type === 'turn.start'), []);
  assert.deepEqual(await store.listPendingTurns('b'), []);
  assert.equal((await compact()).status, 201);
});

test('old-host cleanup failure after failover keeps acceptance and is retried by polling', async (t) => {
  const { store, submit, sent } = await fixture(t);
  failRealtimeOnA(store);
  t.mock.method(store, 'deletePendingTurnsForSession', async () => {
    throw Object.assign(new Error('Table unavailable'), { statusCode: 503 });
  }, { times: 1 });
  const result = await submit('Committed on B');
  assert.equal(result.status, 202);
  const { turnId } = result.jsonBody;
  await recoverHostQueues(store, 'b', { idle: true });
  assert.deepEqual(sent.filter((e) => e.type === 'turn.start').map((e) => [e.hostId, e.turnId]), [['b', turnId]]);
  assert.deepEqual(await filterQueuePendingTurns(store, await store.listPendingTurns('a')), []);
  assert.equal(await store.getPendingTurn('a', turnId), null);
  assert.ok(await store.getPendingTurn('b', turnId));
});

test('a failed notice cannot reject a committed backup outbox before heartbeat delivery', async (t) => {
  const { store, submit, sent } = await fixture(t);
  failRealtimeOnA(store);
  const append = store.appendMessage.bind(store);
  t.mock.method(store, 'appendMessage', async (id, message, options) => {
    if (message.role === 'system' && (await store.getSession(id)).hostId === 'b') {
      throw Object.assign(new Error('Notice storage unavailable'), { statusCode: 503 });
    }
    return append(id, message, options);
  });
  const result = await submit('Keep the backup receipt');
  assert.equal(result.status, 202);
  assert.equal(result.jsonBody.realtimeDispatched, false);
  assert.equal((await store.getSession('sm')).queueOutbox[0].turnId, result.jsonBody.turnId);
  await recoverHostQueues(store, 'b', { idle: true });
  await recoverHostQueues(store, 'b', { idle: true });
  assert.deepEqual(sent.filter((e) => e.type === 'turn.start').map((e) => [e.hostId, e.turnId]), [['b', result.jsonBody.turnId]]);
});

test('a late A-to-B cleanup cannot remove a new polling delivery after returning to A', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, submit, switchHost } = await fixture(t);
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  await submit('Old epoch');
  const remove = store.deletePendingTurnsForSession.bind(store);
  let accepted;
  t.mock.method(store, 'deletePendingTurnsForSession', async (...args) => {
    t.mock.timers.tick(120001);
    await store.upsertHost({ hostId: 'a', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
    assert.equal((await switchHost('a')).status, 200);
    accepted = await submit('New epoch');
    return remove(...args);
  }, { times: 1 });
  await switchHost('b');
  assert.equal(accepted.status, 202);
  const pending = await filterQueuePendingTurns(store, await store.listPendingTurns('a'));
  assert.deepEqual(pending.map((row) => [row.turnId, row.envelope.payload.runnerEpoch]), [[accepted.jsonBody.turnId, 3]]);
});

test('Stop still signals running and pending turns if the pending table is unavailable', async (t) => {
  const { store, submit, headers, sent } = await fixture(t);
  const running = (await submit('Already running')).jsonBody.turnId;
  assert.equal((await ackWake(running)).jsonBody.acked, true);
  const waiting = (await submit('Waiting for polling')).jsonBody.turnId;
  t.mock.method(store, 'deletePendingTurnsForSession', async () => {
    throw Object.assign(new Error('Table unavailable'), { statusCode: 503 });
  }, { times: 1 });
  const result = await handleStopSession(req({}, headers, { sessionId: 'sm' }));
  assert.equal(result.status, 200);
  assert.deepEqual(sent.filter((e) => e.type === 'turn.cancel').map((e) => e.turnId).sort(), [running, waiting].sort());
  assert.deepEqual(await filterQueuePendingTurns(store, await store.listPendingTurns('a')), []);
});

test('Stop after the failover commit fences both polling and realtime delivery on the backup', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, submit, headers, sent } = await fixture(t);
  failRealtimeOnA(store);
  const remove = store.deletePendingTurnsForSession.bind(store);
  let stopped;
  t.mock.method(store, 'deletePendingTurnsForSession', async (...args) => {
    assert.equal((await store.getSession('sm')).hostId, 'b');
    t.mock.timers.tick(120001);
    stopped = await handleStopSession(req({}, headers, { sessionId: 'sm' }));
    return remove(...args);
  }, { times: 1 });
  const result = await submit('Stop on B').catch((error) => error);
  assert.equal(stopped.status, 200);
  const poll = await handleListPendingTurns(req({}, { authorization: 'Bearer host-token', 'x-hub-host-id': 'b' }));
  assert.deepEqual(poll.jsonBody.pendingTurns.map((row) => row.turnId), []);
  assert.deepEqual(sent.filter((e) => e.type === 'turn.start'), []);
  if (result instanceof Error) throw result;
});

test('native context exceeds 1,000 messages and 2 MiB without rotating until manual compaction', async (t) => {
  const { store, submit, reply, compact, sent, headers } = await fixture(t);
  const initial = await submit('Start the runner');
  await reply(initial.jsonBody.turnId, 'a', 'Ready', 'sm', {
    nativeContext: true, externalSessionId: 'native-session',
  });
  const content = 'x'.repeat(2100);
  for (let i = 0; i < 1001; i++) {
    await store.appendMessage('sm', msg(`history-${i}`, 'assistant', content));
  }
  const attachment = { name: 'evidence.txt', url: 'https://example.test/evidence.txt' };
  await store.appendMessage('sm', {
    messageId: 'unanswered', role: 'user', turnId: 'unanswered-turn',
    content: 'Keep this unanswered message', attachments: [attachment],
  });
  const before = await store.getSession('sm');
  assert.ok(before.contextMessages > 1000);
  assert.ok(before.contextBytes > 2 * 1024 * 1024);
  // A quoted send stays in this phase rather than triggering the independent phase rollover.
  const submitInPhase = (prompt) => handleSubmitTurn(req({ prompt, replyToMessageId: 'unanswered' }, headers, { sessionId: 'sm' }));
  const next = await submitInPhase('Continue');
  assert.equal(next.status, 202);
  assert.equal(next.jsonBody.session.sessionId, 'sm');
  assert.equal((await store.getSession('sm')).runnerEpoch, 1);
  assert.ok(!(await store.listMessages('sm')).some((message) => message.compactMeta));
  assert.equal(sent.filter((event) => event.type === 'turn.start').length, 2);
  assert.equal(sent.filter((event) => event.type === 'turn.start').at(-1).payload.nativeContextSessionId, 'native-session');
  await reply(next.jsonBody.turnId, 'a', 'Continued', 'sm', {
    nativeContext: true, externalSessionId: 'native-session',
  });
  const compacted = await compact();
  assert.equal(compacted.status, 201);
  assert.equal(compacted.jsonBody.session.runnerEpoch, 2);
  assert.deepEqual(compacted.jsonBody.message.compactMeta, { runnerEpoch: 2, reason: 'manual' });
  assert.match(compacted.jsonBody.notice, /已临时重建执行会话.*历史消息与队列完整保留/);
  assert.equal(compacted.jsonBody.message.content, compacted.jsonBody.notice);
  assert.deepEqual((await store.getMessage('sm', 'unanswered')).attachments, [attachment]);
  assert.match(JSON.stringify(compacted.jsonBody.session.compactCheckpoint), /Keep this unanswered message/);
  await submitInPhase('Resume after manual compaction');
  const prompt = sent.filter((e) => e.type === 'turn.start').at(-1).payload.prompt;
  assert.match(prompt, /mode="warm_start" transition_kind="same_host_checkpoint" reason="manual"/);
  assert.match(prompt, /Warm-start context · Same-host in-place checkpoint rebuild/);
});

const nativeContextLoss = { role: 'system', status: 'failed', failurePhase: 'native_context', zeroSideEffect: true };

test('native context loss opens a new idle Chief phase and transparently routes the next input', async (t) => {
  const { store, submit, reply, sent } = await fixture(t);
  const first = await submit('Bind native context');
  await reply(first.jsonBody.turnId, 'a', 'Ready', 'sm', { nativeContext: true, externalSessionId: 'native-original' });
  const next = await submit('Lose native context proof on closeout');
  const completed = await reply(next.jsonBody.turnId, 'a', 'Finished without native proof');
  const change = completed.jsonBody.phaseChange;
  assert.deepEqual(change, { previousSessionId: 'sm', sessionId: change?.sessionId,
    automatic: true, reason: 'native_checkpoint_recovery' });
  assert.ok(change.sessionId && change.sessionId !== 'sm');
  assert.ok((await store.getSession('sm')).archivedAt);
  assert.ok(await store.getMessage('sm', completed.jsonBody.message.messageId));
  assert.equal((await reply(next.jsonBody.turnId, 'a', 'Duplicate callback')).jsonBody.message.messageId,
    completed.jsonBody.message.messageId);
  const [notice] = (await store.listMessages(change.sessionId)).filter((message) => message.resetMeta);
  assert.match(notice.content, /Hub 已自动开启新阶段/);
  assert.deepEqual(notice.resetMeta, { previousSessionId: 'sm', automatic: true, reason: 'native_checkpoint_recovery' });
  const resumed = await submit('Send from a stale Chief tab');
  assert.equal(resumed.jsonBody.message.sessionId, change.sessionId);
  assert.deepEqual(resumed.jsonBody.phaseChange, change);
  assert.deepEqual(sent.find((e) => e.type === 'session.phase.changed').payload, change);
  assert.equal(sent.filter((e) => e.type === 'turn.start' && e.sessionId === change.sessionId).length, 1);
});

test('native context gives the replacement epoch a turn before applying legacy pressure', async (t) => {
  const { store, submit, reply, compact, sent } = await fixture(t);
  const initial = await submit('Bind the original runner');
  await reply(initial.jsonBody.turnId, 'a', 'Ready', 'sm', { nativeContext: true, externalSessionId: 'native-original' });
  assert.equal((await compact()).jsonBody.runnerEpoch, 2);
  for (let i = 0; i < 41; i++) {
    await store.appendMessage('sm', msg(`transition-${i}`, 'assistant', 'x'.repeat(2048)));
  }
  const fresh = await submit('Bind the replacement');
  assert.equal(sent.filter((event) => event.type === 'turn.start').at(-1).payload.runnerEpoch, 2);
  assert.equal((await store.listMessages('sm')).filter((message) => message.compactMeta).length, 1);
  assert.equal((await reply(initial.jsonBody.turnId, 'a', 'Late', 'sm', {
    nativeContext: true, externalSessionId: 'native-original',
  })).status, 409);

  const closed = await reply(fresh.jsonBody.turnId, 'a', 'Ready without SDK proof');
  const { sessionId, reason } = closed.jsonBody.phaseChange;
  assert.equal(reason, 'legacy_pressure');
  await submit('Legacy path after the first unverified closeout', sessionId);
  const legacy = sent.filter((event) => event.type === 'turn.start').at(-1);
  assert.equal(legacy.sessionId, sessionId);
  assert.equal(legacy.payload.runnerEpoch, 1);
});

test('a waiting Chief input keeps its session and gets a checkpoint notice when native proof is lost', async (t) => {
  const { store, submit, reply, headers, sent } = await fixture(t);
  const running = await submit('Current turn');
  await store.updateSession('sm', { nativeContextSessionId: 'native-old' });
  const accepted = await handleSessionQueue(req({ prompt: 'Preserve the next input', clientItemId: 'checkpoint-fifo' },
    headers, { sessionId: 'sm' }), { operation: 'POST' });
  assert.equal(accepted.status, 201);
  assert.equal(accepted.jsonBody.queuedTurns.length, 1);
  const completed = await reply(running.jsonBody.turnId, 'a', 'Context proof lost');
  assert.equal(completed.jsonBody.phaseChange, undefined);
  const session = await store.getSession('sm');
  assert.equal(session.runnerEpoch, 2);
  assert.ok(!session.archivedAt && !session.nextSessionId);
  const messages = await store.listMessages('sm', 20);
  const checkpoint = messages.find((message) => message.compactMeta?.reason === 'native_checkpoint_recovery');
  assert.match(checkpoint?.content || '', /已临时重建执行会话.*可开启新阶段/);
  assert.equal(messages.filter((message) => message.content === 'Preserve the next input').length, 1);
  const starts = sent.filter((event) => event.type === 'turn.start');
  assert.deepEqual(starts.map((event) => [event.sessionId, event.payload.runnerEpoch]), [['sm', 1], ['sm', 2]]);
});

async function registerBackgroundTurn(store, turnId, hidden = true) {
  const source = await store.appendMessage('sm', {
    role: 'system', hidden, messageId: turnId.replace(/^t_/, 'm_'),
    superMasterVerificationMeta: {
      kind: turnId.startsWith('t_triage_handback_') ? 'lead_triage_handback' : 'work_order_followup',
    },
  });
  await withSuperMasterLease(store, 'sm', (session) =>
    recordSuperMasterDelivery(store, session, source, turnId, 'queue', { registerQueueActive: true }));
}

for (const [parentId, retirement] of [
  ['t_followup_idle', 'idle'],
  ['t_followup_batch_idle', 'idle'],
  ['t_triage_handback_idle', 'idle'],
  ['t_triage_handback_cancelled', 'silent cancellation'],
  ['t_followup_patrol', 'patrol'],
]) {
  test(`receiptless background wake: ${parentId} (${retirement}) releases native Steer only after confirmed idle`, async (t) => {
    const { store, headers, sent } = await fixture(t);
    await registerBackgroundTurn(store, parentId, !parentId.startsWith('t_followup_batch_'));
    const submit = (body) => handleSubmitTurn(req(body, headers, { sessionId: 'sm' }));
    const steer = await submit({ prompt: 'Redirect this wake', executionMode: 'autopilot', deliveryMode: 'steer' });
    assert.equal(steer.status, 202);
    const starts = () => sent.filter((event) => event.type === 'turn.start');
    const [{ turnId }] = starts();
    assert.equal(starts()[0].payload.superMasterSteerParentTurnId, parentId);
    await submit({ prompt: 'Continue FIFO', deliveryMode: 'queue', clientItemId: 'fifo' });
    const started = Date.now() + 120000;
    const sweep = (offset, activity = {}) => recoverHostQueues(store, 'a', {
      now: started + offset, activeSessionIds: [], activeTurnIds: [],
      orphanIdleGraceMs: 1, orphanIdleConfirmMs: 10, ...activity,
    });
    if (retirement === 'silent cancellation') {
      const { queueActiveTurns } = await store.getSession('sm');
      queueActiveTurns[parentId].cancelRequestedAt = new Date().toISOString();
      await store.updateSession('sm', { queueActiveTurns });
    } else if (retirement === 'patrol') {
      await store.enqueuePendingTurn('a', parentId, { type: 'turn.start', sessionId: 'sm', turnId: parentId, payload: {} });
      await retireStaleWakeTurns(store, 'sm', parentId, { wasDelivered: true });
    }
    await sweep(0);
    await sweep(20);
    await sweep(40);
    let session = await store.getSession('sm');
    assert.equal(session.queueActiveTurns[parentId], undefined);
    assert.equal(session.superMasterActiveTurns[parentId], undefined);
    assert.equal(session.superMasterCompletedTurns?.[parentId], undefined);
    assert.ok(session.queueActiveTurns[turnId], 'an unacknowledged Steer is not retired with its wake');
    assert.ok(session.superMasterActiveTurns[turnId]);

    await store.ackPendingTurn('a', turnId);
    if (retirement === 'patrol') {
      await sweep(45);
      await sweep(56);
      assert.ok((await store.getSession('sm')).queueActiveTurns[turnId], 'an outstanding parent delivery prevents retirement');
      await store.ackPendingTurn('a', parentId);
    }
    await sweep(60);
    await sweep(80, { activeTurnIds: [turnId] });
    await sweep(100);
    await sweep(120, { incompleteActivity: true });
    await sweep(140);
    session = await store.getSession('sm');
    assert.ok(session.queueActiveTurns[turnId], 'activity or incomplete telemetry resets idle confirmation');
    assert.ok(session.superMasterActiveTurns[turnId]);
    assert.equal(starts().length, 1, 'FIFO waits for confirmed recovery');

    await sweep(160);
    await sweep(180);
    session = await store.getSession('sm');
    assert.equal(session.queueActiveTurns[turnId], undefined);
    assert.equal(session.superMasterActiveTurns[turnId], undefined);
    assert.equal(session.queuePaused, undefined);
    assert.equal(starts().length, 2, 'FIFO successor is dispatched once');
    assert.match(starts().at(-1).payload.prompt, /Continue FIFO$/);
    const messages = await store.listMessages('sm');
    assert.equal(messages.filter((message) => message.turnId === turnId && message.role === 'user').length, 1);
    assert.equal(messages.some((message) => message.turnId === parentId && message.role !== 'user'), false,
      'silent retirement does not fabricate a terminal receipt');
  });
}

test('Super Master: a later receipt cannot settle an acknowledged sibling on either adapter', async (t) => {
  const { store, reply, submit, sent, headers } = await fixture(t);
  for (const adapterType of ['copilot-cli', 'dsh']) {
    await store.saveAgentNode({ ...await store.getAgentNode('a'), adapterType });
    await store.upsertHost({ hostId: 'a', adapterType });
    const later = await submit('A later instruction');
    const older = `t_followup_batch_${adapterType}`;
    await registerBackgroundTurn(store, older);
    const { queueActiveTurns } = await store.getSession('sm');
    await store.updateSession('sm', { queueActiveTurns: { ...queueActiveTurns, [older]: {
      ...queueActiveTurns[older], deliveredAt: new Date(Date.now() - 120000).toISOString(),
    } } });
    const tail = `Waiting on ${adapterType}`;
    await handleSessionQueue(req({ prompt: tail, clientItemId: adapterType }, headers, { sessionId: 'sm' }), { operation: 'POST' });
    assert.equal((await reply(later.jsonBody.turnId)).status, 201);
    const pending = await store.getSession('sm');
    assert.ok(pending.superMasterActiveTurns[older]);
    assert.ok(pending.queueActiveTurns[older]);
    assert.deepEqual(pending.queuedTurns.map((item) => item.prompt), [tail]);
    assert.equal((await reply(older)).status, 201);
    const successor = sent.filter((event) => event.type === 'turn.start').at(-1);
    assert.ok(successor.payload.prompt.endsWith(tail));
    await reply(successor.turnId);
  }
});

test('Super Master: idle recovery repairs split hidden turns, preserving the interrupted input and FIFO', async (t) => {
  const { store, submit, reply, sent, headers } = await fixture(t);
  await store.updateSession('sm', { runnerEpoch: 68 });
  const first = await submit('Interrupted input');
  const ids = ['t_triage_handback_old', 't_followup_old'];
  for (const id of ids) await registerBackgroundTurn(store, id);
  const before = await store.getSession('sm');
  // Reproduce the old queue-only sweep after the worker ACKed both wakes.
  await store.updateSession('sm', { queueActiveTurns: { [first.jsonBody.turnId]: before.queueActiveTurns[first.jsonBody.turnId] } });
  const queue = (body, operation = 'RECOVER') => handleSessionQueue(req(body, headers, { sessionId: 'sm' }), { operation });
  for (let i = 0; i < 8; i++) {
    assert.equal((await queue({ prompt: `Tail ${i}`, clientItemId: `tail_${i}` }, 'POST')).status, 201);
  }
  await reply(first.jsonBody.turnId, 'a', 'Needs checkpoint', 'sm', nativeContextLoss);
  const paused = await store.getSession('sm');
  assert.equal(paused.queuePaused.reason, 'native_context');
  const resume = () => queue({ action: 'resume_interrupted', turnId: first.jsonBody.turnId });
  const now = Date.now() + 120000;
  const sweep = (offset, activeSessionIds = [], activeTurnIds = []) => recoverHostQueues(store, 'a', {
    now: now + offset, activeSessionIds, activeTurnIds,
  });
  await sweep(0);
  await sweep(30000, ['sm']);
  await sweep(60000, [], ids);
  await sweep(90000);
  assert.equal((await resume()).status, 409);
  await Promise.all([sweep(120000), sweep(120000)]);
  const healed = await store.getSession('sm');
  assert.deepEqual(healed.superMasterActiveTurns, {});
  assert.deepEqual(healed.queueActiveTurns, {});
  assert.deepEqual(healed.queuePaused, paused.queuePaused);
  assert.deepEqual(healed.queuedTurns, paused.queuedTurns);
  assert.equal(sent.filter((event) => event.type === 'turn.start').length, 1);
  assert.equal((await reply(ids[1])).status, 409);
  assert.equal((await resume()).status, 200);
  const starts = () => sent.filter((event) => event.type === 'turn.start');
  assert.equal(starts().length, 2);
  const replay = starts().at(-1);
  assert.equal(replay.payload.runnerEpoch, 69);
  assert.equal(replay.payload.sourceMessageId, first.jsonBody.message.messageId);
  assert.deepEqual((await store.getSession('sm')).queuedTurns, paused.queuedTurns);
  await reply(replay.turnId, 'a', 'Done');
  assert.ok(starts().at(-1).payload.prompt.endsWith('Tail 0'));
});

test('Super Master: a pending, leased or unobserved split wake keeps the FIFO blocked after Skip', async (t) => {
  const { store, headers, sent } = await fixture(t);
  const id = 't_followup_pending';
  await registerBackgroundTurn(store, id);
  await store.updateSession('sm', {
    queueActiveTurns: {}, queuePaused: { reason: 'native_context', interruptedTurnId: 'interrupted' },
  });
  await store.enqueuePendingTurn('a', id, { type: 'turn.start', turnId: id, sessionId: 'sm', payload: {} });
  const queue = (body, operation) => handleSessionQueue(req(body, headers, { sessionId: 'sm' }), { operation });
  await queue({ prompt: 'Keep me', clientItemId: 'tail' }, 'POST');
  assert.equal((await queue({ action: 'skip_and_continue', turnId: 'interrupted' }, 'RECOVER')).status, 200);
  const now = Date.now() + 120000;
  const sweep = (offset, extra = {}) => recoverHostQueues(store, 'a', { idle: true, now: now + offset, ...extra });
  await sweep(0);
  await sweep(30000);
  assert.ok(await store.getPendingTurn('a', id));
  await store.ackPendingTurn('a', id);
  await sweep(60000);
  await sweep(90000, { incompleteActivity: true });
  await sweep(120000);
  await store.updateSession('sm', { superMasterLease: { expiresAt: Date.now() + 60000 } });
  await sweep(150000);
  await store.updateSession('sm', { superMasterLease: null });
  await sweep(180000);
  assert.ok((await store.getSession('sm')).superMasterActiveTurns[id]);
  assert.equal(sent.filter((event) => event.type === 'turn.start').length, 0);
  await sweep(210000);
  const starts = sent.filter((event) => event.type === 'turn.start');
  assert.equal(starts.length, 1);
  assert.ok(starts[0].payload.prompt.endsWith('Keep me'));
});

test('Super Master: an orphaned visible follow-up cannot pause or impersonate a user turn', async (t) => {
  const { store, headers, sent, reply } = await fixture(t);
  const id = 't_followup_batch_idle';
  await registerBackgroundTurn(store, id, false);
  await handleSessionQueue(req({ prompt: 'Waiting', clientItemId: 'waiting' }, headers, { sessionId: 'sm' }), { operation: 'POST' });
  const now = Date.now() + 120000;
  for (const at of [now, now + 30000]) await recoverHostQueues(store, 'a', { idle: true, now: at });
  const current = await store.getSession('sm');
  assert.ok(!current.queuePaused && !current.superMasterActiveTurns[id] && !current.queueActiveTurns[id]);
  assert.ok(!current.superMasterCompletedTurns?.[id]);
  await store.updateSession('sm', { superMasterRetiredTurns: [] });
  assert.equal((await reply(id)).status, 409, 'a late wake receipt is fenced even on the initial runner');
  assert.equal(sent.filter((event) => event.type === 'turn.start').length, 1);
  assert.ok(!(await store.listMessages('sm')).some((m) => m.turnId === id && m.status === 'failed'));
});

test('Super Master: a late orphan keeps the existing user pause and its own recovery action', async (t) => {
  const { store, headers, submit, reply, sent } = await fixture(t);
  const older = (await submit('Unanswered')).jsonBody.turnId;
  await store.ackPendingTurn('a', older);
  const newer = (await submit('Interrupted')).jsonBody.turnId;
  const queued = await queueTwoUserMessages(store, headers);
  await reply(newer, 'a', 'Interrupted', 'sm', { role: 'system', status: 'failed', failurePhase: 'mid_turn' });
  const paused = (await store.getSession('sm')).queuePaused;
  assert.equal(paused.interruptedTurnId, newer);
  const now = Date.now() + 120000;
  for (const at of [now, now + 30000]) await recoverHostQueues(store, 'a', { idle: true, now: at });
  const session = await store.getSession('sm');
  assert.deepEqual(session.queuePaused, paused);
  assert.deepEqual(session.queuedTurns, queued);
  assert.equal(sent.filter((event) => event.type === 'turn.start').length, 2);
  const orphan = (await store.listMessages('sm')).find((item) => item.turnId === older && item.role === 'system');
  assert.equal(orphan.recoveryMeta.canResume, true);
  assert.equal(orphan.recoveryMeta.paused, false);
});

test('native context loss checkpoints and silently replays once ahead of the FIFO queue', async (t) => {
  const { store, submit, reply, sent, headers } = await fixture(t);
  const initial = await submit('Start the runner');
  await reply(initial.jsonBody.turnId, 'a', 'Ready', 'sm', {
    nativeContext: true, externalSessionId: 'native-session',
  });
  const lost = await submit('Recover this instruction');
  for (const [i, prompt] of ['After the retry', 'Last in queue'].entries()) {
    const queued = await handleSubmitTurn(req({ prompt, deliveryMode: 'queue', clientItemId: `tail_${i}` }, headers, { sessionId: 'sm' }));
    assert.ok(queued.status < 300);
  }
  const fail = () => reply(lost.jsonBody.turnId, 'a', 'Could not resume', 'sm', nativeContextLoss);
  const receipts = await Promise.all([fail(), fail()]);
  assert.ok(receipts.every((receipt) => receipt.status === 201 && receipt.jsonBody.nativeContextReplayed));
  const starts = () => sent.filter((event) => event.type === 'turn.start');
  assert.equal(starts().length, 3);
  const replay = starts().at(-1);
  assert.notEqual(replay.turnId, lost.jsonBody.turnId);
  assert.equal(replay.payload.runnerEpoch, 2);
  assert.equal(replay.payload.nativeContextSessionId, undefined);
  assert.equal(replay.payload.sourceMessageId, lost.jsonBody.message.messageId);
  assert.match(replay.payload.prompt, /Recover this instruction/);
  assert.match(replay.payload.prompt, /mode="warm_start" transition_kind="same_host_checkpoint" reason="native_checkpoint_recovery"/);
  const current = await store.getSession('sm');
  assert.equal(current.nativeContextSessionId, '');
  assert.equal(current.nativeContextNeedsCheckpoint, false);
  assert.equal(current.queuePaused, null);
  assert.ok(sent.some((event) => event.type === 'session.queue.updated' && event.payload.activeRunner?.runnerEpoch === 2));
  assert.match(JSON.stringify(current.compactCheckpoint), /Recover this instruction/);
  assert.deepEqual(current.queuedTurns.map((item) => item.prompt), ['After the retry', 'Last in queue']);
  const history = await store.listMessages('sm');
  assert.equal(history.filter((message) => message.role === 'user' && message.content === 'Recover this instruction').length, 1);
  assert.equal(history.some((message) => message.status === 'failed'), false);
  const completed = await reply(replay.turnId, 'a', 'Replayed successfully', 'sm', {
    nativeContext: true, externalSessionId: 'fresh-native-session',
  });
  assert.equal(completed.jsonBody.message.replyToTurnId, lost.jsonBody.turnId);
  assert.match(starts().at(-1).payload.prompt, /After the retry/);
  await reply(starts().at(-1).turnId, 'a', 'Queue item completed', 'sm', { nativeContext: true, externalSessionId: 'fresh-native-session' });
  assert.match(starts().at(-1).payload.prompt, /Last in queue/);
});

test('native context retry exhaustion pauses in Chinese and manual recover checkpoints before replay', async (t) => {
  const { store, submit, reply, sent, headers } = await fixture(t);
  const lost = await submit('Try only once automatically');
  await reply(lost.jsonBody.turnId, 'a', 'Could not resume', 'sm', nativeContextLoss);
  const starts = () => sent.filter((event) => event.type === 'turn.start');
  assert.equal(starts().length, 2);
  const replay = starts().at(-1);
  const failure = await reply(replay.turnId, 'a', 'Needs checkpoint', 'sm', nativeContextLoss);
  assert.equal(failure.status, 201);
  assert.match(failure.jsonBody.message.content, /上下文.*继续刚才那条/);
  assert.equal(starts().length, 2);
  const paused = await store.getSession('sm');
  assert.equal(paused.runnerEpoch, 2);
  assert.equal(paused.queuePaused.interruptedTurnId, replay.turnId);
  assert.equal(paused.nativeContextNeedsCheckpoint, true);
  const recovered = await handleSessionQueue(req({ action: 'resume_interrupted', turnId: replay.turnId }, headers, { sessionId: 'sm' }),
    { operation: 'RECOVER' });
  assert.equal(recovered.status, 200);
  assert.equal(starts().length, 3);
  assert.equal(starts().at(-1).payload.runnerEpoch, 3);
  assert.equal(starts().at(-1).payload.nativeContextNeedsCheckpoint, undefined);
  assert.equal(starts().at(-1).payload.sourceMessageId, lost.jsonBody.message.messageId);
  assert.equal((await store.getSession('sm')).queuePaused, null);
});

test('native context replay stays ahead of a waiting message with an edit lease', async (t) => {
  const { store, submit, reply, sent, headers } = await fixture(t);
  const lost = await submit('This prompt must not be changed');
  await handleSubmitTurn(req({ prompt: 'Waiting', deliveryMode: 'queue', clientItemId: 'waiting' }, headers, { sessionId: 'sm' }));
  const [waiting] = (await store.getSession('sm')).queuedTurns;
  const edit = (itemId, body) => handleSessionQueue(req(body, headers, { sessionId: 'sm', itemId }), { operation: 'PATCH' });
  assert.equal((await edit(waiting.id, { editLock: 'acquire', lockToken: 'waiting-edit' })).status, 200);
  const ack = store.ackPendingTurn.bind(store);
  let markCommitted;
  let releaseAck;
  const committed = new Promise((resolve) => { markCommitted = resolve; });
  const ackGate = new Promise((resolve) => { releaseAck = resolve; });
  store.ackPendingTurn = async (hostId, turnId) => {
    if (turnId === lost.jsonBody.turnId) {
      markCommitted();
      await ackGate;
    }
    return ack(hostId, turnId);
  };
  const recovery = reply(lost.jsonBody.turnId, 'a', 'Needs checkpoint', 'sm', nativeContextLoss);
  await Promise.race([committed, recovery]);
  try {
    const [replay] = (await store.getSession('sm')).queuedTurns;
    assert.notEqual(replay.id, waiting.id);
    assert.equal((await edit(replay.id, { prompt: 'Do not dispatch this edit' })).status, 409);
    assert.equal((await edit(waiting.id, { targetIndex: 0, lockToken: 'waiting-edit' })).status, 409);
  } finally {
    releaseAck();
    await recovery;
  }
  const starts = sent.filter((event) => event.type === 'turn.start');
  assert.equal(starts.length, 2);
  assert.match(starts.at(-1).payload.prompt, /This prompt must not be changed/);
  const updated = await store.getSession('sm');
  assert.deepEqual(updated.queuedTurns.map((item) => item.id), [waiting.id]);
  assert.equal(updated.queueEditLock.itemId, waiting.id);
});

test('native context never replays without the execution-only page snapshot', async (t) => {
  const { store, reply, sent, headers } = await fixture(t);
  const submitted = await handleSubmitTurn(req({ prompt: 'Summarize this page', pageContext: { title: 'Transient snapshot' } },
    headers, { sessionId: 'sm' }));
  const { turnId } = submitted.jsonBody;
  const starts = () => sent.filter((event) => event.type === 'turn.start');
  assert.match(starts()[0].payload.prompt, /Transient snapshot/);
  await store.ackPendingTurn('a', turnId);
  const failure = await reply(turnId, 'a', 'Needs checkpoint', 'sm', nativeContextLoss);
  assert.equal(failure.jsonBody.nativeContextReplayed, undefined);
  assert.match(failure.jsonBody.message.content, /页面上下文.*重新提交/);
  assert.equal((await store.getSession('sm')).queuePaused.canResume, false);
  const recovered = await handleSessionQueue(req({ action: 'resume_interrupted', turnId }, headers, { sessionId: 'sm' }),
    { operation: 'RECOVER' });
  assert.equal(recovered.status, 409);
  const skipped = await handleSessionQueue(req({ action: 'skip_and_continue', turnId }, headers, { sessionId: 'sm' }),
    { operation: 'RECOVER' });
  assert.equal(skipped.status, 200);
  const staleResume = await handleSessionQueue(req({ action: 'resume_interrupted', turnId }, headers, { sessionId: 'sm' }),
    { operation: 'RECOVER' });
  assert.equal(staleResume.status, 200);
  assert.deepEqual(staleResume.jsonBody.recoveryResult, {
    ...skipped.jsonBody.recoveryResult, turnId, resolvedAction: 'skipped', alreadyResolved: true,
  });
  assert.equal(starts().length, 1);
  assert.equal(JSON.stringify(await store.listMessages('sm')).includes('Transient snapshot'), false);
});

test('native context recovery does not replay a possibly side-effecting or mid-turn failure', async (t) => {
  const { store, submit, reply, sent } = await fixture(t);
  let sessionId = 'sm';
  for (const extra of [{ ...nativeContextLoss, zeroSideEffect: false }, { ...nativeContextLoss, failurePhase: 'mid_turn' }]) {
    const turn = await submit('Do not silently replay', sessionId);
    const count = sent.filter((event) => event.type === 'turn.start').length;
    const receipt = await reply(turn.jsonBody.turnId, 'a', 'A real error', sessionId, extra);
    assert.equal(receipt.status, 201);
    assert.equal(receipt.jsonBody.nativeContextReplayed, undefined);
    assert.equal((await store.getSession(sessionId)).runnerEpoch, 1);
    assert.equal(sent.filter((event) => event.type === 'turn.start').length, count);
    sessionId = receipt.jsonBody.phaseChange?.sessionId || sessionId;
  }
});

test('native context recovery does not rotate away another dispatched Super Master turn', async (t) => {
  const { store, submit, reply, sent } = await fixture(t);
  const rejected = await submit('First concurrently submitted message');
  const other = await submit('Independent in-flight message');
  const failure = await reply(rejected.jsonBody.turnId, 'a', 'Could not resume', 'sm', nativeContextLoss);
  assert.equal(failure.status, 201);
  assert.equal(failure.jsonBody.nativeContextReplayed, undefined);
  const current = await store.getSession('sm');
  assert.equal(current.runnerEpoch, 1);
  assert.ok(current.superMasterActiveTurns[other.jsonBody.turnId]);
  assert.ok(current.queueActiveTurns[other.jsonBody.turnId]);
  assert.equal(sent.filter((event) => event.type === 'turn.start').length, 2);
  assert.equal((await reply(other.jsonBody.turnId, 'a', 'Independent result')).status, 201);
});

async function queueTwoUserMessages(store, headers) {
  for (const [index, prompt] of ['First waiting user message', 'Second waiting user message'].entries()) {
    const queued = await handleSessionQueue(req({ prompt, clientItemId: `waiting-user-${index}` },
      headers, { sessionId: 'sm' }), { operation: 'POST' });
    assert.equal(queued.status, 201);
  }
  const { queuedTurns } = await store.getSession('sm');
  assert.equal(queuedTurns.length, 2);
  return queuedTurns;
}

async function assertUserQueueContinues({ store, reply, sent }, items) {
  const starts = () => sent.filter((event) => event.type === 'turn.start' && items.some((item) => event.turnId === `t_${item.id}`));
  assert.equal(Boolean((await store.getSession('sm')).queuePaused), false);
  assert.deepEqual(starts().map((event) => event.turnId), [`t_${items[0].id}`]);
  assert.deepEqual((await store.getSession('sm')).queuedTurns.map((item) => item.id), [items[1].id]);
  assert.equal((await reply(starts()[0].turnId)).status, 201);
  assert.deepEqual(starts().map((event) => event.turnId), items.map((item) => `t_${item.id}`));
  assert.deepEqual((await store.getSession('sm')).queuedTurns, []);
}

async function prepareHiddenWake(store, {
  batch = false, interrupt = false, previousAttempts = 0, precondition = { kind: 'verified' }, live = false,
  ids = batch ? ['wake_a', 'wake_b'] : ['wake_a'],
} = {}) {
  const wakeOptions = {
    store,
    authorizeRunner: async () => true,
    buildRunnerContext: async () => ({
      member: { memberId: 'owner', role: 'owner' },
      policy: { localEditPolicy: 'orchestrate_only' },
    }),
    dispatch: live ? dispatchTurnStartReliably : async (target, hostId, envelope, options) => {
      await target.enqueuePendingTurn(hostId, envelope.turnId, envelope);
      assert.equal(await options.beforeSend(), true);
      return { sent: true };
    },
  };
  const orders = [];
  for (const id of ids) {
    await store.createWorkOrder('sm', {
      workOrderId: id, title: 'Follow up after verification', status: 'completed', verificationStatus: 'verified',
      ownerKind: 'super_master', dispatchedBySuperMasterSessionId: 'sm',
      targetHostIds: ['b'],
      configSnapshot: { projectRepo: { repo: 'example/project' } },
    });
    const reg = await registerWorkOrderFollowup(store, 'sm', id, {
      precondition, nextGoal: 'Reconcile the delivery',
      ownerSuperMasterSessionId: 'sm', ownerMemberId: 'owner', wakeOnTerminal: batch,
      nowMs: Date.now() - 70_000,
    });
    assert.equal(reg.shouldWakeNow, true);
    orders.push(reg.workOrder);
  }
  let pending;
  if (interrupt) {
    if (previousAttempts) {
      await store.mutateWorkOrder('sm', orders[0].workOrderId, (order) => ({
        patch: { followupHook: {
          ...order.followupHook, wakeAttempts: previousAttempts, wakeTurnId: 'previous', wakeMessageId: 'previous-source',
          wakeSessionId: 'sm', wakeHostId: 'a',
        } },
      }));
    }
    await assert.rejects(wakeWorkOrderFollowup({
      ...wakeOptions,
      order: orders[0],
      dispatch: async (target, hostId, envelope) => {
        pending = await target.enqueuePendingTurn(hostId, envelope.turnId, envelope);
        throw new Error('Interrupted before wake activation');
      },
    }), /Interrupted before wake activation/);
    await store.mutateWorkOrder('sm', orders[0].workOrderId, (order) => ({
      patch: { followupHook: { ...order.followupHook, wakeLeaseUntil: 0,
        ...(previousAttempts ? { fallbackBackoffUntil: Date.now() + 60_000 } : {}) } },
    }));
    await store.upsertHost({ hostId: 'a', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
  }
  return { orders, wakeOptions, pending };
}

async function enqueueHiddenWake(store, { batch = false, resumePending = false, ack = true, live = false } = {}) {
  const { runnerEpoch: epoch = 1, lastHumanActivityAt } = await store.getSession('sm');
  const nowMs = Math.max(Date.now(), (Date.parse(lastHumanActivityAt) || 0) + 45000);
  const { orders, wakeOptions } = await prepareHiddenWake(store, { batch, interrupt: resumePending, live });
  if (batch) {
    await store.upsertHost({ hostId: 'a', modelsSource: 'live', models: ['gemini-4-neon', 'gpt-6.3-astra'] });
    const result = await flushCoalescedFollowupBatches({ ...wakeOptions, orders, nowMs });
    assert.equal(result.dispatchedItems, 2);
  } else {
    await wakeWorkOrderFollowup({ ...wakeOptions, order: orders[0], nowMs });
  }
  const currentOrders = await Promise.all(orders.map((order) => store.getWorkOrder('sm', order.workOrderId)));
  const { wakeTurnId, wakeMessageId } = currentOrders[0].followupHook;
  assert.ok(currentOrders.every(({ followupHook }) => followupHook.status === 'enqueued' && followupHook.wakeTurnId === wakeTurnId));
  const pending = await store.getPendingTurn('a', wakeTurnId);
  assert.equal(pending.envelope.payload.runnerEpoch, epoch);
  assert.equal(pending.envelope.payload.turnProfile, 'super_master_background');
  // The host ACKs on receipt, before a queued turn ever runs.
  if (ack) await store.ackPendingTurn('a', wakeTurnId);
  return { wakeTurnId, wakeMessageId, currentOrders, wakeOptions, pending };
}

test('native context: an unactivated follow-up cannot strand the next user on a rejected epoch', async (t) => {
  const { store, submit, reply, sent } = await fixture(t);
  await store.updateSession('sm', { runnerEpoch: 72 });
  const { pending, orders, wakeOptions } = await prepareHiddenWake(store, { interrupt: true, previousAttempts: 2 });
  const before = await store.getWorkOrder('sm', orders[0].workOrderId);
  await store.updateSession('sm', { nativeContextNeedsCheckpoint: true });
  assert.deepEqual(await filterQueuePendingTurns(store, [pending]), []);
  const user = await submit('hello');
  assert.equal(user.status, 202);
  const start = sent.find((event) => event.type === 'turn.start');
  assert.equal(start.payload.runnerEpoch, 73);
  assert.equal(start.payload.nativeContextNeedsCheckpoint, undefined);
  assert.equal(await store.getPendingTurn('a', pending.turnId), null);
  await reply(user.jsonBody.turnId, 'a', 'Ready', 'sm', { nativeContext: true, externalSessionId: 'fresh' });

  const waiting = await reconcileWorkOrderFollowup({ ...wakeOptions, order: await store.getWorkOrder('sm', before.workOrderId) });
  assert.deepEqual(waiting.followupHook, before.followupHook);
  const order = await reconcileWorkOrderFollowup({ ...wakeOptions, order: waiting, nowMs: waiting.followupHook.fallbackBackoffUntil });
  assert.equal(order.followupHook.wakeAttempts, 3, 'only activation consumes an attempt');
  assert.equal(order.followupHook.wakeMessageId, pending.envelope.payload.sourceMessageId);
  const replacement = await store.getPendingTurn('a', pending.turnId);
  assert.equal(replacement.envelope.payload.runnerEpoch, 73);
  assert.deepEqual(await filterQueuePendingTurns(store, [pending]), []);
  assert.equal((await filterQueuePendingTurns(store, [replacement])).length, 1);
});

test('native context: a room sweep retries an interrupted single wake before batching other follow-ups', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, submit, reply, sent } = await fixture(t);
  await prepareHiddenWake(store);
  const enqueue = store.enqueuePendingTurn.bind(store);
  let interrupted;
  t.mock.method(store, 'enqueuePendingTurn', async (...args) => {
    interrupted = await enqueue(...args);
    throw new Error('Interrupted before wake activation');
  }, { times: 1 });
  const deferred = await reconcileAllExpiredRoomBatches(store);
  assert.equal(deferred.interrupted, false);
  assert.equal(deferred.cursor.followupBackoffs.length, 1);
  t.mock.timers.tick(FOLLOWUP_LEASE_MS + 1);
  await store.upsertHost({ hostId: 'a', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
  await prepareHiddenWake(store, { ids: ['wake_b', 'wake_c'] });
  await reconcileAllExpiredRoomBatches(store, Date.now(), { cursor: deferred.cursor });
  const poll = async () => filterQueuePendingTurns(store, await store.listPendingTurns('a', { sessionId: 'sm' }));
  assert.deepEqual((await poll()).map((row) => row.turnId), [interrupted.turnId]);
  assert.equal((await store.getWorkOrder('sm', 'wake_a')).followupHook.wakeAttempts, 1);
  assert.equal((await store.getWorkOrder('sm', 'wake_b')).followupHook.wakeAttempts, 0);
  assert.equal((await ackWake(interrupted.turnId)).jsonBody.acked, true);
  assert.equal((await reply(interrupted.turnId)).status, 201);
  assert.deepEqual(await store.listPendingTurns('a', { sessionId: 'sm' }), []);

  const user = (await submit('Next instruction')).jsonBody;
  const rejection = await reply(user.turnId, 'a', 'Needs checkpoint', 'sm', nativeContextLoss);
  assert.equal(rejection.jsonBody.nativeContextReplayed, true);
  const replay = sent.filter((event) => event.type === 'turn.start').at(-1);
  assert.equal(replay.payload.sourceMessageId, user.message.messageId);
  await reply(replay.turnId);
  t.mock.timers.tick(45000);
  await reconcileAllExpiredRoomBatches(store);
  const [batch] = await poll();
  assert.match(batch.turnId, /^t_followup_batch_/);
  for (const id of ['wake_b', 'wake_c']) {
    assert.equal((await store.getWorkOrder('sm', id)).followupHook.wakeTurnId, batch.turnId);
  }
});

test('a bounded sweep rebuilding a single wake never reads an unrelated room ledger', async (t) => {
  const { store } = await fixture(t);
  const { pending } = await prepareHiddenWake(store, { interrupt: true, ids: ['wake_a', 'wake_b'] });
  await store.updateSession('sm', { nativeContextNeedsCheckpoint: true });
  await store.createSession({ sessionId: 'slow', kind: 'room', memberId: 'owner', hostId: 'a' });
  const orders = await Promise.all(['wake_a', 'wake_b'].map((id) => store.getWorkOrder('sm', id)));
  const list = store.listWorkOrders.bind(store);
  t.mock.method(store, 'listWorkOrders', (id, ...args) => {
    assert.notEqual(id, 'slow', 'context must use the authorized order, not the live ledger');
    return list(id, ...args);
  });
  const result = await flushFollowupBatches(store, orders, Date.now(), { deferredRooms: new Set(['slow']) });
  assert.equal(result.dispatchedItems, 1);
  assert.equal((await store.getWorkOrder('sm', 'wake_a')).followupHook.wakeTurnId, pending.turnId);
  assert.equal((await store.getWorkOrder('sm', 'wake_b')).followupHook.wakeAttempts, 0);
});

test('a lone legacy wake rebuilds after checkpoint retirement without revisiting a deferred room', async (t) => {
  const { store, compact } = await fixture(t);
  const { pending } = await prepareHiddenWake(store, { interrupt: true });
  assert.equal((await compact()).status, 201);
  assert.equal(await store.getPendingTurn('a', pending.turnId), null);
  await store.createSession({ sessionId: 'slow', kind: 'room', memberId: 'owner', hostId: 'a' });
  const list = store.listWorkOrders.bind(store);
  let unrelatedReads = 0;
  t.mock.method(store, 'listWorkOrders', (id, ...args) => {
    if (id === 'slow' && args[1]?.includeAll) unrelatedReads++;
    return list(id, ...args);
  });
  const now = Date.now();
  await reconcileAllExpiredRoomBatches(store, now, {
    deadlineAtMs: now + 5000,
    cursor: { stage: 'followups', followups: [['sm', 'wake_a']], slowRooms: [{ roomId: 'slow', retryAtMs: now + 60000 }] },
  });
  assert.equal(unrelatedReads, 0);
  assert.equal((await store.getWorkOrder('sm', 'wake_a')).followupHook.wakeAttempts, 1);
  assert.equal((await store.getPendingTurn('a', pending.turnId)).envelope.payload.runnerEpoch, 2);
});

test('cancellation during packet persistence cannot leave an uncharged registration blocking checkpoints', async (t) => {
  const { store, compact, sent } = await fixture(t);
  const { orders: [order], wakeOptions } = await prepareHiddenWake(store);
  const put = store.putQueueOutbox.bind(store);
  t.mock.method(store, 'putQueueOutbox', async (...args) => {
    const packet = await put(...args);
    assert.equal((await cancelWorkOrderFollowup(store, 'sm', order.workOrderId)).ok, true);
    return packet;
  }, { times: 1 });
  const stopped = await wakeWorkOrderFollowup({ ...wakeOptions, order, dispatch: dispatchTurnStartReliably });
  assert.equal(stopped.followupHook.status, 'cancelled');
  assert.equal(stopped.followupHook.wakeAttempts, 0);
  assert.deepEqual(sent.filter((e) => e.type === 'turn.start'), []);
  assert.deepEqual(await store.listPendingTurns('a'), []);
  assert.equal((await compact()).status, 201);
  assert.deepEqual(await store.listQueueOutboxes('sm'), []);
});

test('a pending read failure cannot reject an already committed replacement hook', async (t) => {
  const { store, headers } = await fixture(t);
  const { pending } = await prepareHiddenWake(store, { interrupt: true });
  t.mock.method(store, 'getPendingTurn', async () => {
    throw Object.assign(new Error('Transient read failure'), { statusCode: 503 });
  }, { times: 1 });
  const result = await handleUpsertWorkOrderFollowup(req({
    replace: true, dedupeKey: 'new-goal', nextGoal: 'New goal', precondition: { kind: 'verified' }, wakeOnTerminal: true,
  }, headers, { sessionId: 'sm', workOrderId: 'wake_a' }));
  assert.equal(result.status, 201);
  const order = await store.getWorkOrder('sm', 'wake_a');
  assert.equal(result.jsonBody.receipt.followupId, order.followupHook.followupId);
  assert.equal(result.jsonBody.receipt.persisted, true);
  assert.equal(await store.getPendingTurn('a', pending.turnId), null);
  await store.upsertHost({ hostId: 'a', modelsSource: 'live', models: ['gemini-4-neon', 'gpt-6.3-astra'] });
  await flushFollowupBatches(store, [order], Date.now() + 70000);
  const permitted = await filterQueuePendingTurns(store, await store.listPendingTurns('a'));
  assert.equal(permitted.length, 1);
  assert.match(permitted[0].envelope.payload.prompt, /New goal/);
});

test('a cancelled hook returns its receipt and never retries an ACK against a replacement row', async (t) => {
  const { store, headers } = await fixture(t);
  const { wakeTurnId, pending } = await enqueueHiddenWake(store, { ack: false });
  const ack = store.ackPendingTurn.bind(store);
  let replacement;
  t.mock.method(store, 'ackPendingTurn', async (hostId, turnId, options) => {
    if (!replacement) {
      const envelope = structuredClone(pending.envelope);
      envelope.payload.runnerEpoch++;
      replacement = await store.enqueuePendingTurn(hostId, turnId, envelope);
      throw Object.assign(new Error('Transient ACK failure'), { statusCode: 503 });
    }
    return ack(hostId, turnId, options);
  });
  const result = await handleCancelWorkOrderFollowup(req({}, headers, { sessionId: 'sm', workOrderId: 'wake_a' }));
  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.followup.status, 'cancelled');
  assert.ok(replacement);
  assert.deepEqual(await store.getPendingTurn('a', wakeTurnId), replacement);
});

test('a cancelled single wake cannot supply the goal of a new same-key registration', async (t) => {
  const { store } = await fixture(t);
  const { orders: [first], pending, wakeOptions } = await prepareHiddenWake(store, { interrupt: true });
  assert.equal((await cancelWorkOrderFollowup(store, 'sm', first.workOrderId)).ok, true);
  const replacement = await registerWorkOrderFollowup(store, 'sm', first.workOrderId, {
    dedupeKey: first.followupHook.dedupeKey, precondition: { kind: 'verified' }, nextGoal: 'Replacement goal',
    ownerSuperMasterSessionId: 'sm', ownerMemberId: 'owner', wakeOnTerminal: true, nowMs: Date.now() - 70_000,
  });
  assert.equal(replacement.created, true);
  await store.upsertHost({ hostId: 'a', modelsSource: 'live', models: ['gemini-4-neon', 'gpt-6.3-astra'] });
  await flushCoalescedFollowupBatches({ ...wakeOptions, orders: [replacement.workOrder] });
  const permitted = await filterQueuePendingTurns(store, await store.listPendingTurns('a'));
  assert.equal(permitted.length, 1);
  assert.match(permitted[0].envelope.payload.prompt, /Replacement goal/);
  assert.doesNotMatch(permitted[0].envelope.payload.prompt, /Reconcile the delivery/);
  assert.equal(await store.getPendingTurn('a', pending.turnId), null);
});

for (const reason of ['foreground deferral', 'checkpoint after interruption']) {
  test(`native context: ${reason} preserves the next polling delivery for the same wake`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { store } = await fixture(t);
    delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    await prepareHiddenWake(store);
    const enqueue = store.enqueuePendingTurn.bind(store);
    let interrupted;
    t.mock.method(store, 'enqueuePendingTurn', async (...args) => {
      interrupted = await enqueue(...args);
      if (reason === 'checkpoint after interruption') throw new Error('Interrupted after enqueue');
      await store.updateSession('sm', { queuedTurns: [{ id: 'user' }] });
      return interrupted;
    }, { times: 1 });
    const deferred = await reconcileAllExpiredRoomBatches(store);
    if (reason === 'checkpoint after interruption') {
      assert.equal(deferred.interrupted, false);
      assert.equal(deferred.cursor.followupBackoffs.length, 1);
      t.mock.timers.tick(FOLLOWUP_LEASE_MS + 1);
      await store.upsertHost({ hostId: 'a', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
      await store.updateSession('sm', { nativeContextNeedsCheckpoint: true });
    } else {
      assert.equal(await store.getPendingTurn('a', interrupted.turnId), null);
      await store.updateSession('sm', { queuedTurns: [] });
    }
    assert.equal((await store.getWorkOrder('sm', 'wake_a')).followupHook.wakeAttempts, 0);
    await reconcileAllExpiredRoomBatches(store, Date.now(), { cursor: deferred.cursor });
    const deliveries = await filterQueuePendingTurns(store, await store.listPendingTurns('a'));
    assert.deepEqual(deliveries.map((d) => [d.turnId, d.envelope.payload.runnerEpoch]),
      [[interrupted.turnId, reason === 'checkpoint after interruption' ? 2 : 1]]);
    assert.equal((await store.getWorkOrder('sm', 'wake_a')).followupHook.wakeAttempts, 1);
  });
}

test('native context: interrupted follow-up enqueue permits one silent replay and manual recovery before the FIFO', async (t) => {
  const env = await fixture(t);
  const { store, submit, reply, sent, headers } = env;
  await prepareHiddenWake(store, { interrupt: true });
  const original = (await submit('Recover me')).jsonBody;
  const waiting = await queueTwoUserMessages(store, headers);
  const reject = (id) => reply(id, 'a', 'Needs checkpoint', 'sm', nativeContextLoss);
  assert.equal((await reject(original.turnId)).jsonBody.nativeContextReplayed, true);
  const starts = () => sent.filter((event) => event.type === 'turn.start');
  const replay = starts().at(-1);
  assert.equal(replay.payload.runnerEpoch, 2);
  await reject(replay.turnId);
  assert.equal(starts().length, 2);
  assert.equal((await store.getSession('sm')).queuePaused.interruptedTurnId, replay.turnId);
  const resumed = await handleSessionQueue(req({ action: 'resume_interrupted', turnId: replay.turnId }, headers,
    { sessionId: 'sm' }), { operation: 'RECOVER' });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.jsonBody.recoveryResult.resolvedAction, 'resumed');
  assert.equal(starts().at(-1).payload.runnerEpoch, 3);
  assert.equal(starts().at(-1).payload.sourceMessageId, original.message.messageId);
  await reply(starts().at(-1).turnId);
  await assertUserQueueContinues(env, waiting);
});

test('native context: Continue waits for idle evidence and the wake lease, then recovers before TTL', async (t) => {
  const { store, submit, reply, sent, headers } = await fixture(t);
  const { pending, orders: [order] } = await prepareHiddenWake(store, { interrupt: true });
  const user = (await submit('Interrupted')).jsonBody;
  const setLease = (wakeLeaseUntil) => store.mutateWorkOrder('sm', order.workOrderId, (current) => ({
    patch: { followupHook: { ...current.followupHook, wakeLeaseUntil } },
  }));
  await setLease(Date.now() + 60_000);
  await reply(user.turnId, 'a', 'Needs checkpoint', 'sm', nativeContextLoss);
  const resume = () => handleSessionQueue(req({ action: 'resume_interrupted', turnId: user.turnId }, headers,
    { sessionId: 'sm' }), { operation: 'RECOVER' });
  assert.equal((await resume()).status, 409);
  await setLease(Date.now() - 1);
  await store.upsertHost({ hostId: 'a', activeTurnsCount: 1 });
  assert.equal((await resume()).status, 409);
  assert.ok(await store.getPendingTurn('a', pending.turnId));
  assert.equal((await store.getSession('sm')).queuePaused.interruptedTurnId, user.turnId);
  await store.upsertHost({ hostId: 'a', activeTurnsCount: 0 });
  assert.equal((await resume()).status, 200);
  const starts = sent.filter((event) => event.type === 'turn.start');
  assert.deepEqual(starts.map((event) => event.payload.runnerEpoch), [1, 2]);
  assert.equal(starts[1].payload.sourceMessageId, user.message.messageId);
  assert.equal(await store.getPendingTurn('a', pending.turnId), null);
});

test('native context: live leases, uncertain follow-ups and unrelated pending deliveries still block rotation', async (t) => {
  const { store, headers } = await fixture(t);
  const { pending, orders: [order] } = await prepareHiddenWake(store, { interrupt: true });
  const compact = async () => (await handleSuperMasterCompact(req({ sessionId: 'sm' }, headers))).status;
  const setHook = (patch) => store.mutateWorkOrder('sm', order.workOrderId, () => ({
    patch: { followupHook: { ...order.followupHook, ...patch } },
  }));
  await setHook({ wakeLeaseUntil: Date.now() + 60000 });
  assert.equal(await compact(), 409);
  await setHook({ wakeEventKey: 'different-event' });
  assert.equal(await compact(), 409);
  await setHook({ wakeTurnId: pending.turnId });
  assert.equal(await compact(), 409);
  await setHook({ status: 'enqueued', wakeTurnId: pending.turnId });
  assert.equal(await compact(), 409);
  await setHook({});
  for (const packetId of [`wake_${pending.turnId}_1`, `wake_${pending.turnId}_1_1`]) {
    await store.putQueueOutbox('sm', packetId, { nativeWake: { turnId: pending.turnId } });
    assert.equal(await compact(), 409);
    await store.deleteQueueOutbox('sm', packetId);
  }
  const host = await store.getHost('a');
  t.mock.method(store, 'getHost', async () => ({ ...host, queuedTurnsCount: undefined }), { times: 1 });
  assert.equal(await compact(), 409);
  await store.enqueuePendingTurn('a', 'unrelated', { type: 'turn.start', sessionId: 'sm', turnId: 'unrelated', payload: {} });
  assert.equal(await compact(), 409);
  assert.ok(await store.getPendingTurn('a', 'unrelated'));
  assert.ok(await store.getPendingTurn('a', pending.turnId));
  await store.ackPendingTurn('a', 'unrelated');
  assert.equal(await compact(), 201);
});

test('native context: a pending merge receipt prevents retiring an interrupted PR follow-up', async (t) => {
  const { store, compact } = await fixture(t);
  const precondition = { kind: 'pr_merged', repo: 'example/project', prNumber: 7 };
  const { pending, orders: [order] } = await prepareHiddenWake(store, { interrupt: true, precondition });
  await store.mutateWorkOrder('sm', order.workOrderId, () => ({ patch: {
    verificationStrategy: 'hub_unified_premerge', mergeState: { ...precondition, status: 'merging' },
  } }));
  assert.equal((await compact()).status, 409);
  assert.ok(await store.getPendingTurn('a', pending.turnId));
});

test('native context: checkpoint cleanup preserves a mismatched epoch, source or persisted wake receipt', async (t) => {
  const { store, compact } = await fixture(t);
  const { pending } = await prepareHiddenWake(store, { interrupt: true });
  const replace = async (patch) => {
    const envelope = structuredClone(pending.envelope);
    Object.assign(envelope.payload, patch);
    await store.enqueuePendingTurn('a', pending.turnId, envelope);
    await store.upsertHost({ hostId: 'a', activeTurnsCount: 0 });
  };
  await replace({ runnerEpoch: 2, sessionEpoch: 2 });
  assert.equal((await compact()).status, 409);
  assert.equal((await store.getPendingTurn('a', pending.turnId)).envelope.payload.runnerEpoch, 2);
  await replace({ sourceMessageId: 'another-source' });
  assert.equal((await compact()).status, 409);
  await replace({});
  await store.appendMessage('sm', { turnId: pending.turnId, role: 'assistant', content: 'Already handled' });
  assert.equal((await compact()).status, 409);
  assert.ok(await store.getPendingTurn('a', pending.turnId));
});

test('native context: delayed checkpoint cleanup cannot acknowledge a newly activated retry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, compact } = await fixture(t);
  const { pending, orders: [order], wakeOptions } = await prepareHiddenWake(store, { interrupt: true });
  const ack = store.ackPendingTurn.bind(store);
  t.mock.method(store, 'ackPendingTurn', async (...args) => {
    t.mock.timers.tick(FOLLOWUP_LEASE_MS + 1);
    const retried = await wakeWorkOrderFollowup({ ...wakeOptions, order });
    assert.equal(retried.followupHook.status, 'enqueued');
    return ack(...args);
  }, { times: 1 });
  await compact();
  const session = await store.getSession('sm');
  const replacement = await store.getPendingTurn('a', pending.turnId);
  assert.ok(replacement, 'the retry still needs its polling delivery');
  assert.equal(replacement.envelope.payload.runnerEpoch, session.runnerEpoch);
  assert.equal(session.superMasterActiveTurns[pending.turnId].runnerEpoch, session.runnerEpoch);
  assert.deepEqual(await filterQueuePendingTurns(store, [replacement]), [replacement]);
});

test('native context: delayed wake activation cannot restore a checkpointed runner after losing its lease', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, compact } = await fixture(t);
  const { orders: [order], wakeOptions } = await prepareHiddenWake(store);
  const put = store.putQueueOutbox.bind(store);
  t.mock.method(store, 'putQueueOutbox', async (...args) => {
    t.mock.timers.tick(FOLLOWUP_LEASE_MS + 1);
    await store.upsertHost({ hostId: 'a', activeTurnsCount: 0, queuedTurnsCount: 0 });
    assert.equal((await compact()).status, 201);
    return put(...args);
  }, { times: 1 });
  await assert.rejects(wakeWorkOrderFollowup({ ...wakeOptions, order }), /lost its runner lease/);
  assert.equal((await store.getSession('sm')).runnerEpoch, 2);
  assert.equal((await store.getWorkOrder('sm', order.workOrderId)).followupHook.wakeAttempts, 0);
  const retried = await wakeWorkOrderFollowup({ ...wakeOptions, order });
  assert.equal(retried.followupHook.wakeAttempts, 1);
  assert.equal((await store.getPendingTurn('a', retried.followupHook.wakeTurnId)).envelope.payload.runnerEpoch, 2);
});

for (const cleanup of ['poll', 'checkpoint']) {
  test(`native context: ${cleanup} retires an unregistered old wake after returning to a host`, async (t) => {
    const { store, switchHost, submit, reply } = await fixture(t);
    const { pending, orders: [order], wakeOptions } = await prepareHiddenWake(store, { interrupt: true });
    t.mock.method(store, 'deletePendingTurnsForSession', async () => {
      throw Object.assign(new Error('Old host scan failed'), { statusCode: 503 });
    }, { times: 1 });
    assert.equal((await switchHost('b')).status, 200);
    assert.ok(await store.getPendingTurn('a', pending.turnId));
    assert.equal((await switchHost('a')).status, 200);
    if (cleanup === 'poll') {
      assert.deepEqual(await filterQueuePendingTurns(store, [pending]), []);
      assert.equal(await store.getPendingTurn('a', pending.turnId), null);
    }
    const input = (await submit('Use the new A')).jsonBody;
    const rejected = await reply(input.turnId, 'a', 'Needs checkpoint', 'sm', nativeContextLoss);
    assert.equal(rejected.jsonBody.nativeContextReplayed, true);
    assert.equal(await store.getPendingTurn('a', pending.turnId), null);
    assert.equal((await store.getWorkOrder('sm', order.workOrderId)).followupHook.wakeAttempts, 0);
    const active = Object.keys((await store.getSession('sm')).superMasterActiveTurns);
    assert.equal(active.length, 1);
    assert.equal((await reply(active[0])).status, 201);
    const retried = await wakeWorkOrderFollowup({
      ...wakeOptions, order, dispatch: dispatchTurnStartReliably, nowMs: Date.now() + 45000,
    });
    assert.equal(retried.followupHook.wakeTurnId, pending.turnId);
    assert.equal(retried.followupHook.wakeAttempts, 1);
  });
}

test('a failed rebind notice preserves the original receipt before backup activation', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, submit, sent } = await fixture(t);
  const append = store.appendMessage.bind(store);
  let saved;
  t.mock.method(store, 'appendMessage', async (id, message, options) => {
    if (message.role === 'system') throw Object.assign(new Error('Notice unavailable'), { statusCode: 503 });
    saved = await append(id, message, options);
    t.mock.timers.tick(120001);
    await store.upsertHost({ hostId: 'b', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
    return saved;
  });
  const result = await submit('Rebuild once');
  assert.equal(result.status, 202);
  assert.deepEqual(result.jsonBody.message, saved);
  await recoverHostQueues(store, 'b', { idle: true });
  await recoverHostQueues(store, 'b', { idle: true });
  assert.deepEqual(sent.filter((e) => e.type === 'turn.start').map((e) => [e.hostId, e.turnId]), [['b', saved.turnId]]);
});

test('native context: a delayed user preparation rebuilds on the checkpointed runner without duplicating the message', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, submit, reply, compact, sent } = await fixture(t);
  const { orders: [order], wakeOptions, pending } = await prepareHiddenWake(store, { interrupt: true });
  const wake = () => wakeWorkOrderFollowup({ ...wakeOptions, order, dispatch: dispatchTurnStartReliably });
  const append = store.appendMessage.bind(store);
  t.mock.method(store, 'appendMessage', async (...args) => {
    const message = await append(...args);
    t.mock.timers.tick(FOLLOWUP_LEASE_MS + 1);
    await store.upsertHost({ hostId: 'a', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
    assert.equal((await compact()).status, 201);
    assert.equal((await wake()).followupHook.wakeAttempts, 0, 'background wakes wait for the user preparation');
    return message;
  }, { times: 1 });

  const user = await submit('Save this once');
  assert.equal(user.status, 202);
  const starts = sent.filter((event) => event.type === 'turn.start');
  assert.deepEqual(starts.map((event) => event.payload.runnerEpoch), [2]);
  assert.equal(starts[0].turnId, user.jsonBody.turnId);
  assert.deepEqual((await store.listMessages('sm')).filter((m) => m.role === 'user').map((m) => m.messageId),
    [user.jsonBody.message.messageId]);
  assert.deepEqual((await store.getSession('sm')).activeRunner, { hostId: 'a', runnerEpoch: 2 });
  assert.equal((await reply(user.jsonBody.turnId)).status, 201);
  t.mock.timers.tick(45000);
  assert.equal((await wake()).followupHook.wakeAttempts, 1);
  const retry = await store.getPendingTurn('a', pending.turnId);
  assert.equal(retry.envelope.payload.runnerEpoch, 2);
  assert.deepEqual(await filterQueuePendingTurns(store, [retry]), [retry]);
});

async function retainBusyInput(t, store, submit, { missedRead = false } = {}) {
  const append = store.appendMessage.bind(store);
  t.mock.method(store, 'appendMessage', async (...args) => {
    const saved = await append(...args);
    t.mock.timers.tick(FOLLOWUP_LEASE_MS + 1);
    await store.upsertHost({ hostId: 'a', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
    await store.updateSession('sm', {
      superMasterLease: { token: 'checkpoint', expiresAt: Date.now() + 60000 },
      runnerEpoch: 2, activeRunner: { hostId: 'a', runnerEpoch: 2 },
    });
    // Azure's general transcript lookup can miss the saved row when its Blob is temporarily unavailable.
    if (missedRead) t.mock.method(store, 'getMessage', async () => null, { times: 2 });
    return saved;
  }, { times: 1 });
  return submit('Execute exactly once');
}

test('native context: an immediate input saved before lease loss stays accepted through a busy heartbeat', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, submit, sent } = await fixture(t);
  const result = await retainBusyInput(t, store, submit, { missedRead: true });
  const starts = () => sent.filter((event) => event.type === 'turn.start');
  assert.equal(result.status, 202, 'a retained instruction must not restore a retryable client draft');
  const { turnId, message, realtimeDispatched } = result.jsonBody;
  assert.equal(message.turnId, turnId);
  assert.equal(realtimeDispatched, false);
  await recoverHostQueues(store, 'a', { idle: true });
  assert.equal((await store.getSession('sm')).queueDispatch.turnId, turnId);
  assert.equal(starts().length, 0);
  await store.updateSession('sm', { superMasterLease: null });
  await recoverHostQueues(store, 'a', { idle: true });
  await recoverHostQueues(store, 'a', { idle: true });
  assert.deepEqual(starts().map((event) => event.turnId), [turnId]);
  assert.equal(starts()[0].payload.runnerEpoch, 2);
  assert.equal(starts()[0].payload.sourceMessageId, message.messageId);
  assert.equal(starts()[0].payload.prompt.split('Execute exactly once').length, 2);
  assert.deepEqual((await store.listMessages('sm')).filter((m) => m.role === 'user'), [message]);
});

test('clearing queued messages leaves the accepted immediate input for heartbeat recovery', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, submit, sent, headers } = await fixture(t);
  const first = await retainBusyInput(t, store, submit);
  assert.equal(first.status, 202);
  await queueTwoUserMessages(store, headers);
  const clear = await handleSessionQueue(req({}, headers, { sessionId: 'sm' }), { operation: 'DELETE' });
  assert.equal(clear.status, 200);
  assert.deepEqual((await store.getSession('sm')).queuedTurns, []);
  await store.updateSession('sm', { superMasterLease: null });
  await recoverHostQueues(store, 'a', { idle: true });
  assert.deepEqual(sent.filter((event) => event.type === 'turn.start').map((e) => e.turnId), [first.jsonBody.turnId]);
});

test('heartbeat can finish the twentieth registered input without admitting a twenty-first', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, submit, sent } = await fixture(t);
  for (let i = 1; i < 20; i++) assert.equal((await submit(`Sibling ${i}`)).status, 202);
  const put = store.putQueueOutbox.bind(store);
  let reclaimed;
  t.mock.method(store, 'putQueueOutbox', async (...args) => {
    const packet = await put(...args);
    if (!reclaimed && packet.envelopes) {
      reclaimed = packet.envelopes[0].turnId;
      t.mock.timers.tick(120001);
      await store.upsertHost({ hostId: 'a' });
      await recoverHostQueues(store, 'a', { idle: false });
    }
    return packet;
  });
  const result = await submit('Last free slot');
  assert.equal(result.status, 202);
  assert.equal(result.jsonBody.turnId, reclaimed);
  assert.equal(sent.filter((e) => e.type === 'turn.start' && e.turnId === reclaimed).length, 1);
  assert.ok(await store.getPendingTurn('a', reclaimed));
  assert.equal((await submit('Over limit')).status, 409);
  assert.equal((await store.getSession('sm')).queueDispatch, null);
});

test('a later submission cannot evict an accepted immediate input when the host goes offline', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, submit, sent } = await fixture(t);
  const first = await retainBusyInput(t, store, submit);
  assert.equal(first.status, 202);
  await store.updateSession('sm', { superMasterLease: null });
  await store.upsertHost({ hostId: 'a', status: 'unreachable' });
  await store.upsertHost({ hostId: 'b', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
  const second = await submit('Next instruction');
  await recoverHostQueues(store, 'b', { idle: true });
  const starts = sent.filter((event) => event.type === 'turn.start');
  assert.deepEqual(starts.map((e) => [e.hostId, e.turnId]), [['b', first.jsonBody.turnId]]);
  assert.equal(starts[0].payload.prompt.split('Execute exactly once').length, 2);
  assert.equal(second.status, 409);
});

test('a late prepared outbox from A cannot overwrite a heartbeat reclaim on B', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, submit, sent } = await fixture(t);
  const put = store.putQueueOutbox.bind(store);
  let delayed, committed;
  t.mock.method(store, 'putQueueOutbox', async (...args) => {
    const hostId = args[2].envelopes?.[0].hostId;
    if (hostId === 'a' && !delayed) {
      delayed = args;
      t.mock.timers.tick(120001);
      await store.upsertHost({ hostId: 'a', status: 'unreachable' });
      await store.upsertHost({ hostId: 'b', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
      await recoverHostQueues(store, 'a', { idle: true });
      return committed;
    }
    if (hostId === 'b' && delayed) committed = await put(...delayed);
    return put(...args);
  });
  const result = await submit('Keep the winning host');
  assert.ok(committed);
  assert.equal(result.status, 202);
  await recoverHostQueues(store, 'b', { idle: true });
  const starts = sent.filter((e) => e.type === 'turn.start');
  assert.deepEqual(starts.map((e) => [e.hostId, e.turnId]), [['b', result.jsonBody.turnId]]);
  assert.equal(starts[0].payload.sourceMessageId, result.jsonBody.message.messageId);
  assert.deepEqual((await store.listMessages('sm')).filter((m) => m.role === 'user'), [result.jsonBody.message]);
});

for (const takeover of ['heartbeat', 'heartbeat with native replay', 'Stop']) {
  test(`native context: a late immediate submit reflects ${takeover} taking over its expired preparation`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { store, submit, headers, sent, reply } = await fixture(t);
    const append = store.appendMessage.bind(store);
    let saved;
    t.mock.method(store, 'appendMessage', async (...args) => {
      saved = await append(...args);
      t.mock.timers.tick(FOLLOWUP_LEASE_MS + 1);
      await store.upsertHost({ hostId: 'a', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
      if (takeover === 'Stop') await handleStopSession(req({}, headers, { sessionId: 'sm' }));
      else await recoverHostQueues(store, 'a', { idle: true });
      if (takeover === 'heartbeat with native replay') {
        assert.equal((await ackWake(saved.turnId)).jsonBody.acked, true);
        const rejection = await reply(saved.turnId, 'a', 'Needs checkpoint', 'sm', nativeContextLoss);
        assert.equal(rejection.jsonBody.nativeContextReplayed, true);
      }
      return saved;
    }, { times: 1 });

    const response = await submit('Single delivery');
    await recoverHostQueues(store, 'a', { idle: true });
    const starts = sent.filter((event) => event.type === 'turn.start');
    if (takeover !== 'Stop') {
      assert.equal(response.status, 202);
      assert.equal(response.jsonBody.turnId, saved.turnId);
      assert.deepEqual(response.jsonBody.message, saved);
      assert.equal(starts[0].turnId, saved.turnId);
      assert.deepEqual(starts.map((event) => event.payload.runnerEpoch), takeover === 'heartbeat' ? [1] : [1, 2]);
      assert.ok(starts.every((event) => event.payload.sourceMessageId === saved.messageId));
      assert.deepEqual((await store.listMessages('sm')).filter((m) => m.role === 'user'), [saved]);
    } else {
      assert.equal(response.status, 409);
      assert.equal(starts.length, 0);
      assert.equal((await store.getSession('sm')).queueDispatch, null);
    }
  });
}

test('native context: a stale outbox commit cannot fail over an input completed by heartbeat recovery', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, submit, reply, sent } = await fixture(t);
  const get = store.getQueueOutbox.bind(store);
  t.mock.method(store, 'getQueueOutbox', async (...args) => {
    // A backup heartbeat remains fresh when the original preparation finally returns.
    t.mock.timers.tick(60000);
    await store.upsertHost({ hostId: 'b' });
    return get(...args);
  }, { times: 1 });
  const mutate = store.mutateSession.bind(store);
  let completed;
  t.mock.method(store, 'mutateSession', (id, mutator, options) => mutate(id, async (latest) => {
    const change = await mutator(latest);
    if (!completed && latest.queueDispatch?.inputOutboxId && change?.patch?.queueOutbox?.length) {
      completed = latest.queueDispatch.turnId;
      t.mock.timers.tick(60001);
      await store.upsertHost({ hostId: 'a', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
      await recoverHostQueues(store, 'a', { idle: true });
      assert.equal((await ackWake(completed)).jsonBody.acked, true);
      assert.equal((await reply(completed)).status, 201);
      await store.upsertHost({ hostId: 'a', status: 'unreachable' });
    }
    return change;
  }, options));

  const response = await submit('Do not dispatch again').catch((error) => error);
  const poll = await handleListPendingTurns(req({}, { authorization: 'Bearer host-token', 'x-hub-host-id': 'b' }));
  assert.equal(poll.status, 200);
  assert.deepEqual(poll.jsonBody.pendingTurns.map((turn) => turn.turnId), []);
  if (response instanceof Error) throw response;
  assert.equal(response.status, 202);
  assert.equal(response.jsonBody.turnId, completed);
  assert.equal(response.jsonBody.message.messageId, `m_${completed}`);
  assert.equal((await store.getSession('sm')).hostId, 'a');
  assert.deepEqual(sent.filter((e) => e.type === 'turn.start').map((e) => [e.hostId, e.turnId]), [['a', completed]]);
});

test('a host ACK during failover preparation wins over a failed realtime send', async (t) => {
  const { store, submit } = await fixture(t);
  const fetch = globalThis.fetch;
  let acked;
  globalThis.fetch = async (url, options) => {
    const event = JSON.parse(options.body);
    if (event.type !== 'turn.start' || event.hostId !== 'a') return fetch(url, options);
    await store.upsertHost({ hostId: 'a', status: 'unreachable' });
    const list = store.listMessagePage.bind(store);
    t.mock.method(store, 'listMessagePage', async (...args) => {
      acked = (await ackWake(event.turnId)).jsonBody.acked;
      return list(...args);
    }, { times: 1 });
    return { ok: false, status: 503, text: async () => 'Unavailable' };
  };
  const result = await submit('Delivered by polling');
  assert.equal(acked, true);
  assert.equal(result.status, 202);
  assert.equal(result.jsonBody.session.hostId, 'a');
  assert.ok(result.jsonBody.session.queueActiveTurns[result.jsonBody.turnId].deliveredAt);
  assert.deepEqual(await store.listPendingTurns('b'), []);
});

for (const takeover of ['retry', 'heartbeat', 'heartbeat preparing', 'busy runner', 'offline host', 'Stop']) {
  test(`native context: ${takeover} after the lease expires loading history before checkpoint`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { store, headers, sent } = await fixture(t);
    await store.updateSession('sm', { nativeContextNeedsCheckpoint: true });
    const list = store.listMessagePage.bind(store);
    const resume = Promise.withResolvers();
    let recovering, turnId;
    t.mock.method(store, 'listMessagePage', async (...args) => {
      const history = await list(...args);
      const reservation = (await store.getSession('sm')).queueDispatch;
      turnId = reservation.turnId;
      t.mock.timers.tick(120001);
      await store.upsertHost({ hostId: takeover === 'offline host' ? 'b' : 'a', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
      if (takeover === 'heartbeat') await recoverHostQueues(store, 'a', { idle: true });
      if (takeover === 'heartbeat preparing') {
        t.mock.method(store, 'listMessagePage', async (...args) => {
          await resume.promise;
          return list(...args);
        }, { times: 1 });
        recovering = recoverHostQueues(store, 'a', { idle: true });
        await new Promise(setImmediate);
        assert.notEqual((await store.getSession('sm')).queueDispatch.leaseOwner, reservation.leaseOwner);
      }
      if (takeover === 'busy runner') await store.updateSession('sm', {
        superMasterLease: { token: 'other-runner', expiresAt: Date.now() + 60000 },
      });
      if (takeover === 'Stop') await handleStopSession(req({}, headers, { sessionId: 'sm' }));
      return history;
    }, { times: 1 });

    // This input is already bound to the old queue when preparation starts.
    const response = await submitInteractiveSessionTurn(store, await store.getSession('sm'),
      { memberId: 'owner', role: 'owner' }, { prompt: 'Survive slow history' }).finally(async () => {
      resume.resolve();
      await recovering;
    });
    if (takeover === 'busy runner') {
      await recoverHostQueues(store, 'a', { idle: true });
      assert.equal((await store.getSession('sm')).queueDispatch.turnId, turnId);
      await store.updateSession('sm', { superMasterLease: null });
    }
    await recoverHostQueues(store, 'a', { idle: true });
    const starts = sent.filter((e) => e.type === 'turn.start');
    const users = (await store.listMessages('sm')).filter((message) => message.role === 'user');
    assert.equal((await store.getSession('sm')).queueDispatch, null);
    if (takeover === 'Stop') {
      assert.equal(response.status, 409);
      assert.deepEqual(starts, []);
      assert.deepEqual(users, []);
      return;
    }
    assert.equal(response.status, 202);
    assert.equal(response.jsonBody.turnId, turnId);
    assert.deepEqual(users, [response.jsonBody.message]);
    assert.equal(starts[0].hostId, takeover === 'offline host' ? 'b' : 'a');
    assert.deepEqual(starts.map((e) => [e.turnId, e.payload.runnerEpoch, e.payload.sourceMessageId]),
      [[turnId, 2, response.jsonBody.message.messageId]]);
    assert.equal(starts[0].payload.prompt.split('Survive slow history').length, 2);
  });
}

test('native context: an expired enqueue cannot overwrite the polling-only retry of the same attempt', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, compact } = await fixture(t);
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const { orders: [order], wakeOptions } = await prepareHiddenWake(store);
  const send = () => wakeWorkOrderFollowup({ ...wakeOptions, order, dispatch: dispatchTurnStartReliably });
  const enqueue = store.enqueuePendingTurn.bind(store);
  let replacement;
  t.mock.method(store, 'enqueuePendingTurn', async (...args) => {
    // The write committed but the response was lost. The sender retries after takeover.
    const interrupted = await enqueue(...args);
    t.mock.timers.tick(FOLLOWUP_LEASE_MS + 1);
    await store.upsertHost({ hostId: 'a', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
    assert.equal((await compact()).status, 201);
    assert.equal(await store.getPendingTurn('a', interrupted.turnId), null);
    const retry = await send();
    assert.equal(retry.followupHook.wakeAttempts, 1);
    replacement = await store.getPendingTurn('a', interrupted.turnId);
    assert.equal(replacement.envelope.payload.runnerEpoch, 2);
    return enqueue(...args);
  }, { times: 1 });
  await send();
  assert.deepEqual(await store.getPendingTurn('a', replacement.turnId), replacement);
  assert.deepEqual(await filterQueuePendingTurns(store, [replacement]), [replacement]);
});

test('native context: a losing activation cannot unregister the winner after its host ACK', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, compact, reply } = await fixture(t);
  const { orders: [order], wakeOptions, pending } = await prepareHiddenWake(store, { interrupt: true });
  assert.equal((await compact()).status, 201);
  const send = () => wakeWorkOrderFollowup({ ...wakeOptions, order, dispatch: dispatchTurnStartReliably });
  const mutate = store.mutateSession.bind(store);
  let takenOver = false;
  t.mock.method(store, 'mutateSession', async (...args) => {
    const outcome = await mutate(...args);
    if (!takenOver && outcome.session?.superMasterActiveTurns?.[pending.turnId]) {
      takenOver = true;
      t.mock.timers.tick(FOLLOWUP_LEASE_MS + 1);
      assert.equal((await send()).followupHook.status, 'wake_pending', 'a live registration blocks another wake');
      // Model a peer cleaning the abandoned registration while the old writer is suspended.
      await store.updateSession('sm', { queueActiveTurns: {}, superMasterActiveTurns: {} });
      const winner = await send();
      assert.equal(winner.followupHook.status, 'enqueued');
      const record = await store.getPendingTurn('a', pending.turnId);
      assert.deepEqual(await filterQueuePendingTurns(store, [record]), [record]);
      assert.equal((await ackWake(pending.turnId)).jsonBody.acked, true);
    }
    return outcome;
  });
  await send();
  assert.ok(takenOver);
  assert.equal((await reply(pending.turnId)).status, 201);
  assert.equal((await store.getWorkOrder('sm', order.workOrderId)).followupHook.wakeAttempts, 1);
});

for (const retryVia of ['poll', 'Continue']) {
  test(`native context: ${retryVia} retries a failed retirement ACK before TTL, independently of patrol`, async (t) => {
    const { store, submit, reply, sent, headers } = await fixture(t);
    const { pending } = await prepareHiddenWake(store, { interrupt: true });
    const user = (await submit('Recover now')).jsonBody;
    const ack = store.ackPendingTurn.bind(store);
    let attempts = 0;
    t.mock.method(store, 'ackPendingTurn', async (hostId, turnId, options) => {
      if (turnId === pending.turnId && ++attempts === 1) throw new Error('Temporary storage outage');
      return ack(hostId, turnId, options);
    });
    const reject = (id) => reply(id, 'a', 'Needs checkpoint', 'sm', nativeContextLoss);
    assert.equal((await reject(user.turnId)).jsonBody.nativeContextReplayed, true);
    const replay = sent.filter((event) => event.type === 'turn.start').at(-1);
    await reject(replay.turnId);
    assert.equal((await store.getSession('sm')).queuePaused.interruptedTurnId, replay.turnId);
    if (retryVia === 'poll') {
      assert.deepEqual(await filterQueuePendingTurns(store, [pending]), []);
      assert.equal(await store.getPendingTurn('a', pending.turnId), null);
    }
    const result = await handleSessionQueue(req({ action: 'resume_interrupted', turnId: replay.turnId }, headers,
      { sessionId: 'sm' }), { operation: 'RECOVER' });
    assert.equal(result.status, 200);
    assert.equal(attempts, 2);
    assert.equal(await store.getPendingTurn('a', pending.turnId), null);
    assert.deepEqual(sent.filter((event) => event.type === 'turn.start').map((event) => event.payload.runnerEpoch), [1, 2, 3]);
  });
}

for (const change of ['new claim', 'pending merge receipt']) {
  test(`native context: a ${change} before the idle heartbeat invalidates checkpoint eligibility`, async (t) => {
    const { store, compact } = await fixture(t);
    const precondition = { kind: 'pr_merged', repo: 'example/project', prNumber: 7 };
    const { pending, orders: [order] } = await prepareHiddenWake(store, { interrupt: true, precondition });
    await store.upsertHost({ hostId: 'a', busy: true, activeTurnsCount: 1 });
    const getHost = store.getHost.bind(store);
    t.mock.method(store, 'getHost', async (id) => {
      await store.mutateWorkOrder('sm', order.workOrderId, (latest) => ({ patch: change === 'new claim'
        ? { followupHook: { ...latest.followupHook, wakeLeaseUntil: Date.now() + FOLLOWUP_LEASE_MS } }
        : { verificationStrategy: 'hub_unified_premerge', mergeState: { ...precondition, status: 'merging' } } }));
      await store.upsertHost({ hostId: 'a', busy: false, activeTurnsCount: 0, queuedTurnsCount: 0 });
      return getHost(id);
    }, { times: 1 });
    assert.equal((await compact()).status, 409);
    assert.equal((await store.getSession('sm')).runnerEpoch || 1, 1);
    assert.deepEqual(await store.getPendingTurn('a', pending.turnId), pending);
  });
}

test('a polled background wake keeps readonly authorization without queue pressure or PubSub', async (t) => {
  const { store, sent, headers } = await fixture(t);
  const { wakeTurnId, pending } = await enqueueHiddenWake(store, { ack: false, live: true });
  assert.ok(!sent.some((event) => event.type === 'turn.start' && event.turnId === wakeTurnId));
  const [polled] = await filterQueuePendingTurns(store, [pending], { forHostPoll: true });

  await handleSessionQueue(req({ prompt: 'New user message', clientItemId: 'queued-behind-wake' }, headers, { sessionId: 'sm' }),
    { operation: 'POST' });
  assert.deepEqual((await store.getSession('sm')).queuedTurns.map((item) => item.prompt), ['New user message']);
  assert.equal(sent.some((event) => event.type === 'turn.queue_pressure' && event.turnId === wakeTurnId), false);
  assert.equal(polled.envelope.payload.executionMode, 'readonly');
  assert.equal(polled.envelope.payload.autoApprove, false);
  assert.equal(polled.envelope.payload.queuePressure, undefined);
});

test('native context does not rotate a cold replacement again for an adjacent background wake', async (t) => {
  const { store, reply, submit, compact, sent } = await fixture(t);
  const first = await submit('Previous turn');
  await reply(first.jsonBody.turnId, 'a', 'Ready', 'sm', { nativeContext: true, externalSessionId: 'native-original' });
  assert.equal((await compact()).jsonBody.runnerEpoch, 2);
  const { wakeTurnId } = await enqueueHiddenWake(store, { batch: true });

  const rejected = await reply(wakeTurnId, 'a', 'SDK rejects the unbound epoch', 'sm', nativeContextLoss);
  assert.equal(rejected.jsonBody.nativeContextReplayed, undefined);
  assert.equal(rejected.jsonBody.message.recoveryMeta.canResume, false);
  const failed = await store.getSession('sm');
  assert.equal(failed.runnerEpoch, 2);
  assert.equal(failed.nativeContextNeedsCheckpoint, true);
  assert.equal(sent.some((event) => event.turnId?.startsWith('t_native_wake_')), false);

  const { phaseChange } = rejected.jsonBody;
  assert.equal(phaseChange?.reason, 'native_checkpoint_recovery');
  const successor = await store.getSession(phaseChange.sessionId);
  assert.equal(successor.runnerEpoch, 1);
  assert.notEqual(successor.nativeContextNeedsCheckpoint, true);
  assert.equal((await store.listMessages('sm')).filter((message) => message.compactMeta).length, 1);
});

test('Super Master: polling a split pending wake restores only the authorized matching command', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store } = await fixture(t);
  const { wakeTurnId, pending } = await enqueueHiddenWake(store, { ack: false });
  const original = (await store.getSession('sm')).queueActiveTurns[wakeTurnId];
  await store.updateSession('sm', { queueActiveTurns: {} });
  // Outbox GC starts at ten minutes, but an unclaimed command is valid for fifteen.
  t.mock.timers.tick(11 * 60000);
  await recoverHostQueues(store, 'a', { idle: true });
  assert.ok(await store.getQueueOutbox('sm', original.nativeWakeOutboxId));
  const stale = structuredClone(pending);
  stale.envelope.payload.runnerEpoch++;
  assert.deepEqual(await filterQueuePendingTurns(store, [stale]), []);
  assert.deepEqual((await store.getSession('sm')).queueActiveTurns, {});
  const allowed = await filterQueuePendingTurns(store, [pending]);
  assert.deepEqual(allowed.map((record) => record.turnId), [wakeTurnId]);
  assert.equal((await store.getSession('sm')).queueActiveTurns[wakeTurnId].nativeWakeOutboxId, original.nativeWakeOutboxId);
  assert.equal((await store.getPendingTurn('a', wakeTurnId)).createdAt, pending.createdAt);
  assert.deepEqual(await filterQueuePendingTurns(store, [stale]), []);
  await store.ackPendingTurn('a', wakeTurnId);
  assert.deepEqual(await filterQueuePendingTurns(store, [pending]), []);
});

const ackWake = (turnId) => handleAckPendingTurn(req({}, {
  authorization: 'Bearer host-token', 'x-hub-host-id': 'a',
}, { turnId }));

test('Super Master: an ACK racing the last pending read fences split registration', async (t) => {
  const { store } = await fixture(t);
  const { wakeTurnId, pending } = await enqueueHiddenWake(store, { ack: false });
  await store.updateSession('sm', { queueActiveTurns: {} });
  const getPending = store.getPendingTurn.bind(store);
  t.mock.method(store, 'getPendingTurn', async (...args) => {
    const snapshot = await getPending(...args);
    assert.equal((await ackWake(wakeTurnId)).jsonBody.acked, true);
    return snapshot;
  }, { times: 1 });
  assert.deepEqual(await filterQueuePendingTurns(store, [pending]), []);
  assert.equal(await getPending('a', wakeTurnId), null);
  const current = await store.getSession('sm');
  assert.deepEqual(current.queueActiveTurns, {});
  assert.ok(current.superMasterActiveTurns[wakeTurnId]);
});

test('Super Master: a durable ACK suppresses redelivery even when pending deletion fails', async (t) => {
  const { store } = await fixture(t);
  const { wakeTurnId, pending } = await enqueueHiddenWake(store, { batch: true, ack: false });
  t.mock.method(store, 'ackPendingTurn', async () => { throw new Error('Deletion interrupted'); }, { times: 1 });
  await assert.rejects(ackWake(wakeTurnId), /Deletion interrupted/);
  assert.ok(await store.getPendingTurn('a', wakeTurnId));
  assert.deepEqual(await filterQueuePendingTurns(store, [pending]), []);
  await recoverHostQueues(store, 'a', { activeSessionIds: ['sm'], activeTurnIds: [wakeTurnId] });
  assert.equal(await store.getPendingTurn('a', wakeTurnId), null);
  assert.ok((await store.getSession('sm')).superMasterActiveTurns[wakeTurnId]);
});

test('Super Master: settling a sibling does not overwrite a split ACK or delete a replacement row', async (t) => {
  const { store, submit, reply } = await fixture(t);
  const { wakeTurnId, pending } = await enqueueHiddenWake(store, { ack: false });
  const wakeActive = (await store.getSession('sm')).superMasterActiveTurns[wakeTurnId];
  // Simulate a sibling user turn arriving while a background wake is already in flight.
  await store.updateSession('sm', { queueActiveTurns: {}, superMasterActiveTurns: {} });
  const user = (await submit('Sibling')).jsonBody.turnId;
  const active = (await store.getSession('sm')).queueActiveTurns;
  const smActive = (await store.getSession('sm')).superMasterActiveTurns;
  await store.updateSession('sm', {
    queueActiveTurns: { [user]: active[user] },
    superMasterActiveTurns: { ...smActive, [wakeTurnId]: wakeActive },
  });
  const append = store.appendMessage.bind(store);
  t.mock.method(store, 'appendMessage', async (...args) => {
    const saved = await append(...args);
    t.mock.method(store, 'ackPendingTurn', async () => { throw new Error('Lost after ACK'); }, { times: 1 });
    await assert.rejects(ackWake(wakeTurnId), /Lost after ACK/);
    return saved;
  }, { times: 1 });
  assert.equal((await reply(user)).status, 201);
  assert.deepEqual(await filterQueuePendingTurns(store, [pending]), []);
  const replacement = structuredClone(pending.envelope);
  replacement.payload.prompt = 'Replacement command';
  await store.enqueuePendingTurn('a', wakeTurnId, replacement);
  await recoverHostQueues(store, 'a', { idle: true, now: Date.now() + 120000 });
  assert.equal((await store.getPendingTurn('a', wakeTurnId)).envelope.payload.prompt, 'Replacement command');
});

test('Super Master: pending removal during authorization does not resurrect a split wake', async (t) => {
  const { store } = await fixture(t);
  const { wakeTurnId, pending } = await enqueueHiddenWake(store, { ack: false });
  await store.updateSession('sm', { queueActiveTurns: {} });
  const list = store.listHosts.bind(store);
  t.mock.method(store, 'listHosts', async () => {
    await store.ackPendingTurn('a', wakeTurnId);
    return list();
  }, { times: 1 });
  assert.deepEqual(await filterQueuePendingTurns(store, [pending]), []);
  assert.deepEqual((await store.getSession('sm')).queueActiveTurns, {});
});

async function splitNativeWake({ store, reply }) {
  const { wakeTurnId, currentOrders: [order] } = await enqueueHiddenWake(store);
  const loss = await reply(wakeTurnId, 'a', 'Checkpoint required', 'sm', nativeContextLoss);
  assert.equal(loss.jsonBody.nativeContextReplayed, true);
  const [{ turnId }] = await store.listPendingTurns('a');
  const session = await store.getSession('sm');
  const { followupWakeTurnId, ...legacy } = session.superMasterActiveTurns[turnId];
  // Older replays retain the reverse binding only on the original completion.
  await store.updateSession('sm', { queueActiveTurns: {}, superMasterActiveTurns: { [turnId]: legacy } });
  return { turnId, wakeTurnId, order };
}

test('Super Master: an idle split native replay cannot strand Continue or consume another retry', async (t) => {
  const env = await fixture(t);
  const { store, reply, submit, headers, sent } = env;
  const { turnId, wakeTurnId, order } = await splitNativeWake(env);
  t.mock.method(store, 'ackPendingTurn', async () => { throw new Error('Lost after ACK'); }, { times: 1 });
  await assert.rejects(ackWake(turnId), /Lost after ACK/);
  // Recreate legacy overlap; normal intake now queues behind this replay.
  const { superMasterActiveTurns: split } = await store.getSession('sm');
  await store.updateSession('sm', { superMasterActiveTurns: {} });
  const user = (await submit('Interrupted user instruction')).jsonBody;
  const { superMasterActiveTurns: foreground } = await store.getSession('sm');
  await store.updateSession('sm', { superMasterActiveTurns: { ...split, ...foreground } });
  const queued = await queueTwoUserMessages(store, headers);
  await reply(user.turnId, 'a', 'Checkpoint required', 'sm', nativeContextLoss);
  const paused = (await store.getSession('sm')).queuePaused;
  assert.equal(paused.interruptedTurnId, user.turnId);
  const now = Date.now() + 2 * 3600000;
  await recoverHostQueues(store, 'a', { idle: true, now });
  assert.equal(await store.getPendingTurn('a', turnId), null, 'an acknowledged replay must not block for its seven-day TTL');
  await recoverHostQueues(store, 'a', { idle: true, now: now + 1000 });
  assert.ok((await store.getSession('sm')).superMasterActiveTurns[turnId]);
  await recoverHostQueues(store, 'a', { idle: true, now: now + 30000 });
  const healed = await store.getSession('sm');
  assert.deepEqual(healed.superMasterActiveTurns, {});
  assert.deepEqual(healed.queuePaused, paused);
  assert.deepEqual(healed.queuedTurns, queued);
  assert.equal(healed.superMasterCompletedTurns[turnId].followupWakeTurnId, wakeTurnId);
  assert.equal((await store.getWorkOrder('sm', order.workOrderId)).followupHook.auditTrail.at(-1).reason, 'wake_turn_failed');
  const resume = await handleSessionQueue(req({ action: 'resume_interrupted', turnId: user.turnId },
    headers, { sessionId: 'sm' }), { operation: 'RECOVER' });
  assert.equal(resume.status, 200);
  const starts = sent.filter((event) => event.type === 'turn.start');
  assert.ok(!starts.some((event) => event.turnId.startsWith('t_native_wake_')));
  assert.equal(starts.at(-1).payload.sourceMessageId, user.message.messageId);
});

test('Super Master: a split replay poll preserves its one-shot budget and pre-start failure cannot pause users', async (t) => {
  const env = await fixture(t);
  const { store, headers, reply } = env;
  const { turnId, wakeTurnId, order } = await splitNativeWake(env);
  const pending = await store.getPendingTurn('a', turnId);
  assert.deepEqual((await filterQueuePendingTurns(store, [pending])).map((row) => row.turnId), [turnId]);
  const active = (await store.getSession('sm')).queueActiveTurns[turnId];
  assert.equal(active.followupWakeTurnId, wakeTurnId);
  assert.equal(active.nativeContextRetries, 1);
  assert.equal((await ackWake(turnId)).jsonBody.acked, true);
  const queued = await queueTwoUserMessages(store, headers);
  const report = () => reply(turnId, 'a', 'SDK unavailable', 'sm', { ...nativeContextLoss, failurePhase: 'pre_start' });
  const response = await report();
  assert.equal(response.status, 201);
  assert.equal((await report()).jsonBody.message.messageId, response.jsonBody.message.messageId);
  const { followupHook } = await store.getWorkOrder('sm', order.workOrderId);
  assert.equal(followupHook.receivedMessageId, response.jsonBody.message.messageId);
  assert.equal(followupHook.auditTrail.at(-1).reason, 'wake_turn_failed');
  await assertUserQueueContinues(env, queued);
});

test('Super Master: a real receipt before split replay repair settles the original follow-up', async (t) => {
  const env = await fixture(t);
  const { store, reply } = env;
  const { turnId, wakeTurnId, order } = await splitNativeWake(env);
  const result = await reply(turnId);
  assert.equal(result.status, 201);
  assert.equal((await store.getSession('sm')).superMasterCompletedTurns[turnId].followupWakeTurnId, wakeTurnId);
  assert.equal((await store.getWorkOrder('sm', order.workOrderId)).followupHook.receivedMessageId, result.jsonBody.message.messageId);
});

test('Super Master: a persisted terminal prevents polling a split replay before bookkeeping finishes', async (t) => {
  const env = await fixture(t);
  const { store } = env;
  const { turnId, order } = await splitNativeWake(env);
  const pending = await store.getPendingTurn('a', turnId);
  const receipt = await store.appendMessage('sm', {
    turnId, messageId: 'terminal-before-index', role: 'assistant', status: 'completed', content: 'Done',
  });
  assert.deepEqual(await filterQueuePendingTurns(store, [pending]), []);
  assert.deepEqual((await store.getSession('sm')).queueActiveTurns, {});
  await recoverHostQueues(store, 'a', { idle: true });
  assert.equal((await store.getWorkOrder('sm', order.workOrderId)).followupHook.receivedMessageId, receipt.messageId);
  assert.equal(await store.getPendingTurn('a', turnId), null);
});

test('Super Master: terminal saved during the idle scan wins over retirement', async (t) => {
  const { store, reply } = await fixture(t);
  const { wakeTurnId, currentOrders: [order] } = await enqueueHiddenWake(store);
  const now = Date.now() + 120000;
  await recoverHostQueues(store, 'a', { idle: true, now });
  const list = store.listMessages.bind(store);
  t.mock.method(store, 'listMessages', async (...args) => {
    const snapshot = await list(...args);
    await store.appendMessage('sm', {
      turnId: wakeTurnId, messageId: 'saved-before-crash', role: 'assistant', status: 'completed', content: 'Finished',
    });
    return snapshot;
  }, { times: 1 });
  await recoverHostQueues(store, 'a', { idle: true, now: now + 30000 });
  assert.ok((await store.getSession('sm')).superMasterActiveTurns[wakeTurnId]);
  await recoverHostQueues(store, 'a', { idle: true, now: now + 60000 });
  assert.equal((await store.getWorkOrder('sm', order.workOrderId)).followupHook.receivedMessageId, 'saved-before-crash');
  assert.equal((await reply(wakeTurnId)).jsonBody.message.messageId, 'saved-before-crash');
});

test('Super Master: both patrols defer retired wakes during a pause and its protected replay', async (t) => {
  const { store } = await fixture(t);
  const { currentOrders: [order], wakeOptions, wakeTurnId } = await enqueueHiddenWake(store);
  await store.updateSession('sm', { queuePaused: { interruptedTurnId: 'user' }, queueActiveTurns: {} });
  const nowMs = Date.now() + 32 * 60000;
  for (const now of [nowMs - 30000, nowMs]) await recoverHostQueues(store, 'a', { idle: true, now });
  assert.ok(!(await store.getSession('sm')).superMasterActiveTurns[wakeTurnId]);
  const options = { ...wakeOptions, nowMs, dispatch: () => assert.fail('Recovery must not be preempted') };
  for (const patch of [{}, { queuePaused: null, queuedTurns: [{ nativeReplayMessageId: 'source' }] },
    { queuedTurns: [], queueActiveTurns: { retry: { nativeReplayMessageId: 'source' } } }]) {
    await store.updateSession('sm', patch);
    await reconcileWorkOrderFollowup({ ...options, order });
    await detectAndRedeliverMissedFollowups({ ...options, orders: [order] });
    assert.deepEqual((await store.getWorkOrder('sm', order.workOrderId)).followupHook, order.followupHook);
  }
});

for (const batch of [false, true]) {
  test(`native context silently replays an acknowledged ${batch ? 'batched' : 'single'} wake without changing its followup lease`, async (t) => {
    const { store, reply, submit, sent, headers } = await fixture(t);
    const first = await submit('Previous long turn');
    await reply(first.jsonBody.turnId, 'a', 'Context ready', 'sm', { nativeContext: true, externalSessionId: 'native-session' });
    const longTurn = await submit('Long turn after binding');
    const savedActive = {
      queueActiveTurns: (await store.getSession('sm')).queueActiveTurns,
      superMasterActiveTurns: (await store.getSession('sm')).superMasterActiveTurns,
    };
    // Simulate a wake already acknowledged before longTurn finished and rotated native context.
    await store.updateSession('sm', { queueActiveTurns: {}, superMasterActiveTurns: {} });
    const { wakeTurnId, wakeMessageId, currentOrders, wakeOptions, pending } = await enqueueHiddenWake(store, { batch });
    const withWake = await store.getSession('sm');
    await store.updateSession('sm', {
      queueActiveTurns: { ...savedActive.queueActiveTurns, ...withWake.queueActiveTurns },
      superMasterActiveTurns: { ...savedActive.superMasterActiveTurns, ...withWake.superMasterActiveTurns },
    });
    await reply(longTurn.jsonBody.turnId, 'a', 'Finished without verified compaction');
    assert.equal((await store.getSession('sm')).nativeContextNeedsCheckpoint, true);
    const report = () => reply(wakeTurnId, 'a', 'SDK requires a checkpoint', 'sm', nativeContextLoss);
    const receipts = await Promise.all([report(), report()]);
    assert.ok(receipts.every((receipt) => receipt.jsonBody.nativeContextReplayed === true), JSON.stringify(receipts));
    const replays = (await store.listPendingTurns('a')).map(({ envelope }) => envelope)
      .filter((event) => event.payload.sourceMessageId === wakeMessageId);
    assert.equal(replays.length, 1);
    const [replay] = replays;
    assert.notEqual(replay.turnId, wakeTurnId);
    assert.equal(replay.payload.runnerEpoch, 2);
    assert.equal(replay.payload.nativeContextSessionId, undefined);
    assert.equal(replay.payload.executionMode, 'readonly');
    assert.equal(replay.payload.autoApprove, false);
    assert.match(replay.payload.prompt, /Super Master Handover Context/);
    assert.ok(replay.payload.prompt.includes(pending.envelope.payload.prompt));
    assert.equal((await store.listMessages('sm')).some((message) => message.status === 'failed'), false);

    for (const order of currentOrders) {
      const current = await store.getWorkOrder('sm', order.workOrderId);
      assert.deepEqual(current.followupHook, order.followupHook, 'checkpoint does not consume another attempt or mark received');
      const swept = await reconcileWorkOrderFollowup({ ...wakeOptions, order: current });
      assert.equal(swept.followupHook.status, 'enqueued', 'patrol must not settle the retired turn');
    }

    if (batch) {
      const queued = await queueTwoUserMessages(store, headers);
      const exhausted = await reply(replay.turnId, 'a', 'SDK requires a checkpoint again', 'sm', nativeContextLoss);
      assert.equal(exhausted.jsonBody.nativeContextReplayed, undefined);
      assert.match(exhausted.jsonBody.message.content, /后台跟进.*上下文/);
      assert.equal(exhausted.jsonBody.message.recoveryMeta.canResume, false);
      assert.ok(!(await store.listPendingTurns('a')).some(({ envelope }) => envelope.payload.sourceMessageId === wakeMessageId));
      for (const { workOrderId } of currentOrders) {
        const { followupHook } = await store.getWorkOrder('sm', workOrderId);
        assert.equal(followupHook.status, 'received');
        assert.equal(followupHook.receivedMessageId, exhausted.jsonBody.message.messageId);
        assert.equal(followupHook.auditTrail.at(-1).reason, 'wake_turn_failed');
      }
      const orders = await Promise.all(currentOrders.map(({ workOrderId }) => store.getWorkOrder('sm', workOrderId)));
      const beforeCooldown = await detectAndRedeliverMissedFollowups({ ...wakeOptions, orders });
      assert.equal(beforeCooldown.redelivered, 0);
      await assertUserQueueContinues({ store, reply, sent }, queued);
    } else {
      const completed = await reply(replay.turnId, 'a', 'Follow-up result');
      const [{ workOrderId }] = currentOrders;
      const { followupHook } = await store.getWorkOrder('sm', workOrderId);
      assert.equal(followupHook.receivedMessageId, completed.jsonBody.message.messageId);
      assert.equal(followupHook.auditTrail.some((entry) => entry.reason === 'wake_turn_failed'), false);
      const disposed = await disposeWorkOrderFollowup(store, 'sm', workOrderId, { disposition: 'no_action', note: 'Already resolved' });
      assert.equal(disposed.workOrder.followupHook.status, 'disposed');
    }
  });
}

test('both patrols preserve an acknowledged active replay past the original wake cooldown', async (t) => {
  const { store, reply } = await fixture(t);
  const { wakeTurnId, currentOrders, wakeOptions } = await enqueueHiddenWake(store);
  assert.equal((await reply(wakeTurnId, 'a', 'SDK requires a checkpoint', 'sm', nativeContextLoss)).jsonBody.nativeContextReplayed, true);
  const [replay] = await store.listPendingTurns('a');
  await store.ackPendingTurn('a', replay.turnId);
  const [{ workOrderId }] = currentOrders;
  const { workOrder: order } = await store.mutateWorkOrder('sm', workOrderId, (current) => ({
    patch: { followupHook: { ...current.followupHook, enqueuedAt: new Date(Date.now() - 31 * 60_000).toISOString() } },
  }));
  const noDuplicate = { ...wakeOptions, dispatch: async () => assert.fail('An active replay must not be redelivered') };
  for (const nowMs of [Date.now(), Date.now() + FOLLOWUP_MISSED_CHECK_MS + 1]) {
    const single = await reconcileWorkOrderFollowup({ ...noDuplicate, order, nowMs });
    assert.deepEqual(single.followupHook, order.followupHook);
    const batch = await detectAndRedeliverMissedFollowups({ ...noDuplicate, orders: [order], nowMs });
    assert.equal(batch.redelivered, 0);
    assert.equal(batch.exhausted, 0);
  }
  assert.deepEqual((await store.getWorkOrder('sm', workOrderId)).followupHook, order.followupHook);
  const completed = await reply(replay.turnId, 'a', 'Follow-up result');
  assert.equal((await store.getWorkOrder('sm', workOrderId)).followupHook.receivedMessageId, completed.jsonBody.message.messageId);
});

async function assertOrphanReceiptRace(t, firstWriter) {
  const { store, reply, sent, headers } = await fixture(t);
  const { recoverHostQueues } = require('../src/functions/sessionQueue');
  const { DRAIN_RECOVERY_GRACE_MS } = require('../src/lib/sessionQueue');
  const { wakeTurnId, wakeMessageId, currentOrders: [{ workOrderId }] } = await enqueueHiddenWake(store);
  const result = await reply(wakeTurnId, 'a', 'SDK requires a checkpoint', 'sm', nativeContextLoss);
  assert.equal(result.jsonBody.nativeContextReplayed, true);
  const starts = () => sent.filter((event) => event.type === 'turn.start');
  const [{ envelope: replay }] = await store.listPendingTurns('a');
  assert.equal(replay.payload.sourceMessageId, wakeMessageId);
  assert.ok(await store.getPendingTurn('a', replay.turnId));
  await store.ackPendingTurn('a', replay.turnId);
  assert.equal(Boolean(await store.getPendingTurn('a', replay.turnId)), false);
  const queued = await queueTwoUserMessages(store, headers);
  assert.deepEqual(starts(), []);

  const active = (await store.getSession('sm')).queueActiveTurns[replay.turnId];
  assert.equal(active.followupWakeTurnId, wakeTurnId);
  assert.ok(!(await store.listMessages('sm')).some((message) => message.turnId === replay.turnId));
  const now = Date.parse(active.deliveredAt || active.createdAt) + DRAIN_RECOVERY_GRACE_MS;
  const orphanId = `m_orphan_${replay.turnId}`;
  const hostReceiptId = `m_late_${replay.turnId}`;
  const report = () => reply(replay.turnId, 'a', 'Late host failure', 'sm', {
    messageId: hostReceiptId, role: 'system', status: 'failed', failurePhase: 'mid_turn', zeroSideEffect: false,
  });
  const checkpoint = Promise.withResolvers();
  const resumeRecovery = Promise.withResolvers();
  const hostAttempt = Promise.withResolvers();
  let waitingForHost = false;
  if (firstWriter === 'orphan') {
    const append = store.appendMessage.bind(store);
    t.mock.method(store, 'appendMessage', async (sessionId, message, ...options) => {
      const saved = await append(sessionId, message, ...options);
      if (message.messageId === orphanId) {
        checkpoint.resolve();
        await resumeRecovery.promise;
      }
      return saved;
    });
    const mutate = store.mutateSession.bind(store);
    t.mock.method(store, 'mutateSession', async (...args) => {
      const result = await mutate(...args);
      if (waitingForHost) hostAttempt.resolve();
      return result;
    });
  } else {
    const list = store.listMessages.bind(store);
    t.mock.method(store, 'listMessages', async (...args) => {
      const snapshot = await list(...args);
      if (store.listMessages.mock.callCount() === 1) {
        checkpoint.resolve();
        await resumeRecovery.promise;
      }
      return snapshot;
    });
  }
  const recovery = recoverHostQueues(store, 'a', {
    idle: true, activeSessionIds: [], activeTurnIds: [], hostStartedAt: new Date(now).toISOString(), now,
  });
  let lateReport;
  try {
    assert.equal(await Promise.race([checkpoint.promise.then(() => true), recovery.then(() => false)]), true);
    waitingForHost = true;
    lateReport = report();
    await (firstWriter === 'orphan' ? Promise.race([hostAttempt.promise, lateReport]) : lateReport);
  } finally {
    resumeRecovery.resolve();
    await recovery;
  }
  const late = await lateReport;
  const terminal = (await store.listMessages('sm')).filter((message) => message.turnId === replay.turnId);
  const [receipt] = terminal;
  assert.deepEqual(terminal.map((message) => message.messageId), [firstWriter === 'orphan' ? orphanId : hostReceiptId]);
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.failurePhase, firstWriter === 'orphan' ? 'orphan' : 'mid_turn');
  assert.equal(receipt.zeroSideEffect, false);
  assert.doesNotMatch(receipt.content, /暂停/);
  assert.equal(late.jsonBody.message?.messageId, receipt.messageId);
  const { followupHook } = await store.getWorkOrder('sm', workOrderId);
  assert.equal(followupHook.receivedMessageId, receipt.messageId);
  assert.equal(followupHook.auditTrail.at(-1).reason, 'wake_turn_failed');
  const recovered = await store.getSession('sm');
  assert.equal(recovered.superMasterCompletedTurns[replay.turnId]?.messageId, receipt.messageId);
  assert.equal(recovered.queueActiveTurns[replay.turnId], undefined);
  assert.equal(recovered.superMasterActiveTurns[replay.turnId], undefined);
  assert.equal(Boolean(recovered.queuePaused), false);

  const duplicate = await report();
  assert.equal(duplicate.jsonBody.message?.messageId, receipt.messageId);
  await assertUserQueueContinues({ store, reply, sent }, queued);
  assert.equal((await reply(starts().at(-1).turnId)).status, 201);
  assert.deepEqual(starts().map((event) => event.turnId), queued.map((item) => `t_${item.id}`));
  const settled = await store.getSession('sm');
  assert.deepEqual(settled.queueActiveTurns, {});
  assert.equal(Boolean(settled.queuePaused), false);
  assert.deepEqual((await store.listMessages('sm')).filter((message) => message.turnId === replay.turnId)
    .map((message) => message.messageId), [receipt.messageId]);
}

for (const firstWriter of ['orphan', 'host']) {
  test(`orphan recovery and a late host failure share one background wake receipt (${firstWriter} first)`,
    { timeout: 5000 }, (t) => assertOrphanReceiptRace(t, firstWriter));
}

test('native context preserves the wake prompt when activating an existing pending trigger', async (t) => {
  const { store, reply } = await fixture(t);
  const { wakeTurnId, wakeMessageId, pending } = await enqueueHiddenWake(store, { resumePending: true });
  const result = await reply(wakeTurnId, 'a', 'SDK requires a checkpoint', 'sm', nativeContextLoss);
  assert.equal(result.jsonBody.nativeContextReplayed, true);
  const replay = (await store.listPendingTurns('a')).find(({ envelope }) => envelope.payload.sourceMessageId === wakeMessageId);
  assert.ok(replay?.envelope.payload.prompt.includes(pending.envelope.payload.prompt));
});

test('native context serial verification failure settles verification and drains two user messages in order', async (t) => {
  const { store, reply, sent, headers } = await fixture(t);
  await store.saveSuperMasterPolicy('owner', { parallelVerification: false });
  const order = await store.createWorkOrder('sm', {
    workOrderId: 'verify-native-context', dispatchedBySuperMasterSessionId: 'sm',
    batchAttempt: 1, status: 'completed', targetHostIds: ['b'],
    nodes: { b: { status: 'completed', resultPreview: 'Test passed' } },
  });
  const { turnId } = await triggerSuperMasterWorkOrderVerification(store, 'sm', order);
  await store.updateSession('sm', { queueActiveTurns: { [turnId]: { hostId: 'a' } } });
  const queued = await queueTwoUserMessages(store, headers);
  await store.updateSession('sm', { queueActiveTurns: {} });
  const result = await reply(turnId, 'a', 'SDK requires a checkpoint', 'sm', nativeContextLoss);
  assert.equal(result.status, 201);
  assert.equal(result.jsonBody.nativeContextReplayed, undefined);
  assert.equal((await store.getWorkOrder('sm', order.workOrderId)).verificationStatus, 'needs_lead_triage');
  await assertUserQueueContinues({ store, reply, sent }, queued);
});

test('native context does not replay a hidden independent verification trigger', async (t) => {
  const { store, reply, sent } = await fixture(t);
  const turnId = 't_hidden_verifier';
  const source = await store.appendMessage('sm', { turnId, role: 'system', hidden: true, content: 'Independent verification',
    superMasterVerificationMeta: { roomId: 'sm', workOrderId: 'verification', verificationRunId: 'verify_1' } });
  await withSuperMasterLease(store, 'sm', (session) =>
    recordSuperMasterDelivery(store, session, source, turnId, 'queue', { registerQueueActive: true }));
  const result = await reply(turnId, 'a', 'Internal checkpoint required', 'sm', nativeContextLoss);
  assert.equal(result.status, 201);
  assert.equal(result.jsonBody.nativeContextReplayed, undefined);
  assert.equal(result.jsonBody.message.content, 'Internal checkpoint required');
  assert.equal(Boolean((await store.getSession('sm')).queuePaused), false);
  assert.equal(sent.some((event) => event.type === 'turn.start'), false);
});

test('native context rechecks the followup binding before dispatching a reserved wake replay', async (t) => {
  const { store, reply, sent } = await fixture(t);
  const { wakeTurnId, currentOrders } = await enqueueHiddenWake(store);
  const [{ workOrderId }] = currentOrders;
  const ack = store.ackPendingTurn.bind(store);
  store.ackPendingTurn = async (hostId, turnId) => {
    if (turnId === wakeTurnId) {
      await store.mutateWorkOrder('sm', workOrderId, () => ({ patch: { stoppedAt: new Date().toISOString() } }));
    }
    return ack(hostId, turnId);
  };
  const response = await reply(wakeTurnId, 'a', 'SDK requires a checkpoint', 'sm', nativeContextLoss);
  assert.equal(response.jsonBody.nativeContextReplayed, true);
  assert.equal(sent.some((event) => event.type === 'turn.start'), false);
  const session = await store.getSession('sm');
  assert.deepEqual(session.superMasterActiveTurns, {});
  assert.deepEqual(session.queueActiveTurns, {});
  assert.deepEqual(session.queueOutbox, []);
});

test('native context proof survives a zero-effect pre-start rejection but fails closed on a different SDK ID', async (t) => {
  const { store, submit, reply, sent } = await fixture(t);
  const initial = await submit('Establish a native binding');
  await reply(initial.jsonBody.turnId, 'a', 'Ready', 'sm', { nativeContext: true, externalSessionId: 'native-session' });
  const preStart = await submit('Temporary preflight error');
  await reply(preStart.jsonBody.turnId, 'a', 'Not started', 'sm', { ...nativeContextLoss, failurePhase: 'pre_start' });
  const unchanged = await store.getSession('sm');
  assert.equal(unchanged.nativeContextSessionId, 'native-session');
  assert.notEqual(unchanged.nativeContextNeedsCheckpoint, true);
  const next = await submit('Existing context still usable');
  assert.equal(sent.filter((event) => event.type === 'turn.start').at(-1).payload.nativeContextSessionId, 'native-session');
  await reply(next.jsonBody.turnId, 'a', 'Different session', 'sm', { nativeContext: true, externalSessionId: 'forked-session' });
  const rejected = await store.getSession('sm');
  assert.equal(rejected.nativeContextSessionId, '');
  assert.equal(rejected.nativeContextNeedsCheckpoint, true);
});

test('native context bypasses both Hub pressure thresholds', () => {
  const native = { nativeContext: true };
  assert.equal(contextPressure({ contextMessages: 1001 }, [], native), false);
  assert.equal(contextPressure({ contextBytes: 2 * 1024 * 1024 + 1 }, [], native), false);
});

test('explicit Automatic moves an existing Chief to a healthy host without replacing its session', async (t) => {
  const { store, headers, switchHost } = await fixture(t);
  for (const hostId of ['a', 'c']) {
    await store.upsertHost({ ...await store.getHost(hostId), status: 'offline' });
  }
  const reused = await handleCreateSession(req({ isSuperMaster: true }, headers));
  assert.equal(reused.jsonBody.session.hostId, 'a', 'omitting hostId only opens the existing Chief');
  const moved = await switchHost('');
  assert.equal(moved.status, 200);
  assert.equal(moved.jsonBody.session.sessionId, 'sm');
  assert.equal(moved.jsonBody.session.hostId, 'b');
  await store.upsertHost({ ...await store.getHost('b'), status: 'offline' });
  const unavailable = await switchHost('');
  assert.equal(unavailable.status, 409);
  assert.equal(unavailable.jsonBody.code, 'SUPER_MASTER_NO_HOST');
  assert.equal((await store.getSession('sm')).hostId, 'b');
});

test('manual compaction retains the same session, preferences, history and work-order room', async (t) => {
  const { store, submit, reply, compact, sent, headers } = await fixture(t);
  const first = await submit('Previous phase objective');
  await reply(first.jsonBody.turnId, 'a', 'Previous phase evidence');
  await store.createWorkOrder('sm', { workOrderId: 'pending', title: 'Review delivery', status: 'completed', verificationStatus: 'pending_verification' });
  const result = await handleSuperMasterCompact(req({ sessionId: 'sm' }, headers));
  assert.equal(result.status, 201);
  const next = result.jsonBody.session;
  assert.equal(next.sessionId, 'sm');
  assert.equal(next.runnerEpoch, 2);
  assert.equal(next.preferredModel, 'test-model');
  assert.equal(next.dshSessionId, '');
  assert.match(JSON.stringify(next.compactCheckpoint), /sm\/pending/);
  assert.ok(!result.jsonBody.previousSession.archivedAt);
  assert.equal(result.jsonBody.message.compactMeta.runnerEpoch, 2);
  assert.equal((await compact()).jsonBody.session.sessionId, next.sessionId);
  assert.equal((await store.getSession('sm')).runnerEpoch, 3);
  const created = await handleCreateSession(req({ isSuperMaster: true }, headers));
  assert.equal(created.jsonBody.session.sessionId, next.sessionId);
  const turn = await submit('First new phase instruction', next.sessionId);
  assert.match(sent.filter((e) => e.type === 'turn.start').at(-1).payload.prompt, /Previous phase objective/);
  assert.equal(sent.filter((e) => e.type === 'turn.start').at(-1).sessionId, 'sm');
  assert.equal(sent.filter((e) => e.type === 'turn.start').at(-1).payload.sessionEpoch, 3);
  assert.equal(sent.filter((e) => e.type === 'turn.start').at(-1).payload.participantId, 'sm_epoch_3');
  assert.equal((await reply(first.jsonBody.turnId, 'a', 'Stale epoch result')).status, 409);
  await reply(turn.jsonBody.turnId, 'a', 'Next phase answer', next.sessionId);
  await submit('Stay in new phase', next.sessionId);
  assert.doesNotMatch(sent.filter((e) => e.type === 'turn.start').at(-1).payload.prompt, /Handover Context/);
  const history = await handleListMessages(req({}, headers, { sessionId: 'sm' }));
  assert.ok(history.jsonBody.messages.some((m) => m.content === 'Previous phase evidence'));
  assert.equal(history.jsonBody.syncRequested, false);
});

test('cloud memory survives actual host switching and rollover on the first new turn', async (t) => {
  const { store, submit, reply, switchHost, rollover, sent } = await fixture(t);
  await require('../src/lib/superMasterMemory').saveSuperMasterMemory(store, 'owner', {
    category: 'decision', title: 'Permanent decision', content: 'Keep this cloud decision across hosts and phases.',
  });
  const first = await submit('Initial phase');
  await reply(first.jsonBody.turnId, 'a', 'Initial answer');
  await switchHost('b');
  const switched = await submit('Switched phase');
  assert.match(sent.filter((event) => event.type === 'turn.start').at(-1).payload.superMasterSystemPrompt,
    /Keep this cloud decision across hosts and phases/);
  await reply(switched.jsonBody.turnId, 'b', 'Switched answer');
  const rolled = await rollover();
  assert.equal(rolled.status, 201);
  const newTurn = await submit('First rollover turn', rolled.jsonBody.session.sessionId);
  assert.equal(newTurn.status, 202);
  assert.match(sent.filter((event) => event.type === 'turn.start').at(-1).payload.superMasterSystemPrompt,
    /Keep this cloud decision across hosts and phases/);
});

test('legacy context pressure preserves a busy queue and starts a phase when safe', async (t) => {
  const { store, submit, compact, headers, reply, sent } = await fixture(t);
  for (let i = 0; i < 60; i++) await store.appendMessage('sm', msg(`m${i}`, i % 2 ? 'assistant' : 'user', `History ${i}`, `t${Math.floor(i / 2)}`));
  await store.updateSession('sm', { superMasterActiveTurns: { running: { hostId: 'a' } } });
  assert.equal((await compact()).status, 409);
  const blocked = await submit('Queued, not rolled');
  assert.equal(blocked.jsonBody.session.sessionId, 'sm');
  assert.equal(blocked.jsonBody.session.runnerEpoch, 1);
  await handleStopSession(req({}, headers, { sessionId: 'sm' }));
  const next = await submit('Trigger safe automatic handover');
  assert.equal(next.status, 202);
  const sessionId = next.jsonBody.session.sessionId;
  assert.notEqual(sessionId, 'sm');
  assert.equal(next.jsonBody.session.runnerEpoch, 1);
  assert.equal(next.jsonBody.previousSession.sessionId, 'sm');
  assert.ok((await store.getSession(sessionId)).queueActiveTurns[next.jsonBody.turnId]);
  assert.ok((await store.listMessages('sm', 500)).length >= 60);
  assert.match(next.jsonBody.session.handoverSummary, /Queued, not rolled/);
  assert.equal(store.sessions.size, 2);
  const { handleSessionQueue } = require('../src/functions/sessionQueue');
  const queued = await handleSessionQueue(req({ prompt: 'Queued after handover', clientItemId: 'after-rollover' },
    headers, { sessionId: 'sm' }), { operation: 'POST' });
  assert.equal(queued.status, 201);
  assert.equal(queued.jsonBody.sessionId, sessionId);
  await reply(next.jsonBody.turnId, 'a', 'Reply', sessionId);
  const stale = await reply(blocked.jsonBody.turnId, 'a', 'Obsolete output must never enter history');
  assert.equal(stale.status, 409);
  assert.equal((await store.getSession(sessionId)).queuedTurns.length, 0);
  assert.match(sent.filter((event) => event.type === 'turn.start').at(-1).payload.prompt, /Queued after handover/);
  assert.ok(!(await store.listMessages('sm', 500)).some((message) => message.content.includes('Obsolete output must never enter history')));
});

test('manual rollover resumes a durable intent and keeps the archive and two-stage handover reachable', async (t) => {
  const { store, rollover, submit, reply, sent, headers } = await fixture(t);
  await store.appendMessage('sm', msg('objective', 'user', 'Keep the pending phase objective'));
  await store.createWorkOrder('sm', { workOrderId: 'phase-pending', title: 'Review phase change',
    status: 'completed', verificationStatus: 'pending_verification' });
  const create = store.createSession.bind(store);
  store.createSession = async () => { throw new Error('Interrupted successor creation'); };
  await assert.rejects(rollover(), /Interrupted successor creation/);
  const intent = await store.getSession('sm');
  assert.ok(intent.rolloverTargetId && !intent.archivedAt);
  assert.equal((await submit('Do not write while archiving')).jsonBody.code, 'SUPER_MASTER_ARCHIVED');
  store.createSession = create;
  const result = await rollover();
  assert.equal(result.status, 201);
  const { session, previousSession } = result.jsonBody;
  assert.equal(session.sessionId, intent.rolloverTargetId);
  assert.equal(session.previousSessionId, 'sm');
  assert.equal(session.preferredModel, 'test-model');
  assert.equal(previousSession.nextSessionId, session.sessionId);
  assert.ok(previousSession.archivedAt);
  assert.equal(session.handoverBrief.sourceSessionId, 'sm');
  assert.equal((await rollover()).jsonBody.session.sessionId, session.sessionId);
  assert.equal((await store.getMessage('sm', 'objective')).content, 'Keep the pending phase objective');
  assert.equal((await handleCreateSession(req({ isSuperMaster: true }, headers))).jsonBody.session.sessionId, session.sessionId);
  const late = await submit('Do not replay into the successor');
  assert.equal(late.status, 409);
  assert.equal(late.jsonBody.nextSessionId, session.sessionId);
  const queued = await handleSubmitTurn(req({ prompt: 'Do not queue into the archive', deliveryMode: 'queue',
    clientItemId: 'archived' }, headers, { sessionId: 'sm' }));
  assert.equal(queued.jsonBody.code, 'SUPER_MASTER_ARCHIVED');

  const turn = await submit('Start the next phase', session.sessionId);
  const lastPrompt = () => sent.filter((event) => event.type === 'turn.start').at(-1).payload.prompt;
  assert.match(lastPrompt(), /\[Super Master Phase Summary\][\s\S]*Keep the pending phase objective/);
  assert.match(lastPrompt(), /sm\/phase-pending/);
  await reply(turn.jsonBody.turnId, 'a', 'Phase started', session.sessionId);
  await submit('Continue the new phase', session.sessionId);
  assert.doesNotMatch(lastPrompt(), /\[Super Master Phase Summary\]/);
});

test('idle normal sends at and beyond 200 messages preserve the native session until manual rollover', async (t) => {
  const { store, submit, sent, reply, rollover } = await fixture(t);
  for (let i = 0; i < 200; i++) await store.appendMessage('sm', msg(`history-${i}`, 'system', `Note ${i}`));
  await store.updateSession('sm', { nativeContextSessionId: 'sdk-session' });
  for (const prompt of ['At the former phase boundary', 'Beyond the former phase boundary']) {
    const result = await submit(prompt);
    assert.equal(result.status, 202);
    assert.equal(result.jsonBody.message.sessionId, 'sm');
    assert.equal(result.jsonBody.previousSession, undefined);
    assert.equal(sent.filter((event) => event.type === 'turn.start').at(-1).payload.nativeContextSessionId, 'sdk-session');
    assert.equal((await reply(result.jsonBody.turnId, 'a', 'Reply', 'sm',
      { nativeContext: true, externalSessionId: 'sdk-session' })).status, 201);
  }
  assert.equal(store.sessions.size, 1);
  assert.equal((await store.getSession('sm')).messageCount, 204);
  const rolled = await rollover();
  assert.equal(rolled.status, 201);
  assert.ok(rolled.jsonBody.previousSession.archivedAt);
  assert.equal(rolled.jsonBody.previousSession.nextSessionId, rolled.jsonBody.session.sessionId);
});

test('native SDK compaction notice is stats-only, retries safely, and never blocks the reply', async (t) => {
  const { store, submit, reply, sent } = await fixture(t);
  const turn = await submit();
  const stats = { count: 2, failedCount: 1, preCompactionTokens: 120000, postCompactionTokens: 38000 };
  const extra = { nativeContext: true, externalSessionId: 'sdk-session', nativeCompaction: {
    ...stats, tokensRemoved: '82000', messagesRemoved: Infinity, reason: 'wrong', runnerEpoch: 42, summary: 'private SDK text',
  } };
  const append = store.appendMessage.bind(store);
  let first = true;
  t.mock.method(store, 'appendMessage', async (id, message, options) => {
    if (message.compactMeta?.native && first) {
      first = false;
      throw new Error('Temporary notice failure');
    }
    return append(id, message, options);
  });
  const deliver = () => reply(turn.jsonBody.turnId, 'a', 'Reply', 'sm', extra);
  const result = await deliver();
  assert.equal(result.status, 201);
  assert.equal(result.jsonBody.message.content, 'Reply');
  assert.ok(!(await store.listMessages('sm')).some((message) => message.compactMeta));
  for (let i = 0; i < 2; i++) assert.equal((await deliver()).jsonBody.message.messageId, result.jsonBody.message.messageId);
  const notices = (await store.listMessages('sm')).filter((message) => message.compactMeta);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].role, 'system');
  assert.match(notices[0].content, /Copilot 已原生压缩上下文 ×2 · 120,000 → 38,000 tokens/u);
  assert.deepEqual(notices[0].compactMeta, { runnerEpoch: 1, reason: 'native_sdk_compaction', native: true, failed: true, ...stats });
  assert.equal(sent.filter((event) => event.payload?.message?.messageId === notices[0].messageId).length, 1);
});

test('native SDK compaction notices require positive integer statistics, not native context proof', async (t) => {
  const { store, submit, reply } = await fixture(t);
  for (const [nativeContext, count] of [[false, '1'], ['true', 0], [true, '1'], [true, 0], [true, 1.5]]) {
    const turn = await submit();
    assert.equal((await reply(turn.jsonBody.turnId, 'a', 'Reply', 'sm', {
      nativeContext, externalSessionId: 'sdk-session', nativeCompaction: { count },
    })).status, 201);
  }
  assert.ok(!(await store.listMessages('sm')).some((message) => message.compactMeta));
  const turn = await submit();
  assert.equal((await reply(turn.jsonBody.turnId, 'a', 'Reply', 'sm', {
    nativeContext: false, nativeCompaction: { failedCount: 1 },
  })).status, 201);
  const [notice] = (await store.listMessages('sm')).filter((message) => message.compactMeta?.native);
  assert.match(notice?.content || '', /Copilot 原生压缩未成功/);
  assert.deepEqual(notice.compactMeta, {
    runnerEpoch: 1, reason: 'native_sdk_compaction', native: true, failed: true, failedCount: 1,
  });
});

test('rollover does not archive a queue write that wins the race to persist', async (t) => {
  const { store, rollover } = await fixture(t);
  const persist = store.rolloverSuperMasterSession.bind(store);
  store.rolloverSuperMasterSession = async (...args) => {
    await store.updateSession('sm', { queuedTurns: [{ id: 'won-the-race', prompt: 'Keep my instruction' }] });
    return persist(...args);
  };
  const result = await rollover();
  assert.equal(result.status, 409);
  assert.equal(result.jsonBody.code, 'SUPER_MASTER_TURN_ACTIVE');
  const old = await store.getSession('sm');
  assert.equal(old.queuedTurns[0].prompt, 'Keep my instruction');
  assert.ok(!old.archivedAt && !old.rolloverTargetId);
  assert.equal(store.sessions.size, 1);
});

test('a live cross-host handover is at most 6,000 UTF-8 bytes', async (t) => {
  const { store, submit, switchHost, sent } = await fixture(t);
  for (let i = 0; i < 18; i++) {
    await store.appendMessage('sm', msg(`history-${i}`, 'user', `Pending ${i}: ${'界'.repeat(1600)}`));
  }
  assert.equal((await switchHost('b')).status, 200);
  assert.equal((await submit('Continue on B')).status, 202);
  const prompt = sent.filter((event) => event.type === 'turn.start').at(-1).payload.prompt;
  const context = prompt.match(/<handover_context[\s\S]*?<\/handover_context>/)?.[0];
  assert.match(context || '', /Pending 17/);
  assert.ok(Buffer.byteLength(context) <= 6000, `cross-host context took ${Buffer.byteLength(context)} bytes`);
});

test('idle-host recovery settles a stopped prior-epoch queue turn after compaction', async (t) => {
  const { store, submit, reply, headers, compact } = await fixture(t);
  const stopped = await submit('Cancel before compacting');
  await handleStopSession(req({}, headers, { sessionId: 'sm' }));
  assert.equal((await compact()).status, 201);
  const current = await submit('Current epoch');
  await reply(current.jsonBody.turnId);
  await require('../src/functions/sessionQueue').recoverHostQueues(store, 'a', { idle: true });
  assert.ok(!(await store.getSession('sm')).queueActiveTurns[stopped.jsonBody.turnId]);
  assert.equal((await store.getMessage('sm', `m_cancel_${stopped.jsonBody.turnId}`)).status, 'cancelled');
});

test('compaction waits for interrupted committed queue settlement and permits recovery', async (t) => {
  for (const recovery of ['terminal retry', 'idle heartbeat']) {
    await t.test(recovery, async (t) => {
      const { store, submit, reply, compact, headers, sent } = await fixture(t);
      const queue = require('../src/functions/sessionQueue');
      const settle = queue.settleSessionQueue;
      t.after(() => { queue.settleSessionQueue = settle; });
      const first = await submit('Finish before compaction');
      queue.settleSessionQueue = async () => { throw new Error('Interrupted queue settlement'); };
      await assert.rejects(reply(first.jsonBody.turnId, 'a', 'Committed answer'), /Interrupted queue settlement/);
      queue.settleSessionQueue = settle;
      const committed = await store.getSession('sm');
      assert.ok(committed.superMasterCompletedTurns[first.jsonBody.turnId]);
      assert.ok(committed.queueActiveTurns[first.jsonBody.turnId]);
      assert.equal((await compact()).status, 409);
      assert.equal((await store.getSession('sm')).runnerEpoch, 1);
      const queued = await queue.handleSessionQueue(req({
        prompt: 'Continue after recovery', clientItemId: 'interrupted-completion',
      }, headers, { sessionId: 'sm' }), { operation: 'POST' });
      assert.equal(queued.status, 201);
      if (recovery === 'terminal retry') {
        const retry = await reply(first.jsonBody.turnId, 'a', 'Do not replace committed answer');
        assert.equal(retry.status, 201);
        assert.equal(retry.jsonBody.message.content, 'Committed answer');
      } else {
        await queue.recoverHostQueues(store, 'a', { idle: true });
      }
      const recovered = await store.getSession('sm');
      assert.ok(!recovered.queueActiveTurns[first.jsonBody.turnId]);
      assert.equal(recovered.queuedTurns.length, 0);
      const next = sent.filter((event) => event.type === 'turn.start').at(-1);
      assert.match(next.payload.prompt, /Continue after recovery/);
      await reply(next.turnId);
      assert.equal((await compact()).status, 201);
      assert.equal((await store.getSession('sm')).runnerEpoch, 2);
    });
  }
});

test('rollover intent recovers a failed archive without creating duplicate successors (memory and Azure stores)', async (t) => {
  const { store } = await fixture(t);
  const azureRows = new Map();
  const azure = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {}, listHosts: async () => [],
    sessionsTable: {
      async getEntity(pk, rk) {
        const row = azureRows.get(`${pk}/${rk}`);
        if (!row) throw Object.assign(new Error('Missing'), { statusCode: 404 });
        return structuredClone(row);
      },
      async upsertEntity(row) { azureRows.set(`${row.partitionKey}/${row.rowKey}`, { ...row, etag: 'etag' }); },
      async createEntity(row) {
        if (azureRows.has(`${row.partitionKey}/${row.rowKey}`)) throw Object.assign(new Error('Exists'), { statusCode: 409 });
        await this.upsertEntity(row);
      },
      async updateEntity(row) { this.upsertEntity(row); },
    },
  });
  for (const current of [store, azure]) {
    if (current === azure) await current.createSession({ sessionId: 'sm', memberId: 'owner', hostId: 'a', isSuperMaster: true });
    const update = current.updateSession.bind(current);
    let fail = true;
    current.updateSession = async (id, patch) => {
      if (patch.archivedAt && fail) { fail = false; throw new Error('Storage interruption'); }
      return update(id, patch);
    };
    await assert.rejects(current.rolloverSuperMasterSession('sm', 'Durable summary'), /Storage interruption/);
    const intent = await current.getSession('sm');
    const result = await current.rolloverSuperMasterSession('sm', 'Do not replace saved summary');
    assert.equal(result.session.sessionId, intent.rolloverTargetId);
    assert.equal(result.session.handoverSummary, 'Durable summary');
    assert.equal(result.session.previousSessionId, 'sm');
    assert.deepEqual(result.session.hostWatermarks, {});
    assert.ok(result.previousSession.archivedAt);
    await current.updateSession(result.session.sessionId, {
      preferredModel: 'do-not-reset', hostWatermarks: { a: 'latest' },
      superMasterActiveTurns: { live: { hostId: 'a' } }, messageSeq: 42,
    });
    const read = current.getSession.bind(current);
    let miss = true;
    current.getSession = async (id) => {
      if (id === result.session.sessionId && miss) { miss = false; return null; }
      return read(id);
    };
    const recovered = await current.rolloverSuperMasterSession('sm', 'Retry without overwriting');
    assert.equal(recovered.session.preferredModel, 'do-not-reset');
    assert.equal(recovered.session.messageSeq, 42);
    assert.deepEqual(recovered.session.hostWatermarks, { a: 'latest' });
    assert.ok(recovered.session.superMasterActiveTurns.live);
    if (current === azure) {
      current.sessionsTable.getEntity = async () => { throw Object.assign(new Error('Storage unavailable'), { statusCode: 503 }); };
      await assert.rejects(current.getSession(result.session.sessionId), /Storage unavailable/);
    }
  }
});

test('serial verification retries a contended lease and commits its marker only after durable enqueue', async (t) => {
  const { store, sent } = await fixture(t);
  await store.saveSuperMasterPolicy('owner', { parallelVerification: false });
  const order = await store.createWorkOrder('sm', {
    workOrderId: 'verify-contention', dispatchedBySuperMasterSessionId: 'sm',
    batchAttempt: 1, status: 'completed', targetHostIds: ['b'],
    nodes: { b: { status: 'completed', resultPreview: 'Test passed' } },
  });
  await store.updateSession('sm', { superMasterLease: { token: 'another-send', expiresAt: Date.now() + 120000 } });
  await assert.rejects(triggerSuperMasterWorkOrderVerification(store, 'sm', order), /must be retried/);
  assert.equal((await store.getWorkOrder('sm', order.workOrderId)).verificationNotifiedAttempt, undefined);
  await store.updateSession('sm', { superMasterLease: null });
  const retried = await triggerSuperMasterWorkOrderVerification(store, 'sm', order);
  assert.ok(retried.turnId);
  assert.equal((await store.getWorkOrder('sm', order.workOrderId)).verificationNotifiedAttempt, 1);
  assert.equal(sent.filter((event) => event.type === 'turn.start').length, 1);
  assert.equal((await store.listPendingTurns('a')).length, 1);
  assert.equal(await triggerSuperMasterWorkOrderVerification(store, 'sm', order), null);
});

test('concurrent send, switch and rollover serialize without accepting a lost instruction', async (t) => {
  const { store, submit, switchHost, compact } = await fixture(t);
  const enqueue = store.enqueuePendingTurn.bind(store);
  let release, entered;
  const waiting = new Promise((resolve) => { entered = resolve; });
  store.enqueuePendingTurn = async (...args) => { entered(); await new Promise((resolve) => { release = resolve; }); return enqueue(...args); };
  const pending = submit('Preserve concurrent user instruction');
  await waiting;
  assert.equal((await switchHost('b')).status, 409);
  assert.equal((await compact()).status, 409);
  release();
  assert.equal((await pending).status, 202);
  assert.equal((await store.getSession('sm')).hostId, 'a');
  assert.ok((await store.listMessages('sm')).some((m) => m.content === 'Preserve concurrent user instruction'));
});

test('active work orders include archived owners and pending acceptance, excluding completed and inaccessible node evidence', async (t) => {
  const { store } = await fixture(t);
  await store.updateSession('sm', { archivedAt: new Date().toISOString() });
  for (const [workOrderId, status, verificationStatus] of [
    ['active', 'running', 'pending_delivery'], ['pending', 'completed', 'pending_verification'],
    ['decision', 'blocked', 'escalated'], ['obsolete', 'blocked', 'escalated'], ['done', 'completed', 'verified'],
    ['incomplete', 'blocked', 'lead_triage_incomplete'], ['resolved', 'blocked', 'lead_triage_incomplete'],
    ['escalation', 'blocked', 'escalated'],
  ]) await store.createWorkOrder('sm', {
    workOrderId, status, verificationStatus, targetHostIds: ['a'],
    ...(workOrderId === 'decision' ? {
      escalationTier: 'needs_human_decision', escalationMeta: { blockerCategory: 'interactive_auth' },
    } : {}),
    ...(workOrderId === 'escalation' ? { escalationMeta: { blockerCategory: 'verification_failed' } } : {}),
    ...(workOrderId === 'resolved' ? { humanResolvedAt: new Date().toISOString() } : {}),
  });
  const member = { memberId: 'owner', role: 'owner', allowedHosts: ['*'] };
  const orders = await loadSuperMasterActiveWorkOrders(store, member, new Map());
  assert.deepEqual(orders.map((o) => o.workOrderId).sort(), ['active', 'decision', 'pending']);
  const summary = buildSuperMasterRolloverSummary({ session: { sessionId: 'sm' }, messages: [], activeWorkOrders: orders });
  assert.match(summary, /sm\/active \[running\]/);
  assert.match(summary, /sm\/pending \[verifying\]/);
  assert.match(summary, /sm\/decision \[needs_human_decision\]/);
  assert.doesNotMatch(summary, /sm\/escalation/);
  assert.doesNotMatch(summary, /sm\/incomplete/);
  const limited = { memberId: 'kid', role: 'member', allowedHosts: ['a'] };
  await store.createWorkOrder('sm', { workOrderId: 'hidden', status: 'running', targetHostIds: ['b'] });
  const nodes = new Map([['a', { allowedMembers: ['kid'] }], ['b', { allowedMembers: ['owner'] }]]);
  const visible = await loadSuperMasterActiveWorkOrders(store, limited, nodes);
  assert.ok(!visible.some((order) => order.workOrderId === 'hidden'));
});

test('handover uses only visible successor evidence to retire failed decisions', async (t) => {
  const { store } = await fixture(t);
  const member = { memberId: 'owner', role: 'member', allowedHosts: ['a'] };
  await store.createWorkOrder('sm', {
    workOrderId: 'old', status: 'failed', escalationTier: 'needs_human_decision',
    targetHostIds: ['a'], createdAt: '2026-12-10T00:00:00Z',
  });
  for (const [workOrderId, target] of [['visible', 'a'], ['hidden', 'b']]) await store.createWorkOrder('sm', {
    workOrderId, status: 'running', targetHostId: target, createdAt: '2026-12-11T00:00:00Z',
    continuationOf: { roomId: 'sm', workOrderId: 'old' },
  });
  const nodes = new Map([['a', { allowedMembers: ['owner'] }], ['b', { allowedMembers: ['other'] }]]);
  const visible = await loadSuperMasterActiveWorkOrders(store, member, nodes);
  assert.deepEqual(visible.map((order) => order.workOrderId), ['visible']);
  await store.mutateWorkOrder('sm', 'visible', () => ({ patch: { targetHostId: 'b' } }));
  const hidden = await loadSuperMasterActiveWorkOrders(store, member, nodes);
  assert.deepEqual(hidden.map((order) => order.workOrderId), ['old']);
});

test('a persisted host failure releases compaction blocking without pretending the user instruction was answered', async (t) => {
  const { submit, sent, reply, store, compact } = await fixture(t);
  const turn = await submit('Retry this after a runtime failure');
  assert.equal(sent.find((event) => event.type === 'turn.start').payload.reportFailureToHub, true);
  await reply(turn.jsonBody.turnId, 'a', 'SDK failed', 'sm', { role: 'system', status: 'failed' });
  assert.deepEqual((await store.getSession('sm')).superMasterActiveTurns, {});
  const next = await compact();
  assert.equal(next.status, 201);
  assert.match(JSON.stringify(next.jsonBody.session.compactCheckpoint), /Retry this after a runtime failure/);
});

test('rollover endpoint rejects anonymous, non-Super-Master, verifier and non-owner writes', async (t) => {
  const { store, headers, rollover } = await fixture(t);
  assert.equal((await handleSuperMasterRollover(req({ sessionId: 'sm' }))).status, 401);
  assert.equal((await handleSuperMasterRollover(req({}, headers))).status, 400);
  await store.createSession({ sessionId: 'direct', memberId: 'owner', hostId: 'a' });
  assert.equal((await rollover('direct')).status, 400);
  await store.createSession({ sessionId: 'verifier', memberId: 'owner', hostId: 'a', isSuperMaster: true, sessionRole: 'super_master_verifier' });
  assert.equal((await rollover('verifier')).status, 400);
  await store.updateSession('sm', { memberId: 'another' });
  assert.equal((await rollover()).status, 403);
});

test('40 new conversation messages and 80 KiB of text trigger distinct idle phases', async (t) => {
  const { store, submit, reply, sent } = await fixture(t);
  for (let i = 0; i < 40; i++) await store.appendMessage('sm', msg(`pressure${i}`, i % 2 ? 'assistant' : 'user', 'x', `p${i >> 1}`));
  const turn = await submit('Boundary');
  const phaseId = turn.jsonBody.session.sessionId;
  assert.equal(turn.jsonBody.phaseChange.reason, 'legacy_pressure');
  await reply(turn.jsonBody.turnId, 'a', 'Reply', phaseId);
  const unchanged = await submit('Small delta', phaseId);
  assert.equal(unchanged.jsonBody.session.sessionId, phaseId);
  await reply(unchanged.jsonBody.turnId, 'a', 'Reply', phaseId);
  await store.appendMessage(phaseId, msg('large', 'assistant', 'x'.repeat(80 * 1024)));
  const large = await submit('Large text boundary', phaseId);
  assert.equal(large.jsonBody.phaseChange.reason, 'legacy_pressure');
  const lastId = large.jsonBody.session.sessionId;
  assert.notEqual(lastId, phaseId);
  const starts = sent.filter((e) => e.type === 'turn.start');
  assert.deepEqual(starts.map((e) => [e.sessionId, e.sessionGroup, e.payload.runnerEpoch]),
    [[phaseId, `session:${phaseId}`, 1], [phaseId, `session:${phaseId}`, 1], [lastId, `session:${lastId}`, 1]]);
});

test('long system work-order cards become pointers, while large/cross-epoch/missing deltas warm-start', () => {
  const messages = [msg('known', 'assistant', 'Already delivered'),
    { ...msg('card', 'system', 'VERIFICATION LOG'.repeat(10000)), attachments: [],
      dispatchMeta: { workOrderId: 'wo_pointer', title: 'Review fix', status: 'running', roomId: 'sm' } },
    { ...msg('missed', 'user', 'Missed instruction'), attachments: [{ relativePath: 'evidence\\result.txt', url: '/api/attachments/a' }] }];
  const session = { sessionId: 'sm', runnerEpoch: 3, hostWatermarks: {
    a: { epoch: 3, lastDeliveredMsgId: 'known', lastDeliveredSeq: 1 },
  }, compactCheckpoint: { goalsAndPreferences: 'Permanent objective' } };
  const delta = handover({ session, targetHostId: 'a', messages });
  assert.match(delta, /Incremental context/);
  assert.match(delta, /\[WorkOrder wo_pointer\] Review fix · running/);
  assert.match(delta, /evidence\\result.txt/);
  assert.doesNotMatch(delta, /VERIFICATION LOG|Already delivered|Permanent objective/);
  assert.equal(contextPressure({}, messages), false);
  for (const history of [
    [...messages, ...Array.from({ length: 20 }, (_, i) => msg(`extra${i}`, 'assistant', 'extra'))],
    [...messages, msg('huge', 'assistant', 'x'.repeat(25 * 1024))],
    messages.filter((m) => m.messageId !== 'known'),
  ]) assert.match(handover({ session, targetHostId: 'a', messages: history }), /Warm-start context[\s\S]*Permanent objective/);
  session.runnerEpoch = 4;
  assert.match(handover({ session, targetHostId: 'a', messages }), /Warm-start context/);
});

test('watermarks strictly retain 16 most recent hosts, including equal-time arrivals; checkpoints fit serialized storage budget', () => {
  let session = { sessionId: 'sm', runnerEpoch: 7 };
  for (let i = 0; i < 100; i++) {
    session.hostWatermarks = advanceHostWatermark(session, `host${i}`, { messageId: `m${i}`, seq: i }, '2026-12-12T00:00:00Z');
    assert.ok(Object.keys(session.hostWatermarks).length <= 16);
    assert.equal(session.hostWatermarks[`host${i}`].epoch, 7);
  }
  const checkpoint = buildCompactCheckpoint({ session, messages: Array.from({ length: 100 }, (_, i) => msg(`u${i}`, i % 2 ? 'assistant' : 'user', '\\\"中😀\n'.repeat(4000))),
    activeWorkOrders: Array.from({ length: 100 }, (_, i) => ({ roomId: 'sm', workOrderId: `wo${i}`, title: '中😀'.repeat(100), status: 'running' })) });
  assert.ok(JSON.stringify(checkpoint).length <= 4000);
  assert.ok(Buffer.byteLength(JSON.stringify(checkpoint)) <= 4000);
  assert.ok(Buffer.byteLength(JSON.stringify(session)) < 10000);
  assert.deepEqual(Object.keys(checkpoint).sort(), ['activeWorkOrders', 'goalsAndPreferences', 'recentDecisions', 'unansweredInstructions', 'version']);
});

test('compaction cannot retire a durable queued turn that has not yet been registered as active', async (t) => {
  const { store, compact } = await fixture(t);
  await store.enqueuePendingTurn('a', 'unregistered', { sessionId: 'sm', turnId: 'unregistered', type: 'turn.start', payload: {} });
  assert.equal((await compact()).status, 409);
  assert.equal((await store.getSession('sm')).runnerEpoch, 1);
  assert.equal((await store.listPendingTurns('a')).length, 1);
});

test('compaction sees its queued turn even behind more than 50 unrelated host turns', async (t) => {
  const { store, compact } = await fixture(t);
  for (let i = 0; i < 55; i++) await store.enqueuePendingTurn('a', `other${i}`, {
    sessionId: 'other', turnId: `other${i}`, type: 'turn.start', payload: {},
  });
  await store.enqueuePendingTurn('a', 'sm-queued', { sessionId: 'sm', turnId: 'sm-queued', type: 'turn.start', payload: {} });
  assert.equal((await compact()).status, 409);
  assert.equal((await store.getSession('sm')).runnerEpoch, 1);
});

test('pre-epoch sessions warm-start the new native runner before trusting legacy string watermarks', async (t) => {
  const { store, submit, reply, sent } = await fixture(t);
  await store.appendMessage('sm', msg('legacy-user', 'user', 'Preserve the original objective', 'legacy-turn'));
  await store.appendMessage('sm', msg('legacy-answer', 'assistant', 'Original evidence', 'legacy-turn'));
  await store.updateSession('sm', { runnerEpoch: undefined, activeRunner: undefined,
    hostWatermarks: { a: 'legacy-answer' }, lastSuperMasterHostId: 'a' });
  const first = await submit('Resume after deployment');
  const migrated = sent.filter((event) => event.type === 'turn.start').at(-1);
  assert.equal(migrated.payload.participantId, 'sm_epoch_1');
  assert.match(migrated.payload.prompt, /Warm-start context[\s\S]*Preserve the original objective/);
  assert.equal((await store.getSession('sm')).runnerEpoch, 1);
  assert.equal((await store.getSession('sm')).activeRunner.hostId, 'a');
  await reply(first.jsonBody.turnId);
  await submit('Same migrated runner');
  assert.doesNotMatch(sent.filter((event) => event.type === 'turn.start').at(-1).payload.prompt, /Handover Context/);
});

test('manual host switch clears old-host queueActiveTurns and immediately drains queued Super Master turns on the new host', async (t) => {
  const { store, submit, switchHost, headers, sent } = await fixture(t);
  const { handleSessionQueue } = require('../src/functions/sessionQueue');
  const first = await submit('Running on host a');
  assert.equal(first.status, 202);
  assert.ok((await store.getSession('sm')).queueActiveTurns[first.jsonBody.turnId]);

  const queued = await handleSessionQueue(req({
    prompt: 'Queued for new host', clientItemId: 'switch-drain-1',
  }, headers, { sessionId: 'sm' }), { operation: 'POST' });
  assert.equal(queued.status, 201);
  assert.equal((await store.getSession('sm')).queuedTurns.length, 1);

  const switched = await switchHost('b');
  assert.equal(switched.status, 200);
  const after = await store.getSession('sm');
  assert.equal(after.hostId, 'b');
  assert.equal(after.queueActiveTurns[first.jsonBody.turnId], undefined, 'old host active turn must not deadlock the new host');
  assert.equal(after.queuedTurns.length, 0, 'queued turn drains immediately onto the new host');
  const dispatchedToB = sent.filter((e) => e.type === 'turn.start' && e.hostId === 'b');
  assert.equal(dispatchedToB.length, 1);
  assert.match(dispatchedToB[0].payload.prompt, /Queued for new host/);
  assert.ok(after.queueActiveTurns[dispatchedToB[0].turnId]);
});

test('failover on sdkAvailable=false includes the reason, clears old active turns, and refreshes queueBinding during drain', async (t) => {
  const { store, submit, headers, sent } = await fixture(t);
  const { handleSessionQueue, drainSessionQueue } = require('../src/functions/sessionQueue');
  const first = await submit('In-flight on host a');
  assert.equal(first.status, 202);
  await store.updateSession('sm', { dshSessionId: 'stale-a-sid' });

  const queued = await handleSessionQueue(req({
    prompt: 'Drain triggers failover', clientItemId: 'failover-drain-1',
  }, headers, { sessionId: 'sm' }), { operation: 'POST' });
  assert.equal(queued.status, 201);

  // Mark host a SDK unavailable and settle host a so drain runs submitTurnForMember -> failover.
  store.hosts.get('a').controlPlane = { sdkAvailable: false, readonlyCapable: false };
  await store.updateSession('sm', { queueActiveTurns: {} });
  await drainSessionQueue(store, 'sm');

  const after = await store.getSession('sm');
  assert.equal(after.hostId, 'b');
  assert.equal(after.queuedTurns.length, 0);
  assert.equal(after.queueOutbox.length, 0);
  const notices = (await store.listMessages('sm')).filter((m) => m.role === 'system');
  assert.ok(notices.some((m) => /SDK 尚未就绪/.test(m.content) && /自动切换至 Host b/.test(m.content)));
  const dispatchedToB = sent.filter((e) => e.type === 'turn.start' && e.hostId === 'b');
  assert.equal(dispatchedToB.length, 1);
  assert.match(dispatchedToB[0].payload.prompt, /Drain triggers failover/);
});

test('aborted room sweep still releases superMasterLease and bounds sweep lease TTL', async (t) => {
  const { store } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { withSuperMasterLease } = require('../src/lib/superMasterSessions');
  const { withRoomSweepDeadline, roomSweepSignal } = require('../src/lib/roomSweepDeadline');
  const origMutate = store.mutateSession.bind(store);
  // Mirror AzureStorageStore's roomSweepStorageOptions policy.
  t.mock.method(store, 'mutateSession', async (...args) => {
    roomSweepSignal()?.throwIfAborted();
    return origMutate(...args);
  });

  let observedLeaseTtl = 0;
  await assert.rejects(
    withRoomSweepDeadline(Date.now() + 60, () => withSuperMasterLease(store, 'sm', async (session) => {
      observedLeaseTtl = session.superMasterLease.expiresAt - Date.now();
      const aborted = new Promise((_, reject) => {
        const sig = roomSweepSignal();
        if (sig.aborted) reject(sig.reason);
        else sig.addEventListener('abort', () => reject(sig.reason), { once: true });
      });
      t.mock.timers.tick(60);
      await aborted;
    })),
    { name: 'TimeoutError' },
  );
  assert.ok(observedLeaseTtl > 0 && observedLeaseTtl <= 20000, `expected bounded sweep TTL, got ${observedLeaseTtl}`);
  assert.equal((await store.getSession('sm')).superMasterLease, null);
});

test('aborted claim after lease write releases only its own token and never another holder', async (t) => {
  const { store } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { withSuperMasterLease } = require('../src/lib/superMasterSessions');
  const { withRoomSweepDeadline, roomSweepSignal } = require('../src/lib/roomSweepDeadline');
  const origMutate = store.mutateSession.bind(store);
  let injected = false;
  t.mock.method(store, 'mutateSession', async (...args) => {
    roomSweepSignal()?.throwIfAborted();
    const res = await origMutate(...args);
    if (!injected && res.session?.superMasterLease?.token) {
      injected = true;
      throw new DOMException('Room sweep deadline reached', 'TimeoutError');
    }
    return res;
  });

  await assert.rejects(
    withRoomSweepDeadline(Date.now() + 200, () => withSuperMasterLease(store, 'sm', async () => {})),
    { name: 'TimeoutError' },
  );
  assert.ok(injected, 'exercise cancellation after the lease write');
  assert.equal((await store.getSession('sm')).superMasterLease, null);

  // Another active holder's token must never be disturbed when our claim aborts before writing.
  await store.updateSession('sm', { superMasterLease: { token: 'other-holder', expiresAt: Date.now() + 60000 } });
  const busy = await withRoomSweepDeadline(Date.now() + 200, () => withSuperMasterLease(store, 'sm', async () => {}));
  assert.equal(busy.status, 409);
  assert.equal((await store.getSession('sm')).superMasterLease.token, 'other-holder');
});

test('handleAppendMessage returns retryable 503 on transient superMasterLease contention while keeping 409 for stale turns', async (t) => {
  const { store, submit, reply } = await fixture(t);
  const submitted = await submit('Persist this completed turn');
  const { turnId } = submitted.jsonBody;
  await store.updateSession('sm', { superMasterLease: { token: 'active-transition', expiresAt: Date.now() + 60000 } });

  const contended = await handleAppendMessage(req({ turnId, content: 'Completed answer' }, {
    authorization: 'Bearer host-token', 'x-hub-host-id': 'a',
  }, { sessionId: 'sm' }), { leaseWaitMs: 60 });
  assert.equal(contended.status, 503);
  assert.equal(contended.headers['Retry-After'], '2');
  assert.equal(contended.jsonBody.code, 'SUPER_MASTER_TRANSITION_BUSY');
  assert.match(contended.jsonBody.error, /消息暂未落库/);
  assert.doesNotMatch(contended.jsonBody.error, /输入框/);

  await store.updateSession('sm', { superMasterLease: null });
  const saved = await reply(turnId, 'a', 'Completed answer');
  assert.equal(saved.status, 201);
  assert.equal(saved.jsonBody.message.content, 'Completed answer');

  // Retired turn still fails closed with 409 (non-retryable).
  await store.updateSession('sm', { runnerEpoch: 2 });
  const stale = await reply('t_retired_turn', 'a', 'Stale answer');
  assert.equal(stale.status, 409);
  assert.equal(stale.jsonBody.code, 'SUPER_MASTER_STALE_TURN');
});

test('handleSubmitTurn waits briefly for the Super Master lease and still rejects persistent contention', async (t) => {
  const { store, submit, sent } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const heldLease = { token: 'background-wake', expiresAt: Date.now() + 60000 };
  await store.updateSession('sm', { superMasterLease: heldLease });

  const pending = submit('Send after the background wake');
  await new Promise(setImmediate);
  assert.equal(sent.filter((event) => event.type === 'turn.start').length, 0);
  await store.updateSession('sm', { superMasterLease: null });
  t.mock.timers.tick(50);
  const accepted = await pending;
  assert.equal(accepted.status, 202);
  assert.equal(sent.filter((event) => event.type === 'turn.start' && event.turnId === accepted.jsonBody.turnId).length, 1);

  await store.updateSession('sm', { superMasterLease: heldLease });
  const blocked = submit('Do not send while the lease remains held');
  await new Promise(setImmediate);
  t.mock.timers.tick(3000);
  const busy = await blocked;
  assert.equal(busy.status, 409);
  assert.equal(busy.jsonBody.code, 'SUPER_MASTER_TRANSITION_BUSY');
  assert.match(busy.jsonBody.error, /输入框/);
  assert.equal((await store.getSession('sm')).superMasterLease.token, heldLease.token);
});

test('issue-262: failed native_context receipts for hidden follow-ups and hidden triage handbacks stay hidden and localized in Chinese', async (t) => {
  const { store, reply } = await fixture(t);
  // Seed a hidden follow-up wake whose native replay cannot run (e.g. session already needs checkpoint with replay blocked via paused queue).
  const followupTrigger = await store.appendMessage('sm', {
    messageId: 'm_followup_hidden_nc',
    role: 'system',
    senderType: 'system',
    content: '重点工单跟进唤醒',
    hidden: true,
    superMasterVerificationMeta: {
      kind: 'work_order_followup',
      roomId: 'sm',
      workOrderId: 'wo_hidden_nc',
      followupId: 'fu_hidden_nc',
    },
  });
  const triageTrigger = await store.appendMessage('sm', {
    messageId: 'm_triage_hidden_nc',
    role: 'system',
    senderType: 'system',
    content: '内部自治分诊接管',
    hidden: true,
    superMasterVerificationMeta: {
      kind: 'lead_triage_handback',
      roomId: 'sm',
      workOrderId: 'wo_triage_nc',
      triageAttempts: 1,
    },
  });
  await store.updateSession('sm', {
    queuePaused: { reason: 'native_context', interruptedTurnId: 't_prev' },
    superMasterActiveTurns: {
      t_followup_hidden_nc: { hostId: 'a', sourceMessageId: followupTrigger.messageId, runnerEpoch: 1 },
      t_triage_handback_hidden_nc: { hostId: 'a', sourceMessageId: triageTrigger.messageId, runnerEpoch: 1 },
    },
  });

  const followupRes = await reply('t_followup_hidden_nc', 'a', 'Raw English SDK native_context error', 'sm', nativeContextLoss);
  assert.equal(followupRes.status, 201);
  assert.equal(followupRes.jsonBody.message.hidden, true);
  assert.match(followupRes.jsonBody.message.content, /后台跟进未能恢复上下文/);

  const triageRes = await reply('t_triage_handback_hidden_nc', 'a', 'Raw English SDK native_context error', 'sm', nativeContextLoss);
  assert.equal(triageRes.status, 201);
  assert.equal(triageRes.jsonBody.message.hidden, true);
  assert.match(triageRes.jsonBody.message.content, /后台分诊接管未能恢复上下文/);
  assert.doesNotMatch(triageRes.jsonBody.message.content, /Raw English/);

  // Both receipts remain durably persisted for audit/reconciliation while hidden from member chat transcripts.
  const persistedFollowup = await store.getMessage('sm', followupRes.jsonBody.message.messageId);
  const persistedTriage = await store.getMessage('sm', triageRes.jsonBody.message.messageId);
  assert.equal(persistedFollowup?.hidden, true);
  assert.equal(persistedTriage?.hidden, true);
});

test('issue-280: hidden triage handback native_context failure never pauses user FIFO and drains waiting user turns', async (t) => {
  const { store, reply, sent, headers } = await fixture(t);
  const { handbackIncompleteLeadTriage, LEAD_TRIAGE_INCOMPLETE } = require('../src/lib/leadTriage');
  const order = await store.createWorkOrder('sm', {
    workOrderId: 'wo_hb_fifo_280',
    roomId: 'sm',
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: 'sm',
    status: 'completed',
    verificationStatus: LEAD_TRIAGE_INCOMPLETE,
    triageAttempts: 1,
    triageParentHandbackLeaseUntil: 0,
    triageReason: 'Sub-triage hit boundary',
    targetHostIds: ['b'],
    nodes: { b: { hostId: 'b', status: 'completed', resultPreview: 'Partial output' } },
  });
  const handed = await handbackIncompleteLeadTriage({
    store,
    order,
    reason: 'Sub-triage hit boundary',
    dispatch: async (target, hostId, envelope, opts = {}) => {
      if (opts.authorizeDispatch && !(await opts.authorizeDispatch())) return { sent: false, reason: 'already_delivered' };
      await target.enqueuePendingTurn(hostId, envelope.turnId, envelope);
      if (opts.beforeSend && (await opts.beforeSend()) === false) return { sent: false, reason: 'already_delivered' };
      return { sent: true };
    },
    authorizeRunner: async () => true,
    buildRunnerContext: async (runner) => ({
      runnerSession: runner,
      member: { memberId: 'owner', role: 'owner' },
      policy: { localEditPolicy: 'orchestrate_only' },
      superMasterSystemPrompt: '[SM]',
      handoverContext: '',
    }),
  });
  const handbackTurnId = handed.triageParentTurnId;
  assert.match(handbackTurnId, /^t_triage_handback_/);
  await store.ackPendingTurn('a', handbackTurnId);

  const queued = await queueTwoUserMessages(store, headers);
  const failed = await reply(
    handbackTurnId,
    'a',
    'Copilot SDK session abc needs a context checkpoint before continuing.',
    'sm',
    nativeContextLoss,
  );
  assert.equal(failed.status, 201);
  assert.equal(failed.jsonBody.message.hidden, true);
  assert.match(failed.jsonBody.message.content, /后台分诊接管未能恢复上下文/);
  assert.equal(Boolean((await store.getSession('sm')).queuePaused), false, 'background wake failure must never pause user FIFO');
  const listed = await handleListMessages(req({}, headers, { sessionId: 'sm' }));
  assert.equal(listed.jsonBody.messages.some((m) => m.messageId === failed.jsonBody.message.messageId), false);
  await assertUserQueueContinues({ store, reply, sent }, queued);
});

test('issue-280: hidden follow-up completion cleans nativeWakeOutboxId, and patrol retirement fences context, retiredTurns, exhausted slots, and RECEIVED deferral', async (t) => {
  const { store, reply, submit } = await fixture(t);
  const { wakeTurnId, currentOrders } = await enqueueHiddenWake(store);
  const outboxId = (await store.getSession('sm')).queueActiveTurns[wakeTurnId].nativeWakeOutboxId;
  assert.equal((await store.getQueueOutbox('sm', outboxId)).nativeWake.turnId, wakeTurnId);

  // Part A: normal completion via handleAppendMessage cleans nativeWakeOutboxId immediately via settleSessionQueue.
  assert.equal((await reply(wakeTurnId, 'a', 'Follow-up completed')).status, 201);
  assert.equal(await store.getQueueOutbox('sm', outboxId), null);
  assert.equal((await store.getWorkOrder('sm', currentOrders[0].workOrderId)).followupHook.status, 'received');

  // Part B: RECEIVED re-arming defers when a foreground user turn is active.
  const fg = await submit('Active foreground turn');
  assert.equal(fg.status, 202);
  const deferredReceived = await reconcileWorkOrderFollowup({
    store,
    order: await store.getWorkOrder('sm', currentOrders[0].workOrderId),
    nowMs: Date.now() + FOLLOWUP_MISSED_CHECK_MS + 1000,
    dispatch: async () => assert.fail('RECEIVED follow-up must defer while foreground is active'),
    authorizeRunner: async () => true,
    buildRunnerContext: async () => assert.fail('must not build runner context while deferred'),
  });
  assert.equal(deferredReceived.followupHook.status, 'received');
  assert.equal((await reply(fg.jsonBody.turnId, 'a', 'Foreground done')).status, 201);

  // Part C: patrol recovery of an ACKed lost wake invalidates nativeContextSessionId, records superMasterRetiredTurns, deletes outbox, and rotates epoch.
  await store.updateSession('sm', { nativeContextSessionId: 'sdk-sess-1', nativeContextNeedsCheckpoint: false });
  const crashedOrder = await store.createWorkOrder('sm', {
    workOrderId: 'wo_crashed_acked_280',
    roomId: 'sm',
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: 'sm',
    status: 'completed',
    verificationStatus: 'verified',
    targetHostIds: ['b'],
    configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
    nodes: { b: { hostId: 'b', status: 'completed', resultPreview: 'Done' } },
  });
  const now0 = Date.now() + 45000;
  await registerWorkOrderFollowup(store, 'sm', crashedOrder.workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: 'Recover lost ACKed wake cleanly',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: 'sm',
    nowMs: now0,
  });
  const sent = [];
  const opts = {
    store,
    authorizeRunner: async () => true,
    buildRunnerContext: async (runner, { prepareCheckpoint = false } = {}) => {
      let nextRunner = runner;
      if (prepareCheckpoint && runner.nativeContextNeedsCheckpoint) {
        nextRunner = await store.updateSession(runner.sessionId, {
          runnerEpoch: (runner.runnerEpoch || 1) + 1,
          nativeContextNeedsCheckpoint: false,
          nativeContextSessionId: '',
        });
      }
      return {
        runnerSession: nextRunner,
        member: { memberId: 'owner', role: 'owner' },
        policy: { localEditPolicy: 'orchestrate_only' },
        superMasterSystemPrompt: '[SM]',
        handoverContext: '',
      };
    },
    dispatch: async (target, hostId, envelope, dOpts = {}) => {
      if (dOpts.authorizeDispatch && !(await dOpts.authorizeDispatch())) return { sent: false, reason: 'already_delivered' };
      await target.enqueuePendingTurn(hostId, envelope.turnId, envelope);
      if (dOpts.beforeSend && (await dOpts.beforeSend()) === false) return { sent: false, reason: 'already_delivered' };
      sent.push(envelope);
      return { sent: true };
    },
  };
  const first = await wakeWorkOrderFollowup({
    ...opts, order: await store.getWorkOrder('sm', crashedOrder.workOrderId), nowMs: now0,
  });
  const lostTurnId = first.followupHook.wakeTurnId;
  const lostOutboxId = (await store.getSession('sm')).queueActiveTurns[lostTurnId].nativeWakeOutboxId;
  assert.equal((await store.getQueueOutbox('sm', lostOutboxId)).nativeWake.turnId, lostTurnId);
  await store.ackPendingTurn('a', lostTurnId);

  const recovered = await reconcileWorkOrderFollowup({
    ...opts, order: first, nowMs: now0 + FOLLOWUP_MISSED_CHECK_MS + 1000,
  });
  assert.equal(recovered.followupHook.status, 'enqueued');
  assert.equal(recovered.followupHook.wakeAttempts, 2);
  assert.equal(await store.getQueueOutbox('sm', lostOutboxId), null);
  const smAfter = await store.getSession('sm');
  assert.ok(smAfter.superMasterRetiredTurns?.some((entry) => entry.turnId === lostTurnId && entry.hostId === 'a'));
  assert.equal(smAfter.nativeContextSessionId || '', '');
  assert.equal(sent.at(-1).sessionId, smAfter.nextSessionId);
  assert.equal(sent.at(-1).payload.runnerEpoch, 1);

  // Part D: exhausting maxWakeAttempts also retires the lost active turn slot so the session is never wedged.
  const finalTurnId = recovered.followupHook.wakeTurnId;
  await store.ackPendingTurn('a', finalTurnId);
  await store.mutateWorkOrder('sm', crashedOrder.workOrderId, (cur) => ({
    patch: { followupHook: { ...cur.followupHook, wakeAttempts: cur.followupHook.maxWakeAttempts || 3 } },
  }));
  const exhausted = await reconcileWorkOrderFollowup({
    ...opts,
    order: await store.getWorkOrder('sm', crashedOrder.workOrderId),
    nowMs: now0 + 2 * (FOLLOWUP_MISSED_CHECK_MS + 1000),
  });
  assert.equal(exhausted.followupHook.status, 'blocked');
  const smExhausted = await store.getSession(smAfter.nextSessionId);
  assert.equal(smExhausted.superMasterActiveTurns?.[finalTurnId], undefined);
  assert.equal(smExhausted.queueActiveTurns?.[finalTurnId], undefined);
});

test('issue-280: post-enqueue foreground race cleans orphan pendingTurn, stale-epoch handback pending is discarded, and lease contention never burns retry/backoff', async (t) => {
  const { store, headers } = await fixture(t);
  const { handbackIncompleteLeadTriage, LEAD_TRIAGE_INCOMPLETE } = require('../src/lib/leadTriage');
  const { dispatchTurnStartReliably } = require('../src/functions/sessions');
  const { withRoomSweepDeadline } = require('../src/lib/roomSweepDeadline');
  const nowMs = Date.now();

  const order = await store.createWorkOrder('sm', {
    workOrderId: 'wo_race_orphan_280',
    roomId: 'sm',
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: 'sm',
    status: 'completed',
    verificationStatus: LEAD_TRIAGE_INCOMPLETE,
    triageAttempts: 1,
    triageParentHandbackLeaseUntil: 0,
    triageReason: 'Needs handback',
    targetHostIds: ['b'],
    nodes: { b: { hostId: 'b', status: 'completed', resultPreview: 'Partial' } },
  });

  const origEnqueue = store.enqueuePendingTurn.bind(store);
  let injected = false;
  t.mock.method(store, 'enqueuePendingTurn', async (...args) => {
    const row = await origEnqueue(...args);
    if (!injected && String(args[1]).startsWith('t_triage_handback_')) {
      injected = true;
      await handleSessionQueue(req({ prompt: 'User arrives mid-enqueue', clientItemId: 'race-fg-280' }, headers, { sessionId: 'sm' }), { operation: 'POST' });
    }
    return row;
  });

  const ctx = async (runner) => ({
    runnerSession: runner,
    member: { memberId: 'owner', role: 'owner' },
    policy: { localEditPolicy: 'orchestrate_only' },
    superMasterSystemPrompt: '[SM]',
    handoverContext: '',
  });
  await handbackIncompleteLeadTriage({
    store,
    order,
    reason: 'Needs handback',
    nowMs,
    dispatch: dispatchTurnStartReliably,
    authorizeRunner: async () => true,
    buildRunnerContext: ctx,
  });
  assert.equal(injected, true);
  assert.deepEqual(await store.listPendingTurns('a'), [], 'post-enqueue deferral must delete orphan pendingTurn');
  assert.equal(Number((await store.getWorkOrder('sm', order.workOrderId)).handoffRecovery?.retryCount || 0), 0);

  // Foreground superMasterLease contention during a sweep must NOT burn retryCount or fallbackBackoffUntil.
  await store.updateSession('sm', {
    queuedTurns: [],
    superMasterLease: { token: 'foreground-owner', expiresAt: Date.now() + 60_000 },
  });
  const fuOrder = await store.createWorkOrder('sm', {
    workOrderId: 'wo_lease_contention_280',
    roomId: 'sm',
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: 'sm',
    status: 'completed',
    verificationStatus: 'verified',
    targetHostIds: ['b'],
    configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
    nodes: { b: { hostId: 'b', status: 'completed', resultPreview: 'Done' } },
  });
  await registerWorkOrderFollowup(store, 'sm', fuOrder.workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: 'Do not burn backoff on foreground lease contention',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: 'sm',
    nowMs,
  });
  await withRoomSweepDeadline(Date.now() + 2000, async () => {
    await handbackIncompleteLeadTriage({
      store, order: await store.getWorkOrder('sm', order.workOrderId), reason: 'Needs handback', nowMs,
      dispatch: dispatchTurnStartReliably, authorizeRunner: async () => true, buildRunnerContext: ctx,
    });
    await wakeWorkOrderFollowup({
      store, order: await store.getWorkOrder('sm', fuOrder.workOrderId), nowMs,
      dispatch: dispatchTurnStartReliably, authorizeRunner: async () => true, buildRunnerContext: ctx,
    });
  });
  assert.equal(Number((await store.getWorkOrder('sm', order.workOrderId)).handoffRecovery?.retryCount || 0), 0);
  assert.equal(Number((await store.getWorkOrder('sm', order.workOrderId)).triageParentHandbackLeaseUntil || 0), 0);
  const contendedFu = (await store.getWorkOrder('sm', fuOrder.workOrderId)).followupHook;
  assert.equal(contendedFu.wakeLeaseUntil, 0);
  assert.ok(!(Number(contendedFu.fallbackBackoffUntil || 0) > nowMs));
});

test('force reset archives a stuck Super Master, cancels old turns, migrates queued turns with attachments, and drains immediately', async (t) => {
  const { store, reply, sent, headers } = await fixture(t);
  await store.appendMessage('sm', msg('old-u1', 'user', 'Track the deployment regression'));
  await store.createWorkOrder('sm', {
    workOrderId: 'wo_followup_carry',
    title: 'Follow up after merge',
    status: 'completed',
    verificationStatus: 'pending_verification',
    dispatchedBySuperMasterSessionId: 'sm',
    followupHook: {
      followupId: 'fu_carry',
      status: 'registered',
      ownerMemberId: 'owner',
      ownerSuperMasterSessionId: 'sm',
      precondition: { kind: 'verified' },
      nextGoal: 'Dispatch post-merge verification',
    },
  });
  await store.enqueuePendingTurn('a', 't_stranded_active', 'sm', { type: 'turn.start', turnId: 't_stranded_active', sessionId: 'sm', payload: {} });
  await store.putQueueOutbox('sm', 'ob_stranded', { createdAt: new Date().toISOString(), envelopes: [] });
  const attachment = { attachmentId: 'att_img_1', filename: 'screenshot.png', url: '/api/attachments/owner/att_img_1' };
  await store.updateSession('sm', {
    runnerEpoch: 7,
    nativeContextSessionId: 'stale-sdk-sid',
    nativeContextNeedsCheckpoint: true,
    superMasterActiveTurns: { t_stranded_active: { hostId: 'a', sourceMessageId: 'old-u1', runnerEpoch: 7, startedAt: new Date().toISOString() } },
    queueActiveTurns: {
      t_stranded_active: { hostId: 'a', createdAt: new Date().toISOString() },
      t_stopped_ghost: { hostId: 'a', createdAt: new Date().toISOString(), cancelRequestedAt: new Date().toISOString() },
    },
    queueOutbox: [{ outboxId: 'ob_stranded', turnId: 't_stranded_outbox', hostId: 'a', createdAt: new Date().toISOString(), attempts: 2 }],
    queueDispatch: { itemId: 'q_carry_1', turnId: 't_q_carry_1', outboxId: 'ob_dispatch', leaseOwner: 'dead', leaseExpiresAt: new Date(Date.now() + 60000).toISOString() },
    queuePaused: { reason: 'native_context', interruptedTurnId: 't_stranded_active', pausedAt: new Date().toISOString() },
    queuedTurns: [
      {
        id: 'q_carry_1', sessionId: 'sm', prompt: '又来了，一定是有哪里有问题，你仔细看一下吧。',
        attachments: [attachment],
        replyTo: { messageId: 'old-u1', snippet: 'old quote' },
        nativeReplayMessageId: 'old-u1', nativeContextRetries: 1, retryOfTurnId: 't_old',
        model: 'test-model', clientItemId: 'cid-carry-1', createdBy: 'owner', createdAt: new Date().toISOString(),
      },
      {
        id: 'q_carry_2', sessionId: 'sm', prompt: '第二条排队消息继续执行',
        replyTo: { messageId: 'old-u1', senderName: '助手', snippet: '**Quote**\n from the old phase' },
        attachments: [], clientItemId: 'cid-carry-2', createdBy: 'owner', createdAt: new Date().toISOString(),
      },
    ],
  });

  const reset = await handleSuperMasterReset(req({ sessionId: 'sm' }, headers));
  assert.equal(reset.status, 201);
  const { session: next, previousSession, carriedQueueCount, cancelledTurns } = reset.jsonBody;
  assert.notEqual(next.sessionId, 'sm');
  assert.equal(next.previousSessionId, 'sm');
  assert.equal(next.runnerEpoch, 1);
  assert.equal(next.nativeContextSessionId || '', '');
  assert.equal(next.nativeContextNeedsCheckpoint || false, false);
  assert.match(next.handoverSummary, /sm\/wo_followup_carry/);
  assert.match(next.handoverSummary, /Track the deployment regression/);
  assert.equal(carriedQueueCount, 2);
  assert.ok(cancelledTurns.some((c) => c.turnId === 't_stranded_active'));
  assert.ok(cancelledTurns.some((c) => c.turnId === 't_stopped_ghost'));
  assert.ok(sent.some((event) => event.type === 'turn.cancel' && event.sessionId === 'sm' && event.turnId === 't_stranded_active'));

  const archivedOld = await store.getSession('sm');
  assert.ok(archivedOld.archivedAt && previousSession.archivedAt);
  assert.equal(archivedOld.nextSessionId, next.sessionId);
  assert.deepEqual(archivedOld.superMasterActiveTurns, {});
  assert.deepEqual(archivedOld.queueActiveTurns, {});
  assert.deepEqual(archivedOld.queueOutbox, []);
  assert.deepEqual(archivedOld.queuedTurns, []);
  assert.equal(archivedOld.queueDispatch, null);
  assert.equal(archivedOld.queuePaused, null);
  assert.equal((await store.listPendingTurns('a', { sessionId: 'sm', limit: 10 })).length, 0);
  assert.equal(await store.getQueueOutbox('sm', 'ob_stranded'), null);

  // Late replies and late queue writes to the archived session fail closed.
  assert.equal((await reply('t_stranded_active', 'a', 'Late obsolete output', 'sm')).status, 409);
  const lateQueue = await handleSessionQueue(req({ prompt: 'Do not enter archive', clientItemId: 'late-archive' }, headers, { sessionId: 'sm' }), { operation: 'POST' });
  assert.equal(lateQueue.status, 409);

  // Primary entry and follow-up owner resolution automatically follow nextSessionId.
  const reopened = await handleCreateSession(req({ isSuperMaster: true }, headers));
  assert.equal(reopened.jsonBody.session.sessionId, next.sessionId);
  const order = await store.getWorkOrder('sm', 'wo_followup_carry');
  assert.equal((await resolveFollowupOwnerSession(store, order))?.sessionId, next.sessionId);

  // Carried item #1 drained immediately with a freshly minted turnId (never colliding with retired turn.cancel),
  // attachment preserved, and stale replay metadata stripped; item #2 stayed queued with a fresh ID and drains next.
  const dispatched = sent.filter((event) => event.type === 'turn.start' && event.sessionId === next.sessionId);
  assert.equal(dispatched.length, 1);
  assert.notEqual(dispatched[0].turnId, 't_q_carry_1');
  assert.ok(!cancelledTurns.some((c) => c.turnId === dispatched[0].turnId));
  assert.match(dispatched[0].payload.prompt, /\[Super Master Phase Summary\]/);
  assert.match(dispatched[0].payload.prompt, /又来了，一定是有哪里有问题/);
  assert.deepEqual(dispatched[0].payload.attachments, [attachment]);
  const [carried] = (await store.getSession(next.sessionId)).queuedTurns;
  assert.notEqual(carried.id, 'q_carry_2');
  assert.equal(carried.clientItemId, 'cid-carry-2');
  assert.deepEqual(carried.replyTo, { messageId: 'old-u1', senderName: '助手', excerpt: 'Quote from the old phase' });

  await reply(dispatched[0].turnId, 'a', '已定位根因', next.sessionId);
  const secondDispatch = sent.filter((event) => event.type === 'turn.start' && event.sessionId === next.sessionId);
  assert.equal(secondDispatch.length, 2);
  assert.match(secondDispatch[1].payload.prompt, /第二条排队消息继续执行/);
  assert.equal((await store.getSession(next.sessionId)).queuedTurns.length, 0);
});

test('force reset honors carryQueue: false and enforces auth, scope, and archived idempotency', async (t) => {
  const { store, headers } = await fixture(t);
  await store.createSession({ sessionId: 'plain', memberId: 'owner', hostId: 'a', isSuperMaster: false });
  await store.createSession({ sessionId: 'verifier', memberId: 'owner', hostId: 'a', isSuperMaster: true, sessionRole: 'super_master_verifier' });
  await store.createSession({ sessionId: 'other-sm', memberId: 'another', hostId: 'a', isSuperMaster: true });
  assert.equal((await handleSuperMasterReset(req({ sessionId: 'sm' }))).status, 401);
  assert.equal((await handleSuperMasterReset(req({ sessionId: 'other-sm' }, headers))).status, 403);
  assert.equal((await handleSuperMasterReset(req({ sessionId: 'plain' }, headers))).status, 400);
  assert.equal((await handleSuperMasterReset(req({ sessionId: 'verifier' }, headers))).status, 400);
  assert.equal((await handleSuperMasterReset(req({ sessionId: 'sm', carryQueue: 'yes' }, headers))).status, 400);

  await store.updateSession('sm', {
    queuedTurns: [{ id: 'q_drop', sessionId: 'sm', prompt: 'Drop this on reset', attachments: [], createdBy: 'owner' }],
  });
  const reset = await handleSuperMasterReset(req({ sessionId: 'sm', carryQueue: false }, headers));
  assert.equal(reset.status, 201);
  assert.equal(reset.jsonBody.carriedQueueCount, 0);
  assert.deepEqual((await store.getSession(reset.jsonBody.session.sessionId)).queuedTurns, []);

  // Re-resetting an already archived phase returns 409 with nextSessionId instead of creating a duplicate.
  const duplicate = await handleSuperMasterReset(req({ sessionId: 'sm' }, headers));
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.jsonBody.code, 'SUPER_MASTER_ARCHIVED');
  assert.equal(duplicate.jsonBody.nextSessionId, reset.jsonBody.session.sessionId);
});

test('force reset carries a recovered factory wake without granting the successor local write access', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, reply, sent, headers } = await fixture(t);
  await store.saveSuperMasterPolicy('owner', { localEditPolicy: 'allow_edit' });
  assert.equal((await wakeSuperMasterOnStall({
    store, member: { memberId: 'owner', role: 'owner' }, source: 'factory_metamonitor', nowMs: Date.now(),
    findings: [{ kind: 'critical_factory_health', plane: 'cadence', state: 'failed' }],
  })).reason, 'enqueued');
  const first = sent.find((event) => event.type === 'turn.start' && event.sessionId === 'sm');
  assert.equal((await reply(first.turnId, 'a', 'Pre-start disconnect', 'sm', {
    role: 'system', status: 'failed', failurePhase: 'pre_start', zeroSideEffect: true,
  })).status, 201);
  const normal = await handleSubmitTurn(req({
    prompt: 'Owner-authored queued turn', executionMode: 'autopilot', deliveryMode: 'queue', clientItemId: 'normal-reset',
  }, headers, { sessionId: 'sm' }));
  assert.equal(normal.status, 202);
  assert.equal((await store.getSession('sm')).queuedTurns[0].superMasterOrchestrateOnly, true);

  const reset = await handleSuperMasterReset(req({ sessionId: 'sm', carryQueue: true }, headers));
  assert.equal(reset.status, 201);
  assert.equal(reset.jsonBody.carriedQueueCount, 2);
  const nextId = reset.jsonBody.session.sessionId;
  const starts = () => sent.filter((event) => event.type === 'turn.start' && event.sessionId === nextId);
  const [wake] = starts();
  assert.notEqual(wake.turnId, first.turnId);
  assert.match(wake.payload.prompt, /\[Automatic Hub throughput alert: factory_metamonitor\]/);
  assert.equal(wake.payload.localEditPolicy, 'orchestrate_only');
  assert.equal(wake.payload.executionMode, 'readonly');
  assert.equal(wake.payload.reasoningEffort, 'medium');
  assert.equal(wake.payload.autoApprove, false);
  assert.equal(wake.payload.superMasterNativeAutopilot, true);

  assert.equal((await reply(wake.turnId, 'a', 'Factory review complete', nextId)).status, 201);
  const [, ownerTurn] = starts();
  assert.match(ownerTurn.payload.prompt, /Owner-authored queued turn/);
  assert.equal(ownerTurn.payload.localEditPolicy, 'allow_edit');
  assert.equal(ownerTurn.payload.executionMode, 'autopilot');
  assert.equal(ownerTurn.payload.autoApprove, true);
});

test('an orchestration-only queue item waits for its own turn instead of steering a write-capable parent', async (t) => {
  const { store, reply, sent, headers } = await fixture(t);
  await store.saveSuperMasterPolicy('owner', { localEditPolicy: 'allow_edit' });
  const parent = await handleSubmitTurn(req({ prompt: 'Owner turn', executionMode: 'autopilot' }, headers, { sessionId: 'sm' }));
  assert.equal(parent.status, 202);
  const starts = () => sent.filter((event) => event.type === 'turn.start');
  assert.equal(starts()[0].payload.autoApprove, true);
  const itemId = 'carried-factory-wake';
  await store.mutateSession('sm', () => ({ patch: { queuedTurns: [{
    id: itemId, sessionId: 'sm', prompt: 'Carried factory wake', attachments: [], createdBy: 'owner',
    executionMode: 'autopilot', superMasterOrchestrateOnly: true,
  }] } }));

  const steer = await handleSessionQueue(req({}, headers, { sessionId: 'sm', itemId }), { operation: 'STEER' });
  assert.equal(steer.status, 202);
  assert.equal(steer.jsonBody.queued, true);
  assert.equal(starts().length, 1);
  assert.equal((await reply(parent.jsonBody.turnId)).status, 201);
  const [, wake] = starts();
  assert.match(wake.payload.prompt, /Carried factory wake/);
  assert.equal(wake.payload.superMasterSteerParentTurnId, undefined);
  assert.equal(wake.payload.localEditPolicy, 'orchestrate_only');
  assert.equal(wake.payload.autoApprove, false);
});

test('handover does not copy an automated wake as authority for the next turn', () => {
  const wake = { ...msg('wake', 'user', 'Factory-only orchestration prompt'), superMasterOrchestrateOnly: true };
  const owner = msg('owner-input', 'user', 'Owner-authored instruction');
  const session = { sessionId: 'sm', runnerEpoch: 1, hostWatermarks: { a: { epoch: 1, lastDeliveredMsgId: owner.messageId } } };
  const messages = [owner, wake];
  assert.deepEqual(unfinishedSuperMasterMessages(messages), [owner]);
  const summary = buildSuperMasterRolloverSummary({ session, messages });
  const checkpoint = buildCompactCheckpoint({ session, messages });
  assert.match(summary, /Owner-authored instruction/);
  assert.doesNotMatch(summary, /Factory-only orchestration prompt/);
  assert.doesNotMatch(JSON.stringify(checkpoint), /Factory-only orchestration prompt/);
  for (const targetHostId of ['a', 'b']) {
    assert.doesNotMatch(handover({ session, targetHostId, messages }), /Factory-only orchestration prompt/);
  }
});

test('force reset durable intent recovers a failed archive without duplicating successor or carried turns (memory and Azure stores)', async (t) => {
  const { store } = await fixture(t);
  const azureRows = new Map();
  const azure = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {}, listHosts: async () => [],
    sessionsTable: {
      async getEntity(pk, rk) {
        const row = azureRows.get(`${pk}/${rk}`);
        if (!row) throw Object.assign(new Error('Missing'), { statusCode: 404 });
        return structuredClone(row);
      },
      async upsertEntity(row) { azureRows.set(`${row.partitionKey}/${row.rowKey}`, { ...row, etag: 'etag' }); },
      async createEntity(row) {
        if (azureRows.has(`${row.partitionKey}/${row.rowKey}`)) throw Object.assign(new Error('Exists'), { statusCode: 409 });
        await this.upsertEntity(row);
      },
      async updateEntity(row) { this.upsertEntity(row); },
    },
  });
  const carried = [{
    id: 'q_durable', prompt: 'Keep once across crash', attachments: [], clientItemId: 'cid-durable', createdBy: 'owner',
    executionMode: 'autopilot', superMasterOrchestrateOnly: true,
  }];
  const rolloverOptions = { force: true, carryQueue: true, sanitizeCarriedTurns: sanitizeCarriedQueueTurns };
  for (const current of [store, azure]) {
    if (current === azure) await current.createSession({ sessionId: 'sm', memberId: 'owner', hostId: 'a', isSuperMaster: true });
    await current.updateSession('sm', { superMasterActiveTurns: { stuck: { hostId: 'a' } }, queuedTurns: carried });
    const update = current.updateSession.bind(current);
    let fail = true;
    current.updateSession = async (id, patch) => {
      if (patch.archivedAt && fail) { fail = false; throw new Error('Archive write interrupted'); }
      return update(id, patch);
    };
    await assert.rejects(
      current.rolloverSuperMasterSession('sm', 'Force handover summary', rolloverOptions),
      /Archive write interrupted/,
    );
    const intent = await current.getSession('sm');
    assert.ok(intent.rolloverTargetId);
    assert.deepEqual(intent.queuedTurns, []);
    const recovered = await current.rolloverSuperMasterSession('sm', 'Ignore replacement', rolloverOptions);
    assert.equal(recovered.session.sessionId, intent.rolloverTargetId);
    assert.equal(recovered.session.handoverSummary, 'Force handover summary');
    assert.equal(recovered.session.queuedTurns.length, 1);
    assert.equal(recovered.session.queuedTurns[0].sessionId, recovered.session.sessionId);
    assert.equal(recovered.session.queuedTurns[0].prompt, 'Keep once across crash');
    assert.equal(recovered.session.queuedTurns[0].executionMode, 'autopilot');
    assert.equal(recovered.session.queuedTurns[0].superMasterOrchestrateOnly, true);
    assert.ok(recovered.previousSession.archivedAt);
    assert.deepEqual(recovered.previousSession.rolloverCarriedTurns, []);
  }
});

test('background compactSuperMaster defers on stranded queueActiveTurns or queueOutbox so follow-up wakes do not loop', async (t) => {
  const { store } = await fixture(t);
  const member = { memberId: 'owner', role: 'owner' };
  const hostMap = new Map([['a', { adapterType: 'copilot-cli', controlPlane: { sdkAvailable: true } }]]);
  const nodeMap = new Map([['a', { agentId: 'a', adapterType: 'copilot-cli', enabled: true, ownerMemberId: 'owner' }]]);

  await store.updateSession('sm', {
    nativeContextNeedsCheckpoint: true,
    queueActiveTurns: { t_cancelled_ghost: { hostId: 'a', cancelRequestedAt: new Date().toISOString() } },
  });
  const blockedByGhost = await compactSuperMaster(store, await store.getSession('sm'), member, nodeMap, hostMap, {
    automatic: true, background: true,
  });
  assert.equal(blockedByGhost.session.runnerEpoch, 1);
  assert.equal(blockedByGhost.session.nativeContextNeedsCheckpoint, true);

  await store.updateSession('sm', {
    queueActiveTurns: {},
    queueOutbox: [{ outboxId: 'ob_1', turnId: 't_ob_1', hostId: 'a', createdAt: new Date().toISOString() }],
  });
  const blockedByOutbox = await compactSuperMaster(store, await store.getSession('sm'), member, nodeMap, hostMap, {
    automatic: true, background: true,
  });
  assert.equal(blockedByOutbox.session.runnerEpoch, 1);
  assert.equal(blockedByOutbox.session.nativeContextNeedsCheckpoint, true);
});

test('force reset atomically captures concurrent queue deletes and appends without losing or resurrecting items', async (t) => {
  const { store, sent, headers } = await fixture(t);
  await store.updateSession('sm', {
    superMasterActiveTurns: { t_busy: { hostId: 'a', sourceMessageId: 'u0', runnerEpoch: 1, startedAt: new Date().toISOString() } },
    queueActiveTurns: { t_busy: { hostId: 'a', createdAt: new Date().toISOString() } },
    queuedTurns: [
      { id: 'q_delete_me', sessionId: 'sm', prompt: 'Delete me before reset', attachments: [], clientItemId: 'cid-del', createdBy: 'owner' },
    ],
  });
  const listWorkOrders = store.listWorkOrders.bind(store);
  let mutatedOnce = false;
  store.listWorkOrders = async (...args) => {
    if (!mutatedOnce) {
      mutatedOnce = true;
      const del = await handleSessionQueue(req({}, headers, { sessionId: 'sm', itemId: 'q_delete_me' }), { operation: 'DELETE' });
      assert.equal(del.status, 200);
      const add = await handleSessionQueue(
        req({ prompt: 'Brand new urgent message', clientItemId: 'cid-urgent' }, headers, { sessionId: 'sm' }),
        { operation: 'POST' },
      );
      assert.equal(add.status, 201);
    }
    return listWorkOrders(...args);
  };

  const reset = await handleSuperMasterReset(req({ sessionId: 'sm' }, headers));
  assert.equal(reset.status, 201);
  assert.equal(reset.jsonBody.carriedQueueCount, 1);
  const nextId = reset.jsonBody.session.sessionId;
  const dispatched = sent.filter((event) => event.type === 'turn.start' && event.sessionId === nextId);
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0].payload.prompt, /Brand new urgent message/);
  assert.doesNotMatch(dispatched[0].payload.prompt, /Delete me before reset/);
});

test('archived Super Master rejects RECOVER/PATCH/DELETE/STEER queue mutations and enforces owner ACL', async (t) => {
  const { store, headers } = await fixture(t);
  await store.appendMessage('sm', msg('u_failed', 'user', 'Interrupted prompt', 't_fail_1'));
  await store.appendMessage('sm', {
    messageId: 'm_fail_1', turnId: 't_fail_1', role: 'system', status: 'failed',
    failurePhase: 'mid_turn', zeroSideEffect: false, content: 'Interrupted',
  });
  const reset = await handleSuperMasterReset(req({ sessionId: 'sm' }, headers));
  assert.equal(reset.status, 201);

  for (const [operation, body, itemId] of [
    ['RECOVER', { action: 'resume_interrupted', turnId: 't_fail_1' }, ''],
    ['RECOVER', { action: 'skip_and_continue', turnId: 't_fail_1' }, ''],
    ['PATCH', { queueCollapsed: true }, ''],
    ['DELETE', {}, ''],
    ['STEER', {}, 'q_any'],
  ]) {
    const res = await handleSessionQueue(req(body, headers, { sessionId: 'sm', ...(itemId ? { itemId } : {}) }), { operation });
    assert.equal(res.status, 409, `${operation} on archived Super Master must fail closed with 409`);
  }

  // Non-owner member with shared host access must receive 403 and never mutate the archived row.
  await store.createSession({ sessionId: 'other-archived', memberId: 'another', hostId: 'a', isSuperMaster: true });
  await store.updateSession('other-archived', { archivedAt: new Date().toISOString() });
  const nonOwnerRecover = await handleSessionQueue(
    req({ action: 'resume_interrupted', turnId: 't_fail_1' }, headers, { sessionId: 'other-archived' }),
    { operation: 'RECOVER' },
  );
  assert.equal(nonOwnerRecover.status, 403);
  const archivedRow = await store.getSession('sm');
  assert.deepEqual(archivedRow.queuedTurns, []);
  assert.equal(archivedRow.queueDispatch, null);
  assert.equal(archivedRow.queueError || '', '');
  assert.equal((archivedRow.queueRecoveredTurns || []).length, 0);
});

test('post-lease settle and failure recovery cannot enqueue retries into an archived Super Master during concurrent reset', async (t) => {
  const { store, submit, reply, headers } = await fixture(t);
  const first = await submit('Please deploy');
  const { turnId } = first.jsonBody;
  const userMsgId = first.jsonBody.message.messageId;
  const getMessage = store.getMessage.bind(store);
  let triggeredReset = false;
  store.getMessage = async (sid, mid) => {
    const found = await getMessage(sid, mid);
    // Fires after handleAppendMessage releases superMasterLease and before settleSessionQueue runs.
    if (!triggeredReset && sid === 'sm' && mid === userMsgId && !(await store.getSession('sm')).superMasterLease) {
      triggeredReset = true;
      const resetRes = await handleSuperMasterReset(req({ sessionId: 'sm', carryQueue: true }, headers));
      assert.equal(resetRes.status, 201);
    }
    return found;
  };

  const failRes = await reply(turnId, 'a', 'Pre-start disconnect', 'sm', {
    role: 'system', status: 'failed', failurePhase: 'pre_start', zeroSideEffect: true,
  });
  assert.equal(failRes.status, 201);
  assert.equal(triggeredReset, true);
  const archivedOld = await store.getSession('sm');
  assert.ok(archivedOld.archivedAt && archivedOld.nextSessionId);
  assert.deepEqual(archivedOld.queuedTurns, []);
  assert.equal((archivedOld.queueRecoveryHandled || []).length, 0);
  const persistedFail = await getMessage('sm', failRes.jsonBody.message.messageId);
  assert.equal(persistedFail.recoveryMeta, undefined);
});

test('compactSuperMaster failedChildren cleanup uses CAS and never resurrects concurrently settled queueActiveTurns', async (t) => {
  const { store } = await fixture(t);
  const { settleSessionQueue } = require('../src/functions/sessionQueue');
  const member = { memberId: 'owner', role: 'owner' };
  const host = {
    adapterType: 'copilot-cli', busy: false, activeTurnsCount: 0,
    lastSeenAt: new Date(Date.now() + 2000).toISOString(),
    workspaceTree: [{ sessions: [{ sessionId: 'sm', busy: false }] }],
    controlPlane: { sdkAvailable: true },
  };
  const hostMap = new Map([['a', host]]);
  const nodeMap = new Map([['a', { agentId: 'a', adapterType: 'copilot-cli', enabled: true, ownerMemberId: 'owner' }]]);
  const failedAt = new Date().toISOString();
  await store.updateSession('sm', {
    superMasterActiveTurns: { t_child: { hostId: 'a', parentFailedAt: failedAt } },
    queueActiveTurns: {
      t_parent: { hostId: 'a', createdAt: failedAt },
      t_child: { hostId: 'a', createdAt: failedAt },
    },
  });
  const getPending = store.getPendingTurn.bind(store);
  let settledParent = false;
  store.getPendingTurn = async (...args) => {
    const res = await getPending(...args);
    if (!settledParent) {
      settledParent = true;
      await settleSessionQueue(store, 'sm', ['t_parent'], 'a');
    }
    return res;
  };

  const compacted = await withSuperMasterLease(store, 'sm', (runner) =>
    compactSuperMaster(store, runner, member, nodeMap, hostMap));
  assert.equal(compacted.status, 201);
  assert.equal(compacted.session.runnerEpoch, 2);
  assert.deepEqual((await store.getSession('sm')).queueActiveTurns, {});
});

test('in-flight force reset rolloverTargetId defers concurrent single and batched follow-up wakes instead of blocking them', async (t) => {
  const { store } = await fixture(t);
  const nowMs = Date.now();
  const makeWakeOrder = (workOrderId, followupId) => store.createWorkOrder('sm', {
    workOrderId,
    title: `Order ${workOrderId}`,
    status: 'completed',
    verificationStatus: 'verified',
    dispatchedBySuperMasterSessionId: 'sm',
    followupHook: {
      followupId,
      status: 'wake_pending',
      ownerMemberId: 'owner',
      ownerSuperMasterSessionId: 'sm',
      precondition: { kind: 'verified' },
      nextGoal: 'Follow up after reset',
      wakeQueuedAtMs: nowMs - 120_000,
      wakeEventKey: `evt_${workOrderId}`,
      wakeTrigger: 'verified',
      wakeAttempts: 0,
      maxWakeAttempts: 3,
      wakeOnTerminal: true,
    },
  });
  const singleOrder = await makeWakeOrder('wo_single_reset_win', 'fu_single_win');
  const batchOrder = await makeWakeOrder('wo_batch_reset_win', 'fu_batch_win');

  const createSession = store.createSession.bind(store);
  let sweptDuringWindow = false;
  store.createSession = async (...args) => {
    if (!sweptDuringWindow) {
      sweptDuringWindow = true;
      const inFlight = await store.getSession('sm');
      assert.ok(inFlight.rolloverTargetId && !inFlight.archivedAt);
      const wakeOpts = {
        store,
        nowMs,
        dispatch: async () => assert.fail('must defer during in-flight rollover'),
        authorizeRunner: async () => true,
        buildRunnerContext: async () => ({ policy: {}, member: { memberId: 'owner' } }),
      };
      await wakeWorkOrderFollowup({ ...wakeOpts, order: singleOrder });
      const batchRes = await flushCoalescedFollowupBatches({ ...wakeOpts, orders: [batchOrder] });
      assert.equal(batchRes.dispatchedBatches, 0);
    }
    return createSession(...args);
  };

  const rolled = await store.rolloverSuperMasterSession('sm', 'Handover summary', { force: true, carryQueue: true });
  assert.equal(sweptDuringWindow, true);
  assert.equal((await store.getWorkOrder('sm', singleOrder.workOrderId)).followupHook.status, 'wake_pending');
  assert.equal((await store.getWorkOrder('sm', batchOrder.workOrderId)).followupHook.status, 'wake_pending');
  assert.equal((await resolveFollowupOwnerSession(store, await store.getWorkOrder('sm', singleOrder.workOrderId)))?.sessionId, rolled.session.sessionId);
  assert.equal((await resolveFollowupOwnerSession(store, await store.getWorkOrder('sm', batchOrder.workOrderId)))?.sessionId, rolled.session.sessionId);
});

test('archived Super Master with rolloverTargetId does not strand pre-reset enqueued follow-up recovery', async (t) => {
  const { store } = await fixture(t);
  const nowMs = Date.now();
  const oldEnqueuedAt = new Date(nowMs - 60 * 60_000).toISOString();
  const makeEnqueued = (workOrderId, followupId) => store.createWorkOrder('sm', {
    workOrderId,
    title: `Enqueued ${workOrderId}`,
    status: 'completed',
    verificationStatus: 'verified',
    dispatchedBySuperMasterSessionId: 'sm',
    followupHook: {
      followupId,
      status: 'enqueued',
      ownerMemberId: 'owner',
      ownerSuperMasterSessionId: 'sm',
      precondition: { kind: 'verified' },
      nextGoal: 'Recover on successor after force reset',
      wakeSessionId: 'sm',
      wakeHostId: 'a',
      wakeTurnId: `t_old_${workOrderId}`,
      wakeMessageId: `m_old_${workOrderId}`,
      wakeEventKey: `evt_${workOrderId}`,
      wakeTrigger: 'verified',
      wakeAttempts: 1,
      maxWakeAttempts: 3,
      enqueuedAt: oldEnqueuedAt,
      lastWakeAttemptAt: oldEnqueuedAt,
      redeliveryCooldownUntil: nowMs - 60_000,
      wakeOnTerminal: true,
    },
  });
  const woSingle = await makeEnqueued('wo_pre_reset_single', 'fu_pre_single');
  const woBatch = await makeEnqueued('wo_pre_reset_batch', 'fu_pre_batch');

  const rolled = await store.rolloverSuperMasterSession('sm', 'Handover summary', { force: true, carryQueue: true });
  const archivedSm = await store.getSession('sm');
  assert.ok(archivedSm.archivedAt && archivedSm.rolloverTargetId && archivedSm.nextSessionId === rolled.session.sessionId);

  const dispatched = [];
  const wakeOpts = {
    store,
    nowMs,
    dispatch: async (_s, hostId, env, opts) => {
      if (opts?.beforeSend) await opts.beforeSend();
      dispatched.push({ hostId, sessionId: env.sessionId, turnId: env.turnId });
      return { sent: true };
    },
    authorizeRunner: async () => true,
    buildRunnerContext: async (runner) => ({
      runnerSession: runner,
      policy: {},
      member: { memberId: 'owner' },
      handoverContext: '',
    }),
  };

  await reconcileWorkOrderFollowup({ ...wakeOpts, order: woSingle });
  const recoveredSingle = await store.getWorkOrder('sm', woSingle.workOrderId);
  assert.equal(recoveredSingle.followupHook.status, 'enqueued');
  assert.equal(recoveredSingle.followupHook.wakeSessionId, rolled.session.sessionId);
  assert.equal(recoveredSingle.followupHook.wakeAttempts, 2);
  assert.ok(dispatched.some((d) => d.sessionId === rolled.session.sessionId));

  // Complete the single-flight wake on the successor so the batched patrol can dispatch next.
  await store.updateSession(rolled.session.sessionId, { superMasterActiveTurns: {}, queueActiveTurns: {} });
  store.hosts.get('a').modelsSource = 'live';
  store.hosts.get('a').models = ['gemini-4-neon'];

  const patrol = await detectAndRedeliverMissedFollowups({ ...wakeOpts, orders: [woBatch] });
  assert.equal(patrol.scanned, 1);
  assert.equal(patrol.redelivered, 1);
  const recoveredBatch = await store.getWorkOrder('sm', woBatch.workOrderId);
  assert.equal(recoveredBatch.followupHook.wakeSessionId, rolled.session.sessionId);
  assert.equal(recoveredBatch.followupHook.wakeAttempts, 2);
});
