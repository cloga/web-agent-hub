'use strict';

const crypto = require('node:crypto');
const { sanitizeLanUrl, sanitizeDeviceId } = require('./deviceRegistry');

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
  const onlineLanRelays = onlineStackchans.filter((d) => isPrivateLanUrl(d.lanUrl));

  const cleanReqHost = sanitizeDeviceId(requestedHostId);
  const cleanReqDev = sanitizeDeviceId(requestedDeviceId);
  const sortedStackchans = sortByRecentSeen(stackchans);
  const matchedDevice = cleanReqDev ? stackchans.find((d) => d.deviceId === cleanReqDev) : null;
  const hostMatchedDevice = cleanReqHost
    ? (onlineStackchans.find((d) => d.hostId === cleanReqHost || d.deviceId === cleanReqHost)
      || sortedStackchans.find((d) => d.hostId === cleanReqHost || d.deviceId === cleanReqHost)
      || null)
    : null;
  const boundDevice = matchedDevice?.computeBinding?.hostId
    ? matchedDevice
    : sortedStackchans.find((d) => d?.computeBinding?.hostId);
  const targetHostId = cleanReqHost || String(boundDevice?.computeBinding?.hostId || '').trim();
  const relayMode = normalizeRelayMode(requestedRelayMode)
    || normalizeRelayMode(matchedDevice?.relayMode)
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

function buildHubOtaResponse({ target, env = process.env, now = Date.now() }) {
  const isLan = target.tier === 'bound_host_lan' || target.tier === 'sibling_lan';
  const token = String(
    (isLan ? env?.HUB_STACKCHAN_LAN_DEVICE_TOKEN : env?.HUB_STACKCHAN_CLOUD_DEVICE_TOKEN)
    || env?.HUB_STACKCHAN_DEVICE_TOKEN
    || '',
  ).trim();
  const fwUrl = sanitizeLanUrl(env?.HUB_STACKCHAN_FIRMWARE_URL || '');
  const fwVersion = String(env?.HUB_STACKCHAN_FIRMWARE_VERSION || '0.1.0').trim().slice(0, 40) || '0.1.0';
  const fwForce = String(env?.HUB_STACKCHAN_FIRMWARE_FORCE || '').trim().toLowerCase();
  const force = fwForce === 'true' || fwForce === '1';

  return {
    websocket: { url: target.wsUrl, token },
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

module.exports = {
  safeTokenEqual,
  normalizeMac,
  parseAllowedMacSet,
  isPrivateLanHostname,
  isPrivateLanUrl,
  toWebSocketUrl,
  selectStackChanRelayTarget,
  buildHubOtaResponse,
};
