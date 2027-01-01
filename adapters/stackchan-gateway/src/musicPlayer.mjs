import { spawn } from 'node:child_process';
import dns from 'node:dns';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AUDIO_CHANNELS, FOCUS_STATES } from './audioFocus.mjs';
import { createDownlinkPacer } from './audioCodec.mjs';
import { createDevicePacketSender } from './downlinkBuffer.mjs';
import { feedMusicStream, requestMusicStream } from './musicStreamInput.mjs';
import { STACKCHAN_MSG, buildTtsState, encodeStackChanFrame } from './protocol.mjs';
import { formatMusicScreenBanner } from './stageMusicFragment.mjs';
import { cancelPhotoPose } from './photoPose.mjs';
import { clearPendingPlaceChoice } from './placeScenery.mjs';
import { bindMusicStream } from './playbackBargeIn.mjs';

export const DEFAULT_MUSIC_DIR = path.join(os.homedir(), '.web-agent-hub', 'music');
export const FFMPEG_LOCAL_PROTOCOL_WHITELIST = 'file';
export const FFMPEG_PIPE_PROTOCOL_WHITELIST = 'pipe';
export const ALLOWED_AUDIO_EXTENSIONS = Object.freeze(
  new Set(['.mp3', '.ogg', '.opus', '.wav', '.flac', '.m4a', '.aac', '.webm', '.wma']),
);

const OGG_CAPTURE = Buffer.from('OggS', 'ascii');
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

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

