import { executeDeviceRebootVoice, isActionableRebootVoiceCommand } from './deviceReboot.mjs';

export const POWER_OFF_CONFIRM_TTL_MS = 20_000;

const SHORT_CMD_MAX_CHARS = 16;
const REMINDER_CREATE_MAX_CHARS = 36;
const MAX_DURATION_SECONDS = 86_400;
const DEFAULT_TIMEZONE = 'Asia/Shanghai';

export const SMART_SPEAKER_CATALOG_ENTRIES = Object.freeze([
  Object.freeze({ id: 'power', title: '休眠 / 息屏 / 设备重启（二次确认） / 关机', examples: Object.freeze(['你休息', '退下', '休眠', '晚安', '息屏', '重启机器人 → 确认重启', '彻底关机']) }),
  Object.freeze({ id: 'reminder', title: '倒计时与提醒', examples: Object.freeze(['5分钟后提醒我关火', '定个10分钟倒计时', '有哪些提醒', '取消提醒']) }),
  Object.freeze({ id: 'screen', title: '屏幕亮度与主题', examples: Object.freeze(['亮一点', '暗一点', '亮度调到30', '深色模式', '浅色模式']) }),
  Object.freeze({ id: 'local_time', title: '报时与日期', examples: Object.freeze(['现在几点了', '今天几号星期几']) }),
  Object.freeze({ id: 'device_battery', title: '查询电量', examples: Object.freeze(['还剩多少电', '在充电吗']) }),
  Object.freeze({ id: 'repeat_last', title: '复述上一句', examples: Object.freeze(['再说一遍', '刚才没听清']) }),
]);

const ZH_DIGITS = Object.freeze({ 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 });

const WAKE_ZH_SEP_RE = /^(?:你好小智|嗨小智|嘿小智|小智小智|小智)[，,、：:\s]+(.+)$/u;
const WAKE_EN_SEP_RE = /^(?:hello\s+stackchan|hey\s+stackchan|stackchan)[，,、：:\s]+(.+)$/iu;
const WAKE_ZH_DIRECT_RE = /^(?:你好小智|嗨小智|嘿小智|小智小智|小智)((?:[\u4e00-\u9fff]|\d+[\u4e00-\u9fff]).+)$/u;
const POLITE_FILLER_RE = /^(?:你(?:给我|帮我)|你(?![好们的])|请(?:你)?|帮我|给我)[，,、：:\s]*(.+)$/u;

export function stripWakeWordPrefix(raw) {
  if (typeof raw !== 'string') return '';
  const base = raw.trim().replace(/[。！？!?.，,；;\s]+$/u, '');
  if (!base) return '';
  const sepMatch = base.match(WAKE_ZH_SEP_RE) || base.match(WAKE_EN_SEP_RE);
  const directMatch = !sepMatch ? base.match(WAKE_ZH_DIRECT_RE) : null;
  let rest = sepMatch ? sepMatch[1].trim() : (directMatch && directMatch[1].trim().length >= 2 ? directMatch[1].trim() : '');
  if (!rest) return base;
  const filler = rest.match(POLITE_FILLER_RE);
  if (filler && filler[1].trim()) rest = filler[1].trim();
  return rest;
}

export function parseChineseNumber(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
  const s = String(raw).trim().replace(/[%％分格]$/u, '');
  if (!s) return null;
  if (/^\d{1,3}$/.test(s)) { const n = Number(s); return n >= 0 && n <= 100 ? n : null; }
  if (s === '一百' || s === '百' || s === '满' || s === '最大') return 100;
  if (s === '零' || s === '〇' || s === '最小') return 0;
  if (s === '一半' || s === '半') return 50;
  const m = s.match(/^([一二两三四五六七八九])?十([一二两三四五六七八九])?$/u);
  if (m) return (m[1] ? ZH_DIGITS[m[1]] : 1) * 10 + (m[2] ? ZH_DIGITS[m[2]] : 0);
  return Object.prototype.hasOwnProperty.call(ZH_DIGITS, s) ? ZH_DIGITS[s] : null;
}

