import { isNativeTvMusicSource } from './tvMusicRouter.mjs';

const TRANSPORT_ACTIONS = new Set(['pause', 'resume', 'stop', 'next', 'prev']);
const START_ACTIONS = new Set(['play', 'resume', 'next', 'prev']);
const TV_TARGET_PARAMETERS = ['tvApp', 'playerEntityId', 'adbEntityId'];

function hasActiveMusic(output, includePaused = false) {
  if (!includePaused && output?.isActive) return output.isActive();
  const status = output?.getStatus?.();
  return status?.activeOutput === 'tv' || (status?.activeOutput === 'stackchan' && (includePaused || !status.userPaused))
    || status?.state === 'playing' || status?.state === 'paused_by_focus';
}

export function isMusicActive(output, audioFocus) {
  const content = audioFocus?.getState?.()?.content;
  return Boolean((content && !content.userPaused) || hasActiveMusic(output));
}

// Latch user intent before yielding to the serialized output queue: a dialog
// release (including a concurrent abort) must not restart background content.
export async function stopVoiceContent(output, audioFocus, action, logger) {
  const active = hasActiveMusic(output, action === 'stop');
  const paused = audioFocus?.pauseContent?.();
  if (!active) return paused;
  const result = await output.control({ action });
  if (!result.ok) logger?.warn?.(`[stackchan-gateway] music ${action} failed: ${result.error}`);
  return { ...result, music: true };
}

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

  return { control, getStatus, isActive: () => musicPlayer.isActive() || tvMusicRouter.isActive() };
}
