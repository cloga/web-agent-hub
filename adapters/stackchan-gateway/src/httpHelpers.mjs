import crypto from 'node:crypto';
import { STAGE_CSP, renderStageHtml, renderStageCss, renderStageJs } from './stagePage.mjs';
import fs from 'node:fs';
import { buildOtaFirmwarePayload } from './audioCodec.mjs';

export const MAX_HTTP_BODY_BYTES = 1024 * 1024;
export const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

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

export function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function extractBearerToken(authHeader) {
  const match = typeof authHeader === 'string' ? authHeader.match(/^\s*Bearer\s+(.+?)\s*$/i) : null;
  return match ? match[1] : '';
}

export function sendJson(res, statusCode, payload, extraHeaders = null) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
  });
  res.end(body);
}

function drainOtaRequestBody(req, { maxBytes = 64 * 1024, timeoutMs = 2000 } = {}) {
  if (!req || typeof req.resume !== 'function' || req.readableEnded || req.complete) {
    return Promise.resolve({ bytes: 0, currentVersion: '' });
  }
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', finish);
      req.removeListener('close', finish);
      req.removeListener('error', finish);
      let currentVersion = '';
      if (chunks.length > 0 && total <= maxBytes) {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          currentVersion = sanitizeLogField(parsed?.application?.version || parsed?.version || '', 32);
        } catch { /* ignore non-JSON body */ }
      }
      resolve({ bytes: total, currentVersion });
    };
    const onData = (chunk) => {
      total += chunk.length;
      if (total <= maxBytes) chunks.push(chunk);
      else finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    req.on('data', onData);
    req.once('end', finish);
    req.once('close', finish);
    req.once('error', finish);
    req.resume();
  });
}

export function sendStatic(res, contentType, body, extraHeaders = null) {
  const text = String(body || '');
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text),
    'Content-Security-Policy': STAGE_CSP,
    'Cache-Control': 'no-store',
    ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
  });
  res.end(text);
}

export function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_HTTP_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('JSON body must be an object'), { statusCode: 400 }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function parseAllowedMacSet(allowedDeviceMacs) {
  return new Set(
    (Array.isArray(allowedDeviceMacs) ? allowedDeviceMacs : String(allowedDeviceMacs || '').split(','))
      .map((m) => String(m || '').trim().toLowerCase().replace(/[^0-9a-f]/g, ''))
      .filter((m) => m.length === 12),
  );
}

