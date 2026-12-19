'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { MemoryStore, resetStoreForTest, fitWorkOrderRecordToBudget } = require('../src/lib/store');
const { signSessionToken, buildSessionCookie } = require('../src/lib/auth');
const { handleCreateSession } = require('../src/functions/sessions');
const {
  dispatchAutomaticWorkOrder,
  handleCreateWorkOrder,
  handleGetWorkOrder,
  handleAppendWorkOrder,
} = require('../src/functions/workOrders');
const {
  MAX_WORK_ORDER_PROMPT_CHARS,
  MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS,
  MAX_WORK_ORDER_APPEND_CHARS,
  MAX_ACCEPTANCE_CRITERIA,
  MAX_ACCEPTANCE_CRITERION_CHARS,
  computeDispatchKey,
  findDuplicateWorkOrder,
  pendingAppendEvidence,
} = require('../src/lib/workOrders');
const superMaster = require('../src/lib/superMaster');
const { buildVerificationPacket } = require('../src/lib/superMasterVerifier');
const { recordLeadTriage, LEAD_TRIAGE } = require('../src/lib/leadTriage');
const { HOST_RESTART_CONTINUATION, tryDeterministicHostRestartRecovery } = require('../src/lib/hostRestartRecovery');
const { reserveWorkOrderContinuation } = require('../src/lib/workOrderContinuation');

function makeReq({ method = 'POST', headers = {}, params = {}, query = {}, body = undefined } = {}) {
  const map = new Map();
  for (const [k, v] of Object.entries(headers)) map.set(k.toLowerCase(), v);
  const queryMap = new Map(Object.entries(query));
  return {
    method,
    headers: { get: (k) => map.get(String(k).toLowerCase()) || null },
    params,
    query: { get: (k) => (queryMap.has(k) ? String(queryMap.get(k)) : null) },
    json: async () => body,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  };
}

async function setupApiFixture(t) {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-work-order-limits-secret-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'node-ok': 'tok-ok',
    'sm-host': 'tok-sm',
  });
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;

  const store = new MemoryStore();
  await store.upsertHost({
    hostId: 'node-ok',
    displayName: 'Worker Node',
    adapterType: 'dsh',
    machine: 'HOME-PC',
    models: ['gpt-5.4'],
    workspaceTree: [
      {
        workspaceId: 'ws_ok',
        title: 'web-agent-hub',
        path: 'C:\\Users\\example-owner\\web-agent-hub',
        git: {
          repo: 'example-owner/web-agent-hub',
          branch: 'main',
          commit: '1111222233334444555566667777888899990000',
          dirty: false,
        },
      },
    ],
  });
  await store.upsertHost({
    hostId: 'sm-host',
    displayName: 'Super Master Host',
    adapterType: 'dsh',
    machine: 'SM-PC',
    models: ['gpt-5.4'],
    workspaceTree: [],
  });
  await store.saveAgentNode({
    agentId: 'node-ok',
    displayName: 'Worker Node',
    adapterType: 'dsh',
    allowedMembers: ['owner'],
    tokenHash: 'h1',
  });
  await store.saveAgentNode({
    agentId: 'sm-host',
    displayName: 'Super Master Host',
    adapterType: 'dsh',
    allowedMembers: ['owner'],
    tokenHash: 'h2',
  });
  resetStoreForTest(store);

  t.after(() => {
    resetStoreForTest(null);
    for (const key of Object.keys(process.env)) {
      if (!(key in prevEnv)) delete process.env[key];
    }
    Object.assign(process.env, prevEnv);
  });

  const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
  const roomRes = await handleCreateSession(makeReq({
    headers: { cookie: ownerCookie },
    body: {
      kind: 'room',
      title: 'Limits Room',
      participants: ['node-ok'],
      leadHostId: 'node-ok',
      projectRepo: { repo: 'example-owner/web-agent-hub', ref: 'main' },
    },
  }));
  assert.equal(roomRes.status, 201);
  return { store, ownerCookie, roomId: roomRes.jsonBody.session.sessionId };
}

