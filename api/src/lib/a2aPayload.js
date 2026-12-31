'use strict';

const crypto = require('node:crypto');
const { sanitizeId } = require('./protocol');

const A2A_PROTOCOL_VERSION = 'a2a-payload-v1';
const A2A_INLINE_MAX_CHARS = 12000;
const A2A_INLINE_MAX_BYTES = 12000;
const A2A_COLLAB_SUMMARY_INLINE_CHARS = 1200;
const A2A_DEFAULT_PAGE_BYTES = 8192;
const A2A_MAX_PAGE_BYTES = 32768;
const A2A_MIN_PAGE_BYTES = 256;
const A2A_ARTIFACT_PREFIX = 'a2a_';
const A2A_ARTIFACT_ID_RE = /^a2a_[a-zA-Z0-9_-]{8,64}$/;

function isA2aArtifactId(id) {
  return typeof id === 'string' && id.startsWith(A2A_ARTIFACT_PREFIX) && A2A_ARTIFACT_ID_RE.test(id);
}

function buildA2aPayloadPagePath(sessionId, artifactId) {
  return `/api/a2a/payloads/${encodeURIComponent(String(sessionId || ''))}/${encodeURIComponent(String(artifactId || ''))}/page`;
}

async function spillA2aTextPayload(
  store,
  {
    scopeSessionId,
    text,
    inlineMaxChars = A2A_INLINE_MAX_CHARS,
    inlineMaxBytes = A2A_INLINE_MAX_BYTES,
    kind = 'a2a_result',
    filename = 'a2a-result.txt',
    createdBy = '',
  } = {}
) {
  const raw = String(text ?? '').trim();
  const totalChars = raw.length;
  const totalBytes = Buffer.byteLength(raw, 'utf8');
  const maxChars = Number.isFinite(Number(inlineMaxChars)) && Number(inlineMaxChars) > 0
    ? Math.floor(Number(inlineMaxChars))
    : A2A_INLINE_MAX_CHARS;
  const maxBytes = Number.isFinite(Number(inlineMaxBytes)) && Number(inlineMaxBytes) > 0
    ? Math.floor(Number(inlineMaxBytes))
    : A2A_INLINE_MAX_BYTES;

  if (totalChars <= maxChars && totalBytes <= maxBytes) {
    return {
      text: raw,
      truncated: false,
      totalChars,
      totalBytes,
      payloadRef: null,
    };
  }

  let preview = totalChars > maxChars ? raw.slice(0, maxChars) : raw;
  if (Buffer.byteLength(preview, 'utf8') > maxBytes) {
    preview = sliceUtf8Page(Buffer.from(preview, 'utf8'), 0, maxBytes).content;
  }
  let payloadRef = null;
  const safeSessionId = sanitizeId(scopeSessionId);

  if (store && typeof store.saveRoomArtifact === 'function' && safeSessionId) {
    const artifactId = `${A2A_ARTIFACT_PREFIX}${crypto.randomBytes(10).toString('hex')}`;
    const mime = 'text/plain; charset=utf-8';
    try {
      await store.saveRoomArtifact(safeSessionId, {
        artifactId,
        kind,
        filename,
        mime,
        content: raw,
        createdBy,
      });
      payloadRef = {
        protocol: A2A_PROTOCOL_VERSION,
        sessionId: safeSessionId,
        artifactId,
        totalChars,
        totalBytes,
        mime,
        pagePath: buildA2aPayloadPagePath(safeSessionId, artifactId),
      };
    } catch {
      payloadRef = null;
    }
  }

  return {
    text: preview,
    truncated: true,
    totalChars,
    totalBytes,
    payloadRef,
  };
}

function buildA2aPayloadMeta(entry) {
  const rawChars = Number(entry?.totalChars ?? entry?.payloadRef?.totalChars);
  const rawBytes = Number(entry?.totalBytes ?? entry?.payloadRef?.totalBytes);
  const totalChars = Number.isFinite(rawChars) && rawChars >= 0 ? Math.floor(rawChars) : 0;
  const totalBytes = Number.isFinite(rawBytes) && rawBytes >= 0 ? Math.floor(rawBytes) : 0;
  const meta = {
    truncated: Boolean(entry?.truncated),
    totalChars,
    totalBytes,
  };
  if (entry?.payloadRef && typeof entry.payloadRef === 'object') {
    meta.payloadRef = entry.payloadRef;
  }
  return meta;
}

function normalizeA2aAnswer(result, inlineMaxChars = A2A_INLINE_MAX_CHARS) {
  const valid = result && typeof result === 'object' && !Array.isArray(result);
  const trimmed = valid && typeof result.answer === 'string' ? result.answer.trim() : '';
  const exceeded = trimmed.length > inlineMaxChars;
  const answer = exceeded ? trimmed.slice(0, inlineMaxChars) : trimmed;
  const trimmedBytes = Buffer.byteLength(trimmed, 'utf8');
  const rawChars = valid ? Number(result.totalChars ?? result.payloadRef?.totalChars) : NaN;
  const rawBytes = valid ? Number(result.totalBytes ?? result.payloadRef?.totalBytes) : NaN;
  return {
    answer,
    ...buildA2aPayloadMeta({
      truncated: Boolean((valid && result.truncated) || exceeded),
      totalChars: Number.isFinite(rawChars) && rawChars >= trimmed.length ? Math.floor(rawChars) : trimmed.length,
      totalBytes: Number.isFinite(rawBytes) && rawBytes >= trimmedBytes ? Math.floor(rawBytes) : trimmedBytes,
      payloadRef: valid && result.payloadRef && typeof result.payloadRef === 'object' ? result.payloadRef : null,
    }),
  };
}

