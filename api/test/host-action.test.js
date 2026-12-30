'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { signSessionToken } = require('../src/lib/auth');
const { EVENT_TYPES } = require('../src/lib/protocol');
const {
  handleHostActionCreate,
  handleHostActionReadback,
  handleHostActionDetach,
  handleHostActionReply,
  resolveHostActionApproval,
} = require('../src/functions/hostAction');
const { handleResolveHumanDecision } = require('../src/functions/decisions');
const { handlePubsubCommand } = require('../src/functions/pubsub');

function setupEnv(t, overrides = {}) {
  const env = {
    HUB_SESSION_SECRET: 'test-host-action-secret',
    HUB_MEMBERS_JSON: JSON.stringify([
      { role: 'owner', memberId: 'owner', displayName: 'Owner', allowedHosts: ['*'], workspaceKey: 'owner' },
      { role: 'family', memberId: 'alice', displayName: 'Alice', allowedHosts: ['host-a', 'host-b'], workspaceKey: 'alice' },
      { role: 'family', memberId: 'bob', displayName: 'Bob', allowedHosts: ['host-a'], workspaceKey: 'bob' },
      { role: 'kid', memberId: 'kiddo', displayName: 'Kiddo', allowedHosts: ['host-a', 'host-b'], workspaceKey: 'kiddo' },
      { role: 'family', memberId: 'locked', displayName: 'Locked', allowedHosts: ['host-a', 'host-b'], workspaceKey: 'locked', approvalPolicy: 'deny_unsafe' },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'host-a': 'tok-a',
      'host-b': 'tok-b',
      'host-owner': 'tok-owner',
    }),
    ...overrides,
  };
  for (const [k, v] of Object.entries(env)) {
    const prev = process.env[k];
    process.env[k] = v;
    t.after(() => (prev === undefined ? delete process.env[k] : (process.env[k] = prev)));
  }
}

async function seedFixture(store, now = Date.now()) {
  const iso = new Date(now).toISOString();
  await store.upsertHost({ hostId: 'host-a', displayName: 'Host A', adapterType: 'copilot-cli', lastSeenAt: iso });
  await store.upsertHost({ hostId: 'host-b', displayName: 'Dell 7400', adapterType: 'copilot-cli', lastSeenAt: iso });
  await store.upsertHost({ hostId: 'host-owner', displayName: 'Owner Box', adapterType: 'copilot-cli', ownerOnly: true, lastSeenAt: iso });

  const ownerSess = await store.createSession({ hostId: 'host-a', memberId: 'owner', title: 'Main Session', chatPreferences: { executionMode: 'autopilot' } });
  const readonlySess = await store.createSession({ hostId: 'host-a', memberId: 'owner', title: 'RO Session', chatPreferences: { executionMode: 'readonly' } });
  const aliceSess = await store.createSession({ hostId: 'host-a', memberId: 'alice', title: 'Alice Session', chatPreferences: { executionMode: 'hitl' } });
  const bobSess = await store.createSession({ hostId: 'host-a', memberId: 'bob', title: 'Bob Session', chatPreferences: { executionMode: 'hitl' } });
  return { ownerSess, readonlySess, aliceSess, bobSess };
}

