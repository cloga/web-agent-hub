import { spawn } from 'node:child_process';
import { wrapPcm16AsWav } from './speech.mjs';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const OGG_CAPTURE_PATTERN = Buffer.from('OggS', 'ascii');
const DEFAULT_PREBUFFER_FRAMES = 5;

const defaultSleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, Math.max(0, ms));
  timer.unref?.();
});

// Precomputed Ogg CRC-32 lookup table (polynomial 0x04C11DB7, MSB-first, no reflection).
const OGG_CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let r = i << 24;
  for (let j = 0; j < 8; j += 1) {
    r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
  }
  OGG_CRC_TABLE[i] = r >>> 0;
}

function oggCrc32(buf) {
  let crc = 0;
  for (let i = 0; i < buf.length; i += 1) {
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ buf[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

function buildOggPage({ headerType = 0, granulePos = 0n, serial = 1, sequence = 0, packets = [] }) {
  const segments = [];
  const bodies = [];
  for (const raw of packets) {
    const pkt = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    bodies.push(pkt);
    let remaining = pkt.length;
    while (remaining >= 255) {
      segments.push(255);
      remaining -= 255;
    }
    segments.push(remaining);
  }
  if (segments.length > 255) {
    throw new Error('Ogg page segment count exceeds 255.');
  }
  const body = bodies.length === 1 ? bodies[0] : Buffer.concat(bodies);
  const header = Buffer.alloc(27 + segments.length);
  OGG_CAPTURE_PATTERN.copy(header, 0);
  header[4] = 0; // stream structure version
  header[5] = headerType & 0xff;
  header.writeBigInt64LE(BigInt(granulePos), 6);
  header.writeUInt32LE(serial >>> 0, 14);
  header.writeUInt32LE(sequence >>> 0, 18);
  header.writeUInt32LE(0, 22); // CRC placeholder
  header[26] = segments.length;
  for (let i = 0; i < segments.length; i += 1) header[27 + i] = segments[i];
  const page = Buffer.concat([header, body]);
  page.writeUInt32LE(oggCrc32(page), 22);
  return page;
}

/**
 * Pack raw Opus audio frames into an RFC 7845 Ogg Opus stream buffer.
 */
export function packOpusPacketsToOgg(packets, {
  sampleRate = 16000,
  channels = 1,
  frameDurationMs = 60,
  preSkip = 312,
  serial = 0x53544348,
} = {}) {
  const list = Array.isArray(packets) ? packets.filter((p) => p && p.length > 0) : [];
  const safeChannels = Math.max(1, Math.min(2, Math.floor(Number(channels) || 1)));
  const safeRate = Math.max(8000, Math.min(48000, Math.floor(Number(sampleRate) || 16000)));
  const granuleStep = BigInt(Math.max(120, Math.round((Number(frameDurationMs) || 60) * 48)));

  const opusHead = Buffer.alloc(19);
  Buffer.from('OpusHead', 'ascii').copy(opusHead, 0);
  opusHead[8] = 1; // version
  opusHead[9] = safeChannels;
  opusHead.writeUInt16LE(preSkip & 0xffff, 10);
  opusHead.writeUInt32LE(safeRate >>> 0, 12);
  opusHead.writeInt16LE(0, 16); // output gain
  opusHead[18] = 0; // channel mapping family

  const vendor = Buffer.from('web-agent-hub', 'utf8');
  const opusTags = Buffer.alloc(8 + 4 + vendor.length + 4);
  Buffer.from('OpusTags', 'ascii').copy(opusTags, 0);
  opusTags.writeUInt32LE(vendor.length, 8);
  vendor.copy(opusTags, 12);
  opusTags.writeUInt32LE(0, 12 + vendor.length);

  const pages = [
    buildOggPage({ headerType: 0x02, granulePos: 0n, serial, sequence: 0, packets: [opusHead] }),
    buildOggPage({ headerType: 0x00, granulePos: 0n, serial, sequence: 1, packets: [opusTags] }),
  ];

  let seq = 2;
  let granule = BigInt(preSkip);
  for (let i = 0; i < list.length; i += 1) {
    granule += granuleStep;
    const isLast = i === list.length - 1;
    pages.push(buildOggPage({
      headerType: isLast ? 0x04 : 0x00,
      granulePos: granule,
      serial,
      sequence: seq,
      packets: [list[i]],
    }));
    seq += 1;
  }
  return Buffer.concat(pages);
}

/**
 * Extract raw Opus audio packets from an Ogg Opus container buffer (skipping OpusHead/OpusTags).
 */
export function extractOpusPacketsFromOgg(oggBuffer) {
  const buf = Buffer.isBuffer(oggBuffer) ? oggBuffer : Buffer.from(oggBuffer || []);
  const packets = [];
  let offset = 0;
  let pendingChunks = [];

  while (offset + 27 <= buf.length) {
    if (buf[offset] !== 0x4f || buf[offset + 1] !== 0x67 || buf[offset + 2] !== 0x67 || buf[offset + 3] !== 0x53) {
      const next = buf.indexOf(OGG_CAPTURE_PATTERN, offset + 1);
      if (next < 0) break;
      offset = next;
      continue;
    }
    const segCount = buf[offset + 26];
    const headerLen = 27 + segCount;
    if (offset + headerLen > buf.length) break;

    let bodyOffset = offset + headerLen;
    let totalBodyLen = 0;
    for (let i = 0; i < segCount; i += 1) totalBodyLen += buf[offset + 27 + i];
    if (bodyOffset + totalBodyLen > buf.length) break;

    for (let i = 0; i < segCount; i += 1) {
      const segLen = buf[offset + 27 + i];
      if (segLen > 0) {
        pendingChunks.push(buf.subarray(bodyOffset, bodyOffset + segLen));
        bodyOffset += segLen;
      }
      if (segLen < 255) {
        const packet = pendingChunks.length === 1 ? Buffer.from(pendingChunks[0]) : Buffer.concat(pendingChunks);
        pendingChunks = [];
        if (packet.length > 0 && !isOpusHeaderPacket(packet)) {
          packets.push(packet);
        }
      }
    }
    offset = offset + headerLen + totalBodyLen;
  }
  return packets;
}

function isOpusHeaderPacket(packet) {
  if (packet.length < 8) return false;
  const tag = packet.subarray(0, 8).toString('ascii');
  return tag === 'OpusHead' || tag === 'OpusTags';
}

export function isEncodedAudioContainer(buf) {
  if (!buf || buf.length < 4) return false;
  // RIFF/WAV
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return true;
  // OggS
  if (buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) return true;
  // MP3 ID3 tag
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true;
  // MP3 frame sync (0xFF 0xE0..0xFF)
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true;
  return false;
}

function runFfmpegPipe(args, inputBuffer, {
  ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  spawnImpl = spawn,
} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(ffmpegBin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let settled = false;

    const finish = (err, out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(out);
    };

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(new Error(`ffmpeg timed out after ${timeoutMs}ms`));
    }, Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
    timer.unref?.();

    child.on('error', (err) => finish(err));
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOutputBytes) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(new Error(`ffmpeg output exceeded ${maxOutputBytes} bytes`));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderrChunks.length < 16) stderrChunks.push(chunk);
    });
    child.on('close', (code) => {
      if (code !== 0) {
        const msg = Buffer.concat(stderrChunks).toString('utf8').trim().slice(0, 300);
        finish(new Error(`ffmpeg exited with code ${code}${msg ? `: ${msg}` : ''}`));
        return;
      }
      finish(null, Buffer.concat(stdoutChunks));
    });

    child.stdin.on('error', () => { /* EPIPE if ffmpeg exits early; handled in close */ });
    child.stdin.end(Buffer.isBuffer(inputBuffer) ? inputBuffer : Buffer.from(inputBuffer || []));
  });
}

