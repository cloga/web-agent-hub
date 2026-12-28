import { randomUUID } from 'node:crypto';
import { prepareUplinkPcm16 } from './audioCodec.mjs';
import { wrapPcm16AsWav } from './speech.mjs';

const TOKEN_REFRESH_MARGIN_MS = 60_000;
const DEFAULT_TOKEN_TTL_SECONDS = 540;

export function buildAzureWsTextMessage(headers, body = '') {
  const lines = Object.entries(headers || {})
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}:${v}`);
  const payload = typeof body === 'string' ? body : JSON.stringify(body ?? '');
  return `${lines.join('\r\n')}\r\n\r\n${payload}`;
}

export function buildAzureWsBinaryAudioFrame(requestId, audioBytes) {
  const headerBuf = Buffer.from(
    `Path:audio\r\nX-RequestId:${requestId}\r\nX-Timestamp:${new Date().toISOString()}\r\nContent-Type:audio/wav\r\n`,
    'ascii',
  );
  const lengthBuf = Buffer.alloc(2);
  lengthBuf.writeUInt16BE(headerBuf.length, 0);
  const audioBuf = audioBytes ? (Buffer.isBuffer(audioBytes) ? audioBytes : Buffer.from(audioBytes)) : Buffer.alloc(0);
  return Buffer.concat([lengthBuf, headerBuf, audioBuf]);
}

export function parseAzureWsTextMessage(rawText) {
  const text = typeof rawText === 'string' ? rawText : Buffer.isBuffer(rawText) ? rawText.toString('utf8') : String(rawText ?? '');
  const crlf = text.indexOf('\r\n\r\n');
  const sepIdx = crlf !== -1 ? crlf : text.indexOf('\n\n');
  const sepLen = crlf !== -1 ? 4 : sepIdx !== -1 ? 2 : 0;
  const headerPart = sepIdx !== -1 ? text.slice(0, sepIdx) : text;
  const rawBody = sepIdx !== -1 ? text.slice(sepIdx + sepLen) : '';
  const headers = {};
  for (const line of headerPart.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    if (key) headers[key] = line.slice(colon + 1).trim();
  }
  let body = null;
  if (rawBody.trim()) {
    try { body = JSON.parse(rawBody); } catch { body = null; }
  }
  return { path: headers.path || '', headers, body, rawBody };
}

export function buildStreamingWavHeader({ sampleRate = 16000, channels = 1, bitsPerSample = 16 } = {}) {
  return wrapPcm16AsWav(Buffer.alloc(0), { sampleRate, channels, bitsPerSample });
}

function decodeWsMessageData(evt) {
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

export function createStreamingAsrManager({
  speechProvider, audioCodec = null, preprocessPcm16 = null, createChunkPreprocessState = null,
  WebSocketImpl = globalThis.WebSocket,
  enabled = true, language = 'zh-CN', batchFrames = 4, finishTimeoutMs = 2500,
  logger = console, nowImpl = Date.now,
} = {}) {
  const effectiveBatchFrames = Math.max(1, Math.floor(Number(batchFrames) || 4));
  const defaultFinishTimeoutMs = Math.max(50, Math.floor(Number(finishTimeoutMs) || 2500));
  let tokenCache = null, tokenInFlight = null;

  const isAvailable = () => {
    if (!enabled || typeof speechProvider?.issueToken !== 'function' || typeof WebSocketImpl !== 'function') return false;
    const asr = typeof speechProvider?.getAsrProvider === 'function' ? String(speechProvider.getAsrProvider() || '').trim().toLowerCase() : '';
    return !asr || asr === 'auto' || asr === 'azure';
  };

  async function getToken() {
    if (tokenCache?.token && tokenCache.region && nowImpl() < tokenCache.expiresAt - TOKEN_REFRESH_MARGIN_MS) {
      return tokenCache;
    }
    if (!tokenInFlight) {
      tokenInFlight = Promise.resolve()
        .then(() => speechProvider.issueToken({ provider: 'azure' }))
        .then((res) => {
          const token = String(res?.token || '').trim();
          const region = String(res?.region || '').trim();
          if (!token || !region) throw new Error('Speech token response missing token or region.');
          const rawTtl = Number(res?.expiresInSeconds);
          const ttlSec = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : DEFAULT_TOKEN_TTL_SECONDS;
          tokenCache = { token, region, expiresAt: nowImpl() + ttlSec * 1000 };
          return tokenCache;
        })
        .finally(() => { tokenInFlight = null; });
    }
    return tokenInFlight;
  }

  function startSession(device, { onPartial = null } = {}) {
    if (!isAvailable()) return null;

    const connectionId = randomUUID().replace(/-/g, '');
    const requestId = randomUUID().replace(/-/g, '');
    const sampleRate = Math.max(8000, Math.min(48000, Math.floor(Number(device?.audioSampleRate) || 16000)));
    const channels = Math.max(1, Math.min(2, Math.floor(Number(device?.audioChannels) || 1)));
    const wsOpenState = typeof WebSocketImpl.OPEN === 'number' ? WebSocketImpl.OPEN : 1;

    let ws = null, wsReady = false, aborted = false, closed = false, turnEnded = false, eofSent = false;
    let failedReason = '', lastPartial = '', partialsCount = 0, finishWaiter = null;
    let decodeChain = Promise.resolve();
    const pendingRawChunks = [], outboundFrames = [], finalParts = [];

    const resolveWaiter = () => {
      if (!finishWaiter) return;
      const w = finishWaiter;
      finishWaiter = null;
      clearTimeout(w.timer);
      w.resolve();
    };
    const closeWsSafely = () => {
      closed = true;
      wsReady = false;
      try { ws?.close?.(); } catch { /* ignore */ }
    };
    const failSession = (reason) => {
      if (!failedReason) failedReason = String(reason || 'streaming_asr_error');
      closeWsSafely();
      resolveWaiter();
    };
    const sendFrame = (frame) => {
      if (aborted || closed || failedReason) return;
      if (wsReady && ws && ws.readyState === wsOpenState) {
        try { ws.send(frame); } catch (err) { failSession(err?.message || 'ws_send_failed'); }
        return;
      }
      outboundFrames.push(frame);
    };
    const drainOutbound = () => {
      while (wsReady && !aborted && !closed && !failedReason && outboundFrames.length > 0) {
        try { ws.send(outboundFrames.shift()); } catch (err) { failSession(err?.message || 'ws_send_failed'); break; }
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
          if (!aborted && !failedReason && pcm?.length) sendFrame(buildAzureWsBinaryAudioFrame(requestId, pcm));
        })
        .catch((err) => {
          logger?.warn?.(`[stackchan-gateway] streaming ASR decode failed: ${err?.message || err}`);
          failSession(`decode_failed: ${err?.message || err}`);
        });
    };

    const connect = async () => {
      try {
        const { token, region } = await getToken();
        if (aborted || closed) return;
        const url =
          `wss://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1` +
          `?language=${encodeURIComponent(language)}&format=detailed` +
          `&Authorization=${encodeURIComponent(`Bearer ${token}`)}` +
          `&X-ConnectionId=${encodeURIComponent(connectionId)}`;
        ws = new WebSocketImpl(url);
        bindWsEvents(ws, {
          open: () => {
            if (aborted || closed) { closeWsSafely(); return; }
            try {
              const ts = new Date().toISOString();
              const jsonHdr = { 'X-Timestamp': ts, 'Content-Type': 'application/json; charset=utf-8' };
              ws.send(buildAzureWsTextMessage({ Path: 'speech.config', ...jsonHdr }, JSON.stringify({
                context: {
                  system: { name: 'WebAgentHub', version: '1.0.0', build: 'node' },
                  os: { platform: process.platform, name: 'Node.js', version: process.version },
                },
              })));
              ws.send(buildAzureWsTextMessage(
                { Path: 'speech.context', 'X-RequestId': requestId, ...jsonHdr },
                JSON.stringify({ phraseDetection: { mode: 'Conversation' } }),
              ));
              ws.send(buildAzureWsBinaryAudioFrame(requestId, buildStreamingWavHeader({ sampleRate, channels, bitsPerSample: 16 })));
              wsReady = true;
              drainOutbound();
            } catch (err) {
              failSession(err?.message || 'ws_handshake_failed');
            }
          },
          message: (evt) => {
            if (aborted) return;
            const msg = parseAzureWsTextMessage(decodeWsMessageData(evt));
            if (msg.path === 'speech.hypothesis') {
              const partial = typeof msg.body?.Text === 'string' ? msg.body.Text.trim() : '';
              if (partial) {
                lastPartial = partial;
                partialsCount += 1;
                try { onPartial?.(partial); } catch { /* ignore */ }
              }
            } else if (msg.path === 'speech.phrase' && msg.body?.RecognitionStatus === 'Success') {
              const phrase = String(msg.body?.DisplayText || msg.body?.NBest?.[0]?.Display || '').trim();
              if (phrase) finalParts.push(phrase);
            } else if (msg.path === 'turn.end') {
              turnEnded = true;
              resolveWaiter();
            }
          },
          error: (err) => {
            const msg = err?.message || err?.error?.message || 'ws_error';
            logger?.warn?.(`[stackchan-gateway] streaming ASR WS error: ${msg}`);
            failSession(msg);
          },
          close: () => {
            closed = true;
            wsReady = false;
            if (!turnEnded && !aborted && !failedReason) failedReason = 'ws_closed';
            resolveWaiter();
          },
        });
      } catch (err) {
        logger?.warn?.(`[stackchan-gateway] streaming ASR connect failed: ${err?.message || err}`);
        failSession(err?.message || 'connect_failed');
      }
    };

    void connect();

    const pushChunk = (rawChunk) => {
      if (aborted || failedReason || eofSent || !rawChunk) return;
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
    const finish = async ({ timeoutMs = defaultFinishTimeoutMs } = {}) => {
      if (aborted) return { ok: false, text: '', partialsCount, usedStreaming: true, reason: 'aborted' };
      await flush();
      if (!aborted && !eofSent) {
        eofSent = true;
        sendFrame(buildAzureWsBinaryAudioFrame(requestId, Buffer.alloc(0)));
      }
      if (!turnEnded && !aborted && !closed && !failedReason) {
        const waitMs = Math.max(10, Math.floor(Number(timeoutMs) || defaultFinishTimeoutMs));
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            finishWaiter = null;
            if (!turnEnded && !failedReason) failedReason = 'timeout';
            resolve();
          }, waitMs);
          timer.unref?.();
          finishWaiter = { resolve, timer };
        });
      }
      closeWsSafely();
      if (aborted) return { ok: false, text: '', partialsCount, usedStreaming: true, reason: 'aborted' };
      const text = finalParts.join('').trim();
      if (text) return { ok: true, text, provider: 'azure-ws', partialsCount, usedStreaming: true };
      return {
        ok: false,
        text: '',
        partialsCount,
        usedStreaming: true,
        reason: failedReason || (lastPartial ? 'no_final_phrase' : 'empty_transcript'),
      };
    };
    const abort = () => {
      if (aborted) return;
      aborted = true;
      failedReason = failedReason || 'aborted';
      pendingRawChunks.length = 0;
      outboundFrames.length = 0;
      closeWsSafely();
      resolveWaiter();
    };

    return { requestId, connectionId, pushChunk, flush, finish, abort };
  }

  return { isAvailable, startSession };
}
