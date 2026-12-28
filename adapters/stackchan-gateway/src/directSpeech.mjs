import crypto from 'node:crypto';
import {
  DEFAULT_VOLCENGINE_TTS3_WS_BASE,
  DEFAULT_VOLCENGINE_TTS3_HTTP_BASE,
  DEFAULT_VOLCENGINE_TTS3_MODEL,
  isVolcengineTts3Voice,
  parseTrustedVolcengineTts3WsBase,
  parseTrustedVolcengineTts3HttpBase,
  parseVolcengineTts3StreamLine,
  openVolcengineTts3BidirectionalSession,
} from './volcengineTts3Ws.mjs';

export { isVolcengineTts3Voice };
export const DEFAULT_VOLCENGINE_TTS_V3_ENDPOINT = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
export const DEFAULT_AZURE_VOICE = 'zh-CN-XiaoxiaoNeural';
export const DEFAULT_VOLCENGINE_VOICE = 'zh_female_cancan_mars_bigtts';

const AZURE_VOICE_RE = /^[a-z]{2,3}-[A-Z]{2}-/i;
const AZURE_REGION_RE = /^[a-z0-9-]{2,32}$/;
const VOLCENGINE_VOICE_RE = /^(?:zh_|en_|multi_|BV|ICL_|S_)/i;
const VOLCENGINE_HOST_SUFFIXES = Object.freeze(['.bytedance.com', '.volces.com', '.volcengine.com']);
const TOKEN_REFRESH_MARGIN_MS = 60_000;

export function parseTrustedVolcengineTtsUrl(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return DEFAULT_VOLCENGINE_TTS_V3_ENDPOINT;
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return '';
  const host = String(parsed.hostname || '').toLowerCase();
  const allowed = host === 'openspeech.bytedance.com'
    || VOLCENGINE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
  return allowed ? parsed.toString() : '';
}

export function inferDirectTtsProvider({ provider = '', voice = '', defaultProvider = '' } = {}) {
  const norm = String(provider || '').trim().toLowerCase();
  if (norm === 'azure' || norm === 'volcengine') return norm;
  const v = String(voice || '').trim();
  if (v) {
    if (AZURE_VOICE_RE.test(v)) return 'azure';
    if (VOLCENGINE_VOICE_RE.test(v)) return 'volcengine';
  }
  const def = String(defaultProvider || '').trim().toLowerCase();
  if (def === 'azure' || def === 'volcengine') return def;
  return '';
}

function parseVolcengineSpeedRatio(rate) {
  const raw = String(rate || '').trim();
  if (!raw) return 1;
  const pct = raw.match(/^([+-]?\d+(?:\.\d+)?)%$/);
  if (pct) {
    const ratio = 1 + Number(pct[1]) / 100;
    return Number.isFinite(ratio) ? Math.max(0.5, Math.min(2, ratio)) : 1;
  }
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.max(0.5, Math.min(2, num)) : 1;
}

function resolveAzureFormat(outputFormat) {
  const norm = String(outputFormat || '').trim().toLowerCase();
  if (!norm || norm === 'opus' || norm === 'ogg_opus' || norm === 'ogg-16khz-16bit-mono-opus') {
    return { format: 'ogg-16khz-16bit-mono-opus', contentType: 'audio/ogg' };
  }
  if (norm === 'ogg-24khz-16bit-mono-opus') {
    return { format: 'ogg-24khz-16bit-mono-opus', contentType: 'audio/ogg' };
  }
  if (norm === 'wav' || norm === 'riff-16khz-16bit-mono-pcm') {
    return { format: 'riff-16khz-16bit-mono-pcm', contentType: 'audio/wav' };
  }
  return { format: 'audio-24khz-48kbitrate-mono-mp3', contentType: 'audio/mpeg' };
}

function resolveVolcengineFormat(outputFormat) {
  const norm = String(outputFormat || '').trim().toLowerCase();
  if (!norm || norm === 'opus' || norm === 'ogg_opus' || norm === 'ogg-16khz-16bit-mono-opus') {
    return { encoding: 'ogg_opus', contentType: 'audio/ogg', sampleRate: 16000 };
  }
  if (norm === 'wav' || norm === 'pcm') {
    return { encoding: 'wav', contentType: 'audio/wav', sampleRate: 16000 };
  }
  return { encoding: 'mp3', contentType: 'audio/mpeg', sampleRate: 24000 };
}

