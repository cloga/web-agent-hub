'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function patchedLoad(request) {
  if (request === '@azure/functions') {
    return { app: { http() {}, timer() {}, hook: { postInvocation() {} } } };
  }
  return originalLoad.apply(this, arguments);
};

const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const {
  buildResultArtifactRef,
  selectLatestResultArtifact,
  formatBoundedDeliveryText,
  resolveWorkOrderDeliveryText,
  readWorkOrderResultArtifactPage,
} = require('../src/lib/workOrderResultArtifact');
const { compactWorkOrderForStatus } = require('../src/lib/workOrders');
const {
  runStage1DeterministicPrecheck,
  buildVerificationPacket,
  startIsolatedVerification,
} = require('../src/lib/superMasterVerifier');
const {
  handleGetWorkOrderResult,
  settleWorkOrderExecutionReceipt,
} = require('../src/functions/workOrders');

function makeOwnerRequest(params, query = '', memberId = 'owner') {
  const token = signSessionToken(memberId);
  const cookie = buildSessionCookie(token, { secure: false });
  return {
    params,
    url: `http://localhost/api/sessions/${params.sessionId}/work-orders/${params.workOrderId}/result${query ? `?${query}` : ''}`,
    headers: new Headers({ cookie }),
  };
}

test('buildResultArtifactRef builds lightweight pointer and flags truncation accurately', () => {
  const shortRef = buildResultArtifactRef({
    sessionId: 's_exec_1',
    messageId: 'm_1',
    createdAt: '2026-12-27T00:00:00.000Z',
    content: 'short reply',
    previewLength: 2400,
  });
  assert.equal(shortRef.kind, 'session_message');
  assert.equal(shortRef.sessionId, 's_exec_1');
  assert.equal(shortRef.messageId, 'm_1');
  assert.equal(shortRef.chars, 11);
  assert.equal(shortRef.truncated, false);
  assert.match(shortRef.sha256, /^[a-f0-9]{16}$/);

  const longText = 'A'.repeat(3000);
  const longRef = buildResultArtifactRef({
    sessionId: 's_exec_1',
    messageId: 'm_2',
    createdAt: '2026-12-27T00:01:00.000Z',
    content: longText,
    previewLength: 2400,
  });
  assert.equal(longRef.chars, 3000);
  assert.equal(longRef.truncated, true);
  assert.equal(JSON.stringify(longRef).length < 240, true);
});

test('formatBoundedDeliveryText preserves head and tail when exceeding maxChars', () => {
  const head = 'HEAD_ANCHOR_' + 'x'.repeat(1000);
  const tail = 'y'.repeat(400) + '_TAIL_VERDICT_PASS_SHA_abcdef1234567';
  const full = head + 'm'.repeat(3000) + tail;
  const formatted = formatBoundedDeliveryText(full, 1200, {
    sessionId: 's_exec_9',
    messageId: 'm_9',
  });
  assert.equal(formatted.truncated, true);
  assert.ok(formatted.text.length <= 1200);
  assert.ok(formatted.text.startsWith('HEAD_ANCHOR_'));
  assert.ok(formatted.text.includes('TAIL_VERDICT_PASS_SHA_abcdef1234567'));
  assert.ok(formatted.text.includes('sessionId=s_exec_9, messageId=m_9'));
});

