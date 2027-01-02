'use strict';

const { isIPv6 } = require('node:net');
const { createHash } = require('node:crypto');
const { sanitizeDeviceTelemetry, sanitizeE2eTelemetry, sanitizeE2eRecentRecord } = require('./deviceRelayProjection');
const { sanitizeLatencySeries } = require('./deviceE2eTelemetry');
const { sanitizeHardwareHealth } = require('./deviceHealthProjection');
const { sanitizeConnectorResultFields } = require('./deviceConnectorSanitizer');
const { validStreamResolution } = require('./deviceCommandSanitizer');
const { GENERIC_DEVICE_ACTIONS } = require('./deviceCapabilities');
const { PHONE_COMMANDS } = require('./devicePhoneSanitizer');
const { safeToolIdentifier } = require('./toolTelemetry');
const { redact } = require('./anomalyInbox');

const COMMAND_RESULT_TTL_MS = 5 * 60 * 1000;
const COMMAND_TRACE_TTL_MS = 30 * 60 * 1000;
const MAX_COMMAND_TRACES = 24;
const MAX_COMMAND_RESULTS_PER_DEVICE = 16;
const CAPTURE_UPLOAD_GRANT_TTL_MS = 2 * 60 * 1000;

const SAFE_ID_RE = /^[a-zA-Z0-9_.:-]{1,120}$/;
const ATTACHMENT_URL_RE = /^\/api\/attachments\/[a-zA-Z0-9_.%:-]{1,120}\/[a-zA-Z0-9_.%:-]{1,120}$/;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cleanText(raw, maxLen = 200) {
  return typeof raw === 'string' ? raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, maxLen) : '';
}

function sanitizeSafeId(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return trimmed && trimmed !== '.' && trimmed !== '..' && SAFE_ID_RE.test(trimmed) ? trimmed : '';
}

function sanitizeIso(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function sanitizeCaptureUploadGrant(raw, now = Date.now()) {
  if (!isPlainObject(raw)) return null;
  const memberId = sanitizeSafeId(raw.memberId);
  const requestedBy = sanitizeSafeId(raw.requestedBy);
  const sessionId = sanitizeSafeId(raw.sessionId);
  const expiresAt = sanitizeIso(raw.expiresAt);
  if (!memberId || !sessionId || !expiresAt) return null;
  if (Date.parse(expiresAt) <= now) return null;
  return { memberId, sessionId, expiresAt, ...(requestedBy && { requestedBy }) };
}

function sanitizeCommandResultAttachments(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (out.length >= 4) break;
    if (!isPlainObject(item)) continue;
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    if (!url || !ATTACHMENT_URL_RE.test(url)) continue;
    const attachmentId = sanitizeSafeId(item.attachmentId || '');
    const filename = cleanText(item.filename || item.name || 'photo.jpg', 120) || 'photo.jpg';
    const mime = cleanText(item.mime || item.contentType || 'image/jpeg', 80) || 'image/jpeg';
    const { size } = item;
    if (size !== undefined && (!Number.isFinite(size) || size < 0)) continue;
    out.push({
      ...(attachmentId ? { attachmentId } : {}),
      filename,
      mime,
      ...(size !== undefined ? { size: Math.round(size) } : {}),
      url,
    });
  }
  return out;
}

const MAX_DIAGNOSTICS_JSON_BYTES = 24 * 1024;

// Only project measurements and short machine labels. Never copy gateway objects,
// speech previews, profile identities, file paths or error bodies into an RPC result.
function measurements(raw, fields, labels = '') {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const key of fields.split(' ')) {
    const value = raw[key];
    if (typeof value === 'boolean' || (Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER)) out[key] = value;
  }
  for (const key of labels.split(' ')) {
    if (key && safeToolIdentifier(raw[key])) out[key] = raw[key];
  }
  for (const key of ['ts', 'at', 'updatedAt', 'lastSttAt', 'offlineSince', 'endAt']) {
    const value = sanitizeIso(raw[key]);
    if (value) out[key] = value;
  }
  return out;
}

function diagnosticMap(raw, project) {
  if (!isPlainObject(raw)) return {};
  const entries = Object.entries(raw).filter(([key]) => safeToolIdentifier(key)).slice(0, 16);
  return Object.fromEntries(entries.map(([key, value]) => [key, project(value)]).filter(([, value]) => value != null));
}