test('shared work-order limit constants match across workOrders and superMaster exports', () => {
  assert.equal(MAX_WORK_ORDER_PROMPT_CHARS, 32000);
  assert.equal(MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS, 64000);
  assert.equal(MAX_WORK_ORDER_APPEND_CHARS, 32000);
  assert.equal(MAX_ACCEPTANCE_CRITERIA, 20);
  assert.equal(MAX_ACCEPTANCE_CRITERION_CHARS, 1000);

  assert.equal(superMaster.MAX_WORK_ORDER_PROMPT_CHARS, MAX_WORK_ORDER_PROMPT_CHARS);
  assert.equal(superMaster.MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS, MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS);
  assert.equal(superMaster.MAX_WORK_ORDER_APPEND_CHARS, MAX_WORK_ORDER_APPEND_CHARS);
  assert.equal(superMaster.MAX_ACCEPTANCE_CRITERIA, MAX_ACCEPTANCE_CRITERIA);
  assert.equal(superMaster.MAX_ACCEPTANCE_CRITERION_CHARS, MAX_ACCEPTANCE_CRITERION_CHARS);
});

test('createWorkOrder and appendWorkOrder preserve >6000-char payloads and >240-char / >10 criteria up to exact ceilings', async (t) => {
  const { store, ownerCookie, roomId } = await setupApiFixture(t);

  // 1. >6000-char prompt + 15 x 400-char criteria
  const tailSentinel = 'TAIL_PROMPT_SENTINEL_12000';
  const prompt12k = `${'P'.repeat(12000 - tailSentinel.length)}${tailSentinel}`;
  const criteria15 = Array.from({ length: 15 }, (_, i) => `Criterion-${i + 1}-${'C'.repeat(380)}-END${i + 1}`);
  const created = await handleCreateWorkOrder(makeReq({
    headers: { cookie: ownerCookie },
    params: { sessionId: roomId },
    body: {
      targetHostId: 'node-ok',
      title: 'Preservation Test',
      prompt: prompt12k,
      acceptanceCriteria: criteria15,
    },
  }));
  assert.equal(created.status, 201, JSON.stringify(created.jsonBody));
  const wo = created.jsonBody.workOrder;
  assert.equal(wo.prompt, prompt12k);
  assert.ok(wo.prompt.endsWith(tailSentinel));
  assert.deepEqual(wo.acceptanceCriteria, criteria15);

  // Verify dispatched turn envelope preserves full prompt & all 15 criteria without truncation
  const pendingTurns = await store.listPendingTurns('node-ok');
  const mainTurn = pendingTurns.find((item) => item.envelope?.payload?.workOrderId === wo.workOrderId);
  assert.ok(mainTurn, 'main work-order turn must be durably enqueued');
  assert.ok(mainTurn.envelope.payload.prompt.includes(prompt12k));
  assert.ok(mainTurn.envelope.payload.prompt.includes(criteria15[14]));

  // 2. >6000-char append content (12,000 chars) + exact 32,000-char append ceiling
  const appendTail = 'APPEND_TAIL_SENTINEL_12000';
  const append12k = `${'A'.repeat(12000 - appendTail.length)}${appendTail}`;
  const appended = await handleAppendWorkOrder(makeReq({
    headers: { cookie: ownerCookie },
    params: { sessionId: roomId, workOrderId: wo.workOrderId },
    body: { content: append12k },
  }));
  assert.ok([200, 201, 202].includes(appended.status), JSON.stringify(appended.jsonBody));
  assert.equal(appended.jsonBody.append.content, append12k);
  const storedAfterAppend = await store.getWorkOrder(roomId, wo.workOrderId);
  assert.equal(storedAfterAppend.appends[0].content, append12k);

  const pendingAfterAppend = await store.listPendingTurns('node-ok');
  const appendTurn = pendingAfterAppend.find((item) => item.envelope?.payload?.workOrderAppendId === appended.jsonBody.append.appendId);
  assert.ok(appendTurn, 'append turn must be durably enqueued');
  assert.ok(appendTurn.envelope.payload.prompt.includes(append12k));

  // Verify get_task_status (GET /work-orders/:id) -> verifier objective / pendingAppendEvidence end-to-end fidelity
  const fetchedStatus = await handleGetWorkOrder(makeReq({
    method: 'GET',
    headers: { cookie: ownerCookie },
    params: { sessionId: roomId, workOrderId: wo.workOrderId },
  }));
  assert.equal(fetchedStatus.status, 200);
  assert.equal(fetchedStatus.jsonBody.workOrder.prompt, prompt12k);
  assert.deepEqual(fetchedStatus.jsonBody.workOrder.acceptanceCriteria, criteria15);
  assert.equal(fetchedStatus.jsonBody.workOrder.appends[0].content, append12k);

  const endToEndPacket = buildVerificationPacket({
    workOrder: {
      ...fetchedStatus.jsonBody.workOrder,
      status: 'completed',
      appends: fetchedStatus.jsonBody.workOrder.appends.map((item) => ({ ...item, status: 'completed', resultPreview: 'Applied.' })),
    },
  });
  assert.equal(endToEndPacket.objective, prompt12k);
  assert.deepEqual(endToEndPacket.acceptanceCriteria, criteria15);
  assert.equal(endToEndPacket.appendEvidence[0].requirement, append12k);

  // 3. Exact ceilings: 32,000-char prompt, 20 x 1,000-char criteria (with duplicates ignored), 32,000-char append
  const exactPromptTail = 'EXACT_32K_END';
  const exactPrompt = `${'X'.repeat(MAX_WORK_ORDER_PROMPT_CHARS - exactPromptTail.length)}${exactPromptTail}`;
  const exactCriteria = Array.from({ length: MAX_ACCEPTANCE_CRITERIA }, (_, i) => {
    const prefix = i === 0 ? '2026 release: ' : `DoD#${i + 1}:`;
    return `${prefix}${'Z'.repeat(MAX_ACCEPTANCE_CRITERION_CHARS - prefix.length)}`;
  });
  const atCeiling = await handleCreateWorkOrder(makeReq({
    headers: { cookie: ownerCookie },
    params: { sessionId: roomId },
    body: {
      targetHostId: 'node-ok',
      title: 'Exact Ceiling Test',
      prompt: exactPrompt,
      // Include a blank item and a duplicate to confirm dedup consistency with normalizeAcceptanceCriteria.
      acceptanceCriteria: [`1. ${exactCriteria[0]}`, ...exactCriteria, ''],
    },
  }));
  assert.equal(atCeiling.status, 201, JSON.stringify(atCeiling.jsonBody));
  assert.equal(atCeiling.jsonBody.workOrder.prompt.length, MAX_WORK_ORDER_PROMPT_CHARS);
  assert.deepEqual(atCeiling.jsonBody.workOrder.acceptanceCriteria, exactCriteria);
  const exactTurn = (await store.listPendingTurns('node-ok'))
    .find((item) => item.envelope.payload.workOrderId === atCeiling.jsonBody.workOrder.workOrderId);
  assert.ok(exactTurn.envelope.payload.prompt.includes(exactPrompt));
  assert.ok(exactCriteria.every((criterion) => exactTurn.envelope.payload.prompt.includes(criterion)));

  const exactAppend = 'Y'.repeat(MAX_WORK_ORDER_APPEND_CHARS);
  const appendAtCeiling = await handleAppendWorkOrder(makeReq({
    headers: { cookie: ownerCookie },
    params: { sessionId: roomId, workOrderId: atCeiling.jsonBody.workOrder.workOrderId },
    body: { content: exactAppend },
  }));
  assert.ok([200, 201, 202].includes(appendAtCeiling.status), JSON.stringify(appendAtCeiling.jsonBody));
  assert.equal(appendAtCeiling.jsonBody.append.content, exactAppend);
  const exactAppendTurn = (await store.listPendingTurns('node-ok'))
    .find((item) => item.envelope.payload.workOrderAppendId === appendAtCeiling.jsonBody.append.appendId);
  assert.ok(exactAppendTurn.envelope.payload.prompt.includes(exactAppend));
});

