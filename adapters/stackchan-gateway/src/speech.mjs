import {
  parseHubErrorResponse, wrapPcm16AsWav, escapeSsml, buildAzureSsml,
  normalizeSpeechSpeed, normalizeSpeechPitch, speechSpeedToRateString,
} from './speechErrors.mjs';
import { createDirectSpeechClient, inferDirectTtsProvider } from './directSpeech.mjs';
import { createSpeechTokenManager } from './speechTokenManager.mjs';
import { createCapabilityUsageTracker, trackDirectSpeechCall, wrapDirectTtsStream, wrapBidirectionalTtsSession } from './capabilityUsageTracker.mjs';
import {
  ASR_CIRCUIT_PROVIDERS,
  normalizeAsrCircuitProvider,
  isCapabilityProviderUsable,
  createAsrCircuitBreaker,
} from './asrCircuitBreaker.mjs';

export { createAsrCircuitBreaker, wrapPcm16AsWav, escapeSsml, buildAzureSsml };

function inferAudioContentType(outputFormat, headerValue) {
  if (headerValue) return headerValue;
  const lower = String(outputFormat || '').toLowerCase();
  if (lower.includes('mp3')) return 'audio/mpeg';
  if (lower.includes('riff') || lower.includes('wav')) return 'audio/wav';
  if (lower.includes('ogg') || lower.includes('opus')) return 'audio/ogg';
  if (lower.includes('pcm')) return 'audio/pcm';
  return 'application/octet-stream';
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function createAzureSpeechProvider({
  key = '',
  region = '',
  sttLanguage = 'zh-CN',
  ttsVoice = 'zh-CN-XiaoxiaoNeural',
  ttsOutputFormat = 'ogg-16khz-16bit-mono-opus',
  ttsSpeed = 1.0,
  ttsPitch = 0,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
} = {}) {
  const cleanKey = String(key || '').trim();
  const cleanRegion = String(region || '').trim();
  const configured = Boolean(cleanKey && cleanRegion);
  let activeSpeed = normalizeSpeechSpeed(ttsSpeed) ?? 1.0;
  let activePitch = normalizeSpeechPitch(ttsPitch) ?? 0;

  async function transcribe(
    audioBuffer,
    { contentType = 'audio/wav; codecs=audio/pcm; samplerate=16000', language = sttLanguage } = {},
  ) {
    if (!configured) {
      throw new Error('Azure Speech STT is not configured (missing key or region).');
    }
    const body = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer || []);
    if (body.length === 0) {
      throw new Error('Audio buffer for transcription must not be empty.');
    }

    const url =
      `https://${cleanRegion}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1` +
      `?language=${encodeURIComponent(language)}&format=detailed`;

    const res = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': cleanKey,
          'Content-Type': contentType,
          Accept: 'application/json',
        },
        body,
      },
      timeoutMs,
    );

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      const err = new Error(`Azure Speech STT failed (${res.status}): ${detail.slice(0, 300)}`);
      err.status = res.status;
      err.upstreamStatus = res.status;
      err.provider = 'azure';
      throw err;
    }

    const raw = await res.json();
    const nbest0 = Array.isArray(raw?.NBest) && raw.NBest.length > 0 ? raw.NBest[0] : null;
    const text = String(raw?.DisplayText || nbest0?.Display || nbest0?.Lexical || '').trim();
    const confidence = typeof nbest0?.Confidence === 'number' ? nbest0.Confidence : null;
    return { text, confidence, segments: [], speakerCount: 0, formattedText: text, raw };
  }

  async function synthesize(
    text,
    { voice = ttsVoice, lang = sttLanguage, style = '', rate = '', pitch = '', outputFormat = ttsOutputFormat } = {},
  ) {
    if (!configured) {
      throw new Error('Azure Speech TTS is not configured (missing key or region).');
    }
    const input = String(text || '').trim();
    if (!input) {
      throw new Error('Text for synthesis must not be empty.');
    }

    const url = `https://${cleanRegion}.tts.speech.microsoft.com/cognitiveservices/v1`;
    const effectiveRate = rate || speechSpeedToRateString(activeSpeed);
    const effectivePitch = (pitch !== undefined && pitch !== null && pitch !== '') ? pitch : (activePitch !== 0 ? activePitch : '');
    const ssml = buildAzureSsml(input, { voice, lang, style, rate: effectiveRate, pitch: effectivePitch });

    const res = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': cleanKey,
          'Content-Type': 'application/ssml+xml',
          'X-Microsoft-OutputFormat': outputFormat === 'mp3' ? 'audio-24khz-48kbitrate-mono-mp3' : outputFormat,
          'User-Agent': 'web-agent-hub-stackchan-gateway',
        },
        body: ssml,
      },
      timeoutMs,
    );

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      const err = new Error(`Azure Speech TTS failed (${res.status}): ${detail.slice(0, 300)}`);
      err.status = res.status;
      err.upstreamStatus = res.status;
      err.provider = 'azure';
      throw err;
    }

    const arrayBuf = await res.arrayBuffer();
    const audio = Buffer.from(arrayBuf);
    const headerType = typeof res.headers?.get === 'function' ? res.headers.get('content-type') : '';
    return {
      audio,
      contentType: inferAudioContentType(outputFormat, headerType),
    };
  }

  return {
    configured,
    getTtsProvider: () => 'azure',
    getVoice: () => ttsVoice,
    getTtsLanguage: () => sttLanguage,
    getSpeed: () => activeSpeed,
    getPitch: () => activePitch,
    setSpeed(v) { const n = normalizeSpeechSpeed(v); if (n === null) return { ok: false, error: 'speed must be between 0.5 and 2.0.' }; activeSpeed = n; return { ok: true, speed: activeSpeed }; },
    setPitch(v) { const n = normalizeSpeechPitch(v); if (n === null) return { ok: false, error: 'pitch must be between -12 and 12.' }; activePitch = n; return { ok: true, pitch: activePitch }; },
    transcribe,
    synthesize,
  };
}

