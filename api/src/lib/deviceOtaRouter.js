'use strict';

const crypto = require('node:crypto');
const {
  sanitizeLanUrl,
  sanitizeDeviceId,
  isLoopbackOrUnspecifiedHostname,
  isPrivateLanHostname,
  isPrivateLanUrl,
  isStackChanRelayDevice,
} = require('./deviceRegistry');

const MAC_RE = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/;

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

function isStackChanDevice(d) {
  const kind = String(d?.kind || 'stackchan').trim().toLowerCase();
  return !kind || kind === 'stackchan';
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
  return clean === 'cloud' || clean === 'lan' ? clean : '';
}

function selectStackChanRelayTarget({
  devices = [],
  requestedHostId = '',
  requestedDeviceId = '',
  requestedRelayMode = '',
  cloudWsUrl = '',
} = {}) {
  const stackchans = (Array.isArray(devices) ? devices : []).filter(isStackChanDevice);
  const onlineStackchans = sortByRecentSeen(stackchans.filter((d) => d?.online === true));
  const onlineLanRelays = rankOnlineLanRelays(onlineStackchans.filter((d) => isPrivateLanUrl(d.lanUrl)));

  const cleanReqHost = sanitizeDeviceId(requestedHostId);
  const cleanReqDev = sanitizeDeviceId(requestedDeviceId);
  const sortedStackchans = sortByRecentSeen(stackchans);
  const canonicalDevices = sortedStackchans.filter((d) => !isStackChanRelayDevice(d));
  const matchedDevice = cleanReqDev ? stackchans.find((d) => d.deviceId === cleanReqDev) : null;
  const hostMatchedDevice = cleanReqHost
    ? (onlineStackchans.find((d) => d.hostId === cleanReqHost || d.deviceId === cleanReqHost)
      || sortedStackchans.find((d) => d.hostId === cleanReqHost || d.deviceId === cleanReqHost)
      || null)
    : null;
  const boundDevice = matchedDevice?.computeBinding?.hostId
    ? matchedDevice
    : (canonicalDevices.find((d) => d?.computeBinding?.hostId) || sortedStackchans.find((d) => d?.computeBinding?.hostId));
  const targetHostId = cleanReqHost || String(boundDevice?.computeBinding?.hostId || '').trim();
  const preferredRelayHostId = sanitizeDeviceId(
    matchedDevice?.preferredRelayHostId
    || canonicalDevices.find((d) => d?.preferredRelayHostId)?.preferredRelayHostId
    || boundDevice?.preferredRelayHostId
    || onlineStackchans.find((d) => d?.preferredRelayHostId)?.preferredRelayHostId
    || sortedStackchans.find((d) => d?.preferredRelayHostId)?.preferredRelayHostId
    || '',
  );
  const relayMode = normalizeRelayMode(requestedRelayMode)
    || normalizeRelayMode(matchedDevice?.relayMode)
    || normalizeRelayMode(canonicalDevices[0]?.relayMode)
    || normalizeRelayMode(hostMatchedDevice?.relayMode)
    || normalizeRelayMode(boundDevice?.relayMode)
    || normalizeRelayMode(onlineStackchans[0]?.relayMode)
    || normalizeRelayMode(sortedStackchans[0]?.relayMode)
    || 'lan';

  const pickCloud = (tier) => {
    const cleanCloudWs = toWebSocketUrl(cloudWsUrl);
    if (cleanCloudWs) {
      return {
        ok: true,
        tier,
        relayMode,
        wsUrl: cleanCloudWs,
        relayDeviceId: '',
        relayHostId: '',
        targetHostId,
      };
    }
    const publicRelay = onlineStackchans.find((d) => {
      const clean = sanitizeLanUrl(d.lanUrl);
      return clean && clean.startsWith('https://') && !isPrivateLanUrl(clean) && Boolean(toWebSocketUrl(clean));
    });
    if (publicRelay) {
      const wsUrl = toWebSocketUrl(publicRelay.lanUrl);
      if (wsUrl) {
        return {
          ok: true,
          tier,
          relayMode,
          wsUrl,
          relayDeviceId: publicRelay.deviceId,
          relayHostId: publicRelay.hostId,
          targetHostId,
        };
      }
    }
    return null;
  };

  const pickLan = () => {
    // Tier 0: Explicit preferred LAN relay host selected by the user
    if (preferredRelayHostId && !cleanReqHost) {
      const preferred = onlineLanRelays.find((d) => d.hostId === preferredRelayHostId || d.deviceId === preferredRelayHostId);
      if (preferred) {
        const wsUrl = toWebSocketUrl(preferred.lanUrl);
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
      const direct = onlineLanRelays.find((d) => d.hostId === targetHostId || d.deviceId === targetHostId);
      if (direct) {
        const wsUrl = toWebSocketUrl(direct.lanUrl);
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
      const wsUrl = toWebSocketUrl(relay.lanUrl);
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

  if (relayMode === 'cloud') {
    const cloudFirst = pickCloud('cloud_selected');
    if (cloudFirst) return cloudFirst;
    const lanFallback = pickLan();
    if (lanFallback) return lanFallback;
  } else {
    const lanFirst = pickLan();
    if (lanFirst) return lanFirst;
    const cloudFallback = pickCloud('cloud_fallback');
    if (cloudFallback) return cloudFallback;
  }

  return { ok: false, error: 'No online StackChan LAN relay or cloud fallback is available.' };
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

function buildHubOtaResponse({ target, env = process.env, now = Date.now() }) {
  const isLan = target.tier === 'preferred_lan' || target.tier === 'bound_host_lan' || target.tier === 'sibling_lan';
  const token = String(
    (isLan ? env?.HUB_STACKCHAN_LAN_DEVICE_TOKEN : env?.HUB_STACKCHAN_CLOUD_DEVICE_TOKEN)
    || env?.HUB_STACKCHAN_DEVICE_TOKEN
    || '',
  ).trim();
  let fwUrl = sanitizeLanUrl(env?.HUB_STACKCHAN_FIRMWARE_URL || '');
  let fwVersion = String(env?.HUB_STACKCHAN_FIRMWARE_VERSION || '0.1.0').trim().slice(0, 40) || '0.1.0';
  const fwForce = String(env?.HUB_STACKCHAN_FIRMWARE_FORCE || '').trim().toLowerCase();
  let force = fwForce === 'true' || fwForce === '1';
  const lanOtaUrl = isLan ? deriveLanOtaUrl(target.wsUrl) : '';
  if (!fwUrl && isLan && lanOtaUrl && target.cachedFirmware?.version) {
    fwVersion = String(target.cachedFirmware.version).trim().slice(0, 40) || fwVersion;
    fwUrl = `${lanOtaUrl}app.bin`;
    force = false;
  }

  return {
    websocket: { url: target.wsUrl, token },
    lan_ota_url: lanOtaUrl,
    server_time: { timestamp: now, timezone_offset: 0 },
    firmware: {
      version: fwVersion,
      url: fwUrl,
      ...(fwUrl && force ? { force: 1 } : {}),
    },
    routing: {
      tier: target.tier,
      relayMode: target.relayMode || 'lan',
      relayDeviceId: target.relayDeviceId,
      relayHostId: target.relayHostId,
      targetHostId: target.targetHostId,
    },
  };
}

function resolveRelayRoutingForDevice({ devices = [], device = null, cloudWsUrl = '' } = {}) {
  if (!device || !isStackChanDevice(device)) return null;
  const target = selectStackChanRelayTarget({ devices, cloudWsUrl });
  if (!target?.ok) return null;
  const isLanRelay = isStackChanRelayDevice(device) && isPrivateLanUrl(device.lanUrl);
  const isLanTarget = target.tier === 'preferred_lan' || target.tier === 'bound_host_lan' || target.tier === 'sibling_lan';
  let selected;
  if (isLanRelay) {
    selected = isLanTarget && (
      target.relayDeviceId
        ? target.relayDeviceId === device.deviceId
        : Boolean(target.relayHostId && target.relayHostId === device.hostId)
    );
  } else if (!isLanTarget) {
    selected = target.relayDeviceId
      ? target.relayDeviceId === device.deviceId
      : true;
  } else {
    selected = false;
  }
  return {
    selected,
    otaStandby: Boolean(isLanRelay && !selected),
    relayMode: target.relayMode || 'lan',
    tier: target.tier || '',
    selectedRelayDeviceId: target.relayDeviceId || '',
    selectedRelayHostId: target.relayHostId || '',
  };
}

module.exports = {
  safeTokenEqual,
  normalizeMac,
  parseAllowedMacSet,
  isPrivateLanHostname,
  isPrivateLanUrl,
  toWebSocketUrl,
  deriveLanOtaUrl,
  selectStackChanRelayTarget,
  resolveRelayRoutingForDevice,
  buildHubOtaResponse,
};
