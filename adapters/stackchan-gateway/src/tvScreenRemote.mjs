import {
  discoverTvEntities, findMiotTvControls, isUsableEntity, normalizeTvEntityOverrides,
  sendAcknowledgedAdbCommand, TV_MEDIA_ENTITY_OPTIONS,
} from './tvPlaybackShared.mjs';
import { isSuspectedBlankFrame } from './tvScreenImage.mjs';

// WAKEUP and SLEEP are one-way; POWER would toggle the TV into the wrong state.
const ADB_KEYS = new Map(Object.entries({
  home: 3, back: 4, menu: 82, settings: 176, up: 19, down: 20, left: 21, right: 22, ok: 23,
  volume_up: 24, volume_down: 25, mute: 164, play: 126, pause: 127, play_pause: 85, next: 87, prev: 88,
  power_on: 224, power_off: 223,
}));
const MIOT_BUTTONS = new Map(Object.entries({
  home: 'press_home_a_7_2', back: 'press_back_a_7_5', menu: 'press_menu_a_7_3', settings: 'press_settings_a_7_4',
  up: 'press_up_a_7_8', down: 'press_down_a_7_9', left: 'press_left_a_7_6', right: 'press_right_a_7_7', ok: 'press_ok_a_7_10',
  volume_up: 'press_volume_up_a_7_12', volume_down: 'press_volume_down_a_7_11',
  play: 'play_a_3_1', pause: 'pause_a_3_2', power_off: 'turn_off_a_7_1',
  speaker_mode_on: 'turn_mode_on_a_8_1', speaker_mode_off: 'turn_mode_off_a_8_2',
}));
const SPEAKER_SWITCH = 'is_on_p_8_1';
const MIOT_CONTROLS = [...Array.from(MIOT_BUTTONS, ([key, suffix]) => [key, 'button', suffix]),
  ['speakerSwitch', 'switch', SPEAKER_SWITCH]];
const REPEATABLE = new Set(['up', 'down', 'left', 'right', 'volume_up', 'volume_down']);
const SESSION_ID_RE = /^[a-zA-Z0-9_.:-]{1,120}$/;
const ADB_HINT = '请在电视开启 ADB 调试，并在 Home Assistant 添加「Android Debug Bridge」。';
const CAMERA_HINT = '可调用 device_take_photo，用获授权且对准电视的绑定摄像头（如 camera-dell-7400）拍屏；不要猜测看不到的内容。';

const failure = (code, error, fields = {}) => ({ ok: false, code, error, ...fields });
const deepStandby = () => failure('TV_OFFLINE_DEEP_STANDBY',
  '客厅电视当前处于深待机断网状态，无法通过局域网或米家云端直接唤醒。',
  { hint: '请先用遥控器或米家 App 蓝牙开机；日常关屏建议说「电视进入音箱模式」以保持联网，后续即可直接语音唤醒。' });

