'use strict';

const crypto = require('node:crypto');
const { checkMaskedSecrets, validateCapabilityKey } = require('./capabilityValidator');
const { getCapabilityVaultCatalog, resolveVolcengineRealtimeModel } = require('./capabilityRegistry');

const VAULT_SCRYPT_SALT = 'web-agent-hub-capability-vault-v1';
const CAS_MAX_RETRIES = 4;
const MAX_FIELD_LENGTH = 2048;
const DEFAULT_VAULT_CACHE_TTL_MS = 30_000;
const MAX_VAULT_CACHE_TTL_MS = 300_000;

const KEY_ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const RESERVED_KEY_IDS = new Set(['__proto__', 'constructor', 'prototype']);

const CUSTOM_KEY_FIELDS = Object.freeze(['apiKey', 'baseUrl', 'note']);
const CUSTOM_SECRET_FIELDS = Object.freeze(['apiKey']);

const SPEECH_ENV_KEYS = Object.freeze([
  'HUB_AZURE_SPEECH_KEY',
  'AZURE_SPEECH_KEY',
  'HUB_AZURE_SPEECH_REGION',
  'AZURE_SPEECH_REGION',
  'HUB_AZURE_SPEECH_VOICE',
  'HUB_AZURE_SPEECH_LANGUAGE',
  'HUB_VOLCENGINE_ASR_API_KEY',
  'HUB_VOLCENGINE_API_KEY',
  'HUB_VOLCENGINE_TTS_VOICE',
  'HUB_VOLCENGINE_ASR_REALTIME_MODEL',
  'HUB_VOLCENGINE_ASR_REALTIME_URL',
  'HUB_VOLCENGINE_ASR_RESOURCE_ID',
  'HUB_VOLCENGINE_TTS_V3_URL',
  'HUB_VOLCENGINE_TTS_URL',
  'HUB_VOLCENGINE_ASR_URL',
  'HUB_SPEECH_DEFAULT_PROVIDER',
]);

const CAPABILITY_KEY_TEMPLATES = Object.freeze({
  azure_speech: Object.freeze({ keyId: 'azure_speech', label: 'Azure Speech (TTS / STT)', fields: Object.freeze(['key', 'region', 'defaultVoice', 'defaultLanguage']), secretFields: Object.freeze(['key']) }),
  volcengine_speech: Object.freeze({ keyId: 'volcengine_speech', label: '火山豆包语音 (TTS / ASR)', fields: Object.freeze(['apiKey', 'defaultVoice', 'realtimeModel', 'realtimeEndpoint']), secretFields: Object.freeze(['apiKey']) }),
  volcengine_billing: Object.freeze({ keyId: 'volcengine_billing', label: '火山引擎费用 (Billing OpenAPI)', fields: Object.freeze(['accessKeyId', 'secretAccessKey', 'dailyBudget']), secretFields: Object.freeze(['secretAccessKey']) }),
  deepseek: Object.freeze({ keyId: 'deepseek', label: 'DeepSeek API', fields: Object.freeze(['apiKey', 'baseUrl']), secretFields: Object.freeze(['apiKey']) }),
  vision_model: Object.freeze({ keyId: 'vision_model', label: '视觉理解模型 (Vision VLM)', fields: Object.freeze(['apiKey', 'baseUrl', 'model']), secretFields: Object.freeze(['apiKey']) }),
});

const derivedKeyCache = new Map();
const vaultReadCache = new WeakMap();
const vaultCacheGeneration = new WeakMap();

function resolveVaultCacheTtlMs(env = process.env, explicitTtlMs = undefined) {
  const raw = explicitTtlMs !== undefined ? explicitTtlMs : env?.HUB_VAULT_CACHE_TTL_MS;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_VAULT_CACHE_TTL_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_VAULT_CACHE_TTL_MS, Math.trunc(n));
}

function invalidateVaultCache(store) {
  if (store && typeof store === 'object') {
    vaultCacheGeneration.set(store, (vaultCacheGeneration.get(store) || 0) + 1);
    vaultReadCache.delete(store);
  }
}