test('resolveWorkOrderDeliveryText loads full receipt beyond 2000-char preview and supports legacy append pointers', async () => {
  const store = new MemoryStore();
  await store.createSession({ sessionId: 's_exec_2', hostId: 'h1', memberId: 'owner', title: 'exec' });
  const tailEvidence = 'VERDICT: PASS\ncommit: 1234567890abcdef1234567890abcdef12345678\nAll 42 tests PASSED (exit=0)';
  const fullContent = `${'Intro line.\n'.repeat(250)}\n${tailEvidence}`;
  await store.appendMessage('s_exec_2', {
    messageId: 'm_full_1',
    createdAt: '2026-12-27T01:00:00.000Z',
    role: 'assistant',
    content: fullContent,
  });

  // Legacy append with only receiptMessageId + execSessionId (no resultArtifact field)
  const legacyOrder = {
    workOrderId: 'wo_legacy',
    roomId: 's_sm',
    targetHostIds: ['h1'],
    nodes: { h1: { hostId: 'h1', execSessionId: 's_exec_2', resultPreview: 'old' } },
    appends: [{
      appendId: 'ap_1',
      hostId: 'h1',
      status: 'completed',
      resultPreview: fullContent.slice(0, 2000),
      receiptMessageId: 'm_full_1',
      completedAt: '2026-12-27T01:00:00.000Z',
    }],
  };

  const resolved = await resolveWorkOrderDeliveryText(store, legacyOrder, { maxChars: 12000 });
  assert.equal(resolved.loadedFromArtifact, true);
  assert.equal(resolved.summaryTruncated, false);
  assert.ok(resolved.text.includes(tailEvidence));
  assert.equal(resolved.artifact.chars, fullContent.length);

  // Stage-1 precheck using resolvedDeliveryText detects tail commit & test anchors that were cut off in resultPreview
  const precheckFromPreviewOnly = runStage1DeterministicPrecheck(legacyOrder);
  assert.equal(precheckFromPreviewOnly.detectedAnchors.commits.includes('1234567890abcdef1234567890abcdef12345678'), false);

  const precheckWithArtifact = runStage1DeterministicPrecheck(legacyOrder, {
    resolvedDeliveryText: resolved.text,
  });
  assert.equal(precheckWithArtifact.detectedAnchors.commits.includes('1234567890abcdef1234567890abcdef12345678'), true);
  assert.ok(precheckWithArtifact.detectedAnchors.tests.length > 0);

  // Graceful fallback when store fails
  const brokenStore = { getMessage: async () => { throw new Error('storage timeout'); } };
  const fallback = await resolveWorkOrderDeliveryText(brokenStore, legacyOrder, {
    maxChars: 12000,
    fallbackText: 'preview-only-text',
  });
  assert.equal(fallback.loadedFromArtifact, false);
  assert.equal(fallback.text, 'preview-only-text');
});

