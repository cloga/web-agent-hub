export const MIN_PROTOCOL_VERSION = 1;
export const MAX_PROTOCOL_VERSION = 2;

export const BINARY_FRAME_KIND = Object.freeze({
  HCHUNK: 1,
  HBODY: 2,
  WBIN: 3,
  WTEXT: 4,
});

const VALID_FRAME_KINDS = new Set(Object.values(BINARY_FRAME_KIND));
export const BINARY_FRAME_CONTENT_TYPE = 'application/vnd.wah.frame-v2';
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

export const DEFAULT_CHUNK_BYTES = 256 * 1024;
export const DEFAULT_WINDOW_BYTES = 4 * 1024 * 1024;
export const DEFAULT_STALL_TIMEOUT_MS = 60_000;

export function resolveClientProtocolVersion(env = process.env, envKey = 'HUB_PROTOCOL_VERSION') {
  const raw = env && env[envKey] !== undefined ? String(env[envKey]).trim() : '';
  if (!raw) return MAX_PROTOCOL_VERSION;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < MIN_PROTOCOL_VERSION) {
    return MAX_PROTOCOL_VERSION;
  }
  return Math.min(parsed, MAX_PROTOCOL_VERSION);
}

export function negotiateProtocol(offered, maxSupported = MAX_PROTOCOL_VERSION) {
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

export function encodeBinaryFrame(kind, id, payload = Buffer.alloc(0)) {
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

export function decodeBinaryFrame(raw) {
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

export function encodeHeaderMetadata(value) {
  const clean = String(value ?? '').replace(/[\0\r\n]/g, '').trim();
  return encodeURIComponent(clean);
}

export function buildBinaryAttachmentHeaders({
  authHeaders = {},
  filename,
  mime,
  memberId = '',
  relativePath = '',
  contentType = 'application/octet-stream',
} = {}) {
  const headers = {
    ...authHeaders,
    'Content-Type': contentType,
    'X-Hub-Protocol': String(MAX_PROTOCOL_VERSION),
    'X-Hub-Filename': encodeHeaderMetadata(filename || 'attachment.bin'),
    'X-Hub-Mime': String(mime || 'application/octet-stream').replace(/[\0\r\n]/g, '').trim(),
  };
  if (memberId) {
    headers['X-Hub-Member-Id'] = String(memberId).replace(/[\0\r\n]/g, '').trim();
  }
  if (relativePath) {
    headers['X-Hub-Relative-Path'] = encodeHeaderMetadata(relativePath);
  }
  return headers;
}

export function applyNegotiatedProtocol(target, hbData, env = process.env) {
  if (!target || !hbData || typeof hbData !== 'object') return;
  target.negotiatedProtocol = negotiateProtocol(
    hbData.negotiatedProtocol ?? hbData.protocol,
    resolveClientProtocolVersion(env),
  );
}

export async function postInlineAttachment({
  baseUrl,
  authHeaders,
  memberId,
  file,
  buffer,
  protocolVersion = 1,
  onDowngrade = null,
  fetchImpl,
}) {
  if (Number(protocolVersion) >= 2) {
    const binRes = await fetchImpl(`${baseUrl}/api/attachments`, {
      method: 'POST',
      headers: buildBinaryAttachmentHeaders({
        authHeaders,
        filename: file.filename,
        mime: file.mime,
        memberId,
        relativePath: file.relativePath || '',
        contentType: 'application/octet-stream',
      }),
      body: buffer,
    });
    if (binRes.status !== 415 && binRes.status !== 400) return binRes;
    try { onDowngrade?.(1); } catch {}
  }
  return fetchImpl(`${baseUrl}/api/attachments`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      memberId,
      filename: file.filename,
      mime: file.mime,
      relativePath: file.relativePath || '',
      dataBase64: buffer.toString('base64'),
    }),
  });
}
