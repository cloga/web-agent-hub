'use strict';
const { screenPayload, screenResult } = require('./deviceScreenImage');
const { PHONE_COMMANDS, phonePayload, phoneDiagnostics, phoneResult } = require('./devicePhoneSanitizer');
const { screenPushPayload, screenPushResult } = require('./deviceScreenPush');

const CONNECTOR_COMMAND_ACTIONS = new Set([
  ...PHONE_COMMANDS,
  'smart_home_status',
  'smart_home_list',
  'weather_get',
  'device_show_image',
  'screen_push',
  'smart_home_control',
  'music_control',
  'netease_status',
  'netease_qr_start',
  'netease_qr_check',
  'netease_logout',
  'bilibili_status',
  'bilibili_qr_start',
  'bilibili_qr_check',
  'bilibili_cookie_set',
  'bilibili_logout',
  'music_assistant_status',
  'music_assistant_players',
  'music_assistant_play',
  'music_assistant_control',
  'tv_play_video',
  'tv_capture_screen',
  'tv_remote_control',
]);

const NETEASE_AUTH_MUTATION_ACTIONS = new Set([
  'netease_qr_start',
  'netease_qr_check',
  'netease_logout',
]);

const BILIBILI_AUTH_MUTATION_ACTIONS = new Set([
  'bilibili_qr_start',
  'bilibili_qr_check',
  'bilibili_cookie_set',
  'bilibili_logout',
]);

const KID_BLOCKED_SMART_HOME_DOMAINS = new Set([
  'lock',
  'alarm_control_panel',
  'siren',
  'update',
  'hassio',
  'homeassistant',
  'shell_command',
]);

const ALLOWED_MUSIC_ACTIONS = new Set(['play', 'pause', 'resume', 'next', 'prev', 'stop', 'status']);
const ALLOWED_MUSIC_SOURCES = new Set(['auto', 'netease', 'ytdlp', 'bilibili', 'youtube', 'tv']);
const ALLOWED_MUSIC_OUTPUTS = new Set(['stackchan', 'tv']);
const ALLOWED_TV_MUSIC_APPS = new Set(['xiaomi', 'qqmusic', 'netease_tv', 'kugou']);
const ALLOWED_TV_MUSIC_ROUTES = new Set(['dlna', 'adb', 'miot']);
const TV_MUSIC_SOURCE_ALIASES = new Set(['xiaomi', 'xiaomi_tv']);
const ALLOWED_MA_CONTROL_ACTIONS = new Set(['play', 'pause', 'stop', 'next', 'previous']);
const ALLOWED_TV_MODES = new Set(['auto', 'dlna', 'adb']);
const ALLOWED_TV_APPS = new Set(['xiaomi', 'mango', 'bilibili', 'tencent', 'iqiyi', 'youku', 'youtube']);
const ALLOWED_TV_SOURCES = new Set(['auto', 'ytdlp', 'bilibili', 'youtube']);
const ALLOWED_TV_ROUTES = new Set(['dlna', 'adb']);
const TV_REMOTE_ACTIONS = new Set([
  'home', 'back', 'menu', 'settings', 'up', 'down', 'left', 'right', 'ok', 'volume_up', 'volume_down',
  'mute', 'play', 'pause', 'play_pause', 'next', 'prev', 'power_on', 'power_off', 'speaker_mode_on', 'speaker_mode_off',
]);
const REPEATABLE_TV_ACTIONS = new Set(['up', 'down', 'left', 'right', 'volume_up', 'volume_down']);
const TV_CAPTURE_PAYLOAD_KEYS = new Set(['sessionId', 'adbEntityId']);
const TV_REMOTE_PAYLOAD_KEYS = new Set(['action', 'repeat', 'adbEntityId']);
const TV_CONTROL_ROUTES = new Set(['ha_androidtv', 'xiaomi_home']);
const BLOCKED_KEYS = new Set(['token', 'secret', 'password', 'authorization', 'cookie', 'apikey', '__proto__', 'constructor', 'prototype']);
const SAFE_ACTION_RE = /^[a-z0-9_]{1,48}$/;
const SAFE_DEVICE_ID_RE = /^[a-zA-Z0-9_.:-]{1,80}$/;
const SAFE_MEDIA_PLAYER_ID_RE = /^media_player\.[a-z0-9_]+$/;
const MAX_CONNECTOR_RESULT_BYTES = 48 * 1024;
const MAX_HA_ENTITY_ID_LEN = 255;

function sanitizeSupportedCommands(raw) {
  if (!Array.isArray(raw)) return undefined;
  const commands = new Set();
  for (const command of raw) {
    if (typeof command !== 'string' || !SAFE_ACTION_RE.test(command) || BLOCKED_KEYS.has(command)) continue;
    commands.add(command);
    if (commands.size === 64) break;
  }
  return commands.size > 0 || raw.length === 0 ? [...commands] : undefined;
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cleanText(raw, maxLen = 120) {
  return typeof raw === 'string' ? raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, maxLen) : '';
}

function sanitizeIso(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function sanitizeHttpUrl(raw, { maxLen = 1024, stripQuery = false } = {}) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    if (stripQuery) {
      parsed.search = '';
      parsed.hash = '';
      const pathname = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
      return `${parsed.protocol}//${parsed.host}${pathname}`;
    }
    return parsed.href.slice(0, maxLen);
  } catch {
    return '';
  }
}

