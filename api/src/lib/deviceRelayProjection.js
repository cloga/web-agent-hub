'use strict';

const { sanitizeLatencySeries, sanitizePlaybackPause, sanitizeVoiceToolTiming, sanitizeE2eRecentRecord, sanitizeE2eTelemetry, buildE2eDedupKey, mergeE2eHistory, resolveEffectiveE2eTelemetry, mergeEffectiveTelemetry } = require('./deviceE2eTelemetry');
const { sanitizeHardwareHealth, resolveLogicalHardwareHealth } = require('./deviceHealthProjection');
const { pickRelayAvailabilitySummary, resolveLogicalAvailability } = require('./deviceAvailability');
const { sanitizeVoiceprintMinScore } = require('./deviceCommandSanitizer');
const { sanitizeSpeakerDiagnostics } = require('./deviceVoiceprintDiagnostics');
const { OWNER_VOICEPRINT_ACTIONS } = require('./deviceVoiceprintOwner');
const { ALLOWED_RELAY_MODES, normalizeDeviceKind } = require('./deviceCapabilities');
const { CONNECTOR_COMMAND_ACTIONS, sanitizeConnectorDiagnostics } = require('./deviceConnectorSanitizer');
const { traceCounters } = require('./deviceTraceCounters');

const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BLOCKED_DIAG_KEYS = new Set(['token', 'secret', 'password', 'authorization', 'cookie', 'apikey']);
const ALLOWED_VOICEPRINT_POLICIES = Object.freeze(['off', 'tag', 'enrolled_only']);

const ALLOWED_DEVICE_ROLES = Object.freeze(['device', 'relay']);
const CONFIG_FANOUT_ACTIONS = new Set(['bind_compute', 'bind_session', 'set_speech_provider', 'set_volume', 'set_relay_mode']);
const LIVE_HARDWARE_ACTIONS = new Set(['speak', 'capture_photo', 'move_head', 'set_led', 'stage_show', 'stage_control', 'bind_werewolf', 'unbind_werewolf', 'get_diagnostics', ...CONNECTOR_COMMAND_ACTIONS]);

function cleanText(raw, maxLen = 120) {
  return typeof raw === 'string' ? raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, maxLen) : '';
}

