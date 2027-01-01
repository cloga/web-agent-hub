import assert from 'node:assert/strict';
import test from 'node:test';
import { buildVoiceLocalTimeContext, formatLocalDateTimeInfo, resolveHubTimeZone } from '../../shared/localTime.mjs';
import { checkVoiceLocalTime } from '../../shared/test/voiceLocalTime.mjs';
import { INCLUDE_FILES } from '../src/releaseBundle.mjs';

test('Copilot bridge annotates only voice and StackChan user prompts', (t) => checkVoiceLocalTime(t, 'copilot-cli'));

test('Copilot release includes the shared local time formatter', () => {
  assert.ok(INCLUDE_FILES.includes('adapters/shared/localTime.mjs'));
});

test('local time converts UTC to a single Shanghai reporting instruction', () => {
  const options = { now: new Date('2027-01-01T05:29:00Z'), env: { TZ: 'Etc/UTC' } };
  assert.deepEqual(formatLocalDateTimeInfo(options), {
    timeZone: 'Asia/Shanghai', offsetLabel: 'UTC+8', dateStr: '2027-01-01',
    time24: '13:29', weekday: '星期五', spokenTime: '下午1点29分',
  });
  const context = buildVoiceLocalTimeContext(options);
  assert.match(context, /^\[本地时间\] 当前时间：2027-01-01 13:29（星期五，Asia\/Shanghai UTC\+8，口语：下午1点29分）。/);
  assert.match(context, /UTC（Z）.*换算.*北京时间.*严禁.*原始 UTC 时间。$/);
  assert.doesNotMatch(context, /[\r\n]/);
});

test('Shanghai midnight, noon and evening use local calendar boundaries and h23', () => {
  for (const [utc, time24, spokenTime] of [
    ['2026-12-31T16:05:00Z', '00:05', '凌晨0点05分'],
    ['2027-01-01T03:59:00Z', '11:59', '上午11点59分'],
    ['2027-01-01T04:00:00Z', '12:00', '中午12点00分'],
    ['2027-01-01T09:59:00Z', '17:59', '下午5点59分'],
    ['2027-01-01T10:00:00Z', '18:00', '晚上6点00分'],
    ['2027-01-01T15:59:00Z', '23:59', '晚上11点59分'],
  ]) {
    const info = formatLocalDateTimeInfo({ now: new Date(utc), env: {} });
    assert.deepEqual([info.dateStr, info.time24, info.spokenTime], ['2027-01-01', time24, spokenTime]);
  }
});

test('timezone selection honors overrides, ignores UTC host defaults and fails safe', () => {
  const env = { HUB_TIMEZONE: 'Asia/Kolkata', STACKCHAN_TIMEZONE: 'Asia/Tokyo', TZ: 'Europe/Paris' };
  assert.equal(resolveHubTimeZone(' UTC ', env), 'UTC');
  assert.equal(resolveHubTimeZone('', env), 'Asia/Kolkata');
  assert.equal(resolveHubTimeZone('', { ...env, HUB_TIMEZONE: ' ' }), 'Asia/Tokyo');
  assert.equal(resolveHubTimeZone('', { TZ: env.TZ }), 'Europe/Paris');
  for (const TZ of ['UTC', 'Etc/UTC', 'GMT', 'Etc/GMT', 'Invalid/Zone']) {
    assert.equal(resolveHubTimeZone('', { TZ }), 'Asia/Shanghai');
  }
  assert.equal(resolveHubTimeZone('Invalid/Zone', env), 'Asia/Shanghai');
  const options = { now: new Date('2027-01-01T05:29:00Z'), env };
  assert.equal(formatLocalDateTimeInfo(options).offsetLabel, 'UTC+5:30');
  assert.doesNotMatch(buildVoiceLocalTimeContext(options), /北京时间/);
});