test('host action create enforces ACL, hopCount, readonly, ownerOnly, and creates synced inline + Decision Inbox approval (#1234)', async (t) => {
  setupEnv(t);
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());
  const now = Date.now();
  const { ownerSess, readonlySess, aliceSess, bobSess } = await seedFixture(store, now);
  const hostAHeaders = { 'x-hub-host-id': 'host-a', 'x-hub-host-token': 'tok-a' };
  const sentGroup = [];
  const sendToGroup = async (args) => { sentGroup.push(args); return { sent: true }; };

  // 1. Self-action forbidden
  const selfRes = await handleHostActionCreate({
    headers: hostAHeaders,
    params: { hostId: 'host-a' },
    json: async () => ({ sourceSessionId: ownerSess.sessionId, summary: 'Restart', task: 'Restart service', hopCount: 0 }),
  }, { store, sendToGroup, nowImpl: () => now });
  assert.equal(selfRes.status, 400);
  assert.equal(selfRes.jsonBody.code, 'SELF_ACTION_FORBIDDEN');

  // 2. Hop limit strictly enforced
  const hopRes = await handleHostActionCreate({
    headers: hostAHeaders,
    params: { hostId: 'host-b' },
    json: async () => ({ sourceSessionId: ownerSess.sessionId, summary: 'Restart', task: 'Restart service', hopCount: 1 }),
  }, { store, sendToGroup, nowImpl: () => now });
  assert.equal(hopRes.status, 403);
  assert.equal(hopRes.jsonBody.code, 'HOP_LIMIT_EXCEEDED');

  // 3. Readonly session cannot initiate cross-host write action
  const roRes = await handleHostActionCreate({
    headers: hostAHeaders,
    params: { hostId: 'host-b' },
    json: async () => ({ sourceSessionId: readonlySess.sessionId, summary: 'Restart', task: 'Restart service', hopCount: 0 }),
  }, { store, sendToGroup, nowImpl: () => now });
  assert.equal(roRes.status, 403);
  assert.equal(roRes.jsonBody.code, 'READONLY_SESSION_FORBIDDEN');

  // 4. Member without target host ACL is rejected
  const bobRes = await handleHostActionCreate({
    headers: hostAHeaders,
    params: { hostId: 'host-b' },
    json: async () => ({ sourceSessionId: bobSess.sessionId, summary: 'Restart', task: 'Restart service', hopCount: 0 }),
  }, { store, sendToGroup, nowImpl: () => now });
  assert.equal(bobRes.status, 403);
  assert.equal(bobRes.jsonBody.code, 'TARGET_HOST_FORBIDDEN');

  // 5. Non-owner member cannot dispatch to ownerOnly target host
  const ownerOnlyRes = await handleHostActionCreate({
    headers: hostAHeaders,
    params: { hostId: 'host-owner' },
    json: async () => ({ sourceSessionId: aliceSess.sessionId, summary: 'Restart', task: 'Restart service', hopCount: 0 }),
  }, { store, sendToGroup, nowImpl: () => now });
  assert.equal(ownerOnlyRes.status, 403);

  // 6. Valid create returns pending_approval, persists linked Decision Inbox item, and pops inline approval banner
  const okRes = await handleHostActionCreate({
    headers: hostAHeaders,
    params: { hostId: 'host-b' },
    json: async () => ({
      sourceSessionId: ownerSess.sessionId,
      sourceTurnId: 'turn_1',
      summary: '重启 cloudflared 并核验',
      task: '执行 systemctl --user restart cloudflared 并检查状态',
      waitSeconds: 60,
      hopCount: 0,
    }),
  }, { store, sendToGroup, nowImpl: () => now });
  assert.equal(okRes.status, 202);
  assert.equal(okRes.jsonBody.ok, true);
  assert.equal(okRes.jsonBody.status, 'pending_approval');
  assert.ok(okRes.jsonBody.runId.startsWith('hac_'));
  assert.equal(okRes.jsonBody.approvalId, `apr_${okRes.jsonBody.runId}`);
  assert.ok(okRes.jsonBody.decisionId.startsWith('dec_'));

  // Inline approval banner was published to sourceSessionId
  assert.equal(sentGroup.length, 1);
  assert.equal(sentGroup[0].group, `session:${ownerSess.sessionId}`);
  assert.equal(sentGroup[0].message.type, EVENT_TYPES.TURN_APPROVAL_REQUEST);
  assert.equal(sentGroup[0].message.payload.approvalId, okRes.jsonBody.approvalId);

  // Decision Inbox item links directly to hostActionRunId
  const decisions = (await store.getHumanDecisions()).value.items;
  const dec = decisions[okRes.jsonBody.decisionId];
  assert.ok(dec);
  assert.equal(dec.category, 'host_action');
  assert.equal(dec.hostActionRunId, okRes.jsonBody.runId);
  assert.equal(dec.approvalId, okRes.jsonBody.approvalId);
});

