'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { recordDeviceHeartbeat, sanitizeCommandPayload } = require('../src/lib/deviceRegistry');
const { handleDownloadAttachment } = require('../src/functions/attachments');
const { handlePostDeviceCommand, handleGetDeviceCommandResult } = require('../src/functions/devices');

const action = 'device_show_image';
const url = 'https://img.example/p.png';

test('screen image payload accepts only a bounded URL/duration or a boolean clear', () => {
  const check = (input) => sanitizeCommandPayload(action, input);
  assert.deepEqual(check({ url }).payload, { url, durationSec: 15 });
  assert.deepEqual(check({ clear: true }).payload, { clear: true });
  for (const payload of [{}, { clear: 'true' }, { clear: true, url }, { url, clear: 1 }, { url, token: 'bad' },
    ...[2, 121, 4.5, '5', null].map((durationSec) => ({ url, durationSec })),
    ...['file:///private', 'https://user:pass@host/path', 'http://a/\n', 'https://a/%0d', 'https://a/' + 'a'.repeat(2048),
      '/api/attachments/me/../secret', '/api/attachments/me/%2Ftmp'].map((url) => ({ url }))]) {
    assert.equal(check(payload).ok, false);
  }
});

test('only a session message grants its device access to the same member image; receipts cannot echo URLs', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const env = {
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
  const download = (host, sid) => handleDownloadAttachment({ params: { memberId: 'me', attachmentId: saved.attachmentId }, headers: headers(host, sid) });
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
