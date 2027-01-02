import { SPEECH_FLOOR_DB } from './asrAudioMetrics.mjs';

function sanitizeSnippet(value, maxLen = 240) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function toPositiveInt(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

function normalizeProvider(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/-ws$/, '');
  if (!s || s === 'auto' || s === 'mock') return '';
  return s;
}

function inferProvider(explicit, message = '') {
  const direct = normalizeProvider(explicit);
  if (direct === 'azure' || direct === 'volcengine') return direct;
  const text = String(message || '');
  if (/volcengine|bytedance|openspeech|45000030|seed-asr|火山|豆包/i.test(text)) return 'volcengine';
  if (/azure|speech\.microsoft\.com|微软/i.test(text)) return 'azure';
  return direct;
}

function sanitizeTag(message) {
  const clean = sanitizeSnippet(message, 40).replace(/[()[\]{}]/g, '').trim();
  if (!clean) return 'ERR';
  const token = clean.match(/[A-Z][A-Z0-9_]{2,20}|\b[45]\d{2}\b|\b\d{6,10}\b/);
  if (token) return token[0];
  return clean.slice(0, 16);
}

function clampUserMessage(text, maxChars = 48) {
  const s = String(text || '').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars - 1)}…`;
}

function formatFallbackMessage(stageLabel, providerTag, statusOrCode, suffix = '，请查看设备诊断。') {
  const prefix = `${stageLabel}失败(`;
  const closing = `)${suffix}`;
  const budget = Math.max(4, 48 - prefix.length - closing.length);
  const combined = [providerTag, String(statusOrCode || '').trim()].filter(Boolean).join(' ') || 'ERR';
  const trimmed = combined.length > budget ? combined.slice(0, budget).trim() : combined;
  return `${prefix}${trimmed}${closing}`;
}

export function parseHubErrorResponse(status, rawText, { defaultProvider = '', operation = '' } = {}) {
  const httpStatus = toPositiveInt(status);
  const raw = String(rawText ?? '');
  let parsed = null;
  if (raw.trim()) {
    try {
      const candidate = JSON.parse(raw);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate;
      }
    } catch {
      parsed = null;
    }
  }

  const code = String(parsed?.code || '').trim();
  const provider = normalizeProvider(parsed?.provider || defaultProvider || '');
  const upstreamStatus = toPositiveInt(parsed?.upstreamStatus);
  const hint = sanitizeSnippet(parsed?.hint || '', 240);
  const detail = sanitizeSnippet(
    parsed?.error || parsed?.message || (parsed ? '' : raw) || `HTTP ${httpStatus || 'error'}`,
    240,
  );
  const op = String(operation || '').trim();
  const prefix = op ? `${op} failed` : 'Hub request failed';
  const statusPart = httpStatus ? ` (${httpStatus})` : '';
  const codePart = code ? ` [${code}]` : '';

  const err = new Error(`${prefix}${statusPart}${codePart}: ${detail}`);
  err.status = httpStatus;
  err.upstreamStatus = upstreamStatus;
  err.code = code;
  err.provider = provider;
  err.hint = hint;
  err.operation = op;
  return err;
}

export function classifySpeechError(err, { stage = 'stt', provider = '' } = {}) {
  const normStage = String(stage || 'stt').trim().toLowerCase() || 'stt';
  const rawMessage = typeof err === 'string'
    ? err
    : String(err?.message || err?.error || err?.reason || '').trim();
  const message = sanitizeSnippet(rawMessage || 'Unknown speech error', 240);
  const status = toPositiveInt(err?.status ?? err?.statusCode);
  const upstreamStatus = toPositiveInt(err?.upstreamStatus);
  const code = String(err?.code || err?.errorCode || '').trim();
  const upperCode = code.toUpperCase();
  const hint = sanitizeSnippet(err?.hint || '', 240);
  const errName = String(err?.name || '').trim();
  const reasonStr = String(err?.reason || '').trim();
  let normProvider = inferProvider(err?.provider || provider, message);

  const stageLabel = normStage === 'tts' ? '语音播报' : (normStage === 'token' ? '语音鉴权' : '语音识别');
  const getProviderName = (p) => (p === 'azure' ? 'Azure 语音' : (p === 'volcengine' ? '火山语音' : '语音服务'));
  const getProviderShort = (p) => (p === 'azure' ? 'Azure ' : (p === 'volcengine' ? '火山' : ''));
  const getProviderTag = (p) => (p === 'azure' ? 'Azure' : (p === 'volcengine' ? '火山' : ''));

  const msgAuthMatch = message.match(/(?:status|http|\(|response:?)\s*(401|403)\b/i);
  const msgAuthStatus = msgAuthMatch ? Number(msgAuthMatch[1]) : null;

  let userMessage = '';
  let defaultHint = '';

  if (upperCode === 'SPEECH_TOKEN_HOST_NOT_AUTHORIZED') {
    normProvider = normProvider || 'volcengine';
    userMessage = '宿主机未授权直连火山语音，请在 Hub 开启 speechGateway。';
    defaultHint = 'Authorize this host with capabilities.speechGateway=true or HUB_SPEECH_TOKEN_ALLOWED_HOSTS in Hub.';
  } else if ((status === 401 || status === 403) && !upstreamStatus && upperCode !== 'SPEECH_UPSTREAM_ERROR') {
    userMessage = `网关 Hub 鉴权失败(${status})，请检查宿主机 Token。`;
    defaultHint = 'Verify HUB_HOST_TOKEN on the StackChan gateway host.';
  } else if (
    code === '45000030'
    || /45000030/.test(message)
    || /not\s+granted/i.test(message)
    || /not\s+granted/i.test(hint)
  ) {
    normProvider = normProvider || 'volcengine';
    userMessage = '火山语音资源未开通(45000030)，请检查控制台权限。';
    defaultHint = 'Grant the requested Volcengine speech resource in the Volcengine console.';
  } else if (
    (normProvider === 'azure' && (upstreamStatus === 401 || upstreamStatus === 403 || msgAuthStatus === 401 || msgAuthStatus === 403))
    || (!normProvider && (upstreamStatus === 401 || upstreamStatus === 403))
  ) {
    normProvider = normProvider || 'azure';
    const st = (upstreamStatus === 401 || upstreamStatus === 403) ? upstreamStatus : msgAuthStatus;
    userMessage = `Azure 语音密钥无效(${st})，请在能力密钥库重新配置。`;
    defaultHint = 'Reconfigure Azure Speech key and region in Capability Vault.';
  } else if (
    normProvider === 'volcengine'
    && (upstreamStatus === 401 || upstreamStatus === 403 || msgAuthStatus === 401 || msgAuthStatus === 403)
  ) {
    const st = (upstreamStatus === 401 || upstreamStatus === 403) ? upstreamStatus : msgAuthStatus;
    userMessage = `火山语音密钥无效(${st})，请在能力密钥库重新配置。`;
    defaultHint = 'Reconfigure Volcengine API key in Capability Vault.';
  } else if (
    upperCode === 'INVALID_VALUE'
    || upperCode === 'INVALID_REQUEST_ERROR'
    || upperCode === 'SESSION_FAILED'
    || /invalid_value|invalid_request_error|session\.failed|noise_suppression/i.test(message)
  ) {
    normProvider = normProvider || 'volcengine';
    const matchedCode = code || message.match(/invalid_request_error|invalid_value|session_failed/i)?.[0] || 'session_failed';
    const paramCode = String(matchedCode).slice(0, 24);
    userMessage = `火山实时识别参数被拒(${paramCode})，请查看诊断日志。`;
    defaultHint = 'Inspect Volcengine Realtime ASR session.create parameters in gateway diagnostics.';
  } else if (
    upperCode === 'SPEECH_NOT_CONFIGURED'
    || upperCode === 'SPEECH_CAPABILITY_UNAVAILABLE'
    || /not configured|missing_api_key/i.test(message)
  ) {
    userMessage = `${getProviderName(normProvider)}尚未配置或未通过验真，请前往能力密钥库设置。`;
    defaultHint = 'Configure and validate speech credentials in Capability Vault.';
  } else if (
    upperCode === 'VAULT_SECRET_MISSING'
    || upperCode === 'VAULT_READ_FAILED'
    || upperCode.startsWith('VAULT_')
  ) {
    const vaultCode = (code || 'VAULT_ERROR').slice(0, 22);
    userMessage = `云端能力密钥库不可用(${vaultCode})，请检查云端配置。`;
    defaultHint = 'Check Hub Capability Vault encryption key and storage configuration.';
  } else if (upperCode === 'UNSUPPORTED_OPERATION') {
    userMessage = `${getProviderName(normProvider)}不支持当前语音模式，请在设备面板切换引擎。`;
    defaultHint = 'Switch ASR/TTS engine in Device Control panel.';
  } else if (
    errName === 'AbortError'
    || upperCode === 'ETIMEDOUT'
    || reasonStr === 'timeout'
    || /timed?\s*out|\btimeout\b|ETIMEDOUT/i.test(message)
  ) {
    userMessage = `${getProviderShort(normProvider)}语音服务超时，请稍后再试。`;
    defaultHint = 'Speech service timed out; retry or inspect outbound network latency.';
  } else if (
    upperCode === 'DECODE_FAILED'
    || /decode_failed|ffmpeg|opus.*decode|audio.*decode/i.test(message)
  ) {
    userMessage = '本地音频解码失败，请检查网关 ffmpeg。';
    defaultHint = 'Verify ffmpeg and audio codec availability on the StackChan gateway host.';
  } else if (
    ['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH'].includes(upperCode)
    || /ENOTFOUND|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|fetch failed|ws_error|ws_closed|connect_failed|network/i.test(message)
  ) {
    userMessage = `无法连接${getProviderShort(normProvider)}语音服务，请检查网络或配置。`;
    defaultHint = 'Check outbound network connectivity and speech endpoint configuration.';
  } else {
    const statusOrCode = upstreamStatus || status || code || reasonStr || sanitizeTag(message) || 'ERR';
    userMessage = formatFallbackMessage(stageLabel, getProviderTag(normProvider), statusOrCode);
    defaultHint = 'Inspect device diagnostics and gateway logs for the full speech error.';
  }

  userMessage = clampUserMessage(userMessage, 48);
  const httpTag = upstreamStatus || status || '';
  const redundantCodes = new Set(['SPEECH_UPSTREAM_ERROR', 'SPEECH_ERROR', 'UNAUTHORIZED', 'FORBIDDEN']);
  const distinctCode = code && !redundantCodes.has(upperCode) && String(code) !== String(httpTag) ? code : '';
  const badgeStatus = httpTag && distinctCode ? `${httpTag}/${distinctCode}` : (httpTag || distinctCode || '');
  const badgeProvider = normProvider || 'speech';
  const summary = sanitizeSnippet(
    `[${normStage.toUpperCase()}:${badgeProvider}${badgeStatus ? ` ${badgeStatus}` : ''}] ${message}`,
    200,
  );

  return {
    stage: normStage,
    provider: normProvider,
    status,
    upstreamStatus,
    code,
    message,
    hint: hint || defaultHint,
    userMessage,
    summary,
    at: new Date().toISOString(),
  };
}

export function formatTurnError(err, { sessionId = '', hostId = '' } = {}) {
  const status = toPositiveInt(err?.status ?? err?.statusCode);
  const code = String(err?.code || err?.data?.code || '').trim();
  const upperCode = code.toUpperCase();
  const rawMessage = typeof err === 'string' ? err : String(err?.message || '').trim();
  const message = sanitizeSnippet(rawMessage || 'Agent turn failed', 240);
  const hint = sanitizeSnippet(err?.hint || err?.data?.hint || '', 240);
  const errName = String(err?.name || '').trim();
  const cleanSessionId = String(sessionId || '').trim();
  const cleanHostId = String(hostId || '').trim();

  let userMessage = '';
  let defaultHint = '';

  if (
    upperCode === 'HOST_OFFLINE'
    || /host.*offline|\boffline\b|离线|worker.*not connected|no.*online.*host/i.test(message)
  ) {
    const shortHost = cleanHostId ? `(${cleanHostId.slice(0, 14)})` : '';
    userMessage = `目标宿主机${shortHost}已离线，请检查算力节点状态。`;
    defaultHint = 'Check host worker connectivity in Web Agent Hub.';
  } else if (
    status === 404
    || upperCode === 'SESSION_NOT_FOUND'
    || /session.*not found|找不到会话/i.test(message)
  ) {
    userMessage = '绑定的会话不存在(404)，请重新绑定或新开对话。';
    defaultHint = 'Rebind the session in Device Control or say 新开对话.';
  } else if (status === 401 || status === 403) {
    userMessage = `网关 Hub 鉴权失败(${status})，请检查宿主机 Token。`;
    defaultHint = 'Verify HUB_HOST_TOKEN / Hub authentication credentials.';
  } else if (
    errName === 'AbortError'
    || upperCode === 'ETIMEDOUT'
    || /timed?\s*out|\btimeout\b|ETIMEDOUT/i.test(message)
  ) {
    userMessage = '助手响应超时，请稍后再试或检查宿主机负载。';
    defaultHint = 'Agent turn timed out waiting for Hub reply.';
  } else if (status === 502 || status === 503 || status === 504) {
    userMessage = `云端 Hub 暂时不可用(${status})，请稍后再试。`;
    defaultHint = 'Hub API returned a transient gateway error; retry shortly.';
  } else if (
    ['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH'].includes(upperCode)
    || /ENOTFOUND|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|fetch failed|network/i.test(message)
  ) {
    userMessage = '无法连接云端 Hub，请检查网关网络。';
    defaultHint = 'Verify outbound network connectivity from StackChan gateway to Hub.';
  } else {
    const tag = String(status || code || sanitizeTag(message) || 'ERR').slice(0, 20);
    userMessage = `助手处理失败(${tag})，请查看设备诊断。`;
    defaultHint = 'Inspect device diagnostics and Hub session logs for details.';
  }

  userMessage = clampUserMessage(userMessage, 48);
  const badgeTag = status || code || 'ERR';
  const summary = sanitizeSnippet(`[TURN:hub ${badgeTag}] ${message}`, 200);

  return {
    stage: 'turn',
    provider: 'hub',
    status,
    code,
    message,
    userMessage,
    hint: hint || defaultHint,
    summary,
    ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
    ...(cleanHostId ? { hostId: cleanHostId } : {}),
    at: new Date().toISOString(),
  };
}

const EMPTY_REASONS = new Set(['empty', 'empty_transcript', 'no_final_phrase']);

export function classifyEmptyStream(res, err, { audioDurationMs, preDenoiseRmsDb, denoiseDegraded } = {}) {
  if (err || !res || (res.ok && String(res.text || '').trim()) || res.error || res.errorCode || res.code
    || res.metrics?.errorCode || res.status != null || res.upstreamStatus != null) return null;
  const metrics = res.metrics ?? {};
  const reason = String(res.reason || metrics.reason || '').trim();
  if (!EMPTY_REASONS.has(reason) && !(res.ok && !reason)) return null;
  const ms = metrics.rawAudioDurationMs ?? metrics.audioDurationMs ?? audioDurationMs;
  const db = metrics.rawRmsDb ?? metrics.preDenoiseRmsDb ?? preDenoiseRmsDb;
  const crushed = (metrics.denoiseDegraded || denoiseDegraded) === 'over_attenuated';
  return crushed || (ms >= 1500 && Number.isFinite(db) && db > SPEECH_FLOOR_DB) ? 'suspected' : 'silence';
}

export function isEmptyStreamSilence(res, err) {
  return classifyEmptyStream(res, err) === 'silence';
}

export function isNonRetriableAsrError(err, res) {
  const st = Number(err?.status ?? res?.status);
  const up = Number(err?.upstreamStatus ?? res?.upstreamStatus);
  const code = String(err?.code || err?.errorCode || res?.code || res?.errorCode || '').trim().toUpperCase();
  if ([400, 401, 403, 503].includes(st) || [400, 401, 403].includes(up)) return true;
  if (/^(?:WS_)?(?:400|401|403|1008|4400|4401|4403|45000030)$/.test(code)) return true;
  return code === 'SPEECH_NOT_CONFIGURED' || code === 'SPEECH_CAPABILITY_UNAVAILABLE' || code.startsWith('VAULT_');
}

export function toStreamError(err, res, fallbackProvider) {
  if (err instanceof Error) {
    if (!err.provider && fallbackProvider) err.provider = fallbackProvider;
    return err;
  }
  const detail = String(res?.error || res?.reason || err || 'Streaming ASR failed').trim();
  const e = new Error(detail);
  const code = String(res?.errorCode || res?.code || '').trim();
  if (code) e.code = code;
  if (res?.status !== undefined && res?.status !== null && Number.isFinite(Number(res.status))) e.status = Number(res.status);
  if (res?.upstreamStatus !== undefined && res?.upstreamStatus !== null && Number.isFinite(Number(res.upstreamStatus))) e.upstreamStatus = Number(res.upstreamStatus);
  if (res?.hint) e.hint = String(res.hint);
  e.provider = String(res?.provider || fallbackProvider || '').trim().toLowerCase().replace(/-ws$/, '');
  return e;
}

export function syncDiagnosticsLastError(lastDiagnostics) {
  if (!lastDiagnostics || typeof lastDiagnostics !== 'object') return '';
  const next = lastDiagnostics.lastSttError?.summary
    || lastDiagnostics.lastTurnError?.summary
    || lastDiagnostics.lastTtsError?.summary
    || '';
  lastDiagnostics.lastError = next;
  return next;
}

export function wrapPcm16AsWav(pcmBuffer, { sampleRate = 16000, channels = 1, bitsPerSample = 16 } = {}) {
  const pcm = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer || []);
  const sr = Math.floor(Number(sampleRate));
  const ch = Math.floor(Number(channels));
  const bps = Math.floor(Number(bitsPerSample));
  if (!Number.isFinite(sr) || sr <= 0) throw new Error('Invalid sampleRate.');
  if (!Number.isFinite(ch) || ch <= 0) throw new Error('Invalid channels.');
  if (!Number.isFinite(bps) || bps <= 0 || bps % 8 !== 0) throw new Error('Invalid bitsPerSample.');

  const blockAlign = ch * (bps / 8);
  const byteRate = sr * blockAlign;
  const dataSize = pcm.length;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(ch, 22);
  header.writeUInt32LE(sr, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bps, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcm]);
}

export function escapeSsml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const PITCH_NAMED_RE = /^(?:x-low|low|medium|high|x-high|default)$/i;
const PITCH_NUM_RE = /^[+-]?\d{1,2}(?:\.\d+)?$/;
const PITCH_ST_RE = /^([+-]?\d{1,2}(?:\.\d+)?)st$/i;
const PITCH_PCT_RE = /^([+-]?\d{1,3}(?:\.\d+)?)%$/;
const PITCH_HZ_RE = /^([+-]?\d{1,4}(?:\.\d+)?)Hz$/i;

export function normalizeSpeechSpeed(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0.5 || n > 2.0) return null;
  return Math.round(n * 100) / 100;
}

export function normalizeSpeechPitch(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < -12 || n > 12) return null;
  return Math.round(n);
}

export function speechSpeedToRateString(speed) {
  const safe = normalizeSpeechSpeed(speed);
  if (safe === null || safe === 1) return '';
  const pct = Math.round((safe - 1) * 100);
  if (pct === 0) return '';
  return `${pct > 0 ? '+' : ''}${pct}%`;
}

export function buildTtsSynthOpts({ style = '', voice = '', rate = '', speed = null, pitch = '', speechProvider = null } = {}) {
  const providerSpeed = typeof speechProvider?.getSpeed === 'function' ? speechProvider.getSpeed() : null;
  const providerPitch = typeof speechProvider?.getPitch === 'function' ? speechProvider.getPitch() : null;
  const resolvedSpeed = normalizeSpeechSpeed(speed) ?? normalizeSpeechSpeed(providerSpeed);
  const effectiveRate = String(rate || '').trim() || (resolvedSpeed !== null ? speechSpeedToRateString(resolvedSpeed) : '');
  const hasExplicitPitch = pitch !== '' && pitch !== undefined && pitch !== null;
  const effectivePitch = hasExplicitPitch
    ? pitch
    : (providerPitch !== '' && providerPitch !== undefined && providerPitch !== null && providerPitch !== 0 ? providerPitch : '');
  return {
    style,
    ...(voice ? { voice } : {}),
    ...(effectiveRate ? { rate: effectiveRate } : {}),
    ...(resolvedSpeed !== null && resolvedSpeed !== 1 ? { speed: resolvedSpeed } : {}),
    ...(effectivePitch !== '' ? { pitch: effectivePitch } : {}),
  };
}

export function formatAzureSsmlPitch(pitch) {
  if (pitch === undefined || pitch === null || pitch === '' || typeof pitch === 'boolean') return '';
  if (typeof pitch === 'number') {
    if (!Number.isFinite(pitch)) return '';
    const clamped = Math.max(-12, Math.min(12, Math.round(pitch)));
    return clamped === 0 ? '' : `${clamped > 0 ? '+' : ''}${clamped}st`;
  }
  const s = String(pitch).trim();
  if (!s) return '';
  if (PITCH_NAMED_RE.test(s)) {
    const lower = s.toLowerCase();
    return lower === 'default' || lower === 'medium' ? '' : lower;
  }
  if (PITCH_NUM_RE.test(s)) {
    const clamped = Math.max(-12, Math.min(12, Math.round(Number(s))));
    return clamped === 0 ? '' : `${clamped > 0 ? '+' : ''}${clamped}st`;
  }
  const st = s.match(PITCH_ST_RE);
  if (st) {
    const clamped = Math.max(-12, Math.min(12, Number(st[1])));
    if (!Number.isFinite(clamped) || clamped === 0) return '';
    return `${clamped > 0 ? '+' : ''}${Number(clamped.toFixed(2))}st`;
  }
  const pct = s.match(PITCH_PCT_RE);
  if (pct) {
    const n = Number(pct[1]);
    if (!Number.isFinite(n) || n === 0) return '';
    return `${n > 0 && !s.startsWith('+') ? '+' : ''}${s}`;
  }
  const hz = s.match(PITCH_HZ_RE);
  if (hz) return `${hz[1]}Hz`;
  return '';
}

export function parseVolcenginePitch(pitch) {
  if (pitch === undefined || pitch === null || pitch === '' || typeof pitch === 'boolean') return 0;
  if (typeof pitch === 'number') {
    return Number.isFinite(pitch) ? Math.max(-12, Math.min(12, Math.round(pitch))) : 0;
  }
  const s = String(pitch).trim();
  if (!s) return 0;
  if (PITCH_NAMED_RE.test(s)) {
    return ({ 'x-low': -6, low: -3, medium: 0, default: 0, high: 3, 'x-high': 6 })[s.toLowerCase()] ?? 0;
  }
  if (PITCH_NUM_RE.test(s)) return Math.max(-12, Math.min(12, Math.round(Number(s))));
  const st = s.match(PITCH_ST_RE);
  if (st) return Math.max(-12, Math.min(12, Math.round(Number(st[1]))));
  const pct = s.match(PITCH_PCT_RE);
  if (pct) {
    const ratio = 1 + Number(pct[1]) / 100;
    return ratio > 0 ? Math.max(-12, Math.min(12, Math.round(12 * Math.log2(ratio)))) : -12;
  }
  return 0;
}

export function buildAzureSsml(
  text,
  { voice = 'zh-CN-XiaoxiaoNeural', lang = 'zh-CN', style = '', rate = '', pitch = '' } = {},
) {
  let inner = escapeSsml(text);
  const cleanRate = String(rate || '').trim();
  const cleanPitch = formatAzureSsmlPitch(pitch);
  const cleanStyle = String(style || '').trim();

  const prosodyAttrs = [];
  if (cleanRate) prosodyAttrs.push(`rate="${escapeSsml(cleanRate)}"`);
  if (cleanPitch) prosodyAttrs.push(`pitch="${escapeSsml(cleanPitch)}"`);
  if (prosodyAttrs.length > 0) {
    inner = `<prosody ${prosodyAttrs.join(' ')}>${inner}</prosody>`;
  }
  if (cleanStyle) {
    inner = `<mstts:express-as style="${escapeSsml(cleanStyle)}">${inner}</mstts:express-as>`;
  }

  return (
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" ` +
    `xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${escapeSsml(lang)}">` +
    `<voice name="${escapeSsml(voice)}">${inner}</voice>` +
    `</speak>`
  );
}