function isSameOriginBrowserRequest(req) {
  const origin = String(req?.headers?.origin || '').trim();
  if (!origin) return true;
  const host = String(req?.headers?.host || '').trim().toLowerCase();
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

const STAGE_SESSION_COOKIE_NAME = 'wah_stage';
const STAGE_SESSION_COOKIE_TTL_MS = 12 * 60 * 60 * 1000;

export function createStageSessionCookie(secret, { nowMs = Date.now(), ttlMs = STAGE_SESSION_COOKIE_TTL_MS, secure = false } = {}) {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) return '';
  const safeTtlMs = Math.max(60_000, Math.min(24 * 60 * 60 * 1000, Math.floor(Number(ttlMs) || STAGE_SESSION_COOKIE_TTL_MS)));
  const exp = Math.floor((nowMs + safeTtlMs) / 1000);
  const sig = crypto.createHmac('sha256', cleanSecret).update(`stage-lan:${exp}`).digest('hex').slice(0, 32);
  const maxAge = Math.max(1, Math.floor(safeTtlMs / 1000));
  return `${STAGE_SESSION_COOKIE_NAME}=${exp}.${sig}; HttpOnly; SameSite=Strict; Path=/stage; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export function verifyStageSessionCookie(req, secret, { nowMs = Date.now() } = {}) {
  const cleanSecret = String(secret || '').trim();
  const rawCookie = String(req?.headers?.cookie || '');
  if (!cleanSecret || !rawCookie) return false;
  let tokenVal = '';
  for (const part of rawCookie.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === STAGE_SESSION_COOKIE_NAME) {
      tokenVal = part.slice(eq + 1).trim();
      break;
    }
  }
  const match = tokenVal.match(/^(\d{10,12})\.([0-9a-f]{32})$/i);
  if (!match) return false;
  const exp = Number(match[1]);
  const sig = match[2].toLowerCase();
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(exp) || exp < nowSec || exp > nowSec + 24 * 60 * 60) return false;
  const expected = crypto.createHmac('sha256', cleanSecret).update(`stage-lan:${exp}`).digest('hex').slice(0, 32);
  return safeTokenEqual(sig, expected);
}

export function checkStageRequestAuth(req, url, { controlToken = '', deviceToken = '', publicBaseUrl = '' } = {}) {
  const candidate = extractBearerToken(req.headers.authorization) || String(url.searchParams.get('token') || '').trim();
  if (controlToken && safeTokenEqual(candidate, controlToken)) return true;
  if (deviceToken && safeTokenEqual(candidate, deviceToken)) return true;
  if (isDirectPrivateLanAppBinRequest(req, { publicBaseUrl }) && isSameOriginBrowserRequest(req)) {
    if (!controlToken) return true;
    return verifyStageSessionCookie(req, controlToken || deviceToken);
  }
  return false;
}

export function checkDeviceWsAuth(req, url, { deviceToken = '', controlToken = '' } = {}) {
  const candidate = extractBearerToken(req.headers.authorization)
    || String(req.headers['x-control-token'] || '').trim()
    || String(url.searchParams.get('token') || '').trim();
  if (deviceToken) {
    if (safeTokenEqual(candidate, deviceToken)) return { authenticated: true, via: 'deviceToken' };
    if (controlToken && safeTokenEqual(candidate, controlToken)) return { authenticated: true, via: 'controlToken' };
    return false;
  }
  if (controlToken && safeTokenEqual(candidate, controlToken)) {
    return { authenticated: true, via: 'controlToken' };
  }
  if (LOOPBACK_ADDRS.has(String(req.socket?.remoteAddress || '').trim())) {
    return { authenticated: true, loopback: true };
  }
  return false;
}

export function checkControlRequestAuth(req, res, { controlToken = '' } = {}) {
  if (controlToken) {
    const provided = extractBearerToken(req.headers.authorization) || String(req.headers['x-control-token'] || '').trim();
    if (!safeTokenEqual(provided, controlToken)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized control request' });
      return false;
    }
    return true;
  }
  if (!LOOPBACK_ADDRS.has(String(req.socket?.remoteAddress || '').trim())) {
    sendJson(res, 403, { ok: false, error: 'Control API requires loopback or STACKCHAN_CONTROL_TOKEN' });
    return false;
  }
  return true;
}

function sanitizeLogField(value, maxLen = 64) {
  return String(value || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen);
}

function formatClientAddr(req) {
  return sanitizeLogField(req?.socket?.remoteAddress || 'unknown', 64) || 'unknown';
}

function checkOtaRequestAuth(req, res, reqUrl, { otaToken = '', allowedMacSet = new Set(), logger = console, endpoint = '/xiaozhi/ota/' } = {}) {
  const client = formatClientAddr(req);
  if (otaToken) {
    const candidate = extractBearerToken(req.headers.authorization)
      || String(req.headers['x-ota-token'] || '').trim()
      || String(reqUrl.searchParams.get('token') || '').trim();
    if (!safeTokenEqual(candidate, otaToken)) {
      logger?.warn?.(`[stackchan-ota] ${endpoint} rejected 401 (unauthorized) from=${client}`);
      sendJson(res, 401, { ok: false, error: 'Unauthorized OTA request' });
      return false;
    }
  } else if (!isPrivateOrLoopbackAddress(req.socket?.remoteAddress)) {
    logger?.warn?.(`[stackchan-ota] ${endpoint} rejected 403 (non-private client) from=${client}`);
    sendJson(res, 403, { ok: false, error: 'OTA endpoint is restricted to loopback or private LAN clients' });
    return false;
  }
  if (allowedMacSet.size > 0) {
    const deviceMac = String(req.headers['device-id'] || '').trim().toLowerCase().replace(/[^0-9a-f]/g, '');
    if (!allowedMacSet.has(deviceMac)) {
      logger?.warn?.(`[stackchan-ota] ${endpoint} rejected 403 (mac not allowed: ${sanitizeLogField(deviceMac || 'missing', 32)}) from=${client}`);
      sendJson(res, 403, { ok: false, error: 'Device MAC is not in STACKCHAN_ALLOWED_MACS allowlist' });
      return false;
    }
  }
  return true;
}

let activeOtaDownloads = 0;

export function getActiveOtaDownloads() {
  return activeOtaDownloads;
}

function notifyOtaTransferState() {
  if (typeof process.send === 'function') {
    try { process.send({ type: 'ota_transfer_state', activeDownloads: activeOtaDownloads }); } catch { /* ignore */ }
  }
}

const OTA_DOWNLOAD_SIG_TTL_MS = 15 * 60 * 1000;

function isPrivateOrLoopbackHostname(hostname) {
  const clean = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return false;
  if (clean === 'localhost') return true;
  return isPrivateOrLoopbackAddress(clean);
}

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

function isDirectPrivateLanAppBinRequest(req, otaConfig = {}) {
  if (!isPrivateOrLoopbackAddress(req?.socket?.remoteAddress)) return false;
  if (Object.entries(req?.headers || {}).some(([k, v]) => {
    const key = String(k || '').toLowerCase();
    return (key.startsWith('x-forwarded-') || key === 'forwarded') && String(v || '').trim().length > 0;
  })) return false;
  const pubBase = String(otaConfig?.publicBaseUrl || '').trim();
  if (pubBase) {
    try {
      if (!isPrivateOrLoopbackHostname(new URL(pubBase).hostname)) return false;
    } catch { return false; }
  }
  const reqHost = String(req?.headers?.host || '').trim();
  if (reqHost) {
    try {
      if (!isPrivateOrLoopbackHostname(new URL(`http://${reqHost}`).hostname)) return false;
    } catch { return false; }
  }
  return true;
}

