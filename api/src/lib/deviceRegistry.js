'use strict';

const crypto = require('node:crypto');

const DEVICE_ONLINE_WINDOW_MS = 45_000;
const MAX_DEVICES = 32;
const MAX_PENDING_COMMANDS_PER_DEVICE = 20;
const COMMAND_TTL_MS = 5 * 60 * 1000;
const CAS_MAX_RETRIES = 4;
const ALLOWED_DEVICE_COMMANDS = Object.freeze([
  'bind_session', 'bind_compute', 'bind_werewolf', 'unbind_werewolf', 'speak',
  'capture_photo', 'stage_show', 'stage_control', 'trigger_update', 'set_speech_provider', 'set_volume',
  'set_relay_mode', 'move_head', 'set_led',
]);
const ALLOWED_SPEECH_PROVIDERS = Object.freeze(['auto', 'azure', 'volcengine']);
const ALLOWED_RELAY_MODES = Object.freeze(['lan', 'cloud']);
const ALLOWED_DEVICE_ROLES = Object.freeze(['device', 'relay']);
const CONFIG_FANOUT_ACTIONS = new Set(['bind_compute', 'bind_session', 'set_speech_provider', 'set_volume', 'set_relay_mode']);
const LIVE_HARDWARE_ACTIONS = new Set(['speak', 'capture_photo', 'move_head', 'set_led', 'stage_show', 'stage_control', 'bind_werewolf', 'unbind_werewolf']);
const ALLOWED_REASONING_EFFORTS = Object.freeze(['', 'low', 'medium', 'high', 'xhigh', 'max']);
const ALLOWED_CONTEXT_TIERS = Object.freeze(['', 'default', 'long_context']);
const ALLOWED_TOOL_POLICIES = Object.freeze(['', 'safe_readonly', 'full_with_approval']);

const DEVICE_ID_RE = /^[a-zA-Z0-9_.:-]{1,80}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9_.:-]{1,120}$/;
const BLOCKED_PAYLOAD_KEYS = new Set(['token', 'secret', 'password', 'authorization', 'cookie', 'apikey']);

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
  const clean = sanitizeLanUrl(rawUrl);
  if (!clean) return false;
  try {
    const u = new URL(clean);
    return isPrivateLanHostname(u.hostname);
  } catch {
    return false;
  }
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
  const hostId = sanitizeSafeId(raw.hostId);
  const sessionId = sanitizeSafeId(raw.sessionId);
  const model = cleanText(raw.model, 120);
  const rawEffort = cleanText(raw.reasoningEffort, 32).toLowerCase();
  const reasoningEffort = ALLOWED_REASONING_EFFORTS.includes(rawEffort) ? rawEffort : '';
  const rawTier = cleanText(raw.contextTier, 32).toLowerCase();
  const contextTier = ALLOWED_CONTEXT_TIERS.includes(rawTier) ? rawTier : '';
  const rawPolicy = cleanText(raw.toolPolicy, 32).toLowerCase();
  const toolPolicy = ALLOWED_TOOL_POLICIES.includes(rawPolicy) ? rawPolicy : '';
  if (!hostId && !sessionId && !model && !reasoningEffort && !contextTier && !toolPolicy) return null;
  return { hostId, sessionId, model, reasoningEffort, contextTier, ...(toolPolicy ? { toolPolicy } : {}) };
}

function sanitizeWerewolf(raw) {
  if (!isPlainObject(raw)) return null;
  const round = Number(raw.round);
  return {
    active: Boolean(raw.active),
    gameId: sanitizeSafeId(raw.gameId),
    phase: cleanText(raw.phase, 40),
    round: Number.isFinite(round) ? Math.max(0, Math.floor(round)) : 0,
    isHumanTurn: Boolean(raw.isHumanTurn),
  };
}

function sanitizeStage(raw) {
  if (!isPlainObject(raw)) return null;
  const clients = Number(raw.connectedClients);
  return { kind: cleanText(raw.kind, 40), connectedClients: Number.isFinite(clients) ? Math.max(0, Math.floor(clients)) : 0 };
}

function sanitizeUpdateStatus(raw) {
  if (typeof raw === 'string') return cleanText(raw, 80) || null;
  if (!isPlainObject(raw)) return null;
  const out = {};
  if (raw.state !== undefined) out.state = cleanText(String(raw.state), 40);
  if (raw.available !== undefined) out.available = Boolean(raw.available);
  if (raw.targetVersion !== undefined) out.targetVersion = cleanText(String(raw.targetVersion), 40);
  if (raw.targetSha !== undefined) out.targetSha = cleanText(String(raw.targetSha), 64);
  if (raw.error !== undefined) out.error = cleanText(String(raw.error), 160);
  if (raw.updatedAt !== undefined) out.updatedAt = sanitizeIso(String(raw.updatedAt));
  return Object.keys(out).length ? out : null;
}

