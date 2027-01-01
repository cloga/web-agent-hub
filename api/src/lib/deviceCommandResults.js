'use strict';

const { sanitizeE2eTelemetry, sanitizeE2eRecentRecord } = require('./deviceRelayProjection');
const { sanitizeHardwareHealth } = require('./deviceHealthProjection');
const { sanitizeConnectorResultFields } = require('./deviceConnectorSanitizer');
const { PHONE_COMMANDS } = require('./devicePhoneSanitizer');

const COMMAND_RESULT_TTL_MS = 5 * 60 * 1000;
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
  const sessionId = sanitizeSafeId(raw.sessionId);
  const expiresAt = sanitizeIso(raw.expiresAt);
  if (!memberId || !sessionId || !expiresAt) return null;
  if (Date.parse(expiresAt) <= now) return null;
  return { memberId, sessionId, expiresAt };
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

function sanitizeDiagnosticsPayload(raw) {
  if (!isPlainObject(raw)) return null;
  const recentLogs = Array.isArray(raw.recentLogs)
    ? raw.recentLogs.slice(-60).filter((l) => isPlainObject(l)).map((l) => ({
      ts: sanitizeIso(l.ts) || '',
      level: cleanText(l.level, 16) || 'info',
      message: cleanText(l.message, 360),
    })).filter((l) => l.message)
    : [];
  const out = {
    ...(isPlainObject(raw.audioFrontend) ? { audioFrontend: raw.audioFrontend } : {}),
    ...(isPlainObject(raw.lastDiagnostics) ? { lastDiagnostics: raw.lastDiagnostics } : {}),
    ...(isPlainObject(raw.telemetry) ? { telemetry: raw.telemetry } : {}),
    ...(isPlainObject(raw.asrTelemetry) ? {
      asrTelemetry: {
        summary: isPlainObject(raw.asrTelemetry.summary) ? raw.asrTelemetry.summary : null,
        recent: Array.isArray(raw.asrTelemetry.recent) ? raw.asrTelemetry.recent.slice(0, 30) : [],
      },
    } : {}),
    ...(isPlainObject(raw.e2eTelemetry) ? {
      e2eTelemetry: {
        summary: sanitizeE2eTelemetry(raw.e2eTelemetry.summary),
        recent: Array.isArray(raw.e2eTelemetry.recent)
          ? raw.e2eTelemetry.recent.slice(0, 30).map(sanitizeE2eRecentRecord).filter(Boolean)
          : [],
      },
    } : {}),
    ...(sanitizeHardwareHealth(raw.hardwareHealth) ? { hardwareHealth: sanitizeHardwareHealth(raw.hardwareHealth) } : {}),
    recentLogs,
  };
  try {
    const serialized = JSON.stringify(out);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_DIAGNOSTICS_JSON_BYTES) {
      out.recentLogs = out.recentLogs.slice(-20);
      if (out.asrTelemetry && Array.isArray(out.asrTelemetry.recent)) {
        out.asrTelemetry.recent = out.asrTelemetry.recent.slice(0, 10);
      }
      if (out.e2eTelemetry && Array.isArray(out.e2eTelemetry.recent)) {
        out.e2eTelemetry.recent = out.e2eTelemetry.recent.slice(0, 10);
      }
      out.truncated = true;
    }
  } catch {
    return null;
  }
  return out;
}

function sanitizeCommandResultsInput(raw, now = Date.now()) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (out.length >= 8) break;
    if (!isPlainObject(entry)) continue;
    const commandId = sanitizeSafeId(entry.commandId || entry.id || '');
    if (!commandId) continue;
    const inner = isPlainObject(entry.result) ? entry.result : entry;
    const ok = inner.ok !== false && entry.ok !== false;
    const error = cleanText(inner.error || entry.error || '', 240);
    const action = cleanText(entry.action || entry.type || '', 40);
    if (action === 'device_show_image' || PHONE_COMMANDS.includes(action)) {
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

function mergeCommandResults(existingRaw, incomingRaw, now = Date.now()) {
  const byId = new Map();
  for (const entry of (Array.isArray(existingRaw) ? existingRaw : [])) {
    if (isCommandResultFresh(entry, now)) byId.set(entry.commandId, entry);
  }
  for (const entry of sanitizeCommandResultsInput(incomingRaw, now)) {
    byId.set(entry.commandId, entry);
  }
  return [...byId.values()].slice(-MAX_COMMAND_RESULTS_PER_DEVICE);
}

function findCommandResultInRecords(records, commandId, { isCommandFresh, now = Date.now() }) {
  const safeCmdId = sanitizeSafeId(commandId);
  if (!safeCmdId) return { ok: false, status: 400, error: 'Invalid commandId.' };

  for (const rec of records) {
    if (!rec) continue;
    const results = Array.isArray(rec.commandResults) ? rec.commandResults : [];
    const matched = results.find((r) => r && r.commandId === safeCmdId && isCommandResultFresh(r, now));
    if (matched) {
      return { ok: true, commandId: safeCmdId, status: 'completed', deviceId: rec.deviceId, result: matched };
    }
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
  findCommandResultInRecords,
};
