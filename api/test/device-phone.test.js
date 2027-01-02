'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { signSessionToken } = require('../src/lib/auth');
const { recordDeviceHeartbeat, sanitizeCommandPayload } = require('../src/lib/deviceRegistry');
const { handlePostDeviceCommand, handleGetDeviceCommandResult, handleGetDevices } = require('../src/functions/devices');
const { handleUploadTvAttachment, handleDownloadAttachment } = require('../src/functions/attachments');
const { createDirectTurnSubmitter } = require('../src/lib/sessionDirectTurn');
const { classifyChiefHandoffSensitivity } = require('../src/lib/chiefHandoffPolicy');

const actions = {
  phone_status: {}, phone_snapshot: { maxElements: 10 }, phone_screenshot: {},
  phone_action: { action: 'tap', ref: '@e1' },
};

test('phone RPC accepts only typed targets, bounded observations and action-specific fields', () => {
  const check = (payload) => sanitizeCommandPayload('phone_action', payload);
  for (const input of [
    { action: 'launch_app', packageName: 'org.example.reader' }, { action: 'tap', x: 0, y: 30 },
    { action: 'tap', ref: '@e120' }, { action: 'type_text', ref: '@e1', text: 'a'.repeat(200) },
    { action: 'swipe', direction: 'up' }, { action: 'press_key', key: 'back' },
  ]) assert.deepEqual(check(input), { ok: true, payload: input });
  for (const input of [
    { action: 'shell' }, { action: 'constructor' }, { action: 'launch_app', packageName: 'a.b;bad' },
    { action: 'tap', ref: '@e0' }, { action: 'tap', ref: '@e1', x: 1, y: 2 }, { action: 'tap', x: '1', y: 2 },
    { action: 'tap', x: 1 }, { action: 'tap', x: -1, y: 1 }, { action: 'tap', x: 1.2, y: 3 },
    { action: 'type_text', text: 'a'.repeat(201) }, { action: 'type_text', text: 'a;bad' },
    { action: 'swipe', direction: 'north' }, { action: 'press_key', key: 'power' },
    { action: 'press_key', key: 'home', text: 'bad' },
  ]) assert.equal(check(input).ok, false);
  for (const [name, payload] of Object.entries(actions)) {
    const valid = name === 'phone_screenshot' ? { sessionId: 's' } : payload;
    assert.deepEqual(sanitizeCommandPayload(name, valid).payload, valid);
    for (const extra of [{ shell: 'bad' }, { command: 'bad' }, { serial: '--bad' }, { serial: 'example.org:1' },
      { serial: '203.0.113.1:1234' }, { serial: 'x;bad' }, { adbBin: 'bad' }]) {
      assert.equal(sanitizeCommandPayload(name, { ...valid, ...extra }).ok, false);
    }
  }
  assert.equal(sanitizeCommandPayload('phone_screenshot', {}).ok, false);
  assert.equal(sanitizeCommandPayload('phone_snapshot', { maxElements: 120 }).ok, true);
  for (const maxElements of [9, 121, '10', 12.5]) assert.equal(sanitizeCommandPayload('phone_snapshot', { maxElements }).ok, false);
});

