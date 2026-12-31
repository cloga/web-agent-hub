import { MAX_AUTO_DELIVERABLES } from '../attachments.mjs';

const MAX_TOOL_PHOTOS = 4;
const MAX_PHOTO_BYTES = 20 * 1024 * 1024;
const ATTACHMENT_URL_RE = /^\/api\/attachments\/([a-zA-Z0-9_.%:-]{1,120})\/([a-zA-Z0-9_.%:-]{1,120})$/;
const SAFE_ID_RE = /^[a-zA-Z0-9_.:-]{1,120}$/;
const IMAGE_MIME_RE = /^image\/[a-z0-9][a-z0-9.+-]*$/i;

function decodeId(raw) {
  try {
    const id = decodeURIComponent(raw);
    return SAFE_ID_RE.test(id) && id !== '.' && id !== '..' ? id : '';
  } catch {
    return '';
  }
}

export function collectToolPhotoAttachments(target, incoming, memberId) {
  if (!memberId || !Array.isArray(incoming)) return target;
  const seen = new Set(target.map(({ attachmentId }) => attachmentId));
  for (const item of incoming) {
    if (target.length >= MAX_TOOL_PHOTOS) break;
    const match = typeof item?.url === 'string' && ATTACHMENT_URL_RE.exec(item.url);
    if (!match || decodeId(match[1]) !== memberId) continue;
    const attachmentId = decodeId(match[2]);
    if (!attachmentId || seen.has(attachmentId) || (item.attachmentId != null && item.attachmentId !== attachmentId)) continue;
    const mime = item.mime ?? 'image/jpeg';
    if (typeof mime !== 'string' || mime.length > 80 || !IMAGE_MIME_RE.test(mime)) continue;
    const { size } = item;
    if (size !== undefined && (!Number.isFinite(size) || size < 0 || size > MAX_PHOTO_BYTES)) continue;
    target.push({
      attachmentId,
      filename: (typeof item.filename === 'string' && item.filename.trim().slice(0, 120)) || 'photo.jpg',
      mime,
      ...(size !== undefined ? { size } : {}),
      url: `/api/attachments/${encodeURIComponent(memberId)}/${encodeURIComponent(attachmentId)}`,
    });
    seen.add(attachmentId);
  }
  return target;
}

export function mergeUniqueAttachments(...groups) {
  const out = [];
  const ids = new Set();
  const urls = new Set();
  for (const group of groups) {
    for (const item of group) {
      if (out.length >= MAX_AUTO_DELIVERABLES) return out;
      if (!item || typeof item !== 'object') continue;
      const { url } = item;
      const match = typeof url === 'string' && ATTACHMENT_URL_RE.exec(url);
      const memberId = match && decodeId(match[1]);
      const urlId = match && decodeId(match[2]);
      const attachmentId = item.attachmentId || urlId;
      const urlKey = memberId && urlId ? `${memberId}/${urlId}` : url;
      if ((attachmentId && ids.has(attachmentId)) || (urlKey && urls.has(urlKey))) continue;
      out.push(item);
      if (attachmentId) ids.add(attachmentId);
      if (urlKey) urls.add(urlKey);
    }
  }
  return out;
}
