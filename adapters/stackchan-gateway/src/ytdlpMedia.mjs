import { execFile } from 'node:child_process';
import dns from 'node:dns';
import { validatePublicStreamUrl } from './musicPlayer.mjs';
import { BILIBILI_USER_AGENT } from './musicStreamInput.mjs';
import { rankMusic, sourceFailure, videoIntent } from './musicSourceResolver.mjs';

export const DEFAULT_YTDLP_BIN = 'yt-dlp';
export const DEFAULT_YTDLP_TIMEOUT_MS = 15_000;
export const DEFAULT_YTDLP_MAX_BUFFER = 256 * 1024;
export const DEFAULT_YTDLP_URL_TTL_MS = 10 * 60 * 1000;

const ALLOWED_SOURCES = new Set(['auto', 'ytdlp', 'bilibili', 'youtube']);
const HAS_CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/u;

function parseEnabledFlag(raw, fallback = true) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).trim().toLowerCase();
  if (['0', 'false', 'off', 'no'].includes(s)) return false;
  if (['1', 'true', 'on', 'yes'].includes(s)) return true;
  return fallback;
}

function isDirectHttpUrl(text) {
  return /^https?:\/\//i.test(text);
}

function validateLoopbackProxyUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || /[\x00-\x20\x7f-\x9f]/.test(rawUrl)) return '';
  if (!/^(?:https?|socks5h?):\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?\/?$/i.test(rawUrl)) return '';
  const parsed = URL.parse(rawUrl);
  return parsed && parsed.port !== '0' ? rawUrl : '';
}

function getNetworkArgs(target, validatedProxy, bilibiliCookiesFile = '') {
  const text = String(target);
  const hostname = isDirectHttpUrl(text) ? URL.parse(text)?.hostname.replace(/\.$/, '') : '';
  if (/^bilisearch\d+:/i.test(text) || /(?:^|\.)(?:bilibili\.com|b23\.tv)$/i.test(hostname || '')) {
    return [
      '--user-agent',
      BILIBILI_USER_AGENT,
      '--add-headers',
      'Referer:https://www.bilibili.com/',
      ...(bilibiliCookiesFile ? ['--cookies', bilibiliCookiesFile] : []),
    ];
  }
  return validatedProxy ? ['--proxy', validatedProxy] : [];
}

export function buildYtdlpArgs(target, validatedProxy = '', { bilibiliCookiesFile = '' } = {}) {
  return [
    '--no-playlist',
    '--no-warnings',
    '--skip-download',
    '--ignore-errors',
    '-f',
    'bestaudio/best',
    '--print',
    '%(title)j\t%(uploader)j\t%(duration)s\t%(url)s',
    '--socket-timeout',
    '10',
    ...getNetworkArgs(target, validatedProxy, bilibiliCookiesFile),
    '--',
    String(target),
  ];
}

export function buildYtdlpVideoArgs(target, validatedProxy = '', { bilibiliCookiesFile = '' } = {}) {
  return [
    '--no-playlist',
    '--no-warnings',
    '--skip-download',
    '-f',
    'best[ext=mp4][vcodec!=none][acodec!=none]/best[vcodec!=none][acodec!=none]/best',
    '--print',
    '%(title)s\t%(uploader)s\t%(webpage_url)s\t%(url)s',
    '--socket-timeout',
    '10',
    ...getNetworkArgs(target, validatedProxy, bilibiliCookiesFile),
    '--',
    String(target),
  ];
}

function parseYtdlpOutput(stdout, fallbackTitle) {
  const tracks = [];
  const read = (value) => {
    if (value === 'NA' || value === 'null') return '';
    return value.startsWith('"') ? JSON.parse(value) : value;
  };
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (tracks.length === 5) break;
    const parts = line.split('\t');
    if (parts.length < 3 || parts.length > 4 || !isDirectHttpUrl(parts.at(-1))) continue;
    try {
      const title = read(parts[0]) || fallbackTitle || '未知音频';
      const artists = read(parts[1]);
      const name = artists && !title.includes(artists) ? `${title} - ${artists}` : title;
      tracks.push({ title, artists, name: name.slice(0, 160), input: parts.at(-1), durationMs: Number(parts[2]) * 1000 || 0 });
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
    }
  }
  return tracks;
}

