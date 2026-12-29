import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { PROXY_AUTH_HEADER, PROXY_CLIENT_IP_HEADER } from './httpSecurity.mjs';

const STRIPPED_HEADERS = new Set([PROXY_AUTH_HEADER, PROXY_CLIENT_IP_HEADER]);
const UNSAFE_HEADER_RE = /[\r\n\0]/;

export function supportsRollingProxyRelease(dir) {
  if (!dir || typeof dir !== 'string') return false;
  try {
    const entry = path.join(dir, 'src', 'index.mjs');
    if (!fs.existsSync(entry) || !fs.statSync(entry).isFile()) return false;
    return fs.readFileSync(entry, 'utf8').includes('gateway_ready');
  } catch {
    return false;
  }
}

export function probeGatewayHealthz(port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok, detail = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, detail });
    };
    const safeTimeout = Math.max(100, Number(timeoutMs) || 3000);
    const req = http.request({
      host: '127.0.0.1',
      port: Number(port),
      path: '/healthz',
      method: 'GET',
      headers: { host: `127.0.0.1:${port}`, connection: 'close' },
    }, (res) => {
      res.resume();
      res.once('end', () => finish(res.statusCode === 200, `HTTP ${res.statusCode}`));
    });
    req.on('error', (err) => finish(false, err?.code || err?.message || 'probe_error'));
    const timer = setTimeout(() => {
      try { req.destroy(); } catch { /* ignore */ }
      finish(false, `timeout after ${safeTimeout}ms`);
    }, safeTimeout);
    timer.unref?.();
    req.end();
  });
}

export function computeGatewayActivity({
  devices = null,
  otaDownloads = 0,
  homeworkActive = false,
  werewolfActive = false,
  nowMs = Date.now(),
} = {}) {
  let activeTurns = 0;
  let listeningDevices = 0;
  let activePhotos = 0;
  let connectedDevices = 0;
  const list = devices && typeof devices.values === 'function'
    ? Array.from(devices.values())
    : (Array.isArray(devices) ? devices : []);
  connectedDevices = list.length;
  for (const dev of list) {
    if (!dev || typeof dev !== 'object') continue;
    if (dev.activeTurnAbort || dev.sleepTransition || Number(dev.powerTransitionUntil || 0) > nowMs) {
      activeTurns += 1;
    }
    if (dev.listening || dev.continuationWatch) {
      listeningDevices += 1;
    }
    if ((Number(dev.capturingPhotoCount) || 0) > 0) {
      activePhotos += 1;
    }
  }
  const safeOta = Math.max(0, Math.floor(Number(otaDownloads) || 0));
  const hw = Boolean(homeworkActive);
  const ww = Boolean(werewolfActive);
  const reasons = [];
  if (activeTurns > 0) reasons.push('active_turn');
  if (listeningDevices > 0) reasons.push('listening');
  if (activePhotos > 0) reasons.push('photo_capture');
  if (safeOta > 0) reasons.push('ota_download');
  if (hw) reasons.push('homework');
  if (ww) reasons.push('werewolf');
  return {
    busy: reasons.length > 0,
    reasons,
    activeTurns,
    listeningDevices,
    activePhotos,
    otaDownloads: safeOta,
    homeworkActive: hw,
    werewolfActive: ww,
    connectedDevices,
  };
}

function buildSanitizedHttpHeaders(rawHeadersObj, { proxySecret, clientIp }) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeadersObj || {})) {
    const lower = String(k || '').toLowerCase();
    if (!lower || STRIPPED_HEADERS.has(lower)) continue;
    out[k] = v;
  }
  if (proxySecret) out[PROXY_AUTH_HEADER] = proxySecret;
  if (clientIp) out[PROXY_CLIENT_IP_HEADER] = clientIp;
  return out;
}

