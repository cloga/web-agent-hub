'use strict';

const https = require('node:https');
const { parseVisionBaseUrl, verifyVisionHostnameDns } = require('./capabilityRegistry');

const MAX_VISION_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_VISION_PROMPT_CHARS = 2000;
const MAX_VISION_TOKENS = 1024;
const DEFAULT_VISION_TOKENS = 256;
const MAX_VISION_TIMEOUT_MS = 20_000;
const DEFAULT_VISION_TIMEOUT_MS = 15_000;

const VISION_MODEL_RE = /^[a-zA-Z0-9._:/-]{2,120}$/;
const VISION_VAULT_HINT = '请前往「设置 → 云能力密钥」配置 vision_model（apiKey、baseUrl、model）。';
const ALLOWED_RESPONSE_FORMATS = new Set(['text', 'json']);

function detectImageMimeFromMagicBytes(buf) {
  if (!buf || !(Buffer.isBuffer(buf) || buf instanceof Uint8Array)) return '';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 8
    && buf[0] === 0x89
    && buf[1] === 0x50
    && buf[2] === 0x4e
    && buf[3] === 0x47
    && buf[4] === 0x0d
    && buf[5] === 0x0a
    && buf[6] === 0x1a
    && buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    buf.length >= 12
    && buf[0] === 0x52
    && buf[1] === 0x49
    && buf[2] === 0x46
    && buf[3] === 0x46
    && buf[8] === 0x57
    && buf[9] === 0x45
    && buf[10] === 0x42
    && buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return '';
}

function normalizeDeclaredImageMime(raw) {
  if (typeof raw !== 'string') return '';
  const clean = raw.split(';')[0].trim().toLowerCase();
  if (!clean) return '';
  return clean === 'image/jpg' ? 'image/jpeg' : clean;
}

function sanitizeErrorSnippet(raw, secrets = [], maxLen = 220) {
  let text = String(raw || '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  for (const secret of secrets) {
    const s = String(secret || '').trim();
    if (s.length >= 4 && text.includes(s)) {
      text = text.split(s).join('[REDACTED]');
    }
  }
  return text.slice(0, maxLen);
}

function makeAbortError(timeoutMs) {
  const err = new Error(`Vision request timed out after ${timeoutMs}ms`);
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

function extractChoiceText(rawContent) {
  if (typeof rawContent === 'string') return rawContent.trim();
  if (!Array.isArray(rawContent)) return '';
  const parts = [];
  for (const part of rawContent) {
    if (typeof part === 'string') {
      parts.push(part);
    } else if (part && typeof part === 'object' && typeof part.text === 'string') {
      parts.push(part.text);
    }
  }
  return parts.join('').trim();
}

function parseVisionJsonText(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch { /* try stripping markdown fences */ }

  const fullFence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fullFence && fullFence[1]) {
    try {
      return JSON.parse(fullFence[1].trim());
    } catch { /* try embedded fence */ }
  }

  const embeddedFence = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
  if (embeddedFence && embeddedFence[1]) {
    try {
      return JSON.parse(embeddedFence[1].trim());
    } catch { /* ignore */ }
  }
  return null;
}

function extractUpstreamErrorMessage(rawText, secrets = []) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed);
    const msg = parsed?.error?.message ?? parsed?.message ?? parsed?.detail ?? '';
    if (msg) return sanitizeErrorSnippet(msg, secrets);
  } catch { /* fall back to raw snippet */ }
  return sanitizeErrorSnippet(trimmed, secrets);
}

function extractUsageSummary(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;
  const toInt = (val) => (Number.isFinite(Number(val)) && Number(val) >= 0 ? Math.trunc(Number(val)) : 0);
  return {
    promptTokens: toInt(rawUsage.prompt_tokens),
    completionTokens: toInt(rawUsage.completion_tokens),
    totalTokens: toInt(rawUsage.total_tokens),
  };
}

function clampTimeoutMs(timeoutMs) {
  const n = Number(timeoutMs);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_VISION_TIMEOUT_MS;
  return Math.min(MAX_VISION_TIMEOUT_MS, Math.max(50, Math.trunc(n)));
}

