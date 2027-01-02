import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fetchTvPicture } from './tvScreenImage.mjs';

export const DEFAULT_HA_AUTH_FILE = path.join(os.homedir(), '.web-agent-hub', 'home-assistant-auth.json');
export const MAX_HA_ENTITY_ID_LEN = 255;

export const BLOCKED_DOMAINS = Object.freeze(
  new Set(['update', 'hassio', 'homeassistant', 'shell_command']),
);

export const ALLOWED_CONTROL_DOMAINS = Object.freeze(
  new Set([
    'light', 'climate', 'cover', 'fan', 'scene', 'switch', 'media_player', 'humidifier', 'vacuum',
    'alarm_control_panel', 'lock', 'siren', 'button', 'select', 'number', 'script',
  ]),
);

export const READONLY_DOMAINS = Object.freeze(
  new Set(['sensor', 'binary_sensor', 'weather', 'person', 'camera']),
);

const SAFE_ACTION_RE = /^[a-z0-9_]{1,48}$/;
const MEDIA_PLAYER_PLAY_MEDIA = 512;
const MEDIA_PLAYER_POWER_FEATURES = Object.freeze({ turn_on: 128, turn_off: 256 });
const ADB_VOLUME_COMMANDS = Object.freeze({
  volume_up: 'input keyevent 24',
  volume_down: 'input keyevent 25',
});

const ALLOWED_ACTIONS = Object.freeze({
  light: new Set(['turn_on', 'turn_off', 'toggle']),
  climate: new Set(['turn_on', 'turn_off', 'set_temperature', 'set_hvac_mode', 'set_fan_mode']),
  cover: new Set(['open_cover', 'close_cover', 'stop_cover', 'set_cover_position', 'turn_on', 'turn_off']),
  fan: new Set(['turn_on', 'turn_off', 'toggle', 'set_percentage']),
  scene: new Set(['turn_on']),
  switch: new Set(['turn_on', 'turn_off', 'toggle']),
  media_player: new Set(['turn_on', 'turn_off', 'media_play_pause', 'volume_set', 'volume_up', 'volume_down', 'volume_mute']),
  humidifier: new Set(['turn_on', 'turn_off', 'set_humidity']),
  vacuum: new Set(['start', 'pause', 'return_to_base', 'stop']),
  alarm_control_panel: new Set(['alarm_disarm', 'alarm_arm_home', 'alarm_arm_away', 'alarm_arm_night', 'turn_on', 'turn_off']),
  lock: new Set(['lock', 'unlock']),
  siren: new Set(['turn_on', 'turn_off', 'toggle']),
  button: new Set(['press']),
  select: new Set(['select_option']),
  number: new Set(['set_value']),
  script: new Set(['turn_on', 'turn_off']),
});

function isPrivateOrLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true;
  if (h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.home.arpa')) return true;
  if (net.isIP(h) === 4) {
    const parts = h.split('.').map(Number);
    const [a, b] = parts;
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  return false;
}

export function validateHomeAssistantUrl(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text || /[\0\r\n]/.test(text)) return '';
  let parsed;
  try { parsed = new URL(text); } catch { return ''; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.username || parsed.password) return '';
  if (!isPrivateOrLoopbackHost(parsed.hostname)) return '';
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

export function parseCsvList(raw) {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v || '').trim()).filter(Boolean);
  }
  return String(raw || '')
    .split(/[,，;\n]+/)
    .map((v) => v.trim())
    .filter(Boolean);
}

export function getEntityDomain(entityId) {
  const clean = String(entityId || '').trim().toLowerCase();
  const dot = clean.indexOf('.');
  return dot > 0 ? clean.slice(0, dot) : '';
}

function isProtectedByKeyword(entityId, friendlyName, extraDenyKeywords = []) {
  if (!Array.isArray(extraDenyKeywords) || extraDenyKeywords.length === 0) return false;
  const haystack = `${String(entityId || '')} ${String(friendlyName || '')}`.trim().toLowerCase();
  if (!haystack) return false;
  for (const kw of extraDenyKeywords) {
    const clean = String(kw || '').trim().toLowerCase();
    if (clean && haystack.includes(clean)) return true;
  }
  return false;
}

