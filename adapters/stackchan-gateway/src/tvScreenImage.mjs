import { promisify } from 'node:util';
import { inflate } from 'node:zlib';

const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_PNG_PIXELS = 3840 * 2160;
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');
const inflateAsync = promisify(inflate);
const PICTURE_PATH_RE = /^\/api\/(media_player_proxy\/media_player|camera_proxy\/camera)\.([a-z0-9_]{1,187})(?:\?[\w&=%+.-]{1,512})?$/;

function imageFormat(buffer) {
  if (buffer.subarray(0, 8).equals(PNG_MAGIC)) return ['image/png', 'png'];
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return ['image/jpeg', 'jpg'];
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return ['image/webp', 'webp'];
  }
  return [];
}

export async function fetchTvPicture({ baseUrl, token, fetchImpl, timeoutMs }, entityId, picture) {
  const match = typeof picture === 'string' && PICTURE_PATH_RE.exec(picture);
  if (!match || match[0] !== picture
    || (match[1].startsWith('media_player_proxy/') && `media_player.${match[2]}` !== entityId)) {
    return { ok: false, code: 'UNSAFE_SCREEN_PICTURE', error: '电视图片不是允许的 Home Assistant 代理路径。' };
  }
  const query = new URLSearchParams(picture.split('?')[1]);
  if ([...query.keys()].some((key) => key !== 'token' && key !== 'cache')) {
    return { ok: false, code: 'UNSAFE_SCREEN_PICTURE', error: '电视图片包含不支持的 Home Assistant 代理参数。' };
  }
  if (!baseUrl || !token || typeof fetchImpl !== 'function') {
    return { ok: false, code: 'SCREEN_FETCH_FAILED', error: 'Home Assistant 图片访问未配置。' };
  }
  const signal = AbortSignal.timeout(Math.min(8_000, Math.max(1, Math.floor(Number(timeoutMs) || 8_000))));
  const tooLarge = { ok: false, code: 'SCREEN_TOO_LARGE', error: '电视图片超过 2 MiB 上限。' };
  let reader;
  let complete = false;
  try {
    const response = await fetchImpl(`${baseUrl}${picture}`, {
      headers: { Accept: 'image/png, image/jpeg, image/webp', Authorization: `Bearer ${token}` },
      redirect: 'error', signal,
    });
    reader = response.body?.getReader();
    if (response.ok && Number(response.headers.get('content-length')) > MAX_FRAME_BYTES) return tooLarge;
    if (!response.ok || !reader) {
      return { ok: false, code: 'SCREEN_FETCH_FAILED', error: `Home Assistant 未返回电视图片（HTTP ${response.status}）。` };
    }
    const bytes = Buffer.allocUnsafe(MAX_FRAME_BYTES);
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) { complete = true; break; }
      if (size + value.byteLength > MAX_FRAME_BYTES) return tooLarge;
      bytes.set(value, size);
      size += value.byteLength;
    }
    const buffer = bytes.subarray(0, size);
    const [mime, ext] = imageFormat(buffer);
    return mime ? { ok: true, buffer, mime, ext }
      : { ok: false, code: 'INVALID_SCREEN_IMAGE', error: '电视图片不是 PNG、JPEG 或 WebP。' };
  } catch {
    // Fetch errors may include the proxy access token in the URL.
    return { ok: false, code: 'SCREEN_FETCH_FAILED', error: signal.aborted
      ? '获取 Home Assistant 电视图片超时。' : '无法获取 Home Assistant 电视图片。' };
  } finally {
    if (reader && !complete) void reader.cancel().catch(() => {});
    reader?.releaseLock();
  }
}

function paeth(left, above, upperLeft) {
  const p = left + above - upperLeft;
  const a = Math.abs(p - left), b = Math.abs(p - above), c = Math.abs(p - upperLeft);
  return a <= b && a <= c ? left : b <= c ? above : upperLeft;
}

export async function isSuspectedBlankFrame({ buffer, mime }) {
  if (buffer.length < 1500) return true;
  // HA's Android TV integration supplies non-interlaced PNG screen captures.
  // Test only bounded 8-bit grayscale/RGB layouts and ignore alpha when measuring black.
  if (mime !== 'image/png' || buffer.toString('ascii', 12, 16) !== 'IHDR') return false;
  const width = buffer.readUInt32BE(16), height = buffer.readUInt32BE(20);
  const colorType = buffer[25];
  const channels = [1, 0, 3, 0, 2, 0, 4][colorType];
  if (!width || !height || width * height > MAX_PNG_PIXELS || buffer[24] !== 8
    || !channels || buffer[26] || buffer[27] || buffer[28]) return false;
  const compressed = [];
  for (let offset = 8; offset + 12 <= buffer.length;) {
    const length = buffer.readUInt32BE(offset);
    const next = offset + length + 12;
    if (next > buffer.length) return false;
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (type === 'IEND') break;
    if (type === 'IDAT') compressed.push(buffer.subarray(offset + 8, next - 4));
    offset = next;
  }
  const rowBytes = width * channels;
  const size = (rowBytes + 1) * height;
  let pixels;
  try { pixels = await inflateAsync(Buffer.concat(compressed), { maxOutputLength: size }); }
  catch { return false; }
  if (pixels.length !== size) return false;
  let previous = Buffer.alloc(rowBytes), current = Buffer.alloc(rowBytes);
  for (let offset = 0; offset < size;) {
    const filter = pixels[offset++];
    if (filter > 4) return false;
    for (let i = 0; i < rowBytes; i++) {
      const left = i >= channels ? current[i - channels] : 0;
      const above = previous[i];
      const upperLeft = i >= channels ? previous[i - channels] : 0;
      const predictor = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? above
        : filter === 3 ? (left + above) >> 1 : paeth(left, above, upperLeft);
      current[i] = pixels[offset++] + predictor;
      const alpha = (colorType === 4 || colorType === 6) && i % channels === channels - 1;
      if (!alpha && current[i] > 8) return false;
    }
    [previous, current] = [current, previous];
  }
  return true;
}
