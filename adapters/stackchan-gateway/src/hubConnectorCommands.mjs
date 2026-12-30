export const CONNECTOR_COMMAND_ACTIONS = Object.freeze(new Set([
  'smart_home_status',
  'smart_home_list',
  'smart_home_control',
  'music_control',
  'netease_status',
  'netease_qr_start',
  'netease_qr_check',
  'netease_logout',
  'music_assistant_status',
  'music_assistant_players',
  'music_assistant_play',
  'music_assistant_control',
  'tv_play_video',
]));

function truncateText(value, maxLen = 200) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, maxLen);
}

function sanitizeSmartHomeSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const blockedDomains = Array.isArray(raw.blockedDomains)
    ? raw.blockedDomains.slice(0, 20).map((d) => truncateText(String(d || ''), 48).toLowerCase()).filter(Boolean)
    : [];
  const denyCount = Number(raw.denyKeywordsCount);
  return {
    configured: Boolean(raw.configured),
    enabled: Boolean(raw.enabled),
    baseUrl: typeof raw.baseUrl === 'string' && raw.baseUrl.trim() ? truncateText(raw.baseUrl, 240) : null,
    denyKeywordsCount: Number.isFinite(denyCount) && denyCount >= 0 ? Math.floor(denyCount) : 0,
    blockedDomains,
  };
}

function sanitizeNeteaseAuthSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    enabled: Boolean(raw.enabled),
    loggedIn: Boolean(raw.loggedIn),
    nickname: truncateText(String(raw.nickname || ''), 64),
    isVip: Boolean(raw.isVip),
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? truncateText(raw.updatedAt, 40) : null,
    expiresHint: truncateText(String(raw.expiresHint || ''), 120),
  };
}

function sanitizeMusicAssistantSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    configured: Boolean(raw.configured),
    enabled: Boolean(raw.enabled),
    baseUrl: typeof raw.baseUrl === 'string' && raw.baseUrl.trim() ? truncateText(raw.baseUrl, 240) : null,
  };
}

function sanitizeYtdlpSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    enabled: Boolean(raw.enabled),
    ...(typeof raw.available === 'boolean' ? { available: raw.available } : {}),
    bin: truncateText(String(raw.bin || ''), 120),
  };
}

export function buildConnectorDiagnosticsSnapshot(status) {
  const smartHome = sanitizeSmartHomeSummary(status?.smartHome);
  const netease = sanitizeNeteaseAuthSummary(status?.music?.netease);
  const musicAssistant = sanitizeMusicAssistantSummary(status?.musicAssistant);
  const ytdlp = sanitizeYtdlpSummary(status?.ytdlp || status?.music?.ytdlp);
  return {
    ...(smartHome ? { smartHome } : {}),
    ...(netease ? { netease } : {}),
    ...(musicAssistant ? { musicAssistant } : {}),
    ...(ytdlp ? { ytdlp } : {}),
  };
}

export async function executeConnectorCommand(type, payload, gateway) {
  switch (type) {
    case 'smart_home_status':
      return typeof gateway.smartHomeStatus === 'function'
        ? { ok: true, ...gateway.smartHomeStatus() }
        : { ok: false, error: 'Gateway does not support smartHomeStatus.' };
    case 'smart_home_list':
      return typeof gateway.smartHomeList === 'function'
        ? await gateway.smartHomeList(payload)
        : { ok: false, error: 'Gateway does not support smartHomeList.' };
    case 'smart_home_control':
      return typeof gateway.smartHomeControl === 'function'
        ? await gateway.smartHomeControl(payload)
        : { ok: false, error: 'Gateway does not support smartHomeControl.' };
    case 'music_control':
      return typeof gateway.musicControl === 'function'
        ? await gateway.musicControl(payload)
        : { ok: false, error: 'Gateway does not support musicControl.' };
    case 'netease_status':
      return typeof gateway.neteaseStatus === 'function'
        ? gateway.neteaseStatus()
        : { ok: false, error: 'Gateway does not support neteaseStatus.' };
    case 'netease_qr_start':
      return typeof gateway.neteaseQrStart === 'function'
        ? await gateway.neteaseQrStart()
        : { ok: false, error: 'Gateway does not support neteaseQrStart.' };
    case 'netease_qr_check':
      return typeof gateway.neteaseQrCheck === 'function'
        ? await gateway.neteaseQrCheck(payload)
        : { ok: false, error: 'Gateway does not support neteaseQrCheck.' };
    case 'netease_logout':
      return typeof gateway.neteaseLogout === 'function'
        ? gateway.neteaseLogout()
        : { ok: false, error: 'Gateway does not support neteaseLogout.' };
    case 'music_assistant_status':
      return typeof gateway.musicAssistantStatus === 'function'
        ? { ok: true, ...gateway.musicAssistantStatus() }
        : { ok: false, error: 'Gateway does not support musicAssistantStatus.' };
    case 'music_assistant_players':
      return typeof gateway.musicAssistantPlayers === 'function'
        ? await gateway.musicAssistantPlayers()
        : { ok: false, error: 'Gateway does not support musicAssistantPlayers.' };
    case 'music_assistant_play':
      return typeof gateway.musicAssistantPlay === 'function'
        ? await gateway.musicAssistantPlay(payload)
        : { ok: false, error: 'Gateway does not support musicAssistantPlay.' };
    case 'music_assistant_control':
      return typeof gateway.musicAssistantControl === 'function'
        ? await gateway.musicAssistantControl(payload)
        : { ok: false, error: 'Gateway does not support musicAssistantControl.' };
    case 'tv_play_video':
      return typeof gateway.tvPlayVideo === 'function'
        ? await gateway.tvPlayVideo(payload)
        : { ok: false, error: 'Gateway does not support tvPlayVideo.' };
    default:
      return null;
  }
}

