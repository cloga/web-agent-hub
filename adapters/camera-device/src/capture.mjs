import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SHELL_META_RE = /[;&|`$><\\!\n\r]/;
const RTSP_UNSAFE_RE = /[;|`$><\\!'"()\s\x00-\x1f\x7f]/;
const RESOLUTION_RE = /^\d{2,5}x\d{2,5}$/;
const LINUX_VIDEO_RE = /^\/dev\/video\d{1,3}$/;
const MAC_INDEX_RE = /^\d{1,3}(?::(?:\d{1,3}|none))?$/;
const WIN_DEVICE_RE = /^[a-zA-Z0-9 _().:#+/,-]{1,128}$/;
const ALLOWED_RTSP_TRANSPORTS = new Set(['tcp', 'udp']);
const INPUT_FORMAT_RE = /^[a-z0-9_]{1,32}$/i;
export const MAX_CAPTURE_BUFFER = 8 * 1024 * 1024;

export function validateStreamResolution(value) {
  if (typeof value !== 'string' || !RESOLUTION_RE.test(value)
    || value.split('x').some(size => Number(size) < 10 || Number(size) > 4096)) {
    throw new Error('Invalid stream resolution: expected width x height with each dimension 10-4096.');
  }
  return value;
}

export function validateWarmupFrames(value, label = 'warmupFrames') {
  if (!Number.isInteger(value) || value < 0 || value > 60) {
    throw new Error(`Invalid ${label}: expected an integer between 0 and 60.`);
  }
  return value;
}

function validateCommonString(raw, label) {
  const value = String(raw ?? '').trim();
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid ${label}: control characters are not allowed.`);
  }
  if (SHELL_META_RE.test(value)) {
    throw new Error(`Invalid ${label}: unsafe shell metacharacters are not allowed.`);
  }
  return value;
}

function validateResolution(raw) {
  const value = validateCommonString(raw || '1280x720', 'resolution');
  if (!RESOLUTION_RE.test(value)) {
    throw new Error(`Invalid resolution "${value}": expected <width>x<height> (e.g. 1280x720).`);
  }
  return value;
}

function validateRtspTransport(raw) {
  const value = validateCommonString(raw || 'tcp', 'rtspTransport').toLowerCase();
  if (!ALLOWED_RTSP_TRANSPORTS.has(value)) {
    throw new Error(`Invalid rtspTransport "${value}": expected "tcp" or "udp".`);
  }
  return value;
}

function validateInputFormat(raw) {
  const value = validateCommonString(raw || '', 'inputFormat').toLowerCase();
  if (!value) return '';
  if (!INPUT_FORMAT_RE.test(value)) {
    throw new Error(`Invalid inputFormat "${value}": expected alphanumeric V4L2 pixel format (e.g. mjpeg).`);
  }
  return value;
}

export function redactRtspUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'rtsp:' && parsed.protocol !== 'rtsps:') return '[redacted-url]';
    const port = parsed.port ? `:${parsed.port}` : '';
    const query = parsed.search ? '?[redacted]' : '';
    return `${parsed.protocol}//${parsed.hostname}${port}${parsed.pathname}${query}`;
  } catch {
    return '[redacted-rtsp-url]';
  }
}

export function redactRtspText(text) {
  return String(text ?? '').replace(/\brtsps?:\/\/[^\s<>]+/gi, (match) => redactRtspUrl(match));
}

function parseRtspSource(rawSource) {
  const value = String(rawSource ?? '').trim();
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error('Invalid source: control characters are not allowed.');
  }
  if (value.startsWith('-')) {
    throw new Error('Invalid source: must not start with "-".');
  }
  if (RTSP_UNSAFE_RE.test(value)) {
    throw new Error('Invalid source: unsafe characters are not allowed in RTSP URL.');
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Invalid RTSP URL.');
  }
  if (parsed.protocol !== 'rtsp:' && parsed.protocol !== 'rtsps:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}": only rtsp:// and rtsps:// are allowed.`);
  }
  if (!parsed.hostname) {
    throw new Error('Invalid RTSP URL: hostname is required.');
  }
  if (parsed.hash || value.includes('#')) {
    throw new Error('Invalid RTSP URL: fragments are not allowed.');
  }
  return value;
}

