import { randomUUID } from 'node:crypto';
import { createStreamingAsrUplink } from './streamingAsrUplink.mjs';
import { isPartialFlicker } from './asrTelemetry.mjs';
import {
  DEFAULT_VOLCENGINE_REALTIME_URL,
  DEFAULT_VOLCENGINE_REALTIME_MODEL,
  VOLCENGINE_REALTIME_MODELS,
  resolveVolcengineRealtimeModel,
  supportsVolcengineNoiseSuppression,
  parseTrustedVolcengineRealtimeUrl,
} from './volcengineEndpoints.mjs';

export {
  DEFAULT_VOLCENGINE_REALTIME_URL,
  DEFAULT_VOLCENGINE_REALTIME_MODEL,
  VOLCENGINE_REALTIME_MODELS,
  resolveVolcengineRealtimeModel,
  supportsVolcengineNoiseSuppression,
  parseTrustedVolcengineRealtimeUrl,
};
const ALLOWED_DELAYS = new Set(['low', 'medium', 'high']);
const ALLOWED_MODES = new Set(['transcribe', 'smart']);
const NOISE_OFF_VALUES = new Set(['0', 'false', 'off', 'no']);
const NOISE_ON_VALUES = new Set(['1', 'true', 'on', 'yes']);
const NOISE_OMIT_VALUES = new Set(['omit', 'none']);

export function isVolcengineNoiseSuppressionError(error) {
  if (typeof error === 'string') return /noise_suppression/i.test(error);
  if (!error || typeof error !== 'object') return false;
  return /noise_suppression/i.test(String(error.param || ''))
    || /noise_suppression/i.test(String(error.message || ''));
}

export function resolveEffectiveNoiseSuppression(config = {}) {
  if (config.noiseSuppressionExplicit === true) {
    return config.noiseSuppression === 0 || config.noiseSuppression === 1
      ? config.noiseSuppression
      : null;
  }
  if (config.noiseSuppression === 0) return 0;
  if (config.noiseSuppression === 1) {
    return supportsVolcengineNoiseSuppression(config.model) ? 1 : null;
  }
  if (config.noiseSuppression === null && config.noiseSuppressionExplicit === undefined) {
    return null;
  }
  return supportsVolcengineNoiseSuppression(config.model) ? 1 : null;
}

function parseWsEndpoint(raw, fallback = DEFAULT_VOLCENGINE_REALTIME_URL, { allowLoopbackWs = false } = {}) {
  return parseTrustedVolcengineRealtimeUrl(raw, { fallback, allowLoopbackWs });
}

function parseKeywords(raw) {
  if (Array.isArray(raw)) {
    return raw.map((k) => String(k || '').trim()).filter(Boolean).slice(0, 200);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split(/[,，\n]/).map((k) => k.trim()).filter(Boolean).slice(0, 200);
  }
  return [];
}

export function normalizeVolcengineRealtimeConfig(opts = {}) {
  const apiKey = String(opts.apiKey || '').trim();
  const allowLoopbackWs = opts.allowLoopbackWs === true;
  const endpoint = parseWsEndpoint(opts.endpoint, DEFAULT_VOLCENGINE_REALTIME_URL, { allowLoopbackWs });
  const model = resolveVolcengineRealtimeModel(opts.model);
  const rawDelay = String(opts.delay || 'low').trim().toLowerCase();
  const delay = ALLOWED_DELAYS.has(rawDelay) ? rawDelay : 'low';
  const rawMode = String(opts.mode || 'transcribe').trim().toLowerCase();
  const mode = ALLOWED_MODES.has(rawMode) ? rawMode : 'transcribe';
  const scenario = String(opts.scenario || 'voice_assistant').trim() || 'voice_assistant';
  let noiseSuppression = supportsVolcengineNoiseSuppression(model) ? 1 : null;
  let noiseSuppressionExplicit = false;
  const rawNs = opts.noiseSuppression;
  if (rawNs === 0 || rawNs === false || (typeof rawNs === 'string' && NOISE_OFF_VALUES.has(rawNs.trim().toLowerCase()))) {
    noiseSuppression = 0;
    noiseSuppressionExplicit = true;
  } else if (typeof rawNs === 'string' && NOISE_OMIT_VALUES.has(rawNs.trim().toLowerCase())) {
    noiseSuppression = null;
    noiseSuppressionExplicit = true;
  } else if (opts.noiseSuppressionExplicit === true && (rawNs === null || rawNs === undefined)) {
    noiseSuppression = null;
    noiseSuppressionExplicit = true;
  } else if (opts.noiseSuppressionExplicit === false && (rawNs === 1 || rawNs === null || rawNs === undefined)) {
    noiseSuppression = supportsVolcengineNoiseSuppression(model) ? 1 : null;
    noiseSuppressionExplicit = false;
  } else if (rawNs === 1 || rawNs === true || (typeof rawNs === 'string' && NOISE_ON_VALUES.has(rawNs.trim().toLowerCase()))) {
    noiseSuppression = 1;
    noiseSuppressionExplicit = true;
  }
  const keywords = parseKeywords(opts.keywords);
  return {
    apiKey,
    endpoint,
    allowLoopbackWs,
    model,
    delay,
    mode,
    scenario,
    noiseSuppression,
    noiseSuppressionExplicit,
    keywords,
    enableItn: opts.enableItn !== false,
    enablePunc: opts.enablePunc !== false,
    enableDdc: opts.enableDdc !== false,
  };
}