export const HUB_SPEECH_PROVIDERS = Object.freeze(['auto', 'azure', 'volcengine']);

export function parseSpeechVoiceCommand(transcript) {
  const text = String(transcript || '').trim().replace(/[。！？!?.\s]+$/g, '');
  if (!text || text.length > 64) return { matched: false };

  const matchTarget = (body, hasSpeechCue) => {
    const clean = body.trim();
    if (/^(?:火山引擎|火山|豆包|volcengine)(?:\s*(?:语音|音色|speech|tts|stt))?$/i.test(clean)) {
      if (hasSpeechCue || /(?:语音|音色|speech|tts|stt|volcengine)$/i.test(clean)) {
        return { matched: true, provider: 'volcengine', label: '火山豆包语音' };
      }
      return { matched: true, provider: 'volcengine', label: '火山豆包语音' };
    }
    if (/^(?:azure|微软)(?:\s*(?:语音|音色|speech|tts|stt))?$/i.test(clean)) {
      return { matched: true, provider: 'azure', label: 'Azure Speech' };
    }
    if (hasSpeechCue && /^(?:自动|默认|自动模式|auto|default)$/i.test(clean)) {
      return { matched: true, provider: 'auto', label: '自动模式' };
    }
    return { matched: false };
  };

  // Explicit Chinese switch verbs: 切换语音到火山 / 换成豆包语音 / 改用火山 / 语音设为豆包 / 恢复语音为默认
  const zhSwitch = text.match(
    /^(?:请|帮我)?(?:(?:把)?(语音提供方|语音服务|语音|音色)\s*(?:切换|切|换成|改用|设为|设置为|恢复)(?:一下)?(?:到|为)?|(?:切换|切|换成|改用|设为|设置为|恢复)(?:一下)?\s*(语音提供方|语音服务|语音|音色)?\s*(?:到|为)?)\s*(.+)$/i,
  );
  if (zhSwitch) {
    return matchTarget(zhSwitch[3], Boolean(zhSwitch[1] || zhSwitch[2]));
  }

  // Generic Chinese "用/使用" requires an explicit speech/voice suffix so engineering prompts never false-trigger
  const zhUse = text.match(/^(?:请|帮我)?(?:使用|用)\s*(.+?(?:语音|音色|speech|tts|stt))$/i);
  if (zhUse) {
    return matchTarget(zhUse[1], true);
  }

  // Explicit English commands: "switch [speech|voice] to volcengine|azure|auto"
  const enSwitch = text.match(/^(?:please\s+)?switch\s+(?:(speech|voice|tts)\s+)?to\s+(.+)$/i);
  if (enSwitch) {
    return matchTarget(enSwitch[2], Boolean(enSwitch[1]));
  }

  const enUse = text.match(/^(?:please\s+)?use\s+(.+\s+(?:speech|voice|tts))$/i);
  if (enUse) {
    return matchTarget(enUse[1], true);
  }

  return { matched: false };
}

