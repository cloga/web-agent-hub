import { PHYSICAL_PHRASES } from './physicalInteraction.mjs';

// Fixed literals only. Do not add templates, user-defined cues, tool results or chat text.
export const SLOW_PROGRESS_CUE_PHRASE = '还在帮你查，稍等一下。';
export const THINKING_CUE_PHRASES = Object.freeze({
  normal: Object.freeze(['嗯，我想想。', '让我想一想。']),
  tool: Object.freeze(['好，我查一下。', '稍等，我想想。']),
});
export const TOOL_CUE_PHRASES = Object.freeze({
  web: '好，我帮你上网查一下。',
  photo: '好，我拍张照看看。',
  device: '我查一下设备状态。',
  generic: '稍等，我查一下。',
});
export const OFFLINE_ALERT_PHRASES = Object.freeze({
  offline: '网络断开了，我连不上云端，请检查一下网络。',
  recovered: '网络恢复了，我重新连上了。',
});

export const STATIC_PHRASES = Object.freeze([
  ...Object.values(OFFLINE_ALERT_PHRASES),
  ...PHYSICAL_PHRASES,
  ...Object.values(THINKING_CUE_PHRASES).flat(),
  ...Object.values(TOOL_CUE_PHRASES), SLOW_PROGRESS_CUE_PHRASE,
  '好的，我先进入待机，有事叫你好小智就行。', '好，我先旁听不插嘴，叫我再聊。', '好嘞，我回来了，你说吧。',
  '小车已停车。', '小车暂时无法连接。', '已发送车灯指令。', '小车电量不足，已拒绝行驶。',
]);
