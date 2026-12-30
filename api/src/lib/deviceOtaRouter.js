'use strict';

const crypto = require('node:crypto');
const { normalizeDeviceKind } = require('./deviceCapabilities');
const {
  sanitizeLanUrl,
  sanitizeDeviceId,
  isLoopbackOrUnspecifiedHostname,
  isPrivateLanHostname,
  isPrivateLanUrl,
  isEdgeRelayDevice,
} = require('./deviceRegistry');

const MAC_RE = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV6_RE = /^[0-9a-f:]{2,45}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const BOARD_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const hasOwn = (obj, key) => Boolean(obj && typeof obj === 'object' && !FORBIDDEN_MAP_KEYS.has(String(key)) && Object.prototype.hasOwnProperty.call(obj, key));

function parseIpv4Octets(raw) {
  const m = IPV4_RE.exec(String(raw || '').trim());
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return octets.every((n) => n >= 0 && n <= 255) ? octets : null;
}

function normalizeIpLiteral(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  // Strip bracketed IPv6 with optional port: [::1]:8080
  const bracketMatch = s.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketMatch) s = bracketMatch[1];
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(s)) s = s.replace(/:\d+$/, '');
  // Strip IPv6 zone index and IPv4-mapped IPv6 prefix
  s = s.replace(/%.*$/, '');
  if (s.startsWith('::ffff:')) {
    const mapped = s.slice(7);
    if (parseIpv4Octets(mapped)) s = mapped;
  }
  if (parseIpv4Octets(s)) return s;
  if (s.includes(':') && IPV6_RE.test(s)) return s;
  return '';
}

function isPublicIpAddress(raw) {
  const ip = normalizeIpLiteral(raw);
  if (!ip) return false;
  const v4 = parseIpv4Octets(ip);
  if (v4) {
    const [a, b] = v4;
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return false; // link-local
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a >= 224) return false; // multicast/reserved
    return true;
  }
  if (ip === '::' || ip === '::1') return false;
  if (ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) return false;
  return true;
}

function sanitizePublicUrl(raw) {
  const clean = sanitizeLanUrl(raw);
  if (!clean) return '';
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:') return '';
    if (isLoopbackOrUnspecifiedHostname(parsed.hostname) || isPrivateLanHostname(parsed.hostname)) return '';
    return clean;
  } catch {
    return '';
  }
}

function readReqHeader(request, name) {
  if (!request?.headers) return '';
  if (typeof request.headers.get === 'function') return String(request.headers.get(name) || '').trim();
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(request.headers)) {
    if (k.toLowerCase() === lower) return String(v || '').trim();
  }
  return '';
}

function extractRequestEgressIp(request) {
  const candidates = [];
  for (const headerName of ['x-azure-clientip', 'cf-connecting-ip', 'x-forwarded-for', 'x-real-ip']) {
    const val = readReqHeader(request, headerName);
    if (!val) continue;
    for (const part of val.split(',')) {
      const ip = normalizeIpLiteral(part);
      if (ip) candidates.push(ip);
    }
  }
  for (const ip of candidates) {
    if (isPublicIpAddress(ip)) return ip;
  }
  return '';
}

function sanitizeDeviceLanIpv4(raw) {
  const ip = normalizeIpLiteral(raw);
  if (!ip) return '';
  const v4 = parseIpv4Octets(ip);
  if (!v4) return '';
  return isPrivateLanHostname(ip) ? ip : '';
}

function isSameIpv4Subnet24(ipA, urlOrIpB) {
  const octA = parseIpv4Octets(normalizeIpLiteral(ipA));
  if (!octA) return null;
  let hostB = String(urlOrIpB || '').trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(hostB)) {
    try { hostB = new URL(hostB).hostname; } catch { return null; }
  }
  const octB = parseIpv4Octets(normalizeIpLiteral(hostB));
  if (!octB) return null;
  return octA[0] === octB[0] && octA[1] === octB[1] && octA[2] === octB[2];
}

function safeTokenEqual(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (!s1 || !s2) return false;
  const b1 = Buffer.from(s1, 'utf8');
  const b2 = Buffer.from(s2, 'utf8');
  if (b1.length !== b2.length) return false;
  return crypto.timingSafeEqual(b1, b2);
}

function normalizeMac(raw) {
  const clean = String(raw || '').trim().toLowerCase().replace(/-/g, ':');
  if (MAC_RE.test(clean)) return clean;
  const bare = clean.replace(/:/g, '');
  if (/^[0-9a-f]{12}$/.test(bare)) {
    return bare.match(/.{2}/g).join(':');
  }
  return '';
}

