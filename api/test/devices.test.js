'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const {
  DEVICE_ONLINE_WINDOW_MS,
  MAX_PENDING_COMMANDS_PER_DEVICE,
  ALLOWED_SPEECH_PROVIDERS,
  sanitizeDeviceId,
  sanitizeLanUrl,
  sanitizeDeviceTelemetry,
  projectLogicalDevices,
  recordDeviceHeartbeat,
  listDevices,
  enqueueDeviceCommand,
  dispatchDeviceCommand,
} = require('../src/lib/deviceRegistry');
const {
  handlePostDeviceHeartbeat,
  handleGetDevices,
  handlePostDeviceCommand,
  handleDeleteDevice,
} = require('../src/functions/devices');
const { indexedTable } = require('./helpers/indexed-table');

function azureFixture() {
  const { table, metrics } = indexedTable();
  const makeStore = () => Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    sessionsTable: table,
  });
  return { store: makeStore(), peer: makeStore(), metrics };
}

test('StackChan keeps saved audio preferences over stale Hub restore and reports local changes', async (t) => {
  const { createStackChanGateway } = await import('../../adapters/stackchan-gateway/src/gateway.mjs');
  const { createHubDeviceSync } = await import('../../adapters/stackchan-gateway/src/hubDeviceSync.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'wah-stackchan-audio-'));
  const deviceId = 'stackchan';
  const stateFile = join(dir, 'session.json');
  const voiceprintFile = join(dir, 'voiceprints.json');
  writeFileSync(stateFile, JSON.stringify({ volume: 85 }));
  writeFileSync(voiceprintFile, JSON.stringify({ gatePolicy: 'enrolled_only', minScore: 0.55123, profiles: [] }));
  const store = new MemoryStore();
  const gatewayOptions = {
    host: '127.0.0.1', port: 0, controlToken: 'fixture-control', lanPresenceProbe: false, onnxVoiceprint: false,
    sessionStateFile: stateFile, voiceprintStorePath: voiceprintFile,
  };
  let gateway, local, sync;
  t.after(async () => { await gateway?.stop(); rmSync(dir, { recursive: true, force: true }); });
  async function boot() {
    gateway = createStackChanGateway(gatewayOptions);
    const addr = await gateway.start();
    local = `http://127.0.0.1:${addr.port}`;
    sync = createHubDeviceSync({
      deviceId, gateway, hubUrl: 'https://hub.example.test', hostToken: 'fixture-host',
      fetchImpl: async (_url, init) => {
        const data = await recordDeviceHeartbeat(store, { hostId: deviceId, body: JSON.parse(init.body) });
        return { ok: data.ok, json: async () => data };
      },
    });
  }
  await recordDeviceHeartbeat(store, { hostId: deviceId, body: { volume: 85 } });
  for (const [action, payload] of [
    ['set_volume', { volume: 0 }],
    ['manage_voiceprints', { action: 'set_policy', gatePolicy: 'off' }],
    ['manage_voiceprints', { action: 'set_min_score', minScore: 0.88 }],
  ]) {
    assert.equal((await dispatchDeviceCommand(store, { deviceId, action, payload })).ok, true);
  }
  await recordDeviceHeartbeat(store, { hostId: deviceId, body: { volume: 0 } });
  await boot();
  const assertState = async (volume, gatePolicy, minScore) => {
    assert.equal((await sync.beat()).ok, true);
    const health = await (await fetch(`${local}/health`)).json();
    const [listed] = await listDevices(store);
    for (const snapshot of [health, { volume: listed.volume, voiceprints: listed.diagnostics.voiceprints }]) {
      assert.equal(snapshot.volume, volume);
      assert.equal(snapshot.voiceprints.gatePolicy, gatePolicy);
      assert.equal(snapshot.voiceprints.minScore, minScore);
    }
  };
  await assertState(85, 'enrolled_only', 0.55123);
  for (const volume of [' ', [], -1, 0.1]) assert.equal(gateway.setVolume(volume).ok, false);
  assert.equal((await dispatchDeviceCommand(store, { deviceId, action: 'set_volume', payload: { volume: 0.1 } })).status, 400);
  const localSet = await fetch(`${local}/control/voiceprints`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fixture-control' },
    body: JSON.stringify({ action: 'set_min_score', minScore: 0.45 }),
  });
  assert.equal(localSet.status, 200);
  assert.equal(gateway.setVolume(0).ok, true);
  await assertState(0, 'enrolled_only', 0.45);
  await gateway.stop();
  await boot();
  await assertState(0, 'enrolled_only', 0.45);
});

test('sanitizeDeviceId and sanitizeLanUrl enforce strict validation and strip secrets', () => {
  assert.equal(sanitizeDeviceId('stackchan-01.living_room:1'), 'stackchan-01.living_room:1');
  for (const bad of ['', ' ', '.', '..', '../etc', 'a/b', 'a b', 'x'.repeat(81), null, 123]) {
    assert.equal(sanitizeDeviceId(bad), '');
  }

  assert.equal(
    sanitizeLanUrl('http://admin:secret@192.168.1.50:8080/panel/?token=leak#frag'),
    'http://192.168.1.50:8080/panel',
  );
  assert.equal(
    sanitizeLanUrl('https://stackchan.local:8443/?apiKey=123'),
    'https://stackchan.local:8443',
  );
  for (const bad of ['', 'ftp://192.168.1.50', 'javascript:alert(1)', 'not-a-url', null]) {
    assert.equal(sanitizeLanUrl(bad), '');
  }
});

for (const [name, fixture] of [
  ['MemoryStore', () => { const store = new MemoryStore(); return { store, peer: store }; }],
  ['AzureStorageStore', azureFixture],
]) {
  test(`${name}: heartbeat upsert, online/offline staleness, command drain, expiry, and CAS parity`, async () => {
    const { store, peer, metrics } = fixture();
    const t0 = Date.parse('2026-12-27T08:00:00.000Z');

    const hb1 = await recordDeviceHeartbeat(store, {
      hostId: 'home-pi',
      now: t0,
      body: {
        deviceId: 'desk-bot',
        displayName: 'Desk Bot',
        version: '1.2.3',
        bundleSha: 'abcdef123456',
        lanUrl: 'http://user:pw@192.168.1.42:3000/ui?token=secret#hash',
        connectedHardware: [
          { id: 'mic-1', mode: 'wake', listening: true, lastSeenAt: '2026-12-27T07:59:55.000Z' },
        ],
        activeSession: { sessionId: 'sess_1', alias: 'Main' },
        werewolf: { active: true, gameId: 'game_7', phase: 'day', round: 2, isHumanTurn: true },
        stage: { kind: 'canvas', connectedClients: 3 },
        updateStatus: { state: 'idle', available: false },
      },
    });
    assert.equal(hb1.ok, true);
    assert.equal(hb1.device.lanUrl, 'http://192.168.1.42:3000/ui');
    assert.equal(hb1.device.online, true);
    assert.equal(hb1.device.offlineAgeMs, 0);
    assert.deepEqual(hb1.commands, []);
    assert.equal('pendingCommands' in hb1.device, false);

    // Second device added concurrently via peer to verify CAS retry
    const [rA, rB] = await Promise.all([
      recordDeviceHeartbeat(store, { hostId: 'host-a', now: t0 + 1000, body: { displayName: 'Alpha Bot' } }),
      recordDeviceHeartbeat(peer, { hostId: 'host-b', now: t0 - DEVICE_ONLINE_WINDOW_MS - 5000, body: { displayName: 'AAA Offline' } }),
    ]);
    assert.equal(rA.ok, true);
    assert.equal(rB.ok, true);

    const listed = await listDevices(peer, { now: t0 + 5000 });
    assert.deepEqual(listed.map((d) => [d.deviceId, d.online]), [
      ['host-a', true],
      ['desk-bot', true],
      ['host-b', false],
    ]);
    assert.ok(listed[2].offlineAgeMs > DEVICE_ONLINE_WINDOW_MS);
    assert.equal('pendingCommands' in listed[0], false);

    // Enqueue commands including one that will expire before next heartbeat
    const oldCmd = await enqueueDeviceCommand(store, {
      deviceId: 'desk-bot',
      action: 'speak',
      payload: { text: 'stale message', token: 'must-strip' },
      requestedBy: 'owner',
      now: t0,
    });
    assert.equal(oldCmd.ok, true);
    assert.equal(oldCmd.deviceOnline, true);
    assert.equal('token' in oldCmd.command.payload, false);

    const freshTime = t0 + 6 * 60 * 1000;
    const freshCmd = await enqueueDeviceCommand(peer, {
      deviceId: 'desk-bot',
      action: 'bind_session',
      payload: { sessionId: 'sess_42', alias: 'Study' },
      requestedBy: 'owner',
      now: freshTime,
    });
    assert.equal(freshCmd.ok, true);
    assert.equal(freshCmd.deviceOnline, false);

    // Next heartbeat drains only fresh commands
    const hb2 = await recordDeviceHeartbeat(store, {
      hostId: 'home-pi',
      now: freshTime + 1000,
      body: { deviceId: 'desk-bot' },
    });
    assert.equal(hb2.ok, true);
    assert.equal(hb2.commands.length, 1);
    assert.equal(hb2.commands[0].action, 'bind_session');
    assert.deepEqual(hb2.commands[0].payload, { sessionId: 'sess_42', alias: 'Study' });

    // Following heartbeat sees empty queue
    const hb3 = await recordDeviceHeartbeat(peer, {
      hostId: 'home-pi',
      now: freshTime + 2000,
      body: { deviceId: 'desk-bot' },
    });
    assert.equal(hb3.ok, true);
    assert.deepEqual(hb3.commands, []);

    // Cap pending commands at MAX_PENDING_COMMANDS_PER_DEVICE
    for (let i = 0; i < MAX_PENDING_COMMANDS_PER_DEVICE + 5; i += 1) {
      const enq = await enqueueDeviceCommand(store, {
        deviceId: 'desk-bot',
        action: 'speak',
        payload: { text: `msg-${i}` },
        now: freshTime + 3000 + i,
      });
      assert.equal(enq.ok, true);
    }
    const hb4 = await recordDeviceHeartbeat(store, {
      hostId: 'home-pi',
      now: freshTime + 4000,
      body: { deviceId: 'desk-bot' },
    });
    assert.equal(hb4.commands.length, MAX_PENDING_COMMANDS_PER_DEVICE);
    assert.equal(hb4.commands[0].payload.text, 'msg-5');

    if (metrics) {
      assert.ok(metrics.reads.every(([pk, rk]) => pk === 'devices' && rk === 'registry'));
      assert.equal(metrics.queries.length, 0, 'device registry uses point reads in existing sessionsTable');
    }
  });
}

