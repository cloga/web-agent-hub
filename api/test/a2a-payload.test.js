'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

const registeredRoutes = [];
const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') {
    return {
      app: {
        http(routeName, options) {
          registeredRoutes.push({ routeName, ...options });
        },
      },
    };
  }
  return originalLoad.apply(this, arguments);
};

const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { COOKIE_NAME, signSessionToken } = require('../src/lib/auth');
const {
  A2A_PROTOCOL_VERSION,
  A2A_INLINE_MAX_CHARS,
  A2A_DEFAULT_PAGE_BYTES,
  A2A_MAX_PAGE_BYTES,
  A2A_ARTIFACT_PREFIX,
  isA2aArtifactId,
  buildA2aPayloadPagePath,
  spillA2aTextPayload,
  buildA2aPayloadMeta,
  sliceUtf8Page,
  readA2aPayloadPage,
} = require('../src/lib/a2aPayload');
const { handleA2aPayloadPage } = require('../src/functions/a2aPayloads');
const { normalizeSuperMasterAskResult, buildCollabRunSummary } = require('../src/lib/superMaster');
const { handleSuperMasterRunReply } = require('../src/functions/superMaster');
const { handleHostReadonlyAsk, handleHostReadonlyAskReadback } = require('../src/functions/hostReadonlyAsk');
const { handleHostActionReply, handleHostActionReadback } = require('../src/functions/hostAction');
const { handleChiefHandoffReadback } = require('../src/functions/chiefHandoff');

function setupEnv() {
  process.env.HUB_SESSION_SECRET = 'a2a-payload-test-secret';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['host-a', 'host-b'] },
    { memberId: 'alice', displayName: 'Alice', role: 'family', allowedHosts: ['host-a', 'host-b'] },
    { memberId: 'bob', displayName: 'Bob', role: 'family', allowedHosts: ['host-b'] },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'host-a': 'tok-a',
    'host-b': 'tok-b',
  });
}

function makeReq({ hostToken = '', memberId = '', params = {}, query = {}, body = {} } = {}) {
  const headers = {};
  if (hostToken) headers['x-hub-host-token'] = hostToken;
  if (memberId) {
    const token = signSessionToken(memberId);
    headers.cookie = `${COOKIE_NAME}=${token}`;
  }
  return {
    headers,
    params,
    query: { get: (k) => (Object.prototype.hasOwnProperty.call(query, k) ? query[k] : null) },
    async json() { return body; },
  };
}

test('route registration registers GET a2a/payloads/{sessionId}/{artifactId}/page', () => {
  const route = registeredRoutes.find((r) => r.routeName === 'a2aPayloadPage');
  assert.ok(route);
  assert.deepEqual(route.methods, ['GET']);
  assert.equal(route.route, 'a2a/payloads/{sessionId}/{artifactId}/page');
});