function parseAllowedMacSet(raw) {
  const out = new Set();
  for (const part of String(raw || '').split(/[,\s]+/)) {
    const mac = normalizeMac(part);
    if (mac) out.add(mac);
  }
  return out;
}

function toWebSocketUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol) || !parsed.host) return '';
    if (isLoopbackOrUnspecifiedHostname(parsed.hostname)) return '';
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    const proto = (parsed.protocol === 'https:' || parsed.protocol === 'wss:') ? 'wss:' : 'ws:';
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const wsPath = cleanPath.endsWith('/ws') ? cleanPath : `${cleanPath}/ws`;
    return `${proto}//${parsed.host}${wsPath}`;
  } catch {
    return '';
  }
}

function normalizeSupportedKinds(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((k) => (typeof k === 'string' ? k.trim().toLowerCase() : '')).filter(Boolean);
}

function matchesEdgeDeviceKind(device, deviceKind = 'stackchan') {
  if (!device || typeof device !== 'object') return false;
  const targetKind = normalizeDeviceKind(deviceKind);
  const supported = normalizeSupportedKinds(device.supportedKinds);
  if (supported.length > 0) return supported.includes(targetKind);
  return normalizeDeviceKind(device.kind) === targetKind;
}

function isStackChanDevice(d) {
  return matchesEdgeDeviceKind(d, 'stackchan');
}

function sortByRecentSeen(list) {
  return [...list].sort((a, b) => {
    const ta = Date.parse(a?.lastSeenAt || '') || 0;
    const tb = Date.parse(b?.lastSeenAt || '') || 0;
    if (tb !== ta) return tb - ta;
    return String(a?.deviceId || '').localeCompare(String(b?.deviceId || ''));
  });
}

function hasConnectedHardware(device) {
  return Number(device?.connectedHardwareCount || 0) > 0
    || (Array.isArray(device?.connectedHardware) && device.connectedHardware.length > 0);
}

function rankOnlineLanRelays(list) {
  const LIVENESS_BUCKET_MS = 30_000;
  const maxSeen = list.reduce((acc, d) => Math.max(acc, Date.parse(d?.lastSeenAt || '') || 0), 0);
  return [...list].sort((a, b) => {
    const hwDiff = Number(hasConnectedHardware(b)) - Number(hasConnectedHardware(a));
    if (hwDiff !== 0) return hwDiff;
    const fwDiff = Number(Boolean(b?.cachedFirmware?.version)) - Number(Boolean(a?.cachedFirmware?.version));
    if (fwDiff !== 0) return fwDiff;
    const ta = Date.parse(a?.lastSeenAt || '') || 0;
    const tb = Date.parse(b?.lastSeenAt || '') || 0;
    const freshA = maxSeen - ta <= LIVENESS_BUCKET_MS;
    const freshB = maxSeen - tb <= LIVENESS_BUCKET_MS;
    if (freshA !== freshB) return Number(freshB) - Number(freshA);
    if (!freshA && tb !== ta) return tb - ta;
    return String(a?.deviceId || '').localeCompare(String(b?.deviceId || ''));
  });
}

function normalizeRelayMode(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return clean === 'auto' || clean === 'cloud' || clean === 'lan' ? clean : '';
}

function resolveRelayPublicWsUrl(device) {
  if (!device || typeof device !== 'object') return '';
  const explicit = sanitizePublicUrl(device.publicUrl);
  if (explicit) return toWebSocketUrl(explicit);
  const lanAsPublic = sanitizePublicUrl(device.lanUrl);
  return lanAsPublic ? toWebSocketUrl(lanAsPublic) : '';
}

function resolveRelayLanWsUrl(device) {
  if (!device || typeof device !== 'object') return '';
  return isPrivateLanUrl(device.lanUrl) ? toWebSocketUrl(device.lanUrl) : '';
}

function isRelayOnSameNetwork(relay, { clientEgressIp = '', deviceLanIp = '' } = {}) {
  const relayEgress = normalizeIpLiteral(relay?._egressIp || relay?.egressIp || '');
  const cleanClientIp = normalizeIpLiteral(clientEgressIp);
  const cleanDeviceLanIp = sanitizeDeviceLanIpv4(deviceLanIp);
  const subnetMatch = cleanDeviceLanIp && isPrivateLanUrl(relay?.lanUrl)
    ? isSameIpv4Subnet24(cleanDeviceLanIp, relay.lanUrl)
    : null;

  if (cleanClientIp && relayEgress) {
    if (cleanClientIp !== relayEgress) return false;
    // Dual-factor: when device LAN IPv4 is provided and disagrees on /24 subnet (e.g. shared CGNAT), treat as cross-network.
    return subnetMatch !== false;
  }
  if (subnetMatch !== null) return subnetMatch;
  return false;
}

