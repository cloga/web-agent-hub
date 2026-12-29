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
const { encryptFields } = require('../src/lib/capabilityVault');
const {
  MAX_TTS_TEXT_CHARS,
  MAX_STT_AUDIO_BYTES,
  TTS_CIRCUIT_FAILURE_THRESHOLD,
  TTS_CIRCUIT_COOLDOWN_MS,
  escapeXml,
  buildAzureSsml,
  resetTtsCircuitForTest,
  normalizeSpeakerSegments,
  getSpeechCapabilities,
  synthesizeSpeech,
} = require('../src/lib/speechBroker');
const {
  handleGetSpeechCapabilities,
  handlePostSpeechTts,
  handlePostSpeechStt,
  handlePostSpeechToken,
} = require('../src/functions/speech');

function makeEnv(extra = {}) {
  return {
    HUB_SESSION_SECRET: 'speech-broker-unit-test-fixture-value',
    HUB_MEMBERS_JSON: JSON.stringify([{ memberId: 'owner', role: 'owner', allowedHosts: ['*'] }]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({ 'host-alpha': 'host-fixture-pass' }),
    ...extra,
  };
}

async function makeConfiguredVaultStore(env, {
  azure = { key: 'azure-fixture-key', region: 'eastus' },
  azureVerified = {
    ok: true,
    checkedAt: '2026-12-28T10:00:00.000Z',
    capabilities: { realtimeAsr: true, stt: true, tts: true },
    checks: { sts: { ok: true, code: 'OK', status: 200, region: 'eastus', message: 'Azure Speech (eastus) STS 鉴权通过' } },
  },
  volcengine = { apiKey: 'volc-fixture-api-key', realtimeModel: 'seed-asr-realtime-2.0' },
  volcVerified = {
    ok: true,
    checkedAt: '2026-12-28T10:00:00.000Z',
    capabilities: { realtimeAsr: true, tts: true },
    checks: {
      realtimeAsr: { ok: true, code: 'OK', status: 101, model: 'seed-asr-realtime-2.0', message: '豆包实时 ASR（seed-asr-realtime-2.0）握手通过' },
      tts: { ok: true, code: 'OK', status: 200, voice: 'zh_female_cancan_mars_bigtts', message: '火山 v3 TTS 测试通过' },
    },
  },
} = {}) {
  const store = new MemoryStore();
  const secret = env.HUB_VAULT_KEY || env.HUB_SESSION_SECRET;
  const keys = {};
  if (azure) {
    keys.azure_speech = {
      keyId: 'azure_speech',
      encrypted: encryptFields(azure, secret),
      updatedAt: '2026-12-28T10:00:00.000Z',
      updatedBy: 'owner',
      ...(azureVerified ? { verified: azureVerified } : {}),
    };
  }
  if (volcengine) {
    keys.volcengine_speech = {
      keyId: 'volcengine_speech',
      encrypted: encryptFields(volcengine, secret),
      updatedAt: '2026-12-28T10:00:00.000Z',
      updatedBy: 'owner',
      ...(volcVerified ? { verified: volcVerified } : {}),
    };
  }
  await store.saveCapabilityVault(undefined, { keys });
  return store;
}

function makeReq({ url = 'http://localhost/api/speech/capabilities', memberId = '', hostToken = '', body = undefined, rawText = undefined, env = makeEnv() } = {}) {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  process.env.HUB_SESSION_SECRET = env.HUB_SESSION_SECRET;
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

test('registers all four speech HTTP routes', () => {
  const routes = registeredRoutes.map((r) => `${r.methods.join(',')} ${r.route}`).sort();
  assert.deepEqual(routes, [
    'GET speech/capabilities',
    'POST speech/stt',
    'POST speech/token',
    'POST speech/tts',
  ]);
});

test('auth: rejects unauthenticated callers and accepts member cookie or host token', async () => {
  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env);

  const unauthCaps = await handleGetSpeechCapabilities(makeReq({ env }), { store, env });
  const unauthTts = await handlePostSpeechTts(makeReq({ body: { text: 'hello' }, env }), { store, env });
  const unauthStt = await handlePostSpeechStt(makeReq({ body: { audioBase64: 'AAAA' }, env }), { store, env });
  const unauthTok = await handlePostSpeechToken(makeReq({ body: {}, env }), { store, env });

  assert.equal(unauthCaps.status, 401);
  assert.equal(unauthTts.status, 401);
  assert.equal(unauthStt.status, 401);
  assert.equal(unauthTok.status, 401);

  const memberCaps = await handleGetSpeechCapabilities(makeReq({ memberId: 'owner', env }), { store, env });
  const hostCaps = await handleGetSpeechCapabilities(makeReq({ hostToken: 'host-fixture-pass', env }), { store, env });

  assert.equal(memberCaps.status, 200);
  assert.equal(hostCaps.status, 200);
  assert.equal(memberCaps.headers['Cache-Control'], 'no-store');
  assert.equal(hostCaps.jsonBody.ok, true);
});

test('Vault-only HTTP handlers: ignore process env speech vars when Vault is empty and surface Vault read errors on all 4 routes', async () => {
  const envWithLeakedVars = makeEnv({
    HUB_AZURE_SPEECH_KEY: 'env-must-be-ignored',
    HUB_AZURE_SPEECH_REGION: 'eastus',
    HUB_VOLCENGINE_ASR_API_KEY: 'env-volc-must-be-ignored',
  });
  const emptyStore = new MemoryStore();

  const caps = await handleGetSpeechCapabilities(makeReq({ memberId: 'owner', env: envWithLeakedVars }), { store: emptyStore, env: envWithLeakedVars });
  assert.equal(caps.status, 200);
  assert.equal(caps.jsonBody.providers.azure.configured, false);
  assert.deepEqual(caps.jsonBody.providers.azure.operations, []);
  assert.equal(caps.jsonBody.providers.volcengine.configured, false);
  assert.deepEqual(caps.jsonBody.providers.volcengine.operations, []);

  const tts503 = await handlePostSpeechTts(makeReq({ memberId: 'owner', env: envWithLeakedVars, body: { text: '你好' } }), { store: emptyStore, env: envWithLeakedVars });
  assert.equal(tts503.status, 503);
  assert.equal(tts503.jsonBody.code, 'SPEECH_NOT_CONFIGURED');
  assert.match(tts503.jsonBody.hint, /云能力密钥/);

  const stt503 = await handlePostSpeechStt(makeReq({ memberId: 'owner', env: envWithLeakedVars, body: { audioBase64: Buffer.from('RIFF').toString('base64') } }), { store: emptyStore, env: envWithLeakedVars });
  assert.equal(stt503.status, 503);
  assert.equal(stt503.jsonBody.code, 'SPEECH_NOT_CONFIGURED');

  const tok503 = await handlePostSpeechToken(makeReq({ memberId: 'owner', env: envWithLeakedVars, body: { provider: 'azure' } }), { store: emptyStore, env: envWithLeakedVars });
  assert.equal(tok503.status, 503);
  assert.equal(tok503.jsonBody.code, 'SPEECH_NOT_CONFIGURED');

  // Vault storage failure returns explicit 503 VAULT_READ_FAILED on all 4 endpoints
  const brokenStore = { async getCapabilityVault() { throw new Error('table unreachable'); } };
  const sampleBase64 = Buffer.from('RIFF').toString('base64');
  for (const res of [
    await handleGetSpeechCapabilities(makeReq({ memberId: 'owner', env: envWithLeakedVars }), { store: brokenStore, env: envWithLeakedVars }),
    await handlePostSpeechTts(makeReq({ memberId: 'owner', env: envWithLeakedVars, body: { text: '你好' } }), { store: brokenStore, env: envWithLeakedVars }),
    await handlePostSpeechStt(makeReq({ memberId: 'owner', env: envWithLeakedVars, body: { audioBase64: sampleBase64 } }), { store: brokenStore, env: envWithLeakedVars }),
    await handlePostSpeechToken(makeReq({ memberId: 'owner', env: envWithLeakedVars, body: { provider: 'azure' } }), { store: brokenStore, env: envWithLeakedVars }),
  ]) {
    assert.equal(res.status, 503);
    assert.equal(res.jsonBody.code, 'VAULT_READ_FAILED');
    assert.match(res.jsonBody.error, /table unreachable/);
  }
});

test('capabilities: exposes verified & capabilities fields and excludes stt from Volcengine operations', async () => {
  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env, {
    volcengine: { apiKey: 'volc-rt-only-key', realtimeModel: 'seed-asr-realtime-2.5-261225' },
    volcVerified: {
      ok: true,
      checkedAt: '2026-12-28T11:00:00.000Z',
      capabilities: { realtimeAsr: true, tts: false },
      checks: {
        realtimeAsr: { ok: true, code: 'OK', status: 101, model: 'seed-asr-realtime-2.5-261225', message: '握手通过' },
        tts: { ok: false, code: '45000030', status: 403, message: '未开通火山大模型 TTS 资源权限（45000030）' },
      },
    },
  });

  const res = await handleGetSpeechCapabilities(makeReq({ memberId: 'owner', env }), { store, env });
  assert.equal(res.status, 200);
  assert.equal(res.jsonBody.providers.azure.configured, true);
  assert.equal(res.jsonBody.providers.azure.region, 'eastus');
  assert.deepEqual(res.jsonBody.providers.azure.operations, ['tts', 'stt', 'token']);
  assert.deepEqual(res.jsonBody.providers.azure.capabilities, { realtimeAsr: true, stt: true, tts: true });
  assert.equal(res.jsonBody.providers.azure.verified.ok, true);

  assert.equal(res.jsonBody.providers.volcengine.configured, true);
  assert.equal(res.jsonBody.providers.volcengine.realtimeModel, 'seed-asr-realtime-2.5-261225');
  assert.deepEqual(res.jsonBody.providers.volcengine.operations, ['token']);
  assert.deepEqual(res.jsonBody.providers.volcengine.capabilities, { realtimeAsr: true, tts: false });
  assert.equal(res.jsonBody.providers.volcengine.verified.checks.tts.code, '45000030');

  const serialized = JSON.stringify(res.jsonBody);
  assert.equal(serialized.includes('azure-fixture-key'), false);
  assert.equal(serialized.includes('volc-rt-only-key'), false);
});

