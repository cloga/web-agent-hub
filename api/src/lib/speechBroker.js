'use strict';

const {
  CAPABILITY_DOMAINS,
  DEFAULT_VOLCENGINE_REALTIME_ASR_ENDPOINT,
  DEFAULT_VOLCENGINE_REALTIME_ASR_MODEL,
  VOLCENGINE_REALTIME_MODELS,
  parseVolcengineRealtimeUrl,
} = require('./capabilityRegistry');
const {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_SPEAKERS,
  VAULT_HINT,
  REGION_RE,
  VOICE_RE,
  LANG_RE,
  STYLE_RE,
  RATE_RE,
  CONTENT_TYPE_RE,
  ALLOWED_OUTPUT_FORMATS,
  AZURE_FORMAT_CONTENT_TYPE,
  SPEECH_VOICE_CATALOG,
  SpeechBrokerError,
  fail,
  readUpstreamErrorDetail,
  hintForUpstreamStatus,
  errorToFailResult,
  parseHttpsUrl,
  fetchWithTimeout,
  resolveProviderOutputFormat,
  escapeXml,
  isValidSpeechPitch,
  buildAzureSsml,
  inferTtsProviderFromVoice,
  DEFAULT_VOLCENGINE_TTS3_HTTP_BASE,
  DEFAULT_VOLCENGINE_TTS3_WS_BASE,
  DEFAULT_VOLCENGINE_TTS3_VOICE,
  resolveVolcengineTts3Voice,
  synthesizeWithVolcengine3Http,
  clampMaxSpeakers,
  parseNonNegativeMs,
  normalizeSpeakerSegments,
} = require('./speechBrokerHelpers');

const MAX_TTS_TEXT_CHARS = 1200;
const MAX_STT_AUDIO_BYTES = 5 * 1024 * 1024;
const DEFAULT_AZURE_TTS_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
const DEFAULT_VOLCENGINE_TTS_FORMAT = 'mp3';
const DEFAULT_STT_CONTENT_TYPE = 'audio/wav; codecs=audio/pcm; samplerate=16000';
const DEFAULT_AZURE_FAST_STT_API_VERSION = '2024-11-15';
const FAST_STT_FALLBACK_STATUSES = new Set([400, 404, 405, 415, 422, 501]);
const TTS_CIRCUIT_FAILURE_THRESHOLD = 2;
const TTS_CIRCUIT_COOLDOWN_MS = 30_000;
const FEATURE_TAG_RE = /^[a-z0-9_.:-]{1,48}$/i;
const VALID_TTS_PROVIDERS = Object.freeze(['azure', 'volcengine']);
const ttsCircuitState = new Map();

const sanitizeFeatureTag = (value) => {
  const trimmed = String(value || '').trim();
  return trimmed && FEATURE_TAG_RE.test(trimmed) ? trimmed : '';
};
const resetTtsCircuitForTest = () => ttsCircuitState.clear();
const recordTtsSuccess = (provider) => ttsCircuitState.delete(provider);
const isProviderTtsUsable = (config, name) => Boolean(config[name]?.configured && config[name].capabilities.tts !== false);
const isTtsCircuitOpen = (provider, nowMs) => {
  const entry = ttsCircuitState.get(provider);
  return Boolean(entry && entry.openUntilMs > 0 && nowMs < entry.openUntilMs);
};

function isTransientTtsFailure(err) {
  if (!err) return false;
  if (!(err instanceof SpeechBrokerError)) return true;
  if (err.status >= 400 && err.status < 500) return false;
  const up = err.upstreamStatus;
  if (typeof up === 'number' && up >= 400 && up < 500) return false;
  if (err.code === 'SPEECH_UPSTREAM_TIMEOUT' || err.code === 'SPEECH_NETWORK_ERROR') return true;
  return up === null || up === undefined || (typeof up === 'number' && (up >= 500 || up === 0));
}

function recordTtsFailure(provider, err, nowMs) {
  if (!isTransientTtsFailure(err)) return;
  const prev = ttsCircuitState.get(provider);
  const consecutiveFailures = (prev ? prev.consecutiveFailures : 0) + 1;
  const openUntilMs = consecutiveFailures >= TTS_CIRCUIT_FAILURE_THRESHOLD ? nowMs + TTS_CIRCUIT_COOLDOWN_MS : 0;
  ttsCircuitState.set(provider, { consecutiveFailures, openUntilMs });
}