function parseDurationQuantity(raw) {
  const s = String(raw || '').trim().replace(/^[零〇]+(?=[一二两三四五六七八九])/u, '');
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) { const n = Number(s); return Number.isFinite(n) ? n : null; }
  if (s === '零' || s === '〇') return 0;
  const m = s.match(/^(?:([一二两三四五六七八九])?百)?(?:[零〇]?([一二两三四五六七八九])?十)?(?:[零〇]?([一二两三四五六七八九]))?$/u);
  if (!m || !m[0]) return null;
  return (s.includes('百') ? (m[1] ? ZH_DIGITS[m[1]] : 1) * 100 : 0)
    + (s.includes('十') ? (m[2] ? ZH_DIGITS[m[2]] : 1) * 10 : 0)
    + (m[3] ? ZH_DIGITS[m[3]] : 0);
}

const DUR_NUM = '(?:[0-9]+(?:[.][0-9]+)?|[零〇一二两三四五六七八九十百]+)';
const DUR_SEGMENTS = [
  { unit: 'hour', re: /^半(?:个)?(?:小时|钟头)/u, calc: () => 1800 },
  { unit: 'minute', re: /^半(?:个)?分钟?/u, calc: () => 30 },
  { unit: 'hour', re: new RegExp(`^(${DUR_NUM})个半(?:小时|钟头)`, 'u'), calc: (m) => { const n = parseDurationQuantity(m[1]); return n === null ? null : (n + 0.5) * 3600; } },
  { unit: 'hour', re: new RegExp(`^(${DUR_NUM})(?:个)?(?:小时|钟头)(半)?`, 'u'), calc: (m) => { const n = parseDurationQuantity(m[1]); return n === null ? null : (n + (m[2] ? 0.5 : 0)) * 3600; } },
  { unit: 'quarter', re: /^([一二两三])刻钟/u, calc: (m) => ZH_DIGITS[m[1]] * 900 },
  { unit: 'minute', re: new RegExp(`^(${DUR_NUM})(?:个半分钟|分(?:钟)?半(?:钟)?)`, 'u'), calc: (m) => { const n = parseDurationQuantity(m[1]); return n === null ? null : (n + 0.5) * 60; } },
  { unit: 'minute', re: new RegExp(`^(${DUR_NUM})分钟?`, 'u'), calc: (m) => { const n = parseDurationQuantity(m[1]); return n === null ? null : n * 60; } },
  { unit: 'second', re: new RegExp(`^(${DUR_NUM})秒钟?`, 'u'), calc: (m) => parseDurationQuantity(m[1]) },
];

function consumeDurationPrefix(input) {
  let cursor = String(input || '').trim();
  if (!cursor) return null;
  let total = 0;
  let matchedAny = false;
  const seenUnits = new Set();

  while (cursor.length > 0) {
    if (matchedAny) {
      cursor = cursor.replace(/^(?:[\s又]+|[零〇]+(?=\S))/u, '');
    }
    let matchedSeg = null;
    for (const seg of DUR_SEGMENTS) {
      const m = cursor.match(seg.re);
      if (m) {
        if (seenUnits.has(seg.unit)) return null;
        const secs = seg.calc(m);
        if (secs === null) return null;
        matchedSeg = { unit: seg.unit, len: m[0].length, secs };
        break;
      }
    }
    if (!matchedSeg) break;
    seenUnits.add(matchedSeg.unit);
    total += matchedSeg.secs;
    matchedAny = true;
    cursor = cursor.slice(matchedSeg.len);
  }

  if (!matchedAny) return null;
  return { totalSeconds: Math.round(total), rest: cursor.trim() };
}

export function parseDurationSeconds(text) {
  if (typeof text !== 'string') return null;
  const res = consumeDurationPrefix(text);
  if (!res || res.rest.length > 0) return null;
  if (res.totalSeconds < 1 || res.totalSeconds > MAX_DURATION_SECONDS) return null;
  return res.totalSeconds;
}