test('spillA2aTextPayload passes inline payloads <= 12000 chars without blob spill and spills > 12000 chars', async () => {
  const store = new MemoryStore();
  await store.createSession({
    sessionId: 's_inline_test',
    hostId: 'host-a',
    memberId: 'alice',
    kind: 'direct',
    title: 'Inline Test',
  });

  const exactInline = 'a'.repeat(A2A_INLINE_MAX_CHARS);
  const inlineRes = await spillA2aTextPayload(store, {
    scopeSessionId: 's_inline_test',
    text: `  ${exactInline}  `,
  });
  assert.equal(inlineRes.truncated, false);
  assert.equal(inlineRes.text.length, A2A_INLINE_MAX_CHARS);
  assert.equal(inlineRes.totalChars, A2A_INLINE_MAX_CHARS);
  assert.equal(inlineRes.totalBytes, A2A_INLINE_MAX_CHARS);
  assert.equal(inlineRes.payloadRef, null);
  assert.deepEqual(buildA2aPayloadMeta(inlineRes), {
    truncated: false,
    totalChars: A2A_INLINE_MAX_CHARS,
    totalBytes: A2A_INLINE_MAX_CHARS,
  });

  const largeText = `${'x'.repeat(A2A_INLINE_MAX_CHARS)}TAIL_MARKER_12345`;
  const spilled = await spillA2aTextPayload(store, {
    scopeSessionId: 's_inline_test',
    text: largeText,
    kind: 'a2a_result',
    filename: 'result.txt',
    createdBy: 'host-a',
  });
  assert.equal(spilled.truncated, true);
  assert.equal(spilled.text.length, A2A_INLINE_MAX_CHARS);
  assert.equal(spilled.totalChars, largeText.length);
  assert.equal(spilled.totalBytes, Buffer.byteLength(largeText, 'utf8'));
  assert.ok(spilled.payloadRef);
  assert.equal(spilled.payloadRef.protocol, A2A_PROTOCOL_VERSION);
  assert.equal(spilled.payloadRef.sessionId, 's_inline_test');
  assert.equal(spilled.payloadRef.artifactId.startsWith(A2A_ARTIFACT_PREFIX), true);
  assert.equal(isA2aArtifactId(spilled.payloadRef.artifactId), true);
  assert.equal(
    spilled.payloadRef.pagePath,
    buildA2aPayloadPagePath('s_inline_test', spilled.payloadRef.artifactId)
  );

  const meta = buildA2aPayloadMeta(spilled);
  assert.equal(meta.truncated, true);
  assert.equal(meta.payloadRef.artifactId, spilled.payloadRef.artifactId);

  // Storage failure degrades gracefully to truncated preview with payloadRef: null
  const failingStore = {
    async saveRoomArtifact() {
      throw new Error('storage down');
    },
  };
  const degraded = await spillA2aTextPayload(failingStore, {
    scopeSessionId: 's_inline_test',
    text: largeText,
  });
  assert.equal(degraded.truncated, true);
  assert.equal(degraded.text.length, A2A_INLINE_MAX_CHARS);
  assert.equal(degraded.payloadRef, null);
});

test('sliceUtf8Page and readA2aPayloadPage preserve multi-byte Chinese and emoji boundaries with zero replacement chars', async () => {
  const store = new MemoryStore();
  await store.createSession({
    sessionId: 's_utf8_test',
    hostId: 'host-a',
    memberId: 'alice',
    kind: 'direct',
  });

  // Mix 1-byte ASCII, 3-byte Chinese, and 4-byte emoji across > 12000 chars
  const unit = '你好世界🚀测试数据✨A1';
  const original = unit.repeat(1200);
  assert.ok(original.length > A2A_INLINE_MAX_CHARS);

  const spilled = await spillA2aTextPayload(store, {
    scopeSessionId: 's_utf8_test',
    text: original,
  });
  assert.ok(spilled.payloadRef);

  // Page with small 257-byte limit (forces boundary splits on 3-byte and 4-byte sequences)
  let offset = 0;
  let assembled = '';
  let pages = 0;
  while (true) {
    const page = await readA2aPayloadPage(store, {
      sessionId: 's_utf8_test',
      artifactId: spilled.payloadRef.artifactId,
      offset,
      limit: 257,
    });
    assert.equal(page.ok, true);
    assert.equal(page.protocol, A2A_PROTOCOL_VERSION);
    assert.equal(page.content.includes('\ufffd'), false, `Found U+FFFD at offset ${offset}`);
    assembled += page.content;
    pages += 1;
    if (page.eof) break;
    assert.ok(page.nextOffset > offset, 'nextOffset must strictly advance');
    offset = page.nextOffset;
  }
  assert.ok(pages > 10);
  assert.equal(assembled, original);

  // Starting in the middle of a multi-byte UTF-8 character advances cleanly to next boundary
  const sampleBuf = Buffer.from('你好🚀世界', 'utf8');
  // Byte 0..2 is '你' (3 bytes); offset=1 and offset=2 are continuation bytes -> advance to 3 ('好')
  const midPage = sliceUtf8Page(sampleBuf, 1, 256);
  assert.equal(midPage.offset, 3);
  assert.equal(midPage.content, '好🚀世界');
  assert.equal(midPage.content.includes('\ufffd'), false);

  // Limit clamping: < 256 clamps to 256; > A2A_MAX_PAGE_BYTES clamps to A2A_MAX_PAGE_BYTES
  assert.equal(sliceUtf8Page(sampleBuf, 0, 10).limit, 256);
  assert.equal(sliceUtf8Page(sampleBuf, 0, A2A_MAX_PAGE_BYTES * 4).limit, A2A_MAX_PAGE_BYTES);
  assert.equal(sliceUtf8Page(sampleBuf, -5, undefined).offset, 0);
  assert.equal(sliceUtf8Page(sampleBuf, 0, undefined).limit, A2A_DEFAULT_PAGE_BYTES);
});

