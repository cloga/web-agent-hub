'use strict';

const crypto = require('node:crypto');

const MAX_TTS_TEXT_CHARS = 1200;
const MAX_STT_AUDIO_BYTES = 5 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

const DEFAULT_AZURE_TTS_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
const DEFAULT_VOLCENGINE_TTS_FORMAT = 'mp3';
const DEFAULT_STT_CONTENT_TYPE = 'audio/wav; codecs=audio/pcm; samplerate=16000';
const DEFAULT_VOLCENGINE_TTS_ENDPOINT = 'https://openspeech.bytedance.com/api/v1/tts';
const DEFAULT_VOLCENGINE_ASR_ENDPOINT = 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash';

const ALLOWED_OUTPUT_FORMATS = Object.freeze({
  azure: Object.freeze(Object.keys({
    'audio-16khz-32kbitrate-mono-mp3': 1,
    'audio-16khz-64kbitrate-mono-mp3': 1,
    'audio-24khz-48kbitrate-mono-mp3': 1,
    'riff-16khz-16bit-mono-pcm': 1,
    'ogg-16khz-16bit-mono-opus': 1,
  })),
  volcengine: Object.freeze(['mp3', 'wav', 'pcm', 'ogg_opus']),
});

const OUTPUT_FORMAT_ALIASES = Object.freeze({
  opus: Object.freeze({
    azure: 'ogg-16khz-16bit-mono-opus',
    volcengine: 'ogg_opus',
  }),
});

function resolveProviderOutputFormat(outputFormat, provider) {
  const trimmed = String(outputFormat || '').trim();
  if (!trimmed) return '';
  const alias = OUTPUT_FORMAT_ALIASES[trimmed.toLowerCase()];
  if (alias && alias[provider]) return alias[provider];
  return trimmed;
}

const AZURE_FORMAT_CONTENT_TYPE = Object.freeze({
  'audio-16khz-32kbitrate-mono-mp3': 'audio/mpeg',
  'audio-16khz-64kbitrate-mono-mp3': 'audio/mpeg',
  'audio-24khz-48kbitrate-mono-mp3': 'audio/mpeg',
  'riff-16khz-16bit-mono-pcm': 'audio/wav',
  'ogg-16khz-16bit-mono-opus': 'audio/ogg',
});

const VOLCENGINE_FORMAT_CONTENT_TYPE = Object.freeze({ mp3: 'audio/mpeg', wav: 'audio/wav', pcm: 'audio/pcm', ogg_opus: 'audio/ogg' });

const REGION_RE = /^[a-z0-9-]{2,32}$/;
const VOICE_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const LANG_RE = /^[a-z]{2,3}-[A-Z]{2}(?:-[a-zA-Z0-9]+)?$/;
const STYLE_RE = /^[a-zA-Z0-9-]{1,40}$/;
const RATE_RE = /^(?:[+-]?\d{1,3}(?:\.\d+)?%|\d(?:\.\d{1,2})?|x-slow|slow|medium|fast|x-fast|default)$/;
const CONTENT_TYPE_RE = /^[a-zA-Z0-9.+\/-]+(?:\s*;\s*[a-zA-Z0-9._-]+\s*=\s*[a-zA-Z0-9._\/+-]+)*$/;

const fail = (status, code, error) => ({ ok: false, status, code, error });

function parseHttpsUrl(raw, fallback) {
  const value = String(raw || '').trim();
  if (!value) return fallback;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.hostname && !parsed.username && !parsed.password
      ? parsed.toString()
      : '';
  } catch {
    return '';
  }
}

