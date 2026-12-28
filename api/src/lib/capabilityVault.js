'use strict';

const crypto = require('node:crypto');

const VAULT_SCRYPT_SALT = 'web-agent-hub-capability-vault-v1';
const CAS_MAX_RETRIES = 4;
const MAX_ALLOWED_HOSTS = 32;
const MAX_FIELD_LENGTH = 2048;

const KEY_ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const ALLOWED_HOST_RE = /^(?:\*|[a-zA-Z0-9_.:-]{1,80})$/;
const RESERVED_KEY_IDS = new Set(['__proto__', 'constructor', 'prototype']);

const CUSTOM_KEY_FIELDS = Object.freeze(['apiKey', 'baseUrl', 'note']);
const CUSTOM_SECRET_FIELDS = Object.freeze(['apiKey']);

const CAPABILITY_KEY_TEMPLATES = Object.freeze({
  azure_speech: Object.freeze({ keyId: 'azure_speech', label: 'Azure Speech (TTS / STT)', fields: Object.freeze(['key', 'region', 'defaultVoice', 'defaultLanguage']), secretFields: Object.freeze(['key']) }),
  volcengine_speech: Object.freeze({ keyId: 'volcengine_speech', label: '火山豆包语音 (TTS / ASR)', fields: Object.freeze(['appId', 'token', 'cluster', 'defaultVoice', 'asrResourceId', 'realtimeApiKey', 'realtimeModel', 'realtimeEndpoint']), secretFields: Object.freeze(['token', 'realtimeApiKey']) }),
  deepseek: Object.freeze({ keyId: 'deepseek', label: 'DeepSeek API', fields: Object.freeze(['apiKey', 'baseUrl']), secretFields: Object.freeze(['apiKey']) }),
});

const derivedKeyCache = new Map();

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

function sanitizeAllowedHosts(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const result = [];
  for (const item of raw) {
    if (result.length >= MAX_ALLOWED_HOSTS) break;
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || !ALLOWED_HOST_RE.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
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

function getEnvFallbackFields(keyId, env = process.env) {
  if (!env || typeof env !== 'object') return null;
  if (keyId === 'azure_speech') {
    const key = String(env.HUB_AZURE_SPEECH_KEY || '').trim();
    const region = String(env.HUB_AZURE_SPEECH_REGION || '').trim();
    if (!key || !region) return null;
    return {
      key,
      region,
      defaultVoice: String(env.HUB_AZURE_SPEECH_VOICE || '').trim(),
      defaultLanguage: String(env.HUB_AZURE_SPEECH_LANGUAGE || '').trim(),
    };
  }
  if (keyId === 'volcengine_speech') {
    const appId = String(env.HUB_VOLCENGINE_SPEECH_APP_ID || '').trim();
    const token = String(env.HUB_VOLCENGINE_SPEECH_TOKEN || '').trim();
    const realtimeApiKey = String(env.HUB_VOLCENGINE_ASR_API_KEY || '').trim();
    if ((!appId || !token) && !realtimeApiKey) return null;
    return {
      appId,
      token,
      realtimeApiKey,
      realtimeModel: String(env.HUB_VOLCENGINE_ASR_REALTIME_MODEL || '').trim(),
      realtimeEndpoint: String(env.HUB_VOLCENGINE_ASR_REALTIME_URL || '').trim(),
      cluster: String(env.HUB_VOLCENGINE_SPEECH_CLUSTER || '').trim(),
      defaultVoice: String(env.HUB_VOLCENGINE_TTS_VOICE || '').trim(),
      asrResourceId: String(env.HUB_VOLCENGINE_ASR_RESOURCE_ID || '').trim(),
    };
  }
  return null;
}

function projectMaskedItem(keyId, entry, decryptedFields, envFallbackFields = null) {
  const spec = getKeySpec(keyId);
  const secretSet = new Set(spec.secretFields);
  const hasVaultOverride = Boolean(entry);
  const effectiveFields = hasVaultOverride ? decryptedFields : envFallbackFields;
  const source = hasVaultOverride ? 'vault' : (envFallbackFields ? 'env' : 'none');
  const maskedFields = {};
  for (const field of spec.fields) {
    const val = effectiveFields && typeof effectiveFields[field] === 'string' ? effectiveFields[field] : '';
    maskedFields[field] = secretSet.has(field) ? maskSecret(val) : val;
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
    allowWorkerFetch: Boolean(entry?.allowWorkerFetch),
    allowedHosts: sanitizeAllowedHosts(entry?.allowedHosts),
    updatedAt: typeof entry?.updatedAt === 'string' ? entry.updatedAt : null,
    updatedBy: cleanText(entry?.updatedBy, 80),
  };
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
    const envFallback = entry ? null : getEnvFallbackFields(keyId, env);
    return projectMaskedItem(keyId, entry, decrypted, envFallback);
  });
  return { ok: true, vaultReady, keys };
}

