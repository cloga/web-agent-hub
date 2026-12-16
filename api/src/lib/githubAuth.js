'use strict';

const { isObject, uuid, display } = require('./azureAuth');

const PROFILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const PROFILE_STATUSES = new Set(['authenticated', 'auth_required', 'error']);
const OPERATION_STATUSES = new Set(['pending', 'code_ready', 'succeeded', 'failed', 'cancelled', 'timed_out']);
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timed_out']);
const OPERATION_TTL_MS = 10 * 60000;
const MAX_GITHUB_BINDINGS = 64;
const ERRORS = new Set(['cli_unavailable', 'cli_upgrade_required', 'auth_required', 'login_failed', 'timeout', 'cancelled',
  'invalid_profile', 'operation_failed', 'profile_busy', 'default_profile_forbidden', 'github_operation_failed',
  'device_login_unconfigured']);
const CLI_VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;

function isValidProfileId(value) {
  return typeof value === 'string' && PROFILE_RE.test(value) && !['default', 'native'].includes(value.toLowerCase());
}
function timestamp(value) {
  if (typeof value !== 'string' || value.length > 40 || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}
function login(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9](?:[a-zA-Z0-9_-]{0,37}[a-zA-Z0-9])?$/.test(value)
    && !/^(?:github_pat|gh[pousr]_)/i.test(value) ? value : '';
}
function sanitizeGithubAuth(raw) {
  if (!isObject(raw)) return null;
  const profiles = [], seen = new Set();
  for (const item of (Array.isArray(raw.profiles) ? raw.profiles.slice(0, 64) : [])) {
    if (!isObject(item) || !isValidProfileId(item.profileId) || seen.has(item.profileId)) continue;
    seen.add(item.profileId);
    const identity = login(item.login);
    const validHost = item.host === 'github.com';
    const status = PROFILE_STATUSES.has(item.status) ? item.status : 'error';
    const tokenExpiresAt = validHost && timestamp(item.tokenExpiresAt);
    const lastRefreshedAt = validHost && timestamp(item.lastRefreshedAt);
    profiles.push({
      profileId: item.profileId,
      status: status === 'authenticated' && (!identity || !validHost) ? 'error' : status,
      login: validHost ? identity : '', host: 'github.com', checkedAt: timestamp(item.checkedAt),
      ...(validHost && typeof item.refreshable === 'boolean' ? { refreshable: item.refreshable } : {}),
      ...(tokenExpiresAt ? { tokenExpiresAt } : {}),
      ...(lastRefreshedAt ? { lastRefreshedAt } : {}),
    });
    if (profiles.length === 16) break;
  }
  const cliUpgradeRequired = raw.cliUpgradeRequired === true;
  const cliVersion = cliUpgradeRequired && typeof raw.cliVersion === 'string' && CLI_VERSION_RE.test(raw.cliVersion)
    ? raw.cliVersion : '';
  return { cliAvailable: raw.cliAvailable === true,
    ...(cliUpgradeRequired ? { cliUpgradeRequired: true, ...(cliVersion ? { cliVersion } : {}) } : {}),
    ...(raw.probeTimedOut === true ? { probeTimedOut: true } : {}),
    ...(typeof raw.deviceLoginConfigured === 'boolean' ? { deviceLoginConfigured: raw.deviceLoginConfigured } : {}),
    ...(typeof raw.supportsRemoteClientId === 'boolean' ? { supportsRemoteClientId: raw.supportsRemoteClientId } : {}),
    checkedAt: timestamp(raw.checkedAt), profiles };
}
function githubDirectorySummary(raw) {
  return sanitizeGithubAuth(raw);
}
function normalizeRepo(raw, wildcard = false) {
  if (typeof raw !== 'string' || raw.length > 140) return '';
  const value = raw.toLowerCase();
  const parts = value.split('/');
  if (parts.length !== 2 || !/^[a-z0-9](?:[a-z0-9-]{0,38})$/.test(parts[0])) return '';
  if (wildcard && parts[1] === '*') return value;
  return /^[a-z0-9._-]{1,100}$/.test(parts[1]) && !['.', '..'].includes(parts[1])
    && !parts[1].endsWith('.git') ? value : '';
}
function configuredPremergeRepos(env = process.env) {
  const raw = env.HUB_GITHUB_PREMERGE_READ_REPO;
  return new Set(typeof raw === 'string'
    ? raw.split(',').map((entry) => normalizeRepo(entry.trim())).filter(Boolean) : []);
}
function premergeReadTokenForRepo(repo, env = process.env) {
  return configuredPremergeRepos(env).has(normalizeRepo(repo))
    ? String(env.HUB_GITHUB_PREMERGE_READ_TOKEN || '').trim() : '';
}
function hubPremergeReadiness({ includeRepoNames = false, env = process.env } = {}) {
  const repos = configuredPremergeRepos(env);
  return {
    premergeRepoConfigured: repos.size > 0,
    githubReadTokenConfigured: Boolean(String(env.HUB_GITHUB_PREMERGE_READ_TOKEN || '').trim()),
    configuredPremergeRepoCount: repos.size,
    ...(includeRepoNames ? { configuredPremergeRepos: [...repos].slice(0, 8) } : {}),
  };
}
function isValidOauthClientId(value) {
  if (typeof value !== 'string') return false;
  const id = value.trim();
  return /^[a-zA-Z0-9._-]{8,80}$/.test(id) && !/^(?:gh[pousr]_|github_pat_|[a-f0-9]{40}$)/i.test(id);
}
function sanitizeGithubConfig(raw) {
  const invalid = () => { throw Object.assign(new Error('Invalid GitHub configuration.'), { code: 'invalid_github_config' }); };
  if (!isObject(raw) || !isObject(raw.bindings) || Object.keys(raw.bindings).length > MAX_GITHUB_BINDINGS) return invalid();
  const bindings = {};
  for (const [name, value] of Object.entries(raw.bindings)) {
    const repo = normalizeRepo(name, true);
    if (!repo || !isObject(value) || !isValidProfileId(value.profileId) || Object.hasOwn(bindings, repo)) return invalid();
    if (value.personal === true && !repo.endsWith('/*')) return invalid();
    bindings[repo] = { profileId: value.profileId, ...(value.personal === true ? { personal: true } : {}) };
  }
  const id = raw.oauthClientId;
  if (id === undefined || (typeof id === 'string' && !id.trim())) return { bindings };
  if (!isValidOauthClientId(id)) return invalid();
  return { bindings, oauthClientId: id.trim() };
}
function sanitizeStoredGithubConfig(raw) {
  if (!isObject(raw)) return sanitizeGithubConfig(raw);
  const { bindings, personalBindings, oauthClientId } = raw;
  const guarded = isObject(personalBindings) && Object.fromEntries(Object.entries(personalBindings).map(([repo, value]) =>
    [repo, { profileId: value?.profileId, personal: true }]));
  return sanitizeGithubConfig({
    bindings: guarded && isObject(bindings) ? { ...guarded, ...bindings } : bindings,
    oauthClientId: isValidOauthClientId(oauthClientId) ? oauthClientId : undefined,
  });
}
function githubConfigForStorage({ bindings, ...config }) {
  const manual = {}, personalBindings = {};
  for (const [repo, binding] of Object.entries(bindings)) {
    if (binding.personal) personalBindings[repo] = { profileId: binding.profileId };
    else manual[repo] = binding;
  }
  // Older cloud versions ignore the separate map instead of treating guarded bindings as manual.
  return { ...config, bindings: manual, ...(Object.keys(personalBindings).length ? { personalBindings } : {}) };
}
function personalGithubBindings(raw) {
  const auth = sanitizeGithubAuth(raw);
  if (!auth?.cliAvailable || auth.probeTimedOut || auth.cliUpgradeRequired) return [];
  const candidates = auth.profiles.flatMap(({ status, login, profileId }) => {
    const repo = status === 'authenticated' && normalizeRepo(`${login}/*`, true);
    return repo ? [{ repo, profileId }] : [];
  });
  return candidates.filter(({ repo }) => candidates.filter((candidate) => candidate.repo === repo).length === 1);
}
function resolveGithubBindingForRepo(raw, name, githubAuth) {
  const repo = normalizeRepo(name);
  const bindings = isObject(raw?.bindings) ? raw.bindings : raw;
  if (!repo || !isObject(bindings)) return null;
  const key = Object.hasOwn(bindings, repo) ? repo : `${repo.split('/')[0]}/*`;
  if (!Object.hasOwn(bindings, key)) return null;
  const binding = sanitizeGithubConfig({ bindings: { [key]: bindings[key] } }).bindings[key];
  if (binding.personal && !personalGithubBindings(githubAuth).some(({ repo, profileId }) =>
    repo === key && profileId === binding.profileId)) return null;
  return binding;
}
function safeOperationStatus(raw, record) {
  if (!isObject(raw) || !OPERATION_STATUSES.has(raw.status)) return null;
  const safe = {
    operationId: record.operationId, hostId: record.hostId, profileId: record.profileId,
    status: raw.status, expiresAt: record.expiresAt,
    ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    ...(record.repo ? { repo: record.repo } : {}),
  };
  if (raw.status === 'code_ready') {
    if (record.action !== 'login' || raw.verificationUri !== 'https://github.com/login/device'
      || typeof raw.userCode !== 'string' || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(raw.userCode)) return null;
    safe.verificationUri = 'https://github.com/login/device';
    safe.userCode = raw.userCode;
    const expiresAt = timestamp(raw.expiresAt);
    if (expiresAt && Date.parse(expiresAt) < Date.parse(record.expiresAt)) safe.expiresAt = expiresAt;
  }
  if (ERRORS.has(raw.error)) safe.error = raw.error;
  if (raw.status === 'succeeded') {
    if (isObject(raw.profile) && raw.profile.profileId === record.profileId) {
      safe.profile = sanitizeGithubAuth({ profiles: [raw.profile] }).profiles[0];
    }
    if (record.action === 'login' && (!safe.profile || safe.profile.status !== 'authenticated' || !safe.profile.login)) return null;
    if (raw.profile !== undefined && (!safe.profile || raw.profile.profileId !== record.profileId)) return null;
  }
  return safe;
}

module.exports = {
  isObject, uuid, display, isValidProfileId, isValidOauthClientId, timestamp, normalizeRepo,
  configuredPremergeRepos, premergeReadTokenForRepo, hubPremergeReadiness,
  safeLogin: login,
  sanitizeGithubAuth, githubDirectorySummary, sanitizeGithubConfig, sanitizeStoredGithubConfig, resolveGithubBindingForRepo,
  MAX_GITHUB_BINDINGS, personalGithubBindings, githubConfigForStorage,
  PROFILE_STATUSES, OPERATION_STATUSES, OPERATION_TTL_MS, TERMINAL, safeOperationStatus,
};