export function createHubSpeechProvider({
  hubUrl = '',
  authHeader = '',
  cookie = '',
  hostToken = '',
  speechProvider = 'auto',
  sttLanguage = 'zh-CN',
  diarization = true,
  maxSpeakers = 4,
  ttsVoice = '',
  ttsOutputFormat = 'opus',
  ttsSpeed = 1.0,
  ttsPitch = 0,
  directSpeech = false,
  fetchImpl = globalThis.fetch,
  wsImpl = globalThis.WebSocket,
  timeoutMs = 15_000,
  capabilitiesTtlMs = 30_000,
  asrCircuitFailureThreshold = 3,
  asrCircuitCooldownMs = 10 * 60_000,
  usageTracker = createCapabilityUsageTracker(),
  nowImpl = Date.now,
  logger = console,
} = {}) {
  const enableDirectSpeech = Boolean(directSpeech);
  const baseUrl = String(hubUrl || '').trim().replace(/\/+$/, '');
  const cleanAuth = String(authHeader || '').trim();
  const cleanCookie = String(cookie || '').trim();
  const cleanHostToken = String(hostToken || '').trim();
  const configured = Boolean(baseUrl && (cleanAuth || cleanCookie || cleanHostToken));
  const initialProvider = String(speechProvider || 'auto').trim().toLowerCase();
  const defaultDiarization = diarization !== false;
  const clampMaxSpeakers = (value, fallback) => {
    const num = Number(value);
    return Number.isInteger(num) ? Math.min(8, Math.max(2, num)) : fallback;
  };
  const defaultMaxSpeakers = clampMaxSpeakers(maxSpeakers, 4);
  let activeProvider = HUB_SPEECH_PROVIDERS.includes(initialProvider) ? initialProvider : 'auto';
  let activeAsrProvider = activeProvider;
  let activeTtsProvider = activeProvider;
  let activeVoice = String(ttsVoice || '').trim();
  let activeSpeed = normalizeSpeechSpeed(ttsSpeed) ?? 1.0;
  let activePitch = normalizeSpeechPitch(ttsPitch) ?? 0;
  let lastAsrProvider = '';
  let lastTtsProvider = '';
  let capabilitiesCache = null;
  const asrCircuit = createAsrCircuitBreaker({
    failureThreshold: asrCircuitFailureThreshold,
    cooldownMs: asrCircuitCooldownMs,
    nowImpl,
  });
  const tokenManager = createSpeechTokenManager({
    issueToken: (opts) => issueToken(opts),
    nowImpl,
  });
  const directClient = createDirectSpeechClient({
    tokenManager,
    issueToken: (opts) => issueToken(opts),
    buildAzureSsml,
    fetchWithTimeout,
    fetchImpl,
    wsImpl,
    timeoutMs,
    nowImpl,
  });

  function resolveAsrProvider({ preferredProvider = '', restOnly = false } = {}) {
    if (activeAsrProvider === 'azure' || activeAsrProvider === 'volcengine') {
      return activeAsrProvider;
    }
    const rawCaps = capabilitiesCache?.data || null;
    if (restOnly) {
      // Azure is the only REST backend; a cold cache isn't an explicit opt-out.
      return rawCaps?.providers?.azure?.configured === false || asrCircuit.isTripped('azure') ? '' : 'azure';
    }
    const avail = rawCaps?.providers
      ? ASR_CIRCUIT_PROVIDERS.filter((p) => isCapabilityProviderUsable(rawCaps, p))
      : null;
    const pref = normalizeAsrCircuitProvider(preferredProvider || rawCaps?.defaultProvider || '');
    return asrCircuit.selectProvider({
      configuredProvider: 'auto',
      preferredProvider: pref,
      availableProviders: avail && avail.length > 0 ? avail : null,
    });
  }

  function applyAsrCircuitToCapabilities(caps) {
    if (!caps || typeof caps !== 'object' || activeAsrProvider !== 'auto') return caps;
    const providers = caps.providers;
    if (!providers || typeof providers !== 'object') return caps;
    const usable = ASR_CIRCUIT_PROVIDERS.filter((p) => isCapabilityProviderUsable(caps, p));
    if (usable.length < 2) return caps;
    const rawDefault = normalizeAsrCircuitProvider(caps.defaultProvider) || usable[0];
    const selected = asrCircuit.selectProvider({
      configuredProvider: 'auto',
      preferredProvider: rawDefault,
      availableProviders: usable,
    });
    if (selected && selected !== rawDefault && selected !== 'auto') {
      return { ...caps, defaultProvider: selected };
    }
    return caps;
  }

  const getProvider = () => activeProvider;
  const getAsrProvider = () => activeAsrProvider;
  const getTtsProvider = () => activeTtsProvider;
  const getLastAsrProvider = () => lastAsrProvider;
  const getLastTtsProvider = () => lastTtsProvider;
  const getVoice = () => activeVoice;
  const getSpeed = () => activeSpeed;
  const getPitch = () => activePitch;

  function setVoice(nextVoice) {
    const clean = String(nextVoice || '').trim();
    if (clean && !/^[a-zA-Z0-9_.:-]{1,120}$/.test(clean)) return { ok: false, error: 'Invalid voice identifier.' };
    activeVoice = clean;
    return { ok: true, voice: activeVoice };
  }

  function setSpeed(nextSpeed) {
    const n = normalizeSpeechSpeed(nextSpeed);
    if (n === null) return { ok: false, error: 'speed must be a number between 0.5 and 2.0.' };
    activeSpeed = n;
    return { ok: true, speed: activeSpeed };
  }

  function setPitch(nextPitch) {
    const n = normalizeSpeechPitch(nextPitch);
    if (n === null) return { ok: false, error: 'pitch must be an integer between -12 and 12.' };
    activePitch = n;
    return { ok: true, pitch: activePitch };
  }

  function setProvider(next, { voice, asrProvider, ttsProvider, speed, pitch } = {}) {
    const hasNext = next !== undefined && next !== null && String(next).trim() !== '';
    const hasAsr = asrProvider !== undefined && asrProvider !== null && String(asrProvider).trim() !== '';
    const hasTts = ttsProvider !== undefined && ttsProvider !== null && String(ttsProvider).trim() !== '';
    const hasSpeed = speed !== undefined;
    const hasPitch = pitch !== undefined;
    if (!hasNext && !hasAsr && !hasTts && !hasSpeed && !hasPitch) {
      return { ok: false, error: `provider must be one of: ${HUB_SPEECH_PROVIDERS.join(', ')}.` };
    }
    const normNext = hasNext ? String(next).trim().toLowerCase() : '';
    const normAsr = hasAsr ? String(asrProvider).trim().toLowerCase() : '';
    const normTts = hasTts ? String(ttsProvider).trim().toLowerCase() : '';
    if (hasNext && !HUB_SPEECH_PROVIDERS.includes(normNext)) return { ok: false, error: `provider must be one of: ${HUB_SPEECH_PROVIDERS.join(', ')}.` };
    if (hasAsr && !HUB_SPEECH_PROVIDERS.includes(normAsr)) return { ok: false, error: `asrProvider must be one of: ${HUB_SPEECH_PROVIDERS.join(', ')}.` };
    if (hasTts && !HUB_SPEECH_PROVIDERS.includes(normTts)) return { ok: false, error: `ttsProvider must be one of: ${HUB_SPEECH_PROVIDERS.join(', ')}.` };
    const nextSpeed = hasSpeed ? normalizeSpeechSpeed(speed) : null;
    if (hasSpeed && nextSpeed === null) return { ok: false, error: 'speed must be a number between 0.5 and 2.0.' };
    const nextPitch = hasPitch ? normalizeSpeechPitch(pitch) : null;
    if (hasPitch && nextPitch === null) return { ok: false, error: 'pitch must be an integer between -12 and 12.' };
    if (voice !== undefined) {
      const voiceRes = setVoice(voice);
      if (!voiceRes.ok) return voiceRes;
    }
    const prevAsr = activeAsrProvider;
    if (hasNext) {
      activeProvider = normNext;
      if (!hasAsr) activeAsrProvider = normNext;
      if (!hasTts) activeTtsProvider = normNext;
    }
    if (hasAsr) activeAsrProvider = normAsr;
    if (hasTts) activeTtsProvider = normTts;
    if (!hasNext && (hasAsr || hasTts)) {
      activeProvider = activeAsrProvider === activeTtsProvider ? activeAsrProvider : activeTtsProvider;
    }
    if (hasSpeed) activeSpeed = nextSpeed;
    if (hasPitch) activePitch = nextPitch;
    if (hasNext || (hasAsr && (normAsr !== prevAsr || (!hasSpeed && !hasPitch && voice === undefined)))) asrCircuit.reset();
    return {
      ok: true,
      provider: activeProvider,
      asrProvider: activeAsrProvider,
      ttsProvider: activeTtsProvider,
      ...(voice !== undefined ? { voice: activeVoice } : {}),
      ...(hasSpeed ? { speed: activeSpeed } : {}),
      ...(hasPitch ? { pitch: activePitch } : {}),
    };
  }

  function buildHeaders(extra = {}) {
    const headers = { ...extra };
    if (cleanAuth) headers.Authorization = cleanAuth;
    if (cleanCookie) headers.Cookie = cleanCookie;
    if (cleanHostToken) headers['X-Hub-Host-Token'] = cleanHostToken;
    return headers;
  }

  async function transcribe(
    audioBuffer,
    {
      contentType = 'audio/wav; codecs=audio/pcm; samplerate=16000',
      lang = '',
      language = lang || sttLanguage,
      provider = activeAsrProvider,
      diarization: useDiarization = defaultDiarization,
      maxSpeakers: reqMaxSpeakers = defaultMaxSpeakers,
    } = {},
  ) {
    if (!configured) {
      throw new Error('Hub Speech STT is not configured (missing hubUrl or authentication credentials).');
    }
    const buf = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer || []);
    if (buf.length === 0) {
      throw new Error('Audio buffer for transcription must not be empty.');
    }
    let effectiveProvider = String(provider || activeAsrProvider || 'auto').trim().toLowerCase();
    if (effectiveProvider === 'auto' && activeAsrProvider === 'auto') {
      const resolved = resolveAsrProvider({ restOnly: true });
      if (resolved && resolved !== 'auto') effectiveProvider = resolved;
    }

    if (enableDirectSpeech && effectiveProvider === 'azure' && !useDiarization) {
      const isDirectSttTokenMissing = (e) => e?.code === 'DIRECT_TOKEN_INCOMPLETE' || e?.code === 'SPEECH_CAPABILITY_UNAVAILABLE' || e?.status === 404 || e?.status === 405 || e?.status === 501;
      try {
        const directRes = await trackDirectSpeechCall(usageTracker, {
          capability: 'speech.asr',
          provider: 'azure',
          model: `azure-stt-v1:${language}`,
          units: buf.length,
          audioDurationMs: (r) => (Number(r?.raw?.Duration) > 0 ? Math.round(Number(r.raw.Duration) / 10_000) : Math.round(Math.max(0, buf.length - 44) / 32)),
          isFallbackError: isDirectSttTokenMissing,
          nowImpl,
        }, () => directClient.transcribeAzureDirect({
          audioBuffer: buf,
          contentType,
          language,
        }));
        lastAsrProvider = 'azure';
        return directRes;
      } catch (err) {
        if (!isDirectSttTokenMissing(err)) throw err;
        logger?.debug?.(`[stackchan-gateway] direct Azure STT fallback to Hub: ${err?.message || err}`);
      }
    }

    const res = await fetchWithTimeout(
      fetchImpl,
      `${baseUrl}/api/speech/stt`,
      {
        method: 'POST',
        headers: buildHeaders({
          'Content-Type': 'application/json',
          Accept: 'application/json',
        }),
        body: JSON.stringify({
          audioBase64: buf.toString('base64'),
          contentType,
          language,
          provider: effectiveProvider,
          diarization: Boolean(useDiarization),
          maxSpeakers: clampMaxSpeakers(reqMaxSpeakers, defaultMaxSpeakers),
        }),
      },
      timeoutMs,
    );

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw parseHubErrorResponse(res.status, detail, {
        defaultProvider: effectiveProvider && effectiveProvider !== 'auto' ? effectiveProvider : '',
        operation: 'Hub Speech STT',
      });
    }

    const data = await res.json();
    const text = String(data?.text || '');
    const segments = Array.isArray(data?.segments) ? data.segments : [];
    const speakerCount = Number.isFinite(Number(data?.speakerCount))
      ? Math.max(0, Math.floor(Number(data.speakerCount)))
      : 0;
    const formattedText =
      typeof data?.formattedText === 'string' && data.formattedText.trim() ? data.formattedText : text;
    const resolvedSttProvider = String(data?.provider || effectiveProvider || '').trim();
    if (resolvedSttProvider) lastAsrProvider = resolvedSttProvider;
    return {
      text,
      confidence: data?.confidence ?? null,
      segments,
      speakerCount,
      formattedText,
      provider: resolvedSttProvider,
      raw: data,
    };
  }

  function isDirectTokenUnavailableError(err, extraCodes = []) {
    const code = String(err?.code || '').trim();
    if (
      code === 'DIRECT_TOKEN_INCOMPLETE'
      || code === 'SPEECH_CAPABILITY_UNAVAILABLE'
      || code === 'SPEECH_TOKEN_HOST_NOT_AUTHORIZED'
      || extraCodes.includes(code)
    ) {
      return true;
    }
    if (err?.status === 403 && !err?.upstreamStatus && (code === 'FORBIDDEN' || code === 'SPEECH_TOKEN_HOST_NOT_AUTHORIZED')) {
      return true;
    }
    return err?.status === 404 || err?.status === 405 || err?.status === 501;
  }

  async function synthesize(
    text,
    {
      voice = activeVoice,
      lang = sttLanguage,
      style = '',
      rate = '',
      pitch = '',
      outputFormat = ttsOutputFormat,
      provider = activeTtsProvider,
    } = {},
  ) {
    if (!configured) {
      throw new Error('Hub Speech TTS is not configured (missing hubUrl or authentication credentials).');
    }
    const input = String(text || '').trim();
    if (!input) {
      throw new Error('Text for synthesis must not be empty.');
    }
    const effectiveRate = rate || speechSpeedToRateString(activeSpeed);
    const hasExplicitPitch = pitch !== undefined && pitch !== null && pitch !== '';
    const effectivePitch = hasExplicitPitch ? pitch : (activePitch !== 0 ? activePitch : '');

    if (enableDirectSpeech) {
      const targetProvider = inferDirectTtsProvider({
        provider,
        voice,
        defaultProvider: capabilitiesCache?.data?.defaultProvider || '',
      });
      if (targetProvider === 'volcengine' || targetProvider === 'azure') {
        const canProxy = (err) => isDirectTokenUnavailableError(err, outputFormat === 'mp3' ? ['SPEECH_NOT_CONFIGURED'] : []);
        try {
          const directRes = await trackDirectSpeechCall(usageTracker, { capability: 'speech.tts', provider: targetProvider, model: targetProvider === 'volcengine' ? 'doubao-seed-tts-3.0' : 'azure-tts-v1', units: input.length, isFallbackError: canProxy, nowImpl }, () => (
            targetProvider === 'volcengine'
              ? directClient.synthesizeVolcengineDirect({ text: input, voice, rate: effectiveRate, pitch: effectivePitch, outputFormat })
              : directClient.synthesizeAzureDirect({ text: input, voice, lang, style, rate: effectiveRate, pitch: effectivePitch, outputFormat })
          ));
          lastTtsProvider = targetProvider;
          return directRes;
        } catch (err) {
          if (!canProxy(err)) throw err;
          logger?.debug?.(`[stackchan-gateway] direct ${targetProvider} TTS fallback to Hub: ${err?.message || err}`);
        }
      }
    }

    const res = await fetchWithTimeout(
      fetchImpl,
      `${baseUrl}/api/speech/tts`,
      {
        method: 'POST',
        headers: buildHeaders({
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          text: input,
          ...(voice ? { voice } : {}),
          ...(lang ? { lang } : {}),
          ...(style ? { style } : {}),
          ...(effectiveRate ? { rate: effectiveRate } : {}),
          ...(effectivePitch !== '' ? { pitch: effectivePitch } : {}),
          // Hub defaults to MP3 for both providers, but only Volcengine accepts the literal "mp3".
          ...(outputFormat && outputFormat !== 'mp3' ? { outputFormat } : {}),
          provider,
        }),
      },
      timeoutMs,
    );

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw parseHubErrorResponse(res.status, detail, {
        defaultProvider: provider && provider !== 'auto' ? provider : '',
        operation: 'Hub Speech TTS',
      });
    }

    const arrayBuf = await res.arrayBuffer();
    const audio = Buffer.from(arrayBuf);
    const headerType = typeof res.headers?.get === 'function' ? res.headers.get('content-type') : '';
    const contentType = headerType || (outputFormat ? inferAudioContentType(outputFormat, '') : 'audio/mpeg');
    const resolvedProvider =
      (typeof res.headers?.get === 'function' ? res.headers.get('x-speech-provider') : '') || provider;
    if (resolvedProvider) lastTtsProvider = String(resolvedProvider).trim();
    return {
      audio,
      contentType,
      provider: resolvedProvider,
    };
  }

  async function synthesizeStream(text, { voice = activeVoice, rate = '', pitch = '', provider = activeTtsProvider, sampleRate = 16000, signal = null } = {}) {
    if (!configured || !enableDirectSpeech) return null;
    const input = String(text || '').trim();
    if (!input) return null;
    const targetProvider = inferDirectTtsProvider({ provider, voice, defaultProvider: capabilitiesCache?.data?.defaultProvider || '' });
    if (targetProvider !== 'volcengine') return null;
    const effectiveRate = rate || speechSpeedToRateString(activeSpeed);
    const effectivePitch = (pitch !== undefined && pitch !== null && pitch !== '') ? pitch : activePitch;
    const startedAt = nowImpl();
    try {
      const streamRes = await directClient.synthesizeVolcengineDirectStream({ text: input, voice, rate: effectiveRate, pitch: effectivePitch, sampleRate, signal });
      lastTtsProvider = 'volcengine';
      return wrapDirectTtsStream(usageTracker, streamRes, { provider: 'volcengine', model: 'doubao-seed-tts-3.0', units: input.length, startedAt, nowImpl });
    } catch (err) {
      if (isDirectTokenUnavailableError(err, ['SPEECH_NOT_CONFIGURED'])) return null;
      usageTracker?.record?.({ capability: 'speech.tts', provider: 'volcengine', model: 'doubao-seed-tts-3.0', featureTag: 'stackchan', ok: false, units: input.length, latencyMs: Math.max(0, nowImpl() - startedAt) });
      throw err;
    }
  }

  function canOpenBidirectionalTtsStream({ voice = activeVoice, provider = activeTtsProvider } = {}) {
    if (!configured || !enableDirectSpeech) return false;
    const explicitVoice = String(voice || activeVoice || '').trim();
    const targetProvider = inferDirectTtsProvider({ provider, voice: explicitVoice, defaultProvider: capabilitiesCache?.data?.defaultProvider || '' });
    return targetProvider === 'volcengine';
  }

  async function openBidirectionalTtsStream({ voice = activeVoice, rate = '', pitch = '', provider = activeTtsProvider, sampleRate = 16000, signal = null } = {}) {
    if (!configured || !enableDirectSpeech) return null;
    const effectiveVoice = String(voice || activeVoice || '').trim();
    const targetProvider = inferDirectTtsProvider({ provider, voice: effectiveVoice, defaultProvider: capabilitiesCache?.data?.defaultProvider || '' });
    if (targetProvider !== 'volcengine') return null;
    const effectiveRate = rate || speechSpeedToRateString(activeSpeed);
    const effectivePitch = (pitch !== undefined && pitch !== null && pitch !== '') ? pitch : activePitch;
    const startedAt = nowImpl();
    try {
      const session = await directClient.openVolcengineTts3Bidirectional({ voice: effectiveVoice, rate: effectiveRate, pitch: effectivePitch, sampleRate, signal });
      if (session) lastTtsProvider = 'volcengine';
      return wrapBidirectionalTtsSession(usageTracker, session, { provider: 'volcengine', model: 'doubao-seed-tts-3.0', startedAt, nowImpl });
    } catch (err) {
      if (isDirectTokenUnavailableError(err, ['WEBSOCKET_UNAVAILABLE'])) return null;
      usageTracker?.record?.({ capability: 'speech.tts', provider: 'volcengine', model: 'doubao-seed-tts-3.0', featureTag: 'stackchan', ok: false, units: 0, latencyMs: Math.max(0, nowImpl() - startedAt) });
      throw err;
    }
  }

  async function issueToken({ provider = 'azure' } = {}) {
    if (!configured) {
      throw new Error('Hub Speech token issuance is not configured (missing hubUrl or authentication credentials).');
    }
    let effectiveProvider = String(provider || 'azure').trim().toLowerCase();
    if (effectiveProvider === 'auto' && activeAsrProvider === 'auto') {
      const resolved = resolveAsrProvider();
      if (resolved && resolved !== 'auto') effectiveProvider = resolved;
    }

    const res = await fetchWithTimeout(
      fetchImpl,
      `${baseUrl}/api/speech/token`,
      {
        method: 'POST',
        headers: buildHeaders({
          'Content-Type': 'application/json',
          Accept: 'application/json',
        }),
        body: JSON.stringify({ provider: effectiveProvider }),
      },
      timeoutMs,
    );

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw parseHubErrorResponse(res.status, detail, {
        defaultProvider: effectiveProvider && effectiveProvider !== 'auto' ? effectiveProvider : '',
        operation: 'Hub Speech token',
      });
    }

    const data = await res.json();
    const endpoint = String(data?.endpoint || '').trim();
    const ttsEndpoint = String(data?.ttsEndpoint || '').trim();
    const tts3WsEndpoint = String(data?.tts3WsEndpoint || '').trim();
    const tts3HttpEndpoint = String(data?.tts3HttpEndpoint || '').trim();
    const defaultVoice = String(data?.defaultVoice || '').trim();
    const defaultLanguage = String(data?.defaultLanguage || '').trim();
    const model = String(data?.model || '').trim();
    return {
      token: String(data?.token || ''),
      region: String(data?.region || ''),
      ...(endpoint ? { endpoint } : {}),
      ...(ttsEndpoint ? { ttsEndpoint } : {}),
      ...(tts3WsEndpoint ? { tts3WsEndpoint } : {}),
      ...(tts3HttpEndpoint ? { tts3HttpEndpoint } : {}),
      ...(defaultVoice ? { defaultVoice } : {}),
      ...(defaultLanguage ? { defaultLanguage } : {}),
      ...(model ? { model } : {}),
      provider: String(data?.provider || effectiveProvider),
      expiresInSeconds: data?.expiresInSeconds ?? null,
    };
  }

  function getCachedCapabilities({ allowStale = false } = {}) {
    if (!capabilitiesCache) return null;
    if (!allowStale && nowImpl() >= capabilitiesCache.expiresAt) return null;
    return applyAsrCircuitToCapabilities(capabilitiesCache.data);
  }

  function isCapabilitiesCacheFresh() {
    return Boolean(capabilitiesCache && nowImpl() < capabilitiesCache.expiresAt);
  }

  let pendingCapabilities;
  function getCapabilities(options) {
    pendingCapabilities = loadCapabilities(options);
    return pendingCapabilities;
  }
  async function loadCapabilities({ force = false } = {}) {
    if (!configured) return null;
    if (!force && capabilitiesCache && nowImpl() < capabilitiesCache.expiresAt) {
      return applyAsrCircuitToCapabilities(capabilitiesCache.data);
    }
    try {
      const res = await fetchWithTimeout(
        fetchImpl,
        `${baseUrl}/api/speech/capabilities`,
        {
          method: 'GET',
          headers: buildHeaders({ Accept: 'application/json' }),
        },
        timeoutMs,
      );
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        const err = parseHubErrorResponse(res.status, detail, { operation: 'Hub Speech capabilities' });
        logger?.warn?.(`[stackchan-gateway] ${err.message}`);
        return null;
      }
      const data = await res.json();
      const ttl = Math.max(1000, Number(capabilitiesTtlMs) || 30_000);
      capabilitiesCache = { data, expiresAt: nowImpl() + ttl };
      return applyAsrCircuitToCapabilities(data);
    } catch (err) {
      logger?.warn?.(`[stackchan-gateway] Hub Speech capabilities fetch failed: ${err?.message || err}`);
      return null;
    }
  }

  return {
    configured, tokenManager, usageTracker, getProvider, getAsrProvider, getTtsProvider, getLastAsrProvider, getLastTtsProvider,
    // TTS uses the raw capabilities, not the ASR circuit breaker's temporary routing.
    getTtsCapabilities: () => capabilitiesCache?.data || null,
    pendingTtsCapabilities: () => pendingCapabilities,
    getTtsLanguage: () => sttLanguage,
    setProvider, getVoice, setVoice, getSpeed, setSpeed, getPitch, setPitch,
    transcribe, synthesize, synthesizeStream, canOpenBidirectionalTtsStream, openBidirectionalTtsStream,
    issueToken, getCapabilities, getCachedCapabilities, isCapabilitiesCacheFresh, resolveAsrProvider,
    recordAsrSuccess: (provider) => asrCircuit.recordSuccess(provider),
    recordAsrFailure: (provider, error) => asrCircuit.recordFailure(provider, error),
    resetAsrCircuit: (provider = '') => asrCircuit.reset(provider),
    getAsrCircuitState: () => asrCircuit.getState(),
  };
}

export function createSpeechProvider({ provider = 'azure', mockTranscript = '', ...opts } = {}) {
  const mode = String(provider || 'azure').trim().toLowerCase();
  if (mode === 'hub') return { provider: 'hub', ...createHubSpeechProvider(opts) };
  if (mode === 'azure') return { provider: 'azure', ...createAzureSpeechProvider(opts) };
  if (mode === 'mock') {
    return {
      provider: 'mock',
      configured: true,
      async transcribe(audioBuffer, callOpts = {}) {
        const buf = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer || []);
        const text = String(callOpts.mockText || mockTranscript || '[mock transcript]').trim();
        return { text, confidence: 1, segments: [], speakerCount: 0, formattedText: text, raw: { RecognitionStatus: 'Success', mock: true, bytes: buf.length } };
      },
      async synthesize(text) {
        const input = String(text || '').trim();
        if (!input) throw new Error('Text for synthesis must not be empty.');
        return { audio: wrapPcm16AsWav(Buffer.alloc(320)), contentType: 'audio/wav' };
      },
    };
  }
  throw new Error(`Unsupported speech provider: "${provider}". Expected "azure", "hub", or "mock".`);
}
