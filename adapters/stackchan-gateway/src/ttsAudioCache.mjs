import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareDownlinkPackets } from './audioCodec.mjs';
import { inferDirectTtsProvider, DEFAULT_AZURE_VOICE, DEFAULT_VOLCENGINE_VOICE } from './directSpeech.mjs';
import { DEFAULT_VOLCENGINE_TTS3_MODEL, resolveVolcengineTts3Voice } from './volcengineEndpoints.mjs';
import { normalizeSpeakerVolume } from './speakerVolume.mjs';
import { OFFLINE_ALERT_PHRASES, STATIC_PHRASES } from './staticPhrases.mjs';

const DEFAULT_DEVICE = { audioFormat: 'opus', mcpSupported: true };
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_FRAMES = 65535;
const HEADER = 9;
// Fixed-size tail for stat-based indexing: creation time, voice digest, offline cue digest, checksum.
const TAIL = 8 + 32 + 32 + 32;
const off = value => /^(0|false|off|no)$/i.test(String(value).trim());
const limit = (value, fallback) => /^\d+$/.test(value) && Number.isSafeInteger(+value) ? +value : fallback;
const clean = text => String(text ?? '').normalize('NFC').trim().replace(/\s+/gu, ' ');
const digest = value => createHash('sha256').update(value).digest('hex');
const empty = () => ({ audio: null, preparedPackets: null, synthMs: null });

function resolveIdentity(text, { speechProvider: sp, synthOpts: opts = {}, device, volume }) {
  const caps = sp?.getTtsCapabilities?.() ?? sp?.getCachedCapabilities?.({ allowStale: true });
  const requested = String(opts.provider || sp?.getTtsProvider?.() || sp?.getProvider?.() || sp?.provider || 'auto').toLowerCase();
  const voice = String(opts.voice || sp?.getVoice?.() || '').trim();
  const provider = ['auto', 'hub'].includes(requested)
    ? inferDirectTtsProvider({ voice, defaultProvider: caps?.defaultProvider }) || 'auto' : requested;
  const info = caps?.providers?.[provider];
  const model = opts.model || sp?.getTtsModel?.() || info?.ttsModel || info?.model ||
    (provider === 'volcengine' ? DEFAULT_VOLCENGINE_TTS3_MODEL : provider === 'azure' ? 'azure-tts-v1' : provider);
  const defaultVoice = info?.defaultVoice || (provider === 'volcengine' ? DEFAULT_VOLCENGINE_VOICE : provider === 'azure' ? DEFAULT_AZURE_VOICE : '');
  let resolvedVoice = voice || defaultVoice;
  // Hub direct and broker paths both substitute the provider default for incompatible IDs.
  if (sp?.getTtsCapabilities) {
    if (provider === 'volcengine') resolvedVoice = resolveVolcengineTts3Voice(voice, defaultVoice);
    if (provider === 'azure' && !/^[a-z]{2,3}-[A-Z]{2}-/i.test(voice)) resolvedVoice = defaultVoice;
  }
  const dev = device ?? DEFAULT_DEVICE;
  const audioProfile = {
    format: dev.audioFormat || 'opus', sampleRate: Number(dev.audioSampleRate) || 16000, channels: Number(dev.audioChannels) || 1,
    frameDurationMs: Math.max(10, Math.min(120, Math.floor(Number(dev.audioFrameDurationMs) || 60))),
    swVolume: dev.mcpSupported === true ? 100 : normalizeSpeakerVolume(volume) ?? 100,
  };
  const rate = String(opts.rate || '').trim();
  const speed = /^[+-]?\d+(\.\d+)?%$/.test(rate) ? (100 + parseFloat(rate)) / 100 : rate || (opts.speed ?? sp?.getSpeed?.() ?? 1);
  return {
    schemaVersion: 1, provider, model, voice: resolvedVoice,
    lang: opts.lang || sp?.getTtsLanguage?.() || 'zh-CN', style: opts.style || '', speed,
    pitch: opts.pitch === '' || opts.pitch == null ? sp?.getPitch?.() ?? 0 : opts.pitch,
    audioProfile, text: clean(text),
  };
}

