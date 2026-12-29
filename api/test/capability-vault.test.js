'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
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

const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { MemoryStore } = require('../src/lib/store');
const {
  CAPABILITY_KEY_TEMPLATES,
  encryptFields,
  decryptFields,
  maskSecret,
  upsertCapabilityKey,
  testCapabilityKey,
  deleteCapabilityKey,
  resolveSpeechEnvWithVault,
} = require('../src/lib/capabilityVault');
const {
  parseVolcengineRealtimeUrl,
  probeVolcengineRealtimeWs,
  probeVolcengineV3Tts,
  validateAzureSpeech,
} = require('../src/lib/capabilityValidator');
const {
  handleListCapabilityKeys,
  handlePutCapabilityKey,
  handleTestCapabilityKey,
  handleDeleteCapabilityKey,
  handleAzureSpeechDeviceCode,
  handleAzureSpeechPoll,
  handleAzureSpeechImport,
} = require('../src/functions/capabilityVault');
const { resetAzureSpeechFlowsForTest } = require('../src/lib/azureSpeechImport');
const {
  handleGetSpeechCapabilities,
  handlePostSpeechTts,
} = require('../src/functions/speech');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function makeEnv(extra = {}) {
  return {
    HUB_SESSION_SECRET: 'capability-vault-unit-test-secret-key',
    HUB_MEMBERS_JSON: JSON.stringify([
      { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      { memberId: 'kid', role: 'kid', allowedHosts: ['host-alpha'] },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'host-alpha': 'alpha-host-token',
      'host-beta': 'beta-host-token',
    }),
    ...extra,
  };
}

function makeReq({
  url = 'http://localhost/api/capabilities/keys',
  params = {},
  memberId = '',
  hostToken = '',
  body = undefined,
  rawText = undefined,
  env = makeEnv(),
} = {}) {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  process.env.HUB_SESSION_SECRET = env.HUB_SESSION_SECRET || 'fallback-test-secret-for-cookie';
  try {
    const headers = {};
    if (memberId) {
      headers.cookie = buildSessionCookie(signSessionToken(memberId)).split(';')[0];
    }
    if (hostToken) {
      headers['x-hub-host-token'] = hostToken;
    }
    const req = {
      url,
      params,
      headers,
      async json() {
        if (body instanceof Error) throw body;
        return body;
      },
    };
    if (rawText !== undefined) {
      req.text = async () => rawText;
    }
    return req;
  } finally {
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
  }
}

function makeAzureStsOkFetch(calls = []) {
  return async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/sts/v1.0/issueToken')) {
      return { ok: true, status: 200, async text() { return 'valid-sts-jwt-token'; } };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
}

function makeVolcTtsOkFetch(calls = []) {
  return async (url, init) => {
    calls.push({ url: String(url), init });
    const audio = Buffer.from('mp3-probe-audio').toString('base64');
    return {
      ok: true,
      status: 200,
      async text() {
        return `${JSON.stringify({ event: 'ready' })}\n${JSON.stringify({ event: 'audio', audio })}\n${JSON.stringify({ event: 'final' })}\n`;
      },
    };
  };
}

function makeVolcTtsDeniedFetch(calls = []) {
  return async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      ok: false,
      status: 403,
      async text() {
        return JSON.stringify({ header: { code: 45000030, message: 'resource not granted' } });
      },
    };
  };
}

function encodeServerWsFrame(opcode, payload, fin = true) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ''), 'utf8');
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  let header;
  if (buf.length < 126) {
    header = Buffer.from([b0, buf.length]);
  } else if (buf.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = b0;
    header[1] = 126;
    header.writeUInt16BE(buf.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = b0;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(buf.length), 2);
  }
  return Buffer.concat([header, buf]);
}

function decodeMaskedClientFrame(buf) {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  const maskLen = masked ? 4 : 0;
  if (buf.length < offset + maskLen + len) return null;
  const payload = Buffer.allocUnsafe(len);
  if (masked) {
    const mask = buf.subarray(offset, offset + 4);
    const raw = buf.subarray(offset + 4, offset + 4 + len);
    for (let i = 0; i < len; i++) payload[i] = raw[i] ^ mask[i & 3];
  } else {
    buf.subarray(offset, offset + len).copy(payload);
  }
  return { opcode, payload, consumed: offset + maskLen + len };
}

