import { createHubPubSubClient } from './hubPubSub.mjs';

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
  const configured = Boolean(base);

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

  async function sendTurn(sessionId, { prompt, attachments = [], model = '', reasoningEffort = '', contextTier = '', executionMode = '', disableSkills = false } = {}) {
    const safeId = assertSafeSessionId(sessionId);
    const payload = { prompt: String(prompt || '') };
    if (Array.isArray(attachments) && attachments.length > 0) {
      payload.attachments = attachments;
    }
    if (model) payload.model = model;
    if (reasoningEffort) payload.reasoningEffort = reasoningEffort;
    if (contextTier) payload.contextTier = contextTier;
    if (executionMode) payload.executionMode = executionMode;
    if (disableSkills === true) payload.disableSkills = true;

    const raw = await requestJson(`/api/sessions/${encodeURIComponent(safeId)}/turns`, {
      method: 'POST',
      body: payload,
    });
    const turnId = String(raw?.turnId || raw?.turn?.turnId || raw?.message?.turnId || '');
    return { turnId, raw };
  }

  async function stopTurn(sessionId, { reason = '', turnId = '' } = {}) {
    const safeId = assertSafeSessionId(sessionId);
    const body = {};
    const cleanReason = String(reason || '').trim().slice(0, 64);
    const cleanTurnId = String(turnId || '').trim();
    if ((cleanReason === 'voice_barge_in' || cleanReason === 'continuation_merge') && !/^[a-zA-Z0-9._-]{1,64}$/.test(cleanTurnId)) {
      throw new Error('Voice stop requires a valid turnId.');
    }
    if (cleanReason) body.reason = cleanReason;
    if (cleanTurnId) body.turnId = cleanTurnId.slice(0, 128);
    return requestJson(`/api/sessions/${encodeURIComponent(safeId)}/stop`, {
      method: 'POST',
      body,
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

  const pubSub = createHubPubSubClient({
    base,
    hostToken,
    WebSocketImpl,
    persistentPubSub,
    nowImpl,
    requestJson,
    assertSafeSessionId,
  });

  async function analyzeVision({
    imageBuffer,
    mimeType = 'image/jpeg',
    prompt = '',
    responseFormat = 'json',
    featureTag = 'stackchan',
    maxTokens = 256,
    timeoutMs: visionTimeoutMs = 15_000,
    signal = null,
  } = {}) {
    if (!configured) {
      return { ok: false, status: 0, code: 'HUB_NOT_CONFIGURED', error: 'Hub client hubUrl is not configured.' };
    }
    const buf = Buffer.isBuffer(imageBuffer)
      ? imageBuffer
      : (imageBuffer instanceof Uint8Array
        ? Buffer.from(imageBuffer.buffer, imageBuffer.byteOffset, imageBuffer.byteLength)
        : null);
    if (!buf || buf.length === 0) {
      return { ok: false, status: 0, code: 'INVALID_IMAGE', error: 'imageBuffer must be a non-empty Buffer or Uint8Array.' };
    }
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      return { ok: false, status: 0, code: 'INVALID_PROMPT', error: 'prompt must not be empty.' };
    }
    if (signal?.aborted) {
      return { ok: false, status: 0, code: 'VISION_ABORTED', error: 'Vision analyze request aborted.' };
    }

    const effectiveTimeoutMs = Math.max(100, Number(visionTimeoutMs) || 15_000);
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort(signal.reason || new Error('Aborted'));
    if (signal) {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(Object.assign(new Error(`Vision analyze timed out after ${effectiveTimeoutMs}ms`), { name: 'AbortError' }));
    }, effectiveTimeoutMs);

    const readBodyWithAbort = (res) => {
      if (typeof res?.text !== 'function') return Promise.resolve('');
      if (controller.signal.aborted) {
        return Promise.reject(controller.signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      }
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(controller.signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        controller.signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve()
          .then(() => res.text())
          .then(
            (text) => { controller.signal.removeEventListener('abort', onAbort); resolve(String(text || '')); },
            (err) => { controller.signal.removeEventListener('abort', onAbort); reject(err); },
          );
      });
    };

    try {
      const res = await fetchImpl(`${base}/api/capabilities/vision/analyze`, {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
        body: JSON.stringify({
          imageBase64: buf.toString('base64'),
          mimeType: String(mimeType || 'image/jpeg'),
          prompt: cleanPrompt,
          responseFormat: String(responseFormat || 'json'),
          featureTag: String(featureTag || 'stackchan'),
          maxTokens: Number.isFinite(Number(maxTokens)) ? Number(maxTokens) : 256,
        }),
        signal: controller.signal,
      });

      const rawText = res.ok
        ? await readBodyWithAbort(res)
        : await readBodyWithAbort(res).catch(() => '');
      controller.signal.throwIfAborted();
      let data = null;
      if (rawText) {
        try {
          const parsed = JSON.parse(rawText);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
        } catch {
          data = null;
        }
      }

      if (res.ok) {
        if (!data || data.ok !== true) {
          const snippet = rawText.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
          return {
            ok: false,
            status: res.status,
            code: String(data?.code || 'VISION_INVALID_RESPONSE'),
            error: String(data?.error || data?.message || snippet || 'Vision response was not valid JSON with ok: true.'),
          };
        }
        const latencyNum = Number(data.latencyMs || 0);
        return {
          ok: true,
          text: String(data.text || ''),
          parsedJson: data.parsedJson ?? null,
          provider: String(data.provider || ''),
          model: String(data.model || ''),
          latencyMs: Number.isFinite(latencyNum) ? latencyNum : 0,
        };
      }

      const snippet = rawText.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
      return {
        ok: false,
        status: res.status,
        code: String(data?.code || ''),
        error: String(data?.error || data?.message || snippet || `HTTP ${res.status}`),
      };
    } catch (err) {
      const errMsg = String(err?.message || err || 'Network error').replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200);
      const code = signal?.aborted
        ? 'VISION_ABORTED'
        : ((timedOut || err?.name === 'AbortError' || controller.signal.aborted) ? 'VISION_TIMEOUT' : 'VISION_NETWORK_ERROR');
      return {
        ok: false,
        status: 0,
        code,
        error: errMsg || 'Network error',
      };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    }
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

  async function rolloverSession(sessionId, { reason = 'voice_new_phase', signal } = {}) {
    const safeId = assertSafeSessionId(sessionId);
    const raw = await requestJson(`/api/sessions/${encodeURIComponent(safeId)}/rollover`, {
      method: 'POST',
      body: { reason: String(reason || '').trim().slice(0, 120) },
      ...(signal ? { signal } : {}),
    });
    const nextId = String(raw?.sessionId || raw?.session?.sessionId || '').trim();
    if (!nextId) throw new Error('Hub /rollover did not return a sessionId.');
    return { sessionId: nextId, raw };
  }

  return {
    configured,
    createSession,
    rolloverSession,
    uploadAttachment,
    sendTurn,
    stopTurn,
    listMessages,
    waitForTurnReply,
    analyzeVision,
    subscribeTurnDeltas: pubSub.subscribeTurnDeltas,
    prewarmPubSub: pubSub.prewarmPubSub,
    close: pubSub.close,
  };
}
