'use strict';

const net = require('node:net');

const DEFAULT_VOLCENGINE_REALTIME_ASR_ENDPOINT = 'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime';
const DEFAULT_VOLCENGINE_REALTIME_ASR_MODEL = 'seed-asr-realtime-2.0';
const DEFAULT_VOLCENGINE_TTS3_HTTP_BASE = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech';
const DEFAULT_VOLCENGINE_TTS3_WS_BASE = 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech';
const DEFAULT_VOLCENGINE_TTS3_MODEL = 'doubao-seed-tts-3.0';
const DEFAULT_VOLCENGINE_TTS3_VOICE = 'multi_female_tuanzi_v3_uranus_bigtts';
const DEFAULT_AZURE_SPEECH_VOICE = 'zh-CN-XiaoxiaoNeural';

const VOLCENGINE_ALLOWED_EXACT_HOSTS = Object.freeze(['openspeech.bytedance.com']);
const VOLCENGINE_ALLOWED_HOST_SUFFIXES = Object.freeze(['.bytedance.com', '.volces.com', '.volcengine.com']);
const FORBIDDEN_VISION_EXACT_HOSTS = Object.freeze(['localhost', 'home.arpa', 'localdomain']);
const FORBIDDEN_VISION_HOST_SUFFIXES = Object.freeze([
  '.localhost',
  '.local',
  '.internal',
  '.lan',
  '.home.arpa',
  '.localdomain',
]);
const DNS_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const VOLCENGINE_REALTIME_MODELS = Object.freeze([
  Object.freeze({
    id: 'seed-asr-realtime-2.0',
    label: 'seed-asr-realtime-2.0（标准转写 · ¥1/小时）',
    supportsSmartMode: false,
  }),
  Object.freeze({
    id: 'seed-asr-realtime-2.5-261225',
    label: 'seed-asr-realtime-2.5-261225（支持智能整理）',
    supportsSmartMode: true,
  }),
]);

const SPEECH_VOICE_CATALOG = Object.freeze({
  azure: Object.freeze([
    Object.freeze({ id: 'zh-CN-XiaoxiaoNeural', label: '晓晓（温暖自然 · 女）', lang: 'zh-CN', gender: 'female' }),
    Object.freeze({ id: 'zh-CN-XiaoyiNeural', label: '晓伊（活泼亲切 · 女）', lang: 'zh-CN', gender: 'female' }),
    Object.freeze({ id: 'zh-CN-XiaochenNeural', label: '晓辰（沉稳知性 · 女）', lang: 'zh-CN', gender: 'female' }),
    Object.freeze({ id: 'zh-CN-YunxiNeural', label: '云希（阳光青年 · 男）', lang: 'zh-CN', gender: 'male' }),
    Object.freeze({ id: 'zh-CN-YunjianNeural', label: '云健（沉稳解说 · 男）', lang: 'zh-CN', gender: 'male' }),
    Object.freeze({ id: 'zh-CN-YunyangNeural', label: '云扬（专业新闻 · 男）', lang: 'zh-CN', gender: 'male' }),
    Object.freeze({ id: 'zh-CN-YunzeNeural', label: '云泽（醇厚叙述 · 男）', lang: 'zh-CN', gender: 'male' }),
    Object.freeze({ id: 'zh-CN-XiaochenMultilingualNeural', label: '晓辰（中英双语 · 女）', lang: 'zh-CN', gender: 'female' }),
    Object.freeze({ id: 'zh-CN-XiaoyuMultilingualNeural', label: '晓宇（中英双语 · 女）', lang: 'zh-CN', gender: 'female' }),
    Object.freeze({ id: 'zh-CN-XiaoshuangNeural', label: '晓双（童声可爱 · 女）', lang: 'zh-CN', gender: 'female' }),
    Object.freeze({ id: 'en-US-AvaMultilingualNeural', label: 'Ava（Multilingual · Female）', lang: 'en-US', gender: 'female' }),
    Object.freeze({ id: 'en-US-AndrewMultilingualNeural', label: 'Andrew（Multilingual · Male）', lang: 'en-US', gender: 'male' }),
  ]),
  volcengine: Object.freeze([
    Object.freeze({ id: 'multi_female_tuanzi_v3_uranus_bigtts', label: '团子 3.0（双向流式 · 甜美自然 · 女）', lang: 'zh-CN', gender: 'female' }),
    Object.freeze({ id: 'multi_female_wenrouxiaoya_v3_uranus_bigtts', label: '温柔小雅 3.0（双向流式 · 温柔亲切 · 女）', lang: 'zh-CN', gender: 'female' }),
    Object.freeze({ id: 'multi_female_wenroushunv_v3_uranus_bigtts', label: '温柔淑女 3.0（双向流式 · 知性大方 · 女）', lang: 'zh-CN', gender: 'female' }),
    Object.freeze({ id: 'multi_male_taocheng_v3_uranus_bigtts', label: '小天 3.0（双向流式 · 清朗自然 · 男）', lang: 'zh-CN', gender: 'male' }),
    Object.freeze({ id: 'multi_male_yangguangqingnian_v3_uranus_bigtts', label: '阳光青年 3.0（双向流式 · 阳光活力 · 男）', lang: 'zh-CN', gender: 'male' }),
    Object.freeze({ id: 'multi_female_chunribu_v3_uranus_bigtts', label: '春日部姐姐 3.0（双向流式 · 活泼陪聊 · 女）', lang: 'zh-CN', gender: 'female' }),
    Object.freeze({ id: 'multi_male_kailangdidi_v3_uranus_bigtts', label: '开朗弟弟 3.0（双向流式 · 开朗少年 · 男）', lang: 'zh-CN', gender: 'male' }),
    Object.freeze({ id: 'multi_male_jamie_v3_uranus_bigtts', label: 'Jamie 3.0（双向流式 · 美式英语 · 男）', lang: 'en-US', gender: 'male' }),
  ]),
});

