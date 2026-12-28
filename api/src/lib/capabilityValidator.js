'use strict';

const crypto = require('node:crypto');
const {
  DEFAULT_VALIDATION_TIMEOUT_MS,
  MAX_WS_BUFFER_BYTES,
  DEFAULT_VOLCENGINE_REALTIME_ASR_ENDPOINT,
  DEFAULT_VOLCENGINE_REALTIME_ASR_MODEL,
  DEFAULT_VOLCENGINE_TTS_V3_ENDPOINT,
  isAllowedVolcengineHostname,
  parseVolcengineRealtimeUrl,
  parseVolcengineHttpsUrl,
  sanitizeSnippet,
  extractNetworkError,
  extractJsonErrorFields,
  probeVolcengineRealtimeWs,
} = require('./volcengineRealtimeProbe');

const DEFAULT_VOLCENGINE_TTS_VOICE = 'zh_female_cancan_mars_bigtts';
const DEFAULT_VOLCENGINE_TTS3_HTTP_BASE = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech';
const isVolcengineTts3Voice = (voice) => /_v3_uranus_/i.test(String(voice || '').trim());

const REGION_RE = /^[a-z0-9-]{2,32}$/;
const VOICE_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const LANG_RE = /^[a-z]{2,3}-[A-Z]{2}(?:-[a-zA-Z0-9]+)?$/;
const MODEL_RE = /^[a-zA-Z0-9._-]{2,80}$/;

function checkMaskedSecrets(incomingFields, secretFields) {
  if (!incomingFields || typeof incomingFields !== 'object') return null;
  for (const field of secretFields || []) {
    if (!Object.prototype.hasOwnProperty.call(incomingFields, field)) continue;
    const raw = incomingFields[field];
    if (raw === undefined || raw === null) continue;
    if (String(raw).includes('****')) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_SECRET_MASKED',
        error: '检测到脱敏掩码（****），请粘贴完整密钥，或留空以保留已保存密钥。',
      };
    }
  }
  return null;
}

function makeAbortError(timeoutMs) {
  const err = new Error(`Request timed out after ${timeoutMs}ms`);
  err.name = 'AbortError';
  return err;
}

function readTextWithAbort(res, signal, timeoutMs) {
  if (!res || typeof res.text !== 'function') return Promise.resolve('');
  if (signal.aborted) return Promise.reject(makeAbortError(timeoutMs));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(makeAbortError(timeoutMs));
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(() => res.text())
      .then(
        (text) => { signal.removeEventListener('abort', onAbort); resolve(String(text || '')); },
        (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
      );
  });
}

async function fetchTextWithAbort(fetchImpl, url, init, timeoutMs) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_VALIDATION_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(makeAbortError(ms)), ms);
  try {
    const res = await fetchImpl(url, { ...init, redirect: 'error', signal: controller.signal });
    const text = await readTextWithAbort(res, controller.signal, ms);
    return { res, status: Number(res?.status || 0), ok: Boolean(res?.ok), text };
  } finally {
    clearTimeout(timer);
  }
}