export function handleXiaozhiOtaAppBinRequest(req, res, reqUrl, otaConfig = {}) {
  const logger = otaConfig.logger === undefined ? console : otaConfig.logger;
  const method = String(req.method || 'GET').toUpperCase();
  const client = formatClientAddr(req);
  // xiaozhi-esp32 Ota::Upgrade() performs a plain GET without Device-Id or Authorization headers.
  // Allow direct private LAN / loopback downloads, or valid short-lived HMAC-signed URLs / otaToken on public or proxied deployments.
  const isPrivateClient = isDirectPrivateLanAppBinRequest(req, otaConfig);
  const hasValidSig = verifyOtaDownloadSignature(reqUrl, otaConfig.otaToken || '');
  if (!isPrivateClient && !hasValidSig && !checkOtaRequestAuth(req, res, reqUrl, {
    otaToken: otaConfig.otaToken || '',
    allowedMacSet: new Set(),
    logger,
    endpoint: '/xiaozhi/ota/app.bin',
  })) return;
  const cached = typeof otaConfig.getCachedFirmware === 'function' ? otaConfig.getCachedFirmware() : null;
  if (!cached?.filePath || !fs.existsSync(cached.filePath)) {
    logger?.warn?.(`[stackchan-ota] download ${method} /xiaozhi/ota/app.bin from=${client} -> 404 (no cached firmware)`);
    return sendJson(res, 404, { ok: false, error: 'No cached StackChan firmware binary available.' });
  }
  let stat;
  try {
    stat = fs.statSync(cached.filePath);
  } catch {
    logger?.warn?.(`[stackchan-ota] download ${method} /xiaozhi/ota/app.bin from=${client} -> 404 (stat failed)`);
    return sendJson(res, 404, { ok: false, error: 'Firmware binary unavailable.' });
  }
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(stat.size),
    'Cache-Control': 'no-store',
    Connection: 'close',
    'X-Firmware-Version': cached.version,
    'X-Firmware-Sha256': cached.sha256,
  });
  if (method === 'HEAD') {
    logger?.log?.(`[stackchan-ota] download HEAD /xiaozhi/ota/app.bin from=${client} v=${cached.version} size=${stat.size}`);
    res.end();
    return;
  }
  activeOtaDownloads += 1;
  notifyOtaTransferState();
  const startedAt = Date.now();
  let bytesSent = 0;
  logger?.log?.(`[stackchan-ota] download start /xiaozhi/ota/app.bin from=${client} v=${cached.version} size=${stat.size} active=${activeOtaDownloads}`);
  let released = false;
  const stream = fs.createReadStream(cached.filePath);
  const release = (outcome, detail = '') => {
    if (released) return;
    released = true;
    activeOtaDownloads = Math.max(0, activeOtaDownloads - 1);
    notifyOtaTransferState();
    const elapsedMs = Date.now() - startedAt;
    if (outcome === 'completed') {
      logger?.log?.(`[stackchan-ota] download complete /xiaozhi/ota/app.bin from=${client} v=${cached.version} bytes=${bytesSent}/${stat.size} elapsed=${elapsedMs}ms`);
    } else {
      logger?.warn?.(`[stackchan-ota] download ${outcome} /xiaozhi/ota/app.bin from=${client} v=${cached.version} bytes=${bytesSent}/${stat.size} elapsed=${elapsedMs}ms${detail ? ` err=${sanitizeLogField(detail, 120)}` : ''}`);
    }
    if (activeOtaDownloads === 0 && typeof otaConfig.onOtaDownloadIdle === 'function') otaConfig.onOtaDownloadIdle();
  };
  stream.on('data', (chunk) => { bytesSent += chunk.length; });
  res.once('finish', () => release('completed'));
  res.once('close', () => {
    if (!released) {
      stream.destroy();
      release('aborted');
    }
  });
  stream.on('error', (err) => {
    release('error', err?.message || 'read_error');
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Failed to read firmware binary.' });
    else res.destroy();
  }).pipe(res);
}

