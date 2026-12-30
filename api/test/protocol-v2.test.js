'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

const {
  BINARY_FRAME_KIND,
  BINARY_FRAME_CONTENT_TYPE,
  MAX_PROTOCOL_VERSION,
  DEFAULT_CHUNK_BYTES,
  DEFAULT_WINDOW_BYTES,
  DEFAULT_STALL_TIMEOUT_MS,
  resolveServerProtocolCap,
  negotiateProtocol,
  encodeBinaryFrame,
  decodeBinaryFrame,
  createSlidingWindowSender,
} = require('../src/lib/binaryProtocol');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { signSessionToken } = require('../src/lib/auth');
const { handleHealth } = require('../src/functions/health');
const { handleHostHeartbeat, handlePingHost } = require('../src/functions/hosts');
const { handlePostDeviceHeartbeat, handlePingDevice } = require('../src/functions/devices');
const { handleUploadAttachment } = require('../src/functions/attachments');

function makeHeaders(map = {}) {
  const entries = Object.entries(map).map(([k, v]) => [k.toLowerCase(), String(v)]);
  return {
    get(name) {
      const target = String(name || '').toLowerCase();
      const found = entries.find(([k]) => k === target);
      return found ? found[1] : null;
    },
    entries() { return entries[Symbol.iterator](); },
    [Symbol.iterator]() { return entries[Symbol.iterator](); },
  };
}

function makeJsonReq({ headers = {}, body = {}, params = {}, query = {} } = {}) {
  return {
    headers: makeHeaders({ 'content-type': 'application/json', ...headers }),
    params,
    query: new URLSearchParams(query),
    url: 'https://hub.example.test/api/test',
    async json() { return body; },
    async arrayBuffer() { return Buffer.from(JSON.stringify(body), 'utf8'); },
  };
}

function makeBinaryReq({ headers = {}, buffer = Buffer.alloc(0), params = {}, query = {} } = {}) {
  return {
    headers: makeHeaders({ 'content-type': 'application/octet-stream', ...headers }),
    params,
    query: new URLSearchParams(query),
    url: 'https://hub.example.test/api/test',
    async arrayBuffer() { return buffer; },
    async json() { throw new Error('binary request has no JSON body'); },
  };
}

test('Protocol version negotiation & HUB_PROTOCOL_VERSION=1 kill switch', () => {
  assert.equal(MAX_PROTOCOL_VERSION, 2);
  assert.equal(resolveServerProtocolCap({}), 2);
  assert.equal(resolveServerProtocolCap({ HUB_PROTOCOL_VERSION: '1' }), 1);
  assert.equal(resolveServerProtocolCap({ HUB_PROTOCOL_VERSION: '2' }), 2);
  assert.equal(resolveServerProtocolCap({ HUB_PROTOCOL_VERSION: '99' }), 2);
  assert.equal(resolveServerProtocolCap({ HUB_PROTOCOL_VERSION: 'bad' }), 2);

  // Legacy client offering nothing -> protocol 1
  assert.equal(negotiateProtocol(undefined, 2), 1);
  assert.equal(negotiateProtocol(null, 2), 1);
  assert.equal(negotiateProtocol(0, 2), 1);
  assert.equal(negotiateProtocol(1, 2), 1);
  // Protocol 2 & forward compatibility (client 3 -> server caps at 2)
  assert.equal(negotiateProtocol(2, 2), 2);
  assert.equal(negotiateProtocol(3, 2), 2);
  // Kill switch cap=1 forces protocol 1 for everyone
  assert.equal(negotiateProtocol(2, 1), 1);
  assert.equal(negotiateProtocol(3, 1), 1);
});

