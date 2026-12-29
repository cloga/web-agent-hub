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

const { MemoryStore } = require('../src/lib/store');
const { recordDeviceHeartbeat, listDevices, dispatchDeviceCommand, getDeviceCommandResult } = require('../src/lib/deviceRegistry');
const { handleHostReadonlyAsk, handleHostReadonlyAskReadback } = require('../src/functions/hostReadonlyAsk');

function setupEnv() {
  process.env.HUB_SESSION_SECRET = 'host-readonly-ask-test-secret';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['host-a', 'host-b'] },
    { memberId: 'limited', displayName: 'Limited', role: 'member', allowedHosts: ['host-a'] },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'host-a': 'tok-a',
    'host-b': 'tok-b',
  });
}

function makeReq({ hostToken = 'tok-a', params = {}, body = {}, query = {} } = {}) {
  const headers = {};
  if (hostToken) headers['x-hub-host-token'] = hostToken;
  return {
    headers,
    params,
    query: { get: (k) => (Object.prototype.hasOwnProperty.call(query, k) ? query[k] : null) },
    async json() { return body; },
  };
}

test('Layer 1 & 2: device heartbeat persists sanitized diagnostics and get_diagnostics command result', async () => {
  setupEnv();
  const store = new MemoryStore();
  const now = Date.now();
  const hbRes = await recordDeviceHeartbeat(store, {
    hostId: 'stackchan-dell-7400',
    now,
    body: {
      deviceId: 'stackchan-dell-7400',
      displayName: 'StackChan (dell-7400 LAN)',
      kind: 'stackchan',
      role: 'relay',
      diagnostics: {
        audioFrontend: { highpassHz: 80, denoiseAvailable: true, denoiseBackend: 'sherpa-onnx-gtcrn', vadAvailable: true, vadBackend: 'silero-onnx' },
        lastDiagnostics: { lastError: 'Azure TTS failed with status 401', lastVadMethod: 'silero-onnx', lastDenoiseMs: 11 },
        asrTelemetry: { total: 5, ok: 4, failed: 1, fallbacks: 1, byProvider: { 'volcengine-ws:seed-asr-realtime-2.0': { provider: 'volcengine-ws', model: 'seed-asr-realtime-2.0', total: 4, ok: 4, failed: 0, fallbacks: 0, e2fMs: { count: 4, p50: 180, p90: 240, avg: 190 } } } },
      },
      commandResults: [{
        commandId: 'cmd_diag_1',
        action: 'get_diagnostics',
        ok: true,
        diagnostics: {
          audioFrontend: { highpassHz: 80, vadBackend: 'silero-onnx' },
          recentLogs: [{ ts: new Date(now).toISOString(), level: 'warn', message: 'TTS 401 error' }],
        },
        completedAt: new Date(now).toISOString(),
      }],
    },
  });
  assert.equal(hbRes.ok, true);

  const devices = await listDevices(store, { now });
  const dev = devices.find((d) => d.deviceId === 'stackchan-dell-7400');
  assert.ok(dev.diagnostics);
  assert.equal(dev.diagnostics.audioFrontend.vadBackend, 'silero-onnx');
  assert.equal(dev.diagnostics.lastDiagnostics.lastError, 'Azure TTS failed with status 401');
  assert.equal(dev.diagnostics.asrTelemetry.byProvider['volcengine-ws:seed-asr-realtime-2.0'].e2fMs.p50, 180);

  const dispatched = await dispatchDeviceCommand(store, {
    deviceId: 'stackchan-dell-7400',
    action: 'get_diagnostics',
    payload: { relayId: 'stackchan-dell-7400', logLimit: 20, asrLimit: 10 },
    requestedBy: 'host:host-a',
    now,
  });
  assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
  assert.equal(dispatched.command.action, 'get_diagnostics');

  const cmdRes = await getDeviceCommandResult(store, { deviceId: 'stackchan-dell-7400', commandId: 'cmd_diag_1', now });
  assert.equal(cmdRes.ok, true);
  assert.equal(cmdRes.status, 'completed');
  assert.equal(cmdRes.result.diagnostics.recentLogs[0].message, 'TTS 401 error');
});

