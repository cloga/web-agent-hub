'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  DEFAULT_INGRESS_QUEUE,
  DEFAULT_REPLAY_WINDOW_MS,
  DURABLE_EVENT_TYPES,
  buildEventIdempotencyKey,
  buildWorkOrderInstanceId,
  createAzureStorageQueueSender,
  createSignedEventEnvelope,
  emitDurableWorkflowEvent,
  getDurableWorkflowConfig,
  normalizeDurableWorkflowMode,
  scheduleDurableWorkflowEvent,
  verifySignedEventEnvelope,
} = require('../src/lib/durableWorkflowBridge');

const TEST_SECRET = 'durable-bridge-test-secret-v1';

test('normalizeDurableWorkflowMode defaults to off and rejects unknown modes', () => {
  assert.equal(normalizeDurableWorkflowMode(undefined), 'off');
  assert.equal(normalizeDurableWorkflowMode(''), 'off');
  assert.equal(normalizeDurableWorkflowMode('SHADOW'), 'shadow');
  assert.equal(normalizeDurableWorkflowMode('canary'), 'canary');
  assert.equal(normalizeDurableWorkflowMode('on'), 'on');
  assert.equal(normalizeDurableWorkflowMode('invalid-mode'), 'off');
});

test('getDurableWorkflowConfig keeps HUB_DURABLE_WORKFLOW_MODE=off by default and never falls back to HUB_SESSION_SECRET', () => {
  const cfg = getDurableWorkflowConfig({ HUB_SESSION_SECRET: 'session-only-secret' });
  assert.equal(cfg.mode, 'off');
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.shadowMode, false);
  assert.equal(cfg.ingressQueueName, DEFAULT_INGRESS_QUEUE);
  assert.equal(cfg.bridgeSecret, '');
});

test('emitDurableWorkflowEvent is a zero-side-effect no-op when mode is off (default)', async () => {
  let called = 0;
  const result = await emitDurableWorkflowEvent({
    eventType: DURABLE_EVENT_TYPES.WORK_ORDER_CREATED,
    roomId: 'room-1',
    workOrderId: 'wo-1',
    env: {},
    queueSender: async () => {
      called += 1;
    },
  });

  assert.equal(called, 0);
  assert.deepEqual(result, {
    emitted: false,
    mode: 'off',
    skippedReason: 'mode_off',
  });
});

test('emitDurableWorkflowEvent and scheduleDurableWorkflowEvent exclude 1:1 direct chat', async () => {
  let called = 0;
  const env = {
    HUB_DURABLE_WORKFLOW_MODE: 'shadow',
    HUB_DURABLE_BRIDGE_SECRET: TEST_SECRET,
  };
  const emitRes = await emitDurableWorkflowEvent({
    eventType: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
    roomId: 'room-1',
    workOrderId: 'wo-1',
    sessionType: 'direct',
    env,
    queueSender: async () => {
      called += 1;
    },
  });
  const schedRes = scheduleDurableWorkflowEvent({
    eventType: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
    roomId: 'room-1',
    workOrderId: 'wo-1',
    sessionType: 'direct',
    env,
    queueSender: async () => {
      called += 1;
    },
  });

  assert.equal(called, 0);
  assert.equal(emitRes.emitted, false);
  assert.equal(emitRes.skippedReason, 'direct_chat_excluded');
  assert.equal(schedRes.scheduled, false);
  assert.equal(schedRes.skippedReason, 'direct_chat_excluded');
});

