'use strict';

const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, authenticateMemberRequest } = require('../lib/auth');
const { authorizeDeviceGatewaySessionAccess, resolveDeviceGatewayArchivedPhase } = require('../lib/deviceGatewayAuth');
const { sanitizeCaptureUploadGrant } = require('../lib/deviceRegistry');
const { sessionHasImage, hasScreenGrant } = require('../lib/deviceScreenImage');
const { attachmentSegment } = require('../lib/attachmentScope');
const { ROLES, sanitizeId } = require('../lib/protocol');
const {
  BINARY_FRAME_CONTENT_TYPE,
  BINARY_FRAME_KIND,
  decodeBinaryFrame,
  resolveServerProtocolCap,
} = require('../lib/binaryProtocol');
const { buildContentDisposition, getStore } = require('../lib/store');

const BINARY_UPLOAD_ALLOWED_KINDS = new Set([
  BINARY_FRAME_KIND.HCHUNK,
  BINARY_FRAME_KIND.HBODY,
  BINARY_FRAME_KIND.WBIN,
]);

function readRequestHeader(request, name) {
  const target = String(name || '').toLowerCase();
  const headers = request?.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return String(headers.get(target) ?? '');
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (String(k).toLowerCase() === target) return String(v ?? '');
    }
  }
  return '';
}

function decodeMetadataHeader(raw, { decodeUri = false } = {}) {
  if (/[\0\r\n]/.test(raw)) return { ok: false, error: 'Invalid metadata header.' };
  const trimmed = raw.trim();
  if (!decodeUri) return { ok: true, value: trimmed };
  try {
    const decoded = decodeURIComponent(trimmed);
    if (/[\0\r\n]/.test(decoded)) return { ok: false, error: 'Invalid metadata header.' };
    return { ok: true, value: decoded };
  } catch {
    return { ok: false, error: 'Invalid encoded metadata header.' };
  }
}

async function parseUploadRequest(request) {
  const rawContentType = readRequestHeader(request, 'content-type');
  const contentType = rawContentType.split(';')[0].trim().toLowerCase();
  const isBinaryUpload = Boolean(
    contentType === BINARY_FRAME_CONTENT_TYPE
    || (contentType && contentType !== 'application/json' && !contentType.endsWith('+json')),
  );

  if (!isBinaryUpload) {
    let body = {};
    try {
      body = await request.json();
    } catch {
      return { ok: false, status: 400, jsonBody: { error: 'Invalid JSON body.' } };
    }
    return {
      ok: true,
      mode: 'json',
      sessionId: body?.sessionId,
      memberId: body?.memberId,
      filename: body?.filename || 'upload',
      mime: body?.mime || 'application/octet-stream',
      relativePath: body?.relativePath || '',
      dataBase64: body?.dataBase64,
    };
  }

  if (resolveServerProtocolCap(process.env) < 2) {
    return {
      ok: false,
      status: 415,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { error: 'Protocol 2 binary upload is disabled.', code: 'PROTOCOL_V2_DISABLED' },
    };
  }

  const filenameHdr = decodeMetadataHeader(readRequestHeader(request, 'x-hub-filename'), { decodeUri: true });
  const relativePathHdr = decodeMetadataHeader(readRequestHeader(request, 'x-hub-relative-path'), { decodeUri: true });
  const mimeHdr = decodeMetadataHeader(readRequestHeader(request, 'x-hub-mime'));
  const memberIdHdr = decodeMetadataHeader(readRequestHeader(request, 'x-hub-member-id'));
  const sessionIdHdr = decodeMetadataHeader(readRequestHeader(request, 'x-hub-session-id'));
  for (const check of [filenameHdr, relativePathHdr, mimeHdr, memberIdHdr, sessionIdHdr]) {
    if (!check.ok) return { ok: false, status: 400, jsonBody: { error: check.error } };
  }

  const fallbackMime = contentType === BINARY_FRAME_CONTENT_TYPE ? 'application/octet-stream' : contentType;
  return {
    ok: true,
    mode: 'binary',
    contentType,
    sessionId: sessionIdHdr.value,
    memberId: memberIdHdr.value,
    filename: filenameHdr.value || 'upload',
    mime: mimeHdr.value || fallbackMime || 'application/octet-stream',
    relativePath: relativePathHdr.value || '',
  };
}

