export const STACKCHAN_SCREEN = Object.freeze({ min: 3, max: 30, defaultSec: 10 });
export const STACKCHAN_CAPTURE_PREVIEW_SEC = 6;

export function validScreenDuration(seconds) {
  return Number.isInteger(seconds) && seconds >= STACKCHAN_SCREEN.min && seconds <= STACKCHAN_SCREEN.max;
}
