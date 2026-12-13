import { execFileSync } from 'node:child_process';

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
 * When `requiredKeys` are all absent from `baseEnv`, falls back once to reading
 * `HKCU\Environment` via `reg.exe` and merges matching `prefixes` without
 * overwriting any variable already present in `baseEnv`.
 */
export function mergeWindowsUserEnv(
  baseEnv = process.env,
  {
    prefixes = ['DSH_HUB_', 'WEB_AGENT_HUB_'],
    requiredKeys = [],
    platform = process.platform,
    execFileSyncImpl = execFileSync,
  } = {},
) {
  const env = baseEnv && typeof baseEnv === 'object' ? { ...baseEnv } : {};
  if (platform !== 'win32') return env;

  const keysToCheck = Array.isArray(requiredKeys) ? requiredKeys : [];
  if (keysToCheck.length > 0 && keysToCheck.some((k) => Boolean(String(env[k] || '').trim()))) {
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
  const allowedPrefixes = Array.isArray(prefixes) ? prefixes : [];
  for (const [k, v] of Object.entries(regVars)) {
    if (allowedPrefixes.length > 0 && !allowedPrefixes.some((p) => k.startsWith(p))) {
      continue;
    }
    if (!String(env[k] || '').trim()) {
      env[k] = v;
    }
  }
  return env;
}
