import crypto from 'node:crypto';
import { isIPv4 } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

export const PTZ_DIRECTIONS = Object.freeze(['up', 'down', 'left', 'right', 'stop']);
const PROFILE_TOKEN_RE = /^[a-zA-Z0-9_.:-]{1,64}$/;
const DEFAULT_PROFILE_TOKEN = 'profile_0';
const DEFAULT_SPEED = 0.5;
const DEFAULT_DURATION_MS = 400;
const MIN_DURATION_MS = 100;
const MAX_DURATION_MS = 2000;
const MIN_SPEED = 0.1;
const MAX_SPEED = 1.0;
const DEFAULT_TIMEOUT_MS = 3000;

function isPrivateOrLoopbackIpv4(host) {
  if (!isIPv4(host)) return false;
  const [a, b] = host.split('.').map(Number);
  return host === '127.0.0.1'
    || a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

export function assertSafeLanPtzUrl(rawUrl) {
  const value = String(rawUrl ?? '').trim();
  if (!value) return '';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('CAMERA_PTZ_URL must be a valid HTTP(S) URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('CAMERA_PTZ_URL must use http:// or https://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('CAMERA_PTZ_URL must not embed credentials; use CAMERA_PTZ_USERNAME/PASSWORD.');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('CAMERA_PTZ_URL must not contain query parameters or fragments.');
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'localhost' && !isPrivateOrLoopbackIpv4(host)) {
    throw new Error('CAMERA_PTZ_URL must target localhost, 127.0.0.1, or a private LAN IPv4 address.');
  }
  return parsed.href;
}

function escapeXml(raw) {
  return String(raw ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function buildWsSecurityHeader(username, password, { nonceBytes = crypto.randomBytes(16), created = new Date().toISOString() } = {}) {
  if (!username) return '';
  const nonceBuf = Buffer.isBuffer(nonceBytes) ? nonceBytes : Buffer.from(nonceBytes);
  const createdBuf = Buffer.from(created, 'utf8');
  const passwordBuf = Buffer.from(String(password ?? ''), 'utf8');
  const digest = crypto.createHash('sha1').update(Buffer.concat([nonceBuf, createdBuf, passwordBuf])).digest('base64');
  return '<s:Header>'
    + '<Security s:mustUnderstand="1" xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">'
    + '<UsernameToken>'
    + `<Username>${escapeXml(username)}</Username>`
    + '<Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">'
    + `${digest}</Password>`
    + '<Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">'
    + `${nonceBuf.toString('base64')}</Nonce>`
    + `<Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${escapeXml(created)}</Created>`
    + '</UsernameToken></Security></s:Header>';
}

function buildSoapEnvelope(bodyXml, { username = '', password = '' } = {}) {
  const header = username ? buildWsSecurityHeader(username, password) : '';
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" '
    + 'xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" '
    + 'xmlns:tt="http://www.onvif.org/ver10/schema">'
    + `${header}<s:Body>${bodyXml}</s:Body></s:Envelope>`;
}

export function buildContinuousMoveXml({ profileToken = DEFAULT_PROFILE_TOKEN, x = 0, y = 0, timeoutSec = 1.5, username = '', password = '' } = {}) {
  const safeX = Number(x.toFixed(3));
  const safeY = Number(y.toFixed(3));
  const safeTimeout = Math.max(0.5, Math.min(3.5, Number(timeoutSec) || 1.5)).toFixed(2);
  const body = '<tptz:ContinuousMove>'
    + `<tptz:ProfileToken>${escapeXml(profileToken)}</tptz:ProfileToken>`
    + '<tptz:Velocity>'
    + `<tt:PanTilt x="${safeX}" y="${safeY}" space="http://www.onvif.org/ver10/tptz/PanTiltSpaces/VelocityGenericSpace"/>`
    + '</tptz:Velocity>'
    + `<tptz:Timeout>PT${safeTimeout}S</tptz:Timeout>`
    + '</tptz:ContinuousMove>';
  return buildSoapEnvelope(body, { username, password });
}

export function buildPtzStopXml({ profileToken = DEFAULT_PROFILE_TOKEN, username = '', password = '' } = {}) {
  const body = '<tptz:Stop>'
    + `<tptz:ProfileToken>${escapeXml(profileToken)}</tptz:ProfileToken>`
    + '<tptz:PanTilt>true</tptz:PanTilt>'
    + '<tptz:Zoom>true</tptz:Zoom>'
    + '</tptz:Stop>';
  return buildSoapEnvelope(body, { username, password });
}

export function loadPtzConfig(env = process.env) {
  const url = assertSafeLanPtzUrl(env.CAMERA_PTZ_URL || '');
  if (!url) return null;
  const profileToken = String(env.CAMERA_PTZ_PROFILE_TOKEN || DEFAULT_PROFILE_TOKEN).trim() || DEFAULT_PROFILE_TOKEN;
  if (!PROFILE_TOKEN_RE.test(profileToken)) {
    throw new Error('CAMERA_PTZ_PROFILE_TOKEN must be 1-64 safe identifier characters.');
  }
  const rawTimeout = env.CAMERA_PTZ_TIMEOUT_MS !== undefined && String(env.CAMERA_PTZ_TIMEOUT_MS).trim() !== ''
    ? Number(env.CAMERA_PTZ_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(500, Math.min(8000, Math.round(rawTimeout))) : DEFAULT_TIMEOUT_MS;
  return {
    url,
    profileToken,
    username: String(env.CAMERA_PTZ_USERNAME || '').trim(),
    password: String(env.CAMERA_PTZ_PASSWORD || ''),
    invertPan: /^(true|1)$/i.test(String(env.CAMERA_PTZ_INVERT_PAN || '').trim()),
    invertTilt: /^(true|1)$/i.test(String(env.CAMERA_PTZ_INVERT_TILT || '').trim()),
    timeoutMs,
  };
}

export function validatePtzPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid ptz_control payload.');
  }
  if (Object.keys(raw).some((key) => !['move', 'ptzSpeed', 'durationMs'].includes(key))) {
    throw new Error('Unexpected ptz_control field.');
  }
  const { move } = raw;
  if (!PTZ_DIRECTIONS.includes(move)) {
    throw new Error('ptz_control requires move (up, down, left, right, or stop).');
  }
  if (move === 'stop') {
    if (Object.keys(raw).length !== 1) throw new Error('ptz_control stop takes no speed or durationMs.');
    return { move: 'stop' };
  }
  const ptzSpeed = raw.ptzSpeed === undefined ? DEFAULT_SPEED : raw.ptzSpeed;
  if (typeof ptzSpeed !== 'number' || !Number.isFinite(ptzSpeed) || ptzSpeed < MIN_SPEED || ptzSpeed > MAX_SPEED) {
    throw new Error('ptzSpeed must be a number between 0.1 and 1.');
  }
  const durationMs = raw.durationMs === undefined ? DEFAULT_DURATION_MS : raw.durationMs;
  if (!Number.isInteger(durationMs) || durationMs < MIN_DURATION_MS || durationMs > MAX_DURATION_MS) {
    throw new Error('durationMs must be an integer between 100 and 2000.');
  }
  return { move, ptzSpeed: Math.round(ptzSpeed * 100) / 100, durationMs };
}

export function createOnvifPtzController(config, { fetchImpl = globalThis.fetch, sleepImpl = sleep } = {}) {
  if (!config) return null;
  const url = assertSafeLanPtzUrl(config.url);
  if (!url) return null;
  const profileToken = String(config.profileToken || DEFAULT_PROFILE_TOKEN).trim() || DEFAULT_PROFILE_TOKEN;
  if (!PROFILE_TOKEN_RE.test(profileToken)) {
    throw new Error('CAMERA_PTZ_PROFILE_TOKEN must be 1-64 safe identifier characters.');
  }
  const username = String(config.username || '').trim();
  const password = String(config.password || '');
  const invertPan = Boolean(config.invertPan);
  const invertTilt = Boolean(config.invertTilt);
  const timeoutMs = Number.isFinite(Number(config.timeoutMs))
    ? Math.max(500, Math.min(8000, Math.round(Number(config.timeoutMs)))) : DEFAULT_TIMEOUT_MS;

  let seq = 0;
  let activeAbort = null;

  async function postSoap(xml, signal) {
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (signal) signals.push(signal);
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/soap+xml; charset=utf-8' },
      body: xml,
      redirect: 'error',
      signal: AbortSignal.any(signals),
    });
    if (!res.ok) {
      throw new Error(`ONVIF PTZ HTTP ${res.status}`);
    }
    const text = typeof res.text === 'function' ? await res.text() : '';
    if (/<[^:>]*:?Fault\b/i.test(text)) {
      throw new Error('ONVIF PTZ SOAP fault');
    }
  }

  function velocityFor(move, ptzSpeed) {
    const panSign = invertPan ? -1 : 1;
    const tiltSign = invertTilt ? -1 : 1;
    if (move === 'left') return { x: -ptzSpeed * panSign, y: 0 };
    if (move === 'right') return { x: ptzSpeed * panSign, y: 0 };
    if (move === 'up') return { x: 0, y: ptzSpeed * tiltSign };
    if (move === 'down') return { x: 0, y: -ptzSpeed * tiltSign };
    return { x: 0, y: 0 };
  }

  async function stop({ signal } = {}) {
    seq += 1;
    activeAbort?.abort();
    activeAbort = null;
    await postSoap(buildPtzStopXml({ profileToken, username, password }), signal);
    return { move: 'stop', stopped: true };
  }

  async function execute(rawPayload, { signal } = {}) {
    const cmd = validatePtzPayload(rawPayload);
    if (cmd.move === 'stop') return stop({ signal });

    const currentSeq = ++seq;
    activeAbort?.abort();
    const moveController = new AbortController();
    activeAbort = moveController;
    const combinedSignal = signal ? AbortSignal.any([signal, moveController.signal]) : moveController.signal;

    const { x, y } = velocityFor(cmd.move, cmd.ptzSpeed);
    const timeoutSec = Math.min(3.5, (cmd.durationMs + 600) / 1000);
    await postSoap(
      buildContinuousMoveXml({ profileToken, x, y, timeoutSec, username, password }),
      combinedSignal,
    );

    let interrupted = false;
    try {
      await sleepImpl(cmd.durationMs, undefined, { signal: combinedSignal });
    } catch (err) {
      if (!combinedSignal.aborted) throw err;
      interrupted = true;
    } finally {
      if (activeAbort === moveController) activeAbort = null;
    }

    // Only stop if no newer move took ownership; if the caller aborted without a replacement, still issue Stop.
    if (currentSeq === seq) {
      await postSoap(buildPtzStopXml({ profileToken, username, password }));
    }
    if (interrupted && signal?.aborted) {
      throw new Error('ONVIF PTZ move cancelled.');
    }
    return { move: cmd.move, ptzSpeed: cmd.ptzSpeed, durationMs: cmd.durationMs, stopped: true };
  }

  return {
    supported: true,
    execute,
    stop,
  };
}
