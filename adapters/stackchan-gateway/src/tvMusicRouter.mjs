import { validatePublicStreamUrl } from './musicPlayer.mjs';
import {
  appHomeCommand, discoverTvEntities, globalSearchCommand, MAX_TV_ENTITY_ID_LENGTH, normalizeTvEntityOverrides,
  safeAdbQuery, sendAcknowledgedAdbCommand, TV_MEDIA_ENTITY_OPTIONS,
} from './tvPlaybackShared.mjs';

export const TV_MUSIC_APP_CATALOG = Object.freeze({
  xiaomi: Object.freeze({ label: '小米电视全局搜索' }),
  qqmusic: Object.freeze({ label: 'QQ音乐 TV', pkg: 'com.tencent.qqmusictv' }),
  netease_tv: Object.freeze({ label: '网易云音乐 TV', pkg: 'com.netease.cloudmusic.tv' }),
  kugou: Object.freeze({ label: '酷狗音乐 TV', pkg: 'com.kugou.tv' }),
});

const NATIVE_SOURCES = new Set(['tv', 'xiaomi', 'xiaomi_tv']);
const YTDLP_SOURCES = new Set(['ytdlp', 'bilibili', 'youtube']);
const ADB_KEYS = new Map([['pause', 127], ['resume', 126], ['stop', 86], ['next', 87], ['prev', 88]]);
const DLNA_SERVICES = new Map([['pause', 'media_pause'], ['resume', 'media_play'], ['stop', 'media_stop']]);
const MIOT_ENTITIES = [
  ['mode', /^switch\.(xiaomi_(?:[a-z]{2}_)?mitv_[a-z0-9_]+)_is_on_p_8_1$/],
  ['on', /^button\.(xiaomi_(?:[a-z]{2}_)?mitv_[a-z0-9_]+)_turn_mode_on_a_8_1$/],
  ['off', /^button\.(xiaomi_(?:[a-z]{2}_)?mitv_[a-z0-9_]+)_turn_mode_off_a_8_2$/],
  ['resume', /^button\.(xiaomi_(?:[a-z]{2}_)?mitv_[a-z0-9_]+)_play_a_3_1$/],
  ['pause', /^button\.(xiaomi_(?:[a-z]{2}_)?mitv_[a-z0-9_]+)_pause_a_3_2$/],
];
const URL_QUERY_RE = /^[a-z][a-z\d+.-]*:\/\//i;
const SETUP_HINT = '请在电视开启 ADB 调试并在 Home Assistant 添加「Android Debug Bridge」；要投放音频流，请添加「DLNA Digital Media Renderer」并确认电视与 Home Assistant 在同一局域网。';

const fail = (error, details = {}) => ({ ok: false, error, ...details });
export const isNativeTvMusicSource = (source) => NATIVE_SOURCES.has(String(source || '').trim().toLowerCase());

function explicitTargetError({ playerEntityId, adbEntityId }, { dlnaTarget, adbTarget }) {
  if (playerEntityId && !dlnaTarget) return fail('指定的 DLNA 电视实体未配置、不可用或与播放通路不匹配。', { hint: SETUP_HINT });
  if (adbEntityId && !adbTarget) return fail('指定的 Android TV (ADB) 实体未配置、不可用或与播放通路不匹配。', { hint: SETUP_HINT });
  return null;
}