/**
 * Decode an array of raw Opus frames from StackChan/xiaozhi-esp32 into 16kHz mono PCM16.
 */
export async function transcodeOpusPacketsToPcm16(packets, {
  sampleRate = 16000,
  channels = 1,
  frameDurationMs = 60,
  ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  spawnImpl = spawn,
} = {}) {
  const list = Array.isArray(packets) ? packets.filter((p) => p && p.length > 0) : [];
  if (list.length === 0) return Buffer.alloc(0);
  const safeRate = Math.max(8000, Math.min(48000, Math.floor(Number(sampleRate) || 16000)));
  const safeChannels = Math.max(1, Math.min(2, Math.floor(Number(channels) || 1)));
  const ogg = packOpusPacketsToOgg(list, { sampleRate: safeRate, channels: safeChannels, frameDurationMs });
  return runFfmpegPipe(
    ['-hide_banner', '-loglevel', 'error', '-f', 'ogg', '-i', 'pipe:0', '-f', 's16le', '-acodec', 'pcm_s16le', '-ar', String(safeRate), '-ac', String(safeChannels), 'pipe:1'],
    ogg,
    { ffmpegBin, timeoutMs, spawnImpl },
  );
}

/**
 * Encode TTS audio (MP3/WAV/OGG) into raw 60ms Opus packets for StackChan/xiaozhi-esp32 playback.
 */
