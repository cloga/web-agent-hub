import crypto from 'node:crypto';
import { STAGE_CSP, renderStageHtml, renderStageCss, renderStageJs } from './stagePage.mjs';
import fs from 'node:fs';
import { buildOtaFirmwarePayload } from './audioCodec.mjs';
import { redactLogText } from './logRing.mjs';
import { handleControlVoiceprints } from './speakerProfile.mjs';
import { parseVisionUpload } from './visionUpload.mjs';
import { DEVICE_STATE_CONTROL_PATHS } from './supervisorDrain.mjs';
import {
  LOOPBACK_ADDRS, isPrivateOrLoopbackAddress, isPrivateOrLoopbackHostname, parseHostHeader,
  hasReverseProxyHeaders, isDirectLoopbackRequest, isDirectPrivateLanRequest, isPublicOrProxiedRequest,
  isRequestHttps, resolveClientRemoteAddress, resolveDeviceVisionUrl, safeTokenEqual,
  signOtaDownloadParams, verifyOtaDownloadSignature,
} from './httpSecurity.mjs';

export const MAX_HTTP_BODY_BYTES = 1024 * 1024;
export {
  LOOPBACK_ADDRS, isPrivateOrLoopbackAddress, isPrivateOrLoopbackHostname, hasReverseProxyHeaders,
  isDirectLoopbackRequest, isDirectPrivateLanRequest, isPublicOrProxiedRequest, isRequestHttps,
  resolveClientRemoteAddress, resolveDeviceVisionUrl, safeTokenEqual, signOtaDownloadParams, verifyOtaDownloadSignature,
};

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
    return Promise.resolve({ bytes: 0, currentVersion: '', parsed: null });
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
      let parsed = null;
      if (chunks.length > 0 && total <= maxBytes) {
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          currentVersion = sanitizeLogField(parsed?.application?.version || parsed?.version || '', 32);
        } catch { /* ignore non-JSON body */ }
      }
      resolve({ bytes: total, currentVersion, parsed });
    };
    const onData = (chunk) => {
      total += chunk.length;
      if (total <= maxBytes) chunks.push(chunk);
      else finish();
    };
    const timer = setTimeout(finish, timeoutMs);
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

