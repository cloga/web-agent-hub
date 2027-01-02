import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_ACTIVE_WINDOW_MS = 25_000;
export const DEFAULT_TURN_TRACE_MAX_ENTRIES = 0; // 0 = unlimited append-only retention (no time or line cap)

const CONTROL_DIRECTIVES = Object.freeze(['[SILENT]', '[NO_REPLY]', '[IGNORE]', '[PASSIVE]']);
const SILENT_PREFIX_RE = /^\s*\[(?:SILENT|NO_REPLY|IGNORE)\](?:$|[\s.。!！?？,，:：;；\-—–_()（）【】[\]]+([\s\S]*)$)/iu;
const PASSIVE_PREFIX_RE = /^\s*\[PASSIVE\][\s:：,，。!！-]*([\s\S]*)$/iu;
const WAKE_OR_DIRECT_CALL_RE = /(?:小智|小志|小治|栈酱|stack\s*chan|小机器人|机器人|小助手|语音助手|助手|退出旁听|继续聊|可以说话了|正常模式|醒醒|出来吧)/iu;
export const STANDBY_EXIT_RE = /^(?:退出待机|结束待机|取消待机|唤醒)[吧啦呀啊哦\p{P}\s]*$/u;
export const STANDBY_BUBBLE = '待机中 · 叫你好小智唤醒';
// Restrict extra ASR aliases to the address position, not embedded vocabulary.
export function normalizeWakePrefix(text) {
  return text.replace(/^((?:你好|嗨|嘿|喂)?[，,\s]*)(?:小[志治致芝]|小知(?!识)|晓智)/u, '$1小智');
}

export function isBareWakeWord(text) {
  const compact = normalizeWakePrefix(text.trim()).replace(/[\p{P}\s]/gu, '');
  return /^(?:(?:你好|嗨|嘿|喂)?(?:小智|栈酱|小?机器人|小助手|语音助手|助手){1,2}|(?:hey|hello)?stackchan)$/iu.test(compact);
}

function cleanSilentReason(raw) {
  let s = String(raw || '').replace(/[\r\n]+/g, ' ').trim();
  if (!s) return '';
  s = s.replace(/^[(\[（【\s\-—–:：]+/, '').replace(/[)\]）】\s.。!！]+$/, '').trim();
  s = s.replace(/^(?:原因|理由|reason)\s*[:：\-—–]?\s*/iu, '').trim();
  return s.slice(0, 40);
}

const GATE_REASON_LABELS = Object.freeze({
  restaurant_commerce: '点菜/买单',
  phone_call: '打电话/语音消息',
  family_third_person: '家人/旁人闲聊',
  other_assistant_wake: '呼叫其他设备',
  far_field_unmatched: '远场旁人声音',
  filler_interjection: '短语气词',
  short_incomplete_fragment: '短句等待续说',
  passive_listen_mode: '旁听锁已开启',
  unmatched_speaker: '非已录声纹',
});

export function formatSilentStatusSummary({
  kind = '',
  reason = '',
  silentReason = '',
  listenState = '',
  speakerName = '',
  speakerScore = null,
  isPassive = false,
  standby = false,
  passiveReason = '',
} = {}) {
  const standbyActive = standby || passiveReason === 'voice_standby';
  const passiveActive = Boolean(standbyActive || isPassive || kind === 'passive_skip' || listenState === 'passive');
  const humanReason = cleanSilentReason(silentReason)
    || GATE_REASON_LABELS[String(reason || '').trim()]
    || '';
  let bubble = '旁听中 · 未插嘴';
  if (standbyActive) {
    bubble = STANDBY_BUBBLE;
  } else if (passiveActive) {
    bubble = humanReason && humanReason !== '旁听锁已开启' ? `静音旁听 · ${humanReason}` : '已静音旁听 · 叫小智再聊';
  } else if (kind === 'voiceprint_drop') {
    bubble = '非已录声纹 · 已忽略';
  } else if (kind === 'ambient_defer') {
    bubble = '等待续说 · 短句合并';
  } else if (kind === 'ambient_drop') {
    bubble = humanReason ? `本地跳过 · ${humanReason}` : '本地跳过 · 背景对话';
  } else if (humanReason) {
    bubble = `未插嘴 · ${humanReason}`;
  }
  const modeLabel = standbyActive ? '待机' : (passiveActive ? '旁听锁' : (listenState === 'active' ? '活跃态' : '开放旁听'));
  const speakerLabel = speakerName
    ? speakerName
    : (Number.isFinite(speakerScore) ? `陌生人(${Number(speakerScore).toFixed(2)})` : '未识别');
  const ruleLabel = passiveActive
    ? (standbyActive ? '等待唤醒' : '旁听锁')
    : (kind === 'ambient_drop' || kind === 'ambient_defer' ? '本地门控' : (kind === 'voiceprint_drop' ? '声纹门控' : 'LLM静默'));
  const detail = `${bubble}（${modeLabel} · 声纹:${speakerLabel} · ${ruleLabel}）`;
  return { bubble: bubble.slice(0, 36), detail: detail.slice(0, 100), humanReason };
}

