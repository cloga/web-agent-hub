'use strict';

// Credentials stay on hosts. Only bounded display metadata and bindings cross this boundary.
const PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPO_RE = /^[a-z0-9](?:[a-z0-9-]{0,38})\/(?:[a-z0-9._-]{1,100}|\*)$/;
const MAX_PROFILES = 16;
const ERROR_CODES = new Set([
  'cli_unavailable', 'auth_required', 'login_failed', 'timeout', 'cancelled',
  'invalid_profile', 'invalid_tenant', 'subscription_not_found', 'operation_failed',
  'profile_busy', 'default_profile_forbidden',
  'azure_operation_failed',
]);

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function isValidProfileId(value) {
  return typeof value === 'string' && PROFILE_RE.test(value);
}
function uuid(value) {
  return typeof value === 'string' && UUID_RE.test(value) ? value.toLowerCase() : '';
}
function timestamp(value) {
  if (typeof value !== 'string' || value.length > 40) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
function display(value, max = 80) {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) return '';
  if (/(?:bearer|access.?token|refresh.?token|client.?secret|password|authorization)\s*[:= ]/i.test(value)
    || /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|[A-Za-z0-9_+/-]{64,}/.test(value)) return '';
  return value.trim();
}
function user(value) {
  if (uuid(value)) return uuid(value);
  return typeof value === 'string' && value.length <= 120
    && /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-zA-Z0-9.-]{1,80}$/.test(value) ? value : '';
}
function sanitizeAzureAuth(raw) {
  if (!isObject(raw)) return null;
  const seen = new Set();
  const profiles = [];
  for (const item of (Array.isArray(raw.profiles) ? raw.profiles.slice(0, 64) : [])) {
    if (!isObject(item) || !isValidProfileId(item.profileId) || seen.has(item.profileId)) continue;
    seen.add(item.profileId);
    const subscriptions = [];
    const ids = new Set();
    for (const sub of (Array.isArray(item.subscriptions) ? item.subscriptions.slice(0, 50) : [])) {
      if (!isObject(sub) || !uuid(sub.id) || ids.has(uuid(sub.id))) continue;
      ids.add(uuid(sub.id));
      subscriptions.push({
        id: uuid(sub.id), name: display(sub.name), tenantId: uuid(sub.tenantId), isDefault: sub.isDefault === true,
      });
      if (subscriptions.length === 10) break;
    }
    profiles.push({
      profileId: item.profileId,
      isDefault: item.profileId === 'default',
      status: ['authenticated', 'auth_required', 'error'].includes(item.status) ? item.status : 'error',
      user: user(item.user),
      tenantId: uuid(item.tenantId),
      ...(display(item.tenantDisplayName) ? { tenantDisplayName: display(item.tenantDisplayName) } : {}),
      subscriptionId: uuid(item.subscriptionId),
      subscriptionName: display(item.subscriptionName),
      subscriptionCount: Number.isSafeInteger(item.subscriptionCount)
        ? Math.max(subscriptions.length, Math.min(10000, Math.max(0, item.subscriptionCount))) : subscriptions.length,
      subscriptions,
      ...(ERROR_CODES.has(item.error) ? { error: item.error } : {}),
    });
    if (profiles.length === MAX_PROFILES) break;
  }
  const cliVersion = typeof raw.cliVersion === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(raw.cliVersion) ? raw.cliVersion : '';
  return {
    cliAvailable: raw.cliAvailable === true,
    ...(cliVersion ? { cliVersion } : {}),
    checkedAt: timestamp(raw.checkedAt),
    profiles,
  };
}
function azureDirectorySummary(raw) {
  const safe = sanitizeAzureAuth(raw);
  if (!safe) return null;
  return {
    cliAvailable: safe.cliAvailable, checkedAt: safe.checkedAt,
    profiles: safe.profiles.map(({ profileId, status, user: identity, tenantId, subscriptionId, subscriptionName }) => ({
      profileId, status, user: identity, tenantId, subscriptionId, subscriptionName,
    })),
  };
}
function normalizeRepo(raw, wildcard = false) {
  if (typeof raw !== 'string' || raw.length > 140) return '';
  const repo = raw.toLowerCase();
  return REPO_RE.test(repo) && (wildcard || !repo.endsWith('/*'))
    && !repo.split('/').some((part) => part === '.' || part === '..' || part.endsWith('.git')) ? repo : '';
}
function invalidInput() {
  return Object.assign(new Error('Invalid Azure configuration.'), { code: 'invalid_azure_config' });
}
function sanitizeAzureConfig(config) {
  if (!isObject(config) || !isObject(config.bindings)) throw invalidInput();
  const bindings = {};
  const entries = Object.entries(config.bindings);
  if (entries.length > 64) throw invalidInput();
  for (const [rawRepo, binding] of entries) {
    const repo = normalizeRepo(rawRepo, true);
    if (!repo || !isObject(binding) || !isValidProfileId(binding.profileId) || Object.hasOwn(bindings, repo)) throw invalidInput();
    const clean = { profileId: binding.profileId };
    for (const field of ['subscriptionId', 'tenantId']) {
      if (binding[field] !== undefined) {
        if (!uuid(binding[field])) throw invalidInput();
        clean[field] = uuid(binding[field]);
      }
    }
    if (binding.label !== undefined) {
      const label = display(binding.label, 60);
      if (!label) throw invalidInput();
      clean.label = label;
    }
    bindings[repo] = clean;
  }
  return { bindings };
}
function resolveAzureBindingForRepo(bindings, rawRepo) {
  const repo = normalizeRepo(rawRepo);
  if (isObject(bindings) && isObject(bindings.bindings)) bindings = bindings.bindings;
  if (!repo || !isObject(bindings)) return null;
  const key = Object.hasOwn(bindings, repo) ? repo : `${repo.split('/')[0]}/*`;
  if (!Object.hasOwn(bindings, key)) return null;
  const safe = sanitizeAzureConfig({ bindings: { [key]: bindings[key] } }).bindings[key];
  const { profileId, subscriptionId, tenantId } = safe;
  return { profileId, ...(subscriptionId ? { subscriptionId } : {}), ...(tenantId ? { tenantId } : {}) };
}
function parseAzureOverride({ azureProfileId, azureSubscriptionId }) {
  if (azureProfileId === undefined && azureSubscriptionId === undefined) return {};
  if (azureProfileId === null && azureSubscriptionId == null) {
    return { azureProfileId: null, azureSubscriptionId: null };
  }
  if (!isValidProfileId(azureProfileId) || (azureSubscriptionId != null && !uuid(azureSubscriptionId))) throw invalidInput();
  return { azureProfileId, azureSubscriptionId: uuid(azureSubscriptionId) || null };
}
const OPERATION_STATUSES = new Set(['pending', 'code_ready', 'succeeded', 'failed', 'cancelled', 'timed_out']);
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timed_out']);
function safeOperationStatus(raw, record) {
  const status = OPERATION_STATUSES.has(raw.status) ? raw.status : 'failed';
  const safe = {
    operationId: record.operationId, hostId: record.hostId, profileId: record.profileId,
    status, expiresAt: record.expiresAt,
  };
  if (status === 'code_ready' && record.action === 'login') {
    try {
      const url = new URL(raw.verificationUri);
      if (url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.search && !url.hash
        && ((['microsoft.com', 'www.microsoft.com', 'aka.ms'].includes(url.hostname) && url.pathname === '/devicelogin')
          || (url.hostname === 'login.microsoftonline.com' && url.pathname === '/common/oauth2/deviceauth'))
        && typeof raw.userCode === 'string' && /^[A-Z0-9-]{6,20}$/.test(raw.userCode)) {
        safe.verificationUri = url.href;
        safe.userCode = raw.userCode;
      } else throw new Error();
    } catch { return { ...safe, status: 'failed', error: 'operation_failed' }; }
  }
  if (ERROR_CODES.has(raw.error)) safe.error = raw.error;
  if (status === 'succeeded' && isObject(raw.profile) && raw.profile.profileId === record.profileId) {
    safe.profile = sanitizeAzureAuth({ profiles: [raw.profile] }).profiles[0];
  }
  return safe;
}
module.exports = {
  isObject, isValidProfileId, uuid, display, sanitizeAzureAuth, azureDirectorySummary,
  normalizeRepo, sanitizeAzureConfig, resolveAzureBindingForRepo, parseAzureOverride,
  OPERATION_STATUSES, TERMINAL, safeOperationStatus,
};