export function checkStageRequestAuth(req, url, { controlToken = '', deviceToken = '', publicBaseUrl = '', lanUrl = '' } = {}) {
  const candidate = extractBearerToken(req.headers.authorization) || String(url.searchParams.get('token') || '').trim();
  if (controlToken && safeTokenEqual(candidate, controlToken)) return true;
  if (deviceToken && safeTokenEqual(candidate, deviceToken)) return true;
  if (isDirectPrivateLanAppBinRequest(req, { publicBaseUrl, lanUrl }) && isSameOriginBrowserRequest(req)) {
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
  if (isDirectLoopbackRequest(req)) {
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
  if (!isDirectLoopbackRequest(req)) {
    sendJson(res, 403, { ok: false, error: 'Control API requires loopback or STACKCHAN_CONTROL_TOKEN' });
    return false;
  }
  return true;
}

function sanitizeLogField(value, maxLen = 64) {
  return String(value || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen);
}

function formatClientAddr(req) {
  return sanitizeLogField(resolveClientRemoteAddress(req) || 'unknown', 64) || 'unknown';
}

function checkOtaRequestAuth(req, res, reqUrl, {
  otaToken = '',
  allowedMacSet = new Set(),
  logger = console,
  endpoint = '/xiaozhi/ota/',
  allowDirectPrivateLanWithoutToken = true,
} = {}) {
  const client = formatClientAddr(req);
  const isDirectLan = isDirectPrivateLanRequest(req, { allowProtoOnlyHeader: true });
  if (otaToken) {
    const candidate = extractBearerToken(req.headers.authorization)
      || String(req.headers['x-ota-token'] || '').trim()
      || String(reqUrl.searchParams.get('token') || '').trim();
    const tokenOk = safeTokenEqual(candidate, otaToken);
    // ESP32 firmware Ota::CheckVersion() and Hub lan_ota_url do not send STACKCHAN_OTA_TOKEN.
    // Allow tokenless direct private-LAN checks while still rejecting wrong tokens and all proxied/public requests.
    if (!tokenOk && !(allowDirectPrivateLanWithoutToken && isDirectLan && !candidate)) {
      logger?.warn?.(`[stackchan-ota] ${endpoint} rejected 401 (unauthorized) from=${client}`);
      sendJson(res, 401, { ok: false, error: 'Unauthorized OTA request' });
      return false;
    }
  } else if (!isDirectLan) {
    logger?.warn?.(`[stackchan-ota] ${endpoint} rejected 403 (non-private or proxied client) from=${client}`);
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

function isPrivateLanHostUrl(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return false;
  try {
    const h = new URL(clean).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return Boolean(h && isPrivateOrLoopbackHostname(h) && !LOOPBACK_ADDRS.has(h) && h !== 'localhost' && !h.startsWith('127.'));
  } catch { return false; }
}

function isDirectDualEntryLanOta(req, otaConfig = {}) {
  if (!isDirectPrivateLanRequest(req) || !isPrivateLanHostUrl(otaConfig?.lanUrl)) return false;
  const remote = resolveClientRemoteAddress(req).toLowerCase().replace(/^::ffff:/, '');
  if (!remote || remote === '::1' || remote.startsWith('127.')) return false;
  const reqHost = parseHostHeader(req?.headers?.host);
  const h = String(reqHost?.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  try {
    const lanHost = new URL(otaConfig.lanUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return Boolean(h && lanHost && h === lanHost);
  } catch { return false; }
}

function isDirectPrivateLanAppBinRequest(req, otaConfig = {}) {
  if (!isDirectPrivateLanRequest(req)) return false;
  const pubBase = String(otaConfig?.publicBaseUrl || '').trim();
  if (pubBase) {
    try {
      if (!isPrivateOrLoopbackHostname(new URL(pubBase).hostname)) {
        return isDirectDualEntryLanOta(req, otaConfig);
      }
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
  if (!isPrivateClient && !hasValidSig) {
    if (!otaConfig.otaToken) {
      logger?.warn?.(`[stackchan-ota] /xiaozhi/ota/app.bin rejected 403 (non-private or proxied client) from=${client}`);
      return sendJson(res, 403, { ok: false, error: 'OTA download requires private LAN or signed URL' });
    }
    if (!checkOtaRequestAuth(req, res, reqUrl, {
      otaToken: otaConfig.otaToken,
      allowedMacSet: new Set(),
      logger,
      endpoint: '/xiaozhi/ota/app.bin',
      allowDirectPrivateLanWithoutToken: false,
    })) return;
  }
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
  const stream = fs.createReadStream(cached.filePath, stat.size > 0 ? { end: stat.size - 1 } : undefined);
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
      const completedBeforeClose = res.writableFinished || (bytesSent === stat.size && res.writableLength === 0 && !res.errored);
      stream.destroy();
      release(completedBeforeClose ? 'completed' : 'aborted');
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
  onOtaTelemetry = null,
  logger = console,
} = {}) {
  if (!checkOtaRequestAuth(req, res, reqUrl, { otaToken, allowedMacSet, logger, endpoint: '/xiaozhi/ota/' })) return;
  const method = String(req.method || 'GET').toUpperCase();
  const bodyMeta = method === 'POST' ? await drainOtaRequestBody(req) : { bytes: 0, currentVersion: '', parsed: null };
  const routing = typeof getRelayRouting === 'function' ? getRelayRouting() : null;
  const directDualEntryLan = isDirectDualEntryLanOta(req, { lanUrl, publicBaseUrl });
  if (routing?.otaStandby === true && (!publicBaseUrl || directDualEntryLan)) {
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
  if (method === 'POST' && bodyMeta.parsed && typeof onOtaTelemetry === 'function') {
    try { onOtaTelemetry(bodyMeta.parsed, { deviceId: sanitizeLogField(req.headers['device-id'] || '', 32), ip: formatClientAddr(req) }); } catch { /* ignore */ }
  }
  let wsUrl = '';
  let httpOrigin = '';
  if (publicBaseUrl && !directDualEntryLan) {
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
    const https = isRequestHttps(req);
    const parsedReqHost = parseHostHeader(req.headers.host);
    const reqHost = parsedReqHost ? parsedReqHost.host : '';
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
      let needsSig = !isDirectPrivateLanAppBinRequest(req, { lanUrl, publicBaseUrl });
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
    server_time: { timestamp: Date.now(), timezone_offset: ((raw) => (/^-?\d+$/.test(raw) && Number(raw) >= -720 && Number(raw) <= 840 ? Number(raw) : 480))(String(process.env.STACKCHAN_TIMEZONE_OFFSET_MINUTES ?? process.env.HUB_DEVICE_TIMEZONE_OFFSET_MINUTES ?? '').trim()) },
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
        relayMode: ['auto', 'lan', 'cloud'].includes(next.relayMode) ? next.relayMode : 'lan',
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
  musicOutput = null, neteaseMusic = null, homeAssistant = null, weatherGet = null, tvVideoRouter = null,
  stage, rover = null, speak, setSpeechProvider,
  capturePhoto,
  emoteMove,
  moveHead, setLed, setVolume, controlDeviceReboot,
  speakerProfiles = null,
  asrTelemetry = null,
  asrAudioCapture = null,
  e2eTelemetry = null,
  cameraStream = null, screenImage, screens,
  doaControl = null,
  visionWatch = null,
  isDraining = () => false,
  forwardDeviceControl = null,
  onVisionUpload,
  checkStageAuth, checkControlAuth,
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
    if (rover && (pathname === '/rover' || pathname.startsWith('/rover/'))) return rover.serve(req, res, reqUrl, { sendStatic, sendJson });
    if (screenImage && pathname.startsWith('/screen-image/')) return screenImage.serve(req, res);
    if (screens && (pathname.startsWith('/tv-screen-image/') || pathname.startsWith('/tv-camera-stream/'))) return screens.serve(req, res);
    if (screens && pathname.startsWith('/stage/camera-feed/')) return checkStageAuth(req, reqUrl)
      ? screens.serveStage(req, res, pathname) : sendJson(res, 401, { ok: false, error: 'Unauthorized stage camera request' });
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET' && (pathname === '/health' || pathname === '/healthz')) {
      if (isPublicOrProxiedRequest(req)) {
        const ctrlTok = String(stageAuthOpts?.controlToken || '').trim();
        const provided = extractBearerToken(req.headers.authorization) || String(req.headers['x-control-token'] || '').trim();
        if (!ctrlTok || !safeTokenEqual(provided, ctrlTok)) {
          return sendJson(res, 200, { ok: true }, { 'Cache-Control': 'no-store' });
        }
      }
      return sendJson(res, 200, getStatus(), { 'Cache-Control': 'no-store' });
    }

    if ((method === 'GET' || method === 'POST') && (pathname === '/xiaozhi/ota' || pathname === '/xiaozhi/ota/')) {
      return handleXiaozhiOtaRequest(req, res, reqUrl, otaConfig);
    }
    if ((method === 'GET' || method === 'HEAD') && pathname === '/xiaozhi/ota/app.bin') {
      return handleXiaozhiOtaAppBinRequest(req, res, reqUrl, otaConfig);
    }

    if (method === 'POST' && (pathname === '/vision/explain' || pathname === '/vision/explain/')) {
      const { deviceToken = '', logger } = otaConfig || {};
      const authed = deviceToken
        ? safeTokenEqual(extractBearerToken(req.headers.authorization) || String(reqUrl.searchParams.get('token') || '').trim(), deviceToken)
        : isDirectLoopbackRequest(req);
      if (!authed) {
        logger?.warn?.(`[stackchan-vision] /vision/explain rejected 401 from=${formatClientAddr(req)}`);
        return sendJson(res, 401, { success: false, message: 'Unauthorized vision upload' });
      }
      try {
        const rawBuf = await readRawBody(req);
        const { jpeg, homeworkRequestId } = parseVisionUpload(rawBuf, req.headers['content-type']);
        if (!jpeg) {
          logger?.warn?.(`[stackchan-vision] /vision/explain rejected 400 (invalid JPEG, bytes=${rawBuf.length}) from=${formatClientAddr(req)}`);
          return sendJson(res, 400, { success: false, message: 'Valid JPEG image is required.' });
        }
        onVisionUpload?.(jpeg, { homeworkRequestId, isStreamFrame: String(req.headers['x-stream-frame'] || '') === '1', deviceId: sanitizeLogField(req.headers['device-id'] || 'mcp-camera', 64) });
        return sendJson(res, 200, { success: true, text: '已捕获实时画面并同步。', bytes: jpeg.length });
      } catch (err) {
        const safeErr = redactLogText(err?.message || 'Upload failed', 200);
        logger?.warn?.(`[stackchan-vision] /vision/explain failed 400 from=${formatClientAddr(req)}: ${safeErr}`);
        return sendJson(res, 400, { success: false, message: safeErr });
      }
    }

    const issueStageLanCookie = (r) => {
      const s = String(stageAuthOpts?.controlToken || stageAuthOpts?.deviceToken || '').trim();
      const pub = String(stageAuthOpts?.publicBaseUrl || otaConfig?.publicBaseUrl || '').trim();
      const lan = String(stageAuthOpts?.lanUrl || otaConfig?.lanUrl || '').trim();
      return s && isDirectPrivateLanAppBinRequest(r, { publicBaseUrl: pub, lanUrl: lan }) ? createStageSessionCookie(s, { secure: Boolean(r.socket?.encrypted) }) : '';
    };
    if (neteaseMusic && (pathname.startsWith('/stage/netease') || pathname.startsWith('/control/music/netease')) && await neteaseMusic.handleHttpRequest(req, res, pathname, reqUrl, { readJsonBody, sendJson, sendStatic, checkControlAuth, checkStageAuth, issueStageLanCookie })) return;
    if (homeAssistant && pathname.startsWith('/control/smart-home') && await homeAssistant.handleHttpRequest(req, res, pathname, reqUrl, { readJsonBody, sendJson, checkControlAuth })) return;
    if (method === 'GET' && pathname === '/stage') {
      const cookie = issueStageLanCookie(req);
      return sendStatic(res, 'text/html; charset=utf-8', renderStageHtml(), cookie ? { 'Set-Cookie': cookie } : null);
    }
    if (method === 'GET' && pathname === '/stage/styles.css') return sendStatic(res, 'text/css; charset=utf-8', renderStageCss());
    if (method === 'GET' && pathname === '/stage/app.js') return sendStatic(res, 'application/javascript; charset=utf-8', renderStageJs());
    if (method === 'GET' && pathname === '/stage/camera.mjpeg' && cameraStream) return checkStageAuth(req, reqUrl) ? cameraStream.attachMjpegResponse(req, res) : sendJson(res, 401, { ok: false, error: 'Unauthorized stage camera request' });
    if ((method === 'GET' || method === 'HEAD') && pathname === '/stage/camera/latest.jpg' && cameraStream) return checkStageAuth(req, reqUrl) ? cameraStream.serveLatestSnapshot(req, res) : sendJson(res, 401, { ok: false, error: 'Unauthorized stage camera request' });
    if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/stage/media/')) {
      if (!checkStageAuth(req, reqUrl)) return sendJson(res, 401, { ok: false, error: 'Unauthorized stage media request' });
      let filename;
      try { filename = decodeURIComponent(pathname.slice('/stage/media/'.length)); } catch { return sendJson(res, 400, { ok: false, error: 'Invalid media filename' }); }
      return stage.serveMediaFile(filename, req, res);
    }

    if (pathname.startsWith('/control/')) {
      if (!checkControlAuth(req, res)) return;
      try {
        if (method === 'POST' && isDraining()) return sendJson(res, 503, { ok: false, error: 'Gateway is draining' });
        if (pathname === '/control/weather' && weatherGet) {
          const headers = { 'Cache-Control': 'no-store' };
          if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { ...headers, Allow: 'GET' });
          const out = await weatherGet({
            ...(reqUrl.searchParams.has('city') ? { city: reqUrl.searchParams.get('city') } : {}),
            ...(reqUrl.searchParams.has('days') ? { days: Number(reqUrl.searchParams.get('days')) } : {}),
          });
          return sendJson(res, out.ok ? 200 : 400, out, headers);
        }
        if (pathname === '/control/asr-capture' && asrAudioCapture) {
          const noCache = { 'Cache-Control': 'no-store' };
          if (method === 'GET') return sendJson(res, 200, asrAudioCapture.status(), noCache);
          if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { ...noCache, Allow: 'GET, POST' });
          if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return sendJson(res, 415, { ok: false, error: 'Expected application/json' }, noCache);
          const { statusCode, ...result } = await asrAudioCapture.control(await readJsonBody(req));
          return sendJson(res, statusCode ?? (result.ok ? 200 : 400), result, noCache);
        }
        const drainForwarded = isDirectLoopbackRequest(req) && req.headers['x-stackchan-drain-forward'] === '1';
        const deviceStateRoute = DEVICE_STATE_CONTROL_PATHS.has(pathname) && (pathname !== '/control/tv/play' || method === 'POST');
        const stateBody = deviceStateRoute && method === 'POST' ? await readJsonBody(req) : undefined;
        if (deviceStateRoute && (method === 'GET' || method === 'POST')) {
          const deviceId = String(stateBody?.deviceId || reqUrl.searchParams.get('deviceId') || req.headers['device-id'] || req.headers['x-device-id'] || '').trim();
          if (deviceId && stateBody && !stateBody.deviceId) stateBody.deviceId = deviceId;
          if (deviceId && method === 'GET') reqUrl.searchParams.set('deviceId', deviceId);
          const forwarded = drainForwarded ? null : await forwardDeviceControl?.(pathname, deviceId, stateBody, { method, query: reqUrl.searchParams });
          if (forwarded) return sendJson(res, forwarded.ok === false ? 400 : 200, forwarded);
        }
        if (tvVideoRouter && pathname === '/control/tv/play') {
          return tvVideoRouter.handleHttpRequest(req, res, pathname, reqUrl, { readJsonBody: () => stateBody, sendJson });
        }
        if (method === 'GET' && pathname === '/control/session') return sendJson(res, 200, sessionRouter.getActiveSession());
        if (method === 'GET' && pathname === '/control/mode') return sendJson(res, 200, { ok: true, mode: getPipelineMode(), modes: pipelineModes });
        if (method === 'GET' && pathname === '/control/werewolf') return sendJson(res, 200, werewolf.getState());
        if (method === 'GET' && pathname === '/control/stage') return sendJson(res, 200, stage.getState());
        if (method === 'GET' && pathname === '/control/music') return sendJson(res, 200, musicOutput ? musicOutput.getStatus() : { ok: true, state: 'idle', tracks: [] });
        const isWatchRoute = /^\/control\/vision-watch(?:\/(?:start|control))?$/.test(pathname);
        if (isWatchRoute ? visionWatch : pathname.startsWith('/control/homework') && homework?.handleHttpControl) {
          const body = isWatchRoute ? stateBody : method === 'POST' ? await readJsonBody(req) : undefined;
          const result = isWatchRoute ? await visionWatch.handleHttpControl(method, pathname, body) : (await homework.handleHttpControl(method, pathname, body))?.result;
          if (result) return sendJson(res, result.ok === false ? 400 : 200, result);
        }
        if (pathname === '/control/doa' && doaControl?.handleHttpControl) {
          const doaRes = await doaControl.handleHttpControl(method, reqUrl, stateBody);
          if (doaRes?.handled) return sendJson(res, doaRes.result?.ok === false ? 400 : 200, doaRes.result);
        }
        if (method === 'GET' && pathname === '/control/telemetry/asr') {
          const limit = Number(reqUrl.searchParams.get('limit') || 50);
          return sendJson(res, 200, asrTelemetry ? { ok: true, summary: asrTelemetry.getSummary(), recent: asrTelemetry.getRecent(limit) } : { ok: true, summary: null, recent: [] });
        }
        if (method === 'GET' && pathname === '/control/telemetry/e2e') {
          const limit = Number(reqUrl.searchParams.get('limit') || 50);
          return sendJson(res, 200, e2eTelemetry ? { ok: true, summary: e2eTelemetry.getSummary(), recent: e2eTelemetry.getRecent(limit) } : { ok: true, summary: null, recent: [] });
        }
        if (method === 'GET' && pathname === '/control/voiceprints') {
          const info = typeof speakerProfiles?.getInfo === 'function' ? speakerProfiles.getInfo() : {};
          return sendJson(res, 200, speakerProfiles
            ? { ok: true, backend: info.backend || 'spectral', minScore: info.minScore, gatePolicy: speakerProfiles.getGatePolicy(), profiles: speakerProfiles.listProfiles() }
            : { ok: true, backend: 'off', gatePolicy: 'off', profiles: [] });
        }
        if (method === 'POST') {
          const body = stateBody ?? await readJsonBody(req);
          if (pathname === '/control/show-image') delete body.__drainForwarded;
          else if (drainForwarded) body.__drainForwarded = true;
          const handlers = {
            '/control/session': () => sessionRouter.bindSession(body.sessionId, { alias: body.alias || '', reason: body.reason || 'control_api' }),
            '/control/aliases': () => sessionRouter.setAlias(body.alias, body.sessionId),
            '/control/mode': () => (
              body.deviceId !== undefined && body.deviceId !== null && String(body.deviceId).trim() !== '' && typeof setDevicePipelineMode === 'function'
                ? setDevicePipelineMode(String(body.deviceId).trim(), body.mode, body)
                : setPipelineMode(body.mode, body)
            ),
            '/control/speak': () => speak(body),
            '/control/reboot': () => controlDeviceReboot(body, req.headers['x-stackchan-control-source'] === 'mcp' ? 'mcp' : 'http'),
            '/control/move-head': () => (typeof moveHead === 'function' ? moveHead(body) : { ok: false, error: 'Unsupported' }),
            '/control/led': () => (typeof setLed === 'function' ? setLed(body) : { ok: false, error: 'Unsupported' }),
            ...(drainForwarded && { '/control/volume': () => setVolume(body.volume, body) }),
            '/control/speech': () => setSpeechProvider(body.provider || '', { ...(body.voice !== undefined ? { voice: body.voice } : {}), ...(body.asrProvider ? { asrProvider: body.asrProvider } : {}), ...(body.ttsProvider ? { ttsProvider: body.ttsProvider } : {}), ...(body.speed !== undefined ? { speed: body.speed } : {}), ...(body.pitch !== undefined ? { pitch: body.pitch } : {}) }),
            '/control/photo': () => capturePhoto(body),
            '/control/show-image': () => drainForwarded && body.target === 'stackchan' && ['card', 'webpage'].includes(body.kind)
              ? screens.push(body, true) : screenImage.showImage({ ...body, sessionId: (drainForwarded ? body.sessionId : null) ?? sessionRouter.getActiveSession()?.sessionId }),
            '/control/emote': () => emoteMove(body),
            '/control/voiceprints': () => handleControlVoiceprints(speakerProfiles, body),
            '/control/werewolf/bind': () => (bindWerewolf || werewolf.bindGame)(body.gameId, {
              autoStep: body.autoStep,
              seedExisting: body.seedExisting,
              preferHubTts: body.preferHubTts,
            }),
            '/control/werewolf/unbind': () => unbindWerewolf(),
            '/control/werewolf/step': () => werewolf.stepNow(),
            '/control/stage/show': () => stage.show(body),
            '/control/stage/control': () => stage.control(body),
            '/control/music': () => (musicOutput ? musicOutput.control(body) : { ok: false, error: 'Music player unsupported.' }),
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
