import fs from 'node:fs';
import path from 'node:path';

export const STAGE_KINDS = Object.freeze(['idle', 'subtitle', 'video', 'image', 'markdown', 'werewolf', 'camera', 'homework', 'music']);
export const STAGE_CONTROLS = Object.freeze(['pause', 'resume', 'mute', 'unmute', 'clear', 'camera_on', 'camera_off']);
const DEFAULT_WEREWOLF_OFFLINE_NOTICE = '小机器人当前已离线，正等待重连后继续轮到你的行动（也可直接点击下方按钮操作）';

const SAFE_MEDIA_FILENAME_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const STAGE_MEDIA_PREFIX = '/stage/media/';

const MEDIA_MIME_TYPES = Object.freeze({
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
});

const VOICE_CONTROL_RULES = [
  { action: 'camera_on', re: /(?:打开摄像头|开启摄像头|打开监控|开启监控|副屏看画面|看实时画面|看看摄像头|\bopen\s+camera\b|\bstart\s+camera\b)/i },
  { action: 'camera_off', re: /(?:关闭摄像头|关掉摄像头|关闭监控|关掉监控|退出摄像头|关闭画面|\bclose\s+camera\b|\bstop\s+camera\b)/i },
  { action: 'pause', re: /(?:暂停视频|暂停播放|\bpause\s+video\b)/i },
  { action: 'resume', re: /(?:继续播放|恢复播放|\bresume\s+video\b)/i },
  { action: 'unmute', re: /(?:取消静音|打开声音|\bunmute\s+stage\b)/i },
  { action: 'mute', re: /(?:副屏静音|静音视频|\bmute\s+stage\b)/i },
  { action: 'clear', re: /(?:关闭视频|清屏|返回待机|\bclear\s+stage\b)/i },
];

function isSafeFilename(name) {
  return typeof name === 'string' && SAFE_MEDIA_FILENAME_RE.test(name) && name !== '.' && name !== '..' && !name.includes('..');
}

export function isSafeStageMediaUrl(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\\') || trimmed.startsWith('//')) return false;
  if (/^\/stage\/camera-feed\/[a-f0-9]{48}\.mjpeg$/.test(trimmed)) return true;
  if (trimmed.startsWith(STAGE_MEDIA_PREFIX)) return isSafeFilename(trimmed.slice(STAGE_MEDIA_PREFIX.length));
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function parseStageVoiceControl(transcript) {
  const clean = String(transcript || '').trim();
  if (!clean) return { matched: false };
  for (const rule of VOICE_CONTROL_RULES) {
    if (rule.re.test(clean)) return { matched: true, action: rule.action };
  }
  return { matched: false };
}

/**
 * Project a spoiler-free public Werewolf view for the secondary screen.
 * ANTI-SPOILER INVARIANT: Never exposes wolf_private, role_private, god_log,
 * or seat roles while game.phase !== 'finished'.
 */
export function projectWerewolfStageView(
  game,
  { speakingSeatNumber = 0, speakingAuthor = '', subtitle = '', emotion = 'neutral', offlineNotice = '' } = {},
) {
  if (!game || typeof game !== 'object') return null;
  const isFinished = game.phase === 'finished';
  const mySeatId = String(game.mySeatId || '');

  const seats = (Array.isArray(game.seats) ? game.seats : []).map((seat) => {
    const seatId = String(seat?.seatId || '');
    const seatNumber = Number(seat?.seatNumber || 0) || 0;
    const alive = seat?.alive !== undefined
      ? Boolean(seat.alive)
      : seat?.isAlive !== undefined ? Boolean(seat.isAlive) : seat?.eliminatedRound == null;
    const projected = {
      seatId,
      seatNumber,
      label: String(seat?.label || seat?.name || (seatNumber ? `${seatNumber}号` : '')),
      alive,
      eliminatedRound: seat?.eliminatedRound ?? null,
      isMe: Boolean(seat?.isMe || (mySeatId && seatId === mySeatId)),
    };
    if (isFinished && seat?.role != null) projected.role = String(seat.role);
    return projected;
  });

  const rawAllowed = game.allowedActions;
  const allowedActions = rawAllowed && typeof rawAllowed === 'object'
    ? {
        action: String(rawAllowed.action || ''),
        validTargets: (Array.isArray(rawAllowed.validTargets) ? rawAllowed.validTargets : []).map((t) => {
          const seatNumber = Number(t?.seatNumber || 0) || 0;
          return {
            seatId: String(t?.seatId || ''),
            seatNumber,
            label: String(t?.label || t?.name || (seatNumber ? `${seatNumber}号` : '')),
          };
        }),
        canSave: Boolean(rawAllowed.canSave),
        canPoison: Boolean(rawAllowed.canPoison),
        canSkip: Boolean(rawAllowed.canSkip),
      }
    : null;

  const publicEntries = (Array.isArray(game?.channels?.public) ? game.channels.public : [])
    .slice(-6)
    .map((e) => ({
      id: String(e?.id || ''),
      kind: String(e?.kind || ''),
      seatId: String(e?.seatId || ''),
      text: String(e?.text || ''),
    }));

  return {
    gameId: String(game.gameId || ''),
    phase: String(game.phase || ''),
    round: Number(game.round || 0) || 0,
    revision: Number(game.revision || 0) || 0,
    paused: Boolean(game.paused),
    isHumanTurn: Boolean(game.isHumanTurn),
    mySeatId,
    seats,
    allowedActions,
    speakingSeatNumber: Number(speakingSeatNumber || 0) || 0,
    speakingAuthor: String(speakingAuthor || ''),
    subtitle: String(subtitle || ''),
    emotion: String(emotion || 'neutral'),
    offlineNotice: String(offlineNotice || ''),
    publicEntries,
  };
}

function sendError(res, statusCode, message) {
  const body = JSON.stringify({ ok: false, error: message });
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function parseByteRange(rangeHeader, fileSize) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader || '').trim());
  if (!match || (!match[1] && !match[2])) return { invalid: true };
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : fileSize - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= fileSize) {
    return { invalid: true };
  }
  return { invalid: false, start, end: Math.min(end, fileSize - 1) };
}

