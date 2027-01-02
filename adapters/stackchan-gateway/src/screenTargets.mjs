import { randomBytes } from 'node:crypto';
import { codec, loadImage, publicUrl } from './screenImage.mjs';
import { STACKCHAN_SCREEN } from './screenDuration.mjs';
import { cardBody, renderCard, renderWebpage, validCard } from './screenRenderer.mjs';
import { checkSharedText, loadWebpage } from './screenWebpage.mjs';
import { createTvScreenCast } from './tvScreenCast.mjs';
import { normalizeTvEntityOverrides } from './tvPlaybackShared.mjs';
import { createCameraScreenCast } from './cameraScreenCast.mjs';

const kinds = Object.freeze(['image', 'card', 'webpage', 'camera', 'clear']);
export const SCREEN_TARGETS = Object.freeze({
  stackchan: Object.freeze({ route: 'rgb565', kinds, ...STACKCHAN_SCREEN }),
  tv: Object.freeze({ route: 'dlna', kinds, min: 5, max: 600, defaultSec: 60 }),
  stage: Object.freeze({ route: 'stage', kinds, min: 5, max: 600, defaultSec: 60 }),
});
const formats = { mjpeg: 'jpeg', png: 'png', gif: 'gif', webp: 'webp' };
const failure = (code) => ({ ok: false, code });
const modes = { stackchan: ['snapshot', 'snapshot_refresh'], stage: ['snapshot', 'live_mjpeg'], tv: ['snapshot', 'live_hls', 'live_mpegts'] };

function limits(target, camera) {
  const spec = capability(target);
  if (!spec || !camera || target === 'stackchan') return spec;
  return { ...spec, min: target === 'tv' ? 15 : 5, max: 1800, defaultSec: 300 };
}

function capability(target) {
  return typeof target === 'string' && Object.hasOwn(SCREEN_TARGETS, target) ? SCREEN_TARGETS[target] : null;
}

function validFields(kind, card, target) {
  if (kind === 'camera') {
    const { cameraDeviceId: id, refreshSec, streamFormat, renew, ...extra } = card;
    return !Object.keys(extra).length
      && (renew === undefined || (target !== 'stackchan' && typeof renew === 'boolean'))
      && (id === undefined || (typeof id === 'string' && id.trim() === id && /^[\p{L}\p{N}_.: -]{1,80}$/u.test(id)))
      && (refreshSec === undefined || (target === 'stackchan' && Number.isInteger(refreshSec) && refreshSec >= 3 && refreshSec <= 15))
      && (streamFormat === undefined || (target === 'tv' && ['hls', 'mpegts'].includes(streamFormat)));
  }
  if (kind === 'card') return validCard(card);
  const keys = Object.keys(card);
  if (kind === 'image' && keys.length) {
    return keys.length === 1 && keys[0] === 'title' && validCard(card) && !/[\x00-\x1f\x7f-\x9f]/.test(card.title);
  }
  return !keys.length || (kind === 'webpage' && keys.length === 1 && keys[0] === 'title' && validCard(card));
}

export function screenReceipt(target, result) {
  const camera = result?.mode !== undefined;
  const spec = limits(target, camera);
  const tvCamera = camera && target === 'tv';
  const verified = tvCamera && result.playbackVerified === true && ['playing', 'buffering'].includes(result.playerState);
  const displayed = result?.displayed === true && (!tvCamera || (verified && result.playerState === 'playing'));
  const submitted = tvCamera ? typeof result.displayed === 'boolean' : displayed;
  const cleared = result?.cleared === true;
  const duration = result?.durationSec;
  const ok = Boolean(spec && result?.ok === true && submitted !== cleared && (!result.code || result.code === 'OK')
    && (!camera || (submitted && modes[target]?.includes(result.mode) && typeof result.cameraDeviceId === 'string' && /^[\w.-]{1,80}$/.test(result.cameraDeviceId)))
    && (cleared || (Number.isInteger(duration) && duration >= spec.min && duration <= spec.max)));
  const known = typeof result?.code === 'string' && /^(?:(?:TV|IMAGE|STAGE|WEBPAGE|CAMERA)_[A-Z_]{1,48}|SCREEN_INVALID_PARAMS|SCREEN_SHARED_PRIVACY_BLOCKED|FIRMWARE_SCREEN_IMAGE_UNSUPPORTED)$/.test(result.code);
  const code = ok ? 'OK' : known ? result.code : 'SCREEN_UNCONFIRMED';
  return { ok, target: spec ? target : '', route: spec?.route || '', displayed: ok && displayed, cleared: ok && cleared,
    ...(ok && camera && { mode: result.mode, cameraDeviceId: result.cameraDeviceId }),
    ...(ok && camera && target !== 'stackchan' && result.renewed === true && { renewed: true }),
    ...(ok && tvCamera && { playerState: result.playerState, playbackVerified: verified }),
    ...(code === 'CAMERA_AMBIGUOUS' && Array.isArray(result.candidates) && { candidates: result.candidates.filter(id => typeof id === 'string' && /^[\w.-]{1,80}$/.test(id)) }),
    durationSec: ok && submitted ? duration : 0, code, ...(!ok ? { error: code } : {}) };
}