export function evaluateSmartHomeSafety(entity, action, {
  denyKeywords = [],
} = {}) {
  const entityId = String(entity?.entity_id || entity?.entityId || '').trim().toLowerCase();
  const friendlyName = String(entity?.attributes?.friendly_name || entity?.name || '').trim();
  const domain = getEntityDomain(entityId);
  if (!entityId || !domain) {
    return { allowed: false, code: 'INVALID_ENTITY', reason: '无效的智能家居设备标识' };
  }
  if (BLOCKED_DOMAINS.has(domain)) {
    return { allowed: false, code: 'BLOCKED_DOMAIN', reason: `禁止语音调用 Home Assistant 系统级服务（${domain}）` };
  }
  if (!ALLOWED_CONTROL_DOMAINS.has(domain)) {
    return { allowed: false, code: 'UNSUPPORTED_DOMAIN', reason: `暂不支持语音控制该设备类型（${domain}）` };
  }
  if (isProtectedByKeyword(entityId, friendlyName, denyKeywords)) {
    return { allowed: false, code: 'PROTECTED_ENTITY', reason: `「${friendlyName || entityId}」命中自定义禁控规则，已拒绝操作` };
  }
  const normAction = String(action || '').trim().toLowerCase();
  const validActions = ALLOWED_ACTIONS[domain];
  if (!normAction || !SAFE_ACTION_RE.test(normAction) || (validActions && !validActions.has(normAction))) {
    return { allowed: false, code: 'UNSUPPORTED_ACTION', reason: `设备类型 ${domain} 不支持动作「${normAction || '空'}」` };
  }
  return { allowed: true, domain, action: normAction };
}

function normalizeMediaServiceCall(service, params) {
  const src = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  const data = {};
  const invalid = (error) => ({ code: 'INVALID_PARAMS', error });
  const number = (raw) => (typeof raw === 'number' || (typeof raw === 'string' && raw.trim()) ? Number(raw) : NaN);
  if (service === 'volume_set') {
    const key = ['volume_level', 'volumeLevel', 'volume', 'volumePct', 'volume_pct']
      .find((k) => src[k] !== undefined && src[k] !== null);
    const value = number(key ? src[key] : undefined);
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      return invalid('volume_set 需要有效音量参数（0..1 或 0..100 百分比）');
    }
    const level = key === 'volumePct' || key === 'volume_pct' || value > 1 ? value / 100 : value;
    data.volume_level = Math.round(level * 1000) / 1000;
  } else if (service === 'volume_mute') {
    const raw = src.is_volume_muted ?? src.isVolumeMuted ?? src.muted ?? src.mute;
    const muted = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
    if (![true, false, 1, 0, 'true', 'false', '1', '0'].includes(muted)) {
      return invalid('volume_mute 需要明确的布尔参数（is_volume_muted / muted / mute）');
    }
    data.is_volume_muted = [true, 1, 'true', '1'].includes(muted);
  } else if (Object.hasOwn(ADB_VOLUME_COMMANDS, service)) {
    const steps = number(src.steps ?? src.repeat ?? 1);
    if (!Number.isInteger(steps) || steps < 1 || steps > 5) {
      return invalid('音量 steps / repeat 必须为 1..5 的整数');
    }
    return { service, data, steps };
  }
  return { service, data };
}