export async function transcodeAudioToOpusPackets(audioBuffer, {
  sampleRate = 16000,
  channels = 1,
  frameDurationMs = 60,
  bitrate = '24k',
  volume = null,
  ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  spawnImpl = spawn,
} = {}) {
  const buf = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer || []);
  if (buf.length === 0) return [];
  const safeRate = Math.max(8000, Math.min(48000, Math.floor(Number(sampleRate) || 16000)));
  const safeChannels = Math.max(1, Math.min(2, Math.floor(Number(channels) || 1)));
  const safeFrameMs = [2.5, 5, 10, 20, 40, 60].includes(Number(frameDurationMs)) ? Number(frameDurationMs) : 60;
  const volNum = volume !== null && volume !== undefined && volume !== '' ? Number(volume) : NaN;
  const volFilter = Number.isFinite(volNum) && Math.round(volNum) < 100
    ? ['-af', `volume=${(Math.max(0, Math.min(100, volNum)) / 100).toFixed(2)}`]
    : [];
  const ogg = await runFfmpegPipe(
    ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', ...volFilter, '-c:a', 'libopus', '-ar', String(safeRate), '-ac', String(safeChannels), '-frame_duration', String(safeFrameMs), '-b:a', String(bitrate || '24k'), '-application', 'voip', '-f', 'ogg', 'pipe:1'],
    buf,
    { ffmpegBin, timeoutMs, spawnImpl },
  );
  return extractOpusPacketsFromOgg(ogg);
}

export function isWavBuffer(buf) {
  if (!buf || buf.length < 12) return false;
  return (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x41 && buf[10] === 0x56 && buf[11] === 0x45
  );
}

function abortableSleep(ms, signal, sleepImpl = defaultSleep) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs <= 0 || signal?.aborted) return Promise.resolve();
  if (sleepImpl !== defaultSleep || !signal || typeof signal.addEventListener !== 'function') {
    return sleepImpl(waitMs, signal);
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, waitMs);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Decode uplink device audio chunks to PCM16 when the device negotiated Opus.
 * Falls back cleanly to raw concatenation when non-Opus or when ffmpeg is unavailable.
 */
export async function prepareUplinkPcm16(chunks, device = {}, { codec = null, logger = console } = {}) {
  const list = Array.isArray(chunks) ? chunks.filter((c) => c && c.length > 0) : [];
  if (list.length === 0) return Buffer.alloc(0);
  if (device?.audioFormat !== 'opus') return Buffer.concat(list);
  const decode = codec?.decodeOpusToPcm16 || transcodeOpusPacketsToPcm16;
  try {
    const pcm = await decode(list, {
      sampleRate: device.audioSampleRate || 16000,
      channels: device.audioChannels || 1,
      frameDurationMs: device.audioFrameDurationMs || 60,
    });
    if (pcm && pcm.length > 0) return pcm;
  } catch (err) {
    logger?.warn?.(`[stackchan-gateway] Opus uplink decode failed, falling back to raw audio: ${err?.message || err}`);
  }
  return Buffer.concat(list);
}

/**
 * Decode uplink device audio chunks (Opus -> 16kHz mono PCM16) and wrap as RIFF/WAVE for STT.
 */
export async function prepareUplinkWav(chunks, device = {}, { codec = null, logger = console } = {}) {
  const sampleRate = Math.max(8000, Math.min(48000, Math.floor(Number(device?.audioSampleRate) || 16000)));
  const channels = Math.max(1, Math.min(2, Math.floor(Number(device?.audioChannels) || 1)));
  const contentType = `audio/wav; codecs=audio/pcm; samplerate=${sampleRate}`;
  const raw = await prepareUplinkPcm16(chunks, device, { codec, logger });
  if (raw.length === 0) {
    return { wav: Buffer.alloc(0), pcmBytes: 0, sampleRate, channels, contentType };
  }
  if (isWavBuffer(raw)) {
    return { wav: raw, pcmBytes: Math.max(0, raw.length - 44), sampleRate, channels, contentType };
  }
  const wav = wrapPcm16AsWav(raw, { sampleRate, channels, bitsPerSample: 16 });
  return { wav, pcmBytes: raw.length, sampleRate, channels, contentType };
}