function normalizePlayIntent(body, targets) {
  const { playerEntityId, adbEntityId } = targets;
  for (const key of ['query', 'source', 'tvApp', 'url']) {
    if (body[key] !== undefined && typeof body[key] !== 'string') return fail(`${key} 必须是字符串。`);
  }
  const query = body.query?.trim() || '';
  const source = body.source?.trim().toLowerCase() || 'auto';
  const app = body.tvApp?.trim().toLowerCase();
  const url = body.url?.trim() || '';
  const queryUrl = URL_QUERY_RE.test(query) ? query : '';
  const songId = body.songId == null ? 0 : Number(body.songId);
  const nativeSource = isNativeTvMusicSource(source);
  const provider = source === 'netease' || YTDLP_SOURCES.has(source);
  const pinsAdb = Boolean(app || adbEntityId);
  const needsDlna = Boolean(playerEntityId || url || queryUrl || songId || provider);

  if (body.track || body.index != null) return fail('电视不能读取网关本地曲库路径。请提供可公开访问的 HTTP(S) 音频 URL，或使用 StackChan 播放本地文件。');
  if (body.songId != null && (!['string', 'number'].includes(typeof body.songId) || !Number.isSafeInteger(songId) || songId <= 0)) {
    return fail('songId 必须是正整数。');
  }
  if (app !== undefined && !Object.hasOwn(TV_MUSIC_APP_CATALOG, app)) return fail('不支持的电视音乐 App。');
  if (!nativeSource && source !== 'auto' && !provider) return fail('不支持的电视音乐来源。');
  if ((pinsAdb || nativeSource) && needsDlna) {
    return fail('ADB 原生播放与 DLNA 参数冲突。请勿将 tvApp、adbEntityId 或电视原生来源与 playerEntityId、流媒体来源、URL 或 songId 混用。');
  }
  if ((url && (query || songId || provider)) || (songId && (query || YTDLP_SOURCES.has(source))) || (queryUrl && source === 'netease')) {
    return fail('歌曲输入或来源冲突。请只提供一个匹配来源的搜索词、音频 URL 或 songId。');
  }
  const hasMedia = Boolean(query || songId || url);
  const basicPlay = !hasMedia && !pinsAdb && !needsDlna && !nativeSource;
  const modeOnly = body.speakerMode !== undefined && basicPlay;
  if (!hasMedia && needsDlna) return fail('DLNA 需要歌曲搜索词、音频 URL 或 songId。', { hint: SETUP_HINT });
  return { ok: true, query, source, app, url, queryUrl, songId, pinsAdb, nativeSource, needsDlna, modeOnly, basicPlay };
}

function findMiotControls(devices) {
  const groups = new Map();
  for (const { entityId, state } of devices || []) {
    if (typeof entityId !== 'string' || entityId.length > MAX_TV_ENTITY_ID_LENGTH || state === 'unavailable') continue;
    for (const [control, pattern] of MIOT_ENTITIES) {
      const match = pattern.exec(entityId);
      if (!match) continue;
      const group = groups.get(match[1]) || {};
      group[control] = { entityId, state };
      groups.set(match[1], group);
      break;
    }
  }
  if (groups.size > 1) return fail('发现多台小米电视，无法安全选择音箱模式实体。请仅启用目标电视的 Xiaomi Home 音箱模式和播控实体。');
  return { ok: true, controls: groups.values().next().value || {} };
}

function describeTrack(track, fallbackName) {
  return {
    kind: 'url',
    name: track?.name || fallbackName,
    ...(track?.source ? { source: track.source } : {}),
    ...(track?.songId ? { songId: track.songId } : {}),
  };
}