async function setup(t) {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const env = {
    HUB_SESSION_SECRET: 'test-only-phone-fixture',
    HUB_HOST_TOKENS_JSON: JSON.stringify({ compute: 'test-compute', gateway: 'test-gateway' }),
    HUB_MEMBERS_JSON: JSON.stringify(['owner', 'family', 'kid'].map(role => ({
      memberId: role, displayName: role, role, allowedHosts: ['*'], passcode: '1111',
    }))),
  };
  const old = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    resetStoreForTest(null);
    for (const key of Object.keys(env)) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  });
  const deviceId = 'phone-gateway';
  const heartbeat = (commandResults = [], extra = {}) => recordDeviceHeartbeat(store, {
    hostId: 'gateway', body: { deviceId, kind: 'stackchan', commandResults, ...extra },
  });
  await heartbeat();
  for (const sessionId of ['desktop', 'other', 'voice', 'read', 'bound', 'family', 'kid']) {
    await store.createSession({ sessionId, hostId: 'compute', title: 'Test',
      memberId: ['family', 'kid'].includes(sessionId) ? sessionId : 'owner',
      phaseProfile: sessionId === 'voice' ? 'stackchan' : '' });
    await store.appendMessage(sessionId, { role: 'user', executionMode: sessionId === 'read' ? 'readonly' : 'hitl' });
  }
  const host = (name) => new Headers({ 'x-hub-host-id': name, 'x-hub-host-token': `test-${name}` });
  const member = role => new Headers({ cookie: `hub_session=${signSessionToken(role, process.env)}` });
  const post = (action, sessionId, payload = actions[action], headers = host('compute')) =>
    handlePostDeviceCommand({ headers, params: { deviceId }, json: async () => ({ action, sessionId, payload }) });
  const read = (commandId, sessionId, headers = host('compute')) => handleGetDeviceCommandResult({
    headers, params: { deviceId, commandId }, query: new URLSearchParams({ sessionId }),
  });
  return { store, heartbeat, post, read, member, host };
}

async function activateRoverTurn(store, sessionId, executionMode = 'hitl') {
  const { memberId, hostId, isSuperMaster } = await store.getSession(sessionId);
  const turnId = `t_${sessionId}`;
  const user = await store.appendMessage(sessionId, { role: 'user', turnId, executionMode });
  await store.updateSession(sessionId, {
    queueActiveTurns: { [turnId]: { hostId, memberId } },
    ...(isSuperMaster && { superMasterActiveTurns: { [turnId]: { hostId, sourceMessageId: user.messageId } } }),
  });
  return turnId;
}

