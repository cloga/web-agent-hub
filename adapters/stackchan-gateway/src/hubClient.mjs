function sleepWithSignal(ms, signal, wakeSource = null) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let settled = false;
    let unsubscribeWake = null;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      if (typeof unsubscribeWake === 'function') {
        unsubscribeWake();
        unsubscribeWake = null;
      }
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    if (typeof wakeSource?.onWake === 'function') {
      unsubscribeWake = wakeSource.onWake(done);
    }
  });
}

function findTerminalTurnMessage(messages, turnId) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    const msgTurnId = msg.turnId || msg.meta?.turnId || '';
    if (turnId && msgTurnId !== turnId) continue;

    const role = String(msg.role || '').toLowerCase();
    if (role !== 'assistant' && role !== 'system') continue;

    const status = String(msg.status || '').toLowerCase();
    const type = String(msg.type || '').toLowerCase();

    if (
      status === 'failed' ||
      status === 'error' ||
      status === 'aborted' ||
      type === 'error' ||
      type === 'turn.error' ||
      msg.error === true
    ) {
      const content = String(msg.content || (typeof msg.error === 'string' ? msg.error : '') || '');
      return { status: 'failed', content, message: msg };
    }

    if (status === 'streaming' || status === 'pending' || status === 'running' || msg.streaming === true) {
      continue;
    }

    if (status === 'completed' || status === 'done' || role === 'assistant') {
      return { status: 'completed', content: String(msg.content || ''), message: msg };
    }
  }
  return null;
}