const CAPABILITY_DOMAINS = Object.freeze({
  'speech.capabilities': Object.freeze({
    id: 'speech.capabilities',
    modality: 'speech',
    transport: 'http',
    bounded: true,
    route: 'GET /api/speech/capabilities',
    providers: Object.freeze(['azure', 'volcengine']),
  }),
  'speech.tts': Object.freeze({
    id: 'speech.tts',
    modality: 'speech',
    transport: 'http',
    bounded: true,
    route: 'POST /api/speech/tts',
    providers: Object.freeze(['azure', 'volcengine']),
  }),
  'speech.stt': Object.freeze({
    id: 'speech.stt',
    modality: 'speech',
    transport: 'http',
    bounded: true,
    route: 'POST /api/speech/stt',
    providers: Object.freeze(['azure']),
  }),
  'speech.token': Object.freeze({
    id: 'speech.token',
    modality: 'speech',
    transport: 'direct_edge_token',
    bounded: true,
    route: 'POST /api/speech/token',
    providers: Object.freeze(['azure', 'volcengine']),
    volcengineAudience: 'authorized_speech_gateway_only',
  }),
  'vision.analyze': Object.freeze({
    id: 'vision.analyze',
    modality: 'vision',
    transport: 'http',
    bounded: true,
    route: 'POST /api/capabilities/vision/analyze',
    providers: Object.freeze(['openai-compatible']),
  }),
});

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function isAllowedVolcengineHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h || net.isIP(h) !== 0 || isLoopbackHost(h)) return false;
  if (!DNS_HOSTNAME_RE.test(h)) return false;
  if (VOLCENGINE_ALLOWED_EXACT_HOSTS.includes(h)) return true;
  return VOLCENGINE_ALLOWED_HOST_SUFFIXES.some((suffix) => h.endsWith(suffix) && h.length > suffix.length);
}

function parseVolcengineRealtimeUrl(
  raw,
  fallback = DEFAULT_VOLCENGINE_REALTIME_ASR_ENDPOINT,
  { allowLoopbackWs = false } = {},
) {
  const value = String(raw || '').trim();
  if (!value) return fallback;
  try {
    const u = new URL(value);
    if (!u.hostname || u.username || u.password) return '';
    if (u.protocol === 'wss:' && isAllowedVolcengineHostname(u.hostname)) return u.toString();
    if (allowLoopbackWs === true && u.protocol === 'ws:' && isLoopbackHost(u.hostname)) return u.toString();
    return '';
  } catch {
    return '';
  }
}

function parseVolcengineHttpsUrl(
  raw,
  fallback = DEFAULT_VOLCENGINE_TTS3_HTTP_BASE,
  { allowLoopbackHttp = false } = {},
) {
  const value = String(raw || '').trim();
  if (!value) return fallback;
  try {
    const u = new URL(value);
    if (!u.hostname || u.username || u.password) return '';
    if (u.protocol === 'https:' && isAllowedVolcengineHostname(u.hostname)) return u.toString();
    if (allowLoopbackHttp === true && u.protocol === 'http:' && isLoopbackHost(u.hostname)) return u.toString();
    return '';
  } catch {
    return '';
  }
}

function isPublicVisionHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h || h.length > 253) return false;
  if (net.isIP(h) !== 0 || isLoopbackHost(h)) return false;
  if (!DNS_HOSTNAME_RE.test(h)) return false;
  if (FORBIDDEN_VISION_EXACT_HOSTS.includes(h)) return false;
  if (FORBIDDEN_VISION_HOST_SUFFIXES.some((suffix) => h.endsWith(suffix))) return false;
  const tld = h.slice(h.lastIndexOf('.') + 1);
  if (tld.length < 2 || /^\d+$/.test(tld)) return false;
  return true;
}

function parseVisionBaseUrl(raw, { allowLoopbackHttp = false } = {}) {
  const value = String(raw || '').trim();
  if (!value) return '';
  try {
    const u = new URL(value);
    if (!u.hostname || u.username || u.password || u.search || u.hash) return '';
    const schemeEnd = value.indexOf('://');
    if (schemeEnd !== -1) {
      const afterScheme = value.slice(schemeEnd + 3);
      const pathStart = afterScheme.search(/[/?#\\]/);
      const authority = pathStart === -1 ? afterScheme : afterScheme.slice(0, pathStart);
      if (authority.includes('@')) return '';
    }
    const normalized = u.toString().replace(/\/+$/, '');
    if (u.protocol === 'https:' && isPublicVisionHostname(u.hostname)) return normalized;
    if (allowLoopbackHttp === true && u.protocol === 'http:' && isLoopbackHost(u.hostname)) return normalized;
    return '';
  } catch {
    return '';
  }
}

function isVolcengineTts3Voice(voice) {
  return /_v3_uranus_/i.test(String(voice || '').trim());
}

function resolveVolcengineTts3Voice(voice, fallback = DEFAULT_VOLCENGINE_TTS3_VOICE) {
  const clean = String(voice || '').trim();
  if (isVolcengineTts3Voice(clean)) return clean;
  const cleanFallback = String(fallback || '').trim();
  return isVolcengineTts3Voice(cleanFallback) ? cleanFallback : DEFAULT_VOLCENGINE_TTS3_VOICE;
}

function inferTtsProviderFromVoice(voice) {
  const clean = String(voice || '').trim();
  if (!clean) return '';
  if (SPEECH_VOICE_CATALOG.azure.some((v) => v.id === clean) || /^[a-z]{2,3}-[A-Z]{2}-.*Neural$/i.test(clean)) {
    return 'azure';
  }
  if (SPEECH_VOICE_CATALOG.volcengine.some((v) => v.id === clean) || /bigtts/i.test(clean) || /^(?:BV\d+|(?:zh|multi)_(?:female|male)_)/i.test(clean)) {
    return 'volcengine';
  }
  return '';
}

function getCapabilityVaultCatalog() {
  return {
    speech: {
      azure: {
        defaultVoice: DEFAULT_AZURE_SPEECH_VOICE,
        voices: SPEECH_VOICE_CATALOG.azure.map((v) => ({ id: v.id, label: v.label, lang: v.lang, gender: v.gender })),
      },
      volcengine: {
        defaultVoice: DEFAULT_VOLCENGINE_TTS3_VOICE,
        defaultRealtimeModel: DEFAULT_VOLCENGINE_REALTIME_ASR_MODEL,
        voices: SPEECH_VOICE_CATALOG.volcengine.map((v) => ({ id: v.id, label: v.label, lang: v.lang, gender: v.gender })),
        realtimeModels: VOLCENGINE_REALTIME_MODELS.map((m) => ({ id: m.id, label: m.label, supportsSmartMode: m.supportsSmartMode })),
      },
    },
    capabilities: CAPABILITY_DOMAINS,
  };
}

module.exports = {
  CAPABILITY_DOMAINS,
  DEFAULT_AZURE_SPEECH_VOICE,
  DEFAULT_VOLCENGINE_REALTIME_ASR_ENDPOINT,
  DEFAULT_VOLCENGINE_REALTIME_ASR_MODEL,
  DEFAULT_VOLCENGINE_TTS3_HTTP_BASE,
  DEFAULT_VOLCENGINE_TTS3_WS_BASE,
  DEFAULT_VOLCENGINE_TTS3_MODEL,
  DEFAULT_VOLCENGINE_TTS3_VOICE,
  VOLCENGINE_ALLOWED_EXACT_HOSTS,
  VOLCENGINE_ALLOWED_HOST_SUFFIXES,
  VOLCENGINE_REALTIME_MODELS,
  SPEECH_VOICE_CATALOG,
  isLoopbackHost,
  isAllowedVolcengineHostname,
  isPublicVisionHostname,
  parseVolcengineRealtimeUrl,
  parseVolcengineHttpsUrl,
  parseVisionBaseUrl,
  isVolcengineTts3Voice,
  resolveVolcengineTts3Voice,
  inferTtsProviderFromVoice,
  getCapabilityVaultCatalog,
};
