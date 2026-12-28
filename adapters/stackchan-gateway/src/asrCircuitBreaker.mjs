export const ASR_CIRCUIT_PROVIDERS = Object.freeze(['azure', 'volcengine']);

export function normalizeAsrCircuitProvider(provider) {
  const clean = String(provider || '').trim().toLowerCase().replace(/-ws$/, '');
  return ASR_CIRCUIT_PROVIDERS.includes(clean) ? clean : '';
}

export function isCapabilityProviderUsable(caps, provider) {
  const info = caps?.providers?.[provider];
  if (!info || typeof info !== 'object') return false;
  if (info.configured === false) return false;
  const rt = typeof info.capabilities?.realtimeAsr === 'boolean'
    ? info.capabilities.realtimeAsr
    : info.realtimeAsr;
  if (rt === false) return false;
  return Boolean(info.configured || rt === true);
}

export function createAsrCircuitBreaker({
  failureThreshold = 3,
  cooldownMs = 10 * 60_000,
  nowImpl = Date.now,
} = {}) {
  const threshold = Math.max(1, Math.floor(Number(failureThreshold) || 3));
  const cooldown = Math.max(1000, Math.floor(Number(cooldownMs) || 10 * 60_000));
  const makeEntry = () => ({ consecutiveFailures: 0, trippedUntil: 0, lastFailureAt: 0, lastError: '' });
  const state = {
    azure: makeEntry(),
    volcengine: makeEntry(),
  };

  function isTripped(provider, now = nowImpl()) {
    const p = normalizeAsrCircuitProvider(provider);
    if (!p) return false;
    const entry = state[p];
    if (entry.trippedUntil > 0 && now >= entry.trippedUntil) {
      entry.trippedUntil = 0;
      entry.consecutiveFailures = 0;
      return false;
    }
    return entry.trippedUntil > now;
  }

  function recordSuccess(provider) {
    const p = normalizeAsrCircuitProvider(provider);
    if (!p) return;
    state[p].consecutiveFailures = 0;
    state[p].trippedUntil = 0;
    state[p].lastError = '';
  }

  function recordFailure(provider, error = '') {
    const p = normalizeAsrCircuitProvider(provider);
    if (!p) return { tripped: false, consecutiveFailures: 0, trippedUntil: 0 };
    const now = nowImpl();
    const entry = state[p];
    if (entry.trippedUntil > 0 && now >= entry.trippedUntil) {
      entry.trippedUntil = 0;
      entry.consecutiveFailures = 0;
    }
    entry.consecutiveFailures += 1;
    entry.lastFailureAt = now;
    entry.lastError = String(error?.message || error || '').trim().slice(0, 200);
    if (entry.consecutiveFailures >= threshold) {
      entry.trippedUntil = now + cooldown;
    }
    return {
      tripped: entry.trippedUntil > now,
      consecutiveFailures: entry.consecutiveFailures,
      trippedUntil: entry.trippedUntil,
    };
  }

  function reset(provider = '') {
    const p = normalizeAsrCircuitProvider(provider);
    if (p) {
      state[p] = makeEntry();
      return;
    }
    for (const key of ASR_CIRCUIT_PROVIDERS) {
      state[key] = makeEntry();
    }
  }

  function selectProvider({ configuredProvider = 'auto', preferredProvider = '', availableProviders = null } = {}) {
    const mode = String(configuredProvider || 'auto').trim().toLowerCase();
    if (mode === 'azure' || mode === 'volcengine') return mode;
    const now = nowImpl();
    const avail = Array.isArray(availableProviders)
      ? availableProviders.map(normalizeAsrCircuitProvider).filter(Boolean)
      : null;
    const isAvail = (p) => (!avail || avail.includes(p));
    const primary = normalizeAsrCircuitProvider(preferredProvider);

    if (primary) {
      if (!isTripped(primary, now)) return primary;
      const alternate = primary === 'volcengine' ? 'azure' : 'volcengine';
      if (isAvail(alternate) && !isTripped(alternate, now)) return alternate;
      return primary;
    }

    const volcTripped = isTripped('volcengine', now);
    const azureTripped = isTripped('azure', now);
    if (volcTripped && !azureTripped && isAvail('azure')) return 'azure';
    if (azureTripped && !volcTripped && isAvail('volcengine')) return 'volcengine';
    return 'auto';
  }

  function getState() {
    const now = nowImpl();
    const providers = {};
    for (const p of ASR_CIRCUIT_PROVIDERS) {
      const tripped = isTripped(p, now);
      const entry = state[p];
      providers[p] = {
        consecutiveFailures: entry.consecutiveFailures,
        tripped,
        trippedUntil: tripped ? new Date(entry.trippedUntil).toISOString() : null,
        remainingCooldownMs: tripped ? Math.max(0, entry.trippedUntil - now) : 0,
        ...(entry.lastFailureAt ? { lastFailureAt: new Date(entry.lastFailureAt).toISOString() } : {}),
        ...(entry.lastError ? { lastError: entry.lastError } : {}),
      };
    }
    return {
      failureThreshold: threshold,
      cooldownMs: cooldown,
      providers,
    };
  }

  return { isTripped, recordSuccess, recordFailure, reset, selectProvider, getState };
}
