import { toolIdentifier } from './toolTiming.mjs';

const PUBSUB_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const PUBSUB_DEFAULT_TTL_MS = 55 * 60 * 1000;

function wireCount(value) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function dispatchPubSubEnvelope(env, { safeId, turnId, onDelta, onTool, onActivity, onTerminalHint, triggerWake }) {
  if (!env || typeof env !== 'object') return;
  if (env.sessionId && env.sessionId !== safeId) return;
  const payload = env.payload && typeof env.payload === 'object' ? env.payload : {};

  if (env.type === 'turn.delta') {
    if (turnId && env.turnId && env.turnId !== turnId) return;
    if (typeof onDelta === 'function') {
      try {
        onDelta({
          delta: typeof payload.delta === 'string' ? payload.delta : '',
          textEpoch: payload.textEpoch,
          textEnd: payload.textEnd,
          ...(payload.archivedText !== undefined ? { archivedText: payload.archivedText } : {}),
        });
      } catch {
        // Keep subscription resilient if caller callback throws
      }
    }
    return;
  }

  if (env.type === 'turn.tool') {
    if (turnId && env.turnId && env.turnId !== turnId) return;
    if (typeof onTool === 'function') {
      try {
        const step = payload.step;
        const status = ['running', 'success', 'failed', 'finished'].includes(step?.status) ? step.status : '';
        const phase = status ? (status === 'running' ? 'start' : 'finish')
          : String(step?.phase || payload.phase || '').trim().toLowerCase();
        const active = wireCount(payload.activeCount);
        // Keep the numeric progress hint for existing listeners. Only the wire value
        // can authoritatively clear other in-flight steps when one step finishes.
        onTool({
          label: typeof payload.label === 'string' ? payload.label : '',
          totalCount: wireCount(payload.totalCount) ?? 0,
          activeCount: active ?? Number(phase === 'start'),
          phase,
          name: toolIdentifier(step?.name || payload.name || step?.label),
          ...(status ? { status } : {}),
          ...(Number.isInteger(step?.ordinal) ? { ordinal: step.ordinal, revision: step.revision } : {}),
          ...(Number.isInteger(step?.durationMs) ? { durationMs: step.durationMs } : {}),
        }, active);
      } catch {
        // Keep subscription resilient if caller callback throws
      }
    }
    return;
  }

  if (env.type === 'session.message' || env.type === 'message.created') {
    const msg = payload.message && typeof payload.message === 'object' ? payload.message : null;
    const msgTurnId = env.turnId || msg?.turnId || msg?.meta?.turnId || '';
    if (turnId && msgTurnId && msgTurnId !== turnId) return;
    const role = String(msg?.role || '').toLowerCase();
    if (!msg || role === 'assistant' || role === 'system') {
      try { onTerminalHint?.({ type: env.type, turnId: msgTurnId }); } catch { /* ignore */ }
      triggerWake(env.type);
    }
    return;
  }

  if (env.type === 'turn.done' || env.type === 'turn.error') {
    if (turnId && env.turnId && env.turnId !== turnId) return;
    try { onTerminalHint?.({ type: env.type, turnId: env.turnId || '' }); } catch { /* ignore */ }
    triggerWake(env.type);
    return;
  }

  if (env.type === 'turn.state') {
    if (turnId && env.turnId && env.turnId !== turnId) return;
    const stateStr = String(payload.state || '').toLowerCase();
    if (payload.active === false || ['completed', 'done', 'failed', 'error', 'aborted'].includes(stateStr)) {
      try { onTerminalHint?.({ type: 'turn.state', turnId: env.turnId || '' }); } catch { /* ignore */ }
      triggerWake('turn.state');
    } else if (payload.active === true || ['running', 'streaming', 'thinking'].includes(stateStr)) {
      try { onActivity?.({ type: 'turn.state', state: stateStr || 'active', turnId: env.turnId || '' }); } catch { /* ignore */ }
    }
  }
}

function parsePubSubFrame(event) {
  const rawData = typeof event === 'string' ? event : (event?.data ?? event);
  try {
    return typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
  } catch {
    return null;
  }
}