test('TTS: Azure SSML escaping, style, prosody, and binary audio response', async () => {
  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env);
  const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00]);
  const calls = [];

  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, async arrayBuffer() { return fakeMp3; } };
  };

  const res = await handlePostSpeechTts(
    makeReq({
      memberId: 'owner',
      env,
      body: {
        text: 'A < B & "C" \'D\' > E',
        provider: 'azure',
        voice: 'zh-CN-YunxiNeural',
        lang: 'zh-CN',
        style: 'cheerful',
        rate: '+10%',
        outputFormat: 'audio-16khz-64kbitrate-mono-mp3',
      },
    }),
    { store, env, fetchImpl },
  );

  assert.equal(res.status, 200);
  assert.equal(res.headers['Content-Type'], 'audio/mpeg');
  assert.equal(res.headers['X-Speech-Provider'], 'azure');
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.deepEqual(res.body, fakeMp3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://eastus.tts.speech.microsoft.com/cognitiveservices/v1');
  assert.equal(calls[0].init.headers['X-Microsoft-OutputFormat'], 'audio-16khz-64kbitrate-mono-mp3');
  assert.match(calls[0].init.body, /xmlns:mstts="https:\/\/www\.w3\.org\/2001\/mstts"/);
  assert.match(calls[0].init.body, /<mstts:express-as style="cheerful">/);
  assert.match(calls[0].init.body, /<prosody rate="\+10%">A &lt; B &amp; &quot;C&quot; &apos;D&apos; &gt; E<\/prosody>/);
});

test('TTS: Volcengine 3.0 HTTP streaming JSON request and base64 audio decode', async () => {
  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env);
  const expectedAudio = Buffer.from('volc-audio-bytes');
  const calls = [];

  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      async text() {
        return `${JSON.stringify({ event: 'ready' })}\n${JSON.stringify({ event: 'audio', audio: expectedAudio.toString('base64') })}\n${JSON.stringify({ event: 'final' })}\n`;
      },
    };
  };

  const res = await handlePostSpeechTts(
    makeReq({
      hostToken: 'host-fixture-pass',
      env,
      body: { text: 'hello volcengine', provider: 'volcengine' },
    }),
    { store, env, fetchImpl },
  );

  assert.equal(res.status, 200);
  assert.equal(res.headers['Content-Type'], 'audio/mpeg');
  assert.equal(res.headers['X-Speech-Provider'], 'volcengine');
  assert.deepEqual(res.body, expectedAudio);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming');
  assert.equal(calls[0].init.headers['X-Api-Key'], 'volc-fixture-api-key');
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.model_id, 'doubao-seed-tts-3.0');
  assert.equal(sent.text, 'hello volcengine');
});

test('TTS: NO cross-provider silent fallback — upstream error returns structured provider/upstreamStatus/hint immediately', async () => {
  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env);

  // 1) provider=auto picks Azure (default), Azure returns 500 -> returns 502 with provider='azure', does NOT call Volcengine!
  const urls1 = [];
  const res1 = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: 'no silent failover', provider: 'auto' } }),
    {
      store,
      env,
      fetchImpl: async (url) => {
        urls1.push(String(url));
        return { ok: false, status: 500, async text() { return JSON.stringify({ error: { message: 'Azure backend down' } }); } };
      },
    },
  );
  assert.equal(res1.status, 502);
  assert.equal(res1.jsonBody.code, 'SPEECH_UPSTREAM_ERROR');
  assert.equal(res1.jsonBody.provider, 'azure');
  assert.equal(res1.jsonBody.upstreamStatus, 500);
  assert.match(res1.jsonBody.error, /Azure backend down/);
  assert.ok(res1.jsonBody.hint);
  assert.equal(urls1.length, 1, 'must NOT silently fall back to Volcengine');

  // 2) provider=auto with Volcengine voice picks Volcengine; Volcengine 503 returns 502 without falling back to Azure!
  const urls2 = [];
  const res2 = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: '你好灿灿', provider: 'auto', voice: 'zh_female_cancan_mars_bigtts' } }),
    {
      store,
      env,
      fetchImpl: async (url) => {
        urls2.push(String(url));
        return { ok: false, status: 503, async text() { return JSON.stringify({ header: { code: 55000001, message: 'service busy' } }); } };
      },
    },
  );
  assert.equal(res2.status, 502);
  assert.equal(res2.jsonBody.provider, 'volcengine');
  assert.equal(res2.jsonBody.upstreamStatus, 503);
  assert.match(res2.jsonBody.error, /service busy/);
  assert.equal(urls2.length, 1, 'must NOT silently fall back to Azure');

  // 3) Volcengine verified with capabilities.tts === false -> 503 SPEECH_CAPABILITY_UNAVAILABLE with exact reason!
  const rtOnlyStore = await makeConfiguredVaultStore(env, {
    azure: null,
    volcVerified: {
      ok: true,
      checkedAt: '2026-12-28T11:00:00.000Z',
      capabilities: { realtimeAsr: true, tts: false },
      checks: {
        realtimeAsr: { ok: true, code: 'OK', status: 101, message: 'ok' },
        tts: { ok: false, code: '45000030', status: 403, message: '未开通火山大模型 TTS 资源权限（45000030）' },
      },
    },
  });
  const unavail = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: '测试', provider: 'volcengine' } }),
    { store: rtOnlyStore, env, fetchImpl: async () => { throw new Error('should not call fetch'); } },
  );
  assert.equal(unavail.status, 503);
  assert.equal(unavail.jsonBody.code, 'SPEECH_CAPABILITY_UNAVAILABLE');
  assert.equal(unavail.jsonBody.provider, 'volcengine');
  assert.match(unavail.jsonBody.error, /未开通火山大模型 TTS 资源权限（45000030）/);
  assert.match(unavail.jsonBody.hint, /云能力密钥/);
});

