'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { recordDeviceHeartbeat, sanitizeCommandPayload, dispatchDeviceCommand } = require('../src/lib/deviceRegistry');
const { indexedTable } = require('./helpers/indexed-table');
const { handleDownloadAttachment, handleUploadAttachment } = require('../src/functions/attachments');
const { handleGetDevices, handlePostDeviceCommand, handleGetDeviceCommandResult } = require('../src/functions/devices');

const action = 'device_show_image';
const url = 'https://img.example/p.png';

test('screen image payload accepts only a bounded URL/duration or a boolean clear', () => {
  const check = (input) => sanitizeCommandPayload(action, input);
  assert.equal(check({ url: `/api/attachments/${'m'.repeat(120)}/${'a'.repeat(120)}`, sessionId: 'a' }).ok, true);
  assert.deepEqual(check({ url }).payload, { url, durationSec: 10 });
  for (const durationSec of [3, 30]) assert.deepEqual(check({ url, durationSec }).payload, { url, durationSec });
  assert.deepEqual(check({ clear: true }).payload, { clear: true });
  for (const payload of [{}, { clear: 'true' }, { clear: true, url }, { url, clear: 1 }, { url, token: 'bad' },
    ...[2, 31, 4.5, '5', null].map((durationSec) => ({ url, durationSec })),
    ...['file:///private', 'https://user:pass@host/path', 'http://a/\n', 'https://a/%0d', 'https://a/' + 'a'.repeat(2048),
      '/api/attachments/me/../secret', '/api/attachments/me/%2Ftmp'].map((url) => ({ url })),
    { url: `/api/attachments/me/${'a'.repeat(121)}`, sessionId: 'a' },
    { url: '/api/attachments/me/file', sessionId: 'a:b' }]) {
    assert.equal(check(payload).ok, false);
  }
});

async function fixture(t, action = 'device_show_image', environment = {}) {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const env = {
    ...environment,
    HUB_HOST_TOKENS_JSON: JSON.stringify({ compute: 'test-compute', robot: 'test-robot', other: 'test-other' }),
    HUB_MEMBERS_JSON: JSON.stringify([{ memberId: 'me', displayName: 'Me', role: 'owner', allowedHosts: ['*'], passcode: '1111' }]),
  };
  const old = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    resetStoreForTest(null);
    for (const name of Object.keys(env)) {
      if (old[name] === undefined) delete process.env[name];
      else process.env[name] = old[name];
    }
  });
  const deviceId = 'screen-test';
  const heartbeat = (commandResults = []) => recordDeviceHeartbeat(store, {
    hostId: 'robot', body: { deviceId, kind: 'stackchan', supportedCommands: [action], commandResults },
  });
  await heartbeat();
  for (const sessionId of ['a', 'b']) await store.createSession({ sessionId, memberId: 'me', hostId: 'compute', title: 'Image' });
  const buffer = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const saved = await store.saveAttachment({ memberId: 'me', mime: 'image/png', filename: 'test.png', buffer });
  const path = `/api/attachments/me/${saved.attachmentId}`;
  const headers = (host, sessionId) => new Headers({ 'x-hub-host-id': host, 'x-hub-host-token': `test-${host}`, 'x-hub-screen-session': sessionId });
  const send = (sessionId, payload) => handlePostDeviceCommand({ params: { deviceId }, headers: headers('compute', sessionId),
    async json() { return { action, payload, sessionId }; } });
  const download = (host, sid, attachmentId = saved.attachmentId) => handleDownloadAttachment({ params: { memberId: 'me', attachmentId }, headers: headers(host, sid) });
  return { store, saved, path, headers, send, download, deviceId, heartbeat };
}