function parseYtdlpVideoOutput(stdout, fallbackTitle = '') {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const rawTitle = parts[0] === 'NA' ? '' : parts[0].trim();
    const rawUploader = parts[1] === 'NA' ? '' : parts[1].trim();
    const hasWebpage = parts.length >= 4;
    const rawWebpage = hasWebpage && parts[2] !== 'NA' ? parts[2].trim() : '';
    const streamUrl = (hasWebpage ? parts.slice(3).join('\t') : parts[2]).trim();
    if (!streamUrl) continue;
    const title = rawTitle || fallbackTitle || '未知视频';
    const name = rawUploader && !title.includes(rawUploader) ? `${title} - ${rawUploader}` : title;
    const webpageUrl = isDirectHttpUrl(rawWebpage) ? rawWebpage : '';
    return {
      title,
      uploader: rawUploader,
      name: name.slice(0, 160),
      url: streamUrl,
      ...(webpageUrl ? { webpageUrl } : {}),
    };
  }
  return null;
}

function runExecFile(execFileImpl, bin, args, opts) {
  return new Promise((resolve) => {
    try {
      execFileImpl(bin, args, opts, (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            code: err.code || '',
            killed: Boolean(err.killed),
            // --ignore-errors can yield complete rows alongside per-item failures.
            stdout: err.code === 1 && !err.killed && !err.signal ? String(stdout || '') : '',
            error: String(stderr || err.message || err).trim().slice(0, 240),
          });
          return;
        }
        resolve({ ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    } catch (err) {
      resolve({ ok: false, code: err?.code || '', error: String(err?.message || err).slice(0, 240) });
    }
  });
}

export function createYtdlpMediaClient({
  bin = process.env.STACKCHAN_YTDLP_BIN || DEFAULT_YTDLP_BIN,
  enabled = process.env.STACKCHAN_YTDLP_ENABLED,
  proxyUrl = process.env.STACKCHAN_YTDLP_PROXY,
  bilibiliCookiesFile = '',
  getBilibiliCookiesFile = null,
  timeoutMs = DEFAULT_YTDLP_TIMEOUT_MS,
  maxBuffer = DEFAULT_YTDLP_MAX_BUFFER,
  urlTtlMs = DEFAULT_YTDLP_URL_TTL_MS,
  execFileImpl = execFile,
  lookupImpl = dns.promises.lookup,
  nowImpl = Date.now,
  logger = console,
} = {}) {
  const resolvedBin = String(bin || DEFAULT_YTDLP_BIN).trim() || DEFAULT_YTDLP_BIN;
  const isClientEnabled = parseEnabledFlag(enabled, true);
  const validatedProxy = validateLoopbackProxyUrl(proxyUrl);
  if (proxyUrl && !validatedProxy) logger?.warn?.('[ytdlp-media] ignoring invalid STACKCHAN_YTDLP_PROXY (expected a credential-free loopback proxy URL)');
  const safeTimeoutMs = Math.max(2000, Math.min(30_000, Math.floor(Number(timeoutMs) || DEFAULT_YTDLP_TIMEOUT_MS)));
  const safeMaxBuffer = Math.max(16 * 1024, Math.min(1024 * 1024, Math.floor(Number(maxBuffer) || DEFAULT_YTDLP_MAX_BUFFER)));
  let cachedAvailable = isClientEnabled ? null : false;

  const isEnabled = () => isClientEnabled;
  const resolveBilibiliCookiesFile = () => {
    const raw = typeof getBilibiliCookiesFile === 'function' ? getBilibiliCookiesFile() : bilibiliCookiesFile;
    const clean = typeof raw === 'string' ? raw.trim() : '';
    return clean && !/[\0\r\n]/.test(clean) ? clean : '';
  };

  async function isAvailable({ force = false } = {}) {
    if (!isClientEnabled) {
      cachedAvailable = false;
      return false;
    }
    if (!force && typeof cachedAvailable === 'boolean') return cachedAvailable;
    const res = await runExecFile(execFileImpl, resolvedBin, ['--version'], {
      timeout: Math.min(5000, safeTimeoutMs),
      windowsHide: true,
      maxBuffer: 64 * 1024,
    });
    cachedAvailable = res.ok;
    return cachedAvailable;
  }

  function getStatus() {
    return {
      enabled: isClientEnabled,
      available: cachedAvailable,
      bin: resolvedBin,
      bilibiliLoggedIn: Boolean(resolveBilibiliCookiesFile()),
    };
  }

  async function resolveTarget(target, fallbackTitle, sourcePlatform, { intent, discovery, signal }) {
    if (signal?.aborted) return { ok: false, error: '已取消' };
    const args = buildYtdlpArgs(target, validatedProxy, { bilibiliCookiesFile: resolveBilibiliCookiesFile() });
    const res = await runExecFile(execFileImpl, resolvedBin, args, {
      timeout: safeTimeoutMs,
      windowsHide: true,
      maxBuffer: safeMaxBuffer,
      signal,
    });
    if (signal?.aborted) return { ok: false, error: '已取消' };
    const partial = !res.ok && res.stdout && /^bilisearch\d+:/.test(target);
    if (!res.ok && !partial) {
      if (res.code === 'ENOENT') {
        cachedAvailable = false;
        return { ok: false, missingBin: true, error: `yt-dlp 未安装或不可用（${resolvedBin}）` };
      }
      const msg = res.killed ? 'yt-dlp 解析音频超时' : `yt-dlp 解析音频失败：${sourceFailure(sourcePlatform, res).reason}`;
      return { ok: false, error: msg };
    }
    cachedAvailable = true;
    const parsed = parseYtdlpOutput(res.stdout, fallbackTitle);
    const ranked = isDirectHttpUrl(target) ? parsed
      : rankMusic(parsed, intent || (discovery ? {} : videoIntent(fallbackTitle, parsed)), { video: true, discovery });
    const tracks = [];
    let error = !ranked.length && (res.stderr || res.error) ? `yt-dlp 解析音频失败：${sourceFailure(sourcePlatform, res.stderr || res.error).reason}`
      : 'yt-dlp 未返回可用的音频流地址';
    for (const song of ranked) {
      if (signal?.aborted) break;
      const validated = await validatePublicStreamUrl(song.input, { lookupImpl });
      if (signal?.aborted) return { ok: false, error: '已取消' };
      if (!validated.ok) { error = validated.error; continue; }
      tracks.push({ ...song, kind: 'url', source: 'ytdlp', sourcePlatform, input: validated.url, urlExpiresAtMs: nowImpl() + urlTtlMs });
    }
    if (!tracks.length) return { ok: false, error };
    return { ok: true, track: tracks[0], alternatives: tracks.slice(1),
      ...(partial ? { partialFailure: sourceFailure(sourcePlatform, res) } : {}) };
  }

  async function searchAndResolve(query, { source = 'auto', intent, discovery = false, signal } = {}) {
    if (!isClientEnabled) {
      return { ok: false, error: 'yt-dlp 通用音频解析服务未启用' };
    }
    const cleanQuery = String(query || '').trim();
    if (!cleanQuery || /[\0\r\n]/.test(cleanQuery) || cleanQuery.length > 512) {
      return { ok: false, error: '无效的搜索关键词或媒体链接' };
    }
    const cleanSource = String(source || 'auto').trim().toLowerCase();
    if (!ALLOWED_SOURCES.has(cleanSource)) {
      return { ok: false, error: `不支持的音频来源：${cleanSource}` };
    }

    if (isDirectHttpUrl(cleanQuery)) {
      const validatedInput = await validatePublicStreamUrl(cleanQuery, { lookupImpl });
      if (!validatedInput.ok) {
        return { ok: false, error: validatedInput.error };
      }
      const platform = /(?:^|\.)(?:bilibili\.com|b23\.tv)$/.test(validatedInput.hostname) ? 'bilibili'
        : /(?:^|\.)(?:youtube\.com|youtu\.be)$/.test(validatedInput.hostname) ? 'youtube' : 'ytdlp';
      return resolveTarget(validatedInput.url, validatedInput.hostname, platform, { signal });
    }

    const platforms = ['youtube', 'bilibili'].includes(cleanSource) ? [cleanSource]
      : HAS_CJK_RE.test(cleanQuery) ? ['bilibili', 'youtube'] : ['youtube', 'bilibili'];
    const sourceFailures = [];
    let lastError = '未找到可播放音频', substitute;
    for (const [index, platform] of platforms.entries()) {
      if (signal?.aborted) return { ok: false, error: '已取消' };
      const target = `${platform === 'bilibili' ? 'bilisearch5' : 'ytsearch1'}:${cleanQuery}`;
      const res = await resolveTarget(target, cleanQuery, platform, { intent, discovery, signal });
      if (signal?.aborted) return { ok: false, error: '已取消' };
      if (res.ok) {
        if (res.partialFailure) sourceFailures.push(res.partialFailure);
        if (res.track.isOriginal !== false) return { ...res, sourceFailures, nextSource: platforms[index + 1] };
        substitute ||= res;
        continue;
      }
      lastError = res.error || lastError;
      sourceFailures.push(sourceFailure(platform, res));
      if (res.missingBin) break;
      logger?.warn?.(`[ytdlp-media] ${platform} failed: ${sourceFailures.at(-1).reason}`);
    }
    return substitute ? { ...substitute, sourceFailures } : { ok: false, error: lastError, sourceFailures };
  }

  async function resolveVideoTarget(target, fallbackTitle = '', resolvedSource = 'ytdlp') {
    const args = buildYtdlpVideoArgs(target, validatedProxy, { bilibiliCookiesFile: resolveBilibiliCookiesFile() });
    const res = await runExecFile(execFileImpl, resolvedBin, args, {
      timeout: safeTimeoutMs,
      windowsHide: true,
      maxBuffer: safeMaxBuffer,
    });
    if (!res.ok) {
      if (res.code === 'ENOENT') {
        cachedAvailable = false;
        return { ok: false, missingBin: true, error: `yt-dlp 未安装或不可用（${resolvedBin}）` };
      }
      const msg = res.killed ? 'yt-dlp 解析视频超时' : (res.error || 'yt-dlp 解析视频失败');
      return { ok: false, error: msg };
    }
    cachedAvailable = true;
    const parsed = parseYtdlpVideoOutput(res.stdout, fallbackTitle);
    if (!parsed) {
      return { ok: false, error: 'yt-dlp 未返回可用的视频流地址' };
    }
    const validated = await validatePublicStreamUrl(parsed.url, { lookupImpl });
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }
    return {
      ok: true,
      video: {
        title: parsed.title,
        uploader: parsed.uploader,
        name: parsed.name,
        url: validated.url,
        source: resolvedSource,
        ...(parsed.webpageUrl ? { webpageUrl: parsed.webpageUrl } : {}),
      },
    };
  }

  async function resolveVideo(rawQueryOrUrl, { source = 'auto' } = {}) {
    if (!isClientEnabled) {
      return { ok: false, error: 'yt-dlp 通用视频解析服务未启用' };
    }
    const cleanQuery = String(rawQueryOrUrl || '').trim();
    if (!cleanQuery || /[\0\r\n]/.test(cleanQuery) || cleanQuery.length > 512) {
      return { ok: false, error: '无效的视频关键词或链接' };
    }
    const cleanSource = String(source || 'auto').trim().toLowerCase();
    if (!ALLOWED_SOURCES.has(cleanSource)) {
      return { ok: false, error: `不支持的视频来源：${cleanSource}` };
    }

    if (isDirectHttpUrl(cleanQuery)) {
      const validatedInput = await validatePublicStreamUrl(cleanQuery, { lookupImpl });
      if (!validatedInput.ok) {
        return { ok: false, error: validatedInput.error };
      }
      return resolveVideoTarget(validatedInput.url, validatedInput.hostname, cleanSource === 'auto' ? 'ytdlp' : cleanSource);
    }

    let targets;
    if (cleanSource === 'bilibili') {
      targets = [{ target: `bilisearch1:${cleanQuery}`, source: 'bilibili' }];
    } else if (cleanSource === 'youtube') {
      targets = [{ target: `ytsearch1:${cleanQuery}`, source: 'youtube' }];
    } else if (HAS_CJK_RE.test(cleanQuery)) {
      targets = [
        { target: `bilisearch1:${cleanQuery}`, source: 'bilibili' },
        { target: `ytsearch1:${cleanQuery}`, source: 'youtube' },
      ];
    } else {
      targets = [
        { target: `ytsearch1:${cleanQuery}`, source: 'youtube' },
        { target: `bilisearch1:${cleanQuery}`, source: 'bilibili' },
      ];
    }

    let lastError = '未找到可播放视频';
    for (const item of targets) {
      const res = await resolveVideoTarget(item.target, cleanQuery, item.source);
      if (res.ok) return res;
      lastError = res.error || lastError;
      if (res.missingBin) return { ok: false, error: lastError };
      logger?.warn?.(`[ytdlp-media] video target ${item.target.slice(0, 48)} failed: ${lastError}`);
    }
    return { ok: false, error: lastError };
  }

  return {
    isEnabled,
    isAvailable,
    getStatus,
    searchAndResolve,
    resolveVideo,
  };
}