test('rover RPC allows node members, rejects excessive readonly motion and preempts pending drives', async t => {
  const { store, host, member, post } = await setup(t);
  const beat = (level, now = Date.now()) => recordDeviceHeartbeat(store, { hostId: 'gateway', now, body: {
    deviceId: 'car', kind: 'mobile_robot', hardwareReachable: true, hardwareHealth: { battery: { level } },
  } });
  const command = (sessionId, action, payload, headers = host('compute')) => handlePostDeviceCommand({
    headers, params: { deviceId: 'car' }, json: async () => ({
      action, payload, ...(sessionId && { sessionId, sourceTurnId: `t_${sessionId}` }),
    }),
  });
  const drive = { velocity: 0.2, angularVelocity: 0, durationMs: 500, watchdogTimeoutMs: 500, minBatteryPct: 15 };
  await beat(65);
  assert.equal((await command('voice', 'drive', drive)).jsonBody.code, 'ROVER_ACTIVE_TURN_REQUIRED');
  for (const id of ['desktop', 'family', 'kid']) await activateRoverTurn(store, id);
  await activateRoverTurn(store, 'read', 'readonly');
  const missingSession = await handlePostDeviceCommand({
    headers: host('compute'), params: { deviceId: 'car' }, query: new URLSearchParams({ sessionId: 'family' }),
    json: async () => ({ action: 'drive', sourceTurnId: 't_family', payload: drive }),
  });
  assert.equal(missingSession.status, 403);
  assert.equal(missingSession.jsonBody.doNotRetry, true);
  assert.equal((await command('desktop', 'set_oled', { lineNum: 0, text: 'OLED READY' })).status, 202);
  for (const payload of [{ text: 'x'.repeat(25) }, { lineNum: 4, text: '' }, { lineNum: 1.5, text: '' },
    { lineNum: null, text: '' }, { text: 'bad\ntext' }, { text: 'ok', extra: true }]) {
    assert.equal((await command('desktop', 'set_oled', payload)).status, 400);
  }
  assert.equal((await command('read', 'drive', { velocity: -0.5 })).status, 400);
  assert.equal((await command('read', 'drive', drive)).status, 202);
  const standard = await command('desktop', 'drive', { velocity: -0.5, angularVelocity: 2, durationMs: 5000 });
  assert.equal(standard.status, 202);
  assert.deepEqual(standard.jsonBody.command.payload, { ...drive, velocity: -0.5, angularVelocity: 2, durationMs: 5000 });
  for (const sid of ['family', 'kid']) {
    for (const [action, payload] of [['drive', drive], ['set_led', { red: 0, green: 1, blue: 2 }],
      ['set_oled', { lineNum: 0, text: 'T1' }]]) {
      assert.equal((await command(sid, action, payload)).status, 202);
      assert.equal((await command(null, action, payload, member(sid))).status, 202);
    }
    assert.equal((await command(sid, 'stop', {})).status, 202);
    assert.equal((await command(sid, 'dock', {})).status, 202);
    assert.equal((await command(sid, 'get_diagnostics', {})).status, 202);
  }
  await store.saveAgentNode({ agentId: 'gateway', allowedMembers: ['owner'] });
  for (const [action, payload] of [['drive', drive], ['set_led', { brightness: 5 }], ['set_oled', { text: 'T1' }],
    ['stop', {}], ['dock', {}], ['get_diagnostics', {}]]) {
    for (const headers of [member('kid'), host('compute')]) {
      const response = await command('kid', action, payload, headers);
      assert.equal(response.status, 403, action);
      assert.equal(response.jsonBody.doNotRetry, true);
    }
  }
  await beat(65);
  for (const fields of [{ velocity: 0.51 }, { velocity: -0.51 }, { velocity: '0.1' }, { angularVelocity: 2.1 },
    { watchdogTimeoutMs: 501 }, { durationMs: 5001 }, { durationMs: 60.2 }, { minBatteryPct: 14 }, { extra: true }]) {
    assert.equal((await command('desktop', 'drive', { ...drive, ...fields })).status, 400, JSON.stringify(fields));
  }
  assert.equal((await command('desktop', 'set_led', { brightness: 256 })).status, 400);
  assert.equal((await post('set_led', 'desktop', { brightness: 255 })).status, 400);
  assert.equal((await beat(10)).commands.length, 0);
  assert.notEqual((await command('desktop', 'drive', drive)).status, 202);
  await beat(65);
  await beat(null);
  assert.notEqual((await command('desktop', 'drive', drive)).status, 202, 'missing battery must not reuse a previous reading');
  assert.equal((await beat(65)).commands.length, 0);
  assert.equal((await command('desktop', 'set_led', { brightness: 255 })).status, 202);
  assert.equal((await command('desktop', 'drive', drive)).status, 202);
  const { commands } = await beat(65);
  assert.deepEqual(commands.map(c => c.payload), [{ brightness: 255 }, drive]);
  assert.equal((await command('desktop', 'drive', drive)).status, 202);
  assert.equal((await command('voice', 'stop', {})).status, 202);
  assert.deepEqual((await beat(65)).commands.map(c => c.action), ['stop']);
  assert.equal((await command('desktop', 'drive', drive)).status, 202);
  assert.equal((await beat(65, Date.now() + 10001)).commands.length, 0, 'never replay expired motion on reconnect');
});

test('StackChan set_oled checks reachability and revalidates the active turn on registry retries, not drive battery', async t => {
  const { store, host } = await setup(t);
  const sessionId = 'voice', sourceTurnId = await activateRoverTurn(store, sessionId);
  const beat = (hardwareReachable = true, now = Date.now()) => recordDeviceHeartbeat(store, { hostId: 'gateway', now, body: {
    deviceId: 'car', kind: 'mobile_robot', hardwareReachable, hardwareHealth: { battery: { level: 5 } },
  } });
  const send = (action = 'set_oled', payload = { lineNum: 1, text: 'OK' }) => handlePostDeviceCommand({
    headers: host('compute'), params: { deviceId: 'car' }, json: async () => ({ sessionId, sourceTurnId, action, payload }),
  });
  await beat();
  assert.equal((await send()).status, 202);
  assert.equal((await send('drive', { velocity: 0.1 })).status, 400);
  assert.deepEqual((await beat(false)).commands.map(c => c.action), ['set_oled']);
  assert.equal((await send()).status, 400);
  await beat(true, Date.now() - 60_000);
  assert.equal((await send()).status, 400);
  await beat();

  for (const change of [
    () => store.updateSession(sessionId, { queueActiveTurns: {} }),
    () => store.appendMessage(sessionId, { role: 'user', turnId: 'newer', executionMode: 'hitl' }),
    () => store.appendMessage(sessionId, { role: 'user', turnId: sourceTurnId, executionMode: 'no_tools' }),
    () => store.updateSession(sessionId, { archivedAt: new Date().toISOString() }),
  ]) {
    await activateRoverTurn(store, sessionId);
    t.mock.method(store, 'saveDeviceRegistry', async () => {
      await change();
      return false;
    }, { times: 1 });
    const response = await send();
    assert.equal(response.status, 403);
    assert.equal(response.jsonBody.code, 'ROVER_ACTIVE_TURN_REQUIRED');
    assert.equal(response.jsonBody.doNotRetry, true);
    assert.deepEqual((await beat()).commands, []);
  }
});