test('settleWorkOrderExecutionReceipt persists resultArtifact, compact status exposes it, and HTTP /result paginates full text', async () => {
  const prevEnv = process.env.HUB_MEMBERS_JSON;
  const prevSecret = process.env.HUB_SESSION_SECRET;
  process.env.HUB_SESSION_SECRET = 'test-session-secret-0123456789abcdef';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', displayName: 'Owner', role: 'owner' },
    { memberId: 'guest1', displayName: 'Guest', role: 'guest' },
  ]);
  const store = new MemoryStore();
  resetStoreForTest(store);

  try {
    await store.createSession({
      sessionId: 's_sm_owner',
      hostId: 'h1',
      memberId: 'owner',
      title: 'Chief',
      isSuperMaster: true,
    });
    await store.createSession({
      sessionId: 's_exec_art',
      hostId: 'h1',
      memberId: 'owner',
      title: 'Exec',
      workOrderRoomId: 's_sm_owner',
      workOrderId: 'wo_art_1',
    });
    await store.upsertHost({ hostId: 'h1', displayName: 'Host 1', online: true, lastSeenAt: new Date().toISOString() });
    await store.createWorkOrder('s_sm_owner', {
      workOrderId: 'wo_art_1',
      roomId: 's_sm_owner',
      title: 'Long report task',
      prompt: 'Check environment and report full details',
      status: 'running',
      targetHostIds: ['h1'],
      nodes: {
        h1: {
          hostId: 'h1',
          displayName: 'Host 1',
          status: 'running',
          execSessionId: 's_exec_art',
          turnId: 't_art_1',
          startedAt: '2026-12-27T02:00:00.000Z',
        },
      },
    });

    const fullReply = `${'Detailed diagnostic line.\n'.repeat(160)}FINAL_EVIDENCE_MARKER_998877`;
    assert.ok(fullReply.length > 3500);
    const savedMsg = await store.appendMessage('s_exec_art', {
      messageId: 'm_art_receipt_1',
      createdAt: '2026-12-27T02:01:00.000Z',
      role: 'assistant',
      turnId: 't_art_1',
      status: 'completed',
      content: fullReply,
    });

    await settleWorkOrderExecutionReceipt({
      store,
      session: await store.getSession('s_exec_art'),
      sessionId: 's_exec_art',
      hostAuth: { hostId: 'h1' },
      body: { turnId: 't_art_1' },
      message: savedMsg,
      settleQueue: async () => {},
      orphanRecovery: false,
    });

    const updated = await store.getWorkOrder('s_sm_owner', 'wo_art_1');
    assert.equal(updated.nodes.h1.resultPreview.length, 2400);
    assert.equal(updated.nodes.h1.receiptMessageId, 'm_art_receipt_1');
    assert.equal(updated.nodes.h1.resultArtifact.truncated, true);
    assert.equal(updated.nodes.h1.resultArtifact.chars, fullReply.length);
    assert.equal(updated.nodes.h1.resultArtifact.sessionId, 's_exec_art');
    assert.equal(updated.nodes.h1.resultArtifact.messageId, 'm_art_receipt_1');

    // Compact status view surfaces lightweight pointer without bloating preview
    const compact = compactWorkOrderForStatus(updated);
    assert.equal(compact.latestResultArtifact.messageId, 'm_art_receipt_1');
    assert.equal(compact.latestResultArtifact.truncated, true);
    assert.equal(compact.nodes.h1.resultArtifact.chars, fullReply.length);

    // Verification packet attaches deliveryArtifact with readEndpoint
    const resolved = await resolveWorkOrderDeliveryText(store, updated, { maxChars: 12000 });
    const packet = buildVerificationPacket({
      workOrder: updated,
      resolvedDeliveryText: resolved.text,
      deliveryArtifact: resolved.artifact,
    });
    assert.ok(packet.deliverySummary.includes('FINAL_EVIDENCE_MARKER_998877'));
    assert.equal(packet.deliveryArtifact.loadedFromArtifact, true);
    assert.equal(packet.deliveryArtifact.readEndpoint, '/api/sessions/s_sm_owner/work-orders/wo_art_1/result');

    // HTTP paginated endpoint reconstructs full receipt byte-for-byte
    const page1Res = await handleGetWorkOrderResult(makeOwnerRequest(
      { sessionId: 's_sm_owner', workOrderId: 'wo_art_1' },
      'offset=0&limit=1500',
    ));
    assert.equal(page1Res.status, 200);
    assert.equal(page1Res.jsonBody.source, 'artifact');
    assert.equal(page1Res.jsonBody.hasMore, true);
    assert.equal(page1Res.jsonBody.nextOffset, 1500);

    let combined = page1Res.jsonBody.content;
    let nextOffset = page1Res.jsonBody.nextOffset;
    while (nextOffset !== null) {
      const nextRes = await handleGetWorkOrderResult(makeOwnerRequest(
        { sessionId: 's_sm_owner', workOrderId: 'wo_art_1' },
        `offset=${nextOffset}&limit=1500`,
      ));
      assert.equal(nextRes.status, 200);
      combined += nextRes.jsonBody.content;
      nextOffset = nextRes.jsonBody.nextOffset;
    }
    assert.equal(combined, fullReply);

    // Unauthorized request is rejected
    const unauthRes = await handleGetWorkOrderResult({
      params: { sessionId: 's_sm_owner', workOrderId: 'wo_art_1' },
      url: 'http://localhost/api/sessions/s_sm_owner/work-orders/wo_art_1/result',
      headers: new Headers(),
    });
    assert.equal(unauthRes.status, 401);
  } finally {
    resetStoreForTest(null);
    if (prevEnv === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevEnv;
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
  }
});