async function startMockVolcWsServer() {
  let mode = 'ok';
  const received = [];
  const sockets = new Set();
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const apiKey = req.headers['x-api-key'] || '';
    const wsKey = req.headers['sec-websocket-key'] || '';
    if (mode === 'http_401') {
      const body = JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'invalid api key' } });
      socket.write(
        `HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      socket.end();
      received.push({ apiKey, rejectedHttp: 401 });
      return;
    }

    if (mode === 'missing_accept') {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      );
      socket.resume();
      return;
    }

    const accept = crypto.createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    let acc = Buffer.alloc(0);
    let pongSeen = false;
    socket.on('data', (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      while (acc.length >= 2) {
        const frame = decodeMaskedClientFrame(acc);
        if (!frame) break;
        acc = acc.subarray(frame.consumed);
        if (frame.opcode === 0x0a) {
          pongSeen = true;
          continue;
        }
        if (frame.opcode === 0x08) {
          socket.end();
          return;
        }
        if (frame.opcode === 0x01) {
          const parsed = JSON.parse(frame.payload.toString('utf8'));
          received.push({ apiKey, parsed, pongSeen });
          if (mode === 'ok') {
            const payload = JSON.stringify({ type: 'session.created', session: { id: 'sess_probe' } });
            const mid = Math.floor(payload.length / 2);
            // Send a Ping followed by a fragmented text frame to exercise full RFC 6455 parser
            socket.write(Buffer.concat([
              encodeServerWsFrame(0x09, Buffer.from('hb')),
              encodeServerWsFrame(0x01, payload.slice(0, mid), false),
              encodeServerWsFrame(0x00, payload.slice(mid), true),
            ]));
          } else if (mode === 'fragment_overflow') {
            const chunk64k = Buffer.alloc(64 * 1024, 0x61);
            socket.write(encodeServerWsFrame(0x01, chunk64k, false));
            for (let i = 0; i < 4; i++) {
              socket.write(encodeServerWsFrame(0x00, chunk64k, false));
            }
          } else if (mode === 'session_failed') {
            const payload = JSON.stringify({
              type: 'session.failed',
              error: { code: 'INVALID_MODEL', message: 'model not authorized' },
            });
            socket.write(encodeServerWsFrame(0x01, payload, true));
          } else if (mode === 'close_1008') {
            const reason = Buffer.from('policy violation', 'utf8');
            const closePayload = Buffer.alloc(2 + reason.length);
            closePayload.writeUInt16BE(1008, 0);
            reason.copy(closePayload, 2);
            socket.write(encodeServerWsFrame(0x08, closePayload, true));
          }
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    endpoint: `ws://127.0.0.1:${port}/api/v3/speech-to-text/realtime`,
    setMode(next) { mode = next; },
    received,
    close: () => new Promise((resolve) => {
      for (const s of sockets) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      sockets.clear();
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}

test('registers all seven capability vault HTTP routes and drops legacy asrResourceId field', () => {
  const vaultRoutes = registeredRoutes
    .filter((r) => String(r.route).startsWith('capabilities/'))
    .map((r) => `${r.methods.join(',')} ${r.route}`)
    .sort();
  assert.deepEqual(vaultRoutes, [
    'DELETE capabilities/keys/{keyId}',
    'GET capabilities/keys',
    'POST capabilities/azure-speech/device-code',
    'POST capabilities/azure-speech/import',
    'POST capabilities/azure-speech/poll',
    'POST capabilities/keys/{keyId}/test',
    'PUT capabilities/keys/{keyId}',
  ]);
  assert.equal(CAPABILITY_KEY_TEMPLATES.volcengine_speech.fields.includes('asrResourceId'), false);
  assert.deepEqual(CAPABILITY_KEY_TEMPLATES.volcengine_speech.fields, [
    'apiKey',
    'defaultVoice',
    'realtimeModel',
    'realtimeEndpoint',
  ]);
});

test('encryption: AES-256-GCM roundtrip, tamper detection, masking, and fail-closed without secret', async () => {
  const env = makeEnv();
  const secret = env.HUB_SESSION_SECRET;
  const plaintext = { apiKey: 'sk-super-secret-1234567890', baseUrl: 'https://api.deepseek.com' };

  const envelope = encryptFields(plaintext, secret);
  assert.equal(envelope.alg, 'aes-256-gcm');
  assert.ok(!JSON.stringify(envelope).includes('sk-super-secret-1234567890'));
  assert.deepEqual(decryptFields(envelope, secret), plaintext);

  assert.equal(decryptFields({ ...envelope, tag: Buffer.alloc(16, 1).toString('base64') }, secret), null);
  assert.equal(decryptFields(envelope, 'different-secret-material-value'), null);

  assert.equal(maskSecret(''), '');
  assert.equal(maskSecret('123456'), '****');
  assert.equal(maskSecret('sk-1234567890'), 'sk-****7890');

  const store = new MemoryStore();
  const saved = await upsertCapabilityKey(store, {
    keyId: 'deepseek',
    fields: plaintext,
    updatedBy: 'owner',
    env,
  });
  assert.equal(saved.ok, true);
  const rawRecord = await store.getCapabilityVault();
  assert.ok(!JSON.stringify(rawRecord).includes('sk-super-secret-1234567890'));

  const noSecretRes = await upsertCapabilityKey(store, {
    keyId: 'deepseek',
    fields: plaintext,
    env: {},
  });
  assert.equal(noSecretRes.ok, false);
  assert.equal(noSecretRes.status, 503);
  assert.equal(noSecretRes.code, 'VAULT_SECRET_MISSING');
});

test('RBAC: GET/PUT/POST-test/DELETE require Owner role (401 unauthenticated, 403 non-owner)', async () => {
  const env = makeEnv();
  const store = new MemoryStore();

  assert.equal((await handleListCapabilityKeys(makeReq({ env }), { store, env })).status, 401);
  assert.equal((await handlePutCapabilityKey(makeReq({ params: { keyId: 'deepseek' }, body: { fields: {} }, env }), { store, env })).status, 401);
  assert.equal((await handleTestCapabilityKey(makeReq({ params: { keyId: 'azure_speech' }, body: {}, env }), { store, env })).status, 401);
  assert.equal((await handleDeleteCapabilityKey(makeReq({ params: { keyId: 'deepseek' }, env }), { store, env })).status, 401);

  assert.equal((await handleListCapabilityKeys(makeReq({ memberId: 'kid', env }), { store, env })).status, 403);
  assert.equal((await handlePutCapabilityKey(makeReq({ memberId: 'kid', params: { keyId: 'deepseek' }, body: { fields: {} }, env }), { store, env })).status, 403);
  assert.equal((await handleTestCapabilityKey(makeReq({ memberId: 'kid', params: { keyId: 'azure_speech' }, body: {}, env }), { store, env })).status, 403);
  assert.equal((await handleDeleteCapabilityKey(makeReq({ memberId: 'kid', params: { keyId: 'deepseek' }, env }), { store, env })).status, 403);

  const listRes = await handleListCapabilityKeys(makeReq({ memberId: 'owner', env }), { store, env });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.headers['Cache-Control'], 'no-store');
  assert.equal(listRes.jsonBody.vaultReady, true);
  assert.deepEqual(listRes.jsonBody.keys.map((k) => k.keyId), ['azure_speech', 'volcengine_speech', 'volcengine_billing', 'deepseek', 'vision_model']);
  assert.ok(listRes.jsonBody.keys.every((k) => k.builtIn === true && k.configured === false && k.source === 'none' && k.verified === null));
});

test('Vault-only Speech: ignores env fallback in listCapabilityKeys and strips all speech env keys in resolveSpeechEnvWithVault', async () => {
  const pollutedEnv = {
    ...makeEnv(),
    HUB_AZURE_SPEECH_KEY: 'env-azure-secret-8899',
    AZURE_SPEECH_KEY: 'env-azure-legacy',
    HUB_AZURE_SPEECH_REGION: 'eastasia',
    AZURE_SPEECH_REGION: 'westus',
    HUB_AZURE_SPEECH_VOICE: 'zh-CN-YunxiNeural',
    HUB_AZURE_SPEECH_LANGUAGE: 'zh-CN',
    HUB_VOLCENGINE_ASR_API_KEY: 'env-volc-key',
    HUB_VOLCENGINE_API_KEY: 'env-volc-key-2',
    HUB_VOLCENGINE_TTS_VOICE: 'zh_female_cancan_mars_bigtts',
    HUB_VOLCENGINE_ASR_REALTIME_MODEL: 'seed-asr-realtime-2.0',
    HUB_VOLCENGINE_ASR_REALTIME_URL: 'wss://example.com/rt',
    HUB_VOLCENGINE_ASR_RESOURCE_ID: 'volc.bigasr.auc_turbo',
    HUB_VOLCENGINE_TTS_V3_URL: 'https://example.com/v3',
    HUB_VOLCENGINE_TTS_URL: 'https://example.com/tts',
    HUB_VOLCENGINE_ASR_URL: 'https://example.com/asr',
    HUB_SPEECH_DEFAULT_PROVIDER: 'volcengine',
  };
  const store = new MemoryStore();

  const listRes = await handleListCapabilityKeys(makeReq({ memberId: 'owner', env: pollutedEnv }), { store, env: pollutedEnv });
  assert.equal(listRes.status, 200);
  const az = listRes.jsonBody.keys.find((k) => k.keyId === 'azure_speech');
  const vc = listRes.jsonBody.keys.find((k) => k.keyId === 'volcengine_speech');
  assert.equal(az.configured, false);
  assert.equal(az.source, 'none');
  assert.equal(az.fields.key, '');
  assert.equal(vc.configured, false);
  assert.equal(vc.source, 'none');
  assert.equal(vc.fields.apiKey, '');

  // resolveSpeechEnvWithVault strips all 16 env vars even when Vault is empty
  const overlay = await resolveSpeechEnvWithVault(store, pollutedEnv);
  assert.equal(overlay.__speechVaultError, undefined);
  assert.equal(overlay.HUB_AZURE_SPEECH_KEY, undefined);
  assert.equal(overlay.AZURE_SPEECH_KEY, undefined);
  assert.equal(overlay.HUB_AZURE_SPEECH_REGION, undefined);
  assert.equal(overlay.HUB_VOLCENGINE_ASR_API_KEY, undefined);
  assert.equal(overlay.HUB_VOLCENGINE_ASR_RESOURCE_ID, undefined);
  assert.equal(overlay.HUB_SPEECH_DEFAULT_PROVIDER, undefined);
  assert.deepEqual(overlay.__speechVaultMeta, { azure: { verified: null }, volcengine: { verified: null } });

  // Missing vault secret attaches VAULT_SECRET_MISSING and still strips speech env vars
  const missingSecretOverlay = await resolveSpeechEnvWithVault(store, { HUB_AZURE_SPEECH_KEY: 'leak-key', HUB_AZURE_SPEECH_REGION: 'eastus' });
  assert.equal(missingSecretOverlay.HUB_AZURE_SPEECH_KEY, undefined);
  assert.equal(missingSecretOverlay.__speechVaultError.code, 'VAULT_SECRET_MISSING');
  assert.equal(missingSecretOverlay.__speechVaultError.status, 503);

  // Store read failure attaches VAULT_READ_FAILED instead of silently falling back
  const brokenStore = { async getCapabilityVault() { throw new Error('storage timeout'); } };
  const readFailOverlay = await resolveSpeechEnvWithVault(brokenStore, pollutedEnv);
  assert.equal(readFailOverlay.HUB_AZURE_SPEECH_KEY, undefined);
  assert.equal(readFailOverlay.__speechVaultError.code, 'VAULT_READ_FAILED');
  assert.equal(readFailOverlay.__speechVaultError.status, 503);
  assert.match(readFailOverlay.__speechVaultError.error, /storage timeout/);
});

test('masked secret rejection: rejects literal **** on ALL keys before calling upstream', async () => {
  const env = makeEnv();
  const store = new MemoryStore();
  let upstreamCalled = false;
  const neverFetch = async () => { upstreamCalled = true; throw new Error('should not call fetch'); };
  const neverWs = async () => { upstreamCalled = true; throw new Error('should not call ws'); };

  for (const [keyId, fields] of [
    ['azure_speech', { key: 'az-****4321', region: 'eastus' }],
    ['volcengine_speech', { apiKey: '****' }],
    ['deepseek', { apiKey: 'sk-****9999', baseUrl: 'https://api.deepseek.com' }],
    ['my_custom_key', { apiKey: 'cus****abcd', note: 'test' }],
  ]) {
    const res = await handlePutCapabilityKey(
      makeReq({ memberId: 'owner', params: { keyId }, body: { fields }, env }),
      { store, env, fetchImpl: neverFetch, wsProbeImpl: neverWs },
    );
    assert.equal(res.status, 400, keyId);
    assert.equal(res.jsonBody.code, 'INVALID_SECRET_MASKED', keyId);
    assert.match(res.jsonBody.error, /\*\*\*\*/);
  }
  assert.equal(upstreamCalled, false);
});

test('Azure Speech mandatory STS validation: pass persists verified, 401 rejects and preserves existing key, partial update re-validates', async () => {
  const env = makeEnv();
  const store = new MemoryStore();
  const realKey = 'az-secret-key-987654321';
  const stsCalls = [];
  const okFetch = makeAzureStsOkFetch(stsCalls);

  // 1) Valid key + region -> 200 & verified metadata stored
  const put1 = await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'azure_speech' },
      body: { fields: { key: realKey, region: 'eastus', defaultVoice: 'zh-CN-XiaoxiaoNeural' } },
      env,
    }),
    { store, env, fetchImpl: okFetch, now: Date.parse('2026-12-28T10:00:00.000Z') },
  );
  assert.equal(put1.status, 200);
  assert.equal(put1.jsonBody.key.fields.key, 'az-****4321');
  assert.equal(put1.jsonBody.key.fields.region, 'eastus');
  assert.equal(put1.jsonBody.key.source, 'vault');
  assert.deepEqual(put1.jsonBody.key.verified, {
    ok: true,
    checkedAt: '2026-12-28T10:00:00.000Z',
    capabilities: { realtimeAsr: true, stt: true, tts: true },
    checks: {
      sts: { ok: true, code: 'OK', status: 200, region: 'eastus', message: 'Azure Speech (eastus) STS 鉴权通过' },
    },
  });
  assert.equal(stsCalls.length, 1);
  assert.equal(stsCalls[0].url, 'https://eastus.api.cognitive.microsoft.com/sts/v1.0/issueToken');
  assert.equal(stsCalls[0].init.headers['Ocp-Apim-Subscription-Key'], realKey);
  assert.ok(!JSON.stringify(put1.jsonBody).includes(realKey));

  // 2) Invalid key (HTTP 401) -> 422 CREDENTIAL_VALIDATION_FAILED, preserves existing eastus key!
  const putBad = await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'azure_speech' },
      body: { fields: { key: 'volc-wrong-platform-key', region: 'eastasia' } },
      env,
    }),
    {
      store,
      env,
      fetchImpl: async () => ({ ok: false, status: 401, async text() { return 'Access denied for volc-wrong-platform-key'; } }),
    },
  );
  assert.equal(putBad.status, 422);
  assert.equal(putBad.jsonBody.code, 'CREDENTIAL_VALIDATION_FAILED');
  assert.match(putBad.jsonBody.error, /HTTP 401/);
  assert.match(putBad.jsonBody.error, /eastasia/);
  assert.match(putBad.jsonBody.error, /火山引擎/);
  assert.equal(putBad.jsonBody.checks.sts.ok, false);
  assert.equal(putBad.jsonBody.checks.sts.code, 'HTTP_401');
  assert.equal(putBad.jsonBody.checks.sts.status, 401);
  assert.ok(!JSON.stringify(putBad.jsonBody).includes('volc-wrong-platform-key'));

  // Confirm existing valid Vault key was NOT overwritten
  const overlayAfterBad = await resolveSpeechEnvWithVault(store, env);
  assert.equal(overlayAfterBad.HUB_AZURE_SPEECH_KEY, realKey);
  assert.equal(overlayAfterBad.HUB_AZURE_SPEECH_REGION, 'eastus');

  // 3) Network failure (ETIMEDOUT) -> 422 with error code & preserves existing key
  const putNetErr = await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'azure_speech' },
      body: { fields: { key: 'another-key-9999', region: 'eastus' } },
      env,
    }),
    {
      store,
      env,
      fetchImpl: async () => {
        const err = new Error('connect timeout');
        err.code = 'ETIMEDOUT';
        throw err;
      },
    },
  );
  assert.equal(putNetErr.status, 422);
  assert.equal(putNetErr.jsonBody.checks.sts.code, 'ETIMEDOUT');

  // 4) Partial update with blank key keeps saved secret & probes new region westus2
  const put2 = await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'azure_speech' },
      body: { fields: { key: '', region: 'westus2' } },
      env,
    }),
    { store, env, fetchImpl: okFetch },
  );
  assert.equal(put2.status, 200);
  assert.equal(put2.jsonBody.key.fields.key, 'az-****4321');
  assert.equal(put2.jsonBody.key.fields.region, 'westus2');
  assert.equal(put2.jsonBody.key.fields.defaultVoice, 'zh-CN-XiaoxiaoNeural');
  assert.equal(stsCalls.at(-1).url, 'https://westus2.api.cognitive.microsoft.com/sts/v1.0/issueToken');
  assert.equal(stsCalls.at(-1).init.headers['Ocp-Apim-Subscription-Key'], realKey);

  // 5) Custom key + delete still work
  await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'my_custom_api' },
      body: { fields: { apiKey: 'cust-secret-abcd', baseUrl: 'https://example.com', note: 'test' } },
      env,
    }),
    { store, env },
  );
  const delRes = await handleDeleteCapabilityKey(
    makeReq({ memberId: 'owner', params: { keyId: 'my_custom_api' }, env }),
    { store, env },
  );
  assert.equal(delRes.status, 200);
  assert.equal(delRes.jsonBody.deleted, true);
});