function normalizeTtsOrder(fallbackOrder, defaultOrder) {
  const raw = Array.isArray(fallbackOrder) && fallbackOrder.length > 0 ? fallbackOrder : defaultOrder;
  const out = [];
  for (const item of raw) {
    const name = String(item || '').trim().toLowerCase();
    if (VALID_TTS_PROVIDERS.includes(name) && !out.includes(name)) out.push(name);
  }
  return out.length > 0 ? out : [...defaultOrder];
}

function failProviderUnavailable(config, provider) {
  const label = provider === 'azure' ? 'Azure Speech' : '火山豆包';
  if (!config[provider].configured) {
    return fail(503, 'SPEECH_NOT_CONFIGURED', `${label} 语音服务尚未配置，请前往「设置 → 云能力密钥」添加并验真密钥。`, { provider, hint: VAULT_HINT });
  }
  const reason = config[provider].verified?.checks?.tts?.message || config[provider].verified?.checks?.sts?.message || '当前密钥未开通 TTS 能力';
  return fail(503, 'SPEECH_CAPABILITY_UNAVAILABLE', `${label} TTS 不可用：${reason}`, {
    provider,
    hint: '请前往「设置 → 云能力密钥」检查权限或重新测试密钥，或切换其他已开通 TTS 的语音引擎。',
  });
}

async function throwAzureHttpError(action, res, key) {
  const upstreamStatus = Number(res?.status || 0);
  const { detail } = await readUpstreamErrorDetail(res, [key]);
  throw new SpeechBrokerError(
    `${action}（HTTP ${upstreamStatus || 'unknown'}）${detail ? `：${detail}` : ''}`,
    { status: 502, code: 'SPEECH_UPSTREAM_ERROR', provider: 'azure', upstreamStatus, hint: hintForUpstreamStatus(upstreamStatus, 'azure') },
  );
}

function resolveSpeechConfig(env = process.env) {
  const vaultMeta = env && typeof env === 'object' && env.__speechVaultMeta && typeof env.__speechVaultMeta === 'object'
    ? env.__speechVaultMeta
    : null;

  const azureKey = String(env.HUB_AZURE_SPEECH_KEY || env.AZURE_SPEECH_KEY || '').trim();
  const rawRegion = String(env.HUB_AZURE_SPEECH_REGION || env.AZURE_SPEECH_REGION || 'eastus').trim().toLowerCase();
  const regionValid = REGION_RE.test(rawRegion);
  const azureConfigured = Boolean(azureKey && regionValid);
  const azureVerified = vaultMeta?.azure?.verified && typeof vaultMeta.azure.verified === 'object'
    ? vaultMeta.azure.verified
    : null;
  const azureCapsRaw = azureVerified?.capabilities && typeof azureVerified.capabilities === 'object'
    ? azureVerified.capabilities
    : null;
  const azure = {
    configured: azureConfigured,
    key: azureKey,
    region: regionValid ? rawRegion : '',
    defaultVoice: String(env.HUB_AZURE_SPEECH_VOICE || 'zh-CN-XiaoxiaoNeural').trim() || 'zh-CN-XiaoxiaoNeural',
    defaultLanguage: String(env.HUB_AZURE_SPEECH_LANGUAGE || 'zh-CN').trim() || 'zh-CN',
    verified: azureVerified,
    capabilities: {
      realtimeAsr: azureConfigured && azureCapsRaw?.realtimeAsr !== false,
      stt: azureConfigured && azureCapsRaw?.stt !== false,
      tts: azureConfigured && azureCapsRaw?.tts !== false,
    },
  };

  const volcApiKey = String(env.HUB_VOLCENGINE_ASR_API_KEY || env.HUB_VOLCENGINE_API_KEY || '').trim();
  const rawRealtimeEndpoint = String(env.HUB_VOLCENGINE_ASR_REALTIME_URL || '').trim();
  const volcRealtimeEndpoint = parseVolcengineRealtimeUrl(
    rawRealtimeEndpoint,
    DEFAULT_VOLCENGINE_REALTIME_ASR_ENDPOINT,
    { allowLoopbackWs: false },
  );
  const volcRealtimeModel = String(env.HUB_VOLCENGINE_ASR_REALTIME_MODEL || DEFAULT_VOLCENGINE_REALTIME_ASR_MODEL).trim() || DEFAULT_VOLCENGINE_REALTIME_ASR_MODEL;
  const tts3HttpEndpoint = parseHttpsUrl(
    env.HUB_VOLCENGINE_TTS3_HTTP_URL || env.HUB_VOLCENGINE_TTS_V3_URL || env.HUB_VOLCENGINE_TTS_URL,
    DEFAULT_VOLCENGINE_TTS3_HTTP_BASE,
  ).replace(/\/+$/, '');
  const tts3WsEndpoint = parseVolcengineRealtimeUrl(env.HUB_VOLCENGINE_TTS3_WS_URL, DEFAULT_VOLCENGINE_TTS3_WS_BASE, { allowLoopbackWs: false }).replace(/\/+$/, '');
  const volcConfigured = Boolean(volcApiKey && tts3HttpEndpoint);
  const volcRealtimeConfigured = Boolean(volcApiKey && volcRealtimeEndpoint);
  const volcVerified = vaultMeta?.volcengine?.verified && typeof vaultMeta.volcengine.verified === 'object'
    ? vaultMeta.volcengine.verified
    : null;
  const volcCapsRaw = volcVerified?.capabilities && typeof volcVerified.capabilities === 'object'
    ? volcVerified.capabilities
    : null;
  const volcengine = {
    configured: volcConfigured,
    apiKey: volcApiKey,
    defaultVoice: resolveVolcengineTts3Voice(env.HUB_VOLCENGINE_TTS_VOICE, DEFAULT_VOLCENGINE_TTS3_VOICE),
    ttsV3Endpoint: tts3HttpEndpoint,
    tts3HttpEndpoint,
    tts3WsEndpoint,
    realtimeApiKey: volcApiKey,
    realtimeEndpoint: volcRealtimeEndpoint,
    realtimeModel: volcRealtimeModel,
    realtimeConfigured: volcRealtimeConfigured,
    verified: volcVerified,
    capabilities: volcCapsRaw
      ? {
          realtimeAsr: Boolean(volcRealtimeConfigured && volcCapsRaw.realtimeAsr),
          tts: Boolean(volcConfigured && volcCapsRaw.tts),
        }
      : {
          realtimeAsr: volcRealtimeConfigured,
          tts: volcConfigured,
        },
  };

  const requestedDefault = String(env.HUB_SPEECH_DEFAULT_PROVIDER || 'azure').trim().toLowerCase();
  const preferredPrimary = requestedDefault === 'volcengine' ? 'volcengine' : 'azure';
  const providerOrder = [...new Set([preferredPrimary, 'azure', 'volcengine'])];
  const byName = { azure, volcengine };
  const defaultProvider = providerOrder.find((name) => byName[name].configured) || preferredPrimary;
  return { defaultProvider, providerOrder, azure, volcengine };
}