async function readVaultWithCache(store, { env = process.env, now = Date.now(), ttlMs, bypassCache = false } = {}) {
  const effectiveTtl = bypassCache ? 0 : resolveVaultCacheTtlMs(env, ttlMs);
  const canCache = effectiveTtl > 0 && store && typeof store === 'object';
  const versionBefore = store?._capabilityVaultVersion;
  const genBefore = canCache ? (vaultCacheGeneration.get(store) || 0) : 0;
  if (canCache) {
    const cached = vaultReadCache.get(store);
    if (
      cached
      && cached.storeVersion === versionBefore
      && cached.generation === genBefore
      && (now - cached.fetchedAt) >= 0
      && (now - cached.fetchedAt) < effectiveTtl
    ) {
      return cached.snapshot;
    }
  }
  const snapshot = await store.getCapabilityVault();
  if (
    canCache
    && store._capabilityVaultVersion === versionBefore
    && (vaultCacheGeneration.get(store) || 0) === genBefore
  ) {
    vaultReadCache.set(store, {
      snapshot,
      fetchedAt: now,
      storeVersion: versionBefore,
      generation: genBefore,
    });
  }
  return snapshot;
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const cleanText = (raw, maxLen = 120) => (typeof raw === 'string' ? raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, maxLen) : '');
const getVaultSecretMaterial = (env = process.env) => String(env?.HUB_VAULT_KEY || env?.HUB_SESSION_SECRET || '').trim();
const fail = (status, code, error) => ({ ok: false, status, code, error });
const vaultSecretMissingResult = () => fail(503, 'VAULT_SECRET_MISSING', 'Vault encryption secret is not configured.');

function deriveVaultKey(secretMaterial) {
  const secret = String(secretMaterial || '').trim();
  if (!secret) return null;
  let key = derivedKeyCache.get(secret);
  if (!key) {
    if (derivedKeyCache.size >= 16) derivedKeyCache.clear();
    key = crypto.scryptSync(secret, VAULT_SCRYPT_SALT, 32);
    derivedKeyCache.set(secret, key);
  }
  return key;
}

function encryptFields(fieldsObj, secretMaterial) {
  const key = deriveVaultKey(secretMaterial);
  if (!key) throw new Error('Vault encryption secret is not configured.');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(isPlainObject(fieldsObj) ? fieldsObj : {}), 'utf8')), cipher.final()]);
  return { alg: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}