/**
 * Returns true if the leading streaming delta buffer could still turn into
 * a control directive like `[SILENT]` or `[PASSIVE]`, so streaming TTS should
 * hold off splitting until the prefix resolves.
 */
export function isPotentialControlPrefix(rawText) {
  const trimmed = String(rawText || '').trimStart();
  if (!trimmed) return true;
  if (!trimmed.startsWith('[')) return false;
  const upper = trimmed.toUpperCase();
  for (const tag of CONTROL_DIRECTIVES) {
    if (tag.startsWith(upper)) return true;
    if (upper.startsWith(tag)) return true;
  }
  return false;
}

/**
 * Parse `[SILENT]` / `[NO_REPLY]` / `[IGNORE]` / `[PASSIVE]` directives from an Agent reply.
 */
export function parseAgentReplyDirective(rawContent) {
  const text = String(rawContent || '').trim();
  if (!text) return { silent: false, enterPassive: false, spokenText: '', directive: '', silentReason: '' };
  const silentMatch = SILENT_PREFIX_RE.exec(text);
  if (silentMatch) {
    return { silent: true, enterPassive: false, spokenText: '', directive: 'silent', silentReason: cleanSilentReason(silentMatch[1] || '') };
  }
  const passiveMatch = PASSIVE_PREFIX_RE.exec(text);
  if (passiveMatch) {
    const rest = String(passiveMatch[1] || '').trim();
    const nestedSilent = rest ? SILENT_PREFIX_RE.exec(rest) : null;
    if (!rest || nestedSilent) {
      return { silent: true, enterPassive: true, spokenText: '', directive: 'passive_silent', silentReason: cleanSilentReason(nestedSilent?.[1] || '') };
    }
    return { silent: false, enterPassive: true, spokenText: rest, directive: 'passive_ack', silentReason: '' };
  }
  return { silent: false, enterPassive: false, spokenText: text, directive: '', silentReason: '' };
}

export function isExplicitWakeOrDirectCall(transcript) {
  const clean = String(transcript || '').trim();
  if (!clean) return false;
  return WAKE_OR_DIRECT_CALL_RE.test(normalizeWakePrefix(clean)) || STANDBY_EXIT_RE.test(clean);
}

