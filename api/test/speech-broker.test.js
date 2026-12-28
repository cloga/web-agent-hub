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
  MAX_TTS_TEXT_CHARS,
  MAX_STT_AUDIO_BYTES,
  escapeXml,
  buildAzureSsml,
  normalizeSpeakerSegments,
  getSpeechCapabilities,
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

function makeConfiguredEnv(extra = {}) {
  return makeEnv({
    HUB_AZURE_SPEECH_KEY: 'azure-fixture-key',
    HUB_AZURE_SPEECH_REGION: 'eastus',
    HUB_VOLCENGINE_ASR_API_KEY: 'volc-fixture-api-key',
    ...extra,
  });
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
  const env = makeConfiguredEnv();
  const store = new MemoryStore();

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

test('capabilities: reflects provider config without leaking secrets', async () => {
  const env = makeConfiguredEnv({ HUB_SPEECH_DEFAULT_PROVIDER: 'volcengine' });
  const store = new MemoryStore();
  const res = await handleGetSpeechCapabilities(makeReq({ memberId: 'owner', env }), { store, env });

  assert.equal(res.status, 200);
  assert.equal(res.jsonBody.defaultProvider, 'volcengine');
  assert.equal(res.jsonBody.providers.azure.configured, true);
  assert.equal(res.jsonBody.providers.azure.region, 'eastus');
  assert.deepEqual(res.jsonBody.providers.azure.operations, ['tts', 'stt', 'token']);
  assert.ok(Array.isArray(res.jsonBody.providers.azure.voices) && res.jsonBody.providers.azure.voices.length >= 6);
  assert.equal(res.jsonBody.providers.volcengine.configured, true);
  assert.deepEqual(res.jsonBody.providers.volcengine.operations, ['tts', 'stt']);
  assert.ok(Array.isArray(res.jsonBody.providers.volcengine.voices) && res.jsonBody.providers.volcengine.voices.length >= 4);
  const serialized = JSON.stringify(res.jsonBody);
  assert.equal(serialized.includes('azure-fixture-key'), false);
  assert.equal(serialized.includes('volc-fixture-tok'), false);
  assert.equal(serialized.includes('volc-fixture-app'), false);
});

test('TTS: Azure SSML escaping, style, prosody, and binary audio response', async () => {
  const env = makeConfiguredEnv();
  const store = new MemoryStore();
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

test('TTS: Volcengine v3 JSON request and base64 audio decode', async () => {
  const env = makeConfiguredEnv();
  const store = new MemoryStore();
  const expectedAudio = Buffer.from('volc-audio-bytes');
  const calls = [];

  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      async text() {
        return `${JSON.stringify({ code: 0, data: expectedAudio.toString('base64') })}\n${JSON.stringify({ code: 20000000, message: 'OK' })}\n`;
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
  assert.equal(calls[0].url, 'https://openspeech.bytedance.com/api/v3/tts/unidirectional');
  assert.equal(calls[0].init.headers['X-Api-Key'], 'volc-fixture-api-key');
  assert.equal(calls[0].init.headers['X-Api-Resource-Id'], 'seed-tts-1.0');
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.req_params.text, 'hello volcengine');
});

test('TTS: provider=auto fails over from Azure 500 to Volcengine', async () => {
  const env = makeConfiguredEnv();
  const store = new MemoryStore();
  const fallbackAudio = Buffer.from('fallback-mp3');
  const urls = [];

  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.includes('tts.speech.microsoft.com')) {
      return { ok: false, status: 500 };
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return `${JSON.stringify({ code: 0, data: fallbackAudio.toString('base64') })}\n`;
      },
    };
  };

  const res = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env, body: { text: 'failover test', provider: 'auto' } }),
    { store, env, fetchImpl },
  );

  assert.equal(res.status, 200);
  assert.equal(res.headers['X-Speech-Provider'], 'volcengine');
  assert.deepEqual(res.body, fallbackAudio);
  assert.equal(urls.length, 2);
});