// Match content fields rather than status strings such as "reply sent" or "speechProvider".
const LOG_CONTENT_RE = /transcript|prompt|utterance|speaker[_-]?name|last[_-]?stt[_-]?text|tool[_-]?args|(?:speech|reply)(?:[._-]?(?:text|body|content|payload|preview|message|delta)|["']?\s*[:=：])/i;
const LOG_SPOKEN_BODY_RE = /(?:speech|reply)\s+(?!(?:config|provider|music|started|ended|sent|received|queued|timed out|failed|ready|latency|duration)\b)\S/i;
const LOG_CREDENTIAL_RE = /authorization|cookie|password|secret|token|api[_-]?key|(?:basic|bearer)\s|gh[pousr]_|github_pat_|(?:^|[^a-z0-9])sk[-_]|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]+\./i;
const LOG_ADDRESS_RE = /(?:https?|wss?|ftp):\/\/|(?:\d{1,3}\.){3}\d{1,3}|\S+@\S+\.\S+/i;
const LOG_PHONE_RE = /(?:\b(?:phone|mobile|tel)|手机|电话)(?:[_ -]?number)?["']?[\s:=：'"+(-]*\d|(?<!\d)(?:86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)|\+(?:[ ()-]*\d){7,15}|\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/i;

function sanitizeLogMessage(raw) {
  const text = cleanText(raw, 720);
  if (LOG_CONTENT_RE.test(text) || LOG_SPOKEN_BODY_RE.test(text) || LOG_CREDENTIAL_RE.test(text)
    || LOG_ADDRESS_RE.test(text) || LOG_PHONE_RE.test(text)
    || (text.includes(':') && text.split(/[^a-f0-9:]+/i).some(isIPv6))) return '[redacted]';
  return redact(text, 360);
}

function boundDiagnostics(out) {
  const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (bytes(out) <= MAX_DIAGNOSTICS_JSON_BYTES) return out;
  out.truncated = true;
  // Logs are oldest first; all telemetry rings are newest first.
  const rings = [out.recentLogs, out.asrTelemetry?.recent, out.e2eTelemetry?.recent,
    out.e2eTelemetry?.summary?.recent, out.doaTelemetry?.recent, out.recentFiltered].filter(Array.isArray);
  while (rings.some((ring) => ring.length)) {
    for (const ring of rings) {
      if (!ring.length) continue;
      const count = Math.ceil(ring.length / 2);
      if (ring === out.recentLogs) ring.splice(0, count);
      else ring.splice(-count);
    }
    if (bytes(out) <= MAX_DIAGNOSTICS_JSON_BYTES) return out;
  }
  // A large summary alone can exceed the byte budget.
  for (const key of Object.keys(out).sort((a, b) => bytes(out[b]) - bytes(out[a]))) {
    if (key !== 'truncated') delete out[key];
    if (bytes(out) <= MAX_DIAGNOSTICS_JSON_BYTES) break;
  }
  return out;
}

function sanitizeDiagnosticsPayload(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  const recent = (rows) => Array.isArray(rows) ? rows.slice(0, 30).filter(isPlainObject) : [];
  const counter = (n) => Number.isSafeInteger(n) && n >= 0 ? n : null;
  if (Number.isInteger(raw.volume) && raw.volume >= 0 && raw.volume <= 100) out.volume = raw.volume;
  if (isPlainObject(raw.turnTrace)) out.turnTrace = {
    ...measurements(raw.turnTrace, 'total'), byDecision: diagnosticMap(raw.turnTrace.byDecision, counter),
  };
  if (isPlainObject(raw.ambientGate)) out.ambientGate = {
    ...measurements(raw.ambientGate, 'enabled evaluated passed dropped deferred deferredMerged deferredExpired agentSilentAfterPass quietLockTriggered lastLatencyMs maxLatencyMs bufferedDevices'),
    byCategory: diagnosticMap(raw.ambientGate.byCategory, counter),
  };
  if (isPlainObject(raw.cloudConnectivity)) out.cloudConnectivity = measurements(raw.cloudConnectivity, 'online alertActive consecutiveFailures');
  if (isPlainObject(raw.audioFrontend)) out.audioFrontend = measurements(raw.audioFrontend,
    'highpassHz denoiseAvailable vadAvailable vadThreshold streamingDenoiseEnabled', 'denoiseBackend denoiseModelType vadBackend streamingDenoiseMode');
  if (isPlainObject(raw.audioDiag)) out.audioDiag = measurements(raw.audioDiag, 'enabled maxSamples maxBytes capturedCount', 'mode');
  if (isPlainObject(raw.lastDiagnostics)) {
    out.lastDiagnostics = measurements(raw.lastDiagnostics,
      'lastSttBytes lastTtsPackets lastVadRms peakVadRms lastVadSilenceMs lastDenoiseMs lastDenoiseChunks lastDenoiseApplied lastTtsMuted',
      'lastVadReason lastVadMethod lastDenoiseBackend lastDenoiseMode');
    for (const key of ['lastSttError', 'lastTtsError', 'lastTurnError']) {
      if (isPlainObject(raw.lastDiagnostics[key])) out.lastDiagnostics[key] = measurements(raw.lastDiagnostics[key], 'status upstreamStatus', 'stage provider code');
    }
  }
  const telemetry = sanitizeDeviceTelemetry(raw.telemetry);
  if (telemetry) out.telemetry = telemetry;
  if (isPlainObject(raw.asrCircuit)) out.asrCircuit = {
    ...measurements(raw.asrCircuit, 'enabled consecutiveFailures cooldownUntil fallbackActive tripped', 'state activeProvider'),
    providers: diagnosticMap(raw.asrCircuit.providers, (p) => measurements(p, 'consecutiveFailures tripped trippedUntil remainingCooldownMs')),
  };
  if (isPlainObject(raw.asrTelemetry)) {
    const { summary, recent: entries } = raw.asrTelemetry;
    const asrStats = (s) => {
      const stats = measurements(s, 'total ok failed failureRate retries retrySuccesses retrySuccessRate fallbacks emptyCount avgPartials avgFlickerRate totalAudioDurationMs', 'provider model');
      for (const key of ['connectMs', 'ttftMs', 'e2fMs', 'totalMs']) {
        const series = sanitizeLatencySeries(s?.[key]);
        if (series) stats[key] = series;
      }
      return stats;
    };
    out.asrTelemetry = {
      summary: isPlainObject(summary) ? { ...asrStats(summary), byProvider: diagnosticMap(summary.byProvider, asrStats) } : null,
      recent: recent(entries).map((r) => measurements(r, 'ok usedStreaming fallback connectMs ttftMs e2fMs totalMs denoiseMs audioDurationMs transcriptChars', 'provider model')),
    };
  }
  if (isPlainObject(raw.e2eTelemetry)) out.e2eTelemetry = {
    summary: sanitizeE2eTelemetry(raw.e2eTelemetry.summary),
    recent: recent(raw.e2eTelemetry.recent).map(sanitizeE2eRecentRecord).filter(Boolean),
  };
  if (isPlainObject(raw.doaTelemetry)) out.doaTelemetry = {
    ...measurements(raw.doaTelemetry, 'enabled', 'arbitrationMode'),
    summary: measurements(raw.doaTelemetry.summary, 'totalSamples turnSamples probeSamples markSamples availableSamples doaUpdateTurns doaTriggeredTurns effectiveTurns effectiveTurnTriggerCount effectiveTurnTriggerRate silentTurns silentFalseTriggerCount silentFalseTriggerRate visualComparedCount visualAgreeCount visualAgreeRate meanAbsDoaVisualDiffDeg visualOverrideCount visualOverrideRate'),
    recent: recent(raw.doaTelemetry.recent).map((r) => ({
      ...measurements(r, 'durationMs', 'kind arbitrationMode turnDecision'),
      doa: measurements(r.doa, 'available enabled invert cooldownMs yaw lag ildDb ncc mic1Rms mic2Rms noiseFloor updates deltaUpdates turns deltaTurns turnTriggered'),
      visual: measurements(r.visual, 'attempted found yaw latencyMs'),
      finalHead: measurements(r.finalHead, 'yaw visualOverrodeDoa', 'source'),
    })),
  };
  if (isPlainObject(raw.visionWatch)) out.visionWatch = {
    ...measurements(raw.visionWatch, 'enabled remainingSec', 'phase effectiveMode'),
    metrics: measurements(raw.visionWatch.metrics, 'attempts frames captureErrors skippedUnchanged vlmCalls vlmSuccesses vlmErrors postureErrors screenReadableFrames averageCaptureMs averageAnalysisMs'),
  };
  if (isPlainObject(raw.voiceprints)) out.voiceprints = measurements(raw.voiceprints, 'enabled minScore profileCount', 'backend gatePolicy');
  if (Array.isArray(raw.recentFiltered)) out.recentFiltered = recent(raw.recentFiltered).slice(0, 15)
    .map((r) => measurements(r, 'score minScore', 'kind'));
  const health = sanitizeHardwareHealth(raw.hardwareHealth);
  if (health) {
    const { deviceId, wifiSsid, deviceIp, lastDisconnect, diagnosis, recentEvents, ...metrics } = health;
    // Validate before the health projection's 40-character truncation can hide a bad suffix.
    const version = cleanText(raw.hardwareHealth.firmwareVersion, 41);
    out.hardwareHealth = {
      ...metrics, firmwareVersion: version.length <= 40 && /^v?\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]{1,24})?$/.test(version) ? version : '',
      ...(diagnosis ? { diagnosis: { code: diagnosis.code, status: diagnosis.status } } : {}),
    };
  }
  if (Array.isArray(raw.recentLogs)) out.recentLogs = raw.recentLogs.slice(-60).filter(isPlainObject).map((l) => ({
    ts: sanitizeIso(l.ts), level: ['debug', 'info', 'warn', 'error'].includes(l.level) ? l.level : 'info',
    message: sanitizeLogMessage(l.message),
  })).filter((l) => l.message);
  return boundDiagnostics(out);
}