function escapeXml(text) {
  return String(text || '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[ch]));
}

function buildAzureSsml(text, { voice = 'zh-CN-XiaoxiaoNeural', lang = 'zh-CN', style = '', rate = '' } = {}) {
  const safeVoice = String(voice || 'zh-CN-XiaoxiaoNeural').trim();
  const safeLang = String(lang || 'zh-CN').trim();
  const safeStyle = String(style || '').trim();
  const safeRate = String(rate || '').trim();
  if (!VOICE_RE.test(safeVoice)) throw new Error('Invalid Azure Speech voice name.');
  if (!LANG_RE.test(safeLang)) throw new Error('Invalid Azure Speech language tag.');
  if (safeStyle && !STYLE_RE.test(safeStyle)) throw new Error('Invalid Azure Speech style.');
  if (safeRate && !RATE_RE.test(safeRate)) throw new Error('Invalid Azure Speech rate.');

  let body = escapeXml(text);
  if (safeRate) body = `<prosody rate="${safeRate}">${body}</prosody>`;
  if (safeStyle) body = `<mstts:express-as style="${safeStyle}">${body}</mstts:express-as>`;
  const msttsAttr = safeStyle ? ' xmlns:mstts="https://www.w3.org/2001/mstts"' : '';
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis"${msttsAttr} xml:lang="${safeLang}"><voice name="${safeVoice}">${body}</voice></speak>`;
}

function resolveSpeechConfig(env = process.env) {
  const azureKey = String(env.HUB_AZURE_SPEECH_KEY || env.AZURE_SPEECH_KEY || '').trim();
  const rawRegion = String(env.HUB_AZURE_SPEECH_REGION || env.AZURE_SPEECH_REGION || 'eastus').trim().toLowerCase();
  const regionValid = REGION_RE.test(rawRegion);
  const azure = {
    configured: Boolean(azureKey && regionValid),
    key: azureKey,
    region: regionValid ? rawRegion : '',
    defaultVoice: String(env.HUB_AZURE_SPEECH_VOICE || 'zh-CN-XiaoxiaoNeural').trim() || 'zh-CN-XiaoxiaoNeural',
    defaultLanguage: String(env.HUB_AZURE_SPEECH_LANGUAGE || 'zh-CN').trim() || 'zh-CN',
  };

  const volcAppId = String(env.HUB_VOLCENGINE_SPEECH_APP_ID || '').trim();
  const volcToken = String(env.HUB_VOLCENGINE_SPEECH_TOKEN || '').trim();
  const ttsEndpoint = parseHttpsUrl(env.HUB_VOLCENGINE_TTS_URL, DEFAULT_VOLCENGINE_TTS_ENDPOINT);
  const asrEndpoint = parseHttpsUrl(env.HUB_VOLCENGINE_ASR_URL, DEFAULT_VOLCENGINE_ASR_ENDPOINT);
  const volcengine = {
    configured: Boolean(volcAppId && volcToken && ttsEndpoint && asrEndpoint),
    appId: volcAppId,
    token: volcToken,
    ttsCluster: String(env.HUB_VOLCENGINE_SPEECH_CLUSTER || 'volcano_tts').trim() || 'volcano_tts',
    defaultVoice: String(env.HUB_VOLCENGINE_TTS_VOICE || 'zh_female_cancan_mars_bigtts').trim() || 'zh_female_cancan_mars_bigtts',
    ttsEndpoint,
    asrEndpoint,
    asrResourceId: String(env.HUB_VOLCENGINE_ASR_RESOURCE_ID || 'volc.bigasr.auc_turbo').trim() || 'volc.bigasr.auc_turbo',
  };

  const requestedDefault = String(env.HUB_SPEECH_DEFAULT_PROVIDER || 'azure').trim().toLowerCase();
  const preferredPrimary = requestedDefault === 'volcengine' ? 'volcengine' : 'azure';
  const providerOrder = [...new Set([preferredPrimary, 'azure', 'volcengine'])];
  const byName = { azure, volcengine };
  const defaultProvider = providerOrder.find((name) => byName[name].configured) || preferredPrimary;
  return { defaultProvider, providerOrder, azure, volcengine };
}

const SPEECH_VOICE_CATALOG = Object.freeze({
  azure: Object.freeze([
    { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓（温暖自然 · 女）', lang: 'zh-CN' },
    { id: 'zh-CN-XiaoyiNeural', label: '晓伊（活泼亲切 · 女）', lang: 'zh-CN' },
    { id: 'zh-CN-YunxiNeural', label: '云希（阳光青年 · 男）', lang: 'zh-CN' },
    { id: 'zh-CN-YunjianNeural', label: '云健（沉稳解说 · 男）', lang: 'zh-CN' },
    { id: 'zh-CN-YunyangNeural', label: '云扬（专业新闻 · 男）', lang: 'zh-CN' },
    { id: 'zh-CN-XiaochenMultilingualNeural', label: '晓辰（中英双语 · 女）', lang: 'zh-CN' },
    { id: 'zh-CN-XiaoyuMultilingualNeural', label: '晓宇（中英双语 · 女）', lang: 'zh-CN' },
    { id: 'zh-CN-XiaoshuangNeural', label: '晓双（童声可爱 · 女）', lang: 'zh-CN' },
    { id: 'en-US-AvaMultilingualNeural', label: 'Ava（Multilingual · Female）', lang: 'en-US' },
    { id: 'en-US-AndrewMultilingualNeural', label: 'Andrew（Multilingual · Male）', lang: 'en-US' },
  ]),
  volcengine: Object.freeze([
    { id: 'zh_female_cancan_mars_bigtts', label: '灿灿（温暖自然 · 女）', lang: 'zh-CN' },
    { id: 'zh_female_shuangkuaisisi_moon_bigtts', label: '爽快思思（活泼爽朗 · 女）', lang: 'zh-CN' },
    { id: 'zh_male_aojiaobazong_moon_bigtts', label: '傲娇霸总（磁性低沉 · 男）', lang: 'zh-CN' },
    { id: 'zh_male_shaonianzixin_moon_bigtts', label: '少年梓辛（清澈少年 · 男）', lang: 'zh-CN' },
    { id: 'zh_female_linjia_mars_bigtts', label: '邻家女孩（亲切自然 · 女）', lang: 'zh-CN' },
    { id: 'zh_male_wennuanahu_moon_bigtts', label: '温暖阿虎（沉稳温暖 · 男）', lang: 'zh-CN' },
  ]),
});

function getSpeechCapabilities(env = process.env) {
  const { defaultProvider, azure, volcengine } = resolveSpeechConfig(env);
  return {
    ok: true,
    defaultProvider,
    providers: {
      azure: {
        configured: azure.configured,
        region: azure.configured ? azure.region : null,
        defaultVoice: azure.defaultVoice,
        voices: SPEECH_VOICE_CATALOG.azure,
        operations: ['tts', 'stt', 'token'],
      },
      volcengine: {
        configured: volcengine.configured,
        defaultVoice: volcengine.defaultVoice,
        voices: SPEECH_VOICE_CATALOG.volcengine,
        operations: ['tts', 'stt'],
      },
    },
  };
}

function resolveCandidateProviders(provider, config, supportedProviders) {
  const requested = String(provider || 'auto').trim().toLowerCase() || 'auto';
  if (requested !== 'auto' && requested !== 'azure' && requested !== 'volcengine') {
    return { error: fail(400, 'INVALID_PROVIDER', 'Unsupported speech provider.') };
  }
  if (requested !== 'auto' && !supportedProviders.includes(requested)) {
    return { error: fail(400, 'UNSUPPORTED_OPERATION', `Provider '${requested}' does not support this operation.`) };
  }
  if (requested === 'auto') {
    const candidates = config.providerOrder.filter((n) => supportedProviders.includes(n) && config[n].configured);
    return candidates.length > 0
      ? { candidates }
      : { error: fail(503, 'SPEECH_NOT_CONFIGURED', 'No speech provider is configured.') };
  }
  if (!config[requested].configured) {
    return { error: fail(503, 'SPEECH_NOT_CONFIGURED', `Speech provider '${requested}' is not configured.`) };
  }
  return { candidates: [requested] };
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err) {
    throw new Error(err && err.name === 'AbortError' ? 'Upstream speech request timed out.' : 'Upstream speech request failed.');
  } finally {
    clearTimeout(timer);
  }
}

function parseVolcengineSpeedRatio(rate) {
  const raw = String(rate || '').trim();
  if (!raw || !/^\d(?:\.\d{1,2})?$/.test(raw)) return 1.0;
  return Math.min(3.0, Math.max(0.2, Number(raw)));
}

async function synthesizeWithAzure({ text, voice, lang, style, rate, outputFormat }, config, fetchImpl, timeoutMs) {
  const resolvedFormat = resolveProviderOutputFormat(outputFormat, 'azure');
  const format = resolvedFormat && ALLOWED_OUTPUT_FORMATS.azure.includes(resolvedFormat) ? resolvedFormat : DEFAULT_AZURE_TTS_FORMAT;
  const resolvedVoice = voice && /^[a-z]{2,3}-[A-Z]{2}-/i.test(voice) ? voice : config.azure.defaultVoice;
  const ssml = buildAzureSsml(text, {
    voice: resolvedVoice,
    lang: lang || config.azure.defaultLanguage,
    style,
    rate,
  });
  const res = await fetchWithTimeout(fetchImpl, `https://${config.azure.region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': config.azure.key,
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': format,
      'User-Agent': 'web-agent-hub-speech-broker',
    },
    body: ssml,
  }, timeoutMs);
  if (!res || !res.ok) throw new Error(`Azure TTS failed with status ${res ? res.status : 'unknown'}.`);
  const audio = Buffer.from(await res.arrayBuffer());
  if (audio.length === 0) throw new Error('Azure TTS returned empty audio.');
  return { ok: true, provider: 'azure', audio, contentType: AZURE_FORMAT_CONTENT_TYPE[format] || 'audio/mpeg' };
}

async function synthesizeWithVolcengine({ text, voice, rate, outputFormat }, config, fetchImpl, timeoutMs) {
  const resolvedEncoding = resolveProviderOutputFormat(outputFormat, 'volcengine');
  const encoding = resolvedEncoding && ALLOWED_OUTPUT_FORMATS.volcengine.includes(resolvedEncoding)
    ? resolvedEncoding
    : DEFAULT_VOLCENGINE_TTS_FORMAT;
  const resolvedVoice = voice && !/^[a-z]{2,3}-[A-Z]{2}-.*Neural$/i.test(voice)
    ? voice
    : config.volcengine.defaultVoice;
  const payload = {
    app: { appid: config.volcengine.appId, token: config.volcengine.token, cluster: config.volcengine.ttsCluster },
    user: { uid: 'web-agent-hub' },
    audio: { voice_type: resolvedVoice, encoding, speed_ratio: parseVolcengineSpeedRatio(rate) },
    request: { reqid: crypto.randomUUID(), text, operation: 'query' },
  };
  const res = await fetchWithTimeout(fetchImpl, config.volcengine.ttsEndpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer;${config.volcengine.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }, timeoutMs);
  if (!res || !res.ok) throw new Error(`Volcengine TTS failed with status ${res ? res.status : 'unknown'}.`);
  const data = await res.json();
  if (!data || data.code !== 3000 || typeof data.data !== 'string' || !data.data) {
    throw new Error('Volcengine TTS returned an unsuccessful response.');
  }
  const audio = Buffer.from(data.data, 'base64');
  if (audio.length === 0) throw new Error('Volcengine TTS returned empty audio.');
  return { ok: true, provider: 'volcengine', audio, contentType: VOLCENGINE_FORMAT_CONTENT_TYPE[encoding] || 'audio/mpeg' };
}

async function synthesizeSpeech(
  { text, provider = 'auto', voice = '', lang = '', style = '', rate = '', outputFormat = '' } = {},
  { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  const trimmedText = typeof text === 'string' ? text.trim() : '';
  if (!trimmedText) return fail(400, 'INVALID_TEXT', 'Field text must be a non-empty string.');
  if (trimmedText.length > MAX_TTS_TEXT_CHARS) {
    return fail(400, 'TEXT_TOO_LONG', `Field text exceeds maximum length of ${MAX_TTS_TEXT_CHARS} characters.`);
  }

  const safeVoice = String(voice || '').trim();
  const safeLang = String(lang || '').trim();
  const safeStyle = String(style || '').trim();
  const safeRate = String(rate || '').trim();
  const safeFormat = String(outputFormat || '').trim();
  if (safeVoice && !VOICE_RE.test(safeVoice)) return fail(400, 'INVALID_PARAMETER', 'Invalid voice parameter.');
  if (safeLang && !LANG_RE.test(safeLang)) return fail(400, 'INVALID_PARAMETER', 'Invalid lang parameter.');
  if (safeStyle && !STYLE_RE.test(safeStyle)) return fail(400, 'INVALID_PARAMETER', 'Invalid style parameter.');
  if (safeRate && !RATE_RE.test(safeRate)) return fail(400, 'INVALID_PARAMETER', 'Invalid rate parameter.');

  const config = resolveSpeechConfig(env);
  const { candidates, error } = resolveCandidateProviders(provider, config, ['azure', 'volcengine']);
  if (error) return error;

  if (safeFormat) {
    const reqProvider = String(provider || 'auto').trim().toLowerCase() || 'auto';
    const valid = reqProvider === 'auto'
      ? ALLOWED_OUTPUT_FORMATS.azure.includes(resolveProviderOutputFormat(safeFormat, 'azure'))
        || ALLOWED_OUTPUT_FORMATS.volcengine.includes(resolveProviderOutputFormat(safeFormat, 'volcengine'))
      : ALLOWED_OUTPUT_FORMATS[reqProvider].includes(resolveProviderOutputFormat(safeFormat, reqProvider));
    if (!valid) return fail(400, 'INVALID_OUTPUT_FORMAT', 'Unsupported outputFormat.');
  }

  let lastError = 'Speech synthesis failed.';
  for (const candidate of candidates) {
    try {
      return candidate === 'azure'
        ? await synthesizeWithAzure({ text: trimmedText, voice: safeVoice, lang: safeLang, style: safeStyle, rate: safeRate, outputFormat: safeFormat }, config, fetchImpl, timeoutMs)
        : await synthesizeWithVolcengine({ text: trimmedText, voice: safeVoice, rate: safeRate, outputFormat: safeFormat }, config, fetchImpl, timeoutMs);
    } catch (err) {
      lastError = (err && err.message) || 'Speech synthesis failed.';
    }
  }
  return fail(502, 'SPEECH_UPSTREAM_ERROR', lastError);
}

async function transcribeWithAzure({ audioBuffer, contentType, language }, config, fetchImpl, timeoutMs) {
  const lang = language || config.azure.defaultLanguage;
  const endpoint = `https://${config.azure.region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${encodeURIComponent(lang)}&format=detailed`;
  const res = await fetchWithTimeout(fetchImpl, endpoint, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': config.azure.key,
      'Content-Type': contentType,
      Accept: 'application/json',
      'User-Agent': 'web-agent-hub-speech-broker',
    },
    body: audioBuffer,
  }, timeoutMs);
  if (!res || !res.ok) throw new Error(`Azure STT failed with status ${res ? res.status : 'unknown'}.`);
  const data = await res.json();
  const best = Array.isArray(data && data.NBest) && data.NBest.length > 0 ? data.NBest[0] : null;
  const text = String((data && data.DisplayText) ?? (best && best.Display) ?? '').trim();
  const confidence = best && typeof best.Confidence === 'number' && Number.isFinite(best.Confidence) ? best.Confidence : null;
  return { ok: true, provider: 'azure', text, confidence };
}