test('Volcengine real loopback RFC 6455 WS server + v3 TTS validation: both fail -> 422, realtime-only -> 200, both pass -> 200', async () => {
  const wsServer = await startMockVolcWsServer();
  const env = makeEnv();
  const store = new MemoryStore();

  try {
    // 1) Direct real probeVolcengineRealtimeWs against loopback server: ok (requires explicit allowLoopbackWs: true)
    wsServer.setMode('ok');
    const wsBlockedDefault = await probeVolcengineRealtimeWs({
      apiKey: 'volc-rt-test-key',
      endpoint: wsServer.endpoint,
      model: 'seed-asr-realtime-2.5-261225',
      timeoutMs: 3000,
    });
    assert.equal(wsBlockedDefault.ok, false);
    assert.equal(wsBlockedDefault.code, 'INVALID_ENDPOINT');

    const wsOk = await probeVolcengineRealtimeWs({
      apiKey: 'volc-rt-test-key',
      endpoint: wsServer.endpoint,
      model: 'seed-asr-realtime-2.5-261225',
      timeoutMs: 3000,
      allowLoopbackWs: true,
    });
    assert.equal(wsOk.ok, true);
    assert.equal(wsOk.code, 'OK');
    assert.equal(wsOk.status, 101);
    assert.equal(wsOk.model, 'seed-asr-realtime-2.5-261225');
    assert.match(wsOk.message, /握手通过/);
    const lastSent = wsServer.received.at(-1);
    assert.equal(lastSent.apiKey, 'volc-rt-test-key');
    assert.equal(lastSent.parsed.type, 'session.create');
    assert.equal(lastSent.parsed.session.audio.input.transcription.model, 'seed-asr-realtime-2.5-261225');
    assert.equal(lastSent.parsed.extension.request.recognition_scenario, 'voice_assistant');
    assert.equal('noise_suppression' in lastSent.parsed.extension.request, false, 'must NOT send noise_suppression');

    // 2) Direct real probeVolcengineRealtimeWs: session.failed
    wsServer.setMode('session_failed');
    const wsSessionFail = await probeVolcengineRealtimeWs({
      apiKey: 'volc-rt-test-key',
      endpoint: wsServer.endpoint,
      model: 'bad-model',
      timeoutMs: 3000,
      allowLoopbackWs: true,
    });
    assert.equal(wsSessionFail.ok, false);
    assert.equal(wsSessionFail.code, 'INVALID_MODEL');
    assert.equal(wsSessionFail.status, 101);
    assert.match(wsSessionFail.message, /拒绝会话/);

    // 3) Direct real probeVolcengineRealtimeWs: HTTP 401 non-101 rejection
    wsServer.setMode('http_401');
    const ws401 = await probeVolcengineRealtimeWs({
      apiKey: 'bad-key',
      endpoint: wsServer.endpoint,
      model: 'seed-asr-realtime-2.0',
      timeoutMs: 3000,
      allowLoopbackWs: true,
    });
    assert.equal(ws401.ok, false);
    assert.equal(ws401.code, 'HTTP_401');
    assert.equal(ws401.status, 401);

    // 4) PUT volcengine_speech when BOTH realtimeAsr (401) and v3 TTS (45000030) fail -> 422, nothing saved!
    wsServer.setMode('http_401');
    const bothFail = await handlePutCapabilityKey(
      makeReq({
        memberId: 'owner',
        params: { keyId: 'volcengine_speech' },
        body: {
          fields: {
            apiKey: 'volc-bad-both-key',
            realtimeEndpoint: wsServer.endpoint,
            realtimeModel: 'seed-asr-realtime-2.0',
            defaultVoice: 'zh_female_cancan_mars_bigtts',
          },
        },
        env,
      }),
      { store, env, fetchImpl: makeVolcTtsDeniedFetch(), allowLoopbackWs: true },
    );
    assert.equal(bothFail.status, 422);
    assert.equal(bothFail.jsonBody.code, 'CREDENTIAL_VALIDATION_FAILED');
    assert.match(bothFail.jsonBody.error, /实时 ASR 与 TTS 均不可用/);
    assert.equal(bothFail.jsonBody.checks.realtimeAsr.ok, false);
    assert.equal(bothFail.jsonBody.checks.tts.ok, false);
    assert.equal(bothFail.jsonBody.checks.tts.code, '45000030');
    assert.match(bothFail.jsonBody.checks.tts.message, /未开通火山大模型 TTS 资源权限（45000030）/);
    assert.equal((await resolveSpeechEnvWithVault(store, env)).HUB_VOLCENGINE_ASR_API_KEY, undefined);

    // 5) PUT volcengine_speech when realtimeAsr PASSES and v3 TTS fails (45000030) -> 200 with { realtimeAsr: true, tts: false }!
    wsServer.setMode('ok');
    const rtOnly = await handlePutCapabilityKey(
      makeReq({
        memberId: 'owner',
        params: { keyId: 'volcengine_speech' },
        body: {
          fields: {
            apiKey: 'volc-rt-only-key-1234',
            realtimeEndpoint: wsServer.endpoint,
            realtimeModel: 'seed-asr-realtime-2.0',
            defaultVoice: 'zh_female_cancan_mars_bigtts',
          },
        },
        env,
      }),
      { store, env, fetchImpl: makeVolcTtsDeniedFetch(), allowLoopbackWs: true, now: Date.parse('2026-12-28T11:00:00.000Z') },
    );
    assert.equal(rtOnly.status, 200);
    assert.deepEqual(rtOnly.jsonBody.key.verified.capabilities, { realtimeAsr: true, tts: false });
    assert.equal(rtOnly.jsonBody.key.verified.checks.realtimeAsr.ok, true);
    assert.equal(rtOnly.jsonBody.key.verified.checks.tts.ok, false);
    assert.equal(rtOnly.jsonBody.key.verified.checks.tts.code, '45000030');

    // 6) PUT volcengine_speech when BOTH pass -> 200 with { realtimeAsr: true, tts: true }!
    const ttsCalls = [];
    const bothPass = await handlePutCapabilityKey(
      makeReq({
        memberId: 'owner',
        params: { keyId: 'volcengine_speech' },
        body: {
          fields: {
            apiKey: 'volc-full-key-5678',
            realtimeEndpoint: wsServer.endpoint,
            realtimeModel: 'seed-asr-realtime-2.5-261225',
            defaultVoice: 'zh_female_vv_uranus_bigtts',
          },
        },
        env,
      }),
      { store, env, fetchImpl: makeVolcTtsOkFetch(ttsCalls), allowLoopbackWs: true, now: Date.parse('2026-12-28T12:00:00.000Z') },
    );
    assert.equal(bothPass.status, 200);
    assert.deepEqual(bothPass.jsonBody.key.verified.capabilities, { realtimeAsr: true, tts: true });
    assert.equal(ttsCalls.length, 1);
    // Legacy 2.0 defaultVoice falls back cleanly to canonical 3.0 voice on TTS 3.0 HTTP streaming
    assert.equal(
      ttsCalls[0].url,
      'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming',
    );
    assert.equal(JSON.parse(ttsCalls[0].init.body).model_id, 'doubao-seed-tts-3.0');
    assert.equal(ttsCalls[0].init.headers['X-Api-Resource-Id'], undefined);
  } finally {
    await wsServer.close();
  }
});