test('HTTP endpoint enforces host same-member ACL, blocks cross-member, rejects non-a2a_ artifactId, and returns 404 for missing', async () => {
  setupEnv();
  const store = new MemoryStore();

  await store.createSession({
    sessionId: 's_alice_a',
    hostId: 'host-a',
    memberId: 'alice',
    kind: 'direct',
  });
  await store.createSession({
    sessionId: 's_alice_b',
    hostId: 'host-b',
    memberId: 'alice',
    kind: 'direct',
  });
  await store.createSession({
    sessionId: 's_bob_b',
    hostId: 'host-b',
    memberId: 'bob',
    kind: 'direct',
  });

  const payloadText = '中文报告🚀'.repeat(3000);
  const aliceSpilled = await spillA2aTextPayload(store, {
    scopeSessionId: 's_alice_b',
    text: payloadText,
  });
  const bobSpilled = await spillA2aTextPayload(store, {
    scopeSessionId: 's_bob_b',
    text: payloadText,
  });

  // Unauthenticated -> 401
  const unauthRes = await handleA2aPayloadPage(
    makeReq({ params: { sessionId: 's_alice_b', artifactId: aliceSpilled.payloadRef.artifactId } }),
    { store }
  );
  assert.equal(unauthRes.status, 401);
  assert.equal(unauthRes.headers['Cache-Control'], 'no-store');

  // Host auth: host-a reading same-member alice's payload on s_alice_b via sourceSessionId=s_alice_a -> 200
  const hostSameMember = await handleA2aPayloadPage(
    makeReq({
      hostToken: 'tok-a',
      params: { sessionId: 's_alice_b', artifactId: aliceSpilled.payloadRef.artifactId },
      query: { sourceSessionId: 's_alice_a', offset: '0', limit: '512' },
    }),
    { store }
  );
  assert.equal(hostSameMember.status, 200);
  assert.equal(hostSameMember.headers['Cache-Control'], 'no-store');
  assert.equal(hostSameMember.jsonBody.ok, true);
  assert.equal(hostSameMember.jsonBody.protocol, A2A_PROTOCOL_VERSION);
  assert.equal(hostSameMember.jsonBody.eof, false);
  assert.equal(hostSameMember.jsonBody.content.includes('\ufffd'), false);

  // Host auth: host-a trying to read bob's payload (cross-member) -> 403
  const hostCrossMember = await handleA2aPayloadPage(
    makeReq({
      hostToken: 'tok-a',
      params: { sessionId: 's_bob_b', artifactId: bobSpilled.payloadRef.artifactId },
      query: { sourceSessionId: 's_alice_a' },
    }),
    { store }
  );
  assert.equal(hostCrossMember.status, 403);
  assert.equal(hostCrossMember.jsonBody.code, 'CROSS_MEMBER_FORBIDDEN');

  // Host auth: host-a omitting sourceSessionId when target session belongs to host-b -> 403
  const hostWrongSource = await handleA2aPayloadPage(
    makeReq({
      hostToken: 'tok-a',
      params: { sessionId: 's_alice_b', artifactId: aliceSpilled.payloadRef.artifactId },
    }),
    { store }
  );
  assert.equal(hostWrongSource.status, 403);
  assert.equal(hostWrongSource.jsonBody.code, 'SOURCE_SESSION_FORBIDDEN');

  // Non-a2a_ artifactId rejected with 400
  const badArtifact = await handleA2aPayloadPage(
    makeReq({
      hostToken: 'tok-a',
      params: { sessionId: 's_alice_b', artifactId: 'art_1234567890abcdef' },
      query: { sourceSessionId: 's_alice_a' },
    }),
    { store }
  );
  assert.equal(badArtifact.status, 400);
  assert.equal(badArtifact.jsonBody.code, 'INVALID_ARTIFACT_ID');

  // Missing a2a_ artifact returns 404
  const missingArtifact = await handleA2aPayloadPage(
    makeReq({
      hostToken: 'tok-a',
      params: { sessionId: 's_alice_b', artifactId: 'a2a_deadbeef001122334455' },
      query: { sourceSessionId: 's_alice_a' },
    }),
    { store }
  );
  assert.equal(missingArtifact.status, 404);
  assert.equal(missingArtifact.jsonBody.code, 'NOT_FOUND');

  // Member auth: alice reads own session -> 200; bob reads alice's session -> 403; owner reads alice's session -> 200
  const aliceMemberRes = await handleA2aPayloadPage(
    makeReq({
      memberId: 'alice',
      params: { sessionId: 's_alice_b', artifactId: aliceSpilled.payloadRef.artifactId },
      query: { offset: '0', limit: '512' },
    }),
    { store }
  );
  assert.equal(aliceMemberRes.status, 200);
  assert.equal(aliceMemberRes.jsonBody.ok, true);

  const bobMemberRes = await handleA2aPayloadPage(
    makeReq({
      memberId: 'bob',
      params: { sessionId: 's_alice_b', artifactId: aliceSpilled.payloadRef.artifactId },
    }),
    { store }
  );
  assert.equal(bobMemberRes.status, 403);

  const ownerMemberRes = await handleA2aPayloadPage(
    makeReq({
      memberId: 'owner',
      params: { sessionId: 's_alice_b', artifactId: aliceSpilled.payloadRef.artifactId },
    }),
    { store }
  );
  assert.equal(ownerMemberRes.status, 200);
});