test('buildEventIdempotencyKey builds deterministic fencing keys for all 6 lifecycle event types', () => {
  const base = { roomId: 'roomA', workOrderId: 'order42' };
  assert.equal(buildWorkOrderInstanceId('roomA', 'order42'), 'wo:roomA:order42');

  assert.equal(
    buildEventIdempotencyKey(DURABLE_EVENT_TYPES.WORK_ORDER_CREATED, {
      ...base,
      payload: { generationKey: 'gen-1' },
    }),
    'wo:roomA:order42:created:gen-1',
  );
  assert.equal(
    buildEventIdempotencyKey(DURABLE_EVENT_TYPES.EXECUTION_RECEIPT, {
      ...base,
      payload: { generationKey: 'gen-1', turnId: 'turn-9', seq: 3 },
    }),
    'wo:roomA:order42:receipt:gen-1:turn-9:3',
  );
  assert.equal(
    buildEventIdempotencyKey(DURABLE_EVENT_TYPES.CRITIC_VERDICT, {
      ...base,
      payload: { verificationRunId: 'vr-7', reviewedHeadSha: 'abc1234' },
    }),
    'wo:roomA:order42:critic:vr-7:abc1234',
  );
  assert.equal(
    buildEventIdempotencyKey(DURABLE_EVENT_TYPES.HUMAN_DECISION, {
      ...base,
      payload: { decisionId: 'dec-2', approvedHeadSha: 'abc1234' },
    }),
    'wo:roomA:order42:decision:dec-2:abc1234',
  );
  assert.equal(
    buildEventIdempotencyKey(DURABLE_EVENT_TYPES.MERGE_RESULT, {
      ...base,
      payload: { mergeAttemptId: 'ma-1', headSha: 'abc1234', mergeCommitSha: 'def5678' },
    }),
    'wo:roomA:order42:merge:ma-1:abc1234:def5678',
  );
  assert.equal(
    buildEventIdempotencyKey(DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE, {
      ...base,
      payload: { stoppedAt: '2026-12-21T07:00:00.000Z' },
    }),
    'wo:roomA:order42:stop:2026-12-21T07:00:00.000Z',
  );
});

test('HMAC-SHA256 signing is deterministic across key order and rejects tampering or replay expiry', () => {
  const nowMs = Date.parse('2026-12-21T07:00:00.000Z');
  const envA = createSignedEventEnvelope({
    eventType: DURABLE_EVENT_TYPES.CRITIC_VERDICT,
    roomId: 'room-1',
    workOrderId: 'wo-99',
    mode: 'shadow',
    secret: TEST_SECRET,
    nowMs,
    payload: { verdict: 'PASS', riskTier: 'L2', verificationRunId: 'vr-1', reviewedHeadSha: 'sha111' },
  });
  const envB = createSignedEventEnvelope({
    eventType: DURABLE_EVENT_TYPES.CRITIC_VERDICT,
    roomId: 'room-1',
    workOrderId: 'wo-99',
    mode: 'shadow',
    secret: TEST_SECRET,
    nowMs,
    payload: { reviewedHeadSha: 'sha111', verificationRunId: 'vr-1', riskTier: 'L2', verdict: 'PASS' },
  });

  assert.equal(envA.signature, envB.signature);
  assert.deepEqual(verifySignedEventEnvelope(envA, { secret: TEST_SECRET, nowMs: nowMs + 60_000 }), {
    valid: true,
    reason: null,
  });

  // Tampered payload fails verification
  const tampered = { ...envA, payload: { ...envA.payload, riskTier: 'L1' } };
  assert.deepEqual(verifySignedEventEnvelope(tampered, { secret: TEST_SECRET, nowMs }), {
    valid: false,
    reason: 'signature_mismatch',
  });

  // Wrong secret fails verification
  assert.deepEqual(verifySignedEventEnvelope(envA, { secret: 'wrong-secret', nowMs }), {
    valid: false,
    reason: 'signature_mismatch',
  });

  // Expired replay window (> 5 min) fails verification
  assert.deepEqual(
    verifySignedEventEnvelope(envA, { secret: TEST_SECRET, nowMs: nowMs + DEFAULT_REPLAY_WINDOW_MS + 1 }),
    { valid: false, reason: 'replay_window_exceeded' },
  );
});