test('inline approval + Decision Inbox approval dispatch server-origin sendToUser once, support retry, and push async callback card (#1234)', async (t) => {
  setupEnv(t);
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());
  const now = Date.now();
  const { ownerSess, aliceSess } = await seedFixture(store, now);
  const hostAHeaders = { 'x-hub-host-id': 'host-a', 'x-hub-host-token': 'tok-a' };
  const hostBHeaders = { 'x-hub-host-id': 'host-b', 'x-hub-host-token': 'tok-b' };
  const ownerCookie = { cookie: `hub_session=${signSessionToken('owner')}` };
  const sentGroup = [];
  const sentUser = [];
  const sendToGroup = async (args) => { sentGroup.push(args); return { sent: true }; };
  const sendToUser = async (args) => { sentUser.push(args); return { sent: true }; };

  // Create run #1 (approved from Decision Inbox after source turn detached)
  const created1 = await handleHostActionCreate({
    headers: hostAHeaders,
    params: { hostId: 'host-b' },
    json: async () => ({
      sourceSessionId: ownerSess.sessionId,
      sourceTurnId: 'turn_10',
      summary: '在 Dell 7400 清理缓存',
      task: '清理 /tmp/cache 并回报磁盘剩余空间',
      waitSeconds: 30,
      hopCount: 0,
    }),
  }, { store, sendToGroup, nowImpl: () => now });
  const { runId: runId1, decisionId: decId1, approvalId: aprId1 } = created1.jsonBody;

  // Source turn detaches before approval (e.g., user stepped away and later approves in Decision Inbox)
  const detachRes = await handleHostActionDetach({
    headers: hostAHeaders,
    params: { runId: runId1 },
    json: async () => ({ sourceSessionId: ownerSess.sessionId }),
  }, { store, sendToGroup });
  assert.equal(detachRes.status, 200);
  assert.equal(detachRes.jsonBody.notifySessionOnComplete, true);

  // Simulate transient dispatch failure first -> Decision Inbox records dispatch_failed & run stays pending_approval for retry!
  let failOnce = true;
  const flakySendToUser = async (args) => {
    if (failOnce) {
      failOnce = false;
      return { sent: false, error: 'temporary_pubsub_error' };
    }
    sentUser.push(args);
    return { sent: true };
  };
  const firstResolve = await handleResolveHumanDecision({
    headers: ownerCookie,
    params: { decisionId: decId1 },
    json: async () => ({ optionId: 'allowed-once' }),
  }, { sendToGroupImpl: sendToGroup, sendToUserImpl: flakySendToUser });
  assert.equal(firstResolve.status, 200);
  assert.equal(firstResolve.jsonBody.sessionWakeStatus, 'dispatch_failed');
  assert.equal((await store.getSuperMasterRun(runId1)).status, 'pending_approval');

  // Clicking retry_wake in Decision Inbox succeeds and dispatches server-origin HOST_ACTION_RUN via sendToUser
  const retryResolve = await handleResolveHumanDecision({
    headers: ownerCookie,
    params: { decisionId: decId1 },
    json: async () => ({ action: 'retry_wake' }),
  }, { sendToGroupImpl: sendToGroup, sendToUserImpl: flakySendToUser });
  assert.equal(retryResolve.status, 200);
  assert.equal(retryResolve.jsonBody.sessionWakeStatus, 'approval_dispatched');
  assert.equal(sentUser.length, 1);
  assert.equal(sentUser[0].userId, 'host:host-b');
  assert.equal(sentUser[0].message.type, EVENT_TYPES.HOST_ACTION_RUN);
  assert.equal(sentUser[0].message.payload.runId, runId1);
  assert.equal(sentUser[0].message.payload.hopCount, 1);

  // Inline approval dismissal broadcast was sent to sourceSessionId
  assert.ok(sentGroup.some((g) => g.group === `session:${ownerSess.sessionId}`
    && g.message.type === EVENT_TYPES.TURN_APPROVAL_DECISION
    && g.message.payload.approvalId === aprId1));

  // Replay attempt via inline approval helper must NOT re-dispatch
  const replay = await resolveHostActionApproval({
    store,
    approvalId: aprId1,
    expectedSessionId: ownerSess.sessionId,
    member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    decision: 'allowed-once',
    sendToUser,
    sendToGroup,
  });
  assert.equal(replay.alreadyResolved, true);
  assert.equal(sentUser.length, 1);

  // Target host posts completion reply -> Hub automatically pushes completion card to sourceSessionId
  const reply1 = await handleHostActionReply({
    headers: hostBHeaders,
    params: { runId: runId1 },
    json: async () => ({ status: 'completed', answer: '已清理缓存，当前磁盘空闲 433 GiB。' }),
  }, { store, sendToGroup, nowImpl: () => now + 5000 });
  assert.equal(reply1.status, 200);
  assert.equal(reply1.jsonBody.callbackPosted, true);

  // Verify completion result card persisted in sourceSessionId & broadcast via WebPubSub (plus passive audit note from Decision Inbox)
  const msgs = await store.listMessages(ownerSess.sessionId);
  const assistantCards = msgs.filter((m) => m.role === 'assistant');
  assert.equal(assistantCards.length, 1);
  assert.match(assistantCards[0].content, /跨机执行完成/);
  assert.match(assistantCards[0].content, /433 GiB/);
  assert.ok(sentGroup.some((g) => g.group === `session:${ownerSess.sessionId}` && g.message.type === EVENT_TYPES.MESSAGE_CREATED));

  // Duplicate reply is rejected 409 (zero duplicate callback cards)
  const dupReply = await handleHostActionReply({
    headers: hostBHeaders,
    params: { runId: runId1 },
    json: async () => ({ status: 'completed', answer: 'duplicate' }),
  }, { store, sendToGroup, nowImpl: () => now + 6000 });
  assert.equal(dupReply.status, 409);
  assert.equal((await store.listMessages(ownerSess.sessionId)).filter((m) => m.role === 'assistant').length, 1);

  // Create run #2: inline approval path + fast inline consume (NO duplicate callback card!)
  const created2 = await handleHostActionCreate({
    headers: hostAHeaders,
    params: { hostId: 'host-b' },
    json: async () => ({
      sourceSessionId: ownerSess.sessionId,
      sourceTurnId: 'turn_11',
      summary: '检查版本',
      task: '执行快速检查',
      waitSeconds: 60,
      hopCount: 0,
    }),
  }, { store, sendToGroup, nowImpl: () => now + 10_000 });
  const { runId: runId2, decisionId: decId2, approvalId: aprId2 } = created2.jsonBody;

  // Cross-session mismatch on inline approval is rejected 403
  const wrongSess = await resolveHostActionApproval({
    store,
    approvalId: aprId2,
    expectedSessionId: aliceSess.sessionId,
    member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    decision: 'allowed-once',
    sendToUser,
    sendToGroup,
  });
  assert.equal(wrongSess.ok, false);
  assert.equal(wrongSess.status, 403);

  // Inline approval via resolveHostActionApproval (matching pubsub.js flow) dispatches & sync-closes Decision Inbox
  const inlineOk = await resolveHostActionApproval({
    store,
    approvalId: aprId2,
    expectedSessionId: ownerSess.sessionId,
    member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    decision: 'allowed-once',
    fromInbox: false,
    sendToUser,
    sendToGroup,
    nowImpl: () => now + 11_000,
  });
  assert.equal(inlineOk.ok, true);
  assert.equal(inlineOk.status, 'running');
  assert.equal(sentUser.length, 2);
  const dec2 = (await store.getHumanDecisions()).value.items[decId2];
  assert.equal(dec2.status, 'resolved');
  assert.equal(dec2.wakeStatus, 'host_synced');

  // Target host replies quickly within inlineWaitDeadlineAt -> callbackPosted is false (no duplicate card)
  const reply2 = await handleHostActionReply({
    headers: hostBHeaders,
    params: { runId: runId2 },
    json: async () => ({ status: 'completed', answer: 'v2026.12.2 OK' }),
  }, { store, sendToGroup, nowImpl: () => now + 15_000 });
  assert.equal(reply2.status, 200);
  assert.equal(reply2.jsonBody.callbackPosted, false);

  // Host A consumes result inline via GET ?consume=1
  const read2 = await handleHostActionReadback({
    headers: hostAHeaders,
    params: { runId: runId2 },
    query: { sourceSessionId: ownerSess.sessionId, consume: '1' },
  }, { store });
  assert.equal(read2.status, 200);
  assert.equal(read2.jsonBody.status, 'completed');
  assert.equal(read2.jsonBody.answer, 'v2026.12.2 OK');
  assert.equal((await store.listMessages(ownerSess.sessionId)).filter((m) => m.role === 'assistant').length, 1);

  // Create run #3: rejection via pubsub.js inline command rejects run cleanly without dispatching to host-b
  const created3 = await handleHostActionCreate({
    headers: hostAHeaders,
    params: { hostId: 'host-b' },
    json: async () => ({
      sourceSessionId: ownerSess.sessionId,
      sourceTurnId: 'turn_12',
      summary: '危险操作',
      task: '重装服务',
      hopCount: 0,
    }),
  }, { store, sendToGroup, nowImpl: () => now + 20_000 });
  const pubsubReject = await handlePubsubCommand({
    headers: ownerCookie,
    json: async () => ({
      hostId: 'host-a',
      sessionId: ownerSess.sessionId,
      turnId: 'turn_12',
      type: 'turn.approval_decision',
      payload: { approvalId: created3.jsonBody.approvalId, decision: 'rejected' },
    }),
  });
  assert.equal(pubsubReject.status, 202);
  assert.equal(pubsubReject.jsonBody.status, 'rejected');
  assert.equal((await store.getSuperMasterRun(created3.jsonBody.runId)).status, 'rejected');
  assert.equal(sentUser.length, 2);
});

