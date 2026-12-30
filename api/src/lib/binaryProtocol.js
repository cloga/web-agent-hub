'use strict';

const MIN_PROTOCOL_VERSION = 1;
const MAX_PROTOCOL_VERSION = 2;

const BINARY_FRAME_KIND = Object.freeze({
  HCHUNK: 1,
  HBODY: 2,
  WBIN: 3,
  WTEXT: 4,
});

const VALID_FRAME_KINDS = new Set(Object.values(BINARY_FRAME_KIND));
const BINARY_FRAME_CONTENT_TYPE = 'application/vnd.wah.frame-v2';
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

const DEFAULT_CHUNK_BYTES = 256 * 1024;
const DEFAULT_WINDOW_BYTES = 4 * 1024 * 1024;
const DEFAULT_STALL_TIMEOUT_MS = 60_000;

function resolveServerProtocolCap(env = process.env, envKey = 'HUB_PROTOCOL_VERSION') {
  const raw = env && env[envKey] !== undefined ? String(env[envKey]).trim() : '';
  if (!raw) return MAX_PROTOCOL_VERSION;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < MIN_PROTOCOL_VERSION) {
    return MAX_PROTOCOL_VERSION;
  }
  return Math.min(parsed, MAX_PROTOCOL_VERSION);
}

function negotiateProtocol(offered, maxSupported = MAX_PROTOCOL_VERSION) {
  const cap = Number.isInteger(maxSupported) && maxSupported >= MIN_PROTOCOL_VERSION
    ? Math.min(maxSupported, MAX_PROTOCOL_VERSION)
    : MAX_PROTOCOL_VERSION;
  if (offered === undefined || offered === null || offered === '') return MIN_PROTOCOL_VERSION;
  const numeric = typeof offered === 'string' ? Number(offered.trim()) : Number(offered);
  if (!Number.isFinite(numeric) || numeric < MIN_PROTOCOL_VERSION) return MIN_PROTOCOL_VERSION;
  return Math.max(MIN_PROTOCOL_VERSION, Math.min(Math.floor(numeric), cap));
}

function toPayloadBuffer(payload) {
  if (payload === undefined || payload === null) return Buffer.alloc(0);
  if (Buffer.isBuffer(payload)) return payload;
  if (payload instanceof Uint8Array) return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  if (payload instanceof ArrayBuffer) return Buffer.from(payload);
  if (typeof payload === 'string') return Buffer.from(payload, 'utf8');
  throw new TypeError('Binary frame payload must be a Buffer, Uint8Array, ArrayBuffer, or string.');
}

function encodeBinaryFrame(kind, id, payload = Buffer.alloc(0)) {
  if (!VALID_FRAME_KINDS.has(kind)) {
    throw new RangeError(`Invalid binary frame kind: ${kind}`);
  }
  const idStr = typeof id === 'string' ? id : String(id ?? '');
  if (!idStr || /[\0\r\n]/.test(idStr)) {
    throw new RangeError('Binary frame id must be a non-empty string without NUL/CR/LF.');
  }
  const idBuf = Buffer.from(idStr, 'utf8');
  if (idBuf.length === 0 || idBuf.length > 255) {
    throw new RangeError(`Binary frame id must be 1..255 UTF-8 bytes (got ${idBuf.length}).`);
  }
  const bodyBuf = toPayloadBuffer(payload);
  const frame = Buffer.allocUnsafe(2 + idBuf.length + bodyBuf.length);
  frame[0] = kind;
  frame[1] = idBuf.length;
  idBuf.copy(frame, 2);
  if (bodyBuf.length > 0) bodyBuf.copy(frame, 2 + idBuf.length);
  return frame;
}

function decodeBinaryFrame(raw) {
  let buf;
  try {
    buf = toPayloadBuffer(raw);
  } catch {
    return null;
  }
  if (buf.length < 3) return null;
  const kind = buf[0];
  if (!VALID_FRAME_KINDS.has(kind)) return null;
  const idLen = buf[1];
  if (idLen === 0 || buf.length < 2 + idLen) return null;
  let id;
  try {
    id = UTF8_FATAL_DECODER.decode(buf.subarray(2, 2 + idLen));
  } catch {
    return null;
  }
  if (!id || /[\0\r\n]/.test(id)) return null;
  const payload = buf.subarray(2 + idLen);
  return { kind, id, payload };
}

