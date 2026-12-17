'use strict';

const { isObject, uuid, display } = require('./azureAuth');
const { opaqueMachineGroupId, normalizeHostCapacity, isHostExecutionHealthy } = require('./hostCapacity');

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
const EVENT_NAMES = new Set(['login_started', 'login_succeeded', 'login_failed', 'refresh_succeeded', 'refresh_failed',
  'refresh_skipped_reused', 'probe_transition', 'probe_error', 'logout']);
const REASONS = new Set([
  'github_auth_required', 'github_unauthorized', 'github_etimedout', 'github_dns_failed', 'github_connection_refused',
  'github_tls_failed', 'github_api_failed', 'github_token_expired', 'github_refresh_expired', 'github_refresh_rejected',
  'cli_unavailable', 'cli_upgrade_required', 'device_login_unconfigured', 'login_failed', 'cancelled',
  'invalid_refresh_configuration', 'bad_refresh_token', 'incorrect_client_credentials', 'invalid_grant',
  'access_denied', 'expired_token', 'github_refresh_unavailable',
]);
const PREFIXES = new Set(['gho', 'ghu', 'ghp', 'ghs', 'ghr', 'github_pat', 'other']);
const OAUTH_SLOT_LIMIT = 10;
const OAUTH_SLOT_WARNING = 8;
const FINGERPRINT = /^[a-f0-9]{8}$/;
const diagnosticTime = (value) => typeof value === 'string' && value.length === 24 && timestamp(value) === value ? value : null;
const within = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const safeIdentity = (value, format) => typeof value === 'string' && format.test(value)
  && !/(?:gh[pousr]_|github_pat_)/i.test(value)
  && !/^(?:[a-zA-Z0-9]{40}|[A-Z0-9]{4}-[A-Z0-9]{4})$/.test(value);

