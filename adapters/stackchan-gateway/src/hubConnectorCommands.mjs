import { MAX_HA_ENTITY_ID_LEN } from './homeAssistant.mjs';
import { phoneDiagnostics, projectPhoneResult } from './androidPhoneConnector.mjs';
import { screenReceipt } from './screenTargets.mjs';
import { validScreenDuration } from './screenDuration.mjs';

const connectorHandlers = new Map([
  ['phone_status', { method: 'phoneStatus', withPayload: true }],
  ['phone_snapshot', { method: 'phoneSnapshot', withPayload: true }],
  ['phone_screenshot', { method: 'phoneScreenshot', withPayload: true }],
  ['phone_action', { method: 'phoneAction', withPayload: true }],
  ['smart_home_status', { method: 'smartHomeStatus', wrapStatus: true }],
  ['smart_home_list', { method: 'smartHomeList', withPayload: true }],
  ['weather_get', { method: 'weatherGet', withPayload: true }],
  ['device_show_image', { method: 'showImage', withPayload: true }],
  ['screen_push', { method: 'screenPush', withPayload: true }],
  ['smart_home_control', { method: 'smartHomeControl', withPayload: true }],
  ['music_control', { method: 'musicControl', withPayload: true }],
  ['netease_status', { method: 'neteaseStatus' }],
  ['netease_qr_start', { method: 'neteaseQrStart' }],
  ['netease_qr_check', { method: 'neteaseQrCheck', withPayload: true }],
  ['netease_logout', { method: 'neteaseLogout' }],
  ['bilibili_status', { method: 'bilibiliStatus' }],
  ['bilibili_qr_start', { method: 'bilibiliQrStart' }],
  ['bilibili_qr_check', { method: 'bilibiliQrCheck', withPayload: true }],
  ['bilibili_cookie_set', { method: 'bilibiliCookieSet', withPayload: true }],
  ['bilibili_logout', { method: 'bilibiliLogout' }],
  ['music_assistant_status', { method: 'musicAssistantStatus', wrapStatus: true }],
  ['music_assistant_players', { method: 'musicAssistantPlayers' }],
  ['music_assistant_play', { method: 'musicAssistantPlay', withPayload: true }],
  ['music_assistant_control', { method: 'musicAssistantControl', withPayload: true }],
  ['tv_play_video', { method: 'tvPlayVideo', withPayload: true }],
  ['tv_capture_screen', { method: 'tvCaptureScreen', withPayload: true }],
  ['tv_remote_control', { method: 'tvRemoteControl', withPayload: true }],
]);

export const CONNECTOR_COMMAND_ACTIONS = new Set(connectorHandlers.keys());
export const SENSORY_CONNECTOR_ACTIONS = Object.freeze({
  device_take_photo: 'capture_photo',
  device_get_diagnostics: 'get_diagnostics',
});
export const SUPPORTED_CONNECTOR_COMMANDS = Object.freeze([
  ...connectorHandlers.keys(),
  'move_head', 'set_led', 'set_volume',
  ...Object.keys(SENSORY_CONNECTOR_ACTIONS),
  ...Object.values(SENSORY_CONNECTOR_ACTIONS),
]);

function truncateText(value, maxLen = 200) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, maxLen);
}

function musicTrackSummary(track) {
  if (!track) return null;
  const summary = {};
  for (const key of ['name', 'title', 'artists', 'album', 'relativePath', 'kind', 'source', 'sourcePlatform']) {
    if (typeof track[key] === 'string') summary[key] = truncateText(track[key], 160);
  }
  for (const key of ['durationMs', 'songId']) if (Number.isFinite(track[key])) summary[key] = track[key];
  if ([true, false, 'unknown'].includes(track.isOriginal)) summary.isOriginal = track.isOriginal;
  if (Array.isArray(track.sourceFailures)) {
    summary.sourceFailures = track.sourceFailures.slice(-5).map((item) => ({
      source: truncateText(item?.source, 16), reason: truncateText(item?.reason, 32),
    }));
  }
  return summary;
}

function sanitizeSmartHomeSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const blockedDomains = Array.isArray(raw.blockedDomains)
    ? raw.blockedDomains.slice(0, 20).map((d) => truncateText(String(d || ''), 48).toLowerCase()).filter(Boolean)
    : [];
  const denyCount = Number(raw.denyKeywordsCount);
  return {
    configured: Boolean(raw.configured),
    enabled: Boolean(raw.enabled),
    baseUrl: typeof raw.baseUrl === 'string' && raw.baseUrl.trim() ? truncateText(raw.baseUrl, 240) : null,
    denyKeywordsCount: Number.isFinite(denyCount) && denyCount >= 0 ? Math.floor(denyCount) : 0,
    blockedDomains,
  };
}

function sanitizeNeteaseAuthSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    enabled: Boolean(raw.enabled),
    loggedIn: Boolean(raw.loggedIn),
    nickname: truncateText(String(raw.nickname || ''), 64),
    isVip: Boolean(raw.isVip),
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? truncateText(raw.updatedAt, 40) : null,
    expiresHint: truncateText(String(raw.expiresHint || ''), 120),
  };
}

function sanitizeBilibiliAuthSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    enabled: Boolean(raw.enabled),
    loggedIn: Boolean(raw.loggedIn),
    nickname: truncateText(String(raw.nickname || ''), 64),
    isVip: Boolean(raw.isVip),
    source: truncateText(String(raw.source || ''), 16),
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? truncateText(raw.updatedAt, 40) : null,
    expiresHint: truncateText(String(raw.expiresHint || ''), 120),
    cookieFilePresent: Boolean(raw.cookieFilePresent),
  };
}

function sanitizeMusicAssistantSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    configured: Boolean(raw.configured),
    enabled: Boolean(raw.enabled),
    baseUrl: typeof raw.baseUrl === 'string' && raw.baseUrl.trim() ? truncateText(raw.baseUrl, 240) : null,
  };
}

function sanitizeYtdlpSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    enabled: Boolean(raw.enabled),
    ...(typeof raw.available === 'boolean' ? { available: raw.available } : {}),
    ...(typeof raw.bilibiliLoggedIn === 'boolean' ? { bilibiliLoggedIn: raw.bilibiliLoggedIn } : {}),
    bin: truncateText(String(raw.bin || ''), 120),
  };
}

const LISTEN_MODES = ['active', 'ambient', 'passive'];
const LISTEN_TRANSITION_REASONS = new Set([
  'conversation', 'wake_word', 'new_phase', 'voice_command', 'voice_standby',
  'active_window_expired', 'exit_active', 'quiet_lock', 'user_request', 'agent_directive',
]);

function sanitizeListenModeSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  return {
    transitionsTotal: count(raw.transitionsTotal), standbyEntries: count(raw.standbyEntries),
    activeEntries: count(raw.activeEntries), ambientExpiries: count(raw.ambientExpiries), devices: count(raw.devices),
    byMode: Object.fromEntries(LISTEN_MODES.map((mode) => [mode, count(raw.byMode?.[mode])])),
    recentTransitions: Array.isArray(raw.recentTransitions) ? raw.recentTransitions.slice(-5)
      .filter((entry) => LISTEN_MODES.includes(entry?.from) && LISTEN_MODES.includes(entry?.to))
      .map(({ at, from, to, standby, reason }) => ({
        at: count(at), from, to, standby: standby === true,
        reason: LISTEN_TRANSITION_REASONS.has(reason) ? reason : 'other',
      })) : [],
  };
}

export function buildConnectorDiagnosticsSnapshot(status) {
  const phone = phoneDiagnostics(status?.phone);
  const smartHome = sanitizeSmartHomeSummary(status?.smartHome);
  const netease = sanitizeNeteaseAuthSummary(status?.music?.netease);
  const bilibili = sanitizeBilibiliAuthSummary(status?.bilibili);
  const musicAssistant = sanitizeMusicAssistantSummary(status?.musicAssistant);
  const ytdlp = sanitizeYtdlpSummary(status?.ytdlp || status?.music?.ytdlp);
  const listenMode = sanitizeListenModeSummary(status?.listenMode);
  const { turnTrace, ambientGate, cloudConnectivity } = status || {};
  return {
    ...(turnTrace && { turnTrace: { total: turnTrace.total, byDecision: turnTrace.byDecision } }),
    ...(ambientGate && { ambientGate: { evaluated: ambientGate.evaluated, passed: ambientGate.passed,
      dropped: ambientGate.dropped, deferred: ambientGate.deferred } }),
    ...(listenMode && { listenMode }),
    ...(cloudConnectivity && { cloudConnectivity: { online: cloudConnectivity.online,
      alertActive: cloudConnectivity.alertActive, consecutiveFailures: cloudConnectivity.consecutiveFailures } }),
    ...(phone ? { phone } : {}),
    ...(smartHome ? { smartHome } : {}),
    ...(netease ? { netease } : {}),
    ...(bilibili ? { bilibili } : {}),
    ...(musicAssistant ? { musicAssistant } : {}),
    ...(ytdlp ? { ytdlp } : {}),
  };
}