test('TTS: provider-agnostic opus outputFormat maps per provider and rejects invalid formats', async () => {
  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env);
  const fakeOgg = Buffer.from('OggS-opus-audio');

  const azureCalls = [];
  const azureRes = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: 'opus azure', provider: 'azure', outputFormat: ' Opus ' } }),
    {
      store,
      env,
      fetchImpl: async (url, init) => {
        azureCalls.push({ url, init });
        return { ok: true, status: 200, async arrayBuffer() { return fakeOgg; } };
      },
    },
  );
  assert.equal(azureRes.status, 200);
  assert.equal(azureRes.headers['Content-Type'], 'audio/ogg');
  assert.equal(azureCalls[0].init.headers['X-Microsoft-OutputFormat'], 'ogg-16khz-16bit-mono-opus');

  const volcCalls = [];
  const volcRes = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: 'opus volc', provider: 'volcengine', outputFormat: 'opus' } }),
    {
      store,
      env,
      fetchImpl: async (url, init) => {
        volcCalls.push({ url, init });
        return { ok: true, status: 200, async text() { return `${JSON.stringify({ event: 'audio', audio: fakeOgg.toString('base64') })}\n`; } };
      },
    },
  );
  assert.equal(volcRes.status, 200);
  assert.equal(volcRes.headers['Content-Type'], 'audio/ogg');
  assert.equal(JSON.parse(volcCalls[0].init.body).output_format.format, 'ogg_opus');

  const invalidRes = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: 'bad format', provider: 'auto', outputFormat: 'flac' } }),
    { store, env },
  );
  assert.equal(invalidRes.status, 400);
  assert.equal(invalidRes.jsonBody.code, 'INVALID_OUTPUT_FORMAT');
});

test('TTS: returns 503 when unconfigured and 400 on empty or too-long text', async () => {
  const env = makeEnv();
  const emptyStore = new MemoryStore();
  const store = await makeConfiguredVaultStore(env);

  const res503 = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: 'hello' } }),
    { store: emptyStore, env },
  );
  assert.equal(res503.status, 503);
  assert.equal(res503.jsonBody.code, 'SPEECH_NOT_CONFIGURED');

  const resEmpty = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: '   ' } }),
    { store, env },
  );
  assert.equal(resEmpty.status, 400);

  const resTooLong = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: 'x'.repeat(MAX_TTS_TEXT_CHARS + 1) } }),
    { store, env },
  );
  assert.equal(resTooLong.status, 400);
  assert.equal(resTooLong.jsonBody.code, 'TEXT_TOO_LONG');
});

test('STT: rejects Volcengine Flash ASR with 400 UNSUPPORTED_OPERATION and does not fall back to v1 on Azure Fast 401/403', async () => {
  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env);
  const sampleBase64 = Buffer.from('RIFF-sample-pcm').toString('base64');

  // 1) provider='volcengine' -> 400 UNSUPPORTED_OPERATION (no Flash ASR!)
  const volcStt = await handlePostSpeechStt(
    makeReq({ memberId: 'owner', env, body: { audioBase64: sampleBase64, provider: 'volcengine' } }),
    { store, env, fetchImpl: async () => { throw new Error('should not call fetch'); } },
  );
  assert.equal(volcStt.status, 400);
  assert.equal(volcStt.jsonBody.code, 'UNSUPPORTED_OPERATION');
  assert.equal(volcStt.jsonBody.provider, 'volcengine');
  assert.match(volcStt.jsonBody.error, /流式实时 ASR/);
  assert.match(volcStt.jsonBody.error, /\/api\/speech\/token/);

  // 2) Azure Fast 401 MUST NOT silently retry v1
  const calls401 = [];
  const res401 = await handlePostSpeechStt(
    makeReq({ memberId: 'owner', env, body: { audioBase64: sampleBase64, provider: 'azure' } }),
    {
      store,
      env,
      fetchImpl: async (url) => {
        calls401.push(String(url));
        return { ok: false, status: 401, async text() { return JSON.stringify({ error: { message: 'Invalid subscription key' } }); } };
      },
    },
  );
  assert.equal(res401.status, 502);
  assert.equal(res401.jsonBody.provider, 'azure');
  assert.equal(res401.jsonBody.upstreamStatus, 401);
  assert.match(res401.jsonBody.error, /Invalid subscription key/);
  assert.match(res401.jsonBody.hint, /云能力密钥/);
  assert.equal(calls401.length, 1, 'must NOT retry v1 on 401');

  // 3) Azure Fast 403 MUST NOT silently retry v1
  const calls403 = [];
  const res403 = await handlePostSpeechStt(
    makeReq({ memberId: 'owner', env, body: { audioBase64: sampleBase64, provider: 'azure' } }),
    {
      store,
      env,
      fetchImpl: async (url) => {
        calls403.push(String(url));
        return { ok: false, status: 403, async text() { return 'Forbidden'; } };
      },
    },
  );
  assert.equal(res403.status, 502);
  assert.equal(res403.jsonBody.upstreamStatus, 403);
  assert.equal(calls403.length, 1, 'must NOT retry v1 on 403');

  // 4) Azure Fast 404 DOES fall back to same-vendor Azure v1
  const azureUrls = [];
  const azureFetch = async (url, init) => {
    azureUrls.push(String(url));
    assert.equal(init.headers['Ocp-Apim-Subscription-Key'], 'azure-fixture-key');
    if (String(url).includes('transcriptions:transcribe')) {
      return { ok: false, status: 404, async text() { return 'Not Found'; } };
    }
    assert.match(String(url), /^https:\/\/eastus\.stt\.speech\.microsoft\.com\/speech\/recognition\/conversation\/cognitiveservices\/v1\?language=en-US&format=detailed$/);
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          DisplayText: 'Hello world.',
          NBest: [{ Display: 'Hello world.', Confidence: 0.94 }],
        };
      },
    };
  };

  const azureRes = await handlePostSpeechStt(
    makeReq({ memberId: 'owner', env, body: { audioBase64: sampleBase64, provider: 'azure', language: 'en-US' } }),
    { store, env, fetchImpl: azureFetch },
  );
  assert.equal(azureRes.status, 200);
  assert.equal(azureUrls.length, 2);
  assert.equal(typeof azureRes.jsonBody.latencyMs, 'number');
  assert.ok(azureRes.jsonBody.latencyMs >= 0);
  assert.deepEqual({ ...azureRes.jsonBody, latencyMs: 0 }, {
    ok: true,
    provider: 'azure',
    text: 'Hello world.',
    confidence: 0.94,
    latencyMs: 0,
    segments: [],
    speakerCount: 0,
    formattedText: 'Hello world.',
  });
});

test('STT: Azure Fast Transcription multipart request and multi-speaker diarization', async () => {
  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env);
  const sampleBase64 = Buffer.from('RIFF-sample-pcm').toString('base64');
  const calls = [];

  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          combinedPhrases: [{ text: '你好，请问有什么可以帮您？我想查一下明天的天气。' }],
          phrases: [
            { speaker: 0, text: '你好，', offsetMilliseconds: 100, durationMilliseconds: 500, confidence: 0.92 },
            { speaker: 0, text: '请问有什么可以帮您？', offsetMilliseconds: 650, durationMilliseconds: 1200, confidence: 0.96 },
            { speaker: 1, text: '我想查一下明天的天气。', offsetMilliseconds: 2000, durationMilliseconds: 1500, confidence: 0.94 },
          ],
        };
      },
    };
  };

  const res = await handlePostSpeechStt(
    makeReq({
      url: 'http://localhost/api/speech/stt?maxSpeakers=6',
      memberId: 'owner',
      env,
      body: { audioBase64: sampleBase64, provider: 'azure', language: 'zh-CN', contentType: 'audio/wav; codecs=audio/pcm' },
    }),
    { store, env, fetchImpl },
  );

  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    'https://eastus.api.cognitive.microsoft.com/speechtotext/transcriptions:transcribe?api-version=2024-11-15',
  );
  assert.equal(calls[0].init.headers['Ocp-Apim-Subscription-Key'], 'azure-fixture-key');
  assert.equal(calls[0].init.headers['Content-Type'], undefined);
  assert.ok(calls[0].init.body instanceof FormData);

  const def = JSON.parse(calls[0].init.body.get('definition'));
  assert.deepEqual(def, {
    locales: ['zh-CN'],
    diarization: { enabled: true, maxSpeakers: 6 },
  });
  const audioPart = calls[0].init.body.get('audio');
  assert.ok(audioPart && typeof audioPart.arrayBuffer === 'function');
  assert.equal(audioPart.type, 'audio/wav');

  assert.equal(typeof res.jsonBody.latencyMs, 'number');
  assert.deepEqual({ ...res.jsonBody, latencyMs: 0 }, {
    ok: true,
    provider: 'azure',
    text: '你好，请问有什么可以帮您？我想查一下明天的天气。',
    confidence: 0.94,
    latencyMs: 0,
    speakerCount: 2,
    segments: [
      { speaker: '1', text: '你好，', startMs: 100, endMs: 600 },
      { speaker: '1', text: '请问有什么可以帮您？', startMs: 650, endMs: 1850 },
      { speaker: '2', text: '我想查一下明天的天气。', startMs: 2000, endMs: 3500 },
    ],
    formattedText: '[说话人1] 你好，请问有什么可以帮您？\n[说话人2] 我想查一下明天的天气。',
  });
});