test('Minimal binary frame codec [kind:u8][idLen:u8][id:UTF-8][payload] round-trip & malformed rejection', async () => {
  assert.deepEqual(BINARY_FRAME_KIND, { HCHUNK: 1, HBODY: 2, WBIN: 3, WTEXT: 4 });
  const payload = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x42]);
  const frame = encodeBinaryFrame(BINARY_FRAME_KIND.HBODY, 'att_123', payload);
  assert.equal(frame[0], BINARY_FRAME_KIND.HBODY);
  assert.equal(frame[1], 7);
  assert.equal(frame.length, 2 + 7 + payload.length);

  const decoded = decodeBinaryFrame(frame);
  assert.equal(decoded.kind, BINARY_FRAME_KIND.HBODY);
  assert.equal(decoded.id, 'att_123');
  assert.equal(Buffer.compare(decoded.payload, payload), 0);

  // Text frame helper
  const textFrame = encodeBinaryFrame(BINARY_FRAME_KIND.WTEXT, 's_1', '你好世界');
  const decodedText = decodeBinaryFrame(textFrame);
  assert.equal(decodedText.kind, BINARY_FRAME_KIND.WTEXT);
  assert.equal(decodedText.id, 's_1');
  assert.equal(decodedText.payload.toString('utf8'), '你好世界');

  // Malformed / invalid frames fail closed (return null or throw)
  assert.equal(decodeBinaryFrame(Buffer.alloc(1)), null);
  assert.equal(decodeBinaryFrame(Buffer.from([99, 1, 0x61])), null); // unknown kind
  assert.equal(decodeBinaryFrame(Buffer.from([1, 10, 0x61, 0x62])), null); // truncated id
  assert.equal(decodeBinaryFrame(Buffer.from([1, 0, 0x61])), null); // empty id rejected
  assert.equal(decodeBinaryFrame(Buffer.from([1, 2, 0xff, 0xfe, 0x41])), null); // invalid UTF-8 id rejected
  assert.throws(() => encodeBinaryFrame(9, 'id', payload), /kind/i);
  assert.throws(() => encodeBinaryFrame(1, '', payload), /id/i);
  assert.throws(() => encodeBinaryFrame(1, 'a'.repeat(256), payload), /255/);

  // Shared ESM mirror must produce byte-identical wire frames
  const esmMod = await import(pathToFileURL(path.resolve(__dirname, '../../adapters/shared/binaryProtocol.mjs')).href);
  const esmFrame = esmMod.encodeBinaryFrame(esmMod.BINARY_FRAME_KIND.HBODY, 'att_123', payload);
  assert.equal(Buffer.compare(esmFrame, frame), 0);
  const esmDecoded = esmMod.decodeBinaryFrame(frame);
  assert.equal(esmDecoded.id, 'att_123');
  assert.equal(Buffer.compare(esmDecoded.payload, payload), 0);
  assert.equal(esmMod.decodeBinaryFrame(Buffer.from([1, 2, 0xff, 0xfe, 0x41])), null);
});