test('both adapters receive screen_push and conservative device commands for interactive readonly Chief turns', async (t) => {
  const { handleSubmitTurn } = require('../src/functions/sessions');
  const { signSessionToken, buildSessionCookie } = require('../src/lib/auth');
  const { store } = await fixture(t, 'screen_push', {
    HUB_SESSION_SECRET: require('node:crypto').randomUUID(), WEB_PUBSUB_CONNECTION_STRING: '',
  });
  const cookie = buildSessionCookie(signSessionToken('me'), { secure: false }).split(';')[0];
  for (const adapterType of ['dsh', 'copilot-cli']) {
    const hostId = adapterType;
    const sessionId = `chief-${adapterType}`;
    await store.saveAgentNode({ agentId: hostId, adapterType, allowedMembers: ['me'] });
    await store.upsertHost({ hostId, adapterType });
    await store.createSession({ sessionId, hostId, memberId: 'me', isSuperMaster: true, sessionRole: 'super_master' });
    const response = await handleSubmitTurn({ method: 'POST', params: { sessionId }, headers: { cookie },
      json: async () => ({ prompt: 'Preview', executionMode: 'readonly' }) });
    assert.equal(response.status, 202);
    const { payload } = (await store.listPendingTurns(hostId)).find((p) => p.turnId === response.jsonBody.turnId).envelope;
    assert.equal(payload.executionMode, 'readonly');
    assert.equal(payload.member.screenPushEnabled, true);
    assert.equal(payload.member.deviceCommandMode, 'readonly');
  }
});

test('screen_push accepts exactly one bounded target and input, with target-specific duration and selectors', () => {
  const check = (payload) => sanitizeCommandPayload('screen_push', payload);
  const tv = { target: 'tv', kind: 'image', url };
  assert.deepEqual(check(tv).payload, { ...tv, durationSec: 60 });
  for (const content of [{ kind: 'image', url }, { kind: 'webpage', url }, { kind: 'card', title: 'Test' }, { kind: 'camera' }]) {
    const small = { ...content, target: 'stackchan' };
    assert.equal(check(small).payload.durationSec, 10);
    assert.equal(check({ ...small, durationSec: 30 }).ok, true);
    assert.equal(check({ ...small, durationSec: 31 }).ok, false);
  }
  assert.equal(check({ target: 'stage', kind: 'card', title: 'Summary', bullets: ['Ready'], theme: 'light' }).ok, true);
  assert.equal(check({ target: 'tv', clear: true }).ok, true);
  assert.equal(check({ target: 'tv', kind: 'clear' }).ok, true);
  for (const target of ['stackchan', 'stage', 'tv']) {
    const title = 'a'.repeat(120);
    assert.equal(check({ ...tv, target, title }).payload.title, title);
    for (const bad of [null, ' ', 'a\nb', 'a\x80b', title + 'b']) assert.equal(check({ ...tv, target, title: bad }).ok, false);
  }
  for (const bad of [{ url }, { ...tv, target: ['tv'] }, { ...tv, subtitle: 'Extra' }, { ...tv, sessionId: 'other' },
    { ...tv, kind: 'clear' }, { ...tv, clear: true }, { ...tv, __drainForwarded: true },
    { ...tv, playerEntityId: 'all' }, { ...tv, target: 'stage', playerEntityId: `media_player.${'a'.repeat(8)}` },
    { ...tv, target: 'stackchan', durationSec: 121 }, { ...tv, url: 'file:///image' },
    { ...tv, url: 'http://[::1]/image' }, { ...tv, url: `http://${[10, 0, 0, 1].join('.')}/image` },
    ...[4, 601, 6.5, '60', null].map((durationSec) => ({ ...tv, durationSec })),
    ...[{}, { title: ' ' }, { title: 'a'.repeat(121) }, { markdown: 'a'.repeat(4097) }, { body: 'a', markdown: 'b' },
      { title: 'Status', theme: 'bad' }, { bullets: [false] }, { bullets: Array(13).fill('a') },
      { title: 'Status', footer: '\0' }].map((fields) => ({ kind: 'card', target: 'stage', ...fields }))]) {
    assert.equal(check(bad).ok, false);
  }
});

test('gateway and Hub reject stale over-limit small-screen receipts for both tools', async () => {
  const { screenResult } = require('../src/lib/deviceScreenImage');
  const { screenPushResult } = require('../src/lib/deviceScreenPush');
  const { projectConnectorCommandResult } = await import('../../adapters/stackchan-gateway/src/hubConnectorCommands.mjs');
  for (const durationSec of [2, 3, 30, 31, 120]) {
    const valid = durationSec === 3 || durationSec === 30;
    const image = { ok: true, displayed: true, durationSec };
    const push = { ...image, target: 'stackchan', route: 'rgb565', cleared: false, code: 'OK' };
    assert.equal(screenResult(image).ok, valid);
    assert.equal(screenPushResult(push).ok, valid);
    assert.equal(projectConnectorCommandResult(action, image).displayed === true, valid);
    assert.equal(projectConnectorCommandResult('screen_push', push).ok, valid);
  }
});