export function projectConnectorCommandResult(action, result) {
  if (!CONNECTOR_COMMAND_ACTIONS.has(action) || !result || typeof result !== 'object') return {};
  if (action === 'smart_home_status') {
    const summary = sanitizeSmartHomeSummary(result);
    return summary || {};
  }
  if (action === 'smart_home_list') {
    const devices = Array.isArray(result.devices) ? result.devices.slice(0, 100) : [];
    return {
      count: typeof result.count === 'number' ? result.count : devices.length,
      devices,
    };
  }
  if (action === 'smart_home_control') {
    return {
      ...(result.code ? { code: String(result.code).slice(0, 64) } : {}),
      ...(result.entityId ? { entityId: String(result.entityId).slice(0, 120) } : {}),
      ...(result.name ? { name: String(result.name).slice(0, 120) } : {}),
      ...(result.domain ? { domain: String(result.domain).slice(0, 48) } : {}),
      ...(result.service ? { service: String(result.service).slice(0, 48) } : {}),
      ...(result.params && typeof result.params === 'object' && !Array.isArray(result.params) ? { params: result.params } : {}),
    };
  }
  if (action === 'music_control') {
    const netease = sanitizeNeteaseAuthSummary(result.netease);
    const ytdlp = sanitizeYtdlpSummary(result.ytdlp);
    return {
      ...(result.state ? { state: String(result.state).slice(0, 32) } : {}),
      ...(typeof result.active === 'boolean' ? { active: result.active } : {}),
      ...(typeof result.userPaused === 'boolean' ? { userPaused: result.userPaused } : {}),
      ...(typeof result.positionMs === 'number' ? { positionMs: result.positionMs } : {}),
      ...(typeof result.packetsSent === 'number' ? { packetsSent: result.packetsSent } : {}),
      ...(result.track !== undefined ? { track: result.track } : {}),
      ...(typeof result.trackIndex === 'number' ? { trackIndex: result.trackIndex } : {}),
      ...(Array.isArray(result.tracks) ? { tracks: result.tracks.slice(0, 100) } : {}),
      ...(result.lastError !== undefined ? { lastError: result.lastError ? String(result.lastError).slice(0, 200) : null } : {}),
      ...(netease ? { netease } : {}),
      ...(ytdlp ? { ytdlp } : {}),
    };
  }
  if (action === 'music_assistant_status') {
    return sanitizeMusicAssistantSummary(result) || {};
  }
  if (action === 'music_assistant_players') {
    const players = Array.isArray(result.players) ? result.players.slice(0, 30) : [];
    return { players };
  }
  if (action === 'music_assistant_play') {
    return {
      ...(result.playerId ? { playerId: truncateText(String(result.playerId), 120) } : {}),
      ...(result.playerName ? { playerName: truncateText(String(result.playerName), 120) } : {}),
      ...(result.trackName ? { trackName: truncateText(String(result.trackName), 160) } : {}),
      ...(result.uri ? { uri: truncateText(String(result.uri), 240) } : {}),
    };
  }
  if (action === 'music_assistant_control') {
    return {
      ...(result.playerId ? { playerId: truncateText(String(result.playerId), 120) } : {}),
      ...(result.action ? { action: truncateText(String(result.action), 32) } : {}),
    };
  }
  if (action === 'tv_play_video') {
    return {
      ...(result.route ? { route: truncateText(String(result.route), 16) } : {}),
      ...(result.entityId ? { entityId: truncateText(String(result.entityId), 120) } : {}),
      ...(result.title ? { title: truncateText(String(result.title), 160) } : {}),
      ...(result.app ? { app: truncateText(String(result.app), 32) } : {}),
      ...(result.fallbackFrom ? { fallbackFrom: truncateText(String(result.fallbackFrom), 240) } : {}),
      ...(result.hint ? { hint: truncateText(String(result.hint), 240) } : {}),
    };
  }
  if (action === 'netease_status' || action === 'netease_logout') {
    const auth = sanitizeNeteaseAuthSummary(result.auth);
    return auth ? { auth } : {};
  }
  if (action === 'netease_qr_start') {
    return {
      ...(result.key ? { key: String(result.key).slice(0, 128) } : {}),
      ...(typeof result.qrimg === 'string' && result.qrimg.startsWith('data:image/') ? { qrimg: result.qrimg.slice(0, 32768) } : {}),
      ...(typeof result.qrurl === 'string' ? { qrurl: result.qrurl.slice(0, 1024) } : {}),
    };
  }
  if (action === 'netease_qr_check') {
    const auth = sanitizeNeteaseAuthSummary(result.auth);
    return {
      ...(typeof result.code === 'number' ? { code: result.code } : {}),
      ...(result.status ? { status: String(result.status).slice(0, 32) } : {}),
      ...(result.message ? { message: String(result.message).slice(0, 200) } : {}),
      ...(auth ? { auth } : {}),
    };
  }
  return {};
}
