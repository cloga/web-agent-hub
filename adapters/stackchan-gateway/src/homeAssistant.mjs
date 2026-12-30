import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_HA_AUTH_FILE = path.join(os.homedir(), '.web-agent-hub', 'home-assistant-auth.json');

export const BLOCKED_DOMAINS = Object.freeze(
  new Set(['lock', 'alarm_control_panel', 'siren', 'camera', 'update', 'hassio', 'homeassistant', 'shell_command']),
);

export const ALLOWED_CONTROL_DOMAINS = Object.freeze(
  new Set(['light', 'climate', 'cover', 'fan', 'scene', 'switch', 'media_player', 'humidifier', 'vacuum']),
);

export const READONLY_DOMAINS = Object.freeze(
  new Set(['sensor', 'binary_sensor', 'weather', 'person']),
);

const DEFAULT_PROTECTED_KEYWORDS = Object.freeze([
  '路由器', '光猫', '网关', '网络', '服务器', '主机', '电脑', '冰箱', '冰柜', '冷柜', '鱼缸', '监控', '门锁', '安防', '报警',
  'router', 'modem', 'gateway', 'dell', '7400', 'server', 'nas', 'fridge', 'refrigerator', 'freezer', 'lock', 'alarm', 'security',
]);

const DEFAULT_PROTECTED_RE = new RegExp(
  DEFAULT_PROTECTED_KEYWORDS.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
  'iu',
);

const ALLOWED_ACTIONS = Object.freeze({
  light: new Set(['turn_on', 'turn_off', 'toggle']),
  climate: new Set(['turn_on', 'turn_off', 'set_temperature', 'set_hvac_mode', 'set_fan_mode']),
  cover: new Set(['open_cover', 'close_cover', 'stop_cover', 'set_cover_position', 'turn_on', 'turn_off']),
  fan: new Set(['turn_on', 'turn_off', 'toggle', 'set_percentage']),
  scene: new Set(['turn_on']),
  switch: new Set(['turn_on', 'turn_off', 'toggle']),
  media_player: new Set(['turn_on', 'turn_off', 'media_play_pause', 'volume_set']),
  humidifier: new Set(['turn_on', 'turn_off', 'set_humidity']),
  vacuum: new Set(['start', 'pause', 'return_to_base', 'stop']),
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
  const haystack = `${String(entityId || '')} ${String(friendlyName || '')}`.trim();
  if (!haystack) return false;
  if (DEFAULT_PROTECTED_RE.test(haystack)) return true;
  const lower = haystack.toLowerCase();
  for (const kw of extraDenyKeywords) {
    const clean = String(kw || '').trim().toLowerCase();
    if (clean && lower.includes(clean)) return true;
  }
  return false;
}

function isSwitchWhitelisted(entityId, friendlyName, allowedSwitches = []) {
  if (!Array.isArray(allowedSwitches) || allowedSwitches.length === 0) return false;
  const idLower = String(entityId || '').trim().toLowerCase();
  const nameLower = String(friendlyName || '').trim().toLowerCase();
  for (const entry of allowedSwitches) {
    const clean = String(entry || '').trim().toLowerCase();
    if (!clean) continue;
    if (clean === idLower || (nameLower && clean === nameLower)) return true;
  }
  return false;
}

function parseBoolFlag(raw) {
  if (typeof raw === 'boolean') return raw;
  return ['1', 'true', 'yes', 'on'].includes(String(raw || '').trim().toLowerCase());
}

export function evaluateSmartHomeSafety(entity, action, {
  allowedSwitches = [],
  denyKeywords = [],
  allowAll = false,
} = {}) {
  const entityId = String(entity?.entity_id || entity?.entityId || '').trim().toLowerCase();
  const friendlyName = String(entity?.attributes?.friendly_name || entity?.name || '').trim();
  const domain = getEntityDomain(entityId);
  if (!entityId || !domain) {
    return { allowed: false, code: 'INVALID_ENTITY', reason: '无效的智能家居设备标识' };
  }
  if (BLOCKED_DOMAINS.has(domain)) {
    return { allowed: false, code: 'BLOCKED_DOMAIN', reason: `出于安全策略，禁止语音控制高风险设备类型（${domain}）` };
  }
  if (!ALLOWED_CONTROL_DOMAINS.has(domain)) {
    return { allowed: false, code: 'UNSUPPORTED_DOMAIN', reason: `暂不支持语音控制该设备类型（${domain}）` };
  }
  if (!allowAll && isProtectedByKeyword(entityId, friendlyName, denyKeywords)) {
    return { allowed: false, code: 'PROTECTED_ENTITY', reason: `「${friendlyName || entityId}」命中禁控保护规则，已拒绝操作` };
  }
  if (allowAll && Array.isArray(denyKeywords) && denyKeywords.length > 0) {
    const lower = `${entityId} ${friendlyName}`.toLowerCase();
    for (const kw of denyKeywords) {
      const clean = String(kw || '').trim().toLowerCase();
      if (clean && lower.includes(clean)) {
        return { allowed: false, code: 'PROTECTED_ENTITY', reason: `「${friendlyName || entityId}」命中自定义禁控规则，已拒绝操作` };
      }
    }
  }
  if (!allowAll && domain === 'switch' && !isSwitchWhitelisted(entityId, friendlyName, allowedSwitches)) {
    return {
      allowed: false,
      code: 'SWITCH_NOT_WHITELISTED',
      reason: `插座/开关「${friendlyName || entityId}」未加入允许白名单（STACKCHAN_HA_ALLOWED_SWITCHES），默认禁止语音操作`,
    };
  }
  const normAction = String(action || '').trim().toLowerCase();
  const validActions = ALLOWED_ACTIONS[domain];
  if (!validActions || !validActions.has(normAction)) {
    return { allowed: false, code: 'UNSUPPORTED_ACTION', reason: `设备类型 ${domain} 不支持动作「${normAction || '空'}」` };
  }
  return { allowed: true, domain, action: normAction };
}

function normalizeServiceCall(domain, action, params = {}) {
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
    }
  }
  return { service, data };
}