test('TTS: outputFormat "wav" alias maps cleanly for both Azure (riff-16khz-16bit-mono-pcm) and Volcengine (16kHz wav)', async () => {
  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env);

  let azureFormatHeader = '';
  const azRes = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: '你好', provider: 'azure', outputFormat: 'wav' } }),
    {
      store,
      env,
      fetchImpl: async (_url, init) => {
        azureFormatHeader = init.headers['X-Microsoft-OutputFormat'];
        return { ok: true, status: 200, async arrayBuffer() { return Uint8Array.from([82, 73, 70, 70]).buffer; } };
      },
    },
  );
  assert.equal(azRes.status, 200);
  assert.equal(azureFormatHeader, 'riff-16khz-16bit-mono-pcm');
  assert.equal(azRes.headers['Content-Type'], 'audio/wav');
  assert.match(azRes.headers['X-Speech-Latency-Ms'], /^\d+$/);

  let volcPayload = null;
  const vcRes = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: '你好', provider: 'volcengine', outputFormat: 'wav' } }),
    {
      store,
      env,
      fetchImpl: async (_url, init) => {
        volcPayload = JSON.parse(init.body);
        const chunk = Buffer.alloc(320, 0x11).toString('base64');
        return { ok: true, status: 200, async text() { return `${JSON.stringify({ event: 'audio', audio: chunk })}\n`; } };
      },
    },
  );
  assert.equal(vcRes.status, 200);
  assert.equal(vcRes.headers['Content-Type'], 'audio/wav');
  assert.match(vcRes.headers['X-Speech-Latency-Ms'], /^\d+$/);
  assert.equal(volcPayload.output_format.format, 'pcm');
  assert.equal(volcPayload.output_format.sample_rate, 16000);
  assert.equal(Buffer.from(vcRes.body).subarray(0, 4).toString('ascii'), 'RIFF');
});

test('STT: single-speaker audio keeps plain formattedText without speaker prefix and honors diarization=false', async () => {
  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env);
  const sampleBase64 = Buffer.from('RIFF-sample-pcm').toString('base64');

  const singleSpeakerRes = await handlePostSpeechStt(
    makeReq({ memberId: 'owner', env, body: { audioBase64: sampleBase64, provider: 'azure', language: 'zh-CN' } }),
    {
      store,
      env,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return {
            combinedPhrases: [{ text: '今天会议就到这里。' }],
            phrases: [
              { speaker: 'Speaker 1', text: '今天会议就到这里。', offsetMilliseconds: 0, durationMilliseconds: 1800, confidence: 0.97 },
            ],
          };
        },
      }),
    },
  );
  assert.equal(singleSpeakerRes.status, 200);
  assert.equal(singleSpeakerRes.jsonBody.speakerCount, 1);
  assert.equal(singleSpeakerRes.jsonBody.formattedText, '今天会议就到这里。');
  assert.equal(singleSpeakerRes.jsonBody.formattedText, singleSpeakerRes.jsonBody.text);

  let noDiarDef = null;
  const noDiarRes = await handlePostSpeechStt(
    makeReq({
      url: 'http://localhost/api/speech/stt?diarization=false&maxSpeakers=99',
      memberId: 'owner',
      env,
      body: { audioBase64: sampleBase64, provider: 'azure', language: 'en-US' },
    }),
    {
      store,
      env,
      fetchImpl: async (_url, init) => {
        noDiarDef = JSON.parse(init.body.get('definition'));
        return {
          ok: true,
          status: 200,
          async json() {
            return { combinedPhrases: [{ text: 'Plain text.' }], phrases: [] };
          },
        };
      },
    },
  );
  assert.equal(noDiarRes.status, 200);
  assert.deepEqual(noDiarDef, { locales: ['en-US'] });

  const norm = normalizeSpeakerSegments([
    { speaker: 'spk_b', text: 'First line.' },
    { speaker: 'spk_b', text: 'Still first.' },
    { speaker: 'spk_a', text: 'Second speaker.' },
  ]);
  assert.equal(norm.speakerCount, 2);
  assert.equal(norm.formattedText, '[说话人1] First line. Still first.\n[说话人2] Second speaker.');
});

test('STT: rejects oversized or invalid base64 audio', async () => {
  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env);

  const oversizedBase64 = 'A'.repeat(Math.ceil(((MAX_STT_AUDIO_BYTES + 16) * 4) / 3));
  const res413 = await handlePostSpeechStt(
    makeReq({ memberId: 'owner', env, body: { audioBase64: oversizedBase64 } }),
    { store, env },
  );
  assert.equal(res413.status, 413);
  assert.equal(res413.jsonBody.code, 'AUDIO_TOO_LARGE');

  const resBad = await handlePostSpeechStt(
    makeReq({ memberId: 'owner', env, body: { audioBase64: 'not-valid-base64!!!' } }),
    { store, env },
  );
  assert.equal(resBad.status, 400);
  assert.equal(resBad.jsonBody.code, 'INVALID_AUDIO');
});

test('Token: issues Azure STS token, surfaces rich upstream errors, and rejects invalid region (SSRF guard)', async () => {
  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env);

  const fetchImpl = async (url, init) => {
    assert.equal(url, 'https://eastus.api.cognitive.microsoft.com/sts/v1.0/issueToken');
    assert.equal(init.headers['Ocp-Apim-Subscription-Key'], 'azure-fixture-key');
    return { ok: true, status: 200, async text() { return 'sts-jwt-sample'; } };
  };

  const okRes = await handlePostSpeechToken(
    makeReq({ memberId: 'owner', env, rawText: '' }),
    { store, env, fetchImpl },
  );
  assert.equal(okRes.status, 200);
  assert.deepEqual(okRes.jsonBody, {
    ok: true,
    provider: 'azure',
    token: 'sts-jwt-sample',
    region: 'eastus',
    defaultVoice: 'zh-CN-XiaoxiaoNeural',
    defaultLanguage: 'zh-CN',
    expiresInSeconds: 600,
  });

  // Upstream 401 returns rich structured error JSON
  const err401 = await handlePostSpeechToken(
    makeReq({ memberId: 'owner', env, body: { provider: 'azure' } }),
    {
      store,
      env,
      fetchImpl: async () => ({ ok: false, status: 401, async text() { return 'Unauthorized'; } }),
    },
  );
  assert.equal(err401.status, 502);
  assert.equal(err401.jsonBody.code, 'SPEECH_UPSTREAM_ERROR');
  assert.equal(err401.jsonBody.provider, 'azure');
  assert.equal(err401.jsonBody.upstreamStatus, 401);
  assert.match(err401.jsonBody.hint, /云能力密钥/);

  // Network error preserves cause code (ENOTFOUND)
  const netErr = await handlePostSpeechToken(
    makeReq({ memberId: 'owner', env, body: { provider: 'azure' } }),
    {
      store,
      env,
      fetchImpl: async () => {
        const e = new TypeError('fetch failed');
        e.cause = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
        throw e;
      },
    },
  );
  assert.equal(netErr.status, 502);
  assert.equal(netErr.jsonBody.code, 'ENOTFOUND');
  assert.equal(netErr.jsonBody.provider, 'azure');

  // SSRF guard on invalid region
  assert.equal(getSpeechCapabilities({ HUB_AZURE_SPEECH_KEY: 'k', HUB_AZURE_SPEECH_REGION: 'eastus.evil.example/path#' }).providers.azure.configured, false);
  const ssrfStore = await makeConfiguredVaultStore(env, {
    azure: { key: 'azure-fixture-key', region: 'eastus.evil.example/path#' },
  });
  let called = false;
  const blockedRes = await handlePostSpeechToken(
    makeReq({ memberId: 'owner', env, body: { provider: 'azure' } }),
    { store: ssrfStore, env, fetchImpl: async () => { called = true; return { ok: true }; } },
  );
  assert.equal(blockedRes.status, 503);
  assert.equal(blockedRes.jsonBody.code, 'SPEECH_NOT_CONFIGURED');
  assert.equal(called, false);
});

