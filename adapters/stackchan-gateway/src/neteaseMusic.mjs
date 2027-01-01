import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { musicIntent, neteaseTrack, rankMusic, sourceFailure } from './musicSourceResolver.mjs';
import {
  renderNeteaseLoginCss,
  renderNeteaseLoginHtml,
  renderNeteaseLoginJs,
} from './neteaseLoginPage.mjs';

export const DEFAULT_NETEASE_AUTH_FILE = path.join(os.homedir(), '.web-agent-hub', 'netease-music-auth.json');
export const DEFAULT_NETEASE_URL_TTL_MS = 12 * 60 * 1000;
const QR_KEY_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_QR_KEYS = 8;
const CLASSIC_SONG_BITRATES = new Map([['standard', 128000], ['exhigh', 320000], ['lossless', 999000], ['hires', 999000]]);

const NON_MUSIC_QUERY_RE = /^(?:音乐|歌|首歌|一首歌|点歌|点音乐|视频|电影|新闻|播客|狼人杀|副屏|摄像头|作业|写作业|闹钟|提醒|刚才|上一段|暂停|继续|停止|下一首|上一首|这首歌)$/u;
const NON_MUSIC_LISTEN_RE = /(?:故事|笑话|相声|评书|天气|日程|新闻|广播|你讲|你说|你唱吗|解释|课文|绘本)/u;

export function validateLoopbackApiUrl(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text || /[\0\r\n]/.test(text)) return '';
  let parsed;
  try { parsed = new URL(text); } catch { return ''; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return '';
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

export function parseMusicQueryVoiceCommand(cleaned) {
  if (typeof cleaned !== 'string') return { matched: false };
  const text = cleaned.trim();
  if (!text || text.length > 32) return { matched: false };
  const m = text.match(/^(?:请)?(?:帮我|给我)?(放一首|放首|来一首|来首|点一首|点首|播放一首|播放歌曲|播放|我想听|我要听|听一首|听首)\s*(.+?)[呀啊吧哦啦。！？!?.]*$/u);
  if (!m || !m[2]) return { matched: false };
  const verb = m[1];
  const query = m[2]
    .trim()
    .replace(/^(?:一首|首|歌曲|歌)\s*/u, '')
    .replace(/\s*(?:这首歌|这首|歌曲|吧|呀|啊|哦|啦)$/u, '')
    .trim();
  if (!query || query.length > 28 || NON_MUSIC_QUERY_RE.test(query)) return { matched: false };
  if (/^(?:视频|副屏|摄像头|狼人杀|播报|画面|网页)/u.test(query)) return { matched: false };
  if ((verb === '我想听' || verb === '我要听') && NON_MUSIC_LISTEN_RE.test(query)) return { matched: false };
  return { matched: true, command: 'music', type: 'music', action: 'play', query };
}

function formatArtists(song) {
  const list = Array.isArray(song?.ar) ? song.ar : (Array.isArray(song?.artists) ? song.artists : []);
  return list.map((a) => String(a?.name || '').trim()).filter(Boolean).slice(0, 3).join(' / ');
}

function formatTrackName(name, artists) {
  const cleanName = String(name || '').trim();
  const cleanArtists = String(artists || '').trim();
  if (!cleanName) return cleanArtists || '未知曲目';
  return cleanArtists ? `${cleanName} - ${cleanArtists}` : cleanName;
}

function parseSongs(raw, limit = 10) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, limit).map((s) => {
    const id = Number(s?.id);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const artists = formatArtists(s);
    const title = String(s.name || '').trim();
    return {
      id, title, artists, name: formatTrackName(title, artists),
      album: String(s.al?.name || s.album?.name || '').trim(),
      durationMs: Number(s.dt || s.duration || 0) || 0,
      fee: Number(s.fee || 0) || 0,
    };
  }).filter(Boolean);
}

function isTrialOnlyEntry(item) {
  const trial = item?.freeTrialInfo;
  if (!trial || typeof trial !== 'object') return false;
  const end = Number(trial.end || 0);
  const start = Number(trial.start || 0);
  return (Number.isFinite(end) && end > 0) || (Number.isFinite(start) && start > 0);
}