test('HTTP routes enforce host/member auth, validate inputs, and drain commands end-to-end', async (t) => {
  const env = {
    HUB_SESSION_SECRET: 'test-only-devices-session-secret',
    HUB_MEMBERS_JSON: JSON.stringify([{ role: 'owner', memberId: 'owner' }, { role: 'kid', memberId: 'kid' }]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({ 'pi-host': 'host-secret-token' }),
  };
  for (const [key, value] of Object.entries(env)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => (prev === undefined ? delete process.env[key] : (process.env[key] = prev)));
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());

  const memberHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const hostHeaders = { 'x-hub-host-id': 'pi-host', 'x-hub-host-token': 'host-secret-token' };

  // 401 without credentials
  assert.equal((await handlePostDeviceHeartbeat({ headers: {}, json: async () => ({}) })).status, 401);
  assert.equal((await handleGetDevices({ headers: {} })).status, 401);
  assert.equal((await handlePostDeviceCommand({ headers: {}, params: { deviceId: 'pi-host' }, json: async () => ({}) })).status, 401);

  // Member cookie cannot call host heartbeat; host token cannot call member routes
  assert.equal((await handlePostDeviceHeartbeat({ headers: memberHeaders, json: async () => ({}) })).status, 401);
  assert.equal((await handleGetDevices({ headers: hostHeaders })).status, 401);
  assert.equal((await handlePostDeviceCommand({ headers: hostHeaders, params: { deviceId: 'pi-host' }, json: async () => ({}) })).status, 401);

  // Heartbeat with host token succeeds (defaults deviceId to hostId) and accepts gateway `deviceId` hardware shape
  const hbRes = await handlePostDeviceHeartbeat({
    headers: hostHeaders,
    json: async () => ({
      displayName: 'Living Room Stack-chan',
      lanUrl: 'http://tok:sec@10.0.0.8:8080/?token=abc',
      speechProvider: 'VolcEngine',
      connectedHardware: [{ deviceId: 'stackchan_1', mode: 'manual', listening: false }],
    }),
  });
  assert.equal(hbRes.status, 200);
  assert.equal(hbRes.headers['Cache-Control'], 'no-store');
  assert.equal(hbRes.jsonBody.ok, true);
  assert.equal(hbRes.jsonBody.device.deviceId, 'pi-host');
  assert.equal(hbRes.jsonBody.device.lanUrl, 'http://10.0.0.8:8080');
  assert.equal(hbRes.jsonBody.device.speechProvider, 'volcengine');
  assert.equal(hbRes.jsonBody.device.connectedHardware.length, 1);
  assert.equal(hbRes.jsonBody.device.connectedHardware[0].id, 'stackchan_1');
  assert.ok(hbRes.jsonBody.device.lastHardwareSeenAt, 'records lastHardwareSeenAt when hardware is connected');
  assert.deepEqual(hbRes.jsonBody.commands, []);

  // Subsequent idle heartbeat with empty connectedHardware preserves lastHardwareSeenAt, rejects far-future timestamps, and persists hardwareReachable
  const hbIdle = await handlePostDeviceHeartbeat({
    headers: hostHeaders,
    json: async () => ({ displayName: 'Living Room Stack-chan', connectedHardware: [], lastHardwareSeenAt: '2099-01-01T00:00:00.000Z', hardwareReachable: false, hardwareReachableCheckedAt: '2026-12-28T05:50:00.000Z' }),
  });
  assert.equal(hbIdle.status, 200);
  assert.equal(hbIdle.jsonBody.device.connectedHardware.length, 0);
  assert.equal(hbIdle.jsonBody.device.lastHardwareSeenAt, hbRes.jsonBody.device.lastHardwareSeenAt);
  assert.equal(hbIdle.jsonBody.device.hardwareReachable, false);
  assert.equal(hbIdle.jsonBody.device.hardwareReachableCheckedAt, '2026-12-28T05:50:00.000Z');

  // Cross-host takeover of another host's deviceId is rejected with 403
  const otherHostRes = await recordDeviceHeartbeat(store, {
    hostId: 'rogue-host',
    body: { deviceId: 'pi-host', displayName: 'Hijacked' },
  });
  assert.equal(otherHostRes.ok, false);
  assert.equal(otherHostRes.status, 403);

  // Non-owner member without host access cannot list or command device; with host access cannot trigger_update
  const kidHeaders = { cookie: `hub_session=${signSessionToken('kid')}` };
  await store.saveAgentNode({ agentId: 'pi-host', displayName: 'Pi Host', allowedMembers: [] });
  const kidListDenied = await handleGetDevices({ headers: kidHeaders });
  assert.equal(kidListDenied.status, 200);
  assert.equal(kidListDenied.jsonBody.devices.length, 0);
  const kidCmdDenied = await handlePostDeviceCommand({
    headers: kidHeaders,
    params: { deviceId: 'pi-host' },
    json: async () => ({ action: 'speak', payload: { text: 'Hi' } }),
  });
  assert.equal(kidCmdDenied.status, 403);

  await store.saveAgentNode({ agentId: 'pi-host', displayName: 'Pi Host', allowedMembers: ['kid'] });
  const kidListAllowed = await handleGetDevices({ headers: kidHeaders });
  assert.equal(kidListAllowed.jsonBody.devices.length, 1);
  const kidUpdateDenied = await handlePostDeviceCommand({
    headers: kidHeaders,
    params: { deviceId: 'pi-host' },
    json: async () => ({ action: 'trigger_update', payload: {} }),
  });
  assert.equal(kidUpdateDenied.status, 403);

  // GET devices returns registered device
  const listRes = await handleGetDevices({ headers: memberHeaders });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.headers['Cache-Control'], 'no-store');
  assert.equal(listRes.jsonBody.ok, true);
  assert.equal(listRes.jsonBody.devices.length, 1);
  assert.equal(listRes.jsonBody.devices[0].deviceId, 'pi-host');

  // Invalid deviceId / command / payload rejected with 400; missing device 404
  assert.equal((await handlePostDeviceCommand({
    headers: memberHeaders,
    params: { deviceId: '..' },
    json: async () => ({ action: 'capture_photo' }),
  })).status, 400);
  assert.equal((await handlePostDeviceCommand({
    headers: memberHeaders,
    params: { deviceId: 'pi-host' },
    json: async () => ({ action: 'rm_rf' }),
  })).status, 400);
  assert.equal((await handlePostDeviceCommand({
    headers: memberHeaders,
    params: { deviceId: 'pi-host' },
    json: async () => ({ action: 'speak', payload: { text: 'a'.repeat(601) } }),
  })).status, 400);
  assert.equal((await handlePostDeviceCommand({
    headers: memberHeaders,
    params: { deviceId: 'pi-host' },
    json: async () => ({ action: 'bind_session', payload: { sessionId: '..' } }),
  })).status, 400);
  assert.equal((await handlePostDeviceCommand({
    headers: memberHeaders,
    params: { deviceId: 'unknown-device' },
    json: async () => ({ action: 'capture_photo' }),
  })).status, 404);

  // Valid command enqueue -> 202
  const cmdRes = await handlePostDeviceCommand({
    headers: memberHeaders,
    params: { deviceId: 'pi-host' },
    json: async () => ({ action: 'speak', payload: { text: 'Hello Stack-chan!' } }),
  });
  assert.equal(cmdRes.status, 202);
  assert.equal(cmdRes.headers['Cache-Control'], 'no-store');
  assert.equal(cmdRes.jsonBody.ok, true);
  assert.equal(cmdRes.jsonBody.deviceOnline, true);
  assert.equal(cmdRes.jsonBody.command.action, 'speak');

  // Next heartbeat drains command; following heartbeat is empty
  const hbDrain = await handlePostDeviceHeartbeat({ headers: hostHeaders, json: async () => ({}) });
  assert.equal(hbDrain.status, 200);
  assert.equal(hbDrain.jsonBody.commands.length, 1);
  assert.equal(hbDrain.jsonBody.commands[0].payload.text, 'Hello Stack-chan!');

  const hbEmpty = await handlePostDeviceHeartbeat({ headers: hostHeaders, json: async () => ({}) });
  assert.equal(hbEmpty.status, 200);
  assert.deepEqual(hbEmpty.jsonBody.commands, []);

  // Valid bind_compute enqueue -> 202 (sessionId optional) and invalid bind_compute rejected with 400
  const badComputeRes = await handlePostDeviceCommand({
    headers: memberHeaders,
    params: { deviceId: 'pi-host' },
    json: async () => ({ action: 'bind_compute', payload: { model: 'gpt-5.3-codex' } }),
  });
  assert.equal(badComputeRes.status, 400);
  const badEffortRes = await handlePostDeviceCommand({
    headers: memberHeaders,
    params: { deviceId: 'pi-host' },
    json: async () => ({ action: 'bind_compute', payload: { hostId: 'home-dsh', reasoningEffort: 'ultra' } }),
  });
  assert.equal(badEffortRes.status, 400);
  assert.match(badEffortRes.jsonBody.error, /none, low, medium, high, xhigh, max/);
  for (const rejectedPolicy of ['autopilot', 'full_with_approval']) {
    const badPolicyRes = await handlePostDeviceCommand({
      headers: memberHeaders,
      params: { deviceId: 'pi-host' },
      json: async () => ({ action: 'bind_compute', payload: { hostId: 'home-dsh', toolPolicy: rejectedPolicy } }),
    });
    assert.equal(badPolicyRes.status, 400);
  }
  assert.equal((await handlePostDeviceCommand({
    headers: memberHeaders,
    params: { deviceId: 'pi-host' },
    json: async () => ({ action: 'set_volume', payload: { volume: 150 } }),
  })).status, 400);
  for (const badVol of ['', '   ', false, true]) {
    assert.equal((await handlePostDeviceCommand({
      headers: memberHeaders,
      params: { deviceId: 'pi-host' },
      json: async () => ({ action: 'set_volume', payload: { volume: badVol } }),
    })).status, 400);
  }
  const volCmdRes = await handlePostDeviceCommand({
    headers: memberHeaders,
    params: { deviceId: 'pi-host' },
    json: async () => ({ action: 'set_volume', payload: { volume: 45 } }),
  });
  assert.equal(volCmdRes.status, 202);
  assert.equal(volCmdRes.jsonBody.command.payload.volume, 45);
  const hbDrainVol = await handlePostDeviceHeartbeat({ headers: hostHeaders, json: async () => ({ volume: 45 }) });
  assert.equal(hbDrainVol.status, 200);
  assert.equal(hbDrainVol.jsonBody.device.volume, 45);
  assert.equal(hbDrainVol.jsonBody.commands[0].action, 'set_volume');
  const computeCmdRes = await handlePostDeviceCommand({
    headers: memberHeaders,
    params: { deviceId: 'pi-host' },
    json: async () => ({
      action: 'bind_compute',
      payload: { hostId: 'home-dsh', sessionId: '', model: 'gemini-4-neon', reasoningEffort: 'high', contextTier: 'long_context', toolPolicy: 'safe_readonly' },
    }),
  });
  assert.equal(computeCmdRes.status, 202);
  assert.equal(computeCmdRes.jsonBody.command.payload.hostId, 'home-dsh');
  assert.equal(computeCmdRes.jsonBody.command.payload.sessionId, '');
  assert.equal(computeCmdRes.jsonBody.command.payload.contextTier, 'long_context');
  assert.equal(computeCmdRes.jsonBody.command.payload.toolPolicy, 'safe_readonly');

  const hbWithCompute = await handlePostDeviceHeartbeat({
    headers: hostHeaders,
    json: async () => ({
      computeBinding: { hostId: 'home-dsh', sessionId: '', model: 'gemini-4-neon', reasoningEffort: 'high', contextTier: 'long_context' },
    }),
  });
  assert.equal(hbWithCompute.status, 200);
  assert.equal(hbWithCompute.jsonBody.commands.length, 1);
  assert.equal(hbWithCompute.jsonBody.commands[0].action, 'bind_compute');
  assert.deepEqual(hbWithCompute.jsonBody.device.computeBinding, {
    hostId: 'home-dsh', sessionId: '', model: 'gemini-4-neon', reasoningEffort: 'high', contextTier: 'long_context', toolPolicy: 'safe_readonly',
  });

  // bind_compute accepts reasoningEffort='none' and deviceRegistry persists/projects it (#1039)
  const noneEffortCmdRes = await handlePostDeviceCommand({
    headers: memberHeaders,
    params: { deviceId: 'pi-host' },
    json: async () => ({
      action: 'bind_compute',
      payload: { hostId: 'home-dsh', sessionId: '', model: 'gpt-5.4-mini', reasoningEffort: 'none', toolPolicy: 'safe_readonly' },
    }),
  });
  assert.equal(noneEffortCmdRes.status, 202);
  assert.equal(noneEffortCmdRes.jsonBody.command.payload.reasoningEffort, 'none');

  const hbWithNoneEffort = await handlePostDeviceHeartbeat({
    headers: hostHeaders,
    json: async () => ({
      computeBinding: { hostId: 'home-dsh', sessionId: '', model: 'gpt-5.4-mini', reasoningEffort: 'none' },
    }),
  });
  assert.equal(hbWithNoneEffort.status, 200);
  assert.equal(hbWithNoneEffort.jsonBody.commands.length, 1);
  assert.equal(hbWithNoneEffort.jsonBody.commands[0].payload.reasoningEffort, 'none');
  assert.deepEqual(hbWithNoneEffort.jsonBody.device.computeBinding, {
    hostId: 'home-dsh', sessionId: '', model: 'gpt-5.4-mini', reasoningEffort: 'none', contextTier: '', toolPolicy: 'safe_readonly',
  });

  // set_speech_provider validates auto/azure/volcengine and rejects invalid values with 400
  assert.deepEqual(ALLOWED_SPEECH_PROVIDERS, ['auto', 'azure', 'volcengine']);
  for (const badProvider of ['', 'openai', 'elevenlabs', null, 123]) {
    const badRes = await handlePostDeviceCommand({
      headers: memberHeaders,
      params: { deviceId: 'pi-host' },
      json: async () => ({ action: 'set_speech_provider', payload: { provider: badProvider } }),
    });
    assert.equal(badRes.status, 400);
    assert.match(badRes.jsonBody.error, /auto, azure, volcengine/);
  }
  for (const provider of ['auto', 'Azure', 'VOLCENGINE']) {
    const okRes = await handlePostDeviceCommand({
      headers: memberHeaders,
      params: { deviceId: 'pi-host' },
      json: async () => ({ action: 'set_speech_provider', payload: { provider, voice: 'zh-CN-YunxiNeural' } }),
    });
    assert.equal(okRes.status, 202);
    assert.equal(okRes.jsonBody.command.action, 'set_speech_provider');
    assert.equal(okRes.jsonBody.command.payload.provider, provider.toLowerCase());
    assert.equal(okRes.jsonBody.command.payload.voice, 'zh-CN-YunxiNeural');
  }
  const hbInvalidProvider = await handlePostDeviceHeartbeat({
    headers: hostHeaders,
    json: async () => ({ speechProvider: 'invalid_provider', speechVoice: 'zh-CN-YunxiNeural' }),
  });
  assert.equal(hbInvalidProvider.status, 200);
  assert.equal(hbInvalidProvider.jsonBody.device.speechProvider, '');
  assert.equal(hbInvalidProvider.jsonBody.device.speechVoice, 'zh-CN-YunxiNeural');
  assert.equal(hbInvalidProvider.jsonBody.commands.length, 3);

  // Cold-start stateless container heartbeat with needsConfigRestore=true receives desiredConfig and does not wipe saved state
  const hbColdStart = await handlePostDeviceHeartbeat({
    headers: hostHeaders,
    json: async () => ({
      needsConfigRestore: true,
      activeSession: null,
      computeBinding: null,
      speechProvider: 'auto',
      speechVoice: '',
      volume: 70,
    }),
  });
  assert.equal(hbColdStart.status, 200);
  assert.equal(hbColdStart.jsonBody.restoreConfig?.computeBinding?.hostId, 'home-dsh');
  assert.equal(hbColdStart.jsonBody.restoreConfig?.computeBinding?.toolPolicy, 'safe_readonly');
  assert.equal(hbColdStart.jsonBody.restoreConfig?.speechProvider, 'volcengine');
  assert.equal(hbColdStart.jsonBody.restoreConfig?.asrProvider, 'volcengine');
  assert.equal(hbColdStart.jsonBody.restoreConfig?.ttsProvider, 'volcengine');
  assert.equal(hbColdStart.jsonBody.restoreConfig?.speechVoice, 'zh-CN-YunxiNeural');
  assert.equal(hbColdStart.jsonBody.restoreConfig?.volume, 45);
  assert.equal(hbColdStart.jsonBody.device.computeBinding?.hostId, 'home-dsh');
  assert.equal(hbColdStart.jsonBody.device.volume, 45);

  // Independent asrProvider/ttsProvider command + lastTurn active engine telemetry round-trip
  const splitCmd = await handlePostDeviceCommand({
    headers: memberHeaders,
    params: { deviceId: 'pi-host' },
    json: async () => ({ action: 'set_speech_provider', payload: { asrProvider: 'volcengine', ttsProvider: 'azure' } }),
  });
  assert.equal(splitCmd.status, 202);
  const hbSplit = await handlePostDeviceHeartbeat({
    headers: hostHeaders,
    json: async () => ({
      needsConfigRestore: true,
      asrProvider: 'volcengine',
      ttsProvider: 'azure',
      telemetry: { turns: 2, lastTurn: { sttMs: 180, totalMs: 650, ok: true, asrProvider: 'volcengine', ttsProvider: 'azure' } },
    }),
  });
  assert.equal(hbSplit.status, 200);
  assert.equal(hbSplit.jsonBody.restoreConfig?.asrProvider, 'volcengine');
  assert.equal(hbSplit.jsonBody.restoreConfig?.ttsProvider, 'azure');
  assert.equal(hbSplit.jsonBody.device.asrProvider, 'volcengine');
  assert.equal(hbSplit.jsonBody.device.ttsProvider, 'azure');
  assert.equal(hbSplit.jsonBody.device.telemetry?.lastTurn?.asrProvider, 'volcengine');
  assert.equal(hbSplit.jsonBody.device.telemetry?.lastTurn?.ttsProvider, 'azure');

  // Pre-existing legacy record (no desiredConfig yet) receiving a single set_volume preserves authorizedGrant-backed bindings
  const legacySnap = await store.getDeviceRegistry();
  delete legacySnap.value.devices['pi-host'].desiredConfig;
  await store.saveDeviceRegistry(legacySnap.etag, legacySnap.value);
  assert.equal((await handlePostDeviceCommand({
    headers: memberHeaders,
    params: { deviceId: 'pi-host' },
    json: async () => ({ action: 'set_volume', payload: { volume: 60 } }),
  })).status, 202);
  const hbLegacyRestore = await handlePostDeviceHeartbeat({
    headers: hostHeaders,
    json: async () => ({ needsConfigRestore: true, computeBinding: null, activeSession: null, volume: 70 }),
  });
  assert.equal(hbLegacyRestore.status, 200);
  assert.equal(hbLegacyRestore.jsonBody.restoreConfig?.computeBinding?.hostId, 'home-dsh');
  assert.equal(hbLegacyRestore.jsonBody.restoreConfig?.volume, 60);

  // move_head and set_led validation + host adapter sensory-only device command access
  assert.equal((await handlePostDeviceCommand({
    headers: memberHeaders, params: { deviceId: 'pi-host' },
    json: async () => ({ action: 'move_head', payload: { yaw: 200 } }),
  })).status, 400);
  assert.equal((await handlePostDeviceCommand({
    headers: memberHeaders, params: { deviceId: 'pi-host' },
    json: async () => ({ action: 'set_led', payload: { red: 200, green: 0, blue: 0 } }),
  })).status, 400);
  const directSession = await store.createSession({ memberId: 'owner', hostId: 'pi-host', title: 'Host Tool Test' });
  const hostListRes = await handleGetDevices({
    headers: hostHeaders,
    url: `http://localhost/api/devices?sessionId=${directSession.sessionId}`,
  });
  assert.equal(hostListRes.status, 200);
  assert.equal(hostListRes.jsonBody.devices.length, 1);
  const hostMoveRes = await handlePostDeviceCommand({
    headers: hostHeaders, params: { deviceId: 'pi-host' },
    json: async () => ({ sessionId: directSession.sessionId, action: 'move_head', payload: { yaw: -35, pitch: 15, speed: 180 } }),
  });
  assert.equal(hostMoveRes.status, 202);
  assert.deepEqual(hostMoveRes.jsonBody.command.payload, { yaw: -35, pitch: 15, speed: 180 });
  const hostLedRes = await handlePostDeviceCommand({
    headers: hostHeaders, params: { deviceId: 'pi-host' },
    json: async () => ({ sessionId: directSession.sessionId, action: 'set_led', payload: { red: 0, green: 100, blue: 168 } }),
  });
  assert.equal(hostLedRes.status, 202);
  assert.deepEqual(hostLedRes.jsonBody.command.payload, { red: 0, green: 100, blue: 168 });
  // Host adapter must NOT invoke administrative commands like bind_compute or trigger_update, nor cross-session/prompt capture_photo
  const hostAdminBlocked = await handlePostDeviceCommand({
    headers: hostHeaders, params: { deviceId: 'pi-host' },
    json: async () => ({ sessionId: directSession.sessionId, action: 'trigger_update', payload: {} }),
  });
  assert.equal(hostAdminBlocked.status, 403);
  const hostCrossSessionCapture = await handlePostDeviceCommand({
    headers: hostHeaders, params: { deviceId: 'pi-host' },
    json: async () => ({ sessionId: directSession.sessionId, action: 'capture_photo', payload: { sessionId: 's_other_victim', prompt: 'inject' } }),
  });
  assert.equal(hostCrossSessionCapture.status, 403);
  const hostSafeCapture = await handlePostDeviceCommand({
    headers: hostHeaders, params: { deviceId: 'pi-host' },
    json: async () => ({ sessionId: directSession.sessionId, action: 'capture_photo', payload: { prompt: 'must-be-stripped', question: 'desk' } }),
  });
  assert.equal(hostSafeCapture.status, 202);
  assert.equal(hostSafeCapture.jsonBody.command.payload.sessionId, directSession.sessionId);
  assert.equal('prompt' in hostSafeCapture.jsonBody.command.payload, false);
  assert.equal(hostSafeCapture.jsonBody.command.payload.question, 'desk');

  // DELETE /api/devices/{deviceId}: enforces Owner auth, validates ID, removes device cleanly
  assert.equal((await handleDeleteDevice({ headers: {}, params: { deviceId: 'pi-host' } })).status, 401);
  assert.equal((await handleDeleteDevice({ headers: kidHeaders, params: { deviceId: 'pi-host' } })).status, 403);
  assert.equal((await handleDeleteDevice({ headers: memberHeaders, params: { deviceId: '..' } })).status, 400);
  assert.equal((await handleDeleteDevice({ headers: memberHeaders, params: { deviceId: 'missing-dev' } })).status, 404);
  const delRes = await handleDeleteDevice({ headers: memberHeaders, params: { deviceId: 'pi-host' } });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.jsonBody.deleted, true);
  assert.equal(delRes.jsonBody.deviceId, 'pi-host');
  const afterDelList = await handleGetDevices({ headers: memberHeaders });
  assert.equal(afterDelList.jsonBody.devices.length, 0);
});

test('LAN relays collapse into canonical physical StackChan, fan out config, and route live hardware commands', async (t) => {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  const prevHostTokens = process.env.HUB_HOST_TOKENS_JSON;
  process.env.HUB_SESSION_SECRET = 'relay-test-secret-0123456789';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', displayName: 'Owner', role: 'owner', passcode: 'pass' },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'cloud-sc': 'tok-cloud',
    'dell-7400': 'tok-dell',
    'home-pc': 'tok-home',
  });
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET; else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON; else process.env.HUB_MEMBERS_JSON = prevMembers;
    if (prevHostTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON; else process.env.HUB_HOST_TOKENS_JSON = prevHostTokens;
  });

  const ownerHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const now = Date.now();

  // Offline canonical cloud StackChan + two online legacy LAN relays (without explicit role field)
  await recordDeviceHeartbeat(store, {
    hostId: 'cloud-sc',
    now: now - DEVICE_ONLINE_WINDOW_MS - 10_000,
    body: { deviceId: 'stackchan', displayName: 'StackChan', kind: 'stackchan', version: '0.1.0', activeSession: { sessionId: 's_main', alias: 'Main' } },
  });
  await recordDeviceHeartbeat(store, {
    hostId: 'dell-7400',
    now: now - 1000,
    body: {
      deviceId: 'stackchan-dell-7400',
      displayName: 'StackChan (dell-7400 LAN)',
      kind: 'stackchan',
      lanUrl: 'http://192.168.1.50:18790',
      connectedHardware: [{ id: 'aa:bb:cc:dd:ee:ff', mode: 'idle', listening: false, lastSeenAt: new Date(now).toISOString() }],
    },
  });
  await recordDeviceHeartbeat(store, {
    hostId: 'home-pc',
    now: now - 2000,
    body: {
      deviceId: 'stackchan-home-pc',
      displayName: 'StackChan (home-pc LAN)',
      kind: 'stackchan',
      role: 'relay',
      lanUrl: 'http://192.168.1.60:18790',
    },
  });

  // GET /api/devices returns ONLY 1 physical StackChan device with both LAN relays attached
  const listed = await handleGetDevices({ headers: ownerHeaders });
  assert.equal(listed.status, 200);
  assert.equal(listed.jsonBody.devices.length, 1);
  assert.equal(listed.jsonBody.relays.length, 2);
  const sc = listed.jsonBody.devices[0];
  assert.equal(sc.deviceId, 'stackchan');
  assert.equal(sc.displayName, 'StackChan');
  assert.equal(sc.online, true);
  assert.equal(sc.connectedHardware.length, 1);
  assert.equal(sc.activeRelay?.hostId, 'dell-7400');
  assert.equal(sc.lanUrl, 'http://192.168.1.50:18790');
  assert.deepEqual(sc.relays.map((r) => r.displayName).sort(), ['dell-7400', 'home-pc']);

  // Config command fans out to canonical StackChan + both LAN relays
  const volRes = await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan' },
    json: async () => ({ action: 'set_volume', payload: { volume: 55 } }),
  });
  assert.equal(volRes.status, 202);
  assert.equal(volRes.jsonBody.deviceOnline, true);
  assert.equal(volRes.jsonBody.targetDeviceIds.length, 3);

  // Live hardware command (speak) routes ONCE to dell-7400 (which holds connectedHardware)
  const speakRes = await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan' },
    json: async () => ({ action: 'speak', payload: { text: 'hello' } }),
  });
  assert.equal(speakRes.status, 202);
  assert.deepEqual(speakRes.jsonBody.targetDeviceIds, ['stackchan-dell-7400']);

  // dell-7400 receives both set_volume and speak; home-pc receives only set_volume (no duplicate speak)
  const hbDell = await recordDeviceHeartbeat(store, {
    hostId: 'dell-7400',
    now: now + 500,
    body: { deviceId: 'stackchan-dell-7400', lanUrl: 'http://192.168.1.50:18790' },
  });
  const hbHome = await recordDeviceHeartbeat(store, {
    hostId: 'home-pc',
    now: now + 500,
    body: { deviceId: 'stackchan-home-pc', role: 'relay', lanUrl: 'http://192.168.1.60:18790' },
  });
  assert.deepEqual(hbDell.commands.map((c) => c.action), ['set_volume', 'speak']);
  assert.deepEqual(hbHome.commands.map((c) => c.action), ['set_volume']);

  // Offline canonical primary must NOT shadow fresh live fields reported by the active online relay
  await recordDeviceHeartbeat(store, {
    hostId: 'dell-7400',
    now: now + 800,
    body: {
      deviceId: 'stackchan-dell-7400',
      displayName: 'StackChan (dell-7400 LAN)',
      lanUrl: 'http://192.168.1.50:18790',
      volume: 55,
      speechProvider: 'volcengine',
      activeSession: { sessionId: 's_live', alias: 'Live Session' },
      connectedHardware: [{ id: 'aa:bb:cc:dd:ee:ff', mode: 'idle', listening: false, lastSeenAt: new Date(now + 800).toISOString() }],
    },
  });
  const afterLiveUpdate = await handleGetDevices({ headers: ownerHeaders });
  assert.equal(afterLiveUpdate.status, 200);
  assert.equal(afterLiveUpdate.jsonBody.devices[0].volume, 55);
  assert.equal(afterLiveUpdate.jsonBody.devices[0].speechProvider, 'volcengine');
  assert.equal(afterLiveUpdate.jsonBody.devices[0].activeSession?.sessionId, 's_live');

  // Security: newly booted LAN relay with needsConfigRestore inherits ONLY non-privileged prefs (volume/speech/relayMode),
  // NEVER authorizedGrant or grant-backed computeBinding/activeSession from canonical StackChan
  const ownerSess = await store.createSession({ memberId: 'owner', hostId: 'dell-7400', title: 'Owner Secret Session' });
  await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan' },
    json: async () => ({ action: 'bind_session', payload: { sessionId: ownerSess.sessionId } }),
  });
  const hbNewRelay = await recordDeviceHeartbeat(store, {
    hostId: 'new-nuc',
    now: now + 1000,
    body: {
      deviceId: 'stackchan-new-nuc',
      role: 'relay',
      lanUrl: 'http://192.168.1.70:18790',
      needsConfigRestore: true,
    },
  });
  assert.equal(hbNewRelay.ok, true);
  assert.equal(hbNewRelay.restoreConfig?.volume, 55);
  assert.equal(hbNewRelay.restoreConfig?.activeSession, undefined);
  assert.equal(hbNewRelay.restoreConfig?.computeBinding, undefined);
  const newRelaySnap = (await store.getDeviceRegistry()).value.devices['stackchan-new-nuc'];
  assert.equal(newRelaySnap.authorizedGrant, null);
});