function getSpeechCapabilities(env = process.env) {
  const { defaultProvider, azure, volcengine } = resolveSpeechConfig(env);
  return {
    ok: true,
    defaultProvider,
    providers: {
      azure: {
        configured: azure.configured,
        region: azure.configured ? azure.region : null,
        defaultVoice: azure.defaultVoice,
        voices: SPEECH_VOICE_CATALOG.azure,
        operations: azure.configured
          ? [
              ...(azure.capabilities.tts ? ['tts'] : []),
              ...(azure.capabilities.stt ? ['stt'] : []),
              ...(azure.capabilities.realtimeAsr ? ['token'] : []),
            ]
          : [],
        capabilities: azure.capabilities,
        verified: azure.verified || null,
      },
      volcengine: {
        configured: volcengine.configured,
        defaultVoice: volcengine.defaultVoice,
        realtimeModel: volcengine.realtimeModel,
        realtimeModels: VOLCENGINE_REALTIME_MODELS,
        voices: SPEECH_VOICE_CATALOG.volcengine,
        operations: [
          ...(volcengine.capabilities.tts ? ['tts'] : []),
          ...(volcengine.capabilities.realtimeAsr ? ['token'] : []),
        ],
        capabilities: volcengine.capabilities,
        verified: volcengine.verified || null,
      },
    },
    registry: CAPABILITY_DOMAINS,
  };
}

async function synthesizeWithAzure({ text, voice, lang, style, rate, pitch, outputFormat }, config, fetchImpl, timeoutMs) {
  const resolvedFormat = resolveProviderOutputFormat(outputFormat, 'azure');
  const format = resolvedFormat && ALLOWED_OUTPUT_FORMATS.azure.includes(resolvedFormat) ? resolvedFormat : DEFAULT_AZURE_TTS_FORMAT;
  const resolvedVoice = voice && /^[a-z]{2,3}-[A-Z]{2}-/i.test(voice) ? voice : config.azure.defaultVoice;
  const ssml = buildAzureSsml(text, {
    voice: resolvedVoice,
    lang: lang || config.azure.defaultLanguage,
    style,
    rate,
    pitch,
  });
  const audio = await fetchWithTimeout(
    fetchImpl,
    `https://${config.azure.region}.tts.speech.microsoft.com/cognitiveservices/v1`,
    {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': config.azure.key,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': format,
        'User-Agent': 'web-agent-hub-speech-broker',
      },
      body: ssml,
    },
    timeoutMs,
    { provider: 'azure' },
    async (res) => {
      if (!res || !res.ok) await throwAzureHttpError('Azure TTS 合成失败', res, config.azure.key);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) {
        throw new SpeechBrokerError('Azure TTS 返回了空音频数据。', {
          status: 502, code: 'SPEECH_EMPTY_AUDIO', provider: 'azure', upstreamStatus: Number(res.status || 200), hint: VAULT_HINT,
        });
      }
      return buf;
    },
  );
  return { ok: true, provider: 'azure', audio, contentType: AZURE_FORMAT_CONTENT_TYPE[format] || 'audio/mpeg' };
}