async function transcribeWithVolcengine({ audioBuffer }, config, fetchImpl, timeoutMs) {
  const res = await fetchWithTimeout(fetchImpl, config.volcengine.asrEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Api-App-Key': config.volcengine.appId,
      'X-Api-Access-Key': config.volcengine.token,
      'X-Api-Resource-Id': config.volcengine.asrResourceId,
      'X-Api-Request-Id': crypto.randomUUID(),
    },
    body: JSON.stringify({
      user: { uid: 'web-agent-hub' },
      audio: { data: audioBuffer.toString('base64') },
      request: { model_name: 'bigmodel' },
    }),
  }, timeoutMs);
  if (!res || !res.ok) throw new Error(`Volcengine ASR failed with status ${res ? res.status : 'unknown'}.`);
  const data = await res.json();
  return { ok: true, provider: 'volcengine', text: String((data && data.result && data.result.text) || '').trim(), confidence: null };
}

async function transcribeSpeech(
  { audioBuffer, contentType = DEFAULT_STT_CONTENT_TYPE, provider = 'auto', language = '' } = {},
  { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
    return fail(400, 'INVALID_AUDIO', 'Audio payload must be a non-empty buffer.');
  }
  if (audioBuffer.length > MAX_STT_AUDIO_BYTES) {
    return fail(413, 'AUDIO_TOO_LARGE', `Audio payload exceeds maximum size of ${MAX_STT_AUDIO_BYTES} bytes.`);
  }
  const safeLang = String(language || '').trim();
  if (safeLang && !LANG_RE.test(safeLang)) return fail(400, 'INVALID_PARAMETER', 'Invalid language parameter.');
  const safeContentType = String(contentType || DEFAULT_STT_CONTENT_TYPE).trim() || DEFAULT_STT_CONTENT_TYPE;
  if (!CONTENT_TYPE_RE.test(safeContentType)) return fail(400, 'INVALID_PARAMETER', 'Invalid contentType parameter.');

  const config = resolveSpeechConfig(env);
  const { candidates, error } = resolveCandidateProviders(provider, config, ['azure', 'volcengine']);
  if (error) return error;

  let lastError = 'Speech transcription failed.';
  for (const candidate of candidates) {
    try {
      return candidate === 'azure'
        ? await transcribeWithAzure({ audioBuffer, contentType: safeContentType, language: safeLang }, config, fetchImpl, timeoutMs)
        : await transcribeWithVolcengine({ audioBuffer }, config, fetchImpl, timeoutMs);
    } catch (err) {
      lastError = (err && err.message) || 'Speech transcription failed.';
    }
  }
  return fail(502, 'SPEECH_UPSTREAM_ERROR', lastError);
}