async function validateAzureSpeech(fields, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_VALIDATION_TIMEOUT_MS, now = Date.now() } = {}) {
  const key = String(fields?.key || '').trim();
  const region = String(fields?.region || '').trim().toLowerCase();
  const defaultVoice = String(fields?.defaultVoice || '').trim();
  const defaultLanguage = String(fields?.defaultLanguage || '').trim();

  if (!key) {
    return { ok: false, status: 400, code: 'INVALID_FIELDS', error: '请填写 Azure Speech 密钥（key）。' };
  }
  if (!region || !REGION_RE.test(region)) {
    return { ok: false, status: 400, code: 'INVALID_FIELDS', error: '请填写有效的 Azure Speech 区域（region，例如 eastus、eastasia）。' };
  }
  if (defaultVoice && !VOICE_RE.test(defaultVoice)) {
    return { ok: false, status: 400, code: 'INVALID_FIELDS', error: '默认语音（defaultVoice）格式无效。' };
  }
  if (defaultLanguage && !LANG_RE.test(defaultLanguage)) {
    return { ok: false, status: 400, code: 'INVALID_FIELDS', error: '默认语言（defaultLanguage）格式无效（例如 zh-CN）。' };
  }

  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_VALIDATION_TIMEOUT_MS;
  const url = `https://${region}.api.cognitive.microsoft.com/sts/v1.0/issueToken`;

  let status;
  let rawBody;
  try {
    const fetched = await fetchTextWithAbort(fetchImpl, url, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': key,
        'Content-Length': '0',
        'User-Agent': 'web-agent-hub-capability-validator',
      },
    }, ms);
    status = fetched.status;
    rawBody = fetched.text;
  } catch (err) {
    const { code, detail } = extractNetworkError(err, ms);
    const msg = `Azure Speech 验真网络失败（${code}）：${detail}，未覆盖已保存配置。`;
    return {
      ok: false,
      status: 422,
      code: 'CREDENTIAL_VALIDATION_FAILED',
      error: msg,
      checks: { sts: { ok: false, code, status: 0, region, message: msg } },
    };
  }

  if (status === 200 && String(rawBody).trim().length > 0) {
    return {
      ok: true,
      verified: {
        ok: true,
        checkedAt: new Date(now).toISOString(),
        capabilities: { realtimeAsr: true, stt: true, tts: true },
        checks: {
          sts: {
            ok: true,
            code: 'OK',
            status: 200,
            region,
            message: `Azure Speech (${region}) STS 鉴权通过`,
          },
        },
      },
    };
  }

  if (status === 401 || status === 403) {
    const msg = `Azure Speech 验真失败（HTTP ${status}）：密钥无效或与区域「${region}」不匹配（注意不要将火山引擎等其他平台的 Key 填入 Azure），未覆盖已保存配置。`;
    return {
      ok: false,
      status: 422,
      code: 'CREDENTIAL_VALIDATION_FAILED',
      error: msg,
      checks: { sts: { ok: false, code: `HTTP_${status}`, status, region, message: msg } },
    };
  }

  if (status === 200) {
    const msg = 'Azure Speech 验真失败（HTTP 200）：STS 返回了空 Token，未覆盖已保存配置。';
    return {
      ok: false,
      status: 422,
      code: 'CREDENTIAL_VALIDATION_FAILED',
      error: msg,
      checks: { sts: { ok: false, code: 'EMPTY_TOKEN', status: 200, region, message: msg } },
    };
  }

  const { detail } = extractJsonErrorFields(rawBody, [key]);
  const msg = `Azure Speech 验真失败（HTTP ${status || 'unknown'}）${detail ? `：${detail}` : ''}，未覆盖已保存配置。`;
  return {
    ok: false,
    status: 422,
    code: 'CREDENTIAL_VALIDATION_FAILED',
    error: msg,
    checks: { sts: { ok: false, code: `HTTP_${status || 'UNKNOWN'}`, status, region, message: msg } },
  };
}

function formatVolcengineTtsError(code, detail, status) {
  const cleanCode = String(code || '').trim();
  if (cleanCode === '45000030') {
    return `未开通火山大模型 TTS 资源权限（45000030）${detail ? `：${detail}` : ''}`;
  }
  if (cleanCode) {
    return `火山 v3 TTS 返回错误（${cleanCode}）${detail ? `：${detail}` : ''}`;
  }
  return `火山 v3 TTS 验真失败（HTTP ${status || 'unknown'}）${detail ? `：${detail}` : ''}`;
}