function postPinnedHttpsJson(endpointUrl, { headers, body, pinnedAddress, signal, timeoutMs, httpsRequestImpl = https.request }) {
  return new Promise((resolve, reject) => {
    const u = new URL(endpointUrl);
    const payload = Buffer.from(body, 'utf8');
    let settled = false;
    let req = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(val);
    };
    const onAbort = () => {
      if (req) req.destroy(makeAbortError(timeoutMs));
      finish(makeAbortError(timeoutMs));
    };
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    req = httpsRequestImpl(
      {
        protocol: 'https:',
        hostname: u.hostname,
        port: u.port ? Number(u.port) : 443,
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        servername: u.hostname,
        headers: { ...headers, Host: u.host, 'Content-Length': String(payload.length) },
        lookup: (_h, opts, cb) => {
          const callback = typeof opts === 'function' ? opts : cb;
          if (opts && typeof opts === 'object' && opts.all) {
            callback(null, [{ address: pinnedAddress.address, family: pinnedAddress.family }]);
          } else {
            callback(null, pinnedAddress.address, pinnedAddress.family);
          }
        },
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        if (status >= 300 && status < 400) {
          res.resume();
          finish(Object.assign(new Error('Upstream redirect is forbidden.'), { code: 'REDIRECT_FORBIDDEN' }));
          return;
        }
        const chunks = [];
        let total = 0;
        const maxRespBytes = 1024 * 1024;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxRespBytes) {
            res.destroy();
            finish(new Error('Vision response exceeded size limit.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          finish(null, { res: { ok: status >= 200 && status < 300, status }, rawBody });
        });
        res.on('error', (err) => finish(err));
      },
    );
    req.on('error', (err) => finish(err));
    req.end(payload);
  });
}