function cameraStatus(action, raw) {
  if (!['stream_control', 'privacy_mode', 'get_diagnostics'].includes(action) || !isPlainObject(raw)) return {};
  const { streaming, privacyMode, fps, resolution, clients, lastFrameAgeMs, frameSeq, hasActiveSession } = raw;
  if (![streaming, privacyMode, hasActiveSession].every(value => typeof value === 'boolean')
    || !Number.isInteger(fps) || fps < 1 || fps > 15 || !validStreamResolution(resolution)
    || ![clients, frameSeq, lastFrameAgeMs ?? 0].every(value => Number.isSafeInteger(value) && value >= 0)) return {};
  return { stream: { streaming, privacyMode, fps, resolution, clients, lastFrameAgeMs, frameSeq, hasActiveSession } };
}

function ptzData(action, raw) {
  if (action !== 'ptz_control' || !isPlainObject(raw)) return {};
  const data = {};
  if (['up', 'down', 'left', 'right', 'stop'].includes(raw.move)) data.move = raw.move;
  if (typeof raw.ptzSpeed === 'number' && Number.isFinite(raw.ptzSpeed) && raw.ptzSpeed >= 0.1 && raw.ptzSpeed <= 1) {
    data.ptzSpeed = Math.round(raw.ptzSpeed * 100) / 100;
  }
  if (Number.isInteger(raw.durationMs) && raw.durationMs >= 0 && raw.durationMs <= 2000) data.durationMs = raw.durationMs;
  if (typeof raw.stopped === 'boolean') data.stopped = raw.stopped;
  return Object.keys(data).length ? { data } : {};
}

