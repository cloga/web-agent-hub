'use strict';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_SPEAKERS = 4;
const MIN_MAX_SPEAKERS = 2;
const MAX_MAX_SPEAKERS = 8;

const CJK_END_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]$/;
const CJK_START_RE = /^[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
const VAULT_HINT = '请前往「设置 → 云能力密钥」检查并重新验真语音密钥配置。';

const REGION_RE = /^[a-z0-9-]{2,32}$/;
const VOICE_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const LANG_RE = /^[a-z]{2,3}-[A-Z]{2}(?:-[a-zA-Z0-9]+)?$/;
const STYLE_RE = /^[a-zA-Z0-9-]{1,40}$/;
const RATE_RE = /^(?:[+-]?\d{1,3}(?:\.\d+)?%|\d(?:\.\d{1,2})?|x-slow|slow|medium|fast|x-fast|default)$/;
const CONTENT_TYPE_RE = /^[a-zA-Z0-9.+\/-]+(?:\s*;\s*[a-zA-Z0-9._-]+\s*=\s*[a-zA-Z0-9._\/+-]+)*$/;

const ALLOWED_OUTPUT_FORMATS = Object.freeze({
  azure: Object.freeze([
    'audio-16khz-32kbitrate-mono-mp3',
    'audio-16khz-64kbitrate-mono-mp3',
    'audio-24khz-48kbitrate-mono-mp3',
    'riff-16khz-16bit-mono-pcm',
    'ogg-16khz-16bit-mono-opus',
  ]),
  volcengine: Object.freeze(['mp3', 'wav', 'pcm', 'ogg_opus']),
});

const OUTPUT_FORMAT_ALIASES = Object.freeze({
  opus: Object.freeze({
    azure: 'ogg-16khz-16bit-mono-opus',
    volcengine: 'ogg_opus',
  }),
  wav: Object.freeze({
    azure: 'riff-16khz-16bit-mono-pcm',
    volcengine: 'wav',
  }),
});

const AZURE_FORMAT_CONTENT_TYPE = Object.freeze({
  'audio-16khz-32kbitrate-mono-mp3': 'audio/mpeg',
  'audio-16khz-64kbitrate-mono-mp3': 'audio/mpeg',
  'audio-24khz-48kbitrate-mono-mp3': 'audio/mpeg',
  'riff-16khz-16bit-mono-pcm': 'audio/wav',
  'ogg-16khz-16bit-mono-opus': 'audio/ogg',
});

const VOLCENGINE_FORMAT_CONTENT_TYPE = Object.freeze({
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  pcm: 'audio/pcm',
  ogg_opus: 'audio/ogg',
});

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
    { id: 'zh_female_vv_uranus_bigtts', label: 'Vivi 2.0（自然双语 · 女）', lang: 'zh-CN' },
  ]),
});

class SpeechBrokerError extends Error {
  constructor(message, { status = 502, code = 'SPEECH_UPSTREAM_ERROR', provider = '', upstreamStatus = null, hint = '' } = {}) {
    super(message);
    this.name = 'SpeechBrokerError';
    this.status = status;
    this.code = code;
    this.provider = provider;
    this.upstreamStatus = upstreamStatus;
    this.hint = hint;
  }
}

const fail = (status, code, error, extra = {}) => ({
  ok: false,
  status,
  code,
  error,
  ...(extra.provider ? { provider: extra.provider } : {}),
  ...(extra.upstreamStatus !== undefined && extra.upstreamStatus !== null ? { upstreamStatus: extra.upstreamStatus } : {}),
  ...(extra.hint ? { hint: extra.hint } : {}),
});

function sanitizeUpstreamText(raw, secrets = [], maxLen = 300) {
  let text = String(raw || '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  for (const secret of secrets) {
    const s = String(secret || '').trim();
    if (s.length >= 4 && text.includes(s)) {
      text = text.split(s).join('[REDACTED]');
    }
  }
  return text.slice(0, maxLen);
}

function parseErrorJson(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed);
    if (obj && typeof obj === 'object') return obj;
  } catch { /* try SSE/NDJSON line */ }
  for (const line of trimmed.split(/\r?\n/)) {
    const part = line.trim();
    if (!part) continue;
    const jsonText = part.startsWith('data:') ? part.slice(5).trim() : part;
    if (!jsonText) continue;
    try {
      const obj = JSON.parse(jsonText);
      if (obj && typeof obj === 'object') return obj;
    } catch { /* continue */ }
  }
  return null;
}