test('emitDurableWorkflowEvent enqueues signed envelope in shadow mode and fails open on sender error', async () => {
  const sent = [];
  const env = {
    HUB_DURABLE_WORKFLOW_MODE: 'shadow',
    HUB_DURABLE_BRIDGE_SECRET: TEST_SECRET,
    HUB_DURABLE_INGRESS_QUEUE: 'durable-wo-ingress',
  };
  const nowMs = Date.parse('2026-12-21T07:05:00.000Z');

  const okRes = await emitDurableWorkflowEvent({
    eventType: DURABLE_EVENT_TYPES.WORK_ORDER_CREATED,
    roomId: 'room-7',
    workOrderId: 'wo-77',
    payload: { generationKey: 'g1', repo: 'cloga/web-agent-hub' },
    env,
    nowMs,
    queueSender: async (item) => {
      sent.push(item);
    },
  });

  assert.equal(okRes.emitted, true);
  assert.equal(okRes.shadowMode, true);
  assert.equal(okRes.queueName, 'durable-wo-ingress');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].queueName, 'durable-wo-ingress');
  assert.equal(
    verifySignedEventEnvelope(sent[0].envelope, { secret: TEST_SECRET, nowMs }).valid,
    true,
  );

  // Fail-open when queue sender throws
  const warnings = [];
  const failRes = await emitDurableWorkflowEvent({
    eventType: DURABLE_EVENT_TYPES.MERGE_RESULT,
    roomId: 'room-7',
    workOrderId: 'wo-77',
    payload: { mergeAttemptId: 'm1', headSha: 'abc', mergeCommitSha: 'def' },
    env,
    nowMs,
    logger: { warn: (msg, meta) => warnings.push({ msg, meta }) },
    queueSender: async () => {
      throw new Error('simulated queue outage');
    },
  });

  assert.equal(failRes.emitted, false);
  assert.equal(failRes.skippedReason, 'enqueue_failed');
  assert.match(failRes.error, /simulated queue outage/);
  assert.equal(warnings.length, 1);
});

test('scheduleDurableWorkflowEvent dispatches asynchronously without blocking caller', async () => {
  const events = [];
  const scheduled = scheduleDurableWorkflowEvent({
    eventType: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
    roomId: 'room-async',
    workOrderId: 'wo-async',
    payload: { generationKey: 'g1', turnId: 't1', seq: 1 },
    env: {
      HUB_DURABLE_WORKFLOW_MODE: 'shadow',
      HUB_DURABLE_BRIDGE_SECRET: TEST_SECRET,
    },
    queueSender: async (item) => {
      events.push(item);
    },
  });

  assert.equal(scheduled.scheduled, true);
  assert.equal(events.length, 0);
  const outcome = await scheduled.promise;
  assert.equal(outcome.emitted, true);
  assert.equal(events.length, 1);
});

test('createAzureStorageQueueSender formats canonical 12-line SharedKey POST request with base64 QueueMessage XML', async () => {
  const crypto = require('node:crypto');
  const requests = [];
  const fakeKey = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
  const sender = createAzureStorageQueueSender({
    connectionString: `DefaultEndpointsProtocol=https;AccountName=testacct;AccountKey=${fakeKey};EndpointSuffix=core.windows.net`,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return { ok: true, status: 201 };
    },
  });

  const envelope = createSignedEventEnvelope({
    eventType: DURABLE_EVENT_TYPES.WORK_ORDER_CREATED,
    roomId: 'room-q',
    workOrderId: 'wo-q',
    secret: TEST_SECRET,
    nowMs: Date.parse('2026-12-21T07:10:00.000Z'),
  });

  const res = await sender({ queueName: 'durable-wo-ingress', envelope });
  assert.deepEqual(res, { ok: true, status: 201 });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://testacct.queue.core.windows.net/durable-wo-ingress/messages');
  assert.equal(requests[0].init.method, 'POST');

  const headers = requests[0].init.headers;
  const expectedStringToSign = [
    'POST',
    '',
    '',
    headers['Content-Length'],
    '',
    headers['Content-Type'],
    '',
    '',
    '',
    '',
    '',
    '',
    `x-ms-date:${headers['x-ms-date']}`,
    `x-ms-version:${headers['x-ms-version']}`,
    '/testacct/durable-wo-ingress/messages',
  ].join('\n');
  const expectedSig = crypto
    .createHmac('sha256', Buffer.from(fakeKey, 'base64'))
    .update(expectedStringToSign, 'utf8')
    .digest('base64');
  assert.equal(headers.Authorization, `SharedKey testacct:${expectedSig}`);

  const match = requests[0].init.body.match(/^<QueueMessage><MessageText>([A-Za-z0-9+/=]+)<\/MessageText><\/QueueMessage>$/);
  assert.ok(match);
  const decoded = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
  assert.equal(decoded.instanceId, 'wo:room-q:wo-q');
  assert.equal(decoded.signature, envelope.signature);
});