function sanitizeLanUrlLocal(raw) {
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

function sanitizeIsoLocal(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function sanitizeRelayModeLocal(raw) {
  const val = cleanText(raw, 20).toLowerCase();
  return ALLOWED_RELAY_MODES.includes(val) ? val : '';
}

function sanitizeSpeechSpeed(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return Math.round(Math.max(0.5, Math.min(2.0, num)) * 100) / 100;
}

function sanitizeSpeechPitch(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return Math.max(-12, Math.min(12, Math.round(num)));
}

function sanitizeDeviceRole(raw) {
  const val = cleanText(raw, 20).toLowerCase();
  return ALLOWED_DEVICE_ROLES.includes(val) ? val : '';
}

function isPlainObjectLocal(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeBoundedNonNegInt(raw, max = 1_000_000_000) {
  const num = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.min(max, Math.floor(num));
}

function sanitizeDeviceTelemetry(raw) {
  if (!isPlainObjectLocal(raw)) return null;
  const counters = {
    turns: sanitizeBoundedNonNegInt(raw.turns),
    sttErrors: sanitizeBoundedNonNegInt(raw.sttErrors),
    ttsErrors: sanitizeBoundedNonNegInt(raw.ttsErrors),
    overlaps: sanitizeBoundedNonNegInt(raw.overlaps),
    disconnects: sanitizeBoundedNonNegInt(raw.disconnects),
    noiseFiltered: sanitizeBoundedNonNegInt(raw.noiseFiltered),
  };
  let lastTurn = null;
  if (isPlainObjectLocal(raw.lastTurn)) {
    const lt = raw.lastTurn;
    const sttMs = sanitizeBoundedNonNegInt(lt.sttMs, 3_600_000);
    const ttfaMs = sanitizeBoundedNonNegInt(lt.ttfaMs, 3_600_000);
    const totalMs = sanitizeBoundedNonNegInt(lt.totalMs, 3_600_000);
    const sttBytes = sanitizeBoundedNonNegInt(lt.sttBytes, 100_000_000);
    const denoiseMs = sanitizeBoundedNonNegInt(lt.denoiseMs, 60_000);
    const audioDurationMs = sanitizeBoundedNonNegInt(lt.audioDurationMs, 3_600_000);
    const asrConnectMs = sanitizeBoundedNonNegInt(lt.asrConnectMs, 3_600_000);
    const asrTtftMs = sanitizeBoundedNonNegInt(lt.asrTtftMs, 3_600_000);
    const asrE2fMs = sanitizeBoundedNonNegInt(lt.asrE2fMs, 3_600_000);
    const agentTtftMs = sanitizeBoundedNonNegInt(lt.agentTtftMs, 3_600_000);
    const agentTotalMs = sanitizeBoundedNonNegInt(lt.agentTotalMs, 3_600_000);
    const ttsFirstMs = sanitizeBoundedNonNegInt(lt.ttsFirstMs, 3_600_000);
    const ttsTotalMs = sanitizeBoundedNonNegInt(lt.ttsTotalMs, 3_600_000);
    const ttsUnderruns = sanitizeBoundedNonNegInt(lt.ttsUnderruns, 10_000);
    const ttsMaxGapMs = sanitizeBoundedNonNegInt(lt.ttsMaxGapMs, 3_600_000);
    const toolCalls = sanitizeBoundedNonNegInt(lt.toolCalls, 1000);
    const toolTiming = sanitizeVoiceToolTiming(lt);
    const spokenSentences = sanitizeBoundedNonNegInt(lt.spokenSentences, 1000);
    const updatedAt = sanitizeIsoLocal(lt.updatedAt);
    const asrProvider = cleanText(lt.asrProvider, 40);
    const asrModel = cleanText(lt.asrModel, 80);
    const ttsProvider = cleanText(lt.ttsProvider, 40);
    const ttsVoice = cleanText(lt.ttsVoice, 80);
    const model = cleanText(lt.model, 80);
    const speedPreset = cleanText(lt.speedPreset, 32);
    const executionMode = cleanText(lt.executionMode, 32);
    const reasoningEffort = cleanText(lt.reasoningEffort, 32);
    const vadMethod = cleanText(lt.vadMethod, 40);
    const hasOk = typeof lt.ok === 'boolean';
    if (sttMs !== null || ttfaMs !== null || totalMs !== null || sttBytes !== null || updatedAt || hasOk || asrProvider || ttsProvider
      || toolCalls !== null || Object.keys(toolTiming).length) {
      lastTurn = {
        sttMs, ttfaMs, totalMs, sttBytes, ok: Boolean(lt.ok), updatedAt,
        ...(asrProvider ? { asrProvider } : {}),
        ...(asrModel ? { asrModel } : {}),
        ...(typeof lt.asrUsedStreaming === 'boolean' ? { asrUsedStreaming: lt.asrUsedStreaming } : {}),
        ...(typeof lt.asrFallback === 'boolean' ? { asrFallback: lt.asrFallback } : {}),
        ...(asrConnectMs !== null ? { asrConnectMs } : {}),
        ...(asrTtftMs !== null ? { asrTtftMs } : {}),
        ...(asrE2fMs !== null ? { asrE2fMs } : {}),
        ...(ttsProvider ? { ttsProvider } : {}),
        ...(ttsVoice ? { ttsVoice } : {}),
        ...(model ? { model } : {}),
        ...(speedPreset ? { speedPreset } : {}),
        ...(executionMode ? { executionMode } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(vadMethod ? { vadMethod } : {}),
        ...(denoiseMs !== null ? { denoiseMs } : {}),
        ...(audioDurationMs !== null ? { audioDurationMs } : {}),
        ...(agentTtftMs !== null ? { agentTtftMs } : {}),
        ...(agentTotalMs !== null ? { agentTotalMs } : {}),
        ...(ttsFirstMs !== null ? { ttsFirstMs } : {}),
        ...(ttsTotalMs !== null ? { ttsTotalMs } : {}),
        ...(lt.ttsMuted === true ? { ttsMuted: true } : {}),
        ...(ttsUnderruns !== null ? { ttsUnderruns } : {}),
        ...(ttsMaxGapMs !== null ? { ttsMaxGapMs } : {}),
        ...sanitizePlaybackPause(lt),
        ...toolTiming,
        ...(toolCalls !== null ? { toolCalls } : {}),
        ...(typeof lt.streamed === 'boolean' ? { streamed: lt.streamed } : {}),
        ...(spokenSentences !== null ? { spokenSentences } : {}),
      };
    }
  }
  const hasCounter = Object.values(counters).some((v) => v !== null);
  if (!hasCounter && !lastTurn) return null;
  return {
    turns: counters.turns ?? 0,
    sttErrors: counters.sttErrors ?? 0,
    ttsErrors: counters.ttsErrors ?? 0,
    overlaps: counters.overlaps ?? 0,
    disconnects: counters.disconnects ?? 0,
    ...(counters.noiseFiltered !== null ? { noiseFiltered: counters.noiseFiltered } : {}),
    lastTurn,
  };
}

function sanitizeDiagnosticError(raw) {
  if (typeof raw === 'string') {
    const cleaned = cleanText(raw, 300);
    return cleaned || null;
  }
  if (!isPlainObjectLocal(raw)) return null;
  const stage = cleanText(raw.stage, 40);
  const provider = cleanText(raw.provider, 40);
  const status = sanitizeBoundedNonNegInt(raw.status, 999);
  const upstreamStatus = sanitizeBoundedNonNegInt(raw.upstreamStatus, 999);
  const code = cleanText(raw.code, 80);
  const message = cleanText(raw.message, 300);
  const userMessage = cleanText(raw.userMessage, 300);
  const hint = cleanText(raw.hint, 300);
  const at = sanitizeIsoLocal(raw.at);
  const out = {
    ...(stage ? { stage } : {}),
    ...(provider ? { provider } : {}),
    ...(status !== null ? { status } : {}),
    ...(upstreamStatus !== null ? { upstreamStatus } : {}),
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
    ...(userMessage ? { userMessage } : {}),
    ...(hint ? { hint } : {}),
    ...(at ? { at } : {}),
  };
  return Object.keys(out).length > 0 ? out : null;
}

function sanitizeScore(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return Math.round(Math.max(-1, Math.min(1, num)) * 10000) / 10000;
}

function sanitizeVoiceprintPolicy(raw) {
  const val = cleanText(raw, 32).toLowerCase();
  return ALLOWED_VOICEPRINT_POLICIES.includes(val) ? val : '';
}

function sanitizeVoiceprints(raw) {
  if (!isPlainObjectLocal(raw)) return null;
  const backend = cleanText(raw.backend, 64);
  const minScore = sanitizeVoiceprintMinScore(raw.minScore);
  const gatePolicy = sanitizeVoiceprintPolicy(raw.gatePolicy);
  const profiles = (Array.isArray(raw.profiles) ? raw.profiles.slice(0, 20) : [])
    .filter((p) => isPlainObjectLocal(p))
    .map((p) => ({
      id: cleanText(p.id, 64),
      name: cleanText(p.name, 64),
      isOwnerBound: p.isOwnerBound === true && p.id === raw.ownerProfileId,
      sampleCount: sanitizeBoundedNonNegInt(p.sampleCount ?? p.samples, 10000) ?? 0,
      updatedAt: sanitizeIsoLocal(p.updatedAt),
    }))
    .filter((p) => p.id || p.name);
  const rawCount = sanitizeBoundedNonNegInt(raw.profileCount, 10000);
  const profileCount = rawCount !== null ? rawCount : profiles.length;
  // An explicit empty list reports a local clear; absent diagnostics say nothing about the binding.
  if (!backend && minScore === null && !gatePolicy && !Array.isArray(raw.profiles) && rawCount === null) return null;
  const bound = profiles.filter((p) => p.id && p.isOwnerBound);
  const owner = bound.length === 1 && profiles.filter((p) => p.id === bound[0].id).length === 1 ? bound[0] : null;
  return {
    backend, minScore, gatePolicy, profileCount, profiles: profiles.map((p) => ({ ...p, isOwnerBound: p === owner })),
    ownerProfileId: owner?.id || '', ownerProfileName: owner?.name || '',
    voiceprintAutoReadonlyHandoff: raw.voiceprintAutoReadonlyHandoff === true,
  };
}

function sanitizeAsrCircuit(raw) {
  if (!isPlainObjectLocal(raw) || Object.keys(raw).length === 0) return null;
  let cooldownUntil = null;
  if (typeof raw.cooldownUntil === 'number' && Number.isFinite(raw.cooldownUntil) && raw.cooldownUntil >= 0) {
    cooldownUntil = Math.floor(raw.cooldownUntil);
  } else if (typeof raw.cooldownUntil === 'string') {
    const iso = sanitizeIsoLocal(raw.cooldownUntil);
    if (iso) cooldownUntil = iso;
  }
  const out = {
    state: cleanText(raw.state, 32),
    consecutiveFailures: sanitizeBoundedNonNegInt(raw.consecutiveFailures, 100_000) ?? 0,
    cooldownUntil,
    activeProvider: cleanText(raw.activeProvider, 40),
    fallbackActive: Boolean(raw.fallbackActive),
  };
  if (isPlainObjectLocal(raw.providers)) {
    const providers = {};
    for (const key of ['azure', 'volcengine']) {
      const p = raw.providers[key];
      if (!isPlainObjectLocal(p)) continue;
      let trippedUntil = null;
      if (typeof p.trippedUntil === 'number' && Number.isFinite(p.trippedUntil) && p.trippedUntil >= 0) {
        trippedUntil = Math.floor(p.trippedUntil);
      } else if (typeof p.trippedUntil === 'string') {
        trippedUntil = sanitizeIsoLocal(p.trippedUntil) || null;
      }
      providers[key] = {
        consecutiveFailures: sanitizeBoundedNonNegInt(p.consecutiveFailures, 100_000) ?? 0,
        tripped: Boolean(p.tripped),
        trippedUntil,
        remainingCooldownMs: sanitizeBoundedNonNegInt(p.remainingCooldownMs, 86_400_000) ?? 0,
        ...(p.lastFailureAt ? { lastFailureAt: sanitizeIsoLocal(p.lastFailureAt) || '' } : {}),
        ...(p.lastError ? { lastError: cleanText(p.lastError, 120) } : {}),
      };
    }
    if (Object.keys(providers).length > 0) out.providers = providers;
  }
  let extraCount = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (extraCount >= 12) break;
    if (k in out || FORBIDDEN_MAP_KEYS.has(k) || BLOCKED_DIAG_KEYS.has(k.toLowerCase())) continue;
    const safeKey = cleanText(k, 40);
    if (!safeKey || FORBIDDEN_MAP_KEYS.has(safeKey)) continue;
    if (typeof v === 'string') { out[safeKey] = cleanText(v, 120); extraCount += 1; }
    else if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) { out[safeKey] = v; extraCount += 1; }
  }
  return out;
}

function sanitizeRecentFiltered(raw) {
  if (!Array.isArray(raw)) return null;
  const items = [];
  for (const entry of raw) {
    if (items.length >= 15) break;
    if (!isPlainObjectLocal(entry)) continue;
    const item = {
      at: sanitizeIsoLocal(entry.at),
      kind: cleanText(entry.kind, 40),
      speakerName: cleanText(entry.speakerName, 64),
      score: sanitizeScore(entry.score),
      minScore: sanitizeScore(entry.minScore),
      reason: cleanText(entry.reason, 120),
      transcriptPreview: cleanText(entry.transcriptPreview, 160),
    };
    if (item.at || item.kind || item.speakerName || item.reason || item.transcriptPreview) items.push(item);
  }
  return items.length > 0 ? items : null;
}

function sanitizeDeviceDiagnostics(raw) {
  if (!isPlainObjectLocal(raw)) return null;
  let audioFrontend = null;
  if (isPlainObjectLocal(raw.audioFrontend)) {
    const af = raw.audioFrontend;
    audioFrontend = {
      highpassHz: sanitizeBoundedNonNegInt(af.highpassHz, 2000) ?? 0,
      denoiseAvailable: Boolean(af.denoiseAvailable),
      denoiseBackend: cleanText(af.denoiseBackend, 40),
      vadAvailable: Boolean(af.vadAvailable),
      vadBackend: cleanText(af.vadBackend, 40),
    };
  }
  let lastDiagnostics = null;
  if (isPlainObjectLocal(raw.lastDiagnostics)) {
    const ld = raw.lastDiagnostics;
    const lastSttError = sanitizeDiagnosticError(ld.lastSttError);
    const lastTtsError = sanitizeDiagnosticError(ld.lastTtsError);
    const lastTurnError = sanitizeDiagnosticError(ld.lastTurnError);
    lastDiagnostics = {
      lastSttAt: sanitizeIsoLocal(ld.lastSttAt),
      lastVadReason: cleanText(ld.lastVadReason, 40),
      lastVadMethod: cleanText(ld.lastVadMethod, 40),
      lastDenoiseMs: sanitizeBoundedNonNegInt(ld.lastDenoiseMs, 60_000),
      lastError: cleanText(ld.lastError, 200),
      ...(lastSttError !== null ? { lastSttError } : {}),
      ...(lastTtsError !== null ? { lastTtsError } : {}),
      ...(lastTurnError !== null ? { lastTurnError } : {}),
      ...(ld.lastTtsMuted === true ? { lastTtsMuted: true } : {}),
      ...sanitizeSpeakerDiagnostics(ld, { isPlainObject: isPlainObjectLocal, cleanText, sanitizeIso: sanitizeIsoLocal, sanitizePolicy: sanitizeVoiceprintPolicy }),
    };
  }
  let asrTelemetry = null;
  if (isPlainObjectLocal(raw.asrTelemetry)) {
    const at = raw.asrTelemetry;
    const byProvider = {};
    if (isPlainObjectLocal(at.byProvider)) {
      for (const [k, v] of Object.entries(at.byProvider).slice(0, 8)) {
        if (!isPlainObjectLocal(v)) continue;
        const safeKey = cleanText(k, 80);
        if (!safeKey || FORBIDDEN_MAP_KEYS.has(safeKey)) continue;
        byProvider[safeKey] = {
          provider: cleanText(v.provider, 40),
          model: cleanText(v.model, 80),
          total: sanitizeBoundedNonNegInt(v.total) ?? 0,
          ok: sanitizeBoundedNonNegInt(v.ok) ?? 0,
          failed: sanitizeBoundedNonNegInt(v.failed) ?? 0,
          fallbacks: sanitizeBoundedNonNegInt(v.fallbacks) ?? 0,
          emptyCount: sanitizeBoundedNonNegInt(v.emptyCount) ?? 0,
          ttftMs: sanitizeLatencySeries(v.ttftMs),
          e2fMs: sanitizeLatencySeries(v.e2fMs),
          totalMs: sanitizeLatencySeries(v.totalMs),
        };
      }
    }
    asrTelemetry = {
      total: sanitizeBoundedNonNegInt(at.total) ?? 0,
      ok: sanitizeBoundedNonNegInt(at.ok) ?? 0,
      failed: sanitizeBoundedNonNegInt(at.failed) ?? 0,
      fallbacks: sanitizeBoundedNonNegInt(at.fallbacks) ?? 0,
      emptyCount: sanitizeBoundedNonNegInt(at.emptyCount) ?? 0,
      byProvider,
    };
  }
  const e2eTelemetry = sanitizeE2eTelemetry(raw.e2eTelemetry), voiceprints = sanitizeVoiceprints(raw.voiceprints);
  const asrCircuit = sanitizeAsrCircuit(raw.asrCircuit), recentFiltered = sanitizeRecentFiltered(raw.recentFiltered);
  const hardwareHealth = sanitizeHardwareHealth(raw.hardwareHealth);
  const connectorDiag = { ...sanitizeConnectorDiagnostics(raw), ...traceCounters(raw) };
  if (!audioFrontend && !lastDiagnostics && !asrTelemetry && !e2eTelemetry && !voiceprints && !asrCircuit && !recentFiltered && !hardwareHealth && Object.keys(connectorDiag).length === 0) return null;
  return {
    ...(audioFrontend ? { audioFrontend } : {}), ...(lastDiagnostics ? { lastDiagnostics } : {}),
    ...(asrTelemetry ? { asrTelemetry } : {}), ...(e2eTelemetry ? { e2eTelemetry } : {}),
    ...(voiceprints ? { voiceprints } : {}), ...(asrCircuit ? { asrCircuit } : {}),
    ...(recentFiltered ? { recentFiltered } : {}), ...(hardwareHealth ? { hardwareHealth } : {}),
    ...connectorDiag,
  };
}

function sanitizeHeartbeatDiagnostics(body) {
  if (!isPlainObjectLocal(body)) return null;
  const base = isPlainObjectLocal(body.diagnostics) ? { ...body.diagnostics } : {};
  for (const key of ['audioFrontend', 'voiceprints', 'asrCircuit', 'recentFiltered', 'hardwareHealth']) {
    if (base[key] === undefined && body[key] !== undefined) base[key] = body[key];
  }
  return sanitizeDeviceDiagnostics(base);
}

function isLoopbackOrUnspecifiedHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h === '::' || h === '0:0:0:0:0:0:0:0' || h === '0:0:0:0:0:0:0:1') return true;
  if (h.startsWith('127.') || h === '0.0.0.0') return true;
  if (h.startsWith('::ffff:127.') || h.startsWith('::ffff:7f') || h === '::ffff:0.0.0.0' || h === '::ffff:0:0') return true;
  return false;
}

function isPrivateLanHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (isLoopbackOrUnspecifiedHostname(h)) return false;
  if (h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.home.arpa')) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function isPrivateLanUrl(rawUrl) {
  const clean = sanitizeLanUrlLocal(rawUrl);
  if (!clean) return false;
  try {
    const u = new URL(clean);
    return isPrivateLanHostname(u.hostname);
  } catch {
    return false;
  }
}

const isStackChanKind = (kind) => normalizeDeviceKind(kind) === 'stackchan';

function isEdgeRelayDevice(record) {
  if (!record || typeof record !== 'object') return false;
  const explicit = sanitizeDeviceRole(record.role);
  if (explicit === 'relay') return true;
  if (explicit === 'device') return false;
  if (!isPrivateLanUrl(record.lanUrl)) return false;
  const id = String(record.deviceId || '').trim().toLowerCase();
  const kind = normalizeDeviceKind(record.kind);
  return id.startsWith(`${kind}-`) || id.startsWith('stackchan-') || /\bLAN\)\s*$/i.test(String(record.displayName || '').trim());
}

const isStackChanRelayDevice = (record) => Boolean(record && isStackChanKind(record.kind) && isEdgeRelayDevice(record));

function cleanRelayDisplayName(record) {
  const hostId = String(record?.hostId || '').trim();
  const rawName = String(record?.displayName || '').trim();
  const lanMatch = rawName.match(/\(([^()]+?)\s+LAN\)\s*$/i);
  if (lanMatch?.[1]) return lanMatch[1].trim();
  if (hostId && !hostId.toLowerCase().startsWith('stackchan-')) return hostId;
  const strippedId = String(record?.deviceId || '').trim().replace(/^stackchan-/i, '');
  return strippedId || hostId || rawName || 'LAN';
}