async function readUpstreamErrorDetail(res, secrets = []) {
  const rawText = typeof res?.text === 'function' ? await res.text().catch(() => '') : '';
  const bounded = String(rawText || '').slice(0, 1200);
  const obj = parseErrorJson(bounded);
  if (obj) {
    const upstreamCode = String(obj.header?.code ?? obj.error?.code ?? obj.code ?? '').trim();
    const msg = obj.header?.message ?? obj.error?.message ?? obj.Message ?? obj.message ?? '';
    const detail = sanitizeUpstreamText(msg, secrets, 300);
    if (upstreamCode || detail) return { upstreamCode, detail };
  }
  return { upstreamCode: '', detail: sanitizeUpstreamText(bounded, secrets, 300) };
}

function hintForUpstreamStatus(status, provider) {
  const label = provider === 'volcengine' ? '火山豆包' : 'Azure Speech';
  if (status === 401 || status === 403) {
    return `${label} 鉴权失败，请前往「设置 → 云能力密钥」检查并重新验真密钥与区域配置。`;
  }
  if (status === 429) {
    return `${label} 上游限流（HTTP 429），请稍后重试。`;
  }
  return `请检查 ${label} 上游服务状态，或在「设置 → 云能力密钥」中测试密钥连通性。`;
}

function errorToFailResult(err, fallback, defaultProvider = '') {
  if (err instanceof SpeechBrokerError) {
    return fail(err.status || 502, err.code || 'SPEECH_UPSTREAM_ERROR', err.message || fallback, {
      provider: err.provider || defaultProvider,
      upstreamStatus: err.upstreamStatus,
      hint: err.hint,
    });
  }
  return fail(502, 'SPEECH_UPSTREAM_ERROR', (err && err.message) || fallback, {
    ...(defaultProvider ? { provider: defaultProvider } : {}),
    hint: VAULT_HINT,
  });
}

function parseHttpsUrl(raw, fallback) {
  const { parseVolcengineHttpsUrl } = require('./volcengineRealtimeProbe');
  return parseVolcengineHttpsUrl(raw, fallback, { allowLoopbackHttp: false });
}

function raceWithAbort(promise, signal, timeoutMs) {
  if (signal.aborted) {
    const err = new Error(`Request timed out after ${timeoutMs}ms`);
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const err = new Error(`Request timed out after ${timeoutMs}ms`);
      err.name = 'AbortError';
      reject(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (val) => { signal.removeEventListener('abort', onAbort); resolve(val); },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
    );
  });
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs, { provider = '' } = {}, consumeResponse = null) {
  const controller = new AbortController();
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => {
    const err = new Error(`Request timed out after ${ms}ms`);
    err.name = 'AbortError';
    controller.abort(err);
  }, ms);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, { ...init, redirect: 'error', signal: controller.signal });
    if (typeof consumeResponse === 'function') {
      return await raceWithAbort(consumeResponse(res, controller.signal), controller.signal, ms);
    }
    return res;
  } catch (err) {
    if (err instanceof SpeechBrokerError) throw err;
    if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR' || err.cause?.name === 'AbortError')) {
      throw new SpeechBrokerError(`上游语音服务请求超时（${ms}ms）`, {
        status: 502,
        code: 'SPEECH_UPSTREAM_TIMEOUT',
        provider,
        upstreamStatus: 0,
        hint: '上游语音服务响应超时，请稍后重试或检查网络连接。',
      });
    }
    const netCode = String(err?.cause?.code || err?.code || '').trim();
    const netMsg = sanitizeUpstreamText(err?.cause?.message || err?.message || 'network error', [], 200);
    const detail = netCode && !netMsg.includes(netCode) ? `${netCode}: ${netMsg}` : (netMsg || netCode || 'network error');
    throw new SpeechBrokerError(`上游语音服务网络失败（${detail}）`, {
      status: 502,
      code: netCode || 'SPEECH_NETWORK_ERROR',
      provider,
      upstreamStatus: 0,
      hint: '请检查上游语音服务网络连通性或 DNS 配置。',
    });
  } finally {
    clearTimeout(timer);
  }
}

