'use strict';

const ALLOWED_DEVICE_ROLES = Object.freeze(['device', 'relay']);
const ALLOWED_RELAY_MODES = Object.freeze(['lan', 'cloud']);
const CONFIG_FANOUT_ACTIONS = new Set(['bind_compute', 'bind_session', 'set_speech_provider', 'set_volume', 'set_relay_mode']);
const LIVE_HARDWARE_ACTIONS = new Set(['speak', 'capture_photo', 'move_head', 'set_led', 'stage_show', 'stage_control', 'bind_werewolf', 'unbind_werewolf', 'get_diagnostics']);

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
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const num = Number(raw);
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
  };
  let lastTurn = null;
  if (isPlainObjectLocal(raw.lastTurn)) {
    const lt = raw.lastTurn;
    const sttMs = sanitizeBoundedNonNegInt(lt.sttMs, 3_600_000);
    const ttfaMs = sanitizeBoundedNonNegInt(lt.ttfaMs, 3_600_000);
    const totalMs = sanitizeBoundedNonNegInt(lt.totalMs, 3_600_000);
    const sttBytes = sanitizeBoundedNonNegInt(lt.sttBytes, 100_000_000);
    const updatedAt = sanitizeIsoLocal(lt.updatedAt);
    const asrProvider = cleanText(lt.asrProvider, 40);
    const ttsProvider = cleanText(lt.ttsProvider, 40);
    const hasOk = typeof lt.ok === 'boolean';
    if (sttMs !== null || ttfaMs !== null || totalMs !== null || sttBytes !== null || updatedAt || hasOk || asrProvider || ttsProvider) {
      lastTurn = {
        sttMs, ttfaMs, totalMs, sttBytes, ok: Boolean(lt.ok), updatedAt,
        ...(asrProvider ? { asrProvider } : {}),
        ...(ttsProvider ? { ttsProvider } : {}),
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
    lastTurn,
  };
}

function sanitizeLatencySeries(raw) {
  if (!isPlainObjectLocal(raw)) return null;
  return {
    count: sanitizeBoundedNonNegInt(raw.count) ?? 0,
    p50: sanitizeBoundedNonNegInt(raw.p50, 3_600_000),
    p90: sanitizeBoundedNonNegInt(raw.p90, 3_600_000),
    avg: sanitizeBoundedNonNegInt(raw.avg, 3_600_000),
  };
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
    lastDiagnostics = {
      lastSttAt: sanitizeIsoLocal(ld.lastSttAt),
      lastVadReason: cleanText(ld.lastVadReason, 40),
      lastVadMethod: cleanText(ld.lastVadMethod, 40),
      lastDenoiseMs: sanitizeBoundedNonNegInt(ld.lastDenoiseMs, 60_000),
      lastError: cleanText(ld.lastError, 200),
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
        if (!safeKey) continue;
        byProvider[safeKey] = {
          provider: cleanText(v.provider, 40),
          model: cleanText(v.model, 80),
          total: sanitizeBoundedNonNegInt(v.total) ?? 0,
          ok: sanitizeBoundedNonNegInt(v.ok) ?? 0,
          failed: sanitizeBoundedNonNegInt(v.failed) ?? 0,
          fallbacks: sanitizeBoundedNonNegInt(v.fallbacks) ?? 0,
          ttftMs: sanitizeLatencySeries(v.ttftMs),
          e2fMs: sanitizeLatencySeries(v.e2fMs),
        };
      }
    }
    asrTelemetry = {
      total: sanitizeBoundedNonNegInt(at.total) ?? 0,
      ok: sanitizeBoundedNonNegInt(at.ok) ?? 0,
      failed: sanitizeBoundedNonNegInt(at.failed) ?? 0,
      fallbacks: sanitizeBoundedNonNegInt(at.fallbacks) ?? 0,
      byProvider,
    };
  }
  if (!audioFrontend && !lastDiagnostics && !asrTelemetry) return null;
  return {
    ...(audioFrontend ? { audioFrontend } : {}),
    ...(lastDiagnostics ? { lastDiagnostics } : {}),
    ...(asrTelemetry ? { asrTelemetry } : {}),
  };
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