function sanitizeSmartHomeDiagnostics(raw) {
  if (!isPlainObject(raw)) return null;
  const baseUrl = raw.baseUrl ? sanitizeHttpUrl(raw.baseUrl, { maxLen: 240, stripQuery: true }) : '';
  const denyCount = Number(raw.denyKeywordsCount);
  const blockedDomains = Array.isArray(raw.blockedDomains)
    ? raw.blockedDomains.slice(0, 20).map((d) => cleanText(d, 48).toLowerCase()).filter(Boolean)
    : [];
  return {
    configured: Boolean(raw.configured),
    enabled: Boolean(raw.enabled),
    baseUrl: baseUrl || null,
    denyKeywordsCount: Number.isFinite(denyCount) && denyCount >= 0 ? Math.min(1000, Math.floor(denyCount)) : 0,
    blockedDomains,
  };
}

function sanitizeNeteaseDiagnostics(raw) {
  if (!isPlainObject(raw)) return null;
  return {
    enabled: Boolean(raw.enabled),
    loggedIn: Boolean(raw.loggedIn),
    nickname: cleanText(raw.nickname, 64),
    isVip: Boolean(raw.isVip),
    updatedAt: sanitizeIso(raw.updatedAt) || null,
    expiresHint: cleanText(raw.expiresHint, 120),
  };
}

function sanitizeBilibiliDiagnostics(raw) {
  if (!isPlainObject(raw)) return null;
  return {
    enabled: Boolean(raw.enabled),
    loggedIn: Boolean(raw.loggedIn),
    nickname: cleanText(raw.nickname, 64),
    isVip: Boolean(raw.isVip),
    source: cleanText(raw.source, 16),
    updatedAt: sanitizeIso(raw.updatedAt) || null,
    expiresHint: cleanText(raw.expiresHint, 120),
    cookieFilePresent: Boolean(raw.cookieFilePresent),
  };
}

function sanitizeMusicAssistantDiagnostics(raw) {
  if (!isPlainObject(raw)) return null;
  const baseUrl = raw.baseUrl ? sanitizeHttpUrl(raw.baseUrl, { maxLen: 240, stripQuery: true }) : '';
  return {
    configured: Boolean(raw.configured),
    enabled: Boolean(raw.enabled),
    baseUrl: baseUrl || null,
  };
}

function sanitizeYtdlpDiagnostics(raw) {
  if (!isPlainObject(raw)) return null;
  return {
    enabled: Boolean(raw.enabled),
    ...(typeof raw.available === 'boolean' ? { available: raw.available } : {}),
    ...(typeof raw.bilibiliLoggedIn === 'boolean' ? { bilibiliLoggedIn: raw.bilibiliLoggedIn } : {}),
    bin: cleanText(raw.bin, 120),
  };
}

function sanitizeConnectorDiagnostics(raw) {
  if (!isPlainObject(raw)) return {};
  const phone = phoneDiagnostics(raw.phone);
  const smartHome = sanitizeSmartHomeDiagnostics(raw.smartHome);
  const netease = sanitizeNeteaseDiagnostics(raw.netease);
  const bilibili = sanitizeBilibiliDiagnostics(raw.bilibili);
  const musicAssistant = sanitizeMusicAssistantDiagnostics(raw.musicAssistant);
  const ytdlp = sanitizeYtdlpDiagnostics(raw.ytdlp);
  return {
    ...(phone ? { phone } : {}),
    ...(smartHome ? { smartHome } : {}),
    ...(netease ? { netease } : {}),
    ...(bilibili ? { bilibili } : {}),
    ...(musicAssistant ? { musicAssistant } : {}),
    ...(ytdlp ? { ytdlp } : {}),
  };
}

function sanitizePrimitiveMap(raw, maxKeys = 8) {
  if (!isPlainObject(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (Object.keys(out).length >= maxKeys) break;
    const key = cleanText(k, 48);
    if (!key || BLOCKED_KEYS.has(key.toLowerCase())) continue;
    if (typeof v === 'string') out[key] = cleanText(v, 80);
    else if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) out[key] = v;
  }
  return out;
}

