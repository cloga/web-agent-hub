import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createSocketBackpressureGuard } from './flowControl.mjs';
import { DEFAULT_WS_PING_INTERVAL_MS, DEFAULT_WS_MAX_MISSED_PONGS, normalizeLivenessProbe } from './wsLiveness.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

function writeHttpError(socket, statusCode, statusText) {
  if (!socket.destroyed) {
    socket.write(`HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }
}

/**
 * Encode a single RFC 6455 WebSocket frame.
 */
export function encodeWsFrame(opcode, payload = Buffer.alloc(0), { masked = false, fin = true } = {}) {
  const data = Buffer.isBuffer(payload)
    ? payload
    : typeof payload === 'string'
      ? Buffer.from(payload, 'utf8')
      : Buffer.from(payload);

  const len = data.length;
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;

  let header;
  if (len < 126) {
    header = Buffer.from([b0, maskBit | len]);
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = b0;
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = b0;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  if (!masked) {
    return len === 0 ? header : Buffer.concat([header, data]);
  }

  const maskKey = crypto.randomBytes(4);
  const maskedPayload = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    maskedPayload[i] = data[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, maskedPayload]);
}

function buildClosePayload(code, reason) {
  const reasonBuf = reason ? Buffer.from(String(reason), 'utf8').subarray(0, 123) : Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(2 + reasonBuf.length);
  buf.writeUInt16BE(code & 0xffff, 0);
  if (reasonBuf.length > 0) reasonBuf.copy(buf, 2);
  return buf;
}

function sanitizeSocketErrorCode(err) {
  const raw = typeof err?.code === 'string' && err.code.trim()
    ? err.code.trim()
    : (typeof err?.name === 'string' && err.name.trim() && err.name !== 'Error' ? err.name.trim() : 'SOCKET_ERROR');
  return raw.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48) || 'SOCKET_ERROR';
}

/**
 * Create a lightweight RFC 6455 WebSocket server attached to an existing Node HTTP server.
 */
export function createWebSocketServer({
  httpServer,
  pathMatcher = (pathname) => pathname === '/ws' || pathname === '/stackChan/ws',
  authenticate = null,
  acceptUpgrade = () => true,
  maxPayloadBytes = 4 * 1024 * 1024,
  pingIntervalMs = DEFAULT_WS_PING_INTERVAL_MS,
  maxMissedPongs = DEFAULT_WS_MAX_MISSED_PONGS,
} = {}) {
  if (!httpServer || typeof httpServer.on !== 'function') {
    throw new TypeError('createWebSocketServer requires an httpServer');
  }

  const wss = new EventEmitter();
  wss.clients = new Set();
  const safeMaxMissed = Math.max(1, Math.min(10, Math.floor(Number(maxMissedPongs) || DEFAULT_WS_MAX_MISSED_PONGS)));

  let pingTimer = null;
  if (pingIntervalMs > 0) {
    pingTimer = setInterval(() => {
      for (const conn of wss.clients) {
        if (!conn.isAlive) {
          conn.missedPongs = (conn.missedPongs || 0) + 1;
          if (conn.missedPongs >= safeMaxMissed) {
            conn.close(1001, 'Ping timeout', { initiator: 'local_ping_timeout' });
            continue;
          }
        }
        conn.isAlive = false;
        conn.ping();
      }
    }, pingIntervalMs);
    pingTimer.unref?.();
  }

  const onUpgrade = async (req, socket, head) => {
    try {
      let url;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        writeHttpError(socket, 400, 'Bad Request');
        return;
      }

      if (!pathMatcher(url.pathname, req)) {
        writeHttpError(socket, 404, 'Not Found');
        return;
      }
      if (!acceptUpgrade(url, req)) {
        writeHttpError(socket, 503, 'Service Unavailable');
        return;
      }

      const wsKey = req.headers['sec-websocket-key'];
      const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
      if (!wsKey || typeof wsKey !== 'string' || upgradeHeader !== 'websocket') {
        writeHttpError(socket, 400, 'Bad Request');
        return;
      }

      let auth = null;
      if (typeof authenticate === 'function') {
        auth = await authenticate(req, url);
        if (!auth) {
          writeHttpError(socket, 401, 'Unauthorized');
          return;
        }
        if (socket.destroyed) {
          return;
        }
        if (!acceptUpgrade(url, req)) {
          writeHttpError(socket, 503, 'Service Unavailable');
          return;
        }
      }

      const accept = crypto
        .createHash('sha1')
        .update(`${wsKey.trim()}${WS_GUID}`)
        .digest('base64');

      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n` +
          '\r\n'
      );

      const conn = attachConnection({
        wss,
        req,
        url,
        auth,
        socket,
        maxPayloadBytes: Math.min(maxPayloadBytes, auth?.maxPayloadBytes ?? maxPayloadBytes),
      });

      wss.clients.add(conn);
      wss.emit('connection', conn);

      if (head && head.length > 0 && conn.readyState === 'open') {
        conn._ingest(head);
      }
    } catch {
      writeHttpError(socket, 500, 'Internal Server Error');
    }
  };

  httpServer.on('upgrade', onUpgrade);

  wss.close = ({ reason = 'Server shutting down' } = {}) => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    httpServer.off('upgrade', onUpgrade);
    for (const conn of Array.from(wss.clients)) {
      conn.close(1001, reason, { initiator: 'local_shutdown' });
    }
    wss.clients.clear();
  };

  return wss;
}

