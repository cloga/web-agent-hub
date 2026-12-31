import { buildEmotionMessage as defaultEmotionMessage, buildTtsState } from './protocol.mjs';
import { isContinuousListen } from './playbackBargeIn.mjs';

export const PHOTO_POSE_CATALOG = Object.freeze([
  ['sunglasses', '酷酷墨镜', ['茄子！', '看镜头！'], 'happy'],
  ['heart', '爱心眼', ['茄子！', '一起笑一笑！'], 'happy'],
  ['wink', '俏皮眨眼', ['茄子！', '看镜头！'], 'happy'],
  ['peace', '比个耶', ['耶！', '茄子！'], 'happy'],
  ['puffy', '鼓脸可爱', ['茄子！', '准备好啦！'], 'curious'],
  ['star', '闪闪星星眼', ['茄子！', '一起笑一笑！'], 'happy'],
].map(([id, label, spokenLines, fallbackEmotion]) => Object.freeze({
  id, emotion: `photo_${id}`, label, spokenLines: Object.freeze(spokenLines), bubble: `📸 ${label}`, fallbackEmotion,
})));

const PHOTO_COMMAND = /^(?:(?:我们|咱们)?一起拍(?:一?[个张])?照|来?拍(?:一?[个张])?照|摆(?:个)?(?:姿势|pose)|(?:(?:摆|换)个)?拍照表情|笑一个|看镜头|茄子)[呀啊吧哦啦呢嘛]{0,2}[。！？!?.]*$/iu;
const CAMERA_INTENT = /看看|是什么|检查|作业|发给|识别|摄像头|副屏|观察|保存|相册/u;
const lastPoseByDevice = new Map();
const activePoseByDevice = new Map();

export function parsePhotoPoseVoiceCommand(cleaned) {
  if (typeof cleaned !== 'string' || cleaned.length > 16 || CAMERA_INTENT.test(cleaned)
      || !PHOTO_COMMAND.test(cleaned.replace(/\s+/gu, ''))) return { matched: false };
  return { matched: true, command: 'photo_pose', type: 'photo_pose' };
}

export function pickNextPhotoPose(deviceId, rng = Math.random) {
  const choices = PHOTO_POSE_CATALOG.filter(({ id }) => id !== lastPoseByDevice.get(deviceId));
  const pose = choices[Math.floor(rng() * choices.length)];
  lastPoseByDevice.set(deviceId, pose.id);
  return pose;
}

function getActivePose(device) {
  const pose = activePoseByDevice.get(device?.id);
  return pose?.device === device ? pose : null;
}

export function hasActivePhotoPose(device) {
  return Boolean(getActivePose(device));
}

export function cancelPhotoPose(device) {
  const pose = getActivePose(device);
  pose?.cancel();
  return Boolean(pose);
}

export function notePhotoPosePlaybackStop(device, signal) {
  const pose = getActivePose(device);
  if (pose && pose.signal === signal && isContinuousListen(device.mode)) pose.rearmMode = device.mode;
}

export function consumePhotoPoseListenRearm(device, mode) {
  const pose = getActivePose(device);
  if (!pose?.rearmMode || pose.rearmMode !== mode) return false;
  pose.rearmMode = null;
  return true;
}

function resolvePhotoEmotion(device, pose) {
  const supported = device.supportedEmotions ?? device.mcpCapabilities?.emotions;
  if (!(supported instanceof Set) && !Array.isArray(supported)) return pose.emotion;
  const has = (emotion) => supported instanceof Set ? supported.has(emotion) : supported.includes(emotion);
  if (has(pose.emotion)) return pose.emotion;
  return has(pose.fallbackEmotion) ? pose.fallbackEmotion : 'happy';
}

export async function executePhotoPoseCommand({
  device, signal, speakToDevice, buildEmotionMessage = defaultEmotionMessage, hardwareCtrl, stage,
  setIdle, holdMs = 5000, rng = Math.random, logger = console,
}) {
  const connected = () => device?.conn?.readyState === 'open';
  if (signal?.aborted || !connected()) return true;
  activePoseByDevice.get(device.id)?.cancel();

  const pose = pickNextPhotoPose(device.id, rng);
  const emotion = resolvePhotoEmotion(device, pose);
  const spokenLine = pose.spokenLines[Math.floor(rng() * pose.spokenLines.length)];
  const playback = new AbortController();
  const state = { device, signal: playback.signal, rearmMode: null, cancel };
  let timer;
  let screenBubble = false;
  function cancel() {
    if (activePoseByDevice.get(device.id) !== state) return;
    activePoseByDevice.delete(device.id);
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    playback.abort();
    if (screenBubble && connected()) device.conn.sendJson(buildTtsState('sentence_start', ' '));
  }
  activePoseByDevice.set(device.id, state);
  signal?.addEventListener('abort', cancel, { once: true });

  stage?.updateSubtitle?.({ author: 'StackChan', text: `${pose.bubble} · ${spokenLine}`, emotion });
  try {
    await speakToDevice(device, spokenLine, { emotion, signal: playback.signal, preserveEmotion: true });
  } catch (err) {
    if (!playback.signal.aborted) logger.warn?.(`[stackchan-gateway] photo pose cue failed (${device.id}): ${err?.message || err}`);
  }
  if (getActivePose(device) !== state) return true;
  if (!connected()) {
    cancel();
    return true;
  }

  // Firmware may set a default face while processing tts:stop.
  device.conn.sendJson(buildEmotionMessage(emotion));
  if (emotion !== pose.emotion) {
    screenBubble = Boolean(hardwareCtrl?.showScreenBubble?.(device, `${pose.label} · ${spokenLine}`));
  }
  timer = setTimeout(() => {
    if (getActivePose(device) !== state) return;
    cancel();
    if (!connected()) return;
    if (setIdle) setIdle();
    else device.conn.sendJson(buildEmotionMessage('neutral'));
  }, holdMs);
  timer.unref?.();
  return true;
}
