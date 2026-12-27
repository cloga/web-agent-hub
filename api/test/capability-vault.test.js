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

const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { MemoryStore } = require('../src/lib/store');
const {
  encryptFields,
  decryptFields,
  maskSecret,
  sanitizeAllowedHosts,
  upsertCapabilityKey,
} = require('../src/lib/capabilityVault');
const {
  handleListCapabilityKeys,
  handlePutCapabilityKey,
  handleDeleteCapabilityKey,
  handleFetchCapabilityKey,
  handleAzureSpeechDeviceCode,
  handleAzureSpeechPoll,
  handleAzureSpeechImport,
} = require('../src/functions/capabilityVault');
const { resetAzureSpeechFlowsForTest } = require('../src/lib/azureSpeechImport');
const {
  handleGetSpeechCapabilities,
  handlePostSpeechTts,
} = require('../src/functions/speech');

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
    return {
      url,
      params,
      headers,
      async json() {
        if (body instanceof Error) throw body;
        return body;
      },
    };
  } finally {
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
  }
}

test('registers all four capability vault HTTP routes', () => {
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
    'POST capabilities/keys/{keyId}/fetch',
    'PUT capabilities/keys/{keyId}',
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

  // Tampered auth tag or wrong secret returns null
  assert.equal(decryptFields({ ...envelope, tag: Buffer.alloc(16, 1).toString('base64') }, secret), null);
  assert.equal(decryptFields(envelope, 'different-secret-material-value'), null);

  // Masking rules
  assert.equal(maskSecret(''), '');
  assert.equal(maskSecret('123456'), '****');
  assert.equal(maskSecret('sk-1234567890'), 'sk-****7890');
  assert.deepEqual(sanitizeAllowedHosts(['host-a', '*', 'host-a', 'bad host!']), ['host-a', '*']);

  // Raw store record contains zero plaintext secret
  const store = new MemoryStore();
  const saved = await upsertCapabilityKey(store, {
    keyId: 'deepseek',
    fields: plaintext,
    allowWorkerFetch: true,
    allowedHosts: ['host-alpha'],
    updatedBy: 'owner',
    env,
  });
  assert.equal(saved.ok, true);
  const rawRecord = await store.getCapabilityVault();
  const rawJson = JSON.stringify(rawRecord);
  assert.ok(!rawJson.includes('sk-super-secret-1234567890'), 'raw store must not contain plaintext secret');

  // Fail closed when secret material is missing
  const noSecretRes = await upsertCapabilityKey(store, {
    keyId: 'deepseek',
    fields: plaintext,
    env: {},
  });
  assert.equal(noSecretRes.ok, false);
  assert.equal(noSecretRes.status, 503);
  assert.equal(noSecretRes.code, 'VAULT_SECRET_MISSING');
});

test('RBAC: GET/PUT/DELETE require Owner role (401 unauthenticated, 403 non-owner)', async () => {
  const env = makeEnv();
  const store = new MemoryStore();

  // Unauthenticated -> 401
  assert.equal((await handleListCapabilityKeys(makeReq({ env }), { store, env })).status, 401);
  assert.equal((await handlePutCapabilityKey(makeReq({ params: { keyId: 'deepseek' }, body: { fields: {} }, env }), { store, env })).status, 401);
  assert.equal((await handleDeleteCapabilityKey(makeReq({ params: { keyId: 'deepseek' }, env }), { store, env })).status, 401);

  // Non-owner (kid) -> 403
  assert.equal((await handleListCapabilityKeys(makeReq({ memberId: 'kid', env }), { store, env })).status, 403);
  assert.equal((await handlePutCapabilityKey(makeReq({ memberId: 'kid', params: { keyId: 'deepseek' }, body: { fields: {} }, env }), { store, env })).status, 403);
  assert.equal((await handleDeleteCapabilityKey(makeReq({ memberId: 'kid', params: { keyId: 'deepseek' }, env }), { store, env })).status, 403);

  // Owner -> 200 with all built-in templates present
  const listRes = await handleListCapabilityKeys(makeReq({ memberId: 'owner', env }), { store, env });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.headers['Cache-Control'], 'no-store');
  assert.equal(listRes.jsonBody.vaultReady, true);
  const ids = listRes.jsonBody.keys.map((k) => k.keyId);
  assert.deepEqual(ids, ['azure_speech', 'volcengine_speech', 'deepseek']);
  assert.ok(listRes.jsonBody.keys.every((k) => k.builtIn === true && k.configured === false));
});