export async function handleXiaozhiOtaRequest(req, res, reqUrl, {
  otaToken = '',
  allowedMacSet = new Set(),
  publicBaseUrl = '',
  lanUrl = '',
  host = '127.0.0.1',
  port = 18790,
  deviceToken = '',
  version = '0.1.0',
  firmwareVersion = '',
  firmwareUrl = '',
  firmwareForce = false,
  getCachedFirmware = null,
  getRelayRouting = null,
  onStandbyOtaRedirect = null,
  logger = console,
} = {}) {
  if (!checkOtaRequestAuth(req, res, reqUrl, { otaToken, allowedMacSet, logger, endpoint: '/xiaozhi/ota/' })) return;
  const method = String(req.method || 'GET').toUpperCase();
  const bodyMeta = method === 'POST' ? await drainOtaRequestBody(req) : { bytes: 0, currentVersion: '' };
  const routing = typeof getRelayRouting === 'function' ? getRelayRouting() : null;
  if (routing?.otaStandby === true) {
    if (typeof onStandbyOtaRedirect === 'function') onStandbyOtaRedirect();
    const client = formatClientAddr(req);
    const deviceId = sanitizeLogField(req.headers['device-id'] || '', 32);
    const targetTag = sanitizeLogField(routing.selectedRelayHostId || routing.selectedRelayDeviceId || routing.relayMode || 'primary', 64);
    logger?.log?.(`[stackchan-ota] standby 503 ${method} /xiaozhi/ota/ from=${client}${deviceId ? ` device=${deviceId}` : ''} -> fallback to primary OTA (selected=${targetTag})`);
    return sendJson(res, 503, {
      ok: false,
      standby: true,
      error: 'Relay is in standby mode; fall back to primary OTA router.',
      relayMode: routing.relayMode || 'lan',
      selectedRelayHostId: routing.selectedRelayHostId || '',
    }, { 'Cache-Control': 'no-store', Connection: 'close' });
  }
  let wsUrl = '';
  let httpOrigin = '';
  if (publicBaseUrl) {
    try {
      const parsedPublic = new URL(publicBaseUrl);
      if (parsedPublic.host && ['https:', 'http:', 'wss:', 'ws:'].includes(parsedPublic.protocol)) {
        const wsProto = (parsedPublic.protocol === 'https:' || parsedPublic.protocol === 'wss:') ? 'wss' : 'ws';
        const httpProto = wsProto === 'wss' ? 'https' : 'http';
        const basePath = parsedPublic.pathname.replace(/\/+$/, '');
        wsUrl = `${wsProto}://${parsedPublic.host}${basePath}/ws`;
        httpOrigin = `${httpProto}://${parsedPublic.host}${basePath}`;
      }
    } catch { /* fall back to request host */ }
  }
  if (!wsUrl) {
    const https = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
    const reqHost = String(req.headers.host || '').trim();
    const parsedLan = !reqHost && lanUrl ? new URL(lanUrl) : null;
    const wsProto = https || parsedLan?.protocol === 'https:' ? 'wss' : 'ws';
    const httpProto = wsProto === 'wss' ? 'https' : 'http';
    const resolvedHost = reqHost || parsedLan?.host || `${host}:${port}`;
    wsUrl = `${wsProto}://${resolvedHost}/ws`;
    httpOrigin = `${httpProto}://${resolvedHost}`;
  }
  let effFwVersion = firmwareVersion;
  let effFwUrl = firmwareUrl;
  if (!effFwUrl && typeof getCachedFirmware === 'function') {
    const cached = getCachedFirmware();
    if (cached?.version && cached?.filePath && httpOrigin) {
      effFwVersion = cached.version;
      let needsSig = !isDirectPrivateLanAppBinRequest(req, { publicBaseUrl });
      if (!needsSig) {
        try { needsSig = !isPrivateOrLoopbackHostname(new URL(httpOrigin).hostname); } catch { /* ignore */ }
      }
      const sigQuery = otaToken && needsSig ? signOtaDownloadParams(otaToken) : '';
      effFwUrl = `${httpOrigin}/xiaozhi/ota/app.bin${sigQuery ? `?${sigQuery}` : ''}`;
    }
  }
  const firmware = buildOtaFirmwarePayload({ version, firmwareVersion: effFwVersion, firmwareUrl: effFwUrl, firmwareForce });
  const client = formatClientAddr(req);
  const deviceId = sanitizeLogField(req.headers['device-id'] || '', 32);
  const curTag = bodyMeta.currentVersion ? ` cur=${bodyMeta.currentVersion}` : '';
  const bodyTag = method === 'POST' && bodyMeta.bytes > 0 ? ` reqBytes=${bodyMeta.bytes}` : '';
  const loggedUrl = firmware.url ? firmware.url.split('?')[0] : '';
  logger?.log?.(`[stackchan-ota] check ${method} /xiaozhi/ota/ from=${client}${deviceId ? ` device=${deviceId}` : ''}${curTag}${bodyTag} -> fw=${firmware.version}${loggedUrl ? ` url=${loggedUrl}` : ''}`);
  return sendJson(res, 200, {
    websocket: { url: wsUrl, token: deviceToken },
    server_time: { timestamp: Date.now(), timezone_offset: -new Date().getTimezoneOffset() },
    firmware,
  }, { 'Cache-Control': 'no-store', Connection: 'close' });
}

function readRawBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', (err) => { if (!settled) { settled = true; reject(err); } });
  });
}

function extractJpegFromUpload(rawBuf, contentType = '') {
  if (!rawBuf || rawBuf.length < 4) return null;
  if (rawBuf[0] === 0xff && rawBuf[1] === 0xd8) return rawBuf;
  const boundaryMatch = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (boundaryMatch) {
    const boundary = Buffer.from(`--${boundaryMatch[1] || boundaryMatch[2]}`, 'utf8');
    let pos = rawBuf.indexOf(boundary);
    while (pos >= 0) {
      const nextPos = rawBuf.indexOf(boundary, pos + boundary.length);
      if (nextPos < 0) break;
      const part = rawBuf.subarray(pos + boundary.length, nextPos);
      let sepIdx = part.indexOf(Buffer.from('\r\n\r\n'));
      let sepLen = 4;
      if (sepIdx < 0) {
        sepIdx = part.indexOf(Buffer.from('\n\n'));
        sepLen = 2;
      }
      if (sepIdx >= 0) {
        let body = part.subarray(sepIdx + sepLen);
        if (body.length >= 2 && body[body.length - 2] === 0x0d && body[body.length - 1] === 0x0a) {
          body = body.subarray(0, body.length - 2);
        } else if (body.length >= 1 && body[body.length - 1] === 0x0a) {
          body = body.subarray(0, body.length - 1);
        }
        if (body.length >= 4 && body[0] === 0xff && body[1] === 0xd8) return Buffer.from(body);
      }
      pos = nextPos;
    }
  }
  // Fallback: locate embedded JPEG SOI (FF D8 FF) .. EOI (FF D9) in non-standard firmware multipart bodies
  const soi = rawBuf.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
  if (soi >= 0) {
    const eoi = rawBuf.lastIndexOf(Buffer.from([0xff, 0xd9]));
    if (eoi > soi + 4) return Buffer.from(rawBuf.subarray(soi, eoi + 2));
  }
  return null;
}