async function upsertCapabilityKey(store, { keyId, fields = {}, allowWorkerFetch, allowedHosts, label, updatedBy = '', env = process.env, now = Date.now() } = {}) {
  const secretMaterial = getVaultSecretMaterial(env);
  if (!secretMaterial) return vaultSecretMissingResult();
  const cleanKeyId = sanitizeKeyId(keyId);
  if (!cleanKeyId) return fail(400, 'INVALID_KEY_ID', 'Invalid capability keyId.');
  if (fields !== undefined && !isPlainObject(fields)) return fail(400, 'INVALID_FIELDS', 'Field fields must be an object.');

  const spec = getKeySpec(cleanKeyId);
  const secretSet = new Set(spec.secretFields);
  const incomingFields = isPlainObject(fields) ? fields : {};

  for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt++) {
    const current = await store.getCapabilityVault();
    const vault = normalizeVault(current?.value);
    const existing = vault.keys[cleanKeyId] || null;
    const existingFields = existing?.encrypted ? (decryptFields(existing.encrypted, secretMaterial) || {}) : {};

    const merged = {};
    for (const field of spec.fields) {
      const prev = typeof existingFields[field] === 'string' ? existingFields[field] : '';
      if (Object.prototype.hasOwnProperty.call(incomingFields, field) && incomingFields[field] !== undefined && incomingFields[field] !== null) {
        const nextVal = String(incomingFields[field]).trim().slice(0, MAX_FIELD_LENGTH);
        merged[field] = secretSet.has(field) ? (nextVal || prev) : nextVal;
      } else {
        merged[field] = prev;
      }
    }

    const entry = {
      keyId: cleanKeyId,
      encrypted: encryptFields(merged, secretMaterial),
      allowWorkerFetch: typeof allowWorkerFetch === 'boolean' ? allowWorkerFetch : Boolean(existing?.allowWorkerFetch),
      allowedHosts: Array.isArray(allowedHosts) ? sanitizeAllowedHosts(allowedHosts) : sanitizeAllowedHosts(existing?.allowedHosts),
      updatedAt: new Date(now).toISOString(),
      updatedBy: cleanText(updatedBy, 80),
      ...(!spec.builtIn ? { label: cleanText(label, 80) || cleanText(existing?.label, 80) || cleanKeyId } : {}),
    };

    vault.keys[cleanKeyId] = entry;
    if (await store.saveCapabilityVault(current?.etag, { keys: { ...vault.keys } })) {
      return { ok: true, key: projectMaskedItem(cleanKeyId, entry, merged) };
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
      return { ok: true, deleted: true, keyId: cleanKeyId };
    }
  }
  return fail(409, 'CONFLICT', 'Concurrent vault update conflict. Please retry.');
}

