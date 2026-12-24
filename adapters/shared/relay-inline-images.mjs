import fs from 'node:fs';
import path from 'node:path';

export const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_RELAY_INLINE_ATTACHMENTS = 4;
export const ALLOWED_INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export function isInlineImageAttachment(att) {
  if (!att || typeof att !== 'object' || Array.isArray(att)) return false;
  if (att.inline !== true || typeof att.dataBase64 !== 'string' || !att.dataBase64.trim()) return false;
  return ALLOWED_INLINE_IMAGE_MIMES.has(String(att.mime || '').trim().toLowerCase());
}

export function filterInlineImageAttachments(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  return attachments.filter((att) => isInlineImageAttachment(att)).slice(0, MAX_RELAY_INLINE_ATTACHMENTS);
}

export function summarizeInlineAttachments(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const out = [];
  for (const att of attachments) {
    if (!att || typeof att !== 'object' || Array.isArray(att)) continue;
    if (att.inline === true) {
      out.push({
        inline: true,
        filename: String(att.filename || 'image').slice(0, 120),
        mime: String(att.mime || 'image/png').trim().toLowerCase(),
        size: Number(att.size || 0),
      });
    }
  }
  return out;
}

export function withAttachmentSummary(base, attachments) {
  const summary = summarizeInlineAttachments(attachments);
  return summary.length > 0 ? { ...base, attachments: summary } : base;
}

export function buildRelayQueuedUserMessage(turnId, item) {
  return withAttachmentSummary({
    messageId: `m_${turnId}`,
    turnId,
    role: 'user',
    content: item.prompt,
    createdAt: new Date().toISOString(),
    ...(item.model ? { model: item.model } : {}),
    ...(item.replyTo ? { replyTo: item.replyTo } : {}),
    relayOnly: true,
  }, item.attachments);
}

export function decodeInlineImageAttachments(attachments, { sanitizeRelativePath, logger = console } = {}) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const results = [];
  for (const att of attachments) {
    if (!isInlineImageAttachment(att)) continue;
    const filename = String(att.filename || 'image');
    const safeRel = typeof sanitizeRelativePath === 'function'
      ? sanitizeRelativePath(att.relativePath || filename, filename)
      : filename;
    const mime = String(att.mime || '').trim().toLowerCase();
    try {
      const buffer = Buffer.from(att.dataBase64.replace(/\s+/g, ''), 'base64');
      if (buffer.length === 0 || buffer.length > MAX_INLINE_IMAGE_BYTES) {
        throw new Error(`Inline image size out of bounds (${buffer.length} bytes)`);
      }
      results.push({ filename, relativePath: safeRel, size: buffer.length, mime, data: new Uint8Array(buffer) });
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      logger.warn?.(`[web-agent-hub] failed to decode inline attachment ${filename}:`, msg);
      results.push({ filename, relativePath: safeRel, error: msg });
    }
  }
  return results;
}

export function materializeInlineImageAttachment(att, {
  uploadRoot,
  usedLowerSet,
  sanitizeRelativePath,
  allocateUniqueRelativePath,
  assertInside,
  logger = console,
}) {
  const filename = String(att.filename || 'image');
  const safeRel = sanitizeRelativePath(att.relativePath || filename, filename);
  const mime = String(att.mime || '').trim().toLowerCase();
  try {
    const buffer = Buffer.from(att.dataBase64.replace(/\s+/g, ''), 'base64');
    if (buffer.length === 0 || buffer.length > MAX_INLINE_IMAGE_BYTES) {
      throw new Error(`Inline image size out of bounds (${buffer.length} bytes)`);
    }
    const relativePath = allocateUniqueRelativePath(safeRel, uploadRoot, usedLowerSet);
    const localPath = assertInside(uploadRoot, path.join(uploadRoot, relativePath));
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, buffer, { flag: 'wx' });
    return { filename, relativePath, localPath, size: buffer.length, mime, data: new Uint8Array(buffer) };
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    logger.warn?.(`[web-agent-hub] failed to materialize inline attachment ${filename}:`, msg);
    return { filename, relativePath: safeRel, error: msg };
  }
}