export function createRelayHandoffController({
  devices,
  rebootDevice,
  isBusy = () => false,
  postTurnDelayMs = 800,
  pendingTtlMs = 10 * 60 * 1000,
  logger = console,
} = {}) {
  let relayRouting = { selected: true, otaStandby: false, relayMode: 'lan', tier: '', selectedRelayDeviceId: '', selectedRelayHostId: '' };
  let pendingUntil = 0;
  let timer = null;
  let stopped = false;

  const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
  const clearPending = () => { pendingUntil = 0; clearTimer(); };

  const tryReboot = (reason = 'handoff') => {
    if (stopped || pendingUntil <= Date.now() || relayRouting.selected !== false) { clearPending(); return 0; }
    if (getActiveOtaDownloads() > 0 || isBusy()) return 0;
    const eligible = Array.from(devices?.values?.() || []).filter(
      (d) => d?.conn?.readyState === 'open' && d.mcpSupported && !d.listening && !d.activeTurnAbort,
    );
    if (eligible.length === 0) return 0;
    clearPending();
    let count = 0;
    for (const dev of eligible) if (typeof rebootDevice === 'function' && rebootDevice(dev)) count += 1;
    if (count > 0) logger?.log?.(`[stackchan-relay] triggered one-shot MCP self.reboot for relay handoff (reason=${reason}, devices=${count})`);
    return count;
  };

  const schedulePostTurn = (reason = 'post_turn') => {
    if (stopped || pendingUntil <= Date.now() || relayRouting.selected !== false) return;
    const delay = Math.max(0, Number(postTurnDelayMs) || 0);
    if (delay === 0) { tryReboot(reason); return; }
    clearTimer();
    timer = setTimeout(() => { timer = null; tryReboot(reason); }, delay);
    timer.unref?.();
  };

  const setRelayRouting = (next = {}, { triggerHandoffReboot = false } = {}) => {
    if (next && typeof next === 'object') {
      const nextStandby = Boolean(next.otaStandby);
      if (nextStandby !== relayRouting.otaStandby) {
        logger?.log?.(`[stackchan-relay] OTA routing state -> ${nextStandby ? 'standby (503)' : 'active (200)'} (mode=${next.relayMode || 'lan'}, selected=${next.selectedRelayHostId || next.selectedRelayDeviceId || next.tier || 'self'})`);
      }
      relayRouting = {
        selected: next.selected !== false,
        otaStandby: nextStandby,
        relayMode: next.relayMode === 'cloud' ? 'cloud' : 'lan',
        tier: String(next.tier || '').trim().slice(0, 40),
        selectedRelayDeviceId: String(next.selectedRelayDeviceId || '').trim().slice(0, 80),
        selectedRelayHostId: String(next.selectedRelayHostId || '').trim().slice(0, 80),
      };
    }
    if (relayRouting.selected !== false) clearPending();
    let rebootedDevices = 0;
    if (triggerHandoffReboot && relayRouting.selected === false) {
      pendingUntil = Date.now() + Math.max(1000, Number(pendingTtlMs) || 10 * 60 * 1000);
      rebootedDevices = tryReboot('set_relay_mode');
    }
    return { ok: true, ...relayRouting, rebootedDevices, handoffPending: pendingUntil > Date.now() };
  };

  return {
    getState: () => ({ ...relayRouting }),
    isPending: () => pendingUntil > Date.now(),
    setRelayRouting,
    schedulePostTurn,
    clearPending,
    stop: () => { stopped = true; clearPending(); },
  };
}

