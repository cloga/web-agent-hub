import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { parseMcpJsonResult } from './deviceMcpClient.mjs';
import { STACKCHAN_SCREEN, STACKCHAN_CAPTURE_PREVIEW_SEC, validScreenDuration } from './screenDuration.mjs';
import { isDirectPrivateLanRequest, isPrivateOrLoopbackAddress, resolveClientRemoteAddress, resolveDeviceVisionUrl } from './httpSecurity.mjs';

const TOOL = 'self.screen.show_image';
const MAX_BYTES = 8 * 1024 * 1024;
const PIXELS = 320 * 240;
export const screenAttachmentPath = /^\/api\/attachments\/([\w-][\w.-]{0,119})\/([\w-][\w.-]{0,119})$/;
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');
const blocked = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3], ['168.63.129.16', 32],
]) blocked.addSubnet(address, bits);
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3ffe::', 16], ['3fff::', 20]]) {
  blocked.addSubnet(address, bits, 'ipv6');
}

export function publicAddress(address) {
  if (isIP(address) === 4) return !blocked.check(address);
  // Only global unicast; excludes IPv4-mapped, link-local, NAT64, ULA and multicast.
  return isIP(address) === 6 && !address.includes('%') && globalIPv6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

export function publicUrl(raw, kind) {
  if (typeof raw !== 'string' || raw.length > 2048 || !/^https?:\/\/[^/?#]+/i.test(raw)
    || /[\s\x00-\x1f\x7f-\x9f\\#]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(raw)
    || /^https?:\/\/[^/?#]*@/i.test(raw) || !URL.canParse(raw)) fail(`${kind}_INVALID_URL`);
  const url = new URL(raw);
  if (url.username || url.password || !url.hostname || /(?:^|\.)(?:localhost|local|internal)\.?$/i.test(url.hostname)) fail(`${kind}_INVALID_URL`);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !publicAddress(host)) fail(`${kind}_BLOCKED_ADDRESS`);
  return url;
}

function requestPublic(url, address, signal, accept) {
  // A new socket per hop, pinned to the vetted IP. Keep the URL host for TLS/SNI.
  const family = isIP(address);
  return new Promise((resolve, reject) => {
    (url.protocol === 'https:' ? https : http).get(url, {
      agent: false, signal, family, lookup: (_host, _opts, cb) => cb(null, address, family),
      headers: { Accept: accept },
    }, resolve).once('error', reject);
  });
}

async function readBytes(res, signal, kind = 'IMAGE') {
  const declared = res.headers.get?.('content-length') ?? res.headers['content-length'];
  const body = res.body ?? res;
  const limit = kind === 'WEBPAGE' ? 1024 * 1024 : MAX_BYTES;
  try {
    if ((res.statusCode ?? res.status) !== 200) fail(`${kind}_FETCH_FAILED`);
    if (kind === 'WEBPAGE') {
      const type = res.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
      if (!['text/html', 'text/plain'].includes(type)) fail('WEBPAGE_INVALID_TYPE');
    }
    if (Number(declared) > limit) fail(`${kind}_TOO_LARGE`);
    const chunks = [];
    let size = 0;
    for await (const chunk of body) {
      signal.throwIfAborted();
      size += chunk.length;
      if (size > limit) fail(`${kind}_TOO_LARGE`);
      chunks.push(chunk);
    }
    if (declared != null && Number(declared) !== size) fail(`${kind}_INVALID_DATA`);
    return Buffer.concat(chunks, size);
  } finally {
    res.destroy?.();
    if (res.body && !res.body.locked) await res.body.cancel?.();
  }
}

export function codec(data) {
  if (data.subarray(0, 3).toString('hex') === 'ffd8ff') return 'mjpeg';
  if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png';
  if (/^GIF8[79]a$/.test(data.toString('latin1', 0, 6))) return 'gif';
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  fail('IMAGE_INVALID_DATA');
}

export async function downloadPublic(raw, kind, signal, { resolve = lookup, request = requestPublic, checkUrl } = {}) {
  const accept = kind === 'WEBPAGE' ? 'text/html,text/plain' : 'image/jpeg,image/png,image/webp,image/gif';
  let url = publicUrl(raw, kind);
  for (let hop = 0; hop <= 3; hop++) {
    signal.throwIfAborted();
    checkUrl?.(url.href);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = isIP(host) ? [{ address: host }] : await resolve(host, { all: true });
    signal.throwIfAborted();
    if (!addresses.length || !addresses.every(({ address }) => publicAddress(address))) fail(`${kind}_BLOCKED_ADDRESS`);
    const res = await request(url, addresses[0].address, signal, accept);
    if (![301, 302, 303, 307, 308].includes(res.statusCode)) return { url, data: await readBytes(res, signal, kind) };
    res.destroy();
    const next = res.headers.location;
    if (!next || /[\x00-\x1f\x7f\\]/.test(next) || !URL.canParse(next, url)) fail(`${kind}_INVALID_URL`);
    url = publicUrl(new URL(next, url).href, kind);
  }
  fail(`${kind}_TOO_MANY_REDIRECTS`);
}

async function download(raw, sessionId, signal, deps) {
  if (screenAttachmentPath.test(raw)) {
    const { fetchAttachment } = deps;
    if (typeof sessionId !== 'string' || !/^[\w-][\w.-]{0,63}$/.test(sessionId) || !fetchAttachment) fail('IMAGE_ATTACHMENT_DENIED');
    const res = await fetchAttachment(raw, sessionId, signal);
    if (!res?.ok || res.headers.get('x-hub-screen-session') !== sessionId) {
      await res?.body?.cancel();
      fail('IMAGE_ATTACHMENT_DENIED');
    }
    return readBytes(res, signal);
  }
  return (await downloadPublic(raw, 'IMAGE', signal, deps)).data;
}

export function withDownloadDeadline(kind, run) {
  const signal = AbortSignal.timeout(10_000);
  // System DNS lookup itself isn't abortable. Never open a socket after the deadline.
  return Promise.race([
    run(signal),
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error(`${kind}_TIMEOUT`)), { once: true })),
  ]);
}

export async function loadImage(url, sessionId, deps = {}) {
  const data = await withDownloadDeadline('IMAGE', (signal) => download(url, sessionId, signal, deps));
  codec(data);
  return data;
}

export function encodeFrame(rgba) {
  if (rgba.length !== PIXELS * 4) fail('IMAGE_TRANSCODE_FAILED');
  const frame = Buffer.alloc(12 + PIXELS * 2);
  frame.write('SCIM');
  frame.writeUInt16LE(1, 4);
  frame.writeUInt16LE(320, 6);
  frame.writeUInt16LE(240, 8);
  // Flags = 0. LVGL consumes native RGB565; the LCD driver swaps on flush.
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3] / 255;
    const pixel = (rgba[i] * a >> 3) << 11 | (rgba[i + 1] * a >> 2) << 5 | (rgba[i + 2] * a >> 3);
    frame.writeUInt16LE(pixel, 12 + i / 2);
  }
  return frame;
}