test('Sliding-window chunked sender enforces 256 KiB slices, 4 MiB unacked cap, hack pacing, and stall cutoff', async () => {
  assert.equal(DEFAULT_CHUNK_BYTES, 256 * 1024);
  assert.equal(DEFAULT_WINDOW_BYTES, 4 * 1024 * 1024);
  assert.equal(DEFAULT_STALL_TIMEOUT_MS, 60_000);

  // 1. Pacing test: 100 bytes total, 20B slices, 40B window -> sends 2 chunks, pauses until hack()
  const sent = [];
  let completed = false;
  const sender = createSlidingWindowSender({
    id: 'req_1',
    payload: Buffer.alloc(100, 0x5a),
    chunkBytes: 20,
    windowBytes: 40,
    stallTimeoutMs: 500,
    onFrame: (frame) => sent.push(decodeBinaryFrame(frame)),
    onEnd: () => { completed = true; },
  });

  const runPromise = sender.run();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 2, 'must pause once 40B unacked window is full');
  assert.equal(sender.getStats().inFlightBytes, 40);
  assert.equal(completed, false);

  // Partial ack(1) MUST clamp next slice to 1 byte so inFlightBytes never exceeds windowBytes (40)
  sender.ack(1);
  assert.equal(sender.getStats().inFlightBytes, 40, 'partial ack must never overflow windowBytes');
  assert.equal(sent.length, 3);
  assert.equal(sent[2].payload.length, 1);

  sender.ack(20);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sender.getStats().inFlightBytes <= 40, true);

  sender.ack(100);
  const result = await runPromise;
  assert.equal(result.ok, true);
  assert.equal(completed, true);
  assert.equal(sent.reduce((acc, f) => acc + f.payload.length, 0), 100);

  // 2. Synchronous re-entrant ack() inside onFrame fires onEnd exactly once
  let reentrantEnds = 0;
  let reentrantSender;
  reentrantSender = createSlidingWindowSender({
    id: 'req_reentrant',
    payload: Buffer.alloc(60, 0x11),
    chunkBytes: 20,
    windowBytes: 40,
    onFrame: (_frame, info) => { reentrantSender.ack(info.chunkBytes); },
    onEnd: () => { reentrantEnds += 1; },
  });
  const reRes = await reentrantSender.run();
  assert.equal(reRes.ok, true);
  assert.equal(reentrantEnds, 1, 're-entrant ack must trigger onEnd exactly once');

  // 3. Re-entrant abort() inside onFrame halts immediately with no extra frames
  let abortFrames = 0;
  let abortSender;
  abortSender = createSlidingWindowSender({
    id: 'req_abort',
    payload: Buffer.alloc(100, 0x22),
    chunkBytes: 20,
    windowBytes: 60,
    onFrame: () => {
      abortFrames += 1;
      abortSender.abort('client_cancelled');
    },
  });
  const abortRes = await abortSender.run();
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.reason, 'client_cancelled');
  assert.equal(abortFrames, 1, 'abort inside onFrame must stop subsequent chunks immediately');

  // 4. Stall cutoff: no ack within stallTimeoutMs triggers onStall and returns stalled
  const stalledEvents = [];
  const stalledSender = createSlidingWindowSender({
    id: 'req_stall',
    payload: Buffer.alloc(100, 0x33),
    chunkBytes: 20,
    windowBytes: 40,
    stallTimeoutMs: 40,
    onFrame: () => {},
    onStall: (info) => stalledEvents.push(info),
  });
  const stallRes = await stalledSender.run();
  assert.equal(stallRes.ok, false);
  assert.equal(stallRes.reason, 'stall_timeout');
  assert.equal(stalledEvents.length, 1);
});

test('GET /api/health & POST /api/hosts/heartbeat negotiate Protocol 2 with HUB_PROTOCOL_VERSION=1 fallback', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevHostTokens = process.env.HUB_HOST_TOKENS_JSON;
  const prevProto = process.env.HUB_PROTOCOL_VERSION;
  process.env.HUB_SESSION_SECRET = 'test-secret-0123456789abcdef';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'h-v2': 'host-tok-v2', 'h-v1': 'host-tok-v1' });
  delete process.env.HUB_PROTOCOL_VERSION;
  t.after(() => {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET; else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevHostTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON; else process.env.HUB_HOST_TOKENS_JSON = prevHostTokens;
    if (prevProto === undefined) delete process.env.HUB_PROTOCOL_VERSION; else process.env.HUB_PROTOCOL_VERSION = prevProto;
  });

  const hDefault = await handleHealth({ headers: makeHeaders() });
  assert.equal(hDefault.jsonBody.protocol, 2);

  // Heartbeat with protocol=2 negotiates 2; legacy heartbeat without protocol negotiates 1
  const hb2 = await handleHostHeartbeat(makeJsonReq({
    headers: { 'x-hub-host-token': 'host-tok-v2', 'x-hub-host-id': 'h-v2' },
    body: { displayName: 'V2 Host', protocol: 2 },
  }));
  assert.equal(hb2.status, 200);
  assert.equal(hb2.jsonBody.protocol, 2);
  assert.equal(hb2.jsonBody.negotiatedProtocol, 2);

  const hb1 = await handleHostHeartbeat(makeJsonReq({
    headers: { 'x-hub-host-token': 'host-tok-v1', 'x-hub-host-id': 'h-v1' },
    body: { displayName: 'Legacy Host' },
  }));
  assert.equal(hb1.status, 200);
  assert.equal(hb1.jsonBody.negotiatedProtocol, 1);

  // Kill switch HUB_PROTOCOL_VERSION=1 downgrades both /health and heartbeat
  process.env.HUB_PROTOCOL_VERSION = '1';
  const hCap1 = await handleHealth({ headers: makeHeaders() });
  assert.equal(hCap1.jsonBody.protocol, 1);
  const hbCapped = await handleHostHeartbeat(makeJsonReq({
    headers: { 'x-hub-host-token': 'host-tok-v2', 'x-hub-host-id': 'h-v2' },
    body: { displayName: 'V2 Host', protocol: 2 },
  }));
  assert.equal(hbCapped.jsonBody.negotiatedProtocol, 1);
});