function toRelaySummary(record) {
  return {
    relayId: record.deviceId,
    hostId: record.hostId || record.deviceId,
    displayName: cleanRelayDisplayName(record),
    lanUrl: sanitizeLanUrlLocal(record.lanUrl),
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
    const hwRelayRecord = relayRecords.find((r) => r.online && Array.isArray(r.connectedHardware) && r.connectedHardware.length > 0) || null;
    const activeRelayRecord = activeRelay ? relayRecords.find((r) => r.deviceId === activeRelay.relayId) || null : null;
    const firstOnlineRelay = relays.find((r) => r.online) || null;
    const mergedHardware = mergeConnectedHardware(allSources);
    const lastHardwareSeenAt = pickLatestIso(allSources.map((r) => r.lastHardwareSeenAt));
    const anyOnline = Boolean(primary.online || relays.some((r) => r.online));
    const bestOfflineAge = anyOnline
      ? 0
      : Math.min(...allSources.map((r) => (typeof r.offlineAgeMs === 'number' ? r.offlineAgeMs : Infinity)));

    // Prefer live relay state over stale offline primary so UI reflects updates applied via the active relay
    const primaryHasLiveHw = Boolean(primary.online && Array.isArray(primary.connectedHardware) && primary.connectedHardware.length > 0);
    const liveRelay = (hwRelayRecord && !primaryHasLiveHw)
      ? hwRelayRecord
      : (!primary.online && activeRelayRecord?.online ? activeRelayRecord : null);
    const stateHead = liveRelay || primary;
    const stateTail = liveRelay ? primary : activeRelayRecord;
    const pickVal = (field, empty = '') => (stateHead?.[field] || stateTail?.[field] || empty);
    const pickObj = (field) => (stateHead?.[field] || stateTail?.[field] || null);
    const pickVol = () => (stateHead?.volume !== null && stateHead?.volume !== undefined
      ? stateHead.volume
      : (stateTail?.volume ?? null));

    const onlineMembers = [primary, ...relayRecords].filter((r) => r?.online);
    const hardwareReachable = mergedHardware.length > 0 ? true
      : (onlineMembers.some((r) => r.hardwareReachable === true) ? true
        : (onlineMembers.some((r) => r.hardwareReachable === false) ? false : null));
    const hardwareReachableCheckedAt = onlineMembers.map((r) => r.hardwareReachableCheckedAt).filter(Boolean).sort().at(-1) || '';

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
      version: pickVal('version', '') || firstOnlineRelay?.version || '',
      computeBinding: pickObj('computeBinding'),
      activeSession: pickObj('activeSession'),
      speechProvider: pickVal('speechProvider', ''),
      asrProvider: pickVal('asrProvider', ''),
      ttsProvider: pickVal('ttsProvider', ''),
      speechVoice: pickVal('speechVoice', ''),
      volume: pickVol(),
      stage: hwRelayRecord?.stage || pickObj('stage'),
      werewolf: hwRelayRecord?.werewolf || pickObj('werewolf'),
      voiceCommands: hwRelayRecord?.voiceCommands || pickObj('voiceCommands'),
      telemetry: hwRelayRecord?.telemetry || pickObj('telemetry'),
      diagnostics: hwRelayRecord?.diagnostics || pickObj('diagnostics'),
      cachedFirmware: hwRelayRecord?.cachedFirmware || pickObj('cachedFirmware') || firstOnlineRelay?.cachedFirmware || null,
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
  if (!Array.isArray(siblingRelays) || siblingRelays.length === 0) return [safeDeviceId];

  if (CONFIG_FANOUT_ACTIONS.has(action)) {
    return [safeDeviceId, ...siblingRelays.map((r) => r.deviceId)];
  }
  if (action === 'trigger_update') {
    const reqRelay = sanitizeDeviceId(payload?.relayId || '');
    if (reqRelay && siblingRelays.some((r) => r.deviceId === reqRelay)) return [reqRelay];
    return [safeDeviceId, ...siblingRelays.filter(isOnline).map((r) => r.deviceId)];
  }
  if (LIVE_HARDWARE_ACTIONS.has(action)) {
    const reqRelay = action === 'get_diagnostics' ? sanitizeDeviceId(payload?.relayId || '') : '';
    if (reqRelay && (reqRelay === existing.deviceId || siblingRelays.some((r) => r.deviceId === reqRelay))) return [reqRelay];
    const candidates = [existing, ...siblingRelays].filter(isOnline);
    const withHw = candidates
      .filter((r) => Array.isArray(r.connectedHardware) && r.connectedHardware.length > 0)
      .sort((a, b) => (Date.parse(b.lastSeenAt || '') || 0) - (Date.parse(a.lastSeenAt || '') || 0));
    if (withHw.length > 0) return [withHw[0].deviceId];

    const relayMode = sanitizeRelayModeLocal(existing.desiredConfig?.relayMode) || 'lan';
    const prefHost = sanitizeSafeId(existing.desiredConfig?.preferredRelayHostId);
    const onlineRelays = siblingRelays
      .filter(isOnline)
      .sort((a, b) => (Date.parse(b.lastSeenAt || '') || 0) - (Date.parse(a.lastSeenAt || '') || 0));
    const prefRelay = prefHost
      ? onlineRelays.find((r) => r.hostId === prefHost || r.deviceId === prefHost)
      : null;
    if ((!isOnline(existing) || relayMode === 'lan') && onlineRelays.length > 0) {
      return [(prefRelay || onlineRelays[0]).deviceId];
    }
  }
  return [safeDeviceId];
}

module.exports = {
  ALLOWED_DEVICE_ROLES,
  CONFIG_FANOUT_ACTIONS,
  LIVE_HARDWARE_ACTIONS,
  sanitizeDeviceRole,
  sanitizeDeviceTelemetry,
  sanitizeDeviceDiagnostics,
  isLoopbackOrUnspecifiedHostname,
  isPrivateLanHostname,
  isPrivateLanUrl,
  isStackChanKind,
  isStackChanRelayDevice,
  cleanRelayDisplayName,
  toRelaySummary,
  projectLogicalDevices,
  selectRelayCommandTargets,
};
