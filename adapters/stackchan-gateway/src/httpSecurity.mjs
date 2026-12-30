import crypto from 'node:crypto';
import net from 'node:net';

export const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
export const PROXY_AUTH_HEADER = 'x-stackchan-proxy-auth';
export const PROXY_CLIENT_IP_HEADER = 'x-stackchan-client-ip';

export function resolveClientRemoteAddress(req, { proxySecret = process.env.STACKCHAN_PROXY_SECRET || '' } = {}) {
  const rawAddr = String(req?.socket?.remoteAddress || '').trim();
  const secret = String(proxySecret || '').trim();
  if (!secret || secret.length < 16 || !LOOPBACK_ADDRS.has(rawAddr)) {
    return rawAddr;
  }
  const providedAuth = String(req?.headers?.[PROXY_AUTH_HEADER] || '').trim();
  if (!providedAuth || !safeTokenEqual(providedAuth, secret)) {
    return rawAddr;
  }
  const forwardedIp = String(req?.headers?.[PROXY_CLIENT_IP_HEADER] || '').trim();
  if (!forwardedIp) return '';
  const bare = forwardedIp.toLowerCase().startsWith('::ffff:') ? forwardedIp.slice(7) : forwardedIp;
  return net.isIP(bare) > 0 ? forwardedIp : '';
}

const CLIENT_PROXY_HEADERS = new Set([
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-port',
  'forwarded',
  'cf-connecting-ip',
  'cf-ray',
  'cf-visitor',
  'true-client-ip',
  'x-real-ip',
]);

export function isPrivateOrLoopbackAddress(remoteAddress) {
  let addr = String(remoteAddress || '').trim().toLowerCase();
  if (addr.startsWith('::ffff:')) addr = addr.slice(7);
  if (addr === '::1') return true;
  const parts = addr.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!parts) return false;
  const octets = parts.slice(1).map(Number);
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

const STRICT_DNS_OR_IPV4_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const STRICT_IPV6_BRACKET_RE = /^\[[0-9a-f:]+\]$/i;

export function isPrivateOrLoopbackHostname(hostname) {
  const clean = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return false;
  if (isPrivateOrLoopbackAddress(clean)) return true;
  if (!STRICT_DNS_OR_IPV4_RE.test(clean)) return false;
  return clean === 'localhost' || clean.endsWith('.local') || clean.endsWith('.lan') || clean.endsWith('.home.arpa');
}

export function parseHostHeader(rawHost) {
  const clean = String(rawHost || '').trim();
  if (!clean || /[\s/?#@\\,;$`'"<>]/.test(clean)) return null;
  if (/:0$/.test(clean)) return null;
  try {
    const parsed = new URL(`http://${clean}`);
    if (!parsed.host || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return null;
    }
    if (parsed.port === '0') return null;
    const rawHostname = parsed.hostname;
    const isValidHost = rawHostname.startsWith('[')
      ? STRICT_IPV6_BRACKET_RE.test(rawHostname)
      : STRICT_DNS_OR_IPV4_RE.test(rawHostname);
    if (!isValidHost) return null;
    const normalizedInput = clean.toLowerCase();
    const parsedHostLower = parsed.host.toLowerCase();
    // Node strips explicit default :80 from parsed.host on http:// URLs; allow matching either form cleanly.
    const matchesHost = parsedHostLower === normalizedInput
      || (normalizedInput.endsWith(':80') && `${parsedHostLower}:80` === normalizedInput);
    if (!matchesHost) return null;
    const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/g, '');
    return { host: parsed.host, hostname };
  } catch {
    return null;
  }
}

export function hasReverseProxyHeaders(req, { includeProtoOnly = true } = {}) {
  return Object.entries(req?.headers || {}).some(([k, v]) => {
    const key = String(k || '').toLowerCase();
    if (String(v || '').trim().length === 0) return false;
    if (CLIENT_PROXY_HEADERS.has(key)) return true;
    return key.startsWith('x-forwarded-') && (includeProtoOnly || key !== 'x-forwarded-proto');
  });
}

export function hasOnlyPrivateOrLoopbackHostHeader(req) {
  const rawHost = String(req?.headers?.host || '').trim();
  if (!rawHost) return true;
  const parsed = parseHostHeader(rawHost);
  if (!parsed) return false;
  return isPrivateOrLoopbackHostname(parsed.hostname);
}

export function isDirectLoopbackRequest(req) {
  return LOOPBACK_ADDRS.has(resolveClientRemoteAddress(req))
    && !hasReverseProxyHeaders(req)
    && hasOnlyPrivateOrLoopbackHostHeader(req);
}

export function isDirectPrivateLanRequest(req, { allowProtoOnlyHeader = false } = {}) {
  const remoteAddress = resolveClientRemoteAddress(req);
  if (!isPrivateOrLoopbackAddress(remoteAddress) || !hasOnlyPrivateOrLoopbackHostHeader(req)) {
    return false;
  }
  if (!hasReverseProxyHeaders(req)) return true;
  if (!allowProtoOnlyHeader || LOOPBACK_ADDRS.has(remoteAddress)) return false;
  const parsedHost = parseHostHeader(req?.headers?.host);
  if (!parsedHost || !parsedHost.hostname.endsWith('.local')) return false;
  return !hasReverseProxyHeaders(req, { includeProtoOnly: false });
}

export function isPublicOrProxiedRequest(req) {
  return !isDirectPrivateLanRequest(req);
}

export function isRequestHttps(req) {
  if (req?.socket?.encrypted === true) return true;
  const xfp = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (xfp === 'https') return true;
  const cfVisitor = String(req?.headers?.['cf-visitor'] || '').trim();
  if (cfVisitor) {
    try {
      const parsed = JSON.parse(cfVisitor);
      if (String(parsed?.scheme || '').trim().toLowerCase() === 'https') return true;
    } catch { /* ignore malformed cf-visitor */ }
  }
  const fwd = String(req?.headers?.forwarded || '');
  if (fwd && /(?:^|[;,\s])proto\s*=\s*"?https"?(?=[;,\s]|$)/i.test(fwd)) return true;
  return false;
}

function isLoopbackOrUnspecifiedHostname(hostname) {
  const clean = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return !clean || clean === 'localhost' || clean === '::1' || clean === '0.0.0.0' || clean === '::' || clean.startsWith('127.');
}

function resolveValidPort(raw) {
  const num = Number(raw);
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? String(num) : '';
}

function resolveLanFallbackPort({ req, fallback = '', lanUrl = '', externalPort = 0, hostname = '' } = {}) {
  if (lanUrl) {
    try {
      const p = resolveValidPort(new URL(lanUrl).port);
      if (p) return p;
    } catch { /* ignore malformed lanUrl */ }
  }
  const ext = resolveValidPort(externalPort);
  if (ext) return ext;
  if (fallback) {
    try {
      const fbUrl = new URL(fallback);
      if (fbUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '') === hostname) {
        const p = resolveValidPort(fbUrl.port);
        if (p) return p;
      }
    } catch { /* ignore malformed fallback */ }
  }
  const viaEdgeProxy = Boolean(String(req?.headers?.[PROXY_AUTH_HEADER] || '').trim());
  if (!viaEdgeProxy) {
    const localPort = resolveValidPort(req?.socket?.localPort);
    if (localPort) return localPort;
  }
  return '';
}

