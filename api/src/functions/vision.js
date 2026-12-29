'use strict';

const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, authenticateMemberRequest } = require('../lib/auth');
const { getStore } = require('../lib/store');
const { resolveVisionConfigWithVault } = require('../lib/capabilityVault');
const { recordCapabilityUsageSafe } = require('../lib/capabilityUsage');
const {
  checkCapabilityRateLimit,
  evaluateCapabilityBudget,
  budgetStatusHeaderValue,
} = require('../lib/capabilityGovernance');
const {
  MAX_VISION_IMAGE_BYTES,
  MAX_VISION_PROMPT_CHARS,
  MAX_VISION_TOKENS,
  DEFAULT_VISION_TOKENS,
  VISION_MODEL_RE,
  VISION_VAULT_HINT,
  detectImageMimeFromMagicBytes,
  normalizeDeclaredImageMime,
  analyzeVision,
} = require('../lib/visionBroker');

const MAX_VISION_BASE64_CHARS = Math.ceil((MAX_VISION_IMAGE_BYTES * 4) / 3) + 8;
const MAX_VISION_RAW_BASE64_CHARS = MAX_VISION_BASE64_CHARS + 65_536;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const FEATURE_TAG_RE = /^[a-z0-9][a-z0-9._:-]{0,47}$/i;

const respond = (status, jsonBody, extraHeaders = {}) => ({
  status,
  headers: { 'Cache-Control': 'no-store', ...extraHeaders },
  jsonBody,
});

function sanitizeFeatureTag(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed && FEATURE_TAG_RE.test(trimmed) ? trimmed : '';
}

function resolveVisionConsumer(caller) {
  if (caller?.hostAuth?.hostId) return `host:${caller.hostAuth.hostId}`;
  if (caller?.member?.memberId) return `member:${caller.member.memberId}`;
  return 'system';
}

function respondRateLimited(capability, rateCheck) {
  return respond(429, {
    ok: false,
    code: 'CAPABILITY_RATE_LIMITED',
    error: `Capability rate limit exceeded for ${capability}.`,
    capability,
    limit: rateCheck.limit,
    retryAfterSeconds: rateCheck.retryAfterSeconds,
  }, { 'Retry-After': String(rateCheck.retryAfterSeconds) });
}

function respondBudgetExceeded(budget) {
  return respond(429, {
    ok: false,
    code: 'CAPABILITY_BUDGET_EXCEEDED',
    error: 'Daily capability budget exceeded.',
    budget,
  }, { 'X-Capability-Budget-Status': budgetStatusHeaderValue(budget) });
}

async function authenticateVisionCaller(request, { store = null, env = process.env } = {}) {
  const activeStore = store || getStore(env);
  const hostAuth = await authenticateHostRequestAsync(request, activeStore, env);
  const member = hostAuth ? null : authenticateMemberRequest(request, env);
  return hostAuth || member ? { hostAuth, member } : null;
}

async function parseJsonObjectBody(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return { error: respond(400, { ok: false, code: 'INVALID_JSON', error: 'Invalid JSON body.' }) };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: respond(400, { ok: false, code: 'INVALID_JSON', error: 'JSON body must be an object.' }) };
  }
  return { body };
}

