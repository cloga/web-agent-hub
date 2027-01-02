import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDirectPrivateLanRequest, resolveClientRemoteAddress } from './httpSecurity.mjs';
import { lanIp } from './screenImage.mjs';

const types = { 'index.m3u8': 'application/vnd.apple.mpegurl', 'live.ts': 'video/mp2t', 'snapshot.jpg': 'image/jpeg' };
const failure = code => ({ ok: false, code });

function argumentsFor(hls) {
  return ['-nostdin', '-hide_banner', '-loglevel', 'error', '-max_alloc', '134217728', '-threads', '1',
    '-max_pixels', '25000000', '-protocol_whitelist', 'pipe', '-probesize', '32', '-analyzeduration', '0',
    '-use_wallclock_as_timestamps', '1', '-f', 'mjpeg', '-i', 'pipe:0', '-an',
    '-vf', 'scale=out_range=tv,pad=ceil(iw/2)*2:ceil(ih/2)*2', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-pix_fmt', 'yuv420p', '-threads', '2', '-r', '10', '-g', '10', '-sc_threshold', '0',
    ...(hls ? ['-f', 'hls', '-hls_time', '1', '-hls_list_size', '4', '-hls_flags', 'delete_segments+temp_file',
      '-hls_segment_filename', 'segment%d.ts', 'index.m3u8'] : ['-f', 'mpegts', '-flush_packets', '1', 'pipe:1'])];
}

