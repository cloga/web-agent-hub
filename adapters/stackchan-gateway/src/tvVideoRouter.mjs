import { validatePublicStreamUrl } from './musicPlayer.mjs';

export const TV_APP_CATALOG = Object.freeze(Object.assign(Object.create(null), {
  bilibili: Object.freeze({ label: '云视听小电视 (B站)', pkg: 'com.xiaodianshi.tv.yst' }),
  tencent: Object.freeze({ label: '云视听极光 (腾讯视频)', pkg: 'com.ktcp.video' }),
  iqiyi: Object.freeze({ label: '银河奇异果 (爱奇艺)', pkg: 'com.gitvdemo.video' }),
  youku: Object.freeze({ label: '酷喵影视 (优酷)', pkg: 'com.cibn.tv' }),
  youtube: Object.freeze({ label: 'YouTube TV', pkg: 'com.google.android.youtube.tv' }),
}));

const ALLOWED_MODES = new Set(['auto', 'dlna', 'adb']);
const DIRECT_VIDEO_EXT_RE = /\.(?:mp4|m3u8|webm|mkv)(?:$|[?#])/i;
const SHELL_META_RE = /[;&|`$<>\\'"\r\n\0]/g;
const DLNA_ENTITY_RE = /dlna|dmr/i;
const ADB_ENTITY_RE = /androidtv|android_tv|adb/i;
const TV_ENTITY_HINT_RE = /tv|电视|xiaomi|hisense|sony|lg|samsung|tcl|projector|投影|客厅/i;

function strictEncodeUriComponent(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function buildSafeAdbLaunchCommand({ app, query = '' } = {}) {
  const key = String(app || '').trim().toLowerCase();
  const entry = Object.hasOwn(TV_APP_CATALOG, key) ? TV_APP_CATALOG[key] : null;
  if (!entry) {
    return {
      ok: false,
      error: `不支持的电视应用：${key || '空'}（支持：${Object.keys(TV_APP_CATALOG).join(', ')}）`,
    };
  }
  const safeQuery = String(query || '').replace(SHELL_META_RE, '').trim().slice(0, 120);
  if (key === 'youtube' && safeQuery) {
    const encoded = strictEncodeUriComponent(safeQuery);
    return {
      ok: true,
      app: key,
      label: entry.label,
      pkg: entry.pkg,
      query: safeQuery,
      command: `am start -a android.intent.action.VIEW -d https://www.youtube.com/results?search_query=${encoded} ${entry.pkg}`,
    };
  }
  return {
    ok: true,
    app: key,
    label: entry.label,
    pkg: entry.pkg,
    query: safeQuery,
    command: `monkey -p ${entry.pkg} -c android.intent.category.LAUNCHER 1`,
  };
}

