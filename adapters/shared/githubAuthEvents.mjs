import { createHash } from 'node:crypto';
import path from 'node:path';
import { HOSTS_FILE, profileFileStat, readProfileFile, withOAuthProfileLock, writeProfileFile } from './githubOAuthProfile.mjs';
import { isGitHubDeviceLoginConfigured } from './githubDeviceFlow.mjs';

export const AUTH_EVENTS_FILE = 'auth-events.jsonl';
const MAX_EVENTS = 100;
const MAX_BYTES = 64 * 1024;
const EVENT_NAMES = new Set(['login_started', 'login_succeeded', 'login_failed', 'refresh_succeeded', 'refresh_failed',
  'refresh_skipped_reused', 'probe_transition', 'probe_error', 'logout']);
const STATUSES = new Set(['authenticated', 'auth_required', 'error']);
const PREFIXES = new Set(['gho', 'ghu', 'ghp', 'ghs', 'ghr', 'github_pat', 'other']);
const REASONS = new Set([
  'github_auth_required', 'github_unauthorized', 'github_etimedout', 'github_dns_failed', 'github_connection_refused',
  'github_tls_failed', 'github_api_failed', 'github_token_expired', 'github_refresh_expired', 'github_refresh_rejected',
  'cli_unavailable', 'cli_upgrade_required', 'device_login_unconfigured', 'login_failed', 'cancelled',
  'invalid_refresh_configuration', 'bad_refresh_token', 'incorrect_client_credentials', 'invalid_grant',
  'access_denied', 'expired_token', 'github_refresh_unavailable',
]);
const FAILURES = new Set(['login_failed', 'refresh_failed', 'probe_error']);
const RECOVERIES = new Set(['login_succeeded', 'refresh_succeeded', 'refresh_skipped_reused', 'logout']);
const ID = /^[a-zA-Z0-9._-]{1,64}$/;
const LOGIN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,38}$/;
const isIso = (value) => typeof value === 'string' && value.length === 24
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const within = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
export const looksLikeGitHubSecret = (value) => /(?:gh[pousr]_|github_pat_)/i.test(value)
  || /^(?:[a-zA-Z0-9]{40}|[A-Z0-9]{4}-[A-Z0-9]{4})$/.test(value);
const identifier = (value, format) => typeof value === 'string' && format.test(value) && !looksLikeGitHubSecret(value);
export const authReason = (value, fallback) => REASONS.has(value) ? value : fallback;

function safeEvent(raw, profileId) {
  if (!raw || raw.profileId !== profileId || !identifier(profileId, ID) || !isIso(raw.ts) || !EVENT_NAMES.has(raw.event)) return;
  const { ts, event, hostId, machineGroupId, login, status, prevStatus, reason, httpStatus,
    tokenTypePrefix, tokenFingerprint, tokenAgeSec, expiresAt, durationMs, oauthClientId } = raw;
  return { ts, event, profileId,
    ...(identifier(hostId, ID) ? { hostId } : {}),
    ...(typeof machineGroupId === 'string' && /^mg_[a-f0-9]{32}$/.test(machineGroupId) ? { machineGroupId } : {}),
    ...(identifier(login, LOGIN) ? { login } : {}),
    ...(STATUSES.has(status) ? { status } : {}),
    ...(STATUSES.has(prevStatus) ? { prevStatus } : {}),
    ...(REASONS.has(reason) ? { reason } : {}),
    ...(within(httpStatus, 100, 599) ? { httpStatus } : {}),
    ...(PREFIXES.has(tokenTypePrefix) ? { tokenTypePrefix } : {}),
    ...(typeof tokenFingerprint === 'string' && /^[a-f0-9]{8}$/.test(tokenFingerprint) ? { tokenFingerprint } : {}),
    ...(within(tokenAgeSec, 0, 0x7fffffff) ? { tokenAgeSec } : {}),
    ...(isIso(expiresAt) ? { expiresAt } : {}),
    ...(event === 'login_succeeded' && isGitHubDeviceLoginConfigured(oauthClientId)
      && !looksLikeGitHubSecret(oauthClientId) ? { oauthClientId: oauthClientId.trim() } : {}),
    ...(within(durationMs, 0, 0x7fffffff) ? { durationMs } : {}),
  };
}

export function githubTokenMetadata(disk, dir, state) {
  const file = path.join(dir, HOSTS_FILE);
  const stat = profileFileStat(disk, file);
  if (!stat || stat.size > 128 * 1024) return {};
  const data = readProfileFile(disk, file, 128 * 1024)?.toString('utf8');
  if (!data) return {};
  let token, login;
  try {
    const host = JSON.parse(data)?.['github.com'];
    ({ oauth_token: token, user: login } = host || {});
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // Read only the active, host-level fields in gh's own YAML format; never use another account's token.
    const block = /^github\.com:\s*\r?\n((?:[ \t][^\r\n]*\r?\n?)*)/m.exec(data)?.[1];
    token = block && /^    oauth_token: ([a-zA-Z0-9_]{20,255})\s*$/m.exec(block)?.[1];
    login = block && /^    user: ([a-zA-Z0-9_-]{1,39})\s*$/m.exec(block)?.[1];
  }
  if (typeof token !== 'string' || !/^[a-zA-Z0-9_]{20,255}$/.test(token)) return {};
  const prefix = /^(gh[pousr]|github_pat)_/.exec(token)?.[1] || 'other';
  const age = Math.floor((Date.now() - stat.mtimeMs) / 1000);
  return { login, tokenTypePrefix: prefix, tokenFingerprint: createHash('sha256').update(token).digest('hex').slice(0, 8),
    ...(within(age, 0, 0x7fffffff) ? { tokenAgeSec: age } : {}),
    ...(login === state?.login && isIso(state?.accessTokenExpiresAt) ? { expiresAt: state.accessTokenExpiresAt } : {}),
  };
}