function decryptFields(envelope, secretMaterial) {
  if (!isPlainObject(envelope) || envelope.alg !== 'aes-256-gcm') return null;
  if (typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string' || typeof envelope.ct !== 'string') return null;
  const key = deriveVaultKey(secretMaterial);
  if (!key) return null;
  try {
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    const ct = Buffer.from(envelope.ct, 'base64');
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const parsed = JSON.parse(Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function maskSecret(value) {
  const v = String(value || '').trim();
  if (!v) return '';
  return v.length <= 10 ? '****' : `${v.slice(0, 3)}****${v.slice(-4)}`;
}

function sanitizeKeyId(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || RESERVED_KEY_IDS.has(trimmed)) return '';
  if (Object.prototype.hasOwnProperty.call(CAPABILITY_KEY_TEMPLATES, trimmed)) return trimmed;
  return KEY_ID_RE.test(trimmed) ? trimmed : '';
}

function normalizeVault(raw) {
  const keys = Object.create(null);
  if (isPlainObject(raw) && isPlainObject(raw.keys)) {
    for (const [k, v] of Object.entries(raw.keys)) {
      const cleanId = sanitizeKeyId(k);
      if (cleanId && isPlainObject(v)) keys[cleanId] = v;
    }
  }
  return { keys };
}

function getKeySpec(keyId) {
  const template = Object.prototype.hasOwnProperty.call(CAPABILITY_KEY_TEMPLATES, keyId) ? CAPABILITY_KEY_TEMPLATES[keyId] : null;
  return {
    template,
    builtIn: Boolean(template),
    fields: template ? template.fields : CUSTOM_KEY_FIELDS,
    secretFields: template ? template.secretFields : CUSTOM_SECRET_FIELDS,
  };
}

function projectMaskedItem(keyId, entry, decryptedFields) {
  const spec = getKeySpec(keyId);
  const secretSet = new Set(spec.secretFields);
  const hasVaultOverride = Boolean(entry);
  const effectiveFields = hasVaultOverride ? decryptedFields : null;
  const source = hasVaultOverride ? 'vault' : 'none';
  const maskedFields = {};
  for (const field of spec.fields) {
    let rawVal = effectiveFields && typeof effectiveFields[field] === 'string'
      ? effectiveFields[field]
      : (keyId === 'volcengine_speech' && field === 'apiKey' && typeof effectiveFields?.realtimeApiKey === 'string'
        ? effectiveFields.realtimeApiKey
        : '');
    if (keyId === 'volcengine_speech' && field === 'realtimeModel' && rawVal) {
      rawVal = resolveVolcengineRealtimeModel(rawVal);
    }
    maskedFields[field] = secretSet.has(field) ? maskSecret(rawVal) : rawVal;
  }
  return {
    keyId,
    label: spec.template ? spec.template.label : (cleanText(entry?.label, 80) || keyId),
    builtIn: spec.builtIn,
    configured: source !== 'none',
    source,
    hasVaultOverride,
    fields: maskedFields,
    secretFields: [...spec.secretFields],
    verified: isPlainObject(entry?.verified) ? entry.verified : null,
    updatedAt: typeof entry?.updatedAt === 'string' ? entry.updatedAt : null,
    updatedBy: cleanText(entry?.updatedBy, 80),
  };
}

function mergeKeyFields(cleanKeyId, spec, existingFields, incomingFields) {
  const secretSet = new Set(spec.secretFields);
  const merged = {};
  for (const field of spec.fields) {
    const prev = typeof existingFields[field] === 'string'
      ? existingFields[field]
      : (cleanKeyId === 'volcengine_speech' && field === 'apiKey' && typeof existingFields.realtimeApiKey === 'string'
        ? existingFields.realtimeApiKey
        : '');
    let next;
    if (Object.prototype.hasOwnProperty.call(incomingFields, field) && incomingFields[field] !== undefined && incomingFields[field] !== null) {
      const nextVal = String(incomingFields[field]).trim().slice(0, MAX_FIELD_LENGTH);
      next = secretSet.has(field) ? (nextVal || prev) : nextVal;
    } else {
      next = prev;
    }
    let normalized = cleanKeyId === 'azure_speech' && field === 'region' ? next.toLowerCase() : next;
    if (cleanKeyId === 'volcengine_speech' && field === 'realtimeModel' && normalized) {
      normalized = resolveVolcengineRealtimeModel(normalized);
    }
    merged[field] = normalized;
  }
  return merged;
}

async function listCapabilityKeys(store, { env = process.env } = {}) {
  const secretMaterial = getVaultSecretMaterial(env);
  const vaultReady = Boolean(secretMaterial);
  const vault = normalizeVault((await store.getCapabilityVault())?.value);
  const builtInIds = Object.keys(CAPABILITY_KEY_TEMPLATES);
  const orderedIds = [...builtInIds, ...Object.keys(vault.keys).filter((id) => !CAPABILITY_KEY_TEMPLATES[id]).sort()];
  const keys = orderedIds.map((keyId) => {
    const entry = vault.keys[keyId] || null;
    const decrypted = entry && vaultReady ? decryptFields(entry.encrypted, secretMaterial) : null;
    return projectMaskedItem(keyId, entry, decrypted);
  });
  return { ok: true, vaultReady, keys, catalog: getCapabilityVaultCatalog() };
}

async function upsertCapabilityKey(
  store,
  { keyId, fields = {}, label, updatedBy = '', env = process.env, now = Date.now(), fetchImpl, wsProbeImpl, lookupImpl, timeoutMs, allowLoopbackWs = false, allowLoopbackHttp = false } = {},
) {
  const secretMaterial = getVaultSecretMaterial(env);
  if (!secretMaterial) return vaultSecretMissingResult();
  const cleanKeyId = sanitizeKeyId(keyId);
  if (!cleanKeyId) return fail(400, 'INVALID_KEY_ID', 'Invalid capability keyId.');
  if (fields !== undefined && !isPlainObject(fields)) return fail(400, 'INVALID_FIELDS', 'Field fields must be an object.');

  const spec = getKeySpec(cleanKeyId);
  const incomingFields = isPlainObject(fields) ? fields : {};
  const maskedErr = checkMaskedSecrets(incomingFields, spec.secretFields);
  if (maskedErr) return maskedErr;

  let lastValidatedSig = '';
  let lastValidation = null;

  for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt++) {
    const current = await store.getCapabilityVault();
    const vault = normalizeVault(current?.value);
    const existing = vault.keys[cleanKeyId] || null;
    const existingFields = existing?.encrypted ? (decryptFields(existing.encrypted, secretMaterial) || {}) : {};
    const merged = mergeKeyFields(cleanKeyId, spec, existingFields, incomingFields);

    const sig = JSON.stringify(merged);
    if (sig !== lastValidatedSig) {
      lastValidation = await validateCapabilityKey(cleanKeyId, merged, { fetchImpl, wsProbeImpl, lookupImpl, timeoutMs, allowLoopbackWs, allowLoopbackHttp, now });
      lastValidatedSig = sig;
    }
    if (!lastValidation.ok) {
      return {
        ok: false,
        status: lastValidation.status || 422,
        code: lastValidation.code || 'CREDENTIAL_VALIDATION_FAILED',
        error: lastValidation.error || 'Credential validation failed.',
        ...(lastValidation.checks ? { checks: lastValidation.checks } : {}),
      };
    }

    const entry = {
      keyId: cleanKeyId,
      encrypted: encryptFields(merged, secretMaterial),
      updatedAt: new Date(now).toISOString(),
      updatedBy: cleanText(updatedBy, 80),
      ...(lastValidation.verified ? { verified: lastValidation.verified } : {}),
      ...(!spec.builtIn ? { label: cleanText(label, 80) || cleanText(existing?.label, 80) || cleanKeyId } : {}),
    };

    vault.keys[cleanKeyId] = entry;
    if (await store.saveCapabilityVault(current?.etag, { keys: { ...vault.keys } })) {
      invalidateVaultCache(store);
      return { ok: true, key: projectMaskedItem(cleanKeyId, entry, merged) };
    }
  }
  return fail(409, 'CONFLICT', 'Concurrent vault update conflict. Please retry.');
}

async function testCapabilityKey(
  store,
  { keyId, fields, env = process.env, fetchImpl, wsProbeImpl, lookupImpl, timeoutMs, allowLoopbackWs = false, allowLoopbackHttp = false, now = Date.now() } = {},
) {
  const secretMaterial = getVaultSecretMaterial(env);
  if (!secretMaterial) return vaultSecretMissingResult();
  const cleanKeyId = sanitizeKeyId(keyId);
  if (!cleanKeyId) return fail(400, 'INVALID_KEY_ID', 'Invalid capability keyId.');

  const spec = getKeySpec(cleanKeyId);
  const hasIncoming = fields !== undefined && fields !== null;
  if (hasIncoming) {
    if (!isPlainObject(fields)) return fail(400, 'INVALID_FIELDS', 'Field fields must be an object.');
    const maskedErr = checkMaskedSecrets(fields, spec.secretFields);
    if (maskedErr) return maskedErr;

    const current = await store.getCapabilityVault();
    const vault = normalizeVault(current?.value);
    const existing = vault.keys[cleanKeyId] || null;
    const existingFields = existing?.encrypted ? (decryptFields(existing.encrypted, secretMaterial) || {}) : {};
    const merged = mergeKeyFields(cleanKeyId, spec, existingFields, fields);

    const val = await validateCapabilityKey(cleanKeyId, merged, { fetchImpl, wsProbeImpl, lookupImpl, timeoutMs, allowLoopbackWs, allowLoopbackHttp, now });
    if (!val.ok) {
      return {
        ok: false,
        status: val.status || 422,
        code: val.code || 'CREDENTIAL_VALIDATION_FAILED',
        error: val.error || 'Credential validation failed.',
        ...(val.checks ? { checks: val.checks } : {}),
      };
    }
    return { ok: true, keyId: cleanKeyId, saved: false, verified: val.verified || null };
  }

  const initial = await store.getCapabilityVault();
  const initialVault = normalizeVault(initial?.value);
  const initialEntry = initialVault.keys[cleanKeyId] || null;
  if (!initialEntry) return fail(404, 'KEY_NOT_FOUND', '未找到已保存的密钥配置。');
  const snapEnc = initialEntry.encrypted;
  if (!isPlainObject(snapEnc) || typeof snapEnc.ct !== 'string' || typeof snapEnc.iv !== 'string' || typeof snapEnc.tag !== 'string') {
    return fail(500, 'VAULT_DECRYPT_FAILED', '无法解密已保存的密钥配置。');
  }
  const expectedEnc = { ct: snapEnc.ct, iv: snapEnc.iv, tag: snapEnc.tag };
  const savedFields = decryptFields(snapEnc, secretMaterial);
  if (!savedFields) return fail(500, 'VAULT_DECRYPT_FAILED', '无法解密已保存的密钥配置。');
  const normalizedFields = mergeKeyFields(cleanKeyId, spec, savedFields, {});

  const val = await validateCapabilityKey(cleanKeyId, normalizedFields, { fetchImpl, wsProbeImpl, lookupImpl, timeoutMs, allowLoopbackWs, allowLoopbackHttp, now });
  if (!val.ok) {
    return {
      ok: false,
      status: val.status || 422,
      code: val.code || 'CREDENTIAL_VALIDATION_FAILED',
      error: val.error || 'Credential validation failed.',
      ...(val.checks ? { checks: val.checks } : {}),
    };
  }
  if (!val.verified) {
    return {
      ok: true,
      keyId: cleanKeyId,
      saved: false,
      verified: null,
      key: projectMaskedItem(cleanKeyId, initialEntry, normalizedFields),
    };
  }

  for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt++) {
    const current = attempt === 0 ? initial : await store.getCapabilityVault();
    const vault = normalizeVault(current?.value);
    const existing = vault.keys[cleanKeyId] || null;
    const enc = existing?.encrypted;
    const sameCiphertext = Boolean(
      existing
      && isPlainObject(enc)
      && enc.ct === expectedEnc.ct
      && enc.iv === expectedEnc.iv
      && enc.tag === expectedEnc.tag,
    );
    if (!sameCiphertext) {
      return fail(409, 'CONFLICT', '校验期间密钥已被并发修改或删除，未覆盖最新校验状态，请重新测试。');
    }
    const updatedEntry = { ...existing, verified: val.verified };
    vault.keys[cleanKeyId] = updatedEntry;
    if (await store.saveCapabilityVault(current?.etag, { keys: { ...vault.keys } })) {
      invalidateVaultCache(store);
      return {
        ok: true,
        keyId: cleanKeyId,
        saved: true,
        verified: val.verified,
        key: projectMaskedItem(cleanKeyId, updatedEntry, normalizedFields),
      };
    }
  }
  return fail(409, 'CONFLICT', 'Concurrent vault update conflict. Please retry.');
}

async function deleteCapabilityKey(store, { keyId, env = process.env } = {}) {
  const secretMaterial = getVaultSecretMaterial(env);
  if (!secretMaterial) return vaultSecretMissingResult();
  const cleanKeyId = sanitizeKeyId(keyId);
  if (!cleanKeyId) return fail(400, 'INVALID_KEY_ID', 'Invalid capability keyId.');

  for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt++) {
    const current = await store.getCapabilityVault();
    const vault = normalizeVault(current?.value);
    if (!vault.keys[cleanKeyId]) return { ok: true, deleted: false, keyId: cleanKeyId };
    delete vault.keys[cleanKeyId];
    if (await store.saveCapabilityVault(current?.etag, { keys: { ...vault.keys } })) {
      invalidateVaultCache(store);
      return { ok: true, deleted: true, keyId: cleanKeyId };
    }
  }
  return fail(409, 'CONFLICT', 'Concurrent vault update conflict. Please retry.');
}