async function readFullPayloadViaHttp(store, { hostToken, sourceSessionId, payloadRef }) {
  let offset = 0;
  let full = '';
  while (true) {
    const pageRes = await handleA2aPayloadPage(
      makeReq({
        hostToken,
        params: { sessionId: payloadRef.sessionId, artifactId: payloadRef.artifactId },
        query: { sourceSessionId, offset: String(offset), limit: '4096' },
      }),
      { store }
    );
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.jsonBody.ok, true);
    full += pageRes.jsonBody.content;
    if (pageRes.jsonBody.eof) break;
    assert.ok(pageRes.jsonBody.nextOffset > offset);
    offset = pageRes.jsonBody.nextOffset;
  }
  return full;
}

test('normalizeSuperMasterAskResult accepts up to 12000 inline chars and buildCollabRunSummary preserves A2A metadata', () => {
  const target = { hostId: 'host-b', displayName: 'Host B' };
  const midAnswer = 'M'.repeat(8500);
  const midNorm = normalizeSuperMasterAskResult({ status: 'ok', answer: midAnswer }, target);
  assert.equal(midNorm.status, 'ok');
  assert.equal(midNorm.answer.length, 8500);
  assert.equal(midNorm.truncated, false);
  assert.equal(midNorm.totalChars, 8500);
  assert.equal(midNorm.totalBytes, 8500);
  assert.equal(midNorm.payloadRef, undefined);

  const overAnswer = 'O'.repeat(A2A_INLINE_MAX_CHARS + 500);
  const overNorm = normalizeSuperMasterAskResult({ status: 'ok', answer: overAnswer }, target);
  assert.equal(overNorm.answer.length, A2A_INLINE_MAX_CHARS);
  assert.equal(overNorm.truncated, true);
  assert.equal(overNorm.totalChars, overAnswer.length);
  assert.equal(overNorm.totalBytes, Buffer.byteLength(overAnswer, 'utf8'));

  const fakeRef = {
    protocol: A2A_PROTOCOL_VERSION,
    sessionId: 's_src',
    artifactId: 'a2a_1234567890abcdef',
    totalChars: 20000,
    totalBytes: 20000,
    mime: 'text/plain; charset=utf-8',
    pagePath: buildA2aPayloadPagePath('s_src', 'a2a_1234567890abcdef'),
  };
  const summary = buildCollabRunSummary({
    runId: 'smr_test',
    status: 'completed',
    results: [
      midNorm,
      { ...overNorm, hostId: 'host-c', totalChars: 20000, totalBytes: 20000, payloadRef: fakeRef },
    ],
  });
  assert.equal(summary.results[0].answer.length, 1200);
  assert.equal(summary.results[0].truncated, true);
  assert.equal(summary.results[0].totalChars, 8500);
  assert.equal(summary.results[1].truncated, true);
  assert.equal(summary.results[1].totalChars, 20000);
  assert.deepEqual(summary.results[1].payloadRef, fakeRef);
});

