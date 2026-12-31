import { isNativeTvMusicSource } from './tvMusicRouter.mjs';

const TRANSPORT_ACTIONS = new Set(['pause', 'resume', 'stop', 'next', 'prev']);
const START_ACTIONS = new Set(['play', 'resume', 'next', 'prev']);
const TV_TARGET_PARAMETERS = ['tvApp', 'playerEntityId', 'adbEntityId'];

export function createMusicOutputControl(musicPlayer, tvMusicRouter) {
  let pending = Promise.resolve();

  const hasLocalSession = ({ state } = musicPlayer.getStatus()) => state !== 'idle';

  function getStatus() {
    const local = musicPlayer.getStatus();
    const tv = tvMusicRouter.getStatus();
    const activeOutput = hasLocalSession(local) ? 'stackchan' : tv.active ? 'tv' : 'idle';
    return { ...local, tv, activeOutput };
  }

  async function stopLocalPlayback() {
    return hasLocalSession() ? musicPlayer.stop() : { ok: true };
  }

  async function stopTvPlayback() {
    const stopped = await tvMusicRouter.control({ action: 'stop' });
    return stopped.ok ? stopped : { ...stopped, code: 'TV_HANDOFF_FAILED', error: `未能先停止电视音乐：${stopped.error}` };
  }

  function control(payload) {
    const body = payload ?? {};
    const action = String(body.action || 'status').trim().toLowerCase();
    const output = body.output === undefined ? '' : typeof body.output === 'string' ? body.output.trim().toLowerCase() : null;
    if (body.output !== undefined && output !== 'stackchan' && output !== 'tv') {
      return { ok: false, error: "output must be 'stackchan' or 'tv'." };
    }
    const nativeSource = isNativeTvMusicSource(body.source);
    if (output === 'stackchan' && nativeSource) {
      return { ok: false, error: "A native TV source is incompatible with output='stackchan'." };
    }
    const tvTarget = output === 'tv' || nativeSource;
    const tvParam = TV_TARGET_PARAMETERS.find((key) => body[key] !== undefined);
    if (!tvTarget && tvParam) return { ok: false, error: `${tvParam} requires output='tv' or a native TV source.` };
    if (output === 'stackchan' && body.speakerMode !== undefined) {
      return { ok: false, error: "speakerMode is incompatible with output='stackchan'." };
    }
    const explicitTv = tvTarget || body.speakerMode !== undefined;
    if (action === 'status' && !explicitTv) return getStatus();

    // Serialize output handoffs so concurrent requests cannot both start playing.
    const result = pending.then(async () => {
      if (explicitTv || (!output && TRANSPORT_ACTIONS.has(action) && tvMusicRouter.isActive() && !hasLocalSession())) {
        const tv = await tvMusicRouter.control(body, { beforePlayback: stopLocalPlayback });
        return action === 'status' && tv.ok ? getStatus() : { ...tv, output: 'tv' };
      }
      const beforePlayback = START_ACTIONS.has(action) && tvMusicRouter.isActive() ? stopTvPlayback : undefined;
      return musicPlayer.control(body, { beforePlayback });
    });
    pending = result.then(() => undefined, () => undefined);
    return result;
  }

  return { control, getStatus };
}
