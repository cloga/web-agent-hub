import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { captureFrames, captureSingleFrame, validateWarmupFrames } from './capture.mjs';
import { createOnvifPtzController, loadPtzConfig } from './onvifPtz.mjs';
import { startPubsubWakeup } from './pubsubWakeup.mjs';
import { createStreamServer, loadStreamConfig } from './streamServer.mjs';

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;
const VERSION = '0.2.0';
const MAX_PENDING_COMMAND_RESULTS = 16;
const BASE_SUPPORTED_COMMANDS = ['bind_session', 'get_diagnostics', 'stream_control', 'privacy_mode', 'capture_photo'];

function defaultDeviceId() {
  const host = os.hostname().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  return `camera-${host || 'host'}`;
}

function sanitizeSessionId(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || !SAFE_SESSION_ID_RE.test(trimmed)) {
    return '';
  }
  return trimmed;
}

function sanitizeFilename(raw, fallback) {
  const cleaned = String(raw || '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 96);
  if (!cleaned) return fallback;
  return cleaned.endsWith('.jpg') || cleaned.endsWith('.jpeg') ? cleaned : `${cleaned}.jpg`;
}

function resolveCameraSourceType(source, platform = process.platform) {
  if (/^rtsps?:\/\//i.test(source)) return 'rtsp';
  if (platform === 'win32') return 'dshow';
  if (platform === 'darwin') return 'avfoundation';
  return 'uvc';
}

export function loadCameraConfig(env = process.env) {
  const parsedInterval = Number.parseInt(String(env.CAMERA_POLL_INTERVAL_MS || '5000'), 10);
  const warmupFrames = String(env.CAMERA_WARMUP_FRAMES ?? '').trim();
  return {
    hubUrl: String(env.HUB_URL || '').trim().replace(/\/+$/, ''),
    hostToken: String(env.HUB_HOST_TOKEN || '').trim(),
    authHeader: String(env.HUB_AUTH_HEADER || '').trim(),
    defaultMemberId: sanitizeSessionId(env.CAMERA_DEFAULT_MEMBER_ID || ''),
    deviceId: String(env.CAMERA_DEVICE_ID || '').trim() || defaultDeviceId(),
    displayName: String(env.CAMERA_DISPLAY_NAME || '').trim() || 'USB Camera',
    source: String(env.CAMERA_SOURCE || '').trim(),
    resolution: String(env.CAMERA_RESOLUTION || '').trim() || '1280x720',
    stream: loadStreamConfig(env),
    ptz: loadPtzConfig(env),
    pubsubWakeup: !/^(0|false)$/i.test(String(env.CAMERA_PUBSUB_WAKEUP || '').trim()),
    ...(warmupFrames ? {
      warmupFrames: validateWarmupFrames(/^\d+$/.test(warmupFrames) ? Number(warmupFrames) : NaN, 'CAMERA_WARMUP_FRAMES'),
    } : {}),
    defaultSessionId: sanitizeSessionId(env.CAMERA_DEFAULT_SESSION_ID || ''),
    intervalMs: Number.isFinite(parsedInterval) && parsedInterval >= 1000 ? parsedInterval : 5000,
  };
}

export function createCameraDeviceClient({
  hubUrl = '',
  hostToken = '',
  authHeader = '',
  defaultMemberId = '',
  deviceId = '',
  displayName = 'USB Camera',
  source = '',
  resolution = '1280x720',
  warmupFrames,
  defaultSessionId = '',
  intervalMs = 5000,
  timeoutMs = 10_000,
  platform = process.platform,
  captureFrame = captureSingleFrame,
  stream = {},
  ptz = null,
  ptzController = null,
  pubsubWakeup = false,
  WebSocketImpl = globalThis.WebSocket,
  spawnImpl,
  now,
  fetchImpl = globalThis.fetch,
  logger = console,
} = {}) {
  const baseUrl = String(hubUrl || '').trim().replace(/\/+$/, '');
  const cleanHostToken = String(hostToken || '').trim();
  const cleanAuthHeader = String(authHeader || '').trim();
  const cleanDefaultMemberId = sanitizeSessionId(defaultMemberId);
  const resolvedDeviceId = String(deviceId || '').trim() || defaultDeviceId();
  const resolvedDisplayName = String(displayName || '').trim() || 'USB Camera';
  const resolvedSource = String(source || '').trim();
  const resolvedResolution = String(resolution || '').trim() || '1280x720';
  if (warmupFrames !== undefined) validateWarmupFrames(warmupFrames);
  const resolvedIntervalMs = Math.max(1000, Number(intervalMs) || 5000);
  const resolvedTimeoutMs = Math.max(1000, Number(timeoutMs) || 10_000);
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const sourceType = resolveCameraSourceType(resolvedSource, platform);
  const configured = Boolean(baseUrl && cleanHostToken);
  const resolvedPtz = ptzController || createOnvifPtzController(ptz, { fetchImpl });
  const supportedCommands = resolvedPtz ? [...BASE_SUPPORTED_COMMANDS, 'ptz_control'] : [...BASE_SUPPORTED_COMMANDS];

  let activeSessionId = sanitizeSessionId(defaultSessionId);
  const server = createStreamServer({
    ...stream, token: stream.token || cleanHostToken, source: resolvedSource, platform, warmupFrames,
    getSessionId: () => activeSessionId, spawnImpl, now, logger,
  });
  let autoStart = stream.enabled === true;
  let lifetime = new AbortController();
  const maxClientProtocol = String(process.env.HUB_PROTOCOL_VERSION || '').trim() === '1' ? 1 : 2;
  let negotiatedProtocol = 1;
  let timer = null;
  let stopWakeup = null;
  let running = false;
  let activeUntil = 0;
  let wakeRequested = false;
  let inFlight = false;
  let stopped = false;
  let pendingCommandResults = [];

  async function postJson(urlPath, body, { useMemberAuth = false } = {}) {
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(new Error(`Request to ${urlPath} timed out after ${resolvedTimeoutMs}ms`)), resolvedTimeoutMs);
    abortTimer.unref?.();
    try {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (useMemberAuth) {
        if (cleanAuthHeader) headers.Authorization = cleanAuthHeader;
      } else {
        headers['X-Hub-Host-Token'] = cleanHostToken;
      }
      const res = await fetchImpl(`${baseUrl}${urlPath}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.any([controller.signal, lifetime.signal]),
      });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data };
    } finally {
      clearTimeout(abortTimer);
    }
  }

  async function postBinary(urlPath, buffer, { filename, mime = 'image/jpeg', memberId } = {}) {
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(new Error(`Request to ${urlPath} timed out after ${resolvedTimeoutMs}ms`)), resolvedTimeoutMs);
    abortTimer.unref?.();
    try {
      const headers = {
        'Content-Type': mime,
        Accept: 'application/json',
        'X-Hub-Host-Token': cleanHostToken,
        'X-Hub-Protocol': '2',
        'X-Hub-Filename': encodeURIComponent(String(filename || 'camera.jpg').replace(/[\0\r\n]/g, '')),
        'X-Hub-Mime': String(mime || 'image/jpeg').replace(/[\0\r\n]/g, ''),
        ...(memberId ? { 'X-Hub-Member-Id': String(memberId).replace(/[\0\r\n]/g, '') } : {}),
      };
      const res = await fetchImpl(`${baseUrl}${urlPath}`, {
        method: 'POST',
        headers,
        body: buffer,
        signal: AbortSignal.any([controller.signal, lifetime.signal]),
      });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data };
    } finally {
      clearTimeout(abortTimer);
    }
  }

  async function handleCapturePhoto(payload, cmd = null) {
    const { privacyMode, streaming, fps } = server.status();
    if (privacyMode) return { ok: false, error: 'Camera privacy mode is enabled.' };
    const requestedSession = payload.sessionId !== undefined ? sanitizeSessionId(payload.sessionId) : '';
    const targetSessionId = requestedSession || activeSessionId;
    if (!targetSessionId) return { ok: false, error: 'No session bound for capture_photo.' };

    const targetMemberId = sanitizeSessionId(payload.memberId || cmd?.requestedBy || cleanDefaultMemberId);
    if (!targetMemberId) return { ok: false, error: 'memberId is required for host attachment upload.' };

    const { signal } = lifetime;
    if (!streaming) await server.whenReleased();
    let sampled = 0;
    function sampleStream() {
      const frame = server.snapshot();
      if (!frame || frame.frameSeq === sampled) throw new Error('No fresh camera stream frame available.');
      sampled = frame.frameSeq;
      return frame;
    }
    const frames = await captureFrames({
      maxFrames: payload.maxFrames,
      source: resolvedSource,
      platform,
      resolution: String(payload.resolution || '').trim() || resolvedResolution,
      warmupFrames,
      timeoutMs: resolvedTimeoutMs,
      signal,
    }, streaming ? {
      captureFrame: sampleStream,
      delay: ms => sleep(Math.max(ms, Math.ceil(1000 / fps)), undefined, { signal }),
    } : { captureFrame });
    const fallbackName = `camera-${resolvedDeviceId.replace(/[^a-zA-Z0-9_-]/g, '-')}-${Date.now()}.jpg`;
    const baseFilename = sanitizeFilename(payload.filename, fallbackName);
    const uploadPath = `/api/sessions/${encodeURIComponent(targetSessionId)}/attachments`;

    const attachments = [];
    let firstUpload = null;
    for (const [index, frame] of frames.entries()) {
      signal.throwIfAborted();
      const filename = frames.length === 1 ? baseFilename : baseFilename.replace(/(\.jpe?g)$/i, `-${index + 1}$1`);
      let uploadRes = null;
      if (negotiatedProtocol >= 2) {
        uploadRes = await postBinary(uploadPath, frame.buffer, {
          filename,
          mime: 'image/jpeg',
          memberId: targetMemberId,
        });
        if (!uploadRes.ok && (uploadRes.status === 415 || uploadRes.status === 400)) {
          negotiatedProtocol = 1;
          uploadRes = null;
        }
      }
      if (!uploadRes) {
        const attachmentBody = {
          filename,
          mime: 'image/jpeg',
          dataBase64: frame.buffer.toString('base64'),
          memberId: targetMemberId,
        };
        uploadRes = await postJson(uploadPath, attachmentBody);
      }
      if (!uploadRes.ok) {
        return { ok: false, status: uploadRes.status, error: uploadRes.data?.error || `Upload failed (${uploadRes.status})`,
          attachments, frameCount: attachments.length };
      }
      const uploaded = uploadRes.data && typeof uploadRes.data === 'object' ? uploadRes.data : {};
      attachments.push({
        ...(uploaded.attachmentId ? { attachmentId: String(uploaded.attachmentId) } : {}),
        ...(uploaded.url ? { url: String(uploaded.url) } : {}),
        filename: uploaded.filename || filename,
        mime: uploaded.mime || 'image/jpeg',
        size: uploaded.size !== null && uploaded.size !== undefined && Number.isFinite(Number(uploaded.size))
          ? Number(uploaded.size)
          : frame.size,
      });
      firstUpload ??= uploadRes.data;
    }
    const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
    let turnResult = null;
    if (prompt && cleanAuthHeader) {
      const turnRes = await postJson(
        `/api/sessions/${encodeURIComponent(targetSessionId)}/turns`,
        { prompt, attachments },
        { useMemberAuth: true },
      );
      turnResult = { ok: turnRes.ok, status: turnRes.status, data: turnRes.data };
    }
    return {
      ok: true,
      sessionId: targetSessionId,
      memberId: targetMemberId,
      filename: attachments[0].filename,
      size: frames[0].size,
      capturedAt: frames[0].capturedAt,
      frameCount: frames.length,
      attachment: firstUpload,
      attachments,
      turnPosted: Boolean(turnResult?.ok),
      ...(turnResult ? { turn: turnResult } : {}),
      ...(prompt && !cleanAuthHeader ? { turnSkipped: 'member_auth_required' } : {}),
    };
  }

  async function executeCommand(cmd) {
    const type = String(cmd?.type || cmd?.action || '').trim();
    const payload = cmd?.payload && typeof cmd.payload === 'object' && !Array.isArray(cmd.payload) ? cmd.payload : {};
    try {
      if (type === 'bind_session') {
        const nextSessionId = sanitizeSessionId(payload.sessionId);
        if (!nextSessionId) return { ok: false, error: 'Invalid sessionId.' };
        if (activeSessionId !== nextSessionId) server.disconnect();
        activeSessionId = nextSessionId;
        return { ok: true, sessionId: activeSessionId };
      }
      if (type === 'get_diagnostics') return { ok: true, stream: server.status() };
      if (type === 'stream_control') {
        if (payload.action === 'start') await server.start(payload);
        else if (payload.action === 'stop') await server.stop();
        else if (payload.action !== 'status') return { ok: false, error: 'Invalid stream_control action.' };
        return { ok: true, stream: server.status() };
      }
      if (type === 'privacy_mode') {
        await server.setPrivacy(payload.enabled);
        if (payload.enabled === true && resolvedPtz) await resolvedPtz.stop().catch(() => {});
        return { ok: true, stream: server.status() };
      }
      if (type === 'ptz_control') {
        if (!resolvedPtz) return { ok: false, error: 'Camera PTZ control is not configured.' };
        if (server.status().privacyMode) return { ok: false, error: 'Camera privacy mode is enabled.' };
        const data = await resolvedPtz.execute(payload, { signal: lifetime.signal });
        return { ok: true, data };
      }
      if (type === 'capture_photo') return await handleCapturePhoto(payload, cmd);
      return { ok: false, error: 'Unknown camera command.' };
    } catch (err) {
      const error = type === 'capture_photo' && sourceType === 'rtsp'
        ? 'Network camera capture failed.'
        : type === 'ptz_control'
          ? 'Camera PTZ control failed.'
          : err?.message || String(err);
      return { ok: false, error };
    }
  }

  function scheduleNextBeat() {
    if (!running || stopped) return;
    if (timer) { clearTimeout(timer); timer = null; }
    const waitMs = Date.now() < activeUntil ? Math.min(resolvedIntervalMs, 350) : resolvedIntervalMs;
    timer = setTimeout(() => {
      timer = null;
      if (running && !stopped) void beat();
    }, waitMs);
  }

  async function beat({ isFollowup = false } = {}) {
    if (!configured) return { ok: false, skipped: true, reason: 'not_configured' };
    if (stopped) return { ok: false, skipped: true, reason: 'stopped' };
    if (inFlight) {
      wakeRequested = true;
      return { ok: false, skipped: true, reason: 'in_flight' };
    }
    inFlight = true;
    if (timer) { clearTimeout(timer); timer = null; }

    try {
      if (autoStart) {
        autoStart = false;
        try {
          await server.start();
        } catch (err) {
          logger.warn?.(`[camera-device] ${err.message}`);
        }
      }
      const state = server.status();
      const mode = /^rtsps?:\/\//i.test(resolvedSource) ? 'rtsp' : 'uvc';
      const commandResults = pendingCommandResults.slice(0, 8);
      const body = {
        deviceId: resolvedDeviceId,
        displayName: resolvedDisplayName,
        kind: 'camera',
        supportedCommands: supportedCommands,
        version: VERSION,
        protocol: maxClientProtocol,
        startedAt,
        health: {
          uptimeS: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
          freeMemBytes: os.freemem(),
          rssBytes: process.memoryUsage().rss,
          sourceType,
          streaming: state.streaming,
          privacyMode: state.privacyMode,
          streamFps: state.fps,
          streamResolution: state.resolution,
          streamClients: state.clients,
          streamPort: server.port,
          streamPath: '/stream.mjpeg',
          ptzSupported: Boolean(resolvedPtz),
        },
        connectedHardware: [{
          id: sourceType === 'rtsp' ? 'network-camera' : resolvedSource || 'default-camera',
          mode,
          listening: false,
          lastSeenAt: new Date().toISOString(),
        }],
        activeSession: activeSessionId ? { sessionId: activeSessionId, alias: '' } : null,
        ...(commandResults.length > 0 ? { commandResults } : {}),
      };

      const res = await postJson('/api/devices/heartbeat', body);
      if (!res.ok || res.data?.ok !== true) {
        logger.warn?.(`[camera-device] heartbeat not acknowledged (HTTP ${res.status})`);
        return { ok: false, status: res.status };
      }
      if (commandResults.length > 0) {
        pendingCommandResults = pendingCommandResults.slice(commandResults.length);
      }

      const srvProto = Number(res.data?.negotiatedProtocol ?? res.data?.protocol);
      negotiatedProtocol = Number.isInteger(srvProto) && srvProto >= 1
        ? Math.min(srvProto, maxClientProtocol)
        : 1;

      const commands = Array.isArray(res.data?.commands) ? res.data.commands : [];
      // Do not start a burst ahead of a privacy request already delivered in this batch.
      const privacyIndex = commands.findLastIndex(cmd => (cmd?.type || cmd?.action) === 'privacy_mode' && cmd.payload?.enabled === true);
      if (privacyIndex >= 0) {
        await server.setPrivacy(true);
        if (resolvedPtz) await resolvedPtz.stop().catch(() => {});
      }
      const results = [];
      for (const [index, cmd] of commands.entries()) {
        if (stopped) break;
        const commandId = String(cmd?.commandId || cmd?.id || '').trim();
        const action = String(cmd?.type || cmd?.action || '').trim();
        const trace = {
          commandId: /^cmd_[a-f0-9]{16}$/.test(commandId) ? commandId : '',
          action: supportedCommands.includes(action) ? action : 'unknown',
        };
        logger.info?.({ event: 'camera.command.received', ...trace, at: new Date().toISOString() });
        const result = index < privacyIndex && action === 'privacy_mode' && cmd.payload?.enabled === false
          ? { ok: false, error: 'Superseded by privacy mode.' } : await executeCommand(cmd);
        const entry = { event: 'camera.command.completed', ...trace, ok: result?.ok !== false,
          errorCode: result?.ok === false ? 'CAMERA_COMMAND_FAILED' : '', at: new Date().toISOString() };
        if (entry.ok) logger.info?.(entry);
        else logger.warn?.(entry);
        results.push({ id: commandId || null, type: action, result });
        if (commandId) {
          pendingCommandResults.push({
            commandId,
            action,
            ok: entry.ok,
            ...(!entry.ok && { errorCode: entry.errorCode }),
            ...(result?.stream ? { stream: result.stream } : {}),
            ...(result?.data ? { data: result.data } : {}),
            ...(result?.error ? { error: String(result.error).slice(0, 240) } : {}),
            ...(result?.sessionId ? { sessionId: String(result.sessionId) } : {}),
            ...(Number.isFinite(Number(result?.frameCount)) ? { frameCount: Number(result.frameCount) } : {}),
            ...(Array.isArray(result?.attachments) && result.attachments.length > 0 ? { attachments: result.attachments } : {}),
            ...(typeof result?.turnPosted === 'boolean' ? { turnPosted: result.turnPosted } : {}),
            completedAt: new Date().toISOString(),
          });
          if (pendingCommandResults.length > MAX_PENDING_COMMAND_RESULTS) {
            logger.warn?.('[camera-device] command result queue full; dropping oldest receipt');
            pendingCommandResults = pendingCommandResults.slice(-MAX_PENDING_COMMAND_RESULTS);
          }
        }
      }
      if (commands.length > 0) activeUntil = Date.now() + 5000;
      return { ok: true, executedCount: results.length, results };
    } catch (err) {
      logger.warn?.(`[camera-device] heartbeat error: ${err?.message || err}`);
      return { ok: false, error: err?.message || String(err) };
    } finally {
      inFlight = false;
      const shouldFlush = !stopped && running && ((!isFollowup && pendingCommandResults.length > 0) || wakeRequested);
      wakeRequested = false;
      if (shouldFlush) {
        queueMicrotask(() => {
          if (!stopped && running) void beat({ isFollowup: pendingCommandResults.length > 0 && !isFollowup });
        });
      } else if (running && !stopped) {
        scheduleNextBeat();
      }
    }
  }

  function start() {
    if (!configured || running) return false;
    stopped = false;
    running = true;
    if (lifetime.signal.aborted) lifetime = new AbortController();
    void beat();
    if (pubsubWakeup && WebSocketImpl) {
      stopWakeup = startPubsubWakeup({
        hubUrl: baseUrl,
        headers: { 'Content-Type': 'application/json', 'X-Hub-Host-Token': cleanHostToken },
        deviceId: resolvedDeviceId,
        fetchImpl,
        WebSocketImpl,
        wake: () => { if (running && !stopped) void beat(); },
        logger,
      });
    }
    return true;
  }

  async function stop() {
    stopped = true;
    running = false;
    wakeRequested = false;
    stopWakeup?.();
    stopWakeup = null;
    lifetime.abort();
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (resolvedPtz) await resolvedPtz.stop().catch(() => {});
    return server.stop();
  }

  return {
    beat,
    start,
    stop,
    getState: () => ({
      deviceId: resolvedDeviceId,
      displayName: resolvedDisplayName,
      source: resolvedSource,
      resolution: resolvedResolution,
      activeSessionId,
      streamPort: server.port,
      stream: server.status(),
      ptzSupported: Boolean(resolvedPtz),
      configured,
    }),
  };
}

const isMain = Boolean(process.argv[1])
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const config = loadCameraConfig(process.env);
  if (!config.hubUrl || !config.hostToken) {
    console.error('[camera-device] HUB_URL and HUB_HOST_TOKEN are required.');
    process.exit(1);
  }
  const client = createCameraDeviceClient(config);
  client.start();
  console.log('[camera-device] started');
  const shutdown = async () => {
    await client.stop();
    process.exitCode = 0;
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