function sanitizeConnectorCommandPayload(action, out, rawPayload) {
  if (PHONE_COMMANDS.includes(action)) return phonePayload(action, rawPayload);
  const src = isPlainObject(rawPayload) ? rawPayload : {};
  if (action === 'device_show_image') return screenPayload(src);
  if (action === 'screen_push') return screenPushPayload(src);
  if (action === 'weather_get') {
    if (Object.keys(src).some((key) => !['city', 'days', 'relayId'].includes(key))) {
      return { ok: false, error: 'weather_get only accepts city, days and relayId.' };
    }
    const clean = { days: src.days === undefined ? 3 : src.days };
    if (!Number.isInteger(clean.days) || clean.days < 1 || clean.days > 5) return { ok: false, error: 'days must be an integer between 1 and 5.' };
    if (src.city !== undefined) {
      if (typeof src.city !== 'string') return { ok: false, error: 'city must be a city name.' };
      clean.city = src.city.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim().slice(0, 60);
      if (!clean.city) return { ok: false, error: 'city must be a city name.' };
    }
    if (src.relayId !== undefined) {
      if (typeof src.relayId !== 'string' || !SAFE_DEVICE_ID_RE.test(src.relayId.trim())) return { ok: false, error: 'Invalid relayId.' };
      clean.relayId = src.relayId.trim();
    }
    return { ok: true, payload: clean };
  }
  if (
    action === 'smart_home_status'
    || action === 'netease_status'
    || action === 'netease_qr_start'
    || action === 'netease_logout'
    || action === 'bilibili_status'
    || action === 'bilibili_qr_start'
    || action === 'bilibili_logout'
    || action === 'music_assistant_status'
    || action === 'music_assistant_players'
  ) {
    const clean = {};
    if (typeof src.relayId === 'string' && SAFE_DEVICE_ID_RE.test(src.relayId.trim())) clean.relayId = src.relayId.trim();
    return { ok: true, payload: clean };
  }
  if (action === 'smart_home_list') {
    const clean = {};
    if (typeof src.relayId === 'string' && SAFE_DEVICE_ID_RE.test(src.relayId.trim())) clean.relayId = src.relayId.trim();
    if (src.domain !== undefined) clean.domain = cleanText(src.domain, 48).toLowerCase();
    if (src.query !== undefined) clean.query = cleanText(src.query, 120);
    if (typeof src.includeSensors === 'boolean') clean.includeSensors = src.includeSensors;
    if (src.limit !== undefined && src.limit !== null && src.limit !== '') {
      const limit = Number(src.limit);
      if (!Number.isFinite(limit) || limit < 1 || limit > 100) {
        return { ok: false, error: 'limit must be an integer between 1 and 100.' };
      }
      clean.limit = Math.floor(limit);
    }
    return { ok: true, payload: clean };
  }
  if (action === 'smart_home_control') {
    const clean = {};
    if (typeof src.relayId === 'string' && SAFE_DEVICE_ID_RE.test(src.relayId.trim())) clean.relayId = src.relayId.trim();
    const entityId = cleanText(src.entityId, MAX_HA_ENTITY_ID_LEN).toLowerCase();
    const query = cleanText(src.query, 120);
    if (!entityId && !query) return { ok: false, error: 'smart_home_control requires entityId or query.' };
    const ctrlAction = cleanText(src.action, 48).toLowerCase();
    if (!ctrlAction || !SAFE_ACTION_RE.test(ctrlAction)) {
      return { ok: false, error: 'smart_home_control requires a valid action.' };
    }
    if (entityId) clean.entityId = entityId;
    if (query) clean.query = query;
    if (src.domain !== undefined && src.domain !== '') clean.domain = cleanText(src.domain, 48).toLowerCase();
    clean.action = ctrlAction;
    if (src.params !== undefined) {
      if (!isPlainObject(src.params)) return { ok: false, error: 'params must be an object.' };
      clean.params = sanitizePrimitiveMap(src.params, 8);
    }
    return { ok: true, payload: clean };
  }
  if (action === 'music_control') {
    const clean = {};
    if (typeof src.relayId === 'string' && SAFE_DEVICE_ID_RE.test(src.relayId.trim())) clean.relayId = src.relayId.trim();
    const musicAction = cleanText(src.action || 'status', 32).toLowerCase();
    if (!ALLOWED_MUSIC_ACTIONS.has(musicAction)) {
      return { ok: false, error: 'music_control action must be one of: play, pause, resume, next, prev, stop, status.' };
    }
    clean.action = musicAction;
    if (src.query !== undefined && src.query !== '') clean.query = cleanText(src.query, 512);
    if (src.source !== undefined && src.source !== '') {
      const musicSource = cleanText(src.source, 32).toLowerCase();
      clean.source = TV_MUSIC_SOURCE_ALIASES.has(musicSource) ? 'tv' : musicSource;
      if (!ALLOWED_MUSIC_SOURCES.has(clean.source)) {
        return { ok: false, error: `music_control source must be one of: ${[...ALLOWED_MUSIC_SOURCES].join(', ')}.` };
      }
    }
    if (src.output !== undefined) {
      const output = cleanText(src.output, 16).toLowerCase();
      if (!ALLOWED_MUSIC_OUTPUTS.has(output)) return { ok: false, error: 'Invalid music_control output.' };
      clean.output = output;
    }
    if (src.speakerMode !== undefined) {
      if (typeof src.speakerMode !== 'boolean') return { ok: false, error: 'speakerMode must be a boolean.' };
      clean.speakerMode = src.speakerMode;
    }
    if (src.tvApp !== undefined) {
      const app = cleanText(src.tvApp, 32).toLowerCase();
      if (!ALLOWED_TV_MUSIC_APPS.has(app)) return { ok: false, error: 'Invalid music_control tvApp.' };
      clean.tvApp = app;
    }
    for (const key of ['playerEntityId', 'adbEntityId']) {
      if (src[key] === undefined) continue;
      const id = typeof src[key] === 'string' ? src[key].trim().toLowerCase() : '';
      if (id.length > MAX_HA_ENTITY_ID_LEN || !SAFE_MEDIA_PLAYER_ID_RE.test(id)) {
        return { ok: false, error: `${key} must be a single media_player entity ID.` };
      }
      clean[key] = id;
    }
    if (clean.output === 'stackchan' && (clean.source === 'tv' || clean.speakerMode !== undefined)) {
      return { ok: false, error: "A native TV source or speakerMode is incompatible with output='stackchan'." };
    }
    const tvParam = ['tvApp', 'playerEntityId', 'adbEntityId'].find((key) => clean[key] !== undefined);
    if (clean.output !== 'tv' && clean.source !== 'tv' && tvParam) {
      return { ok: false, error: `${tvParam} requires output='tv' or a native TV source.` };
    }
    if (src.track !== undefined && src.track !== '') clean.track = cleanText(src.track, 200);
    if (src.trackName !== undefined && src.trackName !== '') clean.trackName = cleanText(src.trackName, 120);
    if (src.songId !== undefined && src.songId !== null && String(src.songId).trim() !== '') {
      const songId = Number(src.songId);
      if (!Number.isInteger(songId) || songId <= 0) return { ok: false, error: 'songId must be a positive integer.' };
      clean.songId = songId;
    }
    if (src.url !== undefined && src.url !== '') {
      const url = sanitizeHttpUrl(src.url, { maxLen: 1024, stripQuery: false });
      if (!url) return { ok: false, error: 'Invalid url.' };
      clean.url = url;
    }
    if (src.index !== undefined && src.index !== null && String(src.index).trim() !== '') {
      const idx = Number(src.index);
      if (!Number.isInteger(idx) || idx < 0 || idx > 10000) return { ok: false, error: 'index must be a non-negative integer.' };
      clean.index = idx;
    }
    if (src.seekSec !== undefined && src.seekSec !== null && String(src.seekSec).trim() !== '') {
      const seek = Number(src.seekSec);
      if (!Number.isFinite(seek) || seek < 0 || seek > 86400) return { ok: false, error: 'seekSec must be between 0 and 86400.' };
      clean.seekSec = Math.round(seek * 100) / 100;
    }
    if (src.deviceId !== undefined && src.deviceId !== '') {
      const devId = cleanText(src.deviceId, 80);
      if (!SAFE_DEVICE_ID_RE.test(devId)) return { ok: false, error: 'Invalid deviceId.' };
      clean.deviceId = devId;
    }
    return { ok: true, payload: clean };
  }
  if (action === 'netease_qr_check' || action === 'bilibili_qr_check') {
    const clean = {};
    if (typeof src.relayId === 'string' && SAFE_DEVICE_ID_RE.test(src.relayId.trim())) clean.relayId = src.relayId.trim();
    const key = cleanText(src.key, 128);
    if (!key) return { ok: false, error: `${action} requires key.` };
    clean.key = key;
    return { ok: true, payload: clean };
  }
  if (action === 'bilibili_cookie_set') {
    const clean = {};
    if (typeof src.relayId === 'string' && SAFE_DEVICE_ID_RE.test(src.relayId.trim())) clean.relayId = src.relayId.trim();
    if (typeof src.cookieText !== 'string') return { ok: false, error: 'bilibili_cookie_set requires cookieText.' };
    const text = src.cookieText.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim();
    if (!text) return { ok: false, error: 'bilibili_cookie_set requires non-empty cookieText.' };
    if (Buffer.byteLength(text, 'utf8') > 16 * 1024) {
      return { ok: false, error: 'cookieText exceeds 16KB limit.' };
    }
    clean.cookieText = text;
    return { ok: true, payload: clean };
  }
  if (action === 'music_assistant_play') {
    const clean = {};
    if (typeof src.relayId === 'string' && SAFE_DEVICE_ID_RE.test(src.relayId.trim())) clean.relayId = src.relayId.trim();
    const query = cleanText(src.query, 160);
    const uri = cleanText(src.uri, 240);
    if (!query && !uri) return { ok: false, error: 'music_assistant_play requires query or uri.' };
    if (query) clean.query = query;
    if (uri) clean.uri = uri;
    if (src.playerId !== undefined && src.playerId !== '') {
      const playerId = cleanText(src.playerId, 120);
      if (playerId) clean.playerId = playerId;
    }
    return { ok: true, payload: clean };
  }
  if (action === 'music_assistant_control') {
    const clean = {};
    if (typeof src.relayId === 'string' && SAFE_DEVICE_ID_RE.test(src.relayId.trim())) clean.relayId = src.relayId.trim();
    const playerId = cleanText(src.playerId, 120);
    if (!playerId) return { ok: false, error: 'music_assistant_control requires playerId.' };
    const maAction = cleanText(src.action, 32).toLowerCase();
    if (!ALLOWED_MA_CONTROL_ACTIONS.has(maAction)) {
      return { ok: false, error: 'music_assistant_control action must be one of: play, pause, stop, next, previous.' };
    }
    clean.playerId = playerId;
    clean.action = maAction;
    return { ok: true, payload: clean };
  }
  if (action === 'tv_capture_screen' || action === 'tv_remote_control') {
    const capture = action === 'tv_capture_screen';
    const keys = capture ? TV_CAPTURE_PAYLOAD_KEYS : TV_REMOTE_PAYLOAD_KEYS;
    if (Object.keys(src).some((key) => !keys.has(key))) return { ok: false, error: 'Unexpected TV command parameter.' };
    const clean = {};
    if (src.adbEntityId !== undefined) {
      const id = typeof src.adbEntityId === 'string' ? src.adbEntityId.trim().toLowerCase() : '';
      if (id.length > MAX_HA_ENTITY_ID_LEN || !SAFE_MEDIA_PLAYER_ID_RE.test(id)) {
        return { ok: false, error: 'Invalid adbEntityId.' };
      }
      clean.adbEntityId = id;
    }
    if (capture) {
      if (typeof src.sessionId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,120}$/.test(src.sessionId)
        || src.sessionId !== src.sessionId.trim() || src.sessionId === '.' || src.sessionId === '..') {
        return { ok: false, error: 'tv_capture_screen requires an authorized sessionId.' };
      }
      return { ok: true, payload: { ...clean, sessionId: src.sessionId } };
    }
    if (!TV_REMOTE_ACTIONS.has(src.action)) return { ok: false, error: 'Invalid tv_remote_control action.' };
    if (clean.adbEntityId && src.action.startsWith('speaker_mode_')) {
      return { ok: false, error: 'Speaker mode uses Xiaomi Home, not adbEntityId.' };
    }
    const repeat = src.repeat === undefined ? 1 : src.repeat;
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > 5 || (repeat !== 1 && !REPEATABLE_TV_ACTIONS.has(src.action))) {
      return { ok: false, error: 'repeat must be an integer from 1 to 5; only direction and volume keys can repeat.' };
    }
    return { ok: true, payload: { ...clean, action: src.action, repeat } };
  }
  if (action === 'tv_play_video') {
    const clean = {};
    if (typeof src.relayId === 'string' && SAFE_DEVICE_ID_RE.test(src.relayId.trim())) clean.relayId = src.relayId.trim();
    const query = cleanText(src.query, 512);
    const url = src.url !== undefined && src.url !== '' ? sanitizeHttpUrl(src.url, { maxLen: 1024, stripQuery: false }) : '';
    if (src.url !== undefined && src.url !== '' && !url) {
      return { ok: false, error: 'Invalid url.' };
    }
    let app = '';
    if (src.app !== undefined && src.app !== '') {
      app = cleanText(src.app, 32).toLowerCase();
      if (!ALLOWED_TV_APPS.has(app)) {
        return { ok: false, error: `tv_play_video app must be one of: ${[...ALLOWED_TV_APPS].join(', ')}.` };
      }
    }
    if (!query && !url && !app) {
      return { ok: false, error: 'tv_play_video requires query, url, or app.' };
    }
    if (query) clean.query = query;
    if (url) clean.url = url;
    if (app) clean.app = app;
    if (src.mode !== undefined && src.mode !== '') {
      const mode = cleanText(src.mode, 16).toLowerCase();
      if (!ALLOWED_TV_MODES.has(mode)) {
        return { ok: false, error: 'tv_play_video mode must be one of: auto, dlna, adb.' };
      }
      clean.mode = mode;
    }
    if (src.source !== undefined && src.source !== '') {
      const tvSource = cleanText(src.source, 32).toLowerCase();
      if (!ALLOWED_TV_SOURCES.has(tvSource)) {
        return { ok: false, error: 'tv_play_video source must be one of: auto, ytdlp, bilibili, youtube.' };
      }
      clean.source = tvSource;
    }
    if (src.playerEntityId !== undefined && src.playerEntityId !== '') {
      const playerEntityId = cleanText(src.playerEntityId, MAX_HA_ENTITY_ID_LEN).toLowerCase();
      if (playerEntityId) clean.playerEntityId = playerEntityId;
    }
    if (src.adbEntityId !== undefined && src.adbEntityId !== '') {
      const adbEntityId = cleanText(src.adbEntityId, MAX_HA_ENTITY_ID_LEN).toLowerCase();
      if (adbEntityId) clean.adbEntityId = adbEntityId;
    }
    return { ok: true, payload: clean };
  }
  return { ok: true, payload: out };
}

