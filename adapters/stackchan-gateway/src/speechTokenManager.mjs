const DEFAULT_REFRESH_MARGIN_MS = 60_000;
const DEFAULT_TTL_SECONDS = 540;

export function normalizeSpeechTokenProvider(provider) {
  return String(provider || '').trim().toLowerCase().replace(/-ws$/, '');
}

function isAuthError(err) {
  const status = Number(err?.status);
  const upstreamStatus = Number(err?.upstreamStatus);
  if (status === 401 || status === 403 || upstreamStatus === 401 || upstreamStatus === 403) {
    return true;
  }
  return /\b(401|403)\b|unauthorized|forbidden|authentication/i.test(String(err?.message || ''));
}

export function createSpeechTokenManager({
  issueToken,
  nowImpl = Date.now,
  refreshMarginMs = DEFAULT_REFRESH_MARGIN_MS,
  defaultTtlSeconds = DEFAULT_TTL_SECONDS,
} = {}) {
  const marginMs = Number.isFinite(Number(refreshMarginMs)) && Number(refreshMarginMs) >= 0
    ? Number(refreshMarginMs)
    : DEFAULT_REFRESH_MARGIN_MS;
  const fallbackTtlSec = Number.isFinite(Number(defaultTtlSeconds)) && Number(defaultTtlSeconds) > 0
    ? Number(defaultTtlSeconds)
    : DEFAULT_TTL_SECONDS;

  const cache = new Map();
  const inFlight = new Map();
  const providerGenerations = new Map();
  let globalGeneration = 0;

  function getProviderGen(key) {
    return providerGenerations.get(key) || 0;
  }

  function invalidate(provider = '') {
    const key = normalizeSpeechTokenProvider(provider);
    if (!key) {
      globalGeneration += 1;
      cache.clear();
      inFlight.clear();
      return;
    }
    providerGenerations.set(key, getProviderGen(key) + 1);
    cache.delete(key);
    inFlight.delete(key);
  }

  function peek(provider) {
    const key = normalizeSpeechTokenProvider(provider);
    if (!key) return null;
    return cache.get(key) || null;
  }

  async function getToken(provider, { forceRefresh = false } = {}) {
    const key = normalizeSpeechTokenProvider(provider);
    if (!key) {
      throw new Error('Speech token provider is required.');
    }
    if (typeof issueToken !== 'function') {
      throw new Error('Speech token issuer is not configured.');
    }

    if (forceRefresh) {
      invalidate(key);
    } else {
      const cached = cache.get(key);
      if (cached && cached.expiresAt > nowImpl() + marginMs) {
        return cached;
      }
      const existing = inFlight.get(key);
      if (existing) {
        return existing;
      }
    }

    const snapGlobal = globalGeneration;
    const snapProvider = getProviderGen(key);
    const isCurrent = () => globalGeneration === snapGlobal && getProviderGen(key) === snapProvider;

    const startedAt = nowImpl();
    let issuePromise;
    try {
      issuePromise = Promise.resolve(issueToken({ provider: key }));
    } catch (err) {
      issuePromise = Promise.reject(err);
    }

    const pending = issuePromise
      .then((issued) => {
        const rawTtl = Number(issued?.expiresInSeconds);
        const ttlSec = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : fallbackTtlSec;
        const entry = {
          provider: normalizeSpeechTokenProvider(issued?.provider || key) || key,
          token: String(issued?.token || '').trim(),
          region: String(issued?.region || '').trim(),
          endpoint: String(issued?.endpoint || '').trim(),
          ttsEndpoint: String(issued?.ttsEndpoint || '').trim(),
          tts3WsEndpoint: String(issued?.tts3WsEndpoint || '').trim(),
          tts3HttpEndpoint: String(issued?.tts3HttpEndpoint || '').trim(),
          defaultVoice: String(issued?.defaultVoice || '').trim(),
          defaultLanguage: String(issued?.defaultLanguage || '').trim(),
          model: String(issued?.model || '').trim(),
          expiresAt: startedAt + ttlSec * 1000,
        };
        const cacheable = Boolean(entry.token) && (key !== 'azure' || Boolean(entry.region));
        if (cacheable && isCurrent()) {
          cache.set(key, entry);
        }
        return entry;
      })
      .catch((err) => {
        if (isCurrent() && isAuthError(err)) {
          cache.delete(key);
        }
        throw err;
      })
      .finally(() => {
        if (inFlight.get(key) === pending) {
          inFlight.delete(key);
        }
      });

    inFlight.set(key, pending);
    return pending;
  }

  return {
    getToken,
    invalidate,
    peek,
  };
}