export function ttsCacheKey(text, opts = {}) {
  return digest(JSON.stringify(resolveIdentity(text, opts)));
}

function describe(identity) {
  const { text, lang, style, speed, pitch, audioProfile } = identity;
  return {
    key: digest(JSON.stringify(identity)), voiceKey: digest(identity.voice),
    // An unconfigured offline boot may recover only these two literals, with matching gain/profile.
    cueKey: Object.values(OFFLINE_ALERT_PHRASES).includes(text)
      ? digest(JSON.stringify([text, lang, style, speed, pitch, audioProfile])) : '0'.repeat(64),
  };
}

function pack(entry, packets) {
  const buf = Buffer.allocUnsafe(entry.sizeBytes);
  buf.write('STTC');
  buf[4] = 1;
  buf.writeUInt32BE(packets.length, 5);
  let pos = HEADER;
  for (const packet of packets) {
    pos = buf.writeUInt16BE(packet.length, pos);
    buf.set(packet, pos);
    pos += packet.length;
  }
  buf.writeDoubleBE(entry.createdAt, pos);
  buf.write(entry.voiceKey, pos + 8, 'hex');
  buf.write(entry.cueKey, pos + 40, 'hex');
  createHash('sha256').update(entry.key).update(buf.subarray(0, -32)).digest().copy(buf, pos + 72);
  return buf;
}

function unpack(buf, entry) {
  if (buf.length !== entry.sizeBytes || buf.toString('latin1', 0, 4) !== 'STTC' || buf[4] !== 1) throw new Error('header');
  const count = buf.readUInt32BE(5);
  const end = buf.length - TAIL;
  if (!count || count > MAX_FRAMES || HEADER + 3 * count > end) throw new Error('count');
  const packets = [];
  let pos = HEADER;
  for (let i = 0; i < count; i++) {
    if (pos + 2 > end) throw new Error('truncated');
    const len = buf.readUInt16BE(pos);
    pos += 2;
    if (!len || pos + len > end) throw new Error('length');
    packets.push(buf.subarray(pos, pos + len));
    pos += len;
  }
  const sum = createHash('sha256').update(entry.key).update(buf.subarray(0, -32)).digest();
  if (pos !== end || !sum.equals(buf.subarray(-32))) throw new Error('integrity');
  return packets;
}

// Live path also handles non-Opus clients, encoded-container failures and disabled caching.
export async function prepareSpeechItem(text, { speechProvider, audioCodec, device, synthOpts, volume, logger, isAborted }) {
  const start = Date.now();
  const synth = await speechProvider.synthesize(text, synthOpts);
  const synthMs = Date.now() - start;
  if (!synth?.audio?.length || isAborted?.()) return { ...empty(), synthMs };
  const preparedPackets = await prepareDownlinkPackets(device, synth.audio, { codec: audioCodec, volume, logger });
  return { audio: synth.audio, preparedPackets, synthMs, provider: synth.provider };
}

// Never pass a subscriber's abort signal to the shared producer.
async function subscribe(task, signal) {
  if (!signal) return task;
  const stopped = Promise.withResolvers();
  const onAbort = () => stopped.resolve(empty());
  signal.addEventListener('abort', onAbort, { once: true });
  try { return await Promise.race([task, stopped.promise]); }
  finally { signal.removeEventListener('abort', onAbort); }
}

