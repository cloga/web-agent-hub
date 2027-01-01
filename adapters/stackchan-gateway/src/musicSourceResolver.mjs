const VARIANT = /翻唱|伴奏|混剪|串烧|剪辑|纯音乐|铃声|变速|加速版|降调|cover|remix|karaoke|\bdj\b|AI[版翻]/iu;
const NON_SONG = /口播|解说|教学|教程|reaction|采访|预告片|歌曲合集|小时循环/iu;
const FULL = /原唱|原版|完整版|无损|官方|official|full audio/iu;
const VIDEO_SOURCES = new Set(['bilibili', 'youtube', 'ytdlp']);

export const normalized = (text) => String(text || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const credits = (song) => String(song?.artists || '').split(/[/、,，&]/u).map((s) => s.trim());
export const primaryArtist = (song) => credits(song)[0];

export function songKey(song) {
  const artist = normalized(primaryArtist(song));
  const raw = normalized(song.title || song.name);
  const title = raw.replace(artist, '').replace(/完整版|无损|原版|官方|歌词版|official|audio|mv/g, '') || raw;
  return title ? `${title}:${artist}` : '';
}

export function sourceFailure(source, error) {
  const text = String(error?.code || '') + ' ' + String(error?.error || error?.message || error);
  const status = text.match(/HTTP(?: error)?[\s_]+(\d{3})/i);
  let reason = 'unavailable';
  if (status) reason = `http_${status[1]}`;
  else if (/ECONNRESET|connection_reset|reset by peer|连接已重置/i.test(text)) reason = 'connection_reset';
  else if (/timed? ?out|超时/i.test(text)) reason = 'timeout';
  else if (/VIP_TRIAL_ONLY|试听/.test(text)) reason = '仅试听';
  else if (/UNAVAILABLE|无版权/.test(text)) reason = '无版权';
  else if (/blocked/i.test(text)) reason = 'blocked';
  return { source, reason };
}

function videoCredit(text) {
  const match = text.match(/^([\p{L}\p{N}· ]{1,24})\s*《([^》]+)》/u);
  return match ? { title: match[2], artists: match[1].trim() } : null;
}

export function videoIntent(query, songs) {
  return musicIntent(query, songs.map((s) => videoCredit(s.title)).filter(Boolean));
}

// Use a catalog title to disambiguate both “歌手的歌名” and “歌名 歌手”.
export function musicIntent(query, songs = []) {
  const q = normalized(query);
  const explicit = query.match(/^([^《]*)《([^》]+)》\s*$/u);
  if (explicit) return { title: explicit[2].trim(), artists: explicit[1].trim().replace(/的$/u, '') };
  const bare = { title: query, artists: '' };
  const terms = query.trim().split(/\s+/u);
  const titles = songs.map((song) => ({ song, title: song.title?.split(/[(（【]/u)[0].trim() || '' }))
    .sort((a, b) => b.title.length - a.title.length);
  let requested;
  for (const { song, title } of titles) {
    const key = normalized(title);
    if (!key) continue;
    if (q === key) return { title, artists: '' };
    if (!q.startsWith(key) && !q.endsWith(key)) continue;
    const other = q.replace(key, '').replace(/^的|的$/gu, '');
    const artist = credits(song).find((name) => name && normalized(name) === other);
    if (artist) return { title, artists: artist };
    if (other && ((terms.length === 2 && terms.some((term) => normalized(term) === key)) || q.endsWith(`的${key}`))) {
      requested ||= { title, artists: other };
    }
  }
  if (requested) return requested;
  // Without a matching catalog title, a space may separate genre/era terms.
  // Never split bare titles at 的 without an independent title match.
  if (songs.length || terms.length !== 2 || !/[\u3400-\u9fff]/u.test(query)) return bare;
  return { artists: terms[0], title: terms[1], tentative: true };
}

export function rankMusic(songs, intent, { video = false, discovery = false } = {}) {
  const title = normalized(intent.title);
  const supported = !intent.tentative || songs.some((s) => normalized(s.title).includes(title));
  const artist = supported ? normalized(primaryArtist(intent)) : '';
  const ranked = [];
  for (const song of songs) {
    const text = song.title || song.name || '';
    if ((song.durationMs > 0 && song.durationMs < 45_000) || NON_SONG.test(text)) continue;
    const credit = video && videoCredit(text);
    const t = normalized(credit?.title || text);
    const titleMatch = title && t.includes(title);
    const artistMatch = artist && (video && !credit ? normalized(song.artists).includes(artist) || t.includes(artist)
      : credits(credit || song).some((name) => normalized(name) === artist));
    const variant = VARIANT.test(text) || (video && VARIANT.test(song.artists || ''));
    if (!discovery && artist && !titleMatch) continue;
    const isOriginal = variant || (!discovery && titleMatch && artist && !artistMatch) ? false
      : titleMatch && (artistMatch || FULL.test(text)) ? true : 'unknown';
    const score = (isOriginal === true ? 100 : isOriginal === false ? -50 : 0)
      + (titleMatch ? 35 : 0) + (artistMatch ? 15 : 0) + (FULL.test(text) ? 8 : 0)
      + (song.durationMs >= 90_000 && song.durationMs <= 480_000 ? 5 : 0);
    const match = credit || (video && isOriginal === true && artistMatch && !discovery
      ? { title: intent.title, artists: intent.artists, name: `${intent.title} - ${intent.artists}` } : {});
    ranked.push({ score, song: { ...song, ...match, isOriginal } });
  }
  return ranked.sort((a, b) => b.score - a.score).map((entry) => entry.song);
}

export function neteaseTrack(song, resolved) {
  return {
    kind: 'url', source: 'netease', sourcePlatform: 'netease', songId: song.id,
    title: song.title, artists: song.artists, album: song.album, durationMs: song.durationMs,
    name: song.name || `网易云歌曲 #${song.id}`, isOriginal: song.isOriginal ?? 'unknown',
    input: resolved.url, urlExpiresAtMs: resolved.expiresAtMs,
  };
}

// A plan belongs to one requested song, not to the radio queue. Only look up a
// second provider when the first result is a substitute or fails before audio.
export async function resolveMusicSources({ query, source, song, neteaseMusic, ytdlpMedia, nowImpl, signal }) {
  const direct = VIDEO_SOURCES.has(source);
  const allowVideo = query && source !== 'netease' && ytdlpMedia?.isEnabled?.();
  let nextSource = allowVideo ? (direct ? source : 'auto') : '';
  let seed, candidates = [], neteaseError = '', videoError = '';
  const ready = [], substitutes = [], failures = [], tried = new Set();

  if (song?.source === 'ytdlp') {
    nextSource = song.sourcePlatform;
    if (song.input && nowImpl() < (song.urlExpiresAtMs ?? Infinity)) ready.push(song);
  } else if (!direct) {
    let res;
    if (!neteaseMusic?.isEnabled?.()) {
      neteaseError = '网易云在线音乐服务未启用';
    } else if (song) {
      const id = song.id || song.songId;
      const url = await neteaseMusic.resolveSongUrl(id, { signal });
      res = url.ok ? { ok: true, track: neteaseTrack({ ...song, id }, url) } : url;
    } else {
      res = await neteaseMusic.searchAndResolve(query, { limit: 10, signal });
    }
    if (res) {
      candidates = res.candidates || [];
      seed = res.seed || song;
      failures.push(...(res.sourceFailures || []));
      if (res.ok) {
        const track = res.track;
        if (track.isOriginal === false && nextSource) substitutes.push(track);
        else ready.push(track);
      } else {
        neteaseError = res.error || '未找到可播放的网易云歌曲';
        if (!failures.length) failures.push(sourceFailure('netease', res));
      }
    }
  }

  async function next(abortSignal, previous, error) {
    if (previous) failures.push(sourceFailure(previous.sourcePlatform || previous.source, error));
    if (abortSignal.aborted || tried.size >= 4) return null;
    while (!ready.length && nextSource && !abortSignal.aborted) {
      const platform = nextSource;
      nextSource = '';
      const res = await ytdlpMedia.searchAndResolve(query, {
        source: platform, signal: abortSignal, ...(seed?.title && seed.artists ? { intent: seed } : {}),
      });
      if (abortSignal.aborted) return null;
      failures.push(...(res.sourceFailures || []));
      if (!res.ok) {
        videoError = res.error || '未找到可播放音频';
        if (!res.sourceFailures?.length) failures.push(sourceFailure(platform, res));
        break;
      }
      nextSource = res.nextSource || '';
      for (const track of [res.track, ...(res.alternatives || [])]) {
        if (tried.has(track.input)) continue;
        (track.isOriginal === false ? substitutes : ready).push(track);
      }
    }
    if (abortSignal.aborted) return null;
    const track = ready.shift() || substitutes.shift();
    if (!track) return null;
    tried.add(track.input);
    return { ...track, sourcePlatform: track.sourcePlatform || track.source,
      isOriginal: track.isOriginal ?? 'unknown', sourceFailures: failures };
  }

  const track = await next(signal);
  if (!track) {
    const error = neteaseError && videoError ? `网易云失败（${neteaseError}）；yt-dlp 回退失败（${videoError}）`
      : neteaseError || videoError || 'yt-dlp 通用音频解析服务未启用';
    return { ok: false, error };
  }
  return { ok: true, track, next, candidates, seed: seed || track };
}