function resolveTimeZone(raw) {
  const candidate = String(raw || process.env.STACKCHAN_TIMEZONE || DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE;
  try { new Intl.DateTimeFormat('zh-CN', { timeZone: candidate }); return candidate; } catch { return DEFAULT_TIMEZONE; }
}

export function formatLocalTimeReply(scope = 'time', { now = new Date(), timeZone = '' } = {}) {
  const date = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const fmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: resolveTimeZone(timeZone), year: 'numeric', month: 'numeric', day: 'numeric',
    weekday: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  const h = Number(parts.hour) % 24;
  const minStr = String(Number(parts.minute) || 0).padStart(2, '0');
  const period = h < 6 ? '凌晨' : (h < 12 ? '上午' : (h === 12 ? '中午' : (h < 18 ? '下午' : '晚上')));
  const timeText = `${period} ${h > 12 ? h - 12 : h} 点 ${minStr} 分`;
  const dateText = `${parts.year} 年 ${parts.month} 月 ${parts.day} 日，${parts.weekday}`;
  if (scope === 'date') return `今天是 ${dateText}。`;
  if (scope === 'both') return `今天是 ${dateText}，现在是${timeText}。`;
  return `现在是${timeText}。`;
}

function cleanReminderMessage(raw) {
  const s = String(raw || '')
    .trim()
    .replace(/^[，,、：:\s]+/u, '')
    .replace(/^(?:提醒我|叫我|通知我|喊我)(?:去)?[，,、：:\s]*/u, '')
    .replace(/[。！？!?.，,；;\s]+$/u, '')
    .trim();
  return s || '时间到了';
}

const SHORT_CMD_RULES = [
  [/^(?:晚安|息屏|熄屏|关屏|关屏休息|关屏休眠|息屏休眠|熄屏休眠|睡觉吧|去睡觉|晚安啦)[呀啊吧啦]*$/u, { command: 'power', type: 'power', action: 'sleep', screenOff: true }],
  [/^(?:退下|(?:去)?休眠|(?:你(?:先|去)?|先|去)?休息|待机|进入待机|没事了|先这样|拜拜|再见)(?:吧|啦|呀|啊)?$/u, { command: 'power', type: 'power', action: 'sleep', screenOff: false }],
  [/^(?:(?:请|帮我)?(?:重启|重新启动)(?:(?:一下)?(?:小智|机器人|设备|自己|系统)|一下)[呀啊吧啦]*|reboot)$/iu, { command: 'power', type: 'power', action: 'reboot_request' }],
  [/^(?:请|帮我)?(?:彻底关机|关机吧|关闭电源|断电关机|把(?:机器人|小智|设备)?关机|给(?:机器人|小智|设备)?关机|立即关机|power\s*off|shut\s*down)$/iu, { command: 'power', type: 'power', action: 'power_off_request' }],
  [/^(?:请|帮我)?(?:把)?(?:(?:屏幕)?(?:调到|设为|调成)?最亮|(?:屏幕)?亮度(?:调到|设为|调成|调至)?(?:最高|最大|最亮))[呀啊吧啦]*$/u, { command: 'screen', type: 'screen', action: 'brightness', brightness: 100 }],
  [/^(?:请|帮我)?(?:把)?(?:(?:屏幕)?(?:调到|设为|调成)?最暗|(?:屏幕)?亮度(?:调到|设为|调成|调至)?(?:最低|最小|最暗))[呀啊吧啦]*$/u, { command: 'screen', type: 'screen', action: 'brightness', brightness: 10 }],
  [/^(?:请|帮我)?(?:把)?(?:屏幕)?(?:调亮|亮)(?:(?:一点|点)儿?|些)?[呀啊吧哦啦]*$|^(?:请|帮我)?(?:把)?(?:屏幕)?亮度(?:调高|调大|提高|加大|加)(?:(?:一点|点)儿?|些)?[呀啊吧哦啦]*$/u, { command: 'screen', type: 'screen', action: 'brightness', delta: 20 }],
  [/^(?:请|帮我)?(?:把)?(?:屏幕)?(?:调暗|暗)(?:(?:一点|点)儿?|些)?[呀啊吧哦啦]*$|^(?:请|帮我)?(?:把)?(?:屏幕)?亮度(?:调低|调小|降低|减小|减)(?:(?:一点|点)儿?|些)?[呀啊吧哦啦]*$/u, { command: 'screen', type: 'screen', action: 'brightness', delta: -20 }],
  [/^(?:请|帮我)?(?:切(?:换)?(?:到|成)?|开启?|打开|用|设为?)?(?:深色|暗黑|暗色|夜间|黑夜)(?:模式|主题)[呀啊吧啦]*$/u, { command: 'screen', type: 'screen', action: 'theme', theme: 'dark' }],
  [/^(?:请|帮我)?(?:切(?:换)?(?:到|成)?|开启?|打开|用|设为?)?(?:浅色|亮色|日间|白天|明亮)(?:模式|主题)[呀啊吧啦]*$/u, { command: 'screen', type: 'screen', action: 'theme', theme: 'light' }],
  [/^(?:现在|今天)?(?:几月几号几点|几号几点|日期和时间|时间和日期)[呀啊吗呢]*$/u, { command: 'local_time', type: 'local_time', scope: 'both' }],
  [/^(?:现在)?(?:几点了?|几点钟了?|什么时间了?|报个?时|查一下时间|当前时间)[呀啊吗呢]*$/u, { command: 'local_time', type: 'local_time', scope: 'time' }],
  [/^(?:今天|现在)?(?:几号了?|几月几号|星期几|周几|礼拜几|几号星期几|几月几号星期几|什么日期)[呀啊吗呢]*$/u, { command: 'local_time', type: 'local_time', scope: 'date' }],
  [/^(?:还剩|还有|剩)?多少电(?:量)?[呀啊吗呢]*$|^(?:查(?:一下|看)?|当前|现在)?电量(?:还有多少|是多少|多少)?[呀啊吗呢]*$|^(?:现在|目前)?(?:有没有)?在?充电(?:吗|呢|了没|了吗)?$/u, { command: 'device_battery', type: 'device_battery' }],
  [/^(?:再说一遍|重复一遍|再讲一遍|再读一遍|重复一下|刚才说什么|你刚才说什么|刚才没听清|没听清|没听清楚|再说一次)[呀啊吧吗呢]*$/u, { command: 'repeat_last', type: 'repeat_last' }],
  [/^(?:有|还有|查(?:一下|看)?|看看)(?:哪些|什么|几个)?(?:提醒|闹钟|倒计时)[呀啊吗呢]*$/u, { command: 'reminder', type: 'reminder', action: 'list' }],
];

function parseVisionWatchCommand(text) {
  const command = { command: 'vision_watch', type: 'vision_watch', matched: true };
  if (/^(?:请)?(?:开始(?:定时)?观察|定时观察)[吧。]*$/u.test(text)) return { ...command, action: 'start' };
  if (/^(?:请)?(?:停止|结束)观察[吧。]*$/u.test(text)) return { ...command, action: 'stop' };
  if (/^(?:请)?暂停观察[吧。]*$/u.test(text)) return { ...command, action: 'pause' };
  if (/^(?:请)?(?:继续|恢复)观察[吧。]*$/u.test(text)) return { ...command, action: 'resume' };
  if (/^(?:请)?汇报观察结果[吧。]*$/u.test(text)) return { ...command, action: 'report' };
  const m = text.match(/^(?:请)?(?:每\s*(.+?)\s*)?(?:开始)?观察\s*(.+?)\s*吧?$/u);
  if (!m) return null;
  const durationSec = parseDurationSeconds(m[2]);
  const intervalSec = m[1] ? parseDurationSeconds(m[1]) : undefined;
  return durationSec && (!m[1] || intervalSec) ? { ...command, action: 'start', durationSec, intervalSec } : null;
}

export function parseSmartSpeakerCommand(cleaned, { homeworkActive = false, pendingPowerOffActive = false, pendingRebootActive = false } = {}) {
  void homeworkActive;
  if (typeof cleaned !== 'string') return { matched: false };
  const text = cleaned.trim().replace(/[。！？!?.，,；;\s]+$/u, '');
  if (!text) return { matched: false };

  const explicitRebootConfirm = /^(?:确认重启|确定重启|重启吧)$/u.test(text);
  const explicitRebootCancel = /^(?:取消重启|不重启|别重启)$/u.test(text);
  let rebootAction;
  if (pendingRebootActive) {
    if (explicitRebootConfirm || /^(?:确定|确认|好的|是的|yes|confirm)$/iu.test(text)) rebootAction = 'reboot_confirm';
    else if (explicitRebootCancel || /^(?:取消|算了|不用|cancel|no)$/iu.test(text)) rebootAction = 'reboot_cancel';
  } else if (explicitRebootConfirm || explicitRebootCancel) {
    rebootAction = 'reboot_inactive';
  }
  if (rebootAction) return { matched: true, command: 'power', type: 'power', action: rebootAction };

  // Priority 1: pending 2-step power-off confirmation
  if (pendingPowerOffActive && text.length <= SHORT_CMD_MAX_CHARS) {
    if (/^(?:确定|确认|是的?|对|好(?:的|呀|吧)?|关(?:吧|机)?|确认关机|确定关机|彻底关机|yes|confirm)[呀啊吧啦]*$/iu.test(text)) {
      return { matched: true, command: 'power', type: 'power', action: 'power_off_confirm' };
    }
    if (/^(?:取消|算了|不要|不用|不关了?|别关(?:了)?|还是别关|取消关机|no|cancel)[呀啊吧啦]*$/iu.test(text)) {
      return { matched: true, command: 'power', type: 'power', action: 'power_off_cancel' };
    }
  }

  const visionWatch = parseVisionWatchCommand(text);
  if (visionWatch) return visionWatch;

  // Priority 2: short-sentence commands (<= 16 chars)
  if (text.length <= SHORT_CMD_MAX_CHARS) {
    for (const [re, result] of SHORT_CMD_RULES) {
      if (re.test(text)) return { matched: true, ...result };
    }
    const brightMatch = text.match(/^(?:请|帮我)?(?:把)?(?:屏幕)?亮度(?:调到|设为|调成|调至|设置为|开到)?\s*([0-9一二两三四五六七八九十百零〇最大小满半]+[%％]?)$/u);
    if (brightMatch) {
      const val = parseChineseNumber(brightMatch[1]);
      if (val !== null) return { matched: true, command: 'screen', type: 'screen', action: 'brightness', brightness: val };
    }
    const stopIdMatch = text.match(/^(?:请|帮我)?(?:取消|关闭|停掉|停止|删除)(?:第)?\s*([0-9一二两三四五六七八九十]+)\s*(?:号|个)?(?:提醒|闹钟|倒计时)[呀啊吧啦]*$/u);
    if (stopIdMatch) {
      const id = parseChineseNumber(stopIdMatch[1]);
      if (id !== null && id >= 0) return { matched: true, command: 'reminder', type: 'reminder', action: 'stop', id };
    }
    if (/^(?:请|帮我)?(?:取消|关闭|停掉|停止|清空|删除)(?:所有|全部)?(?:提醒|闹钟|倒计时)[呀啊吧啦]*$/u.test(text)) {
      return { matched: true, command: 'reminder', type: 'reminder', action: 'stop_all' };
    }
  }

  // Priority 3: reminder creation (<= 36 chars)
  if (text.length <= REMINDER_CREATE_MAX_CHARS) {
    const afterMatch = text.match(/^(?:请|帮我|给我)?(.+?)之?后\s*(?:提醒我|叫我|通知我|喊我)(?:去)?[，,、：:\s]*(.*)$/u);
    if (afterMatch) {
      const durationSeconds = parseDurationSeconds(afterMatch[1]);
      if (durationSeconds !== null) return { matched: true, command: 'reminder', type: 'reminder', action: 'create', durationSeconds, message: cleanReminderMessage(afterMatch[2]) };
    }
    const setMatch = text.match(/^(?:请|帮我|给我)?(?:定|设|设置|开|来)(?:一个|个)?\s*(.+?)(?:的)?(倒计时|提醒|闹钟)(?:[，,、：:\s]*(.*))?$/u);
    if (setMatch) {
      const durationSeconds = parseDurationSeconds(setMatch[1]);
      if (durationSeconds !== null) {
        const rawMsg = setMatch[2] === '提醒' && (setMatch[3] || '').startsWith('我') ? setMatch[3].slice(1) : (setMatch[3] || '');
        return { matched: true, command: 'reminder', type: 'reminder', action: 'create', durationSeconds, message: cleanReminderMessage(rawMsg) };
      }
    }
    const cdMatch = text.match(/^(?:请|帮我)?(?:开始)?倒计时\s*(.+)$/u);
    if (cdMatch) {
      const parsed = consumeDurationPrefix(cdMatch[1]);
      if (parsed && parsed.totalSeconds >= 1 && parsed.totalSeconds <= MAX_DURATION_SECONDS) {
        return { matched: true, command: 'reminder', type: 'reminder', action: 'create', durationSeconds: parsed.totalSeconds, message: cleanReminderMessage(parsed.rest) };
      }
    }
  }

  return { matched: false };
}

function waitAbortable(ms, signal) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, waitMs);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function formatDurationLabel(totalSeconds) {
  const secs = Math.max(1, Math.round(Number(totalSeconds) || 0));
  const [h, m, s] = [Math.floor(secs / 3600), Math.floor((secs % 3600) / 60), secs % 60];
  const parts = [];
  if (h > 0) parts.push(`${h} 小时`);
  if (m > 0) parts.push(`${m} 分钟`);
  if (s > 0 || parts.length === 0) parts.push(`${s} 秒`);
  return parts.join(' ');
}