test('Layer 3: direct worker-to-worker readonly ask enforces auth, ACL, no-self-ask, hop limit, and dispatches readonly ask', async () => {
  setupEnv();
  const store = new MemoryStore();
  const now = Date.now();

  await store.createSession({
    sessionId: 's_src_1',
    hostId: 'host-a',
    memberId: 'owner',
    kind: 'direct',
    title: 'Debug StackChan',
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  });
  await store.createSession({
    sessionId: 's_limited_1',
    hostId: 'host-a',
    memberId: 'limited',
    kind: 'direct',
    title: 'Limited session',
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  });
  await store.saveAgentNode({ agentId: 'host-b', allowedMembers: ['owner'], displayName: 'Dell 7400', adapterType: 'copilot-cli' });
  await store.upsertHost({
    hostId: 'host-b',
    adapterType: 'copilot-cli',
    displayName: 'Dell 7400',
    status: 'online',
    lastSeenAt: new Date(now).toISOString(),
    capabilities: { readonlyCapable: true, sdkAvailable: true },
    controlPlane: { sdkStatus: 'available', sdkAvailable: true, readonlyCapable: true },
  });

  // 1. Self-ask blocked
  const selfRes = await handleHostReadonlyAsk(
    makeReq({ params: { hostId: 'host-a' }, body: { sourceSessionId: 's_src_1', question: 'check' } }),
    { store },
  );
  assert.equal(selfRes.status, 400);
  assert.equal(selfRes.jsonBody.code, 'SELF_ASK_FORBIDDEN');

  // 2. Hop limit blocked
  const hopRes = await handleHostReadonlyAsk(
    makeReq({ params: { hostId: 'host-b' }, body: { sourceSessionId: 's_src_1', question: 'check', hopCount: 1 } }),
    { store },
  );
  assert.equal(hopRes.status, 403);
  assert.equal(hopRes.jsonBody.code, 'HOP_LIMIT_EXCEEDED');

  // 3. Member ACL enforced (limited member cannot ask host-b)
  const aclRes = await handleHostReadonlyAsk(
    makeReq({ params: { hostId: 'host-b' }, body: { sourceSessionId: 's_limited_1', question: 'check' } }),
    { store },
  );
  assert.equal(aclRes.status, 403);
  assert.equal(aclRes.jsonBody.code, 'TARGET_HOST_FORBIDDEN');

  // 4. Web PubSub delivery failure ({ sent: false }) returns 502 instead of false 202
  const failDispatchRes = await handleHostReadonlyAsk(
    makeReq({ params: { hostId: 'host-b' }, body: { sourceSessionId: 's_src_1', question: 'Check service' } }),
    {
      store,
      nowImpl: () => now,
      sendToGroupImpl: async () => ({ sent: false, error: 'pubsub down' }),
    },
  );
  assert.equal(failDispatchRes.status, 502);
  assert.equal(failDispatchRes.jsonBody.code, 'DISPATCH_FAILED');

  // 5. Valid direct readonly ask dispatches SUPER_MASTER_ASK with { group, message }, timeoutMs, and strict readonly flags
  const sent = [];
  const okRes = await handleHostReadonlyAsk(
    makeReq({ params: { hostId: 'host-b' }, body: { sourceSessionId: 's_src_1', question: 'Check stackchan-gateway systemd status', timeoutSeconds: 50 } }),
    {
      store,
      nowImpl: () => now,
      sendToGroupImpl: async ({ group, message }) => {
        sent.push({ group, message });
        return { sent: true };
      },
    },
  );
  assert.equal(okRes.status, 202, JSON.stringify(okRes.jsonBody));
  assert.equal(okRes.jsonBody.ok, true);
  assert.ok(okRes.jsonBody.runId.startsWith('hrq_'));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].group, 'host:host-b');
  assert.equal(sent[0].message.payload.executionMode, 'readonly');
  assert.equal(sent[0].message.payload.allowWrite, false);
  assert.equal(sent[0].message.payload.purpose, 'direct_readonly_ask');
  assert.equal(sent[0].message.payload.allowReadonlyDiagnostics, true);
  assert.match(sent[0].message.payload.prompt, /inspect_host_readonly/);
  assert.equal(sent[0].message.payload.hopCount, 1);
  assert.equal(sent[0].message.payload.timeoutMs, 50_000);

  // Generic Super Master ask_agents strips reserved purpose='direct_readonly_ask' and never sets allowReadonlyDiagnostics
  const { resetStoreForTest } = require('../src/lib/store');
  const { handleSuperMasterAsk } = require('../src/functions/superMaster');
  resetStoreForTest(store);
  try {
    const smSession = await store.createSession({
      sessionId: 's_sm_chief_1',
      hostId: 'host-a',
      memberId: 'owner',
      isSuperMaster: true,
      title: 'Chief',
    });
    const userMsg = await store.appendMessage(smSession.sessionId, { role: 'user', content: 'Check host', memberId: 'owner' });
    const smAskRes = await handleSuperMasterAsk(
      makeReq({
        body: {
          superMasterSessionId: smSession.sessionId,
          sourceMessageId: userMsg.messageId,
          question: 'Check host',
          targets: ['host-b'],
          purpose: 'direct_readonly_ask',
          async: true,
        },
      }),
      { log() {} },
    );
    assert.equal(smAskRes.status, 200, JSON.stringify(smAskRes.jsonBody));
    const smRun = await store.getSuperMasterRun(smAskRes.jsonBody.runId);
    assert.ok(smRun.runId.startsWith('smr_'));
    assert.equal(smRun.purpose, '');
    assert.equal(smRun.allowReadonlyDiagnostics, undefined);
  } finally {
    resetStoreForTest();
  }

  // 6. Simulate real target host reply via handleSuperMasterRunReply format (results[0].status = 'ok', run.status stays 'running')
  const runId = okRes.jsonBody.runId;
  const run = await store.getSuperMasterRun(runId);
  run.results[0].status = 'ok';
  run.results[0].answer = 'stackchan-gateway is active (running).';
  run.results[0].checkedAt = new Date(now + 1200).toISOString();
  await store.saveSuperMasterRun(run);

  const readRes = await handleHostReadonlyAskReadback(
    makeReq({ params: { runId }, query: { sourceSessionId: 's_src_1' } }),
    { store },
  );
  assert.equal(readRes.status, 200);
  assert.equal(readRes.jsonBody.status, 'completed');
  assert.equal(readRes.jsonBody.answer, 'stackchan-gateway is active (running).');
  assert.ok(readRes.jsonBody.completedAt);

  // Wrong host cannot read back another host's run
  const wrongHostRes = await handleHostReadonlyAskReadback(
    makeReq({ hostToken: 'tok-b', params: { runId }, query: { sourceSessionId: 's_src_1' } }),
    { store },
  );
  assert.equal(wrongHostRes.status, 403);
});