test('createWorkOrder and appendWorkOrder explicitly reject oversize inputs with structured 400 and never silently slice', async (t) => {
  const { store, ownerCookie, roomId } = await setupApiFixture(t);

  // 1. Prompt > 32,000 chars -> 400 PROMPT_TOO_LONG
  const overPrompt = await handleCreateWorkOrder(makeReq({
    headers: { cookie: ownerCookie },
    params: { sessionId: roomId },
    body: {
      targetHostId: 'node-ok',
      prompt: 'P'.repeat(MAX_WORK_ORDER_PROMPT_CHARS + 1),
    },
  }));
  assert.equal(overPrompt.status, 400);
  assert.equal(overPrompt.jsonBody.code, 'PROMPT_TOO_LONG');
  assert.equal(overPrompt.jsonBody.field, 'prompt');
  assert.equal(overPrompt.jsonBody.actualLength, MAX_WORK_ORDER_PROMPT_CHARS + 1);
  assert.equal(overPrompt.jsonBody.maxLength, MAX_WORK_ORDER_PROMPT_CHARS);
  assert.equal((await store.listWorkOrders(roomId, 20)).length, 0);

  // 2. acceptanceCriteria > 20 unique items -> 400 TOO_MANY_ACCEPTANCE_CRITERIA
  const tooManyCriteria = await handleCreateWorkOrder(makeReq({
    headers: { cookie: ownerCookie },
    params: { sessionId: roomId },
    body: {
      targetHostId: 'node-ok',
      prompt: 'Valid prompt',
      acceptanceCriteria: Array.from({ length: MAX_ACCEPTANCE_CRITERIA + 1 }, (_, i) => `Item ${i + 1}`),
    },
  }));
  assert.equal(tooManyCriteria.status, 400);
  assert.equal(tooManyCriteria.jsonBody.code, 'TOO_MANY_ACCEPTANCE_CRITERIA');
  assert.equal(tooManyCriteria.jsonBody.field, 'acceptanceCriteria');
  assert.equal(tooManyCriteria.jsonBody.actualCount, MAX_ACCEPTANCE_CRITERIA + 1);
  assert.equal(tooManyCriteria.jsonBody.maxCount, MAX_ACCEPTANCE_CRITERIA);
  assert.equal((await store.listWorkOrders(roomId, 20)).length, 0);

  // 3. acceptanceCriteria item > 1,000 chars -> 400 ACCEPTANCE_CRITERION_TOO_LONG with exact index
  const longCriterion = `2026 ${'L'.repeat(MAX_ACCEPTANCE_CRITERION_CHARS - 4)}`;
  const tooLongCriterion = await handleCreateWorkOrder(makeReq({
    headers: { cookie: ownerCookie },
    params: { sessionId: roomId },
    body: {
      targetHostId: 'node-ok',
      prompt: 'Valid prompt',
      acceptanceCriteria: ['Short 1', 'Short 2', longCriterion],
    },
  }));
  assert.equal(tooLongCriterion.status, 400);
  assert.equal(tooLongCriterion.jsonBody.code, 'ACCEPTANCE_CRITERION_TOO_LONG');
  assert.equal(tooLongCriterion.jsonBody.field, 'acceptanceCriteria');
  assert.equal(tooLongCriterion.jsonBody.index, 2);
  assert.equal(tooLongCriterion.jsonBody.actualLength, longCriterion.length);
  assert.equal(tooLongCriterion.jsonBody.maxLength, MAX_ACCEPTANCE_CRITERION_CHARS);
  assert.equal((await store.listWorkOrders(roomId, 20)).length, 0);

  // 4. automaticActor allows > 32,000 up to 64,000, and rejects 64,001 with structured 400
  const roomSession = await store.getSession(roomId);
  const autoMember = { memberId: 'owner', role: 'owner', displayName: 'Owner' };
  const autoOver = await dispatchAutomaticWorkOrder({
    store,
    ownerSession: roomSession,
    member: autoMember,
    body: {
      targetHostId: 'node-ok',
      prompt: 'C'.repeat(MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS + 1),
    },
  });
  assert.equal(autoOver.status, 400);
  assert.equal(autoOver.jsonBody.code, 'PROMPT_TOO_LONG');
  assert.equal(autoOver.jsonBody.field, 'prompt');
  assert.equal(autoOver.jsonBody.actualLength, MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS + 1);
  assert.equal(autoOver.jsonBody.maxLength, MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS);

  const autoTail = 'AUTO_64K_TAIL';
  const autoPrompt = `${'C'.repeat(MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS - autoTail.length)}${autoTail}`;
  const autoOk = await dispatchAutomaticWorkOrder({
    store,
    ownerSession: roomSession,
    member: autoMember,
    body: {
      targetHostId: 'node-ok',
      prompt: autoPrompt,
      acceptanceCriteria: ['Preserve full 64K continuation prompt'],
    },
  });
  assert.equal(autoOk.status, 201, JSON.stringify(autoOk.jsonBody));
  assert.equal(autoOk.jsonBody.workOrder.prompt, autoPrompt);
  const autoTurn = (await store.listPendingTurns('node-ok'))
    .find((item) => item.envelope.payload.workOrderId === autoOk.jsonBody.workOrder.workOrderId);
  assert.ok(autoTurn.envelope.payload.prompt.includes(autoPrompt));

  // 5. appendWorkOrder > 32,000 chars -> 400 CONTENT_TOO_LONG, appends remain untouched
  const woId = autoOk.jsonBody.workOrder.workOrderId;
  const overAppend = await handleAppendWorkOrder(makeReq({
    headers: { cookie: ownerCookie },
    params: { sessionId: roomId, workOrderId: woId },
    body: { content: 'A'.repeat(MAX_WORK_ORDER_APPEND_CHARS + 1) },
  }));
  assert.equal(overAppend.status, 400);
  assert.equal(overAppend.jsonBody.code, 'CONTENT_TOO_LONG');
  assert.equal(overAppend.jsonBody.field, 'content');
  assert.equal(overAppend.jsonBody.actualLength, MAX_WORK_ORDER_APPEND_CHARS + 1);
  assert.equal(overAppend.jsonBody.maxLength, MAX_WORK_ORDER_APPEND_CHARS);
  const stored = await store.getWorkOrder(roomId, woId);
  assert.equal((stored.appends || []).length, 0);
});