function normalizeServiceCall(domain, action, params = {}) {
  if (domain === 'media_player') return normalizeMediaServiceCall(action, params);
  let service = action;
  if (domain === 'cover') {
    if (action === 'turn_on') service = 'open_cover';
    if (action === 'turn_off') service = 'close_cover';
  }
  const data = {};
  if (params && typeof params === 'object') {
    if (domain === 'light') {
      if (Number.isFinite(Number(params.brightnessPct))) {
        data.brightness_pct = Math.max(1, Math.min(100, Math.round(Number(params.brightnessPct))));
      } else if (Number.isFinite(Number(params.brightness_pct))) {
        data.brightness_pct = Math.max(1, Math.min(100, Math.round(Number(params.brightness_pct))));
      }
      if (Number.isFinite(Number(params.colorTempKelvin))) {
        data.color_temp_kelvin = Math.max(2000, Math.min(6500, Math.round(Number(params.colorTempKelvin))));
      }
    } else if (domain === 'climate') {
      if (Number.isFinite(Number(params.temperature))) {
        data.temperature = Math.max(16, Math.min(32, Number(params.temperature)));
      }
      if (typeof params.hvacMode === 'string' && params.hvacMode.trim()) {
        data.hvac_mode = params.hvacMode.trim().toLowerCase();
      } else if (typeof params.hvac_mode === 'string' && params.hvac_mode.trim()) {
        data.hvac_mode = params.hvac_mode.trim().toLowerCase();
      }
      if (typeof params.fanMode === 'string' && params.fanMode.trim()) {
        data.fan_mode = params.fanMode.trim();
      }
    } else if (domain === 'cover' && service === 'set_cover_position') {
      if (Number.isFinite(Number(params.position))) {
        data.position = Math.max(0, Math.min(100, Math.round(Number(params.position))));
      }
    } else if (domain === 'fan' && service === 'set_percentage') {
      if (Number.isFinite(Number(params.percentage))) {
        data.percentage = Math.max(0, Math.min(100, Math.round(Number(params.percentage))));
      }
    } else if (domain === 'humidifier' && service === 'set_humidity') {
      if (Number.isFinite(Number(params.humidity))) {
        data.humidity = Math.max(30, Math.min(80, Math.round(Number(params.humidity))));
      }
    } else if (domain === 'select' && service === 'select_option') {
      if (typeof params.option === 'string' && params.option.trim()) {
        data.option = params.option.trim();
      }
    } else if (domain === 'number' && service === 'set_value') {
      if (Number.isFinite(Number(params.value))) {
        data.value = Number(params.value);
      }
    }
  }
  return { service, data };
}

export function temperatureToCelsius(value, unit) {
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') return null;
  const number = Number(value);
  const normalizedUnit = String(unit || '').trim().replace('°', '').toUpperCase();
  if (!Number.isFinite(number) || !['C', 'F'].includes(normalizedUnit)) return null;
  return Math.round((normalizedUnit === 'F' ? (number - 32) * 5 / 9 : number) * 10) / 10;
}

function summarizeEntity(raw, { denyKeywords = [], includeMediaCapabilities = false } = {}) {
  const entityId = String(raw?.entity_id || '').trim();
  const domain = getEntityDomain(entityId);
  const attrs = raw?.attributes && typeof raw.attributes === 'object' ? raw.attributes : {};
  const name = String(attrs.friendly_name || entityId).trim();
  const protectedByRule = BLOCKED_DOMAINS.has(domain) || isProtectedByKeyword(entityId, name, denyKeywords);
  const out = {
    entityId,
    domain,
    name,
    state: String(raw?.state ?? 'unknown'),
    protected: protectedByRule,
  };
  if (attrs.unit_of_measurement) out.unit = String(attrs.unit_of_measurement);
  if (attrs.current_temperature !== undefined) out.currentTemperature = Number(attrs.current_temperature);
  if (domain === 'weather') {
    if (attrs.temperature_unit) out.temperatureUnit = String(attrs.temperature_unit);
    if (attrs.temperature !== undefined && attrs.temperature !== null && Number.isFinite(Number(attrs.temperature))) {
      out.temperature = Number(attrs.temperature);
      const temperatureC = temperatureToCelsius(attrs.temperature, attrs.temperature_unit);
      if (temperatureC !== null) out.temperatureC = temperatureC;
    }
    if (attrs.humidity !== undefined && attrs.humidity !== null && Number.isFinite(Number(attrs.humidity))) out.humidity = Number(attrs.humidity);
  } else if (attrs.temperature !== undefined) out.targetTemperature = Number(attrs.temperature);
  if (attrs.brightness !== undefined) out.brightnessPct = Math.round((Number(attrs.brightness) / 255) * 100);
  if (attrs.current_position !== undefined) out.position = Number(attrs.current_position);
  if (includeMediaCapabilities && domain === 'media_player') {
    out.isAdb = Object.hasOwn(attrs, 'adb_response');
    out.supportsPlayMedia = Boolean(Number(attrs.supported_features) & MEDIA_PLAYER_PLAY_MEDIA);
  }
  return out;
}