async function resolveUploadBuffer(request, parsed) {
  if (parsed.mode === 'json') {
    const dataBase64 = String(parsed.dataBase64 || '').trim();
    if (!dataBase64) return { ok: false, status: 400, jsonBody: { error: 'dataBase64 is required.' } };
    try {
      return { ok: true, buffer: Buffer.from(dataBase64, 'base64') };
    } catch {
      return { ok: false, status: 400, jsonBody: { error: 'Invalid base64 payload.' } };
    }
  }

  let rawBuffer;
  try {
    if (typeof request.arrayBuffer === 'function') {
      const ab = await request.arrayBuffer();
      rawBuffer = Buffer.isBuffer(ab) ? ab : Buffer.from(ab);
    } else if (Buffer.isBuffer(request.body)) {
      rawBuffer = request.body;
    } else {
      return { ok: false, status: 400, jsonBody: { error: 'Unable to read binary body.' } };
    }
  } catch {
    return { ok: false, status: 400, jsonBody: { error: 'Invalid binary payload.' } };
  }

  let buffer = rawBuffer;
  if (parsed.contentType === BINARY_FRAME_CONTENT_TYPE) {
    const frame = decodeBinaryFrame(rawBuffer);
    if (!frame || !BINARY_UPLOAD_ALLOWED_KINDS.has(frame.kind)) {
      return { ok: false, status: 400, jsonBody: { error: 'Invalid Protocol 2 binary frame.' } };
    }
    buffer = frame.payload;
  }
  if (!buffer || buffer.length === 0) {
    return { ok: false, status: 400, jsonBody: { error: 'Binary payload must not be empty.' } };
  }
  return { ok: true, buffer };
}

async function rejectRelayOnlyAttachment(store, sessionId, hostAuth = null) {
  const relayErr = {
    status: 403,
    jsonBody: {
      error: 'Relay-only sessions do not store attachments in cloud storage.',
      code: 'RELAY_ONLY_NO_CLOUD_STORAGE',
    },
  };
  if (hostAuth?.hostId) {
    const authHost = typeof store.getHost === 'function' ? await store.getHost(hostAuth.hostId) : null;
    const authNode = typeof store.getAgentNode === 'function' ? await store.getAgentNode(hostAuth.hostId) : null;
    if (authHost?.capabilities?.relayOnly === true || authNode?.capabilities?.relayOnly === true) return relayErr;
  }
  const safeSessionId = sanitizeId(sessionId);
  if (!safeSessionId) return null;
  const session = await store.getSession(safeSessionId);
  if (!session) return null;
  const host = session.hostId && typeof store.getHost === 'function' ? await store.getHost(session.hostId) : null;
  const node = session.hostId && typeof store.getAgentNode === 'function' ? await store.getAgentNode(session.hostId) : null;
  if (session.relayOnly === true || host?.capabilities?.relayOnly === true || node?.capabilities?.relayOnly === true) {
    return relayErr;
  }
  return null;
}

async function handlePresignAttachment(request) {
  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  const member = hostAuth ? null : authenticateMemberRequest(request);
  if (!hostAuth && !member) {
    return { status: 401, jsonBody: { error: 'Unauthorized' } };
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }

  const relayBlocked = await rejectRelayOnlyAttachment(store, request.params?.sessionId || body.sessionId, hostAuth);
  if (relayBlocked) return relayBlocked;

  const targetMemberId = hostAuth
    ? sanitizeId(body.memberId)
    : member.memberId;
  if (!targetMemberId) {
    return { status: 400, jsonBody: { error: 'memberId is required for host upload.' } };
  }

  try {
    const presigned = await store.createAttachmentUploadSas({
      memberId: targetMemberId,
      filename: body.filename || 'upload',
      mime: body.mime || '',
      size: Number(body.size || 0),
      relativePath: body.relativePath || '',
    });
    const url = presigned.attachmentId
      ? `/api/attachments/${encodeURIComponent(targetMemberId)}/${encodeURIComponent(presigned.attachmentId)}`
      : undefined;
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        ...presigned,
        ...(url ? { url } : {}),
      },
    };
  } catch (err) {
    return { status: 400, jsonBody: { error: err.message || 'Attachment rejected.' } };
  }
}

async function hasCaptureUploadGrant(store, hostAuth, session, memberHint = '') {
  if (!session?.memberId || session.archivedAt || typeof store.getDeviceRegistry !== 'function') return false;
  const devices = (await store.getDeviceRegistry().catch(() => null))?.value?.devices;
  if (!devices || typeof devices !== 'object' || Array.isArray(devices)) return false;
  const now = Date.now();
  for (const rec of Object.values(devices)) {
    if (rec?.hostId !== hostAuth.hostId) continue;
    const grant = sanitizeCaptureUploadGrant(rec.captureUploadGrant, now);
    // Camera clients echo the command requester, not necessarily the session member.
    if (grant && grant.sessionId === session.sessionId && grant.memberId === session.memberId
      && (memberHint === '' || memberHint === grant.memberId || memberHint === grant.requestedBy)) return true;
  }
  return false;
}