test('TTS: provider=auto routes Volcengine voice to Volcengine first and falls back to Azure on error', async () => {
  const env = makeConfiguredEnv();
  const store = new MemoryStore();
  const volcAudio = Buffer.from('volc-cancan-mp3');
  const azureFallbackAudio = Buffer.from('azure-fallback-mp3');

  // 1. Volcengine voice under provider=auto tries Volcengine directly (not swallowed by Azure)
  const urls1 = [];
  const res1 = await handlePostSpeechTts(
    makeReq({
      memberId: 'owner',
      env,
      body: { text: '你好灿灿', provider: 'auto', voice: 'zh_female_cancan_mars_bigtts' },
    }),
    {
      store,
      env,
      fetchImpl: async (url) => {
        urls1.push(url);
        return { ok: true, status: 200, async text() { return `${JSON.stringify({ code: 0, data: volcAudio.toString('base64') })}\n`; } };
      },
    },
  );
  assert.equal(res1.status, 200);
  assert.equal(res1.headers['X-Speech-Provider'], 'volcengine');
  assert.deepEqual(res1.body, volcAudio);
  assert.equal(urls1.length, 1);
  assert.ok(urls1[0].includes('openspeech.bytedance.com'));

  // 2. If Volcengine fails, auto fails over to Azure default voice
  const urls2 = [];
  const res2 = await handlePostSpeechTts(
    makeReq({
      memberId: 'owner',
      env,
      body: { text: '容灾测试', provider: 'auto', voice: 'zh_female_cancan_mars_bigtts' },
    }),
    {
      store,
      env,
      fetchImpl: async (url) => {
        urls2.push(url);
        if (url.includes('openspeech.bytedance.com')) return { ok: false, status: 503 };
        return { ok: true, status: 200, async arrayBuffer() { return azureFallbackAudio; } };
      },
    },
  );
  assert.equal(res2.status, 200);
  assert.equal(res2.headers['X-Speech-Provider'], 'azure');
  assert.deepEqual(res2.body, azureFallbackAudio);
  assert.equal(urls2.length, 2);
  assert.ok(urls2[0].includes('openspeech.bytedance.com'));
  assert.ok(urls2[1].includes('tts.speech.microsoft.com'));
});

test('TTS: provider-agnostic opus outputFormat maps per provider and supports auto failover', async () => {
  const env = makeConfiguredEnv();
  const store = new MemoryStore();
  const fakeOgg = Buffer.from('OggS-opus-audio');

  // 1. Azure resolves case-insensitive trimmed 'opus' to ogg-16khz-16bit-mono-opus (audio/ogg)
  const azureCalls = [];
  const azureRes = await handlePostSpeechTts(
    makeReq({
      memberId: 'owner',
      env,
      body: { text: 'opus azure', provider: 'azure', outputFormat: ' Opus ' },
    }),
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
  assert.equal(azureRes.headers['X-Speech-Provider'], 'azure');
  assert.deepEqual(azureRes.body, fakeOgg);
  assert.equal(azureCalls.length, 1);
  assert.equal(azureCalls[0].init.headers['X-Microsoft-OutputFormat'], 'ogg-16khz-16bit-mono-opus');

  // 2. Volcengine resolves 'opus' to ogg_opus (audio/ogg)
  const volcCalls = [];
  const volcRes = await handlePostSpeechTts(
    makeReq({
      memberId: 'owner',
      env,
      body: { text: 'opus volc', provider: 'volcengine', outputFormat: 'opus' },
    }),
    {
      store,
      env,
      fetchImpl: async (url, init) => {
        volcCalls.push({ url, init });
        return {
          ok: true,
          status: 200,
          async text() { return `${JSON.stringify({ code: 0, data: fakeOgg.toString('base64') })}\n`; },
        };
      },
    },
  );
  assert.equal(volcRes.status, 200);
  assert.equal(volcRes.headers['Content-Type'], 'audio/ogg');
  assert.equal(volcRes.headers['X-Speech-Provider'], 'volcengine');
  assert.deepEqual(volcRes.body, fakeOgg);
  assert.equal(volcCalls.length, 1);
  assert.equal(JSON.parse(volcCalls[0].init.body).req_params.audio_params.format, 'ogg_opus');

  // 3. provider=auto + outputFormat='opus' falls back cleanly from Azure failure to Volcengine
  const failoverCalls = [];
  const failoverRes = await handlePostSpeechTts(
    makeReq({
      memberId: 'owner',
      env,
      body: { text: 'opus failover', provider: 'auto', outputFormat: 'OPUS' },
    }),
    {
      store,
      env,
      fetchImpl: async (url, init) => {
        failoverCalls.push({ url, init });
        if (url.includes('tts.speech.microsoft.com')) {
          return { ok: false, status: 500 };
        }
        return {
          ok: true,
          status: 200,
          async text() { return `${JSON.stringify({ code: 0, data: fakeOgg.toString('base64') })}\n`; },
        };
      },
    },
  );
  assert.equal(failoverRes.status, 200);
  assert.equal(failoverRes.headers['Content-Type'], 'audio/ogg');
  assert.equal(failoverRes.headers['X-Speech-Provider'], 'volcengine');
  assert.deepEqual(failoverRes.body, fakeOgg);
  assert.equal(failoverCalls.length, 2);
  assert.equal(failoverCalls[0].init.headers['X-Microsoft-OutputFormat'], 'ogg-16khz-16bit-mono-opus');
  assert.equal(JSON.parse(failoverCalls[1].init.body).req_params.audio_params.format, 'ogg_opus');

  // 4. Invalid outputFormat still returns 400 INVALID_OUTPUT_FORMAT
  const invalidRes = await handlePostSpeechTts(
    makeReq({
      memberId: 'owner',
      env,
      body: { text: 'bad format', provider: 'auto', outputFormat: 'flac' },
    }),
    { store, env },
  );
  assert.equal(invalidRes.status, 400);
  assert.equal(invalidRes.jsonBody.code, 'INVALID_OUTPUT_FORMAT');
});

test('TTS: returns 503 when unconfigured and 400 on empty or too-long text', async () => {
  const unconfiguredEnv = makeEnv();
  const configuredEnv = makeConfiguredEnv();
  const store = new MemoryStore();

  const res503 = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env: unconfiguredEnv, body: { text: 'hello' } }),
    { store, env: unconfiguredEnv },
  );
  assert.equal(res503.status, 503);
  assert.equal(res503.jsonBody.code, 'SPEECH_NOT_CONFIGURED');

  const resEmpty = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env: configuredEnv, body: { text: '   ' } }),
    { store, env: configuredEnv },
  );
  assert.equal(resEmpty.status, 400);

  const resTooLong = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', env: configuredEnv, body: { text: 'x'.repeat(MAX_TTS_TEXT_CHARS + 1) } }),
    { store, env: configuredEnv },
  );
  assert.equal(resTooLong.status, 400);
  assert.equal(resTooLong.jsonBody.code, 'TEXT_TOO_LONG');
});

