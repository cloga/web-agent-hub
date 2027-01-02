'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { signSessionToken } = require('../src/lib/auth');
const { dispatchDeviceCommand, recordDeviceHeartbeat, getDeviceCommandResult, listDevices } = require('../src/lib/deviceRegistry');
const { handlePostDeviceHeartbeat, handlePostDeviceCommand, handleGetDeviceCommandResult } = require('../src/functions/devices');

const deviceId = 'car';
const drive = { velocity: 0, angularVelocity: 0.7, durationMs: 5000, watchdogTimeoutMs: 500, minBatteryPct: 15 };
const heartbeat = (store, now, commandResults = []) => recordDeviceHeartbeat(store, {
  now, hostId: 'gateway', body: { deviceId, kind: 'mobile_robot', commandResults },
});

test('HTTP 202 wakes only the device host with metadata and GET returns a redacted, correlated real receipt', async t => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const env = {
    HUB_SESSION_SECRET: randomUUID(),
    HUB_MEMBERS_JSON: JSON.stringify([{ memberId: 'owner', role: 'owner', displayName: 'Owner', allowedHosts: ['*'], passcode: '1111' }]),
    WEB_PUBSUB_CONNECTION_STRING: `Endpoint=https://fixture.invalid;AccessKey=${randomUUID()};Version=1.0;`,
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
  const headers = new Headers({ cookie: `hub_session=${signSessionToken('owner', process.env)}` });
  const send = (action, payload) => handlePostDeviceCommand({ headers, params: { deviceId }, json: async () => ({ action, payload }) });
  const read = async commandId => (await handleGetDeviceCommandResult({ headers, params: { deviceId, commandId } })).jsonBody;
  const events = [];
  const transport = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    events.push([decodeURIComponent(new URL(url).pathname), JSON.parse(init.body)]);
    return transport.promise;
  });
  await heartbeat(store);
  assert.equal((await send('drive', { ...drive, velocity: 20 })).status, 400);
  assert.equal(events.length, 0);
  const queued = await send('drive', drive);
  assert.equal(queued.status, 202);
  const { commandId, createdAt } = queued.jsonBody.command;
  assert.equal(events.length, 1);
  assert.match(events[0][0], /\/users\/host:gateway\/:send$/);
  assert.deepEqual(events[0][1], { type: 'device.command.pending', deviceId, commandId, action: 'drive' });
  transport.reject(new Error('offline'));
  const pending = await read(commandId);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.trace.ok, null);
  assert.deepEqual(pending.payloadSummary, drive);
  assert.equal(pending.createdAt, createdAt);
  assert.ok(pending.requestedBy);
  await heartbeat(store);
  const delivered = await read(commandId);
  assert.equal(delivered.status, 'in_progress');
  assert.ok(Date.parse(delivered.deliveredAt) >= Date.parse(createdAt));
  const data = { protocol: 't1', left: -0.35, right: 0.35,
    durationMs: 5000, effectiveDurationMs: 5000, watchdogTimeoutMs: 500 };
  await heartbeat(store, Date.now(), [{ commandId, action: 'drive', ok: true, data: { ...data, token: 'omit-me' } }]);
  const completed = await read(commandId);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.trace.ok, true);
  assert.deepEqual(completed.data, data);
  assert.deepEqual(completed.result.data, data);
  assert.equal(completed.completedAt, completed.result.completedAt);
  assert.equal(completed.deliveredAt, delivered.deliveredAt);
  assert.doesNotMatch(JSON.stringify(completed), /omit-me/);
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const other = (await send('drive', drive)).jsonBody.command.commandId;
  await heartbeat(store);
  await heartbeat(store, Date.now(), [{ commandId: other, action: 'drive', ok: true,
    data: { protocol: 't1', durationMs: 5001, effectiveDurationMs: 5001, watchdogTimeoutMs: 501 } }]);
  assert.deepEqual((await read(other)).result.data, { protocol: 't1' });
  const led = await send('set_led', { io4: 0, io5: 255 });
  assert.equal(led.status, 202);
  assert.equal((await send('set_led', { io4: 256, io5: 0 })).status, 400);
  assert.equal(events.length, 1);
});