function roverData(action, raw) {
  if (!['drive', 'stop', 'dock', 'set_led', 'set_oled', 'get_diagnostics'].includes(action) || !isPlainObject(raw)) return {};
  const data = {};
  if (['t1', 't13', 't132'].includes(raw.protocol)) data.protocol = raw.protocol;
  if (raw.httpStatus === 200) data.httpStatus = 200;
  if (Number.isInteger(raw.chassisRttMs) && raw.chassisRttMs >= 0 && raw.chassisRttMs <= 60000) {
    data.chassisRttMs = raw.chassisRttMs;
  }
  if (action === 'set_oled' && Number.isInteger(raw.lineNum) && raw.lineNum >= 0 && raw.lineNum <= 3) data.lineNum = raw.lineNum;
  for (const key of ['io4', 'io5', 'pwm']) {
    if (Number.isInteger(raw[key]) && raw[key] >= 0 && raw[key] <= 255) data[key] = raw[key];
  }
  for (const key of ['left', 'right']) {
    if (Number.isFinite(raw[key]) && Math.abs(raw[key]) <= 0.5) data[key] = raw[key];
  }
  for (const key of ['velocity', 'angularVelocity', 'batteryPct', 'voltage', 'tempC']) {
    if (Number.isFinite(raw[key])) data[key] = raw[key];
  }
  for (const key of ['durationMs', 'effectiveDurationMs', 'watchdogTimeoutMs']) {
    const max = action === 'drive' && key !== 'watchdogTimeoutMs' ? 5000 : 500;
    if (Number.isInteger(raw[key]) && raw[key] >= 0 && raw[key] <= max) data[key] = raw[key];
  }
  for (const key of ['moving', 'reachable', 'stopped']) {
    if (typeof raw[key] === 'boolean') data[key] = raw[key];
  }
  return Object.keys(data).length ? { data } : {};
}