function sanitizeSmartHomeDeviceItem(raw) {
  if (!isPlainObject(raw)) return null;
  const entityId = cleanText(raw.entityId, MAX_HA_ENTITY_ID_LEN);
  if (!entityId) return null;
  const item = {
    entityId,
    domain: cleanText(raw.domain, 48).toLowerCase(),
    name: cleanText(raw.name, 120) || entityId,
    state: cleanText(raw.state, 64) || 'unknown',
    protected: Boolean(raw.protected),
  };
  if (typeof raw.unit === 'string' && raw.unit.trim()) item.unit = cleanText(raw.unit, 24);
  if (typeof raw.temperatureUnit === 'string') item.temperatureUnit = cleanText(raw.temperatureUnit, 24);
  for (const numKey of ['currentTemperature', 'targetTemperature', 'temperature', 'temperatureC', 'humidity', 'brightnessPct', 'position']) {
    if (item.domain === 'weather' && numKey === 'targetTemperature') continue;
    if (typeof raw[numKey] === 'number' && Number.isFinite(raw[numKey])) item[numKey] = raw[numKey];
  }
  return item;
}

function sanitizeMusicTrack(track) {
  if (!isPlainObject(track)) return track === null ? null : undefined;
  return {
    kind: cleanText(track.kind, 24),
    name: cleanText(track.name, 160),
    ...(track.source ? { source: cleanText(track.source, 32) } : {}),
    ...(Number.isInteger(track.songId) ? { songId: track.songId } : {}),
    ...(track.relativePath ? { relativePath: cleanText(track.relativePath, 160) } : {}),
  };
}

