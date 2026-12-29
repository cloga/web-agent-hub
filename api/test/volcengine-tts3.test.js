'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const origLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return origLoad.apply(this, arguments);
};
const { handlePostSpeechToken } = require('../src/functions/speech');
Module._load = origLoad;

const { MemoryStore } = require('../src/lib/store');
const { encryptFields } = require('../src/lib/capabilityVault');
const {
  SPEECH_VOICE_CATALOG,
  DEFAULT_VOLCENGINE_TTS3_VOICE,
  inferTtsProviderFromVoice,
  isVolcengineTts3Voice,
  resolveVolcengineTts3Voice,
} = require('../src/lib/speechBrokerHelpers');
const { synthesizeSpeech, issueSpeechToken } = require('../src/lib/speechBroker');
const { probeVolcengineV3Tts } = require('../src/lib/capabilityValidator');

test('SPEECH_VOICE_CATALOG and helpers expose Volcengine 3.0 voices only and normalize legacy voice IDs', () => {
  assert.equal(DEFAULT_VOLCENGINE_TTS3_VOICE, 'multi_female_tuanzi_v3_uranus_bigtts');
  assert.equal(isVolcengineTts3Voice('multi_female_tuanzi_v3_uranus_bigtts'), true);
  assert.equal(isVolcengineTts3Voice('zh_female_cancan_mars_bigtts'), false);
  assert.equal(resolveVolcengineTts3Voice('multi_male_taocheng_v3_uranus_bigtts'), 'multi_male_taocheng_v3_uranus_bigtts');
  assert.equal(resolveVolcengineTts3Voice('zh_female_cancan_mars_bigtts'), DEFAULT_VOLCENGINE_TTS3_VOICE);
  assert.equal(resolveVolcengineTts3Voice('zh_female_vv_uranus_bigtts'), DEFAULT_VOLCENGINE_TTS3_VOICE);
  assert.equal(inferTtsProviderFromVoice('multi_female_tuanzi_v3_uranus_bigtts'), 'volcengine');
  assert.equal(inferTtsProviderFromVoice('multi_male_taocheng_v3_uranus_bigtts'), 'volcengine');
  assert.equal(inferTtsProviderFromVoice('zh_female_cancan_mars_bigtts'), 'volcengine');
  assert.equal(SPEECH_VOICE_CATALOG.volcengine.length, 8);
  assert.ok(SPEECH_VOICE_CATALOG.volcengine.every((v) => isVolcengineTts3Voice(v.id)));
});