const ROVER_ERRORS = {
  ROVER_LOW_BATTERY: '电量过低，已拒绝驱动。',
  ROVER_HTTP_ERROR: '底盘 HTTP 请求失败。',
  ROVER_LATE_ACK: 'Drive acknowledgement arrived after stop.',
  ROVER_UNREACHABLE: '底盘失联或遥测不可用。',
  ROVER_INVALID_PAYLOAD: '小车参数无效。',
  ROVER_UNSUPPORTED: '小车不支持该指令。',
  ROVER_CANCELLED: '适配器已停止。',
  ROVER_FAILED: '小车执行失败。',
};

function sanitizeCommandResultsInput(raw, now = Date.now(), rover = false) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (out.length >= 8) break;
    if (!isPlainObject(entry)) continue;
    const commandId = sanitizeSafeId(entry.commandId || entry.id || '');
    if (!commandId) continue;
    const inner = isPlainObject(entry.result) ? entry.result : entry;
    const error = cleanText(inner.error || entry.error || '', 240);
    const action = cleanText(entry.action || entry.type || '', 40);
    const requiresAck = !action || GENERIC_DEVICE_ACTIONS.includes(action);
    const ok = entry.ok !== false && (requiresAck ? inner.ok === true : inner.ok !== false);
    if (rover) {
      const code = inner.errorCode ?? entry.errorCode;
      const errorCode = typeof code === 'string' && Object.hasOwn(ROVER_ERRORS, code) ? code
        : /电量过低|low battery/i.test(error) ? 'ROVER_LOW_BATTERY' : 'ROVER_FAILED';
      const acknowledged = ok && inner.ok === true;
      out.push({ commandId, action, ok: acknowledged,
        ...(!acknowledged && { errorCode, error: ROVER_ERRORS[errorCode] }),
        ...roverData(action, inner.data), completedAt: sanitizeIso(entry.completedAt) || new Date(now).toISOString() });
      continue;
    }
    if (action === 'device_show_image' || action === 'screen_push' || PHONE_COMMANDS.includes(action)) {
      const fields = sanitizeConnectorResultFields(action, entry.ok === false ? { ...inner, ok: false } : inner);
      if (action === 'phone_screenshot' && fields.ok) {
        const [image] = sanitizeCommandResultAttachments(inner.attachments);
        if (image?.attachmentId?.startsWith('tv_') && image.mime === 'image/png'
          && image.url.endsWith(`/${image.attachmentId}`)) {
          fields.attachments = [{ ...image, filename: 'phone.png' }];
          fields.frameCount = 1;
        } else Object.assign(fields, { ok: false, code: 'PHONE_INVALID_SCREEN' });
      }
      out.push({ commandId, action, ...fields, completedAt: sanitizeIso(entry.completedAt) || new Date(now).toISOString() });
      continue;
    }
    const sessionId = sanitizeSafeId(inner.sessionId || entry.sessionId || '');
    const frameCountRaw = Number(inner.frameCount);
    const frameCount = Number.isFinite(frameCountRaw) && frameCountRaw >= 0 ? Math.round(frameCountRaw) : undefined;
    const attachments = sanitizeCommandResultAttachments(inner.attachments);
    const diagnostics = sanitizeDiagnosticsPayload(inner.diagnostics);
    const completedAt = sanitizeIso(entry.completedAt) || new Date(now).toISOString();
    out.push({
      commandId,
      ...(action ? { action } : {}),
      ok,
      ...(error ? { error } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(frameCount !== undefined ? { frameCount } : {}),
      ...(typeof inner.turnPosted === 'boolean' ? { turnPosted: inner.turnPosted } : {}),
      ...(typeof inner.triggeredDeviceCapture === 'boolean' ? { triggeredDeviceCapture: inner.triggeredDeviceCapture } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(diagnostics ? { diagnostics } : {}),
      ...cameraStatus(action, inner.stream),
      ...roverData(action, inner.data),
      ...ptzData(action, inner.data),
      ...sanitizeConnectorResultFields(action, inner),
      completedAt,
    });
  }
  return out;
}