test('Token: enforces Config-First Volcengine host ACL, blocks all browsers, rejects mutable deviceRegistry escalation, and surfaces permissive degradation signal when unconfigured', async () => {
  const crypto = require('node:crypto');
  const sha = (s) => `sha256:${crypto.createHash('sha256').update(s).digest('hex')}`;
  const strictEnv = makeEnv({
    HUB_MEMBERS_JSON: JSON.stringify([
      { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      { memberId: 'guest', role: 'member', allowedHosts: ['host-alpha'] },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'host-alpha': 'host-fixture-pass',
      'host-coding-only': 'coding-host-pass',
      'host-allowlisted': 'allowlisted-host-pass',
    }),
    HUB_SPEECH_TOKEN_ALLOWED_HOSTS: 'host-allowlisted',
  });
  const store = await makeConfiguredVaultStore(strictEnv, {
    volcengine: { apiKey: 'volc-rt-fixture-key', realtimeModel: 'seed-asr-realtime-2.5-261225' },
  });

  // 1. Capabilities exposes machine-readable speechTokenPolicy (enforced vs permissive_unconfigured)
  const strictCaps = await handleGetSpeechCapabilities(
    makeReq({ hostToken: 'allowlisted-host-pass', env: strictEnv }),
    { store, env: strictEnv },
  );
  assert.equal(strictCaps.status, 200);
  assert.deepEqual(strictCaps.jsonBody.speechTokenPolicy, { mode: 'enforced', allowedHostsCount: 1 });

  // 2. Allowlisted host succeeds in strict mode with enforced policy header
  const allowlistedRes = await handlePostSpeechToken(
    makeReq({ hostToken: 'allowlisted-host-pass', env: strictEnv, body: { provider: 'volcengine' } }),
    { store, env: strictEnv },
  );
  assert.equal(allowlistedRes.status, 200);
  assert.equal(allowlistedRes.headers['X-Speech-Token-Policy'], 'enforced');
  assert.equal(allowlistedRes.jsonBody.hostAclMode, 'enforced');
  assert.equal(allowlistedRes.jsonBody.hostAuthorized, true);
  assert.equal(allowlistedRes.jsonBody.provider, 'volcengine');
  assert.equal(allowlistedRes.jsonBody.token, 'volc-rt-fixture-key');
  assert.equal(allowlistedRes.jsonBody.model, 'seed-asr-realtime-2.5-261225');
  assert.equal(allowlistedRes.jsonBody.endpoint, 'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime');
  assert.equal(allowlistedRes.jsonBody.ttsEndpoint, 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech');
  assert.equal(allowlistedRes.jsonBody.tts3HttpEndpoint, 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech');
  assert.equal(allowlistedRes.jsonBody.tts3WsEndpoint, 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech');
  assert.equal(allowlistedRes.jsonBody.defaultVoice, 'multi_female_tuanzi_v3_uranus_bigtts');

  // 3. Ordinary coding host is blocked in strict mode -> 403 SPEECH_TOKEN_HOST_NOT_AUTHORIZED
  const codingHostRes = await handlePostSpeechToken(
    makeReq({ hostToken: 'coding-host-pass', env: strictEnv, body: { provider: 'volcengine' } }),
    { store, env: strictEnv },
  );
  assert.equal(codingHostRes.status, 403);
  assert.equal(codingHostRes.jsonBody.code, 'SPEECH_TOKEN_HOST_NOT_AUTHORIZED');
  assert.equal(codingHostRes.headers['X-Speech-Token-Policy'], 'enforced');

  // 4. Device registry heartbeats / grants / kind-flips NEVER escalate a host into Volcengine token authorization
  const { recordDeviceHeartbeat, dispatchDeviceCommand } = require('../src/lib/deviceRegistry');
  await recordDeviceHeartbeat(store, {
    hostId: 'host-coding-only',
    body: { deviceId: 'cam-1', kind: 'camera' },
  });
  await dispatchDeviceCommand(store, {
    deviceId: 'cam-1',
    action: 'bind_session',
    payload: { sessionId: 's_demo_1' },
    requestedBy: 'owner',
    authorizedGrant: { memberId: 'owner', allowedSessionId: 's_demo_1', toolPolicy: 'safe_readonly' },
  });
  await recordDeviceHeartbeat(store, {
    hostId: 'host-coding-only',
    body: { deviceId: 'cam-1', kind: 'stackchan' },
  });
  const afterDeviceEscalationRes = await handlePostSpeechToken(
    makeReq({ hostToken: 'coding-host-pass', env: strictEnv, body: { provider: 'volcengine' } }),
    { store, env: strictEnv },
  );
  assert.equal(afterDeviceEscalationRes.status, 403);
  assert.equal(afterDeviceEscalationRes.jsonBody.code, 'SPEECH_TOKEN_HOST_NOT_AUTHORIZED');

  // 5. Owner-managed agentNode with adapterType='stackchan-gateway' OR capabilities.speechGateway persists & authorizes
  const savedCapNode = await store.saveAgentNode({
    agentId: 'host-speech-cap',
    displayName: 'Speech Cap Node',
    adapterType: 'dsh',
    capabilities: { speechGateway: true, speechToken: true },
    tokenHash: sha('speech-cap-secret'),
    allowedMembers: ['owner'],
  });
  assert.equal(savedCapNode.capabilities?.speechGateway, true);
  assert.equal(savedCapNode.capabilities?.speechToken, true);
  const capNodeRes = await handlePostSpeechToken(
    makeReq({ hostToken: 'speech-cap-secret', env: strictEnv, body: { provider: 'volcengine' } }),
    { store, env: strictEnv },
  );
  assert.equal(capNodeRes.status, 200);
  assert.equal(capNodeRes.jsonBody.hostAuthorized, true);

  await store.saveAgentNode({
    agentId: 'host-sc-gw',
    displayName: 'Dedicated StackChan Gateway',
    adapterType: 'stackchan-gateway',
    tokenHash: sha('sc-gw-secret'),
    allowedMembers: ['owner'],
  });
  const gwNodeRes = await handlePostSpeechToken(
    makeReq({ hostToken: 'sc-gw-secret', env: strictEnv, body: { provider: 'volcengine' } }),
    { store, env: strictEnv },
  );
  assert.equal(gwNodeRes.status, 200);

  // 6. Host-reported heartbeat capabilities must NEVER persist admin-only speechGateway/speechToken flags
  const { sanitizeHostCapabilities } = require('../src/lib/cloudAgentSanitizers');
  const hbCaps = sanitizeHostCapabilities({ speechGateway: true, speechToken: true, sdkAvailable: true });
  assert.equal(hbCaps.speechGateway, undefined);
  assert.equal(hbCaps.speechToken, undefined);
  assert.equal(hbCaps.sdkAvailable, true);

  // 7. Browser/member sessions (BOTH guest AND owner!) are ALWAYS blocked (even before strict host ACL is configured)
  const permissiveEnv = makeEnv({
    HUB_MEMBERS_JSON: strictEnv.HUB_MEMBERS_JSON,
    HUB_HOST_TOKENS_JSON: strictEnv.HUB_HOST_TOKENS_JSON,
  });
  const ownerRes = await handlePostSpeechToken(
    makeReq({ memberId: 'owner', env: permissiveEnv, body: { provider: 'volcengine' } }),
    { store, env: permissiveEnv },
  );
  assert.equal(ownerRes.status, 403);
  assert.equal(ownerRes.jsonBody.code, 'FORBIDDEN');

  const guestRes = await handlePostSpeechToken(
    makeReq({ memberId: 'guest', env: permissiveEnv, body: { provider: 'volcengine' } }),
    { store, env: permissiveEnv },
  );
  assert.equal(guestRes.status, 403);
  assert.equal(guestRes.jsonBody.code, 'FORBIDDEN');

  // 8. Config-First backward compatibility: when neither HUB_SPEECH_TOKEN_ALLOWED_HOSTS nor HUB_SPEECH_TOKEN_STRICT_HOST_ACL is set,
  // existing hosts keep working with an explicit machine-readable permissive_unconfigured degradation signal
  const permCaps = await handleGetSpeechCapabilities(
    makeReq({ hostToken: 'host-fixture-pass', env: permissiveEnv }),
    { store, env: permissiveEnv },
  );
  assert.deepEqual(permCaps.jsonBody.speechTokenPolicy, { mode: 'permissive_unconfigured', allowedHostsCount: 0 });
  const permHostRes = await handlePostSpeechToken(
    makeReq({ hostToken: 'host-fixture-pass', env: permissiveEnv, body: { provider: 'volcengine' } }),
    { store, env: permissiveEnv },
  );
  assert.equal(permHostRes.status, 200);
  assert.equal(permHostRes.headers['X-Speech-Token-Policy'], 'permissive-unconfigured');
  assert.equal(permHostRes.jsonBody.hostAclMode, 'permissive_unconfigured');
  assert.equal(permHostRes.jsonBody.hostAuthorized, false);

  // 9. Explicit HUB_SPEECH_TOKEN_STRICT_HOST_ACL=1 enforces fail-closed without requiring HUB_SPEECH_TOKEN_ALLOWED_HOSTS
  const strictFlagEnv = { ...permissiveEnv, HUB_SPEECH_TOKEN_STRICT_HOST_ACL: '1' };
  const strictFlagBlock = await handlePostSpeechToken(
    makeReq({ hostToken: 'host-fixture-pass', env: strictFlagEnv, body: { provider: 'volcengine' } }),
    { store, env: strictFlagEnv },
  );
  assert.equal(strictFlagBlock.status, 403);
  assert.equal(strictFlagBlock.jsonBody.code, 'SPEECH_TOKEN_HOST_NOT_AUTHORIZED');
  const strictFlagAllow = await handlePostSpeechToken(
    makeReq({ hostToken: 'sc-gw-secret', env: strictFlagEnv, body: { provider: 'volcengine' } }),
    { store, env: strictFlagEnv },
  );
  assert.equal(strictFlagAllow.status, 200);

  // 10. Unavailable realtimeAsr capability still returns 503
  const noRtStore = await makeConfiguredVaultStore(strictEnv, {
    volcengine: { apiKey: 'volc-tts-only-key' },
    volcVerified: {
      ok: true,
      checkedAt: '2026-12-28T11:00:00.000Z',
      capabilities: { realtimeAsr: false, tts: true },
      checks: {
        realtimeAsr: { ok: false, code: 'HTTP_403', status: 403, message: '豆包实时 ASR 鉴权失败（HTTP 403）' },
        tts: { ok: true, code: 'OK', status: 200, message: 'ok' },
      },
    },
  });
  const unavailRes = await handlePostSpeechToken(
    makeReq({ hostToken: 'allowlisted-host-pass', env: strictEnv, body: { provider: 'volcengine' } }),
    { store: noRtStore, env: strictEnv },
  );
  assert.equal(unavailRes.status, 503);
  assert.equal(unavailRes.jsonBody.code, 'SPEECH_CAPABILITY_UNAVAILABLE');
  assert.equal(unavailRes.jsonBody.provider, 'volcengine');
  assert.match(unavailRes.jsonBody.error, /HTTP 403/);
});

test('Volcengine single API Key mode powers 3.0 HTTP TTS and auto-maps legacy 1.0/2.0 voices to default 3.0 voice', async () => {
  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env, {
    azure: null,
    volcengine: { apiKey: 'volc-single-api-key', defaultVoice: 'zh_female_vv_uranus_bigtts' },
  });

  const ttsChunk1 = Buffer.from('mp3-part-1').toString('base64');
  const ttsChunk2 = Buffer.from('-part-2').toString('base64');
  let ttsHeaders = null;
  let ttsBody = null;
  const ttsRes = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: '你好火山', provider: 'volcengine' } }),
    {
      store,
      env,
      fetchImpl: async (url, init) => {
        assert.equal(url, 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming');
        ttsHeaders = init.headers;
        ttsBody = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          async text() {
            return `${JSON.stringify({ event: 'audio', audio: ttsChunk1 })}\n${JSON.stringify({ event: 'audio', audio: ttsChunk2 })}\n${JSON.stringify({ event: 'final' })}\n`;
          },
        };
      },
    },
  );
  assert.equal(ttsRes.status, 200);
  assert.equal(ttsHeaders['X-Api-Key'], 'volc-single-api-key');
  assert.equal(ttsHeaders['X-Api-Resource-Id'], undefined);
  assert.equal(ttsBody.model_id, 'doubao-seed-tts-3.0');
  assert.equal(ttsBody.text, '你好火山');
  assert.equal(Buffer.from(ttsRes.body).toString('utf8'), 'mp3-part-1-part-2');
});