function sanitizeTvMusicFields(raw) {
  const track = sanitizeMusicTrack(raw.track);
  return {
    ...(raw.state ? { state: cleanText(raw.state, 32) } : {}),
    ...(typeof raw.active === 'boolean' ? { active: raw.active } : {}),
    ...(track !== undefined ? { track } : {}),
    ...(raw.lastError !== undefined ? { lastError: raw.lastError ? cleanText(raw.lastError, 200) : null } : {}),
    ...(raw.route === null || ALLOWED_TV_MUSIC_ROUTES.has(raw.route) ? { route: raw.route } : {}),
    ...(raw.entityId === null || typeof raw.entityId === 'string' ? { entityId: raw.entityId === null ? null : cleanText(raw.entityId, MAX_HA_ENTITY_ID_LEN) } : {}),
    ...(raw.speakerMode === null || typeof raw.speakerMode === 'boolean' ? { speakerMode: raw.speakerMode } : {}),
  };
}

function sanitizeConnectorResultFields(action, inner) {
  if (!CONNECTOR_COMMAND_ACTIONS.has(action) || !isPlainObject(inner)) return {};
  if (PHONE_COMMANDS.includes(action)) return phoneResult(action, inner);
  if (action === 'device_show_image') return screenResult(inner);
  if (action === 'screen_push') return screenPushResult(inner);
  let out = {};
  if (action === 'smart_home_status') {
    out = sanitizeSmartHomeDiagnostics(inner) || {};
  } else if (action === 'weather_get') {
    const weatherFields = (raw, keys) => ({
      condition: cleanText(raw?.condition, 32), conditionZh: cleanText(raw?.conditionZh, 32),
      ...Object.fromEntries(keys.filter((key) => typeof raw?.[key] === 'number' && Number.isFinite(raw[key])).map((key) => [key, raw[key]])),
    });
    out = {
      ...(['home_assistant', 'open_meteo', 'home_assistant+open_meteo'].includes(inner.source) ? { source: inner.source } : {}),
      ...(isPlainObject(inner.location) ? { location: {
        ...Object.fromEntries(['city', 'label', 'region', 'country', 'source'].filter((key) => typeof inner.location[key] === 'string')
          .map((key) => [key, cleanText(inner.location[key], 60)])),
        isHome: inner.location.isHome === true,
      } } : {}),
      ...(isPlainObject(inner.current) ? { current: weatherFields(inner.current,
        ['temperatureC', 'apparentTemperatureC', 'humidityPct', 'windSpeedKmh']) } : {}),
      ...(Array.isArray(inner.forecast) ? { forecast: inner.forecast.slice(0, 5).filter(isPlainObject).map((item) => ({
        date: cleanText(item.date, 10), ...weatherFields(item, ['tempMinC', 'tempMaxC', 'precipitationProbabilityPct']),
      })) } : {}),
      ...(typeof inner.fetchedAt === 'string' ? { fetchedAt: cleanText(inner.fetchedAt, 40) } : {}),
      ...(typeof inner.code === 'string' ? { code: cleanText(inner.code, 64) } : {}),
    };
  } else if (action === 'smart_home_list') {
    const devices = Array.isArray(inner.devices)
      ? inner.devices.slice(0, 100).map(sanitizeSmartHomeDeviceItem).filter(Boolean)
      : [];
    const count = Number.isInteger(inner.count) && inner.count >= 0 ? inner.count : devices.length;
    out = { count, devices };
  } else if (action === 'smart_home_control') {
    out = {
      ...(typeof inner.code === 'string' && inner.code ? { code: cleanText(inner.code, 64) } : {}),
      ...(typeof inner.hint === 'string' && inner.hint ? { hint: cleanText(inner.hint, 240) } : {}),
      ...(inner.state === 'unavailable' ? { state: inner.state } : {}),
      ...(typeof inner.entityId === 'string' && inner.entityId ? { entityId: cleanText(inner.entityId, MAX_HA_ENTITY_ID_LEN) } : {}),
      ...(inner.route === 'adb_volume_fallback' ? { route: inner.route } : {}),
      ...(typeof inner.originalEntityId === 'string' && inner.originalEntityId ? { originalEntityId: cleanText(inner.originalEntityId, MAX_HA_ENTITY_ID_LEN) } : {}),
      ...(typeof inner.name === 'string' && inner.name ? { name: cleanText(inner.name, 120) } : {}),
      ...(typeof inner.domain === 'string' && inner.domain ? { domain: cleanText(inner.domain, 48) } : {}),
      ...(typeof inner.service === 'string' && inner.service ? { service: cleanText(inner.service, 48) } : {}),
      ...(isPlainObject(inner.params) ? { params: sanitizePrimitiveMap(inner.params, 8) } : {}),
    };
  } else if (action === 'music_control') {
    const netease = sanitizeNeteaseDiagnostics(inner.netease);
    const ytdlp = sanitizeYtdlpDiagnostics(inner.ytdlp);
    const tracks = Array.isArray(inner.tracks)
      ? inner.tracks.slice(0, 100).filter(isPlainObject).map((t) => ({
        ...(Number.isInteger(t.index) ? { index: t.index } : {}),
        name: cleanText(t.name, 120),
        ...(t.relativePath ? { relativePath: cleanText(t.relativePath, 160) } : {}),
      })).filter((t) => t.name)
      : undefined;
    out = {
      ...sanitizeTvMusicFields(inner),
      ...(typeof inner.userPaused === 'boolean' ? { userPaused: inner.userPaused } : {}),
      ...(typeof inner.positionMs === 'number' && Number.isFinite(inner.positionMs) ? { positionMs: Math.max(0, Math.round(inner.positionMs)) } : {}),
      ...(typeof inner.packetsSent === 'number' && Number.isFinite(inner.packetsSent) ? { packetsSent: Math.max(0, Math.round(inner.packetsSent)) } : {}),
      ...(typeof inner.trackIndex === 'number' && Number.isFinite(inner.trackIndex) ? { trackIndex: Math.floor(inner.trackIndex) } : {}),
      ...(tracks !== undefined ? { tracks } : {}),
      ...(ALLOWED_MUSIC_OUTPUTS.has(inner.output) ? { output: inner.output } : {}),
      ...(inner.activeOutput === 'idle' || ALLOWED_MUSIC_OUTPUTS.has(inner.activeOutput) ? { activeOutput: inner.activeOutput } : {}),
      ...(isPlainObject(inner.tv) ? { tv: sanitizeTvMusicFields(inner.tv) } : {}),
      ...(ALLOWED_TV_MUSIC_APPS.has(inner.app) ? { app: inner.app } : {}),
      ...(typeof inner.searchSupported === 'boolean' ? { searchSupported: inner.searchSupported } : {}),
      ...(inner.fallbackFrom === 'adb' ? { fallbackFrom: inner.fallbackFrom } : {}),
      ...Object.fromEntries(['manualStepHint', 'hint', 'code'].filter((key) => typeof inner[key] === 'string').map((key) => [key, cleanText(inner[key], 240)])),
      ...(netease ? { netease } : {}),
      ...(ytdlp ? { ytdlp } : {}),
    };
  } else if (action === 'music_assistant_status') {
    out = sanitizeMusicAssistantDiagnostics(inner) || {};
  } else if (action === 'music_assistant_players') {
    const players = Array.isArray(inner.players)
      ? inner.players.slice(0, 30).filter(isPlainObject).map((p) => {
        const playerId = cleanText(p.playerId, 120);
        if (!playerId) return null;
        const vol = typeof p.volume === 'number' && Number.isFinite(p.volume)
          ? Math.max(0, Math.min(100, Math.round(p.volume)))
          : null;
        return {
          playerId,
          name: cleanText(p.name, 120) || playerId,
          state: cleanText(p.state, 32).toLowerCase() || 'idle',
          available: Boolean(p.available),
          volume: vol,
        };
      }).filter(Boolean)
      : [];
    out = { players };
  } else if (action === 'music_assistant_play') {
    out = {
      ...(inner.playerId ? { playerId: cleanText(inner.playerId, 120) } : {}),
      ...(inner.playerName ? { playerName: cleanText(inner.playerName, 120) } : {}),
      ...(inner.trackName ? { trackName: cleanText(inner.trackName, 160) } : {}),
      ...(inner.uri ? { uri: cleanText(inner.uri, 240) } : {}),
    };
  } else if (action === 'music_assistant_control') {
    const maAction = cleanText(inner.action, 32).toLowerCase();
    out = {
      ...(inner.playerId ? { playerId: cleanText(inner.playerId, 120) } : {}),
      ...(ALLOWED_MA_CONTROL_ACTIONS.has(maAction) ? { action: maAction } : {}),
    };
  } else if (action === 'tv_capture_screen' || action === 'tv_remote_control') {
    out = {
      ...(TV_CONTROL_ROUTES.has(inner.route) ? { route: inner.route } : {}),
      ...(inner.entityId ? { entityId: cleanText(inner.entityId, MAX_HA_ENTITY_ID_LEN) } : {}),
      ...(TV_REMOTE_ACTIONS.has(inner.remoteAction) ? { remoteAction: inner.remoteAction } : {}),
      ...(['adb_wakeup', 'exit_speaker_mode', 'already_on'].includes(inner.wakeupMethod) ? { wakeupMethod: inner.wakeupMethod } : {}),
      ...(Number.isInteger(inner.repeat) && inner.repeat >= 1 && inner.repeat <= 5 ? { repeat: inner.repeat } : {}),
      ...(typeof inner.suspectedDrmBlank === 'boolean' ? { suspectedDrmBlank: inner.suspectedDrmBlank } : {}),
      ...Object.fromEntries(['code', 'hint', 'fallbackCameraHint', 'cameraFallbackHint']
        .filter((key) => typeof inner[key] === 'string').map((key) => [key, cleanText(inner[key], 240)])),
    };
  } else if (action === 'tv_play_video') {
    const route = cleanText(inner.route, 16).toLowerCase();
    const app = cleanText(inner.app, 32).toLowerCase();
    out = {
      ...(ALLOWED_TV_ROUTES.has(route) ? { route } : {}),
      ...(inner.entityId ? { entityId: cleanText(inner.entityId, MAX_HA_ENTITY_ID_LEN) } : {}),
      ...(inner.title ? { title: cleanText(inner.title, 160) } : {}),
      ...(ALLOWED_TV_APPS.has(app) ? { app } : {}),
      ...(typeof inner.searchSupported === 'boolean' ? { searchSupported: inner.searchSupported } : {}),
      ...(inner.doNotRetryOtherApps === true ? { doNotRetryOtherApps: true } : {}),
      ...(typeof inner.manualStepHint === 'string' ? { manualStepHint: cleanText(inner.manualStepHint, 240) } : {}),
      ...(inner.fallbackFrom ? { fallbackFrom: cleanText(inner.fallbackFrom, 240) } : {}),
      ...(inner.hint ? { hint: cleanText(inner.hint, 240) } : {}),
    };
  } else if (action === 'netease_status' || action === 'netease_logout') {
    const auth = sanitizeNeteaseDiagnostics(inner.auth);
    out = auth ? { auth } : {};
  } else if (action === 'netease_qr_start') {
    const qrimg = typeof inner.qrimg === 'string' && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(inner.qrimg)
      ? inner.qrimg.slice(0, 32768)
      : '';
    const qrurl = typeof inner.qrurl === 'string' ? sanitizeHttpUrl(inner.qrurl, { maxLen: 1024, stripQuery: false }) : '';
    out = {
      ...(inner.key ? { key: cleanText(inner.key, 128) } : {}),
      ...(qrimg ? { qrimg } : {}),
      ...(qrurl ? { qrurl } : {}),
    };
  } else if (action === 'netease_qr_check') {
    const auth = sanitizeNeteaseDiagnostics(inner.auth);
    out = {
      ...(typeof inner.code === 'number' && Number.isFinite(inner.code) ? { code: Math.floor(inner.code) } : {}),
      ...(inner.status ? { status: cleanText(inner.status, 32) } : {}),
      ...(inner.message ? { message: cleanText(inner.message, 200) } : {}),
      ...(auth ? { auth } : {}),
    };
  } else if (action === 'bilibili_status' || action === 'bilibili_logout' || action === 'bilibili_cookie_set') {
    const auth = sanitizeBilibiliDiagnostics(inner.auth);
    out = auth ? { auth } : {};
  } else if (action === 'bilibili_qr_start') {
    const qrurl = typeof inner.qrurl === 'string' ? sanitizeHttpUrl(inner.qrurl, { maxLen: 1024, stripQuery: false }) : '';
    out = {
      ...(inner.key ? { key: cleanText(inner.key, 128) } : {}),
      ...(qrurl ? { qrurl } : {}),
    };
  } else if (action === 'bilibili_qr_check') {
    const auth = sanitizeBilibiliDiagnostics(inner.auth);
    out = {
      ...(typeof inner.code === 'number' && Number.isFinite(inner.code) ? { code: Math.floor(inner.code) } : {}),
      ...(inner.status ? { status: cleanText(inner.status, 32) } : {}),
      ...(inner.message ? { message: cleanText(inner.message, 200) } : {}),
      ...(auth ? { auth } : {}),
    };
  }
  try {
    if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_CONNECTOR_RESULT_BYTES) {
      if (Array.isArray(out.devices)) out.devices = out.devices.slice(0, 30);
      if (Array.isArray(out.tracks)) out.tracks = out.tracks.slice(0, 30);
      out.truncated = true;
    }
  } catch {
    return {};
  }
  return out;
}

