import { createHash } from 'node:crypto';
import http from 'node:http';
import { isIP } from 'node:net';
import { isPrivateOrLoopbackAddress } from './httpSecurity.mjs';

const unavailable = 'CAMERA_STREAM_UNAVAILABLE';
const failure = code => ({ ok: false, code });
const maxFrame = 8 * 1024 * 1024;
const start = Buffer.from([255, 216]);
const end = Buffer.from([255, 217]);
const blocked = row => row?.privacyMode === true || row?.health?.privacyMode === true;
const offline = row => row?.online === false;
const mounted = row => row.mountedCameraId || row.cameraDeviceId;
const normalized = text => String(text || '').trim().toLowerCase();
const publicId = id => /^[\w.-]{1,80}$/.test(id) && !isIP(id) && !/^(?:[\da-f]{2}-?){6}$/i.test(id)
  ? id : `camera-${createHash('sha256').update(id).digest('hex').slice(0, 12)}`;

export function loadCameraSources(env = process.env) {
  if (!env.STACKCHAN_CAMERA_SOURCES_JSON) return [];
  let rows;
  try {
    rows = JSON.parse(env.STACKCHAN_CAMERA_SOURCES_JSON);
  } catch {
    throw new Error('Invalid STACKCHAN_CAMERA_SOURCES_JSON');
  }
  if (!Array.isArray(rows) || rows.length > 32 || new Set(rows.map(row => row?.deviceId)).size !== rows.length
    || rows.some(row => !row || !['camera', 'mobile_robot', 'stackchan'].includes(row.kind)
      || typeof row.deviceId !== 'string' || !row.deviceId.trim() || row.deviceId.length > 80
      || row.token !== undefined || (row.tokenEnv && !/^[A-Z_][A-Z0-9_]*$/.test(row.tokenEnv))
      || (row.aliases !== undefined && (!Array.isArray(row.aliases) || !row.aliases.every(name => typeof name === 'string'))))) {
    throw new Error('Invalid camera registration');
  }
  return rows.map(row => ({ ...row, token: row.tokenEnv ? env[row.tokenEnv] : env.CAMERA_STREAM_TOKEN }));
}

function endpointFor(config) {
  const { host, streamPort: port, token } = config;
  if (typeof host !== 'string' || !isIP(host) || !isPrivateOrLoopbackAddress(host)
    || !Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !/^\S+$/.test(token)) return null;
  return { host, port, token };
}

// Numeric dial only. Neither heartbeat metadata nor tool arguments can set an
// endpoint, request path, credentials or redirect policy.
function request({ host, port, token }, live, signal) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host, port, path: live ? '/stream.mjpeg' : '/frame.jpg', signal, agent: false,
      headers: { Authorization: `Bearer ${token}` } }, resolve);
    req.setTimeout(5000, () => req.destroy(new Error(unavailable)));
    req.on('error', reject);
  });
}

async function* jpegFrames(response) {
  let pending = Buffer.alloc(0);
  for await (const chunk of response) {
    pending = Buffer.concat([pending, chunk]);
    if (pending.length > maxFrame) throw new Error(unavailable);
    for (;;) {
      const first = pending.indexOf(start);
      if (first < 0) break;
      const last = pending.indexOf(end, first + 2);
      if (last < 0) break;
      yield pending.subarray(first, last + 2);
      pending = pending.subarray(last + 2);
    }
  }
}

function builtin(device, { silentCamera, visionBuffer, cameraStream }, signal, live) {
  const recent = () => visionBuffer?.sampleFrames({ deviceId: device.id, seconds: 3, maxFrames: 1 })[0]?.data;
  if (!live && cameraStream?.getState().active) {
    const jpeg = recent();
    if (jpeg) return { frame: jpeg };
  }
  const lease = silentCamera?.acquire(device, { continuous: live });
  if (!lease?.ok) {
    return { frame: recent() };
  }
  async function* read() {
    try {
      do {
        if (blocked(device)) throw new Error('CAMERA_PRIVACY_BLOCKED');
        const { jpeg } = await lease.capture({ signal });
        if (!jpeg || signal.aborted) return;
        yield jpeg;
      } while (live);
    } finally {
      lease.release();
    }
  }
  return { frames: read() };
}

async function open(entry, live, outerSignal, options) {
  const abort = new AbortController();
  const signal = AbortSignal.any([outerSignal, abort.signal]);
  let frames;
  let cause;
  const close = () => {
    abort.abort();
    void frames?.return().catch(() => options.logger?.warn?.('[screen_push] CAMERA_STREAM_UNAVAILABLE'));
  };
  const timeout = setTimeout(close, 6000);
  try {
    const { device, config, row } = entry;
    signal.throwIfAborted();
    if (blocked(device) || blocked(row) || blocked(config)) throw new Error('CAMERA_PRIVACY_BLOCKED');
    if (offline(row) || offline(config)) throw new Error('CAMERA_OFFLINE');
    if (device) {
      if (options.devices.get(device.id) !== device) throw new Error('CAMERA_OFFLINE');
      const local = builtin(device, options, signal, live);
      if (local.frame) return { frame: local.frame, frames: null, close };
      if (!local.frames) throw new Error(unavailable);
      frames = local.frames;
    } else {
      const endpoint = config && endpointFor(config);
      if (!endpoint) {
        cause = config ? 'missing_or_invalid_token_or_endpoint' : 'unregistered_source';
        throw new Error(unavailable);
      }
      cause = 'upstream_connect_or_timeout';
      live &&= row.streaming !== false && config.streaming !== false && config.snapshotOnly !== true;
      let response = await request(endpoint, live, signal);
      if (live && [404, 503].includes(response.statusCode)) {
        response.destroy();
        live = false;
        response = await request(endpoint, false, signal);
      }
      const mime = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
      if (response.statusCode !== 200 || mime !== (live ? 'multipart/x-mixed-replace' : 'image/jpeg')) {
        cause = [401, 403].includes(response.statusCode) ? 'upstream_auth_failed' : 'upstream_stream_not_ready';
        response.destroy();
        throw new Error(unavailable);
      }
      frames = jpegFrames(response);
    }
    const { value: frame } = await frames.next();
    if (!frame || signal.aborted) throw new Error(unavailable);
    if (!live) close();
    return { frame, frames: live ? frames : null, close };
  } catch (err) {
    close();
    if (cause && !outerSignal.aborted) options.logger?.warn?.(`[screen_push] ${unavailable} cause=${cause}`);
    throw new Error(['CAMERA_OFFLINE', 'CAMERA_PRIVACY_BLOCKED'].includes(err.message) ? err.message : unavailable);
  } finally {
    clearTimeout(timeout);
  }
}

