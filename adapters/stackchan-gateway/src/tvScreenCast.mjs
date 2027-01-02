import { randomBytes } from 'node:crypto';
import { isDirectPrivateLanRequest, resolveClientRemoteAddress } from './httpSecurity.mjs';
import { lanIp, loadImage } from './screenImage.mjs';
import { normalizeTvImage, renderCard, renderWebpage } from './screenRenderer.mjs';
import { checkSharedText, loadWebpage } from './screenWebpage.mjs';
import { discoverTvEntities, isUsableEntity, TV_MEDIA_ENTITY_OPTIONS } from './tvPlaybackShared.mjs';
import { createTvCameraStream } from './tvCameraStream.mjs';

const failure = (code) => ({ ok: false, code, error: code, displayed: false, cleared: false });
const capacity = 4;
const ttl = 60_000;

function frameOrigin(lanUrl, externalPort) {
  if (!URL.canParse(lanUrl)) return '';
  const url = new URL(lanUrl);
  if (url.protocol !== 'http:' || url.username || url.password || !lanIp(url.hostname) || url.port === '0') return '';
  if (!url.port && externalPort) url.port = String(externalPort);
  return url.origin;
}

export function createTvScreenCast({ homeAssistant, lanUrl, externalPort, fetchAttachment, logger = console,
  normalize = normalizeTvImage, webpage, spawnImpl, verifyDelayMs } = {}) {
  const origin = frameOrigin(lanUrl, externalPort);
  const camera = createTvCameraStream({ homeAssistant, origin, logger, spawnImpl, verifyDelayMs });
  const frames = new Map();
  const active = new Map();
  const busy = new Set();
  let closed = false;
  let generation = 0;
  let pendingCamera;

  function revoke(path) {
    clearTimeout(frames.get(path)?.timer);
    frames.delete(path);
  }

  function serve(req, res) {
    if (req.url.startsWith('/tv-camera-stream/')) return camera.serve(req, res);
    const frame = frames.get(req.url);
    const peer = resolveClientRemoteAddress(req).replace(/^::ffff:/, '');
    if (!frame || Date.now() >= frame.until || !['HEAD', 'GET'].includes(req.method)
      || !lanIp(peer) || !isDirectPrivateLanRequest(req)) return res.writeHead(404).end();
    res.writeHead(200, {
      'Content-Type': 'image/jpeg', 'Content-Length': frame.data.length,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : frame.data);
  }

  function remove(player) {
    const current = active.get(player);
    if (!current) return;
    clearTimeout(current.timer);
    revoke(current.path);
    active.delete(player);
  }

  async function stop(player) {
    const result = await homeAssistant.callService('media_player', 'media_stop', { entity_id: player });
    return result?.ok === true ? { ok: true, cleared: true } : failure('TV_STOP_FAILED');
  }

  async function expire(player, current) {
    if (active.get(player) !== current || closed) return;
    if (busy.has(player)) {
      current.timer = setTimeout(() => expire(player, current), 250);
      current.timer.unref();
      return;
    }
    busy.add(player);
    remove(player);
    try {
      // A different media source may have taken over since the preview was sent.
      const state = await homeAssistant.getEntityState?.(player);
      if (state?.ok === false) {
        logger.warn?.('[screen_push] TV_STATE_UNAVAILABLE');
        return;
      }
      const url = state?.entity?.attributes?.media_content_id;
      if (closed || (url && url !== origin + current.path)) return;
      if (!(await stop(player)).ok) logger.warn?.('[screen_push] TV_STOP_FAILED');
    } catch {
      logger.warn?.('[screen_push] TV_STOP_FAILED');
    } finally {
      busy.delete(player);
    }
  }

  async function discover(playerEntityId) {
    if (!homeAssistant?.isEnabled?.()) return failure('TV_DLNA_UNAVAILABLE');
    let listed;
    try {
      listed = await homeAssistant.listDevices(TV_MEDIA_ENTITY_OPTIONS);
    } catch {
      return failure('TV_OFFLINE');
    }
    if (listed?.ok !== true || closed) return failure('TV_OFFLINE');
    const devices = Array.isArray(listed.devices) ? listed.devices : [];
    const online = (item) => isUsableEntity(item) && item.state !== 'off';
    const { dlnaTarget: player } = discoverTvEntities(devices.filter(online), { playerEntityId }, { strictOverrides: true });
    if (!player) {
      const offline = devices.some((item) => item && !online(item)
        && (playerEntityId ? item.entityId === playerEntityId : /dlna|dmr/i.test(`${item.entityId} ${item.name}`)));
      return failure(offline ? 'TV_OFFLINE' : 'TV_DLNA_UNAVAILABLE');
    }
    return { ok: true, player };
  }

  async function cast({ target, kind, playerEntityId, durationSec = 60, url, sessionId, ...card }) {
    if (target !== 'tv' || !['clear', 'image', 'card', 'webpage', 'camera'].includes(kind)
      || !Number.isInteger(durationSec) || (kind === 'camera' ? durationSec < 15 || durationSec > 1800 || !card.source
        : durationSec < 5 || durationSec > 600)) return failure('SCREEN_INVALID_PARAMS');
    if (closed) return failure('TV_OFFLINE');
    const ticket = ++generation;
    if (kind === 'clear' && camera.isActive() && (!playerEntityId || playerEntityId === camera.player())) return camera.stop();
    if (kind === 'clear' && pendingCamera && (!playerEntityId || playerEntityId === pendingCamera.playerEntityId)) {
      pendingCamera = null;
      return { ok: true, cleared: true };
    }
    if (kind === 'camera') pendingCamera = { ticket, playerEntityId };
    // A clear must revoke the known preview even when discovery has since lost its renderer.
    const selected = playerEntityId || (active.size === 1 ? active.keys().next().value : null);
    const found = kind === 'clear' && active.has(selected) ? { ok: true, player: selected } : await discover(playerEntityId);
    if (pendingCamera?.ticket === ticket) pendingCamera = null;
    if (!found.ok) return found;
    const { player } = found;
    if (ticket !== generation && (kind === 'camera' || camera.isActive())) return failure('TV_STREAM_FAILED');
    if (kind !== 'clear' && camera.isActive()) {
      const stopped = await camera.stop();
      if (!stopped.ok) return stopped;
      if (closed || ticket !== generation) return failure('TV_STREAM_FAILED');
    }
    if (busy.has(player) || busy.size >= capacity) return failure('IMAGE_BUSY');
    if (kind === 'camera') {
      if (!origin) return failure('IMAGE_LAN_REQUIRED');
      remove(player);
      return camera.start({ player, source: card.source, streamFormat: card.streamFormat, durationSec, leaseOwner: card.leaseOwner });
    }
    busy.add(player);
    let path;
    let error = kind === 'clear' ? 'TV_STOP_FAILED' : 'IMAGE_FETCH_FAILED';
    try {
      if (kind === 'clear') {
        remove(player);
        return await stop(player);
      }
      if (!origin) return failure('IMAGE_LAN_REQUIRED');
      let data;
      if (kind === 'webpage') {
        const summary = await loadWebpage({ url, title: card.title, target }, { logger, ...webpage });
        try {
          data = await renderWebpage(summary, target);
        } catch (err) {
          if (!summary.thumbnail || err.message !== 'IMAGE_TRANSCODE_FAILED') throw err;
          logger.warn?.('[screen_push] WEBPAGE_THUMBNAIL_OMITTED');
          data = await renderWebpage({ ...summary, thumbnail: undefined }, target);
        }
      } else if (kind === 'card') data = await renderCard(card, target);
      else data = await normalize(await loadImage(url, sessionId, { fetchAttachment, checkUrl: checkSharedText }));
      if (closed) return failure('TV_OFFLINE');
      if (frames.size >= capacity) return failure('IMAGE_BUSY');
      path = `/tv-screen-image/${randomBytes(24).toString('hex')}.jpg`;
      const timer = setTimeout(() => revoke(path), ttl);
      timer.unref();
      frames.set(path, { data, timer, until: Date.now() + ttl });
      error = 'TV_CAST_FAILED';
      const sent = await homeAssistant.callService('media_player', 'play_media', {
        entity_id: player, media_content_type: 'image/jpeg', media_content_id: origin + path,
      });
      if (sent?.ok !== true || closed) return failure(error);
      remove(player);
      const current = { path };
      current.timer = setTimeout(() => expire(player, current), durationSec * 1000);
      current.timer.unref();
      active.set(player, current);
      return { ok: true, displayed: true, durationSec };
    } catch (err) {
      return failure(/^(?:(?:IMAGE|WEBPAGE)_[A-Z_]+|SCREEN_SHARED_PRIVACY_BLOCKED)$/.test(err?.message) ? err.message : error);
    } finally {
      if (path && active.get(player)?.path !== path) revoke(path);
      busy.delete(player);
    }
  }

  function close() {
    closed = true;
    for (const player of active.keys()) remove(player);
    for (const path of frames.keys()) revoke(path);
    return camera.stop();
  }
  return { cast, serve, close, renewCamera: camera.renew, releaseCamera: camera.release,
    isActive: () => camera.isActive() || active.size > 0 || busy.size > 0 };
}