async function probeVolcengineV3Tts({
  apiKey,
  voice = DEFAULT_VOLCENGINE_TTS_VOICE,
  endpoint = DEFAULT_VOLCENGINE_TTS_V3_ENDPOINT,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_VALIDATION_TIMEOUT_MS,
  allowLoopbackHttp = false,
} = {}) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_VALIDATION_TIMEOUT_MS;
  const useTts3 = isVolcengineTts3Voice(voice);
  const rawTargetUrl = useTts3
    ? (endpoint && endpoint !== DEFAULT_VOLCENGINE_TTS_V3_ENDPOINT
      ? `${String(endpoint).replace(/\/+$/, '')}/${encodeURIComponent(voice)}/streaming`
      : `${DEFAULT_VOLCENGINE_TTS3_HTTP_BASE}/${encodeURIComponent(voice)}/streaming`)
    : endpoint;
  const ttsUrl = parseVolcengineHttpsUrl(
    rawTargetUrl,
    useTts3 ? `${DEFAULT_VOLCENGINE_TTS3_HTTP_BASE}/${encodeURIComponent(voice)}/streaming` : DEFAULT_VOLCENGINE_TTS_V3_ENDPOINT,
    { allowLoopbackHttp },
  );
  if (!ttsUrl) {
    return {
      ok: false,
      code: 'INVALID_ENDPOINT',
      status: 0,
      voice,
      message: '火山 v3 TTS 地址无效（仅允许火山引擎 https:// 域名）',
    };
  }
  const resourceId = /_uranus_|_v2_/i.test(voice) ? 'seed-tts-2.0' : 'seed-tts-1.0';
  const payload = useTts3
    ? {
        model_id: 'doubao-seed-tts-3.0',
        text: '测试',
        language_code: 'zh',
        output_format: { format: 'mp3', sample_rate: 24000, bit_rate: 64000 },
      }
    : {
        user: { uid: 'web-agent-hub-probe' },
        req_params: {
          text: '测试',
          speaker: voice,
          audio_params: { format: 'mp3', sample_rate: 24000 },
        },
      };

  let ok;
  let status;
  let rawText;
  try {
    const reqHeaders = useTts3
      ? {
          'X-Api-Key': apiKey,
          'X-Request-Id': crypto.randomUUID(),
          'Content-Type': 'application/json',
        }
      : {
          'X-Api-Key': apiKey,
          'X-Api-Resource-Id': resourceId,
          'X-Api-Request-Id': crypto.randomUUID(),
          'Content-Type': 'application/json',
        };
    const fetched = await fetchTextWithAbort(fetchImpl, ttsUrl, {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify(payload),
    }, ms);
    ok = fetched.ok;
    status = fetched.status;
    rawText = fetched.text;
  } catch (err) {
    const { code, detail } = extractNetworkError(err, ms);
    return {
      ok: false,
      code,
      status: 0,
      voice,
      message: `火山 v3 TTS 网络失败（${code}）：${detail}`,
    };
  }

  if (!ok) {
    const { upstreamCode, detail } = extractJsonErrorFields(rawText, [apiKey]);
    const code = upstreamCode || `HTTP_${status || 'UNKNOWN'}`;
    return {
      ok: false,
      code,
      status,
      voice,
      message: formatVolcengineTtsError(upstreamCode, detail, status),
    };
  }

  let audioBytes = 0;
  for (const line of String(rawText || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const jsonText = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
    if (!jsonText) continue;
    let obj;
    try { obj = JSON.parse(jsonText); } catch { continue; }
    if (obj && (obj.event === 'error' || obj.error)) {
      const errObj = obj.error && typeof obj.error === 'object' ? obj.error : obj;
      const codeStr = String(errObj.code || errObj.type || 'SPEECH_UPSTREAM_ERROR').trim();
      const detail = sanitizeSnippet(errObj.message || '', [apiKey], 200);
      return {
        ok: false,
        code: codeStr,
        status,
        voice,
        message: formatVolcengineTtsError(codeStr, detail, status),
      };
    }
    const rawCode = obj?.header?.code ?? obj?.code;
    if (rawCode !== undefined && rawCode !== null && rawCode !== '' && Number(rawCode) !== 0 && Number(rawCode) !== 20000000) {
      const codeStr = String(rawCode).trim();
      const detail = sanitizeSnippet(obj?.header?.message || obj?.message || '', [apiKey], 200);
      return {
        ok: false,
        code: codeStr,
        status,
        voice,
        message: formatVolcengineTtsError(codeStr, detail, status),
      };
    }
    const b64Audio = typeof obj?.audio === 'string' && obj.audio.trim()
      ? obj.audio.trim()
      : (typeof obj?.data === 'string' && obj.data.trim() ? obj.data.trim() : '');
    if (b64Audio) {
      const buf = Buffer.from(b64Audio, 'base64');
      audioBytes += buf.length;
    }
  }

  if (audioBytes > 0) {
    return {
      ok: true,
      code: 'OK',
      status,
      voice,
      message: `火山 v3 TTS（${voice}）测试通过`,
    };
  }

  return {
    ok: false,
    code: 'EMPTY_AUDIO',
    status,
    voice,
    message: '火山 v3 TTS 未返回有效音频数据',
  };
}