export function createHubClient({
  hubUrl = '',
  authHeader = '',
  cookie = '',
  hostToken = '',
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  timeoutMs = 15_000,
  pollIntervalMs = 250,
  turnTimeoutMs = 120_000,
  persistentPubSub = false,
  nowImpl = Date.now,
} = {}) {
  const base = String(hubUrl || '').trim().replace(/\/+$/, '');
  const PUBSUB_REFRESH_MARGIN_MS = 5 * 60 * 1000;
  const PUBSUB_DEFAULT_TTL_MS = 55 * 60 * 1000;
  const shutdownController = new AbortController();
  let persistentConn = null;
  let connectingPromise = null;
  let nextSubId = 1;

  function buildHeaders(extra = {}) {
    const headers = { Accept: 'application/json', ...extra };
    if (authHeader) headers.Authorization = authHeader;
    if (cookie) headers.Cookie = cookie;
    if (hostToken) headers['X-Hub-Host-Token'] = hostToken;
    return headers;
  }

  async function requestJson(urlPath, { method = 'GET', body, signal } = {}) {
    if (!base) {
      throw new Error('Hub client hubUrl is not configured.');
    }
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(signal.reason || new Error('Aborted'));
    if (signal) {
      if (signal.aborted) {
        onExternalAbort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timer = setTimeout(
      () => controller.abort(new Error(`Hub request timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );

    try {
      const init = {
        method,
        headers: buildHeaders(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        signal: controller.signal,
      };
      if (body !== undefined) {
        init.body = JSON.stringify(body);
      }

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
        const err = new Error(`Hub API ${method} ${urlPath} failed (${res.status}): ${msg}`);
        err.status = res.status;
        if (data?.code) err.code = data.code;
        if (data && typeof data === 'object') err.data = data;
        throw err;
      }
      return data ?? {};
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    }
  }

  function assertSafeSessionId(sessionId) {
    const trimmed = String(sessionId || '').trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(trimmed)) {
      throw new Error(`Invalid sessionId: ${sessionId}`);
    }
    return trimmed;
  }

  async function uploadAttachment(sessionId, { buffer, filename = 'frame.jpg', mime = 'image/jpeg' } = {}) {
    const safeId = assertSafeSessionId(sessionId);
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
    if (buf.length === 0) {
      throw new Error('Attachment buffer must not be empty.');
    }
    const data = await requestJson(`/api/sessions/${encodeURIComponent(safeId)}/attachments`, {
      method: 'POST',
      body: {
        filename,
        mime,
        dataBase64: buf.toString('base64'),
      },
    });
    return {
      filename,
      mime,
      size: buf.length,
      ...data,
    };
  }

  async function sendTurn(sessionId, { prompt, attachments = [], model = '', reasoningEffort = '', contextTier = '', executionMode = '' } = {}) {
    const safeId = assertSafeSessionId(sessionId);
    const payload = { prompt: String(prompt || '') };
    if (Array.isArray(attachments) && attachments.length > 0) {
      payload.attachments = attachments;
    }
    if (model) payload.model = model;
    if (reasoningEffort) payload.reasoningEffort = reasoningEffort;
    if (contextTier) payload.contextTier = contextTier;
    if (executionMode) payload.executionMode = executionMode;

    const raw = await requestJson(`/api/sessions/${encodeURIComponent(safeId)}/turns`, {
      method: 'POST',
      body: payload,
    });
    const turnId = String(raw?.turnId || raw?.turn?.turnId || raw?.message?.turnId || '');
    return { turnId, raw };
  }

  async function stopTurn(sessionId) {
    const safeId = assertSafeSessionId(sessionId);
    return requestJson(`/api/sessions/${encodeURIComponent(safeId)}/stop`, {
      method: 'POST',
      body: {},
    });
  }

  async function fetchMessagesSnapshot(sessionId, { limit = 20, signal } = {}) {
    const raw = await requestJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${encodeURIComponent(String(limit))}`,
      { method: 'GET', signal },
    );
    const messages = Array.isArray(raw) ? raw : (Array.isArray(raw?.messages) ? raw.messages : []);
    const rolloverRecommendation = raw && typeof raw === 'object' && !Array.isArray(raw) && raw.rolloverRecommendation?.recommended
      ? raw.rolloverRecommendation
      : null;
    return { messages, rolloverRecommendation };
  }

  async function listMessages(sessionId, { limit = 20, signal } = {}) {
    const { messages } = await fetchMessagesSnapshot(sessionId, { limit, signal });
    return messages;
  }

  async function waitForTurnReply(
    sessionId,
    turnId,
    {
      onPoll,
      timeoutMs: waitTimeout = turnTimeoutMs,
      pollIntervalMs: interval = pollIntervalMs,
      connectedPollIntervalMs = 2500,
      wakeSource = null,
      signal,
    } = {},
  ) {
    const deadline = Date.now() + Math.max(0, Number(waitTimeout) || 0);

    while (true) {
      if (signal?.aborted) {
        return { status: 'aborted', content: '', message: null };
      }

      const seqBefore = typeof wakeSource?.getWakeSeq === 'function' ? wakeSource.getWakeSeq() : 0;
      let snapshot;
      try {
        snapshot = await fetchMessagesSnapshot(sessionId, { limit: 20, signal });
      } catch (err) {
        if (signal?.aborted) {
          return { status: 'aborted', content: '', message: null };
        }
        throw err;
      }

      if (typeof onPoll === 'function') {
        onPoll(snapshot.messages);
      }

      const terminal = findTerminalTurnMessage(snapshot.messages, turnId);
      if (terminal) {
        return { ...terminal, rolloverRecommendation: snapshot.rolloverRecommendation };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { status: 'timeout', content: '', message: null };
      }

      const seqAfter = typeof wakeSource?.getWakeSeq === 'function' ? wakeSource.getWakeSeq() : 0;
      if (seqAfter !== seqBefore) {
        continue;
      }

      const isLivePush = Boolean(wakeSource?.isConnected?.());
      const waitMs = isLivePush
        ? Math.max(100, Number(connectedPollIntervalMs) || 2500)
        : Math.max(10, Number(interval) || 250);
      await sleepWithSignal(Math.min(waitMs, remaining), signal, wakeSource);
    }
  }

  function dispatchPubSubEnvelope(env, { safeId, turnId, onDelta, onTool, onTerminalHint, triggerWake }) {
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
          onTool({
            label: typeof payload.label === 'string' ? payload.label : '',
            totalCount: Number.isFinite(Number(payload.totalCount)) ? Number(payload.totalCount) : 0,
            activeCount: Number.isFinite(Number(payload.activeCount)) ? Number(payload.activeCount) : 0,
            phase: typeof payload.step?.phase === 'string' ? payload.step.phase : (typeof payload.phase === 'string' ? payload.phase : ''),
            name: typeof payload.step?.name === 'string' ? payload.step.name : (typeof payload.name === 'string' ? payload.name : ''),
          });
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

  async function subscribeOneShot(safeId, turnId, { onDelta, onTool, onTerminalHint, signal }) {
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
        dispatchPubSubEnvelope(env, { safeId, turnId, onDelta, onTool, onTerminalHint, triggerWake });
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

  async function subscribeTurnDeltas(sessionId, turnId, { onDelta, onTool, onTerminalHint, signal } = {}) {
    const noop = { close() {}, isConnected: () => false, getWakeSeq: () => 0, onWake: () => () => {} };
    if (!base || typeof WebSocketImpl !== 'function' || (typeof onDelta !== 'function' && typeof onTool !== 'function' && typeof onTerminalHint !== 'function') || signal?.aborted || shutdownController.signal.aborted) {
      return noop;
    }
    let safeId;
    try {
      safeId = assertSafeSessionId(sessionId);
    } catch {
      return noop;
    }
    if (!persistentPubSub) {
      return subscribeOneShot(safeId, turnId, { onDelta, onTool, onTerminalHint, signal });
    }

    const conn = await ensurePersistentConn(safeId, signal);
    if (!conn || signal?.aborted) return noop;
    if (conn === 'one_shot') {
      return subscribeOneShot(safeId, turnId, { onDelta, onTool, onTerminalHint, signal });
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

  async function createSession({ hostId, title = 'StackChan' } = {}) {
    const cleanHost = String(hostId || '').trim();
    if (!cleanHost) throw new Error('createSession requires hostId.');
    const raw = await requestJson('/api/sessions', {
      method: 'POST',
      body: { hostId: cleanHost, title: String(title || 'StackChan').trim() || 'StackChan' },
    });
    const sessionId = String(raw?.sessionId || raw?.session?.sessionId || '').trim();
    if (!sessionId) throw new Error('Hub /api/sessions did not return a sessionId.');
    return { sessionId, raw };
  }

  async function rolloverSession(sessionId, { reason = 'voice_new_phase' } = {}) {
    const safeId = assertSafeSessionId(sessionId);
    const raw = await requestJson(`/api/sessions/${encodeURIComponent(safeId)}/rollover`, {
      method: 'POST',
      body: { reason: String(reason || '').trim().slice(0, 120) },
    });
    const nextId = String(raw?.sessionId || raw?.session?.sessionId || '').trim();
    if (!nextId) throw new Error('Hub /rollover did not return a sessionId.');
    return { sessionId: nextId, raw };
  }

  return {
    createSession,
    rolloverSession,
    uploadAttachment,
    sendTurn,
    stopTurn,
    listMessages,
    waitForTurnReply,
    subscribeTurnDeltas,
    prewarmPubSub,
    close,
  };
}