test('POST /api/attachments accepts Protocol 2 raw binary and framed uploads with identical auth/relay-only guards', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevHostTokens = process.env.HUB_HOST_TOKENS_JSON;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  const prevProto = process.env.HUB_PROTOCOL_VERSION;
  process.env.HUB_SESSION_SECRET = 'test-secret-0123456789abcdef';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'h-cam': 'host-tok-bin-upload' });
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['*'] },
    { memberId: 'kid', displayName: 'Kid', role: 'kid', allowedHosts: ['h-public'] },
  ]);
  delete process.env.HUB_PROTOCOL_VERSION;
  t.after(() => {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET; else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevHostTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON; else process.env.HUB_HOST_TOKENS_JSON = prevHostTokens;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON; else process.env.HUB_MEMBERS_JSON = prevMembers;
    if (prevProto === undefined) delete process.env.HUB_PROTOCOL_VERSION; else process.env.HUB_PROTOCOL_VERSION = prevProto;
  });

  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const ownerCookie = `hub_session=${signSessionToken('owner')}`;

  // 1. Raw binary upload with application/octet-stream (member auth)
  const rawRes = await handleUploadAttachment(makeBinaryReq({
    headers: {
      cookie: ownerCookie,
      'content-type': 'application/octet-stream',
      'x-hub-filename': encodeURIComponent('photo 1.jpg'),
      'x-hub-mime': 'image/jpeg',
    },
    buffer: jpegBytes,
  }));
  assert.equal(rawRes.status, 201);
  assert.equal(rawRes.jsonBody.filename, 'photo 1.jpg');
  assert.equal(rawRes.jsonBody.size, jpegBytes.length);
  const stored1 = await store.getAttachment('owner', rawRes.jsonBody.attachmentId);
  assert.equal(Buffer.compare(stored1.buffer, jpegBytes), 0);

  // 2. Binary frame envelope upload (application/vnd.wah.frame-v2, host auth)
  const framedBytes = encodeBinaryFrame(BINARY_FRAME_KIND.HBODY, 'frame_1', jpegBytes);
  const frameRes = await handleUploadAttachment(makeBinaryReq({
    headers: {
      'x-hub-host-token': 'host-tok-bin-upload',
      'x-hub-host-id': 'h-cam',
      'x-hub-member-id': 'owner',
      'x-hub-filename': 'cam.jpg',
      'x-hub-mime': 'image/jpeg',
      'content-type': BINARY_FRAME_CONTENT_TYPE,
    },
    buffer: framedBytes,
  }));
  assert.equal(frameRes.status, 201);
  const stored2 = await store.getAttachment('owner', frameRes.jsonBody.attachmentId);
  assert.equal(Buffer.compare(stored2.buffer, jpegBytes), 0);

  // 3. Relay-only session MUST still be blocked (403) on binary upload
  const relaySess = await store.createSession({ memberId: 'owner', hostId: 'h-relay', relayOnly: true });
  const relayRes = await handleUploadAttachment(makeBinaryReq({
    headers: {
      cookie: ownerCookie,
      'x-hub-filename': 'blocked.jpg',
      'x-hub-mime': 'image/jpeg',
    },
    params: { sessionId: relaySess.sessionId },
    buffer: jpegBytes,
  }));
  assert.equal(relayRes.status, 403);
  assert.equal(relayRes.jsonBody.code, 'RELAY_ONLY_NO_CLOUD_STORAGE');

  // 4. Malformed header (CRLF / NUL) rejected with 400
  const badHdrRes = await handleUploadAttachment(makeBinaryReq({
    headers: {
      cookie: ownerCookie,
      'x-hub-filename': 'evil\r\n.jpg',
      'x-hub-mime': 'image/jpeg',
    },
    buffer: jpegBytes,
  }));
  assert.equal(badHdrRes.status, 400);

  // 5. HUB_PROTOCOL_VERSION=1 rejects binary framing with 415 so clients fall back cleanly to Protocol 1 JSON
  process.env.HUB_PROTOCOL_VERSION = '1';
  const fallbackRes = await handleUploadAttachment(makeBinaryReq({
    headers: { cookie: ownerCookie, 'x-hub-filename': 'fallback.jpg', 'x-hub-mime': 'image/jpeg' },
    buffer: jpegBytes,
  }));
  assert.equal(fallbackRes.status, 415);
  assert.equal(fallbackRes.jsonBody.code, 'PROTOCOL_V2_DISABLED');
});

