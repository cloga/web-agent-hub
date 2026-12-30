import { spawn } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { AUDIO_CHANNELS, FOCUS_STATES } from './audioFocus.mjs';
import { createDownlinkPacer } from './audioCodec.mjs';
import { createDevicePacketSender } from './downlinkBuffer.mjs';
import { STACKCHAN_MSG, buildTtsState, encodeStackChanFrame } from './protocol.mjs';

export const DEFAULT_MUSIC_DIR = path.join(os.homedir(), '.web-agent-hub', 'music');
export const FFMPEG_PROTOCOL_WHITELIST = 'file,http,https,tcp,tls,crypto';
export const ALLOWED_AUDIO_EXTENSIONS = Object.freeze(
  new Set(['.mp3', '.ogg', '.opus', '.wav', '.flac', '.m4a', '.aac', '.webm', '.wma']),
);

const OGG_CAPTURE = Buffer.from('OggS', 'ascii');
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];

function isOpusHeaderPacket(pkt) {
  if (!pkt || pkt.length < 8) return false;
  const tag = pkt.subarray(0, 8).toString('ascii');
  return tag === 'OpusHead' || tag === 'OpusTags';
}

/**
 * Incremental streaming Ogg/Opus page demuxer.
 * Yields raw Opus packets as Ogg pages arrive without buffering an entire track.
 */
export function createOggOpusDemuxer() {
  let remainder = Buffer.alloc(0);
  let pendingChunks = [];

  return {
    push(chunk) {
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk || []);
      if (incoming.length === 0) return [];
      const buf = remainder.length > 0 ? Buffer.concat([remainder, incoming]) : incoming;
      const packets = [];
      let offset = 0;

      while (offset + 27 <= buf.length) {
        if (buf[offset] !== 0x4f || buf[offset + 1] !== 0x67 || buf[offset + 2] !== 0x67 || buf[offset + 3] !== 0x53) {
          const next = buf.indexOf(OGG_CAPTURE, offset + 1);
          if (next < 0) {
            offset = Math.max(offset, buf.length - 3);
            break;
          }
          offset = next;
          continue;
        }
        const segCount = buf[offset + 26];
        const headerLen = 27 + segCount;
        if (offset + headerLen > buf.length) break;

        let totalBodyLen = 0;
        for (let i = 0; i < segCount; i += 1) totalBodyLen += buf[offset + 27 + i];
        if (offset + headerLen + totalBodyLen > buf.length) break;

        let bodyOffset = offset + headerLen;
        for (let i = 0; i < segCount; i += 1) {
          const segLen = buf[offset + 27 + i];
          if (segLen > 0) {
            pendingChunks.push(Buffer.from(buf.subarray(bodyOffset, bodyOffset + segLen)));
            bodyOffset += segLen;
          }
          if (segLen < 255) {
            const packet = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks);
            pendingChunks = [];
            if (packet.length > 0 && !isOpusHeaderPacket(packet)) packets.push(packet);
          }
        }
        offset += headerLen + totalBodyLen;
      }

      remainder = offset < buf.length ? Buffer.from(buf.subarray(offset)) : Buffer.alloc(0);
      return packets;
    },
    reset() {
      remainder = Buffer.alloc(0);
      pendingChunks = [];
    },
  };
}

function isBlockedIpv4Octets(a, b) {
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
}