function resolveProviderOutputFormat(outputFormat, provider) {
  const trimmed = String(outputFormat || '').trim();
  if (!trimmed) return '';
  const alias = OUTPUT_FORMAT_ALIASES[trimmed.toLowerCase()];
  return alias && alias[provider] ? alias[provider] : trimmed;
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

function parseVolcengineSpeedRatio(rate) {
  const raw = String(rate || '').trim();
  if (!raw || !/^\d(?:\.\d{1,2})?$/.test(raw)) return 1.0;
  return Math.min(3.0, Math.max(0.2, Number(raw)));
}

function inferTtsProviderFromVoice(voice) {
  const clean = String(voice || '').trim();
  if (!clean) return '';
  if (SPEECH_VOICE_CATALOG.azure.some((v) => v.id === clean) || /^[a-z]{2,3}-[A-Z]{2}-.*Neural$/i.test(clean)) {
    return 'azure';
  }
  if (SPEECH_VOICE_CATALOG.volcengine.some((v) => v.id === clean) || /bigtts/i.test(clean) || /^(?:BV\d+|zh_(?:female|male)_)/i.test(clean)) {
    return 'volcengine';
  }
  return '';
}

function clampMaxSpeakers(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_MAX_SPEAKERS;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_MAX_SPEAKERS;
  return Math.min(MAX_MAX_SPEAKERS, Math.max(MIN_MAX_SPEAKERS, Math.trunc(n)));
}

function parseNonNegativeMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function joinSegmentText(a, b) {
  if (!a) return b;
  if (!b) return a;
  return CJK_END_RE.test(a) && CJK_START_RE.test(b) ? `${a}${b}` : `${a} ${b}`;
}

function normalizeSpeakerSegments(rawSegments, fallbackText = '') {
  const speakerMap = new Map();
  const segments = [];
  if (Array.isArray(rawSegments)) {
    for (const item of rawSegments) {
      if (!item || typeof item !== 'object') continue;
      const segText = String(item.text || '').trim();
      if (!segText) continue;
      const rawSpeaker = item.speaker !== undefined && item.speaker !== null ? String(item.speaker).trim() : '';
      let speaker = '';
      if (rawSpeaker) {
        if (!speakerMap.has(rawSpeaker)) speakerMap.set(rawSpeaker, String(speakerMap.size + 1));
        speaker = speakerMap.get(rawSpeaker);
      }
      const startMs = parseNonNegativeMs(item.startMs);
      const endMs = parseNonNegativeMs(item.endMs);
      segments.push({
        speaker,
        text: segText,
        ...(startMs !== null ? { startMs } : {}),
        ...(endMs !== null ? { endMs } : {}),
      });
    }
  }

  const joined = segments.reduce((acc, s) => joinSegmentText(acc, s.text), '').trim();
  const text = String(fallbackText || '').trim() || joined;
  const speakerCount = speakerMap.size;

  let formattedText = text;
  if (speakerCount > 1) {
    const merged = [];
    for (const seg of segments) {
      const last = merged[merged.length - 1];
      if (last && last.speaker === seg.speaker) {
        last.text = joinSegmentText(last.text, seg.text);
      } else {
        merged.push({ speaker: seg.speaker, text: seg.text });
      }
    }
    formattedText = merged
      .map((m) => (m.speaker ? `[说话人${m.speaker}] ${m.text}` : m.text))
      .join('\n');
  }

  return { text, segments, speakerCount, formattedText };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_SPEAKERS,
  VAULT_HINT,
  REGION_RE,
  VOICE_RE,
  LANG_RE,
  STYLE_RE,
  RATE_RE,
  CONTENT_TYPE_RE,
  ALLOWED_OUTPUT_FORMATS,
  AZURE_FORMAT_CONTENT_TYPE,
  VOLCENGINE_FORMAT_CONTENT_TYPE,
  SPEECH_VOICE_CATALOG,
  SpeechBrokerError,
  fail,
  sanitizeUpstreamText,
  readUpstreamErrorDetail,
  hintForUpstreamStatus,
  errorToFailResult,
  parseHttpsUrl,
  fetchWithTimeout,
  resolveProviderOutputFormat,
  escapeXml,
  buildAzureSsml,
  parseVolcengineSpeedRatio,
  inferTtsProviderFromVoice,
  clampMaxSpeakers,
  parseNonNegativeMs,
  normalizeSpeakerSegments,
};