export async function executeConnectorCommand(type, payload, gateway) {
  const handler = connectorHandlers.get(type);
  if (!handler) return null;
  const { method, withPayload, wrapStatus } = handler;
  if (typeof gateway[method] !== 'function') return { ok: false, error: `Gateway does not support ${method}.` };
  const result = withPayload ? gateway[method](payload) : gateway[method]();
  return wrapStatus ? { ok: true, ...result } : result;
}

export function projectConnectorCommandResult(action, result) {
  if (CONNECTOR_COMMAND_ACTIONS.has(action) && action.startsWith('phone_')) return projectPhoneResult(action, result);
  if (action === 'screen_push') return screenReceipt(result?.target, result);
  if (!CONNECTOR_COMMAND_ACTIONS.has(action) || !result || typeof result !== 'object') return {};
  if (action === 'device_show_image') {
    if (result.ok !== true) return { code: /^(IMAGE_[A-Z_]{1,48}|FIRMWARE_SCREEN_IMAGE_UNSUPPORTED)$/.test(result.code) ? result.code : 'IMAGE_DEVICE_FAILED' };
    if (result.cleared === true) return { cleared: true };
    return result.displayed === true && validScreenDuration(result.durationSec)
      ? { displayed: true, durationSec: result.durationSec } : { code: 'IMAGE_DEVICE_FAILED' };
  }
  if (action === 'weather_get') {
    const weatherFields = (raw, keys) => ({
      condition: truncateText(raw?.condition, 32), conditionZh: truncateText(raw?.conditionZh, 32),
      ...Object.fromEntries(keys.filter((key) => typeof raw?.[key] === 'number' && Number.isFinite(raw[key])).map((key) => [key, raw[key]])),
    });
    return {
      ...(['home_assistant', 'open_meteo', 'home_assistant+open_meteo'].includes(result.source) ? { source: result.source } : {}),
      ...(result.location ? { location: {
        ...Object.fromEntries(['city', 'label', 'region', 'country', 'source'].filter((key) => typeof result.location[key] === 'string')
          .map((key) => [key, truncateText(result.location[key], 60)])),
        isHome: result.location.isHome === true,
      } } : {}),
      ...(result.current ? { current: weatherFields(result.current,
        ['temperatureC', 'apparentTemperatureC', 'humidityPct', 'windSpeedKmh']) } : {}),
      ...(Array.isArray(result.forecast) ? { forecast: result.forecast.slice(0, 5).map((item) => ({
        date: truncateText(item?.date, 10), ...weatherFields(item, ['tempMinC', 'tempMaxC', 'precipitationProbabilityPct']),
      })) } : {}),
      ...(typeof result.fetchedAt === 'string' ? { fetchedAt: truncateText(result.fetchedAt, 40) } : {}),
      ...(typeof result.code === 'string' ? { code: truncateText(result.code, 64) } : {}),
    };
  }
  if (action === 'smart_home_status') {
    const summary = sanitizeSmartHomeSummary(result);
    return summary || {};
  }
  if (action === 'smart_home_list') {
    const devices = Array.isArray(result.devices) ? result.devices.slice(0, 100) : [];
    return {
      count: typeof result.count === 'number' ? result.count : devices.length,
      devices,
    };
  }
  if (action === 'smart_home_control') {
    return {
      ...(result.code ? { code: String(result.code).slice(0, 64) } : {}),
      ...(typeof result.hint === 'string' ? { hint: truncateText(result.hint, 240) } : {}),
      ...(result.state === 'unavailable' ? { state: result.state } : {}),
      ...(result.entityId ? { entityId: String(result.entityId).slice(0, MAX_HA_ENTITY_ID_LEN) } : {}),
      ...(result.route === 'adb_volume_fallback' ? { route: result.route } : {}),
      ...(result.originalEntityId ? { originalEntityId: truncateText(String(result.originalEntityId), MAX_HA_ENTITY_ID_LEN) } : {}),
      ...(result.name ? { name: String(result.name).slice(0, 120) } : {}),
      ...(result.domain ? { domain: String(result.domain).slice(0, 48) } : {}),
      ...(result.service ? { service: String(result.service).slice(0, 48) } : {}),
      ...(result.params && typeof result.params === 'object' && !Array.isArray(result.params) ? { params: result.params } : {}),
    };
  }
  if (action === 'music_control') {
    const netease = sanitizeNeteaseAuthSummary(result.netease);
    const ytdlp = sanitizeYtdlpSummary(result.ytdlp);
    return {
      ...(result.state ? { state: String(result.state).slice(0, 32) } : {}),
      ...(typeof result.active === 'boolean' ? { active: result.active } : {}),
      ...(typeof result.userPaused === 'boolean' ? { userPaused: result.userPaused } : {}),
      ...(typeof result.positionMs === 'number' ? { positionMs: result.positionMs } : {}),
      ...(typeof result.packetsSent === 'number' ? { packetsSent: result.packetsSent } : {}),
      ...(result.track !== undefined ? { track: musicTrackSummary(result.track) } : {}),
      ...(result.queue ? { queue: {
        ...Object.fromEntries(['remaining', 'total', 'autoRefillCount', 'playedCount', 'maxAutoTracks']
          .filter((key) => Number.isSafeInteger(result.queue[key])).map((key) => [key, result.queue[key]])),
        seedQuery: truncateText(result.queue.seedQuery, 120),
        lastRefillReason: truncateText(result.queue.lastRefillReason, 32),
      } } : {}),
      ...(typeof result.trackIndex === 'number' ? { trackIndex: result.trackIndex } : {}),
      ...(Array.isArray(result.tracks) ? { tracks: result.tracks.slice(0, 100) } : {}),
      ...(result.lastError !== undefined ? { lastError: result.lastError ? String(result.lastError).slice(0, 200) : null } : {}),
      ...Object.fromEntries(
        ['output', 'activeOutput', 'route', 'entityId', 'app', 'manualStepHint', 'fallbackFrom', 'hint', 'code']
          .filter((key) => typeof result[key] === 'string' && result[key])
          .map((key) => [key, truncateText(result[key], key === 'entityId' ? MAX_HA_ENTITY_ID_LEN : 240)]),
      ),
      ...(typeof result.searchSupported === 'boolean' ? { searchSupported: result.searchSupported } : {}),
      ...(result.speakerMode === null || typeof result.speakerMode === 'boolean' ? { speakerMode: result.speakerMode } : {}),
      ...(result.tv ? { tv: {
        state: truncateText(result.tv.state, 32),
        active: Boolean(result.tv.active),
        route: truncateText(result.tv.route, 16) || null,
        entityId: truncateText(result.tv.entityId, MAX_HA_ENTITY_ID_LEN) || null,
        track: result.tv.track ?? null,
        speakerMode: typeof result.tv.speakerMode === 'boolean' ? result.tv.speakerMode : null,
        lastError: truncateText(result.tv.lastError, 200) || null,
      } } : {}),
      ...(netease ? { netease } : {}),
      ...(ytdlp ? { ytdlp } : {}),
    };
  }
  if (action === 'music_assistant_status') {
    return sanitizeMusicAssistantSummary(result) || {};
  }
  if (action === 'music_assistant_players') {
    const players = Array.isArray(result.players) ? result.players.slice(0, 30) : [];
    return { players };
  }
  if (action === 'music_assistant_play') {
    return {
      ...(result.playerId ? { playerId: truncateText(String(result.playerId), 120) } : {}),
      ...(result.playerName ? { playerName: truncateText(String(result.playerName), 120) } : {}),
      ...(result.trackName ? { trackName: truncateText(String(result.trackName), 160) } : {}),
      ...(result.uri ? { uri: truncateText(String(result.uri), 240) } : {}),
    };
  }
  if (action === 'music_assistant_control') {
    return {
      ...(result.playerId ? { playerId: truncateText(String(result.playerId), 120) } : {}),
      ...(result.action ? { action: truncateText(String(result.action), 32) } : {}),
    };
  }
  if (action === 'tv_capture_screen' || action === 'tv_remote_control') {
    return {
      ...Object.fromEntries(
        ['route', 'entityId', 'code', 'hint', 'fallbackCameraHint', 'cameraFallbackHint']
          .filter((key) => typeof result[key] === 'string' && result[key])
          .map((key) => [key, truncateText(result[key], key === 'entityId' ? MAX_HA_ENTITY_ID_LEN : 240)]),
      ),
      ...(typeof result.action === 'string' ? { remoteAction: truncateText(result.action, 32) } : {}),
      ...(['adb_wakeup', 'exit_speaker_mode', 'already_on'].includes(result.wakeupMethod) ? { wakeupMethod: result.wakeupMethod } : {}),
      ...(typeof result.suspectedDrmBlank === 'boolean' ? { suspectedDrmBlank: result.suspectedDrmBlank } : {}),
      ...(Number.isInteger(result.repeat) ? { repeat: result.repeat } : {}),
    };
  }
  if (action === 'tv_play_video') {
    return {
      ...(result.route ? { route: truncateText(String(result.route), 16) } : {}),
      ...(result.entityId ? { entityId: truncateText(String(result.entityId), MAX_HA_ENTITY_ID_LEN) } : {}),
      ...(result.title ? { title: truncateText(String(result.title), 160) } : {}),
      ...(result.app ? { app: truncateText(String(result.app), 32) } : {}),
      ...(typeof result.searchSupported === 'boolean' ? { searchSupported: result.searchSupported } : {}),
      ...(result.doNotRetryOtherApps === true ? { doNotRetryOtherApps: true } : {}),
      ...(typeof result.manualStepHint === 'string' ? { manualStepHint: truncateText(result.manualStepHint, 240) } : {}),
      ...(result.fallbackFrom ? { fallbackFrom: truncateText(String(result.fallbackFrom), 240) } : {}),
      ...(result.hint ? { hint: truncateText(String(result.hint), 240) } : {}),
    };
  }
  if (action === 'netease_status' || action === 'netease_logout') {
    const auth = sanitizeNeteaseAuthSummary(result.auth);
    return auth ? { auth } : {};
  }
  if (action === 'netease_qr_start') {
    return {
      ...(result.key ? { key: String(result.key).slice(0, 128) } : {}),
      ...(typeof result.qrimg === 'string' && result.qrimg.startsWith('data:image/') ? { qrimg: result.qrimg.slice(0, 32768) } : {}),
      ...(typeof result.qrurl === 'string' ? { qrurl: result.qrurl.slice(0, 1024) } : {}),
    };
  }
  if (action === 'netease_qr_check') {
    const auth = sanitizeNeteaseAuthSummary(result.auth);
    return {
      ...(typeof result.code === 'number' ? { code: result.code } : {}),
      ...(result.status ? { status: String(result.status).slice(0, 32) } : {}),
      ...(result.message ? { message: String(result.message).slice(0, 200) } : {}),
      ...(auth ? { auth } : {}),
    };
  }
  if (action === 'bilibili_status' || action === 'bilibili_logout' || action === 'bilibili_cookie_set') {
    const auth = sanitizeBilibiliAuthSummary(result.auth);
    return auth ? { auth } : {};
  }
  if (action === 'bilibili_qr_start') {
    return {
      ...(result.key ? { key: String(result.key).slice(0, 128) } : {}),
      ...(typeof result.qrurl === 'string' ? { qrurl: result.qrurl.slice(0, 1024) } : {}),
    };
  }
  if (action === 'bilibili_qr_check') {
    const auth = sanitizeBilibiliAuthSummary(result.auth);
    return {
      ...(typeof result.code === 'number' ? { code: result.code } : {}),
      ...(result.status ? { status: String(result.status).slice(0, 32) } : {}),
      ...(result.message ? { message: String(result.message).slice(0, 200) } : {}),
      ...(auth ? { auth } : {}),
    };
  }
  return {};
}