export function runImageProcess(data, output, { run = execFile, maxBuffer, cwd, canvas } = {}) {
  const input = canvas ? ['-f', 'lavfi', '-i', canvas] : ['-f', 'image2pipe', '-c:v', codec(data), '-i', 'pipe:0'];
  return new Promise((resolve, reject) => {
    const child = run('ffmpeg', [
      '-nostdin', '-v', 'error', '-xerror', '-max_alloc', '134217728', '-protocol_whitelist', 'pipe',
      '-threads', '1', '-max_pixels', '25000000', ...input,
      '-frames:v', '1', '-filter_threads', '1', ...output, 'pipe:1',
    ], { cwd, encoding: 'buffer', timeout: 8000, killSignal: 'SIGKILL', maxBuffer, windowsHide: true },
    (err, stdout) => err ? reject(err) : resolve(stdout));
    // With -frames:v 1 a decoder can finish before consuming the remaining animation.
    // Windows reports EOF instead of EPIPE. Still require a clean exit and validate the output.
    child.stdin.on('error', (err) => { if (err.code !== 'EPIPE' && err.code !== 'EOF') reject(err); });
    child.stdin.end(data);
  }).catch(() => fail('IMAGE_TRANSCODE_FAILED'));
}

export async function convertImage(data, run = execFile) {
  const rgba = await runImageProcess(data, [
    '-vf', 'scale=320:240:force_original_aspect_ratio=decrease,pad=320:240:(ow-iw)/2:(oh-ih)/2:black',
    '-pix_fmt', 'rgba', '-f', 'rawvideo',
  ], { run, maxBuffer: PIXELS * 4 });
  return encodeFrame(rgba);
}

const peer = (req) => resolveClientRemoteAddress(req).replace(/^::ffff:/, '');
export const lanIp = (ip) => isIP(ip) === 4 && !ip.startsWith('127.') && isPrivateOrLoopbackAddress(ip);