test('host action prevents Owner-approval privilege escalation, blocks kid/deny_unsafe, and syncs Decision Inbox BEFORE broadcasting close (#1234 Critic Round 1)', async (t) => {
  setupEnv(t);
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());
  const now = Date.now();
  const { ownerSess, aliceSess } = await seedFixture(store, now);
  const kidSess = await store.createSession({ hostId: 'host-a', memberId: 'kiddo', title: 'Kid Session', chatPreferences: { executionMode: 'hitl' } });
  const lockedSess = await store.createSession({ hostId: 'host-a', memberId: 'locked', title: 'Locked Session', chatPreferences: { executionMode: 'hitl' } });
  const hostAHeaders = { 'x-hub-host-id': 'host-a', 'x-hub-host-token': 'tok-a' };
  const ownerCookie = { cookie: `hub_session=${signSessionToken('owner')}` };

  // 1. kid and deny_unsafe members cannot create host_action runs
  for (const sess of [kidSess, lockedSess]) {
    const denied = await handleHostActionCreate({
      headers: hostAHeaders,
      params: { hostId: 'host-b' },
      json: async () => ({ sourceSessionId: sess.sessionId, summary: 'Run bash', task: 'id', hopCount: 0 }),
    }, { store, sendToGroup: async () => ({ sent: true }), nowImpl: () => now });
    assert.equal(denied.status, 403);
    assert.equal(denied.jsonBody.code, 'HOST_ACTION_POLICY_DENIED');
  }

  // 2. Owner approving non-owner (alice) host_action MUST surface workspacePath/requester in summary AND dispatch with alice's role/workspaceKey (never owner!)
  const sentUser = [];
  const aliceReq = await handleHostActionCreate({
    headers: hostAHeaders,
    params: { hostId: 'host-b' },
    json: async () => ({
      sourceSessionId: aliceSess.sessionId,
      sourceTurnId: 't_alice',
      summary: 'Check logs',
      task: 'Inspect folder',
      workspaceId: 'ws_proj',
      workspacePath: '/home/owner/private',
      hopCount: 0,
    }),
  }, { store, sendToGroup: async () => ({ sent: true }), nowImpl: () => now });
  assert.equal(aliceReq.status, 202);
  const aliceDec = (await store.getHumanDecisions()).value.items[aliceReq.jsonBody.decisionId];
  assert.match(aliceDec.summary, /Alice/);
  assert.match(aliceDec.summary, /ws_proj/);
  assert.match(aliceDec.summary, /\/home\/owner\/private/);

  const ownerApprove = await handleResolveHumanDecision({
    headers: ownerCookie,
    params: { decisionId: aliceReq.jsonBody.decisionId },
    json: async () => ({ optionId: 'allowed-once' }),
  }, {
    sendToGroupImpl: async () => ({ sent: true }),
    sendToUserImpl: async (args) => { sentUser.push(args); return { sent: true }; },
  });
  assert.equal(ownerApprove.status, 200);
  assert.equal(sentUser.length, 1);
  assert.equal(sentUser[0].message.payload.member.memberId, 'alice');
  assert.equal(sentUser[0].message.payload.member.role, 'family');
  assert.equal(sentUser[0].message.payload.member.workspaceKey, 'alice');

  // 3. Inline approval syncs Decision Inbox to resolved BEFORE broadcasting turn.approval_decision (prevents stale refresh race)
  const syncRun = await handleHostActionCreate({
    headers: hostAHeaders,
    params: { hostId: 'host-b' },
    json: async () => ({
      sourceSessionId: ownerSess.sessionId,
      sourceTurnId: 't_sync',
      summary: 'Sync check',
      task: 'Check status',
      hopCount: 0,
    }),
  }, { store, sendToGroup: async () => ({ sent: true }), nowImpl: () => now + 1000 });
  let decisionStatusAtBroadcast = '';
  const inlineRes = await resolveHostActionApproval({
    store,
    approvalId: syncRun.jsonBody.approvalId,
    expectedSessionId: ownerSess.sessionId,
    member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'], workspaceKey: 'owner' },
    decision: 'allowed-once',
    fromInbox: false,
    sendToUser: async () => ({ sent: true }),
    sendToGroup: async (args) => {
      if (args.message?.type === EVENT_TYPES.TURN_APPROVAL_DECISION) {
        const dec = (await store.getHumanDecisions()).value.items[syncRun.jsonBody.decisionId];
        decisionStatusAtBroadcast = `${dec?.status}:${dec?.wakeStatus}`;
      }
      return { sent: true };
    },
    nowImpl: () => now + 2000,
  });
  assert.equal(inlineRes.ok, true);
  assert.equal(decisionStatusAtBroadcast, 'resolved:host_synced', 'Decision Inbox must be resolved BEFORE turn.approval_decision broadcast');
});