function selectEdgeRelayTarget({
  devices = [],
  deviceKind = 'stackchan',
  requestedHostId = '',
  requestedDeviceId = '',
  requestedRelayMode = '',
  cloudWsUrl = '',
  clientEgressIp = '',
  deviceLanIp = '',
} = {}) {
  const normalizedKind = normalizeDeviceKind(deviceKind);
  const kindDevices = (Array.isArray(devices) ? devices : []).filter((d) => matchesEdgeDeviceKind(d, normalizedKind));
  const onlineDevices = sortByRecentSeen(kindDevices.filter((d) => d?.online === true));
  const onlineLanRelays = rankOnlineLanRelays(onlineDevices.filter((d) => isPrivateLanUrl(d.lanUrl)));
  const onlinePublicRelays = rankOnlineLanRelays(onlineDevices.filter((d) => Boolean(resolveRelayPublicWsUrl(d))));
  const onlineExplicitPublicRelays = onlinePublicRelays.filter((d) => Boolean(sanitizePublicUrl(d.publicUrl)));
  const onlineLegacyPublicRelays = onlinePublicRelays.filter((d) => !sanitizePublicUrl(d.publicUrl));
  const onlineAnyRelays = rankOnlineLanRelays(onlineDevices.filter((d) => Boolean(resolveRelayLanWsUrl(d) || resolveRelayPublicWsUrl(d))));

  const cleanReqHost = sanitizeDeviceId(requestedHostId);
  const cleanReqDev = sanitizeDeviceId(requestedDeviceId);
  const sortedDevices = sortByRecentSeen(kindDevices);
  const canonicalDevices = sortedDevices.filter((d) => !isEdgeRelayDevice(d));
  const matchedDevice = cleanReqDev ? kindDevices.find((d) => d.deviceId === cleanReqDev) : null;
  const hostMatchedDevice = cleanReqHost
    ? (onlineDevices.find((d) => d.hostId === cleanReqHost || d.deviceId === cleanReqHost)
      || sortedDevices.find((d) => d.hostId === cleanReqHost || d.deviceId === cleanReqHost)
      || null)
    : null;
  const boundDevice = matchedDevice?.computeBinding?.hostId
    ? matchedDevice
    : (canonicalDevices.find((d) => d?.computeBinding?.hostId) || sortedDevices.find((d) => d?.computeBinding?.hostId));
  const targetHostId = cleanReqHost || String(boundDevice?.computeBinding?.hostId || '').trim();
  const preferredRelayHostId = sanitizeDeviceId(
    matchedDevice?.preferredRelayHostId
    || canonicalDevices.find((d) => d?.preferredRelayHostId)?.preferredRelayHostId
    || boundDevice?.preferredRelayHostId
    || onlineDevices.find((d) => d?.preferredRelayHostId)?.preferredRelayHostId
    || sortedDevices.find((d) => d?.preferredRelayHostId)?.preferredRelayHostId
    || '',
  );
  const relayMode = normalizeRelayMode(requestedRelayMode)
    || normalizeRelayMode(matchedDevice?.relayMode)
    || normalizeRelayMode(canonicalDevices[0]?.relayMode)
    || normalizeRelayMode(hostMatchedDevice?.relayMode)
    || normalizeRelayMode(boundDevice?.relayMode)
    || normalizeRelayMode(onlineDevices[0]?.relayMode)
    || normalizeRelayMode(sortedDevices[0]?.relayMode)
    || 'lan';

  const findByHost = (list, hostOrDevId) => (
    hostOrDevId ? list.find((d) => d.hostId === hostOrDevId || d.deviceId === hostOrDevId) || null : null
  );

  const pickFromPublicPool = (pool, tier, preferredHost) => {
    const pickEntry = (relay, matchedTier) => {
      const wsUrl = resolveRelayPublicWsUrl(relay);
      return wsUrl ? { ok: true, tier: matchedTier, relayMode, wsUrl, relayDeviceId: relay.deviceId, relayHostId: relay.hostId, targetHostId } : null;
    };
    const prefRelay = findByHost(pool, preferredHost);
    if (prefRelay) {
      const res = pickEntry(prefRelay, tier === 'cloud_selected' ? 'preferred_public' : tier);
      if (res) return res;
    }
    if (targetHostId && targetHostId !== preferredHost) {
      const boundPub = findByHost(pool, targetHostId);
      if (boundPub) {
        const res = pickEntry(boundPub, tier === 'cloud_selected' ? 'public_relay' : tier);
        if (res) return res;
      }
    }
    for (const relay of pool) {
      const res = pickEntry(relay, tier === 'cloud_selected' ? 'public_relay' : tier);
      if (res) return res;
    }
    return null;
  };

  const pickPublic = (tier, { preferHostId = '' } = {}) => {
    const preferredHost = preferHostId || (!cleanReqHost ? preferredRelayHostId : cleanReqHost);
    const explicitHit = pickFromPublicPool(onlineExplicitPublicRelays, tier, preferredHost);
    if (explicitHit) return explicitHit;
    const cleanCloudWs = toWebSocketUrl(cloudWsUrl);
    if (cleanCloudWs) {
      return { ok: true, tier, relayMode, wsUrl: cleanCloudWs, relayDeviceId: '', relayHostId: '', targetHostId };
    }
    return pickFromPublicPool(onlineLegacyPublicRelays, tier, preferredHost);
  };

  const pickLan = () => {
    // Tier 0: Explicit preferred LAN relay host selected by the user
    if (preferredRelayHostId && !cleanReqHost) {
      const preferred = findByHost(onlineLanRelays, preferredRelayHostId);
      if (preferred) {
        const wsUrl = resolveRelayLanWsUrl(preferred);
        if (wsUrl) {
          return {
            ok: true,
            tier: 'preferred_lan',
            relayMode,
            wsUrl,
            relayDeviceId: preferred.deviceId,
            relayHostId: preferred.hostId,
            targetHostId,
            cachedFirmware: preferred.cachedFirmware || null,
          };
        }
      }
    }

    // Tier 1: Direct LAN relay on the bound compute host
    if (targetHostId) {
      const direct = findByHost(onlineLanRelays, targetHostId);
      if (direct) {
        const wsUrl = resolveRelayLanWsUrl(direct);
        if (wsUrl) {
          return {
            ok: true,
            tier: 'bound_host_lan',
            relayMode,
            wsUrl,
            relayDeviceId: direct.deviceId,
            relayHostId: direct.hostId,
            targetHostId,
            cachedFirmware: direct.cachedFirmware || null,
          };
        }
      }
    }

    // Tier 2: Any online sibling LAN host relay (e.g. home host relaying for a cloud/corporate compute host)
    for (const relay of onlineLanRelays) {
      const wsUrl = resolveRelayLanWsUrl(relay);
      if (wsUrl) {
        return {
          ok: true,
          tier: 'sibling_lan',
          relayMode,
          wsUrl,
          relayDeviceId: relay.deviceId,
          relayHostId: relay.hostId,
          targetHostId,
          cachedFirmware: relay.cachedFirmware || null,
        };
      }
    }
    return null;
  };

  if (relayMode === 'auto') {
    const hasIpCtx = Boolean(normalizeIpLiteral(clientEgressIp) || sanitizeDeviceLanIpv4(deviceLanIp));
    const sameNetLan = hasIpCtx
      ? onlineLanRelays.find((r) => isRelayOnSameNetwork(r, { clientEgressIp, deviceLanIp })) || null
      : null;
    const primaryCandidate = (
      (cleanReqHost && findByHost(onlineAnyRelays, cleanReqHost))
      || (!cleanReqHost && preferredRelayHostId && findByHost(onlineAnyRelays, preferredRelayHostId))
      || (targetHostId && findByHost(onlineAnyRelays, targetHostId))
      || sameNetLan
      || onlineLanRelays[0]
      || onlineAnyRelays[0]
      || null
    );
    if (primaryCandidate) {
      const sameNet = isRelayOnSameNetwork(primaryCandidate, { clientEgressIp, deviceLanIp });
      const lanWs = resolveRelayLanWsUrl(primaryCandidate);
      const pubWs = resolveRelayPublicWsUrl(primaryCandidate);
      const hostMeta = { selectedHostDeviceId: primaryCandidate.deviceId, selectedHostId: primaryCandidate.hostId };
      if (sameNet && lanWs) {
        return {
          ok: true,
          tier: 'auto_lan',
          relayMode,
          sameNetwork: true,
          wsUrl: lanWs,
          relayDeviceId: primaryCandidate.deviceId,
          relayHostId: primaryCandidate.hostId,
          ...hostMeta,
          targetHostId,
          cachedFirmware: primaryCandidate.cachedFirmware || null,
        };
      }
      if (pubWs) {
        return {
          ok: true,
          tier: 'auto_public',
          relayMode,
          sameNetwork: sameNet,
          wsUrl: pubWs,
          relayDeviceId: primaryCandidate.deviceId,
          relayHostId: primaryCandidate.hostId,
          ...hostMeta,
          targetHostId,
        };
      }
      // Candidate has no publicUrl; if cross-network, prefer another online public relay or global Tunnel URL before falling back to LAN.
      const altPublic = pickPublic('auto_public', { preferHostId: primaryCandidate.hostId });
      if (altPublic) return { ...altPublic, ...hostMeta, sameNetwork: false };
      if (lanWs) {
        return {
          ok: true,
          tier: 'auto_lan',
          relayMode,
          sameNetwork: sameNet,
          wsUrl: lanWs,
          relayDeviceId: primaryCandidate.deviceId,
          relayHostId: primaryCandidate.hostId,
          ...hostMeta,
          targetHostId,
          cachedFirmware: primaryCandidate.cachedFirmware || null,
        };
      }
    }
    const fallbackCloud = pickPublic('cloud_fallback');
    if (fallbackCloud) return { ...fallbackCloud, sameNetwork: false };
  } else if (relayMode === 'cloud') {
    const cloudFirst = pickPublic('cloud_selected');
    if (cloudFirst) return cloudFirst;
    const lanFallback = pickLan();
    if (lanFallback) return lanFallback;
  } else {
    const lanFirst = pickLan();
    if (lanFirst) return lanFirst;
    const cloudFallback = pickPublic('cloud_fallback');
    if (cloudFallback) return cloudFallback;
  }

  return {
    ok: false,
    error: normalizedKind === 'stackchan'
      ? 'No online StackChan LAN relay or cloud fallback is available.'
      : `No online ${normalizedKind} LAN relay or cloud fallback is available.`,
  };
}

