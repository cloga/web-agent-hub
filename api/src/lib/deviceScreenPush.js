'use strict';

const { isIP } = require('node:net');
const { screenPayload, isScreenImageFailure } = require('./deviceScreenImage');

const routes = new Map([['stackchan', 'rgb565'], ['tv', 'dlna'], ['stage', 'stage']]);
const failures = new Set([
  'SCREEN_INVALID_PARAMS', 'SCREEN_UNCONFIRMED', 'IMAGE_FONT_UNAVAILABLE', 'STAGE_OFFLINE', 'STAGE_FAILED',
  'TV_OFFLINE', 'TV_DLNA_UNAVAILABLE', 'TV_CAST_FAILED', 'TV_STOP_FAILED',
]);
const invalid = { ok: false, code: 'SCREEN_INVALID_PARAMS', error: 'Invalid screen target, content, selector or duration.' };
const limits = { title: 120, subtitle: 160, footer: 160, markdown: 4096, body: 4096 };

function validDuration(target, seconds) {
  return Number.isInteger(seconds) && (target === 'stackchan' ? seconds >= 3 && seconds <= 120 : seconds >= 5 && seconds <= 600);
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

function screenPushPayload(input) {
  const { target, kind = input.clear === true ? 'clear' : undefined, clear, durationSec, playerEntityId, ...content } = input;
  if (!routes.has(target) || !['image', 'card', 'clear'].includes(kind)
    || (clear !== undefined && clear !== (kind === 'clear'))
    || (durationSec !== undefined && !validDuration(target, durationSec))) return invalid;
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
  payload.durationSec = durationSec ?? (target === 'stackchan' ? 15 : 60);
  if (kind === 'image') {
    const checked = screenPayload(content);
    if (!checked.ok || !allowedLiteral(checked.payload.url)) return invalid;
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
  return { ok: true, payload: { ...payload, ...content } };
}

function screenPushResult(raw) {
  const target = routes.has(raw.target) ? raw.target : '';
  const route = routes.get(target) || '';
  const displayed = raw.displayed === true && raw.cleared === false && validDuration(target, raw.durationSec);
  const cleared = raw.cleared === true && raw.displayed === false && raw.durationSec === 0;
  if (target && route === raw.route && raw.ok === true && raw.code === 'OK' && (displayed || cleared)) {
    return { ok: true, target, route, displayed, cleared, durationSec: raw.durationSec, code: 'OK' };
  }
  const known = failures.has(raw.code) || isScreenImageFailure(raw.code);
  const code = raw.ok === false && known ? raw.code : 'SCREEN_UNCONFIRMED';
  return { ok: false, target, route, displayed: false, cleared: false, durationSec: 0, code, error: code };
}

module.exports = { screenPushPayload, screenPushResult };
