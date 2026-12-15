import { withAbortSignal } from '../../shared/abortable.mjs';

export const DEFAULT_TURN_POOL_MAX = 4;
export const DEFAULT_TURN_SESSION_IDLE_MS = 600_000;
export const DEFAULT_TURN_CLIENT_IDLE_MS = 900_000;

function nonNegativeInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : fallback;
}

export function createTurnClientPool({
  destroyClient,
  disconnectSession,
  clientIdleMs = DEFAULT_TURN_CLIENT_IDLE_MS,
  sessionIdleMs = DEFAULT_TURN_SESSION_IDLE_MS,
  max = DEFAULT_TURN_POOL_MAX,
  logger = console,
} = {}) {
  const safeMax = nonNegativeInt(max, DEFAULT_TURN_POOL_MAX);
  const safeClientIdleMs = nonNegativeInt(clientIdleMs, DEFAULT_TURN_CLIENT_IDLE_MS);
  const safeSessionIdleMs = Math.min(nonNegativeInt(sessionIdleMs, DEFAULT_TURN_SESSION_IDLE_MS), safeClientIdleMs);
  const entries = new Set();
  const counts = {
    sessionHits: 0,
    clientHits: 0,
    coldStarts: 0,
    evictions: 0,
    sessionIdleDetaches: 0,
    clientIdleRetires: 0,
  };
  let stopped = false;
  let draining = false;

  const detachWarmSession = async (entry) => {
    const ws = entry?.warmSession;
    if (!ws) return true;
    entry.warmSession = null;
    if (ws.timer) {
      clearTimeout(ws.timer);
      ws.timer = null;
    }
    if (ws.turnRef) ws.turnRef.current = null;
    const record = { sessionId: ws.sessionId, promise: null };
    const promise = Promise.resolve()
      .then(() => disconnectSession(ws.session))
      .then(() => true)
      .catch((err) => {
        logger.warn('[copilot-worker] Warm Copilot session disconnect failed; retiring client:', err?.message || err);
        return false;
      })
      .finally(() => {
        if (entry.detaching === record) entry.detaching = null;
      });
    record.promise = promise;
    entry.detaching = record;
    return promise;
  };

  const retireEntry = (entry, force = false) => {
    if (!entry) return Promise.resolve();
    if (entry.clientTimer) {
      clearTimeout(entry.clientTimer);
      entry.clientTimer = null;
    }
    if (entry.warmSession?.timer) {
      clearTimeout(entry.warmSession.timer);
      entry.warmSession.timer = null;
    }
    if (entry.warmSession?.turnRef) {
      entry.warmSession.turnRef.current = null;
    }
    entry.closing ??= (async () => {
      try {
        if (!force && entry.warmSession) {
          await detachWarmSession(entry);
        } else {
          entry.warmSession = null;
          if (entry.detaching) await entry.detaching.promise.catch(() => {});
        }
        await destroyClient(entry.handle, force);
      } finally {
        entries.delete(entry);
      }
    })();
    return entry.closing;
  };

  const createEphemeralLease = (handle) => {
    let released = false;
    return {
      pooled: false,
      clientReused: false,
      sessionReused: false,
      handle,
      warmSession: null,
      async release({ healthy = false, warmSession = null, replaceHandle = null } = {}) {
        if (released) return;
        released = true;
        const activeHandle = replaceHandle || handle;
        if (replaceHandle && replaceHandle !== handle) {
          await destroyClient(handle, true).catch(() => {});
        }
        if (healthy && warmSession?.session) {
          await Promise.resolve().then(() => disconnectSession(warmSession.session)).catch(() => {});
        }
        await destroyClient(activeHandle, !healthy);
      },
    };
  };

  const makePooledLease = (entry, { clientReused, sessionReused, warmSession }) => {
    let released = false;
    return {
      pooled: true,
      clientReused,
      sessionReused,
      handle: entry.handle,
      warmSession,
      async release({ healthy = false, warmSession: nextWarm = null, replaceHandle = null } = {}) {
        if (released) return;
        released = true;
        if (replaceHandle && replaceHandle !== entry.handle) {
          const oldHandle = entry.handle;
          entry.handle = replaceHandle;
          await destroyClient(oldHandle, true).catch(() => {});
        }
        if (nextWarm?.turnRef) nextWarm.turnRef.current = null;
        if (!healthy || stopped || draining || entry.invalidateOnRelease) {
          entry.warmSession = healthy && nextWarm ? { ...nextWarm, timer: null } : null;
          await retireEntry(entry, !healthy);
          return;
        }
        entry.busy = false;
        entry.lastUsedAt = Date.now();
        if (nextWarm && safeSessionIdleMs > 0 && typeof nextWarm.session?.disconnect === 'function') {
          const stored = { ...nextWarm, timer: null };
          entry.warmSession = stored;
          stored.timer = setTimeout(() => {
            if (!entry.busy && !entry.closing && entry.warmSession === stored) {
              counts.sessionIdleDetaches += 1;
              void detachWarmSession(entry).then((ok) => {
                if (!ok && !entry.busy && !entry.closing) void retireEntry(entry, true);
              });
            }
          }, safeSessionIdleMs);
          if (typeof stored.timer.unref === 'function') stored.timer.unref();
        } else {
          entry.warmSession = null;
          if (nextWarm?.session) {
            if (typeof nextWarm.session.disconnect !== 'function') {
              await retireEntry(entry, false);
              return;
            }
            const ok = await Promise.resolve().then(() => disconnectSession(nextWarm.session)).then(() => true, () => false);
            if (!ok) {
              await retireEntry(entry, true);
              return;
            }
          }
        }
        if (safeClientIdleMs > 0) {
          entry.clientTimer = setTimeout(() => {
            if (!entry.busy && !entry.closing) {
              counts.clientIdleRetires += 1;
              void retireEntry(entry, false);
            }
          }, safeClientIdleMs);
          if (typeof entry.clientTimer.unref === 'function') entry.clientTimer.unref();
        } else {
          await retireEntry(entry, false);
        }
      },
    };
  };

  async function detachDuplicateWarmSessions(sessionId, exceptEntry = null) {
    if (!sessionId) return;
    const matches = [...entries].filter((e) =>
      e !== exceptEntry && !e.busy && !e.closing
      && (e.warmSession?.sessionId === sessionId || e.detaching?.sessionId === sessionId));
    for (const entry of matches) {
      const ok = entry.warmSession?.sessionId === sessionId
        ? await detachWarmSession(entry)
        : (entry.detaching?.sessionId === sessionId ? await entry.detaching.promise : true);
      if (!ok && !entry.busy && !entry.closing) void retireEntry(entry, true);
    }
  }

  return {
    async acquire({ poolKey, sessionId = '', sessionKey = '', createClient, signal } = {}) {
      const createColdHandle = () => {
        const handle = createClient();
        counts.coldStarts += 1;
        return handle;
      };
      if (stopped || draining || !poolKey || safeMax <= 0 || signal?.aborted) {
        return createEphemeralLease(createColdHandle());
      }

      // Priority 1: idle entry with matching poolKey AND matching warm session
      if (sessionId && sessionKey) {
        const exact = [...entries].find((e) =>
          !e.busy && !e.closing && !e.detaching && e.key === poolKey
          && e.warmSession?.sessionId === sessionId && e.warmSession?.sessionKey === sessionKey);
        if (exact) {
          if (exact.clientTimer) { clearTimeout(exact.clientTimer); exact.clientTimer = null; }
          const ws = exact.warmSession;
          exact.warmSession = null;
          if (ws.timer) { clearTimeout(ws.timer); ws.timer = null; }
          exact.busy = true;
          exact.lastUsedAt = Date.now();
          await detachDuplicateWarmSessions(sessionId, exact);
          counts.sessionHits += 1;
          return makePooledLease(exact, { clientReused: true, sessionReused: true, warmSession: ws });
        }
      }

      // Disconnect any idle warm session holding the same SDK sessionId under a different key/options
      if (sessionId) {
        await withAbortSignal(() => detachDuplicateWarmSessions(sessionId), signal);
        signal?.throwIfAborted();
        if (stopped || draining) return createEphemeralLease(createColdHandle());
      }

      // Priority 2: idle entry with matching poolKey (prefer one without another session's warm cache)
      const sameKeyIdle = [...entries]
        .filter((e) => !e.busy && !e.closing && e.key === poolKey)
        .sort((a, b) => Number(Boolean(a.warmSession)) - Number(Boolean(b.warmSession)) || a.lastUsedAt - b.lastUsedAt);
      for (const candidate of sameKeyIdle) {
        if (candidate.busy || candidate.closing) continue;
        if (candidate.clientTimer) { clearTimeout(candidate.clientTimer); candidate.clientTimer = null; }
        candidate.busy = true;
        candidate.lastUsedAt = Date.now();
        let detachOk = true;
        if (candidate.detaching) {
          detachOk = await withAbortSignal(() => candidate.detaching.promise, signal).catch(() => false);
        }
        if (detachOk && candidate.warmSession) {
          detachOk = await withAbortSignal(() => detachWarmSession(candidate), signal).catch(() => false);
        }
        if (detachOk && !candidate.closing && !stopped && !draining && !signal?.aborted) {
          counts.clientHits += 1;
          return makePooledLease(candidate, { clientReused: true, sessionReused: false, warmSession: null });
        }
        void retireEntry(candidate, true);
        signal?.throwIfAborted();
        if (stopped || draining) return createEphemeralLease(createColdHandle());
      }

      // Priority 3: allocate a new pooled slot (evict oldest idle entry if at capacity; overflow to ephemeral if all busy)
      const live = [...entries].filter((e) => !e.closing);
      if (live.length >= safeMax) {
        const idleAny = live.filter((e) => !e.busy).sort((a, b) => a.lastUsedAt - b.lastUsedAt);
        if (!idleAny.length || entries.size >= safeMax * 2) {
          return createEphemeralLease(createColdHandle());
        }
        counts.evictions += 1;
        void retireEntry(idleAny[0], false);
      }

      const entry = {
        key: poolKey,
        handle: createColdHandle(),
        busy: true,
        closing: null,
        detaching: null,
        clientTimer: null,
        warmSession: null,
        invalidateOnRelease: false,
        lastUsedAt: Date.now(),
      };
      entries.add(entry);
      return makePooledLease(entry, { clientReused: false, sessionReused: false, warmSession: null });
    },

    hasWarmSession(sessionId) {
      if (!sessionId) return false;
      for (const entry of entries) {
        if (!entry.closing && (entry.warmSession?.sessionId === sessionId || entry.detaching?.sessionId === sessionId)) {
          return true;
        }
      }
      return false;
    },

    async detachSession(sessionId) {
      if (!sessionId) return;
      await detachDuplicateWarmSessions(sessionId, null);
    },

    async invalidateIdle() {
      const idle = [];
      for (const entry of entries) {
        if (entry.closing) continue;
        if (entry.busy) {
          entry.invalidateOnRelease = true;
        } else {
          idle.push(entry);
        }
      }
      await Promise.all(idle.map((entry) => retireEntry(entry, false)));
    },

    async drainIdle() {
      draining = true;
      await this.invalidateIdle();
    },

    async stop() {
      stopped = true;
      draining = true;
      await Promise.all([...entries].map((entry) => retireEntry(entry, true)));
    },

    stats() {
      let live = 0;
      let busy = 0;
      let warmSessions = 0;
      for (const entry of entries) {
        if (entry.closing) continue;
        live += 1;
        if (entry.busy) busy += 1;
        if (entry.warmSession) warmSessions += 1;
      }
      return { total: entries.size, live, busy, idle: live - busy, warmSessions, ...counts };
    },
  };
}