function isDirectVideoStreamUrl(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(text)) return false;
  try {
    const parsed = new URL(text);
    return DIRECT_VIDEO_EXT_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

function isUsableEntity(entity) {
  const st = String(entity?.state || '').trim().toLowerCase();
  return st !== 'unavailable';
}

function discoverTvEntities(devices, { playerEntityId = '', adbEntityId = '' } = {}) {
  const list = Array.isArray(devices) ? devices : [];
  const usable = list.filter((d) => d?.entityId && isUsableEntity(d));
  const hay = (d) => `${d.entityId || ''} ${d.name || ''}`;

  let dlnaTarget = String(playerEntityId || '').trim().toLowerCase();
  if (!dlnaTarget) {
    const dlnaMatch = usable.find((d) => DLNA_ENTITY_RE.test(hay(d)));
    const nonAdbTvMatch = !dlnaMatch
      ? usable.find((d) => !ADB_ENTITY_RE.test(hay(d)) && TV_ENTITY_HINT_RE.test(hay(d)))
      : null;
    const nonAdbAny = !dlnaMatch && !nonAdbTvMatch
      ? usable.find((d) => !ADB_ENTITY_RE.test(hay(d)))
      : null;
    dlnaTarget = (dlnaMatch || nonAdbTvMatch || nonAdbAny)?.entityId || '';
  }

  let adbTarget = String(adbEntityId || '').trim().toLowerCase();
  if (!adbTarget) {
    const adbMatch = usable.find((d) => ADB_ENTITY_RE.test(hay(d)));
    adbTarget = adbMatch?.entityId || '';
  }

  return { dlnaTarget, adbTarget };
}

function inferFallbackApp(query, explicitApp = '') {
  const cleanApp = String(explicitApp || '').trim().toLowerCase();
  if (cleanApp && Object.hasOwn(TV_APP_CATALOG, cleanApp)) return cleanApp;
  const text = String(query || '');
  if (/爱奇艺|奇异果/u.test(text)) return 'iqiyi';
  if (/优酷|酷喵/u.test(text)) return 'youku';
  if (/youtube/i.test(text)) return 'youtube';
  if (/电影|电视剧|剧集|综艺|腾讯|极光/u.test(text)) return 'tencent';
  return 'bilibili';
}

export function createTvVideoRouter({
  homeAssistant,
  ytdlpMedia,
  lookupImpl,
  logger = console,
} = {}) {
  async function runRouteB({ adbTarget, app, query = '', fallbackFrom = '' }) {
    if (!adbTarget) {
      return {
        ok: false,
        error: '未在 Home Assistant 中找到 Android TV (ADB) 电视实体。',
        hint: '请先在电视端开启 ADB 调试，并在 Home Assistant 添加「Android Debug Bridge」集成后重试。',
      };
    }
    const built = buildSafeAdbLaunchCommand({ app, query });
    if (!built.ok) return built;
    const svcRes = await homeAssistant.callService('androidtv', 'adb_command', {
      entity_id: adbTarget,
      command: built.command,
    });
    if (!svcRes?.ok) {
      return {
        ok: false,
        error: svcRes?.error || '通过 ADB 启动电视应用失败。',
        hint: '请确认电视已开机并在 Home Assistant 的 Android Debug Bridge 集成中保持在线。',
      };
    }
    return {
      ok: true,
      route: 'adb',
      entityId: adbTarget,
      app: built.app,
      title: built.label,
      ...(fallbackFrom ? { fallbackFrom } : {}),
    };
  }

  async function playVideo({
    query = '',
    url = '',
    app = '',
    mode = 'auto',
    source = 'auto',
    playerEntityId = '',
    adbEntityId = '',
  } = {}) {
    if (!homeAssistant?.isEnabled?.()) {
      return {
        ok: false,
        error: 'Home Assistant 未启用，无法控制电视播放视频。',
        hint: '请先在网关配置 STACKCHAN_HA_URL 与 STACKCHAN_HA_TOKEN。',
      };
    }

    const cleanQuery = String(query || '').trim();
    const cleanUrl = String(url || '').trim();
    const cleanApp = String(app || '').trim().toLowerCase();
    const cleanMode = String(mode || 'auto').trim().toLowerCase();
    const cleanSource = String(source || 'auto').trim().toLowerCase();

    if (!ALLOWED_MODES.has(cleanMode)) {
      return { ok: false, error: `不支持的电视播放模式：${cleanMode}（支持 auto / dlna / adb）` };
    }
    if (cleanApp && !Object.hasOwn(TV_APP_CATALOG, cleanApp)) {
      return {
        ok: false,
        error: `不支持的电视应用：${cleanApp}（支持：${Object.keys(TV_APP_CATALOG).join(', ')}）`,
      };
    }
    if (!cleanQuery && !cleanUrl && !cleanApp) {
      return { ok: false, error: '请提供视频搜索词（query）、视频链接（url）或电视应用（app）。' };
    }

    const listed = await homeAssistant.listDevices({ domain: 'media_player', includeSensors: false, limit: 50 });
    if (!listed?.ok) {
      return {
        ok: false,
        error: listed?.error || '查询 Home Assistant 媒体播放器实体失败。',
        hint: '请检查 Home Assistant 服务是否在线及访问令牌是否有效。',
      };
    }
    const { dlnaTarget, adbTarget } = discoverTvEntities(listed.devices, { playerEntityId, adbEntityId });

    if (cleanMode === 'adb' || (cleanMode === 'auto' && cleanApp)) {
      return runRouteB({
        adbTarget,
        app: inferFallbackApp(cleanQuery, cleanApp),
        query: cleanQuery,
      });
    }

    // Route A: DLNA direct media_player.play_media
    let videoUrl = '';
    let videoTitle = cleanQuery || '在线视频';
    let routeAError = '';

    if (cleanUrl && isDirectVideoStreamUrl(cleanUrl)) {
      const validated = await validatePublicStreamUrl(cleanUrl, lookupImpl ? { lookupImpl } : {});
      if (!validated.ok) {
        return { ok: false, error: validated.error };
      }
      videoUrl = validated.url;
      videoTitle = cleanQuery || validated.hostname || '在线视频';
    } else {
      if (cleanUrl) {
        const precheck = await validatePublicStreamUrl(cleanUrl, lookupImpl ? { lookupImpl } : {});
        if (!precheck.ok) {
          return { ok: false, error: precheck.error };
        }
      }
      if (!ytdlpMedia || typeof ytdlpMedia.resolveVideo !== 'function') {
        routeAError = '网关未启用 yt-dlp 视频解析服务';
      } else {
        const resolved = await ytdlpMedia.resolveVideo(cleanUrl || cleanQuery, { source: cleanSource });
        if (resolved?.ok && resolved.video?.url) {
          const validatedResolved = await validatePublicStreamUrl(resolved.video.url, lookupImpl ? { lookupImpl } : {});
          if (!validatedResolved.ok) {
            return { ok: false, error: validatedResolved.error };
          }
          videoUrl = validatedResolved.url;
          videoTitle = resolved.video.name || resolved.video.title || videoTitle;
        } else {
          routeAError = resolved?.error || '未能解析到可直投的公开视频流';
        }
      }
    }

    if (videoUrl && dlnaTarget) {
      const mediaContentType = /\.m3u8(?:$|[?#])/i.test(videoUrl) ? 'application/x-mpegURL' : 'video/mp4';
      const playRes = await homeAssistant.callService('media_player', 'play_media', {
        entity_id: dlnaTarget,
        media_content_id: videoUrl,
        media_content_type: mediaContentType,
      });
      if (playRes?.ok) {
        return {
          ok: true,
          route: 'dlna',
          entityId: dlnaTarget,
          title: videoTitle,
          url: videoUrl,
        };
      }
      routeAError = playRes?.error || 'DLNA 投屏播放失败';
      logger?.warn?.(`[tv-video-router] DLNA play_media failed on ${dlnaTarget}: ${routeAError}`);
    } else if (videoUrl && !dlnaTarget) {
      routeAError = '未在 Home Assistant 中找到可用的 DLNA 电视播放器实体';
    }

    if (cleanMode === 'auto' && adbTarget) {
      const fallbackApp = inferFallbackApp(cleanQuery, cleanApp);
      logger?.info?.(`[tv-video-router] Route A failed (${routeAError}); falling back to ADB app=${fallbackApp} on ${adbTarget}`);
      return runRouteB({
        adbTarget,
        app: fallbackApp,
        query: cleanQuery,
        fallbackFrom: routeAError,
      });
    }

    const hint = !dlnaTarget && !adbTarget
      ? '请在 Home Assistant 中添加「DLNA Digital Media Renderer」集成（支持公开视频直投）或「Android Debug Bridge」集成（支持启动电视端 B站/腾讯/爱奇艺/优酷/YouTube）。'
      : '请确认电视已开机并与 Home Assistant 处于同一局域网；若为版权片源，可配置 Android TV (ADB) 集成作为兜底播放方式。';
    return { ok: false, error: routeAError || '无法向电视播放该视频。', hint };
  }

  async function handleHttpRequest(req, res, pathname, _reqUrl, {
    readJsonBody,
    sendJson,
    checkControlAuth,
  } = {}) {
    if (pathname !== '/control/tv/play') return false;
    if (typeof checkControlAuth === 'function' && !checkControlAuth(req, res)) return true;
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
      return true;
    }
    try {
      const body = typeof readJsonBody === 'function' ? await readJsonBody(req) : {};
      const out = await playVideo(body);
      sendJson(res, out.ok ? 200 : 400, out, { 'Cache-Control': 'no-store' });
    } catch (err) {
      sendJson(res, err?.statusCode || 500, { ok: false, error: err?.message || 'Internal Error' });
    }
    return true;
  }

  return {
    playVideo,
    handleHttpRequest,
  };
}
