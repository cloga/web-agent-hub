import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { wrapPcm16AsWav } from './speechErrors.mjs';

const HOUR_MS = 3_600_000;
const DEFAULT_RETENTION_HOURS = 24;
const ENTRY_NAME = /^(?:\.pending-)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const ENTRY_FILES = ['raw.wav', 'denoised.wav', 'meta.json'];
const PCM_RATE = 16_000;
const MINUTE_MS = 60_000;
const PRIVATE_MODES_AVAILABLE = process.platform !== 'win32';
const clip = (value, limit = 500) => typeof value === 'string' ? value.slice(0, limit) : '';
const newTrack = () => ({ chunks: [], bytes: 0, rate: 0, channels: 0 });

function appendPcm(track, pcm, rate, channels) {
  if (!track || !Buffer.isBuffer(pcm) || !pcm.length || !Number.isInteger(rate) || rate < 8000 || rate > 48000 || ![1, 2].includes(channels)) return;
  const stride = 2 * channels;
  if (pcm.length % stride || (track.rate && (track.rate !== rate || track.channels !== channels))) return;
  const bytes = Math.min(pcm.length, stride * rate * 60 - track.bytes);
  if (bytes <= 0) return;
  track.rate = rate;
  track.channels = channels;
  track.chunks.push(pcm.subarray(0, bytes));
  track.bytes += bytes;
}

function toWav(track) {
  const { chunks, rate, channels } = track;
  const pcm = Buffer.concat(chunks);
  if (rate === PCM_RATE && channels === 1) return wrapPcm16AsWav(pcm);
  const frames = pcm.length / (2 * channels);
  const out = Buffer.alloc(Math.floor(frames * PCM_RATE / rate) * 2);
  const mono = (frame) => {
    const offset = frame * channels * 2;
    return channels === 1 ? pcm.readInt16LE(offset) : (pcm.readInt16LE(offset) + pcm.readInt16LE(offset + 2)) / 2;
  };
  for (let i = 0; i < out.length / 2; i += 1) {
    const source = i * rate / PCM_RATE;
    const first = Math.floor(source);
    const mix = source - first;
    out.writeInt16LE(Math.round(mono(first) * (1 - mix) + mono(Math.min(first + 1, frames - 1)) * mix), 2 * i);
  }
  return wrapPcm16AsWav(out);
}

async function writePrivateFile(file, data) {
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    await handle.chmod(0o600);
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
}

