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

const {
  DEFAULT_VOLCENGINE_TTS3_HTTP_BASE,
  DEFAULT_VOLCENGINE_TTS3_VOICE: DEFAULT_VOLCENGINE_TTS_VOICE,
  isVolcengineTts3Voice,
  resolveVolcengineTts3Voice,
  resolveVolcengineRealtimeModel,
  parseVisionBaseUrl,
  verifyVisionHostnameDns,
} = require('./capabilityRegistry');

const REGION_RE = /^[a-z0-9-]{2,32}$/;
const VOICE_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const LANG_RE = /^[a-z]{2,3}-[A-Z]{2}(?:-[a-zA-Z0-9]+)?$/;
const MODEL_RE = /^[a-zA-Z0-9._-]{2,80}$/;
const VISION_MODEL_RE = /^[a-zA-Z0-9._:/-]{2,120}$/;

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
  endpoint = DEFAULT_VOLCENGINE_TTS3_HTTP_BASE,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_VALIDATION_TIMEOUT_MS,
  allowLoopbackHttp = false,
} = {}) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_VALIDATION_TIMEOUT_MS;
  const resolvedVoice = resolveVolcengineTts3Voice(voice);
  const rawBase = String(endpoint || '').trim().replace(/\/+$/, '');
  const rawTargetUrl = rawBase
    ? (/\/streaming$/i.test(rawBase) ? rawBase : `${rawBase}/${encodeURIComponent(resolvedVoice)}/streaming`)
    : `${DEFAULT_VOLCENGINE_TTS3_HTTP_BASE}/${encodeURIComponent(resolvedVoice)}/streaming`;
  const ttsUrl = parseVolcengineHttpsUrl(
    rawTargetUrl,
    `${DEFAULT_VOLCENGINE_TTS3_HTTP_BASE}/${encodeURIComponent(resolvedVoice)}/streaming`,
    { allowLoopbackHttp },
  );
  if (!ttsUrl) {
    return {
      ok: false,
      code: 'INVALID_ENDPOINT',
      status: 0,
      voice: resolvedVoice,
      message: '火山 3.0 TTS 地址无效（仅允许火山引擎 https:// 域名）',
    };
  }
  const payload = {
    model_id: 'doubao-seed-tts-3.0',
    text: '测试',
    language_code: 'zh',
    output_format: { format: 'mp3', sample_rate: 24000, bit_rate: 64000 },
  };

  let ok;
  let status;
  let rawText;
  try {
    const fetched = await fetchTextWithAbort(fetchImpl, ttsUrl, {
      method: 'POST',
      headers: {
        'X-Api-Key': apiKey,
        'X-Request-Id': crypto.randomUUID(),
        'Content-Type': 'application/json',
      },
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
      voice: resolvedVoice,
      message: `火山 3.0 TTS 网络失败（${code}）：${detail}`,
    };
  }

  if (!ok) {
    const { upstreamCode, detail } = extractJsonErrorFields(rawText, [apiKey]);
    const code = upstreamCode || `HTTP_${status || 'UNKNOWN'}`;
    return {
      ok: false,
      code,
      status,
      voice: resolvedVoice,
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
        voice: resolvedVoice,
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
        voice: resolvedVoice,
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
      voice: resolvedVoice,
      message: `火山 3.0 TTS（${resolvedVoice}）测试通过`,
    };
  }

  return {
    ok: false,
    code: 'EMPTY_AUDIO',
    status,
    voice: resolvedVoice,
    message: '火山 3.0 TTS 未返回有效音频数据',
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
  const model = resolveVolcengineRealtimeModel(rawModel);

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

async function validateVolcengineBilling(
  fields,
  {
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_VALIDATION_TIMEOUT_MS,
    now = Date.now(),
  } = {},
) {
  const accessKeyId = String(fields?.accessKeyId || '').trim();
  const secretAccessKey = String(fields?.secretAccessKey || '').trim();
  if (!accessKeyId || !secretAccessKey) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_FIELDS',
      error: '请填写火山引擎 AccessKey ID（accessKeyId）和 SecretAccessKey（secretAccessKey）。',
    };
  }

  const rawBudget = String(fields?.dailyBudget || '').trim();
  if (rawBudget) {
    const budgetNum = Number(rawBudget);
    if (!Number.isFinite(budgetNum) || budgetNum <= 0 || budgetNum > 1_000_000) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_FIELDS',
        error: '日预算告警阈值（dailyBudget）须为大于 0 的数字（单位 CNY）。',
      };
    }
  }

  const { queryVolcengineDailyCosts } = require('./volcengineCostTelemetry');
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_VALIDATION_TIMEOUT_MS;
  const signal = AbortSignal.timeout(ms);
  try {
    await queryVolcengineDailyCosts(
      { accessKeyId, secretAccessKey },
      { days: 1, nowMs: now, fetchImpl, signal, limit: 1, maxPages: 1 },
    );
    const billingApi = { ok: true, code: 'OK', status: 200, message: '费用中心 OpenAPI 鉴权通过' };
    return {
      ok: true,
      verified: {
        ok: true,
        checkedAt: new Date(now).toISOString(),
        capabilities: { billingApi: true },
        checks: { billingApi },
      },
    };
  } catch (err) {
    const errCode = String(err?.code || 'UPSTREAM_ERROR');
    const upstreamCode = String(err?.upstreamCode || '');
    const httpStatus = Number(err?.httpStatus || 0);
    let message = '火山引擎费用中心接口验证失败，请检查网络或密钥。';
    if (errCode === 'AUTH_ERROR') {
      message = `火山引擎 AK/SK 鉴权或权限失败（${upstreamCode || httpStatus || '403'}），请确认 AK/SK 正确且已授予 BillingCenterReadOnlyAccess 只读权限。`;
    } else if (errCode === 'RATE_LIMITED') {
      message = '火山引擎费用中心接口触发限流（429），请稍后重试。';
    } else if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
      message = `连接火山引擎费用中心超时（>${ms}ms），请稍后重试。`;
    }
    const billingApi = { ok: false, code: upstreamCode || errCode, status: httpStatus, message };
    return {
      ok: false,
      status: 422,
      code: 'CREDENTIAL_VALIDATION_FAILED',
      error: message,
      checks: { billingApi },
    };
  }
}