test('Finding 1 SSRF & secret exfiltration guard: rejects untrusted realtimeEndpoint on PUT and POST /test before any outbound request', async () => {
  const env = makeEnv();
  const store = new MemoryStore();

  // Seed a real saved Volcengine API key in Vault
  await upsertCapabilityKey(store, {
    keyId: 'volcengine_speech',
    fields: { apiKey: 'saved-super-secret-volc-key-9999' },
    updatedBy: 'owner',
    env,
    fetchImpl: makeVolcTtsOkFetch(),
    wsProbeImpl: async ({ model }) => ({ ok: true, code: 'OK', status: 101, model, message: 'ok' }),
  });

  // Valid Volcengine domains are accepted by allowlist
  assert.equal(
    parseVolcengineRealtimeUrl('wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime'),
    'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime',
  );
  assert.equal(
    parseVolcengineRealtimeUrl('wss://speech.volces.com/v3/realtime'),
    'wss://speech.volces.com/v3/realtime',
  );
  assert.equal(
    parseVolcengineRealtimeUrl('wss://asr.volcengine.com/realtime'),
    'wss://asr.volcengine.com/realtime',
  );

  let outboundCalled = false;
  const neverFetch = async () => { outboundCalled = true; throw new Error('must not call fetch'); };
  const neverWs = async () => { outboundCalled = true; throw new Error('must not call ws'); };

  const maliciousUrls = [
    'wss://attacker.example/hook',
    'ws://127.0.0.1:9999/realtime',
    'ws://localhost:8080/realtime',
    'wss://169.254.169.254/latest/meta-data',
    'wss://[::1]/realtime',
    'wss://user:pass@openspeech.bytedance.com/api/v3/speech-to-text/realtime',
    'wss://openspeech.bytedance.com.evil.com/realtime',
    'https://openspeech.bytedance.com/api/v3/speech-to-text/realtime',
  ];

  for (const realtimeEndpoint of maliciousUrls) {
    // POST /test attempting to exfiltrate the saved decrypted apiKey
    const testRes = await handleTestCapabilityKey(
      makeReq({
        memberId: 'owner',
        params: { keyId: 'volcengine_speech' },
        body: { fields: { realtimeEndpoint }, allowLoopbackWs: true },
        env,
      }),
      { store, env, fetchImpl: neverFetch, wsProbeImpl: neverWs },
    );
    assert.equal(testRes.status, 400, `POST /test must reject ${realtimeEndpoint}`);
    assert.equal(testRes.jsonBody.code, 'INVALID_FIELDS', realtimeEndpoint);

    // PUT attempting SSRF
    const putRes = await handlePutCapabilityKey(
      makeReq({
        memberId: 'owner',
        params: { keyId: 'volcengine_speech' },
        body: { fields: { apiKey: 'new-key-1234', realtimeEndpoint }, allowLoopbackWs: true },
        env,
      }),
      { store, env, fetchImpl: neverFetch, wsProbeImpl: neverWs },
    );
    assert.equal(putRes.status, 400, `PUT must reject ${realtimeEndpoint}`);
    assert.equal(putRes.jsonBody.code, 'INVALID_FIELDS', realtimeEndpoint);
  }
  assert.equal(outboundCalled, false, 'zero outbound probes may fire for untrusted endpoints');

  // Valid Volcengine domain succeeds on POST /test using merged saved secret
  let capturedEndpoint = '';
  let capturedApiKey = '';
  const okTest = await handleTestCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'volcengine_speech' },
      body: { fields: { realtimeEndpoint: 'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime' } },
      env,
    }),
    {
      store,
      env,
      fetchImpl: makeVolcTtsOkFetch(),
      wsProbeImpl: async ({ apiKey, endpoint, model }) => {
        capturedApiKey = apiKey;
        capturedEndpoint = endpoint;
        return { ok: true, code: 'OK', status: 101, model, message: 'ok' };
      },
    },
  );
  assert.equal(okTest.status, 200);
  assert.equal(capturedEndpoint, 'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime');
  assert.equal(capturedApiKey, 'saved-super-secret-volc-key-9999');
});