// Match requests, not mentions (e.g. "播放安静的音乐", "怎么退出旁听模式").
export function isUserRequestingPassive(transcript) {
  const text = String(transcript || '').trim().replace(/[。！？!?.,，\s]+$/u, '');
  const request = text.replace(/^(?:小智|小志|stack\s*chan)[，,\s]*/iu, '');
  if (/^(?:please\s+)?(?:stop talking|be quiet|quiet mode|don['’]t interrupt(?: me)?|listen only)(?:,? please)?$/iu.test(request)) return true;
  const zh = request.replace(/[\s，,]/gu, '').replace(/^(?:麻烦|请)?你?(?:先|暂时)?/u, '');
  return /^(?:安静(?:一?点)?|(?:别|不要)(?:再)?(?:插嘴|说话|出声|搭话|接话|聊|打扰(?:我|我们)?)|(?:进入|开启)?旁听(?:模式)?|只听不说|休息)(?:一下|一会儿?)?[了吧啊哦]*$/u.test(zh)
    || /^(?:我|我们|你)?先(?:吃饭|忙)[了吧啊哦]*$/u.test(request);
}

/**
 * Per-device Active / Ambient / Passive listen state machine.
 * - `active`: within `activeWindowMs` of a real conversation turn; smooth multi-turn follow-up.
 * - `ambient`: open-environment listening; Agent evaluates addressing intent and returns `[SILENT]` when not addressed.
 * - `passive`: explicitly told not to chime in ("先别插嘴" / `[PASSIVE]`); skips Agent dispatch unless explicitly called by wake word or Layer 1 command.
 *   `standby` is a distinct passive state, not hardware sleep. It keeps continuous listening armed.
 */
export function createListenModeController({
  activeWindowMs = DEFAULT_ACTIVE_WINDOW_MS,
  isBusy = null,
  onActiveExpire = null,
  nowImpl = Date.now,
} = {}) {
  const windowMs = Math.max(50, Math.min(600_000, Math.floor(Number(activeWindowMs) || DEFAULT_ACTIVE_WINDOW_MS)));
  const states = new Map();
  const expireTimers = new Map();
  const recentTransitions = [];
  const byMode = { active: 0, ambient: 0, passive: 0 };
  let transitionsTotal = 0, standbyEntries = 0, ambientExpiries = 0;
  const deviceKey = (deviceId) => String(deviceId || 'default');

  const clearExpireTimer = (key) => {
    const t = expireTimers.get(key);
    if (t) { clearTimeout(t); expireTimers.delete(key); }
  };

  const transition = (deviceId, st, mode, reason, {
    standby = false, quietUntilWake = false, passiveReason = '', activeUntilMs = 0, at = nowImpl(),
  } = {}) => {
    const from = st.mode;
    if (from !== mode || st.standby !== standby) {
      const event = { at, deviceId: deviceKey(deviceId), from, to: mode, standby, reason };
      st.lastTransition = event;
      recentTransitions.push(event);
      if (recentTransitions.length > 20) recentTransitions.shift();
      transitionsTotal += 1;
      byMode[mode] += 1;
      if (standby) standbyEntries += 1;
      if (reason === 'active_window_expired' && mode === 'ambient') ambientExpiries += 1;
    }
    Object.assign(st, { mode, standby, quietUntilWake, passiveReason, activeUntilMs, updatedAt: at });
  };

  const expireActive = (key, deviceId, st, now) => {
    clearExpireTimer(key);
    transition(deviceId, st, 'ambient', 'active_window_expired', { at: now });
    try { onActiveExpire?.(deviceId); } catch { /* ignore */ }
  };

  const scheduleExpireTimer = (key, deviceId) => {
    clearExpireTimer(key);
    if (typeof onActiveExpire !== 'function') return;
    const t = setTimeout(() => {
      expireTimers.delete(key);
      const st = states.get(key);
      if (!st || st.mode !== 'active') return;
      const now = nowImpl();
      if (st.activeUntilMs > now || isBusy?.(deviceId)) {
        scheduleExpireTimer(key, deviceId);
        return;
      }
      expireActive(key, deviceId, st, now);
    }, windowMs);
    t.unref?.();
    expireTimers.set(key, t);
  };

  const getOrCreate = (deviceId) => {
    const key = deviceKey(deviceId);
    let st = states.get(key);
    if (!st) {
      st = { mode: 'ambient', standby: false, activeUntilMs: 0, passiveReason: '', quietUntilWake: false, updatedAt: nowImpl(), lastTransition: null };
      states.set(key, st);
    }
    return st;
  };

  function getState(deviceId) {
    const st = getOrCreate(deviceId);
    const now = nowImpl();
    if (st.mode === 'active' && st.activeUntilMs <= now && !isBusy?.(deviceId)) {
      expireActive(deviceKey(deviceId), deviceId, st, now);
    }
    return {
      mode: st.mode, remainingActiveMs: Math.max(0, st.activeUntilMs - now),
      passiveReason: st.passiveReason, quietUntilWake: st.quietUntilWake, standby: Boolean(st.standby),
      updatedAt: st.updatedAt, lastTransition: st.lastTransition && { ...st.lastTransition },
    };
  }

  function getSummary() {
    for (const deviceId of states.keys()) getState(deviceId);
    return {
      transitionsTotal, standbyEntries, activeEntries: byMode.active, ambientExpiries,
      byMode: { ...byMode }, devices: states.size,
      recentTransitions: recentTransitions.map((event) => ({ ...event })),
    };
  }

  function enterActive(deviceId, reason = 'conversation') {
    const key = deviceKey(deviceId);
    const st = getOrCreate(deviceId);
    const now = nowImpl();
    transition(deviceId, st, 'active', reason, { at: now, activeUntilMs: now + windowMs });
    scheduleExpireTimer(key, deviceId);
    return getState(deviceId);
  }

  function exitActive(deviceId) {
    const key = deviceKey(deviceId);
    clearExpireTimer(key);
    const st = getOrCreate(deviceId);
    if (st.mode === 'active') {
      transition(deviceId, st, 'ambient', 'exit_active');
    }
    return getState(deviceId);
  }

  function enterPassive(deviceId, reason = 'user_request', { quietUntilWake = false, standby = false } = {}) {
    clearExpireTimer(deviceKey(deviceId));
    const st = getOrCreate(deviceId);
    const passiveReason = String(reason || 'user_request').slice(0, 60);
    transition(deviceId, st, 'passive', passiveReason, { passiveReason, standby, quietUntilWake: Boolean(quietUntilWake) });
    return getState(deviceId);
  }

  function enterStandby(deviceId, reason = 'voice_standby') {
    return enterPassive(deviceId, reason, { standby: true, quietUntilWake: true });
  }

  function enterQuietLock(deviceId, reason = 'quiet_lock') {
    return enterPassive(deviceId, reason, { quietUntilWake: true });
  }

  function shouldSkipAgentInPassive(deviceId, transcript) {
    const st = getState(deviceId);
    if (st.mode !== 'passive') return false;
    if (isExplicitWakeOrDirectCall(transcript)) {
      enterActive(deviceId, 'wake_word');
      return false;
    }
    return true;
  }

  return {
    getState,
    getSummary,
    enterActive,
    exitActive,
    enterPassive,
    enterQuietLock,
    enterStandby,
    markReplied: enterActive,
    shouldSkipAgentInPassive,
    clearDevice: (deviceId) => {
      const key = deviceKey(deviceId);
      clearExpireTimer(key);
      states.delete(key);
    },
  };
}

function toFiniteNumberOrNull(v, digits = 0) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  if (digits > 0) {
    const factor = 10 ** digits;
    return Math.round(n * factor) / factor;
  }
  return Math.round(n);
}

export function rmsToDbfs(rms) {
  const n = Number(rms);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(20 * Math.log10(Math.min(1, n)) * 10) / 10;
}

const VALID_GROUND_TRUTH = new Set(['left', 'center', 'right', 'tv_noise', 'family_chat']);
const VALID_GAZE_SOURCES = new Set(['doa', 'visual', 'manual', 'state']);
const VALID_GAZE_MODES = new Set(['doa_then_visual', 'doa_only', 'visual_only']);

function toNonNegIntOrNull(raw) {
  const n = toFiniteNumberOrNull(raw);
  return n === null ? null : Math.max(0, n);
}

function normalizeCompactDoa(raw, clip) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const available = Boolean(raw.available);
  if (!available) {
    const reason = clip(raw.reason, 40);
    return { available: false, ...(reason ? { reason } : {}) };
  }
  const turns = toNonNegIntOrNull(raw.turns);
  const deltaTurns = toNonNegIntOrNull(raw.deltaTurns);
  const noiseFloor = toNonNegIntOrNull(raw.noiseFloor ?? raw.noise_floor);
  return {
    available: true,
    enabled: Boolean(raw.enabled),
    invert: Boolean(raw.invert),
    cooldownMs: toNonNegIntOrNull(raw.cooldownMs ?? raw.cooldown_ms),
    yaw: toFiniteNumberOrNull(raw.yaw),
    lag: toFiniteNumberOrNull(raw.lag, 2),
    ildDb: toFiniteNumberOrNull(raw.ildDb ?? raw.ild_db, 1),
    ncc: toFiniteNumberOrNull(raw.ncc, 2),
    mic1Rms: toNonNegIntOrNull(raw.mic1Rms ?? raw.mic1_rms),
    mic2Rms: toNonNegIntOrNull(raw.mic2Rms ?? raw.mic2_rms),
    ...(noiseFloor !== null ? { noiseFloor } : {}),
    updates: toNonNegIntOrNull(raw.updates),
    deltaUpdates: toNonNegIntOrNull(raw.deltaUpdates),
    ...(turns !== null ? { turns } : {}),
    ...(deltaTurns !== null ? { deltaTurns } : {}),
    turnTriggered: Boolean(raw.turnTriggered),
  };
}

function normalizeCompactGaze(raw, clip) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const visualReason = clip(raw.visualReason, 40);
  const rawMode = clip(raw.arbitrationMode, 32).toLowerCase();
  const rawSource = clip(raw.source, 24).toLowerCase();
  return {
    arbitrationMode: VALID_GAZE_MODES.has(rawMode) ? rawMode : '',
    visualAttempted: Boolean(raw.visualAttempted),
    visualFound: Boolean(raw.visualFound),
    visualYaw: toFiniteNumberOrNull(raw.visualYaw),
    visualLatencyMs: toNonNegIntOrNull(raw.visualLatencyMs),
    ...(visualReason ? { visualReason } : {}),
    finalYaw: toFiniteNumberOrNull(raw.finalYaw),
    source: VALID_GAZE_SOURCES.has(rawSource) ? rawSource : 'state',
    visualOverrodeDoa: Boolean(raw.visualOverrodeDoa),
  };
}

