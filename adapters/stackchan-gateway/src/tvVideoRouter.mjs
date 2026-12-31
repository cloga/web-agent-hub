import { validatePublicStreamUrl } from './musicPlayer.mjs';
import {
  appHomeCommand, discoverTvEntities, globalSearchCommand, normalizeTvEntityOverrides,
  safeAdbQuery, sendAcknowledgedAdbCommand, TV_MEDIA_ENTITY_OPTIONS,
} from './tvPlaybackShared.mjs';

export const TV_APP_CATALOG = Object.freeze(Object.assign(Object.create(null), {
  xiaomi: Object.freeze({ label: '小米影视 / 全局搜索', pkg: 'com.mitv.video', fallbackPkgs: Object.freeze(['com.mitv.tvhome']) }),
  mango: Object.freeze({ label: '芒果TV', pkg: 'com.hunantv.license' }),
  bilibili: Object.freeze({ label: '云视听小电视 (B站)', pkg: 'com.xiaodianshi.tv.yst' }),
  tencent: Object.freeze({ label: '云视听极光 (腾讯视频)', pkg: 'com.ktcp.video' }),
  iqiyi: Object.freeze({ label: '银河奇异果 (爱奇艺)', pkg: 'com.gitvdemo.video' }),
  youku: Object.freeze({ label: '酷喵影视 (优酷)', pkg: 'com.cibn.tv' }),
  youtube: Object.freeze({ label: 'YouTube TV', pkg: 'com.google.android.youtube.tv' }),
}));

