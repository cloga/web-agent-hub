import crypto from 'node:crypto';
import {
  DEFAULT_VOLCENGINE_TTS3_WS_BASE,
  DEFAULT_VOLCENGINE_TTS3_HTTP_BASE,
  DEFAULT_VOLCENGINE_TTS3_MODEL,
  DEFAULT_VOLCENGINE_TTS3_VOICE,
  isTrustedVolcengineHost,
  isVolcengineTts3Voice,
  resolveVolcengineTts3Voice,
  parseTrustedVolcengineTts3WsBase,
  parseTrustedVolcengineTts3HttpBase,
} from './volcengineEndpoints.mjs';

export {
  DEFAULT_VOLCENGINE_TTS3_WS_BASE,
  DEFAULT_VOLCENGINE_TTS3_HTTP_BASE,
  DEFAULT_VOLCENGINE_TTS3_MODEL,
  DEFAULT_VOLCENGINE_TTS3_VOICE,
  isTrustedVolcengineHost,
  isVolcengineTts3Voice,
  resolveVolcengineTts3Voice,
  parseTrustedVolcengineTts3WsBase,
  parseTrustedVolcengineTts3HttpBase,
};

const DEFAULT_CONNECT_TIMEOUT_MS = 8_000;
const DEFAULT_INACTIVITY_TIMEOUT_MS = 15_000;
const DEFAULT_PREWARM_IDLE_TIMEOUT_MS = 25_000;

function makeWsError(message, { code = 'SPEECH_UPSTREAM_ERROR', status = null, closeCode = null } = {}) {
  const err = new Error(message);
  err.provider = 'volcengine';
  err.code = code;
  if (status !== null && status !== undefined) err.upstreamStatus = status;
  if (closeCode !== null && closeCode !== undefined) err.closeCode = closeCode;
  return err;
}

/**
 * Parse a single JSONL/SSE line from Volcengine 3.0 HTTP streaming TTS
 * (`POST https://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming`).
 */
export function parseVolcengineTts3StreamLine(line, httpStatus = 200) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;
  const jsonText = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
  if (!jsonText) return null;
  let obj;
  try { obj = JSON.parse(jsonText); } catch { return null; }
  if (obj && (obj.event === 'error' || obj.error)) {
    const errObj = obj.error && typeof obj.error === 'object' ? obj.error : obj;
    const code = String(errObj.code || errObj.type || 'SPEECH_UPSTREAM_ERROR').trim();
    const msg = String(errObj.message || 'upstream error').slice(0, 200);
    throw makeWsError(`Volcengine 3.0 direct TTS failed (${code}): ${msg}`, {
      code,
      status: httpStatus,
    });
  }
  if (typeof obj?.audio === 'string' && obj.audio.length > 0) {
    return Buffer.from(obj.audio, 'base64');
  }
  return null;
}

/**
 * Open a Volcengine Speech Synthesis 3.0 Bidirectional WebSocket session:
 *   wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming-input
 *
 * Supports pre-warming (`open` + `init -> ready`) while the LLM thinks, queuing outbound
 * `text` / `flush` / `close` events before `ready`, streaming PCM16 audio chunks incrementally
 * via async iteration, and clean `interrupt()` / `abort()` teardown without hangs or timer leaks.
 */