async function analyzeVision(
  {
    imageBuffer,
    mimeType = '',
    prompt = '',
    responseFormat = 'text',
    maxTokens = DEFAULT_VISION_TOKENS,
    model = '',
    featureTag = 'vision_api',
  } = {},
  {
    config = null,
    fetchImpl = globalThis.fetch,
    httpsRequestImpl,
    lookupImpl,
    timeoutMs = DEFAULT_VISION_TIMEOUT_MS,
    allowLoopbackHttp = false,
    nowImpl = Date.now,
  } = {},
) {
  if (!imageBuffer || !(Buffer.isBuffer(imageBuffer) || imageBuffer instanceof Uint8Array) || imageBuffer.length === 0) {
    return { ok: false, status: 400, code: 'INVALID_IMAGE', error: 'Image payload must be a non-empty JPEG, PNG, or WebP buffer.' };
  }
  const buf = Buffer.isBuffer(imageBuffer) ? imageBuffer : Buffer.from(imageBuffer.buffer, imageBuffer.byteOffset, imageBuffer.byteLength);
  if (buf.length > MAX_VISION_IMAGE_BYTES) {
    return { ok: false, status: 413, code: 'IMAGE_TOO_LARGE', error: `Image payload exceeds maximum size of ${MAX_VISION_IMAGE_BYTES} bytes.` };
  }

  const detectedMime = detectImageMimeFromMagicBytes(buf);
  if (!detectedMime) {
    return { ok: false, status: 400, code: 'INVALID_IMAGE', error: 'Unsupported or corrupt image payload (expected JPEG, PNG, or WebP).' };
  }
  const declaredMime = normalizeDeclaredImageMime(mimeType);
  if (declaredMime && declaredMime !== detectedMime) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_IMAGE',
      error: `Declared mimeType (${declaredMime}) does not match detected image format (${detectedMime}).`,
    };
  }

  const safePrompt = typeof prompt === 'string' ? prompt.trim() : '';
  if (!safePrompt || safePrompt.length > MAX_VISION_PROMPT_CHARS) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PROMPT',
      error: `Field prompt must be a non-empty string of at most ${MAX_VISION_PROMPT_CHARS} characters.`,
    };
  }

  const normalizedFormat = typeof responseFormat === 'string' ? responseFormat.trim().toLowerCase() : 'text';
  if (!ALLOWED_RESPONSE_FORMATS.has(normalizedFormat)) {
    return { ok: false, status: 400, code: 'INVALID_RESPONSE_FORMAT', error: 'Field responseFormat must be "text" or "json".' };
  }

  let effectiveMaxTokens = DEFAULT_VISION_TOKENS;
  if (maxTokens !== undefined && maxTokens !== null && maxTokens !== '') {
    const parsedMax = Number(maxTokens);
    if (!Number.isFinite(parsedMax) || parsedMax < 1) {
      return { ok: false, status: 400, code: 'INVALID_MAX_TOKENS', error: 'Field maxTokens must be a positive integer.' };
    }
    effectiveMaxTokens = Math.min(MAX_VISION_TOKENS, Math.trunc(parsedMax));
  }

  const requestedModel = typeof model === 'string' ? model.trim() : '';
  if (requestedModel && !VISION_MODEL_RE.test(requestedModel)) {
    return { ok: false, status: 400, code: 'INVALID_MODEL', error: 'Field model contains unsupported characters or length.' };
  }

  const apiKey = String(config?.apiKey || '').trim();
  const baseUrl = parseVisionBaseUrl(config?.baseUrl, { allowLoopbackHttp: allowLoopbackHttp === true });
  const effectiveModel = requestedModel || String(config?.model || '').trim();
  if (!apiKey || /[\x00-\x1f\x7f]/.test(apiKey) || !baseUrl || !effectiveModel || !VISION_MODEL_RE.test(effectiveModel)) {
    return {
      ok: false,
      status: 503,
      code: 'VISION_NOT_CONFIGURED',
      provider: 'vision_model',
      error: '视觉理解模型尚未配置或配置无效，请前往「设置 → 云能力密钥」配置 vision_model。',
      hint: VISION_VAULT_HINT,
    };
  }

  const parsedBase = new URL(baseUrl);
  const dnsCheck = await verifyVisionHostnameDns(parsedBase.hostname, {
    ...(typeof lookupImpl === 'function' ? { lookupImpl } : {}),
    allowLoopbackHttp: allowLoopbackHttp === true,
  });
  if (!dnsCheck.ok || !dnsCheck.addresses?.length) {
    return {
      ok: false,
      status: 503,
      code: 'VISION_NOT_CONFIGURED',
      provider: 'vision_model',
      error: '视觉模型接口域名 DNS 解析失败或指向内网/保留 IP，已拦截请求（SSRF 保护）。',
      hint: VISION_VAULT_HINT,
    };
  }

  const usePinnedHttps = fetchImpl === globalThis.fetch && parsedBase.protocol === 'https:';
  if (!usePinnedHttps && typeof fetchImpl !== 'function') {
    return {
      ok: false,
      status: 502,
      code: 'VISION_NETWORK_ERROR',
      provider: 'vision_model',
      model: effectiveModel,
      error: 'Fetch implementation is unavailable.',
    };
  }

  const getNow = typeof nowImpl === 'function' ? nowImpl : Date.now;
  const effectiveTimeoutMs = clampTimeoutMs(timeoutMs);
  const endpoint = `${baseUrl}/chat/completions`;
  const requestBody = {
    model: effectiveModel,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: safePrompt },
          {
            type: 'image_url',
            image_url: {
              url: `data:${detectedMime};base64,${buf.toString('base64')}`,
              detail: 'low',
            },
          },
        ],
      },
    ],
    max_tokens: effectiveMaxTokens,
    ...(normalizedFormat === 'json' ? { response_format: { type: 'json_object' } } : {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(makeAbortError(effectiveTimeoutMs)), effectiveTimeoutMs);
  const startedAt = getNow();
  const reqHeaders = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'User-Agent': `web-agent-hub-vision-broker/${String(featureTag || 'vision_api').replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 32) || 'vision_api'}`,
  };
  const serializedBody = JSON.stringify(requestBody);
  let res;
  let rawBody;
  try {
    if (usePinnedHttps) {
      const pinnedRes = await postPinnedHttpsJson(endpoint, {
        headers: reqHeaders,
        body: serializedBody,
        pinnedAddress: dnsCheck.addresses[0],
        signal: controller.signal,
        timeoutMs: effectiveTimeoutMs,
        ...(typeof httpsRequestImpl === 'function' ? { httpsRequestImpl } : {}),
      });
      res = pinnedRes.res;
      rawBody = pinnedRes.rawBody;
    } else {
      res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: reqHeaders,
        body: serializedBody,
        redirect: 'error',
        signal: controller.signal,
      });
      rawBody = await readTextWithAbort(res, controller.signal, effectiveTimeoutMs);
    }
  } catch (err) {
    const latencyMs = Math.max(0, getNow() - startedAt);
    const isTimeout = err && (err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 'ABORT_ERR' || err.cause?.name === 'AbortError');
    if (isTimeout) {
      return {
        ok: false,
        status: 504,
        code: 'VISION_UPSTREAM_TIMEOUT',
        provider: 'vision_model',
        model: effectiveModel,
        latencyMs,
        error: `视觉模型请求超时（>${effectiveTimeoutMs}ms）。`,
      };
    }
    const detail = sanitizeErrorSnippet(err?.cause?.message || err?.message || err?.code || 'network error', [apiKey]);
    return {
      ok: false,
      status: 502,
      code: 'VISION_NETWORK_ERROR',
      provider: 'vision_model',
      model: effectiveModel,
      latencyMs,
      error: `视觉模型网络请求失败：${detail}`,
    };
  } finally {
    clearTimeout(timer);
  }

  const latencyMs = Math.max(0, getNow() - startedAt);
  const upstreamStatus = Number(res?.status || 0);
  if (!res?.ok) {
    const detail = extractUpstreamErrorMessage(rawBody, [apiKey]);
    const authHint = (upstreamStatus === 401 || upstreamStatus === 403) ? VISION_VAULT_HINT : '';
    return {
      ok: false,
      status: 502,
      code: 'VISION_UPSTREAM_ERROR',
      provider: 'vision_model',
      model: effectiveModel,
      upstreamStatus,
      latencyMs,
      error: `视觉模型接口返回错误（HTTP ${upstreamStatus || 'unknown'}）${detail ? `：${detail}` : ''}`,
      ...(authHint ? { hint: authHint } : {}),
    };
  }

  let parsedPayload;
  try {
    parsedPayload = JSON.parse(rawBody);
  } catch {
    return {
      ok: false,
      status: 502,
      code: 'VISION_UPSTREAM_INVALID_JSON',
      provider: 'vision_model',
      model: effectiveModel,
      upstreamStatus,
      latencyMs,
      error: '视觉模型返回了无效的 JSON 响应。',
    };
  }

  const rawContent = parsedPayload?.choices?.[0]?.message?.content;
  const text = extractChoiceText(rawContent);
  if (!text) {
    return {
      ok: false,
      status: 502,
      code: 'VISION_EMPTY_RESPONSE',
      provider: 'vision_model',
      model: effectiveModel,
      upstreamStatus,
      latencyMs,
      error: '视觉模型未返回有效文本内容。',
    };
  }

  const parsedJson = normalizedFormat === 'json' ? parseVisionJsonText(text) : null;
  return {
    ok: true,
    provider: 'vision_model',
    model: effectiveModel,
    text,
    parsedJson,
    latencyMs,
    usage: extractUsageSummary(parsedPayload?.usage),
  };
}

module.exports = {
  MAX_VISION_IMAGE_BYTES,
  MAX_VISION_PROMPT_CHARS,
  MAX_VISION_TOKENS,
  DEFAULT_VISION_TOKENS,
  MAX_VISION_TIMEOUT_MS,
  DEFAULT_VISION_TIMEOUT_MS,
  VISION_MODEL_RE,
  VISION_VAULT_HINT,
  detectImageMimeFromMagicBytes,
  normalizeDeclaredImageMime,
  parseVisionJsonText,
  analyzeVision,
};