async function issueSpeechToken(
  { provider = 'azure' } = {},
  { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  const config = resolveSpeechConfig(env);
  const { candidates, error } = resolveCandidateProviders(provider, config, ['azure']);
  if (error) return error;

  try {
    const res = await fetchWithTimeout(fetchImpl, `https://${config.azure.region}.api.cognitive.microsoft.com/sts/v1.0/issueToken`, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': config.azure.key,
        'Content-Length': '0',
        'User-Agent': 'web-agent-hub-speech-broker',
      },
    }, timeoutMs);
    if (!res || !res.ok) {
      return fail(502, 'SPEECH_UPSTREAM_ERROR', `Azure Speech token request failed with status ${res ? res.status : 'unknown'}.`);
    }
    const token = String(await res.text()).trim();
    if (!token) return fail(502, 'SPEECH_UPSTREAM_ERROR', 'Azure Speech returned an empty token.');
    return { ok: true, provider: candidates[0], token, region: config.azure.region, expiresInSeconds: 600 };
  } catch (err) {
    return fail(502, 'SPEECH_UPSTREAM_ERROR', (err && err.message) || 'Azure Speech token request failed.');
  }
}

module.exports = {
  MAX_TTS_TEXT_CHARS,
  MAX_STT_AUDIO_BYTES,
  ALLOWED_OUTPUT_FORMATS,
  escapeXml,
  buildAzureSsml,
  resolveSpeechConfig,
  getSpeechCapabilities,
  synthesizeSpeech,
  transcribeSpeech,
  issueSpeechToken,
};