async function validateVolcengineSpeech(
  fields,
  {
    fetchImpl = globalThis.fetch,
    wsProbeImpl = probeVolcengineRealtimeWs,
    timeoutMs = DEFAULT_VALIDATION_TIMEOUT_MS,
    ttsV3Endpoint = DEFAULT_VOLCENGINE_TTS_V3_ENDPOINT,
    allowLoopbackWs = false,
    now = Date.now(),
  } = {},
) {
  const apiKey = String(fields?.apiKey || '').trim();
  if (!apiKey) {
    return { ok: false, status: 400, code: 'INVALID_FIELDS', error: '请填写火山豆包语音 API Key（apiKey）。' };
  }

  const rawEndpoint = String(fields?.realtimeEndpoint || '').trim();
  const endpoint = parseVolcengineRealtimeUrl(
    rawEndpoint,
    DEFAULT_VOLCENGINE_REALTIME_ASR_ENDPOINT,
    { allowLoopbackWs },
  );
  if (!endpoint) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_FIELDS',
      error: '实时 ASR 地址（realtimeEndpoint）必须是允许的火山引擎 wss:// 地址（openspeech.bytedance.com / *.bytedance.com / *.volces.com / *.volcengine.com）。',
    };
  }

  const rawModel = String(fields?.realtimeModel || '').trim();
  if (rawModel && !MODEL_RE.test(rawModel)) {
    return { ok: false, status: 400, code: 'INVALID_FIELDS', error: '实时 ASR 模型（realtimeModel）格式无效。' };
  }
  const model = rawModel || DEFAULT_VOLCENGINE_REALTIME_ASR_MODEL;

  const rawVoice = String(fields?.defaultVoice || '').trim();
  if (rawVoice && !VOICE_RE.test(rawVoice)) {
    return { ok: false, status: 400, code: 'INVALID_FIELDS', error: '默认音色（defaultVoice）格式无效。' };
  }
  const voice = rawVoice || DEFAULT_VOLCENGINE_TTS_VOICE;

  const [realtimeAsr, tts] = await Promise.all([
    Promise.resolve()
      .then(() => wsProbeImpl({ apiKey, endpoint, model, timeoutMs, allowLoopbackWs }))
      .catch((err) => {
        const { code, detail } = extractNetworkError(err, timeoutMs);
        return { ok: false, code, status: 0, model, message: `豆包实时 ASR 验真异常（${code}）：${detail}` };
      }),
    probeVolcengineV3Tts({ apiKey, voice, endpoint: ttsV3Endpoint, fetchImpl, timeoutMs, allowLoopbackHttp: allowLoopbackWs }),
  ]);

  if (!realtimeAsr?.ok && !tts?.ok) {
    return {
      ok: false,
      status: 422,
      code: 'CREDENTIAL_VALIDATION_FAILED',
      error: `火山豆包密钥验真失败，实时 ASR 与 TTS 均不可用，未覆盖已保存配置：实时 ASR：${realtimeAsr?.message || '失败'}；TTS：${tts?.message || '失败'}`,
      checks: { realtimeAsr, tts },
    };
  }

  return {
    ok: true,
    verified: {
      ok: true,
      checkedAt: new Date(now).toISOString(),
      capabilities: {
        realtimeAsr: Boolean(realtimeAsr?.ok),
        tts: Boolean(tts?.ok),
      },
      checks: { realtimeAsr, tts },
    },
  };
}

async function validateCapabilityKey(keyId, fields, options = {}) {
  if (keyId === 'azure_speech') {
    return validateAzureSpeech(fields, options);
  }
  if (keyId === 'volcengine_speech') {
    return validateVolcengineSpeech(fields, options);
  }
  return { ok: true, verified: null };
}

module.exports = {
  DEFAULT_VALIDATION_TIMEOUT_MS,
  MAX_WS_BUFFER_BYTES,
  DEFAULT_VOLCENGINE_REALTIME_ASR_ENDPOINT,
  DEFAULT_VOLCENGINE_REALTIME_ASR_MODEL,
  DEFAULT_VOLCENGINE_TTS_V3_ENDPOINT,
  DEFAULT_VOLCENGINE_TTS_VOICE,
  isAllowedVolcengineHostname,
  parseVolcengineRealtimeUrl,
  parseVolcengineHttpsUrl,
  checkMaskedSecrets,
  sanitizeSnippet,
  probeVolcengineRealtimeWs,
  probeVolcengineV3Tts,
  validateAzureSpeech,
  validateVolcengineSpeech,
  validateCapabilityKey,
};