async function synthesizeWithVolcengine({ text, voice, rate, pitch, outputFormat }, config, fetchImpl, timeoutMs) {
  const resolvedEncoding = resolveProviderOutputFormat(outputFormat, 'volcengine');
  const encoding = resolvedEncoding && ALLOWED_OUTPUT_FORMATS.volcengine.includes(resolvedEncoding)
    ? resolvedEncoding
    : DEFAULT_VOLCENGINE_TTS_FORMAT;
  const resolvedVoice = resolveVolcengineTts3Voice(voice, config.volcengine.defaultVoice);
  return synthesizeWithVolcengine3Http({ text, resolvedVoice, rate, pitch, encoding }, config, fetchImpl, timeoutMs);
}

async function synthesizeSpeech(params = {}, options = {}) {
  const {
    text,
    provider = 'auto',
    voice = '',
    lang = '',
    style = '',
    rate = '',
    pitch = '',
    outputFormat = '',
  } = params || {};
  const {
    env = process.env,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    nowImpl = Date.now,
  } = options || {};
  const enableFallback = params?.fallback !== undefined ? params.fallback === true : options?.fallback === true;
  const rawFallbackOrder = params?.fallbackOrder !== undefined ? params.fallbackOrder : options?.fallbackOrder;
  const cleanFeatureTag = sanitizeFeatureTag(params?.featureTag !== undefined ? params.featureTag : options?.featureTag);
  const resolveVoice = typeof params?.resolveVoiceForProvider === 'function'
    ? params.resolveVoiceForProvider
    : (typeof options?.resolveVoiceForProvider === 'function' ? options.resolveVoiceForProvider : null);
  const resolveOutputFormat = typeof params?.resolveOutputFormatForProvider === 'function'
    ? params.resolveOutputFormatForProvider
    : (typeof options?.resolveOutputFormatForProvider === 'function' ? options.resolveOutputFormatForProvider : null);
  const getNow = typeof nowImpl === 'function' ? nowImpl : Date.now;
  const trimmedText = typeof text === 'string' ? text.trim() : '';
  if (!trimmedText) return fail(400, 'INVALID_TEXT', 'Field text must be a non-empty string.');
  if (trimmedText.length > MAX_TTS_TEXT_CHARS) {
    return fail(400, 'TEXT_TOO_LONG', `Field text exceeds maximum length of ${MAX_TTS_TEXT_CHARS} characters.`);
  }

  const safeVoice = String(voice || '').trim();
  const safeLang = String(lang || '').trim();
  const safeStyle = String(style || '').trim();
  const safeRate = String(rate || '').trim();
  const safeFormat = String(outputFormat || '').trim();
  if (safeVoice && !VOICE_RE.test(safeVoice)) return fail(400, 'INVALID_PARAMETER', 'Invalid voice parameter.');
  if (safeLang && !LANG_RE.test(safeLang)) return fail(400, 'INVALID_PARAMETER', 'Invalid lang parameter.');
  if (safeStyle && !STYLE_RE.test(safeStyle)) return fail(400, 'INVALID_PARAMETER', 'Invalid style parameter.');
  if (safeRate && !RATE_RE.test(safeRate)) return fail(400, 'INVALID_PARAMETER', 'Invalid rate parameter.');
  if (!isValidSpeechPitch(pitch)) return fail(400, 'INVALID_PARAMETER', 'Invalid pitch parameter.');

  const reqProvider = String(provider || 'auto').trim().toLowerCase() || 'auto';
  if (reqProvider !== 'auto' && reqProvider !== 'azure' && reqProvider !== 'volcengine') {
    return fail(400, 'INVALID_PROVIDER', 'Unsupported speech provider.');
  }

  const config = resolveSpeechConfig(env);
  let candidates = [];
  let primarySkippedByCircuit = false;

  if (!enableFallback) {
    let chosen = '';
    if (reqProvider === 'azure' || reqProvider === 'volcengine') {
      chosen = reqProvider;
    } else {
      const inferred = resolveVoice ? '' : inferTtsProviderFromVoice(safeVoice);
      chosen = inferred
        || config.providerOrder.find((n) => isProviderTtsUsable(config, n))
        || config.providerOrder.find((n) => config[n].configured)
        || '';
    }
    if (!chosen) {
      return fail(503, 'SPEECH_NOT_CONFIGURED', '尚未配置可用的语音合成（TTS）服务，请先在「设置 → 云能力密钥」中添加并验真密钥。', { hint: VAULT_HINT });
    }
    if (!isProviderTtsUsable(config, chosen)) return failProviderUnavailable(config, chosen);
    candidates = [chosen];
  } else {
    const baseOrder = normalizeTtsOrder(rawFallbackOrder, config.providerOrder);
    let preferredOrder = [...baseOrder];
    if (reqProvider === 'azure' || reqProvider === 'volcengine') {
      preferredOrder = [reqProvider, ...baseOrder.filter((n) => n !== reqProvider)];
    } else if (!resolveVoice && !Array.isArray(rawFallbackOrder)) {
      const inferred = inferTtsProviderFromVoice(safeVoice);
      if (inferred) preferredOrder = [inferred, ...baseOrder.filter((n) => n !== inferred)];
    }
    const usable = preferredOrder.filter((n) => isProviderTtsUsable(config, n));
    if (usable.length === 0) {
      const configured = preferredOrder.filter((n) => config[n].configured);
      if (configured.length > 0) return failProviderUnavailable(config, configured[0]);
      return fail(503, 'SPEECH_NOT_CONFIGURED', '尚未配置可用的语音合成（TTS）服务，请先在「设置 → 云能力密钥」中添加并验真密钥。', {
        ...(reqProvider !== 'auto' ? { provider: reqProvider } : {}),
        hint: VAULT_HINT,
      });
    }
    const nowMs = getNow();
    const healthy = usable.filter((n) => !isTtsCircuitOpen(n, nowMs));
    const tripped = usable.filter((n) => isTtsCircuitOpen(n, nowMs));
    candidates = usable.length > 1 ? [...healthy, ...tripped] : usable;
    primarySkippedByCircuit = candidates[0] !== usable[0];
  }

  const plan = [];
  for (const cand of candidates) {
    const candVoice = resolveVoice ? String(resolveVoice(cand) || '').trim() : safeVoice;
    if (candVoice && !VOICE_RE.test(candVoice)) {
      return fail(400, 'INVALID_PARAMETER', 'Invalid voice parameter.', { provider: cand });
    }
    let candFormat = resolveOutputFormat ? String(resolveOutputFormat(cand) || '').trim() : safeFormat;
    if (candFormat) {
      const valid = ALLOWED_OUTPUT_FORMATS[cand].includes(resolveProviderOutputFormat(candFormat, cand));
      if (!valid) {
        if (!enableFallback || resolveOutputFormat) {
          return fail(400, 'INVALID_OUTPUT_FORMAT', 'Unsupported outputFormat.', { provider: cand });
        }
        candFormat = '';
      }
    }
    plan.push({ provider: cand, voice: candVoice, outputFormat: candFormat });
  }
  if (enableFallback && !resolveOutputFormat && safeFormat && plan.every((step) => !step.outputFormat)) {
    return fail(400, 'INVALID_OUTPUT_FORMAT', 'Unsupported outputFormat.', { provider: candidates[0] });
  }

  let triedCount = 0;
  let lastError = null;
  let lastProvider = candidates[0];
  for (const step of plan) {
    triedCount += 1;
    lastProvider = step.provider;
    try {
      const res = step.provider === 'azure'
        ? await synthesizeWithAzure({ text: trimmedText, voice: step.voice, lang: safeLang, style: safeStyle, rate: safeRate, pitch, outputFormat: step.outputFormat }, config, fetchImpl, timeoutMs)
        : await synthesizeWithVolcengine({ text: trimmedText, voice: step.voice, rate: safeRate, pitch, outputFormat: step.outputFormat }, config, fetchImpl, timeoutMs);
      if (enableFallback) recordTtsSuccess(step.provider);
      return {
        ...res,
        fallbackUsed: Boolean(triedCount > 1 || primarySkippedByCircuit),
        ...(cleanFeatureTag ? { featureTag: cleanFeatureTag } : {}),
      };
    } catch (err) {
      lastError = err;
      if (enableFallback) recordTtsFailure(step.provider, err, getNow());
    }
  }
  const providerLabel = lastProvider === 'azure' ? 'Azure Speech' : '火山豆包';
  return errorToFailResult(lastError, `${providerLabel} 语音合成失败。`, lastProvider);
}

