import { normalized, primaryArtist, rankMusic, songKey } from './musicSourceResolver.mjs';

const artistKey = (song) => normalized(primaryArtist(song));
const idOf = (song) => song.id || song.songId;
const BATCH_SIZE = 6;

export function musicTrackLimit(raw = process.env.STACKCHAN_MUSIC_MAX_AUTO_TRACKS) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, 500) : 50;
}

function discoveryQueries(seed) {
  const artist = primaryArtist(seed);
  if (!artist && !seed.title && !seed.name) return [];
  const related = /于和伟|许巍|李宗盛|赵雷|只字不提/u.test(`${artist}${seed.title}`)
    ? ['李宗盛 经典抒情', '赵雷 民谣', '朴树 经典', '老狼 校园民谣']
    : ['华语经典流行', '华语民谣', '华语抒情金曲'];
  return [artist || seed.title || seed.name, '华语 叙事 抒情 民谣', ...related, '90年代 经典流行'].filter(Boolean);
}

function diverseBatch(pool, previous, limit, preferences, includePrevious = false) {
  const counts = new Map();
  let last = artistKey(previous);
  if (includePrevious && last) counts.set(last, 1);
  const pending = pool.map((song, i) => ({ song, artist: artistKey(song), score: preferences.score(song) * 5 - i }));
  const selected = [];
  while (pending.length && selected.length < limit) {
    const weight = ({ artist, score }) => score - (counts.get(artist) || 0) * 12 - (artist && artist === last ? 500 : 0);
    pending.sort((a, b) => weight(b) - weight(a));
    const { song, artist } = pending.shift();
    if (artist && counts.get(artist) >= 2) continue;
    if (artist) counts.set(artist, (counts.get(artist) || 0) + 1);
    selected.push(song);
    last = artist;
  }
  return selected;
}