test('camera pushes bind target-specific limits, permitted heartbeat metadata and honest playback evidence', async (t) => {
  const check = (payload) => sanitizeCommandPayload('screen_push', payload);
  const tv = { kind: 'camera', target: 'tv', cameraDeviceId: 'rover', streamFormat: 'mpegts' };
  assert.deepEqual(check(tv).payload, { ...tv, durationSec: 300 });
  assert.equal(check({ kind: 'camera', target: 'stage', durationSec: 1800 }).ok, true);
  assert.equal(check({ kind: 'camera', target: 'stackchan', refreshSec: 3 }).payload.durationSec, 10);
  for (const patch of [{ target: undefined }, { url }, { durationSec: 14 }, { durationSec: 1801 }, { refreshSec: 3 },
    { streamFormat: 'dash' }, { target: 'stage' }, { cameraDeviceId: url }, { cameraSources: [] }]) {
    assert.equal(check({ ...tv, ...patch }).ok, false);
  }
  for (const refreshSec of [2, 3.5, 16, '4']) assert.equal(check({ kind: 'camera', target: 'stackchan', refreshSec }).ok, false);
  const { store, deviceId, heartbeat, headers } = await fixture(t, 'screen_push');
  const beat = (privacyMode) => recordDeviceHeartbeat(store, { hostId: 'other', body: {
    kind: 'camera', deviceId: 'lens', health: { privacyMode, streaming: true, streamPort: 1234, url },
  } });
  await beat(false);
  await recordDeviceHeartbeat(store, { hostId: 'other', body: { kind: 'mobile_robot', deviceId: 'rover',
    hardwareReachable: false, hardwareHealth: { mountedCameraId: 'lens' } } });
  await recordDeviceHeartbeat(store, { hostId: 'other', body: { kind: 'camera', deviceId: 'excluded' } });
  const { command } = await dispatchDeviceCommand(store, { deviceId, action: 'screen_push', payload: tv,
    accessibleRelayIds: new Set([deviceId, 'lens', 'rover']) });
  await beat(true);
  const [pending] = (await heartbeat()).commands;
  assert.equal(pending.cameraSources.length, 2);
  assert.equal(pending.cameraSources[1].mountedCameraId, 'lens');
  assert.equal(pending.cameraSources[1].online, false);
  assert.equal(pending.cameraSources[0].deviceId, 'lens');
  assert.equal(pending.cameraSources[0].privacyMode, true);
  assert.doesNotMatch(JSON.stringify(pending), /https:|excluded|streamPort/);
  const { commandId } = command;
  const read = async (fields) => {
    await heartbeat([{ commandId, action: 'screen_push', target: 'tv', route: 'dlna', url, ...fields }]);
    return (await handleGetDeviceCommandResult({ headers: headers('compute', 'a'),
      params: { deviceId, commandId }, query: { sessionId: 'a' } })).jsonBody.result;
  };
  const evidence = { ok: true, code: 'OK', durationSec: 1800, displayed: true, cleared: false,
    mode: 'live_mpegts', cameraDeviceId: 'lens', playerState: 'idle', playbackVerified: false };
  const result = await read(evidence);
  assert.equal(result.mode, evidence.mode);
  assert.equal(result.playbackVerified, false);
  assert.equal(result.cameraDeviceId, 'lens');
  assert.equal(result.url, undefined);
  assert.notEqual((await read({ ...evidence, playbackVerified: true })).playbackVerified, true);
  assert.equal((await read({ ...evidence, mode: 'live_mjpeg' })).ok, false);
  const ambiguous = await read({ ok: false, code: 'CAMERA_AMBIGUOUS', candidates: ['lens', url, 'other'] });
  assert.deepEqual(ambiguous.candidates, ['lens', 'other']);
});