function frameOrigin(req, lanUrl, externalPort) {
  if (!isDirectPrivateLanRequest(req) || !lanIp(peer(req))) fail('IMAGE_LAN_REQUIRED');
  const resolved = resolveDeviceVisionUrl(req, lanUrl, { lanUrl, externalPort });
  if (!URL.canParse(resolved)) fail('IMAGE_LAN_REQUIRED');
  const origin = new URL(resolved);
  if (origin.protocol !== 'http:' || origin.username || origin.password || origin.port === '0') fail('IMAGE_LAN_REQUIRED');
  const local = req.socket?.localAddress?.replace(/^::ffff:/, '');
  const configured = URL.canParse(lanUrl) ? new URL(lanUrl) : null;
  const fallback = configured?.protocol === 'http:' && !configured.username && !configured.password ? configured.hostname : '';
  // The supervisor terminates the socket on loopback; the ESP expects a numeric RFC1918 host.
  const ip = [origin.hostname, local, fallback].find(lanIp);
  if (!ip) fail('IMAGE_LAN_REQUIRED');
  return `http://${ip}:${origin.port || 80}`;
}

export function createFrameStore(now = Date.now) {
  const frames = new Map();
  function remove(id) {
    clearTimeout(frames.get(id)?.expiry);
    frames.delete(id);
  }
  function prune() {
    for (const [id, frame] of frames) if (now() >= frame.until) remove(id);
  }
  function put(data, ip) {
    prune();
    if (frames.size >= 4) fail('IMAGE_BUSY');
    const id = randomBytes(24).toString('hex');
    const expiry = setTimeout(() => remove(id), 60_000);
    expiry.unref();
    frames.set(id, { data, ip, expiry, until: now() + 60_000 });
    return id;
  }
  function serve(req, res) {
    prune();
    const id = /^\/screen-image\/([a-f0-9]{48})$/.exec(req.url)?.[1];
    const frame = frames.get(id);
    if (!frame || req.method !== 'GET' || !isDirectPrivateLanRequest(req) || !lanIp(peer(req))
      || frame.ip !== peer(req)) {
      res.writeHead(404).end();
      return;
    }
    remove(id);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': frame.data.length, 'Cache-Control': 'no-store' });
    res.end(frame.data);
  }
  return { put, remove, serve, close: () => { for (const id of frames.keys()) remove(id); } };
}

