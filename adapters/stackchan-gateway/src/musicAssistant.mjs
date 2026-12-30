import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_MA_AUTH_FILE = path.join(os.homedir(), '.web-agent-hub', 'music-assistant-auth.json');
export const ALLOWED_MA_CONTROL_ACTIONS = Object.freeze(new Set(['play', 'pause', 'stop', 'next', 'previous']));
const MAX_PLAYERS = 30;
const MAX_SEARCH_LIMIT = 20;

function isPrivateOrLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true;
  if (h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.home.arpa')) return true;
  if (net.isIP(h) === 4) {
    const [a, b] = h.split('.').map(Number);
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  return false;
}

export function validateMusicAssistantUrl(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text || /[\0\r\n]/.test(text)) return '';
  let parsed;
  try { parsed = new URL(text); } catch { return ''; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.username || parsed.password) return '';
  if (!isPrivateOrLoopbackHost(parsed.hostname)) return '';
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

function cleanText(raw, maxLen = 120) {
  return typeof raw === 'string' ? raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, maxLen) : '';
}

function formatTrackArtists(raw) {
  if (typeof raw === 'string') return cleanText(raw, 120);
  if (!Array.isArray(raw)) return '';
  return raw
    .map((item) => (typeof item === 'string' ? item : item?.name))
    .map((s) => cleanText(s, 64))
    .filter(Boolean)
    .slice(0, 3)
    .join(' / ');
}

function sanitizePlayer(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const playerId = cleanText(raw.player_id ?? raw.playerId ?? raw.id, 120);
  if (!playerId) return null;
  const name = cleanText(raw.display_name ?? raw.name, 120) || playerId;
  const state = cleanText(raw.state, 32).toLowerCase() || 'idle';
  const available = raw.available !== false;
  const volRaw = raw.volume_level ?? raw.volume;
  const volNum = Number(volRaw);
  const volume = volRaw !== null && volRaw !== undefined && volRaw !== '' && Number.isFinite(volNum)
    ? Math.max(0, Math.min(100, Math.round(volNum)))
    : null;
  return { playerId, name, state, available, volume };
}

function sanitizeTrack(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const uri = cleanText(raw.uri, 240);
  if (!uri) return null;
  const name = cleanText(raw.name, 160) || uri;
  const artists = formatTrackArtists(raw.artists);
  const provider = cleanText(
    raw.provider || raw.provider_mappings?.[0]?.provider_domain || raw.provider_mappings?.[0]?.provider_instance,
    64,
  );
  return { uri, name, artists, provider };
}