export function buildFfmpegCaptureArgs({
  source = '',
  platform = process.platform,
  resolution = '1280x720',
  rtspTransport = 'tcp',
  warmupFrames,
  inputFormat = '',
  streamFps,
} = {}) {
  const rawSource = String(source ?? '').trim();
  if (CONTROL_CHAR_RE.test(rawSource)) {
    throw new Error('Invalid source: control characters are not allowed.');
  }
  if (rawSource.startsWith('-')) {
    throw new Error('Invalid source: must not start with "-".');
  }
  const isNetworkSource = rawSource.includes('://');
  const cleanSource = isNetworkSource ? parseRtspSource(rawSource) : validateCommonString(rawSource, 'source');
  const cleanResolution = validateResolution(resolution);
  const cleanTransport = validateRtspTransport(rtspTransport);
  const cleanInputFormat = validateInputFormat(inputFormat);

  const skipFrames = warmupFrames === undefined
    ? (platform === 'linux' && !isNetworkSource ? 8 : 0)
    : validateWarmupFrames(warmupFrames);
  const filters = skipFrames > 0 ? [`select=gte(n\\,${skipFrames})`] : [];
  if (streamFps !== undefined) {
    if (!Number.isInteger(streamFps) || streamFps < 1 || streamFps > 15) throw new Error('Invalid stream fps.');
    filters.push(`fps=${streamFps}`, `scale=${validateStreamResolution(cleanResolution).replace('x', ':')}`);
  }
  const outputArgs = [
    ...(filters.length ? ['-vf', filters.join(',')] : []),
    ...(streamFps === undefined ? ['-frames:v', '1'] : []),
    '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '2', 'pipe:1',
  ];

  if (isNetworkSource) {
    return [
      '-hide_banner', '-loglevel', 'error',
      '-rtsp_transport', cleanTransport,
      '-i', cleanSource,
      ...outputArgs,
    ];
  }

  if (platform === 'linux') {
    const devicePath = cleanSource || '/dev/video0';
    if (!LINUX_VIDEO_RE.test(devicePath)) {
      throw new Error(`Invalid Linux V4L2 device "${devicePath}": expected /dev/video<N>.`);
    }
    return [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'v4l2',
      ...(cleanInputFormat ? ['-input_format', cleanInputFormat] : []),
      '-video_size', cleanResolution,
      '-i', devicePath,
      ...outputArgs,
    ];
  }

  if (platform === 'win32') {
    const withoutPrefix = cleanSource.replace(/^video=/i, '').trim();
    if (!withoutPrefix || withoutPrefix.startsWith('-') || !WIN_DEVICE_RE.test(withoutPrefix)) {
      throw new Error(`Invalid Windows DirectShow camera name "${cleanSource}".`);
    }
    return [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'dshow',
      '-video_size', cleanResolution,
      '-i', `video=${withoutPrefix}`,
      ...outputArgs,
    ];
  }

  if (platform === 'darwin') {
    const cleanIndex = cleanSource || '0';
    if (!MAC_INDEX_RE.test(cleanIndex)) {
      throw new Error(`Invalid macOS AVFoundation device index "${cleanIndex}".`);
    }
    return [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'avfoundation',
      '-framerate', '30',
      '-video_size', cleanResolution,
      '-i', cleanIndex,
      ...outputArgs,
    ];
  }

  throw new Error(`Unsupported platform "${platform}" for local camera capture.`);
}