test('Finding 2 protocol/timeout safety: stalled HTTP 200 body aborts cleanly, missing Sec-WebSocket-Accept rejected, oversized continuation fragments bounded', async () => {
  // 1) Stalled body after HTTP 200 headers on Azure STS & Volcengine v3 TTS aborts with AbortError (not EMPTY_TOKEN/EMPTY_AUDIO)
  let capturedRedirect = '';
  const stalledBodyFetch = async (_url, init) => {
    capturedRedirect = init?.redirect || '';
    return {
      ok: true,
      status: 200,
      text() { return new Promise(() => {}); }, // never resolves after headers
    };
  };

  const azStalled = await validateAzureSpeech(
    { key: 'az-key-1234', region: 'eastus' },
    { fetchImpl: stalledBodyFetch, timeoutMs: 60 },
  );
  assert.equal(capturedRedirect, 'error');
  assert.equal(azStalled.ok, false);
  assert.equal(azStalled.status, 422);
  assert.equal(azStalled.checks.sts.code, 'AbortError');

  const vcStalled = await probeVolcengineV3Tts({
    apiKey: 'volc-key-1234',
    fetchImpl: stalledBodyFetch,
    timeoutMs: 60,
  });
  assert.equal(vcStalled.ok, false);
  assert.equal(vcStalled.code, 'AbortError');

  // 2) Missing Sec-WebSocket-Accept on 101 upgrade & oversized fragmented continuation frames
  const wsServer = await startMockVolcWsServer();
  try {
    wsServer.setMode('missing_accept');
    const missingAccept = await probeVolcengineRealtimeWs({
      apiKey: 'volc-key-1234',
      endpoint: wsServer.endpoint,
      model: 'seed-asr-realtime-2.0',
      timeoutMs: 2000,
      allowLoopbackWs: true,
    });
    assert.equal(missingAccept.ok, false);
    assert.equal(missingAccept.code, 'INVALID_WS_ACCEPT');
    assert.equal(missingAccept.status, 101);

    wsServer.setMode('fragment_overflow');
    const overflow = await probeVolcengineRealtimeWs({
      apiKey: 'volc-key-1234',
      endpoint: wsServer.endpoint,
      model: 'seed-asr-realtime-2.0',
      timeoutMs: 2000,
      allowLoopbackWs: true,
    });
    assert.equal(overflow.ok, false);
    assert.equal(overflow.code, 'WS_BUFFER_OVERFLOW');
    assert.equal(overflow.status, 101);

    // 3) Invalid HTTP header characters (e.g. non-ISO-8859-1 apiKey) settle cleanly and clear ref'd timeout timer
    const badHeader = await probeVolcengineRealtimeWs({
      apiKey: '测试密钥',
      endpoint: wsServer.endpoint,
      model: 'seed-asr-realtime-2.0',
      timeoutMs: 5000,
      allowLoopbackWs: true,
    });
    assert.equal(badHeader.ok, false);
    assert.equal(badHeader.code, 'ERR_INVALID_CHAR');
    assert.equal(badHeader.status, 0);
  } finally {
    await wsServer.close();
  }
});

test('Finding 5 concurrency CAS safety: concurrent PUT or DELETE during in-flight testCapabilityKey returns 409 CONFLICT without overwriting newer verified metadata', async () => {
  const env = makeEnv();
  const store = new MemoryStore();
  const t1 = Date.parse('2026-12-28T10:00:00.000Z');
  const t2 = Date.parse('2026-12-28T10:05:00.000Z');
  const tOldTest = Date.parse('2026-12-28T10:02:00.000Z');

  // 1) Seed initial key (eastus)
  const seed = await upsertCapabilityKey(store, {
    keyId: 'azure_speech',
    fields: { key: 'old-azure-key-1111', region: 'eastus' },
    updatedBy: 'owner',
    env,
    fetchImpl: makeAzureStsOkFetch(),
    now: t1,
  });
  assert.equal(seed.ok, true);

  // 2) Start testCapabilityKey on saved eastus key with a paused probe
  let releaseOldProbe;
  let probeStarted;
  const startedPromise = new Promise((r) => { probeStarted = r; });
  const slowOldFetch = async () => {
    probeStarted();
    await new Promise((r) => { releaseOldProbe = r; });
    return { ok: true, status: 200, async text() { return 'stale-eastus-token'; } };
  };

  const inFlightTest = testCapabilityKey(store, {
    keyId: 'azure_speech',
    env,
    fetchImpl: slowOldFetch,
    now: tOldTest,
  });
  await startedPromise;

  // 3) Concurrent PUT replaces azure_speech with a brand-new key in westus2
  const newerPut = await upsertCapabilityKey(store, {
    keyId: 'azure_speech',
    fields: { key: 'new-azure-key-2222', region: 'westus2' },
    updatedBy: 'owner',
    env,
    fetchImpl: makeAzureStsOkFetch(),
    now: t2,
  });
  assert.equal(newerPut.ok, true);

  // 4) Release slow validation for the old eastus key -> must abort with 409 CONFLICT
  releaseOldProbe();
  const staleTestRes = await inFlightTest;
  assert.equal(staleTestRes.ok, false);
  assert.equal(staleTestRes.status, 409);
  assert.equal(staleTestRes.code, 'CONFLICT');

  // 5) Verify the newer westus2 entry & its verified metadata were NOT overwritten
  const overlay = await resolveSpeechEnvWithVault(store, env);
  assert.equal(overlay.HUB_AZURE_SPEECH_KEY, 'new-azure-key-2222');
  assert.equal(overlay.HUB_AZURE_SPEECH_REGION, 'westus2');
  assert.equal(overlay.__speechVaultMeta.azure.verified.checks.sts.region, 'westus2');
  assert.equal(overlay.__speechVaultMeta.azure.verified.checkedAt, new Date(t2).toISOString());

  // 6) Concurrent DELETE while testCapabilityKey is in-flight also returns 409 CONFLICT without resurrecting key
  let releaseDelProbe;
  let delProbeStarted;
  const delStarted = new Promise((r) => { delProbeStarted = r; });
  const inFlightDelTest = testCapabilityKey(store, {
    keyId: 'azure_speech',
    env,
    fetchImpl: async () => {
      delProbeStarted();
      await new Promise((r) => { releaseDelProbe = r; });
      return { ok: true, status: 200, async text() { return 'token'; } };
    },
    now: t2 + 1000,
  });
  await delStarted;
  await deleteCapabilityKey(store, { keyId: 'azure_speech', env });
  releaseDelProbe();
  const delConflict = await inFlightDelTest;
  assert.equal(delConflict.ok, false);
  assert.equal(delConflict.status, 409);
  assert.equal(delConflict.code, 'CONFLICT');
  assert.equal((await resolveSpeechEnvWithVault(store, env)).HUB_AZURE_SPEECH_KEY, undefined);
});