export function createTtsAudioCache({ speechProvider, audioCodec, env = process.env, logger = console, now = Date.now,
  cacheDir = env.STACKCHAN_TTS_CACHE_DIR ?? (env.NODE_TEST_CONTEXT ? '' : path.join(os.homedir(), '.web-agent-hub', 'stackchan-tts-cache')),
} = {}) {
  const enabled = !off(env.STACKCHAN_TTS_CACHE);
  const warming = enabled && !off(env.STACKCHAN_TTS_PREWARM);
  const concurrency = Math.min(4, Math.max(1, limit(env.STACKCHAN_TTS_PREWARM_CONCURRENCY, 2)));
  const maxMem = limit(env.STACKCHAN_TTS_CACHE_MAX_MEM_ENTRIES, 64);
  const maxDisk = limit(env.STACKCHAN_TTS_CACHE_MAX_DISK_ENTRIES, 256);
  const maxBytes = limit(env.STACKCHAN_TTS_CACHE_MAX_DISK_BYTES, 32 * 1024 * 1024);
  const maxAge = limit(env.STACKCHAN_TTS_CACHE_MAX_AGE_DAYS, 30) * 86400000;
  const mem = new Map(), disk = new Map(), flights = new Map();
  let memBytes = 0, diskBytes = 0;
  let useDisk = Boolean(enabled && cacheDir && maxDisk && maxBytes);
  const stats = { hits: 0, memHits: 0, diskHits: 0, misses: 0, prewarmed: 0, evictions: 0, errors: 0 };
  const getStats = () => ({ enabled, memEntries: mem.size, diskEntries: disk.size, diskBytes, ...stats });
  const file = key => path.join(cacheDir, `${key}.opuspack`);
  const expired = entry => maxAge > 0 && now() - entry.createdAt >= maxAge;
  function warn(op) {
    stats.errors++;
    if (stats.errors <= 3) logger?.warn?.(`[stackchan-tts-cache] ${op} failed; continuing without this entry`);
  }
  function dropMem(key) {
    const entry = mem.get(key);
    if (entry) { mem.delete(key); memBytes -= entry.sizeBytes; }
  }
  function dropDisk(key) {
    const entry = disk.get(key);
    if (!entry) return;
    disk.delete(key);
    diskBytes -= entry.sizeBytes;
    try { fs.unlinkSync(file(key)); } catch (err) { if (err.code !== 'ENOENT') warn('unlink'); }
  }
  function evict(key) {
    dropMem(key);
    dropDisk(key);
    stats.evictions++;
  }
  function prune() {
    for (const entry of disk.values()) if (expired(entry)) evict(entry.key);
    while (disk.size > maxDisk || diskBytes > maxBytes) {
      dropDisk(disk.keys().next().value);
      stats.evictions++;
    }
  }
  function remember(entry, packets) {
    if (!maxMem) return;
    dropMem(entry.key);
    mem.set(entry.key, { ...entry, packets });
    memBytes += entry.sizeBytes;
    while (mem.size > maxMem || memBytes > MAX_BYTES) {
      dropMem(mem.keys().next().value);
      stats.evictions++;
    }
  }

  // Read only the fixed metadata at startup. No plaintext manifest or whole-cache hydration.
  function scan() {
    const dirPath = path.resolve(cacheDir);
    if (!process.getuid || [os.homedir(), process.cwd(), path.parse(dirPath).root].includes(dirPath)) throw new Error('unsafe directory');
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const dir = fs.lstatSync(cacheDir);
    if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o1000)) throw new Error('not a private directory');
    const names = fs.readdirSync(cacheDir);
    if ((dir.mode & 0o7777) !== 0o700) {
      if (names.some(name => !/^[a-f0-9]{64}\.(?:opuspack|tmp\.\d+\.[a-f0-9]+)$/.test(name))) throw new Error('not a dedicated cache directory');
      fs.chmodSync(cacheDir, 0o700);
    }
    const entries = [];
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.opuspack$/.test(name)) continue;
      const key = name.slice(0, 64);
      try {
        const stat = fs.lstatSync(file(key));
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== dir.uid || stat.size < HEADER + 3 + TAIL || stat.size > MAX_BYTES) throw new Error('invalid file');
        if ((stat.mode & 0o7777) !== 0o600) fs.chmodSync(file(key), 0o600);
        const meta = Buffer.alloc(72);
        const fd = fs.openSync(file(key), 'r');
        try {
          if (fs.readSync(fd, meta, 0, meta.length, stat.size - TAIL) !== meta.length) throw new Error('metadata');
        } finally { fs.closeSync(fd); }
        const createdAt = meta.readDoubleBE(0);
        if (!Number.isSafeInteger(createdAt) || createdAt < 0 || createdAt > now() + 86400000) throw new Error('time');
        entries.push({ key, sizeBytes: stat.size, createdAt, lastUsedAt: stat.mtimeMs,
          voiceKey: meta.toString('hex', 8, 40), cueKey: meta.toString('hex', 40) });
      } catch {
        warn('scan');
        try { fs.unlinkSync(file(key)); } catch { /* unreadable; never indexed */ }
      }
    }
    for (const entry of entries.sort((a, b) => a.lastUsedAt - b.lastUsedAt)) {
      disk.set(entry.key, entry);
      diskBytes += entry.sizeBytes;
    }
    prune();
  }
  if (useDisk) {
    try { scan(); } catch { useDisk = false; warn('open'); }
  }

  function touch(key) {
    const entry = disk.get(key);
    if (!entry) return;
    disk.delete(key);
    disk.set(key, entry);
    const at = now();
    if (at !== entry.lastUsedAt) {
      entry.lastUsedAt = at;
      try { fs.lutimesSync(file(key), at / 1000, at / 1000); } catch { warn('touch'); }
    }
  }
  async function store(entry, packets, flight) {
    if (!useDisk || entry.sizeBytes > maxBytes) return;
    const tmp = path.join(cacheDir, `${entry.key}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
    let published = false;
    try {
      await fs.promises.writeFile(tmp, pack(entry, packets), { mode: 0o600, flag: 'wx' });
      if (flight.cancelled) return;
      fs.renameSync(tmp, file(entry.key));
      published = true;
      diskBytes += entry.sizeBytes - (disk.get(entry.key)?.sizeBytes || 0);
      disk.set(entry.key, entry);
      prune();
    } catch { warn('write'); }
    finally {
      if (!published) {
        try { fs.unlinkSync(tmp); } catch { /* best effort */ }
      }
    }
  }

  const identity = (text, opts) => resolveIdentity(text, { ...opts, speechProvider });
  function findKey(id) {
    const { key, cueKey } = describe(id);
    if (mem.has(key) || disk.has(key)) return key;
    if (id.provider === 'auto' && !id.voice && Object.values(OFFLINE_ALERT_PHRASES).includes(id.text)) {
      return [...disk.values()].reverse().find(entry => entry.cueKey === cueKey)?.key ?? key;
    }
    return key;
  }
  function has(text, opts) {
    if (!enabled) return false;
    const key = findKey(identity(text, opts));
    const entry = mem.get(key) || disk.get(key);
    return Boolean(entry && !expired(entry));
  }
  async function read(key) {
    const entry = mem.get(key) || disk.get(key);
    if (!entry) return null;
    if (expired(entry)) { evict(key); return null; }
    let packets = entry.packets;
    if (packets) {
      mem.delete(key);
      mem.set(key, entry);
      stats.memHits++;
    } else {
      try {
        const stat = await fs.promises.lstat(file(key));
        if (!stat.isFile() || stat.size !== entry.sizeBytes) throw new Error('changed');
        const buf = await fs.promises.readFile(file(key));
        if (disk.get(key) !== entry) return null;
        packets = unpack(buf, entry);
        remember(entry, packets);
        stats.diskHits++;
      } catch {
        if (disk.get(key) === entry) dropDisk(key);
        warn('read');
        return null;
      }
    }
    stats.hits++;
    touch(key);
    return packets;
  }
  const lookup = (text, opts) => enabled ? read(findKey(identity(text, opts))) : null;
  const accepts = (text, cacheable) => enabled && (cacheable === true || STATIC_PHRASES.includes(clean(text)));

  async function produce(id, opts, flight) {
    const { key } = flight;
    if (mem.has(key) || disk.has(key)) {
      const hit = await read(key);
      if (hit) return { ...empty(), synthMs: 0, preparedPackets: hit };
    }
    stats.misses++;
    if (flight.cancelled || !speechProvider?.configured || typeof speechProvider.synthesize !== 'function') return empty();
    // A voice switch during a failed asynchronous disk read must not poison the old key.
    const changed = key !== ttsCacheKey(id.text, { ...opts, speechProvider });
    if (changed && opts.prewarm) return empty();
    const result = await prepareSpeechItem(id.text, { ...opts, speechProvider, audioCodec, logger });
    const packets = result.preparedPackets;
    if (changed || flight.cancelled || !packets?.length || packets.length > MAX_FRAMES ||
        packets.some(p => !(p instanceof Uint8Array) || !p.length || p.length > 65535) ||
        (result.provider && result.provider !== id.provider)) return result;
    const sizeBytes = packets.reduce((sum, packet) => sum + 2 + packet.length, HEADER + TAIL);
    if (sizeBytes > MAX_BYTES) return result;
    const createdAt = now();
    const entry = { ...describe(id), sizeBytes, createdAt, lastUsedAt: createdAt };
    remember(entry, packets);
    if (flight.persist) await store(entry, packets, flight);
    if (opts.prewarm && !flight.cancelled) stats.prewarmed++;
    return result;
  }
  function prepare(text, opts = {}) {
    if (opts.signal?.aborted) return Promise.resolve(empty());
    const device = opts.device ?? DEFAULT_DEVICE;
    const args = { device, volume: normalizeSpeakerVolume(opts.volume), synthOpts: opts.synthOpts, prewarm: opts.prewarm };
    if (!enabled || device.audioFormat !== 'opus') return subscribe(prepareSpeechItem(text, { ...args, speechProvider, audioCodec, logger }), opts.signal);
    const id = identity(text, args);
    // The live device may negotiate a different profile while the cloud request is pending.
    const profile = id.audioProfile;
    args.device = { audioFormat: profile.format, audioSampleRate: profile.sampleRate, audioChannels: profile.channels,
      audioFrameDurationMs: profile.frameDurationMs, mcpSupported: device.mcpSupported };
    const { key, voiceKey } = describe(id);
    const persist = accepts(text, opts.cacheable);
    let flight = flights.get(key);
    if (!flight) {
      flight = { key, voiceKey, persist };
      flights.set(key, flight);
      flight.task = produce(id, args, flight).finally(() => { if (flights.get(key) === flight) flights.delete(key); });
    } else if (persist) flight.persist = true;
    return subscribe(flight.task, opts.signal);
  }

  // One queue across startup, voice changes and cue controllers. Never queue interactive playback.
  const queue = new Map();
  let active = 0;
  function pump() {
    while (active < concurrency && queue.size) {
      const [key, job] = queue.entries().next().value;
      queue.delete(key);
      if (key !== ttsCacheKey(job.text, { ...job.opts, speechProvider })) { job.resolve(null); continue; }
      active++;
      prepare(job.text, { ...job.opts, prewarm: true }).then(r => job.resolve(r.preparedPackets), () => {
        warn('prewarm');
        job.resolve(null);
      }).finally(() => { active--; pump(); });
    }
  }
  function prewarm(phrases = STATIC_PHRASES, opts = {}) {
    if (!warming || !speechProvider?.configured || !speechProvider.synthesize || (opts.device && opts.device.audioFormat !== 'opus')) return Promise.resolve([]);
    const tasks = [];
    for (const text of new Set(phrases)) {
      if (!STATIC_PHRASES.includes(text)) continue;
      const { key, voiceKey } = describe(identity(text, opts));
      if (flights.has(key)) { tasks.push(flights.get(key).task.then(result => result.preparedPackets)); continue; }
      if (queue.has(key)) { tasks.push(queue.get(key).promise); continue; }
      const job = { ...Promise.withResolvers(), text, opts, voiceKey };
      queue.set(key, job);
      tasks.push(job.promise);
    }
    pump();
    return Promise.allSettled(tasks);
  }
  function clear({ voice, all } = {}) {
    const matches = entry => all === true || (typeof voice === 'string' && entry.voiceKey === digest(voice));
    for (const [key, job] of queue) if (matches(job)) { queue.delete(key); job.resolve(null); }
    for (const [key, flight] of flights) if (matches(flight)) { flight.cancelled = true; flights.delete(key); }
    for (const [key, entry] of new Map([...mem, ...disk])) if (matches(entry)) evict(key);
  }
  return { enabled, warming, accepts, prepare, prewarm, lookup, has, clear, getStats };
}