export function createMusicAutoQueue({ query, seed, track, candidates, neteaseMusic, ytdlpMedia, preferences, maxAutoTracks, logger }) {
  const seedQuery = (/^https?:/i.test(query) ? track.title || '' : query).slice(0, 120);
  const items = [track], history = new Map();
  const ids = new Set(), keys = new Set();
  const queries = discoveryQueries(seed);
  let index = 0, playedCount = 0, autoRefillCount = 0, failures = 0, rotation = 0;
  let lastRefillReason = '', recentId, listenedMs = 0, recorded = false;

  function remember(song) {
    if (idOf(song)) ids.add(idOf(song));
    if (songKey(song)) keys.add(songKey(song));
  }

  function fresh(songs) {
    const localIds = new Set(ids), localKeys = new Set(keys);
    return songs.filter((song) => {
      const id = idOf(song), key = songKey(song);
      if ((!id && !key) || localIds.has(id) || localKeys.has(key) || song.isOriginal === false) return false;
      if (id) localIds.add(id);
      if (key) localKeys.add(key);
      return true;
    });
  }

  function append(batch) {
    for (const song of batch) {
      remember(song);
      items.push(song);
    }
    // Interleave the unplayed tail with new artists without reordering history.
    for (let i = index + 1; i < items.length; i++) {
      const previous = artistKey(items[i - 1]);
      if (!previous || artistKey(items[i]) !== previous) continue;
      const other = items.findIndex((s, j) => j > i && artistKey(s) !== previous);
      if (other > i) [items[i], items[other]] = [items[other], items[i]];
    }
  }

  remember(seed);
  remember(track);
  append(diverseBatch(fresh(candidates), track, Math.min(BATCH_SIZE, maxAutoTracks - 1), preferences, true));

  async function refill(signal) {
    const remaining = items.length - index - 1;
    const capacity = Math.min(BATCH_SIZE, maxAutoTracks - playedCount - remaining);
    if (capacity <= 0 || remaining > 2 || signal.aborted) return;
    const pool = [];
    const pick = () => diverseBatch(fresh(pool), items.at(-1), capacity, preferences);
    const collect = async (request) => {
      if (signal.aborted) return;
      try {
        const res = await request();
        if (res?.ok && res.songs) pool.push(...rankMusic(res.songs, {}, { discovery: true }));
        else if (res?.ok && res.track) pool.push(res.track, ...(res.alternatives || []));
      } catch (err) {
        if (!signal.aborted) logger?.warn?.(`[music-player] recommendation lookup failed (${err.name})`);
      }
    };
    const id = recentId || idOf(seed);
    const netease = neteaseMusic?.isEnabled?.() && neteaseMusic;
    const video = ytdlpMedia?.isEnabled?.() && ytdlpMedia;
    if (id && netease?.getSimilarSongs) await collect(() => netease.getSimilarSongs(id, { signal }));
    if (queries.length && netease?.search) {
      for (let i = 0; i < 2 && pick().length < capacity; i++) {
        const term = queries[rotation++ % queries.length];
        await collect(() => netease.search(term, { limit: 10, signal }));
      }
    }
    if (queries.length && video && pick().length < capacity) {
      const term = queries[rotation++ % queries.length];
      await collect(() => video.searchAndResolve(term, { source: 'bilibili', discovery: true, signal }));
    }
    if (signal.aborted) return;
    let batch = pick();
    lastRefillReason = batch.length ? 'low_watermark' : 'exhausted';
    if (!batch.length && index === items.length - 1 && history.size > 1 && (netease?.search || netease?.getSimilarSongs || video)) {
      const past = [...history.values()].filter((s) => songKey(s) !== songKey(items[index]));
      for (let i = past.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [past[i], past[j]] = [past[j], past[i]];
      }
      batch = diverseBatch(past, items[index], capacity, preferences);
      lastRefillReason = 'history_loop';
    }
    if (batch.length) {
      append(batch);
      autoRefillCount++;
    }
  }

  function select(nextIndex, selectedTrack) {
    index = nextIndex;
    items[index] = selectedTrack;
    remember(selectedTrack);
    recorded = false;
    listenedMs = 0;
  }

  function feedback(delta) {
    if (recorded) return;
    recorded = true;
    const song = items[index];
    if (delta > 0) {
      history.set(songKey(song) || idOf(song), song);
      if (index > 0 && song.source === 'netease' && song.isOriginal !== false) recentId = idOf(song);
    }
    preferences.record(song, delta);
  }

  function packet(ms) {
    if (!listenedMs) { playedCount++; failures = 0; }
    listenedMs += ms;
    if (listenedMs >= 45_000 && !recorded) feedback(1);
  }

  function failed({ current = false } = {}) {
    // Retire the failed slot, keeping its keys in the dedup set. A failed
    // startup already advanced the cursor; a failed URL resolution did not.
    if (current && index > 0) {
      items.splice(index, 1);
      index--;
    } else if (!current) items.splice(index + 1, 1);
    if (++failures < 5) return false;
    lastRefillReason = 'consecutive_failures';
    return true;
  }

  async function steps(delta, automatic, signal) {
    if (automatic && playedCount >= maxAutoTracks) { lastRefillReason = 'limit'; return []; }
    if (delta > 0) await refill(signal);
    const result = [];
    for (let step = 1; step < items.length; step++) {
      const raw = index + delta * step;
      if (automatic && raw >= items.length) break;
      const at = (raw + items.length) % items.length;
      result.push({ index: at, song: items[at] });
    }
    return result;
  }

  return {
    steps, select, packet, failed,
    started: () => listenedMs > 0,
    replace: (track) => select(index, track),
    complete: () => feedback(1),
    skip: () => { if (listenedMs < 20_000) feedback(-1); },
    status: () => ({
      remaining: items.length - index - 1, total: items.length, autoRefillCount,
      playedCount, maxAutoTracks, seedQuery, lastRefillReason,
    }),
  };
}