function selectStackChanRelayTarget(opts = {}) {
  return selectEdgeRelayTarget({ ...opts, deviceKind: 'stackchan' });
}

function normalizeBoardId(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return BOARD_ID_RE.test(s) && !FORBIDDEN_MAP_KEYS.has(s) ? s : '';
}

function normalizeOtaChannel(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return s === 'canary' ? 'canary' : 'stable';
}

function normalizeSha256(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return SHA256_HEX_RE.test(s) ? s : '';
}

function sanitizeFirmwareUrl(raw) {
  const clean = sanitizeLanUrl(raw);
  if (!clean) return '';
  try {
    const parsed = new URL(clean);
    return isLoopbackOrUnspecifiedHostname(parsed.hostname) ? '' : clean;
  } catch {
    return '';
  }
}

function isPlainRecord(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function pickManifestEntryFromNode(node, channel) {
  if (!isPlainRecord(node) || FORBIDDEN_MAP_KEYS.has(String(channel || ''))) return null;
  if ((hasOwn(node, 'version') && typeof node.version === 'string')
    || (hasOwn(node, 'url') && typeof node.url === 'string')
    || (hasOwn(node, 'sha256') && typeof node.sha256 === 'string')) {
    const entryChannel = hasOwn(node, 'channel') && node.channel ? normalizeOtaChannel(node.channel) : 'stable';
    if (entryChannel === 'canary' && channel !== 'canary') return null;
    return node;
  }
  if (channel === 'canary' && hasOwn(node, 'canary') && isPlainRecord(node.canary)) return node.canary;
  if (hasOwn(node, 'stable') && isPlainRecord(node.stable)) return node.stable;
  return null;
}

function lookupEdgeManifestEntry(manifests, { deviceClass, board, channel }) {
  if (!deviceClass || FORBIDDEN_MAP_KEYS.has(deviceClass) || FORBIDDEN_MAP_KEYS.has(board) || FORBIDDEN_MAP_KEYS.has(channel)) return null;
  if (Array.isArray(manifests)) {
    const matches = manifests.filter((item) => {
      if (!isPlainRecord(item)) return false;
      const rawClass = hasOwn(item, 'deviceClass') ? item.deviceClass : (hasOwn(item, 'device_class') ? item.device_class : '');
      const itemClass = normalizeDeviceKind(rawClass);
      if (itemClass !== deviceClass) return false;
      const itemBoard = hasOwn(item, 'board') ? normalizeBoardId(item.board) : '';
      if (board && itemBoard && itemBoard !== board) return false;
      if (!board && itemBoard) return false;
      const itemChannel = hasOwn(item, 'channel') && item.channel ? normalizeOtaChannel(item.channel) : 'stable';
      return itemChannel === channel || (channel === 'canary' && itemChannel === 'stable');
    });
    matches.sort((a, b) => {
      const score = (m) => ((hasOwn(m, 'board') ? normalizeBoardId(m.board) : '') === board ? 2 : 0)
        + ((hasOwn(m, 'channel') && m.channel ? normalizeOtaChannel(m.channel) : 'stable') === channel ? 1 : 0);
      return score(b) - score(a);
    });
    return matches[0] || null;
  }
  if (!isPlainRecord(manifests)) return null;
  if (board) {
    for (const key of [`${deviceClass}/${board}/${channel}`, `${deviceClass}/${board}`, `${deviceClass}:${board}`]) {
      if (!FORBIDDEN_MAP_KEYS.has(key) && hasOwn(manifests, key)) {
        const hit = pickManifestEntryFromNode(manifests[key], channel);
        if (hit) return hit;
      }
    }
  }
  const classNode = hasOwn(manifests, deviceClass) ? manifests[deviceClass] : null;
  if (isPlainRecord(classNode)) {
    if (board && hasOwn(classNode, board) && isPlainRecord(classNode[board])) {
      const boardHit = pickManifestEntryFromNode(classNode[board], channel);
      if (boardHit) return boardHit;
    }
    const classHit = pickManifestEntryFromNode(classNode, channel);
    if (classHit) return classHit;
  }
  return null;
}

function validateEdgeFirmwareEntry(entry, { fallbackUrl = '' } = {}) {
  if (!isPlainRecord(entry)) return { version: '0.0.0', url: '' };
  const rawUrl = typeof entry.url === 'string' && entry.url.trim() ? entry.url.trim() : fallbackUrl;
  const version = String(entry.version || '').trim().slice(0, 40) || '0.0.0';
  const sha256 = normalizeSha256(entry.sha256);
  const url = sanitizeFirmwareUrl(rawUrl);
  const forceVal = entry.force;
  const force = forceVal === true || forceVal === 1 || String(forceVal || '').trim().toLowerCase() === 'true' || String(forceVal || '').trim() === '1';
  if (rawUrl) {
    if (!url || !sha256) return { version: '0.0.0', url: '' };
    return { version, url, sha256, ...(force ? { force: 1 } : {}) };
  }
  return { version, url: '' };
}

function lookupCachedEdgeFirmware(cachedFirmware, { deviceClass, board, channel }) {
  if (!isPlainRecord(cachedFirmware) || !deviceClass || FORBIDDEN_MAP_KEYS.has(deviceClass) || FORBIDDEN_MAP_KEYS.has(board) || FORBIDDEN_MAP_KEYS.has(channel)) return null;
  if (hasOwn(cachedFirmware, 'byTarget') && isPlainRecord(cachedFirmware.byTarget)) {
    const hit = lookupEdgeManifestEntry(cachedFirmware.byTarget, { deviceClass, board, channel });
    if (hit) return hit;
  }
  const nestedHit = lookupEdgeManifestEntry(cachedFirmware, { deviceClass, board, channel });
  if (nestedHit) return nestedHit;
  if (hasOwn(cachedFirmware, 'deviceClass') && cachedFirmware.deviceClass && normalizeDeviceKind(cachedFirmware.deviceClass) === deviceClass) {
    const cachedBoard = hasOwn(cachedFirmware, 'board') ? normalizeBoardId(cachedFirmware.board) : '';
    if (!board || !cachedBoard || cachedBoard === board) return cachedFirmware;
  }
  return null;
}

function resolveEdgeFirmware({ target, env, deviceClass, board, rawBoard = '', channel, isLan, lanOtaUrl }) {
  if (!deviceClass || FORBIDDEN_MAP_KEYS.has(deviceClass) || FORBIDDEN_MAP_KEYS.has(board) || FORBIDDEN_MAP_KEYS.has(rawBoard)) {
    return { version: '0.0.0', url: '' };
  }
  const rawJson = String(env?.HUB_EDGE_OTA_MANIFESTS_JSON || '').trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      const entry = lookupEdgeManifestEntry(parsed, { deviceClass, board, channel });
      if (entry) return validateEdgeFirmwareEntry(entry);
    } catch {
      return { version: '0.0.0', url: '' };
    }
  }
  if (isLan && lanOtaUrl && target?.cachedFirmware) {
    const cached = lookupCachedEdgeFirmware(target.cachedFirmware, { deviceClass, board, channel });
    if (cached) return validateEdgeFirmwareEntry(cached, { fallbackUrl: `${lanOtaUrl}app.bin` });
  }
  return { version: '0.0.0', url: '' };
}

