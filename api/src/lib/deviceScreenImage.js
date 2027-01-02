'use strict';

const STACKCHAN_SCREEN = Object.freeze({ min: 3, max: 30, defaultSec: 10 });
const validScreenDuration = seconds => Number.isInteger(seconds) && seconds >= STACKCHAN_SCREEN.min && seconds <= STACKCHAN_SCREEN.max;
const attachment = /^\/api\/attachments\/([\w-][\w.-]{0,119})\/([\w-][\w.-]{0,119})$/;
const validSession = (id) => typeof id === 'string' && /^[\w-][\w.-]{0,63}$/.test(id);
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

function normalizeScreenImageUrl(raw, hubUrl) {
  if (typeof raw !== 'string' || raw.length > 2048 || !/^https?:\/\//i.test(raw) || !URL.canParse(hubUrl) || !URL.canParse(raw)) return raw;
  const url = new URL(raw);
  if (url.origin !== new URL(hubUrl).origin || !url.pathname.startsWith('/api/attachments/')) return raw;
  // Compare the raw path too: URL parsing alone resolves dot segments and backslashes.
  return !/[\s\x00-\x1f\x7f-\x9f\\@?#]/.test(raw)
    && raw.replace(/^https?:\/\/[^/]+/i, '') === url.pathname && attachment.test(url.pathname) ? url.pathname : '';
}

function screenPayload({ url, durationSec = STACKCHAN_SCREEN.defaultSec, clear = false, sessionId, ...extra }) {
  const bad = { ok: false, error: 'Expected a public image URL or session attachment, durationSec 3..30 (default 10), or clear: true.' };
  if (Object.keys(extra).length || !validScreenDuration(durationSec)
    || typeof clear !== 'boolean') return bad;
  if (clear) return url === undefined && sessionId === undefined ? { ok: true, payload: { clear } } : bad;
  if (typeof url !== 'string' || url.length > 2048 || /[\s\x00-\x1f\x7f-\x9f\\#]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(url)) return bad;
  if (attachment.test(url)) {
    if (!validSession(sessionId)) return bad;
    return { ok: true, payload: { url, durationSec, sessionId } };
  }
  return sessionId === undefined && validPublicUrl(url) ? { ok: true, payload: { url, durationSec } } : bad;
}

function screenResult(raw) {
  if (raw.ok === true && raw.cleared === true && !raw.displayed) return { ok: true, cleared: true };
  if (raw.ok === true && raw.displayed === true && !raw.cleared && validScreenDuration(raw.durationSec)) {
    return { ok: true, displayed: true, durationSec: raw.durationSec };
  }
  const code = failures.has(raw.code) ? raw.code : 'IMAGE_DEVICE_FAILED';
  return { ok: false, code, error: code };
}

async function sessionHasImage(store, sessionId, url, memberId) {
  const match = attachment.exec(url);
  if (!match || match[1] !== memberId || !validSession(sessionId)) return false;
  const session = await store.getSession(sessionId);
  if (!session || session.archivedAt || session.memberId !== memberId) return false;
  const id = match[2];
  const stored = await store.getAttachment(memberId, id, { metadataOnly: true });
  if (stored?.sessionScope === sessionId) return true;
  if (id.startsWith('tv_')) return false;
  const messages = await store.listMessages(sessionId, 200);
  return messages.some((message) => Array.isArray(message.attachments) && message.attachments.some((item) =>
    item && !item.inline && (!item.memberId || item.memberId === memberId)
    && (!item.attachmentId || item.attachmentId === id)
    && (item.url === url || (!item.url && item.attachmentId === id))));
}

// Multiple commands may be queued before the same heartbeat. Never replace another
// session's in-flight authorization, and never take grants from heartbeat input.
function screenGrants(record, now, command, limit) {
  const grants = (Array.isArray(record?.screenImageGrants) ? record.screenImageGrants : [])
    .filter((grant) => Number.isFinite(grant?.until) && grant.until > now);
  if (['device_show_image', 'screen_push'].includes(command?.action) && command.payload.sessionId) {
    const { sessionId, url } = command.payload;
    grants.push({ memberId: command.requestedBy, sessionId, url, until: now + 120_000 });
  }
  return grants.length ? { screenImageGrants: grants.slice(-limit) } : {};
}

async function hasScreenGrant(store, hostId, sessionId, memberId, url) {
  const devices = (await store.getDeviceRegistry())?.value?.devices || {};
  return Object.values(devices).some((rec) => rec?.hostId === hostId && Array.isArray(rec.screenImageGrants)
    && rec.screenImageGrants.some((grant) => grant?.sessionId === sessionId && grant.url === url
      && grant.memberId === memberId && Number.isFinite(grant.until) && grant.until > Date.now()));
}

module.exports = { STACKCHAN_SCREEN, validScreenDuration, screenPayload, screenResult, normalizeScreenImageUrl, sessionHasImage, screenGrants, hasScreenGrant,
  isScreenImageFailure: (code) => failures.has(code) };