function parsePubSubMessageEnvelope(frame) {
  if (!frame || frame.type !== 'message') return null;
  if (typeof frame.data === 'string') {
    try { return JSON.parse(frame.data); } catch { return null; }
  }
  return frame.data && typeof frame.data === 'object' ? frame.data : null;
}

function attachWsListeners(ws, handlers) {
  if (typeof ws.addEventListener === 'function') {
    ws.addEventListener('open', handlers.open);
    ws.addEventListener('message', handlers.message);
    ws.addEventListener('close', handlers.close);
    ws.addEventListener('error', handlers.error);
  } else if (typeof ws.on === 'function') {
    ws.on('open', handlers.open);
    ws.on('message', handlers.message);
    ws.on('close', handlers.close);
    ws.on('error', handlers.error);
  }
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(val);
    };
    const onAbort = () => finish(null);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(finish, () => finish(null));
  });
}

export function createHubPubSubClient({
  base = '',
  hostToken = '',
  WebSocketImpl = globalThis.WebSocket,
  persistentPubSub = false,
  nowImpl = Date.now,
  requestJson,
  assertSafeSessionId,
}) {
  const shutdownController = new AbortController();
  let persistentConn = null;
  let connectingPromise = null;
  let nextSubId = 1;

  function isPersistentConnUsable(conn, safeId) {
    if (!conn || conn.closed) return false;
    if (conn.ws.readyState === 2 || conn.ws.readyState === 3) {
      conn.close('closed');
      return false;
    }
    const now = nowImpl();
    if (now >= conn.expiresAtMs) {
      conn.close('expired');
      return false;
    }
    if (now >= conn.expiresAtMs - PUBSUB_REFRESH_MARGIN_MS && conn.subscribers.size === 0) {
      conn.close('refresh');
      return false;
    }
    if (!conn.isHostWildcard && conn.negotiatedSessionId !== safeId) {
      if (conn.subscribers.size === 0) {
        conn.close('session_changed');
        return false;
      }
      return 'one_shot';
    }
    return true;
  }

  function sendJoinGroup(conn, group) {
    if (!conn || conn.closed) return false;
    if (conn.joinedGroups.has(group)) return true;
    if (!conn.connected) {
      conn.pendingGroups.add(group);
      return true;
    }
    try {
      conn.ws.send(JSON.stringify({ type: 'joinGroup', group, ackId: ++conn.ackId }));
      conn.joinedGroups.add(group);
      return true;
    } catch {
      conn.close('join_send_failed');
      return false;
    }
  }

  async function ensurePersistentConn(safeId, signal) {
    if (shutdownController.signal.aborted || signal?.aborted) return null;
    while (connectingPromise) {
      await raceWithSignal(connectingPromise, signal);
      if (shutdownController.signal.aborted || signal?.aborted) return null;
      const afterWait = isPersistentConnUsable(persistentConn, safeId);
      if (afterWait === true) {
        return sendJoinGroup(persistentConn, `session:${safeId}`) ? persistentConn : null;
      }
      if (afterWait === 'one_shot') return 'one_shot';
    }
    const reuse = isPersistentConnUsable(persistentConn, safeId);
    if (reuse === true) {
      return sendJoinGroup(persistentConn, `session:${safeId}`) ? persistentConn : null;
    }
    if (reuse === 'one_shot') return 'one_shot';

    const startConnect = (async () => {
      let neg;
      try {
        neg = await requestJson('/api/pubsub/negotiate', {
          method: 'POST',
          body: { sessionId: safeId },
          signal: shutdownController.signal,
        });
      } catch {
        return null;
      }
      if (!neg || neg.mode !== 'webpubsub' || !neg.url || shutdownController.signal.aborted) {
        return null;
      }
      let ws;
      try {
        ws = new WebSocketImpl(neg.url, neg.protocol || 'json.webpubsub.azure.v1');
      } catch {
        return null;
      }
      const parsedExp = neg.expiresAt ? Date.parse(neg.expiresAt) : NaN;
      const expiresAtMs = Number.isFinite(parsedExp) ? parsedExp : (nowImpl() + PUBSUB_DEFAULT_TTL_MS);
      const conn = {
        ws,
        connected: false,
        closed: false,
        expiresAtMs,
        isHostWildcard: Boolean(neg.hostGroup || (hostToken && !neg.memberGroup)),
        negotiatedSessionId: safeId,
        joinedGroups: new Set(),
        pendingGroups: new Set([`session:${safeId}`]),
        ackId: 0,
        subscribers: new Map(),
        close() {
          if (conn.closed) return;
          conn.closed = true;
          conn.connected = false;
          if (persistentConn === conn) persistentConn = null;
          const subs = Array.from(conn.subscribers.values());
          conn.subscribers.clear();
          for (const sub of subs) {
            try { sub.onDisconnect(); } catch { /* ignore */ }
          }
          try {
            if (ws.readyState === 0 || ws.readyState === 1) ws.close();
          } catch {
            // Ignore close errors during teardown
          }
        },
      };
      if (persistentConn && persistentConn !== conn && !persistentConn.closed) {
        persistentConn.close('replaced');
      }
      persistentConn = conn;

      attachWsListeners(ws, {
        open: () => {
          if (conn.closed) return;
          conn.connected = true;
          const groups = Array.from(conn.pendingGroups);
          conn.pendingGroups.clear();
          for (const grp of groups) {
            if (!sendJoinGroup(conn, grp)) return;
          }
        },
        message: (event) => {
          if (conn.closed) return;
          const frame = parsePubSubFrame(event);
          if (!frame) return;
          if (frame.type === 'ack' && frame.success === false) {
            const errName = String(frame.error?.name || '').toLowerCase();
            if (errName && errName !== 'duplicate') {
              conn.close('ack_error');
            }
            return;
          }
          const env = parsePubSubMessageEnvelope(frame);
          if (!env) return;
          for (const sub of Array.from(conn.subscribers.values())) {
            dispatchPubSubEnvelope(env, sub);
          }
        },
        close: () => conn.close('ws_close'),
        error: () => conn.close('ws_error'),
      });
      return conn;
    })();

    const tracked = startConnect.finally(() => {
      if (connectingPromise === tracked) connectingPromise = null;
    });
    connectingPromise = tracked;
    await raceWithSignal(tracked, signal);
    if (shutdownController.signal.aborted || signal?.aborted) return null;
    const ready = isPersistentConnUsable(persistentConn, safeId);
    if (ready === true) {
      return sendJoinGroup(persistentConn, `session:${safeId}`) ? persistentConn : null;
    }
    return ready === 'one_shot' ? 'one_shot' : null;
  }

  async function subscribeOneShot(safeId, turnId, { onDelta, onTool, onActivity, onTerminalHint, signal }) {
    const noop = { close() {}, isConnected: () => false, getWakeSeq: () => 0, onWake: () => () => {} };
    let neg;
    try {
      neg = await requestJson('/api/pubsub/negotiate', {
        method: 'POST',
        body: { sessionId: safeId },
        signal,
      });
    } catch {
      return noop;
    }
    if (!neg || neg.mode !== 'webpubsub' || !neg.url || signal?.aborted) {
      return noop;
    }

    let ws;
    try {
      ws = new WebSocketImpl(neg.url, neg.protocol || 'json.webpubsub.azure.v1');
    } catch {
      return noop;
    }

    let closed = false;
    let connected = false;
    let wakeSeq = 0;
    const wakeListeners = new Set();
    const triggerWake = (reason) => {
      wakeSeq += 1;
      for (const fn of Array.from(wakeListeners)) {
        try { fn(reason); } catch { /* ignore listener errors */ }
      }
    };

    const close = () => {
      if (closed) return;
      const wasConnected = connected;
      closed = true;
      connected = false;
      if (wasConnected) triggerWake('disconnected');
      wakeListeners.clear();
      try {
        if (ws.readyState === 0 || ws.readyState === 1) ws.close();
      } catch {
        // Ignore close errors during teardown
      }
    };

    const onAbort = () => close();
    if (signal) {
      if (signal.aborted) {
        close();
        return noop;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const handleCloseOrError = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      close();
    };

    attachWsListeners(ws, {
      open: () => {
        if (closed) return;
        try {
          ws.send(JSON.stringify({ type: 'joinGroup', group: `session:${safeId}`, ackId: 1 }));
          connected = true;
        } catch {
          close();
        }
      },
      message: (event) => {
        if (closed) return;
        const env = parsePubSubMessageEnvelope(parsePubSubFrame(event));
        if (!env) return;
        dispatchPubSubEnvelope(env, { safeId, turnId, onDelta, onTool, onActivity, onTerminalHint, triggerWake });
      },
      close: handleCloseOrError,
      error: handleCloseOrError,
    });

    return {
      close() {
        if (signal) signal.removeEventListener('abort', onAbort);
        close();
      },
      isConnected: () => connected && !closed,
      getWakeSeq: () => wakeSeq,
      onWake(fn) {
        if (typeof fn !== 'function' || closed) return () => {};
        wakeListeners.add(fn);
        return () => wakeListeners.delete(fn);
      },
    };
  }

  async function prewarmPubSub(sessionId) {
    if (!persistentPubSub || !base || typeof WebSocketImpl !== 'function' || shutdownController.signal.aborted) {
      return false;
    }
    let safeId;
    try {
      safeId = assertSafeSessionId(sessionId);
    } catch {
      return false;
    }
    try {
      const conn = await ensurePersistentConn(safeId, null);
      return Boolean(conn && conn !== 'one_shot' && !conn.closed);
    } catch {
      return false;
    }
  }

  async function subscribeTurnDeltas(sessionId, turnId, { onDelta, onTool, onActivity, onTerminalHint, signal } = {}) {
    const noop = { close() {}, isConnected: () => false, getWakeSeq: () => 0, onWake: () => () => {} };
    if (!base || typeof WebSocketImpl !== 'function' || (typeof onDelta !== 'function' && typeof onTool !== 'function' && typeof onActivity !== 'function' && typeof onTerminalHint !== 'function') || signal?.aborted || shutdownController.signal.aborted) {
      return noop;
    }
    let safeId;
    try {
      safeId = assertSafeSessionId(sessionId);
    } catch {
      return noop;
    }
    if (!persistentPubSub) {
      return subscribeOneShot(safeId, turnId, { onDelta, onTool, onActivity, onTerminalHint, signal });
    }

    const conn = await ensurePersistentConn(safeId, signal);
    if (!conn || signal?.aborted) return noop;
    if (conn === 'one_shot') {
      return subscribeOneShot(safeId, turnId, { onDelta, onTool, onActivity, onTerminalHint, signal });
    }
    if (conn.closed) return noop;

    const subId = nextSubId++;
    let subClosed = false;
    let wakeSeq = 0;
    const wakeListeners = new Set();
    const triggerWake = (reason) => {
      wakeSeq += 1;
      for (const fn of Array.from(wakeListeners)) {
        try { fn(reason); } catch { /* ignore listener errors */ }
      }
    };

    const detach = (notifyDisconnect) => {
      if (subClosed) return;
      subClosed = true;
      conn.subscribers.delete(subId);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (notifyDisconnect) triggerWake('disconnected');
      wakeListeners.clear();
    };
    const onAbort = () => detach(false);
    if (signal) {
      if (signal.aborted) return noop;
      signal.addEventListener('abort', onAbort, { once: true });
    }

    conn.subscribers.set(subId, {
      safeId,
      turnId,
      onDelta,
      onTool,
      onActivity,
      onTerminalHint,
      triggerWake,
      onDisconnect: () => detach(true),
    });

    return {
      close() {
        detach(false);
      },
      isConnected: () => !subClosed && !conn.closed && conn.connected,
      getWakeSeq: () => wakeSeq,
      onWake(fn) {
        if (typeof fn !== 'function' || subClosed || conn.closed) return () => {};
        wakeListeners.add(fn);
        return () => wakeListeners.delete(fn);
      },
    };
  }

  function close() {
    if (!shutdownController.signal.aborted) {
      shutdownController.abort(new Error('Hub client closed'));
    }
    if (persistentConn) persistentConn.close('client_closed');
    connectingPromise = null;
  }

  return {
    prewarmPubSub,
    subscribeTurnDeltas,
    close,
  };
}