/**
 * Build the Volcengine v3 Realtime `session.create` JSON payload.
 * Note: `extension.request.mode` is only valid for `seed-asr-realtime-2.5-*` and MUST be omitted for `2.0`.
 */
export function buildVolcengineSessionCreateEvent({
  eventId = randomUUID(),
  sampleRate = 16000,
  config = normalizeVolcengineRealtimeConfig(),
} = {}) {
  const supportsMode = /2\.5/i.test(config.model);
  const effectiveNoiseSuppression = resolveEffectiveNoiseSuppression(config);
  const transcription = {
    model: config.model,
    delay: config.delay,
    ...(config.keywords.length > 0 ? { keywords: config.keywords } : {}),
  };
  const requestExt = {
    ...(supportsMode ? { mode: config.mode } : {}),
    recognition_scenario: config.scenario,
    ...(effectiveNoiseSuppression === 0 || effectiveNoiseSuppression === 1 ? { noise_suppression: effectiveNoiseSuppression } : {}),
    enable_itn: config.enableItn,
    enable_punc: config.enablePunc,
    enable_ddc: config.enableDdc,
  };
  return {
    type: 'session.create',
    event_id: eventId,
    session: {
      type: 'transcription',
      audio: {
        input: {
          format: { type: 'pcm', rate: Math.max(8000, Math.min(48000, Math.floor(Number(sampleRate) || 16000))) },
          transcription,
          turn_detection: null,
        },
      },
    },
    extension: {
      request: requestExt,
    },
  };
}

function decodeWsText(evt) {
  const raw = evt && typeof evt === 'object' && 'data' in evt ? evt.data : evt;
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw) || raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  return String(raw ?? '');
}

function bindWsEvents(ws, handlers) {
  const attach = typeof ws.addEventListener === 'function' ? 'addEventListener' : typeof ws.on === 'function' ? 'on' : '';
  for (const [event, fn] of Object.entries(handlers)) {
    if (attach) ws[attach](event, fn);
    else ws[`on${event}`] = fn;
  }
}

