'use strict';

const dns = require('node:dns');
const net = require('node:net');

const DEFAULT_VOLCENGINE_REALTIME_ASR_ENDPOINT = 'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime';
const DEFAULT_VOLCENGINE_REALTIME_ASR_MODEL = 'seed-asr-realtime-2.5-261225';
const DEPRECATED_VOLCENGINE_REALTIME_MODELS = new Set(['seed-asr-realtime-2.0']);
const DEFAULT_VOLCENGINE_TTS3_HTTP_BASE = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech';
const DEFAULT_VOLCENGINE_TTS3_WS_BASE = 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech';
const DEFAULT_VOLCENGINE_TTS3_MODEL = 'doubao-seed-tts-3.0';
const DEFAULT_VOLCENGINE_TTS3_VOICE = 'multi_female_tuanzi_v3_uranus_bigtts';
const DEFAULT_AZURE_SPEECH_VOICE = 'zh-CN-XiaoxiaoNeural';

const VOLCENGINE_ALLOWED_EXACT_HOSTS = Object.freeze(['openspeech.bytedance.com']);
const VOLCENGINE_ALLOWED_HOST_SUFFIXES = Object.freeze(['.bytedance.com', '.volces.com', '.volcengine.com']);
const FORBIDDEN_VISION_EXACT_HOSTS = Object.freeze(['localhost', 'home.arpa', 'localdomain', 'metadata.goog', 'metadata.google.internal']);
const FORBIDDEN_VISION_HOST_SUFFIXES = Object.freeze([
  '.localhost',
  '.local',
  '.internal',
  '.lan',
  '.home.arpa',
  '.localdomain',
  '.metadata.goog',
]);
const DNS_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const VOLCENGINE_REALTIME_MODELS = Object.freeze([
  Object.freeze({
    id: 'seed-asr-realtime-2.5-261225',
    label: 'seed-asr-realtime-2.5-261225（支持主说话人降噪 / 智能整理）',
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

function isPrivateOrReservedIpv4(ip) {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function expandIpv6Groups(rawIp) {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  let work = ip;
  const lastColon = work.lastIndexOf(':');
  if (lastColon !== -1 && work.slice(lastColon + 1).includes('.')) {
    const v4 = work.slice(lastColon + 1).split('.').map((n) => Number(n));
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    work = `${work.slice(0, lastColon)}:${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = work.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) return null;
  const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  const groups = full.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : -1));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

function isPrivateOrReservedIp(rawIp) {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const ver = net.isIP(ip);
  if (ver === 4) return isPrivateOrReservedIpv4(ip);
  if (ver !== 6) return true;
  const g = expandIpv6Groups(ip);
  if (!g) return true;
  const isAllZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  // Unspecified (::), Loopback (::1), IPv4-compatible/mapped (::ffff:0:0/96)
  if (isAllZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
  if (isAllZeroPrefix && (g[5] === 0xffff || g[5] === 0)) {
    const v4 = `${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`;
    return isPrivateOrReservedIpv4(v4);
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const v4 = `${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`;
    return isPrivateOrReservedIpv4(v4);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true; // Deprecated site-local
  if ((g[0] & 0xff00) === 0xff00) return true; // Multicast ff00::/8
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // Documentation 2001:db8::/32
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // Discard 100::/64
  return false;
}

async function verifyVisionHostnameDns(hostname, { lookupImpl = dns.promises.lookup, allowLoopbackHttp = false } = {}) {
  const cleanHost = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!cleanHost) return { ok: false, reason: 'invalid_hostname' };
  if (allowLoopbackHttp === true && isLoopbackHost(cleanHost)) {
    return { ok: true, addresses: [{ address: cleanHost === '::1' ? '::1' : '127.0.0.1', family: cleanHost === '::1' ? 6 : 4 }] };
  }
  if (!isPublicVisionHostname(cleanHost)) return { ok: false, reason: 'untrusted_hostname' };
  if (typeof lookupImpl !== 'function') return { ok: false, reason: 'dns_unavailable' };
  let resolved;
  try {
    resolved = await lookupImpl(cleanHost, { all: true, verbatim: true });
  } catch {
    return { ok: false, reason: 'dns_lookup_failed' };
  }
  const list = Array.isArray(resolved)
    ? resolved
    : (resolved && typeof resolved === 'object' && resolved.address ? [resolved] : []);
  if (list.length === 0) return { ok: false, reason: 'dns_empty' };
  const valid = [];
  for (const entry of list) {
    const addr = String(entry?.address || '').trim();
    if (!addr || isPrivateOrReservedIp(addr)) {
      return { ok: false, reason: 'private_or_reserved_ip', address: addr };
    }
    valid.push({ address: addr, family: entry?.family === 6 || net.isIP(addr) === 6 ? 6 : 4 });
  }
  return { ok: true, addresses: valid };
}

function parseVisionBaseUrl(raw, { allowLoopbackHttp = false } = {}) {
  const value = String(raw || '').trim();
  if (!value || value.includes('?') || value.includes('#')) return '';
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
    const cleanPath = u.pathname.replace(/\/+$/, '');
    const normalized = `${u.origin}${cleanPath}`;
    if (u.protocol === 'https:' && (!u.port || u.port === '443') && isPublicVisionHostname(u.hostname)) {
      return normalized;
    }
    if (allowLoopbackHttp === true && u.protocol === 'http:' && isLoopbackHost(u.hostname)) {
      return normalized;
    }
    return '';
  } catch {
    return '';
  }
}

function resolveVolcengineRealtimeModel(model, fallback = DEFAULT_VOLCENGINE_REALTIME_ASR_MODEL) {
  const clean = String(model || '').trim();
  if (clean && !DEPRECATED_VOLCENGINE_REALTIME_MODELS.has(clean.toLowerCase())) return clean;
  const cleanFallback = String(fallback || '').trim();
  return (cleanFallback && !DEPRECATED_VOLCENGINE_REALTIME_MODELS.has(cleanFallback.toLowerCase()))
    ? cleanFallback
    : DEFAULT_VOLCENGINE_REALTIME_ASR_MODEL;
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
  isPrivateOrReservedIp,
  verifyVisionHostnameDns,
  parseVolcengineRealtimeUrl,
  parseVolcengineHttpsUrl,
  parseVisionBaseUrl,
  isVolcengineTts3Voice,
  resolveVolcengineTts3Voice,
  resolveVolcengineRealtimeModel,
  inferTtsProviderFromVoice,
  getCapabilityVaultCatalog,
};
