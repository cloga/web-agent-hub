import { randomUUID } from 'node:crypto';
import { prepareUplinkPcm16 } from './audioCodec.mjs';
import { isPartialFlicker } from './asrTelemetry.mjs';

export const DEFAULT_VOLCENGINE_REALTIME_URL =
  'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime';
export const DEFAULT_VOLCENGINE_REALTIME_MODEL = 'seed-asr-realtime-2.0';
export const VOLCENGINE_REALTIME_MODELS = Object.freeze([
  'seed-asr-realtime-2.0',
  'seed-asr-realtime-2.5-261225',
]);
const ALLOWED_DELAYS = new Set(['low', 'medium', 'high']);
const ALLOWED_MODES = new Set(['transcribe', 'smart']);

function parseWsEndpoint(raw, fallback = DEFAULT_VOLCENGINE_REALTIME_URL) {
  const val = String(raw || '').trim();
  if (!val) return fallback;
  try {
    const u = new URL(val);
    const isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
    if (u.protocol === 'wss:' || (u.protocol === 'ws:' && isLoopback)) {
      return u.toString();
    }
  } catch { /* fall through */ }
  return fallback;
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
  const endpoint = parseWsEndpoint(opts.endpoint, DEFAULT_VOLCENGINE_REALTIME_URL);
  const rawModel = String(opts.model || DEFAULT_VOLCENGINE_REALTIME_MODEL).trim();
  const model = rawModel || DEFAULT_VOLCENGINE_REALTIME_MODEL;
  const rawDelay = String(opts.delay || 'medium').trim().toLowerCase();
  const delay = ALLOWED_DELAYS.has(rawDelay) ? rawDelay : 'medium';
  const rawMode = String(opts.mode || 'transcribe').trim().toLowerCase();
  const mode = ALLOWED_MODES.has(rawMode) ? rawMode : 'transcribe';
  const scenario = String(opts.scenario || 'voice_assistant').trim() || 'voice_assistant';
  const noiseSuppression = opts.noiseSuppression === 0 || opts.noiseSuppression === '0' || opts.noiseSuppression === false ? 0 : 1;
  const keywords = parseKeywords(opts.keywords);
  return {
    apiKey,
    endpoint,
    model,
    delay,
    mode,
    scenario,
    noiseSuppression,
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
  const transcription = {
    model: config.model,
    delay: config.delay,
    ...(config.keywords.length > 0 ? { keywords: config.keywords } : {}),
  };
  const requestExt = {
    ...(supportsMode ? { mode: config.mode } : {}),
    recognition_scenario: config.scenario,
    noise_suppression: config.noiseSuppression,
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

/**
 * Start a Volcengine Doubao Realtime ASR (`seed-asr-realtime-2.0` / `2.5-261225`) streaming session.
 */
export function startVolcengineRealtimeSession({
  device,
  config,
  resolveAuth = null,
  audioCodec = null,
  preprocessPcm16 = null,
  createChunkPreprocessState = null,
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
  let finishWaiter = null;
  let decodeChain = Promise.resolve();
  const pendingRawChunks = [];
  const outboundEvents = [];
  const completedParts = [];
  const smartEditedParts = [];

  const resolveWaiter = () => {
    if (!finishWaiter) return;
    const w = finishWaiter;
    finishWaiter = null;
    clearTimeout(w.timer);
    w.resolve();
  };
  const closeWsSafely = () => {
    closed = true;
    sessionReady = false;
    try { ws?.close?.(); } catch { /* ignore */ }
  };
  const failSession = (reason, code = '') => {
    if (!failedReason) failedReason = String(reason || 'volcengine_asr_error');
    if (code && !errorCode) errorCode = String(code);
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

  const preprocessState = typeof createChunkPreprocessState === 'function' ? createChunkPreprocessState() : null;
  const chunkPreprocess = typeof preprocessPcm16 === 'function'
    ? (pcm, opts) => preprocessPcm16(pcm, { ...opts, state: preprocessState })
    : null;

  const enqueueDecodeBatch = (batch) => {
    decodeChain = decodeChain
      .then(async () => {
        if (aborted || failedReason || batch.length === 0) return;
        const pcm = await prepareUplinkPcm16(batch, device, { codec: audioCodec, preprocessPcm16: chunkPreprocess, logger });
        if (!aborted && !failedReason && pcm?.length) {
          audioBytes += pcm.length;
          sendJsonEvent({
            type: 'input_audio_buffer.append',
            event_id: randomUUID(),
            audio: pcm.toString('base64'),
          });
        }
      })
      .catch((err) => {
        logger?.warn?.(`[stackchan-gateway] volcengine streaming ASR decode failed: ${err?.message || err}`);
        failSession(`decode_failed: ${err?.message || err}`);
      });
  };

  const connect = async () => {
    try {
      const auth = typeof resolveAuth === 'function' ? await resolveAuth() : null;
      if (aborted || closed) return;
      const apiKey = String(auth?.apiKey || auth?.token || cfg.apiKey || '').trim();
      const endpoint = parseWsEndpoint(auth?.endpoint || cfg.endpoint, cfg.endpoint);
      resolvedModel = String(auth?.model || cfg.model || DEFAULT_VOLCENGINE_REALTIME_MODEL).trim();
      if (!apiKey) {
        failSession('missing_api_key');
        return;
      }
      ws = new WebSocketImpl(endpoint, { headers: { 'X-Api-Key': apiKey } });
      bindWsEvents(ws, {
        open: () => {
          if (aborted || closed) { closeWsSafely(); return; }
          try {
            const createEvt = buildVolcengineSessionCreateEvent({
              eventId: `create_${sessionReqId}`,
              sampleRate,
              config: { ...cfg, model: resolvedModel },
            });
            ws.send(JSON.stringify(createEvt));
          } catch (err) {
            failSession(err?.message || 'ws_handshake_failed');
          }
        },
        message: (evt) => {
          if (aborted) return;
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
              try { onPartial?.(partial); } catch { /* ignore */ }
            }
          } else if (type === 'conversation.item.input_audio_transcription.completed') {
            const finalText = String(msg.transcript ?? '').trim();
            if (finalText) {
              completedParts.push(finalText);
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
            const code = String(msg.error?.code || 'session_failed');
            const detail = String(msg.error?.message || code);
            logger?.warn?.(`[stackchan-gateway] volcengine ASR session.failed (${code}): ${detail}`);
            failSession(detail, code);
          } else if (type === 'error') {
            const code = String(msg.error?.code || 'volcengine_error');
            const detail = String(msg.error?.message || code);
            if (!errorCode) errorCode = code;
            logger?.warn?.(`[stackchan-gateway] volcengine ASR error (${code}): ${detail}`);
          }
        },
        error: (err) => {
          const msg = err?.message || err?.error?.message || 'ws_error';
          logger?.warn?.(`[stackchan-gateway] volcengine ASR WS error: ${msg}`);
          failSession(msg);
        },
        close: () => {
          closed = true;
          sessionReady = false;
          if (!sessionClosed && !aborted && !failedReason) failedReason = 'ws_closed';
          resolveWaiter();
        },
      });
    } catch (err) {
      logger?.warn?.(`[stackchan-gateway] volcengine ASR connect failed: ${err?.message || err}`);
      failSession(err?.message || 'connect_failed');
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
      audioDurationMs: serverAudioDurationMs,
      partialsCount,
      partialFlickerCount,
      textChars: text.length,
    };
  };

  const finish = async ({ timeoutMs = defaultFinishTimeoutMs } = {}) => {
    finishCalledAt = nowImpl();
    if (aborted) {
      return {
        ok: false, text: '', provider: 'volcengine-ws', model: resolvedModel,
        partialsCount, usedStreaming: true, reason: 'aborted',
        metrics: buildMetrics({ ok: false, text: '', reason: 'aborted' }),
      };
    }
    await flush();
    if (!aborted && !closeSent) {
      closeSent = true;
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
        timer.unref?.();
        finishWaiter = { resolve, timer };
      });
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
    const reason = failedReason || (lastPartial ? 'no_final_phrase' : 'empty_transcript');
    return {
      ok: false,
      text: '',
      provider: 'volcengine-ws',
      model: resolvedModel,
      partialsCount,
      usedStreaming: true,
      reason,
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

  return { requestId: sessionReqId, connectionId: sessionReqId, pushChunk, flush, finish, abort };
}