const CLOSE_INITIATORS = new Set([
  'local_close', 'local_ping_timeout', 'local_shutdown', 'remote_close_frame', 'remote_eof', 'tcp_error',
]);

export function compactDisconnectAttribution(disconnectCode, disconnectInitiator) {
  return {
    ...(Number.isInteger(disconnectCode) && disconnectCode >= 1000 && disconnectCode < 5000 ? { disconnectCode } : {}),
    ...(CLOSE_INITIATORS.has(disconnectInitiator) ? { disconnectInitiator } : {}),
  };
}

export function normalizeTurnTraceRecord(raw = {}, nowImpl = Date.now) {
  const clip = (s, maxLen = 600) => String(s || '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').trim().slice(0, maxLen);
  const peakRmsDb = raw.audio?.peakRmsDb !== undefined
    ? toFiniteNumberOrNull(raw.audio.peakRmsDb, 1)
    : rmsToDbfs(raw.audio?.peakRms);
  const doa = normalizeCompactDoa(raw.doa, clip);
  const gaze = normalizeCompactGaze(raw.gaze, clip);
  const rawGt = clip(raw.groundTruth, 24).toLowerCase();
  const groundTruth = VALID_GROUND_TRUTH.has(rawGt) ? rawGt : '';
  const preDenoiseRmsDb = toFiniteNumberOrNull(raw.audio?.preDenoiseRmsDb, 1);
  const postDenoiseRmsDb = toFiniteNumberOrNull(raw.audio?.postDenoiseRmsDb, 1);
  const denoiseMs = toFiniteNumberOrNull(raw.audio?.denoiseMs, 3);
  const denoiseBackend = clip(raw.audio?.denoiseBackend, 40);
  const denoiseMode = clip(raw.audio?.denoiseMode, 40);
  const denoiseDegraded = clip(raw.audio?.denoiseDegraded, 40);
  const diagAudio = raw.audio?.diagAudio && typeof raw.audio.diagAudio === 'object' && raw.audio.diagAudio.id
    ? { id: clip(raw.audio.diagAudio.id, 40), preWav: clip(raw.audio.diagAudio.preWav, 80), postWav: clip(raw.audio.diagAudio.postWav, 80) }
    : null;
  const trigger = raw.audio?.bargeIn;
  const bargeIn = trigger?.kind === 'music' || trigger?.kind === 'tts' ? {
    at: clip(trigger.at, 32), kind: trigger.kind,
    rms: toNonNegIntOrNull(trigger.rms), threshold: toNonNegIntOrNull(trigger.threshold),
    echoFloorRms: toNonNegIntOrNull(trigger.echoFloorRms), volume: toNonNegIntOrNull(trigger.volume),
    carriedFrames: toNonNegIntOrNull(trigger.carriedFrames), windowCount: toNonNegIntOrNull(trigger.windowCount),
  } : null;
  const asrProvider = clip(raw.asr?.provider, 40);
  const asrModel = clip(raw.asr?.model, 64);
  const sttMs = toNonNegIntOrNull(raw.asr?.sttMs);
  const partialsCount = toNonNegIntOrNull(raw.asr?.partialsCount);
  const lastPartial = clip(raw.asr?.lastPartial, 160);
  return {
    ts: raw.ts ? String(raw.ts) : new Date(nowImpl()).toISOString(),
    turnId: clip(raw.turnId, 80),
    sessionId: clip(raw.sessionId, 80),
    deviceId: clip(raw.deviceId, 80),
    listenState: clip(raw.listenState, 24) || 'ambient',
    ...(raw.deviceMode ? { deviceMode: clip(raw.deviceMode, 16) } : {}),
    ...(typeof raw.voiceBargeIn === 'boolean' ? { voiceBargeIn: raw.voiceBargeIn } : {}),
    ...(Number.isInteger(raw.disconnectCode) ? { disconnectCode: raw.disconnectCode } : {}),
    audio: {
      durationMs: toFiniteNumberOrNull(raw.audio?.durationMs),
      vadMethod: clip(raw.audio?.vadMethod, 40),
      vadReason: clip(raw.audio?.vadReason, 40),
      peakRmsDb,
      rawRmsDb: toFiniteNumberOrNull(raw.audio?.rawRmsDb, 1),
      denoisedRmsDb: toFiniteNumberOrNull(raw.audio?.denoisedRmsDb, 1),
      denoiseAttenuationDb: toFiniteNumberOrNull(raw.audio?.denoiseAttenuationDb, 1),
      asrDurationMs: toFiniteNumberOrNull(raw.audio?.asrDurationMs),
      suspectedTruncation: raw.audio?.suspectedTruncation === true,
      playbackSuppressedFrames: toNonNegIntOrNull(raw.audio?.playbackSuppressedFrames) ?? 0,
      ...(bargeIn ? { bargeIn } : {}),
      ...(raw.audio?.captureId ? { captureId: clip(raw.audio.captureId, 40) } : {}),
      ...(preDenoiseRmsDb !== null ? { preDenoiseRmsDb } : {}),
      ...(postDenoiseRmsDb !== null ? { postDenoiseRmsDb } : {}),
      ...(denoiseMs !== null ? { denoiseMs } : {}),
      ...(typeof raw.audio?.denoiseApplied === 'boolean' ? { denoiseApplied: raw.audio.denoiseApplied } : {}),
      ...(denoiseBackend ? { denoiseBackend } : {}),
      ...(denoiseMode ? { denoiseMode } : {}),
      ...(denoiseDegraded ? { denoiseDegraded } : {}),
      ...(diagAudio ? { diagAudio } : {}),
    },
    speaker: {
      name: clip(raw.speaker?.name, 60),
      score: toFiniteNumberOrNull(raw.speaker?.score, 3),
      minScore: toFiniteNumberOrNull(raw.speaker?.minScore, 3),
      ...(Number.isFinite(raw.speaker?.secondBestScore) ? { secondBestScore: toFiniteNumberOrNull(raw.speaker.secondBestScore, 3) } : {}),
      ...(Number.isFinite(raw.speaker?.margin) ? { margin: toFiniteNumberOrNull(raw.speaker.margin, 3) } : {}),
      ...(raw.speaker?.reason ? { reason: clip(raw.speaker.reason, 40) } : {}),
      gatePolicy: clip(raw.speaker?.gatePolicy, 32),
    },
    asr: {
      transcript: clip(raw.asr?.transcript, 600),
      mergedPrefix: clip(raw.asr?.mergedPrefix, 300),
      reason: clip(raw.asr?.reason, 80),
      ...(asrProvider ? { provider: asrProvider } : {}),
      ...(asrModel ? { model: asrModel } : {}),
      ...(sttMs !== null ? { sttMs } : {}),
      ...(typeof raw.asr?.usedStreaming === 'boolean' ? { usedStreaming: raw.asr.usedStreaming } : {}),
      ...(typeof raw.asr?.fallbackUsed === 'boolean' ? { fallbackUsed: raw.asr.fallbackUsed } : {}),
      ...(partialsCount !== null ? { partialsCount } : {}),
      ...(lastPartial ? { lastPartial } : {}),
    },
    decision: clip(raw.decision, 40) || 'unknown',
    decisionReason: clip(raw.decisionReason, 120),
    ...(raw.pendingRecovery?.action ? { pendingRecovery: {
      action: clip(raw.pendingRecovery.action, 32), reason: clip(raw.pendingRecovery.reason, 48),
      ageMs: toNonNegIntOrNull(raw.pendingRecovery.ageMs), hadPartialReply: raw.pendingRecovery.hadPartialReply === true,
      ...compactDisconnectAttribution(raw.pendingRecovery.disconnectCode, raw.pendingRecovery.disconnectInitiator),
    } } : {}),
    agent: {
      dispatched: Boolean(raw.agent?.dispatched),
      reply: clip(raw.agent?.reply, 600),
      spoken: clip(raw.agent?.spoken, 600),
      toolCalls: toFiniteNumberOrNull(raw.agent?.toolCalls) ?? 0,
    },
    ...(groundTruth ? { groundTruth } : {}),
    ...(doa ? { doa } : {}),
    ...(gaze ? { gaze } : {}),
  };
}