test('3-state reachability probes GET /api/hosts/{hostId}/ping & /api/devices/{deviceId}/ping return 204/404/502 with ACL', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevHostTokens = process.env.HUB_HOST_TOKENS_JSON;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_SESSION_SECRET = 'test-secret-0123456789abcdef';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'h-online': 'host-tok-ping-test' });
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['*'] },
    { memberId: 'kid', displayName: 'Kid', role: 'kid', allowedHosts: ['h-public'] },
  ]);
  t.after(() => {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET; else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevHostTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON; else process.env.HUB_HOST_TOKENS_JSON = prevHostTokens;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON; else process.env.HUB_MEMBERS_JSON = prevMembers;
  });

  const ownerCookie = `hub_session=${signSessionToken('owner')}`;
  const kidCookie = `hub_session=${signSessionToken('kid')}`;

  // Seed online host, offline host, and owner-only host
  await store.upsertHost({ hostId: 'h-online', displayName: 'Online' });
  await store.upsertHost({ hostId: 'h-offline', displayName: 'Offline' });
  const offlineRec = await store.getHost('h-offline');
  offlineRec.lastSeenAt = new Date(Date.now() - 10 * 60_000).toISOString();
  await store.saveAgentNode({ agentId: 'h-owner-only', displayName: 'Private', allowedMembers: ['owner'], tokenHash: 'x'.repeat(64) });

  // Unauthenticated -> 401
  assert.equal((await handlePingHost(makeJsonReq({ params: { hostId: 'h-online' } }))).status, 401);
  // Unauthorized member -> 403 (never leaks 404 existence)
  assert.equal((await handlePingHost(makeJsonReq({ headers: { cookie: kidCookie }, params: { hostId: 'h-owner-only' } }))).status, 403);
  // Online -> 204
  const pingOnline = await handlePingHost(makeJsonReq({ headers: { cookie: ownerCookie }, params: { hostId: 'h-online' } }));
  assert.equal(pingOnline.status, 204);
  assert.equal(pingOnline.headers['Cache-Control'], 'no-store');
  // Offline -> 404 HOST_OFFLINE
  const pingOffline = await handlePingHost(makeJsonReq({ headers: { cookie: ownerCookie }, params: { hostId: 'h-offline' } }));
  assert.equal(pingOffline.status, 404);
  assert.equal(pingOffline.headers['Cache-Control'], 'no-store');
  assert.equal(pingOffline.jsonBody.code, 'HOST_OFFLINE');
  // Unknown slot -> 404 HOST_OFFLINE
  const pingMissing = await handlePingHost(makeJsonReq({ headers: { cookie: ownerCookie }, params: { hostId: 'h-none' } }));
  assert.equal(pingMissing.status, 404);
  // Storage failure -> 502 UPSTREAM_UNAVAILABLE
  const brokenStore = {
    async getHost() { throw new Error('table timeout'); },
    async getAgentNode() { throw new Error('table timeout'); },
  };
  resetStoreForTest(brokenStore);
  const pingErr = await handlePingHost(makeJsonReq({ headers: { cookie: ownerCookie }, params: { hostId: 'h-online' } }));
  assert.equal(pingErr.status, 502);
  assert.equal(pingErr.jsonBody.code, 'UPSTREAM_UNAVAILABLE');

  // Restore store and verify /api/devices/{deviceId}/ping
  resetStoreForTest(store);
  const devHb = await handlePostDeviceHeartbeat(makeJsonReq({
    headers: { 'x-hub-host-token': 'host-tok-ping-test', 'x-hub-host-id': 'h-online' },
    body: { deviceId: 'cam-1', displayName: 'Cam 1', kind: 'camera', protocol: 2 },
  }));
  assert.equal(devHb.status, 200);
  assert.equal(devHb.jsonBody.negotiatedProtocol, 2);

  const devOnline = await handlePingDevice(makeJsonReq({ headers: { cookie: ownerCookie }, params: { deviceId: 'cam-1' } }));
  assert.equal(devOnline.status, 204);
  assert.equal(devOnline.headers['Cache-Control'], 'no-store');

  const devMissing = await handlePingDevice(makeJsonReq({ headers: { cookie: ownerCookie }, params: { deviceId: 'cam-missing' } }));
  assert.equal(devMissing.status, 404);
  assert.equal(devMissing.jsonBody.code, 'DEVICE_OFFLINE');

  // Restricted non-owner member MUST get uniform 403 for both existing private device and nonexistent device (no existence oracle)
  const devPrivateForKid = await handlePingDevice(makeJsonReq({ headers: { cookie: kidCookie }, params: { deviceId: 'cam-1' } }));
  const devMissingForKid = await handlePingDevice(makeJsonReq({ headers: { cookie: kidCookie }, params: { deviceId: 'cam-never-existed' } }));
  assert.equal(devPrivateForKid.status, 403);
  assert.equal(devMissingForKid.status, 403);

  // Store failure inside resolveCaller / device lookup returns 502 UPSTREAM_UNAVAILABLE
  resetStoreForTest({
    async getDeviceRegistry() { throw new Error('storage timeout'); },
    async getAgentNode() { throw new Error('storage timeout'); },
    async getSession() { throw new Error('storage timeout'); },
  });
  const devStoreErr = await handlePingDevice(makeJsonReq({
    headers: { 'x-hub-host-token': 'host-tok-ping-test', 'x-hub-host-id': 'h-online' },
    params: { deviceId: 'cam-1' },
    query: { sessionId: 's_1' },
  }));
  assert.equal(devStoreErr.status, 502);
  assert.equal(devStoreErr.jsonBody.code, 'UPSTREAM_UNAVAILABLE');
});