test('a newly bound StackChan session cannot enqueue an already validated desktop drive', async t => {
  const { store, host } = await setup(t);
  const sessionId = 'family', sourceTurnId = await activateRoverTurn(store, sessionId);
  const beat = () => recordDeviceHeartbeat(store, { hostId: 'gateway', body: {
    deviceId: 'car', kind: 'mobile_robot', hardwareReachable: true, hardwareHealth: { battery: { level: 65 } },
  } });
  await beat();
  const save = store.saveDeviceRegistry.bind(store);
  t.mock.method(store, 'saveDeviceRegistry', async () => {
    const current = await store.getDeviceRegistry();
    current.value.devices['phone-gateway'].authorizedGrant = { memberId: 'family', allowedHostId: 'compute', allowedSessionId: sessionId };
    await save(current.etag, current.value);
    return false;
  }, { times: 1 });
  const send = velocity => handlePostDeviceCommand({
    headers: host('compute'), params: { deviceId: 'car' },
    json: async () => ({ sessionId, sourceTurnId, action: 'drive', payload: { velocity } }),
  });
  const denied = await send(0.5);
  assert.equal(denied.status, 403);
  assert.equal(denied.jsonBody.doNotRetry, true);
  assert.deepEqual((await beat()).commands, []);
  assert.equal((await send(0.5)).status, 400);
  assert.equal((await send(0.25)).status, 202);
});