function deriveLanOtaUrl(wsUrl) {
  if (typeof wsUrl !== 'string' || !wsUrl.trim()) return '';
  try {
    const parsed = new URL(wsUrl.trim());
    if (!['ws:', 'wss:', 'http:', 'https:'].includes(parsed.protocol) || !parsed.host) return '';
    if (!isPrivateLanHostname(parsed.hostname)) return '';
    const proto = (parsed.protocol === 'wss:' || parsed.protocol === 'https:') ? 'https:' : 'http:';
    const basePath = parsed.pathname.replace(/\/+$/, '').replace(/\/ws$/i, '');
    return `${proto}//${parsed.host}${basePath}/xiaozhi/ota/`;
  } catch {
    return '';
  }
}

const LAN_TIERS = new Set(['auto_lan', 'preferred_lan', 'bound_host_lan', 'sibling_lan']);
const resolveOtaTimezoneOffsetMinutes = (env = process.env) => { const r = String(env?.HUB_DEVICE_TIMEZONE_OFFSET_MINUTES ?? '').trim(); return /^-?\d+$/.test(r) && Number(r) >= -720 && Number(r) <= 840 ? Number(r) : 480; };

function buildHubOtaResponse({ target, env = process.env, now = Date.now(), deviceClass = 'stackchan', board = '', channel = 'stable' }) {
  const isLan = LAN_TIERS.has(target.tier);
  const normalizedClass = normalizeDeviceKind(deviceClass);
  const lanOtaUrl = isLan ? deriveLanOtaUrl(target.wsUrl) : '';
  const timezoneOffset = resolveOtaTimezoneOffsetMinutes(env);

  if (normalizedClass !== 'stackchan') {
    const rawBoard = String(board || '').trim().toLowerCase();
    const cleanBoard = normalizeBoardId(board);
    const cleanChannel = normalizeOtaChannel(channel);
    const classPrefix = `HUB_${normalizedClass.toUpperCase()}`;
    const token = String(
      (isLan
        ? (env?.[`${classPrefix}_LAN_DEVICE_TOKEN`] || env?.HUB_EDGE_LAN_DEVICE_TOKEN || env?.HUB_STACKCHAN_LAN_DEVICE_TOKEN)
        : (env?.[`${classPrefix}_CLOUD_DEVICE_TOKEN`] || env?.HUB_EDGE_CLOUD_DEVICE_TOKEN || env?.HUB_STACKCHAN_CLOUD_DEVICE_TOKEN))
      || env?.[`${classPrefix}_DEVICE_TOKEN`]
      || env?.HUB_EDGE_DEVICE_TOKEN
      || env?.HUB_STACKCHAN_DEVICE_TOKEN
      || '',
    ).trim();
    const firmware = resolveEdgeFirmware({ target, env, deviceClass: normalizedClass, board: cleanBoard, rawBoard, channel: cleanChannel, isLan, lanOtaUrl });
    return {
      websocket: { url: target.wsUrl, token },
      lan_ota_url: lanOtaUrl,
      server_time: { timestamp: now, timezone_offset: timezoneOffset },
      firmware,
      routing: {
        tier: target.tier,
        relayMode: target.relayMode || 'lan',
        transport: isLan ? 'lan' : 'public',
        ...(typeof target.sameNetwork === 'boolean' ? { sameNetwork: target.sameNetwork } : {}),
        deviceClass: normalizedClass,
        ...(cleanBoard ? { board: cleanBoard } : {}),
        channel: cleanChannel,
        relayDeviceId: target.relayDeviceId,
        relayHostId: target.relayHostId,
        targetHostId: target.targetHostId,
      },
    };
  }

  const token = String(
    (isLan ? env?.HUB_STACKCHAN_LAN_DEVICE_TOKEN : env?.HUB_STACKCHAN_CLOUD_DEVICE_TOKEN)
    || env?.HUB_STACKCHAN_DEVICE_TOKEN
    || '',
  ).trim();
  let fwUrl = sanitizeLanUrl(env?.HUB_STACKCHAN_FIRMWARE_URL || '');
  let fwVersion = String(env?.HUB_STACKCHAN_FIRMWARE_VERSION || '0.1.0').trim().slice(0, 40) || '0.1.0';
  const fwForce = String(env?.HUB_STACKCHAN_FIRMWARE_FORCE || '').trim().toLowerCase();
  let force = fwForce === 'true' || fwForce === '1';
  if (!fwUrl && isLan && lanOtaUrl && target.cachedFirmware?.version) {
    fwVersion = String(target.cachedFirmware.version).trim().slice(0, 40) || fwVersion;
    fwUrl = `${lanOtaUrl}app.bin`;
    force = false;
  }

  return {
    websocket: { url: target.wsUrl, token },
    lan_ota_url: lanOtaUrl,
    server_time: { timestamp: now, timezone_offset: timezoneOffset },
    firmware: {
      version: fwVersion,
      url: fwUrl,
      ...(fwUrl && force ? { force: 1 } : {}),
    },
    routing: {
      tier: target.tier,
      relayMode: target.relayMode || 'lan',
      transport: isLan ? 'lan' : 'public',
      ...(typeof target.sameNetwork === 'boolean' ? { sameNetwork: target.sameNetwork } : {}),
      relayDeviceId: target.relayDeviceId,
      relayHostId: target.relayHostId,
      targetHostId: target.targetHostId,
    },
  };
}