function sanitizeSpeechProvider(raw) {
  const val = cleanText(raw, 40).toLowerCase();
  return ALLOWED_SPEECH_PROVIDERS.includes(val) ? val : '';
}

function sanitizeRelayMode(raw) {
  const val = cleanText(raw, 20).toLowerCase();
  return ALLOWED_RELAY_MODES.includes(val) ? val : '';
}

function sanitizeDeviceRole(raw) {
  const val = cleanText(raw, 20).toLowerCase();
  return ALLOWED_DEVICE_ROLES.includes(val) ? val : '';
}

function isStackChanKind(kind) {
  const norm = String(kind || 'stackchan').trim().toLowerCase();
  return !norm || norm === 'stackchan';
}

function isStackChanRelayDevice(record) {
  if (!record || typeof record !== 'object') return false;
  if (!isStackChanKind(record.kind)) return false;
  const explicit = sanitizeDeviceRole(record.role);
  if (explicit === 'relay') return true;
  if (explicit === 'device') return false;
  if (!isPrivateLanUrl(record.lanUrl)) return false;
  const id = String(record.deviceId || '').trim().toLowerCase();
  const name = String(record.displayName || '').trim();
  return id.startsWith('stackchan-') || /\bLAN\)\s*$/i.test(name);
}

function cleanRelayDisplayName(record) {
  const hostId = String(record?.hostId || '').trim();
  const rawName = String(record?.displayName || '').trim();
  const lanMatch = rawName.match(/\(([^()]+?)\s+LAN\)\s*$/i);
  if (lanMatch?.[1]) return lanMatch[1].trim();
  if (hostId && !hostId.toLowerCase().startsWith('stackchan-')) return hostId;
  const strippedId = String(record?.deviceId || '').trim().replace(/^stackchan-/i, '');
  return strippedId || hostId || rawName || 'LAN';
}

function sanitizeSpeechVoice(raw) {
  return sanitizeSafeId(raw);
}

function sanitizeVolume(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function sanitizeVoiceCommands(raw) {
  if (!isPlainObject(raw)) return null;
  const cleanGroup = (arr) => (Array.isArray(arr) ? arr.slice(0, 12) : [])
    .filter((item) => isPlainObject(item))
    .map((item) => ({
      id: sanitizeSafeId(item.id) || cleanText(item.id, 40),
      title: cleanText(item.title, 40),
      examples: (Array.isArray(item.examples) ? item.examples.slice(0, 6) : [])
        .map((ex) => cleanText(ex, 40))
        .filter(Boolean),
    }))
    .filter((item) => item.title && item.examples.length > 0);
  const layer1 = cleanGroup(raw.layer1);
  const layer2 = cleanGroup(raw.layer2);
  if (layer1.length === 0 && layer2.length === 0) return null;
  return { layer1, layer2 };
}

function sanitizeAuthorizedGrant(raw) {
  if (!isPlainObject(raw)) return null;
  const memberId = sanitizeSafeId(raw.memberId);
  if (!memberId) return null;
  const allowedHostId = sanitizeSafeId(raw.allowedHostId);
  const allowedSessionId = sanitizeSafeId(raw.allowedSessionId);
  const createdSessionId = sanitizeSafeId(raw.createdSessionId);
  if (!allowedHostId && !allowedSessionId && !createdSessionId) return null;
  const rawPolicy = cleanText(raw.toolPolicy, 32).toLowerCase();
  const toolPolicy = rawPolicy === 'full_with_approval' ? 'full_with_approval' : 'safe_readonly';
  return {
    memberId,
    allowedHostId,
    allowedSessionId,
    createdSessionId,
    toolPolicy,
    updatedAt: sanitizeIso(raw.updatedAt) || new Date().toISOString(),
  };
}

function sanitizeDesiredConfig(raw) {
  if (!isPlainObject(raw)) return null;
  const computeBinding = sanitizeComputeBinding(raw.computeBinding);
  const activeSession = sanitizeActiveSession(raw.activeSession);
  const speechProvider = sanitizeSpeechProvider(raw.speechProvider);
  const speechVoice = sanitizeSpeechVoice(raw.speechVoice);
  const volume = sanitizeVolume(raw.volume);
  const relayMode = sanitizeRelayMode(raw.relayMode);
  const preferredRelayHostId = sanitizeSafeId(raw.preferredRelayHostId);
  if (!computeBinding && !activeSession && !speechProvider && !speechVoice && volume === null && !relayMode && !preferredRelayHostId) return null;
  return {
    ...(computeBinding ? { computeBinding } : {}),
    ...(activeSession ? { activeSession } : {}),
    ...(speechProvider ? { speechProvider } : {}),
    ...(speechVoice ? { speechVoice } : {}),
    ...(volume !== null ? { volume } : {}),
    ...(relayMode ? { relayMode } : {}),
    ...(preferredRelayHostId ? { preferredRelayHostId } : {}),
  };
}

function mergeDesiredConfigFromCommand(existingRaw, action, payload) {
  const cur = sanitizeDesiredConfig(existingRaw) || {};
  if (action === 'bind_compute') {
    const nextBinding = sanitizeComputeBinding(payload);
    const nextSession = payload?.sessionId ? sanitizeActiveSession({ sessionId: payload.sessionId }) : null;
    return sanitizeDesiredConfig({
      ...cur,
      computeBinding: nextBinding,
      activeSession: nextSession,
    });
  }
  if (action === 'bind_session' && payload?.sessionId) {
    const nextSession = sanitizeActiveSession({ sessionId: payload.sessionId, alias: payload.alias || '' });
    const nextBinding = cur.computeBinding ? { ...cur.computeBinding, sessionId: payload.sessionId } : null;
    return sanitizeDesiredConfig({
      ...cur,
      ...(nextBinding ? { computeBinding: nextBinding } : {}),
      activeSession: nextSession,
    });
  }
  if (action === 'set_speech_provider') {
    return sanitizeDesiredConfig({
      ...cur,
      speechProvider: payload?.provider || '',
      ...(payload?.voice !== undefined ? { speechVoice: payload.voice || '' } : {}),
    });
  }
  if (action === 'set_volume') {
    return sanitizeDesiredConfig({
      ...cur,
      volume: payload?.volume,
    });
  }
  if (action === 'set_relay_mode') {
    const mode = payload?.mode === 'cloud' ? 'cloud' : 'lan';
    const nextPreferred = mode === 'cloud'
      ? ''
      : (payload?.relayHostId !== undefined ? sanitizeSafeId(payload.relayHostId) : (cur.preferredRelayHostId || ''));
    return sanitizeDesiredConfig({
      ...cur,
      relayMode: mode,
      preferredRelayHostId: nextPreferred,
    });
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
    const grantPolicy = existing.authorizedGrant?.toolPolicy || '';
    if (stored.computeBinding && grantPolicy) {
      return { ...stored, computeBinding: { ...stored.computeBinding, toolPolicy: grantPolicy } };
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
        hostId: grant.allowedHostId || prevCb.hostId || '',
        sessionId: sid,
        model: prevCb.model || '',
        reasoningEffort: prevCb.reasoningEffort || '',
        contextTier: prevCb.contextTier || '',
        toolPolicy: grant.toolPolicy || 'safe_readonly',
      };
    }
    if (sid) fallback.activeSession = { sessionId: sid, alias: existing.activeSession?.alias || '' };
  }
  const sp = sanitizeSpeechProvider(existing.speechProvider);
  const sv = sanitizeSpeechVoice(existing.speechVoice);
  const vol = sanitizeVolume(existing.volume);
  if (sp) fallback.speechProvider = sp;
  if (sv) fallback.speechVoice = sv;
  if (vol !== null) fallback.volume = vol;
  return sanitizeDesiredConfig(fallback);
}