function parseAndValidateVisionRequestBody(body) {
  if (typeof body.imageBase64 !== 'string' || !body.imageBase64) {
    return { error: respond(400, { ok: false, code: 'INVALID_IMAGE', error: 'Field imageBase64 must be a non-empty string.' }) };
  }
  if (body.imageBase64.length > MAX_VISION_RAW_BASE64_CHARS) {
    return { error: respond(413, { ok: false, code: 'IMAGE_TOO_LARGE', error: `Image payload exceeds maximum size of ${MAX_VISION_IMAGE_BYTES} bytes.` }) };
  }
  const cleaned = body.imageBase64.replace(/\s+/g, '');
  if (!cleaned) {
    return { error: respond(400, { ok: false, code: 'INVALID_IMAGE', error: 'Field imageBase64 must be a non-empty string.' }) };
  }
  if (cleaned.length > MAX_VISION_BASE64_CHARS) {
    return { error: respond(413, { ok: false, code: 'IMAGE_TOO_LARGE', error: `Image payload exceeds maximum size of ${MAX_VISION_IMAGE_BYTES} bytes.` }) };
  }
  if (cleaned.length % 4 !== 0 || !BASE64_RE.test(cleaned)) {
    return { error: respond(400, { ok: false, code: 'INVALID_IMAGE', error: 'Field imageBase64 is not valid base64.' }) };
  }

  const imageBuffer = Buffer.from(cleaned, 'base64');
  if (imageBuffer.length === 0) {
    return { error: respond(400, { ok: false, code: 'INVALID_IMAGE', error: 'Decoded image payload is empty.' }) };
  }
  if (imageBuffer.length > MAX_VISION_IMAGE_BYTES) {
    return { error: respond(413, { ok: false, code: 'IMAGE_TOO_LARGE', error: `Image payload exceeds maximum size of ${MAX_VISION_IMAGE_BYTES} bytes.` }) };
  }

  const detectedMime = detectImageMimeFromMagicBytes(imageBuffer);
  if (!detectedMime) {
    return { error: respond(400, { ok: false, code: 'INVALID_IMAGE', error: 'Unsupported or corrupt image payload (expected JPEG, PNG, or WebP).' }) };
  }
  const declaredMime = normalizeDeclaredImageMime(body.mimeType);
  if (declaredMime && declaredMime !== detectedMime) {
    return {
      error: respond(400, {
        ok: false,
        code: 'INVALID_IMAGE',
        error: `Declared mimeType (${declaredMime}) does not match detected image format (${detectedMime}).`,
      }),
    };
  }

  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt || prompt.length > MAX_VISION_PROMPT_CHARS) {
    return {
      error: respond(400, {
        ok: false,
        code: 'INVALID_PROMPT',
        error: `Field prompt must be a non-empty string of at most ${MAX_VISION_PROMPT_CHARS} characters.`,
      }),
    };
  }

  const responseFormat = body.responseFormat === undefined || body.responseFormat === null || body.responseFormat === ''
    ? 'text'
    : (typeof body.responseFormat === 'string' ? body.responseFormat.trim().toLowerCase() : '');
  if (responseFormat !== 'text' && responseFormat !== 'json') {
    return { error: respond(400, { ok: false, code: 'INVALID_RESPONSE_FORMAT', error: 'Field responseFormat must be "text" or "json".' }) };
  }

  let maxTokens = DEFAULT_VISION_TOKENS;
  if (body.maxTokens !== undefined && body.maxTokens !== null && body.maxTokens !== '') {
    const parsedMax = Number(body.maxTokens);
    if (!Number.isFinite(parsedMax) || parsedMax < 1) {
      return { error: respond(400, { ok: false, code: 'INVALID_MAX_TOKENS', error: 'Field maxTokens must be a positive integer.' }) };
    }
    maxTokens = Math.min(MAX_VISION_TOKENS, Math.trunc(parsedMax));
  }

  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (model && !VISION_MODEL_RE.test(model)) {
    return { error: respond(400, { ok: false, code: 'INVALID_MODEL', error: 'Field model contains unsupported characters or length.' }) };
  }

  return {
    value: {
      imageBuffer,
      mimeType: detectedMime,
      prompt,
      responseFormat,
      maxTokens,
      model,
      featureTag: sanitizeFeatureTag(body.featureTag) || 'vision_api',
    },
  };
}