test('host-session Werewolf tool flow creates game, binds StackChan with scoped authorizedGame, and revokes on unbind', async (t) => {
  const { handleCreateGame, handleGetGame } = require('../src/functions/games');
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  const prevHostTokens = process.env.HUB_HOST_TOKENS_JSON;
  process.env.HUB_SESSION_SECRET = 'werewolf-tool-secret-0123456789';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', displayName: 'Owner', role: 'owner', passcode: 'pass' },
    { memberId: 'kid', displayName: 'Kid', role: 'member', passcode: 'pass2' },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'agent-host': 'tok-agent',
    'dell-relay': 'tok-relay',
  });
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET; else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON; else process.env.HUB_MEMBERS_JSON = prevMembers;
    if (prevHostTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON; else process.env.HUB_HOST_TOKENS_JSON = prevHostTokens;
  });

  const agentHeaders = { 'x-hub-host-token': 'tok-agent' };
  const relayHeaders = { 'x-hub-host-token': 'tok-relay' };
  const ownerSession = await store.createSession({ memberId: 'owner', hostId: 'agent-host', title: 'Voice Chat' });
  const kidSession = await store.createSession({ memberId: 'kid', hostId: 'agent-host', title: 'Kid Chat' });

  await recordDeviceHeartbeat(store, {
    hostId: 'dell-relay',
    body: { deviceId: 'stackchan-dell', displayName: 'StackChan (dell LAN)', kind: 'stackchan', role: 'relay', lanUrl: 'http://192.168.1.50:18790' },
  });

  // 1. Agent host creates a Werewolf game on behalf of owner's session
  const created = await handleCreateGame({
    headers: agentHeaders,
    json: async () => ({ sessionId: ownerSession.sessionId, gameType: 'werewolf', playMode: 'play' }),
  });
  assert.equal(created.status, 201);
  const gameId = created.jsonBody.game.gameId;
  assert.ok(gameId);

  // 2. Relay host cannot read the game before bind_werewolf
  const beforeBind = await handleGetGame({
    headers: relayHeaders,
    params: { gameId },
    url: `http://localhost/api/games/${gameId}`,
  });
  assert.equal(beforeBind.status, 401);

  // 3. Kid's session cannot bind Owner's game to StackChan (ACL enforced)
  await store.saveAgentNode({ agentId: 'dell-relay', displayName: 'Dell Relay', allowedMembers: ['kid'] });
  const kidBindDenied = await handlePostDeviceCommand({
    headers: agentHeaders,
    params: { deviceId: 'stackchan-dell' },
    json: async () => ({ sessionId: kidSession.sessionId, action: 'bind_werewolf', payload: { gameId } }),
  });
  assert.equal(kidBindDenied.status, 403);

  // 4. Owner's session binds StackChan to the Werewolf game -> grants scoped authorizedGame
  const bindRes = await handlePostDeviceCommand({
    headers: agentHeaders,
    params: { deviceId: 'stackchan-dell' },
    json: async () => ({ sessionId: ownerSession.sessionId, action: 'bind_werewolf', payload: { gameId, autoStep: true } }),
  });
  assert.equal(bindRes.status, 202);

  // 5. Relay host can now poll GET /api/games/{gameId}, but NOT another game
  const afterBind = await handleGetGame({
    headers: relayHeaders,
    params: { gameId },
    url: `http://localhost/api/games/${gameId}`,
  });
  assert.equal(afterBind.status, 200);
  assert.equal(afterBind.jsonBody.game.gameId, gameId);

  const otherCreated = await handleCreateGame({
    headers: agentHeaders,
    json: async () => ({ sessionId: ownerSession.sessionId, gameType: 'werewolf', playMode: 'spectate' }),
  });
  const otherDenied = await handleGetGame({
    headers: relayHeaders,
    params: { gameId: otherCreated.jsonBody.game.gameId },
    url: `http://localhost/api/games/${otherCreated.jsonBody.game.gameId}`,
  });
  assert.equal(otherDenied.status, 401);

  // 6. unbind_werewolf revokes scoped game access across canonical device and sibling relays even if target switches
  await recordDeviceHeartbeat(store, {
    hostId: 'agent-host',
    body: { deviceId: 'stackchan', displayName: 'StackChan', kind: 'stackchan', role: 'device' },
  });
  const unbindViaCanonical = await handlePostDeviceCommand({
    headers: agentHeaders,
    params: { deviceId: 'stackchan' },
    json: async () => ({ sessionId: ownerSession.sessionId, action: 'unbind_werewolf', payload: {} }),
  });
  assert.equal(unbindViaCanonical.status, 202);
  const afterUnbind = await handleGetGame({
    headers: relayHeaders,
    params: { gameId },
    url: `http://localhost/api/games/${gameId}`,
  });
  assert.equal(afterUnbind.status, 401);
});

test('capture_photo grants single-session attachment upload and round-trips commandResults via GET /commands/{commandId}', async (t) => {
  const { handleGetDeviceCommandResult } = require('../src/functions/devices');
  const { handleUploadAttachment } = require('../src/functions/attachments');
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  const prevHostTokens = process.env.HUB_HOST_TOKENS_JSON;
  process.env.HUB_SESSION_SECRET = 'camera-mcp-secret-0123456789abcdef';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', displayName: 'Owner', role: 'owner', passcode: 'pass' },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'agent-host': 'tok-agent',
    'dell-relay': 'tok-relay',
  });
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET; else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON; else process.env.HUB_MEMBERS_JSON = prevMembers;
    if (prevHostTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON; else process.env.HUB_HOST_TOKENS_JSON = prevHostTokens;
  });

  const agentHeaders = { 'x-hub-host-token': 'tok-agent' };
  const relayHeaders = { 'x-hub-host-token': 'tok-relay' };
  const targetSession = await store.createSession({ memberId: 'owner', hostId: 'agent-host', title: 'Desk Check' });
  const otherSession = await store.createSession({ memberId: 'owner', hostId: 'agent-host', title: 'Other Chat' });

  await recordDeviceHeartbeat(store, {
    hostId: 'dell-relay',
    body: { deviceId: 'stackchan-dell', displayName: 'StackChan (dell LAN)', kind: 'stackchan', role: 'relay', lanUrl: 'http://192.168.1.50:18790' },
  });

  // Before capture_photo, unbound relay cannot upload to targetSession
  const jpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]).toString('base64');
  const deniedBefore = await handleUploadAttachment({
    headers: relayHeaders,
    params: { sessionId: targetSession.sessionId },
    json: async () => ({ filename: 'photo.jpg', mime: 'image/jpeg', dataBase64: jpegBase64 }),
  });
  assert.equal(deniedBefore.status, 403);

  // Dispatch capture_photo from agent-host for targetSession
  const cmdRes = await handlePostDeviceCommand({
    headers: agentHeaders,
    params: { deviceId: 'stackchan-dell' },
    json: async () => ({ sessionId: targetSession.sessionId, action: 'capture_photo', payload: { question: 'desk' } }),
  });
  assert.equal(cmdRes.status, 202);
  const commandId = cmdRes.jsonBody.command.commandId;

  // Status starts as pending
  const pendingRes = await handleGetDeviceCommandResult({
    headers: agentHeaders,
    params: { deviceId: 'stackchan-dell', commandId },
    url: `http://localhost/api/devices/stackchan-dell/commands/${commandId}?sessionId=${targetSession.sessionId}`,
  });
  assert.equal(pendingRes.status, 200);
  assert.equal(pendingRes.jsonBody.status, 'pending');

  // Relay drains command -> status becomes in_progress
  const hbDrain = await handlePostDeviceHeartbeat({
    headers: relayHeaders,
    json: async () => ({ deviceId: 'stackchan-dell', role: 'relay', lanUrl: 'http://192.168.1.50:18790' }),
  });
  assert.equal(hbDrain.status, 200);
  assert.equal(hbDrain.jsonBody.commands.length, 1);
  assert.equal(hbDrain.jsonBody.commands[0].commandId, commandId);

  const inProgressRes = await handleGetDeviceCommandResult({
    headers: agentHeaders,
    params: { deviceId: 'stackchan-dell', commandId },
    url: `http://localhost/api/devices/stackchan-dell/commands/${commandId}?sessionId=${targetSession.sessionId}`,
  });
  assert.equal(inProgressRes.status, 200);
  assert.equal(inProgressRes.jsonBody.status, 'in_progress');

  // Relay can upload JPEG to targetSession (via captureUploadGrant), but NOT to otherSession
  const otherDenied = await handleUploadAttachment({
    headers: relayHeaders,
    params: { sessionId: otherSession.sessionId },
    json: async () => ({ filename: 'photo.jpg', mime: 'image/jpeg', dataBase64: jpegBase64 }),
  });
  assert.equal(otherDenied.status, 403);

  const uploadOk = await handleUploadAttachment({
    headers: relayHeaders,
    params: { sessionId: targetSession.sessionId },
    json: async () => ({ filename: 'desk.jpg', mime: 'image/jpeg', dataBase64: jpegBase64 }),
  });
  assert.equal(uploadOk.status, 201);
  assert.match(uploadOk.jsonBody.url, /^\/api\/attachments\/owner\//);

  // Relay reports commandResults in follow-up heartbeat -> GET /commands/{commandId} returns completed + attachments
  const hbAck = await handlePostDeviceHeartbeat({
    headers: relayHeaders,
    json: async () => ({
      deviceId: 'stackchan-dell',
      role: 'relay',
      lanUrl: 'http://192.168.1.50:18790',
      commandResults: [{
        commandId,
        action: 'capture_photo',
        ok: true,
        frameCount: 1,
        turnPosted: false,
        sessionId: targetSession.sessionId,
        attachments: [
          { attachmentId: uploadOk.jsonBody.attachmentId, filename: 'desk.jpg', mime: 'image/jpeg', size: 8, url: uploadOk.jsonBody.url },
          { url: '/api/attachments/owner/invalid-size', size: -1 },
        ],
      }],
    }),
  });
  assert.equal(hbAck.status, 200);

  const doneRes = await handleGetDeviceCommandResult({
    headers: agentHeaders,
    params: { deviceId: 'stackchan-dell', commandId },
    url: `http://localhost/api/devices/stackchan-dell/commands/${commandId}?sessionId=${targetSession.sessionId}`,
  });
  assert.equal(doneRes.status, 200);
  assert.equal(doneRes.jsonBody.status, 'completed');
  assert.equal(doneRes.jsonBody.result.ok, true);
  assert.equal(doneRes.jsonBody.result.frameCount, 1);
  assert.equal(doneRes.jsonBody.result.turnPosted, false);
  assert.equal(doneRes.jsonBody.result.attachments.length, 1);
  assert.equal(doneRes.jsonBody.result.attachments[0].url, uploadOk.jsonBody.url);
});

test('camera result sanitization preserves a boolean turnPosted but does not coerce untrusted values', () => {
  const { sanitizeCommandResultsInput } = require('../src/lib/deviceCommandResults');
  const [posted, malformed] = sanitizeCommandResultsInput([
    { commandId: 'cmd_posted', action: 'capture_photo', result: { turnPosted: true } },
    { commandId: 'cmd_malformed', action: 'capture_photo', turnPosted: 'false' },
  ]);
  assert.equal(posted.turnPosted, true);
  assert.equal(Object.hasOwn(malformed, 'turnPosted'), false);
});

test('sanitizeDeviceTelemetry validates bounded counters/lastTurn, heartbeat persists it, and projectLogicalDevices exposes active relay telemetry', async () => {
  assert.equal(sanitizeDeviceTelemetry(null), null);
  assert.equal(sanitizeDeviceTelemetry('bad'), null);
  assert.equal(sanitizeDeviceTelemetry([]), null);
  assert.equal(sanitizeDeviceTelemetry({}), null);
  assert.equal(sanitizeDeviceTelemetry({ turns: -1, sttErrors: 'nope', lastTurn: { sttMs: -5 } }), null);

  const sanitized = sanitizeDeviceTelemetry({
    turns: 7.9,
    sttErrors: 1,
    ttsErrors: -2,
    overlaps: 3,
    disconnects: 2,
    lastTurn: {
      sttMs: 245.4,
      ttfaMs: 610,
      totalMs: 1850,
      sttBytes: 32768,
      ok: true,
      updatedAt: '2026-12-28T04:00:00.000Z',
    },
  });
  assert.deepEqual(sanitized, {
    turns: 7,
    sttErrors: 1,
    ttsErrors: 0,
    overlaps: 3,
    disconnects: 2,
    lastTurn: {
      sttMs: 245,
      ttfaMs: 610,
      totalMs: 1850,
      sttBytes: 32768,
      ok: true,
      updatedAt: '2026-12-28T04:00:00.000Z',
    },
  });

  const store = new MemoryStore();
  const now = Date.parse('2026-12-28T04:05:00.000Z');
  await recordDeviceHeartbeat(store, {
    hostId: 'cloud-host',
    now,
    body: {
      deviceId: 'stackchan',
      displayName: 'StackChan',
      kind: 'stackchan',
      role: 'device',
      telemetry: { turns: 1, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, lastTurn: null },
    },
  });
  const relayTelemetry = {
    turns: 4,
    sttErrors: 1,
    ttsErrors: 0,
    overlaps: 2,
    disconnects: 1,
    lastTurn: { sttMs: 180, ttfaMs: null, totalMs: 1200, sttBytes: 16000, ok: true, updatedAt: '2026-12-28T04:04:50.000Z' },
  };
  const hb = await recordDeviceHeartbeat(store, {
    hostId: 'dell-relay',
    now,
    body: {
      deviceId: 'stackchan-dell',
      displayName: 'StackChan (dell LAN)',
      kind: 'stackchan',
      role: 'relay',
      lanUrl: 'http://192.168.1.50:18790',
      connectedHardware: [{ deviceId: 'esp32-1', mode: 'auto', listening: false, lastSeenAt: new Date(now).toISOString() }],
      telemetry: relayTelemetry,
    },
  });
  assert.equal(hb.ok, true);
  assert.deepEqual(hb.device.telemetry, relayTelemetry);

  const rawList = await listDevices(store, { now });
  const projected = projectLogicalDevices(rawList);
  assert.equal(projected.devices.length, 1);
  assert.equal(projected.devices[0].deviceId, 'stackchan');
  assert.deepEqual(projected.devices[0].telemetry, relayTelemetry);
});