function songUrlUpstreamFailure({ ok, status, data }) {
  const code = status ?? Number(data?.code ?? 200);
  if (code === 404) return '返回 404 Not Found';
  if (!ok) return status ? `返回 HTTP ${status}` : '请求连接失败';
  if (code !== 200) return Number.isInteger(code) ? `返回错误码 ${code}` : '响应错误码无效';
  return Array.isArray(data?.data) ? '' : '响应缺少歌曲数据';
}

export function createNeteaseMusicClient({
  apiBaseUrl = process.env.STACKCHAN_NETEASE_API_URL || '',
  authFile = process.env.STACKCHAN_NETEASE_AUTH_FILE || DEFAULT_NETEASE_AUTH_FILE,
  fetchImpl = globalThis.fetch,
  nowImpl = Date.now,
  urlTtlMs = DEFAULT_NETEASE_URL_TTL_MS,
  timeoutMs = 8000,
  logger = console,
} = {}) {
  const baseUrl = validateLoopbackApiUrl(apiBaseUrl);
  const resolvedAuthFile = String(authFile || DEFAULT_NETEASE_AUTH_FILE).trim() || DEFAULT_NETEASE_AUTH_FILE;
  const activeQrKeys = new Map();

  let auth = { cookie: '', nickname: '', userId: 0, vipType: 0, updatedAt: null };

  function loadAuth() {
    try {
      if (!fs.existsSync(resolvedAuthFile)) return;
      const raw = JSON.parse(fs.readFileSync(resolvedAuthFile, 'utf8'));
      if (raw && typeof raw === 'object' && typeof raw.cookie === 'string' && raw.cookie.trim()) {
        auth = {
          cookie: raw.cookie.trim(),
          nickname: String(raw.nickname || '').trim(),
          userId: Number(raw.userId || 0) || 0,
          vipType: Number(raw.vipType || 0) || 0,
          updatedAt: raw.updatedAt || null,
        };
      }
    } catch (err) {
      logger?.warn?.(`[netease-music] failed to load auth file: ${err?.message || err}`);
    }
  }

  function saveAuth(next) {
    auth = {
      cookie: String(next?.cookie || '').trim(),
      nickname: String(next?.nickname || '').trim(),
      userId: Number(next?.userId || 0) || 0,
      vipType: Number(next?.vipType || 0) || 0,
      updatedAt: next?.updatedAt || new Date(nowImpl()).toISOString(),
    };
    try {
      const dir = path.dirname(resolvedAuthFile);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${resolvedAuthFile}.${process.pid}.${nowImpl()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(auth, null, 2), { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(tmp, 0o600); } catch { /* ignore on win32 */ }
      fs.renameSync(tmp, resolvedAuthFile);
    } catch (err) {
      logger?.warn?.(`[netease-music] failed to persist auth file: ${err?.message || err}`);
    }
  }

  function clearAuth() {
    auth = { cookie: '', nickname: '', userId: 0, vipType: 0, updatedAt: null };
    try {
      if (fs.existsSync(resolvedAuthFile)) fs.unlinkSync(resolvedAuthFile);
    } catch (err) {
      logger?.warn?.(`[netease-music] failed to remove auth file: ${err?.message || err}`);
    }
  }

  loadAuth();

  const isEnabled = () => Boolean(baseUrl);

  function pruneQrKeys() {
    const cutoff = nowImpl() - QR_KEY_TTL_MS;
    for (const [k, ts] of activeQrKeys.entries()) {
      if (ts < cutoff) activeQrKeys.delete(k);
    }
    while (activeQrKeys.size > MAX_ACTIVE_QR_KEYS) {
      const oldest = activeQrKeys.keys().next().value;
      if (oldest === undefined) break;
      activeQrKeys.delete(oldest);
    }
  }

  async function apiRequest(endpoint, { method = 'POST', query = null, body = null, signal } = {}) {
    if (!baseUrl) return { ok: false, error: '网易云音乐本机服务未配置（STACKCHAN_NETEASE_API_URL）' };
    if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch unavailable' };
    const url = new URL(`${baseUrl}${endpoint}`);
    url.searchParams.set('timestamp', String(nowImpl()));
    if (query && typeof query === 'object') {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
    timer.unref?.();
    try {
      const init = {
        method,
        headers: { Accept: 'application/json' },
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      };
      if (method === 'POST') {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body || {});
      }
      const res = await fetchImpl(url.href, init);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { ok: false, status: res.status, error: data?.message || data?.msg || `HTTP ${res.status}`, data };
      }
      return { ok: true, data };
    } catch (err) {
      const msg = err?.name === 'AbortError' ? '连接本机网易云服务超时' : `连接本机网易云服务失败：${err?.message || err}`;
      return { ok: false, error: msg };
    } finally {
      clearTimeout(timer);
    }
  }

  function getAuthStatus() {
    return {
      enabled: isEnabled(),
      loggedIn: Boolean(auth.cookie),
      nickname: auth.nickname || '',
      isVip: Number(auth.vipType || 0) > 0,
      updatedAt: auth.updatedAt || null,
      expiresHint: auth.cookie
        ? '已登录（仅本机 0600 保存），如失效请重新扫码'
        : '未登录，请打开 /stage/netease 扫码登录',
    };
  }

  async function refreshAccountProfile(cookieOverride = '') {
    const cookie = String(cookieOverride || auth.cookie || '').trim();
    if (!cookie) return { ok: false, error: '未登录' };
    const res = await apiRequest('/login/status', { method: 'POST', body: { cookie } });
    if (!res.ok) return res;
    const profile = res.data?.data?.profile || res.data?.profile || null;
    const account = res.data?.data?.account || res.data?.account || null;
    if (!profile && !account) return { ok: false, error: '登录态已失效，请重新扫码' };
    saveAuth({
      cookie,
      nickname: String(profile?.nickname || '').trim(),
      userId: Number(profile?.userId || account?.id || 0) || 0,
      vipType: Number(profile?.vipType || account?.vipType || 0) || 0,
    });
    return { ok: true, auth: getAuthStatus() };
  }

  async function startQrLogin() {
    if (!isEnabled()) return { ok: false, error: '网易云音乐本机服务未启用' };
    pruneQrKeys();
    const keyRes = await apiRequest('/login/qr/key', { method: 'GET' });
    const key = String(keyRes.data?.data?.unikey || keyRes.data?.unikey || '').trim();
    if (!keyRes.ok || !key) return { ok: false, error: keyRes.error || '获取登录二维码 Key 失败' };
    const createRes = await apiRequest('/login/qr/create', { method: 'GET', query: { key, qrimg: 'true' } });
    const qrimg = String(createRes.data?.data?.qrimg || '').trim();
    const qrurl = String(createRes.data?.data?.qrurl || '').trim();
    if (!createRes.ok || (!qrimg && !qrurl)) {
      return { ok: false, error: createRes.error || '生成二维码失败' };
    }
    activeQrKeys.set(key, nowImpl());
    return { ok: true, key, qrimg, qrurl };
  }

  async function checkQrLogin(rawKey) {
    if (!isEnabled()) return { ok: false, error: '网易云音乐本机服务未启用' };
    pruneQrKeys();
    const key = String(rawKey || '').trim();
    if (!key || !activeQrKeys.has(key)) {
      return { ok: false, error: '二维码会话无效或已过期，请重新生成' };
    }
    const res = await apiRequest('/login/qr/check', { method: 'GET', query: { key } });
    if (!res.ok) return { ok: false, error: res.error || '查询扫码状态失败' };
    const code = Number(res.data?.code || 0);
    if (code === 800) {
      activeQrKeys.delete(key);
      return { ok: true, code, status: 'expired', message: '二维码已过期，请重新生成', auth: getAuthStatus() };
    }
    if (code === 801) {
      return { ok: true, code, status: 'waiting', message: '等待扫码…', auth: getAuthStatus() };
    }
    if (code === 802) {
      return { ok: true, code, status: 'scanned', message: '已扫码，请在手机网易云 App 确认登录', auth: getAuthStatus() };
    }
    if (code === 803) {
      const cookie = String(res.data?.cookie || '').trim();
      activeQrKeys.delete(key);
      if (!cookie) return { ok: false, error: '登录成功但未返回凭据，请重试' };
      saveAuth({ cookie, nickname: '', userId: 0, vipType: 0 });
      await refreshAccountProfile(cookie);
      return { ok: true, code, status: 'confirmed', message: '登录成功', auth: getAuthStatus() };
    }
    return { ok: true, code, status: 'unknown', message: String(res.data?.message || '等待扫码…'), auth: getAuthStatus() };
  }

  function logout() {
    activeQrKeys.clear();
    clearAuth();
    return { ok: true, auth: getAuthStatus() };
  }

  async function search(rawQuery, { limit = 10, signal } = {}) {
    if (!isEnabled()) return { ok: false, error: '网易云音乐本机服务未启用' };
    const keywords = String(rawQuery || '').trim();
    if (!keywords) return { ok: false, error: '搜索关键词不能为空' };
    const safeLimit = Math.max(1, Math.min(10, Math.floor(Number(limit) || 5)));
    const body = { keywords, type: 1, limit: safeLimit, ...(auth.cookie ? { cookie: auth.cookie } : {}) };
    const res = await apiRequest('/cloudsearch', { method: 'POST', body, signal });
    if (!res.ok) return { ok: false, error: res.error || '搜索歌曲失败' };
    return { ok: true, query: keywords, songs: parseSongs(res.data?.result?.songs, safeLimit) };
  }

  async function getSimilarSongs(songId, { signal } = {}) {
    const id = Number(songId);
    if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, error: '无效的歌曲 ID' };
    const body = { id, ...(auth.cookie ? { cookie: auth.cookie } : {}) };
    const res = await apiRequest('/simi/song', { body, signal });
    return res.ok ? { ok: true, songs: parseSongs(res.data?.songs) } : { ok: false, error: '获取相似歌曲失败' };
  }

  async function resolveSongUrl(rawSongId, { level = 'standard', signal } = {}) {
    if (!isEnabled()) return { ok: false, code: 'DISABLED', error: '网易云音乐本机服务未启用' };
    const songId = Number(rawSongId);
    if (!Number.isInteger(songId) || songId <= 0) return { ok: false, code: 'INVALID_ID', error: '无效的歌曲 ID' };
    const song = { id: songId, ...(auth.cookie ? { cookie: auth.cookie } : {}) };
    let res = await apiRequest('/song/url/v1', { body: { ...song, level }, signal });
    if (signal?.aborted) return { ok: false, error: '已取消' };
    const primaryFailure = songUrlUpstreamFailure(res);
    if (primaryFailure) {
      const br = CLASSIC_SONG_BITRATES.get(level) ?? 320000;
      res = await apiRequest('/song/url', { body: { ...song, br }, signal });
      const fallbackFailure = songUrlUpstreamFailure(res);
      if (fallbackFailure) {
        const keyHint = primaryFailure.includes('Not Found') ? '与 xeapi 密钥' : '';
        return {
          ok: false,
          code: 'UPSTREAM_ERROR',
          error: `本机网易云服务获取播放链接异常（/song/url/v1 ${primaryFailure}，/song/url ${fallbackFailure}；请检查本机 netease-music-api 配置${keyHint}）`,
        };
      }
    }
    const item = res.data.data[0];
    const url = String(item?.url || '').trim();
    if (!url) {
      return {
        ok: false,
        code: 'UNAVAILABLE',
        error: auth.cookie ? '该歌曲暂无版权或需更高会员权限' : '该歌曲需要登录网易云账号或暂无版权',
      };
    }
    if (isTrialOnlyEntry(item)) {
      return {
        ok: false,
        code: 'VIP_TRIAL_ONLY',
        error: auth.cookie ? '该歌曲为会员专享或仅支持试听，已跳过' : '该歌曲需要网易云会员，当前未登录已跳过',
      };
    }
    return {
      ok: true,
      songId,
      url,
      br: Number(item?.br || 0) || 0,
      type: String(item?.type || '').trim(),
      expiresAtMs: nowImpl() + urlTtlMs,
    };
  }

  async function searchAndResolve(rawQuery, { limit = 10, level = 'standard', signal } = {}) {
    const found = await search(rawQuery, { limit, signal });
    if (!found.ok) return found;
    if (found.songs.length === 0) return { ok: false, error: `没有找到与「${found.query}」相关的歌曲` };
    const intent = musicIntent(found.query, found.songs);
    const candidates = rankMusic(found.songs, intent);
    const original = candidates.find((s) => s.isOriginal === true);
    const seed = original || (intent.artists ? intent : candidates[0]);
    const sourceFailures = [];
    let vipBlocked = 0;
    let lastErr = '';
    for (const [i, song] of candidates.entries()) {
      if (signal?.aborted) return { ok: false, error: '已取消' };
      if (intent.artists && song.isOriginal === 'unknown') continue;
      const resolved = await resolveSongUrl(song.id, { level, signal });
      if (resolved.ok) {
        return {
          ok: true, track: neteaseTrack(song, resolved), candidates, candidateIndex: i, seed, sourceFailures,
        };
      }
      sourceFailures.push(sourceFailure('netease', resolved));
      if (resolved.code === 'UPSTREAM_ERROR') return { ...resolved, seed, sourceFailures };
      if (resolved.code === 'VIP_TRIAL_ONLY') vipBlocked += 1;
      lastErr = resolved.error || lastErr;
    }
    if (vipBlocked > 0) {
      return {
        ok: false, seed, sourceFailures,
        code: 'VIP_TRIAL_ONLY',
        error: auth.cookie
          ? `「${found.query}」匹配曲目均为会员专享或仅支持试听，已跳过`
          : `「${found.query}」需要网易云会员或登录账号，请先扫码登录`,
      };
    }
    return { ok: false, code: 'UNAVAILABLE', seed, sourceFailures, error: lastErr || `「${found.query}」暂无可播放音源` };
  }

  async function handleHttpRequest(req, res, pathname, reqUrl, {
    readJsonBody,
    sendJson,
    sendStatic,
    checkControlAuth,
    checkStageAuth,
    issueStageLanCookie,
  } = {}) {
    const method = String(req.method || 'GET').toUpperCase();
    if (pathname === '/stage/netease') {
      if (method !== 'GET') return false;
      const cookie = typeof issueStageLanCookie === 'function' ? issueStageLanCookie(req) : '';
      if (!cookie && typeof checkStageAuth === 'function' && !checkStageAuth(req, reqUrl)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized stage request' });
        return true;
      }
      sendStatic(res, 'text/html; charset=utf-8', renderNeteaseLoginHtml(), cookie ? { 'Set-Cookie': cookie } : null);
      return true;
    }
    if (method === 'GET' && pathname === '/stage/netease.css') {
      sendStatic(res, 'text/css; charset=utf-8', renderNeteaseLoginCss());
      return true;
    }
    if (method === 'GET' && pathname === '/stage/netease.js') {
      sendStatic(res, 'application/javascript; charset=utf-8', renderNeteaseLoginJs());
      return true;
    }

    const isStageApi = pathname.startsWith('/stage/netease/');
    const isControlApi = pathname.startsWith('/control/music/netease');
    if (!isStageApi && !isControlApi) return false;

    if (isStageApi) {
      if (typeof checkStageAuth === 'function' && !checkStageAuth(req, reqUrl)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized stage request' });
        return true;
      }
    } else if (typeof checkControlAuth === 'function' && !checkControlAuth(req, res)) {
      return true;
    }

    const sub = isStageApi
      ? pathname.slice('/stage/netease'.length)
      : pathname.slice('/control/music/netease'.length);

    try {
      if (method === 'GET' && (sub === '' || sub === '/status')) {
        sendJson(res, 200, { ok: true, auth: getAuthStatus() }, { 'Cache-Control': 'no-store' });
        return true;
      }
      if (method === 'POST') {
        const body = typeof readJsonBody === 'function' ? await readJsonBody(req) : {};
        if (sub === '/qr/start') {
          const out = await startQrLogin();
          sendJson(res, out.ok ? 200 : 400, out, { 'Cache-Control': 'no-store' });
          return true;
        }
        if (sub === '/qr/check') {
          const out = await checkQrLogin(body.key);
          sendJson(res, out.ok ? 200 : 400, out, { 'Cache-Control': 'no-store' });
          return true;
        }
        if (sub === '/logout') {
          sendJson(res, 200, logout(), { 'Cache-Control': 'no-store' });
          return true;
        }
        if (sub === '/search') {
          const out = await search(body.query, { limit: body.limit });
          sendJson(res, out.ok ? 200 : 400, out, { 'Cache-Control': 'no-store' });
          return true;
        }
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
    getAuthStatus,
    refreshAccountProfile,
    startQrLogin,
    checkQrLogin,
    logout,
    search,
    getSimilarSongs,
    resolveSongUrl,
    searchAndResolve,
    handleHttpRequest,
  };
}
