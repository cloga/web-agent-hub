import { randomBytes } from 'node:crypto';
import { createCameraSourceRegistry } from './cameraSourceRegistry.mjs';
import { STACKCHAN_SCREEN } from './screenDuration.mjs';

const failure = code => ({ ok: false, code });
const cameraError = err => failure(/^CAMERA_[A-Z_]+$/.test(err?.message) ? err.message : 'CAMERA_STREAM_UNAVAILABLE');

export function createCameraScreenCast({ stage, screenImage, tv, logger = console, ...options }) {
  const registry = createCameraSourceRegistry({ ...options, logger });
  let small;
  let current;
  let closed = false;

  function interrupt(deviceId, clear = true) {
    const run = small;
    if (!run || (deviceId && run.deviceId && run.deviceId !== deviceId)) return;
    small = null;
    clearTimeout(run.timer);
    clearTimeout(run.expiry);
    run.controller.abort();
    if (clear && run.submitted) return screenImage.interrupt(run.deviceId);
  }

  async function displaySmall({ deviceId, refreshSec, durationSec }, source) {
    if (closed) return failure('IMAGE_BUSY');
    const targets = options.selectTargetDevices?.(deviceId);
    if (targets && targets.length !== 1) return failure(targets.length ? 'IMAGE_INVALID_PARAMS' : 'IMAGE_DEVICE_OFFLINE');
    // The display coordinator serializes against the old clear. Do not leave a gap
    // where a wake or disconnect cannot cancel the incoming run.
    if (small) void interrupt();
    const run = small = { deviceId: targets?.[0]?.id ?? deviceId, controller: new AbortController(),
      until: Date.now() + durationSec * 1000 };
    const { signal } = run.controller;
    run.expiry = setTimeout(() => {
      if (small === run) void interrupt(run.deviceId);
    }, durationSec * 1000);
    run.expiry.unref();
    async function render() {
      try {
        const { frame } = await source.open(false, signal);
        if (signal.aborted) return failure('IMAGE_DEVICE_OFFLINE');
        const remaining = Math.ceil((run.until - Date.now()) / 1000);
        if (remaining < STACKCHAN_SCREEN.min) return failure('IMAGE_TIMEOUT');
        run.submitted = true;
        return await screenImage.showImage({ deviceId: run.deviceId, durationSec: remaining }, () => frame, signal);
      } catch (err) {
        return cameraError(err);
      }
    }
    async function refresh() {
      if (signal.aborted) return;
      const result = await render();
      if (signal.aborted) return;
      if (!result.ok) {
        logger.warn?.('[screen_push] CAMERA_REFRESH_FAILED');
        return interrupt(run.deviceId);
      }
      schedule();
    }
    function schedule() {
      if (refreshSec && Date.now() + (refreshSec + STACKCHAN_SCREEN.min) * 1000 <= run.until) {
        run.timer = setTimeout(refresh, refreshSec * 1000);
        run.timer.unref();
      }
    }
    const result = await render();
    if (signal.aborted) return failure('IMAGE_DEVICE_OFFLINE');
    if (!result.ok) { interrupt(run.deviceId, false); return result; }
    schedule();
    return { ...result, durationSec, cameraDeviceId: source.cameraDeviceId, mode: refreshSec ? 'snapshot_refresh' : 'snapshot' };
  }

  function release(run) {
    if (current === run) current = null;
    clearTimeout(run.attachTimer);
    run.controller.abort();
    run.feed?.close();
    for (const client of run.clients) client.end();
  }

  function stopStage(run = current) {
    if (!run || current !== run) return;
    if (run.url && stage.getState().url === run.url) stage.control({ action: 'clear' });
    if (current === run) release(run);
  }

  function send(client, frame) {
    if (client.destroyed || client.writableNeedDrain) return;
    const header = `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`;
    client.write(Buffer.concat([Buffer.from(header), frame, Buffer.from('\r\n')]));
  }

  async function publish(run) {
    try {
      for await (const frame of run.feed.frames) {
        if (run !== current) return;
        run.feed.frame = frame;
        for (const client of run.clients) send(client, frame);
      }
    } catch {
      if (current === run) logger.warn?.('[screen_push] CAMERA_STREAM_UNAVAILABLE');
    } finally {
      stopStage(run);
    }
  }

  async function displayStage({ durationSec, leaseOwner }, source) {
    if (!stage?.getState().connectedClients) return failure('STAGE_OFFLINE');
    stopStage();
    const run = current = { controller: new AbortController(), clients: new Set(), leaseId: randomBytes(12).toString('hex'),
      leaseOwner, cameraDeviceId: source.cameraDeviceId, selector: source.selector, checkSource: source.checkSource };
    try {
      run.feed = await source.open(true, run.controller.signal);
      if (current !== run || !stage.getState().connectedClients) return failure('STAGE_OFFLINE');
      const live = Boolean(run.feed.frames);
      run.mode = live ? 'live_mjpeg' : 'snapshot';
      const token = randomBytes(24).toString('hex');
      run.url = live ? `/stage/camera-feed/${token}.mjpeg` : `/stage/media/${token}.jpeg`;
      const preview = { durationSec, onRevoke: () => release(run),
        ...(!live && { filename: `${token}.jpeg`, data: run.feed.frame, mime: 'image/jpeg' }) };
      const result = stage.show({ kind: 'image', url: run.url }, preview);
      if (!result?.ok || current !== run || !stage.getState().connectedClients) return failure('STAGE_FAILED');
      if (live) {
        run.attachTimer = setTimeout(() => stopStage(run), 5000);
        run.attachTimer.unref();
        void publish(run);
      }
      run.published = true;
      return { ok: true, displayed: true, durationSec, mode: run.mode, cameraDeviceId: run.cameraDeviceId, leaseId: run.leaseId };
    } finally {
      if (!run.published) release(run);
    }
  }

  function serveStage(req, res, pathname) {
    const run = current;
    if (req.method !== 'GET' || !run?.published || run.url !== pathname || !run.feed.frames
      || run.clients.size >= 4 || !stage.getState().connectedClients) return res.writeHead(404).end();
    clearTimeout(run.attachTimer);
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });
    run.clients.add(res);
    res.once('close', () => {
      run.clients.delete(res);
      if (!run.clients.size) stopStage(run);
    });
    send(res, run.feed.frame);
  }

  async function cast(args, context) {
    if (closed) return failure('CAMERA_OFFLINE');
    if (args.leaseOwner !== undefined && typeof args.leaseOwner !== 'string') return failure('SCREEN_INVALID_PARAMS');
    const source = registry.resolve(args.cameraDeviceId, context);
    if (!source.ok) return source;
    try {
      if (args.target === 'stackchan') return await displaySmall(args, source);
      // Recheck the original robot as well as its mounted camera, using fresh Hub scope when supplied.
      source.selector = args.cameraDeviceId ?? source.cameraDeviceId;
      source.checkSource = (latest = context) => {
        const checked = registry.resolve(source.selector, latest);
        if (checked.code === 'CAMERA_PRIVACY_BLOCKED') return checked;
        return checked.cameraDeviceId === source.cameraDeviceId ? { ok: true } : failure('CAMERA_OFFLINE');
      };
      if (args.target === 'stage') return await displayStage(args, source);
      if (args.target === 'tv') return await tv.cast({ ...args, source });
      return failure('SCREEN_INVALID_PARAMS');
    } catch (err) {
      return cameraError(err);
    }
  }

  async function renew(args, context) {
    const { target, leaseId, leaseOwner, durationSec } = args;
    if (args.refreshSec !== undefined || (target !== 'tv' && (args.streamFormat !== undefined || args.playerEntityId !== undefined))) {
      return failure('SCREEN_INVALID_PARAMS');
    }
    const selector = args.cameraDeviceId;
    const cameraDeviceId = selector === undefined ? undefined : registry.resolve(selector, context).cameraDeviceId ?? selector;
    if (target === 'tv') return tv.renewCamera({ ...args, cameraDeviceId }, context);
    if (target !== 'stage' || !Number.isInteger(durationSec) || durationSec < 5 || durationSec > 1800) {
      return failure('SCREEN_INVALID_PARAMS');
    }
    const run = current;
    if (!run?.published || (leaseId !== undefined && leaseId !== run.leaseId)
      || (leaseOwner !== undefined && leaseOwner !== run.leaseOwner)
      || (cameraDeviceId !== undefined && cameraDeviceId !== run.cameraDeviceId && cameraDeviceId !== run.selector)) {
      return failure('CAMERA_CAST_NOT_ACTIVE');
    }
    const health = run.checkSource(context);
    if (!health.ok || !stage.extendPreview(run.url, durationSec)) {
      stopStage(run);
      return health.ok ? failure('CAMERA_CAST_NOT_ACTIVE') : health;
    }
    return { ok: true, displayed: true, durationSec, cameraDeviceId: run.cameraDeviceId, mode: run.mode,
      renewed: true, leaseId: run.leaseId };
  }

  function releaseLease({ target, leaseId, leaseOwner }) {
    if (target === 'tv') return tv.releaseCamera({ leaseId, leaseOwner });
    if (target !== 'stage') return failure('SCREEN_INVALID_PARAMS');
    if (!current || current.leaseId !== leaseId || (leaseOwner && current.leaseOwner !== leaseOwner)) {
      return { ok: true, cleared: false };
    }
    stopStage();
    return { ok: true, cleared: true };
  }

  function close() {
    closed = true;
    stopStage();
    interrupt(undefined, false);
  }
  return { cast, renew, releaseLease, serveStage, interrupt, stopStage, close, isActive: () => Boolean(small || current) };
}
