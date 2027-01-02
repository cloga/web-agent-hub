'use strict';

const { isIP } = require('node:net');
const { STACKCHAN_SCREEN, validScreenDuration, screenPayload, isScreenImageFailure } = require('./deviceScreenImage');

const routes = new Map([['stackchan', 'rgb565'], ['tv', 'dlna'], ['stage', 'stage']]);
const failures = new Set([
  'SCREEN_INVALID_PARAMS', 'SCREEN_UNCONFIRMED', 'IMAGE_FONT_UNAVAILABLE', 'STAGE_OFFLINE', 'STAGE_FAILED',
  'TV_OFFLINE', 'TV_DLNA_UNAVAILABLE', 'TV_CAST_FAILED', 'TV_STOP_FAILED', 'TV_CAST_PREEMPTED', 'CAMERA_CAST_NOT_ACTIVE',
  'CAMERA_NOT_FOUND', 'CAMERA_AMBIGUOUS', 'CAMERA_OFFLINE', 'CAMERA_PRIVACY_BLOCKED', 'CAMERA_STREAM_UNAVAILABLE', 'TV_STREAM_FAILED',
  'SCREEN_SHARED_PRIVACY_BLOCKED', 'WEBPAGE_BLOCKED_ADDRESS', 'WEBPAGE_INVALID_URL', 'WEBPAGE_TOO_LARGE',
  'WEBPAGE_INVALID_TYPE', 'WEBPAGE_INVALID_DATA', 'WEBPAGE_TIMEOUT', 'WEBPAGE_FETCH_FAILED', 'WEBPAGE_TOO_MANY_REDIRECTS',
]);
const invalid = { ok: false, code: 'SCREEN_INVALID_PARAMS', error: 'Invalid screen target, content, selector or duration.' };
const blocked = { ok: false, code: 'SCREEN_SHARED_PRIVACY_BLOCKED', error: 'SCREEN_SHARED_PRIVACY_BLOCKED' };
const limits = { title: 120, subtitle: 160, footer: 160, markdown: 4096, body: 4096 };

const modes = { stackchan: ['snapshot', 'snapshot_refresh'], stage: ['snapshot', 'live_mjpeg'], tv: ['snapshot', 'live_hls', 'live_mpegts'] };
const cameraId = (id) => typeof id === 'string' && /^[\w.-]{1,80}$/.test(id) && !isIP(id);

function validDuration(target, seconds, camera = false) {
  if (target === 'stackchan') return validScreenDuration(seconds);
  if (!Number.isInteger(seconds)) return false;
  return seconds >= (camera && target === 'tv' ? 15 : 5) && seconds <= (camera ? 1800 : 600);
}

// Only the gateway has endpoint and credential mappings. Carry the caller's permitted
// IDs in the queue, then project current camera state at delivery, not dispatch.
function cameraMetadata(body, kind, sanitizeId) {
  if (!['camera', 'mobile_robot', 'stackchan'].includes(kind)) return {};
  const health = body.health || body.hardwareHealth || {};
  const mountedCameraId = sanitizeId(body.mountedCameraId || body.cameraDeviceId || health.mountedCameraId || health.cameraDeviceId);
  return { camera: {
    privacyMode: body.privacyMode === true || health.privacyMode === true,
    ...(typeof health.streaming === 'boolean' && { streaming: health.streaming }),
    ...(kind === 'mobile_robot' && mountedCameraId && { mountedCameraId }),
  } };
}

function scopeCameraCommand(command, devices, allowed) {
  if (command.action !== 'screen_push' || command.payload.kind !== 'camera') return command;
  return { ...command, cameraScope: Object.values(devices)
    .filter(d => ['camera', 'mobile_robot'].includes(d.kind) && allowed?.has(d.deviceId))
    .map(({ deviceId, hostId }) => ({ deviceId, hostId })) };
}

function deliverCameraCommand(command, devices, gateway, cutoff) {
  if (!command.cameraScope) return command;
  const { cameraScope, ...rest } = command;
  const cameraSources = cameraScope.flatMap(({ deviceId, hostId }) => {
    const row = devices[deviceId];
    if (!row || row.hostId !== hostId || !['camera', 'mobile_robot'].includes(row.kind)) return [];
    const online = row.hardwareReachable !== false && Date.parse(row.lastSeenAt) >= cutoff;
    return [{ deviceId, kind: row.kind, displayName: row.displayName, online, ...row.camera }];
  });
  return { ...rest, cameraSources, cameraPrivacy: gateway.camera?.privacyMode === true };
}