test('ask_host_readonly reply > 12000 chars spills to a2a_ Blob and reads back in full via HTTP paging', async (t) => {
  setupEnv();
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));

  const now = Date.now();
  await store.createSession({
    sessionId: 's_ro_src',
    hostId: 'host-a',
    memberId: 'owner',
    kind: 'direct',
    title: 'Readonly Ask Source',
  });
  await store.saveAgentNode({ agentId: 'host-b', allowedMembers: ['owner'], displayName: 'Host B', adapterType: 'copilot-cli' });
  await store.upsertHost({
    hostId: 'host-b',
    adapterType: 'copilot-cli',
    displayName: 'Host B',
    status: 'online',
    lastSeenAt: new Date(now).toISOString(),
    capabilities: { readonlyCapable: true, sdkAvailable: true },
    controlPlane: { sdkStatus: 'available', sdkAvailable: true, readonlyCapable: true },
  });

  const askRes = await handleHostReadonlyAsk(
    makeReq({
      hostToken: 'tok-a',
      params: { hostId: 'host-b' },
      body: { sourceSessionId: 's_ro_src', question: 'Return full diagnostic dump' },
    }),
    { store, sendToGroupImpl: async () => ({ sent: true }) }
  );
  assert.equal(askRes.status, 202);
  const { runId } = askRes.jsonBody;

  const largeAnswer = `${'日志条目🚀'.repeat(2500)}END_OF_READONLY_REPORT`;
  assert.ok(largeAnswer.length > A2A_INLINE_MAX_CHARS);

  const replyRes = await handleSuperMasterRunReply(
    makeReq({
      hostToken: 'tok-b',
      params: { runId },
      body: { status: 'ok', answer: largeAnswer, sources: ['host-b'] },
    })
  );
  assert.equal(replyRes.status, 200);

  const readback = await handleHostReadonlyAskReadback(
    makeReq({
      hostToken: 'tok-a',
      params: { runId },
      query: { sourceSessionId: 's_ro_src' },
    }),
    { store }
  );
  assert.equal(readback.status, 200);
  assert.equal(readback.jsonBody.status, 'completed');
  assert.ok(readback.jsonBody.answer.length > 0 && readback.jsonBody.answer.length <= A2A_INLINE_MAX_CHARS);
  assert.ok(Buffer.byteLength(readback.jsonBody.answer, 'utf8') <= 12000);
  assert.equal(readback.jsonBody.truncated, true);
  assert.equal(readback.jsonBody.totalChars, largeAnswer.length);
  assert.equal(readback.jsonBody.totalBytes, Buffer.byteLength(largeAnswer, 'utf8'));
  assert.ok(readback.jsonBody.payloadRef);
  assert.equal(isA2aArtifactId(readback.jsonBody.payloadRef.artifactId), true);

  const fullText = await readFullPayloadViaHttp(store, {
    hostToken: 'tok-a',
    sourceSessionId: 's_ro_src',
    payloadRef: readback.jsonBody.payloadRef,
  });
  assert.equal(fullText, largeAnswer);
});

