import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const digest = value => createHash('sha256').update(value).digest();
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const only = (value, keys) => Object.keys(value).every(key => keys.includes(key));
const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

function parseCommand(body) {
  if (!record(body) || !only(body, ['action', 'payload', 'waitForCompletion'])) return null;
  const { action, payload = {} } = body;
  if (!record(payload)) return null;
  if (action === 'drive') {
    const { waitForCompletion = body.waitForCompletion ?? false, stream = false, ...drive } = payload;
    if (!only(drive, ['velocity', 'angularVelocity', 'durationMs', 'watchdogTimeoutMs', 'minBatteryPct'])
      || typeof waitForCompletion !== 'boolean' || typeof stream !== 'boolean' || (stream && waitForCompletion)
      || ('waitForCompletion' in body && (typeof body.waitForCompletion !== 'boolean' || 'waitForCompletion' in payload))
      || !Number.isFinite(drive.velocity) || Math.abs(drive.velocity) > 0.25
      || !Number.isFinite(drive.angularVelocity) || Math.abs(drive.angularVelocity) > 1.2
      || !integer(drive.durationMs, 50, 1500) || !integer(drive.watchdogTimeoutMs, 50, 500)
      || !integer(drive.minBatteryPct, 15, 100)) return null;
    if (stream) drive.durationMs = Math.min(drive.durationMs, drive.watchdogTimeoutMs, 500);
    return [action, drive, waitForCompletion, stream];
  }
  if ('waitForCompletion' in body) return null;
  if (action === 'set_led') {
    if (!Object.keys(payload).length || !only(payload, ['brightness', 'io4', 'io5', 'red', 'green', 'blue'])
      || !Object.values(payload).every(value => integer(value, 0, 255))) return null;
  } else if (!['stop', 'get_diagnostics'].includes(action) || Object.keys(payload).length) return null;
  return [action, payload];
}

export function createLocalControlServer({
  token = process.env.ROVER_LOCAL_CONTROL_TOKEN, hostToken = process.env.HUB_HOST_TOKEN,
  host = process.env.ROVER_LOCAL_CONTROL_HOST || '127.0.0.1',
  port = Number(process.env.ROVER_LOCAL_CONTROL_PORT || 18794),
  health, execute, logger = console,
} = {}) {
  if (typeof token !== 'string' || !token || /\s/u.test(token) || token === hostToken?.trim()) return null;
  if (!['127.0.0.1', 'localhost'].includes(host) || !integer(port, 0, 65535) || [18792, 18793].includes(port)) {
    throw new Error('Invalid rover loopback endpoint');
  }
  const expected = digest(token);
  let running = false;
  const server = createServer({ requestTimeout: 5000 }, async (req, res) => {
    function reply(status, data = { ok: false }) {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    }
    if (req.socket.remoteAddress !== '127.0.0.1') return reply(403);
    const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization || '');
    if (!bearer || !timingSafeEqual(expected, digest(bearer[1]))) return reply(401);
    if (req.method === 'GET' && req.url === '/local/rover/health') return reply(200, { ok: true, ...health() });
    if (req.method !== 'POST' || req.url !== '/local/rover/command') return reply(404);
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return reply(400);
    const chunks = [];
    let bytes = 0;
    let command;
    try {
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 4096) return reply(413);
        chunks.push(chunk);
      }
      command = parseCommand(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } catch { return reply(400); }
    if (!command) return reply(400);
    if (!running || res.destroyed) return reply(503);
    try {
      reply(200, await execute(...command));
    } catch {
      logger.warn?.('[rover-device] local command failed');
      reply(503);
    }
  });
  server.on('error', () => {
    running = false;
    logger.warn?.('[rover-device] local endpoint unavailable');
  });
  return {
    address: () => server.address(),
    start() {
      running = true;
      server.listen(port, '127.0.0.1', () => { if (!running) server.close(); });
    },
    stop() {
      running = false;
      return new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