export async function prepareDownlinkPackets(device, audioBuffer, {
  codec = null,
  volume = null,
  logger = console,
} = {}) {
  const buf = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer || []);
  if (buf.length === 0 || device?.audioFormat !== 'opus' || !isEncodedAudioContainer(buf)) return null;
  const encode = codec?.encodeAudioToOpus || transcodeAudioToOpusPackets;
  const frameDurationMs = Math.max(10, Math.min(120, Math.floor(Number(device.audioFrameDurationMs) || 60)));
  try {
    const packets = await encode(buf, {
      sampleRate: device.audioSampleRate || 16000,
      channels: device.audioChannels || 1,
      frameDurationMs,
      ...(device?.mcpSupported !== true && volume !== null && volume !== undefined ? { volume } : {}),
    });
    return Array.isArray(packets) && packets.length > 0 ? packets : null;
  } catch (err) {
    logger?.warn?.(`[stackchan-gateway] Opus downlink encode failed, falling back to raw audio: ${err?.message || err}`);
    return null;
  }
}

/**
 * Encode and stream downlink TTS audio (MP3/WAV/OGG) as paced 60ms Opus packets when the device expects Opus.
 * Uses raw binary frames for xiaozhi-esp32 clients or StackChan binary envelopes when `device.usesStackChanFrames` is true.
 */
export async function sendDownlinkAudio(device, audioBuffer, {
  encodeFrame,
  opusMsgType,
  codec = null,
  volume = null,
  preparedPackets = null,
  signal = null,
  logger = console,
  pacing = true,
  prebufferFrames = DEFAULT_PREBUFFER_FRAMES,
  sleepImpl = defaultSleep,
  nowImpl = Date.now,
} = {}) {
  const buf = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer || []);
  const hasPrepared = Array.isArray(preparedPackets) && preparedPackets.length > 0;
  if ((!hasPrepared && buf.length === 0) || signal?.aborted || device?.conn?.readyState !== 'open') return 0;

  const useStackChanEnvelope = device?.usesStackChanFrames === true
    || (device?.usesStackChanFrames !== false && device?.protocolVersion !== 1);

  const sendPacket = (pkt) => {
    if (useStackChanEnvelope && typeof encodeFrame === 'function') {
      device.conn.sendBinary(encodeFrame(opusMsgType, pkt));
    } else {
      device.conn.sendBinary(pkt);
    }
  };

  if (hasPrepared || (device?.audioFormat === 'opus' && isEncodedAudioContainer(buf))) {
    const frameDurationMs = Math.max(10, Math.min(120, Math.floor(Number(device.audioFrameDurationMs) || 60)));
    const burstCount = Math.max(1, Math.floor(Number(prebufferFrames) || DEFAULT_PREBUFFER_FRAMES));
    const packets = hasPrepared ? preparedPackets : await prepareDownlinkPackets(device, buf, { codec, volume, logger });
    if (Array.isArray(packets) && packets.length > 0) {
      let sent = 0;
      const startTime = nowImpl();
      for (let i = 0; i < packets.length; i += 1) {
        if (signal?.aborted || device.conn.readyState !== 'open') break;
        if (pacing && i >= burstCount) {
          const targetTime = startTime + (i - burstCount + 1) * frameDurationMs;
          const delayMs = targetTime - nowImpl();
          if (delayMs > 0) {
            await abortableSleep(delayMs, signal, sleepImpl);
          }
          if (signal?.aborted || device.conn.readyState !== 'open') break;
        }
        sendPacket(packets[i]);
        sent += 1;
      }
      if (pacing && sent > 0 && !signal?.aborted && device.conn.readyState === 'open') {
        const drainMs = Math.min(sent, burstCount) * frameDurationMs;
        await abortableSleep(drainMs, signal, sleepImpl);
      }
      return sent;
    }
  }

  if (signal?.aborted || device.conn.readyState !== 'open') return 0;
  sendPacket(buf);
  return 1;
}

export function buildOtaFirmwarePayload({ version = '0.1.0', firmwareVersion = '', firmwareUrl = '', firmwareForce = false } = {}) {
  const cleanVer = String(firmwareVersion || version || '0.1.0').trim().slice(0, 40) || '0.1.0';
  let cleanUrl = '';
  if (typeof firmwareUrl === 'string' && firmwareUrl.trim()) {
    try {
      const parsed = new URL(firmwareUrl.trim());
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        parsed.username = '';
        parsed.password = '';
        cleanUrl = parsed.toString();
      }
    } catch { /* ignore invalid URL */ }
  }
  return {
    version: cleanVer,
    url: cleanUrl,
    ...(cleanUrl && firmwareForce ? { force: 1 } : {}),
  };
}
