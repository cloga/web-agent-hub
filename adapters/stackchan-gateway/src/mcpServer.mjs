import { STACKCHAN_SCREEN } from './screenDuration.mjs';

const visionWatchInput = {
  quality: { type: 'integer', minimum: 15, maximum: 60, default: 45 },
  mode: { type: 'string', enum: ['local_only', 'hybrid', 'vlm'], default: 'hybrid' },
  goal: { type: 'string', maxLength: 200 },
};

export const MCP_TOOLS = Object.freeze([
  {
    name: 'robot.get_status',
    description: 'Get connected StackChan devices, active bound Hub sessionId, aliases, vision buffer stats, and speech status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'robot.reboot_device',
    description: 'Reboot only the StackChan ESP32 device to reconnect Wi-Fi or recover device state. Does not restart the host gateway or relay. Call only when the user explicitly requests a device reboot.',
    annotations: { destructiveHint: true, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string', description: 'Required when more than one device is connected.' },
        announce: { type: 'boolean', default: true, description: 'Play a spoken announcement before rebooting.' },
        reason: { type: 'string', description: 'Optional reason to record in diagnostics.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'robot.bind_session',
    description: 'Dynamically bind or switch the StackChan gateway target Web Agent Hub session at any time.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target Hub session ID or registered alias (e.g. s_xxx, chief, default).' },
        alias: { type: 'string', description: 'Optional alias name to register for this sessionId.' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'robot.speak',
    description: 'Proactively speak text on connected StackChan device(s) using TTS.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Spoken text to synthesize and play.' },
        emotion: { type: 'string', description: 'Optional avatar emotion (e.g. neutral, happy, thinking).' },
        style: { type: 'string', description: 'Optional Azure Speech SSML style.' },
        deviceId: { type: 'string', description: 'Optional specific deviceId to target.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'robot.show_image',
    description: 'Display a public image URL or current-session /api/attachments/member/id on StackChan. Keep the original link in chat; only claim success on confirmation.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      url: { type: 'string', maxLength: 2048 }, deviceId: { type: 'string' },
      durationSec: { type: 'integer', minimum: STACKCHAN_SCREEN.min, maximum: STACKCHAN_SCREEN.max, default: STACKCHAN_SCREEN.defaultSec },
      clear: { type: 'boolean' },
    } },
  },
  {
    name: 'robot.capture_photo',
    description: 'Sample recent keyframes from StackChan camera ring buffer (or trigger capture) and optionally upload/send to Hub.',
    inputSchema: {
      type: 'object',
      properties: {
        seconds: { type: 'number', description: 'Lookback window in seconds (default 15).' },
        maxFrames: { type: 'number', description: 'Maximum frames to sample (default 4).' },
        sessionId: { type: 'string', description: 'Optional per-call Hub sessionId/alias override.' },
        uploadToHub: { type: 'boolean', description: 'Upload sampled frames to Hub session.' },
        prompt: { type: 'string', description: 'Optional prompt to send as a Hub turn with the frames.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'robot.emote_move',
    description: 'Update StackChan avatar expression and pan/tilt servo angles.',
    inputSchema: {
      type: 'object',
      properties: {
        emotion: { type: 'string', description: 'Avatar expression name.' },
        pan: { type: 'number', description: 'Horizontal pan angle in degrees.' },
        tilt: { type: 'number', description: 'Vertical tilt angle in degrees.' },
        deviceId: { type: 'string', description: 'Optional specific deviceId to target.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'robot.bind_werewolf',
    description: 'Bind StackChan to an active Web Agent Hub Werewolf game for multi-voice public narration, seat pan-angle turning, and voice-driven human player turns.',
    inputSchema: {
      type: 'object',
      properties: {
        gameId: { type: 'string', description: 'Target Werewolf game ID (e.g. game_xxx).' },
        autoStep: { type: 'boolean', description: 'Automatically advance AI turns while polling.' },
        seedExisting: { type: 'boolean', description: 'Skip speaking timeline entries that already existed before binding.' },
        preferHubTts: { type: 'boolean', description: 'Prefer Hub /api/games/{gameId}/tts audio before falling back to local Azure Speech.' },
      },
      required: ['gameId'],
      additionalProperties: false,
    },
  },
  {
    name: 'robot.unbind_werewolf',
    description: 'Unbind StackChan from the current Werewolf game and stop game polling.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'robot.stage_show',
    description: 'Display media or content on the StackChan companion stage secondary screen (video, image, markdown, subtitle, or idle).',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: 'Stage content kind (video, image, markdown, subtitle, idle, or werewolf).' },
        url: { type: 'string', description: 'Media URL or /stage/media/<file> path for video/image.' },
        title: { type: 'string', description: 'Optional display title.' },
        text: { type: 'string', description: 'Optional text/markdown content or caption.' },
        autoplay: { type: 'boolean', description: 'Autoplay video when shown.' },
        muted: { type: 'boolean', description: 'Start video muted.' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'robot.stage_control',
    description: 'Control playback or state of the StackChan companion stage secondary screen (pause, resume, mute, unmute, clear).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'Control action name (pause, resume, mute, unmute, clear).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'robot.homework_start',
    description: 'Start StackChan Homework Companion mode with 3s posture calibration, Pomodoro focus/break timers, /stage companion view, and local ONNX/VLM focus coaching.',
    inputSchema: {
      type: 'object',
      properties: {
        focusMinutes: { type: 'number', description: 'Focus Pomodoro duration in minutes (5-60, default 25).' },
        breakMinutes: { type: 'number', description: 'Break duration in minutes (1-20, default 5).' },
        strictness: { type: 'string', description: 'Posture strictness: gentle, balanced, or strict.' },
        subject: { type: 'string', description: 'Optional homework subject label (e.g. 数学).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'robot.homework_status',
    description: 'Get current Homework Companion mode state (phase, remaining timer, stars, posture trend, reminders).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'robot.homework_control',
    description: 'Control active Homework Companion mode (pause, resume, break, calibrate, or stop with plain-text parent summary).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'Action: pause, resume, break, calibrate, or stop.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'robot.vision_watch_start',
    description: 'Explicitly start a bounded, visibly indicated silent camera watch. Hybrid and VLM modes can send individual frames for vision analysis; local_only does not.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      ...visionWatchInput,
      intervalSec: { type: 'integer', minimum: 5, maximum: 300, default: 10 },
      durationSec: { type: 'integer', minimum: 30, maximum: 1800, default: 600 },
      maxFrames: { type: 'integer', minimum: 1, maximum: 120, default: 60 },
      maxVlmCalls: { type: 'integer', minimum: 0, maximum: 60, default: 30 },
      minChangeScore: { type: 'number', minimum: 0, maximum: 1, default: 0.06 },
      vlmHeartbeatEvery: { type: 'integer', minimum: 1, maximum: 120, default: 6 },
      speakSummary: { type: 'boolean', default: true },
      postTextSummary: { type: 'boolean', default: false },
    } },
  },
  {
    name: 'robot.vision_watch_status',
    description: 'Read Vision Watch status, metrics and the latest text timeline.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'robot.vision_watch_control',
    description: 'Pause, resume, stop, read a report, or explicitly probe one frame. Set mode local_only for a probe without image transmission.',
    inputSchema: { type: 'object', required: ['action'], additionalProperties: false, properties: {
      ...visionWatchInput, action: { type: 'string', enum: ['pause', 'resume', 'stop', 'report', 'probe'] },
    } },
  },
  {
    name: 'music_control',
    description: 'Control music on StackChan (default) or a Home Assistant TV via DLNA or ADB. Choose output=tv or source=tv when specifying an app or Home Assistant player. A manualStepHint means playback is unconfirmed.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'Action: play, pause, resume, next, prev, stop, or status.' },
        query: { type: 'string', description: 'Optional song/artist search query.' },
        output: { type: 'string', enum: ['stackchan', 'tv'], description: 'Playback target; defaults to StackChan.' },
        source: { type: 'string', enum: ['auto', 'netease', 'ytdlp', 'bilibili', 'youtube', 'tv'], description: 'Use tv for native TV search or apps.' },
        speakerMode: { type: 'boolean', description: 'Set Xiaomi Home speaker mode; action=status changes mode without starting music.' },
        tvApp: { type: 'string', enum: ['xiaomi', 'qqmusic', 'netease_tv', 'kugou'], description: 'Native TV app or Xiaomi global search, using ADB.' },
        playerEntityId: { type: 'string', description: 'Optional Home Assistant DLNA player entity ID.' },
        adbEntityId: { type: 'string', description: 'Optional Home Assistant Android Debug Bridge player entity ID.' },
        songId: { type: 'number', description: 'Optional Netease Cloud Music numeric song ID.' },
        track: { type: 'string', description: 'Optional local track filename or relative path inside STACKCHAN_MUSIC_DIR.' },
        url: { type: 'string', description: 'Optional public HTTP(S) audio stream URL.' },
        index: { type: 'number', description: 'Optional 0-based playlist index.' },
        seekSec: { type: 'number', description: 'Optional starting position in seconds.' },
        deviceId: { type: 'string', description: 'Optional target StackChan deviceId.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'robot.doa_status',
    description: 'Get dual-mic DOA telemetry, gaze arbitration mode, summary accuracy/false-trigger metrics, and recent samples.',
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string', description: 'Optional target StackChan deviceId.' },
        probe: { type: 'boolean', description: 'Trigger a live self.robot.get_doa_status probe before returning.' },
        limit: { type: 'number', description: 'Maximum recent samples to return (default 50).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'robot.doa_control',
    description: 'Configure firmware dual-mic DOA tracking (enabled, invert, cooldownMs), switch gaze arbitrationMode (doa_then_visual, doa_only, visual_only), mark ground truth (left, center, right, tv_noise, family_chat), or reset telemetry.',
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string', description: 'Optional target StackChan deviceId.' },
        action: { type: 'string', description: 'Optional action: mark, reset, or probe.' },
        groundTruth: { type: 'string', description: 'Ground-truth label for action=mark: left, center, right, tv_noise, or family_chat.' },
        note: { type: 'string', description: 'Optional ephemeral operator note (not persisted to trace).' },
        arbitrationMode: { type: 'string', description: 'Gaze arbitration mode: doa_then_visual, doa_only, or visual_only.' },
        syncDeviceDoa: { type: 'boolean', description: 'Whether arbitrationMode change syncs firmware DOA enabled state (default true).' },
        enabled: { type: 'boolean', description: 'Enable or disable firmware dual-mic DOA tracking.' },
        invert: { type: 'boolean', description: 'Invert firmware DOA left/right polarity.' },
        cooldownMs: { type: 'number', description: 'Firmware DOA turn cooldown in milliseconds (300-30000).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'smart_home_list',
    description: 'List Xiaomi / Home Assistant smart-home devices and sensors (lights, climate, covers, fans, sensors). Marks protected/blocked devices so the agent knows which entities are restricted.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Optional HA domain filter (light, climate, cover, fan, switch, sensor, etc.).' },
        query: { type: 'string', description: 'Optional room or device name substring filter.' },
        includeSensors: { type: 'boolean', description: 'Include read-only sensors (default true).' },
        limit: { type: 'number', description: 'Max entities to return (default 50, max 100).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'smart_home_control',
    description: 'Control Home Assistant / Xiaomi smart-home devices (lights, climate, covers, fans, switches, TV/media players, scenes, etc.). Blocks only HA host-system domains (shell_command, hassio, homeassistant, update) and any user-configured STACKCHAN_HA_DENY_KEYWORDS.',
    inputSchema: {
      type: 'object',
      properties: {
        entityId: { type: 'string', description: 'Exact Home Assistant entity_id (e.g. light.living_room).' },
        query: { type: 'string', description: 'Fuzzy device name query when entityId is omitted (e.g. 客厅灯).' },
        domain: { type: 'string', description: 'Optional domain disambiguation when using query.' },
        action: { type: 'string', description: 'Service action (turn_on, turn_off, toggle, set_temperature, set_hvac_mode, open_cover, close_cover, set_cover_position, set_percentage, etc.).' },
        params: { type: 'object', description: 'Optional service parameters (brightnessPct, colorTempKelvin, temperature, hvacMode, position, percentage, humidity).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'tv_play_video',
    description: 'Search Xiaomi native video by default or cast a public URL via DLNA. Home Assistant ADB sends remote-control intents; it does not confirm playback. On failure or searchSupported=false, follow manualStepHint and do not retry with other apps.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Video search query or title (e.g. 航拍中国).' },
        url: { type: 'string', description: 'Optional public HTTP(S) video page or direct mp4/m3u8 URL.' },
        app: { type: 'string', enum: ['xiaomi', 'mango', 'bilibili', 'tencent', 'iqiyi', 'youku', 'youtube'], description: 'Specify a non-Xiaomi app only if the user requests that platform.' },
        mode: { type: 'string', enum: ['auto', 'dlna', 'adb'], description: 'Auto prefers DLNA for public URLs. For titles, use native search with no DLNA fallback when an ADB TV is online.' },
        source: { type: 'string', enum: ['auto', 'ytdlp', 'bilibili', 'youtube'], description: 'Optional yt-dlp search source preference.' },
        playerEntityId: { type: 'string', description: 'Optional explicit Home Assistant DLNA media_player entity_id.' },
        adbEntityId: { type: 'string', description: 'Optional explicit Home Assistant Android TV ADB entity_id.' },
      },
      additionalProperties: false,
    },
  },
]);

export function createHttpControlClient({
  baseUrl = 'http://127.0.0.1:18790',
  controlToken = '',
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = String(baseUrl || 'http://127.0.0.1:18790').replace(/\/+$/, '');
  const token = String(controlToken || '').trim();

  async function request(method, pathname, body, extraHeaders) {
    const headers = { Accept: 'application/json', ...extraHeaders };
    if (token) headers.Authorization = `Bearer ${token}`;
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetchImpl(`${base}${pathname}`, init);
    const text = await res.text().catch(() => '');
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { rawText: text };
      }
    }
    if (!res.ok) {
      const msg = data?.error || `HTTP ${res.status}`;
      return { ok: false, status: res.status, error: msg, ...data };
    }
    return data;
  }

  return {
    getStatus: () => request('GET', '/health'),
    getSession: () => request('GET', '/control/session'),
    rebootDevice: ({ deviceId, announce, reason } = {}) =>
      request('POST', '/control/reboot', { deviceId, announce, reason }, { 'X-StackChan-Control-Source': 'mcp' }),
    bindSession: ({ sessionId, alias = '', reason = 'mcp' } = {}) =>
      request('POST', '/control/session', { sessionId, alias, reason }),
    setAlias: ({ alias, sessionId } = {}) =>
      request('POST', '/control/aliases', { alias, sessionId }),
    speak: ({ text, emotion, style, deviceId } = {}) =>
      request('POST', '/control/speak', { text, emotion, style, deviceId }),
    showImage: (args) => request('POST', '/control/show-image', args),
    capturePhoto: ({ seconds, maxFrames, sessionId, uploadToHub, prompt } = {}) =>
      request('POST', '/control/photo', { seconds, maxFrames, sessionId, uploadToHub, prompt }),
    emoteMove: ({ emotion, pan, tilt, deviceId } = {}) =>
      request('POST', '/control/emote', { emotion, pan, tilt, deviceId }),
    bindWerewolf: ({ gameId, autoStep, seedExisting, preferHubTts } = {}) =>
      request('POST', '/control/werewolf/bind', { gameId, autoStep, seedExisting, preferHubTts }),
    unbindWerewolf: () =>
      request('POST', '/control/werewolf/unbind', {}),
    stageShow: ({ kind, url, title, text, autoplay, muted } = {}) =>
      request('POST', '/control/stage/show', { kind, url, title, text, autoplay, muted }),
    stageControl: ({ action } = {}) =>
      request('POST', '/control/stage/control', { action }),
    homeworkStart: ({ focusMinutes, breakMinutes, strictness, subject } = {}) =>
      request('POST', '/control/homework/start', { focusMinutes, breakMinutes, strictness, subject }),
    homeworkStatus: () => request('GET', '/control/homework'),
    homeworkControl: ({ action } = {}) =>
      request('POST', '/control/homework/control', { action }),
    visionWatchStart: (args = {}) => request('POST', '/control/vision-watch/start', args),
    visionWatchStatus: () => request('GET', '/control/vision-watch'),
    visionWatchControl: (args = {}) => request('POST', '/control/vision-watch/control', args),
    musicControl: (args = {}) => (
      String(args?.action || '').trim().toLowerCase() === 'status'
        && Object.entries(args).every(([key, value]) => key === 'action' || value === undefined)
        ? request('GET', '/control/music')
        : request('POST', '/control/music', args)
    ),
    doaStatus: ({ deviceId = '', probe = false, limit } = {}) => {
      const params = new URLSearchParams();
      if (deviceId) params.set('deviceId', String(deviceId));
      if (probe) params.set('probe', '1');
      if (limit !== undefined && Number.isFinite(Number(limit))) params.set('limit', String(Math.floor(Number(limit))));
      const qs = params.toString();
      return request('GET', `/control/doa${qs ? `?${qs}` : ''}`);
    },
    doaControl: (args = {}) => request('POST', '/control/doa', args),
    smartHomeList: ({ domain = '', query = '', includeSensors = true, limit } = {}) => {
      const params = new URLSearchParams();
      if (domain) params.set('domain', String(domain));
      if (query) params.set('query', String(query));
      if (includeSensors === false) params.set('includeSensors', '0');
      if (limit !== undefined && Number.isFinite(Number(limit))) params.set('limit', String(Math.floor(Number(limit))));
      const qs = params.toString();
      return request('GET', `/control/smart-home/devices${qs ? `?${qs}` : ''}`);
    },
    smartHomeControl: (args = {}) => request('POST', '/control/smart-home/control', args),
    tvPlayVideo: (args = {}) => request('POST', '/control/tv/play', args),
  };
}

export function createStackChanMcpServer({
  client,
  input = process.stdin,
  output = process.stdout,
  logger = console,
} = {}) {
  if (!client || typeof client !== 'object') {
    throw new TypeError('createStackChanMcpServer requires a client');
  }

  let buffer = '';
  let running = false;

  const writeMessage = (msg) => output.write(`${JSON.stringify(msg)}\n`);
  const writeResult = (id, result) => writeMessage({ jsonrpc: '2.0', id, result });
  const writeError = (id, code, message) => writeMessage({ jsonrpc: '2.0', id, error: { code, message } });

  async function dispatchTool(name, args = {}) {
    switch (name) {
      case 'robot.get_status':
        return client.getStatus();
      case 'robot.reboot_device':
        return client.rebootDevice(args);
      case 'robot.bind_session':
        return client.bindSession({ sessionId: args.sessionId, alias: args.alias || '', reason: 'mcp' });
      case 'robot.speak':
        return client.speak(args);
      case 'robot.capture_photo':
        return client.capturePhoto(args);
      case 'robot.show_image':
        return client.showImage(args);
      case 'robot.emote_move':
        return client.emoteMove(args);
      case 'robot.bind_werewolf':
        return client.bindWerewolf(args);
      case 'robot.unbind_werewolf':
        return client.unbindWerewolf();
      case 'robot.stage_show':
        return client.stageShow(args);
      case 'robot.stage_control':
        return client.stageControl(args);
      case 'robot.homework_start':
        return client.homeworkStart(args);
      case 'robot.homework_status':
        return client.homeworkStatus();
      case 'robot.homework_control':
        return client.homeworkControl(args);
      case 'robot.vision_watch_start':
        return client.visionWatchStart(args);
      case 'robot.vision_watch_status':
        return client.visionWatchStatus();
      case 'robot.vision_watch_control':
        return client.visionWatchControl(args);
      case 'music_control':
        return client.musicControl(args);
      case 'robot.doa_status':
        return client.doaStatus(args);
      case 'robot.doa_control':
        return client.doaControl(args);
      case 'smart_home_list':
        return client.smartHomeList(args);
      case 'smart_home_control':
        return client.smartHomeControl(args);
      case 'tv_play_video':
        return client.tvPlayVideo(args);
      default:
        return null;
    }
  }

  async function handleRequest(req) {
    if (!req || typeof req !== 'object' || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      if (req && req.id !== undefined) writeError(req.id, -32600, 'Invalid Request');
      return;
    }
    const { id, method, params } = req;
    if (method === 'notifications/initialized') return;
    if (method === 'initialize') {
      return writeResult(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'stackchan-gateway', version: '0.1.1' },
      });
    }
    if (method === 'ping') return writeResult(id, {});
    if (method === 'tools/list') return writeResult(id, { tools: MCP_TOOLS });
    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      try {
        const result = await dispatchTool(toolName, toolArgs);
        if (result === null) return writeError(id, -32602, `Unknown tool: ${String(toolName || '')}`);
        writeResult(id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: result?.ok === false,
        });
      } catch (err) {
        writeResult(id, {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message || String(err) }) }],
          isError: true,
        });
      }
      return;
    }
    if (id !== undefined) writeError(id, -32601, `Method not found: ${method}`);
  }

  async function handleLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeError(null, -32700, 'Parse error');
      return;
    }
    await handleRequest(parsed);
  }

  const onData = (chunk) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      handleLine(line).catch((err) => {
        logger.error?.(`[stackchan-mcp] error: ${err?.message || err}`);
      });
    }
  };

  function start() {
    if (running) return;
    running = true;
    input.on('data', onData);
    input.resume?.();
  }

  function stop() {
    if (!running) return;
    running = false;
    input.off('data', onData);
  }

  return {
    start,
    stop,
    handleLine,
  };
}