test('screen_push only forwards boolean TV/Stage camera renewals and projects lease-free receipts', () => {
  const { screenPushResult } = require('../src/lib/deviceScreenPush');
  const check = (args) => sanitizeCommandPayload('screen_push', args);
  const camera = { target: 'tv', kind: 'camera', renew: true };
  assert.deepEqual(check(camera).payload, { ...camera, durationSec: 300 });
  assert.equal(check({ ...camera, renew: false }).payload.renew, false);
  assert.equal(check({ ...camera, target: 'stage', durationSec: 5 }).payload.renew, true);
  for (const patch of [{ renew: 'true' }, { renew: null }, { target: 'stackchan' }, { kind: 'clear' },
    { kind: 'card', title: 'test' }, { target: 'stage', streamFormat: 'hls' }, { refreshSec: 3 },
    { leaseId: 'internal' }, { leaseOwner: 'task' }, { target: 'stage', durationSec: 4 }]) {
    assert.equal(check({ ...camera, ...patch }).ok, false);
  }
  for (const code of ['CAMERA_CAST_NOT_ACTIVE', 'TV_CAST_PREEMPTED']) {
    assert.equal(screenPushResult({ ok: false, target: 'tv', code }).code, code);
  }
  const receipt = { ok: true, target: 'stage', route: 'stage', displayed: true, cleared: false, durationSec: 5, code: 'OK',
    cameraDeviceId: 'lens', mode: 'live_mjpeg', renewed: true };
  assert.deepEqual(screenPushResult({ ...receipt, leaseId: 'internal', leaseOwner: 'task' }), receipt);
  assert.equal(screenPushResult({ ...receipt, renewed: 'true' }).renewed, undefined);
});

test('webpage sanitizer allows only an explicit public preview and protects shared TV before dispatch', async (t) => {
  const page = { kind: 'webpage', url: 'https://public.example/report', title: 'Report' };
  const check = (payload) => sanitizeCommandPayload('screen_push', payload);
  for (const target of ['stackchan', 'stage', 'tv']) {
    const input = { ...page, target, durationSec: 30 };
    assert.deepEqual(check(input).payload, input);
  }
  for (const bad of [{ target: undefined }, { title: ' ' }, { title: 'x'.repeat(121) }, { theme: 'light' },
    { url: '/api/attachments/a/b' }, { url: 'https://invalid@public.example' }, { url: 'http://localhost/' },
    { sessionId: 'extra' }, { clear: true }]) assert.equal(check({ target: 'stage', ...page, ...bad }).ok, false);
  const { send, heartbeat } = await fixture(t, 'screen_push');
  for (const args of [{ ...page, url: `${page.url}?%74oken=fixture` }, { kind: 'card', bullets: ['Bearer fixture'] },
    { kind: 'card', body: 'http://status.internal/' }, { kind: 'card', markdown: 'password: fixture' }]) {
    const payload = { ...args, target: 'tv' };
    assert.equal(check(payload).code, 'SCREEN_SHARED_PRIVACY_BLOCKED');
    const result = await send('a', payload);
    assert.equal(result.status, 400);
    assert.equal(result.jsonBody.code, 'SCREEN_SHARED_PRIVACY_BLOCKED');
    assert.doesNotMatch(JSON.stringify(result.jsonBody), /fixture/);
  }
  assert.equal((await heartbeat()).commands.length, 0);
});