async function transcribeWithAzureFast(
  { audioBuffer, contentType, language, diarization = true, maxSpeakers = DEFAULT_MAX_SPEAKERS },
  config,
  fetchImpl,
  timeoutMs,
) {
  const lang = language || config.azure.defaultLanguage;
  const endpoint = `https://${config.azure.region}.api.cognitive.microsoft.com/speechtotext/transcriptions:transcribe?api-version=${DEFAULT_AZURE_FAST_STT_API_VERSION}`;
  const baseMime = String(contentType || 'audio/wav').split(';')[0].trim() || 'audio/wav';
  const definition = {
    locales: [lang],
    ...(diarization ? { diarization: { enabled: true, maxSpeakers: clampMaxSpeakers(maxSpeakers) } } : {}),
  };
  const form = new FormData();
  form.append('audio', new Blob([audioBuffer], { type: baseMime }), 'audio.wav');
  form.append('definition', JSON.stringify(definition));

  const data = await fetchWithTimeout(
    fetchImpl,
    endpoint,
    {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': config.azure.key,
        Accept: 'application/json',
        'User-Agent': 'web-agent-hub-speech-broker',
      },
      body: form,
    },
    timeoutMs,
    { provider: 'azure' },
    async (res) => {
      if (!res || !res.ok) await throwAzureHttpError('Azure Fast STT 识别失败', res, config.azure.key);
      const parsed = await res.json();
      if (!parsed || (!Array.isArray(parsed.combinedPhrases) && !Array.isArray(parsed.phrases))) {
        throw new SpeechBrokerError('Azure Fast STT 返回了异常的响应格式。', {
          status: 502, code: 'AZURE_FAST_STT_UNSUPPORTED', provider: 'azure', upstreamStatus: Number(res.status || 200), hint: VAULT_HINT,
        });
      }
      return parsed;
    },
  );

  const phrases = Array.isArray(data.phrases) ? data.phrases : [];
  const rawSegments = phrases.map((p) => {
    const startMs = parseNonNegativeMs(p && p.offsetMilliseconds);
    const durationMs = parseNonNegativeMs(p && p.durationMilliseconds);
    return {
      speaker: p ? p.speaker : undefined,
      text: p ? p.text : '',
      startMs,
      endMs: startMs !== null && durationMs !== null ? startMs + durationMs : null,
    };
  });
  const combinedText = Array.isArray(data.combinedPhrases) && data.combinedPhrases[0] && typeof data.combinedPhrases[0].text === 'string'
    ? data.combinedPhrases[0].text
    : '';
  const confidences = phrases
    .map((p) => (p && typeof p.confidence === 'number' && Number.isFinite(p.confidence) ? p.confidence : null))
    .filter((c) => c !== null);
  const confidence = confidences.length > 0
    ? Number((confidences.reduce((sum, c) => sum + c, 0) / confidences.length).toFixed(4))
    : null;

  const normalized = normalizeSpeakerSegments(rawSegments, combinedText);
  return {
    ok: true,
    provider: 'azure',
    text: normalized.text,
    confidence,
    segments: normalized.segments,
    speakerCount: normalized.speakerCount,
    formattedText: normalized.formattedText,
  };
}

