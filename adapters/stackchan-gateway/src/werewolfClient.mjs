export function isValidGameId(value) {
  if (typeof value !== 'string') return false;
  if (!value || value === '.' || value === '..') return false;
  return /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
}

function assertValidGameId(gameId) {
  const trimmed = typeof gameId === 'string' ? gameId.trim() : '';
  if (!isValidGameId(trimmed)) {
    throw new Error(`Invalid gameId: ${String(gameId ?? '')}`);
  }
  return trimmed;
}

export function createWerewolfClient({
  hubUrl = '',
  authHeader = '',
  cookie = '',
  hostToken = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
  stepTimeoutMs = 75_000,
} = {}) {
  const base = String(hubUrl || '').trim().replace(/\/+$/, '');

  function buildHeaders(extra = {}) {
    const headers = { ...extra };
    if (authHeader) headers.Authorization = authHeader;
    if (cookie) headers.Cookie = cookie;
    if (hostToken) {
      headers['X-Hub-Host-Token'] = hostToken;
      headers['X-Host-Token'] = hostToken;
    }
    return headers;
  }

  function assertConfigured() {
    if (!base) {
      throw new Error('Werewolf client hubUrl is not configured.');
    }
    if (typeof fetchImpl !== 'function') {
      throw new Error('Werewolf client fetchImpl is not available.');
    }
  }

  function createScopedSignal(signal, reqTimeoutMs = timeoutMs) {
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(signal.reason || new Error('Aborted'));
    if (signal) {
      if (signal.aborted) {
        onExternalAbort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const effectiveTimeout = Math.max(1000, Number(reqTimeoutMs) || timeoutMs);
    const timer = setTimeout(
      () => controller.abort(new Error(`Werewolf API request timed out after ${effectiveTimeout}ms`)),
      effectiveTimeout,
    );
    return {
      signal: controller.signal,
      cleanup() {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onExternalAbort);
      },
    };
  }

  async function requestJson(urlPath, { method = 'GET', body, signal, timeoutMs: reqTimeoutMs } = {}) {
    assertConfigured();
    const scoped = createScopedSignal(signal, reqTimeoutMs);
    try {
      const headers = buildHeaders({
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      });
      const init = {
        method,
        headers,
        signal: scoped.signal,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      };
      const res = await fetchImpl(`${base}${urlPath}`, init);
      const rawText = await res.text().catch(() => '');
      let data = null;
      if (rawText) {
        try {
          data = JSON.parse(rawText);
        } catch {
          data = { rawText };
        }
      }
      if (!res.ok) {
        const msg = data?.error || data?.message || rawText.slice(0, 300) || `HTTP ${res.status}`;
        const err = new Error(`Werewolf API ${method} ${urlPath} failed (${res.status}): ${msg}`);
        err.status = res.status;
        throw err;
      }
      return data ?? {};
    } finally {
      scoped.cleanup();
    }
  }

  async function getGame(gameId, { signal } = {}) {
    const safeId = assertValidGameId(gameId);
    const data = await requestJson(`/api/games/${encodeURIComponent(safeId)}`, {
      method: 'GET',
      signal,
    });
    return data?.game || data;
  }

  async function stepGame(gameId, { signal } = {}) {
    const safeId = assertValidGameId(gameId);
    const data = await requestJson(`/api/games/${encodeURIComponent(safeId)}/step`, {
      method: 'POST',
      body: {},
      signal,
      timeoutMs: stepTimeoutMs,
    });
    return {
      game: data?.game || data,
      stepped: Boolean(data?.stepped),
      waitingForHuman: Boolean(data?.waitingForHuman),
      raw: data,
    };
  }

  async function submitHumanAction(gameId, payload, { signal } = {}) {
    const safeId = assertValidGameId(gameId);
    const data = await requestJson(`/api/games/${encodeURIComponent(safeId)}/human-action`, {
      method: 'POST',
      body: payload ?? {},
      signal,
    });
    return {
      ok: true,
      game: data?.game || data,
      raw: data,
    };
  }

  async function synthesizeGameTts(gameId, { text, seatId = '', voice = '', signal } = {}) {
    const safeId = assertValidGameId(gameId);
    assertConfigured();
    const cleanText = String(text || '').trim();
    if (!cleanText) return null;

    const scoped = createScopedSignal(signal);
    try {
      const res = await fetchImpl(`${base}/api/games/${encodeURIComponent(safeId)}/tts`, {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          text: cleanText,
          seatId: String(seatId || ''),
          voice: String(voice || ''),
        }),
        signal: scoped.signal,
      });
      if (res.status === 503 || !res.ok) {
        return null;
      }
      const audio = Buffer.from(await res.arrayBuffer());
      if (audio.length === 0) return null;
      const contentType = res.headers?.get?.('content-type') || 'audio/mpeg';
      return { audio, contentType };
    } finally {
      scoped.cleanup();
    }
  }

  async function requestGameReview(gameId, { force = false, signal } = {}) {
    const safeId = assertValidGameId(gameId);
    const data = await requestJson(`/api/games/${encodeURIComponent(safeId)}/review`, {
      method: 'POST',
      body: force ? { force: true } : {},
      signal,
      timeoutMs: stepTimeoutMs,
    });
    return data?.review || data;
  }

  return {
    getGame,
    stepGame,
    submitHumanAction,
    synthesizeGameTts,
    requestGameReview,
  };
}