async function fetchCapabilityKeyForHost(store, { keyId, hostId, env = process.env } = {}) {
  const secretMaterial = getVaultSecretMaterial(env);
  if (!secretMaterial) return vaultSecretMissingResult();
  const cleanKeyId = sanitizeKeyId(keyId);
  if (!cleanKeyId) return fail(400, 'INVALID_KEY_ID', 'Invalid capability keyId.');

  const entry = normalizeVault((await store.getCapabilityVault())?.value).keys[cleanKeyId];
  if (!entry) return fail(404, 'NOT_FOUND', 'Capability key not found.');
  if (!entry.allowWorkerFetch) return fail(403, 'FETCH_DISABLED', 'Worker on-demand fetch is disabled for this key.');

  const allowedHosts = sanitizeAllowedHosts(entry.allowedHosts);
  const cleanHostId = String(hostId || '').trim();
  if (!allowedHosts.includes('*') && (!cleanHostId || !allowedHosts.includes(cleanHostId))) {
    return fail(403, 'HOST_NOT_ALLOWED', 'Host is not authorized to fetch this key.');
  }
  const fields = decryptFields(entry.encrypted, secretMaterial);
  if (!fields) return fail(500, 'DECRYPT_FAILED', 'Failed to decrypt capability key.');
  return { ok: true, keyId: cleanKeyId, fields, updatedAt: entry.updatedAt || null };
}

async function resolveSpeechEnvWithVault(store, baseEnv = process.env) {
  if (!store || typeof store.getCapabilityVault !== 'function') return baseEnv;
  const secretMaterial = getVaultSecretMaterial(baseEnv);
  if (!secretMaterial) return baseEnv;
  let current;
  try { current = await store.getCapabilityVault(); } catch { return baseEnv; }

  const keys = normalizeVault(current?.value).keys;
  if (!keys.azure_speech && !keys.volcengine_speech) return baseEnv;

  const overlay = { ...baseEnv };
  const az = keys.azure_speech?.encrypted ? decryptFields(keys.azure_speech.encrypted, secretMaterial) : null;
  if (az) {
    if (az.key) overlay.HUB_AZURE_SPEECH_KEY = az.key;
    if (az.region) overlay.HUB_AZURE_SPEECH_REGION = az.region;
    if (az.defaultVoice) overlay.HUB_AZURE_SPEECH_VOICE = az.defaultVoice;
    if (az.defaultLanguage) overlay.HUB_AZURE_SPEECH_LANGUAGE = az.defaultLanguage;
  }
  const vc = keys.volcengine_speech?.encrypted ? decryptFields(keys.volcengine_speech.encrypted, secretMaterial) : null;
  if (vc) {
    if (vc.appId) overlay.HUB_VOLCENGINE_SPEECH_APP_ID = vc.appId;
    if (vc.token) overlay.HUB_VOLCENGINE_SPEECH_TOKEN = vc.token;
    if (vc.cluster) overlay.HUB_VOLCENGINE_SPEECH_CLUSTER = vc.cluster;
    if (vc.defaultVoice) overlay.HUB_VOLCENGINE_TTS_VOICE = vc.defaultVoice;
    if (vc.asrResourceId) overlay.HUB_VOLCENGINE_ASR_RESOURCE_ID = vc.asrResourceId;
    if (vc.realtimeApiKey) overlay.HUB_VOLCENGINE_ASR_API_KEY = vc.realtimeApiKey;
    if (vc.realtimeModel) overlay.HUB_VOLCENGINE_ASR_REALTIME_MODEL = vc.realtimeModel;
    if (vc.realtimeEndpoint) overlay.HUB_VOLCENGINE_ASR_REALTIME_URL = vc.realtimeEndpoint;
  }
  return overlay;
}

module.exports = {
  CAPABILITY_KEY_TEMPLATES,
  getVaultSecretMaterial,
  encryptFields,
  decryptFields,
  maskSecret,
  sanitizeKeyId,
  sanitizeAllowedHosts,
  listCapabilityKeys,
  upsertCapabilityKey,
  deleteCapabilityKey,
  fetchCapabilityKeyForHost,
  resolveSpeechEnvWithVault,
};