test('heartbeat and projection preserve rich E2E telemetry & diagnostics while stripping raw PII fields', async () => {
  const store = new MemoryStore();
  const now = Date.parse('2026-12-28T05:00:00.000Z');
  const playback = {
    preTtsWaitMs: 610, fallbackSynthWaitMs: 220,
    sentenceFirstWaitMs: [220, 290], ttsSentenceFirstMaxMs: 290,
    interSentenceGapsMs: [180], ttsMaxInterSentenceGapMs: 180, ttsTotalInterSentenceGapMs: 180,
    interSentenceSynthWaitMaxMs: 170, interSentenceLlmWaitMaxMs: 10,
    ttsUnderruns: 1, ttsPrefetchCount: 1, ttsPrefetchHits: 0,
    streamSuppressed: true, streamSuppressedByTool: true, streamSuppressCount: 2, streamToolSuppressCount: 1, streamSuppressReason: 'tool', pauseDiagnosis: 'mixed',
  };
  const hb = await recordDeviceHeartbeat(store, {
    hostId: 'dell-relay',
    now,
    body: {
      deviceId: 'stackchan-dell',
      displayName: 'StackChan (dell LAN)',
      kind: 'stackchan',
      role: 'relay',
      lanUrl: 'http://192.168.1.50:18790',
      connectedHardware: [{ deviceId: 'esp32-1', mode: 'auto', listening: false, lastSeenAt: new Date(now).toISOString() }],
      telemetry: {
        turns: 3,
        sttErrors: 0,
        ttsErrors: 0,
        overlaps: 0,
        disconnects: 0,
        lastTurn: {
          sttMs: 210,
          ttfaMs: 820,
          totalMs: 1940,
          sttBytes: 32044,
          ok: true,
          updatedAt: '2026-12-28T04:59:55.000Z',
          asrProvider: 'volcengine',
          asrModel: 'seed-asr-2.0',
          asrUsedStreaming: true,
          ttsProvider: 'volcengine',
          model: 'gpt-5-mini',
          speedPreset: 'fast',
          executionMode: 'no_tools',
          reasoningEffort: 'none',
          denoiseMs: 12,
          agentTtftMs: 360,
          agentTotalMs: 980,
          ttsFirstMs: 220,
          ttsTotalMs: 750,
          toolCalls: 1,
          streamed: true,
          spokenSentences: 2,
          ...playback,
          secretPrompt: 'MUST_BE_STRIPPED',
        },
        noiseFiltered: 4,
      },
      diagnostics: {
        audioFrontend: { highpassHz: 80, denoiseAvailable: true, denoiseBackend: 'gtcrn', vadAvailable: true, vadBackend: 'silero' },
        e2eTelemetry: {
          total: 3,
          ok: 3,
          failed: 0,
          streamedCount: 2,
          toolTurnCount: 1,
          streamSuppressedCount: 1, streamSuppressedByToolCount: 1, streamSuppressCount: 2, playbackStallCount: 1,
          streamToolSuppressCount: 1, ttsUnderrunsTotal: 1,
          pauseBreakdown: { mixed: 1, not_a_diagnosis: 99 },
          ttsPrefetchCount: 1, ttsPrefetchHits: 0,
          series: {
            denoiseMs: { count: 3, p50: 12, p90: 18, avg: 13 },
            sttMs: { count: 3, p50: 210, p90: 320, avg: 230 },
            agentTtftMs: { count: 3, p50: 360, p90: 540, avg: 410 },
            agentTotalMs: { count: 3, p50: 980, p90: 1450, avg: 1080 },
            ttsFirstMs: { count: 3, p50: 220, p90: 310, avg: 240 },
            ttfaMs: { count: 3, p50: 820, p90: 1200, avg: 900 },
            totalMs: { count: 3, p50: 1940, p90: 2600, avg: 2100 },
            preTtsWaitMs: { count: 1, p50: 610, p90: 610, avg: 610 },
          },
          byModel: {
            'gpt-5-mini': {
              model: 'gpt-5-mini',
              total: 3,
              ok: 3,
              failed: 0,
              agentTtftMs: { count: 3, p50: 360, p90: 540, avg: 410 },
              agentTotalMs: { count: 3, p50: 980, p90: 1450, avg: 1080 },
              ttfaMs: { count: 3, p50: 820, p90: 1200, avg: 900 },
              totalMs: { count: 3, p50: 1940, p90: 2600, avg: 2100 },
            },
          },
          byTtsProvider: {
            volcengine: {
              provider: 'volcengine',
              total: 3,
              ok: 3,
              failed: 0,
              streamedCount: 2,
              ttsFirstMs: { count: 3, p50: 220, p90: 310, avg: 240 },
              ttsTotalMs: { count: 3, p50: 750, p90: 990, avg: 800 },
            },
          },
          byPreset: {
            fast: {
              preset: 'fast',
              total: 2,
              ok: 2,
              failed: 0,
              sttMs: { count: 2, p50: 190, p90: 220, avg: 205 },
              agentTtftMs: { count: 2, p50: 310, p90: 390, avg: 350 },
              agentTotalMs: { count: 2, p50: 820, p90: 960, avg: 890 },
              ttsFirstMs: { count: 2, p50: 210, p90: 250, avg: 230 },
              ttfaMs: { count: 2, p50: 720, p90: 840, avg: 780 },
              totalMs: { count: 2, p50: 1620, p90: 1850, avg: 1735 },
              rawLeak: 'MUST_DROP',
            },
          },
          recent: [
            {
              ts: '2026-12-28T04:59:55.000Z',
              ok: true,
              asrProvider: 'volcengine',
              model: 'gpt-5-mini',
              speedPreset: 'fast',
              executionMode: 'no_tools',
              reasoningEffort: 'none',
              ttsProvider: 'volcengine',
              sttMs: 210,
              agentTtftMs: 360,
              agentTotalMs: 980,
              ttsFirstMs: 220,
              ttfaMs: 820,
              totalMs: 1940,
              ...playback,
              rawTranscript: 'SHOULD_NOT_SURVIVE',
            },
          ],
        },
      },
    },
  });
  assert.equal(hb.ok, true);
  const rawList = await listDevices(store, { now });
  const projected = projectLogicalDevices(rawList);
  const dev = projected.devices[0];
  assert.equal(dev.telemetry.noiseFiltered, 4);
  assert.equal(dev.telemetry.lastTurn.ttfaMs, 820);
  assert.equal(dev.telemetry.lastTurn.agentTtftMs, 360);
  assert.equal(dev.telemetry.lastTurn.ttsFirstMs, 220);
  assert.equal(dev.telemetry.lastTurn.model, 'gpt-5-mini');
  assert.equal(dev.telemetry.lastTurn.speedPreset, 'fast');
  assert.equal(dev.telemetry.lastTurn.executionMode, 'no_tools');
  assert.equal(dev.telemetry.lastTurn.reasoningEffort, 'none');
  assert.equal('secretPrompt' in dev.telemetry.lastTurn, false);
  assert.equal(dev.diagnostics.e2eTelemetry.series.ttfaMs.p50, 820);
  assert.equal(dev.diagnostics.e2eTelemetry.series.preTtsWaitMs.p50, 610);
  assert.equal(dev.diagnostics.e2eTelemetry.streamSuppressedByToolCount, 1);
  assert.equal(dev.diagnostics.e2eTelemetry.streamToolSuppressCount, 1);
  assert.equal(dev.diagnostics.e2eTelemetry.ttsUnderrunsTotal, 1);
  assert.deepEqual(dev.diagnostics.e2eTelemetry.pauseBreakdown, { mixed: 1 });
  for (const [key, value] of Object.entries(playback)) {
    assert.deepEqual(dev.telemetry.lastTurn[key], value, `lastTurn.${key}`);
    assert.deepEqual(dev.diagnostics.e2eTelemetry.recent[0][key], value, `recent.${key}`);
  }
  assert.equal(dev.diagnostics.e2eTelemetry.byModel['gpt-5-mini'].total, 3);
  assert.equal(dev.diagnostics.e2eTelemetry.byTtsProvider.volcengine.streamedCount, 2);
  assert.equal(dev.diagnostics.e2eTelemetry.byPreset.fast.ttfaMs.p50, 720);
  assert.equal('rawLeak' in dev.diagnostics.e2eTelemetry.byPreset.fast, false);
  assert.equal(dev.diagnostics.e2eTelemetry.recent.length, 1);
  assert.equal(dev.diagnostics.e2eTelemetry.recent[0].speedPreset, 'fast');
  assert.equal(dev.diagnostics.e2eTelemetry.recent[0].executionMode, 'no_tools');
  assert.equal(dev.diagnostics.e2eTelemetry.recent[0].reasoningEffort, 'none');
  assert.equal('rawTranscript' in dev.diagnostics.e2eTelemetry.recent[0], false);

  // Verify get_diagnostics RPC commandResults preserve sanitized e2eTelemetry and strip raw PII
  const { handleGetDeviceCommandResult } = require('../src/functions/devices');
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  const prevHostTokens = process.env.HUB_HOST_TOKENS_JSON;
  process.env.HUB_SESSION_SECRET = 'diag-e2e-rpc-secret-0123456789abcd';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', displayName: 'Owner', role: 'owner', passcode: 'pass' }]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'dell-relay': 'tok-relay', 'agent-host': 'tok-agent' });
  resetStoreForTest(store);
  try {
    const ownerSession = await store.createSession({ memberId: 'owner', hostId: 'agent-host', title: 'Diag Check' });
    const cmdRes = await handlePostDeviceCommand({
      headers: { 'x-hub-host-token': 'tok-agent' },
      params: { deviceId: 'stackchan-dell' },
      json: async () => ({ sessionId: ownerSession.sessionId, action: 'get_diagnostics', payload: { asrLimit: 5, logLimit: 5, sections: ['audio', 'e2e', 'logs', 'e2e'] } }),
    });
    assert.equal(cmdRes.status, 202);
    assert.deepEqual(cmdRes.jsonBody.command.payload.sections, ['audio', 'e2e', 'logs']);
    const commandId = cmdRes.jsonBody.command.commandId;
    await handlePostDeviceHeartbeat({
      headers: { 'x-hub-host-token': 'tok-relay' },
      json: async () => ({
        deviceId: 'stackchan-dell',
        role: 'relay',
        lanUrl: 'http://192.168.1.50:18790',
        commandResults: [{
          commandId,
          action: 'get_diagnostics',
          ok: true,
          diagnostics: {
            audioFrontend: { highpassHz: 80, denoiseAvailable: true, denoiseBackend: 'gtcrn', vadAvailable: true, vadBackend: 'silero' },
            e2eTelemetry: {
              summary: {
                total: 2, ok: 2, failed: 0, streamedCount: 1, toolTurnCount: 1,
                series: { ttfaMs: { count: 2, p50: 780, p90: 1120, avg: 950 } },
                byModel: { 'gpt-5-mini': { model: 'gpt-5-mini', total: 2, ok: 2, failed: 0 } },
                byTtsProvider: { volcengine: { provider: 'volcengine', total: 2, ok: 2, failed: 0, streamedCount: 1 } },
                byPreset: { fast: { preset: 'fast', total: 2, ok: 2, failed: 0, ttfaMs: { count: 2, p50: 780, p90: 960, avg: 870 } } },
                recent: [{ ts: '2026-12-28T04:59:55.000Z', ok: true, model: 'gpt-5-mini', speedPreset: 'fast', executionMode: 'no_tools', reasoningEffort: 'none', ttfaMs: 780, rawPrompt: 'STRIP_ME' }],
              },
              recent: [{ ts: '2026-12-28T04:59:55.000Z', ok: true, model: 'gpt-5-mini', speedPreset: 'fast', ttfaMs: 780, secretReply: 'STRIP_ME_TOO' }],
            },
            recentLogs: [{ ts: '2026-12-28T04:59:55.000Z', level: 'info', message: 'turn ok' }],
          },
        }],
      }),
    });
    const diagRes = await handleGetDeviceCommandResult({
      headers: { 'x-hub-host-token': 'tok-agent' },
      params: { deviceId: 'stackchan-dell', commandId },
      url: `http://localhost/api/devices/stackchan-dell/commands/${commandId}?sessionId=${ownerSession.sessionId}`,
    });
    assert.equal(diagRes.status, 200);
    assert.equal(diagRes.jsonBody.status, 'completed');
    assert.equal(diagRes.jsonBody.result.diagnostics.e2eTelemetry.summary.total, 2);
    assert.equal(diagRes.jsonBody.result.diagnostics.e2eTelemetry.summary.series.ttfaMs.p50, 780);
    assert.equal(diagRes.jsonBody.result.diagnostics.e2eTelemetry.summary.byPreset.fast.ttfaMs.p50, 780);
    assert.equal(diagRes.jsonBody.result.diagnostics.e2eTelemetry.summary.recent[0].speedPreset, 'fast');
    assert.equal('rawPrompt' in diagRes.jsonBody.result.diagnostics.e2eTelemetry.summary.recent[0], false);
    assert.equal(diagRes.jsonBody.result.diagnostics.e2eTelemetry.recent.length, 1);
    assert.equal(diagRes.jsonBody.result.diagnostics.e2eTelemetry.recent[0].speedPreset, 'fast');
    assert.equal('secretReply' in diagRes.jsonBody.result.diagnostics.e2eTelemetry.recent[0], false);
  } finally {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET; else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON; else process.env.HUB_MEMBERS_JSON = prevMembers;
    if (prevHostTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON; else process.env.HUB_HOST_TOKENS_JSON = prevHostTokens;
  }
});

test('sanitizeDeviceDiagnostics preserves bounded voiceprint detail without carrying over text or unknown fields', () => {
  const { sanitizeDeviceDiagnostics } = require('../src/lib/deviceRelayProjection');
  const trusted = {
    name: 'Incorrect dominant name', at: '2026-12-29T08:05:00Z', matched: true, multiSpeaker: true,
    reason: 'multi_speaker', effectiveMinScore: 0.44, minScore: 0.48, score: 0.59,
    speakers: [
      { name: ' Da\u0000d ', startMs: 200, endMs: 1600, durationMs: 1400, segmentsCount: 1, score: 0.64127, secret: 'must strip' },
      { name: 'Kid', startMs: 1900, endMs: 3400, durationMs: 1500, segmentsCount: 1, score: 0.59 },
    ],
    segments: [
      { startMs: 200, endMs: 1600, matched: true, speakerName: 'Dad', score: 0.64127, reason: 'matched', text: 'transcript' },
      { startMs: 1900, endMs: 3400, matched: 'true', speakerName: 'Kid', score: 2, reason: 'invalid_reason' },
      { startMs: -1, endMs: 900, matched: true, speakerName: 'Invalid start' },
      { startMs: 10, endMs: 45_001, matched: true, speakerName: 'Invalid end' },
      { startMs: 28_000, endMs: 35_000, matched: true, speakerName: 'Dad', score: 0.66, reason: 'matched' },
      Object.create({ startMs: 5, endMs: 19, speakerName: 'Inherited speaker' }),
      JSON.parse('{"startMs":3500,"endMs":4000,"matched":false,"__proto__":{"polluted":true}}'),
    ],
  };
  const projected = sanitizeDeviceDiagnostics({ lastDiagnostics: {
    lastSpeaker: trusted, recentSpeakers: [null, { ...trusted, at: 'invalid' }, ...Array(9).fill(trusted)],
  } }).lastDiagnostics;
  assert.equal(projected.lastSpeaker.name, '');
  assert.equal(projected.lastSpeaker.multiSpeaker, true);
  assert.equal(projected.lastSpeaker.reason, 'multi_speaker');
  assert.equal(projected.lastSpeaker.effectiveMinScore, 0.44);
  assert.deepEqual(projected.lastSpeaker.speakers[0], {
    name: 'Da d', startMs: 200, endMs: 1600, durationMs: 1400, segmentsCount: 1, score: 0.6413,
  });
  assert.deepEqual(projected.lastSpeaker.segments[0], {
    startMs: 200, endMs: 1600, durationMs: 1400, matched: true, speakerName: 'Dad', score: 0.6413, reason: 'matched',
  });
  assert.equal(projected.lastSpeaker.segments[1].score, null);
  assert.equal(projected.lastSpeaker.segments[1].matched, false);
  assert.equal(projected.lastSpeaker.segments[1].speakerName, '');
  assert.equal(projected.lastSpeaker.segments.length, 4);
  assert.equal(projected.lastSpeaker.segments[2].endMs, 35_000);
  assert.equal(projected.recentSpeakers.length, 8);
  assert.deepEqual(projected.recentSpeakers[0], projected.lastSpeaker);
  assert.doesNotMatch(JSON.stringify(projected), /must strip|transcript|Inherited|__proto__|polluted|invalid_reason/);
});

test('sanitizeDeviceDiagnostics preserves structured non-clobbering lastSttError, lastTtsError, and lastTurnError alongside lastError', async () => {
  const { sanitizeDeviceDiagnostics } = require('../src/lib/deviceRelayProjection');
  const now = Date.parse('2026-12-28T05:00:00.000Z');
  const store = new MemoryStore();

  const rawDiagnostics = {
    lastDiagnostics: {
      lastSttAt: '2026-12-28T04:59:10.000Z',
      lastVadReason: 'silence',
      lastVadMethod: 'silero',
      lastDenoiseMs: 12,
      lastError: 'legacy summary error',
      lastSttError: {
        stage: 'stt',
        provider: 'azure',
        status: 502,
        upstreamStatus: 401,
        code: 'SPEECH_UPSTREAM_ERROR',
        message: 'Azure Fast STT HTTP 401',
        userMessage: '语音识别密钥无效',
        hint: '请前往设置检查 Azure Speech 密钥',
        at: '2026-12-28T04:59:10.000Z',
        extraIgnored: 'should-not-pass',
      },
      lastTtsError: {
        stage: 'tts',
        provider: 'volcengine',
        status: 503,
        upstreamStatus: 403,
        code: '45000030',
        message: 'resource not granted',
        userMessage: '未开通火山大模型 TTS',
        hint: '请切换 Azure TTS',
        at: '2026-12-28T04:59:20.000Z',
      },
      lastTurnError: 'turn timed out after 30s',
    },
  };

  const sanitized = sanitizeDeviceDiagnostics(rawDiagnostics);
  assert.equal(sanitized.lastDiagnostics.lastError, 'legacy summary error');
  assert.deepEqual(sanitized.lastDiagnostics.lastSttError, {
    stage: 'stt',
    provider: 'azure',
    status: 502,
    upstreamStatus: 401,
    code: 'SPEECH_UPSTREAM_ERROR',
    message: 'Azure Fast STT HTTP 401',
    userMessage: '语音识别密钥无效',
    hint: '请前往设置检查 Azure Speech 密钥',
    at: '2026-12-28T04:59:10.000Z',
  });
  assert.deepEqual(sanitized.lastDiagnostics.lastTtsError, {
    stage: 'tts',
    provider: 'volcengine',
    status: 503,
    upstreamStatus: 403,
    code: '45000030',
    message: 'resource not granted',
    userMessage: '未开通火山大模型 TTS',
    hint: '请切换 Azure TTS',
    at: '2026-12-28T04:59:20.000Z',
  });
  assert.equal(sanitized.lastDiagnostics.lastTurnError, 'turn timed out after 30s');

  // Verify roundtrip via heartbeat + projectLogicalDevices
  await recordDeviceHeartbeat(store, {
    hostId: 'dell-relay',
    now,
    body: {
      deviceId: 'stackchan-dell',
      displayName: 'StackChan (dell LAN)',
      kind: 'stackchan',
      role: 'relay',
      lanUrl: 'http://192.168.1.50:18790',
      connectedHardware: [{ id: 'esp32-1', mode: 'auto', listening: false, lastSeenAt: new Date(now).toISOString() }],
      diagnostics: rawDiagnostics,
    },
  });
  const projected = projectLogicalDevices(await listDevices(store, { now }));
  assert.deepEqual(projected.devices[0].diagnostics.lastDiagnostics.lastSttError, sanitized.lastDiagnostics.lastSttError);
  assert.deepEqual(projected.devices[0].diagnostics.lastDiagnostics.lastTtsError, sanitized.lastDiagnostics.lastTtsError);
  assert.equal(projected.devices[0].diagnostics.lastDiagnostics.lastTurnError, 'turn timed out after 30s');
});

test('bind_compute speedPreset validates, round-trips through desiredConfig/heartbeat/GET /api/devices, and preserves authorizedGrant.toolPolicy', async (t) => {
  const { getDeviceAuthorizedGrant, ALLOWED_SPEED_PRESETS } = require('../src/lib/deviceRegistry');
  const { clampDeviceGatewayExecutionMode } = require('../src/lib/deviceGatewayAuth');
  const env = {
    HUB_SESSION_SECRET: 'test-only-speed-preset-secret',
    HUB_MEMBERS_JSON: JSON.stringify([{ role: 'owner', memberId: 'owner' }]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({ 'sc-host': 'sc-host-token' }),
  };
  for (const [key, value] of Object.entries(env)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => (prev === undefined ? delete process.env[key] : (process.env[key] = prev)));
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());

  assert.deepEqual(ALLOWED_SPEED_PRESETS, ['', 'fast', 'balanced', 'deep']);

  const ownerHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const hostHeaders = { 'x-hub-host-id': 'sc-host', 'x-hub-host-token': 'sc-host-token' };

  // Register device
  assert.equal((await handlePostDeviceHeartbeat({
    headers: hostHeaders,
    json: async () => ({ displayName: 'Speed Bot' }),
  })).status, 200);

  // Reject invalid speedPreset values with HTTP 400
  for (const badPreset of ['turbo', 'ultra', 123, true]) {
    const badRes = await handlePostDeviceCommand({
      headers: ownerHeaders,
      params: { deviceId: 'sc-host' },
      json: async () => ({ action: 'bind_compute', payload: { hostId: 'home-dsh', speedPreset: badPreset } }),
    });
    assert.equal(badRes.status, 400);
    assert.equal(badRes.jsonBody.error, 'speedPreset must be one of: fast, balanced, deep.');
  }

  // Accept all valid speedPreset values ('fast', 'balanced', 'deep', '') with case/whitespace normalization
  for (const [input, expected] of [['fast', 'fast'], ['  BALANCED ', 'balanced'], ['deep', 'deep'], ['', '']]) {
    const res = await handlePostDeviceCommand({
      headers: ownerHeaders,
      params: { deviceId: 'sc-host' },
      json: async () => ({ action: 'bind_compute', payload: { hostId: 'home-dsh', sessionId: '', speedPreset: input } }),
    });
    assert.equal(res.status, 202);
    assert.equal(res.jsonBody.command.payload.speedPreset, expected);
  }

  // Clearing speedPreset via '' omits speedPreset from desiredConfig.computeBinding
  const hbCleared = await handlePostDeviceHeartbeat({
    headers: hostHeaders,
    json: async () => ({ needsConfigRestore: true, computeBinding: null }),
  });
  assert.equal(hbCleared.status, 200);
  assert.equal('speedPreset' in hbCleared.jsonBody.restoreConfig.computeBinding, false);
  assert.equal('speedPreset' in hbCleared.jsonBody.device.computeBinding, false);

  // Security boundary: bind_compute with speedPreset='fast' and default (omitted) toolPolicy keeps authorizedGrant.toolPolicy='safe_readonly'
  const fastSafeRes = await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'sc-host' },
    json: async () => ({
      action: 'bind_compute',
      payload: { hostId: 'home-dsh', sessionId: '', model: 'gpt-5.4-mini', reasoningEffort: 'low', speedPreset: 'fast' },
    }),
  });
  assert.equal(fastSafeRes.status, 202);
  const safeGrant = await getDeviceAuthorizedGrant(store, 'sc-host');
  assert.equal(safeGrant.toolPolicy, 'safe_readonly');
  assert.equal(clampDeviceGatewayExecutionMode('hitl', safeGrant), 'readonly');

  // Heartbeat attempting to self-elevate toolPolicy alongside speedPreset still projects authorizedGrant.toolPolicy='safe_readonly'
  const hbSpoof = await handlePostDeviceHeartbeat({
    headers: hostHeaders,
    json: async () => ({
      computeBinding: {
        hostId: 'home-dsh', sessionId: '', model: 'gpt-5.4-mini', reasoningEffort: 'low',
        toolPolicy: 'full_with_approval', speedPreset: 'fast',
      },
    }),
  });
  assert.equal(hbSpoof.status, 200);
  assert.equal(hbSpoof.jsonBody.device.toolPolicy, 'safe_readonly');
  assert.deepEqual(hbSpoof.jsonBody.device.computeBinding, {
    hostId: 'home-dsh', sessionId: '', model: 'gpt-5.4-mini', reasoningEffort: 'low', contextTier: '',
    toolPolicy: 'safe_readonly', speedPreset: 'fast',
  });

  // Invalid speedPreset reported via heartbeat is sanitized out while authorizedGrant.toolPolicy remains enforced
  const hbInvalidPreset = await handlePostDeviceHeartbeat({
    headers: hostHeaders,
    json: async () => ({
      computeBinding: { hostId: 'home-dsh', sessionId: '', model: 'gpt-5.4-mini', reasoningEffort: 'low', speedPreset: 'turbo' },
    }),
  });
  assert.equal(hbInvalidPreset.status, 200);
  assert.equal('speedPreset' in hbInvalidPreset.jsonBody.device.computeBinding, false);
  assert.equal(hbInvalidPreset.jsonBody.device.computeBinding.toolPolicy, 'safe_readonly');

  // Full round-trip: bind_compute with speedPreset='deep' + reasoningEffort='high' + toolPolicy='safe_readonly'
  const deepRes = await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'sc-host' },
    json: async () => ({
      action: 'bind_compute',
      payload: {
        hostId: 'home-dsh', sessionId: '', model: 'gemini-4-neon',
        reasoningEffort: 'high', contextTier: 'default', toolPolicy: 'safe_readonly', speedPreset: 'deep',
      },
    }),
  });
  assert.equal(deepRes.status, 202);
  const lockedGrant = await getDeviceAuthorizedGrant(store, 'sc-host');
  assert.equal(lockedGrant.toolPolicy, 'safe_readonly');
  assert.equal(clampDeviceGatewayExecutionMode('hitl', lockedGrant), 'readonly');

  // Cold-start restore via desiredConfig + heartbeat + GET /api/devices
  const hbRestore = await handlePostDeviceHeartbeat({
    headers: hostHeaders,
    json: async () => ({ needsConfigRestore: true, computeBinding: null }),
  });
  assert.equal(hbRestore.status, 200);
  assert.equal(hbRestore.jsonBody.commands.length, 1);
  assert.equal(hbRestore.jsonBody.commands[0].payload.speedPreset, 'deep');
  assert.deepEqual(hbRestore.jsonBody.restoreConfig.computeBinding, {
    hostId: 'home-dsh', sessionId: '', model: 'gemini-4-neon',
    reasoningEffort: 'high', contextTier: 'default', toolPolicy: 'safe_readonly', speedPreset: 'deep',
  });
  assert.deepEqual(hbRestore.jsonBody.device.computeBinding, {
    hostId: 'home-dsh', sessionId: '', model: 'gemini-4-neon',
    reasoningEffort: 'high', contextTier: 'default', toolPolicy: 'safe_readonly', speedPreset: 'deep',
  });

  const listRes = await handleGetDevices({ headers: ownerHeaders });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.jsonBody.devices.length, 1);
  assert.deepEqual(listRes.jsonBody.devices[0].computeBinding, {
    hostId: 'home-dsh', sessionId: '', model: 'gemini-4-neon',
    reasoningEffort: 'high', contextTier: 'default', toolPolicy: 'safe_readonly', speedPreset: 'deep',
  });
  assert.equal(listRes.jsonBody.devices[0].toolPolicy, 'safe_readonly');

  // Legacy fallback restore (pre-existing record without desiredConfig, even with legacy full_with_approval)
  // retains speedPreset and automatically coerces toolPolicy to safe_readonly
  const legacySnap = await store.getDeviceRegistry();
  delete legacySnap.value.devices['sc-host'].desiredConfig;
  legacySnap.value.devices['sc-host'].authorizedGrant.toolPolicy = 'full_with_approval';
  await store.saveDeviceRegistry(legacySnap.etag, legacySnap.value);
  const hbLegacy = await handlePostDeviceHeartbeat({
    headers: hostHeaders,
    json: async () => ({ needsConfigRestore: true, computeBinding: null }),
  });
  assert.equal(hbLegacy.status, 200);
  assert.equal(hbLegacy.jsonBody.restoreConfig?.computeBinding?.speedPreset, 'deep');
  assert.equal(hbLegacy.jsonBody.restoreConfig?.computeBinding?.reasoningEffort, 'high');
  assert.equal(hbLegacy.jsonBody.restoreConfig?.computeBinding?.toolPolicy, 'safe_readonly');
});