test('host action prompt enforces local no-SSH execution, classifies explicit/unmarked failures, and auto-wakes source session on both success and failure', async (t) => {
  setupEnv(t);
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());
  const now = Date.now();
  const { ownerSess } = await seedFixture(store, now);
  const hostAHeaders = { 'x-hub-host-id': 'host-a', 'x-hub-host-token': 'tok-a' };
  const hostBHeaders = { 'x-hub-host-id': 'host-b', 'x-hub-host-token': 'tok-b' };
  const ownerCookie = { cookie: `hub_session=${signSessionToken('owner')}` };
  const sendToGroup = async () => ({ sent: true });
  const sentUser = [];
  const sendToUser = async (args) => { sentUser.push(args); return { sent: true }; };
  const wakes = [];
  const enqueueSessionTurnImpl = async (req, body) => {
    wakes.push({ sessionId: req.params.sessionId, cookie: req.headers.cookie, prompt: body.prompt, clientItemId: body.clientItemId });
    return { status: 202, jsonBody: { ok: true, queued: false } };
  };

  // Case 1: Unmarked SSH failure ("执行受阻... 退出码 255") is classified as failed, posts ⚠️ card, and wakes source session
  const c1 = await handleHostActionCreate({
    headers: hostAHeaders,
    params: { hostId: 'host-b' },
    json: async () => ({
      sourceSessionId: ownerSess.sessionId,
      summary: '重启 homeassistant.service',
      task: 'systemctl --user restart homeassistant.service',
      waitSeconds: 0,
      hopCount: 0,
    }),
  }, { store, sendToGroup, nowImpl: () => now });
  assert.equal(c1.status, 202);
  await handleHostActionDetach({
    headers: hostAHeaders,
    params: { runId: c1.jsonBody.runId },
    json: async () => ({ sourceSessionId: ownerSess.sessionId }),
  }, { store, sendToGroup, enqueueSessionTurnImpl });
  await handleResolveHumanDecision({
    headers: ownerCookie,
    params: { decisionId: c1.jsonBody.decisionId },
    json: async () => ({ optionId: 'allowed-once' }),
  }, { sendToGroupImpl: sendToGroup, sendToUserImpl: sendToUser });

  // Verify dispatched prompt explicitly forbids self-SSH and requires status marker
  assert.match(sentUser[0].message.payload.prompt, /严禁对本机或目标主机名执行 ssh 跳转/);
  assert.match(sentUser[0].message.payload.prompt, /\[HOST_ACTION_OK\]/);
  assert.match(sentUser[0].message.payload.prompt, /\[HOST_ACTION_FAILED\]/);

  const failReply = await handleHostActionReply({
    headers: hostBHeaders,
    params: { runId: c1.jsonBody.runId },
    json: async () => ({
      status: 'completed',
      answer: '执行受阻：SSH 连接 dell-7400 时出现 Host key verification failed，退出码 **255**。',
    }),
  }, { store, sendToGroup, enqueueSessionTurnImpl, nowImpl: () => now + 2000 });
  assert.equal(failReply.status, 200);
  assert.equal(failReply.jsonBody.status, 'failed');
  assert.equal(failReply.jsonBody.callbackPosted, true);
  assert.equal(failReply.jsonBody.callbackWakeStatus, 'dispatched');
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].sessionId, ownerSess.sessionId);
  assert.match(wakes[0].prompt, /跨机执行失败回调/);
  assert.match(wakes[0].prompt, /Host key verification failed/);
  const failMsgs = (await store.listMessages(ownerSess.sessionId)).filter((m) => m.role === 'assistant');
  assert.match(failMsgs[0].content, /⚠️ 跨机执行失败/);
  assert.doesNotMatch(failMsgs[0].content, /✅/);

  // Case 2: Explicit [HOST_ACTION_OK] reply posts ✅ card (marker stripped) and ALSO wakes source session
  const c2 = await handleHostActionCreate({
    headers: hostAHeaders,
    params: { hostId: 'host-b' },
    json: async () => ({
      sourceSessionId: ownerSess.sessionId,
      summary: '本地重启 homeassistant.service',
      task: 'systemctl --user restart homeassistant.service',
      waitSeconds: 0,
      hopCount: 0,
    }),
  }, { store, sendToGroup, nowImpl: () => now + 5000 });
  await handleHostActionDetach({
    headers: hostAHeaders,
    params: { runId: c2.jsonBody.runId },
    json: async () => ({ sourceSessionId: ownerSess.sessionId }),
  }, { store, sendToGroup, enqueueSessionTurnImpl });
  await handleResolveHumanDecision({
    headers: ownerCookie,
    params: { decisionId: c2.jsonBody.decisionId },
    json: async () => ({ optionId: 'allowed-once' }),
  }, { sendToGroupImpl: sendToGroup, sendToUserImpl: sendToUser });

  const okReply = await handleHostActionReply({
    headers: hostBHeaders,
    params: { runId: c2.jsonBody.runId },
    json: async () => ({
      status: 'completed',
      answer: '已在本机重启 homeassistant.service，HTTP 200，退出码 0。\n[HOST_ACTION_OK]',
    }),
  }, { store, sendToGroup, enqueueSessionTurnImpl, nowImpl: () => now + 8000 });
  assert.equal(okReply.status, 200);
  assert.equal(okReply.jsonBody.status, 'completed');
  assert.equal(okReply.jsonBody.callbackWakeStatus, 'dispatched');
  assert.equal(wakes.length, 2);
  assert.match(wakes[1].prompt, /跨机执行完成回调/);
  const okMsgs = (await store.listMessages(ownerSess.sessionId)).filter((m) => m.role === 'assistant');
  assert.match(okMsgs[1].content, /✅ 跨机执行完成/);
  assert.doesNotMatch(okMsgs[1].content, /\[HOST_ACTION_OK\]/);

  // Case 3: Pure Chinese unmarked failure (without SSH/exit code) and explicit error overriding [HOST_ACTION_OK]
  const { classifyHostActionOutcome } = require('../src/lib/hostActionHelpers');
  assert.equal(classifyHostActionOutcome('completed', '执行受阻：服务未安装').status, 'failed');
  assert.equal(classifyHostActionOutcome('completed', '**执行失败**：权限不足').status, 'failed');
  assert.equal(classifyHostActionOutcome('completed', '已完成\n[HOST_ACTION_OK]', 'upstream_error').status, 'failed');
  assert.equal(classifyHostActionOutcome('completed', '重启成功，退出码 0').status, 'completed');
});