function diagnosticFields(events, probe) {
  if (!events.length) return {};
  let consecutiveFailures = 0, refreshSuccesses = 0, refreshFailures = 0, refreshReuses = 0, lastFailureReason;
  for (const { event, reason, status } of events) {
    if (event === 'refresh_succeeded') refreshSuccesses++;
    if (event === 'refresh_failed') refreshFailures++;
    if (event === 'refresh_skipped_reused') refreshReuses++;
    if (FAILURES.has(event) || (event === 'probe_transition' && status === 'auth_required'
      && !['github_auth_required', 'github_refresh_rejected'].includes(reason))) {
      consecutiveFailures++;
      lastFailureReason = reason;
    } else if (RECOVERIES.has(event) || (event === 'probe_transition' && status === 'authenticated')) {
      consecutiveFailures = 0;
    }
  }
  const transition = events.findLast(({ event }) => event === 'probe_transition');
  const { reason, tokenTypePrefix, tokenFingerprint } = probe;
  const httpStatus = probe.httpStatus ?? (transition?.status === probe.status && transition?.reason === reason
    ? transition.httpStatus : undefined);
  const login = tokenFingerprint && events.findLast((event) =>
    event.event === 'login_succeeded' && event.tokenFingerprint === tokenFingerprint);
  return { recentEvents: events.slice(-10), consecutiveFailures, refreshSuccesses, refreshFailures, refreshReuses,
    ...(probe.status === 'authenticated' && login?.oauthClientId ? { oauthClientId: login.oauthClientId } : {}),
    ...(lastFailureReason ? { lastFailureReason } : {}),
    ...(transition ? { lastTransitionAt: transition.ts } : {}),
    ...(REASONS.has(reason) ? { lastReason: reason } : {}),
    ...(within(httpStatus, 100, 599) ? { lastHttpStatus: httpStatus } : {}),
    ...(tokenFingerprint ? { tokenTypePrefix, tokenFingerprint } : {}),
  };
}

export function createGitHubAuthEvents(profile, { disk, hostId, getMachineGroupId, signal, checkWritable, logger }) {
  const { configDir, profileId } = profile;
  const read = () => {
    const data = readProfileFile(disk, path.join(configDir, AUTH_EVENTS_FILE), MAX_BYTES);
    return (data?.toString('utf8').trim().split('\n').slice(-MAX_EVENTS) || []).flatMap((line) => {
      try {
        const event = safeEvent(JSON.parse(line), profileId);
        return event ? [event] : [];
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return [];
      }
    });
  };
  const lastProbe = (events) => events.findLast(({ event }) => event === 'probe_transition');
  const update = async (build, locked = false) => {
    try {
      let events = read();
      const additions = () => build(lastProbe(events)).map((item) => safeEvent({
        ...item, ts: new Date().toISOString(), profileId, hostId, machineGroupId: getMachineGroupId?.(),
      }, profileId)).filter(Boolean);
      if (!disk.existsSync(configDir) || !additions().length) return events;
      const write = () => {
        checkWritable();
        events = read();
        const next = additions();
        if (!next.length) return events;
        events = [...events, ...next].slice(-MAX_EVENTS);
        const lines = events.map((item) => `${JSON.stringify(item)}\n`);
        let bytes = Buffer.byteLength(lines.join(''));
        while (bytes > MAX_BYTES) bytes -= Buffer.byteLength(lines.shift());
        writeProfileFile(disk, configDir, AUTH_EVENTS_FILE, lines.join(''));
        return events.slice(events.length - lines.length);
      };
      if (locked) return write();
      checkWritable();
      return await withOAuthProfileLock(disk, configDir, signal, write);
    } catch {
      if (!signal?.aborted) logger.warn('[web-agent-hub] GitHub auth diagnostics could not be saved.');
      return [];
    }
  };
  return {
    snapshot(data) {
      try { return diagnosticFields(read(), data); }
      catch {
        logger.warn('[web-agent-hub] GitHub auth diagnostics could not be read.');
        return {};
      }
    },
    record(event, data = {}, locked) {
      return update((prev) => [{ ...data, event, prevStatus: prev?.status }], locked);
    },
    async probe(data, { probeError = false } = {}) {
      const events = await update((prev) => {
        if (prev?.status === data.status && (prev.reason || '') === (data.reason || '')) return [];
        const entry = { ...data, prevStatus: prev?.status };
        return [{ ...entry, event: 'probe_transition' }, ...(probeError ? [{ ...entry, event: 'probe_error' }] : [])];
      });
      return diagnosticFields(events, data);
    },
  };
}
