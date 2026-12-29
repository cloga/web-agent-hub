'use strict';

const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, authenticateMemberRequest } = require('../lib/auth');
const { getStore } = require('../lib/store');
const { resolveSpeechEnvWithVault } = require('../lib/capabilityVault');
const { recordCapabilityUsageSafe } = require('../lib/capabilityUsage');
const {
  checkCapabilityRateLimit,
  evaluateCapabilityBudget,
  budgetStatusHeaderValue,
} = require('../lib/capabilityGovernance');
const {
  MAX_STT_AUDIO_BYTES,
  sanitizeFeatureTag,
  getSpeechCapabilities,
  synthesizeSpeech,
  transcribeSpeech,
  issueSpeechToken,
} = require('../lib/speechBroker');

const MAX_STT_BASE64_CHARS = Math.ceil((MAX_STT_AUDIO_BYTES * 4) / 3) + 8;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const respond = (status, jsonBody, extraHeaders = {}) => ({
  status,
  headers: { 'Cache-Control': 'no-store', ...extraHeaders },
  jsonBody,
});

const respondBrokerError = (result, fallback, extraHeaders = {}) => respond(result.status || 502, {
  ok: false,
  code: result.code || 'SPEECH_ERROR',
  error: result.error || fallback,
  ...(result.provider ? { provider: result.provider } : {}),
  ...(result.upstreamStatus !== undefined && result.upstreamStatus !== null ? { upstreamStatus: result.upstreamStatus } : {}),
  ...(result.hint ? { hint: result.hint } : {}),
}, extraHeaders);

function resolveSpeechConsumer(caller) {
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

function extractSttDurationMs(result) {
  const segments = Array.isArray(result?.segments) ? result.segments : [];
  let maxEndMs = 0;
  for (const seg of segments) {
    const endMs = Number(seg?.endMs);
    if (Number.isFinite(endMs) && endMs > maxEndMs) maxEndMs = Math.round(endMs);
  }
  return maxEndMs;
}

function respondVaultErrorIfPresent(effectiveEnv) {
  const ve = effectiveEnv && effectiveEnv.__speechVaultError;
  if (!ve) return null;
  return respond(ve.status || 503, {
    ok: false,
    code: ve.code || 'VAULT_READ_FAILED',
    error: ve.error || '无法读取云能力密钥库。',
    ...(ve.hint ? { hint: ve.hint } : {}),
  });
}

async function authenticateSpeechCaller(request, { store = null, env = process.env } = {}) {
  const activeStore = store || getStore(env);
  const hostAuth = await authenticateHostRequestAsync(request, activeStore, env);
  const member = hostAuth ? null : authenticateMemberRequest(request, env);
  return hostAuth || member ? { hostAuth, member } : null;
}

async function parseJsonObjectBody(request, { optional = false } = {}) {
  let body;
  if (optional && typeof request.text === 'function') {
    let raw = '';
    try {
      raw = await request.text();
    } catch {
      return { error: respond(400, { ok: false, code: 'INVALID_JSON', error: 'Invalid JSON body.' }) };
    }
    if (!raw || !raw.trim()) return { body: {} };
    try {
      body = JSON.parse(raw);
    } catch {
      return { error: respond(400, { ok: false, code: 'INVALID_JSON', error: 'Invalid JSON body.' }) };
    }
  } else {
    try {
      body = await request.json();
    } catch {
      return optional
        ? { body: {} }
        : { error: respond(400, { ok: false, code: 'INVALID_JSON', error: 'Invalid JSON body.' }) };
    }
  }
  if (body === undefined && optional) return { body: {} };
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: respond(400, { ok: false, code: 'INVALID_JSON', error: 'JSON body must be an object.' }) };
  }
  return { body };
}