function sanitizePublicUrlLocal(raw) {
  const clean = sanitizeLanUrlLocal(raw);
  if (!clean) return '';
  try {
    const u = new URL(clean);
    return u.protocol === 'https:' && !isLoopbackOrUnspecifiedHostname(u.hostname) && !isPrivateLanHostname(u.hostname) ? clean : '';
  } catch { return ''; }
}

function toRelaySummary(record) {
  const rawLanUrl = sanitizeLanUrlLocal(record.lanUrl);
  const lanUrl = isPrivateLanUrl(rawLanUrl) ? rawLanUrl : '';
  const publicUrl = sanitizePublicUrlLocal(record.publicUrl) || sanitizePublicUrlLocal(rawLanUrl);
  return {
    relayId: record.deviceId,
    hostId: record.hostId || record.deviceId,
    displayName: cleanRelayDisplayName(record),
    lanUrl,
    publicUrl,
    online: Boolean(record.online),
    hardwareCount: Array.isArray(record.connectedHardware) ? record.connectedHardware.length : 0,
    version: record.version || '',
    lastSeenAt: record.lastSeenAt || '',
    ...pickRelayAvailabilitySummary(record),
  };
}

function mergeConnectedHardware(records) {
  const byId = new Map();
  for (const rec of records) {
    if (!rec?.online || !Array.isArray(rec.connectedHardware)) continue;
    for (const hw of rec.connectedHardware) {
      if (!hw?.id) continue;
      const prev = byId.get(hw.id);
      const prevMs = Date.parse(prev?.lastSeenAt || '') || 0;
      const curMs = Date.parse(hw.lastSeenAt || '') || 0;
      if (!prev || curMs >= prevMs) byId.set(hw.id, hw);
    }
  }
  return [...byId.values()].slice(0, 8);
}

