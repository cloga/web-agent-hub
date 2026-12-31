import { execFile } from 'node:child_process';
import dns from 'node:dns';
import { validatePublicStreamUrl } from './musicPlayer.mjs';

export const DEFAULT_YTDLP_BIN = 'yt-dlp';
export const DEFAULT_YTDLP_TIMEOUT_MS = 15_000;
export const DEFAULT_YTDLP_MAX_BUFFER = 256 * 1024;
export const DEFAULT_YTDLP_URL_TTL_MS = 10 * 60 * 1000;

const ALLOWED_SOURCES = new Set(['auto', 'ytdlp', 'bilibili', 'youtube']);
const HAS_CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/u;
const BILIBILI_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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
  if (/^bilisearch1:/i.test(text) || /(?:^|\.)(?:bilibili\.com|b23\.tv)$/i.test(hostname || '')) {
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
    '-f',
    'bestaudio/best',
    '--print',
    '%(title)s\t%(uploader)s\t%(url)s',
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

function parseYtdlpOutput(stdout, fallbackTitle = '') {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const rawTitle = parts[0] === 'NA' ? '' : parts[0].trim();
    const rawUploader = parts[1] === 'NA' ? '' : parts[1].trim();
    const streamUrl = parts.slice(2).join('\t').trim();
    if (!streamUrl) continue;
    const title = rawTitle || fallbackTitle || '未知音频';
    const name = rawUploader && !title.includes(rawUploader) ? `${title} - ${rawUploader}` : title;
    return { title, uploader: rawUploader, name: name.slice(0, 160), url: streamUrl };
  }
  return null;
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

  async function resolveTarget(target, fallbackTitle = '') {
    const args = buildYtdlpArgs(target, validatedProxy, { bilibiliCookiesFile: resolveBilibiliCookiesFile() });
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
      const msg = res.killed ? 'yt-dlp 解析音频超时' : (res.error || 'yt-dlp 解析音频失败');
      return { ok: false, error: msg };
    }
    cachedAvailable = true;
    const parsed = parseYtdlpOutput(res.stdout, fallbackTitle);
    if (!parsed) {
      return { ok: false, error: 'yt-dlp 未返回可用的音频流地址' };
    }
    const validated = await validatePublicStreamUrl(parsed.url, { lookupImpl });
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }
    const rawTarget = String(target || '').toLowerCase();
    const sourcePlatform = rawTarget.startsWith('bilisearch') || rawTarget.includes('bilibili.com') || rawTarget.includes('b23.tv')
      ? 'bilibili'
      : (rawTarget.startsWith('ytsearch') || rawTarget.includes('youtube.com') || rawTarget.includes('youtu.be') ? 'youtube' : 'ytdlp');
    return {
      ok: true,
      track: {
        kind: 'url',
        source: 'ytdlp',
        sourcePlatform,
        title: parsed.title,
        artists: parsed.uploader || '',
        name: parsed.name,
        input: validated.url,
        urlExpiresAtMs: nowImpl() + urlTtlMs,
      },
    };
  }

  async function searchAndResolve(query, { source = 'auto' } = {}) {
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
      return resolveTarget(validatedInput.url, validatedInput.hostname);
    }

    let targets;
    if (cleanSource === 'bilibili') {
      targets = [`bilisearch1:${cleanQuery}`];
    } else if (cleanSource === 'youtube') {
      targets = [`ytsearch1:${cleanQuery}`];
    } else if (HAS_CJK_RE.test(cleanQuery)) {
      targets = [`bilisearch1:${cleanQuery}`, `ytsearch1:${cleanQuery}`];
    } else {
      targets = [`ytsearch1:${cleanQuery}`, `bilisearch1:${cleanQuery}`];
    }

    let lastError = '未找到可播放音频';
    for (const target of targets) {
      const res = await resolveTarget(target, cleanQuery);
      if (res.ok) return res;
      lastError = res.error || lastError;
      if (res.missingBin) return { ok: false, error: lastError };
      logger?.warn?.(`[ytdlp-media] target ${target.slice(0, 48)} failed: ${lastError}`);
    }
    return { ok: false, error: lastError };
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