test('hostAction reply > 12000 chars classifies trailing marker, spills to a2a_ Blob, and exposes payloadRef', async () => {
  setupEnv();
  const store = new MemoryStore();
  const nowIso = new Date().toISOString();

  await store.createSession({
    sessionId: 's_ha_src',
    hostId: 'host-a',
    memberId: 'owner',
    kind: 'direct',
    title: 'Host Action Source',
  });
  await store.saveSuperMasterRun({
    runId: 'hac_large_test_1',
    kind: 'host_action',
    sourceSessionId: 's_ha_src',
    sourceHostId: 'host-a',
    targetHostId: 'host-b',
    targetDisplayName: 'Host B',
    memberId: 'owner',
    summary: 'Large output action',
    status: 'running',
    notifySessionOnComplete: false,
    consumedInline: false,
    results: [{ hostId: 'host-b', displayName: 'Host B', status: 'pending', answer: '', error: '', checkedAt: nowIso }],
    createdAt: nowIso,
  });

  const bodyText = `${'部署输出✨'.repeat(2600)}FINAL_CHECK_PASSED`;
  assert.ok(bodyText.length > A2A_INLINE_MAX_CHARS);

  const replyRes = await handleHostActionReply(
    makeReq({
      hostToken: 'tok-b',
      params: { runId: 'hac_large_test_1' },
      body: { status: 'ok', answer: `${bodyText}\n[HOST_ACTION_OK]` },
    }),
    { store }
  );
  assert.equal(replyRes.status, 200);
  assert.equal(replyRes.jsonBody.status, 'completed');

  const readback = await handleHostActionReadback(
    makeReq({
      hostToken: 'tok-a',
      params: { runId: 'hac_large_test_1' },
      query: { sourceSessionId: 's_ha_src' },
    }),
    { store }
  );
  assert.equal(readback.status, 200);
  assert.equal(readback.jsonBody.status, 'completed');
  assert.ok(readback.jsonBody.answer.length > 0 && readback.jsonBody.answer.length <= A2A_INLINE_MAX_CHARS);
  assert.ok(Buffer.byteLength(readback.jsonBody.answer, 'utf8') <= 12000);
  assert.equal(readback.jsonBody.truncated, true);
  assert.equal(readback.jsonBody.totalChars, bodyText.length);
  assert.equal(readback.jsonBody.totalBytes, Buffer.byteLength(bodyText, 'utf8'));
  assert.ok(readback.jsonBody.payloadRef);

  const fullText = await readFullPayloadViaHttp(store, {
    hostToken: 'tok-a',
    sourceSessionId: 's_ha_src',
    payloadRef: readback.jsonBody.payloadRef,
  });
  assert.equal(fullText, bodyText);
});

test('chiefHandoff reply > 16000 chars spills to a2a_ Blob and returns replyTruncated + payloadRef', async (t) => {
  setupEnv();
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));

  const nowIso = new Date().toISOString();
  await store.createSession({
    sessionId: 's_ch_src',
    hostId: 'host-a',
    memberId: 'owner',
    kind: 'direct',
    title: 'Chief Handoff Source',
  });
  await store.updateSession('s_ch_src', {
    chiefHandoffs: [{
      handoffTurnId: 't_chief_large',
      chiefSessionId: 's_chief_main',
      scope: 'readonly',
      summary: 'Fleet audit',
      createdAt: nowIso,
    }],
  });
  await store.createSession({
    sessionId: 's_chief_main',
    hostId: 'host-b',
    memberId: 'owner',
    isSuperMaster: true,
    title: 'Chief',
  });

  const largeChiefReply = `${'Chief结论🎯'.repeat(2500)}END_OF_CHIEF_REPLY`;
  assert.ok(largeChiefReply.length > 16000);

  await store.appendMessage('s_chief_main', {
    messageId: 'm_chief_reply_1',
    turnId: 't_chief_large',
    role: 'assistant',
    status: 'done',
    content: largeChiefReply,
    createdAt: nowIso,
  });

  const readback = await handleChiefHandoffReadback(
    makeReq({
      hostToken: 'tok-a',
      params: { turnId: 't_chief_large' },
      query: { sourceSessionId: 's_ch_src' },
    })
  );
  assert.equal(readback.status, 200);
  assert.equal(readback.jsonBody.status, 'completed');
  assert.equal(readback.jsonBody.reply.length, 16000);
  assert.equal(readback.jsonBody.replyTruncated, true);
  assert.equal(readback.jsonBody.truncated, true);
  assert.equal(readback.jsonBody.totalChars, largeChiefReply.length);
  assert.equal(readback.jsonBody.totalBytes, Buffer.byteLength(largeChiefReply, 'utf8'));
  assert.ok(readback.jsonBody.payloadRef);

  const fullText = await readFullPayloadViaHttp(store, {
    hostToken: 'tok-a',
    sourceSessionId: 's_ch_src',
    payloadRef: readback.jsonBody.payloadRef,
  });
  assert.equal(fullText, largeChiefReply);
});