export function createTvMusicRouter({ homeAssistant, neteaseMusic, ytdlpMedia, lookupImpl } = {}) {
  let session = null;
  let speakerMode = null;
  let lastError = null;
  let remotePlaylist = [];
  let remoteIndex = -1;

  const isActive = () => session !== null;
  const matchesSession = ({ route, entityId }) => session?.route === route && session.entityId === entityId;
  const getStatus = () => ({
    state: session?.state || 'idle',
    active: isActive(),
    route: session?.route || null,
    entityId: session?.entityId || null,
    track: session?.track || null,
    speakerMode,
    lastError,
  });
  const success = (details = {}) => ({ ok: true, ...getStatus(), lastError: null, ...details });
  const validateUrl = (url) => validatePublicStreamUrl(url, { lookupImpl });

  async function discover(targets) {
    const listed = await homeAssistant.listDevices(TV_MEDIA_ENTITY_OPTIONS);
    return listed?.ok
      ? { ok: true, ...discoverTvEntities(listed.devices, targets, { strictOverrides: true }) }
      : fail(listed?.error || '无法查询 Home Assistant 电视播放器实体。', { hint: SETUP_HINT });
  }

  async function getMiotControls() {
    const listed = await homeAssistant.listDevices({ query: 'mitv', includeSensors: false, limit: 30 });
    return listed?.ok ? findMiotControls(listed.devices) : fail(listed?.error || '无法查询 Xiaomi Home 电视实体。');
  }

  async function prepareSpeakerMode(value) {
    if (value === undefined) return { ok: true, apply: async () => success() };
    const found = await getMiotControls();
    if (!found.ok) return found;
    const { controls } = found;
    const button = controls[value ? 'on' : 'off'];
    const entityId = button?.entityId || controls.mode?.entityId;
    if (!entityId) return fail('未找到小米电视音箱模式实体。请在 Home Assistant 的 Xiaomi Home 集成启用电视的 speaker-mode 开关或按钮。');
    return { ok: true, apply: async () => {
      const result = await homeAssistant.callService(button ? 'button' : 'switch', button ? 'press' : (value ? 'turn_on' : 'turn_off'), { entity_id: entityId });
      if (!result?.ok) return fail(result?.error || '无法切换小米电视音箱模式。');
      speakerMode = value;
      return success();
    } };
  }

  async function controlSpeakerMode(value) {
    if (value !== undefined) {
      const prepared = await prepareSpeakerMode(value);
      return prepared.ok ? prepared.apply() : prepared;
    }
    const found = await getMiotControls();
    if (!found.ok) return found;
    const { controls } = found;
    if (controls.mode?.state === 'on' || controls.mode?.state === 'off') speakerMode = controls.mode.state === 'on';
    else if (controls.mode || (!controls.on && !controls.off)) speakerMode = null;
    return success();
  }

  async function resolveSong(songId, name) {
    if (!neteaseMusic?.isEnabled?.()) return fail('网易云在线音乐服务未启用。');
    const resolved = await neteaseMusic.resolveSongUrl(songId);
    if (!resolved?.ok) return fail(resolved?.error || '获取网易云歌曲播放链接失败。');
    return { ok: true, track: { name: name || `网易云歌曲 #${songId}`, songId, source: 'netease', input: resolved.url } };
  }

  async function resolveDlna({ query, url, queryUrl, songId, source, trackName }) {
    if (url) return { ok: true, track: { input: url.url, name: trackName || url.hostname } };
    if (songId) return resolveSong(songId, trackName);
    let neteaseError;
    if (!queryUrl && !YTDLP_SOURCES.has(source)) {
      const resolved = neteaseMusic?.isEnabled?.() ? await neteaseMusic.searchAndResolve(query) : null;
      if (resolved?.ok) return resolved;
      neteaseError = resolved?.error || '网易云未启用或没有可播放的歌曲。';
      if (source === 'netease') return fail(neteaseError);
    }
    const resolved = ytdlpMedia?.isEnabled?.()
      ? await ytdlpMedia.searchAndResolve(queryUrl?.url || query, { source: YTDLP_SOURCES.has(source) ? source : 'auto' })
      : null;
    if (resolved?.ok) return resolved;
    const error = resolved?.error || 'yt-dlp 未启用或没有可投放的音频。';
    return fail(neteaseError ? `${neteaseError} ${error}` : error);
  }

  async function sendTransport({ route, entityId }, action) {
    if (route === 'adb') return sendAcknowledgedAdbCommand(homeAssistant, entityId, `input keyevent ${ADB_KEYS.get(action)}`);
    if (route === 'dlna') return homeAssistant.callService('media_player', DLNA_SERVICES.get(action), { entity_id: entityId });
    return homeAssistant.callService('button', 'press', { entity_id: entityId });
  }

  async function preparePlayback(route, entityId, beforePlayback) {
    if (session && !matchesSession({ route, entityId })) {
      const stopped = session.route === 'miot' ? await basicMiotTransport('stop', true) : await transport('stop', session);
      if (!stopped.ok) return stopped;
    }
    return beforePlayback ? beforePlayback() : { ok: true };
  }

  async function cast(entityId, track, beforePlayback) {
    const validated = await validateUrl(track?.input);
    if (!validated.ok) return fail(validated.error, { code: 'INVALID_STREAM_URL' });
    const prepared = await preparePlayback('dlna', entityId, beforePlayback);
    if (!prepared.ok) return prepared;
    const result = await homeAssistant.callService('media_player', 'play_media', {
      entity_id: entityId, media_content_type: 'music', media_content_id: validated.url,
    });
    if (!result?.ok) return fail(result?.error || 'DLNA 电视播放器拒绝了音频投放。', { hint: SETUP_HINT });
    session = { route: 'dlna', entityId, state: 'playing', track: describeTrack(track, validated.hostname) };
    return success();
  }

  async function launchNative(entityId, app, safeQuery, beforePlayback) {
    const entry = TV_MUSIC_APP_CATALOG[app];
    const prepared = await preparePlayback('adb', entityId, beforePlayback);
    if (!prepared.ok) return prepared;
    const command = entry.pkg ? appHomeCommand(entry.pkg) : globalSearchCommand(safeQuery);
    const result = await sendAcknowledgedAdbCommand(homeAssistant, entityId, command);
    if (!result.ok) return fail(result.error, { hint: '请确认 Android Debug Bridge 实体在线、电视支持全局搜索或已安装所选音乐 App。' });
    session = {
      route: 'adb', entityId, state: 'awaiting_selection',
      track: safeQuery ? { kind: 'tv', source: 'tv', name: safeQuery } : null,
    };
    remotePlaylist = [];
    remoteIndex = -1;
    return success({
      app,
      searchSupported: app === 'xiaomi' && Boolean(safeQuery),
      manualStepHint: `已打开${entry.label}，请用遥控器${safeQuery && entry.pkg ? `搜索「${safeQuery}」并` : ''}选择歌曲。尚未确认起播。`,
    });
  }

  async function play(body, targets, beforePlayback) {
    const intent = normalizePlayIntent(body, targets);
    if (!intent.ok) return intent;
    const { query, source, app, songId, pinsAdb, nativeSource, needsDlna, modeOnly, basicPlay } = intent;
    const directUrl = intent.url || intent.queryUrl;
    const validated = directUrl ? await validateUrl(directUrl) : null;
    if (validated && !validated.ok) return fail(validated.error, { code: 'INVALID_STREAM_URL' });

    const found = await discover(targets);
    if (!found.ok && !modeOnly) return found;
    const { dlnaTarget, adbTarget } = found;
    const unavailable = explicitTargetError(targets, found);
    if (unavailable) return unavailable;
    if (modeOnly) {
      const mode = await controlSpeakerMode(body.speakerMode);
      if (!mode.ok) return mode;
      return success(!adbTarget && !dlnaTarget ? { hint: `仅切换了音箱模式，未起播。${SETUP_HINT}` } : {});
    }
    if (basicPlay) {
      if (!adbTarget && !dlnaTarget) return basicMiotTransport('resume', false, beforePlayback);
      return fail('请提供歌曲搜索词、音频 URL、songId 或 tvApp。');
    }
    const useAdb = !needsDlna && adbTarget && (pinsAdb || nativeSource || !dlnaTarget);
    const safeQuery = useAdb ? safeAdbQuery(query, { rejectUnsafe: true }) : '';
    if (safeQuery === null) return fail('电视搜索词包含不允许的字符。');
    if (!useAdb && (!dlnaTarget || pinsAdb || (nativeSource && !query))) {
      return fail('未找到本次播放所需的在线 Android TV (ADB) 或 DLNA 电视实体。', { hint: SETUP_HINT });
    }
    const mode = await prepareSpeakerMode(body.speakerMode);
    if (!mode.ok) return mode;
    const prepare = async () => {
      const changed = await mode.apply();
      if (!changed.ok) return changed;
      return beforePlayback ? beforePlayback() : { ok: true };
    };
    if (useAdb) return launchNative(adbTarget, app || 'xiaomi', safeQuery, prepare);
    const resolved = await resolveDlna({
      query, url: intent.url ? validated : null, queryUrl: intent.queryUrl ? validated : null, songId, source, trackName: body.trackName,
    });
    if (!resolved.ok) return resolved;
    const result = await cast(dlnaTarget, resolved.track, prepare);
    if (!result.ok) return result;
    remotePlaylist = Array.isArray(resolved.candidates) ? resolved.candidates : [];
    remoteIndex = Number.isInteger(resolved.candidateIndex) ? resolved.candidateIndex : -1;
    return { ...result, ...(nativeSource && !adbTarget ? { fallbackFrom: 'adb', hint: `未配置可用的 ADB 电视，已改用 DLNA 投放。${SETUP_HINT}` } : {}) };
  }

  async function stepRemotePlaylist(action, entityId, beforePlayback) {
    const len = remotePlaylist.length;
    if (len < 2 || remoteIndex < 0) return fail('当前 DLNA 音频没有可切换的网易云候选队列。');
    const delta = action === 'next' ? 1 : -1;
    for (let step = 1; step < len; step += 1) {
      const index = (remoteIndex + delta * step + len) % len;
      const song = remotePlaylist[index];
      if (!song?.id) continue;
      const resolved = await resolveSong(song.id, song.name);
      if (!resolved.ok) continue;
      const played = await cast(entityId, resolved.track, beforePlayback);
      if (!played.ok) return played;
      remoteIndex = index;
      return played;
    }
    return fail('网易云候选队列中没有其他可播放的歌曲。');
  }

  async function transport(action, target, beforePlayback, modeValue) {
    const sameSession = matchesSession(target) || (target.route === 'miot' && session?.route === 'miot');
    if (target.route === 'dlna' && !DLNA_SERVICES.has(action)) {
      if (!sameSession) return fail('指定的 DLNA 电视没有已记录的网易云候选队列。');
      if (remotePlaylist.length < 2 || remoteIndex < 0 || remoteIndex >= remotePlaylist.length) {
        return fail('当前 DLNA 音频没有可切换的网易云候选队列。');
      }
    }
    const mode = await prepareSpeakerMode(modeValue);
    if (!mode.ok) return mode;
    const prepare = async () => {
      const changed = await mode.apply();
      if (!changed.ok) return changed;
      return beforePlayback ? beforePlayback() : { ok: true };
    };
    if (target.route === 'dlna' && !DLNA_SERVICES.has(action)) {
      return stepRemotePlaylist(action, target.entityId, prepare);
    }
    if (action === 'resume' || action === 'next' || action === 'prev') {
      const prepared = target.route === 'miot' && sameSession
        ? await prepare()
        : await preparePlayback(target.route, target.entityId, prepare);
      if (!prepared.ok) return prepared;
    } else {
      const changed = await mode.apply();
      if (!changed.ok) return changed;
    }
    const result = await sendTransport(target, action);
    if (!result?.ok) return fail(result?.error || '电视播控失败。', { hint: SETUP_HINT });
    if (session && !sameSession && (action === 'pause' || action === 'stop')) {
      return success({ route: target.route, entityId: target.entityId, track: null, state: action === 'pause' ? 'paused' : 'idle', active: false });
    }
    if (action === 'stop') {
      session = null;
    }
    if (!sameSession || action === 'stop') {
      remotePlaylist = [];
      remoteIndex = -1;
    }
    if (action === 'stop') return success({ route: target.route, entityId: target.entityId });
    const state = action === 'pause' ? 'paused'
      : target.route === 'dlna' ? 'playing'
        : action === 'resume' ? 'resume_requested' : session?.state || 'transport_requested';
    session = { route: target.route, entityId: target.entityId, track: sameSession ? session?.track || null : null, state };
    return success();
  }

  async function basicMiotTransport(action, existing, beforePlayback, modeValue) {
    if (action !== 'pause' && action !== 'resume' && !(action === 'stop' && existing)) {
      return fail('Xiaomi Home 仅支持基础暂停和继续，完整播控需要 ADB 或 DLNA。', { hint: SETUP_HINT });
    }
    const found = await getMiotControls();
    if (!found.ok) return found;
    const button = found.controls[action === 'stop' ? 'pause' : action];
    if (!button) return fail('未找到电视的 Xiaomi Home 播控按钮。', { hint: SETUP_HINT });
    const result = await transport(action, { route: 'miot', entityId: button.entityId }, beforePlayback, modeValue);
    if (result.ok && action === 'stop') result.hint = 'Xiaomi Home 不支持停止键，已用暂停停止出声。';
    return result;
  }

  async function run(body, beforePlayback) {
    const action = String(body.action || 'status').trim().toLowerCase();
    if (action !== 'play' && action !== 'status' && !ADB_KEYS.has(action)) return fail('不支持的电视音乐控制动作。');
    if (body.speakerMode !== undefined && typeof body.speakerMode !== 'boolean') return fail('speakerMode 必须为布尔值。');
    if (!homeAssistant?.isEnabled?.()) {
      return fail('Home Assistant 未启用，无法控制电视音乐。', { hint: '请先在网关配置 STACKCHAN_HA_URL 与 STACKCHAN_HA_TOKEN。' });
    }
    const targets = normalizeTvEntityOverrides(body);
    if (targets.error) return fail(targets.error);
    for (const key of ['playerEntityId', 'adbEntityId']) {
      if (body[key] !== undefined && !targets[key]) return fail(`${key} 必须是单个 Home Assistant media_player 实体 ID。`);
    }
    const explicitTarget = targets.playerEntityId || targets.adbEntityId;
    if (targets.playerEntityId && targets.adbEntityId) return fail('playerEntityId 与 adbEntityId 不能同时指定。');
    if (action !== 'play' && body.tvApp !== undefined) return fail('tvApp 只适用于 play。');
    if (action === 'status' && explicitTarget) return fail('status 返回当前会话状态，不接受目标实体。');
    if (action === 'status') return controlSpeakerMode(body.speakerMode);
    if (action === 'play') return play(body, targets, beforePlayback);
    let target = session;
    if (explicitTarget || !target) {
      const found = await discover(targets);
      if (!found.ok) return found;
      const unavailable = explicitTargetError(targets, found);
      if (unavailable) return unavailable;
      const { adbTarget, dlnaTarget } = found;
      target = targets.playerEntityId || (!adbTarget && dlnaTarget)
        ? { route: 'dlna', entityId: dlnaTarget }
        : adbTarget ? { route: 'adb', entityId: adbTarget } : null;
    }
    if (!target || target.route === 'miot') return basicMiotTransport(action, Boolean(target), beforePlayback, body.speakerMode);
    return transport(action, target, beforePlayback, body.speakerMode);
  }

  async function control(body = {}, { beforePlayback } = {}) {
    const result = await run(body, beforePlayback);
    lastError = result.ok ? null : result.error;
    return result.ok ? result : { ...result, speakerMode };
  }

  return { control, getStatus, isActive };
}