function buildUpgradeRequestHead(req, { proxySecret, clientIp }) {
  const method = String(req?.method || 'GET');
  const reqUrl = String(req?.url || '/');
  const httpVersion = String(req?.httpVersion || '1.1');
  if (UNSAFE_HEADER_RE.test(method) || UNSAFE_HEADER_RE.test(reqUrl) || UNSAFE_HEADER_RE.test(httpVersion)) {
    return null;
  }
  const lines = [`${method} ${reqUrl} HTTP/${httpVersion}`];
  const raw = Array.isArray(req?.rawHeaders) ? req.rawHeaders : [];
  if (raw.length >= 2) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const name = String(raw[i] || '');
      const val = String(raw[i + 1] ?? '');
      if (!name || STRIPPED_HEADERS.has(name.toLowerCase())) continue;
      if (UNSAFE_HEADER_RE.test(name) || UNSAFE_HEADER_RE.test(val)) return null;
      lines.push(`${name}: ${val}`);
    }
  } else {
    for (const [k, v] of Object.entries(req?.headers || {})) {
      if (!k || STRIPPED_HEADERS.has(k.toLowerCase())) continue;
      const vals = Array.isArray(v) ? v : [v];
      for (const item of vals) {
        const val = String(item ?? '');
        if (UNSAFE_HEADER_RE.test(k) || UNSAFE_HEADER_RE.test(val)) return null;
        lines.push(`${k}: ${val}`);
      }
    }
  }
  if (proxySecret) lines.push(`${PROXY_AUTH_HEADER}: ${proxySecret}`);
  if (clientIp && !UNSAFE_HEADER_RE.test(clientIp)) lines.push(`${PROXY_CLIENT_IP_HEADER}: ${clientIp}`);
  return `${lines.join('\r\n')}\r\n\r\n`;
}

