import { randomBytes } from 'node:crypto';
import { codec, loadImage } from './screenImage.mjs';
import { cardBody, renderCard, validCard } from './screenRenderer.mjs';
import { createTvScreenCast } from './tvScreenCast.mjs';
import { normalizeTvEntityOverrides } from './tvPlaybackShared.mjs';

const kinds = Object.freeze(['image', 'card', 'clear']);
export const SCREEN_TARGETS = Object.freeze({
  stackchan: Object.freeze({ route: 'rgb565', kinds, min: 3, max: 120, defaultSec: 15 }),
  tv: Object.freeze({ route: 'dlna', kinds, min: 5, max: 600, defaultSec: 60 }),
  stage: Object.freeze({ route: 'stage', kinds, min: 5, max: 600, defaultSec: 60 }),
});
const formats = { mjpeg: 'jpeg', png: 'png', gif: 'gif', webp: 'webp' };
const failure = (code) => ({ ok: false, code });

function capability(target) {
  return typeof target === 'string' && Object.hasOwn(SCREEN_TARGETS, target) ? SCREEN_TARGETS[target] : null;
}

export function screenReceipt(target, result) {
  const spec = capability(target);
  const displayed = result?.displayed === true;
  const cleared = result?.cleared === true;
  const duration = result?.durationSec;
  const ok = Boolean(spec && result?.ok === true && displayed !== cleared && (!result.code || result.code === 'OK')
    && (cleared || (Number.isInteger(duration) && duration >= spec.min && duration <= spec.max)));
  const known = typeof result?.code === 'string' && /^(?:(?:TV|IMAGE|STAGE)_[A-Z_]{1,48}|SCREEN_INVALID_PARAMS|FIRMWARE_SCREEN_IMAGE_UNSUPPORTED)$/.test(result.code);
  const code = ok ? 'OK' : known ? result.code : 'SCREEN_UNCONFIRMED';
  return { ok, target: spec ? target : '', route: spec?.route || '', displayed: ok && displayed, cleared: ok && cleared,
    durationSec: ok && displayed ? duration : 0, code, ...(!ok ? { error: code } : {}) };
}

export function createScreenTargets({ screenImage, showImage, stage, forwardDeviceControl, fetchAttachment, ...options }) {
  const tv = createTvScreenCast({ ...options, fetchAttachment });
  let stageBusy = false;

  async function publishStage({ kind, url, sessionId, durationSec, ...card }) {
    if (!stage || (kind !== 'clear' && !stage.getState().connectedClients)) return failure('STAGE_OFFLINE');
    if (stageBusy) return failure('IMAGE_BUSY');
    stageBusy = true;
    try {
      if (kind === 'clear') return stage.control({ action: 'clear' })?.ok ? { ok: true, cleared: true } : failure('STAGE_FAILED');
      let result;
      if (kind === 'image') {
        const data = await loadImage(url, sessionId, { fetchAttachment });
        if (!stage.getState().connectedClients) return failure('STAGE_OFFLINE');
        const format = formats[codec(data)];
        const filename = `${randomBytes(24).toString('hex')}.${format}`;
        result = stage.show({ kind, url: `/stage/media/${filename}` }, { durationSec, filename, data, mime: `image/${format}` });
      } else {
        const text = [card.subtitle, cardBody(card), card.footer].filter(Boolean).join('\n\n');
        result = stage.show({ kind: 'markdown', title: card.title, text }, { durationSec });
      }
      if (!result?.ok) return failure('STAGE_FAILED');
      if (!stage.getState().connectedClients) {
        stage.control({ action: 'clear' });
        return failure('STAGE_FAILED');
      }
      return { ok: true, displayed: true, durationSec };
    } finally {
      stageBusy = false;
    }
  }

  async function route(payload, forwarded) {
    const { target, kind = payload.clear === true ? 'clear' : undefined, clear = kind === 'clear',
      deviceId, playerEntityId, url, sessionId, durationSec, ...card } = payload;
    const spec = capability(target);
    const invalid = failure('SCREEN_INVALID_PARAMS');
    const seconds = durationSec === undefined ? spec?.defaultSec : durationSec;
    if (!spec || !spec.kinds.includes(kind) || clear !== (kind === 'clear')
      || !Number.isInteger(seconds) || seconds < spec.min || seconds > spec.max
      || (deviceId !== undefined && (target !== 'stackchan' || typeof deviceId !== 'string' || !deviceId.trim() || deviceId.length > 128))
      || (playerEntityId !== undefined && (target !== 'tv' || !playerEntityId || normalizeTvEntityOverrides({ playerEntityId }).playerEntityId !== playerEntityId))
      || (kind === 'card' ? !validCard(card) : Object.keys(card).length)
      || (kind === 'image' ? typeof url !== 'string' || !url : url !== undefined || sessionId !== undefined)) return invalid;
    const args = { kind, durationSec: seconds, ...(kind === 'image' ? { url, sessionId } : card) };
    if (target === 'tv') return tv.cast({ target, playerEntityId, ...args });
    if (target === 'stage') return publishStage(args);
    if (kind !== 'card') return showImage({ deviceId, durationSec: seconds, ...(clear ? { clear } : { url, sessionId }) });
    if (!forwarded && forwardDeviceControl) {
      const remote = await forwardDeviceControl('/control/show-image', deviceId, payload);
      if (remote) return remote;
    }
    return screenImage.showImage({ deviceId, durationSec: seconds }, () => renderCard(card, 'stackchan'));
  }

  async function push(payload = {}, forwarded = false) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return screenReceipt('', failure('SCREEN_INVALID_PARAMS'));
    try {
      return screenReceipt(payload.target, await route(payload, forwarded));
    } catch (err) {
      const fallback = err?.statusCode === 503 ? 'IMAGE_DEVICE_OFFLINE' : 'IMAGE_FETCH_FAILED';
      return screenReceipt(payload.target, failure(/^IMAGE_[A-Z_]+$/.test(err?.message) ? err.message : fallback));
    }
  }
  return { push, serve: tv.serve, close: tv.close, capabilities: SCREEN_TARGETS, isActive: tv.isActive };
}