async function resolveSpeechEnvWithVault(store, baseEnv = process.env, { now = Date.now(), ttlMs, bypassCache = false } = {}) {
  const overlay = { ...(baseEnv && typeof baseEnv === 'object' ? baseEnv : {}) };
  for (const key of SPEECH_ENV_KEYS) delete overlay[key];
  delete overlay.__speechVaultError;
  delete overlay.__speechVaultMeta;

  if (!store || typeof store.getCapabilityVault !== 'function') {
    overlay.__speechVaultError = {
      status: 503,
      code: 'VAULT_READ_FAILED',
      error: '读取云能力密钥库失败：存储实例不可用。',
      hint: '请检查云端存储连接状态后重试。',
    };
    return overlay;
  }

  const secretMaterial = getVaultSecretMaterial(baseEnv);
  if (!secretMaterial) {
    overlay.__speechVaultError = {
      status: 503,
      code: 'VAULT_SECRET_MISSING',
      error: '云能力密钥库加密密钥（HUB_VAULT_KEY / HUB_SESSION_SECRET）未配置，无法读取语音密钥。',
      hint: '请在云端应用配置中检查 HUB_VAULT_KEY 或 HUB_SESSION_SECRET。',
    };
    return overlay;
  }

  let current;
  try {
    current = await readVaultWithCache(store, { env: baseEnv, now, ttlMs, bypassCache });
  } catch (err) {
    overlay.__speechVaultError = {
      status: 503,
      code: 'VAULT_READ_FAILED',
      error: `读取云能力密钥库失败：${err?.message || 'unknown error'}`,
      hint: '请检查云端存储连接状态后重试。',
    };
    return overlay;
  }

  const keys = normalizeVault(current?.value).keys;
  const az = keys.azure_speech?.encrypted ? decryptFields(keys.azure_speech.encrypted, secretMaterial) : null;
  if (az) {
    if (az.key) overlay.HUB_AZURE_SPEECH_KEY = az.key;
    if (az.region) overlay.HUB_AZURE_SPEECH_REGION = az.region;
    if (az.defaultVoice) overlay.HUB_AZURE_SPEECH_VOICE = az.defaultVoice;
    if (az.defaultLanguage) overlay.HUB_AZURE_SPEECH_LANGUAGE = az.defaultLanguage;
  }
  const vc = keys.volcengine_speech?.encrypted ? decryptFields(keys.volcengine_speech.encrypted, secretMaterial) : null;
  if (vc) {
    const apiKey = vc.apiKey || vc.realtimeApiKey;
    if (apiKey) overlay.HUB_VOLCENGINE_ASR_API_KEY = apiKey;
    if (vc.defaultVoice) overlay.HUB_VOLCENGINE_TTS_VOICE = vc.defaultVoice;
    if (vc.realtimeModel) overlay.HUB_VOLCENGINE_ASR_REALTIME_MODEL = resolveVolcengineRealtimeModel(vc.realtimeModel);
    if (vc.realtimeEndpoint) overlay.HUB_VOLCENGINE_ASR_REALTIME_URL = vc.realtimeEndpoint;
  }

  overlay.__speechVaultMeta = {
    azure: { verified: isPlainObject(keys.azure_speech?.verified) ? keys.azure_speech.verified : null },
    volcengine: { verified: isPlainObject(keys.volcengine_speech?.verified) ? keys.volcengine_speech.verified : null },
  };
  return overlay;
}