function summarizeEntity(raw, { allowedSwitches = [], denyKeywords = [], allowAll = false } = {}) {
  const entityId = String(raw?.entity_id || '').trim();
  const domain = getEntityDomain(entityId);
  const attrs = raw?.attributes && typeof raw.attributes === 'object' ? raw.attributes : {};
  const name = String(attrs.friendly_name || entityId).trim();
  const customDenied = allowAll && Array.isArray(denyKeywords) && denyKeywords.some((kw) => {
    const clean = String(kw || '').trim().toLowerCase();
    return clean && `${entityId} ${name}`.toLowerCase().includes(clean);
  });
  const protectedByRule = BLOCKED_DOMAINS.has(domain)
    || customDenied
    || (!allowAll && (
      isProtectedByKeyword(entityId, name, denyKeywords)
      || (domain === 'switch' && !isSwitchWhitelisted(entityId, name, allowedSwitches))
    ));
  const out = {
    entityId,
    domain,
    name,
    state: String(raw?.state ?? 'unknown'),
    protected: protectedByRule,
  };
  if (attrs.unit_of_measurement) out.unit = String(attrs.unit_of_measurement);
  if (attrs.current_temperature !== undefined) out.currentTemperature = Number(attrs.current_temperature);
  if (attrs.temperature !== undefined) out.targetTemperature = Number(attrs.temperature);
  if (attrs.brightness !== undefined) out.brightnessPct = Math.round((Number(attrs.brightness) / 255) * 100);
  if (attrs.current_position !== undefined) out.position = Number(attrs.current_position);
  return out;
}