test('same-turn device_take_photo on a rover grants only its session image to each screen before turn.done', async (t) => {
  const { buildDeviceSensoryTools } = await import('../../adapters/shared/bridge/device-tools.mjs');
  const { store, headers, heartbeat, download, deviceId: gateway } = await fixture(t, 'screen_push');
  const lens = (commandResults = []) => recordDeviceHeartbeat(store, { hostId: 'other', body: {
    deviceId: 'lens', kind: 'camera', activeSession: { sessionId: 'a' }, supportedCommands: ['capture_photo'], commandResults,
  } });
  await lens();
  await recordDeviceHeartbeat(store, { hostId: 'other', body: { kind: 'mobile_robot', deviceId: 'rover', mountedCameraId: 'lens' } });
  const hubUrl = 'https://hub.example';
  const routes = { stackchan: 'rgb565', stage: 'stage', tv: 'dlna' };
  let uploaded;
  const bridge = { hubUrl, async _hubApiRequest(method, path, body) {
    const url = new URL(path, hubUrl);
    const [, , , deviceId, , commandId] = url.pathname.split('/');
    const req = { headers: headers('compute', 'a'), params: { deviceId, commandId }, query: url.searchParams, json: async () => body };
    const res = method === 'POST' ? await handlePostDeviceCommand(req)
      : deviceId ? await handleGetDeviceCommandResult(req) : await handleGetDevices(req);
    if (method === 'POST') {
      assert.equal(res.status, 202);
      const { commandId, action } = res.jsonBody.command;
      if (action === 'capture_photo') {
        assert.equal(deviceId, 'lens');
        assert.equal((await lens()).commands[0].commandId, commandId);
        const upload = await handleUploadAttachment({ headers: headers('other', 'a'), params: { sessionId: 'a' },
          json: async () => ({ memberId: 'me', filename: 'photo.jpg', mime: 'image/jpeg', dataBase64: '/9j/4AAQ/9k=' }) });
        assert.equal(upload.status, 201);
        uploaded = upload.jsonBody;
        assert.match(uploaded.attachmentId, /^[a-f0-9]{24}\.jpg$/);
        assert.equal((await store.getAttachment('me', uploaded.attachmentId)).sessionScope, 'a');
        await lens([{ action, commandId, ok: true, frameCount: 1, sessionId: 'a', attachments: [uploaded] }]);
      } else {
        assert.equal(deviceId, gateway);
        const { payload } = (await heartbeat()).commands[0];
        assert.equal(payload.url, uploaded.url);
        assert.equal(payload.sessionId, 'a');
        assert.equal(payload.title, 'Preview');
        assert.equal((await download('robot', 'a', uploaded.attachmentId)).status, 200);
        assert.equal((await download('robot', 'b', uploaded.attachmentId)).status, 403);
        await heartbeat([{ action, commandId, ok: true, code: 'OK', target: payload.target, route: routes[payload.target],
          displayed: true, cleared: false, durationSec: payload.durationSec }]);
      }
    }
    return { ok: res.status < 300, httpStatus: res.status, data: res.jsonBody };
  } };
  const tools = buildDeviceSensoryTools(bridge, { sessionId: 'a', memberId: 'me' });
  const photo = await tools.find(t => t.name === 'device_take_photo').execute({ deviceId: 'rover' });
  assert.equal(photo.ok, true);
  for (const target of Object.keys(routes)) {
    const url = (target === 'stage' ? hubUrl : '') + photo.attachments[0].url;
    const result = await tools.find(t => t.name === 'screen_push').execute({ target, kind: 'image', url, title: 'Preview' });
    assert.equal(result.ok, true, result.hint);
  }
  assert.deepEqual(await store.listMessages('a', 200), []);
});

test('ordinary uploads bind only authorized route sessions; TV never inherits message fallback', async (t) => {
  const { store, headers, send } = await fixture(t, 'screen_push', { HUB_PUBLIC_URL: 'https://hub.example' });
  const upload = (host, params) => handleUploadAttachment({ params, headers: headers(host, 'a'),
    json: async () => ({ memberId: 'me', sessionId: 'a', filename: 'chat.jpg', mime: 'image/jpeg', dataBase64: '/9j/4AAQ/9k=' }) });
  const direct = await upload('compute', { sessionId: 'a' });
  assert.equal(direct.status, 201);
  assert.equal((await store.getAttachment('me', direct.jsonBody.attachmentId)).sessionScope, 'a');
  const plain = await upload('compute', {});
  assert.equal(plain.status, 201);
  assert.equal((await store.getAttachment('me', plain.jsonBody.attachmentId)).sessionScope, undefined);
  assert.equal((await upload('other', { sessionId: 'a' })).status, 403);
  assert.equal((await upload('compute', { sessionId: 'b' })).status, 403);
  const image = { kind: 'image', target: 'tv', url: `https://hub.example${direct.jsonBody.url}` };
  assert.equal((await send('b', image)).status, 403);
  const denied = await send('a', { ...image, title: 'password: fixture' });
  assert.equal(denied.jsonBody.code, 'SCREEN_SHARED_PRIVACY_BLOCKED');
  assert.doesNotMatch(JSON.stringify(denied), /fixture/);
  for (const url of [`${image.url}?x=1`, `${image.url}#fragment`, image.url.replace('me/', 'me/../me/'),
    image.url.replace('https://', 'https://user@')]) assert.equal((await send('a', { ...image, url })).status, 400);
  assert.equal((await send('a', image)).jsonBody.command.payload.url, direct.jsonBody.url);
  const tv = await store.saveAttachment({ memberId: 'me', sessionScope: 'a', tvScoped: true,
    filename: 'tv.jpg', mime: 'image/jpeg', buffer: Buffer.from('/9j/4AAQ/9k=', 'base64') });
  await store.appendMessage('b', { role: 'user', attachments: [tv, direct.jsonBody] });
  assert.equal((await send('b', { ...image, url: `/api/attachments/me/${tv.attachmentId}` })).status, 403);
  assert.equal((await send('b', image)).status, 202);
});