function runExecFile(execFileImpl, bin, args, options) {
  const rtspArgs = Array.isArray(args)
    ? args.filter((arg) => typeof arg === 'string' && /^rtsps?:\/\//i.test(arg))
    : [];
  const scrub = (raw) => {
    let text = String(raw ?? '');
    for (const arg of rtspArgs) {
      if (text.includes(arg)) text = text.replaceAll(arg, redactRtspUrl(arg));
    }
    return redactRtspText(text);
  };
  const formatErr = (err, stderr) => {
    const detail = stderr ? scrub(Buffer.from(stderr).toString('utf8').trim()) : '';
    const msg = scrub(err?.message || err);
    return new Error(detail ? `ffmpeg failed: ${detail}` : `ffmpeg failed: ${msg}`);
  };
  if (typeof execFileImpl === 'function') {
    if (execFileImpl.length >= 4) {
      return new Promise((resolve, reject) => {
        execFileImpl(bin, args, options, (err, stdout, stderr) => {
          if (err) {
            reject(formatErr(err, stderr));
            return;
          }
          resolve(stdout);
        });
      });
    }
    return Promise.resolve()
      .then(() => execFileImpl(bin, args, options))
      .then(
        (res) => (Buffer.isBuffer(res) || res instanceof Uint8Array ? res : res?.stdout),
        (err) => { throw formatErr(err, err?.stderr); },
      );
  }

  return new Promise((resolve, reject) => {
    execFile(bin, args, options, (err, stdout, stderr) => {
      if (err) {
        reject(formatErr(err, stderr));
        return;
      }
      resolve(stdout);
    });
  });
}

export async function captureSingleFrame({
  source = '',
  platform = process.platform,
  resolution = '1280x720',
  rtspTransport = 'tcp',
  warmupFrames,
  inputFormat,
  ffmpegBin = 'ffmpeg',
  timeoutMs = 10_000,
  execFileImpl = null,
  signal,
} = {}) {
  const isNetworkSource = String(source ?? '').trim().includes('://');
  const tryMjpegFallback = inputFormat === undefined && platform === 'linux' && !isNetworkSource;
  const primaryFormat = tryMjpegFallback ? 'mjpeg' : (inputFormat || '');
  const args = buildFfmpegCaptureArgs({
    source, platform, resolution, rtspTransport, warmupFrames, inputFormat: primaryFormat,
  });
  const options = {
    ...(signal ? { signal, killSignal: 'SIGKILL' } : {}),
    encoding: 'buffer',
    maxBuffer: MAX_CAPTURE_BUFFER,
    timeout: Math.max(1000, Number(timeoutMs) || 10_000),
  };

  let rawOutput;
  try {
    rawOutput = await runExecFile(execFileImpl, ffmpegBin, args, options);
  } catch (err) {
    if (!tryMjpegFallback || signal?.aborted) throw err;
    const fallbackArgs = buildFfmpegCaptureArgs({
      source, platform, resolution, rtspTransport, warmupFrames, inputFormat: '',
    });
    rawOutput = await runExecFile(execFileImpl, ffmpegBin, fallbackArgs, options);
  }
  const buffer = Buffer.isBuffer(rawOutput)
    ? rawOutput
    : (rawOutput instanceof Uint8Array ? Buffer.from(rawOutput) : Buffer.alloc(0));

  if (buffer.length < 2 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    throw new Error('Captured output is empty or not a valid JPEG image.');
  }

  return {
    buffer,
    mime: 'image/jpeg',
    size: buffer.length,
    capturedAt: new Date().toISOString(),
  };
}

export async function captureFrames({ maxFrames = 1, ...options } = {}, {
  captureFrame = captureSingleFrame, delay = sleep,
} = {}) {
  const count = Math.max(1, Math.min(3, Math.floor(Number(maxFrames) || 1)));
  const frames = [];
  for (let index = 0; index < count; index += 1) {
    if (index > 0) await delay(500);
    options.signal?.throwIfAborted();
    frames.push(await captureFrame(options));
  }
  return frames;
}
