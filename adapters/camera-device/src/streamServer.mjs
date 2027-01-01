import { spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';
import { buildFfmpegCaptureArgs, MAX_CAPTURE_BUFFER, validateStreamResolution } from './capture.mjs';

const MAX_CLIENTS = 4;
const MAX_AGE_MS = 3000;
const digest = value => createHash('sha256').update(value).digest();

function bindAddress(host) {
  if (host === 'localhost' || host === '127.0.0.1') return '127.0.0.1';
  if (isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return host;
  }
  throw new Error('CAMERA_STREAM_HOST must be localhost, 127.0.0.1 or a private IPv4 address.');
}

export function loadStreamConfig(env) {
  const port = String(env.CAMERA_STREAM_PORT || '18792').trim();
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('Invalid CAMERA_STREAM_PORT.');
  const fps = Number(env.CAMERA_STREAM_FPS || 5);
  if (!Number.isInteger(fps)) throw new Error('Invalid CAMERA_STREAM_FPS.');
  return {
    enabled: /^(true|1)$/i.test(String(env.CAMERA_STREAM_ENABLED).trim()),
    host: bindAddress(String(env.CAMERA_STREAM_HOST || '127.0.0.1').trim()),
    port: Number(port),
    fps: Math.min(15, Math.max(1, fps)),
    resolution: validateStreamResolution(env.CAMERA_STREAM_RESOLUTION || '640x360'),
    token: String(env.CAMERA_STREAM_TOKEN || '').trim() || String(env.HUB_HOST_TOKEN || '').trim(),
  };
}

// Keep one bounded assembly buffer even if a damaged pipe never emits EOI.
function jpegParser(onFrame) {
  const bytes = Buffer.alloc(MAX_CAPTURE_BUFFER);
  let length = 0;
  let previous = 0;
  return {
    clear() { bytes.fill(0); length = previous = 0; },
    push(chunk) {
      for (const byte of chunk) {
        if (previous === 0xff && byte === 0xd8) {
          bytes[0] = 0xff;
          bytes[1] = 0xd8;
          length = 2;
        } else if (length) {
          bytes[length++] = byte;
          if (previous === 0xff && byte === 0xd9) {
            if (length > 4) onFrame(Buffer.from(bytes.subarray(0, length)));
            length = 0;
          } else if (length === bytes.length) length = 0;
        }
        previous = byte;
      }
    },
  };
}

export function createFrameWriter(response, latest) {
  let sent = 0;
  let blocked = false;
  return function send() {
    if (blocked || response.destroyed || response.writableEnded) return;
    const frame = latest();
    if (!frame || frame.frameSeq === sent) return;
    sent = frame.frameSeq;
    const headers = `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.buffer.length}\r\n\r\n`;
    if (!response.write(Buffer.concat([Buffer.from(headers), frame.buffer, Buffer.from('\r\n')]))) {
      blocked = true;
      response.once('drain', () => { blocked = false; send(); });
    }
  };
}

export function createStreamServer({
  host = '127.0.0.1', port = 18792, token = '', fps = 5, resolution = '640x360',
  source, platform, warmupFrames, getSessionId = () => '', spawnImpl = spawn, now = Date.now, logger = console,
} = {}) {
  const address = bindAddress(host);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid camera stream port.');
  const expected = token.trim() ? digest(token.trim()) : null;
  const clients = new Map();
  let privacyMode = false;
  let run = null;
  let latest = null;
  let closing = Promise.resolve();

  function status() {
    return {
      streaming: Boolean(run?.ready), privacyMode, fps, resolution, clients: clients.size,
      lastFrameAgeMs: latest ? Math.max(0, now() - latest.capturedAtMs) : null,
      frameSeq: latest?.frameSeq ?? 0, hasActiveSession: Boolean(getSessionId()),
    };
  }

  function snapshot() {
    return run?.ready && latest && now() - latest.capturedAtMs <= MAX_AGE_MS ? latest : null;
  }

  function publish(buffer) {
    const capturedAtMs = now();
    latest = {
      buffer, size: buffer.length, mime: 'image/jpeg', capturedAtMs,
      capturedAt: new Date(capturedAtMs).toISOString(), frameSeq: (latest?.frameSeq ?? 0) + 1,
    };
    for (const send of clients.values()) send();
  }

  function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Connection', 'close');
    if (req.url.includes('?')) return res.writeHead(400).end();
    const match = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || '');
    if (!match || req.headersDistinct.authorization.length !== 1 || !timingSafeEqual(expected, digest(match[1]))) {
      return res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
    }
    const session = req.headers['x-hub-session-id'];
    if (session !== undefined && getSessionId() && session !== getSessionId()) return res.writeHead(403).end();
    if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end();
    if (!run?.ready || privacyMode) return res.writeHead(503).end();
    if (req.url === '/health') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(status()));
    }
    if (req.url === '/frame.jpg') {
      const frame = snapshot();
      if (!frame) return res.writeHead(503).end();
      return res.writeHead(200, { 'Content-Type': frame.mime, 'Content-Length': frame.size }).end(frame.buffer);
    }
    if (req.url !== '/stream.mjpeg') return res.writeHead(404).end();
    if (clients.size >= MAX_CLIENTS) return res.writeHead(503).end();
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame' });
    res.flushHeaders();
    const send = createFrameWriter(res, snapshot);
    clients.set(res, send);
    res.once('close', () => clients.delete(res));
    send();
  }

  function disconnect() {
    for (const client of clients.keys()) client.destroy();
    clients.clear();
  }

  function stop() {
    if (!run) return closing;
    const current = run;
    run = null;
    disconnect();
    current.server.close();
    current.server.closeAllConnections();
    if (current.child) {
      current.child.stdout.off('data', current.parser.push);
      closing = current.closed;
      if (!current.exited) current.child.kill('SIGKILL');
    }
    current.parser?.clear();
    latest?.buffer.fill(0);
    latest = null;
    return closing;
  }

  async function start({ fps: rate = fps, resolution: size = resolution } = {}) {
    if (privacyMode) throw new Error('Camera privacy mode is enabled.');
    if (!expected) throw new Error('Camera stream token required.');
    if (run) {
      if (run.ready && rate === fps && size === resolution) return;
      throw new Error('Stop the camera stream before changing settings.');
    }
    validateStreamResolution(size);
    const server = createServer({ headersTimeout: 5000, requestTimeout: 10000 }, handle);
    server.maxConnections = MAX_CLIENTS + 8;
    server.maxRequestsPerSocket = 1;
    server.setTimeout(30000);
    const current = { server };
    run = current;
    function failed() {
      if (run !== current) return;
      logger.warn?.('[camera-device] camera stream stopped unexpectedly.');
      void stop();
    }
    try {
      const args = buildFfmpegCaptureArgs({ source, platform, warmupFrames, resolution: size, streamFps: rate });
      await closing;
      if (run !== current) throw new Error('Stream cancelled.');
      server.listen(port, address);
      await once(server, 'listening');
      if (run !== current) {
        server.close();
        throw new Error('Stream cancelled.');
      }
      server.on('error', failed);
      const child = spawnImpl('ffmpeg', args, { shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
      current.child = child;
      current.parser = jpegParser(publish);
      current.closed = new Promise(resolve => child.once('close', () => {
        current.exited = true;
        failed();
        resolve();
      }));
      child.on('error', failed);
      child.stdout.on('error', failed);
      child.stdout.on('data', current.parser.push);
      await once(child, 'spawn');
      if (run !== current) throw new Error('Stream cancelled.');
      fps = rate;
      resolution = size;
      current.ready = true;
    } catch {
      if (run === current) await stop();
      throw new Error('Camera stream failed to start. Check the camera, ffmpeg and bind settings.');
    }
  }

  async function setPrivacy(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('privacy_mode requires a boolean enabled.');
    privacyMode = enabled;
    if (enabled) await stop();
  }

  return {
    start, stop, setPrivacy, status, snapshot, disconnect,
    whenReleased: () => closing,
    get port() { return run?.server.address()?.port ?? port; },
  };
}
