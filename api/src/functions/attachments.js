'use strict';

const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, authenticateMemberRequest } = require('../lib/auth');
const { ROLES, sanitizeId } = require('../lib/protocol');
const { buildContentDisposition, getStore } = require('../lib/store');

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

async function handleUploadAttachment(request) {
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

  const targetMemberId = hostAuth
    ? sanitizeId(body.memberId)
    : member.memberId;
  if (!targetMemberId) {
    return { status: 400, jsonBody: { error: 'memberId is required for host upload.' } };
  }
  const dataBase64 = String(body.dataBase64 || '').trim();
  if (!dataBase64) {
    return { status: 400, jsonBody: { error: 'dataBase64 is required.' } };
  }

  let buffer;
  try {
    buffer = Buffer.from(dataBase64, 'base64');
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid base64 payload.' } };
  }

  try {
    const saved = await store.saveAttachment({
      memberId: targetMemberId,
      filename: body.filename || 'upload',
      mime: body.mime || 'application/octet-stream',
      relativePath: body.relativePath || '',
      buffer,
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

async function handleDownloadAttachment(request) {
  const targetMemberId = sanitizeId(request.params && request.params.memberId);
  const attachmentId = sanitizeId(request.params && request.params.attachmentId);
  if (!targetMemberId || !attachmentId) {
    return { status: 400, jsonBody: { error: 'Invalid attachment path.' } };
  }

  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  const member = hostAuth ? null : authenticateMemberRequest(request);
  if (!hostAuth && !member) {
    return { status: 401, jsonBody: { error: 'Unauthorized' } };
  }

  const queryRedirect = request.query && typeof request.query.get === 'function'
    ? request.query.get('redirect')
    : request.query && request.query.redirect;
  const allowRedirect = queryRedirect === '1' || queryRedirect === 'true';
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

  const disposition = buildContentDisposition(found.filename, found.mime, attachmentId);

  return {
    status: 200,
    headers: {
      'Content-Type': found.mime,
      'Content-Disposition': disposition,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=3600',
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

app.http('attachmentsUpload', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'attachments',
  handler: handleUploadAttachment,
});

app.http('attachmentsDownload', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'attachments/{memberId}/{attachmentId}',
  handler: handleDownloadAttachment,
});

module.exports = { handlePresignAttachment, handleUploadAttachment, handleDownloadAttachment };