test('POST /api/capabilities/keys/{keyId}/test: validates unsaved fields without saving, re-tests saved key updating verified via CAS, and preserves saved key on 422', async () => {
  const env = makeEnv();
  const store = new MemoryStore();

  // 1) Testing unsaved key without fields -> 404 KEY_NOT_FOUND
  const missing = await handleTestCapabilityKey(
    makeReq({ memberId: 'owner', params: { keyId: 'azure_speech' }, rawText: '', env }),
    { store, env, fetchImpl: makeAzureStsOkFetch() },
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.jsonBody.code, 'KEY_NOT_FOUND');

  // 2) Testing with fields -> validates WITHOUT saving
  const dryTest = await handleTestCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'azure_speech' },
      body: { fields: { key: 'temp-azure-key-0001', region: 'japaneast' } },
      env,
    }),
    { store, env, fetchImpl: makeAzureStsOkFetch(), now: Date.parse('2026-12-28T09:00:00.000Z') },
  );
  assert.equal(dryTest.status, 200);
  assert.equal(dryTest.jsonBody.saved, false);
  assert.equal(dryTest.jsonBody.verified.ok, true);
  assert.equal((await resolveSpeechEnvWithVault(store, env)).HUB_AZURE_SPEECH_KEY, undefined);

  // 3) Save valid key, then re-test with empty body -> updates verified timestamp via CAS
  await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'azure_speech' },
      body: { fields: { key: 'saved-azure-key-0002', region: 'eastus' } },
      env,
    }),
    { store, env, fetchImpl: makeAzureStsOkFetch(), now: Date.parse('2026-12-28T09:05:00.000Z') },
  );

  const retestOk = await handleTestCapabilityKey(
    makeReq({ memberId: 'owner', params: { keyId: 'azure_speech' }, rawText: '', env }),
    { store, env, fetchImpl: makeAzureStsOkFetch(), now: Date.parse('2026-12-28T09:30:00.000Z') },
  );
  assert.equal(retestOk.status, 200);
  assert.equal(retestOk.jsonBody.saved, true);
  assert.equal(retestOk.jsonBody.verified.checkedAt, '2026-12-28T09:30:00.000Z');

  // 4) Re-test saved key when upstream returns 401 -> 422 with checks, WITHOUT deleting saved key
  const retestFail = await handleTestCapabilityKey(
    makeReq({ memberId: 'owner', params: { keyId: 'azure_speech' }, rawText: '', env }),
    { store, env, fetchImpl: async () => ({ ok: false, status: 401, async text() { return 'revoked'; } }) },
  );
  assert.equal(retestFail.status, 422);
  assert.equal(retestFail.jsonBody.code, 'CREDENTIAL_VALIDATION_FAILED');
  assert.equal(retestFail.jsonBody.checks.sts.status, 401);
  assert.equal((await resolveSpeechEnvWithVault(store, env)).HUB_AZURE_SPEECH_KEY, 'saved-azure-key-0002');
});

test('speech hot-read: vault azure_speech & volcengine_speech immediately activate speech endpoints without process env', async () => {
  const env = makeEnv();
  const store = new MemoryStore();

  const before = await handleGetSpeechCapabilities(makeReq({ memberId: 'owner', env }), { store, env });
  assert.equal(before.status, 200);
  assert.equal(before.jsonBody.providers.azure.configured, false);
  assert.equal(before.jsonBody.providers.volcengine.configured, false);

  await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'azure_speech' },
      body: {
        fields: {
          key: 'vault-azure-speech-secret-key',
          region: 'japaneast',
          defaultVoice: 'zh-CN-XiaoxiaoNeural',
          defaultLanguage: 'zh-CN',
        },
      },
      env,
    }),
    { store, env, fetchImpl: makeAzureStsOkFetch() },
  );
  await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'volcengine_speech' },
      body: {
        fields: {
          apiKey: 'volc-vault-api-key-9999',
          defaultVoice: 'zh_female_cancan_mars_bigtts',
        },
      },
      env,
    }),
    {
      store,
      env,
      fetchImpl: makeVolcTtsOkFetch(),
      wsProbeImpl: async ({ model }) => ({ ok: true, code: 'OK', status: 101, model, message: 'ok' }),
    },
  );

  const after = await handleGetSpeechCapabilities(makeReq({ memberId: 'owner', env }), { store, env });
  assert.equal(after.status, 200);
  assert.equal(after.jsonBody.providers.azure.configured, true);
  assert.equal(after.jsonBody.providers.azure.region, 'japaneast');
  assert.equal(after.jsonBody.providers.volcengine.configured, true);

  let capturedUrl = '';
  let capturedKey = '';
  const fakeAudio = Buffer.from('ID3-fake-mp3-bytes');
  const fetchImpl = async (url, init) => {
    capturedUrl = String(url);
    capturedKey = init?.headers?.['Ocp-Apim-Subscription-Key'] || '';
    return {
      ok: true,
      status: 200,
      async arrayBuffer() {
        return fakeAudio.buffer.slice(fakeAudio.byteOffset, fakeAudio.byteOffset + fakeAudio.byteLength);
      },
    };
  };

  const ttsRes = await handlePostSpeechTts(
    makeReq({
      memberId: 'owner',
      url: 'http://localhost/api/speech/tts',
      body: { text: '你好世界', provider: 'azure' },
      env,
    }),
    { store, env, fetchImpl },
  );
  assert.equal(ttsRes.status, 200);
  assert.equal(ttsRes.headers['X-Speech-Provider'], 'azure');
  assert.ok(capturedUrl.startsWith('https://japaneast.tts.speech.microsoft.com/'));
  assert.equal(capturedKey, 'vault-azure-speech-secret-key');
  assert.deepEqual(Buffer.from(ttsRes.body), fakeAudio);
});

