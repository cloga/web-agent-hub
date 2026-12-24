((root) => {
  'use strict';

  const ALLOWED_EVENT_TYPES = Object.freeze([
    'turn.stop_clicked',
    'turn.steered',
    'turn.queued',
    'approval.decided',
    'reply.copied',
    'deliverable.opened',
    'model.switched',
    'ws.reconnected',
    'ws.fallback_polling',
    'client.error',
  ]);
  const ALLOWED_SET = new Set(ALLOWED_EVENT_TYPES);
  const CONTEXT_KEYS = Object.freeze([
    'turnId',
    'sessionId',
    'hostId',
    'model',
    'adapterType',
    'storageMode',
  ]);
  const NUMBER_KEYS = new Set([
    'elapsedMs',
    'waitMs',
    'viewportWidth',
    'count',
    'attempt',
    'size',
    'queueLength',
    'livedMs',
    'delayMs',
  ]);
  const BOOLEAN_KEYS = new Set([
    'hadFirstToken',
    'isStandalonePwa',
    'isRoom',
    'isDirect',
    'wasDegraded',
    'fromMenu',
  ]);
  const STRING_KEYS = new Set([
    'decision',
    'toolName',
    'source',
    'reason',
    'kind',
    'extension',
    'fromModel',
    'toModel',
    'deliveryMode',
    'message',
    'errorName',
    'role',
  ]);

  function redactSensitive(value, maxLen) {
    if (typeof value !== 'string') return '';
    let s = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!s) return '';
    s = s
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
      .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
      .replace(/\b(?:gh[pousr]|github_pat|sk|pk|pat|xox[baprs])[_-][A-Za-z0-9_-]{8,}\b/gi, '[redacted]')
      .replace(/([?&](?:token|key|secret|sig|auth|access_token|api_key|password)=)[^&\s]+/gi, '$1[redacted]')
      .replace(/\b((?:api[_-]?key|token|secret|password|authorization|cookie)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]');
    return s.length > maxLen ? s.slice(0, maxLen) : s;
  }

  function sanitizeTelemetryEvent(type, rawData, now = Date.now()) {
    if (typeof type !== 'string' || !ALLOWED_SET.has(type)) return null;
    const src = rawData && typeof rawData === 'object' && !Array.isArray(rawData) ? rawData : {};
    const event = {
      type,
      recordedAt: new Date(Number.isFinite(now) ? now : Date.now()).toISOString(),
    };
    for (const key of CONTEXT_KEYS) {
      if (typeof src[key] === 'string' && src[key].trim()) {
        const clean = redactSensitive(src[key], 80);
        if (clean) event[key] = clean;
      }
    }
    const meta = {};
    for (const [key, val] of Object.entries(src)) {
      if (CONTEXT_KEYS.includes(key) || val === undefined || val === null) continue;
      if (NUMBER_KEYS.has(key) && typeof val === 'number' && Number.isFinite(val)) {
        meta[key] = Math.max(0, Math.min(86400000, Math.round(val)));
      } else if (BOOLEAN_KEYS.has(key) && typeof val === 'boolean') {
        meta[key] = val;
      } else if (STRING_KEYS.has(key) && typeof val === 'string') {
        if (key === 'message' && type !== 'client.error') continue;
        const limit = key === 'message' ? 120 : 64;
        const clean = redactSensitive(val, limit);
        if (clean) meta[key] = clean;
      }
    }
    if (Object.keys(meta).length > 0) event.meta = meta;
    return event;
  }

  function createClientTelemetry(options = {}) {
    const endpoint = typeof options.endpoint === 'string' ? options.endpoint : '/api/telemetry/events';
    const maxBatchSize = Number.isSafeInteger(options.maxBatchSize) && options.maxBatchSize > 0
      ? Math.min(options.maxBatchSize, 50) : 50;
    const flushIntervalMs = Number.isSafeInteger(options.flushIntervalMs) && options.flushIntervalMs > 0
      ? options.flushIntervalMs : 15000;
    const fetchFn = typeof options.fetchImpl === 'function'
      ? options.fetchImpl
      : (typeof root.fetch === 'function' ? root.fetch.bind(root) : null);
    const sendBeaconFn = typeof options.sendBeaconImpl === 'function'
      ? options.sendBeaconImpl
      : (typeof root.navigator !== 'undefined' && typeof root.navigator.sendBeacon === 'function'
        ? root.navigator.sendBeacon.bind(root.navigator)
        : null);
    const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
    const setTimer = typeof options.setIntervalImpl === 'function'
      ? options.setIntervalImpl : (typeof root.setInterval === 'function' ? root.setInterval.bind(root) : null);
    const clearTimer = typeof options.clearIntervalImpl === 'function'
      ? options.clearIntervalImpl : (typeof root.clearInterval === 'function' ? root.clearInterval.bind(root) : null);

    const storage = options.storageImpl !== undefined
      ? options.storageImpl
      : (typeof root.sessionStorage !== 'undefined' ? root.sessionStorage : null);
    const storageKey = 'hub_telemetry_pending_v1';

    const queue = [];
    let timer = null;
    let disabled = false;

    function loadPersisted() {
      if (!storage || typeof storage.getItem !== 'function') return;
      try {
        const raw = storage.getItem(storageKey);
        if (!raw) return;
        if (typeof storage.removeItem === 'function') storage.removeItem(storageKey);
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return;
        for (const item of parsed.slice(0, maxBatchSize)) {
          if (item && typeof item === 'object' && ALLOWED_SET.has(item.type)) {
            queue.push(item);
          }
        }
        if (queue.length > 0) ensureTimer();
      } catch {
        // Ignore storage read errors in restricted contexts.
      }
    }

    function persistPending() {
      if (!storage || typeof storage.setItem !== 'function' || !queue.length) return false;
      try {
        const snapshot = queue.slice(-maxBatchSize);
        storage.setItem(storageKey, JSON.stringify(snapshot));
        queue.length = 0;
        stopTimer();
        return true;
      } catch {
        return false;
      }
    }

    function stopTimer() {
      if (timer !== null && clearTimer) {
        clearTimer(timer);
        timer = null;
      }
    }

    function ensureTimer() {
      if (timer !== null || !setTimer) return;
      timer = setTimer(() => {
        if (queue.length > 0) void flush();
        else stopTimer();
      }, flushIntervalMs);
    }

    loadPersisted();

    async function flush(flushOptions = {}) {
      if (!queue.length) {
        stopTimer();
        return false;
      }
      const events = queue.splice(0, maxBatchSize);
      if (!queue.length) stopTimer();
      if (disabled) return false;
      const body = JSON.stringify({ events });
      if (flushOptions && flushOptions.useBeacon) {
        if (!sendBeaconFn) return false;
        try {
          const payload = typeof root.Blob === 'function'
            ? new root.Blob([body], { type: 'application/json' })
            : body;
          return Boolean(sendBeaconFn(endpoint, payload));
        } catch {
          return false;
        }
      }
      if (!fetchFn) return false;
      try {
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body,
          keepalive: true,
        });
        if (!res || !res.ok) return false;
        return true;
      } catch {
        return false;
      }
    }

    function record(type, rawData) {
      if (disabled) return false;
      const event = sanitizeTelemetryEvent(type, rawData, nowFn());
      if (!event) return false;
      queue.push(event);
      if (queue.length >= maxBatchSize) {
        if (queue.length > maxBatchSize) queue.splice(0, queue.length - maxBatchSize);
        void flush();
      } else {
        ensureTimer();
      }
      return true;
    }

    function destroy() {
      disabled = true;
      queue.length = 0;
      stopTimer();
    }

    return {
      record,
      flush,
      persistPending,
      destroy,
      pendingCount: () => queue.length,
    };
  }

  root.HubClientTelemetry = Object.freeze({
    ALLOWED_EVENT_TYPES,
    redactSensitive,
    sanitizeTelemetryEvent,
    createClientTelemetry,
  });

  if (typeof root.document !== 'undefined' && typeof root.addEventListener === 'function') {
    const instance = createClientTelemetry();
    root.hubTelemetry = instance;
    root.addEventListener('pagehide', () => {
      instance.persistPending();
    });
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