function pickLatestIso(values) {
  let bestIso = '';
  let bestMs = -Infinity;
  for (const raw of values) {
    const iso = sanitizeIsoLocal(raw);
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestIso = iso;
    }
  }
  return bestIso;
}

function pickActiveRelay(relays, { relayMode = 'lan', preferredRelayHostId = '', boundHostId = '' } = {}) {
  const online = relays.filter((r) => r.online);
  if (online.length === 0) return null;
  const withHw = online
    .filter((r) => r.hardwareCount > 0)
    .sort((a, b) => (Date.parse(b.lastSeenAt || '') || 0) - (Date.parse(a.lastSeenAt || '') || 0));
  if (withHw.length > 0) return withHw[0];
  if (relayMode === 'cloud') return null;
  if (preferredRelayHostId) {
    const pref = online.find((r) => r.hostId === preferredRelayHostId || r.relayId === preferredRelayHostId);
    if (pref) return pref;
  }
  if (boundHostId) {
    const bound = online.find((r) => r.hostId === boundHostId || r.relayId === boundHostId);
    if (bound) return bound;
  }
  return online[0];
}

function projectLogicalDevices(rawDevices) {
  const list = Array.isArray(rawDevices) ? rawDevices : [];
  const otherDevices = [];
  const physicalStackchans = [];
  const relayRecords = [];

  for (const d of list) {
    if (!isStackChanKind(d?.kind)) {
      otherDevices.push(d);
    } else if (isStackChanRelayDevice(d)) {
      relayRecords.push(d);
    } else {
      physicalStackchans.push(d);
    }
  }

  const relays = relayRecords
    .map(toRelaySummary)
    .sort((a, b) => (Number(b.online) - Number(a.online))
      || (b.hardwareCount - a.hardwareCount)
      || String(a.displayName || '').localeCompare(String(b.displayName || ''))
      || String(a.relayId || '').localeCompare(String(b.relayId || '')));

  if (relayRecords.length === 0) {
    return { devices: list, relays: [] };
  }

  const attachRelays = (primary, { forceCanonicalName = false } = {}) => {
    const allSources = [primary, ...relayRecords];
    const relayMode = sanitizeRelayModeLocal(primary.relayMode) || 'lan';
    const preferredRelayHostId = String(primary.preferredRelayHostId || '').trim();
    const activeRelay = pickActiveRelay(relays, {
      relayMode,
      preferredRelayHostId,
      boundHostId: primary.computeBinding?.hostId || '',
    });
    const activeRelayRecord = activeRelay ? relayRecords.find((r) => r.deviceId === activeRelay.relayId) || null : null;
    const hwRelayRecord = (activeRelayRecord?.online && Array.isArray(activeRelayRecord.connectedHardware) && activeRelayRecord.connectedHardware.length > 0)
      ? activeRelayRecord
      : (relayRecords.find((r) => r.online && Array.isArray(r.connectedHardware) && r.connectedHardware.length > 0) || null);
    const firstOnlineRelay = relays.find((r) => r.online) || null;
    const mergedHardware = mergeConnectedHardware(allSources);
    const lastHardwareSeenAt = pickLatestIso(allSources.map((r) => r.lastHardwareSeenAt));
    const anyOnline = Boolean(primary.online || relays.some((r) => r.online));
    const bestOfflineAge = anyOnline
      ? 0
      : Math.min(...allSources.map((r) => (typeof r.offlineAgeMs === 'number' ? r.offlineAgeMs : Infinity)));

    // Prefer live relay state over primary when a relay holds live hardware, when primary is offline,
    // or in LAN mode with an online active LAN relay (unless primary itself holds live hardware).
    const primaryHasLiveHw = Boolean(primary.online && Array.isArray(primary.connectedHardware) && primary.connectedHardware.length > 0);
    const fallbackOnlineRelay = !primary.online
      ? (relayRecords.find((r) => r.online && preferredRelayHostId && (r.hostId === preferredRelayHostId || r.deviceId === preferredRelayHostId))
        || relayRecords.find((r) => r.online && primary.computeBinding?.hostId && (r.hostId === primary.computeBinding.hostId || r.deviceId === primary.computeBinding.hostId))
        || relayRecords.find((r) => r.online)
        || null)
      : null;
    const liveRelay = primaryHasLiveHw
      ? null
      : (hwRelayRecord
        || (activeRelayRecord?.online && (!primary.online || relayMode === 'lan' || relayMode === 'auto') ? activeRelayRecord : null)
        || fallbackOnlineRelay);
    const stateHead = liveRelay || primary;
    const stateTail = liveRelay ? primary : activeRelayRecord;
    const pickVal = (field, empty = '') => (stateHead?.[field] || stateTail?.[field] || empty);
    const pickObj = (field) => (stateHead?.[field] || stateTail?.[field] || null);
    const pickNum = (field) => (stateHead?.[field] !== null && stateHead?.[field] !== undefined
      ? stateHead[field]
      : (stateTail?.[field] ?? null));

    const onlineMembers = [primary, ...relayRecords].filter((r) => r?.online);
    const hardwareReachable = mergedHardware.length > 0 ? true
      : (onlineMembers.some((r) => r.hardwareReachable === true) ? true
        : (onlineMembers.some((r) => r.hardwareReachable === false) ? false : null));
    const hardwareReachableCheckedAt = onlineMembers.map((r) => r.hardwareReachableCheckedAt).filter(Boolean).sort().at(-1) || '';

    const baseDiagnostics = pickObj('diagnostics');
    const baseTelemetry = pickObj('telemetry');
    const baseE2eSource = stateHead?.diagnostics?.e2eTelemetry ? stateHead : stateTail;
    const baseOwnHistory = mergeE2eHistory(baseE2eSource?._e2eHistory, baseE2eSource?.diagnostics?.e2eTelemetry?.recent);
    const baseOwnKeys = new Set(baseOwnHistory.map(buildE2eDedupKey));
    let mergedE2eHistory = [];
    for (const src of allSources) {
      if (Array.isArray(src?._e2eHistory) && src._e2eHistory.length > 0) {
        mergedE2eHistory = mergeE2eHistory(mergedE2eHistory, src._e2eHistory);
      }
      if (Array.isArray(src?.diagnostics?.e2eTelemetry?.recent) && src.diagnostics.e2eTelemetry.recent.length > 0) {
        mergedE2eHistory = mergeE2eHistory(mergedE2eHistory, src.diagnostics.e2eTelemetry.recent);
      }
    }
    const hasExternalRecords = mergedE2eHistory.some((r) => !baseOwnKeys.has(buildE2eDedupKey(r)));
    const effectiveE2e = resolveEffectiveE2eTelemetry(
      baseDiagnostics?.e2eTelemetry || null,
      mergedE2eHistory,
      { hasExternalRecords },
    );
    const logicalHw = resolveLogicalHardwareHealth(baseDiagnostics, allSources);
    const logicalAvail = resolveLogicalAvailability(baseDiagnostics, stateHead, allSources, { hardwareHealth: logicalHw, online: anyOnline });
    const logicalSmartHome = baseDiagnostics?.smartHome || allSources.find((r) => r?.online && r?.diagnostics?.smartHome?.enabled)?.diagnostics?.smartHome || allSources.find((r) => r?.diagnostics?.smartHome)?.diagnostics?.smartHome || null;
    const logicalNetease = baseDiagnostics?.netease || allSources.find((r) => r?.online && r?.diagnostics?.netease?.enabled)?.diagnostics?.netease || allSources.find((r) => r?.diagnostics?.netease)?.diagnostics?.netease || null;
    const effectiveDiagnostics = (effectiveE2e || logicalHw || logicalAvail || logicalSmartHome || logicalNetease)
      ? { ...(baseDiagnostics || {}), ...(effectiveE2e ? { e2eTelemetry: effectiveE2e } : {}), ...(logicalHw ? { hardwareHealth: logicalHw } : {}), ...(logicalAvail ? { availability: logicalAvail } : {}), ...(logicalSmartHome ? { smartHome: logicalSmartHome } : {}), ...(logicalNetease ? { netease: logicalNetease } : {}) }
      : baseDiagnostics;
    const effectiveTelemetry = mergeEffectiveTelemetry(baseTelemetry, effectiveE2e);

    return {
      ...primary,
      role: 'device',
      displayName: forceCanonicalName ? 'StackChan' : (primary.displayName || 'StackChan'),
      online: anyOnline,
      offlineAgeMs: Number.isFinite(bestOfflineAge) ? bestOfflineAge : primary.offlineAgeMs,
      connectedHardware: mergedHardware,
      lastHardwareSeenAt,
      hardwareReachable,
      hardwareReachableCheckedAt,
      lanUrl: activeRelay?.lanUrl || firstOnlineRelay?.lanUrl || primary.lanUrl || '',
      publicUrl: activeRelay?.publicUrl || relays.find((r) => r.online && r.publicUrl)?.publicUrl || sanitizePublicUrlLocal(primary.publicUrl) || '',
      version: pickVal('version', '') || firstOnlineRelay?.version || '',
      bundleSha: pickVal('bundleSha', ''),
      computeBinding: pickObj('computeBinding'),
      activeSession: pickObj('activeSession'),
      speechProvider: pickVal('speechProvider', ''),
      asrProvider: pickVal('asrProvider', ''),
      ttsProvider: pickVal('ttsProvider', ''),
      speechVoice: pickVal('speechVoice', ''),
      speechSpeed: pickNum('speechSpeed'),
      speechPitch: pickNum('speechPitch'),
      volume: pickNum('volume'),
      stage: pickObj('stage'),
      werewolf: pickObj('werewolf'),
      voiceCommands: pickObj('voiceCommands'),
      telemetry: effectiveTelemetry,
      diagnostics: effectiveDiagnostics,
      asrHealth: pickObj('asrHealth'),
      updateStatus: pickObj('updateStatus'),
      cachedFirmware: pickObj('cachedFirmware') || firstOnlineRelay?.cachedFirmware || null,
      relayMode,
      preferredRelayHostId,
      activeRelay,
      relays,
    };
  };

  let projectedStackchans;
  if (physicalStackchans.length > 0) {
    const primaryIdx = Math.max(0, physicalStackchans.findIndex((d) => d.deviceId === 'stackchan'));
    projectedStackchans = physicalStackchans.map((d, idx) => (idx === primaryIdx ? attachRelays(d) : { ...d, relays: [], activeRelay: null }));
  } else {
    const preferredHost = String(
      relayRecords.find((r) => r.online && r.preferredRelayHostId)?.preferredRelayHostId
      || relayRecords.find((r) => r.preferredRelayHostId)?.preferredRelayHostId
      || '',
    ).trim();
    const isPreferred = (r) => Boolean(preferredHost && (r.hostId === preferredHost || r.deviceId === preferredHost));
    const sortedRelays = [...relayRecords].sort((a, b) => {
      const aHw = a.online && Array.isArray(a.connectedHardware) && a.connectedHardware.length > 0 ? 1 : 0;
      const bHw = b.online && Array.isArray(b.connectedHardware) && b.connectedHardware.length > 0 ? 1 : 0;
      if (bHw !== aHw) return bHw - aHw;
      const aPrefOnline = a.online && isPreferred(a) ? 1 : 0;
      const bPrefOnline = b.online && isPreferred(b) ? 1 : 0;
      if (bPrefOnline !== aPrefOnline) return bPrefOnline - aPrefOnline;
      const aBound = a.computeBinding?.hostId || a.activeSession?.sessionId ? 1 : 0;
      const bBound = b.computeBinding?.hostId || b.activeSession?.sessionId ? 1 : 0;
      if (bBound !== aBound) return bBound - aBound;
      if (Number(b.online) !== Number(a.online)) return Number(b.online) - Number(a.online);
      return (Date.parse(b.lastSeenAt || '') || 0) - (Date.parse(a.lastSeenAt || '') || 0);
    });
    projectedStackchans = [attachRelays(sortedRelays[0], { forceCanonicalName: true })];
  }

  const devices = [...otherDevices, ...projectedStackchans].sort((a, b) => (Number(b.online) - Number(a.online))
    || String(a.displayName || '').localeCompare(String(b.displayName || ''))
    || String(a.deviceId || '').localeCompare(String(b.deviceId || '')));

  return { devices, relays };
}

