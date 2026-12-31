'use strict';

const attachment = /^\/api\/attachments\/([\w-][\w.:-]{0,119})\/([\w-][\w.-]{0,119})$/;
const failures = new Set([
  'FIRMWARE_SCREEN_IMAGE_UNSUPPORTED', 'IMAGE_INVALID_PARAMS', 'IMAGE_DEVICE_OFFLINE', 'IMAGE_BUSY',
  'IMAGE_INVALID_URL', 'IMAGE_LAN_REQUIRED', 'IMAGE_ATTACHMENT_DENIED', 'IMAGE_BLOCKED_ADDRESS',
  'IMAGE_TOO_LARGE', 'IMAGE_FETCH_FAILED', 'IMAGE_TIMEOUT', 'IMAGE_TOO_MANY_REDIRECTS',
  'IMAGE_INVALID_DATA', 'IMAGE_TRANSCODE_FAILED', 'IMAGE_DEVICE_FAILED',
]);

function validPublicUrl(raw) {
  if (!/^https?:\/\/[^/?#]+/i.test(raw) || /^https?:\/\/[^/?#]*@/i.test(raw) || !URL.canParse(raw)) return false;
  const url = new URL(raw);
  return !url.username && !url.password && Boolean(url.hostname)
    && !/(?:^|\.)(?:localhost|local|internal)\.?$/i.test(url.hostname);
}

function screenPayload({ url, durationSec = 15, clear = false, sessionId, ...extra }) {
  const bad = { ok: false, error: 'Expected a public image URL or session attachment, durationSec 3..120, or clear: true.' };
  if (Object.keys(extra).length || !Number.isInteger(durationSec) || durationSec < 3 || durationSec > 120
    || typeof clear !== 'boolean') return bad;
  if (clear) return url === undefined && sessionId === undefined ? { ok: true, payload: { clear } } : bad;
  if (typeof url !== 'string' || url.length > 2048 || /[\s\x00-\x1f\x7f-\x9f\\#]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(url)) return bad;
  if (attachment.test(url)) {
    if (typeof sessionId !== 'string' || !/^[\w-][\w.:-]{0,119}$/.test(sessionId)) return bad;
    return { ok: true, payload: { url, durationSec, sessionId } };
  }
  return sessionId === undefined && validPublicUrl(url) ? { ok: true, payload: { url, durationSec } } : bad;
}

function screenResult(raw) {
  if (raw.ok === true && raw.cleared === true && !raw.displayed) return { ok: true, cleared: true };
  if (raw.ok === true && raw.displayed === true && !raw.cleared && Number.isInteger(raw.durationSec)
    && raw.durationSec >= 3 && raw.durationSec <= 120) return { ok: true, displayed: true, durationSec: raw.durationSec };
  const code = failures.has(raw.code) ? raw.code : 'IMAGE_DEVICE_FAILED';
  return { ok: false, code, error: code };
}

async function sessionHasImage(store, sessionId, url, memberId) {
  const match = attachment.exec(url);
  if (!match || match[1] !== memberId || !sessionId) return false;
  const session = await store.getSession(sessionId);
  if (!session || session.archivedAt || session.memberId !== memberId) return false;
  const id = match[2];
  if (id.startsWith('tv_')) return (await store.getAttachment(memberId, id))?.sessionScope === sessionId;
  const messages = await store.listMessages(sessionId, 200);
  return messages.some((message) => Array.isArray(message.attachments) && message.attachments.some((item) =>
    item && !item.inline && (!item.memberId || item.memberId === memberId)
    && (item.url === url || (!item.url && item.attachmentId === id))));
}

async function canReadScreenImage(store, hostAuth, member, sessionId, memberId, attachmentId) {
  const url = `/api/attachments/${memberId}/${attachmentId}`;
  if (!await sessionHasImage(store, sessionId, url, memberId)) return false;
  if (member) return member.memberId === memberId;
  const devices = (await store.getDeviceRegistry())?.value?.devices || {};
  return Object.values(devices).some((rec) => {
    const grant = rec.screenImageGrant;
    return rec.hostId === hostAuth.hostId && grant?.sessionId === sessionId
      && grant.url === url && grant.memberId === memberId && grant.until > Date.now();
  });
}

module.exports = { screenPayload, screenResult, sessionHasImage, canReadScreenImage };