async function resolveVisionConfigWithVault(store, baseEnv = process.env, { now = Date.now(), ttlMs, bypassCache = false } = {}) {
  if (!store || typeof store.getCapabilityVault !== 'function') {
    return {
      ok: false,
      configured: false,
      config: null,
      error: {
        status: 503,
        code: 'VAULT_READ_FAILED',
        error: '读取云能力密钥库失败：存储实例不可用。',
        hint: '请检查云端存储连接状态后重试。',
      },
    };
  }

  const secretMaterial = getVaultSecretMaterial(baseEnv);
  if (!secretMaterial) {
    return {
      ok: false,
      configured: false,
      config: null,
      error: {
        status: 503,
        code: 'VAULT_SECRET_MISSING',
        error: '云能力密钥库加密密钥（HUB_VAULT_KEY / HUB_SESSION_SECRET）未配置，无法读取视觉模型密钥。',
        hint: '请在云端应用配置中检查 HUB_VAULT_KEY 或 HUB_SESSION_SECRET。',
      },
    };
  }

  let current;
  try {
    current = await readVaultWithCache(store, { env: baseEnv, now, ttlMs, bypassCache });
  } catch (err) {
    return {
      ok: false,
      configured: false,
      config: null,
      error: {
        status: 503,
        code: 'VAULT_READ_FAILED',
        error: `读取云能力密钥库失败：${err?.message || 'unknown error'}`,
        hint: '请检查云端存储连接状态后重试。',
      },
    };
  }

  const entry = normalizeVault(current?.value).keys.vision_model || null;
  if (!entry?.encrypted) {
    return { ok: true, configured: false, config: null, error: null };
  }

  const decrypted = decryptFields(entry.encrypted, secretMaterial);
  if (!decrypted) {
    return {
      ok: false,
      configured: false,
      config: null,
      error: {
        status: 503,
        code: 'VAULT_DECRYPT_FAILED',
        error: '无法解密视觉模型密钥配置。',
        hint: '请检查云端 HUB_VAULT_KEY / HUB_SESSION_SECRET，或前往「设置 → 云能力密钥」重新保存 vision_model。',
      },
    };
  }

  const apiKey = String(decrypted.apiKey || '').trim();
  const baseUrl = String(decrypted.baseUrl || '').trim();
  const model = String(decrypted.model || '').trim();
  if (!apiKey || !baseUrl || !model) {
    return { ok: true, configured: false, config: null, error: null };
  }

  return {
    ok: true,
    configured: true,
    config: {
      provider: 'vision_model',
      apiKey,
      baseUrl,
      model,
      verified: isPlainObject(entry.verified) ? entry.verified : null,
    },
    error: null,
  };
}

async function resolveCapabilityKeyFields(store, keyId, env = process.env, { now = Date.now(), ttlMs, bypassCache = false } = {}) {
  const cleanKeyId = sanitizeKeyId(keyId);
  if (!cleanKeyId || !store || typeof store.getCapabilityVault !== 'function') return null;
  const secretMaterial = getVaultSecretMaterial(env);
  if (!secretMaterial) return null;
  const current = await readVaultWithCache(store, { env, now, ttlMs, bypassCache });
  const entry = normalizeVault(current?.value).keys[cleanKeyId];
  if (!entry?.encrypted) return null;
  return decryptFields(entry.encrypted, secretMaterial);
}

module.exports = {
  CAPABILITY_KEY_TEMPLATES,
  DEFAULT_VAULT_CACHE_TTL_MS,
  SPEECH_ENV_KEYS,
  getVaultSecretMaterial,
  encryptFields,
  decryptFields,
  maskSecret,
  sanitizeKeyId,
  invalidateVaultCache,
  listCapabilityKeys,
  upsertCapabilityKey,
  testCapabilityKey,
  deleteCapabilityKey,
  resolveCapabilityKeyFields,
  resolveSpeechEnvWithVault,
  resolveVisionConfigWithVault,
};