test('STT: parses Azure detailed response, Volcengine flash ASR, and auto failover', async () => {
  const env = makeConfiguredEnv();
  const store = new MemoryStore();
  const sampleBase64 = Buffer.from('RIFF-sample-pcm').toString('base64');

  const azureUrls = [];
  const azureFetch = async (url, init) => {
    azureUrls.push(url);
    assert.equal(init.headers['Ocp-Apim-Subscription-Key'], 'azure-fixture-key');
    if (url.includes('transcriptions:transcribe')) {
      return { ok: false, status: 404 };
    }
    assert.match(url, /^https:\/\/eastus\.stt\.speech\.microsoft\.com\/speech\/recognition\/conversation\/cognitiveservices\/v1\?language=en-US&format=detailed$/);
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
    makeReq({
      memberId: 'owner',
      env,
      body: { audioBase64: sampleBase64, provider: 'azure', language: 'en-US' },
    }),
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

  const volcFetch = async (url, init) => {
    assert.equal(url, 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash');
    assert.equal(init.headers['X-Api-Key'], 'volc-fixture-api-key');
    return {
      ok: true,
      status: 200,
      async json() {
        return { result: { text: '你好世界' } };
      },
    };
  };

  const volcRes = await handlePostSpeechStt(
    makeReq({ memberId: 'owner', env, body: { audioBase64: sampleBase64, provider: 'volcengine' } }),
    { store, env, fetchImpl: volcFetch },
  );
  assert.equal(volcRes.status, 200);
  assert.equal(typeof volcRes.jsonBody.latencyMs, 'number');
  assert.deepEqual({ ...volcRes.jsonBody, latencyMs: 0 }, {
    ok: true,
    provider: 'volcengine',
    text: '你好世界',
    confidence: null,
    latencyMs: 0,
    segments: [],
    speakerCount: 0,
    formattedText: '你好世界',
  });

  const failoverUrls = [];
  const failoverFetch = async (url) => {
    failoverUrls.push(url);
    if (url.includes('microsoft.com')) return { ok: false, status: 503 };
    return { ok: true, status: 200, async json() { return { result: { text: 'failover ok' } }; } };
  };

  const failoverRes = await handlePostSpeechStt(
    makeReq({ memberId: 'owner', env, body: { audioBase64: sampleBase64, provider: 'auto' } }),
    { store, env, fetchImpl: failoverFetch },
  );
  assert.equal(failoverRes.status, 200);
  assert.equal(failoverRes.jsonBody.provider, 'volcengine');
  assert.equal(failoverRes.jsonBody.text, 'failover ok');
  assert.equal(failoverRes.jsonBody.formattedText, 'failover ok');
  assert.equal(failoverUrls.length, 3);
});

test('STT: Azure Fast Transcription multipart request and multi-speaker diarization', async () => {
  const env = makeConfiguredEnv();
  const store = new MemoryStore();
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
  const env = makeConfiguredEnv();
  const store = new MemoryStore();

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
        const chunk = Buffer.from('RIFFwav').toString('base64');
        return { ok: true, status: 200, async text() { return `${JSON.stringify({ code: 0, data: chunk })}\n`; } };
      },
    },
  );
  assert.equal(vcRes.status, 200);
  assert.equal(vcRes.headers['Content-Type'], 'audio/wav');
  assert.equal(volcPayload.req_params.audio_params.format, 'wav');
  assert.equal(volcPayload.req_params.audio_params.sample_rate, 16000);
});