function makeDirectError(message, { provider = '', status = 0, code = '' } = {}) {
  const err = new Error(message);
  err.provider = provider;
  if (status > 0) err.upstreamStatus = status;
  if (code) err.code = code;
  return err;
}

function parseVolcengineStreamLine(line, httpStatus = 200) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;
  const jsonText = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
  if (!jsonText) return null;
  let obj;
  try { obj = JSON.parse(jsonText); } catch { return null; }
  const rawCode = obj?.header?.code ?? obj?.code;
  if (rawCode !== undefined && rawCode !== null && rawCode !== '' && Number(rawCode) !== 0 && Number(rawCode) !== 20000000) {
    const msg = String(obj?.header?.message || obj?.message || 'upstream error').slice(0, 200);
    throw makeDirectError(`Volcengine direct TTS failed (${rawCode}): ${msg}`, {
      provider: 'volcengine',
      status: httpStatus,
      code: String(rawCode),
    });
  }
  if (typeof obj?.data === 'string' && obj.data.length > 0) {
    return Buffer.from(obj.data, 'base64');
  }
  return null;
}

export function createDirectSpeechClient({
  issueToken,
  buildAzureSsml,
  fetchWithTimeout,
  fetchImpl = globalThis.fetch,
  wsImpl = globalThis.WebSocket,
  timeoutMs = 15_000,
  nowImpl = Date.now,
} = {}) {
  const tokenCache = new Map();

  async function getCredential(provider, { forceRefresh = false } = {}) {
    const key = String(provider || '').trim().toLowerCase();
    const now = nowImpl();
    if (!forceRefresh) {
      const cached = tokenCache.get(key);
      if (cached && cached.expiresAt > now + TOKEN_REFRESH_MARGIN_MS) {
        return cached;
      }
    }
    const issued = await issueToken({ provider: key });
    const ttlSec = Math.max(60, Number(issued?.expiresInSeconds) || (key === 'volcengine' ? 600 : 540));
    const rawRegion = String(issued?.region || '').trim().toLowerCase();
    const region = AZURE_REGION_RE.test(rawRegion) ? rawRegion : '';
    const rawTtsEndpoint = String(issued?.ttsEndpoint || '').trim();
    const ttsEndpoint = key === 'volcengine' ? parseTrustedVolcengineTtsUrl(rawTtsEndpoint) : '';
    const tts3WsEndpoint = key === 'volcengine'
      ? (parseTrustedVolcengineTts3WsBase(issued?.tts3WsEndpoint) || DEFAULT_VOLCENGINE_TTS3_WS_BASE)
      : '';
    const tts3HttpEndpoint = key === 'volcengine'
      ? (parseTrustedVolcengineTts3HttpBase(issued?.tts3HttpEndpoint) || DEFAULT_VOLCENGINE_TTS3_HTTP_BASE)
      : '';
    const entry = {
      provider: key,
      token: String(issued?.token || '').trim(),
      region,
      ttsEndpoint,
      tts3WsEndpoint,
      tts3HttpEndpoint,
      defaultVoice: String(issued?.defaultVoice || '').trim(),
      defaultLanguage: String(issued?.defaultLanguage || '').trim(),
      expiresAt: now + ttlSec * 1000,
    };
    if (!entry.token || (key === 'azure' && !entry.region) || (key === 'volcengine' && !entry.ttsEndpoint)) {
      throw makeDirectError(`Direct ${key} speech token response missing or invalid credentials.`, {
        provider: key,
        code: 'DIRECT_TOKEN_INCOMPLETE',
      });
    }
    tokenCache.set(key, entry);
    return entry;
  }

  function invalidateCredential(provider) {
    tokenCache.delete(String(provider || '').trim().toLowerCase());
  }

  async function synthesizeAzureDirect({ text, voice = '', lang = 'zh-CN', style = '', rate = '', outputFormat = 'opus' }) {
    const { format, contentType } = resolveAzureFormat(outputFormat);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const cred = await getCredential('azure', { forceRefresh: attempt > 0 });
      const resolvedVoice = voice && AZURE_VOICE_RE.test(voice)
        ? voice
        : (cred.defaultVoice || DEFAULT_AZURE_VOICE);
      const ssml = buildAzureSsml(text, {
        voice: resolvedVoice,
        lang: lang || cred.defaultLanguage || 'zh-CN',
        style,
        rate,
      });
      const res = await fetchWithTimeout(
        fetchImpl,
        `https://${cred.region}.tts.speech.microsoft.com/cognitiveservices/v1`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cred.token}`,
            'Content-Type': 'application/ssml+xml',
            'X-Microsoft-OutputFormat': format,
            'User-Agent': 'web-agent-hub-stackchan-gateway',
          },
          body: ssml,
        },
        timeoutMs,
      );
      if (res.status === 401 && attempt === 0) {
        invalidateCredential('azure');
        continue;
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw makeDirectError(
          `Azure direct TTS failed (${res.status}): ${String(detail || res.statusText || 'unknown').slice(0, 200)}`,
          { provider: 'azure', status: res.status, code: 'SPEECH_UPSTREAM_ERROR' },
        );
      }
      const audio = Buffer.from(await res.arrayBuffer());
      if (audio.length === 0) {
        throw makeDirectError('Azure direct TTS returned empty audio.', {
          provider: 'azure',
          status: res.status,
          code: 'SPEECH_EMPTY_AUDIO',
        });
      }
      return { audio, contentType, provider: 'azure', direct: true };
    }
    throw makeDirectError('Azure direct TTS failed after token refresh.', { provider: 'azure', status: 401 });
  }

  async function synthesizeVolcengineDirect({ text, voice = '', rate = '', outputFormat = 'opus' }) {
    const { encoding, contentType, sampleRate } = resolveVolcengineFormat(outputFormat);
    const speedRatio = parseVolcengineSpeedRatio(rate);
    const speechRate = Math.max(-50, Math.min(100, Math.round((speedRatio - 1) * 100)));

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const cred = await getCredential('volcengine', { forceRefresh: attempt > 0 });
      const resolvedVoice = voice && VOLCENGINE_VOICE_RE.test(voice)
        ? voice
        : (cred.defaultVoice || DEFAULT_VOLCENGINE_VOICE);
      const useTts3 = isVolcengineTts3Voice(resolvedVoice);
      const resourceId = /_uranus_|_v2_/i.test(resolvedVoice) ? 'seed-tts-2.0' : 'seed-tts-1.0';
      const endpoint = useTts3
        ? `${cred.tts3HttpEndpoint || DEFAULT_VOLCENGINE_TTS3_HTTP_BASE}/${encodeURIComponent(resolvedVoice)}/streaming`
        : (cred.ttsEndpoint || DEFAULT_VOLCENGINE_TTS_V3_ENDPOINT);
      const tts3Fmt = encoding === 'wav' ? 'pcm' : encoding;
      const tts3Sr = tts3Fmt === 'ogg_opus' ? 48000 : (tts3Fmt === 'pcm' ? 16000 : sampleRate);
      const payload = useTts3
        ? {
            model_id: DEFAULT_VOLCENGINE_TTS3_MODEL,
            text,
            language_code: 'zh',
            output_format: tts3Fmt === 'pcm'
              ? { format: 'pcm', sample_rate: tts3Sr }
              : { format: tts3Fmt, sample_rate: tts3Sr, bit_rate: 64000 },
            voice_settings: { speed: Math.max(0.5, Math.min(2.0, speedRatio)), volume: 1.0, pitch: 0 },
            text_normalization: true,
            enable_inline_tag: false,
          }
        : {
            user: { uid: 'web-agent-hub-gateway' },
            req_params: {
              text,
              speaker: resolvedVoice,
              audio_params: {
                format: encoding,
                sample_rate: sampleRate,
                ...(speechRate !== 0 ? { speech_rate: speechRate } : {}),
              },
            },
          };
      const reqHeaders = useTts3
        ? {
            'X-Api-Key': cred.token,
            'X-Request-Id': crypto.randomUUID(),
            'Content-Type': 'application/json',
          }
        : {
            'X-Api-Key': cred.token,
            'X-Api-Resource-Id': resourceId,
            'X-Api-Request-Id': crypto.randomUUID(),
            'Content-Type': 'application/json',
          };
      const res = await fetchWithTimeout(
        fetchImpl,
        endpoint,
        {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify(payload),
        },
        timeoutMs,
      );
      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        invalidateCredential('volcengine');
        continue;
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw makeDirectError(
          `Volcengine direct TTS failed (${res.status}): ${String(detail || res.statusText || 'unknown').slice(0, 200)}`,
          { provider: 'volcengine', status: res.status, code: 'SPEECH_UPSTREAM_ERROR' },
        );
      }
      const rawText = await res.text();
      const chunks = [];
      const lineParser = useTts3 ? parseVolcengineTts3StreamLine : parseVolcengineStreamLine;
      for (const line of String(rawText || '').split(/\r?\n/)) {
        const audioChunk = lineParser(line, res.status);
        if (audioChunk && audioChunk.length > 0) chunks.push(audioChunk);
      }
      let audio = chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
      if (audio.length === 0) {
        throw makeDirectError('Volcengine direct TTS returned empty audio.', {
          provider: 'volcengine',
          status: res.status,
          code: 'SPEECH_EMPTY_AUDIO',
        });
      }
      if (useTts3 && encoding === 'wav') {
        const hdr = Buffer.alloc(44);
        hdr.write('RIFF', 0, 'ascii');
        hdr.writeUInt32LE(36 + audio.length, 4);
        hdr.write('WAVEfmt ', 8, 'ascii');
        hdr.writeUInt32LE(16, 16);
        hdr.writeUInt16LE(1, 20);
        hdr.writeUInt16LE(1, 22);
        hdr.writeUInt32LE(tts3Sr, 24);
        hdr.writeUInt32LE(tts3Sr * 2, 28);
        hdr.writeUInt16LE(2, 32);
        hdr.writeUInt16LE(16, 34);
        hdr.write('data', 36, 'ascii');
        hdr.writeUInt32LE(audio.length, 40);
        audio = Buffer.concat([hdr, audio]);
      }
      return { audio, contentType, provider: 'volcengine', direct: true };
    }
    throw makeDirectError('Volcengine direct TTS failed after credential refresh.', { provider: 'volcengine', status: 401 });
  }

  /**
   * Stream raw 16kHz PCM16 chunks incrementally from Volcengine v3 HTTP unidirectional TTS
   * as SSE/NDJSON lines arrive on res.body (zero whole-sentence buffering).
   */
  async function synthesizeVolcengineDirectStream({ text, voice = '', rate = '', sampleRate = 16000, signal = null }) {
    const safeSr = Math.max(8000, Math.min(48000, Math.floor(Number(sampleRate) || 16000)));
    const speedRatio = parseVolcengineSpeedRatio(rate);
    const speechRate = Math.max(-50, Math.min(100, Math.round((speedRatio - 1) * 100)));
    const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15_000;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
      }
      const cred = await getCredential('volcengine', { forceRefresh: attempt > 0 });
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
      }
      const resolvedVoice = voice && VOLCENGINE_VOICE_RE.test(voice)
        ? voice
        : (cred.defaultVoice || DEFAULT_VOLCENGINE_VOICE);
      const useTts3 = isVolcengineTts3Voice(resolvedVoice);
      const lineParser = useTts3 ? parseVolcengineTts3StreamLine : parseVolcengineStreamLine;
      const resourceId = /_uranus_|_v2_/i.test(resolvedVoice) ? 'seed-tts-2.0' : 'seed-tts-1.0';
      const endpoint = useTts3
        ? `${cred.tts3HttpEndpoint || DEFAULT_VOLCENGINE_TTS3_HTTP_BASE}/${encodeURIComponent(resolvedVoice)}/streaming`
        : (cred.ttsEndpoint || DEFAULT_VOLCENGINE_TTS_V3_ENDPOINT);
      const payload = useTts3
        ? {
            model_id: DEFAULT_VOLCENGINE_TTS3_MODEL,
            text,
            language_code: 'zh',
            output_format: { format: 'pcm', sample_rate: safeSr },
            voice_settings: { speed: Math.max(0.5, Math.min(2.0, speedRatio)), volume: 1.0, pitch: 0 },
            text_normalization: true,
            enable_inline_tag: false,
          }
        : {
            user: { uid: 'web-agent-hub-gateway' },
            req_params: {
              text,
              speaker: resolvedVoice,
              audio_params: {
                format: 'pcm',
                sample_rate: safeSr,
                ...(speechRate !== 0 ? { speech_rate: speechRate } : {}),
              },
            },
          };
      const reqHeaders = useTts3
        ? {
            'X-Api-Key': cred.token,
            'X-Request-Id': crypto.randomUUID(),
            'Content-Type': 'application/json',
          }
        : {
            'X-Api-Key': cred.token,
            'X-Api-Resource-Id': resourceId,
            'X-Api-Request-Id': crypto.randomUUID(),
            'Content-Type': 'application/json',
          };

      const reqCtrl = new AbortController();
      let timeoutErr = null;
      const onExtAbort = () => {
        if (!reqCtrl.signal.aborted) reqCtrl.abort(signal?.reason || new Error('Aborted'));
      };
      if (signal) {
        if (signal.aborted) onExtAbort();
        else signal.addEventListener('abort', onExtAbort, { once: true });
      }

      let timer = null;
      const armTimer = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          if (!timeoutErr && !signal?.aborted) {
            timeoutErr = makeDirectError(
              `Volcengine direct streaming TTS timed out after ${safeTimeout}ms`,
              { provider: 'volcengine', code: 'ETIMEDOUT' },
            );
          }
          if (!reqCtrl.signal.aborted) reqCtrl.abort(timeoutErr || new Error(`Volcengine direct streaming TTS timed out after ${safeTimeout}ms`));
        }, safeTimeout);
        timer.unref?.();
      };
      const disarm = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (signal) signal.removeEventListener('abort', onExtAbort);
      };

      armTimer();
      let res;
      try {
        res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify(payload),
          signal: reqCtrl.signal,
        });
      } catch (err) {
        disarm();
        if (timeoutErr && !signal?.aborted) throw timeoutErr;
        throw err;
      }

      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        disarm();
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        try { res.body?.destroy?.(); } catch { /* ignore */ }
        invalidateCredential('volcengine');
        continue;
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        disarm();
        if (timeoutErr && !signal?.aborted) throw timeoutErr;
        throw makeDirectError(
          `Volcengine direct TTS failed (${res.status}): ${String(detail || res.statusText || 'unknown').slice(0, 200)}`,
          { provider: 'volcengine', status: res.status, code: 'SPEECH_UPSTREAM_ERROR' },
        );
      }

      const httpStatus = res.status;
      let streamStarted = false;
      const cancelRawBody = () => {
        try { res.body?.cancel?.().catch?.(() => {}); } catch { /* ignore */ }
        try { res.body?.destroy?.(); } catch { /* ignore */ }
      };
      const onPreStartAbort = () => {
        if (streamStarted) return;
        disarm();
        cancelRawBody();
      };
      if (reqCtrl.signal.aborted) {
        onPreStartAbort();
      } else {
        reqCtrl.signal.addEventListener('abort', onPreStartAbort, { once: true });
      }

      async function* streamChunks() {
        streamStarted = true;
        reqCtrl.signal.removeEventListener('abort', onPreStartAbort);
        if (timeoutErr && !signal?.aborted) {
          disarm();
          cancelRawBody();
          throw timeoutErr;
        }
        if (reqCtrl.signal.aborted) {
          disarm();
          cancelRawBody();
          return;
        }

        let emittedBytes = 0;
        let reader = null;
        let activeIter = null;
        let streamDone = false;
        let wakeAbortWaiter = null;
        const abortPromise = new Promise((resolve) => {
          wakeAbortWaiter = () => resolve({ value: undefined, done: true, aborted: true });
        });
        const onStreamAbort = () => {
          try { reader?.cancel?.().catch?.(() => {}); } catch { /* ignore */ }
          try { activeIter?.return?.().catch?.(() => {}); } catch { /* ignore */ }
          cancelRawBody();
          wakeAbortWaiter?.();
        };
        reqCtrl.signal.addEventListener('abort', onStreamAbort, { once: true });
        try {
          if (res.body && typeof res.body.getReader === 'function') {
            reader = res.body.getReader();
            const dec = new TextDecoder('utf-8');
            let carry = '';
            while (!reqCtrl.signal.aborted) {
              const readP = reader.read();
              readP.catch(() => {});
              const step = await Promise.race([readP, abortPromise]);
              if (step?.done || step?.aborted || reqCtrl.signal.aborted) {
                if (step?.done && !step?.aborted && !reqCtrl.signal.aborted) streamDone = true;
                break;
              }
              armTimer();
              carry += dec.decode(step.value, { stream: true });
              const lines = carry.split(/\r?\n/);
              carry = lines.pop() || '';
              for (const line of lines) {
                if (reqCtrl.signal.aborted) break;
                const audioChunk = lineParser(line, httpStatus);
                if (audioChunk && audioChunk.length > 0) {
                  emittedBytes += audioChunk.length;
                  yield audioChunk;
                  if (reqCtrl.signal.aborted) break;
                }
              }
            }
            const tail = `${carry}${dec.decode()}`;
            if (tail && !reqCtrl.signal.aborted) {
              for (const line of tail.split(/\r?\n/)) {
                if (reqCtrl.signal.aborted) break;
                const audioChunk = lineParser(line, httpStatus);
                if (audioChunk && audioChunk.length > 0) {
                  emittedBytes += audioChunk.length;
                  yield audioChunk;
                  if (reqCtrl.signal.aborted) break;
                }
              }
            }
          } else if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
            activeIter = res.body[Symbol.asyncIterator]();
            const dec = new TextDecoder('utf-8');
            let carry = '';
            while (!reqCtrl.signal.aborted) {
              const nextP = activeIter.next();
              nextP.catch(() => {});
              const step = await Promise.race([nextP, abortPromise]);
              if (step?.done || step?.aborted || reqCtrl.signal.aborted) {
                if (step?.done && !step?.aborted && !reqCtrl.signal.aborted) streamDone = true;
                break;
              }
              armTimer();
              carry += dec.decode(step.value, { stream: true });
              const lines = carry.split(/\r?\n/);
              carry = lines.pop() || '';
              for (const line of lines) {
                if (reqCtrl.signal.aborted) break;
                const audioChunk = lineParser(line, httpStatus);
                if (audioChunk && audioChunk.length > 0) {
                  emittedBytes += audioChunk.length;
                  yield audioChunk;
                  if (reqCtrl.signal.aborted) break;
                }
              }
            }
            const tail = `${carry}${dec.decode()}`;
            if (tail && !reqCtrl.signal.aborted) {
              for (const line of tail.split(/\r?\n/)) {
                if (reqCtrl.signal.aborted) break;
                const audioChunk = lineParser(line, httpStatus);
                if (audioChunk && audioChunk.length > 0) {
                  emittedBytes += audioChunk.length;
                  yield audioChunk;
                  if (reqCtrl.signal.aborted) break;
                }
              }
            }
          } else {
            const textP = res.text();
            textP.catch(() => {});
            const rawText = await Promise.race([textP, abortPromise]);
            if (typeof rawText === 'string' && !reqCtrl.signal.aborted) {
              streamDone = true;
              for (const line of rawText.split(/\r?\n/)) {
                if (reqCtrl.signal.aborted) break;
                const audioChunk = lineParser(line, httpStatus);
                if (audioChunk && audioChunk.length > 0) {
                  emittedBytes += audioChunk.length;
                  yield audioChunk;
                  if (reqCtrl.signal.aborted) break;
                }
              }
            }
          }
          if (timeoutErr && !signal?.aborted) {
            throw timeoutErr;
          }
          if (emittedBytes === 0 && !reqCtrl.signal.aborted) {
            throw makeDirectError('Volcengine direct TTS returned empty audio.', {
              provider: 'volcengine',
              status: httpStatus,
              code: 'SPEECH_EMPTY_AUDIO',
            });
          }
        } catch (err) {
          if (timeoutErr && !signal?.aborted) throw timeoutErr;
          throw err;
        } finally {
          reqCtrl.signal.removeEventListener('abort', onStreamAbort);
          disarm();
          if (reader) {
            if (!streamDone) {
              try { await reader.cancel(); } catch { /* ignore */ }
            }
            try { reader.releaseLock(); } catch { /* ignore */ }
          } else if (activeIter) {
            if (!streamDone) {
              cancelRawBody();
              if (reqCtrl.signal.aborted) {
                // AsyncGeneratorEnqueue serializes .return() behind any still-pending .next();
                // fire non-blocking so mid-read abort/timeout never deadlocks in finally.
                try { Promise.resolve(activeIter.return?.()).catch(() => {}); } catch { /* ignore */ }
              } else {
                try { await activeIter.return?.(); } catch { /* ignore */ }
              }
            }
          } else if (!streamDone) {
            cancelRawBody();
          }
        }
      }

      return {
        provider: 'volcengine',
        direct: true,
        stream: true,
        format: 'pcm',
        sampleRate: safeSr,
        channels: 1,
        chunks: streamChunks(),
      };
    }
    throw makeDirectError('Volcengine direct TTS failed after credential refresh.', { provider: 'volcengine', status: 401 });
  }

  async function transcribeAzureDirect({ audioBuffer, contentType = 'audio/wav; codecs=audio/pcm; samplerate=16000', language = 'zh-CN' }) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const cred = await getCredential('azure', { forceRefresh: attempt > 0 });
      const lang = language || cred.defaultLanguage || 'zh-CN';
      const endpoint = `https://${cred.region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${encodeURIComponent(lang)}&format=detailed`;
      const res = await fetchWithTimeout(
        fetchImpl,
        endpoint,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cred.token}`,
            'Content-Type': contentType,
            Accept: 'application/json',
            'User-Agent': 'web-agent-hub-stackchan-gateway',
          },
          body: audioBuffer,
        },
        timeoutMs,
      );
      if (res.status === 401 && attempt === 0) {
        invalidateCredential('azure');
        continue;
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw makeDirectError(
          `Azure direct STT failed (${res.status}): ${String(detail || res.statusText || 'unknown').slice(0, 200)}`,
          { provider: 'azure', status: res.status, code: 'SPEECH_UPSTREAM_ERROR' },
        );
      }
      const data = await res.json();
      const best = Array.isArray(data?.NBest) && data.NBest.length > 0 ? data.NBest[0] : null;
      const text = String(data?.DisplayText ?? best?.Display ?? '').trim();
      const confidence = typeof best?.Confidence === 'number' && Number.isFinite(best.Confidence) ? best.Confidence : null;
      return {
        text,
        confidence,
        segments: [],
        speakerCount: 0,
        formattedText: text,
        provider: 'azure',
        direct: true,
        raw: data,
      };
    }
    throw makeDirectError('Azure direct STT failed after token refresh.', { provider: 'azure', status: 401 });
  }

  async function openVolcengineTts3Bidirectional({
    voice = '',
    rate = '',
    sampleRate = 16000,
    languageCode = 'zh',
    signal = null,
    allowLoopbackWs = false,
  } = {}) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
    }
    const cred = await getCredential('volcengine');
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
    }
    const resolvedVoice = voice && VOLCENGINE_VOICE_RE.test(voice)
      ? voice
      : (cred.defaultVoice || DEFAULT_VOLCENGINE_VOICE);
    if (!isVolcengineTts3Voice(resolvedVoice)) return null;
    const speedRatio = parseVolcengineSpeedRatio(rate);
    return openVolcengineTts3BidirectionalSession({
      apiKey: cred.token,
      voice: resolvedVoice,
      wsBaseUrl: cred.tts3WsEndpoint || DEFAULT_VOLCENGINE_TTS3_WS_BASE,
      sampleRate,
      speed: Math.max(0.5, Math.min(2.0, speedRatio)),
      languageCode,
      signal,
      inactivityTimeoutMs: timeoutMs,
      allowLoopbackWs,
      wsImpl,
      onAuthError: () => invalidateCredential('volcengine'),
    });
  }

  return {
    getCredential,
    invalidateCredential,
    synthesizeAzureDirect,
    synthesizeVolcengineDirect,
    synthesizeVolcengineDirectStream,
    openVolcengineTts3Bidirectional,
    transcribeAzureDirect,
  };
}
