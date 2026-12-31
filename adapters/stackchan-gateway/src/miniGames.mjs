import { cancelPhotoPose, executeEmotionPerformance, hasActivePhotoPose } from './photoPose.mjs';
import { buildEmotionMessage as defaultEmotionMessage } from './protocol.mjs';
import { isContinuousListen } from './playbackBargeIn.mjs';

export const FOOD_CHOICE_TTL_MS = 20_000;
export const MINI_GAME_CATALOG = Object.freeze([
  ['latiao', '辣条', 'happy', '香香的辣条，真好吃！谢谢你呀！'],
  ['bread', '面包', 'happy', '软软的小面包，真好吃！我好开心！'],
  ['cake', '蛋糕', 'happy', '甜甜的蛋糕，好吃！送你一个小爱心！'],
  ['chili', '辣椒', 'sad', '哎呀，好辣呀！我的嘴巴要冒火啦！'],
  ['bittermelon', '苦瓜', 'sad', '哎呀，好苦呀！我的小脸都皱起来啦！'],
  ['drink_water', '喝水', 'happy', '咕嘟咕嘟，喝点水真舒服！'],
  ['nap_zzz', '趣味打盹', 'curious', '假装打个小盹，呼噜呼噜，我还在这里哦！'],
  ['magic_sparkle', '变魔术', 'happy', '变变变！小星星，把快乐变出来！'],
].map(([id, label, fallbackEmotion, spokenLine], index) => Object.freeze({
  id, label, fallbackEmotion, spokenLine, nativeFallback: true, food: index < 5,
  emotion: index < 5 ? `game_eat_${id}` : `game_${id}`, bubble: label,
})));
const MENU = Object.freeze({
  emotion: 'game_eat_menu', fallbackEmotion: 'curious', nativeFallback: true, label: '选食物',
  bubble: '辣条 / 面包 / 蛋糕 / 辣椒 / 苦瓜',
});
const GUIDE = '想喂我吃什么呀？有辣条、面包、蛋糕、辣椒、苦瓜，说出来或者点屏幕都可以哦！';
const pendingFoodChoiceByDevice = new Map();

export function clearPendingFoodChoice(device) {
  const pending = pendingFoodChoiceByDevice.get(device?.id);
  if (!pending || pending.device !== device) return false;
  clearTimeout(pending.timer);
  pendingFoodChoiceByDevice.delete(device.id);
  return true;
}

export function getPendingFoodChoice(device, now = Date.now()) {
  const pending = pendingFoodChoiceByDevice.get(device?.id);
  return pending?.device === device && now < pending.expiresAt && device.conn?.readyState === 'open' ? pending : null;
}

function finishMiniGameFeedback(device, { hardwareCtrl, resumeAutoListening, buildEmotionMessage = defaultEmotionMessage }) {
  if (device.conn?.readyState !== 'open' || device.sleepTransition) return;
  if (isContinuousListen(device.mode) && !device.listening) resumeAutoListening?.(device);
  const emitEmotion = !hasActivePhotoPose(device);
  if (hardwareCtrl?.setFeedbackState) {
    hardwareCtrl.setFeedbackState(device, device.listening ? 'listening' : 'idle', { emitEmotion });
  } else if (emitEmotion) device.conn.sendJson(buildEmotionMessage(device.listening ? 'curious' : 'neutral'));
}

function beginFoodChoice(device, options) {
  clearTimeout(pendingFoodChoiceByDevice.get(device.id)?.timer);
  const pending = { device, expiresAt: Date.now() + FOOD_CHOICE_TTL_MS };
  pending.timer = setTimeout(() => {
    if (pendingFoodChoiceByDevice.get(device.id) !== pending) return;
    clearPendingFoodChoice(device);
    if (cancelPhotoPose(device, { onlyEmotion: MENU.emotion, clearEmotion: true })) finishMiniGameFeedback(device, options);
  }, FOOD_CHOICE_TTL_MS);
  pending.timer.unref?.();
  pendingFoodChoiceByDevice.set(device.id, pending);
}

