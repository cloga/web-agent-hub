import { buildTtsState } from './protocol.mjs';

const FEEDBACK = new Map([
  ['screen_poke', { cooldown: 5000, emotion: 'poke_angry', text: '哼！轻一点嘛，别弹我！' }],
  ['fall_tipped', { cooldown: 6000, emotion: 'fall_cry', text: '呜呜，我倒啦！帮我扶起来好吗？',
    dizzyText: '哎呀，摔得我头晕眼花啦！快扶我起来吧！' }],
  ['fall_recovered', { cooldown: 3000, emotion: 'neutral', text: '谢谢你扶我起来，我好啦！' }],
  ['hard_shake', { cooldown: 6000, emotion: 'fall_cry', text: '呜呜，晃得我好难受，轻一点嘛！',
    dizzyText: '哎呀呀，晃得我头好晕，轻一点哦！' }],
]);
export const PHYSICAL_PHRASES = Object.freeze([...FEEDBACK.values()].flatMap(({ text, dizzyText }) => dizzyText ? [text, dizzyText] : [text]));

export function startPhysicalFeedback(device, epoch, signal) {
  device.conn.sendJson({ ...buildTtsState('start'), physical_feedback: true });
  let stopped = false;
  const stop = (interrupt = false) => {
    if (stopped) return;
    stopped = true;
    signal?.removeEventListener('abort', onAbort);
    if (device.audioEpoch === epoch && device.conn.readyState === 'open') {
      device.conn.sendJson({ ...buildTtsState('stop'), physical_feedback: true, ...(interrupt ? { interrupt } : {}) });
    }
  };
  const onAbort = () => stop(true);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  return stop;
}

export function createPhysicalInteraction({ speakToDevice, isBusy, stage, now = Date.now, logger = console }) {
  const devices = new Map();
  const idle = (device) => device.conn?.readyState === 'open' && !isBusy(device);

  function handle(device, event, emotion) {
    const feedback = FEEDBACK.get(event);
    if (!feedback || !idle(device)) return false;
    const line = emotion === 'fall_dizzy' && feedback.dizzyText
      ? { text: feedback.dizzyText, emotion } : feedback;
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
        await speakToDevice(device, line.text, {
          physicalFeedback: true,
          signal: controller.signal,
          shouldStart: () => {
            const startedAt = now();
            if (controller.signal.aborted || !idle(device) || startedAt - receivedAt >= feedback.cooldown) return false;
            state.last.set(event, startedAt);
            stage?.updateSubtitle?.({ author: 'StackChan', text: line.text, emotion: line.emotion });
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

  function interrupt(device) {
    const state = devices.get(device.id);
    if (state?.device === device) state.pending?.abort();
  }

  function disconnect(device) {
    if (devices.get(device.id)?.device !== device) return;
    interrupt(device);
    devices.delete(device.id);
  }

  return { handle, interrupt, disconnect };
}