export function createScreenTargets({ screenImage, showImage, stage, forwardDeviceControl, fetchAttachment, ...options }) {
  const tv = createTvScreenCast({ ...options, fetchAttachment });
  const camera = createCameraScreenCast({ ...options, stage, screenImage, tv });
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
        result = stage.show({ kind, url: `/stage/media/${filename}`, ...(card.title && { title: card.title }) },
          { durationSec, filename, data, mime: `image/${format}` });
      } else if (kind === 'webpage') {
        const summary = await loadWebpage({ url, title: card.title, target: 'stage' }, options.webpage);
        if (!stage.getState().connectedClients) return failure('STAGE_OFFLINE');
        const plain = (s) => s.replace(/([\\`*_[\]~])/g, '\\$1').replaceAll('](', ']\\(');
        const text = [summary.subtitle, plain(summary.body), new URL(url).href].filter(Boolean).join('\n\n');
        result = stage.show({ kind: 'markdown', title: plain(summary.title), text }, { durationSec });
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

  async function route(payload, forwarded, context, leaseOwner) {
    const { target, kind = payload.clear === true ? 'clear' : undefined, clear = kind === 'clear',
      deviceId, playerEntityId, url, sessionId, durationSec, ...card } = payload;
    const spec = limits(target, kind === 'camera');
    const invalid = failure('SCREEN_INVALID_PARAMS');
    const seconds = durationSec === undefined ? spec?.defaultSec : durationSec;
    const webpage = kind === 'webpage';
    const needsUrl = kind === 'image' || webpage;
    if (!spec || !spec.kinds.includes(kind) || clear !== (kind === 'clear')
      || !Number.isInteger(seconds) || seconds < spec.min || seconds > spec.max
      || (deviceId !== undefined && (target !== 'stackchan' || typeof deviceId !== 'string' || !deviceId.trim() || deviceId.length > 128))
      || (playerEntityId !== undefined && (target !== 'tv' || !playerEntityId || normalizeTvEntityOverrides({ playerEntityId }).playerEntityId !== playerEntityId))
      || !validFields(kind, card, target)
      || (needsUrl ? typeof url !== 'string' || !url || url.length > 2048 : url !== undefined)
      || (kind !== 'image' && sessionId !== undefined)) return invalid;
    const args = { kind, durationSec: seconds, ...card, ...(needsUrl ? { url, sessionId } : {}) };
    if (target === 'stackchan' && kind !== 'camera') camera.interrupt(deviceId, false);
    if (target === 'stage' && kind !== 'camera') camera.stopStage();
    if (kind === 'camera') {
      if (target === 'stage' && stageBusy) return failure('IMAGE_BUSY');
      const request = { ...args, target, deviceId, playerEntityId, leaseOwner };
      return card.renew ? camera.renew(request, context) : camera.cast(request, context);
    }
    if (target === 'tv') {
      for (const field of Object.values(card).flat()) checkSharedText(field);
      if (url && (webpage || !url.startsWith('/'))) checkSharedText(publicUrl(url, webpage ? 'WEBPAGE' : 'IMAGE').href);
      return tv.cast({ target, playerEntityId, ...args });
    }
    if (target === 'stage') return publishStage(args);
    if (kind !== 'card' && !webpage) return showImage({ deviceId, durationSec: seconds, ...(clear ? { clear } : { url, sessionId }) });
    if (!forwarded && forwardDeviceControl) {
      const remote = await forwardDeviceControl('/control/show-image', deviceId, payload);
      if (remote) return remote;
    }
    return screenImage.showImage({ deviceId, durationSec: seconds }, async () => webpage
      ? renderWebpage(await loadWebpage(payload, options.webpage), target) : renderCard(card, target));
  }

  async function push(payload = {}, forwarded = false, context) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return screenReceipt('', failure('SCREEN_INVALID_PARAMS'));
    try {
      return screenReceipt(payload.target, await route(payload, forwarded, context));
    } catch (err) {
      const fallback = err?.statusCode === 503 ? 'IMAGE_DEVICE_OFFLINE' : 'IMAGE_FETCH_FAILED';
      return screenReceipt(payload.target, failure(/^(?:(?:IMAGE|WEBPAGE)_[A-Z_]+|SCREEN_SHARED_PRIVACY_BLOCKED)$/.test(err?.message) ? err.message : fallback));
    }
  }
  function interrupt(deviceId, clear = true) {
    camera.interrupt(deviceId, false);
    return screenImage.interrupt(deviceId, clear);
  }
  function showLocalImage(payload) {
    camera.interrupt(payload.deviceId, false);
    return screenImage.showImage(payload);
  }
  function startLease({ leaseOwner, target, ...args }, context) {
    if (!['stage', 'tv'].includes(target) || args.renew !== undefined) return failure('SCREEN_INVALID_PARAMS');
    return route({ ...args, target, kind: 'camera' }, false, context, leaseOwner);
  }
  return { push, showLocalImage, serve: tv.serve, serveStage: camera.serveStage, interrupt,
    startLease, renewLease: camera.renew, releaseLease: camera.releaseLease,
    close: () => Promise.all([tv.close(), camera.close(), screenImage?.close?.()]),
    capabilities: SCREEN_TARGETS, isActive: () => tv.isActive() || camera.isActive() };
}
