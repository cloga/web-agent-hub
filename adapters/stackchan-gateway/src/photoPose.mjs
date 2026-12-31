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
const POST_TTS_VISUAL_SETTLE_MS = 200;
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
  return Boolean(getActivePose(device)?.started);
}

export function hasPendingPhotoPose(device) {
  const pose = getActivePose(device);
  return Boolean(pose && !pose.started);
}

export function getPoseFollowUp(device) {
  const pose = getActivePose(device);
  return pose?.started && device.conn?.readyState === 'open' ? pose.followUp : null;
}

// Interactive prompts and their timers belong to the same generation as the display.
export function cancelPhotoPose(device, { includePending = true, clearEmotion = false, onlyEmotion = null } = {}) {
  const pose = getActivePose(device);
  if (!pose || (!includePending && !pose.started) || (onlyEmotion && pose.emotion !== onlyEmotion)) return false;
  pose.cancel({ clearEmotion });
  return true;
}

export function prepareQueuedPhotoPosePlayback(device, signal) {
  const pose = getActivePose(device);
  if (!pose || pose.signal !== signal) { cancelPhotoPose(device, { includePending: false }); return; }
  pose.start();
  return pose.onPlaybackStart;
}

export function notePhotoPosePlaybackStop(device, signal) {
  const pose = getActivePose(device);
  if (pose && pose.signal === signal) pose.onPlaybackStop();
}

export function consumePhotoPoseListenRearm(device, mode) {
  const pose = getActivePose(device);
  if (!pose?.rearmMode || pose.rearmMode !== mode) return false;
  pose.rearmMode = null;
  pose.present();
  return true;
}

export function resolvePhotoEmotion(device, pose) {
  const supported = device.supportedEmotions ?? device.mcpCapabilities?.emotions;
  if (!(supported instanceof Set) && !Array.isArray(supported)) return pose.requiresCapability ? pose.fallbackEmotion : pose.emotion;
  const has = (emotion) => supported instanceof Set ? supported.has(emotion) : supported.includes(emotion);
  if (has(pose.emotion)) return pose.emotion;
  return pose.nativeFallback || has(pose.fallbackEmotion) ? pose.fallbackEmotion : 'happy';
}

export async function executePhotoPoseCommand({
  device, signal, speakToDevice, buildEmotionMessage = defaultEmotionMessage, hardwareCtrl, stage,
  holdMs = 5000, rng = Math.random, logger = console,
}) {
  if (signal?.aborted || device?.conn?.readyState !== 'open') return true;
  const pose = pickNextPhotoPose(device.id, rng);
  return executeEmotionPerformance({
    device, signal, speakToDevice, buildEmotionMessage, hardwareCtrl, stage, holdMs, logger,
    pose, spokenLine: pose.spokenLines[Math.floor(rng() * pose.spokenLines.length)],
  });
}