test('startWorkOrderVerification loads full externalized delivery artifact into Verification Packet', async () => {
  const store = new MemoryStore();
  const nowIso = new Date().toISOString();
  await store.upsertHost({
    hostId: 'h_worker', displayName: 'Worker', adapterType: 'copilot-cli',
    online: true, lastSeenAt: nowIso,
  });
  await store.upsertHost({
    hostId: 'h_verifier', displayName: 'Verifier', adapterType: 'copilot-cli',
    online: true, lastSeenAt: nowIso,
  });
  const smSession = await store.createSession({
    sessionId: 's_chief_v', hostId: 'h_verifier', memberId: 'owner',
    title: 'Chief', isSuperMaster: true,
  });
  await store.createSession({
    sessionId: 's_exec_v', hostId: 'h_worker', memberId: 'owner', title: 'Exec',
  });

  const tailEvidence = 'TAIL_PROBE_OK: 6/6 HTTP 200; commit abcdef1234567890abcdef1234567890abcdef12; exit=0 PASSED';
  const fullContent = `${'Environment check step detail.\n'.repeat(120)}\n${tailEvidence}`;
  await store.appendMessage('s_exec_v', {
    messageId: 'm_v_full',
    createdAt: nowIso,
    role: 'assistant',
    content: fullContent,
  });

  const wo = await store.createWorkOrder('s_chief_v', {
    workOrderId: 'wo_verify_art',
    roomId: 's_chief_v',
    title: 'Environment check',
    prompt: 'Verify host environment without code edits',
    taskType: 'read_only_probe',
    status: 'completed',
    targetHostIds: ['h_worker'],
    nodes: {
      h_worker: {
        hostId: 'h_worker',
        displayName: 'Worker',
        status: 'completed',
        execSessionId: 's_exec_v',
        receiptMessageId: 'm_v_full',
        resultPreview: fullContent.slice(0, 2000),
        resultArtifact: buildResultArtifactRef({
          sessionId: 's_exec_v',
          messageId: 'm_v_full',
          createdAt: nowIso,
          content: fullContent,
          previewLength: 2000,
        }),
        completedAt: nowIso,
      },
    },
  });

  assert.equal(wo.nodes.h_worker.resultPreview.includes('TAIL_PROBE_OK'), false);

  const started = await startIsolatedVerification({
    store,
    roomId: 's_chief_v',
    workOrder: wo,
    smSession,
    member: { memberId: 'owner', displayName: 'Owner', role: 'owner' },
    hosts: await store.listHosts(),
    dispatch: async () => ({ ok: true }),
    send: async () => ({ sent: true }),
    policy: {},
  });

  assert.equal(started.workOrder.verificationStatus, 'verifying');
  const verifierMessages = await store.listMessages(started.workOrder.verifierSessionId, 10);
  const packetMsg = verifierMessages.find((m) => m.senderName === 'Verification Packet');
  assert.ok(packetMsg, 'Verification Packet message should be written');
  const packet = JSON.parse(packetMsg.content);
  assert.ok(packet.deliverySummary.includes('TAIL_PROBE_OK'));
  assert.equal(packet.deliveryArtifact.loadedFromArtifact, true);
  assert.equal(packet.deliveryArtifact.chars, fullContent.length);
  assert.ok(packet.detectedAnchors.commits.includes('abcdef1234567890abcdef1234567890abcdef12'));
});

test('readWorkOrderResultArtifactPage falls back to resultPreview when artifact message is missing', async () => {
  const store = new MemoryStore();
  const order = {
    workOrderId: 'wo_fb',
    roomId: 's_sm',
    targetHostIds: ['h1'],
    nodes: {
      h1: {
        hostId: 'h1',
        execSessionId: 's_missing',
        resultPreview: 'fallback preview content',
        resultArtifact: {
          kind: 'session_message',
          sessionId: 's_missing',
          messageId: 'm_missing',
          chars: 9999,
          truncated: true,
        },
      },
    },
  };
  const res = await readWorkOrderResultArtifactPage(store, order, { offset: 0, limit: 100 });
  assert.equal(res.ok, true);
  assert.equal(res.source, 'preview_fallback');
  assert.equal(res.content, 'fallback preview content');
  assert.equal(selectLatestResultArtifact(order).messageId, 'm_missing');
});