const ALLOWED_MODES = new Set(['auto', 'dlna', 'adb']);
const DIRECT_VIDEO_EXT_RE = /\.(?:mp4|m3u8|webm|mkv)(?:$|[?#])/i;
const NO_ADB_TARGET = '未在 Home Assistant 中找到在线的 Android TV (ADB) 电视实体。';
const NO_DLNA_TARGET = '未在 Home Assistant 中找到可用的 DLNA 电视播放器实体。';
const ADB_SETUP_HINT = '在小米电视「设置 → 关于」连续点击系统版本以启用开发者选项；在「设置 → 开发者选项」开启 ADB 调试（部分机型位于「账号与安全」）。在同一局域网的 Home Assistant「设置 → 设备与服务 → 添加集成」选择「Android Debug Bridge」，填入电视 IP，并在电视上确认授权；接入后即可使用小米会员片库。';

function strictEncodeUriComponent(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function manualSearchHint(label, query) {
  return query
    ? `已打开 ${label}，当前电视无法通过此应用直搜，请用遥控器搜索并点选《${query}》。`
    : `已打开 ${label}，请用遥控器选片。`;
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
  const safeQuery = safeAdbQuery(query);
  let searchCommand = '';
  if (safeQuery && key === 'xiaomi') {
    searchCommand = globalSearchCommand(safeQuery);
  } else if (safeQuery && key === 'mango') {
    searchCommand = `am start -a android.intent.action.SEARCH --es query '${safeQuery}' ${entry.pkg}`;
  } else if (safeQuery && (key === 'tencent' || key === 'youtube')) {
    const encoded = strictEncodeUriComponent(safeQuery);
    const uri = key === 'tencent'
      ? `tenvideo2://?action=9&search_key=${encoded}`
      : `https://www.youtube.com/results?search_query=${encoded}`;
    searchCommand = `am start -a android.intent.action.VIEW -d '${uri}' ${entry.pkg}`;
  }
  return {
    ok: true,
    app: key,
    label: entry.label,
    pkg: entry.pkg,
    query: safeQuery,
    command: searchCommand || appHomeCommand(entry.pkg),
    searchSupported: Boolean(searchCommand),
    manualStepHint: searchCommand
      ? '已向电视发送搜索请求，如未自动起播，请用遥控器确认选片。'
      : manualSearchHint(entry.label, safeQuery),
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

function inferPreferredApp(query, explicitApp, defaultApp) {
  if (explicitApp) return explicitApp;
  if (/芒果|后会友期|后会有期/u.test(query)) return 'mango';
  if (/爱奇艺|奇异果/u.test(query)) return 'iqiyi';
  if (/腾讯|极光/u.test(query)) return 'tencent';
  if (/优酷|酷喵/u.test(query)) return 'youku';
  if (/b站|哔哩|bilibili/iu.test(query)) return 'bilibili';
  if (/youtube/i.test(query)) return 'youtube';
  if (/小米/u.test(query)) return 'xiaomi';
  return defaultApp;
}

export function createTvVideoRouter({
  homeAssistant,
  ytdlpMedia,
  lookupImpl,
  logger = console,
  defaultApp = process.env.STACKCHAN_TV_DEFAULT_APP,
} = {}) {
  const configuredApp = String(defaultApp || '').trim().toLowerCase();
  const nativeDefault = Object.hasOwn(TV_APP_CATALOG, configuredApp) ? configuredApp : 'xiaomi';
  if (configuredApp && configuredApp !== nativeDefault) {
    logger?.warn?.('[tv-video-router] invalid STACKCHAN_TV_DEFAULT_APP; using xiaomi');
  }
  const validateUrl = (url) => validatePublicStreamUrl(url, lookupImpl ? { lookupImpl } : {});

  async function trySearchableFallbackApps(adbTarget, query) {
    for (const candidate of ['tencent', 'mango']) {
      const alt = buildSafeAdbLaunchCommand({ app: candidate, query });
      if (!alt.ok || !alt.searchSupported) continue;
      let res = await sendAcknowledgedAdbCommand(homeAssistant, adbTarget, alt.command);
      if (res.rejected && candidate === 'tencent') {
        res = await sendAcknowledgedAdbCommand(homeAssistant, adbTarget, alt.command.replace('android.intent.action.VIEW', 'com.tencent.qqlivetv.open'));
      }
      if (res.ok) return { built: alt, result: res };
      if (!res.rejected) return { built: alt, result: res };
    }
    return null;
  }

  async function runRouteB({ adbTarget, app, query, explicitApp = false, fallbackFrom }) {
    if (!adbTarget) return { ok: false, error: NO_ADB_TARGET, hint: ADB_SETUP_HINT };
    let built = buildSafeAdbLaunchCommand({ app, query });
    if (!built.ok) return built;
    let result = await sendAcknowledgedAdbCommand(homeAssistant, adbTarget, built.command);
    if (result.rejected && app === 'tencent' && built.searchSupported) {
      // Some Tencent TV releases register the vendor action instead of ACTION_VIEW.
      result = await sendAcknowledgedAdbCommand(homeAssistant, adbTarget, built.command.replace('android.intent.action.VIEW', 'com.tencent.qqlivetv.open'));
      if (result.rejected) {
        result = await sendAcknowledgedAdbCommand(homeAssistant, adbTarget, `am start -a android.intent.action.SEARCH --es query '${built.query}' ${built.pkg}`);
      }
    }
    let { searchSupported, manualStepHint } = built;
    if (result.rejected && searchSupported) {
      logger?.info?.(`[tv-video-router] ${app} search intent rejected; opening the app home`);
      result = await sendAcknowledgedAdbCommand(homeAssistant, adbTarget, appHomeCommand(built.pkg));
      searchSupported = false;
      manualStepHint = manualSearchHint(built.label, built.query);
    }
    if (result.rejected && app === 'xiaomi' && !explicitApp && built.query) {
      const altHit = await trySearchableFallbackApps(adbTarget, built.query);
      if (altHit) {
        built = altHit.built;
        result = altHit.result;
        searchSupported = true;
        manualStepHint = built.manualStepHint;
      }
    }
    if (result.rejected) {
      const fallbackPkgs = TV_APP_CATALOG[built.app]?.fallbackPkgs || [];
      for (const fallbackPkg of fallbackPkgs) {
        result = await sendAcknowledgedAdbCommand(homeAssistant, adbTarget, appHomeCommand(fallbackPkg));
        if (result.ok) {
          searchSupported = false;
          manualStepHint = manualSearchHint(built.label, built.query);
          break;
        }
        if (!result.rejected) break;
      }
    }
    if (!result.ok) {
      return {
        ok: false,
        error: result.rejected ? '电视未能打开请求的应用或搜索页面。' : result.error,
        hint: '请确认电视已开机、已安装所选应用，并在 Home Assistant 的「Android Debug Bridge」集成中保持在线。',
        ...(fallbackFrom ? { fallbackFrom } : {}),
      };
    }
    return {
      ok: true,
      route: 'adb',
      entityId: adbTarget,
      app: built.app,
      title: built.label,
      searchSupported,
      manualStepHint,
      ...(fallbackFrom ? { fallbackFrom } : {}),
    };
  }

  async function runRouteA({ dlnaTarget, query, publicUrl, source, fallbackFrom }) {
    const fail = (error, hint = '请确认电视已开机且与 Home Assistant 位于同一局域网。') => ({
      ok: false, error, hint, ...(fallbackFrom ? { fallbackFrom } : {}),
    });
    if (!dlnaTarget) return fail(NO_DLNA_TARGET, '请在 Home Assistant 添加「DLNA Digital Media Renderer」集成以投放公开视频。');
    let videoUrl = publicUrl?.url || '';
    let title = query || publicUrl?.hostname || '在线视频';
    if (!isDirectVideoStreamUrl(videoUrl)) {
      if (!videoUrl && !query) return fail('仅指定 App 需要 Android TV (ADB)；DLNA 需要片名或公开 URL。', ADB_SETUP_HINT);
      if (typeof ytdlpMedia?.resolveVideo !== 'function') return fail('网关未启用 yt-dlp 视频解析服务。');
      const resolved = await ytdlpMedia.resolveVideo(videoUrl || query, { source });
      if (!resolved?.ok || !resolved.video?.url) return fail(resolved?.error || '未能解析到可直投的公开视频流。');
      const validated = await validateUrl(resolved.video.url);
      if (!validated.ok) return { ...fail(validated.error), code: 'INVALID_STREAM_URL' };
      videoUrl = validated.url;
      title = resolved.video.name || resolved.video.title || title;
    }
    const playRes = await homeAssistant.callService('media_player', 'play_media', {
      entity_id: dlnaTarget,
      media_content_id: videoUrl,
      media_content_type: /\.m3u8(?:$|[?#])/i.test(videoUrl) ? 'application/x-mpegURL' : 'video/mp4',
    });
    if (!playRes?.ok) {
      const error = playRes?.error || 'DLNA 投屏播放失败。';
      logger?.warn?.(`[tv-video-router] DLNA play_media failed on ${dlnaTarget}: ${error}`);
      return fail(error);
    }
    return {
      ok: true, route: 'dlna', entityId: dlnaTarget, title, url: videoUrl,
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
    const targets = normalizeTvEntityOverrides({ playerEntityId, adbEntityId });
    if (targets.error) return { ok: false, error: targets.error };

    const publicUrl = cleanUrl && cleanMode !== 'adb' ? await validateUrl(cleanUrl) : null;
    if (publicUrl && !publicUrl.ok) return { ok: false, error: publicUrl.error };
    const listed = await homeAssistant.listDevices(TV_MEDIA_ENTITY_OPTIONS);
    if (!listed?.ok) {
      return {
        ok: false,
        error: listed?.error || '查询 Home Assistant 媒体播放器实体失败。',
        hint: '请检查 Home Assistant 服务是否在线及访问令牌是否有效。',
      };
    }
    const { dlnaTarget, adbTarget } = discoverTvEntities(listed.devices, targets);

    const adbArgs = { adbTarget, app: inferPreferredApp(cleanQuery, cleanApp, nativeDefault), query: cleanQuery, explicitApp: Boolean(cleanApp) };
    const dlnaArgs = { dlnaTarget, query: cleanQuery, publicUrl, source: cleanSource };
    if (cleanMode === 'adb') return runRouteB(adbArgs);
    if (cleanMode === 'dlna') return runRouteA(dlnaArgs);
    if (!adbTarget && !dlnaTarget) return { ok: false, error: `${NO_ADB_TARGET}${NO_DLNA_TARGET}`, hint: ADB_SETUP_HINT };

    if (publicUrl) {
      const cast = await runRouteA(dlnaArgs);
      if (cast.ok || cast.code === 'INVALID_STREAM_URL' || !adbTarget) return cast;
      return runRouteB({ ...adbArgs, fallbackFrom: cast.error });
    }
    const native = await runRouteB(adbArgs);
    if (native.ok || !dlnaTarget || !cleanQuery) return native;
    return runRouteA({ ...dlnaArgs, fallbackFrom: native.error });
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