async function handlePostVisionAnalyze(
  request,
  {
    store = null,
    env = process.env,
    fetchImpl = globalThis.fetch,
    lookupImpl,
    timeoutMs,
    nowImpl,
    allowLoopbackHttp = false,
  } = {},
) {
  const activeStore = store || getStore(env);
  const caller = await authenticateVisionCaller(request, { store: activeStore, env });
  if (!caller) {
    return respond(401, { ok: false, error: 'Unauthorized' });
  }

  const getNow = typeof nowImpl === 'function' ? nowImpl : Date.now;
  const consumer = resolveVisionConsumer(caller);
  const rateCheck = checkCapabilityRateLimit({ consumer, capability: 'vision.analyze', now: getNow(), env });
  if (!rateCheck.allowed) return respondRateLimited('vision.analyze', rateCheck);

  const parsedJsonBody = await parseJsonObjectBody(request);
  if (parsedJsonBody.error) return parsedJsonBody.error;

  const validated = parseAndValidateVisionRequestBody(parsedJsonBody.body);
  if (validated.error) return validated.error;
  const input = validated.value;

  const budget = await evaluateCapabilityBudget(activeStore, { env, now: getNow() });
  const budgetHeaders = { 'X-Capability-Budget-Status': budgetStatusHeaderValue(budget) };
  if (!budget.allowed) return respondBudgetExceeded(budget);

  const vaultResult = await resolveVisionConfigWithVault(activeStore, env, { now: getNow() });
  if (!vaultResult.ok) {
    const ve = vaultResult.error || {};
    return respond(ve.status || 503, {
      ok: false,
      code: ve.code || 'VAULT_READ_FAILED',
      error: ve.error || '无法读取云能力密钥库。',
      ...(ve.hint ? { hint: ve.hint } : {}),
    }, budgetHeaders);
  }
  if (!vaultResult.configured || !vaultResult.config) {
    return respond(503, {
      ok: false,
      code: 'VISION_NOT_CONFIGURED',
      error: '视觉理解模型尚未配置，请前往「设置 → 云能力密钥」配置 vision_model。',
      hint: VISION_VAULT_HINT,
    }, budgetHeaders);
  }

  const startedAt = getNow();
  const result = await analyzeVision(
    {
      imageBuffer: input.imageBuffer,
      mimeType: input.mimeType,
      prompt: input.prompt,
      responseFormat: input.responseFormat,
      maxTokens: input.maxTokens,
      model: input.model,
      featureTag: input.featureTag,
    },
    {
      config: vaultResult.config,
      fetchImpl,
      ...(typeof lookupImpl === 'function' ? { lookupImpl } : {}),
      timeoutMs,
      allowLoopbackHttp: allowLoopbackHttp === true,
      nowImpl: getNow,
    },
  );
  const finishedAt = getNow();
  const latencyMs = Number.isFinite(result.latencyMs) ? result.latencyMs : Math.max(0, finishedAt - startedAt);

  if (!result.ok) {
    await recordCapabilityUsageSafe(activeStore, {
      capability: 'vision.analyze',
      provider: result.provider || 'vision_model',
      model: result.model || input.model || vaultResult.config.model || '',
      featureTag: input.featureTag,
      consumer,
      calls: 1,
      errors: 1,
      fallbacks: 0,
      units: 0,
      estimatedCostCny: 0,
      latencyMs,
    }, { now: finishedAt });
    return respond(result.status || 502, {
      ok: false,
      code: result.code || 'VISION_ERROR',
      error: result.error || 'Vision analysis failed.',
      ...(result.provider ? { provider: result.provider } : {}),
      ...(result.upstreamStatus !== undefined && result.upstreamStatus !== null ? { upstreamStatus: result.upstreamStatus } : {}),
      ...(result.hint ? { hint: result.hint } : {}),
    }, budgetHeaders);
  }

  await recordCapabilityUsageSafe(activeStore, {
    capability: 'vision.analyze',
    provider: result.provider,
    model: result.model,
    featureTag: input.featureTag,
    consumer,
    calls: 1,
    errors: 0,
    fallbacks: 0,
    units: input.imageBuffer.length,
    latencyMs,
  }, { now: finishedAt });

  return respond(200, {
    ok: true,
    capability: 'vision.analyze',
    provider: result.provider,
    model: result.model,
    text: result.text,
    ...(result.parsedJson !== null ? { parsedJson: result.parsedJson } : {}),
    latencyMs,
  }, {
    ...budgetHeaders,
    'X-Vision-Latency-Ms': String(latencyMs),
  });
}

app.http('visionAnalyzePost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'capabilities/vision/analyze',
  handler: (request) => handlePostVisionAnalyze(request),
});

module.exports = {
  handlePostVisionAnalyze,
};