function toPositiveInt(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

function extractHttpStatusFromText(text) {
  const m = String(text || '').match(/(?:unexpected server response:\s*|http\s*|status\s*|\()([45]\d{2})\b/i);
  return m ? Number(m[1]) : null;
}

/**
 * Start a Volcengine Doubao Realtime ASR (`seed-asr-realtime-2.5-261225`) streaming session.
 */
export function startVolcengineRealtimeSession({
  device,
  config,
  resolveAuth = null,
  onAuthFailure = null,
  isNoiseSuppressionDisabled = null,
  onNoiseSuppressionUnsupported = null,
  audioCodec = null,
  preprocessPcm16 = null,
  createChunkPreprocessState = null,
  createStreamingDenoiseSession = null,
  capture = null,
  WebSocketImpl = globalThis.WebSocket,
  batchFrames = 4,
  finishTimeoutMs = 2500,
  onPartial = null,
  logger = console,
  nowImpl = Date.now,
} = {}) {
  const cfg = normalizeVolcengineRealtimeConfig(config);
  const effectiveBatchFrames = Math.max(1, Math.floor(Number(batchFrames) || 4));
  const defaultFinishTimeoutMs = Math.max(50, Math.floor(Number(finishTimeoutMs) || 2500));
  const sampleRate = Math.max(8000, Math.min(48000, Math.floor(Number(device?.audioSampleRate) || 16000)));
  const wsOpenState = typeof WebSocketImpl.OPEN === 'number' ? WebSocketImpl.OPEN : 1;
  const sessionReqId = randomUUID();
  const startedAt = nowImpl();

  let ws = null;
  let sessionReady = false;
  let aborted = false;
  let closed = false;
  let sessionClosed = false;
  let closeSent = false;
  let failedReason = '';
  let errorCode = '';
  let errorStatus = null;
  let errorUpstreamStatus = null;
  let errorHint = '';
  let errorMessage = '';
  let lastPartial = '';
  let partialsCount = 0;
  let partialFlickerCount = 0;
  let audioBytes = 0;
  let serverAudioDurationMs = null;
  let connectMs = null;
  let firstAudioSentAt = null;
  let firstPartialAt = null;
  let finishCalledAt = null;
  let finalReceivedAt = null;
  let resolvedModel = cfg.model;
  let effectiveNoiseSuppression = resolveEffectiveNoiseSuppression(cfg);
  let noiseSuppressionRetried = false;
  let finishWaiter = null;
  let decodeChain = Promise.resolve();
  const supersededSockets = new WeakSet();
  const pendingRawChunks = [];
  const outboundEvents = [];
  const completedParts = [];
  const smartEditedParts = [];
  const uplink = createStreamingAsrUplink({ device, audioCodec, preprocessPcm16, createChunkPreprocessState, createStreamingDenoiseSession, capture, logger });

  const resolveWaiter = () => {
    if (!finishWaiter) return;
    const w = finishWaiter;
    finishWaiter = null;
    clearTimeout(w.timer);
    w.resolve();
  };
  const closeWsSafely = () => {
    uplink.release();
    closed = true;
    sessionReady = false;
    try { ws?.close?.(); } catch { /* ignore */ }
  };
  const recordErrorMeta = (detail, meta = {}) => {
    const cleanDetail = String(detail || '').trim();
    if (cleanDetail && (!errorMessage || errorMessage === 'ws_error' || errorMessage === 'ws_closed')) {
      errorMessage = cleanDetail;
    }
    const cleanCode = String(meta.code || meta.errorCode || '').trim();
    if (cleanCode && !errorCode) errorCode = cleanCode;
    const st = toPositiveInt(meta.status);
    if (st !== null && errorStatus === null) errorStatus = st;
    const up = toPositiveInt(meta.upstreamStatus);
    if (up !== null && errorUpstreamStatus === null) errorUpstreamStatus = up;
    const cleanHint = String(meta.hint || '').trim();
    if (cleanHint && !errorHint) errorHint = cleanHint;
  };
  const failSession = (reason, codeOrMeta = '') => {
    const meta = typeof codeOrMeta === 'object' && codeOrMeta !== null
      ? codeOrMeta
      : { code: String(codeOrMeta || '') };
    const cleanReason = String(reason || 'volcengine_asr_error').trim();
    recordErrorMeta(cleanReason, meta);
    if (!failedReason || failedReason === 'ws_error' || failedReason === 'ws_closed') {
      failedReason = errorMessage || cleanReason || 'volcengine_asr_error';
    }
    closeWsSafely();
    resolveWaiter();
  };
  const sendJsonEvent = (payload) => {
    if (aborted || closed || failedReason) return;
    const text = JSON.stringify(payload);
    if (sessionReady && ws && ws.readyState === wsOpenState) {
      try {
        if (payload.type === 'input_audio_buffer.append' && firstAudioSentAt === null) {
          firstAudioSentAt = nowImpl();
        }
        ws.send(text);
      } catch (err) {
        failSession(err?.message || 'ws_send_failed');
      }
      return;
    }
    outboundEvents.push(payload);
  };
  const drainOutbound = () => {
    while (sessionReady && !aborted && !closed && !failedReason && outboundEvents.length > 0) {
      const next = outboundEvents.shift();
      try {
        if (next.type === 'input_audio_buffer.append' && firstAudioSentAt === null) {
          firstAudioSentAt = nowImpl();
        }
        ws.send(JSON.stringify(next));
      } catch (err) {
        failSession(err?.message || 'ws_send_failed');
        break;
      }
    }
  };

  const sendPcm = (pcm) => {
    if (aborted || closed || failedReason || !pcm?.length) return;
    audioBytes += pcm.length;
    sendJsonEvent({
      type: 'input_audio_buffer.append',
      event_id: randomUUID(),
      audio: pcm.toString('base64'),
    });
  };

  const enqueueDecodeBatch = (batch) => {
    decodeChain = decodeChain
      .then(async () => {
        if (aborted || closed || failedReason || batch.length === 0) return;
        sendPcm(await uplink.decode(batch));
      })
      .catch((err) => {
        logger?.warn?.(`[stackchan-gateway] volcengine streaming ASR decode failed: ${err?.message || err}`);
        failSession(`decode_failed: ${err?.message || err}`);
      });
  };

  const openSocket = ({ apiKey, endpoint, omitNoiseSuppression = false }) => {
    if (aborted || closed) return;
    let currentWs;
    try {
      currentWs = new WebSocketImpl(endpoint, { headers: { 'X-Api-Key': apiKey } });
    } catch (err) {
      logger?.warn?.(`[stackchan-gateway] volcengine ASR connect failed: ${err?.message || err}`);
      failSession(err?.message || 'connect_failed', { code: err?.code });
      return;
    }
    ws = currentWs;
    bindWsEvents(currentWs, {
      open: () => {
        if (ws !== currentWs) return;
        if (aborted || closed) { closeWsSafely(); return; }
        try {
          const skipNs = omitNoiseSuppression || Boolean(isNoiseSuppressionDisabled?.(resolvedModel));
          const sessionConfig = skipNs
            ? { ...cfg, model: resolvedModel, noiseSuppression: null, noiseSuppressionExplicit: true }
            : { ...cfg, model: resolvedModel };
          effectiveNoiseSuppression = resolveEffectiveNoiseSuppression(sessionConfig);
          const createEvt = buildVolcengineSessionCreateEvent({
            eventId: omitNoiseSuppression ? `create_${sessionReqId}_ns_fallback` : `create_${sessionReqId}`,
            sampleRate,
            config: sessionConfig,
          });
          currentWs.send(JSON.stringify(createEvt));
        } catch (err) {
          failSession(err?.message || 'ws_handshake_failed');
        }
      },
      message: (evt) => {
        if (ws !== currentWs || aborted) return;
        let msg;
        try { msg = JSON.parse(decodeWsText(evt)); } catch { return; }
        if (!msg || typeof msg !== 'object') return;
        const type = String(msg.type || '');
        const dur = Number(msg.usage?.audio_duration_ms);
        if (Number.isFinite(dur) && dur >= 0) serverAudioDurationMs = Math.round(dur);

        if (type === 'session.created') {
          connectMs = Math.max(0, nowImpl() - startedAt);
          sessionReady = true;
          drainOutbound();
        } else if (type === 'conversation.item.input_audio_transcription.partial') {
          const partial = String(msg.partial_transcript ?? msg.transcript ?? '').trim();
          if (partial) {
            if (firstPartialAt === null) firstPartialAt = nowImpl();
            if (isPartialFlicker(lastPartial, partial)) partialFlickerCount += 1;
            lastPartial = partial;
            partialsCount += 1;
            const liveText = completedParts.length > 0 ? `${completedParts.join('')}${partial}` : partial;
            try { onPartial?.(liveText); } catch { /* ignore */ }
          }
        } else if (type === 'conversation.item.input_audio_transcription.completed') {
          const finalText = String(msg.transcript ?? '').trim();
          lastPartial = '';
          if (finalText) {
            completedParts.push(finalText);
            finalReceivedAt = nowImpl();
            if (!closeSent) {
              const liveText = completedParts.join('').trim();
              if (liveText) {
                try { onPartial?.(liveText); } catch { /* ignore */ }
              }
            }
          } else if (finalReceivedAt === null) {
            finalReceivedAt = nowImpl();
          }
        } else if (type === 'conversation.transcript_edit.completed') {
          const edited = String(msg.text ?? '').trim();
          if (edited) {
            smartEditedParts.push(edited);
            finalReceivedAt = nowImpl();
          }
        } else if (type === 'session.closed') {
          sessionClosed = true;
          if (finalReceivedAt === null) finalReceivedAt = nowImpl();
          resolveWaiter();
        } else if (type === 'session.failed') {
          const code = String(msg.error?.code || msg.error?.type || 'session_failed').trim();
          const detail = String(msg.error?.message || code).trim();
          if (
            !sessionReady
            && !noiseSuppressionRetried
            && effectiveNoiseSuppression !== null
            && isVolcengineNoiseSuppressionError(msg.error)
          ) {
            noiseSuppressionRetried = true;
            effectiveNoiseSuppression = null;
            errorCode = '';
            errorMessage = '';
            errorStatus = null;
            errorUpstreamStatus = null;
            errorHint = '';
            logger?.warn?.(
              `[stackchan-gateway] volcengine ASR rejected noise_suppression (${code}) for ${resolvedModel}; retrying without noise_suppression: ${detail}`,
            );
            try { onNoiseSuppressionUnsupported?.({ model: resolvedModel, code, message: detail }); } catch { /* ignore */ }
            supersededSockets.add(currentWs);
            ws = null;
            try { currentWs.close?.(); } catch { /* ignore */ }
            openSocket({ apiKey, endpoint, omitNoiseSuppression: true });
            return;
          }
          const upStatus = toPositiveInt(msg.error?.status ?? msg.status)
            ?? ((code === '401' || code === '403') ? Number(code) : extractHttpStatusFromText(detail));
          logger?.warn?.(`[stackchan-gateway] volcengine ASR session.failed (${code}): ${detail}`);
          if (upStatus === 401 || upStatus === 403 || code === '45000030') {
            onAuthFailure?.({ code, upstreamStatus: upStatus, message: detail });
          }
          failSession(detail, { code, upstreamStatus: upStatus });
        } else if (type === 'error') {
          const code = String(msg.error?.code || msg.error?.type || 'volcengine_error').trim();
          const detail = String(msg.error?.message || code).trim();
          const upStatus = toPositiveInt(msg.error?.status ?? msg.status)
            ?? ((code === '401' || code === '403') ? Number(code) : extractHttpStatusFromText(detail));
          recordErrorMeta(detail, { code, upstreamStatus: upStatus });
          if (upStatus === 401 || upStatus === 403 || code === '45000030') {
            onAuthFailure?.({ code, upstreamStatus: upStatus, message: detail });
          }
          logger?.warn?.(`[stackchan-gateway] volcengine ASR error (${code}): ${detail}`);
        }
      },
      error: (err) => {
        if (supersededSockets.has(currentWs) || ws !== currentWs) return;
        const rawErr = err?.error && typeof err.error === 'object' ? err.error : err;
        const rawMsg = String(rawErr?.message || err?.message || '').trim();
        const errCode = String(rawErr?.code || err?.code || '').trim();
        const upStatus = toPositiveInt(rawErr?.statusCode ?? rawErr?.status ?? err?.statusCode ?? err?.status)
          ?? extractHttpStatusFromText(rawMsg);
        const detail = rawMsg || (errCode ? `ws_error (${errCode})` : 'ws_error');
        logger?.warn?.(`[stackchan-gateway] volcengine ASR WS error: ${detail}`);
        if (upStatus === 401 || upStatus === 403) {
          onAuthFailure?.({ code: errCode, upstreamStatus: upStatus, message: detail });
        }
        failSession(errorMessage || detail, { code: errorCode || errCode, upstreamStatus: errorUpstreamStatus ?? upStatus });
      },
      close: (evtOrCode, maybeReason) => {
        if (supersededSockets.has(currentWs) || ws !== currentWs) return;
        uplink.release();
        closed = true;
        sessionReady = false;
        const closeCode = typeof evtOrCode === 'number'
          ? evtOrCode
          : toPositiveInt(evtOrCode?.code);
        const rawReason = typeof evtOrCode === 'number'
          ? (Buffer.isBuffer(maybeReason) ? maybeReason.toString('utf8') : String(maybeReason || ''))
          : String(evtOrCode?.reason || '');
        const closeReason = rawReason.trim();
        const hasRichClose = Boolean(closeReason || (closeCode && closeCode !== 1000 && closeCode !== 1005));
        if (!sessionClosed && !aborted && (!failedReason || (failedReason === 'ws_error' && hasRichClose))) {
          let detail = (errorMessage && errorMessage !== 'ws_error') ? errorMessage : '';
          if (!detail) {
            if (closeCode && closeCode !== 1000 && closeCode !== 1005) {
              detail = closeReason ? `ws_closed (${closeCode}: ${closeReason})` : `ws_closed (${closeCode})`;
            } else if (closeReason) {
              detail = `ws_closed (${closeReason})`;
            } else {
              detail = 'ws_closed';
            }
          }
          const inferredStatus = extractHttpStatusFromText(closeReason);
          const code = errorCode || (closeCode && closeCode !== 1000 && closeCode !== 1005 ? `ws_${closeCode}` : '');
          recordErrorMeta(detail, { code, upstreamStatus: inferredStatus });
          failedReason = errorMessage || detail;
          if (closeCode === 1008 || closeCode === 4401 || closeCode === 4403 || inferredStatus === 401 || inferredStatus === 403) {
            onAuthFailure?.({ code, upstreamStatus: inferredStatus || closeCode, message: failedReason });
          }
        }
        resolveWaiter();
      },
    });
  };

  const connect = async () => {
    try {
      const auth = typeof resolveAuth === 'function' ? await resolveAuth() : null;
      if (aborted || closed) return;
      const apiKey = String(auth?.apiKey || auth?.token || cfg.apiKey || '').trim();
      const rawEndpoint = auth?.endpoint !== undefined && auth?.endpoint !== null && String(auth.endpoint).trim()
        ? auth.endpoint
        : cfg.endpoint;
      const endpoint = parseWsEndpoint(rawEndpoint, '', { allowLoopbackWs: cfg.allowLoopbackWs });
      resolvedModel = resolveVolcengineRealtimeModel(auth?.model || cfg.model);
      if (!apiKey) {
        failSession('missing_api_key');
        return;
      }
      if (!endpoint) {
        failSession('untrusted_volcengine_endpoint', { code: 'UNTRUSTED_ENDPOINT' });
        return;
      }
      openSocket({ apiKey, endpoint });
    } catch (err) {
      logger?.warn?.(`[stackchan-gateway] volcengine ASR connect failed: ${err?.message || err}`);
      const st = toPositiveInt(err?.status);
      const up = toPositiveInt(err?.upstreamStatus);
      if (st === 401 || st === 403 || up === 401 || up === 403) {
        onAuthFailure?.(err);
      }
      failSession(err?.message || 'connect_failed', {
        code: err?.code,
        status: st,
        upstreamStatus: up,
        hint: err?.hint,
      });
    }
  };

  void connect();

  const pushChunk = (rawChunk) => {
    if (aborted || failedReason || closeSent || !rawChunk) return;
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    if (buf.length === 0) return;
    pendingRawChunks.push(buf);
    if (pendingRawChunks.length >= effectiveBatchFrames) {
      enqueueDecodeBatch(pendingRawChunks.splice(0, pendingRawChunks.length));
    }
  };

  const flush = () => {
    if (pendingRawChunks.length > 0 && !aborted && !failedReason) {
      enqueueDecodeBatch(pendingRawChunks.splice(0, pendingRawChunks.length));
    }
    return decodeChain;
  };

  const buildMetrics = ({ ok, text, reason = '' }) => {
    const endAt = finalReceivedAt ?? nowImpl();
    const ttftMs = firstPartialAt !== null && firstAudioSentAt !== null
      ? Math.max(0, firstPartialAt - firstAudioSentAt)
      : (firstPartialAt !== null ? Math.max(0, firstPartialAt - startedAt) : null);
    const e2fMs = finishCalledAt !== null ? Math.max(0, endAt - finishCalledAt) : null;
    return {
      provider: 'volcengine-ws',
      model: resolvedModel,
      delayProfile: cfg.delay,
      mode: /2\.5/i.test(resolvedModel) ? cfg.mode : 'transcribe',
      ...(effectiveNoiseSuppression === 0 || effectiveNoiseSuppression === 1 ? { noiseSuppression: effectiveNoiseSuppression } : {}),
      usedStreaming: true,
      fallbackUsed: false,
      ok,
      ...(reason ? { reason } : {}),
      ...(errorCode ? { errorCode } : {}),
      connectMs,
      ttftMs,
      e2fMs,
      totalMs: Math.max(0, endAt - startedAt),
      audioBytes,
      ...uplink.getMetrics(),
      audioDurationMs: serverAudioDurationMs,
      partialsCount,
      partialFlickerCount,
      textChars: text.length,
    };
  };

  const finish = async ({ timeoutMs = defaultFinishTimeoutMs, signal = null } = {}) => {
    finishCalledAt = nowImpl();
    if (signal?.aborted) abort();
    if (aborted) {
      return {
        ok: false, text: '', provider: 'volcengine-ws', model: resolvedModel,
        partialsCount, usedStreaming: true, reason: 'aborted',
        metrics: buildMetrics({ ok: false, text: '', reason: 'aborted' }),
      };
    }
    const onAbort = () => abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      await flush();
      if (!aborted && !closed && !failedReason && !closeSent) {
        closeSent = true;
        sendPcm(uplink.finish());
        sendJsonEvent({ type: 'session.close', event_id: `close_${sessionReqId}` });
      }
      if (!sessionClosed && !aborted && !closed && !failedReason) {
        const waitMs = Math.max(10, Math.floor(Number(timeoutMs) || defaultFinishTimeoutMs));
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            finishWaiter = null;
            if (!sessionClosed && !failedReason) failedReason = 'timeout';
            resolve();
          }, waitMs);
          finishWaiter = { resolve, timer };
        });
      }
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
    }
    closeWsSafely();
    if (aborted) {
      return {
        ok: false, text: '', provider: 'volcengine-ws', model: resolvedModel,
        partialsCount, usedStreaming: true, reason: 'aborted',
        metrics: buildMetrics({ ok: false, text: '', reason: 'aborted' }),
      };
    }
    const useSmart = /2\.5/i.test(resolvedModel) && cfg.mode === 'smart' && smartEditedParts.length > 0;
    const text = (useSmart ? smartEditedParts : completedParts).join('').trim();
    if (text) {
      return {
        ok: true,
        text,
        provider: 'volcengine-ws',
        model: resolvedModel,
        partialsCount,
        usedStreaming: true,
        metrics: buildMetrics({ ok: true, text }),
      };
    }
    const hasError = Boolean(failedReason || errorMessage || errorCode || errorStatus !== null || errorUpstreamStatus !== null);
    if (!hasError && !lastPartial) {
      return {
        ok: false,
        text: '',
        provider: 'volcengine-ws',
        model: resolvedModel,
        partialsCount,
        usedStreaming: true,
        reason: 'empty',
        metrics: buildMetrics({ ok: false, text: '', reason: 'empty' }),
      };
    }
    const reason = failedReason || errorMessage || (lastPartial ? 'no_final_phrase' : 'empty');
    const errorDetail = (errorMessage && errorMessage !== 'ws_error')
      ? errorMessage
      : (failedReason || errorMessage || reason);
    return {
      ok: false,
      text: '',
      provider: hasError ? 'volcengine' : 'volcengine-ws',
      model: resolvedModel,
      partialsCount,
      usedStreaming: true,
      reason,
      ...(!hasError && reason === 'no_final_phrase' && lastPartial ? { lastPartial } : {}),
      ...(hasError ? {
        error: errorDetail,
        ...(errorCode ? { errorCode, code: errorCode } : {}),
        ...(errorStatus !== null ? { status: errorStatus } : {}),
        ...(errorUpstreamStatus !== null ? { upstreamStatus: errorUpstreamStatus } : {}),
        ...(errorHint ? { hint: errorHint } : {}),
      } : {}),
      metrics: buildMetrics({ ok: false, text: '', reason }),
    };
  };

  const abort = () => {
    if (aborted) return;
    aborted = true;
    failedReason = failedReason || 'aborted';
    pendingRawChunks.length = 0;
    outboundEvents.length = 0;
    closeWsSafely();
    resolveWaiter();
  };

  return { requestId: sessionReqId, connectionId: sessionReqId, backend: 'volcengine', pushChunk, flush, finish, abort };
}
