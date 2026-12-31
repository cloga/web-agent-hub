import { isNativeTvMusicSource } from './tvMusicRouter.mjs';

const TRANSPORT_ACTIONS = new Set(['pause', 'resume', 'stop', 'next', 'prev']);
const START_ACTIONS = new Set(['play', 'resume', 'next', 'prev']);

export function createMusicOutputControl(musicPlayer, tvMusicRouter) {
  let pending = Promise.resolve();

  function getStatus() {
    const local = musicPlayer.getStatus();
    const tv = tvMusicRouter.getStatus();
    const activeOutput = musicPlayer.isActive() ? 'stackchan' : tv.active ? 'tv' : local.state === 'idle' ? 'idle' : 'stackchan';
    return { ...local, tv, activeOutput };
  }

  async function stopLocalPlayback() {
    return musicPlayer.isActive() ? musicPlayer.stop() : { ok: true };
  }

  function control(payload) {
    const body = payload ?? {};
    const action = String(body.action || 'status').trim().toLowerCase();
    const output = body.output === undefined ? '' : typeof body.output === 'string' ? body.output.trim().toLowerCase() : null;
    if (body.output !== undefined && output !== 'stackchan' && output !== 'tv') {
      return { ok: false, error: "output must be 'stackchan' or 'tv'." };
    }
    const explicitTv = output === 'tv' || isNativeTvMusicSource(body.source) || (!output && body.speakerMode !== undefined);
    if (!explicitTv && body.speakerMode !== undefined) return { ok: false, error: 'speakerMode requires TV output.' };
    if (action === 'status' && !explicitTv) return getStatus();

    // Serialize output handoffs so concurrent requests cannot both start playing.
    const result = pending.then(async () => {
      if (explicitTv || (!output && TRANSPORT_ACTIONS.has(action) && tvMusicRouter.isActive() && musicPlayer.getStatus().state === 'idle')) {
        const tv = await tvMusicRouter.control(body, { beforePlayback: stopLocalPlayback });
        return action === 'status' && tv.ok ? getStatus() : { ...tv, output: 'tv' };
      }
      if (START_ACTIONS.has(action) && tvMusicRouter.isActive()) {
        const stopped = await tvMusicRouter.control({ action: 'stop' });
        if (!stopped.ok) return { ...stopped, error: `未能先停止电视音乐：${stopped.error}` };
      }
      return musicPlayer.control(body);
    });
    pending = result.then(() => undefined, () => undefined);
    return result;
  }

  return { control, getStatus };
}