export function parseMiniGameVoiceCommand(cleaned, pendingFoodChoice = null, now = Date.now()) {
  if (typeof cleaned !== 'string') return { matched: false };
  const text = cleaned.replace(/\s+/gu, '').replace(/[呀啊吧哦啦呢嘛。！？!?.]{0,4}$/u, '');
  const waiting = Boolean(pendingFoodChoice && now < pendingFoodChoice.expiresAt);
  const result = (action, game) => ({ matched: true, command: 'mini_game', type: 'mini_game', action, ...(game ? { game } : {}) });
  if (waiting && /^(?:取消|不吃了|算了)$/u.test(text)) return result('cancel');
  for (const game of MINI_GAME_CATALOG.filter(({ food }) => food)) {
    if (new RegExp(`^(?:吃|喂你吃|给你吃|喂你|变小)${game.label}$`, 'u').test(text)
        || (waiting && game.label === text)) return result('play', game.id);
  }
  if (/^(?:吃点东西|吃点饭|我饿了|饿了|吃饭|吃饭啦|喂你吃饭)$/u.test(text)) return result('menu');
  if (/^(?:喝点水|喝水|喝口水|我渴了|渴了)$/u.test(text)) return result('play', 'drink_water');
  if (/^(?:打个盹|假装睡觉|眯一会儿)$/u.test(text)) return result('play', 'nap_zzz');
  if (/^(?:变个魔术|变魔术|变身|变魔法)$/u.test(text)) return result('play', 'magic_sparkle');
  return { matched: false };
}

export async function executeMiniGameCommand(cmd, options) {
  const { device, signal } = options;
  if (signal?.aborted || device?.conn?.readyState !== 'open') return true;
  clearPendingFoodChoice(device);
  if (cmd.action === 'cancel') {
    cancelPhotoPose(device);
    finishMiniGameFeedback(device, options);
    return true;
  }
  const pose = cmd.action === 'menu' ? MENU : MINI_GAME_CATALOG.find(({ id }) => id === cmd.game);
  if (!pose) throw new Error(`Unknown mini-game: ${cmd.game || cmd.action}`);
  return executeEmotionPerformance({
    ...options, pose, spokenLine: pose === MENU ? GUIDE : pose.spokenLine,
    holdMs: pose === MENU ? FOOD_CHOICE_TTL_MS : 5600,
    onStart: () => { if (pose === MENU) beginFoodChoice(device, options); },
    onCancel: ({ clearEmotion }) => { if (clearEmotion) clearPendingFoodChoice(device); },
  });
}

export function handleMiniGameNotification(device, payload, options) {
  if (payload?.method !== 'notifications/stackchan/mini_game' || !getPendingFoodChoice(device)) return false;
  const game = MINI_GAME_CATALOG.find(({ food, emotion }) => food && emotion === payload.params?.emotion);
  if (!game && payload.params?.emotion !== 'neutral') return false;
  clearPendingFoodChoice(device);
  return runGameInteraction(device, options, (context) =>
    executeMiniGameCommand(game ? { action: 'play', game: game.id } : { action: 'cancel' }, context), Boolean(game));
}

export function runGameInteraction(device, options, execute, restoreFeedback = true) {
  const previousTurn = device.activeTurnAbort;
  const turn = new AbortController();
  device.activeTurnAbort = turn;
  device.activeTurnSessionId = ''; device.activeTurnId = '';
  // Release the old display before its abort handler can overwrite a local touch transition.
  cancelPhotoPose(device);
  previousTurn?.abort(new Error('Superseded by game interaction'));
  device.listening = false;
  device.onGameInteractionStart?.();
  const signal = options.signal ? AbortSignal.any([options.signal, turn.signal]) : turn.signal;
  void execute({ ...options, device, signal })
    .finally(() => {
      if (device.activeTurnAbort !== turn) return;
      device.activeTurnAbort = null; device.activeTurnSessionId = ''; device.activeTurnId = '';
      device.suppressAutoListenUntil = 0;
      options.hardwareCtrl?.stopPulse?.(device);
      if (restoreFeedback && !signal.aborted && !device._musicPlayToken) finishMiniGameFeedback(device, options);
      device.onGameInteractionFinish?.();
    })
    .catch((err) => (options.logger ?? console).warn?.(`[stackchan-gateway] game interaction failed (${device.id}): ${err?.message || err}`));
  return true;
}
