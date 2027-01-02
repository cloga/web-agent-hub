import { createHubPubSubClient } from './hubPubSub.mjs';
import { screenAttachmentPath } from './screenImage.mjs';

export const DEFAULT_TURN_TIMEOUT_MS = 120_000;
export const DEFAULT_TURN_MAX_TIMEOUT_MS = 240_000;
export const DEFAULT_TURN_LEASE_EXTEND_MS = 60_000;
export const DEFAULT_VOICE_BG_HANDOFF_MS = 25_000;

export function resolveVoiceBgHandoffMs(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === '0' || value === 'false') return 0;
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0
    ? Math.max(5000, Math.min(600_000, Math.round(ms)))
    : DEFAULT_VOICE_BG_HANDOFF_MS;
}

export function resolveTurnLeaseConfig({
  turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
  turnMaxTimeoutMs = DEFAULT_TURN_MAX_TIMEOUT_MS,
  turnLeaseExtendMs = DEFAULT_TURN_LEASE_EXTEND_MS,
} = {}) {
  const parseDuration = (raw, fallback, min, max) => {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  const baseTimeoutMs = parseDuration(turnTimeoutMs, DEFAULT_TURN_TIMEOUT_MS, 10, 600_000);
  const rawMax = turnMaxTimeoutMs === undefined || turnMaxTimeoutMs === null || turnMaxTimeoutMs === ''
    ? Math.max(DEFAULT_TURN_MAX_TIMEOUT_MS, baseTimeoutMs)
    : parseDuration(turnMaxTimeoutMs, Math.max(DEFAULT_TURN_MAX_TIMEOUT_MS, baseTimeoutMs), 10, 600_000);
  const maxTimeoutMs = Math.max(baseTimeoutMs, rawMax);
  const leaseExtendMs = parseDuration(turnLeaseExtendMs, DEFAULT_TURN_LEASE_EXTEND_MS, 10, maxTimeoutMs);
  return { baseTimeoutMs, maxTimeoutMs, leaseExtendMs };
}

export function createTurnActivityLease({
  baseTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
  maxTimeoutMs = DEFAULT_TURN_MAX_TIMEOUT_MS,
  leaseExtendMs = DEFAULT_TURN_LEASE_EXTEND_MS,
  nowImpl = Date.now,
} = {}) {
  const cfg = resolveTurnLeaseConfig({
    turnTimeoutMs: baseTimeoutMs,
    turnMaxTimeoutMs: maxTimeoutMs,
    turnLeaseExtendMs: leaseExtendMs,
  });
  const startedAt = nowImpl();
  const hardDeadline = startedAt + cfg.maxTimeoutMs;
  let leaseDeadline = Math.min(hardDeadline, startedAt + cfg.baseTimeoutMs);
  let extensions = 0;
  let lastActivityAt = startedAt;
  let lastActivityKind = 'start';

  const touch = (kind = 'progress') => {
    const now = nowImpl();
    const prevDeadline = leaseDeadline;
    const candidate = Math.min(hardDeadline, now + cfg.leaseExtendMs);
    const extended = candidate > leaseDeadline;
    if (extended) {
      leaseDeadline = candidate;
      extensions += 1;
    }
    lastActivityAt = now;
    lastActivityKind = String(kind || 'progress').slice(0, 40);
    return { extended, leaseDeadline, prevDeadline, hardDeadline, extensions };
  };

  const remainingMs = (now = nowImpl()) => Math.max(0, Math.min(leaseDeadline, hardDeadline) - now);
  const isExpired = (now = nowImpl()) => remainingMs(now) <= 0;
  const getTimeoutReason = (now = nowImpl()) => (now >= hardDeadline ? 'hard_cap' : 'inactivity_lease');
  const getSnapshot = (now = nowImpl()) => ({
    elapsedMs: Math.max(0, now - startedAt),
    extensions,
    lastActivityAt,
    lastActivityKind,
    remainingMs: remainingMs(now),
    leaseDeadline,
    hardDeadline,
    ...cfg,
  });

  return { touch, remainingMs, isExpired, getTimeoutReason, getSnapshot };
}

function getStreamingProgressSignature(messages, turnId) {
  if (!Array.isArray(messages) || !turnId) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    const msgTurnId = msg.turnId || msg.meta?.turnId || '';
    if (msgTurnId !== turnId) continue;
    const status = String(msg.status || '').toLowerCase();
    if (status === 'streaming' || status === 'pending' || status === 'running' || msg.streaming === true) {
      const len = String(msg.content || '').length;
      const toolCount = Array.isArray(msg.toolEvents) ? msg.toolEvents.length : Number(msg.toolCallCount || 0);
      return `${status}:${len}:${toolCount}:${msg.updatedAt || ''}`;
    }
  }
  return '';
}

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
  deviceId = '',
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  timeoutMs = 15_000,
  pollIntervalMs = 250,
  turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
  turnMaxTimeoutMs = DEFAULT_TURN_MAX_TIMEOUT_MS,
  turnLeaseExtendMs = DEFAULT_TURN_LEASE_EXTEND_MS,
  persistentPubSub = false,
  nowImpl = Date.now,
} = {}) {
  const base = String(hubUrl || '').trim().replace(/\/+$/, '');
  const configured = Boolean(base);
  const defaultLeaseConfig = resolveTurnLeaseConfig({ turnTimeoutMs, turnMaxTimeoutMs, turnLeaseExtendMs });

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

  async function uploadAttachment(sessionId, { buffer, filename = 'frame.jpg', mime = 'image/jpeg', sessionScoped = false } = {}) {
    const safeId = assertSafeSessionId(sessionId);
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
    if (buf.length === 0) {
      throw new Error('Attachment buffer must not be empty.');
    }
    const resource = sessionScoped ? 'tv-attachments' : 'attachments';
    const data = await requestJson(`/api/sessions/${encodeURIComponent(safeId)}/${resource}`, {
      method: 'POST',
      body: {
        filename,
        mime,
        dataBase64: buf.toString('base64'),
      },
    });
    if (sessionScoped && !data?.attachmentId?.startsWith('tv_')) {
      throw new Error('Hub did not confirm a session-scoped TV attachment.');
    }
    return {
      filename,
      mime,
      size: buf.length,
      ...data,
    };
  }

  async function sendTurn(sessionId, { prompt, attachments = [], model = '', reasoningEffort = '', contextTier = '', executionMode = '', disableSkills = false, voiceprintAttestation, rawUserUtterance, adaptiveEscalation } = {}) {
    const safeId = assertSafeSessionId(sessionId);
    const payload = { prompt: String(prompt || '') };
    if (Array.isArray(attachments) && attachments.length > 0) {
      payload.attachments = attachments;
    }
    if (typeof rawUserUtterance === 'string') payload.rawUserUtterance = rawUserUtterance;
    if (adaptiveEscalation?.voice) {
      // Send the effective binding even to older Hubs. A cue prediction is not a caller override.
      const { preview, ...binding } = adaptiveEscalation;
      payload.adaptiveEscalation = binding;
      if (preview && model === preview.model) model = binding.baseModel;
      if (preview && reasoningEffort === preview.reasoningEffort) reasoningEffort = binding.baseEffort;
    }
    if (model) payload.model = model;
    if (reasoningEffort) payload.reasoningEffort = reasoningEffort;
    if (contextTier) payload.contextTier = contextTier;
    if (executionMode) payload.executionMode = executionMode;
    if (disableSkills === true) payload.disableSkills = true;
    if (hostToken && deviceId && voiceprintAttestation) payload.voiceprintAttestation = { ...voiceprintAttestation, deviceId };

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
    // Hub and both relay adapters only scope these two wire reasons to a turn.
    // Keep the more specific cause in gateway diagnostics, not on the wire.
    const localReason = String(reason || '').trim().slice(0, 64);
    const cleanReason = ['thinking_barge_in', 'device_disconnected'].includes(localReason) ? 'voice_barge_in' : localReason;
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
    return { messages, rolloverRecommendation, chiefHandoffs: raw?.session?.chiefHandoffs };
  }

  async function listMessages(sessionId, { limit = 20, signal } = {}) {
    const { messages, chiefHandoffs } = await fetchMessagesSnapshot(sessionId, { limit, signal });
    if (!Array.isArray(chiefHandoffs)) return messages;
    return messages.map((msg) => msg?.meta?.chiefCallback === true && chiefHandoffs.some((receipt) =>
      receipt?.consumedAt && receipt.handoffTurnId === msg.meta.handoffTurnId)
      ? { ...msg, consumedInline: true } : msg);
  }

  function createTurnLease({
    timeoutMs: waitTimeout,
    maxTimeoutMs: waitMaxTimeout,
    leaseExtendMs: waitExtend,
  } = {}) {
    const hasCustomBase = waitTimeout !== undefined && waitTimeout !== null;
    const baseMs = hasCustomBase ? waitTimeout : defaultLeaseConfig.baseTimeoutMs;
    const maxMs = waitMaxTimeout !== undefined && waitMaxTimeout !== null
      ? waitMaxTimeout
      : (hasCustomBase ? baseMs : defaultLeaseConfig.maxTimeoutMs);
    const extendMs = waitExtend !== undefined && waitExtend !== null
      ? waitExtend
      : defaultLeaseConfig.leaseExtendMs;
    return createTurnActivityLease({
      baseTimeoutMs: baseMs,
      maxTimeoutMs: maxMs,
      leaseExtendMs: extendMs,
      nowImpl,
    });
  }

  async function waitForTurnReply(
    sessionId,
    turnId,
    {
      onPoll,
      timeoutMs: waitTimeout,
      maxTimeoutMs: waitMaxTimeout,
      leaseExtendMs: waitExtend,
      activityLease = null,
      pollIntervalMs: interval = pollIntervalMs,
      connectedPollIntervalMs = 2500,
      wakeSource = null,
      signal,
    } = {},
  ) {
    const lease = activityLease && typeof activityLease.remainingMs === 'function'
      ? activityLease
      : createTurnLease({ timeoutMs: waitTimeout, maxTimeoutMs: waitMaxTimeout, leaseExtendMs: waitExtend });
    let lastPollSig = '';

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

      const pollSig = getStreamingProgressSignature(snapshot.messages, turnId);
      if (pollSig && pollSig !== lastPollSig) {
        if (lastPollSig) lease.touch('poll_progress');
        lastPollSig = pollSig;
      }

      const remaining = lease.remainingMs();
      if (remaining <= 0) {
        const snap = lease.getSnapshot();
        return {
          status: 'timeout',
          content: '',
          message: null,
          timeoutReason: lease.getTimeoutReason(),
          leaseExtensions: snap.extensions,
          elapsedMs: snap.elapsedMs,
        };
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
    fetchScreenAttachment(path, sessionId, signal) {
      if (!base || typeof path !== 'string' || !screenAttachmentPath.test(path)) {
        throw new Error('IMAGE_ATTACHMENT_DENIED');
      }
      return fetchImpl(`${base}${path}`, {
        headers: buildHeaders({ Accept: 'image/*', 'X-Hub-Screen-Session': assertSafeSessionId(sessionId) }),
        redirect: 'error', signal,
      });
    },
    uploadAttachment,
    sendTurn,
    stopTurn,
    listMessages,
    createTurnLease,
    waitForTurnReply,
    analyzeVision,
    subscribeTurnDeltas: pubSub.subscribeTurnDeltas,
    prewarmPubSub: pubSub.prewarmPubSub,
    close: pubSub.close,
  };
}