async function maybeSpillA2aReplyBody(store, body, opts = {}) {
  if (!body || typeof body.answer !== 'string') return body;
  const trimmed = body.answer.trim();
  const maxChars = Number.isFinite(Number(opts.inlineMaxChars)) && Number(opts.inlineMaxChars) > 0
    ? Math.floor(Number(opts.inlineMaxChars)) : A2A_INLINE_MAX_CHARS;
  const maxBytes = Number.isFinite(Number(opts.inlineMaxBytes)) && Number(opts.inlineMaxBytes) > 0
    ? Math.floor(Number(opts.inlineMaxBytes)) : A2A_INLINE_MAX_BYTES;
  if (trimmed.length <= maxChars && Buffer.byteLength(trimmed, 'utf8') <= maxBytes) return body;
  const spilled = await spillA2aTextPayload(store, { ...opts, text: body.answer, inlineMaxChars: maxChars, inlineMaxBytes: maxBytes });
  return { ...body, answer: spilled.text, ...buildA2aPayloadMeta(spilled) };
}

function sliceUtf8Page(buffer, offset = 0, limit = A2A_DEFAULT_PAGE_BYTES) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer ?? ''), 'utf8');
  const totalBytes = buf.length;

  const parsedOffset = Number(offset);
  let safeOffset = Number.isFinite(parsedOffset) && parsedOffset > 0
    ? Math.min(totalBytes, Math.floor(parsedOffset))
    : 0;

  // Advance past any UTF-8 continuation bytes (0x80..0xbf) so start never splits a multi-byte char.
  while (safeOffset < totalBytes && (buf[safeOffset] & 0xc0) === 0x80) {
    safeOffset += 1;
  }

  const parsedLimit = Number(limit);
  const safeLimit = Number.isFinite(parsedLimit)
    ? Math.max(A2A_MIN_PAGE_BYTES, Math.min(A2A_MAX_PAGE_BYTES, Math.floor(parsedLimit)))
    : A2A_DEFAULT_PAGE_BYTES;

  let end = Math.min(totalBytes, safeOffset + safeLimit);
  // Back up if end falls inside a multi-byte UTF-8 sequence (next byte is a continuation byte).
  if (end < totalBytes && (buf[end] & 0xc0) === 0x80) {
    let adjusted = end;
    while (adjusted > safeOffset && (buf[adjusted] & 0xc0) === 0x80) {
      adjusted -= 1;
    }
    if (adjusted > safeOffset) {
      end = adjusted;
    }
  }

  const slice = buf.subarray(safeOffset, end);
  return {
    offset: safeOffset,
    limit: safeLimit,
    bytesReturned: slice.length,
    totalBytes,
    nextOffset: end,
    eof: end >= totalBytes,
    content: slice.toString('utf8'),
  };
}

async function readA2aPayloadPage(store, { sessionId, artifactId, offset = 0, limit = A2A_DEFAULT_PAGE_BYTES } = {}) {
  const safeSessionId = sanitizeId(sessionId);
  if (!safeSessionId || !isA2aArtifactId(artifactId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ARTIFACT_ID',
      error: 'Valid sessionId and a2a_ artifactId are required.',
    };
  }
  if (!store || typeof store.getRoomArtifact !== 'function') {
    return {
      ok: false,
      status: 404,
      code: 'NOT_FOUND',
      error: 'Payload artifact not found.',
    };
  }

  const record = await store.getRoomArtifact(safeSessionId, artifactId);
  if (!record) {
    return {
      ok: false,
      status: 404,
      code: 'NOT_FOUND',
      error: 'Payload artifact not found.',
    };
  }

  const buf = Buffer.isBuffer(record.buffer)
    ? record.buffer
    : Buffer.from(String(record.content ?? ''), 'utf8');

  return {
    ok: true,
    protocol: A2A_PROTOCOL_VERSION,
    sessionId: safeSessionId,
    artifactId,
    ...sliceUtf8Page(buf, offset, limit),
  };
}

module.exports = {
  A2A_PROTOCOL_VERSION,
  A2A_INLINE_MAX_CHARS,
  A2A_INLINE_MAX_BYTES,
  A2A_COLLAB_SUMMARY_INLINE_CHARS,
  A2A_DEFAULT_PAGE_BYTES,
  A2A_MAX_PAGE_BYTES,
  A2A_ARTIFACT_PREFIX,
  isA2aArtifactId,
  buildA2aPayloadPagePath,
  spillA2aTextPayload,
  buildA2aPayloadMeta,
  normalizeA2aAnswer,
  maybeSpillA2aReplyBody,
  sliceUtf8Page,
  readA2aPayloadPage,
};