test('implicit dispatch identity includes the full normalized DoD; explicit replay still wins', async (t) => {
  const { ownerCookie, roomId } = await setupApiFixture(t);
  const dispatch = (body) => handleCreateWorkOrder(makeReq({
    headers: { cookie: ownerCookie },
    params: { sessionId: roomId },
    body: { targetHostId: 'node-ok', ...body },
  }));
  const gate = await dispatch({ prompt: 'Complete prerequisite.' });
  assert.equal(gate.status, 201);
  const original = Array.from({ length: 20 }, (_, i) => `Requirement ${i + 1}`);
  const changed = [...original.slice(0, -1), 'Changed twentieth requirement'];
  for (const [mode, dependsOn] of [['room', []], ['queued', [gate.jsonBody.workOrder.workOrderId]]]) {
    await t.test(mode, async () => {
      const request = { prompt: `Same ${mode} objective.`, dependsOn };
      const first = await dispatch({ ...request, acceptanceCriteria: original });
      assert.equal(first.status, 201, JSON.stringify(first.jsonBody).slice(0, 400));
      if (mode === 'queued') assert.equal(first.jsonBody.workOrder.status, 'queued_blocked');
      const replay = await dispatch({ ...request, acceptanceCriteria: [`- ${original[0]}`, ...original] });
      assert.equal(replay.jsonBody.workOrder?.workOrderId, first.jsonBody.workOrder.workOrderId);
      const different = await dispatch({ ...request, acceptanceCriteria: changed });
      assert.equal(different.status, first.status, JSON.stringify(different.jsonBody).slice(0, 400));
      assert.notEqual(different.jsonBody.workOrder?.workOrderId, first.jsonBody.workOrder.workOrderId);
      assert.deepEqual(different.jsonBody.workOrder.acceptanceCriteria, changed);
    });
  }
  const explicit = { prompt: 'Same explicit objective.', idempotencyKey: 'explicit-dod-replay' };
  const first = await dispatch({ ...explicit, acceptanceCriteria: original });
  assert.equal(first.status, 201);
  const replay = await dispatch({ ...explicit, acceptanceCriteria: changed });
  assert.equal(replay.jsonBody.workOrder?.workOrderId, first.jsonBody.workOrder.workOrderId);
  assert.deepEqual(replay.jsonBody.workOrder.acceptanceCriteria, original);
});