test('Shared uploadDeliverables & camera-device use Protocol 2 zero-Base64 upload with automatic 415 fallback', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-proto2-'));
  const filePath = path.join(tmpDir, 'report.png');
  const payloadBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  fs.writeFileSync(filePath, payloadBytes);
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const { uploadDeliverables } = await import(pathToFileURL(path.resolve(__dirname, '../../adapters/shared/attachments.mjs')).href);
  const { applyNegotiatedProtocol } = await import(pathToFileURL(path.resolve(__dirname, '../../adapters/shared/binaryProtocol.mjs')).href);

  // 0. Heartbeat rollback: Hub rolling back from v2 to legacy v1 (omitting protocol) downgrades bridge back to 1
  const fakeBridge = { negotiatedProtocol: 1 };
  applyNegotiatedProtocol(fakeBridge, { ok: true, negotiatedProtocol: 2 }, {});
  assert.equal(fakeBridge.negotiatedProtocol, 2);
  applyNegotiatedProtocol(fakeBridge, { ok: true, host: { hostId: 'h1' } }, {});
  assert.equal(fakeBridge.negotiatedProtocol, 1, 'rollback heartbeat omitting protocol must downgrade to 1');

  // 1. Protocol 2 binary inline upload succeeds without Base64
  const seenCalls = [];
  const resV2 = await uploadDeliverables({
    files: [{ localPath: filePath, filename: 'report.png', mime: 'image/png', relativePath: 'out/report.png' }],
    memberId: 'owner',
    hubUrl: 'https://hub.example.test',
    authHeaders: { 'X-Hub-Host-Token': 'tok' },
    protocolVersion: 2,
    fetchImpl: async (url, init) => {
      seenCalls.push({ url, init });
      if (url.endsWith('/presign')) {
        return { ok: true, status: 200, async json() { return { mode: 'inline', maxBytes: 1024 * 1024 }; } };
      }
      assert.equal(init.headers['Content-Type'], 'application/octet-stream');
      assert.equal(Buffer.isBuffer(init.body), true);
      assert.equal(Buffer.compare(init.body, payloadBytes), 0);
      return { ok: true, status: 201, async json() { return { attachmentId: 'att_v2', filename: 'report.png' }; } };
    },
  });
  assert.equal(resV2.length, 1);
  assert.equal(resV2[0].attachmentId, 'att_v2');
  assert.equal(seenCalls.length, 2);

  // 2. When server returns 415 (HUB_PROTOCOL_VERSION=1) or 400 (rolled-back v1 server), uploadDeliverables falls back and sticks to v1 for remaining files in batch
  let binaryAttempts = 0;
  let jsonAttempts = 0;
  const resFallback = await uploadDeliverables({
    files: [
      { localPath: filePath, filename: 'report.png', mime: 'image/png', relativePath: 'out/report.png' },
      { localPath: filePath, filename: 'report2.png', mime: 'image/png', relativePath: 'out/report2.png' },
    ],
    memberId: 'owner',
    hubUrl: 'https://hub.example.test',
    authHeaders: { 'X-Hub-Host-Token': 'tok' },
    protocolVersion: 2,
    fetchImpl: async (url, init) => {
      if (url.endsWith('/presign')) {
        return { ok: true, status: 200, async json() { return { mode: 'inline', maxBytes: 1024 * 1024 }; } };
      }
      if (init.headers['Content-Type'] === 'application/octet-stream') {
        binaryAttempts += 1;
        return { ok: false, status: 400, async json() { return { error: 'Invalid JSON body.' }; } };
      }
      assert.equal(init.headers['Content-Type'], 'application/json');
      const body = JSON.parse(init.body);
      assert.equal(body.dataBase64, payloadBytes.toString('base64'));
      jsonAttempts += 1;
      return { ok: true, status: 201, async json() { return { attachmentId: `att_v1_${jsonAttempts}`, filename: body.filename }; } };
    },
  });
  assert.equal(binaryAttempts, 1, 'batch must downgrade to Protocol 1 after first fallback');
  assert.equal(jsonAttempts, 2);
  assert.equal(resFallback.length, 2);
  assert.equal(resFallback[0].attachmentId, 'att_v1_1');

  // 3. camera-device negotiates protocol=2 via heartbeat and uploads raw JPEG binary
  const { createCameraDeviceClient } = await import(pathToFileURL(path.resolve(__dirname, '../../adapters/camera-device/src/index.mjs')).href);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22, 0xff, 0xd9]);
  let camUploadedBinary = false;
  const cam = createCameraDeviceClient({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-cam',
    deviceId: 'cam-v2',
    defaultSessionId: 's_1',
    defaultMemberId: 'owner',
    captureFrame: async () => ({ buffer: jpeg, size: jpeg.length, capturedAt: new Date().toISOString() }),
    fetchImpl: async (url, init) => {
      if (url.endsWith('/api/devices/heartbeat')) {
        const hb = JSON.parse(init.body);
        assert.equal(hb.protocol, 2);
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ok: true,
              negotiatedProtocol: 2,
              commands: [{ id: 'c1', action: 'capture_photo', payload: { sessionId: 's_1', memberId: 'owner' } }],
            };
          },
        };
      }
      assert.equal(init.headers['Content-Type'], 'image/jpeg');
      assert.equal(Buffer.isBuffer(init.body), true);
      assert.equal(Buffer.compare(init.body, jpeg), 0);
      camUploadedBinary = true;
      return { ok: true, status: 201, async json() { return { attachmentId: 'att_cam_v2' }; } };
    },
    logger: { log() {}, warn() {}, error() {} },
  });
  const beatRes = await cam.beat();
  assert.equal(beatRes.ok, true);
  assert.equal(camUploadedBinary, true);
});