export function createSupervisorEdgeProxy({
  host = '127.0.0.1',
  port = 18790,
  proxySecret = '',
  targetWaitTimeoutMs = 5000,
  logger = console,
} = {}) {
  let target = null;
  let closing = false;
  let listening = false;
  let activeHttpRequests = 0;
  const openTunnelSockets = new Set();
  const targetWaiters = new Set();

  const resolveWaiters = (val) => {
    for (const fn of [...targetWaiters]) {
      targetWaiters.delete(fn);
      try { fn(val); } catch { /* ignore */ }
    }
  };

  function setTarget(next) {
    if (next && Number.isInteger(Number(next.port)) && Number(next.port) > 0) {
      target = { host: String(next.host || '127.0.0.1'), port: Number(next.port) };
      resolveWaiters(target);
    } else {
      target = null;
    }
  }

  function waitForTarget() {
    if (target) return Promise.resolve(target);
    if (closing) return Promise.resolve(null);
    const waitMs = Math.max(0, Number(targetWaitTimeoutMs) || 0);
    if (waitMs <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        targetWaiters.delete(finish);
        resolve(val || null);
      };
      targetWaiters.add(finish);
      const t = setTimeout(() => finish(null), waitMs);
      t.unref?.();
    });
  }

  const server = http.createServer(async (req, res) => {
    const clientIp = String(req.socket?.remoteAddress || '').trim();
    const activeTarget = target || await waitForTarget();
    if (req.destroyed || res.destroyed || res.writableEnded || !clientIp) {
      return;
    }
    if (!activeTarget || closing) {
      if (!res.headersSent) {
        res.writeHead(503, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'close',
        });
        res.end(JSON.stringify({ ok: false, error: 'Gateway backend is starting; retry shortly.' }));
      }
      return;
    }
    const headers = buildSanitizedHttpHeaders(req.headers, { proxySecret, clientIp });
    activeHttpRequests += 1;
    let finished = false;
    const markDone = () => {
      if (!finished) {
        finished = true;
        activeHttpRequests = Math.max(0, activeHttpRequests - 1);
      }
    };

    const proxyReq = http.request({
      host: activeTarget.host,
      port: activeTarget.port,
      method: req.method,
      path: req.url,
      headers,
    }, (proxyRes) => {
      if (!res.headersSent) {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.statusMessage, proxyRes.headers);
      }
      proxyRes.on('error', () => {
        markDone();
        try { res.destroy(); } catch { /* ignore */ }
      });
      proxyRes.pipe(res);
    });

    proxyReq.on('error', (err) => {
      markDone();
      if (!res.headersSent) {
        res.writeHead(502, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'close',
        });
        res.end(JSON.stringify({ ok: false, error: `Gateway proxy error: ${err?.code || err?.message || 'upstream_failed'}` }));
      } else {
        try { res.destroy(); } catch { /* ignore */ }
      }
    });

    res.on('finish', markDone);
    res.on('close', () => {
      markDone();
      if (!res.writableEnded) {
        try { proxyReq.destroy(); } catch { /* ignore */ }
      }
    });
    req.on('error', () => {
      markDone();
      try { proxyReq.destroy(); } catch { /* ignore */ }
    });
    req.pipe(proxyReq);
  });

  server.on('upgrade', async (req, clientSocket, head) => {
    const clientIp = String(req.socket?.remoteAddress || '').trim();
    let upstream = null;
    const onClientError = () => {
      try { upstream?.destroy(); } catch { /* ignore */ }
      try { if (!clientSocket.destroyed) clientSocket.destroy(); } catch { /* ignore */ }
    };
    clientSocket.on('error', onClientError);

    const activeTarget = target || await waitForTarget();
    if (clientSocket.destroyed || !clientIp) return;
    if (!activeTarget || closing) {
      try {
        clientSocket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      } catch { /* ignore */ }
      return;
    }

    const rawHead = buildUpgradeRequestHead(req, { proxySecret, clientIp });
    if (!rawHead) {
      try { clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* ignore */ }
      return;
    }

    upstream = net.connect({ host: activeTarget.host, port: activeTarget.port });
    let connected = false;
    openTunnelSockets.add(clientSocket);
    openTunnelSockets.add(upstream);

    const cleanup = () => {
      openTunnelSockets.delete(clientSocket);
      openTunnelSockets.delete(upstream);
    };

    upstream.once('connect', () => {
      connected = true;
      if (clientSocket.destroyed || closing) {
        upstream.destroy();
        return;
      }
      upstream.write(rawHead);
      if (head && head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });

    upstream.on('error', () => {
      if (!connected && !clientSocket.destroyed) {
        try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* ignore */ }
      } else {
        try { clientSocket.destroy(); } catch { /* ignore */ }
      }
      cleanup();
    });
    upstream.on('close', () => {
      try { if (!clientSocket.destroyed) clientSocket.destroy(); } catch { /* ignore */ }
      cleanup();
    });
    clientSocket.on('close', () => {
      try { if (!upstream.destroyed) upstream.destroy(); } catch { /* ignore */ }
      cleanup();
    });
  });

  const start = () => new Promise((resolve, reject) => {
    if (listening) return resolve(server.address());
    closing = false;
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      listening = true;
      const addr = server.address();
      logger?.log?.(`[stackchan-supervisor] edge proxy listening on http://${typeof addr === 'object' && addr ? `${addr.address}:${addr.port}` : `${host}:${port}`}`);
      resolve(addr);
    });
  });

  const close = () => new Promise((resolve) => {
    closing = true;
    resolveWaiters(null);
    for (const sock of [...openTunnelSockets]) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    openTunnelSockets.clear();
    if (!listening) return resolve();
    listening = false;
    server.close(() => resolve());
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
  });

  return {
    start,
    close,
    setTarget,
    getTarget: () => (target ? { ...target } : null),
    getAddress: () => (listening ? server.address() : null),
    getStats: () => ({
      listening,
      target: target ? { ...target } : null,
      activeHttpRequests,
      activeUpgradeSockets: Math.floor(openTunnelSockets.size / 2),
    }),
  };
}