test('projectLogicalDevices prefers active LAN relay diagnostics, telemetry, and health when primary is online without hardware (Issue #1146)', () => {
  const nowIso = '2026-12-29T06:25:00.000Z';
  const cloudPrimary = {
    deviceId: 'stackchan',
    hostId: 'cloud-aca',
    displayName: 'StackChan',
    kind: 'stackchan',
    role: 'device',
    online: true,
    offlineAgeMs: 0,
    lastSeenAt: nowIso,
    connectedHardware: [],
    relayMode: 'lan',
    preferredRelayHostId: '',
    version: '0.1.0',
    bundleSha: 'cloud-sha',
    speechProvider: 'azure',
    asrProvider: 'azure',
    ttsProvider: 'azure',
    speechVoice: 'zh-CN-XiaoxiaoNeural',
    volume: 70,
    activeSession: { sessionId: 's_primary', alias: 'Main' },
    diagnostics: {
      audioFrontend: { highpassHz: 80, denoiseAvailable: false, denoiseBackend: 'highpass', vadAvailable: false, vadBackend: 'rms' },
    },
    telemetry: { turns: 0, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, lastTurn: null },
    asrHealth: { total: 0, ok: 0, failed: 0, consecutiveFailures: 0, lastProvider: 'azure', lastError: '' },
    updateStatus: { state: 'idle', currentSha: 'cloud-sha' },
    cachedFirmware: null,
  };
  const dellRelay = {
    deviceId: 'stackchan-dell-7400',
    hostId: 'dell-7400',
    displayName: 'StackChan (dell-7400 LAN)',
    kind: 'stackchan',
    role: 'relay',
    online: true,
    offlineAgeMs: 0,
    lastSeenAt: nowIso,
    lanUrl: 'http://192.168.31.150:18790',
    connectedHardware: [],
    version: '0.1.0',
    bundleSha: 'dell-sha',
    speechProvider: 'volcengine',
    asrProvider: 'volcengine',
    ttsProvider: 'volcengine',
    speechVoice: 'zh_female_cancan_mars_bigtts',
    volume: 80,
    diagnostics: {
      audioFrontend: { highpassHz: 80, denoiseAvailable: true, denoiseBackend: 'sherpa-onnx-gtcrn', vadAvailable: true, vadBackend: 'silero-onnx' },
    },
    telemetry: { turns: 12, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 1, noiseFiltered: 3, lastTurn: { sttMs: 410, ttfaMs: 1120, totalMs: 2350, ok: true } },
    asrHealth: { total: 12, ok: 12, failed: 0, consecutiveFailures: 0, lastProvider: 'volcengine', lastError: '' },
    updateStatus: { state: 'updated', currentSha: 'dell-sha' },
    cachedFirmware: { version: '1.6.2.8', sha256: 'a'.repeat(64), size: 2_000_000 },
  };
  const homePcRelay = {
    deviceId: 'stackchan-home-pc',
    hostId: 'home-pc',
    displayName: 'StackChan (home-pc LAN)',
    kind: 'stackchan',
    role: 'relay',
    online: true,
    offlineAgeMs: 0,
    lastSeenAt: nowIso,
    lanUrl: 'http://192.168.31.160:18790',
    connectedHardware: [],
    version: '0.1.0',
    bundleSha: 'homepc-sha',
    speechProvider: 'azure',
    volume: 0,
    diagnostics: {
      audioFrontend: { highpassHz: 80, denoiseAvailable: true, denoiseBackend: 'dpdfnet', vadAvailable: true, vadBackend: 'silero-onnx' },
    },
    telemetry: { turns: 5, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, lastTurn: null },
    asrHealth: { total: 5, ok: 5, failed: 0, consecutiveFailures: 0, lastProvider: 'azure', lastError: '' },
    updateStatus: { state: 'up_to_date', currentSha: 'homepc-sha' },
  };

  // 1. LAN mode + robot powered off + Cloud ACA online + dell-7400 online -> projects dell-7400 (activeRelay) diagnostics/telemetry/health
  const lanIdle = projectLogicalDevices([cloudPrimary, dellRelay, homePcRelay]);
  assert.equal(lanIdle.devices.length, 1);
  const scLan = lanIdle.devices[0];
  assert.equal(scLan.activeRelay?.relayId, 'stackchan-dell-7400');
  assert.equal(scLan.diagnostics.audioFrontend.denoiseAvailable, true);
  assert.equal(scLan.diagnostics.audioFrontend.denoiseBackend, 'sherpa-onnx-gtcrn');
  assert.equal(scLan.diagnostics.audioFrontend.vadAvailable, true);
  assert.equal(scLan.telemetry.turns, 12);
  assert.equal(scLan.telemetry.noiseFiltered, 3);
  assert.equal(scLan.asrHealth.lastProvider, 'volcengine');
  assert.equal(scLan.updateStatus.currentSha, 'dell-sha');
  assert.equal(scLan.bundleSha, 'dell-sha');
  assert.equal(scLan.speechProvider, 'volcengine');
  assert.equal(scLan.volume, 80);
  assert.equal(scLan.cachedFirmware?.version, '1.6.2.8');
  // Unset field on relay (activeSession) cleanly falls back to primary
  assert.deepEqual(scLan.activeSession, { sessionId: 's_primary', alias: 'Main' });

  // 2. LAN mode + preferredRelayHostId='home-pc' -> projects home-pc diagnostics & preserves volume=0 (mute)
  const prefLan = projectLogicalDevices([{ ...cloudPrimary, preferredRelayHostId: 'home-pc' }, dellRelay, homePcRelay]);
  assert.equal(prefLan.devices[0].activeRelay?.relayId, 'stackchan-home-pc');
  assert.equal(prefLan.devices[0].diagnostics.audioFrontend.denoiseBackend, 'dpdfnet');
  assert.equal(prefLan.devices[0].telemetry.turns, 5);
  assert.equal(prefLan.devices[0].volume, 0);

  // 3. Cloud mode + robot powered off + Cloud ACA online -> projects Cloud ACA diagnostics/telemetry (not LAN relay)
  const cloudMode = projectLogicalDevices([{ ...cloudPrimary, relayMode: 'cloud' }, dellRelay]);
  assert.equal(cloudMode.devices[0].activeRelay, null);
  assert.equal(cloudMode.devices[0].diagnostics.audioFrontend.denoiseAvailable, false);
  assert.equal(cloudMode.devices[0].telemetry.turns, 0);
  assert.equal(cloudMode.devices[0].updateStatus.currentSha, 'cloud-sha');

  // 4. LAN mode + robot connected directly to Cloud ACA (primaryHasLiveHw=true) -> projects Cloud ACA live diagnostics
  const cloudWithHw = projectLogicalDevices([
    { ...cloudPrimary, connectedHardware: [{ id: 'esp32-cloud', mode: 'auto', listening: false, lastSeenAt: nowIso }] },
    dellRelay,
  ]);
  assert.equal(cloudWithHw.devices[0].diagnostics.audioFrontend.denoiseAvailable, false);
  assert.equal(cloudWithHw.devices[0].telemetry.turns, 0);

  // 5. LAN mode + all LAN relays offline + Cloud ACA online -> falls back to Cloud ACA diagnostics
  const relaysOffline = projectLogicalDevices([cloudPrimary, { ...dellRelay, online: false, offlineAgeMs: 120_000 }]);
  assert.equal(relaysOffline.devices[0].activeRelay, null);
  assert.equal(relaysOffline.devices[0].diagnostics.audioFrontend.denoiseAvailable, false);
  assert.equal(relaysOffline.devices[0].telemetry.turns, 0);

  // 6. Tunnel/cloud mode + retired/offline Cloud ACA primary + online LAN relay -> projects live relay diagnostics instead of stale offline ACA (#1223)
  const tunnelOfflinePrimary = projectLogicalDevices([
    { ...cloudPrimary, online: false, offlineAgeMs: 600_000, relayMode: 'cloud', preferredRelayHostId: 'dell-7400' },
    dellRelay,
    homePcRelay,
  ]);
  assert.equal(tunnelOfflinePrimary.devices[0].online, true);
  assert.equal(tunnelOfflinePrimary.devices[0].relayMode, 'cloud');
  assert.equal(tunnelOfflinePrimary.devices[0].activeRelay, null);
  assert.equal(tunnelOfflinePrimary.devices[0].diagnostics.audioFrontend.denoiseAvailable, true);
  assert.equal(tunnelOfflinePrimary.devices[0].diagnostics.audioFrontend.denoiseBackend, 'sherpa-onnx-gtcrn');
  assert.equal(tunnelOfflinePrimary.devices[0].telemetry.turns, 12);
  assert.equal(tunnelOfflinePrimary.devices[0].speechProvider, 'volcengine');
  assert.equal(tunnelOfflinePrimary.devices[0].volume, 80);
});

test('AzureStorageStore._saveJsonRow chunks >28K device registries across Table properties and offloads >336K to Blob (Issue #1148)', async () => {
  const AZURE_TABLE_STRING_LIMIT_CHARS = 32768;
  const { table } = indexedTable();
  const assertAzurePropertyLimits = (entity) => {
    for (const [k, v] of Object.entries(entity)) {
      if (typeof v === 'string' && v.length > AZURE_TABLE_STRING_LIMIT_CHARS) {
        const err = new Error(`PropertyValueTooLarge: ${k} has ${v.length} UTF-16 chars (> ${AZURE_TABLE_STRING_LIMIT_CHARS})`);
        err.statusCode = 400;
        err.code = 'PropertyValueTooLarge';
        throw err;
      }
    }
  };
  const strictTable = {
    getEntity: (...args) => table.getEntity(...args),
    createEntity: (entity, ...rest) => { assertAzurePropertyLimits(entity); return table.createEntity(entity, ...rest); },
    updateEntity: (entity, ...rest) => { assertAzurePropertyLimits(entity); return table.updateEntity(entity, ...rest); },
  };
  const blobs = new Map();
  const blobContainer = {
    getBlockBlobClient: (key) => ({
      uploadData: async (buf) => { blobs.set(key, Buffer.from(buf)); },
      downloadToBuffer: async () => {
        if (!blobs.has(key)) { const err = new Error('BlobNotFound'); err.statusCode = 404; throw err; }
        return blobs.get(key);
      },
      deleteIfExists: async () => { blobs.delete(key); },
    }),
  };
  const store = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    sessionsTable: strictTable,
    blobContainer,
  });

  // 1. Legacy inline entity (<28K) remains inline and readable
  const smallReg = { devices: { stackchan: { deviceId: 'stackchan', hostId: 'stackchan-cloud', lastSeenAt: '2026-12-28T23:00:00.000Z' } } };
  assert.equal(await store.saveDeviceRegistry(undefined, smallReg), true);
  const rawSmall = await table.getEntity('devices', 'registry');
  assert.equal(rawSmall.payloadChunkCount, undefined);
  assert.ok(typeof rawSmall.payloadJson === 'string' && rawSmall.payloadJson.length > 0);
  const snap1 = await store.getDeviceRegistry();
  assert.deepEqual(snap1.value, smallReg);

  // 2. Multi-device heartbeat + diagnostics commandResults pushing registry >40K chars (>32,768 Azure Table limit)
  const makeLogs = (tag, count) => Array.from({ length: count }, (_, i) => ({
    ts: '2026-12-28T23:15:00.000Z',
    level: 'info',
    message: `[${tag}] line-${i} ` + 'x'.repeat(240),
  }));
  const nowMs = Date.parse('2026-12-28T23:15:05.000Z');
  for (const [devId, hostId] of [
    ['stackchan', 'stackchan-cloud'],
    ['stackchan-dell-7400', 'home-dell-7400-copilot'],
    ['stackchan-home-pc', 'home-copilot'],
  ]) {
    const hb = await recordDeviceHeartbeat(store, {
      hostId,
      now: nowMs,
      body: {
        deviceId: devId,
        displayName: devId,
        kind: 'stackchan',
        role: devId === 'stackchan' ? 'device' : 'relay',
        commandResults: [{
          commandId: `cmd_diag_${devId}`,
          action: 'get_diagnostics',
          ok: true,
          completedAt: '2026-12-28T23:15:00.000Z',
          diagnostics: { recentLogs: makeLogs(devId, 55) },
        }],
      },
    });
    assert.equal(hb.ok, true);
  }
  const rawChunked = await table.getEntity('devices', 'registry');
  assert.ok(rawChunked.payloadChunkCount >= 2, `expected >=2 chunks, got ${rawChunked.payloadChunkCount}`);
  assert.equal(rawChunked.payloadJson, '');
  const snapChunked = await store.getDeviceRegistry();
  assert.equal(Object.keys(snapChunked.value.devices).length, 3);
  assert.equal(snapChunked.value.devices['stackchan-dell-7400'].commandResults[0].commandId, 'cmd_diag_stackchan-dell-7400');

  // 3. Stale ETag returns false without corrupting chunked row
  assert.equal(await store.saveDeviceRegistry(snap1.etag, smallReg), false);

  // 4. Shrinking back <=28K returns cleanly to inline and Replace removes stale payloadChunk* fields
  assert.equal(await store.saveDeviceRegistry(snapChunked.etag, smallReg), true);
  const rawShrunk = await table.getEntity('devices', 'registry');
  assert.equal(rawShrunk.payloadChunkCount, undefined);
  assert.equal(rawShrunk.payloadChunk0, undefined);
  assert.deepEqual((await store.getDeviceRegistry()).value, smallReg);

  // 5. Ultra-large >336K JSON row offloads to Blob, reads back identically, and cleans up orphan blob on CAS conflict
  const snapBeforeBlob = await store.getDeviceRegistry();
  const hugeReg = { devices: { giant: { deviceId: 'giant', blobPad: 'z'.repeat(350_000) } } };
  assert.equal(await store.saveDeviceRegistry(snapBeforeBlob.etag, hugeReg), true);
  assert.equal(blobs.size, 1);
  const rawBlob = await table.getEntity('devices', 'registry');
  assert.ok(rawBlob.payloadBlobKey.startsWith('json-rows/devices/registry/'));
  const snapBlob = await store.getDeviceRegistry();
  assert.equal(snapBlob.value.devices.giant.blobPad.length, 350_000);

  // Conflicting write in Blob mode where another writer won must delete uncommitted orphan blob and return false
  assert.equal(await store.saveDeviceRegistry(snapBeforeBlob.etag, hugeReg), false);
  assert.equal(blobs.size, 1, 'uncommitted orphan blob should be deleted on genuine CAS 412');

  // SDK retry after lost response turns committed PUT into 412 -> read-back confirms our blob won (preserve blob, return true)
  const retry412Table = {
    getEntity: (...args) => strictTable.getEntity(...args),
    createEntity: (...args) => strictTable.createEntity(...args),
    updateEntity: async (entity, ...rest) => {
      await strictTable.updateEntity(entity, ...rest);
      const err = new Error('UpdateConditionNotSatisfied');
      err.statusCode = 412;
      throw err;
    },
  };
  const retry412Store = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    sessionsTable: retry412Table,
    blobContainer,
  });
  const hugeRegRetryUpdate = { devices: { giantRetryUpd: { deviceId: 'giantRetryUpd', blobPad: 'u'.repeat(350_000) } } };
  assert.equal(await retry412Store.saveDeviceRegistry(snapBlob.etag, hugeRegRetryUpdate), true);
  const afterRetry412 = await store.getDeviceRegistry();
  assert.equal(afterRetry412.value.devices.giantRetryUpd.blobPad.length, 350_000);

  // SDK retry after lost response turns committed POST (createEntity) into 409 -> read-back confirms our blob won
  const freshCreateTable = indexedTable().table;
  const freshBlobs = new Map();
  const freshBlobContainer = {
    getBlockBlobClient: (key) => ({
      uploadData: async (buf) => { freshBlobs.set(key, Buffer.from(buf)); },
      downloadToBuffer: async () => {
        if (!freshBlobs.has(key)) { const err = new Error('BlobNotFound'); err.statusCode = 404; throw err; }
        return freshBlobs.get(key);
      },
      deleteIfExists: async () => { freshBlobs.delete(key); },
    }),
  };
  const retry409Table = {
    getEntity: (...args) => freshCreateTable.getEntity(...args),
    createEntity: async (entity, ...rest) => {
      await freshCreateTable.createEntity(entity, ...rest);
      const err = new Error('EntityAlreadyExists');
      err.statusCode = 409;
      throw err;
    },
    updateEntity: (...args) => freshCreateTable.updateEntity(...args),
  };
  const retry409Store = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    sessionsTable: retry409Table,
    blobContainer: freshBlobContainer,
  });
  const hugeRegRetryCreate = { devices: { giantRetryCre: { deviceId: 'giantRetryCre', blobPad: 'c'.repeat(350_000) } } };
  assert.equal(await retry409Store.saveDeviceRegistry(undefined, hugeRegRetryCreate), true);
  assert.equal(freshBlobs.size, 1);
  assert.equal((await retry409Store.getDeviceRegistry()).value.devices.giantRetryCre.blobPad.length, 350_000);

  // 412 where read-back getEntity fails transiently (503) must fail safe and NOT delete the blob
  const blobsBeforeReadFail = blobs.size;
  const readFail412Table = {
    getEntity: async () => { const err = new Error('ServiceUnavailable'); err.statusCode = 503; throw err; },
    createEntity: (...args) => strictTable.createEntity(...args),
    updateEntity: async (entity, ...rest) => {
      await strictTable.updateEntity(entity, ...rest);
      const err = new Error('UpdateConditionNotSatisfied');
      err.statusCode = 412;
      throw err;
    },
  };
  const readFail412Store = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    sessionsTable: readFail412Table,
    blobContainer,
  });
  const hugeRegReadFail = { devices: { giantReadFail: { deviceId: 'giantReadFail', blobPad: 'r'.repeat(350_000) } } };
  assert.equal(await readFail412Store.saveDeviceRegistry(afterRetry412.etag, hugeRegReadFail), false);
  assert.equal(blobs.size, blobsBeforeReadFail + 1, 'blob must be retained when read-back cannot prove non-commit');
  const afterReadFail = await store.getDeviceRegistry();
  assert.equal(afterReadFail.value.devices.giantReadFail.blobPad.length, 350_000);

  // Ambiguous 503/transport error after Table commit must NOT delete the committed blob
  const ambiguousTable = {
    getEntity: (...args) => strictTable.getEntity(...args),
    createEntity: (...args) => strictTable.createEntity(...args),
    updateEntity: async (entity, ...rest) => {
      await strictTable.updateEntity(entity, ...rest);
      const err = new Error('ServiceUnavailable');
      err.statusCode = 503;
      throw err;
    },
  };
  const ambiguousStore = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    sessionsTable: ambiguousTable,
    blobContainer,
  });
  const hugeReg2 = { devices: { giant2: { deviceId: 'giant2', blobPad: 'w'.repeat(350_000) } } };
  await assert.rejects(() => ambiguousStore.saveDeviceRegistry(afterReadFail.etag, hugeReg2), /ServiceUnavailable/);
  const committedAfter503 = await store.getDeviceRegistry();
  assert.equal(committedAfter503.value.devices.giant2.blobPad.length, 350_000);

  // Missing blobContainer must fail closed on both >336K write and Blob-backed read
  const noBlobStore = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    sessionsTable: strictTable,
  });
  await assert.rejects(() => noBlobStore.getDeviceRegistry(), /no Blob container is configured/);
  await assert.rejects(() => noBlobStore.saveDeviceRegistry(committedAfter503.etag, hugeReg), /no Blob container is configured/);

  // Missing Blob for an existing Table row must fail closed instead of returning an empty registry
  blobs.clear();
  await assert.rejects(() => store.getDeviceRegistry(), /blob payload is missing/);
});

