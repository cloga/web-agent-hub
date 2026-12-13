import { execFileSync } from 'node:child_process';

export const GITHUB_USER_ENV_KEYS = ['HUB_GITHUB_OAUTH_CLIENT_ID', 'HUB_GITHUB_REPO_PROFILES_JSON'];

/**
 * Parses `reg.exe query HKCU\Environment` output into a key->value map.
 * Supports REG_SZ and REG_EXPAND_SZ entries with spaces in values.
 */
export function parseRegQueryEnvOutput(stdout) {
  const out = {};
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const match = /^\s+([^\s]+)\s+REG_(?:EXPAND_)?SZ\s+(.*)$/.exec(rawLine);
    if (!match) continue;
    const key = match[1].trim();
    const val = match[2].trim();
    if (key && val) {
      out[key] = val;
    }
  }
  return out;
}

/**
 * On Windows, desktop apps (DSH Desktop, explorer.exe, or long-lived shells)
 * restarted from an older parent process often inherit a stale environment block
 * missing newly set User-scope `DSH_HUB_*` / `COPILOT_HUB_*` variables.
 *
 * If no `requiredKeys` alternative is present or any `requiredAllKeys` entry is
 * absent (or neither list is supplied), falls back once to reading
 * `HKCU\Environment` via `reg.exe` and merges matching `prefixes` without
 * overwriting any variable already present in `baseEnv`.
 */
export function mergeWindowsUserEnv(
  baseEnv = process.env,
  {
    prefixes = ['DSH_HUB_', 'WEB_AGENT_HUB_'],
    requiredKeys = [],
    requiredAllKeys = [],
    platform = process.platform,
    execFileSyncImpl = execFileSync,
  } = {},
) {
  const env = baseEnv && typeof baseEnv === 'object' ? { ...baseEnv } : {};
  if (platform !== 'win32') return env;

  const allowedPrefixes = Array.isArray(prefixes) ? prefixes : [];
  const allowed = (key) => allowedPrefixes.length === 0 || allowedPrefixes.some((prefix) => key.startsWith(prefix));
  for (const key of Object.keys(env)) {
    const canonical = key.toUpperCase();
    if (key !== canonical && allowed(canonical)) {
      if (!Object.hasOwn(env, canonical)) env[canonical] = env[key];
      delete env[key];
    }
  }
  const hasValue = (key) => Boolean(String(env[key] || '').trim());
  if ((requiredKeys.length || requiredAllKeys.length)
    && (!requiredKeys.length || requiredKeys.some(hasValue)) && requiredAllKeys.every(hasValue)) {
    return env;
  }

  let stdout = '';
  try {
    stdout = execFileSyncImpl('reg.exe', ['query', 'HKCU\\Environment'], {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return env;
  }

  const regVars = parseRegQueryEnvOutput(stdout);
  for (const [name, value] of Object.entries(regVars)) {
    const key = name.toUpperCase();
    if (allowed(key) && !Object.hasOwn(env, key)) env[key] = value;
  }
  return env;
}