export function parseSmartHomeVoiceCommand(cleaned) {
  if (typeof cleaned !== 'string') return { matched: false };
  const text = cleaned.trim();
  if (!text || text.length > 16) return { matched: false };
  const deviceKinds = '(灯|灯光|台灯|吸顶灯|主灯|灯带|空调|窗帘|风扇|电风扇|加湿器|空气净化器|净化器|电视机|电视|插座|开关)';
  const fullMatch = text.match(new RegExp(`^(?:请)?(?:帮我)?(打开|开启|开一下|关闭|关掉|关一下|拉开|合上|拉上)\\s*([^\\s，,。！？!?.]{0,10})${deviceKinds}[呀啊吧哦啦。！？!?.]*$`, 'u'));
  const shortMatch = !fullMatch && text.match(new RegExp(`^(?:请)?(?:帮我)?(开|关)\\s*(?:一下|一下儿|个)?${deviceKinds}[呀啊吧哦啦。！？!?.]*$`, 'u'));
  const m = fullMatch || shortMatch;
  if (!m) return { matched: false };
  const verb = m[1];
  const roomOrPrefix = fullMatch ? m[2] : '';
  const deviceKind = fullMatch ? m[3] : m[2];
  const isOff = verb === '关闭' || verb === '关掉' || verb === '关一下' || verb === '关' || verb === '合上' || verb === '拉上';
  let domain = 'light';
  if (deviceKind === '空调') domain = 'climate';
  else if (deviceKind === '窗帘') domain = 'cover';
  else if (deviceKind === '风扇' || deviceKind === '电风扇' || deviceKind === '空气净化器' || deviceKind === '净化器') domain = 'fan';
  else if (deviceKind === '加湿器') domain = 'humidifier';
  else if (deviceKind === '电视' || deviceKind === '电视机') domain = 'media_player';
  else if (deviceKind === '插座' || deviceKind === '开关') domain = 'switch';
  const cleanPrefix = String(roomOrPrefix || '').replace(/^(?:一下|一下儿|个|那个|这个|的)$/u, '').replace(/的$/u, '').trim();
  const query = `${cleanPrefix}${deviceKind === '电视机' ? '电视' : deviceKind}`;
  const action = domain === 'cover' ? (isOff ? 'close_cover' : 'open_cover') : (isOff ? 'turn_off' : 'turn_on');
  return { matched: true, command: 'smart_home', type: 'smart_home', domain, action, query };
}

export async function executeSmartHomeVoiceCommand(cmd, { homeAssistant, device, signal, speakToDevice } = {}) {
  if (!homeAssistant || !homeAssistant.isEnabled?.()) return false;
  const res = await homeAssistant.controlDevice({ query: cmd.query, domain: cmd.domain, action: cmd.action });
  const isOff = cmd.action === 'turn_off' || cmd.action === 'close_cover';
  const verb = cmd.domain === 'cover' ? (isOff ? '关闭' : '打开') : (isOff ? '关闭' : '打开');
  const msg = res.ok
    ? `好的，已为你${verb}${res.name}。`
    : (res.error || '暂时无法控制该智能家居设备。');
  await speakToDevice(device, msg, { emotion: res.ok ? 'happy' : 'neutral', signal });
  return true;
}