test('STT: Volcengine BigModel sends ITN/punc/DDC/diarization flags and parses utterances', async () => {
  const env = makeConfiguredEnv();
  const store = new MemoryStore();
  const sampleBase64 = Buffer.from('RIFF-sample-pcm').toString('base64');
  let sentBody = null;

  const fetchImpl = async (url, init) => {
    assert.equal(url, 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash');
    sentBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          result: {
            text: '我们先讨论架构。好的没问题。',
            utterances: [
              { text: '我们先讨论架构。', start_time: 120, end_time: 1450, additions: { speaker: 'Speaker A' } },
              { text: '   ', start_time: 1500, end_time: 1600, additions: { speaker: 'Speaker A' } },
              { text: '好的没问题。', start_time: 1700, end_time: 2600, additions: { speaker: 'Speaker B' } },
            ],
          },
        };
      },
    };
  };

  const res = await handlePostSpeechStt(
    makeReq({
      memberId: 'owner',
      env,
      body: { audioBase64: sampleBase64, provider: 'volcengine', diarization: true },
    }),
    { store, env, fetchImpl },
  );

  assert.equal(res.status, 200);
  assert.deepEqual(sentBody.request, {
    model_name: 'bigmodel',
    enable_itn: true,
    enable_punc: true,
    enable_ddc: true,
    show_utterances: true,
    enable_speaker_info: true,
  });
  assert.equal(typeof res.jsonBody.latencyMs, 'number');
  assert.deepEqual({ ...res.jsonBody, latencyMs: 0 }, {
    ok: true,
    provider: 'volcengine',
    text: '我们先讨论架构。好的没问题。',
    confidence: null,
    latencyMs: 0,
    speakerCount: 2,
    segments: [
      { speaker: '1', text: '我们先讨论架构。', startMs: 120, endMs: 1450 },
      { speaker: '2', text: '好的没问题。', startMs: 1700, endMs: 2600 },
    ],
    formattedText: '[说话人1] 我们先讨论架构。\n[说话人2] 好的没问题。',
  });
});