function hasExplicitHostPort(rawHost) {
  const clean = String(rawHost || '').trim();
  if (!clean) return false;
  if (clean.startsWith('[')) return /\]:\d+$/.test(clean);
  return /:\d+$/.test(clean);
}

export function resolveDeviceVisionUrl(req, fallbackVisionUrl = '', { lanUrl = '', externalPort = 0 } = {}) {
  const fallback = String(fallbackVisionUrl || '').trim();
  const parsedHost = parseHostHeader(req?.headers?.host);
  if (parsedHost && !isLoopbackOrUnspecifiedHostname(parsedHost.hostname)) {
    const proto = isRequestHttps(req) ? 'https' : 'http';
    let effectiveHost = new URL(`${proto}://${parsedHost.host}`).host;
    // Some ESP32 WebSocket clients (e.g. 78/esp-ml307 web_socket.cc) omit non-80 :port in Host header on direct LAN connections.
    if (!hasExplicitHostPort(req?.headers?.host) && proto === 'http' && isDirectPrivateLanRequest(req)) {
      const lanPort = resolveLanFallbackPort({ req, fallback, lanUrl, externalPort, hostname: parsedHost.hostname });
      if (lanPort && lanPort !== '80') effectiveHost = `${effectiveHost}:${lanPort}`;
    }
    if (fallback) {
      try {
        const fbUrl = new URL(fallback);
        if ((fbUrl.protocol === 'http:' || fbUrl.protocol === 'https:') && fbUrl.host.toLowerCase() === effectiveHost.toLowerCase()) {
          const finalProto = proto === 'https' || fbUrl.protocol === 'https:' ? 'https:' : 'http:';
          return `${finalProto}//${effectiveHost}${fbUrl.pathname}`;
        }
      } catch { /* ignore malformed fallback */ }
    }
    return `${proto}://${effectiveHost}/vision/explain`;
  }
  return fallback;
}

export function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const OTA_DOWNLOAD_SIG_TTL_MS = 15 * 60 * 1000;

export function signOtaDownloadParams(otaToken, { nowMs = Date.now(), ttlMs = OTA_DOWNLOAD_SIG_TTL_MS } = {}) {
  if (typeof otaToken !== 'string' || !otaToken) return '';
  const exp = Math.floor((nowMs + ttlMs) / 1000);
  const sig = crypto.createHmac('sha256', otaToken).update(`ota-app-bin:${exp}`).digest('hex').slice(0, 32);
  return `exp=${exp}&sig=${sig}`;
}

export function verifyOtaDownloadSignature(reqUrl, otaToken, { nowMs = Date.now() } = {}) {
  if (!reqUrl || typeof otaToken !== 'string' || !otaToken) return false;
  const rawExp = String(reqUrl.searchParams.get('exp') || '').trim();
  const sig = String(reqUrl.searchParams.get('sig') || '').trim().toLowerCase();
  if (!/^\d{10,12}$/.test(rawExp) || !/^[0-9a-f]{32}$/.test(sig)) return false;
  const exp = Number(rawExp);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(exp) || exp < nowSec || exp > nowSec + 24 * 60 * 60) return false;
  const expected = crypto.createHmac('sha256', otaToken).update(`ota-app-bin:${exp}`).digest('hex').slice(0, 32);
  return safeTokenEqual(sig, expected);
}