test('device discovery and generic dispatch honor capabilities, Chief, host session and owner ACL', async t => {
  const { store, host, member, post } = await setup(t);
  const beat = (deviceId, kind, extra) => recordDeviceHeartbeat(store, { hostId: 'gateway', body: { deviceId, kind, ...extra } });
  await beat('cam', 'camera', { health: { streaming: false, privacyMode: true, extra: 'omit-me' } });
  await beat('bot', 'mobile_robot', { supportedCommands: ['stop', 'patrol', 'drive'], hardwareHealth: { battery: { level: 70 } } });
  const devices = (await handleGetDevices({ headers: member('owner') })).jsonBody.devices;
  assert.deepEqual(devices.find(d => d.deviceId === 'cam').telemetry, { streaming: false, privacyMode: true });
  assert.deepEqual(devices.find(d => d.deviceId === 'bot').capabilities.sort(), ['drive', 'stop']);
  const send = (deviceId, sessionId, action, payload, headers = host('compute')) =>
    handlePostDeviceCommand({ headers, params: { deviceId }, json: async () => ({ action, payload, sessionId, sourceTurnId: `t_${sessionId}` }) });
  await store.createSession({ sessionId: 'chief', isSuperMaster: true, memberId: 'owner', hostId: 'compute' });
  await activateRoverTurn(store, 'chief', 'readonly');
  assert.equal((await send('bot', 'chief', 'drive', { velocity: 0.5 })).status, 400);
  const direct = await send('bot', 'chief', 'drive', { velocity: 0.25 });
  assert.equal(direct.status, 202);
  assert.equal(direct.jsonBody.command.payload.velocity, 0.25);
  await store.appendMessage('chief', { role: 'user', turnId: 't_chief', executionMode: 'readonly', chiefReadonly: true });
  await store.updateSession('chief', { superMasterActiveTurns: {} });
  for (const [action, payload] of [['stream_control', { action: 'start' }], ['privacy_mode', { enabled: true }]]) {
    for (const role of ['kid', 'family']) {
      assert.equal((await send('cam', role, action, payload)).status, 403);
      assert.equal((await send('cam', '', action, payload, member(role))).status, 403);
      assert.equal((await send('bot', '', 'patrol', {}, member(role))).status, 403);
    }
    assert.equal((await send('cam', 'chief', action, payload)).status, 403);
    assert.equal((await send('cam', 'voice', action, payload)).status, 202);
    assert.equal((await send('cam', 'voice', action, { ...payload, relayId: 'other' })).status, 400);
  }
  assert.equal((await send('bot', undefined, 'drive', { sessionId: 'desktop', velocity: 0.1 })).status, 403);
  const denied = await send('bot', 'chief', 'drive', { velocity: 0.1 });
  assert.equal(denied.status, 403);
  assert.equal(denied.jsonBody.doNotRetry, true);
  assert.equal((await send('bot', 'chief', 'stop', {})).status, 202);
  assert.equal((await send('bot', 'desktop', 'dock', {})).status, 400);
  assert.equal((await send('bot', 'desktop', 'stop', { extra: true })).status, 400);
  for (const action of ['bind_session', 'trigger_update', 'manage_voiceprints', 'bilibili_cookie_set', 'patrol']) {
    assert.equal((await post(action, 'desktop', {})).status, 403);
  }
  for (const [action, payload] of [['move_head', { yaw: 0 }], ['set_volume', { volume: 10 }], ['set_led', { red: 0, green: 1, blue: 2 }]]) {
    assert.equal((await post(action, 'voice', payload)).status, 202);
    assert.equal((await post(action, 'voice', { ...payload, extra: true })).status, 400);
  }
});

test('Hub preserves typed drive receipts, not raw adapter data or missing confirmations', async t => {
  const { store, host } = await setup(t);
  await recordDeviceHeartbeat(store, { hostId: 'gateway', body: {
    deviceId: 'car', kind: 'mobile_robot', commandResults: [
      { commandId: 'cmd', action: 'drive', ok: true, data: { durationMs: 125, velocity: 0.1, extra: 'omit-me' } },
      { commandId: 'missing', action: 'drive' },
      { commandId: 'oled', action: 'set_oled', ok: true, data: { lineNum: 2, text: 'omit-me' } },
    ],
  } });
  const receipt = async commandId => (await handleGetDeviceCommandResult({
    headers: host('compute'), params: { deviceId: 'car', commandId }, query: new URLSearchParams({ sessionId: 'voice' }),
  })).jsonBody.result;
  assert.deepEqual((await receipt('cmd')).data, { velocity: 0.1, durationMs: 125 });
  assert.equal((await receipt('missing')).ok, false);
  assert.deepEqual((await receipt('oled')).data, { lineNum: 2 });
  assert.doesNotMatch(JSON.stringify(await receipt('oled')), /omit-me/);
});

test('OLED retains safe line metadata in the durable trace and returns the matching hardware receipt', async t => {
  const { store, member } = await setup(t);
  const beat = commandResults => recordDeviceHeartbeat(store, { hostId: 'gateway', body: {
    deviceId: 'car', kind: 'mobile_robot', supportedCommands: ['set_oled', 'stop', 'get_diagnostics'],
    hardwareReachable: true, commandResults,
  } });
  await beat([]);
  const posted = await handlePostDeviceCommand({
    headers: member('owner'), params: { deviceId: 'car' },
    json: async () => ({ action: 'set_oled', payload: { lineNum: 2, text: 'private-display' } }),
  });
  assert.equal(posted.status, 202);
  const { commandId } = posted.jsonBody.command;
  await beat([]);
  await beat([{ commandId, action: 'set_oled', ok: true, data: { lineNum: 2, text: 'private-display' } }]);
  const response = await handleGetDeviceCommandResult({
    headers: member('owner'), params: { deviceId: 'car', commandId },
  });
  assert.equal(response.status, 200);
  assert.equal(response.jsonBody.status, 'completed');
  assert.equal(response.jsonBody.result.commandId, commandId);
  assert.deepEqual(response.jsonBody.trace.payloadSummary, { lineNum: 2 });
  assert.deepEqual(response.jsonBody.trace.data, { lineNum: 2 });
  assert.doesNotMatch(JSON.stringify(response.jsonBody), /private-display/);
});