export function createCameraSourceRegistry(options = {}) {
  const { devices = new Map(), cameraSources = loadCameraSources() } = options;
  function lookup(selector, context = {}) {
    const entries = new Map();
    const rows = context.sources ?? cameraSources;
    const configs = new Map(cameraSources.map(row => [row.deviceId, row]));
    const add = (row, device) => {
      const id = row.deviceId;
      const config = configs.get(id);
      const aliases = [row.name, row.displayName, config?.name, config?.displayName, ...(Array.isArray(config?.aliases) ? config.aliases : [])];
      entries.set(id, { row, config, device, aliases, id: publicId(id), online: !offline(row) && !offline(config),
        private: blocked(row) || blocked(config) || blocked(device) || (device && context.privacyMode === true) });
    };
    for (const row of rows) {
      if (row.kind === 'camera' || (row.kind === 'mobile_robot' && !mounted(row) && !mounted(configs.get(row.deviceId) || {})
        && (configs.get(row.deviceId)?.host || row.streaming !== undefined))) add(row);
    }
    for (const device of devices.values()) {
      if (device.conn?.readyState === 'open' && device.usesStackChanFrames !== false) {
        add({ deviceId: device.id, kind: 'stackchan', name: device.name }, device);
        const aliases = entries.get(device.id).aliases;
        aliases.push('stackchan');
        if (devices.size === 1) aliases.push(context.gatewayId, context.gatewayName);
      }
    }
    const choices = [...entries.values()];
    const names = (list) => list.some(name => normalized(name) === normalized(selector));
    let robotPrivate = false;
    let robotOffline = false;
    let matches = choices.filter(entry => entry.row.deviceId === selector || entry.id === selector);
    if (selector && !matches.length) {
      const aliases = choices.filter(entry => names(entry.aliases));
      const robots = rows.filter(row => row.kind === 'mobile_robot' && (mounted(row) || mounted(configs.get(row.deviceId) || {})));
      const direct = robots.find(row => row.deviceId === selector);
      if (direct) aliases.length = 0;
      for (const robot of direct ? [direct] : robots) {
        const config = configs.get(robot.deviceId) || {};
        if (!direct && !names([robot.name, robot.displayName, config.name, config.displayName, ...(config.aliases || [])])) continue;
        robotPrivate ||= blocked(robot) || blocked(config);
        robotOffline ||= offline(robot) || offline(config);
        const entry = entries.get(mounted(config) || mounted(robot));
        if (entry) aliases.push(entry);
      }
      matches = [...new Set(aliases)];
    }
    if (!selector) matches = choices.filter(entry => entry.online);
    if (matches.length !== 1) {
      if (robotPrivate) return failure('CAMERA_PRIVACY_BLOCKED');
      if (robotOffline) return failure('CAMERA_OFFLINE');
      if (!matches.length) return failure(!selector && choices.length ? 'CAMERA_OFFLINE' : 'CAMERA_NOT_FOUND');
      return { ...failure('CAMERA_AMBIGUOUS'), candidates: matches.map(entry => entry.id) };
    }
    const [entry] = matches;
    // Keep denied identity private to the registry. It can revoke a matching lease, never open a feed.
    if (entry.private || robotPrivate) return { ...failure('CAMERA_PRIVACY_BLOCKED'), id: entry.id };
    if (!entry.online || robotOffline) return { ...failure('CAMERA_OFFLINE'), id: entry.id };
    return { ok: true, id: entry.id, entry };
  }

  function resolve(selector, context) {
    const source = lookup(selector, context);
    if (!source.ok) return source.id ? failure(source.code) : source;
    const original = selector ?? source.id;
    function checkRenewal(latest = context, requested = original) {
      // Both paths matter: the original robot and a newly selected robot may each restrict the same lens.
      const selected = lookup(requested, latest);
      if (requested !== original && requested !== source.id && selected.id !== source.id) {
        return failure('CAMERA_CAST_NOT_ACTIVE');
      }
      const current = requested === original ? selected : lookup(original, latest);
      if (current.code === 'CAMERA_PRIVACY_BLOCKED' || selected.code === 'CAMERA_PRIVACY_BLOCKED') {
        return failure('CAMERA_PRIVACY_BLOCKED');
      }
      if (current.id !== source.id || !current.ok || selected.id !== source.id || !selected.ok) return failure('CAMERA_OFFLINE');
      return { ok: true };
    }
    return { ok: true, cameraDeviceId: source.id, checkRenewal,
      open: (live, signal) => open(source.entry, live, signal, options) };
  }
  return { resolve };
}