test('Hub persists bounded E2E telemetry across gateway restarts and merges across LAN/Cloud relays without leaking internal history (#1197)', async () => {
  const store = new MemoryStore();
  const baseMs = Date.parse('2026-12-29T08:00:00.000Z');
  const makeRec = (offsetSec, overrides = {}) => ({
    ts: new Date(baseMs + offsetSec * 1000).toISOString(),
    ok: true,
    vadMethod: 'silero',
    asrProvider: 'volcengine',
    model: 'deepseek-official/deepseek-flash',
    speedPreset: 'fast',
    executionMode: 'no_tools',
    reasoningEffort: 'none',
    ttsProvider: 'volcengine',
    denoiseMs: 14,
    sttMs: 320,
    agentTtftMs: 380,
    agentTotalMs: 920,
    ttsFirstMs: 170,
    ttfaMs: 950,
    totalMs: 2150,
    streamed: true,
    spokenSentences: 2,
    rawTranscript: 'SHOULD_BE_STRIPPED',
    ...overrides,
  });

  // 1. LAN relay (dell-7400) records 2 turns via heartbeat
  const rec1 = makeRec(10, { ttfaMs: 900, totalMs: 2000 });
  const rec2 = makeRec(20, { ttfaMs: 1100, totalMs: 2400, ttsMuted: true });
  const hbDell1 = await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: baseMs + 25_000,
    body: {
      deviceId: 'stackchan-dell-7400',
      displayName: 'StackChan (dell-7400 LAN)',
      kind: 'stackchan',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      telemetry: { turns: 2, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, lastTurn: { sttMs: 320, ttfaMs: 1100, totalMs: 2400, ok: true, updatedAt: rec2.ts } },
      diagnostics: {
        audioFrontend: { highpassHz: 80, denoiseAvailable: true, denoiseBackend: 'sherpa-onnx-gtcrn', vadAvailable: true, vadBackend: 'silero-onnx' },
        e2eTelemetry: { total: 2, ok: 2, failed: 0, streamedCount: 2, toolTurnCount: 0, recent: [rec2, rec1] },
      },
    },
  });
  assert.equal(hbDell1.ok, true);

  // 2. dell-7400 restarts (hot-update) and heartbeats empty telemetry (turns: 0, total: 0, recent: [])
  const hbDellRestart = await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: baseMs + 35_000,
    body: {
      deviceId: 'stackchan-dell-7400',
      displayName: 'StackChan (dell-7400 LAN)',
      kind: 'stackchan',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      telemetry: { turns: 0, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, lastTurn: null },
      diagnostics: {
        audioFrontend: { highpassHz: 80, denoiseAvailable: true, denoiseBackend: 'sherpa-onnx-gtcrn', vadAvailable: true, vadBackend: 'silero-onnx' },
        e2eTelemetry: { total: 0, ok: 0, failed: 0, streamedCount: 0, toolTurnCount: 0, recent: [] },
      },
    },
  });
  assert.equal(hbDellRestart.ok, true);
  // Persisted history survives restart and repopulates summary + lastTurn + turns; _e2eHistory is non-enumerable!
  assert.equal(hbDellRestart.device.diagnostics.e2eTelemetry.total, 2);
  assert.equal(hbDellRestart.device.diagnostics.e2eTelemetry.recent.length, 2);
  assert.equal(hbDellRestart.device.diagnostics.e2eTelemetry.byPreset.fast.total, 2);
  assert.equal(hbDellRestart.device.telemetry.turns, 2);
  assert.equal(hbDellRestart.device.telemetry.lastTurn.ttfaMs, 1100);
  assert.equal(hbDellRestart.device.telemetry.lastTurn.ttsMuted, true);
  assert.equal(hbDellRestart.device.diagnostics.e2eTelemetry.recent[0].ttsMuted, true);
  assert.equal('ttsMuted' in hbDellRestart.device.diagnostics.e2eTelemetry.recent[1], false);
  assert.equal('rawTranscript' in hbDellRestart.device.diagnostics.e2eTelemetry.recent[0], false);
  assert.equal(Object.keys(hbDellRestart.device).includes('_e2eHistory'), false);
  assert.equal(JSON.stringify(hbDellRestart.device).includes('_e2eHistory'), false);

  // 3. Cloud ACA (primary, relayMode='cloud') cold-starts with 0 turns -> projectLogicalDevices still shows dell-7400's 2 historical turns!
  const hbCloudCold = await recordDeviceHeartbeat(store, {
    hostId: 'stackchan-cloud',
    now: baseMs + 40_000,
    body: {
      deviceId: 'stackchan',
      displayName: 'StackChan',
      kind: 'stackchan',
      role: 'device',
      telemetry: { turns: 0, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, lastTurn: null },
      diagnostics: {
        audioFrontend: { highpassHz: 80, denoiseAvailable: false, denoiseBackend: 'highpass', vadAvailable: false, vadBackend: 'rms' },
        e2eTelemetry: { total: 0, ok: 0, failed: 0, streamedCount: 0, toolTurnCount: 0, recent: [] },
      },
    },
  });
  assert.equal(hbCloudCold.ok, true);
  const snapCloudCold = await store.getDeviceRegistry();
  snapCloudCold.value.devices.stackchan.desiredConfig = { relayMode: 'cloud' };
  await store.saveDeviceRegistry(snapCloudCold.etag, snapCloudCold.value);

  const projCold = projectLogicalDevices(await listDevices(store, { now: baseMs + 42_000 }));
  const scCold = projCold.devices[0];
  assert.equal(scCold.relayMode, 'cloud');
  assert.equal(scCold.diagnostics.e2eTelemetry.total, 2, 'cold cloud ACA should still surface persisted history from dell-7400');
  assert.equal(scCold.telemetry.turns, 2);
  assert.equal(scCold.telemetry.lastTurn.ttfaMs, 1100);
  assert.equal(JSON.stringify(scCold).includes('_e2eHistory'), false);

  // 4. Cloud ACA then completes 1 new turn -> merged cross-relay projection shows 3 total turns without duplicates
  const rec3 = makeRec(50, { model: 'gemini-4-neon', speedPreset: 'deep', ttfaMs: 1800, totalMs: 4200, streamed: false });
  await recordDeviceHeartbeat(store, {
    hostId: 'stackchan-cloud',
    now: baseMs + 55_000,
    body: {
      deviceId: 'stackchan',
      displayName: 'StackChan',
      kind: 'stackchan',
      role: 'device',
      telemetry: { turns: 1, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, lastTurn: { sttMs: 320, ttfaMs: 1800, totalMs: 4200, ok: true, updatedAt: rec3.ts } },
      diagnostics: {
        audioFrontend: { highpassHz: 80, denoiseAvailable: false, denoiseBackend: 'highpass', vadAvailable: false, vadBackend: 'rms' },
        e2eTelemetry: { total: 1, ok: 1, failed: 0, streamedCount: 0, toolTurnCount: 0, recent: [rec3] },
      },
    },
  });
  const projMerged = projectLogicalDevices(await listDevices(store, { now: baseMs + 56_000 }));
  const scMerged = projMerged.devices[0];
  assert.equal(scMerged.diagnostics.e2eTelemetry.total, 3);
  assert.equal(scMerged.diagnostics.e2eTelemetry.byModel['deepseek-official/deepseek-flash'].total, 2);
  assert.equal(scMerged.diagnostics.e2eTelemetry.byModel['gemini-4-neon'].total, 1);
  assert.equal(scMerged.diagnostics.e2eTelemetry.byPreset.fast.total, 2);
  assert.equal(scMerged.diagnostics.e2eTelemetry.byPreset.deep.total, 1);
  assert.equal(scMerged.diagnostics.e2eTelemetry.recent.length, 3);
  assert.equal(scMerged.diagnostics.e2eTelemetry.recent[0].ttfaMs, 1800);
  assert.equal(scMerged.telemetry.turns, 3);
  assert.equal(scMerged.telemetry.lastTurn.ttfaMs, 1800);

  // 5. History cap stays strictly bounded at 50 even after 70 distinct turns
  for (let batch = 0; batch < 10; batch += 1) {
    const batchRecs = Array.from({ length: 7 }, (_, j) => makeRec(100 + batch * 10 + j, { ttfaMs: 800 + batch * 10 + j }));
    await recordDeviceHeartbeat(store, {
      hostId: 'home-dell-7400-copilot',
      now: baseMs + (200 + batch) * 1000,
      body: {
        deviceId: 'stackchan-dell-7400',
        displayName: 'StackChan (dell-7400 LAN)',
        kind: 'stackchan',
        role: 'relay',
        lanUrl: 'http://192.168.31.150:18790',
        diagnostics: { e2eTelemetry: { total: batchRecs.length, ok: batchRecs.length, failed: 0, recent: batchRecs } },
      },
    });
  }
  const rawAfterCap = (await store.getDeviceRegistry()).value.devices['stackchan-dell-7400'];
  assert.equal(rawAfterCap.e2eHistory.length, 50, 'persisted e2eHistory must stay strictly bounded at 50 records');

  // 6. Active LAN relay with >=50 live turns MUST NOT drop newer turns from Cloud ACA; custom preset maps to byPreset.custom; __proto__ & control chars sanitized
  const storeCross = new MemoryStore();
  const lan50 = Array.from({ length: 50 }, (_, i) => makeRec(1000 + i, { speedPreset: 'custom', ttfaMs: 900 }));
  await recordDeviceHeartbeat(storeCross, {
    hostId: 'home-dell-7400-copilot',
    now: baseMs + 2_000_000,
    body: {
      deviceId: 'stackchan-dell-7400',
      displayName: 'StackChan (dell-7400 LAN)',
      kind: 'stackchan',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      telemetry: { turns: 56, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, lastTurn: { sttMs: 320, ttfaMs: 900, totalMs: 2150, ok: true, updatedAt: lan50[49].ts } },
      diagnostics: {
        audioFrontend: { highpassHz: 80, denoiseAvailable: true, denoiseBackend: 'sherpa-onnx-gtcrn', vadAvailable: true, vadBackend: 'silero-onnx' },
        e2eTelemetry: { total: 56, ok: 56, failed: 0, streamedCount: 56, toolTurnCount: 0, recent: lan50.slice(-8).reverse() },
      },
    },
  });
  const cloudNewer = makeRec(1200, {
    model: 'gemini-4-neon',
    speedPreset: '',
    ttfaMs: 1999,
    totalMs: 4100,
    error: 'bad\r\n\x1b[31merr',
  });
  await recordDeviceHeartbeat(storeCross, {
    hostId: 'stackchan-cloud',
    now: baseMs + 2_000_000,
    body: {
      deviceId: 'stackchan',
      displayName: 'StackChan',
      kind: 'stackchan',
      role: 'device',
      telemetry: { turns: 1, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, lastTurn: { sttMs: 320, ttfaMs: 1999, totalMs: 4100, ok: true, updatedAt: cloudNewer.ts } },
      diagnostics: {
        e2eTelemetry: {
          total: 1,
          ok: 1,
          failed: 0,
          byModel: JSON.parse('{"__proto__":{"model":"evil","total":99},"constructor":{"model":"evil2","total":99}}'),
          recent: [cloudNewer, makeRec(1190, { model: '__proto__', ttfaMs: 1200 }), { ts: 12345, ok: true, model: { nested: 'obj' }, ttfaMs: 500 }],
        },
      },
    },
  });
  const projCross = projectLogicalDevices(await listDevices(storeCross, { now: baseMs + 2_001_000 }));
  const scCross = projCross.devices[0];
  assert.equal(scCross.diagnostics.e2eTelemetry.recent[0].ttfaMs, 1999, 'newer Cloud ACA turn must appear even when active LAN relay reports liveTotal >= 50');
  assert.equal(scCross.telemetry.lastTurn.ttfaMs, 1999, 'lastTurn must advance to newer Cloud ACA turn');
  assert.ok(scCross.diagnostics.e2eTelemetry.byPreset.custom, 'custom/empty presets must bucket under byPreset.custom');
  assert.equal(scCross.diagnostics.e2eTelemetry.byPreset.default, undefined, 'must never emit byPreset.default');
  assert.equal(Object.getPrototypeOf(scCross.diagnostics.e2eTelemetry.byModel), Object.prototype, '__proto__ key must not mutate prototype');
  assert.equal(Object.prototype.hasOwnProperty.call(scCross.diagnostics.e2eTelemetry.byModel, 'constructor'), false);
  assert.equal(/[\x00-\x1f\x7f]/.test(scCross.diagnostics.e2eTelemetry.recent[0].error || ''), false, 'control chars must be stripped');
  assert.equal(scCross.diagnostics.e2eTelemetry.recent.some((r) => r.model === '[object Object]'), false, 'non-string model/ts must be rejected');
});

test('set_speech_provider speed & pitch validate, fan out, persist in desiredConfig/restoreConfig, and preserve 0st across relays (#1201)', async (t) => {
  const env = {
    HUB_SESSION_SECRET: 'test-only-speed-pitch-secret',
    HUB_MEMBERS_JSON: JSON.stringify([{ role: 'owner', memberId: 'owner' }]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'stackchan-cloud': 'cloud-tok',
      'dell-7400': 'dell-tok',
    }),
  };
  for (const [key, value] of Object.entries(env)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => (prev === undefined ? delete process.env[key] : (process.env[key] = prev)));
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());

  const ownerHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const cloudHeaders = { 'x-hub-host-id': 'stackchan-cloud', 'x-hub-host-token': 'cloud-tok' };
  const dellHeaders = { 'x-hub-host-id': 'dell-7400', 'x-hub-host-token': 'dell-tok' };

  // Register primary cloud device and LAN relay
  assert.equal((await handlePostDeviceHeartbeat({
    headers: cloudHeaders,
    json: async () => ({ deviceId: 'stackchan', displayName: 'StackChan', role: 'device', speechSpeed: 1.0, speechPitch: 4 }),
  })).status, 200);
  assert.equal((await handlePostDeviceHeartbeat({
    headers: dellHeaders,
    json: async () => ({ deviceId: 'stackchan-dell-7400', displayName: 'StackChan (dell-7400 LAN)', role: 'relay', lanUrl: 'http://192.168.31.150:18790', speechSpeed: 1.25, speechPitch: 0 }),
  })).status, 200);

  // Active LAN relay reporting speechPitch=0 must NOT fall back to primary's stale speechPitch=4
  const listInitial = await handleGetDevices({ headers: ownerHeaders });
  assert.equal(listInitial.status, 200);
  assert.equal(listInitial.jsonBody.devices[0].speechSpeed, 1.25);
  assert.equal(listInitial.jsonBody.devices[0].speechPitch, 0);

  // Reject invalid speed and pitch values with HTTP 400
  for (const badPayload of [
    { speed: 0.4 },
    { speed: 2.1 },
    { speed: '' },
    { speed: true },
    { pitch: -13 },
    { pitch: 13 },
    { pitch: '' },
    { pitch: false },
  ]) {
    const badRes = await handlePostDeviceCommand({
      headers: ownerHeaders,
      params: { deviceId: 'stackchan' },
      json: async () => ({ action: 'set_speech_provider', payload: badPayload }),
    });
    assert.equal(badRes.status, 400);
  }

  // Standalone speed & pitch update (without provider) succeeds, rounds cleanly, and fans out to both primary and LAN relay
  const okCmd = await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan' },
    json: async () => ({ action: 'set_speech_provider', payload: { speed: 1.356, pitch: -3.2 } }),
  });
  assert.equal(okCmd.status, 202);
  assert.equal(okCmd.jsonBody.command.payload.speed, 1.36);
  assert.equal(okCmd.jsonBody.command.payload.pitch, -3);

  // Cold-start heartbeat on primary restores persisted speechSpeed & speechPitch
  const hbPrimaryRestore = await handlePostDeviceHeartbeat({
    headers: cloudHeaders,
    json: async () => ({ deviceId: 'stackchan', role: 'device', needsConfigRestore: true }),
  });
  assert.equal(hbPrimaryRestore.status, 200);
  assert.equal(hbPrimaryRestore.jsonBody.restoreConfig.speechSpeed, 1.36);
  assert.equal(hbPrimaryRestore.jsonBody.restoreConfig.speechPitch, -3);
  assert.equal(hbPrimaryRestore.jsonBody.device.speechSpeed, 1.36);
  assert.equal(hbPrimaryRestore.jsonBody.device.speechPitch, -3);
  assert.equal(hbPrimaryRestore.jsonBody.commands.some((c) => c.action === 'set_speech_provider' && c.payload.speed === 1.36 && c.payload.pitch === -3), true);

  // Resetting pitch back to 0 persists explicitly in desiredConfig and restoreConfig
  assert.equal((await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan' },
    json: async () => ({ action: 'set_speech_provider', payload: { asrProvider: 'volcengine', ttsProvider: 'volcengine', speed: 1.0, pitch: 0 } }),
  })).status, 202);
  const hbZeroRestore = await handlePostDeviceHeartbeat({
    headers: dellHeaders,
    json: async () => ({ deviceId: 'stackchan-dell-7400', role: 'relay', lanUrl: 'http://192.168.31.150:18790', needsConfigRestore: true }),
  });
  assert.equal(hbZeroRestore.status, 200);
  assert.equal(hbZeroRestore.jsonBody.restoreConfig.speechSpeed, 1);
  assert.equal(hbZeroRestore.jsonBody.restoreConfig.speechPitch, 0);
});