export function createAsrAudioCapture({
  directory = path.join(os.homedir(), '.web-agent-hub', 'asr-debug-capture'),
  enabled = false, maintain = false, retentionHours = DEFAULT_RETENTION_HOURS,
  maxEntries = 50, maxTotalBytes = 50 * 1024 * 1024, nowImpl = Date.now, logger = console,
} = {}) {
  let expiresAt = null;
  let queue = Promise.resolve();
  let epoch = 0;
  let optedInChunks = new WeakSet();
  let commandVersion = 0;
  let closed = false;
  let pending = 0;
  let sweepTimer;
  let expiryTimer;
  let warned = false;
  const shouldEnable = enabled;
  enabled = Boolean(shouldEnable && PRIVATE_MODES_AVAILABLE);
  if (shouldEnable && !enabled) logger.warn?.('[asr-capture] disabled: private POSIX file modes are unavailable');

  const setEnabled = (next) => {
    clearTimeout(expiryTimer);
    if (enabled !== next) {
      epoch += 1;
      optedInChunks = new WeakSet();
    }
    enabled = next;
    expiresAt = null;
  };
  const isEnabled = () => {
    if (expiresAt !== null && nowImpl() >= expiresAt) setEnabled(false);
    return enabled && !closed;
  };
  const status = () => ({ ok: true, available: PRIVATE_MODES_AVAILABLE, enabled: isEnabled(),
    expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(), retentionHours, maxEntries, maxTotalBytes });
  const enqueue = (fn) => {
    const work = queue.then(fn);
    queue = work.catch((err) => {
      if (!warned) logger.warn?.(`[asr-capture] local storage operation failed (${err?.code || 'unsafe_path'})`);
      warned = true;
    });
    return work;
  };

  async function checkDirectory(dir, { privateMode = false } = {}) {
    const handle = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isDirectory() || info.uid !== process.getuid() || (!privateMode && (info.mode & 0o002))) {
        throw new Error('Unsafe capture directory');
      }
      if (privateMode && (info.mode & 0o7777) !== 0o700) await handle.chmod(0o700);
      // Permit an owned 0775 state dir, but prevent its group from replacing the owned capture root.
      if (!privateMode && (info.mode & 0o020) && !(info.mode & 0o1000)) await handle.chmod((info.mode & 0o7777) | 0o1000);
    } finally {
      await handle.close();
    }
  }
  async function ensureDirectory() {
    const parent = path.dirname(directory);
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    await checkDirectory(parent);
    await fs.mkdir(directory, { mode: 0o700 }).catch((err) => { if (err.code !== 'EEXIST') throw err; });
    await checkDirectory(directory, { privateMode: true });
  }

  async function prune({ purge = false, newest = '' } = {}) {
    try {
      await fs.lstat(directory); // A default-off installation must not change its parent for a nonexistent store.
      await checkDirectory(path.dirname(directory));
      await checkDirectory(directory, { privateMode: true });
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    const now = nowImpl();
    const entries = [];
    for (const name of await fs.readdir(directory)) {
      if (!ENTRY_NAME.test(name)) continue;
      const location = path.join(directory, name);
      try {
        const info = await fs.lstat(location);
        if (!info.isDirectory() || info.uid !== process.getuid()) continue;
        const age = now - info.mtimeMs;
        if (purge || age >= retentionHours * HOUR_MS) {
          await fs.rm(location, { recursive: true, force: true });
        } else if (!name.startsWith('.pending-')) {
          const bytes = await Promise.all(ENTRY_FILES.map(async (file) => (await fs.lstat(path.join(location, file))).size));
          entries.push({ name, location, mtimeMs: info.mtimeMs, bytes: bytes.reduce((sum, size) => sum + size, 0) });
        }
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
    entries.sort((a, b) => Number(b.name === newest) - Number(a.name === newest) || b.mtimeMs - a.mtimeMs);
    let bytes = 0, count = 0;
    for (const entry of entries) {
      if (count < maxEntries && bytes + entry.bytes <= maxTotalBytes) {
        bytes += entry.bytes;
        count += 1;
      } else {
        await fs.rm(entry.location, { recursive: true, force: true });
      }
    }
  }

  function startMaintenance() {
    if (!PRIVATE_MODES_AVAILABLE || sweepTimer || closed) return;
    enqueue(() => prune());
    sweepTimer = setInterval(() => { enqueue(() => prune()); }, MINUTE_MS);
    sweepTimer.unref();
  }
  if (maintain || enabled) startMaintenance();

  async function control(body) {
    if (closed) return { ok: false, error: 'Capture is closed', statusCode: 503 };
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Expected a JSON object' };
    if (body.action === 'purge' && Object.keys(body).length === 1) {
      commandVersion += 1;
      setEnabled(false);
      if (PRIVATE_MODES_AVAILABLE) {
        try { await enqueue(() => prune({ purge: true })); } catch {
          return { ok: false, error: 'Could not purge private audio storage', statusCode: 500 };
        }
      }
      return status();
    }
    if (body.action !== undefined || typeof body.enabled !== 'boolean'
      || (body.durationMinutes !== undefined && (!body.enabled || !Number.isInteger(body.durationMinutes)
        || body.durationMinutes < 1 || body.durationMinutes > 1440))) {
      return { ok: false, error: 'Expected enabled=true/false, optional durationMinutes (1–1440) when enabling, or action=purge' };
    }
    const command = ++commandVersion;
    if (body.enabled) {
      if (!PRIVATE_MODES_AVAILABLE) return { ok: false, error: 'Private POSIX file modes are unavailable for audio capture' };
      try { await enqueue(ensureDirectory); } catch {
        return { ok: false, error: 'Could not initialize private audio storage', statusCode: 500 };
      }
      if (commandVersion !== command || closed) return status();
      startMaintenance();
    }
    isEnabled(); // An enable after the previous deadline is a new grant, not a renewal.
    setEnabled(body.enabled);
    if (enabled && body.durationMinutes !== undefined) {
      expiresAt = nowImpl() + body.durationMinutes * MINUTE_MS;
      expiryTimer = setTimeout(() => setEnabled(false), body.durationMinutes * MINUTE_MS);
      expiryTimer.unref();
    }
    return status();
  }

  function begin({ replay = null } = {}) {
    if (!isEnabled()) return null;
    const grant = epoch;
    let tracks = { raw: newTrack(), denoised: newTrack() };
    const partials = [];
    const valid = () => isEnabled() && grant === epoch;
    const capture = {
      append(kind, pcm, rate, channels) {
        if (!replay && valid()) appendPcm(tracks?.[kind], pcm, rate, channels);
      },
      partial(text) {
        const clean = clip(text);
        if (replay || !valid() || !tracks || !clean || partials.at(-1) === clean) return;
        if (partials.length === 32) partials.shift();
        partials.push(clean);
      },
      resetAudio() { if (tracks) tracks = { raw: newTrack(), denoised: newTrack() }; },
      isActive: valid,
      finish(meta) {
        const pair = tracks;
        tracks = null;
        if (!valid() || !pair || (!replay && (!pair.raw.bytes || !pair.denoised.bytes)) || pending >= 4) return null;
        const captureId = randomUUID();
        const ts = meta.ts || new Date(nowImpl()).toISOString();
        pending += 1;
        enqueue(async () => {
          let staging;
          try {
            if (!valid()) return;
            await ensureDirectory();
            if (!valid()) return;
            if (replay) {
              const audio = await replay();
              if (!valid() || !audio) return;
              for (const kind of ['raw', 'denoised']) appendPcm(pair[kind], audio[kind], audio.rate, audio.channels);
              if (!pair.raw.bytes || !pair.denoised.bytes) return;
            }
            const raw = toWav(pair.raw), denoised = toWav(pair.denoised);
            const metadata = JSON.stringify({ ...meta, captureId, ts, asrPartials: partials, asrFinal: replay ? '' : clip(meta.asrFinal),
              ...(replay ? { audioSource: 'post_opt_in_replay', speaker: null } : {}) });
            if (raw.length + denoised.length + Buffer.byteLength(metadata) > maxTotalBytes) return;
            staging = path.join(directory, `.pending-${captureId}`);
            await fs.mkdir(staging, { mode: 0o700 });
            await fs.chmod(staging, 0o700);
            for (const [i, data] of [raw, denoised, metadata].entries()) {
              await writePrivateFile(path.join(staging, ENTRY_FILES[i]), data);
            }
            if (!valid()) return;
            await fs.rename(staging, path.join(directory, captureId));
            staging = null;
            if (!valid()) {
              await fs.rm(path.join(directory, captureId), { recursive: true, force: true });
              return;
            }
            await prune({ newest: captureId });
          } finally {
            pending -= 1;
            if (staging) await fs.rm(staging, { recursive: true, force: true });
          }
        });
        return captureId;
      },
    };
    return capture;
  }

  return {
    status, control, begin,
    noteChunk(chunk) { if (isEnabled()) optedInChunks.add(chunk); },
    beginForChunks(chunks) { return isEnabled() && chunks.every((chunk) => optedInChunks.has(chunk)) ? begin() : null; },
    forTurn(chunks, grant, { streaming, prepareReplay }) {
      if (!isEnabled() || !chunks.length) return null;
      const eligible = chunks.filter((chunk) => optedInChunks.has(chunk));
      if (!eligible.length) return null;
      if (eligible.length === chunks.length) {
        if (grant?.isActive()) return grant;
        if (!streaming) return begin();
      }
      // Mixed pre-roll (or a stream opened before opt-in) cannot safely supply PCM or text directly.
      return begin({ replay: () => prepareReplay(eligible) });
    },
    flush: () => queue,
    close() { closed = true; setEnabled(false); clearInterval(sweepTimer); },
  };
}