export async function openValidatedPublicStream(
  initialUrl,
  { maxRedirects = 5, lookupImpl = dns.promises.lookup, httpImpl = http, httpsImpl = https,
    signal = null, timeoutMs = 15_000, streamIdleTimeoutMs = 30_000 } = {},
) {
  let currentUrl = String(initialUrl || '').trim();
  const limit = Math.max(0, Math.min(10, Math.floor(Number(maxRedirects) || 0)));

  for (let hop = 0; hop <= limit; hop += 1) {
    if (signal?.aborted) return { ok: false, error: 'Stream aborted' };
    const validated = await validatePublicStreamUrl(currentUrl, { lookupImpl });
    if (!validated.ok) return { ok: false, error: validated.error };

    const step = await requestMusicStream(validated, { httpImpl, httpsImpl, signal, timeoutMs, streamIdleTimeoutMs });
    if (!step.ok) return step;
    const statusCode = Number(step.stream.statusCode || 0);
    if (REDIRECT_STATUSES.has(statusCode)) {
      const location = step.stream.headers?.location;
      step.stream.destroy();
      if (!location) return { ok: false, error: `Redirect (${statusCode}) missing Location header` };
      if (hop >= limit) return { ok: false, error: `Too many redirects (max ${limit})` };
      try { currentUrl = new URL(String(location), validated.url).href; } catch {
        return { ok: false, error: `Invalid redirect Location: ${location}` };
      }
      continue;
    }
    if (statusCode < 200 || statusCode >= 300) {
      step.stream.destroy();
      return { ok: false, error: `Upstream HTTP error ${statusCode}` };
    }
    return { ...step, url: validated.url, hostname: validated.hostname, address: validated.addresses[0], statusCode };
  }
  return { ok: false, error: `Too many redirects (max ${limit})` };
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

export function buildFfmpegMusicArgs({ input, kind = 'local', seekSec = 0, sampleRate = 16000, channels = 1, frameDurationMs = 60, bitrate = '32k' } = {}) {
  const safeSeek = Number.isFinite(Number(seekSec)) && Number(seekSec) > 0 ? Number(seekSec) : 0;
  const safeRate = Math.max(8000, Math.min(48000, Math.floor(Number(sampleRate) || 16000)));
  const safeChannels = Math.max(1, Math.min(2, Math.floor(Number(channels) || 1)));
  const safeFrameMs = [2.5, 5, 10, 20, 40, 60].includes(Number(frameDurationMs)) ? Number(frameDurationMs) : 60;
  const isPipe = kind === 'pipe' || kind === 'url' || String(input) === 'pipe:0';
  const whitelist = isPipe ? FFMPEG_PIPE_PROTOCOL_WHITELIST : FFMPEG_LOCAL_PROTOCOL_WHITELIST;
  const resolvedInput = isPipe ? 'pipe:0' : String(input);
  return [
    '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', whitelist,
    ...(!isPipe && safeSeek > 0 ? ['-ss', safeSeek.toFixed(3)] : []),
    '-i', resolvedInput,
    ...(isPipe && safeSeek > 0 ? ['-ss', safeSeek.toFixed(3)] : []),
    '-vn', '-c:a', 'libopus', '-ar', String(safeRate), '-ac', String(safeChannels),
    '-frame_duration', String(safeFrameMs), '-b:a', String(bitrate || '32k'), '-application', 'audio', '-f', 'ogg', 'pipe:1',
  ];
}

function killChild(child) {
  if (!child) return;
  try { child.stdin?.destroy?.(); } catch { /* ignore */ }
  try { child.stdout?.destroy?.(); } catch { /* ignore */ }
  try { child.stderr?.destroy?.(); } catch { /* ignore */ }
  const exited = (child.exitCode !== null && child.exitCode !== undefined)
    || (child.signalCode !== null && child.signalCode !== undefined);
  if (!child.killed && !exited) {
    try { child.kill?.('SIGTERM'); } catch { /* ignore */ }
  }
}

export function createMusicPlayer({
  musicDir = process.env.STACKCHAN_MUSIC_DIR || DEFAULT_MUSIC_DIR,
  neteaseMusic = null,
  ytdlpMedia = null,
  audioFocus = null,
  devices = null,
  getTargetDevice = null,
  ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg',
  spawnImpl = spawn,
  lookupImpl = dns.promises.lookup,
  httpImpl = http,
  httpsImpl = https,
  encodeFrame = encodeStackChanFrame,
  opusMsgType = STACKCHAN_MSG.OPUS,
  pacing = true,
  prebufferFrames = 5,
  bitrate = '32k',
  maxBufferedTrackBytes = 20 * 1024 * 1024,
  maxStreamRetries = 2,
  streamRetryDelaysMs = [500, 1500],
  sleepImpl = undefined,
  nowImpl = Date.now,
  onStateChange = null,
  logger = console,
} = {}) {
  const resolvedMusicDir = String(musicDir || DEFAULT_MUSIC_DIR).trim() || DEFAULT_MUSIC_DIR;
  const retryLimit = Math.max(0, Math.min(2, Math.trunc(maxStreamRetries)));
  let state = 'idle', playlist = [], currentIndex = -1, remotePlaylist = [], remoteIndex = -1, currentTrack = null, targetDeviceId = '', activeDeviceId = '';
  let positionMs = 0, packetsSentTotal = 0, userPaused = false, lastError = '';
  let focusHandle = null, activeChild = null, activeAbort = null, activeRunId = 0, activeRunPromise = null;
  let preparationRevision = 0;

  const superseded = () => ({ ok: false, code: 'PLAYBACK_SUPERSEDED', error: 'Local playback request was superseded' });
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
    killChild(child);
  };

  const resetToIdle = (reason, { resetPosition = false } = {}) => {
    state = 'idle'; userPaused = false; activeDeviceId = '';
    if (resetPosition) positionMs = 0;
    const handle = focusHandle; focusHandle = null;
    handle?.release(reason);
    notifyState();
  };

  const disarmMusicPlayback = (device) => {
    if (!device?._musicPlayToken || device._musicPlayToken !== device.audioEpoch) return false;
    device._musicPlayToken = null;
    device.onReplyPlayback?.(false);
    return true;
  };

  const stopMusicPlayback = () => {
    const device = resolveDevice(activeDeviceId || targetDeviceId);
    if (state === 'playing' && disarmMusicPlayback(device) && device.conn?.readyState === 'open') device.conn.sendJson(buildTtsState('stop'));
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
        disarmMusicPlayback(resolveDevice(activeDeviceId || targetDeviceId));
        if (meta.userPaused) { preparationRevision += 1; userPaused = true; state = 'paused'; }
        else if (!userPaused) { state = 'paused_by_focus'; }
        notifyState();
      },
      onResume: ({ reason }) => {
        if (!currentTrack || state === 'idle' || reason === 'music_play') return;
        userPaused = false;
        if (state === 'paused_by_focus' || state === 'paused') startStreamingCurrentTrack();
      },
      onFocusChange: (nextFocus, meta = {}) => {
        if (nextFocus === FOCUS_STATES.NONE && meta?.reason !== 'user_stop') {
          killActiveStream(meta?.reason || 'focus_lost');
          disarmMusicPlayback(resolveDevice(activeDeviceId || targetDeviceId));
          focusHandle = null; state = 'idle'; userPaused = false; activeDeviceId = ''; notifyState();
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
    const finishStream = bindMusicStream(device, signal);
    const isCurrent = () => !signal.aborted && runId === activeRunId;
    const frameDurationMs = Math.max(10, Math.min(120, Math.floor(Number(device.audioFrameDurationMs) || 60)));
    const sampleRate = Math.max(8000, Math.min(48000, Math.floor(Number(device.audioSampleRate) || 16000)));
    const channels = Math.max(1, Math.min(2, Math.floor(Number(device.audioChannels) || 1)));
    const trackSnapshot = currentTrack;
    const isRemote = trackSnapshot.kind === 'url';
    async function streamAttempt(retryCount) {
      const basePositionMs = positionMs;
      const args = buildFfmpegMusicArgs({
        input: isRemote ? 'pipe:0' : trackSnapshot.input,
        kind: isRemote ? 'pipe' : 'local',
        seekSec: basePositionMs / 1000, sampleRate, channels, frameDurationMs, bitrate,
      });
      const child = spawnImpl(ffmpegBin, args, { stdio: [isRemote ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true });
      const childResult = once(child, 'close', { signal }).then(([code, exitSignal]) => {
        if (exitSignal) return new Error(`ffmpeg exited on signal ${exitSignal}`);
        return typeof code === 'number' && code !== 0 ? new Error(`ffmpeg exited with code ${code}`) : null;
      }, (err) => err);
      activeChild = child;
      if (retryCount === 0) {
        activeDeviceId = device.id; state = 'playing'; lastError = ''; notifyState();
      }
      const demuxer = createOggOpusDemuxer();
      const pacer = createDownlinkPacer({ frameDurationMs, prebufferFrames, pacing, ...(sleepImpl ? { sleepImpl } : {}), nowImpl });
      const sendPacket = createDevicePacketSender(device, { encodeFrame, opusMsgType });
      const stderrChunks = [];
      child.stderr?.on?.('data', (c) => { if (stderrChunks.length < 8) stderrChunks.push(c); });
      child.stdin?.on?.('error', () => { /* ignore EPIPE when ffmpeg exits early */ });
      let musicPlayToken = null, runPackets = 0, streamError = null, disconnected = false, runUpstream = null, input = null;
      try {
        if (isRemote) {
          let streamUrl = trackSnapshot.input;
          if (trackSnapshot.source === 'netease' && trackSnapshot.songId && neteaseMusic?.resolveSongUrl
              && (retryCount > 0 || nowImpl() >= (trackSnapshot.urlExpiresAtMs || 0))) {
            const refreshed = await neteaseMusic.resolveSongUrl(trackSnapshot.songId);
            if (!isCurrent()) return;
            if (!refreshed.ok) {
              streamError = new Error(refreshed.error || '刷新网易云播放链接失败');
            } else {
              const revalidated = await validatePublicStreamUrl(refreshed.url, { lookupImpl });
              if (!isCurrent()) return;
              if (!revalidated.ok) {
                streamError = new Error(revalidated.error);
              } else {
                trackSnapshot.input = revalidated.url;
                trackSnapshot.urlExpiresAtMs = refreshed.expiresAtMs;
                streamUrl = revalidated.url;
              }
            }
          }
          if (!streamError) {
            const opened = await openValidatedPublicStream(streamUrl, { lookupImpl, httpImpl, httpsImpl, signal });
            if (!isCurrent()) {
              if (opened.ok) opened.stream.destroy();
              return;
            }
            if (!opened.ok) {
              streamError = new Error(opened.error);
            } else {
              runUpstream = opened.stream;
              input = feedMusicStream(opened, child.stdin, { signal, maxBufferedTrackBytes });
            }
          }
        }
        if (!streamError) {
          for await (const chunk of child.stdout) {
            if (!isCurrent()) break;
            if (device.conn?.readyState !== 'open') { disconnected = true; break; }
            for (const pkt of demuxer.push(chunk)) {
              if (!isCurrent()) break;
              if (device.conn?.readyState !== 'open') { disconnected = true; break; }
              if (!musicPlayToken) {
                clearPendingPlaceChoice(device); cancelPhotoPose(device, { clearEmotion: true });
                musicPlayToken = device.audioEpoch = (Number(device.audioEpoch) || 0) + 1;
                device.onReplyPlayback?.(true, signal);
                device._musicPlayToken = musicPlayToken;
                device.conn.sendJson(buildTtsState('start'));
                device.conn.sendJson(buildTtsState('sentence_start', formatMusicScreenBanner(trackSnapshot)));
              }
              await pacer.paceNext(signal);
              if (!isCurrent()) break;
              if (device.conn?.readyState !== 'open') { disconnected = true; break; }
              sendPacket(pkt);
              runPackets += 1; packetsSentTotal += 1;
              positionMs = basePositionMs + runPackets * frameDurationMs;
              device.downlinkPackets = (device.downlinkPackets || 0) + 1;
            }
            if (disconnected) break;
          }
          if (isCurrent() && !disconnected && device.conn?.readyState !== 'open') {
            disconnected = true;
          }
          if (isCurrent() && !disconnected) streamError = await childResult;
          if (isCurrent() && !disconnected && musicPlayToken && device.conn?.readyState === 'open') {
            await pacer.drain(signal);
          }
        }
      } catch (err) {
        if (isCurrent()) streamError = err;
      } finally {
        if (activeChild === child) activeChild = null;
        streamError = input?.error || streamError;
        input?.dispose();
        if (!input) runUpstream?.destroy();
        killChild(child);
        if (device._musicPlayToken === musicPlayToken && disarmMusicPlayback(device)) {
          if (device.conn?.readyState === 'open' && isCurrent()) device.conn.sendJson(buildTtsState('stop'));
        }
      }
      return { streamError, disconnected, runPackets, stderrChunks, interrupted: Boolean(input?.error || input?.bytesReceived),
        upstreamError: Boolean(input?.error || (isRemote && !runUpstream && streamError)) };
    }

    activeRunPromise = (async () => {
      let retryCount = 0, firstUpstreamError = '';
      try {
        while (isCurrent()) {
          if (device.conn?.readyState !== 'open') { resetToIdle('device_disconnect'); return; }
          const attempt = await streamAttempt(retryCount);
          if (!isCurrent() || !attempt) return;
          const { streamError, disconnected, runPackets, stderrChunks, interrupted, upstreamError } = attempt;
          if (disconnected || device.conn?.readyState !== 'open') { resetToIdle('device_disconnect'); return; }
          if (!streamError) break;

          const retriesUsed = runPackets * frameDurationMs >= 30_000 ? 0 : retryCount;
          if (retriesUsed === 0) firstUpstreamError = '';
          if (upstreamError && !firstUpstreamError) firstUpstreamError = streamError.message;
          if (isRemote && (interrupted || retryCount > 0) && !userPaused && retriesUsed < retryLimit) {
            retryCount = retriesUsed + 1;
            await delay(streamRetryDelaysMs?.[retriesUsed] ?? 1500, null, { signal }).catch((err) => {
              if (isCurrent()) throw err;
            });
            continue;
          }
          const root = firstUpstreamError || streamError.message;
          const stderr = Buffer.concat(stderrChunks).toString('utf8').trim().slice(0, 200);
          throw new Error([root, streamError.message !== root ? streamError.message : '', stderr].filter(Boolean).join('; '));
        }
        if (!isCurrent()) return;
        if (currentTrack?.kind === 'local' && playlist.length > 1 && currentIndex >= 0 && currentIndex + 1 < playlist.length) {
          const advanced = await play({ index: currentIndex + 1, deviceId: targetDeviceId });
          if (advanced.ok || !isCurrent()) return;
        }
        if (currentTrack?.source === 'netease' && remotePlaylist.length > 1 && remoteIndex >= 0 && remoteIndex + 1 < remotePlaylist.length) {
          const advanced = await stepRemotePlaylist(1, { deviceId: targetDeviceId, wrap: false });
          if (advanced?.ok || !isCurrent()) return;
        }
        resetToIdle('track_complete', { resetPosition: true });
      } catch (err) {
        if (!isCurrent()) return;
        lastError = err?.message || String(err);
        logger?.warn?.(`[music-player] stream error: ${lastError}`);
        resetToIdle('track_complete', { resetPosition: true });
      } finally {
        finishStream();
        if (activeAbort === abortController) activeAbort = null;
      }
    })();
    return { ok: true };
  }

  async function play({ track = '', url = '', query = '', source = '', songId = null, trackName = '', index = null, seekSec = 0, deviceId = '' } = {}, { beforePlayback, remoteQueue } = {}) {
    const revision = ++preparationRevision;
    const preferredId = deviceId ? String(deviceId).trim() : targetDeviceId;
    const ready = () => resolveDevice(preferredId)?.conn?.readyState === 'open';
    if (!ready()) return { ok: false, error: 'No connected StackChan device' };

    const cleanQuery = String(query || '').trim();
    const cleanSource = String(source || '').trim().toLowerCase();
    const numericSongId = songId !== null && songId !== undefined && String(songId).trim() !== '' ? Number(songId) : null;
    if (numericSongId !== null && (!Number.isSafeInteger(numericSongId) || numericSongId <= 0)) return { ok: false, error: 'songId must be a positive integer' };
    let selectedTrack, selectedIndex = -1, tracks = playlist, candidates = remoteQueue?.tracks || [], candidateIndex = remoteQueue?.index ?? -1;
    if (cleanQuery || numericSongId) {
      let resolvedTrack;
      if (cleanQuery) {
        const directYtdlp = cleanSource === 'ytdlp' || cleanSource === 'bilibili' || cleanSource === 'youtube';
        if (directYtdlp) {
          if (!ytdlpMedia || typeof ytdlpMedia.isEnabled !== 'function' || !ytdlpMedia.isEnabled()) {
            return { ok: false, error: 'yt-dlp 通用音频解析服务未启用' };
          }
          const res = await ytdlpMedia.searchAndResolve(cleanQuery, { source: cleanSource });
          if (!res.ok) return { ok: false, error: res.error || 'yt-dlp 未找到可播放音频' };
          resolvedTrack = res.track;
        } else {
          let neteaseError = '';
          if (neteaseMusic && typeof neteaseMusic.isEnabled === 'function' && neteaseMusic.isEnabled()) {
            const res = await neteaseMusic.searchAndResolve(cleanQuery);
            if (res.ok) {
              resolvedTrack = res.track;
              candidates = Array.isArray(res.candidates) ? res.candidates : [];
              candidateIndex = Number.isInteger(res.candidateIndex) ? res.candidateIndex : 0;
            } else {
              neteaseError = res.error || '未找到可播放的网易云歌曲';
            }
          } else {
            neteaseError = '网易云在线音乐服务未启用';
          }
          if (!resolvedTrack) {
            if (cleanSource !== 'netease' && ytdlpMedia && typeof ytdlpMedia.isEnabled === 'function' && ytdlpMedia.isEnabled()) {
              const fallback = await ytdlpMedia.searchAndResolve(cleanQuery, { source: 'auto' });
              if (fallback.ok) {
                resolvedTrack = fallback.track;
              } else {
                return { ok: false, error: `网易云失败（${neteaseError}）；yt-dlp 回退失败（${fallback.error || '未找到可播放音频'}）` };
              }
            } else {
              return { ok: false, error: neteaseError };
            }
          }
        }
      } else {
        if (!neteaseMusic || typeof neteaseMusic.isEnabled !== 'function' || !neteaseMusic.isEnabled()) {
          return { ok: false, error: '网易云在线音乐服务未启用' };
        }
        const res = await neteaseMusic.resolveSongUrl(numericSongId);
        if (!res.ok) return { ok: false, error: res.error || '获取网易云歌曲播放链接失败' };
        resolvedTrack = {
          kind: 'url',
          source: 'netease',
          songId: numericSongId,
          name: String(trackName || '').trim() || `网易云歌曲 #${numericSongId}`,
          input: res.url,
          urlExpiresAtMs: res.expiresAtMs,
        };
      }
      const validated = await validatePublicStreamUrl(resolvedTrack.input, { lookupImpl });
      if (!validated.ok) return { ok: false, error: validated.error };
      selectedTrack = { ...resolvedTrack, input: validated.url };
    } else if (url) {
      const validated = await validatePublicStreamUrl(url, { lookupImpl });
      if (!validated.ok) return { ok: false, error: validated.error };
      selectedTrack = { kind: 'url', name: String(trackName || '').trim() || validated.hostname, input: validated.url };
    } else if (track) {
      const resolved = resolveSafeMusicTrackPath(resolvedMusicDir, track);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      tracks = listLocalTracks(resolvedMusicDir);
      selectedIndex = tracks.findIndex((t) => t.filePath === resolved.filePath);
      selectedTrack = { kind: 'local', name: resolved.name, input: resolved.filePath, relativePath: resolved.relativePath };
    } else {
      tracks = listLocalTracks(resolvedMusicDir);
      if (tracks.length === 0) return { ok: false, error: `No playable audio files found in ${resolvedMusicDir}` };
      if (index !== null && (!Number.isInteger(index) || index < 0 || index >= tracks.length)) return { ok: false, error: 'Invalid music track index' };
      selectedIndex = index ?? (currentIndex >= 0 && currentIndex < tracks.length ? currentIndex : 0);
      const picked = tracks[selectedIndex];
      selectedTrack = { kind: 'local', name: picked.name, input: picked.filePath, relativePath: picked.relativePath };
    }

    if (revision !== preparationRevision) return superseded();
    if (!ready()) return { ok: false, error: 'No connected StackChan device' };
    if (beforePlayback) {
      const prepared = await beforePlayback();
      if (!prepared.ok) return prepared;
      if (revision !== preparationRevision) return superseded();
      if (!ready()) return { ok: false, error: 'No connected StackChan device' };
    }
    targetDeviceId = preferredId; currentTrack = selectedTrack; currentIndex = selectedIndex;
    playlist = tracks; remotePlaylist = candidates; remoteIndex = candidateIndex;
    userPaused = false;
    positionMs = Number.isFinite(Number(seekSec)) && Number(seekSec) > 0 ? Math.round(Number(seekSec) * 1000) : 0;
    if (ensureFocus()) {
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
    preparationRevision += 1;
    userPaused = true;
    killActiveStream('user_pause');
    stopMusicPlayback();
    state = 'paused';
    if (focusHandle) audioFocus?.pauseContent?.({ reason: 'music_pause' });
    notifyState();
    return { ok: true, ...getStatus() };
  }

  function resume({ beforePlayback } = {}) {
    if (!currentTrack || state === 'idle') return { ok: false, error: 'Nothing to resume' };
    if (resolveDevice()?.conn?.readyState !== 'open') return { ok: false, error: 'No connected StackChan device' };
    const track = currentTrack.kind === 'local' ? resolveSafeMusicTrackPath(resolvedMusicDir, currentTrack.relativePath) : null;
    if (track && !track.ok) return track;
    if (beforePlayback) return beforePlayback().then((prepared) => prepared.ok ? resume() : prepared);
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

  async function stepRemotePlaylist(delta, { deviceId = '', wrap = true } = {}, options) {
    if (remotePlaylist.length === 0) return { ok: false, error: '没有可切换的在线歌曲列表' };
    const queue = remotePlaylist, len = queue.length;
    const base = remoteIndex >= 0 ? remoteIndex : 0;
    for (let step = 1; step < len; step += 1) {
      const rawIdx = base + delta * step;
      if (!wrap && (rawIdx < 0 || rawIdx >= len)) break;
      const idx = ((rawIdx % len) + len) % len;
      const song = queue[idx];
      if (!song?.id) continue;
      const preparing = play({ songId: song.id, trackName: song.name, deviceId: deviceId || targetDeviceId }, { ...options, remoteQueue: { tracks: queue, index: idx } });
      const revision = preparationRevision;
      const res = await preparing;
      if (revision !== preparationRevision) return superseded();
      if (res.ok) return res;
      if (res.code === 'TV_HANDOFF_FAILED') return res;
    }
    return { ok: false, error: '列表中的候选歌曲均无法播放' };
  }

  const stepPlaylist = (delta, { deviceId = '' } = {}, options) => {
    if (currentTrack?.source === 'netease' && remotePlaylist.length > 1) {
      return stepRemotePlaylist(delta, { deviceId }, options);
    }
    const tracks = listLocalTracks(resolvedMusicDir);
    if (tracks.length === 0) return { ok: false, error: `No playable audio files found in ${resolvedMusicDir}` };
    const idx = currentIndex >= 0 ? (currentIndex + delta + tracks.length) % tracks.length : 0;
    return play({ index: idx, deviceId: deviceId || targetDeviceId }, options);
  };
  const next = (opts, prepare) => stepPlaylist(1, opts, prepare);
  const prev = (opts, prepare) => stepPlaylist(-1, opts, prepare);

  function stop() {
    preparationRevision += 1;
    remotePlaylist = []; remoteIndex = -1;
    killActiveStream('user_stop');
    stopMusicPlayback();
    resetToIdle('user_stop', { resetPosition: true });
    return { ok: true, ...getStatus() };
  }

  function handleDeviceDisconnect(deviceId = '') {
    const cleanId = String(deviceId || '').trim();
    if (cleanId && activeDeviceId && activeDeviceId !== cleanId) return;
    if (cleanId && !activeDeviceId && targetDeviceId && targetDeviceId !== cleanId) return;
    preparationRevision += 1;
    if (state === 'idle' && !activeChild && !focusHandle) { activeDeviceId = ''; return; }
    killActiveStream('device_disconnect');
    resetToIdle('device_disconnect');
  }

  const isActive = () => state === 'playing' || state === 'paused_by_focus';
  function getStatus() {
    const tracks = listLocalTracks(resolvedMusicDir).map(({ index, name, relativePath }) => ({ index, name, relativePath }));
    return {
      ok: true, state, active: isActive(), userPaused, musicDir: resolvedMusicDir, positionMs, packetsSent: packetsSentTotal,
      track: currentTrack ? {
        kind: currentTrack.kind,
        name: currentTrack.name,
        ...(currentTrack.title ? { title: currentTrack.title } : {}),
        ...(currentTrack.artists ? { artists: currentTrack.artists } : {}),
        ...(currentTrack.album ? { album: currentTrack.album } : {}),
        ...(currentTrack.durationMs ? { durationMs: currentTrack.durationMs } : {}),
        ...(currentTrack.source ? { source: currentTrack.source } : {}),
        ...(currentTrack.sourcePlatform ? { sourcePlatform: currentTrack.sourcePlatform } : {}),
        ...(currentTrack.songId ? { songId: currentTrack.songId } : {}),
        ...(currentTrack.relativePath ? { relativePath: currentTrack.relativePath } : {}),
      } : null,
      trackIndex: currentIndex, tracks, lastError: lastError || null,
      netease: neteaseMusic && typeof neteaseMusic.getAuthStatus === 'function' ? neteaseMusic.getAuthStatus() : { enabled: false },
      ytdlp: ytdlpMedia && typeof ytdlpMedia.getStatus === 'function' ? ytdlpMedia.getStatus() : { enabled: false },
    };
  }

  async function control(body = {}, options) {
    const action = String(body?.action || 'status').trim().toLowerCase();
    switch (action) {
      case 'play': return play(body, options);
      case 'pause': return pause();
      case 'resume': return resume(options);
      case 'next': return next(body, options);
      case 'prev': return prev(body, options);
      case 'stop': return stop();
      case 'status': return getStatus();
      default: return { ok: false, error: `Unsupported music action: ${action}` };
    }
  }

  return { play, pause, resume, next, prev, stop, handleDeviceDisconnect, control, getStatus, isActive, waitForIdle: () => activeRunPromise || Promise.resolve(), destroy: () => { stop(); } };
}