export function createScreenImage({ selectTargetDevices, callDeviceMcp, lanUrl, externalPort, fetchAttachment,
  load = loadImage, convert = convertImage, clearGraceMs = 500, retryDelaysMs = [400, 1000, 2000], logger = console }) {
  const frames = createFrameStore();
  const leases = new Map();
  const busy = new Map();
  const cancelled = { ok: false, code: 'IMAGE_DEVICE_OFFLINE' };
  let generation = 0, closed = false;
  const current = lease => leases.get(lease.device.id)?.gen === lease.gen;

  function drop(lease, result = cancelled) {
    clearTimeout(lease.expiryTimer);
    clearTimeout(lease.retryTimer);
    lease.pendingClear?.resolve(result);
    leases.delete(lease.device.id);
  }

  function begin(device) {
    const previous = leases.get(device.id);
    if (previous) drop(previous);
    // A replacement may fail while the last frame is still visible.
    const shown = previous?.device === device && (previous.shown || previous.sent);
    const lease = { device, gen: ++generation, shown, sent: false, expiryTimer: null, retryTimer: null, pendingClear: null };
    leases.set(device.id, lease);
    return lease;
  }

  // Never overtake an MCP call already sent to this socket, even across generations.
  async function serialized(lease, run) {
    const { device } = lease;
    while (busy.has(device)) await busy.get(device).promise;
    if (!current(lease)) return cancelled;
    const done = Promise.withResolvers();
    const controller = new AbortController();
    busy.set(device, { promise: done.promise, controller });
    try {
      return await run(controller.signal);
    } finally {
      busy.delete(device);
      done.resolve();
    }
  }

  async function send(device, args, signal) {
    const result = await callDeviceMcp(device, TOOL, args, { timeoutMs: args.clear ? 2000 : 12_000, signal });
    if (result?.isError || parseMcpJsonResult(result) !== true) fail('IMAGE_DEVICE_FAILED');
  }

  async function tryClear(lease, attempt) {
    const { device } = lease;
    await serialized(lease, async signal => {
      if (!selectTargetDevices(device.id).includes(device) || !device.mcpTools?.has?.(TOOL)) {
        drop(lease);
        return;
      }
      try {
        await send(device, { clear: true, duration_ms: STACKCHAN_SCREEN.defaultSec * 1000 }, signal);
        if (current(lease)) drop(lease, { ok: true, displayed: false, cleared: true });
      } catch (err) {
        if (!current(lease)) return;
        if (['DEVICE_DISCONNECTED', 'DEVICE_NOT_CONNECTED'].includes(err?.code) || !selectTargetDevices(device.id).includes(device)) {
          drop(lease);
        } else if (attempt < retryDelaysMs.length) {
          lease.retryTimer = setTimeout(() => void tryClear(lease, attempt + 1), retryDelaysMs[attempt]);
          lease.retryTimer.unref();
        } else {
          logger.warn?.('[screen_image] IMAGE_CLEAR_FAILED');
          drop(lease, { ok: false, code: 'IMAGE_DEVICE_FAILED', error: 'IMAGE_DEVICE_FAILED' });
        }
      }
    });
  }

  function requestClear(lease) {
    if (!lease.pendingClear) {
      clearTimeout(lease.expiryTimer);
      lease.pendingClear = Promise.withResolvers();
      void tryClear(lease, 0);
    }
    return lease.pendingClear.promise;
  }

  function arm(lease, durationSec) {
    lease.shown = true;
    lease.expiryTimer = setTimeout(() => {
      if (current(lease)) void requestClear(lease);
    }, durationSec * 1000 + clearGraceMs);
    lease.expiryTimer.unref();
  }

  function trackExternalPreview(device, durationSec = STACKCHAN_CAPTURE_PREVIEW_SEC) {
    if (!validScreenDuration(durationSec)) fail('IMAGE_INVALID_PARAMS');
    if (!closed && selectTargetDevices(device.id).includes(device)) arm(begin(device), durationSec);
  }

  function interrupt(deviceId, clear = true) {
    const lease = deviceId ? leases.get(deviceId) : leases.values().next().value;
    if (!lease || (!deviceId && leases.size > 1)) return;
    if (clear) return requestClear(lease);
    drop(lease);
    busy.get(lease.device)?.controller.abort();
  }

  function close() {
    closed = true;
    for (const lease of leases.values()) drop(lease);
    for (const { controller } of busy.values()) controller.abort();
    frames.close();
  }

  async function showImage({ url, deviceId, durationSec = STACKCHAN_SCREEN.defaultSec, clear = false, sessionId, ...extra } = {}, render, signal) {
    if (Object.keys(extra).length || (deviceId !== undefined && (typeof deviceId !== 'string' || !deviceId.trim()))
      || typeof clear !== 'boolean' || !validScreenDuration(durationSec)
      || (!clear && !render && typeof url !== 'string') || (clear && url !== undefined)) return { ok: false, code: 'IMAGE_INVALID_PARAMS' };
    if (closed || signal?.aborted) return cancelled;
    const targets = selectTargetDevices(deviceId);
    if (targets.length > 1) return { ok: false, code: 'IMAGE_INVALID_PARAMS', error: 'Specify one deviceId.' };
    const [device] = targets;
    if (!device) return { ok: false, code: 'IMAGE_DEVICE_OFFLINE' };
    if (!device.mcpTools?.has?.(TOOL)) return { ok: false, code: 'FIRMWARE_SCREEN_IMAGE_UNSUPPORTED', error: 'Firmware update required.' };
    if (clear) {
      const lease = leases.get(device.id);
      return requestClear(lease?.device === device ? lease : begin(device));
    }
    if (!busy.has(device) && busy.size >= 4) return { ok: false, code: 'IMAGE_BUSY' };
    const lease = begin(device);
    const interrupted = () => !current(lease) || lease.pendingClear || signal?.aborted;
    return serialized(lease, async connection => {
      let id;
      let stage = 'IMAGE_FETCH_FAILED';
      try {
        if (interrupted()) return cancelled;
        const req = device.conn?.req;
        const origin = frameOrigin(req, lanUrl, externalPort);
        const data = render ? await render() : await load(url, sessionId, { fetchAttachment });
        if (interrupted()) return cancelled;
        const frame = await convert(data);
        if (interrupted()) return cancelled;
        id = frames.put(frame, peer(req));
        stage = 'IMAGE_DEVICE_FAILED';
        lease.sent = true;
        await send(device, { clear: false, duration_ms: durationSec * 1000, url: `${origin}/screen-image/${id}` }, connection);
        if (interrupted()) return cancelled;
        arm(lease, durationSec);
        return { ok: true, displayed: true, cleared: false, durationSec };
      } catch (err) {
        if (err?.code === 'MCP_TIMEOUT') lease.shown = true;
        const code = /^(?:IMAGE|WEBPAGE)_[A-Z_]+$/.test(err?.message) ? err.message : stage;
        return { ok: false, code, error: code };
      } finally {
        if (id) frames.remove(id);
        if (current(lease) && !lease.expiryTimer && !lease.pendingClear) {
          if (lease.shown || (lease.sent && signal?.aborted)) void requestClear(lease);
          else drop(lease);
        }
      }
    });
  }
  return { showImage, trackExternalPreview, interrupt, serve: frames.serve, close };
}