test('SSML helpers validate parameters and escape XML entities', () => {
  assert.equal(escapeXml('<tag attr="1">&\'2\'</tag>'), '&lt;tag attr=&quot;1&quot;&gt;&amp;&apos;2&apos;&lt;/tag&gt;');
  assert.throws(() => buildAzureSsml('hi', { voice: 'bad voice!' }), /voice/i);
  assert.throws(() => buildAzureSsml('hi', { lang: 'invalid' }), /language/i);
});

test('SpeechBroker SSRF allowlist & body-timeout parity: rejects untrusted Volcengine endpoints and aborts stalled HTTP 200 bodies', async () => {
  const { resolveSpeechConfig } = require('../src/lib/speechBroker');
  const env = makeEnv();

  // Untrusted realtimeEndpoint / ttsV3Endpoint rejected identically to capabilityValidator
  const untrustedRt = resolveSpeechConfig({
    HUB_VOLCENGINE_ASR_API_KEY: 'volc-key',
    HUB_VOLCENGINE_ASR_REALTIME_URL: 'wss://attacker.example/hook',
    HUB_VOLCENGINE_TTS_V3_URL: 'https://attacker.example/tts',
  });
  assert.equal(untrustedRt.volcengine.realtimeConfigured, false);
  assert.equal(untrustedRt.volcengine.realtimeEndpoint, '');
  assert.equal(untrustedRt.volcengine.configured, false);

  const loopbackRt = resolveSpeechConfig({
    HUB_VOLCENGINE_ASR_API_KEY: 'volc-key',
    HUB_VOLCENGINE_ASR_REALTIME_URL: 'ws://127.0.0.1:9999/realtime',
  });
  assert.equal(loopbackRt.volcengine.realtimeConfigured, false);

  // Stalled Volcengine v3 TTS body after HTTP 200 headers aborts on timeoutMs with redirect: 'error'
  const store = await makeConfiguredVaultStore(env);
  let capturedRedirect = '';
  const stalledRes = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: '你好', provider: 'volcengine' } }),
    {
      store,
      env,
      timeoutMs: 60,
      fetchImpl: async (_url, init) => {
        capturedRedirect = init?.redirect || '';
        return { ok: true, status: 200, text() { return new Promise(() => {}); } };
      },
    },
  );
  assert.equal(capturedRedirect, 'error');
  assert.equal(stalledRes.status, 502);
  assert.equal(stalledRes.jsonBody.code, 'SPEECH_UPSTREAM_TIMEOUT');
  assert.equal(stalledRes.jsonBody.provider, 'volcengine');
});