function beginPerformance({
  device, signal, buildEmotionMessage = defaultEmotionMessage, hardwareCtrl, stage,
  holdMs = 5600, pose, spokenLine, onStart, onCancel, onRestore, followUp = null,
}) {
  const connected = () => device?.conn?.readyState === 'open';
  if (signal?.aborted || !connected()) return null;
  activePoseByDevice.get(device.id)?.cancel();

  const emotion = resolvePhotoEmotion(device, pose);
  const playback = new AbortController();
  const state = { device, emotion: pose.emotion, signal: playback.signal, started: false, rearmMode: null, followUp,
    start, cancel, onPlaybackStart: (epoch) => { playbackEpoch = epoch; }, onPlaybackStop, present };
  let settleTimer, restoreTimer;
  let playbackEpoch = null;
  let playbackStopped = false;
  let screenBubble = false;
  const onAbort = () => cancel({ clearEmotion: pose.clearOnAbort });
  const ownsAudioEpoch = () => playbackEpoch === null || device.audioEpoch === playbackEpoch;
  function start() {
    if (state.started) return;
    state.started = true;
    stage?.updateSubtitle?.({ author: 'StackChan', text: `${pose.bubble} · ${spokenLine}`, emotion });
    onStart?.();
  }
  function cancel({ clearEmotion = false } = {}) {
    if (activePoseByDevice.get(device.id) !== state) return;
    activePoseByDevice.delete(device.id);
    clearTimeout(settleTimer);
    clearTimeout(restoreTimer);
    signal?.removeEventListener('abort', onAbort);
    playback.abort();
    onCancel?.({ clearEmotion });
    if (!connected() || !ownsAudioEpoch()) return;
    // Only the cancelled cue may close its audio channel, never a newer reply/music epoch.
    if (!playbackStopped && playbackEpoch !== null && device.audioEpoch === playbackEpoch && !device.sleepTransition) {
      device.audioEpoch += 1;
      device.conn.sendJson({ ...buildTtsState('stop'), ...(device.voiceBargeIn ? { interrupt: true } : {}) });
      device.onReplyPlayback?.(false);
    }
    if (screenBubble) device.conn.sendJson(buildTtsState('sentence_start', ' '));
    if (clearEmotion && state.started) device.conn.sendJson(buildEmotionMessage('neutral'));
  }
  function onPlaybackStop() {
    if (getActivePose(device) !== state) return;
    if (playbackStopped) return;
    playbackStopped = true;
    if (isContinuousListen(device.mode) || followUp) state.rearmMode = device.mode;
    // Manual and some realtime transitions send no listen:start after resetting the display.
    settleTimer = setTimeout(present, POST_TTS_VISUAL_SETTLE_MS);
    settleTimer.unref?.();
  }
  function present() {
    clearTimeout(settleTimer);
    if (getActivePose(device) !== state) return;
    if (!connected() || !ownsAudioEpoch()) { cancel(); return; }
    start();
    device.conn.sendJson(buildEmotionMessage(emotion));
    if (emotion !== pose.emotion && hardwareCtrl?.showScreenBubble?.(device, pose.fallbackBubble ?? `${pose.label} · ${spokenLine}`)) {
      screenBubble = true;
    }
    // A late firmware acknowledgment may repaint, but must not extend the hold.
    restoreTimer ??= setTimeout(() => {
      if (getActivePose(device) !== state) return;
      const restore = connected() && ownsAudioEpoch();
      cancel();
      if (restore) {
        if (onRestore) onRestore();
        else device.conn.sendJson(buildEmotionMessage(device.listening ? 'curious' : 'neutral'));
      }
    }, holdMs);
    restoreTimer.unref?.();
  }
  activePoseByDevice.set(device.id, state);
  signal?.addEventListener('abort', onAbort, { once: true });
  return { state, emotion, finish: () => { if (!playbackStopped) present(); } };
}

// A streaming reply already owns the audio channel. Join the same post-stop
// rearm/settle lifecycle without queueing another utterance.
export function holdStreamedEmotion(options, audioEpoch) {
  if (options.device?.audioEpoch !== audioEpoch) return;
  const performance = beginPerformance(options);
  if (!performance) return;
  const { state } = performance;
  state.start();
  state.onPlaybackStart(audioEpoch);
  state.onPlaybackStop();
}

export async function executeEmotionPerformance(options) {
  const performance = beginPerformance(options);
  if (!performance) return true;
  const { device, speakToDevice, spokenLine, shouldStart, logger = console } = options;
  const { state, emotion } = performance;
  try {
    const result = await speakToDevice(device, spokenLine, { emotion, signal: state.signal, preserveEmotion: true, shouldStart });
    if (result?.skipped) { state.cancel(); return true; }
  } catch (err) {
    if (!state.signal.aborted) logger.warn?.(`[stackchan-gateway] emotion cue failed (${device.id}): ${err?.message || err}`);
  }
  performance.finish();
  return true;
}