function sanitizeHomeworkState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const copy = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (typeof value === 'function' || typeof value === 'symbol' || value === undefined) continue;
    if (key === 'postureHistory' && Array.isArray(value)) {
      copy.postureHistory = value.slice(-24).map((item) => {
        if (typeof item === 'string') return { status: item };
        if (!item || typeof item !== 'object') return { status: '' };
        const entry = { status: String(item.status || '') };
        if (item.ts !== undefined) entry.ts = Number(item.ts) || 0;
        if (item.at !== undefined) entry.at = String(item.at || '');
        return entry;
      });
    } else if (Array.isArray(value)) {
      copy[key] = value.slice(0, 32).filter((v) => v === null || ['string', 'number', 'boolean'].includes(typeof v));
    } else if (value && typeof value === 'object') {
      const nested = {};
      for (const [nk, nv] of Object.entries(value)) {
        if (nk === '__proto__' || nk === 'constructor' || nk === 'prototype') continue;
        if (nv === null || ['string', 'number', 'boolean'].includes(typeof nv)) nested[nk] = nv;
      }
      copy[key] = nested;
    } else {
      copy[key] = value;
    }
  }
  return copy;
}

export function createStageHub({ mediaDir = '', now = () => Date.now() } = {}) {
  const clients = new Set();
  let preview;
  function revokePreview() {
    clearTimeout(preview?.timer);
    if (preview?.onRevoke) state.url = '';
    preview?.onRevoke?.();
    preview = undefined;
  }
  const resolvedMediaDir = mediaDir ? path.resolve(String(mediaDir)) : '';

  const state = {
    kind: 'idle',
    title: '',
    text: '',
    url: '',
    autoplay: true,
    muted: true,
    paused: false,
    subtitle: { author: '', text: '', emotion: 'neutral', seatNumber: 0 },
    werewolf: null,
    homework: null,
    music: null,
    visionWatch: null,
    session: null,
    hardware: { connected: false, reachable: null, lastSeenAt: '' },
    camera: { streaming: false, active: false, viewers: 0, fps: 0, lastFrameAt: '' },
    updatedAt: now(),
  };

  function getState() {
    return {
      ...state,
      subtitle: { ...state.subtitle },
      werewolf: state.werewolf ? { ...state.werewolf } : null,
      homework: state.homework ? {
        ...state.homework,
        ...(Array.isArray(state.homework.postureHistory)
          ? { postureHistory: state.homework.postureHistory.map((item) => ({ ...item })) }
          : {}),
      } : null,
      music: state.music ? { ...state.music, track: state.music.track ? { ...state.music.track } : null } : null,
      session: state.session && typeof state.session === 'object' ? { ...state.session } : state.session,
      hardware: { ...state.hardware },
      camera: { ...state.camera },
      visionWatch: state.visionWatch ? { ...state.visionWatch } : null,
      connectedClients: clients.size,
    };
  }

  function broadcast(payload) {
    for (const conn of Array.from(clients)) {
      if (!conn || conn.readyState !== 'open' || typeof conn.sendJson !== 'function') {
        clients.delete(conn);
        continue;
      }
      try {
        conn.sendJson(payload);
      } catch {
        clients.delete(conn);
      }
    }
    if (!clients.size && preview?.onRevoke) control({ action: 'clear' });
  }

  function attachClient(conn) {
    if (!conn) return;
    clients.add(conn);
    const detach = () => {
      clients.delete(conn);
      if (!clients.size && preview?.onRevoke) control({ action: 'clear' });
    };
    conn.on?.('close', detach);
    conn.on?.('error', detach);
    if (conn.readyState === 'open' && typeof conn.sendJson === 'function') {
      try { conn.sendJson({ type: 'stage.state', state: getState() }); } catch { clients.delete(conn); }
    }
  }

  function armPreview(temporary, kind, url, durationSec) {
    clearTimeout(temporary.timer);
    temporary.timer = setTimeout(() => {
      if (preview !== temporary) return;
      if (state.kind === kind && state.url === url) control({ action: 'clear' });
      else revokePreview();
    }, durationSec * 1000);
    temporary.timer.unref();
  }

  function extendPreview(url, durationSec) {
    if (!preview || state.url !== url || !Number.isInteger(durationSec) || durationSec <= 0) return false;
    armPreview(preview, state.kind, url, durationSec);
    return true;
  }

  function show({ kind, url = '', title = '', text = '', autoplay = true, muted = false } = {}, temporary) {
    if (!STAGE_KINDS.includes(kind)) return { ok: false, error: `Unsupported stage kind: ${String(kind)}` };
    if ((kind === 'video' || kind === 'image') && !isSafeStageMediaUrl(url)) {
      return { ok: false, error: 'Unsafe or invalid stage media URL' };
    }
    revokePreview();
    if (temporary) {
      preview = temporary;
      armPreview(temporary, kind, url, temporary.durationSec);
    }
    Object.assign(state, {
      kind, url: String(url || '').trim(), title: String(title || ''), text: String(text || ''),
      autoplay: Boolean(autoplay), muted: Boolean(muted), paused: false, updatedAt: now(),
    });
    const snapshot = getState();
    broadcast({ type: 'stage.state', state: snapshot });
    return { ok: true, state: snapshot };
  }

  function control({ action } = {}) {
    if (!STAGE_CONTROLS.includes(action)) return { ok: false, error: `Unsupported stage control: ${String(action)}` };
    if (action === 'camera_on') {
      revokePreview();
      Object.assign(state, { kind: 'camera', url: '/stage/camera.mjpeg', title: '小机器人实时画面', text: '', paused: false, updatedAt: now() });
      const snapshot = getState();
      broadcast({ type: 'stage.state', state: snapshot });
      return { ok: true, action, state: snapshot };
    }
    if (action === 'camera_off') {
      if (state.kind === 'camera') {
        Object.assign(state, { kind: 'idle', url: '', title: '', text: '', paused: false, updatedAt: now() });
      }
      const snapshot = getState();
      broadcast({ type: 'stage.state', state: snapshot });
      return { ok: true, action, state: snapshot };
    }
    if (action === 'clear') {
      revokePreview();
      Object.assign(state, { kind: 'idle', url: '', title: '', text: '', paused: false, updatedAt: now() });
      const snapshot = getState();
      broadcast({ type: 'stage.state', state: snapshot });
      return { ok: true, action, state: snapshot };
    }
    if (action === 'pause') state.paused = true;
    else if (action === 'resume') state.paused = false;
    else if (action === 'mute') state.muted = true;
    else if (action === 'unmute') state.muted = false;
    state.updatedAt = now();
    const snapshot = getState();
    broadcast({ type: 'stage.control', action, state: snapshot });
    return { ok: true, action, state: snapshot };
  }

  let subtitleOwner = null;
  function updateSubtitle(
    { author = '', text = '', emotion = 'neutral', seatNumber = 0, session = null } = {},
    { transientOwner = null } = {},
  ) {
    // A late clear must not replace a newer speaker or another device's subtitle.
    if (transientOwner && !text && subtitleOwner !== transientOwner) return { ok: true, state: getState() };
    subtitleOwner = text ? transientOwner : null;
    const nextSubtitle = {
      author: String(author || ''), text: String(text || ''),
      emotion: String(emotion || 'neutral'), seatNumber: Number(seatNumber || 0) || 0,
    };
    state.subtitle = nextSubtitle;
    if (session !== null && session !== undefined) state.session = session;
    const finishedGame = state.kind === 'werewolf' && (!state.werewolf || state.werewolf.phase === 'finished');
    if (transientOwner && !nextSubtitle.text && state.kind === 'subtitle') state.kind = 'idle';
    if ((state.kind === 'idle' || (!transientOwner && finishedGame)) && nextSubtitle.text) {
      if (state.kind === 'werewolf') state.werewolf = null;
      state.kind = 'subtitle';
    }
    state.updatedAt = now();
    const snapshot = getState();
    broadcast({ type: 'stage.subtitle', subtitle: { ...nextSubtitle }, state: snapshot });
    return { ok: true, state: snapshot };
  }

  function updateWerewolf(game, speakerInfo = {}) {
    if (!game) {
      state.werewolf = null;
      if (state.kind === 'werewolf') state.kind = 'idle';
      state.updatedAt = now();
      const snapshot = getState();
      broadcast({ type: 'stage.state', state: snapshot });
      return { ok: true, state: snapshot };
    }
    const autoOfflineNotice = game.isHumanTurn && game.phase !== 'finished' && state.hardware.connected !== true
      ? DEFAULT_WEREWOLF_OFFLINE_NOTICE
      : '';
    const effectiveNotice = speakerInfo && Object.prototype.hasOwnProperty.call(speakerInfo, 'offlineNotice')
      ? String(speakerInfo.offlineNotice || '')
      : autoOfflineNotice;
    const projected = projectWerewolfStageView(game, { ...speakerInfo, offlineNotice: effectiveNotice });
    state.werewolf = projected;
    if (preview?.onRevoke) revokePreview();
    state.kind = 'werewolf';
    if (speakerInfo?.subtitle) {
      subtitleOwner = null;
      state.subtitle = {
        author: String(speakerInfo.speakingAuthor || ''), text: String(speakerInfo.subtitle),
        emotion: String(speakerInfo.emotion || 'neutral'), seatNumber: Number(speakerInfo.speakingSeatNumber || 0) || 0,
      };
    }
    state.updatedAt = now();
    const snapshot = getState();
    broadcast({ type: 'stage.werewolf', werewolf: { ...projected }, state: snapshot });
    return { ok: true, state: snapshot };
  }

  function updateHomework(homeworkState) {
    if (
      !homeworkState
      || typeof homeworkState !== 'object'
      || Array.isArray(homeworkState)
      || homeworkState.active === false
      || homeworkState.phase === 'idle'
    ) {
      state.homework = null;
      if (state.kind === 'homework') state.kind = 'idle';
      state.updatedAt = now();
      const snapshot = getState();
      broadcast({ type: 'stage.state', state: snapshot });
      return { ok: true, state: snapshot };
    }
    state.homework = sanitizeHomeworkState(homeworkState);
    if (preview?.onRevoke) revokePreview();
    state.kind = 'homework';
    state.updatedAt = now();
    const snapshot = getState();
    broadcast({ type: 'stage.homework', homework: snapshot.homework ? { ...snapshot.homework } : null, state: snapshot });
    return { ok: true, state: snapshot };
  }

  function serveMediaFile(filename, req, res) {
    if (preview?.data && filename === preview.filename && state.kind === 'image' && state.url === STAGE_MEDIA_PREFIX + filename) {
      res.writeHead(200, { 'Content-Type': preview.mime, 'Content-Length': preview.data.length,
        'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
      return res.end(req.method === 'HEAD' ? undefined : preview.data);
    }
    if (!resolvedMediaDir) return sendError(res, 404, 'Stage media directory is not configured');
    if (!isSafeFilename(filename)) return sendError(res, 400, 'Invalid media filename');
    const contentType = MEDIA_MIME_TYPES[path.extname(filename).toLowerCase()];
    if (!contentType) return sendError(res, 403, 'Unsupported media file type');

    let realBaseDir;
    try { realBaseDir = fs.realpathSync(resolvedMediaDir); } catch { return sendError(res, 404, 'Stage media directory not found'); }
    const candidate = path.resolve(realBaseDir, filename);
    const prefix = realBaseDir.endsWith(path.sep) ? realBaseDir : `${realBaseDir}${path.sep}`;
    if (!candidate.startsWith(prefix)) return sendError(res, 403, 'Forbidden media path');

    let realFile;
    let stat;
    try {
      realFile = fs.realpathSync(candidate);
      if (!realFile.startsWith(prefix)) return sendError(res, 403, 'Forbidden media symlink target');
      stat = fs.statSync(realFile);
      if (!stat.isFile()) return sendError(res, 404, 'Media file not found');
    } catch { return sendError(res, 404, 'Media file not found'); }

    const baseHeaders = {
      'Content-Type': contentType, 'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
    };
    const isHead = String(req?.method || 'GET').toUpperCase() === 'HEAD';
    const rangeHeader = req?.headers?.range;

    const streamFile = (opts) => {
      const readStream = fs.createReadStream(realFile, opts);
      readStream.on('error', () => {
        if (!res.headersSent) sendError(res, 500, 'Failed to read media file');
        else if (!res.destroyed) res.destroy();
      });
      res.on('close', () => {
        if (!readStream.destroyed) readStream.destroy();
      });
      return readStream.pipe(res);
    };

    if (rangeHeader) {
      const parsed = parseByteRange(rangeHeader, stat.size);
      if (parsed.invalid) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      }
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${parsed.start}-${parsed.end}/${stat.size}`,
        'Content-Length': parsed.end - parsed.start + 1,
      });
      return isHead ? res.end() : streamFile({ start: parsed.start, end: parsed.end });
    }

    res.writeHead(200, { ...baseHeaders, 'Content-Length': stat.size });
    return isHead ? res.end() : streamFile();
  }

  function updateHardwareStatus({ connected = false, reachable = null, lastSeenAt = '', connectionState,
    wifiRssi = state.hardware.wifiRssi ?? null, wifiSignal = state.hardware.wifiSignal ?? '',
    wifiUpdatedAt = state.hardware.wifiUpdatedAt ?? '',
  } = {}) {
    const nextConnected = Boolean(connected);
    const nextReachable = nextConnected ? true : (typeof reachable === 'boolean' ? reachable : null);
    const nextSeen = String(lastSeenAt || state.hardware.lastSeenAt || '');
    let werewolfNoticeChanged = false;
    if (state.kind === 'werewolf' && state.werewolf && state.werewolf.phase !== 'finished') {
      const nextNotice = !nextConnected && state.werewolf.isHumanTurn ? DEFAULT_WEREWOLF_OFFLINE_NOTICE : '';
      if (nextNotice !== String(state.werewolf.offlineNotice || '')) {
        state.werewolf = { ...state.werewolf, offlineNotice: nextNotice };
        werewolfNoticeChanged = true;
      }
    }
    const nextState = nextConnected ? 'online'
      : nextReachable === false || connectionState === 'offline' ? 'offline'
        : nextReachable === true || connectionState === 'reconnecting' ? 'reconnecting' : 'offline';
    const nextWifi = nextState !== 'offline' && typeof wifiUpdatedAt === 'string' && Number.isFinite(Date.parse(wifiUpdatedAt));
    const next = {
      connected: nextConnected, reachable: nextReachable, lastSeenAt: nextSeen, connectionState: nextState,
      wifiRssi: nextWifi && Number.isInteger(wifiRssi) && wifiRssi < 0 && wifiRssi >= -127 ? wifiRssi : null,
      wifiSignal: nextWifi && ['strong', 'medium', 'weak'].includes(wifiSignal) ? wifiSignal : '',
      wifiUpdatedAt: nextWifi ? wifiUpdatedAt : '',
    };
    const changed = werewolfNoticeChanged || Object.keys(next).some((key) => key !== 'lastSeenAt' && next[key] !== state.hardware[key]);
    state.hardware = next;
    if (!changed) return { ok: true, changed: false, state: getState() };
    state.updatedAt = now();
    const snapshot = getState();
    broadcast({ type: 'stage.hardware', hardware: { ...state.hardware }, state: snapshot });
    return { ok: true, changed: true, state: snapshot };
  }

  function updateCameraStatus(cam = {}) {
    const next = {
      streaming: Boolean(cam.streaming),
      active: Boolean(cam.active),
      viewers: Math.max(0, Math.round(Number(cam.viewers) || 0)),
      fps: Number.isFinite(Number(cam.fps)) ? Number(Number(cam.fps).toFixed(1)) : 0,
      lastFrameAt: String(cam.lastFrameAt || ''),
    };
    state.camera = next;
    state.updatedAt = now();
    const snapshot = getState();
    broadcast({ type: 'stage.camera', camera: { ...next }, state: snapshot });
    return { ok: true, state: snapshot };
  }

  function close() {
    revokePreview();
    for (const conn of Array.from(clients)) {
      try { conn?.close?.(1001, 'Stage shutting down'); } catch { /* ignore */ }
    }
    clients.clear();
  }

  function updateVisionWatch({ phase, endAt } = {}) {
    const watch = phase && phase !== 'idle' ? { phase, endAt } : null;
    if (state.visionWatch?.phase === watch?.phase && state.visionWatch?.endAt === watch?.endAt) return;
    state.visionWatch = watch;
    broadcast({ type: 'stage.vision_watch', visionWatch: watch });
  }

  function updateMusic(musicState) {
    if (!musicState || typeof musicState !== 'object' || !musicState.track || musicState.state === 'idle') {
      state.music = null;
      if (state.kind === 'music') state.kind = 'idle';
      state.updatedAt = now();
      const snapshot = getState();
      broadcast({ type: 'stage.state', state: snapshot });
      return { ok: true, state: snapshot };
    }
    const t = musicState.track;
    const projected = {
      state: String(musicState.state || 'playing'),
      positionMs: Math.max(0, Math.round(Number(musicState.positionMs) || 0)),
      updatedAt: now(),
      track: {
        kind: String(t.kind || 'url'),
        name: String(t.name || '').slice(0, 160),
        title: String(t.title || t.name || '').slice(0, 120),
        artists: String(t.artists || '').slice(0, 120),
        album: String(t.album || '').slice(0, 120),
        durationMs: Math.max(0, Math.round(Number(t.durationMs) || 0)),
        source: String(t.source || '').slice(0, 32),
        sourcePlatform: String(t.sourcePlatform || t.source || '').slice(0, 32),
      },
    };
    state.music = projected;
    if (state.kind !== 'werewolf' && state.kind !== 'homework' && state.kind !== 'camera') {
      if (preview?.onRevoke) revokePreview();
      state.kind = 'music';
    }
    state.updatedAt = now();
    const snapshot = getState();
    broadcast({ type: 'stage.music', music: { ...projected }, state: snapshot });
    return { ok: true, state: snapshot };
  }

  return { attachClient, getState, show, extendPreview, control, updateSubtitle, updateWerewolf, updateHomework, updateMusic, updateHardwareStatus, updateCameraStatus, updateVisionWatch, serveMediaFile, close };
}