async function canUploadToSession(store, hostAuth, member, session, memberHint) {
  if (!session?.memberId || session.archivedAt) return false;
  const matchesSession = memberHint === '' || memberHint === session.memberId;
  if (member) return matchesSession && member.memberId === session.memberId;
  if (session.hostId === hostAuth.hostId && memberHint === session.memberId) return true;
  const bound = await authorizeDeviceGatewaySessionAccess(store, hostAuth, session);
  if (bound && (bound.member.memberId === session.memberId || bound.member.role === ROLES.OWNER)
    && (matchesSession || memberHint === bound.member.memberId)) return true;
  return hasCaptureUploadGrant(store, hostAuth, session, memberHint);
}

async function uploadAttachment(request, sessionScoped) {
  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  const member = hostAuth ? null : authenticateMemberRequest(request);
  if (!hostAuth && !member) {
    return { status: 401, jsonBody: { error: 'Unauthorized' } };
  }

  const parsed = await parseUploadRequest(request);
  if (!parsed.ok) {
    return {
      status: parsed.status,
      ...(parsed.headers ? { headers: parsed.headers } : {}),
      jsonBody: parsed.jsonBody,
    };
  }

  const relayBlocked = await rejectRelayOnlyAttachment(store, request.params?.sessionId || parsed.sessionId, hostAuth);
  if (relayBlocked) return relayBlocked;

  const sessionScope = sanitizeId(request.params?.sessionId);
  if (request.params?.sessionId && request.params.sessionId !== sessionScope) {
    return { status: 400, jsonBody: { error: 'Invalid session path.' } };
  }
  const session = sessionScope ? await store.getSession(sessionScope) : null;
  const { memberId: memberHint = '', sessionId: sessionHint = '' } = parsed;
  // An authorized actor may upload on behalf of a session, but cannot choose its blob namespace.
  const targetMemberId = sessionScope ? session?.memberId : (hostAuth ? sanitizeId(memberHint) : member.memberId);
  if (sessionScoped) {
    if (!hostAuth || memberHint !== '' || sessionHint !== '' || !await hasCaptureUploadGrant(store, hostAuth, session)) {
      return { status: 403, jsonBody: { error: 'TV attachments require a session capture grant.' } };
    }
  } else if (sessionScope) {
    if ((sessionHint !== '' && sessionHint !== sessionScope)
      || !await canUploadToSession(store, hostAuth, member, session, memberHint)) {
      const archivedFollow = hostAuth && session && await resolveDeviceGatewayArchivedPhase(store, hostAuth, session);
      if (archivedFollow) return archivedFollow;
      return { status: 403, jsonBody: { error: 'Session attachment access denied.' } };
    }
  }
  if (!targetMemberId) {
    return { status: 400, jsonBody: { error: 'memberId is required for host upload.' } };
  }
  const resolvedBody = await resolveUploadBuffer(request, parsed);
  if (!resolvedBody.ok) {
    return { status: resolvedBody.status, jsonBody: resolvedBody.jsonBody };
  }
  if (sessionScoped && (resolvedBody.buffer.length > 2 * 1024 * 1024
    || !['image/png', 'image/jpeg', 'image/webp'].includes(parsed.mime))) {
    return { status: 400, jsonBody: { error: 'TV attachments must be PNG, JPEG or WebP images no larger than 2 MiB.' } };
  }

  try {
    const saved = await store.saveAttachment({
      memberId: targetMemberId,
      filename: parsed.filename || 'upload',
      mime: parsed.mime || 'application/octet-stream',
      relativePath: parsed.relativePath || '',
      buffer: resolvedBody.buffer,
      ...(sessionScope ? { sessionScope, tvScoped: sessionScoped } : {}),
    });
    return {
      status: 201,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        ...saved,
        url: `/api/attachments/${encodeURIComponent(targetMemberId)}/${encodeURIComponent(saved.attachmentId)}`,
      },
    };
  } catch (err) {
    return { status: 400, jsonBody: { error: err.message || 'Attachment rejected.' } };
  }
}