export function createMusicAssistantClient({
  baseUrl = process.env.STACKCHAN_MA_URL || '',
  token = process.env.STACKCHAN_MA_TOKEN || '',
  authFile = process.env.STACKCHAN_MA_AUTH_FILE || DEFAULT_MA_AUTH_FILE,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
  logger = console,
} = {}) {
  const cleanBaseUrl = validateMusicAssistantUrl(baseUrl);
  const resolvedAuthFile = String(authFile || DEFAULT_MA_AUTH_FILE).trim() || DEFAULT_MA_AUTH_FILE;

  function loadToken() {
    const envTok = String(token || '').trim();
    if (envTok) return envTok;
    try {
      if (!fs.existsSync(resolvedAuthFile)) return '';
      const parsed = JSON.parse(fs.readFileSync(resolvedAuthFile, 'utf8'));
      return typeof parsed?.token === 'string' ? parsed.token.trim() : '';
    } catch (err) {
      logger?.warn?.(`[music-assistant] failed to read auth file: ${err?.message || err}`);
      return '';
    }
  }

  const isEnabled = () => Boolean(cleanBaseUrl);

  function getStatus() {
    return {
      configured: Boolean(cleanBaseUrl),
      enabled: isEnabled(),
      baseUrl: cleanBaseUrl || null,
    };
  }

  async function maRpc(command, args = {}) {
    if (!cleanBaseUrl) {
      return { ok: false, error: 'Music Assistant 未配置局域网/环回地址（STACKCHAN_MA_URL）' };
    }
    if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch unavailable' };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
    timer.unref?.();
    try {
      const headers = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      };
      const authToken = loadToken();
      if (authToken) headers.Authorization = `Bearer ${authToken}`;
      const res = await fetchImpl(`${cleanBaseUrl}/api`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ command, args }),
        signal: controller.signal,
      });
      const text = await res.text().catch(() => '');
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch { data = text; }
      }
      if (!res.ok) {
        const msg = (data && typeof data === 'object' && (data.error || data.message || data.detail)) || `HTTP ${res.status}`;
        return { ok: false, status: res.status, error: `Music Assistant 请求失败：${msg}` };
      }
      if (data && typeof data === 'object' && !Array.isArray(data) && data.error) {
        return { ok: false, error: `Music Assistant 错误：${String(data.error).slice(0, 160)}` };
      }
      return { ok: true, data };
    } catch (err) {
      const msg = err?.name === 'AbortError' ? '连接 Music Assistant 超时' : `连接 Music Assistant 失败：${err?.message || err}`;
      return { ok: false, error: msg };
    } finally {
      clearTimeout(timer);
    }
  }

  async function listPlayers() {
    if (!isEnabled()) return { ok: false, error: 'Music Assistant 服务未启用' };
    const res = await maRpc('players/all', {});
    if (!res.ok) return res;
    const rawList = Array.isArray(res.data)
      ? res.data
      : (Array.isArray(res.data?.players) ? res.data.players : (Array.isArray(res.data?.result) ? res.data.result : []));
    const players = rawList.slice(0, MAX_PLAYERS).map(sanitizePlayer).filter(Boolean);
    return { ok: true, players };
  }

  async function search(query, { limit = 5 } = {}) {
    if (!isEnabled()) return { ok: false, error: 'Music Assistant 服务未启用' };
    const cleanQuery = cleanText(query, 160);
    if (!cleanQuery) return { ok: false, error: '请输入搜索关键词' };
    const safeLimit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(Number(limit) || 5)));
    const res = await maRpc('music/search', {
      search_query: cleanQuery,
      media_types: ['track'],
      limit: safeLimit,
    });
    if (!res.ok) return res;
    const rawTracks = Array.isArray(res.data?.tracks)
      ? res.data.tracks
      : (Array.isArray(res.data?.result?.tracks) ? res.data.result.tracks : (Array.isArray(res.data) ? res.data : []));
    const tracks = rawTracks.slice(0, safeLimit).map(sanitizeTrack).filter(Boolean);
    return { ok: true, tracks };
  }

  async function playMedia({ playerId = '', query = '', uri = '' } = {}) {
    if (!isEnabled()) return { ok: false, error: 'Music Assistant 服务未启用' };
    let targetUri = cleanText(uri, 240);
    let trackName = '';
    const cleanQuery = cleanText(query, 160);
    if (!targetUri) {
      if (!cleanQuery) return { ok: false, error: 'music_assistant_play 需要提供 query 或 uri' };
      const found = await search(cleanQuery, { limit: 1 });
      if (!found.ok) return found;
      const top = found.tracks[0];
      if (!top?.uri) return { ok: false, error: `在 Music Assistant 中未找到「${cleanQuery}」` };
      targetUri = top.uri;
      trackName = top.artists ? `${top.name} - ${top.artists}` : top.name;
    }

    let targetPlayerId = cleanText(playerId, 120);
    let playerName = '';
    if (!targetPlayerId) {
      const listed = await listPlayers();
      if (!listed.ok) return listed;
      const picked = listed.players.find((p) => p.available) || listed.players[0];
      if (!picked?.playerId) return { ok: false, error: 'Music Assistant 中没有可用的播放设备' };
      targetPlayerId = picked.playerId;
      playerName = picked.name;
    }

    const res = await maRpc('player_queues/play_media', {
      queue_id: targetPlayerId,
      media: [targetUri],
    });
    if (!res.ok) return res;
    return {
      ok: true,
      playerId: targetPlayerId,
      playerName: playerName || targetPlayerId,
      trackName: trackName || cleanQuery || targetUri,
      uri: targetUri,
    };
  }

  async function controlPlayer({ playerId = '', action = '' } = {}) {
    if (!isEnabled()) return { ok: false, error: 'Music Assistant 服务未启用' };
    const cleanPlayerId = cleanText(playerId, 120);
    if (!cleanPlayerId) return { ok: false, error: 'music_assistant_control 需要提供 playerId' };
    const cleanAction = cleanText(action, 32).toLowerCase();
    if (!ALLOWED_MA_CONTROL_ACTIONS.has(cleanAction)) {
      return { ok: false, error: `不支持的播放器控制动作：${cleanAction || '空'}` };
    }
    const res = await maRpc(`players/cmd/${cleanAction}`, { player_id: cleanPlayerId });
    if (!res.ok) return res;
    return { ok: true, playerId: cleanPlayerId, action: cleanAction };
  }

  return {
    isEnabled,
    getStatus,
    listPlayers,
    search,
    playMedia,
    controlPlayer,
  };
}