function createSlidingWindowSender({
  id,
  payload,
  kind = BINARY_FRAME_KIND.HCHUNK,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  windowBytes = DEFAULT_WINDOW_BYTES,
  stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
  onFrame,
  onEnd,
  onStall,
} = {}) {
  if (typeof onFrame !== 'function') {
    throw new TypeError('createSlidingWindowSender requires an onFrame callback.');
  }
  const buf = toPayloadBuffer(payload);
  const sliceSize = Math.max(1, Math.floor(Number(chunkBytes) || DEFAULT_CHUNK_BYTES));
  const maxWindow = Math.max(sliceSize, Math.floor(Number(windowBytes) || DEFAULT_WINDOW_BYTES));
  const stallMs = Math.max(10, Math.floor(Number(stallTimeoutMs) || DEFAULT_STALL_TIMEOUT_MS));

  let offset = 0;
  let inFlightBytes = 0;
  let chunksSent = 0;
  let ackedBytes = 0;
  let finished = false;
  let aborted = false;
  let pumping = false;
  let pumpPending = false;
  let stallTimer = null;
  let resolveRun = null;

  const clearStallTimer = () => {
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };

  const finish = (result) => {
    if (finished) return;
    finished = true;
    clearStallTimer();
    const done = resolveRun;
    resolveRun = null;
    if (done) done(result);
  };

  const armStallTimer = () => {
    clearStallTimer();
    if (finished || aborted || offset >= buf.length) return;
    stallTimer = setTimeout(() => {
      stallTimer = null;
      if (finished || aborted) return;
      aborted = true;
      const info = {
        id,
        reason: 'stall_timeout',
        inFlightBytes,
        offset,
        totalBytes: buf.length,
        stallTimeoutMs: stallMs,
      };
      try { onStall?.(info); } catch {}
      finish({ ok: false, ...info });
    }, stallMs);
    stallTimer.unref?.();
  };

  const pump = () => {
    if (finished || aborted) return;
    if (pumping) {
      pumpPending = true;
      return;
    }
    pumping = true;
    try {
      do {
        pumpPending = false;
        while (!finished && !aborted && offset < buf.length && inFlightBytes < maxWindow) {
          const availableWindow = maxWindow - inFlightBytes;
          const nextBytes = Math.min(sliceSize, availableWindow, buf.length - offset);
          if (nextBytes <= 0) break;
          const end = offset + nextBytes;
          const chunk = buf.subarray(offset, end);
          const frame = encodeBinaryFrame(kind, id, chunk);
          offset = end;
          inFlightBytes += chunk.length;
          chunksSent += 1;
          onFrame(frame, { offset, chunkBytes: chunk.length, totalBytes: buf.length, inFlightBytes });
        }
      } while (pumpPending && !finished && !aborted);

      if (!finished && !aborted) {
        if (offset >= buf.length) {
          clearStallTimer();
          finish({ ok: true, id, totalBytes: buf.length, chunksSent });
          try { onEnd?.({ id, totalBytes: buf.length, chunksSent }); } catch {}
        } else {
          armStallTimer();
        }
      }
    } finally {
      pumping = false;
    }
  };

  function ack(bytes) {
    if (finished || aborted) return;
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return;
    const credit = Math.floor(n);
    inFlightBytes = Math.max(0, inFlightBytes - credit);
    ackedBytes += credit;
    pump();
  }

  function abort(reason = 'aborted') {
    if (finished || aborted) return;
    aborted = true;
    finish({ ok: false, id, reason, offset, totalBytes: buf.length, inFlightBytes });
  }

  function run() {
    if (finished) {
      return Promise.resolve({ ok: !aborted, id, totalBytes: buf.length, chunksSent });
    }
    return new Promise((resolve) => {
      resolveRun = resolve;
      pump();
    });
  }

  function getStats() {
    return {
      id,
      offset,
      totalBytes: buf.length,
      inFlightBytes,
      ackedBytes,
      chunksSent,
      windowBytes: maxWindow,
      chunkBytes: sliceSize,
      finished,
      aborted,
    };
  }

  return { run, ack, abort, getStats };
}

module.exports = {
  MIN_PROTOCOL_VERSION,
  MAX_PROTOCOL_VERSION,
  BINARY_FRAME_KIND,
  BINARY_FRAME_CONTENT_TYPE,
  DEFAULT_CHUNK_BYTES,
  DEFAULT_WINDOW_BYTES,
  DEFAULT_STALL_TIMEOUT_MS,
  resolveServerProtocolCap,
  negotiateProtocol,
  encodeBinaryFrame,
  decodeBinaryFrame,
  createSlidingWindowSender,
};