test('manage_voiceprints command validation and heartbeat diagnostics projection (voiceprints, lastSpeaker, asrCircuit, recentFiltered)', async (t) => {
  const env = {
    HUB_SESSION_SECRET: 'test-only-voiceprint-secret',
    HUB_MEMBERS_JSON: JSON.stringify([{ role: 'owner', memberId: 'owner' }]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'stackchan-cloud': 'cloud-tok',
      'dell-7400': 'dell-tok',
    }),
  };
  for (const [key, value] of Object.entries(env)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => (prev === undefined ? delete process.env[key] : (process.env[key] = prev)));
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());

  const ownerHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const cloudHeaders = { 'x-hub-host-id': 'stackchan-cloud', 'x-hub-host-token': 'cloud-tok' };
  const dellHeaders = { 'x-hub-host-id': 'dell-7400', 'x-hub-host-token': 'dell-tok' };

  const manyProfiles = Array.from({ length: 25 }, (_, i) => ({
    id: `vp_${i + 1}`,
    name: `Speaker ${i + 1}\r\n`,
    sampleCount: i + 1,
    updatedAt: '2026-12-29T08:00:00.000Z',
  }));
  const manyFiltered = Array.from({ length: 20 }, (_, i) => ({
    at: '2026-12-29T08:05:00.000Z',
    kind: 'voiceprint_drop',
    speakerName: `Guest ${i + 1}`,
    score: 0.41234,
    minScore: 0.68,
    reason: `below_threshold_${i + 1}\x07`,
    transcriptPreview: `hello world ${i + 1}`,
  }));

  assert.equal((await handlePostDeviceHeartbeat({
    headers: cloudHeaders,
    json: async () => ({
      deviceId: 'stackchan',
      displayName: 'StackChan',
      role: 'device',
    }),
  })).status, 200);

  const hbRelay = await handlePostDeviceHeartbeat({
    headers: dellHeaders,
    json: async () => ({
      deviceId: 'stackchan-dell-7400',
      displayName: 'StackChan (dell-7400 LAN)',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      connectedHardware: [{ id: 'hw-1', mode: 'wake', listening: true, lastSeenAt: new Date().toISOString() }],
      diagnostics: {
        voiceprints: {
          backend: 'onnx-ecapa',
          minScore: 0.68,
          gatePolicy: 'enrolled_only',
          profileCount: 25,
          profiles: manyProfiles,
        },
        lastDiagnostics: {
          lastSttAt: '2026-12-29T08:05:00.000Z',
          lastSpeaker: {
            name: 'Alice',
            score: 0.84216,
            minScore: 0.68,
            matched: true,
            shouldDrop: false,
            gatePolicy: 'enrolled_only',
            at: '2026-12-29T08:05:00.000Z',
          },
        },
        asrCircuit: {
          state: 'open',
          consecutiveFailures: 3,
          cooldownUntil: '2026-12-29T08:06:00.000Z',
          activeProvider: 'azure',
          fallbackActive: true,
          providers: {
            volcengine: { consecutiveFailures: 3, tripped: true, trippedUntil: 1798536000000, remainingCooldownMs: 45000, lastError: 'timeout' },
            azure: { consecutiveFailures: 0, tripped: false, trippedUntil: null, remainingCooldownMs: 0 },
          },
          lastFailureCode: 'timeout',
          token: 'must-strip',
          nested: { ignored: true },
        },
        recentFiltered: manyFiltered,
      },
    }),
  });
  assert.equal(hbRelay.status, 200);

  const listed = await handleGetDevices({ headers: ownerHeaders });
  assert.equal(listed.status, 200);
  const diag = listed.jsonBody.devices[0].diagnostics;
  assert.equal(diag.voiceprints.backend, 'onnx-ecapa');
  assert.equal(diag.voiceprints.minScore, 0.68);
  assert.equal(diag.voiceprints.gatePolicy, 'enrolled_only');
  assert.equal(diag.voiceprints.profileCount, 25);
  assert.equal(diag.voiceprints.profiles.length, 20);
  assert.equal(diag.voiceprints.profiles[0].name, 'Speaker 1');
  assert.deepEqual(diag.lastDiagnostics.lastSpeaker, {
    name: 'Alice',
    score: 0.8422,
    minScore: 0.68,
    matched: true,
    shouldDrop: false,
    gatePolicy: 'enrolled_only',
    at: '2026-12-29T08:05:00.000Z',
  });
  assert.deepEqual(diag.asrCircuit, {
    state: 'open',
    consecutiveFailures: 3,
    cooldownUntil: '2026-12-29T08:06:00.000Z',
    activeProvider: 'azure',
    fallbackActive: true,
    providers: {
      azure: { consecutiveFailures: 0, tripped: false, trippedUntil: null, remainingCooldownMs: 0 },
      volcengine: { consecutiveFailures: 3, tripped: true, trippedUntil: 1798536000000, remainingCooldownMs: 45000, lastError: 'timeout' },
    },
    lastFailureCode: 'timeout',
  });
  assert.equal(diag.recentFiltered.length, 15);
  assert.equal(diag.recentFiltered[0].score, 0.4123);
  assert.equal(/[\x00-\x1f\x7f]/.test(diag.recentFiltered[0].reason), false);

  // Valid manage_voiceprints commands
  for (const [payload, check] of [
    [{ action: 'list' }, (p) => assert.deepEqual(p, { action: 'list' })],
    [{ action: 'set_policy', gatePolicy: 'off' }, (p) => assert.deepEqual(p, { action: 'set_policy', gatePolicy: 'off' })],
    [{ action: 'set_policy', gatePolicy: 'TAG' }, (p) => assert.deepEqual(p, { action: 'set_policy', gatePolicy: 'tag' })],
    [{ action: 'set_policy', gatePolicy: 'enrolled_only' }, (p) => assert.deepEqual(p, { action: 'set_policy', gatePolicy: 'enrolled_only' })],
    [{ action: 'set_min_score', minScore: 0.726 }, (p) => assert.deepEqual(p, { action: 'set_min_score', minScore: 0.726 })],
    [{ action: 'set_min_score', minScore: 0.35 }, (p) => assert.deepEqual(p, { action: 'set_min_score', minScore: 0.35 })],
    [{ action: 'set_min_score', minScore: 0.98 }, (p) => assert.deepEqual(p, { action: 'set_min_score', minScore: 0.98 })],
    [{ action: 'delete', name: '  Alice  ' }, (p) => assert.deepEqual(p, { action: 'delete', name: 'Alice' })],
    [{ action: 'delete', id: 'vp_1' }, (p) => assert.deepEqual(p, { action: 'delete', id: 'vp_1' })],
    [{ action: 'rename', name: '  Alice  ', newName: '  Alice2  ' }, (p) => assert.deepEqual(p, { action: 'rename', name: 'Alice', newName: 'Alice2' })],
    [{ action: 'rename', id: 'vp_1', to: 'Bob' }, (p) => assert.deepEqual(p, { action: 'rename', id: 'vp_1', newName: 'Bob' })],
    [{ action: 'merge', source: '  转迷的爸爸  ', target: '  转咪的爸爸  ' }, (p) => assert.deepEqual(p, { action: 'merge', source: '转迷的爸爸', target: '转咪的爸爸' })],
    [{ action: 'merge', from: 'vp_1', to: 'vp_2' }, (p) => assert.deepEqual(p, { action: 'merge', source: 'vp_1', target: 'vp_2' })],
    [{ action: 'merge', sourceId: '550e8400-e29b-41d4-a716-446655440000', targetId: '550e8400-e29b-41d4-a716-446655440001' }, (p) => assert.deepEqual(p, { action: 'merge', source: '550e8400-e29b-41d4-a716-446655440000', target: '550e8400-e29b-41d4-a716-446655440001' })],
    [{ action: 'merge', source: '转迷的爸爸', target: '转咪的爸爸', newName: '  爸爸  ' }, (p) => assert.deepEqual(p, { action: 'merge', source: '转迷的爸爸', target: '转咪的爸爸', newName: '爸爸' })],
    [{ action: 'merge', name: '转迷的爸爸', newName: '转咪的爸爸' }, (p) => assert.deepEqual(p, { action: 'merge', source: '转迷的爸爸', target: '转咪的爸爸' })],
    [{ action: 'clear' }, (p) => assert.deepEqual(p, { action: 'clear' })],
  ]) {
    const res = await handlePostDeviceCommand({
      headers: ownerHeaders,
      params: { deviceId: 'stackchan' },
      json: async () => ({ action: 'manage_voiceprints', payload }),
    });
    assert.equal(res.status, 202, `expected 202 for ${JSON.stringify(payload)}`);
    check(res.jsonBody.command.payload);
  }

  // Invalid manage_voiceprints commands -> 400
  for (const badPayload of [
    {},
    { action: 'enroll' },
    { action: 'set_policy' },
    { action: 'set_policy', gatePolicy: 'strict' },
    { action: 'set_min_score' },
    { action: 'set_min_score', minScore: 0.34 },
    { action: 'set_min_score', minScore: 0.99 },
    { action: 'set_min_score', minScore: '' },
    { action: 'set_min_score', minScore: true },
    { action: 'delete' },
    { action: 'delete', name: '   ' },
    { action: 'delete', name: 'a'.repeat(65) },
    { action: 'delete', id: 'b'.repeat(65) },
    { action: 'rename' },
    { action: 'rename', name: 'Alice' },
    { action: 'rename', newName: 'Bob' },
    { action: 'rename', name: '   ', newName: 'Bob' },
    { action: 'rename', name: 'Alice', newName: '   ' },
    { action: 'rename', name: 'Alice', newName: 'a'.repeat(33) },
    { action: 'rename', name: 'a'.repeat(65), newName: 'Bob' },
    { action: 'rename', id: 'b'.repeat(65), newName: 'Bob' },
    { action: 'rename', name: 'Alice', newName: 123 },
    { action: 'merge' },
    { action: 'merge', source: 'Alice' },
    { action: 'merge', target: 'Bob' },
    { action: 'merge', source: '   ', target: 'Bob' },
    { action: 'merge', source: 'Alice', target: '   ' },
    { action: 'merge', source: 'Alice', target: 'Alice' },
    { action: 'merge', source: 'Alice', target: '  alice  ' },
    { action: 'merge', source: 123, target: 'Bob' },
    { action: 'merge', source: 'Alice', target: 456 },
    { action: 'merge', source: null, target: 'Bob' },
    { action: 'merge', source: 'Alice', target: 'Bob', newName: '' },
    { action: 'merge', source: 'Alice', target: 'Bob', newName: '   ' },
    { action: 'merge', source: 'Alice', target: 'Bob', newName: 'a'.repeat(33) },
    { action: 'merge', source: 'Alice', target: 'Bob', newName: 123 },
    { action: 'merge', source: 'Alice', target: 'Bob', newName: 'Bad\nName' },
    { action: 'merge', source: 'a'.repeat(65), target: 'Bob' },
    { action: 'merge', source: 'Alice', target: 'b'.repeat(65) },
    { action: 'merge', source: 'Alice\n1', target: 'Bob' },
    { action: 'merge', source: 'Alice', target: 'Bob\t2' },
  ]) {
    const badRes = await handlePostDeviceCommand({
      headers: ownerHeaders,
      params: { deviceId: 'stackchan' },
      json: async () => ({ action: 'manage_voiceprints', payload: badPayload }),
    });
    assert.equal(badRes.status, 400, `expected 400 for ${JSON.stringify(badPayload)}`);
  }

  // Persisted voiceprintGatePolicy & voiceprintMinScore survive cold-start restoreConfig and new-relay inheritance (#1212)
  assert.equal((await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan' },
    json: async () => ({ action: 'manage_voiceprints', payload: { action: 'set_policy', gatePolicy: 'enrolled_only' } }),
  })).status, 202);
  assert.equal((await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan' },
    json: async () => ({ action: 'manage_voiceprints', payload: { action: 'set_min_score', minScore: 0.74 } }),
  })).status, 202);

  const hbRestorePrimary = await handlePostDeviceHeartbeat({
    headers: cloudHeaders,
    json: async () => ({ deviceId: 'stackchan', role: 'device', needsConfigRestore: true }),
  });
  assert.equal(hbRestorePrimary.status, 200);
  assert.equal(hbRestorePrimary.jsonBody.restoreConfig.voiceprintGatePolicy, 'enrolled_only');
  assert.equal(hbRestorePrimary.jsonBody.restoreConfig.voiceprintMinScore, 0.74);

  const hbRestoreRelay = await handlePostDeviceHeartbeat({
    headers: dellHeaders,
    json: async () => ({ deviceId: 'stackchan-dell-7400', role: 'relay', lanUrl: 'http://192.168.31.150:18790', needsConfigRestore: true }),
  });
  assert.equal(hbRestoreRelay.status, 200);
  assert.equal(hbRestoreRelay.jsonBody.restoreConfig.voiceprintGatePolicy, 'enrolled_only');
  assert.equal(hbRestoreRelay.jsonBody.restoreConfig.voiceprintMinScore, 0.74);
});

test('relay-only StackChan deployment (no legacy cloud primary) keeps preferred online relay for projection, live commands, and targeted trigger_update (#1231)', async (t) => {
  const env = {
    HUB_SESSION_SECRET: 'test-only-relay-only-routing-secret',
    HUB_MEMBERS_JSON: JSON.stringify([{ role: 'owner', memberId: 'owner' }]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'home-dell-7400-copilot': 'dell-tok',
      'home-copilot': 'homepc-tok',
    }),
  };
  for (const [key, value] of Object.entries(env)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => (prev === undefined ? delete process.env[key] : (process.env[key] = prev)));
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());

  const ownerHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const dellHeaders = { 'x-hub-host-id': 'home-dell-7400-copilot', 'x-hub-host-token': 'dell-tok' };
  const homePcHeaders = { 'x-hub-host-id': 'home-copilot', 'x-hub-host-token': 'homepc-tok' };

  const t0 = Date.now() - 4000;
  // Both relays are online & bound, NO legacy non-relay 'stackchan' primary exists; home-pc heartbeats newer than dell-7400
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t0,
    body: {
      deviceId: 'stackchan-dell-7400',
      displayName: 'StackChan (dell-7400 LAN)',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      diagnostics: { audioFrontend: { denoiseAvailable: true, denoiseBackend: 'sherpa-onnx-gtcrn', vadAvailable: true, vadBackend: 'silero-onnx' } },
    },
  });
  await recordDeviceHeartbeat(store, {
    hostId: 'home-copilot',
    now: t0 + 2000,
    body: {
      deviceId: 'stackchan-home-pc',
      displayName: 'StackChan (home-pc LAN)',
      role: 'relay',
      lanUrl: 'http://192.168.31.80:18790',
      diagnostics: { audioFrontend: { denoiseAvailable: false, denoiseBackend: 'highpass', vadAvailable: false, vadBackend: 'rms' } },
    },
  });

  // Set preferred relay to dell-7400 (fans out desiredConfig to both relays)
  const setRelayRes = await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-dell-7400' },
    json: async () => ({ action: 'set_relay_mode', payload: { mode: 'lan', relayHostId: 'home-dell-7400-copilot' } }),
  });
  assert.equal(setRelayRes.status, 202);
  // Drain fanout command from both relays (with home-pc beating later than dell-7400)
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: t0 + 3000,
    body: {
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      diagnostics: { audioFrontend: { denoiseAvailable: true, denoiseBackend: 'sherpa-onnx-gtcrn', vadAvailable: true, vadBackend: 'silero-onnx' } },
    },
  });
  await recordDeviceHeartbeat(store, {
    hostId: 'home-copilot',
    now: t0 + 4000,
    body: {
      deviceId: 'stackchan-home-pc',
      role: 'relay',
      lanUrl: 'http://192.168.31.80:18790',
      diagnostics: { audioFrontend: { denoiseAvailable: false, denoiseBackend: 'highpass', vadAvailable: false, vadBackend: 'rms' } },
    },
  });

  // 1. projectLogicalDevices stabilizes on preferred online relay (dell-7400) even when home-pc has newer lastSeenAt
  const listed = await handleGetDevices({ headers: ownerHeaders });
  assert.equal(listed.status, 200);
  assert.equal(listed.jsonBody.devices.length, 1);
  assert.equal(listed.jsonBody.devices[0].deviceId, 'stackchan-dell-7400');
  assert.equal(listed.jsonBody.devices[0].displayName, 'StackChan');
  assert.equal(listed.jsonBody.devices[0].diagnostics.audioFrontend.denoiseBackend, 'sherpa-onnx-gtcrn');

  // 2. Live hardware command (get_diagnostics without relayId) routes to preferred online relay dell-7400, NOT standby sibling home-pc
  const diagCmd = await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-dell-7400' },
    json: async () => ({ action: 'get_diagnostics', payload: {} }),
  });
  assert.equal(diagCmd.status, 202);
  const hbDellDiag = await handlePostDeviceHeartbeat({
    headers: dellHeaders,
    json: async () => ({ deviceId: 'stackchan-dell-7400', role: 'relay', lanUrl: 'http://192.168.31.150:18790' }),
  });
  const hbHomeDiag = await handlePostDeviceHeartbeat({
    headers: homePcHeaders,
    json: async () => ({ deviceId: 'stackchan-home-pc', role: 'relay', lanUrl: 'http://192.168.31.80:18790' }),
  });
  assert.equal(hbDellDiag.jsonBody.commands.some((c) => c.action === 'get_diagnostics'), true, 'dell-7400 must receive get_diagnostics');
  assert.equal(hbHomeDiag.jsonBody.commands.some((c) => c.action === 'get_diagnostics'), false, 'standby home-pc must NOT receive get_diagnostics');

  // 3. Explicit trigger_update with payload.relayId === existing.deviceId targets ONLY dell-7400 (no fanout to home-pc)
  const updCmd = await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-dell-7400' },
    json: async () => ({ action: 'trigger_update', payload: { relayId: 'stackchan-dell-7400' } }),
  });
  assert.equal(updCmd.status, 202);
  const hbDellUpd = await handlePostDeviceHeartbeat({
    headers: dellHeaders,
    json: async () => ({ deviceId: 'stackchan-dell-7400', role: 'relay', lanUrl: 'http://192.168.31.150:18790' }),
  });
  const hbHomeUpd = await handlePostDeviceHeartbeat({
    headers: homePcHeaders,
    json: async () => ({ deviceId: 'stackchan-home-pc', role: 'relay', lanUrl: 'http://192.168.31.80:18790' }),
  });
  assert.equal(hbDellUpd.jsonBody.commands.some((c) => c.action === 'trigger_update'), true, 'dell-7400 must receive targeted trigger_update');
  assert.equal(hbHomeUpd.jsonBody.commands.some((c) => c.action === 'trigger_update'), false, 'home-pc must NOT receive trigger_update targeted at dell-7400');

  // 4. When preferredRelayHostId is cleared and existing (dell-7400) is online, commands to dell-7400 still stay on dell-7400 instead of bouncing to sibling
  await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-dell-7400' },
    json: async () => ({ action: 'set_relay_mode', payload: { mode: 'lan', relayHostId: '' } }),
  });
  await handlePostDeviceHeartbeat({ headers: dellHeaders, json: async () => ({ deviceId: 'stackchan-dell-7400', role: 'relay', lanUrl: 'http://192.168.31.150:18790' }) });
  await handlePostDeviceHeartbeat({ headers: homePcHeaders, json: async () => ({ deviceId: 'stackchan-home-pc', role: 'relay', lanUrl: 'http://192.168.31.80:18790' }) });
  const headCmd = await handlePostDeviceCommand({
    headers: ownerHeaders,
    params: { deviceId: 'stackchan-dell-7400' },
    json: async () => ({ action: 'move_head', payload: { yaw: 10, pitch: 5 } }),
  });
  assert.equal(headCmd.status, 202);
  const hbDellHead = await handlePostDeviceHeartbeat({ headers: dellHeaders, json: async () => ({ deviceId: 'stackchan-dell-7400', role: 'relay', lanUrl: 'http://192.168.31.150:18790' }) });
  const hbHomeHead = await handlePostDeviceHeartbeat({ headers: homePcHeaders, json: async () => ({ deviceId: 'stackchan-home-pc', role: 'relay', lanUrl: 'http://192.168.31.80:18790' }) });
  assert.equal(hbDellHead.jsonBody.commands.some((c) => c.action === 'move_head'), true, 'online relay primary must keep move_head when prefHost is unset');
  assert.equal(hbHomeHead.jsonBody.commands.some((c) => c.action === 'move_head'), false, 'sibling relay must not hijack move_head from online relay primary');

  // 5. Failover: when dell-7400 goes offline, commands to stackchan-dell-7400 fail over to online sibling home-pc
  const staleNow = Date.now() + DEVICE_ONLINE_WINDOW_MS + 60_000;
  await recordDeviceHeartbeat(store, {
    hostId: 'home-copilot',
    now: staleNow,
    body: { deviceId: 'stackchan-home-pc', role: 'relay', lanUrl: 'http://192.168.31.80:18790' },
  });
  const failoverRes = await dispatchDeviceCommand(store, {
    deviceId: 'stackchan-dell-7400',
    action: 'get_diagnostics',
    payload: {},
    now: staleNow + 1000,
  });
  assert.equal(failoverRes.ok, true);
  assert.equal(failoverRes.deviceOnline, true);
  assert.deepEqual(failoverRes.targetDeviceIds, ['stackchan-home-pc']);
  const hbHomeFailover = await recordDeviceHeartbeat(store, {
    hostId: 'home-copilot',
    now: staleNow + 2000,
    body: { deviceId: 'stackchan-home-pc', role: 'relay', lanUrl: 'http://192.168.31.80:18790' },
  });
  assert.equal(hbHomeFailover.commands.some((c) => c.action === 'get_diagnostics'), true, 'offline relay primary must fail over to online sibling');

  // 6. Legacy non-relay cloud primary still keeps cloud-mode commands when online and delegates to LAN relay in lan mode
  const legacyNow = staleNow + 10_000;
  await recordDeviceHeartbeat(store, {
    hostId: 'stackchan-cloud',
    now: legacyNow,
    body: { deviceId: 'stackchan', role: 'device' },
  });
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    now: legacyNow,
    body: { deviceId: 'stackchan-dell-7400', role: 'relay', lanUrl: 'http://192.168.31.150:18790' },
  });
  await dispatchDeviceCommand(store, {
    deviceId: 'stackchan',
    action: 'set_relay_mode',
    payload: { mode: 'cloud' },
    now: legacyNow + 100,
  });
  const cloudDiag = await dispatchDeviceCommand(store, {
    deviceId: 'stackchan',
    action: 'get_diagnostics',
    payload: {},
    now: legacyNow + 200,
  });
  assert.deepEqual(cloudDiag.targetDeviceIds, ['stackchan'], 'online non-relay cloud primary must keep cloud-mode commands');
  await dispatchDeviceCommand(store, {
    deviceId: 'stackchan',
    action: 'set_relay_mode',
    payload: { mode: 'lan', relayHostId: 'home-dell-7400-copilot' },
    now: legacyNow + 300,
  });
  const lanDiag = await dispatchDeviceCommand(store, {
    deviceId: 'stackchan',
    action: 'get_diagnostics',
    payload: {},
    now: legacyNow + 400,
  });
  assert.deepEqual(lanDiag.targetDeviceIds, ['stackchan-dell-7400'], 'online non-relay cloud primary must delegate lan-mode commands to preferred LAN relay');
});

