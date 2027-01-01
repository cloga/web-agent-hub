export const superseded = () => ({ ok: false, code: 'PLAYBACK_SUPERSEDED', error: 'Local playback request was superseded' });

// A user selection may outlive the stream it replaces. Only automatic work
// belongs to that stream, including the wait for an alternate source.
export function createMusicPreparation() {
  let userPrep, autoPrep;

  function cancel(includeUser = true) {
    autoPrep?.abort();
    if (includeUser) userPrep?.abort();
  }

  async function user(prepare) {
    cancel();
    const controller = new AbortController();
    userPrep = controller;
    try {
      return await prepare(controller.signal);
    } catch (err) {
      if (controller.signal.aborted) return superseded();
      throw err;
    } finally {
      if (userPrep === controller) userPrep = null;
    }
  }

  async function automatic(runSignal, prepare) {
    if (runSignal.aborted || (userPrep && !userPrep.signal.aborted)) return superseded();
    const controller = new AbortController();
    autoPrep = controller;
    const signal = AbortSignal.any([controller.signal, runSignal]);
    try {
      const result = await prepare(signal);
      return signal.aborted ? superseded() : result;
    } catch (err) {
      if (signal.aborted) return superseded();
      throw err;
    } finally {
      if (autoPrep === controller) autoPrep = null;
    }
  }
  return { user, automatic, cancel };
}

export async function stepRemotePlaylist(queue, delta, { deviceId, automatic = false, beforePlayback, signal }, play) {
  if (!automatic && delta > 0) queue.skip();
  let steps = await queue.steps(delta, automatic, signal);
  while (steps.length) {
    if (signal.aborted) return superseded();
    const step = steps.shift();
    const song = step.song;
    const query = [song.artists, song.title || song.name].filter(Boolean).join(' ');
    const res = await play({ query, deviceId }, { beforePlayback, step, signal });
    if (res.ok) return res;
    if (signal.aborted) return superseded();
    if (res.code === 'TV_HANDOFF_FAILED') return res;
    if (automatic) {
      if (queue.failed()) throw new Error('连续 5 首歌曲无法播放');
      steps = await queue.steps(delta, true, signal);
    }
  }
  if (signal.aborted) return superseded();
  return { ok: false, error: '列表中的候选歌曲均无法播放' };
}