function isCommandResultFresh(entry, now = Date.now()) {
  if (!isPlainObject(entry) || !entry.commandId) return false;
  const ms = Date.parse(entry.completedAt || '');
  return Number.isFinite(ms) && now - ms <= COMMAND_RESULT_TTL_MS;
}

function mergeCommandResults(existingRaw, incomingRaw, now = Date.now(), rover = false) {
  const byId = new Map();
  for (const entry of (Array.isArray(existingRaw) ? existingRaw : [])) {
    if (isCommandResultFresh(entry, now)) byId.set(entry.commandId, entry);
  }
  for (const entry of sanitizeCommandResultsInput(incomingRaw, now, rover)) {
    byId.set(entry.commandId, entry);
  }
  return [...byId.values()].slice(-MAX_COMMAND_RESULTS_PER_DEVICE);
}

function isCommandFresh(cmd, now) {
  return isPlainObject(cmd) && now - Date.parse(cmd.createdAt) <= (cmd.action === 'drive' ? 10000 : 300000);
}

function liveTraces(record, now) {
  return (record?.commandTraces || []).filter(t => now - Date.parse(t.createdAt) <= COMMAND_TRACE_TTL_MS)
    .map(t => t.status === 'pending' && !isCommandFresh(t, now) ? { ...t, status: 'expired' } : t);
}

function recentRoverTraces(record, now) {
  return record.kind === 'mobile_robot' ? { commandTraces: liveTraces(record, now).slice(-5) } : {};
}

function commandRequester(memberId) {
  return memberId ? `member_${createHash('sha256').update(memberId).digest('hex').slice(0, 16)}` : '';
}

function newRoverCompletions(previous, record) {
  if (record.kind !== 'mobile_robot') return [];
  const active = new Set((previous?.commandTraces || []).filter(t => ['pending', 'in_progress'].includes(t.status))
    .map(t => t.commandId));
  return record.commandTraces.filter(t => t.status === 'completed' && t.requestedBy && active.has(t.commandId)).slice(-8);
}

function enqueueCommandState(record, command, maxPending, now) {
  const { commandId, action, createdAt, payload, requestedBy } = command;
  const pendingCommands = (record.pendingCommands || []).filter(c => isCommandFresh(c, now)
    && !(action === 'stop' && ['drive', 'patrol'].includes(c.action))
    && !(action === 'ptz_control' && payload?.move === 'stop' && c.action === 'ptz_control')).concat(command).slice(-maxPending);
  const queued = new Set(pendingCommands.map(c => c.commandId));
  const traces = liveTraces(record, now).map(t => t.status === 'pending' && !queued.has(t.commandId)
    ? { ...t, status: 'expired' } : t);
  const payloadSummary = {};
  const fields = action === 'drive' ? ['velocity', 'angularVelocity', 'durationMs', 'watchdogTimeoutMs', 'minBatteryPct']
    : action === 'set_led' ? ['brightness', 'io4', 'io5', 'red', 'green', 'blue']
      : action === 'set_oled' ? ['lineNum']
        : action === 'ptz_control' ? ['ptzSpeed', 'durationMs'] : [];
  for (const key of fields) if (Number.isFinite(payload[key])) payloadSummary[key] = payload[key];
  if (action === 'ptz_control' && ['up', 'down', 'left', 'right', 'stop'].includes(payload.move)) payloadSummary.move = payload.move;
  traces.push({
    commandId, deviceId: record.deviceId, action, payloadSummary,
    requestedBy: commandRequester(requestedBy),
    createdAt, deliveredAt: null, completedAt: null, status: 'pending', ok: null, errorCode: '', error: '', data: {},
  });
  return { pendingCommands, commandTraces: traces.slice(-MAX_COMMAND_TRACES) };
}

