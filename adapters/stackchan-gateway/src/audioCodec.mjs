import { spawn } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const OGG_CAPTURE_PATTERN = Buffer.from('OggS', 'ascii');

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
  ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  spawnImpl = spawn,
} = {}) {
  const buf = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer || []);
  if (buf.length === 0) return [];
  const safeRate = Math.max(8000, Math.min(48000, Math.floor(Number(sampleRate) || 16000)));
  const safeChannels = Math.max(1, Math.min(2, Math.floor(Number(channels) || 1)));
  const safeFrameMs = [2.5, 5, 10, 20, 40, 60].includes(Number(frameDurationMs)) ? Number(frameDurationMs) : 60;
  const ogg = await runFfmpegPipe(
    ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-c:a', 'libopus', '-ar', String(safeRate), '-ac', String(safeChannels), '-frame_duration', String(safeFrameMs), '-b:a', String(bitrate || '24k'), '-application', 'voip', '-f', 'ogg', 'pipe:1'],
    buf,
    { ffmpegBin, timeoutMs, spawnImpl },
  );
  return extractOpusPacketsFromOgg(ogg);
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

function sleepAbortable(ms, signal) {
  if (!(ms > 0) || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function computePcm16Rms(pcmBuffer) {
  const buf = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer || []);
  const samples = Math.floor(buf.length / 2);
  if (samples === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples * 2; i += 2) {
    const s = buf.readInt16LE(i);
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples);
}

/**
 * Server-side VAD tracker for `xiaozhi-esp32` `mode: "auto"` continuous listening.
 * Periodically decodes the trailing Opus frames to PCM16 and triggers `onSpeechEnd`
 * once trailing silence exceeds `vadSilenceMs` after speech was detected (or after `maxSpeechMs`).
 */
export function createAutoVadTracker({
  device,
  codec = null,
  onSpeechEnd,
  vadSpeechRms = 300,
  vadSilenceMs = 1200,
  maxSpeechMs = 15_000,
  checkEveryFrames = 8,
  logger = console,
} = {}) {
  let speechDetected = false;
  let silenceMs = 0;
  let speechStartAt = 0;
  let framesSinceCheck = 0;
  let checking = false;
  let epoch = 0;

  function reset() {
    epoch += 1;
    speechDetected = false;
    silenceMs = 0;
    speechStartAt = 0;
    framesSinceCheck = 0;
    checking = false;
  }

  function observeFrame() {
    if (!device?.listening || device.mode !== 'auto') return;
    framesSinceCheck += 1;
    if (checking || framesSinceCheck < checkEveryFrames || device.audioChunks.length < 4) return;
    const framesChecked = framesSinceCheck;
    framesSinceCheck = 0;
    checking = true;
    const myEpoch = epoch;
    const tail = device.audioChunks.slice(-Math.min(10, device.audioChunks.length));
    const windowMs = framesChecked * (device.audioFrameDurationMs || 60);

    void (async () => {
      try {
        const rms = typeof codec?.measureOpusRms === 'function'
          ? await codec.measureOpusRms(tail, device)
          : computePcm16Rms(await prepareUplinkPcm16(tail, device, { codec, logger }));
        if (myEpoch !== epoch || !device.listening) return;
        if (rms >= vadSpeechRms) {
          if (!speechDetected) {
            speechDetected = true;
            speechStartAt = Date.now();
          }
          silenceMs = 0;
        } else if (speechDetected) {
          silenceMs += windowMs;
          if (silenceMs >= vadSilenceMs) {
            reset();
            onSpeechEnd?.({ reason: 'vad_silence' });
            return;
          }
        }
        if (speechDetected && speechStartAt > 0 && Date.now() - speechStartAt >= maxSpeechMs) {
          reset();
          onSpeechEnd?.({ reason: 'vad_max_duration' });
        }
      } catch (err) {
        logger?.warn?.(`[stackchan-gateway] auto VAD check failed: ${err?.message || err}`);
      } finally {
        if (myEpoch === epoch) checking = false;
      }
    })();
  }

  return { observeFrame, reset };
}

/**
 * Encode and stream downlink TTS audio (MP3/WAV/OGG) as 60ms Opus packets when the device expects Opus.
 * Uses raw binary frames for xiaozhi-esp32 clients or StackChan binary envelopes when `device.usesStackChanFrames` is true.
 * Pre-buffers the first 3 frames and paces subsequent frames to avoid overflowing ESP32's Opus jitter buffer.
 */
export async function sendDownlinkAudio(device, audioBuffer, {
  encodeFrame,
  opusMsgType,
  codec = null,
  paceMs = null,
  prebufferFrames = 3,
  signal = null,
  logger = console,
} = {}) {
  const buf = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer || []);
  if (buf.length === 0 || signal?.aborted || device?.conn?.readyState !== 'open') return 0;

  const sendPacket = (pkt) => {
    if (device.usesStackChanFrames !== false && typeof encodeFrame === 'function') {
      device.conn.sendBinary(encodeFrame(opusMsgType, pkt));
    } else {
      device.conn.sendBinary(pkt);
    }
  };

  if (device?.audioFormat === 'opus' && isEncodedAudioContainer(buf)) {
    const encode = codec?.encodeAudioToOpus || transcodeAudioToOpusPackets;
    try {
      const frameDurationMs = device.audioFrameDurationMs || 60;
      const effectivePaceMs = paceMs !== null && paceMs !== undefined
        ? Math.max(0, Number(paceMs) || 0)
        : Math.max(10, Math.round(frameDurationMs * 0.9));
      const packets = await encode(buf, {
        sampleRate: device.audioSampleRate || 16000,
        channels: device.audioChannels || 1,
        frameDurationMs,
      });
      if (Array.isArray(packets) && packets.length > 0) {
        let sent = 0;
        for (let i = 0; i < packets.length; i += 1) {
          if (signal?.aborted || device.conn.readyState !== 'open') break;
          sendPacket(packets[i]);
          sent += 1;
          if (effectivePaceMs > 0 && i + 1 >= prebufferFrames && i + 1 < packets.length) {
            await sleepAbortable(effectivePaceMs, signal);
          }
        }
        return sent;
      }
    } catch (err) {
      logger?.warn?.(`[stackchan-gateway] Opus downlink encode failed, falling back to raw audio: ${err?.message || err}`);
    }
  }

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
