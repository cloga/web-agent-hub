import { randomUUID } from 'node:crypto';
import { createStreamingAsrUplink } from './streamingAsrUplink.mjs';
import { wrapPcm16AsWav } from './speech.mjs';
import { isPartialFlicker } from './asrTelemetry.mjs';
import { createSpeechTokenManager } from './speechTokenManager.mjs';
import { wrapStreamingAsrSession } from './capabilityUsageTracker.mjs';
import { normalizeVolcengineRealtimeConfig, startVolcengineRealtimeSession } from './volcengineStreamingAsr.mjs';

const CAPABILITIES_CACHE_TTL_MS = 30_000;

export function resolveAutoRestFallbackProvider(speechProvider, mode) {
  return mode === 'auto' ? resolveRestFallbackProvider(speechProvider, mode) : '';
}

export function resolveRestFallbackProvider(speechProvider, mode) {
  if (!['auto', 'azure'].includes(mode) || !speechProvider?.configured || typeof speechProvider.transcribe !== 'function') return '';
  const candidate = speechProvider.resolveAsrProvider?.({ restOnly: true }) ?? 'auto';
  if (candidate !== 'azure' && candidate !== 'auto') return '';
  if (speechProvider.getAsrCircuitState?.()?.providers?.azure?.tripped) return '';
  return speechProvider.getCachedCapabilities?.({ allowStale: true })?.providers?.azure?.configured === false ? '' : 'azure';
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

function isAuthErrorSignal({ status = null, upstreamStatus = null, closeCode = null, message = '' } = {}) {
  if (status === 401 || status === 403 || upstreamStatus === 401 || upstreamStatus === 403) return true;
  if (closeCode === 1008 || closeCode === 4401 || closeCode === 4403) return true;
  return /\b(401|403)\b|unauthorized|forbidden|authentication/i.test(String(message || ''));
}

function pickRealtimeBackendFromCapabilities(caps) {
  const providers = caps?.providers;
  if (!providers || typeof providers !== 'object') return null;
  const defaultProv = String(caps?.defaultProvider || '').trim().toLowerCase();
  const order = [...new Set([defaultProv, ...Object.keys(providers)])]
    .filter((p) => (p === 'azure' || p === 'volcengine') && providers[p] && typeof providers[p] === 'object');
  if (order.length === 0) return null;
  const hasExplicitFlags = order.some((p) => (
    typeof providers[p]?.capabilities?.realtimeAsr === 'boolean'
    || typeof providers[p]?.realtimeAsr === 'boolean'
  ));
  if (hasExplicitFlags) {
    for (const p of order) {
      const flag = typeof providers[p]?.capabilities?.realtimeAsr === 'boolean'
        ? providers[p].capabilities.realtimeAsr
        : providers[p]?.realtimeAsr;
      if (flag === true) return p;
    }
    return '';
  }
  if (defaultProv && providers[defaultProv]?.configured && (defaultProv === 'azure' || defaultProv === 'volcengine')) {
    return defaultProv;
  }
  return order.find((p) => providers[p]?.configured) || null;
}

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
  createStreamingDenoiseSession = null,
  volcengineConfig = null,
  WebSocketImpl = globalThis.WebSocket,
  enabled = true, language = 'zh-CN', batchFrames = 4, finishTimeoutMs = null,
  logger = console, nowImpl = Date.now,
} = {}) {
  const effectiveBatchFrames = Math.max(1, Math.floor(Number(batchFrames) || 4));
  const defaultFinishTimeoutMs = Math.max(50, Math.floor(Number(finishTimeoutMs) || 2500));
  const volcCfg = normalizeVolcengineRealtimeConfig(volcengineConfig || {});
  const tokenManager = (speechProvider?.tokenManager && typeof speechProvider.tokenManager.getToken === 'function')
    ? speechProvider.tokenManager
    : createSpeechTokenManager({
      issueToken: (opts) => speechProvider.issueToken(opts),
      nowImpl,
    });
  let localCapsCache = null, capsInFlight = false;
  const noiseSuppressionUnsupportedModels = new Set();
  const serverVadUnsupportedModels = new Set();

  const hasHubToken = () => (
    (typeof speechProvider?.issueToken === 'function' || typeof speechProvider?.tokenManager?.getToken === 'function')
    && speechProvider?.configured !== false
  );

  const invalidateToken = (provider = '') => {
    tokenManager.invalidate(provider);
    if (!provider || String(provider).trim().toLowerCase() === 'volcengine') {
      noiseSuppressionUnsupportedModels.clear();
      serverVadUnsupportedModels.clear();
    }
  };

  const getCachedCapabilities = () => {
    const hasProviderCache = typeof speechProvider?.getCachedCapabilities === 'function';
    if (hasProviderCache) {
      const fresh = speechProvider.getCachedCapabilities();
      if (fresh && typeof fresh === 'object') {
        localCapsCache = { data: fresh, expiresAt: nowImpl() + CAPABILITIES_CACHE_TTL_MS };
        return fresh;
      }
    } else if (localCapsCache && nowImpl() < localCapsCache.expiresAt) {
      return localCapsCache.data;
    }

    const staleFromProvider = hasProviderCache
      ? speechProvider.getCachedCapabilities({ allowStale: true })
      : null;
    const stale = (staleFromProvider && typeof staleFromProvider === 'object')
      ? staleFromProvider
      : (localCapsCache?.data || null);

    if (typeof speechProvider?.getCapabilities === 'function' && !capsInFlight) {
      try {
        const res = speechProvider.getCapabilities();
        if (res && typeof res.then === 'function') {
          capsInFlight = true;
          Promise.resolve(res)
            .then((data) => {
              if (data && typeof data === 'object') {
                localCapsCache = { data, expiresAt: nowImpl() + CAPABILITIES_CACHE_TTL_MS };
              }
            })
            .catch(() => {})
            .finally(() => { capsInFlight = false; });
        } else if (res && typeof res === 'object') {
          localCapsCache = { data: res, expiresAt: nowImpl() + CAPABILITIES_CACHE_TTL_MS };
          return res;
        }
      } catch {
        capsInFlight = false;
      }
    }
    return stale;
  };

  const resolveBackend = () => {
    if (!enabled || typeof WebSocketImpl !== 'function') return '';
    const asr = typeof speechProvider?.getAsrProvider === 'function' ? String(speechProvider.getAsrProvider() || '').trim().toLowerCase() : '';
    const hubTokenAvailable = hasHubToken();
    const hasLocalVolc = Boolean(volcCfg.apiKey);
    if (asr === 'volcengine') {
      return (hubTokenAvailable || hasLocalVolc) ? 'volcengine' : '';
    }
    if (asr === 'azure') {
      return hubTokenAvailable ? 'azure' : '';
    }
    // Vault-first in auto mode: do NOT let a stray local Volcengine key hijack Hub Capability Vault.
    if (hubTokenAvailable) {
      const caps = getCachedCapabilities();
      if (caps) {
        const picked = pickRealtimeBackendFromCapabilities(caps);
        if (picked !== null) return picked;
      }
      return 'azure';
    }
    return hasLocalVolc ? 'volcengine' : '';
  };

  const isAvailable = () => Boolean(resolveBackend());

  async function getToken() {
    const res = await tokenManager.getToken('azure');
    const token = String(res?.token || '').trim();
    const region = String(res?.region || '').trim();
    if (!token || !region) {
      tokenManager.invalidate('azure');
      throw new Error('Speech token response missing token or region.');
    }
    return { token, region, expiresAt: res.expiresAt };
  }

  async function getVolcengineAuth() {
    if (hasHubToken()) {
      const res = await tokenManager.getToken('volcengine');
      const token = String(res?.token || '').trim();
      if (!token) {
        tokenManager.invalidate('volcengine');
        throw new Error('Volcengine speech token response missing token.');
      }
      return {
        token,
        endpoint: String(res?.endpoint || volcCfg.endpoint || '').trim(),
        model: String(res?.model || volcCfg.model || '').trim(),
        expiresAt: res.expiresAt,
      };
    }
    if (volcCfg.apiKey) {
      return { apiKey: volcCfg.apiKey, endpoint: volcCfg.endpoint, model: volcCfg.model };
    }
    const err = new Error('Volcengine speech token is not configured.');
    err.code = 'SPEECH_NOT_CONFIGURED';
    err.provider = 'volcengine';
    throw err;
  }

  function resolveRecovery(hasFinals) {
    if (speechProvider?.configured === false || typeof speechProvider?.transcribe !== 'function') return '';
    const mode = String(speechProvider.getAsrProvider?.() ?? speechProvider.getProvider?.() ?? speechProvider.provider ?? '').trim().toLowerCase();
    if (mode === 'auto') {
      if (!resolveAutoRestFallbackProvider(speechProvider, mode)) return '';
      // Only the gateway owns full-turn REST and its failure/circuit accounting.
      return hasFinals ? 'azure' : 'gateway';
    }
    if (speechProvider.getAsrCircuitState?.()?.providers?.azure?.tripped) return '';
    if (mode === 'azure') return 'azure';
    const azure = speechProvider.getCachedCapabilities?.()?.providers?.azure;
    return azure?.configured === true ? 'azure' : '';
  }

  function startSession(device, { onPartial = null, capture = null } = {}) {
    const backend = resolveBackend();
    if (!backend) return null;
    const sampleRate = Math.max(8000, Math.min(48000, Math.floor(Number(device?.audioSampleRate) || 16000)));
    const channels = Math.max(1, Math.min(2, Math.floor(Number(device?.audioChannels) || 1)));
    const withUsage = (session) => wrapStreamingAsrSession(speechProvider?.usageTracker, session, {
      provider: backend,
      sampleRate,
      channels,
      featureTag: 'stackchan',
      nowImpl,
    });
    if (backend === 'volcengine') {
      return withUsage(startVolcengineRealtimeSession({
        device,
        config: volcCfg,
        resolveAuth: getVolcengineAuth,
        onAuthFailure: () => { invalidateToken('volcengine'); },
        isServerVadDisabled: (model) => serverVadUnsupportedModels.has(model),
        onServerVadUnsupported: (model) => {
          if (serverVadUnsupportedModels.size < 32) serverVadUnsupportedModels.add(model);
        },
        resolveRecovery,
        isCircuitTripped: () => speechProvider?.getAsrCircuitState?.()?.providers?.volcengine?.tripped === true,
        onRecoveredFailure: (error) => speechProvider?.recordAsrFailure?.('volcengine', error),
        recoverPcm: (pcm) => speechProvider.transcribe(wrapPcm16AsWav(pcm, { sampleRate, channels }), {
          contentType: `audio/wav; codecs=audio/pcm; samplerate=${sampleRate}`,
          provider: 'azure',
          language,
        }),
        isNoiseSuppressionDisabled: (model) => noiseSuppressionUnsupportedModels.has(String(model || '').trim().toLowerCase()),
        onNoiseSuppressionUnsupported: ({ model }) => {
          const key = String(model || '').trim().toLowerCase();
          if (key && noiseSuppressionUnsupportedModels.size < 32) noiseSuppressionUnsupportedModels.add(key);
        },
        audioCodec,
        preprocessPcm16,
        createChunkPreprocessState,
        createStreamingDenoiseSession,
        capture,
        WebSocketImpl,
        batchFrames: effectiveBatchFrames,
        finishTimeoutMs,
        onPartial,
        logger,
        nowImpl,
      }));
    }

    const connectionId = randomUUID().replace(/-/g, '');
    const requestId = randomUUID().replace(/-/g, '');
    const wsOpenState = typeof WebSocketImpl.OPEN === 'number' ? WebSocketImpl.OPEN : 1;
    const startedAt = nowImpl();

    let ws = null, wsReady = false, aborted = false, closed = false, turnEnded = false, eofSent = false;
    let failedReason = '', lastPartial = '', partialsCount = 0, partialFlickerCount = 0, audioBytes = 0, finishWaiter = null;
    let errorStatus = null, errorUpstreamStatus = null, errorCode = '', errorProvider = 'azure', errorHint = '', errorMessage = '';
    let connectMs = null, firstAudioSentAt = null, firstPartialAt = null, finishCalledAt = null, finalReceivedAt = null;
    let decodeChain = Promise.resolve();
    const pendingRawChunks = [], outboundFrames = [], finalParts = [];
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
      wsReady = false;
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
      const cleanProvider = String(meta.provider || '').trim().toLowerCase().replace(/-ws$/, '');
      if (cleanProvider) errorProvider = cleanProvider;
      const cleanHint = String(meta.hint || '').trim();
      if (cleanHint && !errorHint) errorHint = cleanHint;
    };
    const failSession = (reason, meta = {}) => {
      const cleanReason = String(reason || 'streaming_asr_error').trim();
      recordErrorMeta(cleanReason, meta);
      if (!failedReason || failedReason === 'ws_error' || failedReason === 'ws_closed') {
        failedReason = errorMessage || cleanReason || 'streaming_asr_error';
      }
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
    const sendPcm = (pcm) => {
      if (aborted || closed || failedReason || !pcm?.length) return;
      audioBytes += pcm.length;
      if (firstAudioSentAt === null) firstAudioSentAt = nowImpl();
      sendFrame(buildAzureWsBinaryAudioFrame(requestId, pcm));
    };
    const enqueueDecodeBatch = (batch) => {
      decodeChain = decodeChain
        .then(async () => {
          if (aborted || closed || failedReason || batch.length === 0) return;
          sendPcm(await uplink.decode(batch));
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
              connectMs = Math.max(0, nowImpl() - startedAt);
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
                if (firstPartialAt === null) firstPartialAt = nowImpl();
                if (isPartialFlicker(lastPartial, partial)) partialFlickerCount += 1;
                lastPartial = partial;
                partialsCount += 1;
                const liveText = finalParts.length > 0 ? `${finalParts.join('')}${partial}` : partial;
                try { onPartial?.(liveText); } catch { /* ignore */ }
              }
            } else if (msg.path === 'speech.phrase' && msg.body?.RecognitionStatus === 'Success') {
              const phrase = String(msg.body?.DisplayText || msg.body?.NBest?.[0]?.Display || '').trim();
              if (phrase) {
                finalParts.push(phrase);
                lastPartial = '';
                finalReceivedAt = nowImpl();
                if (!eofSent) {
                  const liveText = finalParts.join('').trim();
                  if (liveText) {
                    try { onPartial?.(liveText); } catch { /* ignore */ }
                  }
                }
              }
            } else if (msg.path === 'turn.end') {
              turnEnded = true;
              if (finalReceivedAt === null) finalReceivedAt = nowImpl();
              resolveWaiter();
            }
          },
          error: (err) => {
            const rawErr = err?.error && typeof err.error === 'object' ? err.error : err;
            const rawMsg = String(rawErr?.message || err?.message || '').trim();
            const errCode = String(rawErr?.code || err?.code || '').trim();
            const upStatus = toPositiveInt(rawErr?.statusCode ?? rawErr?.status ?? err?.statusCode ?? err?.status)
              ?? extractHttpStatusFromText(rawMsg);
            const detail = rawMsg || (errCode ? `ws_error (${errCode})` : 'ws_error');
            if (isAuthErrorSignal({ upstreamStatus: upStatus, message: detail })) {
              invalidateToken('azure');
            }
            logger?.warn?.(`[stackchan-gateway] streaming ASR WS error: ${detail}`);
            failSession(detail, { code: errCode, upstreamStatus: upStatus, provider: 'azure' });
          },
          close: (evtOrCode, maybeReason) => {
            uplink.release();
            closed = true;
            wsReady = false;
            const closeCode = typeof evtOrCode === 'number'
              ? evtOrCode
              : toPositiveInt(evtOrCode?.code);
            const rawReason = typeof evtOrCode === 'number'
              ? (Buffer.isBuffer(maybeReason) ? maybeReason.toString('utf8') : String(maybeReason || ''))
              : String(evtOrCode?.reason || '');
            const closeReason = rawReason.trim();
            const hasRichClose = Boolean(closeReason || (closeCode && closeCode !== 1000 && closeCode !== 1005));
            if (!turnEnded && !aborted && (!failedReason || (failedReason === 'ws_error' && hasRichClose))) {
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
              if (isAuthErrorSignal({ upstreamStatus: inferredStatus, closeCode, message: `${detail} ${closeReason}` })) {
                invalidateToken('azure');
              }
              recordErrorMeta(detail, { code, upstreamStatus: inferredStatus, provider: 'azure' });
              failedReason = errorMessage || detail;
            }
            resolveWaiter();
          },
        });
      } catch (err) {
        logger?.warn?.(`[stackchan-gateway] streaming ASR connect failed: ${err?.message || err}`);
        const st = toPositiveInt(err?.status);
        const up = toPositiveInt(err?.upstreamStatus);
        if (isAuthErrorSignal({ status: st, upstreamStatus: up, message: err?.message })) {
          invalidateToken('azure');
        }
        failSession(err?.message || 'connect_failed', {
          code: err?.code,
          status: st,
          upstreamStatus: up,
          provider: err?.provider || 'azure',
          hint: err?.hint,
        });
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
    const buildAzureMetrics = ({ ok, text, reason = '' }) => {
      const endAt = finalReceivedAt ?? nowImpl();
      const ttftMs = firstPartialAt !== null && firstAudioSentAt !== null
        ? Math.max(0, firstPartialAt - firstAudioSentAt)
        : (firstPartialAt !== null ? Math.max(0, firstPartialAt - startedAt) : null);
      const e2fMs = finishCalledAt !== null ? Math.max(0, endAt - finishCalledAt) : null;
      return {
        provider: 'azure-ws',
        model: `azure-ws-v1:${language}`,
        usedStreaming: true,
        fallbackUsed: false,
        ok,
        ...(reason ? { reason } : {}),
        connectMs,
        ttftMs,
        e2fMs,
        totalMs: Math.max(0, endAt - startedAt),
        audioBytes,
        ...uplink.getMetrics(),
        partialsCount,
        partialFlickerCount,
        textChars: text.length,
      };
    };
    const finish = async ({ timeoutMs = defaultFinishTimeoutMs, signal = null } = {}) => {
      finishCalledAt = nowImpl();
      if (signal?.aborted) abort();
      if (aborted) return { ok: false, text: '', provider: 'azure-ws', partialsCount, usedStreaming: true, reason: 'aborted', metrics: buildAzureMetrics({ ok: false, text: '', reason: 'aborted' }) };
      const onAbort = () => abort();
      signal?.addEventListener?.('abort', onAbort, { once: true });
      try {
        await flush();
        if (!aborted && !closed && !failedReason && !eofSent) {
          eofSent = true;
          sendPcm(uplink.finish());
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
            finishWaiter = { resolve, timer };
          });
        }
      } finally {
        signal?.removeEventListener?.('abort', onAbort);
      }
      closeWsSafely();
      if (aborted) return { ok: false, text: '', provider: 'azure-ws', partialsCount, usedStreaming: true, reason: 'aborted', metrics: buildAzureMetrics({ ok: false, text: '', reason: 'aborted' }) };
      const text = finalParts.join('').trim();
      if (text) return { ok: true, text, provider: 'azure-ws', model: `azure-ws-v1:${language}`, partialsCount, usedStreaming: true, metrics: buildAzureMetrics({ ok: true, text }) };
      const hasError = Boolean(failedReason || errorMessage || errorCode || errorStatus !== null || errorUpstreamStatus !== null);
      const reason = failedReason || errorMessage || (lastPartial ? 'no_final_phrase' : 'empty_transcript');
      const errorDetail = (errorMessage && errorMessage !== 'ws_error') ? errorMessage : (failedReason || errorMessage || reason);
      return {
        ok: false,
        text: '',
        provider: hasError ? (errorProvider || 'azure') : 'azure-ws',
        model: `azure-ws-v1:${language}`,
        partialsCount,
        usedStreaming: true,
        reason,
        ...(!hasError && reason === 'no_final_phrase' && lastPartial ? { lastPartial } : {}),
        ...(hasError ? {
          error: errorDetail,
          ...(errorCode ? { code: errorCode, errorCode } : {}),
          ...(errorStatus !== null ? { status: errorStatus } : {}),
          ...(errorUpstreamStatus !== null ? { upstreamStatus: errorUpstreamStatus } : {}),
          ...(errorHint ? { hint: errorHint } : {}),
        } : {}),
        metrics: buildAzureMetrics({ ok: false, text: '', reason }),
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

    return withUsage({ requestId, connectionId, backend: 'azure', pushChunk, flush, finish, abort });
  }

  return { isAvailable, resolveBackend, invalidateToken, startSession };
}