test('Azure stores session scope independently of the TV-only prefix', async () => {
  let metadata;
  const buffer = Buffer.from('/9j/4AAQ/9k=', 'base64');
  const { StorageSharedKeyCredential } = require('@azure/storage-blob');
  const azure = Object.assign(Object.create(AzureStorageStore.prototype), { _ensureInit: async () => {},
    storageCredential: new StorageSharedKeyCredential('fixture', require('node:crypto').randomBytes(32).toString('base64')),
    blobContainer: { getBlockBlobClient: () => ({
      uploadData: async (_, options) => { metadata = options.metadata; },
      getProperties: async () => ({ metadata }), downloadToBuffer: async () => buffer,
    }) } });
  for (const tvScoped of [false, true]) {
    const saved = await azure.saveAttachment({ memberId: 'me', filename: 'test.jpg', mime: 'image/jpeg', buffer, sessionScope: 'a', tvScoped });
    assert.equal(saved.attachmentId.startsWith('tv_'), tvScoped);
    assert.equal((await azure.getAttachment('me', saved.attachmentId)).sessionScope, 'a');
    delete metadata.scopeproof;
    assert.equal((await azure.getAttachment('me', saved.attachmentId, { metadataOnly: true })).sessionScope, tvScoped ? 'a' : undefined);
  }
});

test('screen_push grants only the session attachment and rejects mismatched or unconfirmed receipts', async (t) => {
  const action = 'screen_push';
  const { store, saved, path, headers, send, download, deviceId, heartbeat } = await fixture(t, action);
  await store.appendMessage('a', { role: 'user', attachments: [{ ...saved, url: path }] });
  const payload = { target: 'stage', kind: 'image', url: path };
  assert.equal((await send('b', payload)).status, 403);
  assert.equal((await send('a', { ...payload, sessionId: 'b' })).status, 403);
  const accepted = await send('a', payload);
  assert.equal(accepted.status, 202);
  const { commandId } = accepted.jsonBody.command;
  assert.equal((await heartbeat()).commands[0].payload.sessionId, 'a');
  assert.equal((await download('robot', 'b')).status, 403);
  assert.equal((await download('robot', 'a')).headers['X-Hub-Screen-Session'], 'a');
  const read = async (fields) => {
    await heartbeat([{ commandId, action, url, error: url, attachments: [saved], sessionId: 'a', ...fields }]);
    const res = await handleGetDeviceCommandResult({ headers: headers('compute', 'a'), params: { deviceId, commandId }, query: { sessionId: 'a' } });
    assert.doesNotMatch(JSON.stringify(res.jsonBody.result), /https:|attachments|sessionId/);
    return res.jsonBody.result;
  };
  const valid = { ok: true, code: 'OK', target: 'stage', route: 'stage', durationSec: 60, displayed: true, cleared: false };
  assert.equal((await read(valid)).displayed, true);
  for (const code of ['WEBPAGE_BLOCKED_ADDRESS', 'WEBPAGE_TOO_LARGE', 'SCREEN_SHARED_PRIVACY_BLOCKED']) {
    assert.equal((await read({ ...valid, ok: false, code })).code, code);
  }
  for (const patch of [{ route: 'dlna' }, { cleared: true }, { durationSec: 601 }, { ok: false, code: 'IMAGE_ATTACHMENT_DENIED' }]) {
    const result = await read({ ...valid, ...patch });
    assert.equal(result.ok, false);
    assert.equal(result.displayed, false);
  }
});

test('local control may fetch a session image via an authorized binding, not via heartbeat or another member', async (t) => {
  const { store, saved, path, deviceId, download } = await fixture(t);
  await store.appendMessage('a', { role: 'user', attachments: [{ ...saved, url: path }] });
  const beat = () => recordDeviceHeartbeat(store, { hostId: 'robot', body: { deviceId, activeSession: { sessionId: 'a' } } });
  await beat();
  assert.equal((await download('robot', 'a')).status, 403);
  const bind = (sid) => dispatchDeviceCommand(store, { deviceId, action: 'bind_session', payload: { sessionId: sid },
    requestedBy: 'me', authorizedGrant: { memberId: 'me', allowedSessionId: sid } });
  assert.equal((await bind('a')).ok, true);
  await beat();
  const result = await download('robot', 'a');
  assert.equal(result.status, 200);
  assert.equal(result.headers['X-Hub-Screen-Session'], 'a');
  const { createHubClient } = await import('../../adapters/stackchan-gateway/src/hubClient.mjs');
  const { loadImage } = await import('../../adapters/stackchan-gateway/src/screenImage.mjs');
  const client = createHubClient({ hubUrl: 'https://hub.example', hostToken: 'test-robot', fetchImpl: async (url, init) => {
    const [, , , memberId, attachmentId] = new URL(url).pathname.split('/');
    const response = await handleDownloadAttachment({ params: { memberId, attachmentId }, headers: new Headers(init.headers) });
    return new Response(response.body, { status: response.status, headers: response.headers });
  } });
  assert.deepEqual(await loadImage(path, 'a', { fetchAttachment: client.fetchScreenAttachment }), result.body);
  assert.equal((await download('other', 'a')).status, 403);
  assert.equal((await download('robot', 'b')).status, 403);
  assert.equal((await bind('b')).ok, true);
  await beat();
  assert.equal((await download('robot', 'a')).status, 403);
});