function validText(value, max) {
  return typeof value === 'string' && value.length <= max && value.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
}

function allowedLiteral(url) {
  if (url.startsWith('/')) return true;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  // Early rejection only. The gateway still pins and checks all addresses on every hop.
  if (isIP(host) === 6) return /^[23][a-f0-9]{3}:/i.test(host);
  if (isIP(host) !== 4) return true;
  const [a, b] = host.split('.').map(Number);
  return a > 0 && a < 224 && a !== 10 && a !== 127 && !(a === 169 && b === 254)
    && !(a === 192 && b === 168) && !(a === 172 && b >= 16 && b <= 31) && !(a === 100 && b >= 64 && b <= 127);
}

function sensitive(value) {
  const text = value.replace(/(?:%[\da-f]{2})+/gi, (part) => Buffer.from(part.replaceAll('%', ''), 'hex').toString())
    .normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '');
  if (/-----BEGIN [\w ]*PRIVATE KEY|gh[pousr]_|github_pat_|\bsk-[\w-]{12,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+|\bbearer\s+\S|\bbasic\s+[\w+/]{12,}={0,2}|(?:authorization|cookie|password|passwd|pwd|secret|token|credential|api[-_ ]?key|accesskey|accountkey|storage_key|database_url|connection_string|signature|\bsig|\bkey|密码|密钥|验证码)["']?\s*[:=]|file:\/\//i.test(text)) return true;
  for (const [link] of text.matchAll(/https?:\/\/[^\s<>"'()，。]+/gi)) {
    if (!URL.canParse(link) || !allowedLiteral(link)) return true;
    const url = new URL(link);
    if (url.username || url.password || !/[.:]/.test(url.hostname)
      || /(?:^|\.)(?:localhost|local|internal|lan|home|corp)\.?$/i.test(url.hostname)) return true;
  }
  return false;
}

function screenPushPayload(input) {
  const { target, kind = input.clear === true ? 'clear' : undefined, clear, durationSec, playerEntityId, ...content } = input;
  if (!routes.has(target) || !['image', 'card', 'webpage', 'camera', 'clear'].includes(kind)
    || (clear !== undefined && clear !== (kind === 'clear'))) return invalid;
  if (durationSec !== undefined && !validDuration(target, durationSec, kind === 'camera')) {
    const range = target === 'stackchan' ? '3..30' : kind !== 'camera' ? '5..600' : target === 'tv' ? '15..1800' : '5..1800';
    return { ...invalid, error: `durationSec must be an integer in ${range}.` };
  }
  const payload = { target, kind };
  if (playerEntityId !== undefined) {
    if (target !== 'tv' || typeof playerEntityId !== 'string' || playerEntityId.length > 255
      || !/^media_player\.[a-z0-9_]+$/.test(playerEntityId)) return invalid;
    payload.playerEntityId = playerEntityId;
  }
  if (kind === 'clear') {
    if (Object.keys(content).length) return invalid;
    return { ok: true, payload: { ...payload, clear: true } };
  }
  payload.durationSec = durationSec ?? (target === 'stackchan' ? STACKCHAN_SCREEN.defaultSec : kind === 'camera' ? 300 : 60);
  if (kind === 'camera') {
    const { cameraDeviceId: id, refreshSec, streamFormat, renew, ...extra } = content;
    if (Object.keys(extra).length || (id !== undefined && (typeof id !== 'string' || !/^[\p{L}\p{N}_.: -]{1,80}$/u.test(id)
      || id !== id.trim() || isIP(id) || sensitive(id)))
      || (renew !== undefined && (target === 'stackchan' || typeof renew !== 'boolean'))
      || (refreshSec !== undefined && (target !== 'stackchan' || !Number.isInteger(refreshSec) || refreshSec < 3 || refreshSec > 15))
      || (streamFormat !== undefined && (target !== 'tv' || !['hls', 'mpegts'].includes(streamFormat)))) return invalid;
    return { ok: true, payload: { ...payload, ...content } };
  }
  if (kind === 'image' || kind === 'webpage') {
    const { title, ...source } = content;
    if (Object.keys(source).some(key => key !== 'url' && !(kind === 'image' && key === 'sessionId'))) {
      return { ...invalid, error: 'Use only url and optional title for screen content.' };
    }
    if (title !== undefined && (!validText(title, limits.title) || (kind === 'image' && /[\x00-\x1f\x7f-\x9f]/.test(title)))) {
      return { ...invalid, error: 'title must contain 1..120 characters without controls.' };
    }
    const checked = screenPayload(source);
    if (!checked.ok) return { ...invalid, error: kind === 'image'
      ? 'Use a public HTTP(S) image URL (max 2048) or /api/attachments/member/id from this session, not a local path.'
      : 'Use a public HTTP(S) webpage URL (max 2048).' };
    if (!allowedLiteral(checked.payload.url)) return { ...invalid, code: kind === 'image' ? 'IMAGE_BLOCKED_ADDRESS' : 'WEBPAGE_BLOCKED_ADDRESS',
      error: 'Use a public URL, not a local or private network address.' };
    if ((target === 'tv' || kind === 'webpage') && (sensitive(checked.payload.url) || (target === 'tv' && title && sensitive(title)))) {
      return target === 'tv' ? blocked : invalid;
    }
    if (title !== undefined) payload.title = title;
    return { ok: true, payload: { ...checked.payload, ...payload } };
  }
  const { theme, bullets, ...text } = content;
  if (theme !== undefined && !['dark', 'light'].includes(theme)) return invalid;
  if (bullets !== undefined && (!Array.isArray(bullets) || !bullets.length || bullets.length > 12
    || !bullets.every((item) => validText(item, 200)))) return invalid;
  for (const [key, value] of Object.entries(text)) {
    if (!Object.hasOwn(limits, key) || !validText(value, limits[key])) return invalid;
  }
  if ((text.body && text.markdown) || !(text.title || text.body || text.markdown || bullets)) return invalid;
  if (target === 'tv' && [...Object.values(text), ...(bullets || [])].some(sensitive)) return blocked;
  return { ok: true, payload: { ...payload, ...content } };
}

function screenPushResult(raw) {
  const target = routes.has(raw.target) ? raw.target : '';
  const route = routes.get(target) || '';
  const camera = raw.mode !== undefined;
  const submitted = (camera && target === 'tv' ? typeof raw.displayed === 'boolean' : raw.displayed === true)
    && raw.cleared === false && validDuration(target, raw.durationSec, camera)
    && (!camera || (modes[target]?.includes(raw.mode) && cameraId(raw.cameraDeviceId)));
  const cleared = !camera && raw.cleared === true && raw.displayed === false && raw.durationSec === 0;
  if (target && route === raw.route && raw.ok === true && raw.code === 'OK' && (submitted || cleared)) {
    const result = { ok: true, target, route, displayed: raw.displayed, cleared, durationSec: raw.durationSec, code: 'OK' };
    if (camera) Object.assign(result, { mode: raw.mode, cameraDeviceId: raw.cameraDeviceId });
    if (camera && target !== 'stackchan' && raw.renewed === true) result.renewed = true;
    if (camera && target === 'tv') {
      result.playerState = ['on', 'off', 'idle', 'paused', 'unavailable', 'playing', 'buffering'].includes(raw.playerState) ? raw.playerState : 'unknown';
      result.playbackVerified = raw.playbackVerified === true && ['playing', 'buffering'].includes(result.playerState);
      result.displayed = raw.displayed && result.playbackVerified && result.playerState === 'playing';
    }
    return result;
  }
  const known = failures.has(raw.code) || isScreenImageFailure(raw.code);
  const code = raw.ok === false && known ? raw.code : 'SCREEN_UNCONFIRMED';
  const candidates = code === 'CAMERA_AMBIGUOUS' && Array.isArray(raw.candidates) ? raw.candidates.filter(cameraId).slice(0, 32) : null;
  return { ok: false, target, route, displayed: false, cleared: false, durationSec: 0, code, error: code, ...(candidates && { candidates }) };
}

module.exports = { screenPushPayload, screenPushResult, cameraMetadata, scopeCameraCommand, deliverCameraCommand };