test('write-only masking: GET & PUT mask secrets and preserve existing secret on partial update', async () => {
  const env = makeEnv();
  const store = new MemoryStore();
  const realKey = 'az-secret-key-987654321';

  const put1 = await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'azure_speech' },
      body: {
        fields: { key: realKey, region: 'eastus', defaultVoice: 'zh-CN-XiaoxiaoNeural' },
        allowWorkerFetch: false,
        allowedHosts: [],
      },
      env,
    }),
    { store, env },
  );
  assert.equal(put1.status, 200);
  assert.equal(put1.jsonBody.key.fields.key, 'az-****4321');
  assert.equal(put1.jsonBody.key.fields.region, 'eastus');
  assert.ok(!JSON.stringify(put1.jsonBody).includes(realKey));

  // Update region and allowedHosts without re-entering secret (blank key)
  const put2 = await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'azure_speech' },
      body: {
        fields: { key: '', region: 'westus2' },
        allowWorkerFetch: true,
        allowedHosts: ['host-alpha'],
      },
      env,
    }),
    { store, env },
  );
  assert.equal(put2.status, 200);
  assert.equal(put2.jsonBody.key.fields.key, 'az-****4321');
  assert.equal(put2.jsonBody.key.fields.region, 'westus2');
  assert.equal(put2.jsonBody.key.fields.defaultVoice, 'zh-CN-XiaoxiaoNeural');
  assert.deepEqual(put2.jsonBody.key.allowedHosts, ['host-alpha']);

  // Verify via GET list that secret is still masked and custom keys also work
  await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'my_custom_api' },
      body: { fields: { apiKey: 'cust-secret-abcd', baseUrl: 'https://example.com', note: 'test' } },
      env,
    }),
    { store, env },
  );
  const listRes = await handleListCapabilityKeys(makeReq({ memberId: 'owner', env }), { store, env });
  const serialized = JSON.stringify(listRes.jsonBody);
  assert.ok(!serialized.includes(realKey));
  assert.ok(!serialized.includes('cust-secret-abcd'));
  const custom = listRes.jsonBody.keys.find((k) => k.keyId === 'my_custom_api');
  assert.equal(custom.builtIn, false);
  assert.equal(custom.fields.apiKey, 'cus****abcd');

  // Delete custom key
  const delRes = await handleDeleteCapabilityKey(
    makeReq({ memberId: 'owner', params: { keyId: 'my_custom_api' }, env }),
    { store, env },
  );
  assert.equal(delRes.status, 200);
  assert.equal(delRes.jsonBody.deleted, true);
  const afterDel = await handleListCapabilityKeys(makeReq({ memberId: 'owner', env }), { store, env });
  assert.equal(afterDel.jsonBody.keys.find((k) => k.keyId === 'my_custom_api'), undefined);
});

test('worker fetch: enforces host token, allowWorkerFetch, and allowedHosts allowlist', async () => {
  const env = makeEnv();
  const store = new MemoryStore();

  // 401 without host token
  const noAuth = await handleFetchCapabilityKey(
    makeReq({ params: { keyId: 'deepseek' }, env }),
    { store, env },
  );
  assert.equal(noAuth.status, 401);

  // 404 when key not configured
  const missing = await handleFetchCapabilityKey(
    makeReq({ params: { keyId: 'deepseek' }, hostToken: 'alpha-host-token', env }),
    { store, env },
  );
  assert.equal(missing.status, 404);

  // Save with allowWorkerFetch: false -> 403
  await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'deepseek' },
      body: {
        fields: { apiKey: 'sk-deepseek-live-9999', baseUrl: 'https://api.deepseek.com' },
        allowWorkerFetch: false,
        allowedHosts: ['host-alpha'],
      },
      env,
    }),
    { store, env },
  );
  const disabled = await handleFetchCapabilityKey(
    makeReq({ params: { keyId: 'deepseek' }, hostToken: 'alpha-host-token', env }),
    { store, env },
  );
  assert.equal(disabled.status, 403);

  // Enable allowWorkerFetch for host-alpha only
  await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'deepseek' },
      body: { allowWorkerFetch: true, allowedHosts: ['host-alpha'] },
      env,
    }),
    { store, env },
  );

  // Unauthorized host-beta -> 403
  const forbiddenHost = await handleFetchCapabilityKey(
    makeReq({ params: { keyId: 'deepseek' }, hostToken: 'beta-host-token', env }),
    { store, env },
  );
  assert.equal(forbiddenHost.status, 403);

  // Authorized host-alpha -> 200 with decrypted plaintext fields
  const allowedHost = await handleFetchCapabilityKey(
    makeReq({ params: { keyId: 'deepseek' }, hostToken: 'alpha-host-token', env }),
    { store, env },
  );
  assert.equal(allowedHost.status, 200);
  assert.equal(allowedHost.jsonBody.ok, true);
  assert.equal(allowedHost.jsonBody.fields.apiKey, 'sk-deepseek-live-9999');
  assert.equal(allowedHost.jsonBody.fields.baseUrl, 'https://api.deepseek.com');
});

