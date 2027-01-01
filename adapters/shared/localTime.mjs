export const DEFAULT_HUB_TIMEZONE = 'Asia/Shanghai';

export function resolveHubTimeZone(raw = '', env = process.env) {
  const hostZone = env?.TZ?.trim();
  const timeZone = String(raw || '').trim() || env?.HUB_TIMEZONE?.trim() || env?.STACKCHAN_TIMEZONE?.trim()
    || (hostZone && !/^(?:Etc\/)?(?:UTC|GMT)$/i.test(hostZone) ? hostZone : DEFAULT_HUB_TIMEZONE);
  try {
    new Intl.DateTimeFormat('zh-CN', { timeZone });
    return timeZone;
  } catch (error) {
    if (error instanceof RangeError) return DEFAULT_HUB_TIMEZONE;
    throw error;
  }
}

export function formatLocalDateTimeInfo({ now = new Date(), timeZone = '', env = process.env } = {}) {
  const zone = resolveHubTimeZone(timeZone, env);
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: zone, timeZoneName: 'shortOffset', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long',
    hour: '2-digit', minute: '2-digit',
  }).formatToParts(now);
  const { year, month, day, weekday, hour, minute, timeZoneName } = Object.fromEntries(
    parts.map(({ type, value }) => [type, value]),
  );
  const h = Number(hour);
  const period = h < 6 ? '凌晨' : h < 12 ? '上午' : h === 12 ? '中午' : h < 18 ? '下午' : '晚上';
  return {
    timeZone: zone,
    offsetLabel: timeZoneName.replace(/^GMT/, 'UTC'),
    dateStr: `${year}-${month}-${day}`,
    time24: `${hour}:${minute}`,
    weekday,
    spokenTime: `${period}${h > 12 ? h - 12 : h}点${minute}分`,
  };
}

export function buildVoiceLocalTimeContext(options = {}) {
  const { timeZone, offsetLabel, dateStr, time24, weekday, spokenTime } = formatLocalDateTimeInfo(options);
  const label = timeZone === DEFAULT_HUB_TIMEZONE ? '北京时间' : timeZone;
  return `[本地时间] 当前时间：${dateStr} ${time24}（${weekday}，${timeZone} ${offsetLabel}，口语：${spokenTime}）。`
    + `向用户汇报或语音播报任何日期时间时，必须把工具/日志/PR 返回的 UTC（Z）时间换算为上述本地时区（语音优先自然口语如「下午一点二十九」，文字注明${label}），严禁直接输出或念出原始 UTC 时间。`;
}