test('owner-only dispatch and receipts; voice, bound and readonly hosts cannot access phone content', async t => {
  const { store, heartbeat, post, read, member } = await setup(t);
  await heartbeat([], { activeSession: { sessionId: 'bound' } });
  await store.updateSession('other', { executionMode: 'readonly' });
  for (const name of Object.keys(actions)) {
    for (const role of ['family', 'kid']) {
      assert.equal((await post(name, role)).status, 403);
      assert.equal((await post(name, role, actions[name], member(role))).status, 403);
    }
    for (const sid of ['read', 'voice', 'bound', 'other']) {
      const res = await post(name, sid);
      if (name === 'phone_status') assert.equal(res.status, 202);
      else {
        assert.equal(res.status, 403);
        assert.equal(res.jsonBody.code, 'PHONE_VOICE_APPROVAL_REQUIRED');
      }
    }
  }
  const typed = await post('phone_action', 'desktop', { action: 'type_text', text: 'private input' });
  assert.equal(typed.status, 202);
  assert.doesNotMatch(JSON.stringify(typed.jsonBody), /private input/);
  const { commandId } = typed.jsonBody.command;
  await heartbeat([{ commandId, action: 'phone_action', ok: false, sent: true, code: 'PHONE_HIGH_RISK_BLOCKED',
    error: 'private input', text: 'private input', diagnostics: { recentLogs: [{ message: 'private input' }] } }]);
  for (const sid of ['read', 'voice', 'kid', 'family']) assert.equal((await read(commandId, sid)).status, 403);
  const response = await read(commandId, 'desktop');
  assert.equal(response.jsonBody.result.code, 'PHONE_HIGH_RISK_BLOCKED');
  assert.equal(response.jsonBody.result.sent, true);
  assert.doesNotMatch(JSON.stringify(response.jsonBody), /private input/);
  assert.equal((await post('phone_action', '', actions.phone_action, member('owner'))).status, 202);
});

test('Chief must have writable policy; missing mode or ambiguous active turns never authorize reads', async t => {
  const { store, post } = await setup(t);
  await store.createSession({ sessionId: 'chief', hostId: 'compute', memberId: 'owner', isSuperMaster: true });
  const snapshot = () => post('phone_snapshot', 'chief');
  assert.equal((await snapshot()).status, 403);
  await store.appendMessage('chief', { role: 'user', executionMode: 'autopilot', turnId: 'current' });
  assert.equal((await snapshot()).status, 403);
  await store.saveSuperMasterPolicy('owner', { localEditPolicy: 'allow_edit' });
  assert.equal((await snapshot()).status, 202);
  await store.updateSession('chief', { queueActiveTurns: { current: {}, unknown: {} } });
  assert.equal((await snapshot()).status, 403);
});

test('phone ACL honors a server rebind over stale heartbeats and denies unknown bindings', async t => {
  const { store, post } = await setup(t);
  const current = await store.getDeviceRegistry();
  const device = current.value.devices['phone-gateway'];
  device.activeSession = { sessionId: 'desktop' };
  device.authorizedGrant = { allowedSessionId: 'bound' };
  await store.saveDeviceRegistry(current.etag, current.value);
  assert.equal((await post('phone_snapshot', 'bound')).status, 403);
  assert.equal((await post('phone_snapshot', 'desktop')).status, 202);
  store.getDeviceRegistry = async () => null;
  assert.equal((await post('phone_snapshot', 'desktop')).status, 403);
});