test('Azure Speech Device Code Flow: owner-only, single-resource auto-import with STS verify, multi-resource select, and token discard', async () => {
  resetAzureSpeechFlowsForTest();
  const env = makeEnv();
  const store = new MemoryStore();

  const kidRes = await handleAzureSpeechDeviceCode(makeReq({ memberId: 'kid', env }), { env });
  assert.equal(kidRes.status, 403);

  const subId = '11111111-2222-3333-4444-555555555555';
  const resId1 = `/subscriptions/${subId}/resourceGroups/rg-speech/providers/Microsoft.CognitiveServices/accounts/my-speech-1`;
  let pollAttempt = 0;
  let stsVerifiedCount = 0;
  const singleFetch = async (url) => {
    const u = String(url);
    if (u.includes('/oauth2/v2.0/devicecode')) {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({ device_code: 'dc_1', user_code: 'ABCD-EFGH', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 5 }),
      };
    }
    if (u.includes('/oauth2/v2.0/token')) {
      pollAttempt += 1;
      if (pollAttempt === 1) return { ok: false, status: 400, text: async () => JSON.stringify({ error: 'authorization_pending' }) };
      return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'arm-temp-token-1' }) };
    }
    if (u.includes('/subscriptions?')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ value: [{ subscriptionId: subId, displayName: 'Dev Sub', state: 'Enabled' }] }) };
    }
    if (u.includes('/providers/Microsoft.CognitiveServices/accounts?')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ value: [{ id: resId1, name: 'my-speech-1', kind: 'SpeechServices', location: 'eastasia' }] }) };
    }
    if (u.includes('/listKeys?')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ key1: 'imported-azure-speech-key-9999' }) };
    }
    if (u.includes('eastasia.api.cognitive.microsoft.com/sts/v1.0/issueToken')) {
      stsVerifiedCount += 1;
      return { ok: true, status: 200, text: async () => 'imported-sts-jwt' };
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const dcRes = await handleAzureSpeechDeviceCode(makeReq({ memberId: 'owner', env }), { env, fetchImpl: singleFetch });
  assert.equal(dcRes.status, 200);
  assert.equal(dcRes.jsonBody.userCode, 'ABCD-EFGH');
  assert.equal(dcRes.jsonBody.verificationUri, 'https://microsoft.com/devicelogin');
  assert.equal('device_code' in dcRes.jsonBody, false);

  const p1 = await handleAzureSpeechPoll(makeReq({ memberId: 'owner', body: { flowId: dcRes.jsonBody.flowId }, env }), { store, env, fetchImpl: singleFetch });
  assert.equal(p1.status, 200);
  assert.equal(p1.jsonBody.status, 'pending');

  const p2 = await handleAzureSpeechPoll(makeReq({ memberId: 'owner', body: { flowId: dcRes.jsonBody.flowId }, env }), { store, env, fetchImpl: singleFetch });
  assert.equal(p2.status, 200);
  assert.equal(p2.jsonBody.status, 'imported');
  assert.equal(p2.jsonBody.resource.name, 'my-speech-1');
  assert.equal(p2.jsonBody.resource.location, 'eastasia');
  assert.equal(stsVerifiedCount, 1);
  assert.equal(p2.jsonBody.verified.ok, true);
  assert.ok(!JSON.stringify(p2.jsonBody).includes('imported-azure-speech-key-9999'));
  assert.ok(!JSON.stringify(p2.jsonBody).includes('arm-temp-token-1'));

  const listAfter = await handleListCapabilityKeys(makeReq({ memberId: 'owner', env }), { store, env });
  const azEntry = listAfter.jsonBody.keys.find((k) => k.keyId === 'azure_speech');
  assert.equal(azEntry.configured, true);
  assert.equal(azEntry.source, 'vault');
  assert.equal(azEntry.fields.region, 'eastasia');
  assert.equal(azEntry.fields.key, 'imp****9999');
  assert.equal(azEntry.verified.ok, true);

  const pExpired = await handleAzureSpeechPoll(
    makeReq({ memberId: 'owner', body: { flowId: dcRes.jsonBody.flowId }, env }),
    { store, env, fetchImpl: singleFetch, now: Date.now() + 20 * 60 * 1000 },
  );
  assert.equal(pExpired.status, 410);
  const pTampered = await handleAzureSpeechPoll(
    makeReq({ memberId: 'owner', body: { flowId: `${dcRes.jsonBody.flowId}x` }, env }),
    { store, env, fetchImpl: singleFetch },
  );
  assert.equal(pTampered.status, 400);

  const netErr = await handleAzureSpeechDeviceCode(
    makeReq({ memberId: 'owner', env }),
    { env, fetchImpl: async () => { throw new Error('ETIMEDOUT'); } },
  );
  assert.equal(netErr.status, 502);
  assert.equal(netErr.jsonBody.ok, false);

  // 2) Multi-resource select & import flow
  const resId2 = `/subscriptions/${subId}/resourceGroups/rg-speech/providers/Microsoft.CognitiveServices/accounts/my-speech-2`;
  const multiFetch = async (url) => {
    const u = String(url);
    if (u.includes('/oauth2/v2.0/devicecode')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ device_code: 'dc_2', user_code: 'WXYZ-1234', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 5 }) };
    }
    if (u.includes('/oauth2/v2.0/token')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'arm-temp-token-2' }) };
    }
    if (u.includes('/subscriptions?')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ value: [{ subscriptionId: subId, displayName: 'Dev Sub', state: 'Enabled' }] }) };
    }
    if (u.includes('/providers/Microsoft.CognitiveServices/accounts?')) {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          value: [
            { id: resId1, name: 'my-speech-1', kind: 'SpeechServices', location: 'eastasia' },
            { id: resId2, name: 'my-speech-2', kind: 'SpeechServices', location: 'westus2' },
          ],
        }),
      };
    }
    if (u.includes(`${resId2}/listKeys?`)) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ key1: 'second-speech-secret-7777' }) };
    }
    if (u.includes('westus2.api.cognitive.microsoft.com/sts/v1.0/issueToken')) {
      return { ok: true, status: 200, text: async () => 'westus2-sts-jwt' };
    }
    throw new Error(`Unexpected URL: ${u}`);
  };
  const dc2 = await handleAzureSpeechDeviceCode(makeReq({ memberId: 'owner', env }), { env, fetchImpl: multiFetch });
  const pm = await handleAzureSpeechPoll(makeReq({ memberId: 'owner', body: { flowId: dc2.jsonBody.flowId }, env }), { store, env, fetchImpl: multiFetch });
  assert.equal(pm.status, 200);
  assert.equal(pm.jsonBody.status, 'select_resource');
  assert.equal(pm.jsonBody.resources.length, 2);

  const badImport = await handleAzureSpeechImport(makeReq({ memberId: 'owner', body: { flowId: pm.jsonBody.flowId, resourceId: '/subscriptions/evil' }, env }), { store, env, fetchImpl: multiFetch });
  assert.equal(badImport.status, 400);

  const okImport = await handleAzureSpeechImport(makeReq({ memberId: 'owner', body: { flowId: pm.jsonBody.flowId, resourceId: resId2 }, env }), { store, env, fetchImpl: multiFetch });
  assert.equal(okImport.status, 200);
  assert.equal(okImport.jsonBody.status, 'imported');
  assert.equal(okImport.jsonBody.resource.location, 'westus2');
});

test('Azure Speech device-code flow trusts https://login.microsoft.com/device and rejects untrusted/tampered URIs (Issue #1152)', async () => {
  resetAzureSpeechFlowsForTest();
  const env = makeEnv();
  const makeDeviceCodeFetch = (verificationUri) => async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      device_code: 'dc_uri_test',
      user_code: 'EFGH-5678',
      verification_uri: verificationUri,
      expires_in: 900,
      interval: 5,
    }),
  });

  for (const goodUri of [
    'https://login.microsoft.com/device',
    'https://microsoft.com/devicelogin',
    'https://www.microsoft.com/devicelogin',
    'https://aka.ms/devicelogin',
    'https://login.microsoftonline.com/common/oauth2/deviceauth',
  ]) {
    const res = await handleAzureSpeechDeviceCode(
      makeReq({ memberId: 'owner', env }),
      { env, fetchImpl: makeDeviceCodeFetch(goodUri) },
    );
    assert.equal(res.status, 200, `expected 200 for trusted URI: ${goodUri}`);
    assert.equal(res.jsonBody.ok, true);
    assert.equal(res.jsonBody.verificationUri, goodUri);
  }

  for (const badUri of [
    'https://login.microsoft.com/evil',
    'https://login.microsoft.com/device?code=SECRET',
    'https://login.microsoft.com/device#frag',
    'http://login.microsoft.com/device',
    'https://login.microsoft.com:8443/device',
    'https://user:pass@login.microsoft.com/device',
    'https://login.microsoft.com.evil.test/device',
    'https://microsoft.com/evil',
    'https://login.microsoftonline.com/evil',
  ]) {
    const res = await handleAzureSpeechDeviceCode(
      makeReq({ memberId: 'owner', env }),
      { env, fetchImpl: makeDeviceCodeFetch(badUri) },
    );
    assert.equal(res.status, 502, `expected 502 for untrusted URI: ${badUri}`);
    assert.equal(res.jsonBody.ok, false);
    assert.equal(res.jsonBody.code, 'UNTRUSTED_VERIFICATION_URI');
  }
});

test('volcengine_billing vault validation rejects invalid credentials and persists verified keys', async () => {
  const store = new MemoryStore();
  const env = makeEnv();
  const missing = await upsertCapabilityKey(store, {
    keyId: 'volcengine_billing',
    fields: { accessKeyId: 'AKLT_ONLY' },
    env,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 400);

  const rejected = await upsertCapabilityKey(store, {
    keyId: 'volcengine_billing',
    fields: { accessKeyId: 'AKLT_BAD', secretAccessKey: 'SK_BAD' },
    env,
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      async json() { return { ResponseMetadata: { Error: { Code: 'AccessDenied', Message: 'No billing access' } } }; },
    }),
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, 422);
  assert.equal(rejected.checks?.billingApi?.ok, false);
});