export function createTvScreenRemote({ homeAssistant, hubClient, logger = console }) {
  async function findAdb(adbEntityId) {
    const overrides = normalizeTvEntityOverrides({ adbEntityId });
    if (overrides.error) return failure('INVALID_TV_ENTITY', overrides.error);
    const listed = await homeAssistant.listDevices(TV_MEDIA_ENTITY_OPTIONS);
    if (!listed?.ok) {
      return homeAssistant.isEnabled?.() === false
        ? failure('NO_ADB_TARGET', 'Home Assistant 尚未配置电视 ADB 连接。', { hint: ADB_HINT })
        : failure('HA_DISCOVERY_FAILED', '无法读取 Home Assistant 的电视实体。', { hint: ADB_HINT });
    }
    const adbDevices = listed.devices.filter((entity) => entity.isAdb === true);
    const candidates = adbDevices.filter((entity) => isUsableEntity(entity) && !entity.protected);
    const requested = overrides.adbEntityId;
    const protectedTarget = adbDevices.find((entity) => entity.entityId === requested && entity.protected);
    if (protectedTarget || (!requested && candidates.length === 0 && adbDevices.some((entity) => entity.protected && isUsableEntity(entity)))) {
      return failure('PROTECTED_ENTITY', '电视命中 Home Assistant 禁控规则。');
    }
    if (!requested && candidates.length > 1) {
      return failure('AMBIGUOUS_TV_TARGET', '发现多台在线 ADB 电视，请提供目标 adbEntityId。');
    }
    const { adbTarget } = discoverTvEntities(candidates, overrides, { strictOverrides: true });
    return adbTarget ? { ok: true, entityId: adbTarget }
      : failure('NO_ADB_TARGET', '未发现在线且匹配的 Home Assistant Android Debug Bridge 电视。', { hint: ADB_HINT });
  }

  async function captureScreen({ sessionId = '', adbEntityId = '' } = {}) {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId) || sessionId !== sessionId.trim() || sessionId === '.' || sessionId === '..') {
      return failure('TV_CAPTURE_SESSION_REQUIRED', '电视画面必须返回当前获授权的 Hub 会话。');
    }
    const unavailable = (result, entityId) => ({
      ...result, sessionId, frameCount: 0,
      ...(entityId ? { entityId, route: 'ha_androidtv' } : {}),
      fallbackCameraHint: CAMERA_HINT, cameraFallbackHint: CAMERA_HINT,
    });
    const adb = await findAdb(adbEntityId);
    if (!adb.ok) return unavailable(adb);
    const { entityId } = adb;
    const result = await homeAssistant.getEntityState(entityId);
    const entity = result?.entity;
    if (!result?.ok || entity?.entity_id !== entityId || !isUsableEntity(entity)) {
      return unavailable(failure('SCREEN_STATE_UNAVAILABLE', '无法读取在线电视的 Home Assistant 状态。'), entityId);
    }
    const picture = entity.attributes?.entity_picture;
    if (!picture) {
      return unavailable(failure('NO_SCREEN_PICTURE', 'Home Assistant 未提供电视画面。请检查 ADB 集成的屏幕截图间隔。'), entityId);
    }
    const frame = await homeAssistant.fetchTvEntityPicture(entityId, picture);
    if (!frame.ok) return unavailable(frame, entityId);
    if (await isSuspectedBlankFrame(frame)) {
      return unavailable(failure('SUSPECTED_DRM_BLANK', '电视画面疑似黑屏或空帧，可能受 DRM 保护。', {
        suspectedDrmBlank: true,
      }), entityId);
    }
    try {
      const attachment = await hubClient.uploadAttachment(sessionId, {
        buffer: frame.buffer, filename: `tv-screen.${frame.ext}`, mime: frame.mime, sessionScoped: true,
      });
      if (!attachment?.attachmentId || !attachment.url) throw new Error('missing attachment receipt');
      return { ok: true, route: 'ha_androidtv', sessionId, entityId, attachments: [attachment], frameCount: 1 };
    } catch {
      logger.warn?.('[tv_capture_screen] Hub did not confirm the session-scoped upload');
      return unavailable(failure('SCREEN_UPLOAD_FAILED', 'Hub 未确认电视画面的会话私有上传。'), entityId);
    }
  }

  async function remoteControl({ action, repeat = 1, adbEntityId = '', ...unused } = {}) {
    const speaker = action === 'speaker_mode_on' || action === 'speaker_mode_off';
    if ((!ADB_KEYS.has(action) && !speaker) || Object.keys(unused).length) {
      return failure('INVALID_TV_ACTION', '仅支持白名单内的电视按键，不接受自定义命令或额外参数。');
    }
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > 5 || (repeat !== 1 && !REPEATABLE.has(action))) {
      return failure('INVALID_TV_REPEAT', 'repeat 必须为 1–5 的整数；仅方向和音量键可重复。');
    }
    if (speaker && adbEntityId !== '') {
      return failure('INVALID_TV_ENTITY', '音箱模式仅支持 Xiaomi Home，请不要指定 adbEntityId。');
    }
    if (!speaker) {
      const adb = await findAdb(adbEntityId);
      if (adb.ok) {
        const keys = Array(repeat).fill(ADB_KEYS.get(action)).join(' ');
        const result = await sendAcknowledgedAdbCommand(homeAssistant, adb.entityId, `input keyevent ${keys}`);
        const fields = { route: 'ha_androidtv', entityId: adb.entityId, action, repeat };
        return result.ok ? { ok: true, ...fields, ...(action === 'power_on' ? { wakeupMethod: 'adb_wakeup' } : {}) }
          : failure('ADB_KEY_UNCONFIRMED', '电视未确认执行按键；请检查电视状态后再操作。', fields);
      }
      if (adb.code !== 'NO_ADB_TARGET' || adbEntityId !== '') return adb;
    }
    if (action !== 'power_on' && !MIOT_BUTTONS.has(action)) {
      return failure('TV_ACTION_REQUIRES_ADB', 'Xiaomi Home 不支持此电视按键。', { hint: ADB_HINT });
    }
    const listed = await homeAssistant.listDevices({ query: 'mitv', includeSensors: false, limit: 100 });
    if (!listed?.ok) return failure('HA_DISCOVERY_FAILED', '无法读取 Xiaomi Home 的电视实体。');
    const matches = findMiotTvControls(listed.devices,
      action === 'power_on' ? [...MIOT_CONTROLS, ['mediaPlayer', 'media_player', '']] : MIOT_CONTROLS,
      { includeUnavailable: action === 'power_on' });
    if (matches.ambiguous) return failure('AMBIGUOUS_TV_TARGET', '发现多台 Xiaomi Home 电视，无法安全选择。');
    if (action === 'power_on') return wakeMiotTv(matches.controls);
    const button = matches.controls[action];
    const target = button || (speaker ? matches.controls.speakerSwitch : null);
    if (target?.protected) return failure('PROTECTED_ENTITY', '电视按键命中 Home Assistant 禁控规则。');
    if (!target || (!button && !isUsableEntity(target))) {
      return failure('NO_MIOT_BUTTON', '未发现可用的 Xiaomi Home 电视按键。请启用电视的对应实体。', { hint: ADB_HINT });
    }
    const fields = { route: 'xiaomi_home', entityId: target.entityId, action, repeat };
    const service = button ? 'press' : action === 'speaker_mode_on' ? 'turn_on' : 'turn_off';
    for (let i = 0; i < repeat; i++) {
      const result = await homeAssistant.callService(button ? 'button' : 'switch', service, { entity_id: target.entityId });
      if (!result?.ok) {
        return failure('MIOT_KEY_UNCONFIRMED', `Xiaomi Home 仅确认前 ${i} 次按键；请检查电视状态后再操作。`, fields);
      }
    }
    return { ok: true, ...fields };
  }

  async function wakeMiotTv(controls) {
    const { mediaPlayer, speakerSwitch, speaker_mode_off: exitButton } = controls;
    if ([mediaPlayer, speakerSwitch, exitButton].some((entity) => entity?.protected)) {
      return failure('PROTECTED_ENTITY', '电视命中 Home Assistant 禁控规则。');
    }
    if (speakerSwitch?.state === 'on') {
      // Stateless buttons may be unknown or timestamps; only unavailable is offline.
      const button = exitButton && exitButton.state !== 'unavailable' ? exitButton : null;
      const target = button || speakerSwitch;
      const fields = { route: 'xiaomi_home', entityId: target.entityId, action: 'power_on', repeat: 1 };
      const result = await homeAssistant.callService(button ? 'button' : 'switch', button ? 'press' : 'turn_off',
        { entity_id: target.entityId });
      return result?.ok ? { ok: true, ...fields, wakeupMethod: 'exit_speaker_mode' }
        : failure('MIOT_KEY_UNCONFIRMED', 'Xiaomi Home 未确认退出音箱模式；请检查电视状态后再操作。', fields);
    }
    if (speakerSwitch?.state === 'off' && ['on', 'idle', 'playing', 'paused'].includes(mediaPlayer?.state)) {
      return { ok: true, route: 'xiaomi_home', entityId: mediaPlayer.entityId,
        action: 'power_on', repeat: 1, wakeupMethod: 'already_on' };
    }
    return deepStandby();
  }

  return { captureScreen, remoteControl };
}