function isPowerOffSupported(device, hardwareCtrl) {
  if (!device?.mcpSupported) return false;
  if (typeof hardwareCtrl?.deviceHasMcpTool === 'function') return Boolean(hardwareCtrl.deviceHasMcpTool(device, 'self.system.power_off'));
  return !(device.mcpTools instanceof Set) || device.mcpTools.has('self.system.power_off');
}

async function safeHw(fn, fallback = { ok: false }) {
  try {
    return typeof fn === 'function' ? await fn() : fallback;
  } catch {
    return fallback;
  }
}

export async function executeSmartSpeakerCommand(cmd, ctx = {}) {
  const { device, signal, hardwareCtrl, speakToDevice, resumeAutoListening, timezone = '', now, sleepDelayMs = 150, logger = console } = ctx || {};
  const say = (text, emotion = 'neutral') => speakToDevice(device, text, { emotion, signal });
  const getNow = () => (typeof now === 'function' ? now() : (now instanceof Date ? now : new Date()));
  const isOpen = () => !signal?.aborted && device?.conn?.readyState === 'open';
  const type = cmd?.command || cmd?.type;

  const sigOpt = signal ? { signal } : {};
  const armPowerTransition = (ms = 5000) => { if (device) device.powerTransitionUntil = Date.now() + ms; };

  switch (type) {
    case 'power': {
      if (cmd.action === 'sleep') {
        const screenOff = Boolean(cmd.screenOff);
        if (!isOpen()) return true;
        const transition = { closing: false };
        device.sleepTransition = transition;
        try {
          // 'sleepy' latches the firmware sleep animation, not wakeable standby.
          try {
            await say(screenOff ? '晚安，我先息屏休息啦，有事随时叫我。' : '好哒，我先休息啦，有事叫我。', screenOff ? 'neutral' : 'happy');
          } catch (err) {
            logger.warn?.(`[stackchan-gateway] Sleep farewell failed: ${err?.message || err}`);
          }
          if (isOpen()) {
            transition.closing = true;
            try {
              await hardwareCtrl.sleepDevice(device, { screenOff, ...sigOpt });
            } catch (err) {
              logger.warn?.(`[stackchan-gateway] Sleep hardware reset failed: ${err?.message || err}`);
            }
            await waitAbortable(sleepDelayMs, signal);
            if (isOpen()) {
              device.conn.sendJson?.({ type: 'goodbye', reason: screenOff ? 'night_sleep' : 'sleep' });
              device.conn.close(1000, screenOff ? 'night_sleep' : 'sleep');
            }
          }
        } finally {
          if (device.sleepTransition === transition) device.sleepTransition = null;
        }
        return { handled: true, closedDevice: true };
      }
      if (cmd.action === 'reboot_inactive' || isActionableRebootVoiceCommand({ type, action: cmd.action })) {
        return executeDeviceRebootVoice(cmd.action, ctx, say, getNow);
      }
      if (cmd.action === 'power_off_request') {
        if (device?.mcpSupported && !(device.mcpTools instanceof Set) && typeof hardwareCtrl?.discoverMcpTools === 'function') {
          await safeHw(() => hardwareCtrl.discoverMcpTools(device, { timeoutMs: 1500, ...sigOpt }), null);
          if (!isOpen()) return true;
        }
        if (!isPowerOffSupported(device, hardwareCtrl)) {
          await say('当前固件还不支持彻底关机，你可以先说晚安息屏休眠，或者升级到最新固件后再试。');
          return true;
        }
        if (!isOpen()) return true;
        device.pendingPowerOff = { expiresAt: getNow().getTime() + POWER_OFF_CONFIRM_TTL_MS };
        await say('确定要彻底关机吗？关机后需要按电源键才能重新开机。');
        if (isOpen() && device.mode === 'auto' && typeof resumeAutoListening === 'function') resumeAutoListening(device);
        return true;
      }
      if (cmd.action === 'power_off_confirm') {
        if (device) device.pendingPowerOff = null;
        armPowerTransition(30_000);
        await say('好的，正在关机，再见。');
        if (isOpen()) {
          armPowerTransition(5000);
          const res = await safeHw(() => hardwareCtrl?.powerOffDevice?.(device, { delayMs: 800, ...sigOpt }), null);
          if (res && !res.ok && isOpen()) {
            if (device) device.powerTransitionUntil = 0;
            await say(res.unsupported ? '当前固件还不支持彻底关机，你可以说晚安息屏休眠。' : '关机指令发送失败，请稍后再试。', 'sad');
            return true;
          }
        }
        return { handled: true, closedDevice: true };
      }
      if (cmd.action === 'power_off_cancel') {
        if (device) device.pendingPowerOff = null;
        await say('好的，已取消关机。', 'happy');
        return true;
      }
      return false;
    }

    case 'screen': {
      if (cmd.action === 'brightness') {
        if (!device?.mcpSupported) { await say('当前设备暂不支持调节屏幕亮度。'); return true; }
        let target;
        if (cmd.brightness !== undefined) {
          target = Math.max(0, Math.min(100, Math.round(Number(cmd.brightness))));
        } else {
          const statusRes = await safeHw(() => hardwareCtrl?.getDeviceStatus?.(device, { timeoutMs: 1200, ...sigOpt }), null);
          if (!isOpen()) return true;
          const rawB = statusRes?.ok ? (statusRes.status?.screen?.brightness ?? statusRes.status?.brightness) : null;
          const fallbackB = hardwareCtrl?.getRememberedBrightness?.(device, 80);
          const current = (rawB !== null && rawB !== undefined && Number.isFinite(Number(rawB)))
            ? Number(rawB)
            : (Number.isFinite(Number(fallbackB)) ? Number(fallbackB) : 80);
          target = Math.max(10, Math.min(100, Math.round(current + (Number(cmd.delta) || 0))));
        }
        if (!isOpen()) return true;
        const res = await safeHw(() => hardwareCtrl?.setScreenBrightness?.(device, target), { ok: false, error: '执行失败' });
        if (!isOpen()) return true;
        if (res && res.ok === false) { await say(`调节屏幕亮度失败：${res.error || '请稍后再试'}`, 'sad'); return true; }
        const applied = Number.isFinite(Number(res?.brightness)) ? Math.round(Number(res.brightness)) : target;
        await say(`屏幕亮度已调到 ${applied}%。`, 'happy');
        return true;
      }
      if (cmd.action === 'theme') {
        if (!device?.mcpSupported) { await say('当前设备暂不支持切换屏幕主题。'); return true; }
        const res = await safeHw(() => hardwareCtrl?.setScreenTheme?.(device, cmd.theme), { ok: false, error: '执行失败' });
        if (!isOpen()) return true;
        if (res && res.ok === false) { await say(`切换屏幕主题失败：${res.error || '请稍后再试'}`, 'sad'); return true; }
        await say(cmd.theme === 'dark' ? '已切换到深色模式。' : '已切换到浅色模式。', 'happy');
        return true;
      }
      return false;
    }

    case 'local_time':
      await say(formatLocalTimeReply(cmd.scope || 'time', { now: getNow(), timeZone: timezone }));
      return true;

    case 'device_battery': {
      if (!device?.mcpSupported) { await say('当前设备暂不支持查询电量。'); return true; }
      const res = await safeHw(() => hardwareCtrl?.getDeviceStatus?.(device, sigOpt), null);
      if (!isOpen()) return true;
      const bat = res?.ok ? res.status?.battery : null;
      const level = bat ? Number(bat.level) : NaN;
      if (!bat || !Number.isFinite(level)) { await say('暂时没查到电量信息，请稍后再试。'); return true; }
      const pct = Math.max(0, Math.min(100, Math.round(level)));
      const charging = Boolean(bat.charging);
      const base = `当前电量 ${pct}%${charging ? '，正在充电中' : ''}。`;
      const low = pct <= 20 && !charging;
      await say(low ? `${base}电量偏低，记得充电哦。` : base, low ? 'neutral' : 'happy');
      return true;
    }

    case 'reminder': {
      if (!device?.mcpSupported) { await say('当前设备暂不支持本地提醒。'); return true; }
      if (cmd.action === 'create') {
        const res = await safeHw(() => hardwareCtrl?.createReminder?.(device, { durationSeconds: cmd.durationSeconds, message: cmd.message, repeat: false }, sigOpt), { ok: false, error: '执行失败' });
        if (!isOpen()) return true;
        if (res && res.ok === false) { await say(`设置提醒失败：${res.error || '请稍后再试'}`, 'sad'); return true; }
        await say(`好的，已设好 ${formatDurationLabel(cmd.durationSeconds)} 后的提醒：${cmd.message}。`, 'happy');
        return true;
      }
      if (cmd.action === 'list' || cmd.action === 'stop_all') {
        const res = await safeHw(() => hardwareCtrl?.getReminders?.(device, sigOpt));
        if (!isOpen()) return true;
        if (res && res.ok === false) { await say(`查询提醒失败：${res.error || '请稍后再试'}`, 'sad'); return true; }
        const list = Array.isArray(res?.reminders) ? res.reminders : (Array.isArray(res) ? res : []);
        if (list.length === 0) {
          await say(cmd.action === 'list' ? '当前没有进行中的提醒。' : '当前没有可取消的提醒。');
          return true;
        }
        if (cmd.action === 'list') {
          const shown = list.slice(0, 5).map((r) => {
            const prefix = r?.id !== undefined && r?.id !== null ? `${r.id}号` : '';
            const rem = Number(r?.remainingSeconds ?? r?.remaining_seconds);
            const durSec = Number(r?.duration_ms) > 0 ? Math.round(Number(r.duration_ms) / 1000) : NaN;
            const timePart = Number.isFinite(rem) && rem > 0
              ? `（剩 ${formatDurationLabel(rem)}）`
              : (Number.isFinite(durSec) && durSec > 0 ? `（${formatDurationLabel(durSec)}）` : '');
            return `${prefix}${String(r?.message || '提醒').trim()}${timePart}`;
          });
          await say(`当前有 ${list.length} 个提醒：${shown.join('，')}${list.length > 5 ? '等' : ''}。`, 'happy');
          return true;
        }
        let stopped = 0;
        for (const item of list) {
          if (!isOpen()) return true;
          const r = await safeHw(() => hardwareCtrl?.stopReminder?.(device, item.id, sigOpt), { ok: false });
          if (!r || r.ok !== false) stopped += 1;
        }
        if (!isOpen()) return true;
        if (stopped === 0) await say('取消提醒失败，请稍后再试。', 'sad');
        else if (stopped < list.length) await say(`已取消 ${stopped} 个提醒，另有 ${list.length - stopped} 个取消失败。`, 'neutral');
        else await say(`好的，已取消全部 ${list.length} 个提醒。`, 'happy');
        return true;
      }
      if (cmd.action === 'stop') {
        const res = await safeHw(() => hardwareCtrl?.stopReminder?.(device, cmd.id, sigOpt));
        if (!isOpen()) return true;
        if (res && res.ok === false) { await say(`取消提醒失败：${res.error || '未找到该提醒'}`, 'sad'); return true; }
        await say('好的，已取消该提醒。', 'happy');
        return true;
      }
      return false;
    }

    case 'repeat_last': {
      const lastReply = String(device?.lastAssistantReply || '').trim();
      await say(lastReply || '刚才还没有回复内容可以复述哦。');
      return true;
    }

    default:
      return false;
  }
}