test('issueSpeechToken and POST /api/speech/token route forward custom tts3WsEndpoint and tts3HttpEndpoint', async () => {
  const customWs = 'wss://voice.cn-shanghai.volces.com/api/v3/text-to-speech';
  const customHttp = 'https://voice.cn-shanghai.volces.com/api/v3/text-to-speech';
  const res = await issueSpeechToken(
    { provider: 'volcengine' },
    {
      env: {
        HUB_VOLCENGINE_API_KEY: 'test-volc-key',
        HUB_VOLCENGINE_TTS3_WS_URL: customWs,
        HUB_VOLCENGINE_TTS3_HTTP_URL: customHttp,
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.tts3WsEndpoint, customWs);
  assert.equal(res.tts3HttpEndpoint, customHttp);

  const vaultSecret = 'test-vault-secret-0123456789abcdef';
  const store = new MemoryStore();
  await store.saveDeviceRegistry(undefined, {
    devices: {
      'stackchan-alpha': {
        deviceId: 'stackchan-alpha',
        hostId: 'host-alpha',
        kind: 'stackchan',
        authorizedGrant: { memberId: 'owner', allowedSessionId: 's_demo_1', toolPolicy: 'safe_readonly' },
      },
    },
  });
  await store.saveCapabilityVault(undefined, {
    keys: {
      volcengine_speech: {
        keyId: 'volcengine_speech',
        encrypted: encryptFields({ apiKey: 'test-volc-key', realtimeModel: 'seed-asr-realtime-2.0' }, vaultSecret),
        updatedAt: '2026-12-29T00:00:00.000Z',
        updatedBy: 'owner',
        verified: {
          ok: true,
          checkedAt: '2026-12-29T00:00:00.000Z',
          capabilities: { realtimeAsr: true, tts: true },
        },
      },
    },
  });
  const fakeReq = {
    headers: new Headers({ 'content-type': 'application/json', 'x-hub-host-token': 'host-secret' }),
    json: async () => ({ provider: 'volcengine' }),
    text: async () => JSON.stringify({ provider: 'volcengine' }),
  };
  const httpRes = await handlePostSpeechToken(fakeReq, {
    store,
    env: {
      HUB_VAULT_KEY: vaultSecret,
      HUB_MEMBERS_JSON: JSON.stringify([{ memberId: 'owner', role: 'owner', allowedHosts: ['*'] }]),
      HUB_HOST_TOKENS_JSON: JSON.stringify({ 'host-alpha': 'host-secret' }),
      HUB_VOLCENGINE_TTS3_WS_URL: customWs,
      HUB_VOLCENGINE_TTS3_HTTP_URL: customHttp,
    },
  });
  assert.equal(httpRes.status, 200);
  const body = httpRes.jsonBody || JSON.parse(httpRes.body);
  assert.equal(body.tts3WsEndpoint, customWs);
  assert.equal(body.tts3HttpEndpoint, customHttp);
});

test('synthesizeSpeech routes 3.0 voices to voice.cn-beijing.volces.com HTTP streaming and wraps wav', async () => {
  const calls = [];
  const rawPcm = Buffer.alloc(640, 0x12);
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), headers: opts.headers, body: JSON.parse(opts.body) });
    return {
      ok: true,
      status: 200,
      text: async () => `{"event":"ready"}\n{"event":"audio","audio":"${rawPcm.toString('base64')}"}\n{"event":"final","reason":"TTS_STREAM_FINAL_REASON_CLOSED"}\n`,
    };
  };

  const wavRes = await synthesizeSpeech(
    { text: '你好团子', provider: 'auto', voice: 'multi_female_tuanzi_v3_uranus_bigtts', outputFormat: 'wav', rate: '+10%' },
    { env: { HUB_VOLCENGINE_API_KEY: 'test-volc-key' }, fetchImpl },
  );
  assert.equal(wavRes.ok, true);
  assert.equal(wavRes.provider, 'volcengine');
  assert.equal(wavRes.contentType, 'audio/wav');
  assert.equal(wavRes.audio.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wavRes.audio.length, 44 + rawPcm.length);
  assert.equal(calls[0].url, 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming');
  assert.equal(calls[0].body.model_id, 'doubao-seed-tts-3.0');
  assert.deepEqual(calls[0].body.output_format, { format: 'pcm', sample_rate: 16000 });
  assert.equal(calls[0].body.voice_settings.speed, 1.1);

  const opusRes = await synthesizeSpeech(
    { text: '你好', provider: 'volcengine', voice: 'multi_female_tuanzi_v3_uranus_bigtts', outputFormat: 'opus' },
    { env: { HUB_VOLCENGINE_API_KEY: 'test-volc-key' }, fetchImpl },
  );
  assert.equal(opusRes.ok, true);
  assert.equal(opusRes.contentType, 'audio/ogg');
  assert.deepEqual(calls[1].body.output_format, { format: 'ogg_opus', sample_rate: 48000, bit_rate: 64000 });
});

test('probeVolcengineV3Tts validates 3.0 voices against 3.0 HTTP streaming and surfaces error events', async () => {
  let calledUrl = '';
  const okRes = await probeVolcengineV3Tts({
    apiKey: 'k',
    voice: 'multi_female_tuanzi_v3_uranus_bigtts',
    fetchImpl: async (url) => {
      calledUrl = String(url);
      return {
        ok: true,
        status: 200,
        text: async () => `{"event":"audio","audio":"${Buffer.alloc(64, 0x01).toString('base64')}"}\n`,
      };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(calledUrl, 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming');

  const errRes = await probeVolcengineV3Tts({
    apiKey: 'k',
    voice: 'multi_female_tuanzi_v3_uranus_bigtts',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => '{"event":"error","error":{"code":"forbidden","message":"voice not granted"}}\n',
    }),
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.code, 'forbidden');
  assert.match(errRes.message, /voice not granted/);
});