const normalizeRegistry = (raw) => ({ devices: isPlainObject(raw?.devices) ? { ...raw.devices } : {} });

function isCommandFresh(cmd, now) {
  if (!isPlainObject(cmd)) return false;
  const createdMs = Date.parse(cmd.createdAt || '');
  return Number.isFinite(createdMs) && now - createdMs <= COMMAND_TTL_MS;
}

function projectDevice(record, now) {
  const lastSeenMs = Date.parse(record?.lastSeenAt || '');
  const offlineAgeMs = Number.isFinite(lastSeenMs) ? Math.max(0, now - lastSeenMs) : null;
  const online = Boolean(Number.isFinite(lastSeenMs) && offlineAgeMs <= DEVICE_ONLINE_WINDOW_MS);
  const grantPolicy = record.authorizedGrant?.toolPolicy || '';
  const computeBinding = record.computeBinding
    ? { ...record.computeBinding, ...(grantPolicy ? { toolPolicy: grantPolicy } : {}) }
    : null;
  return {
    deviceId: record.deviceId,
    hostId: record.hostId || record.deviceId,
    displayName: record.displayName || record.deviceId,
    kind: record.kind || 'stackchan',
    role: sanitizeDeviceRole(record.role) || (isStackChanRelayDevice(record) ? 'relay' : 'device'),
    version: record.version || '',
    bundleSha: record.bundleSha || '',
    connectedHardware: Array.isArray(record.connectedHardware) ? record.connectedHardware : [],
    lastHardwareSeenAt: sanitizeIso(record.lastHardwareSeenAt),
    activeSession: record.activeSession || null,
    computeBinding,
    toolPolicy: grantPolicy || record.computeBinding?.toolPolicy || '',
    werewolf: record.werewolf || null,
    stage: record.stage || null,
    lanUrl: sanitizeLanUrl(record.lanUrl),
    relayMode: sanitizeRelayMode(record.desiredConfig?.relayMode) || 'lan',
    preferredRelayHostId: sanitizeSafeId(record.desiredConfig?.preferredRelayHostId),
    speechProvider: sanitizeSpeechProvider(record.speechProvider),
    speechVoice: sanitizeSpeechVoice(record.speechVoice),
    volume: sanitizeVolume(record.volume),
    voiceCommands: sanitizeVoiceCommands(record.voiceCommands),
    updateStatus: record.updateStatus ?? null,
    lastSeenAt: record.lastSeenAt || '',
    online,
    offlineAgeMs,
  };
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

function sanitizeCommandPayload(action, rawPayload) {
  if (rawPayload === undefined || rawPayload === null) rawPayload = {};
  if (!isPlainObject(rawPayload)) return { ok: false, error: 'Command payload must be an object.' };
  const out = {};
  for (const [key, val] of Object.entries(rawPayload)) {
    if (Object.keys(out).length >= 16) break;
    if (BLOCKED_PAYLOAD_KEYS.has(key.toLowerCase())) continue;
    if (key === 'sessionId' || key === 'gameId' || key === 'hostId') {
      if (action === 'bind_compute' && (val === '' || val === null)) {
        out[key] = '';
      } else {
        const id = sanitizeSafeId(val);
        if (!id) return { ok: false, error: `Invalid ${key}.` };
        out[key] = id;
      }
    } else if (key === 'text') {
      const text = typeof val === 'string' ? val.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim() : '';
      if (!text || text.length > 600) return { ok: false, error: 'text must be 1-600 characters.' };
      out.text = text;
    } else if (key === 'url') {
      const url = sanitizeLanUrl(val);
      if (!url) return { ok: false, error: 'Invalid url.' };
      out.url = url;
    } else if (typeof val === 'string') out[key] = cleanText(val, 120);
    else if (typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val))) out[key] = val;
  }
  if (action === 'bind_session' && !out.sessionId) return { ok: false, error: 'bind_session requires sessionId.' };
  if (action === 'bind_compute') {
    if (!out.hostId && !out.sessionId) return { ok: false, error: 'bind_compute requires hostId or sessionId.' };
    if (out.reasoningEffort !== undefined) {
      const effort = String(out.reasoningEffort).toLowerCase();
      if (!ALLOWED_REASONING_EFFORTS.includes(effort)) {
        return { ok: false, error: 'reasoningEffort must be one of: low, medium, high, xhigh, max.' };
      }
      out.reasoningEffort = effort;
    }
    if (out.contextTier !== undefined) {
      const tier = String(out.contextTier).toLowerCase();
      if (!ALLOWED_CONTEXT_TIERS.includes(tier)) {
        return { ok: false, error: 'contextTier must be one of: default, long_context.' };
      }
      out.contextTier = tier;
    }
    if (out.toolPolicy !== undefined) {
      const policy = String(out.toolPolicy).toLowerCase();
      if (!ALLOWED_TOOL_POLICIES.includes(policy)) {
        return { ok: false, error: 'toolPolicy must be one of: safe_readonly, full_with_approval.' };
      }
      out.toolPolicy = policy;
    }
  }
  if (action === 'bind_werewolf' && !out.gameId) return { ok: false, error: 'bind_werewolf requires gameId.' };
  if (action === 'speak' && !out.text) return { ok: false, error: 'speak requires text.' };
  if (action === 'set_speech_provider') {
    const provider = typeof out.provider === 'string' ? out.provider.toLowerCase() : '';
    if (!ALLOWED_SPEECH_PROVIDERS.includes(provider)) {
      return { ok: false, error: 'provider must be one of: auto, azure, volcengine.' };
    }
    out.provider = provider;
    if (out.voice !== undefined) {
      const voice = String(out.voice || '').trim();
      if (voice && !sanitizeSpeechVoice(voice)) {
        return { ok: false, error: 'Invalid voice.' };
      }
      out.voice = voice ? sanitizeSpeechVoice(voice) : '';
    }
  }
  if (action === 'set_volume') {
    const rawVol = out.volume;
    const isNumLike = typeof rawVol === 'number' || (typeof rawVol === 'string' && rawVol.trim() !== '');
    const vol = isNumLike ? Number(rawVol) : NaN;
    if (!Number.isFinite(vol) || vol < 0 || vol > 100) {
      return { ok: false, error: 'volume must be a number between 0 and 100.' };
    }
    out.volume = Math.round(vol);
  }
  if (action === 'set_relay_mode') {
    const mode = typeof out.mode === 'string' ? out.mode.toLowerCase() : '';
    if (!ALLOWED_RELAY_MODES.includes(mode)) {
      return { ok: false, error: 'mode must be one of: lan, cloud.' };
    }
    out.mode = mode;
    if (out.relayHostId !== undefined) {
      const rawRelayHost = String(out.relayHostId || '').trim();
      if (rawRelayHost) {
        const cleanRelayHost = sanitizeSafeId(rawRelayHost);
        if (!cleanRelayHost) return { ok: false, error: 'Invalid relayHostId.' };
        out.relayHostId = cleanRelayHost;
      } else {
        out.relayHostId = '';
      }
    }
  }
  if (action === 'move_head') {
    const parseOptNum = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN);
    const yaw = out.yaw !== undefined ? parseOptNum(out.yaw) : NaN;
    const pitch = out.pitch !== undefined ? parseOptNum(out.pitch) : NaN;
    const hasYaw = out.yaw !== undefined;
    const hasPitch = out.pitch !== undefined;
    if (!hasYaw && !hasPitch) return { ok: false, error: 'move_head requires yaw or pitch.' };
    if (hasYaw && (!Number.isFinite(yaw) || yaw < -128 || yaw > 128)) return { ok: false, error: 'yaw must be between -128 and 128.' };
    if (hasPitch && (!Number.isFinite(pitch) || pitch < 0 || pitch > 90)) return { ok: false, error: 'pitch must be between 0 and 90.' };
    if (hasYaw) out.yaw = Math.round(yaw);
    if (hasPitch) out.pitch = Math.round(pitch);
    if (out.speed !== undefined) {
      const speed = parseOptNum(out.speed);
      if (!Number.isFinite(speed) || speed < 100 || speed > 1000) return { ok: false, error: 'speed must be between 100 and 1000.' };
      out.speed = Math.round(speed);
    }
  }
  if (action === 'set_led') {
    for (const ch of ['red', 'green', 'blue']) {
      const raw = out[ch];
      const val = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '') ? Number(raw) : NaN;
      if (!Number.isFinite(val) || val < 0 || val > 168) {
        return { ok: false, error: `${ch} must be a number between 0 and 168.` };
      }
      out[ch] = Math.round(val);
    }
  }
  return { ok: true, payload: out };
}