function parseIpv6Groups(raw) {
  let addr = String(raw || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx >= 0) addr = addr.slice(0, zoneIdx);
  const v4Match = addr.match(/:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4Match) {
    const o = v4Match.slice(1).map(Number);
    if (o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    addr = `${addr.slice(0, v4Match.index)}:${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) return null;
  const parts = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (parts.length !== 8 || parts.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return null;
  return parts.map((p) => parseInt(p, 16));
}

export function isBlockedIpAddress(ip) {
  const clean = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return true;
  const v4 = clean.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const o = v4.slice(1).map(Number);
    return o.some((n) => !Number.isInteger(n) || n < 0 || n > 255) || isBlockedIpv4Octets(o[0], o[1]);
  }
  const g = parseIpv6Groups(clean);
  if (!g) return true;
  if (g.every((v) => v === 0) || (g.slice(0, 7).every((v) => v === 0) && g[7] === 1)) return true;
  if (g.slice(0, 5).every((v) => v === 0) && (g[5] === 0xffff || g[5] === 0)) {
    return isBlockedIpv4Octets((g[6] >> 8) & 0xff, g[6] & 0xff);
  }
  return (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xff00) === 0xff00;
}

export async function validatePublicStreamUrl(rawUrl, { lookupImpl = dns.promises.lookup } = {}) {
  const text = String(rawUrl || '').trim();
  if (!text || /[\0\r\n]/.test(text)) return { ok: false, error: 'Invalid stream URL' };
  let parsed;
  try { parsed = new URL(text); } catch { return { ok: false, error: 'Malformed stream URL' }; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, error: `Blocked URL protocol: ${parsed.protocol}` };
  if (parsed.username || parsed.password) return { ok: false, error: 'Credentials in stream URL are not allowed' };
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname || hostname === 'localhost' || BLOCKED_HOST_SUFFIXES.some((s) => hostname.endsWith(s))) {
    return { ok: false, error: `Blocked private or local hostname: ${hostname || 'empty'}` };
  }
  if (net.isIP(hostname) > 0) {
    return isBlockedIpAddress(hostname)
      ? { ok: false, error: `Blocked private, loopback, or link-local IP: ${hostname}` }
      : { ok: true, url: parsed.href, hostname, addresses: [hostname] };
  }
  let resolved;
  try { resolved = await lookupImpl(hostname, { all: true, verbatim: true }); } catch (err) {
    return { ok: false, error: `Failed to resolve stream host ${hostname}: ${err?.message || err}` };
  }
  const list = Array.isArray(resolved) ? resolved : (resolved?.address ? [resolved] : []);
  if (list.length === 0) return { ok: false, error: `No DNS records for stream host: ${hostname}` };
  const addresses = [];
  for (const entry of list) {
    const addr = String(entry?.address || '').trim();
    if (!addr || isBlockedIpAddress(addr)) {
      return { ok: false, error: `Blocked resolved private/loopback/metadata IP (${addr || 'unknown'}) for ${hostname}` };
    }
    addresses.push(addr);
  }
  return { ok: true, url: parsed.href, hostname, addresses };
}

function isPathInsideRoot(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const r = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const t = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  return t.startsWith(r.endsWith(path.sep) ? r : `${r}${path.sep}`);
}

export function resolveSafeMusicTrackPath(musicDir, requestedTrack) {
  const rawDir = String(musicDir || '').trim();
  const rawTrack = String(requestedTrack || '').trim();
  if (!rawDir) return { ok: false, error: 'Music directory is not configured' };
  if (!rawTrack || rawTrack.includes('\0') || rawDir.includes('\0')) return { ok: false, error: 'Invalid track path' };
  let rootReal;
  try { rootReal = fs.realpathSync(rawDir); } catch { return { ok: false, error: `Music directory does not exist: ${rawDir}` }; }
  const candidate = path.isAbsolute(rawTrack) ? path.resolve(rawTrack) : path.resolve(rootReal, rawTrack);
  let targetReal;
  try { targetReal = fs.realpathSync(candidate); } catch {
    const relUnresolved = path.relative(rootReal, candidate);
    if (!relUnresolved || relUnresolved.startsWith('..') || path.isAbsolute(relUnresolved)) {
      return { ok: false, error: 'Path traversal outside music directory rejected' };
    }
    return { ok: false, error: `Track not found: ${rawTrack}` };
  }
  if (!isPathInsideRoot(rootReal, targetReal)) return { ok: false, error: 'Path traversal or symlink escape outside music directory rejected' };
  let stat;
  try { stat = fs.statSync(targetReal); } catch { return { ok: false, error: `Unable to stat track: ${rawTrack}` }; }
  if (!stat.isFile()) return { ok: false, error: 'Requested track is not a file' };
  const ext = path.extname(targetReal).toLowerCase();
  if (!ALLOWED_AUDIO_EXTENSIONS.has(ext)) return { ok: false, error: `Unsupported audio extension: ${ext || '(none)'}` };
  return { ok: true, filePath: targetReal, name: path.basename(targetReal), relativePath: path.relative(rootReal, targetReal) };
}

export function listLocalTracks(musicDir) {
  const rawDir = String(musicDir || '').trim();
  if (!rawDir || !fs.existsSync(rawDir)) return [];
  let rootReal;
  try { rootReal = fs.realpathSync(rawDir); } catch { return []; }
  let entries;
  try { entries = fs.readdirSync(rootReal); } catch { return []; }
  const tracks = [];
  for (const entry of entries) {
    const res = resolveSafeMusicTrackPath(rootReal, entry);
    if (res.ok) tracks.push({ name: res.name, filePath: res.filePath, relativePath: res.relativePath });
  }
  tracks.sort((a, b) => a.name.localeCompare(b.name));
  return tracks.map((t, index) => ({ index, ...t }));
}

export function buildFfmpegMusicArgs({ input, seekSec = 0, sampleRate = 16000, channels = 1, frameDurationMs = 60, bitrate = '32k' } = {}) {
  const safeSeek = Number.isFinite(Number(seekSec)) && Number(seekSec) > 0 ? Number(seekSec) : 0;
  const safeRate = Math.max(8000, Math.min(48000, Math.floor(Number(sampleRate) || 16000)));
  const safeChannels = Math.max(1, Math.min(2, Math.floor(Number(channels) || 1)));
  const safeFrameMs = [2.5, 5, 10, 20, 40, 60].includes(Number(frameDurationMs)) ? Number(frameDurationMs) : 60;
  return [
    '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', FFMPEG_PROTOCOL_WHITELIST,
    ...(safeSeek > 0 ? ['-ss', safeSeek.toFixed(3)] : []),
    '-i', String(input), '-vn', '-c:a', 'libopus', '-ar', String(safeRate), '-ac', String(safeChannels),
    '-frame_duration', String(safeFrameMs), '-b:a', String(bitrate || '32k'), '-application', 'audio', '-f', 'ogg', 'pipe:1',
  ];
}

export function createMusicPlayer({
  musicDir = process.env.STACKCHAN_MUSIC_DIR || DEFAULT_MUSIC_DIR,
  audioFocus = null,
  devices = null,
  getTargetDevice = null,
  ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg',
  spawnImpl = spawn,
  lookupImpl = dns.promises.lookup,
  encodeFrame = encodeStackChanFrame,
  opusMsgType = STACKCHAN_MSG.OPUS,
  pacing = true,
  prebufferFrames = 5,
  bitrate = '32k',
  sleepImpl = undefined,
  nowImpl = Date.now,
  onStateChange = null,
  logger = console,
} = {}) {
  const resolvedMusicDir = String(musicDir || DEFAULT_MUSIC_DIR).trim() || DEFAULT_MUSIC_DIR;
  let state = 'idle', playlist = [], currentIndex = -1, currentTrack = null, targetDeviceId = '';
  let positionMs = 0, packetsSentTotal = 0, userPaused = false, lastError = '';
  let focusHandle = null, activeChild = null, activeAbort = null, activeRunId = 0, activeRunPromise = null;

  const notifyState = () => { if (typeof onStateChange === 'function') try { onStateChange(getStatus()); } catch { /* ignore */ } };

  const resolveDevice = (preferredId = targetDeviceId) => {
    if (typeof getTargetDevice === 'function') return getTargetDevice(preferredId);
    if (!devices || typeof devices.values !== 'function') return null;
    if (preferredId) { const exact = devices.get(String(preferredId)); if (exact?.conn?.readyState === 'open') return exact; }
    for (const dev of devices.values()) if (dev?.conn?.readyState === 'open') return dev;
    return null;
  };

  const killActiveStream = (reason = 'stop') => {
    activeRunId += 1;
    const abort = activeAbort; activeAbort = null;
    if (abort && !abort.signal.aborted) abort.abort(new Error(reason));
    const child = activeChild; activeChild = null;
    if (child) {
      try { child.stdout?.destroy?.(); } catch { /* ignore */ }
      try { child.kill?.('SIGTERM'); } catch { /* ignore */ }
    }
  };

  const ensureFocus = () => {
    if (!audioFocus) return true;
    if (focusHandle && focusHandle.getFocus() !== FOCUS_STATES.NONE) {
      if (focusHandle.getFocus() !== FOCUS_STATES.FOREGROUND) audioFocus.resumeContent({ reason: 'music_play' });
      return focusHandle.getFocus() === FOCUS_STATES.FOREGROUND;
    }
    focusHandle = audioFocus.acquire(AUDIO_CHANNELS.CONTENT, {
      owner: 'music',
      onPreempt: (meta = {}) => {
        if (!currentTrack || state === 'idle') return;
        killActiveStream(meta.userPaused ? 'user_pause' : 'focus_preempt');
        if (meta.userPaused) { userPaused = true; state = 'paused'; }
        else if (!userPaused) { state = 'paused_by_focus'; }
        notifyState();
      },
      onResume: () => {
        if (!currentTrack || state === 'idle') return;
        userPaused = false;
        if (state === 'paused_by_focus' || state === 'paused') startStreamingCurrentTrack();
      },
      onFocusChange: (nextFocus, meta = {}) => {
        if (nextFocus === FOCUS_STATES.NONE && meta?.reason !== 'user_stop') {
          killActiveStream(meta?.reason || 'focus_lost');
          focusHandle = null; state = 'idle'; userPaused = false; notifyState();
        }
      },
      onSkip: () => { void next(); },
    });
    return focusHandle.getFocus() === FOCUS_STATES.FOREGROUND;
  };

  function startStreamingCurrentTrack() {
    if (!currentTrack) return { ok: false, error: 'No track selected' };
    const device = resolveDevice(targetDeviceId);
    if (!device || device.conn?.readyState !== 'open') {
      lastError = 'No connected StackChan device'; state = 'paused_by_focus'; notifyState();
      return { ok: false, error: lastError };
    }
    killActiveStream('restart');
    const runId = ++activeRunId;
    const abortController = new AbortController();
    activeAbort = abortController;
    const { signal } = abortController;
    const basePositionMs = positionMs;
    const frameDurationMs = Math.max(10, Math.min(120, Math.floor(Number(device.audioFrameDurationMs) || 60)));
    const sampleRate = Math.max(8000, Math.min(48000, Math.floor(Number(device.audioSampleRate) || 16000)));
    const channels = Math.max(1, Math.min(2, Math.floor(Number(device.audioChannels) || 1)));
    const args = buildFfmpegMusicArgs({ input: currentTrack.input, seekSec: basePositionMs / 1000, sampleRate, channels, frameDurationMs, bitrate });
    const child = spawnImpl(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    activeChild = child; state = 'playing'; lastError = ''; notifyState();

    const demuxer = createOggOpusDemuxer();
    const pacer = createDownlinkPacer({ frameDurationMs, prebufferFrames, pacing, ...(sleepImpl ? { sleepImpl } : {}), nowImpl });
    const sendPacket = createDevicePacketSender(device, { encodeFrame, opusMsgType });
    const stderrChunks = [];
    child.stderr?.on?.('data', (c) => { if (stderrChunks.length < 8) stderrChunks.push(c); });

    activeRunPromise = (async () => {
      let ttsStarted = false, runPackets = 0, streamError = null;
      child.on?.('error', (err) => { streamError = err; });
      try {
        for await (const chunk of child.stdout) {
          if (signal.aborted || runId !== activeRunId || device.conn?.readyState !== 'open') break;
          for (const pkt of demuxer.push(chunk)) {
            if (signal.aborted || runId !== activeRunId || device.conn?.readyState !== 'open') break;
            if (!ttsStarted) { ttsStarted = true; device.conn.sendJson(buildTtsState('start')); }
            await pacer.paceNext(signal);
            if (signal.aborted || runId !== activeRunId || device.conn?.readyState !== 'open') break;
            sendPacket(pkt);
            runPackets += 1; packetsSentTotal += 1;
            positionMs = basePositionMs + runPackets * frameDurationMs;
            device.downlinkPackets = (device.downlinkPackets || 0) + 1;
          }
        }
        if (!signal.aborted && runId === activeRunId && ttsStarted && device.conn?.readyState === 'open') await pacer.drain(signal);
      } catch (err) {
        if (!signal.aborted && runId === activeRunId) streamError = err;
      } finally {
        if (activeChild === child) activeChild = null;
        if (activeAbort === abortController) activeAbort = null;
        if (ttsStarted && device.conn?.readyState === 'open' && !signal.aborted && runId === activeRunId) {
          device.conn.sendJson(buildTtsState('stop'));
        }
      }
      if (signal.aborted || runId !== activeRunId) return;
      if (streamError) {
        lastError = Buffer.concat(stderrChunks).toString('utf8').trim().slice(0, 200) || streamError?.message || 'ffmpeg streaming error';
        logger?.warn?.(`[music-player] stream error: ${lastError}`);
      }
      if (!streamError && currentTrack?.kind === 'local' && playlist.length > 1 && currentIndex >= 0 && currentIndex + 1 < playlist.length) {
        await play({ index: currentIndex + 1, deviceId: targetDeviceId });
        return;
      }
      state = 'idle'; positionMs = 0;
      const handle = focusHandle; focusHandle = null;
      handle?.release('track_complete');
      notifyState();
    })();
    return { ok: true };
  }

  async function play({ track = '', url = '', index = null, seekSec = 0, deviceId = '' } = {}) {
    if (deviceId) targetDeviceId = String(deviceId).trim();
    const device = resolveDevice(targetDeviceId);
    if (!device) return { ok: false, error: 'No connected StackChan device' };

    if (url) {
      const validated = await validatePublicStreamUrl(url, { lookupImpl });
      if (!validated.ok) return { ok: false, error: validated.error };
      currentTrack = { kind: 'url', name: validated.hostname, input: validated.url };
      currentIndex = -1;
    } else if (track) {
      const resolved = resolveSafeMusicTrackPath(resolvedMusicDir, track);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      playlist = listLocalTracks(resolvedMusicDir);
      currentIndex = playlist.findIndex((t) => t.filePath === resolved.filePath);
      currentTrack = { kind: 'local', name: resolved.name, input: resolved.filePath, relativePath: resolved.relativePath };
    } else {
      playlist = listLocalTracks(resolvedMusicDir);
      if (playlist.length === 0) return { ok: false, error: `No playable audio files found in ${resolvedMusicDir}` };
      const pickedIdx = Number.isInteger(index) && index >= 0 && index < playlist.length
        ? index
        : (currentIndex >= 0 && currentIndex < playlist.length ? currentIndex : 0);
      currentIndex = pickedIdx;
      const picked = playlist[pickedIdx];
      currentTrack = { kind: 'local', name: picked.name, input: picked.filePath, relativePath: picked.relativePath };
    }

    userPaused = false;
    positionMs = Number.isFinite(Number(seekSec)) && Number(seekSec) > 0 ? Math.round(Number(seekSec) * 1000) : 0;
    const hasForeground = ensureFocus();
    if (hasForeground) {
      const started = startStreamingCurrentTrack();
      if (!started.ok) return started;
    } else {
      killActiveStream('waiting_for_focus');
      state = 'paused_by_focus';
      notifyState();
    }
    return { ok: true, ...getStatus() };
  }

  function pause() {
    if (!currentTrack || state === 'idle') return { ok: false, error: 'Nothing is playing' };
    userPaused = true;
    killActiveStream('user_pause');
    state = 'paused';
    if (focusHandle) audioFocus?.pauseContent?.({ reason: 'music_pause' });
    notifyState();
    return { ok: true, ...getStatus() };
  }

  function resume() {
    if (!currentTrack || state === 'idle') return { ok: false, error: 'Nothing to resume' };
    userPaused = false;
    if (focusHandle && audioFocus) {
      const res = audioFocus.resumeContent({ reason: 'music_resume' });
      if (res?.focus === FOCUS_STATES.FOREGROUND && state !== 'playing') {
        const started = startStreamingCurrentTrack();
        if (!started.ok) return started;
      } else if (res?.focus !== FOCUS_STATES.FOREGROUND) {
        state = 'paused_by_focus';
        notifyState();
      }
      return { ok: true, ...getStatus() };
    }
    const started = startStreamingCurrentTrack();
    return started.ok ? { ok: true, ...getStatus() } : started;
  }

  async function next({ deviceId = '' } = {}) {
    playlist = listLocalTracks(resolvedMusicDir);
    if (playlist.length === 0) return { ok: false, error: `No playable audio files found in ${resolvedMusicDir}` };
    const nextIdx = currentIndex >= 0 ? (currentIndex + 1) % playlist.length : 0;
    return play({ index: nextIdx, deviceId: deviceId || targetDeviceId });
  }

  async function prev({ deviceId = '' } = {}) {
    playlist = listLocalTracks(resolvedMusicDir);
    if (playlist.length === 0) return { ok: false, error: `No playable audio files found in ${resolvedMusicDir}` };
    const prevIdx = currentIndex >= 0 ? (currentIndex - 1 + playlist.length) % playlist.length : 0;
    return play({ index: prevIdx, deviceId: deviceId || targetDeviceId });
  }

  function stop() {
    const wasActive = state !== 'idle' || Boolean(currentTrack);
    killActiveStream('user_stop');
    const device = resolveDevice(targetDeviceId);
    if (wasActive && device?.conn?.readyState === 'open') {
      device.conn.sendJson(buildTtsState('stop'));
    }
    state = 'idle';
    userPaused = false;
    positionMs = 0;
    const handle = focusHandle;
    focusHandle = null;
    handle?.release('user_stop');
    notifyState();
    return { ok: true, ...getStatus() };
  }

  function getStatus() {
    const tracks = listLocalTracks(resolvedMusicDir).map(({ index, name, relativePath }) => ({ index, name, relativePath }));
    return {
      ok: true,
      state,
      active: isActive(),
      userPaused,
      musicDir: resolvedMusicDir,
      positionMs,
      packetsSent: packetsSentTotal,
      track: currentTrack ? { kind: currentTrack.kind, name: currentTrack.name, ...(currentTrack.relativePath ? { relativePath: currentTrack.relativePath } : {}) } : null,
      trackIndex: currentIndex,
      tracks,
      lastError: lastError || null,
    };
  }

  function isActive() {
    return state === 'playing' || state === 'paused_by_focus';
  }

  async function control(body = {}) {
    const action = String(body?.action || 'status').trim().toLowerCase();
    switch (action) {
      case 'play': return play(body);
      case 'pause': return pause();
      case 'resume': return resume();
      case 'next': return next(body);
      case 'prev': return prev(body);
      case 'stop': return stop();
      case 'status': return getStatus();
      default: return { ok: false, error: `Unsupported music action: ${action}` };
    }
  }

  return {
    play,
    pause,
    resume,
    next,
    prev,
    stop,
    control,
    getStatus,
    isActive,
    waitForIdle: () => activeRunPromise || Promise.resolve(),
    destroy: () => { stop(); },
  };
}