async function transcribeWithAzureV1({ audioBuffer, contentType, language }, config, fetchImpl, timeoutMs) {
  const lang = language || config.azure.defaultLanguage;
  const endpoint = `https://${config.azure.region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${encodeURIComponent(lang)}&format=detailed`;
  const data = await fetchWithTimeout(
    fetchImpl,
    endpoint,
    {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': config.azure.key,
        'Content-Type': contentType,
        Accept: 'application/json',
        'User-Agent': 'web-agent-hub-speech-broker',
      },
      body: audioBuffer,
    },
    timeoutMs,
    { provider: 'azure' },
    async (res) => {
      if (!res || !res.ok) await throwAzureHttpError('Azure STT v1 识别失败', res, config.azure.key);
      return res.json();
    },
  );
  const best = Array.isArray(data && data.NBest) && data.NBest.length > 0 ? data.NBest[0] : null;
  const text = String((data && data.DisplayText) ?? (best && best.Display) ?? '').trim();
  const confidence = best && typeof best.Confidence === 'number' && Number.isFinite(best.Confidence) ? best.Confidence : null;
  return { ok: true, provider: 'azure', text, confidence, segments: [], speakerCount: 0, formattedText: text };
}

async function transcribeWithAzure(
  { audioBuffer, contentType, language, diarization = true, maxSpeakers = DEFAULT_MAX_SPEAKERS, fastTranscription = true },
  config,
  fetchImpl,
  timeoutMs,
) {
  if (fastTranscription !== false) {
    try {
      return await transcribeWithAzureFast(
        { audioBuffer, contentType, language, diarization, maxSpeakers },
        config,
        fetchImpl,
        timeoutMs,
      );
    } catch (err) {
      if (err?.upstreamStatus === 401 || err?.upstreamStatus === 403) {
        throw err;
      }
      const canFallbackToV1 = FAST_STT_FALLBACK_STATUSES.has(err?.upstreamStatus)
        || err?.code === 'AZURE_FAST_STT_UNSUPPORTED';
      if (!canFallbackToV1) {
        throw err;
      }
      try {
        return await transcribeWithAzureV1({ audioBuffer, contentType, language }, config, fetchImpl, timeoutMs);
      } catch (v1Err) {
        const fastMsg = err?.message || '';
        const v1Msg = v1Err?.message || 'Azure STT v1 失败';
        throw new SpeechBrokerError(
          `${v1Msg}${fastMsg ? `（Fast STT 回退原因：${fastMsg}）` : ''}`,
          {
            status: v1Err?.status || 502,
            code: v1Err?.code || 'SPEECH_UPSTREAM_ERROR',
            provider: 'azure',
            upstreamStatus: v1Err?.upstreamStatus ?? err?.upstreamStatus ?? 0,
            hint: v1Err?.hint || hintForUpstreamStatus(v1Err?.upstreamStatus || 0, 'azure'),
          },
        );
      }
    }
  }
  return transcribeWithAzureV1({ audioBuffer, contentType, language }, config, fetchImpl, timeoutMs);
}