test('legacy inferred keys replay only when the stored criteria match', () => {
  for (const projectRepo of ['', 'example/repo']) {
    const identity = { roomId: 'room', projectRepo, prompt: 'Same objective' };
    const legacy = { dispatchKey: computeDispatchKey(identity).key, status: 'running', acceptanceCriteria: ['Keep original DoD'] };
    assert.equal(findDuplicateWorkOrder([legacy], computeDispatchKey({
      ...identity, acceptanceCriteria: ['Keep original DoD'],
    })), legacy);
    assert.equal(findDuplicateWorkOrder([legacy], computeDispatchKey({
      ...identity, acceptanceCriteria: ['New DoD'],
    })), null);
    assert.equal(findDuplicateWorkOrder([legacy], computeDispatchKey(identity)), null);
  }
});

test('readWorkOrderContinuation parses continuationOf marker past char 6000', () => {
  const promptWithLateMarker = `${'K'.repeat(9000)}\ncontinuationOf: sm_room/wo_origin\nComplete the remaining work.`;
  assert.deepEqual(
    superMaster.readWorkOrderContinuation({}, promptWithLateMarker),
    { roomId: 'sm_room', workOrderId: 'wo_origin' },
  );
});

test('fitWorkOrderRecordToBudget preserves instructions, receipt evidence, and handoverSnapshot while trimming role previews', () => {
  const prompt = `${'P'.repeat(31980)}AUTHORITATIVE_END`;
  const criteria = Array.from({ length: 20 }, (_, i) => `C${i}:${'D'.repeat(990)}`);
  const append1 = `${'A'.repeat(25000)}APPEND_1_END`;
  const append2 = `${'B'.repeat(25000)}APPEND_2_END`;
  const handoverSnapshot = {
    schemaVersion: 1,
    revision: 2,
    branch: 'feat/lossless',
    remoteHeadSha: 'a'.repeat(40),
    summary: 'Atomic handover state',
    updatedAt: '2026-12-16T00:00:00.000Z',
  };
  const bulkyRecord = {
    workOrderId: 'wo_lossless',
    roomId: 'room_1',
    prompt,
    acceptanceCriteria: criteria,
    handoverSnapshot,
    resultPreview: 'T'.repeat(80000),
    configSnapshot: {
      nodes: {
        worker: { rolePrompt: 'R'.repeat(80000) },
      },
    },
    nodes: {
      worker: {
        hostId: 'worker',
        resultPreview: 'N'.repeat(160000),
        latestAppendPreview: 'L'.repeat(50000),
      },
    },
    appends: [
      { appendId: 'app_1', content: append1, resultPreview: 'Q'.repeat(40000) },
      { appendId: 'app_2', content: append2, resultPreview: 'W'.repeat(40000) },
    ],
  };

  for (const fitted of [
    fitWorkOrderRecordToBudget(bulkyRecord),
    fitWorkOrderRecordToBudget(bulkyRecord, 10000),
  ]) {
    assert.equal(fitted.prompt, prompt);
    assert.deepEqual(fitted.acceptanceCriteria, criteria);
    assert.equal(fitted.appends[0].content, append1);
    assert.equal(fitted.appends[1].content, append2);
    assert.deepEqual(fitted.handoverSnapshot, handoverSnapshot);
    assert.equal(fitted.resultPreview, bulkyRecord.resultPreview);
    assert.deepEqual(fitted.nodes, bulkyRecord.nodes);
    assert.deepEqual(fitted.appends, bulkyRecord.appends);
    assert.ok(fitted.configSnapshot.nodes.worker.rolePrompt.length < 2000, 'bulky rolePrompt must still be trimmed');
  }
});