async function handleGetSpeechCapabilities(request, { store = null, env = process.env } = {}) {
  const activeStore = store || getStore(env);
  if (!(await authenticateSpeechCaller(request, { store: activeStore, env }))) {
    return respond(401, { ok: false, error: 'Unauthorized' });
  }
  const effectiveEnv = await resolveSpeechEnvWithVault(activeStore, env);
  const vaultErr = respondVaultErrorIfPresent(effectiveEnv);
  if (vaultErr) return vaultErr;
  const allowList = parseSpeechTokenAllowedHosts(env);
  const strict = isStrictSpeechTokenHostAclEnabled(env);
  return respond(200, {
    ...getSpeechCapabilities(effectiveEnv),
    speechTokenPolicy: {
      mode: strict ? 'enforced' : 'permissive_unconfigured',
      allowedHostsCount: allowList.length,
    },
  });
}

async function handlePostSpeechTts(request, { store = null, env = process.env, fetchImpl = globalThis.fetch, timeoutMs, nowImpl } = {}) {
  const activeStore = store || getStore(env);
  const caller = await authenticateSpeechCaller(request, { store: activeStore, env });
  if (!caller) {
    return respond(401, { ok: false, error: 'Unauthorized' });
  }
  const getNow = typeof nowImpl === 'function' ? nowImpl : Date.now;
  const consumer = resolveSpeechConsumer(caller);
  const rateCheck = checkCapabilityRateLimit({ consumer, capability: 'speech.tts', now: getNow(), env });
  if (!rateCheck.allowed) return respondRateLimited('speech.tts', rateCheck);

  const parsed = await parseJsonObjectBody(request);
  if (parsed.error) return parsed.error;

  const budget = await evaluateCapabilityBudget(activeStore, { env, now: getNow() });
  const budgetHeaders = { 'X-Capability-Budget-Status': budgetStatusHeaderValue(budget) };
  if (!budget.allowed) return respondBudgetExceeded(budget);

  const effectiveEnv = await resolveSpeechEnvWithVault(activeStore, env);
  const vaultErr = respondVaultErrorIfPresent(effectiveEnv);
  if (vaultErr) return vaultErr;
  const { text, provider, voice, lang, style, rate, pitch, outputFormat } = parsed.body;
  const fallback = parsed.body.fallback === true;
  const featureTag = sanitizeFeatureTag(parsed.body.featureTag);
  const startedAt = getNow();
  const result = await synthesizeSpeech(
    { text, provider, voice, lang, style, rate, pitch, outputFormat, fallback, ...(featureTag ? { featureTag } : {}) },
    { env: effectiveEnv, fetchImpl, timeoutMs, ...(nowImpl ? { nowImpl } : {}) },
  );
  const finishedAt = getNow();
  const latencyMs = Math.max(0, finishedAt - startedAt);
  const textLen = typeof text === 'string' ? text.length : 0;
  if (!result.ok) {
    await recordCapabilityUsageSafe(activeStore, {
      capability: 'speech.tts',
      provider: result.provider || String(provider || 'unknown'),
      featureTag: featureTag || 'speech_api',
      consumer,
      calls: 1,
      errors: 1,
      fallbacks: 0,
      units: 0,
      latencyMs,
    }, { now: finishedAt });
    return respondBrokerError(result, 'Speech synthesis failed.', budgetHeaders);
  }
  await recordCapabilityUsageSafe(activeStore, {
    capability: 'speech.tts',
    provider: result.provider,
    model: result.provider === 'volcengine' ? 'doubao-seed-tts-3.0' : 'azure-neural',
    featureTag: featureTag || 'speech_api',
    consumer,
    calls: 1,
    errors: 0,
    fallbacks: result.fallbackUsed ? 1 : 0,
    units: textLen,
    latencyMs,
  }, { now: finishedAt });
  return {
    status: 200,
    headers: {
      'Cache-Control': 'no-store',
      ...budgetHeaders,
      'Content-Type': result.contentType,
      'X-Speech-Provider': result.provider,
      'X-Speech-Latency-Ms': String(latencyMs),
      ...(result.fallbackUsed ? { 'X-Speech-Fallback': '1' } : {}),
    },
    body: result.audio,
  };
}

function parseOptionalBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return undefined;
}

function parseOptionalInt(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

function getQueryParam(request, name) {
  if (!request || typeof request.url !== 'string') return undefined;
  try {
    const parsed = new URL(request.url, 'http://localhost');
    return parsed.searchParams.has(name) ? parsed.searchParams.get(name) : undefined;
  } catch {
    return undefined;
  }
}

async function handlePostSpeechStt(request, { store = null, env = process.env, fetchImpl = globalThis.fetch, timeoutMs, nowImpl } = {}) {
  const activeStore = store || getStore(env);
  const caller = await authenticateSpeechCaller(request, { store: activeStore, env });
  if (!caller) {
    return respond(401, { ok: false, error: 'Unauthorized' });
  }
  const getNow = typeof nowImpl === 'function' ? nowImpl : Date.now;
  const consumer = resolveSpeechConsumer(caller);
  const rateCheck = checkCapabilityRateLimit({ consumer, capability: 'speech.stt', now: getNow(), env });
  if (!rateCheck.allowed) return respondRateLimited('speech.stt', rateCheck);

  const parsed = await parseJsonObjectBody(request);
  if (parsed.error) return parsed.error;
  const { body } = parsed;

  if (typeof body.audioBase64 !== 'string' || !body.audioBase64.trim()) {
    return respond(400, { ok: false, code: 'INVALID_AUDIO', error: 'Field audioBase64 must be a non-empty string.' });
  }
  const cleaned = body.audioBase64.replace(/\s+/g, '');
  if (cleaned.length > MAX_STT_BASE64_CHARS) {
    return respond(413, { ok: false, code: 'AUDIO_TOO_LARGE', error: `Audio payload exceeds maximum size of ${MAX_STT_AUDIO_BYTES} bytes.` });
  }
  if (cleaned.length % 4 !== 0 || !BASE64_RE.test(cleaned)) {
    return respond(400, { ok: false, code: 'INVALID_AUDIO', error: 'Field audioBase64 is not valid base64.' });
  }

  const audioBuffer = Buffer.from(cleaned, 'base64');
  if (audioBuffer.length === 0) {
    return respond(400, { ok: false, code: 'INVALID_AUDIO', error: 'Decoded audio payload is empty.' });
  }
  if (audioBuffer.length > MAX_STT_AUDIO_BYTES) {
    return respond(413, { ok: false, code: 'AUDIO_TOO_LARGE', error: `Audio payload exceeds maximum size of ${MAX_STT_AUDIO_BYTES} bytes.` });
  }

  const budget = await evaluateCapabilityBudget(activeStore, { env, now: getNow() });
  const budgetHeaders = { 'X-Capability-Budget-Status': budgetStatusHeaderValue(budget) };
  if (!budget.allowed) return respondBudgetExceeded(budget);

  const rawDiarization = body.diarization !== undefined ? body.diarization : getQueryParam(request, 'diarization');
  const rawMaxSpeakers = body.maxSpeakers !== undefined ? body.maxSpeakers : getQueryParam(request, 'maxSpeakers');
  const diarization = parseOptionalBool(rawDiarization);
  const maxSpeakers = parseOptionalInt(rawMaxSpeakers);
  const featureTag = sanitizeFeatureTag(body.featureTag) || 'speech_api';

  const effectiveEnv = await resolveSpeechEnvWithVault(activeStore, env);
  const vaultErr = respondVaultErrorIfPresent(effectiveEnv);
  if (vaultErr) return vaultErr;
  const startedAt = getNow();
  const result = await transcribeSpeech(
    {
      audioBuffer,
      contentType: body.contentType,
      provider: body.provider,
      language: body.language,
      ...(diarization !== undefined ? { diarization } : {}),
      ...(maxSpeakers !== undefined ? { maxSpeakers } : {}),
    },
    { env: effectiveEnv, fetchImpl, timeoutMs },
  );
  const finishedAt = getNow();
  const latencyMs = Math.max(0, finishedAt - startedAt);
  if (!result.ok) {
    await recordCapabilityUsageSafe(activeStore, {
      capability: 'speech.stt',
      provider: result.provider || String(body.provider || 'unknown'),
      featureTag,
      consumer,
      calls: 1,
      errors: 1,
      fallbacks: 0,
      units: 0,
      latencyMs,
    }, { now: finishedAt });
    return respondBrokerError(result, 'Speech transcription failed.', budgetHeaders);
  }
  await recordCapabilityUsageSafe(activeStore, {
    capability: 'speech.stt',
    provider: result.provider,
    model: 'azure-stt',
    featureTag,
    consumer,
    calls: 1,
    errors: 0,
    fallbacks: 0,
    units: audioBuffer.length,
    audioDurationMs: extractSttDurationMs(result),
    latencyMs,
  }, { now: finishedAt });
  return respond(200, {
    ok: true,
    provider: result.provider,
    text: result.text,
    confidence: result.confidence,
    latencyMs,
    segments: result.segments,
    speakerCount: result.speakerCount,
    formattedText: result.formattedText,
  }, budgetHeaders);
}

function parseSpeechTokenAllowedHosts(env = process.env) {
  return String(env?.HUB_SPEECH_TOKEN_ALLOWED_HOSTS || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function isStrictSpeechTokenHostAclEnabled(env = process.env) {
  if (parseSpeechTokenAllowedHosts(env).length > 0) return true;
  const raw = String(env?.HUB_SPEECH_TOKEN_STRICT_HOST_ACL || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

async function isAuthorizedVolcengineTokenHost(store, hostAuth, env = process.env) {
  const hostId = String(hostAuth?.hostId || '').trim();
  if (!hostId) return false;

  if (parseSpeechTokenAllowedHosts(env).includes(hostId)) return true;

  let agentNode = hostAuth.agentNode || null;
  if (!agentNode && store && typeof store.getAgentNode === 'function') {
    agentNode = await store.getAgentNode(hostId).catch(() => null);
  }
  if (agentNode && typeof agentNode === 'object') {
    const adapterType = String(agentNode.adapterType || '').trim().toLowerCase();
    if (
      adapterType === 'stackchan-gateway'
      || agentNode.capabilities?.speechGateway === true
      || agentNode.capabilities?.speechToken === true
    ) {
      return true;
    }
  }

  return false;
}

async function handlePostSpeechToken(request, { store = null, env = process.env, fetchImpl = globalThis.fetch, timeoutMs, nowImpl } = {}) {
  const activeStore = store || getStore(env);
  const caller = await authenticateSpeechCaller(request, { store: activeStore, env });
  if (!caller) {
    return respond(401, { ok: false, error: 'Unauthorized' });
  }
  const getNow = typeof nowImpl === 'function' ? nowImpl : Date.now;
  const consumer = resolveSpeechConsumer(caller);
  const rateCheck = checkCapabilityRateLimit({ consumer, capability: 'speech.token', now: getNow(), env });
  if (!rateCheck.allowed) return respondRateLimited('speech.token', rateCheck);

  const parsed = await parseJsonObjectBody(request, { optional: true });
  if (parsed.error) return parsed.error;

  const requestedProvider = String(parsed.body.provider || 'azure').trim().toLowerCase() || 'azure';
  let volcHostAclMeta = null;
  if (requestedProvider === 'volcengine') {
    if (!caller.hostAuth) {
      return respond(403, {
        ok: false,
        code: 'FORBIDDEN',
        error: 'Volcengine direct speech credentials are restricted to authorized speech gateway hosts.',
      });
    }
    const strictHostAcl = isStrictSpeechTokenHostAclEnabled(env);
    const allowedHost = await isAuthorizedVolcengineTokenHost(activeStore, caller.hostAuth, env);
    if (strictHostAcl && !allowedHost) {
      return respond(403, {
        ok: false,
        code: 'SPEECH_TOKEN_HOST_NOT_AUTHORIZED',
        error: 'Host is not authorized to receive direct Volcengine speech credentials.',
      }, { 'X-Speech-Token-Policy': 'enforced' });
    }
    volcHostAclMeta = {
      hostAclMode: strictHostAcl ? 'enforced' : 'permissive_unconfigured',
      hostAuthorized: allowedHost,
    };
  }

  const budget = await evaluateCapabilityBudget(activeStore, { env, now: getNow() });
  const budgetHeaders = { 'X-Capability-Budget-Status': budgetStatusHeaderValue(budget) };
  if (!budget.allowed) return respondBudgetExceeded(budget);

  const effectiveEnv = await resolveSpeechEnvWithVault(activeStore, env);
  const vaultErr = respondVaultErrorIfPresent(effectiveEnv);
  if (vaultErr) return vaultErr;
  const featureTag = sanitizeFeatureTag(parsed.body.featureTag) || 'speech_api';
  const startedAt = getNow();
  const result = await issueSpeechToken({ provider: requestedProvider }, { env: effectiveEnv, fetchImpl, timeoutMs });
  const finishedAt = getNow();
  const latencyMs = Math.max(0, finishedAt - startedAt);
  if (!result.ok) {
    await recordCapabilityUsageSafe(activeStore, {
      capability: 'speech.token',
      provider: result.provider || requestedProvider,
      featureTag,
      consumer,
      calls: 1,
      errors: 1,
      fallbacks: 0,
      units: 0,
      latencyMs,
    }, { now: finishedAt });
    return respondBrokerError(result, 'Speech token issuance failed.', budgetHeaders);
  }
  await recordCapabilityUsageSafe(activeStore, {
    capability: 'speech.token',
    provider: result.provider || requestedProvider,
    model: result.model || '',
    featureTag,
    consumer,
    calls: 1,
    errors: 0,
    fallbacks: 0,
    units: 1,
    latencyMs,
  }, { now: finishedAt });
  const policyHeaders = volcHostAclMeta
    ? { 'X-Speech-Token-Policy': volcHostAclMeta.hostAclMode === 'enforced' ? 'enforced' : 'permissive-unconfigured' }
    : {};
  return respond(200, {
    ok: true,
    provider: result.provider,
    token: result.token,
    region: result.region,
    expiresInSeconds: result.expiresInSeconds,
    ...(result.endpoint ? { endpoint: result.endpoint } : {}),
    ...(result.ttsEndpoint ? { ttsEndpoint: result.ttsEndpoint } : {}),
    ...(result.tts3WsEndpoint ? { tts3WsEndpoint: result.tts3WsEndpoint } : {}),
    ...(result.tts3HttpEndpoint ? { tts3HttpEndpoint: result.tts3HttpEndpoint } : {}),
    ...(result.defaultVoice ? { defaultVoice: result.defaultVoice } : {}),
    ...(result.defaultLanguage ? { defaultLanguage: result.defaultLanguage } : {}),
    ...(result.model ? { model: result.model } : {}),
    ...(volcHostAclMeta ? volcHostAclMeta : {}),
  }, { ...budgetHeaders, ...policyHeaders });
}

app.http('speechCapabilitiesGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'speech/capabilities',
  handler: (request) => handleGetSpeechCapabilities(request),
});

app.http('speechTtsPost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'speech/tts',
  handler: (request) => handlePostSpeechTts(request),
});

app.http('speechSttPost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'speech/stt',
  handler: (request) => handlePostSpeechStt(request),
});

app.http('speechTokenPost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'speech/token',
  handler: (request) => handlePostSpeechToken(request),
});

module.exports = {
  handleGetSpeechCapabilities,
  handlePostSpeechTts,
  handlePostSpeechStt,
  handlePostSpeechToken,
};