async function transcribeSpeech(
  {
    audioBuffer,
    contentType = DEFAULT_STT_CONTENT_TYPE,
    provider = 'auto',
    language = '',
    diarization = true,
    maxSpeakers = DEFAULT_MAX_SPEAKERS,
  } = {},
  { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
    return fail(400, 'INVALID_AUDIO', 'Audio payload must be a non-empty buffer.');
  }
  if (audioBuffer.length > MAX_STT_AUDIO_BYTES) {
    return fail(413, 'AUDIO_TOO_LARGE', `Audio payload exceeds maximum size of ${MAX_STT_AUDIO_BYTES} bytes.`);
  }
  const safeLang = String(language || '').trim();
  if (safeLang && !LANG_RE.test(safeLang)) return fail(400, 'INVALID_PARAMETER', 'Invalid language parameter.');
  const safeContentType = String(contentType || DEFAULT_STT_CONTENT_TYPE).trim() || DEFAULT_STT_CONTENT_TYPE;
  if (!CONTENT_TYPE_RE.test(safeContentType)) return fail(400, 'INVALID_PARAMETER', 'Invalid contentType parameter.');
  const safeDiarization = diarization !== false;
  const safeMaxSpeakers = clampMaxSpeakers(maxSpeakers);

  const requested = String(provider || 'auto').trim().toLowerCase() || 'auto';
  if (requested === 'volcengine') {
    return fail(
      400,
      'UNSUPPORTED_OPERATION',
      '火山豆包仅支持流式实时 ASR（WebSocket /api/speech/token），不支持 REST /api/speech/stt，请使用实时流式识别或切换到 Azure。',
      {
        provider: 'volcengine',
        hint: '请通过 /api/speech/token 使用火山豆包实时流式 ASR，或切换至 Azure Speech 进行 REST 音频转写。',
      },
    );
  }
  if (requested !== 'auto' && requested !== 'azure') {
    return fail(400, 'INVALID_PROVIDER', 'Unsupported speech provider.');
  }

  const config = resolveSpeechConfig(env);
  if (!config.azure.configured) {
    return fail(
      503,
      'SPEECH_NOT_CONFIGURED',
      'Azure Speech 语音识别（STT）尚未配置，请前往「设置 → 云能力密钥」添加并验真 Azure Speech 密钥。',
      { provider: 'azure', hint: VAULT_HINT },
    );
  }
  if (config.azure.capabilities.stt === false) {
    const reason = config.azure.verified?.checks?.sts?.message || '当前密钥未通过验真';
    return fail(
      503,
      'SPEECH_CAPABILITY_UNAVAILABLE',
      `Azure Speech STT 不可用：${reason}`,
      { provider: 'azure', hint: VAULT_HINT },
    );
  }

  try {
    return await transcribeWithAzure(
      { audioBuffer, contentType: safeContentType, language: safeLang, diarization: safeDiarization, maxSpeakers: safeMaxSpeakers },
      config,
      fetchImpl,
      timeoutMs,
    );
  } catch (err) {
    return errorToFailResult(err, 'Azure Speech 语音识别失败。', 'azure');
  }
}