export function openVolcengineTts3BidirectionalSession({
  apiKey,
  voice,
  wsBaseUrl = DEFAULT_VOLCENGINE_TTS3_WS_BASE,
  modelId = DEFAULT_VOLCENGINE_TTS3_MODEL,
  languageCode = 'zh',
  sampleRate = 16000,
  speed = 1.0,
  volume = 1.0,
  pitch = 0,
  signal = null,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  inactivityTimeoutMs = DEFAULT_INACTIVITY_TIMEOUT_MS,
  prewarmIdleTimeoutMs = DEFAULT_PREWARM_IDLE_TIMEOUT_MS,
  allowLoopbackWs = false,
  wsImpl = globalThis.WebSocket,
  onAuthError = null,
} = {}) {
  const cleanKey = String(apiKey || '').trim();
  const cleanVoice = String(voice || '').trim();
  const base = parseTrustedVolcengineTts3WsBase(wsBaseUrl, { allowLoopbackWs });
  if (!cleanKey || !cleanVoice || !base) {
    throw makeWsError('Volcengine 3.0 bidirectional TTS requires valid apiKey, voice, and trusted wsBaseUrl.', {
      code: 'DIRECT_TOKEN_INCOMPLETE',
    });
  }
  if (typeof wsImpl !== 'function') {
    throw makeWsError('Global WebSocket implementation is unavailable in this Node runtime.', {
      code: 'WEBSOCKET_UNAVAILABLE',
    });
  }
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
  }

  const safeSr = Math.max(8000, Math.min(48000, Math.floor(Number(sampleRate) || 16000)));
  const safeSpeed = Number.isFinite(Number(speed)) ? Math.max(0.5, Math.min(2.0, Number(speed))) : 1.0;
  const safeVolume = Number.isFinite(Number(volume)) ? Math.max(0.5, Math.min(2.0, Number(volume))) : 1.0;
  const safePitch = Number.isFinite(Number(pitch)) ? Math.max(-12, Math.min(12, Math.round(Number(pitch)))) : 0;
  const safeConnectMs = Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0 ? connectTimeoutMs : DEFAULT_CONNECT_TIMEOUT_MS;
  const safeInactivityMs = Number.isFinite(inactivityTimeoutMs) && inactivityTimeoutMs > 0 ? inactivityTimeoutMs : DEFAULT_INACTIVITY_TIMEOUT_MS;
  const safePrewarmMs = Number.isFinite(prewarmIdleTimeoutMs) && prewarmIdleTimeoutMs > 0 ? prewarmIdleTimeoutMs : DEFAULT_PREWARM_IDLE_TIMEOUT_MS;

  const wsUrl = `${base}/${encodeURIComponent(cleanVoice)}/streaming-input`;
  const sessionId = crypto.randomUUID();
  const outboundQueue = [];
  const audioQueue = [];
  const flushCallbacks = [];

  let ws = null;
  let ready = false;
  let closed = false;
  let aborted = false;
  let inputFinished = false;
  let sentAnyText = false;
  let emittedBytes = 0;
  let terminalError = null;
  let waiter = null;
  let connectTimer = null;
  let prewarmTimer = null;
  let inactivityTimer = null;

  let resolveReady;
  let rejectReady;
  const readyPromise = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // Prevent unhandledRejection when caller abandons pre-warmed session without awaiting readyPromise directly.
  readyPromise.catch(() => {});

  const wake = () => {
    if (!waiter) return;
    const fn = waiter;
    waiter = null;
    fn();
  };

  const clearAllTimers = () => {
    if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
    if (prewarmTimer) { clearTimeout(prewarmTimer); prewarmTimer = null; }
    if (inactivityTimer) { clearTimeout(inactivityTimer); inactivityTimer = null; }
  };

  const armInactivityTimer = () => {
    if (closed || aborted) return;
    if (prewarmTimer) { clearTimeout(prewarmTimer); prewarmTimer = null; }
    if (inactivityTimer) clearTimeout(inactivityTimer);
    inactivityTimer = setTimeout(() => {
      fail(makeWsError(`Volcengine 3.0 bidirectional TTS timed out after ${safeInactivityMs}ms`, { code: 'ETIMEDOUT' }));
    }, safeInactivityMs);
  };

  const closeSocketSafely = () => {
    if (!ws) return;
    try {
      if (ws.readyState === 0 || ws.readyState === 1) ws.close(1000);
    } catch { /* ignore */ }
  };

  const finish = (err = null) => {
    if (err && !terminalError && !aborted) terminalError = err;
    if (closed) return;
    closed = true;
    clearAllTimers();
    signal?.removeEventListener?.('abort', onAbort);
    if (!ready) {
      if (terminalError) rejectReady(terminalError);
      else resolveReady(false);
    }
    wake();
  };

  const fail = (err) => {
    if (closed || aborted) return;
    if (err && !terminalError) terminalError = err;
    finish(err);
    closeSocketSafely();
  };

  const sendFrameNow = (payload) => {
    if (!ws || ws.readyState !== 1 || closed || aborted) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      fail(makeWsError(`Volcengine 3.0 WebSocket send failed: ${err?.message || err}`, { code: 'WS_SEND_ERROR' }));
      return false;
    }
  };

  const flushOutbound = () => {
    if (!ready || closed || aborted) return;
    while (outboundQueue.length > 0 && !closed && !aborted) {
      const frame = outboundQueue.shift();
      sendFrameNow(frame);
    }
  };

  const enqueueOrSend = (frame) => {
    if (closed || aborted) return false;
    if (ready) return sendFrameNow(frame);
    outboundQueue.push(frame);
    return true;
  };

  const interrupt = () => {
    if (aborted || closed) return;
    aborted = true;
    outboundQueue.length = 0;
    try {
      if (ws && ws.readyState === 1) ws.send(JSON.stringify({ event: 'interrupt' }));
    } catch { /* ignore */ }
    closeSocketSafely();
    finish();
  };

  const abort = () => {
    if (aborted) return;
    aborted = true;
    outboundQueue.length = 0;
    closeSocketSafely();
    finish();
  };

  const onAbort = () => interrupt();
  signal?.addEventListener?.('abort', onAbort, { once: true });

  connectTimer = setTimeout(() => {
    fail(makeWsError(`Volcengine 3.0 bidirectional TTS handshake timed out after ${safeConnectMs}ms`, { code: 'ETIMEDOUT' }));
  }, safeConnectMs);

  try {
    ws = new wsImpl(wsUrl, {
      headers: {
        'X-Api-Key': cleanKey,
        'X-Request-Id': crypto.randomUUID(),
      },
    });
  } catch (err) {
    fail(makeWsError(`Failed to open Volcengine 3.0 WebSocket: ${err?.message || err}`, { code: 'WS_OPEN_ERROR' }));
  }

  if (ws && !closed && !aborted) {
    ws.addEventListener('open', () => {
      if (closed || aborted) { closeSocketSafely(); return; }
      sendFrameNow({
        event: 'init',
        session_id: sessionId,
        model_id: modelId || DEFAULT_VOLCENGINE_TTS3_MODEL,
        language_code: languageCode || 'zh',
        output_format: { format: 'pcm', sample_rate: safeSr },
        voice_settings: { speed: safeSpeed, volume: safeVolume, pitch: safePitch },
        text_normalization: true,
        enable_subtitle: false,
        enable_inline_tag: false,
      });
    });

    ws.addEventListener('message', (ev) => {
      if (closed || aborted) return;
      let msg;
      try {
        const raw = typeof ev?.data === 'string' ? ev.data : Buffer.from(ev?.data || '').toString('utf8');
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.event === 'ready') {
        if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
        ready = true;
        resolveReady(true);
        flushOutbound();
        if (sentAnyText || inputFinished) {
          armInactivityTimer();
        } else {
          prewarmTimer = setTimeout(() => {
            if (!sentAnyText && !inputFinished && !closed && !aborted) {
              abort();
            }
          }, safePrewarmMs);
          prewarmTimer.unref?.();
        }
        return;
      }

      if (msg.event === 'audio') {
        if (sentAnyText || inputFinished) armInactivityTimer();
        if (typeof msg.audio === 'string' && msg.audio.length > 0) {
          const buf = Buffer.from(msg.audio, 'base64');
          if (buf.length > 0) {
            emittedBytes += buf.length;
            audioQueue.push(buf);
            wake();
          }
        }
        return;
      }

      if (msg.event === 'final') {
        if (sentAnyText || inputFinished) armInactivityTimer();
        if (msg.reason === 'TTS_STREAM_FINAL_REASON_FLUSHED') flushCallbacks.shift()?.(emittedBytes);
        if (msg.reason === 'TTS_STREAM_FINAL_REASON_CLOSED') {
          if (sentAnyText && emittedBytes === 0) {
            fail(makeWsError('Volcengine 3.0 bidirectional TTS returned empty audio.', { code: 'SPEECH_EMPTY_AUDIO' }));
            return;
          }
          finish();
          closeSocketSafely();
        }
        return;
      }

      if (msg.event === 'error' || msg.error) {
        const errObj = msg.error && typeof msg.error === 'object' ? msg.error : msg;
        const code = String(errObj.code || errObj.type || 'SPEECH_UPSTREAM_ERROR').trim();
        const detail = String(errObj.message || 'upstream error').slice(0, 200);
        const isAuth = /auth|forbidden|unauthorized|401|403/i.test(`${code} ${errObj.type || ''}`);
        if (isAuth) {
          try { onAuthError?.(); } catch { /* ignore */ }
        }
        fail(makeWsError(`Volcengine 3.0 bidirectional TTS failed (${code}): ${detail}`, {
          code,
          status: isAuth ? 401 : 502,
        }));
      }
    });

    ws.addEventListener('error', (ev) => {
      if (closed || aborted) return;
      const msg = ev?.message || ev?.error?.message || 'WebSocket connection error';
      fail(makeWsError(`Volcengine 3.0 bidirectional TTS WebSocket error: ${msg}`, { code: 'WS_ERROR' }));
    });

    ws.addEventListener('close', (ev) => {
      if (closed || aborted) return;
      const closeCode = Number(ev?.code) || 1006;
      const reason = String(ev?.reason || '').trim();
      if (closeCode === 1000 && !sentAnyText) {
        finish();
        return;
      }
      fail(makeWsError(
        `Volcengine 3.0 bidirectional TTS closed unexpectedly (${closeCode}${reason ? `: ${reason}` : ''})`,
        { code: 'WS_CLOSED', closeCode },
      ));
    });
  }

  function sendText(text) {
    const clean = String(text || '');
    if (!clean.trim() || closed || aborted || inputFinished) return false;
    sentAnyText = true;
    if (ready) armInactivityTimer();
    return enqueueOrSend({ event: 'text', content: clean });
  }

  function flush(onFlushed = null) {
    if (closed || aborted || inputFinished) return false;
    flushCallbacks.push(onFlushed);
    return enqueueOrSend({ event: 'flush' });
  }

  function finishInput() {
    if (inputFinished || closed || aborted) return false;
    inputFinished = true;
    if (!sentAnyText) {
      abort();
      return false;
    }
    if (ready) armInactivityTimer();
    return enqueueOrSend({ event: 'close' });
  }

  async function* chunks() {
    while (true) {
      while (audioQueue.length > 0) {
        if (aborted) return;
        yield audioQueue.shift();
      }
      if (closed) {
        if (terminalError && !aborted) throw terminalError;
        return;
      }
      await new Promise((resolve) => {
        waiter = resolve;
      });
    }
  }

  const streamIter = chunks();
  return {
    provider: 'volcengine',
    direct: true,
    bidirectional: true,
    format: 'pcm',
    sampleRate: safeSr,
    channels: 1,
    voice: cleanVoice,
    sessionId,
    readyPromise,
    isReady: () => ready,
    isClosed: () => closed,
    hasSentText: () => sentAnyText,
    sendText,
    flush,
    finishInput,
    interrupt,
    abort,
    chunks: streamIter,
    [Symbol.asyncIterator]: () => streamIter,
  };
}