export function parseSmartHomeVoiceCommand(cleaned) {
  if (typeof cleaned !== 'string') return { matched: false };
  const text = cleaned.trim();
  if (!text || text.length > 16) return { matched: false };
  const m = text.match(/^(?:请|帮我)?(打开|开启|开一下|关闭|关掉|关一下|拉开|合上|拉上)\s*([^\s，,。！？!?.]{1,10})(灯|灯光|台灯|吸顶灯|主灯|灯带|空调|窗帘|风扇|电风扇|加湿器|空气净化器|净化器)[呀啊吧哦啦。！？!?.]*$/u);
  if (!m) return { matched: false };
  const [, verb, roomOrPrefix, deviceKind] = m;
  const isOff = verb === '关闭' || verb === '关掉' || verb === '关一下' || verb === '合上' || verb === '拉上';
  let domain = 'light';
  if (deviceKind === '空调') domain = 'climate';
  else if (deviceKind === '窗帘') domain = 'cover';
  else if (deviceKind === '风扇' || deviceKind === '电风扇') domain = 'fan';
  else if (deviceKind === '加湿器') domain = 'humidifier';
  else if (deviceKind === '空气净化器' || deviceKind === '净化器') domain = 'fan';
  const cleanPrefix = roomOrPrefix.replace(/^(?:一下|一下儿|个|那个|这个)$/u, '').trim();
  const query = `${cleanPrefix}${deviceKind}`;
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
  allowedSwitches = process.env.STACKCHAN_HA_ALLOWED_SWITCHES || '',
  denyKeywords = process.env.STACKCHAN_HA_DENY_KEYWORDS || '',
  allowAll = process.env.STACKCHAN_HA_ALLOW_ALL || false,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
  logger = console,
} = {}) {
  const cleanBaseUrl = validateHomeAssistantUrl(baseUrl);
  const resolvedAuthFile = String(authFile || DEFAULT_HA_AUTH_FILE).trim() || DEFAULT_HA_AUTH_FILE;
  const switchAllowlist = parseCsvList(allowedSwitches);
  const extraDenyList = parseCsvList(denyKeywords);
  const allowAllDevices = parseBoolFlag(allowAll);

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
      clearTimeout(timer);
    }
  }

  function getStatus() {
    return {
      configured: Boolean(cleanBaseUrl),
      enabled: isEnabled(),
      baseUrl: cleanBaseUrl || null,
      allowAll: allowAllDevices,
      allowedSwitchesCount: switchAllowlist.length,
      blockedDomains: [...BLOCKED_DOMAINS],
    };
  }

  async function listDevices({ domain = '', query = '', includeSensors = true, limit = 50 } = {}) {
    if (!isEnabled()) return { ok: false, error: 'Home Assistant 智能家居控制未启用' };
    const res = await haRequest('/api/states');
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
      const summary = summarizeEntity(raw, { allowedSwitches: switchAllowlist, denyKeywords: extraDenyList, allowAll: allowAllDevices });
      if (filterQuery) {
        const hay = `${summary.entityId} ${summary.name}`.toLowerCase();
        if (!hay.includes(filterQuery)) continue;
      }
      items.push(summary);
      if (items.length >= safeLimit) break;
    }
    return { ok: true, count: items.length, devices: items };
  }

  async function resolveEntity({ entityId = '', query = '', domain = '' } = {}) {
    const cleanId = String(entityId || '').trim().toLowerCase();
    if (cleanId) {
      const single = await haRequest(`/api/states/${encodeURIComponent(cleanId)}`);
      if (!single.ok) return single;
      return { ok: true, entity: single.data };
    }
    const cleanQuery = String(query || '').trim().toLowerCase();
    if (!cleanQuery) return { ok: false, error: '请提供设备 entityId 或设备名称 query' };
    const res = await haRequest('/api/states');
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
      allowedSwitches: switchAllowlist,
      denyKeywords: extraDenyList,
      allowAll: allowAllDevices,
    });
    if (!safety.allowed) {
      logger?.warn?.(`[home-assistant] blocked control entity=${entity.entity_id} action=${action} code=${safety.code}`);
      return { ok: false, code: safety.code, error: safety.reason, entityId: entity.entity_id };
    }
    const { service, data } = normalizeServiceCall(safety.domain, safety.action, params);
    const callRes = await haRequest(`/api/services/${encodeURIComponent(safety.domain)}/${encodeURIComponent(service)}`, {
      method: 'POST',
      body: { entity_id: entity.entity_id, ...data },
    });
    if (!callRes.ok) return callRes;
    const name = String(entity?.attributes?.friendly_name || entity.entity_id).trim();
    return {
      ok: true,
      entityId: entity.entity_id,
      name,
      domain: safety.domain,
      service,
      params: data,
    };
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
    controlDevice,
    handleHttpRequest,
  };
}