function heartbeatCommandState(record, incoming, delivered, kind, now) {
  const traces = liveTraces(record, now);
  const rover = kind === 'mobile_robot';
  const receipts = rover && Array.isArray(incoming) ? incoming.slice(0, 8).filter(entry => {
    const trace = traces.find(t => t.commandId === (entry?.commandId || entry?.id));
    return !trace || (['pending', 'in_progress'].includes(trace.status) && (!entry.action || entry.action === trace.action));
  }) : incoming;
  const commandResults = mergeCommandResults(record?.commandResults, receipts, now, rover);
  const ids = new Set(delivered.map(c => c.commandId));
  const commandTraces = traces.map(t => {
    // Some existing gateways return a result in the same heartbeat that drains the queue.
    if (t.status === 'pending' && ids.has(t.commandId)) t = { ...t, status: 'in_progress', deliveredAt: new Date(now).toISOString() };
    if (t.status !== 'in_progress') return t;
    const result = commandResults.find(r => r.commandId === t.commandId && (!r.action || r.action === t.action));
    if (!result) return t;
    // Do not extend retention of attachments, diagnostics, session IDs or free-form errors.
    return { ...t, status: 'completed', completedAt: result.completedAt, ok: result.ok === true,
      errorCode: result.errorCode || '', error: result.ok ? '' : ROVER_ERRORS[result.errorCode] || '设备执行失败。',
      ...roverData(t.action, result.data), ...ptzData(t.action, result.data) };
  });
  return { commandResults, commandTraces };
}

function findCommandResultInRecords(records, commandId, { now = Date.now() }) {
  const safeCmdId = sanitizeSafeId(commandId);
  if (!safeCmdId) return { ok: false, status: 400, error: 'Invalid commandId.' };

  const traces = records.flatMap(rec => liveTraces(rec, now).filter(t => t.commandId === safeCmdId));
  for (const rec of records) {
    if (!rec) continue;
    const results = Array.isArray(rec.commandResults) ? rec.commandResults : [];
    const matched = results.find((r) => r && r.commandId === safeCmdId && isCommandResultFresh(r, now));
    const trace = traces.find(t => t.deviceId === rec.deviceId);
    if (matched && trace && trace.status === 'completed' && (!matched.action || trace.action === matched.action)) {
      return { ...trace, ok: true, trace, result: matched };
    }
    if (matched && !trace) {
      return { ok: true, commandId: safeCmdId, status: 'completed', deviceId: rec.deviceId, result: matched };
    }
  }
  const trace = ['completed', 'pending', 'in_progress', 'expired'].map(s => traces.find(t => t.status === s)).find(Boolean);
  if (trace) {
    // Envelope ok means lookup succeeded; execution ok lives in trace and the legacy result.
    return { ...trace, ok: true, trace, ...(trace.status === 'completed' && { result: trace }) };
  }
  for (const rec of records) {
    if (!rec) continue;
    const pending = Array.isArray(rec.pendingCommands) ? rec.pendingCommands : [];
    const queued = pending.find((c) => c && c.commandId === safeCmdId && isCommandFresh(c, now));
    if (queued) {
      return { ok: true, commandId: safeCmdId, status: 'pending', deviceId: rec.deviceId };
    }
  }
  return { ok: true, commandId: safeCmdId, status: 'in_progress' };
}

module.exports = {
  COMMAND_RESULT_TTL_MS,
  MAX_COMMAND_RESULTS_PER_DEVICE,
  CAPTURE_UPLOAD_GRANT_TTL_MS,
  sanitizeCaptureUploadGrant,
  sanitizeCommandResultsInput,
  mergeCommandResults,
  isCommandFresh, commandRequester, newRoverCompletions, enqueueCommandState, heartbeatCommandState, recentRoverTraces, liveTraces,
  findCommandResultInRecords,
};