export function createTvCameraStream({ homeAssistant, origin, logger = console, spawnImpl = spawn, verifyDelayMs = 1500 }) {
  let active;
  let closing;
  const warn = code => logger.warn?.(`[screen_push] ${code}`);

  async function stateOf(run) {
    try {
      const state = await homeAssistant.getEntityState(run.player);
      if (state?.ok && state.entity) {
        const { state: name, attributes } = state.entity;
        const id = attributes?.media_content_id;
        const owned = id === run.url || id === run.path;
        const playerState = ['playing', 'buffering', 'idle', 'on', 'off', 'paused', 'unavailable'].includes(name) ? name : 'unknown';
        return { owned, identified: Boolean(id), playerState, playbackVerified: owned && ['playing', 'buffering'].includes(playerState) };
      }
    } catch {
      warn('TV_STATE_UNAVAILABLE');
    }
    return { owned: false, playerState: 'unknown', playbackVerified: false };
  }

  async function cleanupRun(run) {
    run.controller.abort();
    clearTimeout(run.expiry);
    clearTimeout(run.stall);
    run.feed?.close();
    for (const client of run.clients) client.end();
    if (run.child && !run.exited) run.child.kill('SIGKILL');
    const cleanup = async () => {
      await run.closed;
      if (run.dir) await rm(run.dir, { recursive: true, force: true, maxRetries: 3 });
    };
    const stopPlayer = async () => {
      if (!run.sent || run.preempted) return true;
      if (!(await run.sent)?.ok) return true;
      if (run.replay) await Promise.allSettled([run.replay]);
      const state = await stateOf(run);
      if (!state.owned) return state.identified || ['idle', 'off'].includes(state.playerState);
      const result = await homeAssistant.callService('media_player', 'media_stop', { entity_id: run.player });
      return result?.ok === true;
    };
    const [files, player] = await Promise.allSettled([cleanup(), stopPlayer()]);
    if (files.status === 'rejected' || !player.value) {
      warn('TV_STOP_FAILED');
      return failure('TV_STOP_FAILED');
    }
    return { ok: true, cleared: true };
  }

  function stop(run = active) {
    if (!run || run !== active) return closing || Promise.resolve({ ok: true, cleared: true });
    active = null;
    closing = cleanupRun(run).finally(() => { closing = null; });
    return closing;
  }

  function release({ leaseId, leaseOwner }) {
    if (!active || active.leaseId !== leaseId || (leaseOwner && active.leaseOwner !== leaseOwner)) {
      return { ok: true, cleared: false };
    }
    return stop(active);
  }

  function armExpiry(run, durationSec) {
    clearTimeout(run.expiry);
    run.until = Date.now() + durationSec * 1000;
    run.expiry = setTimeout(() => void stop(run), durationSec * 1000);
    run.expiry.unref();
  }

  function play(run) {
    return homeAssistant.callService('media_player', 'play_media', {
      entity_id: run.player, media_content_type: run.mediaType, media_content_id: run.url,
    });
  }

  function receipt(run, durationSec, { playerState, playbackVerified }) {
    return { ok: true, displayed: playbackVerified && playerState === 'playing', durationSec,
      cameraDeviceId: run.cameraDeviceId, mode: run.mode, playerState, playbackVerified, leaseId: run.leaseId };
  }

  async function preempt(run) {
    run.preempted = true;
    await stop(run);
    return failure('TV_CAST_PREEMPTED');
  }

  async function renew({ leaseId, leaseOwner, cameraDeviceId, playerEntityId, streamFormat, durationSec }, context) {
    const run = active;
    const inactive = failure('CAMERA_CAST_NOT_ACTIVE');
    if (!Number.isInteger(durationSec) || durationSec < 15 || durationSec > 1800) return failure('SCREEN_INVALID_PARAMS');
    if (!run?.started || Date.now() >= run.until
      || (leaseId !== undefined && leaseId !== run.leaseId) || (leaseOwner !== undefined && leaseOwner !== run.leaseOwner)
      || (playerEntityId !== undefined && playerEntityId !== run.player)) return inactive;
    if (streamFormat !== undefined && streamFormat !== run.streamFormat) return failure('SCREEN_INVALID_PARAMS');
    async function deny(health) {
      if (health.code !== 'CAMERA_CAST_NOT_ACTIVE') await stop(run);
      return health;
    }
    const health = run.checkSource(context, cameraDeviceId);
    if (health?.ok === false) return deny(health);
    if (run.renewing) return failure('IMAGE_BUSY');
    run.renewing = true;
    try {
      let state = await stateOf(run);
      if (active !== run || Date.now() >= run.until) return inactive;
      if (state.identified && !state.owned) return preempt(run);
      // Home Assistant can take seconds to reply. Do not replay after a local privacy change.
      const latest = run.checkSource(context, cameraDeviceId);
      if (latest?.ok === false) return deny(latest);
      armExpiry(run, durationSec);
      let reconnected = false;
      const dropped = state.owned ? ['idle', 'paused'].includes(state.playerState)
        : !state.identified && ['idle', 'on'].includes(state.playerState);
      // Only one HA-bounded replay per drop. Never reclaim an identified foreign source.
      if (dropped && !run.retried && (run.mode === 'snapshot' || (run.child && !run.exited))) {
        run.retried = true;
        run.replay = play(run);
        if (!(await run.replay)?.ok) throw new Error('TV_STREAM_FAILED');
        if (active !== run) return inactive;
        if (verifyDelayMs) await delay(verifyDelayMs, undefined, { signal: run.controller.signal });
        state = await stateOf(run);
        if (active !== run || Date.now() >= run.until) return inactive;
        if (state.identified && !state.owned) return preempt(run);
        const verified = run.checkSource(context, cameraDeviceId);
        if (verified?.ok === false) return deny(verified);
        reconnected = true;
      }
      if (state.playbackVerified) run.retried = false;
      return { ...receipt(run, durationSec, state), renewed: true, ...(reconnected && { reconnected }) };
    } catch {
      if (active !== run) return inactive;
      warn('TV_STREAM_FAILED');
      await stop(run);
      return failure('TV_STREAM_FAILED');
    } finally {
      run.renewing = false;
    }
  }

  async function encode(run, hls) {
    const { signal } = run.controller;
    const failed = () => {
      if (active !== run) return;
      warn('TV_STREAM_FAILED');
      void stop(run);
    };
    run.dir = mkdtempSync(join(tmpdir(), 'screen-cast-'));
    const child = run.child = spawnImpl('ffmpeg', argumentsFor(hls), {
      shell: false, windowsHide: true, cwd: run.dir, stdio: ['pipe', hls ? 'ignore' : 'pipe', 'ignore'],
    });
    run.closed = new Promise(resolve => child.once('close', () => {
      run.exited = true;
      resolve();
      failed();
    }));
    child.on('error', failed);
    child.stdin.on('error', failed);
    if (!hls) {
      child.stdout.on('error', failed);
      child.stdout.on('data', chunk => {
        run.ready = true;
        for (const client of run.clients) {
          if (client.writableLength > 2 * 1024 * 1024) client.destroy();
          else client.write(chunk);
        }
      });
    }
    const pump = async () => {
      let frame = run.feed.frame;
      while (frame && !signal.aborted) {
        clearTimeout(run.stall);
        run.stall = setTimeout(failed, 8000);
        run.stall.unref();
        if (!child.stdin.write(frame)) await once(child.stdin, 'drain', { signal });
        frame = (await run.feed.frames.next()).value;
      }
      failed();
    };
    void pump().catch(failed);
    const deadline = Date.now() + 8000;
    while (hls ? !existsSync(join(run.dir, 'index.m3u8')) : !run.ready) {
      if (Date.now() >= deadline) throw new Error('TV_STREAM_FAILED');
      await delay(40, undefined, { signal });
    }
  }

  async function start({ player, source, durationSec, streamFormat = 'hls', leaseOwner, checkSource = source.checkSource }) {
    if (active || closing || !['hls', 'mpegts'].includes(streamFormat)) return failure('TV_STREAM_FAILED');
    const run = { player, controller: new AbortController(), clients: new Set(), leaseId: randomBytes(12).toString('hex'),
      leaseOwner, cameraDeviceId: source.cameraDeviceId, streamFormat,
      checkSource: source.checkRenewal ?? ((context, selector) => {
        if (selector !== undefined && selector !== source.cameraDeviceId) return failure('CAMERA_CAST_NOT_ACTIVE');
        return checkSource?.(context);
      }) };
    active = run;
    const { signal } = run.controller;
    try {
      run.feed = await source.open(true, signal);
      signal.throwIfAborted();
      const hls = streamFormat === 'hls';
      const live = Boolean(run.feed.frames);
      const file = !live ? 'snapshot.jpg' : hls ? 'index.m3u8' : 'live.ts';
      if (live) await encode(run, hls);
      signal.throwIfAborted();
      run.prefix = `/tv-camera-stream/${randomBytes(24).toString('hex')}/`;
      run.path = run.prefix + file;
      run.url = origin + run.path;
      run.mode = live ? `live_${streamFormat}` : 'snapshot';
      run.mediaType = types[file];
      armExpiry(run, durationSec);
      run.sent = play(run);
      if (!(await run.sent)?.ok) throw new Error('TV_STREAM_FAILED');
      if (verifyDelayMs) await delay(verifyDelayMs, undefined, { signal });
      const state = await stateOf(run);
      signal.throwIfAborted();
      run.started = true;
      return receipt(run, durationSec, state);
    } catch (err) {
      await stop(run);
      return failure(/^CAMERA_[A-Z_]+$/.test(err.message) ? err.message : 'TV_STREAM_FAILED');
    }
  }

  function serve(req, res) {
    const run = active;
    const deny = () => res.writeHead(404).end();
    const peer = resolveClientRemoteAddress(req).replace(/^::ffff:/, '');
    if (!run?.prefix || Date.now() >= run.until || !req.url.startsWith(run.prefix)
      || !['GET', 'HEAD'].includes(req.method) || !lanIp(peer) || !isDirectPrivateLanRequest(req)) return deny();
    const file = req.url.slice(run.prefix.length);
    if (req.url !== run.path && !(run.path.endsWith('.m3u8') && /^segment\d+\.ts$/.test(file))) return deny();
    const headers = { 'Content-Type': types[file] || 'video/mp2t', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    if (file === 'live.ts') {
      if (run.clients.size >= 4) return deny();
      res.writeHead(200, headers);
      if (req.method === 'HEAD') return res.end();
      res.flushHeaders?.();
      run.clients.add(res);
      res.once('close', () => run.clients.delete(res));
      return;
    }
    let data;
    try {
      data = file === 'snapshot.jpg' ? run.feed.frame : readFileSync(join(run.dir, file));
    } catch (err) {
      if (err.code !== 'ENOENT') warn('TV_STREAM_FAILED');
      return deny();
    }
    res.writeHead(200, { ...headers, 'Content-Length': data.length });
    res.end(req.method === 'GET' ? data : undefined);
  }
  return { start, renew, release, serve, stop, player: () => active?.player, isActive: () => Boolean(active || closing) };
}