test('Slice 1: Vault 30s TTL read cache avoids redundant store hits, invalidates immediately on writes/expiry, and listCapabilityKeys exposes SSOT catalog', async () => {
  const { DEFAULT_VAULT_CACHE_TTL_MS, invalidateVaultCache, resolveCapabilityKeyFields } = require('../src/lib/capabilityVault');
  const { SPEECH_VOICE_CATALOG, VOLCENGINE_REALTIME_MODELS } = require('../src/lib/capabilityRegistry');
  assert.equal(DEFAULT_VAULT_CACHE_TTL_MS, 30_000);

  const env = makeEnv();
  const store = new MemoryStore();
  let getCalls = 0;
  const origGet = store.getCapabilityVault.bind(store);
  store.getCapabilityVault = async (...args) => {
    getCalls += 1;
    return origGet(...args);
  };

  // Seed azure_speech via upsert
  await upsertCapabilityKey(store, {
    keyId: 'azure_speech',
    fields: { key: 'cached-azure-key-1111', region: 'eastus' },
    updatedBy: 'owner',
    env,
    fetchImpl: makeAzureStsOkFetch(),
  });
  getCalls = 0;

  const t0 = 1_700_000_000_000;
  const first = await resolveSpeechEnvWithVault(store, env, { now: t0 });
  assert.equal(first.HUB_AZURE_SPEECH_KEY, 'cached-azure-key-1111');
  assert.equal(getCalls, 1);

  // Within 30s TTL -> zero additional store reads across both resolveSpeechEnvWithVault and resolveCapabilityKeyFields
  const second = await resolveSpeechEnvWithVault(store, env, { now: t0 + 15_000 });
  assert.equal(second.HUB_AZURE_SPEECH_KEY, 'cached-azure-key-1111');
  const fields = await resolveCapabilityKeyFields(store, 'azure_speech', env, { now: t0 + 29_999 });
  assert.equal(fields.key, 'cached-azure-key-1111');
  assert.equal(getCalls, 1);

  // After 30s TTL -> refreshes from store
  const expired = await resolveSpeechEnvWithVault(store, env, { now: t0 + 30_000 });
  assert.equal(expired.HUB_AZURE_SPEECH_KEY, 'cached-azure-key-1111');
  assert.equal(getCalls, 2);

  // Write invalidates cache immediately even at the same timestamp
  await upsertCapabilityKey(store, {
    keyId: 'azure_speech',
    fields: { key: 'updated-azure-key-2222', region: 'westus2' },
    updatedBy: 'owner',
    env,
    fetchImpl: makeAzureStsOkFetch(),
  });
  getCalls = 0;
  const afterWrite = await resolveSpeechEnvWithVault(store, env, { now: t0 + 30_001 });
  assert.equal(afterWrite.HUB_AZURE_SPEECH_KEY, 'updated-azure-key-2222');
  assert.equal(afterWrite.HUB_AZURE_SPEECH_REGION, 'westus2');
  assert.equal(getCalls, 1);

  // Direct store.saveCapabilityVault mutation also invalidates via _capabilityVaultVersion
  const snap = await origGet();
  await store.saveCapabilityVault(snap.etag, { keys: {} });
  const afterDirectMutate = await resolveSpeechEnvWithVault(store, env, { now: t0 + 30_002 });
  assert.equal(afterDirectMutate.HUB_AZURE_SPEECH_KEY, undefined);
  assert.equal(getCalls, 2);

  // Explicit invalidateVaultCache works cleanly
  invalidateVaultCache(store);
  await resolveSpeechEnvWithVault(store, env, { now: t0 + 30_003 });
  assert.equal(getCalls, 3);

  // Errors are never cached
  const flakyStore = {
    calls: 0,
    async getCapabilityVault() {
      this.calls += 1;
      if (this.calls === 1) throw new Error('transient table timeout');
      return { etag: '1', value: { keys: {} } };
    },
  };
  const errOverlay = await resolveSpeechEnvWithVault(flakyStore, env, { now: t0 });
  assert.equal(errOverlay.__speechVaultError?.code, 'VAULT_READ_FAILED');
  const recovered = await resolveSpeechEnvWithVault(flakyStore, env, { now: t0 + 100 });
  assert.equal(recovered.__speechVaultError, undefined);
  assert.equal(flakyStore.calls, 2);

  // Concurrent delete/write during an in-flight read must NEVER poison the 30s TTL cache with revoked keys
  const raceStore = new MemoryStore();
  await upsertCapabilityKey(raceStore, {
    keyId: 'azure_speech',
    fields: { key: 'old-revoked-key', region: 'eastus' },
    updatedBy: 'owner',
    env,
    fetchImpl: makeAzureStsOkFetch(),
  });
  const origRaceGet = raceStore.getCapabilityVault.bind(raceStore);
  let releaseFirstRead;
  let firstReadPaused;
  const firstReadStarted = new Promise((r) => { firstReadPaused = r; });
  let pauseOnce = true;
  raceStore.getCapabilityVault = async () => {
    const snap = await origRaceGet();
    if (pauseOnce) {
      pauseOnce = false;
      firstReadPaused();
      await new Promise((r) => { releaseFirstRead = r; });
    }
    return snap;
  };
  const inFlightRead = resolveSpeechEnvWithVault(raceStore, env, { now: t0 });
  await firstReadStarted;
  const delRes = await deleteCapabilityKey(raceStore, { keyId: 'azure_speech', env });
  assert.equal(delRes.deleted, true);
  releaseFirstRead();
  await inFlightRead;
  const afterRaceRead = await resolveSpeechEnvWithVault(raceStore, env, { now: t0 + 5_000 });
  assert.equal(afterRaceRead.HUB_AZURE_SPEECH_KEY, undefined, 'revoked key from superseded in-flight read must not poison cache');

  // listCapabilityKeys exposes canonical SSOT catalog for Vault UI dropdowns
  const listed = await handleListCapabilityKeys(makeReq({ memberId: 'owner', env }), { store, env });
  assert.equal(listed.status, 200);
  assert.deepEqual(
    listed.jsonBody.catalog.speech.volcengine.voices.map((v) => v.id),
    SPEECH_VOICE_CATALOG.volcengine.map((v) => v.id),
  );
  assert.deepEqual(
    listed.jsonBody.catalog.speech.volcengine.realtimeModels.map((m) => m.id),
    ['seed-asr-realtime-2.5-261225'],
  );
  assert.equal(listed.jsonBody.catalog.speech.volcengine.defaultRealtimeModel, 'seed-asr-realtime-2.5-261225');
  assert.deepEqual(
    listed.jsonBody.catalog.speech.volcengine.realtimeModels.map((m) => m.id),
    VOLCENGINE_REALTIME_MODELS.map((m) => m.id),
  );
  assert.ok(listed.jsonBody.catalog.capabilities['speech.tts']);

  // Legacy stored seed-asr-realtime-2.0 transparently upgrades to seed-asr-realtime-2.5-261225 across list, resolveSpeechEnvWithVault, and speechBroker (#1227)
  const legacyStore = new MemoryStore();
  const secret = env.HUB_VAULT_KEY || env.HUB_SESSION_SECRET;
  await legacyStore.saveCapabilityVault(undefined, {
    keys: {
      volcengine_speech: {
        keyId: 'volcengine_speech',
        encrypted: encryptFields({ apiKey: 'volc-legacy-20-key', realtimeModel: 'seed-asr-realtime-2.0' }, secret),
        updatedAt: '2026-12-28T10:00:00.000Z',
        updatedBy: 'owner',
      },
    },
  });
  const legacyListed = await handleListCapabilityKeys(makeReq({ memberId: 'owner', env }), { store: legacyStore, env });
  const legacyVc = legacyListed.jsonBody.keys.find((k) => k.keyId === 'volcengine_speech');
  assert.equal(legacyVc.fields.realtimeModel, 'seed-asr-realtime-2.5-261225');
  const legacyEnv = await resolveSpeechEnvWithVault(legacyStore, env);
  assert.equal(legacyEnv.HUB_VOLCENGINE_ASR_REALTIME_MODEL, 'seed-asr-realtime-2.5-261225');
  const { resolveSpeechConfig } = require('../src/lib/speechBroker');
  assert.equal(resolveSpeechConfig({ HUB_VOLCENGINE_ASR_API_KEY: 'k', HUB_VOLCENGINE_ASR_REALTIME_MODEL: 'seed-asr-realtime-2.0' }).volcengine.realtimeModel, 'seed-asr-realtime-2.5-261225');
});
