import { randomBytes } from 'node:crypto';
import { createCameraSourceRegistry } from './cameraSourceRegistry.mjs';

const failure = code => ({ ok: false, code });
const cameraError = err => failure(/^CAMERA_[A-Z_]+$/.test(err?.message) ? err.message : 'CAMERA_STREAM_UNAVAILABLE');

export function createCameraScreenCast({ stage, screenImage, tv, logger = console, ...options }) {
  const registry = createCameraSourceRegistry({ ...options, logger });
  let small;
  let current;
  let closed = false;

  async function interrupt(deviceId, clear = true) {
    const run = small;
    if (!run || (deviceId && run.deviceId && run.deviceId !== deviceId)) return;
    if (run.stopping) return run.stopping;
    clearTimeout(run.timer);
    clearTimeout(run.expiry);
    run.controller.abort();
    run.stopping = (async () => {
      await run.pending;
      if (clear && run.shown) {
        const result = await screenImage.showImage({ deviceId: run.deviceId, clear: true });
        if (!result.ok) logger.warn?.('[screen_push] IMAGE_CLEAR_FAILED');
      }
      if (small === run) small = null;
    })();
    return run.stopping;
  }

  async function displaySmall({ deviceId, refreshSec, durationSec }, source) {
    await interrupt();
    if (closed || small) return failure('IMAGE_BUSY');
    const targets = options.selectTargetDevices?.(deviceId);
    if (targets && targets.length !== 1) return failure(targets.length ? 'IMAGE_INVALID_PARAMS' : 'IMAGE_DEVICE_OFFLINE');
    const run = small = { deviceId: targets?.[0]?.id ?? deviceId, controller: new AbortController() };
    const { signal } = run.controller;
    async function render() {
      try {
        const { frame } = await source.open(false, signal);
        if (signal.aborted) return failure('IMAGE_DEVICE_OFFLINE');
        const remaining = run.until ? Math.floor((run.until - Date.now()) / 1000) : durationSec;
        if (remaining < 3) return failure('IMAGE_TIMEOUT');
        return await screenImage.showImage({ deviceId: run.deviceId, durationSec: remaining }, () => frame, signal);
      } catch (err) {
        return cameraError(err);
      }
    }
    async function refresh() {
      if (signal.aborted) return;
      const result = await (run.pending = render());
      if (signal.aborted) return;
      if (!result.ok) {
        logger.warn?.('[screen_push] CAMERA_REFRESH_FAILED');
        return interrupt();
      }
      schedule();
    }
    function schedule() {
      if (refreshSec && Date.now() + (refreshSec + 3) * 1000 <= run.until) {
        run.timer = setTimeout(refresh, refreshSec * 1000);
        run.timer.unref();
      }
    }
    const result = await (run.pending = render());
    run.shown = result.ok;
    if (signal.aborted) return failure('IMAGE_DEVICE_OFFLINE');
    if (!result.ok) { small = null; return result; }
    run.until = Date.now() + durationSec * 1000;
    run.expiry = setTimeout(() => void interrupt(), durationSec * 1000);
    run.expiry.unref();
    schedule();
    return { ...result, cameraDeviceId: source.cameraDeviceId, mode: refreshSec ? 'snapshot_refresh' : 'snapshot' };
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

  async function displayStage({ durationSec }, source) {
    if (!stage?.getState().connectedClients) return failure('STAGE_OFFLINE');
    stopStage();
    const run = current = { controller: new AbortController(), clients: new Set() };
    try {
      run.feed = await source.open(true, run.controller.signal);
      if (current !== run || !stage.getState().connectedClients) return failure('STAGE_OFFLINE');
      const live = Boolean(run.feed.frames);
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
      return { ok: true, displayed: true, durationSec, mode: live ? 'live_mjpeg' : 'snapshot', cameraDeviceId: source.cameraDeviceId };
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
    const source = registry.resolve(args.cameraDeviceId, context);
    if (!source.ok) return source;
    try {
      if (args.target === 'stackchan') return await displaySmall(args, source);
      if (args.target === 'stage') return await displayStage(args, source);
      if (args.target === 'tv') return await tv.cast({ ...args, source });
      return failure('SCREEN_INVALID_PARAMS');
    } catch (err) {
      return cameraError(err);
    }
  }

  function close() {
    closed = true;
    stopStage();
    return interrupt();
  }
  return { cast, serveStage, interrupt, stopStage, close, isActive: () => Boolean(small || current) };
}