function isKidBlockedSmartHomeControl(payload) {
  if (!isPlainObject(payload)) return true;
  const domain = cleanText(payload.domain, 48).toLowerCase();
  const entityId = cleanText(payload.entityId, MAX_HA_ENTITY_ID_LEN).toLowerCase();
  const dot = entityId.indexOf('.');
  const entityDomain = dot > 0 ? entityId.slice(0, dot) : '';
  // Fail closed for kid role: must specify either a valid entityId or explicit domain (no unscoped query-only bypass).
  if (!domain && !entityDomain) return true;
  if (domain && KID_BLOCKED_SMART_HOME_DOMAINS.has(domain)) return true;
  if (entityDomain && KID_BLOCKED_SMART_HOME_DOMAINS.has(entityDomain)) return true;
  return false;
}

module.exports = {
  sanitizeSupportedCommands,
  CONNECTOR_COMMAND_ACTIONS,
  NETEASE_AUTH_MUTATION_ACTIONS,
  BILIBILI_AUTH_MUTATION_ACTIONS,
  KID_BLOCKED_SMART_HOME_DOMAINS,
  sanitizeSmartHomeDiagnostics,
  sanitizeNeteaseDiagnostics,
  sanitizeBilibiliDiagnostics,
  sanitizeMusicAssistantDiagnostics,
  sanitizeYtdlpDiagnostics,
  sanitizeConnectorDiagnostics,
  sanitizeConnectorCommandPayload,
  sanitizeConnectorResultFields,
  isKidBlockedSmartHomeControl,
};