test('heartbeat pushes only newly committed, sanitized rover results to the requesting member without awaiting transport', async t => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const token = randomUUID();
  const env = {
    HUB_HOST_TOKENS_JSON: JSON.stringify({ gateway: token }),
    HUB_MEMBERS_JSON: JSON.stringify([{ memberId: 'driver', role: 'owner', passcode: '1234' }]),
    WEB_PUBSUB_CONNECTION_STRING: `Endpoint=https://fixture.invalid;AccessKey=${randomUUID()};Version=1.0;`,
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
  const events = [];
  const transport = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', (url, init) => {
    events.push({ path: decodeURIComponent(new URL(url).pathname), message: JSON.parse(init.body), signal: init.signal });
    return transport.promise;
  });
  await heartbeat(store);
  const { command: { commandId } } = await dispatchDeviceCommand(store, { deviceId, action: 'drive', payload: drive, requestedBy: 'driver' });
  await heartbeat(store);
  const beat = () => handlePostDeviceHeartbeat({
    headers: { 'x-hub-host-id': 'gateway', 'x-hub-host-token': token },
    json: async () => ({ deviceId, kind: 'mobile_robot', commandResults: [
      { commandId: 'cmd_unknown', action: 'drive', ok: true, requestedBy: 'driver' },
      { commandId, action: 'drive', ok: true, requestedBy: 'other', data: { chassisRttMs: 13, token: 'omit-me' } },
    ] }),
  });
  assert.equal((await beat()).status, 200);
  await beat();
  assert.equal(events.length, 1);
  assert.match(events[0].path, /\/users\/member:driver\/:send$/);
  assert.ok(events[0].signal);
  const { completedAt } = await getDeviceCommandResult(store, { deviceId, commandId });
  assert.deepEqual(events[0].message, { type: 'device.command.result', deviceId, commandId, action: 'drive',
    ok: true, errorCode: '', error: '', data: { chassisRttMs: 13 }, completedAt });
  transport.reject(new Error('offline'));
});

test('drive queue expires after 10s; stop immediately expires waiting motion without faking delivery', async () => {
  const store = new MemoryStore();
  const now = Date.now();
  await heartbeat(store, now);
  const queue = async (at, action = 'drive') => (await dispatchDeviceCommand(store, {
    deviceId, now: at, action, payload: action === 'drive' ? drive : {},
  })).command.commandId;
  const read = (commandId, at) => getDeviceCommandResult(store, { deviceId, commandId, now: at });
  const first = await queue(now);
  assert.equal((await heartbeat(store, now + 10000)).commands[0].commandId, first);
  const stale = await queue(now + 10000);
  assert.equal((await read(stale, now + 20001)).status, 'expired');
  assert.equal((await heartbeat(store, now + 20001)).commands.length, 0);
  const cancelled = await queue(now + 20002);
  await queue(now + 20003, 'stop');
  assert.equal((await read(cancelled, now + 20003)).status, 'expired');
  assert.equal((await read(cancelled, now + 20003)).deliveredAt, null);
  assert.deepEqual((await heartbeat(store, now + 20004)).commands.map(c => c.action), ['stop']);
});

test('bounded ledger keeps only safe metadata and matching terminal outcomes beyond the legacy result TTL', async () => {
  const store = new MemoryStore();
  const now = Date.now();
  await heartbeat(store, now);
  const ids = [];
  for (let i = 0; i < 25; i++) {
    const { command } = await dispatchDeviceCommand(store, {
      deviceId, now, action: 'set_led', payload: { brightness: i }, requestedBy: 'omit-me@example.invalid',
    });
    ids.push(command.commandId);
  }
  const traces = async () => (await store.getDeviceRegistry()).value.devices.car.commandTraces;
  assert.deepEqual((await traces()).map(t => t.commandId), ids.slice(-24));
  assert.equal((await traces())[0].status, 'expired');
  await heartbeat(store, now + 10);
  const commandId = ids.at(-1);
  await heartbeat(store, now + 20, [
    { commandId, action: 'set_led', ok: false, errorCode: 'ROVER_HTTP_ERROR', error: 'omit-me', data: { io4: 0, io5: 24, text: 'omit-me' } },
    { commandId: ids.at(-2), action: 'set_led', ok: true, data: { protocol: 't132', io4: 20, io5: 20, pwm: 20, httpStatus: 200 } },
  ]);
  const read = () => getDeviceCommandResult(store, { deviceId, commandId, now: now + 1800000 });
  const legacy = await getDeviceCommandResult(store, { deviceId, commandId, now: now + 30 });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.result.ok, false);
  assert.equal(legacy.result.errorCode, 'ROVER_HTTP_ERROR');
  assert.doesNotMatch(JSON.stringify([legacy, await traces()]), /omit-me/);
  await heartbeat(store, now + 40, [{ commandId, action: 'set_led', ok: true }]);
  const repeated = await getDeviceCommandResult(store, { deviceId, commandId, now: now + 50 });
  assert.equal(repeated.result.ok, repeated.trace.ok, 'replayed heartbeat cannot rewrite a terminal receipt');
  assert.equal(repeated.result.ok, false);
  await heartbeat(store, now + 1800000);
  assert.equal((await read()).status, 'completed');
  assert.equal((await read()).trace.ok, false);
  assert.equal((await read()).result.errorCode, 'ROVER_HTTP_ERROR');
  assert.equal((await traces()).at(-2).data.io5, 20);
  assert.equal((await listDevices(store, { now: now + 1800000 }))[0].commandTraces.length, 5);
  await heartbeat(store, now + 3600001);
  assert.deepEqual(await traces(), []);
});