test('failed nodes and appends do not resurrect receiptMessageId content or retain stale artifacts', async () => {
  const store = new MemoryStore();
  await store.createSession({ sessionId: 's_fail_exec', hostId: 'h1', memberId: 'owner', title: 'Exec' });
  await store.appendMessage('s_fail_exec', {
    messageId: 'm_partial',
    createdAt: '2026-12-27T03:00:00.000Z',
    role: 'assistant',
    content: 'PARTIAL_UNTRUSTED_OUTPUT_SHOULD_NOT_LOAD',
  });
  const failedOrder = {
    workOrderId: 'wo_failed',
    roomId: 's_sm',
    targetHostIds: ['h1'],
    nodes: {
      h1: {
        hostId: 'h1',
        status: 'failed',
        execSessionId: 's_fail_exec',
        receiptMessageId: 'm_partial',
        resultPreview: '',
        error: 'Execution timed out cleanly',
      },
    },
    appends: [{
      appendId: 'ap_fail',
      hostId: 'h1',
      status: 'failed',
      execSessionId: 's_fail_exec',
      receiptMessageId: 'm_partial',
      resultPreview: '',
      error: 'Append failed explicitly',
    }],
  };
  assert.equal(selectLatestResultArtifact(failedOrder), null);
  const resolved = await resolveWorkOrderDeliveryText(store, failedOrder, {
    maxChars: 12000,
    fallbackText: 'Append failed explicitly',
  });
  assert.equal(resolved.loadedFromArtifact, false);
  assert.equal(resolved.text, 'Append failed explicitly');
  assert.equal(compactWorkOrderForStatus(failedOrder).latestResultArtifact, undefined);
});

