import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { captureFrames, captureSingleFrame, validateWarmupFrames } from './capture.mjs';

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;
const VERSION = '0.1.0';
const MAX_PENDING_COMMAND_RESULTS = 16;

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

  let activeSessionId = sanitizeSessionId(defaultSessionId);
  const maxClientProtocol = String(process.env.HUB_PROTOCOL_VERSION || '').trim() === '1' ? 1 : 2;
  let negotiatedProtocol = 1;
  let timer = null;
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
        signal: controller.signal,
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
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data };
    } finally {
      clearTimeout(abortTimer);
    }
  }

  async function handleCapturePhoto(payload, cmd = null) {
    const requestedSession = payload.sessionId !== undefined ? sanitizeSessionId(payload.sessionId) : '';
    const targetSessionId = requestedSession || activeSessionId;
    if (!targetSessionId) return { ok: false, error: 'No session bound for capture_photo.' };

    const targetMemberId = sanitizeSessionId(payload.memberId || cmd?.requestedBy || cleanDefaultMemberId);
    if (!targetMemberId) return { ok: false, error: 'memberId is required for host attachment upload.' };

    const frames = await captureFrames({
      maxFrames: payload.maxFrames,
      source: resolvedSource,
      platform,
      resolution: String(payload.resolution || '').trim() || resolvedResolution,
      warmupFrames,
      timeoutMs: resolvedTimeoutMs,
    }, { captureFrame });
    const fallbackName = `camera-${resolvedDeviceId.replace(/[^a-zA-Z0-9_-]/g, '-')}-${Date.now()}.jpg`;
    const baseFilename = sanitizeFilename(payload.filename, fallbackName);
    const uploadPath = `/api/sessions/${encodeURIComponent(targetSessionId)}/attachments`;

    const attachments = [];
    let firstUpload = null;
    for (const [index, frame] of frames.entries()) {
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
        activeSessionId = nextSessionId;
        return { ok: true, sessionId: activeSessionId };
      }
      if (type === 'capture_photo') return await handleCapturePhoto(payload, cmd);
      logger.warn?.(`[camera-device] ignoring unknown command: ${type || '(empty)'}`);
      return { ok: false, error: `Unknown command: ${type}` };
    } catch (err) {
      logger.warn?.(`[camera-device] command ${type || '(unknown)'} failed: ${err?.message || err}`);
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async function beat({ isFollowup = false } = {}) {
    if (!configured) return { ok: false, skipped: true, reason: 'not_configured' };
    if (inFlight) return { ok: false, skipped: true, reason: 'in_flight' };
    inFlight = true;

    try {
      const mode = /^rtsps?:\/\//i.test(resolvedSource) ? 'rtsp' : 'uvc';
      const commandResults = pendingCommandResults.slice(0, 8);
      const body = {
        deviceId: resolvedDeviceId,
        displayName: resolvedDisplayName,
        kind: 'camera',
        version: VERSION,
        protocol: maxClientProtocol,
        startedAt,
        health: {
          uptimeS: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
          freeMemBytes: os.freemem(),
          rssBytes: process.memoryUsage().rss,
          sourceType,
        },
        connectedHardware: [{
          id: resolvedSource || 'default-camera',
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
      const results = [];
      for (const cmd of commands) {
        if (stopped) break;
        const commandId = String(cmd?.commandId || cmd?.id || '').trim();
        const action = String(cmd?.type || cmd?.action || '').trim();
        const result = await executeCommand(cmd);
        results.push({ id: commandId || null, type: action, result });
        if (commandId) {
          pendingCommandResults.push({
            commandId,
            action,
            ok: result?.ok !== false,
            ...(result?.error ? { error: String(result.error).slice(0, 240) } : {}),
            ...(result?.sessionId ? { sessionId: String(result.sessionId) } : {}),
            ...(Number.isFinite(Number(result?.frameCount)) ? { frameCount: Number(result.frameCount) } : {}),
            ...(Array.isArray(result?.attachments) && result.attachments.length > 0 ? { attachments: result.attachments } : {}),
            ...(typeof result?.turnPosted === 'boolean' ? { turnPosted: result.turnPosted } : {}),
            completedAt: new Date().toISOString(),
          });
          if (pendingCommandResults.length > MAX_PENDING_COMMAND_RESULTS) {
            logger.warn?.(`[camera-device] command result queue full; dropping ${pendingCommandResults[0].commandId}`);
            pendingCommandResults = pendingCommandResults.slice(-MAX_PENDING_COMMAND_RESULTS);
          }
        }
      }
      return { ok: true, executedCount: results.length, results };
    } catch (err) {
      logger.warn?.(`[camera-device] heartbeat error: ${err?.message || err}`);
      return { ok: false, error: err?.message || String(err) };
    } finally {
      inFlight = false;
      if (!stopped && timer && !isFollowup && pendingCommandResults.length > 0) {
        queueMicrotask(() => {
          if (!stopped && pendingCommandResults.length > 0) void beat({ isFollowup: true });
        });
      }
    }
  }

  function start() {
    if (!configured || timer) return false;
    stopped = false;
    void beat();
    timer = setInterval(() => {
      if (!stopped) void beat();
    }, resolvedIntervalMs);
    return true;
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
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
  console.log(`[camera-device] started deviceId=${config.deviceId} source=${config.source || 'default'}`);
  const shutdown = () => {
    client.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