function isValidProfileId(value) {
  return safeIdentity(value, PROFILE_RE) && !['default', 'native'].includes(value.toLowerCase());
}
function timestamp(value) {
  if (typeof value !== 'string' || value.length > 40 || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}
function login(value) {
  return safeIdentity(value, /^[a-zA-Z0-9](?:[a-zA-Z0-9_-]{0,37}[a-zA-Z0-9])?$/) && !/^github_pat/i.test(value) ? value : '';
}
const reportedClientId = (value) => isValidOauthClientId(value) ? value.trim() : '';

function sanitizeEvent(raw, profileId) {
  if (!isObject(raw) || raw.profileId !== profileId || !EVENT_NAMES.has(raw.event)) return null;
  const ts = diagnosticTime(raw.ts);
  if (!ts) return null;
  const { event, hostId, status, prevStatus, reason, httpStatus, tokenAgeSec, durationMs } = raw;
  const identity = login(raw.login), machineGroupId = opaqueMachineGroupId(raw.machineGroupId);
  const expiresAt = diagnosticTime(raw.expiresAt);
  const clientId = event === 'login_succeeded' && reportedClientId(raw.oauthClientId);
  return { ts, event, profileId,
    ...(safeIdentity(hostId, /^[a-zA-Z0-9._-]{1,64}$/) ? { hostId } : {}),
    ...(machineGroupId ? { machineGroupId } : {}),
    ...(identity ? { login: identity } : {}),
    ...(PROFILE_STATUSES.has(status) ? { status } : {}),
    ...(PROFILE_STATUSES.has(prevStatus) ? { prevStatus } : {}),
    ...(REASONS.has(reason) ? { reason } : {}),
    ...(within(httpStatus, 100, 599) ? { httpStatus } : {}),
    ...tokenMarkers(raw),
    ...(within(tokenAgeSec, 0, 0x7fffffff) ? { tokenAgeSec } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(clientId ? { oauthClientId: clientId } : {}),
    ...(within(durationMs, 0, 0x7fffffff) ? { durationMs } : {}),
  };
}
function tokenMarkers({ tokenTypePrefix, tokenFingerprint }) {
  return {
    ...(PREFIXES.has(tokenTypePrefix) ? { tokenTypePrefix } : {}),
    ...(typeof tokenFingerprint === 'string' && FINGERPRINT.test(tokenFingerprint) ? { tokenFingerprint } : {}),
  };
}
function profileDiagnostics(item, includeEvents) {
  const { lastReason, lastFailureReason, lastHttpStatus, consecutiveFailures, refreshSuccesses, refreshFailures, refreshReuses } = item;
  const lastTransitionAt = diagnosticTime(item.lastTransitionAt);
  const recentEvents = includeEvents && Array.isArray(item.recentEvents)
    ? item.recentEvents.slice(-10).map((event) => sanitizeEvent(event, item.profileId)).filter(Boolean) : [];
  return {
    ...(REASONS.has(lastReason) ? { lastReason } : {}),
    ...(REASONS.has(lastFailureReason) ? { lastFailureReason } : {}),
    ...(within(lastHttpStatus, 100, 599) ? { lastHttpStatus } : {}),
    ...tokenMarkers(item),
    ...(lastTransitionAt ? { lastTransitionAt } : {}),
    ...(within(consecutiveFailures, 0, 100) ? { consecutiveFailures } : {}),
    ...(within(refreshSuccesses, 0, 100) ? { refreshSuccesses } : {}),
    ...(within(refreshFailures, 0, 100) ? { refreshFailures } : {}),
    ...(within(refreshReuses, 0, 100) ? { refreshReuses } : {}),
    ...(recentEvents.length ? { recentEvents } : {}),
  };
}
function sanitizeGithubAuth(raw, { includeEvents = true, includeOAuth = true } = {}) {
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
    const clientId = validHost && includeOAuth && reportedClientId(item.oauthClientId);
    profiles.push({
      profileId: item.profileId,
      status: status === 'authenticated' && (!identity || !validHost) ? 'error' : status,
      login: validHost ? identity : '', host: 'github.com', checkedAt: timestamp(item.checkedAt),
      ...(validHost && typeof item.refreshable === 'boolean' ? { refreshable: item.refreshable } : {}),
      ...(tokenExpiresAt ? { tokenExpiresAt } : {}),
      ...(lastRefreshedAt ? { lastRefreshedAt } : {}),
      ...(clientId ? { oauthClientId: clientId } : {}),
      ...(validHost ? profileDiagnostics(item, includeEvents) : {}),
    });
    if (profiles.length === 16) break;
  }
  const cliUpgradeRequired = raw.cliUpgradeRequired === true;
  const cliVersion = cliUpgradeRequired && typeof raw.cliVersion === 'string' && CLI_VERSION_RE.test(raw.cliVersion)
    ? raw.cliVersion : '';
  const localClientId = includeOAuth && raw.deviceLoginConfigured === true && reportedClientId(raw.deviceLoginClientId);
  return { cliAvailable: raw.cliAvailable === true,
    ...(cliUpgradeRequired ? { cliUpgradeRequired: true, ...(cliVersion ? { cliVersion } : {}) } : {}),
    ...(raw.probeTimedOut === true ? { probeTimedOut: true } : {}),
    ...(typeof raw.deviceLoginConfigured === 'boolean' ? { deviceLoginConfigured: raw.deviceLoginConfigured } : {}),
    ...(typeof raw.supportsRemoteClientId === 'boolean' ? { supportsRemoteClientId: raw.supportsRemoteClientId } : {}),
    ...(localClientId ? { deviceLoginClientId: localClientId } : {}),
    checkedAt: timestamp(raw.checkedAt), profiles };
}
function githubDirectorySummary(raw) {
  const auth = sanitizeGithubAuth(raw, { includeEvents: false, includeOAuth: false });
  if (!auth) return null;
  return { ...auth, profiles: auth.profiles.map(({ profileId, status, login, checkedAt,
    refreshable, tokenExpiresAt, lastRefreshedAt, lastReason, lastTransitionAt, consecutiveFailures }) => ({
    profileId, status, login, checkedAt, refreshable, tokenExpiresAt, lastRefreshedAt, lastReason, lastTransitionAt, consecutiveFailures,
  })) };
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
  return safeIdentity(value.trim(), /^[a-zA-Z0-9._-]{8,80}$/);
}
function deviceClientId(auth, hubClientId) {
  return (auth?.supportsRemoteClientId === true && hubClientId) || reportedClientId(auth?.deviceLoginClientId);
}
function canDeviceLogin(auth, hubClientId) {
  return auth?.deviceLoginConfigured === true || Boolean(deviceClientId(auth, hubClientId));
}
function selectGithubRepresentative(hosts, hubClientId, action = 'login') {
  const candidates = hosts.filter(({ view, hb }) => view.online && isHostExecutionHealthy(hb)
    && !normalizeHostCapacity(hb).draining
    && (action !== 'login' || canDeviceLogin(view.githubAuth, hubClientId)));
  const healthyCli = ({ view }) => view.githubAuth?.cliAvailable === true
    && !view.githubAuth.cliUpgradeRequired && !view.githubAuth.probeTimedOut;
  const version = ({ hb }) => CLI_VERSION_RE.test(hb.version || '') ? hb.version : '0.0.0';
  return candidates.sort((a, b) => Number(healthyCli(b)) - Number(healthyCli(a))
    || Number(normalizeHostCapacity(a.hb).busy) - Number(normalizeHostCapacity(b.hb).busy)
    || Number(b.view.adapterType === 'copilot-cli') - Number(a.view.adapterType === 'copilot-cli')
    || version(b).localeCompare(version(a), 'en', { numeric: true })
    || a.view.hostId.localeCompare(b.view.hostId))[0]?.view || null;
}
function githubMachineProfiles(hosts, refreshing) {
  const ids = new Set([...hosts.flatMap((host) => host.githubAuth?.profiles.map((p) => p.profileId) || []), ...refreshing]);
  const observed = hosts.some((host) => host.online) ? hosts.filter((host) => host.online) : hosts;
  return [...ids].sort().map((profileId) => {
    const evidence = observed.map((host) => host.githubAuth?.profiles.find((p) => p.profileId === profileId));
    const authorized = evidence.filter((profile) => profile?.status === 'authenticated');
    const mismatch = new Set(evidence.map((p) => p?.status || 'auth_required')).size > 1
      || new Set(authorized.map((p) => p.login.toLowerCase())).size > 1
      || new Set(authorized.map((p) => p.tokenFingerprint).filter(Boolean)).size > 1;
    return { profileId, status: refreshing.has(profileId) ? 'refreshing'
      : mismatch ? 'partial_mismatch' : authorized.length ? 'authorized' : 'auth_required' };
  });
}
function githubOauthSlotSummary(hosts, hubClientId, now = Date.now()) {
  const slots = new Map(), unknown = new Set();
  const forClient = (id) => {
    if (!slots.has(id)) slots.set(id, { units: new Set(), logins: new Map() });
    return slots.get(id);
  };
  if (hubClientId) forClient(hubClientId);
  // An online sibling supersedes an offline sibling's stale view of a shared profile.
  const onlineGroups = new Set(hosts.filter((host) => host.online).map((host) => host.machineGroupId).filter(Boolean));
  for (const host of hosts) {
    const target = host.machineGroupId ? { machineGroupId: host.machineGroupId } : { hostId: host.hostId };
    const key = JSON.stringify(target);
    const localClientId = deviceClientId(host.githubAuth, hubClientId);
    if (localClientId) forClient(localClientId);
    for (const profile of host.githubAuth?.profiles || []) {
      if (profile.status === 'authenticated' && (host.online || !onlineGroups.has(host.machineGroupId))) {
        if (profile.oauthClientId) forClient(profile.oauthClientId).units.add(key);
        else unknown.add(key);
      }
      for (const event of profile.recentEvents || []) {
        if (event.event !== 'login_succeeded' || !event.oauthClientId || Date.parse(event.ts) > now) continue;
        const logins = forClient(event.oauthClientId).logins;
        if (!logins.has(key) || event.ts > logins.get(key).completedAt) logins.set(key, { ...target, completedAt: event.ts });
      }
    }
  }
  return { limit: OAUTH_SLOT_LIMIT, unknownMachineCount: unknown.size, clients: [...slots].map(([clientId, { units, logins }]) => {
    // Two distinct sources suffice to find the newest login on a different physical machine.
    const recentLogins = [...logins.values()].sort((a, b) => b.completedAt.localeCompare(a.completedAt)).slice(0, 2);
    return { clientId, machineCount: units.size, atRisk: units.size >= OAUTH_SLOT_WARNING,
      lastLoginCompletedAt: recentLogins[0]?.completedAt ?? null, recentLogins };
  }) };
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
  const auth = sanitizeGithubAuth(raw, { includeEvents: false });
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
    operationId: record.operationId, hostId: record.requestedHostId || record.hostId, profileId: record.profileId,
    status: raw.status, expiresAt: record.expiresAt,
    ...(record.machineGroupId ? { machineGroupId: record.machineGroupId, representativeHostId: record.hostId } : {}),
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
  deviceClientId, canDeviceLogin, selectGithubRepresentative, githubMachineProfiles, githubOauthSlotSummary,
  safeLogin: login,
  sanitizeGithubAuth, githubDirectorySummary, sanitizeGithubConfig, sanitizeStoredGithubConfig, resolveGithubBindingForRepo,
  MAX_GITHUB_BINDINGS, personalGithubBindings, githubConfigForStorage,
  PROFILE_STATUSES, OPERATION_STATUSES, OPERATION_TTL_MS, TERMINAL, safeOperationStatus,
};