async function recordDeviceHeartbeat(store, { hostId, body, now = Date.now() }) {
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
    let inheritedGrant = sanitizeAuthorizedGrant(existing?.authorizedGrant);
    let inheritedDesired = sanitizeDesiredConfig(existing?.desiredConfig);
    const wantsRestore = body?.needsConfigRestore === true;
    let restoreConfig = wantsRestore ? resolveRestoreConfig(existing) : null;
    if (isRelay && (!inheritedDesired || !inheritedGrant)) {
      const canonical = Object.values(registry.devices).find(
        (r) => r && r.deviceId !== deviceId && isStackChanKind(r.kind) && !isStackChanRelayDevice(r),
      );
      if (canonical) {
        if (!inheritedGrant && canonical.authorizedGrant) {
          inheritedGrant = sanitizeAuthorizedGrant(canonical.authorizedGrant);
        }
        if (!inheritedDesired) {
          const canonicalRestore = resolveRestoreConfig(canonical);
          if (canonicalRestore) {
            inheritedDesired = canonicalRestore;
            if (wantsRestore && !restoreConfig) restoreConfig = canonicalRestore;
          }
        }
      }
    }
    const record = {
      deviceId,
      hostId: safeHostId || deviceId,
      displayName: candidateForRole.displayName,
      kind: candidateForRole.kind,
      ...(role ? { role } : {}),
      version: cleanText(body?.version, 40),
      bundleSha: cleanText(body?.bundleSha, 64),
      connectedHardware,
      lastHardwareSeenAt,
      activeSession: restoreConfig?.activeSession ?? sanitizeActiveSession(body?.activeSession),
      computeBinding: restoreConfig?.computeBinding ?? sanitizeComputeBinding(body?.computeBinding),
      werewolf: sanitizeWerewolf(body?.werewolf),
      stage: sanitizeStage(body?.stage),
      lanUrl: candidateForRole.lanUrl,
      speechProvider: restoreConfig?.speechProvider || sanitizeSpeechProvider(body?.speechProvider),
      speechVoice: restoreConfig?.speechVoice ?? sanitizeSpeechVoice(body?.speechVoice),
      volume: restoreConfig?.volume !== undefined ? restoreConfig.volume : sanitizeVolume(body?.volume),
      voiceCommands: sanitizeVoiceCommands(body?.voiceCommands),
      updateStatus: sanitizeUpdateStatus(body?.updateStatus),
      authorizedGrant: inheritedGrant,
      desiredConfig: inheritedDesired,
      lastSeenAt: new Date(now).toISOString(),
      pendingCommands: [],
    };
    registry.devices[deviceId] = record;
    if (await store.saveDeviceRegistry(current?.etag, registry)) {
      return {
        ok: true,
        device: projectDevice(record, now),
        commands,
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

function toRelaySummary(record) {
  return {
    relayId: record.deviceId,
    hostId: record.hostId || record.deviceId,
    displayName: cleanRelayDisplayName(record),
    lanUrl: sanitizeLanUrl(record.lanUrl),
    online: Boolean(record.online),
    hardwareCount: Array.isArray(record.connectedHardware) ? record.connectedHardware.length : 0,
    version: record.version || '',
    lastSeenAt: record.lastSeenAt || '',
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
    const iso = sanitizeIso(raw);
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
    const relayMode = sanitizeRelayMode(primary.relayMode) || 'lan';
    const preferredRelayHostId = sanitizeSafeId(primary.preferredRelayHostId);
    const activeRelay = pickActiveRelay(relays, {
      relayMode,
      preferredRelayHostId,
      boundHostId: primary.computeBinding?.hostId || '',
    });
    const hwRelayRecord = relayRecords.find((r) => r.online && Array.isArray(r.connectedHardware) && r.connectedHardware.length > 0) || null;
    const activeRelayRecord = activeRelay ? relayRecords.find((r) => r.deviceId === activeRelay.relayId) || null : null;
    const firstOnlineRelay = relays.find((r) => r.online) || null;
    const mergedHardware = mergeConnectedHardware(allSources);
    const lastHardwareSeenAt = pickLatestIso(allSources.map((r) => r.lastHardwareSeenAt));
    const anyOnline = Boolean(primary.online || relays.some((r) => r.online));
    const bestOfflineAge = anyOnline
      ? 0
      : Math.min(...allSources.map((r) => (typeof r.offlineAgeMs === 'number' ? r.offlineAgeMs : Infinity)));

    return {
      ...primary,
      role: 'device',
      displayName: forceCanonicalName ? 'StackChan' : (primary.displayName || 'StackChan'),
      online: anyOnline,
      offlineAgeMs: Number.isFinite(bestOfflineAge) ? bestOfflineAge : primary.offlineAgeMs,
      connectedHardware: mergedHardware,
      lastHardwareSeenAt,
      lanUrl: activeRelay?.lanUrl || firstOnlineRelay?.lanUrl || primary.lanUrl || '',
      version: primary.version || activeRelay?.version || firstOnlineRelay?.version || '',
      computeBinding: primary.computeBinding || activeRelayRecord?.computeBinding || null,
      activeSession: primary.activeSession || activeRelayRecord?.activeSession || null,
      speechProvider: primary.speechProvider || activeRelayRecord?.speechProvider || '',
      speechVoice: primary.speechVoice || activeRelayRecord?.speechVoice || '',
      volume: primary.volume !== null && primary.volume !== undefined ? primary.volume : (activeRelayRecord?.volume ?? null),
      stage: hwRelayRecord?.stage || primary.stage || activeRelayRecord?.stage || null,
      werewolf: hwRelayRecord?.werewolf || primary.werewolf || activeRelayRecord?.werewolf || null,
      voiceCommands: hwRelayRecord?.voiceCommands || primary.voiceCommands || activeRelayRecord?.voiceCommands || null,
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
    const sortedRelays = [...relayRecords].sort((a, b) => {
      const aHw = a.online && Array.isArray(a.connectedHardware) && a.connectedHardware.length > 0 ? 1 : 0;
      const bHw = b.online && Array.isArray(b.connectedHardware) && b.connectedHardware.length > 0 ? 1 : 0;
      if (bHw !== aHw) return bHw - aHw;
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

async function dispatchDeviceCommand(store, {
  deviceId,
  action,
  payload = {},
  requestedBy = '',
  authorizedGrant,
  accessibleRelayIds = null,
  now = Date.now(),
}) {
  const safeDeviceId = sanitizeDeviceId(deviceId);
  if (!safeDeviceId) return { ok: false, status: 400, error: 'Invalid deviceId.' };
  if (typeof action !== 'string' || !ALLOWED_DEVICE_COMMANDS.includes(action)) {
    return { ok: false, status: 400, error: 'Unsupported device command action.' };
  }
  const checked = sanitizeCommandPayload(action, payload);
  if (!checked.ok) return { ok: false, status: 400, error: checked.error };
  const allowSet = accessibleRelayIds instanceof Set ? accessibleRelayIds : null;

  for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
    const current = await store.getDeviceRegistry();
    const registry = normalizeRegistry(current?.value);
    const existing = registry.devices[safeDeviceId];
    if (!existing) return { ok: false, status: 404, error: 'Device not found.' };

    const isStackChan = isStackChanKind(existing.kind);
    const siblingRelays = isStackChan
      ? Object.values(registry.devices).filter((r) => r
        && r.deviceId !== safeDeviceId
        && isStackChanRelayDevice(r)
        && (!allowSet || allowSet.has(r.deviceId)))
      : [];

    const isOnline = (rec) => {
      const ms = Date.parse(rec?.lastSeenAt || '');
      return Boolean(Number.isFinite(ms) && now - ms <= DEVICE_ONLINE_WINDOW_MS);
    };

    let targetIds = [safeDeviceId];
    if (siblingRelays.length > 0) {
      if (CONFIG_FANOUT_ACTIONS.has(action)) {
        targetIds = [safeDeviceId, ...siblingRelays.map((r) => r.deviceId)];
      } else if (action === 'trigger_update') {
        const reqRelay = sanitizeDeviceId(checked.payload?.relayId || '');
        if (reqRelay && siblingRelays.some((r) => r.deviceId === reqRelay)) {
          targetIds = [reqRelay];
        } else {
          targetIds = [safeDeviceId, ...siblingRelays.filter(isOnline).map((r) => r.deviceId)];
        }
      } else if (LIVE_HARDWARE_ACTIONS.has(action)) {
        const candidates = [existing, ...siblingRelays];
        const onlineCandidates = candidates.filter(isOnline);
        const withHw = onlineCandidates
          .filter((r) => Array.isArray(r.connectedHardware) && r.connectedHardware.length > 0)
          .sort((a, b) => (Date.parse(b.lastSeenAt || '') || 0) - (Date.parse(a.lastSeenAt || '') || 0));
        if (withHw.length > 0) {
          targetIds = [withHw[0].deviceId];
        } else {
          const relayMode = sanitizeRelayMode(existing.desiredConfig?.relayMode) || 'lan';
          const prefHost = sanitizeSafeId(existing.desiredConfig?.preferredRelayHostId);
          const onlineRelays = siblingRelays
            .filter(isOnline)
            .sort((a, b) => (Date.parse(b.lastSeenAt || '') || 0) - (Date.parse(a.lastSeenAt || '') || 0));
          const prefRelay = prefHost
            ? onlineRelays.find((r) => r.hostId === prefHost || r.deviceId === prefHost)
            : null;
          if (!isOnline(existing) && onlineRelays.length > 0) {
            targetIds = [(prefRelay || onlineRelays[0]).deviceId];
          } else if (relayMode === 'lan' && onlineRelays.length > 0) {
            targetIds = [(prefRelay || onlineRelays[0]).deviceId];
          }
        }
      }
    }

    const command = {
      commandId: `cmd_${crypto.randomBytes(8).toString('hex')}`,
      action,
      payload: checked.payload,
      requestedBy: cleanText(requestedBy, 80),
      createdAt: new Date(now).toISOString(),
    };

    let anyTargetOnline = false;
    for (const tid of targetIds) {
      const rec = registry.devices[tid];
      if (!rec) continue;
      const fresh = (Array.isArray(rec.pendingCommands) ? rec.pendingCommands : []).filter((c) => isCommandFresh(c, now));
      const nextGrant = authorizedGrant !== undefined
        ? sanitizeAuthorizedGrant(authorizedGrant)
        : sanitizeAuthorizedGrant(rec.authorizedGrant);
      const seedDesired = rec.desiredConfig || resolveRestoreConfig(rec);
      const nextDesiredConfig = mergeDesiredConfigFromCommand(seedDesired, action, checked.payload);
      registry.devices[tid] = {
        ...rec,
        authorizedGrant: nextGrant,
        desiredConfig: nextDesiredConfig,
        pendingCommands: [...fresh, command].slice(-MAX_PENDING_COMMANDS_PER_DEVICE),
      };
      if (isOnline(rec)) anyTargetOnline = true;
    }

    if (await store.saveDeviceRegistry(current?.etag, registry)) {
      return { ok: true, command, deviceOnline: anyTargetOnline, targetDeviceIds: targetIds };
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

async function enqueueDeviceCommand(store, { deviceId, action, payload = {}, requestedBy = '', authorizedGrant, now = Date.now() }) {
  const safeDeviceId = sanitizeDeviceId(deviceId);
  if (!safeDeviceId) return { ok: false, status: 400, error: 'Invalid deviceId.' };
  if (typeof action !== 'string' || !ALLOWED_DEVICE_COMMANDS.includes(action)) {
    return { ok: false, status: 400, error: 'Unsupported device command action.' };
  }
  const checked = sanitizeCommandPayload(action, payload);
  if (!checked.ok) return { ok: false, status: 400, error: checked.error };

  for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
    const current = await store.getDeviceRegistry();
    const registry = normalizeRegistry(current?.value);
    const existing = registry.devices[safeDeviceId];
    if (!existing) return { ok: false, status: 404, error: 'Device not found.' };

    const fresh = (Array.isArray(existing.pendingCommands) ? existing.pendingCommands : []).filter((c) => isCommandFresh(c, now));
    const command = {
      commandId: `cmd_${crypto.randomBytes(8).toString('hex')}`,
      action,
      payload: checked.payload,
      requestedBy: cleanText(requestedBy, 80),
      createdAt: new Date(now).toISOString(),
    };
    const nextGrant = authorizedGrant !== undefined
      ? sanitizeAuthorizedGrant(authorizedGrant)
      : sanitizeAuthorizedGrant(existing.authorizedGrant);
    const seedDesired = existing.desiredConfig || resolveRestoreConfig(existing);
    const nextDesiredConfig = mergeDesiredConfigFromCommand(seedDesired, action, checked.payload);
    registry.devices[safeDeviceId] = {
      ...existing,
      authorizedGrant: nextGrant,
      desiredConfig: nextDesiredConfig,
      pendingCommands: [...fresh, command].slice(-MAX_PENDING_COMMANDS_PER_DEVICE),
    };
    if (await store.saveDeviceRegistry(current?.etag, registry)) {
      const lastSeenMs = Date.parse(existing.lastSeenAt || '');
      const deviceOnline = Boolean(Number.isFinite(lastSeenMs) && now - lastSeenMs <= DEVICE_ONLINE_WINDOW_MS);
      return { ok: true, command, deviceOnline };
    }
  }
  return { ok: false, status: 409, error: 'Device registry updated concurrently. Please retry.' };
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

async function recordDeviceRolloverSession(store, { hostId, deviceId, previousSessionId, nextSessionId, now = Date.now() }) {
  const safeHostId = sanitizeDeviceId(hostId);
  const safeDeviceId = sanitizeDeviceId(deviceId);
  const safePrev = sanitizeSafeId(previousSessionId);
  const safeNext = sanitizeSafeId(nextSessionId);
  if (!safeHostId || !safeDeviceId || !safePrev || !safeNext) return { ok: false };

  for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
    const current = await store.getDeviceRegistry();
    const registry = normalizeRegistry(current?.value);
    const existing = registry.devices[safeDeviceId];
    const grant = sanitizeAuthorizedGrant(existing?.authorizedGrant);
    if (!existing || existing.hostId !== safeHostId || !grant) return { ok: false };
    const matchesAllowed = grant.allowedSessionId === safePrev;
    const matchesCreated = grant.createdSessionId === safePrev;
    if (!matchesAllowed && !matchesCreated) return { ok: false };
    registry.devices[safeDeviceId] = {
      ...existing,
      authorizedGrant: {
        ...grant,
        ...(matchesAllowed ? { allowedSessionId: safeNext } : {}),
        ...(matchesCreated ? { createdSessionId: safeNext } : {}),
        updatedAt: new Date(now).toISOString(),
      },
      desiredConfig: updateDesiredConfigSession(existing.desiredConfig, { previousSessionId: safePrev, nextSessionId: safeNext }),
    };
    if (await store.saveDeviceRegistry(current?.etag, registry)) {
      return { ok: true, sessionId: safeNext };
    }
  }
  return { ok: false };
}

async function migrateMemberDeviceRolloverGrants(store, { memberId, previousSessionId, nextSessionId, now = Date.now() }) {
  const safeMemberId = sanitizeSafeId(memberId);
  const safePrev = sanitizeSafeId(previousSessionId);
  const safeNext = sanitizeSafeId(nextSessionId);
  if (!safeMemberId || !safePrev || !safeNext) return { ok: false, migrated: 0 };

  for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
    const current = await store.getDeviceRegistry();
    const registry = normalizeRegistry(current?.value);
    let migrated = 0;
    for (const [id, existing] of Object.entries(registry.devices)) {
      const grant = sanitizeAuthorizedGrant(existing?.authorizedGrant);
      if (!grant || grant.memberId !== safeMemberId) continue;
      const matchesAllowed = grant.allowedSessionId === safePrev;
      const matchesCreated = grant.createdSessionId === safePrev;
      if (!matchesAllowed && !matchesCreated) continue;
      registry.devices[id] = {
        ...existing,
        authorizedGrant: {
          ...grant,
          ...(matchesAllowed ? { allowedSessionId: safeNext } : {}),
          ...(matchesCreated ? { createdSessionId: safeNext } : {}),
          updatedAt: new Date(now).toISOString(),
        },
        desiredConfig: updateDesiredConfigSession(existing.desiredConfig, { previousSessionId: safePrev, nextSessionId: safeNext }),
      };
      migrated += 1;
    }
    if (migrated === 0) return { ok: true, migrated: 0 };
    if (await store.saveDeviceRegistry(current?.etag, registry)) {
      return { ok: true, migrated, sessionId: safeNext };
    }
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

async function getDeviceAuthorizedGrant(store, deviceId) {
  const safeId = sanitizeDeviceId(deviceId);
  if (!safeId) return null;
  const current = await store.getDeviceRegistry();
  const record = normalizeRegistry(current?.value).devices[safeId];
  return sanitizeAuthorizedGrant(record?.authorizedGrant);
}

module.exports = {
  DEVICE_ONLINE_WINDOW_MS, MAX_DEVICES, MAX_PENDING_COMMANDS_PER_DEVICE,
  ALLOWED_DEVICE_COMMANDS, ALLOWED_SPEECH_PROVIDERS, ALLOWED_RELAY_MODES, ALLOWED_DEVICE_ROLES,
  sanitizeDeviceId, sanitizeLanUrl, isLoopbackOrUnspecifiedHostname, isPrivateLanHostname, isPrivateLanUrl,
  sanitizeDeviceRole, isStackChanRelayDevice, cleanRelayDisplayName, projectLogicalDevices,
  sanitizeCommandPayload,
  recordDeviceHeartbeat, getDevice, getDeviceAuthorizedGrant, listDevices, enqueueDeviceCommand, dispatchDeviceCommand,
  recordDeviceCreatedSession, recordDeviceRolloverSession, migrateMemberDeviceRolloverGrants, deleteDevice,
};