test('superMasterVerifier and pendingAppendEvidence preserve >6000-char objective, >1000-char append requirement, and 20x1000 acceptanceCriteria', () => {
  const promptTail = 'VERIFIER_OBJECTIVE_TAIL_25K';
  const longPrompt = `${'O'.repeat(25000 - promptTail.length)}${promptTail}`;
  const appendTail = 'APPEND_REQ_TAIL_12K';
  const longAppend = `${'R'.repeat(12000 - appendTail.length)}${appendTail}`;
  const criteria15 = Array.from({ length: 15 }, (_, i) => `Criteria-${i + 1}-${'K'.repeat(500)}`);

  const order = {
    workOrderId: 'wo_verify_fidelity',
    roomId: 'sm_1',
    title: 'Verifier Fidelity',
    prompt: longPrompt,
    acceptanceCriteria: criteria15,
    status: 'completed',
    targetHostIds: ['worker'],
    configSnapshot: { projectRepo: { repo: 'example/repo' }, executionMode: 'autopilot' },
    nodes: { worker: { hostId: 'worker', status: 'completed', resultPreview: 'Done commit deadbeef.' } },
    appends: [
      {
        appendId: 'app_1',
        status: 'completed',
        content: longAppend,
        resultPreview: 'Applied append cleanly.',
      },
    ],
  };

  const evidence = pendingAppendEvidence(order);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].requirement, longAppend);
  assert.ok(evidence[0].requirement.endsWith(appendTail));

  const packet = buildVerificationPacket({ workOrder: order });
  assert.equal(packet.objective, longPrompt);
  assert.ok(packet.objective.endsWith(promptTail));
  assert.deepEqual(packet.acceptanceCriteria, criteria15);
  assert.equal(packet.appendEvidence[0].requirement, longAppend);
});

