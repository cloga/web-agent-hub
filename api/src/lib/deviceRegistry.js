'use strict';

const crypto = require('node:crypto');
const {
  ALLOWED_DEVICE_ROLES, sanitizeSpeechSpeed, sanitizeSpeechPitch, sanitizeDeviceRole, sanitizePublicUrl, sanitizeDeviceTelemetry, sanitizeDeviceDiagnostics, sanitizeHeartbeatDiagnostics,
  isLoopbackOrUnspecifiedHostname, isPrivateLanHostname, isPrivateLanUrl,
  isStackChanKind, isEdgeRelayDevice, isStackChanRelayDevice, cleanRelayDisplayName,
  projectLogicalDevices, selectRelayCommandTargets,
} = require('./deviceRelayProjection');
const { createCommandPayloadSanitizer, sanitizeVolume, sanitizeVoiceprintSettings, relayPreferences } = require('./deviceCommandSanitizer');
const { ownerSettings, resolveOwnerCommand, reconcileOwnerRemoval, voiceprintCommandSettings, projectOwnerSettings } = require('./deviceVoiceprintOwner');
const { sanitizeSupportedCommands } = require('./deviceConnectorSanitizer');
const { screenGrants } = require('./deviceScreenImage');
const { cameraMetadata, scopeCameraCommand, deliverCameraCommand } = require('./deviceScreenPush');
const {
  CAPTURE_UPLOAD_GRANT_TTL_MS, sanitizeCaptureUploadGrant, findCommandResultInRecords,
  isCommandFresh, enqueueCommandState, heartbeatCommandState, newRoverCompletions, recentRoverTraces, liveTraces,
} = require('./deviceCommandResults');
const { sanitizeUpdateStatus, sanitizeAsrHealth, emitDeviceHeartbeatAnomalies } = require('./deviceHeartbeatAnomalies');
const { mergeE2eHistory, applyDeviceE2eProjection } = require('./deviceE2eTelemetry');
const { mergeHardwareHealth } = require('./deviceHealthProjection');
const { updateRecordAvailability, projectDeviceAvailability } = require('./deviceAvailability');
const {
  CORE_DEVICE_COMMANDS, DEVICE_KIND_CAPABILITIES, ALLOWED_DEVICE_COMMANDS,
  ALLOWED_SPEECH_PROVIDERS, ALLOWED_RELAY_MODES, ALLOWED_REASONING_EFFORTS,
  ALLOWED_CONTEXT_TIERS, ALLOWED_TOOL_POLICIES, ALLOWED_SPEED_PRESETS,
  normalizeDeviceKind, isCommandAllowedForKind, checkAgentRoverCommand, GENERIC_DEVICE_ACTIONS, OPT_IN_DEVICE_COMMANDS, isActionAdvertised, cameraTelemetry,
  ROVER_WRITE_ACTIONS, ROVER_ACTIVE_TURN_REQUIRED,
} = require('./deviceCapabilities');

const DEVICE_ONLINE_WINDOW_MS = 45_000;
const MAX_DEVICES = 32;
const MAX_PENDING_COMMANDS_PER_DEVICE = 20;
const CAS_MAX_RETRIES = 4;

const DEVICE_ID_RE = /^[a-zA-Z0-9_.:-]{1,80}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9_.:-]{1,120}$/;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cleanText(raw, maxLen = 120) {
  return typeof raw === 'string' ? raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, maxLen) : '';
}

function sanitizeIdWithRe(raw, re) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return trimmed && trimmed !== '.' && trimmed !== '..' && re.test(trimmed) ? trimmed : '';
}

const sanitizeDeviceId = (raw) => sanitizeIdWithRe(raw, DEVICE_ID_RE);
const sanitizeSafeId = (raw) => sanitizeIdWithRe(raw, SAFE_ID_RE);

function sanitizeLanUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    const pathname = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${pathname}`;
  } catch { return ''; }
}

function sanitizeIso(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

function sanitizeHardwareSeenAt(raw, now) {
  const iso = sanitizeIso(raw);
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms > now + MAX_CLOCK_SKEW_MS) return '';
  return ms > now ? new Date(now).toISOString() : iso;
}

function sanitizeConnectedHardware(raw) {
  if (!Array.isArray(raw)) return [];
  const items = [];
  for (const entry of raw) {
    if (items.length >= 8) break;
    if (!isPlainObject(entry)) continue;
    const id = cleanText(entry.id ?? entry.deviceId, 80);
    if (id) items.push({ id, mode: cleanText(entry.mode, 40), listening: Boolean(entry.listening), lastSeenAt: sanitizeIso(entry.lastSeenAt) });
  }
  return items;
}

function sanitizeActiveSession(raw) {
  if (!isPlainObject(raw)) return null;
  const sessionId = sanitizeSafeId(raw.sessionId);
  const alias = cleanText(raw.alias, 80);
  return sessionId || alias ? { sessionId, alias } : null;
}

function sanitizeComputeBinding(raw) {
  if (!isPlainObject(raw)) return null;
  const pick = (v, list) => { const s = cleanText(v, 32).toLowerCase(); return list.includes(s) ? s : ''; };
  const hostId = sanitizeSafeId(raw.hostId), sessionId = sanitizeSafeId(raw.sessionId), model = cleanText(raw.model, 120);
  const reasoningEffort = pick(raw.reasoningEffort, ALLOWED_REASONING_EFFORTS);
  const contextTier = pick(raw.contextTier, ALLOWED_CONTEXT_TIERS);
  const toolPolicy = pick(raw.toolPolicy, ['safe_readonly', 'full_with_approval']) ? 'safe_readonly' : '';
  const speedPreset = pick(raw.speedPreset, ALLOWED_SPEED_PRESETS);
  const deepModel = cleanText(raw.deepModel, 120), maxModel = cleanText(raw.maxModel, 120);
  if (!hostId && !sessionId && !model && !reasoningEffort && !contextTier && !toolPolicy && !speedPreset) return null;
  return { hostId, sessionId, model, reasoningEffort, contextTier, ...(toolPolicy ? { toolPolicy } : {}), ...(speedPreset ? { speedPreset } : {}),
    ...(deepModel ? { deepModel } : {}), ...(maxModel ? { maxModel } : {}),
    ...(raw.adaptiveModelEscalation === 'off' ? { adaptiveModelEscalation: 'off' } : {}) };
}

function sanitizeWerewolf(raw) {
  if (!isPlainObject(raw)) return null;
  const round = Number(raw.round);
  return { active: Boolean(raw.active), gameId: sanitizeSafeId(raw.gameId), phase: cleanText(raw.phase, 40), round: Number.isFinite(round) ? Math.max(0, Math.floor(round)) : 0, isHumanTurn: Boolean(raw.isHumanTurn) };
}

function sanitizeStage(raw) {
  if (!isPlainObject(raw)) return null;
  const clients = Number(raw.connectedClients);
  return { kind: cleanText(raw.kind, 40), connectedClients: Number.isFinite(clients) ? Math.max(0, Math.floor(clients)) : 0 };
}

const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FIRMWARE_VERSION_RE = /^\d+(?:\.\d+){1,4}$/;
const FIRMWARE_SHA256_RE = /^[0-9a-f]{64}$/;
const FIRMWARE_CLASS_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const FIRMWARE_BOARD_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FIRMWARE_TARGET_KEY_RE = /^[a-z][a-z0-9_-]{0,39}(?:[/:][a-z0-9][a-z0-9._-]{0,63}(?:\/(?:stable|canary))?)?$/;

function sanitizeFirmwareLeaf(entry) {
  if (!isPlainObject(entry)) return null;
  const version = cleanText(entry.version, 40), sha256 = cleanText(entry.sha256, 64).toLowerCase(), size = Number(entry.size);
  if (!FIRMWARE_VERSION_RE.test(version) || !FIRMWARE_SHA256_RE.test(sha256)) return null;
  return { version, sha256, ...(Number.isFinite(size) && size > 0 ? { size: Math.round(size) } : {}) };
}

function sanitizeCachedFirmware(raw) {
  if (!isPlainObject(raw)) return null;
  const top = sanitizeFirmwareLeaf(raw);
  const rawClass = cleanText(raw.deviceClass, 40).toLowerCase();
  const deviceClass = FIRMWARE_CLASS_RE.test(rawClass) && !FORBIDDEN_MAP_KEYS.has(rawClass) ? rawClass : '';
  const rawBoard = cleanText(raw.board, 64).toLowerCase();
  const board = FIRMWARE_BOARD_RE.test(rawBoard) && !FORBIDDEN_MAP_KEYS.has(rawBoard) ? rawBoard : '';
  let byTarget = null;
  if (isPlainObject(raw.byTarget)) {
    const cleanTargets = {};
    let count = 0;
    for (const [rawKey, val] of Object.entries(raw.byTarget)) {
      if (count >= 16) break;
      const key = cleanText(rawKey, 120).toLowerCase();
      if (!key || FORBIDDEN_MAP_KEYS.has(key) || !FIRMWARE_TARGET_KEY_RE.test(key)) continue;
      if (key.split(/[/:]/).some((seg) => FORBIDDEN_MAP_KEYS.has(seg))) continue;
      const leaf = sanitizeFirmwareLeaf(val);
      if (!leaf) continue;
      cleanTargets[key] = leaf;
      count += 1;
    }
    if (count > 0) byTarget = cleanTargets;
  }
  if (!top && !byTarget) return null;
  return {
    ...(top || {}),
    ...(top && deviceClass ? { deviceClass } : {}),
    ...(top && board ? { board } : {}),
    ...(byTarget ? { byTarget } : {}),
  };
}

const sanitizeSpeechProvider = (raw) => { const v = cleanText(raw, 40).toLowerCase(); return ALLOWED_SPEECH_PROVIDERS.includes(v) ? v : ''; };
const sanitizeRelayMode = (raw) => { const v = cleanText(raw, 20).toLowerCase(); return ALLOWED_RELAY_MODES.includes(v) ? v : ''; };
const sanitizeSpeechVoice = (raw) => sanitizeSafeId(raw);

function sanitizeVoiceCommands(raw) {
  if (!isPlainObject(raw)) return null;
  const cleanGroup = (arr) => (Array.isArray(arr) ? arr.slice(0, 12) : [])
    .filter((item) => isPlainObject(item))
    .map((item) => ({
      id: sanitizeSafeId(item.id) || cleanText(item.id, 40),
      title: cleanText(item.title, 40),
      examples: (Array.isArray(item.examples) ? item.examples.slice(0, 6) : []).map((ex) => cleanText(ex, 40)).filter(Boolean),
    }))
    .filter((item) => item.title && item.examples.length > 0);
  const layer1 = cleanGroup(raw.layer1), layer2 = cleanGroup(raw.layer2);
  return layer1.length === 0 && layer2.length === 0 ? null : { layer1, layer2 };
}

function sanitizeAuthorizedGrant(raw) {
  if (!isPlainObject(raw)) return null;
  const memberId = sanitizeSafeId(raw.memberId);
  const allowedHostId = sanitizeSafeId(raw.allowedHostId), allowedSessionId = sanitizeSafeId(raw.allowedSessionId), createdSessionId = sanitizeSafeId(raw.createdSessionId);
  if (!memberId || (!allowedHostId && !allowedSessionId && !createdSessionId)) return null;
  return { memberId, allowedHostId, allowedSessionId, createdSessionId, toolPolicy: 'safe_readonly', updatedAt: sanitizeIso(raw.updatedAt) || new Date().toISOString() };
}

function sanitizeAuthorizedGame(raw) {
  if (!isPlainObject(raw)) return null;
  const memberId = sanitizeSafeId(raw.memberId), gameId = sanitizeSafeId(raw.gameId);
  return memberId && gameId ? { memberId, gameId, updatedAt: sanitizeIso(raw.updatedAt) || new Date().toISOString() } : null;
}

function sanitizeDesiredConfig(raw) {
  if (!isPlainObject(raw)) return null;
  const computeBinding = sanitizeComputeBinding(raw.computeBinding), activeSession = sanitizeActiveSession(raw.activeSession);
  const speechProvider = sanitizeSpeechProvider(raw.speechProvider), asrProvider = sanitizeSpeechProvider(raw.asrProvider), ttsProvider = sanitizeSpeechProvider(raw.ttsProvider);
  const speechVoice = sanitizeSpeechVoice(raw.speechVoice), speechSpeed = sanitizeSpeechSpeed(raw.speechSpeed), speechPitch = sanitizeSpeechPitch(raw.speechPitch), volume = sanitizeVolume(raw.volume);
  const relayMode = sanitizeRelayMode(raw.relayMode), preferredRelayHostId = sanitizeSafeId(raw.preferredRelayHostId);
  const settings = {
    ...sanitizeVoiceprintSettings(raw),
    ...(computeBinding ? { computeBinding } : {}), ...(activeSession ? { activeSession } : {}),
    ...(speechProvider ? { speechProvider } : {}), ...(asrProvider ? { asrProvider } : {}), ...(ttsProvider ? { ttsProvider } : {}),
    ...(speechVoice ? { speechVoice } : {}), ...(speechSpeed !== null ? { speechSpeed } : {}), ...(speechPitch !== null ? { speechPitch } : {}), ...(volume !== null ? { volume } : {}),
    ...(relayMode ? { relayMode } : {}), ...(preferredRelayHostId ? { preferredRelayHostId } : {}),
  };
  return Object.keys(settings).length ? settings : null;
}

function mergeDesiredConfigFromCommand(existingRaw, action, payload, ownerTarget) {
  const cur = sanitizeDesiredConfig(existingRaw) || {};
  if (action === 'bind_compute') {
    const nextBinding = sanitizeComputeBinding(payload);
    const nextSession = payload?.sessionId ? sanitizeActiveSession({ sessionId: payload.sessionId }) : null;
    return sanitizeDesiredConfig({ ...cur, computeBinding: nextBinding, activeSession: nextSession });
  }
  if (action === 'bind_session' && payload?.sessionId) {
    const nextSession = sanitizeActiveSession({ sessionId: payload.sessionId, alias: payload.alias || '' });
    const nextBinding = cur.computeBinding ? { ...cur.computeBinding, sessionId: payload.sessionId } : null;
    return sanitizeDesiredConfig({ ...cur, ...(nextBinding ? { computeBinding: nextBinding } : {}), activeSession: nextSession });
  }
  if (action === 'set_speech_provider') {
    const nextAsr = sanitizeSpeechProvider(payload?.asrProvider) || sanitizeSpeechProvider(payload?.provider) || cur.asrProvider || '';
    const nextTts = sanitizeSpeechProvider(payload?.ttsProvider) || sanitizeSpeechProvider(payload?.provider) || cur.ttsProvider || '';
    const nextLegacy = sanitizeSpeechProvider(payload?.provider) || (nextAsr && nextAsr === nextTts ? nextAsr : (cur.speechProvider || nextTts || nextAsr || ''));
    return sanitizeDesiredConfig({
      ...cur, speechProvider: nextLegacy, asrProvider: nextAsr, ttsProvider: nextTts,
      ...(payload?.voice !== undefined ? { speechVoice: payload.voice || '' } : {}),
      ...(payload?.speed !== undefined ? { speechSpeed: payload.speed } : {}),
      ...(payload?.pitch !== undefined ? { speechPitch: payload.pitch } : {}),
    });
  }
  if (action === 'set_volume') return sanitizeDesiredConfig({ ...cur, volume: payload?.volume });
  if (action === 'manage_voiceprints') return sanitizeDesiredConfig({ ...cur, ...voiceprintCommandSettings(cur, payload, ownerTarget) });
  if (action === 'set_relay_mode') {
    const mode = ALLOWED_RELAY_MODES.includes(payload?.mode) ? payload.mode : 'lan';
    const nextPreferred = payload?.relayHostId !== undefined
      ? sanitizeSafeId(payload.relayHostId)
      : (cur.preferredRelayHostId || '');
    return sanitizeDesiredConfig({ ...cur, relayMode: mode, preferredRelayHostId: nextPreferred });
  }
  return sanitizeDesiredConfig(cur);
}

function updateDesiredConfigSession(existingRaw, { previousSessionId = '', nextSessionId = '' } = {}) {
  const cur = sanitizeDesiredConfig(existingRaw);
  const safeNext = sanitizeSafeId(nextSessionId);
  if (!cur || !safeNext) return cur;
  const safePrev = sanitizeSafeId(previousSessionId);
  const next = { ...cur };
  if (!safePrev || cur.activeSession?.sessionId === safePrev || !cur.activeSession?.sessionId) {
    next.activeSession = { sessionId: safeNext, alias: cur.activeSession?.alias || 'stackchan' };
  }
  if (cur.computeBinding && (!safePrev || cur.computeBinding.sessionId === safePrev || !cur.computeBinding.sessionId)) {
    next.computeBinding = { ...cur.computeBinding, sessionId: safeNext };
  }
  return sanitizeDesiredConfig(next);
}

function resolveRestoreConfig(existing) {
  if (!existing || typeof existing !== 'object') return null;
  const stored = sanitizeDesiredConfig(existing.desiredConfig);
  if (stored) {
    if (stored.computeBinding) {
      return { ...stored, computeBinding: { ...stored.computeBinding, toolPolicy: 'safe_readonly' } };
    }
    return stored;
  }
  // Fallback for pre-existing records without desiredConfig: only restore bindings backed by server authorizedGrant
  const grant = sanitizeAuthorizedGrant(existing.authorizedGrant);
  const fallback = {};
  if (grant) {
    const sid = grant.allowedSessionId || grant.createdSessionId || '';
    if (grant.allowedHostId || sid) {
      const prevCb = sanitizeComputeBinding(existing.computeBinding) || {};
      fallback.computeBinding = {
        ...prevCb,
        hostId: grant.allowedHostId || prevCb.hostId || '',
        sessionId: sid,
        toolPolicy: grant.toolPolicy || 'safe_readonly',
      };
    }
    if (sid) fallback.activeSession = { sessionId: sid, alias: existing.activeSession?.alias || '' };
  }
  const sp = sanitizeSpeechProvider(existing.speechProvider), ap = sanitizeSpeechProvider(existing.asrProvider), tp = sanitizeSpeechProvider(existing.ttsProvider);
  const sv = sanitizeSpeechVoice(existing.speechVoice), ss = sanitizeSpeechSpeed(existing.speechSpeed), spt = sanitizeSpeechPitch(existing.speechPitch), vol = sanitizeVolume(existing.volume);
  if (sp) fallback.speechProvider = sp; if (ap) fallback.asrProvider = ap; if (tp) fallback.ttsProvider = tp; if (sv) fallback.speechVoice = sv;
  if (ss !== null) fallback.speechSpeed = ss; if (spt !== null) fallback.speechPitch = spt; if (vol > 0) fallback.volume = vol;
  return sanitizeDesiredConfig(fallback);
}

const normalizeRegistry = (raw) => ({ devices: isPlainObject(raw?.devices) ? { ...raw.devices } : {} });

function projectDevice(record, now) {
  const lastSeenMs = Date.parse(record?.lastSeenAt || '');
  const offlineAgeMs = Number.isFinite(lastSeenMs) ? Math.max(0, now - lastSeenMs) : null;
  const online = Boolean(Number.isFinite(lastSeenMs) && offlineAgeMs <= DEVICE_ONLINE_WINDOW_MS);
  const grantPolicy = record.authorizedGrant ? 'safe_readonly' : '';
  const sanitizedCb = sanitizeComputeBinding(record.computeBinding);
  const computeBinding = sanitizedCb
    ? { ...sanitizedCb, ...(grantPolicy ? { toolPolicy: grantPolicy } : {}) }
    : null;
  const { diagnostics: baseDiag, telemetry, storedHistory } = applyDeviceE2eProjection(
    sanitizeDeviceDiagnostics(record.diagnostics), sanitizeDeviceTelemetry(record.telemetry), record.e2eHistory,
  );
  const availability = projectDeviceAvailability(record.availabilityState, { now, online, hardwareHealth: baseDiag?.hardwareHealth || null });
  const diagnostics = availability ? { ...(baseDiag || {}), availability } : baseDiag;
  if (diagnostics?.voiceprints) diagnostics.voiceprints = projectOwnerSettings(diagnostics.voiceprints, record);
  const supportedCommands = sanitizeSupportedCommands(record.supportedCommands);
  const projected = {
    deviceId: record.deviceId, hostId: record.hostId || record.deviceId,
    displayName: record.displayName || record.deviceId,
    kind: record.kind || 'stackchan',
    ...recentRoverTraces(record, now),
    role: sanitizeDeviceRole(record.role) || (isEdgeRelayDevice(record) ? 'relay' : 'device'),
    ...(Array.isArray(record.supportedKinds) && record.supportedKinds.length > 0 ? { supportedKinds: record.supportedKinds } : {}),
    ...(supportedCommands ? { supportedCommands } : {}),
    version: record.version || '',
    bundleSha: record.bundleSha || '',
    connectedHardware: Array.isArray(record.connectedHardware) ? record.connectedHardware : [],
    lastHardwareSeenAt: sanitizeIso(record.lastHardwareSeenAt),
    hardwareReachable: typeof record.hardwareReachable === 'boolean' ? record.hardwareReachable : null,
    hardwareReachableCheckedAt: sanitizeIso(record.hardwareReachableCheckedAt),
    activeSession: record.activeSession || null,
    computeBinding,
    toolPolicy: grantPolicy || computeBinding?.toolPolicy || '',
    werewolf: record.werewolf || null,
    stage: record.stage || null,
    lanUrl: sanitizeLanUrl(record.lanUrl), publicUrl: sanitizePublicUrl(record.publicUrl),
    relayMode: sanitizeRelayMode(record.desiredConfig?.relayMode) || 'lan', preferredRelayHostId: sanitizeSafeId(record.desiredConfig?.preferredRelayHostId),
    speechProvider: sanitizeSpeechProvider(record.speechProvider), asrProvider: sanitizeSpeechProvider(record.asrProvider), ttsProvider: sanitizeSpeechProvider(record.ttsProvider),
    speechVoice: sanitizeSpeechVoice(record.speechVoice), speechSpeed: sanitizeSpeechSpeed(record.speechSpeed), speechPitch: sanitizeSpeechPitch(record.speechPitch),
    volume: sanitizeVolume(record.volume),
    voiceCommands: sanitizeVoiceCommands(record.voiceCommands),
    telemetry: record.kind === 'camera' ? cameraTelemetry(record.telemetry) : telemetry,
    diagnostics,
    asrHealth: sanitizeAsrHealth(record.asrHealth),
    cachedFirmware: sanitizeCachedFirmware(record.cachedFirmware),
    updateStatus: record.updateStatus ?? null,
    lastSeenAt: record.lastSeenAt || '',
    online,
    offlineAgeMs,
  };
  if (storedHistory.length > 0) Object.defineProperty(projected, '_e2eHistory', { value: storedHistory, enumerable: false });
  if (record.camera) Object.defineProperty(projected, '_camera', { value: record.camera });
  Object.defineProperty(projected, '_commandStatus', { value: liveTraces(record, now).at(-1)?.status });
  if (typeof record.egressIp === 'string' && record.egressIp) Object.defineProperty(projected, '_egressIp', { value: record.egressIp, enumerable: false });
  return projected;
}

function evictOldestOfflineIfNeeded(devices, now) {
  const ids = Object.keys(devices);
  if (ids.length < MAX_DEVICES) return true;
  let oldestId = '';
  let oldestMs = Infinity;
  for (const id of ids) {
    const ms = Date.parse(devices[id]?.lastSeenAt || '');
    const offline = !Number.isFinite(ms) || now - ms > DEVICE_ONLINE_WINDOW_MS;
    if (offline && (Number.isFinite(ms) ? ms : -Infinity) < oldestMs) {
      oldestMs = Number.isFinite(ms) ? ms : -Infinity;
      oldestId = id;
    }
  }
  if (!oldestId) return false;
  delete devices[oldestId];
  return true;
}

const sanitizeCommandPayload = createCommandPayloadSanitizer({
  isPlainObject, cleanText, sanitizeSafeId, sanitizeDeviceId, sanitizeLanUrl, sanitizeSpeechVoice,
  ALLOWED_SPEECH_PROVIDERS, ALLOWED_RELAY_MODES, ALLOWED_REASONING_EFFORTS,
  ALLOWED_CONTEXT_TIERS, ALLOWED_TOOL_POLICIES, ALLOWED_SPEED_PRESETS,
});

async function recordDeviceHeartbeat(store, { hostId, body, egressIp = '', now = Date.now() }) {
  const safeHostId = sanitizeDeviceId(hostId);
  const candidateId = body?.deviceId !== undefined && body?.deviceId !== null && String(body.deviceId).trim() !== ''
    ? body.deviceId : hostId;
  const deviceId = sanitizeDeviceId(candidateId);
  if (!deviceId) return { ok: false, status: 400, error: 'Invalid deviceId.' };

  for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
    const current = await store.getDeviceRegistry();
    const registry = normalizeRegistry(current?.value);
    const existing = registry.devices[deviceId] || null;
    if (existing && existing.hostId && safeHostId && existing.hostId !== safeHostId) {
      return { ok: false, status: 403, error: 'Device is owned by another host.' };
    }
    if (!existing && !evictOldestOfflineIfNeeded(registry.devices, now)) {
      return { ok: false, status: 409, error: 'Device registry capacity reached.' };
    }
    const commands = (Array.isArray(existing?.pendingCommands) ? existing.pendingCommands : []).filter((c) => isCommandFresh(c, now));
    const connectedHardware = sanitizeConnectedHardware(body?.connectedHardware);
    const bodyLastHw = sanitizeHardwareSeenAt(body?.lastHardwareSeenAt, now);
    const prevLastHw = sanitizeHardwareSeenAt(existing?.lastHardwareSeenAt, now);
    const lastHardwareSeenAt = connectedHardware.length > 0
      ? new Date(now).toISOString()
      : (bodyLastHw && (!prevLastHw || Date.parse(bodyLastHw) >= Date.parse(prevLastHw)) ? bodyLastHw : prevLastHw);
    const role = sanitizeDeviceRole(body?.role) || sanitizeDeviceRole(existing?.role) || '';
    const candidateForRole = {
      deviceId,
      displayName: cleanText(body?.displayName, 80) || existing?.displayName || deviceId,
      kind: cleanText(body?.kind, 40) || existing?.kind || 'stackchan',
      role,
      lanUrl: sanitizeLanUrl(body?.lanUrl),
    };
    const isRelay = isStackChanRelayDevice(candidateForRole);
    const existingGrant = sanitizeAuthorizedGrant(existing?.authorizedGrant);
    let inheritedDesired = sanitizeDesiredConfig(existing?.desiredConfig);
    const wantsRestore = body?.needsConfigRestore === true;
    const rawSanitizedDiagnostics = sanitizeHeartbeatDiagnostics(body);
    const restoring = wantsRestore || body?.needsVoiceprintRestore === true;
    const ownerReport = !restoring || body?.localAudioSettings?.voiceprintOwner === true ? rawSanitizedDiagnostics?.voiceprints : null;
    inheritedDesired = reconcileOwnerRemoval(inheritedDesired, existing, ownerReport);
    let restoreConfig = wantsRestore ? resolveRestoreConfig({ ...existing, desiredConfig: inheritedDesired })
      : restoring ? sanitizeDesiredConfig(ownerSettings(inheritedDesired)) : null;
    if (restoreConfig) delete restoreConfig.voiceprintAutoDevIntakeHandoff;
    if (isRelay && !inheritedDesired) {
      const canonical = Object.values(registry.devices).find(
        (r) => r && r.deviceId !== deviceId && isStackChanKind(r.kind) && !isStackChanRelayDevice(r),
      );
      inheritedDesired = sanitizeDesiredConfig(relayPreferences(resolveRestoreConfig(canonical)));
      if (wantsRestore && !restoreConfig) restoreConfig = inheritedDesired;
    }
    const reportedVolume = sanitizeVolume(body?.volume);
    if (restoreConfig && isPlainObject(body?.localAudioSettings)) {
      const local = body.localAudioSettings;
      restoreConfig = sanitizeDesiredConfig({ ...restoreConfig,
        ...(local.volume === true && reportedVolume !== null ? { volume: undefined } : {}),
        ...(local.voiceprintGatePolicy === true && rawSanitizedDiagnostics?.voiceprints?.gatePolicy ? { voiceprintGatePolicy: undefined } : {}),
        ...(local.voiceprintMinScore === true && rawSanitizedDiagnostics?.voiceprints?.minScore != null ? { voiceprintMinScore: undefined } : {}) });
    }
    const previousHealth = normalizeDeviceKind(candidateForRole.kind) === 'mobile_robot' ? null : existing?.diagnostics?.hardwareHealth;
    const mergedHardwareHealth = mergeHardwareHealth(previousHealth, (isPlainObject(body?.diagnostics) && body.diagnostics.hardwareHealth !== undefined ? body.diagnostics.hardwareHealth : body?.hardwareHealth) ?? rawSanitizedDiagnostics?.hardwareHealth);
    const sanitizedDiagnostics = mergedHardwareHealth ? { ...(rawSanitizedDiagnostics || {}), hardwareHealth: mergedHardwareHealth } : rawSanitizedDiagnostics;
    const nextHardwareReachable = typeof body?.hardwareReachable === 'boolean' ? body.hardwareReachable : (connectedHardware.length > 0 ? true : null);
    const nextUpdateStatus = sanitizeUpdateStatus(body?.updateStatus);
    const { nextStartedAt, nextBundleSha, availabilityState } = updateRecordAvailability({
      existing, body, connectedHardware, hardwareReachable: nextHardwareReachable, updateStatus: nextUpdateStatus, mergedHardwareHealth, now,
    });
    const e2eHistory = mergeE2eHistory(existing?.e2eHistory, sanitizedDiagnostics?.e2eTelemetry?.recent);
    const cleanPublicUrl = sanitizePublicUrl(body?.publicUrl);
    const cleanEgressIp = cleanText(egressIp, 64) || cleanText(existing?.egressIp, 64);
    const supportedCommands = sanitizeSupportedCommands(body?.supportedCommands);
    const record = {
      deviceId,
      hostId: safeHostId || deviceId,
      displayName: candidateForRole.displayName,
      kind: candidateForRole.kind,
      ...cameraMetadata(body, candidateForRole.kind, sanitizeDeviceId),
      ...(role ? { role } : {}),
      ...(Array.isArray(body?.supportedKinds)
        ? { supportedKinds: Array.from(new Set(body.supportedKinds.map((k) => cleanText(k, 40).toLowerCase()).filter(Boolean))).slice(0, 8) }
        : (Array.isArray(existing?.supportedKinds) && existing.supportedKinds.length > 0 ? { supportedKinds: existing.supportedKinds } : {})),
      ...(supportedCommands ? { supportedCommands } : {}),
      version: cleanText(body?.version, 40),
      bundleSha: nextBundleSha,
      ...(nextStartedAt ? { startedAt: nextStartedAt } : {}),
      connectedHardware,
      lastHardwareSeenAt,
      hardwareReachable: nextHardwareReachable,
      hardwareReachableCheckedAt: sanitizeIso(body?.hardwareReachableCheckedAt),
      activeSession: restoreConfig?.activeSession ?? sanitizeActiveSession(body?.activeSession),
      computeBinding: restoreConfig?.computeBinding ?? sanitizeComputeBinding(body?.computeBinding),
      werewolf: sanitizeWerewolf(body?.werewolf),
      stage: sanitizeStage(body?.stage),
      lanUrl: candidateForRole.lanUrl,
      ...(cleanPublicUrl ? { publicUrl: cleanPublicUrl } : {}),
      ...(cleanEgressIp ? { egressIp: cleanEgressIp } : {}),
      speechProvider: restoreConfig?.speechProvider || sanitizeSpeechProvider(body?.speechProvider),
      asrProvider: restoreConfig?.asrProvider || sanitizeSpeechProvider(body?.asrProvider),
      ttsProvider: restoreConfig?.ttsProvider || sanitizeSpeechProvider(body?.ttsProvider),
      speechVoice: restoreConfig?.speechVoice ?? sanitizeSpeechVoice(body?.speechVoice),
      speechSpeed: restoreConfig?.speechSpeed !== undefined ? restoreConfig.speechSpeed : sanitizeSpeechSpeed(body?.speechSpeed),
      speechPitch: restoreConfig?.speechPitch !== undefined ? restoreConfig.speechPitch : sanitizeSpeechPitch(body?.speechPitch),
      volume: restoreConfig?.volume ?? reportedVolume,
      voiceCommands: sanitizeVoiceCommands(body?.voiceCommands),
      telemetry: candidateForRole.kind === 'camera' ? cameraTelemetry(body?.health) : sanitizeDeviceTelemetry(body?.telemetry),
      diagnostics: sanitizedDiagnostics,
      availabilityState,
      ...(e2eHistory.length > 0 ? { e2eHistory } : {}),
      asrHealth: sanitizeAsrHealth(body?.asrHealth ?? body?.diagnostics?.asrHealth),
      cachedFirmware: sanitizeCachedFirmware(body?.cachedFirmware),
      updateStatus: nextUpdateStatus,
      authorizedGrant: existingGrant,
      authorizedGame: sanitizeAuthorizedGame(existing?.authorizedGame),
      captureUploadGrant: sanitizeCaptureUploadGrant(existing?.captureUploadGrant, now),
      ...screenGrants(existing, now, null, MAX_PENDING_COMMANDS_PER_DEVICE),
      ...heartbeatCommandState(existing, body?.commandResults, commands, candidateForRole.kind, now),
      desiredConfig: inheritedDesired,
      lastSeenAt: new Date(now).toISOString(),
      pendingCommands: [],
    };
    registry.devices[deviceId] = record;
    if (await store.saveDeviceRegistry(current?.etag, registry)) {
      await emitDeviceHeartbeatAnomalies(store, { existing, record, now });
      return {
        ok: true,
        device: projectDevice(record, now),
        completedCommands: newRoverCompletions(existing, record),
        commands: commands.map(cmd => deliverCameraCommand(cmd, registry.devices, record, now - DEVICE_ONLINE_WINDOW_MS)),
        allDevices: Object.values(registry.devices).map(r => projectDevice(r, now)),
        ...(restoreConfig ? { restoreConfig } : {}),
      };
    }
  }
  return { ok: false, status: 409, error: 'Device registry updated concurrently. Please retry.' };
}

async function getDevice(store, deviceId, { now = Date.now() } = {}) {
  const safeDeviceId = sanitizeDeviceId(deviceId);
  if (!safeDeviceId) return null;
  const registry = normalizeRegistry((await store.getDeviceRegistry())?.value);
  const existing = registry.devices[safeDeviceId];
  return existing ? projectDevice(existing, now) : null;
}

async function dispatchDeviceCommand(store, {
  deviceId, expectedKind, viaHost = false, permitsRover,
  action,
  payload = {},
  requestedBy = '',
  authorizedGrant,
  authorizedGame,
  captureUploadGrant,
  accessibleRelayIds = null,
  now = Date.now(),
}) {
  const safeDeviceId = sanitizeDeviceId(deviceId);
  if (!safeDeviceId) return { ok: false, status: 400, error: 'Invalid deviceId.' };
  if (typeof action !== 'string' || !ALLOWED_DEVICE_COMMANDS.includes(action)) {
    return { ok: false, status: 400, error: 'Unsupported device command action.' };
  }
  const allowSet = accessibleRelayIds instanceof Set ? accessibleRelayIds : null;

  for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
    const current = await store.getDeviceRegistry();
    const registry = normalizeRegistry(current?.value);
    const existing = registry.devices[safeDeviceId];
    if (!existing) return { ok: false, status: 404, error: 'Device not found.' };
    const kind = normalizeDeviceKind(existing.kind);
    if (expectedKind && normalizeDeviceKind(expectedKind) !== kind) return { ok: false, status: 409, error: 'Device kind changed.' };
    const checked = sanitizeCommandPayload(action, payload, kind);
    if (!checked.ok) return { ok: false, status: 400, error: checked.error, ...(action === 'screen_push' && { code: checked.code }) };
    if (!isCommandAllowedForKind(existing.kind, action)) {
      return { ok: false, status: 400, error: `Action "${action}" is not allowed for device kind "${normalizeDeviceKind(existing.kind)}".` };
    }

    const siblingRelays = isStackChanKind(existing.kind)
      ? Object.values(registry.devices).filter((r) => r
        && r.deviceId !== safeDeviceId
        && isStackChanRelayDevice(r)
        && (!allowSet || allowSet.has(r.deviceId)))
      : [];
    const isOnline = (rec) => {
      const ms = Date.parse(rec?.lastSeenAt || '');
      return Boolean(Number.isFinite(ms) && now - ms <= DEVICE_ONLINE_WINDOW_MS);
    };
    if (viaHost && kind === 'mobile_robot' && ROVER_WRITE_ACTIONS.includes(action)) {
      if (!await permitsRover?.(registry.devices)) return { status: 403, ...ROVER_ACTIVE_TURN_REQUIRED };
      const error = checkAgentRoverCommand(action, payload, existing, isOnline(existing));
      if (error) return { ok: false, status: 400, error };
    }
    const targets = selectRelayCommandTargets({
      existing, siblingRelays, action, payload: checked.payload,
      isOnline, sanitizeDeviceId, sanitizeSafeId,
    });
    const targetIds = ((viaHost && GENERIC_DEVICE_ACTIONS.includes(action)) || OPT_IN_DEVICE_COMMANDS.includes(action))
      ? targets.filter(id => isActionAdvertised(action, registry.devices[id].supportedCommands)) : targets;
    if (!targetIds.length) return { ok: false, status: 400, error: 'Device does not advertise this action.' };
    const { ownerTarget, serverOnly, error } = action === 'manage_voiceprints'
      ? resolveOwnerCommand(checked.payload, existing) : {};
    if (error) return { ok: false, status: 400, error };
    const command = {
      commandId: `cmd_${crypto.randomBytes(8).toString('hex')}`,
      action,
      payload: ownerTarget ? { action: 'bind_owner', id: ownerTarget.id } : checked.payload,
      requestedBy: cleanText(requestedBy, 80),
      createdAt: new Date(now).toISOString(),
    };

    let anyTargetOnline = false;
    const wakeTargets = [];
    const targetSet = new Set(targetIds);
    for (const tid of targetIds) {
      const rec = registry.devices[tid];
      if (!rec) continue;
      if (isOnline(rec)) anyTargetOnline = true;
      const seedDesired = rec.desiredConfig || resolveRestoreConfig(rec);
      const desiredConfig = mergeDesiredConfigFromCommand(seedDesired, action, checked.payload, ownerTarget);
      if (serverOnly) {
        registry.devices[tid] = { ...rec, desiredConfig };
        continue;
      }
      const nextGrant = authorizedGrant !== undefined
        ? sanitizeAuthorizedGrant(authorizedGrant)
        : sanitizeAuthorizedGrant(rec.authorizedGrant);
      const nextGame = authorizedGame !== undefined
        ? sanitizeAuthorizedGame(authorizedGame)
        : sanitizeAuthorizedGame(rec.authorizedGame);
      const nextCaptureGrant = captureUploadGrant !== undefined
        ? sanitizeCaptureUploadGrant(captureUploadGrant, now)
        : sanitizeCaptureUploadGrant(rec.captureUploadGrant, now);
      registry.devices[tid] = {
        ...rec,
        authorizedGrant: nextGrant,
        authorizedGame: nextGame,
        captureUploadGrant: nextCaptureGrant,
        ...screenGrants(rec, now, command, MAX_PENDING_COMMANDS_PER_DEVICE),
        desiredConfig,
        ...enqueueCommandState(rec, scopeCameraCommand(command, registry.devices, allowSet), MAX_PENDING_COMMANDS_PER_DEVICE, now),
      };
      wakeTargets.push({ deviceId: tid, hostId: rec.hostId });
    }
    if (!serverOnly && authorizedGame !== undefined) {
      for (const peer of [existing, ...siblingRelays]) {
        if (!peer || targetSet.has(peer.deviceId) || !registry.devices[peer.deviceId]?.authorizedGame) continue;
        registry.devices[peer.deviceId] = { ...registry.devices[peer.deviceId], authorizedGame: null };
      }
    }

    if (await store.saveDeviceRegistry(current?.etag, registry)) {
      return { ok: true, command, deviceOnline: anyTargetOnline, targetDeviceIds: targetIds, wakeTargets };
    }
  }
  return { ok: false, status: 409, error: 'Device registry updated concurrently. Please retry.' };
}

async function listDevices(store, { now = Date.now() } = {}) {
  const registry = normalizeRegistry((await store.getDeviceRegistry())?.value);
  return Object.values(registry.devices)
    .map((record) => projectDevice(record, now))
    .sort((a, b) => (Number(b.online) - Number(a.online))
      || String(a.displayName || '').localeCompare(String(b.displayName || ''))
      || String(a.deviceId || '').localeCompare(String(b.deviceId || '')));
}

async function enqueueDeviceCommand(store, opts) {
  const res = await dispatchDeviceCommand(store, { ...opts, accessibleRelayIds: new Set() });
  if (!res.ok) return res;
  return { ok: true, command: res.command, deviceOnline: res.deviceOnline };
}

async function recordDeviceCreatedSession(store, { hostId, deviceId, sessionId, now = Date.now() }) {
  const safeHostId = sanitizeDeviceId(hostId);
  const safeDeviceId = sanitizeDeviceId(deviceId);
  const safeSessionId = sanitizeSafeId(sessionId);
  if (!safeHostId || !safeDeviceId || !safeSessionId) return { ok: false };

  for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
    const current = await store.getDeviceRegistry();
    const registry = normalizeRegistry(current?.value);
    const existing = registry.devices[safeDeviceId];
    const grant = sanitizeAuthorizedGrant(existing?.authorizedGrant);
    if (!existing || existing.hostId !== safeHostId || !grant || !grant.allowedHostId) {
      return { ok: false };
    }
    registry.devices[safeDeviceId] = {
      ...existing,
      authorizedGrant: {
        ...grant,
        createdSessionId: safeSessionId,
        updatedAt: new Date(now).toISOString(),
      },
      desiredConfig: updateDesiredConfigSession(existing.desiredConfig, { nextSessionId: safeSessionId }),
    };
    if (await store.saveDeviceRegistry(current?.etag, registry)) {
      return { ok: true, sessionId: safeSessionId };
    }
  }
  return { ok: false };
}

function applyRolloverToRecord(existing, grant, safePrev, safeNext, now) {
  const matchesAllowed = grant.allowedSessionId === safePrev;
  const matchesCreated = grant.createdSessionId === safePrev;
  if (!matchesAllowed && !matchesCreated) return null;
  return {
    ...existing,
    authorizedGrant: {
      ...grant,
      ...(matchesAllowed ? { allowedSessionId: safeNext } : {}),
      ...(matchesCreated ? { createdSessionId: safeNext } : {}),
      updatedAt: new Date(now).toISOString(),
    },
    desiredConfig: updateDesiredConfigSession(existing.desiredConfig, { previousSessionId: safePrev, nextSessionId: safeNext }),
  };
}

async function recordDeviceRolloverSession(store, { hostId, deviceId, previousSessionId, nextSessionId, now = Date.now() }) {
  const safeHostId = sanitizeDeviceId(hostId), safeDeviceId = sanitizeDeviceId(deviceId);
  const safePrev = sanitizeSafeId(previousSessionId), safeNext = sanitizeSafeId(nextSessionId);
  if (!safeHostId || !safeDeviceId || !safePrev || !safeNext) return { ok: false };
  for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
    const current = await store.getDeviceRegistry();
    const registry = normalizeRegistry(current?.value);
    const existing = registry.devices[safeDeviceId];
    const grant = sanitizeAuthorizedGrant(existing?.authorizedGrant);
    if (!existing || existing.hostId !== safeHostId || !grant) return { ok: false };
    const updated = applyRolloverToRecord(existing, grant, safePrev, safeNext, now);
    if (!updated) return { ok: false };
    registry.devices[safeDeviceId] = updated;
    if (await store.saveDeviceRegistry(current?.etag, registry)) return { ok: true, sessionId: safeNext };
  }
  return { ok: false };
}

async function migrateMemberDeviceRolloverGrants(store, { memberId, previousSessionId, nextSessionId, now = Date.now() }) {
  const safeMemberId = sanitizeSafeId(memberId), safePrev = sanitizeSafeId(previousSessionId), safeNext = sanitizeSafeId(nextSessionId);
  if (!safeMemberId || !safePrev || !safeNext) return { ok: false, migrated: 0 };
  for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
    const current = await store.getDeviceRegistry();
    const registry = normalizeRegistry(current?.value);
    let migrated = 0;
    for (const [id, existing] of Object.entries(registry.devices)) {
      const grant = sanitizeAuthorizedGrant(existing?.authorizedGrant);
      if (!grant || grant.memberId !== safeMemberId) continue;
      const updated = applyRolloverToRecord(existing, grant, safePrev, safeNext, now);
      if (!updated) continue;
      registry.devices[id] = updated;
      migrated += 1;
    }
    if (migrated === 0) return { ok: true, migrated: 0 };
    if (await store.saveDeviceRegistry(current?.etag, registry)) return { ok: true, migrated, sessionId: safeNext };
  }
  return { ok: false, migrated: 0 };
}

async function deleteDevice(store, deviceId) {
  const safeDeviceId = sanitizeDeviceId(deviceId);
  if (!safeDeviceId) return { ok: false, status: 400, error: 'Invalid deviceId.' };

  for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
    const current = await store.getDeviceRegistry();
    const registry = normalizeRegistry(current?.value);
    if (!registry.devices[safeDeviceId]) return { ok: false, status: 404, error: 'Device not found.' };
    delete registry.devices[safeDeviceId];
    if (await store.saveDeviceRegistry(current?.etag, registry)) {
      return { ok: true, deleted: true, deviceId: safeDeviceId };
    }
  }
  return { ok: false, status: 409, error: 'Device registry updated concurrently. Please retry.' };
}

async function getDeviceCommandResult(store, { deviceId, commandId, accessibleRelayIds = null, now = Date.now() }) {
  const safeDeviceId = sanitizeDeviceId(deviceId);
  if (!safeDeviceId) return { ok: false, status: 400, error: 'Invalid deviceId.' };
  const registry = normalizeRegistry((await store.getDeviceRegistry())?.value);
  const existing = registry.devices[safeDeviceId];
  if (!existing) return { ok: false, status: 404, error: 'Device not found.' };
  const allowSet = accessibleRelayIds instanceof Set ? accessibleRelayIds : null;
  const peers = isStackChanKind(existing.kind)
    ? Object.values(registry.devices).filter((r) => r && r.deviceId !== safeDeviceId && isStackChanRelayDevice(r) && (!allowSet || allowSet.has(r.deviceId)))
    : [];
  return findCommandResultInRecords([existing, ...peers], commandId, { now });
}

async function getDeviceAuthorizedGrant(store, deviceId) {
  const safeId = sanitizeDeviceId(deviceId);
  if (!safeId) return null;
  const current = await store.getDeviceRegistry();
  const record = normalizeRegistry(current?.value).devices[safeId];
  return sanitizeAuthorizedGrant(record?.authorizedGrant);
}

module.exports = {
  DEVICE_ONLINE_WINDOW_MS, MAX_DEVICES, MAX_PENDING_COMMANDS_PER_DEVICE,
  CORE_DEVICE_COMMANDS, DEVICE_KIND_CAPABILITIES, ALLOWED_DEVICE_COMMANDS,
  ALLOWED_SPEECH_PROVIDERS, ALLOWED_RELAY_MODES, ALLOWED_REASONING_EFFORTS,
  ALLOWED_CONTEXT_TIERS, ALLOWED_TOOL_POLICIES, ALLOWED_DEVICE_ROLES, ALLOWED_SPEED_PRESETS,
  normalizeDeviceKind, isCommandAllowedForKind,
  sanitizeDeviceId, sanitizeSafeId, sanitizeLanUrl, isLoopbackOrUnspecifiedHostname, isPrivateLanHostname, isPrivateLanUrl,
  sanitizeDeviceRole, sanitizeDeviceTelemetry, isEdgeRelayDevice, isStackChanRelayDevice, cleanRelayDisplayName, projectLogicalDevices,
  sanitizeCommandPayload,
  recordDeviceHeartbeat, getDevice, getDeviceAuthorizedGrant, getDeviceCommandResult, listDevices, enqueueDeviceCommand, dispatchDeviceCommand,
  CAPTURE_UPLOAD_GRANT_TTL_MS, sanitizeCaptureUploadGrant,
  recordDeviceCreatedSession, recordDeviceRolloverSession, migrateMemberDeviceRolloverGrants, deleteDevice,
};
