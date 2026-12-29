import net from 'node:net';

export const DEFAULT_VOLCENGINE_REALTIME_URL =
  'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime';
export const DEFAULT_VOLCENGINE_REALTIME_MODEL = 'seed-asr-realtime-2.5-261225';
const DEPRECATED_VOLCENGINE_REALTIME_MODELS = new Set(['seed-asr-realtime-2.0']);
export const VOLCENGINE_REALTIME_MODELS = Object.freeze([
  'seed-asr-realtime-2.5-261225',
]);

export function resolveVolcengineRealtimeModel(model, fallback = DEFAULT_VOLCENGINE_REALTIME_MODEL) {
  const clean = String(model || '').trim();
  if (clean && !DEPRECATED_VOLCENGINE_REALTIME_MODELS.has(clean.toLowerCase())) return clean;
  const cleanFallback = String(fallback || '').trim();
  return (cleanFallback && !DEPRECATED_VOLCENGINE_REALTIME_MODELS.has(cleanFallback.toLowerCase()))
    ? cleanFallback
    : DEFAULT_VOLCENGINE_REALTIME_MODEL;
}

const VOLCENGINE_NOISE_SUPPRESSION_MODEL_RE = /^seed-asr-realtime-(?:2\.[5-9]|[3-9]\.\d+)/i;

export function supportsVolcengineNoiseSuppression(model) {
  return VOLCENGINE_NOISE_SUPPRESSION_MODEL_RE.test(String(model || '').trim());
}

export const DEFAULT_VOLCENGINE_TTS3_WS_BASE = 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech';
export const DEFAULT_VOLCENGINE_TTS3_HTTP_BASE = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech';
export const DEFAULT_VOLCENGINE_TTS3_MODEL = 'doubao-seed-tts-3.0';
export const DEFAULT_VOLCENGINE_TTS3_VOICE = 'multi_female_tuanzi_v3_uranus_bigtts';

export const VOLCENGINE_ALLOWED_EXACT_HOSTS = Object.freeze(['openspeech.bytedance.com']);
export const VOLCENGINE_ALLOWED_HOST_SUFFIXES = Object.freeze(['.bytedance.com', '.volces.com', '.volcengine.com']);
const DNS_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function isLoopbackHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

export function isTrustedVolcengineHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || net.isIP(host) !== 0 || isLoopbackHost(host)) return false;
  if (!DNS_HOSTNAME_RE.test(host)) return false;
  if (VOLCENGINE_ALLOWED_EXACT_HOSTS.includes(host)) return true;
  return VOLCENGINE_ALLOWED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
}

export function parseTrustedVolcengineRealtimeUrl(
  rawUrl,
  { fallback = DEFAULT_VOLCENGINE_REALTIME_URL, allowLoopbackWs = false } = {},
) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return fallback;
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    return '';
  }
  if (parsed.username || parsed.password || !parsed.hostname) return '';
  if (parsed.protocol === 'wss:' && isTrustedVolcengineHost(parsed.hostname)) {
    return parsed.toString();
  }
  if (allowLoopbackWs === true && parsed.protocol === 'ws:' && isLoopbackHost(parsed.hostname)) {
    return parsed.toString();
  }
  return '';
}

export function parseTrustedVolcengineTts3WsBase(rawUrl, { allowLoopbackWs = false } = {}) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return DEFAULT_VOLCENGINE_TTS3_WS_BASE;
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    return '';
  }
  if (parsed.username || parsed.password || !parsed.hostname) return '';
  if (parsed.protocol === 'wss:' && isTrustedVolcengineHost(parsed.hostname)) {
    return parsed.toString().replace(/\/+$/, '');
  }
  if (allowLoopbackWs === true && parsed.protocol === 'ws:' && isLoopbackHost(parsed.hostname)) {
    return parsed.toString().replace(/\/+$/, '');
  }
  return '';
}

export function parseTrustedVolcengineTts3HttpBase(rawUrl, { allowLoopbackHttp = false } = {}) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return DEFAULT_VOLCENGINE_TTS3_HTTP_BASE;
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    return '';
  }
  if (parsed.username || parsed.password || !parsed.hostname) return '';
  if (parsed.protocol === 'https:' && isTrustedVolcengineHost(parsed.hostname)) {
    return parsed.toString().replace(/\/+$/, '');
  }
  if (allowLoopbackHttp === true && parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) {
    return parsed.toString().replace(/\/+$/, '');
  }
  return '';
}

export function isVolcengineTts3Voice(voice) {
  return /_v3_uranus_/i.test(String(voice || '').trim());
}

export function resolveVolcengineTts3Voice(voice, fallback = DEFAULT_VOLCENGINE_TTS3_VOICE) {
  const clean = String(voice || '').trim();
  if (isVolcengineTts3Voice(clean)) return clean;
  const cleanFallback = String(fallback || '').trim();
  return isVolcengineTts3Voice(cleanFallback) ? cleanFallback : DEFAULT_VOLCENGINE_TTS3_VOICE;
}