test('STT: single-speaker audio keeps plain formattedText without speaker prefix and honors diarization=false', async () => {
  const env = makeConfiguredEnv();
  const store = new MemoryStore();
  const sampleBase64 = Buffer.from('RIFF-sample-pcm').toString('base64');

  const singleSpeakerRes = await handlePostSpeechStt(
    makeReq({
      memberId: 'owner',
      env,
      body: { audioBase64: sampleBase64, provider: 'azure', language: 'zh-CN' },
    }),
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
  const env = makeConfiguredEnv();
  const store = new MemoryStore();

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

test('Token: issues Azure STS token and rejects invalid region (SSRF guard)', async () => {
  const env = makeConfiguredEnv();
  const store = new MemoryStore();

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
    expiresInSeconds: 600,
  });

  const ssrfEnv = makeConfiguredEnv({ HUB_AZURE_SPEECH_REGION: 'eastus.evil.example/path#' });
  assert.equal(getSpeechCapabilities(ssrfEnv).providers.azure.configured, false);
  let called = false;
  const blockedRes = await handlePostSpeechToken(
    makeReq({ memberId: 'owner', env: ssrfEnv, body: { provider: 'azure' } }),
    { store, env: ssrfEnv, fetchImpl: async () => { called = true; return { ok: true }; } },
  );
  assert.equal(blockedRes.status, 503);
  assert.equal(blockedRes.jsonBody.code, 'SPEECH_NOT_CONFIGURED');
  assert.equal(called, false);
});

test('Token: issues Volcengine Realtime ASR credential for host/owner and blocks non-owner members', async () => {
  const env = makeConfiguredEnv({
    HUB_MEMBERS_JSON: JSON.stringify([
      { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      { memberId: 'guest', role: 'member', allowedHosts: ['host-alpha'] },
    ]),
    HUB_VOLCENGINE_ASR_API_KEY: 'volc-rt-fixture-key',
    HUB_VOLCENGINE_ASR_REALTIME_MODEL: 'seed-asr-realtime-2.5-261225',
  });
  const store = new MemoryStore();

  const hostRes = await handlePostSpeechToken(
    makeReq({ hostToken: 'host-fixture-pass', env, body: { provider: 'volcengine' } }),
    { store, env },
  );
  assert.equal(hostRes.status, 200);
  assert.equal(hostRes.jsonBody.provider, 'volcengine');
  assert.equal(hostRes.jsonBody.token, 'volc-rt-fixture-key');
  assert.equal(hostRes.jsonBody.model, 'seed-asr-realtime-2.5-261225');
  assert.equal(hostRes.jsonBody.endpoint, 'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime');

  const guestRes = await handlePostSpeechToken(
    makeReq({ memberId: 'guest', env, body: { provider: 'volcengine' } }),
    { store, env },
  );
  assert.equal(guestRes.status, 403);
});

test('Volcengine single API Key mode powers v3 HTTP TTS and Flash ASR without legacy App ID/Token', async () => {
  const env = makeEnv({
    HUB_VOLCENGINE_ASR_API_KEY: 'volc-single-api-key',
    HUB_VOLCENGINE_TTS_VOICE: 'zh_female_vv_uranus_bigtts',
  });
  const store = new MemoryStore();
  assert.equal(getSpeechCapabilities(env).providers.volcengine.configured, true);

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
        assert.equal(url, 'https://openspeech.bytedance.com/api/v3/tts/unidirectional');
        ttsHeaders = init.headers;
        ttsBody = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          async text() {
            return `${JSON.stringify({ code: 0, data: ttsChunk1 })}\n${JSON.stringify({ code: 0, data: ttsChunk2 })}\n${JSON.stringify({ code: 20000000, message: 'OK' })}\n`;
          },
        };
      },
    },
  );
  assert.equal(ttsRes.status, 200);
  assert.equal(ttsHeaders['X-Api-Key'], 'volc-single-api-key');
  assert.equal(ttsHeaders['X-Api-Resource-Id'], 'seed-tts-2.0');
  assert.equal(ttsBody.req_params.speaker, 'zh_female_vv_uranus_bigtts');
  assert.equal(Buffer.from(ttsRes.body).toString('utf8'), 'mp3-part-1-part-2');

  let sttHeaders = null;
  const sttRes = await handlePostSpeechStt(
    makeReq({ memberId: 'owner', env, body: { audioBase64: Buffer.from('RIFFdemo').toString('base64'), provider: 'volcengine' } }),
    {
      store,
      env,
      fetchImpl: async (url, init) => {
        sttHeaders = init.headers;
        return {
          ok: true,
          status: 200,
          async json() { return { result: { text: '单密钥识别成功' } }; },
        };
      },
    },
  );
  assert.equal(sttRes.status, 200);
  assert.equal(sttHeaders['X-Api-Key'], 'volc-single-api-key');
  assert.equal(sttHeaders['X-Api-App-Key'], undefined);
  assert.equal(sttRes.jsonBody.text, '单密钥识别成功');
});

test('SSML helpers validate parameters and escape XML entities', () => {
  assert.equal(escapeXml('<tag attr="1">&\'2\'</tag>'), '&lt;tag attr=&quot;1&quot;&gt;&amp;&apos;2&apos;&lt;/tag&gt;');
  assert.throws(() => buildAzureSsml('hi', { voice: 'bad voice!' }), /voice/i);
  assert.throws(() => buildAzureSsml('hi', { lang: 'invalid' }), /language/i);
});
