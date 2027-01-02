import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {
  PROXY_AUTH_HEADER,
  PROXY_CLIENT_IP_HEADER,
  isDirectLoopbackRequest,
  safeTokenEqual,
} from './httpSecurity.mjs';
import { attachBidirectionalFlowControl } from './flowControl.mjs';
import { AUDIO_CHANNELS, FOCUS_STATES } from './audioFocus.mjs';
import { isListeningForTurn } from './playbackBargeIn.mjs';
import { FORWARDABLE_CONTROL_PATHS } from './supervisorDrain.mjs';

const STRIPPED_HEADERS = new Set([PROXY_AUTH_HEADER, PROXY_CLIENT_IP_HEADER, 'x-stackchan-drain-forward']);
const UNSAFE_HEADER_RE = /[\r\n\0]/;

function extractProxyErrorCode(err) {
  const raw = typeof err?.code === 'string' && err.code.trim()
    ? err.code.trim()
    : (typeof err?.name === 'string' && err.name.trim() && err.name !== 'Error' ? err.name.trim() : 'SOCKET_ERROR');
  return raw.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48) || 'SOCKET_ERROR';
}

function sanitizeProxyDeviceId(raw) {
  return String(raw || '')
    .replace(/[\x00-\x1f\x7f\s]+/g, '')
    .trim()
    .slice(0, 64);
}
const DRAIN_HARDWARE_HTTP_PATHS = new Set([
  '/vision/explain',
  '/vision/explain/',
  ...Array.from(FORWARDABLE_CONTROL_PATHS).filter((route) => route !== '/control/mode' && route !== '/control/volume'),
  '/stage/camera.mjpeg',
  '/stage/camera/latest.jpg',
]);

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
  audioFocus = null,
  listenMode = null,
  otaDownloads = 0,
  homeworkActive = false,
  werewolfActive = false,
  musicActive = false,
  visionWatchActive = false,
  gameCompanionActive = false,
  screenActive = false,
  backgroundTurnActive = false,
  nowMs = Date.now(),
} = {}) {
  let activeTurns = 0;
  let listeningDevices = 0;
  let activePhotos = 0, ttsPlayback = false, activeConversation = false, dialogFocused = false;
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
    ttsPlayback ||= Boolean(dev.replyPlayback || dev._speakingNow || dev.activeStreamSpeaker);
    activeConversation ||= listenMode?.getState?.(dev.id)?.mode === 'active';
    dialogFocused ||= dev.dialogFocus?.getFocus?.() === FOCUS_STATES.FOREGROUND;
    if (dev.continuationWatch || isListeningForTurn(dev)) {
      listeningDevices += 1;
    }
    if ((Number(dev.capturingPhotoCount) || 0) > 0) {
      activePhotos += 1;
    }
  }
  const safeOta = Math.max(0, Math.floor(Number(otaDownloads) || 0));
  const hw = Boolean(homeworkActive);
  const ww = Boolean(werewolfActive);
  const music = Boolean(musicActive);
  const reasons = [];
  if (activeTurns > 0) reasons.push('active_turn');
  if (ttsPlayback) reasons.push('tts_playback');
  const foreground = audioFocus?.getForeground?.()?.channel;
  if (dialogFocused || foreground === AUDIO_CHANNELS.DIALOG || foreground === AUDIO_CHANNELS.ALERT) reasons.push('audio_focus');
  if (activeConversation) reasons.push('active_conversation');
  if (listeningDevices > 0) reasons.push('listening');
  if (activePhotos > 0) reasons.push('photo_capture');
  if (safeOta > 0) reasons.push('ota_download');
  if (hw) reasons.push('homework');
  if (ww) reasons.push('werewolf');
  if (music) reasons.push('music');
  if (visionWatchActive) reasons.push('vision_watch');
  if (gameCompanionActive) reasons.push('game_companion');
  if (screenActive) reasons.push('screen_push');
  if (backgroundTurnActive) reasons.push('background_turn');
  return {
    busy: reasons.length > 0,
    reasons,
    activeTurns,
    listeningDevices,
    activePhotos,
    otaDownloads: safeOta,
    homeworkActive: hw,
    werewolfActive: ww,
    musicActive: music,
    visionWatchActive: Boolean(visionWatchActive),
    gameCompanionActive: Boolean(gameCompanionActive),
    backgroundTurnActive: Boolean(backgroundTurnActive),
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
  controlToken = '',
  flowControlOptions = {},
  targetWaitTimeoutMs = 5000,
  onStatsChange = null,
  logger = console,
} = {}) {
  let target = null;
  let drainingTarget = null;
  let closing = false;
  let listening = false;
  let activeHttpRequests = 0;
  const openTunnelSockets = new Set();
  const hardwareTunnels = new Map();
  const targetWaiters = new Set();
  const deviceConnections = new Map();
  const flowControlStats = { pauses: 0, resumes: 0, stallCutoffs: 0 };
  let cutovers = 0;
  let lastCutoverAt = '';

  function canInspectPingDevice(req) {
    if (isDirectLoopbackRequest(req)) return true;
    const secret = String(proxySecret || '').trim();
    const providedProxyAuth = String(req.headers?.[PROXY_AUTH_HEADER] || '').trim();
    if (secret.length >= 16 && providedProxyAuth && safeTokenEqual(providedProxyAuth, secret)) return true;
    const expectedControl = String(controlToken || process.env.STACKCHAN_CONTROL_TOKEN || '').trim();
    const authHdr = String(req.headers?.authorization || '').trim();
    if (expectedControl && authHdr.toLowerCase().startsWith('bearer ')) {
      return safeTokenEqual(authHdr.slice(7).trim(), expectedControl);
    }
    return false;
  }

  function handleHubPingRequest(req, res) {
    if (req.method !== 'GET') return false;
    let parsed;
    try { parsed = new URL(req.url || '/', 'http://localhost'); }
    catch { return false; }
    if (parsed.pathname !== '/__hub/ping') return false;

    const noStore = { 'Cache-Control': 'no-store' };
    if (!target || closing) {
      res.writeHead(502, { ...noStore, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, code: 'GATEWAY_UNAVAILABLE', error: 'Gateway backend unavailable.' }));
      return true;
    }

    const rawDeviceId = String(parsed.searchParams.get('deviceId') || '')
      .replace(/[\x00-\x1f\x7f]/g, '')
      .trim()
      .slice(0, 64);
    if (rawDeviceId && canInspectPingDevice(req)) {
      const info = deviceConnections.get(rawDeviceId);
      if (!info || !info.connected) {
        res.writeHead(404, { ...noStore, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, code: 'DEVICE_OFFLINE', deviceId: rawDeviceId }));
        return true;
      }
    }

    res.writeHead(204, noStore);
    res.end();
    return true;
  }

  function countHardwareOnPort(portNum) {
    if (!portNum) return 0;
    let count = 0;
    for (const p of hardwareTunnels.values()) {
      if (p === portNum) count += 1;
    }
    return count;
  }

  function resolveHttpBackend(req, activeTarget) {
    if (!activeTarget || !drainingTarget || drainingTarget.port === activeTarget.port) return activeTarget;
    if (countHardwareOnPort(drainingTarget.port) <= 0) return activeTarget;
    let parsed;
    try { parsed = new URL(req.url || '/', 'http://localhost'); }
    catch { return activeTarget; }
    if (req.method === 'GET' && /^\/screen-image\/[a-f0-9]{48}$/.test(parsed.pathname)) {
      // Frame URLs have no device ID. Use the actual WebSocket peer, never client headers.
      let onBlue = false;
      for (const info of deviceConnections.values()) {
        if (!info.connected || info.connectionId?.remoteAddress !== req.socket.remoteAddress) continue;
        if (info.port === activeTarget.port) return activeTarget;
        if (info.port === drainingTarget.port) onBlue = true;
      }
      return onBlue || countHardwareOnPort(activeTarget.port) === 0 ? drainingTarget : activeTarget;
    }
    if (!DRAIN_HARDWARE_HTTP_PATHS.has(parsed.pathname)) return activeTarget;
    const reqDeviceId = String(req.headers['device-id'] || req.headers['x-device-id'] || parsed.searchParams.get('deviceId') || '')
      .replace(/[\x00-\x1f\x7f]/g, '')
      .trim()
      .slice(0, 64);
    if (reqDeviceId) {
      const info = deviceConnections.get(reqDeviceId);
      if (info?.connected) {
        if (info.port === drainingTarget.port) return drainingTarget;
        if (info.port === activeTarget.port) return activeTarget;
      }
    }
    return countHardwareOnPort(activeTarget.port) === 0 ? drainingTarget : activeTarget;
  }

  function connectionStats() {
    const activePort = target?.port || 0;
    return Array.from(deviceConnections, ([deviceId, { connectionId, ...info }]) => ({
      deviceId,
      ...info,
      status: info.connected
        ? (activePort && info.port === activePort ? 'online' : 'preserved')
        : 'reconnecting',
      disconnectedMs: info.connected ? 0 : (info.disconnectedAtMs > 0 ? Math.max(0, Date.now() - info.disconnectedAtMs) : 0),
    }));
  }

  function notifyStats() {
    try {
      onStatsChange?.({ cutovers, lastCutoverAt, devices: connectionStats() });
    } catch (err) {
      logger?.warn?.(`[stackchan-supervisor] proxy stats callback failed: ${err?.message || err}`);
    }
  }

  const resolveWaiters = (val) => {
    for (const fn of [...targetWaiters]) {
      targetWaiters.delete(fn);
      try { fn(val); } catch { /* ignore */ }
    }
  };

  function setTarget(next) {
    if (next && Number.isInteger(Number(next.port)) && Number(next.port) > 0) {
      if (target && target.port !== Number(next.port)) {
        cutovers += 1;
        lastCutoverAt = new Date().toISOString();
      }
      target = { host: String(next.host || '127.0.0.1'), port: Number(next.port) };
      if (drainingTarget && drainingTarget.port === target.port) {
        drainingTarget = null;
      }
      resolveWaiters(target);
    } else {
      target = null;
    }
    notifyStats();
  }

  function setDrainingTarget(next) {
    if (next && Number.isInteger(Number(next.port)) && Number(next.port) > 0) {
      drainingTarget = { host: String(next.host || '127.0.0.1'), port: Number(next.port) };
    } else {
      drainingTarget = null;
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
    if (handleHubPingRequest(req, res)) return;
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
    const httpBackend = resolveHttpBackend(req, activeTarget);
    activeHttpRequests += 1;
    let finished = false;
    const markDone = () => {
      if (!finished) {
        finished = true;
        activeHttpRequests = Math.max(0, activeHttpRequests - 1);
      }
    };

    // DLNA fetches can straddle a cutover. Only retry a bodyless media read on a miss.
    const previous = ['GET', 'HEAD'].includes(req.method) && /^\/(?:tv-screen-image\/[a-f0-9]{48}\.jpg|tv-camera-stream\/[a-f0-9]{48}\/(?:index\.m3u8|segment\d+\.ts|live\.ts|snapshot\.jpg))$/.test(req.url)
      && !headers['content-length'] && !headers['transfer-encoding'] ? drainingTarget : null;
    function forward(backend) {
      return http.request({ host: backend.host, port: backend.port, method: req.method, path: req.url, headers },
        (response) => onResponse(response, backend)).on('error', onError);
    }
    let proxyReq = forward(httpBackend);
    function onResponse(proxyRes, backend) {
      if (proxyRes.statusCode === 404 && previous && previous.port === drainingTarget?.port && previous.port !== backend.port && !finished) {
        proxyRes.resume();
        proxyReq = forward(previous);
        proxyReq.end();
        return;
      }
      if (!res.headersSent) {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.statusMessage, proxyRes.headers);
      }
      proxyRes.on('error', () => {
        markDone();
        try { res.destroy(); } catch { /* ignore */ }
      });
      proxyRes.pipe(res);
    }

    function onError(err) {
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
    }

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
    const tunnelStartedAtMs = Date.now();
    let upstream = null;
    let targetPort = 0;
    let handshake101 = false;
    let lastErrorSide = '';
    let lastErrorCode = '';
    let closeLogged = false;
    let earlyDeviceId = '';
    try {
      const earlyUrl = new URL(req.url || '/', 'http://localhost');
      if (earlyUrl.pathname === '/ws' || earlyUrl.pathname === '/stackChan/ws') {
        earlyDeviceId = sanitizeProxyDeviceId(
          earlyUrl.searchParams.get('deviceId') || req.headers['device-id'] || req.headers['x-device-id'] || '',
        );
      }
    } catch { /* validated below */ }
    let logDeviceId = earlyDeviceId || '-';

    const logTunnelError = (side, err) => {
      const errorCode = extractProxyErrorCode(err);
      lastErrorSide = side;
      lastErrorCode = errorCode;
      const durationMs = Math.max(0, Date.now() - tunnelStartedAtMs);
      const logFn = logger?.warn || logger?.log;
      logFn?.call(
        logger,
        `[stackchan-supervisor] ws tunnel error deviceId=${logDeviceId} targetPort=${targetPort} side=${side} errorCode=${errorCode} durationMs=${durationMs} handshake101=${handshake101}`,
      );
    };

    const logTunnelClose = (side, hadError = false) => {
      if (closeLogged) return;
      closeLogged = true;
      const durationMs = Math.max(0, Date.now() - tunnelStartedAtMs);
      const errorCode = (lastErrorSide === side && lastErrorCode) || lastErrorCode || (hadError ? 'SOCKET_ERROR' : '-');
      const isAbnormal = Boolean(hadError || lastErrorCode || !handshake101);
      const logFn = isAbnormal ? (logger?.warn || logger?.log) : (logger?.info || logger?.log);
      logFn?.call(
        logger,
        `[stackchan-supervisor] ws tunnel close deviceId=${logDeviceId} targetPort=${targetPort} side=${side} errorCode=${errorCode} durationMs=${durationMs} handshake101=${handshake101}`,
      );
    };

    const onClientError = (err) => {
      logTunnelError('client', err);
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

    let url;
    try { url = new URL(req.url || '/', 'http://localhost'); }
    catch {
      try { clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* ignore */ }
      return;
    }

    targetPort = activeTarget.port;
    upstream = net.connect({ host: activeTarget.host, port: activeTarget.port });
    let connected = false;
    let accepted = false;
    let responseHead = '';
    let deviceId = '';
    if (url.pathname === '/ws' || url.pathname === '/stackChan/ws') {
      hardwareTunnels.set(clientSocket, activeTarget.port);
      deviceId = sanitizeProxyDeviceId(
        url.searchParams.get('deviceId') || req.headers['device-id'] || req.headers['x-device-id'] || '',
      );
      if (deviceId) logDeviceId = deviceId;
    }
    openTunnelSockets.add(clientSocket);
    openTunnelSockets.add(upstream);

    const onUpstreamData = (chunk) => {
      responseHead += chunk.toString('latin1').slice(0, 256 - responseHead.length);
      if (!responseHead.includes('\r\n') && responseHead.length < 256) return;
      upstream.off('data', onUpstreamData);
      if (!/^HTTP\/1\.[01] 101\b/.test(responseHead)) return;
      handshake101 = true;
      if (!deviceId) return;
      accepted = true;
      const previous = deviceConnections.get(deviceId);
      const now = Date.now();
      if (!previous && deviceConnections.size >= 64) {
        const offline = Array.from(deviceConnections).find(([, info]) => !info.connected);
        if (offline) deviceConnections.delete(offline[0]);
        else { deviceId = ''; return; }
      }
      const reconnected = Boolean(previous && !previous.connected);
      deviceConnections.set(deviceId, {
        connected: true,
        connectionId: clientSocket,
        port: activeTarget.port,
        connectedAt: new Date(now).toISOString(),
        disconnectedAt: previous?.disconnectedAt || '',
        reconnectCount: (previous?.reconnectCount || 0) + (reconnected ? 1 : 0),
        lastDisconnectDurationMs: reconnected && previous.disconnectedAtMs > 0
          ? Math.max(0, now - previous.disconnectedAtMs)
          : (previous?.lastDisconnectDurationMs ?? null),
        disconnectedAtMs: 0,
      });
      notifyStats();
    };
    upstream.on('data', onUpstreamData);

    let flowController = null;
    let upstreamClosed = false;
    let clientClosed = false;
    const cleanup = ({ releaseFlow = true } = {}) => {
      if (releaseFlow && flowController) {
        flowController.cleanup();
        flowController = null;
      }
      upstream.off('data', onUpstreamData);
      if (clientClosed || releaseFlow) openTunnelSockets.delete(clientSocket);
      if (upstreamClosed || releaseFlow) openTunnelSockets.delete(upstream);
      const hadHardwareTunnel = hardwareTunnels.delete(clientSocket);
      let notified = false;
      if (accepted && deviceId) {
        const info = deviceConnections.get(deviceId);
        if (info?.connectionId === clientSocket) {
          const now = Date.now();
          info.connected = false;
          info.connectionId = null;
          info.disconnectedAtMs = now;
          info.disconnectedAt = new Date(now).toISOString();
          notifyStats();
          notified = true;
        }
        accepted = false;
      }
      if (hadHardwareTunnel && !notified) {
        notifyStats();
      }
    };

    upstream.once('connect', () => {
      connected = true;
      if (clientSocket.destroyed || closing) {
        upstream.destroy();
        return;
      }
      upstream.write(rawHead);
      if (head && head.length > 0) upstream.write(head);
      flowController = attachBidirectionalFlowControl(clientSocket, upstream, {
        ...flowControlOptions,
        onEvent: (ev) => {
          if (ev?.type === 'pause') flowControlStats.pauses += 1;
          else if (ev?.type === 'resume') flowControlStats.resumes += 1;
          else if (ev?.type === 'stall_cutoff') {
            flowControlStats.stallCutoffs += 1;
            logger?.warn?.(`[stackchan-supervisor] WS tunnel stalled (${ev.direction}, ${ev.bufferedBytes}B); cutting off`);
          }
        },
      });
    });

    upstream.on('error', (err) => {
      logTunnelError('upstream', err);
      if (!connected && !clientSocket.destroyed) {
        try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* ignore */ }
      } else {
        try { clientSocket.destroy(); } catch { /* ignore */ }
      }
      cleanup({ releaseFlow: true });
    });
    upstream.on('close', (hadError) => {
      logTunnelClose('upstream', hadError);
      upstreamClosed = true;
      const clientDraining = !hadError && !clientSocket.destroyed
        && clientSocket.writableLength > 0 && !clientSocket.writableFinished;
      if (clientDraining) {
        try { if (!clientSocket.writableEnded) clientSocket.end(); } catch { /* ignore */ }
        cleanup({ releaseFlow: false });
        return;
      }
      try { if (!clientSocket.destroyed) clientSocket.destroy(); } catch { /* ignore */ }
      cleanup({ releaseFlow: true });
    });
    clientSocket.on('close', (hadError) => {
      logTunnelClose('client', hadError);
      clientClosed = true;
      const upstreamDraining = !hadError && !upstream.destroyed
        && upstream.writableLength > 0 && !upstream.writableFinished;
      if (upstreamDraining) {
        try { if (!upstream.writableEnded) upstream.end(); } catch { /* ignore */ }
        cleanup({ releaseFlow: false });
        return;
      }
      try { if (!upstream.destroyed) upstream.destroy(); } catch { /* ignore */ }
      cleanup({ releaseFlow: true });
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
    drainingTarget = null;
    resolveWaiters(null);
    for (const sock of [...openTunnelSockets]) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    openTunnelSockets.clear();
    hardwareTunnels.clear();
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
    setDrainingTarget,
    getTarget: () => (target ? { ...target } : null),
    getDrainingTarget: () => (drainingTarget ? { ...drainingTarget } : null),
    getAddress: () => (listening ? server.address() : null),
    getStats: () => ({
      listening,
      target: target ? { ...target } : null,
      drainingTarget: drainingTarget ? { ...drainingTarget } : null,
      activeHttpRequests,
      activeUpgradeSockets: Math.floor(openTunnelSockets.size / 2),
      hardwareTunnelPorts: Array.from(hardwareTunnels.values()),
      cutovers,
      lastCutoverAt,
      flowControl: { ...flowControlStats },
      devices: connectionStats(),
    }),
  };
}