test('multi-node work orders combine all nodes outputs and reject unbound artifact sessionId', async () => {
  const store = new MemoryStore();
  await store.createSession({ sessionId: 's_node_1', hostId: 'h1', memberId: 'owner', title: 'N1' });
  await store.createSession({ sessionId: 's_node_2', hostId: 'h2', memberId: 'owner', title: 'N2' });
  await store.createSession({ sessionId: 's_unrelated_secret', hostId: 'h3', memberId: 'owner', title: 'Secret' });
  await store.appendMessage('s_node_1', {
    messageId: 'm_n1', createdAt: '2026-12-27T04:00:00.000Z', role: 'assistant',
    content: `${'Node 1 log.\n'.repeat(100)}NODE_1_TAIL_OK`,
  });
  await store.appendMessage('s_node_2', {
    messageId: 'm_n2', createdAt: '2026-12-27T04:00:01.000Z', role: 'assistant',
    content: `${'Node 2 log.\n'.repeat(100)}NODE_2_TAIL_COMMIT_fedcba9876543210`,
  });
  await store.appendMessage('s_unrelated_secret', {
    messageId: 'm_secret', createdAt: '2026-12-27T04:00:02.000Z', role: 'assistant',
    content: 'SECRET_CROSS_SESSION_DATA',
  });

  const multiOrder = {
    workOrderId: 'wo_multi',
    roomId: 's_sm',
    targetHostIds: ['h1', 'h2'],
    nodes: {
      h1: {
        hostId: 'h1', status: 'completed', execSessionId: 's_node_1', resultPreview: 'n1 preview',
        resultArtifact: buildResultArtifactRef({ sessionId: 's_node_1', messageId: 'm_n1', content: `${'Node 1 log.\n'.repeat(100)}NODE_1_TAIL_OK` }),
      },
      h2: {
        hostId: 'h2', status: 'completed', execSessionId: 's_node_2', resultPreview: 'n2 preview',
        resultArtifact: buildResultArtifactRef({ sessionId: 's_node_2', messageId: 'm_n2', content: `${'Node 2 log.\n'.repeat(100)}NODE_2_TAIL_COMMIT_fedcba9876543210` }),
      },
    },
  };

  const resolved = await resolveWorkOrderDeliveryText(store, multiOrder, { maxChars: 12000 });
  assert.equal(resolved.loadedFromArtifact, true);
  assert.ok(resolved.text.includes('NODE_1_TAIL_OK'));
  assert.ok(resolved.text.includes('NODE_2_TAIL_COMMIT_fedcba9876543210'));

  // Forged/corrupted artifact pointing outside bound execSessionIds must never be read
  const tamperedOrder = {
    workOrderId: 'wo_tampered',
    roomId: 's_sm',
    targetHostIds: ['h1'],
    nodes: {
      h1: {
        hostId: 'h1', status: 'completed', execSessionId: 's_node_1', resultPreview: 'safe preview',
        resultArtifact: {
          kind: 'session_message',
          sessionId: 's_unrelated_secret',
          messageId: 'm_secret',
          chars: 25,
          truncated: true,
        },
      },
    },
  };
  const page = await readWorkOrderResultArtifactPage(store, tamperedOrder, { offset: 0, limit: 100 });
  assert.equal(page.ok, true);
  assert.equal(page.source, 'preview_fallback');
  assert.equal(page.content, 'safe preview');

  // Empty bound execSessionIds must fail closed (never read arbitrary session)
  const unboundOrder = {
    workOrderId: 'wo_unbound',
    roomId: 's_sm',
    nodes: {},
    resultPreview: 'unbound fallback',
    resultArtifact: {
      kind: 'session_message',
      sessionId: 's_unrelated_secret',
      messageId: 'm_secret',
      chars: 25,
      truncated: true,
    },
  };
  const unboundPage = await readWorkOrderResultArtifactPage(store, unboundOrder, { offset: 0, limit: 100 });
  assert.equal(unboundPage.ok, true);
  assert.equal(unboundPage.source, 'preview_fallback');
  assert.equal(unboundPage.content, 'unbound fallback');

  // Failed modern append (with execSessionId set) must NOT fall back to prior completed turn's node artifact
  const failedReworkOrder = {
    workOrderId: 'wo_rework_fail',
    roomId: 's_sm',
    targetHostIds: ['h1'],
    nodes: {
      h1: {
        hostId: 'h1',
        status: 'completed',
        execSessionId: 's_node_1',
        resultPreview: 'turn 1 completed preview',
        resultArtifact: buildResultArtifactRef({
          sessionId: 's_node_1',
          messageId: 'm_n1',
          content: `${'Node 1 log.\n'.repeat(100)}NODE_1_TAIL_OK`,
        }),
      },
    },
    appends: [{
      appendId: 'ap_rework_1',
      hostId: 'h1',
      status: 'failed',
      execSessionId: 's_node_1',
      resultPreview: '',
      error: 'Rework build failed explicitly',
    }],
  };
  assert.equal(selectLatestResultArtifact(failedReworkOrder), null);
  const failedReworkResolved = await resolveWorkOrderDeliveryText(store, failedReworkOrder, {
    maxChars: 12000,
    fallbackText: 'Rework build failed explicitly',
  });
  assert.equal(failedReworkResolved.loadedFromArtifact, false);
  assert.equal(failedReworkResolved.text, 'Rework build failed explicitly');
  const failedReworkPage = await readWorkOrderResultArtifactPage(store, failedReworkOrder, { offset: 0, limit: 200 });
  assert.equal(failedReworkPage.ok, true);
  assert.equal(failedReworkPage.source, 'preview_fallback');
  assert.equal(failedReworkPage.content, 'Rework build failed explicitly');
});