async function issueSpeechToken(
  { provider = 'azure' } = {},
  { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  const config = resolveSpeechConfig(env);
  const requested = String(provider || 'azure').trim().toLowerCase() || 'azure';
  if (requested === 'volcengine') {
    if (!config.volcengine.realtimeConfigured) {
      return fail(
        503,
        'SPEECH_NOT_CONFIGURED',
        '火山豆包实时 ASR 尚未配置，请前往「设置 → 云能力密钥」添加并验真火山豆包密钥。',
        { provider: 'volcengine', hint: VAULT_HINT },
      );
    }
    if (config.volcengine.capabilities.realtimeAsr === false) {
      const reason = config.volcengine.verified?.checks?.realtimeAsr?.message || '当前密钥未开通实时 ASR 能力';
      return fail(
        503,
        'SPEECH_CAPABILITY_UNAVAILABLE',
        `火山豆包实时 ASR 不可用：${reason}`,
        {
          provider: 'volcengine',
          hint: '请前往「设置 → 云能力密钥」重新测试火山豆包密钥或检查豆包实时语音识别权限。',
        },
      );
    }
    return {
      ok: true,
      provider: 'volcengine',
      token: config.volcengine.realtimeApiKey,
      region: '',
      endpoint: config.volcengine.realtimeEndpoint,
      ttsEndpoint: config.volcengine.ttsV3Endpoint,
      tts3WsEndpoint: config.volcengine.tts3WsEndpoint,
      tts3HttpEndpoint: config.volcengine.tts3HttpEndpoint,
      defaultVoice: config.volcengine.defaultVoice,
      model: config.volcengine.realtimeModel,
      expiresInSeconds: 600,
    };
  }
  if (requested !== 'azure' && requested !== 'auto') {
    return fail(400, 'INVALID_PROVIDER', 'Unsupported speech provider.');
  }
  if (!config.azure.configured) {
    return fail(
      503,
      'SPEECH_NOT_CONFIGURED',
      'Azure Speech 尚未配置，请前往「设置 → 云能力密钥」添加并验真 Azure Speech 密钥。',
      { provider: 'azure', hint: VAULT_HINT },
    );
  }
  if (config.azure.capabilities.realtimeAsr === false) {
    const reason = config.azure.verified?.checks?.sts?.message || '当前密钥未通过验真';
    return fail(
      503,
      'SPEECH_CAPABILITY_UNAVAILABLE',
      `Azure Speech 实时令牌不可用：${reason}`,
      { provider: 'azure', hint: VAULT_HINT },
    );
  }

  try {
    const token = await fetchWithTimeout(
      fetchImpl,
      `https://${config.azure.region}.api.cognitive.microsoft.com/sts/v1.0/issueToken`,
      {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': config.azure.key,
          'Content-Length': '0',
          'User-Agent': 'web-agent-hub-speech-broker',
        },
      },
      timeoutMs,
      { provider: 'azure' },
      async (res) => {
        if (!res || !res.ok) await throwAzureHttpError('Azure Speech Token 请求失败', res, config.azure.key);
        const text = String(await res.text()).trim();
        if (!text) {
          throw new SpeechBrokerError('Azure Speech 返回了空 Token。', {
            status: 502, code: 'SPEECH_UPSTREAM_ERROR', provider: 'azure', upstreamStatus: Number(res.status || 200), hint: VAULT_HINT,
          });
        }
        return text;
      },
    );
    return {
      ok: true,
      provider: 'azure',
      token,
      region: config.azure.region,
      defaultVoice: config.azure.defaultVoice,
      defaultLanguage: config.azure.defaultLanguage,
      expiresInSeconds: 600,
    };
  } catch (err) {
    return errorToFailResult(err, 'Azure Speech Token 请求失败。', 'azure');
  }
}

module.exports = {
  MAX_TTS_TEXT_CHARS,
  MAX_STT_AUDIO_BYTES,
  ALLOWED_OUTPUT_FORMATS,
  TTS_CIRCUIT_FAILURE_THRESHOLD,
  TTS_CIRCUIT_COOLDOWN_MS,
  escapeXml,
  buildAzureSsml,
  sanitizeFeatureTag,
  resetTtsCircuitForTest,
  normalizeSpeakerSegments,
  resolveSpeechConfig,
  getSpeechCapabilities,
  synthesizeSpeech,
  transcribeSpeech,
  issueSpeechToken,
};