test('speech hot-read: vault azure_speech & volcengine_speech immediately activate speech endpoints without process env', async () => {
  const env = makeEnv(); // No HUB_AZURE_SPEECH_* or HUB_VOLCENGINE_SPEECH_* env vars
  const store = new MemoryStore();

  // Initially unconfigured
  const before = await handleGetSpeechCapabilities(makeReq({ memberId: 'owner', env }), { store, env });
  assert.equal(before.status, 200);
  assert.equal(before.jsonBody.providers.azure.configured, false);
  assert.equal(before.jsonBody.providers.volcengine.configured, false);

  // Save both providers into vault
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
    { store, env },
  );
  await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'volcengine_speech' },
      body: {
        fields: {
          appId: 'volc-vault-app-id',
          token: 'volc-vault-secret-token',
          cluster: 'volcano_tts',
        },
      },
      env,
    }),
    { store, env },
  );

  // Capabilities immediately reflect both providers
  const after = await handleGetSpeechCapabilities(makeReq({ memberId: 'owner', env }), { store, env });
  assert.equal(after.status, 200);
  assert.equal(after.jsonBody.providers.azure.configured, true);
  assert.equal(after.jsonBody.providers.azure.region, 'japaneast');
  assert.equal(after.jsonBody.providers.volcengine.configured, true);

  // POST /api/speech/tts immediately uses the vault Azure key & region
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

test('Azure Speech Device Code Flow: owner-only, single-resource auto-import, multi-resource select, and token discard', async () => {
  resetAzureSpeechFlowsForTest();
  const env = makeEnv();
  const store = new MemoryStore();

  // Non-owner blocked with 403
  const kidRes = await handleAzureSpeechDeviceCode(makeReq({ memberId: 'kid', env }), { env });
  assert.equal(kidRes.status, 403);

  // 1) Single-resource auto-import flow
  const subId = '11111111-2222-3333-4444-555555555555';
  const resId1 = `/subscriptions/${subId}/resourceGroups/rg-speech/providers/Microsoft.CognitiveServices/accounts/my-speech-1`;
  let pollAttempt = 0;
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
  assert.ok(!JSON.stringify(p2.jsonBody).includes('imported-azure-speech-key-9999'));
  assert.ok(!JSON.stringify(p2.jsonBody).includes('arm-temp-token-1'));

  // Key is encrypted in Vault and masked on list; expired/tampered flow tokens are rejected
  const listAfter = await handleListCapabilityKeys(makeReq({ memberId: 'owner', env }), { store, env });
  const azEntry = listAfter.jsonBody.keys.find((k) => k.keyId === 'azure_speech');
  assert.equal(azEntry.configured, true);
  assert.equal(azEntry.fields.region, 'eastasia');
  assert.equal(azEntry.fields.key, 'imp****9999');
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

  // Upstream network failure returns structured 502 (never throws uncaught 500)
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
    throw new Error(`Unexpected URL: ${u}`);
  };
  const dc2 = await handleAzureSpeechDeviceCode(makeReq({ memberId: 'owner', env }), { env, fetchImpl: multiFetch });
  const pm = await handleAzureSpeechPoll(makeReq({ memberId: 'owner', body: { flowId: dc2.jsonBody.flowId }, env }), { store, env, fetchImpl: multiFetch });
  assert.equal(pm.status, 200);
  assert.equal(pm.jsonBody.status, 'select_resource');
  assert.equal(pm.jsonBody.resources.length, 2);

  // Reject arbitrary ARM resourceId not in discovered list
  const badImport = await handleAzureSpeechImport(makeReq({ memberId: 'owner', body: { flowId: pm.jsonBody.flowId, resourceId: '/subscriptions/evil' }, env }), { store, env, fetchImpl: multiFetch });
  assert.equal(badImport.status, 400);

  const okImport = await handleAzureSpeechImport(makeReq({ memberId: 'owner', body: { flowId: pm.jsonBody.flowId, resourceId: resId2 }, env }), { store, env, fetchImpl: multiFetch });
  assert.equal(okImport.status, 200);
  assert.equal(okImport.jsonBody.status, 'imported');
  assert.equal(okImport.jsonBody.resource.location, 'westus2');
});

test('listCapabilityKeys reports env-configured speech providers with masked secrets and source=env', async () => {
  const env = {
    ...makeEnv(),
    HUB_AZURE_SPEECH_KEY: 'env-azure-secret-8899',
    HUB_AZURE_SPEECH_REGION: 'eastasia',
  };
  const store = new MemoryStore();
  const listRes = await handleListCapabilityKeys(makeReq({ memberId: 'owner', env }), { store, env });
  assert.equal(listRes.status, 200);
  const serialized = JSON.stringify(listRes.jsonBody);
  assert.ok(!serialized.includes('env-azure-secret-8899'));
  const az = listRes.jsonBody.keys.find((k) => k.keyId === 'azure_speech');
  assert.equal(az.configured, true);
  assert.equal(az.source, 'env');
  assert.equal(az.hasVaultOverride, false);
  assert.equal(az.fields.key, 'env****8899');
  assert.equal(az.fields.region, 'eastasia');
  const ds = listRes.jsonBody.keys.find((k) => k.keyId === 'deepseek');
  assert.equal(ds.configured, false);
  assert.equal(ds.source, 'none');
});