export function createHomeAssistantClient({
  baseUrl = process.env.STACKCHAN_HA_URL || '',
  token = process.env.STACKCHAN_HA_TOKEN || '',
  authFile = process.env.STACKCHAN_HA_AUTH_FILE || DEFAULT_HA_AUTH_FILE,
  denyKeywords = process.env.STACKCHAN_HA_DENY_KEYWORDS || '',
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
  statesCacheTtlMs = 5000,
  logger = console,
} = {}) {
  const cleanBaseUrl = validateHomeAssistantUrl(baseUrl);
  const resolvedAuthFile = String(authFile || DEFAULT_HA_AUTH_FILE).trim() || DEFAULT_HA_AUTH_FILE;
  const extraDenyList = parseCsvList(denyKeywords);
  const servicesWithoutResponses = new Set();
  const ttlMs = Number.isFinite(statesCacheTtlMs) ? Math.max(0, statesCacheTtlMs) : 5000;
  let states;

  function loadToken() {
    const envTok = String(token || '').trim();
    if (envTok) return envTok;
    try {
      if (!fs.existsSync(resolvedAuthFile)) return '';
      const parsed = JSON.parse(fs.readFileSync(resolvedAuthFile, 'utf8'));
      return typeof parsed?.token === 'string' ? parsed.token.trim() : '';
    } catch (err) {
      logger?.warn?.(`[home-assistant] failed to read auth file: ${err?.message || err}`);
      return '';
    }
  }

  const isEnabled = () => Boolean(cleanBaseUrl && loadToken());

  async function haRequest(endpoint, { method = 'GET', body = null } = {}) {
    if (method !== 'GET') states = null;
    if (!cleanBaseUrl) return { ok: false, error: 'Home Assistant 未配置局域网/环回地址（STACKCHAN_HA_URL）' };
    const authToken = loadToken();
    if (!authToken) return { ok: false, error: 'Home Assistant 尚未配置访问令牌（STACKCHAN_HA_TOKEN）' };
    if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch unavailable' };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
    timer.unref?.();
    try {
      const headers = {
        Accept: 'application/json',
        Authorization: `Bearer ${authToken}`,
      };
      const init = { method, headers, signal: controller.signal };
      if (body !== null && method !== 'GET') {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const res = await fetchImpl(`${cleanBaseUrl}${endpoint}`, init);
      const text = await res.text().catch(() => '');
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch { data = text; }
      }
      if (!res.ok) {
        const msg = (data && typeof data === 'object' && data.message) ? data.message : `HTTP ${res.status}`;
        return { ok: false, status: res.status, error: `Home Assistant 请求失败：${msg}` };
      }
      return { ok: true, data };
    } catch (err) {
      const msg = err?.name === 'AbortError' ? '连接 Home Assistant 超时' : `连接 Home Assistant 失败：${err?.message || err}`;
      return { ok: false, error: msg };
    } finally {
      if (method !== 'GET') states = null;
      clearTimeout(timer);
    }
  }

  function getStatus() {
    return {
      configured: Boolean(cleanBaseUrl),
      enabled: isEnabled(),
      baseUrl: cleanBaseUrl || null,
      denyKeywordsCount: extraDenyList.length,
      blockedDomains: [...BLOCKED_DOMAINS],
    };
  }

  function getStates({ forControl = false } = {}) {
    if (!ttlMs) return haRequest('/api/states');
    const auth = loadToken();
    // Controls can join a live request, but never authorize from a stale device name or state.
    if (auth && states?.auth === auth && Date.now() < states.expires
      && (!forControl || states.expires === Infinity)) return states.promise;
    const entry = { auth, expires: Infinity };
    entry.promise = haRequest('/api/states').then((res) => {
      entry.expires = res.ok && Array.isArray(res.data) ? Date.now() + ttlMs : 0;
      return res;
    });
    states = entry;
    return entry.promise;
  }

  async function listDevices({ domain = '', query = '', includeSensors = true, includeMediaCapabilities = false, limit = 50, forControl = false } = {}) {
    if (!isEnabled()) return { ok: false, error: 'Home Assistant 智能家居控制未启用' };
    const res = await getStates({ forControl });
    if (!res.ok) return res;
    const rawList = Array.isArray(res.data) ? res.data : [];
    const filterDomain = String(domain || '').trim().toLowerCase();
    const filterQuery = String(query || '').trim().toLowerCase();
    const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)));

    const items = [];
    for (const raw of rawList) {
      const d = getEntityDomain(raw?.entity_id);
      if (!d) continue;
      if (!ALLOWED_CONTROL_DOMAINS.has(d) && !(includeSensors && READONLY_DOMAINS.has(d)) && !BLOCKED_DOMAINS.has(d)) continue;
      if (filterDomain && d !== filterDomain) continue;
      const summary = summarizeEntity(raw, { denyKeywords: extraDenyList, includeMediaCapabilities });
      if (filterQuery) {
        const hay = `${summary.entityId} ${summary.name}`.toLowerCase();
        if (!hay.includes(filterQuery)) continue;
      }
      items.push(summary);
      if (items.length >= safeLimit) break;
    }
    return { ok: true, count: items.length, devices: items };
  }

  async function getEntityState(entityId) {
    const single = await haRequest(`/api/states/${encodeURIComponent(entityId)}`);
    return single.ok ? { ok: true, entity: single.data } : single;
  }

  async function getConfig() {
    const res = await haRequest('/api/config');
    if (!res.ok) return { ok: false, code: 'HA_CONFIG_UNAVAILABLE', error: '无法读取 Home Assistant 位置配置' };
    const config = Object.fromEntries(
      ['location_name', 'latitude', 'longitude', 'time_zone', 'country', 'unit_system']
        .filter((key) => Object.hasOwn(res.data || {}, key)).map((key) => [key, res.data[key]]),
    );
    return { ok: true, config };
  }

  async function getWeatherForecast(entityId, { type = 'daily' } = {}) {
    if (typeof entityId !== 'string' || entityId.length > MAX_HA_ENTITY_ID_LEN || !/^weather\.[a-z0-9_]+$/.test(entityId) || type !== 'daily') {
      return { ok: false, code: 'INVALID_WEATHER_FORECAST', error: '仅支持 weather 实体的每日预报' };
    }
    const res = await callService('weather', 'get_forecasts', { entity_id: entityId, type }, { returnResponse: true });
    if (!res.ok) return { ok: false, code: 'HA_FORECAST_UNAVAILABLE', error: 'Home Assistant 每日天气预报不可用' };
    const forecast = res.data?.service_response?.[entityId]?.forecast ?? res.data?.[entityId]?.forecast;
    return Array.isArray(forecast)
      ? { ok: true, forecast }
      : { ok: false, code: 'HA_FORECAST_UNAVAILABLE', error: 'Home Assistant 未返回每日天气预报' };
  }

  function fetchTvEntityPicture(entityId, picture) {
    return fetchTvPicture({ baseUrl: cleanBaseUrl, token: loadToken(), fetchImpl, timeoutMs }, entityId, picture);
  }

  async function resolveEntity({ entityId = '', query = '', domain = '' } = {}) {
    const cleanId = String(entityId || '').trim().toLowerCase();
    if (cleanId) return getEntityState(cleanId);
    const cleanQuery = String(query || '').trim().toLowerCase();
    if (!cleanQuery) return { ok: false, error: '请提供设备 entityId 或设备名称 query' };
    const res = await getStates({ forControl: true });
    if (!res.ok) return res;
    const list = Array.isArray(res.data) ? res.data : [];
    const cleanDomain = String(domain || '').trim().toLowerCase();
    const scored = [];
    for (const item of list) {
      const id = String(item?.entity_id || '').toLowerCase();
      const d = getEntityDomain(id);
      if (cleanDomain && d !== cleanDomain) continue;
      if (!ALLOWED_CONTROL_DOMAINS.has(d) && !BLOCKED_DOMAINS.has(d)) continue;
      const name = String(item?.attributes?.friendly_name || '').trim().toLowerCase();
      if (name === cleanQuery || id === cleanQuery) {
        scored.push({ score: 100, item });
      } else if (name && name.includes(cleanQuery)) {
        scored.push({ score: 80 - Math.min(30, name.length - cleanQuery.length), item });
      } else if (id.includes(cleanQuery)) {
        scored.push({ score: 50, item });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    if (scored.length === 0) return { ok: false, error: `没有找到名为「${query}」的智能家居设备` };
    return { ok: true, entity: scored[0].item };
  }

  async function controlDevice({ entityId = '', query = '', domain = '', action = '', params = {} } = {}) {
    if (!isEnabled()) return { ok: false, error: 'Home Assistant 智能家居控制未启用' };
    const resolved = await resolveEntity({ entityId, query, domain });
    if (!resolved.ok) return resolved;
    const entity = resolved.entity;
    const safety = evaluateSmartHomeSafety(entity, action, {
      denyKeywords: extraDenyList,
    });
    if (!safety.allowed) {
      logger?.warn?.(`[home-assistant] blocked control entity=${entity.entity_id} action=${action} code=${safety.code}`);
      return { ok: false, code: safety.code, error: safety.reason, entityId: entity.entity_id };
    }
    if (entity.state === 'unavailable') {
      return { ok: false, code: 'ENTITY_UNAVAILABLE', error: '设备当前离线（unavailable），无法执行控制。',
        entityId: entity.entity_id, state: 'unavailable' };
    }
    const feature = MEDIA_PLAYER_POWER_FEATURES[safety.action];
    const supportedFeatures = entity.attributes?.supported_features;
    if (safety.domain === 'media_player' && feature && Number.isInteger(supportedFeatures)
      && supportedFeatures >= 0 && (supportedFeatures & feature) === 0) {
      const turningOn = safety.action === 'turn_on';
      return { ok: false, code: 'UNSUPPORTED_ENTITY_FEATURE', entityId: entity.entity_id,
        error: `该媒体设备不支持通过 media_player.${safety.action} ${turningOn ? '开机' : '关机'}。`,
        hint: turningOn
          ? '可改用 tv_remote_control(action="power_on") 退出息屏音箱模式或通过在线 ADB 唤醒；若电视已深关机断网，请用遥控器或米家 App 蓝牙开机。'
          : '可改用 tv_remote_control(action="power_off") 通过在线 ADB 或 Xiaomi Home 关屏。' };
    }
    const normalized = normalizeServiceCall(safety.domain, safety.action, params);
    if (normalized.error) return { ok: false, ...normalized, entityId: entity.entity_id };
    const { service, data, steps = 1 } = normalized;
    const name = String(entity?.attributes?.friendly_name || entity.entity_id).trim();
    for (let step = 0; step < steps; step += 1) {
      const callRes = await haRequest(`/api/services/${encodeURIComponent(safety.domain)}/${encodeURIComponent(service)}`, {
        method: 'POST',
        body: { entity_id: entity.entity_id, ...data },
      });
      if (callRes.ok) continue;
      if (safety.domain !== 'media_player' || !Object.hasOwn(ADB_VOLUME_COMMANDS, service)
        || !/mitv|tv|电视/i.test(`${entity.entity_id} ${name}`)) return callRes;
      const listed = await listDevices({
        domain: 'media_player', includeSensors: false, includeMediaCapabilities: true, limit: 50,
      });
      if (!listed.ok) return listed;
      const adbTargets = listed.devices.filter((d) => d.isAdb && !d.protected
        && d.entityId.length <= MAX_HA_ENTITY_ID_LEN && /^media_player\.[a-z0-9_]+$/.test(d.entityId)
        && d.state.trim() && !['unavailable', 'unknown'].includes(d.state.trim().toLowerCase()));
      // Do not guess a TV when multiple ADB entities are online, or replay successful direct steps.
      if (adbTargets.length !== 1) return callRes;
      const adbEntity = adbTargets[0];
      logger?.warn?.(`[home-assistant] volume fallback entity=${entity.entity_id} target=${adbEntity.entityId} service=${service}`);
      for (let remaining = step; remaining < steps; remaining += 1) {
        const adbRes = await callService('androidtv', 'adb_command', {
          entity_id: adbEntity.entityId, command: ADB_VOLUME_COMMANDS[service],
        }, { returnResponse: true });
        if (!adbRes.ok) return adbRes;
        const changed = Array.isArray(adbRes.data) ? adbRes.data : adbRes.data?.changed_states;
        const output = adbRes.data?.service_response?.[adbEntity.entityId]?.adb_response
          ?? (Array.isArray(changed) ? changed.findLast((state) => state?.entity_id === adbEntity.entityId)?.attributes?.adb_response : undefined);
        if (typeof output === 'string' && /^\s*(?:Error\b|Exception\b|SecurityException\b)/im.test(output)) {
          return { ok: false, code: 'ADB_VOLUME_FAILED', error: '电视未能执行 ADB 音量操作', entityId: adbEntity.entityId };
        }
      }
      return {
        ok: true, entityId: adbEntity.entityId, originalEntityId: entity.entity_id, name,
        domain: safety.domain, service, route: 'adb_volume_fallback',
        params: { keyevent: service === 'volume_up' ? 24 : 25, steps },
      };
    }
    return {
      ok: true,
      entityId: entity.entity_id,
      name,
      domain: safety.domain,
      service,
      params: normalized.steps ? { ...data, steps } : data,
    };
  }

  async function callService(domain, service, data = {}, { returnResponse = false } = {}) {
    if (!isEnabled()) return { ok: false, error: 'Home Assistant 智能家居控制未启用' };
    const cleanDomain = String(domain || '').trim().toLowerCase();
    const cleanService = String(service || '').trim().toLowerCase();
    if (!cleanDomain || !SAFE_ACTION_RE.test(cleanDomain)) {
      return { ok: false, code: 'INVALID_DOMAIN', error: '无效的 Home Assistant 服务域' };
    }
    if (BLOCKED_DOMAINS.has(cleanDomain)) {
      logger?.warn?.(`[home-assistant] blocked callService domain=${cleanDomain} service=${cleanService}`);
      return { ok: false, code: 'BLOCKED_DOMAIN', error: `禁止调用 Home Assistant 系统级服务（${cleanDomain}）` };
    }
    if (!cleanService || !SAFE_ACTION_RE.test(cleanService)) {
      return { ok: false, code: 'INVALID_SERVICE', error: '无效的 Home Assistant 服务动作' };
    }
    const safeData = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    const endpoint = `/api/services/${encodeURIComponent(cleanDomain)}/${encodeURIComponent(cleanService)}`;
    const request = { method: 'POST', body: safeData };
    const requestResponse = returnResponse && !servicesWithoutResponses.has(endpoint);
    let callRes = await haRequest(requestResponse ? `${endpoint}?return_response` : endpoint, request);
    if (requestResponse && callRes.status === 400 && callRes.error.endsWith('Service does not support responses. Remove return_response from request.')) {
      // HA rejects unsupported response mode before executing the service.
      servicesWithoutResponses.add(endpoint);
      callRes = await haRequest(endpoint, request);
    }
    if (!callRes.ok) return callRes;
    return { ok: true, domain: cleanDomain, service: cleanService, data: callRes.data };
  }

  async function handleHttpRequest(req, res, pathname, reqUrl, {
    readJsonBody,
    sendJson,
    checkControlAuth,
  } = {}) {
    if (!pathname.startsWith('/control/smart-home')) return false;
    if (typeof checkControlAuth === 'function' && !checkControlAuth(req, res)) return true;
    const method = String(req.method || 'GET').toUpperCase();
    try {
      if (method === 'GET' && (pathname === '/control/smart-home' || pathname === '/control/smart-home/status')) {
        sendJson(res, 200, { ok: true, ...getStatus() }, { 'Cache-Control': 'no-store' });
        return true;
      }
      if (method === 'GET' && pathname === '/control/smart-home/devices') {
        const out = await listDevices({
          domain: reqUrl.searchParams.get('domain') || '',
          query: reqUrl.searchParams.get('query') || '',
          includeSensors: reqUrl.searchParams.get('includeSensors') !== '0',
          limit: Number(reqUrl.searchParams.get('limit') || 50),
        });
        sendJson(res, out.ok ? 200 : 400, out, { 'Cache-Control': 'no-store' });
        return true;
      }
      if (method === 'POST' && pathname === '/control/smart-home/control') {
        const body = typeof readJsonBody === 'function' ? await readJsonBody(req) : {};
        const out = await controlDevice(body);
        sendJson(res, out.ok ? 200 : (out.code === 'PROTECTED_ENTITY' || out.code === 'BLOCKED_DOMAIN' || out.code === 'SWITCH_NOT_WHITELISTED' ? 403 : 400), out, { 'Cache-Control': 'no-store' });
        return true;
      }
    } catch (err) {
      sendJson(res, err?.statusCode || 500, { ok: false, error: err?.message || 'Internal Error' });
      return true;
    }
    sendJson(res, 404, { ok: false, error: 'Not Found' });
    return true;
  }

  return {
    isEnabled,
    getStatus,
    listDevices,
    getEntityState,
    getConfig,
    getWeatherForecast,
    fetchTvEntityPicture,
    controlDevice,
    callService,
    handleHttpRequest,
  };
}
