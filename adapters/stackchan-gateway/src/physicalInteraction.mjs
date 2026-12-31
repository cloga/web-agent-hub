const FEEDBACK = new Map([
  ['screen_poke', { cooldown: 5000, emotion: 'poke_angry', text: '哼！轻一点嘛，别弹我！' }],
  ['fall_tipped', { cooldown: 6000, emotion: 'fall_cry', text: '呜呜，我倒啦！帮我扶起来好吗？' }],
  ['fall_recovered', { cooldown: 3000, emotion: 'neutral', text: '谢谢你扶我起来，我好啦！' }],
  ['hard_shake', { cooldown: 6000, emotion: 'fall_cry', text: '呜呜，晃得我头晕啦，轻一点哦！' }],
]);

export function createPhysicalInteraction({ speakToDevice, isBusy, stage, now = Date.now, logger = console }) {
  const devices = new Map();
  const idle = (device) => device.conn?.readyState === 'open' && !isBusy(device);

  function handle(device, event) {
    const feedback = FEEDBACK.get(event);
    if (!feedback || !idle(device)) return false;
    let state = devices.get(device.id);
    if (!state) {
      state = { device, last: new Map(), pending: null };
      devices.set(device.id, state);
    }
    if (state.device !== device || state.pending) return false;
    const receivedAt = now();
    if (receivedAt - (state.last.get(event) ?? -Infinity) < feedback.cooldown) return false;
    const controller = new AbortController();
    state.pending = controller;
    void (async () => {
      try {
        await speakToDevice(device, feedback.text, {
          physicalFeedback: true,
          signal: controller.signal,
          shouldStart: () => {
            const startedAt = now();
            if (controller.signal.aborted || !idle(device) || startedAt - receivedAt >= feedback.cooldown) return false;
            state.last.set(event, startedAt);
            stage?.updateSubtitle?.({ author: 'StackChan', text: feedback.text, emotion: feedback.emotion });
            return true;
          },
        });
      } catch (error) {
        if (!controller.signal.aborted) logger.warn?.(`[stackchan-gateway] physical feedback ${event} failed: ${error.message}`);
      } finally {
        if (state.pending === controller) state.pending = null;
      }
    })();
    return true;
  }

  function disconnect(device) {
    const state = devices.get(device.id);
    if (state?.device !== device) return;
    state.pending?.abort();
    devices.delete(device.id);
  }

  return { handle, disconnect };
}