export function createGatewayHttpHandler({
  getStatus,
  getPipelineMode,
  setPipelineMode,
  setDevicePipelineMode,
  pipelineModes,
  sessionRouter,
  werewolf,
  bindWerewolf,
  unbindWerewolf,
  homework = null,
  stage,
  speak,
  setSpeechProvider,
  capturePhoto,
  emoteMove,
  moveHead,
  setLed,
  speakerProfiles = null,
  asrTelemetry = null,
  e2eTelemetry = null,
  cameraStream = null,
  onVisionUpload,
  checkStageAuth,
  checkControlAuth,
  stageAuthOpts = null,
  otaConfig,
}) {
  return async function handleHttpRequest(req, res) {
    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/', 'http://localhost');
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Bad Request' });
    }
    const { pathname } = reqUrl;
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET' && (pathname === '/health' || pathname === '/healthz')) return sendJson(res, 200, getStatus());

    if ((method === 'GET' || method === 'POST') && (pathname === '/xiaozhi/ota' || pathname === '/xiaozhi/ota/')) {
      return handleXiaozhiOtaRequest(req, res, reqUrl, otaConfig);
    }
    if ((method === 'GET' || method === 'HEAD') && pathname === '/xiaozhi/ota/app.bin') {
      return handleXiaozhiOtaAppBinRequest(req, res, reqUrl, otaConfig);
    }

    if (method === 'POST' && (pathname === '/vision/explain' || pathname === '/vision/explain/')) {
      const { deviceToken = '' } = otaConfig || {};
      const authed = deviceToken
        ? safeTokenEqual(extractBearerToken(req.headers.authorization) || String(reqUrl.searchParams.get('token') || '').trim(), deviceToken)
        : LOOPBACK_ADDRS.has(String(req.socket?.remoteAddress || '').trim());
      if (!authed) return sendJson(res, 401, { success: false, message: 'Unauthorized vision upload' });
      try {
        const rawBuf = await readRawBody(req);
        const jpeg = extractJpegFromUpload(rawBuf, req.headers['content-type'] || '');
        if (!jpeg) return sendJson(res, 400, { success: false, message: 'Valid JPEG image is required.' });
        if (typeof onVisionUpload === 'function') onVisionUpload(jpeg, { isStreamFrame: String(req.headers['x-stream-frame'] || '') === '1', deviceId: sanitizeLogField(req.headers['device-id'] || 'mcp-camera', 64) });
        return sendJson(res, 200, { success: true, text: '已捕获实时画面并同步。', bytes: jpeg.length });
      } catch (err) {
        return sendJson(res, 400, { success: false, message: err?.message || 'Upload failed' });
      }
    }

    if (method === 'GET' && pathname === '/stage') {
      const sSecret = String(stageAuthOpts?.controlToken || stageAuthOpts?.deviceToken || '').trim();
      const pubBase = String(stageAuthOpts?.publicBaseUrl || otaConfig?.publicBaseUrl || '').trim();
      const cookie = sSecret && isDirectPrivateLanAppBinRequest(req, { publicBaseUrl: pubBase })
        ? createStageSessionCookie(sSecret, { secure: Boolean(req.socket?.encrypted) })
        : '';
      return sendStatic(res, 'text/html; charset=utf-8', renderStageHtml(), cookie ? { 'Set-Cookie': cookie } : null);
    }
    if (method === 'GET' && pathname === '/stage/styles.css') return sendStatic(res, 'text/css; charset=utf-8', renderStageCss());
    if (method === 'GET' && pathname === '/stage/app.js') return sendStatic(res, 'application/javascript; charset=utf-8', renderStageJs());
    if (method === 'GET' && pathname === '/stage/camera.mjpeg' && cameraStream) {
      return checkStageAuth(req, reqUrl) ? cameraStream.attachMjpegResponse(req, res) : sendJson(res, 401, { ok: false, error: 'Unauthorized stage camera request' });
    }
    if ((method === 'GET' || method === 'HEAD') && pathname === '/stage/camera/latest.jpg' && cameraStream) {
      return checkStageAuth(req, reqUrl) ? cameraStream.serveLatestSnapshot(req, res) : sendJson(res, 401, { ok: false, error: 'Unauthorized stage camera request' });
    }
    if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/stage/media/')) {
      if (!checkStageAuth(req, reqUrl)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized stage media request' });
      }
      let filename;
      try {
        filename = decodeURIComponent(pathname.slice('/stage/media/'.length));
      } catch {
        return sendJson(res, 400, { ok: false, error: 'Invalid media filename' });
      }
      return stage.serveMediaFile(filename, req, res);
    }

    if (pathname.startsWith('/control/')) {
      if (!checkControlAuth(req, res)) return;
      try {
        if (method === 'GET' && pathname === '/control/session') return sendJson(res, 200, sessionRouter.getActiveSession());
        if (method === 'GET' && pathname === '/control/mode') return sendJson(res, 200, { ok: true, mode: getPipelineMode(), modes: pipelineModes });
        if (method === 'GET' && pathname === '/control/werewolf') return sendJson(res, 200, werewolf.getState());
        if (method === 'GET' && pathname === '/control/stage') return sendJson(res, 200, stage.getState());
        if (pathname.startsWith('/control/homework') && homework?.handleHttpControl) {
          const body = method === 'POST' ? await readJsonBody(req) : undefined;
          const hw = await homework.handleHttpControl(method, pathname, body);
          if (hw?.handled) return sendJson(res, hw.result?.ok === false ? 400 : 200, hw.result);
        }
        if (method === 'GET' && pathname === '/control/telemetry/asr') {
          const limit = Number(reqUrl.searchParams.get('limit') || 50);
          return sendJson(res, 200, asrTelemetry
            ? { ok: true, summary: asrTelemetry.getSummary(), recent: asrTelemetry.getRecent(limit) }
            : { ok: true, summary: null, recent: [] });
        }
        if (method === 'GET' && pathname === '/control/telemetry/e2e') {
          const limit = Number(reqUrl.searchParams.get('limit') || 50);
          return sendJson(res, 200, e2eTelemetry
            ? { ok: true, summary: e2eTelemetry.getSummary(), recent: e2eTelemetry.getRecent(limit) }
            : { ok: true, summary: null, recent: [] });
        }
        if (method === 'GET' && pathname === '/control/voiceprints') {
          const info = typeof speakerProfiles?.getInfo === 'function' ? speakerProfiles.getInfo() : {};
          return sendJson(res, 200, speakerProfiles
            ? { ok: true, backend: info.backend || 'spectral', minScore: info.minScore, gatePolicy: speakerProfiles.getGatePolicy(), profiles: speakerProfiles.listProfiles() }
            : { ok: true, backend: 'off', gatePolicy: 'off', profiles: [] });
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const handlers = {
            '/control/session': () => sessionRouter.bindSession(body.sessionId, { alias: body.alias || '', reason: body.reason || 'control_api' }),
            '/control/aliases': () => sessionRouter.setAlias(body.alias, body.sessionId),
            '/control/mode': () => (
              body.deviceId !== undefined && body.deviceId !== null && String(body.deviceId).trim() !== '' && typeof setDevicePipelineMode === 'function'
                ? setDevicePipelineMode(String(body.deviceId).trim(), body.mode)
                : setPipelineMode(body.mode)
            ),
            '/control/speak': () => speak(body),
            '/control/move-head': () => (typeof moveHead === 'function' ? moveHead(body) : { ok: false, error: 'Unsupported' }),
            '/control/led': () => (typeof setLed === 'function' ? setLed(body) : { ok: false, error: 'Unsupported' }),
            '/control/speech': () => setSpeechProvider(body.provider),
            '/control/photo': () => capturePhoto(body),
            '/control/emote': () => emoteMove(body),
            '/control/voiceprints': () => {
              if (!speakerProfiles) return { ok: false, error: 'Speaker profiles unsupported.' };
              if (body.action === 'clear') {
                const r = speakerProfiles.clearProfiles();
                return { ok: true, ...(r && typeof r === 'object' ? r : {}), gatePolicy: speakerProfiles.getGatePolicy(), profiles: speakerProfiles.listProfiles() };
              }
              if (body.action === 'delete') {
                const r = speakerProfiles.deleteProfile(body.name || body.id || '');
                return { ...(r && typeof r === 'object' ? r : { ok: Boolean(r) }), gatePolicy: speakerProfiles.getGatePolicy(), profiles: speakerProfiles.listProfiles() };
              }
              if (body.gatePolicy !== undefined) {
                try {
                  const r = speakerProfiles.setGatePolicy(body.gatePolicy);
                  return { ...(r && typeof r === 'object' ? r : { ok: true }), gatePolicy: speakerProfiles.getGatePolicy(), profiles: speakerProfiles.listProfiles() };
                } catch (err) {
                  return { ok: false, error: err?.message || 'Invalid gatePolicy.' };
                }
              }
              return { ok: false, error: 'Expected gatePolicy or action (delete|clear).' };
            },
            '/control/werewolf/bind': () => (bindWerewolf || werewolf.bindGame)(body.gameId, {
              autoStep: body.autoStep,
              seedExisting: body.seedExisting,
              preferHubTts: body.preferHubTts,
            }),
            '/control/werewolf/unbind': () => unbindWerewolf(),
            '/control/werewolf/step': () => werewolf.stepNow(),
            '/control/stage/show': () => stage.show(body),
            '/control/stage/control': () => stage.control(body),
            '/control/camera/stream': () => (cameraStream ? cameraStream.setDesiredStreaming(body.enabled, { intervalMs: body.intervalMs, quality: body.quality, manual: Boolean(body.enabled), reason: 'control_api' }) : { ok: false, error: 'Camera stream unsupported.' }),
          };
          if (Object.prototype.hasOwnProperty.call(handlers, pathname)) {
            const result = await handlers[pathname]();
            return sendJson(res, result.ok ? 200 : 400, result);
          }
        }
      } catch (err) {
        return sendJson(res, err?.statusCode || 500, { ok: false, error: err?.message || 'Internal Error' });
      }
    }
    sendJson(res, 404, { ok: false, error: 'Not Found' });
  };
}