test('device heartbeat sanitizes, retains, and projects diagnostics.hardwareHealth (Wi-Fi RSSI, battery, resetReason, diagnosis)', async (t) => {
  const env = {
    HUB_SESSION_SECRET: 'test-only-hw-health-secret',
    HUB_MEMBERS_JSON: JSON.stringify([{ role: 'owner', memberId: 'owner' }]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({ 'home-dell-7400-copilot': 'dell-tok' }),
  };
  for (const [key, value] of Object.entries(env)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => (prev === undefined ? delete process.env[key] : (process.env[key] = prev)));
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());
  const ownerHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const dellHeaders = { 'x-hub-host-id': 'home-dell-7400-copilot', 'x-hub-host-token': 'dell-tok' };
  const sampleAt = new Date().toISOString();

  const hb1 = await handlePostDeviceHeartbeat({
    headers: dellHeaders,
    json: async () => ({
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      diagnostics: {
        hardwareHealth: {
          updatedAt: sampleAt,
          wifiRssi: -83,
          wifiSignal: 'weak',
          wifiChannel: 6,
          batteryLevel: 16,
          batteryCharging: false,
          batteryDischarging: true,
          resetReason: 'brownout',
          resetReasonCode: 9,
          uptimeS: 42,
          freeHeap: 152000,
          minFreeHeap: 118000,
          lanPingRttMs: 14,
          lanPingLossPct: 20,
          counts24h: { otaChecks: 4, pingTimeouts: 2, abnormalDisconnects: 3, relayShutdowns: 1, normalDisconnects: 0 },
          diagnosis: { status: 'critical', code: 'power_brownout', label: '欠压重启', summary: '检测到 ESP32 欠压重启 (brownout)' },
          recentEvents: [{ at: sampleAt, kind: 'ota_check', resetReason: 'brownout', rssi: -83, batteryLevel: 16 }],
          secretToken: 'must-strip',
        },
      },
    }),
  });
  assert.equal(hb1.status, 200);

  const listed1 = await handleGetDevices({ headers: ownerHeaders });
  assert.equal(listed1.status, 200);
  const hw1 = listed1.jsonBody.devices[0].diagnostics?.hardwareHealth;
  assert.ok(hw1, 'GET /api/devices must project diagnostics.hardwareHealth');
  assert.equal(hw1.wifiRssi, -83);
  assert.equal(hw1.batteryLevel, 16);
  assert.equal(hw1.batteryCharging, false);
  assert.equal(hw1.resetReason, 'brownout');
  assert.equal(hw1.resetReasonCode, 9);
  assert.equal(hw1.lanPingRttMs, 14);
  assert.equal(hw1.lanPingLossPct, 20);
  assert.equal(hw1.counts24h.pingTimeouts, 2);
  assert.equal(hw1.diagnosis.code, 'power_brownout');
  assert.equal('secretToken' in hw1, false);

  const hb2 = await handlePostDeviceHeartbeat({
    headers: dellHeaders,
    json: async () => ({
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      diagnostics: { audioFrontend: { highpassHz: 80, denoiseAvailable: true, denoiseBackend: 'sherpa-onnx-gtcrn', vadAvailable: true, vadBackend: 'silero-onnx' } },
    }),
  });
  assert.equal(hb2.status, 200);
  const listed2 = await handleGetDevices({ headers: ownerHeaders });
  assert.equal(listed2.jsonBody.devices[0].diagnostics?.hardwareHealth?.resetReason, 'brownout');
  assert.equal(listed2.jsonBody.devices[0].diagnostics?.hardwareHealth?.wifiRssi, -83);

  // Fresh observed heartbeat with cleared lanPingLossPct=null must NOT backfill stale lanPingLossPct=20
  const hb3 = await handlePostDeviceHeartbeat({
    headers: dellHeaders,
    json: async () => ({
      deviceId: 'stackchan-dell-7400',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      diagnostics: {
        hardwareHealth: {
          updatedAt: new Date(Date.now() + 5000).toISOString(),
          wifiRssi: -52,
          wifiSignal: 'strong',
          batteryLevel: 95,
          batteryCharging: true,
          resetReason: 'poweron',
          lanPingRttMs: 8,
          lanPingLossPct: null,
          counts24h: { otaChecks: 1, pingTimeouts: 0, abnormalDisconnects: 0, relayShutdowns: 0, normalDisconnects: 0 },
          diagnosis: { status: 'ok', code: 'healthy', label: '硬件与网络健康', summary: 'Wi-Fi -52 dBm' },
        },
      },
    }),
  });
  assert.equal(hb3.status, 200);
  const listed3 = await handleGetDevices({ headers: ownerHeaders });
  assert.equal(listed3.jsonBody.devices[0].diagnostics?.hardwareHealth?.lanPingLossPct, null);
  assert.equal(listed3.jsonBody.devices[0].diagnostics?.hardwareHealth?.diagnosis?.code, 'healthy');
});

test('Slice 3A: deviceCapabilities registry enforces kind-scoped commands for camera, mobile_robot, and stackchan', async () => {
  const {
    CORE_DEVICE_COMMANDS,
    DEVICE_KIND_CAPABILITIES,
    ALLOWED_DEVICE_COMMANDS,
    normalizeDeviceKind,
    isCommandAllowedForKind,
    sanitizeMobileRobotCommand,
  } = require('../src/lib/deviceCapabilities');

  assert.ok(CORE_DEVICE_COMMANDS.includes('bind_session'));
  assert.ok(CORE_DEVICE_COMMANDS.includes('get_diagnostics'));
  assert.ok(DEVICE_KIND_CAPABILITIES.stackchan.includes('move_head'));
  assert.ok(DEVICE_KIND_CAPABILITIES.camera.includes('capture_photo'));
  assert.ok(DEVICE_KIND_CAPABILITIES.mobile_robot.includes('drive'));
  assert.ok(ALLOWED_DEVICE_COMMANDS.includes('drive'));
  assert.ok(ALLOWED_DEVICE_COMMANDS.includes('move_head'));

  assert.equal(normalizeDeviceKind(''), 'stackchan');
  assert.equal(normalizeDeviceKind(null), 'stackchan');
  assert.equal(normalizeDeviceKind('Camera'), 'camera');
  assert.equal(normalizeDeviceKind('MOBILE_ROBOT'), 'mobile_robot');

  assert.equal(isCommandAllowedForKind('camera', 'move_head'), false);
  assert.equal(isCommandAllowedForKind('camera', 'capture_photo'), true);
  assert.equal(isCommandAllowedForKind('camera', 'bind_session'), true);
  assert.equal(isCommandAllowedForKind('mobile_robot', 'drive'), true);
  assert.equal(isCommandAllowedForKind('mobile_robot', 'speak'), false);
  assert.equal(isCommandAllowedForKind('stackchan', 'move_head'), true);
  assert.equal(isCommandAllowedForKind('', 'move_head'), true);
  assert.equal(isCommandAllowedForKind('stackchan', 'drive'), false);
  assert.equal(typeof sanitizeMobileRobotCommand, 'function');

  const store = new MemoryStore();
  const now = Date.parse('2026-12-30T08:00:00.000Z');

  await recordDeviceHeartbeat(store, {
    hostId: 'cam-host',
    now,
    body: { deviceId: 'front-cam', displayName: 'Front Cam', kind: 'camera' },
  });
  await recordDeviceHeartbeat(store, {
    hostId: 'car-host',
    now,
    body: { deviceId: 'rover-01', displayName: 'Rover 01', kind: 'mobile_robot' },
  });
  await recordDeviceHeartbeat(store, {
    hostId: 'bot-host',
    now,
    body: { deviceId: 'desk-stackchan', displayName: 'Desk StackChan', kind: 'stackchan' },
  });

  // Camera rejects StackChan-only move_head, accepts capture_photo & bind_session
  const camMove = await enqueueDeviceCommand(store, {
    deviceId: 'front-cam',
    action: 'move_head',
    payload: { yaw: 10, pitch: 20 },
    requestedBy: 'owner',
    now,
  });
  assert.equal(camMove.ok, false);
  assert.equal(camMove.status, 400);
  assert.match(camMove.error, /not allowed|not supported/i);

  const camPhoto = await enqueueDeviceCommand(store, {
    deviceId: 'front-cam',
    action: 'capture_photo',
    payload: {},
    requestedBy: 'owner',
    now,
  });
  assert.equal(camPhoto.ok, true);

  const camBind = await enqueueDeviceCommand(store, {
    deviceId: 'front-cam',
    action: 'bind_session',
    payload: { sessionId: 'sess_cam_1' },
    requestedBy: 'owner',
    now,
  });
  assert.equal(camBind.ok, true);

  // Existing StackChan commands remain 100% backward-compatible
  for (const [action, payload] of [
    ['move_head', { yaw: 15, pitch: 10, speed: 200 }],
    ['speak', { text: 'hello world' }],
    ['set_led', { red: 10, green: 20, blue: 30 }],
    ['set_volume', { volume: 65 }],
    ['bind_werewolf', { gameId: 'ww_1' }],
  ]) {
    const res = await enqueueDeviceCommand(store, {
      deviceId: 'desk-stackchan',
      action,
      payload,
      requestedBy: 'owner',
      now,
    });
    assert.equal(res.ok, true, `stackchan should allow ${action}`);
  }
  const scDrive = await enqueueDeviceCommand(store, {
    deviceId: 'desk-stackchan',
    action: 'drive',
    payload: { velocity: 0.3, durationMs: 500, watchdogTimeoutMs: 200 },
    requestedBy: 'owner',
    now,
  });
  assert.equal(scDrive.ok, false);
  assert.equal(scDrive.status, 400);
});

test('Slice 3A: mobile_robot sanitizer enforces hard safety bounds for drive, patrol, stop, and dock', async () => {
  const store = new MemoryStore();
  const now = Date.parse('2026-12-30T08:05:00.000Z');
  await recordDeviceHeartbeat(store, {
    hostId: 'car-host',
    now,
    body: { deviceId: 'rover-01', displayName: 'Rover 01', kind: 'mobile_robot' },
  });

  // Invalid drive payloads must be rejected with 400
  const badDrives = [
    { velocity: 0.5, durationMs: 500 }, // missing watchdogTimeoutMs
    { velocity: 0.5, durationMs: 500, watchdogTimeoutMs: 501 }, // watchdogTimeoutMs > 500
    { velocity: 0.5, durationMs: 500, watchdogTimeoutMs: 40 }, // watchdogTimeoutMs < 50
    { velocity: 1.5, durationMs: 500, watchdogTimeoutMs: 200 }, // velocity > 1.0
    { velocity: -1.1, durationMs: 500, watchdogTimeoutMs: 200 }, // velocity < -1.0
    { durationMs: 500, watchdogTimeoutMs: 200 }, // missing velocity
    { velocity: 0.5, durationMs: 6000, watchdogTimeoutMs: 200 }, // durationMs > 5000
    { velocity: 0.5, durationMs: 10, watchdogTimeoutMs: 200 }, // durationMs < 50
    { velocity: 0.5, durationMs: 500, watchdogTimeoutMs: 200, angularVelocity: 2.5 }, // angularVelocity > 2.0
    { velocity: 0.5, durationMs: 500, watchdogTimeoutMs: 200, minBatteryPct: 14 },
  ];
  for (const payload of badDrives) {
    const res = await enqueueDeviceCommand(store, {
      deviceId: 'rover-01',
      action: 'drive',
      payload,
      requestedBy: 'owner',
      now,
    });
    assert.equal(res.ok, false, `expected drive rejection for ${JSON.stringify(payload)}`);
    assert.equal(res.status, 400);
  }

  // Invalid patrol payloads must be rejected with 400
  const badPatrols = [
    { maxVelocity: 0.01, maxDurationMs: 5000, watchdogTimeoutMs: 200, minBatteryPct: 20 }, // maxVelocity < 0.05
    { maxVelocity: 1.2, maxDurationMs: 5000, watchdogTimeoutMs: 200, minBatteryPct: 20 }, // maxVelocity > 1.0
    { maxVelocity: 0.5, maxDurationMs: 500, watchdogTimeoutMs: 200, minBatteryPct: 20 }, // maxDurationMs < 1000
    { maxVelocity: 0.5, maxDurationMs: 700000, watchdogTimeoutMs: 200, minBatteryPct: 20 }, // maxDurationMs > 600000
    { maxVelocity: 0.5, maxDurationMs: 5000, watchdogTimeoutMs: 600, minBatteryPct: 20 }, // watchdogTimeoutMs > 500
    { maxVelocity: 0.5, maxDurationMs: 5000, watchdogTimeoutMs: 200 }, // missing minBatteryPct
    { maxVelocity: 0.5, maxDurationMs: 5000, watchdogTimeoutMs: 200, minBatteryPct: 5 }, // minBatteryPct < 10
  ];
  for (const payload of badPatrols) {
    const res = await enqueueDeviceCommand(store, {
      deviceId: 'rover-01',
      action: 'patrol',
      payload,
      requestedBy: 'owner',
      now,
    });
    assert.equal(res.ok, false, `expected patrol rejection for ${JSON.stringify(payload)}`);
    assert.equal(res.status, 400);
  }

  // Valid drive (default minBatteryPct=15)
  const goodDriveDefault = await enqueueDeviceCommand(store, {
    deviceId: 'rover-01',
    action: 'drive',
    payload: { velocity: 0.4, durationMs: 1000, watchdogTimeoutMs: 250 },
    requestedBy: 'owner',
    now,
  });
  assert.equal(goodDriveDefault.ok, true);
  assert.equal(goodDriveDefault.command.payload.velocity, 0.4);
  assert.equal(goodDriveDefault.command.payload.durationMs, 1000);
  assert.equal(goodDriveDefault.command.payload.watchdogTimeoutMs, 250);
  assert.equal(goodDriveDefault.command.payload.minBatteryPct, 15);

  // Valid drive with angularVelocity and custom minBatteryPct
  const goodDriveFull = await enqueueDeviceCommand(store, {
    deviceId: 'rover-01',
    action: 'drive',
    payload: { velocity: -0.5, durationMs: 800, watchdogTimeoutMs: 300, angularVelocity: 1.2, minBatteryPct: 25 },
    requestedBy: 'owner',
    now,
  });
  assert.equal(goodDriveFull.ok, true);
  assert.equal(goodDriveFull.command.payload.angularVelocity, 1.2);
  assert.equal(goodDriveFull.command.payload.minBatteryPct, 25);

  // Valid patrol, stop, dock
  const goodPatrol = await enqueueDeviceCommand(store, {
    deviceId: 'rover-01',
    action: 'patrol',
    payload: { maxVelocity: 0.6, maxDurationMs: 60000, watchdogTimeoutMs: 200, minBatteryPct: 20 },
    requestedBy: 'owner',
    now,
  });
  assert.equal(goodPatrol.ok, true);
  assert.equal(goodPatrol.command.payload.maxVelocity, 0.6);
  assert.equal(goodPatrol.command.payload.minBatteryPct, 20);

  const goodStop = await enqueueDeviceCommand(store, {
    deviceId: 'rover-01',
    action: 'stop',
    payload: {},
    requestedBy: 'owner',
    now,
  });
  assert.equal(goodStop.ok, true);

  const goodDock = await enqueueDeviceCommand(store, {
    deviceId: 'rover-01',
    action: 'dock',
    payload: {},
    requestedBy: 'owner',
    now,
  });
  assert.equal(goodDock.ok, true);

  // Valid set_oled (line 0..3, text <= 24 chars, empty string clears)
  const goodOled = await enqueueDeviceCommand(store, {
    deviceId: 'rover-01',
    action: 'set_oled',
    payload: { lineNum: 2, text: 'Hello Rover' },
    requestedBy: 'owner',
    now,
  });
  assert.equal(goodOled.ok, true);
  assert.deepEqual(goodOled.command.payload, { lineNum: 2, text: 'Hello Rover' });

  const clearOled = await enqueueDeviceCommand(store, {
    deviceId: 'rover-01',
    action: 'set_oled',
    payload: { text: '' },
    requestedBy: 'owner',
    now,
  });
  assert.equal(clearOled.ok, true);
  assert.deepEqual(clearOled.command.payload, { lineNum: 0, text: '' });

  // Invalid set_oled payloads rejected fail-closed
  for (const badPayload of [
    { lineNum: 4, text: 'oops' },
    { lineNum: -1, text: 'oops' },
    { lineNum: 0, text: 'x'.repeat(25) },
    { lineNum: 0, text: 12345 },
    { lineNum: 0 },
  ]) {
    const res = await enqueueDeviceCommand(store, {
      deviceId: 'rover-01',
      action: 'set_oled',
      payload: badPayload,
      requestedBy: 'owner',
      now,
    });
    assert.equal(res.ok, false, `expected set_oled rejection for ${JSON.stringify(badPayload)}`);
    assert.equal(res.status, 400);
  }
});