test('only an interactive writable owner turn advertises phone tools; binding changes revoke access', async t => {
  const { store, post, heartbeat } = await setup(t);
  const submit = createDirectTurnSubmitter({});
  const { buildOrdinaryDirectChatTools } = await import('../../adapters/shared/bridge/chief-handoff.mjs');
  for (const [sessionId, executionMode, count] of [
    ['voice', 'autopilot', 0], ['read', 'readonly', 0], ['kid', 'hitl', 0], ['other', 'hitl', 0], ['desktop', 'hitl', 4],
  ]) {
    const session = await store.getSession(sessionId);
    const member = { memberId: session.memberId, role: session.memberId };
    const prompt = sessionId === 'other' ? '[StackChan 语音对话] Test' : 'Test';
    let turn;
    const res = await submit({
      store, session, member, hostMap: new Map(), nodeMap: new Map(), body: {}, prompt, attachments: [],
      executionMode, deliveryMode: 'normal', memberPayload: member, options: {}, messageIdentity: {},
      dispatchPreparedTurn: async (_store, _host, envelope) => { turn = envelope; return { sent: true }; },
    });
    assert.equal(res.status, 202);
    const tools = buildOrdinaryDirectChatTools({}, { sessionId, turnId: turn.turnId, ...turn.payload });
    assert.equal(tools.filter(tool => tool.name.startsWith('phone_')).length, count);
    if (count) await store.updateSession(sessionId, { queueActiveTurns: { [turn.turnId]: { hostId: 'compute' } } });
  }
  assert.equal((await post('phone_snapshot', 'other')).status, 403);
  assert.equal((await post('phone_snapshot', 'desktop')).status, 202);
  await heartbeat([], { computeBinding: { hostId: 'compute', sessionId: 'desktop', toolPolicy: 'safe_readonly' } });
  assert.equal((await post('phone_snapshot', 'desktop')).status, 403);
  const sensitivity = classifyChiefHandoffSensitivity({
    prompt: '请查看手机屏幕', sourceSession: await store.getSession('voice'), scope: 'readonly',
  });
  assert.equal(sensitivity.voicePrivacyGateRequired, true);
});

test('private phone PNG requires the same session on dispatch, grant, receipt and stored attachment', async t => {
  const { store, post, heartbeat, host, read, member } = await setup(t);
  const upload = sessionId => handleUploadTvAttachment({
    headers: host('gateway'), params: { sessionId }, json: async () => ({
      filename: 'phone.png', mime: 'image/png',
      dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    }),
  });
  assert.equal((await post('phone_screenshot', 'desktop', { sessionId: 'other' })).status, 403);
  assert.equal((await post('phone_screenshot', undefined, { sessionId: 'other' })).status, 403);
  assert.equal((await post('phone_screenshot', 'family', {}, member('owner'))).status, 403);
  assert.equal((await upload('desktop')).status, 403);
  const dispatch = await post('phone_screenshot', 'desktop');
  assert.equal(dispatch.status, 202);
  assert.equal((await upload('other')).status, 403);
  const uploaded = await upload('desktop');
  assert.equal(uploaded.status, 201);
  const { commandId } = dispatch.jsonBody.command;
  const receipt = { commandId, action: 'phone_screenshot', ok: true, sessionId: 'desktop', attachments: [uploaded.jsonBody] };
  await heartbeat([receipt]);
  assert.equal((await read(commandId, 'other')).status, 403);
  assert.equal((await read(commandId, 'other', member('owner'))).status, 403);
  assert.equal((await read(commandId, 'desktop')).jsonBody.result.attachments[0].attachmentId, uploaded.jsonBody.attachmentId);
  const params = { memberId: 'owner', attachmentId: uploaded.jsonBody.attachmentId };
  assert.equal((await handleDownloadAttachment({ headers: host('gateway'), params })).status, 403);
  await heartbeat([{ ...receipt, sessionId: 'other' }]);
  assert.equal((await read(commandId, 'other')).status, 403);
  await store.updateSession('desktop', { archivedAt: new Date().toISOString() });
  assert.equal((await handleDownloadAttachment({ headers: host('compute'), params })).status, 403);
});