test('TTS fallback: true supports Volcengine->Azure failover, X-Speech-Fallback header, per-provider resolvers, and sanitized featureTag', async () => {
  resetTtsCircuitForTest();
  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env);
  const azureAudio = Buffer.from('azure-fallback-mp3');
  const volcAudio = Buffer.from('volc-primary-mp3');

  try {
    // 1. HTTP POST /api/speech/tts with fallback: true fails over Volcengine -> Azure and sets X-Speech-Fallback: 1
    const httpUrls = [];
    const fallbackHttpRes = await handlePostSpeechTts(
      makeReq({
        memberId: 'owner',
        env,
        body: { text: '降级测试', provider: 'volcengine', fallback: true, featureTag: 'game_tts' },
      }),
      {
        store,
        env,
        fetchImpl: async (url) => {
          httpUrls.push(String(url));
          if (String(url).includes('volces.com')) {
            return { ok: false, status: 503, async text() { return 'overloaded'; } };
          }
          return { ok: true, status: 200, async arrayBuffer() { return azureAudio; } };
        },
      },
    );
    assert.equal(fallbackHttpRes.status, 200);
    assert.equal(fallbackHttpRes.headers['X-Speech-Provider'], 'azure');
    assert.equal(fallbackHttpRes.headers['X-Speech-Fallback'], '1');
    assert.deepEqual(fallbackHttpRes.body, azureAudio);
    assert.equal(httpUrls.length, 2);
    assert.match(httpUrls[0], /volces\.com/);
    assert.match(httpUrls[1], /tts\.speech\.microsoft\.com/);

    // 2. HTTP POST /api/speech/tts with fallback: true omits X-Speech-Fallback when primary succeeds
    resetTtsCircuitForTest();
    const okHttpRes = await handlePostSpeechTts(
      makeReq({
        memberId: 'owner',
        env,
        body: { text: '主路径正常', provider: 'volcengine', fallback: true },
      }),
      {
        store,
        env,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async text() { return `${JSON.stringify({ event: 'audio', audio: volcAudio.toString('base64') })}\n`; },
        }),
      },
    );
    assert.equal(okHttpRes.status, 200);
    assert.equal(okHttpRes.headers['X-Speech-Provider'], 'volcengine');
    assert.equal(okHttpRes.headers['X-Speech-Fallback'], undefined);

    // 3. Direct synthesizeSpeech honors fallbackOrder, resolveVoiceForProvider, resolveOutputFormatForProvider, and featureTag
    resetTtsCircuitForTest();
    const directCalls = [];
    const directRes = await synthesizeSpeech(
      {
        text: '各位玩家请闭眼',
        provider: 'auto',
        lang: 'zh-CN',
        fallback: true,
        fallbackOrder: ['volcengine', 'azure'],
        featureTag: 'game_tts',
        resolveVoiceForProvider: (p) => (p === 'volcengine' ? 'multi_male_taocheng_v3_uranus_bigtts' : 'zh-CN-YunyangNeural'),
        resolveOutputFormatForProvider: (p) => (p === 'volcengine' ? 'mp3' : ''),
      },
      {
        env: { HUB_VOLCENGINE_API_KEY: 'vk', HUB_AZURE_SPEECH_KEY: 'ak', HUB_AZURE_SPEECH_REGION: 'eastus' },
        fetchImpl: async (url, init) => {
          directCalls.push({ url: String(url), body: init.body });
          if (String(url).includes('volces.com')) {
            return { ok: false, status: 502, async text() { return 'bad gateway'; } };
          }
          return { ok: true, status: 200, async arrayBuffer() { return azureAudio; } };
        },
      },
    );
    assert.equal(directRes.ok, true);
    assert.equal(directRes.provider, 'azure');
    assert.equal(directRes.fallbackUsed, true);
    assert.equal(directRes.featureTag, 'game_tts');
    assert.equal(directCalls.length, 2);
    assert.match(directCalls[0].url, /\/multi_male_taocheng_v3_uranus_bigtts\/streaming$/);
    assert.equal(JSON.parse(directCalls[0].body).output_format.format, 'mp3');
    assert.match(directCalls[1].body, /name="zh-CN-YunyangNeural"/);

    // 4. Unsafe featureTag is sanitized away
    const badTagRes = await synthesizeSpeech(
      { text: '测试标签清理', provider: 'azure', featureTag: 'bad tag <script>' },
      {
        env: { HUB_AZURE_SPEECH_KEY: 'ak', HUB_AZURE_SPEECH_REGION: 'eastus' },
        fetchImpl: async () => ({ ok: true, status: 200, async arrayBuffer() { return azureAudio; } }),
      },
    );
    assert.equal(badTagRes.ok, true);
    assert.equal(badTagRes.fallbackUsed, false);
    assert.equal(badTagRes.featureTag, undefined);
  } finally {
    resetTtsCircuitForTest();
  }
});