async function validateVisionModel(
  fields,
  {
    allowLoopbackHttp = false,
    lookupImpl,
    now = Date.now(),
  } = {},
) {
  const apiKey = String(fields?.apiKey || '').trim();
  if (!apiKey || /[\x00-\x1f\x7f]/.test(apiKey)) {
    const message = '请填写有效的视觉理解模型 API Key（apiKey）。';
    return {
      ok: false,
      status: 422,
      code: 'INVALID_VISION_CONFIG',
      error: message,
      checks: { apiKey: { ok: false, code: 'INVALID_API_KEY', message } },
    };
  }

  const rawBaseUrl = String(fields?.baseUrl || '').trim();
  const baseUrl = parseVisionBaseUrl(rawBaseUrl, { allowLoopbackHttp: allowLoopbackHttp === true });
  if (!baseUrl) {
    const message = '视觉模型接口地址（baseUrl）必须是公开的 https://（443 端口）域名（禁止 IP、内网、localhost、嵌入式凭据、查询参数及片段）。';
    return {
      ok: false,
      status: 422,
      code: 'INVALID_VISION_BASE_URL',
      error: message,
      checks: { baseUrl: { ok: false, code: 'UNTRUSTED_BASE_URL', message } },
    };
  }

  const dnsCheck = await verifyVisionHostnameDns(new URL(baseUrl).hostname, {
    ...(typeof lookupImpl === 'function' ? { lookupImpl } : {}),
    allowLoopbackHttp: allowLoopbackHttp === true,
  });
  if (!dnsCheck.ok) {
    const message = '视觉模型接口域名 DNS 解析失败或指向内网/保留 IP，已拒绝保存（SSRF 保护）。';
    return {
      ok: false,
      status: 422,
      code: 'INVALID_VISION_BASE_URL',
      error: message,
      checks: { baseUrl: { ok: false, code: 'UNTRUSTED_BASE_URL_DNS', message } },
    };
  }

  const model = String(fields?.model || '').trim();
  if (!model || !VISION_MODEL_RE.test(model)) {
    const message = '请填写有效的视觉模型名称（model，2–120 个字符，仅限字母、数字及 ._:/-）。';
    return {
      ok: false,
      status: 422,
      code: 'INVALID_VISION_MODEL',
      error: message,
      checks: { model: { ok: false, code: 'INVALID_MODEL', message } },
    };
  }

  return {
    ok: true,
    verified: {
      ok: true,
      checkedAt: new Date(now).toISOString(),
      capabilities: { visionAnalyze: true },
      checks: {
        config: {
          ok: true,
          code: 'OK',
          baseUrl,
          model,
          message: `视觉模型配置安全校验通过（${model}）`,
        },
      },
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
  if (keyId === 'volcengine_billing') {
    return validateVolcengineBilling(fields, options);
  }
  if (keyId === 'vision_model') {
    return validateVisionModel(fields, options);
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
  VISION_MODEL_RE,
  isAllowedVolcengineHostname,
  parseVolcengineRealtimeUrl,
  parseVolcengineHttpsUrl,
  checkMaskedSecrets,
  sanitizeSnippet,
  probeVolcengineRealtimeWs,
  probeVolcengineV3Tts,
  validateAzureSpeech,
  validateVolcengineSpeech,
  validateVisionModel,
  validateCapabilityKey,
};
