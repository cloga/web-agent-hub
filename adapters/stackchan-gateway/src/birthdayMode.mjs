import { runGameInteraction } from './miniGames.mjs';
import { cancelPhotoPose, executeEmotionPerformance, getPoseFollowUp } from './photoPose.mjs';
import { isContinuousListen } from './playbackBargeIn.mjs';
import { buildEmotionMessage } from './protocol.mjs';

const LIT = 'birthday_cake_lit';
const PARTY = 'birthday_cake_confetti';
const scene = (emotion, label) => ({
  emotion, label, bubble: label, fallbackEmotion: 'happy', requiresCapability: true, clearOnAbort: true,
});

export function parseBirthdayVoiceCommand(cleaned, { pendingBirthdayBlow = false } = {}) {
  if (typeof cleaned !== 'string') return { matched: false };
  const text = cleaned.replace(/\s+/gu, '').replace(/[呀啊吧哦啦呢。！？!?.，,]+$/u, '');
  const result = (action) => ({ matched: true, command: 'birthday', type: 'birthday', action });
  if (pendingBirthdayBlow) {
    if (/^(?:吹|呼呼?|吹一下|吹蜡烛|吹灭(?:蜡烛)?)$/u.test(text)) return result('blow');
    if (/^(?:取消|退出生日模式|不玩了)$/u.test(text)) return result('cancel');
  }
  if (/^(?:生日快乐|(?:今天)?过生日|(?:开启|打开|进入)?生日模式|点生日蜡烛)$/u.test(text)) {
    return { ...result('start'), name: '你' };
  }
  const raw = text.match(/^今天是(.+)的生日$/u)?.[1]
    ?? text.match(/^祝(.+)生日快乐$/u)?.[1]
    ?? text.match(/^(.+?)(?:今天)?过生日$/u)?.[1];
  const guest = raw?.replace(/^[，,、：:“”]+|[，,、：:“”]+$/gu, '');
  if (!guest || !/^[\p{Script=Han}A-Za-z0-9]{1,10}$/u.test(guest)
      || /怎么|什么|为什么|谁|不想|不要|不是|能不能|可以|明天|昨天|播放|放首|打开|开启|进入|模式|唱歌|讲讲/u.test(guest)) {
    return { matched: false };
  }
  return { ...result('start'), name: guest === '我' ? '你' : guest };
}

export function getPendingBirthdayBlow(device) {
  return getPoseFollowUp(device)?.kind === 'birthday';
}

export function clearBirthdayMode(device) {
  return cancelPhotoPose(device, { onlyEmotion: LIT, clearEmotion: true })
    || cancelPhotoPose(device, { onlyEmotion: PARTY, clearEmotion: true });
}

function celebrate({ name, celebrateHoldMs }, options) {
  return executeEmotionPerformance({
    ...options, pose: scene(PARTY, '彩带飞起来啦'), holdMs: options.celebrateHoldMs ?? celebrateHoldMs,
    spokenLine: `祝${name}生日快乐！愿你的心愿都能实现！`,
  });
}

export function handleBirthdayNotification(device, payload, options) {
  if (payload?.method !== 'notifications/stackchan/birthday_blow' || !getPendingBirthdayBlow(device)) return false;
  const pending = getPoseFollowUp(device);
  if (device.activeTurnAbort && device.activeTurnAbort.signal !== pending.signal) return false;
  return runGameInteraction(device, options, (context) => celebrate(pending, context));
}

export async function executeBirthdayCommand(cmd, options) {
  const { device, signal, autoBlowMs = 12000, celebrateHoldMs = 6000 } = options;
  if (signal?.aborted || device?.conn?.readyState !== 'open') return true;
  if (cmd.action === 'cancel') {
    clearBirthdayMode(device);
    if (isContinuousListen(device.mode)) options.resumeAutoListening?.(device);
    if (!device.listening) options.hardwareCtrl?.setFeedbackState?.(device, 'idle', { emitEmotion: false });
    return true;
  }
  if (cmd.action === 'blow') {
    if (!getPendingBirthdayBlow(device)) return false;
    return celebrate(getPoseFollowUp(device), options);
  }
  if (cmd.action !== 'start') return false;
  const name = cmd.name || '你';
  const followUp = { kind: 'birthday', name, celebrateHoldMs, signal };
  return executeEmotionPerformance({
    ...options, pose: scene(LIT, '生日蛋糕'), holdMs: autoBlowMs, followUp,
    spokenLine: `${name === '你' ? '小寿星' : name}，许个愿吧！说一声“吹”，一起吹蜡烛！`,
    onRestore() {
      // A timeout must not interrupt an utterance already in progress.
      if (device.activeTurnAbort || device.vad?.hasSpeech?.() || device.sleepTransition) {
        device.conn.sendJson(buildEmotionMessage('neutral'));
        return;
      }
      runGameInteraction(device, options, (context) => celebrate(followUp, context));
    },
  });
}
