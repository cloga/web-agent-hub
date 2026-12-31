import { executeEmotionPerformance, holdStreamedEmotion, resolvePhotoEmotion } from './photoPose.mjs';

const MARKER = /\[STUMPED\]/giu;
const FAULT = /未配置|未绑定|未登录|超时|无权限|没有权限|权限不足|暂时无法|获取失败|需要审批|等待审批|拒绝访问|不可用|无法连接|(?:网络|连接|系统|服务|接口|工具|请求|调用|认证|授权|执行).{0,8}(?:失败|异常|错误|断开|故障)|稍后重试|timeout|unauthorized|forbidden/iu;
const ADMISSION = /(?:^|[，,。！!、：:；;…\s])(?:哎呀|呜哇|哇|唉)?(?:这(?:一)?(?:道)?题|这个问题|这下|这回|这次)?(?:你|可)?(?:真(?:的)?|可真|还真|彻底)?(?:难住我了|考倒我了|(?:我)?被你(?:难住|考倒)了|我(?:真(?:的)?|实在)?答不上来|(?:我)?实在猜不出来|我投降啦)[啦呢呀啊哦哇了]*($|[，,。！!、：:；;…\s])/u;
export const STUMPED_LINE = '呜哇，这题真的难住我了！';
const BUBBLE = '😵‍💫👓 难住我了…';
const POSE = {
  emotion: 'stumped_dizzy', bubble: BUBBLE, fallbackBubble: BUBBLE, fallbackEmotion: 'doubtful',
  requiresCapability: true, nativeFallback: true, clearOnAbort: true,
};
const HOLD_MS = 5000;
const RIDDLE_MS = 180_000;
const riddles = new Map();

export function stripStumpedMarkers(text) {
  return String(text ?? '').replace(MARKER, '');
}

export function analyzeStumpedReply(raw) {
  const original = String(raw ?? '');
  const stripped = stripStumpedMarkers(original);
  const text = stripped.trim();
  return { text, stumped: !FAULT.test(text) && (stripped !== original || ADMISSION.test(text)) };
}

export function parseStumpedVoiceCommand(cleaned) {
  if (typeof cleaned !== 'string' || cleaned.length > 16) return { matched: false };
  const text = cleaned.replace(/\s+/gu, '').replace(/[呀啊吧啦哦。！？!?.，,]+$/u, '');
  const match = (action) => ({ matched: true, command: 'stumped', type: 'stumped', action });
  if (/^(?:(?:我?考你一?个|出一?个|玩)脑筋急转弯|考考你)$/u.test(text)) return match('start');
  if (/^(?:退出脑筋急转弯|不考了)$/u.test(text)) return match('stop');
  if (/^(?:做个被难住的表情|被难住了|难住你了|考倒你了)$/u.test(text)) return match('demo');
  return { matched: false };
}

export function clearRiddleMode(device) {
  const current = riddles.get(device?.id);
  if (!current || current.device !== device) return;
  clearTimeout(current.timer);
  riddles.delete(device.id);
}

export function getRiddlePromptHint(deviceId) {
  const mode = riddles.get(deviceId);
  if (!mode || mode.device.conn?.readyState !== 'open' || Date.now() >= mode.expiresAt) return '';
  return '脑筋急转弯模式：孩子出谜语或自编考题时，能答就简短作答，猜不出才在开头写 [STUMPED] 并俏皮地说“难住我了”，请孩子揭晓。普通问答和系统故障不要加标记。';
}

export async function executeStumpedCommand(cmd, options) {
  const { device, signal, speakToDevice, stage } = options;
  if (signal?.aborted || device?.conn?.readyState !== 'open') return true;
  if (cmd.action === 'demo') {
    return executeEmotionPerformance({ ...options, pose: POSE, spokenLine: STUMPED_LINE, holdMs: HOLD_MS });
  }
  clearRiddleMode(device);
  if (cmd.action === 'start') {
    const mode = { device, expiresAt: Date.now() + RIDDLE_MS };
    mode.timer = setTimeout(() => {
      if (riddles.get(device.id) === mode) clearRiddleMode(device);
    }, RIDDLE_MS);
    mode.timer.unref?.();
    riddles.set(device.id, mode);
  }
  const text = cmd.action === 'start' ? '来吧，小考官，请出题！' : '好，收卷啦！';
  stage?.updateSubtitle?.({ author: 'StackChan', text, emotion: 'happy' });
  await speakToDevice(device, text, { emotion: 'happy', signal });
  return true;
}

export function stumpedEmotion(device) {
  return resolvePhotoEmotion(device, POSE);
}

export function holdStumpedReply(device, signal, hardwareCtrl, audioEpoch) {
  holdStreamedEmotion({ device, signal, hardwareCtrl, pose: POSE, holdMs: HOLD_MS }, audioEpoch);
}

export async function speakStumpedReply(device, text, { signal, hardwareCtrl, speakToDevice, logger, ...voice }) {
  let metrics;
  await executeEmotionPerformance({
    device, signal, hardwareCtrl, logger, pose: POSE, holdMs: HOLD_MS, spokenLine: text,
    speakToDevice: async (target, line, options) => {
      metrics = await speakToDevice(target, line, { ...voice, ...options });
      return metrics;
    },
  });
  return metrics;
}