test('ask_agents reply between 1201 and 12000 chars spills to a2a_ Blob so buildCollabRunSummary always includes payloadRef', async () => {
  const store = new MemoryStore();
  const { maybeSpillA2aReplyBody } = require('../src/lib/a2aPayload');
  const midReply = `${'多代理巡检结果'.repeat(700)}END_MID_ASK`;
  assert.ok(midReply.length > 1200 && midReply.length < 12000);

  const spilledBody = await maybeSpillA2aReplyBody(store, { status: 'ok', answer: midReply }, {
    scopeSessionId: 's_sm_collab',
    inlineMaxChars: 1200,
    kind: 'a2a_agent_ask',
    filename: 'smr_mid-host-b.txt',
    createdBy: 'host-b',
  });
  const norm = normalizeSuperMasterAskResult(spilledBody, { hostId: 'host-b', displayName: 'Host B' });
  const summary = buildCollabRunSummary({ runId: 'smr_mid', status: 'completed', results: [norm] });
  assert.equal(summary.results[0].truncated, true);
  assert.equal(summary.results[0].totalChars, midReply.length);
  assert.ok(summary.results[0].payloadRef && summary.results[0].payloadRef.artifactId.startsWith('a2a_'));

  const page = await readA2aPayloadPage(store, {
    sessionId: 's_sm_collab',
    artifactId: summary.results[0].payloadRef.artifactId,
    offset: 0,
    limit: 32768,
  });
  assert.equal(page.ok, true);
  assert.equal(page.eof, true);
  assert.equal(page.content, midReply);
});

test('CJK host_action reply > 12 KiB UTF-8 spills before AzureStorageStore 56 KiB table limit with zero silent truncation', async () => {
  const store = new MemoryStore();
  const { serializeSuperMasterRunEntity } = require('../src/lib/storeShared');
  const cjkTask = '执行宿主机巡检任务'.repeat(550); // ~5000 CJK chars (~15 KiB UTF-8)
  const cjkAnswer = `${'日志明细检查通过。'.repeat(1100)}END_CJK_ACTION`; // ~10000 CJK chars (~30 KiB UTF-8)

  const spilled = await spillA2aTextPayload(store, {
    scopeSessionId: 's_cjk_src',
    text: cjkAnswer,
    kind: 'a2a_host_action',
    filename: 'hac_cjk.txt',
    createdBy: 'host-b',
  });
  assert.equal(spilled.truncated, true);
  assert.ok(Buffer.byteLength(spilled.text, 'utf8') <= 12000);
  assert.ok(spilled.payloadRef && spilled.payloadRef.artifactId.startsWith('a2a_'));

  const entity = serializeSuperMasterRunEntity({
    runId: 'hac_cjk',
    kind: 'host_action',
    superMasterSessionId: 's_cjk_src',
    sourceSessionId: 's_cjk_src',
    task: cjkTask,
    prompt: cjkTask,
    updatedAt: new Date().toISOString(),
    results: [{
      hostId: 'host-b',
      status: 'completed',
      answer: spilled.text,
      ...buildA2aPayloadMeta(spilled),
    }],
  });
  const stored = JSON.parse(entity.payloadJson);
  assert.equal(stored.results[0].truncated, true);
  assert.equal(stored.results[0].totalChars, cjkAnswer.length);
  assert.equal(stored.results[0].payloadRef.artifactId, spilled.payloadRef.artifactId);
});