for (const kind of ['memory', 'azure']) test(`${kind}: concurrent screen commands retain independent expiring attachment grants through heartbeat`, async (t) => {
  const { store, download, saved, deviceId } = await fixture(t);
  if (kind === 'azure') {
    const azure = Object.assign(Object.create(AzureStorageStore.prototype), { _ensureInit: async () => {}, sessionsTable: indexedTable().table });
    store.getDeviceRegistry = azure.getDeviceRegistry.bind(azure);
    store.saveDeviceRegistry = azure.saveDeviceRegistry.bind(azure);
  }
  const now = Date.now();
  const beat = (time) => recordDeviceHeartbeat(store, { hostId: 'robot', now: time, body: { deviceId, kind: 'stackchan' } });
  await beat(now);
  const second = await store.saveAttachment({ memberId: 'me', filename: 'other.png', mime: 'image/png',
    buffer: (await store.getAttachment('me', saved.attachmentId)).buffer });
  const images = [saved, second].map((item) => ({ ...item, url: `/api/attachments/me/${item.attachmentId}` }));
  await store.appendMessage('a', { role: 'user', attachments: images });
  const results = await Promise.all(images.map(({ url }) => dispatchDeviceCommand(store, {
    deviceId, action, now, requestedBy: 'me', payload: { url, sessionId: 'a' },
  })));
  assert.ok(results.every((result) => result.ok));
  assert.equal((await beat(now + 1000)).commands.length, 2);
  for (const image of images) assert.equal((await download('robot', 'a', image.attachmentId)).status, 200);
  await beat(now + 121000);
  for (const image of images) assert.equal((await download('robot', 'a', image.attachmentId)).status, 403);
});

test('only a session message grants its device access to the same member image; receipts cannot echo URLs', async (t) => {
  const { store, saved, path, headers, send, download, deviceId, heartbeat } = await fixture(t);
  assert.equal((await send('a', { url: path })).status, 403);
  await store.appendMessage('a', { role: 'user', attachments: [{ ...saved, url: path }] });
  assert.equal((await send('b', { url: path })).status, 403);
  assert.equal((await send('a', { url: path, sessionId: 'b' })).status, 403);
  assert.equal((await send('a', { url: path.replace('/me/', '/other/') })).status, 403);
  assert.equal((await download('robot', 'a')).status, 403);
  const accepted = await send('a', { url: path });
  assert.equal(accepted.status, 202);
  const { commandId } = accepted.jsonBody.command;
  assert.equal((await heartbeat()).commands[0].payload.sessionId, 'a');
  assert.equal((await download('other', 'a')).status, 403);
  assert.equal((await download('robot', 'b')).status, 403);
  assert.equal((await download('robot', 'a')).headers['X-Hub-Screen-Session'], 'a');
  await heartbeat([{ commandId, action, ok: false, code: 'FIRMWARE_SCREEN_IMAGE_UNSUPPORTED',
    error: 'DROP', url: 'DROP', attachments: [saved], displayed: true, sessionId: 'DROP' }]);
  const res = await handleGetDeviceCommandResult({ headers: headers('compute', 'a'), params: { deviceId, commandId }, query: { sessionId: 'a' } });
  assert.equal(res.status, 200);
  assert.equal(res.jsonBody.result.ok, false);
  assert.equal(res.jsonBody.result.code, 'FIRMWARE_SCREEN_IMAGE_UNSUPPORTED');
  assert.doesNotMatch(JSON.stringify(res.jsonBody.result), /DROP|attachments|displayed/);
});
