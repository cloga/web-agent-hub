import { execFile as nodeExecFile } from 'node:child_process';

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * Extract a validated private LAN IPv4 address (RFC 1918) from a socket remoteAddress.
 * Excludes loopback (127.x), link-local, public IPs, and malformed strings.
 */
export function extractPrivateIpv4(remoteAddress) {
  let addr = String(remoteAddress || '').trim().toLowerCase();
  if (addr.startsWith('::ffff:')) addr = addr.slice(7);
  const m = addr.match(IPV4_RE);
  if (!m) return '';
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return '';
  const [a, b] = octets;
  const isRfc1918 = a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  return isRfc1918 ? octets.join('.') : '';
}

export function pingPrivateIpDetailed(ip, { timeoutMs = 1500, platform = process.platform, execFileImpl = nodeExecFile } = {}) {
  const safeIp = extractPrivateIpv4(ip);
  if (!safeIp) return Promise.resolve({ ok: false, rttMs: null });
  const safeTimeout = Math.max(500, Math.min(5000, Math.floor(Number(timeoutMs) || 1500)));
  const args = platform === 'win32'
    ? ['-n', '1', '-w', String(safeTimeout), safeIp]
    : (platform === 'darwin'
      ? ['-c', '1', '-W', String(safeTimeout), safeIp]
      : ['-c', '1', '-W', String(Math.max(1, Math.ceil(safeTimeout / 1000))), safeIp]);
  const startedAt = Date.now();
  return new Promise((resolve) => {
    try {
      const child = execFileImpl('ping', args, { timeout: safeTimeout + 500, windowsHide: true }, (err, stdout = '') => {
        if (err) return resolve({ ok: false, rttMs: null });
        const match = String(stdout || '').match(/(?:time|时间)[=<]\s*([\d.]+)\s*ms/i);
        const parsed = match ? Math.round(Number(match[1])) : Math.max(1, Date.now() - startedAt);
        resolve({ ok: true, rttMs: Number.isFinite(parsed) ? parsed : null });
      });
      child?.unref?.();
    } catch {
      resolve({ ok: false, rttMs: null });
    }
  });
}

/**
 * Lightweight single-packet ICMP ping restricted strictly to RFC 1918 private IPv4 addresses.
 */
export function pingPrivateIp(ip, opts = {}) {
  return pingPrivateIpDetailed(ip, opts).then((res) => res.ok);
}

/**
 * Periodically probes the last-seen StackChan hardware's private LAN IP when no
 * WebSocket is currently open, distinguishing true Wi-Fi standby from powered-off offline.
 */
export function createLanPresenceProbe({
  getConnectedCount = () => 0,
  probeIntervalMs = 30_000,
  pingImpl = null,
  onChange = null,
  onProbeResult = null,
  enabled = true,
  logger = console,
} = {}) {
  const intervalMs = Math.max(2000, Math.floor(Number(probeIntervalMs) || 30_000));
  let lastHardwareIp = '';
  let hardwareReachable = null;
  let hardwareReachableCheckedAt = '';
  let probing = false;
  let timer = null;

  function notifyChange() {
    if (typeof onChange === 'function') {
      try { onChange(getState()); } catch { /* ignore */ }
    }
  }

  function recordHardwareIp(remoteAddress) {
    const ip = extractPrivateIpv4(remoteAddress);
    if (!ip) return '';
    const prev = hardwareReachable;
    lastHardwareIp = ip;
    hardwareReachable = true;
    hardwareReachableCheckedAt = new Date().toISOString();
    if (prev !== true) notifyChange();
    return ip;
  }

  async function probeNow() {
    if (!enabled) return getState();
    if (Number(getConnectedCount()) > 0) {
      const prev = hardwareReachable;
      hardwareReachable = true;
      hardwareReachableCheckedAt = new Date().toISOString();
      if (prev !== true) notifyChange();
      return getState();
    }
    if (!lastHardwareIp || probing) return getState();
    probing = true;
    const targetIp = lastHardwareIp;
    let changed = false;
    try {
      const raw = typeof pingImpl === 'function' ? await pingImpl(targetIp) : await pingPrivateIpDetailed(targetIp);
      const ok = typeof raw === 'object' && raw !== null ? Boolean(raw.ok) : Boolean(raw);
      const rttMs = typeof raw === 'object' && raw !== null && Number.isFinite(Number(raw.rttMs)) ? Math.round(Number(raw.rttMs)) : null;
      if (typeof onProbeResult === 'function') {
        try { onProbeResult({ ok, rttMs, ip: targetIp }); } catch { /* ignore */ }
      }
      const prev = hardwareReachable;
      if (Number(getConnectedCount()) > 0) {
        hardwareReachable = true;
      } else if (lastHardwareIp === targetIp) {
        hardwareReachable = ok;
      }
      hardwareReachableCheckedAt = new Date().toISOString();
      changed = hardwareReachable !== prev;
    } catch (err) {
      logger?.warn?.(`[lan-presence] probe failed for ${targetIp}: ${err?.message || err}`);
    } finally {
      probing = false;
    }
    if (changed) notifyChange();
    return getState();
  }

  function start() {
    if (!enabled || timer) return;
    timer = setInterval(() => { void probeNow(); }, intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function getState() {
    const connected = Number(getConnectedCount()) > 0;
    return {
      hardwareReachable: connected ? true : hardwareReachable,
      hardwareReachableCheckedAt,
      lastHardwareIp,
    };
  }

  return { recordHardwareIp, probeNow, start, stop, getState };
}
