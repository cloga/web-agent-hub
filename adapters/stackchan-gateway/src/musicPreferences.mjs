import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalized, primaryArtist, songKey } from './musicSourceResolver.mjs';

const DEFAULT_FILE = path.join(os.homedir(), '.web-agent-hub', 'stackchan-music-prefs.json');

function update(map, key, delta, limit) {
  if (!key || key.length > 240 || !Number.isFinite(delta)) return;
  const score = Math.max(-10, Math.min(10, (map.get(key) || 0) + delta));
  map.delete(key);
  map.set(key, score);
  if (map.size > limit) map.delete(map.keys().next().value);
}

export function createMusicPreferences({ file = DEFAULT_FILE, logger = console } = {}) {
  const artists = new Map(), tracks = new Map();
  if (file && fs.existsSync(file)) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const [key, value] of Object.entries(data.artists || {})) update(artists, key, value, 100);
      for (const [key, value] of Object.entries(data.tracks || {})) update(tracks, key, value, 200);
    } catch {
      logger?.warn?.('[music-player] could not load music preferences');
    }
  }

  function record(song, delta) {
    if (!songKey(song)) return;
    update(artists, normalized(primaryArtist(song)), delta, 100);
    update(tracks, songKey(song), delta, 200);
    if (!file) return;
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const data = { artists: Object.fromEntries(artists), tracks: Object.fromEntries(tracks) };
      fs.writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      logger?.warn?.('[music-player] could not save music preferences');
      fs.rm(tmp, { force: true }, (err) => {
        if (err) logger?.warn?.('[music-player] could not remove temporary preferences');
      });
    }
  }

  function score(song) {
    return (artists.get(normalized(primaryArtist(song))) || 0) + 2 * (tracks.get(songKey(song)) || 0);
  }
  return { record, score };
}