function attachConnection({ wss, req, url, auth, socket, maxPayloadBytes }) {
  try { socket?.setNoDelay?.(true); } catch { /* ignore */ }
  try { socket?.setKeepAlive?.(true, 15_000); } catch { /* ignore */ }
  const connectedAtMs = Date.now();
  const conn = new EventEmitter();
  conn.id = crypto.randomBytes(8).toString('hex');
  conn.req = req;
  conn.url = url;
  conn.auth = auth;
  conn.readyState = 'open';
  conn.isAlive = true;
  conn.missedPongs = 0;
  conn.connectedAtMs = connectedAtMs;
  conn.lastRxAtMs = null;
  conn.lastPingAtMs = null;
  conn.lastPongAtMs = null;
  conn.closeInitiator = '';
  conn.socketErrorCode = '';

  let buffer = Buffer.alloc(0);
  let fragOpcode = null;
  let fragChunks = [];
  let fragBytes = 0;
  let closed = false;
  const livenessWaiters = new Set();

  const backpressureGuard = createSocketBackpressureGuard(socket, {
    onStall: () => {
      if (!closed) conn.close(1008, 'Write buffer stalled');
      try { socket.destroy(); } catch { /* ignore */ }
    },
  });

  const notifyLivenessWaiters = (alive) => {
    if (livenessWaiters.size === 0) return;
    const list = Array.from(livenessWaiters);
    livenessWaiters.clear();
    for (const settle of list) {
      try { settle(alive); } catch { /* ignore */ }
    }
  };

  const markAlive = () => {
    conn.lastRxAtMs = Date.now();
    conn.isAlive = true;
    conn.missedPongs = 0;
    notifyLivenessWaiters(true);
  };

  const finalizeClose = (code, reason, { initiator = 'local_close', errorCode = '', probeAttempts, probeTimeoutMs, protocolDiag } = {}) => {
    if (closed) {
      return;
    }
    closed = true;
    conn.readyState = 'closed';
    backpressureGuard.cleanup();
    const closedAtMs = Date.now();
    const resolvedInitiator = String(initiator || '').trim() || 'local_close';
    const resolvedErrorCode = String(errorCode || conn.socketErrorCode || '').trim();
    conn.closeInitiator = resolvedInitiator;
    if (resolvedErrorCode) conn.socketErrorCode = resolvedErrorCode;
    const durationMs = Math.max(0, closedAtMs - connectedAtMs);
    const lastRxAgeMs = conn.lastRxAtMs !== null ? Math.max(0, closedAtMs - conn.lastRxAtMs) : null;
    const lastPongAgeMs = conn.lastPongAtMs !== null ? Math.max(0, closedAtMs - conn.lastPongAtMs) : null;
    wss.clients.delete(conn);
    notifyLivenessWaiters(false);
    conn.emit('close', {
      code,
      reason,
      initiator: resolvedInitiator,
      durationMs,
      lastRxAgeMs,
      lastPongAgeMs,
      errorCode: resolvedErrorCode,
      ...(probeAttempts !== undefined ? { probeAttempts, probeTimeoutMs } : {}),
      ...(protocolDiag ? { protocolDiag } : {}),
    });
  };

  const safeWrite = (frame, { critical = false } = {}) => {
    if (conn.readyState !== 'open' || socket.destroyed || !socket.writable) {
      return false;
    }
    if (!critical && !backpressureGuard.canWrite(frame.length)) {
      return false;
    }
    try {
      socket.write(frame);
      backpressureGuard.noteWrite();
      return true;
    } catch (err) {
      const errorCode = sanitizeSocketErrorCode(err);
      if (!conn.socketErrorCode) conn.socketErrorCode = errorCode;
      finalizeClose(1006, '', { initiator: 'tcp_error', errorCode });
      return false;
    }
  };

  conn.getFlowControlStats = () => backpressureGuard.getStats();
  conn.sendText = (str) => safeWrite(encodeWsFrame(OP.TEXT, Buffer.from(String(str), 'utf8')));
  conn.sendJson = (obj) => conn.sendText(JSON.stringify(obj));
  conn.sendBinary = (buf) => safeWrite(encodeWsFrame(OP.BINARY, Buffer.isBuffer(buf) ? buf : Buffer.from(buf)));
  conn.ping = (payload = Buffer.alloc(0)) => {
    const ok = safeWrite(encodeWsFrame(OP.PING, payload), { critical: true });
    if (ok) conn.lastPingAtMs = Date.now();
    return ok;
  };

  conn.probeAlive = ({ timeoutMs, attempts, closeOnFail = true, signal = null } = {}) => {
    if (closed || conn.readyState !== 'open' || socket.destroyed || !socket.writable || signal?.aborted) {
      return Promise.resolve(false);
    }
    const { timeoutMs: budget, attempts: maxAttempts } = normalizeLivenessProbe(timeoutMs, attempts);
    const startedAt = performance.now();
    const tag = Buffer.from(`probe-${crypto.randomBytes(4).toString('hex')}`, 'utf8');
    return new Promise((resolve) => {
      let settled = false;
      let timer, sent = 0;
      const cleanup = () => {
        clearTimeout(timer);
        livenessWaiters.delete(finish);
        signal?.removeEventListener?.('abort', onAbort);
      };
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ok);
      };
      const onAbort = () => finish(false);
      const sendProbe = () => {
        if (settled) return;
        if (!conn.ping(tag)) { finish(false); return; }
        sent += 1;
        const windowEnd = startedAt + budget * sent / maxAttempts;
        timer = setTimeout(() => {
          if (settled) return;
          if (sent < maxAttempts && performance.now() < startedAt + budget) {
            sendProbe();
            return;
          }
          finish(false);
          if (!closed && closeOnFail !== false && sent === maxAttempts) {
            conn.close(1001, 'Liveness probe timeout', { initiator: 'local_ping_timeout', probeAttempts: sent, probeTimeoutMs: budget });
          }
        }, Math.max(0, Math.ceil(windowEnd - performance.now())));
      };
      livenessWaiters.add(finish);
      signal?.addEventListener?.('abort', onAbort, { once: true });
      sendProbe();
    });
  };

  conn.close = (code = 1000, reason = '', opts = null) => {
    if (closed) return;
    const initiator = typeof opts?.initiator === 'string' && opts.initiator.trim()
      ? opts.initiator.trim()
      : 'local_close';
    if (!socket.destroyed && socket.writable) {
      try {
        socket.write(encodeWsFrame(OP.CLOSE, buildClosePayload(code, reason)));
        socket.end();
      } catch { /* ignore */ }
    }
    finalizeClose(code, reason, {
      initiator, probeAttempts: opts?.probeAttempts, probeTimeoutMs: opts?.probeTimeoutMs, protocolDiag: opts?.protocolDiag,
    });
  };

  const closeProtocolError = (reason, frame = buffer) => {
    const b0 = frame[0];
    const b1 = frame[1];
    const masked = (b1 & 0x80) !== 0;
    const payloadLenByte = b1 & 0x7f;
    const extendedLenBytes = payloadLenByte === 126 ? 2 : payloadLenByte === 127 ? 8 : 0;
    const headerBytes = 2 + extendedLenBytes + (masked ? 4 : 0);
    conn.close(1002, reason, {
      protocolDiag: {
        frameHex: frame.subarray(0, Math.min(frame.length, headerBytes, 6)).toString('hex'),
        opcode: b0 & 0x0f,
        fin: (b0 & 0x80) !== 0,
        masked,
        payloadLenByte,
        bufferedBytes: frame.length,
      },
    });
  };

  const processBuffer = () => {
    while (conn.readyState === 'open' && buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (!masked) {
        closeProtocolError('Client frames must be masked');
        return;
      }

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(maxPayloadBytes)) {
          conn.close(1009, 'Message too big');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (opcode >= 0x8 && (!fin || payloadLen > 125)) {
        closeProtocolError('Invalid control frame');
        return;
      }
      if (payloadLen > maxPayloadBytes) {
        conn.close(1009, 'Message too big');
        return;
      }

      const frameLen = offset + 4 + payloadLen;
      if (buffer.length < frameLen) return;

      const frameStart = buffer;
      const maskKey = frameStart.subarray(offset, offset + 4);
      const rawPayload = frameStart.subarray(offset + 4, frameLen);
      buffer = frameStart.subarray(frameLen);

      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i += 1) {
        payload[i] = rawPayload[i] ^ maskKey[i & 3];
      }

      if (opcode === OP.PING) {
        markAlive();
        safeWrite(encodeWsFrame(OP.PONG, payload), { critical: true });
        continue;
      }
      if (opcode === OP.PONG) {
        conn.lastPongAtMs = Date.now();
        markAlive();
        continue;
      }
      if (opcode === OP.CLOSE) {
        conn.lastRxAtMs = Date.now();
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        if (!socket.destroyed && socket.writable) {
          try {
            socket.write(encodeWsFrame(OP.CLOSE, payload.subarray(0, 125)));
            socket.end();
          } catch { /* ignore */ }
        }
        finalizeClose(code, reason, { initiator: 'remote_close_frame' });
        return;
      }

      if (opcode === OP.TEXT || opcode === OP.BINARY) {
        if (fragOpcode !== null) {
          closeProtocolError('Unexpected new data frame during fragmentation', frameStart);
          return;
        }
        markAlive();
        if (fin) {
          conn.emit(opcode === OP.TEXT ? 'text' : 'binary', opcode === OP.TEXT ? payload.toString('utf8') : payload);
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
          fragBytes = payload.length;
        }
        continue;
      }

      if (opcode === OP.CONT) {
        if (fragOpcode === null) {
          closeProtocolError('Unexpected continuation frame', frameStart);
          return;
        }
        fragBytes += payload.length;
        if (fragBytes > maxPayloadBytes) {
          conn.close(1009, 'Message too big');
          return;
        }
        markAlive();
        fragChunks.push(payload);
        if (fin) {
          const assembled = Buffer.concat(fragChunks, fragBytes);
          const assembledOpcode = fragOpcode;
          fragOpcode = null;
          fragChunks = [];
          fragBytes = 0;
          conn.emit(
            assembledOpcode === OP.TEXT ? 'text' : 'binary',
            assembledOpcode === OP.TEXT ? assembled.toString('utf8') : assembled
          );
        }
        continue;
      }

      closeProtocolError('Unsupported opcode', frameStart);
      return;
    }
  };

  conn._ingest = (chunk) => {
    if (conn.readyState !== 'open' || !chunk || chunk.length === 0) {
      return;
    }
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    processBuffer();
  };

  socket.on('data', conn._ingest);

  socket.on('error', (err) => {
    const errorCode = sanitizeSocketErrorCode(err);
    if (!conn.socketErrorCode) conn.socketErrorCode = errorCode;
    if (conn.listenerCount('error') > 0) {
      conn.emit('error', err);
    }
    finalizeClose(1006, '', { initiator: 'tcp_error', errorCode });
  });

  socket.on('end', () => {
    if (!socket.destroyed) socket.destroy();
    finalizeClose(1006, '', { initiator: 'remote_eof' });
  });

  socket.on('close', (hadError) => {
    const hasErr = Boolean(hadError || conn.socketErrorCode);
    finalizeClose(1006, '', {
      initiator: hasErr ? 'tcp_error' : 'remote_eof',
      errorCode: hasErr ? (conn.socketErrorCode || 'SOCKET_ERROR') : '',
    });
  });

  return conn;
}