/**
 * Local-only (0600) append-only JSONL store for raw voice-turn decision traces.
 * Fire-and-forget async writes ensure zero latency overhead on the real-time voice path.
 */
export function createTurnTraceStore({
  logFile = '',
  maxEntries = DEFAULT_TURN_TRACE_MAX_ENTRIES,
  memoryCap = 100,
  logger = console,
  nowImpl = Date.now,
} = {}) {
  const resolvedLogFile = String(logFile || '').trim();
  const parsedMax = Number(maxEntries);
  const maxFileEntries = Number.isFinite(parsedMax) && parsedMax > 0 ? Math.max(50, Math.floor(parsedMax)) : 0;
  const memCap = Math.max(10, Math.min(500, Math.floor(Number(memoryCap) || 100)));
  const recent = [];
  const counts = Object.create(null);
  let persistedCount = 0;
  let dirReady = false;
  let writeWarned = false;
  let writeQueue = Promise.resolve();

  function enqueuePersist(item) {
    if (!resolvedLogFile) return;
    const line = `${JSON.stringify(item)}\n`;
    writeQueue = writeQueue.then(async () => {
      if (!dirReady) {
        await fs.promises.mkdir(path.dirname(resolvedLogFile), { recursive: true });
        dirReady = true;
      }
      await fs.promises.appendFile(resolvedLogFile, line, { encoding: 'utf8', mode: 0o600 });
      try { await fs.promises.chmod(resolvedLogFile, 0o600); } catch { /* ignore on Windows */ }
      persistedCount += 1;
      if (maxFileEntries > 0 && persistedCount >= Math.floor(maxFileEntries * 1.25)) {
        const text = await fs.promises.readFile(resolvedLogFile, 'utf8');
        const lines = text.split('\n').filter(Boolean);
        if (lines.length > maxFileEntries) {
          const kept = `${lines.slice(lines.length - maxFileEntries).join('\n')}\n`;
          await fs.promises.writeFile(resolvedLogFile, kept, { encoding: 'utf8', mode: 0o600 });
          persistedCount = maxFileEntries;
        } else {
          persistedCount = lines.length;
        }
      }
    }).catch((err) => {
      if (!writeWarned) {
        writeWarned = true;
        logger?.warn?.(`[turn-trace] failed to write JSONL (${resolvedLogFile}): ${err?.message || err}`);
      }
    });
  }

  function record(raw) {
    const item = normalizeTurnTraceRecord(raw, nowImpl);
    recent.unshift(item);
    if (recent.length > memCap) recent.length = memCap;
    counts[item.decision] = (counts[item.decision] || 0) + 1;
    enqueuePersist(item);
    return item;
  }

  return {
    record,
    flush: () => writeQueue,
    getRecent: (limit = 20) => recent.slice(0, Math.max(1, Math.min(memCap, Math.floor(Number(limit) || 20)))).map((e) => ({ ...e })),
    getSummary: () => ({ total: Object.values(counts).reduce((a, b) => a + b, 0), byDecision: { ...counts }, logFile: resolvedLogFile ? path.basename(resolvedLogFile) : '' }),
  };
}