test('hostRestartRecovery distinguishes successful reassignment, budget overflow and dispatch rejection', async () => {
  const runCase = async (promptChars, reject = false) => {
    const store = new MemoryStore();
    const t0 = Date.parse('2026-12-16T00:00:00.000Z');
    const parent = await store.createSession({
      sessionId: 'sm_parent',
      hostId: 'host-sm',
      memberId: 'owner',
      isSuperMaster: true,
      agentType: 'copilot-cli',
    });
    const execSession = await store.createSession({
      sessionId: 'exec_1',
      hostId: 'host-a',
      memberId: 'owner',
      agentType: 'copilot-cli',
      workOrderId: 'wo_hr',
      workOrderRoomId: parent.sessionId,
    });
    const tailMarker = 'HOST_RESTART_TAIL_MARKER';
    const order = await store.createWorkOrder(parent.sessionId, {
      workOrderId: 'wo_hr',
      title: 'Host restart large prompt',
      prompt: `${'H'.repeat(promptChars - tailMarker.length)}${tailMarker}`,
      status: 'failed',
      taskType: 'implementation',
      dispatchedBySuperMasterSessionId: parent.sessionId,
      acceptanceCriteria: ['Complete all checks'],
      targetHostIds: ['host-a'],
      configSnapshot: {
        executionMode: 'autopilot',
        taskType: 'implementation',
        projectRepo: { repo: 'cloga/web-agent-hub' },
        nodes: {
          'host-a': { hostId: 'host-a', workspaceId: 'ws-a', workspacePath: 'C:/repo' },
        },
      },
      nodes: {
        'host-a': {
          hostId: 'host-a',
          status: 'failed',
          execSessionId: execSession.sessionId,
          error: 'host restarted',
          interruptionKind: 'host_restart',
        },
      },
    });
    const { workOrder: triaged } = await recordLeadTriage(store, order, {
      failureKey: 'exec:host-restart:large',
      reason: '宿主机重启中断',
      hostRestartInterrupted: true,
      now: new Date(t0).toISOString(),
    });
    assert.equal(triaged.triageState, LEAD_TRIAGE);

    let capturedPrompt = '';
    const outcome = await tryDeterministicHostRestartRecovery({
      store,
      order: triaged,
      nowMs: t0 + 120_000,
      graceMs: 45_000,
      authorizeRunner: async () => true,
      inspectOriginalTarget: async () => ({ online: false, resumable: false }),
      listReassignCandidates: async () => ([
        {
          hostId: 'host-b',
          online: true,
          matchedWorkspaceCanCreatePr: true,
          matchedWorkspaceCanGitPush: true,
        },
      ]),
      reassignOrder: async (payload) => {
        capturedPrompt = payload.prompt;
        if (reject) return { status: 409, jsonBody: { code: 'WORK_ORDER_DISPATCH_IN_PROGRESS' } };
        await reserveWorkOrderContinuation(
          store,
          payload.source,
          `${HOST_RESTART_CONTINUATION}:${payload.dispatchKey}`,
          { roomId: parent.sessionId, workOrderId: 'wo_hr_replacement' },
        );
        const replacement = await store.createWorkOrder(parent.sessionId, {
          workOrderId: 'wo_hr_replacement',
          title: 'Replacement',
          prompt: payload.prompt,
          status: 'running',
          targetHostIds: ['host-b'],
        });
        return { ok: true, replacement };
      },
    });
    return { outcome, capturedPrompt, tailMarker };
  };

  // 30,000-char prompt (> old 24,000 cap, <= 64,000 new cap) must reassign without truncation.
  const okRun = await runCase(30000);
  assert.ok(okRun.capturedPrompt.length > 30000, 'reassign prompt > 24000 chars should be dispatched');
  assert.ok(okRun.capturedPrompt.includes(okRun.tailMarker));

  // > 64,000-char prompt must decline reassignment rather than silently truncating.
  const overRun = await runCase(MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS + 100);
  assert.equal(overRun.capturedPrompt, '');
  assert.equal(overRun.outcome.handled, false);
  assert.equal(overRun.outcome.boundary, 'continuation_prompt_too_long');

  const rejected = await runCase(30000, true);
  assert.ok(rejected.capturedPrompt);
  assert.equal(rejected.outcome.boundary, 'alternate_dispatch_unconfirmed');
  assert.match(rejected.outcome.reason, /WORK_ORDER_DISPATCH_IN_PROGRESS/);
});
