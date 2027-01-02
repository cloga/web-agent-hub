import { randomUUID } from 'node:crypto';
import { createStreamingAsrUplink } from './streamingAsrUplink.mjs';
import { isNonRetriableAsrError } from './speechErrors.mjs';
import { createVolcengineAsrSegments, stitchTranscripts } from './volcengineAsrSegments.mjs';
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
const MAX_SESSIONS = 8; // Covers a 60s turn even at the minimum 8s segment size.
const MAX_REPLAY_MS = 25000;
const REPLAY_BUDGET_MS = 3500;

function replayableFault(error) {
  if (!error || isNonRetriableAsrError(error)) return '';
  if (/\b(?:400|401|403|45000030|unauthorized|forbidden|abort(?:ed|error)?|abort_err|invalid_value|invalid_request_error)\b/i
    .test(`${error.code} ${error.reason}`)) return '';
  if (/^(timeout|finish_timeout|ws_timeout|ws_error|ws_closed)$/.test(error.reason)) return error.reason;
  return error.fault || '';
}

function duration(value, fallback, min, max) {
  if (value == null || !String(value).trim() || !Number.isFinite(Number(value))) return fallback;
  return Math.min(max, Math.max(min, Math.round(Number(value))));
}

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
    turnDetection: String(opts.turnDetection || '').trim().toLowerCase() === 'manual' ? 'manual' : 'server_vad',
    vadSilenceMs: duration(opts.vadSilenceMs, 800, 200, 3000),
    maxUncommittedMs: duration(opts.maxUncommittedMs, 22000, 8000, 45000),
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
          turn_detection: config.turnDetection === 'manual'
            ? null : { type: 'server_vad', silence_duration_ms: config.vadSilenceMs },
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
  isServerVadDisabled = null,
  onServerVadUnsupported = null,
  resolveRecovery = null,
  isCircuitTripped = null,
  onRecoveredFailure = null,
  recoverPcm = null,
  audioCodec = null,
  preprocessPcm16 = null,
  createChunkPreprocessState = null,
  createStreamingDenoiseSession = null,
  capture = null,
  WebSocketImpl = globalThis.WebSocket,
  batchFrames = 4,
  finishTimeoutMs = null,
  onPartial = null,
  logger = console,
  nowImpl = Date.now,
} = {}) {
  const cfg = normalizeVolcengineRealtimeConfig(config);
  const effectiveBatchFrames = Math.max(1, Math.floor(Number(batchFrames) || 4));
  const defaultFinishTimeoutMs = Math.max(50, Math.floor(Number(finishTimeoutMs) || 2500));
  const sampleRate = Math.max(8000, Math.min(48000, Math.floor(Number(device?.audioSampleRate) || 16000)));
  const channels = Math.max(1, Math.min(2, Math.floor(Number(device?.audioChannels) || 1)));
  const segmentBytes = Math.round(sampleRate * cfg.maxUncommittedMs / 1000) * channels * 2;
  const sessionReqId = randomUUID();
  const startedAt = nowImpl();

  let aborted = false;
  let inputEnded = false;
  let audioBytes = 0;
  let queuedBytes = 0;
  let queueFull = false;
  let connectMs = null;
  let firstAudioSentAt = null;
  let firstPartialAt = null;
  let lastFinalAt = null;
  let finishCalledAt = null;
  let resolvedModel = cfg.model;
  let effectiveNoiseSuppression = resolveEffectiveNoiseSuppression(cfg);
  let turnDetection = cfg.turnDetection;
  let fallbackUsed = false;
  let delegateRecovery = false;
  let recoveredModel = '';
  let recoveredTurnText = '';
  let streamEndedAt = null;
  let finishPromise;
  let decodeChain = Promise.resolve();
  const cancellation = Promise.withResolvers();
  const pendingRawChunks = [];
  const pendingPcm = [];
  const replayChunks = [];
  let retryPart = null;
  let retrySucceeded = false;
  const parts = [];
  const uplink = createStreamingAsrUplink({ device, audioCodec, preprocessPcm16, createChunkPreprocessState, createStreamingDenoiseSession, capture, logger });

  function settle(part, reason = '', meta = {}) {
    if (part.closed) return;
    part.closed = true;
    if (reason && !part.error) part.error = { reason, ...meta };
    clearTimeout(part.timer);
    part.done.resolve();
    try { part.ws?.close(); } catch (err) {
      logger?.warn?.(`[stackchan-gateway] volcengine ASR close failed: ${err.message}`);
    }
  }

  function send(part, type, fields = {}) {
    try {
      part.ws.send(JSON.stringify({ type, event_id: randomUUID(), ...fields }));
      return true;
    } catch (err) {
      settle(part, err?.message || 'ws_send_failed');
      return false;
    }
  }

  function requestClose(part) {
    if (part.closed || part.closeSent) return;
    part.closeSent = true;
    // Background drains can use ongoing speech time, but never extend finish's shared deadline.
    if (!inputEnded) part.timer = setTimeout(() => settle(part, 'timeout'), Math.max(10000, defaultFinishTimeoutMs));
    send(part, 'session.close');
  }

  // Queue PCM rather than wire events: a rejected handshake can change the
  // segmentation strategy before any audio has actually gone over the wire.
  function drainPcm() {
    let part = retryPart ?? parts.at(-1);
    while (pendingPcm.length && !aborted) {
      if (part.closed) {
        if (!part.ready || finishCalledAt !== null || parts.length >= MAX_SESSIONS) return;
        part = startPart();
      }
      if (!part.ready) return;
      const manual = turnDetection === 'manual';
      const canSplit = !retryPart && (manual || parts.length < MAX_SESSIONS);
      const remaining = segmentBytes - part.segments.uncommittedBytes;
      const pcm = pendingPcm[0];
      const chunk = canSplit && pcm.length > remaining ? pcm.subarray(0, remaining) : pcm;
      if (chunk.length === pcm.length) pendingPcm.shift();
      else pendingPcm[0] = pcm.subarray(chunk.length);
      queuedBytes -= chunk.length;
      part.segments.append(chunk);
      firstAudioSentAt ??= nowImpl();
      if (send(part, 'input_audio_buffer.append', { audio: chunk.toString('base64') })) part.sentBytes += chunk.length;
      if (part.closed || !canSplit || part.segments.uncommittedBytes < segmentBytes) continue;
      if (manual) {
        part.segments.commit();
        send(part, 'input_audio_buffer.commit');
      } else {
        requestClose(part);
        if (inputEnded && !pendingPcm.length) return;
        part = startPart();
      }
    }
    if (inputEnded && part.ready) requestClose(part);
  }

  function sendPcm(pcm) {
    if (aborted || queueFull || !pcm?.length) return;
    if (queuedBytes + pcm.length > sampleRate * channels * 2 * 65) {
      queueFull = true;
      logger?.warn?.('[stackchan-gateway] volcengine ASR pending PCM exceeded 65s');
      settle(parts.at(-1), 'pcm_queue_limit');
      return;
    }
    audioBytes += pcm.length;
    if (audioBytes <= sampleRate * channels * 2 * MAX_REPLAY_MS / 1000) replayChunks.push(pcm);
    else replayChunks.length = 0;
    queuedBytes += pcm.length;
    pendingPcm.push(pcm);
    drainPcm();
  }

  const enqueueDecodeBatch = (batch) => {
    decodeChain = decodeChain
      .then(async () => {
        if (aborted || batch.length === 0) return;
        sendPcm(await uplink.decode(batch));
      })
      .catch((err) => {
        logger?.warn?.(`[stackchan-gateway] volcengine streaming ASR decode failed: ${err?.message || err}`);
        settle(parts.at(-1), `decode_failed: ${err?.message || err}`);
      });
  };

  const openSocket = (part, { apiKey, endpoint }) => {
    if (aborted || part.closed) return;
    let currentWs;
    try {
      currentWs = new WebSocketImpl(endpoint, { headers: { 'X-Api-Key': apiKey } });
    } catch (err) {
      logger?.warn?.(`[stackchan-gateway] volcengine ASR connect failed: ${err?.message || err}`);
      settle(part, err?.message || 'connect_failed', { code: err?.code });
      return;
    }
    part.ws = currentWs;
    bindWsEvents(currentWs, {
      open: () => {
        if (part.ws !== currentWs || aborted || part.closed) return;
        try {
          const sessionConfig = { ...cfg, model: resolvedModel, turnDetection };
          if (part.omitNoise || isNoiseSuppressionDisabled?.(resolvedModel)) {
            sessionConfig.noiseSuppression = null;
            sessionConfig.noiseSuppressionExplicit = true;
          } else if (uplink.neuralActive && !cfg.noiseSuppressionExplicit && supportsVolcengineNoiseSuppression(resolvedModel)) {
            sessionConfig.noiseSuppression = 0;
          }
          effectiveNoiseSuppression = resolveEffectiveNoiseSuppression(sessionConfig);
          const createEvt = buildVolcengineSessionCreateEvent({
            sampleRate,
            config: sessionConfig,
          });
          currentWs.send(JSON.stringify(createEvt));
        } catch (err) {
          settle(part, err?.message || 'ws_handshake_failed');
        }
      },
      message: (evt) => {
        if (part.ws !== currentWs || aborted || part.closed) return;
        let msg;
        try { msg = JSON.parse(decodeWsText(evt)); } catch { return; }
        if (!msg || typeof msg !== 'object') return;
        const type = String(msg.type || '');
        const dur = Number(msg.usage?.audio_duration_ms);
        if (Number.isFinite(dur) && dur >= 0) part.duration = Math.max(part.duration || 0, Math.round(dur));

        if (type === 'session.created') {
          connectMs ??= Math.max(0, nowImpl() - startedAt);
          part.ready = true;
          drainPcm();
        } else if (type === 'session.closed') {
          settle(part);
        } else if (type === 'session.failed' || type === 'error') {
          const failed = type === 'session.failed';
          const code = String(msg.error?.code || msg.error?.type || (failed ? 'session_failed' : 'volcengine_error')).trim();
          const detail = String(msg.error?.message || code).trim();
          const upStatus = toPositiveInt(msg.error?.status ?? msg.status)
            ?? ((code === '401' || code === '403') ? Number(code) : extractHttpStatusFromText(detail));
          const retryVad = turnDetection === 'server_vad' && /turn_detection|server_vad/i.test(`${msg.error?.param} ${detail}`);
          const retryNoise = effectiveNoiseSuppression !== null && isVolcengineNoiseSuppressionError(msg.error);
          if (failed && !retryPart && !part.ready && (retryVad || retryNoise) && !isNonRetriableAsrError({ code, upstreamStatus: upStatus })) {
            if (retryVad) {
              turnDetection = 'manual';
              onServerVadUnsupported?.(resolvedModel);
              logger?.warn?.(`[stackchan-gateway] volcengine ASR rejected turn_detection (${code}); retrying in manual mode`);
            } else {
              part.omitNoise = true;
              onNoiseSuppressionUnsupported?.({ model: resolvedModel, code, message: detail });
              logger?.warn?.(`[stackchan-gateway] volcengine ASR rejected noise_suppression (${code}); retrying without noise_suppression`);
            }
            part.error = null;
            part.ws = null;
            try { currentWs.close?.(); } catch { /* ignore */ }
            openSocket(part, { apiKey, endpoint });
            return;
          }
          logger?.warn?.(`[stackchan-gateway] volcengine ASR ${type} (${code}): ${detail}`);
          if (upStatus === 401 || upStatus === 403 || code === '45000030') {
            onAuthFailure?.({ code, upstreamStatus: upStatus, message: detail });
          }
          part.error = { reason: detail, code, upstreamStatus: upStatus };
          if (failed) settle(part);
        } else if (part.segments.observe(msg)) {
          if (type.endsWith('.partial')) firstPartialAt ??= nowImpl();
          if (type.endsWith('.completed')) lastFinalAt = nowImpl();
          if (finishCalledAt === null && onPartial) {
            const liveText = stitchTranscripts(parts.map((p) => p.segments.render(true)));
            if (liveText) {
              try { onPartial(liveText); } catch (err) {
                logger?.warn?.(`[stackchan-gateway] ASR partial callback failed: ${err.message}`);
              }
            }
          }
        }
      },
      error: (err) => {
        if (aborted || part.closed || part.ws !== currentWs) return;
        const rawErr = err?.error && typeof err.error === 'object' ? err.error : err;
        const rawMsg = String(rawErr?.message || err?.message || '').trim();
        const errCode = String(rawErr?.code || err?.code || '').trim();
        const upStatus = toPositiveInt(rawErr?.upstreamStatus ?? rawErr?.statusCode ?? rawErr?.status ?? err?.statusCode ?? err?.status)
          ?? extractHttpStatusFromText(rawMsg);
        const detail = rawMsg || (errCode ? `ws_error (${errCode})` : 'ws_error');
        logger?.warn?.(`[stackchan-gateway] volcengine ASR WS error: ${detail}`);
        if (upStatus === 401 || upStatus === 403) {
          onAuthFailure?.({ code: errCode, upstreamStatus: upStatus, message: detail });
        }
        settle(part, rawErr?.name === 'AbortError' ? 'aborted' : detail, { code: errCode, upstreamStatus: upStatus, fault: 'ws_error' });
      },
      close: (evtOrCode, maybeReason) => {
        if (aborted || part.ws !== currentWs || (part.closed && part.error?.reason !== 'ws_error')) return;
        const closeCode = typeof evtOrCode === 'number'
          ? evtOrCode
          : toPositiveInt(evtOrCode?.code);
        const rawReason = typeof evtOrCode === 'number'
          ? (Buffer.isBuffer(maybeReason) ? maybeReason.toString('utf8') : String(maybeReason || ''))
          : String(evtOrCode?.reason || '');
        const closeReason = rawReason.trim();
        const abnormal = closeCode && closeCode !== 1000 && closeCode !== 1005;
        const info = [abnormal && closeCode, closeReason].filter(Boolean).join(': ');
        const reason = info ? `ws_closed (${info})` : 'ws_closed';
        const upstreamStatus = extractHttpStatusFromText(closeReason);
        const code = abnormal ? `ws_${closeCode}` : '';
        if (info && part.error?.reason === 'ws_error' && !isNonRetriableAsrError(part.error)) {
          part.error = { reason, code, upstreamStatus, fault: 'ws_closed' };
        }
        if ([1008, 4401, 4403].includes(closeCode) || [401, 403].includes(upstreamStatus)) {
          onAuthFailure?.({ code, upstreamStatus: upstreamStatus || closeCode, message: reason });
        }
        settle(part, reason, { code, upstreamStatus, fault: 'ws_closed' });
      },
    });
  };

  const connect = async (part) => {
    try {
      const auth = typeof resolveAuth === 'function' ? await resolveAuth() : null;
      if (aborted || part.closed) return;
      const apiKey = String(auth?.apiKey || auth?.token || cfg.apiKey || '').trim();
      const rawEndpoint = auth?.endpoint !== undefined && auth?.endpoint !== null && String(auth.endpoint).trim()
        ? auth.endpoint
        : cfg.endpoint;
      const endpoint = parseWsEndpoint(rawEndpoint, '', { allowLoopbackWs: cfg.allowLoopbackWs });
      resolvedModel = resolveVolcengineRealtimeModel(auth?.model || cfg.model);
      if (isServerVadDisabled?.(resolvedModel)) turnDetection = 'manual';
      if (!apiKey) {
        settle(part, 'missing_api_key');
        return;
      }
      if (!endpoint) {
        settle(part, 'untrusted_volcengine_endpoint', { code: 'UNTRUSTED_ENDPOINT' });
        return;
      }
      openSocket(part, { apiKey, endpoint });
    } catch (err) {
      if (aborted || part.closed) return;
      logger?.warn?.(`[stackchan-gateway] volcengine ASR connect failed: ${err?.message || err}`);
      const st = toPositiveInt(err?.status);
      const up = toPositiveInt(err?.upstreamStatus);
      if (st === 401 || st === 403 || up === 401 || up === 403) {
        onAuthFailure?.(err);
      }
      settle(part, err?.message || 'connect_failed', {
        code: err?.code,
        status: st,
        upstreamStatus: up,
        hint: err?.hint,
      });
    }
  };

  function startPart(retryReason = '', budgetMs = 0) {
    const part = {
      sentBytes: 0,
      done: Promise.withResolvers(),
      segments: createVolcengineAsrSegments({ sampleRate, channels, smart: cfg.mode === 'smart' }),
    };
    if (retryReason) {
      retryPart = part;
      part.retryReason = retryReason;
      part.timer = setTimeout(() => settle(part, 'timeout'), budgetMs);
    } else parts.push(part);
    void connect(part);
    return part;
  }
  startPart();

  async function replayOnce(waitMs) {
    const faults = parts.filter((p) => p.error).map((p) => replayableFault(p.error));
    if (!faults.length || faults.includes('') || parts.some((p) => p.segments.count)) return;
    if (!uplink.pcmOnly || !replayChunks.length || audioBytes % (channels * 2) || isCircuitTripped?.()) return;
    if (uplink.getMetrics().rawAudioDurationMs > MAX_REPLAY_MS) return;
    if (!replayChunks.some((pcm) => pcm.some((byte) => byte !== 0))) return;
    // Feed the already decoded/denoised frames once. No second capture, VAD
    // rollover, handshake downgrade, live partial callback or recursive finish.
    for (const pcm of replayChunks) pendingPcm.push(pcm);
    queuedBytes = audioBytes;
    const part = startPart(faults.at(-1), waitMs);
    await part.done.promise;
    pendingPcm.length = 0;
    retrySucceeded = !aborted && part.segments.count > 0;
    part.elapsedMs = Math.max(0, nowImpl() - streamEndedAt);
  }

  const pushChunk = (rawChunk) => {
    if (aborted || queueFull || finishCalledAt !== null || !rawChunk) return;
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    if (buf.length === 0) return;
    pendingRawChunks.push(buf);
    if (pendingRawChunks.length >= effectiveBatchFrames) {
      enqueueDecodeBatch(pendingRawChunks.splice(0, pendingRawChunks.length));
    }
  };

  const flush = () => {
    if (pendingRawChunks.length > 0 && !aborted) {
      enqueueDecodeBatch(pendingRawChunks.splice(0, pendingRawChunks.length));
    }
    return decodeChain;
  };

  async function recoverMissingAudio(gaps) {
    for (const { item, pcm } of gaps) {
      if (aborted) return;
      try {
        fallbackUsed = true;
        const result = await Promise.race([recoverPcm(pcm), cancellation.promise]);
        if (!aborted && result?.text) {
          item.recoveredText = result.text.trim();
          recoveredModel ||= result.model || 'azure';
        }
      } catch (err) {
        logger?.warn?.(`[stackchan-gateway] Azure ASR segment recovery failed (${err?.code || 'transcription_failed'})`);
      }
    }
  }

  function buildResult() {
    const now = nowImpl();
    const segments = retrySucceeded ? [retryPart.segments] : parts.map((p) => p.segments);
    const tail = parts.findLast((part) => part.segments.bytes || part.segments.lastPartial) ?? parts.at(-1);
    const error = retrySucceeded ? null : tail.error || parts.find((part) => part.error)?.error;
    const lastPartial = tail.segments.lastPartial;
    const finalSegmentsCount = segments.reduce((sum, s) => sum + s.count, 0);
    const finalText = recoveredTurnText || stitchTranscripts(segments.map((s) => s.render()));
    const partialSafetyNetUsed = !aborted && !delegateRecovery && !finalText && tail.error?.reason === 'timeout' && Boolean(lastPartial);
    const text = aborted ? '' : partialSafetyNetUsed ? lastPartial : finalText;
    const ok = Boolean(text);
    const reason = aborted ? 'aborted' : error?.reason || (ok ? '' : lastPartial ? 'no_final_phrase' : 'empty');
    const azureOnly = ok && !finalSegmentsCount && !partialSafetyNetUsed;
    const provider = azureOnly ? 'azure' : partialSafetyNetUsed ? 'volcengine-partial' : 'volcengine-ws';
    const model = azureOnly ? recoveredModel : resolvedModel;
    // Non-gateway recovery returns usable text, so the caller will not see a stream failure.
    if (azureOnly || partialSafetyNetUsed) onRecoveredFailure?.(new Error(reason || 'no_final_phrase'));
    const partialsCount = segments.reduce((sum, s) => sum + s.partialsCount, 0);
    const tailWaitMs = Math.max(0, now - finishCalledAt);
    const modes = segments.map((s) => s.stitchMode);
    const audioDurationMs = parts.reduce((sum, p) => sum + (p.duration ?? Math.round(p.sentBytes * 500 / (sampleRate * channels))), 0);
    const metrics = {
      provider, model,
      delayProfile: cfg.delay,
      mode: /2\.5/i.test(resolvedModel) ? cfg.mode : 'transcribe',
      ...(effectiveNoiseSuppression === 0 || effectiveNoiseSuppression === 1 ? { noiseSuppression: effectiveNoiseSuppression } : {}),
      turnDetectionMode: turnDetection,
      vadSilenceMs: cfg.vadSilenceMs,
      finalSegmentsCount,
      rotatedSessionsCount: parts.length - 1,
      tailWaitMs,
      stitchMode: modes.includes('smart') ? 'smart' : modes.includes('items') ? 'items' : 'arrival',
      partialSafetyNetUsed,
      usedStreaming: !azureOnly,
      fallbackUsed,
      retryCount: retryPart ? 1 : 0,
      retrySucceeded,
      ...(retryPart ? { retryReason: retryPart.retryReason } : {}),
      ...(fallbackUsed || delegateRecovery ? {
        fallbackReason: retryPart ? replayableFault(retryPart.error) || 'retry_failed'
          : replayableFault(error) || (reason === 'missing_final' ? reason : 'asr_error'),
      } : {}),
      ok,
      ...(reason ? { reason } : {}),
      ...(error?.code ? { errorCode: error.code } : {}),
      connectMs,
      ttftMs: firstPartialAt === null ? null : Math.max(0, firstPartialAt - (firstAudioSentAt ?? startedAt)),
      e2fMs: Math.max(0, (lastFinalAt ?? now) - finishCalledAt),
      totalMs: Math.max(0, now - startedAt),
      audioBytes,
      ...uplink.getMetrics(),
      audioDurationMs: audioDurationMs || null,
      partialsCount,
      partialFlickerCount: segments.reduce((sum, s) => sum + s.partialFlickerCount, 0),
      textChars: text.length,
    };
    return {
      ok, text, metrics, partialsCount, usedStreaming: metrics.usedStreaming, model,
      provider: !ok && error && !aborted ? 'volcengine' : provider,
      streamingUsage: {
        provider: 'volcengine', model: resolvedModel, ok: !aborted && !retryPart && finalSegmentsCount > 0,
        audioBytes: parts.reduce((sum, part) => sum + part.sentBytes, 0),
        audioDurationMs, totalMs: Math.max(0, (streamEndedAt ?? now) - startedAt),
      },
      ...(retryPart ? { retryUsage: {
        provider: 'volcengine', model: resolvedModel, ok: retrySucceeded,
        audioBytes: retryPart.sentBytes, audioDurationMs: retryPart.duration, totalMs: retryPart.elapsedMs,
      } } : {}),
      ...(!ok ? { reason } : {}),
      ...(reason === 'no_final_phrase' ? { lastPartial } : {}),
      ...(!ok && !aborted && error ? {
        error: error.reason,
        ...(error.code ? { code: error.code, errorCode: error.code } : {}),
        ...(error.status ? { status: error.status } : {}),
        ...(error.upstreamStatus ? { upstreamStatus: error.upstreamStatus } : {}),
        ...(error.hint ? { hint: error.hint } : {}),
      } : {}),
    };
  }

  const abort = () => {
    if (aborted) return;
    aborted = true;
    cancellation.resolve();
    pendingRawChunks.length = 0;
    pendingPcm.length = 0;
    replayChunks.length = 0;
    if (retryPart) settle(retryPart);
    for (const part of parts) settle(part);
    uplink.release();
  };

  async function finishTurn({ timeoutMs, signal = null } = {}) {
    finishCalledAt = nowImpl();
    if (signal?.aborted) abort();
    if (aborted) return buildResult();
    signal?.addEventListener?.('abort', abort, { once: true });
    let timer;
    try {
      await flush();
      if (aborted) return buildResult();
      sendPcm(uplink.finish());
      inputEnded = true;
      const current = parts.at(-1);
      if (parts.length > 1 && !current.segments.bytes && !pendingPcm.length) settle(current);
      else if (current.ready) requestClose(current);
      // Only a long, still-unfinalized tail needs more than the normal 2.5s.
      const tailMs = (current.segments.uncommittedBytes + queuedBytes) * 500 / (sampleRate * channels);
      const budget = finishTimeoutMs == null
        ? Math.max(defaultFinishTimeoutMs, Math.min(6000, Math.ceil(tailMs / 4)))
        : defaultFinishTimeoutMs;
      const waitMs = Math.max(10, Math.floor(Number(timeoutMs) || budget));
      let expired = false;
      timer = setTimeout(() => {
        expired = true;
        for (const part of parts) settle(part, 'timeout');
      }, waitMs);
      // A pending handshake can still split buffered PCM into additional sessions.
      for (const part of parts) await part.done.promise;
      clearTimeout(timer);
      streamEndedAt = nowImpl();
      if (!aborted) {
        for (const pcm of pendingPcm) parts.at(-1).segments.append(pcm);
        pendingPcm.length = 0;
        // A caller-supplied finish deadline also caps the replay. The normal
        // gateway drain has its own adaptive timeout, separate from replay.
        const remaining = timeoutMs == null ? REPLAY_BUDGET_MS : expired ? 0 : waitMs - (streamEndedAt - finishCalledAt);
        if (remaining > 0) await replayOnce(Math.min(REPLAY_BUDGET_MS, remaining));
        if (aborted || retrySucceeded) return buildResult();
        const missing = parts.map((part) => {
          const gaps = part.segments.missingAudio(Boolean(part.error));
          if (gaps.length) part.error ??= { reason: 'missing_final' };
          return gaps;
        });
        if (parts.some((part) => part.error)) {
          const hasFinals = parts.some((part) => part.segments.count > 0);
          let recovery;
          try {
            recovery = resolveRecovery ? resolveRecovery(hasFinals) : 'azure';
          } catch (err) {
            logger?.warn?.(`[stackchan-gateway] Azure ASR recovery lookup failed (${err?.code || 'capabilities_unavailable'})`);
          }
          delegateRecovery = recovery === 'gateway';
          if (recovery === 'azure' && recoverPcm) {
            if (retryPart) {
              // No finals: even with several VAD gaps, charge one full-turn recovery.
              const item = {};
              await recoverMissingAudio([{ item, pcm: Buffer.concat(replayChunks) }]);
              recoveredTurnText = item.recoveredText || '';
            } else await Promise.all(missing.map(recoverMissingAudio));
          }
        }
      }
      return buildResult();
    } finally {
      clearTimeout(timer);
      replayChunks.length = 0;
      signal?.removeEventListener?.('abort', abort);
      if (!aborted) uplink.release();
    }
  }

  const finish = (opts) => (finishPromise ??= finishTurn(opts));

  return { requestId: sessionReqId, connectionId: sessionReqId, backend: 'volcengine', pushChunk, flush, finish, abort };
}