test('TTS circuit breaker: 2 transient failures trip 30s cooldown, skips primary to fallback, recovers on expiry/success, ignores 4xx, and keeps fallback:false strict', async () => {
  assert.equal(TTS_CIRCUIT_FAILURE_THRESHOLD, 2);
  assert.equal(TTS_CIRCUIT_COOLDOWN_MS, 30_000);
  resetTtsCircuitForTest();

  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env);
  const dualEnv = { HUB_VOLCENGINE_API_KEY: 'vk', HUB_AZURE_SPEECH_KEY: 'ak', HUB_AZURE_SPEECH_REGION: 'eastus' };
  const azureAudio = Buffer.from('azure-audio');
  const volcAudio = Buffer.from('volc-audio');
  const volcOkRes = () => ({
    ok: true,
    status: 200,
    async text() { return `${JSON.stringify({ event: 'audio', audio: volcAudio.toString('base64') })}\n`; },
  });
  const azureOkRes = () => ({ ok: true, status: 200, async arrayBuffer() { return azureAudio; } });

  let now = 1_000_000;
  const nowImpl = () => now;

  try {
    // 1. 4xx upstream errors must NOT trip the transient circuit breaker
    for (let i = 0; i < 3; i += 1) {
      const tried = [];
      const res = await synthesizeSpeech(
        { text: '4xx check', provider: 'auto', fallback: true, fallbackOrder: ['volcengine', 'azure'] },
        {
          env: dualEnv,
          nowImpl,
          fetchImpl: async (url) => {
            tried.push(String(url));
            if (String(url).includes('volces.com')) return { ok: false, status: 400, async text() { return 'bad input'; } };
            return azureOkRes();
          },
        },
      );
      assert.equal(res.ok, true);
      assert.equal(res.provider, 'azure');
      assert.equal(tried.length, 2, '4xx must not trip cooldown; Volcengine must still be tried on every call');
    }

    // 2. Two consecutive 5xx failures trip Volcengine cooldown for 30_000ms
    const call1Urls = [];
    const r1 = await synthesizeSpeech(
      { text: 'fail 1', provider: 'auto', fallback: true, fallbackOrder: ['volcengine', 'azure'] },
      {
        env: dualEnv,
        nowImpl,
        fetchImpl: async (url) => {
          call1Urls.push(String(url));
          if (String(url).includes('volces.com')) return { ok: false, status: 503, async text() { return 'down 1'; } };
          return azureOkRes();
        },
      },
    );
    assert.equal(r1.ok, true);
    assert.equal(r1.provider, 'azure');
    assert.equal(r1.fallbackUsed, true);
    assert.equal(call1Urls.length, 2);

    now += 1_000; // 1_001_000
    const call2Urls = [];
    const r2 = await synthesizeSpeech(
      { text: 'fail 2', provider: 'auto', fallback: true, fallbackOrder: ['volcengine', 'azure'] },
      {
        env: dualEnv,
        nowImpl,
        fetchImpl: async (url) => {
          call2Urls.push(String(url));
          if (String(url).includes('volces.com')) return { ok: false, status: 503, async text() { return 'down 2'; } };
          return azureOkRes();
        },
      },
    );
    assert.equal(r2.ok, true);
    assert.equal(r2.provider, 'azure');
    assert.equal(r2.fallbackUsed, true);
    assert.equal(call2Urls.length, 2, '2nd failure should still try primary before tripping');

    // 3. 3rd call inside 30s cooldown skips tripped primary directly to healthy fallback (and sets X-Speech-Fallback via HTTP)
    now += 4_000; // 1_005_000 (< 1_031_000)
    const call3Urls = [];
    const r3 = await handlePostSpeechTts(
      makeReq({ memberId: 'owner', env, body: { text: 'skip primary', provider: 'volcengine', fallback: true } }),
      {
        store,
        env,
        nowImpl,
        fetchImpl: async (url) => {
          call3Urls.push(String(url));
          if (String(url).includes('volces.com')) throw new Error('tripped primary must not be called while fallback is healthy');
          return azureOkRes();
        },
      },
    );
    assert.equal(r3.status, 200);
    assert.equal(r3.headers['X-Speech-Provider'], 'azure');
    assert.equal(r3.headers['X-Speech-Fallback'], '1');
    assert.equal(call3Urls.length, 1);
    assert.match(call3Urls[0], /tts\.speech\.microsoft\.com/);

    // 4. Default strict fallback: false is completely unchanged even while primary is in cooldown
    const strictUrls = [];
    const strictRes = await handlePostSpeechTts(
      makeReq({ memberId: 'owner', env, body: { text: 'strict default', provider: 'volcengine' } }),
      {
        store,
        env,
        nowImpl,
        fetchImpl: async (url) => {
          strictUrls.push(String(url));
          return { ok: false, status: 503, async text() { return 'still down'; } };
        },
      },
    );
    assert.equal(strictRes.status, 502);
    assert.equal(strictRes.jsonBody.provider, 'volcengine');
    assert.equal(strictUrls.length, 1, 'fallback: false must never silently fail over');

    // 5. If healthy fallback also fails during cooldown, tripped provider is tried last and recovers
    now += 5_000; // 1_010_000
    const recoveryUrls = [];
    const recRes = await synthesizeSpeech(
      { text: 'all healthy failed', provider: 'auto', fallback: true, fallbackOrder: ['volcengine', 'azure'] },
      {
        env: dualEnv,
        nowImpl,
        fetchImpl: async (url) => {
          recoveryUrls.push(String(url));
          if (String(url).includes('tts.speech.microsoft.com')) return { ok: false, status: 503, async text() { return 'azure down'; } };
          return volcOkRes();
        },
      },
    );
    assert.equal(recRes.ok, true);
    assert.equal(recRes.provider, 'volcengine');
    assert.equal(recRes.fallbackUsed, true);
    assert.equal(recoveryUrls.length, 2);
    assert.match(recoveryUrls[0], /tts\.speech\.microsoft\.com/);
    assert.match(recoveryUrls[1], /volces\.com/);

    // 6. Re-trip Volcengine, advance past 30s cooldown, verify primary is retried & success resets breaker
    resetTtsCircuitForTest();
    now = 2_000_000;
    for (let i = 0; i < 2; i += 1) {
      now += 1_000; // 2_001_000, 2_002_000 -> openUntil = 2_032_000
      await synthesizeSpeech(
        { text: `re-trip ${i}`, provider: 'auto', fallback: true, fallbackOrder: ['volcengine', 'azure'] },
        {
          env: dualEnv,
          nowImpl,
          fetchImpl: async (url) => (String(url).includes('volces.com')
            ? { ok: false, status: 500, async text() { return 'err'; } }
            : azureOkRes()),
        },
      );
    }

    now = 2_032_000; // cooldown expired
    const afterExpiryUrls = [];
    const recovered = await synthesizeSpeech(
      { text: 'after cooldown', provider: 'auto', fallback: true, fallbackOrder: ['volcengine', 'azure'] },
      {
        env: dualEnv,
        nowImpl,
        fetchImpl: async (url) => {
          afterExpiryUrls.push(String(url));
          return volcOkRes();
        },
      },
    );
    assert.equal(recovered.ok, true);
    assert.equal(recovered.provider, 'volcengine');
    assert.equal(recovered.fallbackUsed, false);
    assert.equal(afterExpiryUrls.length, 1);
    assert.match(afterExpiryUrls[0], /volces\.com/);

    // Verify success reset breaker: 1 subsequent failure does NOT trip cooldown
    now += 1_000;
    await synthesizeSpeech(
      { text: 'one failure after reset', provider: 'auto', fallback: true, fallbackOrder: ['volcengine', 'azure'] },
      {
        env: dualEnv,
        nowImpl,
        fetchImpl: async (url) => (String(url).includes('volces.com')
          ? { ok: false, status: 503, async text() { return 'blip'; } }
          : azureOkRes()),
      },
    );
    now += 1_000;
    const postResetUrls = [];
    const postReset = await synthesizeSpeech(
      { text: 'must still try primary', provider: 'auto', fallback: true, fallbackOrder: ['volcengine', 'azure'] },
      {
        env: dualEnv,
        nowImpl,
        fetchImpl: async (url) => {
          postResetUrls.push(String(url));
          return volcOkRes();
        },
      },
    );
    assert.equal(postReset.ok, true);
    assert.equal(postReset.provider, 'volcengine');
    assert.equal(postReset.fallbackUsed, false);
    assert.equal(postResetUrls.length, 1);

    // 7. Single configured provider never fails prematurely even after 2 transient failures
    resetTtsCircuitForTest();
    const singleEnv = { HUB_VOLCENGINE_API_KEY: 'vk' };
    for (let i = 0; i < 2; i += 1) {
      const failRes = await synthesizeSpeech(
        { text: `single fail ${i}`, provider: 'auto', fallback: true },
        { env: singleEnv, nowImpl, fetchImpl: async () => ({ ok: false, status: 503, async text() { return 'down'; } }) },
      );
      assert.equal(failRes.ok, false);
    }
    const singleRecovered = await synthesizeSpeech(
      { text: 'single recover', provider: 'auto', fallback: true },
      { env: singleEnv, nowImpl, fetchImpl: async () => volcOkRes() },
    );
    assert.equal(singleRecovered.ok, true);
    assert.equal(singleRecovered.provider, 'volcengine');
    assert.equal(singleRecovered.fallbackUsed, false);
  } finally {
    resetTtsCircuitForTest();
  }
});

test('TTS: forwards speed/rate and pitch across Volcengine 3.0 JSON and Azure SSML prosody, and rejects invalid pitch (#1201)', async () => {
  const env = makeEnv();
  const store = await makeConfiguredVaultStore(env);

  // 1. Azure SSML helper combines rate + numeric semitone pitch into single <prosody>, omits 0 pitch, rejects invalid pitch
  const ssmlBoth = buildAzureSsml('你好', { rate: '+25%', pitch: 3 });
  assert.match(ssmlBoth, /<prosody rate="\+25%" pitch="\+3st">你好<\/prosody>/);
  const ssmlNeg = buildAzureSsml('测试', { pitch: -4 });
  assert.match(ssmlNeg, /<prosody pitch="-4st">测试<\/prosody>/);
  const ssmlZero = buildAzureSsml('原声', { pitch: 0 });
  assert.equal(ssmlZero.includes('<prosody'), false);
  assert.throws(() => buildAzureSsml('bad', { pitch: 20 }), /pitch/i);
  assert.throws(() => buildAzureSsml('bad', { pitch: '+15st' }), /pitch/i);

  // 2. POST /api/speech/tts -> Volcengine 3.0 forwards speed + pitch in voice_settings
  let volcPayload = null;
  const volcRes = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: '语速音调测试', provider: 'volcengine', rate: '+25%', pitch: -4 } }),
    {
      store,
      env,
      fetchImpl: async (_url, init) => {
        volcPayload = JSON.parse(init.body);
        const b64 = Buffer.from('MP3_AUDIO').toString('base64');
        return { ok: true, status: 200, async text() { return `${JSON.stringify({ event: 'audio', audio: b64 })}\n`; } };
      },
    },
  );
  assert.equal(volcRes.status, 200);
  assert.deepEqual(volcPayload.voice_settings, { speed: 1.25, volume: 1.0, pitch: -4 });

  // 3. POST /api/speech/tts -> Azure Speech forwards combined <prosody rate="..." pitch="...">
  let azureSsml = '';
  const azRes = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: '你好小智', provider: 'azure', rate: '-15%', pitch: 5 } }),
    {
      store,
      env,
      fetchImpl: async (_url, init) => {
        azureSsml = String(init.body || '');
        return { ok: true, status: 200, async arrayBuffer() { return Uint8Array.from([1, 2, 3]).buffer; } };
      },
    },
  );
  assert.equal(azRes.status, 200);
  assert.match(azureSsml, /<prosody rate="-15%" pitch="\+5st">你好小智<\/prosody>/);

  // 4. Rejects out-of-range or malformed pitch with HTTP 400
  for (const badPitch of [13, -13, '+20st', '<evil>', true]) {
    const badRes = await handlePostSpeechTts(
      makeReq({ memberId: 'owner', env, body: { text: 'hi', provider: 'volcengine', pitch: badPitch } }),
      { store, env },
    );
    assert.equal(badRes.status, 400);
    assert.equal(badRes.jsonBody.code, 'INVALID_PARAMETER');
  }
});
