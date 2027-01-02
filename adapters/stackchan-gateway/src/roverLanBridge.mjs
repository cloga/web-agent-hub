import { randomBytes } from 'node:crypto';
import { isDirectPrivateLanRequest, parseHostHeader, resolveClientRemoteAddress, safeTokenEqual } from './httpSecurity.mjs';
import { createLocalRoverClient } from './roverVoiceControl.mjs';
import { roverHtml, roverCss, roverJs } from './roverPage.mjs';

const SESSION_MS = 30 * 60_000;
const MAX_SESSIONS = 64;
const MAX_BYTES = 1024;
const headers = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function directPeer(req) {
  if (!isDirectPrivateLanRequest(req) || req.headers.via) return null;
  const host = parseHostHeader(req.headers.host);
  const ip = resolveClientRemoteAddress(req).replace(/^::ffff:/i, '');
  // The general Stage guard also accepts loopback and local DNS names.
  const privateV4 = /^(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+$/;
  if (!host || !privateV4.test(host.hostname) || !privateV4.test(ip)) return null;
  return { ip, origin: `${req.socket.encrypted ? 'https' : 'http'}://${host.host}` };
}

function commandPayload(frame) {
  const { type, velocity, angularVelocity, durationMs, watchdogTimeoutMs, stream = false, brightness } = frame;
  const bounded = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
  if (type === 'set_led' && bounded(brightness, 0, 255)) return { brightness };
  if (type !== 'drive' || !Number.isFinite(velocity) || Math.abs(velocity) > 0.25
    || !Number.isFinite(angularVelocity) || Math.abs(angularVelocity) > 1.2 || typeof stream !== 'boolean'
    || !bounded(durationMs, 50, 500) || !bounded(watchdogTimeoutMs, 50, 500)) return null;
  return { velocity, angularVelocity, durationMs, watchdogTimeoutMs, stream, minBatteryPct: 15 };
}

export function createRoverLanBridge({ client = createLocalRoverClient(), controlToken, hubUrl, logger }) {
  if (!client?.enabled) return null;
  const sessions = new Map();
  let controller, stopping, pendingDrive, deadman;
  let closed = false;

  function serve(req, res, url, { sendStatic, sendJson }) {
    const peer = directPeer(req);
    if (!peer || url.search) return sendJson(res, 403, { ok: false });
    if (closed || req.method !== 'GET') return sendJson(res, 404, { ok: false });
    if (url.pathname === '/rover/app.js') return sendStatic(res, 'text/javascript; charset=utf-8', roverJs, headers);
    if (url.pathname === '/rover/styles.css') return sendStatic(res, 'text/css; charset=utf-8', roverCss, headers);
    if (url.pathname !== '/rover') return sendJson(res, 404, { ok: false });
    const token = randomBytes(32).toString('hex');
    if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    sessions.set(token.slice(0, 16), { ...peer, token, expires: Date.now() + SESSION_MS });
    return sendStatic(res, 'text/html; charset=utf-8', roverHtml(token, hubUrl), headers);
  }

  function authorize(req, url) {
    const peer = directPeer(req);
    if (closed || !peer || url.search || req.headers.origin !== peer.origin) return false;
    const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization || '');
    if (req.headers.authorization && !safeTokenEqual(bearer?.[1], controlToken)) return false;
    return { ...peer, bearer: Boolean(bearer), maxPayloadBytes: MAX_BYTES };
  }

  function stop() {
    clearTimeout(deadman);
    deadman = null;
    if (stopping) return stopping;
    // Stop now, not behind a slow write. Fence the next lease and cover a late loopback delivery.
    const pending = pendingDrive;
    stopping = (async () => {
      const first = await client.command('stop');
      if (!pending) return first;
      await pending;
      return client.command('stop');
    })().catch(() => ({ ok: false, errorCode: 'ROVER_UNREACHABLE' })).then(result => {
      if (!result.ok) logger.warn?.('[rover] emergency stop unconfirmed');
      return result;
    }).finally(() => { stopping = null; });
    return stopping;
  }

  function connect(conn) {
    let ready = false, busy = false, checking = false;
    let timeout = setTimeout(() => conn.close(1008, 'Authentication timeout'), 5000);
    const reject = () => conn.close(1008, 'Controller unavailable');
    const release = () => {
      clearTimeout(timeout);
      if (controller !== conn) return;
      controller = null;
      if (deadman) void stop();
    };
    conn.once('close', release);
    conn.once('error', () => { release(); reject(); });
    conn.on('binary', reject);

    async function claim(token) {
      if (closed) return reject();
      let expires = Date.now() + SESSION_MS;
      if (!conn.auth.bearer) {
        const id = typeof token === 'string' && token.slice(0, 16);
        const session = sessions.get(id);
        if (!session || session.ip !== conn.auth.ip || session.origin !== conn.auth.origin
          || session.expires <= Date.now() || !safeTokenEqual(token, session.token)) return reject();
        sessions.delete(id);
        expires = session.expires;
      }
      clearTimeout(timeout);
      timeout = setTimeout(reject, expires - Date.now());
      if (controller) {
        void stop();
        controller.close(1000, 'Control transferred');
      }
      controller = conn;
      if (stopping && !(await stopping).ok) return reject();
      if (controller !== conn || closed) return;
      ready = true;
      conn.sendJson({ type: 'ready' });
    }

    async function handle(text) {
      if (Buffer.byteLength(text) > MAX_BYTES) return reject();
      let frame;
      try { frame = JSON.parse(text); } catch { return reject(); }
      if (!ready) return frame?.type === 'auth' && controller !== conn ? claim(frame.token) : reject();
      if (closed || controller !== conn || !Number.isSafeInteger(frame?.seq) || !Number.isFinite(frame.clientTs)) return reject();
      const { type, seq, clientTs } = frame;
      const started = performance.now();
      let result;
      if (type === 'stop') {
        result = await stop();
      } else if (type === 'ping') {
        if (checking) return;
        checking = true;
      } else {
        const payload = commandPayload(frame);
        if (!payload) return reject();
        if (busy || stopping) return conn.sendJson({ type: 'ack', seq, clientTs, ok: false, errorCode: 'ROVER_BUSY' });
        busy = true;
        if (type === 'drive') {
          clearTimeout(deadman);
          deadman = setTimeout(() => {
            void stop();
            conn.close(1008, 'Drive timeout');
          }, 450);
          pendingDrive = client.command(type, payload, { waitForCompletion: false });
          try { result = await pendingDrive; } finally { pendingDrive = null; }
          if (!result.ok && controller === conn) void stop();
        } else {
          result = await client.command(type, payload);
        }
        busy = false;
      }
      if (controller !== conn) return;
      const health = await client.health();
      if (controller !== conn) return;
      const status = { seq, clientTs, batteryPct: health.batteryPct ?? null, yawDeg: health.yawDeg ?? null, moving: health.moving ?? null };
      if (type === 'ping') {
        checking = false;
        return conn.sendJson({ type: 'pong', ...status, reachable: health.reachable === true });
      }
      conn.sendJson({ type: 'ack', ...status, ok: result.ok === true, gatewayMs: Math.round(performance.now() - started),
        chassisRttMs: result.data?.chassisRttMs ?? null, ...(!result.ok && { errorCode: result.errorCode || 'ROVER_FAILED' }) });
    }
    conn.on('text', text => { void handle(text).catch(reject); });
    if (conn.auth.bearer) void claim().catch(reject);
  }

  function close() {
    closed = true;
    sessions.clear();
    controller?.close(1001, 'Gateway shutdown');
    return stopping;
  }
  return { serve, authorize, connect, close };
}