function selectRelayCommandTargets({
  existing,
  siblingRelays,
  action,
  payload,
  isOnline,
  sanitizeDeviceId,
  sanitizeSafeId,
}) {
  const safeDeviceId = existing.deviceId;
  if (action === 'manage_voiceprints' && OWNER_VOICEPRINT_ACTIONS.includes(payload?.action)) return [safeDeviceId];
  if (!Array.isArray(siblingRelays) || siblingRelays.length === 0) return [safeDeviceId];

  if (CONFIG_FANOUT_ACTIONS.has(action) || (action === 'manage_voiceprints' && payload?.action !== 'list')) {
    return [safeDeviceId, ...siblingRelays.map((r) => r.deviceId)];
  }
  if (action === 'trigger_update') {
    const reqRelay = sanitizeDeviceId(payload?.relayId || '');
    if (reqRelay && (reqRelay === safeDeviceId || siblingRelays.some((r) => r.deviceId === reqRelay))) return [reqRelay];
    return [safeDeviceId, ...siblingRelays.filter(isOnline).map((r) => r.deviceId)];
  }
  if (LIVE_HARDWARE_ACTIONS.has(action) || action === 'manage_voiceprints') {
    const reqRelay = (action === 'get_diagnostics' || action === 'manage_voiceprints' || CONNECTOR_COMMAND_ACTIONS.has(action)) ? sanitizeDeviceId(payload?.relayId || '') : '';
    if (reqRelay && (reqRelay === safeDeviceId || siblingRelays.some((r) => r.deviceId === reqRelay))) return [reqRelay];
    // Listing and dispatch can enumerate relays in different orders.
    const newestFirst = (a, b) => (Date.parse(b.lastSeenAt || '') || 0) - (Date.parse(a.lastSeenAt || '') || 0)
      || (CONNECTOR_COMMAND_ACTIONS.has(action) ? Number(b === existing) - Number(a === existing) || a.deviceId.localeCompare(b.deviceId) : 0);
    const candidates = [existing, ...siblingRelays].filter(isOnline);
    const withHw = candidates
      .filter((r) => Array.isArray(r.connectedHardware) && r.connectedHardware.length > 0)
      .sort(newestFirst);
    if (withHw.length > 0) return [withHw[0].deviceId];

    const relayMode = sanitizeRelayModeLocal(existing.desiredConfig?.relayMode) || 'lan';
    const prefHost = sanitizeSafeId(existing.desiredConfig?.preferredRelayHostId);
    const existingIsRelay = isStackChanRelayDevice(existing);
    const existingOnline = isOnline(existing);
    const onlineRelays = [existing, ...siblingRelays]
      .filter((r) => isOnline(r) && isStackChanRelayDevice(r))
      .sort(newestFirst);
    const prefRelay = prefHost
      ? onlineRelays.find((r) => r.hostId === prefHost || r.deviceId === prefHost)
      : null;
    if (prefRelay && (existingIsRelay || (relayMode === 'cloud' && Boolean(sanitizePublicUrlLocal(prefRelay.publicUrl))))) return [prefRelay.deviceId];
    if (existingIsRelay && relayMode === 'cloud') {
      const pubRelay = onlineRelays.find((r) => Boolean(sanitizePublicUrlLocal(r.publicUrl)));
      if (pubRelay) return [pubRelay.deviceId];
    }
    if ((!existingOnline || relayMode === 'lan' || relayMode === 'auto') && onlineRelays.length > 0) {
      if (prefRelay) return [prefRelay.deviceId];
      if (existingOnline && existingIsRelay) return [safeDeviceId];
      return [onlineRelays[0].deviceId];
    }
  }
  return [safeDeviceId];
}

module.exports = {
  ALLOWED_DEVICE_ROLES,
  CONFIG_FANOUT_ACTIONS,
  LIVE_HARDWARE_ACTIONS,
  sanitizeSpeechSpeed,
  sanitizeSpeechPitch,
  sanitizeDeviceRole,
  sanitizePublicUrl: sanitizePublicUrlLocal,
  sanitizeDeviceTelemetry,
  sanitizeDiagnosticError,
  sanitizeDeviceDiagnostics,
  sanitizeHeartbeatDiagnostics,
  sanitizeE2eTelemetry,
  sanitizeE2eRecentRecord,
  isLoopbackOrUnspecifiedHostname,
  isPrivateLanHostname,
  isPrivateLanUrl,
  isStackChanKind,
  isEdgeRelayDevice,
  isStackChanRelayDevice,
  cleanRelayDisplayName,
  toRelaySummary,
  projectLogicalDevices,
  selectRelayCommandTargets,
};