const handleUploadAttachment = (request) => uploadAttachment(request, false);
const handleUploadTvAttachment = (request) => uploadAttachment(request, true);

async function canReadScreenImage(store, hostAuth, member, sessionId, memberId, attachmentId) {
  const url = `/api/attachments/${memberId}/${attachmentId}`;
  if (member && member.memberId !== memberId) return false;
  if (!await sessionHasImage(store, sessionId, url, memberId)) return false;
  if (member || await hasScreenGrant(store, hostAuth.hostId, sessionId, memberId, url)) return true;
  // Local control/stdio has no dispatched command. Require the Hub-authorized binding,
  // not a gateway's self-reported activeSession or computeBinding.
  const session = await store.getSession(sessionId);
  if (!session || session.archivedAt || session.memberId !== memberId) return false;
  const bound = await authorizeDeviceGatewaySessionAccess(store, hostAuth, session);
  return bound?.member.memberId === memberId;
}

async function handleDownloadAttachment(request) {
  const screenSession = readRequestHeader(request, 'x-hub-screen-session');
  const segment = screenSession ? attachmentSegment : sanitizeId;
  const targetMemberId = segment(request.params?.memberId);
  const attachmentId = segment(request.params?.attachmentId);
  if (!targetMemberId || !attachmentId) {
    return { status: 400, jsonBody: { error: 'Invalid attachment path.' } };
  }

  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  const member = hostAuth ? null : authenticateMemberRequest(request);
  if (!hostAuth && !member) {
    return { status: 401, jsonBody: { error: 'Unauthorized' } };
  }

  if (screenSession && (targetMemberId !== request.params.memberId || attachmentId !== request.params.attachmentId
    || !await canReadScreenImage(store, hostAuth, member, screenSession, targetMemberId, attachmentId))) {
    return { status: 403, jsonBody: { error: 'Screen image access denied.' } };
  }
  const queryRedirect = request.query && typeof request.query.get === 'function'
    ? request.query.get('redirect')
    : request.query && request.query.redirect;
  const scoped = attachmentId.startsWith('tv_');
  const allowRedirect = !screenSession && !scoped && (queryRedirect === '1' || queryRedirect === 'true');
  if (allowRedirect && typeof store.getAttachmentDownloadSas === 'function') {
    // Only rewrite Blob origin (e.g. https://files.example.com) for browser downloads;
    // host adapters fetch directly from Azure Blob without depending on Cloudflare/local DNS.
    const sasInfo = await store.getAttachmentDownloadSas(targetMemberId, attachmentId, {
      usePublicBaseUrl: !hostAuth,
    });
    if (sasInfo && sasInfo.url) {
      return {
        status: 302,
        headers: {
          Location: sasInfo.url,
          'Cache-Control': 'no-store',
        },
      };
    }
  }

  const found = await store.getAttachment(targetMemberId, attachmentId);
  if (!found) {
    return { status: 404, jsonBody: { error: 'Attachment not found.' } };
  }
  if (scoped && !screenSession) {
    const session = found.sessionScope ? await store.getSession(found.sessionScope) : null;
    if (!session || session.archivedAt || session.memberId !== targetMemberId
      || (hostAuth ? session.hostId !== hostAuth.hostId : member.memberId !== targetMemberId)) {
      return { status: 403, jsonBody: { error: 'Forbidden' } };
    }
  }

  const disposition = buildContentDisposition(found.filename, found.mime, attachmentId);

  return {
    status: 200,
    headers: {
      'Content-Type': found.mime,
      'Content-Disposition': disposition,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': scoped || screenSession ? 'private, no-store' : 'private, max-age=3600',
      ...(screenSession ? { 'X-Hub-Screen-Session': screenSession } : {}),
    },
    body: found.buffer,
  };
}

app.http('attachmentsPresign', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'attachments/presign',
  handler: handlePresignAttachment,
});

app.http('sessionAttachmentsPresign', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/attachments/presign',
  handler: handlePresignAttachment,
});

app.http('attachmentsUpload', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'attachments',
  handler: handleUploadAttachment,
});

app.http('sessionAttachmentsUpload', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/attachments',
  handler: handleUploadAttachment,
});

app.http('sessionTvAttachmentsUpload', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/tv-attachments',
  handler: handleUploadTvAttachment,
});

app.http('attachmentsDownload', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'attachments/{memberId}/{attachmentId}',
  handler: handleDownloadAttachment,
});

module.exports = { handlePresignAttachment, handleUploadAttachment, handleUploadTvAttachment, handleDownloadAttachment };