function resolveRelayRoutingForDevice({ devices = [], device = null, cloudWsUrl = '' } = {}) {
  if (!device || typeof device !== 'object') return null;
  const deviceKind = normalizeDeviceKind(device.kind);
  const target = selectEdgeRelayTarget({
    devices,
    deviceKind,
    cloudWsUrl: deviceKind === 'stackchan' ? cloudWsUrl : '',
  });
  if (!target?.ok) return null;
  const isLanRelay = isPrivateLanUrl(device.lanUrl);
  const isLanTarget = LAN_TIERS.has(target.tier);
  const effectiveDevId = target.relayMode === 'auto' ? (target.selectedHostDeviceId || target.relayDeviceId) : target.relayDeviceId;
  const effectiveHostId = target.relayMode === 'auto' ? (target.selectedHostId || target.relayHostId) : target.relayHostId;
  const matchesTarget = effectiveDevId
    ? effectiveDevId === device.deviceId
    : Boolean(effectiveHostId && effectiveHostId === device.hostId);
  let selected;
  let otaStandby;
  if (isLanRelay) {
    if (target.relayMode === 'auto') {
      // In auto mode, the selected host keeps its LAN OTA active for same-LAN devices while cross-LAN devices skip directly to cloud OTA.
      selected = matchesTarget;
      otaStandby = !selected;
    } else if (isLanTarget) {
      selected = matchesTarget;
      otaStandby = !selected;
    } else {
      // Forced cloud/public mode: LAN OTA enters standby (503) so LAN-cached devices fall back to cloud OTA and reconnect over Tunnel.
      selected = false;
      otaStandby = true;
    }
  } else if (!isLanTarget) {
    selected = (effectiveDevId || effectiveHostId) ? matchesTarget : true;
    otaStandby = false;
  } else {
    selected = false;
    otaStandby = false;
  }
  return {
    selected,
    otaStandby,
    relayMode: target.relayMode || 'lan',
    tier: target.tier || '',
    selectedRelayDeviceId: effectiveDevId || '',
    selectedRelayHostId: effectiveHostId || '',
  };
}

module.exports = {
  safeTokenEqual,
  normalizeMac,
  parseAllowedMacSet,
  normalizeIpLiteral,
  isPublicIpAddress,
  sanitizePublicUrl,
  extractRequestEgressIp,
  sanitizeDeviceLanIpv4,
  isSameIpv4Subnet24,
  isRelayOnSameNetwork,
  isPrivateLanHostname,
  isPrivateLanUrl,
  toWebSocketUrl,
  deriveLanOtaUrl,
  normalizeBoardId,
  normalizeOtaChannel,
  normalizeSha256,
  matchesEdgeDeviceKind,
  selectEdgeRelayTarget,
  selectStackChanRelayTarget,
  resolveRelayRoutingForDevice,
  buildHubOtaResponse,
};
