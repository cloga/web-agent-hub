export const STACKCHAN_SCREEN = Object.freeze({ min: 3, max: 30, defaultSec: 10 });
const original = '网页回复中保留原图 Markdown 或原图链接，供用户查看。';
const reasons = {
  GATEWAY_COMMAND_UNSUPPORTED: '网关不支持，请升级网关。',
  FIRMWARE_SCREEN_IMAGE_UNSUPPORTED: '固件不支持，请先完成固件 OTA 升级。',
  IMAGE_ATTACHMENT_DENIED: '附件不属于当前会话或已失效。',
  IMAGE_LAN_REQUIRED: '请将机器人直连局域网网关。',
  IMAGE_TOO_LARGE: '图片超过 8 MiB。',
  IMAGE_TRANSCODE_FAILED: '图片转码失败，请检查图片和网关 ffmpeg。',
  IMAGE_INVALID_DATA: '图片损坏或格式不受支持。',
  IMAGE_BLOCKED_ADDRESS: '图片地址不是可访问的公网地址。',
  IMAGE_FETCH_FAILED: '无法下载原图。',
};

export function buildScreenImageTool(dispatch) {
  return {
    name: 'device_show_image',
    description: `用户说“把图展示在你屏幕上”时，将公网 HTTP(S) 图片或本会话 /api/attachments/member/id 临时显示在 StackChan 屏幕上（3–30 秒，默认 10 秒）；clear=true 提前恢复表情。${original}失败时如实说明原因，不得声称已上屏。`,
    parameters: { type: 'object', additionalProperties: false, properties: {
      url: { type: 'string', maxLength: 2048, description: 'Original JPEG, PNG, WebP or GIF URL. Omit only when clearing.' },
      deviceId: { type: 'string' },
      durationSec: { type: 'integer', minimum: STACKCHAN_SCREEN.min, maximum: STACKCHAN_SCREEN.max, default: STACKCHAN_SCREEN.defaultSec },
      clear: { type: 'boolean', default: false },
    } },
    async execute({ url, clear = false, durationSec = STACKCHAN_SCREEN.defaultSec, deviceId = '', ...extra } = {}) {
      if (Object.keys(extra).length || typeof deviceId !== 'string' || deviceId !== deviceId.trim() || typeof clear !== 'boolean'
        || !Number.isInteger(durationSec) || durationSec < STACKCHAN_SCREEN.min || durationSec > STACKCHAN_SCREEN.max
        || (clear ? url !== undefined : typeof url !== 'string' || !url || url.length > 2048)) {
        return { ok: false, code: 'IMAGE_INVALID_PARAMS', error: '请提供图片 URL 和 3–30 秒的显示时长，或仅指定 clear=true。' };
      }
      const receipt = await dispatch(deviceId, clear ? { clear } : { url, durationSec });
      if (receipt.ok !== true || !receipt.commandId || (clear ? receipt.cleared : receipt.displayed) !== true
        || (!clear && receipt.durationSec !== durationSec)) {
        const error = reasons[receipt.code] || receipt.error || '未收到设备执行确认。';
        return { ok: false, code: receipt.code || 'IMAGE_UNCONFIRMED', error, deviceId: receipt.deviceId,
          hint: `${error}请如实说明，不能声称已上屏。${clear ? '' : original}` };
      }
      return { ...receipt, hint: clear ? '已清除预览并恢复表情。' : `设备已确认上屏。${original}` };
    },
  };
}
